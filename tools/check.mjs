// 版本：1.2.0（r17 候选）。
// 状态：本机无 Node/Chromium，本检查、Node 测试、Chromium 测试与 npm pack 均未在本机
// 执行；r17 真机验收尚未执行；跨版本恢复、完整真实救援/备份/恢复链、手机与平板未验收。
// 可见证据只有 Python 静态检查与代码审查；r16 的历史结果不能算 r17 通过。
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
  record("package.json", pkg.name === "dshm-boot-rescue" && pkg.version === "1.2.0");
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

// ── r17：跨版本恢复 / 自动基线 / 触发来源 / no-fiber 结构检查 ─────────────
// 本机无 Node，以上检查无法执行；代码只在评审/外部桌面环境运行，不得声称本机通过。
const fmt = read("lib/format.js");
const restore = read("lib/restore.js");
const allRuntime = listLib().map((file) => read(join("lib", file))).join("\n");

record(
  "r17 version classification",
  ["RESTORE_MODE_EXACT", "RESTORE_MODE_CROSS_VERSION", "RESTORE_VERSION_FIELDS",
    "CROSS_VERSION_RISK_ITEMS", "versionTupleOf", "diffVersionTuples"]
    .every((token) => fmt.includes(token)),
);
record(
  "r17 four version fields",
  ["coreVersion", "upstreamDshVersion", "sessionFormatVersion", "workspaceDomainVersion"]
    .every((field) => fmt.includes('"' + field + '"')),
);
record("r17 no core-mismatch rejection code", !allRuntime.includes("BACKUP_CORE_MISMATCH"));
record(
  "r17 preview fail-closed codes",
  restore.includes("BACKUP_VERSION_UNKNOWN") &&
    restore.includes("BACKUP_FORMAT_INCOMPATIBLE") &&
    restore.includes("CROSS_VERSION_CONFIRM_REQUIRED") &&
    restore.includes("crossVersionAllowed !== true"),
);
record(
  "r17 execute confirm and version recheck",
  restore.includes("crossVersionConfirm !== true") &&
    restore.includes("RESTORE_VERSION_CHANGED") &&
    restore.includes("diffVersionTuples(frozenTuple, tupleNow)"),
);
record(
  "r17 http cross confirm",
  backup.includes("restoreBody.crossVersionConfirm === true") &&
    backup.includes("CROSS_VERSION_CONFIRM_REQUIRED") &&
    backup.includes("restoreBody.confirm !== true"),
);
record(
  "r17 public backup manual only",
  backup.includes("BACKUP_KIND_NOT_ALLOWED") && backup.includes('"CONFIRM_REQUIRED"'),
);
record(
  "r17 emergency origin",
  backup.includes("INVALID_ORIGIN") && backup.includes('"failure-page"') && backup.includes("USER_EMERGENCY_NORMAL"),
);
record(
  "r17 baseline default off",
  backup.includes("baseline: { enabled: false,") &&
    backup.includes("config.baseline.enabled = raw.baseline.enabled === true;") &&
    backup.includes("runtime.config.baseline.enabled !== true"),
);
record(
  "r17 trigger sources",
  ["user-manual", "startup-baseline", "host-loader-failure", "user-emergency-normal", "user-emergency-failure-page"]
    .every((value) => backup.includes('"' + value + '"')),
);
record(
  "r17 no-fiber diagnostic only",
  backup.includes("fiberState === 3") &&
    backup.includes('decision: "diagnostic-only"') &&
    backup.includes("noFiberCount"),
);
record(
  "r17 client cross-version danger + ack + confirm payload",
  client.includes("核心版本不一致，本次属于跨版本恢复，不属于同版本恢复。") &&
    client.includes("我已阅读并理解上述跨版本风险") &&
    client.includes("restorePayload.crossVersionConfirm = true;"),
);
record(
  "r17 client failure branches",
  client.includes("未写入目标：本次恢复失败") &&
    client.includes("已完整回滚：本次恢复失败") &&
    client.includes("回滚未完成：目标可能已被部分修改"),
);
record(
  "r17 no allowVersionMismatch/requiresVersionConfirm field",
  !/(?:\.\s*allowVersionMismatch\b|\ballowVersionMismatch\s*[:=!])/.test(restore + backup) &&
    !/(?:\.\s*requiresVersionConfirm\b|\brequiresVersionConfirm\s*[:=!])/.test(restore + backup),
);

const failed = results.filter((item) => !item.ok);
for (const item of results) {
  if (!item.ok) console.error("FAIL", item.name, item.detail);
}
console.log("SUMMARY:", results.length - failed.length, "pass,", failed.length, "fail");
process.exitCode = failed.length > 0 ? 1 : 0;
