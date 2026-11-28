#!/usr/bin/env python3
# A/B 级：实际执行离线静态检查器，并复核关键安全不变量（结构判定，非全文禁词）。
import os
import sys
import json
import importlib.util
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(os.path.dirname(HERE))


def read(rel):
    with open(os.path.join(ROOT, rel), encoding="utf-8", errors="replace") as fh:
        return fh.read()


def runtime_files():
    return [os.path.join(ROOT, "lib", name) for name in sorted(os.listdir(os.path.join(ROOT, "lib")))
            if name.endswith(".js")]


class StaticCheckTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        checker_path = os.path.join(ROOT, "tools", "check_static.py")
        spec = importlib.util.spec_from_file_location("dshm_boot_rescue_static_check", checker_path)
        module = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(module)
        cls.checker = module
        cls.exit_code = module.main()

    def test_static_checker_passes(self):
        self.assertEqual(self.checker.RESULTS and self.exit_code, 0,
                         json.dumps([item for item in self.checker.RESULTS if item["status"] == "FAIL"],
                                    ensure_ascii=False))

    def test_manifest_structure_no_client_no_deps(self):
        package = json.loads(read("package.json"))
        self.assertEqual(package["name"], "dshm-boot-rescue")
        self.assertEqual(package["version"], "1.1.0")
        self.assertEqual(package["dependencies"], {})
        self.assertNotIn("client", package.get("dsh", {}))

    def test_runtime_has_no_static_inject_export(self):
        for path in runtime_files():
            text = open(path, encoding="utf-8", errors="replace").read()
            self.assertNotRegex(text, r"(?m)^\s*export\s+const\s+inject\s*=")
            self.assertNotRegex(text, r"(?m)^\s*static\s+inject\s*=")

    def test_injected_client_is_single_file_without_module_loader(self):
        client = read("lib/client.js")
        self.assertNotIn("__ModuleLoader__", client)
        self.assertNotRegex(client, r"(?m)^\s*(?:import|export)\s+")
        self.assertNotIn("require(", client)
        self.assertIn("__DSHM_BOOT_RESCUE__", client)      # 失败页救援幂等注入守卫
        self.assertIn("__DSHM_SECURITY_PANEL__", client)   # 正常页面板幂等守卫

    def test_no_forbidden_runtime_apis(self):
        for path in runtime_files():
            text = open(path, encoding="utf-8", errors="replace").read()
            for pattern in (r"child_process", r"node:worker_threads", r"\bnew\s+Worker\b",
                            r"\bWebAssembly\b", r"(?<![.\w])spawn\s*\(", r"(?<![.\w])fork\s*\(",
                            r"os\.homedir\s*\(", r"setInterval\s*\("):
                self.assertIsNone(__import__("re").search(pattern, text),
                                  os.path.basename(path) + " 命中禁用模式 " + pattern)

    def test_no_hardcoded_device_paths_or_ports(self):
        for path in runtime_files():
            text = open(path, encoding="utf-8", errors="replace").read()
            for token in ("/data/" + "storage", "/storage/" + "Users", ":" + "3080", ":" + "3120"):
                self.assertNotIn(token, text, os.path.basename(path))

    def test_routes_and_coexistence_contract(self):
        rescue = read("lib/rescue.js")
        backup = read("lib/backup-service.js")
        self.assertIn('const ROUTE_PATH = "/dshm-boot-rescue"', rescue)
        for route in ('"/health"', '"/preview"', '"/state"', '"/disable"', '"/restore"'):
            self.assertIn(route, rescue)
        for route in ('"/api/backup"', '"/api/emergency"', '"/api/inspect"', '"/api/restore"', '"/api/verify"'):
            self.assertIn(route, backup)
        self.assertIn('subpath.indexOf("/backup")', backup)
        self.assertNotIn('"/dshm-backup"', rescue + backup)

    def test_no_auto_uninstall_or_data_deletion(self):
        for path in runtime_files():
            text = open(path, encoding="utf-8", errors="replace").read()
            for pattern in (r"uninstall", r"rmSync\s*\([^)]*node_modules", r"rmSync\s*\([^)]*sessions",
                            r"rmSync\s*\([^)]*workspaces"):
                self.assertIsNone(__import__("re").search(pattern, text), os.path.basename(path))


if __name__ == "__main__":
    unittest.main(verbosity=2)
