// P1 任务 API / jobSnapshot / 只读任务 / 恢复安全闸门（Node 24）。
//
// 直接创建真实 backup-service 实例（合成 home），用最小 HTTP req/res 驱动真实路由。
// 不使用 mock 替换被测函数；只替换 HTTP 传输层（Node 的 req/res 本来就是外部边界）。
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, copyFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import * as util from "../../lib/util.js";
import { createBackupService } from "../../lib/backup-service.js";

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
    coreVersion: "0.2.1-rc.2+dshm.73-job-test",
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
  const workspace = join(download, "com.example.jobs");
  mkdirSync(home, { recursive: true });
  mkdirSync(workspace, { recursive: true });
  return { home, download, workspace };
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
  const deadline = Date.now() + (timeoutMs || 20000);
  let sawRunning = false;
  let last = null;
  while (Date.now() < deadline) {
    const state = await service.buildState();
    last = state;
    if (state.job && state.job.running === true) sawRunning = true;
    if (state.job && state.job.running === false) return { job: state.job, sawRunning, state };
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error("job did not finish in time: " + JSON.stringify(last && last.job));
}

function makeHome(root) {
  const core = makeCore(root);
  const instance = makeInstance(root);
  process.env.DSH_HOME = instance.home;
  process.env.DSHM_HOME = "";
  process.env.DSHM_PUBLIC_DOWNLOAD = instance.workspace;
  process.env.DSHM_PROFILE = "ondevice";
  process.env.DSHM_CORE_DIR = core;
  // 实际 profile 必须是可判定的（package.json 带 dsh.profile），否则服务端 fail closed。
  const profileDir = join(instance.home, "profiles", "ondevice");
  mkdirSync(profileDir, { recursive: true });
  writeJson(join(profileDir, "package.json"), {
    name: "ondevice",
    private: true,
    dsh: { profile: { bundles: [], patchReload: true, removeBundles: [] } },
  });
  const paths = util.resolveRuntimePaths(null);
  // 合成一个合法空 registry + 一个工作区文件，让备份任务有真实内容
  writeJson(paths.workspaceRegistryPath, {
    unit: { name: "workspace", version: 2 },
    global: { initialized: true, workspaceIds: ["ws-1"], archivedSessionIds: [], pinnedSessionIds: [], defaultWorkspaceId: "ws-1" },
    tables: {
      workspaces: {
        "ws-1": {
          path: instance.workspace,
          title: "Jobs",
          sessionIds: [],
          createdAt: "2026-10-25T00:00:00.000Z",
          updatedAt: "2026-10-25T00:00:00.000Z",
        },
      },
    },
  });
  writeFileSync(join(instance.workspace, "job-test.txt"), "job-test-file\n", "utf8");
  // 让备份任务有足够工作量，便于在 API 上观察 running=true（不是性能断言）。
  for (let i = 0; i < 64; i += 1) {
    writeFileSync(join(instance.workspace, "seed-" + i + ".txt"), "seed-" + i + "\n", "utf8");
  }
  writeJson(join(instance.home, "dshm-boot-rescue", "config.json"), {
    minFreeBytes: 1,
    keepBaseline: 10,
    keepEmergency: 10,
    baseline: { enabled: false, delayMs: 0, minIntervalMs: 1 },
    emergency: { enabled: false, minIntervalMs: 1 },
  });
  return { core, instance, paths };
}

test("API job snapshot returns true while running and false after done", async () => {
  const root = mkdtempSync(join(tmpdir(), "dshm-jobs-"));
  try {
    const { paths } = makeHome(root);
    const service = createBackupService({}, {});
    service.applyCoexistence({ state: "absent", writeAllowed: true });
    const started = await post(service, "/backup/api/backup", { kind: "manual", confirm: true });
    assert.equal(started.status, 202, JSON.stringify(started.body));
    assert.ok(started.body.jobId);
    const initial = await waitForJob(service, 20000);
    assert.equal(initial.sawRunning, true, "运行期间 API 必须返回 running:true");
    assert.equal(initial.job.running, false);
    assert.equal(initial.job.phase, "done", JSON.stringify(initial.job));
    assert.equal(initial.job.result.ok, true);
    const verify = await service.buildState();
    assert.equal(verify.job.running, false, "结束后 running 必须是 false，而不是缺失");
    assert.equal(typeof verify.job.running, "boolean");
    assert.ok(verify.job.result.file);
    assert.ok(paths.backupDir);
  } finally {
    restoreEnv();
  }
});

test("restore endpoint is open but still requires confirmation and a live preview", async () => {
  const root = mkdtempSync(join(tmpdir(), "dshm-gate-"));
  try {
    makeHome(root);
    const service = createBackupService({}, {});
    service.applyCoexistence({ state: "absent", writeAllowed: true });
    const missingConfirm = await post(service, "/backup/api/restore", { previewId: "synthetic-preview" });
    assert.equal(missingConfirm.status, 400, JSON.stringify(missingConfirm.body));
    assert.equal(missingConfirm.body.code, "CONFIRM_REQUIRED");
    const missingPreview = await post(service, "/backup/api/restore", { confirm: true, previewId: "synthetic-preview" });
    assert.equal(missingPreview.status, 409, JSON.stringify(missingPreview.body));
    assert.equal(missingPreview.body.code, "PREVIEW_EXPIRED");
    const state = await service.buildState();
    assert.equal(state.restoreWriteGate.enabled, true);
    assert.equal(state.restore.writeGateEnabled, true);
    assert.equal(state.job, null, "预览/确认拒绝时不得创建任务");
  } finally {
    restoreEnv();
  }
});

test("profile resolution: explicit non-default profile is confirmed; missing profile fails closed", async () => {
  const root = mkdtempSync(join(tmpdir(), "dshm-profile-"));
  try {
    const home = join(root, "home");
    mkdirSync(home, { recursive: true });
    process.env.DSH_HOME = home;
    process.env.DSHM_HOME = "";
    process.env.DSHM_PROFILE = "custom-profile";
    process.env.DSHM_CORE_DIR = makeCore(root);
    const missing = util.resolveRuntimePaths(null);
    assert.equal(missing.profileConfirmed, false);
    assert.equal(missing.profileDir, null);

    const profileDir = join(home, "profiles", "custom-profile");
    mkdirSync(profileDir, { recursive: true });
    writeJson(join(profileDir, "package.json"), {
      name: "custom-profile",
      private: true,
      dsh: { profile: { bundles: [], patchReload: true, removeBundles: [] } },
    });
    mkdirSync(join(profileDir, "node_modules"), { recursive: true });
    const confirmed = util.resolveRuntimePaths(null);
    assert.equal(confirmed.profileConfirmed, true);
    assert.equal(confirmed.profileDir, profileDir);
    assert.equal(confirmed.profileSource, "DSHM_PROFILE");

    // 无法确认 profile 时，服务端必须保持写入关闭（即使共存 absent）。
    process.env.DSHM_PROFILE = "does-not-exist";
    const service = createBackupService({}, {});
    service.applyCoexistence({ state: "absent", writeAllowed: true });
    const blocked = await post(service, "/backup/api/backup", { kind: "manual", confirm: true });
    assert.ok(blocked.status === 423 || blocked.status === 503, JSON.stringify(blocked));
    const state = await service.buildState();
    assert.equal(state.diagnostics.profileConfirmed, false);
    assert.equal(state.writeAllowed, false);
  } finally {
    restoreEnv();
  }
});

test("verify and inspect are background jobs and still allowed in coexistence read-only", async () => {
  const root = mkdtempSync(join(tmpdir(), "dshm-readonly-jobs-"));
  try {
    const { paths } = makeHome(root);
    const service = createBackupService({}, {});
    service.applyCoexistence({ state: "absent", writeAllowed: true });
    const started = await post(service, "/backup/api/backup", { kind: "manual", confirm: true });
    assert.equal(started.status, 202);
    const finished = await waitForJob(service, 30000);
    const backupFile = finished.job.result.file;
    assert.ok(backupFile);

    // 进入共存只读：写任务必须拒绝，但 verify/inspect 仍可用
    service.applyCoexistence({ state: "enabled", writeAllowed: false, reason: "synthetic coexistence" });
    assert.equal((await post(service, "/backup/api/backup", { kind: "manual", confirm: true })).status, 423);

    const verifyPost = await post(service, "/backup/api/verify", { file: backupFile });
    assert.equal(verifyPost.status, 202, JSON.stringify(verifyPost.body));
    assert.ok(verifyPost.body.jobId);
    const verifyDone = await waitForJob(service, 30000);
    assert.equal(verifyDone.job.phase, "done");
    assert.equal(verifyDone.job.result.verify.ok, true, JSON.stringify(verifyDone.job.result));
    assert.equal(verifyDone.job.readOnly, true);

    const inspectPost = await post(service, "/backup/api/inspect", { file: backupFile });
    assert.equal(inspectPost.status, 202, JSON.stringify(inspectPost.body));
    const inspectDone = await waitForJob(service, 30000);
    assert.equal(inspectDone.job.phase, "done", JSON.stringify(inspectDone.job));
    assert.ok(inspectDone.job.result.previewId);
    assert.equal(inspectDone.job.result.preview.targetFresh, true);
    assert.ok(service.runtime.previews[inspectDone.job.result.previewId], "done/result 暴露前 preview/internal 必须已注册");

    // 完整性失败是“任务完成但校验未通过”，不是任务执行异常
    const tampered = join(paths.backupDir, "tampered.zip");
    copyFileSync(backupFile, tampered);
    const bytes = readFileSync(tampered);
    bytes[Math.floor(bytes.length / 2)] ^= 0xff;
    writeFileSync(tampered, bytes);
    const tamperedVerify = await post(service, "/backup/api/verify", { file: tampered });
    assert.equal(tamperedVerify.status, 202, JSON.stringify(tamperedVerify.body));
    const tamperedDone = await waitForJob(service, 30000);
    assert.equal(tamperedDone.job.phase, "done");
    assert.equal(tamperedDone.job.result.verify.ok, false);
    assert.ok(tamperedDone.job.result.verify.errors.length > 0);
  } finally {
    restoreEnv();
  }
});
