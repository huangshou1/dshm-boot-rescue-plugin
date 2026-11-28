#!/usr/bin/env python3
# B 级测试执行器：运行 test/python 下全部 unittest，输出真实结果并写 JSON 汇总。
import os
import sys
import json
import unittest

def _resolve_here():
    """兼容普通 Python 与 DSHM 内嵌 CPython 桥接（__file__ 可能指向 pip）。

    桥接执行时脚本路径在 sys.argv 中；两者都校验 basename，避免把
    site-packages 目录误当测试目录。
    """
    candidates = [os.path.abspath(__file__)]
    for value in sys.argv[:2]:
        try:
            candidates.append(os.path.abspath(value))
        except (TypeError, ValueError):
            continue
    for candidate in candidates:
        if os.path.basename(candidate) == "run_all.py" and os.path.isfile(candidate):
            return os.path.dirname(candidate)
    return os.path.dirname(os.path.abspath(__file__))


HERE = _resolve_here()
ROOT = os.path.dirname(os.path.dirname(HERE))
RESULT_PATH = os.path.join(HERE, "python-test-result.json")


def main():
    loader = unittest.TestLoader()
    suite = loader.discover(HERE, pattern="test_*.py", top_level_dir=HERE)
    stream = sys.stdout
    runner = unittest.TextTestRunner(stream=stream, verbosity=2)
    result = runner.run(suite)
    summary = {
        "tool": "test/python/run_all.py",
        "root": ROOT,
        "testsRun": result.testsRun,
        "failures": len(result.failures),
        "errors": len(result.errors),
        "skipped": len(result.skipped),
        "ok": result.wasSuccessful(),
        "failureDetails": [str(item[0]) for item in result.failures],
        "errorDetails": [str(item[0]) for item in result.errors],
        "skipDetails": [str(item[0]) for item in result.skipped],
        "evidenceLevel": "B (Python 辅助测试；不执行 JS，不能替代 C 级 Node 24 测试)",
    }
    with open(RESULT_PATH, "w", encoding="utf-8") as fh:
        json.dump(summary, fh, ensure_ascii=False, indent=2)
    print("")
    print("SUMMARY: run=%d failures=%d errors=%d skipped=%d ok=%s" % (
        summary["testsRun"], summary["failures"], summary["errors"], summary["skipped"], summary["ok"]))
    print("result:", RESULT_PATH)
    return 0 if result.wasSuccessful() else 1


if __name__ == "__main__":
    sys.exit(main())
