#!/usr/bin/env python3
# B 级：第六轮修正回归（源码不变量 + 文档/证据结构检查；不执行 JS/Chromium）。
import os
import re
import unittest

from source_probe import bypass_field_used

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(os.path.dirname(HERE))


def read(rel):
    with open(os.path.join(ROOT, rel), encoding="utf-8", errors="replace") as fh:
        return fh.read()


class R6FixesTest(unittest.TestCase):
    def test_health_incident_text_priority_and_scope(self):
        client = read("lib/client.js")
        # 明确失败容器优先；有非本插件健康 UI 时不得仅凭正文关键词判失败
        self.assertIn("function failureContainerPresent()", client)
        self.assertIn('if (failureContainerPresent()) return "failure";', client)
        self.assertIn('if (!healthy && failureTextPresent(text)) return "failure";', client)
        # 仍保留 pending-only 识别
        self.assertIn("pending \\(waiting for service", client)
        self.assertIn("web boot:\\s*\\d+\\s+entr(?:y|ies)\\s+did not activate", client)
        # 本插件 DOM 继续排除
        self.assertIn("element.closest && element.closest(OWNED_SELECTOR)", client)

    def test_browser_ten_scenarios_and_cleanup_timeouts(self):
        browser = read("test/browser/dom-mount.test.mjs")
        for scenario in ("standard-failure", "pending-only", "healthy", "service-down", "loading",
                         "delayed-pending", "delayed-healthy", "healthy-incident-text",
                         "healthy-to-failure", "failure-to-healthy"):
            self.assertIn('"' + scenario + '"', browser, scenario)
        self.assertGreaterEqual(browser.count("name: \""), 10)
        self.assertIn("closeAllConnections", browser)
        self.assertIn("closeIdleConnections", browser)
        self.assertIn("function closePage", browser)
        self.assertIn("CDP request timeout", browser)
        self.assertIn("timeout: 240000", browser)
        self.assertIn("serviceDown", browser)
        self.assertIn('"/dshm-boot-rescue/state"', browser)
        self.assertIn("res.writeHead(500", browser)
        self.assertIn("getterHits", browser)

    def test_chain_parse_export_and_rollback_lifecycle(self):
        ref = read("test/node/dshm-reference/client-modules-excerpt.mjs")
        self.assertIn("export { parseDshClient, optionalStringArray };", ref)
        chain = read("test/node/incident-regression-chain.test.mjs")
        self.assertIn("CHAIN_GAPS.length, 4", chain)
        self.assertIn("回滚生命周期", chain)
        self.assertIn("simulateNextColdStart", chain)
        self.assertIn("KNOWN LIMITATION", chain)
        self.assertIn("ensureProfile", chain)
        # 不宣称完整链通过
        self.assertIn("不得宣称完整链通过", chain)
        # 回滚不能靠手工删除 managed block 来宣称通过
        self.assertNotIn("手动删除 old managed block", chain)

    def test_current_status_and_history(self):
        # r17：README 与 index 各自使用中性表述，不要求同一句；不保留历史报告。
        index = read("lib/index.js")
        for token in ("r17 候选", "未在本机执行",
                      "真机验收尚未执行", "未验收"):
            self.assertIn(token, index)
        for stale in ("外部复核", "45/45", "尚未完成 openharmony/arm64/jitless 真机 D 级验收"):
            self.assertNotIn(stale, index)
        readme = read("README.md")
        for token in ("1.2.0", "r17", "不是 stable 版本", "跨版本",
                      "crossVersionConfirm", "CROSS_VERSION_CONFIRM_REQUIRED",
                      "BACKUP_VERSION_UNKNOWN", "BACKUP_FORMAT_INCOMPATIBLE",
                      "baseline.enabled", "triggerSource",
                      "真机验收尚未执行", "兼容性验收"):
            self.assertIn(token, readme, token)
        for stale in ("外部复核", "45/45", "尚未完成严格真机", "本轮不提供安装指引",
                      "手机和平板尚未验收", "未执行真实恢复"):
            self.assertNotIn(stale, readme)
        self.assertFalse(os.path.exists(os.path.join(ROOT, "docs/history")))
        self.assertTrue(os.path.exists(os.path.join(ROOT, "docs/DESIGN.md")))
        self.assertTrue(os.path.exists(os.path.join(ROOT, "docs/MIGRATION.md")))

    def test_previous_hardening_retained(self):
        self.assertIn("isAbsolute", re.search(r'import \{([^}]*)\} from "node:path";', read("lib/util.js")).group(1))
        self.assertIn("function cleanupPreviews(runtime)", read("lib/backup-service.js"))
        self.assertIn("manifestStructuralFact", read("lib/coexistence.js"))
        self.assertIn("export function materializeLoaderEntries", read("lib/coexistence.js"))
        self.assertIn("Array.isArray(raw)", read("lib/coexistence.js"))
        self.assertIn("util.resolveBackupFileInput", read("lib/restore.js"))
        self.assertIn("util.isAllowedDownloadTarget(paths", read("lib/restore.js"))
        self.assertIn("verifyWrittenContent", read("lib/rescue.js"))
        restore = read("lib/restore.js")
        version_text = restore + read("lib/backup-service.js")
        self.assertIn("BACKUP_VERSION_UNKNOWN", restore)
        self.assertIn("BACKUP_FORMAT_INCOMPATIBLE", restore)
        self.assertIn("CROSS_VERSION_CONFIRM_REQUIRED", restore)
        self.assertFalse(bypass_field_used(version_text, "allowVersionMismatch"))
        self.assertFalse(bypass_field_used(version_text, "requiresVersionConfirm"))


if __name__ == "__main__":
    unittest.main(verbosity=2)
