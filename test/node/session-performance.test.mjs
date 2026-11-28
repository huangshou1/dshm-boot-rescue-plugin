// P2-1 会话路径回归：两阶段读取、异步行扫描、容量先于 staging、变更 fail closed。
// 全部使用临时目录和合成会话；不读取真实 DSH_HOME。
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import * as util from "../../lib/util.js";
import * as fmt from "../../lib/format.js";
import { createBackup } from "../../lib/backup.js";

const ENV_SNAPSHOT = {};
for (const key of Object.keys(process.env)) ENV_SNAPSHOT[key] = process.env[key];
function restoreEnv() {
  for (const key of Object.keys(process.env)) {
    if (!Object.prototype.hasOwnProperty.call(ENV_SNAPSHOT, key)) delete process.env[key];
  }
  for (const key of Object.keys(ENV_SNAPSHOT)) process.env[key] = ENV_SNAPSHOT[key];
}
function writeJson(file, value) {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify(value, null, 2) + "\n", "utf8");
}
function makeCore(root) {
  const core = join(root, "core");
  writeJson(join(core, "dshm-core.json"), {
    coreVersion: "0.2.1-rc.2+dshm.73-p21-test",
    platform: "openharmony/arm64",
    profile: "ondevice",
    builtAt: "2026-10-25T00:00:00.000Z",
    nodeFloor: "22.17.0",
  });
  writeJson(join(core, "node_modules", "@deepseek-ai", "dsh", "package.json"), { name: "@deepseek-ai/dsh", version: "0.2.1-rc.2" });
  return core;
}
function makeInstance(root, name) {
  const home = join(root, name, "home");
  const download = join(root, name, "Download");
  const workspace = join(download, "com.example.p21");
  mkdirSync(home, { recursive: true });
  mkdirSync(workspace, { recursive: true });
  return { home, download, workspace };
}
function useEnv(instance, core) {
  process.env.DSH_HOME = instance.home;
  process.env.DSHM_HOME = "";
  process.env.DSHM_PUBLIC_DOWNLOAD = instance.workspace;
  process.env.DSHM_PROFILE = "ondevice";
  process.env.DSHM_CORE_DIR = core;
}
function makeRuntime(paths) {
  return {
    paths,
    versions: util.collectVersionInfo(paths),
    config: {
      minFreeBytes: 1,
      keepBaseline: 10,
      keepEmergency: 10,
      baseline: { enabled: false, delayMs: 0, minIntervalMs: 1 },
      emergency: { enabled: false, minIntervalMs: 1 },
    },
    logger: { info() {}, warn() {}, error() {} },
    state: { version: 1, lastBaseline: null, lastManual: null, lastEmergency: null, lastRestore: null, verified: {} },
    previews: {},
    job: null,
    bootId: "synthetic:p21",
  };
}
function headerLine(id, cwd) {
  return JSON.stringify({ type: "session", version: 4, id: id, createdAt: 1760000000000, cwd: cwd, isSeeded: false, delegationDepth: 0 });
}
function seedInstance(paths, instance, sessions) {
  writeJson(paths.workspaceRegistryPath, {
    unit: { name: "workspace", version: 2 },
    global: { initialized: true, workspaceIds: ["ws-1"], archivedSessionIds: [], pinnedSessionIds: [], defaultWorkspaceId: "ws-1" },
    tables: { workspaces: { "ws-1": { path: instance.workspace, title: "P21", sessionIds: sessions.map((item) => item.id), createdAt: "2026-10-25T00:00:00.000Z", updatedAt: "2026-10-25T00:00:00.000Z" } } },
  });
  for (const session of sessions) {
    const dir = join(paths.sessionsDir, fmt.projectKey(instance.workspace), fmt.encodeSegment(session.id));
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, fmt.SESSION_LOG_BASENAME), session.bytes);
  }
}

test("async session inspector handles JSONL normal/many/long/no-newline/invalid without retaining lines", async () => {
  const header = headerLine("s-jsonl", "/work");
  const normal = Buffer.from(header + "\n" + JSON.stringify({ type: "message", text: "a" }) + "\n");
  const normalView = await util.inspectSessionBytesAsync(normal, "none");
  assert.equal(normalView.header && normalView.header.id, "s-jsonl");
  assert.equal(normalView.eventCount, 1);
  assert.equal(normalView.complete, true);
  assert.equal(normalView.frameCount, 1);

  const manyLines = [header];
  for (let i = 0; i < 3000; i += 1) manyLines.push(JSON.stringify({ type: "event", index: i }));
  const many = await util.inspectSessionBytesAsync(Buffer.from(manyLines.join("\n") + "\n"), "none");
  assert.equal(many.eventCount, 3000);
  assert.equal(many.complete, true);

  const longLine = JSON.stringify({ type: "message", text: "x".repeat(1024 * 1024) });
  const longView = await util.inspectSessionBytesAsync(Buffer.from(header + "\n" + longLine + "\n"), "none");
  assert.equal(longView.eventCount, 1);

  const noNewline = await util.inspectSessionBytesAsync(Buffer.from(header + "\n" + JSON.stringify({ type: "event" })), "none");
  assert.equal(noNewline.eventCount, 1);
  assert.equal(noNewline.complete, true);

  const bad = await util.inspectSessionBytesAsync(Buffer.from(header + "\n" + "{bad-json}\n" + JSON.stringify({ type: "later" }) + "\n"), "none");
  assert.equal(bad.complete, false);
  assert.ok(bad.errors.some((item) => item.indexOf("bad-event-json:1") !== -1));
  assert.equal(bad.eventCount, 0);
});

test("async session inspector preserves zstd multi-frame/header/empty-frame/torn/cross-frame/checksum semantics", async () => {
  const header = headerLine("s-zstd", "/work");
  const e1 = JSON.stringify({ type: "event", n: 1 });
  const e2 = JSON.stringify({ type: "event", n: 2 });
  const frame1 = util.compressZstdFrame(Buffer.from(header + "\n" + e1 + "\n"));
  const frame2 = util.compressZstdFrame(Buffer.from(e2 + "\n"));
  const multi = await util.inspectSessionBytesAsync(Buffer.concat([frame1, frame2]), "zstd");
  assert.equal(multi.header && multi.header.id, "s-zstd");
  assert.equal(multi.frameCount, 2);
  assert.equal(multi.eventCount, 2);
  assert.equal(multi.complete, true);

  const emptyFirst = util.compressZstdFrame(Buffer.alloc(0));
  const afterEmpty = await util.inspectSessionBytesAsync(Buffer.concat([emptyFirst, frame1]), "zstd");
  assert.equal(afterEmpty.header && afterEmpty.header.id, "s-zstd");
  assert.equal(afterEmpty.frameCount, 2);
  assert.equal(afterEmpty.eventCount, 1);

  const crossFirst = util.compressZstdFrame(Buffer.from(header + "\n" + e1)); // no newline at frame end
  const cross = await util.inspectSessionBytesAsync(Buffer.concat([crossFirst, frame2]), "zstd");
  assert.equal(cross.complete, false);
  assert.ok(cross.errors.some((item) => item.indexOf("zstd-frame-boundary-unsupported:0") !== -1));

  const torn = Buffer.concat([Buffer.concat([frame1, frame2]), Buffer.from([0x28, 0xb5, 0x2f, 0xfd])]);
  const tornView = await util.inspectSessionBytesAsync(torn, "zstd");
  assert.equal(tornView.torn, true);
  assert.equal(tornView.complete, false);
  assert.equal(tornView.eventCount, 2);

  const badFrame = Buffer.from(frame1);
  badFrame[badFrame.length - 1] ^= 0xff;
  const bad = await util.inspectSessionBytesAsync(Buffer.concat([badFrame, frame2]), "zstd");
  assert.equal(bad.complete, false);
  assert.ok(bad.errors.some((item) => item.indexOf("zstd-decode-frame-0") !== -1));
});

test("capacity failure happens before any session staging write", async () => {
  const root = mkdtempSync(join(tmpdir(), "dshm-p21-cap-"));
  const core = makeCore(root);
  const instance = makeInstance(root, "source");
  useEnv(instance, core);
  const paths = util.resolveRuntimePaths(null);
  seedInstance(paths, instance, [{ id: "s-cap", bytes: Buffer.from(headerLine("s-cap", instance.workspace) + "\n" + JSON.stringify({ type: "e" }) + "\n") }]);
  const runtime = makeRuntime(paths);
  try {
    await assert.rejects(
      createBackup(runtime, "manual", { limits: { maxPayloadBytes: 1 } }),
      (error) => error && error.code === "BACKUP_TOO_LARGE"
    );
    const backups = existsSync(paths.backupDir) ? readdirSync(paths.backupDir).filter((name) => name.endsWith(".zip")) : [];
    assert.equal(backups.length, 0, "容量失败不得发布备份");
    const stageEntries = existsSync(paths.stagingRoot) ? readdirSync(paths.stagingRoot) : [];
    assert.equal(stageEntries.length, 0, "容量失败必须清理 staging");
  } finally {
    restoreEnv();
    rmSync(root, { recursive: true, force: true });
  }
});

test("session change between preflight and staging fails closed and cleans staging", async () => {
  const root = mkdtempSync(join(tmpdir(), "dshm-p21-change-"));
  const core = makeCore(root);
  const instance = makeInstance(root, "source");
  useEnv(instance, core);
  const paths = util.resolveRuntimePaths(null);
  const sessionBytes = Buffer.from(headerLine("s-change", instance.workspace) + "\n" + JSON.stringify({ type: "e", n: 1 }) + "\n");
  seedInstance(paths, instance, [{ id: "s-change", bytes: sessionBytes }]);
  const runtime = makeRuntime(paths);
  const sessionDir = join(paths.sessionsDir, fmt.projectKey(instance.workspace), fmt.encodeSegment("s-change"));
  const sessionPath = join(sessionDir, fmt.SESSION_LOG_BASENAME);
  let mutated = false;
  try {
    await assert.rejects(
      createBackup(runtime, "manual", {
        onProgress: function (phase) {
          if (!mutated && phase === "staging") {
            mutated = true;
            writeFileSync(sessionPath, Buffer.concat([sessionBytes, Buffer.from(JSON.stringify({ type: "e", n: 2 }) + "\n")]));
          }
        },
      }),
      (error) => error && error.code === "SESSION_CHANGED_DURING_BACKUP"
    );
    assert.equal(mutated, true, "测试必须实际制造两阶段之间变化");
    const backups = existsSync(paths.backupDir) ? readdirSync(paths.backupDir).filter((name) => name.endsWith(".zip")) : [];
    assert.equal(backups.length, 0, "两阶段变化不得发布混合备份");
    const stageEntries = existsSync(paths.stagingRoot) ? readdirSync(paths.stagingRoot) : [];
    assert.equal(stageEntries.length, 0, "两阶段失败必须清理 staging");
  } finally {
    restoreEnv();
    rmSync(root, { recursive: true, force: true });
  }
});

test("sessionPlan is buffer-free and backup uses async inspector + source hash contract", () => {
  const source = readFileSync(new URL("../../lib/backup.js", import.meta.url), "utf8");
  assert.equal(/bytes\s*:\s*snapshot\.bytes/.test(source), false, "sessionPlan 不得保存 snapshot.bytes");
  assert.equal(/sessionPlan\s*\[\s*[^\]]+\s*\]\s*\.bytes/.test(source), false, "容量/写入路径不得读取 sessionPlan[].bytes");
  assert.ok(source.includes("inspectSessionBytesAsync"), "备份检查必须使用异步检查器");
  assert.ok(source.includes("sourceSize") && source.includes("sourceSha"), "两阶段必须保存预检 size/sha");
  assert.ok(source.includes("SESSION_CHANGED_DURING_BACKUP"), "两阶段变化必须 fail closed");
});
