#!/usr/bin/env python3
# B 级：下一候选的安全中心交互结构检查（不执行 JS/Chromium）。
import os
import re
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(os.path.dirname(HERE))


def read(rel):
    with open(os.path.join(ROOT, rel), encoding="utf-8", errors="replace") as fh:
        return fh.read()


class NextUiContractTest(unittest.TestCase):
    def test_failed_page_emergency_area_and_no_auto_submit(self):
        client = read("lib/client.js")
        self.assertIn('data-role="emergency"', client)
        self.assertIn("建议先备份，再执行救援", client)
        self.assertIn("紧急备份包含明文聊天和工作区内容，不会标记为健康基线", client)
        self.assertIn("API_BACKUP_EMERGENCY", client)
        # 紧急提交只应在用户点击的提交函数中出现一次
        self.assertEqual(client.count("postJSON(API_BACKUP_EMERGENCY"), 1)
        self.assertIn("function emergencyState()", client)
        self.assertIn("coexist.writeAllowed !== true", client)

    def test_real_percent_and_indeterminate_task_cards(self):
        client = read("lib/client.js")
        for token in ("function renderTaskCard", "function taskPercent", "dbk-job", "dbk-bar", "dbk-bar-inner",
                      "task.state === \"running\"", "进度更新暂时失败，正在重试",
                      "进度更新超时，请刷新状态，勿重复提交"):
            self.assertIn(token, client)
        # 不伪造递增百分比：没有真实 job.percent 时走 indeterminate
        self.assertIn("dbk-indeterminate", client)
        self.assertNotIn("fakePercent", client)

    def test_status_summary_usage_notes_and_no_raw_json(self):
        client = read("lib/client.js")
        for token in ("运行摘要", "使用注意事项", "旧备份插件", "等待冷重启",
                      "救援停用或回滚后必须冷重启", "紧急备份不等于健康基线"):
            self.assertIn(token, client)
        self.assertNotIn("JSON.stringify({ rescue: data.diagnostics", client)
        self.assertNotIn("rowsPath: data.rowsPath", client)

    def test_whole_row_selection(self):
        client = read("lib/client.js")
        self.assertIn("dshm-sec-selectable", client)
        self.assertIn("itemNode.addEventListener(\"click\"", client)
        self.assertIn("event.target.tagName === \"INPUT\"", client)
        self.assertIn("itemNode.addEventListener(\"keydown\"", client)
        self.assertIn('role", "radio"', client)


    def test_normal_scope_has_no_isPreview_dependency(self):
        client = read("lib/client.js")
        normal = client[client.find("// ===== dshm-boot-rescue v1.1.0 正常页统一面板"):]
        self.assertNotIn("isPreview", normal)
        self.assertIn("dshm-sec-selectable", normal)
        self.assertIn("data-role", client)

    def test_task_card_failed_timeout_message_and_data_role(self):
        client = read("lib/client.js")
        self.assertIn('data-role="job-card"', client)
        self.assertIn('if (task.state === "failed" && !message)', client)
        self.assertIn("进度更新超时，请刷新状态，勿重复提交", client)
        # failed must show task.message, not blank
        self.assertNotIn('task.state === "failed" || task.state === "timeout" ? "" :', client)

    def test_unknown_coexistence_is_not_reported_as_present(self):
        client = read("lib/client.js")
        for token in ("registered-unmounted","仍存在并启用","仍存在但已停用","仍存在，未挂载","状态未知/只读不可用"):
            self.assertIn(token, client)
        self.assertNotIn('else if (coexist && coexist.state) oldStatus = "仍存在"', client)

    def test_package_boundary_includes_client_and_docs(self):
        package = __import__("json").loads(read("package.json"))
        self.assertIn("lib/client.js", package["files"])
        self.assertIn("docs/DESIGN.md", package["files"])
        self.assertIn("docs/MIGRATION.md", package["files"])
        self.assertIn("docs/DESIGN.md", read("README.md"))
        self.assertIn("docs/MIGRATION.md", read("README.md"))


    def test_absent_only_and_preview_restore_contract(self):
        client = read("lib/client.js")
        self.assertIn('cs === "absent"', client)
        self.assertIn('coexistState !== "absent"', client)
        self.assertIn("旧备份插件状态未知，备份写入关闭", client)
        self.assertIn("previewValid", client)
        self.assertIn("renderRestoreResult", client)
        self.assertIn("skippedSessions", client)
        self.assertIn("targetFreshReasons", client)
        self.assertIn("manifest warnings", client)
        self.assertIn("服务返回无法解析的数据", client)
        self.assertIn("model.stateError = """, client)
        self.assertIn("备份中…", client)
        self.assertIn("紧急备份中…", client)
        self.assertIn("恢复中…", client)

    def test_state_limitation_internal_status_not_in_panel(self):
        index = read("lib/index.js")
        match = re.search(r"state\.limitations\s*=\s*\[(.*?)\];", index, re.S)
        self.assertIsNotNone(match)
        limitations = match.group(1)
        self.assertNotIn("离线 Node 24/Chromium 和当前真机部分验收已完成", limitations)
        self.assertNotIn("45/45", limitations)


if __name__ == "__main__":
    unittest.main(verbosity=2)
