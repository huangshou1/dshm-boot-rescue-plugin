// P1 任务终态发布顺序（Node 24，合成环境）。
//
// 真实调用 createBackupService + startJobForTests（生产 startJob），只在任务运行中
// 注入锁释放失败/state 保存失败；不 mock startJob、锁、saveState 或 jobSnapshot。
// 断言“第一次观察到 running:false 时”收尾错误已经存在，不等待额外时间。
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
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

function makeCore(root) {
  const core = join(root, "core");
  writeJson(join(core, "dshm-core.json"), {
    coreVersion: "0.2.1-rc.2+dshm.73-finalization-test",
    platform: "openharmony/arm64",
    profile: "ondevice",
    builtAt: "2026-10-25T00:00:00.000Z",
    nodeFloor: "22.17.0",
  });
  writeJson(join(core, "node_modules", "@deepseek-ai", "dsh", "package.json"), { name: "@deepseek-ai/dsh", version: "0.2.1-rc.2" });
  return core;
}

function makeService(root) {
  const home = join(root, "home");
  const workspace = join(root, "Download", "com.example.finalize");
  mkdirSync(workspace, { recursive: true });
  const profileDir = join(home, "profiles", "ondevice");
  mkdirSync(profileDir, { recursive: true });
  writeJson(join(profileDir, "package.json"), {
    name: "ondevice",
    private: true,
    dsh: { profile: { bundles: [], patchReload: true, removeBundles: [] } },
  });
  writeJson(join(home, "dshm-boot-rescue", "config.json"), {
    minFreeBytes: 1,
    baseline: { enabled: false, delayMs: 0, minIntervalMs: 1 },
    emergency: { enabled: false, minIntervalMs: 1 },
  });
  writeJson(join(home, "storages", "workspace.json"), {
    unit: { name: "workspace", version: 2 },
    global: { initialized: true, workspaceIds: [], archivedSessionIds: [], pinnedSessionIds: [], defaultWorkspaceId: null },
    tables: { workspaces: {} },
  });
  process.env.DSH_HOME = home;
  process.env.DSHM_HOME = "";
  process.env.DSHM_PUBLIC_DOWNLOAD = workspace;
  process.env.DSHM_PROFILE = "ondevice";
  process.env.DSHM_CORE_DIR = makeCore(root);
  const service = createBackupService({}, {});
  service.applyCoexistence({ state: "absent", writeAllowed: true });
  return { service, paths: service.runtime.paths };
}

async function waitForJobStarts(service, timeoutMs) {
  const deadline = Date.now() + (timeoutMs || 5000);
  while (Date.now() < deadline) {
    const state = await service.buildState();
    if (state.job && state.job.running === true && state.job.phase !== "queued") return state.job;
    await new Promise((resolve) => setTimeout(resolve, 2));
  }
  throw new Error("job did not start");
}

async function waitForTerminal(service, timeoutMs) {
  const deadline = Date.now() + (timeoutMs || 5000);
  let last = null;
  while (Date.now() < deadline) {
    const state = await service.buildState();
    last = state.job;
    // 第一次看到 running:false 就立即断言；不额外等待。
    if (last && last.running === false) return last;
    await new Promise((resolve) => setTimeout(resolve, 2));
  }
  throw new Error("job did not reach terminal state: " + JSON.stringify(last));
}

test("normal job publishes done with no cleanup errors", async () => {
  const root = mkdtempSync(join(tmpdir(), "dshm-finalize-normal-"));
  try {
    const { service } = makeService(root);
    startJobForTests(
      service.runtime,
      "probe",
      async function (progress) {
        progress("applying", 50, "half");
        return { ok: true };
      },
      {}
    );
    const terminal = await waitForTerminal(service, 5000);
    assert.equal(terminal.phase, "done");
    assert.equal(terminal.stateSaveError, null);
    assert.equal(terminal.lockReleaseError, null);
    assert.deepEqual(terminal.warnings, []);
  } finally {
    restoreEnv();
    rmSync(root, { recursive: true, force: true });
  }
});

test("state save failure is already visible on the first running:false observation", async () => {
  const root = mkdtempSync(join(tmpdir(), "dshm-finalize-state-"));
  try {
    const { service, paths } = makeService(root);
    // state.json 变成目录：saveState 的原子 rename 必然失败，且不影响任务创建/锁。
    mkdirSync(paths.statePath, { recursive: true });
    startJobForTests(
      service.runtime,
      "probe",
      async function (progress) {
        progress("applying", 60, "will fail to persist state");
        return { ok: true };
      },
      {}
    );
    const terminal = await waitForTerminal(service, 5000);
    assert.equal(terminal.running, false);
    assert.ok(terminal.stateSaveError, "首次终态必须已带 stateSaveError");
    assert.ok(
      terminal.warnings.some((item) => String(item).indexOf("state.json 保存失败") !== -1),
      JSON.stringify(terminal.warnings)
    );
  } finally {
    restoreEnv();
    rmSync(root, { recursive: true, force: true });
  }
});

test("lock release failure is already visible on the first running:false observation", async () => {
  const root = mkdtempSync(join(tmpdir(), "dshm-finalize-lock-"));
  try {
    const { service, paths } = makeService(root);
    let release;
    const gate = new Promise((resolve) => { release = resolve; });
    startJobForTests(
      service.runtime,
      "probe",
      async function (progress) {
        progress("applying", 40, "holding lock");
        await gate;
        return { ok: true };
      },
      {}
    );
    await waitForJobStarts(service, 5000);
    // 任务已取得锁、停在 gate：把锁替换成另一个 owner 的合法记录，
    // 使 startJob 的 release 只能返回 lock-owner-mismatch。
    writeFileSync(
      paths.lockPath,
      JSON.stringify({ pid: 999999, label: "other", owner: "b".repeat(32), at: new Date().toISOString() }) + "\n",
      "utf8"
    );
    release();
    const terminal = await waitForTerminal(service, 5000);
    assert.equal(terminal.running, false);
    assert.ok(terminal.lockReleaseError, "首次终态必须已带 lockReleaseError");
    assert.ok(
      terminal.warnings.some((item) => String(item).indexOf("任务锁释放") !== -1),
      JSON.stringify(terminal.warnings)
    );
  } finally {
    restoreEnv();
    rmSync(root, { recursive: true, force: true });
  }
});

test("non-fatal result.stateWarning is promoted into job.warnings", async () => {
  const root = mkdtempSync(join(tmpdir(), "dshm-finalize-warning-"));
  try {
    const { service } = makeService(root);
    startJobForTests(
      service.runtime,
      "probe",
      async function (progress) {
        progress("applying", 70, "warning");
        return { ok: true, stateWarning: "synthetic state warning" };
      },
      {}
    );
    const terminal = await waitForTerminal(service, 5000);
    assert.ok(
      terminal.warnings.some((item) => String(item).indexOf("synthetic state warning") !== -1),
      JSON.stringify(terminal.warnings)
    );
    assert.equal(terminal.stateSaveError, null);
  } finally {
    restoreEnv();
    rmSync(root, { recursive: true, force: true });
  }
});
