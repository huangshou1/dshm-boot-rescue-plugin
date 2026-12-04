// dshm-boot-rescue v1.1.0-r8 — loader.entries() 严格有界 materializer / generator 契约回归
// 使用合成数据；不读取真实备份、设备配置或凭据。
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import vm from "node:vm";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  materializeLoaderEntries,
  findLoaderEntry,
  detectLegacyBackupCoexistence,
} from "../../lib/coexistence.js";
import { scanHostLoaderEntries } from "../../lib/backup-service.js";

function entry(id, name, extra = {}) {
  return Object.assign({ options: { id, name } }, extra);
}

function* generator(items) {
  for (const item of items) yield item;
}

function* nestedGenerator(items) {
  yield entry("outer-plugin", "outer-plugin");
  yield* generator(items);
}

function syntheticProfile({ deps = {}, installed = false } = {}) {
  const root = mkdtempSync(join(tmpdir(), "dshm-boot-rescue-loader-"));
  const home = join(root, "home");
  const profileDir = join(home, "profiles", "ondevice");
  mkdirSync(profileDir, { recursive: true });
  writeFileSync(join(profileDir, "package.json"), JSON.stringify({
    name: "dshm-ondevice-profile",
    private: true,
    dependencies: deps,
    dsh: { profile: { bundles: [] } },
  }, null, 2));
  if (installed) {
    const legacyDir = join(profileDir, "node_modules", "dshm-backup");
    mkdirSync(legacyDir, { recursive: true });
    writeFileSync(join(legacyDir, "package.json"), JSON.stringify({
      name: "dshm-backup", version: "0.1.8", dsh: { bundle: { patch: "./cordis.patch.yml" } },
    }, null, 2));
    writeFileSync(join(legacyDir, "cordis.patch.yml"), "[]\n");
  }
  return { home, profileDir };
}

function fakeCtx(loader) {
  return { get(name) { return name === "loader" ? loader : undefined; } };
}

test("materializer accepts Array and preserves legacy array behavior", () => {
  const items = [entry("a", "a"), entry("dshm-backup", "dshm-backup")];
  const materialized = materializeLoaderEntries({ entries: () => items });
  assert.equal(materialized.ok, true);
  assert.equal(materialized.entries.length, 2);
  assert.equal(materialized.entries[1].options.id, "dshm-backup");
  assert.deepEqual(findLoaderEntry({ entries: () => items }), { known: true, entry: items[1], error: "" });
  assert.deepEqual(findLoaderEntry({ entries: () => [] }), { known: true, entry: null, error: "" });
});

test("materializer accepts core96-style generator and nested subtree generators", () => {
  const materialized = materializeLoaderEntries({ entries: () => generator([entry("a", "a")]) });
  assert.equal(materialized.ok, true);
  assert.equal(materialized.entries.length, 1);
  const nested = materializeLoaderEntries({
    entries: () => nestedGenerator([entry("dshm-backup", "dshm-backup")]),
  });
  assert.equal(nested.ok, true);
  assert.equal(nested.entries.some((e) => e.options.id === "dshm-backup"), true);
  assert.equal(findLoaderEntry({ entries: () => nestedGenerator([entry("x", "x")]) }).known, true);
});

test("materializer accepts empty Array/empty generator as confirmed empty", () => {
  assert.deepEqual(materializeLoaderEntries({ entries: () => [] }), { ok: true, entries: [] });
  assert.deepEqual(materializeLoaderEntries({ entries: () => generator([]) }), { ok: true, entries: [] });
});

test("findLoaderEntry matches generator legacy id and name", () => {
  const byId = findLoaderEntry({ entries: () => generator([entry("dshm-backup", "other")]) });
  assert.equal(byId.known, true);
  assert.equal(byId.entry.options.id, "dshm-backup");
  const byName = findLoaderEntry({ entries: () => generator([entry("other", "dshm-backup")]) });
  assert.equal(byName.known, true);
  assert.equal(byName.entry.options.name, "dshm-backup");
});

test("invalid return shapes remain rejected: null/scalars/plain/Map/Set/plain-iterable/async/array-like/function", () => {
  const plainIterable = {};
  plainIterable[Symbol.iterator] = function () { return [][Symbol.iterator](); };
  const asyncOnly = {};
  asyncOnly[Symbol.asyncIterator] = function () {
    return { next: function () { return Promise.resolve({ done: false, value: entry("x", "x") }); } };
  };
  const invalidShapes = [
    null, undefined, "entries", 7, true, Symbol("entries"), function entries() { return []; },
    {}, plainIterable, new Map(), new Set(), { length: 0 }, asyncOnly,
  ];
  for (const shape of invalidShapes) {
    const result = materializeLoaderEntries({ entries: () => shape });
    assert.equal(result.ok, false, "shape=" + String(shape));
  }
});

test("throwing iterator / next / return / step getters are fail closed", () => {
  const throwingIterator = {
    [Symbol.iterator]() {
      return {
        next() { throw new Error("next exploded"); },
        return() { throw new Error("return exploded"); },
      };
    },
  };
  assert.equal(materializeLoaderEntries({ entries: () => throwingIterator }).ok, false);
  const throwingStep = {
    [Symbol.iterator]() {
      return {
        next() { return { get done() { throw new Error("done getter"); } }; },
      };
    },
  };
  assert.equal(materializeLoaderEntries({ entries: () => throwingStep }).ok, false);
  const badEntryGetter = { get options() { throw new Error("options getter"); } };
  assert.equal(materializeLoaderEntries({ entries: () => [badEntryGetter] }).ok, false);
  assert.equal(materializeLoaderEntries({ entries: () => { throw new Error("entries throw"); } }).ok, false);
});

test("entry validation fails on null/Array/missing options/scalar/illegal id-name/getter throw", () => {
  const invalidEntries = [
    null, [], 7, "x", {}, { options: null }, { options: [] }, { options: "x" },
    { options: { id: 1 } }, { options: { name: 1 } }, { options: { id: "ok", name: {} } },
    { get options() { throw new Error("options getter"); } },
  ];
  for (const item of invalidEntries) {
    assert.equal(materializeLoaderEntries({ entries: () => [item] }).ok, false, "item=" + String(item));
  }
});

// 超限失败时 materializer 应调用 iterator.return()，generator 的 finally 必须执行。
test("4096 entries boundary accepted; 4097 rejected and iterator closed", () => {
  const makeItems = (count) => Array.from({ length: count }, (_, i) => entry("p" + i, "p" + i));
  const accepted = materializeLoaderEntries({ entries: () => generator(makeItems(4096)) });
  assert.equal(accepted.ok, true);
  assert.equal(accepted.entries.length, 4096);

  let closed = false;
  function* tooMany() {
    try {
      for (let i = 0; i < 4097; i += 1) yield entry("p" + i, "p" + i);
    } finally {
      closed = true;
    }
  }
  const rejected = materializeLoaderEntries({ entries: () => tooMany() });
  assert.equal(rejected.ok, false);
  assert.equal(closed, true);
  assert.equal(materializeLoaderEntries({ entries: () => makeItems(4097) }).ok, false);
});

test("generator throws at first/mid/end all fail closed", () => {
  function* throwAt(mode) {
    if (mode === "first") throw new Error("first");
    yield entry("a", "a");
    if (mode === "mid") throw new Error("mid");
    yield entry("b", "b");
    if (mode === "end") throw new Error("end");
  }
  for (const mode of ["first", "mid", "end"]) {
    const result = materializeLoaderEntries({ entries: () => throwAt(mode) });
    assert.equal(result.ok, false, mode);
  }
});

test("detectLegacyBackupCoexistence accepts empty generator only when rest facts known", () => {
  const empty = syntheticProfile();
  const result = detectLegacyBackupCoexistence({ homeDir: empty.home, profileDir: empty.profileDir }, fakeCtx({ entries: () => generator([]) }));
  assert.equal(result.state, "absent");
  assert.equal(result.writeAllowed, true);
  assert.equal(result.facts.loaderKnown, true);

  const registered = syntheticProfile({ deps: { "dshm-backup": "github:example/dshm-backup" } });
  const result2 = detectLegacyBackupCoexistence({ homeDir: registered.home, profileDir: registered.profileDir }, fakeCtx({ entries: () => generator([]) }));
  assert.equal(result2.writeAllowed, false);
  assert.equal(result2.state, "registered-unmounted");

  const installed = syntheticProfile({ deps: { "dshm-backup": "github:example/dshm-backup" }, installed: true });
  const result3 = detectLegacyBackupCoexistence({ homeDir: installed.home, profileDir: installed.profileDir }, fakeCtx({ entries: () => generator([entry("dshm-backup", "dshm-backup")]) }));
  assert.equal(result3.state, "enabled");
  assert.equal(result3.writeAllowed, false);
  assert.equal(result3.facts.loaderKnown, true);
});

test("Map/Set spoofed with Symbol.toStringTag='Generator' are rejected (brand check, not tag)", () => {
  const emptyMap = new Map();
  Object.defineProperty(emptyMap, Symbol.toStringTag, { value: "Generator" });
  const emptySet = new Set();
  Object.defineProperty(emptySet, Symbol.toStringTag, { value: "Generator" });
  const nonEmptyMap = new Map([["x", 1]]);
  Object.defineProperty(nonEmptyMap, Symbol.toStringTag, { value: "Generator" });
  const nonEmptySet = new Set(["x"]);
  Object.defineProperty(nonEmptySet, Symbol.toStringTag, { value: "Generator" });
  for (const fake of [emptyMap, emptySet, nonEmptyMap, nonEmptySet]) {
    assert.equal(materializeLoaderEntries({ entries: () => fake }).ok, false);
  }
});

test("cross-realm Map/Set spoofed with Symbol.toStringTag='Generator' are rejected", () => {
  const crossMap = vm.runInNewContext("new Map()");
  const crossSet = vm.runInNewContext("new Set()");
  Object.defineProperty(crossMap, Symbol.toStringTag, { value: "Generator" });
  Object.defineProperty(crossSet, Symbol.toStringTag, { value: "Generator" });
  assert.equal(materializeLoaderEntries({ entries: () => crossMap }).ok, false);
  assert.equal(materializeLoaderEntries({ entries: () => crossSet }).ok, false);
});

test("spoofed empty Map/Set cannot make absent/writeAllowed true", () => {
  const { home, profileDir } = syntheticProfile();
  for (const fake of [new Map(), new Set()]) {
    Object.defineProperty(fake, Symbol.toStringTag, { value: "Generator" });
    const result = detectLegacyBackupCoexistence({ homeDir: home, profileDir }, fakeCtx(() => fake));
    assert.equal(result.state, "unknown");
    assert.equal(result.writeAllowed, false);
    assert.equal(result.facts.loaderKnown, false);
  }
});

test("Host scanner separates fiber.state=3 trigger evidence from no-fiber diagnostics, without side effects", () => {
  const items = [
    entry("failed", "failed", { fiber: { state: 3 } }),
    entry("nofiber", "nofiber"),
    entry("healthy", "healthy", { fiber: { state: 2 } }),
    entry("disabled", "disabled", { disabled: true }),
    entry("grouped", "grouped", { options: { id: "grouped", name: "grouped", group: "g" }, fiber: { state: 3 } }),
  ];
  const result = scanHostLoaderEntries({ entries: () => generator(items) });
  assert.equal(result.ok, true);
  // r17：failedCount 只统计明确的 fiber.state=3（分组条目仍被跳过），no-fiber 单独计数。
  assert.equal(result.failedCount, 1);
  assert.equal(result.noFiberCount, 1);
  assert.deepEqual(result.failedEntries.map((s) => s.id), ["failed"]);
  assert.deepEqual(result.noFiberEntries.map((s) => s.id), ["nofiber"]);
  assert.deepEqual(result.suspects.map((s) => s.id), ["failed", "nofiber"]);
});

test("Host scanner: state=3 plus no-fiber keeps state=3 as the only trigger evidence", () => {
  const items = [entry("no-fiber-only", "a"), entry("explicit-failure", "b", { fiber: { state: 3 } })];
  const result = scanHostLoaderEntries({ entries: () => generator(items) });
  assert.equal(result.ok, true);
  assert.equal(result.failedCount, 1);
  assert.equal(result.noFiberCount, 1);
  assert.equal(result.failedEntries[0].id, "explicit-failure");
  assert.equal(result.failedEntries[0].state, "3");
  assert.equal(result.noFiberEntries[0].id, "no-fiber-only");
});

test("Host scanner generator/entry failures return explicit failure, never ok/suspects=[]", () => {
  const bad = scanHostLoaderEntries({ entries: () => generator([{ options: null }]) });
  assert.equal(bad.ok, false);
  assert.equal("suspects" in bad, false);
  const throwing = scanHostLoaderEntries({ entries: () => { throw new Error("scan failed"); } });
  assert.equal(throwing.ok, false);
});
