#!/usr/bin/env python3
# B 级：DSHM 真实拼装逻辑的参考模型（Python 辅助；不执行 JS，不能替代 C 级）。
#
# 模型来源（只读本机安装核心树源码）：
#   1) applyEntryPatches —— @deepseek-ai/dsh-app-boot/lib/index.js L61-110（真实函数原文）
#   2) prefilterUserRows / composeUserRows —— hostcore/app/dshm-user-rows.js L265-318、L538-653
#      （GitHub main 1cb0db6 源码代理；应用版本未知，只作模型参考）
#   3) dsh-client-modules processOne 的 disabled/fiber 过滤 —— L854-855
import re
import unittest

HERE = __import__("os").path.dirname(__import__("os").path.abspath(__file__))
ROOT = __import__("os").path.dirname(__import__("os").path.dirname(HERE))
RUNTIME = __import__("os").path.join(ROOT, "lib")
RESCUE = __import__("os").path.join(RUNTIME, "rescue.js")
CLIENT = __import__("os").path.join(RUNTIME, "client.js")


def apply_entry_patches(data, patches):
    """applyEntryPatches 的 Python 参考模型（语义对照核心原文 L61-110）。"""
    data = [dict(item) if isinstance(item, dict) else item for item in data]
    entry_map = {}

    def build_map(entries):
        for entry in entries:
            if not isinstance(entry, dict):
                continue
            if entry.get("id"):
                entry_map[entry["id"]] = entry
            if entry.get("group") and isinstance(entry.get("config"), list):
                build_map(entry["config"])

    build_map(data)
    for patch in patches:
        patch = dict(patch)
        insert = patch.pop("insert", None)
        patch.pop("id", None)
        name = patch.pop("name", None)
        if insert is not None:
            data.extend(insert)
            build_map(insert)
            continue
        target_id = patch.get("__id__")
        if target_id is None:
            continue
        target = entry_map.get(target_id)
        if target is None:
            continue
        if name and name != target.get("name"):
            continue
        for key, value in patch.items():
            if key.startswith("__"):
                continue
            target[key] = value
    return data


def patch_row(row_id, **fields):
    row = {"__id__": row_id}
    row.update(fields)
    return row


def prefilter_keeps_disabled_block(rows_text):
    """dshm-user-rows prefilterUserRows 的 disabled 行保留语义模型（L265-318）。"""
    lines = rows_text.split("\n")
    kept = []
    dropped = []
    index = 0
    while index < len(lines):
        line = lines[index]
        match = re.match(r"^-\s+id:\s*([^\s#]+)", line)
        if match is None:
            kept.append(line)
            index += 1
            continue
        block = [line]
        next_index = index + 1
        while next_index < len(lines):
            nxt = lines[next_index]
            if not nxt.strip() or re.match(r"^-\s+id:", nxt) or nxt.strip().startswith("#"):
                break
            block.append(nxt)
            next_index += 1
        disabled = any(re.match(r"^\s+disabled:\s*true\b", item) for item in block)
        if disabled:
            kept.extend(block)
        else:
            dropped.append(match.group(1))
        index = next_index
    return kept, dropped


def client_graph(loader_entries):
    """client-modules processOne 的 disabled/fiber 过滤模型（L854-855）。"""
    out = []
    for entry in loader_entries:
        options = entry.get("options") or {}
        if not options.get("name"):
            continue
        if entry.get("fiber") is None or entry.get("disabled") is True:
            continue
        out.append({"id": options.get("id") or options.get("name"), "inject": options.get("inject") or []})
    return out


class CompositionModelTest(unittest.TestCase):
    def test_bundle_insert_then_rows_disable(self):
        bundle_patches = [{"insert": [{"id": "dshm-retro-poster", "name": "dshm-retro-poster"}]}]
        rows_patch = [patch_row("dshm-retro-poster", disabled=True)]
        loader_rows = apply_entry_patches([], bundle_patches + rows_patch)
        self.assertEqual(loader_rows[0]["disabled"], True)
        entries = [{"options": {"id": "dshm-retro-poster", "name": "dshm-retro-poster",
                                "inject": ["@deepseek-ai/dsh-client-connection"]},
                    "disabled": True, "fiber": None}]
        graph = client_graph(entries)
        self.assertEqual(graph, [], "disabled 的 loader entry 不应进入 Web boot 客户端图")

    def test_without_disable_client_entry_is_present(self):
        rows = apply_entry_patches([], [{"insert": [{"id": "dshm-retro-poster", "name": "dshm-retro-poster"}]}])
        self.assertNotIn("disabled", rows[0])
        graph = client_graph([{"options": {"id": "dshm-retro-poster", "name": "dshm-retro-poster",
                                           "inject": ["@deepseek-ai/dsh-client-connection"]},
                               "disabled": False, "fiber": {"state": "pending"}}])
        self.assertEqual(graph[0]["inject"], ["@deepseek-ai/dsh-client-connection"],
                         "未禁用时该客户端条目会进入图并等待不存在的服务（事故场景）")

    def test_unknown_id_or_name_mismatch_does_not_disable(self):
        rows = apply_entry_patches([], [
            {"insert": [{"id": "dshm-retro-poster", "name": "dshm-retro-poster"}]},
            patch_row("not-the-entry", disabled=True),
            patch_row("dshm-retro-poster", name="different-name", disabled=True),
        ])
        self.assertNotIn("disabled", rows[0], "未知 id 或 name 不匹配时应跳过多余覆盖")

    def test_rows_disabled_block_is_kept_by_app_prefilter(self):
        rows_text = (
            "# [dshm-boot-rescue] disabled dshm-retro-poster\n"
            "- id: dshm-retro-poster\n"
            "  disabled: true\n"
        )
        kept, dropped = prefilter_keeps_disabled_block(rows_text)
        self.assertEqual(dropped, [])
        self.assertIn("- id: dshm-retro-poster", kept)
        self.assertIn("  disabled: true", kept)

    def test_rescue_render_uses_compatible_marker_block(self):
        with open(RESCUE, encoding="utf-8") as fh:
            source = fh.read()
        marker = re.search(r'const ROW_MARKER_PREFIX = "([^"]+)"', source).group(1)
        self.assertIn('return markerPrefix + id + "\\n- id: " + yamlQuoteId(id) + "\\n  disabled: true";', source)
        self.assertTrue(marker.startswith("# [dshm-boot-rescue]"), "标记块首行必须是独立注释行，app 预检按块解析")

    def test_no_automatic_multi_layer_escalation(self):
        with open(RESCUE, encoding="utf-8") as fh:
            source = fh.read()
        # 严格 rows-only：只写 .dshm-plugin-rows.yml；rows 不可解析时只读，
        # 不再有 patch-fallback 降级层，也没有自动升级到 bundles 的写入。
        self.assertIn('const outcome = await mutateTextFile(target.rowsPath', source)
        self.assertIn('rows-invalid-readonly', source)
        self.assertNotIn('target.mode = "patch-fallback";', source)
        self.assertNotIn("removeBundles", source)
        self.assertNotIn("dsh.profile.bundles =", source)
        with open(CLIENT, encoding="utf-8") as fh:
            client = fh.read()
        for forbidden in ("profile.bundles", "removeBundles", "writeBundles"):
            self.assertNotIn(forbidden, client, "面板不得自动/顺手操作 bundles 层")


if __name__ == "__main__":
    unittest.main(verbosity=2)
