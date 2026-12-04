// r17 自动基线默认关闭 + 触发来源审计 + loader 异常抢备收紧。
//
// 全部使用临时 DSHM home / 合成 core / 合成备份文件；不读取真实会话、附件或 profile。
// 状态：本机无可执行 node，本文件未在本机执行（需外部 Node 24）。
import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { Readable } from "node:stream";
import * as util from "../../lib/util.js";
import {
  createBackupService,
  startJobForTests,
  runBaselineTaskForTests,
  scheduleStartupTasksForTests,
  detectHostSidePluginFailuresForTests,
} from "../../lib/backup-service.js";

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

function makeCore(root) {
  const core = join(root, "core");
  writeJson(join(core, "dshm-core.json"), {
    coreVersion: "0.2.1-rc.2+dshm.73-r17-baseline-test",
    platform: "openharmony/arm64",
    profile: "ondevice",
    builtAt: "2026-12-04T00:00:00.000Z",
    nodeFloor: "22.17.0",
  });
  writeJson(join(core, "node_modules", "@deepseek-ai", "dsh", "package.json"), { name: "@deepseek-ai/dsh", version: "0.2.1-rc.2" });
  return core;
}

/** 建立隔离 home；configValue 为 undefined 表示“没有 config.json”。 */
function makeHome(root, configValue) {
  const home = join(root, "home");
  const workspace = join(root, "Download", "com.example.r17");
  mkdirSync(home, { recursive: true });
  mkdirSync(workspace, { recursive: true });
  process.env.DSH_HOME = home;
  process.env.DSHM_HOME = "";
  process.env.DSHM_PUBLIC_DOWNLOAD = workspace;
  process.env.DSHM_PROFILE = "ondevice";
  process.env.DSHM_CORE_DIR = makeCore(root);
  writeJson(join(home, "profiles", "ondevice", "package.json"), {
    name: "ondevice",
    private: true,
    dsh: { profile: { bundles: [], patchReload: true, removeBundles: [] } },
  });
  const stateDir = join(home, "dshm-boot-rescue");
  if (configValue !== undefined) {
    mkdirSync(stateDir, { recursive: true });
    if (typeof configValue === "string") writeFileSync(join(stateDir, "config.json"), configValue, "utf8");
    else writeJson(join(stateDir, "config.json"), configValue);
  }
  const paths = util.resolveRuntimePaths(null);
  return { home, workspace, paths, stateDir };
}

function createService(ctx) {
  const service = createBackupService(ctx || {}, {});
  service.applyCoexistence({ state: "absent", writeAllowed: true });
  return service;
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
    body: "",
    writableEnded: false,
    writeHead(status) {
      this.status = status;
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
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error("job did not finish in time: " + JSON.stringify(last && last.job));
}

async function waitUntil(predicate, timeoutMs) {
  const deadline = Date.now() + (timeoutMs || 5000);
  while (Date.now() < deadline) {
    if (await predicate()) return true;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  return false;
}

async function listBackups(paths) {
  return util.listBackupEntries(paths.backupDir);
}

function writeDummyBackup(paths, name, ageMs) {
  mkdirSync(paths.backupDir, { recursive: true });
  const file = join(paths.backupDir, name);
  writeFileSync(file, "synthetic-dummy-backup", "utf8");
  writeFileSync(file + ".sha256", "0".repeat(64) + "  " + name + "\n", "utf8");
  const at = new Date(Date.now() - (ageMs || 0));
  utimesSync(file, at, at);
  utimesSync(file + ".sha256", at, at);
  return file;
}

const FAST_CONFIG = (overrides) => {
  const source = overrides || {};
  const baseline = Object.assign({ enabled: false, delayMs: 3600000, minIntervalMs: 1 }, source.baseline || {});
  const emergency = Object.assign({ enabled: true, minIntervalMs: 1 }, source.emergency || {});
  return {
    minFreeBytes: 1,
    // 调用方给出的数值必须真正写进 config.json；只有未提供时才用测试默认值。
    keepBaseline: typeof source.keepBaseline === "number" ? source.keepBaseline : 10,
    keepEmergency: typeof source.keepEmergency === "number" ? source.keepEmergency : 10,
    baseline: baseline,
    emergency: emergency,
  };
};

// ── 1) config.json 不存在：不创建、不调度、不写基线 ────────────────────────
test("missing config.json keeps automatic baseline off and creates no config or baseline", async () => {
  const root = mkdtempSync(join(tmpdir(), "dshm-r17-noconfig-"));
  try {
    const { paths, stateDir } = makeHome(root, undefined);
    const service = createService();
    const configPath = join(stateDir, "config.json");
    assert.equal(existsSync(configPath), false, "不得自动创建 config.json");
    assert.equal(service.runtime.config.baseline.enabled, false);
    assert.equal(service.runtime.config.__sourcePresent, false);
    scheduleStartupTasksForTests(service.runtime);
    await runBaselineTaskForTests(service.runtime);
    await new Promise((resolve) => setTimeout(resolve, 120));
    assert.equal((await listBackups(paths)).length, 0, "没有 config.json 时不得生成基线备份");
    const state = await service.buildState();
    assert.equal(state.baselineConfig.enabled, false);
    assert.equal(state.baselineConfig.sourcePresent, false);
    assert.equal(state.job, null, "没有 config.json 时不得出现 startup-baseline 任务");
    assert.equal(existsSync(configPath), false);
  } finally {
    restoreEnv();
  }
});

// ── 2) enabled 缺失 / false / 非 true 一律视为未开启 ──────────────────────
test("baseline.enabled missing, false or non-true never schedules an automatic baseline", async () => {
  for (const [label, baseline] of [
    ["missing", { delayMs: 0, minIntervalMs: 1 }],
    ["false", { enabled: false, delayMs: 0, minIntervalMs: 1 }],
    ["string-true", { enabled: "true", delayMs: 0, minIntervalMs: 1 }],
    ["number-1", { enabled: 1, delayMs: 0, minIntervalMs: 1 }],
  ]) {
    const root = mkdtempSync(join(tmpdir(), "dshm-r17-nonbool-"));
    try {
      const { paths } = makeHome(root, { minFreeBytes: 1, baseline });
      const service = createService();
      assert.equal(service.runtime.config.baseline.enabled, false, label + " 必须视为未开启");
      await scheduleStartupTasksForTests(service.runtime);
      await new Promise((resolve) => setTimeout(resolve, 150));
      assert.equal(service.runtime.job, null, label + " 不得创建自动任务");
      assert.equal((await listBackups(paths)).length, 0, label + " 不得写基线备份");
    } finally {
      restoreEnv();
    }
  }
});

// ── 3) 明确 true：允许自动基线，记录 startup-baseline ─────────────────────
test("explicit baseline.enabled:true runs one baseline and records startup-baseline", async () => {
  const root = mkdtempSync(join(tmpdir(), "dshm-r17-enabled-"));
  try {
    const { paths } = makeHome(root, FAST_CONFIG({ baseline: { enabled: true, delayMs: 0, minIntervalMs: 3600000 } }));
    const service = createService();
    assert.equal(service.runtime.config.baseline.enabled, true);
    const ran = await waitUntil(async () => (await listBackups(paths)).some((item) => item.kind === "baseline"), 30000);
    assert.equal(ran, true, "明确开启后应生成基线");
    // 备份文件发布早于任务 finalizing/锁释放/state 保存/running=false：
    // 必须继续等待任务终态，才能稳定读取 result，不能靠固定 sleep 掩盖竞态。
    const state = await waitForJob(service);
    assert.equal(state.job.phase, "done", JSON.stringify(state.job));
    assert.equal(state.job.triggerSource, "startup-baseline");
    assert.equal(state.job.result.triggerSource, "startup-baseline");
    assert.equal(state.baselineConfig.enabled, true);
    assert.equal(state.baselineConfig.explicitlyEnabled, true);
    assert.equal(state.baselineConfig.lastTriggerSource, "startup-baseline");
    assert.equal(state.baseline.triggerSource, "startup-baseline");
    assert.equal(state.baseline.triggerSourceKnown, true);
    assert.ok(state.recentBackupOrigins.some((item) => item.triggerSource === "startup-baseline"));
  } finally {
    restoreEnv();
  }
});

// ── 4) 配置解析失败：自动任务全部暂停，手动备份/手动紧急备份仍可用 ─────────
test("broken config.json pauses automatic baseline and automatic emergency, manual operations still work", async () => {
  const root = mkdtempSync(join(tmpdir(), "dshm-r17-badconfig-"));
  try {
    const { paths } = makeHome(root, "{ this is not json");
    const service = createService();
    assert.equal(service.runtime.config.__autoWritePaused, true);
    assert.equal(service.runtime.config.baseline.enabled, false, "配置损坏不得回退成自动开启");
    assert.equal(service.runtime.config.emergency.enabled, false, "配置损坏时自动异常抢备必须暂停");
    assert.match(service.runtime.config.__loadError, /config\.json 解析失败/);

    scheduleStartupTasksForTests(service.runtime);
    await runBaselineTaskForTests(service.runtime);
    await new Promise((resolve) => setTimeout(resolve, 120));
    assert.equal((await listBackups(paths)).filter((item) => item.kind === "baseline").length, 0);

    // 手动备份仍可用
    const manual = await post(service, "/backup/api/backup", { kind: "manual", confirm: true });
    assert.equal(manual.status, 202, JSON.stringify(manual.body));
    const manualDone = await waitForJob(service);
    assert.equal(manualDone.job.phase, "done", JSON.stringify(manualDone.job));
    assert.equal(manualDone.job.triggerSource, "user-manual");

    // 手动紧急备份仍可用（不受自动异常抢备暂停影响）
    const emergency = await post(service, "/backup/api/emergency", { origin: "normal" });
    assert.equal(emergency.status, 202, JSON.stringify(emergency.body));
    assert.equal(emergency.body.started, true, JSON.stringify(emergency.body));
    const emergencyDone = await waitForJob(service);
    assert.equal(emergencyDone.job.phase, "done", JSON.stringify(emergencyDone.job));
    assert.equal(emergencyDone.job.triggerSource, "user-emergency-normal");

    const state = await service.buildState();
    assert.equal(state.baselineConfig.autoWritePaused, true);
    assert.match(state.baselineConfig.loadError, /config\.json 解析失败/);
  } finally {
    restoreEnv();
  }
});

// ── 5/7) 已开启但间隔未到：只生成一次、重跑跳过 ───────────────────────────
test("enabled baseline respects the interval and generates only once", async () => {
  const root = mkdtempSync(join(tmpdir(), "dshm-r17-interval-"));
  try {
    const { paths } = makeHome(root, FAST_CONFIG({ baseline: { enabled: true, delayMs: 3600000, minIntervalMs: 24 * 60 * 60 * 1000 } }));
    const service = createService();
    await runBaselineTaskForTests(service.runtime);
    await waitForJob(service);
    const first = (await listBackups(paths)).filter((item) => item.kind === "baseline");
    assert.equal(first.length, 1);
    await runBaselineTaskForTests(service.runtime);
    await new Promise((resolve) => setTimeout(resolve, 120));
    const second = (await listBackups(paths)).filter((item) => item.kind === "baseline");
    assert.equal(second.length, 1, "间隔内不得重复生成基线");
  } finally {
    restoreEnv();
  }
});

// ── 8) 忙碌重试不生成重复基线（可注入小重试间隔）──────────────────────────
test("busy retry never creates duplicate baselines", async () => {
  const root = mkdtempSync(join(tmpdir(), "dshm-r17-busy-baseline-"));
  try {
    const { paths } = makeHome(root, FAST_CONFIG({ baseline: { enabled: true, delayMs: 3600000, minIntervalMs: 3600000 } }));
    const service = createService();
    service.runtime.baselineBusyRetryMs = 20;
    let release;
    const gate = new Promise((resolve) => {
      release = resolve;
    });
    startJobForTests(
      service.runtime,
      "verify",
      async function () {
        await gate;
        return { ok: true };
      },
      { readOnly: true }
    );
    await runBaselineTaskForTests(service.runtime);
    assert.ok(service.runtime.baselineRetryTimer, "忙碌时必须安排一次延后重试");
    await new Promise((resolve) => setTimeout(resolve, 80));
    assert.equal((await listBackups(paths)).filter((item) => item.kind === "baseline").length, 0, "忙碌期间不得生成基线");
    release();
    await waitForJob(service);
    const created = await waitUntil(async () => (await listBackups(paths)).some((item) => item.kind === "baseline"), 30000);
    assert.equal(created, true, "重试应在空闲后生成一次基线");
    await new Promise((resolve) => setTimeout(resolve, 150));
    assert.equal((await listBackups(paths)).filter((item) => item.kind === "baseline").length, 1, "重试不得生成重复基线");
  } finally {
    restoreEnv();
  }
});

// ── 9) state.json 缺失/损坏时用磁盘上的近期 baseline 防重复 ────────────────
test("missing or corrupt state.json still respects a recent baseline on disk", async () => {
  for (const label of ["missing-state", "corrupt-state"]) {
    const root = mkdtempSync(join(tmpdir(), "dshm-r17-disk-"));
    try {
      const { paths, stateDir } = makeHome(root, FAST_CONFIG({ baseline: { enabled: true, delayMs: 3600000, minIntervalMs: 24 * 60 * 60 * 1000 } }));
      writeDummyBackup(paths, "dshm-backup-baseline-20261204-000000-aaaa.zip", 60 * 1000);
      if (label === "corrupt-state") {
        mkdirSync(stateDir, { recursive: true });
        writeFileSync(join(stateDir, "state.json"), "{broken", "utf8");
      }
      const service = createService();
      await runBaselineTaskForTests(service.runtime);
      await new Promise((resolve) => setTimeout(resolve, 150));
      assert.equal(
        (await listBackups(paths)).filter((item) => item.kind === "baseline").length,
        1,
        label + "：磁盘上已有近期基线时不得重复生成"
      );
    } finally {
      restoreEnv();
    }
  }
});

// ── 10) 自动基线关闭时不轮换 ──────────────────────────────────────────────
test("disabled automatic baseline performs no baseline rotation", async () => {
  const root = mkdtempSync(join(tmpdir(), "dshm-r17-norotate-"));
  try {
    const { paths } = makeHome(root, FAST_CONFIG({ baseline: { enabled: false, delayMs: 3600000, minIntervalMs: 1 } }));
    for (let i = 0; i < 5; i += 1) writeDummyBackup(paths, "dshm-backup-baseline-2026010" + i + "-000000-aaaa.zip", (i + 1) * 24 * 3600 * 1000);
    const before = (await listBackups(paths)).filter((item) => item.kind === "baseline").length;
    const service = createService();
    await runBaselineTaskForTests(service.runtime);
    assert.equal(service.runtime.config.baseline.enabled, false);
    assert.equal((await listBackups(paths)).filter((item) => item.kind === "baseline").length, before);
  } finally {
    restoreEnv();
  }
});

// ── 11) 轮换只删旧 baseline，手动备份永不删除 ─────────────────────────────
test("baseline rotation deletes old baselines but never manual backups", async () => {
  const root = mkdtempSync(join(tmpdir(), "dshm-r17-rotate-"));
  try {
    const { paths } = makeHome(root, FAST_CONFIG({ keepBaseline: 1, baseline: { enabled: true, delayMs: 3600000, minIntervalMs: 1 } }));
    const oldBaselineNames = [];
    for (let i = 0; i < 3; i += 1) {
      const name = "dshm-backup-baseline-2026010" + i + "-000000-bbbb.zip";
      oldBaselineNames.push(name);
      writeDummyBackup(paths, name, (i + 2) * 24 * 3600 * 1000);
    }
    const manualFile = writeDummyBackup(paths, "dshm-backup-manual-20260101-000000-cccc.zip", 30 * 24 * 3600 * 1000);
    const service = createService();
    await runBaselineTaskForTests(service.runtime);
    const state = await waitForJob(service);
    assert.equal(state.job.phase, "done", JSON.stringify(state.job));
    const entries = await listBackups(paths);
    const baselines = entries.filter((item) => item.kind === "baseline");
    assert.equal(baselines.length, 1, "keepBaseline=1 时只保留最新基线：" + JSON.stringify(baselines.map((b) => b.name)));
    assert.equal(oldBaselineNames.includes(baselines[0].name), false, "保留的必须是本轮生成的最新基线");
    assert.equal(baselines[0].file, state.job.result.file, "保留的基线必须就是本轮任务生成的文件");
    assert.equal(existsSync(manualFile), true, "手动备份绝不能被自动轮换删除");
    assert.equal(entries.filter((item) => item.kind === "manual").length, 1);
  } finally {
    restoreEnv();
  }
});

// ── 12) /api/backup 只接受 manual ────────────────────────────────────────
test("public backup API rejects kind:baseline and any non-manual kind", async () => {
  const root = mkdtempSync(join(tmpdir(), "dshm-r17-kind-"));
  try {
    makeHome(root, FAST_CONFIG());
    const service = createService();
    for (const body of [{ kind: "baseline", confirm: true }, { kind: "emergency", confirm: true }, { kind: "auto", confirm: true }]) {
      const response = await post(service, "/backup/api/backup", body);
      assert.equal(response.status, 400, JSON.stringify(response.body));
      assert.equal(response.body.code, "BACKUP_KIND_NOT_ALLOWED", JSON.stringify(response.body));
    }
    assert.equal(service.runtime.job, null, "拒绝时不得创建任务");
  } finally {
    restoreEnv();
  }
});

// ── 13/14) 手动备份必须 confirm:true，合法请求记录 user-manual ─────────────
test("manual backup requires confirm:true and records user-manual origin", async () => {
  const root = mkdtempSync(join(tmpdir(), "dshm-r17-manual-"));
  try {
    const { paths } = makeHome(root, FAST_CONFIG());
    const service = createService();
    const missing = await post(service, "/backup/api/backup", { kind: "manual" });
    assert.equal(missing.status, 400, JSON.stringify(missing.body));
    assert.equal(missing.body.code, "CONFIRM_REQUIRED");
    const ok = await post(service, "/backup/api/backup", { kind: "manual", confirm: true });
    assert.equal(ok.status, 202, JSON.stringify(ok.body));
    const done = await waitForJob(service);
    assert.equal(done.job.phase, "done", JSON.stringify(done.job));
    assert.equal(done.job.triggerSource, "user-manual");
    const entry = (await listBackups(paths)).find((item) => item.kind === "manual");
    assert.ok(entry);
    const state = await service.buildState();
    const listed = state.backups.find((item) => item.file === entry.file);
    assert.ok(listed);
    assert.equal(listed.triggerSource, "user-manual");
    assert.equal(listed.triggerSourceKnown, true);
    // 手动备份不重置自动基线计时：不存在 lastBaseline 记录。
    // 未初始化时 runtime.state 里该字段可能是 undefined；语义上等价于“没有记录”。
    assert.equal(state.baseline, null);
    assert.equal(service.runtime.state.lastBaseline ?? null, null);
  } finally {
    restoreEnv();
  }
});

// ── 16) 正常页与失败页手动紧急备份来源不同 ────────────────────────────────
test("normal page and failure page emergency backups record different trigger sources", async () => {
  const root = mkdtempSync(join(tmpdir(), "dshm-r17-emergency-src-"));
  try {
    makeHome(root, FAST_CONFIG());
    const service = createService();
    const normal = await post(service, "/backup/api/emergency", { origin: "normal" });
    assert.equal(normal.status, 202, JSON.stringify(normal.body));
    assert.equal(normal.body.started, true, JSON.stringify(normal.body));
    const normalDone = await waitForJob(service);
    assert.equal(normalDone.job.triggerSource, "user-emergency-normal");

    const failure = await post(service, "/backup/api/emergency", { origin: "failure-page" });
    assert.equal(failure.status, 202, JSON.stringify(failure.body));
    assert.equal(failure.body.started, true, JSON.stringify(failure.body));
    const failureDone = await waitForJob(service);
    assert.equal(failureDone.job.triggerSource, "user-emergency-failure-page");

    const invalid = await post(service, "/backup/api/emergency", { origin: "attacker-controlled" });
    assert.equal(invalid.status, 400, JSON.stringify(invalid.body));
    assert.equal(invalid.body.code, "INVALID_ORIGIN");
  } finally {
    restoreEnv();
  }
});

function loaderWith(entries) {
  return { entries: () => entries };
}

function noFiberEntry(id) {
  return { options: { id: id, name: id } };
}

function failedEntry(id) {
  return { options: { id: id, name: id }, fiber: { state: 3 } };
}

// ── 17) fiber.state=3 触发自动异常抢备并记录具体条目 ───────────────────────
test("fiber.state=3 triggers one automatic emergency backup with explicit entries and source", async () => {
  const root = mkdtempSync(join(tmpdir(), "dshm-r17-loader-failed-"));
  try {
    const { paths } = makeHome(root, FAST_CONFIG());
    const loader = loaderWith([failedEntry("failed-plugin"), noFiberEntry("hollow-plugin")]);
    const service = createService({ get: (name) => (name === "loader" ? loader : null) });
    const diagnosis = await detectHostSidePluginFailuresForTests(service.runtime);
    assert.equal(diagnosis.ok, true);
    assert.equal(diagnosis.decision, "triggered");
    assert.equal(diagnosis.triggerSource, "host-loader-failure");
    assert.equal(diagnosis.emergency.started, true, JSON.stringify(diagnosis.emergency));
    const done = await waitForJob(service);
    assert.equal(done.job.phase, "done", JSON.stringify(done.job));
    assert.equal(done.job.triggerSource, "host-loader-failure");
    const state = await service.buildState();
    assert.equal(state.hostFailureDiagnosis.decision, "triggered");
    assert.equal(state.hostFailureDiagnosis.failedEntries[0].id, "failed-plugin");
    assert.equal(state.hostFailureDiagnosis.failedEntries[0].state, "3");
    assert.equal(state.hostFailureDiagnosis.noFiberCount, 1);
    assert.equal(state.hostFailureDiagnosis.triggerSource, "host-loader-failure");
    assert.ok((await listBackups(paths)).some((item) => item.kind === "emergency"));
  } finally {
    restoreEnv();
  }
});

// ── 18) 只有 no-fiber 不触发 emergency ───────────────────────────────────
test("no-fiber alone never triggers an automatic emergency backup", async () => {
  const root = mkdtempSync(join(tmpdir(), "dshm-r17-loader-nofiber-"));
  try {
    const { paths } = makeHome(root, FAST_CONFIG());
    const service = createService({ get: (name) => (name === "loader" ? loaderWith([noFiberEntry("hollow-plugin")]) : null) });
    const diagnosis = await detectHostSidePluginFailuresForTests(service.runtime);
    assert.equal(diagnosis.ok, true);
    assert.equal(diagnosis.decision, "diagnostic-only");
    assert.equal(diagnosis.triggerSource, null);
    assert.equal(service.runtime.job, null, "no-fiber 不得创建任务");
    await new Promise((resolve) => setTimeout(resolve, 100));
    assert.equal((await listBackups(paths)).filter((item) => item.kind === "emergency").length, 0);
    const state = await service.buildState();
    assert.equal(state.hostFailureDiagnosis.decision, "diagnostic-only");
    assert.equal(state.hostFailureDiagnosis.failedCount, 0);
  } finally {
    restoreEnv();
  }
});

// ── 19) state=3 与 no-fiber 并存：只以 state=3 为依据 ─────────────────────
test("when state=3 and no-fiber coexist, only the state=3 entry is the trigger evidence", async () => {
  const root = mkdtempSync(join(tmpdir(), "dshm-r17-loader-both-"));
  try {
    makeHome(root, FAST_CONFIG());
    const loader = loaderWith([noFiberEntry("hollow-plugin"), failedEntry("failed-plugin")]);
    const service = createService({ get: (name) => (name === "loader" ? loader : null) });
    const diagnosis = await detectHostSidePluginFailuresForTests(service.runtime);
    assert.equal(diagnosis.decision, "triggered");
    assert.deepEqual(diagnosis.failedEntries.map((item) => item.id), ["failed-plugin"]);
    const state = await service.buildState();
    assert.deepEqual(state.hostFailureDiagnosis.failedEntries.map((item) => item.id), ["failed-plugin"]);
    assert.deepEqual(state.hostFailureDiagnosis.noFiberEntries.map((item) => item.id), ["hollow-plugin"]);
    assert.equal(state.hostFailureDiagnosis.reason, "存在 fiber.state=3 的明确失败条目");
  } finally {
    restoreEnv();
  }
});

// ── 20) 历史备份没有来源记录：triggerSourceKnown=false ────────────────────
test("historical backups without origin records report an unknown source", async () => {
  const root = mkdtempSync(join(tmpdir(), "dshm-r17-history-"));
  try {
    const { paths } = makeHome(root, FAST_CONFIG());
    writeDummyBackup(paths, "dshm-backup-manual-20250101-000000-hist.zip", 24 * 3600 * 1000);
    const service = createService();
    const state = await service.buildState();
    assert.equal(state.backups.length, 1);
    assert.equal(state.backups[0].triggerSource, null);
    assert.equal(state.backups[0].triggerSourceKnown, false);
  } finally {
    restoreEnv();
  }
});

// ── 21) 来源映射有界，不会无限增长 ───────────────────────────────────────
test("state backup origin map is bounded when loaded from state.json", async () => {
  const root = mkdtempSync(join(tmpdir(), "dshm-r17-origins-"));
  try {
    const { stateDir } = makeHome(root, FAST_CONFIG());
    const origins = {};
    for (let i = 0; i < 80; i += 1) {
      origins["job-" + i] = {
        jobId: "job-" + i,
        file: "/synthetic/backups/x-" + i + ".zip",
        kind: "manual",
        triggerSource: "user-manual",
        at: new Date(Date.UTC(2026, 0, 1, 0, 0, i)).toISOString(),
      };
    }
    writeJson(join(stateDir, "state.json"), { version: 1, backupOrigins: origins, lastBaseline: null, verified: {} });
    const service = createService();
    const keys = Object.keys(service.runtime.state.backupOrigins);
    assert.equal(keys.length, 50, "来源映射上限必须是 50");
    assert.equal(keys.indexOf("job-79") !== -1, true, "必须保留最新记录");
    assert.equal(keys.indexOf("job-0") !== -1, false, "必须淘汰最旧记录");
  } finally {
    restoreEnv();
  }
});
