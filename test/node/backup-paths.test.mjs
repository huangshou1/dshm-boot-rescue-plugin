// 状态：外部复核已在官方 Node v24.2.0、Linux x64 执行原有 Node 测试 45/45 通过；Chromium 全量场景通过；本机无 Node/Chromium，r6 新增/修改用例未在本机执行。
// dshm-boot-rescue v1.1.0-r2 — own/legacy 统一备份 resolver 与路径策略（Node 24，合成目录）。
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as util from "../../lib/util.js";
import { buildTargetMappingForTests } from "../../lib/restore.js";

function fixture() {
  const root = mkdtempSync(join(tmpdir(), "dshm-boot-rescue-paths-"));
  const home = join(root, "home");
  const download = join(root, "Download");
  const workspace = join(download, "com.example.app");
  const own = join(workspace, "dshm-boot-rescue-backups", "backups");
  const legacy = join(workspace, "dshm-backup", "backups");
  const sibling = join(workspace, "dshm-backup", "backups-evil");
  mkdirSync(home, { recursive: true });
  mkdirSync(own, { recursive: true });
  mkdirSync(legacy, { recursive: true });
  mkdirSync(sibling, { recursive: true });
  writeFileSync(join(own, "dshm-backup-manual-20261025-000000-aaaaaaaa.zip"), "PK-own");
  writeFileSync(join(legacy, "dshm-backup-manual-20261025-000000-bbbbbbbb.zip"), "PK-legacy");
  writeFileSync(join(sibling, "dshm-backup-manual-20261025-000000-cccccccc.zip"), "PK-sibling");
  writeFileSync(join(own, "not-a-zip.txt"), "nope");
  mkdirSync(join(own, "dir.zip"));
  const paths = {
    home,
    backupDir: own,
    legacyBackupDirs: [legacy],
    workspaceRoot: workspace,
    allowedDownloadPrefix: download,
    restoreFallbackBase: join(workspace, "dshm-backup-restored"),
    profileDir: join(home, "profiles", "ondevice"),
    sessionsDir: join(home, "sessions"),
    workspaceRegistryPath: join(home, "storages", "workspace.json"),
  };
  return { root, paths };
}

test("resolver finds own and legacy backups by basename and absolute path", async () => {
  const { paths } = fixture();
  const own = await util.resolveBackupFileInput(paths, "dshm-backup-manual-20261025-000000-aaaaaaaa.zip");
  assert.equal(own.storage, "own");
  const legacy = await util.resolveBackupFileInput(paths, "dshm-backup-manual-20261025-000000-bbbbbbbb.zip");
  assert.equal(legacy.storage, "legacy");
  const absolute = await util.resolveBackupFileInput(paths, join(paths.legacyBackupDirs[0], "dshm-backup-manual-20261025-000000-bbbbbbbb.zip"));
  assert.equal(absolute.storage, "legacy");
});

test("resolver rejects traversal, sibling prefix, directories, non-zip and symlinks", async () => {
  const { root, paths } = fixture();
  async function expectInvalidCode(factory) {
    await assert.rejects(factory, (error) => {
      assert.equal(error && error.code, "BACKUP_FILE_INVALID");
      return true;
    });
  }
  await expectInvalidCode(() => util.resolveBackupFileInput(paths, "../evil.zip"));
  await expectInvalidCode(() => util.resolveBackupFileInput(paths, "sub/dir.zip"));
  await expectInvalidCode(() => util.resolveBackupFileInput(paths, join(root, "outside.zip")));
  await expectInvalidCode(() => util.resolveBackupFileInput(paths, join(paths.legacyBackupDirs[0] + "-evil", "dshm-backup-manual-20261025-000000-cccccccc.zip")));
  await expectInvalidCode(() => util.resolveBackupFileInput(paths, "not-a-zip.txt"));
  await expectInvalidCode(() => util.resolveBackupFileInput(paths, "dir.zip"));
  const link = join(paths.backupDir, "link.zip");
  let linked = false;
  try {
    symlinkSync(join(paths.legacyBackupDirs[0], "dshm-backup-manual-20261025-000000-bbbbbbbb.zip"), link);
    linked = true;
  } catch (_) {
    // 只在这里吞“平台不允许创建符号链接”的能力异常。
    linked = false;
  }
  if (linked) {
    // 链接创建成功后，resolver 的拒绝断言必须正常向外报告失败，不得被 try/catch 吞掉。
    await expectInvalidCode(() => util.resolveBackupFileInput(paths, link));
  }
});

test("empty allowed download prefix must not authorize arbitrary absolute paths", async () => {
  const { root, paths } = fixture();
  assert.equal(util.isAllowedDownloadTarget({ ...paths, allowedDownloadPrefix: "" }, join(root, "whatever.zip")), false);
  assert.equal(util.isAllowedDownloadTarget(paths, join(root, "outside", "x")), false);
  const source = join(root, "source-workspace");
  mkdirSync(source, { recursive: true });
  const blocked = await buildTargetMappingForTests({ ...paths, allowedDownloadPrefix: "" }, [source]);
  const blockedText = JSON.stringify(blocked.mapping);
  assert.equal(blockedText.includes('"keep"'), false, "空下载根时不得 keep 原目录");
  assert.ok(blockedText.includes("restored"), "空下载根时应重映射到恢复专用目录");
  // 已确认根下、且存在可写的目标目录才允许 keep（由 isAllowedDownloadTarget 与 canReuseExistingDir 共同决定）
  const allowedPaths = { ...paths };
  const allowedSource = join(allowedPaths.allowedDownloadPrefix, "existing-workspace");
  mkdirSync(allowedSource, { recursive: true });
  const kept = await buildTargetMappingForTests(allowedPaths, [allowedSource]);
  assert.ok(JSON.stringify(kept.mapping).includes('"keep"'), "已确认下载根内的可写目录应允许 keep");
});
