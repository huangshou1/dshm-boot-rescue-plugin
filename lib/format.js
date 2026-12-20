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
export const WORKSPACE_DOMAIN_VERSION = 2;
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
    if (source.workspaceDomainVersion !== WORKSPACE_DOMAIN_VERSION) pushError(errors, "bad-source-workspaceDomainVersion");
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
// 在下发的启动图中消失，就构成可复核的启动图篡改证据；不依赖插件 id 白名单。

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
    if (!Array.isArray(parsed.entries) || !Array.isArray(parsed.batches)) continue;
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
export function bootGraphRowPackages(url) {
  var packages = [];
  function add(name) {
    if (typeof name === "string" && name.length > 0 && packages.indexOf(name) === -1) packages.push(name);
  }
  if (typeof url !== "string" || url.length === 0) return packages;
  var value = url.trim();
  if (!value) return packages;
  var comboIndex = value.indexOf("??");
  if (comboIndex !== -1) {
    var rest = value.slice(comboIndex + 2);
    var stop = rest.search(/[&#]/);
    if (stop !== -1) rest = rest.slice(0, stop);
    var parts = rest.split(",");
    for (var i = 0; i < parts.length; i += 1) {
      var resource = parts[i].trim();
      if (!resource) continue;
      try {
        resource = decodeURIComponent(resource);
      } catch (_) {
        // 保留原始值继续匹配
      }
      var match = /^(@[^/]+\/[^/]+|[^/]+)\/client\.js(?:\.map)?$/.exec(resource);
      if (match) add(match[1]);
    }
    return packages;
  }
  var direct = /\/plugins\/(@[^/?#]+\/[^/?#]+|[^@/?#][^/?#]*)\//.exec("/" + value.replace(/^\/+/, ""));
  if (direct) add(direct[1]);
  return packages;
}

/**
 * 比较原始启动图（宿主 clientModules 组合结果，只读）与实际下发启动图（index.html 中）。
 * 只输出可复核的结构证据：
 *   · 某行 URL 引用的包与该行自身 id 不一致 → 重定向证据；
 *   · 原始启动图中的非核心插件行在下发启动图缺失，且同一次响应存在重定向证据 → 行移除证据。
 * 正常插件在正常启动图中两者一致，不会进入 implicated。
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
      implicated: [],
    };
  }
  var servedRows = {};
  var servedOrder = [];
  var invalidRows = 0;
  for (var si = 0; si < servedEntries.length; si += 1) {
    var servedRow = servedEntries[si];
    if (!isObject(servedRow) || typeof servedRow.id !== "string" || servedRow.id.length === 0) {
      invalidRows += 1;
      continue;
    }
    servedRows[servedRow.id] = { id: servedRow.id, url: typeof servedRow.url === "string" ? servedRow.url : "" };
    if (servedOrder.indexOf(servedRow.id) === -1) servedOrder.push(servedRow.id);
  }
  var pristineAvailable = !!(pristineGraph && Array.isArray(pristineGraph.entries));
  var pristineRows = {};
  var pristineOrder = [];
  if (pristineAvailable) {
    for (var pi = 0; pi < pristineGraph.entries.length; pi += 1) {
      var pristineRow = pristineGraph.entries[pi];
      if (!isObject(pristineRow) || typeof pristineRow.id !== "string" || pristineRow.id.length === 0) continue;
      pristineRows[pristineRow.id] = { id: pristineRow.id, url: typeof pristineRow.url === "string" ? pristineRow.url : "" };
      if (pristineOrder.indexOf(pristineRow.id) === -1) pristineOrder.push(pristineRow.id);
    }
  }
  var redirects = [];
  var redirectByTarget = {};
  var unparsedUrlRows = [];
  var changedRows = [];
  var coreRedirectCount = 0;
  for (var oi = 0; oi < servedOrder.length; oi += 1) {
    var row = servedRows[servedOrder[oi]];
    var rowPackages = bootGraphRowPackages(row.url);
    if (rowPackages.length === 0) {
      if (row.url) unparsedUrlRows.push(row.id);
      continue;
    }
    var pristineUrl = pristineAvailable && pristineRows[row.id] ? pristineRows[row.id].url : null;
    if (pristineUrl !== null && pristineUrl !== row.url) {
      changedRows.push({ id: row.id, beforeUrl: shortDiagnosticText(pristineUrl, 200), afterUrl: shortDiagnosticText(row.url, 200) });
    }
    if (rowPackages.indexOf(row.id) !== -1) continue;
    var culpritPackages = rowPackages.filter(function (item) { return item !== row.id; });
    if (culpritPackages.length === 0) continue;
    var coreCulprits = culpritPackages.filter(isCoreClientPackage);
    var pluginCulprits = culpritPackages.filter(function (item) { return !isCoreClientPackage(item); });
    if (coreCulprits.length > 0) coreRedirectCount += 1;
    var redirect = {
      targetId: row.id,
      targetUrl: shortDiagnosticText(row.url, 240),
      packages: rowPackages.slice(0, 20),
      culpritPackages: pluginCulprits.slice(0, 20),
      coreCulpritPackages: coreCulprits.slice(0, 20),
      pristineUrl: pristineUrl === null ? null : shortDiagnosticText(pristineUrl, 240),
    };
    redirects.push(redirect);
    if (!redirectByTarget[row.id]) redirectByTarget[row.id] = redirect;
  }
  var missingRows = [];
  if (pristineAvailable) {
    for (var mi = 0; mi < pristineOrder.length; mi += 1) {
      var missingId = pristineOrder[mi];
      if (Object.prototype.hasOwnProperty.call(servedRows, missingId)) continue;
      var missingRow = pristineRows[missingId];
      missingRows.push({
        id: missingId,
        url: shortDiagnosticText(missingRow.url, 200),
        packages: bootGraphRowPackages(missingRow.url).slice(0, 20),
      });
    }
  }
  var pluginTamperDetected = redirects.some(function (item) { return item.culpritPackages.length > 0; });
  var implicatedMap = {};
  function ensureImplicated(pluginId) {
    if (!Object.prototype.hasOwnProperty.call(implicatedMap, pluginId)) {
      implicatedMap[pluginId] = {
        pluginId: pluginId,
        redirectTargets: [],
        missingRow: false,
        items: [],
      };
    }
    return implicatedMap[pluginId];
  }
  function addItem(entry, item) {
    for (var i = 0; i < entry.items.length; i += 1) {
      var existing = entry.items[i];
      if (existing.category === item.category && existing.source === item.source && existing.evidence === item.evidence) return;
    }
    entry.items.push(item);
  }
  for (var ri = 0; ri < redirects.length; ri += 1) {
    var redirectItem = redirects[ri];
    for (var ci = 0; ci < redirectItem.culpritPackages.length; ci += 1) {
      var culprit = redirectItem.culpritPackages[ci];
      var entry = ensureImplicated(culprit);
      if (entry.redirectTargets.indexOf(redirectItem.targetId) === -1) entry.redirectTargets.push(redirectItem.targetId);
      var pristineNote = redirectItem.pristineUrl
        ? "原始启动图中该条目的脚本地址：" + redirectItem.pristineUrl + "。"
        : "";
      addItem(entry, {
        category: "boot-graph-redirect",
        label: "启动图篡改：内置/必需客户端条目被重定向到该插件",
        source: pristineAvailable ? "served-index-html+clientModules.graph" : "served-index-html",
        evidence: "本次页面下发的启动图把条目 “" + redirectItem.targetId + "” 的客户端脚本地址指向了插件包 “" + culprit + "” 的 bundle（" + redirectItem.packages.join("、") + "）；该地址与条目自身 id 不一致。" + pristineNote,
        action: "保持停用并建议卸载该插件；冷重启后确认启动图恢复。",
      });
    }
  }
  if (pluginTamperDetected) {
    for (var mri = 0; mri < missingRows.length; mri += 1) {
      var missing = missingRows[mri];
      if (isCoreClientPackage(missing.id)) continue;
      if (protectedIds.indexOf(missing.id) !== -1) continue;
      if (Object.prototype.hasOwnProperty.call(implicatedMap, missing.id)) continue;
      var missingEntry = ensureImplicated(missing.id);
      missingEntry.missingRow = true;
      addItem(missingEntry, {
        category: "boot-graph-row-removed",
        label: "启动图篡改：该插件客户端行被从本次启动图移除",
        source: pristineAvailable ? "served-index-html+clientModules.graph" : "served-index-html",
        evidence: "原始启动图包含该插件的客户端行 “" + missing.id + "”（bundle=" + (missing.packages.join("、") || missing.url || "未知") + "），但实际下发的启动图缺少该行；同一次响应中另有一个条目被重定向到第三方插件 bundle。",
        action: "保持停用并建议卸载该插件；冷重启后确认启动图恢复。",
      });
    }
  }
  var implicated = [];
  var implicatedIds = Object.keys(implicatedMap).sort();
  for (var ii = 0; ii < implicatedIds.length; ii += 1) {
    var implicatedEntry = implicatedMap[implicatedIds[ii]];
    implicatedEntry.redirectTargets.sort();
    implicatedEntry.items.sort(function (a, b) {
      var ka = a.category + "\u0000" + a.source + "\u0000" + a.evidence;
      var kb = b.category + "\u0000" + b.source + "\u0000" + b.evidence;
      return ka < kb ? -1 : ka > kb ? 1 : 0;
    });
    implicated.push(implicatedEntry);
  }
  return {
    ok: true,
    tamperDetected: redirects.length > 0,
    pluginTamperDetected: pluginTamperDetected,
    pristineAvailable: pristineAvailable,
    servedRowCount: servedOrder.length,
    pristineRowCount: pristineAvailable ? pristineOrder.length : 0,
    invalidRowCount: invalidRows,
    unparsedUrlRows: unparsedUrlRows.slice(0, 30),
    redirectCount: redirects.length,
    coreRedirectCount: coreRedirectCount,
    missingRowCount: missingRows.length,
    changedRowCount: changedRows.length,
    redirects: redirects.slice(0, 20),
    missingRows: missingRows.slice(0, 50),
    changedRows: changedRows.slice(0, 20),
    implicated: implicated.slice(0, 30),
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
  if (fault.schemaVersion !== 1) errors.push("bad-faultEvidence-schemaVersion");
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

export function validateWorkspaceRegistry(registry) {
  var errors = [];
  if (!isObject(registry)) return { ok: false, errors: ["registry-not-object"] };
  if (!isObject(registry.unit) || registry.unit.name !== "workspace" || registry.unit.version !== WORKSPACE_DOMAIN_VERSION) {
    pushError(errors, "bad-unit");
  }
  var global = registry.global;
  if (!isObject(global)) {
    pushError(errors, "bad-global");
  } else {
    if (!Array.isArray(global.workspaceIds)) pushError(errors, "bad-workspaceIds");
    if (!Array.isArray(global.archivedSessionIds)) pushError(errors, "bad-archivedSessionIds");
    if (!Array.isArray(global.pinnedSessionIds)) pushError(errors, "bad-pinnedSessionIds");
  }
  if (!isObject(registry.tables) || !isObject(registry.tables.workspaces)) {
    pushError(errors, "bad-tables");
  }
  return { ok: errors.length === 0, errors: errors };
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
  var targetSeen = {};
  var table = clone.tables.workspaces;
  for (var id in table) {
    if (!Object.prototype.hasOwnProperty.call(table, id)) continue;
    var record = table[id];
    if (!isObject(record)) { pushError(errors, "bad-record", id); continue; }
    var oldPath = record.path;
    var newPath = oldToNew[oldPath];
    if (newPath === undefined) {
      var remapped = remapPathByPrefix(oldPath, mapping);
      if (remapped === null) { pushError(errors, "unmapped-workspace-path", oldPath); continue; }
      newPath = remapped;
    }
    if (targetSeen[newPath]) pushError(errors, "duplicate-workspace-target", newPath);
    targetSeen[newPath] = true;
    record.path = newPath;
    if (!Array.isArray(record.sessionIds)) record.sessionIds = [];
  }
  var global = clone.global;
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
  var skipped = {};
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
    clone.global.archivedSessionIds = filterIds(clone.global.archivedSessionIds);
    clone.global.pinnedSessionIds = filterIds(clone.global.pinnedSessionIds);
  }
  return clone;
}

/** 无 workspace.json 备份时的兜底：从 manifest.workspaces 构造注册表。 */
export function buildWorkspaceRegistryFromManifest(manifest, mapping, makeId) {
  var errors = [];
  var idToPath = mappingIndex(mapping);
  var registry = {
    unit: { name: "workspace", version: WORKSPACE_DOMAIN_VERSION },
    global: { initialized: true, workspaceIds: [], archivedSessionIds: [], pinnedSessionIds: [] },
    tables: { workspaces: {} },
  };
  var usedIds = {};
  for (var i = 0; i < manifest.contents.workspaces.length; i += 1) {
    var ws = manifest.contents.workspaces[i];
    var targetPath = idToPath[ws.path];
    if (targetPath === undefined) targetPath = remapPathByPrefix(ws.path, mapping);
    if (targetPath === null) { pushError(errors, "unmapped-workspace-path", ws.path); continue; }
    var id = typeof makeId === "function" ? makeId() : "ws-" + i;
    while (usedIds[id]) id = typeof makeId === "function" ? makeId() : "ws-" + i + "-" + Object.keys(usedIds).length;
    usedIds[id] = true;
    registry.tables.workspaces[id] = {
      path: targetPath,
      title: typeof ws.title === "string" && ws.title.length > 0 ? ws.title : targetPath.split("/").pop(),
      sessionIds: Array.isArray(ws.sessionIds) ? ws.sessionIds.slice() : [],
      createdAt: typeof ws.createdAt === "string" ? ws.createdAt : new Date(0).toISOString(),
      updatedAt: typeof ws.updatedAt === "string" ? ws.updatedAt : new Date(0).toISOString(),
    };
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
 *   workspaces: { <id>: { path, title, sessionIds, createdAt, updatedAt } },
 *   hasPendingMutation: boolean,
 * }
 */
export function assessFreshTarget(state) {
  var reasons = [];
  if (!isObject(state)) return { fresh: false, reasons: ["无法读取目标状态"] };
  // 严格 fail closed：未知状态不得按“全新实例”处理。
  if (state.targetKnown === false) {
    return { fresh: false, reasons: [typeof state.unknownReason === "string" && state.unknownReason.length > 0 ? state.unknownReason : "目标状态无法确认（fail closed），拒绝按全新实例处理"] };
  }
  if (state.registryReadKnown === false) {
    return { fresh: false, reasons: ["workspace.json 读取状态未知（fail closed），拒绝按全新实例处理"].concat(Array.isArray(state.registryErrors) ? state.registryErrors : []) };
  }
  if (state.sessionScanKnown === false) {
    return { fresh: false, reasons: ["会话目录无法完整盘点（fail closed），拒绝按全新实例处理"] };
  }
  if (typeof state.sessionStrictErrors === "number" && state.sessionStrictErrors > 0) {
    return { fresh: false, reasons: ["会话目录存在无法识别/不支持的工件或读取失败（fail closed），拒绝按全新实例处理"] };
  }
  if (state.workspaceJsonExists === true && state.registryValid !== true) {
    return { fresh: false, reasons: ["workspace.json 存在但无法完整校验（fail closed），拒绝按全新实例处理"].concat(Array.isArray(state.registryErrors) ? state.registryErrors : []) };
  }
  var stored = typeof state.storedSessionCount === "number" ? state.storedSessionCount : 0;
  var archived = Array.isArray(state.archivedSessionIds) ? state.archivedSessionIds : [];
  var pinned = Array.isArray(state.pinnedSessionIds) ? state.pinnedSessionIds : [];
  var workspaceIds = Array.isArray(state.workspaceIds) ? state.workspaceIds : [];
  var workspaces = isObject(state.workspaces) ? state.workspaces : {};
  var tableIds = Object.keys(workspaces);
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

  if (state.initialized !== true) {
    if (reasons.length === 0 && workspaceIds.length === 0 && tableIds.length === 0) {
      return { fresh: true, reasons: ["注册表未初始化且没有任何工作区记录"] };
    }
    reasons.push("注册表 initialized 不为 true 但存在记录，无法确认是全新实例");
    return { fresh: false, reasons: reasons };
  }

  if (workspaceIds.length === 0 && tableIds.length === 0) {
    if (reasons.length === 0) return { fresh: true, reasons: ["注册表已初始化但没有任何工作区记录"] };
    return { fresh: false, reasons: reasons };
  }

  // 只允许：恰好一条记录，且是系统默认空白工作区
  if (workspaceIds.length !== 1) reasons.push("存在多个工作区记录（" + workspaceIds.length + " 个），拒绝按全新实例处理");
  if (tableIds.length !== 1) reasons.push("工作区表记录数与 workspaceIds 不一致（表 " + tableIds.length + " 条）");
  if (reasons.length > 0) return { fresh: false, reasons: reasons };

  var onlyId = workspaceIds[0];
  var record = workspaces[onlyId];
  if (!isObject(record)) return { fresh: false, reasons: ["默认工作区记录缺失或结构非法"] };
  var defaultId = typeof state.defaultWorkspaceId === "string" ? state.defaultWorkspaceId : null;
  if (!defaultId) {
    return { fresh: false, reasons: ["无法确认 global.defaultWorkspaceId，拒绝按全新实例处理"] };
  }
  if (defaultId !== onlyId) {
    return { fresh: false, reasons: ["唯一工作区不是 defaultWorkspaceId 指向的默认工作区"] };
  }
  if (!hostPath) {
    return { fresh: false, reasons: ["无法取得 Host 当前默认工作区路径，拒绝按全新实例处理"] };
  }
  var recordPath = typeof record.path === "string" ? normalizePosixPath(record.path) : null;
  if (!recordPath) return { fresh: false, reasons: ["默认工作区 path 不是合法绝对路径"] };
  if (recordPath !== hostPath) {
    return { fresh: false, reasons: ["默认工作区 path 与 Host 当前默认工作区不一致：" + recordPath + " ≠ " + hostPath] };
  }
  if (!Array.isArray(record.sessionIds)) {
    return { fresh: false, reasons: ["默认工作区 sessionIds 结构非法，无法确认是否为空"] };
  }
  if (record.sessionIds.length > 0) {
    return { fresh: false, reasons: ["默认工作区已包含 " + record.sessionIds.length + " 个会话 ID"] };
  }
  return {
    fresh: true,
    reasons: ["只有系统默认空白工作区（" + onlyId + "），无会话/归档/置顶/额外记录"],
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
