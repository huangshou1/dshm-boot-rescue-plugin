#!/usr/bin/env python3
# B 级：第二轮修正项回归（源码不变量 + Python 参考模型；不执行 JS）。
# 覆盖：共存全 fail closed / 空路径前缀 / own+legacy resolver / 恢复目标严格 /
#       同核心硬门槛 / attachRescue 作用域 / 写后复核 / 门禁前状态写入。
import os
import re
import json
import unittest

from source_probe import bypass_field_used

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(os.path.dirname(HERE))


def read(rel):
    with open(os.path.join(ROOT, rel), encoding="utf-8", errors="replace") as fh:
        return fh.read()


def classify_model(facts):
    """按 lib/coexistence.js 的 r2 规则：任一关键 known=false ⇒ unknown。"""
    if facts.get("homeKnown") is not True or facts.get("profileKnown") is not True:
        return "unknown"
    manifest = facts.get("manifest") or {"known": False}
    installed = facts.get("installed") or {"known": False}
    loader = facts.get("loader") or {"known": False}
    rows = facts.get("rows") or {"known": False}
    if manifest.get("known") is not True:
        return "unknown"
    if installed.get("known") is not True:
        return "unknown"
    if rows.get("known") is not True:
        return "unknown"
    if loader.get("known") is not True:
        return "unknown"
    registered = False
    value = manifest.get("value")
    if isinstance(value, dict):
        deps = value.get("dependencies") or {}
        peers = value.get("peerDependencies") or {}
        profile = ((value.get("dsh") or {}).get("profile") or {}) if isinstance(value.get("dsh"), dict) else {}
        bundles = profile.get("bundles") if isinstance(profile, dict) else None
        registered = ("dshm-backup" in deps or "dshm-backup" in peers
                      or (isinstance(bundles, list) and "dshm-backup" in bundles))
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


def known(**over):
    base = {
        "homeKnown": True,
        "profileKnown": True,
        "manifest": {"known": True, "value": {"dependencies": {}, "dsh": {"profile": {"bundles": []}}}},
        "installed": {"known": True, "value": False},
        "loader": {"known": True, "entry": None},
        "rows": {"known": True, "disabled": False},
    }
    base.update(over)
    return base


class Round2FixesTest(unittest.TestCase):
    def test_coexistence_all_unknown_inputs_fail_closed(self):
        cases = [
            known(homeKnown=False),
            known(profileKnown=False),
            known(manifest={"known": False}),
            known(installed={"known": False, "value": None}),
            known(rows={"known": False}),
            known(loader={"known": False, "entry": None}),
        ]
        for facts in cases:
            self.assertEqual(classify_model(facts), "unknown", json.dumps(facts, ensure_ascii=False))
        self.assertEqual(classify_model(known()), "absent")
        self.assertEqual(classify_model(known(installed={"known": True, "value": True})), "absent")
        self.assertEqual(classify_model(known(
            manifest={"known": True, "value": {"dependencies": {"dshm-backup": "x"}}}),
            ), "registered-unmounted")

    def test_no_empty_download_prefix_authorization(self):
        for rel in ("lib/util.js", "lib/restore.js", "lib/format.js"):
            code = "\n".join(line for line in read(rel).splitlines()
                              if not line.strip().startswith("//") and not line.strip().startswith("*")
                              and not line.strip().startswith("/*"))
            self.assertNotIn("DOWNLOAD_ROOT_PREFIX", code, rel)
            self.assertNotIn('indexOf("")', code, rel)
        util_text = read("lib/util.js")
        self.assertIn("export function allowedDownloadRoot", util_text)
        self.assertIn("if (!root) return false;", util_text)
        restore_text = read("lib/restore.js")
        self.assertGreaterEqual(restore_text.count("util.isAllowedDownloadTarget(paths"), 2)
        self.assertIn("util.isRestoreFallbackTarget(paths", restore_text)

    def test_unified_resolver_used_by_inspect_and_verify(self):
        util_text = read("lib/util.js")
        self.assertIn("export async function resolveBackupFileInput", util_text)
        self.assertIn("lstat(candidate)", util_text)
        self.assertIn("realpath(", util_text)
        self.assertIn("isInsidePath(realRoot, realFile)", util_text)
        restore_text = read("lib/restore.js")
        service_text = read("lib/backup-service.js")
        self.assertGreaterEqual(restore_text.count("util.resolveBackupFileInput"), 1)
        self.assertGreaterEqual(service_text.count("util.resolveBackupFileInput"), 2)
        self.assertNotIn("resolveBackupFileForVerify", service_text)

    def test_restore_target_strict_unknown(self):
        fmt = read("lib/format.js")
        restore = read("lib/restore.js")
        self.assertIn("state.targetKnown === false", fmt)
        for token in ("targetKnown", "registryReadKnown", "sessionStrictErrors"):
            self.assertIn(token, restore)
        backup_js = read("lib/backup.js")
        self.assertIn("strictErrors", backup_js)
        self.assertIn("known: false", backup_js)

    def test_version_gate_is_r17_semantics(self):
        """r17：不再有“核心不一致一律拒绝/硬门槛”，改为服务端独立跨版本确认。

        · core-mismatch（核心/上游不同且格式明确一致）→ 只读预览 + crossVersionConfirm；
        · 核心未知 / 格式不同 / 版本未知 → 仍然 fail closed；
        · 任何 allowVersionMismatch / requiresVersionConfirm 放宽字段都不得被读取或提交。
        """
        fmt = read("lib/format.js")
        restore = read("lib/restore.js")
        service = read("lib/backup-service.js")
        version_text = restore + service
        for rel in ("lib/restore.js", "lib/backup-service.js", "lib/client.js"):
            self.assertFalse(bypass_field_used(read(rel), "allowVersionMismatch"), rel)
            self.assertFalse(bypass_field_used(read(rel), "requiresVersionConfirm"), rel)
        for token in ("BACKUP_VERSION_UNKNOWN", "BACKUP_FORMAT_INCOMPATIBLE",
                      "CROSS_VERSION_CONFIRM_REQUIRED", "RESTORE_VERSION_CHANGED",
                      "crossVersionConfirm", "versionTuple"):
            self.assertIn(token, version_text, token)
        for token in ("RESTORE_MODE_EXACT", "RESTORE_MODE_CROSS_VERSION",
                      "RESTORE_VERSION_FIELDS", "CROSS_VERSION_RISK_ITEMS",
                      "versionTupleOf", "diffVersionTuples"):
            self.assertIn(token, fmt, token)
        self.assertIn("diffVersionTuples", restore)
        self.assertIn("CROSS_VERSION_CONFIRM_REQUIRED", service)
        # 旧的“核心不一致必须出现 BACKUP_CORE_MISMATCH”语义在 r17 已完全移除。
        self.assertNotIn("BACKUP_CORE_MISMATCH", version_text)

    def test_backup_runtime_starts_unknown_and_gated(self):
        service = read("lib/backup-service.js")
        self.assertIn('runtime.coexist = { state: "unknown", writeAllowed: false', service)
        self.assertIn("runtime.writeBlocked = true;", service)
        self.assertIn("pendingRestartCleanupPending", service)
        self.assertLess(service.index("pendingRestartCleanupPending"),
                        service.index("function applyCoexistence"))
        self.assertIn("if (runtime.writeBlocked || runtime.readOnly)", service)
        self.assertIn("applyCoexistence", read("lib/index.js"))

    def test_attach_runtime_scope_and_post_write_verify(self):
        rescue = read("lib/rescue.js")
        self.assertRegex(rescue, r"export async function attachRescue\(ctx, options\) \{\n  let runtime = null;")
        self.assertIn("runtime = createRuntime(ctx);", rescue)
        self.assertIn("export async function verifyWrittenContent", rescue)
        self.assertIn("write-unverified", rescue)
        rename_at = rescue.index("await rename(temporary, filename);")
        verify_at = rescue.index("verifyWrittenContent(filename, rendered.text)")
        self.assertLess(rename_at, verify_at)

    def test_no_auto_escalation_to_bundles(self):
        for rel in ("lib/rescue.js", "lib/client.js", "lib/index.js"):
            text = read(rel)
            for dangerous in ("removeBundles", "profile.bundles =", "writeBundles", "writeProfileBundles"):
                self.assertNotIn(dangerous, text, rel)


if __name__ == "__main__":
    unittest.main(verbosity=2)
