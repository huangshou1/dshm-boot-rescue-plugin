// dshm-boot-rescue v1.8.3 — r19.28 Host 救援与恢复 P0 候选。
//
// DSHM（鸿蒙端 DeepSeek Harness）的 Web UI 启动门要求「profile 里所有 loader 条目
// 都激活」。只要有一个 client 条目 pending（常见于某插件在等一个不存在的服务），
// 整个页面就只剩 “Failed to load plugins”，而插件管理页本身也在这张页面里 ——
// 用户没有任何恢复入口。
//
// 本插件不依赖正常的客户端插件加载链：宿主把一段很小的救援脚本通过
// webServer.tapIndex 注入 index.html，脚本在失败页上挂出「启动恢复中心」，
// 把肇事插件的行 id 写入 DSHM 的持久启停文件 `.dshm-plugin-rows.yml`
// （profile 每次启动按「种子 + 用户行」重拼 cordis.patch.yml）。本插件默认通过 rows
// 写入停用方案；写入后必须冷重启，并在重启后只读确认是否生效。
//
// 平台约束（DSHM 真机，务必保持）：
//   · 纯宿主插件、零依赖、只用 Node 内置模块；
//   · 禁止子进程模块、WASM、后台线程（端侧 --jitless，且平台不允许创建进程）；
//   · 禁止静态 inject 声明（会因缺服务进入 pending）：webServer/loader 一律
//     ctx.get 并判空，
//     拿不到只写日志降级，绝不进入 pending（那正是本插件要救的故障模式）；
//   · 所有文件读写只能在 $DSH_HOME / $DSHM_HOME 内。

import { readFile, writeFile, rename, unlink, copyFile, stat, readdir, mkdir, lstat, open } from "node:fs/promises";
import { readFileSync, existsSync, statSync, readdirSync, appendFileSync, constants } from "node:fs";
import { createHash, randomUUID } from "node:crypto";
import { dirname, join, resolve, isAbsolute, relative } from "node:path";
import { fileURLToPath } from "node:url";
import * as fmt from "./format.js";

// ── 常量 ────────────────────────────────────────────────────────────────
const PACKAGE_NAME = "dshm-boot-rescue";
const SELF_ENTRY_ID = "dshm-boot-rescue";
const ROUTE_PATH = "/dshm-boot-rescue";
const ROWS_FILENAME = ".dshm-plugin-rows.yml";
const ROW_MARKER_PREFIX = "# [dshm-boot-rescue] disabled ";
const RESCUE_LEDGER_FILENAME = "rescue-disable-ledger.json";
const RESCUE_DISABLED_LINE = "  disabled: true";
const PATCH_MARKER_PREFIX = "# [dshm-boot-rescue] fallback-disabled ";
const FALLBACK_WARNING = "本次停用重启应用后失效，请进入系统后立即卸载肇事插件";
const RESCUE_MARKER = "dshm-boot-rescue-client";
const LOG_FILENAME = "dshm-boot-rescue.log";
const BACKUP_SUFFIX = ".dshm-boot-rescue.bak";
const MAX_BODY_BYTES = 32 * 1024;
const MAX_IDS = 32;
const MAX_ID_LENGTH = 200;
const MAX_ENTRIES = 400;
const MAX_ALIASES = 12;
const MAX_MUTATION_ATTEMPTS = 4;
const SERVICE_WAIT_MS = 1000;
const SERVICE_WAIT_TRIES = 30;
// r19.15 性能边界：救援首页先出基本框架/紧急备份/停用入口；重型诊断（已安装插件扫描、
// 启动图诊断、故障证据汇总）有界、可追踪，并以真实阶段状态展示“诊断中”。
const INSTALLED_SCAN_TTL_MS = 8000;
const INSTALLED_SCAN_STALE_MAX_MS = 120000;
const INSTALLED_SCAN_BUDGET_MS = 4000;
const INSTALLED_SCAN_DIAG_BUDGET_MS = 2500;
const INSTALLED_SCAN_QUICK_BUDGET_MS = 350;
const DIAGNOSIS_OVERALL_BUDGET_MS = 9000;
const BOOT_GRAPH_CACHE_TTL_MS = 60000;

export const name = "dshm-boot-rescue";
export const version = readVersion();
export const ROUTE = ROUTE_PATH;
export const ROWS_FILE_NAME = ROWS_FILENAME;
export const DISABLE_MARKER = ROW_MARKER_PREFIX;
export const FALLBACK_MARKER = PATCH_MARKER_PREFIX;
export const FALLBACK_MESSAGE = FALLBACK_WARNING;

const fileMutationQueues = new Map();
const installedScanCache = new Map();
const installedScanInFlight = new Map();

function readVersion() {
  try {
    const manifest = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
    return typeof manifest.version === "string" && manifest.version.length > 0 ? manifest.version : "0.0.0";
  } catch (_) {
    return "0.0.0";
  }
}

// ── 通用小工具 ──────────────────────────────────────────────────────────
function errText(error) {
  if (error === null || error === undefined) {
    return "unknown error";
  }
  if (typeof error === "string") {
    return error;
  }
  if (typeof error.message === "string" && error.message.length > 0) {
    return error.message;
  }
  try {
    return String(error);
  } catch (_) {
    return "unknown error";
  }
}

function errorWithStatus(statusCode, message, code) {
  const error = new Error(message);
  error.statusCode = statusCode;
  if (code) {
    error.code = code;
  }
  return error;
}

function sha256(text) {
  return createHash("sha256").update(String(text), "utf8").digest("hex");
}

function json(res, statusCode, value) {
  if (!res || res.writableEnded) {
    return;
  }
  if (typeof res.writeHead === "function") {
    res.writeHead(statusCode, {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
      "x-content-type-options": "nosniff",
    });
  }
  if (typeof res.end === "function") {
    res.end(JSON.stringify(value));
  }
}

function methodAllowed(req, res, expected) {
  if (req && req.method === expected) {
    return true;
  }
  if (res && typeof res.writeHead === "function") {
    res.writeHead(405, { allow: expected, "cache-control": "no-store" });
  }
  if (res && typeof res.end === "function") {
    res.end();
  }
  return false;
}

function isInside(parent, child) {
  try {
    const parentPath = resolve(String(parent || ""));
    const childPath = resolve(String(child || ""));
    const rel = relative(parentPath, childPath);
    if (rel === "") {
      return true;
    }
    return !rel.startsWith("..") && !isAbsolute(rel);
  } catch (_) {
    return false;
  }
}

function isProfileDirectory(dir) {
  try {
    const manifest = JSON.parse(readFileSync(join(dir, "package.json"), "utf8"));
    return !!(manifest && typeof manifest === "object" && manifest.dsh
      && typeof manifest.dsh === "object" && manifest.dsh.profile
      && typeof manifest.dsh.profile === "object");
  } catch (_) {
    return false;
  }
}

function readJsonSync(filename) {
  try {
    return JSON.parse(readFileSync(filename, "utf8"));
  } catch (_) {
    return null;
  }
}

// ── YAML 文本 / 标量 ────────────────────────────────────────────────────
function parseYamlScalar(source) {
  const raw = String(source === null || source === undefined ? "" : source).trim();
  if (!raw) {
    return null;
  }
  const commentOffset = raw.search(/\s+#/);
  const value = (commentOffset === -1 ? raw : raw.slice(0, commentOffset)).trim();
  if (!value) {
    return null;
  }
  if (value.startsWith('"')) {
    try {
      return JSON.parse(value);
    } catch (_) {
      return null;
    }
  }
  if (value.startsWith("'") && value.endsWith("'")) {
    return value.slice(1, -1).replace(/''/g, "'");
  }
  return value;
}

function yamlQuoteId(value) {
  const id = String(value === null || value === undefined ? "" : value);
  if (!id) {
    return id;
  }
  const needs = /^[@`*&!%#~|]/.test(id)
    || /[#]:\s/.test(id)
    || id !== id.trim()
    || /[@#]/.test(id);
  if (needs) {
    return "'" + id.replace(/'/g, "''") + "'";
  }
  return id;
}

function textFormat(text) {
  const source = String(text === null || text === undefined ? "" : text);
  const bom = source.startsWith("\uFEFF") ? "\uFEFF" : "";
  const body = bom ? source.slice(1) : source;
  const newline = body.indexOf("\r\n") !== -1 ? "\r\n" : "\n";
  return {
    bom,
    newline,
    body: body.replace(/\r\n/g, "\n").replace(/\r/g, "\n"),
  };
}

function encodeText(body, format) {
  return format.bom + String(body).replace(/\n/g, format.newline);
}

function isValidRowId(value) {
  return typeof value === "string"
    && value.length > 0
    && value.length <= MAX_ID_LENGTH
    && !/[\u0000-\u001f\u007f]/.test(value)
    && !/\s/.test(value);
}

// ── 用户行文件（.dshm-plugin-rows.yml）解析 ─────────────────────────────
// 只解读顶层 id 和直属 disabled；其它合法直属字段的子块不参与启停判断。
export function parseUserRows(text) {
  const format = textFormat(text);
  if (format.body.includes("\u0000")) return { ok: false, rows: [], format, issue: "contains NUL" };
  const lines = format.body.split("\n");
  const rows = [];
  let current = null;
  let skipChild = false;
  for (let index = 0; index < lines.length; index++) {
    const line = lines[index];
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) {
      continue;
    }
    if (skipChild && /^ {3}/.test(line)) continue;
    skipChild = false;
    const idMatch = /^-\s+id:\s*(.*)$/.exec(line);
    if (idMatch) {
      const id = parseYamlScalar(idMatch[1]);
      if (!isValidRowId(id)) {
        return { ok: false, rows: [], format, issue: "line " + String(index + 1) + ": invalid row id" };
      }
      current = { id, disabled: false, line: index, disabledLine: -1 };
      rows.push(current);
      continue;
    }
    const disabledMatch = /^ {2}disabled:(.*)$/.exec(line);
    if (disabledMatch) {
      const raw = disabledMatch[1].replace(/\s+#.*$/, "").trim();
      if (!current || current.disabledLine !== -1 || (raw !== "true" && raw !== "false")) {
        return { ok: false, rows: [], format, issue: "line " + String(index + 1) + ": invalid or duplicate disabled" };
      }
      current.disabled = raw === "true";
      current.disabledLine = index;
      continue;
    }
    if (current && /^ {2}[A-Za-z_][A-Za-z0-9_-]*:/.test(line)) {
      skipChild = true;
      continue;
    }
    return { ok: false, rows: [], format, issue: "line " + String(index + 1) + ": unsupported content" };
  }
  return { ok: true, rows, format, issue: "" };
}

function collectMarkers(body, markerPrefix) {
  const found = [];
  const lines = String(body || "").split("\n");
  for (let index = 0; index < lines.length; index++) {
    if (lines[index].indexOf(markerPrefix) === 0) {
      const id = lines[index].slice(markerPrefix.length).trim();
      if (id && found.indexOf(id) === -1) {
        found.push(id);
      }
    }
  }
  return found;
}

// 将本插件标记分为三类：活跃停用 / 已重新启用的遗留标记 / 无法安全识别的异常块。
// 只有精确三行块（标记 + 完全匹配的 id + 严格 true/false + 下一行不是缩进字段）
// 才进入 active/legacy；其余一律 anomaly，绝不猜测或改写。
export function classifyRescueMarkers(body, markerPrefix) {
  const prefix = typeof markerPrefix === "string" && markerPrefix.length > 0
    ? markerPrefix
    : ROW_MARKER_PREFIX;
  const lines = String(body === null || body === undefined ? "" : body).split("\n");
  const active = [];
  const legacy = [];
  const anomalies = [];

  // 先扫描全部原始标记行（不依赖结构校验），用于重复 id 判断。
  const occurrences = [];
  for (let index = 0; index < lines.length; index++) {
    const line = lines[index];
    if (line.indexOf(prefix) !== 0) {
      continue;
    }
    occurrences.push({ index, id: line.slice(prefix.length).trim() });
  }
  const counts = new Map();
  for (const occurrence of occurrences) {
    if (!occurrence.id) continue;
    counts.set(occurrence.id, (counts.get(occurrence.id) || 0) + 1);
  }

  for (const occurrence of occurrences) {
    const index = occurrence.index;
    const id = occurrence.id;
    // 重复判断只看原始 id，不看另一份是否结构合法；同一 id 全部 fail closed。
    if (id && (counts.get(id) || 0) > 1) {
      anomalies.push({ id, index, reason: "duplicate marker for id (" + counts.get(id) + " occurrences)" });
      continue;
    }
    const idLine = lines[index + 1] !== undefined ? lines[index + 1] : "";
    const disabledLine = lines[index + 2] !== undefined ? lines[index + 2] : "";
    const nextLine = lines[index + 3] !== undefined ? lines[index + 3] : "";
    const fail = function (reason) {
      anomalies.push({ id, index, reason });
    };
    if (!id || !isValidRowId(id)) {
      fail("invalid marker id");
      continue;
    }
    if (id.indexOf("@deepseek-ai/") === 0 || id === SELF_ENTRY_ID || id === PACKAGE_NAME) {
      fail("protected marker id");
      continue;
    }
    const idMatch = /^-\s+id:\s*(.*?)\s*$/.exec(idLine);
    const parsedId = idMatch ? parseYamlScalar(idMatch[1]) : null;
    if (!idMatch || parsedId !== id) {
      fail("marker id does not match next row");
      continue;
    }
    const disabledMatch = /^  disabled:\s*(true|false)\s*$/.exec(disabledLine);
    if (!disabledMatch) {
      fail("missing or invalid disabled line");
      continue;
    }
    if (nextLine && /^\s+\S/.test(nextLine)) {
      fail("extra indented field after marker block");
      continue;
    }
    const entry = { id, index, disabled: disabledMatch[1] === "true" };
    if (entry.disabled) active.push(entry);
    else legacy.push(entry);
  }

  anomalies.sort(function (left, right) { return left.index - right.index; });
  return { active, legacy, anomalies };
}

function buildDisableBlock(markerPrefix, id) {
  return markerPrefix + id + "\n- id: " + yamlQuoteId(id) + "\n  disabled: true";
}

// 把 ids 追加成带标记的禁用行；active 标记不重复写，disabled:false 的精确遗留块
// 复用同一块改为 true（不追加重复 id/标记）。异常块拒绝写入。
export function renderDisableRows(text, ids) {
  const source = String(text === null || text === undefined ? "" : text);
  const parsed = parseUserRows(source);
  if (!parsed.ok) {
    throw errorWithStatus(422, "用户行文件结构无法安全解析：" + parsed.issue, "rows-invalid");
  }
  const format = parsed.format;
  const classification = classifyRescueMarkers(format.body, ROW_MARKER_PREFIX);
  const activeIds = new Set(classification.active.map(function (entry) { return entry.id; }));
  const legacyById = new Map();
  for (const entry of classification.legacy) legacyById.set(entry.id, entry);
  const anomalyIds = new Set(classification.anomalies.map(function (entry) { return entry.id; }));
  const already = [];
  const added = [];
  const reactivated = [];
  const blocks = [];
  const lines = format.body.split("\n");
  const seenIds = new Set();
  let changed = false;
  // 普通用户行按 DSHM last-row-wins 计算有效状态：重复 id 取最后一行。
  const lastUserRowById = new Map();
  const lastUserRowLineById = new Map();
  for (const row of parsed.rows) {
    lastUserRowById.set(row.id, row);
    lastUserRowLineById.set(row.id, row.line);
  }
  for (const rawId of ids || []) {
    const id = String(rawId);
    if (seenIds.has(id)) continue;
    seenIds.add(id);
    if (anomalyIds.has(id)) {
      throw errorWithStatus(409, "救援标记结构异常，拒绝自动写入：" + id, "rescue-marker-anomaly");
    }
    const existing = lastUserRowById.get(id) || null;
    const existingLine = lastUserRowLineById.get(id);
    const legacy = legacyById.get(id);
    if (activeIds.has(id) || (existing && existing.disabled)) {
      if (already.indexOf(id) === -1) already.push(id);
      continue;
    }
    // 仅当 legacy 块位于该 id 的最后一行时才能复用；若后面还有重复的 enabled 行，
    // 修改旧块不会改变 last-row-wins 结果，必须追加新的救援禁用块。
    if (legacy && existingLine === legacy.index + 1) {
      lines[legacy.index + 2] = "  disabled: true";
      if (reactivated.indexOf(id) === -1) reactivated.push(id);
      changed = true;
      continue;
    }
    blocks.push(buildDisableBlock(ROW_MARKER_PREFIX, id));
    if (added.indexOf(id) === -1) added.push(id);
  }
  if (blocks.length) changed = true;
  if (!changed && !blocks.length) {
    return { text: source, result: { added, already, reactivated, changed: false } };
  }
  let body = lines.join("\n");
  if (blocks.length) {
    if (body.length > 0 && !body.endsWith("\n")) body += "\n";
    body += blocks.join("\n") + "\n";
  }
  return { text: encodeText(body, format), result: { added, already, reactivated, changed: true } };
}

// 删除活跃精确三行块；mode="all" 时还可只移除 legacy 块的标记注释，
// 保留用户已设置的 `- id` 与 `disabled: false`。异常块永不改写。
export function removeRescueRows(text, ids, options) {
  const source = String(text === null || text === undefined ? "" : text);
  const opts = options && typeof options === "object" ? options : {};
  const markerPrefix = typeof opts.markerPrefix === "string" && opts.markerPrefix.length > 0
    ? opts.markerPrefix
    : ROW_MARKER_PREFIX;
  const mode = opts.mode === "all" ? "all" : (opts.mode === "legacy" ? "legacy" : "active");
  const wanted = Object.prototype.toString.call(ids) === "[object Set]"
    ? new Set(Array.from(ids).map(String))
    : (Array.isArray(ids) && ids.length > 0
      ? new Set(ids.map(String))
      : (typeof ids === "string" && ids.length > 0 ? new Set([ids]) : null));
  const format = textFormat(source);
  const classification = classifyRescueMarkers(format.body, markerPrefix);
  const activeByIndex = new Map();
  const legacyByIndex = new Map();
  classification.active.forEach(function (entry) { activeByIndex.set(entry.index, entry); });
  classification.legacy.forEach(function (entry) { legacyByIndex.set(entry.index, entry); });
  const lines = format.body.split("\n");
  const output = [];
  const restored = [];
  const cleanedMarkers = [];
  let index = 0;
  while (index < lines.length) {
    const active = activeByIndex.get(index);
    if (active && mode !== "legacy" && (wanted === null || wanted.has(active.id))) {
      restored.push(active.id);
      index += 3;
      continue;
    }
    const legacy = legacyByIndex.get(index);
    if (legacy && mode !== "active" && (wanted === null || wanted.has(legacy.id))) {
      // 只删标记注释；下一行的 id 与 disabled:false 原样保留。
      cleanedMarkers.push(legacy.id);
      index += 1;
      continue;
    }
    output.push(lines[index]);
    index += 1;
  }
  const anomalies = classification.anomalies.map(function (entry) {
    return { id: entry.id, reason: entry.reason, line: entry.index + 1 };
  });
  if (!restored.length && !cleanedMarkers.length) {
    return { text: source, result: { restored, cleanedMarkers, anomalies } };
  }
  return { text: encodeText(output.join("\n"), format), result: { restored, cleanedMarkers, anomalies } };
}

// ── cordis.patch.yml 解析（降级模式 + name→row id 映射） ────────────────
// 解析 `- id: X` 行及其块内（缩进 +2）的 name / disabled。
export function parsePatchRows(text) {
  const format = textFormat(text);
  const lines = format.body.split("\n");
  const rows = [];
  for (let index = 0; index < lines.length; index++) {
    const line = lines[index];
    const match = /^(\s*)-\s+id:\s*(.*?)\s*$/.exec(line);
    if (!match) {
      continue;
    }
    const indent = match[1].length;
    const id = parseYamlScalar(match[2]);
    if (!isValidRowId(id)) {
      continue;
    }
    const row = { id, name: "", disabled: false, insert: isInsertRow(lines, index, indent), indent, line: index };
    for (let next = index + 1; next < lines.length; next++) {
      const candidate = lines[next];
      if (!candidate.trim() || candidate.trim().startsWith("#")) {
        continue;
      }
      const indentMatch = /^(\s*)/.exec(candidate);
      const candidateIndent = indentMatch ? indentMatch[1].length : 0;
      if (candidateIndent <= indent) {
        break;
      }
      if (candidateIndent === indent + 2) {
        const nameMatch = /^\s+name:\s*(.*?)\s*$/.exec(candidate);
        if (nameMatch && !row.name) {
          row.name = parseYamlScalar(nameMatch[1]) || "";
        }
        if (/^\s+disabled:\s*true\b/.test(candidate)) {
          row.disabled = true;
        }
      }
    }
    rows.push(row);
  }
  return rows;
}

// 判断一条 `- id:` 行是否位于某个 `- insert:` 块内（新的 loader 条目），
// 而不是对已有条目的 patch 覆盖行。Bundle patch 里只有 insert 行才是可停用的真实新行。
function isInsertRow(lines, rowIndex, indent) {
  for (let index = rowIndex - 1; index >= 0; index--) {
    const line = lines[index];
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) {
      continue;
    }
    const indentMatch = /^(\s*)/.exec(line);
    const lineIndent = indentMatch ? indentMatch[1].length : 0;
    if (lineIndent >= indent) {
      continue;
    }
    return /^-\s+insert:\s*$/.test(line) || /^\s+insert:\s*$/.test(line);
  }
  return false;
}

function significantPatchLines(body) {
  return String(body || "").split("\n").filter(function (line) {
    const trimmed = line.trim();
    return trimmed && !trimmed.startsWith("#") && trimmed !== "---";
  });
}

// 降级写 cordis.patch.yml 前确认它是可追加的顶层 YAML 数组。
export function checkPatchAppendable(text) {
  const format = textFormat(text);
  const significant = significantPatchLines(format.body);
  if (!significant.length) {
    return { ok: true, reason: "" };
  }
  if (/^\[\]\s*(?:#.*)?$/.test(significant[0]) && significant.length === 1) {
    return { ok: true, reason: "" };
  }
  if (!/^-($|\s)/.test(significant[0])) {
    return { ok: false, reason: "cordis.patch.yml 不是顶层 YAML 数组" };
  }
  for (const line of significant) {
    if (!/^\s/.test(line) && !/^-($|\s)/.test(line)) {
      return { ok: false, reason: "cordis.patch.yml 含不支持的顶层内容" };
    }
  }
  return { ok: true, reason: "" };
}

function normalizePatchBody(body) {
  const lines = String(body || "").split("\n");
  const significant = significantPatchLines(body);
  if (significant.length === 1 && /^\[\]\s*(?:#.*)?$/.test(significant[0])) {
    for (let index = 0; index < lines.length; index++) {
      if (/^\s*\[\]\s*(?:#.*)?$/.test(lines[index])) {
        lines.splice(index, 1);
        break;
      }
    }
  }
  return lines.join("\n").replace(/[ \t\n]+$/g, "");
}

// 降级模式：把 ids 追加成带标记的禁用行。只用于用户行文件无法解析时。
export function renderPatchDisableRows(text, ids) {
  const source = String(text === null || text === undefined ? "" : text);
  const format = textFormat(source);
  const appendable = checkPatchAppendable(source);
  if (!appendable.ok) {
    throw errorWithStatus(422, appendable.reason, "patch-invalid");
  }
  const parsedRows = parsePatchRows(source);
  const disabledIds = parsedRows.filter(function (row) { return row.disabled; }).map(function (row) { return row.id; });
  const markers = collectMarkers(format.body, PATCH_MARKER_PREFIX);
  const added = [];
  const already = [];
  const blocks = [];
  for (const rawId of ids || []) {
    const id = String(rawId);
    if (markers.indexOf(id) !== -1 || disabledIds.indexOf(id) !== -1) {
      if (already.indexOf(id) === -1) {
        already.push(id);
      }
      continue;
    }
    blocks.push(buildDisableBlock(PATCH_MARKER_PREFIX, id));
    added.push(id);
  }
  if (!blocks.length) {
    return { text: source, result: { added, already } };
  }
  let body = normalizePatchBody(format.body);
  if (body.length > 0) {
    body += "\n";
  }
  body += blocks.join("\n") + "\n";
  return { text: encodeText(body, format), result: { added, already } };
}

// ── 原子文件修改（备份 + tmp + rename + 快照校验 + 串行队列） ───────────
function statSignature(value) {
  return [value.dev, value.ino, value.size, value.mtimeNs, value.ctimeNs].join(":");
}

/** rename 后写后复核：重新读取目标文件并比对预期内容；不一致不得返回写入成功。 */
export async function verifyWrittenContent(filename, expectedText) {
  try {
    const actual = await readFile(filename, "utf8");
    if (actual === expectedText) {
      return { ok: true, error: "" };
    }
    return { ok: false, error: "写后读取内容与预期不一致" };
  } catch (error) {
    return { ok: false, error: "写后读取失败：" + errText(error) };
  }
}

async function captureSnapshot(filename) {
  for (let attempt = 0; attempt < MAX_MUTATION_ATTEMPTS; attempt++) {
    let before = null;
    try {
      before = await stat(filename, { bigint: true });
    } catch (error) {
      if (error && error.code === "ENOENT") {
        return { exists: false, text: "", signature: "missing", hash: "" };
      }
      throw error;
    }
    const text = await readFile(filename, "utf8");
    let after = null;
    try {
      after = await stat(filename, { bigint: true });
    } catch (_) {
      continue;
    }
    const signature = statSignature(after);
    if (statSignature(before) === signature) {
      return { exists: true, text, signature, hash: sha256(text) };
    }
  }
  throw errorWithStatus(409, "文件在读取过程中被修改，请重试", "file-busy");
}

async function mutateTextFileUnlocked(filename, render) {
  for (let attempt = 0; attempt < MAX_MUTATION_ATTEMPTS; attempt++) {
    const snapshot = await captureSnapshot(filename);
    const rendered = render(snapshot.text);
    if (rendered.text === snapshot.text) {
      return rendered.result;
    }
    const temporary = filename + ".dshm-boot-rescue-" + String(process.pid) + "-" + randomUUID() + ".tmp";
    try {
      await writeFile(temporary, rendered.text, { encoding: "utf8", flag: "wx" });
      const current = await captureSnapshot(filename);
      if (current.exists !== snapshot.exists || current.signature !== snapshot.signature || current.hash !== snapshot.hash) {
        try {
          await unlink(temporary);
        } catch (_) {
          // ignore
        }
        continue;
      }
      if (snapshot.exists) {
        try {
          await copyFile(filename, filename + BACKUP_SUFFIX);
        } catch (error) {
          try {
            await unlink(temporary);
          } catch (_) {
            // ignore
          }
          throw errorWithStatus(500, "写前备份失败，已拒绝写入：" + errText(error), "backup-failed");
        }
      }
      await rename(temporary, filename);
      // 写后复核必须在返回成功之前完成；不一致时只报告“写入未确认”，不自动换层。
      const postWrite = await verifyWrittenContent(filename, rendered.text);
      if (postWrite.ok !== true) {
        throw errorWithStatus(500, "写入未确认：" + (postWrite.error || "内容不一致") + "（不会自动升级写入层）", "write-unverified");
      }
      return rendered.result;
    } catch (error) {
      try {
        await unlink(temporary);
      } catch (_) {
        // ignore
      }
      throw error;
    }
  }
  throw errorWithStatus(409, "文件持续变化，未写入任何修改", "file-busy");
}

export function mutateTextFile(filename, render) {
  const previous = fileMutationQueues.get(filename) || Promise.resolve();
  const run = previous.then(
    function () { return mutateTextFileUnlocked(filename, render); },
    function () { return mutateTextFileUnlocked(filename, render); }
  );
  const tail = run.then(function () {}, function () {});
  fileMutationQueues.set(filename, tail);
  tail.then(function () {
    if (fileMutationQueues.get(filename) === tail) {
      fileMutationQueues.delete(filename);
    }
  });
  return run;
}

// ── 数据目录 / profile 定位 ─────────────────────────────────────────────
export function resolveHomeDir(env) {
  const source = env && typeof env === "object" ? env : process.env;
  for (const key of ["DSH_HOME", "DSHM_HOME"]) {
    try {
      const raw = String(source[key] === undefined ? "" : source[key]).trim();
      if (!raw || !isAbsolute(raw)) {
        continue;
      }
      const dir = resolve(raw);
      if (statSync(dir).isDirectory()) {
        return { dir, source: key };
      }
    } catch (_) {
      // try next source
    }
  }
  return { dir: "", source: "" };
}

export function readHostReadyProfile() {
  // 合并版不读取 host-ready.json：该文件含 token/URL 等凭据字段。
  // profile 定位改用 plugin-path / DSHM_PROFILE / 默认 ondevice / profiles 扫描。
  return "";
}

export function findProfileDir(startDir, homeDir) {
  try {
    let current = resolve(String(startDir || ""));
    for (let depth = 0; depth < 12; depth++) {
      // 先判边界再读 package.json：任何读取都必须留在 DSH_HOME 内。
      if ((!homeDir || isInside(homeDir, current)) && isProfileDirectory(current)) {
        return current;
      }
      const parent = dirname(current);
      if (parent === current) {
        break;
      }
      current = parent;
    }
  } catch (_) {
    // ignore
  }
  return "";
}

function resolveProfileDir(homeDir, startDir) {
  // 1) 插件自身安装路径向上找（profile/node_modules/dshm-boot-rescue/lib → profile）
  const fromPlugin = findProfileDir(startDir, homeDir);
  if (fromPlugin) {
    return { dir: fromPlugin, source: "plugin-path" };
  }
  // 2) DSH_PROFILE_DIR（显式目录，必须留在 home 内且是合法 profile）
  const envProfileDir = String(process.env.DSH_PROFILE_DIR === undefined ? "" : process.env.DSH_PROFILE_DIR).trim();
  if (envProfileDir) {
    try {
      const candidate = resolve(envProfileDir);
      if (isInside(homeDir, candidate) && isProfileDirectory(candidate)) {
        return { dir: candidate, source: "DSH_PROFILE_DIR" };
      }
    } catch (_) {
      // fall through
    }
  }
  // 3) DSHM_PROFILE / DSH_PROFILE 环境变量
  const envProfile = String(process.env.DSHM_PROFILE || process.env.DSH_PROFILE || "").trim();
  if (envProfile) {
    const candidate = join(homeDir, "profiles", envProfile);
    if (isInside(homeDir, candidate) && isProfileDirectory(candidate)) {
      return { dir: candidate, source: "DSHM_PROFILE" };
    }
  }
  // 4) 不读取 host-ready.json（含凭据字段）；不再回退猜测默认 "ondevice"。
  //    只有插件路径/显式变量/profiles 扫描能证明实际 profile 时才返回；否则由调用方只读。
  // 5) 扫描 profiles/*：只有一个时采用；多个时优先包含本插件的目录
  try {
    const profilesRoot = join(homeDir, "profiles");
    const dirents = readdirSync(profilesRoot, { withFileTypes: true });
    const found = [];
    for (const dirent of dirents) {
      if (!dirent || !dirent.isDirectory || !dirent.isDirectory()) {
        continue;
      }
      const candidate = join(profilesRoot, dirent.name);
      if (isInside(homeDir, candidate) && isProfileDirectory(candidate)) {
        found.push(candidate);
      }
    }
    if (found.length === 1) {
      return { dir: found[0], source: "profiles-scan" };
    }
    for (const candidate of found) {
      if (existsSync(join(candidate, "node_modules", PACKAGE_NAME, "package.json"))) {
        return { dir: candidate, source: "profiles-scan-plugin" };
      }
    }
  } catch (_) {
    // ignore
  }
  return { dir: "", source: "" };
}

function readRowsFile(filename) {
  return readFile(filename, "utf8").then(function (text) {
    const parsed = parseUserRows(text);
    return { state: "found", exists: true, text, parse: parsed };
  }, function (error) {
    if (error && error.code === "ENOENT") {
      return { state: "missing", exists: false, text: "", parse: { ok: true, rows: [] } };
    }
    return { state: "unreadable", exists: false, text: "", parse: { ok: false, rows: [] }, error: errText(error) };
  });
}

async function readPatchInfo(profileDir) {
  const patchPath = join(profileDir, "cordis.patch.yml");
  try {
    const text = await readFile(patchPath, "utf8");
    return { ok: true, text, rows: parsePatchRows(text) };
  } catch (error) {
    return { ok: false, text: "", rows: [], error: errText(error) };
  }
}

// ── 已安装插件（bundle patch 的 entry id ↔ name 映射） ──────────────────
function pushUnique(list, seen, item) {
  if (!item || typeof item.id !== "string" || !item.id || !isValidRowId(item.id)) {
    return;
  }
  const key = item.id + "\u0000" + String(item.packageName || "");
  if (seen.has(key)) {
    return;
  }
  seen.add(key);
  list.push(item);
}

function cachedInstalledScan(profileDir) {
  const cached = installedScanCache.get(profileDir);
  return cached && typeof cached === "object" ? cached : null;
}

function scheduleInstalledScan(profileDir, options) {
  const inFlight = installedScanInFlight.get(profileDir);
  if (inFlight) return inFlight;
  const startedAt = Date.now();
  const promise = scanInstalledPluginEntriesDetailed(profileDir, options).then(function (result) {
    installedScanCache.set(profileDir, {
      at: Date.now(),
      value: result.entries,
      partial: result.partial === true,
      scanned: result.scanned || 0,
      durationMs: Date.now() - startedAt,
    });
    return result;
  }).catch(function (error) {
    return { entries: [], partial: true, scanned: 0, error: errText(error), durationMs: Date.now() - startedAt };
  });
  installedScanInFlight.set(profileDir, promise);
  promise.then(function () { installedScanInFlight.delete(profileDir); }, function () { installedScanInFlight.delete(profileDir); });
  return promise;
}

/**
 * 已安装插件扫描（单飞 + 有界 + 后台刷新）：
 *   · fast（allowStale）路径：只读取内存缓存（120s 内可用），同时在后台刷新；没有缓存时立即返回 []，
 *     不让插件目录扫描阻塞救援首页的基本框架、紧急备份与停用入口；
 *   · 完整路径：缓存 < 8s 直接复用；否则等待有界扫描完成（预算默认 4s）。
 */
async function readInstalledPluginEntries(profileDir, options) {
  const opts = options && typeof options === "object" ? options : {};
  const cached = cachedInstalledScan(profileDir);
  if (opts.allowStale === true) {
    if (cached && Date.now() - cached.at <= INSTALLED_SCAN_STALE_MAX_MS) {
      if (cached.partial === true || Date.now() - cached.at >= INSTALLED_SCAN_TTL_MS) {
        scheduleInstalledScan(profileDir, { budgetMs: opts.budgetMs || INSTALLED_SCAN_DIAG_BUDGET_MS });
      }
      return cached.value;
    }
    // 首次/缓存过旧：有界快速扫描（默认 350ms 预算），让救援首页尽快拿到可停用条目，
    // 不被完整插件扫描阻塞；扫描未覆盖的部分由 /diagnostics 后续补齐并回填。
    const quick = await scheduleInstalledScan(profileDir, { budgetMs: opts.quickBudgetMs || INSTALLED_SCAN_QUICK_BUDGET_MS });
    return quick && Array.isArray(quick.entries) ? quick.entries : [];
  }
  if (cached && cached.partial !== true && Date.now() - cached.at < INSTALLED_SCAN_TTL_MS) {
    return cached.value;
  }
  const fullBudget = opts.budgetMs || opts.scanBudgetMs || INSTALLED_SCAN_BUDGET_MS;
  let result = await scheduleInstalledScan(profileDir, { budgetMs: fullBudget });
  // 若复用了快路径遗留的部分扫描结果，再完整扫一次（有界）；仍失败则如实返回已得条目。
  if (result && result.partial === true) {
    result = await scheduleInstalledScan(profileDir, { budgetMs: fullBudget });
  }
  return result && Array.isArray(result.entries) ? result.entries : [];
}

function installedScanInfo(profileDir) {
  const cached = cachedInstalledScan(profileDir);
  if (!cached) return { cached: false, partial: false, scanned: 0, ageMs: null, count: 0 };
  return {
    cached: true,
    partial: cached.partial === true,
    scanned: cached.scanned || 0,
    ageMs: Date.now() - cached.at,
    count: Array.isArray(cached.value) ? cached.value.length : 0,
  };
}

async function scanInstalledPluginEntries(profileDir) {
  const result = await scanInstalledPluginEntriesDetailed(profileDir, { budgetMs: INSTALLED_SCAN_BUDGET_MS });
  return result.entries;
}

async function scanInstalledPluginEntriesDetailed(profileDir, options) {
  const opts = options && typeof options === "object" ? options : {};
  const budgetMs = Number.isSafeInteger(opts.budgetMs) && opts.budgetMs > 0 ? opts.budgetMs : INSTALLED_SCAN_BUDGET_MS;
  const startedAt = Date.now();
  let partial = false;
  const output = [];
  const seen = new Set();
  let profileManifest = null;
  try {
    profileManifest = JSON.parse(await readFile(join(profileDir, "package.json"), "utf8"));
  } catch (_) {
    profileManifest = null;
  }
  const dependencyNames = new Set(Object.keys((profileManifest && profileManifest.dependencies) || {}));
  const candidates = new Set();
  dependencyNames.forEach(function (item) { candidates.add(item); });
  try {
    const dirents = await readdir(join(profileDir, "node_modules"), { withFileTypes: true });
    for (const dirent of dirents) {
      if (!dirent || !dirent.isDirectory || !dirent.isDirectory()) {
        continue;
      }
      if (dirent.name.startsWith(".")) {
        continue;
      }
      if (dirent.name.startsWith("@")) {
        try {
          const scoped = await readdir(join(profileDir, "node_modules", dirent.name), { withFileTypes: true });
          for (const child of scoped) {
            if (child && child.isDirectory && child.isDirectory()) {
              candidates.add(dirent.name + "/" + child.name);
            }
          }
        } catch (_) {
          // ignore
        }
        continue;
      }
      candidates.add(dirent.name);
    }
  } catch (_) {
    // node_modules 不存在：只用 package.json dependencies
  }
  let inspected = 0;
  for (const name of candidates) {
    if (inspected >= 160) {
      break;
    }
    if (Date.now() - startedAt > budgetMs) {
      partial = true;
      break;
    }
    inspected += 1;
    if (name === PACKAGE_NAME || name === SELF_ENTRY_ID) {
      continue;
    }
    // 包名来自 profile package.json / 目录扫描：拒绝任何可逃逸 node_modules 的写法，
    // 保证所有读取都留在 DSH_HOME 内（依赖名不允许 `..` / 绝对路径）。
    if (!name || isAbsolute(name) || name.indexOf("..") !== -1 || name.indexOf("\\") !== -1
      || /[\u0000-\u001f\u007f]/.test(name) || /\s/.test(name)) {
      continue;
    }
    const packageDir = join(profileDir, "node_modules", name);
    if (!isInside(join(profileDir, "node_modules"), packageDir)) {
      continue;
    }
    let packageManifest = null;
    try {
      packageManifest = JSON.parse(await readFile(join(packageDir, "package.json"), "utf8"));
    } catch (_) {
      continue;
    }
    const packageName = typeof packageManifest.name === "string" && packageManifest.name
      ? packageManifest.name
      : name;
    if (packageName === PACKAGE_NAME || packageName === SELF_ENTRY_ID) {
      continue;
    }
    let dsh = null;
    if (packageManifest.dsh && typeof packageManifest.dsh === "object") {
      dsh = packageManifest.dsh;
    }
    const hasBundle = !!(dsh && (dsh.bundle !== undefined || dsh.bundles !== undefined));
    if (!hasBundle && !dependencyNames.has(name)) {
      continue;
    }
    let patchRelative = "cordis.patch.yml";
    if (dsh && dsh.bundle && typeof dsh.bundle === "object" && typeof dsh.bundle.patch === "string" && dsh.bundle.patch) {
      patchRelative = dsh.bundle.patch;
    }
    let patchPath = "";
    try {
      patchPath = resolve(packageDir, patchRelative);
    } catch (_) {
      patchPath = "";
    }
    let bundleRows = [];
    if (patchPath && isInside(packageDir, patchPath)) {
      try {
        const bundleText = await readFile(patchPath, "utf8");
        bundleRows = parsePatchRows(bundleText);
      } catch (_) {
        bundleRows = [];
      }
    }
    if (bundleRows.length > 0) {
      let insertedCount = 0;
      for (const row of bundleRows) {
        // 只认 bundle patch 顶层 `- insert:` 块里的行（标准缩进 2~4）；
        // 更深的 `- id:` 可能是 config 里的普通数组项，不能当插件行。
        if (!row.insert || row.indent > 4) {
          continue;
        }
        insertedCount += 1;
        pushUnique(output, seen, {
          id: row.id,
          name: row.name || packageName,
          packageName,
          version: typeof packageManifest.version === "string" ? packageManifest.version : "",
          disabled: !!row.disabled,
          source: "installed",
        });
      }
      if (insertedCount > 0) {
        continue;
      }
    }
    if (hasBundle) {
      pushUnique(output, seen, {
        id: packageName,
        name: packageName,
        packageName,
        version: typeof packageManifest.version === "string" ? packageManifest.version : "",
        disabled: false,
        source: "installed-fallback",
      });
    } else {
      pushUnique(output, seen, {
        id: packageName,
        name: packageName,
        packageName,
        version: typeof packageManifest.version === "string" ? packageManifest.version : "",
        disabled: false,
        source: "dependency",
      });
    }
  }
  return { entries: output, partial: partial, scanned: inspected, budgetMs: budgetMs, durationMs: Date.now() - startedAt };
}

// ── 宿主 loader（可选：只做映射补全与状态显示） ─────────────────────────
function readLoaderEntries(ctx) {
  try {
    const loader = ctx && typeof ctx.get === "function" ? ctx.get("loader") : undefined;
    if (!loader || typeof loader.entries !== "function") {
      return { ok: false, reason: "unavailable", entries: [] };
    }
    const output = [];
    for (const entry of loader.entries()) {
      const options = entry && entry.options ? entry.options : {};
      const id = options.id;
      if (typeof id !== "string" || !id) {
        continue;
      }
      output.push({
        id,
        name: typeof options.name === "string" ? options.name : "",
        disabled: !!entry.disabled,
        state: entry.fiber && typeof entry.fiber.state === "number" ? entry.fiber.state : null,
      });
    }
    return { ok: true, reason: "ok", entries: output };
  } catch (error) {
    return { ok: false, reason: "error: " + errText(error), entries: [] };
  }
}

// ── catalog：候选行 + name→row id 映射（纯函数，便于测试） ──────────────
export function buildCatalog(input) {
  const opts = input && typeof input === "object" ? input : {};
  const selfId = typeof opts.selfId === "string" && opts.selfId ? opts.selfId : SELF_ENTRY_ID;
  const selfName = typeof opts.selfName === "string" && opts.selfName ? opts.selfName : PACKAGE_NAME;
  const writable = opts.writable !== false;
  const rescueRows = new Set((opts.rescueRows || []).map(String));
  const rescueLegacyRows = new Set((opts.rescueLegacyRows || []).map(String));
  const rescueAnomalyMap = new Map();
  (opts.rescueAnomalies || []).forEach(function (item) {
    if (item && typeof item.id === "string") rescueAnomalyMap.set(item.id, String(item.reason || "invalid marker block"));
  });
  const known = new Map();

  function ensure(id) {
    let item = known.get(id);
    if (!item) {
      item = {
        id,
        name: "",
        packageName: "",
        version: "",
        aliases: [],
        installed: false,
        hasUserRow: false,
        disabled: false,
        knownRow: false,
      };
      known.set(id, item);
    }
    return item;
  }

  function addAlias(item, value) {
    if (typeof value !== "string") {
      return;
    }
    const alias = value.trim();
    if (!alias || alias.length > MAX_ID_LENGTH) {
      return;
    }
    if (item.aliases.indexOf(alias) === -1 && item.aliases.length < MAX_ALIASES) {
      item.aliases.push(alias);
    }
  }

  function mergeRow(row, flags) {
    if (!row || typeof row.id !== "string" || !isValidRowId(row.id)) {
      return;
    }
    const item = ensure(row.id);
    const options = flags || {};
    item.knownRow = item.knownRow || options.known !== false;
    if (typeof row.name === "string" && row.name && !item.name) {
      item.name = row.name;
    }
    if (typeof row.version === "string" && row.version && !item.version) {
      item.version = row.version;
    }
    if (options.installed) {
      item.installed = true;
      if (typeof row.packageName === "string" && row.packageName && !item.packageName) {
        item.packageName = row.packageName;
      }
    }
    if (options.userRow) {
      item.hasUserRow = true;
    }
    if (options.userRow) {
      // r19.19：普通用户行按 DSHM last-row-wins；只有最后一次出现的行决定用户行有效状态。
      item.userRowEffectiveDisabled = row.disabled === true;
      item.disabled = row.disabled === true;
    } else if (row.disabled) {
      item.disabled = true;
    }
    addAlias(item, row.id);
    addAlias(item, row.name);
    addAlias(item, row.packageName);
  }

  const loaderById = new Map();
  (opts.loaderEntries || []).forEach(function (row) {
    if (row && typeof row.id === "string" && row.id) {
      loaderById.set(row.id, row);
    }
  });
  (opts.patchEntries || []).forEach(function (row) {
    // 核心 seed / 覆盖行只用于 name→row id 映射，不作为候选。
    // 没有 name 的行（如 `- id: web-runtime` / `- id: subprocess` 这类核心覆盖行）
    // 无法证明是用户插件，连 knownRow 都不给：宁可拒绝写入，也不能误停 webServer 行。
    const hasName = !!(row && typeof row.name === "string" && row.name.length > 0);
    mergeRow(row, { known: hasName });
  });
  (opts.installedEntries || []).forEach(function (row) {
    // 只有「bundle patch 里真实 insert 出来的行」才算已验证存在；
    // 单纯依赖兜底出来的包名只作为映射候选，是否真实存在由宿主 loader 佐证。
    const verified = !!row && row.source === "installed";
    mergeRow(row, { known: verified || (row && loaderById.has(row.id)), installed: true });
  });
  const lastUserRowById = new Map();
  (opts.userRows || []).forEach(function (row) {
    if (row && typeof row.id === "string" && row.id) lastUserRowById.set(row.id, row);
  });
  lastUserRowById.forEach(function (row) { mergeRow(row, { known: false, userRow: true }); });
  // loader 只做补全（name/disabled），绝不凭空新增候选行。
  loaderById.forEach(function (row, id) {
    if (!known.has(id)) {
      return;
    }
    const existingItem = known.get(id);
    if (existingItem && existingItem.hasUserRow) {
      // 普通用户行有效状态由 last-row-wins 决定；loader 当前进程状态只补 name，不用旧 disabled 覆盖 rows 有效状态。
      if (typeof row.name === "string" && row.name && !existingItem.name) existingItem.name = row.name;
      return;
    }
    mergeRow({ id, name: row.name, disabled: row.disabled }, { known: true });
  });

  const output = [];
  known.forEach(function (item) {
    const aliases = [];
    function addFinal(value) {
      if (typeof value === "string" && value && aliases.indexOf(value) === -1 && aliases.length < MAX_ALIASES) {
        aliases.push(value);
      }
    }
    addFinal(item.id);
    addFinal(item.name);
    addFinal(item.packageName);
    item.aliases.forEach(addFinal);

    let builtin = false;
    for (const alias of aliases) {
      if (alias.indexOf("@deepseek-ai/") === 0) {
        builtin = true;
        break;
      }
    }
    const self = item.id === selfId
      || item.name === selfName
      || item.packageName === selfName
      || aliases.indexOf(selfId) !== -1
      || aliases.indexOf(selfName) !== -1;
    if (builtin && !item.hasUserRow && !item.installed) {
      return;
    }
    // 候选只来自：用户行文件里真实存在的行，或已安装 bundle patch 里验证过的 insert 行。
    // 核心 seed / 覆盖行即使出现在 profile patch 里也不默认列出（只做映射）。
    if (!item.hasUserRow && !item.installed) {
      return;
    }
    const unmapped = !item.knownRow;
    let protectedReason = "";
    if (self) {
      protectedReason = "self";
    } else if (builtin) {
      protectedReason = "builtin";
    }
    let reason = "";
    const markerAnomaly = rescueAnomalyMap.get(item.id) || "";
    if (protectedReason === "self") {
      reason = "救援插件自身，禁止停用";
    } else if (protectedReason === "builtin") {
      reason = "内置 @deepseek-ai 行受保护，救援插件不会修改";
    } else if (unmapped) {
      reason = "未映射到真实插件行，禁止直接写入";
    } else if (markerAnomaly) {
      reason = "救援标记结构异常，已只读保护：" + markerAnomaly;
    }
    const rescueMarkerState = rescueRows.has(item.id) ? "active"
      : rescueLegacyRows.has(item.id) ? "legacy"
        : markerAnomaly ? "anomaly" : "";
    const actionable = writable && !protectedReason && !unmapped && !item.disabled
      && !rescueRows.has(item.id) && !markerAnomaly;
    output.push({
      id: item.id,
      groupId: item.packageName || item.name || item.id,
      name: item.name || item.id,
      packageName: item.packageName || "",
      version: item.version || "",
      aliases,
      builtin,
      protected: !!protectedReason,
      protectedReason,
      installed: !!item.installed,
      hasUserRow: !!item.hasUserRow,
      disabled: !!item.disabled,
      disabledByRescue: rescueRows.has(item.id),
      legacyRescueMarker: rescueLegacyRows.has(item.id),
      rescueMarkerState,
      rescueMarkerAnomaly: markerAnomaly,
      actionable,
      reason,
    });
  });

  output.sort(function (left, right) {
    if (left.actionable !== right.actionable) {
      return left.actionable ? -1 : 1;
    }
    const leftName = String(left.name || left.id).toLowerCase();
    const rightName = String(right.name || right.id).toLowerCase();
    if (leftName < rightName) {
      return -1;
    }
    if (leftName > rightName) {
      return 1;
    }
    return 0;
  });
  return output.slice(0, MAX_ENTRIES);
}

// ── 请求校验 ────────────────────────────────────────────────────────────
export function isLoopbackAddress(address) {
  const value = String(address === null || address === undefined ? "" : address).toLowerCase().split("%")[0];
  if (!value) {
    return false;
  }
  if (value === "::1" || value === "0:0:0:0:0:0:0:1") {
    return true;
  }
  if (value.indexOf("127.") === 0) {
    return true;
  }
  if (value.indexOf("::ffff:127.") === 0) {
    return true;
  }
  if (/^::ffff:7f[0-9a-f]{2}:[0-9a-f]{1,4}$/.test(value)) {
    return true;
  }
  return false;
}

export function hostHeaderIsLoopback(value) {
  const raw = String(value === null || value === undefined ? "" : value).trim().toLowerCase();
  if (!raw) {
    return false;
  }
  let host = raw;
  if (host.charAt(0) === "[") {
    const end = host.indexOf("]");
    if (end === -1) {
      return false;
    }
    host = host.slice(1, end);
  } else {
    const colons = host.split(":");
    if (colons.length === 2) {
      host = colons[0];
    }
  }
  if (host === "localhost") {
    return true;
  }
  return isLoopbackAddress(host);
}

export function assertMutationRequest(req) {
  const remoteAddress = req && req.socket ? req.socket.remoteAddress : "";
  if (!isLoopbackAddress(remoteAddress)) {
    throw errorWithStatus(403, "remote mutation is disabled; use the DSHM Web UI on this device", "remote-mutation-disabled");
  }
  const headers = (req && req.headers) || {};
  // 防 DNS rebinding：攻击页可以把 Origin/Host 都写成自己的域名并解析到 127.0.0.1，
  // 因此写操作还要求 Host 头本身是回环字面量（127.* / [::1] / localhost）。
  if (!hostHeaderIsLoopback(headers.host)) {
    throw errorWithStatus(403, "host must be a loopback address", "non-loopback-host");
  }
  const contentType = String(headers["content-type"] === undefined ? "" : headers["content-type"]).toLowerCase();
  if (contentType.indexOf("application/json") !== 0) {
    throw errorWithStatus(415, "content-type must be application/json", "content-type");
  }
  const fetchSite = String(headers["sec-fetch-site"] === undefined ? "" : headers["sec-fetch-site"]).toLowerCase();
  if (fetchSite && fetchSite !== "same-origin" && fetchSite !== "none") {
    throw errorWithStatus(403, "cross-origin mutation denied", "cross-origin");
  }
  const origin = headers.origin;
  if (origin) {
    let parsed = null;
    try {
      parsed = new URL(origin);
    } catch (_) {
      throw errorWithStatus(403, "invalid origin", "invalid-origin");
    }
    if (!headers.host || parsed.host !== headers.host) {
      throw errorWithStatus(403, "origin does not match host", "origin-mismatch");
    }
  }
}

/**
 * 只读接口来源校验：与 /ui-prefs 相同的回环、Host、Origin/Sec-Fetch-Site 规则。
 * 失败页紧急读取路径（/state、/diagnostics）同样使用本校验；非法来源明确返回 403。
 */
export function assertReadRequest(req) {
  const remoteAddress = req && req.socket ? req.socket.remoteAddress : "";
  if (!isLoopbackAddress(remoteAddress)) {
    throw errorWithStatus(403, "remote read is disabled", "remote-read-disabled");
  }
  const headers = (req && req.headers) || {};
  if (!hostHeaderIsLoopback(headers.host)) {
    throw errorWithStatus(403, "host must be a loopback address", "non-loopback-host");
  }
  const fetchSite = String(headers["sec-fetch-site"] === undefined ? "" : headers["sec-fetch-site"]).toLowerCase();
  if (fetchSite && fetchSite !== "same-origin" && fetchSite !== "none") {
    throw errorWithStatus(403, "cross-origin read denied", "cross-origin");
  }
  const origin = headers.origin;
  if (origin) {
    let parsed = null;
    try {
      parsed = new URL(origin);
    } catch (_) {
      throw errorWithStatus(403, "invalid origin", "invalid-origin");
    }
    if (!headers.host || parsed.host !== headers.host) {
      throw errorWithStatus(403, "origin does not match host", "origin-mismatch");
    }
  }
}

export function normalizeIds(body, options) {
  const opts = options && typeof options === "object" ? options : {};
  let values = [];
  if (body && Array.isArray(body.ids)) {
    values = body.ids;
  } else if (body && typeof body.ids === "string" && body.ids.length > 0) {
    // 兼容标量形式 `{"ids":"dsh-market"}`（SPEC 5.1 数组或单值）。
    values = [body.ids];
  } else if (body && body.id !== undefined && body.id !== null && body.id !== "") {
    values = [body.id];
  }
  if (values.length === 0) {
    if (opts.allowEmpty) {
      return [];
    }
    throw errorWithStatus(400, "missing ids", "empty-ids");
  }
  if (values.length > MAX_IDS) {
    throw errorWithStatus(400, "too many ids", "too-many-ids");
  }
  const ids = [];
  for (const value of values) {
    let id = "";
    try {
      id = String(value).trim();
    } catch (_) {
      id = "";
    }
    if (!id || id.length > MAX_ID_LENGTH || /[\u0000-\u001f\u007f]/.test(id) || /\s/.test(id)) {
      throw errorWithStatus(400, "invalid id", "invalid-id");
    }
    if (ids.indexOf(id) === -1) {
      ids.push(id);
    }
  }
  return ids;
}

async function readJsonBody(req) {
  let size = 0;
  const chunks = [];
  for await (const chunk of req) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += buffer.length;
    if (size > MAX_BODY_BYTES) {
      throw errorWithStatus(413, "request body too large", "body-too-large");
    }
    chunks.push(buffer);
  }
  const text = Buffer.concat(chunks).toString("utf8");
  if (!text) {
    return {};
  }
  try {
    return JSON.parse(text);
  } catch (_) {
    throw errorWithStatus(400, "invalid JSON body", "invalid-json");
  }
}

// ── 诊断日志 ────────────────────────────────────────────────────────────
function writeDiagnostic(runtime, message) {
  const line = "[" + new Date().toISOString() + "] [" + PACKAGE_NAME + "@" + version + "] " + message;
  try {
    console.log(line);
  } catch (_) {
    // console 不可用时忽略
  }
  try {
    const logger = runtime && runtime.ctx ? runtime.ctx.logger : undefined;
    if (logger && typeof logger.info === "function") {
      logger.info(line);
    }
  } catch (_) {
    // ignore
  }
  try {
    if (runtime && runtime.logFile) {
      appendFileSync(runtime.logFile, line + "\n", "utf8");
    }
  } catch (_) {
    // 日志文件写不进不能影响插件
  }
}

// ── 运行时 ──────────────────────────────────────────────────────────────
function createRuntime(ctx) {
  return {
    ctx,
    homeDir: "",
    homeSource: "",
    profileDir: "",
    profileSource: "",
    rowsPath: "",
    patchPath: "",
    logFile: "",
    readOnly: true,
    readOnlyReason: "",
    readOnlyReasonCode: "",
    injections: 0,
    lastBootDiagnosis: null,
    lastClientDiagnosis: null,
    lastBootHtmlSha: "",
    lastBootAnalyzedAt: 0,
    lastRiskEvidence: null,
    diagnosis: {
      state: "idle",
      startedAt: null,
      finishedAt: null,
      error: "",
      stages: [],
      sequence: 0,
      dirty: false,
      promise: null,
      result: null,
    },
    sharedDiagnostics: null,
    writeGate: null,
    options: null,
    diag: {
      homeDir: "",
      profileDir: "",
      webServer: "pending",
      loader: "pending",
      route: "pending",
      tapIndex: "pending",
      rowsFile: "unknown",
      logFile: "",
    },
  };
}

function resolveRuntimePaths(runtime) {
  try {
    const home = resolveHomeDir(process.env);
    runtime.homeDir = home.dir;
    runtime.homeSource = home.source;
    writeDiagnostic(runtime, "启动：版本 " + version + "（宿主插件，" + PACKAGE_NAME + "）");
    if (!home.dir) {
      runtime.readOnly = true;
      runtime.readOnlyReason = "未找到可用的 DSH_HOME / DSHM_HOME 数据目录，救援写入已禁用（只读）。";
      runtime.readOnlyReasonCode = "home-unresolved";
      writeDiagnostic(runtime, "数据目录：未设置 DSH_HOME / DSHM_HOME → 只读降级");
      return;
    }
    runtime.diag.homeDir = home.source;
    runtime.logFile = join(home.dir, LOG_FILENAME);
    runtime.diag.logFile = runtime.logFile;
    writeDiagnostic(runtime, "数据目录：由 " + home.source + " 定位 = " + home.dir);

    const profile = resolveProfileDir(home.dir, dirname(fileURLToPath(import.meta.url)));
    runtime.profileDir = profile.dir;
    runtime.profileSource = profile.source;
    if (!profile.dir) {
      runtime.readOnly = true;
      runtime.readOnlyReason = "无法安全定位声明了 dsh.profile 的 DSHM profile 目录，救援写入已禁用（只读）。";
      runtime.readOnlyReasonCode = "profile-unresolved";
      writeDiagnostic(runtime, "profile：未定位到声明 dsh.profile 的目录 → 只读降级");
      return;
    }
    runtime.diag.profileDir = profile.source;
    runtime.rowsPath = join(profile.dir, ROWS_FILENAME);
    runtime.patchPath = join(profile.dir, "cordis.patch.yml");
    runtime.readOnly = false;
    writeDiagnostic(runtime, "profile：" + profile.dir + "（来源：" + profile.source + "）");
    writeDiagnostic(runtime, "用户行文件：" + runtime.rowsPath + "（" + (existsSync(runtime.rowsPath) ? "存在" : "尚未创建") + "）");
    writeDiagnostic(runtime, "诊断日志：" + runtime.logFile);
  } catch (error) {
    runtime.readOnly = true;
    runtime.readOnlyReason = "救援插件定位数据目录时出错，已降级为只读：" + errText(error);
    runtime.readOnlyReasonCode = "path-error";
    writeDiagnostic(runtime, "路径定位异常：" + errText(error));
  }
}

// ── state / 目标解析 ────────────────────────────────────────────────────
function emptyState(runtime) {
  return {
    ok: true,
    version,
    generatedAt: new Date().toISOString(),
    mode: "readonly",
    writable: false,
    readOnlyReason: "",
    readOnlyReasonCode: "",
    warning: "",
    rowsPath: runtime.rowsPath || "",
    profileDir: runtime.profileDir || "",
    homeDir: runtime.homeDir || "",
    entries: [],
    rescueRows: [],
    rescueLegacyRows: [],
    rescueAnomalies: [],
    counts: { entries: 0, actionable: 0, rescue: 0, rescueLegacy: 0, rescueAnomaly: 0 },
    diagnostics: Object.assign({}, runtime.diag),
  };
}

async function resolveTarget(runtime) {
  const target = { mode: "readonly", reason: "", code: "", warning: "", rowsPath: runtime.rowsPath || "", patchPath: runtime.patchPath || "", rowsFile: null, patchText: "" };
  if (runtime.readOnly || !runtime.profileDir) {
    target.reason = runtime.readOnlyReason || "救援服务处于只读模式。";
    target.code = runtime.readOnlyReasonCode || "read-only";
    return target;
  }
  const rowsFile = await readRowsFile(runtime.rowsPath);
  target.rowsFile = rowsFile;
  runtime.diag.rowsFile = rowsFile.state;
  if (rowsFile.state === "unreadable") {
    target.reason = "用户行文件无法读取（" + String(rowsFile.error || "unknown") + "），已进入只读模式。";
    target.code = "rows-unreadable";
    return target;
  }
  if (rowsFile.state === "found" && !rowsFile.parse.ok) {
    // 严格 rows-only：用户行文件结构不可安全解析时只读报错，绝不降级去写
    // cordis.patch.yml（不会出现“本次停用重启后失效”的 patch-fallback 承诺）。
    target.reason = "用户行文件结构无法安全解析（" + String(rowsFile.parse.issue || "unknown") + "），已进入只读模式；不会写 cordis.patch.yml 的 patch-fallback。";
    target.code = "rows-invalid-readonly";
    return target;
  }
  target.mode = "rows";
  return target;
}

async function buildStateBase(runtime, options) {
  const opts = options && typeof options === "object" ? options : {};
  const timings = {};
  const startedAt = Date.now();
  let mark = function (name, from) { timings[name] = Date.now() - from; };
  const state = emptyState(runtime);
  let target = null;
  let sectionStart = Date.now();
  try {
    target = await resolveTarget(runtime);
  } catch (error) {
    state.readOnlyReason = "读取救援状态失败：" + errText(error);
    state.readOnlyReasonCode = "state-error";
    attachDiagnosisState(runtime, state, []);
    state.timings = { target: Date.now() - sectionStart, total: Date.now() - startedAt };
    return state;
  }
  mark("target", sectionStart);
  state.mode = target.mode;
  state.writable = target.mode !== "readonly";
  state.readOnlyReason = target.reason;
  state.readOnlyReasonCode = target.code;
  state.warning = target.warning;
  if (target.rowsPath) {
    state.rowsPath = target.rowsPath;
  }
  state.diagnostics = Object.assign({}, runtime.diag);
  if (target.mode === "readonly") {
    attachDiagnosisState(runtime, state, []);
    state.timings = { target: timings.target || 0, total: Date.now() - startedAt };
    return state;
  }

  const rows = target.mode === "rows" && target.rowsFile && target.rowsFile.parse && target.rowsFile.parse.ok
    ? target.rowsFile.parse.rows
    : [];
  sectionStart = Date.now();
  const patchInfo = await readPatchInfo(runtime.profileDir);
  mark("patch", sectionStart);
  sectionStart = Date.now();
  // 快路径（救援首页）：只使用内存缓存并在后台刷新已安装插件扫描；不用等待完整扫描即可先渲染
  // 基本框架、紧急备份与停用入口。重型诊断由 /diagnostics 以真实阶段状态推进并回填。
  // requireInstalledScan（写操作前的可操作行判定）：不使用可能不完整的快照缓存，等待有界完整扫描，
  // 避免把“尚未扫描到”的已知插件误判为不可操作（not-actionable）。
  const installed = await readInstalledPluginEntries(
    runtime.profileDir,
    opts.fast === true
      ? (opts.requireInstalledScan === true
        ? { scanBudgetMs: INSTALLED_SCAN_BUDGET_MS }
        : { allowStale: true, quickBudgetMs: INSTALLED_SCAN_QUICK_BUDGET_MS })
      : {}
  );
  mark("installedScan", sectionStart);
  sectionStart = Date.now();
  const loader = readLoaderEntries(runtime.ctx);
  mark("loader", sectionStart);
  runtime.diag.loader = loader.ok ? "ok" : "unavailable";
  state.diagnostics = Object.assign({}, runtime.diag);

  // 严格 rows-only：目标层只有 .dshm-plugin-rows.yml，不再读取/展示 patch-fallback 块。
  const markerPrefix = ROW_MARKER_PREFIX;
  const markerText = target.rowsFile ? target.rowsFile.text : "";
  const markerBody = textFormat(markerText).body;
  const markerState = classifyRescueMarkers(markerBody, markerPrefix);
  const rescueRows = markerState.active.map(function (entry) { return entry.id; });
  const ledger = await readRescueLedger(runtime);
  if (!ledger.ok) {
    state.rescueLedgerError = ledger.error;
  } else {
    const accounted = new Set(rescueRows);
    const anomalous = new Set(markerState.anomalies.map(function (entry) { return entry.id; }));
    const lines = markerBody.split("\n");
    const effective = new Map(rows.map(function (row) { return [row.id, row.line]; }));
    for (const [id, entry] of Object.entries(ledger.entries)) {
      if (accounted.has(id) || anomalous.has(id)) continue;
      const matches = findExactLedgerBlock(lines, entry);
      if (matches.length === 1 && effective.get(id) === matches[0]) {
        rescueRows.push(id);
        accounted.add(id);
      }
    }
  }
  const rescueLegacyRows = markerState.legacy.map(function (entry) { return entry.id; });
  const rescueAnomalies = markerState.anomalies.map(function (entry) {
    return { id: entry.id, reason: entry.reason, line: entry.index + 1 };
  });
  const entries = buildCatalog({
    userRows: rows,
    patchEntries: patchInfo.rows,
    installedEntries: installed,
    loaderEntries: loader.entries,
    rescueRows,
    rescueLegacyRows,
    rescueAnomalies,
    selfId: SELF_ENTRY_ID,
    selfName: PACKAGE_NAME,
    writable: true,
  });
  state.entries = entries;
  state.rescueRows = rescueRows;
  state.rescueLegacyRows = rescueLegacyRows;
  state.rescueAnomalies = rescueAnomalies;
  state.counts = {
    entries: entries.length,
    actionable: entries.filter(function (entry) { return entry.actionable; }).length,
    rescue: rescueRows.length,
    rescueLegacy: rescueLegacyRows.length,
    rescueAnomaly: rescueAnomalies.length,
  };
  attachDiagnosisState(runtime, state, entries, loader);
  state.timings = Object.assign({}, state.timings || {}, timings, { total: Date.now() - startedAt });
  state.installedScan = installedScanInfo(runtime.profileDir);
  state.diagnosis = diagnosisSnapshot(runtime);
  state.fast = opts.fast === true;
  return state;
}

function attachDiagnosisState(runtime, state, entries, loader) {
  try {
    state.bootDiagnosis = runtime.lastBootDiagnosis || null;
    state.clientDiagnosis = runtime.lastClientDiagnosis || null;
    if (state.bootDiagnosis && typeof state.bootDiagnosis === "object" && !state.bootDiagnosis.evidenceSource) state.bootDiagnosis.evidenceSource = "boot-graph";
    if (state.clientDiagnosis && typeof state.clientDiagnosis === "object") {
      if (!state.clientDiagnosis.evidenceSource) state.clientDiagnosis.evidenceSource = "failure-page-text";
      if (!state.clientDiagnosis.source) state.clientDiagnosis.source = "failure-page-text";
    }
    var shared = runtime.sharedDiagnostics && typeof runtime.sharedDiagnostics === "object" ? runtime.sharedDiagnostics : {};
    // 持久化 lastPluginFailure 可跨冷启动存在。当前证据仅认本次读取的 FAILED。
    state.hostLoaderHistory = shared.hostLoader && typeof shared.hostLoader === "object" ? shared.hostLoader : null;
    state.hostLoaderEvidence = loader && loader.ok ? {
      at: new Date().toISOString(),
      failedEntries: loader.entries.filter(entry => entry.state === 3 && !entry.disabled),
    } : null;
    state.bootGraphRelatedEntryIds = state.bootDiagnosis && Array.isArray(state.bootDiagnosis.bootGraphRelatedEntryIds)
      ? state.bootDiagnosis.bootGraphRelatedEntryIds.slice(0, 80)
      : [];
    state.unattributedAnomalies = state.bootDiagnosis && Array.isArray(state.bootDiagnosis.unattributedAnomalies)
      ? state.bootDiagnosis.unattributedAnomalies.slice(0, 80)
      : [];
    state.riskEvidence = buildRescueRiskEvidence(entries || [], runtime.lastBootDiagnosis, runtime.lastClientDiagnosis, {
      hostLoader: state.hostLoaderEvidence,
      rescueAnomalies: Array.isArray(state.rescueAnomalies) ? state.rescueAnomalies : [],
    });
    // r19.20：state 是 Host 权威快照；空风险只有同时带这两个标志时才允许客户端清空已显示风险。
    state.riskEvidenceAuthoritative = true;
    state.riskEvidenceEmptyAuthoritative = state.riskEvidence.length === 0;
    runtime.lastRiskEvidence = state.riskEvidence;
    runtime.lastDiagnosisEntries = entries;
    runtime.lastDiagnosisAnomalies = state.rescueAnomalies || [];
    if (runtime.sharedDiagnostics) {
      runtime.sharedDiagnostics.rescueAnomalies = Array.isArray(state.rescueAnomalies) ? state.rescueAnomalies : [];
    }
  } catch (_) {
    state.bootDiagnosis = null;
    state.clientDiagnosis = null;
    state.hostLoaderEvidence = null;
    state.bootGraphRelatedEntryIds = [];
    state.unattributedAnomalies = [];
    state.riskEvidence = [];
  }
  return state;
}

// ── r19.14 启动图诊断与风险证据（不依赖插件 id 白名单）────────────────────

function recordBootGraphDiagnosis(runtime, html) {
  try {
    var served = fmt.parseServedBootGraph(html);
    var at = new Date().toISOString();
    if (!served.ok) {
      var missing = {
        ok: false,
        at: at,
        reason: served.reason || "boot-graph-unavailable",
        tamperDetected: false,
        pluginTamperDetected: false,
        implicated: [],
        affectedEntries: [],
        unattributedAnomalies: [],
        bootGraphRelatedEntryIds: [],
        evidenceSource: "boot-graph",
        diagnostics: { matchCount: served.matchCount || 0, failedJsonValues: served.failedJsonValues || 0 },
      };
      runtime.lastBootDiagnosis = missing;
      if (runtime.sharedDiagnostics) runtime.sharedDiagnostics.boot = missing;
      if (runtime.diag.bootGraphSignature !== "missing:" + missing.reason) {
        runtime.diag.bootGraphSignature = "missing:" + missing.reason;
        writeDiagnostic(runtime, "启动图诊断不可用：" + missing.reason);
      }
      return missing;
    }
    var pristine = null;
    var pristineSource = "unavailable";
    try {
      var modulesService = runtime.ctx && typeof runtime.ctx.get === "function" ? runtime.ctx.get("clientModules") : null;
      if (modulesService && typeof modulesService.graph === "function") {
        var graph = modulesService.graph();
        if (graph && Array.isArray(graph.entries)) {
          pristine = graph;
          pristineSource = "clientModules.graph";
        }
      }
    } catch (_) {
      pristine = null;
    }
    var analysis = fmt.analyzeBootGraph(pristine, served.graph, { protectedIds: [SELF_ENTRY_ID, PACKAGE_NAME] });
    var diag = Object.assign(
      {
        at: at,
        graphSource: "served-index-html",
        pristineSource: pristineSource,
        matchCount: served.matchCount || 0,
        evidenceSource: "boot-graph",
      },
      analysis
    );
    var relatedIds = [];
    function pushRelated(id) {
      if (typeof id === "string" && id && relatedIds.indexOf(id) === -1 && relatedIds.length < 80) relatedIds.push(id);
    }
    (Array.isArray(analysis.implicated) ? analysis.implicated : []).forEach(function (item) { pushRelated(item && item.pluginId); });
    (Array.isArray(analysis.affectedEntries) ? analysis.affectedEntries : []).forEach(function (item) { pushRelated(item && item.pluginId); });
    (Array.isArray(analysis.missingRows) ? analysis.missingRows : []).forEach(function (item) { pushRelated(item && item.id); });
    (Array.isArray(analysis.addedRows) ? analysis.addedRows : []).forEach(function (item) { pushRelated(item && item.id); });
    diag.bootGraphRelatedEntryIds = relatedIds;
    runtime.lastBootDiagnosis = diag;
    if (runtime.sharedDiagnostics) runtime.sharedDiagnostics.boot = diag;
    var implicatedIds = Array.isArray(analysis.implicated) ? analysis.implicated.map(function (item) { return item.pluginId; }).join(",") : "";
    var signature = analysis.ok
      ? [
          "ok",
          analysis.servedRowCount,
          analysis.redirectCount || 0,
          analysis.missingRowCount || 0,
          analysis.addedRowCount || 0,
          analysis.fieldChangeCount || 0,
          analysis.batchAnomalyCount || 0,
          analysis.unknownDiagnosticCount || 0,
          implicatedIds,
        ].join(":")
      : "error:" + analysis.reason;
    if (runtime.diag.bootGraphSignature !== signature) {
      runtime.diag.bootGraphSignature = signature;
      writeDiagnostic(
        runtime,
        "启动图诊断：" +
          (analysis.ok
            ? (analysis.tamperDetected
              ? "检测到启动图结构异常：" +
                (implicatedIds ? "直接证据插件=" + implicatedIds + "；" : "") +
                "重定向 " + (analysis.redirectCount || 0) +
                "，受影响条目 " + (analysis.affectedEntryCount || 0) +
                "，缺失行 " + (analysis.missingRowCount || 0) +
                "，新增行 " + (analysis.addedRowCount || 0) +
                "，字段变化 " + (analysis.fieldChangeCount || 0) +
                "，batch 异常 " + (analysis.batchAnomalyCount || 0) +
                "，未归因异常 " + (analysis.unattributedCount || 0)
              : "未发现启动图结构异常（行数 " + analysis.servedRowCount + "）")
            : "解析失败：" + analysis.reason)
      );
    }
    return diag;
  } catch (error) {
    var failure = {
      ok: false,
      at: new Date().toISOString(),
      reason: "boot-graph-analysis-error:" + errText(error),
      tamperDetected: false,
      pluginTamperDetected: false,
      implicated: [],
      affectedEntries: [],
      unattributedAnomalies: [],
      bootGraphRelatedEntryIds: [],
      evidenceSource: "boot-graph",
    };
    runtime.lastBootDiagnosis = failure;
    if (runtime.sharedDiagnostics) runtime.sharedDiagnostics.boot = failure;
    return failure;
  }
}

function entryMatchesToken(entry, token) {
  if (!entry || typeof token !== "string" || !token) return false;
  var lower = token.toLowerCase();
  if (entry.id.toLowerCase() === lower) return true;
  if (entry.name && entry.name.toLowerCase() === lower) return true;
  if (entry.packageName && entry.packageName.toLowerCase() === lower) return true;
  var aliases = Array.isArray(entry.aliases) ? entry.aliases : [];
  for (var i = 0; i < aliases.length; i += 1) {
    var alias = String(aliases[i] || "").toLowerCase();
    if (alias === lower) return true;
  }
  return false;
}

// URL 标识包，loader 和失败页 entryId 标识行。共享别名无法唯一定位时禁止按目录次序猜测。
function resolveEvidenceEntry(entries, token, packageFirst = false) {
  if (!token || typeof token !== "string") return null;
  if (packageFirst) {
    const owners = entries.filter(entry => entry.packageName === token);
    if (owners.length) return owners.length === 1 ? owners[0] : null;
  }
  const exact = entries.find(entry => entry.id === token);
  if (exact) return exact;
  const candidates = entries.filter(entry => entryMatchesToken(entry, token));
  return candidates.length === 1 ? candidates[0] : null;
}

/**
 * 把启动图结构异常证据、失败页文本证据与条目目录合并成逐项风险列表。
 * 正常插件只有在存在明确证据（启动图形结构不一致或失败页提示命中）时才会出现。
 */
export function buildRescueRiskEvidence(entries, bootDiag, clientDiag, options) {
  var opts = options && typeof options === "object" ? options : {};
  var groups = Object.create(null);
  var order = [];
  function roleRank(role) {
    if (role === "culprit") return 3;
    if (role === "caution") return 2;
    return 1;
  }
  function findEntry(pluginId) {
    return resolveEvidenceEntry(entries, pluginId);
  }
  function ensureGroup(entry, pluginId, fallbackAction, role) {
    var key = entry ? entry.id : "\u0000" + pluginId;
    if (!groups[key]) {
      groups[key] = {
        id: entry ? entry.id : pluginId,
        name: entry ? entry.name || entry.id : pluginId,
        packageName: entry ? entry.packageName || "" : pluginId,
        version: entry && entry.version ? entry.version : "unknown",
        role: role || "culprit",
        categories: [],
        items: [],
        action: fallbackAction || "保持停用并建议卸载该插件；冷重启后确认。",
        matchedEntry: !!entry,
        builtin: !!(entry && entry.builtin),
        protected: !!(entry && entry.protected),
      };
      order.push(key);
    }
    var group = groups[key];
    if (role && roleRank(role) > roleRank(group.role)) group.role = role;
    return group;
  }
  function addRiskItem(group, item, role) {
    if (!item || !item.category || !item.evidence) return;
    var normalized = {
      category: String(item.category),
      label: String(item.label || item.category),
      source: String(item.source || "unknown"),
      sourceType: String(item.sourceType || (item.source === "failure-page-text" ? "failure-page-text" : "boot-graph")),
      evidence: String(item.evidence),
      action: String(item.action || group.action),
      role: role || item.role || "culprit",
    };
    for (var i = 0; i < group.items.length; i += 1) {
      var existing = group.items[i];
      if (existing.category === normalized.category && existing.source === normalized.source && existing.evidence === normalized.evidence) return;
    }
    group.items.push(normalized);
    if (group.categories.indexOf(normalized.category) === -1) group.categories.push(normalized.category);
    if (roleRank(normalized.role) > roleRank(group.role)) group.role = normalized.role;
    if (group.role === normalized.role || group.action === "保持停用并建议卸载该插件；冷重启后确认。") {
      if (group.role === "culprit" && normalized.role === "culprit") group.action = normalized.action;
      else if (group.role !== "culprit" && !group.action) group.action = normalized.action;
    }
  }
  try {
    // 1) 启动图直接肇事证据（implicated 只包含有直接 URL/批次证据的第三方包）
    var implicated = bootDiag && Array.isArray(bootDiag.implicated) ? bootDiag.implicated : [];
    for (var i = 0; i < implicated.length && order.length < 30; i += 1) {
      var item = implicated[i];
      if (!item || typeof item.pluginId !== "string" || !item.pluginId) continue;
      var matchedEntry = resolveEvidenceEntry(entries, item.pluginId, true);
      if (matchedEntry && (matchedEntry.builtin || matchedEntry.protected)) continue;
      var group = ensureGroup(matchedEntry, item.pluginId, "保持停用并建议卸载该插件；冷重启后确认启动图恢复。", "culprit");
      var items = Array.isArray(item.items) ? item.items : [];
      for (var j = 0; j < items.length; j += 1) {
        var bootItem = Object.assign({ sourceType: "boot-graph" }, items[j]);
        addRiskItem(group, bootItem, "culprit");
      }
      if (!group.items.length) {
        addRiskItem(group, {
          category: "boot-graph-tamper",
          label: "启动图结构异常证据",
          source: bootDiag.pristineSource || "served-index-html",
          sourceType: "boot-graph",
          evidence: "下发的启动图与原始启动图/行 id 不一致，涉及插件 " + item.pluginId,
          action: "保持停用并建议卸载该插件；冷重启后确认启动图恢复。",
        }, "culprit");
      }
    }
    // 2) 启动图受影响条目：只作受影响提示，不自动归责/建议卸载所有者
    var affected = bootDiag && Array.isArray(bootDiag.affectedEntries) ? bootDiag.affectedEntries : [];
    for (var ai = 0; ai < affected.length && order.length < 50; ai += 1) {
      var affectedItem = affected[ai];
      if (!affectedItem || typeof affectedItem.pluginId !== "string" || !affectedItem.pluginId) continue;
      var affectedEntry = findEntry(affectedItem.pluginId);
      if (affectedEntry && groups[affectedEntry.id]) {
        // 同时是直接肇事插件：风险组只保留直接证据；受影响条目保留在 bootDiagnosis.affectedEntries 独立展示。
        continue;
      }
      if (!affectedEntry && (affectedItem.pluginId.indexOf("@deepseek-ai/") === 0 || affectedItem.pluginId === SELF_ENTRY_ID || affectedItem.pluginId === PACKAGE_NAME)) {
        // 核心/受保护条目的受影响信息保留在 bootDiagnosis.affectedEntries，不生成第三方插件风险组。
        continue;
      }
      var aGroup = ensureGroup(affectedEntry, affectedItem.pluginId, "受影响条目：责任插件未确定，不要仅凭受影响状态自动停用或卸载；检查启动图/日志并冷重启后确认。", "affected");
      var aItems = Array.isArray(affectedItem.items) ? affectedItem.items : [];
      for (var aj = 0; aj < aItems.length; aj += 1) {
        addRiskItem(aGroup, Object.assign({ sourceType: "boot-graph" }, aItems[aj]), "affected");
      }
    }
    // 3) 失败页文本证据：只接受 Host 已校验 token 与条目一致的 verifiedMatches，不再用 hints/matchedEntryIds 反推。
    if (clientDiag && typeof clientDiag === "object" && clientDiag.verified === true && Array.isArray(clientDiag.verifiedMatches)) {
      var verifiedMatches = clientDiag.verifiedMatches;
      var matchedCount = 0;
      for (var vi = 0; vi < verifiedMatches.length && matchedCount < 30; vi += 1) {
        var vm = verifiedMatches[vi] || {};
        if (typeof vm.entryId !== "string" || !vm.entryId || typeof vm.token !== "string" || !vm.token) continue;
        var verifiedEntry = findEntry(vm.entryId);
        if (!verifiedEntry || verifiedEntry.id !== vm.entryId || verifiedEntry.builtin || verifiedEntry.protected) continue;
        var clientGroup = ensureGroup(verifiedEntry, verifiedEntry.id, "保持停用并建议卸载该插件；冷重启后确认。", "culprit");
        addRiskItem(clientGroup, {
          category: "client-boot-failure",
          label: "失败页文本命中（Host 校验 token 与条目一致）",
          source: "failure-page-text",
          sourceType: "failure-page-text",
          evidence: "失败页文本 token “" + String(vm.token).slice(0, 100) + "” 经 Host 校验与该插件 id/名称/包名/别名一致" +
            (clientDiag.failureTitle ? "（失败页标题：" + String(clientDiag.failureTitle).slice(0, 60) + "）" : "") + "；需冷重启后核对。",
          action: "保持停用并建议卸载该插件；冷重启后确认。",
        }, "culprit");
        matchedCount += 1;
      }
    }
    // 4) Host loader 事实证据（独立来源 host-loader；只有真实 fiber 失败条目才进入）
    var hostLoader = opts.hostLoader && typeof opts.hostLoader === "object" ? opts.hostLoader : null;
    if (hostLoader) {
      var failedEntries = Array.isArray(hostLoader.failedEntries) ? hostLoader.failedEntries : [];
      for (var hli = 0; hli < failedEntries.length && hli < 30; hli += 1) {
        var failed = failedEntries[hli] || {};
        var failedId = String(failed.id || failed.name || "");
        if (!failedId || String(failed.state) !== "3") continue;
        var failedEntry = entries.find(function (entry) { return entry.id === failedId; });
        if (!failedEntry && failed.name) failedEntry = resolveEvidenceEntry(entries, failed.name, true);
        if (!failedEntry && failedId.startsWith("@deepseek-ai/")) continue;
        if (failedEntry && (failedEntry.builtin || failedEntry.protected)) continue;
        var loaderGroup = ensureGroup(failedEntry, failedId, "排除或卸载该插件后冷重启。", "culprit");
        addRiskItem(loaderGroup, {
          category: "loader-failure",
          label: "存在明确加载失败证据",
          source: "host-loader",
          sourceType: "host-loader",
          evidence: "宿主 loader 扫描到失败条目 " + failedId + "（fiber.state=" + String(failed.state || "failed") + "）" + (hostLoader.at ? "，时间 " + String(hostLoader.at).slice(0, 40) : ""),
          action: "排除或卸载该插件后冷重启。",
        }, "culprit");
      }
    }
    // 5) 既有救援异常（独立来源 rescue-anomaly）；标记异常不等同于插件恶意，仅提示检查/清理。
    var rescueAnomalies = Array.isArray(opts.rescueAnomalies) ? opts.rescueAnomalies : [];
    for (var rai = 0; rai < rescueAnomalies.length && rai < 40; rai += 1) {
      var anomaly = rescueAnomalies[rai] || {};
      var anomalyId = String(anomaly.id || "");
      if (!anomalyId) continue;
      var anomalyEntry = findEntry(anomalyId);
      if (anomalyEntry && (anomalyEntry.builtin || anomalyEntry.protected)) continue;
      var anomalyGroup = ensureGroup(anomalyEntry, anomalyId, "检查并清理该插件异常救援标记；冷重启后确认。", "caution");
      addRiskItem(anomalyGroup, {
        category: "rescue-anomaly",
        label: "既有救援异常记录",
        source: "rescue-anomaly",
        sourceType: "rescue-anomaly",
        evidence: "既有救援标记异常：" + String(anomaly.reason || "invalid marker block").slice(0, 160),
        action: "检查并清理该插件异常救援标记；冷重启后确认。",
      }, "caution");
    }
  } catch (_) {
    // 诊断生成失败不伪造证据
  }
  var output = [];
  for (var oi = 0; oi < order.length; oi += 1) {
    var groupOut = groups[order[oi]];
    if (!groupOut || !groupOut.items.length) continue;
    groupOut.categories.sort();
    groupOut.items.sort(function (a, b) {
      var ka = a.category + "\u0000" + a.source + "\u0000" + a.evidence;
      var kb = b.category + "\u0000" + b.source + "\u0000" + b.evidence;
      return ka < kb ? -1 : ka > kb ? 1 : 0;
    });
    // 角色与建议一致：受影响/谨慎分组绝不使用“建议卸载”作为默认建议。
    if (groupOut.role === "affected") {
      groupOut.action = "受影响条目：责任插件未确定，不要仅凭受影响状态自动停用或卸载；检查启动图/日志并冷重启后确认。";
    } else if (groupOut.role === "caution") {
      groupOut.action = "检查并清理异常救援标记；冷重启后确认。";
    } else if (groupOut.role === "culprit" && groupOut.items.length) {
      const direct = groupOut.items.find(item => item.role === "culprit");
      if (direct) groupOut.action = direct.action;
    }
    output.push(groupOut);
  }
  output.sort(function (a, b) { return a.id < b.id ? -1 : a.id > b.id ? 1 : 0; });
  return output;
}

// ── r19.15 有界、可追踪的懒诊断（真实阶段状态，不用假进度）─────────────────
function diagnosisSnapshot(runtime) {
  const d = runtime && runtime.diagnosis ? runtime.diagnosis : null;
  if (!d) return { state: "idle", startedAt: null, finishedAt: null, elapsedMs: null, stages: [], error: "", dirty: false };
  const started = d.startedAt ? Date.parse(d.startedAt) : NaN;
  const finished = d.finishedAt ? Date.parse(d.finishedAt) : NaN;
  const elapsedMs = isFinite(started)
    ? (isFinite(finished) ? Math.max(0, finished - started) : (d.state === "running" ? Math.max(0, Date.now() - started) : null))
    : null;
  return {
    state: d.state,
    startedAt: d.startedAt,
    finishedAt: d.finishedAt,
    elapsedMs: elapsedMs,
    stages: Array.isArray(d.stages) ? d.stages.map(function (s) { return Object.assign({}, s); }) : [],
    error: d.error || "",
    dirty: d.dirty === true,
  };
}

function resetDiagnosis(runtime, reason) {
  if (!runtime || !runtime.diagnosis) return;
  const d = runtime.diagnosis;
  if (d.state === "running") {
    d.dirty = true;
    return;
  }
  d.state = "idle";
  d.startedAt = null;
  d.finishedAt = null;
  d.error = "";
  d.stages = [];
  d.result = null;
  d.dirty = false;
  d.sequence += 1;
  if (reason && runtime.diag) runtime.diag.lastDiagnosisResetReason = String(reason).slice(0, 80);
}

function createDiagnosisStages() {
  return [
    { name: "installed-plugin-scan", label: "扫描已安装插件清单", state: "pending", startedAt: null, finishedAt: null, ms: null, detail: "" },
    { name: "boot-graph", label: "启动图诊断汇总", state: "pending", startedAt: null, finishedAt: null, ms: null, detail: "" },
    { name: "risk-evidence", label: "汇总故障证据与风险建议", state: "pending", startedAt: null, finishedAt: null, ms: null, detail: "" },
  ];
}

async function runDiagnostics(runtime, sequence) {
  const d = runtime.diagnosis;
  const startedAt = Date.now();
  const budget = Number.isFinite(runtime.diagnosisBudgetMs) && runtime.diagnosisBudgetMs > 0 ? runtime.diagnosisBudgetMs : DIAGNOSIS_OVERALL_BUDGET_MS;
  async function runStage(name, fn) {
    const stage = d.stages.find(function (item) { return item.name === name; });
    if (!stage || stage.state === "done") return true;
    stage.state = "running";
    stage.startedAt = new Date().toISOString();
    const stageStart = Date.now();
    try {
      const remaining = Math.max(0, budget - (Date.now() - startedAt));
      const detail = await fn(remaining);
      stage.state = "done";
      stage.detail = typeof detail === "string" ? detail.slice(0, 240) : "";
      return true;
    } catch (error) {
      stage.state = "failed";
      stage.detail = errText(error).slice(0, 240);
      return false;
    } finally {
      stage.ms = Date.now() - stageStart;
      stage.finishedAt = new Date().toISOString();
    }
  }
  try {
    // 1) 已安装插件扫描：有界预算；缓存新鲜则直接复用；失败不伪造完成。
    await runStage("installed-plugin-scan", async function (remaining) {
      const cached = cachedInstalledScan(runtime.profileDir);
      if (cached && cached.partial !== true && Date.now() - cached.at < INSTALLED_SCAN_TTL_MS) {
        return "缓存命中（" + cached.value.length + " 项，扫描 " + (cached.scanned || 0) + " 个候选）";
      }
      const budgetMs = Math.max(300, Math.min(INSTALLED_SCAN_DIAG_BUDGET_MS, remaining || INSTALLED_SCAN_DIAG_BUDGET_MS));
      const result = await scheduleInstalledScan(runtime.profileDir, { budgetMs: budgetMs });
      if (result && result.error) throw new Error("已安装插件扫描失败：" + result.error);
      return (result.partial ? "预算内部分完成" : "完成") + "：扫描 " + (result.scanned || 0) + " 个候选，得到 " + ((result.entries && result.entries.length) || 0) + " 项";
    });
    if (sequence !== d.sequence) throw new Error("诊断已被更新的请求替代");
    // 2) 启动图诊断：tapIndex 在 index.html 下发前已同步分析；这里只汇总真实结果，不重复解析整页。
    await runStage("boot-graph", async function () {
      const boot = runtime.lastBootDiagnosis;
      if (!boot) return "未收到启动图诊断（index.html 可能未经过 tapIndex 注入）";
      if (boot.ok === false) return "诊断不可用：" + String(boot.reason || "unknown");
      return boot.tamperDetected === true
        ? "启动图结构异常：直接证据插件 " + (Array.isArray(boot.implicated) ? boot.implicated.length : 0) + " 项，受影响条目 " + String(boot.affectedEntryCount || 0) + " 项，未归因异常 " + String(boot.unattributedCount || 0) + " 项"
        : "未发现启动图结构异常（行数 " + String(boot.servedRowCount || 0) + "）";
    });
    if (sequence !== d.sequence) throw new Error("诊断已被更新的请求替代");
    // 3) 风险证据与插件目录汇总：用最新已安装扫描缓存重建目录与风险列表（只读）。
    await runStage("risk-evidence", async function () {
      const rebuilt = await buildStateBase(runtime, { fast: false });
      if (sequence !== d.sequence) throw new Error("诊断已被更新的请求替代");
      d.result = {
        riskEvidence: Array.isArray(rebuilt.riskEvidence) ? rebuilt.riskEvidence : [],
        counts: rebuilt.counts || null,
        entriesCount: Array.isArray(rebuilt.entries) ? rebuilt.entries.length : 0,
        installedScan: rebuilt.installedScan || installedScanInfo(runtime.profileDir),
        timings: rebuilt.timings || null,
      };
      return "风险证据 " + d.result.riskEvidence.length + " 项；插件目录 " + d.result.entriesCount + " 项";
    });
    if (sequence !== d.sequence) return;
    d.state = "done";
    d.error = "";
  } catch (error) {
    if (sequence === d.sequence) {
      d.state = "failed";
      d.error = errText(error);
    }
  } finally {
    if (sequence === d.sequence) {
      d.finishedAt = new Date().toISOString();
      d.promise = null;
      if (d.dirty) {
        d.dirty = false;
        d.state = "idle";
        d.stages = [];
        d.result = null;
      }
    }
  }
}

function ensureDiagnostics(runtime, options) {
  if (!runtime || !runtime.diagnosis) return Promise.resolve(null);
  const d = runtime.diagnosis;
  const opts = options && typeof options === "object" ? options : {};
  if (opts.refresh === true && d.state !== "running") resetDiagnosis(runtime, "refresh");
  if (d.state === "running" && d.promise) return d.promise;
  if (d.state === "done" && d.dirty !== true) return Promise.resolve(d);
  if (d.state === "failed") d.state = "idle";
  d.sequence += 1;
  const sequence = d.sequence;
  d.state = "running";
  d.startedAt = new Date().toISOString();
  d.finishedAt = null;
  d.error = "";
  d.dirty = false;
  d.stages = createDiagnosisStages();
  d.result = null;
  d.promise = runDiagnostics(runtime, sequence).catch(function (error) {
    if (sequence === d.sequence) {
      d.state = "failed";
      d.error = errText(error);
      d.finishedAt = new Date().toISOString();
      d.promise = null;
    }
    return d;
  });
  return d.promise;
}

async function buildState(runtime, options) {
  const opts = options && typeof options === "object" ? options : {};
  const state = await buildStateBase(runtime, opts);
  if (runtime.options && typeof runtime.options.enrichState === "function") {
    try {
      await runtime.options.enrichState(state, runtime, opts);
    } catch (error) {
      state.mergedStateError = errText(error);
    }
  }
  state.diagnosis = diagnosisSnapshot(runtime);
  return state;
}

// ── 写接口 ──────────────────────────────────────────────────────────────
function rescueLedgerPath(runtime) {
  return join(runtime.homeDir, "dshm-boot-rescue", RESCUE_LEDGER_FILENAME);
}

function invalidLedger() {
  return { ok: false, entries: Object.create(null), error: "救援停用台账无法读取或结构非法，请先在官方「设置 → 插件」核对。" };
}

async function readRescueLedger(runtime) {
  const entries = Object.create(null);
  const filename = rescueLedgerPath(runtime);
  try {
    if (!(await lstat(dirname(filename))).isDirectory()) return invalidLedger();
    const handle = await open(filename, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    let data;
    try {
      if (!(await handle.stat()).isFile()) return invalidLedger();
      data = JSON.parse(await handle.readFile("utf8"));
    } finally {
      await handle.close();
    }
    if (!data || typeof data !== "object" || Array.isArray(data) || data.version !== 1 ||
        Object.keys(data).length !== 2 || !data.entries || typeof data.entries !== "object" || Array.isArray(data.entries)) {
      return invalidLedger();
    }
    for (const [id, entry] of Object.entries(data.entries)) {
      if (!isValidRowId(id) || id === SELF_ENTRY_ID || id === PACKAGE_NAME || id.startsWith("@deepseek-ai/") ||
          !entry || typeof entry !== "object" || Array.isArray(entry) || Object.keys(entry).length !== 3 ||
          (entry.kind !== "added" && entry.kind !== "reactivated") || entry.disabledLine !== RESCUE_DISABLED_LINE ||
          typeof entry.rowLine !== "string" || /[\r\n\u0000]/.test(entry.rowLine)) {
        return invalidLedger();
      }
      const row = /^-\s+id:\s*(.*)$/.exec(entry.rowLine);
      if (!row || parseYamlScalar(row[1]) !== id) return invalidLedger();
      entries[id] = entry;
    }
  } catch (error) {
    if (!error || error.code !== "ENOENT") return invalidLedger();
  }
  return { ok: true, entries };
}

async function writeRescueLedger(runtime, entries, failureMessage) {
  const filename = rescueLedgerPath(runtime);
  const temporary = filename + ".tmp-" + String(process.pid) + "-" + randomUUID();
  let created = false;
  try {
    const directory = dirname(filename);
    await mkdir(directory, { recursive: true, mode: 0o700 });
    if (!(await lstat(directory)).isDirectory()) throw new Error("invalid rescue ledger directory");
    const handle = await open(temporary, "wx", 0o600);
    created = true;
    try {
      await handle.writeFile(JSON.stringify({ version: 1, entries }, null, 2) + "\n", "utf8");
      await handle.sync();
    } finally {
      await handle.close();
    }
    await rename(temporary, filename);
  } catch (_) {
    if (created) await unlink(temporary).catch(function () {});
    throw errorWithStatus(500, failureMessage, "rescue-ledger-write-failed");
  }
}

function findExactLedgerBlock(lines, entry) {
  const matches = [];
  for (let i = 0; i + 1 < lines.length; i++) {
    if (lines[i] !== entry.rowLine || lines[i + 1] !== entry.disabledLine || /^\s+\S/.test(lines[i + 2] || "")) continue;
    // Blank lines or unindented comments do not end a YAML row block.
    let next = i + 2;
    while (next < lines.length && (!lines[next].trim() || lines[next].trimStart().startsWith("#"))) next++;
    if (next === lines.length || !/^\s/.test(lines[next])) matches.push(i);
  }
  return matches;
}

function renderRestoreWithLedger(text, requested, entries) {
  const parsed = parseUserRows(text);
  if (!parsed.ok) throw errorWithStatus(422, "用户行文件结构无法安全解析：" + parsed.issue, "rows-invalid");
  const lines = parsed.format.body.split("\n");
  const markerState = classifyRescueMarkers(parsed.format.body, ROW_MARKER_PREFIX);
  const anomalies = new Set(markerState.anomalies.map(function (entry) { return entry.id; }));
  const effective = new Map(parsed.rows.map(function (row) { return [row.id, row]; }));
  const deleteLines = new Set();
  const enableLines = new Set();
  const restored = [];
  const pruneLedgerIds = [];
  const conflicts = [];

  for (const [id, entry] of Object.entries(entries)) {
    if (requested && !requested.has(id)) continue;
    const matches = findExactLedgerBlock(lines, entry);
    const last = effective.get(id);
    if (matches.length === 0 && (!last || !last.disabled) && !anomalies.has(id)) {
      pruneLedgerIds.push(id);
      continue;
    }
    if (matches.length !== 1 || !last || last.line !== matches[0] || anomalies.has(id)) {
      conflicts.push(id);
      continue;
    }
    const start = matches[0];
    if (start > 0 && lines[start - 1] === ROW_MARKER_PREFIX + id) deleteLines.add(start - 1);
    if (entry.kind === "added") {
      deleteLines.add(start);
      deleteLines.add(start + 1);
    } else {
      enableLines.add(start + 1);
    }
    restored.push(id);
    pruneLedgerIds.push(id);
  }

  if (conflicts.length) {
    throw errorWithStatus(409, "以下救援停用项在停用后已被外部修改或存在重复块，本次未做任何改动：" + conflicts.join("、") + "；请先在官方「设置 → 插件」核对。", "rescue-ledger-conflict");
  }
  const afterLedger = restored.length === 0 ? text : encodeText(lines.map(function (line, i) {
    return enableLines.has(i) ? "  disabled: false" : line;
  }).filter(function (_, i) { return !deleteLines.has(i); }).join("\n"), parsed.format);

  // 旧标记只处理不属于台账的 id；空 Set 表示不匹配任何行，而非全量回滚。
  const markerIds = new Set();
  for (const marker of markerState.active.concat(markerState.legacy)) {
    if (!Object.hasOwn(entries, marker.id) && (!requested || requested.has(marker.id))) markerIds.add(marker.id);
  }
  const legacy = removeRescueRows(afterLedger, markerIds, { markerPrefix: ROW_MARKER_PREFIX, mode: "all" });
  return { text: legacy.text, result: {
    restored: Array.from(new Set(restored.concat(legacy.result.restored))),
    cleanedMarkers: legacy.result.cleanedMarkers,
    anomalies: legacy.result.anomalies,
    pruneLedgerIds,
  } };
}

async function stateHandler(runtime, req, res) {
  try {
    if (!methodAllowed(req, res, "GET")) {
      return;
    }
    assertReadRequest(req);
    let query = null;
    try { query = new URL(req.url || "/", "http://localhost"); } catch (_) { query = null; }
    // view=rescue（或 fast=1）：失败页救援首页快路径。不等待重型备份列表/健康校验与插件全量扫描；
    // 基本框架、紧急备份入口与停用入口优先渲染；重型诊断由 /diagnostics 以真实阶段状态推进。
    const fast = !!(query && (query.searchParams.get("view") === "rescue" || query.searchParams.get("fast") === "1"));
    const state = await buildState(runtime, { fast: fast });
    state.view = fast ? "rescue" : "full";
    if (fast && runtime.diagnosis && runtime.diagnosis.state === "idle") {
      ensureDiagnostics(runtime).catch(function () { return undefined; });
    }
    if (!isLoopbackAddress(req && req.socket ? req.socket.remoteAddress : "")) {
      state.writable = false;
      state.readOnlyReason = "当前连接不是本机回环地址；救援配置变更默认禁用。";
      state.readOnlyReasonCode = "remote-mutation-disabled";
      for (const entry of state.entries) {
        entry.actionable = false;
      }
      state.counts = {
        entries: state.entries.length,
        actionable: 0,
        rescue: state.rescueRows.length,
        rescueLegacy: Array.isArray(state.rescueLegacyRows) ? state.rescueLegacyRows.length : 0,
        rescueAnomaly: Array.isArray(state.rescueAnomalies) ? state.rescueAnomalies.length : 0,
      };
    }
    json(res, 200, state);
  } catch (error) {
    json(res, error.statusCode || 500, { ok: false, error: errText(error), code: error.code || "state-error" });
  }
}

function currentBackupJob(runtime) {
  try {
    if (runtime && runtime.options && typeof runtime.options.getBackupJob === "function") {
      const job = runtime.options.getBackupJob();
      return job && typeof job === "object" ? job : null;
    }
  } catch (_) {
    // ignore
  }
  return null;
}

function jobBrief(job) {
  if (!job || typeof job !== "object") return null;
  return {
    id: typeof job.id === "string" ? job.id : null,
    kind: typeof job.kind === "string" ? job.kind : null,
    running: job.running === true,
    phase: typeof job.phase === "string" ? job.phase : null,
    percent: Number.isFinite(job.percent) ? job.percent : null,
    message: typeof job.message === "string" ? job.message.slice(0, 200) : "",
    startedAt: typeof job.startedAt === "string" ? job.startedAt : null,
  };
}

/**
 * 停用/回滚写入与备份/恢复任务互斥：
 *   · 备份任务运行中拒绝并返回真实任务信息；
 *   · 通过共享写入门禁与 startJob 互斥，避免检查与写入之间被并发任务插入。
 */
function acquireRescueWriteGate(runtime, label) {
  const job = currentBackupJob(runtime);
  if (job && job.running === true) {
    const busy = errorWithStatus(
      409,
      "已有任务在运行：" + String(job.kind || "任务") + "（" + String(job.phase || "?") + (Number.isFinite(job.percent) ? " " + job.percent + "%" : "") + "），请等待完成后再操作",
      "job-busy"
    );
    busy.job = jobBrief(job);
    throw busy;
  }
  const gate = runtime.writeGate;
  if (!gate) return function noop() {};
  if (gate.owner) {
    const busy = errorWithStatus(409, "另一项写入操作正在进行（" + String(gate.owner) + "），请稍后再试", "write-busy");
    busy.job = jobBrief(job);
    throw busy;
  }
  const owner = "rescue:" + label + ":" + Date.now() + ":" + Math.random().toString(16).slice(2);
  gate.owner = owner;
  let released = false;
  return function release() {
    if (released) return;
    released = true;
    if (gate.owner === owner) gate.owner = null;
  };
}

async function disableHandler(runtime, req, res) {
  try {
    if (!methodAllowed(req, res, "POST")) {
      return;
    }
    assertMutationRequest(req);
    const body = await readJsonBody(req);
    const ids = normalizeIds(body);
    // 写前校验只需要救援目录/权限/行状态；不走备份全量扫描（避免停用请求等待重型诊断）。
    const state = await buildState(runtime, { fast: true, requireInstalledScan: true });
    if (!state.writable) {
      throw errorWithStatus(503, state.readOnlyReason || "rescue is read-only", state.readOnlyReasonCode || "read-only");
    }
    const releaseGate = acquireRescueWriteGate(runtime, "disable");
    try {
      const ledger = await readRescueLedger(runtime);
      if (!ledger.ok) throw errorWithStatus(409, ledger.error, "rescue-ledger-unreadable");
      const byId = new Map(state.entries.map(function (entry) { return [entry.id, entry]; }));
      const anomalyIds = new Set((state.rescueAnomalies || []).map(function (item) {
        return item && typeof item.id === "string" ? item.id : "";
      }).filter(function (id) { return id.length > 0; }));
      const previouslyDisabled = new Set();
      for (const id of ids) {
        if (id === SELF_ENTRY_ID || id === PACKAGE_NAME) {
          throw errorWithStatus(409, PACKAGE_NAME + " cannot disable itself", "self-protected");
        }
        const entry = byId.get(id);
        if (!entry) {
          if (anomalyIds.has(id)) {
            throw errorWithStatus(409, "救援标记结构异常，拒绝自动写入：" + id, "rescue-marker-anomaly");
          }
          throw errorWithStatus(404, "unknown plugin row: " + id, "unknown-id");
        }
        if (entry.protected && entry.protectedReason === "self") {
          throw errorWithStatus(409, PACKAGE_NAME + " cannot disable itself", "self-protected");
        }
        if (entry.protected) {
          throw errorWithStatus(409, "protected row: " + id, "protected-id");
        }
        if (anomalyIds.has(id) || entry.rescueMarkerState === "anomaly") {
          throw errorWithStatus(409, "救援标记结构异常，拒绝自动写入：" + id, "rescue-marker-anomaly");
        }
        // 已停用的有效行允许幂等调用，但不可因外部改选而在同一次请求新增停用。
        if (!entry.actionable) {
          if (!entry.disabled) throw errorWithStatus(409, "row is not actionable: " + id, "not-actionable");
          previouslyDisabled.add(id);
        }
      }

      const target = await resolveTarget(runtime);
      if (target.mode === "readonly") {
        throw errorWithStatus(503, target.reason || "rescue is read-only", target.code || "read-only");
      }
      // 严格 rows-only：只写 .dshm-plugin-rows.yml；结构不可解析时前面已只读拒绝。
      const outcome = await mutateTextFile(target.rowsPath, function (text) {
        const rendered = renderDisableRows(text, ids);
        const ledgerWrites = Object.create(null);
        rendered.result.ledgerWrites = ledgerWrites;
        if (!rendered.result.changed) return rendered;
        const lines = textFormat(rendered.text).body.split("\n");
        const marks = new Map();
        for (let index = 0; index < lines.length; index++) {
          if (lines[index].startsWith(ROW_MARKER_PREFIX)) marks.set(lines[index].slice(ROW_MARKER_PREFIX.length), index);
        }
        for (const kind of ["added", "reactivated"]) {
          for (const id of rendered.result[kind]) {
            if (previouslyDisabled.has(id)) throw errorWithStatus(409, "停用状态已变化，请刷新后重试：" + id, "file-busy");
            const m = marks.get(id);
            const rowLine = m === undefined ? "" : lines[m + 1];
            const row = /^-\s+id:\s*(.*)$/.exec(rowLine || "");
            if (!row || parseYamlScalar(row[1]) !== id || lines[m + 2] !== RESCUE_DISABLED_LINE) {
              throw errorWithStatus(409, "无法确认救援停用块，未写入：" + id, "rescue-ledger-conflict");
            }
            ledgerWrites[id] = { kind, rowLine, disabledLine: RESCUE_DISABLED_LINE };
          }
        }
        return rendered;
      });
      if (Object.keys(outcome.ledgerWrites).length) {
        Object.assign(ledger.entries, outcome.ledgerWrites);
        await writeRescueLedger(runtime, ledger.entries, "停用行已写入用户行文件，但跨重启台账写入失败；未自动回滚，请到官方「设置 → 插件」核对。");
      }
      outcome.mode = "rows";
      const changed = outcome.changed === true;
      // 写后复核：mutateTextFile 已在返回前回读比对；这里再计算实际写入文件的 SHA 供诊断/测试核对。
      let rowsSha256 = "";
      try {
        rowsSha256 = sha256(await readFile(target.rowsPath, "utf8"));
      } catch (_) {
        rowsSha256 = "";
      }
      writeDiagnostic(
        runtime,
        "停用：mode=" + outcome.mode + " added=" + JSON.stringify(outcome.added) + " reactivated=" + JSON.stringify(outcome.reactivated) +
          " already=" + JSON.stringify(outcome.already) + " ids=" + JSON.stringify(ids) + " rowsPath=" + target.rowsPath + " rowsSha256=" + rowsSha256
      );
      const after = await buildState(runtime, { fast: true, requireInstalledScan: true });
      json(res, 200, {
        ok: true,
        mode: outcome.mode,
        disabled: outcome.added,
        reactivated: outcome.reactivated || [],
        already: outcome.already,
        rescueRows: after.rescueRows,
        rescueLegacyRows: after.rescueLegacyRows,
        rescueAnomalies: after.rescueAnomalies,
        warning: after.warning,
        rowsPath: target.rowsPath,
        rowsSha256: rowsSha256,
        changed,
        // verified 仅表示本次确有写入且写后按字节回读一致；无实际变更时不暗示执行了新的写入/回读。
        verified: changed,
        contentConsistency: changed ? "confirmed" : "no-change",
      });
    } finally {
      releaseGate();
    }
  } catch (error) {
    const payload = { ok: false, error: errText(error), code: error.code || "disable-failed" };
    if (error && error.job) payload.job = error.job;
    json(res, error.statusCode || 500, payload);
  }
}

async function restoreHandler(runtime, req, res) {
  try {
    if (!methodAllowed(req, res, "POST")) {
      return;
    }
    assertMutationRequest(req);
    const body = await readJsonBody(req);
    const ids = normalizeIds(body, { allowEmpty: true });
    const state = await buildState(runtime, { fast: true });
    if (!state.writable) {
      throw errorWithStatus(503, state.readOnlyReason || "rescue is read-only", state.readOnlyReasonCode || "read-only");
    }
    const releaseGate = acquireRescueWriteGate(runtime, "restore-rows");
    try {
      const ledger = await readRescueLedger(runtime);
      if (!ledger.ok) throw errorWithStatus(409, ledger.error, "rescue-ledger-unreadable");
      const target = await resolveTarget(runtime);
      if (target.mode === "readonly") {
        throw errorWithStatus(503, target.reason || "rescue is read-only", target.code || "read-only");
      }
      const requested = ids.length > 0 ? new Set(ids) : null;
      const result = await mutateTextFile(target.rowsPath, function (text) {
        return renderRestoreWithLedger(text, requested, ledger.entries);
      });
      if (result.pruneLedgerIds.length) {
        for (const id of result.pruneLedgerIds) delete ledger.entries[id];
        await writeRescueLedger(runtime, ledger.entries, "用户行的恢复结果已处理，但跨重启台账清理写入失败；请核对官方开关，重试可继续清理台账。");
      }
      let rowsSha256 = "";
      try {
        rowsSha256 = sha256(await readFile(target.rowsPath, "utf8"));
      } catch (_) {
        rowsSha256 = "";
      }
      const after = await buildState(runtime, { fast: true });
      const restored = result.restored || [];
      const cleanedMarkers = result.cleanedMarkers || [];
      const anomalies = result.anomalies || [];
      const changed = restored.length > 0 || cleanedMarkers.length > 0;
      writeDiagnostic(
        runtime,
        "恢复/清理：mode=" + target.mode + " restored=" + JSON.stringify(restored) + " cleanedMarkers=" + JSON.stringify(cleanedMarkers) +
          " anomalies=" + JSON.stringify(anomalies.map(function (item) { return item.id; })) + " rowsPath=" + target.rowsPath + " rowsSha256=" + rowsSha256
      );
      json(res, 200, {
        ok: true,
        mode: target.mode,
        restored,
        cleanedMarkers,
        anomalies,
        changed,
        rescueRows: after.rescueRows,
        rescueLegacyRows: after.rescueLegacyRows,
        rescueAnomalies: after.rescueAnomalies,
        rowsPath: target.rowsPath,
        rowsSha256: rowsSha256,
        verified: changed,
        contentConsistency: changed ? "confirmed" : "no-change",
      });
    } finally {
      releaseGate();
    }
  } catch (error) {
    const payload = { ok: false, error: errText(error), code: error.code || "restore-failed" };
    if (error && error.job) payload.job = error.job;
    json(res, error.statusCode || 500, payload);
  }
}

/**
 * 失败页派生诊断上报：客户端只发送从失败页提取的有限提示/命中的入口 id，
 * 不发送整页文本或聊天内容；Host 校验长度/数量并只保存在诊断证据中。
 */
async function diagnosisHandler(runtime, req, res) {
  try {
    if (!methodAllowed(req, res, "POST")) {
      return;
    }
    assertMutationRequest(req);
    const body = await readJsonBody(req);
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      throw errorWithStatus(400, "invalid diagnosis body", "invalid-diagnosis");
    }
    function cleanText(value, maxLength) {
      if (typeof value !== "string") return "";
      return value.replace(/[\u0000-\u001f\u007f]/g, " ").replace(/\s+/g, " ").trim().slice(0, maxLength);
    }
    function cleanList(value, maxItems, maxLength) {
      const output = [];
      if (!Array.isArray(value)) return output;
      for (const item of value) {
        if (output.length >= maxItems) break;
        const text = cleanText(item, maxLength);
        if (text && output.indexOf(text) === -1) output.push(text);
      }
      return output;
    }
    const hints = cleanList(body.hints, 64, 160);
    const reasonKinds = cleanList(body.reasonKinds, 12, 60);
    const failureTitle = cleanText(body.failureTitle, 120);
    const webBootSummary = cleanText(body.webBootSummary, 200);
    // r19.19：同源 POST 的合法 id 不再等于真实证据。Host 必须用当前条目目录核对
    // 上报 token 与条目 id/name/packageName/alias 的匹配；不能只做格式校验后全部采纳。
    // 兼容旧客户端：没有 matches 时，只有 matchedEntryIds 中每个 id 都能在 hints 中找到
    // 对应条目 token 才接受；否则丢弃并计入 rejectedMatches。
    let catalog = [];
    try {
      const snapshot = await buildState(runtime, { fast: true, requireInstalledScan: true });
      catalog = Array.isArray(snapshot.entries) ? snapshot.entries : [];
    } catch (_) {
      catalog = [];
    }
    const catalogById = new Map();
    for (const entry of catalog) {
      if (entry && typeof entry.id === "string" && entry.id) catalogById.set(entry.id, entry);
    }
    function findCatalogEntry(entryId) {
      if (typeof entryId !== "string" || !entryId) return null;
      return catalogById.get(entryId) || null;
    }
    function hintContainsToken(token) {
      if (typeof token !== "string" || !token) return false;
      for (const hint of hints) {
        if (hint === token) return true;
      }
      return false;
    }
    const verifiedMatches = [];
    const seenMatchKeys = new Set();
    let rejectedMatches = 0;
    function acceptMatch(entryId, token) {
      if (typeof entryId !== "string" || !entryId || !isValidRowId(entryId) || typeof token !== "string" || !token) {
        rejectedMatches += 1;
        return;
      }
      if (!hintContainsToken(token)) {
        // token 必须来自上报的失败页提示集合；不能凭一个未上报的 token 或裸 id 建立证据。
        rejectedMatches += 1;
        return;
      }
      const entry = findCatalogEntry(entryId);
      if (!entry || resolveEvidenceEntry(catalog, token) !== entry) {
        rejectedMatches += 1;
        return;
      }
      const key = entry.id + "\u0003" + token;
      if (seenMatchKeys.has(key)) return;
      seenMatchKeys.add(key);
      verifiedMatches.push({ entryId: entry.id, token: token, packageName: entry.packageName || "" });
    }
    if (Array.isArray(body.matches)) {
      const rawMatches = body.matches.slice(0, 128);
      for (const raw of rawMatches) {
        if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
          rejectedMatches += 1;
          continue;
        }
        const entryId = cleanText(raw.entryId !== undefined ? raw.entryId : raw.id, 200);
        const token = cleanText(raw.token, 160);
        acceptMatch(entryId, token);
      }
      // 即使客户端同时提交 matchedEntryIds，也不直接采纳；只接受经 matches 校验的条目。
      const claimedIds = cleanList(body.matchedEntryIds, 32, 200);
      for (const claimed of claimedIds) {
        if (!verifiedMatches.some(function (item) { return item.entryId === claimed; })) rejectedMatches += 1;
      }
    } else {
      // 旧客户端兼容路径：每个 claimed id 必须在 hints 中找到与该条目匹配的 token。
      const claimedIds = cleanList(body.matchedEntryIds, 32, 200).filter(function (id) {
        return isValidRowId(id);
      });
      for (const claimed of claimedIds) {
        const entry = findCatalogEntry(claimed);
        if (!entry) {
          rejectedMatches += 1;
          continue;
        }
        let matchedToken = "";
        for (const hint of hints) {
          if (resolveEvidenceEntry(catalog, hint) === entry) { matchedToken = hint; break; }
        }
        if (!matchedToken) {
          rejectedMatches += 1;
          continue;
        }
        acceptMatch(entry.id, matchedToken);
      }
    }
    // 先为每个独立行保留首次命中，再用剩余位置补充同一行的其他 token。
    const firstMatches = new Map();
    const moreMatches = [];
    for (const match of verifiedMatches) {
      if (firstMatches.has(match.entryId)) moreMatches.push(match);
      else firstMatches.set(match.entryId, match);
    }
    verifiedMatches.splice(0, verifiedMatches.length, ...[...firstMatches.values(), ...moreMatches].slice(0, 32));
    const matchedEntryIds = [];
    for (const match of verifiedMatches) {
      if (matchedEntryIds.indexOf(match.entryId) === -1) matchedEntryIds.push(match.entryId);
    }
    const diag = {
      at: new Date().toISOString(),
      source: "failure-page-text",
      evidenceSource: "failure-page-text",
      verified: true,
      verifiedMatches: verifiedMatches,
      rejectedMatches: rejectedMatches,
      failureTitle,
      webBootSummary,
      reasonKinds,
      hints,
      matchedEntryIds,
    };
    runtime.lastClientDiagnosis = diag;
    if (runtime.sharedDiagnostics) runtime.sharedDiagnostics.client = diag;
    // 失败页派生诊断更新：让懒诊断用最新的客户端提示重新汇总风险证据。
    resetDiagnosis(runtime, "client-diagnosis-updated");
    writeDiagnostic(
      runtime,
      "失败页诊断上报：hints=" + hints.length + " verifiedMatches=" + verifiedMatches.length + " rejectedMatches=" + rejectedMatches + " matchedEntryIds=" + matchedEntryIds.length + " reasonKinds=" + JSON.stringify(reasonKinds) +
        " failureTitle=" + JSON.stringify(failureTitle)
    );
    json(res, 200, { ok: true, accepted: true, hints: hints.length, verifiedMatches: verifiedMatches.length, rejectedMatches: rejectedMatches, matchedEntryIds: matchedEntryIds.length });
  } catch (error) {
    json(res, error.statusCode || 500, { ok: false, error: errText(error), code: error.code || "diagnosis-failed" });
  }
}

/**
 * 懒诊断接口（只读）：返回真实诊断状态与已完成的阶段；
 * 首次请求启动有界后台诊断（已安装插件扫描 → 启动图汇总 → 风险证据汇总），
 * 之后请求只读取状态/结果，不重复启动。阶段状态全部来自真实执行，不用假进度。
 */
async function diagnosticsStateHandler(runtime, req, res) {
  try {
    if (!methodAllowed(req, res, "GET")) return;
    assertReadRequest(req);
    let query = null;
    try { query = new URL(req.url || "/", "http://localhost"); } catch (_) { query = null; }
    const refresh = !!(query && query.searchParams.get("refresh") === "1");
    if (runtime.diagnosis.state !== "running") {
      ensureDiagnostics(runtime, { refresh: refresh }).catch(function () { return undefined; });
    }
    const snapshot = diagnosisSnapshot(runtime);
    const result = runtime.diagnosis && runtime.diagnosis.result ? runtime.diagnosis.result : null;
    // 阶段结果可能跨越 loader 恢复或失败页更新，复用目录并重新读取轻量实时证据。
    const current = { rescueAnomalies: runtime.lastDiagnosisAnomalies || [] };
    attachDiagnosisState(runtime, current, runtime.lastDiagnosisEntries || [], readLoaderEntries(runtime.ctx));
    const riskEvidenceForResponse = current.riskEvidence;
    json(res, 200, {
      ok: true,
      generatedAt: new Date().toISOString(),
      diagnosis: snapshot,
      bootDiagnosis: runtime.lastBootDiagnosis || null,
      bootDiagnosisAuthoritative: true,
      clientDiagnosis: runtime.lastClientDiagnosis || null,
      hostLoaderHistory: current.hostLoaderHistory,
      hostLoaderEvidence: current.hostLoaderEvidence,
      riskEvidence: riskEvidenceForResponse,
      riskEvidenceAuthoritative: true,
      riskEvidenceEmptyAuthoritative: riskEvidenceForResponse.length === 0,
      counts: result && result.counts ? result.counts : null,
      installedScan: result && result.installedScan ? result.installedScan : installedScanInfo(runtime.profileDir),
      timings: result && result.timings ? result.timings : null,
    });
  } catch (error) {
    json(res, error.statusCode || 500, { ok: false, error: errText(error), code: error.code || "diagnostics-error", diagnosis: diagnosisSnapshot(runtime) });
  }
}

// ── 页面注入 ────────────────────────────────────────────────────────────
function injectRescue(runtime, html) {
  try {
    if (typeof html !== "string") {
      return html;
    }
    // 在注入救援脚本之前先分析本次实际下发的启动图（含其他插件对 index-inject 的改写结果），
    // 只读诊断，不修改页面内容；失败只记录诊断，不伪造证据。
    // 相同 HTML 在 60 秒内不重复解析启动图（启动图/条目未变时证据保持不变）。
    const htmlSha = sha256(html);
    const now = Date.now();
    const cacheHit = runtime.lastBootHtmlSha === htmlSha && runtime.lastBootDiagnosis && runtime.lastBootAnalyzedAt && now - runtime.lastBootAnalyzedAt < BOOT_GRAPH_CACHE_TTL_MS;
    if (!cacheHit) {
      const beforeSignature = runtime.diag.bootGraphSignature || "";
      recordBootGraphDiagnosis(runtime, html);
      runtime.lastBootHtmlSha = htmlSha;
      runtime.lastBootAnalyzedAt = now;
      if ((runtime.diag.bootGraphSignature || "") !== beforeSignature) resetDiagnosis(runtime, "boot-graph-updated");
    }
    const source = html;
    if (source.indexOf(RESCUE_MARKER) !== -1) {
      return source;
    }
    const offset = source.lastIndexOf("</head>");
    if (offset === -1) {
      return source;
    }
    const meta = '<meta name="' + RESCUE_MARKER + '" content="' + RESCUE_MARKER + '">';
    const script = '<script defer src="' + ROUTE_PATH + '/client.js"></script>';
    const injected = source.slice(0, offset) + meta + "\n" + script + "\n" + source.slice(offset);
    runtime.injections += 1;
    if (runtime.injections === 1) {
      writeDiagnostic(runtime, "tapIndex：已向 index.html 注入救援脚本（" + ROUTE_PATH + "/client.js）");
    }
    return injected;
  } catch (error) {
    writeDiagnostic(runtime, "tapIndex：注入时异常（已返回原页面）：" + errText(error));
    return html;
  }
}

function previewHtml() {
  return "<!doctype html><html lang=\"zh-CN\"><head><meta charset=\"utf-8\">"
    + "<meta name=\"viewport\" content=\"width=device-width,initial-scale=1\">"
    + "<title>DSHM Boot Rescue 自检</title>"
    + "<style>html,body{margin:0;height:100%}body{font-family:system-ui,sans-serif}"
    + "#root{height:100%;display:grid;place-items:center;background:#f5f6f8;color:#1d232b}"
    + ".preview-card{border:1px solid rgba(0,0,0,.12);border-radius:14px;padding:24px 28px;background:#fff;max-width:560px}"
    + ".preview-wordmark{font-size:12px;font-weight:700;letter-spacing:.16em;margin-bottom:12px}"
    + ".preview-failed{font-weight:600;margin-bottom:8px}"
    + ".preview-item{font:12px/1.6 ui-monospace,Menlo,Consolas,monospace;color:#5b6570;white-space:pre-wrap}"
    + "</style></head><body data-dshm-boot-rescue-preview=\"1\"><div id=\"root\">"
    + "<div data-dsh-boot=\"\" class=\"preview-card\"><div class=\"preview-wordmark\">HARNESS</div>"
    + "<div class=\"preview-failed\">Failed to load plugins</div>"
    + "<div class=\"preview-item\">web boot: 1 entry did not activate</div>"
    + "<div class=\"preview-item\">dsh-market: pending (waiting for service: demo-service)</div>"
    + "</div></div>"
    + "<script defer src=\"" + ROUTE_PATH + "/client.js\"></script></body></html>";
}

// ── 路由 ────────────────────────────────────────────────────────────────
async function routeHandler(runtime, req, res) {
  try {
    const url = new URL(req && req.url ? req.url : "/", "http://localhost");
    let subpath = url.pathname;
    if (subpath.indexOf(ROUTE_PATH) === 0) {
      subpath = subpath.slice(ROUTE_PATH.length);
    }
    if (subpath === "" || subpath === "/") {
      res.writeHead(200, { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" });
      res.end("dshm-boot-rescue " + version + "\n");
      return;
    }
    if (subpath === "/client.js") {
      if (!methodAllowed(req, res, "GET")) {
        return;
      }
      const clientLocation = runtime.options && runtime.options.clientPath ? runtime.options.clientPath : new URL("./client.js", import.meta.url);
      const body = await readFile(clientLocation);
      res.writeHead(200, {
        "content-type": "application/javascript; charset=utf-8",
        "cache-control": "no-store",
        "x-content-type-options": "nosniff",
      });
      res.end(body);
      return;
    }
    if (subpath === "/health") {
      if (!methodAllowed(req, res, "GET")) {
        return;
      }
      json(res, 200, {
        ok: true,
        version,
        webServer: runtime.diag.webServer,
        loader: runtime.diag.loader,
        route: runtime.diag.route,
        tapIndex: runtime.diag.tapIndex,
        injections: runtime.injections,
        mode: runtime.readOnly ? "readonly" : "ready",
      });
      return;
    }
    if (subpath === "/preview") {
      if (!methodAllowed(req, res, "GET")) {
        return;
      }
      res.writeHead(200, {
        "content-type": "text/html; charset=utf-8",
        "cache-control": "no-store",
        "x-content-type-options": "nosniff",
        "content-security-policy": "default-src 'none'; script-src 'self'; style-src 'unsafe-inline'; connect-src 'self'; img-src 'self' data:; base-uri 'none'; form-action 'none'",
      });
      res.end(previewHtml());
      return;
    }
    if (subpath === "/state") {
      await stateHandler(runtime, req, res);
      return;
    }
    if (subpath === "/diagnosis") {
      await diagnosisHandler(runtime, req, res);
      return;
    }
    if (subpath === "/diagnostics") {
      await diagnosticsStateHandler(runtime, req, res);
      return;
    }
    if (subpath === "/disable") {
      await disableHandler(runtime, req, res);
      return;
    }
    if (subpath === "/restore") {
      await restoreHandler(runtime, req, res);
      return;
    }
    if (runtime.options && typeof runtime.options.extraRoute === "function") {
      try {
        if (await runtime.options.extraRoute(runtime, req, res, subpath)) {
          return;
        }
      } catch (error) {
        json(res, error.statusCode || 500, { ok: false, error: errText(error), code: error.code || "extra-route-error" });
        return;
      }
    }
    res.writeHead(404, { "cache-control": "no-store" });
    res.end();
  } catch (error) {
    json(res, error.statusCode || 500, { ok: false, error: errText(error), code: error.code || "route-error" });
  }
}

// ── 服务获取（绝不进入 pending） ────────────────────────────────────────
function attachWebServer(runtime, cleanups) {
  let webServer = null;
  try {
    webServer = runtime.ctx && typeof runtime.ctx.get === "function"
      ? runtime.ctx.get("webServer")
      : undefined;
  } catch (error) {
    runtime.diag.webServer = "error: " + errText(error);
  }
  if (!webServer || typeof webServer.register !== "function") {
    return false;
  }
  runtime.diag.webServer = "ok";
  writeDiagnostic(runtime, "webServer：已获取");
  try {
    const dispose = webServer.register({
      kind: "prefix",
      path: ROUTE_PATH,
      handler: function (req, res) { return routeHandler(runtime, req, res); },
    });
    if (typeof dispose === "function") {
      cleanups.push(dispose);
    }
    runtime.diag.route = "ok";
    writeDiagnostic(runtime, "路由注册：ok（" + ROUTE_PATH + "）");
  } catch (error) {
    runtime.diag.route = "failed: " + errText(error);
    writeDiagnostic(runtime, "路由注册：失败（已降级，不影响宿主）：" + errText(error));
  }
  try {
    if (typeof webServer.tapIndex !== "function") {
      throw new Error("webServer.tapIndex 不可用");
    }
    const dispose = webServer.tapIndex(function (html) {
      return injectRescue(runtime, html);
    });
    if (typeof dispose === "function") {
      cleanups.push(dispose);
    }
    runtime.diag.tapIndex = "ok";
    writeDiagnostic(runtime, "tapIndex：注册成功（等待 index.html 渲染时注入）");
  } catch (error) {
    runtime.diag.tapIndex = "failed: " + errText(error);
    writeDiagnostic(runtime, "tapIndex：失败（已降级，不影响宿主）：" + errText(error));
  }
  return true;
}

export async function attachRescue(ctx, options) {
  let runtime = null;
  try {
    if (!ctx || typeof ctx.effect !== "function") {
      try {
        console.error("[" + PACKAGE_NAME + "] apply：ctx.effect 不可用，跳过（不影响宿主启动）");
      } catch (_) {
        // ignore
      }
      return;
    }
    runtime = createRuntime(ctx);
    runtime.options = options || {};
    runtime.sharedDiagnostics = runtime.options.sharedDiagnostics && typeof runtime.options.sharedDiagnostics === "object" ? runtime.options.sharedDiagnostics : null;
    runtime.writeGate = runtime.options.writeGate && typeof runtime.options.writeGate === "object"
      ? runtime.options.writeGate
      : (runtime.sharedDiagnostics && runtime.sharedDiagnostics.writeGate && typeof runtime.sharedDiagnostics.writeGate === "object" ? runtime.sharedDiagnostics.writeGate : null);
    if (typeof runtime.options.onRescueRuntime === "function") {
      try { runtime.options.onRescueRuntime(runtime); } catch (_) { /* ignore */ }
    }
    ctx.effect(function () {
      const cleanups = [];
      let stopped = false;
      let attached = false;
      let timer = null;
      let attempts = 0;

      function cleanup() {
        stopped = true;
        if (timer) {
          clearTimeout(timer);
          timer = null;
        }
        while (cleanups.length > 0) {
          const dispose = cleanups.pop();
          try {
            if (typeof dispose === "function") {
              dispose();
            }
          } catch (_) {
            // ignore
          }
        }
      }

      function tryAttach() {
        if (stopped || attached) {
          return;
        }
        let webServer = null;
        try {
          webServer = typeof ctx.get === "function" ? ctx.get("webServer") : undefined;
        } catch (error) {
          runtime.diag.webServer = "error: " + errText(error);
        }
        if (!webServer || typeof webServer.register !== "function") {
          attempts += 1;
          if (runtime.diag.webServer !== "unavailable") {
            runtime.diag.webServer = "unavailable";
            writeDiagnostic(runtime, "webServer：暂不可用（等待 internal/service 事件并重试；插件自身不会进入 pending）");
          }
          if (attempts < SERVICE_WAIT_TRIES) {
            timer = setTimeout(tryAttach, SERVICE_WAIT_MS);
            try {
              if (timer && typeof timer.unref === "function") {
                timer.unref();
              }
            } catch (_) {
              // ignore
            }
          } else {
            runtime.diag.webServer = "unavailable(timeout)";
            writeDiagnostic(runtime, "webServer：等待超时，已降级为无路由 / 无注入模式（不影响宿主启动）");
          }
          return;
        }
        attached = true;
        attachWebServer(runtime, cleanups);
        if (typeof runtime.options.onAttach === "function") {
          try { runtime.options.onAttach(runtime); } catch (_) { /* ignore */ }
        }
      }

      try {
        resolveRuntimePaths(runtime);
      } catch (error) {
        runtime.readOnly = true;
        runtime.readOnlyReason = "救援插件初始化异常，已降级为只读：" + errText(error);
        runtime.readOnlyReasonCode = "init-error";
        writeDiagnostic(runtime, "初始化异常：" + errText(error));
      }

      try {
        const loader = typeof ctx.get === "function" ? ctx.get("loader") : undefined;
        runtime.diag.loader = loader && typeof loader.entries === "function" ? "ok" : "unavailable";
      } catch (error) {
        runtime.diag.loader = "error: " + errText(error);
      }
      writeDiagnostic(runtime, "loader：" + runtime.diag.loader);

      try {
        const dispose = ctx.on("internal/service", function (serviceName, impl) {
          if (!stopped && serviceName === "webServer" && impl) {
            tryAttach();
          }
        });
        if (typeof dispose === "function") {
          cleanups.push(dispose);
        }
      } catch (error) {
        writeDiagnostic(runtime, "internal/service 监听注册失败（改用定时重试）：" + errText(error));
      }

      tryAttach();
      return cleanup;
    }, PACKAGE_NAME + ": merged rescue routes and unified injected panel");
  } catch (error) {
    try {
      console.error("[" + PACKAGE_NAME + "] apply 失败（已忽略，不影响宿主启动）：" + errText(error));
    } catch (_) {
      // ignore
    }
  }
  return runtime;
}
