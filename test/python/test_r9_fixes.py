#!/usr/bin/env python3
# B 级：r9 仅修正 loader test assertion + Map/Set brand 检查。
import os
import re
import unittest

from source_probe import bypass_field_used

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(os.path.dirname(HERE))


def read(rel):
    with open(os.path.join(ROOT, rel), encoding="utf-8", errors="replace") as fh:
        return fh.read()


class R9FixesTest(unittest.TestCase):
    def test_map_set_brand_check(self):
        coex = read("lib/coexistence.js")
        self.assertIn("MAP_SIZE_GETTER", coex)
        self.assertIn("SET_SIZE_GETTER", coex)
        self.assertIn("Object.getOwnPropertyDescriptor(Map.prototype, \"size\")", coex)
        self.assertIn("Object.getOwnPropertyDescriptor(Set.prototype, \"size\")", coex)
        self.assertIn("MAP_SIZE_GETTER.call(value)", coex)
        self.assertIn("SET_SIZE_GETTER.call(value)", coex)
        self.assertNotIn("Object.prototype.toString.call(value)", coex)
        self.assertNotIn('tag === "[object Map]"', coex)

    def test_loader_test_assertion_is_public_contract(self):
        test = read("test/node/loader-contract.test.mjs")
        self.assertNotIn("facts.entry", test)
        self.assertIn('assert.equal(result3.state, "enabled")', test)
        self.assertIn("assert.equal(result3.writeAllowed, false)", test)
        self.assertIn("assert.equal(result3.facts.loaderKnown, true)", test)
        self.assertIn("vm.runInNewContext", test)
        self.assertIn('Symbol.toStringTag', test)
        self.assertIn("spoofed", test.lower())

    def test_regressions_retained(self):
        test = read("test/node/loader-contract.test.mjs")
        for token in ("materializeLoaderEntries", "findLoaderEntry", "detectLegacyBackupCoexistence",
                      "scanHostLoaderEntries", "4096", "4097", "fiber.state=3",
                      "no-fiber", "plainIterable", "asyncOnly"):
            self.assertIn(token, test, token)
        coex = read("lib/coexistence.js")
        self.assertIn("MAX_LOADER_ENTRIES = 4096", coex)
        self.assertIn("Array.isArray(raw)", coex)
        self.assertIn("iterator.return()", coex)
        self.assertNotIn("loader.entries() || []", coex)

    def test_previous_fixes_retained(self):
        util = read("lib/util.js")
        self.assertIn("isAbsolute", re.search(r'import \{([^}]*)\} from "node:path";', util).group(1))
        self.assertIn("function cleanupPreviews(runtime)", read("lib/backup-service.js"))
        self.assertIn("manifestStructuralFact", read("lib/coexistence.js"))
        self.assertIn("materializeLoaderEntries", read("lib/coexistence.js"))
        self.assertIn("util.resolveBackupFileInput", read("lib/restore.js"))
        self.assertIn("verifyWrittenContent", read("lib/rescue.js"))
        version_text = read("lib/restore.js") + read("lib/backup-service.js")
        self.assertFalse(bypass_field_used(version_text, "allowVersionMismatch"))
        self.assertFalse(bypass_field_used(version_text, "requiresVersionConfirm"))
        self.assertIn("CROSS_VERSION_CONFIRM_REQUIRED", read("lib/restore.js"))


if __name__ == "__main__":
    unittest.main(verbosity=2)
