// 状态：外部复核已在官方 Node v24.2.0、Linux x64 执行原有 Node 测试 45/45 通过；Chromium 全量场景通过；本机无 Node/Chromium，r6 新增/修改用例未在本机执行。
// dshm-boot-rescue v1.1.0-r4 — 共存只读状态机（Node 24，新事实结构）。
//
// 覆盖：缺省/未知 facts、manifest 结构非法（null/数组/标量/字段结构非法）、
// installed/rows/loader 未知、明确 absent、残留目录、enabled/disabled/unmounted。
// 每个允许写入的用例都同时断言 state === "absent"。
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { classifyLegacyBackup, detectLegacyBackupCoexistence, loadPolicy, manifestStructuralFact } from "../../lib/coexistence.js";

function baseFacts(overrides) {
  const base = {
    homeKnown: true,
    profileKnown: true,
    manifest: { known: true, value: { dependencies: {}, peerDependencies: {}, dsh: { profile: { bundles: [] } } } },
    installed: { known: true, value: false },
    loader: { known: true, entry: null },
    rows: { known: true, disabled: false },
  };
  return Object.assign({}, base, overrides || {});
}

function unknownFacts(overrides) {
  const result = classifyLegacyBackup(baseFacts(overrides));
  assert.equal(result.state, "unknown", JSON.stringify(overrides));
  assert.equal(result.writeAllowed, false, JSON.stringify(overrides));
  return result;
}

test("policy table: only absent allows writes", () => {
  const policy = loadPolicy();
  assert.equal(policy.states.absent.writeAllowed, true);
  for (const state of ["enabled", "disabled", "registered-unmounted", "unknown"]) {
    assert.equal(policy.states[state].writeAllowed, false, state);
  }
});

test("missing/unknown home, profile and facts fail closed", () => {
  unknownFacts({ homeKnown: false });
  unknownFacts({ profileKnown: false });
  unknownFacts({ homeKnown: undefined });
  unknownFacts({ installed: { known: false, value: null } });
  unknownFacts({ rows: { known: false } });
  unknownFacts({ loader: { known: false, entry: null, error: "loader unavailable" } });
  unknownFacts({ manifest: { known: false, error: "read failed" } });
});

test("manifest structural invalid values are unknown (not absent)", () => {
  const invalidValues = [null, [], "scalar", 7, true,
    { dependencies: null }, { dependencies: [] }, { dependencies: "x" },
    { peerDependencies: null }, { peerDependencies: [] },
    { dsh: null }, { dsh: [] }, { dsh: "x" },
    { dsh: { profile: null } }, { dsh: { profile: [] } }, { dsh: { profile: { bundles: "x" } } },
    { dsh: { profile: { bundles: ["ok", 1] } } }];
  for (const value of invalidValues) {
    assert.equal(manifestStructuralFact(value).known, false, JSON.stringify(value));
    const result = classifyLegacyBackup(baseFacts({ manifest: { known: true, value } }));
    assert.equal(result.state, "unknown", JSON.stringify(value));
    assert.equal(result.writeAllowed, false, JSON.stringify(value));
  }
  assert.equal(manifestStructuralFact({ dependencies: {}, dsh: { profile: { bundles: [] } } }).known, true);
});

test("explicitly absent instance is the only writable case", () => {
  const result = classifyLegacyBackup(baseFacts());
  assert.equal(result.state, "absent");
  assert.equal(result.writeAllowed, true);
});

test("installed-but-unregistered residual is absent only when all facts known", () => {
  const residual = classifyLegacyBackup(baseFacts({ installed: { known: true, value: true } }));
  assert.equal(residual.state, "absent");
  assert.equal(residual.writeAllowed, true);
  const residualUnknown = classifyLegacyBackup(baseFacts({
    installed: { known: true, value: true },
    loader: { known: false, entry: null },
  }));
  assert.equal(residualUnknown.state, "unknown");
  assert.equal(residualUnknown.writeAllowed, false);
});

test("enabled / disabled / registered-unmounted never allow writes", () => {
  const registered = { dependencies: { "dshm-backup": "github:huangshou1/dshm-backup-dev#main" }, dsh: { profile: { bundles: [] } } };
  const enabled = classifyLegacyBackup(baseFacts({
    manifest: { known: true, value: registered },
    installed: { known: true, value: true },
    loader: { known: true, entry: { disabled: false } },
  }));
  assert.equal(enabled.state, "enabled");
  assert.equal(enabled.writeAllowed, false);

  const disabled = classifyLegacyBackup(baseFacts({
    manifest: { known: true, value: registered },
    installed: { known: true, value: true },
    loader: { known: true, entry: { disabled: true } },
  }));
  assert.equal(disabled.state, "disabled");
  assert.equal(disabled.writeAllowed, false);

  const disabledByRows = classifyLegacyBackup(baseFacts({
    manifest: { known: true, value: registered },
    installed: { known: true, value: true },
    loader: { known: true, entry: { disabled: false } },
    rows: { known: true, disabled: true },
  }));
  assert.equal(disabledByRows.state, "disabled");
  assert.equal(disabledByRows.writeAllowed, false);

  const unmounted = classifyLegacyBackup(baseFacts({
    manifest: { known: true, value: registered },
    installed: { known: true, value: true },
    loader: { known: true, entry: null },
  }));
  assert.equal(unmounted.state, "registered-unmounted");
  assert.equal(unmounted.writeAllowed, false);
});


// ── 真实 detectLegacyBackupCoexistence() 行为（合成 home/profile，不读真实设备） ──

function syntheticProfile() {
  const root = mkdtempSync(join(tmpdir(), "dshm-boot-rescue-coex-"));
  const home = join(root, "home");
  const profileDir = join(home, "profiles", "ondevice");
  mkdirSync(profileDir, { recursive: true });
  writeFileSync(join(profileDir, "package.json"), JSON.stringify({
    name: "dshm-ondevice-profile",
    private: true,
    dependencies: {},
    dsh: { profile: { bundles: [] } },
  }, null, 2));
  return { home, profileDir };
}

function fakeCtx(entriesImplementation) {
  return {
    get(name) {
      if (name === "loader") return { entries: entriesImplementation };
      return undefined;
    },
  };
}

test("detect: loader.entries() explicitly [] confirms absent and allows writes", () => {
  const { home, profileDir } = syntheticProfile();
  const result = detectLegacyBackupCoexistence({ homeDir: home, profileDir }, fakeCtx(() => []));
  assert.equal(result.state, "absent");
  assert.equal(result.writeAllowed, true);
  assert.equal(result.facts.loaderKnown, true);
});

test("detect: valid core96 generator entries are accepted, not automatically unknown", () => {
  const { home, profileDir } = syntheticProfile();
  function* entries() { yield { options: { id: "other-plugin", name: "other-plugin" } }; }
  const result = detectLegacyBackupCoexistence({ homeDir: home, profileDir }, fakeCtx(() => entries()));
  assert.equal(result.state, "absent");
  assert.equal(result.writeAllowed, true);
  assert.equal(result.facts.loaderKnown, true);
});

test("detect: invalid non-array/non-iterable loader.entries() shapes are unknown/writeAllowed false", () => {
  const plainIterable = {};
  plainIterable[Symbol.iterator] = function () { return [][Symbol.iterator](); };
  const invalidShapes = [{}, "entries", 7, null, undefined, new Map(), new Set(), plainIterable, { length: 0 }];
  for (const shape of invalidShapes) {
    const { home, profileDir } = syntheticProfile();
    const result = detectLegacyBackupCoexistence({ homeDir: home, profileDir }, fakeCtx(() => shape));
    assert.equal(result.state, "unknown", "shape=" + String(shape));
    assert.equal(result.writeAllowed, false, "shape=" + String(shape));
    assert.equal(result.facts.loaderKnown, false, "shape=" + String(shape));
    assert.equal(result.reason.includes("fail closed") || result.reason.includes("结构非法") || result.reason.includes("loader"), true);
  }
});

test("detect: throwing loader.entries() is unknown and fail closed", () => {
  const { home, profileDir } = syntheticProfile();
  const result = detectLegacyBackupCoexistence({ homeDir: home, profileDir }, fakeCtx(() => {
    throw new Error("loader unavailable");
  }));
  assert.equal(result.state, "unknown");
  assert.equal(result.writeAllowed, false);
  assert.equal(result.facts.loaderKnown, false);
});
