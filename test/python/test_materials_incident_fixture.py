#!/usr/bin/env python3
# B 级：事故夹具与上传 ZIP 回归（只读；不安装/不运行故障插件）。
import os
import json
import hashlib
import zipfile
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(os.path.dirname(HERE))
RUNTIME_FILES = sorted(
    os.path.join(ROOT, "lib", name)
    for name in os.listdir(os.path.join(ROOT, "lib"))
    if name.endswith(".js")
)
ZIP_PATH = os.environ.get("DSHM_RETRO_POSTER_ZIP", "")
EXPECTED_SHA = "99b400fc8b76734715fa40a0aa917304f5742abc1ceb5d30a95037300601cedb"
BAD_SERVICE = "@deepseek-ai/dsh-client-connection"


class IncidentFixtureTest(unittest.TestCase):
    def test_fixture_keeps_bad_inject_declarations(self):
        with open(os.path.join(ROOT, "test", "fixtures", "incident-fixture.json"), encoding="utf-8") as fh:
            fixture = json.load(fh)
        self.assertEqual(fixture["packageName"], "dshm-retro-poster")
        self.assertEqual(fixture["packageVersion"], "0.1.2")
        # 两处故障声明必须被夹具保留（回归测试不能把事故证据删掉）
        self.assertEqual(fixture["packageJsonClientInject"], [BAD_SERVICE])
        self.assertEqual(fixture["clientReturnInject"], [BAD_SERVICE])
        # Host 半区是空静态 inject，不是本次客户端 pending 根因
        self.assertEqual(fixture["hostStaticInjectRaw"], "export const inject = []")
        self.assertEqual(fixture["fileCount"], 24)

    def test_runtime_sources_do_not_contain_bad_service(self):
        hits = []
        for path in RUNTIME_FILES:
            with open(path, encoding="utf-8", errors="replace") as fh:
                if BAD_SERVICE in fh.read():
                    hits.append(os.path.basename(path))
        self.assertEqual(hits, [], "事故服务名不得出现在运行期源码中（只允许测试/文档/夹具）")

    @unittest.skipUnless(os.path.exists(ZIP_PATH), "上传 ZIP 不在本机默认路径（该项标注为未核实）")
    def test_uploaded_zip_is_same_incident_copy(self):
        with open(ZIP_PATH, "rb") as fh:
            digest = hashlib.sha256(fh.read()).hexdigest()
        self.assertEqual(digest, EXPECTED_SHA)
        with zipfile.ZipFile(ZIP_PATH) as zf:
            self.assertIsNone(zf.testzip())
            files = [info for info in zf.infolist() if not info.is_dir()]
            self.assertEqual(len(files), 24)
            package = json.loads(zf.read("package.json").decode("utf-8"))
            self.assertEqual(package["dsh"]["client"]["inject"], [BAD_SERVICE])
            client = zf.read("lib/client.js").decode("utf-8")
            self.assertIn("inject: ['" + BAD_SERVICE + "']", client)
            host = zf.read("lib/index.js").decode("utf-8")
            self.assertIn("export const inject = []", host)


if __name__ == "__main__":
    unittest.main(verbosity=2)
