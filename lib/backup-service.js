// dshm-boot-rescue v1.5.0 — 备份/恢复服务模块（由合并版 lib/index.js 挂载）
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
import { readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import * as fmt from "./format.js";
import * as util from "./util.js";
import { createBackup, verifyBackupFile, rotateBackups, cleanupBackups, readBackupHealth, scanSessionArtifacts } from "./backup.js";
import { inspectBackup, executeRestore } from "./restore.js";
import { materializeLoaderEntries } from "./coexistence.js";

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
const STARTUP_FAILURE_SCAN_DELAY_MS = 15000;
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
const AUTO_DEFAULT_STARTUP_CATCHUP_DELAY_MS = 3000;
const AUTO_DEFAULT_STABLE_POLL_MS = 250;
const AUTO_DEFAULT_STABLE_MAX_WAIT_MS = 30000;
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
    autoBackup: { enabled: false, afterAnswer: false, startupCatchup: false },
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
    autoBackup: { enabled: true, afterAnswer: true, startupCatchup: true },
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
  settings.cleanup.scope = "B";
  settings.cleanup.keep.baseline = legacy && Number.isSafeInteger(legacy.keepBaseline) && legacy.keepBaseline > 0 ? legacy.keepBaseline : 3;
  settings.cleanup.keep.emergency = legacy && Number.isSafeInteger(legacy.keepEmergency) && legacy.keepEmergency > 0 ? legacy.keepEmergency : 2;
  settings.cleanup.keep.manual = null;
  settings.cleanup.keep["pre-restore"] = null;
  settings.cleanup.scopeCConfirmed = false;
  return settings;
}

function isKeepValue(value) {
  return Number.isSafeInteger(value) && value >= 1 && value <= AUTO_KEEP_MAX;
}

function validateStoreAutoSettings(raw) {
  function fail(message) {
    throw util.errorWithCode("BACKUP_SETTINGS_INVALID", "backup-settings.json 字段非法：" + message, 400);
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) fail("顶层必须是对象");
  var topKeys = Object.keys(raw).sort();
  if (topKeys.length !== 3 || topKeys.join(",") !== "autoBackup,cleanup,schemaVersion") fail("顶层字段不在白名单");
  if (raw.schemaVersion !== 1) fail("schemaVersion 必须为 1");
  var auto = raw.autoBackup;
  if (!auto || typeof auto !== "object" || Array.isArray(auto)) fail("autoBackup 必须是对象");
  var autoKeys = Object.keys(auto).sort();
  if (autoKeys.length !== 3 || autoKeys.join(",") !== "afterAnswer,enabled,startupCatchup") fail("autoBackup 字段不在白名单");
  if (typeof auto.enabled !== "boolean" || typeof auto.afterAnswer !== "boolean" || typeof auto.startupCatchup !== "boolean") {
    fail("autoBackup 开关必须是布尔值");
  }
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
  if (!isKeepValue(cleanup.keep.baseline) || !isKeepValue(cleanup.keep.emergency)) fail("baseline/emergency 保留份数必须是 1-" + AUTO_KEEP_MAX + " 的整数");
  var normalizedKeep = {
    manual: cleanup.keep.manual === null ? null : cleanup.keep.manual,
    baseline: cleanup.keep.baseline,
    emergency: cleanup.keep.emergency,
    "pre-restore": cleanup.keep["pre-restore"] === null ? null : cleanup.keep["pre-restore"],
  };
  if (normalizedKeep.manual !== null && !isKeepValue(normalizedKeep.manual)) fail("manual 保留份数非法");
  if (normalizedKeep["pre-restore"] !== null && !isKeepValue(normalizedKeep["pre-restore"])) fail("pre-restore 保留份数非法");
  if (cleanup.scope === "C") {
    if (!isKeepValue(normalizedKeep.manual) || !isKeepValue(normalizedKeep["pre-restore"])) fail("C 范围必须为 manual/pre-restore 设置有效正整数保留份数");
    if (cleanup.scopeCConfirmed !== true) fail("C 范围缺少已确认标记");
  }
  return {
    schemaVersion: 1,
    autoBackup: { enabled: auto.enabled, afterAnswer: auto.afterAnswer, startupCatchup: auto.startupCatchup },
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
    if (["autoBackup", "cleanup", "confirmScopeC"].indexOf(topKeys[ti]) === -1) {
      fail(400, "BACKUP_SETTINGS_FIELDS", "设置请求含未开放字段：" + topKeys[ti]);
    }
  }
  if (topKeys.indexOf("autoBackup") === -1 || topKeys.indexOf("cleanup") === -1) fail(400, "BACKUP_SETTINGS_FIELDS", "设置请求缺少 autoBackup/cleanup");
  if (body.confirmScopeC !== undefined && typeof body.confirmScopeC !== "boolean") fail(400, "BACKUP_SETTINGS_INVALID", "confirmScopeC 必须是布尔值");
  var auto = body.autoBackup;
  if (!auto || typeof auto !== "object" || Array.isArray(auto)) fail(400, "BACKUP_SETTINGS_INVALID", "autoBackup 必须是对象");
  var autoKeys = Object.keys(auto).sort();
  if (autoKeys.length !== 3 || autoKeys.join(",") !== "afterAnswer,enabled,startupCatchup") fail(400, "BACKUP_SETTINGS_FIELDS", "autoBackup 字段不在白名单");
  if (typeof auto.enabled !== "boolean" || typeof auto.afterAnswer !== "boolean" || typeof auto.startupCatchup !== "boolean") {
    fail(400, "BACKUP_SETTINGS_INVALID", "autoBackup 开关必须是布尔值");
  }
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
    if (!isKeepValue(value)) fail(400, "BACKUP_SETTINGS_INVALID", name + " 保留份数必须是 1-" + AUTO_KEEP_MAX + " 的整数");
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
    autoBackup: { enabled: auto.enabled, afterAnswer: auto.afterAnswer, startupCatchup: auto.startupCatchup },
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
  if (!state.verified || typeof state.verified !== "object" || Array.isArray(state.verified)) state.verified = {};
  if (!state.backupOrigins || typeof state.backupOrigins !== "object" || Array.isArray(state.backupOrigins)) state.backupOrigins = {};
  if (typeof state.version !== "number") state.version = 1;
  boundBackupOrigins(state);
  return state;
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
  try {
    await util.writeJsonAtomic(runtime.paths.statePath, runtime.state);
    runtime.stateSaveError = null;
    return { ok: true, skipped: false, reason: "", error: null };
  } catch (error) {
    runtime.stateSaveError = util.errText(error);
    if (runtime.logger) runtime.logger.error("保存 state.json 失败（状态可能无法在重启后恢复）：" + util.errText(error));
    return { ok: false, skipped: false, reason: "state-save-failed", error: runtime.stateSaveError };
  }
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
  };
  runtime.settingsState = loadBackupSettingsState(paths, config);
  runtime.settingsWriteQueue = Promise.resolve();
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
  if (runtime.logger && triggerSource) {
    runtime.logger.info("任务开始：kind=" + kind + " triggerSource=" + triggerSource + " job=" + job.id);
  }
  var progress = function (phase, percent, message) {
    if (job.running && !job.finalizing) {
      job.phase = phase;
      job.percent = Math.max(0, Math.min(100, percent));
      job.message = typeof message === "string" ? message : "";
    }
  };

  (async function () {
    var lock = null;
    try {
      lock = await util.acquireLock(runtime.paths.lockPath, kind);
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
        job.phase = "failed";
        job.error = buildJobError(result);
        job.message = "失败：" + job.error.message;
        if (runtime.logger) runtime.logger.error("任务失败 kind=" + kind + " triggerSource=" + String(triggerSource || "-") + "：" + job.error.message);
        finalizeJobState(runtime, kind, result, null, triggerSource, decision);
      } else {
        job.phase = "done";
        job.percent = 100;
        job.message =
          kind === "restore"
            ? "恢复完成（需要冷重启）"
            : kind === "verify"
              ? "校验完成"
              : kind === "inspect"
                ? "预览完成"
                : "完成";
        finalizeJobState(runtime, kind, result, null, triggerSource, decision);
        if (runtime.logger && triggerSource) {
          runtime.logger.info(
            "任务完成：kind=" + kind + " triggerSource=" + triggerSource + " job=" + job.id + " file=" + (result && result.file ? result.file : "-")
          );
        }
      }
    } catch (error) {
      job.failedPhase = job.phase;
      job.phase = "failed";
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
      if (report) job.result = report;
      if (runtime.logger) runtime.logger.error("任务失败 kind=" + kind + " triggerSource=" + String(triggerSource || "-") + "：" + job.error.message);
      finalizeJobState(runtime, kind, report, error, triggerSource, decision);
    } finally {
      // 终态发布顺序：先进入 finalizing（对外仍 running=true），完成锁释放、
      // state 保存和错误/警告归集后，才一次性发布 running=false + finishedAt。
      // 这样调用方第一次看到 running:false 时，stateSaveError/lockReleaseError/warnings
      // 已经全部就位，不存在随后才补出的收尾错误窗口。
      var terminalPhase = job.phase;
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
            if (job.message && terminalPhase === "done") job.message = "恢复完成（需要冷重启；但 state.json 保存失败，重启后结果可能不可见）";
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
        try {
          notifyJobFinished(runtime);
        } catch (notifyError) {
          if (runtime.logger) runtime.logger.error("自动触发后继调度异常：" + util.errText(notifyError));
        }
      }
    }
  })();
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

function finalizeJobState(runtime, kind, result, error, triggerSource, decision) {
  try {
    if (kind === "baseline" || kind === "manual" || kind === "emergency" || kind === "pre-restore") {
      var isAutomatic = !!(decision && decision.automatic === true);
      if (error || !result || result.ok !== true) {
        if (isAutomatic && runtime.auto) runtime.auto.runningMarkerSeq = null;
        return;
      }
      var source = triggerSource || result.triggerSource || null;
      var record = {
        file: result.file,
        name: result.name,
        kind: kind,
        backupAction: decision ? decision.action : (result.backupAction || null),
        createdAt: result.createdAt,
        size: result.size,
        sha256: result.sha256,
        verifiedAt: result.verifiedAt || util.nowIso(),
        counts: result.counts || null,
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
    autoBackup: cloneAutoSettings(state.settings).autoBackup,
    cleanup: cloneAutoSettings(state.settings).cleanup,
    maxKeep: AUTO_KEEP_MAX,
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

function handleSessionEvent(runtime, session, event) {
  if (!runtime.answerEvent || runtime.answerEvent.available !== true || runtime.answerEvent.subscribed !== true) {
    return { triggered: false, reason: "answer-event-unavailable" };
  }
  if (!event || event.type !== "turn/end") return { triggered: false, reason: "not-turn-end" };
  var reason = event.data && event.data.reason && typeof event.data.reason === "object" ? event.data.reason : null;
  if (!reason || reason.kind !== "completed") return { triggered: false, reason: "turn-not-completed" };
  runtime.answerEvent.lastEventAt = util.nowIso();
  runtime.answerEvent.lastTurn = event.data && typeof event.data.turn === "number" ? event.data.turn : null;
  var eventInfo = {
    eventType: "turn/end",
    reasonKind: "completed",
    source: "session/event",
    sessionId: session && typeof session.id === "string" ? session.id : null,
    turn: event.data && typeof event.data.turn === "number" ? event.data.turn : null,
    eventAt: runtime.answerEvent.lastEventAt,
  };
  if (runtime.auto && runtime.auto.settingsSavingCount > 0) {
    runtime.auto.pendingDuringSettingsSave = true;
    runtime.auto.pendingSession = session || null;
    runtime.auto.pendingEvent = eventInfo;
    return { triggered: false, deferred: true, reason: "settings-saving" };
  }
  if (!isAutoTriggerEnabled(runtime, "afterAnswer")) {
    return { triggered: false, reason: "after-answer-disabled-or-not-ready" };
  }
  runtime.auto.pendingSession = session || null;
  markPendingAnswerBackup(runtime, eventInfo);
  if (runtime.job && runtime.job.running) {
    runtime.auto.pendingAfterJob = true;
    return { triggered: true, deferred: true, reason: "job-running" };
  }
  scheduleAnswerStableCheck(runtime);
  return { triggered: true, deferred: false, reason: "" };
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
  for (var i = 0; i < recognized.length; i += 1) {
    var health = await readBackupHealth(recognized[i].file);
    if (health && health.healthy === true && health.verified === true && health.kind === "baseline" && health.kindConsistent !== false) {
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
  var needed = false;
  var blocked = false;
  if (suppressed) needed = false;
  else if (pending && !markerCovered) needed = true;
  else if (!change.known && !pending) blocked = true;
  else if (change.changed === true) needed = true;
  if (!reasons.length) reasons.push(change.reason || "没有未备份成果");
  return {
    needed: needed,
    blocked: blocked,
    pending: pending,
    markerValid: markerValid,
    markerIgnored: markerIgnored,
    markerCovered: markerCovered,
    suppressed: suppressed,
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
  var decision = fmt.backupDecisionFor(triggerSource);
  if (!decision || decision.kind !== "baseline" || decision.automatic !== true) {
    return { started: false, reason: "自动备份只允许产生 baseline 健康基线" };
  }
  try {
    var marker = runtime.state.pendingCatchupBackup;
    runtime.auto.runningMarkerSeq = fmt.isValidPendingAnswerMarker(marker) ? marker.seq : null;
    var jobId = startJob(runtime, "baseline", function (progress) {
      return runBackupWithRetention(runtime, decision, {
        onProgress: progress,
        requireHealthy: true,
        autoEpoch: epoch,
      });
    }, { decision: decision });
    return { started: true, jobId: jobId, reason: "" };
  } catch (error) {
    if (runtime.auto) runtime.auto.runningMarkerSeq = null;
    if (runtime.logger) runtime.logger.error("自动备份启动失败（" + triggerSource + "）：" + util.errText(error));
    return { started: false, reason: util.errText(error) };
  }
}

async function runCleanupAfterBackup(runtime, report, options) {
  var opts = options && typeof options === "object" ? options : {};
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
    var result = await cleanupBackups(runtime, { triggerKind: report.kind || opts.triggerKind || null });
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
  var report = await createBackup(runtime, decision, {
    onProgress: opts.onProgress,
    requireHealthy: opts.requireHealthy === true || decision.healthyRequired === true,
    limits: opts.limits,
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
  markPendingAnswerBackup(runtime, pendingEvent);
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
  if (typeof hostHeader !== "string") return false;
  var host = hostHeader;
  var colon = host.lastIndexOf(":");
  if (colon !== -1 && host.indexOf("]") === -1) host = host.slice(0, colon);
  if (host === "[::1]" || host === "::1") return true;
  return /^127\./.test(host);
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
  var meta = { ok: false, kind: null, backupAction: null, triggerSource: null, faultEvidence: null, error: "" };
  try {
    var manifestBytes = await readZipEntry(entry.file, fmt.MANIFEST_ENTRY);
    var parsed = JSON.parse(manifestBytes.toString("utf8"));
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      meta.ok = true;
      meta.kind = typeof parsed.kind === "string" ? parsed.kind : null;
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

async function readCachedBackupHealth(runtime, entry) {
  var cache = runtime.healthCache && typeof runtime.healthCache === "object" ? runtime.healthCache : (runtime.healthCache = {});
  var key = entry.file + ":" + entry.size + ":" + entry.mtime;
  if (cache[key]) return cache[key];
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
  cache[key] = health;
  return health;
}

async function buildBackupsSnapshot(runtime) {
  var ownEntries = await util.listBackupEntries(runtime.paths.backupDir);
  var entries = [];
  var seenFiles = {};
  var i;
  for (i = 0; i < ownEntries.length; i += 1) {
    var ownEntry = ownEntries[i];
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
    var manifestTriggerSource = meta.ok ? meta.triggerSource : null;
    var triggerSource = manifestTriggerSource || (origin && origin.triggerSource ? origin.triggerSource : null);
    list.push({
      name: entry.name,
      file: entry.file,
      storage: entry.storage || "own",
      kind: entry.kind,
      manifestKind: manifestKind,
      kindConsistent: kindConsistent,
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
    });
  }
  list.sort(function (a, b) {
    return a.createdAt < b.createdAt ? 1 : a.createdAt > b.createdAt ? -1 : 0;
  });
  var baseline = null;
  for (var b = 0; b < list.length; b += 1) {
    if (list[b].kind === "baseline" && list[b].kindConsistent !== false) {
      var entryForHealth = entries.filter(function (item) { return item.file === list[b].file; })[0];
      var health = entryForHealth ? await readCachedBackupHealth(runtime, entryForHealth) : null;
      if (health && health.healthy === true && health.verified === true && health.kind === "baseline") {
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
  return { list: list, baseline: baseline, lastManual: lastManual };
}

async function buildState(runtime) {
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
    job: jobSnapshot(runtime),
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

async function handle(runtime, req, res, subpath) {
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
      json(res, 200, await buildState(runtime));
      return true;
    }
    if (inner === "/api/settings") {
      if (req.method === "GET") {
        assertSettingsReadRequest(req);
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
      var snapshot = await buildBackupsSnapshot(runtime);
      json(res, 200, { ok: true, backups: snapshot.list, baseline: snapshot.baseline, lastManual: snapshot.lastManual, writeAllowed: !runtime.readOnly && !runtime.writeBlocked && !!(runtime.coexist && runtime.coexist.writeAllowed === true), coexistence: runtime.coexist || { state: "unknown", writeAllowed: false } });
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
    buildState: function () { return buildState(runtime); },
    handle: function (req, res, subpath) { return handle(runtime, req, res, subpath); },
    applyCoexistence: applyCoexistence,
    startSchedulers: startSchedulers,
  };
}
