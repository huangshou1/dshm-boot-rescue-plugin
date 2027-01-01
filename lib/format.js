// dshm-backup 纯规则模块（format）
//
// 本文件只放**不依赖 node 内置模块**的纯函数：备份格式常量、清单校验、
// 路径映射、workspace.json 改写、会话 header 校验等。文件/进程/压缩相关
// 逻辑在 util.js、backup.js、restore.js、zip.js 中。
//
// 设计目标：
//   1) 这些规则可以在没有 Node 的环境里被独立审查（也便于 Python 合成测试
//      以“参考实现”方式逐条对照）；
//   2) 备份包格式、恢复路径映射、Zip Slip 防御等安全关键判断集中在此，
//      界面/HTTP 层不得绕过。
//
// 风格：使用 var/function 的 ES5 兼容写法，避免依赖宿主/浏览器新特性；
// 模块本身仍是 ESM（export）。

export const BACKUP_FORMAT = "dshm-backup";
// r19.15：格式升级到 v2（周期全量 + 文件级增量链）。v1 全量备份仍可读取、预览与恢复；
// 旧恢复器（只接受 v1）会把 v2 增量包按格式不兼容拒绝，不会误当全量包解压。
export const BACKUP_FORMAT_VERSION = 2;
export const BACKUP_FORMAT_VERSION_LEGACY = 1;
export const BACKUP_FORMAT_VERSIONS = [BACKUP_FORMAT_VERSION_LEGACY, BACKUP_FORMAT_VERSION];
export const BACKUP_SUBTYPES = ["full", "incremental"];
export const BACKUP_KINDS = ["manual", "baseline", "emergency", "pre-restore"];

// ── r19.14 备份语义单一判定 ────────────────────────────────────────────────
// 备份后缀、manifest.kind、manifest.source.triggerSource、界面展示、清理范围与
// 健康基线判断必须全部来自这里定义的同一个内部判定，不允许各模块自行猜测或用
// 默认值/调用页面/上一个任务反推。
export const BACKUP_KIND_META = Object.freeze({
  baseline: Object.freeze({
    kind: "baseline",
    suffix: "baseline",
    label: "健康基线",
    healthyBaseline: true,
    automaticOnly: true,
    incrementalAllowed: true,
    description: "回答完整结束后或合法启动补备产生的健康基线；紧急备份不属于此类。",
  }),
  emergency: Object.freeze({
    kind: "emergency",
    suffix: "emergency",
    label: "紧急现场备份",
    healthyBaseline: false,
    automaticOnly: false,
    description: "紧急救援时主动创建的现场备份，用于保留故障现场，不等于健康基线。",
  }),
  manual: Object.freeze({
    kind: "manual",
    suffix: "manual",
    label: "手动备份",
    healthyBaseline: false,
    automaticOnly: false,
    description: "用户主动创建的手动备份；默认 A／B 清理范围不自动删除。",
  }),
  "pre-restore": Object.freeze({
    kind: "pre-restore",
    suffix: "pre-restore",
    label: "恢复前安全快照",
    healthyBaseline: false,
    automaticOnly: false,
    description: "恢复操作前创建的安全快照，用于恢复失败或误操作时回退；默认 A／B 清理范围不自动删除。",
  }),
});

// r19.15：顶层 kind 仍保持四类；baseline 用 subtype 区分“全量基线 / 增量基线”。
// 增量包永远属于 baseline 大类，不新增第五种顶层备份类型。
export const BACKUP_SUBTYPE_META = Object.freeze({
  full: Object.freeze({
    subtype: "full",
    label: "全量基线",
    description: "独立完整快照；不依赖任何父包，可单独恢复。manual/emergency/pre-restore 固定为全量。",
  }),
  incremental: Object.freeze({
    subtype: "incremental",
    label: "增量基线",
    description: "只保存相对父包的新增/变化文件与删除墓碑；恢复时必须先验证全量基线和所有后续增量。",
  }),
});

export function backupSubtypeLabel(subtype) {
  if (subtype === "incremental") return BACKUP_SUBTYPE_META.incremental.label;
  return BACKUP_SUBTYPE_META.full.label;
}

export const BACKUP_ACTIONS = Object.freeze({
  ANSWER_COMPLETE: "answer-complete",
  STARTUP_CATCHUP: "startup-catchup",
  USER_MANUAL: "user-manual",
  USER_EMERGENCY_NORMAL: "user-emergency-normal",
  USER_EMERGENCY_FAILURE_PAGE: "user-emergency-failure-page",
  RESTORE_PRE_SNAPSHOT: "restore-pre-snapshot",
});

export const BACKUP_DECISIONS = Object.freeze({
  "answer-complete": Object.freeze({
    action: "answer-complete",
    kind: "baseline",
    triggerSource: "answer-complete",
    automatic: true,
    healthyRequired: true,
  }),
  "startup-catchup": Object.freeze({
    action: "startup-catchup",
    kind: "baseline",
    triggerSource: "startup-catchup",
    automatic: true,
    healthyRequired: true,
  }),
  "user-manual": Object.freeze({
    action: "user-manual",
    kind: "manual",
    triggerSource: "user-manual",
    automatic: false,
    healthyRequired: false,
  }),
  "user-emergency-normal": Object.freeze({
    action: "user-emergency-normal",
    kind: "emergency",
    triggerSource: "user-emergency-normal",
    automatic: false,
    healthyRequired: false,
  }),
  "user-emergency-failure-page": Object.freeze({
    action: "user-emergency-failure-page",
    kind: "emergency",
    triggerSource: "user-emergency-failure-page",
    automatic: false,
    healthyRequired: false,
  }),
  "restore-pre-snapshot": Object.freeze({
    action: "restore-pre-snapshot",
    kind: "pre-restore",
    triggerSource: "restore-pre-snapshot",
    automatic: false,
    healthyRequired: false,
  }),
});

/** 取一个明确的备份判定副本；未知动作返回 null，绝不回退成 manual/baseline。 */
export function backupDecisionFor(action) {
  if (typeof action !== "string" || !Object.prototype.hasOwnProperty.call(BACKUP_DECISIONS, action)) return null;
  return Object.assign({}, BACKUP_DECISIONS[action]);
}

/** 校验判定结构；expectedAction/expectedKind 存在时必须精确匹配。 */
export function isValidBackupDecision(decision, expectedAction, expectedKind) {
  if (!isObject(decision)) return false;
  if (typeof decision.action !== "string" || typeof decision.kind !== "string" || typeof decision.triggerSource !== "string") return false;
  if (typeof decision.automatic !== "boolean" || typeof decision.healthyRequired !== "boolean") return false;
  if (BACKUP_KINDS.indexOf(decision.kind) === -1) return false;
  if (!Object.prototype.hasOwnProperty.call(BACKUP_DECISIONS, decision.action)) return false;
  var canonical = BACKUP_DECISIONS[decision.action];
  if (decision.kind !== canonical.kind || decision.triggerSource !== canonical.triggerSource) return false;
  if (decision.automatic !== canonical.automatic || decision.healthyRequired !== canonical.healthyRequired) return false;
  if (typeof expectedAction === "string" && decision.action !== expectedAction) return false;
  if (typeof expectedKind === "string" && decision.kind !== expectedKind) return false;
  return true;
}

/** 待补备标记必须能追溯到一次真实的 turn/end completed 回答完成事件。 */
export function isValidPendingAnswerMarker(marker) {
  if (!isObject(marker)) return false;
  if (marker.schemaVersion !== 1) return false;
  if (marker.eventType !== "turn/end" || marker.reasonKind !== "completed") return false;
  if (marker.source !== "session/event") return false;
  if (typeof marker.eventAt !== "string" || isNaN(Date.parse(marker.eventAt))) return false;
  if (!Number.isSafeInteger(marker.seq) || marker.seq < 1) return false;
  if (marker.sessionId !== undefined && marker.sessionId !== null) {
    if (typeof marker.sessionId !== "string" || marker.sessionId.length > 200 || hasControlChars(marker.sessionId)) return false;
  }
  if (marker.turn !== undefined && marker.turn !== null) {
    if (!Number.isSafeInteger(marker.turn) || marker.turn < 0) return false;
  }
  return true;
}
export const SESSION_FORMAT_VERSION = 4;
// v2 为既有直接目录注册表及无原件时的历史重建格式；v3 是 DSH 0.4 的环境注册表。
export const WORKSPACE_DOMAIN_VERSION = 2;
export const ENVIRONMENT_WORKSPACE_DOMAIN_VERSION = 3;
export function isSupportedWorkspaceDomainVersion(version) {
  return version === WORKSPACE_DOMAIN_VERSION || version === ENVIRONMENT_WORKSPACE_DOMAIN_VERSION;
}
export const SESSION_LOG_BASENAME = "session.v4.jsonl.zstd";
export const MANIFEST_ENTRY = "manifest.json";
export const WORKSPACE_REGISTRY_ENTRY = "data/workspace.json";
export const SESSION_ENTRY_PREFIX = "data/sessions/";
export const ATTACHMENT_ENTRY_PREFIX = "data/attachments/";
export const WORKSPACE_FILE_ENTRY_PREFIX = "data/workspace-files/";
export const PLUGIN_INVENTORY_ENTRY = "data/plugin-inventory.json";
export const PLUGIN_PAYLOAD_ENTRY_PREFIX = "data/plugins/";
export const PLUGIN_PAYLOAD_SOURCE = "profile_node_modules";
export const PLUGIN_KINDS = ["plugin", "dependency"];
export const TITLE_CACHE_DOMAIN_VERSION = 7;
export const TITLE_CACHE_ROW_VERSION = 1;
// 注意：不再导出“下载根前缀”。路径授权统一由 util 的 allowedDownloadRoot/isAllowedDownloadTarget
// 基于已确认的 DSHM_PUBLIC_DOWNLOAD 计算；空前缀不得参与任何 keep/写入判断。
export const RESTORE_FALLBACK_DIRNAME = "dshm-backup-restored";
export const MAX_BACKUP_BYTES = 0xFFFFFFFF - 1024; // < 4 GiB，避免 ZIP64
export const MAX_ZIP_ENTRIES = 60000;
export const MAX_BACKUP_FILES = 50000;
export const MAX_SESSION_ID_LENGTH = 200;
// manifest.json 必须能被 readZipEntry 一次性读回校验；该值与 zip.js 的
// ZIP_LIMIT.maxManifestBytes 必须相等（Python/Node 测试有断言防止漂移）。
// 超限的 manifest 在打包前就失败，不能等写后 90% 复验才以 ZIP_LIMIT 报“字节超限”。
export const MAX_MANIFEST_BYTES = 8 * 1024 * 1024;

// ── 基础判断 ───────────────────────────────────────────────────────────────

export function isObject(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function isNonEmptyString(value) {
  return typeof value === "string" && value.length > 0;
}

export function isHex64(value) {
  return typeof value === "string" && /^[0-9a-f]{64}$/.test(value);
}

export function isAbsolutePosixPath(value) {
  return typeof value === "string" && value.length > 0 && value.charAt(0) === "/" && value.indexOf("\u0000") === -1;
}

export function hasControlChars(value) {
  return typeof value !== "string" || /[\u0000-\u001f\u007f]/.test(value);
}

// ── DSH 会话目录编码（与 core 的 encodeSegment / projectKey 对齐）──────────
//
// 证据：core/node_modules/@deepseek-ai/dsh-session-persistence-jsonl/lib/index.js
//   encodeSegment(): 安全码元 [A-Za-z0-9._-] 原样保留，'.'/'..' 特判为 ~002E，
//                    其余码元写成 ~XXXX（4 位大写十六进制）。
//   projectKey():    '/', '\\', ':' 合并为一个 '-', 其余规则同上，前缀 '--'、
//                    去首部 '-'、截断 251 字符、后缀 '--'（有损、可读优先）。
// 备份包内用 encodeSegment 给会话 id 做单段目录名（避免任何路径逃逸）。
// 恢复时 projectKey(cwd) 必须与 core 的目录名规则一致，否则 core 找不到会话。

export function encodeSegment(raw) {
  if (typeof raw !== "string" || raw.length === 0) {
    throw new Error("encodeSegment: empty segment");
  }
  if (raw === ".") return "~002E";
  if (raw === "..") return "~002E~002E";
  var out = "";
  for (var i = 0; i < raw.length; i += 1) {
    var code = raw.charCodeAt(i);
    var ch = String.fromCharCode(code);
    if (ch !== "~" && /^[A-Za-z0-9._-]$/.test(ch)) out += ch;
    else out += "~" + code.toString(16).toUpperCase().padStart(4, "0");
  }
  return out;
}

export function projectKey(cwd) {
  if (typeof cwd !== "string" || cwd.length === 0) {
    throw new Error("projectKey: empty cwd");
  }
  var readable = "";
  var separatorRun = false;
  for (var i = 0; i < cwd.length; i += 1) {
    var code = cwd.charCodeAt(i);
    var ch = String.fromCharCode(code);
    if (ch === "/" || ch === "\\" || ch === ":") {
      if (!separatorRun) readable += "-";
      separatorRun = true;
    } else if (ch !== "~" && /^[A-Za-z0-9._-]$/.test(ch)) {
      readable += ch;
      separatorRun = false;
    } else {
      readable += "~" + code.toString(16).toUpperCase().padStart(4, "0");
      separatorRun = false;
    }
  }
  var clipped = (readable.replace(/^-+/, "") || "root").slice(0, 251);
  return "--" + clipped + "--";
}

/** encodeSegment 的逆运算（用于从会话目录名还原会话 id；非法输入返回 null）。 */
export function decodeSegment(encoded) {
  if (typeof encoded !== "string" || encoded.length === 0) return null;
  if (encoded === "~002E") return ".";
  var out = "";
  var i = 0;
  while (i < encoded.length) {
    var ch = encoded.charAt(i);
    if (ch === "~") {
      var hex = encoded.slice(i + 1, i + 5);
      if (!/^[0-9A-Fa-f]{4}$/.test(hex)) return null;
      out += String.fromCharCode(parseInt(hex, 16));
      i += 5;
    } else {
      if (!/^[A-Za-z0-9._-]$/.test(ch)) return null;
      out += ch;
      i += 1;
    }
  }
  return out;
}

/** 会话目录在 DSH_HOME/sessions 下的相对路径（不含 DSH_HOME/sessions 前缀）。 */
export function sessionDirRelPath(cwd, sessionId) {
  return projectKey(cwd) + "/" + encodeSegment(sessionId);
}

/** 备份包内某会话日志的条目名（compression 缺省为 zstd）。 */
export function sessionZipEntry(sessionId, compression) {
  var suffix = compression === "none" ? "session.v4.jsonl" : SESSION_LOG_BASENAME;
  return SESSION_ENTRY_PREFIX + encodeSegment(sessionId) + "/" + suffix;
}

/** 备份包内附件的条目名（rel 为 attachments 根下的相对路径，例如 v1/files/<sha>）。 */
export function attachmentZipEntry(rel) {
  return ATTACHMENT_ENTRY_PREFIX + rel;
}

/** 备份包内工作区文件的条目名（index 为工作区序号，rel 为工作区内相对路径）。 */
export function workspaceFileZipEntry(index, rel) {
  return WORKSPACE_FILE_ENTRY_PREFIX + "ws-" + pad4(index) + "/" + rel;
}

export function pad4(n) {
  var s = String(n);
  while (s.length < 4) s = "0" + s;
  return s;
}

// ── ZIP 条目名安全（Zip Slip / 符号链接 / 可移植性）────────────────────────

/**
 * 校验备份包内条目名是否安全可解压。
 * 拒绝：空名、绝对路径、盘符、反斜杠、NUL/控制字符、'.'/'..' 段、
 *       段末空格/点（Windows 语义歧义）、超长段（>255 字符）、超长路径（>1024）。
 * 允许：目录条目以 '/' 结尾（空段只允许出现在末尾）。
 */
export function isSafeZipEntryName(name) {
  if (typeof name !== "string") return false;
  if (name.length === 0 || name.length > 1024) return false;
  if (hasControlChars(name)) return false;
  if (name.indexOf("\\") !== -1) return false;
  if (name.charAt(0) === "/") return false;
  if (/^[A-Za-z]:/.test(name)) return false;

  var isDir = name.charAt(name.length - 1) === "/";
  var body = isDir ? name.slice(0, name.length - 1) : name;
  if (body.length === 0) return false;
  var segments = body.split("/");
  for (var i = 0; i < segments.length; i += 1) {
    var seg = segments[i];
    if (seg.length === 0) return false; // 中间空段 / 双斜杠
    if (seg === "." || seg === "..") return false;
    if (seg.length > 255) return false;
    if (/[. ]$/.test(seg)) return false;
  }
  if (body.length === 0) return false;
  return true;
}

// ── 用户插件 payload 规则（r19.9）───────────────────────────────────────────

/** npm 风格包名；拒绝路径穿越、绝对路径、反斜杠与控制字符。 */
export function isValidPluginPackageId(value) {
  if (typeof value !== "string" || value.length === 0 || value.length > 214) return false;
  if (hasControlChars(value) || value.indexOf("\\") !== -1) return false;
  var parts = value.split("/");
  if (parts.length > 2) return false;
  if (parts.length === 2) {
    if (parts[0].charAt(0) !== "@" || parts[0].length < 2 || parts[1].length === 0) return false;
    if (!/^@[A-Za-z0-9][A-Za-z0-9._-]*$/.test(parts[0])) return false;
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(parts[1])) return false;
  } else if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(parts[0])) {
    return false;
  }
  return parts.every(function (seg) { return seg !== "." && seg !== ".."; });
}

/** 插件安装 root 必须是 node_modules/<id> 的相对形式；零第三方依赖的核对口径。 */
export function pluginInstallRelPath(id) {
  if (!isValidPluginPackageId(id)) return null;
  return "node_modules/" + id;
}

/** 插件相对文件路径：不能越出插件根，不接受绝对路径/反斜杠/`.`/`..`。 */
export function isSafePluginRelativePath(value) {
  if (typeof value !== "string" || value.length === 0 || value.length > 1024) return false;
  if (hasControlChars(value) || value.indexOf("\\") !== -1) return false;
  if (value.charAt(0) === "/") return false;
  var segments = value.split("/");
  for (var i = 0; i < segments.length; i += 1) {
    var seg = segments[i];
    if (seg.length === 0 || seg === "." || seg === ".." || seg.length > 255) return false;
  }
  return true;
}

// ── 会话 header 校验/改写（v4）────────────────────────────────────────────
//
// 证据：core dsh-session-persistence-jsonl/lib/index.js:isHeaderLine()
// 必填：type="session"、version=4、id(string)、createdAt(int>=0)、
//        isSeeded(boolean)、delegationDepth(int>=0)
// 可选：cwd(绝对路径)、parentSession、origin("subagent")、agentPreset
// 备份端只读第一帧明文（header），不解析正文；恢复端路径重映射时只改 cwd。

export const SESSION_HEADER_REQUIRED_KEYS = ["type", "version", "id", "createdAt", "isSeeded", "delegationDepth"];
export const SESSION_HEADER_OPTIONAL_KEYS = ["cwd", "parentSession", "origin", "agentPreset"];
export const SESSION_HEADER_ALLOWED_KEYS = SESSION_HEADER_REQUIRED_KEYS.concat(SESSION_HEADER_OPTIONAL_KEYS);

export function parseSessionHeaderLine(text) {
  var errors = [];
  if (typeof text !== "string" || text.length === 0) {
    return { ok: false, errors: ["empty-header"], header: null };
  }
  var line = text;
  var nl = line.indexOf("\n");
  if (nl !== -1) line = line.slice(0, nl);
  var value;
  try {
    value = JSON.parse(line);
  } catch (e) {
    return { ok: false, errors: ["header-not-json"], header: null };
  }
  if (!isObject(value)) return { ok: false, errors: ["header-not-object"], header: null };
  for (var i = 0; i < SESSION_HEADER_REQUIRED_KEYS.length; i += 1) {
    if (!Object.prototype.hasOwnProperty.call(value, SESSION_HEADER_REQUIRED_KEYS[i])) errors.push("missing-" + SESSION_HEADER_REQUIRED_KEYS[i]);
  }
  for (var k in value) {
    if (Object.prototype.hasOwnProperty.call(value, k) && SESSION_HEADER_ALLOWED_KEYS.indexOf(k) === -1) errors.push("unknown-key-" + k);
  }
  if (value.type !== "session") errors.push("bad-type");
  if (value.version !== SESSION_FORMAT_VERSION) errors.push("bad-version");
  if (typeof value.id !== "string" || value.id.length === 0 || value.id.length > MAX_SESSION_ID_LENGTH) errors.push("bad-id");
  if (typeof value.createdAt !== "number" || !isFinite(value.createdAt) || value.createdAt < 0 || Math.floor(value.createdAt) !== value.createdAt) errors.push("bad-createdAt");
  if (typeof value.isSeeded !== "boolean") errors.push("bad-isSeeded");
  if (typeof value.delegationDepth !== "number" || value.delegationDepth < 0 || Math.floor(value.delegationDepth) !== value.delegationDepth) errors.push("bad-delegationDepth");
  if (value.cwd !== undefined && !isAbsolutePosixPath(value.cwd)) errors.push("bad-cwd");
  if (value.parentSession !== undefined && typeof value.parentSession !== "string") errors.push("bad-parentSession");
  if (value.origin !== undefined && value.origin !== "subagent") errors.push("bad-origin");
  if (value.agentPreset !== undefined && typeof value.agentPreset !== "string") errors.push("bad-agentPreset");
  if (errors.length > 0) return { ok: false, errors: errors, header: null };
  return { ok: true, errors: [], header: value };
}

/** 只改 header.cwd；返回新对象（不改原对象），保持已知字段。 */
export function rewriteSessionHeaderCwd(header, newCwd) {
  if (!isObject(header)) throw new Error("rewriteSessionHeaderCwd: header is not an object");
  if (!isAbsolutePosixPath(newCwd)) throw new Error("rewriteSessionHeaderCwd: cwd must be absolute");
  var out = {};
  for (var i = 0; i < SESSION_HEADER_ALLOWED_KEYS.length; i += 1) {
    var key = SESSION_HEADER_ALLOWED_KEYS[i];
    if (Object.prototype.hasOwnProperty.call(header, key)) out[key] = header[key];
  }
  out.cwd = newCwd;
  return out;
}

// ── 清单校验 ───────────────────────────────────────────────────────────────

function pushError(errors, code, detail) {
  errors.push(detail === undefined ? code : code + ":" + detail);
}

function checkSha(errors, field, value) {
  if (!isHex64(value)) pushError(errors, "bad-sha256", field);
}

export function validateManifest(manifest, options) {
  var errors = [];
  if (!isObject(manifest)) return { ok: false, errors: ["manifest-not-object"] };
  // 可选注入更小的限制（仅用于离线容量边界测试；生产默认使用硬上限）。
  var limitOptions = isObject(options) ? options : {};
  var maxPayloadBytes = Number.isSafeInteger(limitOptions.maxPayloadBytes) && limitOptions.maxPayloadBytes > 0
    ? Math.min(limitOptions.maxPayloadBytes, MAX_BACKUP_BYTES)
    : MAX_BACKUP_BYTES;
  var maxZipEntries = Number.isSafeInteger(limitOptions.maxEntries) && limitOptions.maxEntries > 0
    ? Math.min(limitOptions.maxEntries, MAX_ZIP_ENTRIES)
    : MAX_ZIP_ENTRIES;
  if (manifest.format !== BACKUP_FORMAT) pushError(errors, "bad-format");
  var formatVersion = manifest.formatVersion;
  if (BACKUP_FORMAT_VERSIONS.indexOf(formatVersion) === -1) pushError(errors, "bad-format-version");
  if (BACKUP_KINDS.indexOf(manifest.kind) === -1) pushError(errors, "bad-kind");
  // 历史清单缺少此字段，仍按包含工作区文件解释。
  var workspaceScope = manifest.workspaceScope;
  if (workspaceScope !== undefined && workspaceScope !== "included" && workspaceScope !== "excluded") pushError(errors, "bad-workspaceScope");
  // 格式版本区分：
  //   v1：历史全量备份，没有 subtype/incremental；
  //   v2：新增 subtype（full/incremental）；只有自动健康基线 baseline 允许 incremental。
  if (formatVersion === BACKUP_FORMAT_VERSION) {
    if (BACKUP_SUBTYPES.indexOf(manifest.subtype) === -1) pushError(errors, "bad-subtype");
    if (manifest.kind !== "baseline" && manifest.subtype !== "full") pushError(errors, "subtype-kind-mismatch");
  } else if (manifest.subtype !== undefined && manifest.subtype !== null && manifest.subtype !== "full") {
    pushError(errors, "bad-subtype");
  }
  if (manifest.backupAction !== undefined && manifest.backupAction !== null) {
    if (typeof manifest.backupAction !== "string" || !Object.prototype.hasOwnProperty.call(BACKUP_DECISIONS, manifest.backupAction)) {
      pushError(errors, "bad-backupAction");
    } else if (BACKUP_DECISIONS[manifest.backupAction].kind !== manifest.kind) {
      pushError(errors, "backupAction-kind-mismatch");
    }
  }
  if (typeof manifest.createdAt !== "string" || isNaN(Date.parse(manifest.createdAt))) pushError(errors, "bad-createdAt");

  var source = manifest.source;
  if (!isObject(source)) {
    pushError(errors, "missing-source");
  } else {
    if (!isNonEmptyString(source.coreVersion)) pushError(errors, "bad-source-coreVersion");
    if (source.sessionFormatVersion !== SESSION_FORMAT_VERSION) pushError(errors, "bad-source-sessionFormatVersion");
    if (!isSupportedWorkspaceDomainVersion(source.workspaceDomainVersion)) pushError(errors, "bad-source-workspaceDomainVersion");
    // 非关键来源元数据允许缺失或 null（coreDir 未确认时 platform/nodeVersion 可能取不到），
    // 不能因为展示性字段缺失让整份备份在内部清单校验阶段失败。
    if (source.nodeVersion !== undefined && source.nodeVersion !== null && typeof source.nodeVersion !== "string") pushError(errors, "bad-source-nodeVersion");
    if (source.platform !== undefined && source.platform !== null && typeof source.platform !== "string") pushError(errors, "bad-source-platform");
    if (source.coreBuiltAt !== undefined && source.coreBuiltAt !== null && typeof source.coreBuiltAt !== "string") pushError(errors, "bad-source-coreBuiltAt");
    if (source.coreDirSource !== undefined && source.coreDirSource !== null && typeof source.coreDirSource !== "string") pushError(errors, "bad-source-coreDirSource");
    if (source.appVersion !== undefined && source.appVersion !== null && typeof source.appVersion !== "string") pushError(errors, "bad-source-appVersion");
    if (source.triggerSource !== undefined && source.triggerSource !== null) {
      if (typeof source.triggerSource !== "string" || source.triggerSource.length === 0 || source.triggerSource.length > 80) {
        pushError(errors, "bad-source-triggerSource");
      } else if (manifest.backupAction && BACKUP_DECISIONS[manifest.backupAction] && source.triggerSource !== BACKUP_DECISIONS[manifest.backupAction].triggerSource) {
        pushError(errors, "triggerSource-action-mismatch");
      }
    }
  }

  var contents = manifest.contents;
  if (!isObject(contents)) return { ok: false, errors: errors.concat(["missing-contents"]) };
  var totalBytes = 0;
  var totalFiles = 0;
  var seenEntries = {};
  var seenSessionIds = {};
  var seenWorkspacePaths = {};

  // 会话
  if (!Array.isArray(contents.sessions)) {
    pushError(errors, "bad-sessions");
  } else {
    if (contents.sessions.length > MAX_BACKUP_FILES) pushError(errors, "too-many-sessions");
    for (var i = 0; i < contents.sessions.length; i += 1) {
      var s = contents.sessions[i];
      if (!isObject(s)) { pushError(errors, "bad-session", i); continue; }
      if (!isNonEmptyString(s.id) || s.id.length > MAX_SESSION_ID_LENGTH || hasControlChars(s.id) || s.id.indexOf("/") !== -1 || s.id.indexOf("\\") !== -1) pushError(errors, "bad-session-id", i);
      else if (seenSessionIds[s.id]) pushError(errors, "duplicate-session-id", s.id);
      else seenSessionIds[s.id] = true;
      var sessionComplete = s.complete === true;
      if (sessionComplete) {
        // 可恢复会话：严格要求 cwd/createdAt
        if (!isAbsolutePosixPath(s.cwd)) pushError(errors, "bad-session-cwd", i);
        if (typeof s.createdAt !== "number") pushError(errors, "bad-session-createdAt", i);
      } else {
        // 不完整会话：保留原始字节 + incompleteReason，允许 cwd/createdAt 缺失；
        // 它们仍进入 ZIP 与 SHA-256 校验，但恢复时跳过。
        if (s.cwd !== undefined && s.cwd !== null && !isAbsolutePosixPath(s.cwd)) pushError(errors, "bad-session-cwd", i);
        if (s.createdAt !== undefined && s.createdAt !== null && typeof s.createdAt !== "number") pushError(errors, "bad-session-createdAt", i);
        if (s.incompleteReason !== undefined && typeof s.incompleteReason !== "string") pushError(errors, "bad-session-incompleteReason", i);
      }
      if (!isSafeZipEntryName(s.file)) pushError(errors, "unsafe-session-file", i);
      else if (typeof s.file !== "string" || s.file.indexOf(SESSION_ENTRY_PREFIX) !== 0) pushError(errors, "bad-session-file-prefix", i);
      if (typeof s.size !== "number" || s.size < 0 || Math.floor(s.size) !== s.size) pushError(errors, "bad-session-size", i);
      else totalBytes += s.size;
      checkSha(errors, "session.sha256", s.sha256);
      if (typeof s.complete !== "boolean") pushError(errors, "bad-session-complete", i);
      // events/frames/stable/torn 是备份时的可选观测值；复验若使用必须结构合法，
      // 不能让对象/字符串混入后被当成数字比较。
      if (s.events !== undefined && (!Number.isInteger(s.events) || s.events < 0)) pushError(errors, "bad-session-events", i);
      if (s.frames !== undefined && (!Number.isInteger(s.frames) || s.frames < 0)) pushError(errors, "bad-session-frames", i);
      if (s.stable !== undefined && typeof s.stable !== "boolean") pushError(errors, "bad-session-stable", i);
      if (s.torn !== undefined && typeof s.torn !== "boolean") pushError(errors, "bad-session-torn", i);
      if (s.file) {
        if (seenEntries[s.file]) pushError(errors, "duplicate-zip-entry", s.file);
        else seenEntries[s.file] = true;
      }
      totalFiles += 1;
    }
  }

  // 工作区记录
  if (!Array.isArray(contents.workspaces)) {
    pushError(errors, "bad-workspaces");
  } else {
    for (var w = 0; w < contents.workspaces.length; w += 1) {
      var ws = contents.workspaces[w];
      if (!isObject(ws)) { pushError(errors, "bad-workspace", w); continue; }
      if (!isAbsolutePosixPath(ws.path)) pushError(errors, "bad-workspace-path", w);
      else if (seenWorkspacePaths[ws.path]) pushError(errors, "duplicate-workspace-path", ws.path);
      else seenWorkspacePaths[ws.path] = true;
      if (typeof ws.title !== "string") pushError(errors, "bad-workspace-title", w);
      if (!Array.isArray(ws.sessionIds)) pushError(errors, "bad-workspace-sessionIds", w);
      else {
        for (var z = 0; z < ws.sessionIds.length; z += 1) {
          if (typeof ws.sessionIds[z] !== "string") pushError(errors, "bad-workspace-sessionId", w);
        }
      }
      if (ws.createdAt !== undefined && typeof ws.createdAt !== "string") pushError(errors, "bad-workspace-createdAt", w);
      if (ws.updatedAt !== undefined && typeof ws.updatedAt !== "string") pushError(errors, "bad-workspace-updatedAt", w);
    }
  }

  // 工作区注册表（可选，但建议始终有）
  if (contents.workspaceRegistry !== null && contents.workspaceRegistry !== undefined) {
    if (!isObject(contents.workspaceRegistry)) pushError(errors, "bad-workspaceRegistry");
    else {
      if (contents.workspaceRegistry.entry !== WORKSPACE_REGISTRY_ENTRY) pushError(errors, "bad-workspaceRegistry-entry");
      checkSha(errors, "workspaceRegistry.sha256", contents.workspaceRegistry.sha256);
      if (contents.workspaceRegistry.entry) {
        if (seenEntries[contents.workspaceRegistry.entry]) pushError(errors, "duplicate-zip-entry", contents.workspaceRegistry.entry);
        else seenEntries[contents.workspaceRegistry.entry] = true;
      }
    }
  }

  // 工作区产出文件
  if (!Array.isArray(contents.workspaceFiles)) {
    pushError(errors, "bad-workspaceFiles");
  } else {
    if (workspaceScope === "excluded" && contents.workspaceFiles.length > 0) pushError(errors, "excluded-workspaceFiles-present");
    for (var f = 0; f < contents.workspaceFiles.length; f += 1) {
      var group = contents.workspaceFiles[f];
      if (!isObject(group)) { pushError(errors, "bad-workspaceFile-group", f); continue; }
      if (!isAbsolutePosixPath(group.workspacePath)) pushError(errors, "bad-workspaceFile-path", f);
      if (!isNonEmptyString(group.entryPrefix) || !isSafeZipEntryName(group.entryPrefix + "x")) pushError(errors, "bad-workspaceFile-prefix", f);
      if (!Array.isArray(group.files)) { pushError(errors, "bad-workspaceFile-files", f); continue; }
      for (var g = 0; g < group.files.length; g += 1) {
        var file = group.files[g];
        if (!isObject(file)) { pushError(errors, "bad-workspaceFile", f); continue; }
        if (!isNonEmptyString(file.rel) || !isSafeZipEntryName(file.rel)) pushError(errors, "bad-workspaceFile-rel", f);
        if (typeof file.size !== "number" || file.size < 0 || Math.floor(file.size) !== file.size) pushError(errors, "bad-workspaceFile-size", f);
        else totalBytes += file.size;
        checkSha(errors, "workspaceFile.sha256", file.sha256);
        if (!isNonEmptyString(file.entry) || !isSafeZipEntryName(file.entry)) {
          pushError(errors, "bad-workspaceFile-entry", f);
        } else if (typeof group.entryPrefix !== "string" || file.entry.indexOf(group.entryPrefix) !== 0) {
          pushError(errors, "bad-workspaceFile-entry-prefix", f);
        }
        if (file.entry) {
          if (seenEntries[file.entry]) pushError(errors, "duplicate-zip-entry", file.entry);
          else seenEntries[file.entry] = true;
        }
        totalFiles += 1;
      }
    }
  }

  // 附件
  if (!Array.isArray(contents.attachments)) {
    pushError(errors, "bad-attachments");
  } else {
    for (var a = 0; a < contents.attachments.length; a += 1) {
      var att = contents.attachments[a];
      if (!isObject(att)) { pushError(errors, "bad-attachment", a); continue; }
      if (!isNonEmptyString(att.entry) || !isSafeZipEntryName(att.entry)) pushError(errors, "bad-attachment-entry", a);
      else if (att.entry.indexOf(ATTACHMENT_ENTRY_PREFIX) !== 0) pushError(errors, "bad-attachment-entry-prefix", a);
      if (typeof att.size !== "number" || att.size < 0 || Math.floor(att.size) !== att.size) pushError(errors, "bad-attachment-size", a);
      else totalBytes += att.size;
      checkSha(errors, "attachment.sha256", att.sha256);
      if (att.entry) {
        if (seenEntries[att.entry]) pushError(errors, "duplicate-zip-entry", att.entry);
        else seenEntries[att.entry] = true;
      }
      totalFiles += 1;
    }
  }

  // 插件清单：严格只允许 name + version（用户要求只导出名单和版本）
  if (!isObject(contents.plugins)) {
    pushError(errors, "bad-plugins");
  } else {
    var pluginLists = [
      { key: "user", label: "bad-plugins-user" },
      { key: "core", label: "bad-plugins-core" },
    ];
    for (var pi = 0; pi < pluginLists.length; pi += 1) {
      var listKey = pluginLists[pi].key;
      var list = contents.plugins[listKey];
      if (!Array.isArray(list)) {
        pushError(errors, pluginLists[pi].label);
        continue;
      }
      for (var p = 0; p < list.length; p += 1) {
        var pl = list[p];
        if (!isObject(pl)) { pushError(errors, "bad-plugin", listKey + ":" + p); continue; }
        var keys = Object.keys(pl);
        var extra = [];
        for (var pk = 0; pk < keys.length; pk += 1) {
          if (keys[pk] !== "name" && keys[pk] !== "version") extra.push(keys[pk]);
        }
        if (extra.length > 0) pushError(errors, "plugin-extra-fields", listKey + ":" + p + ":" + extra.join(","));
        if (!isNonEmptyString(pl.name)) pushError(errors, "bad-plugin-name", listKey + ":" + p);
        if (typeof pl.version !== "string" || pl.version.length === 0) pushError(errors, "bad-plugin-version", listKey + ":" + p);
      }
    }
  }

  // 用户插件 payload（r19.9 新格式；旧备份可以没有此字段）。插件清单仍只含 name+version，
  // 实际安装文件、安装相对路径、依赖与 SHA-256 统一放在 contents.pluginPayloads。
  if (contents.pluginPayloads !== undefined) {
    if (!Array.isArray(contents.pluginPayloads)) {
      pushError(errors, "bad-pluginPayloads");
    } else {
      var seenPluginIds = {};
      var seenPluginDirs = {};
      for (var pp = 0; pp < contents.pluginPayloads.length; pp += 1) {
        var payload = contents.pluginPayloads[pp];
        if (!isObject(payload)) { pushError(errors, "bad-pluginPayload", pp); continue; }
        if (!isValidPluginPackageId(payload.id)) pushError(errors, "bad-pluginPayload-id", pp);
        else if (seenPluginIds[payload.id]) pushError(errors, "duplicate-pluginPayload-id", payload.id);
        else seenPluginIds[payload.id] = true;
        if (payload.kind !== "plugin" && payload.kind !== "dependency") pushError(errors, "bad-pluginPayload-kind", pp);
        if (payload.source !== PLUGIN_PAYLOAD_SOURCE) pushError(errors, "bad-pluginPayload-source", pp);
        if (!isNonEmptyString(payload.name)) pushError(errors, "bad-pluginPayload-name", pp);
        if (typeof payload.version !== "string" || payload.version.length === 0) pushError(errors, "bad-pluginPayload-version", pp);
        var expectedRel = isValidPluginPackageId(payload.id) ? pluginInstallRelPath(payload.id) : null;
        if (payload.installRelPath !== expectedRel) pushError(errors, "bad-pluginPayload-installRelPath", pp);
        if (typeof payload.installRelPath === "string") {
          if (seenPluginDirs[payload.installRelPath]) pushError(errors, "duplicate-pluginPayload-path", payload.installRelPath);
          else seenPluginDirs[payload.installRelPath] = true;
        }
        if (typeof payload.available !== "boolean") pushError(errors, "bad-pluginPayload-available", pp);
        if (payload.bundle !== undefined && typeof payload.bundle !== "boolean") pushError(errors, "bad-pluginPayload-bundle", pp);
        if (payload.patch !== undefined && typeof payload.patch !== "string") pushError(errors, "bad-pluginPayload-patch", pp);
        if (payload.issue !== undefined && typeof payload.issue !== "string") pushError(errors, "bad-pluginPayload-issue", pp);
        if (!Array.isArray(payload.dependencyIds) || payload.dependencyIds.some(function (item) { return !isValidPluginPackageId(item); })) {
          pushError(errors, "bad-pluginPayload-dependencyIds", pp);
        }
        if (!Array.isArray(payload.requiredBy) || payload.requiredBy.some(function (item) { return !isValidPluginPackageId(item); })) {
          pushError(errors, "bad-pluginPayload-requiredBy", pp);
        }
        if (!Array.isArray(payload.missingDependencies) || payload.missingDependencies.some(function (item) { return typeof item !== "string" || item.length === 0; })) {
          pushError(errors, "bad-pluginPayload-missingDependencies", pp);
        }
        if (!isNonEmptyString(payload.entryPrefix) || payload.entryPrefix.charAt(payload.entryPrefix.length - 1) !== "/" || !isSafeZipEntryName(payload.entryPrefix + "x")) {
          pushError(errors, "bad-pluginPayload-entryPrefix", pp);
        } else if (payload.entryPrefix.indexOf(PLUGIN_PAYLOAD_ENTRY_PREFIX) !== 0) {
          pushError(errors, "bad-pluginPayload-entryPrefix-root", pp);
        }
        if (!Array.isArray(payload.files)) { pushError(errors, "bad-pluginPayload-files", pp); continue; }
        if (payload.available === true && payload.files.length === 0) pushError(errors, "empty-pluginPayload-files", pp);
        if (payload.available === false && payload.files.length !== 0) pushError(errors, "unavailable-pluginPayload-with-files", pp);
        if (payload.available === false && !isNonEmptyString(payload.issue)) pushError(errors, "unavailable-pluginPayload-missing-issue", pp);
        var hasPackageJson = false;
        for (var pf = 0; pf < payload.files.length; pf += 1) {
          var fileDecl = payload.files[pf];
          if (!isObject(fileDecl)) { pushError(errors, "bad-pluginPayload-file", pp); continue; }
          if (!isSafePluginRelativePath(fileDecl.path) || !isSafeZipEntryName(fileDecl.entry)) {
            pushError(errors, "bad-pluginPayload-file-path", pp);
          } else if (typeof payload.entryPrefix !== "string" || fileDecl.entry.indexOf(payload.entryPrefix) !== 0) {
            pushError(errors, "bad-pluginPayload-file-prefix", pp);
          }
          if (fileDecl.path === "package.json") hasPackageJson = true;
          if (typeof fileDecl.size !== "number" || fileDecl.size < 0 || Math.floor(fileDecl.size) !== fileDecl.size) {
            pushError(errors, "bad-pluginPayload-file-size", pp);
          } else totalBytes += fileDecl.size;
          checkSha(errors, "pluginPayload.file.sha256", fileDecl.sha256);
          if (fileDecl.entry) {
            if (seenEntries[fileDecl.entry]) pushError(errors, "duplicate-zip-entry", fileDecl.entry);
            else seenEntries[fileDecl.entry] = true;
          }
          totalFiles += 1;
        }
        if (payload.available === true && !hasPackageJson) pushError(errors, "pluginPayload-missing-package-json", pp);
      }
    }
  }

  if (totalBytes > maxPayloadBytes) pushError(errors, "backup-too-large");
  // ZIP 实际条目还包括 manifest、plugin-inventory 和可选 registry。
  var zipEntryOverhead = 2 + (contents.workspaceRegistry ? 1 : 0);
  if (totalFiles + zipEntryOverhead > maxZipEntries) pushError(errors, "too-many-files");
  if (manifest.stats !== undefined) {
    if (!isObject(manifest.stats)) pushError(errors, "bad-stats");
    else if (workspaceScope === "excluded" && manifest.stats.workspaceFiles !== undefined && manifest.stats.workspaceFiles !== 0) pushError(errors, "excluded-workspaceFiles-count");
  }
  if (manifest.health !== undefined) {
    if (!isObject(manifest.health)) {
      pushError(errors, "bad-health");
    } else {
      if (typeof manifest.health.healthy !== "boolean") pushError(errors, "bad-health-healthy");
      if (!Array.isArray(manifest.health.issues)) pushError(errors, "bad-health-issues");
      if (manifest.health.incompleteSessions !== undefined && !Array.isArray(manifest.health.incompleteSessions)) {
        pushError(errors, "bad-health-incompleteSessions");
      }
      if (manifest.health.requireHealthy !== undefined && typeof manifest.health.requireHealthy !== "boolean") {
        pushError(errors, "bad-health-requireHealthy");
      }
    }
  }
  // ── r19.15 增量链元数据校验 ──────────────────────────────────────────────
  var incremental = manifest.incremental;
  if (formatVersion === BACKUP_FORMAT_VERSION_LEGACY) {
    if (incremental !== undefined && incremental !== null) pushError(errors, "legacy-unexpected-incremental");
  } else if (manifest.kind === "baseline") {
    if (!isObject(incremental)) {
      pushError(errors, "missing-incremental-meta");
    } else {
      var inc = incremental;
      if (inc.formatVersion !== BACKUP_FORMAT_VERSION) pushError(errors, "bad-incremental-format-version");
      if (typeof inc.chainId !== "string" || !/^[0-9a-f]{16,64}$/.test(inc.chainId)) pushError(errors, "bad-incremental-chainId");
      if (typeof inc.isFullBaseline !== "boolean") pushError(errors, "bad-incremental-isFullBaseline");
      if (!Number.isSafeInteger(inc.index) || inc.index < 0 || inc.index > 1000000) pushError(errors, "bad-incremental-index");
      var incIsIncremental = inc.isFullBaseline === false;
      if (inc.isFullBaseline === true && manifest.subtype !== "full") pushError(errors, "baseline-full-subtype-mismatch");
      if (incIsIncremental && manifest.subtype !== "incremental") pushError(errors, "baseline-incremental-subtype-mismatch");
      if (inc.isFullBaseline === true && inc.index !== 0) pushError(errors, "baseline-full-index-mismatch");
      if (incIsIncremental && (!Number.isSafeInteger(inc.index) || inc.index < 1)) pushError(errors, "baseline-incremental-index-mismatch");
      var allowedIncKeys = incIsIncremental
        ? ["baselineFile", "baselineSha256", "chainId", "formatVersion", "index", "isFullBaseline", "localEntries", "logicalFiles", "parentFile", "parentSha256", "storage", "tombstones"]
        : ["chainId", "formatVersion", "index", "isFullBaseline", "storage"];
      var incKeys = Object.keys(inc);
      for (var ik = 0; ik < incKeys.length; ik += 1) {
        if (allowedIncKeys.indexOf(incKeys[ik]) === -1) pushError(errors, "incremental-unexpected-field", incKeys[ik]);
      }
      if (incIsIncremental) {
        var baselineNameInfo = typeof inc.baselineFile === "string" ? parseBackupFileName(inc.baselineFile) : null;
        if (!baselineNameInfo || baselineNameInfo.kind !== "baseline" || baselineNameInfo.subtype !== "full") pushError(errors, "bad-incremental-baselineFile");
        var parentNameInfo = typeof inc.parentFile === "string" ? parseBackupFileName(inc.parentFile) : null;
        if (!parentNameInfo || parentNameInfo.kind !== "baseline") pushError(errors, "bad-incremental-parentFile");
        checkSha(errors, "incremental.baselineSha256", inc.baselineSha256);
        checkSha(errors, "incremental.parentSha256", inc.parentSha256);
        if (inc.index === 1) {
          if (inc.parentFile !== inc.baselineFile || inc.parentSha256 !== inc.baselineSha256) pushError(errors, "incremental-first-parent-mismatch");
        } else if (Number.isSafeInteger(inc.index) && inc.index > 1 && inc.parentFile === inc.baselineFile) {
          pushError(errors, "incremental-parent-equals-baseline");
        }
        // localEntries / tombstones / logicalFiles 与 contents 的交叉校验在下方（contents 校验完成后）。
      }
    }
  } else if (incremental !== undefined && incremental !== null) {
    pushError(errors, "non-baseline-unexpected-incremental");
  }
  if (manifest.faultEvidence !== undefined) {
    var faultErrors = validateFaultEvidence(manifest.faultEvidence);
    for (var fe = 0; fe < faultErrors.length; fe += 1) pushError(errors, faultErrors[fe]);
  }
  // 增量元数据与完整逻辑清单/contents 的交叉校验（v2 incremental only）。
  if (formatVersion === BACKUP_FORMAT_VERSION && manifest.kind === "baseline" && isObject(incremental) && incremental.isFullBaseline === false) {
    var derivedLogical = deriveLogicalEntries(manifest);
    var derivedByEntry = {};
    for (var dl = 0; dl < derivedLogical.length; dl += 1) derivedByEntry[derivedLogical[dl].entry] = derivedLogical[dl];
    var logicalList = Array.isArray(incremental.logicalFiles) ? incremental.logicalFiles : null;
    if (!logicalList) {
      pushError(errors, "bad-incremental-logicalFiles");
    } else {
      var seenLogical = {};
      if (logicalList.length !== derivedLogical.length) pushError(errors, "incremental-logicalFiles-count-mismatch", String(logicalList.length) + "!=" + String(derivedLogical.length));
      for (var lf = 0; lf < logicalList.length; lf += 1) {
        var lfItem = logicalList[lf];
        if (!isObject(lfItem) || typeof lfItem.entry !== "string" || !isSafeZipEntryName(lfItem.entry)) {
          pushError(errors, "bad-incremental-logicalFile", lf);
          continue;
        }
        if (seenLogical[lfItem.entry]) pushError(errors, "duplicate-incremental-logicalFile", lfItem.entry);
        seenLogical[lfItem.entry] = true;
        var expectedLogical = derivedByEntry[lfItem.entry];
        if (!expectedLogical) {
          pushError(errors, "incremental-logicalFile-not-in-contents", lfItem.entry);
          continue;
        }
        if (lfItem.size !== expectedLogical.size || lfItem.sha256 !== expectedLogical.sha256) {
          pushError(errors, "incremental-logicalFile-mismatch", lfItem.entry);
        }
        if (lf > 0 && typeof logicalList[lf - 1].entry === "string" && logicalList[lf - 1].entry > lfItem.entry) {
          pushError(errors, "incremental-logicalFiles-unsorted", lfItem.entry);
        }
      }
      // 反向：contents 中每个逻辑文件都必须出现在 logicalFiles 里。
      for (var dk = 0; dk < derivedLogical.length; dk += 1) {
        if (!seenLogical[derivedLogical[dk].entry]) pushError(errors, "incremental-logicalFile-missing", derivedLogical[dk].entry);
      }
    }
    var localEntries = Array.isArray(incremental.localEntries) ? incremental.localEntries : null;
    if (!localEntries) {
      pushError(errors, "bad-incremental-localEntries");
    } else {
      var localAllowed = {};
      for (var la = 0; la < derivedLogical.length; la += 1) localAllowed[derivedLogical[la].entry] = true;
      if (contents.workspaceRegistry && contents.workspaceRegistry.entry) localAllowed[contents.workspaceRegistry.entry] = true;
      localAllowed[PLUGIN_INVENTORY_ENTRY] = true;
      var seenLocal = {};
      for (var le = 0; le < localEntries.length; le += 1) {
        var localName = localEntries[le];
        if (typeof localName !== "string" || !isSafeZipEntryName(localName)) {
          pushError(errors, "bad-incremental-localEntry", le);
          continue;
        }
        if (seenLocal[localName]) pushError(errors, "duplicate-incremental-localEntry", localName);
        seenLocal[localName] = true;
        if (!localAllowed[localName]) pushError(errors, "incremental-localEntry-not-allowed", localName);
        if (localName === MANIFEST_ENTRY) pushError(errors, "incremental-localEntry-manifest", localName);
      }
    }
    var tombstones = Array.isArray(incremental.tombstones) ? incremental.tombstones : null;
    if (!tombstones) {
      pushError(errors, "bad-incremental-tombstones");
    } else {
      var seenTomb = {};
      for (var tb = 0; tb < tombstones.length; tb += 1) {
        var tomb = tombstones[tb];
        if (!isObject(tomb) || typeof tomb.entry !== "string" || !isSafeZipEntryName(tomb.entry)) {
          pushError(errors, "bad-incremental-tombstone", tb);
          continue;
        }
        if (seenTomb[tomb.entry]) pushError(errors, "duplicate-incremental-tombstone", tomb.entry);
        seenTomb[tomb.entry] = true;
        if (workspaceScope === "excluded" && tomb.entry.indexOf(WORKSPACE_FILE_ENTRY_PREFIX) === 0) pushError(errors, "excluded-workspaceFile-tombstone", tomb.entry);
        checkSha(errors, "incremental.tombstone.sha256", tomb.sha256);
        if (derivedByEntry[tomb.entry]) pushError(errors, "incremental-tombstone-still-present", tomb.entry);
        if (seenLogical[tomb.entry]) pushError(errors, "incremental-tombstone-in-logicalFiles", tomb.entry);
      }
    }
  }
  if (isObject(incremental) && incremental.storage !== undefined) {
    var storage = incremental.storage;
    if (!isObject(storage)) {
      pushError(errors, "bad-incremental-storage");
    } else {
      var storageKeys = ["inheritedFiles", "localBytes", "localFiles", "tombstonedFiles"];
      for (var sk = 0; sk < storageKeys.length; sk += 1) {
        var sv = storage[storageKeys[sk]];
        if (!Number.isSafeInteger(sv) || sv < 0) pushError(errors, "bad-incremental-storage-" + storageKeys[sk]);
      }
    }
  }
  return { ok: errors.length === 0, errors: errors };
}

// ── r19.14 启动图诊断与故障证据（纯规则，可在无 Node 环境审查）──────────────
//
// 客户端启动图由宿主在 index.html 中通过 globalThis[<name>] = <json> 注入。
// 这里只解析“带 entries/batches 的对象”这一结构，不依赖任何特定全局名。
// 若某个条目的 URL 指向了另一个插件包的客户端 bundle，或原始启动图中的插件行
// 在下发的启动图中消失，就构成可复核的启动图结构异常证据；不依赖插件 id 白名单。

function shortDiagnosticText(value, limit) {
  var text = typeof value === "string" ? value.replace(/[\u0000-\u001f\u007f]/g, " ").replace(/\s+/g, " ").trim() : "";
  var max = Number.isSafeInteger(limit) && limit > 0 ? limit : 240;
  return text.length > max ? text.slice(0, max) + "…" : text;
}

function isCoreClientPackage(id) {
  return typeof id === "string" && id.indexOf("@deepseek-ai/") === 0;
}

/**
 * 从实际下发的 index.html 中解析启动图全局对象（结构为 { entries: [...], batches: [...] }）。
 * 不读取任何全局变量、不执行脚本；解析失败一律返回 ok:false，由调用方保留诊断而不伪造证据。
 */
export function parseServedBootGraph(html) {
  if (typeof html !== "string" || html.length === 0) return { ok: false, reason: "index-html-unavailable", matchCount: 0 };
  if (html.length > 32 * 1024 * 1024) return { ok: false, reason: "index-html-too-large", matchCount: 0 };
  var pattern = /<script>globalThis\[((?:"(?:[^"\\]|\\.)*")|(?:'(?:[^'\\]|\\.)*'))\]\s*=\s*([\s\S]*?)<\/script>/g;
  var best = null;
  var matchCount = 0;
  var failed = 0;
  var match;
  while ((match = pattern.exec(html)) !== null) {
    if (matchCount >= 128) break;
    var raw = match[2];
    if (typeof raw !== "string" || raw.length > 24 * 1024 * 1024) {
      failed += 1;
      continue;
    }
    var trimmed = raw.trim();
    if (!trimmed || trimmed.charAt(0) !== "{") continue;
    matchCount += 1;
    var parsed = null;
    try {
      parsed = JSON.parse(trimmed);
    } catch (_) {
      failed += 1;
      continue;
    }
    if (!isObject(parsed)) continue;
    // r19.19：entries 是必需结构；batches 缺失/非法由 analyzeBootGraph 作为结构异常报告，
    // 不能因为 batches 字段异常就把整份启动图当成“未找到”而静默忽略。
    if (!Array.isArray(parsed.entries)) continue;
    if (!best || parsed.entries.length > best.entries.length) best = parsed;
  }
  if (!best) return { ok: false, reason: "boot-graph-not-found", matchCount: matchCount, failedJsonValues: failed };
  return { ok: true, graph: best, matchCount: matchCount, failedJsonValues: failed };
}

/**
 * 从启动图行 URL 中解析引用的客户端包名。支持：
 *   plugins/??<pkg>/client.js,<pkg2>/client.js&rev=...
 *   plugins/<pkg>/client.js?rev=...
 * 作用域包名（@scope/name）按两段解析。无法解析时返回 []（不据此判风险）。
 */
export function bootGraphUrlInfo(url) {
  var packages = [];
  var unparsed = [];
  var info = { ok: false, combo: false, packages: packages, unparsed: unparsed };
  function add(name) {
    if (typeof name === "string" && name.length > 0 && packages.indexOf(name) === -1) packages.push(name);
  }
  if (typeof url !== "string" || url.length === 0) return info;
  var value = url.trim();
  if (!value) return info;
  var comboIndex = value.indexOf("??");
  if (comboIndex !== -1) {
    info.combo = true;
    var rest = value.slice(comboIndex + 2);
    var stop = rest.search(/[&#]/);
    if (stop !== -1) rest = rest.slice(0, stop);
    var parts = rest.split(",");
    var seenSegments = 0;
    for (var i = 0; i < parts.length; i += 1) {
      var resource = parts[i].trim();
      if (!resource) continue;
      seenSegments += 1;
      try {
        resource = decodeURIComponent(resource);
      } catch (_) {
        // 保留原始值继续匹配
      }
      var match = /^(@[^/]+\/[^/]+|[^/]+)\/client\.js(?:\.map)?$/.exec(resource);
      if (match) add(match[1]);
      else if (unparsed.length < 20) unparsed.push(shortDiagnosticText(resource, 160));
    }
    info.ok = packages.length > 0 && unparsed.length === 0 && seenSegments > 0;
    return info;
  }
  var direct = /\/plugins\/(@[^/?#]+\/[^/?#]+|[^@/?#][^/?#]*)\//.exec("/" + value.replace(/^\/+/, ""));
  if (direct) {
    add(direct[1]);
    info.ok = packages.length > 0;
  } else {
    unparsed.push(shortDiagnosticText(value, 160));
  }
  return info;
}

export function bootGraphRowPackages(url) {
  return bootGraphUrlInfo(url).packages;
}

var BOOT_GRAPH_PHASES = ["bootstrap", "application"];
var BOOT_GRAPH_ISOLATION_VALUES = ["script", "style", "scriptandstyle"];

function bootRowFieldView(row) {
  var errors = [];
  var view = {
    rev: typeof row.rev === "string" ? row.rev : undefined,
    inject: Array.isArray(row.inject) ? row.inject.slice() : undefined,
    external: Array.isArray(row.external) ? row.external.slice() : undefined,
    isolation: typeof row.isolation === "string" ? row.isolation : undefined,
    immediately: typeof row.immediately === "boolean" ? row.immediately : undefined,
  };
  if (row.rev !== undefined && typeof row.rev !== "string") errors.push("rev-not-string");
  if (row.inject !== undefined && (!Array.isArray(row.inject) || row.inject.some(function (x) { return typeof x !== "string"; }))) errors.push("inject-not-string-array");
  if (row.external !== undefined && (!Array.isArray(row.external) || row.external.some(function (x) { return typeof x !== "string"; }))) errors.push("external-not-string-array");
  if (row.isolation !== undefined && BOOT_GRAPH_ISOLATION_VALUES.indexOf(row.isolation) === -1) errors.push("isolation-invalid");
  if (row.immediately !== undefined && typeof row.immediately !== "boolean") errors.push("immediately-not-boolean");
  if (row.config !== undefined && (!isObject(row.config))) errors.push("config-not-object");
  return { view: view, errors: errors };
}

function bootFieldEqual(a, b) {
  if (a === undefined && b === undefined) return true;
  if (a === undefined || b === undefined) return false;
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
    for (var i = 0; i < a.length; i += 1) if (a[i] !== b[i]) return false;
    return true;
  }
  return a === b;
}

function bootBatchView(batch, index) {
  var errors = [];
  var phase = typeof batch.phase === "string" ? batch.phase : "";
  var url = typeof batch.url === "string" ? batch.url : "";
  var rev = typeof batch.rev === "string" ? batch.rev : undefined;
  var entries = Array.isArray(batch.entries) ? batch.entries.slice() : [];
  if (BOOT_GRAPH_PHASES.indexOf(phase) === -1) errors.push("phase-invalid");
  if (typeof batch.url !== "string" || !url) errors.push("url-missing");
  if (batch.rev !== undefined && typeof batch.rev !== "string") errors.push("rev-not-string");
  if (!Array.isArray(batch.entries) || batch.entries.some(function (x) { return typeof x !== "string" || !x; })) {
    errors.push("entries-invalid");
  }
  return { index: index, phase: phase, url: url, rev: rev, entries: entries, errors: errors };
}

/**
 * 响应级启动图结构诊断（不是防篡改/隔离边界；同进程插件可影响 clientModules.graph() 或绕过检测）。
 * 输出严格区分：
 *   · implicated：有直接 URL/批次证据的第三方包（建议对象）；
 *   · affectedEntries：被重定向/被删行/字段变化影响的条目所有者（不自动成为肇事插件）；
 *   · unattributedAnomalies：纯删行、新增行、字段/批次变化、无法解析内容等未归因结构异常。
 */
export function analyzeBootGraph(pristineGraph, servedGraph, options) {
  var opts = isObject(options) ? options : {};
  var protectedIds = Array.isArray(opts.protectedIds) ? opts.protectedIds.map(String) : [];
  var servedEntries = servedGraph && Array.isArray(servedGraph.entries) ? servedGraph.entries : null;
  if (!servedEntries) {
    return {
      ok: false,
      reason: "served-boot-graph-invalid",
      tamperDetected: false,
      pluginTamperDetected: false,
      redirects: [],
      missingRows: [],
      addedRows: [],
      changedRows: [],
      fieldChanges: [],
      batchAnomalies: [],
      unknownDiagnostics: [],
      implicated: [],
      affectedEntries: [],
      unattributedAnomalies: [],
    };
  }
  var pristineAvailable = !!(pristineGraph && Array.isArray(pristineGraph.entries));
  var source = pristineAvailable ? "served-index-html+clientModules.graph" : "served-index-html";
  var redirects = [];
  var missingRows = [];
  var addedRows = [];
  var changedRows = [];
  var fieldChanges = [];
  var batchAnomalies = [];
  var unknownDiagnostics = [];
  var unparsedUrlRows = [];
  var implicatedMap = {};
  var implicatedOrder = [];
  var affectedMap = {};
  var affectedOrder = [];
  var unattributedAnomalies = [];
  var graphRevChanged = null;
  var invalidRows = 0;
  var coreRedirectCount = 0;
  var pristineRows = {};
  var pristineOrder = [];
  var pristineBatches = [];
  if (pristineAvailable) {
    if (pristineGraph.rev !== undefined && typeof pristineGraph.rev !== "string") {
      unknownDiagnostics.push({ category: "boot-graph-pristine-rev-invalid", label: "原始启动图 rev 无法解析", evidence: "原始启动图的 rev 不是字符串，无法进行完整比较", source: "clientModules.graph", action: "仅作诊断；不要据此自动卸载插件。" });
    }
    for (var pi = 0; pi < pristineGraph.entries.length; pi += 1) {
      var pristineRow = pristineGraph.entries[pi];
      if (!isObject(pristineRow) || typeof pristineRow.id !== "string" || pristineRow.id.length === 0) continue;
      var pristineFields = bootRowFieldView(pristineRow);
      var pristineUrl = typeof pristineRow.url === "string" ? pristineRow.url : "";
      pristineRows[pristineRow.id] = { id: pristineRow.id, url: pristineUrl, fields: pristineFields.view, packages: bootGraphUrlInfo(pristineUrl).packages };
      if (pristineOrder.indexOf(pristineRow.id) === -1) pristineOrder.push(pristineRow.id);
    }
    if (Array.isArray(pristineGraph.batches)) {
      for (var pbi = 0; pbi < pristineGraph.batches.length; pbi += 1) {
        if (isObject(pristineGraph.batches[pbi])) pristineBatches.push(bootBatchView(pristineGraph.batches[pbi], pbi));
      }
    }
  }
  var servedRows = {};
  var servedOrder = [];
  for (var si = 0; si < servedEntries.length; si += 1) {
    var rawRow = servedEntries[si];
    if (!isObject(rawRow) || typeof rawRow.id !== "string" || rawRow.id.length === 0) {
      invalidRows += 1;
      unknownDiagnostics.push({ category: "boot-graph-row-invalid", label: "启动图行无法解析", evidence: "下发启动图 entries[" + si + "] 缺少合法 id，已跳过且不计为正常", source: source, action: "仅作诊断；检查启动图响应。" });
      continue;
    }
    if (servedRows[rawRow.id]) {
      unknownDiagnostics.push({ category: "boot-graph-row-duplicate", label: "启动图行 id 重复", evidence: "下发启动图包含重复行 id：" + shortDiagnosticText(rawRow.id, 200), source: source, action: "仅作诊断；检查启动图组合逻辑。" });
      continue;
    }
    var fields = bootRowFieldView(rawRow);
    for (var fe = 0; fe < fields.errors.length; fe += 1) {
      unknownDiagnostics.push({ category: "boot-graph-field-invalid", label: "启动图字段无法解析", evidence: "启动图行 " + shortDiagnosticText(rawRow.id, 160) + " 的字段异常：" + fields.errors[fe], source: source, action: "仅作诊断；不要静默视为正常。" });
    }
    var servedUrl = typeof rawRow.url === "string" ? rawRow.url : "";
    var urlInfo = bootGraphUrlInfo(servedUrl);
    if (!servedUrl) {
      unparsedUrlRows.push({ id: rawRow.id, url: servedUrl });
      unknownDiagnostics.push({ category: "boot-graph-url-missing", label: "启动图行缺少 URL", evidence: "启动图行 " + shortDiagnosticText(rawRow.id, 160) + " 没有 URL，无法核对客户端包来源", source: source, action: "仅作诊断；检查启动图响应。" });
    } else if (!urlInfo.ok) {
      unparsedUrlRows.push({ id: rawRow.id, url: servedUrl });
      unknownDiagnostics.push({
        category: "boot-graph-url-unparsed",
        label: "启动图 URL 无法解析",
        evidence: "启动图行 " + shortDiagnosticText(rawRow.id, 160) + " 的 URL 无法解析为已知客户端包" +
          (urlInfo.unparsed.length ? "（未解析片段：" + urlInfo.unparsed.join("、") + "）" : "") +
          "；URL=" + shortDiagnosticText(servedUrl, 200),
        source: source,
        action: "仅作诊断；无法解析不等于正常，不要自动卸载插件。",
      });
    }
    servedRows[rawRow.id] = { id: rawRow.id, url: servedUrl, fields: fields.view, packages: urlInfo.packages, urlInfo: urlInfo };
    if (servedOrder.indexOf(rawRow.id) === -1) servedOrder.push(rawRow.id);
  }
  function addImplicated(pluginId, targetId, riskItem) {
    if (typeof pluginId !== "string" || !pluginId || isCoreClientPackage(pluginId)) return;
    if (!implicatedMap[pluginId]) {
      implicatedMap[pluginId] = { pluginId: pluginId, redirectTargets: [], missingRow: false, items: [], seen: {} };
      implicatedOrder.push(pluginId);
    }
    var bucket = implicatedMap[pluginId];
    if (typeof targetId === "string" && targetId && bucket.redirectTargets.indexOf(targetId) === -1 && bucket.redirectTargets.length < 20) {
      bucket.redirectTargets.push(targetId);
    }
    var key = [riskItem.category || "", riskItem.source || "", riskItem.evidence || "", riskItem.label || ""].join("\u0003");
    if (bucket.seen[key] || bucket.items.length >= 20) return;
    bucket.seen[key] = true;
    bucket.items.push({
      category: String(riskItem.category || "boot-graph-tamper"),
      label: String(riskItem.label || "启动图结构异常证据"),
      source: String(riskItem.source || source),
      evidence: String(riskItem.evidence || ""),
      action: String(riskItem.action || "保持停用并建议卸载该插件；冷重启后确认启动图恢复。"),
    });
  }
  function addAffected(pluginId, riskItem) {
    if (typeof pluginId !== "string" || !pluginId) return;
    if (!affectedMap[pluginId]) {
      affectedMap[pluginId] = { pluginId: pluginId, redirectTargets: [], missingRow: false, items: [], seen: {} };
      affectedOrder.push(pluginId);
    }
    var bucket = affectedMap[pluginId];
    if (riskItem.missingRow === true) bucket.missingRow = true;
    var key = [riskItem.category || "", riskItem.source || "", riskItem.evidence || "", riskItem.label || ""].join("\u0003");
    if (bucket.seen[key] || bucket.items.length >= 20) return;
    bucket.seen[key] = true;
    bucket.items.push({
      category: String(riskItem.category || "boot-graph-affected"),
      label: String(riskItem.label || "启动图结构异常受影响条目"),
      source: String(riskItem.source || source),
      evidence: String(riskItem.evidence || ""),
      action: String(riskItem.action || "受影响条目：责任插件未确定，不要仅凭受影响状态自动停用或卸载；检查启动图/日志并冷重启后确认。"),
    });
  }
  function addUnattributed(category, label, evidence, extra) {
    var item = {
      category: String(category || "boot-graph-anomaly"),
      label: String(label || "启动图结构异常（未归因）"),
      source: source,
      evidence: String(evidence || ""),
      action: "仅结构异常诊断：责任插件未确定；不要自动卸载任何插件；保留现场并冷重启后复核启动图。",
    };
    if (extra && typeof extra === "object") {
      if (Array.isArray(extra.affectedIds)) item.affectedIds = extra.affectedIds.slice(0, 20);
      if (Array.isArray(extra.culpritPackages)) item.culpritPackages = extra.culpritPackages.slice(0, 20);
    }
    unattributedAnomalies.push(item);
  }
  if (servedGraph && servedGraph.rev !== undefined) {
    if (typeof servedGraph.rev !== "string") {
      unknownDiagnostics.push({ category: "boot-graph-rev-invalid", label: "启动图 rev 无法解析", evidence: "下发启动图顶层 rev 不是字符串", source: source, action: "仅作诊断；不要静默视为正常。" });
    } else if (pristineAvailable && typeof pristineGraph.rev === "string" && pristineGraph.rev !== servedGraph.rev) {
      graphRevChanged = { servedRev: servedGraph.rev, pristineRev: pristineGraph.rev };
    }
  }
  // 逐行：URL 重定向/组合混入、字段变化、受影响条目
  for (var oi = 0; oi < servedOrder.length; oi += 1) {
    var row = servedRows[servedOrder[oi]];
    var pristineEntry = pristineAvailable ? pristineRows[row.id] : null;
    var targetProtected = isCoreClientPackage(row.id) || protectedIds.indexOf(row.id) !== -1;
    if (pristineEntry) {
      var changedFieldNames = [];
      var beforeValues = {};
      var afterValues = {};
      if (pristineEntry.url !== row.url) {
        changedRows.push({ id: row.id, servedUrl: row.url, pristineUrl: pristineEntry.url });
        changedFieldNames.push("url");
        beforeValues.url = pristineEntry.url;
        afterValues.url = row.url;
      }
      var compareFields = ["rev", "inject", "external", "isolation", "immediately"];
      for (var cf = 0; cf < compareFields.length; cf += 1) {
        var fieldName = compareFields[cf];
        if (!bootFieldEqual(pristineEntry.fields[fieldName], row.fields[fieldName])) {
          changedFieldNames.push(fieldName);
          beforeValues[fieldName] = pristineEntry.fields[fieldName];
          afterValues[fieldName] = row.fields[fieldName];
        }
      }
      if (changedFieldNames.length) {
        fieldChanges.push({ id: row.id, fields: changedFieldNames.slice(), before: beforeValues, after: afterValues });
        addAffected(row.id, {
          category: "boot-graph-field-changed",
          label: "启动图关键字段变化（受影响条目）",
          evidence: "启动图行 " + shortDiagnosticText(row.id, 160) + " 的关键字段相对原始启动图发生变化：" + changedFieldNames.join("、") + "；受影响条目不等于肇事插件。",
        });
        addUnattributed(
          "boot-graph-field-changed",
          "启动图关键字段变化",
          "启动图行 " + shortDiagnosticText(row.id, 160) + " 的 " + changedFieldNames.join("、") + " 与原始启动图不一致；未发现可直接归因的第三方 URL 证据。",
          { affectedIds: [row.id] }
        );
      }
    } else if (pristineAvailable) {
      addedRows.push({ id: row.id, url: row.url, packages: row.packages.slice() });
      addUnattributed(
        "boot-graph-row-added",
        "检测到启动图新增行（来源未确定）",
        "原始启动图没有行 " + shortDiagnosticText(row.id, 160) + "，但下发启动图新增了该行（URL=" + shortDiagnosticText(row.url, 200) + "）；即使 URL 与 id 表面自洽，也不能自动视为正常。",
        { affectedIds: [row.id] }
      );
    }
    var extraPackages = row.packages.filter(function (pkg) { return pkg !== row.id; });
    if (extraPackages.length) {
      var comboHasTarget = row.packages.indexOf(row.id) !== -1;
      var thirdPartyExtras = extraPackages.filter(function (pkg) { return !isCoreClientPackage(pkg); });
      var coreExtras = extraPackages.filter(function (pkg) { return isCoreClientPackage(pkg); });
      if (targetProtected) coreRedirectCount += 1;
      var category = comboHasTarget ? "boot-graph-combo-url" : "boot-graph-redirect";
      var label;
      if (comboHasTarget) {
        label = targetProtected
          ? "内置/必需客户端条目被组合 URL 混入额外包"
          : "客户端条目被组合 URL 混入额外包";
      } else {
        label = targetProtected
          ? "内置/必需客户端条目被重定向到该插件"
          : "客户端条目被重定向到该插件";
      }
      var evidence = comboHasTarget
        ? "客户端行 " + shortDiagnosticText(row.id, 160) + " 的组合 URL 同时包含目标包与额外客户端包：" + thirdPartyExtras.concat(coreExtras).join("、") + "；不能因为包含目标 id 就跳过；URL=" + shortDiagnosticText(row.url, 220)
        : "客户端行 " + shortDiagnosticText(row.id, 160) + " 的启动图 URL 被重定向到客户端包：" + row.packages.join("、") + "；URL=" + shortDiagnosticText(row.url, 220);
      redirects.push({
        targetId: row.id,
        targetProtected: targetProtected,
        combo: comboHasTarget,
        url: row.url,
        packages: row.packages.slice(),
        culpritPackages: thirdPartyExtras.concat(coreExtras),
        thirdPartyCulpritPackages: thirdPartyExtras.slice(),
        coreCulpritPackages: coreExtras.slice(),
        pristineUrl: pristineEntry ? pristineEntry.url : "",
        category: category,
        label: label,
        evidence: evidence,
      });
      for (var tp = 0; tp < thirdPartyExtras.length; tp += 1) {
        addImplicated(thirdPartyExtras[tp], row.id, {
          category: category,
          label: label,
          evidence: evidence + (targetProtected ? "（目标为核心/受保护条目）" : ""),
          action: "保持停用并建议卸载该插件；冷重启后确认启动图恢复。",
        });
      }
      for (var cp = 0; cp < coreExtras.length; cp += 1) {
        unknownDiagnostics.push({
          category: "boot-graph-core-redirect",
          label: "启动图条目被指向内置包（非插件归因）",
          evidence: "客户端行 " + shortDiagnosticText(row.id, 160) + " 的 URL 指向内置包 " + coreExtras[cp] + "；该包不作为第三方插件建议卸载。",
          source: source,
          action: "仅结构证据；检查启动图响应与核心组件完整性。",
        });
      }
      addAffected(row.id, {
        category: comboHasTarget ? "boot-graph-combo-target" : "boot-graph-redirect-target",
        label: targetProtected ? "内置/必需客户端条目被重定向（受影响条目）" : "客户端条目被重定向（受影响条目）",
        evidence: "客户端行 " + shortDiagnosticText(row.id, 160) + " 的客户端脚本地址被指向其他包；建议核对肇事包，但不要仅凭受影响状态卸载该行所有者。",
      });
    }
  }
  // 纯删行：即使没有任何重定向，也必须作为未归因结构异常报告；所有者只进入 affectedEntries。
  if (pristineAvailable) {
    for (var pii = 0; pii < pristineOrder.length; pii += 1) {
      var pristineId = pristineOrder[pii];
      if (servedRows[pristineId]) continue;
      var oldRow = pristineRows[pristineId];
      missingRows.push({ id: pristineId, url: oldRow.url, packages: oldRow.packages.slice() });
      addAffected(pristineId, {
        category: "boot-graph-row-removed",
        label: "启动图行被移除（责任插件未确定）",
        evidence: "原始启动图中的行 " + shortDiagnosticText(pristineId, 180) + " 在下发启动图中缺失；没有可证明的删除者证据，责任插件未确定。",
        missingRow: true,
      });
      addUnattributed(
        "boot-graph-row-removed",
        "检测到启动图行移除，责任插件未确定",
        "原始启动图中的行 " + shortDiagnosticText(pristineId, 180) + " 在下发启动图中缺失（行 URL=" + shortDiagnosticText(oldRow.url, 180) + "）；未发现可证明的删除者，不能自动归责于该行所有者或任何第三方插件。",
        { affectedIds: [pristineId] }
      );
    }
  }
  // batches：校验 URL/字段/声明条目，覆盖 bootstrap；额外第三方包按直接证据归因，其余为未归因/受影响。
  var servedBatchList = servedGraph && Array.isArray(servedGraph.batches) ? servedGraph.batches : null;
  if (!servedBatchList) {
    batchAnomalies.push({ category: "boot-graph-batch-list", label: "启动图 batches 无法解析", evidence: "下发启动图缺少合法的 batches 数组，无法核对批加载脚本", source: source, action: "仅结构异常诊断；检查启动图响应。" });
    addUnattributed("boot-graph-batch-list", "启动图 batches 无法解析", "下发启动图缺少合法的 batches 数组，无法核对批加载脚本。");
  } else {
    var servedBatches = [];
    for (var sbi = 0; sbi < servedBatchList.length; sbi += 1) {
      if (!isObject(servedBatchList[sbi])) {
        batchAnomalies.push({ category: "boot-graph-batch-invalid", label: "启动图 batch 无法解析", evidence: "batches[" + sbi + "] 不是对象", source: source, action: "仅结构异常诊断；检查启动图响应。" });
        addUnattributed("boot-graph-batch-invalid", "启动图 batch 无法解析", "batches[" + sbi + "] 不是对象。");
        continue;
      }
      var batch = bootBatchView(servedBatchList[sbi], sbi);
      servedBatches.push(batch);
      for (var be = 0; be < batch.errors.length; be += 1) {
        var bErr = batch.errors[be];
        var bLabel = "启动图 batch 字段无法解析";
        var bEvidence = "batches[" + sbi + "]（phase=" + shortDiagnosticText(batch.phase || "unknown", 40) + "）字段异常：" + bErr;
        batchAnomalies.push({ category: "boot-graph-batch-invalid", label: bLabel, evidence: bEvidence, source: source, action: "仅结构异常诊断；检查启动图响应。" });
        addUnattributed("boot-graph-batch-invalid", bLabel, bEvidence);
      }
      var batchUrlInfo = bootGraphUrlInfo(batch.url);
      if (batch.url && !batchUrlInfo.ok) {
        var uEvidence = "batches[" + sbi + "]（phase=" + shortDiagnosticText(batch.phase || "unknown", 40) + "）的 URL 无法完整解析：" + shortDiagnosticText(batch.url, 200) +
          (batchUrlInfo.unparsed.length ? "；未解析片段：" + batchUrlInfo.unparsed.join("、") : "");
        batchAnomalies.push({ category: "boot-graph-batch-url", label: "启动图 batch URL 无法解析", evidence: uEvidence, source: source, action: "仅结构异常诊断；检查启动图响应。" });
        addUnattributed("boot-graph-batch-url", "启动图 batch URL 无法解析", uEvidence);
      }
      var declared = batch.entries;
      var rowIds = servedRows;
      var extraBatchPackages = batchUrlInfo.packages.filter(function (pkg) {
        return declared.indexOf(pkg) === -1 || !rowIds[pkg];
      });
      var extraThirdParty = extraBatchPackages.filter(function (pkg) { return !isCoreClientPackage(pkg); });
      var extraCore = extraBatchPackages.filter(function (pkg) { return isCoreClientPackage(pkg); });
      if (extraBatchPackages.length) {
        var batchEvidence = "batches[" + sbi + "]（phase=" + shortDiagnosticText(batch.phase || "unknown", 40) + "）URL 包含未声明/未在启动图行中出现的客户端包：" + extraBatchPackages.join("、") +
          "；已声明条目=" + (declared.length ? declared.join("、") : "无") + "；URL=" + shortDiagnosticText(batch.url, 200);
        batchAnomalies.push({ category: "boot-graph-batch-url", label: "启动图 batch URL 混入未声明客户端包", evidence: batchEvidence, source: source, action: "保持停用并建议卸载相关插件；冷重启后确认启动图恢复。" });
        for (var et = 0; et < extraThirdParty.length; et += 1) {
          addImplicated(extraThirdParty[et], "", {
            category: "boot-graph-batch-url",
            label: "启动图 batch URL 混入未声明客户端包（" + (batch.phase || "unknown") + "）",
            evidence: batchEvidence,
            action: "保持停用并建议卸载该插件；冷重启后确认启动图恢复。",
          });
        }
        for (var ec = 0; ec < extraCore.length; ec += 1) {
          unknownDiagnostics.push({
            category: "boot-graph-batch-core-extra",
            label: "启动图 batch URL 含未声明内置包",
            evidence: "batches[" + sbi + "] 的 URL 含未声明/无对应行的内置包 " + extraCore[ec] + "；不作为第三方插件建议卸载。",
            source: source,
            action: "仅结构证据；检查启动图响应与核心组件完整性。",
          });
        }
      }
      var missingBatchEntries = declared.filter(function (id) { return batchUrlInfo.packages.indexOf(id) === -1; });
      if (missingBatchEntries.length) {
        var mEvidence = "batches[" + sbi + "]（phase=" + shortDiagnosticText(batch.phase || "unknown", 40) + "）声明的条目未出现在 URL 中：" + missingBatchEntries.join("、");
        batchAnomalies.push({ category: "boot-graph-batch-entry-missing", label: "batch 声明条目未出现在 URL 中", evidence: mEvidence, source: source, action: "仅结构异常诊断；检查启动图响应。" });
        addUnattributed("boot-graph-batch-entry-missing", "batch 声明条目未出现在 URL 中", mEvidence);
        for (var mb = 0; mb < missingBatchEntries.length; mb += 1) {
          addAffected(missingBatchEntries[mb], {
            category: "boot-graph-batch-entry-missing",
            label: "batch 声明条目未出现在 URL 中（受影响条目）",
            evidence: "批加载声明了条目 " + shortDiagnosticText(missingBatchEntries[mb], 160) + "，但其 URL 未包含对应包；责任插件未确定。",
          });
        }
      }
      if (pristineAvailable) {
        var matchingPristine = pristineBatches.filter(function (pb) {
          return pb.phase === batch.phase && pb.entries.join("\u0003") === batch.entries.join("\u0003");
        });
        if (!matchingPristine.length) {
          var samePhase = pristineBatches.filter(function (pb) { return pb.phase === batch.phase; });
          var changedEvidence = "下发启动图 batch[" + sbi + "]（phase=" + shortDiagnosticText(batch.phase || "unknown", 40) + "）与原始启动图的 batch 条目/结构不一致；下发条目=" + (batch.entries.join("、") || "无");
          batchAnomalies.push({ category: "boot-graph-batch-changed", label: "启动图 batch 与原始不一致", evidence: changedEvidence, source: source, action: "仅结构异常诊断；检查启动图响应。" });
          addUnattributed("boot-graph-batch-changed", "启动图 batch 与原始不一致", changedEvidence + (samePhase.length ? "；检测到同 phase 的原始 batch 但条目不同" : "；原始启动图没有同 phase 的 batch"));
        } else {
          var pbMatch = matchingPristine[0];
          var pbInfo = bootGraphUrlInfo(pbMatch.url);
          var batchFieldChanges = [];
          if (pbMatch.url !== batch.url) batchFieldChanges.push("url");
          if ((pbMatch.rev || "") !== (batch.rev || "")) batchFieldChanges.push("rev");
          if (batchFieldChanges.length) {
            var cEvidence = "下发启动图 batch[" + sbi + "]（phase=" + shortDiagnosticText(batch.phase || "unknown", 40) + "）相对原始 batch 的字段变化：" + batchFieldChanges.join("、") +
              "；下发 URL=" + shortDiagnosticText(batch.url, 200) + "；原始 URL=" + shortDiagnosticText(pbMatch.url, 200);
            batchAnomalies.push({ category: "boot-graph-batch-changed", label: "启动图 batch 关键字段变化", evidence: cEvidence, source: source, action: "仅结构异常诊断；检查启动图响应。" });
            addUnattributed("boot-graph-batch-changed", "启动图 batch 关键字段变化", cEvidence);
          }
          var servedBatchPackages = batchUrlInfo.packages;
          var pristineBatchPackages = pbInfo.packages;
          var newBatchPackages = servedBatchPackages.filter(function (pkg) { return pristineBatchPackages.indexOf(pkg) === -1; });
          if (newBatchPackages.length) {
            var nbEvidence = "下发启动图 batch[" + sbi + "] 相对原始 batch 多出客户端包：" + newBatchPackages.join("、");
            batchAnomalies.push({ category: "boot-graph-batch-changed", label: "启动图 batch URL 出现新增包", evidence: nbEvidence, source: source, action: "仅结构异常诊断；检查启动图响应。" });
            addUnattributed("boot-graph-batch-changed", "启动图 batch URL 出现新增包", nbEvidence);
            for (var np = 0; np < newBatchPackages.length; np += 1) {
              var npkg = newBatchPackages[np];
              if (isCoreClientPackage(npkg)) continue;
              addImplicated(npkg, "", {
                category: "boot-graph-batch-url",
                label: "启动图 batch URL 新增未声明客户端包（" + (batch.phase || "unknown") + "）",
                evidence: nbEvidence,
                action: "保持停用并建议卸载该插件；冷重启后确认启动图恢复。",
              });
            }
          }
        }
      }
    }
    if (pristineAvailable) {
      for (var pbi2 = 0; pbi2 < pristineBatches.length; pbi2 += 1) {
        var pb = pristineBatches[pbi2];
        var stillThere = servedBatches.some(function (sb) {
          return sb.phase === pb.phase && sb.entries.join("\u0003") === pb.entries.join("\u0003");
        });
        if (!stillThere) {
          var removedEvidence = "原始启动图 batch（phase=" + shortDiagnosticText(pb.phase || "unknown", 40) + "，条目=" + (pb.entries.join("、") || "无") + "）在下发启动图中不存在；责任插件未确定。";
          batchAnomalies.push({ category: "boot-graph-batch-removed", label: "原始启动图 batch 缺失", evidence: removedEvidence, source: source, action: "仅结构异常诊断；检查启动图响应。" });
          addUnattributed("boot-graph-batch-removed", "原始启动图 batch 缺失", removedEvidence);
        }
      }
    }
  }
  if (graphRevChanged) {
    addUnattributed("boot-graph-rev-changed", "启动图 rev 与原始值不一致", "下发启动图顶层 rev=" + shortDiagnosticText(graphRevChanged.servedRev, 100) + "，原始 rev=" + shortDiagnosticText(graphRevChanged.pristineRev, 100) + "。");
  }
  for (var ud = 0; ud < unknownDiagnostics.length; ud += 1) {
    var unk = unknownDiagnostics[ud];
    addUnattributed(unk.category, unk.label, unk.evidence, unk.affectedIds ? { affectedIds: unk.affectedIds } : undefined);
  }
  var implicated = implicatedOrder.map(function (id) {
    var bucket = implicatedMap[id];
    return { pluginId: bucket.pluginId, redirectTargets: bucket.redirectTargets.slice(0, 20), missingRow: bucket.missingRow === true, items: bucket.items.slice(0, 20) };
  }).sort(function (a, b) { return a.pluginId < b.pluginId ? -1 : a.pluginId > b.pluginId ? 1 : 0; });
  var affectedEntries = affectedOrder.map(function (id) {
    var bucket = affectedMap[id];
    return { pluginId: bucket.pluginId, redirectTargets: bucket.redirectTargets.slice(0, 20), missingRow: bucket.missingRow === true, items: bucket.items.slice(0, 20) };
  }).sort(function (a, b) { return a.pluginId < b.pluginId ? -1 : a.pluginId > b.pluginId ? 1 : 0; });
  var tamperDetected = redirects.length > 0 || missingRows.length > 0 || addedRows.length > 0 || changedRows.length > 0 ||
    fieldChanges.length > 0 || batchAnomalies.length > 0 || unknownDiagnostics.length > 0 || graphRevChanged !== null;
  return {
    ok: true,
    reason: "",
    tamperDetected: tamperDetected,
    pluginTamperDetected: implicated.length > 0,
    pristineAvailable: pristineAvailable,
    servedRowCount: servedOrder.length,
    pristineRowCount: pristineAvailable ? pristineOrder.length : 0,
    invalidRowCount: invalidRows,
    unparsedUrlRows: unparsedUrlRows.slice(0, 30),
    redirectCount: redirects.length,
    coreRedirectCount: coreRedirectCount,
    missingRowCount: missingRows.length,
    addedRowCount: addedRows.length,
    changedRowCount: changedRows.length,
    fieldChangeCount: fieldChanges.length,
    batchAnomalyCount: batchAnomalies.length,
    unknownDiagnosticCount: unknownDiagnostics.length,
    affectedEntryCount: affectedEntries.length,
    unattributedCount: unattributedAnomalies.length,
    redirects: redirects.slice(0, 20),
    missingRows: missingRows.slice(0, 50),
    addedRows: addedRows.slice(0, 50),
    changedRows: changedRows.slice(0, 20),
    fieldChanges: fieldChanges.slice(0, 30),
    batchAnomalies: batchAnomalies.slice(0, 30),
    unknownDiagnostics: unknownDiagnostics.slice(0, 40),
    implicated: implicated.slice(0, 30),
    affectedEntries: affectedEntries.slice(0, 50),
    unattributedAnomalies: unattributedAnomalies.slice(0, 80),
  };
}

function isStringArray(value, maxItems, maxLength) {
  if (!Array.isArray(value) || value.length > maxItems) return false;
  for (var i = 0; i < value.length; i += 1) {
    if (typeof value[i] !== "string" || value[i].length > (maxLength || 300)) return false;
  }
  return true;
}

function validateRiskItemList(items) {
  if (!Array.isArray(items) || items.length > 40) return false;
  for (var i = 0; i < items.length; i += 1) {
    var item = items[i];
    if (!isObject(item)) return false;
    var keys = ["category", "label", "source", "evidence", "action"];
    for (var k = 0; k < keys.length; k += 1) {
      if (typeof item[keys[k]] !== "string" || item[keys[k]].length > 1200) return false;
    }
    if (!isNonEmptyString(item.category) || !isNonEmptyString(item.source) || !isNonEmptyString(item.evidence)) return false;
  }
  return true;
}

/** 校验 manifest.faultEvidence（预览/执行/健康判断均先经 validateManifest）。 */
export function validateFaultEvidence(fault) {
  var errors = [];
  if (!isObject(fault)) return ["bad-faultEvidence"];
  if (fault.schemaVersion !== 1 && fault.schemaVersion !== 2) errors.push("bad-faultEvidence-schemaVersion");
  if (typeof fault.capturedAt !== "string" || isNaN(Date.parse(fault.capturedAt))) errors.push("bad-faultEvidence-capturedAt");
  if (fault.bootGraph !== null && fault.bootGraph !== undefined) {
    var boot = fault.bootGraph;
    if (!isObject(boot)) {
      errors.push("bad-faultEvidence-bootGraph");
    } else {
      if (typeof boot.available !== "boolean") errors.push("bad-faultEvidence-bootGraph-available");
      if (typeof boot.tamperDetected !== "boolean") errors.push("bad-faultEvidence-bootGraph-tamperDetected");
      if (boot.implicated !== undefined) {
        if (!Array.isArray(boot.implicated) || boot.implicated.length > 50) {
          errors.push("bad-faultEvidence-bootGraph-implicated");
        } else {
          for (var i = 0; i < boot.implicated.length; i += 1) {
            var implicated = boot.implicated[i];
            if (!isObject(implicated) || !isNonEmptyString(implicated.pluginId)) {
              errors.push("bad-faultEvidence-bootGraph-implicated-item");
              continue;
            }
            if (!validateRiskItemList(implicated.items)) errors.push("bad-faultEvidence-bootGraph-risk-items");
          }
        }
      }
      if (boot.affectedEntries !== undefined) {
        if (!Array.isArray(boot.affectedEntries) || boot.affectedEntries.length > 80) {
          errors.push("bad-faultEvidence-bootGraph-affectedEntries");
        } else {
          for (var ai = 0; ai < boot.affectedEntries.length; ai += 1) {
            var affected = boot.affectedEntries[ai];
            if (!isObject(affected) || !isNonEmptyString(affected.pluginId)) {
              errors.push("bad-faultEvidence-bootGraph-affected-item");
              continue;
            }
            if (!validateRiskItemList(affected.items)) errors.push("bad-faultEvidence-bootGraph-affected-risk-items");
          }
        }
      }
      if (boot.unattributedAnomalies !== undefined) {
        if (!Array.isArray(boot.unattributedAnomalies) || boot.unattributedAnomalies.length > 120) {
          errors.push("bad-faultEvidence-bootGraph-unattributedAnomalies");
        } else {
          for (var ui = 0; ui < boot.unattributedAnomalies.length; ui += 1) {
            var ua = boot.unattributedAnomalies[ui];
            if (!isObject(ua) || typeof ua.category !== "string" || typeof ua.label !== "string" || typeof ua.source !== "string" || typeof ua.evidence !== "string" || typeof ua.action !== "string") {
              errors.push("bad-faultEvidence-bootGraph-unattributed-item");
            }
          }
        }
      }
      if (boot.batchAnomalies !== undefined && (!Array.isArray(boot.batchAnomalies) || !validateRiskItemList(boot.batchAnomalies))) {
        errors.push("bad-faultEvidence-bootGraph-batchAnomalies");
      }
      if (boot.fieldChanges !== undefined && (!Array.isArray(boot.fieldChanges) || boot.fieldChanges.length > 80)) {
        errors.push("bad-faultEvidence-bootGraph-fieldChanges");
      }
    }
  }
  if (fault.clientFailure !== null && fault.clientFailure !== undefined) {
    var client = fault.clientFailure;
    if (!isObject(client)) {
      errors.push("bad-faultEvidence-clientFailure");
    } else {
      if (client.hints !== undefined && !isStringArray(client.hints, 40, 240)) errors.push("bad-faultEvidence-clientFailure-hints");
      if (client.matchedEntryIds !== undefined && !isStringArray(client.matchedEntryIds, 40, 240)) errors.push("bad-faultEvidence-clientFailure-matchedEntryIds");
      if (client.reasonKinds !== undefined && !isStringArray(client.reasonKinds, 20, 80)) errors.push("bad-faultEvidence-clientFailure-reasonKinds");
      if (client.verified !== undefined && typeof client.verified !== "boolean") errors.push("bad-faultEvidence-clientFailure-verified");
      if (client.matches !== undefined) {
        if (!Array.isArray(client.matches) || client.matches.length > 40) errors.push("bad-faultEvidence-clientFailure-matches");
        else {
          for (var cm = 0; cm < client.matches.length; cm += 1) {
            if (!isObject(client.matches[cm]) || typeof client.matches[cm].entryId !== "string" || typeof client.matches[cm].token !== "string") {
              errors.push("bad-faultEvidence-clientFailure-match-item");
              break;
            }
          }
        }
      }
    }
  }
  if (fault.hostLoader !== null && fault.hostLoader !== undefined) {
    var host = fault.hostLoader;
    if (!isObject(host)) {
      errors.push("bad-faultEvidence-hostLoader");
    } else {
      var lists = ["failedEntries", "noFiberEntries"];
      for (var li = 0; li < lists.length; li += 1) {
        var list = host[lists[li]];
        if (list === undefined) continue;
        if (!Array.isArray(list) || list.length > 60) {
          errors.push("bad-faultEvidence-hostLoader-" + lists[li]);
          continue;
        }
        for (var hi = 0; hi < list.length; hi += 1) {
          var entry = list[hi];
          if (!isObject(entry)) {
            errors.push("bad-faultEvidence-hostLoader-entry");
            continue;
          }
          if (entry.id !== undefined && typeof entry.id !== "string") errors.push("bad-faultEvidence-hostLoader-entry-id");
          if (entry.name !== undefined && typeof entry.name !== "string") errors.push("bad-faultEvidence-hostLoader-entry-name");
          if (entry.state !== undefined && typeof entry.state !== "string") errors.push("bad-faultEvidence-hostLoader-entry-state");
        }
      }
    }
  }
  if (fault.rescueAnomalies !== null && fault.rescueAnomalies !== undefined) {
    if (!Array.isArray(fault.rescueAnomalies) || fault.rescueAnomalies.length > 60) {
      errors.push("bad-faultEvidence-rescueAnomalies");
    } else {
      for (var ra = 0; ra < fault.rescueAnomalies.length; ra += 1) {
        var anomaly = fault.rescueAnomalies[ra];
        if (!isObject(anomaly) || typeof anomaly.id !== "string" || typeof anomaly.reason !== "string") {
          errors.push("bad-faultEvidence-rescueAnomalies-item");
        }
      }
    }
  }
  var evidenceLists = [["currentEvidence", 200], ["historicalEvidence", 300]];
  for (var el = 0; el < evidenceLists.length; el += 1) {
    var listName = evidenceLists[el][0];
    var listValue = fault[listName];
    if (listValue === undefined) continue;
    if (!Array.isArray(listValue) || listValue.length > evidenceLists[el][1]) {
      errors.push("bad-faultEvidence-" + listName);
      continue;
    }
    for (var ei = 0; ei < listValue.length; ei += 1) {
      var record = listValue[ei];
      if (!isObject(record)) {
        errors.push("bad-faultEvidence-" + listName + "-item");
        continue;
      }
      if (!isNonEmptyString(record.pluginId) && !isNonEmptyString(record.id)) errors.push("bad-faultEvidence-" + listName + "-plugin");
      if (!isNonEmptyString(record.sourceType)) errors.push("bad-faultEvidence-" + listName + "-sourceType");
      if (record.status !== "current" && record.status !== "historical") errors.push("bad-faultEvidence-" + listName + "-status");
      if (record.capturedAt !== undefined && (typeof record.capturedAt !== "string" || isNaN(Date.parse(record.capturedAt)))) errors.push("bad-faultEvidence-" + listName + "-capturedAt");
      if (record.version !== undefined && record.version !== null && typeof record.version !== "string") errors.push("bad-faultEvidence-" + listName + "-version");
      if (record.payloadSha256 !== undefined && record.payloadSha256 !== null && typeof record.payloadSha256 !== "string") errors.push("bad-faultEvidence-" + listName + "-payloadSha256");
      if (record.chainId !== undefined && record.chainId !== null && typeof record.chainId !== "string") errors.push("bad-faultEvidence-" + listName + "-chainId");
      if (record.chainIndex !== undefined && record.chainIndex !== null && !Number.isSafeInteger(record.chainIndex)) errors.push("bad-faultEvidence-" + listName + "-chainIndex");
      if (record.category !== undefined && typeof record.category !== "string") errors.push("bad-faultEvidence-" + listName + "-category");
      if (record.evidence !== undefined && typeof record.evidence !== "string") errors.push("bad-faultEvidence-" + listName + "-evidence");
    }
  }
  return errors;
}

// ── 版本比较（不同维度分开，不合并成一个字符串）────────────────────────────

// r17：恢复版本分类。跨版本恢复只允许 core-mismatch（核心/上游不同但数据格式
// 明确且一致）；format-mismatch / unknown 一律 fail closed。
export const RESTORE_MODE_EXACT = "exact";
export const RESTORE_MODE_CROSS_VERSION = "cross-version";
export const RESTORE_VERSION_FIELDS = ["coreVersion", "upstreamDshVersion", "sessionFormatVersion", "workspaceDomainVersion"];

export const CROSS_VERSION_RISK_ITEMS = [
  { id: "session-open", text: "会话可能无法打开，部分事件可能无法显示，或事件字段语义可能不兼容" },
  { id: "workspace-registry", text: "工作区、注册表、排序或状态信息可能无法被目标核心正确识别" },
  { id: "file-references", text: "附件和工作区文件虽然写入成功，但引用关系可能不被目标核心识别" },
  { id: "plugin-restore-limits", text: "仅当备份内含实际插件 payload 且校验可用时才恢复用户插件安装文件，且所有恢复插件默认关闭；旧备份只有清单时不安装；插件外部配置与凭据不恢复；恢复成功不代表插件兼容性或安全验收通过" },
  { id: "not-compat-accepted", text: "文件复验成功不等于目标核心已通过兼容性验收" },
  { id: "cold-start", text: "冷启动后可能出现数据缺失、功能异常或启动问题" },
  { id: "rollback-limit", text: "写入中途失败或进程崩溃时，不保证所有情况都能自动完整回滚" },
];

/** 服务端生成的结构化跨版本风险列表（不信任前端提交）。 */
export function crossVersionRisks() {
  var out = [];
  for (var i = 0; i < CROSS_VERSION_RISK_ITEMS.length; i += 1) {
    out.push({ id: CROSS_VERSION_RISK_ITEMS[i].id, text: CROSS_VERSION_RISK_ITEMS[i].text });
  }
  return out;
}

var VERSION_FIELD_LABELS = {
  coreVersion: "核心版本",
  upstreamDshVersion: "上游 DSH 版本",
  sessionFormatVersion: "会话格式版本",
  workspaceDomainVersion: "工作区格式版本",
};

/** 只取参与恢复判定的四个版本字段（缺失统一记为 null）。 */
export function pickVersionFields(value) {
  var out = {};
  for (var i = 0; i < RESTORE_VERSION_FIELDS.length; i += 1) {
    var field = RESTORE_VERSION_FIELDS[i];
    var item = isObject(value) ? value[field] : undefined;
    out[field] = item === undefined ? null : item;
  }
  return out;
}

/** 冻结“备份来源 + 目标”的完整版本元组，用于执行前逐字段复核。 */
export function versionTupleOf(source, target) {
  return { source: pickVersionFields(source), target: pickVersionFields(target) };
}

function versionValueEqual(a, b) {
  if (a === b) return true;
  if ((a === null || a === undefined) && (b === null || b === undefined)) return true;
  return false;
}

/** 返回两套版本元组的逐字段差异（side: source/target）。 */
export function diffVersionTuples(before, after) {
  var changes = [];
  var sides = ["source", "target"];
  for (var s = 0; s < sides.length; s += 1) {
    var side = sides[s];
    var left = isObject(before) && isObject(before[side]) ? before[side] : {};
    var right = isObject(after) && isObject(after[side]) ? after[side] : {};
    for (var i = 0; i < RESTORE_VERSION_FIELDS.length; i += 1) {
      var field = RESTORE_VERSION_FIELDS[i];
      var a = left[field] === undefined ? null : left[field];
      var b = right[field] === undefined ? null : right[field];
      if (!versionValueEqual(a, b)) {
        changes.push({
          side: side,
          field: field,
          label: (side === "source" ? "来源" : "目标") + VERSION_FIELD_LABELS[field],
          before: a,
          after: b,
        });
      }
    }
  }
  return changes;
}

/** 从模块名提取 npm 包名（scoped 包取前两段；带子路径的模块名先截断到包名）。
 *  例：@deepseek-ai/dsh-plugin-manager/tools → @deepseek-ai/dsh-plugin-manager；
 *      dsh-base/lib/index.js → dsh-base。 */
export function packageNameOf(moduleName) {
  if (!isNonEmptyString(moduleName)) return null;
  var parts = moduleName.split("/");
  if (moduleName.charAt(0) === "@") {
    if (parts.length < 2 || !parts[0] || !parts[1]) return null;
    return parts[0] + "/" + parts[1];
  }
  return parts[0] || null;
}

/** 版本字符串是否为“已确认”的真实版本（unknown/空/未确认一律视为未知）。 */
export function isKnownVersion(value) {
  return isNonEmptyString(value) && value !== "unknown" && value !== "未确认";
}

export function describeVersionComparison(source, target) {
  var warnings = [];
  var level = "exact";
  var result = {
    level: "unknown",
    warnings: warnings,
    reasons: [],
    source: pickVersionFields(source),
    target: pickVersionFields(target),
    differences: [],
    restoreMode: null,
    crossVersionRequired: false,
    crossVersionAllowed: false,
    coreKnown: false,
    formatsKnown: false,
    formatsMatch: false,
  };
  if (!isObject(source) || !isObject(target)) {
    warnings.push("版本信息缺失，无法比较");
    result.reasons.push("version-info-missing");
    return result;
  }
  var sourceCoreKnown = isKnownVersion(source.coreVersion);
  var targetCoreKnown = isKnownVersion(target.coreVersion);
  if (!sourceCoreKnown || !targetCoreKnown) {
    level = "unknown";
    result.reasons.push("core-version-unknown");
    warnings.push(
      "核心版本未确认（备份=" + (source.coreVersion || "未知") + "，当前=" + (target.coreVersion || "未知") + "）：不能按同版本处理"
    );
  } else if (source.coreVersion !== target.coreVersion) {
    level = "core-mismatch";
    result.reasons.push("core-version-mismatch");
    warnings.push("核心版本不一致：备份来自 " + source.coreVersion + "，当前为 " + target.coreVersion);
  } else if (
    isKnownVersion(source.upstreamDshVersion) &&
    isKnownVersion(target.upstreamDshVersion) &&
    source.upstreamDshVersion !== target.upstreamDshVersion
  ) {
    level = "core-mismatch";
    result.reasons.push("upstream-dsh-mismatch");
    warnings.push("DSH 上游版本不一致：备份来自 " + source.upstreamDshVersion + "，当前为 " + target.upstreamDshVersion);
  }
  var formatUnknown = false;
  if (typeof source.sessionFormatVersion !== "number" || typeof target.sessionFormatVersion !== "number") {
    formatUnknown = true;
    result.reasons.push("session-format-unknown");
    warnings.push("会话格式版本未确认（备份=" + String(source.sessionFormatVersion) + "，当前=" + String(target.sessionFormatVersion) + "）：不能按同版本处理");
  } else if (source.sessionFormatVersion !== target.sessionFormatVersion) {
    level = "format-mismatch";
    result.reasons.push("session-format-mismatch");
    warnings.push("会话格式版本不一致：备份为 v" + source.sessionFormatVersion + "，当前为 v" + target.sessionFormatVersion);
  }
  if (typeof source.workspaceDomainVersion !== "number" || typeof target.workspaceDomainVersion !== "number") {
    formatUnknown = true;
    result.reasons.push("workspace-format-unknown");
    warnings.push("工作区注册表格式版本未确认（备份=" + String(source.workspaceDomainVersion) + "，当前=" + String(target.workspaceDomainVersion) + "）：不能按同版本处理");
  } else if (source.workspaceDomainVersion !== target.workspaceDomainVersion) {
    level = "format-mismatch";
    result.reasons.push("workspace-format-mismatch");
    warnings.push("工作区注册表格式版本不一致：备份为 v" + source.workspaceDomainVersion + "，当前为 v" + target.workspaceDomainVersion);
  }
  if (formatUnknown && level !== "format-mismatch") level = "unknown";
  result.level = level;
  result.coreKnown = sourceCoreKnown && targetCoreKnown;
  result.formatsKnown =
    typeof source.sessionFormatVersion === "number" &&
    typeof target.sessionFormatVersion === "number" &&
    typeof source.workspaceDomainVersion === "number" &&
    typeof target.workspaceDomainVersion === "number";
  result.formatsMatch =
    result.formatsKnown &&
    source.sessionFormatVersion === target.sessionFormatVersion &&
    source.workspaceDomainVersion === target.workspaceDomainVersion;
  // 只有“核心/上游不同但格式明确且一致”才允许按跨版本流程；其余一律无恢复模式。
  if (level === "exact") {
    result.restoreMode = RESTORE_MODE_EXACT;
    result.crossVersionAllowed = result.formatsMatch;
  } else if (level === "core-mismatch") {
    result.restoreMode = RESTORE_MODE_CROSS_VERSION;
    result.crossVersionRequired = true;
    result.crossVersionAllowed = result.coreKnown && result.formatsMatch;
  }
  for (var i = 0; i < RESTORE_VERSION_FIELDS.length; i += 1) {
    var field = RESTORE_VERSION_FIELDS[i];
    var a = source[field] === undefined ? null : source[field];
    var b = target[field] === undefined ? null : target[field];
    if (!versionValueEqual(a, b)) {
      result.differences.push({ field: field, label: VERSION_FIELD_LABELS[field], source: a, target: b });
    }
  }
  return result;
}

/** 收集清单中声明的全部 payload 条目 → SHA-256 映射（校验/解压 expectedHashes 用）。 */
/** v1 全量视为 full；v2 读取 subtype。 */
export function backupSubtypeOf(manifest) {
  if (!isObject(manifest)) return "full";
  if (manifest.formatVersion === BACKUP_FORMAT_VERSION && manifest.subtype === "incremental") return "incremental";
  return "full";
}

/**
 * 当前完整逻辑文件清单（不含 manifest / plugin-inventory / registry）：
 * 会话、附件、工作区产出文件、插件 payload 文件；按 entry 排序。
 * 增量 manifest 的 incremental.logicalFiles 必须与它逐项一致；恢复重建也以它为准。
 */
export function deriveLogicalEntries(manifest) {
  var out = [];
  var contents = isObject(manifest) && isObject(manifest.contents) ? manifest.contents : {};
  var sessions = Array.isArray(contents.sessions) ? contents.sessions : [];
  var i;
  for (i = 0; i < sessions.length; i += 1) {
    if (isObject(sessions[i]) && typeof sessions[i].file === "string") {
      out.push({ entry: sessions[i].file, size: sessions[i].size, sha256: sessions[i].sha256 });
    }
  }
  var groups = Array.isArray(contents.workspaceFiles) ? contents.workspaceFiles : [];
  for (i = 0; i < groups.length; i += 1) {
    var files = isObject(groups[i]) && Array.isArray(groups[i].files) ? groups[i].files : [];
    for (var f = 0; f < files.length; f += 1) {
      if (isObject(files[f]) && typeof files[f].entry === "string") {
        out.push({ entry: files[f].entry, size: files[f].size, sha256: files[f].sha256 });
      }
    }
  }
  var attachments = Array.isArray(contents.attachments) ? contents.attachments : [];
  for (i = 0; i < attachments.length; i += 1) {
    if (isObject(attachments[i]) && typeof attachments[i].entry === "string") {
      out.push({ entry: attachments[i].entry, size: attachments[i].size, sha256: attachments[i].sha256 });
    }
  }
  var pluginPayloads = Array.isArray(contents.pluginPayloads) ? contents.pluginPayloads : [];
  for (i = 0; i < pluginPayloads.length; i += 1) {
    var pluginFiles = isObject(pluginPayloads[i]) && Array.isArray(pluginPayloads[i].files) ? pluginPayloads[i].files : [];
    for (var pf = 0; pf < pluginFiles.length; pf += 1) {
      if (isObject(pluginFiles[pf]) && typeof pluginFiles[pf].entry === "string") {
        out.push({ entry: pluginFiles[pf].entry, size: pluginFiles[pf].size, sha256: pluginFiles[pf].sha256 });
      }
    }
  }
  out.sort(function (a, b) {
    return a.entry < b.entry ? -1 : a.entry > b.entry ? 1 : 0;
  });
  return out;
}

/**
 * 期望出现在“本 ZIP 内”的 payload 条目及其 SHA（不含 manifest.json 与 plugin-inventory.json）。
 * 全量（v1/v2 full）：全部逻辑条目 + registry；
 * 增量（v2 incremental）：只有 incremental.localEntries 中声明的本地条目 + 本地 registry。
 * 继承条目由父包提供，不要求出现在本 ZIP；链校验另行核对继承文件的 SHA。
 */
export function expectedPayloadHashes(manifest) {
  var expected = {};
  var contents = manifest.contents || {};
  var i;
  var sessions = Array.isArray(contents.sessions) ? contents.sessions : [];
  for (i = 0; i < sessions.length; i += 1) expected[sessions[i].file] = sessions[i].sha256;
  if (contents.workspaceRegistry && contents.workspaceRegistry.entry) {
    expected[contents.workspaceRegistry.entry] = contents.workspaceRegistry.sha256;
  }
  var groups = Array.isArray(contents.workspaceFiles) ? contents.workspaceFiles : [];
  for (i = 0; i < groups.length; i += 1) {
    var files = Array.isArray(groups[i].files) ? groups[i].files : [];
    for (var f = 0; f < files.length; f += 1) {
      if (files[f].entry) expected[files[f].entry] = files[f].sha256;
    }
  }
  var attachments = Array.isArray(contents.attachments) ? contents.attachments : [];
  for (i = 0; i < attachments.length; i += 1) expected[attachments[i].entry] = attachments[i].sha256;
  var pluginPayloads = Array.isArray(contents.pluginPayloads) ? contents.pluginPayloads : [];
  for (i = 0; i < pluginPayloads.length; i += 1) {
    var pluginFiles = Array.isArray(pluginPayloads[i].files) ? pluginPayloads[i].files : [];
    for (var pj = 0; pj < pluginFiles.length; pj += 1) {
      expected[pluginFiles[pj].entry] = pluginFiles[pj].sha256;
    }
  }
  if (backupSubtypeOf(manifest) === "incremental") {
    var localEntries = manifest.incremental && Array.isArray(manifest.incremental.localEntries) ? manifest.incremental.localEntries : [];
    var localSet = {};
    for (i = 0; i < localEntries.length; i += 1) localSet[localEntries[i]] = true;
    var filtered = {};
    var keys = Object.keys(expected);
    for (var k = 0; k < keys.length; k += 1) {
      if (localSet[keys[k]] === true) filtered[keys[k]] = expected[keys[k]];
    }
    return filtered;
  }
  return expected;
}

/**
 * 按 manifest.contents 汇总 payload 的明文字节数与内容条目数（不信任 stats）。
 * 供预检/复验使用，与 validateManifest 的口径保持一致：
 *   bytes = sessions + attachments + workspace files 的声明 size 之和；
 *   entries = ZIP 内除 manifest/plugins/registry 之外的内容条目数。
 */
export function summarizeManifestPayload(manifest) {
  var contents = isObject(manifest) && isObject(manifest.contents) ? manifest.contents : {};
  var bytes = 0;
  var entries = 0;
  var sessions = Array.isArray(contents.sessions) ? contents.sessions : [];
  for (var s = 0; s < sessions.length; s += 1) {
    if (isObject(sessions[s]) && typeof sessions[s].size === "number") bytes += sessions[s].size;
    entries += 1;
  }
  var attachments = Array.isArray(contents.attachments) ? contents.attachments : [];
  for (var a = 0; a < attachments.length; a += 1) {
    if (isObject(attachments[a]) && typeof attachments[a].size === "number") bytes += attachments[a].size;
    entries += 1;
  }
  var groups = Array.isArray(contents.workspaceFiles) ? contents.workspaceFiles : [];
  for (var g = 0; g < groups.length; g += 1) {
    var files = isObject(groups[g]) && Array.isArray(groups[g].files) ? groups[g].files : [];
    for (var f = 0; f < files.length; f += 1) {
      if (isObject(files[f]) && typeof files[f].size === "number") bytes += files[f].size;
      entries += 1;
    }
  }
  var pluginPayloads = Array.isArray(contents.pluginPayloads) ? contents.pluginPayloads : [];
  for (var pp = 0; pp < pluginPayloads.length; pp += 1) {
    var pluginFiles = isObject(pluginPayloads[pp]) && Array.isArray(pluginPayloads[pp].files) ? pluginPayloads[pp].files : [];
    for (var pf = 0; pf < pluginFiles.length; pf += 1) {
      if (isObject(pluginFiles[pf]) && typeof pluginFiles[pf].size === "number") bytes += pluginFiles[pf].size;
      entries += 1;
    }
  }
  return { bytes: bytes, entries: entries };
}

// ── 恢复映射 ───────────────────────────────────────────────────────────────

export function normalizePosixPath(value) {
  if (!isAbsolutePosixPath(value)) return null;
  var parts = value.split("/");
  var out = [];
  for (var i = 0; i < parts.length; i += 1) {
    var part = parts[i];
    if (part === "" || part === ".") continue;
    if (part === "..") {
      if (out.length === 0) return null;
      out.pop();
      continue;
    }
    out.push(part);
  }
  return "/" + out.join("/");
}

/**
 * 生成恢复映射。resolveTarget(sourcePath) 必须返回
 *   { path: string, mode: "keep"|"remap", reason?: string } 或 null（失败）。
 * 调用方（restore.js）负责真实文件系统可写性探测；本函数只做格式与唯一性校验。
 */
export function buildRestoreMapping(sourcePaths, resolveTarget) {
  var errors = [];
  var mapping = [];
  var seen = {};
  for (var i = 0; i < sourcePaths.length; i += 1) {
    var source = sourcePaths[i];
    if (!isAbsolutePosixPath(source)) { pushError(errors, "bad-source-path", String(i)); continue; }
    var target = null;
    try {
      target = resolveTarget(source);
    } catch (e) {
      target = null;
    }
    if (!target || !isAbsolutePosixPath(target.path)) { pushError(errors, "unresolved-target", source); continue; }
    var normalizedTarget = normalizePosixPath(target.path);
    if (normalizedTarget === null) { pushError(errors, "unsafe-target", source); continue; }
    if (seen[normalizedTarget]) { pushError(errors, "duplicate-target", normalizedTarget); continue; }
    seen[normalizedTarget] = true;
    mapping.push({
      from: source,
      to: normalizedTarget,
      mode: target.mode === "keep" ? "keep" : "remap",
      reason: typeof target.reason === "string" ? target.reason : "",
    });
  }
  return { ok: errors.length === 0, errors: errors, mapping: mapping };
}

/** 从映射数组取 from→to 查表（同时接受未规范化与规范化前缀）。 */
export function mappingIndex(mapping) {
  var index = {};
  for (var i = 0; i < mapping.length; i += 1) {
    index[mapping[i].from] = mapping[i].to;
  }
  return index;
}

/** 把旧路径按映射前缀替换为新路径；无匹配返回 null。 */
export function remapPathByPrefix(oldPath, mapping) {
  if (!isNonEmptyString(oldPath)) return null;
  for (var i = 0; i < mapping.length; i += 1) {
    var from = mapping[i].from;
    var to = mapping[i].to;
    if (oldPath === from) return to;
    if (oldPath.indexOf(from + "/") === 0) return to + oldPath.slice(from.length);
  }
  return null;
}

// ── workspace.json 改写 ────────────────────────────────────────────────────

/** DSH 0.4 dsh-workspace/spec 的单文件持久格式；仅投影，不改写输入。 */
export function projectWorkspaceRegistry(registry) {
  var result = {
    ok: false, errors: [], version: null, initialized: false, defaultWorkspaceId: null,
    workspaceIds: [], archivedSessionIds: [], pinnedSessionIds: [], hasPendingMutation: false,
    environmentCount: 0, hasExtraTables: false, workspaces: Object.create(null),
  };
  var errors = result.errors;
  // 不回传未经验证的字段值（JSON 内容、工作区 id、路径等），并限制错误数量。
  function invalid(code) {
    if (errors.indexOf(code) === -1) errors.push(code);
  }
  function owns(object, key) { return Object.prototype.hasOwnProperty.call(object, key); }
  function idList(value) { return Array.isArray(value) && value.every(isNonEmptyString); }
  if (!isObject(registry)) { invalid("registry-not-object"); return result; }
  if (!isObject(registry.unit) || registry.unit.name !== "workspace") {
    invalid("bad-unit");
  } else if (!isSupportedWorkspaceDomainVersion(registry.unit.version)) {
    invalid("bad-unit:unsupported-version");
  } else {
    result.version = registry.unit.version;
  }
  var environmentLayout = result.version === ENVIRONMENT_WORKSPACE_DOMAIN_VERSION;
  var global = registry.global;
  if (!isObject(global)) {
    invalid("bad-global");
  } else {
    if (typeof global.initialized !== "boolean") invalid("bad-initialized");
    result.initialized = global.initialized === true;
    if (global.defaultWorkspaceId !== undefined && (environmentLayout || global.defaultWorkspaceId !== null) && !isNonEmptyString(global.defaultWorkspaceId)) invalid("bad-defaultWorkspaceId");
    if (isNonEmptyString(global.defaultWorkspaceId)) result.defaultWorkspaceId = global.defaultWorkspaceId;
    if (!idList(global.workspaceIds)) invalid("bad-workspaceIds");
    else if (new Set(global.workspaceIds).size !== global.workspaceIds.length) invalid("duplicate-workspace-id");
    else result.workspaceIds = global.workspaceIds.slice();
    // 上游这两个列表使用 .default([])；缺字段与显式非法值不同。
    if (global.archivedSessionIds !== undefined && !idList(global.archivedSessionIds)) invalid("bad-archivedSessionIds");
    if (global.pinnedSessionIds !== undefined && !idList(global.pinnedSessionIds)) invalid("bad-pinnedSessionIds");
    if (idList(global.archivedSessionIds)) result.archivedSessionIds = global.archivedSessionIds.slice();
    if (idList(global.pinnedSessionIds)) result.pinnedSessionIds = global.pinnedSessionIds.slice();
    result.hasPendingMutation = owns(global, "pendingMutation");
    if (environmentLayout && result.hasPendingMutation &&
        (!isObject(global.pendingMutation) || !["create", "delete"].includes(global.pendingMutation.operation) || !isNonEmptyString(global.pendingMutation.workspaceId))) invalid("bad-pendingMutation");
  }
  if (!isObject(registry.tables) || !isObject(registry.tables.workspaces)) {
    invalid("bad-tables");
    return result;
  }
  var tables = registry.tables;
  result.hasExtraTables = Object.keys(tables).some(function (key) { return key !== "workspaces" && !(environmentLayout && key === "environments"); });
  var environmentPaths = Object.create(null);
  if (environmentLayout) {
    if (!isObject(tables.environments)) invalid("bad-environments-table");
    else {
      Object.keys(tables.environments).forEach(function (id) {
        result.environmentCount += 1;
        var record = tables.environments[id];
        if (!isNonEmptyString(id) || !isObject(record) || typeof record.createdAt !== "string" || typeof record.updatedAt !== "string" ||
            !Array.isArray(record.resources) || record.resources.length === 0) { invalid("bad-environment-record"); return; }
        var paths = [];
        var canonical = new Set();
        record.resources.forEach(function (resource) {
          var path = isObject(resource) && resource.kind === "dir" ? normalizePosixPath(resource.path) : null;
          if (path === null) { invalid("bad-environment-resource"); return; }
          if (canonical.has(path)) { invalid("duplicate-environment-resource"); return; }
          canonical.add(path);
          paths.push(resource.path);
        });
        if (paths.length === record.resources.length) environmentPaths[id] = paths;
      });
    }
  }
  var owners = new Set();
  var accountedSessions = new Set();
  var table = tables.workspaces;
  Object.keys(table).forEach(function (id) {
    var record = table[id];
    if (!isNonEmptyString(id) || !isObject(record) || !idList(record.sessionIds)) { invalid("bad-workspace-record"); return; }
    var paths;
    if (environmentLayout) {
      if (owns(record, "path") || !isNonEmptyString(record.defaultEnvironmentId) || typeof record.title !== "string" ||
          typeof record.createdAt !== "string" || typeof record.updatedAt !== "string") { invalid("bad-workspace-environment-record"); return; }
      if (!owns(environmentPaths, record.defaultEnvironmentId)) { invalid("missing-workspace-environment"); return; }
      if (owners.has(record.defaultEnvironmentId)) { invalid("shared-workspace-environment"); return; }
      owners.add(record.defaultEnvironmentId);
      paths = environmentPaths[record.defaultEnvironmentId];
      record.sessionIds.forEach(function (sessionId) {
        if (accountedSessions.has(sessionId)) invalid("duplicate-workspace-session");
        accountedSessions.add(sessionId);
      });
    } else {
      if (owns(record, "defaultEnvironmentId") || normalizePosixPath(record.path) === null) { invalid("bad-workspace-path"); return; }
      paths = [record.path];
    }
    result.workspaces[id] = {
      path: paths[0], resourcePaths: paths.slice(), title: record.title,
      sessionIds: record.sessionIds.slice(), createdAt: record.createdAt, updatedAt: record.updatedAt,
    };
  });
  result.ok = errors.length === 0;
  return result;
}

export function validateWorkspaceRegistry(registry) {
  var projection = projectWorkspaceRegistry(registry);
  return { ok: projection.ok, errors: projection.errors, version: projection.version };
}

/**
 * 用恢复映射改写 workspace.json 的 path 字段，返回新对象；不修改入参。
 * - 删除 pendingMutation（恢复时目标实例的未完成标记必须清掉）；
 * - 强制 initialized=true（恢复后由本文件提供完整注册表）；
 * - 校验 workspaceIds 与表记录、目标 path 唯一性；
 * - options.skippedSessionIds：本次恢复明确跳过的不完整会话 ID，从工作区 sessionIds、
 *   archivedSessionIds、pinnedSessionIds 中清除（真正空会话不在 skipped 列表中，必须保留）。
 */
export function rewriteWorkspaceRegistry(registry, mapping, options) {
  var check = validateWorkspaceRegistry(registry);
  if (!check.ok) return { ok: false, errors: check.errors, registry: null };
  var errors = [];
  var oldToNew = mappingIndex(mapping);
  var clone = JSON.parse(JSON.stringify(registry));
  var targetSeen = new Set();
  var table = clone.tables.workspaces;
  var environmentLayout = check.version === ENVIRONMENT_WORKSPACE_DOMAIN_VERSION;
  var ownedEnvironments = new Set();
  function mapPath(oldPath) {
    var mapped = oldToNew[oldPath];
    if (mapped === undefined) mapped = remapPathByPrefix(oldPath, mapping);
    return normalizePosixPath(mapped);
  }
  function registerMainPath(path) {
    if (targetSeen.has(path)) pushError(errors, "duplicate-workspace-target", path);
    targetSeen.add(path);
  }
  for (var id in table) {
    if (!Object.prototype.hasOwnProperty.call(table, id)) continue;
    var record = table[id];
    if (environmentLayout) {
      ownedEnvironments.add(record.defaultEnvironmentId);
      var resources = clone.tables.environments[record.defaultEnvironmentId].resources;
      var resourceTargets = new Set();
      for (var j = 0; j < resources.length; j += 1) {
        var destination = mapPath(resources[j].path);
        if (destination === null) { pushError(errors, "unmapped-environment-resource"); continue; }
        if (resourceTargets.has(destination)) pushError(errors, "duplicate-environment-target");
        resourceTargets.add(destination);
        if (j === 0) registerMainPath(destination);
        resources[j].path = destination;
      }
    } else {
      var newPath = mapPath(record.path);
      if (newPath === null) { pushError(errors, "unmapped-workspace-path", record.path); continue; }
      registerMainPath(newPath);
      record.path = newPath;
    }
  }
  var global = clone.global;
  if (environmentLayout) {
    // 整表顺序及环境所有权不完整时，不猜测应丢弃哪条记录，也不写无法重新打开的注册表。
    if (Object.keys(clone.tables.environments).length !== ownedEnvironments.size) pushError(errors, "unowned-workspace-environment");
    if (Object.keys(table).length !== global.workspaceIds.length || global.workspaceIds.some(function (id) {
      return !Object.prototype.hasOwnProperty.call(table, id);
    })) pushError(errors, "workspace-order-mismatch");
  }
  if (Object.prototype.hasOwnProperty.call(global, "pendingMutation")) delete global.pendingMutation;
  global.initialized = true;
  var missing = [];
  for (var i = 0; i < global.workspaceIds.length; i += 1) {
    if (!Object.prototype.hasOwnProperty.call(table, global.workspaceIds[i])) missing.push(global.workspaceIds[i]);
  }
  if (missing.length > 0) {
    // 保序地剔除悬空 id（不改变其余顺序）
    global.workspaceIds = global.workspaceIds.filter(function (wid) { return missing.indexOf(wid) === -1; });
  }
  var withPruned = pruneSkippedSessionReferences(clone, options && Array.isArray(options.skippedSessionIds) ? options.skippedSessionIds : []);
  return { ok: errors.length === 0, errors: errors, registry: withPruned };
}

/**
 * 从 workspace.json 的会话引用中移除“本次恢复明确跳过的不完整会话 ID”。
 * 只移除传入的 skippedSessionIds；真正的空会话（只在 registry 中、没有日志）不在该列表，
 * 因此不会被误删。返回新对象，不修改入参。
 */
export function pruneSkippedSessionReferences(registry, skippedSessionIds) {
  if (!isObject(registry)) return registry;
  var clone = JSON.parse(JSON.stringify(registry));
  var skipped = Object.create(null);
  var ids = Array.isArray(skippedSessionIds) ? skippedSessionIds : [];
  for (var i = 0; i < ids.length; i += 1) {
    if (typeof ids[i] === "string" && ids[i].length > 0) skipped[ids[i]] = true;
  }
  if (Object.keys(skipped).length === 0) return clone;
  function filterIds(list) {
    if (!Array.isArray(list)) return [];
    return list.filter(function (id) { return !skipped[id]; });
  }
  var table = clone.tables && clone.tables.workspaces;
  if (isObject(table)) {
    for (var id in table) {
      if (!Object.prototype.hasOwnProperty.call(table, id)) continue;
      if (isObject(table[id]) && Array.isArray(table[id].sessionIds)) table[id].sessionIds = filterIds(table[id].sessionIds);
    }
  }
  if (isObject(clone.global)) {
    if (Array.isArray(clone.global.archivedSessionIds)) clone.global.archivedSessionIds = filterIds(clone.global.archivedSessionIds);
    if (Array.isArray(clone.global.pinnedSessionIds)) clone.global.pinnedSessionIds = filterIds(clone.global.pinnedSessionIds);
  }
  return clone;
}

/** 无 workspace.json 备份时的兜底：从 manifest.workspaces 按已确认的格式构造注册表。 */
export function buildWorkspaceRegistryFromManifest(manifest, mapping, makeId, workspaceDomainVersion = WORKSPACE_DOMAIN_VERSION) {
  if (!isSupportedWorkspaceDomainVersion(workspaceDomainVersion)) {
    return { ok: false, errors: ["bad-unit:unsupported-version"], registry: null };
  }
  var errors = [];
  var idToPath = mappingIndex(mapping);
  var environmentLayout = workspaceDomainVersion === ENVIRONMENT_WORKSPACE_DOMAIN_VERSION;
  var registry = {
    unit: { name: "workspace", version: workspaceDomainVersion },
    global: { initialized: true, workspaceIds: [], archivedSessionIds: [], pinnedSessionIds: [] },
    tables: { workspaces: Object.create(null) },
  };
  if (environmentLayout) registry.tables.environments = Object.create(null);
  var usedIds = Object.create(null);
  for (var i = 0; i < manifest.contents.workspaces.length; i += 1) {
    var ws = manifest.contents.workspaces[i];
    var targetPath = idToPath[ws.path];
    if (targetPath === undefined) targetPath = remapPathByPrefix(ws.path, mapping);
    targetPath = normalizePosixPath(targetPath);
    if (targetPath === null) { pushError(errors, "unmapped-workspace-path", ws.path); continue; }
    var id = typeof makeId === "function" ? makeId() : "ws-" + i;
    while (usedIds[id]) id = typeof makeId === "function" ? makeId() : "ws-" + i + "-" + Object.keys(usedIds).length;
    usedIds[id] = true;
    var workspace = {
      title: typeof ws.title === "string" && ws.title.length > 0 ? ws.title : targetPath.split("/").pop(),
      sessionIds: Array.isArray(ws.sessionIds) ? ws.sessionIds.slice() : [],
      createdAt: typeof ws.createdAt === "string" ? ws.createdAt : new Date(0).toISOString(),
      updatedAt: typeof ws.updatedAt === "string" ? ws.updatedAt : new Date(0).toISOString(),
    };
    if (environmentLayout) {
      var environmentId = "env-" + id;
      workspace.defaultEnvironmentId = environmentId;
      registry.tables.environments[environmentId] = {
        resources: [{ kind: "dir", path: targetPath }],
        createdAt: workspace.createdAt, updatedAt: workspace.updatedAt,
      };
    } else {
      workspace.path = targetPath;
    }
    registry.tables.workspaces[id] = workspace;
    registry.global.workspaceIds.push(id);
  }
  return { ok: errors.length === 0, errors: errors, registry: registry };
}

// ── 全新实例判定（输入为已采集的只读状态）──────────────────────────────────

/**
 * 判定目标是否为“可恢复的全新实例”。
 *
 * 关键背景：DSHM 在完全空白时可能由系统自动创建一个**默认工作区**，
 * 因此 initialized=true + 1 个工作区不一定是用户数据。本函数只允许严格可识别的
 * “系统自动创建的空白默认工作区”进入全新实例兼容范围：
 *   - 没有任何 stored session；
 *   - archivedSessionIds / pinnedSessionIds 都为空；
 *   - 只有一条 workspace 记录，且正是 global.defaultWorkspaceId 指向的默认工作区；
 *   - 该记录 sessionIds 为空；
 *   - path 与 Host 当前默认工作区路径一致；
 *   - 没有 pendingMutation / 无法解释的额外记录。
 * 结构无法确认时继续拒绝并给出原因（不得把“所有空工作区”都算全新）。
 *
 * state = {
 *   workspaceJsonExists: boolean,
 *   initialized: boolean,
 *   workspaceIds: string[],
 *   defaultWorkspaceId: string|null,
 *   archivedSessionIds: string[],
 *   pinnedSessionIds: string[],
 *   storedSessionCount: number,
 *   hostDefaultWorkspacePath: string|null,
 *   workspaces: { <id>: { path, resourcePaths, title, sessionIds, createdAt, updatedAt } },
 *   environmentCount: number,
 *   hasExtraTables: boolean,
 *   hasPendingMutation: boolean,
 * }
 */
export function assessFreshTarget(state) {
  var reasons = [];
  function indeterminate(reason, includeRegistryErrors) {
    var details = includeRegistryErrors && Array.isArray(state.registryErrors) ? state.registryErrors.slice(0, 5) : [];
    return { fresh: false, indeterminate: true, reasons: [reason].concat(details) };
  }
  if (!isObject(state)) return indeterminate("无法读取目标状态");
  // 读取/JSON 状态与 schema 识别分别检查；任一缺乏证据都拒绝。
  if (state.registryReadKnown === false) {
    return indeterminate("workspace.json 无法确认读取或解析结果（fail closed）", true);
  }
  if (state.workspaceJsonExists === true && state.registryValid !== true) {
    return indeterminate("workspace.json 结构无法安全校验（fail closed）", true);
  }
  if (state.sessionScanKnown === false || (typeof state.sessionStrictErrors === "number" && state.sessionStrictErrors > 0)) {
    return indeterminate(state.unknownReason || "会话目录无法完整盘点或存在不支持的会话工件（fail closed）");
  }
  if (state.targetKnown === false) {
    return indeterminate(state.unknownReason || "目标状态无法确认（fail closed）");
  }
  var stored = typeof state.storedSessionCount === "number" ? state.storedSessionCount : 0;
  var archived = Array.isArray(state.archivedSessionIds) ? state.archivedSessionIds : [];
  var pinned = Array.isArray(state.pinnedSessionIds) ? state.pinnedSessionIds : [];
  var workspaceIds = Array.isArray(state.workspaceIds) ? state.workspaceIds : [];
  var workspaces = isObject(state.workspaces) ? state.workspaces : {};
  var tableIds = Object.keys(workspaces);
  var defaultId = typeof state.defaultWorkspaceId === "string" ? state.defaultWorkspaceId : null;
  var hostPath = typeof state.hostDefaultWorkspacePath === "string" ? normalizePosixPath(state.hostDefaultWorkspacePath) : null;

  if (!state.workspaceJsonExists) {
    if (stored > 0) return { fresh: false, reasons: ["目标实例已有 " + stored + " 个会话记录"] };
    if (archived.length > 0) return { fresh: false, reasons: ["目标实例已有归档会话"] };
    if (pinned.length > 0) return { fresh: false, reasons: ["目标实例已有置顶会话"] };
    return { fresh: true, reasons: ["workspace.json 不存在，且无会话/归档/置顶数据"] };
  }

  if (stored > 0) reasons.push("目标实例已有 " + stored + " 个会话记录");
  if (archived.length > 0) reasons.push("目标实例已有归档会话（" + archived.length + " 条）");
  if (pinned.length > 0) reasons.push("目标实例已有置顶会话（" + pinned.length + " 条）");
  if (state.hasPendingMutation === true) reasons.push("工作区注册表存在未完成的 mutation 标记");
  if (reasons.length > 0) return { fresh: false, reasons: reasons };
  if (state.hasExtraTables === true) return indeterminate("工作区注册表含未识别的额外表，无法确认目标为空");
  if (state.environmentCount > tableIds.length) return { fresh: false, reasons: ["目标工作区注册表含额外环境记录"] };

  if (state.initialized !== true) {
    if (workspaceIds.length === 0 && tableIds.length === 0 && !defaultId) {
      return { fresh: true, reasons: ["注册表未初始化且没有任何工作区记录"] };
    }
    return indeterminate("注册表未初始化但含工作区记录或默认工作区历史标记");
  }

  if (workspaceIds.length === 0 && tableIds.length === 0) {
    if (defaultId) return { fresh: false, reasons: ["注册表仍保留已使用过的默认工作区标记"] };
    return { fresh: true, reasons: ["注册表已初始化但没有任何工作区记录"] };
  }

  // 只允许：恰好一条记录，且是系统默认空白工作区
  if (workspaceIds.length > 1 || tableIds.length > 1) return { fresh: false, reasons: ["目标实例含多个工作区记录"] };
  if (workspaceIds.length !== 1 || tableIds.length !== 1) return indeterminate("工作区表记录数与 workspaceIds 不一致");

  var onlyId = workspaceIds[0];
  var record = workspaces[onlyId];
  if (!Object.prototype.hasOwnProperty.call(workspaces, onlyId) || !isObject(record)) return indeterminate("默认工作区记录缺失或结构非法");
  if (defaultId !== onlyId) {
    return { fresh: false, reasons: ["唯一工作区不是 defaultWorkspaceId 指向的默认工作区"] };
  }
  if (Array.isArray(record.resourcePaths) && record.resourcePaths.length > 1) {
    return { fresh: false, reasons: ["默认工作区还包含额外目录资源"] };
  }
  if (!Array.isArray(record.sessionIds)) return indeterminate("默认工作区 sessionIds 结构非法，无法确认是否为空");
  if (record.sessionIds.length > 0) {
    return { fresh: false, reasons: ["默认工作区已包含 " + record.sessionIds.length + " 个会话 ID"] };
  }
  if (!hostPath) {
    return indeterminate("无法取得 Host 当前默认工作区路径");
  }
  var recordPath = typeof record.path === "string" ? normalizePosixPath(record.path) : null;
  if (!recordPath) return indeterminate("无法核实默认工作区的实际目录");
  if (recordPath !== hostPath) {
    return { fresh: false, reasons: ["默认工作区 path 与 Host 当前默认工作区不一致"] };
  }
  return {
    fresh: true,
    reasons: ["只有系统默认空白工作区，无会话/归档/置顶/额外记录"],
    defaultWorkspaceOnly: true,
  };
}

// ── 文件名/展示辅助 ────────────────────────────────────────────────────────

export function backupFileName(kind, date, randomSuffix, subtype) {
  var safeKind = BACKUP_KINDS.indexOf(kind) === -1 ? "manual" : kind;
  var d = date instanceof Date ? date : new Date();
  var pad = function (n) { return (n < 10 ? "0" : "") + String(n); };
  var stamp = String(d.getUTCFullYear()) + pad(d.getUTCMonth() + 1) + pad(d.getUTCDate()) + "-" + pad(d.getUTCHours()) + pad(d.getUTCMinutes()) + pad(d.getUTCSeconds());
  var rand = typeof randomSuffix === "string" ? randomSuffix.replace(/[^a-z0-9]/gi, "").slice(0, 8) : "00000000";
  // 增量基线文件名在 baseline 后加 "-inc"（仍保持四类顶层后缀）：例如
  // dshm-backup-baseline-inc-20261219-101500-ab12cd34.zip
  var incremental = safeKind === "baseline" && subtype === "incremental";
  return "dshm-backup-" + safeKind + (incremental ? "-inc" : "") + "-" + stamp + "-" + rand + ".zip";
}

// r19.7：自动清理只承认本插件严格命名规则的备份文件。
// 旧实现把无法识别的 ZIP 也默认当成 manual 展示，若清理据此删除会误删用户文件。
// r19.15：baseline 允许可选 "-inc"（增量基线）；其他三类仍只允许全量文件名。
export const BACKUP_FILE_NAME_PATTERN = /^dshm-backup-(manual|baseline|emergency|pre-restore)(-inc)?-\d{8}-\d{6}-[a-z0-9]{8}\.zip$/;

export function parseBackupFileName(name) {
  if (typeof name !== "string") return null;
  var match = BACKUP_FILE_NAME_PATTERN.exec(name);
  if (!match) return null;
  var incremental = match[2] === "-inc";
  if (incremental && match[1] !== "baseline") return null;
  return { kind: match[1], subtype: incremental ? "incremental" : "full", incremental: incremental };
}

export function isRecognizedBackupFileName(name) {
  return parseBackupFileName(name) !== null;
}

export function formatBytes(n) {
  if (typeof n !== "number" || !isFinite(n) || n < 0) return "未知";
  if (n < 1024) return n + " B";
  var units = ["KB", "MB", "GB", "TB"];
  var value = n;
  var unit = "";
  for (var i = 0; i < units.length; i += 1) {
    value = value / 1024;
    unit = units[i];
    if (value < 1024) break;
  }
  return (Math.round(value * 10) / 10) + " " + unit;
}

/** 供宿主把绝对路径映射到默认导出目录下的恢复子目录。 */
export function fallbackRestorePath(sourcePath, fallbackBase, usedPaths) {
  if (!isAbsolutePosixPath(sourcePath) || !isAbsolutePosixPath(fallbackBase)) return null;
  var base = normalizePosixPath(fallbackBase);
  if (base === null) return null;
  var raw = sourcePath.split("/").pop() || "workspace";
  var safe = raw.replace(/[^A-Za-z0-9._\u4e00-\u9fff-]/g, "_").slice(0, 60) || "workspace";
  var candidate = base + "/" + safe;
  var n = 2;
  var list = Array.isArray(usedPaths) ? usedPaths : [];
  while (list.indexOf(candidate) !== -1) {
    candidate = base + "/" + safe + "-" + n;
    n += 1;
  }
  return candidate;
}

// ── r19.17：链目录索引（chain-dir-v1）纯规则校验 ───────────────────────────
// 索引是提交记录，不是健康证明；实际健康仍由 ZIP/manifest/sidecar/链校验决定。
// 只允许相对裸文件名，不含任何绝对路径/目录分隔符；字段严格白名单。
const CHAIN_INDEX_TOP_KEYS = [
  "chainBytes", "chainFingerprint", "chainId", "createdAt", "formatVersion", "head",
  "kind", "layout", "members", "schemaVersion", "updatedAt",
];
const CHAIN_INDEX_MEMBER_KEYS = ["createdAt", "index", "manifestSha", "name", "sha256", "size", "subtype"];
const CHAIN_INDEX_HEAD_KEYS = ["index", "name", "sha256"];
const CHAIN_INDEX_HEX64 = /^[0-9a-f]{64}$/;
const CHAIN_INDEX_ID = /^[0-9a-f]{16,64}$/;
const CHAIN_INDEX_MAX_MEMBERS = 5000;

function chainIndexKeysEqual(keys, expected) {
  if (!Array.isArray(keys)) return false;
  var sorted = keys.slice().sort();
  if (sorted.length !== expected.length) return false;
  for (var i = 0; i < sorted.length; i += 1) {
    if (sorted[i] !== expected[i]) return false;
  }
  return true;
}

export function validateChainIndex(index, expectedChainId) {
  var errors = [];
  function pushError(message) { errors.push(message); }
  if (!index || typeof index !== "object" || Array.isArray(index)) {
    return { ok: false, errors: ["链索引不是对象"] };
  }
  if (!chainIndexKeysEqual(Object.keys(index), CHAIN_INDEX_TOP_KEYS)) pushError("链索引顶层字段不在白名单");
  if (index.schemaVersion !== 1) pushError("链索引 schemaVersion 必须为 1");
  if (index.layout !== "chain-dir-v1") pushError("链索引 layout 必须为 chain-dir-v1");
  if (typeof index.chainId !== "string" || !CHAIN_INDEX_ID.test(index.chainId)) pushError("链索引 chainId 非法");
  if (expectedChainId !== undefined && index.chainId !== expectedChainId) pushError("链索引 chainId 与目录名不一致");
  if (index.kind !== "baseline") pushError("链索引 kind 必须为 baseline");
  if (index.formatVersion !== BACKUP_FORMAT_VERSION) pushError("链索引 formatVersion 必须为 " + BACKUP_FORMAT_VERSION);
  if (typeof index.createdAt !== "string" || !isFinite(Date.parse(index.createdAt))) pushError("链索引 createdAt 非法");
  if (typeof index.updatedAt !== "string" || !isFinite(Date.parse(index.updatedAt))) pushError("链索引 updatedAt 非法");
  if (typeof index.chainFingerprint !== "string" || !CHAIN_INDEX_HEX64.test(index.chainFingerprint)) pushError("链索引 chainFingerprint 非法");
  if (!Number.isSafeInteger(index.chainBytes) || index.chainBytes < 0) pushError("链索引 chainBytes 非法");
  var members = index.members;
  if (!Array.isArray(members) || members.length === 0 || members.length > CHAIN_INDEX_MAX_MEMBERS) {
    pushError("链索引 members 必须是非空数组且不超过 " + CHAIN_INDEX_MAX_MEMBERS + " 项");
    members = [];
  }
  var seenNames = {};
  var sumBytes = 0;
  for (var i = 0; i < members.length; i += 1) {
    var m = members[i];
    var label = "成员 #" + i;
    if (!m || typeof m !== "object" || Array.isArray(m)) {
      pushError(label + " 不是对象");
      continue;
    }
    if (!chainIndexKeysEqual(Object.keys(m), CHAIN_INDEX_MEMBER_KEYS)) pushError(label + " 字段不在白名单");
    if (m.index !== i) pushError(label + " index 必须为 " + i);
    var parsedName = typeof m.name === "string" ? parseBackupFileName(m.name) : null;
    if (!parsedName || parsedName.kind !== "baseline") {
      pushError(label + " 文件名不是合法基线备份名");
    } else {
      var expectSubtype = i === 0 ? "full" : "incremental";
      if (m.subtype !== expectSubtype || parsedName.subtype !== expectSubtype) pushError(label + " subtype 与成员位置/文件名不一致");
    }
    if (typeof m.name === "string") {
      if (seenNames[m.name]) pushError(label + " 文件名重复：" + m.name);
      seenNames[m.name] = true;
      if (m.name.indexOf("/") !== -1 || m.name.indexOf("\\") !== -1 || m.name === "." || m.name === "..") pushError(label + " 文件名不得含路径");
    }
    if (!Number.isSafeInteger(m.size) || m.size < 0) pushError(label + " size 非法");
    else sumBytes += m.size;
    if (typeof m.sha256 !== "string" || !CHAIN_INDEX_HEX64.test(m.sha256)) pushError(label + " sha256 非法");
    if (typeof m.manifestSha !== "string" || !CHAIN_INDEX_HEX64.test(m.manifestSha)) pushError(label + " manifestSha 非法");
    if (typeof m.createdAt !== "string" || !isFinite(Date.parse(m.createdAt))) pushError(label + " createdAt 非法");
  }
  if (Number.isSafeInteger(index.chainBytes) && index.chainBytes !== sumBytes) pushError("链索引 chainBytes 与成员大小之和不一致");
  var head = index.head;
  if (!head || typeof head !== "object" || Array.isArray(head)) {
    pushError("链索引 head 缺失或非法");
  } else {
    if (!chainIndexKeysEqual(Object.keys(head), CHAIN_INDEX_HEAD_KEYS)) pushError("链索引 head 字段不在白名单");
    var last = members.length > 0 ? members[members.length - 1] : null;
    if (!last || head.index !== last.index || head.name !== last.name || head.sha256 !== last.sha256) {
      pushError("链索引 head 与最后一个成员不一致");
    }
  }
  return { ok: errors.length === 0, errors: errors };
}
