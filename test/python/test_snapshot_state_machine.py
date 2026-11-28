#!/usr/bin/env python3
# B 级：救援快照/原子写/回滚/状态分离的模型与源码约定测试（不执行 JS）。
import os
import re
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(os.path.dirname(HERE))


def read(rel):
    with open(os.path.join(ROOT, rel), encoding="utf-8", errors="replace") as fh:
        return fh.read()


def fingerprint(stat_dict):
    return "%s:%s:%s:%s:%s" % (stat_dict["dev"], stat_dict["ino"], stat_dict["size"],
                               stat_dict["mtime_ns"], stat_dict["ctime_ns"])


def mutate_model(text, render, current_fingerprint, expected_fingerprint):
    """快照/外部修改复核的 Python 参考模型（语义对照 rescue.js L503-570）。"""
    if current_fingerprint != expected_fingerprint:
        return {"ok": False, "code": "EXTERNAL_MODIFICATION"}
    rendered = render(text)
    if rendered == text:
        return {"ok": True, "changed": False, "text": text}
    return {"ok": True, "changed": True, "text": rendered}


class SnapshotStateTest(unittest.TestCase):
    def test_external_modification_detected(self):
        result = mutate_model("a: 1\n", lambda text: text + "b: 2\n", "fp2", "fp1")
        self.assertFalse(result["ok"])
        self.assertEqual(result["code"], "EXTERNAL_MODIFICATION")

    def test_idempotent_render(self):
        render = lambda text: text
        result = mutate_model("- id: x\n", render, "fp1", "fp1")
        self.assertTrue(result["ok"])
        self.assertFalse(result["changed"])

    def test_atomic_and_snapshot_tokens_in_source(self):
        source = read("lib/rescue.js")
        for token in ("captureSnapshot", "temporary", "rename(", "BACKUP_SUFFIX",
                      "fileMutationQueues", "MAX_MUTATION_ATTEMPTS"):
            self.assertIn(token, source, token)
        self.assertIn("dev", source)
        self.assertIn("mtimeNs", source)
        self.assertIn("ctimeNs", source)

    def test_marker_removal_is_exact_three_line_block(self):
        source = read("lib/rescue.js")
        self.assertIn("function removeRescueRows", source)
        self.assertIn("index += 3;", source)
        self.assertIn("parsedId === id", source)
        self.assertIn("disabledLine", source)
        # 只删除精确块，不删除用户改过的块/其他行
        self.assertIn("forbidden", source)

    def test_status_separation_written_vs_effective(self):
        client = read("lib/client.js")
        self.assertIn("写入成功≠故障已修复", client)
        self.assertIn("冷重启", client)
        self.assertIn("RESTART_GUIDE", client)
        # 不得包含“已修复成功/修复完成”这类虚假成功文案（“写入成功≠故障已修复”是正确提示）
        for forbidden in ("已修复成功", "修复完成"):
            self.assertNotIn(forbidden, client)

    def test_no_auto_refresh_or_infinite_timer(self):
        client = read("lib/client.js")
        self.assertNotRegex(client, r"setInterval\s*\(")
        self.assertNotIn("location.reload", client)
        # 延迟页面状态由共享页面状态机观察，不再使用 bootstrap 轮询
        self.assertIn("__DSHM_PAGE_STATE__", client)
        self.assertIn("MutationObserver(scheduleEmit)", client)
        self.assertIn("JOB_POLL_MAX", client)

    def test_failure_page_detection_excludes_healthy_ui(self):
        client = read("lib/client.js")
        self.assertIn("Failed to load plugins", client)
        self.assertIn('role="tree"', client)
        self.assertIn("HEALTHY_UI_SELECTOR", client)
        self.assertIn("isFailurePage", client)


if __name__ == "__main__":
    unittest.main(verbosity=2)
