// P0 恢复数据安全 / 锁 / zstd 首帧回归（Node 24）。
//
// 只用 mkdtemp 合成 home、合成 core、合成会话与附件；不读取真实备份/会话/工作区。
// 本文件执行真实生产函数：createBackup / inspectBackup / executeRestore /
// rollbackRestore / verifyRestoreForTests / acquireLock / rewriteSessionCwd。
//
// 状态：本机（HarmonyOS）无可用 Node/Chromium，本轮未在本机执行；需在 Node 24 复跑。
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, statSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import * as util from "../../lib/util.js";
import * as fmt from "../../lib/format.js";
import { createBackup, verifyBackupFile, scanSessionArtifacts } from "../../lib/backup.js";
import { readZipEntry, extractZip } from "../../lib/zip.js";
import { inspectBackup, executeRestore, rollbackRestore, verifyRestoreForTests } from "../../lib/restore.js";

const ENV_SNAPSHOT = {};
for (const key of Object.keys(process.env)) ENV_SNAPSHOT[key] = process.env[key];

function restoreEnv() {
  for (const key of Object.keys(process.env)) {
    if (!Object.prototype.hasOwnProperty.call(ENV_SNAPSHOT, key)) delete process.env[key];
  }
  for (const key of Object.keys(ENV_SNAPSHOT)) process.env[key] = ENV_SNAPSHOT[key];
}

function writeJson(file, value) {
  mkdirSync(join(file, ".."), { recursive: true });
  writeFileSync(file, JSON.stringify(value, null, 2) + "\n", "utf8");
}

function makeCore(root) {
  const core = join(root, "core");
  writeJson(join(core, "dshm-core.json"), {
    coreVersion: "0.2.1-rc.2+dshm.73-p0-test",
    platform: "openharmony/arm64",
    profile: "ondevice",
    builtAt: "2026-10-25T00:00:00.000Z",
    nodeFloor: "22.17.0",
  });
  writeJson(join(core, "node_modules", "@deepseek-ai", "dsh", "package.json"), { name: "@deepseek-ai/dsh", version: "0.2.1-rc.2" });
  return core;
}

function makeInstance(root, name) {
  const home = join(root, name, "home");
  const download = join(root, name, "Download");
  const workspace = join(download, "com.example.p0");
  mkdirSync(home, { recursive: true });
  mkdirSync(workspace, { recursive: true });
  return { home, download, workspace };
}

function useEnv(instance, core) {
  process.env.DSH_HOME = instance.home;
  process.env.DSHM_HOME = "";
  process.env.DSHM_PUBLIC_DOWNLOAD = instance.workspace;
  process.env.DSHM_PROFILE = "ondevice";
  process.env.DSHM_CORE_DIR = core;
}

function makeRuntime(paths) {
  return {
    paths,
    versions: util.collectVersionInfo(paths),
    config: {
      backupDir: null,
      minFreeBytes: 1,
      keepBaseline: 10,
      keepEmergency: 10,
      baseline: { enabled: false, delayMs: 0, minIntervalMs: 1 },
      emergency: { enabled: false, minIntervalMs: 1 },
    },
    logger: { info() {}, warn() {}, error() {} },
    state: { version: 1, lastBaseline: null, lastManual: null, lastEmergency: null, lastRestore: null, verified: {} },
    previews: {},
    job: null,
    bootId: "synthetic:p0",
  };
}

function headerLine(id, cwd) {
  return JSON.stringify({ type: "session", version: 4, id, createdAt: 1760000000000, isSeeded: false, delegationDepth: 0, cwd });
}

function multiFrameSession(id, cwd) {
  const first = headerLine(id, cwd) + "\n" + JSON.stringify({ type: "message", text: "event-1" }) + "\n" + JSON.stringify({ type: "message", text: "event-2" }) + "\n";
  const second = JSON.stringify({ type: "message", text: "event-3" }) + "\n";
  return Buffer.concat([util.compressZstdFrame(Buffer.from(first, "utf8")), util.compressZstdFrame(Buffer.from(second, "utf8"))]);
}

function makeRegistry(workspacePath, sessionId) {
  return {
    unit: { name: "workspace", version: 2 },
    global: {
      initialized: true,
      workspaceIds: ["ws-1"],
      archivedSessionIds: [],
      pinnedSessionIds: [],
      defaultWorkspaceId: "ws-1",
    },
    tables: {
      workspaces: {
        "ws-1": {
          path: workspacePath,
          title: "Synthetic",
          sessionIds: [sessionId],
          createdAt: "2026-10-25T00:00:00.000Z",
          updatedAt: "2026-10-25T00:00:00.000Z",
        },
      },
    },
  };
}

function emptyRegistry() {
  return {
    unit: { name: "workspace", version: 2 },
    global: { initialized: true, workspaceIds: [], archivedSessionIds: [], pinnedSessionIds: [], defaultWorkspaceId: null },
    tables: { workspaces: {} },
  };
}

const SESSION_ID = "synthetic-session-p0";

function prepareSource(root, core) {
  const source = makeInstance(root, "source");
  useEnv(source, core);
  const paths = util.resolveRuntimePaths(null);
  writeJson(paths.workspaceRegistryPath, makeRegistry(source.workspace, SESSION_ID));
  const projectDir = join(paths.sessionsDir, fmt.projectKey(source.workspace));
  const sessionDir = join(projectDir, fmt.encodeSegment(SESSION_ID));
  mkdirSync(sessionDir, { recursive: true });
  const sessionPath = join(sessionDir, fmt.SESSION_LOG_BASENAME);
  writeFileSync(sessionPath, multiFrameSession(SESSION_ID, source.workspace));
  writeFileSync(join(source.workspace, "notes.txt"), "synthetic-workspace-file\n", "utf8");
  const attachmentRel = "v1/synthetic.bin";
  mkdirSync(join(paths.attachmentsDir, "v1"), { recursive: true });
  writeFileSync(join(paths.attachmentsDir, attachmentRel), Buffer.from("synthetic-attachment-bytes"));
  return { instance: source, paths, attachmentRel };
}

function prepareTarget(root, core) {
  const target = makeInstance(root, "target");
  useEnv(target, core);
  const paths = util.resolveRuntimePaths(null);
  writeJson(paths.workspaceRegistryPath, emptyRegistry());
  return { instance: target, paths };
}

async function copyBackupToTarget(sourcePaths, targetPaths, report) {
  mkdirSync(targetPaths.backupDir, { recursive: true });
  const destination = join(targetPaths.backupDir, report.name);
  writeFileSync(destination, readFileSync(report.file));
  return destination;
}

test("zstd rewrite preserves all first-frame events and later frames", () => {
  const bytes = multiFrameSession("s-1", "/old/workspace");
  const before = util.sessionEventLines(bytes, "zstd");
  assert.equal(before.ok, true, JSON.stringify(before.errors));
  assert.equal(before.eventCount, 3);
  const rewritten = util.rewriteSessionCwd(bytes, "zstd", "/new/workspace");
  const after = util.sessionEventLines(rewritten, "zstd");
  assert.equal(after.ok, true, JSON.stringify(after.errors));
  assert.equal(after.eventCount, before.eventCount);
  assert.deepEqual(after.eventLines, before.eventLines, "首帧 header 之后的事件与后续帧不得丢失/变化");
  assert.equal(after.header.cwd, "/new/workspace");
  assert.equal(after.frameCount, before.frameCount);
  assert.equal(after.header.id, before.header.id);
});

test("zstd rewrite handles header-only first frame, no trailing newline and plain jsonl", () => {
  const header = headerLine("s-2", "/old");
  const firstOnly = util.compressZstdFrame(Buffer.from(header + "\n", "utf8"));
  const later = util.compressZstdFrame(Buffer.from(JSON.stringify({ type: "message", text: "later" }) + "\n", "utf8"));
  const encoded = Buffer.concat([firstOnly, later]);
  const rewritten = util.rewriteSessionCwd(encoded, "zstd", "/new");
  const view = util.sessionEventLines(rewritten, "zstd");
  assert.equal(view.ok, true);
  assert.deepEqual(view.eventLines, [JSON.stringify({ type: "message", text: "later" })]);

  const noNewline = Buffer.from(header, "utf8");
  const plain = util.rewriteSessionCwd(noNewline, "none", "/new");
  assert.equal(plain.toString("utf8"), headerLine("s-2", "/new"));

  const jsonl = Buffer.from(header + "\n" + JSON.stringify({ type: "message", text: "a" }) + "\n", "utf8");
  const rewrittenPlain = util.rewriteSessionCwd(jsonl, "none", "/new");
  assert.equal(rewrittenPlain.toString("utf8"), headerLine("s-2", "/new") + "\n" + JSON.stringify({ type: "message", text: "a" }) + "\n");
});

test("cross-frame line boundary and torn tail fail closed instead of being spliced", () => {
  const header = headerLine("s-3", "/old");
  const frame1 = util.compressZstdFrame(Buffer.from(header + "\n" + '{"type":"message","x":', "utf8"));
  const frame2 = util.compressZstdFrame(Buffer.from("1}\n", "utf8"));
  const split = Buffer.concat([frame1, frame2]);
  const view = util.sessionEventLines(split, "zstd");
  assert.equal(view.ok, false);
  assert.ok(view.errors.some((item) => String(item).indexOf("zstd-frame-boundary-unsupported") === 0), JSON.stringify(view.errors));

  const valid = util.compressZstdFrame(Buffer.from(header + "\n", "utf8"));
  const torn = Buffer.concat([valid, Buffer.from([0x28, 0xb5, 0x2f, 0xfd])]);
  assert.throws(() => util.rewriteSessionCwd(torn, "zstd", "/new"), (error) => error && error.code === "SESSION_ZSTD_TORN");
});

test("rollbackRestore only touches workspace.json when this restore wrote it", async () => {
  const root = mkdtempSync(join(tmpdir(), "dshm-p0-rollback-"));
  const core = makeCore(root);
  const instance = makeInstance(root, "journal");
  useEnv(instance, core);
  const paths = util.resolveRuntimePaths(null);
  const original = JSON.stringify(emptyRegistry(), null, 2) + "\n";
  // 夹具必须先建立 storages 父目录；否则 rollbackRestore 之前就会 ENOENT，
  // 测试根本没有执行到 registry 三态/回滚逻辑。
  mkdirSync(dirname(paths.workspaceRegistryPath), { recursive: true });
  writeFileSync(paths.workspaceRegistryPath, original, "utf8");
  const staging = join(paths.stagingRoot, "journal-staging");

  try {
    // 1) 未写注册表：回滚绝不修改它
    const untouched = await rollbackRestore(
      { paths, logger: { info() {}, warn() {}, error() {} } },
      {
        stagingDir: staging,
        createdFiles: [],
        createdDirs: [],
        createdSessionDirs: [],
        registryState: "existed",
        registryText: original,
        registrySha256: util.sha256Buffer(Buffer.from(original, "utf8")),
        registrySnapshotPath: null,
        registryWriteAttempted: false,
      },
      []
    );
    assert.equal(untouched.rolledBack, true);
    assert.equal(untouched.registryAction, "untouched");
    assert.equal(readFileSync(paths.workspaceRegistryPath, "utf8"), original);

    // 2) 写过注册表：回滚恢复原文
    const changed = JSON.stringify({ ...emptyRegistry(), injected: true }, null, 2) + "\n";
    writeFileSync(paths.workspaceRegistryPath, changed, "utf8");
    const restored = await rollbackRestore(
      { paths, logger: { info() {}, warn() {}, error() {} } },
      {
        stagingDir: staging,
        createdFiles: [],
        createdDirs: [],
        createdSessionDirs: [],
        registryState: "existed",
        registryText: original,
        registrySha256: util.sha256Buffer(Buffer.from(original, "utf8")),
        registrySnapshotPath: "/tmp/synthetic-snapshot.json",
        registryWriteAttempted: true,
      },
      []
    );
    assert.equal(restored.rolledBack, true, JSON.stringify(restored));
    assert.equal(restored.registryAction, "restored");
    assert.equal(readFileSync(paths.workspaceRegistryPath, "utf8"), original);

    // 3) 原状态未知：禁止回滚写入，且不得报告 rolledBack:true
    writeFileSync(paths.workspaceRegistryPath, changed, "utf8");
    const unknown = await rollbackRestore(
      { paths, logger: { info() {}, warn() {}, error() {} } },
      {
        stagingDir: staging,
        createdFiles: [],
        createdDirs: [],
        createdSessionDirs: [],
        registryState: "unknown",
        registryText: null,
        registrySha256: null,
        registrySnapshotPath: null,
        registryWriteAttempted: true,
      },
      []
    );
    assert.equal(unknown.rolledBack, false);
    assert.ok(unknown.failures.some((item) => String(item.error).indexOf("状态未知") !== -1));
    assert.equal(readFileSync(paths.workspaceRegistryPath, "utf8"), changed);

    // 4) 原状态 absent 且本次确实尝试写入：回滚必须删除并回读确认不存在
    writeFileSync(paths.workspaceRegistryPath, changed, "utf8");
    const absentRollback = await rollbackRestore(
      { paths, logger: { info() {}, warn() {}, error() {} } },
      {
        stagingDir: staging,
        createdFiles: [],
        createdDirs: [],
        createdSessionDirs: [],
        registryState: "absent",
        registryText: null,
        registrySha256: null,
        registrySnapshotPath: null,
        registryWriteAttempted: true,
      },
      []
    );
    assert.equal(absentRollback.rolledBack, true, JSON.stringify(absentRollback));
    assert.equal(absentRollback.registryAction, "removed");
    assert.equal(existsSync(paths.workspaceRegistryPath), false, "absent 原状态的回滚必须删除本次写入的 registry");
  } finally {
    restoreEnv();
  }
});

test("snapshot failure aborts before target writes and leaves original registry bytes intact", async () => {
  const root = mkdtempSync(join(tmpdir(), "dshm-p0-snapshot-"));
  const core = makeCore(root);
  const source = prepareSource(root, core);
  const sourceRuntime = makeRuntime(source.paths);
  const report = await createBackup(sourceRuntime, "manual", {});
  assert.equal(report.ok, true);
  assert.equal((await verifyBackupFile(source.paths, report.file)).ok, true);

  const target = prepareTarget(root, core);
  writeJson(target.paths.workspaceRegistryPath, emptyRegistry());
  const targetRuntime = makeRuntime(target.paths);
  const targetBackup = await copyBackupToTarget(source.paths, target.paths, report);
  const inspection = await inspectBackup(targetRuntime, targetBackup);
  assert.equal(inspection.preview.canRestore, true);

  const registryBefore = readFileSync(target.paths.workspaceRegistryPath);
  const originalRegistryStat = statSync(target.paths.workspaceRegistryPath);
  // 让恢复前 registry 快照目录不可创建：rollback 必须失败并中止，而不是降级继续。
  mkdirSync(target.paths.stateDir, { recursive: true });
  writeFileSync(join(target.paths.stateDir, "rollback"), "not-a-directory", "utf8");

  try {
    const result = await executeRestore(targetRuntime, inspection.internal, {});
    assert.equal(result.ok, false);
    assert.equal(result.code, "RESTORE_SNAPSHOT_FAILED", JSON.stringify(result));
    assert.ok(result.cause, "被包装的底层错误原因必须保留");
    assert.ok(
      result.causeCode === "EEXIST" || result.causeCode === "ENOTDIR",
      "snapshot causeCode 应为目录创建失败：" + JSON.stringify(result.causeCode)
    );
    assert.equal(readFileSync(target.paths.workspaceRegistryPath).equals(registryBefore), true, "原 workspace.json 字节必须不变");
    assert.equal(statSync(target.paths.workspaceRegistryPath).size, originalRegistryStat.size);
    assert.equal(result.rolledBack, true, JSON.stringify(result));
    assert.equal(result.noTargetChanges, true);
    assert.equal(result.needsColdRestart, false);
    assert.equal(existsSync(join(target.paths.sessionsDir)), false, "失败时不得创建目标会话目录");
  } finally {
    restoreEnv();
  }
});

test("mid-restore write failure rolls back only this restore's writes", async () => {
  const root = mkdtempSync(join(tmpdir(), "dshm-p0-write-fail-"));
  const core = makeCore(root);
  const source = prepareSource(root, core);
  const sourceRuntime = makeRuntime(source.paths);
  const report = await createBackup(sourceRuntime, "manual", {});
  assert.equal(report.ok, true);
  assert.equal((await verifyBackupFile(source.paths, report.file)).ok, true);

  const target = prepareTarget(root, core);
  const targetRuntime = makeRuntime(target.paths);
  const targetBackup = await copyBackupToTarget(source.paths, target.paths, report);
  const inspection = await inspectBackup(targetRuntime, targetBackup);
  assert.equal(inspection.preview.canRestore, true, JSON.stringify(inspection.preview.conflicts));

  const attachment = inspection.internal.manifest.contents.attachments[0];
  assert.ok(attachment, "合成备份必须包含附件");
  const attachmentDest = join(target.paths.attachmentsDir, attachment.entry.slice(fmt.ATTACHMENT_ENTRY_PREFIX.length));
  mkdirSync(attachmentDest, { recursive: true });
  const registryBefore = readFileSync(target.paths.workspaceRegistryPath);

  try {
    const result = await executeRestore(targetRuntime, inspection.internal, {});
    assert.equal(result.ok, false, JSON.stringify(result));
    assert.equal(result.rolledBack, true, JSON.stringify(result));
    assert.equal(result.needsColdRestart, false, JSON.stringify(result));
    assert.equal(readFileSync(target.paths.workspaceRegistryPath).equals(registryBefore), true, "回滚后 registry 必须保持恢复前字节");
    assert.equal(existsSync(target.paths.sessionsDir), false, "本次创建的会话目录必须清理");
    assert.equal(existsSync(attachmentDest), true, "回滚不得删除本轮开始前已存在的附件目录");
  } finally {
    restoreEnv();
  }
});

test("early staging failure with absent registry never creates or deletes workspace.json", async () => {
  const root = mkdtempSync(join(tmpdir(), "dshm-p0-absent-"));
  const core = makeCore(root);
  const source = prepareSource(root, core);
  const sourceRuntime = makeRuntime(source.paths);
  const report = await createBackup(sourceRuntime, "manual", {});
  const target = prepareTarget(root, core);
  // 目标全新且没有 registry
  if (existsSync(target.paths.workspaceRegistryPath)) unlinkSync(target.paths.workspaceRegistryPath);
  const targetRuntime = makeRuntime(target.paths);
  const targetBackup = await copyBackupToTarget(source.paths, target.paths, report);
  const inspection = await inspectBackup(targetRuntime, targetBackup);
  assert.equal(inspection.preview.targetFresh, true);

  // 让 staging 根无法创建（已存在同名普通文件）
  mkdirSync(target.paths.stateDir, { recursive: true });
  writeFileSync(target.paths.stagingRoot, "not-a-directory", "utf8");
  await assert.rejects(executeRestore(targetRuntime, inspection.internal, {}), (error) => !!error);
  assert.equal(existsSync(target.paths.workspaceRegistryPath), false, "早期失败不得创建/误删 registry");
  restoreEnv();
});

test("successful restore then tamper detection: attachment, workspace file, session event", async () => {
  const root = mkdtempSync(join(tmpdir(), "dshm-p0-verify-"));
  const core = makeCore(root);
  const source = prepareSource(root, core);
  const sourceRuntime = makeRuntime(source.paths);
  const report = await createBackup(sourceRuntime, "manual", {});
  assert.equal(report.ok, true);
  const target = prepareTarget(root, core);
  const targetRuntime = makeRuntime(target.paths);
  const targetBackup = await copyBackupToTarget(source.paths, target.paths, report);
  const inspection = await inspectBackup(targetRuntime, targetBackup);
  assert.equal(inspection.preview.canRestore, true);

  try {
    const result = await executeRestore(targetRuntime, inspection.internal, {});
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.equal(result.needsColdRestart, true);
    assert.ok(result.registrySnapshotPath && existsSync(result.registrySnapshotPath), "恢复前 registry 快照必须落盘");

    // 用同一备份重新解压出“可信 staging”，直接执行真实复验函数
    const manifest = inspection.internal.manifest;
    const trustedStaging = join(target.paths.stateDir, "verify-staging");
    await extractZip(targetBackup, trustedStaging, {
      expectedHashes: fmt.expectedPayloadHashes(manifest),
      maxTotalBytes: fmt.MAX_BACKUP_BYTES,
      maxFileBytes: fmt.MAX_BACKUP_BYTES,
    });
    const restoredIds = {};
    for (const session of manifest.contents.sessions) restoredIds[session.id] = true;
    const baseline = await verifyRestoreForTests(targetRuntime, manifest, inspection.internal.mapping, restoredIds, trustedStaging);
    assert.equal(baseline.ok, true, JSON.stringify(baseline.errors));

    // 1) 附件篡改
    const attachment = manifest.contents.attachments[0];
    const attachmentRel = attachment.entry.slice(fmt.ATTACHMENT_ENTRY_PREFIX.length);
    const attachmentPath = join(target.paths.attachmentsDir, attachmentRel);
    const attachmentOriginal = readFileSync(attachmentPath);
    writeFileSync(attachmentPath, Buffer.from("tampered-attachment"));
    const attachmentVerify = await verifyRestoreForTests(targetRuntime, manifest, inspection.internal.mapping, restoredIds, trustedStaging);
    assert.equal(attachmentVerify.ok, false);
    assert.ok(attachmentVerify.errors.some((item) => item.indexOf("附件") !== -1));
    writeFileSync(attachmentPath, attachmentOriginal);

    // 2) 工作区产出文件篡改
    const group = manifest.contents.workspaceFiles[0];
    const groupTarget = inspection.internal.mapping.find((item) => item.from === group.workspacePath)?.to;
    assert.ok(groupTarget, "恢复映射必须包含工作区");
    const workspaceFile = join(groupTarget, group.files[0].rel);
    const workspaceOriginal = readFileSync(workspaceFile);
    writeFileSync(workspaceFile, Buffer.from("tampered-workspace-file"));
    const workspaceVerify = await verifyRestoreForTests(targetRuntime, manifest, inspection.internal.mapping, restoredIds, trustedStaging);
    assert.equal(workspaceVerify.ok, false);
    assert.ok(workspaceVerify.errors.some((item) => item.indexOf("工作区文件") !== -1));
    writeFileSync(workspaceFile, workspaceOriginal);

    // 3) 会话事件篡改（保留合法 header，只改事件内容）
    const scan = await scanSessionArtifacts(target.paths);
    const artifact = scan.artifacts[0];
    const sessionOriginal = readFileSync(artifact.filePath);
    const header = util.sessionEventLines(sessionOriginal, artifact.compression).header;
    const tamperedSession = util.compressZstdFrame(Buffer.from(JSON.stringify(header) + "\n" + JSON.stringify({ type: "message", text: "tampered" }) + "\n", "utf8"));
    writeFileSync(artifact.filePath, tamperedSession);
    const sessionVerify = await verifyRestoreForTests(targetRuntime, manifest, inspection.internal.mapping, restoredIds, trustedStaging);
    assert.equal(sessionVerify.ok, false);
    assert.ok(sessionVerify.errors.some((item) => item.indexOf("事件") !== -1 || item.indexOf("会话") !== -1));
    writeFileSync(artifact.filePath, sessionOriginal);

    const final = await verifyRestoreForTests(targetRuntime, manifest, inspection.internal.mapping, restoredIds, trustedStaging);
    assert.equal(final.ok, true, JSON.stringify(final.errors));
  } finally {
    restoreEnv();
  }
});

test("registry verification rejects legal-but-wrong workspace.json contents", async () => {
  const root = mkdtempSync(join(tmpdir(), "dshm-p0-registry-"));
  const core = makeCore(root);
  const source = prepareSource(root, core);
  const sourceRuntime = makeRuntime(source.paths);
  const report = await createBackup(sourceRuntime, "manual", {});
  assert.equal(report.ok, true);
  const target = prepareTarget(root, core);
  const targetRuntime = makeRuntime(target.paths);
  const targetBackup = await copyBackupToTarget(source.paths, target.paths, report);
  const inspection = await inspectBackup(targetRuntime, targetBackup);
  assert.equal(inspection.preview.canRestore, true);

  try {
    const result = await executeRestore(targetRuntime, inspection.internal, {});
    assert.equal(result.ok, true, JSON.stringify(result));

    // 与成功恢复相同的可信 staging；复验应能独立重建预期 registry。
    const manifest = inspection.internal.manifest;
    const trustedStaging = join(target.paths.stateDir, "registry-verify-staging");
    await extractZip(targetBackup, trustedStaging, {
      expectedHashes: fmt.expectedPayloadHashes(manifest),
      maxTotalBytes: fmt.MAX_BACKUP_BYTES,
      maxFileBytes: fmt.MAX_BACKUP_BYTES,
    });
    const restoredIds = {};
    for (const session of manifest.contents.sessions) {
      if (session.complete === true) restoredIds[session.id] = true;
    }
    const verify = () => verifyRestoreForTests(targetRuntime, manifest, inspection.internal.mapping, restoredIds, trustedStaging);
    const registryPath = target.paths.workspaceRegistryPath;
    const originalText = readFileSync(registryPath, "utf8");
    const original = JSON.parse(originalText);
    const workspaceIds = Object.keys(original.tables.workspaces);
    assert.ok(workspaceIds.length > 0, "合成 registry 必须有工作区");
    const workspaceId = workspaceIds[0];

    const baseline = await verify();
    assert.equal(baseline.ok, true, JSON.stringify(baseline.errors));

    const clone = () => JSON.parse(JSON.stringify(original));
    async function expectRegistryReject(label, text) {
      writeFileSync(registryPath, text, "utf8");
      const checked = await verify();
      assert.equal(checked.ok, false, label + " 必须使复验失败");
      assert.ok(
        checked.errors.some((item) => /workspace\.json|registry|工作区/.test(item)),
        label + " 的错误应指向 registry 内容：" + JSON.stringify(checked.errors)
      );
      writeFileSync(registryPath, originalText, "utf8");
      const restored = await verify();
      assert.equal(restored.ok, true, label + " 恢复原文后复验应重新通过");
    }

    // 1) 结构合法但为空
    await expectRegistryReject("空 registry", JSON.stringify(emptyRegistry(), null, 2) + "\n");

    // 2) 删除工作区，保持 JSON 结构合法
    const deleted = clone();
    deleted.global.workspaceIds = [];
    deleted.global.defaultWorkspaceId = null;
    deleted.tables.workspaces = {};
    await expectRegistryReject("删除工作区", JSON.stringify(deleted, null, 2) + "\n");

    // 3) 修改路径但保持字段类型合法
    const wrongPath = clone();
    wrongPath.tables.workspaces[workspaceId].path = "/synthetic/wrong-workspace";
    await expectRegistryReject("错误工作区路径", JSON.stringify(wrongPath, null, 2) + "\n");

    // 4) sessionIds 缺项 / 错项
    const missingSessions = clone();
    missingSessions.tables.workspaces[workspaceId].sessionIds = [];
    await expectRegistryReject("遗漏会话归属", JSON.stringify(missingSessions, null, 2) + "\n");
    const wrongSession = clone();
    wrongSession.tables.workspaces[workspaceId].sessionIds = ["synthetic-wrong-session"];
    await expectRegistryReject("错误会话归属", JSON.stringify(wrongSession, null, 2) + "\n");

    // 4b) 额外工作区（结构合法但不在恢复计划中）
    const extraWorkspace = clone();
    extraWorkspace.tables.workspaces["ws-extra-synthetic"] = {
      path: "/synthetic/extra-workspace",
      title: "Synthetic Extra",
      sessionIds: [],
      createdAt: "2026-10-25T00:00:00.000Z",
      updatedAt: "2026-10-25T00:00:00.000Z",
    };
    extraWorkspace.global.workspaceIds = extraWorkspace.global.workspaceIds.concat(["ws-extra-synthetic"]);
    await expectRegistryReject("额外工作区", JSON.stringify(extraWorkspace, null, 2) + "\n");

    // 4c) 工作区记录额外字段 / global 内容变化：证明比较完整 canonical 内容
    const extraField = clone();
    extraField.tables.workspaces[workspaceId].syntheticExtraField = "must-not-be-ignored";
    await expectRegistryReject("工作区额外字段", JSON.stringify(extraField, null, 2) + "\n");
    const globalChanged = clone();
    globalChanged.global.initialized = false;
    await expectRegistryReject("global 内容变化", JSON.stringify(globalChanged, null, 2) + "\n");

    // 5) 结构损坏 / 文件缺失
    await expectRegistryReject("损坏 JSON", "{not-json\n");
    unlinkSync(registryPath);
    const missing = await verify();
    assert.equal(missing.ok, false, "registry 缺失必须复验失败");
    writeFileSync(registryPath, originalText, "utf8");
    assert.equal((await verify()).ok, true);
  } finally {
    restoreEnv();
  }
});

test("lock: corrupt lock is never stolen and release never deletes another owner's lock", async () => {
  const root = mkdtempSync(join(tmpdir(), "dshm-p0-lock-"));
  const lockPath = join(root, "task.lock");
  try {
    const first = await util.acquireLock(lockPath, "A");
    const originalText = readFileSync(lockPath, "utf8");
    assert.equal(JSON.parse(originalText).pid, process.pid);
    assert.match(JSON.parse(originalText).owner, /^[0-9a-f]{32}$/);

    // 锁被破坏：B 不得抢占
    writeFileSync(lockPath, "{not-json", "utf8");
    await assert.rejects(util.acquireLock(lockPath, "B"), (error) => error && error.code === "LOCK_BUSY");
    assert.equal(readFileSync(lockPath, "utf8"), "{not-json");

    // A 的 release 无法证明所有权 → 不删除，可记录
    const release = await first.release();
    assert.equal(release.ok, false);
    assert.equal(release.reason, "lock-unreadable");
    assert.equal(readFileSync(lockPath, "utf8"), "{not-json");

    // 清掉损坏锁后 C 可获取
    unlinkSync(lockPath);
    const third = await util.acquireLock(lockPath, "C");
    assert.equal((await third.release()).ok, true);
    assert.equal(existsSync(lockPath), false);

    // owner 不匹配：A 的 release 不得删除 B 的锁
    const a = await util.acquireLock(lockPath, "A2");
    const bRecord = JSON.parse(readFileSync(lockPath, "utf8"));
    bRecord.owner = "b".repeat(32);
    bRecord.pid = 999999;
    writeFileSync(lockPath, JSON.stringify(bRecord) + "\n", "utf8");
    const mismatch = await a.release();
    assert.equal(mismatch.ok, false);
    assert.equal(mismatch.reason, "lock-owner-mismatch");
    assert.equal(JSON.parse(readFileSync(lockPath, "utf8")).owner, "b".repeat(32));
    unlinkSync(lockPath);

    // stale 锁：pid 不存在 → 清理后获取；原持有者 release 不得删除新锁
    const staleText = JSON.stringify({ pid: 999999, label: "stale", owner: "c".repeat(32), at: new Date().toISOString() }) + "\n";
    writeFileSync(lockPath, staleText, "utf8");
    const stolen = await util.acquireLock(lockPath, "D");
    const stolenRecord = JSON.parse(readFileSync(lockPath, "utf8"));
    assert.equal(stolenRecord.owner, stolen.owner);
    assert.notEqual(stolenRecord.owner, "c".repeat(32));
    await stolen.release();
    assert.equal(existsSync(lockPath), false);
    assert.equal(existsSync(lockPath + ".sweep"), false, "清理 claim 必须被移除");
  } finally {
    restoreEnv();
  }
});
