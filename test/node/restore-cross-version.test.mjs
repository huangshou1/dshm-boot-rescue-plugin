// r17 跨核心版本恢复（core-mismatch）真实验证：HTTP 服务端 + 合成备份 + 全新合成目标。
//
// 覆盖：exact 保持原流程、跨版本只读预览、版本/差异/风险列表、服务端独立跨版本确认、
// 未知/格式不兼容仍 fail closed、执行前版本元组复核、写入中途失败回滚、回滚失败反馈。
// 全部使用临时 DSHM home / 临时 core / 合成会话、附件、工作区与 ZIP；不触碰真实数据。
// 状态：本机无可执行 node，本文件未在本机执行（需外部 Node 24 / Linux x64）。
import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { Readable } from "node:stream";
import * as util from "../../lib/util.js";
import * as fmt from "../../lib/format.js";
import { createBackupService, startJobForTests } from "../../lib/backup-service.js";
import { inspectBackup, executeRestore, rollbackRestore } from "../../lib/restore.js";

const ENV_SNAPSHOT = {};
for (const key of Object.keys(process.env)) ENV_SNAPSHOT[key] = process.env[key];

function restoreEnv() {
  for (const key of Object.keys(process.env)) {
    if (!Object.prototype.hasOwnProperty.call(ENV_SNAPSHOT, key)) delete process.env[key];
  }
  for (const key of Object.keys(ENV_SNAPSHOT)) process.env[key] = ENV_SNAPSHOT[key];
}

function writeJson(file, value) {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify(value, null, 2) + "\n", "utf8");
}

const SRC_CORE = "0.2.1-rc.2+dshm.73-r17-src";
const TGT_CORE = "0.2.1-rc.2+dshm.90-r17-tgt";
const OTHER_CORE = "0.2.1-rc.2+dshm.91-r17-other";
const SESSION_ID = "synthetic-session-r17";
const ATTACHMENT_REL = "v1/synthetic-r17.bin";

function makeCore(root, name, version) {
  const core = join(root, name + "-core");
  writeJson(join(core, "dshm-core.json"), {
    coreVersion: version,
    platform: "openharmony/arm64",
    profile: "ondevice",
    builtAt: "2026-12-04T00:00:00.000Z",
    nodeFloor: "22.17.0",
  });
  // 上游 DSH 版本保持一致：本组测试只验证“核心不同、数据格式一致”。
  writeJson(join(core, "node_modules", "@deepseek-ai", "dsh", "package.json"), { name: "@deepseek-ai/dsh", version: "0.2.1-rc.2" });
  return core;
}

function makeInstance(root, name) {
  const home = join(root, name, "home");
  const download = join(root, name, "Download");
  const workspace = join(download, "com.example.r17");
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

function preparePaths(instance, core) {
  useEnv(instance, core);
  const profileDir = join(instance.home, "profiles", "ondevice");
  writeJson(join(profileDir, "package.json"), {
    name: "ondevice",
    private: true,
    dsh: { profile: { bundles: [], patchReload: true, removeBundles: [] } },
  });
  writeJson(join(instance.home, "dshm-boot-rescue", "config.json"), {
    minFreeBytes: 1,
    keepBaseline: 10,
    keepEmergency: 10,
    baseline: { enabled: false, delayMs: 0, minIntervalMs: 1 },
    emergency: { enabled: false, minIntervalMs: 1 },
  });
  return util.resolveRuntimePaths(null);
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
      __autoWritePaused: false,
      __loadError: "",
    },
    logger: { info() {}, warn() {}, error() {} },
    state: { version: 1, lastBaseline: null, lastManual: null, lastEmergency: null, lastRestore: null, verified: {}, backupOrigins: {} },
    previews: {},
    job: null,
    bootId: "synthetic:r17",
  };
}

function headerLine(id, cwd) {
  return JSON.stringify({ type: "session", version: fmt.SESSION_FORMAT_VERSION, id, createdAt: 1760000000000, isSeeded: false, delegationDepth: 0, cwd });
}

function multiFrameSession(id, cwd) {
  const first =
    headerLine(id, cwd) +
    "\n" +
    JSON.stringify({ type: "message", text: "event-1" }) +
    "\n" +
    JSON.stringify({ type: "message", text: "event-2" }) +
    "\n";
  const second = JSON.stringify({ type: "message", text: "event-3" }) + "\n";
  return Buffer.concat([util.compressZstdFrame(Buffer.from(first, "utf8")), util.compressZstdFrame(Buffer.from(second, "utf8"))]);
}

function makeRegistry(workspacePath, sessionId) {
  return {
    unit: { name: "workspace", version: fmt.WORKSPACE_DOMAIN_VERSION },
    global: { initialized: true, workspaceIds: ["ws-1"], archivedSessionIds: [], pinnedSessionIds: [], defaultWorkspaceId: "ws-1" },
    tables: {
      workspaces: {
        "ws-1": {
          path: workspacePath,
          title: "r17",
          sessionIds: [sessionId],
          createdAt: "2026-12-04T00:00:00.000Z",
          updatedAt: "2026-12-04T00:00:00.000Z",
        },
      },
    },
  };
}

function emptyRegistry() {
  return {
    unit: { name: "workspace", version: fmt.WORKSPACE_DOMAIN_VERSION },
    global: { initialized: true, workspaceIds: [], archivedSessionIds: [], pinnedSessionIds: [], defaultWorkspaceId: null },
    tables: { workspaces: {} },
  };
}

function makeReq(body) {
  const req = Readable.from([Buffer.from(JSON.stringify(body || {}), "utf8")]);
  req.method = "POST";
  req.headers = { host: "127.0.0.1:3120", "content-type": "application/json", "sec-fetch-site": "same-origin" };
  req.socket = { remoteAddress: "127.0.0.1" };
  return req;
}

function makeRes() {
  return {
    status: 0,
    headers: null,
    body: "",
    writableEnded: false,
    writeHead(status, headers) {
      this.status = status;
      this.headers = headers || null;
    },
    end(text) {
      if (text !== undefined && text !== null) this.body += String(text);
      this.writableEnded = true;
    },
  };
}

async function post(service, path, body) {
  const res = makeRes();
  await service.handle(makeReq(body), res, path);
  let parsed = null;
  try {
    parsed = res.body ? JSON.parse(res.body) : null;
  } catch (_) {
    parsed = null;
  }
  return { status: res.status, body: parsed };
}

async function waitForJob(service, timeoutMs) {
  const deadline = Date.now() + (timeoutMs || 30000);
  let last = null;
  while (Date.now() < deadline) {
    const state = await service.buildState();
    last = state;
    if (state.job && state.job.running === false) return state;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error("job did not finish in time: " + JSON.stringify(last && last.job));
}

function createService() {
  const service = createBackupService({}, {});
  service.applyCoexistence({ state: "absent", writeAllowed: true });
  return service;
}

async function makeSource(root, coreVersion) {
  const instance = makeInstance(root, "source");
  const core = makeCore(root, "source", coreVersion || SRC_CORE);
  const paths = preparePaths(instance, core);
  writeJson(paths.workspaceRegistryPath, makeRegistry(instance.workspace, SESSION_ID));
  const sessionDir = join(paths.sessionsDir, fmt.projectKey(instance.workspace), fmt.encodeSegment(SESSION_ID));
  mkdirSync(sessionDir, { recursive: true });
  writeFileSync(join(sessionDir, fmt.SESSION_LOG_BASENAME), multiFrameSession(SESSION_ID, instance.workspace));
  writeFileSync(join(instance.workspace, "notes.txt"), "synthetic-r17-workspace\n", "utf8");
  mkdirSync(join(paths.attachmentsDir, "v1"), { recursive: true });
  writeFileSync(join(paths.attachmentsDir, ATTACHMENT_REL), Buffer.from("synthetic-r17-attachment"));
  const service = createService();
  const started = await post(service, "/backup/api/backup", { kind: "manual", confirm: true });
  assert.equal(started.status, 202, JSON.stringify(started.body));
  const done = await waitForJob(service);
  assert.equal(done.job.phase, "done", JSON.stringify(done.job));
  assert.equal(done.job.result.ok, true, JSON.stringify(done.job.result));
  assert.equal(done.job.triggerSource, "user-manual");
  assert.equal(done.job.result.triggerSource, "user-manual");
  return { instance, core, paths, service, report: done.job.result };
}

function makeTarget(root, name, coreVersion) {
  const instance = makeInstance(root, name);
  const core = makeCore(root, name, coreVersion || TGT_CORE);
  const paths = preparePaths(instance, core);
  writeJson(paths.workspaceRegistryPath, emptyRegistry());
  return { instance, core, paths };
}

const SOURCE_CACHE = new Map();
async function sourceFor(root) {
  if (!SOURCE_CACHE.has(root)) SOURCE_CACHE.set(root, await makeSource(root, SRC_CORE));
  return SOURCE_CACHE.get(root);
}

function copyBackup(report, targetPaths) {
  mkdirSync(targetPaths.backupDir, { recursive: true });
  const destination = join(targetPaths.backupDir, report.name);
  writeFileSync(destination, readFileSync(report.file));
  return destination;
}

async function crossTarget(root, name, coreVersion) {
  const source = await sourceFor(root);
  const target = makeTarget(root, name, coreVersion || TGT_CORE);
  const backupFile = copyBackup(source.report, target.paths);
  const service = createService();
  const inspected = await post(service, "/backup/api/inspect", { file: backupFile });
  assert.equal(inspected.status, 202, JSON.stringify(inspected.body));
  const done = await waitForJob(service);
  assert.equal(done.job.phase, "done", JSON.stringify(done.job));
  return { target, backupFile, service, preview: done.job.result.preview, previewId: done.job.result.previewId };
}

// ── 1) exact 同版本保持原行为 ──────────────────────────────────────────────
test("exact same-version restore stays on the original path (no cross-version confirm)", async () => {
  const root = mkdtempSync(join(tmpdir(), "dshm-r17-exact-"));
  try {
    const source = await sourceFor(root);
    const target = makeTarget(root, "target", SRC_CORE);
    const backupFile = copyBackup(source.report, target.paths);
    const service = createService();
    const inspected = await post(service, "/backup/api/inspect", { file: backupFile });
    assert.equal(inspected.status, 202, JSON.stringify(inspected.body));
    const done = await waitForJob(service);
    const preview = done.job.result.preview;
    assert.equal(preview.versionLevel, "exact");
    assert.equal(preview.restoreMode, "exact");
    assert.equal(preview.crossVersionRequired, false);
    assert.deepEqual(preview.crossVersionRisks, []);
    assert.equal(preview.crossVersionNotice, "");

    const restore = await post(service, "/backup/api/restore", { confirm: true, previewId: done.job.result.previewId });
    assert.equal(restore.status, 202, JSON.stringify(restore.body));
    const finished = await waitForJob(service);
    assert.equal(finished.job.phase, "done", JSON.stringify(finished.job));
    assert.equal(finished.job.result.ok, true);
    assert.equal(finished.job.result.restoreMode, "exact");
    assert.equal(finished.job.result.needsColdRestart, true);
    assert.equal(finished.job.result.crossVersionNotice, "");
  } finally {
    restoreEnv();
  }
});

// ── 2) 核心不同但格式一致：预览成功并标记 cross-version ─────────────────────
test("core mismatch with identical formats previews as cross-version", async () => {
  const root = mkdtempSync(join(tmpdir(), "dshm-r17-cross-preview-"));
  try {
    const ctx = await crossTarget(root, "target");
    const preview = ctx.preview;
    assert.equal(preview.versionLevel, "core-mismatch");
    assert.equal(preview.restoreMode, "cross-version");
    assert.equal(preview.crossVersionRequired, true);
    assert.equal(preview.crossVersion, true);
    assert.equal(preview.canRestore, true);
    assert.equal(preview.targetFresh, true);
    assert.ok(preview.previewId);
    // 3) 来源/目标版本、差异、风险列表
    assert.equal(preview.versions.source.coreVersion, SRC_CORE);
    assert.equal(preview.versions.target.coreVersion, TGT_CORE);
    assert.equal(preview.versions.source.sessionFormatVersion, fmt.SESSION_FORMAT_VERSION);
    assert.equal(preview.versions.target.sessionFormatVersion, fmt.SESSION_FORMAT_VERSION);
    assert.equal(preview.versions.source.workspaceDomainVersion, fmt.WORKSPACE_DOMAIN_VERSION);
    assert.equal(preview.versions.target.workspaceDomainVersion, fmt.WORKSPACE_DOMAIN_VERSION);
    assert.ok(preview.versionDifferences.some((item) => item.field === "coreVersion"));
    assert.equal(preview.versionDifferences.some((item) => item.field === "sessionFormatVersion"), false);
    assert.equal(Array.isArray(preview.crossVersionRisks), true);
    assert.equal(preview.crossVersionRisks.length, 7);
    assert.equal(preview.crossVersionRisks[0].id, "session-open");
    assert.equal(preview.crossVersionNotice, "核心版本不一致，本次属于跨版本恢复，不属于同版本恢复。");
    // 服务端 internal 也冻结了完整版本元组
    const internal = ctx.service.runtime.previews[ctx.previewId];
    assert.ok(internal && internal.versionTuple);
    assert.equal(internal.versionTuple.source.coreVersion, SRC_CORE);
    assert.equal(internal.versionTuple.target.coreVersion, TGT_CORE);
  } finally {
    restoreEnv();
  }
});

// ── 4) 未提交 crossVersionConfirm：拒绝且无目标写入 ────────────────────────
test("cross-version restore without crossVersionConfirm creates no task and writes nothing", async () => {
  const root = mkdtempSync(join(tmpdir(), "dshm-r17-cross-noconfirm-"));
  try {
    const ctx = await crossTarget(root, "target");
    // crossTarget 已经完成 inspect：这里已存在一个 phase=done 的 inspect 任务。
    // 安全条件应是“没有创建新的 restore 任务”，而不是“不存在任何历史任务”。
    const before = await ctx.service.buildState();
    assert.equal(before.job.kind, "inspect", JSON.stringify(before.job));
    assert.equal(before.job.phase, "done", JSON.stringify(before.job));
    const inspectJobId = before.job.id;
    assert.ok(inspectJobId);
    const registryBefore = readFileSync(ctx.target.paths.workspaceRegistryPath);
    const response = await post(ctx.service, "/backup/api/restore", { confirm: true, previewId: ctx.previewId });
    assert.equal(response.status, 409, JSON.stringify(response.body));
    assert.equal(response.body.code, "CROSS_VERSION_CONFIRM_REQUIRED");
    const state = await ctx.service.buildState();
    assert.equal(state.job.kind, "inspect", "拒绝时不得创建恢复任务");
    assert.equal(state.job.phase, "done");
    assert.equal(state.job.id, inspectJobId, "原 inspect 任务必须保持不变");
    assert.equal(readFileSync(ctx.target.paths.workspaceRegistryPath).equals(registryBefore), true);
    assert.equal(existsSync(ctx.target.paths.sessionsDir), false, "拒绝时不得创建会话目录/staging 写入目标");
    assert.ok(ctx.service.runtime.previews[ctx.previewId], "拒绝后预览必须保留，便于重新阅读风险后确认");
  } finally {
    restoreEnv();
  }
});

// ── 8) allowVersionMismatch 不能替代跨版本确认 ────────────────────────────
test("allowVersionMismatch and other client fields never replace crossVersionConfirm", async () => {
  const root = mkdtempSync(join(tmpdir(), "dshm-r17-cross-bypass-"));
  try {
    const ctx = await crossTarget(root, "target");
    const before = await ctx.service.buildState();
    assert.equal(before.job.kind, "inspect", JSON.stringify(before.job));
    assert.equal(before.job.phase, "done", JSON.stringify(before.job));
    const inspectJobId = before.job.id;
    assert.ok(inspectJobId);
    for (const body of [
      { confirm: true, previewId: ctx.previewId, allowVersionMismatch: true },
      { confirm: true, previewId: ctx.previewId, requiresVersionConfirm: false },
      // 第三个请求必须同时带普通 confirm:true，否则先撞 CONFIRM_REQUIRED，测不到跨版本门槛。
      { confirm: true, previewId: ctx.previewId, crossVersionConfirm: false },
    ]) {
      const response = await post(ctx.service, "/backup/api/restore", body);
      assert.equal(response.status, 409, JSON.stringify(body) + " => " + JSON.stringify(response.body));
      assert.equal(response.body.code, "CROSS_VERSION_CONFIRM_REQUIRED", JSON.stringify(response.body));
      const state = await ctx.service.buildState();
      assert.equal(state.job.kind, "inspect", "不得创建恢复任务：" + JSON.stringify(body));
      assert.equal(state.job.phase, "done", JSON.stringify(body));
      assert.equal(state.job.id, inspectJobId, "原 inspect 任务必须保持不变：" + JSON.stringify(body));
      assert.ok(ctx.service.runtime.previews[ctx.previewId], "原预览必须保留：" + JSON.stringify(body));
    }
    const after = await ctx.service.buildState();
    assert.equal(after.job.kind, "inspect");
    assert.equal(after.job.phase, "done");
    assert.equal(after.job.id, inspectJobId);
  } finally {
    restoreEnv();
  }
});

// ── 5/6) 正确确认后实际恢复合成会话/工作区/附件/registry，并返回跨版本提示 ──
test("confirmed cross-version restore writes synthetic sessions, workspace file, attachment and registry", async () => {
  const root = mkdtempSync(join(tmpdir(), "dshm-r17-cross-ok-"));
  try {
    const ctx = await crossTarget(root, "target");
    const response = await post(ctx.service, "/backup/api/restore", { confirm: true, crossVersionConfirm: true, previewId: ctx.previewId });
    assert.equal(response.status, 202, JSON.stringify(response.body));
    const done = await waitForJob(ctx.service);
    assert.equal(done.job.phase, "done", JSON.stringify(done.job));
    const result = done.job.result;
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.equal(result.restoreMode, "cross-version");
    assert.equal(result.crossVersion, true);
    assert.equal(result.versionLevel, "core-mismatch");
    assert.equal(result.sourceVersions.coreVersion, SRC_CORE);
    assert.equal(result.targetVersions.coreVersion, TGT_CORE);
    assert.equal(result.restoredSessions, 1);
    assert.equal(result.restoredAttachments, 1);
    assert.equal(result.restoredWorkspaceFiles, 1);
    assert.equal(result.needsColdRestart, true);
    assert.match(result.crossVersionNotice, /不代表目标核心已通过兼容性验收/);
    assert.match(result.crossVersionNotice, /冷重启/);

    const restoredRegistry = JSON.parse(readFileSync(ctx.target.paths.workspaceRegistryPath, "utf8"));
    const workspaceId = Object.keys(restoredRegistry.tables.workspaces)[0];
    assert.ok(workspaceId, "跨版本恢复必须写回 registry");
    const restoredWorkspace = restoredRegistry.tables.workspaces[workspaceId].path;
    assert.ok(existsSync(join(restoredWorkspace, "notes.txt")), "工作区文件必须恢复");
    assert.equal(readFileSync(join(restoredWorkspace, "notes.txt"), "utf8"), "synthetic-r17-workspace\n");
    assert.ok(existsSync(join(ctx.target.paths.attachmentsDir, ATTACHMENT_REL)), "附件必须恢复");
    const scan = await util.listBackupEntries(ctx.target.paths.backupDir);
    assert.ok(scan.length >= 1);
    assert.equal(existsSync(ctx.target.paths.sessionsDir), true, "会话目录必须恢复");
    const state = await ctx.service.buildState();
    assert.equal(state.restore.pendingRestart, true);
    assert.equal(state.restore.lastResult.ok, true);
    assert.equal(state.restore.lastResult.restoreMode, "cross-version");
  } finally {
    restoreEnv();
  }
});

// ── 7) 直接调用 executeRestore：未跨版本确认仍拒绝 ────────────────────────
test("executeRestore independently rejects a cross-version preview without crossVersionConfirm", async () => {
  const root = mkdtempSync(join(tmpdir(), "dshm-r17-direct-exec-"));
  try {
    const source = await sourceFor(root);
    const target = makeTarget(root, "target");
    const backupFile = copyBackup(source.report, target.paths);
    const runtime = makeRuntime(target.paths);
    const inspection = await inspectBackup(runtime, backupFile);
    assert.equal(inspection.preview.restoreMode, "cross-version");
    const registryBefore = readFileSync(target.paths.workspaceRegistryPath);
    for (const options of [{}, { confirm: true }, { allowVersionMismatch: true }, { crossVersionConfirm: false }]) {
      await assert.rejects(
        () => executeRestore(runtime, inspection.internal, options),
        (error) => error && error.code === "CROSS_VERSION_CONFIRM_REQUIRED",
        JSON.stringify(options)
      );
    }
    assert.equal(readFileSync(target.paths.workspaceRegistryPath).equals(registryBefore), true);
  } finally {
    restoreEnv();
  }
});

// ── 9) 核心未知：即使所有确认字段为 true 也拒绝 ────────────────────────────
test("unknown core version is rejected even with every confirmation flag set", async () => {
  const root = mkdtempSync(join(tmpdir(), "dshm-r17-unknown-core-"));
  try {
    const source = await sourceFor(root);
    const target = makeTarget(root, "target", "unknown");
    const backupFile = copyBackup(source.report, target.paths);
    const service = createService();
    const inspected = await post(service, "/backup/api/inspect", { file: backupFile });
    assert.equal(inspected.status, 202, JSON.stringify(inspected.body));
    const done = await waitForJob(service);
    assert.equal(done.job.phase, "failed", JSON.stringify(done.job));
    assert.equal(done.job.error.code, "BACKUP_VERSION_UNKNOWN", JSON.stringify(done.job.error));
    assert.equal(service.runtime.previews && Object.keys(service.runtime.previews).length, 0, "未知版本不得生成可提交预览");

    // 即使伪造 internal 并提交全部确认字段，executeRestore 仍必须拒绝。
    const runtime = makeRuntime(target.paths);
    const forged = {
      canRestore: true,
      conflicts: [],
      versionLevel: "exact",
      restoreMode: "exact",
      manifest: { source: { coreVersion: "unknown", upstreamDshVersion: "0.2.1-rc.2", sessionFormatVersion: 4, workspaceDomainVersion: 2 } },
      filePath: backupFile,
    };
    await assert.rejects(
      () => executeRestore(runtime, forged, { crossVersionConfirm: true, confirm: true }),
      (error) => error && error.code === "BACKUP_VERSION_UNKNOWN"
    );
  } finally {
    restoreEnv();
  }
});

// ── 10/11) 会话/工作区格式不同或未知：继续 fail closed ─────────────────────
test("session/workspace format mismatch or unknown stays fail closed", async () => {
  const exact = {
    coreVersion: "a",
    upstreamDshVersion: "b",
    sessionFormatVersion: fmt.SESSION_FORMAT_VERSION,
    workspaceDomainVersion: fmt.WORKSPACE_DOMAIN_VERSION,
  };
  const sessionDiff = fmt.describeVersionComparison({ ...exact, sessionFormatVersion: fmt.SESSION_FORMAT_VERSION + 1 }, exact);
  assert.equal(sessionDiff.level, "format-mismatch");
  assert.equal(sessionDiff.restoreMode, null);
  assert.equal(sessionDiff.crossVersionAllowed, false);
  const workspaceDiff = fmt.describeVersionComparison({ ...exact, workspaceDomainVersion: fmt.WORKSPACE_DOMAIN_VERSION + 1 }, exact);
  assert.equal(workspaceDiff.level, "format-mismatch");
  assert.equal(workspaceDiff.restoreMode, null);
  const sessionUnknown = fmt.describeVersionComparison({ ...exact, sessionFormatVersion: null }, exact);
  assert.equal(sessionUnknown.level, "unknown");
  assert.equal(sessionUnknown.restoreMode, null);
  const workspaceUnknown = fmt.describeVersionComparison({ ...exact, workspaceDomainVersion: undefined }, exact);
  assert.equal(workspaceUnknown.level, "unknown");
  assert.equal(workspaceUnknown.restoreMode, null);
  // 清单结构校验不得放宽：源会话格式不是当前版本时必须在 manifest 阶段拒绝。
  const manifest = {
    format: fmt.BACKUP_FORMAT,
    formatVersion: fmt.BACKUP_FORMAT_VERSION,
    kind: "manual",
    createdAt: "2026-12-04T00:00:00.000Z",
    source: { ...exact, sessionFormatVersion: fmt.SESSION_FORMAT_VERSION + 1 },
    contents: { sessions: [], workspaces: [], workspaceFiles: [], attachments: [], plugins: { user: [], core: [] } },
    stats: {},
  };
  const checked = fmt.validateManifest(manifest);
  assert.equal(checked.ok, false);
  assert.ok(checked.errors.some((item) => item.indexOf("bad-source-sessionFormatVersion") === 0), JSON.stringify(checked.errors));
});

// ── 12) 预览后目标核心变成另一个不匹配版本：执行前复核拒绝 ─────────────────
test("target core changing to another mismatched version after preview is rejected before writes", async () => {
  const root = mkdtempSync(join(tmpdir(), "dshm-r17-cross-stale-version-"));
  try {
    const ctx = await crossTarget(root, "target");
    writeJson(join(ctx.target.core, "dshm-core.json"), {
      coreVersion: OTHER_CORE,
      platform: "openharmony/arm64",
      profile: "ondevice",
      builtAt: "2026-12-04T00:00:00.000Z",
      nodeFloor: "22.17.0",
    });
    const registryBefore = readFileSync(ctx.target.paths.workspaceRegistryPath);
    const response = await post(ctx.service, "/backup/api/restore", { confirm: true, crossVersionConfirm: true, previewId: ctx.previewId });
    assert.equal(response.status, 202, JSON.stringify(response.body));
    const done = await waitForJob(ctx.service);
    assert.equal(done.job.phase, "failed", JSON.stringify(done.job));
    assert.equal(done.job.error.code, "RESTORE_VERSION_CHANGED", JSON.stringify(done.job.error));
    assert.match(done.job.error.message, /核心版本/);
    assert.equal(readFileSync(ctx.target.paths.workspaceRegistryPath).equals(registryBefore), true, "版本变化时必须零写入");
    assert.equal(done.job.error.noTargetChanges, true);
  } finally {
    restoreEnv();
  }
});

// ── 13) 预览后备份变化 / 预览过期 / 非全新目标 / 任务忙 不得回归 ───────────
test("cross-version preview still rejects changed backup, expired preview, non-fresh target and busy job", async () => {
  const root = mkdtempSync(join(tmpdir(), "dshm-r17-cross-guards-"));
  try {
    // 备份变化
    const changedCtx = await crossTarget(root, "changed");
    const bytes = readFileSync(changedCtx.backupFile);
    bytes[Math.floor(bytes.length / 2)] ^= 0xff;
    writeFileSync(changedCtx.backupFile, bytes);
    const changedResponse = await post(changedCtx.service, "/backup/api/restore", { confirm: true, crossVersionConfirm: true, previewId: changedCtx.previewId });
    assert.equal(changedResponse.status, 202, JSON.stringify(changedResponse.body));
    const changedDone = await waitForJob(changedCtx.service);
    assert.equal(changedDone.job.error.code, "BACKUP_CHANGED", JSON.stringify(changedDone.job.error));

    // 预览过期
    const expiredCtx = await crossTarget(root, "expired");
    expiredCtx.service.runtime.previews[expiredCtx.previewId].createdAt = Date.now() - 31 * 60 * 1000;
    const expiredResponse = await post(expiredCtx.service, "/backup/api/restore", { confirm: true, crossVersionConfirm: true, previewId: expiredCtx.previewId });
    assert.equal(expiredResponse.status, 409, JSON.stringify(expiredResponse.body));
    assert.equal(expiredResponse.body.code, "PREVIEW_EXPIRED");

    // 非全新目标：预览阶段即拒绝
    const notFresh = makeTarget(root, "not-fresh");
    const dirtyDir = join(notFresh.paths.sessionsDir, "p1", "%ZZ");
    mkdirSync(dirtyDir, { recursive: true });
    const notFreshFile = copyBackup((await sourceFor(root)).report, notFresh.paths);
    const notFreshService = createService();
    const notFreshInspect = await post(notFreshService, "/backup/api/inspect", { file: notFreshFile });
    assert.equal(notFreshInspect.status, 202, JSON.stringify(notFreshInspect.body));
    const notFreshDone = await waitForJob(notFreshService);
    assert.equal(notFreshDone.job.phase, "failed", JSON.stringify(notFreshDone.job));
    assert.equal(notFreshDone.job.error.code, "TARGET_NOT_FRESH", JSON.stringify(notFreshDone.job.error));

    // 任务忙：不创建第二个任务
    const busyCtx = await crossTarget(root, "busy");
    let release;
    const gate = new Promise((resolve) => {
      release = resolve;
    });
    const blocker = startJobForTests(
      busyCtx.service.runtime,
      "verify",
      async function () {
        await gate;
        return { ok: true };
      },
      { readOnly: true }
    );
    const busyResponse = await post(busyCtx.service, "/backup/api/restore", { confirm: true, crossVersionConfirm: true, previewId: busyCtx.previewId });
    assert.equal(busyResponse.status, 409, JSON.stringify(busyResponse.body));
    assert.equal(busyResponse.body.code, "JOB_BUSY");
    release();
    const busyDone = await waitForJob(busyCtx.service);
    assert.equal(busyDone.job.id, blocker);
  } finally {
    restoreEnv();
  }
});

// ── 14) 写入中途失败：原因明确 + 完整回滚 ─────────────────────────────────
test("mid-restore write failure during a confirmed cross-version restore rolls back completely", async () => {
  const root = mkdtempSync(join(tmpdir(), "dshm-r17-cross-writefail-"));
  try {
    const ctx = await crossTarget(root, "target");
    const internal = ctx.service.runtime.previews[ctx.previewId];
    const attachment = internal.manifest.contents.attachments[0];
    assert.ok(attachment);
    // 在附件目标位置放一个非空目录：写入必然失败，触发回滚路径。
    const attachmentDest = join(ctx.target.paths.attachmentsDir, attachment.entry.slice(fmt.ATTACHMENT_ENTRY_PREFIX.length));
    mkdirSync(attachmentDest, { recursive: true });
    writeFileSync(join(attachmentDest, "untracked.txt"), "pre-existing", "utf8");
    const registryBefore = readFileSync(ctx.target.paths.workspaceRegistryPath);

    const response = await post(ctx.service, "/backup/api/restore", { confirm: true, crossVersionConfirm: true, previewId: ctx.previewId });
    assert.equal(response.status, 202, JSON.stringify(response.body));
    const done = await waitForJob(ctx.service);
    assert.equal(done.job.phase, "failed", JSON.stringify(done.job));
    const result = done.job.result;
    assert.equal(result.ok, false);
    assert.ok(result.code, "失败结果必须带错误码：" + JSON.stringify(result));
    assert.ok(result.error, "失败结果必须带具体原因：" + JSON.stringify(result));
    assert.equal(result.rolledBack, true, JSON.stringify(result));
    assert.equal(result.needsColdRestart, false, JSON.stringify(result));
    assert.equal(readFileSync(ctx.target.paths.workspaceRegistryPath).equals(registryBefore), true, "回滚后 registry 必须保持恢复前字节");
    assert.equal(existsSync(join(ctx.target.paths.sessionsDir)), false, "本次创建的会话目录必须清理");
    assert.equal(existsSync(attachmentDest), true, "回滚不得删除本轮开始前已存在的目录");
    assert.doesNotMatch(String(result.reportText || ""), /恢复已完成/);
  } finally {
    restoreEnv();
  }
});

// ── 15) 回滚失败：部分修改警告 + 快照路径 + needsColdRestart ───────────────
test("rollback failure surfaces partial modification, snapshot path and needsColdRestart", async () => {
  const root = mkdtempSync(join(tmpdir(), "dshm-r17-cross-rollbackfail-"));
  try {
    const instance = makeInstance(root, "journal");
    const core = makeCore(root, "journal", TGT_CORE);
    const paths = preparePaths(instance, core);
    writeJson(paths.workspaceRegistryPath, emptyRegistry());
    const runtime = { paths, logger: { info() {}, warn() {}, error() {} } };
    // 本次恢复创建的目录里已存在未跟踪文件：rmdir 必须失败并被如实记录。
    const createdDir = join(paths.home, "r17-created-nonempty");
    mkdirSync(createdDir, { recursive: true });
    writeFileSync(join(createdDir, "untracked.bin"), "x", "utf8");
    const rollback = await rollbackRestore(
      runtime,
      {
        stagingDir: join(paths.stagingRoot, "r17-staging"),
        createdFiles: [],
        createdDirs: [createdDir],
        createdSessionDirs: [],
        registryState: "existed",
        registryText: null,
        registrySha256: null,
        registrySnapshotPath: join(paths.stateDir, "rollback", "pre-restore-synthetic-workspace.json"),
        registryWriteAttempted: false,
      },
      ["synthetic mid-write failure"]
    );
    assert.equal(rollback.rolledBack, false, JSON.stringify(rollback));
    assert.ok(rollback.failures.length > 0, "回滚失败必须列出失败路径");
    assert.match(JSON.stringify(rollback.failures), /r17-created-nonempty/);
    assert.equal(existsSync(createdDir), true, "非空目录绝不能被递归删除");

    // 任务层：失败报告必须把 rolledBack/noTargetChanges/snapshot/needsColdRestart 透传。
    const service = createService();
    const jobId = startJobForTests(
      service.runtime,
      "restore",
      async function () {
        return {
          ok: false,
          stage: "applying",
          restoreMode: "cross-version",
          error: "synthetic mid-write failure",
          code: "RESTORE_IO_FAILED",
          rolledBack: false,
          noTargetChanges: false,
          needsColdRestart: true,
          rollbackFailures: rollback.failures,
          rollbackWarnings: rollback.warnings,
          rollbackMessages: rollback.messages,
          registrySnapshotPath: join(paths.stateDir, "rollback", "pre-restore-synthetic-workspace.json"),
          reportText: "恢复失败：synthetic mid-write failure\n回滚未完成，目标可能已被部分修改。",
          finishedAt: util.nowIso(),
        };
      }
    );
    const done = await waitForJob(service);
    assert.equal(done.job.id, jobId);
    assert.equal(done.job.phase, "failed");
    assert.equal(done.job.error.rolledBack, false);
    assert.equal(done.job.error.noTargetChanges, false);
    assert.equal(done.job.error.needsColdRestart, true);
    assert.ok(done.job.error.registrySnapshotPath);
    assert.ok(Array.isArray(done.job.error.rollbackFailures) && done.job.error.rollbackFailures.length > 0);
    const state = await service.buildState();
    assert.equal(state.restore.lastResult.ok, false);
    assert.equal(state.restore.lastResult.rolledBack, false);
    assert.equal(state.restore.lastResult.needsColdRestart, true);
    assert.equal(state.restore.pendingRestart, true, "未完成回滚时必须要求冷重启");
  } finally {
    restoreEnv();
  }
});
