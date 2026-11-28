// 状态：外部复核已在官方 Node v24.2.0、Linux x64 执行原有 Node 测试 45/45 通过；Chromium 全量场景通过；本机无 Node/Chromium，r6 新增/修改用例未在本机执行。
// UNIT-LEVEL ONLY：手工构造 Loader entry disabled:true，只验证下游过滤语义；
// 不是完整 rows→Web boot 拼行链证据；完整链（部分，含缺口）测试见 incident-regression-chain.test.mjs。
//
// 外部诊断修正：
//   · 给真实 applyEntryPatches 传入 warn 收集函数（原函数在 skip 时调用 warn）；
//   · bundles 断言只检查真实危险操作（profile.bundles 赋值/removeBundles/writeBundles），
//     不使用会命中正常 bundle script 提示的宽泛正则。
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { applyEntryPatches } from "./dshm-reference/apply-entry-patches.mjs";
import { clientGraphEntries } from "./dshm-reference/client-graph-model.mjs";

const fixture = JSON.parse(readFileSync(new URL("../fixtures/incident-fixture.json", import.meta.url), "utf8"));
const BAD = "@deepseek-ai/dsh-client-connection";

function compose(data, patches) {
  const warnings = [];
  const rows = applyEntryPatches(data, patches, (message) => warnings.push(String(message)));
  return { rows, warnings };
}

function loaderEntry(id, inject) {
  return { options: { id, name: id, inject }, disabled: false, fiber: { state: 2 } };
}

test("incident fixture keeps both bad inject declarations and empty host inject", () => {
  assert.equal(fixture.packageName, "dshm-retro-poster");
  assert.deepEqual(fixture.packageJsonClientInject, [BAD]);
  assert.deepEqual(fixture.clientReturnInject, [BAD]);
  assert.equal(fixture.hostStaticInjectRaw, "export const inject = []");
});

test("rows disabled removes the client entry from the Web boot graph", () => {
  const { rows, warnings } = compose([], [
    { insert: [{ id: "dshm-retro-poster", name: "dshm-retro-poster" }] },
    { id: "dshm-retro-poster", disabled: true },
  ]);
  assert.deepEqual(warnings, []);
  const entry = rows.find((row) => row.id === "dshm-retro-poster");
  assert.equal(entry.disabled, true);
  const graph = clientGraphEntries([{ options: { id: "dshm-retro-poster", name: "dshm-retro-poster", inject: [BAD] }, disabled: true }]);
  assert.deepEqual(graph, []);
});

test("without rows disable the same entry enters the graph and would wait on a missing service", () => {
  const { rows } = compose([], [{ insert: [{ id: "dshm-retro-poster", name: "dshm-retro-poster" }] }]);
  assert.notEqual(rows[0].disabled, true);
  const graph = clientGraphEntries([loaderEntry("dshm-retro-poster", [BAD])]);
  assert.equal(graph.length, 1);
  assert.deepEqual(graph[0].inject, [BAD]);
});

test("unknown id and name mismatch do not disable the real entry (warn collector required)", () => {
  const { rows, warnings } = compose([], [
    { insert: [{ id: "dshm-retro-poster", name: "dshm-retro-poster" }] },
    { id: "some-other-entry", disabled: true },
    { id: "dshm-retro-poster", name: "wrong-name", disabled: true },
  ]);
  assert.notEqual(rows[0].disabled, true);
  assert.ok(warnings.length >= 2, "未知 id / name 不匹配必须被 warn 收集到");
});

test("single-layer rule: strict rows-only, no patch fallback or bundles escalation", () => {
  const rescue = readFileSync(new URL("../../lib/rescue.js", import.meta.url), "utf8");
  const client = readFileSync(new URL("../../lib/client.js", import.meta.url), "utf8");
  assert.match(rescue, /const outcome = await mutateTextFile\(target\.rowsPath/);
  assert.match(rescue, /rows-invalid-readonly/);
  assert.doesNotMatch(rescue, /target\.mode = "patch-fallback";/);
  for (const dangerous of [/removeBundles/, /profile\.bundles\s*=/, /writeBundles/, /writeProfileBundles/]) {
    assert.doesNotMatch(rescue, dangerous);
    assert.doesNotMatch(client, dangerous);
  }
});
