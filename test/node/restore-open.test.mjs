// r16 恢复开放路径：真实 HTTP 服务端 + 合成备份 + 全新合成目标。
//
// 不使用 mock 替换 createBackupService / inspectBackup / executeRestore；
// 只使用临时 DSHM home、临时 core 和合成 workspace registry。Node 未在本机执行。
import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import * as util from "../../lib/util.js";
import { createBackupService, startJobForTests } from "../../lib/backup-service.js";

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

function makeCore(root, name, version) {
  const core = join(root, name + "-core");
  writeJson(join(core, "dshm-core.json"), {
    coreVersion: version || "0.2.1-rc.2+dshm.73-r16-test",
    platform: "openharmony/arm64",
    profile: "ondevice",
    builtAt: "2026-11-28T00:00:00.000Z",
    nodeFloor: "22.17.0",
  });
  writeJson(join(core, "node_modules", "@deepseek-ai", "dsh", "package.json"), { name: "@deepseek-ai/dsh", version: "0.2.1-rc.2" });
  return core;
}

function makeInstance(root, name) {
  const home = join(root, name, "home");
  const download = join(root, name, "Download");
  const workspace = join(download, "com.example.r16");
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

function prepareEnv(instance, core) {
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

function registry(workspace) {
  return {
    unit: { name: "workspace", version: 2 },
    global: { initialized: true, workspaceIds: ["ws-1"], archivedSessionIds: [], pinnedSessionIds: [], defaultWorkspaceId: "ws-1" },
    tables: {
      workspaces: {
        "ws-1": {
          path: workspace,
          title: "r16",
          sessionIds: [],
          createdAt: "2026-11-28T00:00:00.000Z",
          updatedAt: "2026-11-28T00:00:00.000Z",
        },
      },
    },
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

async function makeSource(root) {
  const instance = makeInstance(root, "source");
  const core = makeCore(root, "source");
  const paths = prepareEnv(instance, core);
  writeJson(paths.workspaceRegistryPath, registry(instance.workspace));
  writeFileSync(join(instance.workspace, "notes.txt"), "synthetic-r16-workspace\n", "utf8");
  const service = createService();
  const started = await post(service, "/backup/api/backup", { kind: "manual", confirm: true });
  assert.equal(started.status, 202, JSON.stringify(started.body));
  const done = await waitForJob(service);
  assert.equal(done.job.phase, "done", JSON.stringify(done.job));
  assert.equal(done.job.result.ok, true, JSON.stringify(done.job));
  return { instance, core, paths, service, report: done.job.result };
}

function copyBackup(sourceReport, targetPaths) {
  mkdirSync(targetPaths.backupDir, { recursive: true });
  const destination = join(targetPaths.backupDir, sourceReport.name);
  writeFileSync(destination, readFileSync(sourceReport.file));
  return destination;
}

async function targetWithPreview(root, name, sourceReport, version, expectLevel) {
  const instance = makeInstance(root, name);
  const core = makeCore(root, name, version);
  const paths = prepareEnv(instance, core);
  const backupFile = copyBackup(sourceReport, paths);
  const service = createService();
  const inspected = await post(service, "/backup/api/inspect", { file: backupFile });
  assert.equal(inspected.status, 202, JSON.stringify(inspected.body));
  const done = await waitForJob(service);
  assert.equal(done.job.phase, "done", JSON.stringify(done.job));
  assert.equal(done.job.result.ok, true, JSON.stringify(done.job));
  assert.ok(done.job.result.previewId);
  assert.equal(done.job.result.preview.targetFresh, true);
  assert.equal(done.job.result.preview.versionLevel, expectLevel || "exact");
  assert.equal(done.job.result.preview.canRestore, true);
  return { instance, core, paths, backupFile, service, previewId: done.job.result.previewId };
}

test("valid preview + exact core + fresh target + explicit confirm restores", async () => {
  const root = mkdtempSync(join(tmpdir(), "dshm-r16-restore-"));
  try {
    const source = await makeSource(root);
    const target = await targetWithPreview(root, "target", source.report);
    const response = await post(target.service, "/backup/api/restore", { confirm: true, previewId: target.previewId });
    assert.equal(response.status, 202, JSON.stringify(response.body));
    assert.ok(response.body.jobId);
    const done = await waitForJob(target.service);
    assert.equal(done.job.phase, "done", JSON.stringify(done.job));
    assert.equal(done.job.result.ok, true, JSON.stringify(done.job.result));
    assert.equal(done.job.result.needsColdRestart, true);
    assert.equal(done.job.message, "恢复完成（需要冷重启）");

    const state = await target.service.buildState();
    assert.equal(state.restore.writeGateEnabled, true);
    assert.equal(state.restore.pendingRestart, true);
    assert.equal(state.restore.lastResult.ok, true);
    assert.equal(state.restore.lastResult.needsColdRestart, true);
    assert.ok(existsSync(target.paths.workspaceRegistryPath), "恢复后应写回 registry");
    const restored = JSON.parse(readFileSync(target.paths.workspaceRegistryPath, "utf8"));
    const workspaceId = Object.keys(restored.tables.workspaces)[0];
    assert.ok(workspaceId);
    assert.ok(existsSync(join(restored.tables.workspaces[workspaceId].path, "notes.txt")), "工作区文件应恢复");
  } finally {
    restoreEnv();
  }
});

test("restore endpoint rejects expired preview, changed backup, post-preview version change and non-fresh target", async () => {
  const root = mkdtempSync(join(tmpdir(), "dshm-r16-reject-"));
  try {
    const source = await makeSource(root);
    const originalBackup = readFileSync(source.report.file);

    const expired = await targetWithPreview(root, "expired", source.report);
    expired.service.runtime.previews[expired.previewId].createdAt = Date.now() - 31 * 60 * 1000;
    const expiredResponse = await post(expired.service, "/backup/api/restore", { confirm: true, previewId: expired.previewId });
    assert.equal(expiredResponse.status, 409, JSON.stringify(expiredResponse.body));
    assert.equal(expiredResponse.body.code, "PREVIEW_EXPIRED");

    const changed = await targetWithPreview(root, "changed", source.report);
    const changedBytes = Buffer.from(originalBackup);
    changedBytes[Math.floor(changedBytes.length / 2)] ^= 0xff;
    writeFileSync(changed.backupFile, changedBytes);
    const changedResponse = await post(changed.service, "/backup/api/restore", { confirm: true, previewId: changed.previewId });
    assert.equal(changedResponse.status, 202, JSON.stringify(changedResponse.body));
    const changedDone = await waitForJob(changed.service);
    assert.equal(changedDone.job.phase, "failed", JSON.stringify(changedDone.job));
    assert.equal(changedDone.job.error.code, "BACKUP_CHANGED", JSON.stringify(changedDone.job.error));

    const mismatch = await targetWithPreview(root, "mismatch", source.report);
    // r17：exact 预览后目标核心变成另一个版本 → 执行前版本元组复核必须拒绝。
    writeJson(join(mismatch.core, "dshm-core.json"), {
      coreVersion: "0.2.0-synthetic-different",
      platform: "openharmony/arm64",
      profile: "ondevice",
      builtAt: "2026-11-28T00:00:00.000Z",
      nodeFloor: "22.17.0",
    });
    const mismatchResponse = await post(mismatch.service, "/backup/api/restore", { confirm: true, previewId: mismatch.previewId });
    assert.equal(mismatchResponse.status, 202, JSON.stringify(mismatchResponse.body));
    const mismatchDone = await waitForJob(mismatch.service);
    assert.equal(mismatchDone.job.phase, "failed", JSON.stringify(mismatchDone.job));
    assert.equal(mismatchDone.job.error.code, "RESTORE_VERSION_CHANGED", JSON.stringify(mismatchDone.job.error));
    assert.equal(mismatchDone.job.error.stage, "preflight", JSON.stringify(mismatchDone.job.error));

    const stale = await targetWithPreview(root, "stale", source.report);
    writeJson(stale.paths.workspaceRegistryPath, { unit: { name: "workspace", version: 2 }, global: {}, tables: { workspaces: {} } });
    const staleResponse = await post(stale.service, "/backup/api/restore", { confirm: true, previewId: stale.previewId });
    assert.equal(staleResponse.status, 202, JSON.stringify(staleResponse.body));
    const staleDone = await waitForJob(stale.service);
    assert.equal(staleDone.job.phase, "failed", JSON.stringify(staleDone.job));
    assert.equal(staleDone.job.error.code, "RESTORE_PREVIEW_STALE", JSON.stringify(staleDone.job.error));
  } finally {
    restoreEnv();
  }
});

test("busy job blocks a confirmed restore before it starts", async () => {
  const root = mkdtempSync(join(tmpdir(), "dshm-r16-busy-"));
  try {
    const source = await makeSource(root);
    const target = await targetWithPreview(root, "target", source.report);
    let release;
    const gate = new Promise((resolve) => { release = resolve; });
    const blockerId = startJobForTests(target.service.runtime, "verify", async function () {
      await gate;
      return { ok: true };
    }, { readOnly: true });
    const response = await post(target.service, "/backup/api/restore", { confirm: true, previewId: target.previewId });
    assert.equal(response.status, 409, JSON.stringify(response.body));
    assert.equal(response.body.code, "JOB_BUSY");
    release();
    const done = await waitForJob(target.service);
    assert.equal(done.job.id, blockerId);
  } finally {
    restoreEnv();
  }
});
