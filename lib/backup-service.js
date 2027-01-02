// dshm-boot-rescue v1.8.3 — 备份/恢复/原生恢复模式 Host 服务。
//
// 运行目标：DSHM（HarmonyOS 端 DeepSeek Harness）宿主 node 进程内的第三方插件。
// 形态约束：
//   · 纯宿主插件，无 cordis client 半身；UI 由 webServer.tapIndex 注入单文件
//     lib/client.js 提供（失败页也会执行，因此 Host 活着时仍能备份/查看）；
//   · 零静态 inject：webServer/loader 全部 ctx.get 判空 + internal/service 事件 +
//     定时重试兜底；拿不到服务只降级写日志，绝不让宿主进入 pending；
//   · 所有 HTTP 写接口自行校验回环 Host/Origin/Sec-Fetch-Site/content-type/body 上限；
//   · 备份/恢复任务单实例串行（文件锁 + 内存 job 状态），失败如实上报。
//
// 合并版：本模块只提供备份/恢复服务与 /backup/api/* 子路由；路由注册、tapIndex
// 与统一状态由 lib/index.js + lib/rescue.js 负责。

import { existsSync, readFileSync } from "node:fs";
import { lstat, readdir, readFile, stat } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import * as fmt from "./format.js";
import * as util from "./util.js";
import { readZipEntry } from "./zip.js";
import { createBackup, verifyBackupFile, rotateBackups, cleanupBackups, readBackupHealth, scanSessionArtifacts, deleteBackup, findChainDependents, deleteChain, truncateChain, migrateFlatChain, migrateAllFlatChains, recoverLayoutTransactions, pendingLayoutTransactionNames, rebuildChainIndex } from "./backup.js";
import { inspectBackup, executeRestore } from "./restore.js";
import { materializeLoaderEntries } from "./coexistence.js";
import { assertReadRequest, hostHeaderIsLoopback } from "./rescue.js";
import * as recoveryMode from "./recovery-mode.js";

export const name = "dshm-backup";
export const version = readOwnVersion();

function readOwnVersion() {
  try {
    var manifest = JSON.parse(readFileSync(fileURLToPath(new URL("../package.json", import.meta.url)), "utf8"));
    return typeof manifest.version === "string" && manifest.version.length > 0 ? manifest.version : "0.0.0";
  } catch (_) {
    return "0.0.0";
  }
}

const SERVICE_WAIT_MS = 1000;
const SERVICE_WAIT_TRIES = 30;
const JOB_POLL_NOTE = "任务状态通过 GET /dshm-boot-rescue/backup/api/state 轮询";
const MAX_BODY_BYTES = 64 * 1024;
const PREVIEW_TTL_MS = 30 * 60 * 1000;
const RECOVERY_PREVIEW_TTL_MS = 5 * 60 * 1000;
const RECOVERY_PREVIEWS = new WeakMap();
// r19.15：启动后重型后台任务让位于救援首页；先保证救援界面与任务轮询可用，再做失败扫描/启动补备。
const STARTUP_FAILURE_SCAN_DELAY_MS = 25000;
// ── 恢复写入安全闸门 ───────────────────────────────────────────────────────
// r16 按产品决定开放恢复写入，但开放不等于放松校验：前端按钮仍要求
// 有效预览、exact 核心版本、全新目标、无冲突且无其他任务；服务端
// /backup/api/restore 会独立重做预览、确认、版本、目标、文件身份、staging、
// journal、回滚和写后复验检查。此处保留常量作为显式总开关和可审计状态。
const RESTORE_WRITE_GATE = Object.freeze({
  enabled: true,
  reason: "r17 恢复写入已开放；仅允许有效预览、全新目标、exact 或经服务端独立校验的跨版本显式确认。",
});
// ── 备份触发来源（服务端唯一事实）──────────────────────────────────────────
// 只允许下列常量；公开 HTTP 接口不得提交任意来源字符串。
export const TRIGGER_SOURCES = Object.freeze({
  USER_MANUAL: "user-manual",
  STARTUP_BASELINE: "startup-baseline",
  ANSWER_COMPLETE: "answer-complete",
  STARTUP_CATCHUP: "startup-catchup",
  HOST_LOADER_FAILURE: "host-loader-failure",
  USER_EMERGENCY_NORMAL: "user-emergency-normal",
  USER_EMERGENCY_FAILURE_PAGE: "user-emergency-failure-page",
  RESTORE_PRE_SNAPSHOT: "restore-pre-snapshot",
});
const TRIGGER_SOURCE_VALUES = [
  TRIGGER_SOURCES.USER_MANUAL,
  TRIGGER_SOURCES.STARTUP_BASELINE,
  TRIGGER_SOURCES.ANSWER_COMPLETE,
  TRIGGER_SOURCES.STARTUP_CATCHUP,
  TRIGGER_SOURCES.HOST_LOADER_FAILURE,
  TRIGGER_SOURCES.USER_EMERGENCY_NORMAL,
  TRIGGER_SOURCES.USER_EMERGENCY_FAILURE_PAGE,
  TRIGGER_SOURCES.RESTORE_PRE_SNAPSHOT,
];
const MAX_BACKUP_ORIGINS = 50;
const AUTOMATIC_TRIGGER_SOURCES = [TRIGGER_SOURCES.ANSWER_COMPLETE, TRIGGER_SOURCES.STARTUP_CATCHUP];
const BACKUP_JOB_KINDS = ["manual", "baseline", "emergency", "pre-restore"];
export const backupDecisionFor = fmt.backupDecisionFor;
const AUTO_SCOPE_VALUES = ["A", "B", "C"];
const AUTO_BACKUP_KINDS = ["manual", "baseline", "emergency", "pre-restore"];
const AUTO_KEEP_MAX = 100;
const AUTO_DEFAULT_ANSWER_DEBOUNCE_MS = 1500;
const AUTO_DEFAULT_STARTUP_CATCHUP_DELAY_MS = 15000;
const AUTO_DEFAULT_STABLE_POLL_MS = 250;
const AUTO_DEFAULT_STABLE_MAX_WAIT_MS = 30000;
// r19.15：每 N 次有效回答备份一次（默认 3，范围 1-20）；每积累 N 个增量后下一次生成新全量（默认 5，1 = 每次全量）。
const ANSWER_EVERY_DEFAULT = 3;
const INCREMENTAL_EVERY_DEFAULT = 5;
const AUTO_EVERY_MIN = 1;
const AUTO_EVERY_MAX = 20;
const ANSWER_SEEN_MAX_SESSIONS = 200;
const DEFAULT_CONFIG = {
  backupDir: null,
  minFreeBytes: 64 * 1024 * 1024,
  keepBaseline: 3,
  keepEmergency: 2,
  // 旧 config.json 兼容：读取 baseline.enabled / keepBaseline / keepEmergency 作为迁移初始值；
  // r19.7 新安装默认开启自动备份，但旧配置显式关闭/缺失/false 继续关闭（见 legacyAutoSettings）。
  baseline: { enabled: false, delayMs: 90000, minIntervalMs: 24 * 60 * 60 * 1000 },
  emergency: { enabled: true, minIntervalMs: 10 * 60 * 1000 },
};

// ── 运行时对象 ─────────────────────────────────────────────────────────────

function loadConfig(paths) {
  var config = defaultConfigCopy();
  try {
    // 不存在 config.json：保持默认（自动基线关闭），不创建配置文件、不生成基线任务。
    if (!existsSync(paths.configPath)) return config;
    config.__sourcePresent = true;
    var raw = null;
    try {
      raw = JSON.parse(readFileSync(paths.configPath, "utf8"));
    } catch (parseError) {
      return pauseAutoWrites(config, "config.json 解析失败（自动基线与自动异常抢备已暂停）：" + util.errText(parseError));
    }
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      return pauseAutoWrites(config, "config.json 不是 JSON 对象（自动基线与自动异常抢备已暂停）");
    }
    if (typeof raw.backupDir === "string" && raw.backupDir.length > 0) config.backupDir = raw.backupDir;
    if (typeof raw.minFreeBytes === "number" && raw.minFreeBytes > 0) config.minFreeBytes = raw.minFreeBytes;
    if (typeof raw.keepBaseline === "number" && raw.keepBaseline > 0) config.keepBaseline = raw.keepBaseline;
    if (typeof raw.keepEmergency === "number" && raw.keepEmergency > 0) config.keepEmergency = raw.keepEmergency;
    if (raw.baseline && typeof raw.baseline === "object" && !Array.isArray(raw.baseline)) {
      // 只有明确的 true 才开启；false、缺失、字符串 "true"、1 等一律不开启。
      config.baseline.enabled = raw.baseline.enabled === true;
      config.__baselineExplicitlyEnabled = config.baseline.enabled;
      if (typeof raw.baseline.delayMs === "number" && raw.baseline.delayMs >= 0) config.baseline.delayMs = raw.baseline.delayMs;
      if (typeof raw.baseline.minIntervalMs === "number" && raw.baseline.minIntervalMs > 0) config.baseline.minIntervalMs = raw.baseline.minIntervalMs;
    }
    if (raw.emergency && typeof raw.emergency === "object" && !Array.isArray(raw.emergency)) {
      // 异常抢备保留默认开启，只有明确 false 才关闭。
      config.emergency.enabled = raw.emergency.enabled !== false;
      if (typeof raw.emergency.minIntervalMs === "number" && raw.emergency.minIntervalMs > 0) config.emergency.minIntervalMs = raw.emergency.minIntervalMs;
    }
    config.__legacySettings = {
      baselineSettingPresent: !!(raw.baseline && typeof raw.baseline === "object" && !Array.isArray(raw.baseline) && Object.prototype.hasOwnProperty.call(raw.baseline, "enabled")),
      baselineEnabled: !!(raw.baseline && typeof raw.baseline === "object" && raw.baseline.enabled === true),
      keepBaseline: typeof raw.keepBaseline === "number" && Number.isSafeInteger(raw.keepBaseline) && raw.keepBaseline > 0 ? raw.keepBaseline : null,
      keepEmergency: typeof raw.keepEmergency === "number" && Number.isSafeInteger(raw.keepEmergency) && raw.keepEmergency > 0 ? raw.keepEmergency : null,
    };
  } catch (error) {
    // 读取/解析失败一律 fail closed：不得因为配置损坏回退成“自动任务默认开启”。
    return pauseAutoWrites(config, "读取 config.json 失败（自动基线与自动异常抢备已暂停）：" + util.errText(error));
  }
  return config;
}

function defaultConfigCopy() {
  var config = JSON.parse(JSON.stringify(DEFAULT_CONFIG));
  config.baseline.enabled = false;
  config.__loadError = "";
  config.__sourcePresent = false;
  config.__autoWritePaused = false;
  config.__baselineExplicitlyEnabled = false;
  config.__legacySettings = {
    baselineSettingPresent: false,
    baselineEnabled: false,
    keepBaseline: null,
    keepEmergency: null,
  };
  return config;
}

/** 配置损坏：关闭自动基线与自动异常抢备（手动备份/手动紧急备份仍可用）。 */
function pauseAutoWrites(config, message) {
  config.baseline.enabled = false;
  config.emergency.enabled = false;
  config.__autoWritePaused = true;
  config.__loadError = message;
  return config;
}

export function autoWritesPaused(runtime) {
  return !!(
    runtime &&
    ((runtime.config && runtime.config.__autoWritePaused === true) ||
      (runtime.settingsState && (runtime.settingsState.corrupt === true || runtime.settingsState.configCorrupt === true)))
  );
}

// ── r19.7：自动备份与清理设置（独立 Host 私有文件 backup-settings.json） ──

function disabledAutoSettings() {
  return {
    schemaVersion: 1,
    includeWorkspaceFiles: true,
    autoBackup: { enabled: false, afterAnswer: false, startupCatchup: false, answerEvery: ANSWER_EVERY_DEFAULT, incrementalEvery: INCREMENTAL_EVERY_DEFAULT },
    cleanup: {
      scope: "B",
      keep: { manual: null, baseline: 3, emergency: 2, "pre-restore": null },
      scopeCConfirmed: false,
    },
  };
}

function newInstallAutoSettings() {
  return {
    schemaVersion: 1,
    includeWorkspaceFiles: true,
    autoBackup: { enabled: false, afterAnswer: false, startupCatchup: false, answerEvery: ANSWER_EVERY_DEFAULT, incrementalEvery: INCREMENTAL_EVERY_DEFAULT },
    cleanup: {
      scope: "B",
      keep: { manual: null, baseline: 3, emergency: 2, "pre-restore": null },
      scopeCConfirmed: false,
    },
  };
}

function cloneAutoSettings(settings) {
  return JSON.parse(JSON.stringify(settings));
}

function legacyAutoSettings(config) {
  var legacy = config && config.__legacySettings ? config.__legacySettings : null;
  var enabled = !!(legacy && legacy.baselineSettingPresent === true && legacy.baselineEnabled === true);
  var settings = disabledAutoSettings();
  settings.autoBackup.enabled = enabled;
  settings.autoBackup.afterAnswer = enabled;
  settings.autoBackup.startupCatchup = enabled;
  settings.autoBackup.answerEvery = ANSWER_EVERY_DEFAULT;
  settings.autoBackup.incrementalEvery = INCREMENTAL_EVERY_DEFAULT;
  settings.cleanup.scope = "B";
  settings.cleanup.keep.baseline = legacy && Number.isSafeInteger(legacy.keepBaseline) && legacy.keepBaseline > 0 ? legacy.keepBaseline : 3;
  settings.cleanup.keep.emergency = legacy && Number.isSafeInteger(legacy.keepEmergency) && legacy.keepEmergency > 0 ? legacy.keepEmergency : 2;
  settings.cleanup.keep.manual = null;
  settings.cleanup.keep["pre-restore"] = null;
  settings.cleanup.scopeCConfirmed = false;
  return settings;
}

function isKeepValue(value) {
  return Number.isSafeInteger(value) && value >= 0 && value <= AUTO_KEEP_MAX;
}

function isAutoEveryValue(value) {
  return Number.isSafeInteger(value) && value >= AUTO_EVERY_MIN && value <= AUTO_EVERY_MAX;
}

function effectiveAnswerEvery(runtime) {
  var state = runtime && runtime.settingsState;
  var auto = state && state.settings && state.settings.autoBackup ? state.settings.autoBackup : null;
  return auto && isAutoEveryValue(auto.answerEvery) ? auto.answerEvery : ANSWER_EVERY_DEFAULT;
}

function effectiveIncrementalEvery(runtime) {
  var state = runtime && runtime.settingsState;
  var auto = state && state.settings && state.settings.autoBackup ? state.settings.autoBackup : null;
  return auto && isAutoEveryValue(auto.incrementalEvery) ? auto.incrementalEvery : INCREMENTAL_EVERY_DEFAULT;
}

function effectiveWorkspaceScope(runtime) {
  var state = runtime && runtime.settingsState;
  return state && state.settings && state.settings.includeWorkspaceFiles === false ? "excluded" : "included";
}

function sanitizeAutoEvery(raw, fallback) {
  if (raw === undefined || raw === null) return fallback;
  if (!isAutoEveryValue(raw)) return null;
  return raw;
}

function validateStoreAutoSettings(raw) {
  function fail(message) {
    throw util.errorWithCode("BACKUP_SETTINGS_INVALID", "backup-settings.json 字段非法：" + message, 400);
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) fail("顶层必须是对象");
  var topKeys = Object.keys(raw).sort();
  if (topKeys.join(",") !== "autoBackup,cleanup,schemaVersion" && topKeys.join(",") !== "autoBackup,cleanup,includeWorkspaceFiles,schemaVersion") fail("顶层字段不在白名单");
  if (raw.schemaVersion !== 1) fail("schemaVersion 必须为 1");
  if (raw.includeWorkspaceFiles !== undefined && typeof raw.includeWorkspaceFiles !== "boolean") fail("includeWorkspaceFiles 必须是布尔值");
  var auto = raw.autoBackup;
  if (!auto || typeof auto !== "object" || Array.isArray(auto)) fail("autoBackup 必须是对象");
  var autoKeys = Object.keys(auto).sort();
  var autoAllowed = ["afterAnswer", "answerEvery", "enabled", "incrementalEvery", "startupCatchup"];
  for (var ak = 0; ak < autoKeys.length; ak += 1) {
    if (autoAllowed.indexOf(autoKeys[ak]) === -1) fail("autoBackup 字段不在白名单：" + autoKeys[ak]);
  }
  for (var ar = 0; ar < 3; ar += 1) {
    if (autoKeys.indexOf(["afterAnswer", "enabled", "startupCatchup"][ar]) === -1) fail("autoBackup 缺少开关字段：" + ["afterAnswer", "enabled", "startupCatchup"][ar]);
  }
  if (typeof auto.enabled !== "boolean" || typeof auto.afterAnswer !== "boolean" || typeof auto.startupCatchup !== "boolean") {
    fail("autoBackup 开关必须是布尔值");
  }
  // 老用户旧文件没有 answerEvery/incrementalEvery：缺失时使用默认值（3 / 5），不清空旧开关/清理/保留份数。
  var answerEvery = sanitizeAutoEvery(auto.answerEvery, ANSWER_EVERY_DEFAULT);
  if (answerEvery === null) fail("autoBackup.answerEvery 必须是 " + AUTO_EVERY_MIN + "-" + AUTO_EVERY_MAX + " 的整数");
  var incrementalEvery = sanitizeAutoEvery(auto.incrementalEvery, INCREMENTAL_EVERY_DEFAULT);
  if (incrementalEvery === null) fail("autoBackup.incrementalEvery 必须是 " + AUTO_EVERY_MIN + "-" + AUTO_EVERY_MAX + " 的整数");
  var cleanup = raw.cleanup;
  if (!cleanup || typeof cleanup !== "object" || Array.isArray(cleanup)) fail("cleanup 必须是对象");
  var cleanupKeys = Object.keys(cleanup).sort();
  if (cleanupKeys.length !== 3 || cleanupKeys.join(",") !== "keep,scope,scopeCConfirmed") fail("cleanup 字段不在白名单");
  if (AUTO_SCOPE_VALUES.indexOf(cleanup.scope) === -1) fail("cleanup.scope 只允许 A/B/C");
  if (typeof cleanup.scopeCConfirmed !== "boolean") fail("cleanup.scopeCConfirmed 必须是布尔值");
  if (!cleanup.keep || typeof cleanup.keep !== "object" || Array.isArray(cleanup.keep)) fail("cleanup.keep 必须是对象");
  var keepKeys = Object.keys(cleanup.keep);
  for (var ki = 0; ki < keepKeys.length; ki += 1) {
    if (AUTO_BACKUP_KINDS.indexOf(keepKeys[ki]) === -1) fail("cleanup.keep 含未知类型：" + keepKeys[ki]);
  }
  for (var k = 0; k < AUTO_BACKUP_KINDS.length; k += 1) {
    if (!Object.prototype.hasOwnProperty.call(cleanup.keep, AUTO_BACKUP_KINDS[k])) fail("cleanup.keep 缺少类型：" + AUTO_BACKUP_KINDS[k]);
  }
  if (!isKeepValue(cleanup.keep.baseline) || !isKeepValue(cleanup.keep.emergency)) fail("baseline/emergency 保留份数必须是 0-" + AUTO_KEEP_MAX + " 的整数");
  var normalizedKeep = {
    manual: cleanup.keep.manual === null ? null : cleanup.keep.manual,
    baseline: cleanup.keep.baseline,
    emergency: cleanup.keep.emergency,
    "pre-restore": cleanup.keep["pre-restore"] === null ? null : cleanup.keep["pre-restore"],
  };
  if (normalizedKeep.manual !== null && !isKeepValue(normalizedKeep.manual)) fail("manual 保留份数非法");
  if (normalizedKeep["pre-restore"] !== null && !isKeepValue(normalizedKeep["pre-restore"])) fail("pre-restore 保留份数非法");
  if (cleanup.scope === "C") {
    if (!isKeepValue(normalizedKeep.manual) || !isKeepValue(normalizedKeep["pre-restore"])) fail("C 范围必须为 manual/pre-restore 设置 0-" + AUTO_KEEP_MAX + " 的整数保留份数");
    if (cleanup.scopeCConfirmed !== true) fail("C 范围缺少已确认标记");
  }
  return {
    schemaVersion: 1,
    includeWorkspaceFiles: raw.includeWorkspaceFiles !== false,
    autoBackup: {
      enabled: auto.enabled,
      afterAnswer: auto.afterAnswer,
      startupCatchup: auto.startupCatchup,
      answerEvery: answerEvery,
      incrementalEvery: incrementalEvery,
    },
    cleanup: {
      scope: cleanup.scope,
      keep: normalizedKeep,
      scopeCConfirmed: cleanup.scope === "C",
    },
  };
}

export function validateBackupSettingsBody(body, currentSettings) {
  function fail(status, code, message) {
    throw util.errorWithCode(code, message, status);
  }
  if (!body || typeof body !== "object" || Array.isArray(body)) fail(400, "BACKUP_SETTINGS_INVALID", "设置请求必须是 JSON 对象");
  var topKeys = Object.keys(body).sort();
  for (var ti = 0; ti < topKeys.length; ti += 1) {
    if (["autoBackup", "cleanup", "confirmScopeC", "includeWorkspaceFiles"].indexOf(topKeys[ti]) === -1) {
      fail(400, "BACKUP_SETTINGS_FIELDS", "设置请求含未开放字段：" + topKeys[ti]);
    }
  }
  if (topKeys.indexOf("autoBackup") === -1 || topKeys.indexOf("cleanup") === -1) fail(400, "BACKUP_SETTINGS_FIELDS", "设置请求缺少 autoBackup/cleanup");
  if (body.confirmScopeC !== undefined && typeof body.confirmScopeC !== "boolean") fail(400, "BACKUP_SETTINGS_INVALID", "confirmScopeC 必须是布尔值");
  if (body.includeWorkspaceFiles !== undefined && typeof body.includeWorkspaceFiles !== "boolean") fail(400, "BACKUP_SETTINGS_INVALID", "includeWorkspaceFiles 必须是布尔值");
  var auto = body.autoBackup;
  if (!auto || typeof auto !== "object" || Array.isArray(auto)) fail(400, "BACKUP_SETTINGS_INVALID", "autoBackup 必须是对象");
  var autoKeys = Object.keys(auto).sort();
  var autoAllowed = ["afterAnswer", "answerEvery", "enabled", "incrementalEvery", "startupCatchup"];
  for (var ak = 0; ak < autoKeys.length; ak += 1) {
    if (autoAllowed.indexOf(autoKeys[ak]) === -1) fail(400, "BACKUP_SETTINGS_FIELDS", "autoBackup 字段不在白名单：" + autoKeys[ak]);
  }
  for (var ar = 0; ar < 3; ar += 1) {
    if (autoKeys.indexOf(["afterAnswer", "enabled", "startupCatchup"][ar]) === -1) fail(400, "BACKUP_SETTINGS_FIELDS", "autoBackup 缺少开关字段：" + ["afterAnswer", "enabled", "startupCatchup"][ar]);
  }
  if (typeof auto.enabled !== "boolean" || typeof auto.afterAnswer !== "boolean" || typeof auto.startupCatchup !== "boolean") {
    fail(400, "BACKUP_SETTINGS_INVALID", "autoBackup 开关必须是布尔值");
  }
  // 新增阈值字段：PUT 缺省时沿用当前值（兼容旧客户端/旧测试请求），不因保存旧字段而重置用户阈值。
  var currentAuto = currentSettings && currentSettings.autoBackup && typeof currentSettings.autoBackup === "object" ? currentSettings.autoBackup : {};
  var answerEvery = sanitizeAutoEvery(auto.answerEvery, isAutoEveryValue(currentAuto.answerEvery) ? currentAuto.answerEvery : ANSWER_EVERY_DEFAULT);
  if (answerEvery === null) fail(400, "BACKUP_SETTINGS_INVALID", "answerEvery 必须是 " + AUTO_EVERY_MIN + "-" + AUTO_EVERY_MAX + " 的整数");
  var incrementalEvery = sanitizeAutoEvery(auto.incrementalEvery, isAutoEveryValue(currentAuto.incrementalEvery) ? currentAuto.incrementalEvery : INCREMENTAL_EVERY_DEFAULT);
  if (incrementalEvery === null) fail(400, "BACKUP_SETTINGS_INVALID", "incrementalEvery 必须是 " + AUTO_EVERY_MIN + "-" + AUTO_EVERY_MAX + " 的整数");
  var cleanup = body.cleanup;
  if (!cleanup || typeof cleanup !== "object" || Array.isArray(cleanup)) fail(400, "BACKUP_SETTINGS_INVALID", "cleanup 必须是对象");
  var cleanupKeys = Object.keys(cleanup).sort();
  if (cleanupKeys.length !== 2 || cleanupKeys.join(",") !== "keep,scope") fail(400, "BACKUP_SETTINGS_FIELDS", "cleanup 字段不在白名单");
  if (AUTO_SCOPE_VALUES.indexOf(cleanup.scope) === -1) fail(400, "BACKUP_SETTINGS_INVALID", "cleanup.scope 只允许 A/B/C");
  if (!cleanup.keep || typeof cleanup.keep !== "object" || Array.isArray(cleanup.keep)) fail(400, "BACKUP_SETTINGS_INVALID", "cleanup.keep 必须是对象");
  var keepKeys = Object.keys(cleanup.keep);
  for (var ki = 0; ki < keepKeys.length; ki += 1) {
    if (AUTO_BACKUP_KINDS.indexOf(keepKeys[ki]) === -1) fail(400, "BACKUP_SETTINGS_FIELDS", "cleanup.keep 含未开放类型：" + keepKeys[ki]);
  }
  function readKeep(name, required) {
    var value = cleanup.keep[name];
    if (value === undefined || value === null) {
      if (required) fail(400, "BACKUP_SETTINGS_INVALID", name + " 保留份数必须填写");
      return null;
    }
    if (!isKeepValue(value)) fail(400, "BACKUP_SETTINGS_INVALID", name + " 保留份数必须是 0-" + AUTO_KEEP_MAX + " 的整数");
    return value;
  }
  var keep = {
    manual: readKeep("manual", cleanup.scope === "C"),
    baseline: readKeep("baseline", true),
    emergency: readKeep("emergency", true),
    "pre-restore": readKeep("pre-restore", cleanup.scope === "C"),
  };
  var currentScope = currentSettings && currentSettings.cleanup && typeof currentSettings.cleanup.scope === "string" ? currentSettings.cleanup.scope : "";
  if (cleanup.scope === "C" && currentScope !== "C" && body.confirmScopeC !== true) {
    fail(409, "SCOPE_C_CONFIRM_REQUIRED", "从 A/B 切换到 C 会允许自动删除手动备份/恢复前备份，必须显式确认 confirmScopeC:true");
  }
  return {
    schemaVersion: 1,
    // 旧客户端保存其他设置时，保留已保存的范围，而不是重置为开启。
    includeWorkspaceFiles: body.includeWorkspaceFiles === undefined
      ? !(currentSettings && currentSettings.includeWorkspaceFiles === false)
      : body.includeWorkspaceFiles,
    autoBackup: {
      enabled: auto.enabled,
      afterAnswer: auto.afterAnswer,
      startupCatchup: auto.startupCatchup,
      answerEvery: answerEvery,
      incrementalEvery: incrementalEvery,
    },
    cleanup: { scope: cleanup.scope, keep: keep, scopeCConfirmed: cleanup.scope === "C" },
  };
}

function loadBackupSettingsState(paths, config) {
  var state = {
    source: "new-default",
    uiFilePresent: false,
    configPresent: !!(config && config.__sourcePresent === true),
    corrupt: false,
    configCorrupt: !!(config && config.__sourcePresent === true && config.__autoWritePaused === true),
    loadError: "",
    configError: config && config.__autoWritePaused === true ? String(config.__loadError || "config.json 损坏") : "",
    settings: newInstallAutoSettings(),
  };
  if (paths && typeof paths.backupSettingsPath === "string" && paths.backupSettingsPath && existsSync(paths.backupSettingsPath)) {
    state.uiFilePresent = true;
    state.source = "ui-file";
    try {
      var raw = JSON.parse(readFileSync(paths.backupSettingsPath, "utf8"));
      state.settings = validateStoreAutoSettings(raw);
    } catch (error) {
      state.corrupt = true;
      state.loadError = "backup-settings.json 损坏或字段非法（自动备份与自动清理已暂停）：" + util.errText(error);
      state.settings = disabledAutoSettings();
    }
  } else if (state.configPresent) {
    state.source = "legacy-config";
    state.settings = state.configCorrupt ? disabledAutoSettings() : legacyAutoSettings(config);
  } else {
    state.source = "new-default";
    state.settings = newInstallAutoSettings();
  }
  return state;
}

function loadState(paths) {
  try {
    if (existsSync(paths.statePath)) {
      var raw = JSON.parse(readFileSync(paths.statePath, "utf8"));
      if (raw && typeof raw === "object") return normalizeState(raw);
    }
  } catch (_) {
    // 损坏的 state.json 按空状态处理：调度器还会只读核对磁盘上的实际 baseline 文件。
  }
  return normalizeState(null);
}

function normalizeState(raw) {
  var state = raw && typeof raw === "object" ? raw : {};
  // 必须在补默认值之前记录“旧状态是否已有合法 answerCount”，否则 raw/state 同一对象会被写成 0，
  // 导致旧版待补备标记的计数推断失效。
  var hadStoredAnswerCount = !!(raw && Number.isSafeInteger(raw.answerCount));
  if (!state.verified || typeof state.verified !== "object" || Array.isArray(state.verified)) state.verified = {};
  if (!state.backupOrigins || typeof state.backupOrigins !== "object" || Array.isArray(state.backupOrigins)) state.backupOrigins = {};
  if (typeof state.version !== "number") state.version = 1;
  // r19.15：自动备份“每 N 次回答”计数与去重状态（持久化，冷重启后保留）。
  if (!Number.isSafeInteger(state.answerCount) || state.answerCount < 0) state.answerCount = 0;
  if (!state.answerSeen || typeof state.answerSeen !== "object" || Array.isArray(state.answerSeen)) state.answerSeen = {};
  if (state.lastAnswerCounted !== undefined && (state.lastAnswerCounted === null || typeof state.lastAnswerCounted !== "object" || Array.isArray(state.lastAnswerCounted))) {
    state.lastAnswerCounted = null;
  }
  // 旧版本可能留下合法待补备标记但没有计数：把它视为 1 次已累计但未备份的有效回答（不绕过新阈值）。
  if (state.__legacyPendingCountApplied !== true) {
    if (state.answerCount === 0 && !hadStoredAnswerCount && fmt.isValidPendingAnswerMarker(state.pendingCatchupBackup)) {
      state.answerCount = 1;
    }
    state.__legacyPendingCountApplied = true;
  }
  boundBackupOrigins(state);
  boundAnswerSeen(state);
  return state;
}

function boundAnswerSeen(state) {
  var seen = state && state.answerSeen && typeof state.answerSeen === "object" ? state.answerSeen : {};
  var keys = Object.keys(seen);
  if (keys.length <= ANSWER_SEEN_MAX_SESSIONS) return seen;
  keys.sort(function (a, b) {
    var am = seen[a] && typeof seen[a].updatedAt === "string" ? Date.parse(seen[a].updatedAt) : 0;
    var bm = seen[b] && typeof seen[b].updatedAt === "string" ? Date.parse(seen[b].updatedAt) : 0;
    return (isFinite(am) ? am : 0) - (isFinite(bm) ? bm : 0);
  });
  var drop = keys.length - ANSWER_SEEN_MAX_SESSIONS;
  for (var i = 0; i < drop; i += 1) delete seen[keys[i]];
  state.answerSeen = seen;
  return seen;
}

function originTime(entry) {
  var value = entry && entry.at ? Date.parse(entry.at) : NaN;
  return isFinite(value) ? value : 0;
}

/** 来源映射有界：只保留最近 MAX_BACKUP_ORIGINS 条，避免无限增长。 */
function boundBackupOrigins(state) {
  var map = state.backupOrigins && typeof state.backupOrigins === "object" ? state.backupOrigins : {};
  var keys = Object.keys(map);
  if (keys.length <= MAX_BACKUP_ORIGINS) return map;
  keys.sort(function (a, b) {
    return originTime(map[b]) - originTime(map[a]);
  });
  var kept = {};
  for (var i = 0; i < MAX_BACKUP_ORIGINS; i += 1) kept[keys[i]] = map[keys[i]];
  state.backupOrigins = kept;
  return kept;
}

function recordBackupOrigin(runtime, record) {
  try {
    var map = runtime.state.backupOrigins;
    if (!map || typeof map !== "object" || Array.isArray(map)) map = {};
    var key = String(record.jobId || record.file || "");
    if (!key) return;
    map[key] = {
      jobId: record.jobId || null,
      file: record.file || null,
      name: record.name || null,
      kind: record.kind || null,
      triggerSource: record.triggerSource || null,
      at: record.at || util.nowIso(),
    };
    runtime.state.backupOrigins = map;
    boundBackupOrigins(runtime.state);
  } catch (_) {
    // 来源记录失败不影响备份本身
  }
}

function originForFile(runtime, filePath) {
  var map = runtime.state && runtime.state.backupOrigins && typeof runtime.state.backupOrigins === "object" ? runtime.state.backupOrigins : {};
  var keys = Object.keys(map);
  var best = null;
  var bestTime = -1;
  for (var i = 0; i < keys.length; i += 1) {
    var item = map[keys[i]];
    if (!item || item.file !== filePath) continue;
    var t = originTime(item);
    if (t >= bestTime) {
      best = item;
      bestTime = t;
    }
  }
  return best;
}

/** 最近备份来源（有界，供状态页展示触发来源审计）。 */
function recentBackupOrigins(runtime, limit) {
  var map = runtime.state && runtime.state.backupOrigins && typeof runtime.state.backupOrigins === "object" ? runtime.state.backupOrigins : {};
  var items = [];
  var keys = Object.keys(map);
  for (var i = 0; i < keys.length; i += 1) {
    var item = map[keys[i]];
    if (item && typeof item === "object") items.push(item);
  }
  items.sort(function (a, b) {
    return originTime(b) - originTime(a);
  });
  return items.slice(0, Number.isSafeInteger(limit) && limit > 0 ? limit : 10);
}

async function saveState(runtime) {
  // 同一门禁：共存未知/只读期间禁止任何状态写入（含 pendingRestart 清理）。
  if (runtime.writeBlocked || runtime.readOnly) {
    if (runtime.logger) runtime.logger.info("共存门禁未开放，跳过 state.json 写入");
    return { ok: true, skipped: true, reason: "write-blocked/read-only", error: null };
  }
  // 串行化：回答计数/去重、待补备标记与任务状态可能并发触发保存；原子写必须按调用顺序落盘，
  // 不能让较早的慢写覆盖较新的计数状态。
  var previous = runtime.stateSaveQueue || Promise.resolve();
  var run = previous.catch(function () { return undefined; }).then(async function () {
    if (runtime.writeBlocked || runtime.readOnly) return { ok: true, skipped: true, reason: "write-blocked/read-only", error: null };
    try {
      // 测试专用闸门：模拟慢持久化，验证 job 在状态保存/写入门禁释放前不会发布 done。
      if (typeof runtime.stateSaveTestGate === "function") await runtime.stateSaveTestGate();
      await util.writeJsonAtomic(runtime.paths.statePath, runtime.state);
      runtime.stateSaveError = null;
      return { ok: true, skipped: false, reason: "", error: null };
    } catch (error) {
      runtime.stateSaveError = util.errText(error);
      if (runtime.logger) runtime.logger.error("保存 state.json 失败（状态可能无法在重启后恢复）：" + util.errText(error));
      return { ok: false, skipped: false, reason: "state-save-failed", error: runtime.stateSaveError };
    }
  });
  runtime.stateSaveQueue = run.catch(function () { return undefined; });
  return run;
}

function bootId(paths) {
  var hostReady = paths.hostReady || {};
  return String(hostReady.pid || process.pid) + ":" + String(hostReady.startedAt || "unknown");
}

function createRuntime(ctx, options) {
  var config = loadConfigSafe();
  var paths = util.resolveRuntimePaths(config);
  var opts = options || {};
  var runtime = {
    ctx: ctx,
    paths: paths,
    config: config,
    versions: null,
    logger: null,
    readOnly: false,
    readOnlyReason: "",
    readOnlyReasonCode: "",
    diag: { webServer: "pending", route: "pending", tapIndex: "pending", loader: "pending", injections: 0 },
    state: loadState(paths),
    job: null,
    previews: {},
    bootId: bootId(paths),
    rawConfigLoaded: config,
    // 与 rescue 运行时共享的只读诊断/写入门禁对象（由 lib/index.js 创建并同时传入）。
    sharedDiagnostics: opts.sharedDiagnostics && typeof opts.sharedDiagnostics === "object" ? opts.sharedDiagnostics : null,
    writeGate: opts.sharedDiagnostics && opts.sharedDiagnostics.writeGate && typeof opts.sharedDiagnostics.writeGate === "object"
      ? opts.sharedDiagnostics.writeGate
      : (opts.writeGate && typeof opts.writeGate === "object" ? opts.writeGate : null),
    backupMetaCache: {},
    healthCache: {},
    recoveryPreviews: new Map(),
  };
  runtime.settingsState = loadBackupSettingsState(paths, config);
  if (runtime.sharedDiagnostics) runtime.sharedDiagnostics.hostLoader = runtime.state.lastPluginFailure || null;
  runtime.settingsWriteQueue = Promise.resolve();
  runtime.stateSaveQueue = Promise.resolve();
  runtime.answerEvent = {
    available: false,
    subscribed: false,
    reason: "尚未安装回答完成事件监听",
    eventName: "session/event",
    triggerCondition: "event.type === 'turn/end' && event.data.reason.kind === 'completed'",
    lastEventAt: null,
    lastTurn: null,
  };
  runtime.answerEventDispose = null;
  var existingMarker = runtime.state.pendingCatchupBackup;
  var existingMarkerSeq = fmt.isValidPendingAnswerMarker(existingMarker) ? existingMarker.seq : 0;
  runtime.auto = {
    epoch: 0,
    answerTimer: null,
    startupTimer: null,
    pendingAfterJob: false,
    pendingStartupCatchup: false,
    settingsSavingCount: 0,
    pendingDuringSettingsSave: false,
    pendingEvent: null,
    answerSeq: existingMarkerSeq,
    answerRunInFlight: false,
    pendingAnswerRerun: false,
    runningMarkerSeq: null,
    runningAnswerCount: 0,
    lastAnswerCounted: null,
    suppressStartupCatchupReason: "",
    suppressStartupCatchupAfterMs: 0,
    ignoredPendingMarkerReason: "",
    lastAnswerStatus: null,
    lastStartupDecision: null,
  };
  runtime.options = opts;
  // 初始化必须是“共存未知 + 写入关闭”；只有 detect 明确 absent 后才在 applyCoexistence 开放。
  runtime.coexist = { state: "unknown", writeAllowed: false, reason: "共存状态尚未判定（fail closed）：备份写入关闭" };
  runtime.writeBlocked = true;
  runtime.writeBlockedReason = "共存状态尚未判定（fail closed）：备份写入关闭";
  runtime.started = false;
  runtime.pendingRestartCleanupPending = false;
  // 调度器一次性注册标记：同一运行时不得重复注册基线/失败扫描/延后重试。
  runtime.baselineTimer = null;
  runtime.baselineRetryTimer = null;
  runtime.failureScanTimer = null;
  runtime.versions = util.collectVersionInfo(paths);
  runtime.logger = util.createLogger(paths.logPath);
  runtime.logger.info(
    "启动 dshm-boot-rescue-backup " +
      version +
      " core=" +
      (runtime.versions.coreVersion || "unknown") +
      " profile=" +
      paths.profileName +
      " home=" +
      paths.home +
      " backupDir=" +
      paths.backupDir
  );
  // r19.19：启动时只读检查宿主真实 profile writer 锁 `<profile>/.dshm-writer-lock`。
  // 仅对“空目录 + mtime 早于当前 Host 进程启动”的残留锁做可逆隔离；其他情况保留并诊断。
  runtime.hostWriterLockStartup = util.cleanupStaleHostWriterLock(paths, { logger: runtime.logger }).catch(function (error) {
    try {
      if (typeof runtime.logger.warn === "function") runtime.logger.warn("r19.19 启动检查宿主 profile writer 锁失败（不影响启动，不修改锁）：" + util.errText(error)); else if (typeof runtime.logger.info === "function") runtime.logger.info("r19.19 启动检查宿主 profile writer 锁失败（不影响启动，不修改锁）：" + util.errText(error));
    } catch (_) {
      // ignore
    }
    return { ok: false, error: util.errText(error), checked: 0, primaryPath: null, diagnostics: [], quarantined: [], warnings: [], logLines: [] };
  });
  return runtime;
}

function loadConfigSafe() {
  try {
    var env = process.env;
    var home = env.DSH_HOME || env.DSHM_HOME;
    if (!home) return defaultConfigCopy();
    var pathsProbe = { configPath: join(home, "dshm-boot-rescue", "config.json") };
    return loadConfig(pathsProbe);
  } catch (error) {
    return pauseAutoWrites(defaultConfigCopy(), "读取配置失败（自动基线与自动异常抢备已暂停）：" + util.errText(error));
  }
}

// ── job 管理 ───────────────────────────────────────────────────────────────

function jobSnapshot(runtime) {
  if (!runtime.job) return null;
  var job = runtime.job;
  return {
    id: job.id,
    kind: job.kind,
    triggerSource: job.triggerSource || null,
    backupAction: job.backupAction || null,
    // 前端用 job.running===true 判断是否继续轮询/识别 Host 中已有任务；
    // 这里必须返回真实布尔值，不能遗漏导致失败任务被当成仍在运行或反之。
    running: job.running === true,
    finalizing: job.finalizing === true,
    readOnly: job.readOnly === true,
    phase: job.phase,
    failedPhase: job.failedPhase || null,
    percent: job.percent,
    message: job.message,
    startedAt: job.startedAt,
    finishedAt: job.finishedAt || null,
    result: job.result || null,
    error: job.error || null,
    warnings: Array.isArray(job.warnings) ? job.warnings.slice() : [],
    stateSaveError: job.stateSaveError || null,
    lockReleaseError: job.lockReleaseError || null,
  };
}

/** 把 Error 或恢复结构化报告统一成可持久化、可展示的 job.error。 */
function buildJobError(source) {
  if (!source) return { message: "任务失败", code: "JOB_FAILED" };
  if (source instanceof Error) {
    var base = { message: util.errText(source), code: source.code || "JOB_FAILED" };
    if (source.dependents !== undefined) base.dependents = Array.isArray(source.dependents) ? source.dependents.slice(0, 20) : source.dependents;
    if (source.file !== undefined) base.file = source.file;
    // 删除任务的部分完成/残留字段必须随 job.error 持久化，否则客户端只能看到通用失败、无法展示残留。
    if (source.fileDeleted !== undefined) base.fileDeleted = source.fileDeleted === true;
    if (source.sidecarDeleted !== undefined) base.sidecarDeleted = source.sidecarDeleted === true;
    if (Array.isArray(source.residual)) base.residual = source.residual.slice(0, 20).map(String);
    if (source.restoreReport) return buildJobError(source.restoreReport);
    return base;
  }
  var error = {
    message: source.error || source.message || "任务失败",
    code: source.code || "JOB_FAILED",
  };
  if (source.rolledBack !== undefined) error.rolledBack = source.rolledBack === true;
  if (Array.isArray(source.rollbackFailures)) error.rollbackFailures = source.rollbackFailures;
  if (Array.isArray(source.rollbackMessages)) error.rollbackMessages = source.rollbackMessages;
  if (Array.isArray(source.rollbackWarnings)) error.rollbackWarnings = source.rollbackWarnings;
  if (source.registrySnapshotPath) error.registrySnapshotPath = source.registrySnapshotPath;
  if (source.reportText) error.reportText = source.reportText;
  if (source.needsColdRestart !== undefined) error.needsColdRestart = source.needsColdRestart === true;
  if (source.noTargetChanges !== undefined) error.noTargetChanges = source.noTargetChanges === true;
  if (source.stage) error.stage = String(source.stage);
  if (source.restoreMode) error.restoreMode = String(source.restoreMode);
  if (source.fileDeleted !== undefined) error.fileDeleted = source.fileDeleted === true;
  if (source.sidecarDeleted !== undefined) error.sidecarDeleted = source.sidecarDeleted === true;
  if (Array.isArray(source.residual)) error.residual = source.residual.slice(0, 20).map(String);
  if (Array.isArray(source.dependents)) error.dependents = source.dependents.slice(0, 20).map(String);
  if (typeof source.file === "string") error.file = source.file;
  return error;
}

/**
 * 启动任务。默认是写任务（受只读/共存门禁与恢复安全闸门约束）；
 * options.readOnly=true 用于 verify/inspect：它们只读备份包，共存只读期间仍可用，
 * 但仍与写任务共用同一个单任务槽（不引入新的并发读写）。
 */
function startJob(runtime, kind, taskFactory, options) {
  var opts = options || {};
  var readOnlyJob = opts.readOnly === true;
  var isBackupJob = BACKUP_JOB_KINDS.indexOf(kind) !== -1;
  var decision = null;
  if (isBackupJob) {
    if (!fmt.isValidBackupDecision(opts.decision, undefined, kind)) {
      throw util.errorWithCode(
        "BACKUP_DECISION_REQUIRED",
        "备份任务必须由同一个明确的内部判定提供类型与来源（kind=" + kind + "）；拒绝默认参数/上一任务反推",
        500
      );
    }
    decision = Object.assign({}, opts.decision);
  }
  // triggerSource 只来自服务端常量表或上面的单一判定；不再按 kind 猜测默认值。
  var triggerSource = resolveTriggerSource(kind, opts.triggerSource, decision);
  if (!readOnlyJob) {
    if (runtime.readOnly) throw util.errorWithCode("READ_ONLY", runtime.readOnlyReason || "备份工具处于只读状态", 503);
    if (runtime.paths.profileConfirmed !== true) {
      throw util.errorWithCode("PROFILE_UNCONFIRMED", "无法确认实际 profile（fail closed），拒绝写入备份/恢复", 503);
    }
    if (runtime.writeBlocked) throw util.errorWithCode("COEXISTENCE_READ_ONLY", runtime.writeBlockedReason || "检测到旧备份插件，备份写入处于共存只读模式", 423);
    if (kind === "restore" && RESTORE_WRITE_GATE.enabled !== true) {
      throw util.errorWithCode("RESTORE_SAFETY_GATE", RESTORE_WRITE_GATE.reason, 503);
    }
  }
  if (runtime.job && runtime.job.running) {
    var busyError = util.errorWithCode("JOB_BUSY", "已有任务在运行：" + runtime.job.kind + "（" + runtime.job.phase + " " + runtime.job.percent + "%）", 409);
    busyError.job = jobSnapshot(runtime);
    throw busyError;
  }
  var writeGate = runtime.writeGate || (runtime.sharedDiagnostics && runtime.sharedDiagnostics.writeGate) || null;
  if (!readOnlyJob && writeGate && writeGate.owner) {
    var gateError = util.errorWithCode("WRITE_BUSY", "另一项写入操作正在进行（" + String(writeGate.owner) + "），请等待完成后再试", 409);
    gateError.job = runtime.job ? jobSnapshot(runtime) : null;
    throw gateError;
  }
  if (kind === "restore" && runtime.auto) {
    // 恢复开始前取消自动备份回调并清除待补备标记：恢复完成后的首次启动不得凭空自动补备。
    cancelAutoCallbacks(runtime);
    if (runtime.state) runtime.state.pendingCatchupBackup = null;
    if (runtime.state) runtime.state.answerCount = 0;
    runtime.auto.runningAnswerCount = 0;
    runtime.auto.pendingSession = null;
    runtime.auto.pendingEvent = null;
    runtime.auto.pendingDuringSettingsSave = false;
    runtime.auto.answerRunInFlight = false;
    runtime.auto.pendingAnswerRerun = false;
  }
  if (!readOnlyJob && writeGate) writeGate.owner = "backup-job:" + kind;
  var job = {
    id: kind + "-" + util.randomSuffix(),
    kind: kind,
    backupAction: decision ? decision.action : null,
    decision: decision,
    triggerSource: triggerSource,
    running: true,
    finalizing: false,
    readOnly: readOnlyJob,
    phase: "queued",
    failedPhase: null,
    percent: 0,
    message: "排队中",
    startedAt: util.nowIso(),
    finishedAt: null,
    result: null,
    error: null,
    warnings: [],
    stateSaveError: null,
    lockReleaseError: null,
  };
  runtime.job = job;
  try {
    if (runtime.logger && triggerSource) {
      runtime.logger.info("任务开始：kind=" + kind + " triggerSource=" + triggerSource + " job=" + job.id);
    }
  } catch (_) {
    // 日志失败不得让任务在 queued 状态永久占用写入门禁。
  }
  var progress = function (phase, percent, message) {
    if (job.running && !job.finalizing) {
      job.phase = phase;
      job.percent = Math.max(0, Math.min(100, percent));
      job.message = typeof message === "string" ? message : "";
    }
  };

  var jobRunner = (async function () {
    var lock = null;
    var terminalPhase = "failed";
    var terminalMessage = "";
    var terminalPercent = 0;
    try {
      lock = await util.acquireLock(runtime.paths.lockPath, kind);
      if (runtime.logger) {
        try {
          runtime.logger.info("r19.18 任务锁已获取：kind=" + kind + " lock=" + runtime.paths.lockPath + " job=" + job.id + " pid=" + process.pid);
        } catch (_) { /* 日志失败不得影响任务 */ }
      }
      var result = await taskFactory(progress);
      job.result = result;
      // 任务结果里的非致命警告必须进入受控 job.warnings，前端才会真正展示；
      // 不能只留在 result.stateWarning 里成为前端永不读取的字段。
      if (result && typeof result.stateWarning === "string" && result.stateWarning.length > 0) {
        job.warnings.push(result.stateWarning);
      }
      if (result && result.ok === false) {
        // 恢复引擎在失败时会返回结构化报告（已尝试回滚），不能当成成功任务，
        // 也不能丢掉 rolledBack/回滚失败/快照位置/reportText。
        job.failedPhase = job.phase;
        terminalPhase = "failed";
        job.error = buildJobError(result);
        job.message = "失败：" + job.error.message;
        terminalMessage = job.message;
        terminalPercent = job.percent;
        job.finalizing = true;
        job.phase = "finalizing";
        job.message = "收尾中：释放任务锁、保存状态并释放写入门禁…";
        if (runtime.logger) runtime.logger.error("任务失败 kind=" + kind + " triggerSource=" + String(triggerSource || "-") + "：" + job.error.message);
        finalizeJobState(runtime, kind, result, null, triggerSource, decision);
      } else {
        terminalPhase = "done";
        job.message =
          kind === "restore"
            ? "恢复完成（需要冷重启）"
            : kind === "verify"
              ? "校验完成"
              : kind === "inspect"
                ? "预览完成"
                : "完成";
        terminalMessage = job.message;
        terminalPercent = 100;
        job.finalizing = true;
        job.phase = "finalizing";
        job.percent = 99;
        job.message = "收尾中：释放任务锁、保存状态并释放写入门禁…";
        finalizeJobState(runtime, kind, result, null, triggerSource, decision);
        if (runtime.logger && triggerSource) {
          runtime.logger.info(
            "任务完成：kind=" + kind + " triggerSource=" + triggerSource + " job=" + job.id + " file=" + (result && result.file ? result.file : "-")
          );
        }
      }
    } catch (error) {
      job.failedPhase = job.phase;
      terminalPhase = "failed";
      var report = error && error.restoreReport ? error.restoreReport : null;
      if (!report && kind === "restore") {
        // executeRestore 在进入 journal 事务前抛出的拒绝（预览失效/参数错误等）：
        // 没有目标写入，但失败结果仍需可持久化、可刷新读取。
        report = {
          ok: false,
          stage: "preflight",
          error: util.errText(error),
          code: error && error.code ? error.code : "RESTORE_FAILED",
          rolledBack: false,
          noTargetChanges: true,
          needsColdRestart: false,
          rollbackFailures: [],
          rollbackWarnings: [],
          rollbackMessages: [],
          registrySnapshotPath: null,
          reportText: "恢复未开始（未写目标）：" + util.errText(error),
          finishedAt: util.nowIso(),
        };
      }
      job.error = buildJobError(report || error);
      job.message = "失败：" + job.error.message;
      terminalMessage = job.message;
      terminalPercent = job.percent;
      job.finalizing = true;
      job.phase = "finalizing";
      job.message = "收尾中：释放任务锁、保存状态并释放写入门禁…";
      if (report) job.result = report;
      if (runtime.logger) runtime.logger.error("任务失败 kind=" + kind + " triggerSource=" + String(triggerSource || "-") + "：" + job.error.message);
      finalizeJobState(runtime, kind, report, error, triggerSource, decision);
    } finally {
      // 终态发布顺序：先进入 finalizing（对外仍 running=true），完成锁释放、
      // state 保存和错误/警告归集后，才一次性发布 running=false + finishedAt。
      // 这样调用方第一次看到 running:false 时，stateSaveError/lockReleaseError/warnings
      // 已经全部就位，不存在随后才补出的收尾错误窗口。
      job.finalizing = true;
      job.phase = "finalizing";
      try {
        if (lock) {
          try {
            var releaseResult = await lock.release();
            if (!releaseResult || releaseResult.ok !== true) {
              job.lockReleaseError = (releaseResult && (releaseResult.error || releaseResult.reason)) || "release-unknown";
              job.warnings.push("任务锁释放未确认：" + job.lockReleaseError + "（锁文件：" + runtime.paths.lockPath + "）");
              if (runtime.logger) runtime.logger.error("任务锁释放未确认：" + job.lockReleaseError + "（" + runtime.paths.lockPath + "）");
            } else if (runtime.logger) {
              try {
                runtime.logger.info("r19.18 任务锁已释放：kind=" + kind + " lock=" + runtime.paths.lockPath + " job=" + job.id);
              } catch (_) { /* 日志失败不得影响收尾 */ }
            }
          } catch (releaseError) {
            job.lockReleaseError = util.errText(releaseError);
            job.warnings.push("任务锁释放异常：" + job.lockReleaseError);
            if (runtime.logger) runtime.logger.error("任务锁释放异常：" + job.lockReleaseError);
          }
        }
        var saved = await saveState(runtime);
        if (!saved.ok) {
          job.stateSaveError = saved.error;
          job.warnings.push("state.json 保存失败，重启后可能无法读取本次任务/恢复结果：" + saved.error);
          if (kind === "restore") {
            // 恢复写入已发生（成功或回滚未完成）而状态未能持久化：不得宣称状态已保存。
            job.warnings.push("恢复目标可能已改变；请以恢复报告/registry 快照人工核对，并按要求冷重启。");
            if (terminalMessage && terminalPhase === "done") terminalMessage = "恢复完成（需要冷重启；但 state.json 保存失败，重启后结果可能不可见）";
          }
          if (runtime.logger) runtime.logger.error("任务状态持久化失败 kind=" + kind + "：" + saved.error);
        }
      } catch (cleanupError) {
        // 任何收尾异常都必须被记录；finally 仍会发布终态，不能让任务永久停在 running。
        job.warnings.push("任务收尾异常：" + util.errText(cleanupError));
        if (runtime.logger) runtime.logger.error("任务收尾异常 kind=" + kind + "：" + util.errText(cleanupError));
      } finally {
        if (!readOnlyJob && writeGate && writeGate.owner === "backup-job:" + kind) {
          writeGate.owner = null;
        }
        job.finalizing = false;
        job.running = false;
        job.finishedAt = util.nowIso();
        job.phase = terminalPhase;
        job.percent = terminalPercent;
        job.message = terminalMessage || job.message;
        try {
          notifyJobFinished(runtime);
        } catch (notifyError) {
          if (runtime.logger) runtime.logger.error("自动触发后继调度异常：" + util.errText(notifyError));
        }
      }
    }
  })();
  // 兜底：任务运行器自身若出现未捕获异常，也必须释放任务槽与写入门禁，不能让按钮永久禁用。
  Promise.resolve(jobRunner).catch(function (runnerError) {
    try {
      if (runtime.logger) runtime.logger.error("任务运行器异常 kind=" + kind + "：" + util.errText(runnerError));
    } catch (_) { /* ignore */ }
    if (job.running === true) {
      job.error = job.error || buildJobError(runnerError);
      job.phase = "failed";
      job.running = false;
      job.finalizing = false;
      job.finishedAt = util.nowIso();
    }
    if (!readOnlyJob && writeGate && writeGate.owner === "backup-job:" + kind) writeGate.owner = null;
    try { notifyJobFinished(runtime); } catch (_) { /* ignore */ }
  });
  return job.id;
}

// 仅供 Node 行为测试构造确定性任务（例如在任务运行中注入锁释放失败）。
// 与生产路由走同一个 startJob，不替换锁/state/任务状态机。
export function startJobForTests(runtime, kind, taskFactory, options) {
  return startJob(runtime, kind, taskFactory, options);
}

// 仅供 Node 测试驱动启动补备（r19.7 起不再有周期定时自动基线）。
export function runBaselineTaskForTests(runtime) {
  return runStartupCatchup(runtime, runtime.auto ? runtime.auto.epoch : 0);
}

export function scheduleStartupTasksForTests(runtime) {
  scheduleStartupTasks(runtime);
}

export function detectHostSidePluginFailuresForTests(runtime) {
  return detectHostSidePluginFailures(runtime);
}

/** 触发来源只接受服务端常量或结构化判定；缺失时不再按任务类型猜测默认值。 */
function resolveTriggerSource(kind, requested, decision) {
  if (decision) {
    if (!fmt.isValidBackupDecision(decision, undefined, kind)) {
      throw util.errorWithCode("BACKUP_DECISION_INVALID", "备份判定无效或与任务类型不一致", 500);
    }
    return decision.triggerSource;
  }
  if (BACKUP_JOB_KINDS.indexOf(kind) !== -1) {
    throw util.errorWithCode("BACKUP_DECISION_REQUIRED", "备份任务缺少明确判定（kind=" + kind + "）", 500);
  }
  if (requested === undefined || requested === null || requested === "") return null;
  if (TRIGGER_SOURCE_VALUES.indexOf(requested) === -1) {
    throw util.errorWithCode("TRIGGER_SOURCE_INVALID", "非法的备份触发来源（只接受服务端常量）：" + String(requested), 500);
  }
  return requested;
}

/** r19.18：仅保留可安全落盘/展示的 writer-lock 诊断摘要（不含 token/文件内容）。 */
function sanitizeRuntimeLockForState(source) {
  if (!source || typeof source !== "object") return null;
  function text(value, max) {
    return typeof value === "string" ? value.slice(0, max || 240) : null;
  }
  function intOrNull(value) {
    return Number.isInteger(value) ? value : null;
  }
  var preExisting = Array.isArray(source.preExisting)
    ? source.preExisting.slice(0, 10).map(function (item) {
        return {
          path: text(item && item.path, 400),
          role: text(item && item.role, 40),
          state: text(item && item.state, 64),
          owner: text(item && item.owner, 80),
          pid: item && intOrNull(item.pid),
          jobId: text(item && item.jobId, 120),
          alive: !!(item && item.alive === true),
          empty: !!(item && item.empty === true),
          mtimeMs: item && Number.isFinite(item.mtimeMs) ? item.mtimeMs : null,
          action: text(item && item.action, 64),
          quarantinedTo: text(item && item.quarantinedTo, 400),
          error: text(item && item.error, 240),
        };
      })
    : [];
  var quarantined = Array.isArray(source.quarantined)
    ? source.quarantined.slice(0, 10).map(function (item) {
        return {
          from: text(item && item.from, 400),
          to: text(item && item.to, 400),
          owner: text(item && item.owner, 80),
          pid: item && intOrNull(item.pid),
        };
      })
    : [];
  var releaseResults = Array.isArray(source.releaseResults)
    ? source.releaseResults.slice(0, 10).map(function (item) {
        return {
          path: text(item && item.path, 400),
          ok: !!(item && item.ok === true),
          released: !!(item && item.released === true),
          reason: text(item && item.reason, 80),
          error: text(item && item.error, 240),
        };
      })
    : [];
  var skipped = source.skippedBackupLocks && typeof source.skippedBackupLocks === "object" ? source.skippedBackupLocks : null;
  return {
    primaryPath: text(source.primaryPath, 400),
    acquiredByThisTask: source.acquiredByThisTask === true,
    adoptedTaskLocks: intOrNull(source.adoptedTaskLocks) || 0,
    taskOwned: source.taskOwned === true,
    releasedCount: intOrNull(source.releasedCount) || 0,
    releaseOk: source.releaseOk !== false,
    releaseResults: releaseResults,
    preExisting: preExisting,
    quarantined: quarantined,
    skippedBackupLocks: skipped
      ? {
          count: intOrNull(skipped.count) || 0,
          workspaceFiles: intOrNull(skipped.workspaceFiles) || 0,
          pluginFiles: intOrNull(skipped.pluginFiles) || 0,
          entries: Array.isArray(skipped.entries)
            ? skipped.entries.slice(0, 20).map(function (item) {
                return { rel: text(item && item.rel, 400), kind: text(item && item.kind, 32), reason: text(item && item.reason, 160) };
              })
            : [],
        }
      : null,
    prunedStagingEntries: intOrNull(source.prunedStagingEntries) || 0,
    pruneFailures: Array.isArray(source.pruneFailures)
      ? source.pruneFailures.slice(0, 10).map(function (item) {
          return { entry: text(item && item.entry, 400), error: text(item && item.error, 240) };
        })
      : [],
    warnings: Array.isArray(source.warnings) ? source.warnings.slice(0, 20).map(function (item) { return text(item, 500); }) : [],
  };
}

function finalizeJobState(runtime, kind, result, error, triggerSource, decision) {
  try {
    if (kind === "baseline" || kind === "manual" || kind === "emergency" || kind === "pre-restore") {
      var isAutomatic = !!(decision && decision.automatic === true);
      if (error || !result || result.ok !== true) {
        // 失败/异常：保留可追溯待补备标记与已累计次数；同一事件不会重复累计（answerSeen 去重），下次仍可重试。
        if (isAutomatic && runtime.auto) {
          runtime.auto.runningMarkerSeq = null;
          runtime.auto.runningAnswerCount = 0;
        }
        return;
      }
      var source = triggerSource || result.triggerSource || null;
      var record = {
        file: result.file,
        name: result.name,
        kind: kind,
        formatVersion: result.formatVersion || fmt.BACKUP_FORMAT_VERSION,
        subtype: result.subtype || "full",
        incremental: result.incremental || null,
        backupAction: decision ? decision.action : (result.backupAction || null),
        createdAt: result.createdAt,
        size: result.size,
        sha256: result.sha256,
        verifiedAt: result.verifiedAt || util.nowIso(),
        counts: result.counts || null,
        workspaceScope: result.workspaceScope === "excluded" ? "excluded" : "included",
        triggerSource: source,
        healthy: result.healthy === true,
        incompleteSessions: Array.isArray(result.incompleteSessions) ? result.incompleteSessions.slice(0, 50) : [],
      };
      recordBackupOrigin(runtime, {
        jobId: result.jobId || null,
        file: result.file,
        name: result.name,
        kind: kind,
        triggerSource: source,
        healthy: result.healthy === true,
        at: result.createdAt || util.nowIso(),
      });
      if (kind === "baseline") runtime.state.lastBaseline = record;
      else if (kind === "manual") runtime.state.lastManual = record;
      else if (kind === "emergency") runtime.state.lastEmergency = record;
      else runtime.state.lastPreRestore = record;
      if (kind === "baseline") {
        runtime.incrementalHead = {
          file: result.file || null,
          name: result.name || null,
          subtype: record.subtype,
          workspaceScope: record.workspaceScope,
          chainId: record.incremental && record.incremental.chainId ? record.incremental.chainId : null,
          index: record.incremental && Number.isSafeInteger(record.incremental.index) ? record.incremental.index : 0,
          isFullBaseline: record.incremental ? record.incremental.isFullBaseline === true : true,
        };
      }
      runtime.state.lastBackupAt = record.createdAt;
      // “健康基线”只指 baseline；manual/emergency/pre-restore 即使是健康快照也不冒充健康基线。
      if (kind === "baseline" && result.healthy === true) {
        runtime.state.lastHealthyBackup = record;
      }
      if (isAutomatic || AUTOMATIC_TRIGGER_SOURCES.indexOf(source) !== -1) {
        runtime.state.lastAutoBackup = record;
        if (result.healthy === true && runtime.auto) {
          var marker = runtime.state.pendingCatchupBackup;
          var activeSeq = runtime.auto.runningMarkerSeq;
          // 只清除本次任务启动时使用的那一条标记；备份期间新到的回答完成事件必须保留，
          // 由 notifyJobFinished 合并后最多再补一份。
          if (fmt.isValidPendingAnswerMarker(marker) && activeSeq !== null && marker.seq === activeSeq) {
            runtime.state.pendingCatchupBackup = null;
          }
        }
        // 成功发布自动健康基线后开始下一轮计数：只扣除本次任务启动时已累计的应答数；
        // 备份期间新到达的回答事件继续保留在 answerCount 中，下一轮不会被重复累计。
        if (isAutomatic) {
          var consumedAnswers = runtime.auto && Number.isSafeInteger(runtime.auto.runningAnswerCount) ? runtime.auto.runningAnswerCount : 0;
          if (consumedAnswers > 0) {
            var currentCount = Number.isSafeInteger(runtime.state.answerCount) ? runtime.state.answerCount : 0;
            runtime.state.answerCount = Math.max(0, currentCount - consumedAnswers);
          }
          if (runtime.auto) runtime.auto.runningAnswerCount = 0;
        }
      }
      if (isAutomatic && runtime.auto) runtime.auto.runningMarkerSeq = null;
      if (result.cleanup) {
        runtime.state.lastCleanup = Object.assign({ at: util.nowIso(), triggerFile: result.file || null, triggerKind: kind }, result.cleanup);
      }
      // 只有“真实异常抢备成功”才写本次启动的节流标记；
      // manual/baseline 绝不能改变 emergency 的本次启动状态。
      if (kind === "emergency") runtime.state.emergencyBootId = runtime.bootId;
      // 备份引擎在发布前后都实际重新读取校验过；把该结果记入校验缓存，
      // 仅用于展示“确实校验通过”的备份（不是“有旁文件”）。
      if (result.file && result.sha256) {
        runtime.state.verified = runtime.state.verified && typeof runtime.state.verified === "object" ? runtime.state.verified : {};
        runtime.state.verified[result.file] = {
          sha256: result.sha256,
          size: result.size,
          verifiedAt: result.verifiedAt || util.nowIso(),
          source: "backup",
        };
      }
    } else if (kind === "restore") {
      // 失败报告也必须持久化：不能因为 error 参数存在就直接 return。
      var source = result && typeof result === "object" ? result : error && error.restoreReport ? error.restoreReport : null;
      if (!source) return;
      var preSnapshot = source.preRestoreBackup && typeof source.preRestoreBackup === "object" ? source.preRestoreBackup : null;
      runtime.state.lastRestore = {
        ok: source.ok === true,
        restoreMode: source.restoreMode || null,
        crossVersion: source.crossVersion === true || source.restoreMode === "cross-version",
        stage: source.stage || null,
        needsColdRestart: source.needsColdRestart === true,
        rolledBack: source.ok === true ? false : source.rolledBack === true,
        rollbackFailures: source.ok === true ? [] : source.rollbackFailures || [],
        rollbackWarnings: source.ok === true ? [] : source.rollbackWarnings || [],
        rollbackMessages: source.ok === true ? [] : source.rollbackMessages || [],
        registrySnapshotPath: source.registrySnapshotPath || null,
        error: source.ok === true ? null : source.error || util.errText(error) || "恢复失败",
        code: source.ok === true ? null : source.code || (error && error.code) || "RESTORE_FAILED",
        noTargetChanges: source.noTargetChanges === true,
        reportText: source.reportText || "",
        finishedAt: source.finishedAt || util.nowIso(),
        counts: {
          sessions: source.restoredSessions,
          workspaces: source.restoredWorkspaces,
          files: source.restoredWorkspaceFiles,
          attachments: source.restoredAttachments,
          plugins: Array.isArray(source.restoredPlugins) ? source.restoredPlugins.length : 0,
        },
        titleCache: {
          files: Number.isFinite(source.restoredTitleCacheFiles) ? source.restoredTitleCacheFiles : 0,
          restoredTitles: Number.isFinite(source.restoredTitles) ? source.restoredTitles : 0,
          untitledSessions: Number.isFinite(source.untitledSessions) ? source.untitledSessions : 0,
        },
        pluginRestore: source.pluginRestore && typeof source.pluginRestore === "object" ? {
          hasPayload: source.pluginRestore.hasPayload === true,
          legacyOnly: source.pluginRestore.legacyOnly === true,
          plugins: Array.isArray(source.pluginRestore.plugins) ? source.pluginRestore.plugins.slice(0, 50) : [],
          legacyPlugins: Array.isArray(source.pluginRestore.legacyPlugins) ? source.pluginRestore.legacyPlugins.slice(0, 50) : [],
          skippedCurrentRescue: Array.isArray(source.pluginRestore.skippedCurrentRescue) ? source.pluginRestore.skippedCurrentRescue.slice(0, 20) : [],
          riskyPlugins: Array.isArray(source.pluginRestore.riskyPlugins) ? source.pluginRestore.riskyPlugins.slice(0, 50) : [],
          riskyCount: Number.isFinite(source.pluginRestore.riskyCount) ? source.pluginRestore.riskyCount : 0,
          riskToken: typeof source.pluginRestore.riskToken === "string" ? source.pluginRestore.riskToken : "",
          installedPluginIds: Array.isArray(source.pluginRestore.installedPluginIds) ? source.pluginRestore.installedPluginIds.slice(0, 100) : [],
          installedPackages: Array.isArray(source.pluginRestore.installedPackages) ? source.pluginRestore.installedPackages.slice(0, 100) : [],
          installedFiles: Number.isFinite(source.pluginRestore.installedFiles) ? source.pluginRestore.installedFiles : 0,
          allRestoredPluginsDefaultOff: true,
          defaultOffMechanism: typeof source.pluginRestore.defaultOffMechanism === "string" ? source.pluginRestore.defaultOffMechanism : "",
          notice: typeof source.pluginRestore.notice === "string" ? source.pluginRestore.notice : "",
          legacyNotice: typeof source.pluginRestore.legacyNotice === "string" ? source.pluginRestore.legacyNotice : "",
        } : null,
        skipped: Array.isArray(source.skipped) ? source.skipped.slice(0, 50) : [],
        warnings: Array.isArray(source.warnings) ? source.warnings.slice(0, 50) : [],
        runtimeLock: sanitizeRuntimeLockForState(source.runtimeLock),
        preRestoreBackup: preSnapshot
          ? {
              created: preSnapshot.created === true,
              skipped: preSnapshot.skipped === true,
              reason: typeof preSnapshot.reason === "string" ? preSnapshot.reason : "",
              file: preSnapshot.file || null,
              name: preSnapshot.name || null,
              sha256: preSnapshot.sha256 || null,
              size: Number.isFinite(preSnapshot.size) ? preSnapshot.size : null,
            }
          : null,
      };
      if (preSnapshot && preSnapshot.created === true && preSnapshot.file && preSnapshot.sha256) {
        runtime.state.lastPreRestore = {
          file: preSnapshot.file,
          name: preSnapshot.name,
          kind: "pre-restore",
          workspaceScope: "included",
          backupAction: "restore-pre-snapshot",
          createdAt: preSnapshot.createdAt || util.nowIso(),
          size: preSnapshot.size,
          sha256: preSnapshot.sha256,
          verifiedAt: preSnapshot.verifiedAt || util.nowIso(),
          triggerSource: "restore-pre-snapshot",
          healthy: preSnapshot.healthy === true,
        };
        recordBackupOrigin(runtime, {
          jobId: preSnapshot.jobId || null,
          file: preSnapshot.file,
          name: preSnapshot.name,
          kind: "pre-restore",
          triggerSource: "restore-pre-snapshot",
          at: preSnapshot.createdAt || util.nowIso(),
        });
        runtime.state.verified = runtime.state.verified && typeof runtime.state.verified === "object" ? runtime.state.verified : {};
        runtime.state.verified[preSnapshot.file] = {
          sha256: preSnapshot.sha256,
          size: preSnapshot.size,
          verifiedAt: preSnapshot.verifiedAt || util.nowIso(),
          source: "backup",
        };
      }
      if (source.ok === true) runtime.state.pendingRestart = true;
      else if (source.needsColdRestart === true) runtime.state.pendingRestart = true;
    }
  } catch (finalizeError) {
    if (runtime.logger) runtime.logger.error("更新持久任务状态失败：" + util.errText(finalizeError));
  }
}

// ── r19.7：自动备份触发（回答完成 / 启动补备）与设置快照 ──────────────────

function isAutoBackupRuntimeAllowed(runtime) {
  return !!(
    runtime &&
    runtime.started === true &&
    runtime.readOnly !== true &&
    runtime.writeBlocked !== true &&
    runtime.paths &&
    runtime.paths.profileConfirmed === true &&
    autoWritesPaused(runtime) !== true
  );
}

function isAutoTriggerEnabled(runtime, trigger) {
  if (!isAutoBackupRuntimeAllowed(runtime)) return false;
  if (runtime.auto && runtime.auto.settingsSavingCount > 0) return false;
  var state = runtime.settingsState;
  if (!state || state.corrupt === true || state.configCorrupt === true) return false;
  var auto = state.settings && state.settings.autoBackup ? state.settings.autoBackup : null;
  if (!auto || auto.enabled !== true) return false;
  if (trigger === "afterAnswer") return auto.afterAnswer === true;
  if (trigger === "startupCatchup") return auto.startupCatchup === true;
  return false;
}

/** 仅判断“自动备份总开关 + 回答完成开关”是否开启；不把 settingsSavingCount 计入，
 * 供回答事件进入保存窗口前判定“是否应计数/延后”（关闭时不得创建回答完成标记）。 */
function isAutoAnswerCountingEnabled(runtime) {
  if (!isAutoBackupRuntimeAllowed(runtime)) return false;
  var state = runtime.settingsState;
  if (!state || state.corrupt === true || state.configCorrupt === true) return false;
  var auto = state.settings && state.settings.autoBackup ? state.settings.autoBackup : null;
  return !!(auto && auto.enabled === true && auto.afterAnswer === true);
}

function countStateSnapshot(runtime) {
  var state = runtime && runtime.state ? runtime.state : {};
  var count = Number.isSafeInteger(state.answerCount) && state.answerCount >= 0 ? state.answerCount : 0;
  var threshold = effectiveAnswerEvery(runtime);
  var marker = state.pendingCatchupBackup;
  var markerValid = fmt.isValidPendingAnswerMarker(marker);
  return {
    count: count,
    threshold: threshold,
    remaining: Math.max(0, threshold - count),
    thresholdMet: count >= threshold,
    lastCounted: state.lastAnswerCounted || null,
    pendingMarker: markerValid
      ? {
          present: true,
          valid: true,
          seq: marker.seq,
          eventAt: marker.eventAt,
          sessionId: marker.sessionId || null,
          turn: marker.turn === undefined ? null : marker.turn,
          eventSeq: marker.eventSeq === undefined ? null : marker.eventSeq,
          count: marker.count === undefined ? null : marker.count,
        }
      : { present: marker !== undefined && marker !== null, valid: false, ignoredReason: marker !== undefined && marker !== null ? "invalid-or-legacy-marker" : "" },
    dedupSessions: Object.keys(state.answerSeen && typeof state.answerSeen === "object" ? state.answerSeen : {}).length,
  };
}

/** 自动基线增量链进度：由最新自动基线的 chainId/index/subtype 推导下一次自动备份走全量还是增量。 */
function incrementalProgressSnapshot(runtime, headOverride) {
  var incrementalEvery = effectiveIncrementalEvery(runtime);
  var state = runtime && runtime.state ? runtime.state : {};
  var head = headOverride || null;
  if (!head) {
    var record = state.lastAutoBackup && typeof state.lastAutoBackup === "object" && state.lastAutoBackup.kind === "baseline"
      ? state.lastAutoBackup
      : (state.lastHealthyBackup && typeof state.lastHealthyBackup === "object" ? state.lastHealthyBackup : null);
    if (record) {
      head = {
        file: record.file || null,
        name: record.name || null,
        subtype: record.subtype || "full",
        workspaceScope: record.workspaceScope,
        chainId: record.incremental && record.incremental.chainId ? record.incremental.chainId : (record.chainId || null),
        index: Number.isSafeInteger(record.incremental && record.incremental.index) ? record.incremental.index : (Number.isSafeInteger(record.chainIndex) ? record.chainIndex : null),
        isFullBaseline: record.incremental ? record.incremental.isFullBaseline === true : null,
      };
    }
  }
  // 链头是 full 基线但未带 index 时按 index 0 处理（下一次自动备份为增量）；
  // 完全没有基线时才把下一次视为新的全量基线。
  var index = head && Number.isSafeInteger(head.index) ? head.index : (head ? 0 : null);
  var scopeChanged = !!head && (head.workspaceScope === "excluded" ? "excluded" : "included") !== effectiveWorkspaceScope(runtime);
  var nextIsFull = incrementalEvery <= 1 || index === null || index >= incrementalEvery || scopeChanged;
  return {
    incrementalEvery: incrementalEvery,
    chainId: head ? head.chainId || null : null,
    headFile: head ? head.file || head.name || null : null,
    headSubtype: head ? (head.subtype || "full") : null,
    incrementalsSinceFull: index === null ? 0 : index,
    nextIsFull: nextIsFull,
    nextSubtype: nextIsFull ? "full" : "incremental",
    nextIndex: nextIsFull ? 0 : index + 1,
    note: scopeChanged ? "工作区文件范围已变更：下一次自动备份将建立新的独立全量基线。" : incrementalEvery <= 1
      ? "增量周期为 1：每次自动备份都生成独立全量基线（关闭增量收益）。"
      : "每积累 " + incrementalEvery + " 个增量后，下一次自动备份生成新的独立全量基线。",
  };
}

function settingsSnapshot(runtime) {
  var state = runtime.settingsState || {
    source: "new-default",
    uiFilePresent: false,
    configPresent: false,
    corrupt: true,
    configCorrupt: false,
    loadError: "设置尚未加载",
    configError: "",
    settings: disabledAutoSettings(),
  };
  var paused = autoWritesPaused(runtime);
  var pausedReason = "";
  if (state.corrupt === true) pausedReason = state.loadError || "backup-settings.json 损坏";
  else if (state.configCorrupt === true) pausedReason = state.configError || "config.json 损坏";
  else if (runtime.config && runtime.config.__loadError) pausedReason = runtime.config.__loadError;
  return {
    source: state.source,
    uiFilePresent: state.uiFilePresent === true,
    configPresent: state.configPresent === true,
    corrupt: state.corrupt === true,
    configCorrupt: state.configCorrupt === true,
    paused: paused === true,
    loadError: state.corrupt ? state.loadError || "" : "",
    configError: state.configCorrupt ? state.configError || "" : "",
    pausedReason: pausedReason,
    includeWorkspaceFiles: effectiveWorkspaceScope(runtime) === "included",
    autoBackup: cloneAutoSettings(state.settings).autoBackup,
    cleanup: cloneAutoSettings(state.settings).cleanup,
    maxKeep: AUTO_KEEP_MAX,
    answerEveryDefault: ANSWER_EVERY_DEFAULT,
    incrementalEveryDefault: INCREMENTAL_EVERY_DEFAULT,
    answerEveryRange: { min: AUTO_EVERY_MIN, max: AUTO_EVERY_MAX },
    incrementalEveryRange: { min: AUTO_EVERY_MIN, max: AUTO_EVERY_MAX },
    answerProgress: countStateSnapshot(runtime),
    incrementalProgress: incrementalProgressSnapshot(runtime, runtime && runtime.incrementalHead ? runtime.incrementalHead : null),
    taskBusy: !!(runtime.job && runtime.job.running),
    answerEvent: Object.assign({}, runtime.answerEvent || {}),
    lastAnswer: runtime.auto ? runtime.auto.lastAnswerStatus || null : null,
    lastStartup: runtime.auto ? runtime.auto.lastStartupDecision || null : null,
    pendingAnswer: (function () {
      var marker = runtime.state.pendingCatchupBackup;
      var valid = fmt.isValidPendingAnswerMarker(marker);
      return {
        present: marker !== undefined && marker !== null,
        valid: valid,
        seq: valid ? marker.seq : null,
        eventAt: valid ? marker.eventAt : null,
        sessionId: valid ? marker.sessionId : null,
        turn: valid ? marker.turn : null,
        eventSeq: valid && Number.isSafeInteger(marker.eventSeq) ? marker.eventSeq : null,
        count: valid && Number.isSafeInteger(marker.count) ? marker.count : null,
        source: valid ? marker.source : null,
        ignoredReason: valid ? "" : (marker !== undefined && marker !== null ? "invalid-or-legacy-marker" : ""),
      };
    })(),
    lastCleanup: runtime.state.lastCleanup || null,
    lastAutoBackup: runtime.state.lastAutoBackup || null,
  };
}

function autoDelay(runtime, key, fallback) {
  var value = runtime && typeof runtime[key] === "number" && isFinite(runtime[key]) ? runtime[key] : NaN;
  return isFinite(value) && value >= 0 ? value : fallback;
}

function cancelAutoCallbacks(runtime) {
  if (!runtime || !runtime.auto) return;
  runtime.auto.epoch += 1;
  if (runtime.auto.answerTimer) {
    try { clearTimeout(runtime.auto.answerTimer); } catch (_) { /* ignore */ }
    runtime.auto.answerTimer = null;
  }
  if (runtime.auto.startupTimer) {
    try { clearTimeout(runtime.auto.startupTimer); } catch (_) { /* ignore */ }
    runtime.auto.startupTimer = null;
  }
  runtime.auto.pendingAfterJob = false;
  runtime.auto.pendingStartupCatchup = false;
  if (!runtime.auto.pendingDuringSettingsSave) {
    runtime.auto.pendingSession = null;
    runtime.auto.pendingEvent = null;
  }
}

/** 记录一条可追溯到真实 turn/end completed 事件的待补备标记。 */
function markPendingAnswerBackup(runtime, info) {
  if (!runtime || !runtime.auto) return null;
  runtime.auto.answerSeq += 1;
  var marker = {
    schemaVersion: 1,
    eventType: "turn/end",
    reasonKind: "completed",
    source: "session/event",
    eventAt: info && typeof info.eventAt === "string" && !isNaN(Date.parse(info.eventAt)) ? info.eventAt : util.nowIso(),
    seq: runtime.auto.answerSeq,
    sessionId: info && typeof info.sessionId === "string" && info.sessionId.length > 0 ? info.sessionId.slice(0, 200) : null,
    turn: info && typeof info.turn === "number" && isFinite(info.turn) ? info.turn : null,
    eventSeq: info && Number.isSafeInteger(info.eventSeq) && info.eventSeq >= 0 ? info.eventSeq : null,
    count: Number.isSafeInteger(runtime.state.answerCount) ? runtime.state.answerCount : null,
  };
  runtime.state.pendingCatchupBackup = marker;
  saveState(runtime).catch(function () { return undefined; });
  return marker;
}

function clearPendingAnswerBackup(runtime, reason) {
  if (!runtime) return;
  runtime.state.pendingCatchupBackup = null;
  if (runtime.auto) {
    runtime.auto.pendingSession = null;
    runtime.auto.pendingEvent = null;
    runtime.auto.pendingAfterJob = false;
    runtime.auto.ignoredPendingMarkerReason = reason || "";
  }
  saveState(runtime).catch(function () { return undefined; });
}

function scheduleStartupCatchup(runtime) {
  if (!runtime || !runtime.auto) return;
  if (runtime.auto.startupTimer) {
    try { clearTimeout(runtime.auto.startupTimer); } catch (_) { /* ignore */ }
    runtime.auto.startupTimer = null;
  }
  if (!runtime.started || !isAutoTriggerEnabled(runtime, "startupCatchup")) return;
  var epoch = runtime.auto.epoch;
  var delay = autoDelay(runtime, "startupCatchupDelayMs", AUTO_DEFAULT_STARTUP_CATCHUP_DELAY_MS);
  runtime.auto.startupTimer = setTimeout(function () {
    runtime.auto.startupTimer = null;
    if (epoch !== runtime.auto.epoch) return;
    runStartupCatchup(runtime, epoch).catch(function (error) {
      if (runtime.logger) runtime.logger.error("启动补备检查异常：" + util.errText(error));
    });
  }, Math.max(0, delay));
  try {
    if (runtime.auto.startupTimer && typeof runtime.auto.startupTimer.unref === "function") runtime.auto.startupTimer.unref();
  } catch (_) {
    // ignore
  }
}

async function sessionIdentitySignature(runtime) {
  var scan = await scanSessionArtifacts(runtime.paths, { tolerateErrors: true });
  if (!scan || scan.known !== true) {
    return { known: false, signature: null, count: 0, reason: scan && scan.warnings && scan.warnings.length ? scan.warnings.join("; ") : "无法确认 sessions 目录状态" };
  }
  var parts = [];
  for (var i = 0; i < scan.artifacts.length; i += 1) {
    var art = scan.artifacts[i];
    try {
      var identity = await util.statIdentity(art.filePath);
      parts.push(art.filePath + ":" + identity.size + ":" + identity.mtimeNs + ":" + identity.ctimeNs);
    } catch (error) {
      if (error && error.code === "ENOENT") continue;
      return { known: false, signature: null, count: scan.artifacts.length, reason: "读取会话文件状态失败：" + util.errText(error) };
    }
  }
  parts.sort();
  return { known: true, signature: parts.join("|"), count: scan.artifacts.length, reason: "" };
}

async function waitForSessionsStable(runtime, epoch) {
  var quietMs = autoDelay(runtime, "answerStableQuietMs", AUTO_DEFAULT_ANSWER_DEBOUNCE_MS);
  var pollMs = Math.max(1, autoDelay(runtime, "answerStablePollMs", AUTO_DEFAULT_STABLE_POLL_MS));
  var maxWaitMs = autoDelay(runtime, "answerStableMaxWaitMs", AUTO_DEFAULT_STABLE_MAX_WAIT_MS);
  var started = Date.now();
  var lastSignature = null;
  var stableSince = 0;
  for (;;) {
    if (epoch !== runtime.auto.epoch) return { stable: false, reason: "设置已变更，旧回调失效", aborted: true };
    if (!isAutoTriggerEnabled(runtime, "afterAnswer")) return { stable: false, reason: "回答完成后备份已关闭", aborted: true };
    var current = await sessionIdentitySignature(runtime);
    if (!current.known) return { stable: false, reason: "会话文件状态无法确认：" + current.reason, unstable: true };
    var now = Date.now();
    if (lastSignature !== null && current.signature === lastSignature) {
      if (now - stableSince >= quietMs) return { stable: true, reason: "", count: current.count };
    } else {
      lastSignature = current.signature;
      stableSince = now;
    }
    if (now - started >= maxWaitMs) {
      return { stable: false, reason: "会话仍在写入或状态未稳定（等待窗口内持续变化）", unstable: true };
    }
    await util.sleep(pollMs);
  }
}

async function flushPendingSessionBestEffort(runtime) {
  var session = runtime.auto.pendingSession;
  if (!session) return;
  try {
    var sessionsService = runtime.ctx && typeof runtime.ctx.get === "function" ? runtime.ctx.get("sessions") : null;
    if (sessionsService && typeof sessionsService.flush === "function") {
      await sessionsService.flush(session);
    }
  } catch (error) {
    if (runtime.logger) runtime.logger.error("会话 durability flush 失败（继续等待文件稳定）：" + util.errText(error));
  }
}

/** 从 session/event 提取应答事件真实身份：必须能绑定 session、turn 与事件序号才能去重累计。 */
function extractAnswerIdentity(session, event) {
  var data = event && event.data && typeof event.data === "object" ? event.data : {};
  var sessionId = null;
  if (session && typeof session.id === "string" && session.id.length > 0) sessionId = session.id;
  else if (typeof event.sessionId === "string" && event.sessionId.length > 0) sessionId = event.sessionId;
  else if (typeof data.sessionId === "string" && data.sessionId.length > 0) sessionId = data.sessionId;
  var turn = Number.isSafeInteger(data.turn) && data.turn >= 0 ? data.turn : (Number.isSafeInteger(event.turn) && event.turn >= 0 ? event.turn : null);
  var eventSeq = null;
  if (Number.isSafeInteger(event.seq) && event.seq >= 0) eventSeq = event.seq;
  else if (Number.isSafeInteger(data.seq) && data.seq >= 0) eventSeq = data.seq;
  return { sessionId: sessionId, turn: turn, eventSeq: eventSeq };
}

function isDuplicateAnswerEvent(runtime, identity) {
  if (!identity || !identity.sessionId || identity.eventSeq === null) return false;
  var seen = runtime.state.answerSeen && typeof runtime.state.answerSeen === "object" ? runtime.state.answerSeen : null;
  if (!seen) return false;
  var record = seen[identity.sessionId];
  if (!record || typeof record !== "object") return false;
  return Number.isSafeInteger(record.maxSeq) && identity.eventSeq <= record.maxSeq;
}

function markAnswerSeen(runtime, identity, at) {
  var seen = runtime.state.answerSeen && typeof runtime.state.answerSeen === "object" ? runtime.state.answerSeen : (runtime.state.answerSeen = {});
  var current = seen[identity.sessionId] && typeof seen[identity.sessionId] === "object" ? seen[identity.sessionId] : {};
  var maxSeq = Number.isSafeInteger(current.maxSeq) ? current.maxSeq : -1;
  if (identity.eventSeq > maxSeq) maxSeq = identity.eventSeq;
  seen[identity.sessionId] = {
    maxSeq: maxSeq,
    lastTurn: identity.turn,
    lastSeq: identity.eventSeq,
    updatedAt: at,
  };
  boundAnswerSeen(runtime.state);
}

function handleSessionEvent(runtime, session, event) {
  if (!runtime.answerEvent || runtime.answerEvent.available !== true || runtime.answerEvent.subscribed !== true) {
    return { triggered: false, reason: "answer-event-unavailable" };
  }
  if (!event || event.type !== "turn/end") return { triggered: false, reason: "not-turn-end" };
  var reason = event.data && event.data.reason && typeof event.data.reason === "object" ? event.data.reason : null;
  if (!reason || reason.kind !== "completed") return { triggered: false, reason: "turn-not-completed" };
  // r19.17：默认关闭自动备份时不计数、不创建待处理标记；用户明确开启“回答完成后备份”后才累计。
  if (!isAutoAnswerCountingEnabled(runtime)) {
    return { triggered: false, counted: false, reason: "auto-backup-disabled" };
  }
  var now = util.nowIso();
  runtime.answerEvent.lastEventAt = now;
  runtime.answerEvent.lastTurn = event.data && typeof event.data.turn === "number" ? event.data.turn : null;
  var identity = extractAnswerIdentity(session, event);
  var eventInfo = {
    eventType: "turn/end",
    reasonKind: "completed",
    source: "session/event",
    sessionId: identity.sessionId,
    turn: identity.turn,
    eventSeq: identity.eventSeq,
    eventAt: now,
  };
  // 只累计真实、可去重的事件：必须能绑定 session + turn + 事件序号；页面事件/流式片段/取消/异常不会到达这里，
  // 但缺少身份字段的事件无法去重，按“不可追溯”忽略并记录原因，不触发自动备份。
  if (!identity.sessionId || identity.turn === null || identity.eventSeq === null) {
    runtime.auto.lastAnswerStatus = {
      state: "ignored-unidentifiable",
      at: now,
      reason: "turn/end completed 事件缺少可去重的 session/turn/事件序号；不累计、不触发自动备份",
    };
    return { triggered: false, counted: false, reason: "unidentifiable-answer-event" };
  }
  if (isDuplicateAnswerEvent(runtime, identity)) {
    runtime.auto.lastAnswerStatus = {
      state: "duplicate",
      at: now,
      reason: "同一 session/turn/事件序号的 turn/end completed 已累计过，不重复计数（进程重载后仍去重）",
      sessionId: identity.sessionId,
      turn: identity.turn,
      eventSeq: identity.eventSeq,
    };
    return { triggered: false, counted: false, duplicate: true, reason: "duplicate-answer-event" };
  }
  markAnswerSeen(runtime, identity, now);
  runtime.state.answerCount = (Number.isSafeInteger(runtime.state.answerCount) ? runtime.state.answerCount : 0) + 1;
  runtime.state.lastAnswerCounted = {
    sessionId: identity.sessionId,
    turn: identity.turn,
    eventSeq: identity.eventSeq,
    at: now,
    count: runtime.state.answerCount,
  };
  runtime.auto.lastAnswerCounted = runtime.state.lastAnswerCounted;
  runtime.auto.pendingSession = session || null;
  markPendingAnswerBackup(runtime, eventInfo);
  var threshold = effectiveAnswerEvery(runtime);
  var count = runtime.state.answerCount;
  var thresholdMet = count >= threshold;
  runtime.auto.lastAnswerStatus = thresholdMet
    ? {
        state: "threshold-reached",
        at: now,
        count: count,
        threshold: threshold,
        remaining: 0,
        sessionId: identity.sessionId,
        turn: identity.turn,
        eventSeq: identity.eventSeq,
      }
    : {
        state: "counted",
        at: now,
        count: count,
        threshold: threshold,
        remaining: threshold - count,
        sessionId: identity.sessionId,
        turn: identity.turn,
        eventSeq: identity.eventSeq,
      };
  if (runtime.auto && runtime.auto.settingsSavingCount > 0) {
    runtime.auto.pendingDuringSettingsSave = true;
    runtime.auto.pendingEvent = eventInfo;
    return { triggered: false, counted: true, deferred: true, reason: "settings-saving", count: count, threshold: threshold };
  }
  if (!thresholdMet) {
    // 未达到“每 N 次回答备份一次”的阈值：只累计并显示进度，不启动备份。
    return { triggered: true, counted: true, deferred: true, reason: "threshold-not-reached", count: count, threshold: threshold, remaining: threshold - count };
  }
  if (!isAutoTriggerEnabled(runtime, "afterAnswer")) {
    return { triggered: false, counted: true, reason: "after-answer-disabled-or-not-ready", count: count, threshold: threshold };
  }
  if (runtime.job && runtime.job.running) {
    runtime.auto.pendingAfterJob = true;
    return { triggered: true, counted: true, deferred: true, reason: "job-running", count: count, threshold: threshold };
  }
  scheduleAnswerStableCheck(runtime);
  return { triggered: true, counted: true, deferred: false, reason: "threshold-reached", count: count, threshold: threshold };
}

function scheduleAnswerStableCheck(runtime) {
  if (!runtime || !runtime.auto) return;
  if (runtime.auto.answerTimer) return;
  var epoch = runtime.auto.epoch;
  runtime.auto.answerTimer = setTimeout(function () {
    runtime.auto.answerTimer = null;
    if (epoch !== runtime.auto.epoch) return;
    runAnswerBackup(runtime, epoch).catch(function (error) {
      if (runtime.logger) runtime.logger.error("回答完成后备份异常：" + util.errText(error));
    });
  }, 0);
  try {
    if (runtime.auto.answerTimer && typeof runtime.auto.answerTimer.unref === "function") runtime.auto.answerTimer.unref();
  } catch (_) {
    // ignore
  }
}

async function runAnswerBackup(runtime, epoch) {
  // 同一时间只允许一条“回答完成→稳定等待→启动基线”链；期间再次完成回答只记一次待补，
  // 当前链结束后最多补一份，绝不并发启动两个自动备份。
  if (runtime.auto.answerRunInFlight) {
    runtime.auto.pendingAnswerRerun = true;
    return { deferred: true, reason: "answer-run-in-flight" };
  }
  runtime.auto.answerRunInFlight = true;
  try {
    return await runAnswerBackupUnlocked(runtime, epoch);
  } finally {
    runtime.auto.answerRunInFlight = false;
    if (runtime.auto.pendingAnswerRerun) {
      runtime.auto.pendingAnswerRerun = false;
      if (isAutoTriggerEnabled(runtime, "afterAnswer") && !(runtime.job && runtime.job.running)) {
        scheduleAnswerStableCheck(runtime);
      }
    }
  }
}

async function runAnswerBackupUnlocked(runtime, epoch) {
  if (epoch !== runtime.auto.epoch) return { skipped: true, reason: "stale-epoch" };
  if (!isAutoTriggerEnabled(runtime, "afterAnswer")) return { skipped: true, reason: "after-answer-disabled" };
  if ((Number.isSafeInteger(runtime.state.answerCount) ? runtime.state.answerCount : 0) < effectiveAnswerEvery(runtime)) {
    return { skipped: true, reason: "answer-threshold-not-reached" };
  }
  if (runtime.job && runtime.job.running) {
    runtime.auto.pendingAfterJob = true;
    return { deferred: true, reason: "job-running" };
  }
  await flushPendingSessionBestEffort(runtime);
  if (epoch !== runtime.auto.epoch) return { skipped: true, reason: "stale-epoch" };
  var stable = await waitForSessionsStable(runtime, epoch);
  if (epoch !== runtime.auto.epoch) return { skipped: true, reason: "stale-epoch" };
  if (!stable.stable) {
    runtime.auto.lastAnswerStatus = { state: stable.aborted ? "cancelled" : "unstable", at: util.nowIso(), reason: stable.reason || "会话仍在写入或状态未稳定" };
    return { skipped: true, reason: stable.reason || "unstable" };
  }
  if (runtime.job && runtime.job.running) {
    runtime.auto.pendingAfterJob = true;
    return { deferred: true, reason: "job-running" };
  }
  if (!isAutoTriggerEnabled(runtime, "afterAnswer")) return { skipped: true, reason: "after-answer-disabled" };
  if ((Number.isSafeInteger(runtime.state.answerCount) ? runtime.state.answerCount : 0) < effectiveAnswerEvery(runtime)) {
    return { skipped: true, reason: "answer-threshold-not-reached" };
  }
  runtime.auto.pendingAfterJob = false;
  runtime.auto.pendingSession = null;
  var started = startAutomaticBackup(runtime, TRIGGER_SOURCES.ANSWER_COMPLETE, epoch);
  runtime.auto.lastAnswerStatus = started.started
    ? { state: "started", at: util.nowIso(), jobId: started.jobId || null, reason: "" }
    : { state: "not-started", at: util.nowIso(), jobId: null, reason: started.reason || "未能启动自动备份" };
  return started;
}

async function findLatestHealthyBackup(runtime) {
  var entries = [];
  try {
    entries = await util.listBackupEntries(runtime.paths.backupDir);
  } catch (_) {
    return null;
  }
  // 启动补备只与“健康基线”（baseline）比较；manual/emergency/pre-restore 不能冒充健康基线。
  var recognized = entries.filter(function (entry) { return entry && entry.recognized === true && entry.kind === "baseline"; });
  recognized.sort(function (a, b) {
    var at = Date.parse(a.mtime);
    var bt = Date.parse(b.mtime);
    if (isFinite(at) && isFinite(bt) && at !== bt) return bt - at;
    return a.name < b.name ? 1 : a.name > b.name ? -1 : 0;
  });
  function usable(health) {
    return !!(health && health.healthy === true && health.verified === true && health.kind === "baseline" && health.kindConsistent !== false && health.subtypeConsistent !== false);
  }
  // 优先核对上次成功健康基线（持久记录 + 内存校验缓存），最多再校验 8 个最新候选；
  // 不在启动补备阶段对全部历史基线做完整 ZIP 校验，避免与救援首页争用 I/O。
  var cachedRecord = runtime.state && runtime.state.lastHealthyBackup && typeof runtime.state.lastHealthyBackup === "object" ? runtime.state.lastHealthyBackup : null;
  if (cachedRecord && typeof cachedRecord.file === "string") {
    for (var c = 0; c < recognized.length; c += 1) {
      if (recognized[c].file !== cachedRecord.file) continue;
      var cachedHealth = await readCachedBackupHealth(runtime, recognized[c]);
      if (usable(cachedHealth)) {
        return {
          file: recognized[c].file,
          name: recognized[c].name,
          kind: cachedHealth.kind,
          mtime: recognized[c].mtime,
          createdAt: cachedHealth.createdAt || recognized[c].mtime,
        };
      }
    }
  }
  var attempts = 0;
  for (var i = 0; i < recognized.length && attempts < 8; i += 1) {
    attempts += 1;
    var health = await readCachedBackupHealth(runtime, recognized[i]);
    if (usable(health)) {
      return {
        file: recognized[i].file,
        name: recognized[i].name,
        kind: health.kind,
        mtime: recognized[i].mtime,
        createdAt: health.createdAt || recognized[i].mtime,
      };
    }
  }
  return null;
}

async function sessionChangedSince(runtime, sinceMs) {
  var scan = await scanSessionArtifacts(runtime.paths, { tolerateErrors: true });
  if (!scan || scan.known !== true) {
    return { known: false, changed: false, latest: null, reason: "无法确认 sessions 目录状态：" + (scan && scan.warnings ? scan.warnings.join("; ") : "unknown") };
  }
  if (!scan.artifacts || scan.artifacts.length === 0) {
    return { known: true, changed: false, latest: null, reason: "没有会话文件" };
  }
  var latest = null;
  try {
    for (var i = 0; i < scan.artifacts.length; i += 1) {
      var info = await stat(scan.artifacts[i].filePath);
      if (!latest || info.mtimeMs > latest.mtimeMs) latest = { file: scan.artifacts[i].filePath, mtimeMs: info.mtimeMs };
    }
  } catch (error) {
    return { known: false, changed: false, latest: null, reason: "读取会话文件时间失败：" + util.errText(error) };
  }
  if (!isFinite(sinceMs)) {
    return { known: true, changed: true, latest: latest, reason: "没有上次成功健康备份记录" };
  }
  return {
    known: true,
    changed: !!latest && latest.mtimeMs > sinceMs,
    latest: latest,
    reason: latest && latest.mtimeMs > sinceMs ? "上次健康备份后会话发生变更" : "上次健康备份后没有会话变更",
  };
}

async function startupCatchupDecision(runtime) {
  var rawMarker = runtime.state.pendingCatchupBackup;
  var markerValid = fmt.isValidPendingAnswerMarker(rawMarker);
  var markerIgnored = rawMarker !== undefined && rawMarker !== null && !markerValid;
  var pending = markerValid;
  var answerCount = Number.isSafeInteger(runtime.state.answerCount) && runtime.state.answerCount >= 0 ? runtime.state.answerCount : 0;
  var answerEvery = effectiveAnswerEvery(runtime);
  var thresholdMet = answerCount >= answerEvery;
  var lastHealthy = await findLatestHealthyBackup(runtime);
  var sinceMs = lastHealthy && lastHealthy.createdAt ? Date.parse(lastHealthy.createdAt) : NaN;
  var change = await sessionChangedSince(runtime, sinceMs);
  var reasons = [];
  var markerCovered = false;
  var suppressed = false;
  var markerEventMs = pending ? Date.parse(rawMarker.eventAt) : NaN;
  if (pending) {
    if (lastHealthy && isFinite(sinceMs) && isFinite(markerEventMs) && sinceMs >= markerEventMs) {
      markerCovered = true;
      reasons.push("待补备标记已被更晚的健康基线覆盖");
    } else {
      reasons.push(
        "存在可追溯的待补备标记（turn/end completed；session=" +
          (rawMarker.sessionId || "未知") +
          "；turn=" +
          (rawMarker.turn === null || rawMarker.turn === undefined ? "未知" : rawMarker.turn) +
          "）"
      );
    }
  }
  if (markerIgnored) {
    reasons.push("发现无法证明来源的待补备标记（旧布尔值/结构非法），已忽略，不据此补备");
  }
  if (!pending) {
    reasons.push("没有可追溯的 turn/end completed 待补备标记：启动补备不凭会话时间变化自动触发");
  }
  if (!thresholdMet) {
    reasons.push("已累计 " + answerCount + "/" + answerEvery + " 次有效回答，未达到“每 N 次回答备份一次”的阈值；启动补备不绕过该设置");
  } else if (pending) {
    reasons.push("已累计 " + answerCount + "/" + answerEvery + " 次有效回答，达到自动备份阈值");
  }
  var suppressReason = runtime.auto ? runtime.auto.suppressStartupCatchupReason : "";
  if (suppressReason) {
    var suppressAfterMs = runtime.auto.suppressStartupCatchupAfterMs || 0;
    var pendingAfterRestore = pending && !markerCovered && isFinite(markerEventMs) && markerEventMs > suppressAfterMs;
    if (!pendingAfterRestore) {
      suppressed = true;
      reasons.push("恢复完成后的首次启动不自动补备（需新的回答完成事件或手动备份）");
    }
  }
  if (change.changed) reasons.push(change.reason || "上次健康备份后会话发生变更");
  if (!change.known) reasons.push("无法确认上次健康备份后的会话变更：" + (change.reason || "unknown"));
  var needed = false;
  var blocked = false;
  if (suppressed) needed = false;
  else if (!pending || markerCovered || !thresholdMet) needed = false;
  else if (!change.known) blocked = true;
  else needed = true;
  if (!reasons.length) reasons.push(change.reason || "没有未备份成果");
  return {
    needed: needed,
    blocked: blocked,
    pending: pending,
    markerValid: markerValid,
    markerIgnored: markerIgnored,
    markerCovered: markerCovered,
    suppressed: suppressed,
    thresholdMet: thresholdMet,
    answerCount: answerCount,
    answerEvery: answerEvery,
    answerRemaining: Math.max(0, answerEvery - answerCount),
    lastHealthy: lastHealthy,
    change: change,
    reasons: reasons,
  };
}

async function runStartupCatchup(runtime, epoch) {
  if (epoch !== runtime.auto.epoch) return { skipped: true, reason: "stale-epoch" };
  if (!isAutoTriggerEnabled(runtime, "startupCatchup")) return { skipped: true, reason: "startup-catchup-disabled" };
  if (runtime.job && runtime.job.running) {
    runtime.auto.pendingStartupCatchup = true;
    return { deferred: true, reason: "job-running" };
  }
  var decision = await startupCatchupDecision(runtime);
  if (epoch !== runtime.auto.epoch) return { skipped: true, reason: "stale-epoch" };
  runtime.auto.lastStartupDecision = {
    checkedAt: util.nowIso(),
    needed: decision.needed === true,
    blocked: decision.blocked === true,
    pending: decision.pending === true,
    markerIgnored: decision.markerIgnored === true,
    markerCovered: decision.markerCovered === true,
    suppressed: decision.suppressed === true,
    thresholdMet: decision.thresholdMet === true,
    answerCount: decision.answerCount,
    answerEvery: decision.answerEvery,
    answerRemaining: decision.answerRemaining,
    markerEventSeq: (function () {
      var marker = runtime.state.pendingCatchupBackup;
      return fmt.isValidPendingAnswerMarker(marker) && Number.isSafeInteger(marker.eventSeq) ? marker.eventSeq : null;
    })(),
    reasons: decision.reasons || [],
    lastHealthyFile: decision.lastHealthy ? decision.lastHealthy.file : null,
    lastHealthyAt: decision.lastHealthy ? decision.lastHealthy.createdAt : null,
    started: false,
    jobId: null,
  };
  if (decision.markerIgnored || decision.markerCovered) {
    clearPendingAnswerBackup(
      runtime,
      decision.markerIgnored ? "legacy-or-unprovable-pending-marker-ignored" : "pending-marker-covered-by-healthy-baseline"
    );
  }
  if (runtime.auto.suppressStartupCatchupReason) {
    runtime.auto.suppressStartupCatchupReason = "";
    runtime.auto.suppressStartupCatchupAfterMs = 0;
  }
  if (!decision.needed) return { skipped: true, reason: decision.reasons.join("; ") };
  if (runtime.job && runtime.job.running) {
    runtime.auto.pendingStartupCatchup = true;
    return { deferred: true, reason: "job-running" };
  }
  runtime.auto.pendingStartupCatchup = false;
  var started = startAutomaticBackup(runtime, TRIGGER_SOURCES.STARTUP_CATCHUP, epoch);
  runtime.auto.lastStartupDecision.started = started.started === true;
  runtime.auto.lastStartupDecision.jobId = started.jobId || null;
  if (!started.started) runtime.auto.lastStartupDecision.reasons = (decision.reasons || []).concat([started.reason || "未能启动自动备份"]);
  return started;
}

function startAutomaticBackup(runtime, triggerSource, epoch) {
  if (!AUTOMATIC_TRIGGER_SOURCES.includes(triggerSource)) {
    return { started: false, reason: "非法自动触发来源" };
  }
  if (epoch !== runtime.auto.epoch) return { started: false, reason: "设置已变更，旧回调失效" };
  if (runtime.auto && runtime.auto.settingsSavingCount > 0) return { started: false, reason: "设置保存进行中，暂不启动自动备份" };
  if (runtime.job && runtime.job.running) return { started: false, reason: "已有任务在运行" };
  if (!isAutoBackupRuntimeAllowed(runtime)) return { started: false, reason: "自动备份当前不可用" };
  if (triggerSource === TRIGGER_SOURCES.ANSWER_COMPLETE && !isAutoTriggerEnabled(runtime, "afterAnswer")) return { started: false, reason: "回答完成后备份已关闭" };
  if (triggerSource === TRIGGER_SOURCES.STARTUP_CATCHUP && !isAutoTriggerEnabled(runtime, "startupCatchup")) return { started: false, reason: "启动补备已关闭" };
  // 回答次数阈值是自动基线的硬门槛：启动补备同样不得绕过“每 N 次回答备份一次”。
  var countNow = Number.isSafeInteger(runtime.state.answerCount) && runtime.state.answerCount >= 0 ? runtime.state.answerCount : 0;
  var thresholdNow = effectiveAnswerEvery(runtime);
  if (countNow < thresholdNow) {
    return { started: false, reason: "未达到“每 " + thresholdNow + " 次有效回答备份一次”的阈值（当前 " + countNow + "/" + thresholdNow + "）" };
  }
  var decision = fmt.backupDecisionFor(triggerSource);
  if (!decision || decision.kind !== "baseline" || decision.automatic !== true) {
    return { started: false, reason: "自动备份只允许产生 baseline 健康基线" };
  }
  try {
    var marker = runtime.state.pendingCatchupBackup;
    runtime.auto.runningMarkerSeq = fmt.isValidPendingAnswerMarker(marker) ? marker.seq : null;
    runtime.auto.runningAnswerCount = countNow;
    var jobId = startJob(runtime, "baseline", function (progress) {
      return runBackupWithRetention(runtime, decision, {
        onProgress: progress,
        requireHealthy: true,
        autoEpoch: epoch,
        incrementalEvery: effectiveIncrementalEvery(runtime),
      });
    }, { decision: decision });
    return { started: true, jobId: jobId, reason: "" };
  } catch (error) {
    if (runtime.auto) {
      runtime.auto.runningMarkerSeq = null;
      runtime.auto.runningAnswerCount = 0;
    }
    if (runtime.logger) runtime.logger.error("自动备份启动失败（" + triggerSource + "）：" + util.errText(error));
    return { started: false, reason: util.errText(error) };
  }
}

async function runCleanupAfterBackup(runtime, report, options) {
  var opts = options && typeof options === "object" ? options : {};
  // r19.17：自动备份总开关默认关闭；关闭（或设置损坏）时不自动清理。
  var autoState = runtime && runtime.settingsState ? runtime.settingsState : null;
  var autoCfg = autoState && !autoState.corrupt && !autoState.configCorrupt && autoState.settings && autoState.settings.autoBackup
    ? autoState.settings.autoBackup
    : null;
  if (!autoState || autoState.corrupt === true || autoState.configCorrupt === true || !autoCfg || autoCfg.enabled !== true) {
    return {
      paused: true,
      reason: autoState && (autoState.corrupt || autoState.configCorrupt) ? "设置损坏：自动清理已暂停" : "自动备份总开关关闭：不执行自动清理",
      scope: null,
      removed: [],
      failed: [],
      residual: [],
      protected: [],
    };
  }
  if (!report || report.ok !== true || report.healthy !== true) {
    return { paused: true, reason: "新备份不健康或不完整：不清理旧备份", scope: null, removed: [], failed: [], residual: [], protected: [] };
  }
  if (opts.autoEpoch !== undefined && opts.autoEpoch !== runtime.auto.epoch) {
    var stale = { paused: true, reason: "设置已变更：旧自动备份回调的清理已跳过", scope: null, removed: [], failed: [], residual: [], protected: [] };
    runtime.state.lastCleanup = {
      at: util.nowIso(),
      scope: null,
      paused: true,
      reason: stale.reason,
      removed: [],
      failed: [],
      residual: [],
      protected: [],
      triggerFile: report.file || null,
      triggerKind: report.kind || null,
    };
    return stale;
  }
  try {
    var result = await cleanupBackups(runtime, {
      triggerKind: report.kind || opts.triggerKind || null,
      // 新备份刚刚由 verifyPublishedZip + manifest health 完整验证通过：直接作为“已验证健康”的
      // 新快照交给清理逻辑，避免在 job 结束前对所有旧备份重复全量校验（否则任务收尾被拖长、
      // 停用按钮在备份完成后长时间保持禁用）。
      newBackup: {
        file: report.file,
        size: report.size,
        sha256: report.sha256,
        healthy: report.healthy === true,
        kind: report.kind,
        subtype: report.subtype || "full",
        formatVersion: report.formatVersion || fmt.BACKUP_FORMAT_VERSION,
        healthyVerified: report.verified === true && report.healthy === true,
      },
      healthCache: runtime.healthCache,
    });
    runtime.state.lastCleanup = {
      at: util.nowIso(),
      scope: result.scope || null,
      paused: result.paused === true,
      reason: result.reason || "",
      pausedReason: result.pausedReason || "",
      removed: Array.isArray(result.removed) ? result.removed.slice(0, 50) : [],
      failed: Array.isArray(result.failed) ? result.failed.slice(0, 50) : [],
      residual: Array.isArray(result.residual) ? result.residual.slice(0, 50) : [],
      protected: Array.isArray(result.protected) ? result.protected.slice(0, 50) : [],
      triggerFile: report.file || null,
      triggerKind: report.kind || null,
    };
    return result;
  } catch (error) {
    var failure = { paused: false, scope: null, reason: "清理异常（新备份仍有效）：" + util.errText(error), removed: [], failed: [{ file: runtime.paths.backupDir, error: util.errText(error), type: "cleanup", partial: false }], residual: [], protected: [] };
    runtime.state.lastCleanup = {
      at: util.nowIso(),
      scope: null,
      paused: false,
      reason: failure.reason,
      removed: [],
      failed: failure.failed,
      residual: [],
      protected: [],
      triggerFile: report.file || null,
      triggerKind: report.kind || null,
    };
    if (runtime.logger) runtime.logger.error(failure.reason);
    return failure;
  }
}

async function runBackupWithRetention(runtime, decisionOrKind, options) {
  var opts = options && typeof options === "object" ? options : {};
  var decision = null;
  if (fmt.isObject(decisionOrKind)) {
    if (!fmt.isValidBackupDecision(decisionOrKind)) {
      throw util.errorWithCode("BACKUP_DECISION_INVALID", "备份判定无效（类型/来源必须来自单一判定）", 500);
    }
    decision = Object.assign({}, decisionOrKind);
  } else {
    // 仅兼容内部旧调用：必须提供完整 triggerSource，并映射到同一个判定。
    var mapped = typeof opts.triggerSource === "string" ? fmt.backupDecisionFor(opts.triggerSource) : null;
    if (!mapped || mapped.kind !== decisionOrKind) {
      throw util.errorWithCode("BACKUP_DECISION_REQUIRED", "备份判定缺失或与类型不一致", 500);
    }
    decision = mapped;
  }
  var kind = decision.kind;
  var autoIncremental = null;
  if (decision.kind === "baseline" && decision.automatic === true && Number.isSafeInteger(opts.incrementalEvery)) {
    autoIncremental = { incrementalEvery: opts.incrementalEvery };
  }
  var report = await createBackup(runtime, decision, {
    onProgress: opts.onProgress,
    requireHealthy: opts.requireHealthy === true || decision.healthyRequired === true,
    limits: opts.limits,
    autoIncremental: autoIncremental,
  });
  if (report && report.ok === true) {
    var cleanup = await runCleanupAfterBackup(runtime, report, {
      autoEpoch: opts.autoEpoch,
      triggerKind: kind,
    });
    report.cleanup = cleanup;
    if (cleanup && cleanup.paused !== true && Array.isArray(cleanup.failed) && cleanup.failed.length > 0) {
      report.cleanupWarning = "旧备份清理有 " + cleanup.failed.length + " 项失败/未完全清理（新备份仍有效）";
      report.warnings = Array.isArray(report.warnings) ? report.warnings.concat([report.cleanupWarning]) : [report.cleanupWarning];
    }
  }
  return report;
}

function notifyJobFinished(runtime) {
  if (!runtime || !runtime.auto) return;
  var needAnswer = runtime.auto.pendingAfterJob === true;
  var needStartup = runtime.auto.pendingStartupCatchup === true;
  runtime.auto.pendingAfterJob = false;
  runtime.auto.pendingStartupCatchup = false;
  if (needStartup) scheduleStartupCatchup(runtime);
  if (needAnswer && isAutoTriggerEnabled(runtime, "afterAnswer")) scheduleAnswerStableCheck(runtime);
}

function installAnswerEventBridge(runtime) {
  var target = runtime && runtime.ctx;
  if (!target || typeof target.on !== "function") {
    runtime.answerEvent = {
      available: false,
      subscribed: false,
      reason: "ctx.on 不可用：无法接入回答完成事件；保留下次启动补备",
      eventName: "session/event",
      triggerCondition: "event.type === 'turn/end' && event.data.reason.kind === 'completed'",
      lastEventAt: null,
      lastTurn: null,
    };
    return;
  }
  try {
    var dispose = target.on("session/event", function (session, event) {
      try {
        handleSessionEvent(runtime, session, event);
      } catch (error) {
        if (runtime.logger) runtime.logger.error("回答完成事件处理异常：" + util.errText(error));
      }
    }, { global: true });
    runtime.answerEventDispose = typeof dispose === "function" ? dispose : null;
    runtime.answerEvent = {
      available: true,
      subscribed: true,
      reason: "",
      eventName: "session/event",
      triggerCondition: "event.type === 'turn/end' && event.data.reason.kind === 'completed'",
      lastEventAt: null,
      lastTurn: null,
    };
  } catch (error) {
    runtime.answerEventDispose = null;
    runtime.answerEvent = {
      available: false,
      subscribed: false,
      reason: "订阅 session/event 失败：" + util.errText(error) + "；保留下次启动补备",
      eventName: "session/event",
      triggerCondition: "event.type === 'turn/end' && event.data.reason.kind === 'completed'",
      lastEventAt: null,
      lastTurn: null,
    };
    if (runtime.logger) runtime.logger.error(runtime.answerEvent.reason);
  }
}

async function saveAndApplyBackupSettings(runtime, normalized) {
  if (runtime.job && runtime.job.running) throw util.errorWithCode("BACKUP_SETTINGS_BUSY", "任务运行期间禁止修改自动备份设置，请等待完成", 409);
  if (runtime.readOnly) throw util.errorWithCode("READ_ONLY", runtime.readOnlyReason || "当前为只读状态，不能保存设置", 503);
  if (runtime.writeBlocked) throw util.errorWithCode("COEXISTENCE_READ_ONLY", runtime.writeBlockedReason || "共存只读期间不能保存设置", 423);
  if (typeof runtime.settingsWriteTestGate === "function") await runtime.settingsWriteTestGate();
  await util.writeJsonAtomic(runtime.paths.backupSettingsPath, normalized);
  var stored = validateStoreAutoSettings(JSON.parse(readFileSync(runtime.paths.backupSettingsPath, "utf8")));
  var nextState = Object.assign({}, runtime.settingsState, {
    source: "ui-file",
    uiFilePresent: true,
    corrupt: false,
    loadError: "",
    settings: stored,
  });
  runtime.settingsState = nextState;
  cancelAutoCallbacks(runtime);
  reconcilePendingMarkerAfterSettings(runtime);
  saveState(runtime).catch(function () { return undefined; });
  return stored;
}

/** 设置变更后整理待补备标记：关闭/损坏设置时清理，但不因“保存设置”立即触发自动备份。 */
function reconcilePendingMarkerAfterSettings(runtime) {
  if (!runtime || !runtime.auto || runtime.auto.pendingDuringSettingsSave) return;
  var marker = runtime.state.pendingCatchupBackup;
  // 注意：此处正处于 settingsSavingCount>0 的保存事务内，不能直接用 isAutoTriggerEnabled
  // （它会在保存窗口返回 false）来判定“用户是否关闭了自动备份”，否则会误清有效待补备标记。
  var state = runtime.settingsState;
  var auto = state && !state.corrupt && !state.configCorrupt && state.settings && state.settings.autoBackup
    ? state.settings.autoBackup
    : null;
  var allowed = !!(auto && auto.enabled === true && (auto.afterAnswer === true || auto.startupCatchup === true));
  if (!allowed) {
    if (marker !== undefined && marker !== null) clearPendingAnswerBackup(runtime, "auto-backup-disabled");
    else {
      runtime.auto.pendingSession = null;
      runtime.auto.pendingEvent = null;
    }
    return;
  }
  if (marker !== undefined && marker !== null && !fmt.isValidPendingAnswerMarker(marker)) {
    clearPendingAnswerBackup(runtime, "invalid-pending-marker-cleared-on-settings-save");
  }
}

function finalizePendingAfterSettingsSave(runtime) {
  if (!runtime || !runtime.auto || runtime.auto.pendingDuringSettingsSave !== true) return;
  runtime.auto.pendingDuringSettingsSave = false;
  var pendingEvent = runtime.auto.pendingEvent || null;
  runtime.auto.pendingEvent = null;
  // 保存后的生效设置已关闭/损坏自动备份：保存窗口内到达的回答事件不得留下待补备标记
  //（事件已计数/去重，但关闭自动备份后不应继续待补备；不清空已有回答计数）。
  var settingsNow = runtime.settingsState;
  var autoNow = settingsNow && !settingsNow.corrupt && !settingsNow.configCorrupt && settingsNow.settings && settingsNow.settings.autoBackup
    ? settingsNow.settings.autoBackup
    : null;
  var autoAllowedNow = !!(autoNow && autoNow.enabled === true && (autoNow.afterAnswer === true || autoNow.startupCatchup === true));
  if (!autoAllowedNow) {
    if (runtime.state.pendingCatchupBackup !== undefined && runtime.state.pendingCatchupBackup !== null) {
      clearPendingAnswerBackup(runtime, "auto-backup-disabled-after-settings-save");
    }
    runtime.auto.pendingSession = null;
    return;
  }
  // 保存期间到达的合法回答已完成计数与去重（见 handleSessionEvent）；这里只按新设置/新阈值决定是否调度，
  // 不重复累计、不在未达阈值时立即触发备份。
  var count = Number.isSafeInteger(runtime.state.answerCount) ? runtime.state.answerCount : 0;
  var threshold = effectiveAnswerEvery(runtime);
  if (count < threshold) {
    runtime.auto.pendingSession = null;
    return;
  }
  if (runtime.job && runtime.job.running) {
    runtime.auto.pendingAfterJob = true;
    return;
  }
  if (!isAutoTriggerEnabled(runtime, "afterAnswer")) {
    if (runtime.auto && runtime.auto.settingsSavingCount === 0) runtime.auto.pendingSession = null;
    return;
  }
  if (!pendingEvent || pendingEvent.eventType !== "turn/end" || pendingEvent.reasonKind !== "completed" || typeof pendingEvent.eventAt !== "string" || isNaN(Date.parse(pendingEvent.eventAt))) {
    // 无法证明来源：不创建待补备标记，也不启动自动备份。
    runtime.auto.pendingSession = null;
    return;
  }
  // 保存期间事件已写入待补备标记；仅在缺失时补写，避免同一事件重复累计/重复标记。
  if (!fmt.isValidPendingAnswerMarker(runtime.state.pendingCatchupBackup)) markPendingAnswerBackup(runtime, pendingEvent);
  scheduleAnswerStableCheck(runtime);
}

function assertSettingsReadRequest(req) {
  if (!isLoopbackAddress(req && req.socket ? req.socket.remoteAddress : "")) {
    throw util.errorWithCode("REMOTE_FORBIDDEN", "仅允许本机回环地址读取设置", 403);
  }
  if (!isLoopbackHost(req && req.headers ? req.headers.host : "")) {
    throw util.errorWithCode("HOST_FORBIDDEN", "Host 头不是回环地址（防 DNS rebinding）", 403);
  }
  var headers = (req && req.headers) || {};
  var fetchSite = headers["sec-fetch-site"];
  if (fetchSite !== undefined && fetchSite !== "same-origin" && fetchSite !== "none") {
    throw util.errorWithCode("ORIGIN_FORBIDDEN", "跨站请求被拒绝", 403);
  }
  var origin = headers.origin;
  if (origin !== undefined && String(origin).length > 0) {
    var originHost = String(origin).replace(/^https?:\/\//, "");
    var slash = originHost.indexOf("/");
    if (slash !== -1) originHost = originHost.slice(0, slash);
    if (originHost !== headers.host) throw util.errorWithCode("ORIGIN_FORBIDDEN", "Origin 与 Host 不一致", 403);
  }
}

// 仅供 Node 行为测试驱动自动触发（复用生产同一实现）。
export function triggerAnswerCompleteForTests(runtime, session, event) {
  return handleSessionEvent(runtime, session, event || { type: "turn/end", data: { turn: 1, reason: { kind: "completed" } } });
}

export function runStartupCatchupForTests(runtime) {
  return runStartupCatchup(runtime, runtime.auto ? runtime.auto.epoch : 0);
}

// ── HTTP 工具 ──────────────────────────────────────────────────────────────

function json(res, statusCode, payload) {
  try {
    if (res.writableEnded) return;
    var body = JSON.stringify(payload);
    res.writeHead(statusCode, {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
      "x-content-type-options": "nosniff",
      "content-length": Buffer.byteLength(body),
    });
    res.end(body);
  } catch (_) {
    // ignore
  }
}

/** 迁移/整链删除后同步失效或重映射 state 中的旧绝对路径缓存。 */
function updateStatePathsForChain(runtime, chainId, names, mode) {
  var backupDir = runtime.paths.backupDir;
  var oldDir = backupDir;
  var newDir = util.chainDirOf(backupDir, chainId);
  var nameSet = {};
  for (var i = 0; i < (Array.isArray(names) ? names.length : 0); i += 1) nameSet[names[i]] = true;
  function mapPath(oldPath) {
    var name = basename(String(oldPath || ""));
    if (!nameSet[name]) return oldPath;
    if (mode === "migrate") return join(newDir, name);
    return null;
  }
  if (runtime.state.verified && typeof runtime.state.verified === "object") {
    var nextVerified = {};
    var vKeys = Object.keys(runtime.state.verified);
    for (var vi = 0; vi < vKeys.length; vi += 1) {
      var vOld = vKeys[vi];
      if (dirname(vOld) !== oldDir && mode === "migrate") { nextVerified[vOld] = runtime.state.verified[vOld]; continue; }
      if (!nameSet[basename(vOld)]) { nextVerified[vOld] = runtime.state.verified[vOld]; continue; }
      var vNew = mapPath(vOld);
      if (vNew) nextVerified[vNew] = runtime.state.verified[vOld];
    }
    runtime.state.verified = nextVerified;
  }
  if (runtime.state.backupOrigins && typeof runtime.state.backupOrigins === "object") {
    var oKeys = Object.keys(runtime.state.backupOrigins);
    for (var oi = 0; oi < oKeys.length; oi += 1) {
      var item = runtime.state.backupOrigins[oKeys[oi]];
      if (!item || typeof item.file !== "string") continue;
      if (!nameSet[basename(item.file)]) continue;
      var mapped = mapPath(item.file);
      if (mapped) item.file = mapped;
      else delete runtime.state.backupOrigins[oKeys[oi]];
    }
  }
  if (runtime.healthCache && typeof runtime.healthCache === "object") runtime.healthCache = {};
  if (runtime.backupMetaCache && typeof runtime.backupMetaCache === "object") runtime.backupMetaCache = {};
  if (runtime.incrementalHead && runtime.incrementalHead.chainId === chainId) runtime.incrementalHead = null;
}

function methodAllowed(req, res, method) {
  if (req.method === method) return true;
  try {
    res.writeHead(405, { allow: method, "cache-control": "no-store" });
    res.end();
  } catch (_) {
    // ignore
  }
  return false;
}

function isLoopbackAddress(address) {
  if (typeof address !== "string") return false;
  var value = address;
  if (value.indexOf("::ffff:") === 0) value = value.slice(7);
  if (value === "::1" || value === "0:0:0:0:0:0:0:1") return true;
  if (/^127\./.test(value)) return true;
  return false;
}

function isLoopbackHost(hostHeader) {
  return hostHeaderIsLoopback(hostHeader);
}

function assertMutationRequest(req) {
  try {
    if (!isLoopbackAddress(req.socket && req.socket.remoteAddress)) {
      throw util.errorWithCode("REMOTE_FORBIDDEN", "仅允许本机回环地址调用写接口", 403);
    }
    if (!isLoopbackHost(req.headers && req.headers.host)) {
      throw util.errorWithCode("HOST_FORBIDDEN", "Host 头不是回环地址（防 DNS rebinding）", 403);
    }
    var contentType = String((req.headers && req.headers["content-type"]) || "");
    if (contentType.indexOf("application/json") !== 0) {
      throw util.errorWithCode("CONTENT_TYPE_REQUIRED", "写接口必须使用 application/json", 415);
    }
    var fetchSite = req.headers && req.headers["sec-fetch-site"];
    if (fetchSite !== undefined && fetchSite !== "same-origin" && fetchSite !== "none") {
      throw util.errorWithCode("ORIGIN_FORBIDDEN", "跨站请求被拒绝", 403);
    }
    var origin = req.headers && req.headers.origin;
    if (origin !== undefined && String(origin).length > 0) {
      var originHost = null;
      try {
        originHost = String(origin).replace(/^https?:\/\//, "");
      } catch (_) {
        originHost = null;
      }
      var comma = originHost === null ? -1 : originHost.indexOf("/");
      if (comma !== -1) originHost = originHost.slice(0, comma);
      if (originHost !== req.headers.host) throw util.errorWithCode("ORIGIN_FORBIDDEN", "Origin 与 Host 不一致", 403);
    }
    return true;
  } catch (error) {
    if (error && error.statusCode) throw error;
    throw util.errorWithCode("REQUEST_FORBIDDEN", "请求校验失败：" + util.errText(error), 403);
  }
}

function readJsonBody(req, limitBytes) {
  return new Promise(function (done, fail) {
    var chunks = [];
    var total = 0;
    var finished = false;
    function finish(error, value) {
      if (finished) return;
      finished = true;
      if (error) fail(error);
      else done(value);
    }
    req.on("data", function (chunk) {
      total += chunk.length;
      if (total > limitBytes) {
        finish(util.errorWithCode("BODY_TOO_LARGE", "请求体超过上限", 413));
        try {
          req.destroy();
        } catch (_) {
          // ignore
        }
        return;
      }
      chunks.push(chunk);
    });
    req.on("error", function (error) {
      finish(util.errorWithCode("BODY_READ_FAILED", "读取请求体失败：" + util.errText(error), 400));
    });
    req.on("end", function () {
      if (finished) return;
      var text = Buffer.concat(chunks).toString("utf8");
      if (text.length === 0) return finish(util.errorWithCode("BODY_EMPTY", "请求体为空", 400));
      var value = null;
      try {
        value = JSON.parse(text);
      } catch (error) {
        return finish(util.errorWithCode("BODY_INVALID_JSON", "请求体不是合法 JSON", 400));
      }
      if (value === null || typeof value !== "object" || Array.isArray(value)) {
        return finish(util.errorWithCode("BODY_INVALID_JSON", "请求体必须是 JSON 对象", 400));
      }
      finish(null, value);
    });
  });
}

// ── 状态快照 ───────────────────────────────────────────────────────────────

async function readBackupManifestMeta(runtime, entry) {
  var cache = runtime.backupMetaCache && typeof runtime.backupMetaCache === "object" ? runtime.backupMetaCache : (runtime.backupMetaCache = {});
  var key = entry.file + ":" + entry.size + ":" + entry.mtime;
  if (cache[key]) return cache[key];
  var keys = Object.keys(cache);
  if (keys.length > 200) {
    for (var i = 0; i < keys.length - 150; i += 1) delete cache[keys[i]];
  }
  var meta = {
    ok: false,
    kind: null,
    formatVersion: null,
    subtype: null,
    incremental: null,
    health: null,
    backupAction: null,
    triggerSource: null,
    faultEvidence: null,
    createdAt: null,
    error: "",
  };
  try {
    var manifestBytes = await readZipEntry(entry.file, fmt.MANIFEST_ENTRY);
    var parsed = JSON.parse(manifestBytes.toString("utf8"));
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      meta.ok = true;
      meta.kind = typeof parsed.kind === "string" ? parsed.kind : null;
      meta.formatVersion = typeof parsed.formatVersion === "number" ? parsed.formatVersion : null;
      meta.subtype = fmt.backupSubtypeOf(parsed);
      meta.workspaceScope = parsed.workspaceScope === undefined ? "included" :
        (parsed.workspaceScope === "included" || parsed.workspaceScope === "excluded" ? parsed.workspaceScope : null);
      meta.createdAt = typeof parsed.createdAt === "string" ? parsed.createdAt : null;
      if (parsed.incremental && typeof parsed.incremental === "object" && !Array.isArray(parsed.incremental)) {
        var inc = parsed.incremental;
        meta.incremental = {
          chainId: typeof inc.chainId === "string" ? inc.chainId : null,
          index: Number.isSafeInteger(inc.index) ? inc.index : null,
          isFullBaseline: inc.isFullBaseline === true,
          baselineFile: typeof inc.baselineFile === "string" ? inc.baselineFile : null,
          parentFile: typeof inc.parentFile === "string" ? inc.parentFile : null,
          localFiles: inc.storage && Number.isSafeInteger(inc.storage.localFiles) ? inc.storage.localFiles : (Array.isArray(inc.localEntries) ? inc.localEntries.length : null),
          inheritedFiles: inc.storage && Number.isSafeInteger(inc.storage.inheritedFiles) ? inc.storage.inheritedFiles : null,
          tombstonedFiles: inc.storage && Number.isSafeInteger(inc.storage.tombstonedFiles) ? inc.storage.tombstonedFiles : (Array.isArray(inc.tombstones) ? inc.tombstones.length : null),
        };
      }
      if (parsed.health && typeof parsed.health === "object" && !Array.isArray(parsed.health)) {
        meta.health = {
          healthy: parsed.health.healthy === true,
          issues: Array.isArray(parsed.health.issues) ? parsed.health.issues.length : 0,
          incompleteSessions: Array.isArray(parsed.health.incompleteSessions) ? parsed.health.incompleteSessions.length : 0,
        };
      }
      meta.backupAction = typeof parsed.backupAction === "string" ? parsed.backupAction : null;
      meta.triggerSource = parsed.source && typeof parsed.source === "object" && typeof parsed.source.triggerSource === "string"
        ? parsed.source.triggerSource
        : null;
      meta.faultEvidence = parsed.faultEvidence && typeof parsed.faultEvidence === "object" ? parsed.faultEvidence : null;
    }
  } catch (error) {
    meta.error = util.errText(error);
  }
  cache[key] = meta;
  return meta;
}

async function backupHealthKey(entry) {
  var dir = util.chainDirPathInfo(entry.file);
  if (!dir && entry.subtype === "incremental") return null; // 平铺旧链无提交索引，不缓存自身与祖先的组合结论。
  async function identity(path) {
    var info = await lstat(path, { bigint: true });
    return [info.dev, info.ino, info.size, info.mtimeNs, info.ctimeNs, info.mode].map(String);
  }
  try {
    var identities;
    if (dir) {
      var names = (await readdir(dir.chainDir)).filter(function (name) { return name.charAt(0) !== "."; }).sort();
      identities = [await identity(dir.chainDir)];
      for (var name of names) identities.push([name, await identity(join(dir.chainDir, name))]);
    } else identities = [await identity(entry.file), await identity(entry.file + ".sha256")];
    return entry.file + ":" + util.sha256Buffer(Buffer.from(JSON.stringify(identities)));
  } catch (_) { return null; }
}

async function readCachedBackupHealth(runtime, entry) {
  var cache = runtime.healthCache && typeof runtime.healthCache === "object" ? runtime.healthCache : (runtime.healthCache = {});
  var key = await backupHealthKey(entry);
  if (key && cache[key]) return cache[key];
  var keys = Object.keys(cache);
  if (keys.length > 80) {
    for (var i = 0; i < keys.length - 60; i += 1) delete cache[keys[i]];
  }
  var health = null;
  try {
    health = await readBackupHealth(entry.file);
  } catch (error) {
    health = { ok: false, verified: false, healthy: false, reason: util.errText(error), kind: null, kindConsistent: null, createdAt: null };
  }
  if (key && key === await backupHealthKey(entry) && health.verified === true) cache[key] = health;
  return health;
}

async function buildBackupsSnapshot(runtime) {
  // r19.17：列表前先恢复未完成的布局迁移事务；恢复失败的事务成员不列为可恢复备份。
  try {
    await recoverLayoutTransactions(runtime);
  } catch (_) {
    // 恢复失败由 pendingLayoutTransactionNames 隐藏半链并给出告警，不阻断列表读取
  }
  var pendingNames = await pendingLayoutTransactionNames(runtime).catch(function () { return {}; });
  var ownEntries = await util.listBackupEntries(runtime.paths.backupDir);
  var entries = [];
  var seenFiles = {};
  var i;
  for (i = 0; i < ownEntries.length; i += 1) {
    var ownEntry = ownEntries[i];
    if (pendingNames[ownEntry.name]) continue;
    if (seenFiles[ownEntry.file]) continue;
    seenFiles[ownEntry.file] = true;
    entries.push(Object.assign({ storage: "own" }, ownEntry));
  }
  var legacyDirs = Array.isArray(runtime.paths.legacyBackupDirs) ? runtime.paths.legacyBackupDirs : [];
  for (var d = 0; d < legacyDirs.length; d += 1) {
    var legacyEntries = [];
    try {
      legacyEntries = await util.listBackupEntries(legacyDirs[d]);
    } catch (_) {
      legacyEntries = [];
    }
    for (i = 0; i < legacyEntries.length; i += 1) {
      var legacyEntry = legacyEntries[i];
      if (pendingNames[legacyEntry.name]) continue;
      if (seenFiles[legacyEntry.file]) continue;
      seenFiles[legacyEntry.file] = true;
      entries.push(Object.assign({ storage: "legacy", legacyDir: legacyDirs[d] }, legacyEntry));
    }
  }
  var verifiedCache = runtime.state && runtime.state.verified && typeof runtime.state.verified === "object" ? runtime.state.verified : {};
  var list = [];
  for (var i = 0; i < entries.length; i += 1) {
    var entry = entries[i];
    // “有旁文件/旁文件 SHA” ≠ “已校验”：只有本插件在本次实例中实际重新计算并核对成功的
    // 记录（state.verified，且 SHA/大小与当前文件一致）才显示 verified=true。
    var cached = verifiedCache[entry.file];
    var verified = !!(
      cached &&
      typeof cached.sha256 === "string" &&
      entry.hasSidecar === true &&
      entry.sidecarSha === cached.sha256 &&
      (typeof cached.size !== "number" || cached.size === entry.size)
    );
    // 来源只来自服务端 state 记录；历史备份/旧插件备份一律“来源未记录”，不伪造。
    var origin = originForFile(runtime, entry.file);
    var meta = await readBackupManifestMeta(runtime, entry);
    var manifestKind = meta.ok ? meta.kind : null;
    var kindConsistent = meta.ok ? (manifestKind !== null && manifestKind === entry.kind) : null;
    var manifestSubtype = meta.ok ? (meta.subtype || "full") : null;
    var subtypeConsistent = meta.ok ? (manifestSubtype === entry.subtype) : null;
    var manifestTriggerSource = meta.ok ? meta.triggerSource : null;
    var triggerSource = manifestTriggerSource || (origin && origin.triggerSource ? origin.triggerSource : null);
    list.push({
      name: entry.name,
      file: entry.file,
      storage: entry.storage || "own",
      kind: entry.kind,
      manifestKind: manifestKind,
      kindConsistent: kindConsistent,
      formatVersion: meta.formatVersion,
      subtype: entry.subtype || "full",
      manifestSubtype: manifestSubtype,
      subtypeConsistent: subtypeConsistent,
      workspaceScope: meta.workspaceScope || null,
      incremental: meta.incremental,
      kindSource: meta.ok ? "manifest" : "filename-only",
      backupAction: meta.ok ? meta.backupAction : null,
      createdAt: entry.mtime,
      size: entry.size,
      sha256: entry.sha256,
      hasSidecar: entry.hasSidecar === true,
      sidecarSha: entry.sidecarSha || null,
      verified: verified,
      verifiedAt: verified ? cached.verifiedAt || null : null,
      verificationSource: verified ? cached.source || null : null,
      triggerSource: triggerSource,
      triggerSourceKnown: !!triggerSource,
      triggerSourceOrigin: manifestTriggerSource ? "manifest" : (origin && origin.triggerSource ? "state-origin" : "unknown"),
      triggerJobId: origin && origin.jobId ? origin.jobId : null,
      triggerAt: origin && origin.at ? origin.at : null,
      label: entry.kind === "baseline" ? (entry.subtype === "incremental" ? "增量基线" : "全量基线") : fmt.backupSubtypeLabel("full"),
      layout: entry.layout || "flat",
      chainId: entry.chainId || (meta.incremental && typeof meta.incremental.chainId === "string" ? meta.incremental.chainId : null),
      chainDir: entry.chainDir || null,
      chainIndex: entry.chainId || null,
      index: meta.incremental && Number.isSafeInteger(meta.incremental.index) ? meta.incremental.index : null,
      inChain: !!(meta.incremental && typeof meta.incremental.chainId === "string"),
      legacyReadOnly: entry.storage === "legacy",
    });
  }
  list.sort(function (a, b) {
    return a.createdAt < b.createdAt ? 1 : a.createdAt > b.createdAt ? -1 : 0;
  });
  // 最新自动基线链头（用于界面显示下一次自动备份将生成全量还是增量、以及当前链序号）。
  var newestBaseline = null;
  for (var nb = 0; nb < list.length; nb += 1) {
    if (list[nb].kind === "baseline" && list[nb].kindConsistent !== false) {
      newestBaseline = list[nb];
      break;
    }
  }
  if (newestBaseline) {
    runtime.incrementalHead = {
      file: newestBaseline.file,
      name: newestBaseline.name,
      subtype: newestBaseline.subtype,
      workspaceScope: newestBaseline.workspaceScope,
      chainId: newestBaseline.incremental ? newestBaseline.incremental.chainId : null,
      index: newestBaseline.incremental && Number.isSafeInteger(newestBaseline.incremental.index) ? newestBaseline.incremental.index : null,
      isFullBaseline: newestBaseline.incremental ? newestBaseline.incremental.isFullBaseline === true : null,
    };
  }
  var baseline = null;
  for (var b = 0; b < list.length; b += 1) {
    if (list[b].kind === "baseline" && list[b].kindConsistent !== false && list[b].subtypeConsistent !== false) {
      var entryForHealth = entries.filter(function (item) { return item.file === list[b].file; })[0];
      var health = entryForHealth ? await readCachedBackupHealth(runtime, entryForHealth) : null;
      if (health && health.healthy === true && health.verified === true && health.kind === "baseline" && health.kindConsistent !== false && health.subtypeConsistent !== false) {
        list[b].healthy = true;
        list[b].healthyCheckedAt = util.nowIso();
        baseline = list[b];
        break;
      }
    }
  }
  var lastManual = null;
  for (var m = 0; m < list.length; m += 1) {
    if (list[m].kind === "manual" && list[m].kindConsistent !== false) {
      lastManual = list[m];
      break;
    }
  }
  // r19.17：链分组摘要（服务端计算，UI 直接展示；平铺旧链/链目录/冲突/未提交/索引问题都在此标记）。
  var chainMap = {};
  var chainOrder = [];
  for (var cl = 0; cl < list.length; cl += 1) {
    var ci = list[cl];
    if (ci.kind !== "baseline" || !ci.incremental || typeof ci.incremental.chainId !== "string" || !util.isValidChainId(ci.incremental.chainId)) continue;
    var cid = ci.incremental.chainId;
    if (!chainMap[cid]) {
      chainMap[cid] = {
        chainId: cid,
        members: [],
        layouts: {},
        dirs: {},
        storages: {},
        latestAt: "",
        migratable: false,
      };
      chainOrder.push(cid);
    }
    var group = chainMap[cid];
    group.members.push(ci);
    group.layouts[ci.layout || "flat"] = true;
    group.dirs[ci.chainDir || dirname(ci.file)] = true;
    group.storages[ci.storage || "own"] = true;
    var at = ci.createdAt || "";
    if (!group.latestAt || at > group.latestAt) group.latestAt = at;
  }
  var chains = [];
  for (var ck = 0; ck < chainOrder.length; ck += 1) {
    var cg = chainMap[chainOrder[ck]];
    var memberItems = cg.members.slice().sort(function (a, b) {
      var ai = a.incremental && Number.isSafeInteger(a.incremental.index) ? a.incremental.index : -1;
      var bi = b.incremental && Number.isSafeInteger(b.incremental.index) ? b.incremental.index : -1;
      return ai - bi;
    });
    var layoutNames = Object.keys(cg.layouts);
    var dirNames = Object.keys(cg.dirs);
    var storageNames = Object.keys(cg.storages);
    var layout = layoutNames.length === 1 ? layoutNames[0] : "conflict";
    var conflict = layoutNames.length > 1 || dirNames.length > 1;
    var chainDir = layout === "chain-dir-v1" && dirNames.length === 1 ? dirNames[0] : null;
    var chainStatus = conflict ? "conflict" : (layout === "chain-dir-v1" ? "ok" : "legacy");
    var indexError = "";
    var uncommittedMembers = [];
    var headIndex = null;
    var headName = null;
    var knownIndex = null;
    if (layout === "chain-dir-v1" && chainDir) {
      var indexRead = await util.readChainIndex(chainDir);
      if (!indexRead.ok) {
        chainStatus = "broken";
        indexError = indexRead.error;
      } else {
        knownIndex = indexRead.index;
        var indexedNames = {};
        for (var im = 0; im < knownIndex.members.length; im += 1) indexedNames[knownIndex.members[im].name] = true;
        for (var um = 0; um < memberItems.length; um += 1) {
          if (!indexedNames[memberItems[um].name]) uncommittedMembers.push(memberItems[um].name);
        }
        var missingIndexed = [];
        for (var nm = 0; nm < knownIndex.members.length; nm += 1) {
          if (!memberItems.some(function (it) { return it.name === knownIndex.members[nm].name; })) missingIndexed.push(knownIndex.members[nm].name);
        }
        if (missingIndexed.length > 0) {
          chainStatus = "broken";
          indexError = "链索引成员缺失：" + missingIndexed.slice(0, 4).join("、");
        } else if (uncommittedMembers.length > 0) {
          chainStatus = "uncommitted";
        }
      }
      headIndex = knownIndex && knownIndex.head ? knownIndex.head.index : (memberItems.length > 0 ? memberItems[memberItems.length - 1].incremental.index : null);
      headName = knownIndex && knownIndex.head ? knownIndex.head.name : (memberItems.length > 0 ? memberItems[memberItems.length - 1].name : null);
    } else {
      headIndex = memberItems.length > 0 ? memberItems[memberItems.length - 1].incremental.index : null;
      headName = memberItems.length > 0 ? memberItems[memberItems.length - 1].name : null;
    }
    var totalSize = 0;
    for (var ss = 0; ss < memberItems.length; ss += 1) totalSize += Number.isFinite(memberItems[ss].size) ? memberItems[ss].size : 0;
    var chainReadOnly = storageNames.length === 1 && storageNames[0] === "legacy";
    chains.push({
      chainId: cg.chainId,
      layout: layout,
      chainDir: chainDir,
      chainDirName: chainDir ? basename(chainDir) : null,
      status: chainStatus,
      conflict: conflict,
      indexError: indexError,
      uncommittedMembers: uncommittedMembers,
      pointCount: memberItems.length,
      totalSize: totalSize,
      headIndex: headIndex,
      headName: headName,
      latestAt: cg.latestAt,
      migratable: !conflict && !chainReadOnly && layout === "flat" && memberItems.length > 0,
      legacyReadOnly: chainReadOnly,
      members: memberItems.map(function (it) { return { name: it.name, file: it.file, index: it.incremental.index, size: it.size, createdAt: it.createdAt }; }),
      chainFingerprint: knownIndex ? knownIndex.chainFingerprint : null,
    });
  }
  chains.sort(function (a, b) {
    if (a.latestAt !== b.latestAt) return a.latestAt < b.latestAt ? 1 : -1;
    return a.chainId < b.chainId ? -1 : a.chainId > b.chainId ? 1 : 0;
  });
  return { list: list, baseline: baseline, lastManual: lastManual, chains: chains };
}

function buildJobOnlyState(runtime, settings) {
  var autoSettings = settings || settingsSnapshot(runtime);
  var writeAllowed = !runtime.readOnly && !runtime.writeBlocked && !!(runtime.coexist && runtime.coexist.writeAllowed === true);
  return {
    ok: true,
    light: true,
    version: version,
    writeAllowed: writeAllowed,
    writeBlockedReason: runtime.writeBlockedReason || "",
    coexistence: runtime.coexist || { state: "unknown", writeAllowed: false, reason: "共存状态未确认（fail closed）" },
    job: jobSnapshot(runtime),
    writeGateOwner: runtime.writeGate && typeof runtime.writeGate.owner === "string" && runtime.writeGate.owner.length > 0 ? runtime.writeGate.owner : null,
    writeGateBusy: !!(runtime.writeGate && runtime.writeGate.owner),
    jobFinalizing: !!(runtime.job && runtime.job.finalizing === true),
    settings: {
      taskBusy: !!(runtime.job && runtime.job.running),
      answerEvent: Object.assign({}, runtime.answerEvent || {}),
      lastAnswer: runtime.auto ? runtime.auto.lastAnswerStatus || null : null,
      lastStartup: runtime.auto ? runtime.auto.lastStartupDecision || null : null,
      pendingAnswer: autoSettings.pendingAnswer,
      answerProgress: autoSettings.answerProgress,
      incrementalProgress: autoSettings.incrementalProgress,
    },
    diagnostics: {
      bootId: runtime.bootId,
      lastBackupAt: runtime.state.lastBackupAt || null,
      stateSaveError: runtime.stateSaveError || null,
    },
  };
}

// 正常面板首包只读取 Host 内存。这里不承诺列表为空，也不引用已持久化的健康基线，
// 以免把尚未重新核验的包误显示成当前可恢复的健康备份。
function buildPanelState(runtime) {
  var settings = settingsSnapshot(runtime);
  var backup = buildJobOnlyState(runtime, settings);
  // 只投影首屏会用到的配置，不把上次备份/清理或持久化链头当成当前状态返回。
  backup.settings.includeWorkspaceFiles = settings.includeWorkspaceFiles;
  delete backup.settings.incrementalProgress;
  if (backup.job && backup.job.running !== true) backup.job = null;
  backup.backupDir = runtime.paths.backupDir;
  backup.backupDirVisible = runtime.paths.backupDirVisible;
  backup.core = {
    coreVersion: runtime.versions.coreVersion || "unknown",
    nodeVersion: runtime.versions.nodeVersion || null,
  };
  backup.restore = { pendingRestart: runtime.state.pendingRestart === true };
  return { ok: true, light: true, view: "panel", backup: backup };
}

async function buildState(runtime, options) {
  var opts = options && typeof options === "object" ? options : {};
  if (opts.light === true) return buildJobOnlyState(runtime);
  var backups = await buildBackupsSnapshot(runtime);
  var loaderState = runtime.diag.loader;
  var autoSettings = settingsSnapshot(runtime);
  return {
    ok: true,
    version: version,
    writeAllowed: !runtime.readOnly && !runtime.writeBlocked && !!(runtime.coexist && runtime.coexist.writeAllowed === true),
    writeBlockedReason: runtime.writeBlockedReason || "",
    restoreWriteGate: {
      enabled: RESTORE_WRITE_GATE.enabled === true,
      reason: RESTORE_WRITE_GATE.reason,
    },
    settings: autoSettings,
    baselineConfig: {
      enabled: autoSettings.autoBackup.enabled === true,
      source: autoSettings.source,
      sourcePresent: autoSettings.configPresent === true,
      uiFilePresent: autoSettings.uiFilePresent === true,
      autoWritePaused: autoSettings.paused === true,
      loadError: autoSettings.pausedReason || "",
      lastTriggerSource: backups.baseline ? backups.baseline.triggerSource || null : null,
      lastTriggerAt: backups.baseline ? backups.baseline.createdAt || null : null,
    },
    emergencyConfig: {
      enabled: runtime.config.emergency && runtime.config.emergency.enabled !== false,
      minIntervalMs: runtime.config.emergency ? runtime.config.emergency.minIntervalMs : null,
      autoWritePaused: runtime.config.__autoWritePaused === true,
    },
    recentBackupOrigins: recentBackupOrigins(runtime, 10),
    coexistence: runtime.coexist || { state: "unknown", writeAllowed: false, reason: "共存状态未确认（fail closed）" },
    homeDir: runtime.paths.home,
    backupDir: runtime.paths.backupDir,
    backupDirVisible: runtime.paths.backupDirVisible,
    core: {
      coreVersion: runtime.versions.coreVersion || "unknown",
      coreDirSource: runtime.versions.coreDirSource || "unconfirmed",
      upstreamDshVersion: runtime.versions.upstreamDshVersion || "unknown",
      coreBuiltAt: runtime.versions.coreBuiltAt || null,
      nodeVersion: runtime.versions.nodeVersion || null,
      platform: runtime.versions.platform || null,
      jitless: runtime.versions.jitless === true,
      zstd: runtime.versions.zstd === true,
      profile: runtime.versions.profile || runtime.paths.profileName,
      appVersion: runtime.versions.appVersion || null,
      sessionFormatVersion: runtime.versions.sessionFormatVersion,
      workspaceDomainVersion: runtime.versions.workspaceDomainVersion,
    },
    baseline: backups.baseline,
    lastManual: backups.lastManual,
    lastPreRestore: runtime.state.lastPreRestore || null,
    backups: backups.list.slice(0, 50),
    chains: backups.chains,
    incrementalProgress: incrementalProgressSnapshot(runtime),
    incrementalHead: runtime.incrementalHead || null,
    answerProgress: autoSettings.answerProgress,
    job: jobSnapshot(runtime),
    writeGateOwner: runtime.writeGate && typeof runtime.writeGate.owner === "string" && runtime.writeGate.owner.length > 0 ? runtime.writeGate.owner : null,
    writeGateBusy: !!(runtime.writeGate && runtime.writeGate.owner),
    jobFinalizing: !!(runtime.job && runtime.job.finalizing === true),
    emergency: runtime.state.lastEmergency
      ? {
          done: true,
          file: runtime.state.lastEmergency.file,
          at: runtime.state.lastEmergency.createdAt,
          triggerSource: runtime.state.lastEmergency.triggerSource || null,
          triggerSourceKnown: !!runtime.state.lastEmergency.triggerSource,
        }
      : null,
    hostFailureDiagnosis: runtime.state.lastPluginFailure || null,
    bootGraphDiagnosis: runtime.sharedDiagnostics && runtime.sharedDiagnostics.boot
      ? runtime.sharedDiagnostics.boot
      : (runtime.state.lastBootDiagnosis || null),
    clientFailureDiagnosis: runtime.sharedDiagnostics && runtime.sharedDiagnostics.client
      ? runtime.sharedDiagnostics.client
      : (runtime.state.lastClientDiagnosis || null),
    restore: {
      pendingRestart: runtime.state.pendingRestart === true,
      lastResult: runtime.state.lastRestore || null,
      writeGateEnabled: RESTORE_WRITE_GATE.enabled === true,
    },
    diagnostics: {
      stateSaveError: runtime.stateSaveError || null,
      profileConfirmed: runtime.paths.profileConfirmed === true,
      profileSource: runtime.paths.profileSource || "unconfirmed",
      profileDir: runtime.paths.profileDir || null,
      webServer: runtime.diag.webServer,
      route: runtime.diag.route,
      tapIndex: runtime.diag.tapIndex,
      injections: runtime.diag.injections,
      loader: loaderState,
      writable: !runtime.readOnly,
      readOnlyReason: runtime.readOnlyReason || "",
      configLoadError: runtime.config.__loadError || "",
      bootId: runtime.bootId,
      lastBackupAt: runtime.state.lastBackupAt || null,
      answerEvent: autoSettings.answerEvent,
      pendingAnswerBackup: (function () {
        var marker = runtime.state.pendingCatchupBackup;
        var valid = fmt.isValidPendingAnswerMarker(marker);
        return {
          present: marker !== undefined && marker !== null,
          valid: valid,
          seq: valid ? marker.seq : null,
          eventAt: valid ? marker.eventAt : null,
          sessionId: valid ? marker.sessionId : null,
          turn: valid ? marker.turn : null,
          ignoredReason: valid ? "" : (marker !== undefined && marker !== null ? "invalid-or-legacy-marker" : ""),
        };
      })(),
      lastStartupDecision: runtime.auto ? runtime.auto.lastStartupDecision || null : null,
      jobLock: runtime.job ? { running: runtime.job.running === true, id: runtime.job.id, kind: runtime.job.kind, phase: runtime.job.phase } : null,
      autoBackupPaused: autoSettings.paused === true,
      autoBackupPausedReason: autoSettings.pausedReason || "",
    },
  };
}

// ── 路由处理 ───────────────────────────────────────────────────────────────

function recoveryOptions(runtime) {
  var paths = runtime.paths || {};
  var coreDir = paths.coreDir || "";
  var installedRoot = coreDir ? dirname(coreDir) : "";
  var dshDir = basename(installedRoot) === "cores" ? dirname(installedRoot)
    : (paths.home && basename(paths.home) === "home" ? dirname(paths.home) : "");
  var coreRoot = dshDir ? join(dshDir, "cores") : "";
  return {
    runtimePaths: paths,
    expectedRecoveryDir: dshDir ? join(dshDir, "recovery") : "",
    recoveryDir: typeof process.env.DSHM_RECOVERY_DIR === "string" ? process.env.DSHM_RECOVERY_DIR : "",
    // RecoveryController's declared `core` snapshot root is the DSH root,
    // because state.json is <dsh>/state.json, not <dsh>/cores/<version>/state.json.
    coreDir: dshDir,
    coreRoot: coreRoot,
    coreDirFor: function (version) { return join(coreRoot, String(version)); },
    profileDir: paths.profileDir || "",
    // Always snapshot the normal user home, never a possible recovery/safe-home.
    homeDir: dshDir ? join(dshDir, "home") : (paths.home || ""),
    stateDir: paths.stateDir || "",
    hostReadyRuntime: paths.hostReady ? {
      ready: paths.hostReady.ready === true || paths.hostReady.runtime?.ready === true,
      safeMode: paths.hostReady.safeMode === true || paths.hostReady.runtime?.safeMode === true || paths.hostReady.runtime?.mode === "safe-home",
    } : null,
    env: process.env,
  };
}

function installedCoreStatus(info) {
  return info ? { valid: info.valid === true, reason: info.reason || null } : null;
}

function recoveryRouteError(error) {
  var code = error && error.code;
  if (error instanceof recoveryMode.RecoveryError && [
    "RECOVERY_TARGET_LAYOUT_UNSUPPORTED", "CHECKPOINT_CORE_VERSION_INVALID", "CHECKPOINT_CORE_NOT_INSTALLED", "CHECKPOINT_CORE_INCOMPLETE",
    "CHECKPOINT_STATE_MISSING", "CHECKPOINT_STATE_INVALID", "CHECKPOINT_CORE_MISMATCH",
    "SAFE_FLAG_CONFLICT", "SAFE_MODE_ACTIVE", "OWNERSHIP_UNPROVEN", "INVALID_BACKUP", "SAFE_FLAG_WRITE_UNVERIFIED", "SAFE_FLAG_PUBLISH_UNSUPPORTED",
  ].includes(code)) return error.message;
  if (code === "HOST_FORBIDDEN") return "Host 头不是回环地址（仅允许 127.*、[::1] 或 localhost）。";
  if (code === "REMOTE_FORBIDDEN") return "仅允许本机回环地址调用写接口。";
  if (["PREVIEW_EXPIRED", "PREVIEW_MISMATCH", "PREVIEW_STALE", "RECOVERY_PREVIEW_STALE"].includes(code)) return "恢复预览已过期、已变化或不匹配，请重新预览。";
  if (code === "UNSUPPORTED") return "当前 Host 布局不支持此恢复操作。";
  if (["SIZE_LIMIT", "SIZE_MISMATCH", "HASH_MISMATCH", "MANIFEST_CORRUPT", "UNSUPPORTED_VERSION", "INVALID_MANIFEST", "INVALID_CHECKPOINT", "MISSING_PATH", "SYMLINK_REJECTED", "INVALID_FILE", "CREDENTIAL_CONFIG_REJECTED"].includes(code)) {
    return "恢复文件缺失、格式不支持或未通过安全校验；未确认恢复成功，请刷新状态核对。";
  }
  if (code === "RESTORE_FAILED" && error.rollbackComplete === false) return "检查点恢复失败，原配置未能完整回滚；请使用原生恢复页核实。";
  if (code === "CORE_STATE_ROLLBACK_FAILED") return "核心状态写入失败，且未能验证原状态已还原；请使用原生恢复页核实。";
  if (code === "RECOVERY_BACKUP_FAILED") return "核心回滚前私有配置快照失败，未执行回滚。";
  if (code === "RECOVERY_READ_ONLY") return "当前为只读状态或 profile 未确认，不能执行恢复写入。";
  if (code === "COEXISTENCE_READ_ONLY") return "旧备份插件共存状态未允许写入，不能执行恢复写入。";
  if (["JOB_BUSY", "WRITE_BUSY"].includes(code)) return "当前有任务或其他写入正在运行，不能执行恢复操作。";
  return "Host 未能确认恢复操作成功，请刷新状态核实。";
}

function assertRecoveryWritable(runtime) {
  if (runtime.readOnly || runtime.paths.profileConfirmed !== true) throw util.errorWithCode("RECOVERY_READ_ONLY", "profile 未确认或当前为只读状态", 503);
  if (runtime.writeBlocked) throw util.errorWithCode("COEXISTENCE_READ_ONLY", "共存只读状态，恢复写入已禁用", 423);
}

function availableRecoveryWriteGate(runtime) {
  var gate = runtime.writeGate || (runtime.sharedDiagnostics && runtime.sharedDiagnostics.writeGate) || null;
  if (gate && gate.owner) throw util.errorWithCode("WRITE_BUSY", "另一项写入正在运行", 409);
  return gate;
}

async function handleRecoveryRoute(runtime, req, res, subpath) {
  if (subpath !== "/recovery/state" && subpath !== "/recovery/action" && subpath !== "/recovery/restart") return false;
  try {
    if (subpath === "/recovery/state") {
      if (!methodAllowed(req, res, "GET")) return true;
      assertReadRequest(req);
      var nativeState = await recoveryMode.getRecoveryState(recoveryOptions(runtime));
      var safeMode = nativeState.safeMode || {};
      var coreState = nativeState.core || {};
      var slots = Array.isArray(nativeState.checkpoints) ? nativeState.checkpoints : [];
      var bootFailures = nativeState.failures && Array.isArray(nativeState.failures.failures) ? nativeState.failures.failures : [];
      var recoveryState = {
        supported: nativeState.supported === true,
        unsupportedReason: nativeState.supportReason || null,
        mode: safeMode.active === true ? "safe-home" : (safeMode.pending === true ? "safe-mode-scheduled" : (nativeState.supported === true && safeMode.flagStatus === "missing" ? "normal" : "unknown")),
        safeMode: safeMode,
        pendingSafeMode: safeMode.pending && safeMode.flag ? { createdAt: safeMode.flag.createdAt, source: safeMode.flag.source, ownership: safeMode.ownership, canCancel: safeMode.canCancel } : null,
        failedMarker: nativeState.failures && nativeState.failures.marker ? nativeState.failures.marker : { status: nativeState.supported ? "missing" : "unavailable", exists: nativeState.supported ? false : null },
        bootFailures: bootFailures,
        latestBootFailure: bootFailures.filter(function (record) { return record.status === "present"; }).sort(function (a, b) {
          return String(b.createdAt || "").localeCompare(String(a.createdAt || ""));
        })[0] || null,
        bootSummary: nativeState.failures && nativeState.failures.summary ? nativeState.failures.summary : null,
        profileQuarantineLog: nativeState.failures && nativeState.failures.quarantineLog ? nativeState.failures.quarantineLog : { status: "unknown" },
        quarantine: nativeState.failures && nativeState.failures.quarantine ? nativeState.failures.quarantine : { status: "unknown" },
        hostReady: nativeState.home ? { status: nativeState.home.status, ready: nativeState.home.ready, runtime: nativeState.home.runtime, safeMode: nativeState.home.safeMode, version: nativeState.home.version, updatedAt: nativeState.home.updatedAt } : { status: "unknown" },
        config: nativeState.config || { status: "unknown" },
        core: {
          status: coreState.status || "unknown",
          current: coreState.current || "",
          previous: coreState.previous || "",
          effectiveCurrent: coreState.selected || "",
          canRollback: coreState.status === "ok" && !!coreState.previous && coreState.previous !== (coreState.current || coreState.selected) && !!(coreState.previousInfo && coreState.previousInfo.valid),
          installed: { current: installedCoreStatus(coreState.currentInfo), previous: installedCoreStatus(coreState.previousInfo) },
          error: coreState.error || null,
        },
        snapshots: slots.map(function (slot) {
          var manifest = slot.manifest || {};
          return {
            slot: slot.slot,
            readOnly: slot.readOnly === true,
            available: slot.available === true,
            integrity: slot.available === true ? "verified" : (slot.reason === "empty" ? "missing" : "corrupt"),
            version: manifest.coreVersion || "unknown",
            createdAt: manifest.created || null,
            label: slot.slot,
            manifestSlot: manifest.slot || null,
            reason: slot.available === true ? (manifest.reason || null) : null,
            failureReason: slot.available === true ? null : (slot.reason || null),
            fileCount: manifest.files ? Object.keys(manifest.files).filter(function (key) { return manifest.files[key] && manifest.files[key].present === true; }).length : 0,
          };
        }),
        checkpointReadOnly: true,
      };
      json(res, 200, { ok: true, recovery: recoveryState });
      return true;
    }
    if (subpath === "/recovery/restart") {
      if (!methodAllowed(req, res, "POST")) return true;
      assertMutationRequest(req);
      var restartBody = await readJsonBody(req, 4096);
      if (restartBody.confirm !== true) throw util.errorWithCode("RECOVERY_RESTART_CONFIRM_REQUIRED", "整机冷重启需要单独明确确认", 400);
      var restartStatus = await recoveryMode.getRecoveryState(recoveryOptions(runtime));
      if (restartStatus.supported !== true) throw util.errorWithCode("RECOVERY_UNSUPPORTED", "当前 Host 未证明支持原生恢复模式重启契约", 503);
      if (runtime.job && runtime.job.running) throw util.errorWithCode("JOB_BUSY", "已有任务运行中，不能请求整机冷重启", 409);
      assertRecoveryWritable(runtime);
      var restartGate = availableRecoveryWriteGate(runtime);
      var restartOwner = "recovery:restart";
      if (restartGate) restartGate.owner = restartOwner;
      try {
        var restartPath = join(runtime.paths.home, "host-exit-mode");
        await util.writeFileAtomic(restartPath, "app-restart\n", { mode: 0o600 });
      } finally {
        if (restartGate && restartGate.owner === restartOwner) restartGate.owner = null;
      }
      json(res, 200, { ok: true, restartRequested: true, mode: "app-restart", note: "已向 DSHM Host 发出整机重启请求；是否成功由原生宿主确认。" });
      return true;
    }
    if (!methodAllowed(req, res, "POST")) return true;
    assertMutationRequest(req);
    var body = await readJsonBody(req, 16 * 1024);
    var action = typeof body.targetAction === "string" ? body.targetAction : "";
    var opts = Object.assign(recoveryOptions(runtime), { slot: body.slot });
    var actionAliases = {
      "checkpoint-restore": "restore-checkpoint",
      "core-rollback": "rollback-core",
      "safe-mode-enter": "enter-safe-mode",
      "safe-mode-cancel": "cancel-safe-mode",
    };
    var canonicalAction = actionAliases[action] || action;
    if (!["restore-checkpoint", "rollback-core", "enter-safe-mode", "cancel-safe-mode"].includes(canonicalAction)) {
      throw util.errorWithCode("RECOVERY_ACTION_INVALID", "不支持的恢复操作", 400);
    }
    if (body.action === "preview") {
      var previewOptions = Object.assign({}, opts, { targetAction: canonicalAction, strictCoreIdentity: true });
      var modulePreview = canonicalAction === "restore-checkpoint"
        ? await recoveryMode.previewRecovery(previewOptions)
        : await recoveryMode.previewRecoveryAction(previewOptions);
      var previewId = typeof modulePreview.previewId === "string" ? modulePreview.previewId : "";
      if (!previewId) throw util.errorWithCode("RECOVERY_PREVIEW_INVALID", "Host 未能生成绑定本次动作的恢复预览", 500);
      if (!runtime.recoveryPreviews) runtime.recoveryPreviews = new Map();
      runtime.recoveryPreviews.set(previewId, {
        action: canonicalAction,
        slot: String(body.slot || ""),
        modulePreviewId: previewId,
        expiresAt: Date.now() + RECOVERY_PREVIEW_TTL_MS,
        modulePreview: modulePreview,
      });
      var previewIndex = runtime.recoveryPreviews.get(previewId);
      previewIndex.modulePreviewId = previewId;
      var previewSummary = canonicalAction === "restore-checkpoint"
        ? ("恢复原生检查点 " + String(modulePreview.slot || body.slot) + "；快照核心：" + String(modulePreview.manifest.coreVersion || "未指定") + "。将受控恢复六项声明式配置；执行前强制核对快照 state.json.current 与清单核心版本一致，缺失或不一致将拒绝。若触发上游内置核心首启升级（bundledUpgrade），其启动优先级更高。")
        : (canonicalAction === "rollback-core"
          ? ("核心回滚：" + String(modulePreview.current || "未知") + " → " + String(modulePreview.previous || modulePreview.target || "未知") + "。")
          : (canonicalAction === "enter-safe-mode" ? "安排进入原生 safe-home 隔离环境；重启后外装插件可能不可用。" : "取消本插件所有的、尚未生效的 safe-mode 安排。"));
      json(res, 200, {
        ok: true,
        targetAction: action,
        slot: previewIndex.slot,
        previewId: previewId,
        expiresAt: previewIndex.expiresAt,
        summary: previewSummary,
        requiresColdRestart: canonicalAction !== "cancel-safe-mode",
        backup: modulePreview.backup || null,
        requiresConfirm: true,
      });
      return true;
    }
    if (body.action !== "execute" || body.confirm !== true || typeof body.previewId !== "string") {
      throw util.errorWithCode("RECOVERY_CONFIRM_REQUIRED", "恢复操作需要预览、previewId 与显式二次确认", 400);
    }
    assertRecoveryWritable(runtime);
    if (runtime.job && runtime.job.running) {
      var jobBusy = util.errorWithCode("JOB_BUSY", "已有任务在运行：" + runtime.job.kind, 409);
      jobBusy.job = jobSnapshot(runtime);
      throw jobBusy;
    }
    var writeGate = availableRecoveryWriteGate(runtime);
    if (!runtime.recoveryPreviews) runtime.recoveryPreviews = new Map();
    var previewRec = runtime.recoveryPreviews.get(body.previewId);
    if (!previewRec || previewRec.expiresAt <= Date.now() || previewRec.action !== canonicalAction || previewRec.slot !== String(body.slot || "")) {
      runtime.recoveryPreviews.delete(body.previewId);
      throw util.errorWithCode("RECOVERY_PREVIEW_STALE", "恢复预览不存在、过期或与操作不匹配，请重新预览", 409);
    }
    runtime.recoveryPreviews.delete(body.previewId);
    if (writeGate) writeGate.owner = "recovery:" + canonicalAction;
    try {
      var result;
      if (canonicalAction === "restore-checkpoint") {
        result = await recoveryMode.executeRecovery(Object.assign({}, opts, { strictCoreIdentity: true, previewId: previewRec.modulePreviewId, confirm: true }));
      } else if (canonicalAction === "rollback-core") {
        var coreBackup;
        try { coreBackup = await recoveryMode.createPrivateConfigSnapshot(Object.assign({}, opts, { action: "before-core-rollback" })); }
        catch (_) { throw util.errorWithCode("RECOVERY_BACKUP_FAILED", "核心回滚前私有配置快照失败，未执行回滚", 503); }
        if (!coreBackup || coreBackup.ok !== true) throw util.errorWithCode("RECOVERY_BACKUP_FAILED", "核心回滚前私有配置快照失败，未执行回滚", 503);
        var rolledBack = await recoveryMode.executeRecoveryAction(Object.assign({}, opts, { targetAction: canonicalAction, previewId: previewRec.modulePreviewId, confirm: true }));
        result = {
          ok: rolledBack.ok, coreRolledBack: rolledBack.coreRolledBack,
          current: rolledBack.current, previous: rolledBack.previous,
          privateBackup: { backupId: coreBackup.backupId, backupDir: coreBackup.backupDir },
          privateBackupDir: coreBackup.backupDir, failedMarkerCleanup: rolledBack.failedMarkerCleanup,
        };
      } else {
        result = await recoveryMode.executeRecoveryAction(Object.assign({}, opts, { targetAction: canonicalAction, previewId: previewRec.modulePreviewId, confirm: true }));
      }
      json(res, 200, { ok: true, action: action, result: result, needsColdRestart: canonicalAction !== "cancel-safe-mode" });
      return true;
    } finally {
      if (writeGate && writeGate.owner === "recovery:" + canonicalAction) writeGate.owner = null;
    }
  } catch (error) {
    var payload = { ok: false, code: error && error.code ? error.code : "RECOVERY_FAILED", error: recoveryRouteError(error) };
    json(res, error && error.statusCode ? error.statusCode : 400, payload);
    return true;
  }
}

async function handle(runtime, req, res, subpath) {
  if (typeof subpath === "string" && subpath.indexOf("/recovery/") === 0) {
    return handleRecoveryRoute(runtime, req, res, subpath);
  }
  if (typeof subpath !== "string" || subpath.indexOf("/backup") !== 0) return false;
  var inner = subpath.slice("/backup".length);
  try {
    if (inner === "" || inner === "/") {
      res.writeHead(200, { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" });
      res.end("dshm-boot-rescue backup " + version + " — API 前缀 /dshm-boot-rescue/backup/api/");
      return true;
    }

    if (inner === "/api/state") {
      if (!methodAllowed(req, res, "GET")) return true;
      assertReadRequest(req);
      // 轮询/失败页只读轻量状态：不扫描备份列表、不重新校验 ZIP，避免任务轮询与救援首页被重型诊断拖慢。
      var stateQuery = null;
      try { stateQuery = new URL(req.url || "/", "http://localhost"); } catch (_) { stateQuery = null; }
      var jobOnly = !!(stateQuery && stateQuery.searchParams.get("jobOnly") === "1");
      var panelView = !!(stateQuery && stateQuery.searchParams.get("view") === "panel");
      json(res, 200, jobOnly ? buildJobOnlyState(runtime) : (panelView ? buildPanelState(runtime) : await buildState(runtime)));
      return true;
    }
    if (inner === "/api/settings") {
      if (req.method === "GET") {
        assertReadRequest(req);
        json(res, 200, { ok: true, settings: settingsSnapshot(runtime) });
        return true;
      }
      if (req.method === "PUT") {
        assertMutationRequest(req);
        var settingsBody = await readJsonBody(req, 16 * 1024);
        if (runtime.job && runtime.job.running) {
          throw util.errorWithCode("BACKUP_SETTINGS_BUSY", "任务运行期间禁止修改自动备份设置，请等待完成", 409);
        }
        // 设置保存事务从此刻开始进入串行窗口：立即提升 epoch、清掉旧的自动回调/定时器，
        // 并以 settingsSavingCount 阻止任何旧设置或半应用状态下的自动任务启动。
        runtime.auto.settingsSavingCount = (runtime.auto.settingsSavingCount || 0) + 1;
        cancelAutoCallbacks(runtime);
        var settingsRun = runtime.settingsWriteQueue.catch(function () { return undefined; }).then(async function () {
          try {
            if (runtime.job && runtime.job.running) {
              throw util.errorWithCode("BACKUP_SETTINGS_BUSY", "任务运行期间禁止修改自动备份设置，请等待完成", 409);
            }
            var normalized = validateBackupSettingsBody(settingsBody, runtime.settingsState.settings);
            await saveAndApplyBackupSettings(runtime, normalized);
            return settingsSnapshot(runtime);
          } finally {
            runtime.auto.settingsSavingCount = Math.max(0, (runtime.auto.settingsSavingCount || 1) - 1);
            if (runtime.auto.settingsSavingCount === 0) finalizePendingAfterSettingsSave(runtime);
          }
        });
        runtime.settingsWriteQueue = settingsRun.catch(function () { return undefined; });
        var appliedSnapshot = await settingsRun;
        json(res, 200, {
          ok: true,
          saved: true,
          applied: true,
          autoActive: appliedSnapshot.paused !== true && appliedSnapshot.autoBackup.enabled === true,
          settings: appliedSnapshot,
        });
        return true;
      }
      try {
        res.writeHead(405, { allow: "GET, PUT", "cache-control": "no-store" });
        res.end();
      } catch (_) { /* ignore */ }
      return true;
    }
    if (inner === "/api/backups") {
      if (!methodAllowed(req, res, "GET")) return true;
      assertReadRequest(req);
      var snapshot = await buildBackupsSnapshot(runtime);
      json(res, 200, { ok: true, backups: snapshot.list, chains: snapshot.chains, baseline: snapshot.baseline, lastManual: snapshot.lastManual, writeAllowed: !runtime.readOnly && !runtime.writeBlocked && !!(runtime.coexist && runtime.coexist.writeAllowed === true), coexistence: runtime.coexist || { state: "unknown", writeAllowed: false } });
      return true;
    }
    if (inner === "/api/backup") {
      if (!methodAllowed(req, res, "POST")) return true;
      assertMutationRequest(req);
      var body = await readJsonBody(req, MAX_BODY_BYTES);
      // r17：公开接口只允许手动备份。kind 缺失视为 manual；任何其他 kind（尤其 baseline）
      // 明确拒绝，绝不静默转换成自动任务。
      var requestedKind = body.kind;
      if (requestedKind !== undefined && requestedKind !== null && requestedKind !== "manual") {
        throw util.errorWithCode(
          "BACKUP_KIND_NOT_ALLOWED",
          requestedKind === "baseline"
            ? "自动基线只能由内部调度触发，公开接口不接受 kind=baseline"
            : "公开备份接口只接受 kind=manual（收到：" + String(requestedKind) + "）",
          400
        );
      }
      // 手动备份必须显式确认；前端按钮提交 confirm:true。
      if (body.confirm !== true) throw util.errorWithCode("CONFIRM_REQUIRED", "手动备份必须显式确认（confirm:true）", 400);
      var manualDecision = fmt.backupDecisionFor("user-manual");
      if (!manualDecision) throw util.errorWithCode("BACKUP_DECISION_INVALID", "手动备份判定缺失", 500);
      var jobId = startJob(
        runtime,
        "manual",
        function (progress) {
          return runBackupWithRetention(runtime, manualDecision, { onProgress: progress });
        },
        { decision: manualDecision }
      );
      json(res, 202, { ok: true, jobId: jobId, poll: JOB_POLL_NOTE });
      return true;
    }
    if (inner === "/api/emergency") {
      if (!methodAllowed(req, res, "POST")) return true;
      assertMutationRequest(req);
      var emergencyBody = await readJsonBody(req, MAX_BODY_BYTES);
      // 来源只做“正常页/失败页”两值映射，最终写入固定常量，不接受任意客户端字符串。
      var origin = emergencyBody.origin;
      if (origin !== undefined && origin !== null && origin !== "normal" && origin !== "failure-page") {
        throw util.errorWithCode("INVALID_ORIGIN", "紧急备份来源只接受 normal 或 failure-page", 400);
      }
      var emergencySource =
        origin === "failure-page" ? TRIGGER_SOURCES.USER_EMERGENCY_FAILURE_PAGE : TRIGGER_SOURCES.USER_EMERGENCY_NORMAL;
      // 手动紧急备份仍保留前端二次确认；服务端收到请求即视为用户已确认该次点击。
      var started = await triggerEmergencyBackup(runtime, emergencySource, { userInitiated: true });
      json(res, 202, started);
      return true;
    }
    if (inner === "/api/delete") {
      if (!methodAllowed(req, res, "POST")) return true;
      assertMutationRequest(req);
      if (runtime.writeBlocked) throw util.errorWithCode("COEXISTENCE_READ_ONLY", runtime.writeBlockedReason || "共存只读模式，不能删除备份", 423);
      if (runtime.readOnly) throw util.errorWithCode("READ_ONLY", runtime.readOnlyReason || "只读状态，不能删除备份", 503);
      var deleteBody = await readJsonBody(req, MAX_BODY_BYTES);
      if (deleteBody.confirm !== true) throw util.errorWithCode("CONFIRM_REQUIRED", "删除备份必须显式确认（confirm:true）", 400);
      var deleteScope = typeof deleteBody.scope === "string" ? deleteBody.scope : "file";
      if (deleteScope !== "file") {
        var scopedChainId = typeof deleteBody.chainId === "string" ? deleteBody.chainId : "";
        if (deleteScope !== "migrate-all" && !util.isValidChainId(scopedChainId)) {
          throw util.errorWithCode("CHAIN_ID_INVALID", "chainId 非法", 400);
        }
        if (runtime.job && runtime.job.running) {
          var scopedBusy = util.errorWithCode("JOB_BUSY", "已有任务在运行：" + runtime.job.kind + "（" + runtime.job.phase + " " + runtime.job.percent + "%）", 409);
          scopedBusy.job = jobSnapshot(runtime);
          throw scopedBusy;
        }
        var scopedJobKind = deleteScope === "migrate" || deleteScope === "migrate-all" ? "delete" : (deleteScope === "rebuild-index" ? "repair" : "delete");
        var scopedJobId = startJob(runtime, scopedJobKind, async function (progress) {
          if (deleteScope === "chain" || deleteScope === "chain-damaged") {
            progress("deleting", 10, "校验整链并移入隐藏删除目录");
            var chainResult = await deleteChain(runtime, scopedChainId, { allowBroken: deleteScope === "chain-damaged" });
            if (!chainResult || chainResult.ok !== true) {
              var chainFailure = util.errorWithCode(chainResult && chainResult.code ? chainResult.code : "BACKUP_DELETE_FAILED", (chainResult && chainResult.error) || "整链删除失败", chainResult && chainResult.statusCode ? chainResult.statusCode : 500);
              chainFailure.residual = chainResult && Array.isArray(chainResult.residual) ? chainResult.residual : [];
              chainFailure.chainId = scopedChainId;
              throw chainFailure;
            }
            updateStatePathsForChain(runtime, scopedChainId, chainResult.files || [], "delete");
            await saveState(runtime);
            progress("done", 100, "整条链已删除并回读确认");
            return { ok: true, scope: deleteScope, chainId: scopedChainId, delete: chainResult, residual: chainResult.residual || [] };
          }
          if (deleteScope === "truncate") {
            var fromIndex = deleteBody.fromIndex;
            if (!Number.isSafeInteger(fromIndex) || fromIndex < 1) {
              throw util.errorWithCode("TRUNCATE_INDEX_INVALID", "截断起点非法（整链删除请使用整链删除操作）", 400);
            }
            progress("deleting", 10, "校验整链并提交缩短后的链索引");
            var truncResult = await truncateChain(runtime, scopedChainId, fromIndex);
            if (!truncResult || truncResult.ok !== true) {
              var truncFailure = util.errorWithCode(truncResult && truncResult.code ? truncResult.code : "BACKUP_DELETE_PARTIAL", (truncResult && truncResult.error) || "截断未完全确认", truncResult && truncResult.statusCode ? truncResult.statusCode : 500);
              truncFailure.residual = truncResult && Array.isArray(truncResult.residual) ? truncResult.residual : [];
              truncFailure.removedFiles = truncResult && Array.isArray(truncResult.removedFiles) ? truncResult.removedFiles : [];
              throw truncFailure;
            }
            updateStatePathsForChain(runtime, scopedChainId, truncResult.removedFiles || [], "delete");
            await saveState(runtime);
            progress("done", 100, "后缀快照点已截断并确认");
            return { ok: true, scope: deleteScope, chainId: scopedChainId, fromIndex: fromIndex, truncate: truncResult };
          }
          if (deleteScope === "rebuild-index") {
            progress("verifying", 20, "完整校验实际链成员后重建索引");
            var rebuilt = await rebuildChainIndex(runtime, scopedChainId);
            progress("done", 100, "链索引已重建并复验");
            return { ok: true, scope: deleteScope, chainId: scopedChainId, rebuild: rebuilt };
          }
          if (deleteScope === "migrate") {
            progress("migrating", 10, "校验旧平铺链并创建迁移事务");
            var migrated = await migrateFlatChain(runtime, scopedChainId);
            updateStatePathsForChain(runtime, scopedChainId, migrated.names || [], "migrate");
            await saveState(runtime);
            progress("done", 100, "旧平铺链已迁移为链目录");
            return { ok: true, scope: deleteScope, chainId: scopedChainId, migrate: migrated };
          }
          if (deleteScope === "migrate-all") {
            progress("migrating", 10, "逐个迁移可迁移的旧平铺链");
            var allMigrated = await migrateAllFlatChains(runtime);
            for (var mr = 0; mr < (allMigrated.results || []).length; mr += 1) {
              var one = allMigrated.results[mr];
              if (one && one.ok && one.result) updateStatePathsForChain(runtime, one.chainId, one.result.names || [], "migrate");
            }
            await saveState(runtime);
            progress("done", 100, "旧平铺链迁移流程结束");
            return { ok: allMigrated.ok === true, scope: deleteScope, results: allMigrated.results || [] };
          }
          throw util.errorWithCode("DELETE_SCOPE_INVALID", "不支持的删除范围：" + deleteScope, 400);
        });
        json(res, 202, { ok: true, jobId: scopedJobId, poll: JOB_POLL_NOTE });
        return true;
      }
      var deleteResolved = await util.resolveBackupFileInput(runtime.paths, deleteBody.file);
      var deletePath = deleteResolved && typeof deleteResolved.path === "string" ? deleteResolved.path : "";
      if (!deletePath) throw util.errorWithCode("DELETE_NOT_ALLOWED", "缺少要删除的备份文件", 400);
      // 只允许删除当前插件自己的备份目录内、严格命名的普通备份文件；legacy 目录只读，绝不删除。
      if (dirname(deletePath) !== runtime.paths.backupDir) {
        throw util.errorWithCode("DELETE_NOT_ALLOWED", "只允许删除当前插件备份目录内的备份文件（旧目录/外部路径只读）", 400);
      }
      if (!fmt.isRecognizedBackupFileName(basename(deletePath))) {
        throw util.errorWithCode("DELETE_NOT_ALLOWED", "只能删除符合严格命名规则的备份文件", 400);
      }
      if (runtime.job && runtime.job.running) {
        var deleteBusy = util.errorWithCode("JOB_BUSY", "已有任务在运行：" + runtime.job.kind + "（" + runtime.job.phase + " " + runtime.job.percent + "%）", 409);
        deleteBusy.job = jobSnapshot(runtime);
        throw deleteBusy;
      }
      var deleteJobId = startJob(runtime, "delete", function (progress) {
        progress("deleting", 10, "检查依赖链引用关系");
        return findChainDependents(runtime.paths, deletePath).then(function (dependents) {
          if (Array.isArray(dependents) && dependents.length > 0) {
            // 删父包/中间增量前必须检查引用关系：仍被后续增量引用的文件拒绝单独删除。
            var inUse = util.errorWithCode(
              "BACKUP_IN_USE_BY_CHAIN",
              "该备份仍被后续增量引用，不能单独删除（引用文件：" + dependents.map(function (item) { return basename(String(item || "")); }).join("、") + "）",
              409
            );
            inUse.dependents = dependents;
            inUse.file = deletePath;
            throw inUse;
          }
          progress("deleting", 40, "删除备份 ZIP 与 .sha256 旁文件并回读确认");
          return deleteBackup(runtime, deletePath);
        }).then(async function (result) {
          if (!result || result.ok !== true) {
            // ZIP 删除失败：条目保留；ZIP 已删但旁文件残留：明确报部分完成，绝不伪报已删除。
            var failure = util.errorWithCode(
              result && result.code ? result.code : "BACKUP_DELETE_FAILED",
              (result && result.error) || "删除备份失败",
              result && result.statusCode ? result.statusCode : 500
            );
            failure.file = deletePath;
            failure.fileDeleted = !!(result && result.fileDeleted === true);
            failure.sidecarDeleted = !!(result && result.sidecarDeleted === true);
            failure.residual = result && Array.isArray(result.residual) ? result.residual : [];
            throw failure;
          }
          // 只有 ZIP 与旁文件都确认删除后才清理状态记录。
          if (runtime.state.verified && typeof runtime.state.verified === "object") delete runtime.state.verified[deletePath];
          if (runtime.state.backupOrigins && typeof runtime.state.backupOrigins === "object") {
            var originKeys = Object.keys(runtime.state.backupOrigins);
            for (var ok = 0; ok < originKeys.length; ok += 1) {
              var originItem = runtime.state.backupOrigins[originKeys[ok]];
              if (originItem && originItem.file === deletePath) delete runtime.state.backupOrigins[originKeys[ok]];
            }
          }
          if (runtime.incrementalHead && runtime.incrementalHead.file === deletePath) runtime.incrementalHead = null;
          await saveState(runtime);
          progress("done", 100, "备份 ZIP 与旁文件已删除并确认");
          return { ok: true, delete: result, file: deletePath, name: basename(deletePath) };
        });
      });
      json(res, 202, { ok: true, jobId: deleteJobId, poll: JOB_POLL_NOTE });
      return true;
    }
    if (inner === "/api/inspect") {
      if (!methodAllowed(req, res, "POST")) return true;
      assertMutationRequest(req);
      var inspectBody = await readJsonBody(req, MAX_BODY_BYTES);
      var inspectResolved = await util.resolveBackupFileInput(runtime.paths, inspectBody.file);
      var inspectPath = inspectResolved.path;
      // 只读任务：共存只读期间仍允许预览；与备份/恢复写任务共用单任务槽。
      var inspectJobId = startJob(
        runtime,
        "inspect",
        function (progress) {
          progress("scanning", 2, "读取备份文件与中央目录（只读预览）");
          return inspectBackup(runtime, inspectPath, {
            onProgress: function (percent, message) {
              progress("scanning", percent, message);
            },
          }).then(function (inspection) {
            // 必须先注册 preview/internal，再把 done/result 暴露给前端；
            // 否则前端拿到 previewId 时服务端可能还不存在该预览。
            cleanupPreviews(runtime);
            runtime.previews[inspection.internal.previewId] = inspection.internal;
            progress("done", 100, "预览已生成（未写入）");
            return { ok: true, previewId: inspection.preview.previewId, preview: inspection.preview };
          });
        },
        { readOnly: true }
      );
      json(res, 202, { ok: true, jobId: inspectJobId, poll: JOB_POLL_NOTE });
      return true;
    }
    if (inner === "/api/restore") {
      if (!methodAllowed(req, res, "POST")) return true;
      assertMutationRequest(req);
      var restoreBody = await readJsonBody(req, MAX_BODY_BYTES);
      // r16 服务端独立执行恢复门槛，不能只依赖前端按钮禁用。
      // 保留总闸门判断，便于将来显式关闭；当前 r16 已开放。
      if (RESTORE_WRITE_GATE.enabled !== true) {
        throw util.errorWithCode("RESTORE_SAFETY_GATE", RESTORE_WRITE_GATE.reason, 503);
      }
      if (runtime.writeBlocked) throw util.errorWithCode("COEXISTENCE_READ_ONLY", runtime.writeBlockedReason || "检测到旧备份插件，恢复写入处于共存只读模式", 423);
      if (restoreBody.confirm !== true) throw util.errorWithCode("CONFIRM_REQUIRED", "恢复必须显式确认（confirm:true）", 400);
      cleanupPreviews(runtime);
      var internal = runtime.previews[restoreBody.previewId];
      if (!internal || !Number.isFinite(internal.createdAt) || Date.now() - internal.createdAt > PREVIEW_TTL_MS) {
        throw util.errorWithCode("PREVIEW_EXPIRED", "预览已过期或不存在，请重新选择备份并预览", 409);
      }
      if (internal.canRestore !== true) throw util.errorWithCode("RESTORE_PREVIEW_INVALID", "预览结果不可恢复，请重新预览", 409);
      if (Array.isArray(internal.conflicts) && internal.conflicts.length > 0) throw util.errorWithCode("RESTORE_PREVIEW_INVALID", "预览存在冲突，不能恢复；请重新预览", 409);
      if (internal.targetFresh !== true) throw util.errorWithCode("TARGET_NOT_FRESH", "预览目标不是全新实例，禁止恢复", 409);
      // r17：exact 或 core-mismatch 才可能有可提交预览；其余 fail closed。
      var previewMode =
        internal.restoreMode === "cross-version" || internal.versionLevel === "core-mismatch"
          ? "cross-version"
          : internal.versionLevel === "exact"
            ? "exact"
            : null;
      if (previewMode === null) {
        throw util.errorWithCode(
          internal.versionLevel === "format-mismatch" ? "BACKUP_FORMAT_INCOMPATIBLE" : "BACKUP_VERSION_UNKNOWN",
          "预览的版本关系不可恢复（格式不兼容或版本未知），请重新预览",
          409
        );
      }
      // 跨版本恢复必须额外显式确认；缺少时不创建任务、不创建 staging、不写目标。
      var crossVersionConfirm = restoreBody.crossVersionConfirm === true;
      if (previewMode === "cross-version" && crossVersionConfirm !== true) {
        throw util.errorWithCode(
          "CROSS_VERSION_CONFIRM_REQUIRED",
          "本次预览属于跨版本恢复：必须针对本次预览阅读风险并显式提交 crossVersionConfirm:true（confirm:true 不能替代）",
          409
        );
      }
      // r19.9：风险插件必须独立确认，并绑定预览风险令牌；Host 在创建任务前先校验一次，
      // executeRestore 内还会重新分析风险并再次校验，不能只信前端。
      var confirmRiskyPlugins = restoreBody.confirmRiskyPlugins === true;
      var riskyPluginsToken = typeof restoreBody.riskyPluginsToken === "string" ? restoreBody.riskyPluginsToken : "";
      if ((internal.pluginRiskyCount || 0) > 0) {
        if (confirmRiskyPlugins !== true) {
          throw util.errorWithCode(
            "RISKY_PLUGIN_CONFIRM_REQUIRED",
            "本次恢复包含存在故障证据的插件：必须显式提交 confirmRiskyPlugins:true 并附带与本次预览绑定的 riskToken",
            409
          );
        }
        if (!internal.pluginRiskToken || riskyPluginsToken !== internal.pluginRiskToken) {
          throw util.errorWithCode(
            "RISKY_PLUGIN_CONFIRM_STALE",
            "风险插件确认令牌与本次预览不匹配（预览变化、文件变化或重新选择备份后确认失效），请重新预览",
            409
          );
        }
      }
      var jobId2 = startJob(runtime, "restore", function (progress) {
        return executeRestore(runtime, internal, {
          onProgress: progress,
          crossVersionConfirm: crossVersionConfirm,
          confirmRiskyPlugins: confirmRiskyPlugins,
          riskyPluginsToken: riskyPluginsToken,
          createPreRestoreBackup: function (onProgress) {
            var preDecision = fmt.backupDecisionFor("restore-pre-snapshot");
            if (!preDecision) throw util.errorWithCode("BACKUP_DECISION_INVALID", "恢复前快照判定缺失", 500);
            return createBackup(runtime, preDecision, { requireHealthy: false, onProgress: onProgress });
          },
        });
      });
      delete runtime.previews[restoreBody.previewId];
      json(res, 202, { ok: true, jobId: jobId2, poll: JOB_POLL_NOTE });
      return true;
    }
    if (inner === "/api/verify") {
      if (!methodAllowed(req, res, "POST")) return true;
      assertMutationRequest(req);
      var verifyBody = await readJsonBody(req, MAX_BODY_BYTES);
      var verifyResolved = await util.resolveBackupFileInput(runtime.paths, verifyBody.file);
      var filePath = verifyResolved.path;
      // 大文件校验不能在 POST 内同步等待（前端 12s AbortController 会把结果变成
      // “请求中止/结果未知”）；改为后台任务，结果经 /api/state 轮询。
      var verifyJobId = startJob(
        runtime,
        "verify",
        function (progress) {
          progress("verifying", 2, "读取备份文件与中央目录（后台任务）");
          return verifyBackupFile(runtime.paths, filePath, {
            onProgress: function (percent, message) {
              progress("verifying", percent, message);
            },
          }).then(async function (verifyResult) {
            var verifySummary = {
              ok: verifyResult.ok === true,
              verified: verifyResult.ok === true,
              sha256: verifyResult.sha256 || null,
              errors: Array.isArray(verifyResult.errors) ? verifyResult.errors : [],
              entries: verifyResult.entries || 0,
              checkedAt: util.nowIso(),
            };
            var stateWarning = null;
            if (verifyResult.ok && typeof verifyResult.sha256 === "string" && !runtime.writeBlocked && !runtime.readOnly) {
              try {
                var verifiedInfo = await stat(filePath);
                runtime.state.verified = runtime.state.verified && typeof runtime.state.verified === "object" ? runtime.state.verified : {};
                runtime.state.verified[filePath] = { sha256: verifyResult.sha256, size: verifiedInfo.size, verifiedAt: util.nowIso(), source: "verify" };
                var savedCache = await saveState(runtime);
                if (!savedCache.ok) stateWarning = "校验结果已得到，但 state.json 保存失败：" + savedCache.error;
              } catch (cacheError) {
                stateWarning = "保存校验状态失败：" + util.errText(cacheError);
                if (runtime.logger) runtime.logger.error(stateWarning);
              }
            }
            progress("done", 100, verifySummary.ok ? "校验通过" : "校验未通过（完整性失败）");
            return { ok: true, verify: verifySummary, stateWarning: stateWarning };
          });
        },
        { readOnly: true }
      );
      json(res, 202, { ok: true, jobId: verifyJobId, poll: JOB_POLL_NOTE });
      return true;
    }
    json(res, 404, { ok: false, error: "未知接口：" + inner, code: "NOT_FOUND" });
    return true;
  } catch (error) {
    try {
      var payload = { ok: false, error: util.errText(error), code: error.code || "ROUTE_FAILED" };
      if (error && error.job) payload.job = error.job;
      json(res, error.statusCode || 500, payload);
    } catch (_) {
      // ignore
    }
    return true;
  }
}

// 备份文件解析已统一到 util.resolveBackupFileInput（own/legacy 同一实现）。

function cleanupPreviews(runtime) {
  var now = Date.now();
  var ids = Object.keys(runtime.previews);
  for (var i = 0; i < ids.length; i += 1) {
    var item = runtime.previews[ids[i]];
    if (!item || now - item.createdAt > PREVIEW_TTL_MS) delete runtime.previews[ids[i]];
  }
}

// ── 紧急备份（只允许用户显式触发的 emergency；绝不由自动任务产生）─────────

async function triggerEmergencyBackup(runtime, source, options) {
  try {
    var triggerSource = source || TRIGGER_SOURCES.USER_EMERGENCY_NORMAL;
    var decision = fmt.backupDecisionFor(triggerSource);
    if (
      !decision ||
      decision.kind !== "emergency" ||
      decision.automatic !== false ||
      (triggerSource !== TRIGGER_SOURCES.USER_EMERGENCY_NORMAL && triggerSource !== TRIGGER_SOURCES.USER_EMERGENCY_FAILURE_PAGE)
    ) {
      return { ok: false, started: false, reason: "非法触发来源：emergency 只能由用户显式紧急备份产生", triggerSource: null };
    }
    if (runtime.writeBlocked) {
      return { ok: true, started: false, reason: runtime.writeBlockedReason || "共存只读状态，不能紧急备份", triggerSource: triggerSource };
    }
    if (runtime.readOnly) return { ok: true, started: false, reason: runtime.readOnlyReason || "只读状态", triggerSource: triggerSource };
    if (runtime.job && runtime.job.running) {
      var busy = jobSnapshot(runtime);
      return {
        ok: true,
        started: false,
        reason: "已有任务在运行：" + runtime.job.kind + "（" + runtime.job.phase + " " + runtime.job.percent + "%）",
        triggerSource: triggerSource,
        job: busy,
        existingJob: busy,
      };
    }
    runtime.logger.info("触发紧急备份：triggerSource=" + triggerSource + " action=" + decision.action);
    var jobId = startJob(runtime, "emergency", function (progress) {
      return runBackupWithRetention(runtime, decision, { onProgress: progress });
    }, { decision: decision });
    return { ok: true, started: true, jobId: jobId, reason: "已开始紧急备份", source: triggerSource, triggerSource: triggerSource };
  } catch (error) {
    if (runtime.logger) runtime.logger.error("紧急备份启动失败：" + util.errText(error));
    return { ok: false, started: false, reason: util.errText(error), code: error && error.code ? error.code : "EMERGENCY_FAILED", job: error && error.job ? error.job : null };
  }
}

// ── 启动后自动任务：启动补备 + Host 侧插件失败扫描（无周期定时器） ────────

function scheduleStartupTasks(runtime) {
  if (runtime.writeBlocked) {
    runtime.logger.info("共存只读模式：跳过启动补备与故障扫描（不写备份目录）");
    return;
  }
  if (autoWritesPaused(runtime)) {
    // 配置/设置损坏时不能把自动任务回退成“默认开启”：启动补备一律暂停。
    var snapshot = settingsSnapshot(runtime);
    runtime.logger.error(
      "配置或设置损坏：跳过启动补备与自动清理（手动备份/手动紧急备份仍可用）：" + String(snapshot.pausedReason || "")
    );
    return;
  }
  // Host 侧软失败扫描只保留诊断：不再自动触发任何备份（自动备份只允许 baseline）。
  if (!runtime.failureScanTimer) {
    runtime.failureScanTimer = setTimeout(function () {
      detectHostSidePluginFailures(runtime).catch(function (error) {
        if (runtime.logger) runtime.logger.error("启动后插件失败扫描异常：" + util.errText(error));
      });
    }, STARTUP_FAILURE_SCAN_DELAY_MS);
    try {
      if (runtime.failureScanTimer && typeof runtime.failureScanTimer.unref === "function") runtime.failureScanTimer.unref();
    } catch (_) {
      // ignore
    }
  }
  // r19.7：只保留“回答完成”和“下次启动补备”两个自动来源。
  // 不注册运行周期间隔、每日定时、退出或进入后台触发。
  scheduleStartupCatchup(runtime);
}

/**
 * Host 侧软失败检测：loader.await() 之后读取 loader.entries()：
 *   · entry.fiber.state === 3（FAILED）→ 记录明确失败条目与诊断证据，但不自动触发任何备份；
 *   · entry.fiber 不存在且 entry.disabled !== true → 只记录诊断（no-fiber）；
 *   · 两类条目分别列出，供失败页诊断、备份故障证据与恢复风险使用。
 * 只做诊断记录，不修改任何插件状态，不创建备份/任务。
 */
/**
 * 纯扫描：使用与 coexistence 共用的严格 materializer，接受 Array 或同步 iterable generator。
 * 条目/materialize/字段读取任一异常都返回 ok:false，不静默返回 suspects=[]。
 * 不写状态、不触发备份；副作用只在 detectHostSidePluginFailures() 内发生。
 */
export function scanHostLoaderEntries(loader) {
  if (!loader || typeof loader.entries !== "function") return { ok: false, reason: "loader 不可用" };
  const materialized = materializeLoaderEntries(loader);
  if (!materialized.ok) return { ok: false, reason: "loader.entries() 结构非法：" + materialized.error };
  const entries = materialized.entries;
  const suspects = [];
  const failedEntries = [];
  const noFiberEntries = [];
  try {
    for (let i = 0; i < entries.length; i += 1) {
      const entry = entries[i];
      const options = entry.options;
      if (options.group) continue;
      if (entry.disabled === true) continue;
      const fiberState = entry.fiber && typeof entry.fiber.state === "number" ? entry.fiber.state : null;
      const failed = fiberState === 3;
      const missingFiber = entry.fiber === undefined || entry.fiber === null;
      if (!failed && !missingFiber) continue;
      const suspect = {
        id: options.id || entry.id || "",
        name: options.name || "",
        state: fiberState === null ? "no-fiber" : String(fiberState),
        failed: failed === true,
        noFiber: missingFiber === true,
      };
      suspects.push(suspect);
      // 触发依据只认明确失败（fiber.state===3）；no-fiber 只记录诊断。
      if (failed) failedEntries.push(suspect);
      if (missingFiber) noFiberEntries.push(suspect);
    }
  } catch (error) {
    return { ok: false, reason: "Host loader entry 字段读取失败：" + util.errText(error) };
  }
  return {
    ok: true,
    suspects: suspects,
    failedEntries: failedEntries,
    noFiberEntries: noFiberEntries,
    failedCount: failedEntries.length,
    noFiberCount: noFiberEntries.length,
  };
}

async function detectHostSidePluginFailures(runtime) {
  try {
    var loader = runtime.ctx && typeof runtime.ctx.get === "function" ? runtime.ctx.get("loader") : null;
    if (!loader || typeof loader.entries !== "function") {
      runtime.diag.loader = "unavailable";
      return { ok: false, reason: "loader 不可用" };
    }
    runtime.diag.loader = "ok";
    try {
      if (typeof loader.await === "function") await loader.await();
    } catch (_) {
      // loader.await 失败不阻断：继续按当前快照探测
    }
    var scanned = scanHostLoaderEntries(loader);
    if (!scanned.ok) {
      runtime.diag.loader = "error: " + scanned.reason;
      return { ok: false, reason: scanned.reason };
    }
    var suspects = scanned.suspects;
    var failedEntries = Array.isArray(scanned.failedEntries) ? scanned.failedEntries : [];
    var noFiberEntries = Array.isArray(scanned.noFiberEntries) ? scanned.noFiberEntries : [];
    if (suspects.length > 0) {
      runtime.logger.error("Host 侧插件诊断：" + JSON.stringify(suspects.slice(0, 10)));
    }
    if (failedEntries.length > 0) {
      // r19.14：明确失败（fiber.state=3）只记录诊断证据；自动备份只允许是合法 baseline。
      runtime.state.lastPluginFailure = {
        at: util.nowIso(),
        decision: "diagnostic-only",
        reason: "存在 fiber.state=3 的明确失败条目：仅记录诊断，不自动触发备份（自动备份只允许 baseline）",
        triggerSource: null,
        suspects: suspects.slice(0, 30),
        failedEntries: failedEntries.slice(0, 30),
        noFiberEntries: noFiberEntries.slice(0, 30),
        failedCount: failedEntries.length,
        noFiberCount: noFiberEntries.length,
        emergency: null,
        detectedFailed: true,
      };
      if (runtime.sharedDiagnostics) runtime.sharedDiagnostics.hostLoader = runtime.state.lastPluginFailure;
      await saveState(runtime);
      return {
        ok: true,
        suspects: suspects,
        failedEntries: failedEntries,
        noFiberEntries: noFiberEntries,
        decision: "diagnostic-only",
        triggerSource: null,
        emergency: null,
      };
    }
    if (noFiberEntries.length > 0) {
      // no-fiber 只记录诊断，不单独触发自动异常抢备。
      runtime.state.lastPluginFailure = {
        at: util.nowIso(),
        decision: "diagnostic-only",
        reason: "只有 no-fiber 条目：仅记录诊断，不触发自动备份",
        triggerSource: null,
        suspects: suspects.slice(0, 30),
        failedEntries: [],
        noFiberEntries: noFiberEntries.slice(0, 30),
        failedCount: 0,
        noFiberCount: noFiberEntries.length,
        emergency: null,
      };
      if (runtime.sharedDiagnostics) runtime.sharedDiagnostics.hostLoader = runtime.state.lastPluginFailure;
      await saveState(runtime);
      return {
        ok: true,
        suspects: suspects,
        failedEntries: failedEntries,
        noFiberEntries: noFiberEntries,
        decision: "diagnostic-only",
        triggerSource: null,
      };
    }
    return { ok: true, suspects: suspects, failedEntries: failedEntries, noFiberEntries: noFiberEntries, decision: "none", triggerSource: null };
  } catch (error) {
    runtime.diag.loader = "error: " + util.errText(error);
    return { ok: false, reason: util.errText(error) };
  }
}

// ── 合并版工厂 ───────────────────────────────────────────────────────────

export function createBackupService(ctx, options) {
  var runtime = createRuntime(ctx, options || {});
  installAnswerEventBridge(runtime);
  // 注意：pendingRestart 清理推迟到 applyCoexistence() 判定完成之后（受同一写入门禁）。
  runtime.pendingRestartCleanupPending = runtime.state.pendingRestart === true;
  function startSchedulers() {
    if (runtime.started) return;
    if (runtime.writeBlocked || runtime.readOnly) return;
    if (!runtime.coexist || runtime.coexist.writeAllowed !== true) return;
    runtime.started = true;
    scheduleStartupTasks(runtime);
  }
  function applyCoexistence(coexist) {
    var next = coexist && typeof coexist === "object" ? coexist : { state: "unknown", writeAllowed: false, reason: "共存状态未确认（fail closed）" };
    runtime.coexist = next;
    // 实际 profile 无法确认（或插件路径与 DSH_PROFILE_DIR 冲突）时，即使共存 absent
    // 也不开放写入：避免救援/备份/共存检测指向不同实例。
    if (runtime.paths.profileConfirmed !== true) {
      runtime.writeBlocked = true;
      runtime.writeBlockedReason =
        "无法确认实际 profile（" + String(runtime.paths.profileSource || "unconfirmed") + "），备份/恢复写入保持关闭（fail closed）";
      return { writeAllowed: false, started: false, reason: runtime.writeBlockedReason };
    }
    if (next.writeAllowed !== true) {
      runtime.writeBlocked = true;
      runtime.writeBlockedReason = next.reason || "共存只读模式";
      return { writeAllowed: false, started: false, reason: runtime.writeBlockedReason };
    }
    runtime.writeBlocked = false;
    runtime.writeBlockedReason = "";
    if (runtime.pendingRestartCleanupPending) {
      runtime.pendingRestartCleanupPending = false;
      runtime.logger.info("共存判定已明确 absent：处理上次恢复后的冷重启标记");
      runtime.state.pendingRestart = false;
      runtime.state.lastRestore = runtime.state.lastRestore || null;
      // 恢复完成后的首次启动不得凭空自动补备；只允许恢复完成后新的回答完成事件或手动备份。
      runtime.auto.suppressStartupCatchupReason = "restore-cold-restart";
      var lastFinished = runtime.state.lastRestore && runtime.state.lastRestore.finishedAt ? Date.parse(runtime.state.lastRestore.finishedAt) : NaN;
      runtime.auto.suppressStartupCatchupAfterMs = isFinite(lastFinished) ? lastFinished : Date.now();
      saveState(runtime).catch(function () { return undefined; });
    }
    startSchedulers();
    return { writeAllowed: true, started: runtime.started, reason: "" };
  }
  return {
    runtime: runtime,
    buildState: function (options) { return buildState(runtime, options); },
    buildLightState: function () { return buildJobOnlyState(runtime); },
    handle: function (req, res, subpath) { return handle(runtime, req, res, subpath); },
    applyCoexistence: applyCoexistence,
    startSchedulers: startSchedulers,
  };
}
