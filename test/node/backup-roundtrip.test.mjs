// 状态：外部复核已在官方 Node v24.2.0、Linux x64 执行原有 Node 测试 45/45 通过；Chromium 全量场景通过；本机无 Node/Chromium，r6 新增/修改用例未在本机执行。
// dshm-boot-rescue v1.1.0-r2 — 完全合成数据的备份→校验→预览→恢复往返（Node 24）。
//
// 只用临时目录合成：假 DSHM home、假 core（同版本字符串）、空但合法的 workspace registry。
// 不读取真实备份、不写真实设备；恢复目标为另一个全新的合成 home。
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, copyFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as util from "../../lib/util.js";
import { createBackup, verifyBackupFile } from "../../lib/backup.js";
import { readZipEntry, listZip } from "../../lib/zip.js";
import { inspectBackup, executeRestore } from "../../lib/restore.js";


// 完整环境快照：finally 中恢复原有值，并删除测试期间新增的键；
// 测试之间不共享 DSH_HOME / DSHM_PUBLIC_DOWNLOAD / DSHM_CORE_DIR 等状态。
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
    coreVersion: "0.2.1-rc.2+dshm.73-r2-test",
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
  const workspace = join(download, "com.example.synthetic");
  mkdirSync(home, { recursive: true });
  mkdirSync(workspace, { recursive: true });
  return { home, download, workspace };
}

function makeRuntime(paths) {
  return {
    paths,
    versions: util.collectVersionInfo(paths),
    config: {
      backupDir: null,
      minFreeBytes: 1,
      keepBaseline: 1,
      keepEmergency: 1,
      baseline: { enabled: false, delayMs: 0, minIntervalMs: 1 },
      emergency: { enabled: false, minIntervalMs: 1 },
    },
    logger: { info() {}, warn() {}, error() {} },
    state: { version: 1, lastBaseline: null, lastManual: null, lastEmergency: null, lastRestore: null, verified: {} },
    previews: {},
    job: null,
    bootId: "synthetic:test",
  };
}

function useEnv(instance, core) {
  process.env.DSH_HOME = instance.home;
  process.env.DSHM_HOME = "";
  process.env.DSHM_PUBLIC_DOWNLOAD = instance.workspace;
  process.env.DSHM_PROFILE = "ondevice";
  process.env.DSHM_CORE_DIR = core;
}

test("synthetic backup -> verify -> preview -> restore roundtrip", async () => {
  const root = mkdtempSync(join(tmpdir(), "dshm-boot-rescue-roundtrip-"));
  const core = makeCore(root);
  const source = makeInstance(root, "source");
  const target = makeInstance(root, "target");
  try {
    useEnv(source, core);
    const sourcePaths = util.resolveRuntimePaths(null);
    assert.equal(sourcePaths.backupDirVisible, true);
    // 合成一个合法的空 workspace registry（恢复往返会写回它）
    writeJson(sourcePaths.workspaceRegistryPath, {
      unit: { name: "workspace", version: 2 },
      global: { initialized: true, workspaceIds: [], archivedSessionIds: [], pinnedSessionIds: [], defaultWorkspaceId: null },
      tables: { workspaces: {} },
    });
    const sourceRuntime = makeRuntime(sourcePaths);
    const report = await createBackup(sourceRuntime, "manual", {});
    assert.equal(report.ok, true);
    assert.ok(existsSync(report.file));
    const verify = await verifyBackupFile(sourcePaths, report.file);
    assert.equal(verify.ok, true, JSON.stringify(verify.errors || []));

    // 切到目标实例；把合成备份复制到目标 own 备份目录（仍是合成数据，不涉及真实备份）
    useEnv(target, core);
    const targetPaths = util.resolveRuntimePaths(null);
    mkdirSync(targetPaths.backupDir, { recursive: true });
    const targetBackup = join(targetPaths.backupDir, report.name);
    copyFileSync(report.file, targetBackup);
    const targetRuntime = makeRuntime(targetPaths);
    const inspection = await inspectBackup(targetRuntime, report.name);
    assert.equal(inspection.preview.versionLevel, "exact");
    assert.equal(inspection.preview.canRestore, true);
    assert.equal(inspection.preview.targetFresh, true);

    const result = await executeRestore(targetRuntime, inspection.internal, {});
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.equal(result.needsColdRestart, true);
    assert.ok(existsSync(targetPaths.workspaceRegistryPath), "恢复后应写回合成 workspace registry");
    const restored = JSON.parse(readFileSync(targetPaths.workspaceRegistryPath, "utf8"));
    assert.equal(restored.global.initialized, true);
    // 备份不含凭据：递归检查 manifest 的“对象字段名”，不扫描说明文字值。
    const manifestBytes = await readZipEntry(targetBackup, "manifest.json");
    const manifest = JSON.parse(manifestBytes.toString("utf8"));
    assert.equal(manifest.source.coreVersion, sourceRuntime.versions.coreVersion);
    const SENSITIVE_FIELD_TOKENS = ["token", "cookie", "apikey", "password", "passwd", "secret", "credential", "authorization"];
    function normalizedFieldName(key) {
      return String(key).toLowerCase().replace(/[-_]/g, "");
    }
    function assertNoSensitiveFieldNames(value, path) {
      if (Array.isArray(value)) {
        for (let i = 0; i < value.length; i += 1) assertNoSensitiveFieldNames(value[i], path + "[" + i + "]");
        return;
      }
      if (value === null || typeof value !== "object") return;
      for (const key of Object.keys(value)) {
        const normalized = normalizedFieldName(key);
        for (const token of SENSITIVE_FIELD_TOKENS) {
          assert.equal(normalized.includes(token), false, "manifest 字段名包含敏感词：" + path + "." + key);
        }
        assertNoSensitiveFieldNames(value[key], path + "." + key);
      }
    }
    assertNoSensitiveFieldNames(manifest, "manifest");
    // reason/warning/exclusions 等说明文字中出现“含 token”不应误报（只检查字段名）
    assertNoSensitiveFieldNames({ warnings: ["含 token 的说明文字不是字段名"], exclusions: [{ reason: "cookie 说明" }] }, "text-check");
    // ZIP 条目不得包含 host-ready.json / 凭据文件
    const listed = await listZip(targetBackup);
    const entryNames = (listed.entries || []).map((entry) => String(entry.name || "").toLowerCase());
    const forbiddenEntryNames = ["host-ready.json", ".credentials.yaml", "credentials.yaml", ".credentials.yml", "credentials.yml", "cookies.json", "tokens.json"];
    for (const entryName of entryNames) {
      const base = entryName.split("/").pop();
      assert.equal(forbiddenEntryNames.includes(base), false, "备份 ZIP 不得包含：" + entryName);
      assert.equal(base.includes("credential"), false, "备份 ZIP 不得包含凭据文件：" + entryName);
    }
  } finally {
    restoreEnv();
  }
});

test("environment is fully restored after roundtrip (no shared DSH env)", () => {
  assert.equal(process.env.DSH_HOME, ENV_SNAPSHOT.DSH_HOME);
  assert.equal(process.env.DSHM_PUBLIC_DOWNLOAD, ENV_SNAPSHOT.DSHM_PUBLIC_DOWNLOAD);
  assert.equal(process.env.DSHM_CORE_DIR, ENV_SNAPSHOT.DSHM_CORE_DIR);
  const added = Object.keys(process.env).filter((key) => !Object.prototype.hasOwnProperty.call(ENV_SNAPSHOT, key));
  assert.deepEqual(added, []);
});
