// 状态：外部复核已在官方 Node v24.2.0、Linux x64 执行原有 Node 测试 45/45 通过；Chromium 全量场景通过；本机无 Node/Chromium，r6 新增/修改用例未在本机执行。
// dshm-boot-rescue v1.1.0-r2 — attachRescue/apply 真实调用行为测试（Node 24）。
//
// 针对缺陷 6：runtime 作用域 ReferenceError；webServer 可用/暂不可用/ctx.get 抛错/有界降级。
// 全部使用临时 DSH_HOME 与假 ctx/webServer；不写真实 profile、不真正监听端口。
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const ORIGINAL_ENV = {
  DSH_HOME: process.env.DSH_HOME,
  DSHM_HOME: process.env.DSHM_HOME,
  DSHM_PROFILE: process.env.DSHM_PROFILE,
};

function setupHome() {
  const home = mkdtempSync(join(tmpdir(), "dshm-boot-rescue-home-"));
  const profileDir = join(home, "profiles", "ondevice");
  mkdirSync(profileDir, { recursive: true });
  writeFileSync(join(profileDir, "package.json"), JSON.stringify({
    name: "dshm-ondevice-profile",
    private: true,
    version: "0.0.0",
    dependencies: {},
    dsh: { profile: { bundles: [] } },
  }, null, 2));
  process.env.DSH_HOME = home;
  process.env.DSHM_HOME = "";
  process.env.DSHM_PROFILE = "ondevice";
  return { home, profileDir };
}

function restoreEnv() {
  for (const key of Object.keys(ORIGINAL_ENV)) {
    if (ORIGINAL_ENV[key] === undefined) delete process.env[key];
    else process.env[key] = ORIGINAL_ENV[key];
  }
}

function makeWebServer() {
  const routes = [];
  let tap = null;
  return {
    routes,
    register(config) {
      routes.push(config);
      return () => {};
    },
    tapIndex(fn) {
      tap = fn;
      return () => {};
    },
    get tapFn() {
      return tap;
    },
  };
}

function makeCtx(getWebServer) {
  const serviceHandlers = [];
  const effects = [];
  const ctx = {
    effect(fn) {
      const cleanup = fn();
      effects.push(cleanup);
      return cleanup;
    },
    on(name, cb) {
      if (name === "internal/service") serviceHandlers.push(cb);
      return () => {};
    },
    get(name) {
      if (name === "webServer") return getWebServer();
      if (name === "loader") return { entries() { return []; } };
      return undefined;
    },
    fireService(name, impl) {
      for (const cb of serviceHandlers) cb(name, impl);
    },
    dispose() {
      for (const cleanup of effects.reverse()) {
        if (typeof cleanup === "function") cleanup();
      }
    },
  };
  return ctx;
}

function makeReq(url, method = "GET") {
  return {
    method,
    url,
    headers: { host: "127.0.0.1:3120", "content-type": "application/json" },
    socket: { remoteAddress: "127.0.0.1" },
    on() {},
  };
}

function makeRes() {
  return {
    status: 0,
    headers: null,
    body: "",
    writableEnded: false,
    writeHead(status, headers) {
      this.status = status;
      this.headers = headers || null;
    },
    end(body) {
      if (body !== undefined) this.body += String(body);
      this.writableEnded = true;
    },
  };
}

async function callRoute(handler, url, method = "GET") {
  const req = makeReq(url, method);
  const res = makeRes();
  await handler(req, res);
  return res;
}

function wait(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

test("attachRescue direct call returns runtime without ReferenceError", async () => {
  const { home } = setupHome();
  try {
    const { attachRescue } = await import("../../lib/rescue.js");
    const webServer = makeWebServer();
    const ctx = makeCtx(() => webServer);
    const runtime = await attachRescue(ctx, { clientPath: join(home, "missing-client.js") });
    assert.ok(runtime && typeof runtime === "object");
    assert.equal(runtime.diag.route, "ok");
    assert.equal(runtime.diag.tapIndex, "ok");
    assert.equal(webServer.routes.length, 1);
    assert.equal(webServer.routes[0].kind, "prefix");
    assert.equal(webServer.routes[0].path, "/dshm-boot-rescue");
    ctx.dispose();
  } finally {
    restoreEnv();
  }
});

test("apply with webServer available connects, serves unified state, injects once", async () => {
  setupHome();
  try {
    const { apply } = await import("../../lib/index.js");
    const webServer = makeWebServer();
    const ctx = makeCtx(() => webServer);
    assert.equal(apply(ctx), undefined);
    await wait(20);
    assert.equal(webServer.routes.length, 1);
    assert.equal(typeof webServer.tapFn, "function");
    const html = "<!doctype html><html><head></head><body><div id=\"root\">ok</div></body></html>";
    const injected = webServer.tapFn(html);
    assert.match(injected, /dshm-boot-rescue\/client\.js/);
    assert.match(injected, /dshm-boot-rescue-client/);
    const second = webServer.tapFn(injected);
    assert.equal(second, injected, "tapIndex 注入必须幂等");
    const res = await callRoute(webServer.routes[0].handler, "/dshm-boot-rescue/state");
    assert.equal(res.status, 200);
    const state = JSON.parse(res.body);
    assert.equal(state.ok, true);
    assert.ok(state.backup && typeof state.backup === "object");
    assert.equal(state.coexistence.state, "absent");
    assert.equal(state.backup.writeAllowed, true);
    assert.equal(state.writable, true);
    ctx.dispose();
  } finally {
    restoreEnv();
  }
});

test("apply with webServer initially unavailable attaches via internal/service", async () => {
  setupHome();
  try {
    const { apply } = await import("../../lib/index.js");
    let webServer = null;
    const ctx = makeCtx(() => webServer);
    apply(ctx);
    await wait(10);
    assert.equal(webServer, null);
    webServer = makeWebServer();
    ctx.fireService("webServer", webServer);
    await wait(20);
    assert.equal(webServer.routes.length, 1);
    ctx.dispose();
  } finally {
    restoreEnv();
  }
});

test("apply survives ctx.get('webServer') throwing and retries without pending", async () => {
  setupHome();
  try {
    const { apply } = await import("../../lib/index.js");
    let calls = 0;
    let webServer = null;
    const ctx = makeCtx(() => {
      calls += 1;
      if (calls === 1) throw new Error("service read failed");
      return webServer;
    });
    assert.equal(apply(ctx), undefined);
    webServer = makeWebServer();
    ctx.fireService("webServer", webServer);
    await wait(30);
    assert.equal(webServer.routes.length, 1);
    ctx.dispose();
  } finally {
    restoreEnv();
  }
});

test("apply never throws or rejects when webServer never appears (bounded degrade)", async () => {
  setupHome();
  try {
    const { apply } = await import("../../lib/index.js");
    const ctx = makeCtx(() => undefined);
    assert.equal(apply(ctx), undefined);
    await wait(30);
    ctx.dispose();
  } finally {
    restoreEnv();
  }
});
