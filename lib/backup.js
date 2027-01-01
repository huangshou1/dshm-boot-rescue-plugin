// dshm-backup 备份引擎（backup）
//
// 职责：把 DSHM 的“会话日志 + 工作区注册表 + 工作区产出文件 + 附件 + 插件清单”
// 打成单个 ZIP，写完后重新读取校验，只有验证通过才发布为正式备份文件。
//
// 一致性策略：
//   · 会话日志是 append+fsync、多 zstd 帧拼接；按 core 的 readStableSnapshot 思路
//     lstat→O_NOFOLLOW 打开→句柄读取→复核 identity（dev/ino/size/mtimeNs/ctimeNs）；
//     同一普通文件内容变化重试一次，仍变化则保留读取前的 size 前缀并标记 stable=false；
//   · 逐帧解压校验 checksum；末尾不完整帧会标记 torn，仍按“不完整”记录，不静默丢弃；
//   · 所有 payload 先复制到 staging 并重新计算 SHA-256，再用 staging 打包，
//     避免“hash 一份、打包另一份”的竞态；
//   · 写入临时文件 → 重新读取并逐文件 SHA-256 校验 → 原子 rename → 写 .sha256 旁文件。


import { lstat, mkdir, open, readdir, readFile, realpath, rename, stat } from "node:fs/promises";
import { constants as fsConstants, createReadStream } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import * as fmt from "./format.js";
import * as util from "./util.js";
import { writeZip, listZip, hashZipEntries, readZipEntry, extractZip, ZIP_LIMIT } from "./zip.js";
import { materializeLoaderEntries } from "./coexistence.js";

export const BACKUP_SKIP_DIR_NAMES = util.DEFAULT_SKIP_DIR_NAMES;

function emptyProgress() {}

function normalizeProgress(onProgress) {
  return typeof onProgress === "function" ? onProgress : emptyProgress;
}

/**
 * 容量口径（全部为“≤ 允许、> 拒绝”，与各写入器/校验器一致）：
 *   maxPayloadBytes        manifest.contents 中会话+附件+工作区文件的明文 size 之和
 *   maxZipPlainBytes      ZIP 全部条目的解压后 size 之和（含 manifest/registry/plugins）
 *   maxArchiveBytes       最终 ZIP 文件字节数
 *   maxSingleEntryBytes   单个条目解压后 size
 *   maxEntries            ZIP 条目数
 *   maxManifestBytes      manifest.json 单条目读取/复验上限
 * 可选注入只允许“收紧”，绝不能高于生产硬上限（测试用小值，不生成 4 GiB 文件）。
 */
function normalizeBackupLimits(options) {
  var source = options && typeof options === "object" ? options : {};
  function pick(key, hardCap) {
    var value = source[key];
    if (value === undefined) return hardCap;
    if (!Number.isSafeInteger(value) || value <= 0) throw util.errorWithCode("BACKUP_LIMIT_INVALID", "容量上限注入值非法：" + key, 500);
    return Math.min(value, hardCap);
  }
  return {
    maxPayloadBytes: pick("maxPayloadBytes", fmt.MAX_BACKUP_BYTES),
    maxZipPlainBytes: pick("maxZipPlainBytes", fmt.MAX_BACKUP_BYTES),
    maxArchiveBytes: pick("maxArchiveBytes", ZIP_LIMIT.maxTotalBytes),
    maxSingleEntryBytes: pick("maxSingleEntryBytes", ZIP_LIMIT.maxSingleEntryBytes),
    maxEntries: pick("maxEntries", fmt.MAX_ZIP_ENTRIES),
    maxManifestBytes: pick("maxManifestBytes", fmt.MAX_MANIFEST_BYTES),
  };
}

function topContributors(list) {
  if (!Array.isArray(list) || list.length === 0) return "";
  var sample = list.slice(0, 3).map(function (item) {
    return item.label + "=" + item.size + "B";
  });
  return "；主要占用：" + sample.join("，");
}

function capacityError(code, category, actual, limit, list, statusCode) {
  var message =
    "备份容量超限（" + category + "）：实际 " + actual + " 字节，上限 " + limit + " 字节" +
    topContributors(list) +
    "。备份未发布；不会自动删除用户文件，请先清理后重试。";
  var error = util.errorWithCode(code, message, statusCode || 413);
  error.capacity = { category: category, actual: actual, limit: limit };
  return error;
}

function checkPayloadCapacity(bytes, limits, category, largest) {
  if (bytes > limits.maxPayloadBytes) throw capacityError("BACKUP_TOO_LARGE", category, bytes, limits.maxPayloadBytes, largest, 413);
}

function checkZipPlainCapacity(bytes, limits, category) {
  if (bytes > limits.maxZipPlainBytes) throw capacityError("BACKUP_TOO_LARGE", category + "（ZIP 全部条目明文）", bytes, limits.maxZipPlainBytes, [], 413);
}

function checkSingleEntryCapacity(size, label, limits) {
  if (size > limits.maxSingleEntryBytes) {
    throw capacityError("ZIP_LIMIT", "单条目 " + label, size, limits.maxSingleEntryBytes, [], 413);
  }
}

function checkEntryCountCapacity(count, limits) {
  if (count > limits.maxEntries) {
    throw capacityError("ZIP_LIMIT", "ZIP 条目数", count, limits.maxEntries, [], 413);
  }
}

function noteLargest(list, label, size) {
  if (!Array.isArray(list) || typeof size !== "number" || !isFinite(size)) return;
  list.push({ label: String(label), size: size });
  list.sort(function (a, b) {
    return b.size - a.size;
  });
  if (list.length > 8) list.length = 8;
}

function compressionForName(name) {
  if (/\.(json|jsonl|md|txt|yml|yaml|log|csv|tsv|xml|js|mjs|cjs|css|html)$/i.test(name)) return "deflate";
  return "store";
}

function isRegularSessionFile(info) {
  return info.isFile() && !info.isSymbolicLink();
}

function sameSessionNode(a, b) {
  return a.dev === b.dev && a.ino === b.ino;
}

function unsafeSessionArtifact(reason) {
  return util.errorWithCode("SESSION_ARTIFACT_UNSAFE", reason, 409);
}

function isSessionPathError(error) {
  return error && (error.code === "ENOENT" || error.code === "ENOTDIR" || error.code === "ELOOP");
}

async function lstatSessionPath(path) {
  try {
    return await lstat(path, { bigint: true });
  } catch (error) {
    if (!isSessionPathError(error)) throw error;
    throw unsafeSessionArtifact("会话路径已消失或无法确认目录/文件身份");
  }
}

async function assertSessionDirectories(directories) {
  for (var i = 0; i < directories.length; i += 1) {
    var directory = directories[i];
    var current = await lstatSessionPath(directory.path);
    if (!current.isDirectory() || current.isSymbolicLink() || !sameSessionNode(directory.identity, current)) {
      throw unsafeSessionArtifact("会话目录身份已变化或不再是普通目录");
    }
  }
}

/** 只从验证过的普通文件句柄读取；路径或 inode 更换不作为普通写入波动重试。 */
async function readStableSessionArtifact(artifact, limits) {
  if (!fsConstants.O_NOFOLLOW || !fsConstants.O_NONBLOCK) {
    throw unsafeSessionArtifact("运行时不支持安全打开会话工件");
  }
  for (var attempt = 0; attempt <= 1; attempt += 1) {
    await assertSessionDirectories(artifact.directories);
    var before = await lstatSessionPath(artifact.filePath);
    if (!isRegularSessionFile(before) || !sameSessionNode(artifact.fileIdentity, before)) {
      throw unsafeSessionArtifact("会话工件身份已变化或不再是普通文件");
    }
    var handle;
    try {
      handle = await open(artifact.filePath, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW | fsConstants.O_NONBLOCK);
    } catch (error) {
      if (!isSessionPathError(error)) throw error;
      throw unsafeSessionArtifact("会话工件无法按原身份无跟随打开");
    }
    try {
      var opened = await handle.stat({ bigint: true });
      if (!isRegularSessionFile(opened) || !sameSessionNode(before, opened)) {
        throw unsafeSessionArtifact("会话文件句柄与扫描到的普通文件身份不一致");
      }
      await assertSessionDirectories(artifact.directories);
      if (!util.identityEqual(before, opened) && attempt === 0) continue;
      var size = Number(opened.size);
      checkSingleEntryCapacity(size, "会话 " + artifact.id, limits);
      checkPayloadCapacity(size, limits, "会话明文", [{ label: artifact.id, size: size }]);
      // 读取打开时长度，不追读并发追加；读后再确认完整身份，必要时重试并截前缀。
      var bytes = Buffer.allocUnsafe(size);
      var length = 0;
      while (length < size) {
        var chunk = await handle.read(bytes, length, Math.min(size - length, 16 * 1024 * 1024), length);
        if (chunk.bytesRead === 0) break;
        length += chunk.bytesRead;
      }
      var after = await handle.stat({ bigint: true });
      await assertSessionDirectories(artifact.directories);
      var pathAfter = await lstatSessionPath(artifact.filePath);
      if (!isRegularSessionFile(after) || !isRegularSessionFile(pathAfter) ||
          !sameSessionNode(before, after) || !sameSessionNode(after, pathAfter)) {
        throw unsafeSessionArtifact("会话读取后文件路径或句柄身份已变化");
      }
      if (length === size && util.identityEqual(before, opened) && util.identityEqual(opened, after) &&
          util.identityEqual(after, pathAfter)) {
        return { bytes: bytes, stable: true };
      }
      if (attempt === 1) return { bytes: bytes.subarray(0, Math.min(length, Number(before.size))), stable: false };
    } finally {
      await handle.close();
    }
  }
}

/** 扫描 DSH_HOME/sessions，仅 lstat 会话工件，不读取正文。 */
export async function scanSessionArtifacts(paths, options) {
  var settings = options || {};
  var tolerateErrors = settings.tolerateErrors === true;
  var strictLayout = settings.strictLayout === true;
  var warnings = [];
  var strictErrors = [];
  var artifacts = [];
  var incompleteSessions = [];
  function rejectArtifact(message) {
    warnings.push(message + "（已跳过）");
    strictErrors.push(message);
  }
  var projectNames = null;
  var sessionsRoot;
  try {
    sessionsRoot = await lstat(paths.sessionsDir, { bigint: true });
    if (!sessionsRoot.isDirectory() || sessionsRoot.isSymbolicLink()) {
      warnings.push("sessions 不是普通目录或是符号链接（已跳过）");
      return { artifacts: artifacts, warnings: warnings, known: false, strictErrors: ["invalid-sessions-directory"] };
    }
    projectNames = await readdir(paths.sessionsDir, { withFileTypes: true });
  } catch (error) {
    if (error && error.code === "ENOENT") {
      return { artifacts: artifacts, warnings: ["sessions 目录不存在"], known: true, absent: true, strictErrors: strictErrors };
    }
    var readFailure = "sessions 目录读取失败：" + util.errText(error);
    if (tolerateErrors) {
      return { artifacts: artifacts, warnings: warnings.concat([readFailure]), known: false, absent: false, strictErrors: [readFailure] };
    }
    throw error;
  }
  projectNames.sort(function (a, b) {
    return a.name < b.name ? -1 : a.name > b.name ? 1 : 0;
  });
  for (var i = 0; i < projectNames.length; i += 1) {
    var project = projectNames[i];
    if (!project.isDirectory()) {
      if (!project.isFile()) rejectArtifact("异常会话项目目录项（符号链接或非常规文件）：" + project.name);
      else if (strictLayout) strictErrors.push("unknown-session-project-entry");
      continue;
    }
    var projectDir = join(paths.sessionsDir, project.name);
    var sessionNames = null;
    var projectIdentity;
    try {
      projectIdentity = await lstat(projectDir, { bigint: true });
      if (!projectIdentity.isDirectory() || projectIdentity.isSymbolicLink()) {
        rejectArtifact("会话项目不是普通目录或是符号链接：" + project.name);
        continue;
      }
      sessionNames = await readdir(projectDir, { withFileTypes: true });
    } catch (error) {
      var projectError = "会话项目目录读取失败：" + project.name + "：" + util.errText(error);
      warnings.push(projectError + "（已跳过）");
      strictErrors.push(projectError);
      continue;
    }
    sessionNames.sort(function (a, b) {
      return a.name < b.name ? -1 : a.name > b.name ? 1 : 0;
    });
    for (var j = 0; j < sessionNames.length; j += 1) {
      var sessionEntry = sessionNames[j];
      if (!sessionEntry.isDirectory()) {
        if (!sessionEntry.isFile()) rejectArtifact("异常会话目录项（符号链接或非常规文件）：" + project.name + "/" + sessionEntry.name);
        else if (strictLayout) strictErrors.push("unknown-session-entry");
        continue;
      }
      var sessionDir = join(projectDir, sessionEntry.name);
      var decodedId = fmt.decodeSegment(sessionEntry.name);
      if (decodedId === null) {
        var nameError = "无法解析会话目录名：" + project.name + "/" + sessionEntry.name;
        warnings.push(nameError + "（已跳过）");
        strictErrors.push(nameError);
        continue;
      }
      var fileNames = null;
      var sessionIdentity;
      try {
        sessionIdentity = await lstat(sessionDir, { bigint: true });
        if (!sessionIdentity.isDirectory() || sessionIdentity.isSymbolicLink()) {
          rejectArtifact("会话不是普通目录或是符号链接：" + project.name + "/" + sessionEntry.name);
          continue;
        }
        fileNames = await readdir(sessionDir);
      } catch (error) {
        var sessionError = "会话目录读取失败：" + sessionEntry.name + "：" + util.errText(error);
        warnings.push(sessionError + "（已跳过）");
        strictErrors.push(sessionError);
        continue;
      }
      var zstdArtifact = null;
      var plainArtifact = null;
      var unsupported = [];
      var unsafeArtifact = false;
      for (var k = 0; k < fileNames.length; k += 1) {
        var fileName = fileNames[k];
        var m = /^session\.v(\d+)\.jsonl(\.zstd)?$/.exec(fileName);
        if (!m) continue;
        var filePath = join(sessionDir, fileName);
        var artifactName = project.name + "/" + sessionEntry.name + "/" + fileName;
        var info;
        try {
          info = await lstat(filePath, { bigint: true });
        } catch (error) {
          rejectArtifact("无法确认会话工件类型：" + artifactName + "：" + util.errText(error));
          unsafeArtifact = true;
          continue;
        }
        if (!isRegularSessionFile(info)) {
          rejectArtifact("会话工件不是普通文件或是符号链接：" + artifactName);
          unsafeArtifact = true;
          continue;
        }
        if (m[1] !== String(fmt.SESSION_FORMAT_VERSION)) {
          unsupported.push(fileName);
          continue;
        }
        var candidate = { filePath: filePath, identity: info };
        if (m[2] === ".zstd") zstdArtifact = candidate;
        else plainArtifact = candidate;
      }
      if (unsupported.length > 0) {
        var unsupportedError = "发现非 v" + fmt.SESSION_FORMAT_VERSION + " 会话工件：" + sessionEntry.name + " -> " + unsupported.join(",");
        warnings.push(unsupportedError + "（首版不迁移，已跳过）");
        strictErrors.push(unsupportedError);
      }
      var chosen = zstdArtifact || plainArtifact;
      if (!chosen) {
        if (unsafeArtifact) incompleteSessions.push({ id: decodedId, reason: "存在不安全或无法核实的会话工件（已跳过）" });
        else rejectArtifact("会话目录内没有可识别的 v" + fmt.SESSION_FORMAT_VERSION + " 日志文件：" + sessionEntry.name);
        continue;
      }
      artifacts.push({
        id: decodedId,
        sessionDir: sessionDir,
        filePath: chosen.filePath,
        compression: zstdArtifact ? "zstd" : "none",
        projectDir: project.name,
        projectPath: projectDir,
        fileIdentity: chosen.identity,
        directories: [
          { path: paths.sessionsDir, identity: sessionsRoot },
          { path: projectDir, identity: projectIdentity },
          { path: sessionDir, identity: sessionIdentity },
        ],
      });
    }
  }
  return { artifacts: artifacts, warnings: warnings, known: true, absent: false, strictErrors: strictErrors, incompleteSessions: incompleteSessions };
}

async function countStoredSessions(paths) {
  var scan = await scanSessionArtifacts(paths);
  return { count: scan.artifacts.length, warnings: scan.warnings };
}

/**
 * 生成一次备份。runtime 由 index.js 提供：
 *   { paths, versions, config, logger, onProgress }
 * 返回报告对象；失败抛错（错误带 code），并清理本次 staging。
 */
export async function createBackup(runtime, kind, options) {
  var settings = options && typeof options === "object" ? options : {};
  // r19.17：失败时只清理本次备份自己的 staging 目录，绝不清理 stagingRoot 下其它任务
  // （旧实现会误删正在进行的增量恢复所重建的 snapshot.zip，导致 ENOENT）。
  var jobId = typeof settings.__backupJobId === "string" && settings.__backupJobId.length > 0
    ? settings.__backupJobId
    : "backup-" + util.randomSuffix();
  var innerOptions = Object.assign({}, settings, { __backupJobId: jobId });
  try {
    return await createBackupInner(runtime, kind, innerOptions);
  } catch (error) {
    try {
      await removeOwnedStaging(runtime.paths.stagingRoot, jobId);
    } catch (_) {
      // 清理失败不覆盖原始错误
    }
    throw error;
  }
}

/** 只删除指定 job 自己的 staging 目录（路径由 jobId 固定，不接受外部文件名）。 */
async function removeOwnedStaging(stagingRoot, jobId) {
  if (typeof stagingRoot !== "string" || stagingRoot.length === 0) return;
  if (typeof jobId !== "string" || !/^backup-[0-9a-f]{8}$/.test(jobId)) return;
  var target = join(stagingRoot, jobId);
  try {
    await util.removeTreeStrict(target);
  } catch (_) {
    // 清理失败不覆盖原始错误
  }
}

/**
 * 备份类型/来源必须来自单一明确判定：
 *   · 生产调用传入完整的 decision 对象；
 *   · 直接引擎调用若传字符串 kind，必须同时给出与 kind 精确匹配的 triggerSource/action
 *     （即同一个 BACKUP_ACTIONS 判定）；不允许根据默认参数或上一个任务猜测。
 */
function resolveCreateBackupDecision(kindOrDecision, options) {
  var settings = options && typeof options === "object" ? options : {};
  if (fmt.isObject(kindOrDecision)) {
    if (!fmt.isValidBackupDecision(kindOrDecision)) {
      throw util.errorWithCode("BACKUP_DECISION_INVALID", "备份判定无效（类型/来源/自动属性必须来自服务端单一判定）：" + JSON.stringify(kindOrDecision), 500);
    }
    return Object.assign({}, kindOrDecision);
  }
  if (typeof kindOrDecision === "string") {
    var requestedAction = typeof settings.action === "string" && settings.action.length > 0 ? settings.action : "";
    if (!requestedAction && typeof settings.triggerSource === "string" && settings.triggerSource.length > 0) requestedAction = settings.triggerSource;
    var decision = requestedAction ? fmt.backupDecisionFor(requestedAction) : null;
    if (decision && decision.kind === kindOrDecision) return decision;
    if (settings.decision && fmt.isValidBackupDecision(settings.decision, undefined, kindOrDecision)) {
      return Object.assign({}, settings.decision);
    }
  }
  throw util.errorWithCode(
    "BACKUP_DECISION_REQUIRED",
    "备份类型与来源必须由同一个明确判定提供（kind/decision/action 不一致或缺失）；拒绝按默认参数猜测",
    500
  );
}

function limitText(value, maxLength) {
  var text = typeof value === "string" ? value.replace(/[\u0000-\u001f\u007f]/g, " ").replace(/\s+/g, " ").trim() : "";
  var max = Number.isSafeInteger(maxLength) && maxLength > 0 ? maxLength : 240;
  return text.length > max ? text.slice(0, max) + "…" : text;
}

function sanitizeBootDiagnosisForEvidence(boot) {
  if (!fmt.isObject(boot)) return null;
  function sanitizeBuckets(list, maxBuckets) {
    var out = [];
    if (!Array.isArray(list)) return out;
    for (var i = 0; i < list.length && out.length < maxBuckets; i += 1) {
      var item = list[i];
      if (!fmt.isObject(item) || !fmt.isNonEmptyString(item.pluginId)) continue;
      var riskItems = [];
      var srcItems = Array.isArray(item.items) ? item.items : [];
      for (var j = 0; j < srcItems.length && riskItems.length < 20; j += 1) {
        var risk = srcItems[j];
        if (!fmt.isObject(risk)) continue;
        riskItems.push({
          category: limitText(risk.category, 80) || "boot-graph-structure",
          label: limitText(risk.label, 160) || "启动图结构异常证据",
          source: limitText(risk.source, 120) || "served-index-html",
          evidence: limitText(risk.evidence, 600),
          action: limitText(risk.action, 240) || "冷重启后确认启动图恢复；不要自动卸载任何插件。",
        });
      }
      out.push({
        pluginId: limitText(item.pluginId, 200),
        redirectTargets: Array.isArray(item.redirectTargets) ? item.redirectTargets.slice(0, 20).map(function (id) { return limitText(id, 200); }) : [],
        missingRow: item.missingRow === true,
        items: riskItems,
      });
    }
    return out;
  }
  function sanitizeAnomalyList(list, maxItems) {
    var out = [];
    if (!Array.isArray(list)) return out;
    for (var i = 0; i < list.length && out.length < maxItems; i += 1) {
      var item = list[i];
      if (!fmt.isObject(item)) continue;
      var entry = {
        category: limitText(item.category, 80) || "boot-graph-anomaly",
        label: limitText(item.label, 160) || "启动图结构异常",
        source: limitText(item.source, 120) || "served-index-html",
        evidence: limitText(item.evidence, 600),
        action: limitText(item.action, 240) || "仅结构异常诊断；责任插件未确定；冷重启后复核。",
      };
      if (Array.isArray(item.affectedIds)) entry.affectedIds = item.affectedIds.slice(0, 20).map(function (id) { return limitText(id, 200); });
      if (Array.isArray(item.culpritPackages)) entry.culpritPackages = item.culpritPackages.slice(0, 20).map(function (id) { return limitText(id, 200); });
      out.push(entry);
    }
    return out;
  }
  function sanitizeRows(list, maxItems) {
    var out = [];
    if (!Array.isArray(list)) return out;
    for (var i = 0; i < list.length && out.length < maxItems; i += 1) {
      var row = list[i];
      if (!fmt.isObject(row)) continue;
      out.push({
        id: limitText(row.id, 200),
        url: limitText(row.url, 300),
        packages: Array.isArray(row.packages) ? row.packages.slice(0, 20).map(function (p) { return limitText(p, 200); }) : [],
      });
    }
    return out;
  }
  return {
    available: boot.ok !== false,
    at: typeof boot.at === "string" ? limitText(boot.at, 60) : "",
    reason: limitText(boot.reason || "", 200),
    tamperDetected: boot.tamperDetected === true,
    pluginTamperDetected: boot.pluginTamperDetected === true,
    pristineAvailable: boot.pristineAvailable === true,
    servedRowCount: Number.isFinite(boot.servedRowCount) ? boot.servedRowCount : 0,
    pristineRowCount: Number.isFinite(boot.pristineRowCount) ? boot.pristineRowCount : 0,
    redirectCount: Number.isFinite(boot.redirectCount) ? boot.redirectCount : 0,
    coreRedirectCount: Number.isFinite(boot.coreRedirectCount) ? boot.coreRedirectCount : 0,
    missingRowCount: Number.isFinite(boot.missingRowCount) ? boot.missingRowCount : 0,
    addedRowCount: Number.isFinite(boot.addedRowCount) ? boot.addedRowCount : 0,
    changedRowCount: Number.isFinite(boot.changedRowCount) ? boot.changedRowCount : 0,
    fieldChangeCount: Number.isFinite(boot.fieldChangeCount) ? boot.fieldChangeCount : 0,
    batchAnomalyCount: Number.isFinite(boot.batchAnomalyCount) ? boot.batchAnomalyCount : 0,
    unknownDiagnosticCount: Number.isFinite(boot.unknownDiagnosticCount) ? boot.unknownDiagnosticCount : 0,
    affectedEntryCount: Number.isFinite(boot.affectedEntryCount) ? boot.affectedEntryCount : 0,
    unattributedCount: Number.isFinite(boot.unattributedCount) ? boot.unattributedCount : 0,
    bootGraphRelatedEntryIds: Array.isArray(boot.bootGraphRelatedEntryIds)
      ? boot.bootGraphRelatedEntryIds.slice(0, 80).map(function (id) { return limitText(id, 200); })
      : [],
    implicated: sanitizeBuckets(boot.implicated, 30),
    affectedEntries: sanitizeBuckets(boot.affectedEntries, 50),
    unattributedAnomalies: sanitizeAnomalyList(boot.unattributedAnomalies, 80),
    batchAnomalies: sanitizeAnomalyList(boot.batchAnomalies, 30),
    missingRows: sanitizeRows(boot.missingRows, 50),
    addedRows: sanitizeRows(boot.addedRows, 50),
    redirects: Array.isArray(boot.redirects) ? boot.redirects.slice(0, 20).map(function (r) {
      if (!fmt.isObject(r)) return null;
      return {
        targetId: limitText(r.targetId || "", 200),
        targetProtected: r.targetProtected === true,
        combo: r.combo === true,
        url: limitText(r.url || "", 300),
        packages: Array.isArray(r.packages) ? r.packages.slice(0, 20).map(function (p) { return limitText(p, 200); }) : [],
        culpritPackages: Array.isArray(r.culpritPackages) ? r.culpritPackages.slice(0, 20).map(function (p) { return limitText(p, 200); }) : [],
        thirdPartyCulpritPackages: Array.isArray(r.thirdPartyCulpritPackages) ? r.thirdPartyCulpritPackages.slice(0, 20).map(function (p) { return limitText(p, 200); }) : [],
        coreCulpritPackages: Array.isArray(r.coreCulpritPackages) ? r.coreCulpritPackages.slice(0, 20).map(function (p) { return limitText(p, 200); }) : [],
        pristineUrl: limitText(r.pristineUrl || "", 300),
        category: limitText(r.category || "", 80),
        label: limitText(r.label || "", 160),
        evidence: limitText(r.evidence || "", 600),
      };
    }).filter(function (item) { return item !== null; }) : [],
  };
}

function sanitizeClientDiagnosisForEvidence(client) {
  if (!fmt.isObject(client)) return null;
  function strings(value, maxItems, maxLength) {
    var out = [];
    if (!Array.isArray(value)) return out;
    for (var i = 0; i < value.length && out.length < maxItems; i += 1) {
      var text = limitText(value[i], maxLength);
      if (text && out.indexOf(text) === -1) out.push(text);
    }
    return out;
  }
  var verifiedMatches = [];
  var sourceMatches = Array.isArray(client.verifiedMatches) ? client.verifiedMatches : (Array.isArray(client.matches) ? client.matches : []);
  for (var i = 0; i < sourceMatches.length && verifiedMatches.length < 32; i += 1) {
    var match = sourceMatches[i];
    if (!fmt.isObject(match)) continue;
    var entryId = limitText(match.entryId !== undefined ? match.entryId : match.id, 200);
    var token = limitText(match.token, 160);
    if (!entryId || !token) continue;
    if (verifiedMatches.some(function (m) { return m.entryId === entryId && m.token === token; })) continue;
    verifiedMatches.push({ entryId: entryId, token: token, packageName: limitText(match.packageName || "", 200) });
  }
  var verified = client.verified === true && verifiedMatches.length > 0;
  return {
    available: true,
    at: typeof client.at === "string" ? limitText(client.at, 60) : "",
    source: "failure-page-text",
    evidenceSource: "failure-page-text",
    verified: verified,
    verifiedMatches: verified ? verifiedMatches : [],
    rejectedMatches: Number.isSafeInteger(client.rejectedMatches) && client.rejectedMatches >= 0 ? client.rejectedMatches : 0,
    failureTitle: limitText(client.failureTitle || "", 120),
    webBootSummary: limitText(client.webBootSummary || "", 200),
    reasonKinds: strings(client.reasonKinds, 12, 80),
    hints: strings(client.hints, 32, 160),
    // 旧客户端/旧运行时可能没有 verifiedMatches；保留其 matchedEntryIds 仅用于历史迁移，
    // 不能作为强失败页文本证据（verified=false，恢复/风险计算时降级为历史派生提示）。
    matchedEntryIds: verified
      ? verifiedMatches.map(function (m) { return m.entryId; }).filter(function (id, idx, arr) { return arr.indexOf(id) === idx; })
      : strings(client.matchedEntryIds, 32, 200),
  };
}

// ── r19.15 增量链辅助：自动全量/增量决策、故障证据合并、链指纹 ─────────────

export const MAX_CHAIN_LENGTH = 5000;
const CHAIN_ID_PATTERN = /^[0-9a-f]{16,64}$/;

function newChainId() {
  // 16 位小写十六进制（64 bit 随机），满足 format.validateManifest 的 16-64 位要求。
  return (util.randomSuffix() + util.randomSuffix()).toLowerCase();
}

function isHex64Text(value) {
  return typeof value === "string" && /^[0-9a-f]{64}$/.test(value);
}

function canonicalChainValue(value) {
  if (Array.isArray(value)) return value.map(canonicalChainValue);
  if (value !== null && typeof value === "object") {
    var out = {};
    var keys = Object.keys(value).sort();
    for (var i = 0; i < keys.length; i += 1) out[keys[i]] = canonicalChainValue(value[keys[i]]);
    return out;
  }
  return value;
}

/** 链指纹：对按链顺序排列的 {name,sha256,size,manifestSha} 做 SHA-256。 */
export function chainFingerprintOf(members) {
  var list = [];
  if (Array.isArray(members)) {
    for (var i = 0; i < members.length; i += 1) {
      var m = members[i] || {};
      list.push({
        name: typeof m.name === "string" ? m.name : "",
        sha256: typeof m.sha256 === "string" ? m.sha256 : "",
        size: Number.isSafeInteger(m.size) ? m.size : 0,
        manifestSha: typeof m.manifestSha === "string" ? m.manifestSha : "",
      });
    }
  }
  return util.sha256Buffer(Buffer.from(JSON.stringify(list), "utf8"));
}

/** 只读取 manifest 元数据（不做 ZIP 全量校验），供清理分组/最新基线选择等廉价路径使用。 */
export async function readManifestMetaOnly(file) {
  var meta = {
    ok: false, kind: null, formatVersion: null, subtype: null, incremental: null,
    createdAt: null, backupAction: null, error: "",
  };
  try {
    var bytes = await readZipEntry(file, fmt.MANIFEST_ENTRY);
    var parsed = JSON.parse(bytes.toString("utf8"));
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      meta.error = "manifest 不是对象";
      return meta;
    }
    meta.ok = true;
    meta.kind = typeof parsed.kind === "string" ? parsed.kind : null;
    meta.formatVersion = Number.isSafeInteger(parsed.formatVersion) ? parsed.formatVersion : null;
    meta.subtype = fmt.backupSubtypeOf(parsed);
    meta.createdAt = typeof parsed.createdAt === "string" && !isNaN(Date.parse(parsed.createdAt)) ? parsed.createdAt : null;
    meta.backupAction = typeof parsed.backupAction === "string" ? parsed.backupAction : null;
    if (fmt.isObject(parsed.incremental)) {
      var inc = parsed.incremental;
      meta.incremental = {
        chainId: typeof inc.chainId === "string" ? inc.chainId : null,
        index: Number.isSafeInteger(inc.index) ? inc.index : null,
        isFullBaseline: inc.isFullBaseline === true,
        baselineFile: typeof inc.baselineFile === "string" ? inc.baselineFile : null,
        parentFile: typeof inc.parentFile === "string" ? inc.parentFile : null,
      };
    }
  } catch (error) {
    meta.error = util.errText(error);
  }
  return meta;
}

/** 插件 payload 元数据（不含文件清单），用于判断增量是否只有元数据变化。 */
function pluginPayloadMetadataOf(payloads) {
  var out = [];
  if (!Array.isArray(payloads)) return out;
  for (var i = 0; i < payloads.length; i += 1) {
    var p = payloads[i];
    if (!fmt.isObject(p)) { out.push(null); continue; }
    out.push({
      id: p.id, name: p.name, version: p.version, kind: p.kind,
      source: p.source, installRelPath: p.installRelPath, entryPrefix: p.entryPrefix,
      bundle: p.bundle === true, patch: p.patch || "", available: p.available,
      issue: p.issue || "",
      dependencyIds: Array.isArray(p.dependencyIds) ? p.dependencyIds.slice() : [],
      requiredBy: Array.isArray(p.requiredBy) ? p.requiredBy.slice() : [],
      missingDependencies: Array.isArray(p.missingDependencies) ? p.missingDependencies.slice() : [],
    });
  }
  return out;
}

function incrementalTombstoneSet(manifest) {
  var set = {};
  if (fmt.backupSubtypeOf(manifest) !== "incremental") return set;
  var inc = manifest && manifest.incremental;
  var list = inc && Array.isArray(inc.tombstones) ? inc.tombstones : [];
  for (var i = 0; i < list.length; i += 1) {
    if (list[i] && typeof list[i].entry === "string") set[list[i].entry] = true;
  }
  return set;
}

export function pluginPayloadSha256(payload) {
  if (!fmt.isObject(payload) || !Array.isArray(payload.files)) return null;
  var files = payload.files.filter(fmt.isObject).slice().sort(function (a, b) {
    var pa = String(a.path || "");
    var pb = String(b.path || "");
    return pa < pb ? -1 : pa > pb ? 1 : 0;
  });
  if (!files.length) return null;
  var lines = [];
  for (var i = 0; i < files.length; i += 1) {
    lines.push(String(files[i].path || "") + "\u0000" + String(Number.isSafeInteger(files[i].size) ? files[i].size : 0) + "\u0000" + String(files[i].sha256 || ""));
  }
  return util.sha256Buffer(Buffer.from(lines.join("\n"), "utf8"));
}

function collectPluginEvidenceMeta(payloads) {
  var byId = Object.create(null);
  var byName = Object.create(null);
  if (!Array.isArray(payloads)) return { byId: byId, byName: byName };
  for (var i = 0; i < payloads.length; i += 1) {
    var p = payloads[i];
    if (!fmt.isObject(p) || p.kind !== "plugin" || typeof p.id !== "string" || !p.id) continue;
    var entry = {
      id: p.id,
      name: typeof p.name === "string" && p.name ? p.name : p.id,
      version: typeof p.version === "string" && p.version ? p.version : null,
      payloadSha256: pluginPayloadSha256(p),
    };
    byId[p.id] = entry;
    byName[entry.name] = entry.name in byName ? null : entry;
  }
  return { byId: byId, byName: byName };
}

function lookupPluginEvidenceMeta(meta, pluginId, pluginName) {
  if (!meta) return null;
  if (typeof pluginId === "string" && meta.byId[pluginId]) return meta.byId[pluginId];
  if (typeof pluginName === "string" && meta.byName[pluginName]) return meta.byName[pluginName];
  if (typeof pluginId === "string" && meta.byName[pluginId]) return meta.byName[pluginId];
  if (typeof pluginId === "string") {
    var owners = Object.values(meta.byId).filter(function (entry) {
      return pluginId.startsWith(entry.id + "/") || pluginId.startsWith(entry.name + "/");
    });
    if (owners.length === 1) return owners[0];
  }
  return null;
}

function evidenceRecordKey(record) {
  return [
    record.pluginId || "",
    record.sourceType || "",
    record.role || "",
    record.capturedAt || "",
    record.chainId || "",
    record.chainIndex === null || record.chainIndex === undefined ? "" : String(record.chainIndex),
    record.version || "",
    record.payloadSha256 || "",
    record.category || "",
    record.evidence || "",
  ].join("\u0003");
}

function makeEvidenceRecord(meta, pluginId, pluginName, opts) {
  var o = opts && typeof opts === "object" ? opts : {};
  var found = lookupPluginEvidenceMeta(meta, pluginId, pluginName);
  var displayId = typeof pluginId === "string" && pluginId ? pluginId : (found ? found.id : pluginName || "");
  if (!displayId) return null;
  return {
    pluginId: limitText(displayId, 200),
    pluginName: limitText(pluginName || (found ? found.name : displayId), 200),
    version: o.version !== undefined ? (typeof o.version === "string" && o.version ? limitText(o.version, 80) : null) : (found && found.version ? limitText(found.version, 80) : null),
    payloadSha256: o.payloadSha256 !== undefined ? (typeof o.payloadSha256 === "string" && o.payloadSha256 ? o.payloadSha256 : null) : (found && found.payloadSha256 ? found.payloadSha256 : null),
    capturedAt: typeof o.capturedAt === "string" && !isNaN(Date.parse(o.capturedAt)) ? o.capturedAt : util.nowIso(),
    sourceType: limitText(o.sourceType || "unknown", 80),
    status: o.status === "historical" ? "historical" : "current",
    role: o.role === "affected" ? "affected" : (o.role === "caution" ? "caution" : "culprit"),
    category: limitText(o.category || "evidence", 100),
    label: limitText(o.label || o.category || "证据", 200),
    source: limitText(o.source || o.sourceType || "unknown", 160),
    evidence: limitText(o.evidence || "", 800),
    action: limitText(o.action || "冷重启后确认实际状态；不要自动卸载任何插件。", 300),
    chainId: o.chainId === undefined ? null : o.chainId,
    chainIndex: Number.isSafeInteger(o.chainIndex) ? o.chainIndex : null,
  };
}

function buildCurrentEvidenceRecords(boot, client, hostLoader, rescueAnomalies, pluginMeta, capturedAt) {
  var records = [];
  var seen = {};
  function add(pluginId, pluginName, opts) {
    var record = makeEvidenceRecord(pluginMeta, pluginId, pluginName, opts);
    if (!record) return;
    var key = evidenceRecordKey(record);
    if (seen[key]) return;
    seen[key] = true;
    records.push(record);
  }
  var bootAt = boot && typeof boot.at === "string" ? boot.at : capturedAt;
  var bootImplicated = boot && Array.isArray(boot.implicated) ? boot.implicated : [];
  for (var bi = 0; bi < bootImplicated.length && records.length < 200; bi += 1) {
    var img = bootImplicated[bi] || {};
    if (typeof img.pluginId !== "string" || !img.pluginId) continue;
    var imgItems = Array.isArray(img.items) ? img.items : [];
    for (var bj = 0; bj < imgItems.length && records.length < 200; bj += 1) {
      var item = imgItems[bj] || {};
      add(img.pluginId, img.pluginId, {
        capturedAt: bootAt,
        sourceType: "boot-graph",
        role: "culprit",
        category: item.category || "boot-graph-structure",
        label: item.label || "启动图结构异常证据",
        source: item.source || boot.pristineSource || "served-index-html",
        evidence: item.evidence || "",
        action: item.action || "保持停用并建议卸载该插件；冷重启后确认启动图恢复。",
      });
    }
  }
  var bootAffected = boot && Array.isArray(boot.affectedEntries) ? boot.affectedEntries : [];
  for (var ai = 0; ai < bootAffected.length && records.length < 200; ai += 1) {
    var aff = bootAffected[ai] || {};
    if (typeof aff.pluginId !== "string" || !aff.pluginId) continue;
    var affItems = Array.isArray(aff.items) ? aff.items : [];
    for (var aj = 0; aj < affItems.length && records.length < 200; aj += 1) {
      var affItem = affItems[aj] || {};
      add(aff.pluginId, aff.pluginId, {
        capturedAt: bootAt,
        sourceType: "boot-graph",
        role: "affected",
        category: affItem.category || "boot-graph-affected",
        label: affItem.label || "启动图受影响条目",
        source: affItem.source || boot.pristineSource || "served-index-html",
        evidence: affItem.evidence || "",
        action: affItem.action || "受影响条目：责任插件未确定，不要自动卸载该插件；冷重启后确认。",
      });
    }
  }
  if (client && client.verified === true && Array.isArray(client.verifiedMatches)) {
    var clientAt = typeof client.at === "string" ? client.at : capturedAt;
    for (var ci = 0; ci < client.verifiedMatches.length && records.length < 200; ci += 1) {
      var match = client.verifiedMatches[ci] || {};
      if (typeof match.entryId !== "string" || !match.entryId || typeof match.token !== "string" || !match.token) continue;
      add(match.entryId, match.packageName || match.token, {
        capturedAt: clientAt,
        sourceType: "failure-page-text",
        role: "culprit",
        category: "client-boot-failure",
        label: "失败页文本命中（Host 校验 token 与条目一致）",
        source: "failure-page-text",
        evidence: "失败页文本 token “" + String(match.token).slice(0, 100) + "” 经 Host 校验与该插件 id/名称/包名/别名一致" +
          (client.failureTitle ? "（失败页标题：" + String(client.failureTitle).slice(0, 60) + "）" : ""),
        action: "保持停用并建议卸载该插件；冷重启后确认。",
      });
    }
  }
  if (hostLoader && Array.isArray(hostLoader.failedEntries)) {
    var hostAt = typeof hostLoader.at === "string" ? hostLoader.at : capturedAt;
    for (var hi = 0; hi < hostLoader.failedEntries.length && records.length < 200; hi += 1) {
      var failed = hostLoader.failedEntries[hi] || {};
      var failedId = typeof failed.id === "string" && failed.id ? failed.id : (typeof failed.name === "string" ? failed.name : "");
      if (!failedId) continue;
      add(failedId, failed.name || failedId, {
        capturedAt: hostAt,
        sourceType: "host-loader",
        role: "culprit",
        category: "loader-failure",
        label: "存在明确加载失败证据",
        source: "host-loader",
        evidence: "宿主 loader 扫描：条目 " + failedId + " fiber.state=" + String(failed.state === undefined ? "failed" : failed.state),
        action: "排除或卸载该插件后冷重启。",
      });
    }
  }
  var anomalies = Array.isArray(rescueAnomalies) ? rescueAnomalies : [];
  for (var ri = 0; ri < anomalies.length && records.length < 200; ri += 1) {
    var anomaly = anomalies[ri] || {};
    if (typeof anomaly.id !== "string" || !anomaly.id) continue;
    add(anomaly.id, anomaly.id, {
      capturedAt: capturedAt,
      sourceType: "rescue-anomaly",
      role: "caution",
      category: "rescue-anomaly",
      label: "既有救援异常记录",
      source: "rescue-anomaly",
      evidence: "既有救援标记异常：" + String(anomaly.reason || "invalid marker block").slice(0, 160),
      action: "检查并清理该插件异常救援标记；冷重启后确认。",
    });
  }
  return records.slice(0, 200);
}

/** 将祖先/旧 manifest 的证据转换为 historical 记录；当前快照字段绝不与祖先合并。 */
function collectHistoricalEvidenceRecords(fault, fallbackCapturedAt, chainId, chainIndex) {
  var out = [];
  var seen = {};
  function add(record) {
    if (!record || typeof record.pluginId !== "string" || !record.pluginId) return;
    var key = evidenceRecordKey(record);
    if (seen[key]) return;
    seen[key] = true;
    if (out.length < 300) out.push(record);
  }
  if (!fmt.isObject(fault)) return out;
  var baseAt = typeof fault.capturedAt === "string" && !isNaN(Date.parse(fault.capturedAt)) ? fault.capturedAt : (typeof fallbackCapturedAt === "string" && !isNaN(Date.parse(fallbackCapturedAt)) ? fallbackCapturedAt : util.nowIso());
  var hasNewSchema = Array.isArray(fault.currentEvidence) || Array.isArray(fault.historicalEvidence);
  if (Array.isArray(fault.currentEvidence)) {
    for (var ci = 0; ci < fault.currentEvidence.length; ci += 1) {
      var cur = fault.currentEvidence[ci];
      if (!fmt.isObject(cur)) continue;
      add(makeEvidenceRecord(null, cur.pluginId || cur.id, cur.pluginName || cur.name, {
        capturedAt: cur.capturedAt || baseAt,
        version: cur.version,
        payloadSha256: cur.payloadSha256,
        sourceType: cur.sourceType || "unknown",
        status: "historical",
        role: cur.role || "culprit",
        category: cur.category || "evidence",
        label: cur.label || cur.category || "历史证据",
        source: cur.source || cur.sourceType || "unknown",
        evidence: cur.evidence || "",
        action: cur.action || "仅历史证据；冷重启后确认当前状态。",
        chainId: cur.chainId !== undefined && cur.chainId !== null ? cur.chainId : (chainId || null),
        chainIndex: Number.isSafeInteger(cur.chainIndex) ? cur.chainIndex : (Number.isSafeInteger(chainIndex) ? chainIndex : null),
      }));
    }
  }
  if (Array.isArray(fault.historicalEvidence)) {
    for (var hi = 0; hi < fault.historicalEvidence.length; hi += 1) {
      var hist = fault.historicalEvidence[hi];
      if (!fmt.isObject(hist)) continue;
      add(makeEvidenceRecord(null, hist.pluginId || hist.id, hist.pluginName || hist.name, {
        capturedAt: hist.capturedAt || baseAt,
        version: hist.version,
        payloadSha256: hist.payloadSha256,
        sourceType: hist.sourceType || "unknown",
        status: "historical",
        role: hist.role || "culprit",
        category: hist.category || "evidence",
        label: hist.label || hist.category || "历史证据",
        source: hist.source || hist.sourceType || "unknown",
        evidence: hist.evidence || "",
        action: hist.action || "仅历史证据；冷重启后确认当前状态。",
        chainId: hist.chainId !== undefined && hist.chainId !== null ? hist.chainId : (chainId || null),
        chainIndex: Number.isSafeInteger(hist.chainIndex) ? hist.chainIndex : (Number.isSafeInteger(chainIndex) ? chainIndex : null),
      }));
    }
  }
  if (!hasNewSchema) {
    // 旧 schema（r19.18 及以前）：无法证明当前/祖先边界；全部降级为历史证据，不参与当前强告警。
    var boot = fmt.isObject(fault.bootGraph) ? fault.bootGraph : null;
    if (boot) {
      var bootAt = typeof boot.at === "string" && !isNaN(Date.parse(boot.at)) ? boot.at : baseAt;
      var lists = [["implicated", "culprit"], ["affectedEntries", "affected"]];
      for (var bl = 0; bl < lists.length; bl += 1) {
        var list = Array.isArray(boot[lists[bl][0]]) ? boot[lists[bl][0]] : [];
        for (var bi = 0; bi < list.length; bi += 1) {
          var bucket = list[bi] || {};
          if (typeof bucket.pluginId !== "string" || !bucket.pluginId) continue;
          var items = Array.isArray(bucket.items) ? bucket.items : [];
          for (var bj = 0; bj < items.length; bj += 1) {
            var item = items[bj] || {};
            add(makeEvidenceRecord(null, bucket.pluginId, bucket.pluginId, {
              capturedAt: bootAt,
              sourceType: "boot-graph",
              status: "historical",
              role: lists[bl][1] === "culprit" && bucket.missingRow === true ? "affected" : lists[bl][1],
              category: item.category || "boot-graph-structure",
              label: item.label || "历史启动图结构证据",
              source: item.source || "served-index-html",
              evidence: item.evidence || "",
              action: "仅历史证据；冷重启后确认当前启动图。",
              chainId: chainId || null,
              chainIndex: Number.isSafeInteger(chainIndex) ? chainIndex : null,
            }));
          }
        }
      }
    }
    var client = fmt.isObject(fault.clientFailure) ? fault.clientFailure : null;
    if (client) {
      var clientAt = typeof client.at === "string" && !isNaN(Date.parse(client.at)) ? client.at : baseAt;
      if (client.verified === true && Array.isArray(client.verifiedMatches)) {
        for (var cm = 0; cm < client.verifiedMatches.length; cm += 1) {
          var m = client.verifiedMatches[cm] || {};
          if (!m.entryId) continue;
          add(makeEvidenceRecord(null, m.entryId, m.entryId, {
            capturedAt: clientAt,
            sourceType: "failure-page-text",
            status: "historical",
            role: "culprit",
            category: "client-boot-failure",
            label: "历史失败页文本命中（原始 token 已校验）",
            source: "failure-page-text",
            evidence: "历史失败页 token “" + String(m.token || "").slice(0, 100) + "”；原始时间 " + clientAt,
            action: "仅历史证据；冷重启后确认当前状态。",
            chainId: chainId || null,
            chainIndex: Number.isSafeInteger(chainIndex) ? chainIndex : null,
          }));
        }
      } else {
        var oldIds = Array.isArray(client.matchedEntryIds) ? client.matchedEntryIds : [];
        for (var oi = 0; oi < oldIds.length; oi += 1) {
          if (typeof oldIds[oi] !== "string" || !oldIds[oi]) continue;
          add(makeEvidenceRecord(null, oldIds[oi], oldIds[oi], {
            capturedAt: clientAt,
            sourceType: "historical-derived",
            status: "historical",
            role: "affected",
            category: "historical-derived",
            label: "历史派生提示（旧失败页提示，原始来源不可验证）",
            source: "historical-derived",
            evidence: "旧备份只记录了失败页派生的插件提示 " + String(oldIds[oi]).slice(0, 160) + "，无法证明其来自真实失败页文本匹配；不得继续作为独立失败页文本强证据。",
            action: "仅历史提示；如需当前结论，请核对当前启动图/loader 日志；不要仅凭旧提示卸载插件。",
            chainId: chainId || null,
            chainIndex: Number.isSafeInteger(chainIndex) ? chainIndex : null,
          }));
        }
      }
    }
    var host = fmt.isObject(fault.hostLoader) ? fault.hostLoader : null;
    if (host) {
      var hostAt = typeof host.at === "string" && !isNaN(Date.parse(host.at)) ? host.at : baseAt;
      var failed = Array.isArray(host.failedEntries) ? host.failedEntries : [];
      for (var hf = 0; hf < failed.length; hf += 1) {
        var fe = failed[hf] || {};
        var feId = String(fe.id || fe.name || "");
        if (!feId) continue;
        add(makeEvidenceRecord(null, feId, fe.name || feId, {
          capturedAt: hostAt,
          sourceType: "host-loader",
          status: "historical",
          role: "culprit",
          category: "loader-failure",
          label: "历史宿主加载失败证据",
          source: "host-loader",
          evidence: "历史宿主 loader 扫描：fiber.state=" + String(fe.state || "failed"),
          action: "仅历史证据；冷重启后确认当前状态。",
          chainId: chainId || null,
          chainIndex: Number.isSafeInteger(chainIndex) ? chainIndex : null,
        }));
      }
    }
    var anomalies = Array.isArray(fault.rescueAnomalies) ? fault.rescueAnomalies : [];
    for (var ra = 0; ra < anomalies.length; ra += 1) {
      var anomaly = anomalies[ra] || {};
      if (typeof anomaly.id !== "string" || !anomaly.id) continue;
      add(makeEvidenceRecord(null, anomaly.id, anomaly.id, {
        capturedAt: baseAt,
        sourceType: "rescue-anomaly",
        status: "historical",
        role: "caution",
        category: "rescue-anomaly",
        label: "历史救援异常记录",
        source: "rescue-anomaly",
        evidence: "历史救援标记异常：" + String(anomaly.reason || "").slice(0, 160),
        action: "仅历史记录；当前状态需重新只读检查。",
        chainId: chainId || null,
        chainIndex: Number.isSafeInteger(chainIndex) ? chainIndex : null,
      }));
    }
  }
  return out;
}

/**
 * r19.19：当前快照证据与历史证据分开保存，不再对当前字段做并集/OR。
 * 当前快照字段只来自本次备份创建时的运行时；祖先证据只进入 historicalEvidence。
 */
export function mergeFaultEvidence(currentEvidence, ancestorEvidences) {
  if (!fmt.isObject(currentEvidence)) return currentEvidence;
  var merged = JSON.parse(JSON.stringify(currentEvidence));
  merged.schemaVersion = 2;
  merged.capturedAt = typeof merged.capturedAt === "string" && !isNaN(Date.parse(merged.capturedAt)) ? merged.capturedAt : util.nowIso();
  merged.currentEvidence = Array.isArray(merged.currentEvidence) ? merged.currentEvidence : [];
  var historical = Array.isArray(merged.historicalEvidence) ? merged.historicalEvidence.slice() : [];
  var seen = {};
  for (var hs = 0; hs < historical.length; hs += 1) seen[evidenceRecordKey(historical[hs])] = true;
  var ancestors = Array.isArray(ancestorEvidences) ? ancestorEvidences : [];
  for (var i = 0; i < ancestors.length; i += 1) {
    var anc = ancestors[i];
    if (!fmt.isObject(anc)) continue;
    var wrapper = anc.evidence || anc.faultEvidence ? anc : { evidence: anc, chainId: null, chainIndex: null };
    var fault = wrapper.evidence || wrapper.faultEvidence || null;
    if (!fmt.isObject(fault)) continue;
    var chainId = typeof wrapper.chainId === "string" && wrapper.chainId ? wrapper.chainId : null;
    var chainIndex = Number.isSafeInteger(wrapper.chainIndex) ? wrapper.chainIndex : (Number.isSafeInteger(wrapper.index) ? wrapper.index : null);
    var records = collectHistoricalEvidenceRecords(fault, fault.capturedAt, chainId, chainIndex);
    for (var r = 0; r < records.length && historical.length < 300; r += 1) {
      var key = evidenceRecordKey(records[r]);
      if (seen[key]) continue;
      seen[key] = true;
      historical.push(records[r]);
    }
  }
  merged.historicalEvidence = historical;
  // 当前字段保持 currentEvidence 的本次快照，不从祖先补空/OR。
  return merged;
}

export function annotateFaultEvidenceChain(fault, chainId, chainIndex) {
  if (!fmt.isObject(fault)) return fault;
  var cid = typeof chainId === "string" && chainId ? chainId : null;
  var idx = Number.isSafeInteger(chainIndex) ? chainIndex : null;
  if (Array.isArray(fault.currentEvidence)) {
    for (var i = 0; i < fault.currentEvidence.length; i += 1) {
      var record = fault.currentEvidence[i];
      if (!fmt.isObject(record)) continue;
      if (!record.chainId && cid) record.chainId = cid;
      if (!Number.isSafeInteger(record.chainIndex) && idx !== null) record.chainIndex = idx;
    }
  }
  if (Array.isArray(fault.historicalEvidence)) {
    for (var j = 0; j < fault.historicalEvidence.length; j += 1) {
      var hist = fault.historicalEvidence[j];
      if (!fmt.isObject(hist)) continue;
      if (hist.chainId === undefined) hist.chainId = null;
      if (hist.chainIndex === undefined) hist.chainIndex = null;
    }
  }
  if (fault.chainMeta === undefined) fault.chainMeta = { chainId: cid, chainIndex: idx };
  return fault;
}

/** 单成员点健康判断（与旧 readBackupHealth 的健康口径一致；不校验 ZIP）。 */
function pointHealthOfManifest(manifest) {
  var healthIssues = [];
  var bad = [];
  var contents = manifest && manifest.contents && typeof manifest.contents === "object" ? manifest.contents : {};
  if (manifest && manifest.health !== undefined) {
    if (!manifest.health || typeof manifest.health !== "object" || Array.isArray(manifest.health)) {
      healthIssues.push("manifest.health 字段非法");
    } else {
      if (manifest.health.healthy !== true) healthIssues.push("备份自身健康标记为不健康");
      if (!Array.isArray(manifest.health.issues)) healthIssues.push("manifest.health.issues 非法");
      else if (manifest.health.issues.length > 0) {
        healthIssues.push("备份记录了 " + manifest.health.issues.length + " 项扫描/健康异常");
      }
      if (Array.isArray(manifest.health.incompleteSessions) && manifest.health.incompleteSessions.length > 0) {
        healthIssues.push("备份记录了 " + manifest.health.incompleteSessions.length + " 个不完整/不稳定会话");
      }
    }
  }
  if (!Array.isArray(contents.sessions)) {
    healthIssues.push("manifest 缺少会话清单");
  } else {
    if (contents.sessions.length === 0) bad.push({ id: "zero-sessions", reason: "零会话备份，无法证明会话集合完整" });
    for (var i = 0; i < contents.sessions.length; i += 1) {
      var s = contents.sessions[i];
      if (!s || s.complete !== true || s.stable !== true || s.torn === true) {
        bad.push({
          id: s && typeof s.id === "string" ? s.id : "unknown",
          reason: s && s.incompleteReason ? s.incompleteReason : (s && s.torn === true ? "torn" : (s && s.stable === false ? "unstable" : "incomplete")),
        });
      }
    }
  }
  var reasons = [];
  if (healthIssues.length > 0) reasons = reasons.concat(healthIssues);
  if (bad.length > 0) {
    reasons.push("包含不完整/不稳定/零会话：" + bad.slice(0, 5).map(function (item) { return item.id + "(" + item.reason + ")"; }).join(","));
  }
  return {
    healthy: healthIssues.length === 0 && bad.length === 0,
    healthIssues: healthIssues,
    incompleteSessions: bad,
    reason: reasons.join("；"),
  };
}

function configuredWorkspaceScope(runtime) {
  var settings = runtime && runtime.settingsState && runtime.settingsState.settings;
  return settings && settings.includeWorkspaceFiles === false ? "excluded" : "included";
}

function manifestWorkspaceScope(manifest) {
  // 旧包不带范围标志，等同于开启工作区文件备份。
  return manifest.workspaceScope === "excluded" ? "excluded" : "included";
}

/**
 * 自动健康基线全量/增量决策（只读；任何异常都静默回退 full 新链，绝不阻断自动备份）。
 * 规则（incrementalEvery = N，1..20）：
 *   N <= 1                → 永远 full（cycle-disabled，无增量收益）；
 *   最新基线是 v1/非 v2     → full 新链（legacy-parent / no-v2-parent）；
 *   最新基线链校验失败/不健康/容量异常 → full 新链（chain-invalid:...）；
 *   工作区文件范围变化   → full 新链（workspace-scope-changed）；
 *   最新 index >= N        → full 新链（cycle-full）；
 *   否则                   → incremental，index = 最新 index + 1。
 * 返回 {mode, reason, incrementalEvery, nextIndex, chainId, parent, baselineFile?, baselineSha256?,
 *       chainFingerprint?, chainBytes, chainLength, ancestorFaultEvidence}
 */
export async function resolveAutoIncrementalPlan(runtime, incrementalEvery, options) {
  var settings = options && typeof options === "object" ? options : {};
  var workspaceScope = settings[CHAIN_VERIFICATION] ? settings.workspaceScope : configuredWorkspaceScope(runtime);
  var every = Number.isSafeInteger(incrementalEvery) ? incrementalEvery : 0;
  var base = {
    mode: "full",
    reason: "no-baseline",
    incrementalEvery: every,
    nextIndex: 0,
    chainId: newChainId(),
    parent: null,
    baselineFile: null,
    baselineSha256: null,
    chainFingerprint: null,
    chainBytes: 0,
    chainLength: 1,
    ancestorFaultEvidence: [],
  };
  if (every <= 1) {
    base.reason = "cycle-disabled";
    return base;
  }
  var backupDir = runtime && runtime.paths ? runtime.paths.backupDir : null;
  if (typeof backupDir !== "string" || backupDir.length === 0) {
    base.reason = "no-backup-dir";
    return base;
  }
  var entries = [];
  try {
    entries = await util.listBackupEntries(backupDir);
  } catch (_) {
    base.reason = "scan-failed";
    return base;
  }
  var baselines = entries.filter(function (entry) {
    return entry && entry.recognized === true && entry.kind === "baseline" && typeof entry.file === "string";
  });
  if (baselines.length === 0) {
    base.reason = "no-baseline";
    return base;
  }
  var metas = [];
  for (var i = 0; i < baselines.length; i += 1) {
    var meta = await readManifestMetaOnly(baselines[i].file);
    var createdTime = meta.ok && meta.createdAt ? Date.parse(meta.createdAt) : NaN;
    var mtimeTime = Date.parse(baselines[i].mtime);
    var time = isFinite(createdTime) ? createdTime : (isFinite(mtimeTime) ? mtimeTime : 0);
    metas.push({
      entry: baselines[i],
      meta: meta,
      time: time,
      mtime: isFinite(mtimeTime) ? mtimeTime : 0,
      chainId: meta.ok && meta.incremental && typeof meta.incremental.chainId === "string" ? meta.incremental.chainId : null,
      index: meta.ok && meta.incremental && Number.isSafeInteger(meta.incremental.index) ? meta.incremental.index : 0,
    });
  }
  metas.sort(function (a, b) {
    if (a.time !== b.time) return b.time - a.time;
    if (a.mtime !== b.mtime) return b.mtime - a.mtime;
    if (a.chainId && a.chainId === b.chainId && a.index !== b.index) return b.index - a.index;
    return a.entry.name < b.entry.name ? 1 : a.entry.name > b.entry.name ? -1 : 0;
  });
  var newest = metas[0];
  var newestMeta = newest.meta;
  if (!newestMeta.ok) {
    base.reason = "chain-invalid:newest-parent-unreadable";
    return base;
  }
  if (newestMeta.formatVersion !== fmt.BACKUP_FORMAT_VERSION) {
    base.reason = newestMeta.formatVersion === fmt.BACKUP_FORMAT_VERSION_LEGACY ? "legacy-parent" : "no-v2-parent";
    return base;
  }
  if (newestMeta.kind !== "baseline" || !fmt.isObject(newestMeta.incremental) || !CHAIN_ID_PATTERN.test(newestMeta.incremental.chainId || "") || !Number.isSafeInteger(newestMeta.incremental.index) || newestMeta.incremental.index < 0) {
    base.reason = "no-v2-parent";
    return base;
  }
  var newestIndex = newestMeta.incremental.index;
  if (newestIndex >= every) {
    base.reason = "cycle-full";
    return base;
  }
  var chain = null;
  var planProof = settings[CHAIN_VERIFICATION] ? { members: new Map() } : null;
  try {
    chain = await verifyBackupChain(runtime.paths, newest.entry.file, { verifyMembers: true, limits: settings.limits, [CHAIN_VERIFICATION]: planProof });
  } catch (error) {
    base.reason = "chain-invalid:" + util.errText(error);
    return base;
  }
  if (!chain || chain.ok !== true) {
    base.reason = "chain-invalid:" + String((chain && (chain.reason || (chain.errors && chain.errors[0]))) || "verify-failed");
    return base;
  }
  if (chain.healthy !== true) {
    base.reason = "chain-invalid:parent-unhealthy";
    return base;
  }
  var newestChainId = newestMeta.incremental && typeof newestMeta.incremental.chainId === "string" ? newestMeta.incremental.chainId : null;
  if (newestChainId) {
    var chainLocations = {};
    for (var lm = 0; lm < metas.length; lm += 1) {
      var lmInc = metas[lm].meta && metas[lm].meta.incremental;
      if (!lmInc || lmInc.chainId !== newestChainId) continue;
      var locDir = dirname(metas[lm].entry.file);
      chainLocations[locDir] = true;
    }
    if (Object.keys(chainLocations).length > 1) {
      base.reason = "layout-conflict";
      return base;
    }
  }
  if (chain.layout !== util.CHAIN_INDEX_LAYOUT) {
    // 旧 v2 平铺链只读兼容：不追加增量；下一次自动备份生成新的全量链目录。
    base.reason = "legacy-layout";
    return base;
  }
  // 历史点可读可恢复，但不能把它当作现有链的追加父包。
  if (chain.index !== chain.headIndex) {
    base.reason = "chain-invalid:parent-not-head";
    return base;
  }
  if (chain.kind !== "baseline" || chain.subtype !== newestMeta.subtype || chain.chainId !== newestMeta.incremental.chainId || chain.index !== newestIndex) {
    base.reason = "chain-invalid:parent-meta-mismatch";
    return base;
  }
  var members = Array.isArray(chain.chain) ? chain.chain : [];
  var first = members[0];
  var last = members[members.length - 1];
  if (!first || !last || !fmt.isObject(last.manifest) || !Number.isSafeInteger(first.size)) {
    base.reason = "chain-invalid:empty-chain";
    return base;
  }
  // 将范围作为链配置身份的一部分，与经过完整校验的父包比较，不依赖列表或缓存元数据。
  if (manifestWorkspaceScope(last.manifest) !== workspaceScope) {
    base.reason = "workspace-scope-changed";
    return base;
  }
  base.mode = "incremental";
  base.reason = "next-incremental";
  base.nextIndex = newestIndex + 1;
  base.chainId = chain.chainId;
  base.baselineFile = first.name;
  base.baselineSha256 = first.sha256;
  base.chainFingerprint = chain.chainFingerprint;
  base.chainBytes = chain.chainBytes;
  base.chainLength = members.length;
  base.layout = util.CHAIN_INDEX_LAYOUT;
  base.chainDir = chain.chainDir || null;
  if (planProof) INCREMENTAL_PLANS.set(base, planProof);
  base.ancestorFaultEvidence = members.slice().reverse().map(function (member) {
    if (!member || !member.manifest || !fmt.isObject(member.manifest.faultEvidence)) return null;
    var inc = member.manifest.incremental && typeof member.manifest.incremental === "object" ? member.manifest.incremental : {};
    return {
      evidence: member.manifest.faultEvidence,
      chainId: typeof inc.chainId === "string" && inc.chainId ? inc.chainId : chain.chainId,
      chainIndex: Number.isSafeInteger(member.index) ? member.index : (Number.isSafeInteger(inc.index) ? inc.index : null),
      capturedAt: member.manifest.createdAt || member.manifest.faultEvidence.capturedAt || "",
    };
  }).filter(function (item) { return item !== null; });
  base.parent = {
    file: last.file,
    name: last.name,
    size: last.size,
    sha256: last.sha256,
    manifestSha: last.manifestSha,
    manifest: last.manifest,
    index: newestIndex,
    chainId: chain.chainId,
  };
  return base;
}

/** 只读实时 loader，历史扫描不能代替本次观测。 */
export function readLiveLoaderFailures(runtime) {
  try {
    var loader = runtime && runtime.ctx && typeof runtime.ctx.get === "function" && runtime.ctx.get("loader");
    if (!loader) return null;
    var loaded = materializeLoaderEntries(loader);
    if (!loaded.ok) return null;
    var failedEntries = [];
    for (var entry of loaded.entries) {
      var options = entry && entry.options || {};
      if (!entry || options.group || options.disabled || entry.disabled || !entry.fiber || entry.fiber.state !== 3) continue;
      var id = String(options.id || entry.id || "");
      if (!id) continue;
      failedEntries.push({ id: id, name: String(options.name || entry.name || id), state: "3" });
      if (failedEntries.length === 60) break;
    }
    return { at: util.nowIso(), currentScan: true, failedEntries: failedEntries };
  } catch (_) {
    return null;
  }
}

/** 把当前可得的故障证据（启动图/失败页文本/宿主 loader/救援异常）整理进备份 manifest。 */
export function buildFaultEvidence(runtime, pluginPayloads) {
  var shared = runtime && runtime.sharedDiagnostics && typeof runtime.sharedDiagnostics === "object" ? runtime.sharedDiagnostics : {};
  var state = runtime && runtime.state && typeof runtime.state === "object" ? runtime.state : {};
  var boot = shared.boot !== undefined && shared.boot !== null ? shared.boot : state.lastBootDiagnosis || null;
  var client = shared.client !== undefined && shared.client !== null ? shared.client : state.lastClientDiagnosis || null;
  var hostFailure = state.lastPluginFailure && typeof state.lastPluginFailure === "object" ? state.lastPluginFailure : null;
  var rescueAnomalies = Array.isArray(shared.rescueAnomalies) ? shared.rescueAnomalies : (Array.isArray(state.rescueAnomalies) ? state.rescueAnomalies : []);
  var hostLoader = null;
  if (hostFailure) {
    function sanitizeEntries(list) {
      var out = [];
      if (!Array.isArray(list)) return out;
      for (var i = 0; i < list.length && out.length < 60; i += 1) {
        var item = list[i];
        if (!fmt.isObject(item)) continue;
        out.push({ id: limitText(item.id || "", 200), name: limitText(item.name || "", 200), state: limitText(String(item.state === undefined ? "" : item.state), 40) });
      }
      return out;
    }
    hostLoader = {
      at: limitText(hostFailure.at || "", 60),
      decision: limitText(hostFailure.decision || "", 80),
      reason: limitText(hostFailure.reason || "", 240),
      failedEntries: sanitizeEntries(hostFailure.failedEntries),
      noFiberEntries: sanitizeEntries(hostFailure.noFiberEntries),
    };
  }
  var sanitizedAnomalies = [];
  for (var ai = 0; ai < rescueAnomalies.length && sanitizedAnomalies.length < 60; ai += 1) {
    var anomaly = rescueAnomalies[ai];
    if (!fmt.isObject(anomaly) || typeof anomaly.id !== "string") continue;
    sanitizedAnomalies.push({ id: limitText(anomaly.id, 200), reason: limitText(anomaly.reason || "", 240) });
  }
  var capturedAt = util.nowIso();
  var sanitizedBoot = sanitizeBootDiagnosisForEvidence(boot);
  var sanitizedClient = sanitizeClientDiagnosisForEvidence(client);
  var pluginMeta = collectPluginEvidenceMeta(pluginPayloads);
  var liveLoader = readLiveLoaderFailures(runtime);
  var currentEvidence = buildCurrentEvidenceRecords(sanitizedBoot, sanitizedClient, liveLoader, sanitizedAnomalies, pluginMeta, capturedAt);
  var historicalEvidence = buildCurrentEvidenceRecords(null, null, hostLoader, [], null, capturedAt).map(function (record) {
    record.status = "historical";
    record.role = "caution";
    record.label = "历史宿主加载失败证据";
    record.action = "核对本次启动的 loader 诊断。";
    return record;
  });
  return {
    schemaVersion: 2,
    capturedAt: capturedAt,
    bootGraph: sanitizedBoot,
    clientFailure: sanitizedClient,
    hostLoader: liveLoader || hostLoader,
    rescueAnomalies: sanitizedAnomalies,
    currentEvidence: currentEvidence,
    historicalEvidence: historicalEvidence,
  };
}

async function createBackupInner(runtime, kind, options) {
  var settings = options || {};
  // 备份类型与触发来源由同一个明确判定提供；后续文件名、manifest、状态记录与清理全部使用它。
  var decision = resolveCreateBackupDecision(kind, settings);
  kind = decision.kind;
  var triggerSource = decision.triggerSource;
  // 在引擎内冻结本次范围；紧急（含失败页）与恢复前快照不受设置影响。
  var workspaceScope = kind === "emergency" || kind === "pre-restore" ? "included" : configuredWorkspaceScope(runtime);
  var requireHealthy = settings.requireHealthy === true || decision.healthyRequired === true;
  var progress = normalizeProgress(settings.onProgress || runtime.onProgress);
  var paths = runtime.paths;
  var logger = runtime.logger;
  var config = runtime.config || {};
  var startedAt = Date.now();
  var jobId = typeof settings.__backupJobId === "string" && /^backup-[0-9a-f]{8}$/.test(settings.__backupJobId)
    ? settings.__backupJobId
    : "backup-" + util.randomSuffix();
  var stageRoot = join(paths.stagingRoot, jobId);
  var payloadRoot = join(stageRoot, "payload");
  var warnings = [];
  var exclusions = defaultExclusions();
  var totals = { sessions: 0, workspaces: 0, workspaceFiles: 0, attachments: 0, pluginFiles: 0, bytes: 0 };
  var manifestSessions = [];
  var manifestWorkspaceFiles = [];
  var manifestAttachments = [];
  var manifestPluginPayloads = [];
  var payloadEntries = [];
  var limits = normalizeBackupLimits(settings.limits);
  var largest = { sessions: [], attachments: [], workspaceFiles: [] };
  // r19.15：只有“自动健康基线”才允许生成增量；manual/emergency/pre-restore 永远独立全量
  // （即使调用方传入 autoIncremental 也忽略，无 incremental 块、无 -inc 文件名）。
  var isAutomaticBaseline = decision.automatic === true && kind === "baseline";
  var autoIncrementalPlan = null;
  var subtype = "full";

  progress("scanning", 2, "检查磁盘空间与目录");
  await util.ensureDir(paths.stagingRoot);
  await cleanupOldStaging(paths.stagingRoot);
  var freeBytes = await util.statfsFreeBytes(paths.backupDir);
  var minFree = typeof config.minFreeBytes === "number" ? config.minFreeBytes : 64 * 1024 * 1024;
  if (freeBytes !== null && freeBytes < minFree) {
    throw util.errorWithCode("DISK_FULL", "备份目录剩余空间不足（" + fmt.formatBytes(freeBytes) + " < " + fmt.formatBytes(minFree) + "）：" + paths.backupDir, 507);
  }
  await util.ensureDir(paths.backupDir);
  await util.ensureDir(payloadRoot);

  // r19.15：自动基线先判定全量/增量（只读扫描；父链异常时静默回退新全量基线，绝不阻断备份）。
  if (isAutomaticBaseline) {
    progress("scanning", 3, "检查自动基线增量链状态");
    var autoIncrementalOption = fmt.isObject(settings.autoIncremental) ? settings.autoIncremental : null;
    if (autoIncrementalOption && Number.isSafeInteger(autoIncrementalOption.incrementalEvery)) {
      autoIncrementalPlan = await resolveAutoIncrementalPlan(runtime, autoIncrementalOption.incrementalEvery, {
        limits: limits, workspaceScope: workspaceScope, [CHAIN_VERIFICATION]: true,
      });
    } else {
      autoIncrementalPlan = {
        mode: "full",
        reason: "auto-incremental-disabled",
        incrementalEvery: 0,
        nextIndex: 0,
        chainId: newChainId(),
        parent: null,
        baselineFile: null,
        baselineSha256: null,
        chainFingerprint: null,
        chainBytes: 0,
        chainLength: 1,
        ancestorFaultEvidence: [],
      };
    }
    subtype = autoIncrementalPlan.mode === "incremental" ? "incremental" : "full";
  }

  // r19.17：自动基线一律进入链目录布局；manual/emergency/pre-restore 继续平铺根目录。
  var chainTargetId = null;
  var chainTargetDir = null;
  var chainIsNewDir = false;
  var chainExistingIndex = null;
  var incrementalProof = null;
  if (kind === "baseline") {
    if (subtype === "incremental") {
      chainTargetId = autoIncrementalPlan && typeof autoIncrementalPlan.chainId === "string" ? autoIncrementalPlan.chainId : "";
      if (!util.isValidChainId(chainTargetId)) {
        await cleanupStagingBestEffort(stageRoot, logger);
        throw util.errorWithCode("BACKUP_CHAIN_INVALID", "增量计划缺少合法 chainId，拒绝发布增量", 500);
      }
      chainTargetDir = util.chainDirOf(paths.backupDir, chainTargetId);
      chainExistingIndex = await util.readChainIndex(chainTargetDir);
      if (!chainExistingIndex.ok) {
        await cleanupStagingBestEffort(stageRoot, logger);
        throw util.errorWithCode("BACKUP_CHAIN_INVALID", "增量目标链索引无效，拒绝发布增量：" + chainExistingIndex.error, 500);
      }
      incrementalProof = INCREMENTAL_PLANS.get(autoIncrementalPlan);
      INCREMENTAL_PLANS.delete(autoIncrementalPlan);
      if (!incrementalProof || incrementalProof.chainDir !== chainTargetDir || incrementalProof.indexSha256 !== chainExistingIndex.indexSha256) {
        throw util.errorWithCode("BACKUP_CHANGED", "规划后增量链索引已变化，拒绝覆盖", 409);
      }
    } else {
      chainTargetId = autoIncrementalPlan && typeof autoIncrementalPlan.chainId === "string" && util.isValidChainId(autoIncrementalPlan.chainId)
        ? autoIncrementalPlan.chainId
        : newChainId();
      chainTargetDir = util.chainDirOf(paths.backupDir, chainTargetId);
      chainIsNewDir = true;
      if (await util.pathExists(chainTargetDir)) {
        await cleanupStagingBestEffort(stageRoot, logger);
        throw util.errorWithCode("BACKUP_EXISTS", "链目录已存在，拒绝覆盖：" + chainTargetDir, 409);
      }
    }
  }

  // 1) 会话扫描
  progress("scanning", 5, "扫描会话记录");
  var sessionScan = await scanSessionArtifacts(paths);
  warnings = warnings.concat(sessionScan.warnings);
  var healthIssues = [];
  var incompleteSessions = (sessionScan.incompleteSessions || []).slice();
  function noteHealthIssue(type, id, message) {
    healthIssues.push({ type: type, id: id || null, message: String(message || "") });
  }
  if (sessionScan.known !== true) noteHealthIssue("scan-unknown", null, "会话扫描未能确认 sessions 目录状态");
  if (sessionScan.absent === true) noteHealthIssue("sessions-absent", null, "sessions 目录不存在，无法证明会话集合完整");
  var scanStrictErrors = Array.isArray(sessionScan.strictErrors) ? sessionScan.strictErrors : [];
  for (var se = 0; se < scanStrictErrors.length; se += 1) {
    noteHealthIssue("session-scan-strict-error", null, String(scanStrictErrors[se]));
  }
  var sessionArtifacts = sessionScan.artifacts;
  if (sessionArtifacts.length > fmt.MAX_BACKUP_FILES) {
    throw util.errorWithCode("BACKUP_TOO_MANY_SESSIONS", "会话数量超过上限（" + fmt.MAX_BACKUP_FILES + "）", 413);
  }
  if (sessionArtifacts.length === 0) noteHealthIssue("zero-sessions", null, "未扫描到任何可识别的会话文件，无法证明会话集合完整");
  // r19.14：零会话时先不抛 SESSION_NOT_HEALTHY——若其他来源（附件/工作区文件/插件 payload）
  // 也全部为空，应统一以 BACKUP_EMPTY 报告“没有可备份内容”；若存在有效内容，再按健康要求拒绝。
  var deferredZeroSessionHealthError = null;
  if (requireHealthy && healthIssues.length > 0) {
    var zeroSessionMessage =
      "自动备份拒绝发布：会话扫描异常/目录缺失/零会话，无法证明会话集合完整：" +
      healthIssues.slice(0, 5).map(function (item) { return String(item.message || item.type); }).join("；");
    if (sessionArtifacts.length === 0) {
      deferredZeroSessionHealthError = zeroSessionMessage;
    } else {
      throw util.errorWithCode("SESSION_NOT_HEALTHY", zeroSessionMessage, 409);
    }
  }
  var sessionPlan = [];
  for (var si = 0; si < sessionArtifacts.length; si += 1) {
    var artifact = sessionArtifacts[si];
    var planItem = null;
    try {
      var snapshot = await readStableSessionArtifact(artifact, limits);
      // 第一阶段只保留元数据和整文件 SHA；不把 bytes 放进 sessionPlan。
      var sourceSha = util.sha256Buffer(snapshot.bytes);
      var inspection = await util.inspectSessionBytesAsync(snapshot.bytes, artifact.compression);
      var header = inspection.header;
      var reason = null;
      if (!snapshot.stable) reason = "备份时文件仍在写入（已截取稳定前缀）";
      if (inspection.torn) reason = (reason ? reason + "；" : "") + "日志末尾存在未完成 zstd 帧";
      if (!header) reason = (reason ? reason + "；" : "") + "header 校验失败：" + inspection.errors.join(",");
      if (header && header.id !== artifact.id) reason = (reason ? reason + "；" : "") + "目录名与 header id 不一致（目录=" + artifact.id + "，header=" + header.id + "）";
      if (header && !header.cwd) reason = (reason ? reason + "；" : "") + "header 缺少 cwd，无法确定工作区";
      planItem = {
        id: header && header.id === artifact.id ? header.id : artifact.id,
        header: header,
        cwd: header && header.cwd ? header.cwd : null,
        createdAt: header && typeof header.createdAt === "number" ? header.createdAt : null,
        sourceSize: snapshot.bytes.length,
        sourceSha: sourceSha,
        sourceStable: snapshot.stable === true,
        compression: artifact.compression,
        complete: inspection.complete && snapshot.stable && !!header && header.id === artifact.id && !!header.cwd,
        reason: reason,
        sourceArtifact: artifact,
        frameCount: inspection.frameCount,
        eventCount: inspection.eventCount,
        torn: inspection.torn,
        stable: snapshot.stable,
      };
    } catch (error) {
      if (error && (error.code === "ZIP_LIMIT" || error.code === "BACKUP_TOO_LARGE")) throw error;
      var readFailure = "会话读取失败（不进入可恢复区段）：" + artifact.id + "：" + util.errText(error);
      warnings.push(readFailure);
      noteHealthIssue("session-read-failed", artifact.id, readFailure);
      if (error && error.code === "SESSION_ARTIFACT_UNSAFE") {
        incompleteSessions.push({ id: artifact.id, reason: readFailure });
      }
      if (requireHealthy) {
        throw util.errorWithCode(
          "SESSION_NOT_HEALTHY",
          "自动备份拒绝发布：会话读取/解析失败，无法证明会话集合完整：" + artifact.id + "：" + util.errText(error),
          409
        );
      }
      continue;
    }
    if (planItem && planItem.complete !== true) {
      noteHealthIssue("session-incomplete", planItem.id, planItem.reason || "备份时无法确认一致性");
    }
    sessionPlan.push(planItem);
    if (requireHealthy && planItem.complete !== true) {
      throw util.errorWithCode(
        "SESSION_NOT_STABLE",
        "会话仍在写入或状态未稳定，自动备份已延后/拒绝发布：" + artifact.id + "（" + (planItem.reason || "无法确认一致性") + "）",
        409
      );
    }
    // 两阶段方案不保留会话 Buffer；释放本轮局部引用，避免最后一个会话滞留。
    snapshot = null;
    inspection = null;
    header = null;
  }
  if (sessionPlan.length === 0) {
    noteHealthIssue("zero-session-plan", null, "没有任何会话进入备份计划，无法证明会话集合完整");
  }
  if (sessionPlan.length !== sessionArtifacts.length) {
    noteHealthIssue("session-omitted", null, "有 " + (sessionArtifacts.length - sessionPlan.length) + " 个会话在读取/解析阶段被省略");
  }
  if (requireHealthy && healthIssues.length > 0) {
    if (sessionArtifacts.length === 0) {
      if (!deferredZeroSessionHealthError) {
        deferredZeroSessionHealthError =
          "自动备份拒绝发布：会话扫描/纳入过程存在异常，无法证明会话集合完整：" +
          healthIssues.slice(0, 5).map(function (item) { return String(item.message || item.type); }).join("；");
      }
    } else {
      throw util.errorWithCode(
        "SESSION_NOT_HEALTHY",
        "自动备份拒绝发布：会话扫描/纳入过程存在异常，无法证明会话集合完整：" +
          healthIssues.slice(0, 5).map(function (item) { return String(item.message || item.type); }).join("；"),
        409
      );
    }
  }

  // 会话容量预检：在复制/打包/写后复验之前完成，不把超限拖到 90% 阶段。
  var plannedSessionBytes = 0;
  for (var pc = 0; pc < sessionPlan.length; pc += 1) {
    plannedSessionBytes += sessionPlan[pc].sourceSize;
    noteLargest(largest.sessions, sessionPlan[pc].id, sessionPlan[pc].sourceSize);
    checkSingleEntryCapacity(sessionPlan[pc].sourceSize, "会话 " + sessionPlan[pc].id, limits);
  }
  checkPayloadCapacity(plannedSessionBytes, limits, "会话明文", largest.sessions);
  checkEntryCountCapacity(sessionPlan.length + 3, limits);

  // 2) 会话写入 staging
  progress("staging", 20, "复制会话快照");
  for (var sj = 0; sj < sessionPlan.length; sj += 1) {
    var item = sessionPlan[sj];
    var entry = fmt.sessionZipEntry(item.id, item.compression);
    var stagedPath = join(payloadRoot, entry);
    // 第二阶段：逐会话重新读取，必须与第一阶段的大小/完整 SHA-256 一致。
    // 容量预检已经在上面完成；不会把“复制”提前到容量检查之前。
    var second;
    try {
      second = await readStableSessionArtifact(item.sourceArtifact, limits);
    } catch (error) {
      if (!error || error.code !== "SESSION_ARTIFACT_UNSAFE") throw error;
      var stageFailure = "会话 staging 时无法确认工件安全，已跳过：" + item.id + "：" + util.errText(error);
      if (requireHealthy) throw util.errorWithCode("SESSION_NOT_HEALTHY", "自动备份拒绝发布：" + stageFailure, 409);
      warnings.push(stageFailure);
      noteHealthIssue("session-read-failed", item.id, stageFailure);
      incompleteSessions.push({ id: item.id, reason: stageFailure });
      continue;
    }
    if (second.stable !== true) {
      throw util.errorWithCode(
        "SESSION_CHANGED_DURING_BACKUP",
        "会话在预检与 staging 之间仍在写入或状态未稳定，拒绝生成混合备份：" + item.id,
        409
      );
    }
    var secondSha = util.sha256Buffer(second.bytes);
    if (second.bytes.length !== item.sourceSize || secondSha !== item.sourceSha) {
      throw util.errorWithCode(
        "SESSION_CHANGED_DURING_BACKUP",
        "会话在预检与 staging 之间仍在写入或状态未稳定（size/sha256 不一致），拒绝生成混合备份：" + item.id,
        409
      );
    }
    await util.writeFileAtomic(stagedPath, second.bytes, { mode: 0o600 });
    second = null;
    var stagedSha = await util.sha256File(stagedPath);
    var stagedSize = (await stat(stagedPath)).size;
    if (stagedSize !== item.sourceSize || stagedSha !== item.sourceSha) {
      throw util.errorWithCode(
        "SESSION_CHANGED_DURING_BACKUP",
        "staging 会话大小/SHA-256 与预检不一致（会话仍在写入或状态未稳定），拒绝发布：" + item.id,
        409
      );
    }
    item.entry = entry;
    item.size = stagedSize;
    item.sha256 = stagedSha;
    totals.sessions += 1;
    totals.bytes += stagedSize;
    manifestSessions.push({
      id: item.id,
      cwd: item.cwd,
      createdAt: item.createdAt,
      file: entry,
      size: stagedSize,
      sha256: stagedSha,
      complete: item.complete,
      incompleteReason: item.complete ? "" : item.reason || "备份时无法确认一致性",
      stable: item.stable,
      torn: item.torn,
      frames: item.frameCount,
      events: item.eventCount,
    });
    payloadEntries.push({ name: entry, source: { type: "file", path: stagedPath }, compress: "store" });
    progress("staging", 20 + Math.round(((sj + 1) / Math.max(1, sessionPlan.length)) * 15), "复制会话快照 " + (sj + 1) + "/" + sessionPlan.length);
  }
  // 后续工作区派生和容量统计只引用实际写入 staging 的会话。
  sessionPlan = sessionPlan.filter(function (item) { return !!item.entry; });

  // 3) 工作区注册表
  progress("staging", 36, "读取工作区注册表");
  var registryRead = await util.readWorkspaceRegistry(paths.workspaceRegistryPath);
  var manifestWorkspaces = [];
  var registryEntry = null;
  var registrySha = null;
  if (registryRead.errors.length > 0) warnings = warnings.concat(registryRead.errors.map(function (item) { return "workspace.json：" + item; }));
  if (registryRead.readable) {
    registrySha = registryRead.sha256;
    registryEntry = fmt.WORKSPACE_REGISTRY_ENTRY;
    var registryPath = join(payloadRoot, registryEntry);
    await util.writeFileAtomic(registryPath, registryRead.bytes, { mode: 0o600 });
    payloadEntries.push({ name: registryEntry, source: { type: "file", path: registryPath }, compress: "deflate" });
    if (registryRead.schemaValid) {
      var table = registryRead.projection.workspaces;
      for (var wsId in table) {
        if (!Object.prototype.hasOwnProperty.call(table, wsId)) continue;
        var record = table[wsId];
        if (!fmt.isObject(record) || !fmt.isAbsolutePosixPath(record.path)) continue;
        manifestWorkspaces.push({
          path: record.path,
          title: typeof record.title === "string" ? record.title : record.path.split("/").pop(),
          sessionIds: Array.isArray(record.sessionIds) ? record.sessionIds.filter(function (sid) { return typeof sid === "string"; }) : [],
          createdAt: typeof record.createdAt === "string" ? record.createdAt : "",
          updatedAt: typeof record.updatedAt === "string" ? record.updatedAt : "",
        });
      }
      totals.workspaces = manifestWorkspaces.length;
    }
  } else {
    warnings.push((registryRead.exists === false ? "未找到 workspace.json" : "workspace.json 无法安全读取") + "：恢复时将按清单重建工作区（会丢失标题/顺序/归档/置顶）");
    manifestWorkspaces = deriveWorkspacesFromSessions(sessionPlan);
    totals.workspaces = manifestWorkspaces.length;
  }
  if (registryRead.readable && !registryRead.schemaValid) {
    // 注册表结构损坏：仍保留原始文件供人工查看，但工作区列表从会话 header 推导
    manifestWorkspaces = manifestWorkspaces.length > 0 ? manifestWorkspaces : deriveWorkspacesFromSessions(sessionPlan);
    totals.workspaces = manifestWorkspaces.length;
  }

  // 4) 附件
  progress("staging", 42, "扫描附件");
  var attachmentScan = await util.scanAttachmentFiles(paths.attachmentsDir);
  warnings = warnings.concat(attachmentScan.warnings);
  checkEntryCountCapacity(sessionPlan.length + attachmentScan.files.length + 3, limits);
  for (var ai = 0; ai < attachmentScan.files.length; ai += 1) {
    var att = attachmentScan.files[ai];
    noteLargest(largest.attachments, att.entry, att.size);
    checkSingleEntryCapacity(att.size, "附件 " + att.entry, limits);
    checkPayloadCapacity(totals.bytes + att.size, limits, "会话+附件明文", largest.sessions.concat(largest.attachments));
    var attStaged = join(payloadRoot, att.entry);
    await util.copyFileAtomic(att.abs, attStaged);
    var attSha = await util.sha256File(attStaged);
    var attSize = (await stat(attStaged)).size;
    totals.attachments += 1;
    totals.bytes += attSize;
    manifestAttachments.push({ entry: att.entry, size: attSize, sha256: attSha });
    payloadEntries.push({ name: att.entry, source: { type: "file", path: attStaged }, compress: compressionForName(att.entry) });
    if (ai % 20 === 0) progress("staging", 42 + Math.round(((ai + 1) / Math.max(1, attachmentScan.files.length)) * 8), "复制附件 " + (ai + 1) + "/" + attachmentScan.files.length);
  }

  // 5) 工作区产出文件
  if (workspaceScope === "excluded") {
    progress("staging", 52, "按设置跳过工作区文件（保留工作区注册表）");
  } else {
    progress("staging", 52, "扫描工作区产出文件");
    // r19.17：DSHM 的 writer-lock 等运行时锁目录不得进入备份（避免恢复时把陈旧锁写回）。
    // r19.18：候选路径扩展到 DSH_HOME/profile/workspace 根；r19.19 真机确认宿主真实锁为
    // <profile>/.dshm-writer-lock（空目录），并保留旧 writer-lock 候选兼容。
    // 同时记录 realpath 等价前缀，覆盖符号链接/等价拼写与规范化路径。
    var skipAbsPrefixes = [paths.backupDir, paths.stateDir, paths.stagingRoot];
    if (paths.home) skipAbsPrefixes.push(join(paths.home, "writer-lock"));
    var runtimeLockCandidates = util.runtimeLockCandidates(paths);
    var skipRealPrefixes = [];
    for (var rlc = 0; rlc < runtimeLockCandidates.length; rlc += 1) {
      var runtimeLockCandidate = runtimeLockCandidates[rlc];
      if (skipAbsPrefixes.indexOf(runtimeLockCandidate.path) === -1) skipAbsPrefixes.push(runtimeLockCandidate.path);
      var runtimeLockReal = await util.realPathIfExists(runtimeLockCandidate.path);
      if (!runtimeLockReal) {
        // 锁目录此刻可能尚未创建（稍后出现）；用其父目录 realpath + 当前候选目录名预先建立等价前缀。
        var runtimeLockBaseReal = await util.realPathIfExists(runtimeLockCandidate.base);
        if (runtimeLockBaseReal) runtimeLockReal = join(runtimeLockBaseReal, runtimeLockCandidate.name || util.WRITER_LOCK_DIR_NAME);
      }
      if (runtimeLockReal && skipRealPrefixes.indexOf(runtimeLockReal) === -1) skipRealPrefixes.push(runtimeLockReal);
    }
    if (skipRealPrefixes.length > 0) {
      logger.info("r19.19 备份扫描排除运行时锁路径：" + runtimeLockCandidates.map(function (item) { return item.path; }).join("，"));
    }
    for (var wi = 0; wi < manifestWorkspaces.length; wi += 1) {
      var workspace = manifestWorkspaces[wi];
      // 若工作区本身被指向 writer-lock（或其内部），整块跳过并记录；不把锁当普通用户文件。
      if (await util.isRuntimeLockPath(paths, workspace.path)) {
        warnings.push("工作区即运行时锁路径（writer-lock），已跳过不备份：" + workspace.path);
        continue;
      }
      var wsExists = await util.isDirectory(workspace.path);
      if (!wsExists) {
        warnings.push("工作区目录不存在（不复制产出文件）：" + workspace.path);
        continue;
      }
      var runtimeLocksInsideWorkspace = [];
      for (var rlw = 0; rlw < runtimeLockCandidates.length; rlw += 1) {
        if (!util.isInsidePath(workspace.path, runtimeLockCandidates[rlw].path)) continue;
        if (await util.pathExists(runtimeLockCandidates[rlw].path)) runtimeLocksInsideWorkspace.push(runtimeLockCandidates[rlw].path);
      }
      if (runtimeLocksInsideWorkspace.length > 0) {
        warnings.push("工作区 " + workspace.path + "：已排除运行时锁目录（.dshm-writer-lock / writer-lock 不进入备份）：" + runtimeLocksInsideWorkspace.join("，"));
      }
      var walk = await util.walkFiles(workspace.path, {
        skipAbsPrefixes: skipAbsPrefixes,
        skipRealPrefixes: skipRealPrefixes,
        maxFiles: fmt.MAX_BACKUP_FILES - totals.workspaceFiles,
      });
      warnings = warnings.concat(walk.warnings.map(function (line) { return "工作区 " + workspace.path + "：" + line; }));
      var group = { workspacePath: workspace.path, entryPrefix: fmt.WORKSPACE_FILE_ENTRY_PREFIX + "ws-" + fmt.pad4(wi + 1) + "/", files: [] };
      if (walk.files.length >= fmt.MAX_BACKUP_FILES - totals.workspaceFiles) {
        await cleanupStagingBestEffort(stageRoot, logger);
        throw util.errorWithCode("BACKUP_TOO_MANY_FILES", "工作区文件数量超过上限（" + fmt.MAX_BACKUP_FILES + "），备份失败而不是静默截断；请先清理工作区", 413);
      }
      for (var fi = 0; fi < walk.files.length; fi += 1) {
        var wfile = walk.files[fi];
        noteLargest(largest.workspaceFiles, wfile.rel, wfile.size);
        checkSingleEntryCapacity(wfile.size, "工作区文件 " + wfile.rel, limits);
        checkPayloadCapacity(totals.bytes + wfile.size, limits, "会话+附件+工作区文件明文", largest.sessions.concat(largest.attachments, largest.workspaceFiles));
        var rel = wfile.rel;
        var wsEntry = group.entryPrefix + rel;
        if (!fmt.isSafeZipEntryName(wsEntry)) {
          warnings.push("工作区文件名不安全，已跳过：" + wfile.abs);
          continue;
        }
        var stagedWsPath = join(payloadRoot, wsEntry);
        await util.copyFileAtomic(wfile.abs, stagedWsPath);
        var wsSha = await util.sha256File(stagedWsPath);
        var wsSize = (await stat(stagedWsPath)).size;
        totals.workspaceFiles += 1;
        totals.bytes += wsSize;
        group.files.push({ rel: rel, entry: wsEntry, size: wsSize, sha256: wsSha });
        payloadEntries.push({ name: wsEntry, source: { type: "file", path: stagedWsPath }, compress: compressionForName(wsEntry) });
        if (totals.workspaceFiles % 50 === 0) progress("staging", 52 + Math.min(20, Math.round(totals.workspaceFiles / 1000)), "复制工作区文件 " + totals.workspaceFiles);
      }
      if (group.files.length > 0) manifestWorkspaceFiles.push(group);
    }
  }
  checkPayloadCapacity(totals.bytes, limits, "会话+附件+工作区文件明文", largest.sessions.concat(largest.attachments, largest.workspaceFiles));
  checkEntryCountCapacity(totals.sessions + totals.attachments + totals.workspaceFiles + 3, limits);

  // 5.5) r19.9 用户插件 payload：实际安装文件进入 ZIP / manifest / 完整性校验。
  progress("staging", 68, "扫描用户插件安装文件");
  var pluginCollect = await util.collectUserPluginPayloads(paths);
  warnings = warnings.concat(pluginCollect.warnings);
  var plannedPluginFiles = 0;
  var plannedPluginBytes = 0;
  for (var pc = 0; pc < pluginCollect.packages.length; pc += 1) {
    var pkgPlan = pluginCollect.packages[pc];
    if (!pkgPlan || pkgPlan.available !== true) continue;
    plannedPluginFiles += pkgPlan.files.length;
    for (var pfi = 0; pfi < pkgPlan.files.length; pfi += 1) plannedPluginBytes += pkgPlan.files[pfi].size;
  }
  checkEntryCountCapacity(totals.sessions + totals.attachments + totals.workspaceFiles + plannedPluginFiles + 3, limits);
  checkPayloadCapacity(totals.bytes + plannedPluginBytes, limits, "会话+附件+工作区+插件文件明文", largest.sessions.concat(largest.attachments, largest.workspaceFiles));
  for (var pkgi = 0; pkgi < pluginCollect.packages.length; pkgi += 1) {
    var pkg = pluginCollect.packages[pkgi];
    var pkgManifest = {
      id: pkg.id,
      name: pkg.name,
      version: pkg.version,
      kind: pkg.kind,
      source: fmt.PLUGIN_PAYLOAD_SOURCE,
      installRelPath: fmt.pluginInstallRelPath(pkg.id),
      entryPrefix: pkg.entryPrefix,
      bundle: pkg.bundle === true,
      patch: pkg.patch || "",
      dependencyIds: Array.isArray(pkg.dependencyIds) ? pkg.dependencyIds.slice() : [],
      requiredBy: Array.isArray(pkg.requiredBy) ? pkg.requiredBy.slice() : [],
      missingDependencies: Array.isArray(pkg.missingDependencies) ? pkg.missingDependencies.slice() : [],
      available: pkg.available === true,
      issue: pkg.issue || "",
      files: [],
    };
    if (pkg.available === true) {
      for (var pfi2 = 0; pfi2 < pkg.files.length; pfi2 += 1) {
        var pfile = pkg.files[pfi2];
        if (!fmt.isSafePluginRelativePath(pfile.rel)) {
          await cleanupStagingBestEffort(stageRoot, logger);
          throw util.errorWithCode("PLUGIN_PATH_UNSAFE", "插件文件相对路径不安全：" + pkg.id + "/" + pfile.rel, 422);
        }
        var pentry = pkg.entryPrefix + pfile.rel;
        if (!fmt.isSafeZipEntryName(pentry)) {
          await cleanupStagingBestEffort(stageRoot, logger);
          throw util.errorWithCode("PLUGIN_PATH_UNSAFE", "插件 ZIP 条目路径不安全：" + pentry, 422);
        }
        noteLargest(largest.workspaceFiles, "插件 " + pkg.id + "/" + pfile.rel, pfile.size);
        checkSingleEntryCapacity(pfile.size, "插件文件 " + pkg.id + "/" + pfile.rel, limits);
        checkPayloadCapacity(totals.bytes + pfile.size, limits, "会话+附件+工作区+插件文件明文", largest.sessions.concat(largest.attachments, largest.workspaceFiles));
        var pstaged = join(payloadRoot, pentry);
        await util.copyFileAtomic(pfile.abs, pstaged);
        var psha = await util.sha256File(pstaged);
        var psize = (await stat(pstaged)).size;
        totals.pluginFiles += 1;
        totals.bytes += psize;
        pkgManifest.files.push({ path: pfile.rel, entry: pentry, size: psize, sha256: psha });
        payloadEntries.push({ name: pentry, source: { type: "file", path: pstaged }, compress: compressionForName(pentry) });
      }
    }
    manifestPluginPayloads.push(pkgManifest);
  }
  checkPayloadCapacity(totals.bytes, limits, "会话+附件+工作区+插件文件明文", largest.sessions.concat(largest.attachments, largest.workspaceFiles));

  // r19.14：没有有效内容时不得发布“成功”的空备份；不留下可被误认为健康基线的产物，
  // 也不因此清理旧备份。workspace.json/插件清单/备份自身 manifest 不算有效内容。
  var effectiveContentCount = totals.sessions + totals.workspaceFiles + totals.attachments + totals.pluginFiles;
  if (effectiveContentCount === 0) {
    await cleanupStagingBestEffort(stageRoot, logger);
    throw util.errorWithCode(
      "BACKUP_EMPTY",
      (workspaceScope === "excluded"
        ? "没有可备份内容：已按设置排除工作区文件，未发现会话、附件或用户插件文件；"
        : "没有可备份内容：未发现会话、工作区文件、附件或用户插件文件；") +
        "本次不创建备份，也不会清理旧备份。",
      409
    );
  }
  if (deferredZeroSessionHealthError) {
    await cleanupStagingBestEffort(stageRoot, logger);
    throw util.errorWithCode("SESSION_NOT_HEALTHY", deferredZeroSessionHealthError, 409);
  }

  // 6) 插件清单（只名单/版本，不含目录）
  progress("staging", 74, "采集插件清单与版本");
  var inventory = util.readPluginInventory(paths);
  warnings = warnings.concat(inventory.warnings);
  await util.writeJsonAtomic(join(payloadRoot, fmt.PLUGIN_INVENTORY_ENTRY), {
    capturedAt: util.nowIso(),
    core: inventory.core,
    user: inventory.user,
  });
  payloadEntries.push({ name: fmt.PLUGIN_INVENTORY_ENTRY, source: { type: "file", path: join(payloadRoot, fmt.PLUGIN_INVENTORY_ENTRY) }, compress: "deflate" });
  var pluginInventorySize = (await stat(join(payloadRoot, fmt.PLUGIN_INVENTORY_ENTRY))).size;

  for (var hi = 0; hi < sessionPlan.length; hi += 1) {
    var planned = sessionPlan[hi];
    if (!planned || planned.complete !== true) {
      incompleteSessions.push({
        id: planned && typeof planned.id === "string" ? planned.id : "unknown",
        reason: planned && planned.reason ? planned.reason : "incomplete",
      });
    }
  }
  var healthy =
    healthIssues.length === 0 &&
    incompleteSessions.length === 0 &&
    sessionArtifacts.length > 0 &&
    sessionPlan.length > 0 &&
    sessionPlan.length === sessionArtifacts.length &&
    totals.sessions === sessionPlan.length;
  if (!healthy) {
    warnings.push(
      "备份未满足健康条件（会话扫描/读取异常 " + healthIssues.length + " 项，不完整/不稳定会话 " +
        incompleteSessions.length + " 个）：不得视为全部会话均可恢复，也不得据此清理旧健康备份"
    );
  }

  // 7) 清单
  var versions = runtime.versions || util.collectVersionInfo(paths);
  var registryBytesForTotal = registryEntry === null ? 0 : registryRead.bytes.length;
  var currentFaultEvidence = buildFaultEvidence(runtime, manifestPluginPayloads);
  var mergedFaultEvidence = subtype === "incremental" && autoIncrementalPlan && Array.isArray(autoIncrementalPlan.ancestorFaultEvidence)
    ? mergeFaultEvidence(currentFaultEvidence, autoIncrementalPlan.ancestorFaultEvidence)
    : currentFaultEvidence;
  var manifest = {
    format: fmt.BACKUP_FORMAT,
    formatVersion: fmt.BACKUP_FORMAT_VERSION,
    kind: kind,
    subtype: "full",
    workspaceScope: workspaceScope,
    backupAction: decision.action,
    createdAt: util.nowIso(),
    source: {
      coreVersion: versions.coreVersion || "unknown",
      coreDirSource: versions.coreDirSource || "unconfirmed",
      coreBuiltAt: versions.coreBuiltAt || null,
      upstreamDshVersion: versions.upstreamDshVersion || "unknown",
      nodeVersion: versions.nodeVersion || null,
      platform: versions.platform || null,
      jitless: versions.jitless === true,
      zstd: versions.zstd === true,
      profile: versions.profile || paths.profileName,
      appVersion: versions.appVersion || null,
      backupToolVersion: versions.backupToolVersion || null,
      sessionFormatVersion: fmt.SESSION_FORMAT_VERSION,
      workspaceDomainVersion: registryRead.schemaValid ? registryRead.projection.version
        : (fmt.isSupportedWorkspaceDomainVersion(versions.workspaceDomainVersion) ? versions.workspaceDomainVersion : fmt.WORKSPACE_DOMAIN_VERSION),
      triggerSource: triggerSource,
    },
    stats: {
      sessions: totals.sessions,
      workspaces: totals.workspaces,
      workspaceFiles: totals.workspaceFiles,
      attachments: totals.attachments,
      pluginFiles: totals.pluginFiles,
      totalBytes: totals.bytes,
    },
    contents: {
      sessions: manifestSessions,
      workspaces: manifestWorkspaces,
      workspaceRegistry: registryEntry === null ? null : { entry: registryEntry, sha256: registrySha },
      workspaceFiles: manifestWorkspaceFiles,
      attachments: manifestAttachments,
      plugins: { core: inventory.core, user: inventory.user },
      pluginPayloads: manifestPluginPayloads,
    },
    exclusions: exclusions,
    warnings: warnings,
    health: {
      healthy: healthy,
      issues: healthIssues.slice(0, 100),
      incompleteSessions: incompleteSessions.slice(0, 100),
      requireHealthy: requireHealthy,
    },
    faultEvidence: mergedFaultEvidence,
    integrity: {
      verifiedBeforePublish: true,
      generatedAt: util.nowIso(),
    },
  };
  // ── r19.15：增量 payload 规划（完整逻辑快照仍由 staging 全量计算并做容量校验；
  //    增量 ZIP 只写本地变化 + registry + plugin-inventory + manifest）──────────────
  var incrementalReport = null;
  var payloadEntriesForZip = payloadEntries;
  var manifestPlainBytesForCapacity = totals.bytes + registryBytesForTotal + pluginInventorySize;
  if (subtype === "incremental") {
    var plan = autoIncrementalPlan;
    var parentManifest = plan && plan.parent && fmt.isObject(plan.parent.manifest) ? plan.parent.manifest : null;
    if (!parentManifest) {
      await cleanupStagingBestEffort(stageRoot, logger);
      throw util.errorWithCode("BACKUP_CHAIN_INVALID", "增量基线缺少已校验的父包 manifest，拒绝发布增量", 500);
    }
    if (manifestWorkspaceScope(parentManifest) !== workspaceScope) {
      throw util.errorWithCode("BACKUP_CHAIN_INVALID", "增量备份与父包的工作区文件范围不同，拒绝发布增量", 409);
    }
    var currentLogical = fmt.deriveLogicalEntries(manifest);
    var currentByEntry = {};
    for (var cl = 0; cl < currentLogical.length; cl += 1) currentByEntry[currentLogical[cl].entry] = currentLogical[cl];
    var parentLogical = fmt.deriveLogicalEntries(parentManifest);
    var parentByEntry = {};
    for (var pl = 0; pl < parentLogical.length; pl += 1) parentByEntry[parentLogical[pl].entry] = parentLogical[pl];
    var localLogical = [];
    for (var ll = 0; ll < currentLogical.length; ll += 1) {
      var curLogicalEntry = currentLogical[ll];
      var prevLogicalEntry = parentByEntry[curLogicalEntry.entry];
      if (!prevLogicalEntry || prevLogicalEntry.size !== curLogicalEntry.size || prevLogicalEntry.sha256 !== curLogicalEntry.sha256) {
        localLogical.push(curLogicalEntry);
      }
    }
    var tombstones = [];
    for (var tl = 0; tl < parentLogical.length; tl += 1) {
      var parentLogicalEntry = parentLogical[tl];
      if (currentByEntry[parentLogicalEntry.entry]) continue;
      if (workspaceScope === "excluded" && parentLogicalEntry.entry.indexOf(fmt.WORKSPACE_FILE_ENTRY_PREFIX) === 0) {
        throw util.errorWithCode("BACKUP_CHAIN_INVALID", "排除工作区文件的增量备份不得记录工作区文件墓碑，拒绝发布", 409);
      }
      tombstones.push({ entry: parentLogicalEntry.entry, sha256: parentLogicalEntry.sha256 });
    }
    tombstones.sort(function (a, b) { return a.entry < b.entry ? -1 : a.entry > b.entry ? 1 : 0; });
    var localSet = {};
    for (var ls = 0; ls < localLogical.length; ls += 1) localSet[localLogical[ls].entry] = true;
    if (registryEntry !== null) localSet[registryEntry] = true;
    localSet[fmt.PLUGIN_INVENTORY_ENTRY] = true;
    var localNames = Object.keys(localSet).sort();
    var localLogicalBytes = 0;
    for (var lsz = 0; lsz < localLogical.length; lsz += 1) localLogicalBytes += localLogical[lsz].size;
    // 没有逻辑文件变化也没有墓碑时：仅当 registry / 插件清单 / payload 元数据也未变化才视为“无有效变化”。
    if (localLogical.length === 0 && tombstones.length === 0) {
      var parentContents = fmt.isObject(parentManifest.contents) ? parentManifest.contents : {};
      var registrySame = JSON.stringify(manifest.contents.workspaceRegistry || null) === JSON.stringify(parentContents.workspaceRegistry || null);
      var pluginsSame = JSON.stringify(manifest.contents.plugins || null) === JSON.stringify(parentContents.plugins || null);
      var payloadMetaSame = JSON.stringify(pluginPayloadMetadataOf(manifest.contents.pluginPayloads)) === JSON.stringify(pluginPayloadMetadataOf(parentContents.pluginPayloads));
      if (registrySame && pluginsSame && payloadMetaSame) {
        await cleanupStagingBestEffort(stageRoot, logger);
        throw util.errorWithCode("BACKUP_NO_CHANGES", "没有有效变化，不发布空增量", 409);
      }
    }
    var incMeta = {
      formatVersion: fmt.BACKUP_FORMAT_VERSION,
      chainId: plan.chainId,
      index: plan.nextIndex,
      isFullBaseline: false,
      baselineFile: plan.baselineFile || plan.parent.name,
      baselineSha256: plan.baselineSha256 || plan.parent.sha256,
      parentFile: plan.parent.name,
      parentSha256: plan.parent.sha256,
      localEntries: localNames,
      tombstones: tombstones,
      logicalFiles: currentLogical,
      storage: {
        localFiles: localNames.length,
        localBytes: localLogicalBytes + registryBytesForTotal + pluginInventorySize,
        inheritedFiles: currentLogical.length - localLogical.length,
        tombstonedFiles: tombstones.length,
      },
    };
    manifest.subtype = "incremental";
    manifest.incremental = incMeta;
    // 增量 ZIP 只写本地条目 + manifest；未变化/被继承/已删除条目全部不写。
    payloadEntriesForZip = payloadEntries.filter(function (entry) { return localSet[entry.name] === true; });
    manifestPlainBytesForCapacity = incMeta.storage.localBytes;
    checkEntryCountCapacity(payloadEntriesForZip.length + 1, limits);
    incrementalReport = {
      chainId: incMeta.chainId,
      index: incMeta.index,
      isFullBaseline: false,
      baselineFile: incMeta.baselineFile,
      baselineSha256: incMeta.baselineSha256,
      parentFile: incMeta.parentFile,
      parentSha256: incMeta.parentSha256,
      localFiles: incMeta.storage.localFiles,
      inheritedFiles: incMeta.storage.inheritedFiles,
      tombstonedFiles: incMeta.storage.tombstonedFiles,
      localBytes: incMeta.storage.localBytes,
      chainLength: plan.chainLength + 1,
      chainBytesBefore: plan.chainBytes,
    };
  } else {
    manifest.subtype = "full";
    if (kind === "baseline") {
      var chainIdForFull = chainTargetId || (autoIncrementalPlan && typeof autoIncrementalPlan.chainId === "string" ? autoIncrementalPlan.chainId : newChainId());
      manifest.incremental = {
        formatVersion: fmt.BACKUP_FORMAT_VERSION,
        chainId: chainIdForFull,
        index: 0,
        isFullBaseline: true,
      };
      incrementalReport = {
        chainId: chainIdForFull,
        index: 0,
        isFullBaseline: true,
        baselineFile: null,
        baselineSha256: null,
        parentFile: null,
        parentSha256: null,
        localFiles: payloadEntries.length + 1,
        inheritedFiles: 0,
        tombstonedFiles: 0,
        localBytes: manifestPlainBytesForCapacity,
        chainLength: 1,
        chainBytesBefore: 0,
      };
    }
  }
  var faultChainId = manifest.incremental && typeof manifest.incremental.chainId === "string" ? manifest.incremental.chainId : null;
  var faultChainIndex = manifest.incremental && Number.isSafeInteger(manifest.incremental.index) ? manifest.incremental.index : null;
  annotateFaultEvidenceChain(manifest.faultEvidence, faultChainId, faultChainIndex);
  var manifestCheck = fmt.validateManifest(manifest, limits);
  if (!manifestCheck.ok) {
    await cleanupStagingBestEffort(stageRoot, logger);
    throw util.errorWithCode("MANIFEST_INVALID", "内部清单校验失败：" + manifestCheck.errors.slice(0, 8).join(","), 500);
  }
  var manifestBytes = Buffer.from(JSON.stringify(manifest, null, 2) + "\n", "utf8");
  // manifest 本身也是 readZipEntry/写后复验要读取的条目；超过读取上限时在这里失败，
  // 不能等 90% 的写后复验才报 ZIP_LIMIT“字节超限”。
  if (manifestBytes.length > limits.maxManifestBytes) {
    await cleanupStagingBestEffort(stageRoot, logger);
    throw capacityError(
      "BACKUP_TOO_LARGE",
      "manifest.json（写后复验需一次读取）",
      manifestBytes.length,
      limits.maxManifestBytes,
      [],
      413
    );
  }
  var zipPlainTotal = manifestPlainBytesForCapacity + manifestBytes.length;
  checkZipPlainCapacity(zipPlainTotal, limits, subtype === "incremental" ? "增量本地条目" : "全部条目");
  var manifestSha = util.sha256Buffer(manifestBytes);
  await util.writeFileAtomic(join(payloadRoot, fmt.MANIFEST_ENTRY), manifestBytes, { mode: 0o600 });
  payloadEntriesForZip.push({ name: fmt.MANIFEST_ENTRY, source: { type: "buffer", data: manifestBytes }, compress: "deflate" });

  // 8) 打包（全量写全部条目；增量只写本地条目 + manifest）
  progress("packing", 80, "生成 ZIP 备份包");
  var missing = [];
  for (var pe = 0; pe < payloadEntriesForZip.length; pe += 1) {
    if (payloadEntriesForZip[pe].source.type === "file") {
      if (!(await util.pathExists(payloadEntriesForZip[pe].source.path))) missing.push(payloadEntriesForZip[pe].name);
    }
  }
  if (missing.length > 0) {
    await cleanupStagingBestEffort(stageRoot, logger);
    throw util.errorWithCode("PAYLOAD_MISSING", "staging 缺少文件：" + missing.slice(0, 5).join(","), 500);
  }
  var finalName = fmt.backupFileName(kind, new Date(), util.randomSuffix(), subtype);
  // r19.17：自动基线链发布目录。新链在 chains/.tmp-chain-<chainId>-<随机>/ 内完整生成并复验，
  // 最后一次目录 rename 发布为 chains/<chainId>/；追加增量在已有链目录内按 ZIP→sidecar→最终复验→
  // 原子提交索引的顺序发布。
  var publishDir = paths.backupDir;
  var chainTempDir = null;
  if (kind === "baseline") {
    if (chainIsNewDir) {
      var chainsRoot = util.chainsDirOf(paths.backupDir);
      await util.ensureDir(chainsRoot);
      chainTempDir = join(chainsRoot, ".tmp-chain-" + chainTargetId + "-" + util.randomSuffix());
      await util.ensureDir(chainTempDir);
      publishDir = chainTempDir;
    } else {
      publishDir = chainTargetDir;
    }
  }
  var tempZipPath = join(publishDir, "." + finalName + "." + util.randomSuffix() + ".writing");
  var zipResult = await writeZip(tempZipPath, payloadEntriesForZip, {
    maxEntries: limits.maxEntries,
    maxTotalBytes: limits.maxZipPlainBytes,
    maxSingleEntryBytes: limits.maxSingleEntryBytes,
    maxArchiveBytes: limits.maxArchiveBytes,
  });
  progress("verifying", 90, "重新读取 ZIP 并校验 SHA-256");
  var verify = await verifyWrittenZip(tempZipPath, manifest, manifestSha, zipResult.sha256, limits);
  if (!verify.ok) {
    var stagedCleanup = await cleanupStagingBestEffort(stageRoot, logger);
    var tempCleanup = await cleanupFileBestEffort(tempZipPath, logger);
    if (chainTempDir) await util.removeTreeStrict(chainTempDir).catch(function () { return undefined; });
    var cleanupText = "";
    if (!stagedCleanup.cleaned || !tempCleanup.cleaned) {
      cleanupText = "；清理未确认：staging=" + (stagedCleanup.cleaned ? "cleaned" : "still-exists") +
        "，临时 ZIP=" + (tempCleanup.cleaned ? "cleaned" : "still-exists");
    }
    throw util.errorWithCode("BACKUP_VERIFY_FAILED", "备份包写入后校验失败：" + verify.errors.join("；") + cleanupText, 500);
  }
  var stagedFinalPath = join(publishDir, finalName);
  var finalExists = await util.pathExists(stagedFinalPath);
  if (finalExists) {
    // 理论上随机后缀已避免；仍存在则不覆盖旧备份
    await cleanupStagingBestEffort(stageRoot, logger);
    await cleanupFileBestEffort(tempZipPath, logger);
    if (chainTempDir) await util.removeTreeStrict(chainTempDir).catch(function () { return undefined; });
    throw util.errorWithCode("BACKUP_EXISTS", "备份文件名已存在，拒绝覆盖：" + finalName, 409);
  }
  try {
    await rename(tempZipPath, stagedFinalPath);
  } catch (error) {
    await cleanupStagingBestEffort(stageRoot, logger);
    await cleanupFileBestEffort(tempZipPath, logger);
    if (chainTempDir) await util.removeTreeStrict(chainTempDir).catch(function () { return undefined; });
    throw util.errorWithCode("BACKUP_PUBLISH_FAILED", "备份包发布失败：" + util.errText(error), 507);
  }
  var publishedSha = verify.sha256 === null ? "" : verify.sha256;
  try {
    await util.writeFileAtomic(stagedFinalPath + ".sha256", publishedSha + "  " + finalName + "\n", { mode: 0o600 });
  } catch (sidecarError) {
    await cleanupFileBestEffort(stagedFinalPath, logger);
    await cleanupFileBestEffort(stagedFinalPath + ".sha256", logger);
    if (chainTempDir) await cleanupTreeBestEffort(chainTempDir, logger);
    throw util.errorWithCode("BACKUP_PUBLISH_FAILED", "写入备份旁文件失败，本次未确认发布：" + util.errText(sidecarError), 507);
  }
  progress("verifying", 97, "备份包已发布，重新读取最终文件校验");
  // 发布后再次从最终路径复核（不落盘解压）
  var finalVerify = await verifyPublishedZip(stagedFinalPath, manifest, manifestSha, zipResult.sha256, publishedSha, limits);
  if (!finalVerify.ok) {
    // 发布后校验失败：尝试删除正式文件；删除失败/未确认时不得声称“已删除”
    var cleanupResults = [];
    cleanupResults.push({ path: stagedFinalPath, result: await cleanupFileBestEffort(stagedFinalPath, logger) });
    cleanupResults.push({ path: stagedFinalPath + ".sha256", result: await cleanupFileBestEffort(stagedFinalPath + ".sha256", logger) });
    cleanupResults.push({ path: stageRoot, result: await cleanupStagingBestEffort(stageRoot, logger) });
    if (chainTempDir) cleanupResults.push({ path: chainTempDir, result: await cleanupTreeBestEffort(chainTempDir, logger) });
    var remaining = [];
    for (var ci = 0; ci < cleanupResults.length; ci += 1) {
      var cr = cleanupResults[ci].result;
      if (!cr || cr.cleaned !== true || cr.stillExists === true) {
        remaining.push(cleanupResults[ci].path + (cr && cr.error ? "（" + cr.error + "）" : ""));
      }
    }
    var cleanupText = remaining.length > 0
      ? "；清理未确认，以下路径可能仍存在：" + remaining.join("；")
      : "；已确认删除不完整备份";
    throw util.errorWithCode("BACKUP_VERIFY_FAILED", "最终文件复验失败：" + finalVerify.errors.join("；") + cleanupText, 500);
  }
  var finalPath = stagedFinalPath;
  if (kind === "baseline") {
    var memberSize = (await stat(stagedFinalPath)).size;
    if (incrementalProof) {
      var appendIndex = await util.readChainIndex(chainTargetDir);
      if (!appendIndex.ok || appendIndex.indexSha256 !== incrementalProof.indexSha256) {
        await cleanupFileBestEffort(stagedFinalPath, logger);
        await cleanupFileBestEffort(stagedFinalPath + ".sha256", logger);
        throw util.errorWithCode("BACKUP_CHANGED", "发布增量前链索引已变化，拒绝覆盖", 409);
      }
    }
    var existingMembers = chainExistingIndex && chainExistingIndex.ok && chainExistingIndex.index
      ? chainExistingIndex.index.members.slice()
      : [];
    var nextMemberIndex = subtype === "incremental" ? existingMembers.length : 0;
    if (subtype === "incremental" && (!chainExistingIndex || !chainExistingIndex.ok || chainExistingIndex.index.head.index !== nextMemberIndex - 1)) {
      await cleanupFileBestEffort(stagedFinalPath, logger);
      await cleanupFileBestEffort(stagedFinalPath + ".sha256", logger);
      throw util.errorWithCode("BACKUP_CHAIN_INVALID", "增量提交前链索引头与成员数不一致，拒绝发布", 500);
    }
    var chainMembers = existingMembers.concat([{
      index: nextMemberIndex,
      name: finalName,
      subtype: subtype === "incremental" ? "incremental" : "full",
      size: memberSize,
      sha256: publishedSha,
      manifestSha: manifestSha,
      createdAt: manifest.createdAt,
    }]);
    var nextChainIndex = util.buildChainIndex(chainTargetId, chainMembers, {
      createdAt: chainExistingIndex && chainExistingIndex.ok && chainExistingIndex.index ? chainExistingIndex.index.createdAt : manifest.createdAt,
      updatedAt: util.nowIso(),
    });
    try {
      await util.writeChainIndexAtomic(publishDir, nextChainIndex);
    } catch (indexError) {
      await cleanupFileBestEffort(stagedFinalPath, logger);
      await cleanupFileBestEffort(stagedFinalPath + ".sha256", logger);
      if (chainTempDir) await cleanupTreeBestEffort(chainTempDir, logger);
      throw util.errorWithCode("BACKUP_PUBLISH_FAILED", "链索引提交失败，增量未生效：" + util.errText(indexError), 507);
    }
    if (chainIsNewDir) {
      var chainDestDir = chainTargetDir;
      if (await util.pathExists(chainDestDir)) {
        await cleanupTreeBestEffort(chainTempDir, logger);
        throw util.errorWithCode("BACKUP_EXISTS", "链目录已存在，拒绝覆盖：" + chainDestDir, 409);
      }
      try {
        await rename(chainTempDir, chainDestDir);
        chainTempDir = null;
      } catch (publishError) {
        await cleanupTreeBestEffort(chainTempDir, logger);
        throw util.errorWithCode("BACKUP_PUBLISH_FAILED", "链目录发布失败：" + util.errText(publishError), 507);
      }
      finalPath = join(chainDestDir, finalName);
    }
    // 最终链复验（实际 ZIP + sidecar + manifest + 索引全部一致性）；失败则回滚本次提交。
    progress("verifying", 98, "重新校验整条链与链索引");
    var finalProof = { members: new Map(), reuse: incrementalProof && incrementalProof.members, expectedFingerprint: nextChainIndex.chainFingerprint };
    var chainFinalCheck;
    try {
      chainFinalCheck = await verifyBackupChain(paths, finalPath, { verifyMembers: true, limits: limits, [CHAIN_VERIFICATION]: finalProof });
    } catch (error) {
      chainFinalCheck = { ok: false, errors: [util.errText(error)] };
    }
    if (!chainFinalCheck || chainFinalCheck.ok !== true || chainFinalCheck.healthy !== true || !await verifyTransactionEvidence(finalProof)) {
      if (chainIsNewDir) {
        await cleanupTreeBestEffort(chainTargetDir, logger);
      } else {
        await cleanupFileBestEffort(finalPath, logger);
        await cleanupFileBestEffort(finalPath + ".sha256", logger);
        if (chainExistingIndex && chainExistingIndex.ok && chainExistingIndex.index) {
          try { await util.writeChainIndexAtomic(chainTargetDir, chainExistingIndex.index); } catch (_) { /* 保持索引错误可见 */ }
        }
      }
      var finalErrors = chainFinalCheck && chainFinalCheck.errors;
      throw util.errorWithCode("BACKUP_VERIFY_FAILED", "最终链复验失败，本次备份未确认：" +
        (finalErrors && finalErrors.length ? finalErrors.slice(0, 6).join("；") : "校验后链成员或索引身份发生变化，或链目录不健康"), 500);
    }
    incrementalReport = Object.assign({}, incrementalReport || {}, {
      layout: util.CHAIN_INDEX_LAYOUT,
      chainId: chainTargetId,
      headName: finalName,
      chainLength: chainMembers.length,
      chainFingerprint: nextChainIndex.chainFingerprint,
    });
  }
  var finalInfo = await stat(finalPath);
  progress("done", 100, "备份完成");
  await cleanupStagingBestEffort(stageRoot, logger);
  var report = {
    ok: true,
    jobId: jobId,
    kind: kind,
    formatVersion: fmt.BACKUP_FORMAT_VERSION,
    subtype: subtype,
    workspaceScope: workspaceScope,
    incremental: incrementalReport,
    fullReason: isAutomaticBaseline && subtype === "full"
      ? (autoIncrementalPlan && typeof autoIncrementalPlan.reason === "string" ? autoIncrementalPlan.reason : "no-baseline")
      : null,
    backupAction: decision.action,
    triggerSource: triggerSource,
    file: finalPath,
    name: finalName,
    layout: kind === "baseline" ? util.CHAIN_INDEX_LAYOUT : "flat",
    chainId: kind === "baseline" ? chainTargetId : null,
    chainDir: kind === "baseline" ? chainTargetDir : null,
    chainIndex: kind === "baseline" ? { name: util.CHAIN_INDEX_FILE, fingerprint: incrementalReport && incrementalReport.chainFingerprint ? incrementalReport.chainFingerprint : null, index: nextMemberIndex } : null,
    size: finalInfo.size,
    sha256: publishedSha,
    createdAt: manifest.createdAt,
    counts: {
      sessions: totals.sessions,
      workspaces: totals.workspaces,
      workspaceFiles: totals.workspaceFiles,
      attachments: totals.attachments,
      pluginFiles: totals.pluginFiles,
      totalBytes: totals.bytes,
    },
    warnings: warnings,
    healthy: healthy,
    healthyBaseline: fmt.BACKUP_KIND_META[kind] ? fmt.BACKUP_KIND_META[kind].healthyBaseline === true : false,
    incompleteSessions: incompleteSessions,
    healthIssues: healthIssues,
    exclusions: exclusions,
    verified: true,
    verifiedAt: util.nowIso(),
    durationMs: Date.now() - startedAt,
    visible: paths.backupDirVisible,
    backupDir: paths.backupDir,
    coreVersion: versions.coreVersion || null,
  };
  if (logger) {
    logger.info(
      "备份完成：kind=" + kind + " subtype=" + subtype + " triggerSource=" + String(triggerSource || "-") + " file=" + finalPath + " size=" + finalInfo.size + " sha256=" + publishedSha
      + (incrementalReport && incrementalReport.isFullBaseline === false ? " chainId=" + incrementalReport.chainId + " index=" + incrementalReport.index : "")
    );
  }
  return report;
}

function deriveWorkspacesFromSessions(sessionPlan) {
  var byCwd = {};
  var order = [];
  for (var i = 0; i < sessionPlan.length; i += 1) {
    var item = sessionPlan[i];
    if (!item.cwd) continue;
    if (!byCwd[item.cwd]) {
      byCwd[item.cwd] = {
        path: item.cwd,
        title: item.cwd.split("/").pop() || item.cwd,
        sessionIds: [],
        createdAt: item.createdAt !== null ? new Date(item.createdAt).toISOString() : "",
        updatedAt: "",
      };
      order.push(item.cwd);
    }
    byCwd[item.cwd].sessionIds.push(item.id);
  }
  return order.map(function (cwd) {
    return byCwd[cwd];
  });
}

function defaultExclusions() {
  return [
    { pattern: "DSH_HOME/.credentials.yaml", reason: "凭据文件" },
    { pattern: "DSH_HOME/host-ready.json", reason: "宿主握手文件（含 token）" },
    { pattern: "DSH_HOME/openai-gateway/api-key", reason: "API 凭据" },
    { pattern: "DSH_HOME/.anonymous-user-id", reason: "匿名用户标识（不迁移）" },
    { pattern: "DSH_HOME/profiles/**/node_modules/**", reason: "插件安装目录（不迁移插件）" },
    { pattern: "DSH_HOME/profiles/**/.dsh-market/**", reason: "插件市场缓存" },
    { pattern: "DSH_HOME/profiles/**/.plugin-manager/**", reason: "插件管理缓存" },
    { pattern: "DSH_HOME/storages/session_projcache/**", reason: "会话投影缓存（可重建）" },
    { pattern: "DSH_HOME/attachments/**/tmp/**", reason: "附件临时文件" },
    { pattern: "DSH_HOME/**/*.lock", reason: "运行时锁文件" },
    { pattern: "DSH_HOME/profiles/**/.dshm-writer-lock/**", reason: "宿主 profile writer 锁目录（r19.19；不进入备份）" },
    { pattern: "DSH_HOME/.dshm-writer-lock/**", reason: "宿主 profile writer 锁目录（r19.19；不进入备份）" },
    { pattern: "DSH_HOME/profiles/**/writer-lock/**", reason: "旧版运行时写锁目录（r19.18；不进入备份）" },
    { pattern: "DSH_HOME/writer-lock/**", reason: "旧版运行时写锁目录（r19.18；不进入备份）" },
    { pattern: "**/node_modules/**", reason: "依赖目录（不迁移）" },
    { pattern: "**/.git/**", reason: "版本库元数据（不迁移）" },
    { pattern: "**/.cache/**", reason: "缓存目录" },
    { pattern: "**/.virtfs_metadata/**", reason: "虚拟文件系统元数据" },
    { pattern: "<备份目录>/**", reason: "备份自身（避免递归打包）" },
    { pattern: "<staging 目录>/**", reason: "备份/恢复临时目录" },
  ];
}

/**
 * 备份失败路径的 staging 清理：使用严格删除，失败时记录“仍存在”，不谎称已清理。
 * 返回 { cleaned, stillExists, error }。
 */
async function cleanupStagingBestEffort(stageRoot, logger) {
  var result = await util.removeTreeStrict(stageRoot);
  if (!result.ok || result.stillExists) {
    if (logger) logger.error("staging 清理失败或未确认（路径仍可能存在）：" + stageRoot + "：" + (result.error || "still-exists"));
    return { cleaned: false, stillExists: true, error: result.error || "still-exists" };
  }
  return { cleaned: true, stillExists: false, error: null };
}

/** 备份失败路径的单文件清理：同样严格判定，不吞错误。 */
async function cleanupFileBestEffort(filePath, logger) {
  var result = await util.removeFileStrict(filePath);
  if (!result.ok || result.stillExists) {
    if (logger) logger.error("临时文件清理失败或未确认（路径仍可能存在）：" + filePath + "：" + (result.error || "still-exists"));
    return { cleaned: false, stillExists: true, error: result.error || "still-exists" };
  }
  return { cleaned: true, stillExists: false, error: null };
}

/** 临时/发布目录清理：严格判定并在失败时如实记录。 */
async function cleanupTreeBestEffort(dirPath, logger) {
  if (typeof dirPath !== "string" || dirPath.length === 0) return { cleaned: true, stillExists: false, error: null };
  var result = await util.removeTreeStrict(dirPath);
  if (!result.ok || result.stillExists) {
    if (logger) logger.error("目录清理失败或未确认（路径仍可能存在）：" + dirPath + "：" + (result.error || "still-exists"));
    return { cleaned: false, stillExists: true, error: result.error || "still-exists" };
  }
  return { cleaned: true, stillExists: false, error: null };
}

async function cleanupOldStaging(stagingRoot) {
  var names = null;
  try {
    names = await readdir(stagingRoot);
  } catch (_) {
    return;
  }
  var now = Date.now();
  for (var i = 0; i < names.length; i += 1) {
    var full = join(stagingRoot, names[i]);
    try {
      var info = await stat(full);
      if (now - info.mtimeMs > 24 * 60 * 60 * 1000) await util.removeTreeQuietly(full);
    } catch (_) {
      // ignore
    }
  }
}

/** 任务失败时清空所有 staging（调用方持有单实例锁，不会有并发任务）。 */
async function cleanupAllStaging(stagingRoot) {
  var names = null;
  try {
    names = await readdir(stagingRoot);
  } catch (_) {
    return;
  }
  for (var i = 0; i < names.length; i += 1) {
    var result = await util.removeTreeStrict(join(stagingRoot, names[i]));
    if (!result.ok || result.stillExists) {
      try {
        console.error("[dshm-backup] staging 残留未清理：" + join(stagingRoot, names[i]) + "：" + (result.error || "still-exists"));
      } catch (_) {
        // ignore
      }
    }
  }
}

async function verifyWrittenZip(zipPath, manifest, manifestSha, expectedWholeSha, limits) {
  var errors = [];
  var activeLimits = normalizeBackupLimits(limits);
  try {
    var info = await stat(zipPath);
    if (info.size > activeLimits.maxArchiveBytes) {
      errors.push("ZIP 文件大小 " + info.size + " 超过上限 " + activeLimits.maxArchiveBytes);
    }
    var listed = await listZip(zipPath);
    if (listed.entries.length > activeLimits.maxEntries) {
      errors.push("ZIP 条目数 " + listed.entries.length + " 超过上限 " + activeLimits.maxEntries);
    }
    var plainTotal = 0;
    for (var i = 0; i < listed.entries.length; i += 1) {
      var listedEntry = listed.entries[i];
      if (!fmt.isSafeZipEntryName(listedEntry.name)) errors.push("不安全条目名：" + listedEntry.name);
      if (typeof listedEntry.size === "number") {
        plainTotal += listedEntry.size;
        if (listedEntry.size > activeLimits.maxSingleEntryBytes) {
          errors.push("单条目 " + listedEntry.name + " 大小 " + listedEntry.size + " 超过上限 " + activeLimits.maxSingleEntryBytes);
        }
      }
    }
    if (plainTotal > activeLimits.maxZipPlainBytes) {
      errors.push("ZIP 全部条目解压总大小 " + plainTotal + " 超过上限 " + activeLimits.maxZipPlainBytes);
    }
    var manifestRead = await readZipEntry(zipPath, fmt.MANIFEST_ENTRY);
    if (manifestRead.length > activeLimits.maxManifestBytes) {
      errors.push("manifest.json 大小 " + manifestRead.length + " 超过上限 " + activeLimits.maxManifestBytes);
    }
    var parsed = JSON.parse(manifestRead.toString("utf8"));
    var check = fmt.validateManifest(parsed, activeLimits);
    if (!check.ok) errors.push("manifest 校验失败：" + check.errors.slice(0, 5).join(","));
    if (util.sha256Buffer(manifestRead) !== manifestSha) errors.push("manifest SHA-256 不一致");
    var hashes = await hashZipEntries(zipPath);
    var byName = {};
    for (var h = 0; h < hashes.entries.length; h += 1) byName[hashes.entries[h].name] = hashes.entries[h];
    var expected = fmt.expectedPayloadHashes(manifest);
    var expectedNames = Object.keys(expected);
    var allowedEntries = {};
    allowedEntries[fmt.MANIFEST_ENTRY] = true;
    allowedEntries[fmt.PLUGIN_INVENTORY_ENTRY] = true;
    for (var ae = 0; ae < expectedNames.length; ae += 1) allowedEntries[expectedNames[ae]] = true;
    var tombstoneSet = incrementalTombstoneSet(manifest);
    for (var li = 0; li < listed.entries.length; li += 1) {
      var listedItem = listed.entries[li];
      if (!listedItem || typeof listedItem.name !== "string") { errors.push("ZIP 条目元数据无效"); continue; }
      if (listedItem.isDirectory) errors.push("备份包含目录条目：" + listedItem.name);
      if (listedItem.isSymlink) errors.push("备份包含符号链接条目：" + listedItem.name);
      if (tombstoneSet[listedItem.name] === true) { errors.push("增量包含已删除（墓碑）条目：" + listedItem.name); continue; }
      if (!allowedEntries[listedItem.name]) errors.push("备份包含未预期条目：" + listedItem.name);
    }
    for (var e = 0; e < expectedNames.length; e += 1) {
      var name = expectedNames[e];
      var item = byName[name];
      if (!item) {
        errors.push("备份包缺少文件：" + name);
        continue;
      }
      if (item.sha256 !== expected[name]) errors.push("文件 SHA-256 不一致：" + name);
    }
    if (!byName[fmt.PLUGIN_INVENTORY_ENTRY]) {
      errors.push("备份包缺少文件：" + fmt.PLUGIN_INVENTORY_ENTRY);
    } else {
      var inventoryCheck = await readInventoryConsistency(zipPath, manifest);
      errors = errors.concat(inventoryCheck.errors);
    }
    var actualSha = await util.sha256File(zipPath);
    if (expectedWholeSha && actualSha !== expectedWholeSha) errors.push("整包 SHA-256 与写入时不一致");
    return { ok: errors.length === 0, errors: errors, sha256: actualSha };
  } catch (error) {
    return { ok: false, errors: ["读取校验失败：" + util.errText(error)], sha256: null };
  }
}

/** 校验 ZIP 内 plugin-inventory.json 与 manifest.contents.plugins 一致（返回 errors 数组）。 */
async function readInventoryConsistency(zipPath, manifest) {
  var errors = [];
  try {
    var inventoryBytes = await readZipEntry(zipPath, fmt.PLUGIN_INVENTORY_ENTRY);
    var inventory = JSON.parse(inventoryBytes.toString("utf8"));
    if (!inventory || typeof inventory !== "object" || Array.isArray(inventory)) {
      errors.push("plugin-inventory.json 不是 JSON 对象");
      return { inventory: null, errors: errors };
    }
    if (typeof inventory.capturedAt !== "string") errors.push("plugin-inventory.json 缺少 capturedAt");
    var expectedPlugins = manifest && manifest.contents && manifest.contents.plugins ? manifest.contents.plugins : null;
    if (!expectedPlugins || typeof expectedPlugins !== "object") {
      errors.push("manifest 缺少插件清单");
    } else {
      if (JSON.stringify(inventory.core) !== JSON.stringify(expectedPlugins.core)) {
        errors.push("plugin-inventory.json core 与 manifest 不一致");
      }
      if (JSON.stringify(inventory.user) !== JSON.stringify(expectedPlugins.user)) {
        errors.push("plugin-inventory.json user 与 manifest 不一致");
      }
    }
    return { inventory: inventory, errors: errors };
  } catch (error) {
    errors.push("plugin-inventory.json 解析失败：" + util.errText(error));
    return { inventory: null, errors: errors };
  }
}

async function verifyPublishedZip(zipPath, manifest, manifestSha, expectedWholeSha, expectedSidecarSha, limits) {
  var result = await verifyWrittenZip(zipPath, manifest, manifestSha, expectedWholeSha, limits);
  var sidecar = null;
  try {
    sidecar = await readArchiveSidecar(zipPath);
  } catch (_) {
    sidecar = null;
  }
  if (sidecar === null) {
    result.ok = false;
    result.errors.push("发布后的 .sha256 旁文件缺失或无法安全读取");
  } else {
    var m = /^([0-9a-f]{64})/.exec(sidecar);
    if (!m || (expectedSidecarSha && m[1] !== expectedSidecarSha)) {
      result.ok = false;
      result.errors.push("旁文件 .sha256 与备份包不一致");
    }
  }
  return result;
}



/** 校验一个已有备份文件（供 UI 的“校验选中备份”）。 */
export async function verifyBackupFile(paths, filePath, options) {
  var parsed = fmt.parseBackupFileName(basename(String(filePath || "")));
  if (util.chainDirPathInfo(filePath) || (parsed && parsed.incremental)) {
    // 显式校验目录链／旧平铺增量必须查祖先，绝不使用事务证明。
    var verified = await verifyBackupChain(paths, filePath, options);
    var point = verified.ok ? verified.chain[verified.chain.length - 1] : null;
    return {
      ok: verified.ok, file: filePath, errors: verified.errors, manifest: verified.manifest,
      sha256: point && point.sha256, entries: point ? point.entries : 0,
      size: point && point.size, manifestSha: point && point.manifestSha,
      formatVersion: verified.manifest && verified.manifest.formatVersion,
      subtype: verified.subtype, incremental: verified.manifest && verified.manifest.incremental,
      logicalEntries: verified.logicalFiles || [],
    };
  }
  var standalone = await verifyArchiveMember(filePath, options);
  if (standalone.ok && standalone.subtype === "incremental") {
    standalone.ok = false;
    standalone.errors.push("增量备份文件名不符合基线增量命名规则，无法验证父链");
  }
  return standalone;
}

async function verifyArchiveMember(filePath, options) {
  var settings = options && typeof options === "object" ? options : {};
  var requireSidecar = settings.requireSidecar === true;
  var limits = normalizeBackupLimits(settings.limits);
  var result = {
    ok: false, file: filePath, errors: [], manifest: null, sha256: null, entries: 0,
    size: null, manifestSha: null, formatVersion: null, subtype: null, incremental: null, logicalEntries: [],
  };
  var lastProgress = 0;
  var onProgress = typeof settings.onProgress === "function" ? settings.onProgress : null;
  function report(percent, message) {
    if (!onProgress) return;
    var value = Math.max(0, Math.min(100, Math.round(percent)));
    // 单调、不越界；低于 100 的相同/回退百分比跳过，100 允许重复报告。
    if (value <= lastProgress && value < 100) return;
    lastProgress = value;
    try {
      onProgress(value, message);
    } catch (_) {
      // 进度回调异常不得破坏校验结果
    }
  }
  try {
    report(2, "读取备份文件");
    var info = await lstat(filePath);
    result.size = info.size;
    if (!info.isFile()) {
      result.errors.push("不是普通文件");
      return result;
    }
    if (info.size > limits.maxArchiveBytes) {
      result.errors.push("ZIP 文件大小 " + info.size + " 超过上限 " + limits.maxArchiveBytes);
    }
    report(5, "解析 ZIP 中央目录");
    var listed = await listZip(filePath);
    result.entries = listed.entries.length;
    if (listed.entries.length > limits.maxEntries) {
      result.errors.push("ZIP 条目数 " + listed.entries.length + " 超过上限 " + limits.maxEntries);
    }
    var plainTotal = 0;
    for (var le = 0; le < listed.entries.length; le += 1) {
      var listedEntry = listed.entries[le];
      if (typeof listedEntry.size !== "number") continue;
      plainTotal += listedEntry.size;
      if (listedEntry.size > limits.maxSingleEntryBytes) {
        result.errors.push("单条目 " + listedEntry.name + " 大小 " + listedEntry.size + " 超过上限 " + limits.maxSingleEntryBytes);
      }
    }
    if (plainTotal > limits.maxZipPlainBytes) {
      result.errors.push("ZIP 全部条目解压总大小 " + plainTotal + " 超过上限 " + limits.maxZipPlainBytes);
    }
    report(8, "读取 manifest.json");
    var manifestBytes = await readZipEntry(filePath, fmt.MANIFEST_ENTRY);
    if (manifestBytes.length > limits.maxManifestBytes) {
      throw util.errorWithCode("ZIP_LIMIT", "manifest.json 大小 " + manifestBytes.length + " 超过校验上限 " + limits.maxManifestBytes, 422);
    }
    var manifest = JSON.parse(manifestBytes.toString("utf8"));
    result.manifest = manifest;
    result.manifestSha = util.sha256Buffer(manifestBytes);
    result.formatVersion = Number.isSafeInteger(manifest && manifest.formatVersion) ? manifest.formatVersion : null;
    result.subtype = fmt.backupSubtypeOf(manifest);
    result.incremental = manifest && manifest.incremental !== undefined ? manifest.incremental : null;
    try {
      result.logicalEntries = fmt.deriveLogicalEntries(manifest);
    } catch (_) {
      result.logicalEntries = [];
    }
    var check = fmt.validateManifest(manifest, limits);
    if (!check.ok) result.errors = result.errors.concat(check.errors);
    var expectedHashes = fmt.expectedPayloadHashes(manifest);
    var allowedEntries = {};
    allowedEntries[fmt.MANIFEST_ENTRY] = true;
    allowedEntries[fmt.PLUGIN_INVENTORY_ENTRY] = true;
    var expectedEntryNames = Object.keys(expectedHashes);
    for (var ae = 0; ae < expectedEntryNames.length; ae += 1) {
      if (typeof expectedEntryNames[ae] === "string" && expectedEntryNames[ae].length > 0) {
        allowedEntries[expectedEntryNames[ae]] = true;
      }
    }
    var tombstoneSet = incrementalTombstoneSet(manifest);
    for (var li = 0; li < listed.entries.length; li += 1) {
      var listedItem = listed.entries[li];
      if (!listedItem || typeof listedItem.name !== "string") {
        result.errors.push("ZIP 条目元数据无效");
        continue;
      }
      if (listedItem.isDirectory) result.errors.push("备份包含目录条目：" + listedItem.name);
      if (listedItem.isSymlink) result.errors.push("备份包含符号链接条目：" + listedItem.name);
      if (tombstoneSet[listedItem.name] === true) {
        result.errors.push("增量包含已删除（墓碑）条目：" + listedItem.name);
        continue;
      }
      if (!allowedEntries[listedItem.name]) result.errors.push("备份包含未预期条目：" + listedItem.name);
    }
    report(10, "开始逐条目录验");
    var hashes = await hashZipEntries(filePath, {
      onProgress: function (done, total, info) {
        if (total > 0) {
          var percent = 10 + Math.floor((done / total) * 50);
          report(percent, "逐条校验 " + String((info && info.entry) || "") + "（" + done + "/" + total + " 字节）");
        }
      },
    });
    report(60, "逐条目录验完成");
    var byName = {};
    for (var i = 0; i < hashes.entries.length; i += 1) byName[hashes.entries[i].name] = hashes.entries[i];
    var expected = expectedHashes;
    var names = Object.keys(expected);
    for (var e = 0; e < names.length; e += 1) {
      if (!byName[names[e]]) result.errors.push("缺少文件：" + names[e]);
      else if (byName[names[e]].sha256 !== expected[names[e]]) result.errors.push("SHA-256 不一致：" + names[e]);
    }
    if (!byName[fmt.PLUGIN_INVENTORY_ENTRY]) {
      result.errors.push("缺少文件：" + fmt.PLUGIN_INVENTORY_ENTRY);
    } else {
      var inventoryCheck = await readInventoryConsistency(filePath, manifest);
      result.errors = result.errors.concat(inventoryCheck.errors);
    }
    var actual = await util.sha256File(filePath, function (done, total) {
      if (total > 0) report(60 + Math.floor((done / total) * 35), "整包 SHA-256（" + done + "/" + total + " 字节）");
    });
    report(95, "整包 SHA-256 完成");
    result.sha256 = actual;
    var sidecar = null;
    try {
      sidecar = await readArchiveSidecar(filePath);
    } catch (error) {
      if (!error || error.code !== "ENOENT") result.errors.push("无法读取普通 .sha256 旁文件：" + util.errText(error));
    }
    if (sidecar === null) {
      if (requireSidecar) result.errors.push("缺少旁文件 .sha256，无法确认整包身份");
    } else {
      var m = /^([0-9a-f]{64})/.exec(sidecar);
      if (!m || m[1] !== actual) result.errors.push("旁文件 .sha256 与备份包不一致");
    }
    report(97, "核对完成");
    result.ok = result.errors.length === 0;
    report(100, result.ok ? "校验通过" : "校验完成，发现不一致");
  } catch (error) {
    result.errors.push(util.errText(error));
  }
  return result;
}

// 证明不落盘、不由外部传入、也不单凭 mtime 作跨任务健康缓存。
const CHAIN_VERIFICATION = Symbol("chain-verification");
const VERIFIED_SNAPSHOTS = new WeakMap();
const INCREMENTAL_PLANS = new WeakMap();

async function archiveIdentity(path) {
  var info = await lstat(path, { bigint: true });
  if (!info.isFile() || info.isSymbolicLink()) throw new Error("非普通文件：" + basename(path));
  return info;
}

async function readArchiveSidecar(path) {
  var name = path + ".sha256";
  var before = await archiveIdentity(name);
  if (!fsConstants.O_NOFOLLOW || !fsConstants.O_NONBLOCK) throw new Error("运行时不支持安全读取旁文件");
  var handle = await open(name, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW | fsConstants.O_NONBLOCK);
  try {
    if (!util.identityEqual(before, await handle.stat({ bigint: true }))) throw new Error("打开旁文件前文件发生变化");
    var buffer = Buffer.alloc(64);
    var offset = 0;
    while (offset < buffer.length) {
      var read = await handle.read(buffer, offset, buffer.length - offset, offset);
      if (!read.bytesRead) break;
      offset += read.bytesRead;
    }
    if (!util.identityEqual(before, await handle.stat({ bigint: true })) || !util.identityEqual(before, await archiveIdentity(name))) {
      throw new Error("读取旁文件时文件发生变化");
    }
    return buffer.toString("utf8", 0, offset);
  } finally {
    await handle.close();
  }
}

async function checkMemberProof(path, proof) {
  if (!util.identityEqual(proof.identity, await archiveIdentity(path))) return false;
  var text = await readArchiveSidecar(path);
  var sha = /^([0-9a-f]{64})/.exec(text);
  return !!(sha && sha[1] === proof.verified.sha256 && util.identityEqual(proof.identity, await archiveIdentity(path)));
}

async function verifyChainMember(path, options, transaction) {
  if (!transaction) return verifyArchiveMember(path, options);
  try {
    var indexed = transaction.indexed && transaction.indexed.get(path);
    var previous = transaction.reuse && transaction.reuse.get(path);
    if (indexed && previous && indexed.size === previous.verified.size && indexed.sha256 === previous.verified.sha256 &&
        indexed.manifestSha === previous.verified.manifestSha && await checkMemberProof(path, previous)) {
      if (options.onProgress) options.onProgress(100, "事务内身份与旁文件复核通过");
      transaction.members.set(path, previous);
      return previous.verified;
    }
    var before = await archiveIdentity(path);
    var result = await verifyArchiveMember(path, options);
    if (!result.ok) return result;
    var proof = { identity: before, verified: result };
    if (Number(before.size) !== result.size || !await checkMemberProof(path, proof)) {
      throw new Error("完整校验期间文件或旁文件变化：" + basename(path));
    }
    transaction.members.set(path, proof);
    return result;
  } catch (error) {
    return { ok: false, errors: [util.errText(error)] };
  }
}

/**
 * r19.15 链校验：目标为全量/v1 时是单文件链；目标为 v2 增量时沿 parentFile 回溯到全量基线，
 * 逐成员做完整 ZIP/旁文件校验，并校验链元数据、逻辑继承/墓碑闭合、链容量与逐成员点健康。
 *
 * 返回 {ok, verified, healthy, errors, chain:[{file,name,size,sha256,manifestSha,manifest,pointHealthy,index}],
 *       manifest, chainId, index, subtype, kind, filenameKind, filenameSubtype, kindConsistent, subtypeConsistent,
 *       logicalFiles, chainFingerprint, chainBytes, createdAt, healthIssues, incompleteSessions, reason}
 * healthy = 链完整性通过 && 目标成员点健康（与旧 readBackupHealth 的口径一致）。
 */
async function verifyChainDirBackupChain(paths, filePath, options, dirInfo) {
  var settings = options && typeof options === "object" ? options : {};
  var transaction = settings[CHAIN_VERIFICATION];
  var limits = normalizeBackupLimits(settings.limits);
  var targetFile = typeof filePath === "string" ? filePath : "";
  var targetName = targetFile ? basename(targetFile) : "";
  var targetDir = targetFile ? dirname(targetFile) : "";
  var parsedTarget = targetName ? fmt.parseBackupFileName(targetName) : null;
  var progressCallback = typeof settings.onProgress === "function" ? settings.onProgress : null;
  var lastProgress = 0;
  function reportProgress(percent, message) {
    if (!progressCallback) return;
    var value = Math.max(0, Math.min(100, Math.round(percent)));
    if (value <= lastProgress && value < 100) return;
    lastProgress = value;
    try {
      progressCallback(value, message);
    } catch (_) {
      // 进度回调异常不得破坏校验
    }
  }
  var result = {
    ok: false, verified: false, healthy: false, errors: [], chain: [], manifest: null,
    chainId: null, index: null, subtype: null, kind: null,
    filenameKind: parsedTarget ? parsedTarget.kind : null,
    filenameSubtype: parsedTarget ? parsedTarget.subtype : null,
    kindConsistent: null, subtypeConsistent: null, logicalFiles: [],
    chainFingerprint: null, chainBytes: 0, createdAt: null, healthIssues: [], incompleteSessions: [],
    reason: "", layout: util.CHAIN_INDEX_LAYOUT, chainDir: dirInfo.chainDir, chainIndexReady: false,
    uncommittedMembers: [], headIndex: null,
  };
  function fail(errors) {
    if (Array.isArray(errors) && errors.length > 0) result.errors = errors;
    result.ok = false;
    result.verified = false;
    result.healthy = false;
    result.reason = "完整校验失败：" + result.errors.slice(0, 6).join("；");
    return result;
  }
  if (!targetName || !fmt.isRecognizedBackupFileName(targetName)) {
    return fail(["目标不是合法命名的备份文件：" + targetName]);
  }
  try {
    var targetLstat = await lstat(targetFile);
    if (targetLstat.isSymbolicLink() || !targetLstat.isFile()) return fail(["备份文件不是普通文件或为符号链接：" + targetName]);
  } catch (error) {
    return fail(["读取备份文件状态失败：" + util.errText(error)]);
  }
  var indexRead = await util.readChainIndex(targetDir);
  if (!indexRead.ok) {
    result.reason = "链索引缺失或损坏：" + indexRead.error;
    return fail([result.reason]);
  }
  var chainIndex = indexRead.index;
  if (chainIndex.chainId !== dirInfo.chainId) {
    return fail(["链索引 chainId 与链目录名不一致：" + String(chainIndex.chainId) + " ≠ " + dirInfo.chainId]);
  }
  result.chainIndexReady = true;
  var targetIndex = -1;
  for (var ti = 0; ti < chainIndex.members.length; ti += 1) {
    if (chainIndex.members[ti].name === targetName) { targetIndex = ti; break; }
  }
  if (targetIndex === -1) {
    return fail(["目标文件不在链索引的已提交成员中（未提交成员不得作为恢复来源）：" + targetName]);
  }
  var headEntry = chainIndex.members[chainIndex.members.length - 1];
  var headPath = join(targetDir, headEntry.name);
  if (transaction) {
    if (transaction.expectedFingerprint && transaction.expectedFingerprint !== chainIndex.chainFingerprint) {
      return fail(["最终提交的索引与本次写入计划不一致"]);
    }
    transaction.indexed = new Map(chainIndex.members.map(function (member) { return [join(targetDir, member.name), member]; }));
    transaction.indexSha256 = indexRead.indexSha256;
    transaction.chainDir = targetDir;
  }
  try {
    var headLstat = await lstat(headPath);
    if (headLstat.isSymbolicLink() || !headLstat.isFile()) return fail(["链头不是普通文件或为符号链接：" + headEntry.name]);
  } catch (_) {
    return fail(["链头文件缺失：" + headEntry.name]);
  }
  // 用既有同目录链校验完整验证链头（覆盖全链成员）；再逐项核对链索引与实测链。
  var flat = await verifyFlatBackupChain(paths, headPath, {
    verifyMembers: true,
    limits: limits,
    onProgress: settings.onProgress,
    [CHAIN_VERIFICATION]: transaction,
  });
  if (!flat || flat.ok !== true) {
    result.errors = flat && Array.isArray(flat.errors) && flat.errors.length > 0 ? flat.errors.slice() : ["链头完整校验失败"];
    result.reason = "完整校验失败：" + result.errors.slice(0, 6).join("；");
    return result;
  }
  var chainErrors = [];
  if (flat.chainId !== chainIndex.chainId) chainErrors.push("链索引 chainId 与 manifest 链不一致");
  if (!Array.isArray(flat.chain) || flat.chain.length !== chainIndex.members.length) {
    chainErrors.push("链索引成员数与完整校验链长度不一致");
  } else {
    for (var mi = 0; mi < chainIndex.members.length; mi += 1) {
      var im = chainIndex.members[mi];
      var cm = flat.chain[mi];
      var cmManifest = cm.manifest;
      var cmSubtype = fmt.backupSubtypeOf(cmManifest);
      if (!cm || cm.name !== im.name || cm.sha256 !== im.sha256 || cm.size !== im.size || cm.manifestSha !== im.manifestSha) {
        chainErrors.push("链索引成员与实测 ZIP 不一致：" + im.name);
        continue;
      }
      if (cmIndexOf(cmManifest) !== im.index) chainErrors.push("链索引成员序号与 manifest 不一致：" + im.name);
      if (cmSubtype !== im.subtype) chainErrors.push("链索引成员 subtype 与 manifest 不一致：" + im.name);
    }
  }
  if (flat.chainFingerprint !== chainIndex.chainFingerprint) chainErrors.push("链索引 chainFingerprint 与实测链不一致");
  if (flat.chainBytes !== chainIndex.chainBytes) chainErrors.push("链索引 chainBytes 与实测链不一致");
  if (chainErrors.length > 0) return fail(chainErrors);

  // 链目录内容白名单：索引+sidecar、已提交成员 ZIP+sidecar、未提交但严格命名的成员 ZIP+sidecar；
  // 其它普通文件/子目录/符号链接一律 fail closed。
  var indexedNames = {};
  for (var ii = 0; ii < chainIndex.members.length; ii += 1) indexedNames[chainIndex.members[ii].name] = true;
  var uncommitted = [];
  var unexpected = [];
  var dirEntries = [];
  try {
    dirEntries = await readdir(targetDir, { withFileTypes: true });
  } catch (error) {
    return fail(["读取链目录失败：" + util.errText(error)]);
  }
  var allowedFiles = {};
  allowedFiles[util.CHAIN_INDEX_FILE] = true;
  allowedFiles[util.CHAIN_INDEX_FILE + util.CHAIN_INDEX_SIDECAR_SUFFIX] = true;
  for (var di = 0; di < dirEntries.length; di += 1) {
    var de = dirEntries[di];
    if (de.name.charAt(0) === ".") continue; // 点前缀临时/发布中文件不是链成员
    if (de.isSymbolicLink()) { unexpected.push(de.name); continue; }
    if (de.isDirectory()) { unexpected.push(de.name + "/"); continue; }
    if (!de.isFile()) { unexpected.push(de.name); continue; }
    if (allowedFiles[de.name]) continue;
    var parsedDe = fmt.parseBackupFileName(de.name);
    if (!parsedDe || parsedDe.kind !== "baseline") {
      // 允许已提交/未提交成员的 sidecar。
      if (!/\.zip\.sha256$/i.test(de.name)) unexpected.push(de.name);
      continue;
    }
    if (indexedNames[de.name]) {
      allowedFiles[de.name] = true;
      allowedFiles[de.name + ".sha256"] = true;
      continue;
    }
    if (uncommitted.indexOf(de.name) === -1) uncommitted.push(de.name);
    allowedFiles[de.name] = true;
    allowedFiles[de.name + ".sha256"] = true;
  }
  // 第二次检查意外 sidecar 等（对未提交成员/未知文件按白名单最终判定）。
  for (var di2 = 0; di2 < dirEntries.length; di2 += 1) {
    var de2 = dirEntries[di2];
    if (de2.name.charAt(0) === ".") continue;
    if (allowedFiles[de2.name]) continue;
    if (de2.isFile() && /\.zip\.sha256$/i.test(de2.name)) {
      var baseZip = de2.name.slice(0, -".sha256".length);
      if (fmt.isRecognizedBackupFileName(baseZip) && (indexedNames[baseZip] || uncommitted.indexOf(baseZip) !== -1)) {
        allowedFiles[de2.name] = true;
        continue;
      }
    }
    if (unexpected.indexOf(de2.name) === -1) unexpected.push(de2.name);
  }
  if (unexpected.length > 0) {
    return fail(["链目录包含未预期文件/目录：" + unexpected.slice(0, 8).join("、")]);
  }
  if (transaction) {
    var latest = await util.readChainIndex(targetDir);
    if (!latest.ok || latest.indexSha256 !== indexRead.indexSha256) return fail(["验证期间链索引或旁文件发生变化"]);
  }
  var prefix = flat.chain.slice(0, targetIndex + 1);
  var targetMember = prefix[prefix.length - 1];
  var targetManifest = targetMember.manifest;
  var targetSubtype = fmt.backupSubtypeOf(targetManifest);
  result.chain = prefix;
  result.manifest = targetManifest;
  result.subtype = targetSubtype;
  result.kind = targetManifest && typeof targetManifest.kind === "string" ? targetManifest.kind : null;
  result.kindConsistent = result.kind !== null && result.filenameKind !== null ? result.kind === result.filenameKind : null;
  result.subtypeConsistent = targetSubtype !== null && result.filenameSubtype !== null ? targetSubtype === result.filenameSubtype : null;
  result.createdAt = targetManifest && typeof targetManifest.createdAt === "string" ? targetManifest.createdAt : null;
  result.logicalFiles = fmt.deriveLogicalEntries(targetManifest);
  result.chainId = chainIndex.chainId;
  result.index = targetIndex;
  result.headIndex = chainIndex.head ? chainIndex.head.index : chainIndex.members.length - 1;
  result.chainBytes = prefix.reduce(function (total, member) { return total + member.size; }, 0);
  result.chainFingerprint = chainFingerprintOf(prefix);
  // 恢复身份是目标前缀；目录盘点与清理仍对照已经完整校验的提交集合。
  result.fullChainFiles = flat.chain.map(function (member) { return member.name; });
  result.fullChainBytes = flat.chainBytes;
  result.fullChainFingerprint = flat.chainFingerprint;
  result.uncommittedMembers = uncommitted;
  result.healthIssues = targetMember.healthIssues || [];
  result.incompleteSessions = targetMember.incompleteSessions || [];
  result.ok = true;
  result.verified = true;
  result.healthy = targetMember.pointHealthy === true && uncommitted.length === 0;
  result.reason = uncommitted.length > 0
    ? "链目录存在未提交成员：" + uncommitted.slice(0, 4).join("、")
    : (result.healthy ? "" : (pointHealthOfManifest(targetManifest).reason || ""));
  return result;
}

function cmIndexOf(manifest) {
  return manifest && fmt.isObject(manifest.incremental) && Number.isSafeInteger(manifest.incremental.index)
    ? manifest.incremental.index
    : null;
}

export async function verifyBackupChain(paths, filePath, options) {
  var dirInfo = util.chainDirPathInfo(filePath);
  if (dirInfo) return await verifyChainDirBackupChain(paths, filePath, options, dirInfo);
  var flat = await verifyFlatBackupChain(paths, filePath, options);
  if (flat && typeof flat === "object") {
    flat.layout = "flat";
    flat.chainDir = null;
    flat.chainIndexReady = false;
    flat.uncommittedMembers = [];
    if (flat.chain && flat.chain.length > 0) flat.headIndex = flat.chain.length - 1;
  }
  return flat;
}

async function verifyTransactionEvidence(transaction) {
  try {
    if (transaction.chainDir) {
      var index = await util.readChainIndex(transaction.chainDir);
      if (!index.ok || index.indexSha256 !== transaction.indexSha256) return false;
    }
    for (var [file, proof] of transaction.members) {
      if (!await checkMemberProof(file, proof)) return false;
    }
    return true;
  } catch (_) {
    return false;
  }
}

/** 只供同一次预览/执行调用。证明在模块内绑定真实校验结果与成员，不接受外部伪造。 */
export async function verifyBackupChainForMaterialization(paths, filePath, options) {
  var settings = options || {};
  var limits = normalizeBackupLimits(settings.limits);
  var transaction = { members: new Map() };
  var chain = await verifyBackupChain(paths, filePath, Object.assign({}, settings, { limits: limits, [CHAIN_VERIFICATION]: transaction }));
  if (chain.ok && await verifyTransactionEvidence(transaction)) {
    var work = [chain];
    while (work.length) {
      var item = work.pop();
      if (!item || typeof item !== "object" || Object.isFrozen(item)) continue;
      Object.freeze(item);
      for (var key of Object.keys(item)) if (item[key] && typeof item[key] === "object") work.push(item[key]);
    }
    VERIFIED_SNAPSHOTS.set(chain, { paths: paths, filePath: filePath, limits: JSON.stringify(limits), transaction: transaction });
  } else if (chain.ok) {
    return Object.assign({}, chain, { ok: false, verified: false, healthy: false, errors: ["完整校验后链文件或索引发生变化"] });
  }
  return chain;
}

async function verifyFlatBackupChain(paths, filePath, options) {
  var settings = options && typeof options === "object" ? options : {};
  var transaction = settings[CHAIN_VERIFICATION];
  var limits = normalizeBackupLimits(settings.limits);
  var targetFile = typeof filePath === "string" ? filePath : "";
  var targetName = targetFile ? basename(targetFile) : "";
  var targetDir = targetFile ? dirname(targetFile) : "";
  var parsedTarget = targetName ? fmt.parseBackupFileName(targetName) : null;
  var progressCallback = typeof settings.onProgress === "function" ? settings.onProgress : null;
  var lastProgress = 0;
  function reportProgress(percent, message) {
    if (!progressCallback) return;
    var value = Math.max(0, Math.min(100, Math.round(percent)));
    if (value <= lastProgress && value < 100) return;
    lastProgress = value;
    try {
      progressCallback(value, message);
    } catch (_) {
      // 进度回调异常不得破坏校验
    }
  }
  var result = {
    ok: false,
    verified: false,
    healthy: false,
    errors: [],
    chain: [],
    manifest: null,
    chainId: null,
    index: null,
    subtype: null,
    kind: null,
    filenameKind: parsedTarget ? parsedTarget.kind : null,
    filenameSubtype: parsedTarget ? parsedTarget.subtype : null,
    kindConsistent: null,
    subtypeConsistent: null,
    logicalFiles: [],
    chainFingerprint: null,
    chainBytes: 0,
    createdAt: null,
    healthIssues: [],
    incompleteSessions: [],
    reason: "",
  };
  function fail(errors) {
    if (Array.isArray(errors) && errors.length > 0) result.errors = errors;
    result.ok = false;
    result.verified = false;
    result.healthy = false;
    result.reason = "完整校验失败：" + result.errors.slice(0, 6).join("；");
    return result;
  }
  if (!targetFile) {
    result.errors = ["备份文件路径为空"];
    return fail();
  }
  // 目标文件不得是符号链接（链成员统一要求普通文件）。
  try {
    var targetLstat = await lstat(targetFile);
    if (targetLstat.isSymbolicLink()) {
      result.errors = ["备份文件是符号链接：" + targetName];
      return fail();
    }
  } catch (error) {
    result.errors = ["读取备份文件状态失败：" + util.errText(error)];
    return fail();
  }
  var targetVerify = await verifyChainMember(targetFile, {
    requireSidecar: true,
    limits: limits,
    onProgress: function (percent, message) {
      reportProgress(2 + (Math.max(0, Math.min(100, percent)) / 100) * 23, "校验目标备份文件" + (message ? "：" + message : ""));
    },
  }, transaction);
  if (!targetVerify || targetVerify.ok !== true) {
    result.errors = targetVerify && Array.isArray(targetVerify.errors) && targetVerify.errors.length > 0 ? targetVerify.errors.slice() : ["目标备份校验失败"];
    return fail();
  }
  var targetManifest = targetVerify.manifest;
  var targetSubtype = fmt.backupSubtypeOf(targetManifest);
  result.manifest = targetManifest;
  result.subtype = targetSubtype;
  result.kind = targetManifest && typeof targetManifest.kind === "string" ? targetManifest.kind : null;
  result.filenameKind = parsedTarget ? parsedTarget.kind : null;
  result.filenameSubtype = parsedTarget ? parsedTarget.subtype : null;
  result.kindConsistent = result.kind !== null && result.filenameKind !== null ? result.kind === result.filenameKind : null;
  result.subtypeConsistent = targetSubtype !== null && result.filenameSubtype !== null ? targetSubtype === result.filenameSubtype : null;
  result.createdAt = targetManifest && typeof targetManifest.createdAt === "string" ? targetManifest.createdAt : null;
  result.logicalFiles = fmt.deriveLogicalEntries(targetManifest);

  function memberOf(file, name, verify, index) {
    var health = pointHealthOfManifest(verify.manifest);
    return {
      file: file,
      name: name,
      size: Number.isSafeInteger(verify.size) ? verify.size : 0,
      entries: verify.entries,
      sha256: verify.sha256,
      manifestSha: verify.manifestSha,
      manifest: verify.manifest,
      pointHealthy: health.healthy === true,
      healthIssues: health.healthIssues,
      incompleteSessions: health.incompleteSessions,
      index: index,
    };
  }

  // 非增量（v1 全量 / v2 全量 / manual 等）：单文件链。
  if (targetSubtype !== "incremental") {
    var singleChain = [memberOf(targetFile, targetName, targetVerify, 0)];
    var singleHealth = pointHealthOfManifest(targetManifest);
    var singleIndex = 0;
    var singleChainId = null;
    if (targetManifest && fmt.isObject(targetManifest.incremental)) {
      if (typeof targetManifest.incremental.chainId === "string" && CHAIN_ID_PATTERN.test(targetManifest.incremental.chainId)) {
        singleChainId = targetManifest.incremental.chainId;
      }
      if (Number.isSafeInteger(targetManifest.incremental.index) && targetManifest.incremental.index >= 0) {
        singleIndex = targetManifest.incremental.index;
      }
    }
    result.chain = singleChain;
    result.index = singleIndex;
    result.chainId = singleChainId;
    result.chainBytes = singleChain[0].size;
    result.chainFingerprint = chainFingerprintOf(singleChain);
    if (result.chainBytes > fmt.MAX_BACKUP_BYTES) {
      result.errors = ["备份包大小 " + result.chainBytes + " 超过链容量上限 " + fmt.MAX_BACKUP_BYTES];
      return fail();
    }
    result.ok = true;
    result.verified = true;
    result.healthy = singleHealth.healthy === true;
    result.healthIssues = singleHealth.healthIssues;
    result.incompleteSessions = singleHealth.incompleteSessions;
    result.reason = singleHealth.reason || "";
    reportProgress(100, "备份文件校验完成");
    return result;
  }

  // 增量：目标文件名必须是严格基线命名（否则无法作为链成员被引用/校验）。
  if (!parsedTarget || parsedTarget.kind !== "baseline") {
    result.errors = ["增量备份文件名不符合基线备份命名规则：" + targetName];
    return fail();
  }
  // 进度：先轻量探测父链成员大小（只读 manifest 元数据），得到整链真实字节数，
  // 再把逐成员 ZIP 校验进度按字节映射到 25%-95%，避免长时间停在 10% 后跳到 100%。
  var parentSizeByName = {};
  var totalChainBytes = Number.isSafeInteger(targetVerify.size) ? targetVerify.size : 0;
  try {
    var probeVerify = targetVerify;
    var probeVisited = {};
    probeVisited[targetName] = true;
    var probeSteps = 0;
    while (probeSteps < MAX_CHAIN_LENGTH) {
      var probeManifest = probeVerify.manifest;
      var probeInc = probeManifest && fmt.isObject(probeManifest.incremental) ? probeManifest.incremental : null;
      if (!probeInc || probeInc.isFullBaseline === true) break;
      var probeParentName = probeInc.parentFile;
      if (typeof probeParentName !== "string" || probeParentName.length === 0 || probeParentName.indexOf("/") !== -1 || probeParentName.indexOf("\\") !== -1 || probeParentName === "." || probeParentName === ".." || basename(probeParentName) !== probeParentName) break;
      if (probeVisited[probeParentName]) break;
      probeVisited[probeParentName] = true;
      var probeParentPath = join(targetDir, probeParentName);
      var probeParentInfo = await lstat(probeParentPath);
      if (probeParentInfo.isSymbolicLink() || !probeParentInfo.isFile()) break;
      parentSizeByName[probeParentName] = probeParentInfo.size;
      totalChainBytes += probeParentInfo.size;
      var probeBytes = await readZipEntry(probeParentPath, fmt.MANIFEST_ENTRY);
      probeVerify = { manifest: JSON.parse(probeBytes.toString("utf8")) };
      probeSteps += 1;
    }
  } catch (_) {
    // 探测失败不改变原有校验错误路径；进度退化为阶段消息。
  }
  var processedBytes = Number.isSafeInteger(targetVerify.size) ? targetVerify.size : 0;
  // 沿 parentFile 回溯到全量基线（同目录、严格命名、无路径分隔符、防环、限长）。
  var walked = []; // 从父到目标（先倒序收集）
  var visited = {};
  visited[targetName] = true;
  var cursorName = targetName;
  var cursorVerify = targetVerify;
  var walkErrors = [];
  var steps = 0;
  while (true) {
    var curManifest = cursorVerify.manifest;
    var curInc = curManifest && fmt.isObject(curManifest.incremental) ? curManifest.incremental : null;
    if (!curInc || curInc.isFullBaseline === true) break;
    var parentName = curInc.parentFile;
    if (typeof parentName !== "string" || parentName.length === 0 || parentName.indexOf("/") !== -1 || parentName.indexOf("\\") !== -1 || parentName === "." || parentName === ".." || basename(parentName) !== parentName) {
      walkErrors.push("增量链父包文件名非法：" + String(parentName));
      break;
    }
    var parsedParent = fmt.parseBackupFileName(parentName);
    if (!parsedParent || parsedParent.kind !== "baseline") {
      walkErrors.push("增量链父包不是合法基线备份文件名：" + parentName);
      break;
    }
    if (visited[parentName]) {
      walkErrors.push("增量链存在环：" + parentName);
      break;
    }
    if (steps >= MAX_CHAIN_LENGTH) {
      walkErrors.push("增量链长度超过上限 " + MAX_CHAIN_LENGTH);
      break;
    }
    steps += 1;
    visited[parentName] = true;
    var parentPath = join(targetDir, parentName);
    var parentLstat = null;
    try {
      parentLstat = await lstat(parentPath);
    } catch (_) {
      walkErrors.push("增量链缺少父包：" + parentName);
      break;
    }
    if (parentLstat.isSymbolicLink()) {
      walkErrors.push("增量链父包是符号链接：" + parentName);
      break;
    }
    if (!parentLstat.isFile()) {
      walkErrors.push("增量链父包不是普通文件：" + parentName);
      break;
    }
    var parentSize = Number.isSafeInteger(parentSizeByName[parentName]) ? parentSizeByName[parentName] : parentLstat.size;
    var parentVerify = await verifyChainMember(parentPath, {
      requireSidecar: true,
      limits: limits,
      onProgress: function (percent, message) {
        var ratio = totalChainBytes > 0
          ? (processedBytes + (Math.max(0, Math.min(100, percent)) / 100) * parentSize) / totalChainBytes
          : 0;
        reportProgress(25 + Math.max(0, Math.min(1, ratio)) * 70, "校验链成员 " + parentName + (message ? "：" + message : ""));
      },
    }, transaction);
    processedBytes += parentSize;
    if (!parentVerify || parentVerify.ok !== true) {
      walkErrors.push("增量链父包校验失败（" + parentName + "）：" + (parentVerify && Array.isArray(parentVerify.errors) ? parentVerify.errors.slice(0, 3).join("；") : "verify-failed"));
      break;
    }
    walked.unshift({ file: parentPath, name: parentName, verify: parentVerify });
    cursorName = parentName;
    cursorVerify = parentVerify;
  }
  if (walkErrors.length > 0) {
    result.errors = walkErrors;
    return fail();
  }
  walked.push({ file: targetFile, name: targetName, verify: targetVerify });
  var members = walked;

  // 链元数据 + 逻辑构成校验。
  var chainErrors = [];
  var chainId = null;
  var chainBytes = 0;
  var i;
  for (i = 0; i < members.length; i += 1) {
    var member = members[i];
    var vm = member.verify.manifest;
    var vInc = vm && fmt.isObject(vm.incremental) ? vm.incremental : null;
    chainBytes += Number.isSafeInteger(member.verify.size) ? member.verify.size : 0;
    if (!vm || vm.format !== fmt.BACKUP_FORMAT || vm.formatVersion !== fmt.BACKUP_FORMAT_VERSION) {
      chainErrors.push("增量链成员不是 v2 格式：" + member.name);
      continue;
    }
    if (vm.kind !== "baseline") {
      chainErrors.push("增量链成员 kind 不是 baseline：" + member.name);
      continue;
    }
    if (!vInc || !CHAIN_ID_PATTERN.test(vInc.chainId || "")) {
      chainErrors.push("增量链成员缺少合法 chainId：" + member.name);
      continue;
    }
    if (chainId === null) chainId = vInc.chainId;
    else if (vInc.chainId !== chainId) chainErrors.push("增量链成员 chainId 不一致：" + member.name);
    if (vInc.index !== i) chainErrors.push("增量链成员序号不连续：期望 " + i + "，实际 " + String(vInc.index) + "（" + member.name + "）");
    if (i === 0) {
      if (vInc.isFullBaseline !== true || vm.subtype !== "full") chainErrors.push("增量链起点不是全量基线：" + member.name);
    } else {
      if (vInc.isFullBaseline !== false || vm.subtype !== "incremental") chainErrors.push("增量链成员 subtype/isFullBaseline 不一致：" + member.name);
      var prevMember = members[i - 1];
      if (vInc.parentFile !== prevMember.name) chainErrors.push("增量链 parentFile 与上一成员不一致：" + member.name);
      if (vInc.parentSha256 !== prevMember.verify.sha256) chainErrors.push("增量链 parentSha256 与上一成员整包 SHA 不一致：" + member.name);
      if (vInc.baselineFile !== members[0].name) chainErrors.push("增量链 baselineFile 与全量基线不一致：" + member.name);
      if (vInc.baselineSha256 !== members[0].verify.sha256) chainErrors.push("增量链 baselineSha256 与全量基线 SHA 不一致：" + member.name);
      if (vInc.parentFile === member.name) chainErrors.push("增量链 parentFile 指向自身：" + member.name);
    }
    var parsedMember = fmt.parseBackupFileName(member.name);
    if (!parsedMember || parsedMember.kind !== "baseline") {
      chainErrors.push("增量链成员文件名不符合基线命名规则：" + member.name);
    } else if (i < members.length - 1) {
      // 非目标成员（父包）的文件名类型必须与 manifest 类型一致；目标成员的 subtype 一致性由 subtypeConsistent 报告。
      var expectSubtype = i === 0 ? "full" : "incremental";
      if (parsedMember.subtype !== expectSubtype) chainErrors.push("增量链成员文件名类型与 manifest 不一致：" + member.name);
    }
  }
  if (chainBytes > fmt.MAX_BACKUP_BYTES) {
    chainErrors.push("增量链总大小 " + chainBytes + " 超过链容量上限 " + fmt.MAX_BACKUP_BYTES);
  }
  // 逐增量成员：继承 / 本地 / 墓碑必须闭合。
  for (var c = 1; c < members.length && chainErrors.length === 0; c += 1) {
    var pm = members[c - 1].verify.manifest;
    var cm = members[c].verify.manifest;
    if (manifestWorkspaceScope(pm) !== manifestWorkspaceScope(cm)) {
      chainErrors.push("incremental-workspace-scope-mismatch：" + members[c].name + " 的工作区文件范围与父包不一致");
      break;
    }
    var incC = cm.incremental;
    var parentLogical = fmt.deriveLogicalEntries(pm);
    var currentLogical = fmt.deriveLogicalEntries(cm);
    var parentBy = {};
    for (var pi = 0; pi < parentLogical.length; pi += 1) parentBy[parentLogical[pi].entry] = parentLogical[pi];
    var currentBy = {};
    for (var ci = 0; ci < currentLogical.length; ci += 1) currentBy[currentLogical[ci].entry] = currentLogical[ci];
    var localEntries = Array.isArray(incC.localEntries) ? incC.localEntries : [];
    var localSet = {};
    for (var le = 0; le < localEntries.length; le += 1) localSet[localEntries[le]] = true;
    var tombList = Array.isArray(incC.tombstones) ? incC.tombstones : [];
    var tombSet = {};
    for (var tb = 0; tb < tombList.length; tb += 1) tombSet[tombList[tb].entry] = tombList[tb];
    for (var cu = 0; cu < currentLogical.length; cu += 1) {
      var curLogical = currentLogical[cu];
      if (localSet[curLogical.entry] === true) continue;
      var prevLogical = parentBy[curLogical.entry];
      if (!prevLogical || prevLogical.size !== curLogical.size || prevLogical.sha256 !== curLogical.sha256) {
        chainErrors.push("incremental-inherited-mismatch：" + members[c].name + " 的继承条目与父包不一致：" + curLogical.entry);
      }
    }
    for (var tb2 = 0; tb2 < tombList.length; tb2 += 1) {
      var tomb = tombList[tb2];
      var prevForTomb = parentBy[tomb.entry];
      if (!prevForTomb) chainErrors.push("incremental-tombstone-missing：" + members[c].name + " 的墓碑在父包中不存在：" + tomb.entry);
      else if (prevForTomb.sha256 !== tomb.sha256) chainErrors.push("incremental-tombstone-sha-mismatch：" + members[c].name + " 的墓碑 SHA 与父包不一致：" + tomb.entry);
      if (currentBy[tomb.entry]) chainErrors.push("incremental-tombstone-still-present：" + members[c].name + " 的墓碑条目仍在当前快照中：" + tomb.entry);
    }
    for (var pj = 0; pj < parentLogical.length; pj += 1) {
      var parentItem = parentLogical[pj];
      if (currentBy[parentItem.entry]) continue;
      if (!tombSet[parentItem.entry]) chainErrors.push("incremental-missing-tombstone：" + members[c].name + " 缺少已删除条目的墓碑：" + parentItem.entry);
    }
    var cmContents = cm.contents && typeof cm.contents === "object" ? cm.contents : {};
    var registryEntryName = cmContents.workspaceRegistry && typeof cmContents.workspaceRegistry.entry === "string" ? cmContents.workspaceRegistry.entry : null;
    for (var le2 = 0; le2 < localEntries.length; le2 += 1) {
      var localName = localEntries[le2];
      if (localName === fmt.PLUGIN_INVENTORY_ENTRY) continue;
      if (registryEntryName !== null && localName === registryEntryName) continue;
      if (!currentBy[localName]) chainErrors.push("incremental-local-entry-unknown：" + members[c].name + " 的本地条目不在当前逻辑清单中：" + localName);
    }
    if (registryEntryName !== null && localSet[registryEntryName] !== true) {
      chainErrors.push("incremental-registry-not-local：" + members[c].name + " 未本地写入 workspace 注册表");
    }
    if (fmt.isObject(incC.storage)) {
      var localLogicalCount = 0;
      for (var lc = 0; lc < currentLogical.length; lc += 1) if (localSet[currentLogical[lc].entry] === true) localLogicalCount += 1;
      if (Number.isSafeInteger(incC.storage.localFiles) && incC.storage.localFiles !== localEntries.length) {
        chainErrors.push("incremental-storage-mismatch：" + members[c].name + " 的 storage.localFiles 与 localEntries 不一致");
      }
      if (Number.isSafeInteger(incC.storage.inheritedFiles) && incC.storage.inheritedFiles !== currentLogical.length - localLogicalCount) {
        chainErrors.push("incremental-storage-mismatch：" + members[c].name + " 的 storage.inheritedFiles 与逻辑清单不一致");
      }
      if (Number.isSafeInteger(incC.storage.tombstonedFiles) && incC.storage.tombstonedFiles !== tombList.length) {
        chainErrors.push("incremental-storage-mismatch：" + members[c].name + " 的 storage.tombstonedFiles 与 tombstones 不一致");
      }
    }
  }
  if (chainErrors.length > 0) {
    result.errors = chainErrors;
    return fail();
  }
  var chain = [];
  for (var mi = 0; mi < members.length; mi += 1) chain.push(memberOf(members[mi].file, members[mi].name, members[mi].verify, mi));
  result.chain = chain;
  result.chainId = chainId;
  result.index = chain.length - 1;
  result.chainBytes = chainBytes;
  result.chainFingerprint = chainFingerprintOf(chain);
  result.logicalFiles = fmt.deriveLogicalEntries(targetManifest);
  var targetPoint = chain[chain.length - 1];
  result.healthIssues = targetPoint.healthIssues;
  result.incompleteSessions = targetPoint.incompleteSessions;
  result.ok = true;
  result.verified = true;
  result.healthy = targetPoint.pointHealthy === true;
  result.reason = result.healthy ? "" : (pointHealthOfManifest(targetManifest).reason || "");
  reportProgress(100, "增量链校验完成");
  return result;
}

/**
 * r19.8/r19.15 健康判断：执行真实 ZIP/链完整校验（不再只读 manifest）。
 * 增量目标会校验整条链（基线 + 所有增量 + 旁文件 + 链元数据 + 继承/墓碑闭合 + 链容量）；
 * 返回旧字段（ok/verified/healthy/reason/verificationErrors/incompleteSessions/healthIssues/kind/filenameKind/
 * kindConsistent/backupAction/triggerSource/createdAt）并追加 subtype/filenameSubtype/subtypeConsistent/
 * chainId/index/chainFiles/chainFingerprint。
 * 兼容 readBackupHealth(file)（paths 可为空，链成员必须与目标同目录）。
 */
export async function readBackupHealth(filePath, options) {
  var settings = options && typeof options === "object" ? options : {};
  var paths = settings.paths && typeof settings.paths === "object" ? settings.paths : null;
  var chain = await verifyBackupChain(paths, filePath, settings);
  var fallback = fmt.parseBackupFileName(basename(String(filePath || "")));
  if (!chain || chain.ok !== true) {
    var errors = chain && Array.isArray(chain.errors) && chain.errors.length > 0 ? chain.errors.slice() : ["校验失败"];
    return {
      ok: false,
      verified: false,
      healthy: false,
      reason: "完整校验失败：" + errors.slice(0, 6).join("；"),
      verificationErrors: errors,
      incompleteSessions: [],
      healthIssues: [],
      kind: chain && chain.kind ? chain.kind : null,
      filenameKind: chain && chain.filenameKind !== undefined ? chain.filenameKind : (fallback ? fallback.kind : null),
      kindConsistent: chain ? chain.kindConsistent : null,
      subtype: chain ? chain.subtype : null,
      filenameSubtype: chain && chain.filenameSubtype !== undefined ? chain.filenameSubtype : (fallback ? fallback.subtype : null),
      subtypeConsistent: chain ? chain.subtypeConsistent : null,
      backupAction: null,
      triggerSource: null,
      createdAt: null,
      chainId: null,
      index: null,
      chainFiles: [],
      chainFingerprint: null,
    };
  }
  var manifest = chain.manifest;
  return {
    ok: true,
    verified: true,
    healthy: chain.healthy === true,
    reason: chain.healthy === true ? "" : (chain.reason || ""),
    verificationErrors: [],
    incompleteSessions: chain.healthy === true ? [] : (chain.incompleteSessions || []),
    healthIssues: chain.healthy === true ? [] : (chain.healthIssues || []),
    kind: chain.kind,
    filenameKind: chain.filenameKind,
    kindConsistent: chain.kindConsistent,
    subtype: chain.subtype,
    filenameSubtype: chain.filenameSubtype,
    subtypeConsistent: chain.subtypeConsistent,
    backupAction: manifest && typeof manifest.backupAction === "string" ? manifest.backupAction : null,
    triggerSource: manifest && manifest.source && typeof manifest.source.triggerSource === "string" ? manifest.source.triggerSource : null,
    createdAt: chain.createdAt || null,
    chainId: chain.chainId || null,
    index: chain.index === undefined ? null : chain.index,
    chainFiles: chain.fullChainFiles || (Array.isArray(chain.chain) ? chain.chain.map(function (item) { return item.name; }) : []),
    chainFingerprint: chain.fullChainFingerprint || chain.chainFingerprint || null,
    layout: chain.layout || "flat",
    chainDir: chain.chainDir || null,
    uncommittedMembers: Array.isArray(chain.uncommittedMembers) ? chain.uncommittedMembers : [],
    headIndex: chain.headIndex,
  };
}

// ── r19.15 增链快照重建 / 依赖关系 / 单文件删除 ─────────────────────────────

async function listSnapshotFiles(rootDir) {
  var out = [];
  async function walk(dir, prefix) {
    var items = await readdir(dir, { withFileTypes: true });
    items.sort(function (a, b) { return a.name < b.name ? -1 : a.name > b.name ? 1 : 0; });
    for (var i = 0; i < items.length; i += 1) {
      var item = items[i];
      var rel = prefix ? prefix + "/" + item.name : item.name;
      if (item.isSymbolicLink()) throw util.errorWithCode("BACKUP_INTEGRITY_FAILED", "重建快照目录出现符号链接：" + rel, 422);
      if (item.isDirectory()) { await walk(join(dir, item.name), rel); continue; }
      if (item.isFile()) { out.push(rel); continue; }
      throw util.errorWithCode("BACKUP_INTEGRITY_FAILED", "重建快照目录出现非常规文件：" + rel, 422);
    }
  }
  await walk(rootDir, "");
  out.sort();
  return out;
}

async function verifyInventoryFileAgainstManifest(filePath, manifest) {
  try {
    var bytes = await readFile(filePath);
    var inv = JSON.parse(bytes.toString("utf8"));
    if (!inv || typeof inv !== "object" || Array.isArray(inv)) return "不是 JSON 对象";
    var expected = manifest && manifest.contents && manifest.contents.plugins ? manifest.contents.plugins : null;
    if (!expected || typeof expected !== "object") return "manifest 缺少插件清单";
    if (JSON.stringify(inv.core) !== JSON.stringify(expected.core)) return "core 不一致";
    if (JSON.stringify(inv.user) !== JSON.stringify(expected.user)) return "user 不一致";
    return null;
  } catch (error) {
    return util.errText(error);
  }
}

/** 核对 stateDir 恰为 manifest 逻辑清单 + registry(可选) + plugin-inventory，且大小/SHA 一致。 */
async function verifySnapshotState(stateDir, manifest, label) {
  var logical = fmt.deriveLogicalEntries(manifest);
  var expected = {};
  var i;
  for (i = 0; i < logical.length; i += 1) expected[logical[i].entry] = { size: logical[i].size, sha256: logical[i].sha256 };
  var contents = manifest && manifest.contents && typeof manifest.contents === "object" ? manifest.contents : {};
  var registry = contents.workspaceRegistry && typeof contents.workspaceRegistry.entry === "string" ? contents.workspaceRegistry : null;
  if (registry) expected[registry.entry] = { size: null, sha256: registry.sha256 };
  expected[fmt.PLUGIN_INVENTORY_ENTRY] = { size: null, sha256: null, inventory: true };
  var files = await listSnapshotFiles(stateDir);
  for (i = 0; i < files.length; i += 1) {
    if (expected[files[i]]) continue;
    var extraPath = join(stateDir, files[i]);
    var removed = await util.removeFileStrict(extraPath);
    if (!removed.ok || removed.stillExists || (await util.pathExists(extraPath))) {
      throw util.errorWithCode("BACKUP_INTEGRITY_FAILED", "重建快照（" + label + "）时无法清理非预期条目：" + files[i], 422);
    }
  }
  var remaining = await listSnapshotFiles(stateDir);
  var remainingSet = {};
  for (i = 0; i < remaining.length; i += 1) remainingSet[remaining[i]] = true;
  var expectedNames = Object.keys(expected).sort();
  for (i = 0; i < expectedNames.length; i += 1) {
    if (!remainingSet[expectedNames[i]]) {
      throw util.errorWithCode("BACKUP_INTEGRITY_FAILED", "重建快照（" + label + "）缺少条目：" + expectedNames[i], 422);
    }
  }
  for (i = 0; i < remaining.length; i += 1) {
    var name = remaining[i];
    var abs = join(stateDir, name);
    var info = await stat(abs);
    if (!info.isFile()) throw util.errorWithCode("BACKUP_INTEGRITY_FAILED", "重建快照（" + label + "）条目不是普通文件：" + name, 422);
    var exp = expected[name];
    if (exp.size !== null && info.size !== exp.size) {
      throw util.errorWithCode("BACKUP_INTEGRITY_FAILED", "重建快照（" + label + "）条目大小不一致：" + name, 422);
    }
    if (exp.inventory === true) {
      var invError = await verifyInventoryFileAgainstManifest(abs, manifest);
      if (invError) throw util.errorWithCode("BACKUP_INTEGRITY_FAILED", "重建快照（" + label + "）plugin-inventory 与 manifest 不一致：" + invError, 422);
      continue;
    }
    var sha = await util.sha256File(abs);
    if (sha !== exp.sha256) throw util.errorWithCode("BACKUP_INTEGRITY_FAILED", "重建快照（" + label + "）条目 SHA-256 不一致：" + name, 422);
  }
}

async function moveSnapshotFile(source, destination) {
  await mkdir(dirname(destination), { recursive: true });
  await rename(source, destination);
}

/**
 * 增量链快照重建：验证整条链 → 在 stagingRoot 下解出基线并在临时 stateDir 上逐个应用增量
 * （本地条目覆盖、墓碑删除、registry/inventory 覆盖、清理非预期条目）→ 每步核对 stateDir
 * 恰为期望条目且大小/SHA 一致 → 生成“独立全量”的 snapshot.zip 与 reconstructed manifest。
 * 任何异常都会清理临时目录并抛出带 code 的错误（BACKUP_CHAIN_INVALID / BACKUP_INTEGRITY_FAILED）。
 * 目标为全量/v1 时直接返回原文件（tempDir=null，restore 走直接路径）。
 */
export async function materializeChainSnapshot(paths, filePath, options) {
  var settings = options && typeof options === "object" ? options : {};
  var progressCallback = typeof settings.onProgress === "function" ? settings.onProgress : null;
  var lastProgress = 0;
  function reportProgress(percent, message) {
    if (!progressCallback) return;
    var value = Math.max(0, Math.min(100, Math.round(percent)));
    if (value <= lastProgress && value < 100) return;
    lastProgress = value;
    try {
      progressCallback(value, message);
    } catch (_) {
      // 进度回调异常不得破坏重建
    }
  }
  reportProgress(2, "校验增量链并发现父链成员");
  var chain = settings.verifiedChain;
  var proof = chain && VERIFIED_SNAPSHOTS.get(chain);
  if (!proof) chain = await verifyBackupChainForMaterialization(paths, filePath, {
    verifyMembers: true,
    limits: settings.limits,
    onProgress: function (percent, message) {
      reportProgress(2 + (Math.max(0, Math.min(100, percent)) / 100) * 33, "校验增量链成员" + (message ? "：" + message : ""));
    },
  });
  if (!chain || chain.ok !== true) {
    var chainError = util.errorWithCode(
      "BACKUP_CHAIN_INVALID",
      "增量链校验失败，拒绝重建快照：" + ((chain && chain.errors) || ["verify-failed"]).slice(0, 6).join("；"),
      422
    );
    chainError.chainErrors = chain && Array.isArray(chain.errors) ? chain.errors.slice() : [];
    throw chainError;
  }
  proof = VERIFIED_SNAPSHOTS.get(chain);
  VERIFIED_SNAPSHOTS.delete(chain);
  if (!proof || proof.paths !== paths || proof.filePath !== filePath ||
      proof.limits !== JSON.stringify(normalizeBackupLimits(settings.limits)) || !await verifyTransactionEvidence(proof.transaction)) {
    throw util.errorWithCode("BACKUP_CHANGED", "重建快照前链成员或索引已变化，请重新预览", 409);
  }
  if (chain.subtype !== "incremental") {
    return {
      ok: true,
      direct: true,
      zipPath: filePath,
      manifest: chain.manifest,
      targetManifest: chain.manifest,
      chain: chain.chain,
      chainResult: chain,
      chainFingerprint: chain.chainFingerprint,
      tempDir: null,
      chainBytes: chain.chainBytes,
      reconstructedManifestSha: null,
      snapshotSha256: chain.chain[0] ? chain.chain[0].sha256 : null,
      snapshotSize: chain.chain[0] ? chain.chain[0].size : null,
    };
  }
  var stagingRoot = paths && typeof paths.stagingRoot === "string" && paths.stagingRoot.length > 0 ? paths.stagingRoot : dirname(filePath);
  var tempDir = null;
  try {
    reportProgress(36, "创建逻辑快照重建临时目录");
    await util.ensureDir(stagingRoot);
    tempDir = join(stagingRoot, "chain-" + util.randomSuffix() + util.randomSuffix());
    await util.ensureDir(tempDir);
    var stateDir = join(tempDir, "state");
    await util.ensureDir(stateDir);
    var members = chain.chain;
    var memberBytesTotal = 0;
    for (var mb = 0; mb < members.length; mb += 1) memberBytesTotal += Number.isSafeInteger(members[mb].size) ? members[mb].size : 0;
    var memberBytesDone = 0;
    // 1) 基线：解出全部条目并移入 stateDir（manifest.json 不进 state）。
    var baselineDir = join(tempDir, "member-0");
    await extractZip(members[0].file, baselineDir, {
      expectedHashes: fmt.expectedPayloadHashes(members[0].manifest),
      maxTotalBytes: fmt.MAX_BACKUP_BYTES,
      maxFileBytes: fmt.MAX_BACKUP_BYTES,
      onProgress: function (done, total) {
        if (memberBytesTotal <= 0) return;
        var ratio = Math.max(0, Math.min(1, (total > 0 ? done / total : 0)));
        reportProgress(36 + ((memberBytesDone + ratio * members[0].size) / memberBytesTotal) * 38, "解出全量基线并重建逻辑快照");
      },
    });
    var baselineFiles = await listSnapshotFiles(baselineDir);
    var bf;
    for (bf = 0; bf < baselineFiles.length; bf += 1) {
      var baseRel = baselineFiles[bf];
      if (baseRel === fmt.MANIFEST_ENTRY) continue;
      var baseDest = join(stateDir, baseRel);
      if (!util.isInsidePath(stateDir, baseDest)) throw util.errorWithCode("BACKUP_INTEGRITY_FAILED", "重建快照基线条目越界：" + baseRel, 422);
      await moveSnapshotFile(join(baselineDir, baseRel), baseDest);
    }
    memberBytesDone += Number.isSafeInteger(members[0].size) ? members[0].size : 0;
    await verifySnapshotState(stateDir, members[0].manifest, "baseline");
    reportProgress(36 + (memberBytesTotal > 0 ? (memberBytesDone / memberBytesTotal) * 38 : 38), "全量基线已重建");
    // 2) 逐增量：删除墓碑 → 覆盖本地条目 → 清理非预期 → 核对精确状态。
    for (var mi = 1; mi < members.length; mi += 1) {
      var member = members[mi];
      var memberDir = join(tempDir, "member-" + mi);
      reportProgress(36 + (memberBytesTotal > 0 ? (memberBytesDone / memberBytesTotal) * 38 : 38), "应用增量 #" + mi + "：" + member.name);
      await extractZip(member.file, memberDir, {
        expectedHashes: fmt.expectedPayloadHashes(member.manifest),
        maxTotalBytes: fmt.MAX_BACKUP_BYTES,
        maxFileBytes: fmt.MAX_BACKUP_BYTES,
        onProgress: function (done, total) {
          if (memberBytesTotal <= 0) return;
          var ratio = Math.max(0, Math.min(1, (total > 0 ? done / total : 0)));
          reportProgress(36 + ((memberBytesDone + ratio * member.size) / memberBytesTotal) * 38, "解出增量 #" + mi + " 并应用本地条目");
        },
      });
      var inc = member.manifest && fmt.isObject(member.manifest.incremental) ? member.manifest.incremental : {};
      var tombList = Array.isArray(inc.tombstones) ? inc.tombstones : [];
      for (var ti = 0; ti < tombList.length; ti += 1) {
        var tombEntry = tombList[ti] && tombList[ti].entry;
        if (typeof tombEntry !== "string") throw util.errorWithCode("BACKUP_INTEGRITY_FAILED", "增量墓碑条目非法", 422);
        var tombPath = join(stateDir, tombEntry);
        if (!util.isInsidePath(stateDir, tombPath)) throw util.errorWithCode("BACKUP_INTEGRITY_FAILED", "重建快照墓碑条目越界：" + tombEntry, 422);
        if (!(await util.pathExists(tombPath))) {
          throw util.errorWithCode("BACKUP_INTEGRITY_FAILED", "重建快照时待删除条目缺失：" + tombEntry + "（成员 " + member.name + "）", 422);
        }
        var tombRemove = await util.removeFileStrict(tombPath);
        if (!tombRemove.ok || tombRemove.stillExists || (await util.pathExists(tombPath))) {
          throw util.errorWithCode("BACKUP_INTEGRITY_FAILED", "重建快照时无法删除墓碑条目：" + tombEntry, 422);
        }
      }
      var localEntries = Array.isArray(inc.localEntries) ? inc.localEntries : [];
      for (var li = 0; li < localEntries.length; li += 1) {
        var localEntry = localEntries[li];
        var localSrc = join(memberDir, localEntry);
        if (!(await util.pathExists(localSrc))) {
          throw util.errorWithCode("BACKUP_INTEGRITY_FAILED", "成员 ZIP 缺少本地条目：" + localEntry + "（成员 " + member.name + "）", 422);
        }
        var localDest = join(stateDir, localEntry);
        if (!util.isInsidePath(stateDir, localDest)) throw util.errorWithCode("BACKUP_INTEGRITY_FAILED", "重建快照本地条目越界：" + localEntry, 422);
        await moveSnapshotFile(localSrc, localDest);
      }
      memberBytesDone += Number.isSafeInteger(member.size) ? member.size : 0;
      await verifySnapshotState(stateDir, member.manifest, "member-" + mi);
      reportProgress(36 + (memberBytesTotal > 0 ? (memberBytesDone / memberBytesTotal) * 38 : 38), "增量 #" + mi + " 已应用到逻辑快照");
    }
    // 3) 重建 manifest：subtype=full + incremental 改写为独立全量基线元数据（format.validateManifest 要求
    //    v2 baseline 必带 incremental 块；不能保留 isFullBaseline:false）+ 顶层 reconstruction 记录来源链。
    var targetManifest = chain.manifest;
    var reconstructed = JSON.parse(JSON.stringify(targetManifest));
    reconstructed.subtype = "full";
    reconstructed.incremental = {
      formatVersion: fmt.BACKUP_FORMAT_VERSION,
      chainId: chain.chainId,
      index: 0,
      isFullBaseline: true,
    };
    reconstructed.reconstruction = {
      chainId: chain.chainId,
      index: chain.index,
      members: members.map(function (item) { return { name: item.name, sha256: item.sha256, size: item.size }; }),
      reconstructedAt: util.nowIso(),
    };
    var reconstructedCheck = fmt.validateManifest(reconstructed);
    if (!reconstructedCheck.ok) {
      throw util.errorWithCode("BACKUP_INTEGRITY_FAILED", "重建快照 manifest 校验失败：" + reconstructedCheck.errors.slice(0, 8).join(","), 422);
    }
    var reconstructedBytes = Buffer.from(JSON.stringify(reconstructed, null, 2) + "\n", "utf8");
    if (reconstructedBytes.length > fmt.MAX_MANIFEST_BYTES) {
      throw util.errorWithCode("BACKUP_INTEGRITY_FAILED", "重建快照 manifest 超过上限：" + reconstructedBytes.length, 422);
    }
    var reconstructedManifestSha = util.sha256Buffer(reconstructedBytes);
    // 4) 写出完整全量 snapshot.zip 并做写后复验（期望本地条目 = 全部逻辑条目 + registry）。
    var snapEntries = [];
    var snapLogical = fmt.deriveLogicalEntries(reconstructed);
    for (var sl = 0; sl < snapLogical.length; sl += 1) {
      var logicalEntry = snapLogical[sl].entry;
      snapEntries.push({ name: logicalEntry, source: { type: "file", path: join(stateDir, logicalEntry) }, compress: compressionForName(logicalEntry) });
    }
    var snapRegistry = reconstructed.contents && reconstructed.contents.workspaceRegistry && typeof reconstructed.contents.workspaceRegistry.entry === "string"
      ? reconstructed.contents.workspaceRegistry
      : null;
    if (snapRegistry) {
      snapEntries.push({ name: snapRegistry.entry, source: { type: "file", path: join(stateDir, snapRegistry.entry) }, compress: "deflate" });
    }
    snapEntries.push({ name: fmt.PLUGIN_INVENTORY_ENTRY, source: { type: "file", path: join(stateDir, fmt.PLUGIN_INVENTORY_ENTRY) }, compress: "deflate" });
    snapEntries.push({ name: fmt.MANIFEST_ENTRY, source: { type: "buffer", data: reconstructedBytes }, compress: "deflate" });
    var snapshotPath = join(tempDir, "snapshot.zip");
    reportProgress(76, "生成独立全量 snapshot.zip");
    var snapshotZip = await writeZip(snapshotPath, snapEntries, {
      maxEntries: fmt.MAX_ZIP_ENTRIES,
      maxTotalBytes: fmt.MAX_BACKUP_BYTES,
      maxSingleEntryBytes: ZIP_LIMIT.maxSingleEntryBytes,
      maxArchiveBytes: ZIP_LIMIT.maxTotalBytes,
    });
    reportProgress(90, "复验重建的 snapshot.zip");
    var snapshotVerify = await verifyWrittenZip(snapshotPath, reconstructed, reconstructedManifestSha, snapshotZip.sha256, null);
    if (!snapshotVerify.ok) {
      throw util.errorWithCode("BACKUP_INTEGRITY_FAILED", "重建快照 ZIP 写后校验失败：" + snapshotVerify.errors.slice(0, 6).join("；"), 422);
    }
    var snapshotInfo = await stat(snapshotPath);
    if (!await verifyTransactionEvidence(proof.transaction)) {
      throw util.errorWithCode("BACKUP_CHANGED", "重建快照期间链成员或索引已变化，请重新预览", 409);
    }
    reportProgress(100, "增量链逻辑快照重建完成");
    return {
      ok: true,
      direct: false,
      zipPath: snapshotPath,
      manifest: reconstructed,
      targetManifest: targetManifest,
      chain: chain.chain,
      chainResult: chain,
      chainFingerprint: chain.chainFingerprint,
      tempDir: tempDir,
      chainBytes: chain.chainBytes,
      reconstructedManifestSha: reconstructedManifestSha,
      snapshotSha256: snapshotVerify.sha256,
      snapshotSize: snapshotInfo.size,
    };
  } catch (error) {
    if (tempDir) {
      try {
        await util.removeTreeStrict(tempDir);
      } catch (_) {
        // 清理失败不覆盖原始错误
      }
    }
    if (error && typeof error.code === "string" && (error.code === "BACKUP_CHAIN_INVALID" || error.code === "BACKUP_INTEGRITY_FAILED")) throw error;
    throw util.errorWithCode("BACKUP_INTEGRITY_FAILED", "重建增量链快照失败：" + util.errText(error), 422);
  }
}

/**
 * 查找仍引用目标备份（作为父包/基线）的后续增量文件（同目录、严格命名；返回绝对文件路径数组）。
 * 只读 manifest 沿 parentFile/baselineFile 引用关系回溯；不要求链完整（父包缺失/被篡改也算引用）。
 * 无法读取 manifest 的 `-inc` 文件无法证明其未引用目标，保守视为依赖。
 */
export async function findChainDependents(paths, filePath, options) {
  var dependents = [];
  var target = typeof filePath === "string" ? filePath : "";
  if (!target) return dependents;
  var targetName = basename(target);
  var targetDir = dirname(target);
  if (paths && typeof paths.backupDir === "string" && paths.backupDir.length > 0) {
    // 只在当前插件自己的备份目录内检查（根目录或规范 chains/<chainId>/）；旧目录只读，不参与删除。
    var allowedDependentsDir = resolve(targetDir) === resolve(paths.backupDir);
    var depDirInfo = util.chainDirPathInfo(target);
    if (depDirInfo && resolve(depDirInfo.chainDir) === resolve(util.chainDirOf(paths.backupDir, depDirInfo.chainId))) allowedDependentsDir = true;
    if (!allowedDependentsDir) return dependents;
  }
  var entries = [];
  try {
    entries = await util.listBackupEntries(targetDir);
  } catch (_) {
    return dependents;
  }
  var byName = {};
  var i;
  for (i = 0; i < entries.length; i += 1) {
    if (entries[i] && typeof entries[i].name === "string") byName[entries[i].name] = entries[i];
  }
  var manifestCache = {};
  async function manifestOf(name) {
    if (Object.prototype.hasOwnProperty.call(manifestCache, name)) return manifestCache[name];
    var entry = byName[name];
    var parsed = null;
    if (entry) {
      try {
        var bytes = await readZipEntry(entry.file, fmt.MANIFEST_ENTRY);
        parsed = JSON.parse(bytes.toString("utf8"));
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) parsed = null;
      } catch (_) {
        parsed = null;
      }
    }
    manifestCache[name] = parsed;
    return parsed;
  }
  for (i = 0; i < entries.length; i += 1) {
    var entry = entries[i];
    if (!entry || entry.recognized !== true || entry.kind !== "baseline" || typeof entry.file !== "string") continue;
    // 禁止跨目录/跨链引用：只检查与目标同目录的成员。
    if (resolve(dirname(entry.file)) !== resolve(targetDir)) continue;
    if (entry.name === targetName || entry.file === target) continue;
    var parsedName = fmt.parseBackupFileName(entry.name);
    var manifest = await manifestOf(entry.name);
    var referenced = false;
    var unreadableIncremental = false;
    if (!manifest) {
      if (parsedName && parsedName.subtype === "incremental") unreadableIncremental = true;
    } else {
      var visited = {};
      var cursor = manifest;
      var steps = 0;
      while (cursor && fmt.isObject(cursor.incremental) && cursor.incremental.isFullBaseline === false) {
        var inc = cursor.incremental;
        if (typeof inc.parentFile === "string" && inc.parentFile === targetName) { referenced = true; break; }
        if (typeof inc.baselineFile === "string" && inc.baselineFile === targetName) { referenced = true; break; }
        var parentName = typeof inc.parentFile === "string" ? inc.parentFile : null;
        if (!parentName || parentName.indexOf("/") !== -1 || parentName.indexOf("\\") !== -1 || parentName === "." || parentName === ".." || basename(parentName) !== parentName) break;
        if (visited[parentName]) break;
        visited[parentName] = true;
        steps += 1;
        if (steps > MAX_CHAIN_LENGTH) break;
        cursor = await manifestOf(parentName);
      }
    }
    if (referenced || unreadableIncremental) dependents.push(entry.file);
  }
  return dependents;
}

/**
 * 删除单个备份文件（仅当前 backupDir 内、严格命名的普通文件、非符号链接）：
 *   · 仍被后续增量引用 → 409 BACKUP_IN_USE_BY_CHAIN，不删任何文件；
 *   · 先删 ZIP 并确认不存在，再删 .sha256 并确认不存在；
 *   · ZIP 删除失败 → BACKUP_DELETE_FAILED（不删旁文件）；
 *   · ZIP 已删但旁文件失败/未确认 → BACKUP_DELETE_PARTIAL（ok:false，report residual）。
 */
export async function deleteBackup(runtime, filePath, options) {
  var backupDir = runtime && runtime.paths && typeof runtime.paths.backupDir === "string" ? runtime.paths.backupDir : "";
  var targetInput = typeof filePath === "string" ? filePath : "";
  var baseResult = {
    ok: false,
    file: targetInput,
    name: targetInput ? basename(targetInput) : null,
    fileDeleted: false,
    sidecarDeleted: false,
    residual: [],
  };
  if (!backupDir || !targetInput) {
    return Object.assign({}, baseResult, { statusCode: 400, code: "BACKUP_FILE_INVALID", error: "缺少备份文件路径或备份目录未配置" });
  }
  var backupDirResolved = resolve(backupDir);
  var target = resolve(targetInput);
  var name = basename(target);
  baseResult.file = target;
  baseResult.name = name;
  if (dirname(target) !== backupDirResolved) {
    return Object.assign({}, baseResult, { statusCode: 400, code: "BACKUP_FILE_INVALID", error: "只能删除当前备份目录内的备份文件：" + target });
  }
  if (!fmt.isRecognizedBackupFileName(name)) {
    return Object.assign({}, baseResult, { statusCode: 400, code: "BACKUP_FILE_INVALID", error: "未识别的备份文件名，拒绝删除：" + name });
  }
  var info = null;
  try {
    info = await lstat(target);
  } catch (error) {
    if (error && error.code === "ENOENT") {
      return Object.assign({}, baseResult, { statusCode: 404, code: "BACKUP_NOT_FOUND", error: "备份文件不存在：" + name });
    }
    return Object.assign({}, baseResult, { statusCode: 500, code: "BACKUP_DELETE_FAILED", error: "读取备份文件状态失败：" + util.errText(error) });
  }
  if (info.isSymbolicLink()) {
    return Object.assign({}, baseResult, { statusCode: 400, code: "BACKUP_FILE_INVALID", error: "备份文件是符号链接，拒绝删除：" + name });
  }
  if (!info.isFile()) {
    return Object.assign({}, baseResult, { statusCode: 400, code: "BACKUP_FILE_INVALID", error: "不是普通备份文件，拒绝删除：" + name });
  }
  // 引用关系：目标仍被后续增量引用时不得单独删除。
  var dependents = [];
  try {
    dependents = await findChainDependents(runtime.paths, target, options);
  } catch (_) {
    dependents = [];
  }
  if (Array.isArray(dependents) && dependents.length > 0) {
    var depNames = dependents.map(function (item) { return basename(String(item || "")); });
    return Object.assign({}, baseResult, {
      statusCode: 409,
      code: "BACKUP_IN_USE_BY_CHAIN",
      error: "该备份仍被后续增量引用，不能单独删除：" + depNames.join("、"),
      dependents: dependents,
    });
  }
  var zipResult = await util.removeFileStrict(target);
  var zipExists = await util.pathExists(target);
  if (!zipResult.ok || zipResult.stillExists || zipExists) {
    return Object.assign({}, baseResult, {
      statusCode: 500,
      code: "BACKUP_DELETE_FAILED",
      error: "删除备份 ZIP 失败或未确认（文件可能仍存在）：" + (zipResult.error || "still-exists"),
      fileDeleted: false,
      sidecarDeleted: false,
      residual: [],
    });
  }
  var sidecarPath = target + ".sha256";
  var sidecarExisted = await util.pathExists(sidecarPath);
  if (!sidecarExisted) {
    return Object.assign({}, baseResult, { ok: true, fileDeleted: true, sidecarExisted: false, sidecarDeleted: false, residual: [] });
  }
  var sidecarResult = await util.removeFileStrict(sidecarPath);
  var sidecarExistsNow = await util.pathExists(sidecarPath);
  if (!sidecarResult.ok || sidecarResult.stillExists || sidecarExistsNow) {
    return Object.assign({}, baseResult, {
      statusCode: 500,
      code: "BACKUP_DELETE_PARTIAL",
      error: "备份 ZIP 已删除，但 .sha256 旁文件删除失败或未确认（残留）：" + (sidecarResult.error || "still-exists"),
      fileDeleted: true,
      sidecarExisted: true,
      sidecarDeleted: false,
      residual: [sidecarPath],
    });
  }
  return Object.assign({}, baseResult, { ok: true, fileDeleted: true, sidecarExisted: true, sidecarDeleted: true, residual: [] });
}

// ── 清理策略（链感知 + 懒校验/缓存）────────────────────────────────────────

function cleanupPausedResponse(reason, pausedReason, scope) {
  return {
    paused: true,
    reason: reason,
    scope: scope === undefined ? null : scope,
    removed: [],
    failed: [],
    residual: [],
    protected: [],
    pausedReason: pausedReason || "",
    verifiedFiles: 0,
    cacheHits: 0,
  };
}

function cleanupPointTime(entry, meta) {
  var t = Date.parse(entry && entry.mtime ? entry.mtime : "");
  if (!isFinite(t) && meta && meta.createdAt) t = Date.parse(meta.createdAt);
  if (!isFinite(t)) t = 0;
  return t;
}

/** 最新优先：mtime 主导（与旧清理排序一致）；同毫秒时同链用 index 倒序，否则文件名倒序。 */
function cleanupRecNewestFirst(a, b) {
  if (a.time !== b.time) return b.time - a.time;
  if (a.kind === "baseline" && b.kind === "baseline" && a.index !== b.index) return b.index - a.index;
  return a.name < b.name ? 1 : a.name > b.name ? -1 : 0;
}

/**
 * r19.7/r19.14/r19.15 统一清理策略（A/B/C，链感知 + 懒校验/缓存）。
 * 只在调用方确认“新备份已发布、最终路径复验通过且健康”后调用（或由测试直接调用）。
 *
 * 关键规则：
 *   · 只处理当前 runtime.paths.backupDir 中严格命名的备份及其 .sha256 旁文件；不动旧插件目录、
 *     rollback/staging/恢复目标，不递归删除目录；不删未识别 ZIP；
 *   · 基线按 chainId 分组为链：保留点是“每个成员文件”（每个成员都是可独立恢复的快照点）；
 *     新保留 keep.baseline 个最新点；只要有保留点，整条链全部保留；无保留点的链整链候选删除；
 *   · manual/emergency/pre-restore 每个文件一个保留点，只保留最新 keep[kind] 个；
 *   · 文件名 kind/subtype 与 manifest 不一致的文件受保护（不参与保留计数、不删除）；
 *   · 不预先全量校验所有备份：先用 manifest 元数据（readManifestMetaOnly）分组/定保留；
 *     健康门槛优先信任本次 newBackup（已完整验证）；否则按“最新优先”校验非候选文件直到证明
 *     存在健康备份（缓存命中不重复校验）；仍无则退而校验候选，全部失败才 paused（fail closed）；
 *     基线候选另要求“候选之外存在已验证健康基线（或本次新备份即健康基线）”，否则保护全部基线候选；
 *   · 删除任何候选前先做完整链/文件校验（缓存）；校验失败或链不完整 → protected，不删除；
 *   · 基线链按反向依赖顺序删除（新成员先删、基线最后）；ZIP 删除失败即停止继续删更老/父成员，
 *     剩余成员进入 protected（“依赖链中的新成员未确认删除，父包仍被引用”）；
 *   · ZIP 删除确认后才算 removed；旁文件失败/残留如实进入 residual/failed(partial)。
 */
export async function cleanupBackups(runtime, options) {
  var opts = options && typeof options === "object" ? options : {};
  var settingsState = runtime.settingsState;
  if (
    !settingsState ||
    settingsState.corrupt === true ||
    settingsState.configCorrupt === true ||
    (runtime.config && runtime.config.__autoWritePaused === true)
  ) {
    return cleanupPausedResponse(
      "配置或 UI 设置损坏/未就绪：自动清理已暂停",
      (settingsState && (settingsState.loadError || settingsState.configError)) || (runtime.config && runtime.config.__loadError) || ""
    );
  }
  var settings = settingsState.settings;
  var cleanup = settings && settings.cleanup ? settings.cleanup : null;
  if (!cleanup || !cleanup.keep || ["A", "B", "C"].indexOf(cleanup.scope) === -1) {
    return cleanupPausedResponse("清理设置无效：自动清理已暂停", "invalid-settings");
  }
  var scope = cleanup.scope;
  var managed = scope === "A" ? ["baseline"] : scope === "B" ? ["baseline", "emergency"] : ["manual", "baseline", "emergency", "pre-restore"];
  var keep = cleanup.keep;
  var mk;
  for (mk = 0; mk < managed.length; mk += 1) {
    var limitValue = keep[managed[mk]];
    if (!Number.isSafeInteger(limitValue) || limitValue < 0) {
      return cleanupPausedResponse("清理保留份数无效：" + managed[mk], "invalid-keep", scope);
    }
  }
  var entries = [];
  try {
    entries = await util.listBackupEntries(runtime.paths.backupDir);
  } catch (error) {
    return {
      paused: false,
      scope: scope,
      removed: [],
      failed: [{ file: runtime.paths.backupDir, error: "列出备份目录失败：" + util.errText(error), type: "list", partial: false }],
      residual: [],
      protected: [],
      verifiedFiles: 0,
      cacheHits: 0,
    };
  }
  var recognized = entries.filter(function (entry) {
    return entry && entry.recognized === true && typeof entry.file === "string";
  });
  var healthCache = opts.healthCache && typeof opts.healthCache === "object"
    ? opts.healthCache
    : (runtime.healthCache && typeof runtime.healthCache === "object" ? runtime.healthCache : (runtime.healthCache = {}));
  var metaCache = runtime.cleanupMetaCache && typeof runtime.cleanupMetaCache === "object" ? runtime.cleanupMetaCache : (runtime.cleanupMetaCache = {});
  var trace = { verifiedFiles: 0, cacheHits: 0 };
  var backupDirResolved = resolve(runtime.paths.backupDir);

  // 本次新发布的备份：由 backup-service 在 verifyPublishedZip + manifest health 之后传入，直接信任，不再重算。
  var newBackupRaw = fmt.isObject(opts.newBackup) ? opts.newBackup : null;
  var newBackupFile = newBackupRaw && typeof newBackupRaw.file === "string"
    ? newBackupRaw.file
    : (typeof opts.newBackupFile === "string" ? opts.newBackupFile : null);
  var newBackupHealthy = false;
  if (newBackupRaw) newBackupHealthy = newBackupRaw.healthy === true && newBackupRaw.healthyVerified !== false;
  else if (typeof opts.newBackupFile === "string" && opts.newBackupHealthy === true) newBackupHealthy = true;
  var newBackupKind = newBackupRaw && typeof newBackupRaw.kind === "string" ? newBackupRaw.kind : null;
  var newBackupResolved = newBackupFile ? resolve(newBackupFile) : null;

  async function metaFor(entry) {
    var key = entry.file + ":" + entry.size + ":" + entry.mtime;
    if (metaCache[key]) return metaCache[key];
    var metaKeys = Object.keys(metaCache);
    if (metaKeys.length > 200) {
      for (var d = 0; d < metaKeys.length - 150; d += 1) delete metaCache[metaKeys[d]];
    }
    var meta = await readManifestMetaOnly(entry.file);
    metaCache[key] = meta;
    return meta;
  }

  async function healthFor(entry) {
    var key = entry.file + ":" + entry.size + ":" + entry.mtime;
    if (Object.prototype.hasOwnProperty.call(healthCache, key) && healthCache[key]) {
      trace.cacheHits += 1;
      return healthCache[key];
    }
    trace.verifiedFiles += 1;
    var health = null;
    try {
      health = await readBackupHealth(entry.file);
    } catch (error) {
      health = {
        ok: false, verified: false, healthy: false, reason: util.errText(error),
        kind: null, kindConsistent: null, subtypeConsistent: null, createdAt: null,
        verificationErrors: [util.errText(error)], incompleteSessions: [], healthIssues: [], chainFiles: [], chainFingerprint: null,
      };
    }
    healthCache[key] = health;
    var cacheKeys = Object.keys(healthCache);
    if (cacheKeys.length > 160) {
      for (var d = 0; d < cacheKeys.length - 120; d += 1) delete healthCache[cacheKeys[d]];
    }
    return health;
  }

  function healthIsHealthy(h) {
    return !!(h && h.ok === true && h.verified === true && h.healthy === true && h.kindConsistent !== false && h.subtypeConsistent !== false);
  }
  function healthIsIntact(h) {
    return !!(h && h.ok === true && h.verified === true && h.kindConsistent !== false && h.subtypeConsistent !== false);
  }

  // 1) 元数据分级：mismatch 受保护；其余按基线 chainId 分链 / 非基线单文件。
  var records = [];
  var protectedFiles = [];
  var i;
  for (i = 0; i < recognized.length; i += 1) {
    var entry = recognized[i];
    var parsed = fmt.parseBackupFileName(entry.name);
    if (!parsed) {
      protectedFiles.push({ file: entry.file, kind: entry.kind, reason: "未识别文件名，不参与自动删除" });
      continue;
    }
    var meta = await metaFor(entry);
    var rec = {
      entry: entry,
      file: entry.file,
      name: entry.name,
      kind: parsed.kind,
      filenameSubtype: parsed.subtype,
      manifestKind: meta.ok ? meta.kind : null,
      manifestSubtype: meta.ok ? meta.subtype : null,
      formatVersion: meta.ok ? meta.formatVersion : null,
      createdAt: meta.ok ? meta.createdAt : null,
      meta: meta,
      time: cleanupPointTime(entry, meta),
      index: meta.ok && meta.incremental && Number.isSafeInteger(meta.incremental.index) ? meta.incremental.index : 0,
      chainId: meta.ok && meta.incremental && typeof meta.incremental.chainId === "string" && CHAIN_ID_PATTERN.test(meta.incremental.chainId) ? meta.incremental.chainId : null,
      hasIncrementalMeta: !!(meta.ok && meta.incremental && Number.isSafeInteger(meta.incremental.index) && typeof meta.incremental.isFullBaseline === "boolean"),
      chainKey: null,
      mismatch: false,
    };
    if (meta.ok && rec.manifestKind !== null && rec.manifestKind !== rec.kind) {
      rec.mismatch = true;
      protectedFiles.push({ file: entry.file, kind: rec.kind, reason: "文件名后缀与 manifest 类型不一致，不参与自动删除与健康基线判断" });
      records.push(rec);
      continue;
    }
    if (meta.ok && rec.manifestSubtype !== null && rec.manifestSubtype !== rec.filenameSubtype) {
      rec.mismatch = true;
      protectedFiles.push({ file: entry.file, kind: rec.kind, reason: "文件名增量/全量后缀与 manifest 类型不一致，不参与自动删除与健康基线判断" });
      records.push(rec);
      continue;
    }
    if (rec.kind === "baseline" && rec.formatVersion === fmt.BACKUP_FORMAT_VERSION && rec.chainId && rec.hasIncrementalMeta) {
      rec.chainKey = "chain:" + rec.chainId;
    } else {
      rec.chainKey = "file:" + rec.file;
    }
    records.push(rec);
  }

  // 同一 chainId 同时出现在平铺根层与链目录时，全部受保护，不参与自动删除（布局冲突）。
  var chainIdDirs = {};
  for (i = 0; i < records.length; i += 1) {
    var clr = records[i];
    if (!clr || clr.mismatch || clr.kind !== "baseline" || !clr.chainId) continue;
    var cdir = resolve(dirname(clr.file));
    if (!chainIdDirs[clr.chainId]) chainIdDirs[clr.chainId] = {};
    chainIdDirs[clr.chainId][cdir] = true;
  }
  for (i = 0; i < records.length; i += 1) {
    var clr2 = records[i];
    if (!clr2 || clr2.mismatch || clr2.kind !== "baseline" || !clr2.chainId) continue;
    var dirsForId = chainIdDirs[clr2.chainId] || {};
    if (Object.keys(dirsForId).length > 1) {
      clr2.mismatch = true;
      protectedFiles.push({ file: clr2.file, kind: "baseline", reason: "同一 chainId 同时存在于多个目录（布局冲突），不参与自动删除" });
    }
  }

  var recordsByFile = {};
  var chainMap = {};
  var chainKeys = [];
  var nonBaselineRecords = [];
  var baselinePoints = [];
  for (i = 0; i < records.length; i += 1) {
    var r = records[i];
    recordsByFile[r.file] = r;
    if (r.mismatch) continue;
    if (r.kind === "baseline") {
      baselinePoints.push(r);
      if (!chainMap[r.chainKey]) {
        chainMap[r.chainKey] = { key: r.chainKey, chainId: r.chainId, isSingleton: r.chainKey.indexOf("file:") === 0, members: [] };
        chainKeys.push(r.chainKey);
      }
      chainMap[r.chainKey].members.push(r);
    } else {
      nonBaselineRecords.push(r);
    }
  }
  var chains = [];
  for (i = 0; i < chainKeys.length; i += 1) {
    var chainUnit0 = chainMap[chainKeys[i]];
    chainUnit0.members.sort(function (a, b) {
      if (a.index !== b.index) return a.index - b.index;
      return a.name < b.name ? -1 : a.name > b.name ? 1 : 0;
    });
    chainUnit0.head = chainUnit0.members[chainUnit0.members.length - 1];
    chainUnit0.time = Math.min.apply(null, chainUnit0.members.map(function (m) { return m.time; }));
    chains.push(chainUnit0);
  }

  // 2) 保留计算：基线按“快照点”保留 keep.baseline 个最新点 → 命中的链整链保留；其余链成为候选。
  var keptChainKeys = {};
  var newBackupRecord = newBackupResolved ? recordsByFile[newBackupResolved] : null;
  var sortedPoints = baselinePoints.slice().sort(cleanupRecNewestFirst);
  var baselineKeep = keep.baseline;
  for (i = 0; i < sortedPoints.length; i += 1) {
    if (i < baselineKeep) keptChainKeys[sortedPoints[i].chainKey] = true;
  }
  if (newBackupRecord && newBackupRecord.kind === "baseline" && !newBackupRecord.mismatch) keptChainKeys[newBackupRecord.chainKey] = true;
  var newBackupIsBaseline = !!(newBackupHealthy && ((newBackupRecord && newBackupRecord.kind === "baseline") || newBackupKind === "baseline"));

  var victimNonBaseline = [];
  var keptNonBaselineSet = {};
  for (i = 0; i < managed.length; i += 1) {
    var managedKind = managed[i];
    if (managedKind === "baseline") continue;
    var sameKind = nonBaselineRecords.filter(function (item) { return item.kind === managedKind; }).sort(cleanupRecNewestFirst);
    var kindKeep = keep[managedKind];
    for (var s = 0; s < sameKind.length; s += 1) {
      if (s < kindKeep || (newBackupResolved && resolve(sameKind[s].file) === newBackupResolved)) keptNonBaselineSet[sameKind[s].file] = true;
      else victimNonBaseline.push(sameKind[s]);
    }
  }

  var victimUnits = [];
  for (i = 0; i < chains.length; i += 1) {
    if (keptChainKeys[chains[i].key]) continue;
    victimUnits.push({ type: "chain", chain: chains[i], members: chains[i].members.slice(), sortTime: chains[i].time, sortName: chains[i].members[0].name });
  }
  for (i = 0; i < victimNonBaseline.length; i += 1) {
    victimUnits.push({ type: "file", rec: victimNonBaseline[i], members: [victimNonBaseline[i]], sortTime: victimNonBaseline[i].time, sortName: victimNonBaseline[i].name });
  }
  victimUnits.sort(function (a, b) {
    if (a.sortTime !== b.sortTime) return a.sortTime - b.sortTime;
    return a.sortName < b.sortName ? -1 : a.sortName > b.sortName ? 1 : 0;
  });
  var victimFileSet = {};
  for (i = 0; i < victimUnits.length; i += 1) {
    for (var vm = 0; vm < victimUnits[i].members.length; vm += 1) victimFileSet[victimUnits[i].members[vm].file] = true;
  }

  // 3) 懒校验：健康门槛 + 基线门槛。
  var verifiedHealthByFile = {};
  async function evalHealth(rec) {
    if (!rec || rec.mismatch) return null;
    if (newBackupHealthy && newBackupResolved && resolve(rec.file) === newBackupResolved) {
      var synthetic = {
        ok: true, verified: true, healthy: true,
        reason: "", verificationErrors: [], incompleteSessions: [], healthIssues: [],
        kind: rec.kind, filenameKind: rec.kind, kindConsistent: true,
        subtype: rec.manifestSubtype || rec.filenameSubtype, filenameSubtype: rec.filenameSubtype, subtypeConsistent: true,
        backupAction: null, triggerSource: null, createdAt: rec.createdAt,
        chainId: rec.chainId || null, index: rec.index, chainFiles: [rec.name], chainFingerprint: null,
      };
      verifiedHealthByFile[rec.file] = synthetic;
      return synthetic;
    }
    var existing = verifiedHealthByFile[rec.file];
    if (existing) return existing;
    var health = await healthFor(rec.entry);
    verifiedHealthByFile[rec.file] = health;
    return health;
  }

  var healthyProven = false;
  var healthyOutsideVictims = false;
  var healthyBaselineOutsideVictims = false;
  if (newBackupHealthy) {
    healthyProven = true;
    healthyOutsideVictims = true;
    if (newBackupIsBaseline) healthyBaselineOutsideVictims = true;
  }
  // 3a) 非候选（保留/未管理）文件：最新优先逐个校验，找到第一份健康即满足“至少一份健康备份”。
  if (!healthyProven) {
    var nonVictims = records.filter(function (item) { return !item.mismatch && !victimFileSet[item.file]; });
    nonVictims.sort(cleanupRecNewestFirst);
    for (i = 0; i < nonVictims.length; i += 1) {
      var nh = await evalHealth(nonVictims[i]);
      if (healthIsHealthy(nh)) {
        healthyProven = true;
        healthyOutsideVictims = true;
        if (nonVictims[i].kind === "baseline") healthyBaselineOutsideVictims = true;
        break;
      }
    }
  }
  // 3b) 基线专用门槛：有基线候选链时，必须证明“候选之外仍有健康基线”（或本次新备份就是健康基线）。
  var hasBaselineVictims = victimUnits.some(function (unit) { return unit.type === "chain"; });
  if (hasBaselineVictims && !healthyBaselineOutsideVictims) {
    var keptBaselineRecs = [];
    for (i = 0; i < chains.length; i += 1) {
      if (!keptChainKeys[chains[i].key]) continue;
      for (var km = 0; km < chains[i].members.length; km += 1) keptBaselineRecs.push(chains[i].members[km]);
    }
    keptBaselineRecs.sort(cleanupRecNewestFirst);
    for (i = 0; i < keptBaselineRecs.length; i += 1) {
      var kh = await evalHealth(keptBaselineRecs[i]);
      if (healthIsHealthy(kh)) {
        healthyBaselineOutsideVictims = true;
        healthyProven = true;
        healthyOutsideVictims = true;
        break;
      }
    }
  }
  // 3c) 仍无健康证明：候选内也可能藏着唯一健康备份（旧行为：全部备份都计入健康数，只有 0 份健康才 paused）。
  //     仅在此失败路径上校验候选，最新优先，找到第一份健康即证明“至少一份健康备份”。
  if (!healthyProven) {
    var victimProbes = [];
    for (i = 0; i < victimUnits.length; i += 1) {
      var probeUnit = victimUnits[i];
      if (probeUnit.type === "chain") victimProbes.push({ rec: probeUnit.chain.head, time: probeUnit.chain.head.time, index: probeUnit.chain.head.index, kind: "baseline", name: probeUnit.chain.head.name });
      else victimProbes.push({ rec: probeUnit.rec, time: probeUnit.rec.time, index: probeUnit.rec.index, kind: probeUnit.rec.kind, name: probeUnit.rec.name });
    }
    victimProbes.sort(cleanupRecNewestFirst);
    for (i = 0; i < victimProbes.length; i += 1) {
      var vhProbe = await evalHealth(victimProbes[i].rec);
      if (healthIsHealthy(vhProbe)) {
        healthyProven = true;
        break;
      }
    }
  }
  if (!healthyProven) {
    return {
      paused: true,
      reason: "没有任何备份通过真实完整校验并确认健康：拒绝清理旧备份（fail closed）",
      scope: scope,
      removed: [],
      failed: [],
      residual: [],
      protected: protectedFiles,
      pausedReason: "no-verified-healthy-backup",
      verifiedFiles: trace.verifiedFiles,
      cacheHits: trace.cacheHits,
    };
  }

  // 4) 删除：候选按最旧优先；基线链按反向依赖顺序（新成员 → 基线）；任何未确认都如实记录。
  var removed = [];
  var failed = [];
  var residual = [];
  var removedChains = 0;
  var removedPoints = 0;
  var protectedChains = 0;
  async function deleteOneZip(rec, kindForReport) {
    if (!rec || !rec.entry || rec.entry.recognized !== true || !fmt.isRecognizedBackupFileName(rec.name)) {
      return { deleted: false, protectedReason: "未识别文件名，不参与自动删除" };
    }
    if (resolve(dirname(rec.file)) !== backupDirResolved) {
      return { deleted: false, protectedReason: "不在当前备份目录内，拒绝删除" };
    }
    var fileResult = await util.removeFileStrict(rec.file);
    var stillThere = await util.pathExists(rec.file);
    if (!fileResult.ok || fileResult.stillExists || stillThere) {
      failed.push({ file: rec.file, error: fileResult.error || "still-exists", type: "zip", kind: kindForReport, partial: false });
      return { deleted: false, error: fileResult.error || "still-exists" };
    }
    removed.push(rec.file);
    var sidecarPath = rec.file + ".sha256";
    var sidecarResult = await util.removeFileStrict(sidecarPath);
    var sidecarStill = await util.pathExists(sidecarPath);
    if (!sidecarResult.ok || sidecarResult.stillExists || sidecarStill) {
      var residualError = sidecarResult.error || "still-exists";
      residual.push({ file: sidecarPath, backupFile: rec.file, error: residualError, kind: kindForReport });
      failed.push({ file: sidecarPath, backupFile: rec.file, error: residualError, type: "sha256", kind: kindForReport, partial: true });
    }
    return { deleted: true };
  }

  for (var vu = 0; vu < victimUnits.length; vu += 1) {
    var unit = victimUnits[vu];
    if (unit.type === "file") {
      var vrec = unit.rec;
      var vh = await evalHealth(vrec);
      if (!healthIsIntact(vh)) {
        protectedFiles.push({ file: vrec.file, kind: vrec.kind, reason: "完整校验失败，不参与自动删除：" + String((vh && vh.reason) || "verify-failed").slice(0, 200) });
        continue;
      }
      if (vh.healthy === true && !healthyOutsideVictims) {
        protectedFiles.push({ file: vrec.file, kind: vrec.kind, reason: "最后一份已知可恢复的健康备份" });
        continue;
      }
      var delOne = await deleteOneZip(vrec, vrec.kind);
      if (delOne.deleted !== true && delOne.protectedReason) protectedFiles.push({ file: vrec.file, kind: vrec.kind, reason: delOne.protectedReason });
      continue;
    }
    // 基线候选链
    var chainUnit = unit.chain;
    var chainLabel = chainUnit.chainId ? { chainId: chainUnit.chainId } : {};
    if (!healthyBaselineOutsideVictims) {
      for (i = 0; i < chainUnit.members.length; i += 1) {
        protectedFiles.push(Object.assign({ file: chainUnit.members[i].file, kind: "baseline", reason: "没有已验证健康的非候选基线，保护基线候选链（避免删除最后健康基线）" }, chainLabel));
      }
      continue;
    }
    // 候选链删除前完整校验（head 校验覆盖全链，结果走缓存）
    var headRec = chainUnit.head;
    var chainHealth = await evalHealth(headRec);
    var chainProtectReason = null;
    if (!healthIsIntact(chainHealth)) {
      chainProtectReason = "完整校验失败或链不完整，保留不删除：" + String((chainHealth && chainHealth.reason) || "verify-failed").slice(0, 200);
    } else {
      var memberNames = chainUnit.members.map(function (m) { return m.name; }).sort();
      var reportedNames = (Array.isArray(chainHealth.chainFiles) ? chainHealth.chainFiles : []).slice().sort();
      if (JSON.stringify(memberNames) !== JSON.stringify(reportedNames)) {
        chainProtectReason = "链成员集合与完整校验结果不一致，保留不删除";
      }
    }
    if (chainProtectReason) {
      for (i = 0; i < chainUnit.members.length; i += 1) {
        protectedFiles.push(Object.assign({ file: chainUnit.members[i].file, kind: "baseline", reason: chainProtectReason }, chainLabel));
      }
      continue;
    }
    // 删父包前必须检查引用关系：即使本链校验通过，只要仍有链外增量（含 manifest 无法读取的 -inc 文件）
    // 引用本链任一成员，就不得删除本链，否则会破坏后续增量的重建能力。
    var chainMemberSet = {};
    for (i = 0; i < chainUnit.members.length; i += 1) chainMemberSet[chainUnit.members[i].file] = true;
    var externalDependents = [];
    for (i = 0; i < chainUnit.members.length; i += 1) {
      var dependentsOfMember = [];
      try {
        dependentsOfMember = await findChainDependents(runtime.paths, chainUnit.members[i].file);
      } catch (_) {
        dependentsOfMember = [];
      }
      for (var depIndex = 0; depIndex < dependentsOfMember.length; depIndex += 1) {
        var depFile = dependentsOfMember[depIndex];
        if (chainMemberSet[depFile] !== true && externalDependents.indexOf(depFile) === -1) externalDependents.push(depFile);
      }
    }
    if (externalDependents.length > 0) {
      var externalDependentNames = externalDependents.map(function (item) { return basename(String(item || "")); });
      for (i = 0; i < chainUnit.members.length; i += 1) {
        protectedFiles.push(Object.assign({
          file: chainUnit.members[i].file,
          kind: "baseline",
          reason: "仍被链外增量引用（删除会破坏后续增量），保留不删除：" + externalDependentNames.join("、"),
        }, chainLabel));
      }
      continue;
    }
    var isChainDirUnit = chainUnit.members.length > 0 && chainUnit.members.every(function (m) {
      return util.chainDirPathInfo(m.file) !== null;
    });
    if (isChainDirUnit) {
      var chainDirPath = dirname(chainUnit.members[0].file);
      var chainDirName = basename(chainDirPath);
      var hiddenDeleting = join(util.chainsDirOf(runtime.paths.backupDir), ".deleting-" + chainDirName + "-" + util.randomSuffix());
      var moved = false;
      try {
        await rename(chainDirPath, hiddenDeleting);
        moved = true;
      } catch (moveError) {
        failed.push({ file: chainDirPath, error: util.errText(moveError), type: "chain-dir", kind: "baseline", partial: false, chainId: chainUnit.chainId || null });
        for (i = 0; i < chainUnit.members.length; i += 1) {
          protectedFiles.push(Object.assign({ file: chainUnit.members[i].file, kind: "baseline", reason: "整链删除前改名失败，保留不删除" }, chainLabel));
        }
        protectedChains += 1;
        continue;
      }
      if (moved) {
        var treeResult = await util.removeTreeStrict(hiddenDeleting);
        var hiddenStill = await util.pathExists(hiddenDeleting);
        if (!treeResult.ok || treeResult.stillExists || hiddenStill) {
          var treeError = treeResult.error || "still-exists";
          failed.push({ file: hiddenDeleting, error: treeError, type: "chain-dir", kind: "baseline", partial: false, chainId: chainUnit.chainId || null });
          residual.push({ file: hiddenDeleting, backupFile: null, error: treeError, kind: "baseline", chainId: chainUnit.chainId || null });
          for (i = 0; i < chainUnit.members.length; i += 1) {
            protectedFiles.push(Object.assign({ file: chainUnit.members[i].file, kind: "baseline", reason: "整链目录删除未确认，残留：" + hiddenDeleting }, chainLabel));
          }
          protectedChains += 1;
          continue;
        }
        for (i = 0; i < chainUnit.members.length; i += 1) removed.push(chainUnit.members[i].file);
        removedChains += 1;
        removedPoints += chainUnit.members.length;
      }
      continue;
    }
    // 反向依赖顺序：新成员（index 大）先删，基线最后。
    var orderedMembers = chainUnit.members.slice().sort(function (a, b) {
      if (a.index !== b.index) return b.index - a.index;
      return a.name < b.name ? 1 : a.name > b.name ? -1 : 0;
    });
    for (var om = 0; om < orderedMembers.length; om += 1) {
      var memberRec = orderedMembers[om];
      if (newBackupHealthy && newBackupResolved && resolve(memberRec.file) === newBackupResolved) {
        protectedFiles.push(Object.assign({ file: memberRec.file, kind: "baseline", reason: "本次新发布的备份，不参与自动删除" }, chainLabel));
        for (var rem0 = om + 1; rem0 < orderedMembers.length; rem0 += 1) {
          protectedFiles.push(Object.assign({ file: orderedMembers[rem0].file, kind: "baseline", reason: "依赖链中的新成员未确认删除，父包仍被引用" }, chainLabel));
        }
        break;
      }
      var delMember = await deleteOneZip(memberRec, "baseline");
      if (delMember.deleted !== true) {
        if (delMember.protectedReason) {
          protectedFiles.push(Object.assign({ file: memberRec.file, kind: "baseline", reason: delMember.protectedReason }, chainLabel));
          for (var rem1 = om + 1; rem1 < orderedMembers.length; rem1 += 1) {
            protectedFiles.push(Object.assign({ file: orderedMembers[rem1].file, kind: "baseline", reason: "依赖链中的新成员未确认删除，父包仍被引用" }, chainLabel));
          }
        } else {
          // ZIP 删除失败已记入 failed；更老的/父成员必须停止删除并保护。
          for (var rem2 = om + 1; rem2 < orderedMembers.length; rem2 += 1) {
            protectedFiles.push(Object.assign({ file: orderedMembers[rem2].file, kind: "baseline", reason: "依赖链中的新成员未确认删除，父包仍被引用" }, chainLabel));
          }
        }
        break;
      }
    }
  }
  if (removed.length > 0 && runtime.logger) runtime.logger.info("自动清理删除旧备份：" + removed.length + " 个（scope=" + scope + "）");
  if (failed.length > 0 && runtime.logger) {
    runtime.logger.error("自动清理有 " + failed.length + " 项删除失败/未完全清理：" + JSON.stringify(failed.slice(0, 5)));
  }
  return {
    paused: false,
    reason: "",
    scope: scope,
    removed: removed,
    failed: failed,
    residual: residual,
    protected: protectedFiles,
    removedChains: removedChains,
    removedPoints: removedPoints,
    removedFiles: removed.length,
    protectedChains: protectedChains,
    verifiedFiles: trace.verifiedFiles,
    cacheHits: trace.cacheHits,
  };
}

// ── r19.17：链目录整链删除 / 后缀截断 / 旧平铺链显式迁移 / 索引重建 ──────

function chainOpError(code, message, status) {
  return util.errorWithCode(code, message, status || 400);
}

async function resolveOwnChainDir(runtime, chainId) {
  var backupDir = runtime && runtime.paths ? runtime.paths.backupDir : "";
  if (!backupDir) throw chainOpError("BACKUP_DIR_MISSING", "备份目录未配置", 500);
  if (!util.isValidChainId(chainId)) throw chainOpError("CHAIN_ID_INVALID", "chainId 非法", 400);
  var chainsDir = util.chainsDirOf(backupDir);
  var chainDir = util.chainDirOf(backupDir, chainId);
  var chainsInfo = null;
  try {
    chainsInfo = await lstat(chainsDir);
  } catch (_) {
    throw chainOpError("CHAIN_NOT_FOUND", "链目录不存在：" + chainId, 404);
  }
  if (chainsInfo.isSymbolicLink() || !chainsInfo.isDirectory()) throw chainOpError("CHAIN_PATH_UNSAFE", "chains 目录不是普通目录", 400);
  var chainInfo = null;
  try {
    chainInfo = await lstat(chainDir);
  } catch (_) {
    throw chainOpError("CHAIN_NOT_FOUND", "链目录不存在：" + chainId, 404);
  }
  if (chainInfo.isSymbolicLink() || !chainInfo.isDirectory()) throw chainOpError("CHAIN_PATH_UNSAFE", "链目录不是普通目录", 400);
  var realChains = await realpath(chainsDir);
  var realChain = await realpath(chainDir);
  if (!util.isInsidePath(realChains, realChain) || dirname(realChain) !== realChains) {
    throw chainOpError("CHAIN_PATH_UNSAFE", "链目录解析后越界", 400);
  }
  return { backupDir: backupDir, chainsDir: chainsDir, chainDir: chainDir, chainId: chainId };
}

async function listStrictChainFiles(chainDir) {
  var out = [];
  var items = await readdir(chainDir, { withFileTypes: true });
  items.sort(function (a, b) { return a.name < b.name ? -1 : a.name > b.name ? 1 : 0; });
  for (var i = 0; i < items.length; i += 1) {
    if (items[i].name.charAt(0) === ".") continue;
    if (!items[i].isFile()) continue;
    if (items[i].name === util.CHAIN_INDEX_FILE || items[i].name === util.CHAIN_INDEX_FILE + util.CHAIN_INDEX_SIDECAR_SUFFIX) continue;
    if (fmt.isRecognizedBackupFileName(items[i].name) || /\.zip\.sha256$/i.test(items[i].name)) out.push(items[i].name);
  }
  return out;
}

async function legacyFlatChainEntries(runtime, chainId) {
  var backupDir = runtime.paths.backupDir;
  var entries = await util.listBackupEntries(backupDir);
  var out = [];
  for (var i = 0; i < entries.length; i += 1) {
    var entry = entries[i];
    if (!entry || entry.layout !== "flat" || !entry.recognized || entry.kind !== "baseline") continue;
    var meta = await readManifestMetaOnly(entry.file);
    if (!meta.ok || !meta.incremental || meta.incremental.chainId !== chainId) continue;
    out.push({ entry: entry, index: Number.isSafeInteger(meta.incremental.index) ? meta.incremental.index : -1 });
  }
  out.sort(function (a, b) { return b.index - a.index; });
  return out;
}

/** 旧 v2 平铺链整链删除：从链头到基线按反向依赖顺序逐文件删除。 */
export async function deleteLegacyFlatChain(runtime, chainId, options) {
  var opts = options && typeof options === "object" ? options : {};
  if (!util.isValidChainId(chainId)) throw chainOpError("CHAIN_ID_INVALID", "chainId 非法", 400);
  var members = await legacyFlatChainEntries(runtime, chainId);
  if (members.length === 0) throw chainOpError("CHAIN_NOT_FOUND", "未找到旧平铺链：" + chainId, 404);
  var head = members[0];
  if (!opts.allowBroken) {
    var check = await verifyBackupChain(runtime.paths, head.entry.file, { verifyMembers: true });
    if (!check || check.ok !== true || check.layout !== "flat") {
      throw chainOpError("BACKUP_CHAIN_INVALID", "旧平铺链完整校验失败，拒绝整链删除：" + ((check && check.errors) || ["verify-failed"]).slice(0, 5).join("；"), 422);
    }
  }
  var deletedFiles = [];
  var residual = [];
  for (var i = 0; i < members.length; i += 1) {
    var filePath = members[i].entry.file;
    var dependents = await findChainDependents(runtime.paths, filePath);
    if (Array.isArray(dependents) && dependents.length > 0) {
      var busy = chainOpError("BACKUP_IN_USE_BY_CHAIN", "旧平铺链成员仍被引用，拒绝删除：" + basename(filePath), 409);
      busy.dependents = dependents;
      busy.file = filePath;
      if (opts.allowBroken !== true) throw busy;
      // 损坏链显式删除：仍按引用检查保守拒绝，避免破坏仍可能被引用的数据。
      throw busy;
    }
    var result = await deleteBackup(runtime, filePath);
    if (!result || result.ok !== true) {
      residual = Array.isArray(result && result.residual) ? result.residual : [];
      var failure = chainOpError(result && result.code ? result.code : "BACKUP_DELETE_FAILED", (result && result.error) || ("删除失败：" + basename(filePath)), result && result.statusCode ? result.statusCode : 500);
      failure.file = filePath;
      failure.fileDeleted = !!(result && result.fileDeleted === true);
      failure.sidecarDeleted = !!(result && result.sidecarDeleted === true);
      failure.residual = residual;
      failure.deletedFiles = deletedFiles;
      throw failure;
    }
    deletedFiles.push(filePath);
  }
  return { ok: true, chainId: chainId, deleted: true, layout: "flat", files: deletedFiles, residual: [] };
}

/** 旧 v2 平铺链后缀截断（从链头向下删除到 fromIndex）。 */
export async function truncateLegacyFlatChain(runtime, chainId, fromIndex, options) {
  if (fromIndex === 0) return await deleteLegacyFlatChain(runtime, chainId, options);
  var members = await legacyFlatChainEntries(runtime, chainId);
  if (members.length === 0) throw chainOpError("CHAIN_NOT_FOUND", "未找到旧平铺链：" + chainId, 404);
  var head = members[0];
  var check = await verifyBackupChain(runtime.paths, head.entry.file, { verifyMembers: true });
  if (!check || check.ok !== true || check.layout !== "flat") {
    throw chainOpError("BACKUP_CHAIN_INVALID", "旧平铺链完整校验失败，拒绝截断：" + ((check && check.errors) || ["verify-failed"]).slice(0, 5).join("；"), 422);
  }
  var removedFiles = [];
  var residual = [];
  for (var i = 0; i < members.length; i += 1) {
    if (members[i].index < fromIndex) continue;
    var filePath = members[i].entry.file;
    var dependents = await findChainDependents(runtime.paths, filePath);
    if (Array.isArray(dependents) && dependents.length > 0) {
      var busy = chainOpError("BACKUP_IN_USE_BY_CHAIN", "仍被后续增量引用，不能截断：" + basename(filePath), 409);
      busy.dependents = dependents;
      busy.file = filePath;
      throw busy;
    }
    var result = await deleteBackup(runtime, filePath);
    if (!result || result.ok !== true) {
      residual = Array.isArray(result && result.residual) ? result.residual : [];
      var failure = chainOpError(result && result.code ? result.code : "BACKUP_DELETE_FAILED", (result && result.error) || ("删除失败：" + basename(filePath)), result && result.statusCode ? result.statusCode : 500);
      failure.file = filePath;
      failure.residual = residual;
      failure.removedFiles = removedFiles;
      throw failure;
    }
    removedFiles.push(filePath);
  }
  return { ok: residual.length === 0, chainId: chainId, fromIndex: fromIndex, removedFiles: removedFiles, residual: residual, layout: "flat" };
}

/**
 * 整链删除：先原子 rename 到隐藏 .deleting-*，再严格删除并回读确认。
 * options.allowBroken=true 仅用于用户显式确认“删除已损坏整条链”，不要求链完整。
 */
export async function deleteChain(runtime, chainId, options) {
  var opts = options && typeof options === "object" ? options : {};
  var ctx = null;
  try {
    ctx = await resolveOwnChainDir(runtime, chainId);
  } catch (error) {
    if (error && error.code === "CHAIN_NOT_FOUND") return await deleteLegacyFlatChain(runtime, chainId, opts);
    throw error;
  }
  var files = await listStrictChainFiles(ctx.chainDir);
  var indexRead = await util.readChainIndex(ctx.chainDir);
  if (!opts.allowBroken) {
    if (!indexRead.ok) throw chainOpError("BACKUP_CHAIN_INVALID", "链索引无效，拒绝整链删除（请使用损坏链显式删除）：" + indexRead.error, 422);
    var head = indexRead.index.members[indexRead.index.members.length - 1];
    var check = await verifyBackupChain(runtime.paths, join(ctx.chainDir, head.name), { verifyMembers: true });
    if (!check || check.ok !== true) {
      throw chainOpError("BACKUP_CHAIN_INVALID", "整链校验失败，拒绝删除：" + ((check && check.errors) || ["verify-failed"]).slice(0, 5).join("；"), 422);
    }
  }
  var hidden = join(ctx.chainsDir, ".deleting-" + chainId + "-" + util.randomSuffix());
  try {
    await rename(ctx.chainDir, hidden);
  } catch (error) {
    throw chainOpError("BACKUP_DELETE_FAILED", "整链删除改名为隐藏目录失败：" + util.errText(error), 500);
  }
  var rmResult = await util.removeTreeStrict(hidden);
  var still = await util.pathExists(hidden);
  if (!rmResult.ok || rmResult.stillExists || still) {
    return {
      ok: false,
      statusCode: 500,
      code: "BACKUP_DELETE_PARTIAL",
      error: "整链已移入隐藏目录但删除未确认，残留：" + hidden,
      chainId: chainId,
      deleted: false,
      files: files,
      residual: [hidden],
    };
  }
  return { ok: true, chainId: chainId, deleted: true, files: files, residual: [], layout: util.CHAIN_INDEX_LAYOUT };
}

/**
 * 后缀截断：删除 #fromIndex 及之后的所有快照点。先把新索引原子提交（缩短已提交链），
 * 再删除不再被索引引用的后缀 ZIP/sidecar；中断时留下的只是“未提交成员”，不会破坏已提交前缀。
 */
export async function truncateChain(runtime, chainId, fromIndex, options) {
  if (!Number.isSafeInteger(fromIndex) || fromIndex < 0) throw chainOpError("TRUNCATE_INDEX_INVALID", "截断起点非法", 400);
  if (fromIndex === 0) return await deleteChain(runtime, chainId, options);
  var ctx = null;
  try {
    ctx = await resolveOwnChainDir(runtime, chainId);
  } catch (error) {
    if (error && error.code === "CHAIN_NOT_FOUND") return await truncateLegacyFlatChain(runtime, chainId, fromIndex, options);
    throw error;
  }
  var indexRead = await util.readChainIndex(ctx.chainDir);
  if (!indexRead.ok) throw chainOpError("BACKUP_CHAIN_INVALID", "链索引无效，拒绝截断：" + indexRead.error, 422);
  var index = indexRead.index;
  if (fromIndex >= index.members.length) throw chainOpError("TRUNCATE_INDEX_INVALID", "截断起点超出链头", 400);
  var head = index.members[index.members.length - 1];
  var check = await verifyBackupChain(runtime.paths, join(ctx.chainDir, head.name), { verifyMembers: true });
  if (!check || check.ok !== true) {
    throw chainOpError("BACKUP_CHAIN_INVALID", "整链校验失败，拒绝截断：" + ((check && check.errors) || ["verify-failed"]).slice(0, 5).join("；"), 422);
  }
  if (check.uncommittedMembers && check.uncommittedMembers.length > 0) {
    throw chainOpError("BACKUP_CHAIN_HAS_UNCOMMITTED", "链目录存在未提交成员，需先处理后再截断", 409);
  }
  var kept = index.members.slice(0, fromIndex);
  var nextIndex = util.buildChainIndex(chainId, kept, { createdAt: index.createdAt, updatedAt: util.nowIso() });
  await util.writeChainIndexAtomic(ctx.chainDir, nextIndex);
  var removedFiles = [];
  var residual = [];
  var removedPoints = 0;
  for (var mi = index.members.length - 1; mi >= fromIndex; mi -= 1) {
    var member = index.members[mi];
    var zipPath = join(ctx.chainDir, member.name);
    var zipResult = await util.removeFileStrict(zipPath);
    var zipStill = await util.pathExists(zipPath);
    if (!zipResult.ok || zipResult.stillExists || zipStill) {
      residual.push(zipPath);
      continue;
    }
    var sidecar = zipPath + ".sha256";
    var sidecarResult = await util.removeFileStrict(sidecar);
    var sidecarStill = await util.pathExists(sidecar);
    if (!sidecarResult.ok || sidecarResult.stillExists || sidecarStill) residual.push(sidecar);
    removedFiles.push(zipPath);
    removedPoints += 1;
  }
  return {
    ok: residual.length === 0,
    statusCode: residual.length === 0 ? 200 : 500,
    code: residual.length === 0 ? null : "BACKUP_DELETE_PARTIAL",
    error: residual.length === 0 ? "" : "截断已提交，但以下后缀文件删除未确认：" + residual.slice(0, 5).join("、"),
    chainId: chainId,
    fromIndex: fromIndex,
    removedFiles: removedFiles,
    removedPoints: removedPoints,
    residual: residual,
    headName: kept[kept.length - 1].name,
  };
}

/**
 * 显式重建链索引：索引缺失/损坏时，只有对实际成员完整校验通过才允许重建。
 * 不自动修复、不修改成员 ZIP/SHA；重建后重新校验链目录。
 */
export async function rebuildChainIndex(runtime, chainId) {
  var ctx = await resolveOwnChainDir(runtime, chainId);
  var items = await readdir(ctx.chainDir, { withFileTypes: true });
  var candidates = [];
  for (var i = 0; i < items.length; i += 1) {
    var item = items[i];
    if (item.name.charAt(0) === "." || !item.isFile()) continue;
    var parsed = fmt.parseBackupFileName(item.name);
    if (!parsed || parsed.kind !== "baseline") continue;
    var meta = await readManifestMetaOnly(join(ctx.chainDir, item.name));
    if (!meta.ok || !meta.incremental || meta.incremental.chainId !== chainId) continue;
    candidates.push({ name: item.name, index: Number.isSafeInteger(meta.incremental.index) ? meta.incremental.index : -1 });
  }
  if (candidates.length === 0) throw chainOpError("BACKUP_CHAIN_INVALID", "链目录没有可验证的链成员", 422);
  candidates.sort(function (a, b) { return b.index - a.index; });
  var headName = candidates[0].name;
  // 索引缺失/损坏时不能走 chain-dir 校验入口（它会先拒绝索引）；先绕过索引对实际成员做完整校验。
  var check = await verifyFlatBackupChain(runtime.paths, join(ctx.chainDir, headName), { verifyMembers: true });
  if (!check || check.ok !== true) {
    throw chainOpError("BACKUP_CHAIN_INVALID", "实际成员完整校验失败，拒绝重建索引：" + ((check && check.errors) || ["verify-failed"]).slice(0, 5).join("；"), 422);
  }
  var members = (check.chain || []).map(function (m, idx) {
    return {
      index: idx,
      name: m.name,
      subtype: fmt.backupSubtypeOf(m.manifest),
      size: m.size,
      sha256: m.sha256,
      manifestSha: m.manifestSha,
      createdAt: m.manifest && m.manifest.createdAt ? m.manifest.createdAt : null,
    };
  });
  if (members.length === 0) throw chainOpError("BACKUP_CHAIN_INVALID", "完整校验未得到有效链成员，拒绝重建索引", 422);
  var rebuilt = util.buildChainIndex(chainId, members, { createdAt: members[0].createdAt, updatedAt: util.nowIso() });
  await util.writeChainIndexAtomic(ctx.chainDir, rebuilt);
  var after = await verifyBackupChain(runtime.paths, join(ctx.chainDir, headName), { verifyMembers: true });
  if (!after || after.ok !== true) {
    throw chainOpError("BACKUP_CHAIN_INVALID", "索引重建后复验失败：" + ((after && after.errors) || ["verify-failed"]).slice(0, 5).join("；"), 422);
  }
  return { ok: true, chainId: chainId, headName: headName, memberCount: members.length, chainFingerprint: rebuilt.chainFingerprint };
}

function layoutTxDir(backupDir) {
  return join(backupDir, ".layout-tx");
}

function layoutTxPath(backupDir, chainId) {
  return join(layoutTxDir(backupDir), chainId + ".json");
}

async function moveFileStrict(source, destination) {
  var destInfo = null;
  try {
    destInfo = await lstat(destination);
    if (destInfo.isSymbolicLink() || !destInfo.isFile()) throw chainOpError("LAYOUT_MIGRATE_FAILED", "迁移目标不是普通文件：" + destination, 500);
    throw chainOpError("BACKUP_EXISTS", "迁移目标文件已存在，拒绝覆盖：" + destination, 409);
  } catch (error) {
    if (!(error && error.code === "ENOENT")) throw error;
  }
  await rename(source, destination);
}

async function rollbackMigration(runtime, journal, sourceDir) {
  var backupDir = runtime.paths.backupDir;
  var names = Array.isArray(journal.names) ? journal.names : [];
  var failed = [];
  for (var i = 0; i < names.length; i += 1) {
    var name = names[i];
    if (typeof name !== "string" || (!fmt.isRecognizedBackupFileName(name) && !/^dshm-backup-.+\.zip\.sha256$/.test(name))) continue;
    var src = join(sourceDir, name);
    var dest = join(backupDir, name);
    if (!(await util.pathExists(src))) continue;
    try {
      await moveFileStrict(src, dest);
    } catch (error) {
      failed.push({ file: name, error: util.errText(error) });
    }
  }
  // 清理迁移产生的索引文件与空目录；仍有成员残留时不删除目录。
  for (var idx = 0; idx < 2; idx += 1) {
    var idxName = idx === 0 ? util.CHAIN_INDEX_FILE : util.CHAIN_INDEX_FILE + util.CHAIN_INDEX_SIDECAR_SUFFIX;
    try { await util.removeFileStrict(join(sourceDir, idxName)); } catch (_) { /* ignore */ }
  }
  if (failed.length === 0) {
    try { await util.removeTreeStrict(sourceDir); } catch (_) { /* ignore */ }
    try { await util.removeFileStrict(layoutTxPath(backupDir, journal.chainId)); } catch (_) { /* ignore */ }
    return { ok: true, failed: [] };
  }
  return { ok: false, failed: failed };
}

/**
 * 迁移单条旧 v2 平铺链：只移动 ZIP 与 sidecar，不修改 ZIP/manifest/SHA。
 * 事务日志 .layout-tx/<chainId>.json 支持中断恢复；失败优先回退原位置。
 */
export async function migrateFlatChain(runtime, chainId) {
  if (!util.isValidChainId(chainId)) throw chainOpError("CHAIN_ID_INVALID", "chainId 非法", 400);
  var backupDir = runtime.paths.backupDir;
  var chainsDir = util.chainsDirOf(backupDir);
  var finalDir = util.chainDirOf(backupDir, chainId);
  if (await util.pathExists(finalDir)) throw chainOpError("BACKUP_EXISTS", "目标链目录已存在，拒绝迁移：" + chainId, 409);
  var journalPath = layoutTxPath(backupDir, chainId);
  if (await util.pathExists(journalPath)) throw chainOpError("LAYOUT_MIGRATE_BUSY", "该链存在未完成迁移事务，请先恢复", 409);
  // 找到旧平铺链的平铺成员并做完整校验。
  var entries = await util.listBackupEntries(backupDir);
  var flatMembers = [];
  for (var i = 0; i < entries.length; i += 1) {
    var entry = entries[i];
    if (!entry || entry.layout !== "flat" || !entry.recognized || entry.kind !== "baseline") continue;
    var meta = await readManifestMetaOnly(entry.file);
    if (meta.ok && meta.incremental && meta.incremental.chainId === chainId) {
      flatMembers.push({ entry: entry, meta: meta });
    }
  }
  if (flatMembers.length === 0) throw chainOpError("LEGACY_CHAIN_NOT_FOUND", "未找到旧平铺链：" + chainId, 404);
  // 检查是否已有同 chainId 的链目录成员（冲突）或链目录已存在。
  if (await util.pathExists(finalDir)) throw chainOpError("LAYOUT_CONFLICT", "同一 chainId 已存在于链目录，无法自动迁移", 409);
  flatMembers.sort(function (a, b) {
    var ai = a.meta.incremental && Number.isSafeInteger(a.meta.incremental.index) ? a.meta.incremental.index : -1;
    var bi = b.meta.incremental && Number.isSafeInteger(b.meta.incremental.index) ? b.meta.incremental.index : -1;
    return bi - ai;
  });
  var headEntry = flatMembers[0].entry;
  var check = await verifyBackupChain(runtime.paths, headEntry.file, { verifyMembers: true });
  if (!check || check.ok !== true) {
    throw chainOpError("BACKUP_CHAIN_INVALID", "旧平铺链完整校验失败，拒绝迁移：" + ((check && check.errors) || ["verify-failed"]).slice(0, 5).join("；"), 422);
  }
  if (check.layout === util.CHAIN_INDEX_LAYOUT) throw chainOpError("LAYOUT_CONFLICT", "同 chainId 冲突，无法迁移", 409);
  if (check.chainId !== chainId) throw chainOpError("LAYOUT_CONFLICT", "链校验 chainId 与请求不一致", 409);
  var members = check.chain || [];
  var names = [];
  for (var m = 0; m < members.length; m += 1) {
    names.push(members[m].name);
    names.push(members[m].name + ".sha256");
  }
  // 校验旧平铺成员确实都在根目录，且没有链外依赖。
  for (var f = 0; f < members.length; f += 1) {
    var memberPath = join(backupDir, members[f].name);
    var info = await lstat(memberPath);
    if (info.isSymbolicLink() || !info.isFile()) throw chainOpError("BACKUP_CHAIN_INVALID", "旧平铺成员不是普通文件：" + members[f].name, 422);
    if (!(await util.pathExists(memberPath + ".sha256"))) throw chainOpError("BACKUP_CHAIN_INVALID", "旧平铺成员缺少 sidecar：" + members[f].name, 422);
  }
  await util.ensureDir(util.chainsDirOf(backupDir));
  await util.ensureDir(layoutTxDir(backupDir));
  var tempDir = join(chainsDir, ".tmp-migrate-" + chainId + "-" + util.randomSuffix());
  await util.ensureDir(tempDir);
  var indexMembers = members.map(function (member, idx) {
    return {
      index: idx,
      name: member.name,
      subtype: fmt.backupSubtypeOf(member.manifest),
      size: member.size,
      sha256: member.sha256,
      manifestSha: member.manifestSha,
      createdAt: member.manifest && member.manifest.createdAt ? member.manifest.createdAt : null,
    };
  });
  var chainIndex = util.buildChainIndex(chainId, indexMembers, { createdAt: indexMembers[0].createdAt, updatedAt: util.nowIso() });
  await util.writeChainIndexAtomic(tempDir, chainIndex);
  var journal = {
    schemaVersion: 1,
    chainId: chainId,
    phase: "moving",
    names: names,
    tempDir: basename(tempDir),
    finalDir: chainId,
    createdAt: util.nowIso(),
  };
  await util.writeFileAtomic(journalPath, JSON.stringify(journal, null, 2) + "\n", { mode: 0o600 });
  try {
    for (var ni = 0; ni < names.length; ni += 1) {
      await moveFileStrict(join(backupDir, names[ni]), join(tempDir, names[ni]));
    }
    await rename(tempDir, finalDir);
    tempDir = finalDir;
    var headInDir = join(finalDir, members[members.length - 1].name);
    var finalCheck = await verifyBackupChain(runtime.paths, headInDir, { verifyMembers: true });
    if (!finalCheck || finalCheck.ok !== true) {
      var rollback2 = await rollbackMigration(runtime, journal, finalDir);
      throw chainOpError("LAYOUT_MIGRATE_FAILED", "迁移后复验失败，已尝试回退：" + ((finalCheck && finalCheck.errors) || ["verify-failed"]).slice(0, 5).join("；") + (rollback2.ok ? "" : "（回退未完成）"), 500);
    }
    await util.removeFileStrict(journalPath);
    return { ok: true, chainId: chainId, layout: util.CHAIN_INDEX_LAYOUT, movedFiles: names.length, names: names, memberCount: members.length, chainFingerprint: chainIndex.chainFingerprint };
  } catch (error) {
    if (error && error.code === "LAYOUT_MIGRATE_FAILED") throw error;
    var rollback = await rollbackMigration(runtime, journal, tempDir);
    if (!rollback.ok) {
      throw chainOpError("LAYOUT_MIGRATE_FAILED", "迁移失败且回退未完成（链已阻塞，保留事务日志）：" + util.errText(error) + "；回退失败：" + rollback.failed.map(function (x) { return x.file; }).join("、"), 500);
    }
    throw chainOpError("LAYOUT_MIGRATE_FAILED", "迁移失败，已回退到原位置：" + util.errText(error), 500);
  }
}

export async function migrateAllFlatChains(runtime) {
  var backupDir = runtime.paths.backupDir;
  var entries = await util.listBackupEntries(backupDir);
  var ids = [];
  for (var i = 0; i < entries.length; i += 1) {
    var entry = entries[i];
    if (!entry || entry.layout !== "flat" || !entry.recognized || entry.kind !== "baseline") continue;
    var meta = await readManifestMetaOnly(entry.file);
    if (meta.ok && meta.incremental && util.isValidChainId(meta.incremental.chainId) && ids.indexOf(meta.incremental.chainId) === -1) {
      ids.push(meta.incremental.chainId);
    }
  }
  var results = [];
  for (var id = 0; id < ids.length; id += 1) {
    try {
      var res = await migrateFlatChain(runtime, ids[id]);
      results.push({ chainId: ids[id], ok: true, result: res });
    } catch (error) {
      results.push({ chainId: ids[id], ok: false, code: error && error.code ? error.code : "LAYOUT_MIGRATE_FAILED", error: util.errText(error) });
    }
  }
  return { ok: results.every(function (r) { return r.ok; }), results: results };
}

function validateLayoutJournal(journal, backupDir) {
  if (!journal || typeof journal !== "object" || Array.isArray(journal)) return "事务日志不是对象";
  if (journal.schemaVersion !== 1) return "事务日志 schemaVersion 非法";
  if (!util.isValidChainId(journal.chainId)) return "事务日志 chainId 非法";
  if (!Array.isArray(journal.names) || journal.names.length === 0) return "事务日志成员为空";
  if (typeof journal.tempDir !== "string" || journal.tempDir.indexOf("/") !== -1 || journal.tempDir.indexOf("\\") !== -1 || journal.tempDir.charAt(0) !== ".") return "事务日志临时目录非法";
  if (journal.finalDir !== journal.chainId) return "事务日志最终目录非法";
  for (var i = 0; i < journal.names.length; i += 1) {
    var name = journal.names[i];
    if (typeof name !== "string" || (name.indexOf("/") !== -1 || name.indexOf("\\") !== -1)) return "事务日志成员名非法";
    if (!fmt.isRecognizedBackupFileName(name) && !/^dshm-backup-[a-z-]+-\d{8}-\d{6}-[a-z0-9]{8}\.zip\.sha256$/.test(name)) return "事务日志成员名非法";
  }
  return "";
}

async function recoverOneTransaction(runtime, journalPath) {
  var backupDir = runtime.paths.backupDir;
  var chainsDir = util.chainsDirOf(backupDir);
  var parsed = null;
  try {
    parsed = JSON.parse(await readFile(journalPath, "utf8"));
  } catch (error) {
    return { ok: false, journalPath: journalPath, error: "事务日志无法解析：" + util.errText(error) };
  }
  var invalid = validateLayoutJournal(parsed, backupDir);
  if (invalid) return { ok: false, journalPath: journalPath, error: invalid };
  var finalDir = join(chainsDir, parsed.finalDir);
  var tempDir = join(chainsDir, parsed.tempDir);
  if (await util.pathExists(finalDir)) {
    var headName = null;
    try {
      var indexRead = await util.readChainIndex(finalDir);
      if (indexRead.ok) headName = indexRead.index.members[indexRead.index.members.length - 1].name;
    } catch (_) { /* ignore */ }
    if (headName) {
      var check = await verifyBackupChain(runtime.paths, join(finalDir, headName), { verifyMembers: true });
      if (check && check.ok === true) {
        await util.removeFileStrict(journalPath);
        if (await util.pathExists(tempDir)) await util.removeTreeStrict(tempDir);
        return { ok: true, chainId: parsed.chainId, action: "completed", journalPath: journalPath };
      }
    }
    var rbFinal = await rollbackMigration(runtime, parsed, finalDir);
    if (rbFinal.ok) return { ok: true, chainId: parsed.chainId, action: "rolled-back", journalPath: journalPath };
    return { ok: false, chainId: parsed.chainId, journalPath: journalPath, error: "迁移中断且回退失败：" + rbFinal.failed.map(function (x) { return x.file; }).join("、") };
  }
  if (await util.pathExists(tempDir)) {
    var rb = await rollbackMigration(runtime, parsed, tempDir);
    if (rb.ok) return { ok: true, chainId: parsed.chainId, action: "rolled-back", journalPath: journalPath };
    return { ok: false, chainId: parsed.chainId, journalPath: journalPath, error: "迁移临时目录回退失败：" + rb.failed.map(function (x) { return x.file; }).join("、") };
  }
  // 目标/临时目录都不存在：若所有成员已在根目录，则清理日志；否则阻塞。
  for (var i = 0; i < parsed.names.length; i += 1) {
    if (!(await util.pathExists(join(backupDir, parsed.names[i])))) {
      return { ok: false, chainId: parsed.chainId, journalPath: journalPath, error: "迁移中断且成员缺失：" + parsed.names[i] };
    }
  }
  await util.removeFileStrict(journalPath);
  return { ok: true, chainId: parsed.chainId, action: "cleaned", journalPath: journalPath };
}

/** 恢复未完成迁移事务（操作/列表前调用）；返回每个事务结果。 */
export async function recoverLayoutTransactions(runtime) {
  var backupDir = runtime && runtime.paths ? runtime.paths.backupDir : "";
  if (!backupDir) return { ok: true, results: [] };
  var txDir = layoutTxDir(backupDir);
  var items = [];
  try {
    items = await readdir(txDir, { withFileTypes: true });
  } catch (_) {
    return { ok: true, results: [] };
  }
  var results = [];
  for (var i = 0; i < items.length; i += 1) {
    if (!items[i].isFile() || !/^[0-9a-f]{16,64}\.json$/.test(items[i].name)) continue;
    var result = await recoverOneTransaction(runtime, join(txDir, items[i].name));
    results.push(result);
  }
  return { ok: results.every(function (r) { return r.ok; }), results: results };
}

/** 读取尚未恢复/恢复失败的迁移事务所涉及的成员名集合（列表阶段用于隐藏半链）。 */
export async function pendingLayoutTransactionNames(runtime) {
  var backupDir = runtime && runtime.paths ? runtime.paths.backupDir : "";
  var names = {};
  if (!backupDir) return names;
  var txDir = layoutTxDir(backupDir);
  var items = [];
  try {
    items = await readdir(txDir, { withFileTypes: true });
  } catch (_) {
    return names;
  }
  for (var i = 0; i < items.length; i += 1) {
    if (!items[i].isFile()) continue;
    try {
      var parsed = JSON.parse(await readFile(join(txDir, items[i].name), "utf8"));
      if (parsed && Array.isArray(parsed.names)) {
        for (var n = 0; n < parsed.names.length; n += 1) if (typeof parsed.names[n] === "string") names[parsed.names[n]] = true;
      }
    } catch (_) { /* ignore malformed */ }
  }
  return names;
}

/** 兼容旧调用名：统一走当前清理策略；手动/恢复前备份是否参与由 scope 决定。 */
export async function rotateBackups(runtime, kind) {
  return cleanupBackups(runtime, { triggerKind: kind || null });
}

export { countStoredSessions, defaultExclusions };
