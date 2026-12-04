#!/usr/bin/env python3
# B 级测试辅助：仓库根路径解析、源码只读访问、r17 版本旁路字段判定。
#
# 仅供 test/python/test_*.py 使用；不执行任何 JS，也不读取真实 sessions/attachments/
# profile/备份。文件名不以 test_ 开头，因此不会被 run_all.py 的 unittest discover 当成用例。
import os
import re

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(os.path.dirname(HERE))


def read(rel):
    with open(os.path.join(ROOT, rel), encoding="utf-8", errors="replace") as fh:
        return fh.read()


def runtime_files():
    lib_dir = os.path.join(ROOT, "lib")
    return ["lib/" + name for name in sorted(os.listdir(lib_dir)) if name.endswith(".js")]


def runtime_text():
    return "".join(read(rel) for rel in runtime_files())


def bypass_field_used(text, field):
    """判断源码是否把某个“版本放宽开关”当成可读字段/可提交参数使用。

    r17 允许在注释和拒绝提示里提到 allowVersionMismatch（说明它是被拒绝的旁路），
    但不得把它做成可用的请求字段或选项。这里只认真正的字段用法：
      · obj.allowVersionMismatch
      · allowVersionMismatch: ... / === / !== / == / != / =>
      · "allowVersionMismatch" / 'allowVersionMismatch'（JSON key 或字符串键）
    """
    escaped = re.escape(field)
    patterns = (
        r"\.\s*" + escaped + r"\b",
        r"\b" + escaped + r"\s*(?::|===|!==|==|!=|=>)",
        r"[\"']" + escaped + r"[\"']",
    )
    return any(re.search(pattern, text) for pattern in patterns)
