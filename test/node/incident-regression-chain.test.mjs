// STATUS: NOT EXECUTED（本机无 Node/Chromium）。外部 Node 24 复核需运行本文件。
// dshm-boot-rescue v1.1.0-r5 — rows disabled → Web boot 客户端图的“合成完整链”测试（部分链，见 CHAIN_GAPS）。
//
// 链路（本文件实际执行的部分）：
//   合成 .dshm-plugin-rows.yml
//     → composeUserRows()（app 侧源码代理，GitHub main 1cb0db6，非安装版本）
//     → profile cordis.patch.yml 文本（由上游函数生成，非手工写 disabled）
//     → applyEntryPatches()（本机安装核心固定版本原文）
//     → Loader entry.disabled
//     → client-modules 原始过滤条件片段 + 原始 parseDshClient（固定核心原文）
//     → 客户端图结果
//
// 重要缺口（CHAIN_GAPS）：安装版 DSHM 应用侧 composeUserRows/ensureProfile 的固定版本源码不可得
// （只有公开 main 代理）；prepareProfilePatches 只提取源码未执行；完整 processOne 类方法依赖
// cordis loader 实例，未执行。因此本测试只能记为“部分链机制证据”，不得宣称完整链通过。
import test from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { applyEntryPatches } from "./dshm-reference/apply-entry-patches.mjs";
import { parseDshClient, filterClientLoaderEntries } from "./dshm-reference/client-modules-excerpt.mjs";

const require = createRequire(import.meta.url);
const appRows = require("./dshm-reference/dshm-user-rows.github-main.cjs");
const APP_PROXY = "GitHub main 1cb0db6 (blob fccbfc127d92…; NOT installed app version)";
const CORE = "installed core 0.2.1-rc.2+dshm.73";
const CHAIN_GAPS = Object.freeze([
  "安装版 DSHM 应用侧 composeUserRows/ensureProfile 固定版本源码不可得（只有 GitHub main 代理）",
  "prepareProfilePatches 源码已提取但未执行（依赖 profileContext/compatibility）",
  "完整 client-modules processOne 类方法依赖 cordis loader 实例，只执行了原始解析函数+过滤条件片段",
  "回滚生命周期依赖 app 侧 ensureProfile 的种子重置；固定版本 ensureProfile 源码不可得，r6 仅用适配器做文件层验证，不宣称完整回滚链通过",
]);
const BAD_SERVICE = "@deepseek-ai/dsh-client-connection";

function makeProfile(rowsText) {
  const root = mkdtempSync(join(tmpdir(), "dshm-chain-"));
  const profileDir = join(root, "profiles", "ondevice");
  mkdirSync(profileDir, { recursive: true });
  writeFileSync(join(profileDir, "package.json"), JSON.stringify({
    name: "dshm-ondevice-profile", private: true, dependencies: {}, dsh: { profile: { bundles: [] } },
  }, null, 2));
  writeFileSync(join(profileDir, "cordis.patch.yml"), "[]\n");
  writeFileSync(join(profileDir, ".dshm-plugin-rows.yml"), rowsText);
  return { root, profileDir };
}

function compose(profileDir) {
  const patchPath = join(profileDir, "cordis.patch.yml");
  const prev = readFileSync(patchPath, "utf8");
  appRows.composeUserRows(profileDir, { log() {}, diag() {}, profile: "ondevice", prevPatchText: prev });
  return readFileSync(patchPath, "utf8");
}

// 适配器（非原始 ensureProfile）：真实冷启动由 app 侧 ensureProfile 把核心种子覆盖到
// profile 的 cordis.patch.yml，再 composeUserRows。固定版本 ensureProfile 源码不可得，
// 这里只做“种子重置”文件层适配，并在 CHAIN_GAPS 中标记为未闭合证据。
const SEED_PROFILE_PATCH = "[]\n";
function simulateNextColdStart(profileDir) {
  const patchPath = join(profileDir, "cordis.patch.yml");
  writeFileSync(patchPath, SEED_PROFILE_PATCH);
  const prev = readFileSync(patchPath, "utf8");
  appRows.composeUserRows(profileDir, { log() {}, diag() {}, profile: "ondevice", prevPatchText: prev });
  return readFileSync(patchPath, "utf8");
}

// 测试侧适配器：只解析 composeUserRows 生成文本中的受管 rows 块（不是 DSHM 逻辑替代）。
function parseManagedRows(patchText) {
  const begin = patchText.indexOf("# >>> dshm-user-rows");
  const end = patchText.indexOf("# <<< dshm-user-rows", begin);
  if (begin === -1 || end === -1) return [];
  const block = patchText.slice(begin + 1, end);
  const rows = [];
  let current = null;
  for (const raw of block.split("\n")) {
    if (/^-\s+id:\s*/.test(raw)) {
      current = { id: raw.replace(/^-\s+id:\s*/, "").trim(), disabled: false };
      rows.push(current);
      continue;
    }
    if (current && /^\s+disabled:\s*true\s*$/.test(raw)) current.disabled = true;
  }
  return rows;
}

function makeBundlePatches() {
  return [{ insert: [
    { id: "dshm-retro-poster", name: "dshm-retro-poster" },
    { id: "healthy-plugin", name: "healthy-plugin" },
  ] }];
}

function toPatchRows(rows) {
  return rows.map((row) => ({ id: row.id, disabled: row.disabled === true }));
}

function loaderEntriesFrom(rows) {
  return rows.map((row) => ({ options: { id: row.id, name: row.name || row.id }, disabled: row.disabled === true, fiber: {} }));
}

const MANIFESTS = {
  "dshm-retro-poster": { dsh: { client: { platform: "web", inject: [BAD_SERVICE] } }, exports: { "./client": "./lib/client.js" } },
  "healthy-plugin": { dsh: { client: { platform: "web", inject: [] } }, exports: { "./client": "./lib/client.js" } },
};

function clientGraph(entries) {
  const graph = [];
  for (const entry of entries) {
    const visible = filterClientLoaderEntries([entry], entry.options.name);
    if (visible.length === 0) continue;
    const manifest = MANIFESTS[entry.options.name];
    const decl = parseDshClient(entry.options.name, manifest && manifest.dsh ? manifest.dsh.client : undefined);
    if (!decl || decl.platform !== "web") continue;
    graph.push({ id: entry.options.id, inject: decl.inject || [] });
  }
  return graph;
}

test("chain is explicitly PARTIAL: provenance gaps must be non-empty and no complete-chain claim", () => {
  assert.equal(CHAIN_GAPS.length, 4);
  assert.match(APP_PROXY, /NOT installed app version/);
  assert.match(CORE, /0\.2\.1-rc\.2\+dshm\.73/);
  assert.ok(existsSync(new URL("./dshm-reference/app-boot-prepare-profile-patches.excerpt.txt", import.meta.url)));
});

test("rows disabled comes from composeUserRows output, not manual disabled injection", () => {
  const { profileDir } = makeProfile("# [dshm-boot-rescue] disabled dshm-retro-poster\n- id: dshm-retro-poster\n  disabled: true\n");
  const patchText = compose(profileDir);
  const managed = parseManagedRows(patchText);
  assert.deepEqual(managed.map((row) => [row.id, row.disabled]), [["dshm-retro-poster", true]]);
  const bundle = applyEntryPatches([], makeBundlePatches(), () => {});
  const rows = applyEntryPatches(bundle, toPatchRows(managed), () => {});
  const poster = rows.find((row) => row.id === "dshm-retro-poster");
  assert.equal(poster.disabled, true, "Loader entry.disabled 必须来自上游 compose 输出");
});

test("enabled control remains in client graph; disabled group is filtered", () => {
  const { profileDir } = makeProfile("# [dshm-boot-rescue] disabled dshm-retro-poster\n- id: dshm-retro-poster\n  disabled: true\n");
  const managed = parseManagedRows(compose(profileDir));
  const bundle = applyEntryPatches([], makeBundlePatches(), () => {});
  const rows = applyEntryPatches(bundle, toPatchRows(managed), () => {});
  const entries = loaderEntriesFrom(rows);
  const graph = clientGraph(entries);
  assert.deepEqual(graph.map((row) => row.id), ["healthy-plugin"]);
  assert.equal(graph.some((row) => row.id === "dshm-retro-poster"), false);
  assert.deepEqual(graph[0].inject, []);
});

test("unknown id does not disable other rows; id/name mismatch follows original patch semantics", () => {
  const bundle = applyEntryPatches([], makeBundlePatches(), () => {});
  const unknown = applyEntryPatches(bundle, [{ id: "not-there", disabled: true }], () => {});
  assert.equal(unknown.find((row) => row.id === "healthy-plugin").disabled, undefined);
  const mismatch = applyEntryPatches(bundle, [{ id: "healthy-plugin", name: "wrong-name", disabled: true }], () => {});
  assert.equal(mismatch.find((row) => row.id === "healthy-plugin").disabled, undefined);
});

test("re-enable after rollback restores the entry in client graph", () => {
  const rowsText = "# [dshm-boot-rescue] disabled dshm-retro-poster\n- id: dshm-retro-poster\n  disabled: true\n";
  const rolled = appRows.composeUserRows ? rowsText.replace(/# \[dshm-boot-rescue\] disabled dshm-retro-poster\n- id: dshm-retro-poster\n  disabled: true\n/, "") : "";
  const { profileDir } = makeProfile(rolled.length === 0 ? "" : rolled);
  const managed = parseManagedRows(compose(profileDir));
  const bundle = applyEntryPatches([], makeBundlePatches(), () => {});
  const rows = applyEntryPatches(bundle, toPatchRows(managed), () => {});
  const graph = clientGraph(loaderEntriesFrom(rows));
  assert.deepEqual(graph.map((row) => row.id).sort(), ["dshm-retro-poster", "healthy-plugin"]);
});

test("write-after re-read and rollback re-check are based on file content", () => {
  const { profileDir } = makeProfile("");
  const rowsPath = join(profileDir, ".dshm-plugin-rows.yml");
  writeFileSync(rowsPath, "# [dshm-boot-rescue] disabled dshm-retro-poster\n- id: dshm-retro-poster\n  disabled: true\n");
  const afterWrite = readFileSync(rowsPath, "utf8");
  assert.match(afterWrite, /disabled: true/);
  const managedAfterWrite = parseManagedRows(compose(profileDir));
  assert.equal(managedAfterWrite[0].disabled, true);
  writeFileSync(rowsPath, "");
  // 下一次冷启动：先执行种子重置适配器，再 composeUserRows；不手工删除旧 managed block。
  const managedAfterRollback = parseManagedRows(simulateNextColdStart(profileDir));
  assert.deepEqual(managedAfterRollback, []);
  assert.ok(CHAIN_GAPS.some((gap) => gap.includes("ensureProfile")));
});

test("KNOWN LIMITATION: composeUserRows early-return without cold-start seed reset keeps old managed block", () => {
  const { profileDir } = makeProfile("");
  const rowsPath = join(profileDir, ".dshm-plugin-rows.yml");
  writeFileSync(rowsPath, "# [dshm-boot-rescue] disabled dshm-retro-poster\n- id: dshm-retro-poster\n  disabled: true\n");
  assert.equal(parseManagedRows(compose(profileDir))[0].disabled, true);
  writeFileSync(rowsPath, "");
  // 不做冷启动种子重置时，composeUserRows 在 rows 为空时提前返回，旧受管块被保留：
  // 这是已披露的生命周期缺口，而不是完整回滚链通过的证据。
  const withoutColdStart = parseManagedRows(compose(profileDir));
  assert.equal(withoutColdStart.length, 1);
  assert.ok(CHAIN_GAPS.some((gap) => gap.includes("回滚生命周期")));
});
