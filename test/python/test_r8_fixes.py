#!/usr/bin/env python3
# B 级：r8 loader.entries() generator 契约适配回归（源码/测试结构；不执行 JS）。
import os
import re
import unittest

from source_probe import bypass_field_used

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(os.path.dirname(HERE))


def read(rel):
    with open(os.path.join(ROOT, rel), encoding="utf-8", errors="replace") as fh:
        return fh.read()


class R8FixesTest(unittest.TestCase):
    def test_materializer_contract(self):
        coex = read("lib/coexistence.js")
        for token in ("export function materializeLoaderEntries", "MAX_LOADER_ENTRIES = 4096",
                      "Array.isArray(raw)", "Symbol.iterator", "typeof iterator.next",
                      "iterator.return()", "isMapOrSetValue(raw)", "isPlainLoaderValue(raw)",
                      "loaderEntryValidationError", "4096"):
            self.assertIn(token, coex, token)
        self.assertNotIn("loader.entries() || []", coex)
        self.assertNotIn("Array.from(loader.entries())", coex)
        self.assertNotIn("...loader.entries()", coex)

    def test_two_paths_share_materializer(self):
        backup = read("lib/backup-service.js")
        self.assertIn('from "./coexistence.js"', backup)
        self.assertIn("materializeLoaderEntries", backup)
        self.assertIn("export function scanHostLoaderEntries", backup)
        self.assertIn("scanHostLoaderEntries(loader)", backup)
        self.assertIn("for (let i = 0; i < entries.length; i += 1)", backup)
        self.assertIn("loader.entries() 结构非法", backup)
        # Host 扫描失败必须显式 ok:false，不得静默 suspects=[]
        self.assertIn('return { ok: false, reason: "loader.entries() 结构非法：', backup)

    def test_node_tests_cover_generator_edges(self):
        test = read("test/node/loader-contract.test.mjs")
        for token in ("materializeLoaderEntries", "findLoaderEntry", "detectLegacyBackupCoexistence",
                      "scanHostLoaderEntries", "4096", "4097", "new Map()", "new Set()",
                      "plainIterable", "asyncOnly", "generator throws",
                      "fiber.state=3", "no-fiber", "iterator.return"):
            self.assertIn(token, test, token)
        coex_test = read("test/node/coexistence.test.mjs")
        self.assertIn("valid core96 generator entries are accepted", coex_test)
        self.assertIn("invalid non-array/non-iterable loader.entries() shapes", coex_test)

    def test_previous_fixes_retained(self):
        self.assertIn("isAbsolute", re.search(r'import \{([^}]*)\} from "node:path";', read("lib/util.js")).group(1))
        self.assertIn("function cleanupPreviews(runtime)", read("lib/backup-service.js"))
        self.assertIn("manifestStructuralFact", read("lib/coexistence.js"))
        self.assertIn("export function materializeLoaderEntries", read("lib/coexistence.js"))
        self.assertIn("util.resolveBackupFileInput", read("lib/restore.js"))
        self.assertIn("verifyWrittenContent", read("lib/rescue.js"))
        version_text = read("lib/restore.js") + read("lib/backup-service.js")
        self.assertFalse(bypass_field_used(version_text, "allowVersionMismatch"))
        self.assertFalse(bypass_field_used(version_text, "requiresVersionConfirm"))
        self.assertIn("crossVersionConfirm", read("lib/restore.js"))


if __name__ == "__main__":
    unittest.main(verbosity=2)
