// 状态：外部复核已在官方 Node v24.2.0、Linux x64 执行原有 Node 测试 45/45 通过；Chromium 全量场景通过；本机无 Node/Chromium，r6 新增/修改用例未在本机执行。
// dshm-boot-rescue v1.1.0-r2 — 恢复目标严格 fail closed + 同核心版本硬门槛（Node 24，合成目录）。
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as fmt from "../../lib/format.js";
import * as util from "../../lib/util.js";
import { inspectRestoreTargetForTests, executeRestore } from "../../lib/restore.js";

function makePaths() {
  const home = mkdtempSync(join(tmpdir(), "dshm-boot-rescue-restore-"));
  const paths = {
    home,
    sessionsDir: join(home, "sessions"),
    workspaceRegistryPath: join(home, "storages", "workspace.json"),
    hostReady: null,
    workspaceRoot: null,
    restoreFallbackBase: join(home, "dshm-backup-restored"),
    backupDir: join(home, "dshm-boot-rescue", "backups"),
    legacyBackupDirs: [join(home, "dshm-backup", "backups")],
    stagingRoot: join(home, "dshm-boot-rescue", "staging"),
    stateDir: join(home, "dshm-boot-rescue"),
    profileDir: join(home, "profiles", "ondevice"),
  };
  mkdirSync(paths.storagesDir || join(home, "storages"), { recursive: true });
  return paths;
}

test("empty known target is fresh; corrupt registry is unknown and not fresh", async () => {
  const paths = makePaths();
  const empty = await inspectRestoreTargetForTests(paths);
  assert.equal(empty.fresh, true);
  writeFileSync(paths.workspaceRegistryPath, "{not json", "utf8");
  const corrupt = await inspectRestoreTargetForTests(paths);
  assert.equal(corrupt.fresh, false);
  assert.ok(corrupt.freshReasons.join("；").includes("fail closed") || corrupt.freshReasons.join("；").includes("无法"));
});

test("unsupported/old-format session artifacts are not a fresh target", async () => {
  const paths = makePaths();
  const projectDir = join(paths.sessionsDir, "p1");
  const sessionDir = join(projectDir, fmt.encodeSegment("synthetic-session"));
  mkdirSync(sessionDir, { recursive: true });
  writeFileSync(join(sessionDir, "session.v3.jsonl.zstd"), "old", "utf8");
  const target = await inspectRestoreTargetForTests(paths);
  assert.equal(target.fresh, false);
  assert.ok(target.freshReasons.join("；").includes("fail closed"));
});

test("unparseable session directory name is not a fresh target", async () => {
  const paths = makePaths();
  const projectDir = join(paths.sessionsDir, "p1");
  mkdirSync(join(projectDir, "%ZZ"), { recursive: true });
  const target = await inspectRestoreTargetForTests(paths);
  assert.equal(target.fresh, false);
});

test("r17 version classification: cross-version only for core-mismatch with matching formats; unknown/format-mismatch and allowVersionMismatch bypass stay rejected", async () => {
  const exact = { coreVersion: "0.2.1-rc.2+dshm.73", upstreamDshVersion: "0.2.1-rc.2", sessionFormatVersion: 4, workspaceDomainVersion: 2 };
  const same = fmt.describeVersionComparison(exact, exact);
  assert.equal(same.level, "exact");
  assert.equal(same.restoreMode, "exact");
  assert.equal(same.crossVersionRequired, false);
  const coreDiff = fmt.describeVersionComparison({ ...exact, coreVersion: "0.2.0" }, exact);
  assert.equal(coreDiff.level, "core-mismatch");
  assert.equal(coreDiff.restoreMode, "cross-version");
  assert.equal(coreDiff.crossVersionRequired, true);
  assert.equal(coreDiff.crossVersionAllowed, true);
  assert.ok(coreDiff.differences.some((item) => item.field === "coreVersion"));
  const upstreamDiff = fmt.describeVersionComparison({ ...exact, upstreamDshVersion: "0.1.9" }, exact);
  assert.equal(upstreamDiff.level, "core-mismatch");
  assert.equal(upstreamDiff.restoreMode, "cross-version");
  const unknown = fmt.describeVersionComparison({ ...exact, coreVersion: "unknown" }, exact);
  assert.equal(unknown.level, "unknown");
  assert.equal(unknown.restoreMode, null);
  const formatMismatch = fmt.describeVersionComparison({ ...exact, sessionFormatVersion: 3 }, exact);
  assert.equal(formatMismatch.level, "format-mismatch");
  assert.equal(formatMismatch.restoreMode, null);
  assert.equal(formatMismatch.crossVersionAllowed, false);
  const paths = makePaths();
  const runtime = { paths, logger: { info() {}, warn() {}, error() {} } };
  const internal = {
    canRestore: true,
    conflicts: [],
    versionLevel: "core-mismatch",
    restoreMode: "cross-version",
    manifest: { source: { ...exact, coreVersion: "0.2.0" } },
    filePath: join(paths.backupDir, "x.zip"),
  };
  // 只传 allowVersionMismatch 不能获得跨版本权限；confirm 也不能替代 crossVersionConfirm。
  await assert.rejects(
    () => executeRestore(runtime, internal, { allowVersionMismatch: true }),
    (error) => error && error.code === "CROSS_VERSION_CONFIRM_REQUIRED"
  );
  await assert.rejects(
    () => executeRestore(runtime, internal, { confirm: true }),
    (error) => error && error.code === "CROSS_VERSION_CONFIRM_REQUIRED"
  );
  // 版本未知：即使显式 crossVersionConfirm 也必须拒绝。
  await assert.rejects(
    () =>
      executeRestore(
        runtime,
        { ...internal, versionLevel: "unknown", restoreMode: null, manifest: { source: { ...exact, coreVersion: "unknown" } } },
        { crossVersionConfirm: true }
      ),
    (error) => error && error.code === "BACKUP_VERSION_UNKNOWN"
  );
});

test("fresh target assessment unknowns are fail closed", () => {
  for (const state of [
    { targetKnown: false, unknownReason: "x" },
    { registryReadKnown: false },
    { sessionScanKnown: false },
    { sessionStrictErrors: 1 },
    { workspaceJsonExists: true, registryValid: false },
  ]) {
    const result = fmt.assessFreshTarget(state);
    assert.equal(result.fresh, false, JSON.stringify(state));
  }
});
