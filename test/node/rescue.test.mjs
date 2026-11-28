// 状态：外部复核已在官方 Node v24.2.0、Linux x64 执行原有 Node 测试 45/45 通过；Chromium 全量场景通过；本机无 Node/Chromium，r6 新增/修改用例未在本机执行。
// dshm-boot-rescue v1.1.0-r2 — 救援解析/单层写入/快照/幂等/精确回滚/写后复核（Node 24）。
//
// 外部诊断修正：removeRescueRows 实际返回 { text, result: { restored } }，测试按真实结构断言。
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, readFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  parseUserRows,
  renderDisableRows,
  removeRescueRows,
  mutateTextFile,
  verifyWrittenContent,
  DISABLE_MARKER,
} from "../../lib/rescue.js";

function tempFile(content) {
  const dir = mkdtempSync(join(tmpdir(), "dshm-boot-rescue-r2-"));
  const file = join(dir, ".dshm-plugin-rows.yml");
  writeFileSync(file, content, "utf8");
  return file;
}

test("parseUserRows accepts disabled rows and comments", () => {
  const parsed = parseUserRows("# c\n- id: a\n  disabled: true\n- id: b\n");
  assert.equal(parsed.ok, true);
  assert.deepEqual(parsed.rows.map((row) => [row.id, row.disabled]), [["a", true], ["b", false]]);
});

test("renderDisableRows writes marker + exact 3-line block and is idempotent", () => {
  const first = renderDisableRows("", ["dshm-retro-poster"]);
  assert.deepEqual(first.result.added, ["dshm-retro-poster"]);
  assert.match(first.text, /# \[dshm-boot-rescue\] disabled dshm-retro-poster/);
  assert.match(first.text, /- id: dshm-retro-poster\n  disabled: true/);
  const second = renderDisableRows(first.text, ["dshm-retro-poster"]);
  assert.deepEqual(second.result.added, []);
  assert.deepEqual(second.result.already, ["dshm-retro-poster"]);
  assert.equal(second.text, first.text);
});

test("removeRescueRows returns { text, result:{restored} } and removes only the exact block", () => {
  const text = "# [dshm-boot-rescue] disabled a\n- id: a\n  disabled: true\n- id: b\n  disabled: true\n";
  const outcome = removeRescueRows(text, ["a"], { markerPrefix: DISABLE_MARKER });
  assert.deepEqual(outcome.result.restored, ["a"]);
  assert.doesNotMatch(outcome.text, /- id: a/);
  assert.match(outcome.text, /- id: b/);
});

test("mutateTextFile snapshot + atomic write + write-after verification", async () => {
  const file = tempFile("- id: a\n");
  const outcome = await mutateTextFile(file, (text) => {
    const rendered = renderDisableRows(text, ["b"]);
    return { text: rendered.text, result: rendered.result };
  });
  assert.deepEqual(outcome.added, ["b"]);
  const after = readFileSync(file, "utf8");
  assert.match(after, /- id: b\n  disabled: true/);
  assert.equal(existsSync(file + ".dshm-boot-rescue.bak"), true);
  const verified = await verifyWrittenContent(file, after);
  assert.equal(verified.ok, true);
  const mismatch = await verifyWrittenContent(file, "definitely different");
  assert.equal(mismatch.ok, false);
});

test("mutateTextFile rejects external modification before writing", async () => {
  const file = tempFile("- id: a\n");
  await assert.rejects(() => mutateTextFile(file, (text) => {
    writeFileSync(file, "- id: a\n# external\n", "utf8");
    return { text: text + "- id: c\n  disabled: true\n", result: { added: ["c"], already: [] } };
  }));
});

test("rollback (removeRescueRows) can restore a written disable block", () => {
  const written = renderDisableRows("", ["safe-plugin"]);
  const rolled = removeRescueRows(written.text, ["safe-plugin"], { markerPrefix: DISABLE_MARKER });
  assert.deepEqual(rolled.result.restored, ["safe-plugin"]);
  assert.doesNotMatch(rolled.text, /- id: safe-plugin/);
});
