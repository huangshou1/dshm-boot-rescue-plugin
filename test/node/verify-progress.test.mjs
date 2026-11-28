// 真实 verify / hash / inspect 字节进度（Node 24）。
//
// 不使用定时器或固定 10/40/80/90；进度全部来自实际读取/解压的字节数。
// 合成 ZIP 与合成 home，不读取真实备份/会话。
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, copyFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import * as util from "../../lib/util.js";
import * as fmt from "../../lib/format.js";
import { createBackup, verifyBackupFile } from "../../lib/backup.js";
import { writeZip, hashZipEntries } from "../../lib/zip.js";
import { inspectBackup } from "../../lib/restore.js";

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
    coreVersion: "0.2.1-rc.2+dshm.73-progress-test",
    platform: "openharmony/arm64",
    profile: "ondevice",
    builtAt: "2026-10-25T00:00:00.000Z",
    nodeFloor: "22.17.0",
  });
  writeJson(join(core, "node_modules", "@deepseek-ai", "dsh", "package.json"), { name: "@deepseek-ai/dsh", version: "0.2.1-rc.2" });
  return core;
}

function makeInstance(root, name, fileCount) {
  const home = join(root, name, "home");
  const download = join(root, name, "Download");
  const workspace = join(download, "com.example.progress");
  mkdirSync(home, { recursive: true });
  mkdirSync(workspace, { recursive: true });
  for (let i = 0; i < fileCount; i += 1) {
    writeFileSync(join(workspace, "payload-" + i + ".bin"), Buffer.alloc(512 * 1024, i % 251));
  }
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
    bootId: "synthetic:progress",
  };
}

function seedRegistry(paths, workspace, sessionId) {
  writeJson(paths.workspaceRegistryPath, {
    unit: { name: "workspace", version: 2 },
    global: { initialized: true, workspaceIds: ["ws-1"], archivedSessionIds: [], pinnedSessionIds: [], defaultWorkspaceId: "ws-1" },
    tables: {
      workspaces: {
        "ws-1": {
          path: workspace,
          title: "Progress",
          sessionIds: sessionId ? [sessionId] : [],
          createdAt: "2026-10-25T00:00:00.000Z",
          updatedAt: "2026-10-25T00:00:00.000Z",
        },
      },
    },
  });
}

function assertMonotonic(values, label) {
  for (let i = 1; i < values.length; i += 1) {
    assert.ok(values[i] >= values[i - 1], label + " 进度必须单调：" + JSON.stringify(values));
  }
}

test("hashZipEntries reports real non-directory byte progress", async () => {
  const root = mkdtempSync(join(tmpdir(), "dshm-progress-zip-"));
  try {
    const dir = join(root, "dir");
    mkdirSync(dir, { recursive: true });
    const zipPath = join(root, "synthetic.zip");
    const storeBytes = Buffer.alloc(300 * 1024, 1);
    const deflateBytes = Buffer.alloc(700 * 1024, 2);
    await writeZip(zipPath, [
      { name: "folder/", source: { type: "file", path: dir } },
      { name: "folder/store.bin", source: { type: "buffer", data: storeBytes }, compress: "store" },
      { name: "folder/deflate.bin", source: { type: "buffer", data: deflateBytes }, compress: "deflate" },
    ]);
    const seen = [];
    const hashes = await hashZipEntries(zipPath, {
      onProgress: function (done, total, info) {
        seen.push({ done, total, info });
      },
    });
    assert.equal(hashes.entries.length, 2, "目录条目不得进入 hash 结果");
    assert.equal(hashes.totalSize, storeBytes.length + deflateBytes.length);
    assert.ok(seen.length >= 3, "多条目应有多个真实进度点");
    assertMonotonic(seen.map((item) => item.done), "hashZipEntries");
    const last = seen[seen.length - 1];
    assert.equal(last.done, storeBytes.length + deflateBytes.length);
    assert.equal(last.total, storeBytes.length + deflateBytes.length);
    assert.equal(last.info.entries, 2);
    assert.equal(last.info.entryIndex, 2);
    for (const item of seen) {
      assert.ok(!String(item.info.entry || "").endsWith("/"), "目录不得出现在进度条目中");
    }

    // 单条目（store）也必须有真实总字节，不依赖多条目才能工作
    const singlePath = join(root, "single.zip");
    const singleBytes = Buffer.alloc(128 * 1024, 3);
    await writeZip(singlePath, [
      { name: "single.bin", source: { type: "buffer", data: singleBytes }, compress: "store" },
    ]);
    const singleSeen = [];
    const single = await hashZipEntries(singlePath, { onProgress: (done, total) => singleSeen.push({ done, total }) });
    assert.equal(single.entries.length, 1);
    assert.equal(single.totalSize, singleBytes.length);
    assert.equal(singleSeen[singleSeen.length - 1].done, singleBytes.length);
    assert.equal(singleSeen[singleSeen.length - 1].total, singleBytes.length);

    // 回调抛异常不得破坏校验
    const still = await hashZipEntries(zipPath, { onProgress: function () { throw new Error("synthetic callback failure"); } });
    assert.equal(still.entries.length, 2);
  } finally {
    restoreEnv();
  }
});

test("sha256File exposes real file byte progress without changing return contract", async () => {
  const root = mkdtempSync(join(tmpdir(), "dshm-progress-sha-"));
  try {
    const file = join(root, "blob.bin");
    const bytes = Buffer.alloc(3 * 1024 * 1024, 7);
    writeFileSync(file, bytes);
    const seen = [];
    const digest = await util.sha256File(file, function (done, total) {
      seen.push({ done, total });
    });
    assert.equal(digest, util.sha256Buffer(bytes));
    assert.ok(seen.length >= 2);
    assertMonotonic(seen.map((item) => item.done), "sha256File");
    assert.equal(seen[0].total, bytes.length);
    assert.equal(seen[seen.length - 1].done, bytes.length);
    assert.equal(await util.sha256File(file), digest);
    assert.equal(await util.sha256File(file, function () { throw new Error("synthetic callback failure"); }), digest);
  } finally {
    restoreEnv();
  }
});

test("verifyBackupFile real progress covers central dir, manifest, entries, whole-file SHA", async () => {
  const root = mkdtempSync(join(tmpdir(), "dshm-progress-verify-"));
  const core = makeCore(root);
  const source = makeInstance(root, "source", 6);
  useEnv(source, core);
  const sourcePaths = util.resolveRuntimePaths(null);
  seedRegistry(sourcePaths, source.workspace, null);
  const runtime = makeRuntime(sourcePaths);
  try {
    const report = await createBackup(runtime, "manual", {});
    assert.equal(report.ok, true);
    const progress = [];
    const result = await verifyBackupFile(sourcePaths, report.file, {
      onProgress: function (percent, message) {
        progress.push({ percent, message });
      },
    });
    assert.equal(result.ok, true, JSON.stringify(result.errors));
    assertMonotonic(progress.map((item) => item.percent), "verifyBackupFile");
    assert.ok(progress.length >= 4, "应有多个真实进度点：" + JSON.stringify(progress));
    const messages = progress.map((item) => item.message).join("\n");
    assert.match(messages, /中央目录/);
    assert.match(messages, /manifest\.json/);
    assert.match(messages, /逐条校验/);
    assert.match(messages, /整包 SHA-256/);
    assert.equal(progress[progress.length - 1].percent, 100);
    const distinct = Array.from(new Set(progress.map((item) => item.percent)));
    assert.ok(distinct.length >= 4, "真实进度百分比应有多个值：" + JSON.stringify(distinct));

    // 无回调、回调异常均不改变结果
    assert.equal((await verifyBackupFile(sourcePaths, report.file)).ok, true);
    assert.equal(
      (await verifyBackupFile(sourcePaths, report.file, { onProgress: function () { throw new Error("synthetic callback failure"); } })).ok,
      true
    );
  } finally {
    restoreEnv();
  }
});

test("verifyBackupFile reports failure for corrupt/empty ZIP without throwing", async () => {
  const root = mkdtempSync(join(tmpdir(), "dshm-progress-corrupt-"));
  const core = makeCore(root);
  const source = makeInstance(root, "source", 2);
  useEnv(source, core);
  const sourcePaths = util.resolveRuntimePaths(null);
  seedRegistry(sourcePaths, source.workspace, null);
  const runtime = makeRuntime(sourcePaths);
  try {
    const report = await createBackup(runtime, "manual", {});
    const corrupt = join(sourcePaths.backupDir, "corrupt-synthetic.zip");
    copyFileSync(report.file, corrupt);
    const bytes = readFileSync(corrupt);
    bytes[Math.floor(bytes.length / 2)] ^= 0xff;
    writeFileSync(corrupt, bytes);
    const corruptProgress = [];
    const corruptResult = await verifyBackupFile(sourcePaths, corrupt, {
      onProgress: (percent) => corruptProgress.push(percent),
    });
    assert.equal(corruptResult.ok, false);
    assert.ok(corruptResult.errors.length > 0);
    assertMonotonic(corruptProgress, "corrupt verify");

    const empty = join(sourcePaths.backupDir, "empty-synthetic.zip");
    await writeZip(empty, []);
    const emptyProgress = [];
    const emptyResult = await verifyBackupFile(sourcePaths, empty, {
      onProgress: (percent) => emptyProgress.push(percent),
    });
    assert.equal(emptyResult.ok, false);
    assert.ok(emptyResult.errors.length > 0);
    assertMonotonic(emptyProgress, "empty verify");
  } finally {
    restoreEnv();
  }
});

test("inspectBackup reports real byte progress, not only 5% and 100%", async () => {
  const root = mkdtempSync(join(tmpdir(), "dshm-progress-inspect-"));
  const core = makeCore(root);
  const source = makeInstance(root, "source", 4);
  useEnv(source, core);
  const sourcePaths = util.resolveRuntimePaths(null);
  seedRegistry(sourcePaths, source.workspace, null);
  const sourceRuntime = makeRuntime(sourcePaths);
  try {
    const report = await createBackup(sourceRuntime, "manual", {});
    const target = makeInstance(root, "target", 0);
    useEnv(target, core);
    const targetPaths = util.resolveRuntimePaths(null);
    seedRegistry(targetPaths, target.workspace, null);
    // 清空 target registry，使 inspect 视作全新目标
    writeJson(targetPaths.workspaceRegistryPath, {
      unit: { name: "workspace", version: 2 },
      global: { initialized: true, workspaceIds: [], archivedSessionIds: [], pinnedSessionIds: [], defaultWorkspaceId: null },
      tables: { workspaces: {} },
    });
    const targetRuntime = makeRuntime(targetPaths);
    // 备份文件必须放在 target 自己的 backupDir（own/legacy resolver 只接受允许目录）。
    mkdirSync(targetPaths.backupDir, { recursive: true });
    const targetBackup = join(targetPaths.backupDir, "synthetic-inspect.zip");
    copyFileSync(report.file, targetBackup);
    if (existsSync(report.file + ".sha256")) copyFileSync(report.file + ".sha256", targetBackup + ".sha256");
    const progress = [];
    const inspection = await inspectBackup(targetRuntime, targetBackup, {
      onProgress: function (percent, message) {
        progress.push({ percent, message });
      },
    });
    assert.ok(inspection.preview.previewId);
    assertMonotonic(progress.map((item) => item.percent), "inspectBackup");
    const distinct = Array.from(new Set(progress.map((item) => item.percent)));
    assert.ok(distinct.length >= 4, "inspect 不应只有 5%/100%：" + JSON.stringify(distinct));
    assert.match(progress.map((item) => item.message).join("\n"), /逐条校验/);
    assert.equal(progress[progress.length - 1].percent, 100);
  } finally {
    restoreEnv();
  }
});

test("renderTaskCard is render-only and reconciliation is jobId-gated (source contract)", () => {
  const source = readFileSync(new URL("../../lib/client.js", import.meta.url), "utf8");
  const start = source.indexOf("function renderTaskCard(body)");
  const end = source.indexOf("function setTask", start);
  assert.ok(start >= 0 && end > start);
  const renderBlock = source.slice(start, end);
  assert.equal(/model\.task\s*=/.test(renderBlock), false, "renderTaskCard 不得修改任务身份");
  assert.equal(/reconcileTaskWithJob\s*\(/.test(renderBlock), false, "renderTaskCard 不得隐式归一化 Host job");
  const reconcileStart = source.indexOf("function reconcileTaskWithJob");
  const reconcileEnd = source.indexOf("function renderTaskCard(body)", reconcileStart);
  assert.ok(reconcileStart >= 0 && reconcileEnd > reconcileStart);
  const reconcileBlock = source.slice(reconcileStart, reconcileEnd);
  assert.match(reconcileBlock, /task\.jobId !== job\.id/);
  assert.match(reconcileBlock, /isBackupTaskKind\(task\.kind\)/);
  assert.match(reconcileBlock, /task\.state === "timeout"/);
});
