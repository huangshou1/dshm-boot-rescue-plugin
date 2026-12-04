// STATUS: NOT EXECUTED（本机无 Node/Chromium；需外部真实 Chromium 执行）。
// dshm-boot-rescue v1.1.0-r14 — 真实生产链（含 >12 秒） + jobId/timeout 负向/收养/rescue 隔离
// （CDP，零第三方依赖；鼠标/触摸输入走 Chromium Input 管线）。
//
// 运行：CHROMIUM_BIN=/path/to/chromium node --test test/browser/dom-mount.test.mjs
// 要求：真实 Chromium；用 DOM 元素计数（非整段 HTML/源码文案匹配）；service-down 让实际使用的
// /dshm-boot-rescue/state 失败；客户端加载前用抛错 getter 证明不读取 __ModuleLoader__/__DSH_BOOT__。
import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { spawn } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync, readFileSync, writeFileSync, copyFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import * as util from "../../lib/util.js";
import * as fmt from "../../lib/format.js";
import { writeZip } from "../../lib/zip.js";
import { createBackupService } from "../../lib/backup-service.js";

const CLIENT_JS = readFileSync(new URL("../../lib/client.js", import.meta.url), "utf8");
const CHROME_BIN = process.env.CHROMIUM_BIN || "";
const PROD_ENV_SNAPSHOT = {};
for (const key of Object.keys(process.env)) PROD_ENV_SNAPSHOT[key] = process.env[key];
function restoreProductionEnv() {
  for (const key of Object.keys(process.env)) {
    if (!Object.prototype.hasOwnProperty.call(PROD_ENV_SNAPSHOT, key)) delete process.env[key];
  }
  for (const key of Object.keys(PROD_ENV_SNAPSHOT)) process.env[key] = PROD_ENV_SNAPSHOT[key];
}
const SCENARIOS = [
  { name: "standard-failure", settleMs: 2600, expect: { overlay: 1, fallback: 0, launcher: 0 } },
  { name: "pending-only", settleMs: 2600, expect: { overlay: 1, fallback: 0, launcher: 0 } },
  { name: "healthy", settleMs: 2400, expect: { overlay: 0, fallback: 0, launcher: 1 } },
  { name: "loading", settleMs: 1800, expect: { overlay: 0, fallback: 0, launcher: 0 } },
  { name: "service-down", settleMs: 2600, expect: { overlay: 1, fallback: 1, launcher: 0 } },
  { name: "delayed-pending", settleMs: 3400, expect: { overlay: 1, fallback: 0, launcher: 0 } },
  { name: "delayed-healthy", settleMs: 3400, expect: { overlay: 0, fallback: 0, launcher: 1 } },
  { name: "healthy-incident-text", settleMs: 3000, expect: { overlay: 0, fallback: 0, launcher: 1 } },
  { name: "healthy-to-failure", settleMs: 3400, expect: { overlay: 1, fallback: 0, launcher: 0 } },
  { name: "failure-to-healthy", settleMs: 3400, expect: { overlay: 0, fallback: 0, launcher: 1 } },
];

function pageHtml(scenario) {
  const failure = '<div data-dsh-boot=""><div class="wordmark">HARNESS</div><div>web boot: 1 entry did not activate</div><div>synthetic-plugin: pending (waiting for service: missing)</div></div>';
  const standard = '<div data-dsh-boot=""><div class="wordmark">HARNESS</div><div>Failed to load plugins</div><div>web boot: 1 entry did not activate</div></div>';
  const healthy = '<div role="tree"><div>chat</div></div><textarea></textarea>';
  const loading = '<div data-dsh-boot-spinner=""></div><div>Loading plugins…</div>';
  let body = "";
  let delayed = "";
  if (scenario === "standard-failure" || scenario === "service-down") body = standard;
  else if (scenario === "pending-only") body = failure;
  else if (scenario === "healthy") body = healthy;
  else if (scenario === "loading") body = loading;
  else if (scenario === "healthy-incident-text") {
    body = '<div role="tree"><div>chat: Failed to load plugins；web boot: 1 entry did not activate；synthetic-plugin: import failed</div></div><textarea></textarea>';
  } else if (scenario === "delayed-pending") {
    body = loading;
    delayed = '<script>setTimeout(function(){document.getElementById("root").innerHTML=' + JSON.stringify(failure) + ';},400);</scr' + 'ipt>';
  } else if (scenario === "delayed-healthy") {
    body = loading;
    delayed = '<script>setTimeout(function(){document.getElementById("root").innerHTML=' + JSON.stringify(healthy) + ';},400);</scr' + 'ipt>';
  } else if (scenario === "healthy-to-failure") {
    body = healthy;
    delayed = '<script>setTimeout(function(){document.getElementById("root").innerHTML=' + JSON.stringify(failure) + ';},600);</scr' + 'ipt>';
  } else if (scenario === "failure-to-healthy") {
    body = failure;
    delayed = '<script>setTimeout(function(){document.getElementById("root").innerHTML=' + JSON.stringify(healthy) + ';},600);</scr' + 'ipt>';
  }
  return '<!doctype html><html><head><meta charset="utf-8"><title>dom-test</title>' +
    '<script>window.__dshmGetterHits=0;window.__dshmTestErrors=[];window.addEventListener("error",function(e){window.__dshmTestErrors.push(String((e&&e.message)||e));});' +
    'try{Object.defineProperty(window,"__ModuleLoader__",{configurable:true,get:function(){window.__dshmGetterHits+=1;throw new Error("forbidden __ModuleLoader__");}});' +
    'Object.defineProperty(window,"__DSH_BOOT__",{configurable:true,get:function(){window.__dshmGetterHits+=1;throw new Error("forbidden __DSH_BOOT__");}});}catch(e){window.__dshmTestErrors.push("defineProperty:"+e);}</script>' +
    '</head><body><div id="root">' + body + '</div>' + delayed +
    '<script src="/client.js"></scr' + 'ipt></body></html>';
}

function startFixtureServer(scenario, options = {}) {
  const requests = [];
  const healthVersion = Object.prototype.hasOwnProperty.call(options, "healthVersion") ? options.healthVersion : "1.1.0";
  const healthFail = options.healthFail === true;
  const stateVersion = typeof healthVersion === "string" ? healthVersion : "1.1.0";
  const server = createServer((req, res) => {
    requests.push({ method: req.method, url: req.url });
    const url = new URL(req.url || "/", "http://127.0.0.1");
    if (url.pathname === "/client.js") {
      res.writeHead(200, { "content-type": "application/javascript; charset=utf-8" });
      res.end(CLIENT_JS);
      return;
    }
    if (url.pathname === "/") {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(pageHtml(scenario));
      return;
    }
    const serviceDown = scenario === "service-down";
    if (url.pathname === "/dshm-boot-rescue/state" || url.pathname === "/dshm-boot-rescue/health" || url.pathname === "/dshm-boot-rescue/backup/api/state") {
      if (serviceDown || (healthFail && url.pathname === "/dshm-boot-rescue/health")) {
        res.writeHead(500, { "content-type": "application/json; charset=utf-8" });
        res.end(JSON.stringify({ ok: false, error: "synthetic service down", code: "SERVICE_DOWN" }));
        return;
      }
      if (url.pathname === "/dshm-boot-rescue/health") {
        const payload = { ok: true, mode: "rows" };
        if (healthVersion !== null && healthVersion !== undefined) payload.version = healthVersion;
        res.writeHead(200, { "content-type": "application/json; charset=utf-8" });
        res.end(JSON.stringify(payload));
        return;
      }
      if (url.pathname === "/dshm-boot-rescue/backup/api/state") {
        res.writeHead(200, { "content-type": "application/json; charset=utf-8" });
        res.end(JSON.stringify({ ok: true, writeAllowed: true, coexistence: { state: "absent", writeAllowed: true }, backups: [], job: null }));
        return;
      }
      res.writeHead(200, { "content-type": "application/json; charset=utf-8" });
      res.end(JSON.stringify({
        ok: true, version: stateVersion, generatedAt: new Date().toISOString(), mode: "rows", writable: true,
        readOnlyReason: "", warning: "", rowsPath: "/synthetic/.dshm-plugin-rows.yml", profileDir: "/synthetic/profile",
        entries: [{ id: "synthetic-plugin", name: "synthetic-plugin", packageName: "synthetic-plugin", actionable: true, risk: "high", protected: false, builtin: false }],
        rescueRows: [], counts: { entries: 1, actionable: 1, rescue: 0 }, diagnostics: {},
      }));
      return;
    }
    res.writeHead(404, { "content-type": "application/json; charset=utf-8" });
    res.end(JSON.stringify({ ok: false, error: "not found" }));
  });
  server.requests = requests;
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => resolve({ server, url: "http://127.0.0.1:" + server.address().port, requests }));
  });
}

function wait(ms) { return new Promise((resolve) => setTimeout(resolve, ms)); }

async function launchChromium() {
  if (!CHROME_BIN) return null;
  const userDataDir = mkdtempSync(join(tmpdir(), "dshm-chromium-"));
  const child = spawn(CHROME_BIN, [
    "--headless=new", "--no-sandbox", "--disable-gpu", "--disable-dev-shm-usage",
    "--remote-debugging-port=0", "--user-data-dir=" + userDataDir, "about:blank",
  ], { stdio: ["ignore", "ignore", "pipe"] });
  let stderr = "";
  child.stderr.on("data", (chunk) => { stderr += String(chunk); });
  const wsUrl = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("Chromium DevTools timeout\n" + stderr)), 20000);
    const onData = () => {
      const match = /DevTools listening on (ws:\/\/[^\s]+)/.exec(stderr);
      if (match) { clearTimeout(timer); child.stderr.removeListener("data", onData); resolve(match[1]); }
    };
    child.stderr.on("data", onData);
    child.on("exit", (code) => { clearTimeout(timer); reject(new Error("Chromium exited early: " + code + "\n" + stderr)); });
  });
  return { child, wsUrl, userDataDir, stderr: () => stderr };
}

function createCdpClient(wsUrl) {
  const ws = new WebSocket(wsUrl);
  let nextId = 1;
  const pending = new Map();
  const events = [];
  ws.addEventListener("message", (event) => {
    let msg = null;
    try { msg = JSON.parse(String(event.data)); } catch (_) { return; }
    if (msg.id !== undefined && pending.has(msg.id)) {
      const entry = pending.get(msg.id); pending.delete(msg.id);
      if (msg.error) entry.reject(new Error(JSON.stringify(msg.error))); else entry.resolve(msg.result);
      return;
    }
    events.push(msg);
  });
  const ready = new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("CDP WebSocket open timeout")), 15000);
    ws.addEventListener("open", () => { clearTimeout(timer); resolve(); });
    ws.addEventListener("error", () => { clearTimeout(timer); reject(new Error("CDP WebSocket error")); });
  });
  function send(method, params, sessionId) {
    const id = nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error("CDP request timeout: " + method));
      }, 15000);
      pending.set(id, {
        resolve: (value) => { clearTimeout(timer); resolve(value); },
        reject: (error) => { clearTimeout(timer); reject(error); },
      });
      const payload = { id, method, params: params || {} };
      if (sessionId) payload.sessionId = sessionId;
      try { ws.send(JSON.stringify(payload)); } catch (error) { clearTimeout(timer); pending.delete(id); reject(error); }
    });
  }
  return { ws, ready, send, events };
}

async function evaluate(page, expression) {
  const result = await page.send("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true }, page.sessionId);
  if (result && result.exceptionDetails) throw new Error("page evaluate exception: " + JSON.stringify(result.exceptionDetails));
  return result && result.result ? result.result.value : undefined;
}

async function openPage(browser, url) {
  const target = await browser.send("Target.createTarget", { url: "about:blank" });
  const attached = await browser.send("Target.attachToTarget", { targetId: target.targetId, flatten: true });
  const page = { send: (method, params) => browser.send(method, params, attached.sessionId), sessionId: attached.sessionId, targetId: target.targetId, browser };
  await page.send("Page.enable"); await page.send("Runtime.enable");
  await page.send("Page.navigate", { url });
  await wait(600);
  return page;
}

async function closePage(page) {
  try { await page.browser.send("Target.closeTarget", { targetId: page.targetId }); } catch (_) { /* ignore */ }
  try { await page.send("Runtime.disable"); } catch (_) { /* ignore */ }
}

async function closeFixtureServer(server) {
  try { if (typeof server.closeAllConnections === "function") server.closeAllConnections(); } catch (_) { /* ignore */ }
  try { if (typeof server.closeIdleConnections === "function") server.closeIdleConnections(); } catch (_) { /* ignore */ }
  await new Promise((resolve) => {
    const timer = setTimeout(resolve, 3000);
    try { server.close(() => { clearTimeout(timer); resolve(); }); } catch (_) { clearTimeout(timer); resolve(); }
  });
}

test("Chromium DOM mount mutual exclusion (requires CHROMIUM_BIN)", { timeout: 240000 }, async (t) => {
  const browserInfo = await launchChromium();
  if (!browserInfo) { t.skip("CHROMIUM_BIN 未设置：本机无真实 Chromium，未执行浏览器行为测试"); return; }
  const browser = createCdpClient(browserInfo.wsUrl);
  await browser.ready;
  try {
    for (const scenario of SCENARIOS) {
      const fixture = await startFixtureServer(scenario.name);
      try {
        const page = await openPage(browser, fixture.url + "/");
        await wait(scenario.settleMs);
        const counts = await evaluate(page, "JSON.stringify({overlay:document.querySelectorAll('#dshm-boot-rescue-overlay').length,launcher:document.querySelectorAll('[data-dshm-security-launcher]').length,fallback:document.querySelectorAll('.dbr-fallback').length,getterHits:window.__dshmGetterHits||0,errors:window.__dshmTestErrors||[]})");
        const parsed = JSON.parse(counts);
        assert.deepEqual({ overlay: parsed.overlay, fallback: parsed.fallback, launcher: parsed.launcher }, scenario.expect, scenario.name + " DOM counts");
        assert.equal(parsed.getterHits, 0, scenario.name + " 不得读取 __ModuleLoader__/__DSH_BOOT__");
        assert.deepEqual(parsed.errors, [], scenario.name + " 页面异常");
        await closePage(page);
      } finally {
        await closeFixtureServer(fixture.server);
      }
    }
  } finally {
    try { browser.ws.close(); } catch (_) { /* ignore */ }
    try { browserInfo.child.kill("SIGKILL"); } catch (_) { /* ignore */ }
    try { rmSync(browserInfo.userDataDir, { recursive: true, force: true }); } catch (_) { /* ignore */ }
  }
});


// ── r7: runtime version display + launcher pointer drag (real Chromium input) ──

let browserForR7 = null;

function mouseEvent(page, type, x, y, buttons, button) {
  return page.send("Input.dispatchMouseEvent", {
    type,
    x,
    y,
    button: button || (type === "mouseMoved" ? "none" : "left"),
    buttons: buttons === undefined ? 0 : buttons,
    clickCount: type === "mousePressed" ? 1 : (type === "mouseReleased" ? 1 : 0),
  });
}

async function mouseClick(page, x, y) {
  await mouseEvent(page, "mousePressed", x, y, 1, "left");
  await wait(30);
  await mouseEvent(page, "mouseReleased", x, y, 0, "left");
}

async function mouseDrag(page, from, to) {
  await mouseEvent(page, "mousePressed", from.x, from.y, 1, "left");
  for (let i = 1; i <= 6; i += 1) {
    await mouseEvent(page, "mouseMoved", from.x + ((to.x - from.x) * i) / 6, from.y + ((to.y - from.y) * i) / 6, 1, "left");
    await wait(12);
  }
  await mouseEvent(page, "mouseReleased", to.x, to.y, 0, "left");
}

async function touchEvent(page, type, x, y) {
  const points = type === "touchEnd" || type === "touchCancel" ? [] : [{ x, y, id: 1 }];
  await page.send("Input.dispatchTouchEvent", { type, touchPoints: points });
}

async function touchDrag(page, from, to) {
  await touchEvent(page, "touchStart", from.x, from.y);
  for (let i = 1; i <= 6; i += 1) {
    await touchEvent(page, "touchMove", from.x + ((to.x - from.x) * i) / 6, from.y + ((to.y - from.y) * i) / 6);
    await wait(12);
  }
  await touchEvent(page, "touchEnd", to.x, to.y);
}

async function launcherRect(page) {
  const raw = await evaluate(page, "JSON.stringify((function(){var n=document.querySelector('[data-dshm-security-launcher]');if(!n)return null;var r=n.getBoundingClientRect();return {left:r.left,top:r.top,right:r.right,bottom:r.bottom,width:r.width,height:r.height,iw:window.innerWidth,ih:window.innerHeight};})())");
  return raw ? JSON.parse(raw) : null;
}

async function panelCount(page) {
  return Number(await evaluate(page, "document.querySelectorAll('.dshm-sec-overlay').length"));
}

async function versionText(page) {
  return await evaluate(page, "(function(){var n=document.querySelector('[data-dshm-security-runtime-version]');return n?n.textContent:null;})()");
}

async function customHealthyPage(fixture) {
  const page = await openPage(browserForR7, fixture.url + "/");
  await wait(1900);
  return page;
}

test("r7 launcher runtime version + drag/touch/bounds (requires CHROMIUM_BIN)", { timeout: 300000 }, async (t) => {
  const browserInfo = await launchChromium();
  if (!browserInfo) { t.skip("CHROMIUM_BIN 未设置：本机无真实 Chromium，未执行拖拽/版本测试"); return; }
  const browser = createCdpClient(browserInfo.wsUrl);
  await browser.ready;
  browserForR7 = browser;
  try {
    // 1) runtime version is the mocked value, not hardcoded 1.1.0
    {
      const fixture = await startFixtureServer("healthy", { healthVersion: "9.9.9-test" });
      let page = null;
      try {
        page = await customHealthyPage(fixture);
        const r = await launcherRect(page);
        assert.ok(r, "launcher exists for custom version");
        await mouseClick(page, r.left + r.width / 2, r.top + r.height / 2);
        await wait(350);
        const text = await versionText(page);
        assert.ok(String(text).includes("9.9.9-test"), "panel must show mocked runtime version: " + text);
        assert.equal(await panelCount(page), 1);
        assert.deepEqual(await evaluate(page, "JSON.stringify({ls:localStorage.length,ss:sessionStorage.length,getter:window.__dshmGetterHits||0})").then(JSON.parse), { ls: 0, ss: 0, getter: 0 });
        assert.deepEqual(fixture.requests.filter((x) => !["GET", "HEAD"].includes(x.method)), []);
      } finally { if (page) await closePage(page); await closeFixtureServer(fixture.server); }
    }
    // 2) missing version field -> 未知, not 1.1.0
    {
      const fixture = await startFixtureServer("healthy", { healthVersion: null });
      let page = null;
      try {
        page = await customHealthyPage(fixture);
        const r = await launcherRect(page);
        assert.ok(r);
        await mouseClick(page, r.left + r.width / 2, r.top + r.height / 2);
        await wait(350);
        const text = await versionText(page);
        assert.ok(String(text).includes("未知"), "missing version must show 未知: " + text);
        assert.equal(String(text).includes("1.1.0"), false);
      } finally { if (page) await closePage(page); await closeFixtureServer(fixture.server); }
    }
    // 3) health failure -> no fake launcher/version
    {
      const fixture = await startFixtureServer("healthy", { healthFail: true });
      let page = null;
      try {
        page = await customHealthyPage(fixture);
        assert.equal(await evaluate(page, "document.querySelectorAll('[data-dshm-security-launcher]').length"), 0);
        assert.equal(await panelCount(page), 0);
      } finally { if (page) await closePage(page); await closeFixtureServer(fixture.server); }
    }
    // 4) mouse click opens panel
    {
      const fixture = await startFixtureServer("healthy");
      let page = null;
      try {
        page = await customHealthyPage(fixture);
        const r = await launcherRect(page);
        await mouseClick(page, r.left + r.width / 2, r.top + r.height / 2);
        await wait(350);
        assert.equal(await panelCount(page), 1);
      } finally { if (page) await closePage(page); await closeFixtureServer(fixture.server); }
    }
    // 5) sub-threshold movement still click
    {
      const fixture = await startFixtureServer("healthy");
      let page = null;
      try {
        page = await customHealthyPage(fixture);
        const r = await launcherRect(page);
        const x = r.left + r.width / 2; const y = r.top + r.height / 2;
        await mouseEvent(page, "mousePressed", x, y, 1, "left");
        await mouseEvent(page, "mouseMoved", x + 4, y + 2, 1, "left");
        await mouseEvent(page, "mouseReleased", x + 4, y + 2, 0, "left");
        await wait(350);
        assert.equal(await panelCount(page), 1);
      } finally { if (page) await closePage(page); await closeFixtureServer(fixture.server); }
    }
    // 6) mouse drag -> moved, no panel; next click opens
    {
      const fixture = await startFixtureServer("healthy");
      let page = null;
      try {
        page = await customHealthyPage(fixture);
        const before = await launcherRect(page);
        await mouseDrag(page, { x: before.left + before.width / 2, y: before.top + before.height / 2 }, { x: before.left + 120, y: before.top + 80 });
        await wait(350);
        assert.equal(await panelCount(page), 0);
        const after = await launcherRect(page);
        assert.ok(after.left !== before.left || after.top !== before.top, "launcher moved");
        assert.equal(after.right <= after.iw && after.left >= 0 && after.bottom <= after.ih && after.top >= 0, true);
        await mouseClick(page, after.left + after.width / 2, after.top + after.height / 2);
        await wait(350);
        assert.equal(await panelCount(page), 1, "next independent mouse click opens");
      } finally { if (page) await closePage(page); await closeFixtureServer(fixture.server); }
    }
    // 7a) touch tap opens panel
    {
      const fixture = await startFixtureServer("healthy");
      let page = null;
      try {
        page = await customHealthyPage(fixture);
        await page.send("Emulation.setTouchEmulationEnabled", { enabled: true, maxTouchPoints: 5 });
        await wait(100);
        const r = await launcherRect(page);
        await touchEvent(page, "touchStart", r.left + r.width / 2, r.top + r.height / 2);
        await touchEvent(page, "touchEnd", r.left + r.width / 2, r.top + r.height / 2);
        await wait(400);
        assert.equal(await panelCount(page), 1);
      } finally { if (page) await closePage(page); await closeFixtureServer(fixture.server); }
    }
    // 7b) touch drag -> moved, no panel; next tap opens
    {
      const fixture = await startFixtureServer("healthy");
      let page = null;
      try {
        page = await customHealthyPage(fixture);
        await page.send("Emulation.setTouchEmulationEnabled", { enabled: true, maxTouchPoints: 5 });
        await wait(100);
        const r = await launcherRect(page);
        await touchDrag(page, { x: r.left + r.width / 2, y: r.top + r.height / 2 }, { x: r.left + 100, y: r.top + 60 });
        await wait(350);
        assert.equal(await panelCount(page), 0);
        const after = await launcherRect(page);
        assert.equal(after.right <= after.iw && after.left >= 0 && after.bottom <= after.ih && after.top >= 0, true);
        await touchEvent(page, "touchStart", after.left + after.width / 2, after.top + after.height / 2);
        await touchEvent(page, "touchEnd", after.left + after.width / 2, after.top + after.height / 2);
        await wait(400);
        assert.equal(await panelCount(page), 1, "next touch tap opens");
      } finally { if (page) await closePage(page); await closeFixtureServer(fixture.server); }
    }
    // 8) drag beyond four viewport edges -> clamped visible
    {
      const fixture = await startFixtureServer("healthy");
      let page = null;
      try {
        page = await customHealthyPage(fixture);
        const dirs = [{ x: -500, y: 200 }, { x: 5000, y: 200 }, { x: 600, y: -500 }, { x: 600, y: 5000 }];
        for (const to of dirs) {
          const r = await launcherRect(page);
          await mouseDrag(page, { x: r.left + r.width / 2, y: r.top + r.height / 2 }, to);
          await wait(120);
          const after = await launcherRect(page);
          assert.equal(after.left >= 0 && after.top >= 0 && after.right <= after.iw && after.bottom <= after.ih, true, "clamped " + JSON.stringify({ after, to }));
        }
      } finally { if (page) await closePage(page); await closeFixtureServer(fixture.server); }
    }
    // 9) resize after drag clamps
    {
      const fixture = await startFixtureServer("healthy");
      let page = null;
      try {
        page = await customHealthyPage(fixture);
        let r = await launcherRect(page);
        await mouseDrag(page, { x: r.left + r.width / 2, y: r.top + r.height / 2 }, { x: 300, y: 300 });
        await page.send("Emulation.setDeviceMetricsOverride", { width: 360, height: 260, deviceScaleFactor: 1, mobile: false });
        await wait(250);
        const after = await launcherRect(page);
        assert.equal(after.left >= 0 && after.top >= 0 && after.right <= after.iw && after.bottom <= after.ih, true, JSON.stringify(after));
      } finally { if (page) await closePage(page); await closeFixtureServer(fixture.server); }
    }
    // 10) touch cancel during drag -> no open, next tap works
    {
      const fixture = await startFixtureServer("healthy");
      let page = null;
      try {
        page = await customHealthyPage(fixture);
        await page.send("Emulation.setTouchEmulationEnabled", { enabled: true, maxTouchPoints: 5 });
        await wait(100);
        const r = await launcherRect(page);
        await touchEvent(page, "touchStart", r.left + r.width / 2, r.top + r.height / 2);
        await touchEvent(page, "touchMove", r.left + 100, r.top + 60);
        await page.send("Input.dispatchTouchEvent", { type: "touchCancel", touchPoints: [] });
        await wait(350);
        assert.equal(await panelCount(page), 0);
        const after = await launcherRect(page);
        await touchEvent(page, "touchStart", after.left + after.width / 2, after.top + after.height / 2);
        await touchEvent(page, "touchEnd", after.left + after.width / 2, after.top + after.height / 2);
        await wait(400);
        assert.equal(await panelCount(page), 1);
      } finally { if (page) await closePage(page); await closeFixtureServer(fixture.server); }
    }
    // 11) lostpointercapture synthetic smoke: no panel/open, no duplicate launcher
    {
      const fixture = await startFixtureServer("healthy");
      let page = null;
      try {
        page = await customHealthyPage(fixture);
        await evaluate(page, "(function(){var n=document.querySelector('[data-dshm-security-launcher]');n.dispatchEvent(new PointerEvent('lostpointercapture',{pointerId:99,bubbles:false}));return true;})()");
        await wait(120);
        assert.equal(await panelCount(page), 0);
        assert.equal(await evaluate(page, "document.querySelectorAll('[data-dshm-security-launcher]').length"), 1);
      } finally { if (page) await closePage(page); await closeFixtureServer(fixture.server); }
    }
  } finally {
    browserForR7 = null;
    try { browser.ws.close(); } catch (_) { /* ignore */ }
    try { browserInfo.child.kill("SIGKILL"); } catch (_) { /* ignore */ }
    try { rmSync(browserInfo.userDataDir, { recursive: true, force: true }); } catch (_) { /* ignore */ }
  }
});


// ── v1.1.0 next candidate: emergency, task cards, summary and selection ──

function interactionPageHtml(mode) {
  const failure = '<div data-dsh-boot=""><div class="wordmark">HARNESS</div><div>Failed to load plugins</div><div>synthetic-plugin: pending (waiting for service: missing)</div></div>';
  const healthy = '<div role="tree"><div>chat</div></div><textarea></textarea>';
  const body = mode === "failure" ? failure : healthy;
  return '<!doctype html><html><head><meta charset="utf-8"><title>interaction-test</title></head><body>' +
    '<div id="root">' + body + '</div><script src="/client.js"></scr' + 'ipt></body></html>';
}

function interactionState(options = {}) {
  return {
    ok: true, version: "1.1.0", generatedAt: new Date().toISOString(), mode: "rows", writable: true,
    readOnlyReason: "", warning: "", rowsPath: "/synthetic/.dshm-plugin-rows.yml", profileDir: "/synthetic/profile",
    entries: [
      { id: "synthetic-plugin-a", name: "Synthetic A", packageName: "synthetic-a", actionable: true, risk: "high", protected: false, builtin: false },
      { id: "synthetic-plugin-b", name: "Synthetic B", packageName: "synthetic-b", actionable: true, risk: "low", protected: false, builtin: false },
    ],
    rescueRows: [], counts: { entries: 2, actionable: 2, rescue: 0 }, diagnostics: { bootstrap: "internal" },
    limitations: ["internal-only limitation must not render"],
    backup: {
      writeAllowed: options.writeAllowed === true, unavailable: options.unavailable === true,
      backupDir: "/synthetic/backups", backups: options.backups || [], job: options.stateJob || null,
      restoreWriteGate: { enabled: true, reason: "" },
      restore: { pendingRestart: options.pendingRestart === true }, coexistence: options.coexistence,
    },
    coexistence: options.coexistence,
  };
}

function startInteractionServer(options = {}) {
  const requests = [];
  let backupPolls = 0;
  let backupFailures = 0;
  let emergencyPosts = 0;
  let stateJobAfterPost = null;
  let stateJobIndex = 0;
  // 测试用统一 Host 控制面：让 /state 与 /backup/api/state 返回同一 job，避免制造矛盾状态。
  const control = { useControl: false, stateJob: null, job: null };
  const server = createServer((req, res) => {
    requests.push({ method: req.method, url: req.url });
    const url = new URL(req.url || "/", "http://127.0.0.1");
    const send = (value, status = 200) => {
      res.writeHead(status, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
      res.end(JSON.stringify(value));
    };
    if (url.pathname === "/client.js") {
      res.writeHead(200, { "content-type": "application/javascript; charset=utf-8" });
      res.end(CLIENT_JS);
      return;
    }
    if (url.pathname === "/") {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(interactionPageHtml(options.mode || "failure"));
      return;
    }
    if (url.pathname === "/dshm-boot-rescue/health") { send({ ok: true, version: "1.1.0" }); return; }
    if (url.pathname === "/dshm-boot-rescue/state") {
      let stateJobValue = stateJobAfterPost || options.stateJob || null;
      if (control.useControl) {
        stateJobValue = control.stateJob;
      } else if (!stateJobAfterPost && Array.isArray(options.stateJobSequence)) {
        stateJobValue = options.stateJobSequence[Math.min(stateJobIndex, options.stateJobSequence.length - 1)] || null;
        stateJobIndex += 1;
      }
      const effective = Object.assign({}, options, { stateJob: stateJobValue });
      send(interactionState(effective));
      return;
    }
    if (url.pathname === "/dshm-boot-rescue/backup/api/state") {
      if (options.backupStateDown === true) { send({ ok: false, error: "poll down" }, 500); return; }
      const failuresBeforeSuccess = Number.isInteger(options.backupStateFailures) ? options.backupStateFailures : 0;
      if (backupFailures < failuresBeforeSuccess) {
        backupFailures += 1;
        send({ ok: false, error: "synthetic transient poll failure" }, 500);
        return;
      }
      const sequence = Array.isArray(options.jobSequence) ? options.jobSequence : [];
      const job = control.useControl
        ? control.job
        : (sequence.length ? sequence[Math.min(backupPolls, sequence.length - 1)] : (options.job || null));
      backupPolls += 1;
      send({ ok: true, writeAllowed: options.writeAllowed === true, coexistence: options.coexistence, backups: [], job: job });
      return;
    }
    if (url.pathname === "/dshm-boot-rescue/backup/api/emergency" && req.method === "POST") {
      emergencyPosts += 1;
      if (options.emergencyReject === true) { send({ ok: true, started: false, reason: "synthetic reject" }); return; }
      send({ ok: true, started: true, jobId: "emergency-synthetic" });
      return;
    }
    if (url.pathname === "/dshm-boot-rescue/backup/api/backup" && req.method === "POST") {
      stateJobAfterPost = options.stateJobAfterPost || null;
      send({ ok: true, jobId: "backup-synthetic" });
      return;
    }
    if (url.pathname === "/dshm-boot-rescue/disable" && req.method === "POST") {
      if (options.stateJobAfterDisable) stateJobAfterPost = options.stateJobAfterDisable;
      send({ ok: true, disabled: ["synthetic-plugin-a"], mode: "rows" });
      return;
    }
    if (url.pathname === "/dshm-boot-rescue/restore" && req.method === "POST") { send({ ok: true, restored: [] }); return; }
    // verify/inspect 已改为后台任务：POST 返回 202 + jobId，结果经 /backup/api/state 轮询。
    if (url.pathname === "/dshm-boot-rescue/backup/api/verify" && req.method === "POST") {
      const respond = () => {
        if (options.verifyStateJobAfterPost) stateJobAfterPost = options.verifyStateJobAfterPost;
        send({ ok: true, jobId: options.verifyJobId || "verify-synthetic", poll: "state" }, 202);
      };
      const delay = Number.isInteger(options.verifyPostDelayMs) ? options.verifyPostDelayMs : 0;
      if (delay > 0) setTimeout(respond, delay); else respond();
      return;
    }
    if (url.pathname === "/dshm-boot-rescue/backup/api/inspect" && req.method === "POST") { send({ ok: true, jobId: "inspect-synthetic", poll: "state" }, 202); return; }
    if (url.pathname === "/dshm-boot-rescue/backup/api/restore" && req.method === "POST") { send({ ok: true, jobId: "restore-synthetic" }, 202); return; }
    send({ ok: false, error: "not found" }, 404);
  });
  server.requests = requests;
  server.control = control;
  server.emergencyPosts = () => emergencyPosts;
  server.backupPolls = () => backupPolls;
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve({ server, url: "http://127.0.0.1:" + server.address().port, requests })));
}

function clickBySelector(page, selector) {
  return evaluate(page, "(function(){var n=document.querySelector(" + JSON.stringify(selector) + ");if(!n)return false;n.click();return true;})()");
}

test("emergency UI: disabled without write permission and no automatic POST", { timeout: 180000 }, async (t) => {
  if (!CHROME_BIN) { t.skip("CHROMIUM_BIN 未设置：本机无真实 Chromium，未执行 emergency UI 测试"); return; }
  const browserInfo = await launchChromium();
  if (!browserInfo) { t.skip("Chromium unavailable"); return; }
  const browser = createCdpClient(browserInfo.wsUrl); await browser.ready;
  try {
    let fixture = await startInteractionServer({ mode: "failure", writeAllowed: false, coexistence: { state: "enabled", writeAllowed: false, reason: "旧插件共存只读" } });
    let page = null;
    try {
      page = await openPage(browser, fixture.url + "/");
      await wait(1800);
      const data = JSON.parse(await evaluate(page, "JSON.stringify({emergency:document.querySelectorAll('[data-role=emergency]').length,disabled:(document.querySelector('[data-act=emergency]')||{}).disabled,note:(document.querySelector('[data-role=emergency-note]')||{}).textContent})"));
      assert.equal(data.emergency, 1);
      assert.equal(data.disabled, true);
      assert.match(data.note, /不可用|共存|只读/);
      assert.equal(fixture.server.emergencyPosts(), 0, "打开失败页不得自动 emergency");
    } finally { if (page) await closePage(page); await closeFixtureServer(fixture.server); }

    fixture = await startInteractionServer({ mode: "failure", writeAllowed: true, coexistence: { state: "absent", writeAllowed: true }, jobSequence: [
      { id: "emergency-synthetic", kind: "emergency", running: true, phase: "staging", percent: 37, message: "写入中" },
      { id: "emergency-synthetic", kind: "emergency", running: false, phase: "done", percent: 100, message: "完成", result: { name: "synthetic-baseline.zip", size: 12345, sha256: "b".repeat(64) } },
    ] });
    try {
      page = await openPage(browser, fixture.url + "/");
      await wait(1800);
      await evaluate(page, "window.confirm=function(){throw new Error('confirm must not be used for emergency');}");
      assert.equal(await clickBySelector(page, "[data-act=emergency]"), true);
      await wait(300);
      assert.equal(fixture.server.emergencyPosts(), 0, "第一次点击只展开内联确认，不得 POST");
      const armed = await evaluate(page, "(document.querySelector('[data-role=emergency]')||{}).textContent||''");
      assert.match(armed, /再次点击确认紧急备份/);
      assert.equal(await clickBySelector(page, "[data-act=emergency]"), true);
      await wait(2300);
      const card = await evaluate(page, "(document.querySelector('[data-role=job-card]')||{}).textContent||''");
      assert.match(card, /紧急备份/);
      assert.equal(fixture.server.emergencyPosts(), 1, "第二次点击只提交一次");
    } finally { if (page) await closePage(page); await closeFixtureServer(fixture.server); }
  } finally {
    try { browser.ws.close(); } catch (_) { /* ignore */ }
    try { browserInfo.child.kill("SIGKILL"); } catch (_) { /* ignore */ }
    try { rmSync(browserInfo.userDataDir, { recursive: true, force: true }); } catch (_) { /* ignore */ }
  }
});

test("normal panel: summary notes, task card and whole-row selection", { timeout: 180000 }, async (t) => {
  if (!CHROME_BIN) { t.skip("CHROMIUM_BIN 未设置：本机无真实 Chromium，未执行面板交互测试"); return; }
  const browserInfo = await launchChromium();
  if (!browserInfo) { t.skip("Chromium unavailable"); return; }
  const browser = createCdpClient(browserInfo.wsUrl); await browser.ready;
  try {
    const fixture = await startInteractionServer({ mode: "healthy", writeAllowed: true, coexistence: { state: "absent", writeAllowed: true }, jobSequence: [
      { id: "backup-synthetic", kind: "manual", running: true, phase: "staging", percent: 25, message: "写入中" },
      { id: "backup-synthetic", kind: "manual", running: false, phase: "done", percent: 100, message: "完成", result: { name: "synthetic-manual.zip", size: 12345, sha256: "c".repeat(64) } },
    ] });
    let page = null;
    try {
      page = await openPage(browser, fixture.url + "/");
      await wait(2000);
      assert.equal(await clickBySelector(page, "[data-dshm-security-launcher]"), true);
      await wait(500);
      await evaluate(page, "window.confirm=function(){throw new Error('confirm must not be used for manual backup');}");
      // status summary must not expose raw JSON/paths
      assert.equal(await clickBySelector(page, ".dshm-sec-tab:nth-child(3)"), true);
      await wait(200);
      const summary = await evaluate(page, "(document.querySelector('.dshm-sec-panel')||{}).textContent||''");
      assert.match(summary, /运行摘要/);
      assert.match(summary, /使用注意事项/);
      assert.equal(summary.includes("rowsPath"), false);
      assert.equal(summary.includes("profileDir"), false);
      assert.equal(summary.includes("internal-only limitation must not render"), false);
      // whole-row selection
      assert.equal(await clickBySelector(page, ".dshm-sec-tab:nth-child(1)"), true);
      await wait(200);
      assert.equal(await clickBySelector(page, ".dshm-sec-selectable .dshm-sec-sub"), true);
      const selected = JSON.parse(await evaluate(page, "JSON.stringify({checked:document.querySelectorAll('input[name=dshm-sec-entry]:checked').length,selected:document.querySelectorAll('.dshm-sec-selected').length})"));
      assert.equal(selected.checked, 1);
      assert.equal(selected.selected, 1);
      // task card for manual backup
      assert.equal(await clickBySelector(page, ".dshm-sec-tab:nth-child(2)"), true);
      await wait(200);
      assert.equal(await clickBySelector(page, ".dshm-sec-btn-primary"), true);
      await wait(2600);
      const card = await evaluate(page, "(document.querySelector('[data-role=job-card]')||{}).textContent||''");
      assert.match(card, /手动备份/);
      assert.match(card, /已完成/);
    } finally { if (page) await closePage(page); await closeFixtureServer(fixture.server); }
  } finally {
    try { browser.ws.close(); } catch (_) { /* ignore */ }
    try { browserInfo.child.kill("SIGKILL"); } catch (_) { /* ignore */ }
    try { rmSync(browserInfo.userDataDir, { recursive: true, force: true }); } catch (_) { /* ignore */ }
  }
});

test("verify failure: progress 10-40-80-90, concrete errors and failed stage render", { timeout: 240000 }, async (t) => {
  if (!CHROME_BIN) { t.skip("CHROMIUM_BIN 未设置：本机无真实 Chromium，未执行 verify 失败详情测试"); return; }
  const browserInfo = await launchChromium();
  if (!browserInfo) { t.skip("Chromium unavailable"); return; }
  const browser = createCdpClient(browserInfo.wsUrl); await browser.ready;
  try {
    const backup = {
      name: "synthetic-verify.zip",
      file: "/synthetic/backups/synthetic-verify.zip",
      kind: "manual",
      createdAt: new Date().toISOString(),
      size: 1024,
      verified: false,
    };
    const running = (percent) => ({
      id: "verify-synthetic",
      kind: "verify",
      running: true,
      readOnly: true,
      phase: "verifying",
      percent: percent,
      message: "校验中 " + percent + "%",
    });
    const fixture = await startInteractionServer({
      mode: "healthy",
      writeAllowed: true,
      coexistence: { state: "absent", writeAllowed: true },
      backups: [backup],
      jobSequence: [
        running(10),
        running(40),
        running(80),
        running(90),
        {
          id: "verify-synthetic",
          kind: "verify",
          running: false,
          readOnly: true,
          phase: "done",
          failedPhase: "verifying",
          percent: 90,
          message: "校验未通过",
          result: { ok: true, verify: { ok: false, errors: ["synthetic SHA mismatch", "synthetic second error"] } },
        },
      ],
    });
    let page = null;
    try {
      page = await openPage(browser, fixture.url + "/");
      await wait(2000);
      assert.equal(await clickBySelector(page, "[data-dshm-security-launcher]"), true);
      await wait(500);
      assert.equal(await clickBySelector(page, ".dshm-sec-tab:nth-child(2)"), true);
      await wait(300);
      assert.equal(await clickBySelector(page, ".dshm-sec-item.dshm-sec-selectable"), true);
      await wait(300);
      const clicked = await evaluate(page, "(function(){var b=[].slice.call(document.querySelectorAll('button')).filter(function(x){return x.textContent.trim()==='校验选中备份';})[0];if(!b)return false;b.click();return true;})()");
      assert.equal(clicked, true, "必须能点击校验选中备份");
      const cardText = () => evaluate(page, "(document.querySelector('[data-role=job-card]')||{}).textContent||''");
      const seen = [];
      for (let i = 0; i < 8; i += 1) {
        await wait(1300);
        seen.push(await cardText());
      }
      const all = seen.join("\n");
      assert.match(all, /10%/);
      assert.match(all, /40%/);
      assert.match(all, /80%/);
      assert.match(all, /90%/);
      const final = seen[seen.length - 1];
      assert.match(final, /synthetic SHA mismatch/, "后端具体错误必须显示在失败面板");
      assert.match(final, /synthetic second error/, "多个错误都必须显示");
      assert.match(final, /失败于写后校验/);
    } finally { if (page) await closePage(page); await closeFixtureServer(fixture.server); }
  } finally {
    try { browser.ws.close(); } catch (_) { /* ignore */ }
    try { browserInfo.child.kill("SIGKILL"); } catch (_) { /* ignore */ }
    try { rmSync(browserInfo.userDataDir, { recursive: true, force: true }); } catch (_) { /* ignore */ }
  }
});

test("polling stops after closing panel and resumes when reopened", { timeout: 180000 }, async (t) => {
  if (!CHROME_BIN) { t.skip("CHROMIUM_BIN 未设置：本机无真实 Chromium，未执行轮询关闭/重开测试"); return; }
  const browserInfo = await launchChromium();
  if (!browserInfo) { t.skip("Chromium unavailable"); return; }
  const browser = createCdpClient(browserInfo.wsUrl); await browser.ready;
  try {
    const runningJob = { id: "backup-synthetic", kind: "manual", running: true, phase: "staging", percent: 50, message: "写入中" };
    const fixture = await startInteractionServer({
      mode: "healthy",
      writeAllowed: true,
      coexistence: { state: "absent", writeAllowed: true },
      stateJobAfterPost: runningJob,
      jobSequence: [runningJob],
    });
    let page = null;
    try {
      page = await openPage(browser, fixture.url + "/");
      await wait(2000);
      assert.equal(await clickBySelector(page, "[data-dshm-security-launcher]"), true);
      await wait(500);
      assert.equal(await clickBySelector(page, ".dshm-sec-tab:nth-child(2)"), true);
      await wait(300);
      assert.equal(await clickBySelector(page, ".dshm-sec-btn-primary"), true);
      await wait(2200);
      const beforeRefresh = fixture.server.backupPolls();
      const stateRequestsBefore = fixture.server.requests.filter((item) => item.url === "/dshm-boot-rescue/state").length;
      // 手动刷新多次不得创建第二条轮询链；使用备份页稳定标记，不依赖自然语言。
      for (let i = 0; i < 3; i += 1) {
        assert.equal(await clickBySelector(page, "[data-role=backup-refresh]"), true, "备份页刷新按钮必须存在");
        await wait(150);
      }
      await wait(700);
      const stateRequestsAfter = fixture.server.requests.filter((item) => item.url === "/dshm-boot-rescue/state").length;
      assert.ok(stateRequestsAfter >= stateRequestsBefore + 3, "每次点击必须实际发出新的 /state 请求");
      assert.ok(fixture.server.backupPolls() - beforeRefresh <= 2, "手动刷新不得创建额外轮询链");
      const beforeClose = fixture.server.backupPolls();
      assert.ok(beforeClose >= 1, "任务运行期间应轮询");
      assert.equal(await clickBySelector(page, ".dshm-sec-close"), true);
      await wait(2600);
      const afterClose = fixture.server.backupPolls();
      assert.ok(afterClose <= beforeClose + 1, "关闭面板后不得继续创建新的轮询链");
      assert.equal(await clickBySelector(page, "[data-dshm-security-launcher]"), true);
      await wait(2200);
      assert.ok(fixture.server.backupPolls() > afterClose, "重新打开后必须恢复 Host 任务轮询");
    } finally { if (page) await closePage(page); await closeFixtureServer(fixture.server); }
  } finally {
    try { browser.ws.close(); } catch (_) { /* ignore */ }
    try { browserInfo.child.kill("SIGKILL"); } catch (_) { /* ignore */ }
    try { rmSync(browserInfo.userDataDir, { recursive: true, force: true }); } catch (_) { /* ignore */ }
  }
});


// ── r12: 真实生产链（真实 HTTP 路由 + 真实 createBackupService + 真实 verifyBackupFile） ──

function writeJsonSync(file, value) {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify(value, null, 2) + "\n", "utf8");
}

function makeProductionCore(root) {
  const core = join(root, "core");
  writeJsonSync(join(core, "dshm-core.json"), {
    coreVersion: "0.2.1-rc.2+dshm.73-prod-chain",
    platform: "openharmony/arm64",
    profile: "ondevice",
    builtAt: "2026-10-25T00:00:00.000Z",
    nodeFloor: "22.17.0",
  });
  writeJsonSync(join(core, "node_modules", "@deepseek-ai", "dsh", "package.json"), { name: "@deepseek-ai/dsh", version: "0.2.1-rc.2" });
  return core;
}

/**
 * 生成真实可校验的合成备份 ZIP，不读取真实数据。
 * count 个 1 KiB store 附件 + manifest；条目数让真实 hashZipEntries 有足够工作量。
 */
async function makeSyntheticBackupZip(filePath, count, options = {}) {
  const entrySize = Number.isSafeInteger(options.entrySize) && options.entrySize > 0 ? options.entrySize : 1024;
  const pretty = options.prettyManifest === true;
  const attachments = [];
  const entries = [];
  for (let i = 0; i < count; i += 1) {
    const data = Buffer.alloc(entrySize, (i % 251) + 1);
    const entry = "data/attachments/synthetic-" + i + ".bin";
    attachments.push({ entry, size: data.length, sha256: util.sha256Buffer(data) });
    entries.push({ name: entry, source: { type: "buffer", data }, compress: "store" });
  }
  const manifest = {
    format: fmt.BACKUP_FORMAT,
    formatVersion: fmt.BACKUP_FORMAT_VERSION,
    kind: "manual",
    createdAt: new Date().toISOString(),
    source: {
      coreVersion: "0.2.1-rc.2+dshm.73-prod-chain",
      coreDirSource: "synthetic",
      sessionFormatVersion: fmt.SESSION_FORMAT_VERSION,
      workspaceDomainVersion: fmt.WORKSPACE_DOMAIN_VERSION,
      nodeVersion: process.version,
      platform: "synthetic/arm64",
      profile: "ondevice",
    },
    stats: { sessions: 0, workspaces: 0, workspaceFiles: 0, attachments: attachments.length, totalBytes: count * entrySize },
    contents: {
      sessions: [],
      workspaces: [],
      workspaceRegistry: null,
      workspaceFiles: [],
      attachments,
      plugins: { core: [], user: [] },
    },
    exclusions: [],
    warnings: [],
    integrity: { verifiedBeforePublish: true, generatedAt: new Date().toISOString() },
  };
  // 大用例必须让 manifest 留在 8 MiB 上限内：紧凑 JSON 与生产读取语义相同。
  const manifestBytes = Buffer.from((pretty ? JSON.stringify(manifest, null, 2) : JSON.stringify(manifest)) + "\n", "utf8");
  entries.push({ name: fmt.MANIFEST_ENTRY, source: { type: "buffer", data: manifestBytes }, compress: "deflate" });
  await writeZip(filePath, entries);
  return manifest;
}

function makeProductionService(root) {
  const home = join(root, "home");
  const download = join(root, "Download");
  const workspace = join(download, "com.example.prod");
  mkdirSync(workspace, { recursive: true });
  const profileDir = join(home, "profiles", "ondevice");
  mkdirSync(profileDir, { recursive: true });
  writeJsonSync(join(profileDir, "package.json"), {
    name: "ondevice",
    private: true,
    dsh: { profile: { bundles: [], patchReload: true, removeBundles: [] } },
  });
  writeJsonSync(join(home, "dshm-boot-rescue", "config.json"), {
    minFreeBytes: 1,
    keepBaseline: 10,
    keepEmergency: 10,
    baseline: { enabled: false, delayMs: 0, minIntervalMs: 1 },
    emergency: { enabled: false, minIntervalMs: 1 },
  });
  process.env.DSH_HOME = home;
  process.env.DSHM_HOME = "";
  process.env.DSHM_PUBLIC_DOWNLOAD = workspace;
  process.env.DSHM_PROFILE = "ondevice";
  process.env.DSHM_CORE_DIR = makeProductionCore(root);
  const service = createBackupService({}, {});
  service.applyCoexistence({ state: "absent", writeAllowed: true });
  mkdirSync(service.runtime.paths.backupDir, { recursive: true });
  return service;
}

function startProductionServer(service) {
  const state = {
    polls: 0,
    verifyPostStart: 0,
    verifyPostDuration: 0,
    verifyPostStatus: 0,
    verifyPostJobId: null,
    verifyJobStartedAt: null,
  };
  const server = createServer(async (req, res) => {
    const url = new URL(req.url || "/", "http://127.0.0.1");
    const send = (value, status = 200) => {
      res.writeHead(status, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
      res.end(JSON.stringify(value));
    };
    try {
      if (url.pathname === "/client.js") {
        res.writeHead(200, { "content-type": "application/javascript; charset=utf-8" });
        res.end(CLIENT_JS);
        return;
      }
      if (url.pathname === "/") {
        res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
        res.end(interactionPageHtml("healthy"));
        return;
      }
      if (url.pathname === "/dshm-boot-rescue/health") {
        send({ ok: true, version: "1.1.0" });
        return;
      }
      if (url.pathname === "/dshm-boot-rescue/state") {
        const backup = await service.buildState();
        send({
          ok: true,
          version: "1.1.0",
          generatedAt: new Date().toISOString(),
          mode: "rows",
          writable: true,
          entries: [],
          rescueRows: [],
          counts: { entries: 0, actionable: 0, rescue: 0 },
          diagnostics: {},
          backup,
          coexistence: backup.coexistence,
        });
        return;
      }
      if (url.pathname === "/dshm-boot-rescue/backup/api/state") state.polls += 1;
      if (url.pathname === "/dshm-boot-rescue/backup/api/verify" && req.method === "POST") {
        state.verifyPostStart = Date.now();
      }
      if (url.pathname.indexOf("/dshm-boot-rescue/backup/api/") === 0) {
        const beforeStatus = res.statusCode;
        await service.handle(req, res, url.pathname.slice("/dshm-boot-rescue".length));
        if (url.pathname === "/dshm-boot-rescue/backup/api/verify" && req.method === "POST") {
          state.verifyPostDuration = Date.now() - state.verifyPostStart;
          state.verifyPostStatus = res.statusCode === 200 ? 0 : res.statusCode;
          state.verifyPostJobId = service.runtime.job && service.runtime.job.id ? service.runtime.job.id : null;
          state.verifyJobStartedAt = service.runtime.job && service.runtime.job.startedAt ? service.runtime.job.startedAt : null;
        }
        void beforeStatus;
        return;
      }
      send({ ok: false, error: "not found" }, 404);
    } catch (error) {
      try {
        if (!res.writableEnded) send({ ok: false, error: String(error && error.message ? error.message : error) }, 500);
      } catch (_) { /* ignore */ }
    }
  });
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve({
    server,
    url: "http://127.0.0.1:" + server.address().port,
    state,
  })));
}

async function readJobCard(page) {
  return JSON.parse(await evaluate(page, "(function(){var n=document.querySelector('[data-role=job-card]');if(!n)return JSON.stringify({text:'',pct:null,width:null});var b=n.querySelector('[role=progressbar]');var inner=b?b.querySelector('.dbk-bar-inner'):null;return JSON.stringify({text:n.textContent||'',pct:b?b.getAttribute('aria-valuenow'):null,width:inner?inner.style.width:null});})()"));
}

async function clickVerify(page) {
  return evaluate(page, "(function(){var b=[].slice.call(document.querySelectorAll('button')).filter(function(x){return x.textContent.trim()==='校验选中备份';})[0];if(!b)return false;b.click();return true;})()");
}

async function waitForVerifyTerminal(page, timeoutMs) {
  const started = Date.now();
  const percents = [];
  const widths = [];
  let last = { text: "", pct: null, width: null };
  while (Date.now() - started < timeoutMs) {
    await wait(250);
    last = await readJobCard(page);
    if (last.pct !== null && last.pct !== undefined) {
      const value = Number(last.pct);
      if (isFinite(value)) percents.push(value);
    }
    if (last.width) widths.push(String(last.width));
    if (last.text.indexOf("校验通过") !== -1 || last.text.indexOf("校验未通过") !== -1 || last.text.indexOf("失败：") !== -1) {
      return { last, percents, widths, elapsed: Date.now() - started };
    }
  }
  throw new Error("verify task did not reach terminal: " + JSON.stringify(last));
}

test("r12 real production chain: real service verify with observable byte progress", { timeout: 300000 }, async (t) => {
  if (!CHROME_BIN) { t.skip("CHROMIUM_BIN 未设置：本机无真实 Chromium，未执行真实生产链测试"); return; }
  const browserInfo = await launchChromium();
  if (!browserInfo) { t.skip("Chromium unavailable"); return; }
  const browser = createCdpClient(browserInfo.wsUrl); await browser.ready;
  const root = mkdtempSync(join(tmpdir(), "dshm-prod-chain-"));
  let page = null;
  let fixture = null;
  try {
    const service = makeProductionService(root);
    const backupFile = join(service.runtime.paths.backupDir, "synthetic-prod-chain.zip");
    // 40,000 个真实 1 KiB 条目：让 1.2s 轮询能观察多个真实中间进度；
    // 若未来环境仍过快，应继续扩大合成工作量，不得改定时器/伪造百分比。
    await makeSyntheticBackupZip(backupFile, 40000);
    fixture = await startProductionServer(service);
    page = await openPage(browser, fixture.url + "/");
    await wait(2200);
    assert.equal(await clickBySelector(page, "[data-dshm-security-launcher]"), true);
    await wait(500);
    assert.equal(await clickBySelector(page, ".dshm-sec-tab:nth-child(2)"), true);
    await wait(400);
    assert.equal(await clickBySelector(page, ".dshm-sec-item.dshm-sec-selectable"), true);
    await wait(400);
    assert.equal(await clickVerify(page), true, "必须能点击真实校验入口");
    const heartbeatStart = Date.now();
    const heartbeat = await fetch(fixture.url + "/dshm-boot-rescue/health");
    const heartbeatMs = Date.now() - heartbeatStart;
    assert.equal(heartbeat.ok, true);
    const observed = await waitForVerifyTerminal(page, 240000);
    const totalMs = Date.now() - fixture.state.verifyPostStart;
    assert.equal(fixture.state.verifyPostStatus, 202, "verify POST 必须 202，而不是同步等待");
    assert.ok(fixture.state.verifyPostDuration < totalMs, "POST 必须先于任务完成返回");
    assert.ok(observed.elapsed >= 0);
    assert.ok(observed.percents.length >= 2, "至少应观察到多个百分比：" + JSON.stringify(observed.percents));
    const distinct = Array.from(new Set(observed.percents));
    const intermediate = Array.from(new Set(observed.percents.filter((value) => value < 100)));
    assert.ok(intermediate.length >= 3, "真实大校验至少三个中间百分比（排除 100）：" + JSON.stringify(observed.percents));
    for (let i = 1; i < observed.percents.length; i += 1) {
      assert.ok(observed.percents[i] >= observed.percents[i - 1], "真实进度必须单调：" + JSON.stringify(observed.percents));
    }
    assert.equal(observed.last.pct, "100");
    assert.match(observed.last.text, /校验通过/);
    assert.match(observed.last.text, /已完成|校验通过/);
    const distinctWidths = Array.from(new Set(observed.widths.filter(Boolean)));
    assert.ok(distinctWidths.length >= 2, "progressbar 实际宽度也必须变化：" + JSON.stringify(observed.widths));
    assert.ok(fixture.state.polls >= 3, "真实轮询应多次观察任务：" + fixture.state.polls);
    assert.ok(heartbeatMs < 3000, "长任务期间 Host/HTTP 仍应响应：" + heartbeatMs + "ms");
    // 只记录桌面 Linux 现场，不外推 HarmonyOS 性能。
    console.log(JSON.stringify({
      scenario: "real-production-chain",
      postMs: fixture.state.verifyPostDuration,
      totalMs,
      pollCount: fixture.state.polls,
      heartbeatMs,
      percents: observed.percents,
      distinctPercents: distinct,
      intermediatePercents: intermediate,
      widths: observed.widths,
    }));
  } finally {
    if (page) await closePage(page);
    if (fixture) await closeFixtureServer(fixture.server);
    try { browser.ws.close(); } catch (_) { /* ignore */ }
    try { browserInfo.child.kill("SIGKILL"); } catch (_) { /* ignore */ }
    try { rmSync(browserInfo.userDataDir, { recursive: true, force: true }); } catch (_) { /* ignore */ }
    try { rmSync(root, { recursive: true, force: true }); } catch (_) { /* ignore */ }
    restoreProductionEnv();
  }
});

test("r12 real production chain: damaged ZIP shows backend error detail", { timeout: 180000 }, async (t) => {
  if (!CHROME_BIN) { t.skip("CHROMIUM_BIN 未设置：本机无真实 Chromium，未执行损坏 ZIP 生产链测试"); return; }
  const browserInfo = await launchChromium();
  if (!browserInfo) { t.skip("Chromium unavailable"); return; }
  const browser = createCdpClient(browserInfo.wsUrl); await browser.ready;
  const root = mkdtempSync(join(tmpdir(), "dshm-prod-corrupt-"));
  let page = null;
  let fixture = null;
  try {
    const service = makeProductionService(root);
    const good = join(root, "good-synthetic.zip");
    await makeSyntheticBackupZip(good, 3);
    const damaged = join(service.runtime.paths.backupDir, "synthetic-damaged.zip");
    copyFileSync(good, damaged);
    const bytes = readFileSync(damaged);
    bytes[Math.floor(bytes.length / 2)] ^= 0xff;
    writeFileSync(damaged, bytes);
    fixture = await startProductionServer(service);
    page = await openPage(browser, fixture.url + "/");
    await wait(2200);
    assert.equal(await clickBySelector(page, "[data-dshm-security-launcher]"), true);
    await wait(500);
    assert.equal(await clickBySelector(page, ".dshm-sec-tab:nth-child(2)"), true);
    await wait(400);
    assert.equal(await clickBySelector(page, ".dshm-sec-item.dshm-sec-selectable"), true);
    await wait(400);
    assert.equal(await clickVerify(page), true);
    const observed = await waitForVerifyTerminal(page, 120000);
    assert.match(observed.last.text, /校验未通过/);
    assert.match(observed.last.text, /CRC|SHA|ZIP|损坏|不一致|失败/, "必须显示真实后端错误详情");
    assert.ok(observed.percents.length >= 1);
  } finally {
    if (page) await closePage(page);
    if (fixture) await closeFixtureServer(fixture.server);
    try { browser.ws.close(); } catch (_) { /* ignore */ }
    try { browserInfo.child.kill("SIGKILL"); } catch (_) { /* ignore */ }
    try { rmSync(browserInfo.userDataDir, { recursive: true, force: true }); } catch (_) { /* ignore */ }
    try { rmSync(root, { recursive: true, force: true }); } catch (_) { /* ignore */ }
    restoreProductionEnv();
  }
});

test("r12 jobId binding: old done job never overwrites delayed new verify", { timeout: 180000 }, async (t) => {
  if (!CHROME_BIN) { t.skip("CHROMIUM_BIN 未设置：本机无真实 Chromium，未执行 jobId 绑定测试"); return; }
  const browserInfo = await launchChromium();
  if (!browserInfo) { t.skip("Chromium unavailable"); return; }
  const browser = createCdpClient(browserInfo.wsUrl); await browser.ready;
  try {
    const oldDone = {
      id: "old-job-B",
      kind: "manual",
      running: false,
      phase: "done",
      percent: 100,
      message: "旧任务已完成",
      result: { name: "OLD-DONE-RESULT.zip", size: 1, sha256: "a".repeat(64) },
    };
    const oldRunning = { id: "old-job-B-running", kind: "manual", running: true, phase: "applying", percent: 37, message: "旧任务仍在运行-OLD-RUNNING" };
    const newRunning = { id: "verify-A", kind: "verify", running: true, readOnly: true, phase: "verifying", percent: 20, message: "校验中" };
    const newDone = { id: "verify-A", kind: "verify", running: false, readOnly: true, phase: "done", percent: 100, warnings: ["synthetic state warning"], result: { ok: true, verify: { ok: true, errors: [] } } };
    const fixture = await startInteractionServer({
      mode: "healthy",
      writeAllowed: true,
      coexistence: { state: "absent", writeAllowed: true },
      backups: [{ name: "synthetic.zip", file: "/synthetic/backups/synthetic.zip", kind: "manual", createdAt: new Date().toISOString(), size: 1024, verified: false }],
      stateJob: oldDone,
      verifyJobId: "verify-A",
      verifyPostDelayMs: 1800,
      // 空 job、旧 running、旧 done、当前 running、当前 done：新绑定 jobId 必须穿越前三种状态。
      jobSequence: [null, oldRunning, oldDone, newRunning, newDone],
    });
    let page = null;
    try {
      page = await openPage(browser, fixture.url + "/");
      await wait(2200);
      assert.equal(await clickBySelector(page, "[data-dshm-security-launcher]"), true);
      await wait(500);
      assert.equal(await clickBySelector(page, ".dshm-sec-tab:nth-child(2)"), true);
      await wait(300);
      assert.equal(await clickBySelector(page, ".dshm-sec-item.dshm-sec-selectable"), true);
      await wait(300);
      assert.equal(await clickVerify(page), true);
      await wait(500);
      const duringPost = await readJobCard(page);
      assert.match(duringPost.text, /正在提交|任务已提交/);
      assert.equal(duringPost.text.includes("OLD-DONE-RESULT"), false, "POST 等待期间不得显示旧任务结果");
      // POST 返回后轮询先遇到空 job/旧 running/旧 done：新任务不得被污染，也不得提前停止。
      await wait(3500);
      const polledOld = await readJobCard(page);
      assert.equal(polledOld.text.includes("OLD-RUNNING"), false, "旧 running job 不得覆盖新任务");
      assert.equal(polledOld.text.includes("OLD-DONE-RESULT"), false, "旧 done job 不得覆盖新任务");
      const observed = await waitForVerifyTerminal(page, 120000);
      assert.match(observed.last.text, /校验通过/);
      assert.match(observed.last.text, /synthetic state warning/, "job.warnings 必须在完成态可见");
      assert.equal(observed.last.text.includes("OLD-DONE-RESULT"), false);
    } finally {
      if (page) await closePage(page);
      await closeFixtureServer(fixture.server);
    }
  } finally {
    try { browser.ws.close(); } catch (_) { /* ignore */ }
    try { browserInfo.child.kill("SIGKILL"); } catch (_) { /* ignore */ }
    try { rmSync(browserInfo.userDataDir, { recursive: true, force: true }); } catch (_) { /* ignore */ }
  }
});

test("r12 verify poll failures recover, finalizing still polls, terminal stops", { timeout: 180000 }, async (t) => {
  if (!CHROME_BIN) { t.skip("CHROMIUM_BIN 未设置：本机无真实 Chromium，未执行轮询恢复测试"); return; }
  const browserInfo = await launchChromium();
  if (!browserInfo) { t.skip("Chromium unavailable"); return; }
  const browser = createCdpClient(browserInfo.wsUrl); await browser.ready;
  try {
    const fixture = await startInteractionServer({
      mode: "healthy",
      writeAllowed: true,
      coexistence: { state: "absent", writeAllowed: true },
      backups: [{ name: "synthetic.zip", file: "/synthetic/backups/synthetic.zip", kind: "manual", createdAt: new Date().toISOString(), size: 1024, verified: false }],
      verifyJobId: "verify-recover",
      backupStateFailures: 2,
      jobSequence: [
        { id: "verify-recover", kind: "verify", running: true, readOnly: true, phase: "verifying", percent: 20, message: "校验中" },
        { id: "verify-recover", kind: "verify", running: true, readOnly: true, phase: "finalizing", percent: 100, message: "收尾中" },
        { id: "verify-recover", kind: "verify", running: false, readOnly: true, phase: "done", percent: 100, result: { ok: true, verify: { ok: true, errors: [] } } },
      ],
    });
    let page = null;
    try {
      page = await openPage(browser, fixture.url + "/");
      await wait(2200);
      assert.equal(await clickBySelector(page, "[data-dshm-security-launcher]"), true);
      await wait(500);
      assert.equal(await clickBySelector(page, ".dshm-sec-tab:nth-child(2)"), true);
      await wait(300);
      assert.equal(await clickBySelector(page, ".dshm-sec-item.dshm-sec-selectable"), true);
      await wait(300);
      assert.equal(await clickVerify(page), true);
      const texts = [];
      let last = { text: "", pct: null };
      const deadline = Date.now() + 120000;
      while (Date.now() < deadline) {
        await wait(300);
        last = await readJobCard(page);
        if (last.text) texts.push(last.text);
        if (last.text.indexOf("校验通过") !== -1) break;
      }
      assert.match(last.text, /校验通过/, "轮询失败后必须自动恢复并到终态");
      assert.ok(texts.join("\n").includes("收尾中"), "running→finalizing→done 必须自动更新并显示收尾阶段");
    } finally {
      if (page) await closePage(page);
      await closeFixtureServer(fixture.server);
    }
  } finally {
    try { browser.ws.close(); } catch (_) { /* ignore */ }
    try { browserInfo.child.kill("SIGKILL"); } catch (_) { /* ignore */ }
    try { rmSync(browserInfo.userDataDir, { recursive: true, force: true }); } catch (_) { /* ignore */ }
  }
});

test("r13 real production chain exceeds 12 seconds with real 60k entries", { timeout: 420000 }, async (t) => {
  if (!CHROME_BIN) { t.skip("CHROMIUM_BIN 未设置：本机无真实 Chromium，未执行超过 12 秒真实生产链测试"); return; }
  const browserInfo = await launchChromium();
  if (!browserInfo) { t.skip("Chromium unavailable"); return; }
  const browser = createCdpClient(browserInfo.wsUrl); await browser.ready;
  const root = mkdtempSync(join(tmpdir(), "dshm-prod-12s-"));
  let page = null;
  let fixture = null;
  try {
    const service = makeProductionService(root);
    const backupFile = join(service.runtime.paths.backupDir, "synthetic-prod-12s.zip");
    // 59,997 个 4 KiB store 条目 + manifest = 59,998 ZIP 条目（上限 60,000）。
    // 这是真实条目与真实字节；不使用 sleep、假进度或替换校验函数。
    await makeSyntheticBackupZip(backupFile, 59997, { entrySize: 4096 });
    fixture = await startProductionServer(service);
    page = await openPage(browser, fixture.url + "/");
    await wait(2200);
    assert.equal(await clickBySelector(page, "[data-dshm-security-launcher]"), true);
    await wait(500);
    assert.equal(await clickBySelector(page, ".dshm-sec-tab:nth-child(2)"), true);
    await wait(400);
    assert.equal(await clickBySelector(page, ".dshm-sec-item.dshm-sec-selectable"), true);
    await wait(400);
    assert.equal(await clickVerify(page), true, "必须能点击真实校验入口");
    // 任务开始后 4 秒读取 Host 当前 job 与界面显示；任务号格式不是十六进制限定（例如 verify-9）。
    await wait(4000);
    const early = await readJobCard(page);
    const earlyHostJob = service.runtime.job;
    assert.ok(earlyHostJob && earlyHostJob.id, "Host 必须存在正在执行的 job");
    assert.equal(earlyHostJob.id, fixture.state.verifyPostJobId, "POST 记录的 jobId 必须与早期 Host 当前 job 一致");
    const earlyPrefix = String(earlyHostJob.id).slice(0, 8);
    const earlyJob = /任务号\s+([^\s·]+)/.exec(early.text);
    assert.ok(earlyJob, "任务运行 4 秒后应显示 Host 任务号：" + early.text);
    assert.equal(earlyJob[1], earlyPrefix, "界面只检查展示前缀；完整 jobId 由 Host job 对象比较");
    const heartbeatStart = Date.now();
    const heartbeat = await fetch(fixture.url + "/dshm-boot-rescue/health");
    const heartbeatMs = Date.now() - heartbeatStart;
    assert.equal(heartbeat.ok, true);
    const observed = await waitForVerifyTerminal(page, 360000);
    const totalMs = Date.now() - fixture.state.verifyPostStart;
    const finalHostJob = service.runtime.job;
    assert.ok(finalHostJob && finalHostJob.id, "终态必须仍能读取 Host job");
    assert.equal(finalHostJob.id, earlyHostJob.id, "超过 12 秒后 Host 当前 jobId 必须仍是同一任务");
    assert.equal(finalHostJob.id, fixture.state.verifyPostJobId, "终态 jobId 必须等于 POST 记录的 jobId");
    const lateJob = /任务号\s+([^\s·]+)/.exec(observed.last.text);
    assert.ok(lateJob, "终态应仍显示任务号：" + observed.last.text);
    assert.equal(lateJob[1], earlyPrefix, "终态界面展示前缀必须与早期一致");
    const hostStartedAt = Date.parse(earlyHostJob.startedAt);
    const hostFinishedAt = Date.parse(finalHostJob.finishedAt || "");
    assert.ok(isFinite(hostStartedAt) && isFinite(hostFinishedAt), "Host job 必须记录真实 startedAt/finishedAt");
    const hostDurationMs = hostFinishedAt - hostStartedAt;
    assert.ok(hostDurationMs >= 12000, "Host job 真实 startedAt/finishedAt 必须超过 12 秒，实际 " + hostDurationMs + "ms");
    assert.equal(fixture.state.verifyPostStatus, 202, "verify POST 必须返回 202");
    assert.ok(fixture.state.verifyPostDuration < totalMs, "POST 必须明显早于任务完成返回");
    assert.ok(fixture.state.verifyPostDuration < 12000, "POST 不得同步等待完整校验：" + fixture.state.verifyPostDuration + "ms");
    assert.ok(totalMs >= 12000, "真实生产链必须明确超过 12 秒，实际 " + totalMs + "ms；不得用短测试冒充");
    assert.equal(observed.last.text.includes("REQUEST_ABORTED"), false, "不得出现 REQUEST_ABORTED");
    assert.equal(observed.last.text.includes("结果未知"), false, "不得显示结果未知");
    const distinct = Array.from(new Set(observed.percents));
    const intermediate = Array.from(new Set(observed.percents.filter((value) => value < 100)));
    assert.ok(intermediate.length >= 3, "至少三个真实中间百分比（必须排除最终 100）：" + JSON.stringify(observed.percents));
    for (let i = 1; i < observed.percents.length; i += 1) {
      assert.ok(observed.percents[i] >= observed.percents[i - 1], "真实进度必须单调：" + JSON.stringify(observed.percents));
    }
    assert.equal(observed.last.pct, "100");
    assert.match(observed.last.text, /校验通过/);
    assert.equal(observed.last.text.includes("旧任务"), false, "不得显示旧任务结果");
    const distinctWidths = Array.from(new Set(observed.widths.filter(Boolean)));
    assert.ok(distinctWidths.length >= 2, "progressbar 实际宽度必须变化：" + JSON.stringify(observed.widths));
    assert.ok(fixture.state.polls >= 3, "真实轮询应多次观察任务：" + fixture.state.polls);
    assert.ok(heartbeatMs < 3000, "长任务期间 Host/HTTP 仍应响应：" + heartbeatMs + "ms");
    console.log(JSON.stringify({
      scenario: "real-production-chain-12s",
      postMs: fixture.state.verifyPostDuration,
      totalMs,
      hostDurationMs,
      pollCount: fixture.state.polls,
      heartbeatMs,
      percents: observed.percents,
      distinctPercents: distinct,
      intermediatePercents: intermediate,
      widths: observed.widths,
    }));
  } finally {
    if (page) await closePage(page);
    if (fixture) await closeFixtureServer(fixture.server);
    try { browser.ws.close(); } catch (_) { /* ignore */ }
    try { browserInfo.child.kill("SIGKILL"); } catch (_) { /* ignore */ }
    try { rmSync(browserInfo.userDataDir, { recursive: true, force: true }); } catch (_) { /* ignore */ }
    try { rmSync(root, { recursive: true, force: true }); } catch (_) { /* ignore */ }
    restoreProductionEnv();
  }
});

test("r13 timeout task only resumes for the same bound jobId", { timeout: 180000 }, async (t) => {
  if (!CHROME_BIN) { t.skip("CHROMIUM_BIN 未设置：本机无真实 Chromium，未执行 timeout 恢复测试"); return; }
  const browserInfo = await launchChromium();
  if (!browserInfo) { t.skip("Chromium unavailable"); return; }
  const browser = createCdpClient(browserInfo.wsUrl); await browser.ready;
  try {
    const running = { id: "verify-timeout-A", kind: "verify", running: true, readOnly: true, phase: "verifying", percent: 30, message: "校验中" };
    const done = { id: "verify-timeout-A", kind: "verify", running: false, readOnly: true, phase: "done", percent: 100, result: { ok: true, verify: { ok: true, errors: [] } } };
    const fixture = await startInteractionServer({
      mode: "healthy",
      writeAllowed: true,
      coexistence: { state: "absent", writeAllowed: true },
      backups: [{ name: "synthetic.zip", file: "/synthetic/backups/synthetic.zip", kind: "manual", createdAt: new Date().toISOString(), size: 1024, verified: false }],
      verifyJobId: "verify-timeout-A",
      verifyStateJobAfterPost: running,
      backupStateFailures: 600,
      jobSequence: [running, done],
    });
    let page = null;
    try {
      page = await openPage(browser, fixture.url + "/");
      await wait(2200);
      assert.equal(await clickBySelector(page, "[data-dshm-security-launcher]"), true);
      await wait(500);
      assert.equal(await clickBySelector(page, ".dshm-sec-tab:nth-child(2)"), true);
      await wait(300);
      assert.equal(await clickBySelector(page, ".dshm-sec-item.dshm-sec-selectable"), true);
      await wait(300);
      // 仅压缩轮询定时器触发 timeout；不是生产代码 sleep，也不改变生产轮询间隔。
      await evaluate(page, "(function(){var o=window.setTimeout;window.setTimeout=function(fn,d){return o(fn,d===1200?0:d);};})()");
      assert.equal(await clickVerify(page), true);
      let timedOut = false;
      const deadline = Date.now() + 60000;
      while (Date.now() < deadline) {
        await wait(200);
        const card = await readJobCard(page);
        if (card.text.indexOf("已停止自动刷新") !== -1) { timedOut = true; break; }
      }
      assert.equal(timedOut, true, "600 次失败轮询后应进入 timeout，而不是永久 running");
      const timeoutCard = await readJobCard(page);
      const timeoutText = "已停止自动刷新；Host 任务可能仍在处理，请手动刷新状态。";
      assert.equal(timeoutCard.text.split(timeoutText).length - 1, 1, "timeout 主提示只能出现一次");
      assert.match(timeoutCard.text, /Host 任务可能仍在处理/);
      // 手动刷新只允许同一 jobId 恢复；service /state 返回同一 running job。
      const timeoutStateRequests = fixture.server.requests.filter((item) => item.url === "/dshm-boot-rescue/state").length;
      assert.equal(await clickBySelector(page, "[data-role=backup-refresh]"), true, "备份页刷新按钮必须存在");
      await wait(300);
      const afterTimeoutRefresh = fixture.server.requests.filter((item) => item.url === "/dshm-boot-rescue/state").length;
      assert.ok(afterTimeoutRefresh > timeoutStateRequests, "timeout 后刷新必须实际发出 /state 请求");
      let last = { text: "", pct: null };
      const finalDeadline = Date.now() + 60000;
      while (Date.now() < finalDeadline) {
        await wait(200);
        last = await readJobCard(page);
        if (last.text.indexOf("校验通过") !== -1) break;
      }
      assert.match(last.text, /校验通过/, "同一 jobId 的 timeout 任务刷新后必须恢复并到终态");
      assert.equal(last.text.includes(timeoutText), false, "同一 jobId 恢复后 timeout 文案必须被替换");
      assert.equal(last.text.includes("verify-timeout-A"), false, "前端不应显示完整 jobId");
    } finally {
      if (page) await closePage(page);
      await closeFixtureServer(fixture.server);
    }
  } finally {
    try { browser.ws.close(); } catch (_) { /* ignore */ }
    try { browserInfo.child.kill("SIGKILL"); } catch (_) { /* ignore */ }
    try { rmSync(browserInfo.userDataDir, { recursive: true, force: true }); } catch (_) { /* ignore */ }
  }
});

test("r13 no-local-task adoption and done-to-new-running adoption", { timeout: 180000 }, async (t) => {
  if (!CHROME_BIN) { t.skip("CHROMIUM_BIN 未设置：本机无真实 Chromium，未执行收养测试"); return; }
  const browserInfo = await launchChromium();
  if (!browserInfo) { t.skip("Chromium unavailable"); return; }
  const browser = createCdpClient(browserInfo.wsUrl); await browser.ready;
  try {
    const hostRunning = { id: "verify-adopt-A", kind: "verify", running: true, readOnly: true, phase: "verifying", percent: 33, message: "Host 已有校验任务" };
    let fixture = await startInteractionServer({
      mode: "healthy",
      writeAllowed: true,
      coexistence: { state: "absent", writeAllowed: true },
      backups: [],
      stateJob: hostRunning,
    });
    let page = null;
    try {
      page = await openPage(browser, fixture.url + "/");
      await wait(2200);
      assert.equal(await clickBySelector(page, "[data-dshm-security-launcher]"), true);
      await wait(700);
      const adopted = await readJobCard(page);
      assert.match(adopted.text, /校验/);
      assert.match(adopted.text, /任务号/);
      assert.equal(adopted.pct, "33");
    } finally { if (page) await closePage(page); await closeFixtureServer(fixture.server); }

    const oldDone = { id: "done-old", kind: "manual", running: false, phase: "done", percent: 100, result: { name: "OLD-DONE-RESULT.zip", size: 1, sha256: "a".repeat(64) } };
    const newRunning = { id: "verify-new", kind: "verify", running: true, readOnly: true, phase: "verifying", percent: 44, message: "新 Host 任务" };
    fixture = await startInteractionServer({
      mode: "healthy",
      writeAllowed: true,
      coexistence: { state: "absent", writeAllowed: true },
      backups: [],
      stateJobSequence: [oldDone, newRunning],
    });
    try {
      page = await openPage(browser, fixture.url + "/");
      await wait(2400);
      assert.equal(await clickBySelector(page, "[data-dshm-security-launcher]"), true);
      await wait(700);
      const oldCard = await readJobCard(page);
      assert.match(oldCard.text, /OLD-DONE-RESULT/);
      // 默认救援页使用 rescue-refresh；手动刷新到第二个 /state：
      // 本地 done 任务应明确收养不同的新 running job。
      const rescueStateBefore = fixture.server.requests.filter((item) => item.url === "/dshm-boot-rescue/state").length;
      assert.equal(await clickBySelector(page, "[data-role=rescue-refresh]"), true, "救援页刷新按钮必须存在");
      await wait(300);
      assert.ok(
        fixture.server.requests.filter((item) => item.url === "/dshm-boot-rescue/state").length > rescueStateBefore,
        "救援页刷新必须实际发出 /state 请求"
      );
      await wait(500);
      const newCard = await readJobCard(page);
      assert.match(newCard.text, /新 Host 任务|校验/);
      assert.equal(newCard.text.includes("OLD-DONE-RESULT"), false);
      assert.equal(newCard.pct, "44");
    } finally { if (page) await closePage(page); await closeFixtureServer(fixture.server); }
  } finally {
    try { browser.ws.close(); } catch (_) { /* ignore */ }
    try { browserInfo.child.kill("SIGKILL"); } catch (_) { /* ignore */ }
    try { rmSync(browserInfo.userDataDir, { recursive: true, force: true }); } catch (_) { /* ignore */ }
  }
});

test("r13 rescue/disable task is not overwritten by a backup job", { timeout: 180000 }, async (t) => {
  if (!CHROME_BIN) { t.skip("CHROMIUM_BIN 未设置：本机无真实 Chromium，未执行 rescue 竞态测试"); return; }
  const browserInfo = await launchChromium();
  if (!browserInfo) { t.skip("Chromium unavailable"); return; }
  const browser = createCdpClient(browserInfo.wsUrl); await browser.ready;
  try {
    // 用已结束的 backup job：仍能验证任务来源不被覆盖，同时避免 JOB_BUSY 禁用 rescue 按钮。
    const backupJob = { id: "backup-after-disable", kind: "manual", running: false, phase: "done", percent: 100, message: "备份任务不得覆盖 rescue", result: { name: "backup.zip", size: 1, sha256: "d".repeat(64) } };
    const fixture = await startInteractionServer({
      mode: "healthy",
      writeAllowed: true,
      coexistence: { state: "absent", writeAllowed: true },
      stateJobAfterDisable: backupJob,
    });
    let page = null;
    try {
      page = await openPage(browser, fixture.url + "/");
      await wait(2200);
      assert.equal(await clickBySelector(page, "[data-dshm-security-launcher]"), true);
      await wait(500);
      // 第一个 tab 是救援；选择唯一可操作行后点击停用。
      assert.equal(await clickBySelector(page, ".dshm-sec-tab:nth-child(1)"), true);
      await wait(300);
      assert.equal(await clickBySelector(page, ".dshm-sec-item.dshm-sec-selectable"), true);
      await wait(200);
      await evaluate(page, "window.confirm=function(){return true;}");
      const clicked = await evaluate(page, "(function(){var b=[].slice.call(document.querySelectorAll('button')).filter(function(x){return x.textContent.indexOf('停用选中行')===0;})[0];if(!b)return false;b.click();return true;})()");
      assert.equal(clicked, true);
      await wait(700);
      const card = await readJobCard(page);
      assert.match(card.text, /停用插件|已写入/);
      assert.equal(card.text.includes("备份任务不得覆盖 rescue"), false, "backup job 不得覆盖 rescue 任务");
      assert.equal(card.text.includes("手动备份"), false);
      // rollback 与 disable 同属 rescue，也必须继续显示自身任务。
      await evaluate(page, "window.confirm=function(){return true;}");
      const rollbackClicked = await evaluate(page, "(function(){var b=[].slice.call(document.querySelectorAll('button')).filter(function(x){return x.textContent.indexOf('回滚本插件救援写入')===0;})[0];if(!b)return false;b.click();return true;})()");
      assert.equal(rollbackClicked, true);
      await wait(700);
      const rollbackCard = await readJobCard(page);
      assert.match(rollbackCard.text, /回滚救援写入|已回滚/);
      assert.equal(rollbackCard.text.includes("备份任务不得覆盖 rescue"), false);
    } finally { if (page) await closePage(page); await closeFixtureServer(fixture.server); }
  } finally {
    try { browser.ws.close(); } catch (_) { /* ignore */ }
    try { browserInfo.child.kill("SIGKILL"); } catch (_) { /* ignore */ }
    try { rmSync(browserInfo.userDataDir, { recursive: true, force: true }); } catch (_) { /* ignore */ }
  }
});

test("r13 failure-page emergency ignores old done job with different id", { timeout: 180000 }, async (t) => {
  if (!CHROME_BIN) { t.skip("CHROMIUM_BIN 未设置：本机无真实 Chromium，未执行失败页 emergency 竞态测试"); return; }
  const browserInfo = await launchChromium();
  if (!browserInfo) { t.skip("Chromium unavailable"); return; }
  const browser = createCdpClient(browserInfo.wsUrl); await browser.ready;
  try {
    const oldDone = { id: "old-emergency-B", kind: "emergency", running: false, phase: "done", percent: 100, message: "旧紧急备份完成", result: { name: "OLD-EMERGENCY.zip", size: 1, sha256: "b".repeat(64) } };
    const newRunning = { id: "emergency-synthetic", kind: "emergency", running: true, phase: "staging", percent: 40, message: "新紧急备份" };
    const newDone = { id: "emergency-synthetic", kind: "emergency", running: false, phase: "done", percent: 100, result: { name: "NEW-EMERGENCY.zip", size: 2, sha256: "c".repeat(64) } };
    const fixture = await startInteractionServer({
      mode: "failure",
      writeAllowed: true,
      coexistence: { state: "absent", writeAllowed: true },
      stateJob: oldDone,
      jobSequence: [oldDone, newRunning, newDone],
    });
    let page = null;
    try {
      page = await openPage(browser, fixture.url + "/");
      await wait(2000);
      await evaluate(page, "window.confirm=function(){return true;}");
      assert.equal(await clickBySelector(page, "[data-act=emergency]"), true);
      await wait(250);
      assert.equal(await clickBySelector(page, "[data-act=emergency]"), true);
      let last = { text: "" };
      const deadline = Date.now() + 60000;
      while (Date.now() < deadline) {
        await wait(250);
        last = await readJobCard(page);
        if (last.text.includes("NEW-EMERGENCY.zip") || last.text.includes("失败：")) break;
      }
      assert.match(last.text, /NEW-EMERGENCY\.zip/);
      assert.equal(last.text.includes("OLD-EMERGENCY.zip"), false, "旧 done 紧急任务不得覆盖新提交");
    } finally { if (page) await closePage(page); await closeFixtureServer(fixture.server); }
  } finally {
    try { browser.ws.close(); } catch (_) { /* ignore */ }
    try { browserInfo.child.kill("SIGKILL"); } catch (_) { /* ignore */ }
    try { rmSync(browserInfo.userDataDir, { recursive: true, force: true }); } catch (_) { /* ignore */ }
  }
});

test("r14 timeout rejects different jobId B states and stops after A completes", { timeout: 180000 }, async (t) => {
  if (!CHROME_BIN) { t.skip("CHROMIUM_BIN 未设置：本机无真实 Chromium，未执行 timeout 负向测试"); return; }
  const browserInfo = await launchChromium();
  if (!browserInfo) { t.skip("Chromium unavailable"); return; }
  const browser = createCdpClient(browserInfo.wsUrl); await browser.ready;
  try {
    const aRunning = { id: "verify-negative-A", kind: "verify", running: true, readOnly: true, phase: "verifying", percent: 30, message: "A 校验中" };
    const aDone = { id: "verify-negative-A", kind: "verify", running: false, readOnly: true, phase: "done", percent: 100, result: { ok: true, verify: { ok: true, errors: [] } } };
    const bDone = { id: "verify-negative-B-done", kind: "verify", running: false, readOnly: true, phase: "done", percent: 100, message: "B-DONE-MESSAGE", result: { ok: true, verify: { ok: true, errors: [] } } };
    const bFailed = { id: "verify-negative-B-failed", kind: "verify", running: false, readOnly: true, phase: "failed", percent: 70, failedPhase: "verifying", message: "B-FAILED-MESSAGE", error: { message: "B-FAILED-ERROR", code: "VERIFY_FAILED" } };
    const bRunning = { id: "verify-negative-B-running", kind: "verify", running: true, readOnly: true, phase: "verifying", percent: 66, message: "B-RUNNING-STAGE" };
    const fixture = await startInteractionServer({
      mode: "healthy",
      writeAllowed: true,
      coexistence: { state: "absent", writeAllowed: true },
      backups: [{ name: "synthetic.zip", file: "/synthetic/backups/synthetic.zip", kind: "manual", createdAt: new Date().toISOString(), size: 1024, verified: false }],
      verifyJobId: "verify-negative-A",
      verifyStateJobAfterPost: aRunning,
      backupStateFailures: 600,
      jobSequence: [aRunning, aDone],
    });
    let page = null;
    try {
      page = await openPage(browser, fixture.url + "/");
      await wait(2200);
      assert.equal(await clickBySelector(page, "[data-dshm-security-launcher]"), true);
      await wait(500);
      assert.equal(await clickBySelector(page, ".dshm-sec-tab:nth-child(2)"), true);
      await wait(300);
      assert.equal(await clickBySelector(page, ".dshm-sec-item.dshm-sec-selectable"), true);
      await wait(300);
      await evaluate(page, "(function(){var o=window.setTimeout;window.setTimeout=function(fn,d){return o(fn,d===1200?0:d);};})()");
      assert.equal(await clickVerify(page), true);
      const timeoutText = "已停止自动刷新；Host 任务可能仍在处理，请手动刷新状态。";
      let timedOut = false;
      const deadline = Date.now() + 60000;
      while (Date.now() < deadline) {
        await wait(200);
        const card = await readJobCard(page);
        if (card.text.indexOf("已停止自动刷新") !== -1) { timedOut = true; break; }
      }
      assert.equal(timedOut, true);
      assert.equal((await readJobCard(page)).text.split(timeoutText).length - 1, 1);
      fixture.server.control.useControl = true;

      // 不同的 done / failed / running 都不得覆盖 timeout A。
      for (const [label, bJob, marker] of [
        ["done", bDone, "B-DONE-MESSAGE"],
        ["failed", bFailed, "B-FAILED-ERROR"],
        ["running", bRunning, "B-RUNNING-STAGE"],
      ]) {
        fixture.server.control.stateJob = bJob;
        fixture.server.control.job = bJob;
        const stateBefore = fixture.server.requests.filter((item) => item.url === "/dshm-boot-rescue/state").length;
        assert.equal(await clickBySelector(page, "[data-role=backup-refresh]"), true);
        await wait(350);
        assert.ok(
          fixture.server.requests.filter((item) => item.url === "/dshm-boot-rescue/state").length > stateBefore,
          "timeout 负向刷新必须实际发出 /state 请求"
        );
        const card = await readJobCard(page);
        assert.match(card.text, /已停止自动刷新/, "B " + label + " 不得把任务改回 running/done");
        assert.equal(card.text.includes(marker), false, "B " + label + " 的文案不得显示");
        if (label === "running") assert.notEqual(card.pct, "66", "B running 的进度不得显示");
      }

      // 只有 A 的 running/done 才允许恢复。
      fixture.server.control.stateJob = aRunning;
      fixture.server.control.job = aRunning;
      assert.equal(await clickBySelector(page, "[data-role=backup-refresh]"), true);
      await wait(500);
      fixture.server.control.stateJob = aDone;
      fixture.server.control.job = aDone;
      let last = { text: "", pct: null };
      const finalDeadline = Date.now() + 60000;
      while (Date.now() < finalDeadline) {
        await wait(200);
        last = await readJobCard(page);
        if (last.text.indexOf("校验通过") !== -1) break;
      }
      assert.match(last.text, /校验通过/, "A 的 running→done 才允许恢复");
      assert.equal(last.text.includes("B-DONE-MESSAGE"), false);
      assert.equal(last.text.includes("B-FAILED-ERROR"), false);
      assert.equal(last.text.includes("B-RUNNING-STAGE"), false);
      // 终态后不得留下 /state ↔ /backup/api/state 的无限轮询。
      const pollsAfterDone = fixture.server.backupPolls();
      const statesAfterDone = fixture.server.requests.filter((item) => item.url === "/dshm-boot-rescue/state").length;
      await wait(1000);
      assert.ok(fixture.server.backupPolls() - pollsAfterDone <= 1, "终态后不得继续无限轮询");
      assert.ok(fixture.server.requests.filter((item) => item.url === "/dshm-boot-rescue/state").length - statesAfterDone <= 1, "终态后不得继续无限刷新");
    } finally {
      if (page) await closePage(page);
      await closeFixtureServer(fixture.server);
    }
  } finally {
    try { browser.ws.close(); } catch (_) { /* ignore */ }
    try { browserInfo.child.kill("SIGKILL"); } catch (_) { /* ignore */ }
    try { rmSync(browserInfo.userDataDir, { recursive: true, force: true }); } catch (_) { /* ignore */ }
  }
});


// ── r17: 跨版本恢复预览/确认失效/同版本预览/结果反馈 + 自动基线状态 ──
// 全部使用合成 fixture（合成备份名、合成路径、合成版本号）；不读取真实 sessions/attachments/
// profile/备份。断言只针对 DOM 元素/属性/文本，不匹配整段源码。
// 本机没有 Chromium，因此这些用例只写不跑：CHROME_BIN 未设置时一律 t.skip。

const R17_BACKUP_FILE = "/synthetic/backups/synthetic-cross.zip";
const R17_CROSS_DANGER_TEXT = "核心版本不一致，本次属于跨版本恢复，不属于同版本恢复。";
const R17_CROSS_SUCCESS_NOTICE = "跨版本恢复写入及文件复验成功。此结果不代表目标核心已通过兼容性验收。必须立即冷重启，并在重启后核对会话、工作区、附件和文件。";
const R17_CROSS_RISK_MARKERS = [
  "跨版本风险一：会话可能无法打开",
  "跨版本风险二：工作区信息可能无法识别",
  "跨版本风险三：附件引用关系可能失效",
  "跨版本风险四：不恢复插件程序与凭据",
  "跨版本风险五：文件复验成功不代表兼容性验收",
  "跨版本风险六：冷启动后可能出现数据缺失",
  "跨版本风险七：中途失败不保证完整回滚",
];

function r17VersionTuple(prefix) {
  return {
    coreVersion: prefix + "-core-AAAA",
    upstreamDshVersion: prefix + "-upstream-AAAA",
    sessionFormatVersion: prefix + "-session-AAAA",
    workspaceDomainVersion: prefix + "-workspace-AAAA",
  };
}

function r17CrossPreview(overrides = {}) {
  const preview = {
    file: R17_BACKUP_FILE,
    manifest: { kind: "manual", createdAt: "2026-12-04T00:00:00.000Z" },
    size: 2048,
    sha256: "d".repeat(64),
    counts: { sessions: 1, restorableSessions: 1, workspaces: 1, workspaceFiles: 2, attachments: 3 },
    targetFresh: true,
    canRestore: true,
    conflicts: [],
    restoreMode: "cross-version",
    versionLevel: "core-mismatch",
    crossVersionRequired: true,
    versions: {
      source: {
        coreVersion: "source-core-AAAA",
        upstreamDshVersion: "source-upstream-AAAA",
        sessionFormatVersion: "source-session-AAAA",
        workspaceDomainVersion: "source-workspace-AAAA",
      },
      target: {
        coreVersion: "target-core-BBBB",
        upstreamDshVersion: "target-upstream-BBBB",
        sessionFormatVersion: "target-session-BBBB",
        workspaceDomainVersion: "target-workspace-BBBB",
      },
    },
    crossVersionRisks: R17_CROSS_RISK_MARKERS.map(function (text) { return { text: text }; }),
    previewId: "preview-cross-1",
  };
  return Object.assign(preview, overrides || {});
}

function r17ExactPreview(overrides = {}) {
  const same = r17VersionTuple("same");
  const preview = {
    file: "/synthetic/backups/synthetic-exact.zip",
    manifest: { kind: "manual", createdAt: "2026-12-04T00:00:00.000Z" },
    size: 2048,
    sha256: "e".repeat(64),
    counts: { sessions: 1, restorableSessions: 1, workspaces: 1, workspaceFiles: 2, attachments: 3 },
    targetFresh: true,
    canRestore: true,
    conflicts: [],
    restoreMode: "exact",
    versionLevel: "exact",
    crossVersionRequired: false,
    versions: { source: Object.assign({}, same), target: Object.assign({}, same) },
    crossVersionRisks: [],
    previewId: "preview-exact-1",
  };
  return Object.assign(preview, overrides || {});
}

function r17BackupItem(overrides = {}) {
  return Object.assign({
    name: "synthetic-cross.zip",
    file: R17_BACKUP_FILE,
    kind: "manual",
    createdAt: "2026-12-04T00:00:00.000Z",
    size: 2048,
    verified: false,
  }, overrides || {});
}

/** 备份状态载荷：/state 的 backup 与 /backup/api/state 顶层同形，前端两种入口共用。 */
function r17BackupPayload(control, options) {
  return {
    ok: true,
    writeAllowed: true,
    backupDir: "/synthetic/backups",
    core: { coreVersion: "synthetic-core-1", nodeVersion: "22.17.0" },
    backups: control.backups,
    job: control.job || null,
    restoreWriteGate: { enabled: true, reason: "" },
    restore: { pendingRestart: control.restorePendingRestart === true, lastResult: control.restoreLast || null },
    coexistence: { state: "absent", writeAllowed: true },
    baselineConfig: control.baselineConfig || null,
    baseline: options.baseline || null,
    lastManual: null,
    emergency: null,
    hostFailureDiagnosis: control.hostFailureDiagnosis || null,
  };
}

function r17PageState(control, options) {
  const backup = r17BackupPayload(control, options);
  return {
    ok: true,
    version: "1.2.0",
    generatedAt: new Date().toISOString(),
    mode: "rows",
    writable: true,
    readOnlyReason: "",
    warning: "",
    rowsPath: "/synthetic/.dshm-plugin-rows.yml",
    profileDir: "/synthetic/profile",
    entries: [],
    rescueRows: [],
    counts: { entries: 0, actionable: 0, rescue: 0 },
    diagnostics: {},
    backup: backup,
    coexistence: backup.coexistence,
  };
}

/**
 * 复用现有 CDP/fixture 模式：合成健康页 + client.js + 可变的 Host 控制面。
 * control
 *   previews[]       每次 POST /backup/api/inspect 依序取一条（越界取最后一条），
 *                    便于“重预览后 previewId/版本字段变化”的确认失效场景。
 *   restoreLast      最近一次恢复结果（渲染结果反馈四支）。
 *   baselineConfig   buildState().baselineConfig 的合成值。
 *   hostFailureDiagnosis  宿主失败诊断卡片的合成值。
 */
function startRestoreFixtureServer(options = {}) {
  const requests = [];
  const posts = [];
  const control = {
    backups: Array.isArray(options.backups) ? options.backups : [],
    previews: Array.isArray(options.previews) ? options.previews : [],
    previewIndex: 0,
    inspectCount: 0,
    job: null,
    restoreLast: options.restoreLast || null,
    restorePendingRestart: options.restorePendingRestart === true,
    baselineConfig: options.baselineConfig || null,
    hostFailureDiagnosis: options.hostFailureDiagnosis || null,
  };
  const server = createServer((req, res) => {
    requests.push({ method: req.method, url: req.url });
    const url = new URL(req.url || "/", "http://127.0.0.1");
    const send = (value, status = 200) => {
      res.writeHead(status, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
      res.end(JSON.stringify(value));
    };
    const readBody = (done) => {
      const chunks = [];
      req.on("data", (chunk) => chunks.push(chunk));
      req.on("end", () => {
        let body = null;
        try {
          body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : null;
        } catch (error) {
          body = { __parseError: String(error && error.message ? error.message : error) };
        }
        done(body);
      });
    };
    if (url.pathname === "/client.js") {
      res.writeHead(200, { "content-type": "application/javascript; charset=utf-8" });
      res.end(CLIENT_JS);
      return;
    }
    if (url.pathname === "/") {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(interactionPageHtml("healthy"));
      return;
    }
    if (url.pathname === "/dshm-boot-rescue/health") {
      send({ ok: true, version: "1.2.0" });
      return;
    }
    if (url.pathname === "/dshm-boot-rescue/state") {
      send(r17PageState(control, options));
      return;
    }
    if (url.pathname === "/dshm-boot-rescue/backup/api/state") {
      send(r17BackupPayload(control, options));
      return;
    }
    if (url.pathname === "/dshm-boot-rescue/backup/api/inspect" && req.method === "POST") {
      readBody((body) => {
        posts.push({ path: url.pathname, body: body });
        control.inspectCount += 1;
        const source = control.previews.length
          ? control.previews[Math.min(control.previewIndex, control.previews.length - 1)]
          : null;
        control.previewIndex += 1;
        const previewId = source && source.previewId ? String(source.previewId) : "";
        const jobId = "inspect-synthetic-" + control.inspectCount;
        control.job = source
          ? {
              id: jobId,
              kind: "inspect",
              running: false,
              readOnly: true,
              phase: "done",
              percent: 100,
              message: "预览完成",
              result: { preview: source, previewId: previewId },
            }
          : null;
        send({ ok: true, jobId: jobId, poll: "state" }, 202);
      });
      return;
    }
    if (url.pathname === "/dshm-boot-rescue/backup/api/restore" && req.method === "POST") {
      readBody((body) => {
        posts.push({ path: url.pathname, body: body });
        control.job = { id: "restore-synthetic", kind: "restore", running: false, phase: "done", percent: 100, message: "恢复完成" };
        send({ ok: true, jobId: "restore-synthetic" }, 202);
      });
      return;
    }
    if (url.pathname === "/dshm-boot-rescue/backup/api/backup" && req.method === "POST") {
      readBody((body) => {
        posts.push({ path: url.pathname, body: body });
        send({ ok: true, jobId: "backup-synthetic" });
      });
      return;
    }
    if (url.pathname === "/dshm-boot-rescue/backup/api/emergency" && req.method === "POST") {
      readBody((body) => {
        posts.push({ path: url.pathname, body: body });
        send({ ok: true, started: true, jobId: "emergency-synthetic" });
      });
      return;
    }
    send({ ok: false, error: "not found" }, 404);
  });
  server.requests = requests;
  server.posts = posts;
  server.control = control;
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve({
    server: server,
    url: "http://127.0.0.1:" + server.address().port,
    requests: requests,
    posts: posts,
    control: control,
  })));
}

async function withR17Chromium(t, label, run) {
  if (!CHROME_BIN) { t.skip("CHROMIUM_BIN 未设置：本机无真实 Chromium，未执行 " + label); return; }
  const browserInfo = await launchChromium();
  if (!browserInfo) { t.skip("Chromium unavailable"); return; }
  const browser = createCdpClient(browserInfo.wsUrl);
  await browser.ready;
  try {
    await run(browser);
  } finally {
    try { browser.ws.close(); } catch (_) { /* ignore */ }
    try { browserInfo.child.kill("SIGKILL"); } catch (_) { /* ignore */ }
    try { rmSync(browserInfo.userDataDir, { recursive: true, force: true }); } catch (_) { /* ignore */ }
  }
}

async function openR17BackupPanel(browser, fixture) {
  const page = await openPage(browser, fixture.url + "/");
  await wait(2200);
  assert.equal(await clickBySelector(page, "[data-dshm-security-launcher]"), true, "健康页必须出现安全中心启动器");
  await wait(500);
  assert.equal(await clickBySelector(page, ".dshm-sec-tab:nth-child(2)"), true, "必须能打开备份/恢复页");
  await wait(400);
  return page;
}

function clickButtonWithText(page, text) {
  return evaluate(page, "(function(){var list=[].slice.call(document.querySelectorAll('button'));for(var i=0;i<list.length;i+=1){if(list[i].textContent.trim()===" + JSON.stringify(text) + "){list[i].click();return true;}}return false;})()");
}

async function readButtonWithText(page, text) {
  const raw = await evaluate(page, "(function(){var list=[].slice.call(document.querySelectorAll('button'));for(var i=0;i<list.length;i+=1){if(list[i].textContent.trim()===" + JSON.stringify(text) + ")return JSON.stringify({disabled:list[i].disabled===true,text:list[i].textContent.trim()});}return null;})()");
  return raw ? JSON.parse(raw) : null;
}

function clickCrossAck(page) {
  return evaluate(page, "(function(){var a=document.querySelector('[data-act=cross-version-ack]');if(!a)return false;a.click();return true;})()");
}

async function readCrossPreviewDom(page) {
  const raw = await evaluate(page,
    "(function(){" +
      "var danger=document.querySelector('[data-role=cross-version-danger]');" +
      "var versions=document.querySelector('[data-role=cross-version-versions]');" +
      "var risks=document.querySelector('[data-role=cross-version-risks]');" +
      "var ack=document.querySelector('[data-act=cross-version-ack]');" +
      "return JSON.stringify({" +
        "danger:danger?danger.textContent:null," +
        "versionText:versions?versions.textContent:''," +
        "versionRows:versions?versions.querySelectorAll('.dshm-sec-sub').length:0," +
        "riskCount:risks?risks.querySelectorAll('.dshm-sec-sub').length:0," +
        "riskText:risks?risks.textContent:''," +
        "ackExists:!!ack," +
        "ackChecked:ack?ack.checked===true:null" +
      "});" +
    "})()");
  return raw ? JSON.parse(raw) : null;
}

function readSelectorText(page, selector) {
  return evaluate(page, "(function(){var n=document.querySelector(" + JSON.stringify(selector) + ");return n?n.textContent:'';})()");
}

function r17PanelText(page) {
  return evaluate(page, "(function(){var n=document.querySelector('.dshm-sec-panel');return n?n.textContent:'';})()");
}

async function waitForSelector(page, selector, timeoutMs) {
  const deadline = Date.now() + (timeoutMs || 8000);
  while (Date.now() < deadline) {
    const found = await evaluate(page, "(function(){return !!document.querySelector(" + JSON.stringify(selector) + ");})()");
    if (found) return true;
    await wait(120);
  }
  return false;
}

async function waitForPanelText(page, needle, timeoutMs) {
  const deadline = Date.now() + (timeoutMs || 8000);
  let text = "";
  while (Date.now() < deadline) {
    text = String(await r17PanelText(page));
    if (text.indexOf(needle) !== -1) return text;
    await wait(120);
  }
  return text;
}

function r17RestorePosts(fixture) {
  return fixture.posts.filter((item) => item.path === "/dshm-boot-rescue/backup/api/restore");
}

test("r17 跨版本预览：危险提示、四项版本对照、7 条风险与二次确认", { timeout: 240000 }, async (t) => {
  await withR17Chromium(t, "r17 跨版本预览测试", async (browser) => {
    const fixture = await startRestoreFixtureServer({
      backups: [r17BackupItem()],
      previews: [r17CrossPreview()],
    });
    let page = null;
    try {
      page = await openR17BackupPanel(browser, fixture);
      assert.equal(await clickButtonWithText(page, "预览"), true, "备份列表必须有预览入口");
      assert.equal(await waitForSelector(page, "[data-role=cross-version-danger]", 15000), true, "跨版本预览必须出现危险提示");
      const dom = await readCrossPreviewDom(page);
      assert.equal(dom.danger, R17_CROSS_DANGER_TEXT, "危险提示必须是固定原文");
      assert.equal(dom.versionRows, 4, "版本对照必须四项");
      assert.ok(dom.versionText.indexOf("版本对照（来源 → 目标）") !== -1, "版本对照卡片必须有标题");
      assert.ok(dom.versionText.indexOf("核心版本：source-core-AAAA → target-core-BBBB") !== -1, "核心版本对照");
      assert.ok(dom.versionText.indexOf("上游 DSH 版本：source-upstream-AAAA → target-upstream-BBBB") !== -1, "上游 DSH 版本对照");
      assert.ok(dom.versionText.indexOf("会话格式版本：source-session-AAAA → target-session-BBBB") !== -1, "会话格式版本对照");
      assert.ok(dom.versionText.indexOf("工作区格式版本：source-workspace-AAAA → target-workspace-BBBB") !== -1, "工作区格式版本对照");
      assert.equal(dom.riskCount, 7, "必须渲染全部 7 条跨版本风险");
      for (const marker of R17_CROSS_RISK_MARKERS) {
        assert.ok(dom.riskText.indexOf(marker) !== -1, "缺少风险：" + marker);
      }
      assert.equal(dom.ackExists, true, "必须存在跨版本风险复选框");
      assert.equal(dom.ackChecked, false, "复选框默认必须未勾选");
      const confirmBefore = await readButtonWithText(page, "确认跨版本恢复");
      assert.ok(confirmBefore, "必须存在跨版本确认按钮");
      assert.equal(confirmBefore.disabled, true, "未勾选风险时确认按钮必须 disabled");
      await clickButtonWithText(page, "确认跨版本恢复");
      await wait(400);
      assert.equal(r17RestorePosts(fixture).length, 0, "未勾选时点击确认不得 POST");
      // 勾选后才允许第一次点击（arm），第二次点击才真正提交。
      assert.equal(await clickCrossAck(page), true, "必须能勾选跨版本风险");
      await wait(300);
      const armedFalse = await readButtonWithText(page, "确认跨版本恢复");
      assert.ok(armedFalse, "勾选后确认按钮文案应保持“确认跨版本恢复”");
      assert.equal(armedFalse.disabled, false, "勾选风险后确认按钮必须可用");
      assert.equal(await clickButtonWithText(page, "确认跨版本恢复"), true);
      await wait(300);
      assert.equal(r17RestorePosts(fixture).length, 0, "第一次点击只 arm，不得 POST");
      const armedTrue = await readButtonWithText(page, "再次点击确认恢复");
      assert.ok(armedTrue, "第一次点击后按钮文案必须变为“再次点击确认恢复”");
      assert.equal(armedTrue.disabled, false, "二次确认按钮必须可用");
      assert.equal(await clickButtonWithText(page, "再次点击确认恢复"), true);
      await wait(800);
      const restorePosts = r17RestorePosts(fixture);
      assert.equal(restorePosts.length, 1, "第二次点击必须且只 POST 一次");
      assert.deepEqual(restorePosts[0].body, {
        confirm: true,
        previewId: "preview-cross-1",
        crossVersionConfirm: true,
      }, "跨版本恢复请求体必须显式带 confirm 与 crossVersionConfirm");
    } finally {
      if (page) await closePage(page);
      await closeFixtureServer(fixture.server);
    }
  });
});

test("r17 跨版本确认失效：previewId/版本字段变化后必须重新勾选并二次点击", { timeout: 240000 }, async (t) => {
  await withR17Chromium(t, "r17 跨版本确认失效测试", async (browser) => {
    // 第二次预览由 fixture 返回不同 previewId + 不同版本元组，模拟“换备份/重预览/版本变化”。
    const secondPreview = r17CrossPreview({
      previewId: "preview-cross-2",
      versions: {
        source: {
          coreVersion: "source-core-AAAA",
          upstreamDshVersion: "source-upstream-AAAA",
          sessionFormatVersion: "source-session-AAAA",
          workspaceDomainVersion: "source-workspace-AAAA",
        },
        target: {
          coreVersion: "target-core-CCCC",
          upstreamDshVersion: "target-upstream-CCCC",
          sessionFormatVersion: "target-session-CCCC",
          workspaceDomainVersion: "target-workspace-CCCC",
        },
      },
    });
    const fixture = await startRestoreFixtureServer({
      backups: [r17BackupItem()],
      previews: [r17CrossPreview(), secondPreview],
    });
    let page = null;
    try {
      page = await openR17BackupPanel(browser, fixture);
      assert.equal(await clickButtonWithText(page, "预览"), true);
      assert.equal(await waitForSelector(page, "[data-role=cross-version-danger]", 15000), true);
      assert.equal(await clickCrossAck(page), true, "必须能勾选跨版本风险");
      await wait(300);
      assert.equal(await clickButtonWithText(page, "确认跨版本恢复"), true);
      await wait(300);
      assert.ok(await readButtonWithText(page, "再次点击确认恢复"), "第一次点击后应进入二次确认状态");
      assert.equal(r17RestorePosts(fixture).length, 0, "arm 阶段不得 POST");
      // 回到列表后重新预览：fixture 返回新的 previewId/版本元组。
      assert.equal(await clickButtonWithText(page, "返回备份列表"), true, "预览页必须有返回备份列表按钮");
      await wait(400);
      assert.equal(await evaluate(page, "document.querySelectorAll('[data-role=cross-version-danger]').length"), 0, "返回列表后不应残留预览视图");
      assert.ok(await readButtonWithText(page, "预览"), "返回列表后必须能再次预览");
      assert.equal(await clickButtonWithText(page, "预览"), true);
      assert.equal(await waitForSelector(page, "[data-role=cross-version-danger]", 15000), true, "第二次预览必须重新进入跨版本预览");
      const dom = await readCrossPreviewDom(page);
      assert.ok(dom.versionText.indexOf("target-workspace-CCCC") !== -1, "第二次预览必须显示新的版本元组");
      assert.equal(dom.ackChecked, false, "previewId/版本变化后复选框必须回到未勾选");
      const confirmAfterChange = await readButtonWithText(page, "确认跨版本恢复");
      assert.ok(confirmAfterChange, "确认按钮必须存在");
      assert.equal(confirmAfterChange.disabled, true, "确认已失效时必须重新勾选才能提交");
      await clickButtonWithText(page, "确认跨版本恢复");
      await wait(400);
      assert.equal(r17RestorePosts(fixture).length, 0, "确认失效后点击不得 POST");
      // 重新勾选 + 再次二次点击，请求体必须绑定新的 previewId。
      assert.equal(await clickCrossAck(page), true);
      await wait(300);
      assert.equal(await clickButtonWithText(page, "确认跨版本恢复"), true);
      await wait(300);
      assert.equal(r17RestorePosts(fixture).length, 0, "重新勾选后的第一次点击仍只 arm");
      assert.ok(await readButtonWithText(page, "再次点击确认恢复"));
      assert.equal(await clickButtonWithText(page, "再次点击确认恢复"), true);
      await wait(800);
      const restorePosts = r17RestorePosts(fixture);
      assert.equal(restorePosts.length, 1, "重新确认后必须且只 POST 一次");
      assert.deepEqual(restorePosts[0].body, {
        confirm: true,
        previewId: "preview-cross-2",
        crossVersionConfirm: true,
      }, "重新确认必须绑定新的 previewId");
    } finally {
      if (page) await closePage(page);
      await closeFixtureServer(fixture.server);
    }
  });
});

test("r17 同版本预览：不出现危险提示且请求体不含 crossVersionConfirm", { timeout: 180000 }, async (t) => {
  await withR17Chromium(t, "r17 同版本预览测试", async (browser) => {
    const fixture = await startRestoreFixtureServer({
      backups: [r17BackupItem({ name: "synthetic-exact.zip", file: "/synthetic/backups/synthetic-exact.zip" })],
      previews: [r17ExactPreview()],
    });
    let page = null;
    try {
      page = await openR17BackupPanel(browser, fixture);
      assert.equal(await clickButtonWithText(page, "预览"), true);
      assert.equal(await waitForSelector(page, "[data-role=job-card]", 15000), true, "预览任务应出现任务卡片");
      assert.equal(await waitForSelector(page, "button.dshm-sec-btn-danger", 15000), true, "同版本预览也必须能进入恢复确认");
      const dom = await readCrossPreviewDom(page);
      assert.equal(dom.danger, null, "同版本预览不得出现跨版本危险提示");
      assert.equal(dom.ackExists, false, "同版本预览不得出现跨版本风险复选框");
      assert.equal(await evaluate(page, "document.querySelectorAll('[data-role=cross-version-risks]').length"), 0, "同版本预览不得出现跨版本风险列表");
      assert.equal(await evaluate(page, "document.querySelectorAll('[data-role=cross-version-versions]').length"), 0, "同版本预览不得出现跨版本版本对照");
      const confirm = await readButtonWithText(page, "确认恢复");
      assert.ok(confirm, "同版本预览必须存在确认恢复按钮");
      assert.equal(confirm.disabled, false, "同版本预览确认按钮必须可用");
      assert.equal(await clickButtonWithText(page, "确认恢复"), true);
      await wait(300);
      assert.equal(r17RestorePosts(fixture).length, 0, "同版本第一次点击只 arm");
      assert.ok(await readButtonWithText(page, "再次点击确认恢复"));
      assert.equal(await clickButtonWithText(page, "再次点击确认恢复"), true);
      await wait(800);
      const restorePosts = r17RestorePosts(fixture);
      assert.equal(restorePosts.length, 1, "同版本恢复必须且只 POST 一次");
      assert.equal(Object.prototype.hasOwnProperty.call(restorePosts[0].body, "crossVersionConfirm"), false, "同版本请求体不得包含 crossVersionConfirm");
      assert.deepEqual(restorePosts[0].body, { confirm: true, previewId: "preview-exact-1" }, "同版本请求体只带 confirm 与 previewId");
    } finally {
      if (page) await closePage(page);
      await closeFixtureServer(fixture.server);
    }
  });
});

test("r17 恢复结果四支反馈：成功跨版本提示 / 未写入 / 已回滚 / 回滚未完成", { timeout: 240000 }, async (t) => {
  await withR17Chromium(t, "r17 恢复结果反馈测试", async (browser) => {
    const fixture = await startRestoreFixtureServer({
      backups: [r17BackupItem()],
      restoreLast: {
        ok: true,
        restoreMode: "cross-version",
        crossVersion: true,
        needsColdRestart: true,
        counts: { sessions: 2, workspaces: 1, workspaceFiles: 3, attachments: 4 },
        crossVersionNotice: R17_CROSS_SUCCESS_NOTICE,
      },
    });
    let page = null;
    try {
      page = await openR17BackupPanel(browser, fixture);
      let text = await waitForPanelText(page, "最近一次恢复结果", 10000);
      assert.ok(text.indexOf("最近一次恢复结果") !== -1, "成功结果必须显示恢复结果卡片");
      assert.ok(text.indexOf(R17_CROSS_SUCCESS_NOTICE) !== -1, "成功结果必须显示跨版本提示原文");
      assert.match(text, /必须立即冷重启/);
      assert.ok(text.indexOf("恢复已完成") !== -1, "成功分支允许显示恢复已完成");
      // 分支二：ok:false + noTargetChanges（未写目标）
      fixture.control.restoreLast = {
        ok: false,
        code: "SYNTHETIC_NO_TARGET_CHANGES",
        error: "合成失败：未写目标",
        noTargetChanges: true,
        rolledBack: false,
      };
      assert.equal(await clickBySelector(page, "[data-role=backup-refresh]"), true);
      text = await waitForPanelText(page, "未写入目标", 10000);
      assert.match(text, /恢复失败/);
      assert.ok(text.indexOf("未写入目标") !== -1, "必须明确未写入目标");
      assert.equal(text.indexOf("恢复已完成"), -1, "ok!==true 时页面不得出现“恢复已完成”");
      // 分支三：ok:false + rolledBack:true（已完整回滚）
      fixture.control.restoreLast = {
        ok: false,
        code: "SYNTHETIC_ROLLED_BACK",
        error: "合成失败：已回滚",
        rolledBack: true,
        noTargetChanges: false,
      };
      assert.equal(await clickBySelector(page, "[data-role=backup-refresh]"), true);
      text = await waitForPanelText(page, "已完整回滚", 10000);
      assert.match(text, /恢复失败/);
      assert.ok(text.indexOf("已完整回滚") !== -1, "必须明确已完整回滚");
      assert.equal(text.indexOf("恢复已完成"), -1, "已回滚的失败分支不得出现“恢复已完成”");
      // 分支四：ok:false + 回滚未完成（rollbackFailures/registrySnapshotPath/needsColdRestart）
      fixture.control.restoreLast = {
        ok: false,
        code: "SYNTHETIC_ROLLBACK_INCOMPLETE",
        error: "合成失败：回滚未完成",
        rolledBack: false,
        noTargetChanges: false,
        rollbackFailures: [{ path: "/synthetic/target/sessions/synthetic-a.jsonl", error: "synthetic unlink denied" }],
        registrySnapshotPath: "/synthetic/registry-snapshot.json",
        needsColdRestart: true,
      };
      assert.equal(await clickBySelector(page, "[data-role=backup-refresh]"), true);
      text = await waitForPanelText(page, "回滚未完成", 10000);
      assert.match(text, /恢复失败/);
      assert.ok(text.indexOf("回滚未完成") !== -1, "必须明确回滚未完成");
      assert.ok(text.indexOf("/synthetic/target/sessions/synthetic-a.jsonl") !== -1, "必须列出回滚失败路径");
      assert.ok(text.indexOf("synthetic unlink denied") !== -1, "必须显示回滚失败原因");
      assert.ok(text.indexOf("/synthetic/registry-snapshot.json") !== -1, "必须显示恢复前 registry 快照路径");
      assert.match(text, /必须立即冷重启/);
      assert.equal(text.indexOf("恢复已完成"), -1, "回滚未完成时不得出现“恢复已完成”");
    } finally {
      if (page) await closePage(page);
      await closeFixtureServer(fixture.server);
    }
  });
});

test("r17 自动基线状态与触发来源：关闭默认/明确开启/历史备份未记录", { timeout: 180000 }, async (t) => {
  await withR17Chromium(t, "r17 自动基线状态测试", async (browser) => {
    const fixture = await startRestoreFixtureServer({
      backups: [r17BackupItem({ name: "synthetic-history.zip", file: "/synthetic/backups/synthetic-history.zip" })],
      baselineConfig: {
        enabled: false,
        explicitlyEnabled: false,
        delayMs: 60000,
        minIntervalMs: 3600000,
        sourcePresent: true,
        autoWritePaused: false,
        lastTriggerSource: "",
        lastTriggerAt: null,
      },
      hostFailureDiagnosis: {
        decision: "diagnostic-only",
        reason: "synthetic no-fiber",
        noFiberEntries: [{ name: "synthetic-plugin", state: 0 }],
      },
    });
    let page = null;
    try {
      page = await openR17BackupPanel(browser, fixture);
      let text = await waitForPanelText(page, "关闭（默认）", 10000);
      const baselineCard = await readSelectorText(page, "[data-role=baseline-status]");
      assert.equal(await evaluate(page, "document.querySelectorAll('[data-role=baseline-status]').length"), 1, "必须存在自动基线状态卡片");
      assert.ok(baselineCard.indexOf("关闭（默认）") !== -1, "默认必须显示关闭（默认）");
      assert.equal(baselineCard.indexOf("将在启动后自动备份"), -1, "关闭时不得暗示将在启动后自动备份");
      assert.ok(text.indexOf("历史备份，来源未记录") !== -1, "无 triggerSource 的历史备份必须显示来源未记录");
      // 宿主失败诊断：no-fiber 只诊断、不触发自动抢备。
      const diagText = await readSelectorText(page, "[data-role=host-failure-diagnosis]");
      assert.equal(await evaluate(page, "document.querySelectorAll('[data-role=host-failure-diagnosis]').length"), 1, "必须存在宿主失败诊断卡片");
      assert.ok(diagText.indexOf("仅诊断（no-fiber 不触发自动异常抢备）") !== -1, "no-fiber 必须显示仅诊断");
      assert.ok(diagText.indexOf("synthetic no-fiber") !== -1, "必须显示诊断原因");
      // 明确开启：显示延迟/间隔与最近来源。
      fixture.control.baselineConfig = {
        enabled: true,
        explicitlyEnabled: true,
        delayMs: 60000,
        minIntervalMs: 3600000,
        sourcePresent: true,
        autoWritePaused: false,
        lastTriggerSource: "startup-baseline",
        lastTriggerAt: "2026-12-04T00:00:00.000Z",
      };
      assert.equal(await clickBySelector(page, "[data-role=backup-refresh]"), true);
      text = await waitForPanelText(page, "已明确开启", 10000);
      const enabledCard = await readSelectorText(page, "[data-role=baseline-status]");
      assert.ok(enabledCard.indexOf("已明确开启") !== -1, "enabled:true 必须显示已明确开启");
      assert.ok(enabledCard.indexOf("启动后延迟 1 分钟") !== -1, "必须显示启动后延迟");
      assert.ok(enabledCard.indexOf("最小间隔 1 小时") !== -1, "必须显示最小间隔");
      assert.ok(enabledCard.indexOf("来源：启动自动基线") !== -1, "必须显示最近一次自动基线来源");
      assert.equal(enabledCard.indexOf("将在启动后自动备份"), -1);
    } finally {
      if (page) await closePage(page);
      await closeFixtureServer(fixture.server);
    }
  });
});
