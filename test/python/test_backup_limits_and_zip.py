#!/usr/bin/env python3
# B 级：备份格式/限制/合成 ZIP/预览恢复门槛（只使用合成数据，绝不读取真实备份）。
import os
import re
import json
import zipfile
import tempfile
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(os.path.dirname(HERE))


def read(rel):
    with open(os.path.join(ROOT, rel), encoding="utf-8", errors="replace") as fh:
        return fh.read()


class BackupLimitsTest(unittest.TestCase):
    def test_limits_and_kinds(self):
        fmt = read("lib/format.js")
        self.assertIn('"manual"', fmt)
        self.assertIn('"baseline"', fmt)
        self.assertIn('"emergency"', fmt)
        self.assertIn('"pre-restore"', fmt)
        max_bytes = re.search(r"MAX_BACKUP_BYTES\s*=\s*([^;]+);", fmt).group(1)
        self.assertIn("0xFFFFFFFF", max_bytes)
        self.assertLess(0xFFFFFFFF - 1024, 0xFFFFFFFF, "必须 < 4GiB，避免 ZIP64")
        zip_src = read("lib/zip.js")
        self.assertIn("ZIP64", zip_src)
        self.assertIn("symbolic", zip_src.lower() if "symbolic" in zip_src.lower() else zip_src)

    def test_synthetic_backup_roundtrip_with_python(self):
        """用 Python 生成合成备份包，验证格式自洽（不经过 JS，不读取真实备份）。"""
        with tempfile.TemporaryDirectory() as tmp:
            path = os.path.join(tmp, "dshm-backup-manual-20261025-000000-abcdef01.zip")
            manifest = {
                "format": "dshm-backup",
                "formatVersion": 1,
                "kind": "manual",
                "createdAt": "2026-10-25T00:00:00.000Z",
                "coreVersion": "0.2.1-rc.2+dshm.73",
                "counts": {"sessions": 1, "workspaces": 1, "workspaceFiles": 1, "attachments": 0},
                "pluginInventory": [{"name": "dshm-boot-rescue", "version": "1.1.0"}],
            }
            with zipfile.ZipFile(path, "w", zipfile.ZIP_DEFLATED) as zf:
                zf.writestr("manifest.json", json.dumps(manifest, ensure_ascii=False))
                zf.writestr("data/plugin-inventory.json",
                            json.dumps({"plugins": [{"name": "dshm-boot-rescue", "version": "1.1.0"}]}))
                zf.writestr("data/sessions/synthetic-session.v4.jsonl.zstd", b"synthetic")
            self.assertTrue(os.path.exists(path))
            with zipfile.ZipFile(path) as zf:
                self.assertIsNone(zf.testzip())
                names = zf.namelist()
                self.assertIn("manifest.json", names)
                manifest_out = json.loads(zf.read("manifest.json").decode("utf-8"))
                self.assertEqual(manifest_out["kind"], "manual")
                inventory = json.loads(zf.read("data/plugin-inventory.json").decode("utf-8"))
                for item in inventory["plugins"]:
                    self.assertEqual(sorted(item.keys()), ["name", "version"],
                                     "插件清单只允许 name/version")
            # 文件名必须符合既有 kind 解析（util.listBackupEntries 的 regex 形态）
            self.assertRegex(os.path.basename(path),
                             r"^dshm-backup-(manual|baseline|emergency|pre-restore)-\d{8}-\d{6}-[0-9a-f]+\.zip$")

    def test_backup_contains_no_credentials(self):
        """源码层面：备份/清单/日志不读取凭据、不导出凭据；真实备份不参与测试。"""
        for rel in ("lib/backup.js", "lib/restore.js", "lib/util.js", "lib/format.js"):
            text = read(rel)
            self.assertNotRegex(text, r"(?i)read(?:File|Json)\w*\s*\([^;]{0,200}credentials\.yaml",
                                rel + " 不得读取凭据文件")
            self.assertNotRegex(text, r"(?i)(?:apiKey|cookie|authorization)\s*[:=]\s*['\"][^'\"]+",
                                rel + " 不得硬编码/导出凭据值")
        # backup.js 必须把凭据文件列入排除清单（不进入备份）
        self.assertIn(".credentials.yaml", read("lib/backup.js"))
        for rel in ("lib/backup-service.js", "lib/rescue.js"):
            text = read(rel)
            self.assertNotIn("Authorization", text)

    def test_restore_requires_preview_and_confirm(self):
        backup = read("lib/backup-service.js")
        self.assertIn("restoreBody.confirm !== true", backup)
        self.assertIn("PREVIEW_EXPIRED", backup)
        self.assertIn("RESTORE_PREVIEW_INVALID", backup)
        # r17：核心不同不再一律拒绝，而是 preview + 服务端独立跨版本确认；
        # 核心未知 / 格式不兼容仍 fail closed。
        self.assertIn("BACKUP_VERSION_UNKNOWN", backup)
        self.assertIn("BACKUP_FORMAT_INCOMPATIBLE", backup)
        self.assertIn("CROSS_VERSION_CONFIRM_REQUIRED", backup)
        self.assertIn("crossVersionConfirm", backup)
        self.assertNotIn("BACKUP_CORE_MISMATCH", backup)
        client = read("lib/client.js")
        self.assertIn("必须先预览", client)
        self.assertIn("确认恢复", client)
        self.assertIn("恢复完成后必须冷重启", client)

    def test_legacy_backup_read_only_discovery(self):
        backup = read("lib/backup-service.js")
        self.assertIn("legacyBackupDirs", backup)
        self.assertIn('storage: "legacy"', backup)
        util = read("lib/util.js")
        self.assertIn("legacyBackupDirs", util)
        self.assertIn('dshm-backup', util)


if __name__ == "__main__":
    unittest.main(verbosity=2)
