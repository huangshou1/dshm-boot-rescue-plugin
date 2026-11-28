// 状态：r16 本机无 Node/Chromium，本检查、Node 105 项、Chromium 16 组和恢复开放路径
// 均未在本机执行；r15 外部结果只能作为基线，不能算 r16 通过。
// 真机恢复写入、救援/回滚和完整恢复链仍未验收。
// 与 tools/check_static.py 做同类结构检查；两者不互相替代。
import { readFileSync, readdirSync, existsSync, statSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const read = (rel) => readFileSync(join(root, rel), "utf8");
const results = [];
const record = (name, ok, detail = "") => results.push({ name, ok, detail });

function listLib() {
  return readdirSync(join(root, "lib")).filter((item) => item.endsWith(".js"));
}

try {
  const pkg = JSON.parse(read("package.json"));
  record("package.json", pkg.name === "dshm-boot-rescue" && pkg.version === "1.1.0");
  record("zero dependencies", JSON.stringify(pkg.dependencies || {}) === "{}");
  record("no dsh.client", !Object.prototype.hasOwnProperty.call(pkg.dsh || {}, "client"));
  record("bundle patch", (pkg.dsh || {}).bundle?.patch === "./cordis.patch.yml");
  record("files exist", (pkg.files || []).every((file) => existsSync(join(root, file))));
} catch (error) {
  record("package.json", false, String(error));
}

for (const file of listLib()) {
  const text = read(join("lib", file));
  record("no static inject: " + file, !/^\s*export\s+const\s+inject\s*=/m.test(text) && !/^\s*static\s+inject\s*=/m.test(text));
  record("no incident service: " + file, !text.includes("@deepseek-ai/dsh-client-connection"));
  for (const [label, pattern] of [
    ["child_process", /child_process/],
    ["worker_threads", /node:worker_threads/],
    ["new Worker", /new\s+Worker\b/],
    ["WebAssembly", /WebAssembly/],
    ["spawn", /(?<![.\w])spawn\s*\(/],
    ["fork", /(?<![.\w])fork\s*\(/],
    ["os.homedir", /os\.homedir\s*\(/],
    ["setInterval", /setInterval\s*\(/],
  ]) {
    record("no " + label + ": " + file, !pattern.test(text));
  }
  for (const token of ["/data/" + "storage", "/storage/" + "Users", ":" + "3080", ":" + "3120"]) {
    record("no hardcoded " + token + ": " + file, !text.includes(token));
  }
}

const client = read("lib/client.js");
record("client single-file", !client.includes("__ModuleLoader__") && !/^\s*(?:import|export)\s+/m.test(client));
record("client has idempotent guards", client.includes("__DSHM_BOOT_RESCUE__") && client.includes("__DSHM_SECURITY_PANEL__"));

const rescue = read("lib/rescue.js");
const backup = read("lib/backup-service.js");
record("merged route prefix", /const ROUTE_PATH = "\/dshm-boot-rescue"/.test(rescue));
record("backup subroute", backup.includes('subpath.indexOf("/backup")'));
record("no old backup route", !rescue.includes('"/dshm-backup"') && !backup.includes('"/dshm-backup"'));
record("coexistence policy", existsSync(join(root, "lib", "coexistence-policy.json")));
record("rescue security checks", rescue.includes("assertMutationRequest") && rescue.includes("sec-fetch-site"));
record("restore preview gate", backup.includes("PREVIEW_EXPIRED") && backup.includes("restoreBody.confirm !== true"));

const failed = results.filter((item) => !item.ok);
for (const item of results) {
  if (!item.ok) console.error("FAIL", item.name, item.detail);
}
console.log("SUMMARY:", results.length - failed.length, "pass,", failed.length, "fail");
process.exitCode = failed.length > 0 ? 1 : 0;
