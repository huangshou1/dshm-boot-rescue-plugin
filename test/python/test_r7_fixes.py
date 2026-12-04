#!/usr/bin/env python3
# B 级：r7 正常页运行版本 + 启动器拖拽/触摸修正的源码与测试结构回归。
# 不执行 JS/Chromium；真实行为由 test/browser/dom-mount.test.mjs 覆盖。
import os
import re
import unittest

from source_probe import bypass_field_used

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(os.path.dirname(HERE))


def read(rel):
    with open(os.path.join(ROOT, rel), encoding="utf-8", errors="replace") as fh:
        return fh.read()


class R7FixesTest(unittest.TestCase):
    def test_runtime_version_uses_health_payload(self):
        client = read("lib/client.js")
        self.assertIn("RUNTIME_VERSION_ATTR", client)
        self.assertIn("normalizeRuntimeVersion", client)
        self.assertIn("payload.version", client)
        self.assertIn('"运行版本：" + (model.runtimeVersion || "未知")', client)
        self.assertIn("setRuntimeVersion(normalizeRuntimeVersion(payload))", client)
        self.assertIn("setRuntimeVersion(\"\")", client)
        # 版本显示不应写死 1.1.0；构造的 UI 版本字符串来自 model
        self.assertNotIn('"运行版本：1.1.0"', client)
        self.assertIn("runtimeVersion.setAttribute(RUNTIME_VERSION_ATTR", client)

    def test_launcher_drag_pointer_events_and_clamp(self):
        client = read("lib/client.js")
        for token in ("LAUNCHER_DRAG_THRESHOLD", "suppressClick", "activePointer",
                      "setPointerCapture", "releasePointerCapture", "pointercancel",
                      "lostpointercapture", "clampLauncherPosition", "setLauncherPosition",
                      "orientationchange", "dshm-sec-launcher-dragging"):
            self.assertIn(token, client, token)
        self.assertIn("node.addEventListener(\"pointerdown\"", client)
        self.assertIn("node.addEventListener(\"pointermove\"", client)
        self.assertIn("node.addEventListener(\"pointerup\"", client)
        self.assertIn("touch-action:none", client)
        self.assertIn("event.pointerType === \"mouse\" && event.button !== 0", client)
        self.assertIn("if (!event.isPrimary) return;", client)
        # 拖拽只挂在正常启动器：救援 overlay/救援按钮不共享该指针处理器
        self.assertEqual(client.count('node.addEventListener("pointerdown"'), 1)

    def test_no_storage_or_new_write_api(self):
        client = read("lib/client.js")
        for token in ("localStorage", "sessionStorage", "indexedDB"):
            self.assertNotIn(token, client)
        # 本轮正常页只允许既有 /health GET；不新增 Host 路由/写能力
        self.assertIn("request(\"GET\", \"/health\")", client)
        self.assertNotIn("/dshm-boot-rescue/health\", {", client)
        self.assertNotIn("__ModuleLoader__", client)
        self.assertNotIn("__DSH_BOOT__", client)

    def test_browser_test_covers_real_input_and_version_mocks(self):
        test = read("test/browser/dom-mount.test.mjs")
        for token in ("healthVersion: \"9.9.9-test\"", "healthVersion: null", "healthFail: true",
                      "Input.dispatchMouseEvent", "Input.dispatchTouchEvent", "touchCancel",
                      "Emulation.setDeviceMetricsOverride", "lostpointercapture",
                      "customHealthyPage", "Emulation.setTouchEmulationEnabled"):
            self.assertIn(token, test, token)
        self.assertIn("9.9.9-test", test)
        self.assertIn("未知", test)
        # 原十场景保留
        for scenario in ("standard-failure", "pending-only", "healthy", "service-down", "loading",
                         "delayed-pending", "delayed-healthy", "healthy-incident-text",
                         "healthy-to-failure", "failure-to-healthy"):
            self.assertIn('"' + scenario + '"', test, scenario)

    def test_previous_safety_fixes_retained(self):
        self.assertIn("isAbsolute", re.search(r'import \{([^}]*)\} from "node:path";', read("lib/util.js")).group(1))
        self.assertIn("function cleanupPreviews(runtime)", read("lib/backup-service.js"))
        self.assertIn("manifestStructuralFact", read("lib/coexistence.js"))
        self.assertIn("export function materializeLoaderEntries", read("lib/coexistence.js"))
        self.assertIn("Array.isArray(raw)", read("lib/coexistence.js"))
        self.assertIn("util.resolveBackupFileInput", read("lib/restore.js"))
        self.assertIn("verifyWrittenContent", read("lib/rescue.js"))
        version_text = read("lib/restore.js") + read("lib/backup-service.js")
        self.assertFalse(bypass_field_used(version_text, "allowVersionMismatch"))
        self.assertFalse(bypass_field_used(version_text, "requiresVersionConfirm"))
        self.assertIn("CROSS_VERSION_CONFIRM_REQUIRED", read("lib/restore.js"))


if __name__ == "__main__":
    unittest.main(verbosity=2)
