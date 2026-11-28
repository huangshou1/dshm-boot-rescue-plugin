// P1 备份容量边界 / 写后复验口径一致性（Node 24）。
//
// 使用可注入的小上限复现容量故障，生成的都是几十字节级合成文件，不生成 4 GiB。
// 执行真实 createBackup / writeZip / verifyBackupFile 路径，同时断言“写前预检”
// 与“写后复验”对同一测试包给出同一结论。
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as util from "../../lib/util.js";
import * as fmt from "../../lib/format.js";
import { createBackup, verifyBackupFile } from "../../lib/backup.js";
import { readZipEntry } from "../../lib/zip.js";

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
    coreVersion: "0.2.1-rc.2+dshm.73-cap-test",
    platform: "openharmony/arm64",
    profile: "ondevice",
    builtAt: "2026-10-25T00:00:00.000Z",
    nodeFloor: "22.17.0",
  });
  writeJson(join(core, "node_modules", "@deepseek-ai", "dsh", "package.json"), { name: "@deepseek-ai/dsh", version: "0.2.1-rc.2" });
  return core;
}

function makeInstance(root) {
  const home = join(root, "home");
  const download = join(root, "Download");
  const workspace = join(download, "com.example.capacity");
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
    bootId: "synthetic:capacity",
  };
}

function seedInstance(paths, instance) {
  const id = "capacity-session";
  const header = JSON.stringify({ type: "session", version: 4, id, createdAt: 1760000000000, isSeeded: false, delegationDepth: 0, cwd: instance.workspace });
  const event = JSON.stringify({ type: "message", text: "capacity-test-event" });
  const sessionBytes = util.compressZstdFrame(Buffer.from(header + "\n" + event + "\n", "utf8"));
  const projectDir = join(paths.sessionsDir, fmt.projectKey(instance.workspace));
  const sessionDir = join(projectDir, fmt.encodeSegment(id));
  mkdirSync(sessionDir, { recursive: true });
  writeFileSync(join(sessionDir, fmt.SESSION_LOG_BASENAME), sessionBytes);
  writeJson(paths.workspaceRegistryPath, {
    unit: { name: "workspace", version: 2 },
    global: { initialized: true, workspaceIds: ["ws-1"], archivedSessionIds: [], pinnedSessionIds: [], defaultWorkspaceId: "ws-1" },
    tables: {
      workspaces: {
        "ws-1": {
          path: instance.workspace,
          title: "Capacity",
          sessionIds: [id],
          createdAt: "2026-10-25T00:00:00.000Z",
          updatedAt: "2026-10-25T00:00:00.000Z",
        },
      },
    },
  });
  writeFileSync(join(instance.workspace, "small.bin"), Buffer.alloc(64, 7));
  mkdirSync(join(paths.attachmentsDir, "v1"), { recursive: true });
  writeFileSync(join(paths.attachmentsDir, "v1", "a.bin"), Buffer.alloc(32, 9));
}

async function prepare() {
  const root = mkdtempSync(join(tmpdir(), "dshm-capacity-"));
  const core = makeCore(root);
  const instance = makeInstance(root);
  useEnv(instance, core);
  const paths = util.resolveRuntimePaths(null);
  seedInstance(paths, instance);
  const runtime = makeRuntime(paths);
  return { root, core, instance, paths, runtime };
}

function makeManifest(entries, totalBytes) {
  return {
    format: fmt.BACKUP_FORMAT,
    formatVersion: fmt.BACKUP_FORMAT_VERSION,
    kind: "manual",
    createdAt: new Date().toISOString(),
    source: {
      coreVersion: "0.2.1-rc.2+dshm.73-cap-test",
      sessionFormatVersion: 4,
      workspaceDomainVersion: 2,
    },
    stats: { sessions: 1, workspaces: 1, workspaceFiles: 1, attachments: 1, totalBytes },
    contents: {
      sessions: [{ id: "s", cwd: "/w", createdAt: 1, file: "data/sessions/s.jsonl.zstd", size: entries, sha256: "a".repeat(64), complete: true }],
      workspaces: [],
      workspaceRegistry: null,
      workspaceFiles: [],
      attachments: [],
      plugins: { core: [], user: [] },
    },
  };
}

test("payload boundary: limit-1 rejected, exactly limit accepted, all checks before 90%", async () => {
  const { paths, runtime } = await prepare();
  try {
    const baseline = await createBackup(runtime, "manual", {});
    assert.equal(baseline.ok, true);
    const manifestBytes = await readZipEntry(baseline.file, fmt.MANIFEST_ENTRY);
    const manifest = JSON.parse(manifestBytes.toString("utf8"));
    const payloadBytes = fmt.summarizeManifestPayload(manifest).bytes;
    assert.ok(payloadBytes > 0);

    // 恰好等于上限：允许（≤ 语义）
    const atLimit = await createBackup(runtime, "manual", { limits: { maxPayloadBytes: payloadBytes } });
    assert.equal(atLimit.ok, true);

    // 超出 1 字节：在 staging/打包前失败，不能进入 90% 写后复验
    const phases = [];
    await assert.rejects(
      createBackup(runtime, "manual", {
        limits: { maxPayloadBytes: payloadBytes - 1 },
        onProgress: (phase) => phases.push(phase),
      }),
      (error) => error && error.code === "BACKUP_TOO_LARGE"
    );
    assert.ok(phases.indexOf("verifying") === -1, "容量超限不得拖到写后复验阶段：" + phases.join(","));
    assert.ok(phases.indexOf("packing") === -1, "容量超限应在打包前发现：" + phases.join(","));

    // 写前/写后对同一包使用同一上限必须一致拒绝
    const verify = await verifyBackupFile(paths, baseline.file, { limits: { maxPayloadBytes: payloadBytes - 1 } });
    assert.equal(verify.ok, false);
    assert.ok(verify.errors.some((item) => item.indexOf("backup-too-large") !== -1 || item.indexOf("超过") !== -1), JSON.stringify(verify.errors));
  } finally {
    restoreEnv();
  }
});

test("manifest read limit fails before packing (no 90% ZIP_LIMIT surprise)", async () => {
  const { runtime } = await prepare();
  try {
    const phases = [];
    await assert.rejects(
      createBackup(runtime, "manual", {
        limits: { maxManifestBytes: 128 },
        onProgress: (phase) => phases.push(phase),
      }),
      (error) => error && error.code === "BACKUP_TOO_LARGE" && /manifest/i.test(error.message)
    );
    assert.ok(phases.indexOf("verifying") === -1, "manifest 超限必须在打包前失败：" + phases.join(","));
  } finally {
    restoreEnv();
  }
});

test("single-entry and entry-count limits are enforced before writing", async () => {
  const { runtime } = await prepare();
  try {
    const phases = [];
    await assert.rejects(
      createBackup(runtime, "manual", {
        limits: { maxSingleEntryBytes: 8 },
        onProgress: (phase) => phases.push(phase),
      }),
      (error) => error && error.code === "ZIP_LIMIT"
    );
    assert.ok(phases.indexOf("packing") === -1, phases.join(","));

    await assert.rejects(
      createBackup(runtime, "manual", { limits: { maxEntries: 2 } }),
      (error) => error && error.code === "ZIP_LIMIT"
    );
  } finally {
    restoreEnv();
  }
});

test("fmt.validateManifest boundary matrix is inclusive and consistent", () => {
  const total = 10;
  const manifest = makeManifest(total, total);
  const at = fmt.validateManifest(manifest, { maxPayloadBytes: total, maxEntries: 10 });
  assert.equal(at.ok, true, at.errors.join(","));
  const under = fmt.validateManifest(manifest, { maxPayloadBytes: total - 1, maxEntries: 10 });
  assert.equal(under.ok, false);
  assert.ok(under.errors.some((item) => item.indexOf("backup-too-large") !== -1));
  const over = fmt.validateManifest(makeManifest(total + 1, total + 1), { maxPayloadBytes: total, maxEntries: 10 });
  assert.equal(over.ok, false);

  // entries = 内容 1 + manifest/plugins 2（无 registry）= 3；恰好 3 允许，2 拒绝
  assert.equal(fmt.validateManifest(manifest, { maxEntries: 3 }).ok, true);
  const tooFewEntries = fmt.validateManifest(manifest, { maxEntries: 2 });
  assert.equal(tooFewEntries.ok, false);
  assert.ok(tooFewEntries.errors.some((item) => item.indexOf("too-many-files") !== -1));

  // manifest 读取上限与 ZIP 模块常量必须一致，防止“写入接受、复验拒绝”漂移
  assert.equal(fmt.MAX_MANIFEST_BYTES, 8 * 1024 * 1024);
  const zipSource = readFileSync(new URL("../../lib/zip.js", import.meta.url), "utf8");
  assert.match(zipSource, /maxManifestBytes:\s*8 \* 1024 \* 1024/);
});

test("failed capacity run leaves no published backup and keeps pre-existing backups", async () => {
  const { paths, runtime } = await prepare();
  try {
    const oldBackup = await createBackup(runtime, "manual", {});
    assert.equal(oldBackup.ok, true);
    const oldSha = await util.sha256File(oldBackup.file);
    await assert.rejects(createBackup(runtime, "manual", { limits: { maxPayloadBytes: 1 } }), (error) => error && error.code === "BACKUP_TOO_LARGE");
    assert.equal(existsSync(oldBackup.file), true, "失败不得删除既有备份");
    assert.equal(await util.sha256File(oldBackup.file), oldSha, "既有备份字节不得改变");
    const verify = await verifyBackupFile(paths, oldBackup.file);
    assert.equal(verify.ok, true, JSON.stringify(verify.errors));
  } finally {
    restoreEnv();
  }
});
