#!/usr/bin/env python3
# B 级：第五轮修正回归（源码不变量 + 文档/证据结构检查；不执行 JS/Chromium）。
import os
import re
import unittest

from source_probe import bypass_field_used

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(os.path.dirname(HERE))


def read(rel):
    with open(os.path.join(ROOT, rel), encoding="utf-8", errors="replace") as fh:
        return fh.read()


class R5FixesTest(unittest.TestCase):
    def test_shared_page_state_and_mutual_exclusion(self):
        client = read("lib/client.js")
        required = [
            "__DSHM_PAGE_STATE__",
            "OWNED_SELECTOR",
            "pending \\(waiting for service",
            "web boot:\\s*\\d+\\s+entr(?:y|ies)\\s+did not activate",
            "__DSHM_BOOT_RESCUE_ACTIVE__",
            "function removeRescueEntry",
            "function removeLauncher",
            "function onPageStateChange",
            "rescueEntryActive()",
            "pageState() !== \"healthy\"",
        ]
        for token in required:
            self.assertIn(token, client, token)
        # 共享检测必须排除本插件自身 DOM，避免救援面板 input/textarea 被当健康 UI
        self.assertIn("element.closest && element.closest(OWNED_SELECTOR)", client)
        # 健康页/失败页互斥：launcher 与 rescue 均有状态门禁
        self.assertIn("if (pageState() !== \"healthy\" || rescueEntryActive()) return;", client)
        self.assertIn("removeRescueEntry();", client)
        self.assertIn("removeLauncher();", client)

    def test_chain_test_exists_and_declares_gaps_not_complete_claim(self):
        chain = read("test/node/incident-regression-chain.test.mjs")
        self.assertIn("CHAIN_GAPS", chain)
        self.assertIn("安装版 DSHM 应用侧 composeUserRows/ensureProfile 固定版本源码不可得", chain)
        self.assertIn("不得宣称完整链通过", chain)
        self.assertIn("composeUserRows", chain)
        self.assertIn("applyEntryPatches", chain)
        self.assertIn("parseDshClient", chain)
        self.assertIn("filterClientLoaderEntries", chain)
        # 手工 disabled:true 的旧测试必须标记为 unit-level，不能当完整链证据
        legacy = read("test/node/incident-regression.test.mjs")
        self.assertIn("UNIT-LEVEL ONLY", legacy)
        # 参考源码与 PROVENANCE 存在
        for rel in ("test/node/dshm-reference/dshm-user-rows.github-main.cjs",
                    "test/node/dshm-reference/client-modules-excerpt.mjs",
                    "test/node/dshm-reference/app-boot-prepare-profile-patches.excerpt.txt",
                    "test/node/PROVENANCE.md"):
            self.assertTrue(os.path.exists(os.path.join(ROOT, rel)), rel)

    def test_browser_test_uses_real_chromium_and_dom_counts(self):
        browser = read("test/browser/dom-mount.test.mjs")
        self.assertIn("CHROMIUM_BIN", browser)
        self.assertIn("DevTools listening on", browser)
        self.assertIn("document.querySelectorAll('#dshm-boot-rescue-overlay')", browser)
        self.assertIn("data-dshm-security-launcher", browser)
        self.assertIn("pending-only", browser)
        self.assertIn("standard-failure", browser)
        self.assertIn("healthy", browser)
        self.assertIn("service-down", browser)
        self.assertIn("loading", browser)
        self.assertIn("delayed-pending", browser)
        self.assertIn("delayed-healthy", browser)
        # service-down 必须让实际使用的 /state 失败，而不是只让 /health 失败
        self.assertIn("serviceDown", browser)
        self.assertIn('"/dshm-boot-rescue/state"', browser)
        self.assertIn("res.writeHead(500", browser)
        # getter 抛错证明不读取 __ModuleLoader__ / __DSH_BOOT__
        self.assertIn("__ModuleLoader__", browser)
        self.assertIn("__DSH_BOOT__", browser)
        self.assertIn("getterHits", browser)

    def test_current_status_text_updated(self):
        # r17：公开状态跟随 1.2.0/r17 候选，但不得写成 stable 或已真机验收。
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
        # r17 精简：历史报告和 docs/history 已移除，保留设计/迁移文档。
        self.assertFalse(os.path.exists(os.path.join(ROOT, "docs/history")))
        self.assertFalse(os.path.exists(os.path.join(ROOT, "FIX_REPORT.md")))
        self.assertFalse(os.path.exists(os.path.join(ROOT, "TEST_REPORT.md")))
        self.assertTrue(os.path.exists(os.path.join(ROOT, "docs/DESIGN.md")))
        self.assertTrue(os.path.exists(os.path.join(ROOT, "docs/MIGRATION.md")))

    def test_previous_fixes_retained(self):
        util = read("lib/util.js")
        self.assertIn("isAbsolute", re.search(r'import \{([^}]*)\} from "node:path";', util).group(1))
        self.assertIn("function cleanupPreviews(runtime)", read("lib/backup-service.js"))
        self.assertIn("export function manifestStructuralFact", read("lib/coexistence.js"))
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
