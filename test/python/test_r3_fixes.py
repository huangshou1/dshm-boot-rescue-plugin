#!/usr/bin/env python3
# B 级：第三轮修正回归（源码不变量 + Python 参考模型；不执行 JS）。
# 覆盖：isAbsolute 导入 / 未定义标识符可见性 / manifest 结构严格 / rows 严格解析 /
#       未知 facts fail closed / 路径策略 / 测试可靠性（符号链接与环境快照）。
import os
import re
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(os.path.dirname(HERE))


def read(rel):
    with open(os.path.join(ROOT, rel), encoding="utf-8", errors="replace") as fh:
        return fh.read()


def is_plain_object(value):
    return isinstance(value, dict)


def manifest_structural_known(value):
    """lib/coexistence.js manifestStructuralFact 的 Python 参考模型。"""
    if not is_plain_object(value):
        return False
    for field in ("dependencies", "peerDependencies"):
        if field in value and not is_plain_object(value[field]):
            return False
    if "dsh" in value and not is_plain_object(value["dsh"]):
        return False
    if is_plain_object(value.get("dsh")):
        dsh = value["dsh"]
        if "profile" in dsh and not is_plain_object(dsh["profile"]):
            return False
        if is_plain_object(dsh.get("profile")) and "bundles" in dsh["profile"]:
            bundles = dsh["profile"]["bundles"]
            if not isinstance(bundles, list) or any(not isinstance(item, str) for item in bundles):
                return False
    return True


def rows_disabled_strict(text):
    """lib/coexistence.js readRowsDisabledFact 的严格 Python 参考模型。
    返回 ("known", disabled) 或 ("unknown", reason)。"""
    if "\t" in text:
        return ("unknown", "tab")
    if "\u0000" in text:
        return ("unknown", "nul")
    rows = []
    current = None
    seen = set()
    for raw in text.split("\n"):
        line = raw[:-1] if raw.endswith("\r") else raw
        if line.strip() == "" or line.strip().startswith("#"):
            continue
        row_match = re.match(r"^-\s+id:\s*(\S.*)$", line)
        if row_match:
            value = row_match.group(1).strip()
            if len(value) >= 2 and value[0] == value[-1] and value[0] in ("'", '"'):
                value = value[1:-1]
            if not re.match(r"^[@A-Za-z0-9][A-Za-z0-9@._/:+-]*$", value or ""):
                return ("unknown", "bad id")
            if value in seen:
                return ("unknown", "duplicate id")
            seen.add(value)
            current = {"id": value, "disabled": False, "seen_disabled": False}
            rows.append(current)
            continue
        disabled_match = re.match(r"^ {2}disabled:\s*(true|false)\s*$", line)
        if disabled_match and current is not None:
            if current["seen_disabled"]:
                return ("unknown", "duplicate disabled")
            current["seen_disabled"] = True
            current["disabled"] = disabled_match.group(1) == "true"
            continue
        return ("unknown", "unsupported content")
    disabled = any(row["id"] == "dshm-backup" and row["disabled"] for row in rows)
    return ("known", disabled)


def classify_model(facts):
    if not facts.get("homeKnown") or not facts.get("profileKnown"):
        return "unknown"
    manifest = facts.get("manifest") or {"known": False}
    installed = facts.get("installed") or {"known": False}
    loader = facts.get("loader") or {"known": False}
    rows = facts.get("rows") or {"known": False}
    if manifest.get("known") is not True or not manifest_structural_known(manifest.get("value")):
        return "unknown"
    if installed.get("known") is not True or rows.get("known") is not True or loader.get("known") is not True:
        return "unknown"
    value = manifest.get("value") or {}
    deps = value.get("dependencies") if isinstance(value.get("dependencies"), dict) else {}
    peers = value.get("peerDependencies") if isinstance(value.get("peerDependencies"), dict) else {}
    dsh = value.get("dsh") if isinstance(value.get("dsh"), dict) else {}
    profile = dsh.get("profile") if isinstance(dsh.get("profile"), dict) else {}
    bundles = profile.get("bundles") if isinstance(profile.get("bundles"), list) else []
    registered = "dshm-backup" in deps or "dshm-backup" in peers or "dshm-backup" in bundles
    if installed.get("value") is not True and not registered:
        return "absent"
    if not registered:
        return "absent"
    if rows.get("disabled") is True:
        return "disabled"
    entry = loader.get("entry")
    if entry and entry.get("disabled") is True:
        return "disabled"
    if entry:
        return "enabled"
    return "registered-unmounted"


class R3FixesTest(unittest.TestCase):
    def test_isabsolute_explicit_import_and_used(self):
        util = read("lib/util.js")
        import_line = re.search(r'import \{([^}]*)\} from "node:path";', util).group(1)
        self.assertIn("isAbsolute", import_line)
        self.assertIn("isAbsolute(rawPublic)", util)
        self.assertIn("export function allowedDownloadRoot", util)

    def test_no_removed_helper_left_called(self):
        service = read("lib/backup-service.js")
        self.assertIn("function cleanupPreviews(runtime)", service)
        self.assertIn("cleanupPreviews(runtime);", service)

    def test_manifest_structure_is_not_just_json_parse(self):
        coex = read("lib/coexistence.js")
        self.assertIn("export function manifestStructuralFact", coex)
        self.assertIn("manifest 顶层不是非数组对象", coex)
        self.assertIn("dependencies 结构非法", coex)
        self.assertIn("peerDependencies 结构非法", coex)
        self.assertIn("dsh 结构非法", coex)
        self.assertIn("dsh.profile 结构非法", coex)
        self.assertIn("dsh.profile.bundles 不是字符串数组", coex)
        self.assertIn("readJsonFact(join(profileDir, \"package.json\"), manifestStructuralFact)", coex)
        for bad in (None, [], "x", 7, True, {"dependencies": None}, {"dependencies": []},
                    {"peerDependencies": "x"}, {"dsh": None}, {"dsh": []},
                    {"dsh": {"profile": None}}, {"dsh": {"profile": {"bundles": "x"}}},
                    {"dsh": {"profile": {"bundles": [1]}}}):
            self.assertFalse(manifest_structural_known(bad), repr(bad))
        self.assertTrue(manifest_structural_known({"dependencies": {}, "dsh": {"profile": {"bundles": []}}}))

    def test_rows_strict_parser_rejects_unknown_structures(self):
        coex = read("lib/coexistence.js")
        self.assertIn("不支持的 rows 内容", coex)
        self.assertIn("不支持的制表符缩进", coex)
        self.assertIn("重复的 row id", coex)
        self.assertIn("同一行重复 disabled", coex)
        self.assertEqual(rows_disabled_strict(""), ("known", False))
        self.assertEqual(rows_disabled_strict("# c\n\n- id: dshm-backup\n  disabled: true\n"), ("known", True))
        self.assertEqual(rows_disabled_strict("- id: dshm-backup\n"), ("known", False))
        for bad in ("- id: dshm-backup\n    disabled: true\n",
                    "- id: dshm-backup\n\tconfig: x\n",
                    "foo: bar\n",
                    "- id: dshm-backup\n  disabled: true\n  disabled: false\n",
                    "- id: dshm-backup\n- id: dshm-backup\n  disabled: true\n",
                    "- id: bad id\n"):
            status, _ = rows_disabled_strict(bad)
            self.assertEqual(status, "unknown", repr(bad))

    def test_coexistence_unknown_facts_fail_closed(self):
        base = {
            "homeKnown": True, "profileKnown": True,
            "manifest": {"known": True, "value": {"dependencies": {}, "dsh": {"profile": {"bundles": []}}}},
            "installed": {"known": True, "value": False},
            "loader": {"known": True, "entry": None},
            "rows": {"known": True, "disabled": False},
        }
        self.assertEqual(classify_model(base), "absent")
        for override in ({"homeKnown": False}, {"profileKnown": False},
                         {"manifest": {"known": False}},
                         {"manifest": {"known": True, "value": None}},
                         {"manifest": {"known": True, "value": []}},
                         {"manifest": {"known": True, "value": {"dependencies": []}}},
                         {"installed": {"known": False, "value": None}},
                         {"rows": {"known": False}},
                         {"loader": {"known": False, "entry": None}}):
            facts = dict(base)
            facts.update(override)
            self.assertEqual(classify_model(facts), "unknown", repr(override))
        residual = dict(base)
        residual["installed"] = {"known": True, "value": True}
        self.assertEqual(classify_model(residual), "absent")

    def test_download_branches_and_empty_prefix_policy(self):
        util = read("lib/util.js")
        for token in ('typeof env.DSHM_PUBLIC_DOWNLOAD === "string"', "!isAbsolute(rawPublic)",
                      "lstatSync(candidatePublic)", "publicInfo.isDirectory()",
                      "未确认", "publicDownloadEvidence"):
            self.assertIn(token, util)
        code_lines = [line for line in util.splitlines()
                      if not line.strip().startswith(("//", "*", "/*"))]
        code = "\n".join(code_lines)
        self.assertNotIn("DOWNLOAD_ROOT_PREFIX", code)
        self.assertNotIn('indexOf("")', code)
        self.assertIn('if (!root) return false;', code)

    def test_node_test_reliability_patterns(self):
        coexist_test = read("test/node/coexistence.test.mjs")
        self.assertIn("function baseFacts(", coexist_test)
        self.assertIn('assert.equal(result.state, "absent")', coexist_test)
        self.assertIn("manifestStructuralFact", coexist_test)
        self.assertIn('assert.equal(result.state, "unknown"', coexist_test)
        paths_test = read("test/node/backup-paths.test.mjs")
        self.assertIn("let linked = false;", paths_test)
        self.assertIn("if (linked) {", paths_test)
        catch_at = paths_test.index("catch (_) {")
        if_at = paths_test.index("if (linked) {")
        reject_at = paths_test.index("await expectInvalidCode(() => util.resolveBackupFileInput(paths, link))")
        self.assertLess(catch_at, if_at)
        self.assertLess(if_at, reject_at)
        roundtrip = read("test/node/backup-roundtrip.test.mjs")
        self.assertIn("ENV_SNAPSHOT", roundtrip)
        self.assertIn("delete process.env[key]", roundtrip)
        self.assertIn("function restoreEnv()", roundtrip)
        self.assertNotIn("ORIGINAL_ENV", roundtrip)


if __name__ == "__main__":
    unittest.main(verbosity=2)
