// 状态：外部复核已在官方 Node v24.2.0、Linux x64 执行原有 Node 测试 45/45 通过；Chromium 全量场景通过；本机无 Node/Chromium，r6 新增/修改用例未在本机执行。
// dshm-boot-rescue v1.1.0 — 安全不变量（结构判定，不做整段禁词搜索）。
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { name, version, apply } from "../../lib/index.js";

const root = new URL("../../", import.meta.url);
const read = (rel) => readFileSync(new URL(rel, root), "utf8");
const libFiles = readdirSync(new URL("lib/", root)).filter((item) => item.endsWith(".js"));

test("plugin identity and apply contract", () => {
  assert.equal(name, "dshm-boot-rescue");
  assert.equal(version, "1.2.0");
  assert.equal(typeof apply, "function");
});

test("package manifest has no dsh.client and zero dependencies", () => {
  const pkg = JSON.parse(read("package.json"));
  assert.deepEqual(pkg.dependencies, {});
  assert.equal(Object.prototype.hasOwnProperty.call(pkg.dsh || {}, "client"), false);
});

test("runtime files have no static inject export and no incident service name", () => {
  for (const file of libFiles) {
    const text = read("lib/" + file);
    assert.doesNotMatch(text, /^\s*export\s+const\s+inject\s*=/m, file);
    assert.doesNotMatch(text, /^\s*static\s+inject\s*=/m, file);
    assert.equal(text.includes("@deepseek-ai/dsh-client-connection"), false, file);
  }
});

test("no child process / worker / WASM / infinite timers / hardcoded device paths", () => {
  for (const file of libFiles) {
    const text = read("lib/" + file);
    for (const pattern of [/child_process/, /node:worker_threads/, /new\s+Worker\b/, /WebAssembly/,
      /(?<![.\w])spawn\s*\(/, /(?<![.\w])fork\s*\(/, /os\.homedir\s*\(/, /setInterval\s*\(/]) {
      assert.doesNotMatch(text, pattern, file + " forbidden " + String(pattern));
    }
    for (const token of ["/data/" + "storage", "/storage/" + "Users", ":" + "3080", ":" + "3120"]) {
      assert.equal(text.includes(token), false, file + " hardcoded " + token);
    }
  }
});

test("injected client is single-file and independent from normal client module chain", () => {
  const client = read("lib/client.js");
  assert.equal(client.includes("__ModuleLoader__"), false);
  assert.doesNotMatch(client, /^\s*(?:import|export)\s+/m);
  assert.equal(client.includes("require("), false);
});

test("routes: merged prefix and separate backup subtree", () => {
  const rescue = read("lib/rescue.js");
  const backup = read("lib/backup-service.js");
  assert.match(rescue, /const ROUTE_PATH = "\/dshm-boot-rescue"/);
  assert.match(backup, /subpath\.indexOf\("\/backup"\)/);
  assert.equal(rescue.includes("\"/dshm-backup\""), false);
  assert.equal(backup.includes("\"/dshm-backup\""), false);
});
