#!/usr/bin/env python3
# B 级：旧 dshm-backup 共存只读状态机（策略表 + 源码守卫 + 决策模型）。
import os
import re
import json
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(os.path.dirname(HERE))


def read(rel):
    with open(os.path.join(ROOT, rel), encoding="utf-8", errors="replace") as fh:
        return fh.read()


def classify_model(facts):
    """按 lib/coexistence.js 的规则写成的 Python 参考模型（B 级；不能替代 C 级）。"""
    installed = facts.get("installed") is True
    registered = facts.get("registered") is True
    loader_known = facts.get("loaderKnown") is True
    entry = facts.get("entry")
    rows_disabled = facts.get("rowsDisabled") is True
    if not installed and not registered:
        return "absent"
    if not registered:
        return "absent"
    if not loader_known:
        return "unknown"
    if rows_disabled:
        return "disabled"
    if entry is not None and entry.get("disabled") is True:
        return "disabled"
    if entry is not None:
        return "enabled"
    return "registered-unmounted"


class CoexistenceTest(unittest.TestCase):
    def setUp(self):
        self.policy = json.loads(read("lib/coexistence-policy.json"))
        self.states = self.policy["states"]

    def test_policy_table(self):
        self.assertEqual(sorted(self.states.keys()),
                         sorted(["absent", "enabled", "disabled", "registered-unmounted", "unknown"]))
        self.assertIs(self.states["absent"]["writeAllowed"], True)
        for state in ("enabled", "disabled", "registered-unmounted", "unknown"):
            self.assertIs(self.states[state]["writeAllowed"], False, state + " 必须禁止备份写入")

    def test_decision_matrix(self):
        self.assertEqual(classify_model({}), "absent")
        self.assertEqual(classify_model({"installed": True, "registered": False}), "absent")
        self.assertEqual(classify_model({"installed": True, "registered": True, "loaderKnown": False}), "unknown")
        self.assertEqual(classify_model({"installed": True, "registered": True, "loaderKnown": True,
                                         "entry": {"disabled": False}}), "enabled")
        self.assertEqual(classify_model({"installed": True, "registered": True, "loaderKnown": True,
                                         "entry": {"disabled": True}}), "disabled")
        self.assertEqual(classify_model({"installed": True, "registered": True, "loaderKnown": True,
                                         "rowsDisabled": True, "entry": {"disabled": False}}), "disabled")
        self.assertEqual(classify_model({"installed": True, "registered": True, "loaderKnown": True,
                                         "entry": None}), "registered-unmounted")

    def test_runtime_guards_exist(self):
        backup = read("lib/backup-service.js")
        self.assertIn("COEXISTENCE_READ_ONLY", backup)
        self.assertGreaterEqual(backup.count("writeBlocked"), 3)
        self.assertIn("共存只读模式：跳过自动健康基线", backup)
        policy_source = read("lib/coexistence.js")
        self.assertIn("classifyLegacyBackup", policy_source)
        self.assertIn("coexistence-policy.json", policy_source)
        self.assertIn("fail closed", policy_source)

    def test_forbidden_write_endpoints_guarded(self):
        backup = read("lib/backup-service.js")
        # 所有会产生备份目录写入/恢复的入口都必须经过 startJob 或显式 writeBlocked 检查
        for endpoint in ('inner === "/api/backup"', 'inner === "/api/emergency"', 'inner === "/api/restore"'):
            self.assertIn(endpoint, backup)
        self.assertIn("if (runtime.writeBlocked)", backup)
        # 只读集合：列表/状态/校验/预览不得被共存只读错误地禁用
        for read_only in ('inner === "/api/state"', 'inner === "/api/backups"',
                          'inner === "/api/verify"', 'inner === "/api/inspect"'):
            self.assertIn(read_only, backup)
        self.assertIn("writeAllowed", backup)
        self.assertIn("coexistence", backup)

    def test_client_shows_coexistence_and_disables_buttons(self):
        client = read("lib/client.js")
        self.assertIn("检测到旧备份插件，备份写入处于共存只读模式", client)
        self.assertIn("writeAllowed !== true", client)
        self.assertIn("disabled: !writeAllowed", client)

    def test_no_auto_uninstall_or_disable_of_legacy(self):
        for rel in ("lib/index.js", "lib/rescue.js", "lib/backup-service.js", "lib/coexistence.js"):
            text = read(rel)
            for forbidden in ("uninstall", "removePlugin(", "disablePlugin("):
                self.assertNotIn(forbidden, text, rel + " 不得自动停用/卸载旧插件")


if __name__ == "__main__":
    unittest.main(verbosity=2)
