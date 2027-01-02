// dshm-backup 宿主工具模块（util）
//
// 只给宿主插件使用：路径解析、稳定快照读取、zstd 会话校验、SHA-256、
// 原子写、单实例锁、文件遍历、插件/版本清单采集。
// 约束：只用 node: 内置模块；不创建外部进程；不读/不打印任何凭据值。


import {
  createReadStream,
  createWriteStream,
  constants as fsConstants,
  existsSync,
  lstatSync,
  readFileSync,
  readdirSync,
  realpathSync,
} from "node:fs";
import {
  access,
  appendFile,
  chmod,
  lstat,
  mkdir,
  open,
  readFile,
  readdir,
  realpath,
  rename,
  rm,
  rmdir,
  stat,
  statfs,
  unlink,
  writeFile,
} from "node:fs/promises";
import { pipeline } from "node:stream/promises";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { basename, dirname, isAbsolute, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { TextDecoder } from "node:util";
import zlib from "node:zlib";
import * as fmt from "./format.js";

export const ZSTD_MAGIC = 0xfd2fb528;
const IDENTITY_FIELDS = ["dev", "ino", "size", "mtimeNs", "ctimeNs"];

// ── 错误与文本 ─────────────────────────────────────────────────────────────

export function errText(error) {
  if (error === null || error === undefined) return "unknown error";
  var message = typeof error.message === "string" ? error.message : String(error);
  if (error.code !== undefined) return error.code + ": " + message;
  return message;
}

export function errorWithCode(code, message, statusCode) {
  var error = new Error(message);
  error.code = code;
  error.statusCode = statusCode || 500;
  return error;
}

export function sleep(ms) {
  return new Promise(function (done) {
    setTimeout(done, ms);
  });
}

export function nowIso() {
  return new Date().toISOString();
}

export function randomSuffix() {
  return randomUUID().replace(/-/g, "").slice(0, 8);
}

// ── 路径解析 ───────────────────────────────────────────────────────────────

function readJsonSyncSafe(filePath) {
  try {
    return JSON.parse(readFileSync(filePath, "utf8"));
  } catch (_) {
    return null;
  }
}

function isCoreDir(candidate) {
  if (typeof candidate !== "string" || candidate.length === 0) return false;
  try {
    if (!existsSync(join(candidate, "dshm-core.json"))) return false;
    return existsSync(join(candidate, "node_modules", "@deepseek-ai", "dsh"));
  } catch (_) {
    return false;
  }
}

/**
 * 确定“当前正在运行的核心树”。
 *
 * 权威来源（按优先级）：
 *   1. 环境变量 DSHM_CORE_DIR：宿主 ArkTS 侧在启动 node 进程时注入，注释明确为
 *      “核心树根目录（内含 node_modules/ 与 profiles/）”（宿主 main.js 顶部环境变量说明）；
 *   2. 兼容环境变量 DSH_CORE_DIR / DSH_CORE_PATH；
 *   3. process.argv 中实际加载路径（包含 cores/<版本>/ 且存在 dshm-core.json）；
 *   4. host-ready.json runtime 内的显式 core 路径字段（若未来版本提供）。
 *
 * 以上都拿不到时返回 { dir: null, source: "unconfirmed" }：**绝不**再用“cores 下
 * 字典序最后一个目录/唯一候选”冒充当前运行版本（多版本共存时会选错）。
 */
function detectCoreDir(env, homeDir, hostReady) {
  var envNames = ["DSHM_CORE_DIR", "DSH_CORE_DIR", "DSH_CORE_PATH"];
  for (var i = 0; i < envNames.length; i += 1) {
    var envValue = env && env[envNames[i]];
    if (typeof envValue === "string" && envValue.length > 0) {
      var envCandidate = resolve(envValue);
      if (isCoreDir(envCandidate)) return { dir: envCandidate, source: "env:" + envNames[i] };
    }
  }

  try {
    var argv = Array.isArray(process.argv) ? process.argv : [];
    for (var a = 0; a < argv.length; a += 1) {
      var arg = typeof argv[a] === "string" ? argv[a] : "";
      var marker = arg.indexOf("/cores/");
      if (marker === -1) continue;
      var rest = arg.slice(marker + "/cores/".length);
      var versionName = rest.split("/")[0];
      if (!versionName) continue;
      var candidate = resolve(arg.slice(0, marker + "/cores/".length) + versionName);
      if (isCoreDir(candidate)) return { dir: candidate, source: "process.argv" };
    }
  } catch (_) {
    // ignore
  }

  try {
    var runtime = hostReady && hostReady.runtime;
    var runtimeKeys = ["coreDir", "corePath", "dshCoreDir", "dshmCoreDir"];
    if (runtime && typeof runtime === "object") {
      for (var r = 0; r < runtimeKeys.length; r += 1) {
        var runtimeValue = runtime[runtimeKeys[r]];
        if (typeof runtimeValue === "string" && runtimeValue.length > 0) {
          var runtimeCandidate = resolve(runtimeValue);
          if (isCoreDir(runtimeCandidate)) return { dir: runtimeCandidate, source: "host-ready:" + runtimeKeys[r] };
        }
      }
    }
  } catch (_) {
    // ignore
  }

  // 最后不再做“cores 下唯一候选/字典序最后一个”的猜测：无法取得权威路径时
  // 明确标记未确认，交给兼容性判断按 unknown 处理（多版本共存时不会选错）。
  return { dir: null, source: "unconfirmed" };
}

function deriveHomeFromModule() {
  // 插件位于 <DSH_HOME>/profiles/<name>/node_modules/dshm-backup/lib/index.js
  // 此处 util.js 位于同一 lib 目录，向上一共 5 层到 <DSH_HOME>。
  try {
    var here = fileURLToPath(import.meta.url);
    var dir = dirname(here); // lib
    return resolve(dir, "..", "..", "..", "..", ".."); // dshm-backup -> node_modules -> profile -> profiles -> home
  } catch (_) {
    return null;
  }
}

/** profile 目录必须带 package.json 的 dsh.profile 对象（与 rescue 的判定一致）。 */
function isProfileDir(candidate) {
  if (typeof candidate !== "string" || candidate.length === 0) return false;
  try {
    var manifest = JSON.parse(readFileSync(join(candidate, "package.json"), "utf8"));
    return !!(manifest && typeof manifest === "object" && manifest.dsh && typeof manifest.dsh === "object" && manifest.dsh.profile && typeof manifest.dsh.profile === "object");
  } catch (_) {
    return false;
  }
}

/** 从插件自身安装路径推导实际 profile：<home>/profiles/<name>/node_modules/<pkg>/lib。 */
function deriveProfileFromModule() {
  try {
    var dir = dirname(fileURLToPath(import.meta.url)); // lib
    var candidate = resolve(dir, "..", "..", "..");
    return isProfileDir(candidate) ? candidate : null;
  } catch (_) {
    return null;
  }
}

/**
 * 解析宿主运行时路径。所有路径都是 host（DSHM 宿主 node 进程）视角的普通绝对路径。
 * 不读取、不保存 host-ready.json 的 token/url 字段。
 */
export function resolveRuntimePaths(config) {
  var env = process.env;
  var home = env.DSH_HOME || env.DSHM_HOME || deriveHomeFromModule();
  if (!home) throw errorWithCode("DSH_HOME_MISSING", "无法定位 DSH_HOME（DSHM 数据目录）", 500);
  home = resolve(home);
  // 合并版刻意不读取 host-ready.json：该文件含 token/URL 等凭据字段。
  // profile 定位：优先从插件实际安装路径推导，其次 DSH_PROFILE_DIR / DSHM_PROFILE。
  // 不再默认猜测 "ondevice"；无法确认或相互冲突时 profileConfirmed=false，
  // 由 backup-service 保持写入关闭（fail closed），避免救援/备份/共存指向不同实例。
  var envProfileName = String(env.DSHM_PROFILE || env.DSH_PROFILE || "");
  var envProfileDirRaw = String(env.DSH_PROFILE_DIR || "");
  var profileDir = null;
  var profileSource = "";
  var profileConfirmed = false;
  var profileConflict = false;
  var derivedProfile = deriveProfileFromModule();
  if (derivedProfile && isInsidePath(home, derivedProfile)) {
    profileDir = derivedProfile;
    profileSource = "plugin-path";
    profileConfirmed = true;
  }
  if (envProfileDirRaw.length > 0) {
    try {
      var envProfileDir = resolve(envProfileDirRaw);
      if (isInsidePath(home, envProfileDir) && isProfileDir(envProfileDir)) {
        if (!profileDir) {
          profileDir = envProfileDir;
          profileSource = "DSH_PROFILE_DIR";
          profileConfirmed = true;
        } else if (profileDir !== envProfileDir) {
          profileConflict = true;
          profileConfirmed = false;
        }
      } else if (!profileDir) {
        profileSource = "DSH_PROFILE_DIR-unconfirmed";
      }
    } catch (_) {
      profileSource = "DSH_PROFILE_DIR-unconfirmed";
    }
  }
  if (!profileDir && envProfileName.length > 0) {
    var envProfileCandidate = join(home, "profiles", envProfileName);
    if (isInsidePath(home, envProfileCandidate) && isProfileDir(envProfileCandidate)) {
      profileDir = envProfileCandidate;
      profileSource = "DSHM_PROFILE";
      profileConfirmed = true;
    }
  }
  if (profileConflict) {
    profileDir = null;
    profileSource = "conflict:plugin-path-vs-DSH_PROFILE_DIR";
  }
  var profileName = profileDir ? basename(profileDir) : "";
  var detectedCore = detectCoreDir(env, home, null);
  var coreDir = detectedCore.dir;
  var coreDirSource = detectedCore.source;
  var sessionsDir = join(home, "sessions");
  var storagesDir = join(home, "storages");
  var workspaceRegistryPath = join(storagesDir, "workspace.json");
  var attachmentsDir = join(home, "attachments");
  var stateDir = join(home, "dshm-boot-rescue");

  // DSHM_PUBLIC_DOWNLOAD 是“公开宿主证据 + 本机工作区能力”的来源，不是普遍保证的变量：
  // 缺失/空/非绝对/非目录/无法确认时，可见工作区能力降级，绝不使用空前缀。
  var publicDownload = "";
  var publicDownloadEvidence = {
    variable: "DSHM_PUBLIC_DOWNLOAD",
    present: false,
    validated: false,
    reason: "变量缺失或为空；可见下载目录能力降级",
  };
  try {
    var rawPublic = typeof env.DSHM_PUBLIC_DOWNLOAD === "string" ? env.DSHM_PUBLIC_DOWNLOAD : "";
    if (rawPublic.length > 0) {
      publicDownloadEvidence.present = true;
      if (!isAbsolute(rawPublic)) {
        publicDownloadEvidence.reason = "不是绝对路径；可见下载目录能力降级";
      } else {
        var candidatePublic = resolve(rawPublic);
        var publicInfo = lstatSync(candidatePublic);
        if (!publicInfo.isDirectory()) {
          publicDownloadEvidence.reason = "不是目录；可见下载目录能力降级";
        } else {
          publicDownload = candidatePublic;
          publicDownloadEvidence.validated = true;
          publicDownloadEvidence.reason = "已确认为目录（宿主环境变量证据）";
        }
      }
    }
  } catch (error) {
    publicDownload = "";
    publicDownloadEvidence.validated = false;
    publicDownloadEvidence.reason = "无法确认该路径（fail closed 降级）：" + errText(error);
  }
  var workspaceRoot = publicDownload.length > 0 ? publicDownload : null;
  var allowedDownloadPrefix = "";
  if (workspaceRoot) {
    var parent = dirname(workspaceRoot);
    try {
      if (isAbsolute(parent) && parent !== workspaceRoot && lstatSync(parent).isDirectory()) {
        allowedDownloadPrefix = parent;
      }
    } catch (_) {
      allowedDownloadPrefix = "";
    }
    if (!allowedDownloadPrefix) {
      workspaceRoot = null;
      publicDownloadEvidence.validated = false;
      publicDownloadEvidence.reason = "工作区父目录无法确认；可见下载目录能力降级";
    }
  }
  var backupDir = null;
  var backupDirVisible = false;
  if (config && typeof config.backupDir === "string" && config.backupDir.length > 0) {
    var configuredDir = resolve(config.backupDir);
    var configuredAllowed = isInsidePath(home, configuredDir) ||
      (allowedDownloadPrefix.length > 0 && isInsidePath(allowedDownloadPrefix, configuredDir));
    if (configuredAllowed) {
      backupDir = configuredDir;
      backupDirVisible = allowedDownloadPrefix.length > 0 && isInsidePath(allowedDownloadPrefix, configuredDir);
    } else {
      config.__pathRejected = "config.backupDir 不在 DSH_HOME 或已验证的下载根内，已拒绝并回退到安全目录";
    }
  }
  if (!backupDir) {
    if (workspaceRoot) {
      backupDir = join(workspaceRoot, "dshm-boot-rescue-backups", "backups");
      backupDirVisible = true;
    } else {
      backupDir = join(home, "dshm-boot-rescue", "backups");
      backupDirVisible = false;
    }
  }
  var legacyBackupDirs = [];
  if (workspaceRoot) legacyBackupDirs.push(join(workspaceRoot, "dshm-backup", "backups"));
  var legacyHomeDir = join(home, "dshm-backup", "backups");
  if (legacyBackupDirs.indexOf(legacyHomeDir) === -1) legacyBackupDirs.push(legacyHomeDir);
  var restoreFallbackBase = workspaceRoot
    ? join(workspaceRoot, fmt.RESTORE_FALLBACK_DIRNAME)
    : join(home, "restored-workspaces");
  return {
    home: home,
    profileName: profileName,
    profileDir: profileDir,
    profileConfirmed: profileConfirmed,
    profileSource: profileSource,
    profileConflict: profileConflict,
    coreDir: coreDir,
    coreDirSource: coreDirSource,
    sessionsDir: sessionsDir,
    storagesDir: storagesDir,
    workspaceRegistryPath: workspaceRegistryPath,
    safeHome: env.DSHM_SAFE_MODE === "1",
    attachmentsDir: attachmentsDir,
    stateDir: stateDir,
    configPath: join(stateDir, "config.json"),
    statePath: join(stateDir, "state.json"),
    backupSettingsPath: join(stateDir, "backup-settings.json"),
    lockPath: join(stateDir, "dshm-boot-rescue.lock"),
    logPath: join(home, "dshm-boot-rescue.log"),
    stagingRoot: join(stateDir, "staging"),
    backupDir: backupDir,
    backupDirVisible: backupDirVisible,
    legacyBackupDirs: legacyBackupDirs,
    workspaceRoot: workspaceRoot,
    allowedDownloadPrefix: allowedDownloadPrefix,
    publicDownloadEvidence: publicDownloadEvidence,
    restoreFallbackBase: restoreFallbackBase,
    hostReady: null,
  };
}

export function isInsidePath(base, candidate) {
  try {
    var b = resolve(base);
    var c = resolve(candidate);
    if (b === c) return true;
    return c.indexOf(b + sep) === 0;
  } catch (_) {
    return false;
  }
}

/**
 * 允许的下载根（只来自已确认的 DSHM_PUBLIC_DOWNLOAD 父目录）。
 * 为空表示“可见下载目录能力不可用”，任何依赖它的 keep/写入授权必须拒绝。
 */
export function allowedDownloadRoot(paths) {
  if (!paths || typeof paths.allowedDownloadPrefix !== "string") return "";
  var value = paths.allowedDownloadPrefix;
  if (!isAbsolute(value) || value === "/") return "";
  return value;
}

/** 路径是否在“已确认的下载根”内（不含根本身）。空根一律 false，禁止 indexOf("")===0 类放行。 */
export function isAllowedDownloadTarget(paths, candidate) {
  var root = allowedDownloadRoot(paths);
  if (!root) return false;
  if (typeof candidate !== "string" || candidate.length === 0) return false;
  var target = resolve(candidate);
  var base = resolve(root);
  if (target === base) return false;
  return isInsidePath(base, target);
}

/** 路径是否在恢复专用兜底目录内（不含兜底根本身）。 */
export function isRestoreFallbackTarget(paths, candidate) {
  if (!paths || typeof paths.restoreFallbackBase !== "string" || paths.restoreFallbackBase.length === 0) return false;
  if (typeof candidate !== "string" || candidate.length === 0) return false;
  var base = resolve(paths.restoreFallbackBase);
  if (!isAbsolute(base)) return false;
  var target = resolve(candidate);
  if (target === base) return false;
  return isInsidePath(base, target);
}

/** 备份根列表：own + legacy，全部 resolve 后去重；不返回空条目。 */
export function listBackupRoots(paths) {
  var roots = [];
  function add(dir, storage) {
    if (typeof dir !== "string" || dir.length === 0) return;
    var abs = resolve(dir);
    if (!isAbsolute(abs)) return;
    for (var i = 0; i < roots.length; i += 1) {
      if (roots[i].root === abs) return;
    }
    roots.push({ root: abs, storage: storage });
  }
  add(paths && paths.backupDir, "own");
  var legacy = paths && Array.isArray(paths.legacyBackupDirs) ? paths.legacyBackupDirs : [];
  for (var i = 0; i < legacy.length; i += 1) add(legacy[i], "legacy");
  return roots;
}

// ── r19.17：备份链目录布局（chain-dir-v1） ───────────────────────────────
// 新自动基线链：<backupDir>/chains/<chainId>/；
// 链目录内：chain-index.json + chain-index.json.sha256 + 成员 ZIP 与各自 .sha256。
// 仅允许读取 chains/ 的直接子目录；链目录名必须匹配 chainId；禁止任意递归。

export const CHAINS_DIR_NAME = "chains";
export const CHAIN_INDEX_FILE = "chain-index.json";
export const CHAIN_INDEX_SIDECAR_SUFFIX = ".sha256";
export const CHAIN_INDEX_LAYOUT = "chain-dir-v1";
export const CHAIN_INDEX_SCHEMA_VERSION = 1;
export const CHAIN_ID_PATTERN = /^[0-9a-f]{16,64}$/;
export const CHAIN_INDEX_MAX_BYTES = 512 * 1024;

export function isValidChainId(value) {
  return typeof value === "string" && CHAIN_ID_PATTERN.test(value);
}

export function chainsDirOf(backupDir) {
  return typeof backupDir === "string" && backupDir.length > 0 ? join(backupDir, CHAINS_DIR_NAME) : "";
}

export function chainDirOf(backupDir, chainId) {
  if (!isValidChainId(chainId)) return "";
  return join(chainsDirOf(backupDir), chainId);
}

/** 仅根据路径识别链目录：.../chains/<有效链 ID>。不访问文件系统。 */
export function chainDirPathInfo(filePath) {
  if (typeof filePath !== "string" || filePath.length === 0) return null;
  var chainDir = dirname(filePath);
  var chainId = basename(chainDir);
  if (!isValidChainId(chainId)) return null;
  if (basename(dirname(chainDir)) !== CHAINS_DIR_NAME) return null;
  return { chainDir: chainDir, chainId: chainId };
}

/** 链指纹：对按链顺序排列的 {name,sha256,size,manifestSha} 做 SHA-256（与 r19.15 一致）。 */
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
  return sha256Buffer(Buffer.from(JSON.stringify(list), "utf8"));
}

export function buildChainIndex(chainId, members, options) {
  var opts = options && typeof options === "object" ? options : {};
  var normalized = [];
  var total = 0;
  for (var i = 0; i < (Array.isArray(members) ? members.length : 0); i += 1) {
    var m = members[i] || {};
    var item = {
      index: m.index,
      name: m.name,
      subtype: m.subtype,
      size: m.size,
      sha256: m.sha256,
      manifestSha: m.manifestSha,
      createdAt: m.createdAt || null,
    };
    total += Number.isSafeInteger(m.size) ? m.size : 0;
    normalized.push(item);
  }
  var headMember = normalized.length > 0 ? normalized[normalized.length - 1] : null;
  var now = nowIso();
  return {
    schemaVersion: CHAIN_INDEX_SCHEMA_VERSION,
    layout: CHAIN_INDEX_LAYOUT,
    chainId: chainId,
    kind: "baseline",
    formatVersion: fmt.BACKUP_FORMAT_VERSION,
    createdAt: opts.createdAt || (normalized[0] && normalized[0].createdAt) || now,
    updatedAt: opts.updatedAt || now,
    members: normalized,
    head: headMember ? { index: headMember.index, name: headMember.name, sha256: headMember.sha256 } : null,
    chainFingerprint: chainFingerprintOf(normalized),
    chainBytes: total,
  };
}

/**
 * 读取并校验链索引（JSON 结构 + sidecar SHA）。索引是提交记录，不是健康证明。
 * 返回 { ok, present, index, indexSha256, sidecarPresent, error }。
 */
export async function readChainIndex(chainDir) {
  var out = { ok: false, present: false, index: null, indexSha256: null, sidecarPresent: false, error: "" };
  if (typeof chainDir !== "string" || chainDir.length === 0 || !isValidChainId(basename(chainDir))) {
    out.error = "链目录名不是合法 chainId";
    return out;
  }
  var dirInfo = null;
  try {
    dirInfo = await lstat(chainDir);
  } catch (error) {
    out.error = "读取链目录失败：" + errText(error);
    return out;
  }
  if (dirInfo.isSymbolicLink() || !dirInfo.isDirectory()) {
    out.error = "链目录不是普通目录";
    return out;
  }
  var indexPath = join(chainDir, CHAIN_INDEX_FILE);
  var sidecarPath = indexPath + CHAIN_INDEX_SIDECAR_SUFFIX;
  var info = null;
  try {
    info = await lstat(indexPath);
  } catch (error) {
    out.present = false;
    out.error = error && error.code === "ENOENT" ? "链索引缺失" : ("读取链索引失败：" + errText(error));
    return out;
  }
  out.present = true;
  if (info.isSymbolicLink() || !info.isFile() || info.size <= 0) {
    out.error = "链索引不是普通非空文件";
    return out;
  }
  if (info.size > CHAIN_INDEX_MAX_BYTES) {
    out.error = "链索引超过大小上限";
    return out;
  }
  var bytes = null;
  try {
    bytes = await readFile(indexPath);
  } catch (error) {
    out.error = "读取链索引失败：" + errText(error);
    return out;
  }
  out.indexSha256 = sha256Buffer(bytes);
  var sidecarSha = null;
  try {
    var sidecarInfo = await lstat(sidecarPath);
    if (sidecarInfo.isSymbolicLink() || !sidecarInfo.isFile()) {
      out.error = "链索引 sidecar 不是普通文件";
      return out;
    }
    var sidecarText = await readFile(sidecarPath, "utf8");
    var sideMatch = /^([0-9a-f]{64})(?:[ \t]+\*?chain-index\.json)?[ \t]*\r?\n?/.exec(sidecarText);
    if (!sideMatch) {
      out.error = "链索引 sidecar 格式非法";
      return out;
    }
    sidecarSha = sideMatch[1];
    out.sidecarPresent = true;
  } catch (error) {
    out.error = error && error.code === "ENOENT" ? "链索引 sidecar 缺失" : ("读取链索引 sidecar 失败：" + errText(error));
    return out;
  }
  if (sidecarSha !== out.indexSha256) {
    out.error = "链索引 sidecar 与索引内容 SHA 不一致";
    return out;
  }
  var parsed = null;
  try {
    parsed = JSON.parse(bytes.toString("utf8"));
  } catch (_) {
    out.error = "链索引不是合法 JSON";
    return out;
  }
  var check = fmt.validateChainIndex(parsed, basename(chainDir));
  if (!check.ok) {
    out.error = "链索引校验失败：" + check.errors.slice(0, 6).join("；");
    out.errors = check.errors;
    return out;
  }
  out.index = parsed;
  out.ok = true;
  return out;
}

export async function writeChainIndexAtomic(chainDir, index) {
  var indexPath = join(chainDir, CHAIN_INDEX_FILE);
  var text = JSON.stringify(index, null, 2) + "\n";
  await writeFileAtomic(indexPath, text, { mode: 0o600 });
  var sha = sha256Buffer(Buffer.from(text, "utf8"));
  await writeFileAtomic(indexPath + CHAIN_INDEX_SIDECAR_SUFFIX, sha + "  " + CHAIN_INDEX_FILE + "\n", { mode: 0o600 });
  return { indexPath: indexPath, sidecarPath: indexPath + CHAIN_INDEX_SIDECAR_SUFFIX, sha256: sha };
}

/**
 * 统一 own/legacy 备份文件 resolver（inspect/verify/restore 共用）。
 * 安全约束：只接受普通 .zip 文件；路径必须经 resolve 后位于允许的备份根内；
 * 拒绝目录本身、.. 穿越、相似前缀 sibling、空/控制字符、非 ZIP；
 * 用 lstat（拒绝符号链接）与 realpath（拒绝逃逸）做二次复核。
 */
export async function resolveBackupFileInput(paths, fileInput) {
  if (typeof fileInput !== "string" || fileInput.length === 0) {
    throw errorWithCode("BACKUP_FILE_REQUIRED", "请选择备份文件", 400);
  }
  var name = fileInput;
  try {
    name = decodeURIComponent(fileInput);
  } catch (_) {
    throw errorWithCode("BACKUP_FILE_INVALID", "备份文件名编码非法", 400);
  }
  if (name.length === 0 || name.indexOf("\u0000") !== -1) {
    throw errorWithCode("BACKUP_FILE_INVALID", "备份文件名非法", 400);
  }
  if (!/\.zip$/i.test(name)) {
    throw errorWithCode("BACKUP_FILE_INVALID", "只支持 .zip 备份包", 400);
  }
  var roots = listBackupRoots(paths);
  if (roots.length === 0) {
    throw errorWithCode("BACKUP_ROOT_UNRESOLVED", "备份目录未确认，拒绝解析备份文件（fail closed）", 500);
  }
  var absoluteInput = isAbsolute(name);
  var candidates = [];
  if (absoluteInput || name.indexOf("/") !== -1 || name.indexOf("\\") !== -1) {
    candidates.push(resolve(name));
  } else {
    for (var r = 0; r < roots.length; r += 1) candidates.push(resolve(join(roots[r].root, name)));
  }
  for (var c = 0; c < candidates.length; c += 1) {
    var candidate = candidates[c];
    var rootEntry = null;
    for (var k = 0; k < roots.length; k += 1) {
      if (candidate === roots[k].root) continue;
      if (isInsidePath(roots[k].root, candidate)) {
        rootEntry = roots[k];
        break;
      }
    }
    if (rootEntry === null) continue;
    var info = null;
    try {
      info = await lstat(candidate);
    } catch (error) {
      if (error && error.code === "ENOENT") continue;
      throw errorWithCode("BACKUP_FILE_INVALID", "无法确认备份文件状态：" + errText(error), 400);
    }
    if (!info.isFile() || info.isSymbolicLink() || info.size <= 0) {
      throw errorWithCode("BACKUP_FILE_INVALID", "备份路径不是普通非空文件：" + candidate, 400);
    }
    var realFile = await realpath(candidate);
    var realRoot = await realpath(rootEntry.root);
    if (realFile === realRoot || !isInsidePath(realRoot, realFile)) {
      throw errorWithCode("BACKUP_FILE_INVALID", "备份文件解析后不在允许目录内：" + candidate, 400);
    }
    // r19.17：只接受平铺根目录文件，或 own 根目录下 chains/<chainId>/<文件> 的规范链成员；
    // 拒绝任意嵌套目录/非规范路径（链索引、sidecar 等非 .zip 已由后缀拒绝）。
    var realDir = dirname(realFile);
    var canonicalChainDir = rootEntry.storage === "own" &&
      isValidChainId(basename(realDir)) &&
      basename(dirname(realDir)) === CHAINS_DIR_NAME &&
      dirname(dirname(realDir)) === realRoot;
    if (realDir !== realRoot && !canonicalChainDir) {
      throw errorWithCode("BACKUP_FILE_INVALID", "备份文件必须位于备份根目录或规范的 chains/<chainId>/ 目录内：" + candidate, 400);
    }
    return { path: realFile, root: realRoot, storage: rootEntry.storage, size: info.size };
  }
  throw errorWithCode("BACKUP_FILE_INVALID", "备份文件不存在或不在允许的备份目录内", 400);
}

export async function ensureDir(dirPath) {
  await mkdir(dirPath, { recursive: true, mode: 0o700 });
  return dirPath;
}

export async function pathExists(filePath) {
  try {
    await access(filePath);
    return true;
  } catch (_) {
    return false;
  }
}

export async function isDirectory(filePath) {
  try {
    var info = await stat(filePath);
    return info.isDirectory();
  } catch (_) {
    return false;
  }
}

// ── SHA-256 ────────────────────────────────────────────────────────────────

export function sha256Buffer(buffer) {
  return createHash("sha256").update(buffer).digest("hex");
}

/**
 * 流式计算文件 SHA-256；可选 onProgress(doneBytes,totalBytes) 只报告真实读取字节。
 * 不改变返回值契约；无回调时行为与旧版一致；回调异常被吞掉，不影响哈希结果。
 */
export async function sha256File(filePath, onProgress) {
  var callback = typeof onProgress === "function" ? onProgress : null;
  var total = null;
  if (callback) {
    try {
      total = (await stat(filePath)).size;
      callback(0, total);
    } catch (_) {
      total = null;
    }
  }
  return new Promise(function (done, fail) {
    var hash = createHash("sha256");
    var stream = createReadStream(filePath);
    var read = 0;
    stream.on("error", fail);
    stream.on("data", function (chunk) {
      hash.update(chunk);
      read += chunk.length;
      if (callback) {
        try {
          callback(read, total);
        } catch (_) {
          // 进度回调异常不得破坏哈希结果
        }
      }
    });
    stream.on("end", function () {
      done(hash.digest("hex"));
    });
  });
}

// ── 原子写 / 稳定读 ───────────────────────────────────────────────────────

export async function fsyncFile(filePath) {
  // 只读打开即可 fsync；避免目标文件被系统收紧权限后 "r+" 打开失败。
  var handle = await open(filePath, "r");
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
}

export async function fsyncDir(dirPath) {
  try {
    var handle = await open(dirPath, "r");
    try {
      await handle.sync();
    } finally {
      await handle.close();
    }
  } catch (_) {
    // 目录 fsync 在部分文件系统上不支持；失败不视为备份失败
  }
}

export async function writeFileAtomic(filePath, data, options) {
  var settings = options || {};
  await ensureDir(dirname(filePath));
  var tmp = filePath + "." + randomUUID() + ".tmp";
  try {
    await writeFile(tmp, data, { mode: settings.mode === undefined ? 0o600 : settings.mode, flag: "wx" });
    await fsyncFile(tmp);
    await rename(tmp, filePath);
    try {
      await chmod(filePath, settings.mode === undefined ? 0o600 : settings.mode);
    } catch (_) {
      // 某些虚拟文件系统不支持权限位；已在上方写入时请求 0600。
    }
    await fsyncDir(dirname(filePath));
  } catch (error) {
    try {
      await rm(tmp, { force: true });
    } catch (_) {
      // ignore
    }
    throw error;
  }
}

export async function writeJsonAtomic(filePath, value) {
  await writeFileAtomic(filePath, JSON.stringify(value, null, 2) + "\n", { mode: 0o600 });
}

export async function readJsonFile(filePath) {
  var text = await readFile(filePath, "utf8");
  return JSON.parse(text);
}

export async function statIdentity(filePath) {
  var info = await stat(filePath, { bigint: true });
  var identity = {};
  for (var i = 0; i < IDENTITY_FIELDS.length; i += 1) identity[IDENTITY_FIELDS[i]] = String(info[IDENTITY_FIELDS[i]]);
  return identity;
}

export function identityEqual(a, b) {
  if (!a || !b) return false;
  for (var i = 0; i < IDENTITY_FIELDS.length; i += 1) {
    if (a[IDENTITY_FIELDS[i]] !== b[IDENTITY_FIELDS[i]]) return false;
  }
  return true;
}

/**
 * 按 core 的 readStableSnapshot 思路读取文件：
 *   stat → readFile → stat；identity 一致 → 稳定快照；
 *   不一致重试一次；仍不一致时返回“第一次 stat 的 size 前缀”，并标记 stable=false。
 */
export async function readStableFile(filePath, options) {
  var settings = options || {};
  var retries = typeof settings.retries === "number" ? settings.retries : 1;
  var last = null;
  for (var attempt = 0; attempt <= retries; attempt += 1) {
    var before = null;
    try {
      before = await statIdentity(filePath);
    } catch (error) {
      throw errorWithCode("SESSION_READ_FAILED", "读取会话文件失败：" + errText(error), 500);
    }
    var bytes = await readFile(filePath);
    var after = await statIdentity(filePath).catch(function () {
      return null;
    });
    last = { before: before, after: after, bytes: bytes };
    if (identityEqual(before, after)) {
      return {
        bytes: bytes,
        stable: true,
        before: before,
        after: after,
        truncatedFrom: null,
      };
    }
  }
  var prefix = last.bytes;
  var wanted = Number(last.before.size);
  if (isFinite(wanted) && wanted >= 0 && prefix.length >= wanted) {
    prefix = prefix.subarray(0, wanted);
  }
  return {
    bytes: prefix,
    stable: false,
    before: last.before,
    after: last.after,
    truncatedFrom: last.bytes.length,
  };
}

// ── zstd 帧扫描 / 会话文件校验 ─────────────────────────────────────────────

/** 移植自 core 的 scanZstdFrames：只看结构，不压缩数据块，返回完整帧范围与末尾残缺帧起点。 */
export function scanZstdFrames(buffer, maxFrames) {
  var limit = typeof maxFrames === "number" ? maxFrames : Number.POSITIVE_INFINITY;
  var frames = [];
  var offset = 0;
  while (offset < buffer.length) {
    var start = offset;
    if (buffer.length - offset < 4) return { frames: frames, tornStart: start };
    if (buffer.readUInt32LE(offset) !== ZSTD_MAGIC) {
      throw errorWithCode("SESSION_ZSTD_CORRUPT", "会话日志 zstd 帧魔数损坏（offset=" + offset + "）", 422);
    }
    offset += 4;
    if (offset === buffer.length) return { frames: frames, tornStart: start };
    var descriptor = buffer.readUInt8(offset);
    offset += 1;
    if ((descriptor & 24) !== 0) throw errorWithCode("SESSION_ZSTD_CORRUPT", "会话日志保留帧头位非零", 422);
    var contentSizeFlag = descriptor >>> 6;
    var singleSegment = (descriptor & 32) !== 0;
    var checksum = (descriptor & 4) !== 0;
    var dictionaryFlag = descriptor & 3;
    var dictionaryBytes = dictionaryFlag === 3 ? 4 : dictionaryFlag;
    var contentSizeBytes = contentSizeFlag === 0 ? (singleSegment ? 1 : 0) : 1 << contentSizeFlag;
    var remainingHeaderBytes = (singleSegment ? 0 : 1) + dictionaryBytes + contentSizeBytes;
    if (buffer.length - offset < remainingHeaderBytes) return { frames: frames, tornStart: start };
    offset += remainingHeaderBytes;
    for (;;) {
      if (buffer.length - offset < 3) return { frames: frames, tornStart: start };
      var blockHeader = buffer.readUIntLE(offset, 3);
      offset += 3;
      var lastBlock = (blockHeader & 1) !== 0;
      var blockType = (blockHeader >>> 1) & 3;
      var blockSize = blockHeader >>> 3;
      if (blockType === 3) throw errorWithCode("SESSION_ZSTD_CORRUPT", "会话日志保留块类型", 422);
      var payloadBytes = blockType === 1 ? 1 : blockSize;
      if (buffer.length - offset < payloadBytes) return { frames: frames, tornStart: start };
      offset += payloadBytes;
      if (lastBlock) break;
    }
    if (checksum) {
      if (buffer.length - offset < 4) return { frames: frames, tornStart: start };
      offset += 4;
    }
    frames.push({ start: start, end: offset });
    if (frames.length === limit) return { frames: frames };
  }
  return { frames: frames };
}

export function decompressZstdFrame(frameBuffer) {
  return zlib.zstdDecompressSync(frameBuffer);
}

/**
 * 备份检查专用：异步 zstd 解压，避免在事件循环上执行长时间同步解压。
 * Node 24 提供 zlib.zstdDecompress(callback)；旧运行时降级为 setImmediate 后同步解压
 * （保留兼容，但只有旧运行时才会同步阻塞）。错误原样 reject，调用方必须 await。
 */
export function decompressZstdFrameAsync(frameBuffer) {
  return new Promise(function (resolve, reject) {
    if (typeof zlib.zstdDecompress === "function") {
      try {
        zlib.zstdDecompress(frameBuffer, function (error, result) {
          if (error) reject(error);
          else resolve(Buffer.isBuffer(result) ? result : Buffer.from(result));
        });
      } catch (error) {
        reject(error);
      }
      return;
    }
    // 兼容旧 Node：至少先让出一次事件循环，再调用同步 API。
    setImmediate(function () {
      try {
        resolve(zlib.zstdDecompressSync(frameBuffer));
      } catch (error) {
        reject(error);
      }
    });
  });
}

/**
 * 按 UTF-8 行扫描 Buffer；只为当前行创建字符串，不保留完整文件字符串或行数组。
 * 每 512 行或约 8ms 让出一次事件循环（setImmediate），避免长循环独占。
 * callback 返回 true 表示停止扫描（例如遇到首个坏 JSON 事件）。
 */
async function scanUtf8LinesAsync(buffer, callback) {
  var start = 0;
  var lineCount = 0;
  var lastYield = Date.now();
  var stop = false;
  for (var i = 0; i < buffer.length; i += 1) {
    if (buffer[i] !== 0x0a) continue;
    var lineBuffer = buffer.subarray(start, i);
    start = i + 1;
    if (lineBuffer.length > 0) {
      stop = callback(lineBuffer.toString("utf8")) === true;
      if (stop) return;
      lineCount += 1;
      if (lineCount % 512 === 0 || Date.now() - lastYield > 8) {
        lastYield = Date.now();
        await new Promise(function (resolve) { setImmediate(resolve); });
      }
    }
  }
  if (start < buffer.length) {
    callback(buffer.subarray(start).toString("utf8"));
  }
}

/**
 * 备份检查专用的异步会话检查：只保留 header/headerLine、事件计数、帧状态和错误。
 * 不返回完整行数组，不把每一条事件字符串长期保存在内存中。
 * 与同步 inspectSessionBytes 的错误语义保持一致；恢复端 sessionEventLines 不使用此函数。
 */
export async function inspectSessionBytesAsync(bytes, compression) {
  var result = {
    header: null,
    headerLine: null,
    eventCount: 0,
    frameCount: 0,
    torn: false,
    complete: false,
    compression: compression,
    errors: [],
  };
  var lineNumber = 0;
  var stopped = false;
  function consume(line) {
    if (stopped || line.length === 0) return false;
    lineNumber += 1;
    if (result.headerLine === null) {
      result.headerLine = line;
      var parsed = fmt.parseSessionHeaderLine(line);
      result.header = parsed.header;
      if (!parsed.ok) result.errors = parsed.errors.slice();
      return false;
    }
    try {
      JSON.parse(line);
      result.eventCount += 1;
      return false;
    } catch (_) {
      result.errors.push("bad-event-json:" + (lineNumber - 1));
      stopped = true;
      return true;
    }
  }

  try {
    if (compression === "zstd") {
      var scan = scanZstdFrames(bytes);
      result.frameCount = scan.frames.length;
      result.torn = scan.tornStart !== undefined;
      for (var i = 0; i < scan.frames.length; i += 1) {
        var frame = scan.frames[i];
        var plain = null;
        try {
          plain = await decompressZstdFrameAsync(bytes.subarray(frame.start, frame.end));
        } catch (error) {
          // 与同步 splitSessionLines 一致：任一帧解码失败时返回空 header/行视图。
          result.header = null;
          result.headerLine = null;
          result.eventCount = 0;
          result.errors.push("zstd-decode-frame-" + i + ": " + errText(error));
          return result;
        }
        if (i < scan.frames.length - 1 && plain.length > 0 && plain[plain.length - 1] !== 0x0a) {
          result.header = null;
          result.headerLine = null;
          result.eventCount = 0;
          result.errors.push("zstd-frame-boundary-unsupported:" + i);
          return result;
        }
        await scanUtf8LinesAsync(plain, consume);
        if (stopped) break;
      }
    } else if (compression === "none") {
      result.frameCount = 1;
      await scanUtf8LinesAsync(bytes, consume);
    } else {
      result.errors.push("unknown-compression");
      return result;
    }
  } catch (error) {
    result.errors.push("zstd-structure: " + errText(error));
    return result;
  }

  if (result.headerLine === null) {
    result.errors.push("empty-session-log");
  }
  result.complete = result.errors.length === 0 && !result.torn;
  return result;
}

export function compressZstdFrame(plainBuffer) {
  return zlib.zstdCompressSync(plainBuffer, {
    params: (function () {
      var params = {};
      if (zlib.constants && zlib.constants.ZSTD_c_checksumFlag !== undefined) params[zlib.constants.ZSTD_c_checksumFlag] = 1;
      return params;
    })(),
  });
}

/**
 * 把一个会话工件拆成逻辑行（header + 事件）。支持 zstd 多帧与明文 jsonl。
 *
 * 格式前提（不满足即 fail closed，绝不猜测拼接）：
 *   · header 与每条事件都必须完整落在一个压缩帧内；
 *   · 除最后一帧外，每帧解压后的文本必须以 "\n" 结尾（否则说明有跨帧行，
 *     当前解析器无法证明安全，直接报 zstd-frame-boundary-unsupported）；
 *   · 末尾 torn（未完成帧）只影响 complete，不会把残缺帧当事件解析。
 * 只在结构/checksum/JSON 层校验；返回原始行供内部逐项比较，不对外输出正文。
 */
function splitSessionLines(bytes, compression) {
  var errors = [];
  var lines = [];
  var frameCount = 0;
  var torn = false;

  if (compression === "zstd") {
    var scan = null;
    try {
      scan = scanZstdFrames(bytes);
    } catch (error) {
      return { ok: false, lines: [], frameCount: 0, torn: false, errors: ["zstd-structure: " + errText(error)] };
    }
    frameCount = scan.frames.length;
    torn = scan.tornStart !== undefined;
    for (var i = 0; i < scan.frames.length; i += 1) {
      var frame = scan.frames[i];
      var plain = null;
      try {
        plain = decompressZstdFrame(bytes.subarray(frame.start, frame.end));
      } catch (error) {
        return { ok: false, lines: [], frameCount: frameCount, torn: torn, errors: ["zstd-decode-frame-" + i + ": " + errText(error)] };
      }
      var text = plain.toString("utf8");
      // 帧边界必须与行边界对齐。跨帧行无法在不重新编码整包的前提下证明无损，
      // 因此明确失败，而不是把半行当作两条非法事件悄悄丢弃。
      if (i < scan.frames.length - 1 && text.length > 0 && text.charAt(text.length - 1) !== "\n") {
        return { ok: false, lines: [], frameCount: frameCount, torn: torn, errors: ["zstd-frame-boundary-unsupported:" + i] };
      }
      var parts = text.split("\n");
      for (var p = 0; p < parts.length; p += 1) {
        if (parts[p].length > 0) lines.push(parts[p]);
      }
    }
  } else if (compression === "none") {
    var all = bytes.toString("utf8");
    var allParts = all.split("\n");
    for (var q = 0; q < allParts.length; q += 1) {
      if (allParts[q].length > 0) lines.push(allParts[q]);
    }
    frameCount = 1;
    torn = false;
  } else {
    return { ok: false, lines: [], frameCount: 0, torn: false, errors: ["unknown-compression"] };
  }

  return { ok: errors.length === 0, lines: lines, frameCount: frameCount, torn: torn, errors: errors };
}

/**
 * 解析/校验一个会话工件。支持 zstd 多帧与明文 jsonl。
 * 返回：
 *   { header, headerLine, eventCount, frameCount, torn, complete, compression, errors }
 * 只做结构/checksum/JSON 校验；不输出正文。
 */
export function inspectSessionBytes(bytes, compression) {
  var split = splitSessionLines(bytes, compression);
  if (!split.ok) {
    return { header: null, headerLine: null, eventCount: 0, frameCount: split.frameCount, torn: split.torn, complete: false, compression: compression, errors: split.errors };
  }
  var lines = split.lines;
  if (lines.length === 0) {
    return { header: null, headerLine: null, eventCount: 0, frameCount: split.frameCount, torn: split.torn, complete: false, compression: compression, errors: ["empty-session-log"] };
  }
  var headerLine = lines[0];
  var parsed = fmt.parseSessionHeaderLine(headerLine);
  var errors = parsed.ok ? [] : parsed.errors.slice();
  var events = 0;
  for (var e = 1; e < lines.length; e += 1) {
    try {
      JSON.parse(lines[e]);
      events += 1;
    } catch (error) {
      errors.push("bad-event-json:" + e);
      break;
    }
  }
  return {
    header: parsed.header,
    headerLine: headerLine,
    eventCount: events,
    frameCount: split.frameCount,
    torn: split.torn,
    complete: errors.length === 0 && !split.torn,
    compression: compression,
    errors: errors,
  };
}

/**
 * 供恢复后复验使用的逐事件视图：返回 header 与原始事件行（JSON 文本）。
 * 事件行只在宿主内部用于与 staging 逐项比较，不写入日志、不外发。
 */
export function sessionEventLines(bytes, compression) {
  var split = splitSessionLines(bytes, compression);
  if (!split.ok) {
    return { ok: false, header: null, headerLine: null, eventLines: [], eventCount: 0, frameCount: split.frameCount, torn: split.torn, errors: split.errors };
  }
  if (split.lines.length === 0) {
    return { ok: false, header: null, headerLine: null, eventLines: [], eventCount: 0, frameCount: split.frameCount, torn: split.torn, errors: ["empty-session-log"] };
  }
  var parsed = fmt.parseSessionHeaderLine(split.lines[0]);
  var errors = parsed.ok ? [] : parsed.errors.slice();
  var eventLines = split.lines.slice(1);
  for (var i = 0; i < eventLines.length; i += 1) {
    try {
      JSON.parse(eventLines[i]);
    } catch (error) {
      errors.push("bad-event-json:" + (i + 1));
      break;
    }
  }
  return {
    ok: errors.length === 0 && !split.torn,
    header: parsed.header,
    headerLine: split.lines[0],
    eventLines: eventLines,
    eventCount: eventLines.length,
    frameCount: split.frameCount,
    torn: split.torn,
    errors: errors,
  };
}

/**
 * 把会话日志第一帧的 header 行改写为新 cwd，其余内容与后续帧按原字节保留。
 *
 * P0 不变量：首帧里 header 换行之后的全部明文（可能含多条事件）必须原样保留；
 * 后续帧不得重编码；末尾 torn/无法证明的帧边界一律失败而不是猜测重写。
 */
export function rewriteSessionCwd(bytes, compression, newCwd) {
  if (compression === "none") {
    // 明文 jsonl：只替换第一行，保留其后的全部字节（包括换行与所有事件）
    var text = bytes.toString("utf8");
    var nl = text.indexOf("\n");
    var first = nl === -1 ? text : text.slice(0, nl);
    var suffix = nl === -1 ? "" : text.slice(nl);
    var parsed = fmt.parseSessionHeaderLine(first);
    if (!parsed.ok) throw errorWithCode("SESSION_HEADER_INVALID", "会话 header 校验失败：" + parsed.errors.join(","), 422);
    var rewritten = fmt.rewriteSessionHeaderCwd(parsed.header, newCwd);
    return Buffer.from(JSON.stringify(rewritten) + suffix, "utf8");
  }
  if (compression !== "zstd") throw errorWithCode("SESSION_COMPRESSION_UNSUPPORTED", "不支持的会话压缩类型：" + String(compression), 422);
  var scan = scanZstdFrames(bytes);
  if (scan.tornStart !== undefined) {
    throw errorWithCode("SESSION_ZSTD_TORN", "会话日志末尾存在未完成 zstd 帧，拒绝重写（fail closed）", 422);
  }
  if (scan.frames.length === 0) throw errorWithCode("SESSION_ZSTD_EMPTY", "会话日志没有完整 zstd 帧", 422);
  var firstFrame = bytes.subarray(scan.frames[0].start, scan.frames[0].end);
  var plain = decompressZstdFrame(firstFrame).toString("utf8");
  var firstNl = plain.indexOf("\n");
  if (firstNl === -1 && scan.frames.length > 1) {
    // 首帧没有换行但后面还有帧：header 行可能跨帧，无法安全证明边界。
    throw errorWithCode("SESSION_ZSTD_HEADER_INCOMPLETE", "会话首帧没有完整 header 行，拒绝猜测重写（fail closed）", 422);
  }
  var firstLine = firstNl === -1 ? plain : plain.slice(0, firstNl);
  var suffix = firstNl === -1 ? "" : plain.slice(firstNl);
  var parsedHeader = fmt.parseSessionHeaderLine(firstLine);
  if (!parsedHeader.ok) throw errorWithCode("SESSION_HEADER_INVALID", "会话 header 校验失败：" + parsedHeader.errors.join(","), 422);
  var newHeader = fmt.rewriteSessionHeaderCwd(parsedHeader.header, newCwd);
  // suffix 从原首帧的 "\n" 开始，包含该帧内 header 之后的全部原始明文。
  var newFirstPlain = Buffer.from(JSON.stringify(newHeader) + suffix, "utf8");
  var newFirstFrame = compressZstdFrame(newFirstPlain);
  var restBytes = bytes.subarray(scan.frames[0].end);
  return Buffer.concat([newFirstFrame, restBytes]);
}

// ── 单实例锁 ───────────────────────────────────────────────────────────────

/** 清理标记（claim）超过该时长且进程已不存在时，才允许移除，避免误删活跃清理者。 */
const LOCK_CLAIM_STALE_MS = 30 * 1000;
const LOCK_MAX_ATTEMPTS = 3;

function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === "EPERM";
  }
}

function newLockToken() {
  return randomBytes(16).toString("hex");
}

function lockRecordValid(record) {
  return (
    record !== null &&
    typeof record === "object" &&
    !Array.isArray(record) &&
    Number.isInteger(record.pid) &&
    record.pid > 0 &&
    typeof record.owner === "string" &&
    /^[0-9a-f]{32}$/.test(record.owner) &&
    typeof record.at === "string"
  );
}

/** 读取锁记录：exists/known 三态；损坏或读取失败均为 known=false，调用方必须拒绝抢占。 */
async function readLockRecord(lockPath) {
  var text = null;
  try {
    text = await readFile(lockPath, "utf8");
  } catch (error) {
    if (error && error.code === "ENOENT") return { exists: false, known: true, text: null, record: null, error: null };
    return { exists: true, known: false, text: null, record: null, error: "读取锁文件失败：" + errText(error) };
  }
  var record = null;
  try {
    record = JSON.parse(text);
  } catch (error) {
    return { exists: true, known: false, text: text, record: null, error: "锁文件不是合法 JSON" };
  }
  if (!lockRecordValid(record)) {
    return { exists: true, known: false, text: text, record: record, error: "锁记录结构非法（缺少 pid/owner/at）" };
  }
  return { exists: true, known: true, text: text, record: record, error: null };
}

async function readClaim(claimPath) {
  var text = null;
  var info = null;
  try {
    text = await readFile(claimPath, "utf8");
  } catch (error) {
    if (error && error.code === "ENOENT") return { exists: false, known: true, record: null, error: null, mtimeMs: 0 };
    return { exists: true, known: false, record: null, error: "读取清理标记失败：" + errText(error), mtimeMs: 0 };
  }
  try {
    info = await stat(claimPath);
  } catch (_) {
    info = null;
  }
  var record = null;
  try {
    record = JSON.parse(text);
  } catch (error) {
    return { exists: true, known: false, record: null, error: "清理标记不是合法 JSON", mtimeMs: info ? info.mtimeMs : 0 };
  }
  if (!record || typeof record !== "object" || !Number.isInteger(record.pid) || record.pid <= 0 || typeof record.token !== "string") {
    return { exists: true, known: false, record: record, error: "清理标记结构非法", mtimeMs: info ? info.mtimeMs : 0 };
  }
  return { exists: true, known: true, record: record, error: null, mtimeMs: info ? info.mtimeMs : 0 };
}

async function removeClaimIfOurs(claimPath, token) {
  try {
    var current = await readClaim(claimPath);
    if (!current.exists) return;
    if (!current.known || !current.record || current.record.token !== token) return;
    await unlink(claimPath);
  } catch (_) {
    // 清理标记残留只会让下一次获取暂时 busy；绝不为了“释放”而删除未知标记。
  }
}

/**
 * 在 claim 互斥下清理 stale 锁。
 * 关键防竞态：拿到 claim 后重新读取锁文件，文本/owner 必须与首次读取一致，
 * 且 owner 进程仍不存在，才允许 unlink；期间任何替换（新任务取得锁）都会让清理放弃。
 */
async function sweepStaleLock(lockPath, claimPath, firstRead) {
  var claimToken = newLockToken();
  var handle = null;
  try {
    handle = await open(claimPath, "wx", 0o600);
    await handle.writeFile(JSON.stringify({ pid: process.pid, token: claimToken, at: nowIso() }) + "\n", "utf8");
    await handle.close();
    handle = null;
  } catch (error) {
    if (handle) {
      try { await handle.close(); } catch (_) { /* ignore */ }
    }
    if (error && error.code === "EEXIST") return { ok: false, reason: "另一个清理者正在处理锁" };
    // 本次用 wx 创建了 claim 但写入/关闭失败：文件只可能由本进程创建，清掉残标记。
    try { await unlink(claimPath); } catch (_) { /* 残留会让下一次暂时 busy，不会误删他人锁 */ }
    return { ok: false, reason: "无法创建清理标记：" + errText(error) };
  }
  try {
    var again = await readLockRecord(lockPath);
    if (!again.exists) return { ok: true, reason: "锁已被其他任务处理" };
    if (!again.known) return { ok: false, reason: "清理前重新读取锁失败（状态未知）" };
    if (again.text !== firstRead.text || again.record.owner !== firstRead.record.owner) {
      return { ok: false, reason: "检查后锁文件已被替换，放弃清理" };
    }
    if (pidAlive(again.record.pid)) return { ok: false, reason: "检查后锁 owner 进程仍存活，放弃清理" };
    try {
      await unlink(lockPath);
    } catch (error) {
      if (error && error.code === "ENOENT") return { ok: true, reason: "锁已被其他任务处理" };
      return { ok: false, reason: "删除 stale 锁失败：" + errText(error) };
    }
    return { ok: true, reason: "" };
  } finally {
    await removeClaimIfOurs(claimPath, claimToken);
  }
}

/**
 * wx 创建锁文件；锁记录含随机 owner token。
 * 规则（fail closed）：
 *   · 已存在且记录损坏/不可读 → LOCK_BUSY，绝不抢占；
 *   · owner 进程存活 → LOCK_BUSY；
 *   · owner 进程不存在 → 在 claim 互斥下复核后清理，再重试；
 *   · release 只删除 owner 仍匹配的锁；失败返回可记录结果，不静默吞掉。
 * 返回 { path, owner, release(): Promise<{ok, released, reason, error}> }。
 */
export async function acquireLock(lockPath, label) {
  await ensureDir(dirname(lockPath));
  var claimPath = lockPath + ".sweep";
  for (var attempt = 0; attempt < LOCK_MAX_ATTEMPTS; attempt += 1) {
    // 清理标记存在时，所有新获取者都必须退让，避免 stale 清理删掉刚创建的新锁。
    var claim = await readClaim(claimPath);
    if (claim.exists) {
      if (!claim.known) throw errorWithCode("LOCK_BUSY", "清理标记损坏或不可读，拒绝抢占（锁文件：" + lockPath + "）", 409);
      if (pidAlive(claim.record.pid)) throw errorWithCode("LOCK_BUSY", "另一个进程正在清理过期锁，请稍后重试（锁文件：" + lockPath + "）", 409);
      if (Date.now() - claim.mtimeMs > LOCK_CLAIM_STALE_MS) {
        try {
          await unlink(claimPath);
        } catch (_) {
          // 下一轮重新判断；绝不因为删除失败而继续创建锁。
        }
        continue;
      }
      throw errorWithCode("LOCK_BUSY", "清理标记仍在有效期内，请稍后重试（锁文件：" + lockPath + "）", 409);
    }

    var handle = null;
    var owner = newLockToken();
    try {
      handle = await open(lockPath, "wx", 0o600);
      await handle.writeFile(JSON.stringify({ pid: process.pid, label: label || "", owner: owner, at: nowIso() }) + "\n", "utf8");
      await handle.close();
      handle = null;
      var released = false;
      return {
        path: lockPath,
        owner: owner,
        release: async function () {
          if (released) return { ok: true, released: false, reason: "already-released", error: null };
          var current = await readLockRecord(lockPath);
          if (!current.exists) {
            released = true;
            return { ok: true, released: false, reason: "already-gone", error: null };
          }
          if (!current.known) {
            return { ok: false, released: false, reason: "lock-unreadable", error: current.error || "锁文件不可读" };
          }
          if (current.record.owner !== owner) {
            return { ok: false, released: false, reason: "lock-owner-mismatch", error: "锁已属于其他任务，拒绝删除" };
          }
          try {
            await unlink(lockPath);
          } catch (error) {
            if (error && error.code === "ENOENT") {
              released = true;
              return { ok: true, released: false, reason: "already-gone", error: null };
            }
            return { ok: false, released: false, reason: "unlink-failed", error: "删除锁失败：" + errText(error) };
          }
          var after = await readLockRecord(lockPath);
          if (after.exists) {
            return { ok: false, released: false, reason: "still-exists", error: "锁删除后仍存在" };
          }
          released = true;
          return { ok: true, released: true, reason: "", error: null };
        },
      };
    } catch (error) {
      if (handle) {
        try { await handle.close(); } catch (_) { /* ignore */ }
      }
      if (error && error.code === "EEXIST") {
        var current = await readLockRecord(lockPath);
        if (!current.exists) continue; // 已被其他任务释放/清理，重试创建
        if (!current.known) {
          throw errorWithCode("LOCK_BUSY", "锁文件损坏或不可读，拒绝抢占（锁文件：" + lockPath + "）：" + (current.error || "unknown"), 409);
        }
        if (pidAlive(current.record.pid)) {
          throw errorWithCode("LOCK_BUSY", "已有备份/恢复任务在运行（锁文件：" + lockPath + "，pid=" + current.record.pid + "）", 409);
        }
        var swept = await sweepStaleLock(lockPath, claimPath, current);
        if (!swept.ok) throw errorWithCode("LOCK_BUSY", "无法安全清理过期锁（" + swept.reason + "）：" + lockPath, 409);
        continue;
      }
      // 创建/写入/关闭失败：该文件是本进程用 wx 创建的，最多是本进程写入的残锁。
      // 关闭句柄后尝试删除；删除失败则保留并在错误里说明，绝不假装成功。
      try {
        await unlink(lockPath);
      } catch (_) {
        // 保留残锁；下一次获取会因记录损坏而 busy，必须人工排查。
      }
      throw errorWithCode("LOCK_CREATE_FAILED", "创建任务锁失败：" + errText(error) + "（锁文件：" + lockPath + "）", 500);
    }
  }
  throw errorWithCode("LOCK_BUSY", "无法获取任务锁（多次重试后仍冲突）：" + lockPath, 409);
}

// ── r19.19：DSHM 宿主 profile writer-lock 协议协调（恢复任务所有权 / 陈旧锁诊断 / 旧备份锁内容识别）──
//
// 事实边界：
//   · 2026-12-20 手机真机确认：宿主 profile writer 锁的真实路径是
//     `<profile>/.dshm-writer-lock`（空目录；启用/停用/卸载在 mkdir 时若已存在报 EEXIST）；
//     r19.18 之前检查的 `<DSH_HOME>/writer-lock` / `<profile>/writer-lock` 是错误猜测，已保留为
//     旧版兼容候选。宿主实现（`__dshmProfileWriter`）在 app bundle 内不可读，测试以 mkdir/rmdir 模拟。
//   · 因此本模块只做“可证明”的处理：
//       1. 备份/恢复按候选路径 + 规范化/realpath 等价排除 `.dshm-writer-lock` 与旧 `writer-lock`；
//       2. 恢复任务绝不新建宿主锁；只接管本插件 marker（owner=dshm-boot-rescue:restore）且同进程的锁，
//          并在成功/失败/回滚/异常路径释放；
//       3. 宿主 `.dshm-writer-lock` 只有在“空目录 + mtime 早于当前 Host 进程启动（可证明不是当前
//          进程刚创建）+ 无活跃操作”时才做可逆隔离（rename 到 stateDir/quarantine，非破坏性）；
//          当前进程创建的锁、非空/未知/活跃锁一律保留并诊断，绝不抢占或无条件删除。

export const HOST_WRITER_LOCK_DIR_NAME = ".dshm-writer-lock";
export const WRITER_LOCK_DIR_NAME = "writer-lock";
export const WRITER_LOCK_DIR_NAMES = [HOST_WRITER_LOCK_DIR_NAME, WRITER_LOCK_DIR_NAME];
export const WRITER_LOCK_MARKER_FILE = ".dshm-boot-rescue-owner.json";
const WRITER_LOCK_OWNER_PLUGIN = "dshm-boot-rescue";
const WRITER_LOCK_OWNER_OPERATION = "restore";
const WRITER_LOCK_RECORD_MAX_BYTES = 4096;
const WRITER_LOCK_ENTRY_LIMIT = 50;
const HOST_WRITER_LOCK_STALE_MARGIN_MS = 2000;

function safeLockOwnerLabel(value) {
  if (typeof value !== "string") return "";
  var text = value.replace(/[\u0000-\u001f\u007f]/g, "").trim();
  if (text.length === 0 || text.length > 64) return "";
  return /^[A-Za-z0-9._:@/-]+$/.test(text) ? text : "";
}

/** 返回可能的 writer-lock 路径候选；主候选为宿主真实路径 <profile>/.dshm-writer-lock。 */
export function runtimeLockCandidates(paths) {
  var out = [];
  var seen = {};
  function add(base, role, name) {
    if (typeof base !== "string" || base.length === 0) return;
    var target = join(base, name);
    if (seen[target]) return;
    seen[target] = true;
    out.push({ path: target, role: role, base: base, name: name });
  }
  if (paths && typeof paths.profileDir === "string" && paths.profileDir.length > 0) {
    add(paths.profileDir, "profile-host-writer", HOST_WRITER_LOCK_DIR_NAME);
    add(paths.profileDir, "profile", WRITER_LOCK_DIR_NAME);
  }
  if (paths && typeof paths.home === "string" && paths.home.length > 0) {
    add(paths.home, "dsh-home", WRITER_LOCK_DIR_NAME);
  }
  if (paths && typeof paths.workspaceRoot === "string" && paths.workspaceRoot.length > 0) {
    add(paths.workspaceRoot, "workspace-root", WRITER_LOCK_DIR_NAME);
  }
  return out;
}

/** 当前 Host 进程的大致启动时刻（ms）；用于判断锁目录是否早于本进程创建。 */
export function hostProcessStartMs() {
  try {
    var uptime = typeof process.uptime === "function" ? process.uptime() : 0;
    if (Number.isFinite(uptime) && uptime >= 0) return Date.now() - Math.round(uptime * 1000);
  } catch (_) {
    // ignore
  }
  return Date.now();
}

function isWriterLockSegment(part) {
  return part === HOST_WRITER_LOCK_DIR_NAME || part === WRITER_LOCK_DIR_NAME;
}

/** 相对路径中是否出现宿主真实锁段 `.dshm-writer-lock`。 */
export function pathHasHostWriterLockSegment(rel) {
  if (typeof rel !== "string" || rel.length === 0) return false;
  var parts = rel.split("/");
  for (var i = 0; i < parts.length; i += 1) {
    if (parts[i] === HOST_WRITER_LOCK_DIR_NAME) return true;
  }
  return false;
}

/**
 * 把可能尚不存在的路径规范化：取最近已存在祖先的 realpath 后拼回剩余段。
 * 仅用于“等价路径/符号链接”比较，不创建任何东西。
 */
async function canonicalPathLoose(targetPath) {
  var resolved = resolve(targetPath);
  var tail = [];
  var cur = resolved;
  for (var i = 0; i < 64; i += 1) {
    try {
      var real = await realpath(cur);
      if (tail.length === 0) return real;
      return join.apply(null, [real].concat(tail.reverse()));
    } catch (_) {
      var parent = dirname(cur);
      if (parent === cur) return resolved;
      tail.push(basename(cur));
      cur = parent;
    }
  }
  return resolved;
}

/** 已存在路径的 realpath；不存在/不可读返回 null。 */
export async function realPathIfExists(targetPath) {
  try {
    return await realpath(targetPath);
  } catch (_) {
    return null;
  }
}

/** candidate 是否落在任一 writer-lock 候选路径内（含规范化与 realpath 等价）。 */
export async function isRuntimeLockPath(paths, candidate) {
  if (typeof candidate !== "string" || candidate.length === 0) return false;
  var candidates = runtimeLockCandidates(paths);
  for (var i = 0; i < candidates.length; i += 1) {
    if (isInsidePath(candidates[i].path, candidate)) return true;
  }
  var canonicalCandidate = await canonicalPathLoose(candidate);
  for (var j = 0; j < candidates.length; j += 1) {
    var canonicalRoot = await canonicalPathLoose(candidates[j].path);
    if (isInsidePath(canonicalRoot, canonicalCandidate)) return true;
  }
  return false;
}

/** 相对路径中是否出现 writer-lock 段（任意深度；含宿主真实 `.dshm-writer-lock` 与旧 `writer-lock`）。 */
export function pathHasWriterLockSegment(rel) {
  if (typeof rel !== "string" || rel.length === 0) return false;
  var parts = rel.split("/");
  for (var i = 0; i < parts.length; i += 1) {
    if (isWriterLockSegment(parts[i])) return true;
  }
  return false;
}

/** 相对路径中从起点到第一个 writer-lock 段的前缀（用于整目录排除同一锁子树）。 */
export function writerLockSegmentPrefix(rel) {
  if (typeof rel !== "string" || rel.length === 0) return null;
  var parts = rel.split("/");
  for (var i = 0; i < parts.length; i += 1) {
    if (isWriterLockSegment(parts[i])) return parts.slice(0, i + 1).join("/");
  }
  return null;
}

export function isWriterLockRecordName(fileName) {
  if (typeof fileName !== "string" || fileName.length === 0) return false;
  var name = fileName.split("/").pop() || "";
  if (name === WRITER_LOCK_MARKER_FILE) return true;
  if (/(?:^|[._-])(?:owner|pid|holder|lock|token)(?:[._-]|$)/i.test(name)) return true;
  if (/\.(?:lock|pid)$/i.test(name)) return true;
  return false;
}

/** 文件名/内容是否像锁所有权记录（仅用于判别旧备份里的 writer-lock 子树，避免误伤普通目录）。 */
export function looksLikeWriterLockRecord(fileName, data) {
  if (isWriterLockRecordName(fileName)) return true;
  var text = Buffer.isBuffer(data) ? data.toString("utf8") : typeof data === "string" ? data : "";
  text = text.trim();
  if (text.length === 0 || text.length > WRITER_LOCK_RECORD_MAX_BYTES) return false;
  if (/^\d{1,10}$/.test(text)) return true;
  if (text.charAt(0) === "{") {
    try {
      var parsed = JSON.parse(text);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        if (typeof parsed.pid === "number" || typeof parsed.pid === "string") return true;
        if (typeof parsed.owner === "string" || typeof parsed.holder === "string" || typeof parsed.token === "string" || typeof parsed.jobId === "string") return true;
      }
    } catch (_) {
      // 不是合法 JSON：继续按普通文本处理
    }
  }
  return false;
}

async function readSmallLockText(lockPath, name) {
  var filePath = join(lockPath, name);
  try {
    var info = await lstat(filePath);
    if (!info.isFile() || info.size > WRITER_LOCK_RECORD_MAX_BYTES) return null;
    return await readFile(filePath, "utf8");
  } catch (_) {
    return null;
  }
}

function parseForeignOwnerRecord(text) {
  if (typeof text !== "string") return null;
  var trimmed = text.trim();
  if (trimmed.length === 0 || trimmed.length > WRITER_LOCK_RECORD_MAX_BYTES) return null;
  if (/^\d{1,10}$/.test(trimmed)) {
    var plain = Number(trimmed);
    return Number.isInteger(plain) && plain > 0 ? { pid: plain, ownerLabel: "pid-record" } : null;
  }
  if (trimmed.charAt(0) !== "{") return null;
  try {
    var parsed = JSON.parse(trimmed);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    var pidValue = parsed.pid;
    if (typeof pidValue === "string" && /^\d{1,10}$/.test(pidValue.trim())) pidValue = Number(pidValue.trim());
    if (typeof pidValue !== "number" || !Number.isInteger(pidValue) || pidValue <= 0) return null;
    var label = safeLockOwnerLabel(parsed.owner) || safeLockOwnerLabel(parsed.holder) || safeLockOwnerLabel(parsed.operation);
    return { pid: pidValue, ownerLabel: label || "pid-record" };
  } catch (_) {
    return null;
  }
}

async function readRestoreLockMarker(lockPath) {
  var markerPath = join(lockPath, WRITER_LOCK_MARKER_FILE);
  var text = null;
  try {
    text = await readFile(markerPath, "utf8");
  } catch (error) {
    if (error && error.code === "ENOENT") return { exists: false, valid: false, record: null, error: "marker-missing" };
    return { exists: true, valid: false, record: null, error: errText(error) };
  }
  var record = null;
  try {
    record = JSON.parse(text);
  } catch (_) {
    return { exists: true, valid: false, record: null, error: "marker-not-json" };
  }
  if (
    !record ||
    typeof record !== "object" ||
    Array.isArray(record) ||
    record.owner !== WRITER_LOCK_OWNER_PLUGIN ||
    record.operation !== WRITER_LOCK_OWNER_OPERATION ||
    !Number.isInteger(record.pid) ||
    record.pid <= 0 ||
    typeof record.token !== "string" ||
    !/^[0-9a-f]{32}$/.test(record.token) ||
    typeof record.at !== "string"
  ) {
    return { exists: true, valid: false, record: null, error: "marker-invalid" };
  }
  return { exists: true, valid: true, record: record, error: null };
}

/**
 * 只读检查一个 writer-lock 候选路径。返回安全摘要（不包含 marker token/文件原文内容）：
 *   kind: absent|directory|file|symlink|unknown
 *   provablyStale: 仅当存在可解析的 PID 记录且该 PID 已明确不存在（ESRCH）时为 true
 *   ownedByRestore: 存在本恢复任务的合法 marker（owner/operation 匹配）
 */
export async function inspectWriterLock(paths, lockPath) {
  var base = {
    path: lockPath,
    exists: false,
    kind: "absent",
    empty: false,
    mtimeMs: null,
    hostWriterLock: basename(lockPath) === HOST_WRITER_LOCK_DIR_NAME,
    ownerLabel: null,
    pid: null,
    jobId: "",
    alive: false,
    provablyStale: false,
    ownedByRestore: false,
    entries: [],
    note: "",
  };
  var info = null;
  try {
    info = await lstat(lockPath);
  } catch (error) {
    if (error && error.code === "ENOENT") return base;
    return Object.assign({}, base, { exists: true, kind: "unknown", note: "无法读取锁路径：" + errText(error) });
  }
  if (info.isSymbolicLink()) {
    return Object.assign({}, base, { exists: true, kind: "symlink", mtimeMs: Number.isFinite(info.mtimeMs) ? info.mtimeMs : null, note: "锁路径是符号链接，按未知处理且不跟随/不处理" });
  }
  if (!info.isDirectory()) {
    return Object.assign({}, base, { exists: true, kind: "file", mtimeMs: Number.isFinite(info.mtimeMs) ? info.mtimeMs : null, note: "锁路径不是目录，按未知处理且不删除" });
  }
  var entries = [];
  try {
    entries = await readdir(lockPath, { withFileTypes: true });
  } catch (error) {
    return Object.assign({}, base, { exists: true, kind: "directory", note: "锁目录不可读：" + errText(error) });
  }
  var names = entries.map(function (entry) { return entry.name; }).sort();
  var result = Object.assign({}, base, {
    exists: true,
    kind: "directory",
    empty: names.length === 0,
    mtimeMs: Number.isFinite(info.mtimeMs) ? info.mtimeMs : null,
    entries: names.slice(0, WRITER_LOCK_ENTRY_LIMIT),
    note: names.length > WRITER_LOCK_ENTRY_LIMIT ? "锁目录条目过多（仅读取前 " + WRITER_LOCK_ENTRY_LIMIT + " 项）" : "",
  });
  if (names.indexOf(WRITER_LOCK_MARKER_FILE) !== -1) {
    var marker = await readRestoreLockMarker(lockPath);
    if (marker.valid) {
      result.ownedByRestore = true;
      result.ownerLabel = "dshm-boot-rescue:restore";
      result.pid = marker.record.pid;
      result.jobId = typeof marker.record.jobId === "string" ? marker.record.jobId.slice(0, 120) : "";
      result.alive = pidAlive(marker.record.pid);
    } else if (marker.exists) {
      result.note = "恢复任务锁标记不可用：" + (marker.error || "invalid");
    }
  }
  if (result.pid === null) {
    for (var i = 0; i < names.length; i += 1) {
      var name = names[i];
      if (name === WRITER_LOCK_MARKER_FILE || !isWriterLockRecordName(name)) continue;
      var text = await readSmallLockText(lockPath, name);
      if (text === null) continue;
      var parsed = parseForeignOwnerRecord(text);
      if (!parsed) continue;
      result.pid = parsed.pid;
      result.alive = pidAlive(parsed.pid);
      result.ownerLabel = parsed.ownerLabel;
      break;
    }
  }
  if (result.pid !== null) {
    result.provablyStale = result.alive !== true;
    if (!result.ownerLabel) result.ownerLabel = "pid-record";
  } else {
    result.provablyStale = false;
    if (!result.ownerLabel) result.ownerLabel = "unknown";
    if (!result.note) {
      result.note = names.length === 0
        ? "锁目录为空，无法证明所有权/活跃状态"
        : "未找到可解析的锁所有者 PID 记录，无法证明所有权/活跃状态";
    }
  }
  return result;
}

/**
 * 是否可证明为空且早于当前 Host 进程创建的宿主 profile writer 锁：
 *   · 仅宿主真实路径（<profile>/.dshm-writer-lock）；
 *   · 必须是空目录（非文件/符号链接/含任何条目）；
 *   · mtime 必须早于当前 Host 进程启动时刻（留 2s 余量）。
 * 这不等于“无条件删除”：仅作为可逆隔离（rename 到 quarantine）的窄条件。
 */
export function isStaleEmptyHostWriterLock(state, options) {
  if (!state || state.kind !== "directory" || state.empty !== true) return false;
  if (!Number.isFinite(state.mtimeMs)) return false;
  var opts = options && typeof options === "object" ? options : {};
  var start = Number.isFinite(opts.processStartMs) ? opts.processStartMs : hostProcessStartMs();
  return state.mtimeMs < start - HOST_WRITER_LOCK_STALE_MARGIN_MS;
}

/**
 * 启动时只读检查并**可逆隔离**早于当前 Host 进程创建的空宿主 `.dshm-writer-lock`。
 * - 空目录 + mtime 早于当前进程启动：证明不是当前进程刚创建，rename 到 stateDir/quarantine；
 * - 不存在：无动作；
 * - 当前进程创建/非空/文件/符号链接：保留原状并诊断，绝不删除或抢占。
 */
export async function cleanupStaleHostWriterLock(paths, options) {
  var opts = options && typeof options === "object" ? options : {};
  var logger = opts.logger && typeof opts.logger === "object" ? opts.logger : null;
  var candidates = runtimeLockCandidates(paths).filter(function (item) { return item.role === "profile-host-writer"; });
  var diagnostics = [];
  var quarantined = [];
  var warnings = [];
  var logLines = [];
  var checked = 0;
  var ok = true;
  for (var i = 0; i < candidates.length; i += 1) {
    var candidate = candidates[i];
    var state = await inspectWriterLock(paths, candidate.path);
    checked += 1;
    if (!state.exists) {
      diagnostics.push({ path: candidate.path, role: candidate.role, state: "absent", action: "none" });
      continue;
    }
    var diag = {
      path: candidate.path,
      role: candidate.role,
      state: "unknown",
      owner: state.ownerLabel,
      pid: state.pid,
      empty: state.empty === true,
      mtimeMs: Number.isFinite(state.mtimeMs) ? state.mtimeMs : null,
      action: "",
    };
    if (state.kind === "directory" && state.empty === true && isStaleEmptyHostWriterLock(state, opts)) {
      var moved = await quarantineRuntimeLock(paths, candidate.path, { prefix: "host-writer-lock-" });
      if (moved.ok) {
        diag.state = "stale-host-writer-lock";
        diag.action = "quarantined";
        diag.quarantinedTo = moved.to;
        quarantined.push({ from: moved.from, to: moved.to, owner: "host-profile-writer", pid: null, mtimeMs: state.mtimeMs });
        var line = "r19.19 宿主 profile writer 锁：发现早于当前 Host 进程（pid=" + process.pid + "）启动的空锁目录，已非破坏性隔离：" +
          candidate.path + " → " + moved.to + "（mtime=" + state.mtimeMs + "）";
        logLines.push(line);
        if (logger && typeof logger.info === "function") logger.info(line);
      } else {
        ok = false;
        diag.state = "stale-host-writer-lock";
        diag.action = "quarantine-failed";
        diag.error = moved.error;
        var failLine = "r19.19 宿主 profile writer 锁：隔离空锁目录失败（保留原状，不强行删除）：" + candidate.path + "：" + moved.error;
        warnings.push(failLine);
        logLines.push(failLine);
        if (logger && typeof logger.warn === "function") logger.warn(failLine);
      }
      diagnostics.push(diag);
      continue;
    }
    // 当前进程创建的空锁/非空/未知结构：一律保留原状，不抢占、不删除。
    diag.state = state.kind === "directory" && state.empty === true ? "host-writer-lock-not-proven-stale" : "host-writer-lock-kept";
    diag.action = "kept-untouched";
    var keepLine = "r19.19 宿主 profile writer 锁：发现 .dshm-writer-lock（" +
      (state.kind === "directory" ? (state.empty ? "空目录，mtime 不早于当前 Host 进程启动" : "非空目录") : state.kind === "file" ? "普通文件" : state.kind === "symlink" ? "符号链接" : "结构未知") +
      "），无法证明为可安全隔离的陈旧锁，已保留原状：" + candidate.path;
    warnings.push(keepLine);
    logLines.push(keepLine);
    if (logger && typeof logger.warn === "function") logger.warn(keepLine);
    diagnostics.push(diag);
  }
  return {
    ok: ok,
    checked: checked,
    primaryPath: candidates.length > 0 ? candidates[0].path : null,
    diagnostics: diagnostics,
    quarantined: quarantined,
    warnings: warnings,
    logLines: logLines,
  };
}

/** 非破坏性隔离陈旧锁：rename 到 stateDir/quarantine（同文件系统时）；失败则保留原状并报告。 */
export async function quarantineRuntimeLock(paths, lockPath, options) {
  var stateDir = paths && typeof paths.stateDir === "string" ? paths.stateDir : "";
  if (stateDir.length === 0) return { ok: false, from: lockPath, to: null, error: "缺少 stateDir，无法隔离陈旧锁" };
  var opts = options && typeof options === "object" ? options : {};
  var prefix = typeof opts.prefix === "string" && opts.prefix.length > 0 ? opts.prefix : "writer-lock-";
  var quarantineRoot = join(stateDir, "quarantine");
  var stamp = nowIso().replace(/[-:.TZ]/g, "");
  var destination = join(quarantineRoot, prefix + stamp + "-" + randomSuffix());
  try {
    await ensureDir(quarantineRoot);
    await rename(lockPath, destination);
  } catch (error) {
    return { ok: false, from: lockPath, to: destination, error: errText(error) };
  }
  if (await pathExists(lockPath)) {
    return { ok: false, from: lockPath, to: destination, error: "隔离后原锁路径仍存在" };
  }
  return { ok: true, from: lockPath, to: destination, error: null };
}

/**
 * 取得一个“已存在且所有权属于本插件恢复任务”的锁的释放句柄（不新建目录、不删除他人锁）。
 * 仅在同进程且 marker 可验证时调用；release 时再次核对 marker token/pid，只删除本插件的
 * marker 与空的锁目录；发现其他文件则保留现场并返回失败。
 */
async function adoptRestoreOwnedLock(paths, lockPath) {
  var marker = await readRestoreLockMarker(lockPath);
  if (!marker.valid || marker.record.owner !== WRITER_LOCK_OWNER_PLUGIN || marker.record.operation !== WRITER_LOCK_OWNER_OPERATION) {
    return null;
  }
  var adoptedToken = marker.record.token;
  var adoptedPid = marker.record.pid;
  var adoptedJobId = typeof marker.record.jobId === "string" ? marker.record.jobId : "";
  var handle = {
    adopted: true,
    acquired: true,
    path: lockPath,
    pid: adoptedPid,
    jobId: adoptedJobId,
    released: false,
    release: async function () {
      if (handle.released) {
        return { ok: true, released: false, reason: "already-released", error: null, path: lockPath };
      }
      var current = await readRestoreLockMarker(lockPath);
      if (!current.exists) {
        handle.released = true;
        return { ok: true, released: false, reason: "already-gone", error: null, path: lockPath };
      }
      if (!current.valid || current.record.owner !== WRITER_LOCK_OWNER_PLUGIN || current.record.operation !== WRITER_LOCK_OWNER_OPERATION) {
        return { ok: false, released: false, reason: "marker-invalid-or-foreign", error: "恢复任务锁标记缺失/损坏或已属于其他组件，拒绝删除：" + lockPath, path: lockPath };
      }
      if (current.record.token !== adoptedToken || current.record.pid !== adoptedPid) {
        return { ok: false, released: false, reason: "lock-owner-mismatch", error: "锁已属于其他恢复任务/进程，拒绝删除：" + lockPath, path: lockPath };
      }
      var names = [];
      try {
        names = await readdir(lockPath);
      } catch (error) {
        if (error && error.code === "ENOENT") {
          handle.released = true;
          return { ok: true, released: false, reason: "already-gone", error: null, path: lockPath };
        }
        return { ok: false, released: false, reason: "lock-dir-unreadable", error: "读取恢复任务锁目录失败：" + errText(error), path: lockPath };
      }
      var foreign = names.filter(function (name) { return name !== WRITER_LOCK_MARKER_FILE; });
      if (foreign.length > 0) {
        return {
          ok: false,
          released: false,
          reason: "lock-dir-has-foreign-entries",
          error: "锁目录中出现其他组件文件，拒绝删除整个锁目录（保留现场）：" + foreign.slice(0, 5).join(","),
          path: lockPath,
        };
      }
      try {
        await unlink(join(lockPath, WRITER_LOCK_MARKER_FILE));
      } catch (error) {
        if (!(error && error.code === "ENOENT")) {
          return { ok: false, released: false, reason: "marker-unlink-failed", error: "删除恢复任务锁标记失败：" + errText(error), path: lockPath };
        }
      }
      try {
        await rmdir(lockPath);
      } catch (error) {
        if (!(error && error.code === "ENOENT")) {
          return { ok: false, released: false, reason: "rmdir-failed", error: "删除恢复任务锁目录失败：" + errText(error), path: lockPath };
        }
      }
      if (await pathExists(lockPath)) {
        return { ok: false, released: false, reason: "still-exists", error: "释放后锁路径仍存在：" + lockPath, path: lockPath };
      }
      handle.released = true;
      return { ok: true, released: true, reason: "", error: null, path: lockPath };
    },
  };
  return handle;
}

/**
 * 恢复写入前统一巡检 writer-lock（**默认不创建、不抢占**）：
 *   · 所有候选路径：只读识别状态；
 *   · 本插件恢复任务遗留且 PID 已退出（可证明所有权 + 非活跃）→ 非破坏性隔离到 quarantine；
 *   · 同进程仍有效的本任务恢复 marker（例如上一次恢复异常中断未释放）→ 接管并在收尾释放；
 *   · 其他组件/未知所有权/活跃锁 → 保留原状，只产出明确诊断，绝不删除或抢占；
 *   · 不新建 writer-lock，避免为“防 EEXIST”制造新的锁竞争。
 */
export async function prepareRestoreWriterLock(paths) {
  var candidates = runtimeLockCandidates(paths);
  var diagnostics = [];
  var quarantined = [];
  var warnings = [];
  var logLines = [];
  var handles = [];
  var primary = candidates.length > 0 ? candidates[0] : null;
  for (var i = 0; i < candidates.length; i += 1) {
    var candidate = candidates[i];
    var state = await inspectWriterLock(paths, candidate.path);
    if (!state.exists) {
      diagnostics.push({ path: candidate.path, role: candidate.role, state: "absent", action: "none" });
      continue;
    }
    var diag = {
      path: candidate.path,
      role: candidate.role,
      state: "unknown",
      owner: state.ownerLabel,
      pid: state.pid,
      jobId: state.jobId || "",
      alive: state.alive,
      empty: state.empty === true,
      mtimeMs: Number.isFinite(state.mtimeMs) ? state.mtimeMs : null,
      entries: state.entries.slice(0, 8),
      action: "",
    };
    if (state.ownedByRestore && state.kind === "directory" && state.pid === process.pid && state.alive) {
      var adopted = await adoptRestoreOwnedLock(paths, candidate.path);
      if (adopted) {
        handles.push(adopted);
        diag.state = "owned-by-restore-same-process";
        diag.action = "adopted-release-on-exit";
        logLines.push(
          "r19.18 writer-lock：发现本进程恢复任务遗留锁，已接管并将在成功/失败/回滚/异常路径统一释放：" +
            candidate.path + "（owner=dshm-boot-rescue:restore，pid=" + state.pid + "，job=" + (state.jobId || "-") + "）"
        );
        diagnostics.push(diag);
        continue;
      }
    }
    if (state.ownedByRestore && state.kind === "directory" && state.provablyStale) {
      var ownQuarantine = await quarantineRuntimeLock(paths, candidate.path);
      if (ownQuarantine.ok) {
        diag.state = "stale-restore-lock";
        diag.action = "quarantined";
        diag.quarantinedTo = ownQuarantine.to;
        quarantined.push({ from: ownQuarantine.from, to: ownQuarantine.to, owner: state.ownerLabel, pid: state.pid });
        logLines.push(
          "r19.18 writer-lock：发现本插件旧恢复任务遗留锁（owner=dshm-boot-rescue:restore，pid=" + state.pid +
            " 已退出），已非破坏性隔离：" + candidate.path + " → " + ownQuarantine.to
        );
      } else {
        diag.state = "stale-restore-lock";
        diag.action = "quarantine-failed";
        diag.error = ownQuarantine.error;
        warnings.push("本插件旧恢复任务的 writer-lock 隔离失败（保留原状，不强行删除）：" + candidate.path + "：" + ownQuarantine.error);
        logLines.push("r19.18 writer-lock：本插件旧恢复锁隔离失败：" + candidate.path + "：" + ownQuarantine.error);
      }
      diagnostics.push(diag);
      continue;
    }
    if (state.ownedByRestore) {
      // 另一个仍存活的恢复进程或结构不足：不抢占，只诊断。
      diag.state = state.alive ? "owned-by-other-restore-process" : "owned-by-restore-unresolved";
      diag.action = "kept-untouched";
      warnings.push(
        "目标存在由另一个恢复任务创建的 writer-lock（owner=dshm-boot-rescue:restore，pid=" + state.pid + "，alive=" + state.alive + "），已保留不抢占：" + candidate.path
      );
      logLines.push("r19.18 writer-lock：保留不抢占他进程恢复锁 " + candidate.path + "（pid=" + state.pid + "，alive=" + state.alive + "）");
      diagnostics.push(diag);
      continue;
    }
    // r19.19：宿主真实 profile writer 锁路径 `<profile>/.dshm-writer-lock`。
    // 仅当它是空目录且 mtime 早于当前 Host 进程启动（证明不是当前进程刚创建）时，才可逆隔离；
    // 当前进程创建的、非空/未知结构的锁一律保留原状并诊断，绝不抢占。
    if (candidate.role === "profile-host-writer") {
      if (state.kind === "directory" && state.empty === true) {
        if (isStaleEmptyHostWriterLock(state)) {
          var hostMoved = await quarantineRuntimeLock(paths, candidate.path, { prefix: "host-writer-lock-" });
          if (hostMoved.ok) {
            diag.state = "stale-host-writer-lock";
            diag.action = "quarantined";
            diag.quarantinedTo = hostMoved.to;
            quarantined.push({ from: hostMoved.from, to: hostMoved.to, owner: "host-profile-writer", pid: null, mtimeMs: state.mtimeMs });
            logLines.push(
              "r19.19 宿主 profile writer 锁：发现早于当前 Host 进程启动的空锁目录，已非破坏性隔离（不删除）：" +
                candidate.path + " → " + hostMoved.to
            );
          } else {
            diag.state = "stale-host-writer-lock";
            diag.action = "quarantine-failed";
            diag.error = hostMoved.error;
            warnings.push("宿主陈旧 profile writer 锁隔离失败（保留原状，不强行删除）：" + candidate.path + "：" + hostMoved.error);
            logLines.push("r19.19 宿主 profile writer 锁：隔离失败（保留原状）：" + candidate.path + "：" + hostMoved.error);
          }
          diagnostics.push(diag);
          continue;
        }
        diag.state = "host-writer-lock-not-proven-stale";
        diag.action = "kept-untouched";
        warnings.push(
          "目标存在宿主 profile writer 锁目录（空目录，但 mtime 不早于当前 Host 进程启动，无法证明可安全隔离），已保留不抢占：" +
            candidate.path + "。如插件启用/停用/卸载仍报 EEXIST，请先冷重启后再由插件启动检查/人工核对。"
        );
        logLines.push("r19.19 宿主 profile writer 锁：空目录但无法证明陈旧，保留不抢占：" + candidate.path);
        diagnostics.push(diag);
        continue;
      }
    }
    // 其他组件/未知所有权的锁：无论活跃还是疑似陈旧，一律不删除、不隔离，只给诊断。
    diag.action = "kept-untouched";
    if (state.kind === "directory" && state.alive) {
      diag.state = "active-foreign";
      warnings.push(
        "目标存在其他组件活跃的 writer-lock，已保留不抢占：" + candidate.path +
          "（owner=" + state.ownerLabel + (state.pid === null ? "" : "，pid=" + state.pid + "，alive=true") + "）。" +
          "恢复不会删除该锁；如插件启用/停用/卸载仍报 writer-lock EEXIST，请等待该组件释放或冷重启后再试。"
      );
      logLines.push("r19.18 writer-lock：活跃外部锁保留不抢占 " + candidate.path + "（owner=" + state.ownerLabel + "，pid=" + state.pid + "）");
    } else if (state.kind === "directory" && state.provablyStale) {
      diag.state = "stale-foreign-dead-owner";
      warnings.push(
        "目标存在疑似陈旧的外部 writer-lock（owner=" + state.ownerLabel + "，pid=" + state.pid + " 已退出），但所有权不属于本插件恢复任务；" +
          "按不抢占/不误删原则保留原状，不做删除或隔离：" + candidate.path +
          "。如确认没有插件启用/停用/卸载操作，请在冷重启后核对该路径归属，再由用户/宿主清理。"
      );
      logLines.push("r19.18 writer-lock：外部陈旧锁仅诊断保留（owner=" + state.ownerLabel + "，pid=" + state.pid + "）：" + candidate.path);
    } else {
      diag.state = "unknown-foreign";
      var kindText = state.kind === "file" ? "锁路径不是目录" : state.kind === "symlink" ? "锁路径是符号链接" : state.note;
      warnings.push(
        "目标存在无法证明所有权/活跃状态的 writer-lock（" + kindText + "），已保留不抢占：" + candidate.path +
          "。如插件启用/停用/卸载仍报 writer-lock EEXIST，请在冷重启后核对该路径归属，再由用户/宿主处理。"
      );
      logLines.push("r19.18 writer-lock：未知锁仅诊断保留（" + kindText + "）：" + candidate.path);
    }
    diagnostics.push(diag);
  }
  return {
    primaryPath: primary ? primary.path : null,
    acquired: false,
    adopted: handles.length,
    handles: handles,
    diagnostics: diagnostics,
    quarantined: quarantined,
    warnings: warnings,
    logLines: logLines,
  };
}

/** 释放本次恢复任务接管/持有的 writer-lock；未持有为幂等成功；异常返回可诊断结果。 */
export async function releaseRestoreWriterLocks(prepared) {
  var handles = prepared && Array.isArray(prepared.handles) ? prepared.handles : [];
  var results = [];
  var errors = [];
  var releasedCount = 0;
  for (var i = handles.length - 1; i >= 0; i -= 1) {
    var handle = handles[i];
    var result = null;
    try {
      result = await handle.release();
    } catch (error) {
      result = { ok: false, released: false, reason: "release-exception", error: errText(error), path: handle.path };
    }
    results.push({ path: handle.path, ok: result && result.ok === true, released: result && result.released === true, reason: (result && result.reason) || "", error: (result && result.error) || null });
    if (result && result.released === true) releasedCount += 1;
    if (!result || result.ok !== true) errors.push(((result && result.error) || (result && result.reason) || "release-failed") + "（" + (handle.path || "?") + "）");
  }
  return { ok: errors.length === 0, releasedCount: releasedCount, results: results, errors: errors };
}

// ── 目录遍历（工作区产出文件 / 附件）──────────────────────────────────────

export var DEFAULT_SKIP_DIR_NAMES = [
  "node_modules",
  ".git",
  ".svn",
  ".hg",
  ".cache",
  "__pycache__",
  ".Trash",
  ".Recent",
  ".virtfs_metadata",
];

/**
 * 递归列出普通文件（跳过符号链接/特殊文件与排除目录），返回 {rel, abs, size}。
 * 使用 lstat，符号链接不跟随（防止越界/循环）；错误写 warnings，不中断。
 */
export async function walkFiles(rootDir, options) {
  var settings = options || {};
  var skipNames = settings.skipDirNames || DEFAULT_SKIP_DIR_NAMES;
  var skipAbsPrefixes = settings.skipAbsPrefixes || [];
  // r19.18：skipAbsPrefixes 的 realpath 等价前缀（仅对同名目录条目做一次 realpath 复核，
  // 用于工作区路径经符号链接/等价拼写指向 writer-lock 时仍能排除）。
  var skipRealPrefixes = Array.isArray(settings.skipRealPrefixes) ? settings.skipRealPrefixes : [];
  var maxFiles = typeof settings.maxFiles === "number" ? settings.maxFiles : fmt.MAX_BACKUP_FILES;
  var files = [];
  var warnings = [];
  var visitedDirs = 0;

  async function walk(dirAbs, relBase) {
    visitedDirs += 1;
    if (visitedDirs > 20000) {
      warnings.push("目录数量超过 20000，已停止扫描：" + relBase);
      return true;
    }
    var entries = null;
    try {
      entries = await readdir(dirAbs, { withFileTypes: true });
    } catch (error) {
      warnings.push("目录读取失败（已跳过）：" + relBase + "：" + errText(error));
      return true;
    }
    entries.sort(function (a, b) {
      return a.name < b.name ? -1 : a.name > b.name ? 1 : 0;
    });
    for (var i = 0; i < entries.length; i += 1) {
      var entry = entries[i];
      var abs = join(dirAbs, entry.name);
      var rel = relBase === "" ? entry.name : relBase + "/" + entry.name;
      var skip = false;
      for (var k = 0; k < skipAbsPrefixes.length; k += 1) {
        if (abs === skipAbsPrefixes[k] || abs.indexOf(skipAbsPrefixes[k] + sep) === 0) skip = true;
      }
      if (!skip && entry.isDirectory() && skipRealPrefixes.length > 0) {
        for (var rk = 0; rk < skipRealPrefixes.length; rk += 1) {
          if (basename(skipRealPrefixes[rk]) !== entry.name) continue;
          var realAbs = null;
          try {
            realAbs = await realpath(abs);
          } catch (_) {
            realAbs = null;
          }
          if (realAbs !== null && (realAbs === skipRealPrefixes[rk] || realAbs.indexOf(skipRealPrefixes[rk] + sep) === 0)) {
            skip = true;
            break;
          }
        }
      }
      if (skip) continue;
      if (entry.isDirectory()) {
        if (skipNames.indexOf(entry.name) !== -1) {
          warnings.push("按排除规则跳过目录：" + rel);
          continue;
        }
        var stop = await walk(abs, rel);
        if (stop) return true;
      } else if (entry.isFile()) {
        if (files.length >= maxFiles) {
          warnings.push("文件数量超过上限 " + maxFiles + "，已停止扫描（备份将失败而不是静默截断）");
          return true;
        }
        var info = null;
        try {
          info = await lstat(abs);
        } catch (error) {
          warnings.push("文件 stat 失败（已跳过）：" + rel + "：" + errText(error));
          continue;
        }
        if (!info.isFile()) {
          warnings.push("跳过非普通文件：" + rel);
          continue;
        }
        files.push({ rel: rel, abs: abs, size: info.size });
      } else {
        warnings.push("跳过符号链接/特殊文件：" + rel);
      }
    }
    return false;
  }

  var existed = await isDirectory(rootDir);
  if (!existed) {
    return { files: files, warnings: ["目录不存在：" + rootDir], exists: false };
  }
  await walk(rootDir, "");
  return { files: files, warnings: warnings, exists: true };
}

// ── 工作区注册表 / 附件 / 插件清单 ────────────────────────────────────────

export function parseWorkspaceRegistryBytes(bytes) {
  var text;
  try {
    text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch (_) {
    return { jsonParsed: false, registry: null, errors: ["invalid-utf8：workspace.json 不是合法 UTF-8"] };
  }
  var registry;
  try {
    registry = JSON.parse(text.replace(/^\uFEFF/, ""));
  } catch (_) {
    // 不透传 JSON.parse 的异常文字，Node 可能将原文片段嵌入异常。
    return { jsonParsed: false, registry: null, errors: ["invalid-json：workspace.json 不是合法 JSON（允许单个 UTF-8 BOM）"] };
  }
  if (!fmt.isObject(registry)) {
    return { jsonParsed: false, registry: null, errors: ["registry-not-object：workspace.json 顶层不是对象"] };
  }
  return { jsonParsed: true, registry: registry, errors: [] };
}

export async function readWorkspaceRegistry(registryPath) {
  var result = { exists: null, readable: false, jsonParsed: false, schemaValid: false, bytes: null, sha256: null, registry: null, projection: null, errors: [] };
  var handle;
  try {
    var parent = await lstat(dirname(registryPath));
    if (!parent.isDirectory()) {
      result.errors.push("invalid-storage-directory：storages 不是普通目录或是符号链接");
      return result;
    }
    var before = await lstat(registryPath, { bigint: true });
    result.exists = true;
    if (!before.isFile()) {
      result.errors.push("invalid-registry-file：workspace.json 不是普通文件或是符号链接");
      return result;
    }
    handle = await open(registryPath, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW | fsConstants.O_NONBLOCK);
    var opened = await handle.stat({ bigint: true });
    var sameFile = function (a, b) {
      return b.isFile() && IDENTITY_FIELDS.every(function (key) { return a[key] === b[key]; });
    };
    if (!sameFile(before, opened)) throw errorWithCode("REGISTRY_CHANGED", "workspace.json changed");
    var bytes = await handle.readFile();
    var parentAfter = await lstat(dirname(registryPath));
    if (BigInt(bytes.length) !== opened.size || !sameFile(opened, await lstat(registryPath, { bigint: true })) ||
        !parentAfter.isDirectory() || parent.dev !== parentAfter.dev || parent.ino !== parentAfter.ino) {
      throw errorWithCode("REGISTRY_CHANGED", "workspace.json changed");
    }
    result.readable = true;
    result.bytes = bytes;
    result.sha256 = sha256Buffer(bytes);
  } catch (error) {
    if (result.exists === null && error && error.code === "ENOENT") result.exists = false;
    else {
      var code = error && /^(?:E[A-Z0-9]{2,24}|REGISTRY_CHANGED)$/.test(error.code) ? error.code : "READ_FAILED";
      result.errors.push("read-failed/" + code + "：无法安全读取 workspace.json");
    }
    return result;
  } finally {
    if (handle) await handle.close().catch(function () {});
  }
  var parsed = parseWorkspaceRegistryBytes(result.bytes);
  result.registry = parsed.registry;
  result.jsonParsed = parsed.jsonParsed;
  result.errors = parsed.errors;
  if (parsed.jsonParsed) {
    result.projection = fmt.projectWorkspaceRegistry(parsed.registry);
    result.schemaValid = result.projection.ok;
    result.errors = result.projection.errors;
  }
  return result;
}

export async function scanAttachmentFiles(attachmentsRoot) {
  if (!(await isDirectory(attachmentsRoot))) return { files: [], warnings: [] };
  var result = await walkFiles(attachmentsRoot, {
    skipDirNames: DEFAULT_SKIP_DIR_NAMES.concat(["tmp"]),
    maxFiles: fmt.MAX_BACKUP_FILES,
  });
  var mapped = [];
  for (var i = 0; i < result.files.length; i += 1) {
    var file = result.files[i];
    mapped.push({ rel: file.rel, abs: file.abs, size: file.size, entry: fmt.attachmentZipEntry(file.rel) });
  }
  return { files: mapped, warnings: result.warnings };
}

function readPackageJsonSyncSafe(packagePath) {
  try {
    return JSON.parse(readFileSync(packagePath, "utf8"));
  } catch (_) {
    return null;
  }
}

function resolveInstalledPackageDir(profileDir, name) {
  var candidates = [join(profileDir, "node_modules", name), join(profileDir, "node_modules", "." + name)];
  for (var i = 0; i < candidates.length; i += 1) {
    try {
      if (lstatSync(candidates[i])) return candidates[i];
    } catch (_) {
      // ignore
    }
  }
  return null;
}

/**
 * 采集插件清单：**严格只含 name + version**（用户要求），不含 spec/kind/id/bundle/
 * disabled/profileBundles 或任何目录信息。版本无法取得时写 "unknown"。
 * 用户插件来自 profile/package.json dependencies + node_modules/<pkg>/package.json；
 * 核心插件来自 dshm-core.json 的 plugins[]，版本按包名（scoped 取前两段）解析。
 */
export function readPluginInventory(paths) {
  var inventory = {
    core: [],
    user: [],
    warnings: [],
  };
  var profilePackage = paths.profileDir ? readPackageJsonSyncSafe(join(paths.profileDir, "package.json")) : null;
  if (!paths.profileDir) inventory.warnings.push("实际 profile 未确认，用户插件清单为空（fail closed）");
  if (profilePackage) {
    var dependencies = profilePackage.dependencies;
    if (dependencies && typeof dependencies === "object") {
      var names = Object.keys(dependencies).sort();
      for (var i = 0; i < names.length; i += 1) {
        var name = names[i];
        if (name.indexOf("@deepseek-ai/") === 0) continue; // 核心包由 core 清单负责
        var packageDir = resolveInstalledPackageDir(paths.profileDir, name);
        var version = "unknown";
        var packageName = name;
        if (packageDir) {
          var manifest = readPackageJsonSyncSafe(join(packageDir, "package.json"));
          if (manifest) {
            if (typeof manifest.version === "string" && manifest.version.length > 0) version = manifest.version;
            if (typeof manifest.name === "string" && manifest.name.length > 0) packageName = manifest.name;
          }
        } else {
          inventory.warnings.push("插件目录缺失，版本标记 unknown：" + name);
        }
        inventory.user.push({ name: packageName, version: version });
      }
    }
  } else {
    inventory.warnings.push("读取 profile/package.json 失败，用户插件清单为空");
  }

  if (paths.coreDir) {
    var coreInfo = readJsonSyncSafe(join(paths.coreDir, "dshm-core.json"));
    if (coreInfo && Array.isArray(coreInfo.plugins)) {
      for (var c = 0; c < coreInfo.plugins.length; c += 1) {
        var plugin = coreInfo.plugins[c];
        if (!plugin || typeof plugin.name !== "string" || plugin.name.length === 0) continue;
        var moduleName = plugin.name;
        var packageNameForCore = fmt.packageNameOf(moduleName) || moduleName;
        var coreVersion = "unknown";
        var corePackage = readPackageJsonSyncSafe(join(paths.coreDir, "node_modules", packageNameForCore, "package.json"));
        if (corePackage && typeof corePackage.version === "string" && corePackage.version.length > 0) {
          coreVersion = corePackage.version;
        }
        inventory.core.push({ name: moduleName, version: coreVersion });
      }
    } else {
      inventory.warnings.push("读取核心 dshm-core.json 的 plugins[] 失败");
    }
  } else {
    inventory.warnings.push("未确认当前运行 core 目录（coreDir unconfirmed），核心插件清单为空");
  }
  return inventory;
}

// ── r19.9：用户插件 payload 采集（仅 profile/node_modules 下的明确包）────────
//
// 证据（当前核心 0.3.0-rc.2+dshm.40）：
//   · profile 级用户插件位于 <profile>/node_modules/<package>，由 profile/package.json
//     dependencies 记录；bundle 型插件通过 dsh.bundle.patch 提供 patch 层，并由
//     profile/package.json 的 dsh.profile.bundles 列表决定是否启用；
//   · DSHM 端侧安装器把每个包的 dependencies 也平铺安装到 profile/node_modules；
//   · 当前执行备份救援的插件自身不随旧备份覆盖/停用。
export const RESCUE_PLUGIN_PACKAGE_ID = "dshm-boot-rescue";
export const PLUGIN_PAYLOAD_SKIP_DIRS = [
  "node_modules",
  ".git",
  ".svn",
  ".hg",
  ".cache",
  "__pycache__",
  ".Trash",
  ".Recent",
  ".virtfs_metadata",
  "coverage",
  ".npm",
  ".yarn",
];
const SENSITIVE_PLUGIN_FILE_PATTERNS = [
  /^\.npmrc$/i,
  /^\.env(?:\.|$)/i,
  /^\.netrc$/i,
  /^\.pgpass$/i,
  /^id_(?:rsa|dsa|ecdsa|ed25519)(?:\.pub)?$/i,
  /^credentials?(?:\.|$)/i,
  /^secrets?(?:\.|$)/i,
  /^tokens?(?:\.|$)/i,
  /\.(?:pem|key|p12|pfx|token)$/i,
];

function ownPluginPackageId() {
  var own = readPackageJsonSyncSafe(fileURLToPath(new URL("../package.json", import.meta.url)));
  return own && typeof own.name === "string" && own.name.length > 0 ? own.name : RESCUE_PLUGIN_PACKAGE_ID;
}

function isSensitivePluginFile(rel) {
  var name = rel.split("/").pop() || "";
  for (var i = 0; i < SENSITIVE_PLUGIN_FILE_PATTERNS.length; i += 1) {
    if (SENSITIVE_PLUGIN_FILE_PATTERNS[i].test(name)) return true;
  }
  return false;
}

async function walkPluginPackageFiles(rootReal) {
  var files = [];
  var warnings = [];
  async function walk(dirAbs, relBase) {
    var entries = await readdir(dirAbs, { withFileTypes: true });
    entries.sort(function (a, b) { return a.name < b.name ? -1 : a.name > b.name ? 1 : 0; });
    for (var i = 0; i < entries.length; i += 1) {
      var entry = entries[i];
      var rel = relBase === "" ? entry.name : relBase + "/" + entry.name;
      var abs = join(dirAbs, entry.name);
      if (entry.isSymbolicLink()) throw errorWithCode("PLUGIN_SYMLINK_REJECTED", "插件包含符号链接，拒绝收集：" + rel, 422);
      if (entry.isDirectory()) {
        if (PLUGIN_PAYLOAD_SKIP_DIRS.indexOf(entry.name) !== -1) {
          warnings.push("按规则跳过插件缓存/依赖目录：" + rel);
          continue;
        }
        await walk(abs, rel);
        continue;
      }
      if (!entry.isFile()) throw errorWithCode("PLUGIN_SPECIAL_FILE_REJECTED", "插件包含特殊文件，拒绝收集：" + rel, 422);
      if (isSensitivePluginFile(rel)) {
        warnings.push("不收集凭据/敏感文件：" + rel);
        continue;
      }
      var info = await lstat(abs);
      if (!info.isFile()) throw errorWithCode("PLUGIN_SPECIAL_FILE_REJECTED", "插件包含非普通文件，拒绝收集：" + rel, 422);
      files.push({ rel: rel, abs: abs, size: info.size });
    }
  }
  await walk(rootReal, "");
  return { files: files, warnings: warnings };
}

/**
 * 采集 profile 中可恢复用户插件及其平铺依赖的实际安装文件。
 * 仅收集 profile/node_modules/<id> 内的普通文件；拒绝符号链接逃逸/绝对路径/越界。
 * 返回 packages（kind=plugin|dependency，带 files 元数据；entryPrefix 由备份阶段分配）、
 * warnings 与 skipped（core/当前救援插件不收集）。
 */
export async function collectUserPluginPayloads(paths) {
  var result = { packages: [], warnings: [], skipped: [], rootPluginIds: [], profilePackageKnown: false };
  if (!paths || !paths.profileDir || !(await isDirectory(paths.profileDir))) {
    result.warnings.push("实际 profile 未确认，未收集用户插件 payload（不把清单当作安装包）");
    return result;
  }
  var profilePackage = readPackageJsonSyncSafe(join(paths.profileDir, "package.json"));
  if (!profilePackage) {
    result.warnings.push("profile/package.json 不可读，未收集用户插件 payload");
    return result;
  }
  result.profilePackageKnown = true;
  var dependencies = profilePackage.dependencies && typeof profilePackage.dependencies === "object" ? profilePackage.dependencies : {};
  var ownId = ownPluginPackageId();
  var nodeModulesDir = join(paths.profileDir, "node_modules");
  var nodeModulesReal = null;
  try { nodeModulesReal = await realpath(nodeModulesDir); } catch (_) { nodeModulesReal = null; }

  var byId = {};
  var ordered = [];
  function noteSkip(id, reason) {
    if (result.skipped.some(function (item) { return item.id === id; })) return;
    result.skipped.push({ id: id, reason: reason });
  }

  async function resolvePackage(id, kind, requiredBy) {
    if (typeof id !== "string" || !fmt.isValidPluginPackageId(id)) {
      result.warnings.push("非法插件 id（已跳过）：" + String(id));
      return null;
    }
    if (id.indexOf("@deepseek-ai/") === 0) {
      noteSkip(id, "core-component");
      return null;
    }
    if (id === ownId || id === RESCUE_PLUGIN_PACKAGE_ID) {
      noteSkip(id, "current-rescue-plugin");
      return null;
    }
    if (byId[id]) {
      if (requiredBy && byId[id].requiredBy.indexOf(requiredBy) === -1) byId[id].requiredBy.push(requiredBy);
      return byId[id];
    }
    var pkg = {
      id: id,
      name: id,
      version: "unknown",
      kind: kind,
      requiredBy: requiredBy ? [requiredBy] : [],
      bundle: false,
      patch: "",
      dependencyIds: [],
      missingDependencies: [],
      available: false,
      issue: "",
      files: [],
      entryPrefix: "",
    };
    byId[id] = pkg;
    ordered.push(pkg);
    try {
      if (!nodeModulesReal) throw errorWithCode("PLUGIN_ROOT_UNAVAILABLE", "profile/node_modules 不可读", 422);
      var linkPath = join(nodeModulesDir, id);
      var linkInfo = await lstat(linkPath).catch(function () { return null; });
      if (!linkInfo) throw errorWithCode("PLUGIN_DIR_MISSING", "插件安装目录不存在：" + linkPath, 422);
      var realRoot = await realpath(linkPath);
      if (realRoot === nodeModulesReal || !isInsidePath(nodeModulesReal, realRoot)) {
        throw errorWithCode("PLUGIN_PATH_ESCAPE", "插件安装目录越出 profile/node_modules：" + id, 422);
      }
      var rootStat = await stat(realRoot);
      if (!rootStat.isDirectory()) throw errorWithCode("PLUGIN_NOT_DIRECTORY", "插件安装路径不是目录：" + id, 422);
      var pkgJsonPath = join(realRoot, "package.json");
      var pkgMeta = readPackageJsonSyncSafe(pkgJsonPath);
      if (!pkgMeta) throw errorWithCode("PLUGIN_PACKAGE_JSON_INVALID", "插件缺少可解析的 package.json：" + id, 422);
      pkg.name = typeof pkgMeta.name === "string" && pkgMeta.name.length > 0 ? pkgMeta.name : id;
      pkg.version = typeof pkgMeta.version === "string" && pkgMeta.version.length > 0 ? pkgMeta.version : "unknown";
      pkg.bundle = !!(pkgMeta.dsh && pkgMeta.dsh.bundle && typeof pkgMeta.dsh.bundle.patch === "string" && pkgMeta.dsh.bundle.patch.length > 0);
      var rawPatch = pkg.bundle ? String(pkgMeta.dsh.bundle.patch) : "";
      var normalizedPatch = rawPatch.indexOf("./") === 0 ? rawPatch.slice(2) : rawPatch;
      if (normalizedPatch && !fmt.isSafePluginRelativePath(normalizedPatch)) {
        throw errorWithCode("PLUGIN_PATCH_PATH_UNSAFE", "插件 bundle patch 路径不安全：" + id, 422);
      }
      pkg.patch = normalizedPatch;
      var walked = await walkPluginPackageFiles(realRoot);
      for (var wi = 0; wi < walked.warnings.length; wi += 1) result.warnings.push("插件 " + id + "：" + walked.warnings[wi]);
      if (walked.files.length === 0) throw errorWithCode("PLUGIN_FILES_EMPTY", "插件没有可收集文件：" + id, 422);
      if (!walked.files.some(function (file) { return file.rel === "package.json"; })) {
        throw errorWithCode("PLUGIN_PACKAGE_JSON_MISSING", "插件文件清单缺少 package.json：" + id, 422);
      }
      pkg.files = walked.files;
      pkg.available = true;
      var declaredDeps = pkgMeta.dependencies && typeof pkgMeta.dependencies === "object" ? Object.keys(pkgMeta.dependencies).sort() : [];
      for (var di = 0; di < declaredDeps.length; di += 1) {
        var depId = declaredDeps[di];
        if (depId.indexOf("@deepseek-ai/") === 0) {
          noteSkip(depId, "core-component");
          continue;
        }
        if (depId === ownId || depId === RESCUE_PLUGIN_PACKAGE_ID) {
          noteSkip(depId, "current-rescue-plugin");
          continue;
        }
        if (!fmt.isValidPluginPackageId(depId)) {
          pkg.missingDependencies.push(depId);
          continue;
        }
        var depLink = join(nodeModulesDir, depId);
        var depExists = false;
        try { await lstat(depLink); depExists = true; } catch (_) { depExists = false; }
        if (!depExists) {
          pkg.missingDependencies.push(depId);
          continue;
        }
        var child = await resolvePackage(depId, "dependency", id);
        if (child) {
          if (pkg.dependencyIds.indexOf(depId) === -1) pkg.dependencyIds.push(depId);
        } else {
          pkg.missingDependencies.push(depId);
        }
      }
    } catch (error) {
      pkg.available = false;
      pkg.issue = errorWithCode ? errText(error) : String(error);
      pkg.files = [];
      result.warnings.push("插件 payload 不可用：" + id + "：" + pkg.issue);
    }
    return pkg;
  }

  var topNames = Object.keys(dependencies).sort();
  for (var ti = 0; ti < topNames.length; ti += 1) {
    var topId = topNames[ti];
    if (topId.indexOf("@deepseek-ai/") === 0) {
      noteSkip(topId, "core-component");
      continue;
    }
    if (topId === ownId || topId === RESCUE_PLUGIN_PACKAGE_ID) {
      noteSkip(topId, "current-rescue-plugin");
      continue;
    }
    if (!fmt.isValidPluginPackageId(topId)) {
      result.warnings.push("profile dependencies 含非法插件 id（已跳过）：" + topId);
      continue;
    }
    var rootPkg = await resolvePackage(topId, "plugin", null);
    if (rootPkg) result.rootPluginIds.push(topId);
  }

  // 稳定顺序：plugin 在前，dependency 在后，各自按 id 排序；entryPrefix 不依赖目录遍历顺序。
  ordered.sort(function (a, b) {
    if (a.kind !== b.kind) return a.kind === "plugin" ? -1 : 1;
    return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
  });
  for (var oi = 0; oi < ordered.length; oi += 1) {
    ordered[oi].entryPrefix = fmt.PLUGIN_PAYLOAD_ENTRY_PREFIX + "pkg-" + fmt.pad4(oi + 1) + "/";
  }
  result.packages = ordered;
  result.rootPluginIds.sort();
  return result;
}

// ── 版本采集（不同维度分开，不合并）───────────────────────────────────────

export function collectVersionInfo(paths) {
  var versions = {
    coreVersion: "unknown",
    coreBuiltAt: null,
    coreNodeFloor: null,
    coreDirSource: paths.coreDirSource || "unconfirmed",
    upstreamDshVersion: "unknown",
    nodeVersion: typeof process.version === "string" ? process.version : null,
    platform: null,
    jitless: null,
    zstd: typeof zlib.zstdCompressSync === "function",
    profile: paths.profileName,
    appVersion: null,
    backupToolVersion: null,
    sessionFormatVersion: fmt.SESSION_FORMAT_VERSION,
    workspaceDomainVersion: fmt.WORKSPACE_DOMAIN_VERSION,
  };
  var toolPackage = readPackageJsonSyncSafe(fileURLToPath(new URL("../package.json", import.meta.url)));
  if (toolPackage && typeof toolPackage.version === "string") versions.backupToolVersion = toolPackage.version;
  if (paths.coreDir) {
    var coreInfo = readJsonSyncSafe(join(paths.coreDir, "dshm-core.json"));
    if (coreInfo) {
      versions.coreVersion = typeof coreInfo.coreVersion === "string" && coreInfo.coreVersion.length > 0 ? coreInfo.coreVersion : "unknown";
      versions.coreBuiltAt = typeof coreInfo.builtAt === "string" ? coreInfo.builtAt : null;
      versions.coreNodeFloor = typeof coreInfo.nodeFloor === "string" ? coreInfo.nodeFloor : null;
      versions.platform = typeof coreInfo.platform === "string" ? coreInfo.platform : null;
      versions.profile = typeof coreInfo.profile === "string" ? coreInfo.profile : versions.profile;
    }
    var dshPackage = readPackageJsonSyncSafe(join(paths.coreDir, "node_modules", "@deepseek-ai", "dsh", "package.json"));
    if (dshPackage && typeof dshPackage.version === "string" && dshPackage.version.length > 0) versions.upstreamDshVersion = dshPackage.version;
    // Only the inspected workspace release is positive v3 Host evidence. Do not infer
    // storage compatibility from a core version prefix or a backup's own header.
    var workspacePackage = readPackageJsonSyncSafe(join(paths.coreDir, "node_modules", "@deepseek-ai", "dsh-workspace", "package.json"));
    if (workspacePackage && workspacePackage.name === "@deepseek-ai/dsh-workspace" && workspacePackage.version === "0.4.0-rc.1") {
      versions.workspaceDomainVersion = fmt.ENVIRONMENT_WORKSPACE_DOMAIN_VERSION;
    } else if ((workspacePackage && !/^0\.[0-3]\./.test(workspacePackage.version)) || /^0\.(?:[4-9]|[1-9]\d+)\./.test(versions.upstreamDshVersion)) {
      versions.workspaceDomainVersion = null;
    }
  }
  versions.jitless = Array.isArray(process.execArgv) && process.execArgv.indexOf("--jitless") !== -1;
  return versions;
}

// ── 磁盘空间 / 备份目录 ───────────────────────────────────────────────────

export async function statfsFreeBytes(targetPath) {
  try {
    if (typeof statfs !== "function") return null;
    var info = await statfs(targetPath);
    // r19.15：部分 rootfs/ramfs 上 statfs 全部返回 0（无法提供真实空间信息）。
    // 此时按“未知”处理（null，跳过可用空间预检），不能把 0 当成磁盘已满而误拒所有备份；
    // 备份容量/条目上限与写入失败检查仍照常执行。真实文件系统返回非零 blocks 时照常预检。
    var blocks = Number(info.blocks);
    var bfree = Number(info.bfree);
    var bavail = Number(info.bavail);
    if ((!isFinite(blocks) || blocks === 0) && (!isFinite(bfree) || bfree === 0) && (!isFinite(bavail) || bavail === 0)) {
      return null;
    }
    var free = Number(info.bavail) * Number(info.bsize);
    return isFinite(free) ? free : null;
  } catch (_) {
    return null;
  }
}

export async function probeWritableDir(dirPath) {
  var created = false;
  try {
    if (!(await pathExists(dirPath))) {
      await mkdir(dirPath, { recursive: true, mode: 0o700 });
      created = true;
    }
    var probe = join(dirPath, ".dshm-backup-probe-" + randomSuffix());
    await writeFile(probe, "ok", { flag: "wx", mode: 0o600 });
    await unlink(probe);
    return { ok: true, created: created };
  } catch (error) {
    return { ok: false, created: created, error: errText(error) };
  }
}

export async function listBackupEntries(backupDir) {
  var result = [];
  var rootItems = null;
  try {
    rootItems = await readdir(backupDir, { withFileTypes: true });
  } catch (error) {
    if (error.code === "ENOENT") return result;
    throw error;
  }
  async function addZipEntry(filePath, layout, chainDir, chainId) {
    var name = basename(filePath);
    var info = null;
    try {
      info = await lstat(filePath);
    } catch (_) {
      return;
    }
    if (info.isSymbolicLink() || !info.isFile()) return;
    var parsedName = fmt.parseBackupFileName(name);
    var recognized = parsedName !== null;
    // 未识别文件名不再默认当作 manual：类型未知必须在列表/清理/健康判断中保持未知。
    var kind = recognized ? parsedName.kind : "unknown";
    // r19.15：文件名可区分全量/增量基线（baseline-inc-…）；未识别文件名保持 unknown。
    var subtype = recognized ? parsedName.subtype : "unknown";
    var sidecarSha = null;
    try {
      var sidecar = await readFile(filePath + ".sha256", "utf8");
      var m = /^([0-9a-f]{64})/.exec(sidecar);
      if (m) sidecarSha = m[1];
    } catch (_) {
      sidecarSha = null;
    }
    result.push({
      name: name,
      file: filePath,
      kind: kind,
      subtype: subtype,
      recognized: recognized,
      size: info.size,
      mtime: info.mtime.toISOString(),
      // 注意：这里只报告“是否有旁文件/旁文件记录的 SHA”，**不代表已实际校验**。
      // verified 由 index.js 根据本次真实校验缓存（重新计算并核对成功）另行标记。
      hasSidecar: sidecarSha !== null,
      sidecarSha: sidecarSha,
      sha256: sidecarSha,
      verified: false,
      verifiedAt: null,
      // r19.17：布局与链身份（平铺旧格式 layout=flat；新链目录 layout=chain-dir-v1）。
      layout: layout,
      chainId: chainId || null,
      chainDir: chainDir || null,
    });
  }
  rootItems.sort(function (a, b) { return a.name < b.name ? -1 : a.name > b.name ? 1 : 0; });
  for (var i = 0; i < rootItems.length; i += 1) {
    var rootItem = rootItems[i];
    if (!/\.zip$/i.test(rootItem.name)) continue;
    await addZipEntry(join(backupDir, rootItem.name), "flat", null, null);
  }
  // 新链目录布局：只扫描 <backupDir>/chains 的直接子目录；点前缀临时目录/删除中的目录一律忽略。
  var chainsDir = join(backupDir, CHAINS_DIR_NAME);
  var chainsInfo = null;
  try {
    chainsInfo = await lstat(chainsDir);
  } catch (_) {
    chainsInfo = null;
  }
  if (chainsInfo && !chainsInfo.isSymbolicLink() && chainsInfo.isDirectory()) {
    var chainItems = [];
    try {
      chainItems = await readdir(chainsDir, { withFileTypes: true });
    } catch (_) {
      chainItems = [];
    }
    chainItems.sort(function (a, b) { return a.name < b.name ? -1 : a.name > b.name ? 1 : 0; });
    for (var ci = 0; ci < chainItems.length; ci += 1) {
      var chainItem = chainItems[ci];
      if (chainItem.name.charAt(0) === ".") continue;
      if (!isValidChainId(chainItem.name)) continue;
      var chainDir = join(chainsDir, chainItem.name);
      var chainInfo = null;
      try {
        chainInfo = await lstat(chainDir);
      } catch (_) {
        continue;
      }
      if (chainInfo.isSymbolicLink() || !chainInfo.isDirectory()) continue;
      var memberItems = [];
      try {
        memberItems = await readdir(chainDir, { withFileTypes: true });
      } catch (_) {
        memberItems = [];
      }
      memberItems.sort(function (a, b) { return a.name < b.name ? -1 : a.name > b.name ? 1 : 0; });
      for (var mi = 0; mi < memberItems.length; mi += 1) {
        var memberItem = memberItems[mi];
        if (memberItem.name.charAt(0) === ".") continue;
        if (!/\.zip$/i.test(memberItem.name)) continue;
        await addZipEntry(join(chainDir, memberItem.name), CHAIN_INDEX_LAYOUT, chainDir, chainItem.name);
      }
    }
  }
  result.sort(function (a, b) {
    if (a.name !== b.name) return a.name < b.name ? -1 : 1;
    return a.file < b.file ? -1 : a.file > b.file ? 1 : 0;
  });
  return result;
}

// ── 日志 ───────────────────────────────────────────────────────────────────

export function createLogger(logPath) {
  var queue = Promise.resolve();
  function write(line, isError) {
    var text = "[" + nowIso() + "] " + (isError ? "ERROR " : "") + line + "\n";
    queue = queue
      .then(function () {
        return appendFile(logPath, text, "utf8");
      })
      .catch(function () {
        // 日志失败不影响主流程
      });
    try {
      if (isError) console.error("[dshm-backup] " + line);
      else console.log("[dshm-backup] " + line);
    } catch (_) {
      // ignore
    }
    return queue;
  }
  return {
    info: function (line) {
      return write(line, false);
    },
    warn: function (line) {
      return write(line, false);
    },
    error: function (line) {
      return write(line, true);
    },
    flush: function () {
      return queue;
    },
  };
}

// ── 其它小工具 ─────────────────────────────────────────────────────────────

export async function readJsonFileSafe(filePath) {
  try {
    return await readJsonFile(filePath);
  } catch (_) {
    return null;
  }
}

export async function removeTreeQuietly(targetPath) {
  try {
    await rm(targetPath, { recursive: true, force: true });
  } catch (_) {
    // ignore
  }
}

export async function removeFileQuietly(targetPath) {
  try {
    await rm(targetPath, { force: true });
  } catch (_) {
    // ignore
  }
}

/**
 * 严格删除文件：不使用会吞错误的 Quietly 版本。
 * 返回 { ok, error, stillExists }；ENOENT 视为“已不存在 = 成功”。
 */
export async function removeFileStrict(targetPath) {
  try {
    await rm(targetPath, { force: false });
  } catch (error) {
    if (error && error.code === "ENOENT") {
      return { ok: true, error: null, stillExists: false };
    }
    return { ok: false, error: errText(error), stillExists: await pathExists(targetPath) };
  }
  return { ok: true, error: null, stillExists: await pathExists(targetPath) };
}

/** 严格删除目录树：返回 { ok, error, stillExists }；ENOENT 视为已不存在。 */
export async function removeTreeStrict(targetPath) {
  try {
    await rm(targetPath, { recursive: true, force: false });
  } catch (error) {
    if (error && error.code === "ENOENT") {
      return { ok: true, error: null, stillExists: false };
    }
    return { ok: false, error: errText(error), stillExists: await pathExists(targetPath) };
  }
  return { ok: true, error: null, stillExists: await pathExists(targetPath) };
}

export function toPosixRel(rootPath, absPath) {
  var rel = absPath.indexOf(rootPath + sep) === 0 ? absPath.slice(rootPath.length + 1) : absPath;
  return rel.split(sep).join("/");
}

/**
 * 原子复制文件（流式读写，**不使用 fs.copyFile，也不对目标 chmod**）。
 *
 * 手机实测演进：
 * - v0.1.3：copyFile 在沙箱→用户可见 Download 方向 EPERM（D2）；
 * - v0.1.4：改为流式复制，但复制后对目标临时文件 chmod 仍被 OHOS 拒绝（EPERM，D3）。
 *
 * 因此目标文件权限只通过 createWriteStream 的 mode 参数设置（默认 0o600），
 * 复制后不再 chmod；fsync 以只读 fd 完成，避免权限收紧后的写打开失败。
 * 源文件 0o400（附件）只需读权限，不受影响。
 *
 * options.mode 可选，缺省 0o600（临时文件与最终文件同 mode）。
 */
export async function copyFileAtomic(source, destination, options) {
  var settings = options || {};
  var targetMode = settings.mode === undefined ? 0o600 : settings.mode;
  await ensureDir(dirname(destination));
  var tmp = destination + "." + randomUUID() + ".tmp";
  try {
    // 普通 read/write 流：避开 OHOS 对 copyfile 系统调用的拒绝；
    // 目标 mode 由 createWriteStream 创建时设置，不做 chmod。
    await pipeline(
      createReadStream(source),
      createWriteStream(tmp, { flags: "wx", mode: targetMode })
    );
    await fsyncFile(tmp);
    await rename(tmp, destination);
    await fsyncDir(dirname(destination));
  } catch (error) {
    try {
      await rm(tmp, { force: true });
    } catch (_) {
      // ignore
    }
    throw error;
  }
}

/**
 * 直接流式复制到最终目标（**不建临时文件，不 chmod，不 fsync，不 rename**）。
 *
 * 仅用于“目标已确认不存在”且位于 OHOS 用户可见目录的场景（恢复工作区文件）。
 * 该目录已实测允许普通 read/write，但禁止 copyfile/chmod 等元数据操作；
 * 为避免 v0.1.3/0.1.4 的 copyfile、chmod 以及潜在 fsync/rename 限制，直接用
 * createReadStream → createWriteStream 写最终路径。
 *
 * 所有权规则（v0.1.7 阻断修复）：
 * - 必须先用 open(destination, "wx") 排他创建成功，才算“本次调用创建的文件”；
 * - 只有创建成功后，才调用 options.onCreated(destination) 让调用方登记回滚 journal；
 * - 目标已存在（EEXIST）或 open 失败时：不调用 onCreated、不删除 destination，
 *   既有文件原样保留；
 * - 创建成功后的读取/写入失败：只清理本次创建的文件；若清理失败则保留 journal 登记，
 *   由外层回滚继续严格清理并如实报告。
 */
export async function copyFileDirect(source, destination, options) {
  var settings = options || {};
  var targetMode = settings.mode === undefined ? 0o600 : settings.mode;
  await ensureDir(dirname(destination));
  var handle;
  try {
    handle = await open(destination, "wx", targetMode);
  } catch (error) {
    // EEXIST 等：目标不是本次创建的，绝不删除、绝不登记。
    throw error;
  }
  var stream = null;
  try {
    // 创建成功后才登记；必须在开始流式复制之前完成。
    if (typeof settings.onCreated === "function") {
      await settings.onCreated(destination);
    }
    stream = handle.createWriteStream({ autoClose: true });
    await pipeline(createReadStream(source), stream);
  } catch (error) {
    if (stream) {
      try {
        stream.destroy();
      } catch (_) {
        // ignore
      }
    }
    try {
      await handle.close();
    } catch (_) {
      // ignore
    }
    // 只清理本次排他创建的文件；清理失败不吞掉 journal（onCreated 已登记）。
    try {
      await rm(destination, { force: true });
    } catch (_) {
      // 保留文件；外层回滚会依据 journal 继续清理并如实报告
    }
    throw error;
  }
  // 成功路径：autoClose 通常已关闭句柄；再 close 一次并忽略已关闭错误。
  try {
    await handle.close();
  } catch (_) {
    // ignore
  }
}

export { realpath, realpathSync, readFileSync, readdirSync, lstatSync };
