#!/usr/bin/env python3
# B 级：第四轮小范围修正回归（源码不变量 + Python 参考模型；不执行 JS）。
# 覆盖：findLoaderEntry 严格数组 / 真实 detect 测试存在性 / 稳定错误码断言 /
#       roundtrip 字段名扫描与 ZIP 条目凭据检查 / 原有安全修复保持。
import os
import re
import unittest

from source_probe import bypass_field_used

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(os.path.dirname(HERE))


def read(rel):
    with open(os.path.join(ROOT, rel), encoding="utf-8", errors="replace") as fh:
        return fh.read()


def find_loader_entry_model(entries_result):
    """r8 参考模型：Array 可物化；python 侧只能模拟 array，非法形状仍拒绝。"""
    if isinstance(entries_result, list):
        return {"known": True, "entry": None}
    return {"known": False, "entry": None, "error": "loader.entries() 返回结构非法"}


class R4FixesTest(unittest.TestCase):
    def test_find_loader_entry_strict_array(self):
        coex = read("lib/coexistence.js")
        self.assertIn("export function materializeLoaderEntries", coex)
        self.assertIn("Array.isArray(raw)", coex)
        self.assertIn("Symbol.iterator", coex)
        self.assertIn("MAX_LOADER_ENTRIES", coex)
        self.assertIn('error: "loader.entries() 返回结构非法"', coex)
        self.assertNotIn("loader.entries() || []", coex)
        self.assertEqual(find_loader_entry_model([])["known"], True)
        for shape in ({}, "entries", 7, None, None):
            result = find_loader_entry_model(shape)
            self.assertEqual(result["known"], False, repr(shape))
        self.assertEqual(find_loader_entry_model(None)["error"], "loader.entries() 返回结构非法")

    def test_node_detect_tests_exist_for_real_detector(self):
        test_src = read("test/node/coexistence.test.mjs")
        self.assertIn("detectLegacyBackupCoexistence", test_src)
        self.assertIn("loader.entries() explicitly []", test_src)
        self.assertIn("invalid non-array/non-iterable loader.entries() shapes", test_src)
        self.assertIn("for (const shape of invalidShapes)", test_src)
        for shape_text in ("{}", '"entries"', "7", "null", "undefined"):
            self.assertIn(shape_text, test_src)

    def test_backup_paths_asserts_stable_error_code(self):
        paths_test = read("test/node/backup-paths.test.mjs")
        self.assertIn("BACKUP_FILE_INVALID", paths_test)
        self.assertIn("error.code", paths_test)
        self.assertNotIn("/备份文件/", paths_test)
        self.assertNotIn("/备份路径/", paths_test)
        self.assertIn("if (linked) {", paths_test)

    def test_roundtrip_checks_field_names_and_zip_entries(self):
        rt = read("test/node/backup-roundtrip.test.mjs")
        self.assertIn("assertNoSensitiveFieldNames", rt)
        self.assertIn("normalizedFieldName", rt)
        self.assertIn("listZip", rt)
        self.assertIn("forbiddenEntryNames", rt)
        self.assertIn("host-ready.json", rt)
        self.assertNotIn("JSON.stringify(manifest).toLowerCase()", rt)
        # 说明文字中出现 token 不应误报：字段名扫描函数存在，值不参与敏感词扫描
        self.assertNotIn("JSON.stringify(manifest)", rt)

    def test_previous_safety_fixes_still_present(self):
        util = read("lib/util.js")
        self.assertIn("isAbsolute", re.search(r'import \{([^}]*)\} from "node:path";', util).group(1))
        service = read("lib/backup-service.js")
        self.assertIn("function cleanupPreviews(runtime)", service)
        coex = read("lib/coexistence.js")
        self.assertIn("export function manifestStructuralFact", coex)
        self.assertIn("不支持的 rows 内容", coex)
        self.assertIn("manifestStructuralFact(manifestFact.value)", coex)
        # r17：exact/core-mismatch 由服务端独立校验；允许注释里点名“拒绝
        # allowVersionMismatch”，但不得把它做成可读字段/可提交参数。
        version_text = read("lib/restore.js") + read("lib/backup-service.js")
        self.assertFalse(bypass_field_used(version_text, "allowVersionMismatch"))
        self.assertFalse(bypass_field_used(version_text, "requiresVersionConfirm"))
        self.assertIn("crossVersionConfirm", read("lib/restore.js"))
        self.assertIn("CROSS_VERSION_CONFIRM_REQUIRED", read("lib/restore.js") + read("lib/backup-service.js"))
        self.assertIn("util.resolveBackupFileInput", read("lib/restore.js"))
        self.assertIn("util.isAllowedDownloadTarget(paths", read("lib/restore.js"))
        self.assertIn("verifyWrittenContent", read("lib/rescue.js"))


if __name__ == "__main__":
    unittest.main(verbosity=2)
