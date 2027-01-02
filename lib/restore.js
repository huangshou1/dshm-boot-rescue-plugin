// dshm-backup 恢复引擎（restore）
//
// 流程：选择备份 → 只读检查（listZip/readZipEntry/hashZipEntries，不写目标）→
//       预览（目标是否全新、版本比较、路径映射、冲突/警告）→ 明确确认 →
//       解压到 staging 并逐文件校验 → 应用到目标 → 复验 → 报告失败/回滚。
//
// 安全约束：
//   · 目标不是全新实例时默认拒绝（首版不提供覆盖模式）；
//   · 预览阶段零写入目标数据（只看 zip/目标只读状态）；
//   · 路径重映射时只改会话 header 第一帧 cwd，其余 zstd 帧字节不变；
//   · workspace.json 在 Host 运行时写入有被内存态覆盖的风险：恢复成功后强制要求
//     用户冷重启（划掉后台重开），重启前不得新建会话；恢复前会保存目标原文件用于回滚；
//   · 插件恢复仅安装备份内实际 payload 且校验可用的用户插件文件，并默认关闭；不恢复插件
//     外部配置/凭据；不覆盖/停用当前救援插件与核心组件；不自动启用、卸载或删除任何插件；
//     旧备份只有 plugin-inventory 清单时明确不安装；恢复前检查目标有效启用来源（bundles/
//     rows/patch），存在冲突则拒绝，绝不擅自删除用户既有配置。
//   · r19.11：目标启用来源按上游 applyPatches 语义静态合成（bundle patches 顺序 → profile
//     patch → rows 未来组合 → home patch；解析 group config 与预设 config.plugins 任意嵌套、
//     config 替换移除旧子行、向 group insert、disabled/name mismatch/同 id last-wins；动态
//     或无法证明时 fail closed）；SemVer 行为与上游 node-semver 7.8.6 差分对齐。
//   · r19.12：SemVer 核心字段 major/minor/patch 统一安全整数校验；^/~/~>/x/连字符展开需要
//     +1 时校验递增后的值仍为安全整数；超安全/Infinity 版本或范围不得判兼容，非法范围/
//     版本按 engine-metadata-invalid 处理；预发布数字标识沿用上游 7.8.6 比较行为。


import { access, mkdir, readFile, realpath, rmdir, stat, writeFile } from "node:fs/promises";
import { readFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { randomUUID } from "node:crypto";
import * as fmt from "./format.js";
import * as util from "./util.js";
import { listZip, readZipEntry, extractZip, hashZipEntries } from "./zip.js";
import { scanSessionArtifacts, verifyBackupChainForMaterialization, materializeChainSnapshot } from "./backup.js";
import { pluginPayloadSha256, readLiveLoaderFailures } from "./backup.js";

// 备份文件解析统一走 util.resolveBackupFileInput(paths, input)（own/legacy 同一实现）。

/** 只接受运行时正常 home 下的注册表和会话目录。 */
async function targetHomeIssue(paths) {
  if (paths.safeHome === true || process.env.DSHM_SAFE_MODE === "1") return "safe-home：当前不是正常恢复目标";
  if (!fmt.isAbsolutePosixPath(paths.home) || paths.workspaceRegistryPath !== join(paths.home, "storages", "workspace.json") ||
      paths.sessionsDir !== join(paths.home, "sessions")) {
    return "invalid-target-layout：注册表或会话路径不属于目标 home";
  }
  try {
    var home = await realpath(paths.home);
    if (basename(home) === "safe-home" || basename(paths.home) === "safe-home") return "safe-home：当前不是正常恢复目标";
    if (!(await stat(home)).isDirectory()) return "invalid-target-home：目标 home 不是目录";
  } catch (_) {
    return "unknown-target-home：无法核实目标 home";
  }
  return "";
}

async function readTargetRegistry(paths) {
  var problem = await targetHomeIssue(paths);
  return problem ? { exists: null, readable: false, jsonParsed: false, schemaValid: false, errors: [problem] }
    : util.readWorkspaceRegistry(paths.workspaceRegistryPath);
}

async function canonicalWorkspaceDirectory(raw) {
  if (!fmt.isAbsolutePosixPath(raw)) return null;
  try {
    var path = await realpath(raw);
    return (await stat(path)).isDirectory() ? fmt.normalizePosixPath(path) : null;
  } catch (_) {
    return null;
  }
}

/** 只读判新，并绑定目标注册表原始字节及其他目标状态，供执行前复验。 */
async function readTargetState(paths) {
  var registryRead = await readTargetRegistry(paths);
  var registryReadKnown = registryRead.exists === false || (registryRead.readable === true && registryRead.jsonParsed === true);
  var projection = registryRead.schemaValid ? registryRead.projection : null;
  var sessionScan = null;
  var sessionScanKnown = false;
  var sessionStrictErrors = [];
  if (registryReadKnown) {
    try {
      sessionScan = await scanSessionArtifacts(paths, { tolerateErrors: true, strictLayout: true });
      sessionScanKnown = sessionScan.known !== false;
      sessionStrictErrors = Array.isArray(sessionScan.strictErrors) ? sessionScan.strictErrors : [];
    } catch (_) { /* 未完整盘点时绝不把空列表当作无数据 */ }
  }
  sessionScan = sessionScan || { artifacts: [], known: false };
  var initialized = projection ? projection.initialized : false;
  var archivedSessionIds = projection ? projection.archivedSessionIds : [];
  var pinnedSessionIds = projection ? projection.pinnedSessionIds : [];
  var defaultWorkspaceId = projection ? projection.defaultWorkspaceId : null;
  var workspaceIds = projection ? projection.workspaceIds : [];
  var workspaces = projection ? projection.workspaces : Object.create(null);
  var hasPendingMutation = projection ? projection.hasPendingMutation : false;
  // Production uses validated DSHM_PUBLIC_DOWNLOAD evidence, not host-ready credentials
  // or a pathname guessed from the registry. Compare physical directory spellings.
  var reportedDefault = paths.hostReady && paths.hostReady.workspace;
  var hostDefaultWorkspacePath = await canonicalWorkspaceDirectory(reportedDefault || paths.workspaceRoot);
  var defaultRecord = defaultWorkspaceId && workspaces[defaultWorkspaceId];
  var defaultRecordPath = defaultRecord ? await canonicalWorkspaceDirectory(defaultRecord.path) : null;
  var assessmentWorkspaces = workspaces;
  if (defaultRecord) {
    assessmentWorkspaces = Object.assign(Object.create(null), workspaces);
    assessmentWorkspaces[defaultWorkspaceId] = Object.assign({}, defaultRecord, { path: defaultRecordPath });
  }
  var registryErrors = Array.isArray(registryRead.errors) ? registryRead.errors : [];
  var targetKnown = registryReadKnown && sessionScanKnown && sessionStrictErrors.length === 0;
  var unknownReason = "";
  if (!registryReadKnown) unknownReason = "无法核实 workspace.json（fail closed）：" + registryErrors.slice(0, 6).join("；");
  else if (!sessionScanKnown) unknownReason = "会话目录无法完整盘点（fail closed），拒绝按全新实例处理";
  else if (sessionStrictErrors.length > 0) unknownReason = "会话目录存在无法识别、不支持或读取失败的工件（" + sessionStrictErrors.length + " 项，fail closed）";
  var assessment = fmt.assessFreshTarget({
    workspaceJsonExists: registryRead.exists,
    initialized: initialized,
    workspaceIds: workspaceIds,
    defaultWorkspaceId: defaultWorkspaceId,
    archivedSessionIds: archivedSessionIds,
    pinnedSessionIds: pinnedSessionIds,
    storedSessionCount: sessionScan.artifacts.length,
    hostDefaultWorkspacePath: hostDefaultWorkspacePath,
    hasPendingMutation: hasPendingMutation,
    workspaces: assessmentWorkspaces,
    targetKnown: targetKnown,
    unknownReason: unknownReason,
    registryReadKnown: registryReadKnown,
    registryValid: registryRead.schemaValid,
    registryErrors: registryErrors,
    environmentCount: projection ? projection.environmentCount : 0,
    hasExtraTables: projection ? projection.hasExtraTables : false,
    sessionScanKnown: sessionScanKnown,
    sessionStrictErrors: sessionStrictErrors.length,
  });
  // r19.10：profile/package.json、.dshm-plugin-rows.yml、profile/home patch 与
  // 当前救援插件/核心组件的身份也进入预览指纹；任何变化都使旧预览失效。
  var pluginTargetState = await readPluginTargetState(paths);
  var pluginTargetFingerprint = pluginTargetFingerprintOf(pluginTargetState);
  var fingerprint = {
    workspaceRegistrySha256: registryRead.sha256 || null,
    workspaceJsonExists: registryRead.exists === true,
    workspaceRegistryVersion: projection ? projection.version : null,
    hostDefaultWorkspacePath: hostDefaultWorkspacePath,
    defaultWorkspaceRealPath: defaultRecordPath,
    sessionIds: sessionScan.artifacts.map(function (item) { return item.id; }).sort(),
    workspaceIds: workspaceIds.slice().sort(),
    defaultWorkspaceId: defaultWorkspaceId,
    archivedSessionIds: archivedSessionIds.slice().sort(),
    pinnedSessionIds: pinnedSessionIds.slice().sort(),
    pluginTarget: pluginTargetFingerprint,
  };
  return {
    sessionScan: sessionScan,
    registryRead: registryRead,
    initialized: initialized,
    archivedSessionIds: archivedSessionIds,
    pinnedSessionIds: pinnedSessionIds,
    defaultWorkspaceId: defaultWorkspaceId,
    workspaceIds: workspaceIds,
    workspaces: workspaces,
    workspaceCount: Object.keys(workspaces).length,
    hostDefaultWorkspacePath: hostDefaultWorkspacePath,
    hasPendingMutation: hasPendingMutation,
    targetKnown: targetKnown,
    registryValid: registryRead.schemaValid,
    fresh: assessment.fresh,
    freshIndeterminate: assessment.indeterminate === true,
    freshReasons: assessment.reasons,
    targetFingerprint: fingerprint,
    pluginTargetState: pluginTargetState,
    pluginTargetFingerprint: pluginTargetFingerprint,
  };
}

function fingerprintEqual(a, b) {
  try {
    return JSON.stringify(a) === JSON.stringify(b);
  } catch (_) {
    return false;
  }
}

function readVerifiedRegistryProjection(bytes, declaration) {
  if (util.sha256Buffer(bytes) !== declaration.sha256) {
    throw util.errorWithCode("BACKUP_INTEGRITY_FAILED", "备份内 workspace.json 原始字节 SHA-256 与清单不一致", 422);
  }
  var parsed = util.parseWorkspaceRegistryBytes(bytes);
  if (!parsed.jsonParsed) throw util.errorWithCode("RESTORE_REGISTRY_INVALID", parsed.errors.join("；"), 422);
  var projection = fmt.projectWorkspaceRegistry(parsed.registry);
  if (!projection.ok) {
    throw util.errorWithCode("RESTORE_REGISTRY_INVALID", "备份内 workspace.json 结构无法安全确认：" + projection.errors.slice(0, 6).join("；"), 422);
  }
  return { registry: parsed.registry, projection: projection };
}

function restoreWorkspaceVersions(source, target, registryVersion) {
  var sourceVersions = source;
  var comparisonTarget = target;
  var note = "";
  var v2 = fmt.WORKSPACE_DOMAIN_VERSION;
  var v3 = fmt.ENVIRONMENT_WORKSPACE_DOMAIN_VERSION;
  var sameCore = fmt.isKnownVersion(source.coreVersion) && source.coreVersion === target.coreVersion &&
    fmt.isKnownVersion(source.upstreamDshVersion) && source.upstreamDshVersion === target.upstreamDshVersion;
  if (registryVersion != null && registryVersion !== source.workspaceDomainVersion) {
    // Older writers hard-coded v2 in the manifest even when the SHA-verified payload
    // was v3. Recover only that exact case on the same known v3 core/upstream; never
    // modify the original manifest or use it to pass a cross-core format mismatch.
    if (!(sameCore && source.workspaceDomainVersion === v2 && registryVersion === v3 && target.workspaceDomainVersion === v3)) {
      throw util.errorWithCode("BACKUP_FORMAT_INCOMPATIBLE", "备份内 workspace.json 版本与备份清单声明不一致，拒绝恢复", 422);
    }
    sourceVersions = Object.assign({}, source, { workspaceDomainVersion: registryVersion });
    note = "旧备份清单标注工作区 v2；已按原始 SHA-256 核验实际 v3 注册表，仅允许此已确认同版本恢复。";
  } else if (sameCore && source.workspaceDomainVersion === v2 && target.workspaceDomainVersion === v3) {
    // The inspected v3 workspace service opens and migrates v2 on next boot.
    // Preserve the backed-up unit.version; do not treat unequal formats as
    // compatible for cross-core restores.
    comparisonTarget = Object.assign({}, target, { workspaceDomainVersion: v2 });
    note = "此同版本 Host 可读取旧工作区 v2；保留其单元版本，由上游冷启动时迁移。";
  }
  var comparison = fmt.describeVersionComparison(sourceVersions, comparisonTarget);
  if (note) comparison.warnings.push(note);
  return { source: sourceVersions, comparison: comparison };
}

function freshTargetFailure(target) {
  return (target.freshIndeterminate ? "无法安全判定目标实例为全新" : "目标实例不是全新实例") +
    "（" + target.freshReasons.slice(0, 8).join("；") + "）。禁止覆盖已有数据。";
}

function workspaceScopeOf(value) {
  return value.workspaceScope === undefined ? "included" : value.workspaceScope;
}

// 仅筛选恢复工作区文件的计划。清单校验和 ZIP 完整性校验仍使用原始声明。
function workspaceRestoreGroups(manifest) {
  return workspaceScopeOf(manifest) === "included" && Array.isArray(manifest.contents.workspaceFiles)
    ? manifest.contents.workspaceFiles : [];
}

/**
 * 只读检查恢复冲突（预览与执行前重新检查共用）：
 *   - 同 id 会话已存在；
 *   - 会话/工作区没有目标映射；
 *   - 目标工作区文件已存在且内容不同；
 *   - 目标工作区文件目标越界。
 */
async function collectRestoreConflicts(runtime, manifest, mapping, target, skipLockEntries) {
  var conflicts = [];
  var skippedSessions = [];
  var sessions = Array.isArray(manifest.contents.sessions) ? manifest.contents.sessions : [];
  var existingSessionIds = {};
  for (var ex = 0; ex < target.sessionScan.artifacts.length; ex += 1) {
    existingSessionIds[target.sessionScan.artifacts[ex].id] = true;
  }
  for (var ss = 0; ss < sessions.length; ss += 1) {
    var session = sessions[ss];
    if (!session.complete) {
      skippedSessions.push({ id: session.id, reason: session.incompleteReason || "备份时不完整" });
      continue;
    }
    if (existingSessionIds[session.id]) conflicts.push("目标实例已存在会话：" + session.id);
    if (mappingLookup(mapping, session.cwd) === null) conflicts.push("会话无目标工作区映射：" + session.id + "（" + session.cwd + "）");
  }
  var workspaceFiles = workspaceRestoreGroups(manifest);
  for (var wf = 0; wf < workspaceFiles.length; wf += 1) {
    var group = workspaceFiles[wf];
    var groupTarget = mappingLookup(mapping, group.workspacePath);
    if (groupTarget === null) {
      conflicts.push("工作区文件没有目标映射：" + group.workspacePath);
      continue;
    }
    for (var f = 0; f < group.files.length; f += 1) {
      var fileDecl = group.files[f];
      if (skipLockEntries && skipLockEntries[fileDecl.entry]) continue;
      var targetFile = join(groupTarget, fileDecl.rel);
      if (!util.isInsidePath(groupTarget, targetFile)) {
        conflicts.push("工作区文件目标越界：" + fileDecl.rel);
        continue;
      }
      if (await util.pathExists(targetFile)) {
        try {
          var targetSha = await util.sha256File(targetFile);
          if (targetSha !== fileDecl.sha256) conflicts.push("目标文件已存在且内容不同：" + targetFile);
        } catch (error) {
          conflicts.push("目标文件检查失败：" + targetFile + "：" + util.errText(error));
        }
      }
    }
  }
  return { conflicts: conflicts, skippedSessions: skippedSessions };
}

async function canReuseExistingDir(dirPath) {
  try {
    var info = await stat(dirPath);
    if (!info.isDirectory()) return false;
    await access(dirPath, 0o2 /* W_OK */);
    return true;
  } catch (_) {
    return false;
  }
}

async function buildTargetMapping(paths, sourcePaths) {
  var used = [];
  var resolved = {};
  var warnings = [];
  for (var i = 0; i < sourcePaths.length; i += 1) {
    var source = sourcePaths[i];
    var target = null;
    if (util.isAllowedDownloadTarget(paths, source)) {
      var reusable = await canReuseExistingDir(source);
      if (reusable) {
        target = { path: source, mode: "keep", reason: "目标机原工作区目录已存在且可写，按原路径恢复" };
      }
    }
    if (!target) {
      var fallback = fmt.fallbackRestorePath(source, paths.restoreFallbackBase, used);
      if (!fallback) {
        throw util.errorWithCode("RESTORE_MAPPING_FAILED", "无法为工作区计算恢复路径：" + source, 500);
      }
      target = {
        path: fallback,
        mode: "remap",
        reason: "目标机原路径不可复用，重映射到默认工作区内的恢复目录",
      };
      warnings.push("工作区路径重映射：" + source + " → " + fallback);
    }
    used.push(target.path);
    resolved[source] = target;
  }
  var mappingResult = fmt.buildRestoreMapping(sourcePaths, function (sourcePath) {
    return resolved[sourcePath] || null;
  });
  if (!mappingResult.ok) throw util.errorWithCode("RESTORE_MAPPING_FAILED", "恢复路径映射校验失败：" + mappingResult.errors.join(","), 500);
  return { mapping: mappingResult.mapping, warnings: warnings };
}

function mappingLookup(mapping, sourcePath) {
  var exact = fmt.mappingIndex(mapping)[sourcePath];
  if (exact !== undefined) return exact;
  return fmt.remapPathByPrefix(sourcePath, mapping);
}

// ── r19.9：会话标题索引（session_projcache）与插件 payload 预检/风险分析 ──────
//
// 标题真实来源（当前核心 0.3.0-rc.2+dshm.40 源码只读核对）：
//   · 会话日志中的 `session/title` 事件是标题的唯一权威来源
//     （@deepseek-ai/dsh-session-title/src/index.ts：foldSessionTitle 取最后一条事件；
//      title projection 以 last-wins 折叠，wire 值就是 title 字符串）；
//   · 侧边栏列表由 @deepseek-ai/dsh-api-session-controller/src/list.ts 冷读取
//     @deepseek-ai/dsh-session-projection-cache 的持久投影缓存（domain
//     `session_projcache`，per-record 文档 `<DSH_HOME>/storages/session_projcache/sessions/<id>.json`，
//     文档格式 `{version:7, record:{identity:{formatVersion,createdAt,cwd,isSeeded,inheritedEventCount},rows:{title:{ver:1,seq,val}}}}`）；
//   · 缓存缺失时冷列表 title 为 null，侧边栏按上游本地化显示“未命名”，点开会话后才由
//     日志重放补写缓存。恢复阶段因此必须从已恢复会话日志按上游规则重建 title 缓存行。
//
// 插件禁用真实契约：
//   · profile 安装的 bundle 只有出现在 `<profile>/package.json` 的 `dsh.profile.bundles` 中才会
//     贡献 patch 层并被 loader 加载（@deepseek-ai/dsh-app-boot/src/profile.ts 与
//     dsh-plugin-manager/src/index.ts:selectBundle）；
//   · 因此恢复的插件包只登记 dependencies/node_modules，不加入 bundles，也不新增任何
//     启用行，即在冷重启 loader 可见之前保持关闭；用户之后可用上游插件页逐个启用。

export function buildSessionTitleCacheRecord(header, eventLines) {
  if (!header || typeof header !== "object") throw util.errorWithCode("RESTORE_TITLE_METADATA_INVALID", "会话 header 非法，无法重建标题索引", 422);
  if (!Array.isArray(eventLines)) throw util.errorWithCode("RESTORE_TITLE_METADATA_INVALID", "缺少会话事件行，无法重建标题索引", 422);
  var title = null;
  var titleSeq = null;
  var inheritedEventCount = null;
  for (var i = 0; i < eventLines.length; i += 1) {
    var event = null;
    try { event = JSON.parse(eventLines[i]); } catch (_) {
      throw util.errorWithCode("RESTORE_TITLE_METADATA_INVALID", "会话事件 JSON 损坏，无法重建标题索引", 422);
    }
    if (!event || typeof event !== "object" || Array.isArray(event)) {
      throw util.errorWithCode("RESTORE_TITLE_METADATA_INVALID", "会话事件结构非法，无法重建标题索引", 422);
    }
    var seq = Number.isSafeInteger(event.seq) && event.seq >= 0 ? event.seq : i;
    if (event.type === "session/end-seed" && event.data && event.data.inherited === true) inheritedEventCount = seq;
    if (event.type === "session/title") {
      if (!event.data || typeof event.data !== "object" || typeof event.data.title !== "string" || event.data.title.length === 0) {
        throw util.errorWithCode("RESTORE_TITLE_METADATA_INVALID", "session/title 事件缺少有效标题文本（第 " + (i + 1) + " 条事件），拒绝伪造", 422);
      }
      title = event.data.title;
      titleSeq = seq;
    }
  }
  if (header.isSeeded === true) {
    if (inheritedEventCount === null) {
      throw util.errorWithCode("RESTORE_TITLE_METADATA_INVALID", "seeded 会话缺少最终 session/end-seed 标记，无法建立标题缓存身份", 422);
    }
  } else {
    inheritedEventCount = 0;
  }
  var identity = {
    formatVersion: header.version,
    createdAt: header.createdAt,
    isSeeded: header.isSeeded === true,
    inheritedEventCount: inheritedEventCount,
  };
  if (typeof header.cwd === "string" && header.cwd.length > 0) identity.cwd = header.cwd;
  var rows = {};
  if (title !== null) {
    rows.title = { ver: fmt.TITLE_CACHE_ROW_VERSION, seq: titleSeq, val: title };
  }
  return {
    ok: true,
    record: { identity: identity, rows: rows },
    title: title,
    titleSeq: titleSeq,
    inheritedEventCount: inheritedEventCount,
    hasTitle: title !== null,
  };
}

// ── SemVer 兼容判断（对齐上游 node-semver 7.8.6，includePrerelease: true）────────
// 上游 dsh-app-boot/src/plugin-compatibility.ts 使用：
//   semver.satisfies(runtimeVersion, range, { includePrerelease: true })
// 这里不引入第三方依赖，按 node-semver 7.8.6 的 Range 规则实现范围解析与比较：
//   · 精确/比较运算符；^、~、~>；x/X/* 与部分版本；空格 AND；||；连字符范围；
//   · 预发布版本直接参与比较（includePrerelease: true），不做“仅同 core 才允许 prerelease”过滤；
//   · 核心版本字段 major/minor/patch 统一要求为非负安全整数（<= Number.MAX_SAFE_INTEGER）；
//     x/^/~ 范围展开需要 +1 时，递增后的值也必须是安全整数，否则整个范围无效；
//   · 预发布标识沿用上游规则：数字标识超过安全整数时仍作为合法标识参与比较（不按核心字段处理）；
//   · 无效/空范围、无效版本返回 ok:false，由调用方按元数据异常处理，不能静默当兼容。
var SEMVER_MAX_SAFE_INTEGER = 9007199254740991;

function parseSemverCoreNumber(text) {
  if (typeof text !== "string" || !/^(0|[1-9]\d*)$/.test(text)) return null;
  var value = Number(text);
  if (!Number.isSafeInteger(value) || value < 0 || value > SEMVER_MAX_SAFE_INTEGER) return null;
  return value;
}

// 范围展开的 +1 边界：9007199254740991 再 +1 会变成非安全整数，必须判非法。
function semverNextCoreNumber(value) {
  if (!Number.isSafeInteger(value) || value < 0 || value >= SEMVER_MAX_SAFE_INTEGER) return null;
  var next = value + 1;
  if (!Number.isSafeInteger(next) || next <= value) return null;
  return next;
}

function semverIncrementError(token) {
  return { ok: false, reason: "范围展开递增超出安全整数边界：" + token };
}

function parseSemverVersion(value) {
  if (typeof value !== "string") return null;
  // 上游 SemVer 构造器先检查原始版本字符串长度（MAX_LENGTH = 256，trim 前）。
  if (value.length > 256) return null;
  var raw = value.trim();
  if (!raw) return null;
  var m = /^v?(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?$/.exec(raw);
  if (!m) return null;
  // 与上游 SemVer 构造器一致：major/minor/patch 必须 <= MAX_SAFE_INTEGER；
  // 但这里在转换后立刻检查 Number.isSafeInteger()，避免 9007199254740992 等被舍入后继续比较。
  var major = parseSemverCoreNumber(m[1]);
  if (major === null) return null;
  var minor = parseSemverCoreNumber(m[2]);
  if (minor === null) return null;
  var patch = parseSemverCoreNumber(m[3]);
  if (patch === null) return null;
  var prerelease = [];
  if (m[4]) {
    var parts = m[4].split(".");
    for (var i = 0; i < parts.length; i += 1) {
      if (/^\d+$/.test(parts[i])) {
        if (parts[i].length > 1 && parts[i].charAt(0) === "0") return null;
        // 上游只把 < MAX_SAFE_INTEGER 的数字标识转成 number；>= MAX_SAFE_INTEGER 保留字符串，
        // 比较时再按数值比较。这里统一保留数值以便比较；对 >2^53 的舍入/Infinity 行为与上游一致。
        prerelease.push({ numeric: true, value: Number(parts[i]) });
      } else {
        prerelease.push({ numeric: false, value: parts[i] });
      }
    }
  }
  return { major: major, minor: minor, patch: patch, prerelease: prerelease };
}

function compareSemverParsed(a, b) {
  for (var i = 0; i < 3; i += 1) {
    var key = i === 0 ? "major" : i === 1 ? "minor" : "patch";
    if (a[key] !== b[key]) return a[key] < b[key] ? -1 : 1;
  }
  var ap = a.prerelease || [];
  var bp = b.prerelease || [];
  if (ap.length === 0 && bp.length === 0) return 0;
  if (ap.length === 0) return 1;
  if (bp.length === 0) return -1;
  var len = Math.min(ap.length, bp.length);
  for (var j = 0; j < len; j += 1) {
    var x = ap[j];
    var y = bp[j];
    if (x.numeric && y.numeric) {
      if (x.value !== y.value) return x.value < y.value ? -1 : 1;
    } else if (x.numeric !== y.numeric) {
      return x.numeric ? -1 : 1;
    } else if (x.value !== y.value) {
      return x.value < y.value ? -1 : 1;
    }
  }
  if (ap.length === bp.length) return 0;
  return ap.length < bp.length ? -1 : 1;
}

function semverComparator(op, version) {
  return { op: op, version: version };
}

function isSemverX(value) {
  return value === undefined || value === null || value === "" || value === "*" || value === "x" || value === "X";
}

function parseSemverPartial(raw) {
  if (typeof raw !== "string") return null;
  var text = raw.trim();
  if (!text) return null;
  var m = /^v?(0|[1-9]\d*|x|X|\*)(?:\.(0|[1-9]\d*|x|X|\*))?(?:\.(0|[1-9]\d*|x|X|\*))?(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?$/.exec(text);
  if (!m) return null;
  var xM = isSemverX(m[1]);
  var xm = xM || isSemverX(m[2]);
  var xp = xm || isSemverX(m[3]);
  if (m[2] !== undefined && xM && !isSemverX(m[2])) return null;
  if (m[3] !== undefined && xm && !isSemverX(m[3])) return null;
  if (m[4] && (xM || xm || xp)) return null;
  // 与上游 SemVer MAX_LENGTH=256 对齐：完整版本（无 x）的预发布/核心部分超长时，
  // 构造比较器会失败；build metadata 在上游 Range 解析前已全局剥离，不计入长度。
  // x 范围会忽略 prerelease 并展开为短比较器，故不在此处按原始长度拒绝。
  if (!xM && !xm && !xp) {
    var plusIndex = text.indexOf("+");
    var fullText = plusIndex === -1 ? text : text.slice(0, plusIndex);
    if (fullText.length > 256) return null;
  }
  // 与 parseSemverVersion 使用同一安全整数契约；不能因 x 顺序或通配而把超安全核心字段当合法。
  var major = xM ? null : parseSemverCoreNumber(m[1]);
  if (!xM && major === null) return null;
  var minor = xm ? null : parseSemverCoreNumber(m[2]);
  if (!xm && minor === null) return null;
  var patch = xp ? null : parseSemverCoreNumber(m[3]);
  if (!xp && patch === null) return null;
  var prerelease = null;
  if (m[4]) {
    var parts = m[4].split(".");
    prerelease = [];
    for (var i = 0; i < parts.length; i += 1) {
      if (/^\d+$/.test(parts[i])) {
        if (parts[i].length > 1 && parts[i].charAt(0) === "0") return null;
        prerelease.push({ numeric: true, value: Number(parts[i]) });
      } else {
        prerelease.push({ numeric: false, value: parts[i] });
      }
    }
  }
  return {
    major: major,
    minor: minor,
    patch: patch,
    prerelease: prerelease,
    xM: xM,
    xm: xm,
    xp: xp,
  };
}

function semverWithPre(major, minor, patch, prerelease) {
  return { major: major, minor: minor, patch: patch, prerelease: prerelease || [] };
}

var SEMVER_ZERO_PRERELEASE = [{ numeric: true, value: 0 }];

function semverLowerWithZero(major, minor, patch) {
  return semverWithPre(major, minor, patch, [{ numeric: true, value: 0 }]);
}

// 将一个范围 token（不带空格）展开为基本比较器列表；op 为 =/>=/<=/>/<。
function expandSemverToken(token) {
  var op = "=";
  var raw = token;
  if (token.indexOf("~>") === 0) { op = "~"; raw = token.slice(2); }
  else if (token.indexOf(">=") === 0) { op = ">="; raw = token.slice(2); }
  else if (token.indexOf("<=") === 0) { op = "<="; raw = token.slice(2); }
  else if (token.indexOf(">") === 0) { op = ">"; raw = token.slice(1); }
  else if (token.indexOf("<") === 0) { op = "<"; raw = token.slice(1); }
  else if (token.indexOf("^") === 0) { op = "^"; raw = token.slice(1); }
  else if (token.indexOf("~") === 0) { op = "~"; raw = token.slice(1); }
  else if (token.indexOf("=") === 0) { op = "="; raw = token.slice(1); }
  if (raw === "" || /\s/.test(raw)) return { ok: false, reason: "缺少版本或包含空白：" + token };
  var p = parseSemverPartial(raw);
  if (!p) return { ok: false, reason: "无法解析版本/通配符：" + token };
  var comps = [];
  if (op === "^") {
    if (p.xM) return { ok: true, comparators: [] };
    if (p.xm) {
      var caretXMNext = semverNextCoreNumber(p.major);
      if (caretXMNext === null) return semverIncrementError(token);
      comps.push(semverComparator(">=", semverLowerWithZero(p.major, 0, 0)));
      comps.push(semverComparator("<", semverLowerWithZero(caretXMNext, 0, 0)));
    } else if (p.xp) {
      if (p.major === 0) {
        var caretXPNextMinor = semverNextCoreNumber(p.minor);
        if (caretXPNextMinor === null) return semverIncrementError(token);
        comps.push(semverComparator(">=", semverLowerWithZero(0, p.minor, 0)));
        comps.push(semverComparator("<", semverLowerWithZero(0, caretXPNextMinor, 0)));
      } else {
        var caretXPNextMajor = semverNextCoreNumber(p.major);
        if (caretXPNextMajor === null) return semverIncrementError(token);
        comps.push(semverComparator(">=", semverLowerWithZero(p.major, p.minor, 0)));
        comps.push(semverComparator("<", semverLowerWithZero(caretXPNextMajor, 0, 0)));
      }
    } else {
      comps.push(semverComparator(">=", semverWithPre(p.major, p.minor, p.patch, p.prerelease || [])));
      if (p.major === 0) {
        if (p.minor === 0) {
          var caretNextPatch = semverNextCoreNumber(p.patch);
          if (caretNextPatch === null) return semverIncrementError(token);
          comps.push(semverComparator("<", semverLowerWithZero(0, 0, caretNextPatch)));
        } else {
          var caretNextMinor = semverNextCoreNumber(p.minor);
          if (caretNextMinor === null) return semverIncrementError(token);
          comps.push(semverComparator("<", semverLowerWithZero(0, caretNextMinor, 0)));
        }
      } else {
        var caretNextMajor = semverNextCoreNumber(p.major);
        if (caretNextMajor === null) return semverIncrementError(token);
        comps.push(semverComparator("<", semverLowerWithZero(caretNextMajor, 0, 0)));
      }
    }
    return { ok: true, comparators: comps };
  }
  if (op === "~") {
    if (p.xM) return { ok: true, comparators: [] };
    if (p.xm) {
      var tildeXMNext = semverNextCoreNumber(p.major);
      if (tildeXMNext === null) return semverIncrementError(token);
      comps.push(semverComparator(">=", semverLowerWithZero(p.major, 0, 0)));
      comps.push(semverComparator("<", semverLowerWithZero(tildeXMNext, 0, 0)));
    } else {
      var tildeNextMinor = semverNextCoreNumber(p.minor);
      if (tildeNextMinor === null) return semverIncrementError(token);
      if (p.xp) comps.push(semverComparator(">=", semverLowerWithZero(p.major, p.minor, 0)));
      else if (p.prerelease) comps.push(semverComparator(">=", semverWithPre(p.major, p.minor, p.patch, p.prerelease)));
      else comps.push(semverComparator(">=", semverWithPre(p.major, p.minor, p.patch, [])));
      comps.push(semverComparator("<", semverLowerWithZero(p.major, tildeNextMinor, 0)));
    }
    return { ok: true, comparators: comps };
  }
  var anyX = p.xp;
  if (p.xM) {
    if (op === ">" || op === "<") {
      comps.push(semverComparator("<", semverLowerWithZero(0, 0, 0)));
      return { ok: true, comparators: comps };
    }
    return { ok: true, comparators: [] };
  }
  if (anyX && op !== "=") {
    var major = p.major;
    var m = p.xm ? 0 : p.minor;
    if (op === ">" || op === "<=") {
      if (p.xm) {
        var xRangeNextMajor = semverNextCoreNumber(p.major);
        if (xRangeNextMajor === null) return semverIncrementError(token);
        major = xRangeNextMajor;
        m = 0;
      } else {
        var xRangeNextMinor = semverNextCoreNumber(p.minor);
        if (xRangeNextMinor === null) return semverIncrementError(token);
        m = xRangeNextMinor;
      }
      comps.push(semverComparator(op === ">" ? ">=" : "<", semverLowerWithZero(major, m, 0)));
    } else if (op === "<") {
      comps.push(semverComparator("<", semverLowerWithZero(major, p.xm ? 0 : p.minor, 0)));
    } else if (op === ">=") {
      comps.push(semverComparator(">=", semverLowerWithZero(major, p.xm ? 0 : p.minor, 0)));
    } else {
      return { ok: false, reason: "不支持的通配范围运算符：" + token };
    }
    return { ok: true, comparators: comps };
  }
  if (p.xm) {
    var xRangeXMNext = semverNextCoreNumber(p.major);
    if (xRangeXMNext === null) return semverIncrementError(token);
    comps.push(semverComparator(">=", semverLowerWithZero(p.major, 0, 0)));
    comps.push(semverComparator("<", semverLowerWithZero(xRangeXMNext, 0, 0)));
    return { ok: true, comparators: comps };
  }
  if (p.xp) {
    var xRangeXPNext = semverNextCoreNumber(p.minor);
    if (xRangeXPNext === null) return semverIncrementError(token);
    comps.push(semverComparator(">=", semverLowerWithZero(p.major, p.minor, 0)));
    comps.push(semverComparator("<", semverLowerWithZero(p.major, xRangeXPNext, 0)));
    return { ok: true, comparators: comps };
  }
  // 完整版本：保留预发布标识；= 为精确比较，其余为原始比较。
  comps.push(semverComparator(op, semverWithPre(p.major, p.minor, p.patch, p.prerelease || [])));
  return { ok: true, comparators: comps };
}

function expandSemverHyphen(leftRaw, rightRaw) {
  var left = parseSemverPartial(leftRaw);
  var right = parseSemverPartial(rightRaw);
  if (!left || !right) return { ok: false, reason: "连字符范围无法解析：" + leftRaw + " - " + rightRaw };
  var comps = [];
  if (!left.xM) {
    if (left.xm) comps.push(semverComparator(">=", semverLowerWithZero(left.major, 0, 0)));
    else if (left.xp) comps.push(semverComparator(">=", semverLowerWithZero(left.major, left.minor, 0)));
    else if (left.prerelease) comps.push(semverComparator(">=", semverWithPre(left.major, left.minor, left.patch, left.prerelease)));
    else comps.push(semverComparator(">=", semverLowerWithZero(left.major, left.minor, left.patch)));
  }
  if (!right.xM) {
    if (right.xm) {
      var hyphenNextMajor = semverNextCoreNumber(right.major);
      if (hyphenNextMajor === null) return { ok: false, reason: "连字符范围展开递增超出安全整数边界：" + leftRaw + " - " + rightRaw };
      comps.push(semverComparator("<", semverLowerWithZero(hyphenNextMajor, 0, 0)));
    } else if (right.xp) {
      var hyphenNextMinor = semverNextCoreNumber(right.minor);
      if (hyphenNextMinor === null) return { ok: false, reason: "连字符范围展开递增超出安全整数边界：" + leftRaw + " - " + rightRaw };
      comps.push(semverComparator("<", semverLowerWithZero(right.major, hyphenNextMinor, 0)));
    } else if (right.prerelease) {
      comps.push(semverComparator("<=", semverWithPre(right.major, right.minor, right.patch, right.prerelease)));
    } else {
      var hyphenNextPatch = semverNextCoreNumber(right.patch);
      if (hyphenNextPatch === null) return { ok: false, reason: "连字符范围展开递增超出安全整数边界：" + leftRaw + " - " + rightRaw };
      comps.push(semverComparator("<", semverLowerWithZero(right.major, right.minor, hyphenNextPatch)));
    }
  }
  return { ok: true, comparators: comps };
}

function parseSemverRange(range) {
  if (typeof range !== "string") return { ok: false, reason: "范围不是字符串" };
  var text = range.trim();
  if (!text) return { ok: false, reason: "范围为空" };
  var rawClauses = text.split("||");
  var clauses = [];
  var hasEmptyClause = false;
  for (var ci = 0; ci < rawClauses.length; ci += 1) {
    var clause = rawClauses[ci].trim();
    if (!clause) {
      // 上游 node-semver 7.8.6 把空 || 分支解析为 ANY（*）；只要其他非空分支都合法，
      // 整个范围就是 *。任何非空分支非法时整个范围仍非法。
      hasEmptyClause = true;
      clauses.push([]);
      continue;
    }
    var hyphen = /^(\S+)\s+-\s+(\S+)$/.exec(clause);
    if (hyphen) {
      var h = expandSemverHyphen(hyphen[1], hyphen[2]);
      if (!h.ok) return h;
      clauses.push(h.comparators);
      continue;
    }
    var rawTokens = clause.split(/\s+/);
    var tokens = [];
    for (var ti = 0; ti < rawTokens.length; ti += 1) {
      var tok = rawTokens[ti];
      if (/^(>=|<=|>|<|=|\^|~|~>)$/.test(tok)) {
        // 上游 7.8.6：单独 ^ / ~ / ~>（包括尾部仅空格）是非法范围；只有后面跟版本/通配符
        // （如 "^ 1.2.3"、"^ *"）才由 trim 规约成合法范围。
        if (ti + 1 >= rawTokens.length) return { ok: false, reason: "运算符缺少版本：" + tok };
        tokens.push(tok + rawTokens[ti + 1]);
        ti += 1;
      } else {
        tokens.push(tok);
      }
    }
    var comps = [];
    for (var tj = 0; tj < tokens.length; tj += 1) {
      var expanded = expandSemverToken(tokens[tj]);
      if (!expanded.ok) return expanded;
      for (var ck = 0; ck < expanded.comparators.length; ck += 1) comps.push(expanded.comparators[ck]);
    }
    clauses.push(comps);
  }
  if (hasEmptyClause) return { ok: true, clauses: [[]] };
  return { ok: true, clauses: clauses };
}

function semverComparatorTest(version, comp) {
  var c = compareSemverParsed(version, comp.version);
  if (comp.op === "=") return c === 0;
  if (comp.op === ">=") return c >= 0;
  if (comp.op === "<=") return c <= 0;
  if (comp.op === ">") return c > 0;
  if (comp.op === "<") return c < 0;
  return false;
}

/**
 * 对齐 semver.satisfies(version, range, {includePrerelease:true})。
 * 返回 {ok, compatible, reason}：ok=false 表示版本/范围无效或无法解析（元数据异常），
 * 与“范围合法但当前版本不满足” (ok=true, compatible=false) 明确区分。
 */
export function evaluateSemverRange(version, range) {
  var parsedVersion = parseSemverVersion(version);
  if (!parsedVersion) return { ok: false, compatible: false, reason: "版本无法解析：" + String(version) };
  var parsedRange = parseSemverRange(range);
  if (!parsedRange.ok) return { ok: false, compatible: false, reason: parsedRange.reason || "范围无法解析" };
  for (var i = 0; i < parsedRange.clauses.length; i += 1) {
    var clause = parsedRange.clauses[i];
    var pass = true;
    for (var j = 0; j < clause.length; j += 1) {
      if (!semverComparatorTest(parsedVersion, clause[j])) { pass = false; break; }
    }
    if (pass) return { ok: true, compatible: true, reason: "" };
  }
  return { ok: true, compatible: false, reason: "" };
}

export function versionSatisfies(version, range) {
  var result = evaluateSemverRange(version, range);
  return result.ok === true && result.compatible === true;
}

const YAML_LINE = Symbol("dshmYamlLine");
const YAML_SOURCE = Symbol("dshmYamlSource");
const YAML_ORDER = Symbol("dshmYamlMountOrder");
const GROUP_NAMES = { "cordis:group": true, "@deepseek-ai/cordis-plugin-group": true };

function yamlSetMeta(obj, line, source) {
  if (obj && typeof obj === "object") {
    try { obj[YAML_LINE] = line || 0; obj[YAML_SOURCE] = source || ""; } catch (_) { /* ignore */ }
  }
  return obj;
}
function yamlLineOf(value) { return value && typeof value === "object" && typeof value[YAML_LINE] === "number" ? value[YAML_LINE] : 0; }
function yamlSourceOf(value) { return value && typeof value === "object" && typeof value[YAML_SOURCE] === "string" ? value[YAML_SOURCE] : ""; }
function yamlIsDynamic(value) { return !!(value && typeof value === "object" && value.__dshYamlDynamic === true); }
function yamlIsMapping(value) { return !!(value && typeof value === "object" && !Array.isArray(value) && value.__dshYamlDynamic !== true); }
function yamlDynamic(raw) { return { __dshYamlDynamic: true, raw: String(raw === undefined ? "" : raw) }; }
function markYamlSource(value, source, seen) {
  if (!value || typeof value !== "object" || yamlIsDynamic(value)) return;
  const visited = seen || new Set();
  if (visited.has(value)) return;
  visited.add(value);
  if (!(YAML_SOURCE in value)) { try { value[YAML_SOURCE] = source; } catch (_) { /* ignore */ } }
  if (Array.isArray(value)) { for (const item of value) markYamlSource(item, source, visited); return; }
  for (const key of Object.keys(value)) markYamlSource(value[key], source, visited);
}
function cloneYamlValue(value, seen) {
  if (value === null || typeof value !== "object") return value;
  if (yamlIsDynamic(value)) return yamlDynamic(value.raw);
  const visited = seen || new Map();
  if (visited.has(value)) return visited.get(value);
  if (Array.isArray(value)) {
    const out = [];
    visited.set(value, out);
    for (const item of value) out.push(cloneYamlValue(item, visited));
    if (YAML_LINE in value) yamlSetMeta(out, value[YAML_LINE], value[YAML_SOURCE] || "");
    return out;
  }
  const out = {};
  visited.set(value, out);
  for (const key of Object.keys(value)) out[key] = cloneYamlValue(value[key], visited);
  if (YAML_LINE in value) yamlSetMeta(out, value[YAML_LINE], value[YAML_SOURCE] || "");
  return out;
}

function yamlStripComment(raw) {
  const text = String(raw === undefined || raw === null ? "" : raw);
  let quote = null;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (quote) {
      if (quote === "'") {
        if (ch === "'") { if (text[i + 1] === "'") { i += 1; continue; } quote = null; }
      } else if (ch === "\\") i += 1;
      else if (ch === '"') quote = null;
    } else if (ch === "'" || ch === '"') quote = ch;
    else if (ch === "#" && (i === 0 || /\s/.test(text[i - 1]))) return text.slice(0, i);
  }
  return text;
}

function yamlUnescapeDouble(raw) {
  let out = "";
  for (let i = 1; i < raw.length - 1; i += 1) {
    const ch = raw[i];
    if (ch !== "\\") { out += ch; continue; }
    i += 1;
    if (i >= raw.length - 1) return null;
    const e = raw[i];
    if (e === "n") out += "\n";
    else if (e === "r") out += "\r";
    else if (e === "t") out += "\t";
    else if (e === "\\") out += "\\";
    else if (e === '"') out += '"';
    else if (e === "/") out += "/";
    else if (e === "b") out += "\b";
    else if (e === "f") out += "\f";
    else if (e === "0") out += "\0";
    else if (e === "x") {
      const hex = raw.slice(i + 1, i + 3);
      if (!/^[0-9a-fA-F]{2}$/.test(hex)) return null;
      out += String.fromCharCode(parseInt(hex, 16)); i += 2;
    } else if (e === "u") {
      const hex = raw.slice(i + 1, i + 5);
      if (!/^[0-9a-fA-F]{4}$/.test(hex)) return null;
      out += String.fromCharCode(parseInt(hex, 16)); i += 4;
    } else if (e === "U") {
      const hex = raw.slice(i + 1, i + 9);
      if (!/^[0-9a-fA-F]{8}$/.test(hex)) return null;
      out += String.fromCodePoint(parseInt(hex, 16)); i += 8;
    } else if (e === " ") out += " ";
    else return null;
  }
  return out;
}

function yamlParseQuoted(text, pos) {
  const quote = text[pos];
  if (quote === "'") {
    let i = pos + 1; let out = "";
    while (i < text.length) {
      const ch = text[i];
      if (ch === "'") {
        if (text[i + 1] === "'") { out += "'"; i += 2; continue; }
        return { ok: true, value: out, next: i + 1 };
      }
      out += ch; i += 1;
    }
    return { ok: false, reason: "单引号未闭合" };
  }
  let i = pos + 1; let escaped = false;
  while (i < text.length) {
    const ch = text[i];
    if (escaped) { escaped = false; i += 1; continue; }
    if (ch === "\\") { escaped = true; i += 1; continue; }
    if (ch === '"') {
      const raw = text.slice(pos, i + 1);
      const value = yamlUnescapeDouble(raw);
      if (value === null) return { ok: false, reason: "双引号转义无法解析" };
      return { ok: true, value, next: i + 1 };
    }
    i += 1;
  }
  return { ok: false, reason: "双引号未闭合" };
}

function yamlScalarFromPlain(text) {
  const t = String(text).trim();
  if (t === "") return "";
  if (t === "~" || /^(null|Null|NULL)$/.test(t)) return null;
  if (/^(true|True|TRUE)$/.test(t)) return true;
  if (/^(false|False|FALSE)$/.test(t)) return false;
  if (/^[-+]?(0|[1-9]\d*)(\.\d+)?$/.test(t)) return Number(t);
  return t;
}

function yamlParseFlow(text, pos, depth) {
  if (depth > 40) return { ok: false, reason: "流式结构嵌套过深" };
  const skip = () => { while (pos < text.length && /\s/.test(text[pos])) pos += 1; };
  skip();
  if (pos >= text.length) return { ok: false, reason: "流式值缺失" };
  const ch = text[pos];
  if (ch === "[" || ch === "{") {
    const isList = ch === "[";
    const close = isList ? "]" : "}";
    pos += 1;
    const items = isList ? [] : {};
    let expectItem = true;
    skip();
    if (text[pos] === close) return { ok: true, value: isList ? [] : {}, next: pos + 1 };
    while (pos < text.length) {
      skip();
      if (text[pos] === close) return { ok: true, value: items, next: pos + 1 };
      if (!isList) {
        let keyRes;
        if (text[pos] === "'" || text[pos] === '"') keyRes = yamlParseQuoted(text, pos);
        else {
          let end = pos; while (end < text.length && text[end] !== ":" && text[end] !== "," && text[end] !== close) end += 1;
          keyRes = { ok: true, value: text.slice(pos, end).trim(), next: end };
        }
        if (!keyRes.ok) return keyRes;
        pos = keyRes.next; skip();
        if (text[pos] !== ":") return { ok: false, reason: "流式映射缺少 ':'" };
        pos += 1; skip();
        const valRes = yamlParseFlow(text, pos, depth + 1);
        if (!valRes.ok) return valRes;
        items[String(keyRes.value)] = valRes.value; pos = valRes.next;
      } else {
        const valRes = yamlParseFlow(text, pos, depth + 1);
        if (!valRes.ok) return valRes;
        items.push(valRes.value); pos = valRes.next;
      }
      skip();
      if (text[pos] === ",") { pos += 1; continue; }
      if (text[pos] === close) return { ok: true, value: items, next: pos + 1 };
      return { ok: false, reason: "流式集合缺少分隔符" };
    }
    return { ok: false, reason: "流式集合未闭合" };
  }
  if (ch === "'" || ch === '"') return yamlParseQuoted(text, pos);
  if (text.startsWith("!!js", pos)) {
    const start = pos + 4;
    let end = start;
    let quote = null;
    while (end < text.length) {
      const c = text[end];
      if (quote) { if (quote === '"' && c === "\\") end += 2; else if (c === quote) { quote = null; end += 1; } else end += 1; continue; }
      if (c === "'" || c === '"') { quote = c; end += 1; continue; }
      if (c === "," || c === "]" || c === "}") break;
      end += 1;
    }
    return { ok: true, value: yamlDynamic(text.slice(start, end).trim()), next: end };
  }
  let end = pos; let quote = null; let bracket = 0;
  while (end < text.length) {
    const c = text[end];
    if (quote) { if (c === "\\") end += 2; else if (c === quote) { quote = null; end += 1; } else end += 1; continue; }
    if (c === "'" || c === '"') { quote = c; end += 1; continue; }
    if (c === "[" || c === "{") { bracket += 1; end += 1; continue; }
    if (c === "]" || c === "}") { if (bracket === 0) break; bracket -= 1; end += 1; continue; }
    if (c === "," && bracket === 0) break;
    end += 1;
  }
  return { ok: true, value: yamlScalarFromPlain(text.slice(pos, end)), next: end };
}

function yamlParseInlineValue(raw, lineIndex, source) {
  const text = String(raw === undefined || raw === null ? "" : raw).trim();
  if (text === "") return { ok: true, value: null };
  if (text.startsWith("!!js")) {
    const rest = text.slice(4).trim();
    let value = yamlDynamic(rest);
    return { ok: true, value, dynamic: true };
  }
  if (/^[!&*]/.test(text)) return { ok: true, value: yamlDynamic(text), dynamic: true };
  if (text[0] === "[" || text[0] === "{") {
    const res = yamlParseFlow(text, 0, 0);
    if (!res.ok) return res;
    let tail = text.slice(res.next).trim();
    if (tail) return { ok: false, reason: "流式值后存在多余内容：" + tail.slice(0, 24) };
    return { ok: true, value: res.value };
  }
  if (text[0] === "'" || text[0] === '"') {
    const res = yamlParseQuoted(text, 0);
    if (!res.ok) return res;
    const tail = text.slice(res.next).trim();
    if (tail) return { ok: false, reason: "引号值后存在多余内容：" + tail.slice(0, 24) };
    return { ok: true, value: res.value };
  }
  const noComment = yamlStripComment(text).trim();
  return { ok: true, value: yamlScalarFromPlain(noComment) };
}

function parseYamlDocument(text, label) {
  const sourceLabel = label || "yaml";
  const body = String(text === undefined || text === null ? "" : text).replace(/^\uFEFF/, "");
  if (body.indexOf("\u0000") !== -1) return { ok: false, reason: sourceLabel + " 含 NUL 字节" };
  const rawLines = body.split(/\r?\n/);

  function fail(index, message) { return { ok: false, reason: sourceLabel + " 第 " + String(index + 1) + " 行：" + message }; }
  function scanLine(index) {
    const raw = rawLines[index];
    let k = 0;
    while (k < raw.length && raw[k] === " ") k += 1;
    if (raw[k] === "\t") return { error: "缩进含制表符" };
    const rest = raw.slice(k);
    const trimmed = rest.trim();
    if (trimmed === "" || trimmed.startsWith("#")) return { ignorable: true };
    const text2 = yamlStripComment(rest).trim();
    if (text2 === "") return { ignorable: true };
    return { ignorable: false, indent: k, text: text2, raw };
  }
  function nextContent(from) {
    let j = from;
    while (j < rawLines.length) {
      const s = scanLine(j);
      if (s.error) return { error: s.error, index: j };
      if (!s.ignorable) return { index: j, info: s };
      j += 1;
    }
    return null;
  }
  function splitKeyValue(content) {
    const text2 = String(content || "").trim();
    let quote = null;
    for (let i = 0; i < text2.length; i += 1) {
      const ch = text2[i];
      if (quote) {
        if (quote === "'") { if (ch === "'") { if (text2[i + 1] === "'") { i += 1; continue; } quote = null; } }
        else if (ch === "\\") i += 1;
        else if (ch === '"') quote = null;
        continue;
      }
      if (ch === "'" || ch === '"') { quote = ch; continue; }
      if (ch === ":" && (i + 1 === text2.length || /\s/.test(text2[i + 1]))) {
        let key = text2.slice(0, i).trim();
        if (!key) return { ok: false, reason: "映射键为空" };
        if (key[0] === "'" || key[0] === '"') {
          const q = yamlParseQuoted(key, 0);
          if (!q.ok) return q;
          key = String(q.value);
        }
        return { ok: true, key, rawValue: text2.slice(i + 1).trim() };
      }
    }
    return { ok: false, reason: "映射行缺少 ':'：" + text2.slice(0, 48) };
  }
  function parseBlockScalar(keyIndent, lineIndex) {
    let j = lineIndex + 1;
    const collected = [];
    while (j < rawLines.length) {
      const raw = rawLines[j];
      if (raw.trim() === "") { collected.push(""); j += 1; continue; }
      let k = 0; while (k < raw.length && raw[k] === " ") k += 1;
      if (k <= keyIndent) break;
      collected.push(raw); j += 1;
    }
    return { value: collected.join("\n"), next: j };
  }
  function parseValue(rawValue, keyIndent, lineIndex) {
    if (rawValue === "") {
      const next = nextContent(lineIndex + 1);
      if (next && next.error) return fail(next.index, next.error);
      if (next && (next.info.indent > keyIndent || (next.info.indent === keyIndent && /^-($|\s)/.test(next.info.text)))) {
        const res = parseBlock(next.index);
        return res.ok ? { ok: true, value: res.value, next: res.next } : res;
      }
      return { ok: true, value: null, next: lineIndex + 1 };
    }
    if (/^[|>][-+]?\d*$/.test(rawValue)) {
      const res = parseBlockScalar(keyIndent, lineIndex);
      return { ok: true, value: res.value, next: res.next };
    }
    const inline = yamlParseInlineValue(rawValue, lineIndex, sourceLabel);
    if (!inline.ok) return fail(lineIndex, inline.reason);
    if (inline.dynamic) {
      const next = nextContent(lineIndex + 1);
      if (next && next.error) return fail(next.index, next.error);
      if (next && next.info.indent > keyIndent) {
        // Multiline `!!js` expression: consume continuation lines as raw dynamic text.
        let j = lineIndex + 1; const parts = [String(inline.value.raw || "")];
        while (j < rawLines.length) {
          const raw = rawLines[j];
          if (raw.trim() === "") { parts.push(""); j += 1; continue; }
          let k = 0; while (k < raw.length && raw[k] === " ") k += 1;
          if (k <= keyIndent) break;
          parts.push(raw.trim()); j += 1;
        }
        return { ok: true, value: yamlDynamic(parts.join(" ").trim()), next: j };
      }
    }
    return { ok: true, value: inline.value, next: lineIndex + 1 };
  }
  function parseMapping(start, keyIndent, firstContent, firstLineNo, itemIndent, firstLineIndex) {
    const obj = {}; yamlSetMeta(obj, firstLineNo || start + 1, sourceLabel);
    let i = start;
    if (firstContent !== undefined && firstContent !== null) {
      const kv = splitKeyValue(firstContent); if (!kv.ok) return fail(firstLineIndex !== undefined ? firstLineIndex : start, kv.reason);
      const val = parseValue(kv.rawValue, keyIndent, firstLineIndex !== undefined ? firstLineIndex : start); if (val.ok === false) return val;
      obj[kv.key] = val.value; i = val.next;
    }
    while (true) {
      const next = nextContent(i); if (!next) break;
      if (next.error) return fail(next.index, next.error);
      i = next.index; const info = next.info;
      if (info.indent < keyIndent) break;
      if (info.indent > keyIndent) return fail(i, "映射缩进非法（存在未解析的嵌套块）");
      if (/^-($|\s)/.test(info.text)) return fail(i, "意外的序列项");
      const kv = splitKeyValue(info.text); if (!kv.ok) return fail(i, kv.reason);
      const val = parseValue(kv.rawValue, keyIndent, i); if (val.ok === false) return val;
      obj[kv.key] = val.value; i = val.next;
    }
    return { ok: true, value: obj, next: i };
  }
  function parseSequenceItem(index, indent) {
    const info = scanLine(index);
    const rest = info.text.slice(1);
    if (rest !== "" && !/^\s/.test(rest)) return fail(index, "短横线后缺少空白");
    const lead = /^\s*/.exec(rest)[0];
    const content = rest.slice(lead.length);
    const contentIndent = indent + 1 + lead.length;
    if (content === "") {
      const next = nextContent(index + 1);
      if (next && next.error) return fail(next.index, next.error);
      if (next && next.info.indent > indent) {
        const res = parseBlock(next.index);
        return res.ok ? { ok: true, value: res.value, next: res.next } : res;
      }
      return { ok: true, value: null, next: index + 1 };
    }
    if (!/^(!!js|[!&*]|['"\[\]{|>])/.test(content)) {
      // Inline mapping only if a colon-outside-quotes is present.
      const kv = splitKeyValue(content);
      if (kv.ok) {
        const res = parseMapping(index + 1, contentIndent, content, index + 1, indent, index);
        return res.ok ? { ok: true, value: res.value, next: res.next } : res;
      }
    }
    const inline = yamlParseInlineValue(content, index, sourceLabel);
    if (!inline.ok) return fail(index, inline.reason);
    const next = nextContent(index + 1);
    if (next && next.error) return fail(next.index, next.error);
    if (next && next.info.indent > indent) return fail(index, "序列标量值后存在多余缩进");
    return { ok: true, value: inline.value, next: index + 1 };
  }
  function parseSequence(start, indent) {
    const arr = []; let i = start;
    while (true) {
      const next = nextContent(i); if (!next) break;
      if (next.error) return fail(next.index, next.error);
      i = next.index; const info = next.info;
      if (info.indent < indent) break;
      if (info.indent > indent) return fail(i, "序列项缩进非法");
      if (!/^-($|\s)/.test(info.text)) break;
      const item = parseSequenceItem(i, indent);
      if (item.ok === false) return item;
      arr.push(item.value); i = item.next;
    }
    return { ok: true, value: arr, next: i };
  }
  function parseBlock(index) {
    const info = scanLine(index);
    if (/^-($|\s)/.test(info.text)) return parseSequence(index, info.indent);
    if (info.text[0] === "[" || info.text[0] === "{") {
      const inline = yamlParseInlineValue(info.text, index, sourceLabel);
      if (!inline.ok) return fail(index, inline.reason);
      return { ok: true, value: inline.value, next: index + 1 };
    }
    const kv = splitKeyValue(info.text); if (!kv.ok) return fail(index, kv.reason);
    return parseMapping(index, info.indent, null, index + 1, info.indent - 1, index);
  }
  const first = nextContent(0);
  if (!first) return { ok: true, value: [] };
  if (first.error) return fail(first.index, first.error);
  const res = parseBlock(first.index);
  if (res.ok === false) return res;
  const trailing = nextContent(res.next);
  if (trailing) return fail(trailing.index, "顶层内容之后存在多余内容");
  return { ok: true, value: res.value };
}

function parseTargetPatchDocument(text, label) {
  const parsed = parseYamlDocument(text, label);
  if (!parsed.ok) return parsed;
  if (!Array.isArray(parsed.value)) return { ok: false, reason: label + " 顶层不是 YAML 序列（patch 列表）" };
  for (let i = 0; i < parsed.value.length; i += 1) {
    if (!yamlIsMapping(parsed.value[i])) return { ok: false, reason: label + " 第 " + String(i + 1) + " 个 patch 不是映射" };
  }
  return parsed;
}

function entryGroupLike(entry) {
  if (!yamlIsMapping(entry)) return false;
  return entry.group === true || (typeof entry.name === "string" && GROUP_NAMES[entry.name] === true);
}
function entryGroupRawState(entry) {
  if (!yamlIsMapping(entry) || entry.group === undefined || entry.group === null) return "false";
  if (entry.group === true) return "true";
  if (entry.group === false) return "false";
  return "unknown";
}

function patchSimulatorError(message) {
  const err = new Error(message);
  err.code = "ENABLE_PATCH_UNSUPPORTED";
  return err;
}

function applyTargetPatches(patches) {
  const entries = new Map();
  const data = [];
  const unresolved = [];
  const unmounted = new Set();
  let orderCounter = 0;
  function touchOrder(entry) {
    orderCounter += 1;
    if (entry && typeof entry === "object") {
      try { entry[YAML_ORDER] = orderCounter; } catch (_) { /* ignore */ }
    }
    return orderCounter;
  }
  function assertEntryList(list, where) {
    if (!Array.isArray(list)) throw patchSimulatorError(where + "：insert/config 必须是序列");
    for (const item of list) {
      if (!yamlIsMapping(item)) throw patchSimulatorError(where + "：条目必须是映射");
    }
  }
  function mount(list) {
    for (const options of list) {
      if (!yamlIsMapping(options)) throw patchSimulatorError("mount：条目必须是映射");
      if (options.id !== undefined && options.id !== null && typeof options.id !== "string") throw patchSimulatorError("mount：条目 id 不是字符串");
      if (typeof options.id === "string" && options.id.length > 0) {
        entries.set(options.id, options);
        touchOrder(options);
      }
      if (options.group === true && Array.isArray(options.config)) mount(options.config);
    }
  }
  function unmount(list) {
    for (const options of list) {
      if (!yamlIsMapping(options)) continue;
      if (typeof options.id === "string" && options.id.length > 0) { entries.delete(options.id); unmounted.add(options.id); }
      if (options.group === true && Array.isArray(options.config)) unmount(options.config);
    }
  }
  for (let pi = 0; pi < patches.length; pi += 1) {
    const patch = patches[pi];
    if (!yamlIsMapping(patch)) throw patchSimulatorError("第 " + String(pi + 1) + " 个 patch 不是映射");
    if (patch.id !== undefined && patch.id !== null && typeof patch.id !== "string") throw patchSimulatorError("patch id 不是字符串");
    const id = typeof patch.id === "string" && patch.id.length > 0 ? patch.id : null;
    const hasInsert = Object.prototype.hasOwnProperty.call(patch, "insert") && patch.insert;
    if (hasInsert) {
      if (!Array.isArray(patch.insert)) throw patchSimulatorError("patch insert 不是序列");
      assertEntryList(patch.insert, "patch insert");
      const target = id ? entries.get(id) : undefined;
      if (id && !target) {
        // 目标不存在：上游 applyPatches 跳过整个 insert。但 r19.10 已确认用户 rows 中
        // 匹配恢复包 id/name 的行必须按“可能启用”保守处理；交给虚拟未解析行分析。
        unresolved.push({ patch, order: (orderCounter += 1), kind: "insert-missing" });
        continue;
      }
      if (target && target.group !== true) continue;
      const cloneList = cloneYamlValue(patch.insert);
      if (target) {
        if (!Array.isArray(target.config)) target.config = [];
        target.config.push(...cloneList);
      } else {
        data.push(...cloneList);
      }
      mount(cloneList);
      continue;
    }
    if (!id) continue;
    const target = entries.get(id);
    if (!target) {
      unresolved.push({ patch, order: (orderCounter += 1), kind: "override-missing" });
      continue;
    }
    if (patch.name && patch.name !== target.name) continue;
    const overrides = {};
    for (const key of Object.keys(patch)) {
      if (key === "id" || key === "insert" || key === "name") continue;
      overrides[key] = patch[key];
    }
    if (Object.prototype.hasOwnProperty.call(overrides, "config") && target.group === true && Array.isArray(target.config)) {
      unmount(target.config);
    }
    for (const key of Object.keys(overrides)) target[key] = cloneYamlValue(overrides[key]);
    touchOrder(target);
    if (Object.prototype.hasOwnProperty.call(overrides, "config") && target.group === true && Array.isArray(target.config)) {
      mount(target.config);
    }
  }
  return { data, entries, unresolved, unmounted };
}

function candidateOwnerFor(id, name, tokens) {
  const ids = typeof id === "string" && id.length > 0 ? id : "";
  const names = typeof name === "string" && name.length > 0 ? name : "";
  for (const key of Object.keys(tokens)) {
    if (ids === key || names === key || (ids && ids.startsWith(key + "/")) || (names && names.startsWith(key + "/"))) return tokens[key];
  }
  return null;
}

function analyzeMountedEnableState(data, candidates, options) {
  const tokens = candidates && candidates.tokens ? candidates.tokens : {};
  const unresolved = options && Array.isArray(options.unresolved) ? options.unresolved : [];
  const realEntries = options && options.entries instanceof Map ? options.entries : null;
  const unmountedIds = options && options.unmounted instanceof Set ? options.unmounted : null;
  const active = [];
  const uncertain = [];
  // 未解析到静态目标的 override 行：r19.10 要求“匹配恢复包 id/name 的启用行”保守拒绝。
  // 仅当行自身 id/name 命中候选时才建立虚拟行；其 config/insert 子行不作为已挂载处理
  // （上游 target 缺失时会跳过整个 patch），避免无关/未挂载配置误伤。
  const virtualList = [];
  const virtualById = new Map();
  const virtualByName = new Map();
  for (const item of unresolved) {
    const patch = item && item.patch;
    if (!yamlIsMapping(patch)) continue;
    const id = typeof patch.id === "string" && patch.id.length > 0 ? patch.id : "";
    const name = typeof patch.name === "string" ? patch.name : "";
    const key = id ? "id:" + id : name ? "name:" + name : null;
    if (!key) continue;
    // 旧子行被 config 替换移除后，后续针对旧 id 的 override 在上游会被跳过；
    // 这类已移除行不得作为“未解析匹配行”重新误判为启用。
    if (id && unmountedIds && unmountedIds.has(id)) continue;
    let virtual = id ? virtualById.get(id) : virtualByName.get("name:" + name);
    if (virtual && patch.name && virtual.name && patch.name !== virtual.name) continue;
    if (realEntries && id && realEntries.has(id)) {
      const real = realEntries.get(id);
      const realOrder = real && typeof real[YAML_ORDER] === "number" ? real[YAML_ORDER] : 0;
      if (realOrder >= (item.order || 0)) continue;
    }
    if (!virtual) {
      if (!candidateOwnerFor(id, name, tokens)) continue;
      const entry = {};
      if (id) entry.id = id;
      if (name) entry.name = name;
      if (Object.prototype.hasOwnProperty.call(patch, "disabled")) entry.disabled = patch.disabled;
      yamlSetMeta(entry, yamlLineOf(patch), yamlSourceOf(patch));
      virtual = { entry, id, name, order: item.order || 0 };
      if (id) virtualById.set(id, virtual); else virtualByName.set("name:" + name, virtual);
      virtualList.push(virtual);
    } else {
      if (patch.name && !virtual.name) { virtual.name = patch.name; virtual.entry.name = patch.name; }
      if (Object.prototype.hasOwnProperty.call(patch, "disabled")) virtual.entry.disabled = patch.disabled;
      virtual.order = item.order || virtual.order;
      yamlSetMeta(virtual.entry, yamlLineOf(patch), yamlSourceOf(patch));
    }
  }
  const effectiveData = virtualList.length ? data.concat(virtualList.map((v) => v.entry)) : data;
  function makeRecord(entry, parentState) {
    const id = typeof entry.id === "string" && entry.id.length > 0 ? entry.id : "";
    const name = typeof entry.name === "string" ? entry.name : "";
    const owner = candidateOwnerFor(id, name, tokens);
    const rec = {
      entry,
      id,
      name,
      owner,
      state: "enabled",
      dead: false,
      children: [],
      uncertainReasons: [],
      line: yamlLineOf(entry),
      source: yamlSourceOf(entry),
    };
    let own = "enabled";
    if (Object.prototype.hasOwnProperty.call(entry, "disabled")) {
      const d = entry.disabled;
      if (d === true) own = "disabled";
      else if (d === false || d === null) own = "enabled";
      else own = "unknown";
    }
    if (parentState === "disabled" || own === "disabled") rec.state = "disabled";
    else if (parentState === "unknown" || own === "unknown") rec.state = "unknown";
    else rec.state = "enabled";
    return rec;
  }
  function markDeadSubtree(rec) {
    if (!rec || rec.dead) return;
    rec.dead = true;
    for (const child of rec.children) markDeadSubtree(child);
  }
  function buildScope(list, parentState, where) {
    if (!Array.isArray(list)) return [];
    const records = [];
    const localById = new Map();
    for (const entry of list) {
      if (!yamlIsMapping(entry)) {
        uncertain.push({ owner: null, source: where, line: 0, reason: "挂载行列表含非映射条目，无法证明不会启用恢复插件" });
        continue;
      }
      const rec = makeRecord(entry, parentState);
      // Group field must be statically provable if it could change child mounting.
      const gState = entryGroupRawState(entry);
      if (gState === "unknown" && rec.state !== "disabled") {
        rec.uncertainReasons.push("group 字段不是静态布尔值，无法证明是否挂载 config 子行");
      }
      if (rec.state !== "disabled") {
        const groupLike = entryGroupLike(entry);
        if (groupLike) {
          const cfg = entry.config;
          if (cfg === undefined || cfg === null) { /* no children */ }
          else if (Array.isArray(cfg)) {
            if (gState !== "unknown") rec.children = buildScope(cfg, rec.state, (rec.source || where) + "#config");
          } else if (yamlIsDynamic(cfg)) {
            rec.uncertainReasons.push("group config 为动态表达式，无法证明其不会挂载恢复插件行");
          }
          // static non-array group config cannot be mounted as a row list
        } else {
          const cfg = entry.config;
          if (cfg !== undefined && cfg !== null) {
            if (yamlIsDynamic(cfg)) {
              rec.uncertainReasons.push("config 为动态表达式，无法证明其中 config.plugins 不会挂载恢复插件行");
            } else if (yamlIsMapping(cfg)) {
              if (Object.prototype.hasOwnProperty.call(cfg, "plugins")) {
                const pv = cfg.plugins;
                if (Array.isArray(pv)) {
                  rec.children = buildScope(pv, rec.state, (rec.source || where) + "#config.plugins");
                } else if (yamlIsDynamic(pv)) {
                  rec.uncertainReasons.push("config.plugins 为动态表达式，无法证明其不会挂载恢复插件行");
                }
              }
            }
          }
        }
      }
      if (rec.id) {
        const old = localById.get(rec.id);
        if (old) {
          markDeadSubtree(old);
          const idx = records.indexOf(old);
          if (idx !== -1) records.splice(idx, 1);
        }
        localById.set(rec.id, rec);
      }
      records.push(rec);
    }
    return records;
  }
  function evaluate(records) {
    for (const rec of records) {
      if (rec.dead) continue;
      if (rec.state === "disabled") continue;
      for (const reason of rec.uncertainReasons) {
        uncertain.push({ owner: rec.owner, id: rec.id, name: rec.name, source: rec.source || "", line: rec.line, reason });
      }
      if (rec.owner) {
        if (rec.state === "enabled") {
          active.push({ owner: rec.owner, id: rec.id, name: rec.name, source: rec.source || "", line: rec.line });
        } else {
          uncertain.push({ owner: rec.owner, id: rec.id, name: rec.name, source: rec.source || "", line: rec.line, reason: "条目或其祖先的 disabled 为动态/无法证明，不能确认默认关闭" });
        }
      }
      evaluate(rec.children);
    }
  }
  const top = buildScope(effectiveData, "enabled", "top");
  evaluate(top);
  return { active, uncertain };
}

function extractPluginPatchIdentifiers(text, pkgId) {
  const ids = []; const names = [];
  function add(list, value) { if (typeof value === "string" && value.length > 0 && list.indexOf(value) === -1) list.push(value); }
  function collectEntries(list) {
    if (!Array.isArray(list)) return;
    for (const entry of list) {
      if (!yamlIsMapping(entry)) continue;
      add(ids, entry.id); add(names, entry.name);
      const groupLike = entryGroupLike(entry);
      if (groupLike && Array.isArray(entry.config)) collectEntries(entry.config);
      if (!groupLike && yamlIsMapping(entry.config) && Array.isArray(entry.config.plugins)) collectEntries(entry.config.plugins);
    }
  }
  const parsed = parseTargetPatchDocument(text, "plugin:" + String(pkgId || ""));
  if (parsed.ok) {
    for (const patch of parsed.value) {
      if (!yamlIsMapping(patch)) continue;
      add(ids, patch.id); add(names, patch.name);
      if (Array.isArray(patch.insert)) collectEntries(patch.insert);
      if (yamlIsMapping(patch.config)) {
        add(ids, patch.config.id);
        if (Array.isArray(patch.config)) collectEntries(patch.config);
        if (Array.isArray(patch.config.plugins)) collectEntries(patch.config.plugins);
      } else if (Array.isArray(patch.config)) collectEntries(patch.config);
    }
    return { ids, names, parsed: true };
  }
  // Conservative fallback only when the plugin's own patch cannot be parsed.
  const reId = /(?:^|\n)\s*(?:-\s*)?id:\s*['"]?([A-Za-z0-9_.@\/-]+)['"]?/g;
  const reName = /(?:^|\n)\s*(?:-\s*)?name:\s*['"]?([A-Za-z0-9_.@\/-]+)['"]?/g;
  let m = null;
  while ((m = reId.exec(String(text || ""))) !== null) add(ids, m[1]);
  while ((m = reName.exec(String(text || ""))) !== null) add(names, m[1]);
  return { ids, names, parsed: false };
}

function buildEnableCandidateTokens(installablePackages, payloads, pkgMetaById, patchIdentifiers) {
  const tokens = {};
  const packageTokens = {};
  const byId = {};
  for (const p of payloads) if (p && p.id) byId[p.id] = p;
  for (const pkgId of installablePackages) {
    const payload = byId[pkgId] || {};
    const meta = pkgMetaById[pkgId] || {};
    const candidates = [pkgId, payload.name, meta.name];
    for (const c of candidates) {
      if (typeof c === "string" && c.length > 0) { tokens[c] = pkgId; packageTokens[c] = pkgId; }
    }
    const ident = patchIdentifiers && patchIdentifiers[pkgId] ? patchIdentifiers[pkgId] : null;
    const extra = ident ? (Array.isArray(ident) ? ident : [].concat(ident.ids || [], ident.names || [])) : [];
    for (const c of extra) {
      if (typeof c === "string" && c.length > 0) tokens[c] = pkgId;
    }
  }
  return { tokens, packageTokens, packageIds: installablePackages.slice() };
}

async function readOptionalFileSafe(file) {
  if (!file) return { exists: false, readable: true, sha256: null, text: "", error: "" };
  try {
    const bytes = await readFile(file);
    return { exists: true, readable: true, sha256: util.sha256Buffer(bytes), text: bytes.toString("utf8"), error: "" };
  } catch (error) {
    if (error && error.code === "ENOENT") return { exists: false, readable: true, sha256: null, text: "", error: "" };
    return { exists: false, readable: false, sha256: null, text: "", error: util.errText(error) };
  }
}

async function readTargetProfilePackageSafe(paths) {
  if (!paths || !paths.profileDir) return { exists: false, valid: false, json: null, error: "profile 未确认" };
  const file = join(paths.profileDir, "package.json");
  try {
    const text = await readFile(file, "utf8");
    const json = JSON.parse(text);
    if (!json || typeof json !== "object" || Array.isArray(json)) return { exists: true, valid: false, json: null, text, error: "profile/package.json 顶层不是对象" };
    return { exists: true, valid: true, json, text, error: "" };
  } catch (error) {
    return { exists: false, valid: false, json: null, error: util.errText(error) };
  }
}

function resolveBundlePackageDir(paths, bundleId) {
  const candidates = [];
  if (paths.coreDir) candidates.push(join(paths.coreDir, "node_modules", bundleId));
  if (paths.profileDir) candidates.push(join(paths.profileDir, "node_modules", bundleId));
  return candidates;
}

function normalizeBundlePatchRel(value) {
  if (typeof value !== "string" || value.length === 0 || value.length > 1024) return null;
  let rel = value;
  while (rel.startsWith("./")) rel = rel.slice(2);
  if (!fmt.isSafePluginRelativePath(rel)) return null;
  return rel;
}

async function loadTargetEnablePatches(paths) {
  const patches = [];
  const conflicts = [];
  const checks = { bundles: "skipped", rows: "skipped", profilePatch: "skipped", homePatch: "skipped" };
  let targetProfile;
  try { targetProfile = await readTargetProfilePackageSafe(paths); } catch (e) { targetProfile = { valid: false, error: util.errText(e) }; }
  if (!paths || !paths.profileDir) {
    conflicts.push("目标 profile 未确认，无法检查插件启用来源");
    return { ok: false, patches, conflicts, checks };
  }
  // 1) Bundle layers (in dsh.profile.bundles order), then 2) profile patch, 3) rows (future composition), 4) home patch.
  if (!targetProfile.valid || !targetProfile.json) {
    conflicts.push("目标 profile/package.json 不可读，无法检查插件启用来源：" + (targetProfile.error || "格式非法"));
    checks.bundles = "failed";
  } else {
    checks.bundles = "checked";
    const profileDoc = targetProfile.json;
    const hasOwn = (obj, key) => Object.prototype.hasOwnProperty.call(obj, key);
    let bundleShapeError = "";
    if (hasOwn(profileDoc, "dsh") && (profileDoc.dsh === null || typeof profileDoc.dsh !== "object" || Array.isArray(profileDoc.dsh))) {
      bundleShapeError = "dsh 字段不是对象";
    } else if (hasOwn(profileDoc, "dsh") && hasOwn(profileDoc.dsh, "profile") && (profileDoc.dsh.profile === null || typeof profileDoc.dsh.profile !== "object" || Array.isArray(profileDoc.dsh.profile))) {
      bundleShapeError = "dsh.profile 字段不是对象";
    } else if (hasOwn(profileDoc, "dsh") && hasOwn(profileDoc.dsh, "profile") && hasOwn(profileDoc.dsh.profile, "bundles") && !Array.isArray(profileDoc.dsh.profile.bundles)) {
      bundleShapeError = "dsh.profile.bundles 不是字符串数组";
    } else if (hasOwn(profileDoc, "dsh") && hasOwn(profileDoc.dsh, "profile") && Array.isArray(profileDoc.dsh.profile.bundles) && profileDoc.dsh.profile.bundles.some((item) => typeof item !== "string")) {
      bundleShapeError = "dsh.profile.bundles 含非字符串条目";
    }
    if (bundleShapeError) {
      checks.bundles = "failed";
      conflicts.push("目标 profile/package.json 结构无法证明插件启用来源（fail closed）：" + bundleShapeError);
    } else {
    const bundles = targetProfile.json.dsh && targetProfile.json.dsh.profile && Array.isArray(targetProfile.json.dsh.profile.bundles)
      ? targetProfile.json.dsh.profile.bundles : [];
    for (let bi = 0; bi < bundles.length; bi += 1) {
      const bundleId = bundles[bi];
      if (!fmt.isValidPluginPackageId(bundleId)) continue; // loader cannot resolve it
      const candidates = resolveBundlePackageDir(paths, bundleId);
      let pkgDir = null;
      for (const dir of candidates) {
        if (await util.isDirectory(dir)) {
          const pj = await readOptionalFileSafe(join(dir, "package.json"));
          if (pj.exists && pj.readable) { pkgDir = dir; break; }
        }
      }
      if (!pkgDir) continue; // loader skips missing/unreadable bundle
      const pjRead = await readOptionalFileSafe(join(pkgDir, "package.json"));
      let bundlePkg = null;
      try { bundlePkg = JSON.parse(pjRead.text); } catch (_) { bundlePkg = null; }
      if (!bundlePkg || typeof bundlePkg !== "object" || !bundlePkg.dsh || typeof bundlePkg.dsh !== "object" || !bundlePkg.dsh.bundle || typeof bundlePkg.dsh.bundle !== "object") continue;
      const declaredPatch = bundlePkg.dsh.bundle.patch;
      const patchPaths = typeof declaredPatch === "string" ? [declaredPatch] : declaredPatch;
      if (!Array.isArray(patchPaths) || patchPaths.length === 0 || patchPaths.some((p) => typeof p !== "string")) continue;
      const bundlePatches = [];
      let bundleOk = true;
      for (const rawRel of patchPaths) {
        const rel = normalizeBundlePatchRel(rawRel);
        if (!rel) { bundleOk = false; conflicts.push("目标 profile bundle " + bundleId + " 的 patch 路径不安全：" + String(rawRel)); break; }
        const full = join(pkgDir, rel);
        if (!util.isInsidePath(pkgDir, full)) { bundleOk = false; conflicts.push("目标 profile bundle " + bundleId + " 的 patch 路径越界：" + rel); break; }
        const read = await readOptionalFileSafe(full);
        if (!read.exists || !read.readable) { bundleOk = false; break; } // loader skips missing/unreadable bundle patch
        const parsed = parseTargetPatchDocument(read.text, "bundle:" + bundleId + ":" + rel);
        if (!parsed.ok) {
          bundleOk = false;
          conflicts.push("目标 profile bundle " + bundleId + " 的 patch 无法解析，无法证明插件最终启用状态：" + parsed.reason);
          break;
        }
        markYamlSource(parsed.value, "bundle:" + bundleId + ":" + rel);
        bundlePatches.push(...parsed.value);
      }
      if (bundleOk) patches.push(...bundlePatches);
    }
    }
  }
  async function loadLayer(file, label, field) {
    const read = await readOptionalFileSafe(file);
    if (!read.readable) {
      checks[field] = "failed";
      conflicts.push("目标 " + label + " 无法读取，无法证明插件最终启用状态：" + read.error);
      return;
    }
    if (!read.exists) { checks[field] = "absent"; return; }
    const parsed = parseTargetPatchDocument(read.text, label);
    if (!parsed.ok) {
      checks[field] = "failed";
      conflicts.push("目标 " + label + " 无法解析，无法证明插件最终启用状态：" + parsed.reason);
      return;
    }
    checks[field] = "checked";
    markYamlSource(parsed.value, label);
    patches.push(...parsed.value);
  }
  await loadLayer(join(paths.profileDir, "cordis.patch.yml"), "profile/cordis.patch.yml", "profilePatch");
  await loadLayer(join(paths.profileDir, ".dshm-plugin-rows.yml"), ".dshm-plugin-rows.yml", "rows");
  if (paths.home) await loadLayer(join(paths.home, "cordis.patch.yml"), "$DSH_HOME/cordis.patch.yml", "homePatch");
  return { ok: conflicts.length === 0, patches, conflicts, checks, targetProfile };
}

async function inspectTargetPluginEnableSources(paths, candidates) {
  const conflicts = [];
  const active = [];
  const checks = { bundles: "skipped", rows: "skipped", profilePatch: "skipped", homePatch: "skipped" };
  if (!paths || !paths.profileDir || !candidates || !candidates.tokens || Object.keys(candidates.tokens).length === 0) {
    return { conflicts, active, uncertain: [], checks };
  }
  const loaded = await loadTargetEnablePatches(paths);
  checks.bundles = loaded.checks.bundles; checks.rows = loaded.checks.rows; checks.profilePatch = loaded.checks.profilePatch; checks.homePatch = loaded.checks.homePatch;
  for (const c of loaded.conflicts) conflicts.push(c);
  if (loaded.targetProfile) {
    const bundles = loaded.targetProfile.valid && loaded.targetProfile.json && loaded.targetProfile.json.dsh && loaded.targetProfile.json.dsh.profile && Array.isArray(loaded.targetProfile.json.dsh.profile.bundles)
      ? loaded.targetProfile.json.dsh.profile.bundles : [];
    for (const bundleId of bundles) {
      if (typeof bundleId === "string" && candidates.packageTokens && Object.prototype.hasOwnProperty.call(candidates.packageTokens, bundleId)) {
        const owner = candidates.packageTokens[bundleId];
        active.push({ owner, token: bundleId, source: "profile/package.json dsh.profile.bundles", line: 0 });
        conflicts.push("目标 profile dsh.profile.bundles 已启用恢复包：" + bundleId + "（属于 " + owner + "）");
      }
    }
  }
  if (loaded.ok || loaded.patches.length > 0) {
    let applied;
    try {
      applied = applyTargetPatches(loaded.patches);
    } catch (error) {
      conflicts.push("目标插件启用配置无法按上游 patch 语义证明最终状态（fail closed）：" + util.errText(error));
      return { conflicts, active, uncertain: [], checks };
    }
    const result = analyzeMountedEnableState(applied.data, candidates, { unresolved: applied.unresolved, entries: applied.entries, unmounted: applied.unmounted });
    for (const item of result.uncertain) {
      conflicts.push("目标 " + String(item.source || "配置") + (item.line ? " 第 " + item.line + " 行" : "") + "：" + item.reason +
        (item.owner ? "（匹配恢复包 " + item.owner + "）" : ""));
    }
    for (const item of result.active) {
      active.push({ owner: item.owner, token: item.id || item.name, source: item.source, line: item.line, id: item.id, name: item.name });
      conflicts.push("目标 " + String(item.source || "配置") + (item.line ? " 第 " + item.line + " 行" : "") +
        " 的有效启用配置可能启用恢复插件 " + item.owner + "（匹配条目 " + String(item.id || item.name || "?") + "）");
    }
  }
  return { conflicts, active, uncertain: [], checks };
}

// 上游 plugin-compatibility.ts 的 runtimeVersion 来自 @deepseek-ai/dsh-app-boot/package.json；
// 若核心树中存在该包则优先使用它，否则回退到 @deepseek-ai/dsh 版本（旧合成夹具/裁剪环境）。
async function resolveDshCompatRuntimeVersion(paths, fallbackVersion) {
  if (paths && paths.coreDir) {
    var appBootPkg = await readOptionalFileSafe(join(paths.coreDir, "node_modules", "@deepseek-ai", "dsh-app-boot", "package.json"));
    if (appBootPkg.exists) {
      if (!appBootPkg.readable) return "unreadable-app-boot-version";
      try {
        var parsed = JSON.parse(appBootPkg.text);
        if (parsed && typeof parsed.version === "string" && parsed.version.length > 0) return parsed.version;
        return "invalid-app-boot-version";
      } catch (_) {
        return "invalid-app-boot-version";
      }
    }
  }
  return fallbackVersion;
}

async function readPluginTargetState(paths) {
  var profileDir = paths && paths.profileDir ? paths.profileDir : null;
  var profilePackagePath = profileDir ? join(profileDir, "package.json") : null;
  var profilePackage = await readOptionalFileSafe(profilePackagePath);
  var profilePackageJson = null;
  var profilePackageParseError = "";
  if (profilePackage.exists && profilePackage.readable) {
    try {
      var parsed = JSON.parse(profilePackage.text);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) profilePackageJson = parsed;
      else profilePackageParseError = "profile/package.json 顶层不是对象";
    } catch (error) {
      profilePackageParseError = util.errText(error);
    }
  } else if (!profilePackage.readable) {
    profilePackageParseError = profilePackage.error;
  }
  var rowsPath = profileDir ? join(profileDir, ".dshm-plugin-rows.yml") : null;
  var pluginRows = await readOptionalFileSafe(rowsPath);
  var profilePatchPath = profileDir ? join(profileDir, "cordis.patch.yml") : null;
  var profilePatch = await readOptionalFileSafe(profilePatchPath);
  var homePatchPath = paths && paths.home ? join(paths.home, "cordis.patch.yml") : null;
  var homePatch = await readOptionalFileSafe(homePatchPath);

  var rescueId = util.RESCUE_PLUGIN_PACKAGE_ID;
  var rescuePlugin = {
    id: rescueId,
    exists: false,
    readable: true,
    packageJsonExists: false,
    packageJsonSha256: null,
    name: null,
    version: null,
    filesSha256: null,
    filesCount: 0,
    bundlesEnabled: false,
    error: "",
  };
  if (profileDir) {
    var rescueDir = join(profileDir, "node_modules", rescueId);
    var rescueDirExists = await util.isDirectory(rescueDir);
    if (rescueDirExists) {
      rescuePlugin.exists = true;
      var rescuePkgFile = join(rescueDir, "package.json");
      var rescuePkg = await readOptionalFileSafe(rescuePkgFile);
      rescuePlugin.packageJsonExists = rescuePkg.exists === true;
      rescuePlugin.packageJsonSha256 = rescuePkg.sha256;
      if (rescuePkg.exists && rescuePkg.readable) {
        try {
          var rp = JSON.parse(rescuePkg.text);
          rescuePlugin.name = typeof rp.name === "string" ? rp.name : null;
          rescuePlugin.version = typeof rp.version === "string" ? rp.version : null;
        } catch (error) {
          rescuePlugin.readable = false;
          rescuePlugin.error = "救援插件 package.json 无法解析：" + util.errText(error);
        }
      } else if (rescuePkg.exists && !rescuePkg.readable) {
        rescuePlugin.readable = false;
        rescuePlugin.error = "救援插件 package.json 无法读取：" + rescuePkg.error;
      } else {
        rescuePlugin.readable = false;
        rescuePlugin.error = "救援插件目录缺少 package.json";
      }
      var walked = await util.walkFiles(rescueDir, { skipDirNames: [], maxFiles: 5000 });
      if (!walked.exists || (walked.warnings && walked.warnings.length > 0)) {
        rescuePlugin.readable = false;
        rescuePlugin.error = "救援插件文件无法完整读取：" + ((walked.warnings || []).join("；") || "目录不存在");
      } else if (rescuePlugin.readable) {
        var parts = [];
        for (var rf = 0; rf < walked.files.length; rf += 1) {
          var f = walked.files[rf];
          try {
            parts.push(f.rel + "\u0000" + String(f.size) + "\u0000" + (await util.sha256File(f.abs)));
          } catch (error) {
            rescuePlugin.readable = false;
            rescuePlugin.error = "救援插件文件读取失败：" + f.rel + "：" + util.errText(error);
            break;
          }
        }
        parts.sort();
        rescuePlugin.filesCount = walked.files.length;
        rescuePlugin.filesSha256 = rescuePlugin.readable ? util.sha256Buffer(Buffer.from(parts.join("\n"), "utf8")) : null;
      }
    }
  }
  if (profilePackageJson) {
    var pBundles = profilePackageJson.dsh && profilePackageJson.dsh.profile && Array.isArray(profilePackageJson.dsh.profile.bundles)
      ? profilePackageJson.dsh.profile.bundles : [];
    rescuePlugin.bundlesEnabled = pBundles.indexOf(rescueId) !== -1;
  }

  var coreComponents = {
    coreDirExists: false,
    readable: true,
    dshmCoreExists: false,
    dshmCoreSha256: null,
    dshPackageExists: false,
    dshPackageSha256: null,
    error: "",
  };
  if (paths && paths.coreDir) {
    coreComponents.coreDirExists = await util.isDirectory(paths.coreDir);
    if (coreComponents.coreDirExists) {
      var coreInfo = await readOptionalFileSafe(join(paths.coreDir, "dshm-core.json"));
      coreComponents.dshmCoreExists = coreInfo.exists === true;
      coreComponents.dshmCoreSha256 = coreInfo.sha256;
      if (coreInfo.exists && !coreInfo.readable) {
        coreComponents.readable = false;
        coreComponents.error = "dshm-core.json 无法读取：" + coreInfo.error;
      }
      var dshPkg = await readOptionalFileSafe(join(paths.coreDir, "node_modules", "@deepseek-ai", "dsh", "package.json"));
      coreComponents.dshPackageExists = dshPkg.exists === true;
      coreComponents.dshPackageSha256 = dshPkg.sha256;
      if (dshPkg.exists && !dshPkg.readable) {
        coreComponents.readable = false;
        coreComponents.error = "核心 dsh package.json 无法读取：" + dshPkg.error;
      }
    }
  }
  return {
    profilePackage: profilePackage,
    profilePackageJson: profilePackageJson,
    profilePackageParseError: profilePackageParseError,
    pluginRows: pluginRows,
    profilePatch: profilePatch,
    homePatch: homePatch,
    rescuePlugin: rescuePlugin,
    coreComponents: coreComponents,
  };
}

function pluginTargetFingerprintOf(state) {
  return {
    profilePackageExists: state.profilePackage.exists === true,
    profilePackageReadable: state.profilePackage.readable === true,
    profilePackageSha256: state.profilePackage.sha256,
    pluginRowsExists: state.pluginRows.exists === true,
    pluginRowsReadable: state.pluginRows.readable === true,
    pluginRowsSha256: state.pluginRows.sha256,
    profilePatchExists: state.profilePatch.exists === true,
    profilePatchReadable: state.profilePatch.readable === true,
    profilePatchSha256: state.profilePatch.sha256,
    homePatchExists: state.homePatch.exists === true,
    homePatchReadable: state.homePatch.readable === true,
    homePatchSha256: state.homePatch.sha256,
    rescuePlugin: state.rescuePlugin,
    coreComponents: state.coreComponents,
  };
}

function beforePkgBundlesSafe(profileJson) {
  if (!profileJson || !profileJson.dsh || !profileJson.dsh.profile || !Array.isArray(profileJson.dsh.profile.bundles)) return [];
  return profileJson.dsh.profile.bundles.slice();
}

function canonicalRiskValue(value) {
  if (Array.isArray(value)) return value.map(canonicalRiskValue);
  if (value !== null && typeof value === "object") {
    var out = {};
    var keys = Object.keys(value).sort();
    for (var i = 0; i < keys.length; i += 1) out[keys[i]] = canonicalRiskValue(value[keys[i]]);
    return out;
  }
  return value;
}

/**
 * 汇总备份 manifest 中冻结的故障证据与当前运行时实时诊断，供恢复预览/执行统一匹配。
 * 只读取可复核的结构化证据（启动图重定向/行移除、失败页派生命中、loader 失败、救援异常）；
 * 稳定的 evidence/source/category 才能进入风险令牌，时间戳不进入风险签名。
 */
function installedPluginVersionOf(runtime, pluginId, pluginName) {
  var paths = runtime && runtime.paths ? runtime.paths : {};
  var candidates = [pluginId, pluginName].filter(function (id) { return typeof id === "string" && id && id.indexOf("..") === -1 && !/[\u0000-\u001f]/.test(id); });
  for (var i = 0; i < candidates.length; i += 1) {
    try {
      var pkgPath = join(paths.profileDir, "node_modules", candidates[i], "package.json");
      var parsed = JSON.parse(readFileSync(pkgPath, "utf8"));
      if (parsed && typeof parsed.version === "string" && parsed.version) return parsed.version;
    } catch (_) { /* 当前未安装或无法读取：版本视为未知 */ }
  }
  return null;
}

/**
 * r19.19：分别收集当前运行时诊断、备份创建时冻结证据与历史/旧证据。
 * 返回 { current, backup, historical }；每条记录保留原始 capturedAt、来源类型、
 * chainId/index、插件 id/name、版本/payload SHA、当前/历史状态与角色。
 */
export function collectFaultRiskEvidence(runtime, manifest) {
  var current = [];
  var backup = [];
  var historical = [];
  var seen = {};
  function add(list, record) {
    if (!record || typeof record.pluginId !== "string" || !record.pluginId) return;
    var key = [list === historical ? "h" : (list === current ? "c" : "b"), record.origin || "", record.sourceType || "", record.pluginId, record.pluginName || "", record.capturedAt || "", record.chainId || "", record.chainIndex === null || record.chainIndex === undefined ? "" : String(record.chainIndex), record.riskCategory || "", record.detail || "", record.role || "", record.version || "", record.payloadSha256 || ""].join("\u0003");
    if (seen[key]) return;
    seen[key] = true;
    list.push(record);
  }
  function makeRecord(origin, fields) {
    var f = fields || {};
    var pluginId = String(f.pluginId || f.id || "");
    if (!pluginId) return null;
    var pluginName = String(f.pluginName || f.name || pluginId);
    return {
      origin: origin,
      status: origin === "current-runtime" ? "current" : (origin === "backup-snapshot" ? "snapshot" : "historical"),
      sourceType: String(f.sourceType || "unknown"),
      capturedAt: typeof f.capturedAt === "string" && !isNaN(Date.parse(f.capturedAt)) ? f.capturedAt : util.nowIso(),
      chainId: typeof f.chainId === "string" && f.chainId ? f.chainId : null,
      chainIndex: Number.isSafeInteger(f.chainIndex) ? f.chainIndex : null,
      pluginId: pluginId,
      pluginName: pluginName,
      version: typeof f.version === "string" && f.version ? f.version : null,
      payloadSha256: typeof f.payloadSha256 === "string" && f.payloadSha256 ? f.payloadSha256 : null,
      role: f.role === "affected" ? "affected" : (f.role === "caution" ? "caution" : "culprit"),
      riskCategory: String(f.riskCategory || "fault-evidence"),
      riskLabel: String(f.riskLabel || "故障证据"),
      riskSource: String(f.riskSource || f.sourceType || "fault-evidence"),
      detail: String(f.detail || ""),
      riskAction: String(f.riskAction || "保持停用并建议卸载该插件；冷重启后确认。"),
      verified: f.verified === true,
      legacyDerived: f.legacyDerived === true,
      downgradeReason: f.downgradeReason || "",
    };
  }
  var shared = runtime && runtime.sharedDiagnostics && typeof runtime.sharedDiagnostics === "object" ? runtime.sharedDiagnostics : null;
  var state = runtime && runtime.state && typeof runtime.state === "object" ? runtime.state : null;
  var boot = shared && shared.boot ? shared.boot : (state && state.lastBootDiagnosis ? state.lastBootDiagnosis : null);
  if (boot && typeof boot === "object") {
    var bootAt = typeof boot.at === "string" ? boot.at : util.nowIso();
    var implicated = Array.isArray(boot.implicated) ? boot.implicated : [];
    for (var bi = 0; bi < implicated.length; bi += 1) {
      var bucket = implicated[bi] || {};
      if (typeof bucket.pluginId !== "string" || !bucket.pluginId) continue;
      var items = Array.isArray(bucket.items) ? bucket.items : [];
      for (var bj = 0; bj < items.length; bj += 1) {
        var item = items[bj] || {};
        add(current, makeRecord("current-runtime", {
          sourceType: "boot-graph",
          capturedAt: bootAt,
          pluginId: bucket.pluginId,
          pluginName: bucket.pluginName || bucket.pluginId,
          version: installedPluginVersionOf(runtime, bucket.pluginId, bucket.pluginId),
          role: "culprit",
          riskCategory: item.category || "boot-graph-structure",
          riskLabel: item.label || "启动图结构异常证据",
          riskSource: item.source || boot.pristineSource || "served-index-html",
          detail: item.evidence || "",
          riskAction: item.action || "保持停用并建议卸载该插件；冷重启后确认启动图恢复。",
        }));
      }
    }
    var affected = Array.isArray(boot.affectedEntries) ? boot.affectedEntries : [];
    for (var ai = 0; ai < affected.length; ai += 1) {
      var aBucket = affected[ai] || {};
      if (typeof aBucket.pluginId !== "string" || !aBucket.pluginId) continue;
      var aItems = Array.isArray(aBucket.items) ? aBucket.items : [];
      for (var aj = 0; aj < aItems.length; aj += 1) {
        var aItem = aItems[aj] || {};
        add(current, makeRecord("current-runtime", {
          sourceType: "boot-graph",
          capturedAt: bootAt,
          pluginId: aBucket.pluginId,
          pluginName: aBucket.pluginId,
          version: installedPluginVersionOf(runtime, aBucket.pluginId, aBucket.pluginId),
          role: "affected",
          riskCategory: aItem.category || "boot-graph-affected",
          riskLabel: aItem.label || "启动图受影响条目",
          riskSource: aItem.source || boot.pristineSource || "served-index-html",
          detail: aItem.evidence || "",
          riskAction: aItem.action || "受影响条目：责任插件未确定，不要自动卸载该插件；冷重启后确认。",
        }));
      }
    }
  }
  var client = shared && shared.client ? shared.client : (state && state.lastClientDiagnosis ? state.lastClientDiagnosis : null);
  if (client && typeof client === "object") {
    var clientAt = typeof client.at === "string" ? client.at : util.nowIso();
    if (client.verified === true && Array.isArray(client.verifiedMatches)) {
      for (var ci = 0; ci < client.verifiedMatches.length; ci += 1) {
        var cm = client.verifiedMatches[ci] || {};
        if (typeof cm.entryId !== "string" || !cm.entryId) continue;
        var entryName = cm.packageName || cm.token || cm.entryId;
        add(current, makeRecord("current-runtime", {
          sourceType: "failure-page-text",
          capturedAt: clientAt,
          pluginId: cm.entryId,
          pluginName: entryName,
          version: installedPluginVersionOf(runtime, cm.entryId, entryName),
          role: "culprit",
          riskCategory: "client-boot-failure",
          riskLabel: "失败页文本命中（Host 校验 token 与条目一致）",
          riskSource: "failure-page-text",
          detail: "失败页文本 token “" + String(cm.token || "").slice(0, 100) + "” 经 Host 校验与该插件条目一致" + (client.failureTitle ? "（" + String(client.failureTitle).slice(0, 60) + "）" : ""),
          riskAction: "保持停用并建议卸载该插件；冷重启后确认。",
          verified: true,
        }));
      }
    } else if (Array.isArray(client.matchedEntryIds) && client.matchedEntryIds.length > 0) {
      // 旧运行时/旧客户端遗留的失败页提示没有 Host token 校验：只作历史派生提示，不作当前强证据。
      for (var oi = 0; oi < client.matchedEntryIds.length; oi += 1) {
        if (typeof client.matchedEntryIds[oi] !== "string" || !client.matchedEntryIds[oi]) continue;
        add(historical, makeRecord("historical", {
          sourceType: "historical-derived",
          capturedAt: clientAt,
          pluginId: client.matchedEntryIds[oi],
          pluginName: client.matchedEntryIds[oi],
          role: "affected",
          riskCategory: "historical-derived",
          riskLabel: "历史派生提示（旧失败页提示，原始来源不可验证）",
          riskSource: "historical-derived",
          detail: "旧失败页提示只包含派生 id，无法证明来自真实失败页文本匹配；不得作为独立失败页文本强证据。",
          riskAction: "仅历史提示；如需当前结论，请核对当前启动图/loader 日志。",
          legacyDerived: true,
          downgradeReason: "legacy-unverified-failure-page",
        }));
      }
    }
  }
  var liveLoader = readLiveLoaderFailures(runtime);
  if (liveLoader) {
    for (var entry of liveLoader.failedEntries) {
      add(current, makeRecord("current-runtime", {
        sourceType: "host-loader", capturedAt: liveLoader.at, pluginId: entry.id, pluginName: entry.name,
        version: installedPluginVersionOf(runtime, entry.id, entry.name), role: "culprit",
        riskCategory: "loader-failure", riskLabel: "存在明确加载失败证据", riskSource: "host-loader",
        detail: "loader fiber.state=3（FAILED）", riskAction: "排除或卸载该插件后冷重启。",
      }));
    }
  }
  if (state) {
    var lastFailure = state.lastPluginFailure && typeof state.lastPluginFailure === "object" ? state.lastPluginFailure : null;
    var failedEntries = lastFailure && Array.isArray(lastFailure.failedEntries) ? lastFailure.failedEntries : [];
    for (var fi = 0; fi < failedEntries.length; fi += 1) {
      var suspect = failedEntries[fi] || {};
      var suspectId = String(suspect.id || suspect.name || "");
      if (!suspectId) continue;
      add(historical, makeRecord("historical", {
        sourceType: "host-loader",
        capturedAt: typeof lastFailure.at === "string" ? lastFailure.at : util.nowIso(),
        pluginId: suspectId,
        pluginName: String(suspect.name || suspectId),
        version: installedPluginVersionOf(runtime, suspectId, suspect.name || suspectId),
        role: "caution",
        riskCategory: "loader-failure",
        riskLabel: "历史宿主加载失败证据",
        riskSource: "host-loader",
        detail: "既有 Host 失败扫描记录：fiber.state=" + String(suspect.state || "failed"),
        riskAction: "核对本次启动的 loader 诊断。",
        downgradeReason: "persisted-loader-scan",
      }));
    }
    var rescueAnomalies = Array.isArray(state.rescueAnomalies) ? state.rescueAnomalies : [];
    for (var ri = 0; ri < rescueAnomalies.length; ri += 1) {
      var anomaly = rescueAnomalies[ri] || {};
      if (!anomaly.id) continue;
      add(current, makeRecord("current-runtime", {
        sourceType: "rescue-anomaly",
        capturedAt: util.nowIso(),
        pluginId: String(anomaly.id),
        pluginName: String(anomaly.id),
        version: installedPluginVersionOf(runtime, anomaly.id, anomaly.id),
        role: "caution",
        riskCategory: "rescue-anomaly",
        riskLabel: "既有救援异常记录",
        riskSource: "rescue-anomaly",
        detail: "既有救援异常记录：" + String(anomaly.reason || "rescue marker anomaly"),
        riskAction: "检查并清理该插件异常救援标记；冷重启后确认。",
      }));
    }
  }
  var fault = manifest && manifest.faultEvidence && typeof manifest.faultEvidence === "object" ? manifest.faultEvidence : null;
  if (fault) {
    var faultAt = typeof fault.capturedAt === "string" ? fault.capturedAt : util.nowIso();
    var hasNewEvidence = Array.isArray(fault.currentEvidence) || Array.isArray(fault.historicalEvidence);
    if (Array.isArray(fault.currentEvidence)) {
      for (var cbi = 0; cbi < fault.currentEvidence.length; cbi += 1) {
        var cr = fault.currentEvidence[cbi] || {};
        // 旧版把持久化扫描写入 currentEvidence，不能仅凭旧字段认定备份创建时仍在失败。
        var historicalLoader = cr.sourceType === "host-loader" && !(fault.hostLoader && fault.hostLoader.currentScan === true);
        var historicalRecord = cr.status === "historical" || historicalLoader;
        add(historicalRecord ? historical : backup, makeRecord(historicalRecord ? "historical" : "backup-snapshot", {
          sourceType: cr.sourceType,
          capturedAt: cr.capturedAt || faultAt,
          chainId: cr.chainId,
          chainIndex: cr.chainIndex,
          pluginId: cr.pluginId || cr.id,
          pluginName: cr.pluginName || cr.name || cr.pluginId,
          version: cr.version,
          payloadSha256: cr.payloadSha256,
          role: historicalLoader ? "caution" : cr.role,
          riskCategory: cr.category,
          riskLabel: historicalLoader ? "历史宿主加载失败证据" : cr.label,
          riskSource: cr.source,
          detail: cr.evidence,
          riskAction: historicalLoader ? "核对本次启动的 loader 诊断。" : cr.action,
          downgradeReason: historicalLoader ? "backup-loader-scan-not-proven-current" : "",
        }));
      }
    }
    if (Array.isArray(fault.historicalEvidence)) {
      for (var hbi = 0; hbi < fault.historicalEvidence.length; hbi += 1) {
        var hr = fault.historicalEvidence[hbi] || {};
        add(historical, makeRecord("historical", {
          sourceType: hr.sourceType,
          capturedAt: hr.capturedAt || faultAt,
          chainId: hr.chainId,
          chainIndex: hr.chainIndex,
          pluginId: hr.pluginId || hr.id,
          pluginName: hr.pluginName || hr.name || hr.pluginId,
          version: hr.version,
          payloadSha256: hr.payloadSha256,
          role: hr.role,
          riskCategory: hr.category,
          riskLabel: hr.label,
          riskSource: hr.source,
          detail: hr.evidence,
          riskAction: hr.action,
          downgradeReason: hr.downgradeReason || "ancestor-evidence",
        }));
      }
    }
    if (!hasNewEvidence) {
      // 旧 schema：启动图/宿主/救援证据无法证明当前/祖先边界，全部只进入历史证据；旧失败页 id 降级为历史派生提示。
      var oldBoot = fault.bootGraph && typeof fault.bootGraph === "object" ? fault.bootGraph : null;
      if (oldBoot) {
        var oldBootAt = typeof oldBoot.at === "string" ? oldBoot.at : faultAt;
        var oldLists = [["implicated", "culprit"], ["affectedEntries", "affected"]];
        for (var ol = 0; ol < oldLists.length; ol += 1) {
          var oldList = Array.isArray(oldBoot[oldLists[ol][0]]) ? oldBoot[oldLists[ol][0]] : [];
          for (var obi = 0; obi < oldList.length; obi += 1) {
            var oldBucket = oldList[obi] || {};
            if (!oldBucket.pluginId) continue;
            var oldItems = Array.isArray(oldBucket.items) ? oldBucket.items : [];
            for (var obj = 0; obj < oldItems.length; obj += 1) {
              var oldItem = oldItems[obj] || {};
              add(historical, makeRecord("historical", {
                sourceType: "boot-graph",
                capturedAt: oldBootAt,
                pluginId: oldBucket.pluginId,
                pluginName: oldBucket.pluginId,
                role: oldLists[ol][1] === "culprit" && oldBucket.missingRow === true ? "affected" : oldLists[ol][1],
                riskCategory: oldItem.category || "boot-graph-structure",
                riskLabel: oldItem.label || "历史启动图结构证据",
                riskSource: oldItem.source || "served-index-html",
                detail: oldItem.evidence || "",
                riskAction: "仅历史证据；冷重启后确认当前启动图。",
                downgradeReason: "legacy-fault-evidence",
              }));
            }
          }
        }
      }
      var oldClient = fault.clientFailure && typeof fault.clientFailure === "object" ? fault.clientFailure : null;
      if (oldClient) {
        var oldClientAt = typeof oldClient.at === "string" ? oldClient.at : faultAt;
        var oldIds = Array.isArray(oldClient.matchedEntryIds) ? oldClient.matchedEntryIds : [];
        for (var oci = 0; oci < oldIds.length; oci += 1) {
          if (!oldIds[oci]) continue;
          add(historical, makeRecord("historical", {
            sourceType: "historical-derived",
            capturedAt: oldClientAt,
            pluginId: oldIds[oci],
            pluginName: oldIds[oci],
            role: "affected",
            riskCategory: "historical-derived",
            riskLabel: "历史派生提示（旧失败页提示，原始来源不可验证）",
            riskSource: "historical-derived",
            detail: "旧备份仅记录失败页派生提示，无法证明其来自真实失败页文本匹配；不得作为独立失败页文本强证据。",
            riskAction: "仅历史提示；如需当前结论，请核对当前启动图/loader 日志。",
            legacyDerived: true,
            downgradeReason: "legacy-derived-failure-page",
          }));
        }
      }
      var oldHost = fault.hostLoader && typeof fault.hostLoader === "object" ? fault.hostLoader : null;
      if (oldHost) {
        var oldHostAt = typeof oldHost.at === "string" ? oldHost.at : faultAt;
        var oldFailed = Array.isArray(oldHost.failedEntries) ? oldHost.failedEntries : [];
        for (var ofi = 0; ofi < oldFailed.length; ofi += 1) {
          var ofe = oldFailed[ofi] || {};
          var ofId = String(ofe.id || ofe.name || "");
          if (!ofId) continue;
          add(historical, makeRecord("historical", {
            sourceType: "host-loader",
            capturedAt: oldHostAt,
            pluginId: ofId,
            pluginName: String(ofe.name || ofId),
            role: "culprit",
            riskCategory: "loader-failure",
            riskLabel: "历史宿主加载失败证据",
            riskSource: "host-loader",
            detail: "历史宿主 loader 扫描：fiber.state=" + String(ofe.state || "failed"),
            riskAction: "仅历史证据；冷重启后确认当前状态。",
            downgradeReason: "legacy-fault-evidence",
          }));
        }
      }
      var oldAnomalies = Array.isArray(fault.rescueAnomalies) ? fault.rescueAnomalies : [];
      for (var oai = 0; oai < oldAnomalies.length; oai += 1) {
        var oa = oldAnomalies[oai] || {};
        if (!oa.id) continue;
        add(historical, makeRecord("historical", {
          sourceType: "rescue-anomaly",
          capturedAt: faultAt,
          pluginId: oa.id,
          pluginName: oa.id,
          role: "caution",
          riskCategory: "rescue-anomaly",
          riskLabel: "历史救援异常记录",
          riskSource: "rescue-anomaly",
          detail: "历史救援标记异常：" + String(oa.reason || "").slice(0, 160),
          riskAction: "仅历史记录；当前状态需重新只读检查。",
          downgradeReason: "legacy-fault-evidence",
        }));
      }
    } else if (fault.clientFailure && typeof fault.clientFailure === "object" && fault.clientFailure.verified !== true) {
      // 新 schema 但由旧运行时生成的备份：未校验的失败页提示仍写入 historical-derived，不得作为当前强证据。
      var legacyIds = Array.isArray(fault.clientFailure.matchedEntryIds) ? fault.clientFailure.matchedEntryIds : [];
      for (var lci = 0; lci < legacyIds.length; lci += 1) {
        if (!legacyIds[lci]) continue;
        add(historical, makeRecord("historical", {
          sourceType: "historical-derived",
          capturedAt: typeof fault.clientFailure.at === "string" ? fault.clientFailure.at : faultAt,
          pluginId: legacyIds[lci],
          pluginName: legacyIds[lci],
          role: "affected",
          riskCategory: "historical-derived",
          riskLabel: "历史派生提示（旧失败页提示，原始来源不可验证）",
          riskSource: "historical-derived",
          detail: "失败页提示缺少 Host token 校验，已降级为历史派生提示；不得作为独立失败页文本强证据。",
          riskAction: "仅历史提示；如需当前结论，请核对当前启动图/loader 日志。",
          legacyDerived: true,
          downgradeReason: "legacy-derived-failure-page",
        }));
      }
    }
  }
  return { current: current, backup: backup, historical: historical };
}


export async function analyzePluginRestore(runtime, manifest, filePath, options) {
  var paths = runtime.paths;
  var settings = options && typeof options === "object" ? options : {};
  var backupSha = typeof settings.sha256 === "string" ? settings.sha256 : "";
  var contents = manifest && manifest.contents ? manifest.contents : {};
  var hasPayload = Array.isArray(contents.pluginPayloads);
  var legacyOnly = !hasPayload;
  var payloads = hasPayload ? contents.pluginPayloads : [];
  var targetProfile = await readTargetProfilePackageSafe(paths);
  var warnings = [];
  var conflicts = [];
  var skippedCurrentRescue = [];
  var legacyPlugins = [];
  var pluginSummaries = [];
  var riskyPlugins = [];
  var rescueId = util.RESCUE_PLUGIN_PACKAGE_ID;

  // 旧备份：只有 plugin-inventory 清单，不能伪造安装成功。
  if (legacyOnly) {
    var inventory = manifest && manifest.contents && manifest.contents.plugins && Array.isArray(manifest.contents.plugins.user)
      ? manifest.contents.plugins.user : [];
    for (var li = 0; li < inventory.length; li += 1) {
      var item = inventory[li] || {};
      var name = typeof item.name === "string" ? item.name : "";
      var version = typeof item.version === "string" ? item.version : "unknown";
      if (!name) continue;
      if (name === rescueId || name.indexOf("@deepseek-ai/") === 0) {
        skippedCurrentRescue.push({ id: name, version: version, reason: name === rescueId ? "current-rescue-plugin" : "core-component" });
        continue;
      }
      legacyPlugins.push({
        id: name,
        name: name,
        version: version,
        status: "legacy-not-restored",
        reason: "旧备份只有插件清单，缺少插件文件，未恢复安装",
      });
    }
    if (legacyPlugins.length > 0) {
      warnings.push("旧备份只有 plugin-inventory 清单，缺少插件文件，未恢复安装任何插件（清单仅用于展示）。");
    }
  }

  // 新备份：读取每个包的 package.json 与 patch 行 id，并汇总 loader/救援诊断证据。
  var pkgMetaById = {};
  var packageJsonEntries = {};
  var patchRowIds = {};
  var patchIdentifiers = {};
  var payloadAnomalies = {};
  for (var pi = 0; pi < payloads.length; pi += 1) {
    var payload = payloads[pi];
    if (!payload || typeof payload !== "object") continue;
    var id = payload.id;
    var files = Array.isArray(payload.files) ? payload.files : [];
    var packageJsonFile = null;
    var patchFile = null;
    for (var fi = 0; fi < files.length; fi += 1) {
      if (files[fi].path === "package.json") packageJsonFile = files[fi];
      if (payload.patch && files[fi].path === payload.patch) patchFile = files[fi];
    }
    if (packageJsonFile) {
      try {
        var rawPkg = await readZipEntry(filePath, packageJsonFile.entry);
        var parsedPkg = JSON.parse(rawPkg.toString("utf8"));
        if (!parsedPkg || typeof parsedPkg !== "object" || Array.isArray(parsedPkg)) throw new Error("package.json 不是对象");
        pkgMetaById[id] = parsedPkg;
        packageJsonEntries[id] = packageJsonFile.entry;
      } catch (error) {
        payloadAnomalies[id] = "package.json 无法解析：" + util.errText(error);
      }
    } else if (payload.available === true) {
      payloadAnomalies[id] = "payload 缺少 package.json 文件声明";
    }
    if (patchFile && payload.patch) {
      try {
        var rawPatch = await readZipEntry(filePath, patchFile.entry);
        var parsedPatchIdentifiers = extractPluginPatchIdentifiers(rawPatch.toString("utf8"), id);
        patchRowIds[id] = parsedPatchIdentifiers.ids;
        patchIdentifiers[id] = { ids: parsedPatchIdentifiers.ids, names: parsedPatchIdentifiers.names };
        if (parsedPatchIdentifiers.parsed !== true) {
          payloadAnomalies[id] = (payloadAnomalies[id] ? payloadAnomalies[id] + "；" : "") + "bundle patch 无法解析为上游 patch 序列，无法证明行 id/name 清单";
        }
      } catch (error) {
        payloadAnomalies[id] = (payloadAnomalies[id] ? payloadAnomalies[id] + "；" : "") + "bundle patch 无法读取：" + util.errText(error);
      }
    }
    if (payload.available !== true && payload.issue) {
      payloadAnomalies[id] = payload.issue;
    }
  }

  // 目标 profile 相关冲突：恢复只允许全新目标；目标已有同名安装/依赖/bundle 时拒绝覆盖。
  var targetDeps = targetProfile.valid && targetProfile.json && targetProfile.json.dependencies && typeof targetProfile.json.dependencies === "object"
    ? targetProfile.json.dependencies : {};
  var targetBundles = targetProfile.valid && targetProfile.json && targetProfile.json.dsh && targetProfile.json.dsh.profile && Array.isArray(targetProfile.json.dsh.profile.bundles)
    ? targetProfile.json.dsh.profile.bundles : [];
  var installablePackages = [];
  for (var pj = 0; pj < payloads.length; pj += 1) {
    var pkg = payloads[pj];
    if (!pkg || typeof pkg !== "object") continue;
    if (pkg.id === rescueId || pkg.id.indexOf("@deepseek-ai/") === 0) {
      skippedCurrentRescue.push({ id: pkg.id, version: pkg.version || "unknown", reason: pkg.id === rescueId ? "current-rescue-plugin" : "core-component" });
      continue;
    }
    if (pkg.available !== true) continue;
    if (!targetProfile.valid) {
      conflicts.push("目标 profile/package.json 不可读，无法安全登记恢复插件：" + targetProfile.error);
      break;
    }
    if (Object.prototype.hasOwnProperty.call(targetDeps, pkg.id)) conflicts.push("目标 profile 已声明同名插件/依赖：" + pkg.id);
    var targetRoot = join(paths.profileDir, pkg.installRelPath || ("node_modules/" + pkg.id));
    if (await util.pathExists(targetRoot)) conflicts.push("目标插件安装路径已存在：" + pkg.installRelPath);
    installablePackages.push(pkg.id);
  }

  // r19.10：预览/执行前检查目标全部实际启用来源（bundles、rows 有效启用项、
  // profile/home patch）；任何可能启用待恢复包的配置都按冲突拒绝，绝不擅自删除用户配置。
  // 文件损坏/无法解析/无法证明时 fail closed。
  var enableCandidates = buildEnableCandidateTokens(installablePackages, payloads, pkgMetaById, patchIdentifiers);
  var enableCheck = { conflicts: [], active: [], checks: { bundles: "skipped", rows: "skipped", profilePatch: "skipped", homePatch: "skipped" } };
  if (installablePackages.length > 0) {
    var pluginStateAtCheck = await readPluginTargetState(paths);
    if (pluginStateAtCheck.rescuePlugin.exists && pluginStateAtCheck.rescuePlugin.readable !== true) {
      conflicts.push("当前救援插件无法完整读取，无法保证其不被旧备份覆盖/停用：" + pluginStateAtCheck.rescuePlugin.error);
    }
    if (pluginStateAtCheck.coreComponents.coreDirExists && pluginStateAtCheck.coreComponents.readable !== true) {
      conflicts.push("当前 DSH 核心组件身份无法完整读取，无法保证不被旧备份覆盖/停用：" + pluginStateAtCheck.coreComponents.error);
    }
    enableCheck = await inspectTargetPluginEnableSources(paths, enableCandidates);
    conflicts = conflicts.concat(enableCheck.conflicts);
  }

  // r19.19：当前运行时诊断与备份内证据分区收集；旧/祖先证据只进入 historical，不参与当前强告警。
  var collectedEvidence = collectFaultRiskEvidence(runtime, manifest);

  // 重复 patch 行 id（跨插件冲突）：有明确结构证据才标风险。
  var rowOwner = {};
  for (var rid in patchRowIds) {
    if (!Object.prototype.hasOwnProperty.call(patchRowIds, rid)) continue;
    for (var rix = 0; rix < patchRowIds[rid].length; rix += 1) {
      var rowId = patchRowIds[rid][rix];
      if (!rowOwner[rowId]) rowOwner[rowId] = [];
      if (rowOwner[rowId].indexOf(rid) === -1) rowOwner[rowId].push(rid);
    }
  }

  var byId = {};
  for (var bi = 0; bi < payloads.length; bi += 1) {
    if (payloads[bi] && payloads[bi].id) byId[payloads[bi].id] = payloads[bi];
  }
  function collectMissingFor(rootId) {
    var missing = [];
    var seen = {};
    function walk(id) {
      if (seen[id]) return;
      seen[id] = true;
      var p = byId[id];
      if (!p) return;
      if (Array.isArray(p.missingDependencies)) {
        for (var mi = 0; mi < p.missingDependencies.length; mi += 1) {
          if (missing.indexOf(p.missingDependencies[mi]) === -1) missing.push(p.missingDependencies[mi]);
        }
      }
      var deps = Array.isArray(p.dependencyIds) ? p.dependencyIds : [];
      for (var di = 0; di < deps.length; di += 1) {
        var child = byId[deps[di]];
        if (child && child.available !== true) {
          if (missing.indexOf(deps[di]) === -1) missing.push(deps[di]);
        }
        walk(deps[di]);
      }
    }
    walk(rootId);
    return missing;
  }

  var topPlugins = [];
  for (var ti = 0; ti < payloads.length; ti += 1) {
    if (payloads[ti] && payloads[ti].kind === "plugin") topPlugins.push(payloads[ti]);
  }
  topPlugins.sort(function (a, b) { return a.id < b.id ? -1 : a.id > b.id ? 1 : 0; });
  var dshVersion = runtime.versions && typeof runtime.versions.upstreamDshVersion === "string" ? runtime.versions.upstreamDshVersion : "unknown";
  var compatDshVersion = await resolveDshCompatRuntimeVersion(paths, dshVersion);
  var nodeVersion = process.version;
  var platform = process.platform;
  var arch = process.arch;
  // r19.19：备份插件身份（版本/payload SHA）与证据分区展示容器。
  var backupPluginMetaById = Object.create(null);
  for (var bmi = 0; bmi < topPlugins.length; bmi += 1) {
    var bp = topPlugins[bmi];
    var bpMeta = pkgMetaById[bp.id] || {};
    var bpName = bpMeta && typeof bpMeta.name === "string" && bpMeta.name.length > 0 ? bpMeta.name : (bp.name || bp.id);
    var bpIdentity = {
      id: bp.id,
      name: bpName,
      version: typeof bp.version === "string" && bp.version ? bp.version : null,
      payloadSha256: pluginPayloadSha256(bp),
    };
    backupPluginMetaById[bp.id] = bpIdentity;
  }
  var runtimeEvidenceView = [];
  var backupEvidenceView = [];
  var historicalEvidenceView = [];
  var unmatchedEvidenceView = [];
  var matchedEvidenceKeys = {};
  function evidenceViewOf(record, matchedPluginId, reason) {
    return {
      pluginId: record.pluginId || "",
      pluginName: record.pluginName || record.pluginId || "",
      matchedPluginId: matchedPluginId || null,
      sourceType: record.sourceType || "unknown",
      status: record.status || "historical",
      role: record.role || "culprit",
      capturedAt: record.capturedAt || null,
      chainId: record.chainId || null,
      chainIndex: Number.isSafeInteger(record.chainIndex) ? record.chainIndex : null,
      version: record.version || null,
      payloadSha256: record.payloadSha256 || null,
      category: record.riskCategory || "fault-evidence",
      label: record.riskLabel || "故障证据",
      evidence: record.detail || "",
      reason: reason || record.downgradeReason || "",
    };
  }
  function evidenceKey(record) {
    return [record.origin || "", record.sourceType || "", record.pluginId || "", record.capturedAt || "", record.chainId || "", record.chainIndex === null || record.chainIndex === undefined ? "" : String(record.chainIndex), record.riskCategory || "", record.detail || "", record.role || ""].join("\u0003");
  }
  // 插件身份优先于 patch 目标行。共享核心行只有一个明确所有者时才可用于归属。
  var evidenceOwners = new Map();
  function evidenceMatchesPlugin(ev, plugin) {
    if (!evidenceOwners.has(ev)) {
      var owner = null;
      var best = 0;
      for (var candidate of topPlugins) {
        var identity = backupPluginMetaById[candidate.id];
        var names = [candidate.id, candidate.name, identity.name].filter(Boolean);
        var sourceId = ev.pluginId;
        var score = ev.payloadSha256 && ev.payloadSha256 === identity.payloadSha256 ? 4
          : names.indexOf(sourceId) !== -1 ? 3
            : names.indexOf(ev.pluginName) !== -1 || names.some(function (name) { return sourceId.startsWith(name + "/"); }) ? 2
              : (patchRowIds[candidate.id] || []).indexOf(sourceId) !== -1 ? 1 : 0;
        if (score > best) { owner = candidate.id; best = score; }
        else if (score && score === best) owner = null;
      }
      evidenceOwners.set(ev, owner);
    }
    return evidenceOwners.get(ev) === plugin.id;
  }
  var noFaultEvidenceCount = 0;
  for (var pt = 0; pt < topPlugins.length; pt += 1) {
    var plugin = topPlugins[pt];
    var meta = pkgMetaById[plugin.id] || {};
    var riskItems = [];
    function addRisk(category, label, source, detail, action, extra) {
      var normalized = {
        category: category,
        label: label,
        source: source,
        evidence: String(detail || ""),
        action: action || "排除或卸载该插件后冷重启。",
      };
      if (extra && typeof extra === "object") {
        var extraKeys = ["sourceType", "evidenceStatus", "capturedAt", "originalCapturedAt", "chainId", "chainIndex", "version", "payloadSha256", "evidenceRole"];
        for (var ek = 0; ek < extraKeys.length; ek += 1) {
          if (extra[extraKeys[ek]] !== undefined && extra[extraKeys[ek]] !== null) normalized[extraKeys[ek]] = extra[extraKeys[ek]];
        }
      }
      for (var existingIndex = 0; existingIndex < riskItems.length; existingIndex += 1) {
        var existing = riskItems[existingIndex];
        if (existing.category === normalized.category && existing.source === normalized.source && existing.evidence === normalized.evidence) return;
      }
      riskItems.push(normalized);
    }
    if (plugin.available !== true) {
      addRisk("payload-missing", "插件 payload 缺失/不可用", "manifest", plugin.issue || "备份中未包含该插件的可用文件", "不要启用；卸载残留后重新安装可信版本。");
    }
    if (payloadAnomalies[plugin.id]) {
      addRisk("payload-anomaly", "插件 payload 清单/文件异常", "manifest", payloadAnomalies[plugin.id], "不要启用；排除该插件并重新制作备份。");
    }
    // r19.19：当前运行时证据、备份快照证据、历史证据分别匹配和展示。
    // 1) 当前运行时诊断：版本不一致/仅受影响/历史派生提示不进入强风险。
    var backupIdentity = backupPluginMetaById[plugin.id];
    var backupPluginVersion = (backupIdentity && backupIdentity.version) || (typeof plugin.version === "string" && plugin.version ? plugin.version : null);
    var backupPayloadSha = backupIdentity ? backupIdentity.payloadSha256 : pluginPayloadSha256(plugin);
    var currentInstalledVersion = installedPluginVersionOf(runtime, plugin.id, meta && meta.name);
    for (var evi = 0; evi < collectedEvidence.current.length; evi += 1) {
      var ev = collectedEvidence.current[evi];
      if (!evidenceMatchesPlugin(ev, plugin)) continue;
      matchedEvidenceKeys[evidenceKey(ev)] = true;
      if (ev.role === "affected") {
        runtimeEvidenceView.push(evidenceViewOf(ev, plugin.id, "affected-entry"));
        continue;
      }
      runtimeEvidenceView.push(evidenceViewOf(ev, plugin.id));
      var currentVersionForMatch = currentInstalledVersion || ev.version || null;
      if (ev.version && currentVersionForMatch && ev.version !== currentVersionForMatch) {
        historicalEvidenceView.push(evidenceViewOf(ev, plugin.id, "current-runtime-version-mismatch"));
        continue;
      }
      if (backupPluginVersion && currentVersionForMatch && backupPluginVersion !== currentVersionForMatch) {
        historicalEvidenceView.push(evidenceViewOf(ev, plugin.id, "current-runtime-differs-from-backup-version"));
        continue;
      }
      if (ev.payloadSha256 && backupPayloadSha && ev.payloadSha256 !== backupPayloadSha) {
        historicalEvidenceView.push(evidenceViewOf(ev, plugin.id, "current-runtime-payload-sha-mismatch"));
        continue;
      }
      // 当前运行时证据的时间/链信息写入 metadata（展示用），不进入风险令牌摘要，避免每次预览/执行时间不同导致令牌漂移。
      var runningText = "当前运行时诊断（" + ev.sourceType + "）";
      addRisk(
        ev.riskCategory,
        "当前运行时证据：" + ev.riskLabel,
        ev.riskSource,
        runningText + "：" + ev.detail,
        ev.riskAction,
        {
          sourceType: ev.sourceType,
          evidenceStatus: "current-runtime",
          capturedAt: ev.capturedAt,
          version: currentVersionForMatch || ev.version,
          payloadSha256: ev.payloadSha256,
          evidenceRole: ev.role,
        }
      );
    }
    // 2) 备份创建时冻结证据：只对版本/payload 身份匹配且当前未更换版本的目标作为强风险；
    //    否则降级为历史提示，必须保留原始 capturedAt，不能伪装为当前实时检测。
    for (var bvi = 0; bvi < collectedEvidence.backup.length; bvi += 1) {
      var bev = collectedEvidence.backup[bvi];
      if (!evidenceMatchesPlugin(bev, plugin)) continue;
      matchedEvidenceKeys[evidenceKey(bev)] = true;
      backupEvidenceView.push(evidenceViewOf(bev, plugin.id));
      if (bev.role !== "culprit" && bev.riskCategory !== "rescue-anomaly") continue;
      var downgrade = "";
      if (bev.version && backupPluginVersion && bev.version !== backupPluginVersion) downgrade = "version-changed";
      else if (bev.payloadSha256 && backupPayloadSha && bev.payloadSha256 !== backupPayloadSha) downgrade = "payload-sha-changed";
      else if (!(bev.version && bev.version === backupPluginVersion) && !(bev.payloadSha256 && bev.payloadSha256 === backupPayloadSha)) downgrade = "missing-artifact-identity";
      else if (currentInstalledVersion && bev.version && currentInstalledVersion !== bev.version) downgrade = "current-installed-version-changed";
      else if (currentInstalledVersion && backupPluginVersion && currentInstalledVersion !== backupPluginVersion) downgrade = "current-installed-version-changed";
      if (downgrade) {
        historicalEvidenceView.push(evidenceViewOf(bev, plugin.id, downgrade));
        continue;
      }
      var frozenLabel = "备份创建时冻结证据（原始时间 " + String(bev.capturedAt || "unknown") + "）：" + bev.riskLabel;
      var frozenDetail = "备份创建时冻结证据（原始 capturedAt=" + String(bev.capturedAt || "unknown") +
        "，chainId=" + String(bev.chainId || "无") + "，index=" + (bev.chainIndex === null ? "无" : String(bev.chainIndex)) +
        "，版本=" + String(bev.version || "未知") + "）：" + bev.detail;
      addRisk(
        bev.riskCategory,
        frozenLabel,
        bev.riskSource,
        frozenDetail,
        bev.riskAction,
        {
          sourceType: bev.sourceType,
          evidenceStatus: "backup-snapshot",
          capturedAt: bev.capturedAt,
          originalCapturedAt: bev.capturedAt,
          chainId: bev.chainId,
          chainIndex: bev.chainIndex,
          version: bev.version,
          payloadSha256: bev.payloadSha256,
          evidenceRole: bev.role,
        }
      );
    }
    // 3) 历史证据单独展示，绝不进入当前风险项/风险令牌。
    for (var hvi = 0; hvi < collectedEvidence.historical.length; hvi += 1) {
      var hev = collectedEvidence.historical[hvi];
      if (!evidenceMatchesPlugin(hev, plugin)) continue;
      matchedEvidenceKeys[evidenceKey(hev)] = true;
      historicalEvidenceView.push(evidenceViewOf(hev, plugin.id, hev.downgradeReason || "historical"));
    }
    // 版本 / 平台 / Node / DSH 要求（r19.10：对齐上游 dsh-app-boot/plugin-compatibility.ts）
    var engines = {};
    if (meta.engines !== undefined) {
      if (!meta.engines || typeof meta.engines !== "object" || Array.isArray(meta.engines)) {
        addRisk("engine-metadata-invalid", "插件兼容元数据无法解析", "package.json", "package.json 的 engines 不是对象，无法证明兼容性", "排除该插件或修复 package.json 的 engines 声明后重新制作备份。");
        engines = null;
      } else {
        engines = meta.engines;
      }
    }
    if (engines) {
      if (Object.prototype.hasOwnProperty.call(engines, "dsh")) {
        // 上游规则：engines.dsh 存在时只按它判断，忽略 peerDependencies。
        var engineDsh = engines.dsh;
        if (typeof engineDsh !== "string") {
          addRisk("engine-metadata-invalid", "插件兼容元数据无法解析", "package.json", "engines.dsh 不是字符串，无法判断 DSH 兼容性", "排除该插件或修复 engines.dsh 声明后重新制作备份。");
        } else if (engineDsh.trim() === "") {
          addRisk("engine-metadata-invalid", "插件兼容元数据无法解析", "package.json", "engines.dsh 为空范围，上游视为不满足", "排除该插件或补齐 engines.dsh 声明。");
        } else {
          var dshEngineResult = evaluateSemverRange(compatDshVersion, engineDsh);
          if (!dshEngineResult.ok) {
            if (/^workspace:/.test(engineDsh.trim())) {
              addRisk("engine-incompatible", "DSH 版本要求不兼容", "package.json", "插件 engines.dsh 使用仅 peerDependencies 支持的 workspace 协议（" + engineDsh + "），上游明确视为不满足", "排除该插件或联系插件作者发布兼容版本。");
            } else {
              addRisk("engine-metadata-invalid", "插件兼容元数据无法解析", "package.json", "插件 engines.dsh=" + engineDsh + " 无法解析或当前 DSH 版本无法解析（" + dshEngineResult.reason + "）", "排除该插件或修复版本范围后重新制作备份。");
            }
          } else if (dshEngineResult.compatible !== true) {
            addRisk("engine-incompatible", "DSH 版本要求不兼容", "package.json", "插件要求 engines.dsh=" + engineDsh + "，当前 DSH " + compatDshVersion + "（semver includePrerelease:true 判定不满足）", "排除该插件或联系插件作者发布兼容版本。");
          }
        }
      } else if (Object.prototype.hasOwnProperty.call(meta, "peerDependencies")) {
        // 上游规则：无 engines.dsh 时检查 peerDependencies 中 @deepseek-ai/dsh 与 @deepseek-ai/dsh-*；
        // 仅 peer 支持 workspace:^ / workspace:~ / workspace:*（等价当前运行时版本）。
        var peers = meta.peerDependencies;
        if (!peers || typeof peers !== "object" || Array.isArray(peers)) {
          addRisk("engine-metadata-invalid", "插件兼容元数据无法解析", "package.json", "package.json 的 peerDependencies 不是对象，无法证明 DSH 兼容性", "排除该插件或修复 peerDependencies 声明后重新制作备份。");
        } else {
          var peerNames = Object.keys(peers).sort();
          for (var pni = 0; pni < peerNames.length; pni += 1) {
            var peerName = peerNames[pni];
            if (peerName !== "@deepseek-ai/dsh" && peerName.indexOf("@deepseek-ai/dsh-") !== 0) continue;
            var peerRange = peers[peerName];
            if (typeof peerRange !== "string") {
              addRisk("engine-metadata-invalid", "插件兼容元数据无法解析", "package.json", "peerDependencies[" + peerName + "] 不是字符串，无法判断 DSH 兼容性", "排除该插件或修复 peerDependencies 声明后重新制作备份。");
              continue;
            }
            var workspacePeer = peerRange === "workspace:^" || peerRange === "workspace:~" || peerRange === "workspace:*";
            var peerRequirement = workspacePeer ? compatDshVersion : peerRange;
            var peerResult = evaluateSemverRange(compatDshVersion, peerRequirement);
            if (!peerResult.ok) {
              if (workspacePeer) {
                addRisk("engine-metadata-invalid", "插件兼容元数据无法解析", "package.json", "peerDependencies[" + peerName + "]=" + peerRange + " 需要有效的当前 DSH 版本，但当前版本无法解析：" + compatDshVersion, "排除该插件或使用可确认的 DSH 运行时版本。");
              } else if (peerRange.trim() === "") {
                addRisk("engine-metadata-invalid", "插件兼容元数据无法解析", "package.json", "peerDependencies[" + peerName + "] 为空范围，上游视为不满足", "排除该插件或补齐 peerDependencies 声明。");
              } else {
                addRisk("engine-metadata-invalid", "插件兼容元数据无法解析", "package.json", "peerDependencies[" + peerName + "]=" + peerRange + " 无法解析或当前 DSH 版本无法解析（" + peerResult.reason + "）", "排除该插件或修复版本范围后重新制作备份。");
              }
            } else if (peerResult.compatible !== true) {
              addRisk("engine-incompatible", "DSH 版本要求不兼容", "package.json", "插件要求 " + peerName + "=" + peerRange + "（当前 DSH " + compatDshVersion + "，semver includePrerelease:true 判定不满足）", "排除该插件或联系插件作者发布兼容版本。");
            }
          }
        }
      }
      if (Object.prototype.hasOwnProperty.call(engines, "node")) {
        var engineNode = engines.node;
        if (typeof engineNode !== "string" || engineNode.trim() === "") {
          addRisk("engine-metadata-invalid", "插件兼容元数据无法解析", "package.json", "engines.node 不是有效字符串，无法判断 Node 兼容性", "排除该插件或修复 engines.node 声明后重新制作备份。");
        } else {
          var nodeResult = evaluateSemverRange(nodeVersion, engineNode);
          if (!nodeResult.ok) {
            addRisk("engine-metadata-invalid", "插件兼容元数据无法解析", "package.json", "engines.node=" + engineNode + " 无法解析或当前 Node 版本无法解析（" + nodeResult.reason + "）", "排除该插件或修复 engines.node 声明。");
          } else if (nodeResult.compatible !== true) {
            addRisk("engine-incompatible", "Node 版本要求不兼容", "package.json", "插件要求 engines.node=" + engineNode + "，当前 Node " + nodeVersion + "（semver includePrerelease:true 判定不满足）", "排除该插件或安装匹配的 Node 运行时。");
          }
        }
      }
    }
    var bundlePlatforms = null;
    if (meta.dsh !== undefined) {
      if (!meta.dsh || typeof meta.dsh !== "object" || Array.isArray(meta.dsh)) {
        addRisk("engine-metadata-invalid", "插件兼容元数据无法解析", "package.json", "package.json 的 dsh 字段不是对象，无法证明平台/兼容性", "排除该插件或修复 package.json 的 dsh 声明。");
      } else if (meta.dsh.bundle && Array.isArray(meta.dsh.bundle.platforms)) {
        bundlePlatforms = meta.dsh.bundle.platforms;
      } else if (meta.dsh.bundle && typeof meta.dsh.bundle === "object" && meta.dsh.bundle.platforms !== undefined) {
        addRisk("engine-metadata-invalid", "插件兼容元数据无法解析", "package.json", "dsh.bundle.platforms 不是数组，无法证明平台兼容性", "排除该插件或修复 dsh.bundle.platforms 声明。");
      }
    }
    if (bundlePlatforms && bundlePlatforms.length > 0) {
      var platformOk = bundlePlatforms.indexOf(platform) !== -1 || (platform === "linux" && bundlePlatforms.indexOf("wsl") !== -1);
      if (!platformOk) addRisk("engine-incompatible", "运行平台要求不兼容", "package.json", "插件声明 dsh.bundle.platforms=" + bundlePlatforms.join(",") + "，当前平台 " + platform, "排除该插件或使用受支持的平台。");
    }
    if (meta.os !== undefined && !Array.isArray(meta.os)) {
      addRisk("engine-metadata-invalid", "插件兼容元数据无法解析", "package.json", "package.json 的 os 不是数组，无法证明平台兼容性", "排除该插件或修复 os 声明。");
    } else if (Array.isArray(meta.os) && meta.os.length > 0 && meta.os.indexOf(platform) === -1) {
      addRisk("engine-incompatible", "操作系统要求不兼容", "package.json", "插件声明 os=" + meta.os.join(",") + "，当前平台 " + platform, "排除该插件或使用受支持的操作系统。");
    }
    if (meta.cpu !== undefined && !Array.isArray(meta.cpu)) {
      addRisk("engine-metadata-invalid", "插件兼容元数据无法解析", "package.json", "package.json 的 cpu 不是数组，无法证明架构兼容性", "排除该插件或修复 cpu 声明。");
    } else if (Array.isArray(meta.cpu) && meta.cpu.length > 0 && meta.cpu.indexOf(arch) === -1) {
      addRisk("engine-incompatible", "CPU 架构要求不兼容", "package.json", "插件声明 cpu=" + meta.cpu.join(",") + "，当前架构 " + arch, "排除该插件或使用受支持的架构。");
    }
    // 重复 patch 行 id
    const rowIds = patchRowIds[plugin.id] || [];
    for (var ri = 0; ri < rowIds.length; ri += 1) {
      var owners = rowOwner[rowIds[ri]] || [];
      if (owners.length > 1) {
        addRisk("duplicate-row-id", "插件行 id 重复冲突", "manifest", "行 id " + rowIds[ri] + " 同时出现在插件 " + owners.join("、") + " 的 patch 中", "卸载或排除其中一个冲突插件后再重启。");
        break;
      }
    }
    // 依赖声明缺失
    var missingDeps = collectMissingFor(plugin.id);
    if (missingDeps.length > 0) {
      addRisk("dependency-missing", "依赖声明缺失或引用目标不存在", "manifest", "缺少依赖：" + missingDeps.slice(0, 8).join("、") + (missingDeps.length > 8 ? " 等" : ""), "补齐依赖或卸载该插件；不要启用不完整插件。");
    }
    if (plugin.available === true && riskItems.length === 0) noFaultEvidenceCount += 1;
    if (riskItems.length > 0) {
      var categories = [];
      for (var rc = 0; rc < riskItems.length; rc += 1) if (categories.indexOf(riskItems[rc].category) === -1) categories.push(riskItems[rc].category);
      categories.sort();
      riskyPlugins.push({
        id: plugin.id,
        name: meta && typeof meta.name === "string" && meta.name.length > 0 ? meta.name : (plugin.name || plugin.id),
        version: plugin.version || "unknown",
        categories: categories,
        items: riskItems,
        action: "建议卸载/排除该插件：" + riskItems[0].action,
      });
    }
    pluginSummaries.push({
      id: plugin.id,
      name: meta && typeof meta.name === "string" && meta.name.length > 0 ? meta.name : (plugin.name || plugin.id),
      version: plugin.version || "unknown",
      bundle: plugin.bundle === true,
      status: plugin.available === true ? "restored-default-off" : "not-installed",
      defaultOff: true,
      disabledReason: plugin.bundle === true
        ? "未加入 profile dsh.profile.bundles，冷重启不会加载其 patch/入口"
        : "仅登记为 profile 依赖，未加入 bundles 且未写入任何启用行",
      reason: plugin.available === true ? "" : (plugin.issue || "payload 不可用，未安装"),
    });
  }
  // 当前运行时故障/旧备份证据未能匹配到任何可恢复插件时，单独列出，不归责、不进入风险令牌。
  for (var uci = 0; uci < collectedEvidence.current.length; uci += 1) {
    var uce = collectedEvidence.current[uci];
    if (matchedEvidenceKeys[evidenceKey(uce)]) continue;
    unmatchedEvidenceView.push(evidenceViewOf(uce, null, "current-runtime-unmatched-backup-plugin"));
  }
  for (var ubi = 0; ubi < collectedEvidence.backup.length; ubi += 1) {
    var ube = collectedEvidence.backup[ubi];
    if (matchedEvidenceKeys[evidenceKey(ube)]) continue;
    unmatchedEvidenceView.push(evidenceViewOf(ube, null, "backup-evidence-unmatched-current-plugin"));
  }
  for (var uhi = 0; uhi < collectedEvidence.historical.length; uhi += 1) {
    var uhe = collectedEvidence.historical[uhi];
    if (matchedEvidenceKeys[evidenceKey(uhe)]) continue;
    historicalEvidenceView.push(evidenceViewOf(uhe, null, "historical-unmatched"));
  }
  riskyPlugins.sort(function (a, b) { return a.id < b.id ? -1 : a.id > b.id ? 1 : 0; });
  for (var rj = 0; rj < riskyPlugins.length; rj += 1) {
    riskyPlugins[rj].items.sort(function (a, b) {
      var ka = a.category + "\u0000" + a.source + "\u0000" + a.evidence;
      var kb = b.category + "\u0000" + b.source + "\u0000" + b.evidence;
      return ka < kb ? -1 : ka > kb ? 1 : 0;
    });
  }
  var riskSignature = {
    backupSha: backupSha,
    risky: riskyPlugins.map(function (item) {
      return {
        id: item.id,
        name: item.name,
        version: item.version,
        categories: item.categories,
        items: item.items.map(function (it) { return { category: it.category, label: it.label, source: it.source, evidence: it.evidence, action: it.action }; }),
      };
    }),
  };
  var riskToken = util.sha256Buffer(Buffer.from(JSON.stringify(canonicalRiskValue(riskSignature)), "utf8"));
  return {
    hasPayload: hasPayload,
    legacyOnly: legacyOnly,
    installablePackages: installablePackages,
    plugins: pluginSummaries,
    legacyPlugins: legacyPlugins,
    skippedCurrentRescue: skippedCurrentRescue,
    riskyPlugins: riskyPlugins,
    riskyCount: riskyPlugins.length,
    riskToken: riskToken,
    riskFingerprint: riskToken,
    runtimeEvidence: runtimeEvidenceView.slice(0, 80),
    backupEvidence: backupEvidenceView.slice(0, 80),
    historicalEvidence: historicalEvidenceView.slice(0, 120),
    unmatchedEvidence: unmatchedEvidenceView.slice(0, 80),
    noFaultEvidenceCount: noFaultEvidenceCount,
    conflicts: conflicts,
    warnings: warnings,
    targetProfilePackageValid: targetProfile.valid === true,
    enableCandidates: enableCandidates,
    enableChecks: enableCheck,
  };
}

/** 清理增量链重建的临时目录（预览/执行结束一律清理；失败不掩盖原始错误）。 */
async function cleanupChainMaterialization(materialized) {
  if (!materialized || typeof materialized.tempDir !== "string" || materialized.tempDir.length === 0) return;
  try {
    await util.removeTreeStrict(materialized.tempDir);
  } catch (_) {
    // 临时目录清理失败不影响预览/恢复结果，残留位于 stagingRoot 内，后续清理会处理。
  }
}

/**
 * r19.17：DSHM 的 writer-lock 等运行时锁/临时事务状态不属于可恢复数据。
 * 旧备份若在 workpace 扫描中误包含它们，恢复时一律跳过（不删除目标现有锁，避免误删活跃锁）。
 * r19.18：候选路径扩展到 DSH_HOME/profile/workspace 根的 writer-lock；精确 realpath/符号链接
 * 等价的路径判定由 collectRuntimeLockEntries 使用 util.isRuntimeLockPath 完成。
 * r19.19：真机确认宿主真实 profile writer 锁为 <profile>/.dshm-writer-lock（空目录）；候选
 * 由 util.runtimeLockCandidates 统一提供，旧 writer-lock 仅兼容。
 */
function isRuntimeLockTarget(paths, targetPath) {
  if (!paths || typeof paths.home !== "string" || paths.home.length === 0) return false;
  var candidates = util.runtimeLockCandidates(paths);
  for (var i = 0; i < candidates.length; i += 1) {
    if (targetPath === candidates[i].path || util.isInsidePath(candidates[i].path, targetPath)) return true;
  }
  return false;
}

/** 读取旧备份中候选锁条目的内容（仅小型文件），判断是否像 writer-lock 记录。 */
async function lockEntryLooksLikeLock(entryName, entrySize, stagingDir, sourceZipPath) {
  var fileName = basename(entryName);
  if (util.isWriterLockRecordName(fileName)) return true;
  if (Number.isFinite(entrySize) && entrySize > 4096) return false;
  var bytes = null;
  var stagedPath = stagingDir ? join(stagingDir, entryName) : null;
  try {
    if (stagedPath && await util.pathExists(stagedPath)) {
      var stagedInfo = await stat(stagedPath);
      if (!stagedInfo.isFile() || stagedInfo.size > 4096) return false;
      bytes = await readFile(stagedPath);
    } else if (typeof sourceZipPath === "string" && sourceZipPath.length > 0) {
      bytes = await readZipEntry(sourceZipPath, entryName);
      if (bytes.length > 4096) return false;
    }
  } catch (_) {
    return false;
  }
  if (!bytes) return false;
  return util.looksLikeWriterLockRecord(fileName, bytes);
}

/**
 * r19.19：在预览/执行/复验中统一识别“旧备份/新备份内容里的 writer-lock 条目”
 * （宿主真实 `.dshm-writer-lock` 与旧 `writer-lock`）。
 * 判别顺序（全部只读）：
 *   1. 源工作区/映射后目标路径落在候选锁路径内（含 realpath/符号链接等价、祖先目录）；
 *   2. 插件 payload 相对路径含 writer-lock 段；
 *   3. 工作区相对路径含 writer-lock 段，且该段对应文件内容像锁记录（owner/pid/JSON），
 *      则整棵 writer-lock 子树都排除（避免只漏掉其中一个文件）。
 * 返回 { entries, byEntry, workspaceCount, pluginCount }；不包含任何文件内容或 token。
 */
async function collectRuntimeLockEntries(paths, manifest, mapping, options) {
  var settings = options && typeof options === "object" ? options : {};
  var entries = [];
  var byEntry = {};
  var pending = [];
  var workspaceFiles = workspaceRestoreGroups(manifest);
  for (var gi = 0; gi < workspaceFiles.length; gi += 1) {
    var group = workspaceFiles[gi];
    var files = Array.isArray(group.files) ? group.files : [];
    var groupTarget = mappingLookup(mapping, group.workspacePath);
    var groupRootLocked = await util.isRuntimeLockPath(paths, group.workspacePath) ||
      (groupTarget !== null && await util.isRuntimeLockPath(paths, groupTarget)) ||
      isRuntimeLockTarget(paths, group.workspacePath) ||
      (groupTarget !== null && isRuntimeLockTarget(paths, groupTarget));
    for (var fi = 0; fi < files.length; fi += 1) {
      var fileDecl = files[fi];
      var rel = typeof fileDecl.rel === "string" ? fileDecl.rel : "";
      var hasLockSegment = util.pathHasWriterLockSegment(rel);
      var pathLocked = groupRootLocked;
      if (!pathLocked && hasLockSegment) {
        var sourceFile = join(group.workspacePath, rel);
        var targetFile = groupTarget === null ? null : join(groupTarget, rel);
        pathLocked = await util.isRuntimeLockPath(paths, sourceFile) ||
          (targetFile !== null && await util.isRuntimeLockPath(paths, targetFile)) ||
          isRuntimeLockTarget(paths, sourceFile) ||
          (targetFile !== null && isRuntimeLockTarget(paths, targetFile));
      }
      pending.push({
        kind: "workspace",
        entry: fileDecl.entry,
        rel: rel,
        size: Number.isFinite(fileDecl.size) ? fileDecl.size : null,
        groupIndex: gi,
        groupKey: "ws:" + gi,
        pathLocked: pathLocked,
        hasLockSegment: hasLockSegment,
        reason: "",
      });
    }
  }
  var payloads = Array.isArray(manifest.contents.pluginPayloads) ? manifest.contents.pluginPayloads : [];
  for (var pi = 0; pi < payloads.length; pi += 1) {
    var payload = payloads[pi];
    var pkgId = payload && typeof payload.id === "string" ? payload.id : "plugin-" + pi;
    var pkgFiles = payload && Array.isArray(payload.files) ? payload.files : [];
    for (var pfi = 0; pfi < pkgFiles.length; pfi += 1) {
      var pfile = pkgFiles[pfi];
      var prel = typeof pfile.path === "string" ? pfile.path : "";
      pending.push({
        kind: "plugin",
        entry: pfile.entry,
        rel: prel,
        size: Number.isFinite(pfile.size) ? pfile.size : null,
        groupIndex: pi,
        groupKey: "pkg:" + pkgId,
        pluginId: pkgId,
        pathLocked: false,
        hasLockSegment: util.pathHasWriterLockSegment(prel),
        reason: "",
      });
    }
  }
  var lockedPrefixes = {};
  for (var a = 0; a < pending.length; a += 1) {
    var item = pending[a];
    if (item.pathLocked) {
      item.reason = "运行时锁路径（.dshm-writer-lock/writer-lock）不恢复";
      continue;
    }
    if (item.kind === "plugin" && item.hasLockSegment) {
      item.reason = "插件 payload 中的运行时锁（.dshm-writer-lock/writer-lock）不恢复";
      continue;
    }
    if (item.hasLockSegment) {
      // 宿主真实锁名 `.dshm-writer-lock` 是专用隐藏目录名，旧备份/旧路径中出现时整棵子树排除。
      if (util.pathHasHostWriterLockSegment(item.rel)) {
        item.reason = "旧备份中的宿主 writer-lock（.dshm-writer-lock）不恢复";
        var hostPrefix = util.writerLockSegmentPrefix(item.rel);
        if (hostPrefix) lockedPrefixes[item.groupKey + "|" + hostPrefix] = true;
        continue;
      }
      var looks = await lockEntryLooksLikeLock(item.entry, item.size, settings.stagingDir || null, settings.sourceZipPath || null);
      if (looks) {
        item.reason = "旧备份中的 writer-lock 内容不恢复";
        var prefix = util.writerLockSegmentPrefix(item.rel);
        if (prefix) lockedPrefixes[item.groupKey + "|" + prefix] = true;
      }
    }
  }
  for (var b = 0; b < pending.length; b += 1) {
    var other = pending[b];
    if (other.reason || !other.hasLockSegment) continue;
    var otherPrefix = util.writerLockSegmentPrefix(other.rel);
    if (otherPrefix && lockedPrefixes[other.groupKey + "|" + otherPrefix] === true) {
      other.reason = other.kind === "plugin" ? "插件 payload 中的运行时锁（.dshm-writer-lock/writer-lock）不恢复" : "旧备份中的 writer-lock 内容不恢复";
    }
  }
  var workspaceCount = 0;
  var pluginCount = 0;
  for (var c = 0; c < pending.length; c += 1) {
    var finalItem = pending[c];
    if (!finalItem.reason) continue;
    entries.push({
      entry: finalItem.entry,
      rel: finalItem.rel,
      kind: finalItem.kind,
      pluginId: finalItem.pluginId || null,
      reason: finalItem.reason,
    });
    byEntry[finalItem.entry] = {
      rel: finalItem.rel,
      kind: finalItem.kind,
      pluginId: finalItem.pluginId || null,
      reason: finalItem.reason,
    };
    if (finalItem.kind === "workspace") workspaceCount += 1;
    else pluginCount += 1;
  }
  return { entries: entries, byEntry: byEntry, workspaceCount: workspaceCount, pluginCount: pluginCount };
}

function lockEntriesSignature(entries) {
  if (!Array.isArray(entries)) return "[]";
  return JSON.stringify(entries.map(function (item) {
    return [String(item.entry || ""), String(item.kind || ""), String(item.reason || ""), String(item.pluginId || "")];
  }).sort());
}

function lockEntryKindSummary(info) {
  if (!info || !Array.isArray(info.entries) || info.entries.length === 0) return "";
  return "workspace=" + (info.workspaceCount || 0) + "，plugin=" + (info.pluginCount || 0);
}

async function finishRuntimeWriterLocks(prepared, logger) {
  var release = await util.releaseRestoreWriterLocks(prepared);
  if (logger && release && Array.isArray(release.results)) {
    for (var i = 0; i < release.results.length; i += 1) {
      var item = release.results[i];
      if (item.released === true) {
        try { logger.info("r19.18 writer-lock：恢复任务已释放本任务 writer-lock：" + item.path); } catch (_) { /* ignore */ }
      } else if (item.ok !== true) {
        try { logger.error("r19.18 writer-lock：恢复任务 writer-lock 释放未确认：" + item.path + "：" + (item.error || item.reason || "unknown")); } catch (_) { /* ignore */ }
      }
    }
  }
  return release;
}

function buildRuntimeLockReport(prepared, runtimeLockInfo, release, pruneFailures, prunedEntries) {
  var info = runtimeLockInfo && typeof runtimeLockInfo === "object" ? runtimeLockInfo : { entries: [], workspaceCount: 0, pluginCount: 0 };
  var prep = prepared && typeof prepared === "object" ? prepared : null;
  var entries = Array.isArray(info.entries) ? info.entries : [];
  return {
    primaryPath: prep && prep.primaryPath ? prep.primaryPath : null,
    // r19.18 默认不新建 writer-lock；只接管/隔离本插件恢复任务自己创建或遗留的锁。
    acquiredByThisTask: false,
    adoptedTaskLocks: prep && Number.isSafeInteger(prep.adopted) ? prep.adopted : 0,
    taskOwned: !!(prep && prep.adopted > 0),
    releasedCount: release && Number.isSafeInteger(release.releasedCount) ? release.releasedCount : 0,
    releaseOk: release ? release.ok === true : true,
    releaseResults: release && Array.isArray(release.results) ? release.results.slice(0, 10) : [],
    preExisting: prep && Array.isArray(prep.diagnostics) ? prep.diagnostics.slice(0, 10) : [],
    quarantined: prep && Array.isArray(prep.quarantined) ? prep.quarantined.slice(0, 10) : [],
    skippedBackupLocks: {
      count: entries.length,
      workspaceFiles: info.workspaceCount || 0,
      pluginFiles: info.pluginCount || 0,
      entries: entries.slice(0, 20).map(function (item) {
        return { rel: item.rel, kind: item.kind, reason: item.reason };
      }),
    },
    prunedStagingEntries: Number.isSafeInteger(prunedEntries) ? prunedEntries : 0,
    pruneFailures: Array.isArray(pruneFailures) ? pruneFailures.slice(0, 10) : [],
    warnings: prep && Array.isArray(prep.warnings) ? prep.warnings.slice(0, 20) : [],
  };
}

/** 仅在确有锁相关证据时追加到 reportText，避免普通恢复文本膨胀；不输出 token/文件内容。 */
function buildRuntimeLockText(summary) {
  if (!summary || typeof summary !== "object") return "";
  var lines = [];
  var skipped = summary.skippedBackupLocks && summary.skippedBackupLocks.count > 0 ? summary.skippedBackupLocks.count : 0;
  var preExisting = Array.isArray(summary.preExisting) ? summary.preExisting : [];
  var notable = preExisting.filter(function (item) { return item && item.state !== "absent" && item.action !== "none"; });
  var quarantined = Array.isArray(summary.quarantined) ? summary.quarantined : [];
  if (skipped === 0 && notable.length === 0 && quarantined.length === 0 && summary.releaseOk !== false) return "";
  if (skipped > 0) {
    lines.push("备份内容中的运行时锁（writer-lock）" + skipped + " 项已一致排除（解包后剪除/写入跳过/复验跳过），未恢复到目标。");
  }
  for (var i = 0; i < quarantined.length; i += 1) {
    lines.push("本插件旧恢复锁已隔离：" + quarantined[i].from + " → " + quarantined[i].to);
  }
  for (var j = 0; j < notable.length; j += 1) {
    var item = notable[j];
    if (item.action === "adopted-release-on-exit") {
      lines.push("本进程遗留的恢复任务 writer-lock 已接管，恢复结束时释放：" + item.path);
    } else if (item.action === "quarantined") {
      lines.push("陈旧 writer-lock 已隔离：" + item.path + " → " + (item.quarantinedTo || "quarantine"));
    } else if (item.action === "kept-untouched") {
      lines.push(
        "目标已有 writer-lock 未抢占（" + (item.state || "existing") + "，owner=" + (item.owner || "unknown") +
          (item.pid === null || item.pid === undefined ? "" : "，pid=" + item.pid) + "）：保留原状 " + item.path
      );
    }
  }
  if (summary.releaseOk === false) {
    var reasons = (summary.releaseResults || []).filter(function (item) { return item && item.ok !== true; }).map(function (item) {
      return item.path + "：" + (item.error || item.reason || "release-failed");
    });
    lines.push("本次恢复任务 writer-lock 释放未确认：" + (reasons.join("；") || "release-failed"));
  }
  return lines.length > 0 ? "\n运行时锁（writer-lock）：" + lines.join("；") : "";
}

/** 递归按键排序，得到与键顺序无关的语义表示（清单逻辑身份比较用）。 */
function canonicalManifestValue(value) {
  if (Array.isArray(value)) return value.map(canonicalManifestValue);
  if (value !== null && typeof value === "object") {
    var out = {};
    var keys = Object.keys(value).sort();
    for (var i = 0; i < keys.length; i += 1) out[keys[i]] = canonicalManifestValue(value[keys[i]]);
    return out;
  }
  return value;
}

/** 还原后重建清单的“逻辑身份”，旧清单缺失工作区范围等同于 included。 */
function manifestLogicalIdentity(manifest) {
  if (!fmt.isObject(manifest)) return "";
  var picked = {
    format: manifest.format,
    formatVersion: manifest.formatVersion,
    kind: manifest.kind,
    subtype: manifest.subtype,
    backupAction: manifest.backupAction,
    workspaceScope: workspaceScopeOf(manifest),
    createdAt: manifest.createdAt,
    source: manifest.source,
    stats: manifest.stats,
    contents: manifest.contents,
    exclusions: manifest.exclusions,
    warnings: manifest.warnings,
    health: manifest.health,
    faultEvidence: manifest.faultEvidence,
  };
  try {
    return JSON.stringify(canonicalManifestValue(picked));
  } catch (_) {
    return "";
  }
}

/**
 * 只读检查 + 预览（带增量链临时目录清理的包装层）。
 * 成功返回 { ok, preview, internal }；致命错误抛带 code 的错误。
 * 预览阶段不写任何目标数据（只读 zip、stat/access 目标）；增量目标会在 stagingRoot 下重建
 * 独立全量临时快照，返回前（无论成功或抛错）一律清理。
 */
export async function inspectBackup(runtime, fileInput, options) {
  var chainState = { materializedChain: null };
  try {
    return await inspectBackupWithChain(runtime, fileInput, options, chainState);
  } finally {
    await cleanupChainMaterialization(chainState.materializedChain);
  }
}

/**
 * 只读检查 + 预览实现。成功返回 { ok, preview, internal }；致命错误抛带 code 的错误。
 * 预览阶段不写任何目标数据（只读 zip、stat/access 目标）。
 */
async function inspectBackupWithChain(runtime, fileInput, options, chainState) {
  var paths = runtime.paths;
  var inspectLimits = options && typeof options === "object" && options.limits && typeof options.limits === "object" ? options.limits : {};
  var inspectProgress = options && typeof options.onProgress === "function" ? options.onProgress : null;
  var lastInspectProgress = 0;
  function reportProgress(percent, message) {
    if (!inspectProgress) return;
    var value = Math.max(0, Math.min(100, Math.round(percent)));
    if (value <= lastInspectProgress && value < 100) return;
    lastInspectProgress = value;
    try {
      inspectProgress(value, message);
    } catch (_) {
      // 进度回调异常不得破坏预览
    }
  }
  reportProgress(2, "读取备份文件");
  var resolvedBackup = await util.resolveBackupFileInput(paths, fileInput);
  var filePath = resolvedBackup.path;
  var fileInfo = await stat(filePath);
  if (!fileInfo.isFile()) throw util.errorWithCode("BACKUP_FILE_INVALID", "不是普通文件", 400);

  reportProgress(5, "解析 ZIP 中央目录");
  var listed = null;
  try {
    listed = await listZip(filePath);
  } catch (error) {
    // r19.15：无法解析的 ZIP（截断/损坏）统一按完整性校验失败（422）拒绝，不把底层 ZIP_* 异常漏给上层。
    throw util.errorWithCode("BACKUP_INTEGRITY_FAILED", "备份包无法解析（ZIP 结构损坏或被截断）：" + util.errText(error), 422);
  }
  for (var i = 0; i < listed.entries.length; i += 1) {
    if (!fmt.isSafeZipEntryName(listed.entries[i].name)) {
      throw util.errorWithCode("BACKUP_UNSAFE_ENTRY", "备份包含不安全路径：" + listed.entries[i].name, 422);
    }
  }
  var manifestBytes;
  try {
    manifestBytes = await readZipEntry(filePath, fmt.MANIFEST_ENTRY);
  } catch (error) {
    throw util.errorWithCode("BACKUP_MANIFEST_MISSING", "备份包缺少 manifest.json：" + util.errText(error), 422);
  }
  var manifest;
  try {
    manifest = JSON.parse(manifestBytes.toString("utf8"));
  } catch (error) {
    throw util.errorWithCode("BACKUP_MANIFEST_INVALID", "manifest.json 不是合法 JSON", 422);
  }
  var manifestCheck = fmt.validateManifest(manifest, inspectLimits);
  if (!manifestCheck.ok) {
    throw util.errorWithCode("BACKUP_MANIFEST_INVALID", "manifest 校验失败：" + manifestCheck.errors.slice(0, 8).join(","), 422);
  }
  var manifestLimit = Number.isSafeInteger(inspectLimits.maxManifestBytes) && inspectLimits.maxManifestBytes > 0
    ? Math.min(inspectLimits.maxManifestBytes, fmt.MAX_MANIFEST_BYTES)
    : fmt.MAX_MANIFEST_BYTES;
  if (manifestBytes.length > manifestLimit) {
    throw util.errorWithCode("ZIP_LIMIT", "manifest.json 大小 " + manifestBytes.length + " 超过检查上限 " + manifestLimit, 422);
  }
  reportProgress(8, "读取 manifest.json");
  var manifestSha = util.sha256Buffer(manifestBytes);
  var originalManifest = manifest;
  var originalManifestSha = manifestSha;
  var subtype = fmt.backupSubtypeOf(manifest);
  var sourceKind = subtype === "incremental" ? "incremental" : "full";
  var materializedChain = null;
  var sourceZipPath = filePath;
  var sourceManifest = manifest;
  var actualSha = null;
  if (sourceKind === "incremental") {
    // r19.15 增量基线：先完整校验整条链并重建“独立全量逻辑快照”，后续所有只读检查
    // （版本/目标/冲突/插件风险/计数）与执行恢复都基于重建快照；原始 target 的 SHA/旁文件另行核对。
    reportProgress(10, "校验增量链并重建完整逻辑快照");
    materializedChain = await materializeChainSnapshot(paths, filePath, {
      limits: inspectLimits,
      onProgress: function (percent, message) {
        reportProgress(10 + (Math.max(0, Math.min(100, percent)) / 100) * 58, String(message || "校验增量链并重建完整逻辑快照"));
      },
    });
    if (chainState) chainState.materializedChain = materializedChain;
    if (!materializedChain || materializedChain.ok !== true || typeof materializedChain.zipPath !== "string") {
      throw util.errorWithCode("BACKUP_CHAIN_INVALID", "增量链重建失败，拒绝预览", 422);
    }
    sourceZipPath = materializedChain.zipPath;
    sourceManifest = materializedChain.manifest;
    manifest = sourceManifest;
    reportProgress(70, "增量链校验与重建完成");
    // 同次权威链校验已流式计算原 ZIP SHA 与旁文件；绑定最先读到的目标清单，不能误用重建 ZIP 或链头 SHA。
    var chainTargetNow = Array.isArray(materializedChain.chain) ? materializedChain.chain[materializedChain.chain.length - 1] : null;
    if (!chainTargetNow || chainTargetNow.file !== filePath || chainTargetNow.size !== fileInfo.size || chainTargetNow.manifestSha !== originalManifestSha) {
      throw util.errorWithCode("BACKUP_CHANGED", "增量备份文件在预览校验期间发生变化，请重试", 409);
    }
    if (workspaceScopeOf(manifest) !== workspaceScopeOf(originalManifest)) {
      throw util.errorWithCode("BACKUP_CHAIN_INVALID", "重建快照的工作区文件范围与原清单不一致，拒绝预览", 422);
    }
    actualSha = chainTargetNow.sha256;
    manifestSha = originalManifestSha;
    reportProgress(92, "核对旁文件完成");
  } else {
    // 全量/v1：保持既有逐条校验流程（byte-for-byte 兼容）。
    reportProgress(10, "开始逐条校验备份条目");
    var hashes = await hashZipEntries(filePath, {
      onProgress: function (done, total, info) {
        if (total > 0) {
          reportProgress(10 + Math.floor((done / total) * 60), "逐条校验 " + String((info && info.entry) || "") + "（" + done + "/" + total + " 字节）");
        }
      },
    });
    reportProgress(70, "逐条校验完成");
    var byName = {};
    for (var h = 0; h < hashes.entries.length; h += 1) byName[hashes.entries[h].name] = hashes.entries[h];
    var expected = fmt.expectedPayloadHashes(manifest);
    var expectedNames = Object.keys(expected);
    var integrityErrors = [];
    for (var e = 0; e < expectedNames.length; e += 1) {
      var expectedName = expectedNames[e];
      var actualItem = byName[expectedName];
      if (!actualItem) integrityErrors.push("缺少文件：" + expectedName);
      else if (actualItem.sha256 !== expected[expectedName]) integrityErrors.push("SHA-256 不一致：" + expectedName);
    }
    var allowedEntries = {};
    allowedEntries[fmt.MANIFEST_ENTRY] = true;
    allowedEntries[fmt.PLUGIN_INVENTORY_ENTRY] = true;
    for (var ae = 0; ae < expectedNames.length; ae += 1) allowedEntries[expectedNames[ae]] = true;
    for (var he = 0; he < hashes.entries.length; he += 1) {
      if (!Object.prototype.hasOwnProperty.call(allowedEntries, hashes.entries[he].name)) {
        integrityErrors.push("未预期条目：" + hashes.entries[he].name);
      }
    }
    if (integrityErrors.length > 0) {
      throw util.errorWithCode("BACKUP_INTEGRITY_FAILED", "备份包完整性校验失败：" + integrityErrors.slice(0, 8).join("；"), 422);
    }
    actualSha = await util.sha256File(filePath, function (done, total) {
      if (total > 0) reportProgress(70 + Math.floor((done / total) * 20), "整包 SHA-256（" + done + "/" + total + " 字节）");
    });
    reportProgress(90, "整包 SHA-256 完成");
    var sidecarSha = null;
    try {
      var sidecar = await readFile(filePath + ".sha256", "utf8");
      var sidecarMatch = /^([0-9a-f]{64})/.exec(sidecar);
      if (sidecarMatch) sidecarSha = sidecarMatch[1];
    } catch (_) {
      sidecarSha = null;
    }
    if (sidecarSha !== null && sidecarSha !== actualSha) {
      throw util.errorWithCode("BACKUP_INTEGRITY_FAILED", "备份包与 .sha256 旁文件不一致（包可能被篡改或传输损坏）", 422);
    }
    sourceZipPath = filePath;
    sourceManifest = manifest;
    reportProgress(92, "核对旁文件完成");
  }

  reportProgress(93, "目标预检：读取目标实例状态");
  var target = await readTargetState(paths);
  if (!target.fresh) throw util.errorWithCode("TARGET_NOT_FRESH", freshTargetFailure(target), 409);
  var sourceRegistry = manifest.contents.workspaceRegistry;
  var verifiedSourceRegistry = sourceRegistry
    ? readVerifiedRegistryProjection(await readZipEntry(sourceZipPath, sourceRegistry.entry), sourceRegistry) : null;
  var sourceRegistryProjection = verifiedSourceRegistry ? verifiedSourceRegistry.projection : null;
  var sourceRegistryVersion = sourceRegistryProjection ? sourceRegistryProjection.version : null;
  var targetVersions = util.collectVersionInfo(paths);
  var versionEvidence = restoreWorkspaceVersions(manifest.source, targetVersions, sourceRegistryVersion);
  var versionCheck = versionEvidence.comparison;
  // r17 版本分类：
  //   · exact        → 同版本流程，不要求额外跨版本确认；
  //   · core-mismatch→ 允许生成只读预览，但必须由用户逐项阅读风险后显式跨版本确认；
  //   · format-mismatch / unknown → 仍然 fail closed，不生成可提交的预览。
  // 不提供任何“版本不匹配放行”开关，也不改写 manifest 版本号。
  if (versionCheck.level === "format-mismatch") {
    throw util.errorWithCode("BACKUP_FORMAT_INCOMPATIBLE", "会话/工作区格式版本不兼容，拒绝恢复：" + versionCheck.warnings.join("；"), 422);
  }
  if (versionCheck.level === "unknown") {
    throw util.errorWithCode(
      "BACKUP_VERSION_UNKNOWN",
      "核心版本或数据格式版本未确认，禁止恢复（fail closed）：" + versionCheck.warnings.join("；"),
      422
    );
  }
  if (versionCheck.level !== "exact" && versionCheck.level !== "core-mismatch") {
    throw util.errorWithCode("BACKUP_VERSION_UNKNOWN", "无法确认版本关系，禁止恢复：" + versionCheck.warnings.join("；"), 422);
  }
  if (versionCheck.level === "core-mismatch" && versionCheck.crossVersionAllowed !== true) {
    // 核心不同但格式不能确认一致：不生成跨版本可提交预览。
    throw util.errorWithCode(
      "BACKUP_FORMAT_INCOMPATIBLE",
      "核心版本不一致且数据格式无法确认一致，禁止跨版本恢复：" + versionCheck.warnings.join("；"),
      422
    );
  }
  var crossVersionRequired = versionCheck.level === "core-mismatch";
  var restoreMode = crossVersionRequired ? fmt.RESTORE_MODE_CROSS_VERSION : fmt.RESTORE_MODE_EXACT;
  var workspaceScope = workspaceScopeOf(manifest);
  var sourcePaths = [];
  var seen = {};
  var workspaces = Array.isArray(manifest.contents.workspaces) ? manifest.contents.workspaces : [];
  for (var w = 0; w < workspaces.length; w += 1) {
    var workspacePath = workspaces[w].path;
    if (fmt.isAbsolutePosixPath(workspacePath) && !seen[workspacePath]) {
      seen[workspacePath] = true;
      sourcePaths.push(workspacePath);
    }
  }
  if (sourceRegistryProjection) {
    // Old v3 backups may omit workspace paths from the manifest; all restored
    // environment directory resources must still go through normal path mapping.
    Object.values(sourceRegistryProjection.workspaces).forEach(function (record) {
      record.resourcePaths.forEach(function (sourcePath) {
        if (!seen[sourcePath]) {
          seen[sourcePath] = true;
          sourcePaths.push(sourcePath);
        }
      });
    });
  }
  var sessions = Array.isArray(manifest.contents.sessions) ? manifest.contents.sessions : [];
  for (var s = 0; s < sessions.length; s += 1) {
    var sessionCwd = sessions[s].cwd;
    if (fmt.isAbsolutePosixPath(sessionCwd) && !seen[sessionCwd]) {
      seen[sessionCwd] = true;
      sourcePaths.push(sessionCwd);
    }
  }
  var mappingResult = await buildTargetMapping(paths, sourcePaths);
  var mapping = mappingResult.mapping;
  if (sourceRegistryVersion === fmt.ENVIRONMENT_WORKSPACE_DOMAIN_VERSION) {
    var registryPlan = fmt.rewriteWorkspaceRegistry(verifiedSourceRegistry.registry, mapping);
    if (!registryPlan.ok) throw util.errorWithCode("RESTORE_REGISTRY_INVALID", "无法预览工作区注册表改写：" + registryPlan.errors.slice(0, 6).join("；"), 422);
  }
  var warnings = versionCheck.warnings.concat(mappingResult.warnings);
  if (crossVersionRequired) {
    warnings.unshift(
      "跨版本恢复：核心版本不一致，本次不属于同版本恢复。写入成功只代表文件级复验通过，不代表目标核心已通过兼容性验收。"
    );
  }
  if (workspaceScope === "excluded") {
    warnings.push("此备份不包含工作区文件；恢复时不会写入工作区文件，也不会删除目标已有的工作区文件。工作区注册表及会话仍会按原流程映射和恢复。");
  }

  reportProgress(95, "目标预检：恢复映射与冲突检查");
  // r19.18：统一识别备份内容中的 writer-lock 条目（解包/写入/复验/预览冲突共用同一集合）。
  var runtimeLockInfo = await collectRuntimeLockEntries(paths, manifest, mapping, { sourceZipPath: sourceZipPath });
  if (runtimeLockInfo.entries.length > 0) {
    warnings.push(
      "备份包含运行时锁内容（writer-lock）" + runtimeLockInfo.entries.length + " 项：将在解包后剪除、写入跳过、最终复验跳过，不恢复到目标；" +
        "不会删除目标已有锁"
    );
  }
  // 目标冲突（只读；预览与执行前重新检查共用同一套规则）
  var conflictResult = await collectRestoreConflicts(runtime, manifest, mapping, target, runtimeLockInfo.byEntry);
  var conflicts = conflictResult.conflicts;
  var skippedSessions = conflictResult.skippedSessions;
  reportProgress(96, "插件分析：payload 预检与风险证据");
  // r19.9：插件 payload 预检/风险证据/默认关闭恢复与风险确认令牌（只读，不写目标）。
  var pluginAnalysis = await analyzePluginRestore(runtime, manifest, sourceZipPath, { sha256: actualSha });
  conflicts = conflicts.concat(pluginAnalysis.conflicts);
  warnings = warnings.concat(pluginAnalysis.warnings);

  // 磁盘空间预估（只读 statfs）
  var freeBytes = await util.statfsFreeBytes(paths.home);
  // 不信任 manifest.stats：按 contents 声明逐项汇总，和 validateManifest 同口径。
  var neededBytes = fmt.summarizeManifestPayload(manifest).bytes;
  if (freeBytes !== null && neededBytes > 0 && freeBytes < neededBytes * 2 + 32 * 1024 * 1024) {
    warnings.push("磁盘剩余空间可能不足：需要约 " + fmt.formatBytes(neededBytes * 2) + "，可用 " + fmt.formatBytes(freeBytes));
  }

  var workspaceFiles = workspaceRestoreGroups(manifest);
  var counts = {
    sessions: sessions.length,
    restorableSessions: sessions.filter(function (item) { return item.complete === true; }).length,
    workspaces: workspaces.length,
    workspaceFiles: workspaceFiles.reduce(function (sum, item) { return sum + (Array.isArray(item.files) ? item.files.length : 0); }, 0) - runtimeLockInfo.workspaceCount,
    attachments: Array.isArray(manifest.contents.attachments) ? manifest.contents.attachments.length : 0,
    plugins: pluginAnalysis.plugins.length,
    legacyPlugins: pluginAnalysis.legacyPlugins.length,
    riskyPlugins: pluginAnalysis.riskyCount,
    totalBytes: neededBytes,
    runtimeLockFiles: runtimeLockInfo.entries.length,
  };
  reportProgress(98, "预览结果汇总与校验完成");
  var previewId = "preview-" + util.randomSuffix();
  var sourceVersions = fmt.pickVersionFields(versionEvidence.source);
  var targetVersionFields = fmt.pickVersionFields(targetVersions);
  // r19.15：增量来源信息（全量/v1 也给出同形结构，isIncremental=false；chainId 仅 v2 基线有）。
  var chainMembers = [];
  if (sourceKind === "incremental" && materializedChain && Array.isArray(materializedChain.chain)) {
    chainMembers = materializedChain.chain.map(function (item) { return { name: item.name, sha256: item.sha256, size: item.size }; });
  }
  var incrementalInfo = sourceKind === "incremental"
    ? {
        chainId: originalManifest.incremental && typeof originalManifest.incremental.chainId === "string"
          ? originalManifest.incremental.chainId
          : (materializedChain && materializedChain.chainResult ? materializedChain.chainResult.chainId : null),
        index: originalManifest.incremental && Number.isSafeInteger(originalManifest.incremental.index)
          ? originalManifest.incremental.index
          : Math.max(0, chainMembers.length - 1),
        isIncremental: true,
        chainLength: chainMembers.length,
        members: chainMembers,
        chainFingerprint: materializedChain ? materializedChain.chainFingerprint || null : null,
        snapshotSha256: materializedChain ? materializedChain.snapshotSha256 || null : null,
        snapshotSize: materializedChain ? materializedChain.snapshotSize || null : null,
      }
    : {
        chainId: originalManifest && originalManifest.incremental && typeof originalManifest.incremental.chainId === "string"
          ? originalManifest.incremental.chainId
          : null,
        index: originalManifest && originalManifest.incremental && Number.isSafeInteger(originalManifest.incremental.index)
          ? originalManifest.incremental.index
          : 0,
        isIncremental: false,
        chainLength: 1,
        members: [{ name: basename(filePath), sha256: actualSha, size: fileInfo.size }],
        chainFingerprint: null,
      };
  var preview = {
    previewId: previewId,
    file: filePath,
    name: filePath.split("/").pop(),
    size: fileInfo.size,
    sha256: actualSha,
    manifestSha: manifestSha,
    formatVersion: originalManifest.formatVersion,
    subtype: subtype,
    sourceKind: sourceKind,
    workspaceScope: workspaceScope,
    incremental: incrementalInfo,
    targetFingerprint: target.targetFingerprint,
    verified: true,
    verifiedAt: util.nowIso(),
    manifest: {
      format: manifest.format,
      formatVersion: manifest.formatVersion,
      subtype: subtype,
      kind: manifest.kind,
      createdAt: manifest.createdAt,
      source: manifest.source,
      warnings: Array.isArray(manifest.warnings) ? manifest.warnings : [],
      exclusions: Array.isArray(manifest.exclusions) ? manifest.exclusions : [],
    },
    counts: counts,
    runtimeLocks: {
      count: runtimeLockInfo.entries.length,
      workspaceFiles: runtimeLockInfo.workspaceCount,
      pluginFiles: runtimeLockInfo.pluginCount,
      entries: runtimeLockInfo.entries.slice(0, 20).map(function (item) {
        return { rel: item.rel, kind: item.kind, reason: item.reason };
      }),
    },
    mapping: mapping,
    targetFresh: target.fresh,
    targetFreshReasons: target.freshReasons,
    skippedSessions: skippedSessions,
    conflicts: conflicts,
    warnings: warnings,
    // r17 版本/跨版本字段：全部由服务端根据实际 manifest 与本机版本计算。
    restoreMode: restoreMode,
    crossVersionRequired: crossVersionRequired,
    crossVersion: crossVersionRequired,
    versionLevel: versionCheck.level,
    versionWarnings: versionCheck.warnings,
    versionDifferences: versionCheck.differences,
    versions: { source: sourceVersions, target: targetVersionFields },
    crossVersionRisks: crossVersionRequired ? fmt.crossVersionRisks() : [],
    crossVersionNotice: crossVersionRequired
      ? "核心版本不一致，本次属于跨版本恢复，不属于同版本恢复。"
      : "",
    backupDirVisible: paths.backupDirVisible,
    backupDir: paths.backupDir,
    pluginRestore: {
      hasPayload: pluginAnalysis.hasPayload,
      legacyOnly: pluginAnalysis.legacyOnly,
      plugins: pluginAnalysis.plugins,
      legacyPlugins: pluginAnalysis.legacyPlugins,
      skippedCurrentRescue: pluginAnalysis.skippedCurrentRescue,
      riskyPlugins: pluginAnalysis.riskyPlugins,
      riskyCount: pluginAnalysis.riskyCount,
      riskToken: pluginAnalysis.riskToken,
      runtimeEvidence: pluginAnalysis.runtimeEvidence || [],
      backupEvidence: pluginAnalysis.backupEvidence || [],
      historicalEvidence: pluginAnalysis.historicalEvidence || [],
      unmatchedEvidence: pluginAnalysis.unmatchedEvidence || [],
      noFaultEvidenceCount: pluginAnalysis.noFaultEvidenceCount || 0,
      requiredConfirm: pluginAnalysis.riskyCount > 0,
      // 预览阶段尚未写入/复验，不能宣称已完成默认关闭；结果页在最终检查通过后才置 true。
      allRestoredPluginsDefaultOff: false,
      defaultOffPlanned: true,
      notice: pluginAnalysis.riskyCount > 0
        ? "高风险：以下插件存在故障证据，建议卸载；如仍继续恢复，所有恢复插件计划默认关闭（提交前检查目标有效启用来源）。"
        : "未发现具有明确故障证据的插件；所有恢复插件计划默认关闭（提交前检查目标有效启用来源）。",
    },
    canRestore: conflicts.length === 0,
  };
  var internal = {
    previewId: previewId,
    filePath: filePath,
    fileSize: fileInfo.size,
    sha256: actualSha,
    manifestSha: manifestSha,
    manifest: manifest,
    workspaceScope: workspaceScope,
    // r19.15：增量来源的原始目标 manifest 与链上下文（执行前复核链指纹/逻辑身份；不保存临时目录）。
    sourceKind: sourceKind,
    originalManifest: originalManifest,
    originalManifestSha: originalManifestSha,
    reconstructedManifestSha: sourceKind === "incremental"
      ? (materializedChain ? materializedChain.reconstructedManifestSha || null : null)
      : originalManifestSha,
    chainFingerprint: sourceKind === "incremental" && materializedChain ? materializedChain.chainFingerprint || null : null,
    chainMembers: sourceKind === "incremental" ? chainMembers : null,
    incremental: incrementalInfo,
    mapping: mapping,
    sourcePaths: sourcePaths,
    sourceRegistryVersion: sourceRegistryVersion,
    targetVersions: targetVersions,
    // 冻结版本元组：执行前必须逐字段比对，不能只看 versionLevel。
    versionTuple: fmt.versionTupleOf(versionEvidence.source, targetVersions),
    restoreMode: restoreMode,
    crossVersionRequired: crossVersionRequired,
    versionLevel: versionCheck.level,
    versionWarnings: versionCheck.warnings,
    sourceVersions: sourceVersions,
    targetVersionFields: targetVersionFields,
    versionDifferences: versionCheck.differences,
    crossVersionRisks: crossVersionRequired ? fmt.crossVersionRisks() : [],
    targetFingerprint: target.targetFingerprint,
    targetFresh: target.fresh,
    conflicts: conflicts.slice(),
    canRestore: conflicts.length === 0,
    pluginRiskToken: pluginAnalysis.riskToken,
    pluginRiskFingerprint: pluginAnalysis.riskFingerprint,
    pluginRiskyCount: pluginAnalysis.riskyCount,
    pluginRestore: pluginAnalysis,
    runtimeLockEntries: runtimeLockInfo.entries.map(function (item) {
      return { entry: item.entry, rel: item.rel, kind: item.kind, pluginId: item.pluginId || null, reason: item.reason };
    }),
    createdAt: Date.now(),
  };
  reportProgress(100, "预览已生成（未写入）");
  return { ok: true, preview: preview, internal: internal };
}

// ── 执行恢复 ───────────────────────────────────────────────────────────────

function assertTargetAllowed(paths, targetPath) {
  if (!fmt.isAbsolutePosixPath(targetPath) || fmt.normalizePosixPath(targetPath) === null) {
    throw util.errorWithCode("RESTORE_TARGET_UNSAFE", "恢复目标路径不安全：" + targetPath, 500);
  }
  // 与 buildTargetMapping 共用同一套 util 路径策略；不允许空根/相似前缀放行。
  if (util.isAllowedDownloadTarget(paths, targetPath)) return;
  if (util.isRestoreFallbackTarget(paths, targetPath)) return;
  throw util.errorWithCode("RESTORE_TARGET_UNSAFE", "恢复目标不在允许目录（已验证的下载根或恢复专用目录）内：" + targetPath, 500);
}

async function ensureDirTracked(dirPath, createdDirs) {
  if (await util.pathExists(dirPath)) return;
  var missing = [];
  var cursor = resolve(dirPath);
  while (!(await util.pathExists(cursor))) {
    missing.push(cursor);
    var parent = dirname(cursor);
    if (parent === cursor) break;
    cursor = parent;
  }
  for (var i = missing.length - 1; i >= 0; i -= 1) {
    await mkdir(missing[i], { recursive: true, mode: 0o700 });
    createdDirs.push(missing[i]);
  }
}

/**
 * 回滚恢复操作。
 *
 * 关键要求：**不得**用会吞错误的 Quietly 删除函数作为“已回滚”的依据。
 * - 文件/会话目录用 strict 删除，并再次 stat 确认不存在；
 * - 本次创建的空目录用 rmdir（非递归）删除：若目录非空，说明其中可能有未跟踪文件，
 *   保留并记为失败，绝不递归删除未知数据；
 * - 只撤销 journal 能证明属于本次恢复的变更：
 *     · 本次未写 workspace.json（registryWriteAttempted=false）→ 绝不删除/重写它；
 *     · 原状态 unknown → 禁止写回滚，rolledBack 不得为 true；
 *     · 原状态 existed → 用恢复前原文原子写回并回读比对；
 *     · 原状态 absent → strict 删除并确认不存在；
 * - 保留恢复前 registry 快照作为人工排查证据，不因回滚而删除。
 */
export async function rollbackRestore(runtime, journal, errors) {
  var paths = runtime.paths;
  var failures = [];
  var warnings = [];
  function fail(targetPath, error) {
    failures.push({ path: targetPath, error: error || "unknown" });
  }

  // 逆序删除本次创建的文件
  for (var i = journal.createdFiles.length - 1; i >= 0; i -= 1) {
    var fileResult = await util.removeFileStrict(journal.createdFiles[i]);
    if (!fileResult.ok || fileResult.stillExists) {
      fail(journal.createdFiles[i], fileResult.error || "still-exists");
    }
  }

  // r19.9：恢复被覆盖的标题索引缓存（新建的已在上一步删除）。
  var cacheBackups = Array.isArray(journal.titleCacheBackups) ? journal.titleCacheBackups : [];
  for (var cbi = cacheBackups.length - 1; cbi >= 0; cbi -= 1) {
    var cacheBackup = cacheBackups[cbi];
    try {
      await util.writeFileAtomic(cacheBackup.path, cacheBackup.bytes, { mode: 0o600 });
      var cacheText = await readFile(cacheBackup.path);
      if (util.sha256Buffer(cacheText) !== cacheBackup.sha256) fail(cacheBackup.path, "回滚后的标题索引与恢复前 SHA 不一致");
    } catch (error) {
      fail(cacheBackup.path, errTextSafe(error));
    }
  }

  // r19.9：恢复被本次插件登记改写的 profile/package.json。
  if (journal.profilePackageWriteAttempted === true) {
    var profileBackup = journal.profilePackageBackup;
    if (!profileBackup || profileBackup.existed !== true || !profileBackup.bytes) {
      fail(paths.profileDir ? join(paths.profileDir, "package.json") : "profile/package.json", "缺少恢复前 profile/package.json 快照");
    } else {
      try {
        await util.writeFileAtomic(profileBackup.path, profileBackup.bytes, { mode: 0o600 });
        var profileRestored = await readFile(profileBackup.path);
        if (util.sha256Buffer(profileRestored) !== profileBackup.sha256) fail(profileBackup.path, "回滚后的 profile/package.json 与恢复前 SHA 不一致");
      } catch (error) {
        fail(profileBackup.path, errTextSafe(error));
      }
    }
  }

  // 删除本次“新建”的会话目录：文件已在上一步删除，这里只做非递归 rmdir；
  // 非空（存在未跟踪文件）即失败并保留目录，绝不递归删除既有/未知数据。
  for (var s = journal.createdSessionDirs.length - 1; s >= 0; s -= 1) {
    try {
      await rmdir(journal.createdSessionDirs[s]);
    } catch (error) {
      if (error && error.code === "ENOENT") continue;
      if (error && (error.code === "ENOTEMPTY" || error.code === "EEXIST")) {
        fail(journal.createdSessionDirs[s], "会话目录非空（含未跟踪文件，已保留）");
      } else {
        fail(journal.createdSessionDirs[s], errTextSafe(error));
      }
    }
  }

  // 删除本次创建的空目录（从深到浅；非递归，避免误删未跟踪数据）
  var dirs = journal.createdDirs.slice().sort(function (a, b) {
    return b.length - a.length;
  });
  for (var d = 0; d < dirs.length; d += 1) {
    try {
      await rmdir(dirs[d]);
    } catch (error) {
      if (error && error.code === "ENOENT") continue; // 已不存在 = 清理成功
      if (error && (error.code === "ENOTEMPTY" || error.code === "EEXIST")) {
        fail(dirs[d], "目录非空（可能含未跟踪文件，已保留）");
      } else {
        fail(dirs[d], errTextSafe(error));
      }
    }
  }

  // ── workspace.json：只回滚本次确实写过的变更 ─────────────────────────────
  var registryAction = "untouched";
  if (journal.registryWriteAttempted !== true) {
    // 本次恢复从未尝试写注册表：保持原样。只做只读核对，发现外部变化时警告而不修改。
    if (journal.registryState === "existed") {
      try {
        var currentRegistry = await util.readWorkspaceRegistry(paths.workspaceRegistryPath);
        if (currentRegistry.exists !== false && !currentRegistry.readable) {
          warnings.push({ path: paths.workspaceRegistryPath, error: "未由本次恢复写入；当前状态不可读，保持原样" });
        } else if (currentRegistry.sha256 !== journal.registrySha256) {
          warnings.push({ path: paths.workspaceRegistryPath, error: "本次未写注册表，但文件与恢复前快照不同（可能为外部修改）；按约定不修改" });
        }
      } catch (error) {
        warnings.push({ path: paths.workspaceRegistryPath, error: "核对未写入的注册表失败（保持原样）：" + errTextSafe(error) });
      }
    }
  } else if (journal.registryState === "existed") {
    try {
      if (!Buffer.isBuffer(journal.registryBytes)) throw new Error("缺少恢复前 registry 原文快照");
      await util.writeFileAtomic(paths.workspaceRegistryPath, journal.registryBytes, { mode: 0o600 });
      var restoredBytes = await readFile(paths.workspaceRegistryPath);
      if (!restoredBytes.equals(journal.registryBytes) || util.sha256Buffer(restoredBytes) !== journal.registrySha256) {
        fail(paths.workspaceRegistryPath, "回滚后的 workspace.json 与恢复前原文/SHA 不一致");
      } else {
        registryAction = "restored";
      }
    } catch (error) {
      fail(paths.workspaceRegistryPath, errTextSafe(error));
    }
  } else if (journal.registryState === "absent") {
    try {
      var registryRemove = await util.removeFileStrict(paths.workspaceRegistryPath);
      if (!registryRemove.ok || registryRemove.stillExists) {
        fail(paths.workspaceRegistryPath, registryRemove.error || "still-exists");
      } else {
        registryAction = "removed";
      }
    } catch (error) {
      fail(paths.workspaceRegistryPath, errTextSafe(error));
    }
  } else {
    // 原状态未知：禁止写回滚；绝不为了“干净”而删除一个可能原本存在的注册表。
    fail(paths.workspaceRegistryPath, "原 workspace.json 状态未知，禁止回滚写入；需人工核对");
  }

  // staging 属于临时区；清理失败只作为警告记录（不谎称已清理），不影响目标回滚判定
  var stagingResult = await util.removeTreeStrict(journal.stagingDir);
  if (!stagingResult.ok || stagingResult.stillExists) {
    warnings.push({ path: journal.stagingDir, error: stagingResult.error || "still-exists" });
  }

  var targetMutated =
    journal.createdFiles.length > 0 ||
    journal.createdDirs.length > 0 ||
    journal.createdSessionDirs.length > 0 ||
    journal.registryWriteAttempted === true ||
    (Array.isArray(journal.writerLockQuarantined) && journal.writerLockQuarantined.length > 0);
  var registryUnknown = journal.registryState === "unknown";
  // 明确验收语义：原状态未知时不得报告 rolledBack:true（即使本次尚未产生写入）。
  var rolledBack = failures.length === 0 && !registryUnknown;
  var messages = [];
  for (var f = 0; f < failures.length; f += 1) messages.push("回滚未完成：" + failures[f].path + "：" + failures[f].error);
  for (var w = 0; w < warnings.length; w += 1) messages.push("回滚警告/临时区未确认：" + warnings[w].path + "：" + warnings[w].error);
  return {
    rolledBack: rolledBack,
    noTargetChanges: !targetMutated,
    registryUnknown: registryUnknown,
    registryWriteAttempted: journal.registryWriteAttempted === true,
    registryAction: registryAction,
    failures: failures,
    warnings: warnings,
    messages: messages,
    errors: errors,
    registrySnapshotPath: journal.registrySnapshotPath || null,
  };
}

function errTextSafe(error) {
  try {
    return util.errText(error);
  } catch (_) {
    return "unknown";
  }
}

/**
 * 执行恢复。internal 来自 inspectBackup；
 * options = { onProgress?: function, crossVersionConfirm?: boolean }。
 *
 * r17 版本规则：
 *   · exact：沿用原同版本恢复流程，不要求额外跨版本确认；
 *   · cross-version（预览 level=core-mismatch）：必须显式传入 crossVersionConfirm:true，
 *     并在任何 staging 解压/目录创建/目标写入之前逐字段复核冻结版本元组；
 *   · 其余（格式不兼容/版本未知）：拒绝。
 * 跨版本确认由本函数独立校验，不依赖路由或前端；confirm 或前端自报字段
 * 以及前端声称的“已确认”都不能替代。
 * 返回报告（ok:true/false，含 rollback 信息）；致命参数错误抛带 code 的错误。
 */
export async function executeRestore(runtime, internal, options) {
  var chainState = { materializedChain: null };
  try {
    return await executeRestoreWithChain(runtime, internal, options, chainState);
  } finally {
    // 增量链重建的临时快照目录在 executeRestore 结束（成功或失败回滚后）一律清理。
    await cleanupChainMaterialization(chainState.materializedChain);
  }
}

async function executeRestoreWithChain(runtime, internal, options, chainState) {
  var settings = options || {};
  var paths = runtime.paths;
  var logger = runtime.logger;
  var manifest = internal.manifest;
  var sourceKind = internal.sourceKind === "incremental" ? "incremental" : "full";
  var sourceZipPath = internal.filePath;
  var mapping = internal.mapping;
  var rescueId = util.RESCUE_PLUGIN_PACKAGE_ID;
  // 进度回调优先使用 startJob 传入的 onProgress（否则界面会一直停在排队状态）
  var progress =
    typeof settings.onProgress === "function"
      ? settings.onProgress
      : typeof runtime.onProgress === "function"
        ? runtime.onProgress
        : function () {};

  if (!internal || internal.canRestore !== true || (Array.isArray(internal.conflicts) && internal.conflicts.length > 0)) {
    throw util.errorWithCode("RESTORE_PREVIEW_INVALID", "预览结果不可恢复（存在冲突或预览无效），请重新预览", 409);
  }
  var workspaceScope = workspaceScopeOf(manifest);
  if (workspaceScope !== workspaceScopeOf(internal)) {
    throw util.errorWithCode("RESTORE_PREVIEW_STALE", "工作区文件范围与预览不一致，请重新预览", 409);
  }
  var restoreMode =
    internal.restoreMode === fmt.RESTORE_MODE_CROSS_VERSION || internal.versionLevel === "core-mismatch"
      ? fmt.RESTORE_MODE_CROSS_VERSION
      : fmt.RESTORE_MODE_EXACT;
  // 跨版本确认是独立门槛：即使路由漏检、前端伪造“已确认”，这里也必须拒绝。
  if (restoreMode === fmt.RESTORE_MODE_CROSS_VERSION && settings.crossVersionConfirm !== true) {
    throw util.errorWithCode(
      "CROSS_VERSION_CONFIRM_REQUIRED",
      "本次预览属于跨版本恢复：必须逐项阅读风险并显式提交 crossVersionConfirm:true 后才允许恢复（confirm:true 或前端自报字段都不能替代）",
      409
    );
  }
  // 执行前重新计算版本关系，并与预览时冻结的完整版本元组逐字段比较。
  var targetVersionsNow = util.collectVersionInfo(paths);
  var versionEvidenceNow = restoreWorkspaceVersions(manifest.source, targetVersionsNow, internal.sourceRegistryVersion);
  var versionNow = versionEvidenceNow.comparison;
  var modeNow =
    versionNow.level === "exact"
      ? fmt.RESTORE_MODE_EXACT
      : versionNow.level === "core-mismatch"
        ? fmt.RESTORE_MODE_CROSS_VERSION
        : null;
  if (modeNow === null) {
    throw util.errorWithCode(
      versionNow.level === "format-mismatch" ? "BACKUP_FORMAT_INCOMPATIBLE" : "BACKUP_VERSION_UNKNOWN",
      "执行前复核：版本关系或数据格式已不可确认，禁止恢复（请重新预览）：" + versionNow.warnings.join("；"),
      409
    );
  }
  var frozenTuple =
    internal.versionTuple && typeof internal.versionTuple === "object"
      ? internal.versionTuple
      : fmt.versionTupleOf(manifest.source, internal.targetVersions || {});
  var tupleNow = fmt.versionTupleOf(versionEvidenceNow.source, targetVersionsNow);
  var tupleChanges = fmt.diffVersionTuples(frozenTuple, tupleNow);
  if (modeNow !== restoreMode || tupleChanges.length > 0) {
    var changeText = tupleChanges
      .map(function (item) {
        return item.label + "（预览 " + String(item.before) + " → 现在 " + String(item.after) + "）";
      })
      .join("；");
    throw util.errorWithCode(
      "RESTORE_VERSION_CHANGED",
      "执行前复核：恢复版本元组与预览不一致" +
        (modeNow !== restoreMode ? "（恢复模式 " + restoreMode + " → " + modeNow + "）" : "") +
        (changeText ? "：" + changeText : "") +
        "；请重新预览并重新确认",
      409
    );
  }
  var stage = "preflight";
  var rawProgress = progress;
  var lastRestorePercent = 0;
  // 进度必须单调：旧阶段切换/嵌套备份回调不得让百分比倒退；真实阶段消息仍如实透传。
  progress = function (phase, percent, message) {
    stage = phase;
    var value = Number.isFinite(percent) ? percent : lastRestorePercent;
    value = Math.max(0, Math.min(100, Math.round(value)));
    if (value < lastRestorePercent) value = lastRestorePercent;
    lastRestorePercent = value;
    rawProgress(phase, value, message);
  };
  progress("applying", 2, "复核备份包完整性");
  var resolvedNow = await util.resolveBackupFileInput(paths, internal.filePath);
  if (resolvedNow.path !== internal.filePath) {
    throw util.errorWithCode("BACKUP_CHANGED", "备份文件路径解析异常，请重新预览", 409);
  }
  var currentInfo = await stat(internal.filePath);
  if (!currentInfo.isFile() || (Number.isSafeInteger(internal.fileSize) && currentInfo.size !== internal.fileSize)) {
    throw util.errorWithCode("BACKUP_CHANGED", "备份文件大小或类型在预览后发生变化，请重新预览", 409);
  }
  var currentSha = sourceKind === "incremental" ? null : await util.sha256File(internal.filePath);
  if (sourceKind !== "incremental" && currentSha !== internal.sha256) {
    throw util.errorWithCode("BACKUP_CHANGED", "备份文件在预览后被修改，请重新预览", 409);
  }

  // r19.15 增量链：执行前再次完整校验整条链（基线+全部增量+旁文件+链元数据+继承/墓碑闭合+链容量），
  // 并与预览时冻结的链指纹/目标 SHA 比对；任何缺失、篡改、链断裂都在写入目标前拒绝。
  // 随后重建独立全量临时快照，核对重建逻辑身份与预览冻结的重建清单一致。
  if (sourceKind === "incremental") {
    progress("applying", 6, "复核增量链完整性并重建完整逻辑快照");
    var chainNow = await verifyBackupChainForMaterialization(paths, internal.filePath, {
      verifyMembers: true,
      onProgress: function (percent, message) {
        progress("applying", 6 + (Math.max(0, Math.min(100, percent)) / 100) * 10, "复核增量链" + (message ? "：" + message : ""));
      },
    });
    if (!chainNow || chainNow.ok !== true) {
      var chainError = util.errorWithCode(
        "BACKUP_CHAIN_INVALID",
        "增量链在执行前复核失败（父包缺失/被篡改/链不完整），已中止恢复（目标尚未写入）：" +
          ((chainNow && chainNow.errors) || ["verify-failed"]).slice(0, 6).join("；"),
        422
      );
      chainError.chainErrors = chainNow && Array.isArray(chainNow.errors) ? chainNow.errors.slice() : [];
      throw chainError;
    }
    if (!internal.chainFingerprint || chainNow.chainFingerprint !== internal.chainFingerprint) {
      throw util.errorWithCode("BACKUP_CHANGED", "增量链自预览后发生变化（成员/顺序/整包 SHA 不一致），请重新预览", 409);
    }
    var chainTargetNow = Array.isArray(chainNow.chain) ? chainNow.chain[chainNow.chain.length - 1] : null;
    if (!chainTargetNow || chainTargetNow.file !== internal.filePath || chainTargetNow.sha256 !== internal.sha256 ||
        (Number.isSafeInteger(internal.fileSize) && chainTargetNow.size !== internal.fileSize)) {
      throw util.errorWithCode("BACKUP_CHANGED", "增量备份目标文件自预览后发生变化，请重新预览", 409);
    }
    currentSha = chainTargetNow.sha256;
    var materializedNow = await materializeChainSnapshot(paths, internal.filePath, {
      verifiedChain: chainNow,
      onProgress: function (percent, message) {
        progress("applying", 16 + (Math.max(0, Math.min(100, percent)) / 100) * 11, String(message || "重建完整逻辑快照"));
      },
    });
    if (chainState) chainState.materializedChain = materializedNow;
    if (!materializedNow || materializedNow.ok !== true || typeof materializedNow.zipPath !== "string") {
      throw util.errorWithCode("BACKUP_INTEGRITY_FAILED", "增量链重建失败，已中止恢复（目标尚未写入）", 422);
    }
    if (materializedNow.chainFingerprint !== internal.chainFingerprint) {
      throw util.errorWithCode("BACKUP_CHANGED", "增量链重建结果与预览冻结的链指纹不一致，请重新预览", 409);
    }
    if (!fmt.isObject(internal.manifest) || manifestLogicalIdentity(materializedNow.manifest) !== manifestLogicalIdentity(internal.manifest)) {
      throw util.errorWithCode("BACKUP_CHANGED", "增量链重建出的逻辑快照与预览不一致，请重新预览", 409);
    }
    sourceZipPath = materializedNow.zipPath;
    manifest = internal.manifest;
  }

  // r19.18：在目标复检/写入/复验之前冻结“备份内容中的 writer-lock 条目”集合。
  // 预览与执行必须一致：集合变化（例如备份被替换或映射变化）按 RESTORE_PREVIEW_STALE 拒绝。
  var runtimeLockInfo = await collectRuntimeLockEntries(paths, manifest, mapping, { sourceZipPath: sourceZipPath });
  if (Array.isArray(internal.runtimeLockEntries) && lockEntriesSignature(internal.runtimeLockEntries) !== lockEntriesSignature(runtimeLockInfo.entries)) {
    throw util.errorWithCode("RESTORE_PREVIEW_STALE", "备份内容中的运行时锁（writer-lock）条目识别结果自预览后发生变化，请重新预览", 409);
  }

  // ── 必须在任何 staging 解压、目录创建、目标写入之前重新检查目标 ──────────
  progress("verifying", 29, "重新检查目标状态");
  var targetNow = await readTargetState(paths);
  var targetPluginBefore = targetNow.pluginTargetState || null;
  if (!targetNow.fresh) {
    throw util.errorWithCode(
      "RESTORE_PREVIEW_STALE",
      "执行前复核：" + freshTargetFailure(targetNow) + "请重新预览后再决定。",
      409
    );
  }
  if (!fingerprintEqual(internal.targetFingerprint, targetNow.targetFingerprint)) {
    throw util.errorWithCode(
      "RESTORE_PREVIEW_STALE",
      "目标状态在预览后发生变化（会话/工作区/归档/置顶/registry 或 profile 配置/rows/当前救援插件/核心组件有变化），请重新预览",
      409
    );
  }
  var mappingNow = await buildTargetMapping(paths, internal.sourcePaths || []);
  if (JSON.stringify(mappingNow.mapping) !== JSON.stringify(internal.mapping)) {
    throw util.errorWithCode("RESTORE_PREVIEW_STALE", "恢复路径映射在预览后发生变化，请重新预览", 409);
  }
  var conflictsNow = await collectRestoreConflicts(runtime, manifest, internal.mapping, targetNow, runtimeLockInfo.byEntry);
  if (conflictsNow.conflicts.length > 0) {
    throw util.errorWithCode(
      "RESTORE_PREVIEW_STALE",
      "目标出现新的冲突（" + conflictsNow.conflicts.slice(0, 3).join("；") + "），请重新预览",
      409
    );
  }
  // r19.9：执行前重新分析插件风险；风险列表/证据变化或确认令牌不匹配时拒绝，
  // 不能只依赖前端勾选或预览时冻结的显示文本。
  var pluginNow = await analyzePluginRestore(runtime, manifest, sourceZipPath, { sha256: currentSha });
  if (pluginNow.conflicts.length > 0) {
    throw util.errorWithCode("RESTORE_PREVIEW_STALE", "目标出现新的插件冲突（" + pluginNow.conflicts.slice(0, 3).join("；") + "），请重新预览", 409);
  }
  if (
    (internal.pluginRiskFingerprint && pluginNow.riskFingerprint !== internal.pluginRiskFingerprint) ||
    (internal.pluginRiskToken && pluginNow.riskToken !== internal.pluginRiskToken) ||
    (internal.pluginRiskyCount || 0) !== pluginNow.riskyCount
  ) {
    throw util.errorWithCode(
      "RISKY_PLUGINS_CHANGED",
      "插件风险列表或证据自预览后发生变化（插件 id/版本/证据摘要/备份 SHA 绑定已失效），必须重新预览并重新确认",
      409
    );
  }
  if (pluginNow.riskyCount > 0) {
    if (settings.confirmRiskyPlugins !== true) {
      throw util.errorWithCode(
        "RISKY_PLUGIN_CONFIRM_REQUIRED",
        "本次恢复包含存在故障证据的插件：必须显式提交 confirmRiskyPlugins:true 并附带与预览绑定的 riskToken",
        409
      );
    }
    if (settings.riskyPluginsToken !== internal.pluginRiskToken || settings.riskyPluginsToken !== pluginNow.riskToken) {
      throw util.errorWithCode(
        "RISKY_PLUGIN_CONFIRM_STALE",
        "风险插件确认令牌与本次预览/当前证据不匹配（预览变化、文件变化或重新选择备份后确认失效），请重新预览",
        409
      );
    }
  }

  // r19.14：恢复前 best-effort 安全快照（pre-restore）。目标为全新空实例时没有可备份内容：
  // 明确跳过并记录，不创建空备份、不阻塞恢复；非空的快照失败则中止，目标尚未写入。
  var preRestoreBackup = {
    created: false,
    skipped: false,
    reason: "",
    file: null,
    name: null,
    sha256: null,
    size: null,
    createdAt: null,
    verifiedAt: null,
    healthy: null,
    jobId: null,
  };
  if (typeof settings.createPreRestoreBackup === "function") {
    try {
      var preProgress = function (phase, percent, message) {
        var mapped = Math.max(30, Math.min(45, 30 + Math.round((Number.isFinite(percent) ? percent : 0) * 0.15)));
        rawProgress("applying", mapped, "恢复前安全快照（pre-restore）：" + String(message || phase || ""));
      };
      var preReport = await settings.createPreRestoreBackup(preProgress);
      if (preReport && preReport.ok === true) {
        preRestoreBackup = {
          created: true,
          skipped: false,
          reason: "",
          file: preReport.file || null,
          name: preReport.name || null,
          sha256: preReport.sha256 || null,
          size: Number.isFinite(preReport.size) ? preReport.size : null,
          createdAt: preReport.createdAt || null,
          verifiedAt: preReport.verifiedAt || null,
          healthy: preReport.healthy === true,
          jobId: preReport.jobId || null,
        };
      } else {
        preRestoreBackup.skipped = true;
        preRestoreBackup.reason = "pre-restore 备份未返回成功结果；跳过";
      }
    } catch (error) {
      if (error && error.code === "BACKUP_EMPTY") {
        preRestoreBackup.skipped = true;
        preRestoreBackup.reason = "目标为全新空实例，没有可备份内容；未创建空的恢复前快照";
      } else {
        throw util.errorWithCode(
          "RESTORE_PRE_SNAPSHOT_FAILED",
          "恢复前安全快照（pre-restore）创建失败，已中止恢复（目标尚未写入）：" + util.errText(error),
          500
        );
      }
    }
  } else {
    preRestoreBackup.skipped = true;
    preRestoreBackup.reason = "未提供恢复前快照回调（直接调用恢复引擎）；跳过 pre-restore";
  }

  await util.ensureDir(paths.stagingRoot);
  var jobId = "restore-" + util.randomSuffix();
  var stagingDir = join(paths.stagingRoot, jobId);
  var journal = {
    stagingDir: stagingDir,
    createdFiles: [],
    createdDirs: [],
    createdSessionDirs: [],
    // workspace.json 原始状态必须是三态：unknown 既不是 existed 也不是 absent。
    // 在读取确认之前，任何失败都不允许回滚去删除/重写注册表。
    registryState: "unknown",
    registryBytes: null,
    registrySha256: null,
    registrySnapshotPath: null,
    // 恢复计划生成的独立预期 registry（写入目标前冻结；复验不得再从目标读取）
    registryExpectedCanonical: null,
    registryExpected: null,
    // 在真正调用写注册表之前置 true；即使写入结果未知，回滚也按“可能已写”处理。
    registryWriteAttempted: false,
    registryWriteCompleted: false,
    // r19.9：标题索引缓存（新建/覆盖）与 profile/package.json 快照，供失败回滚。
    titleCacheBackups: [],
    profilePackageBackup: null,
    // r19.18：本次恢复前隔离的本插件陈旧 writer-lock（仅用于如实标记目标锁状态是否变化）。
    writerLockQuarantined: [],
  };
  var skipped = [];
  var runtimeLockPrepared = null;
  var runtimeLockPrunedEntries = 0;
  var runtimeLockPruneFailures = [];
  var runtimeLockRelease = null;
  async function releaseRuntimeLocksOnce() {
    if (!runtimeLockPrepared || runtimeLockRelease) return runtimeLockRelease;
    try {
      runtimeLockRelease = await finishRuntimeWriterLocks(runtimeLockPrepared, logger);
    } catch (releaseError) {
      runtimeLockRelease = {
        ok: false,
        releasedCount: 0,
        results: [],
        errors: ["释放异常：" + util.errText(releaseError)],
      };
      if (logger) logger.error("r19.18 writer-lock：释放本任务锁异常：" + util.errText(releaseError));
    }
    return runtimeLockRelease;
  }

  try {
    // ── 1) 先读取原 workspace.json 三态；读取失败立即中止，不创建 staging/不写目标 ──
    var registryBefore = await readTargetRegistry(paths);
    if (registryBefore.exists !== false && !(registryBefore.readable && registryBefore.jsonParsed && registryBefore.schemaValid)) {
      throw util.errorWithCode(
        "RESTORE_REGISTRY_UNKNOWN",
        "无法确认目标 workspace.json 状态（fail closed，拒绝恢复）：" + registryBefore.errors.slice(0, 6).join("；"),
        500
      );
    }
    if (registryBefore.exists !== targetNow.registryRead.exists || (registryBefore.sha256 || null) !== (targetNow.registryRead.sha256 || null)) {
      throw util.errorWithCode("RESTORE_PREVIEW_STALE", "目标 workspace.json 已发生变化，请重新预览", 409);
    }
    journal.registryState = registryBefore.exists ? "existed" : "absent";
    journal.registryBytes = registryBefore.bytes;
    journal.registrySha256 = registryBefore.sha256;

    await util.ensureDir(stagingDir);
    progress("applying", 46, "解压并逐文件校验备份包");
    var extractOptions = {
      expectedHashes: fmt.expectedPayloadHashes(manifest),
      maxTotalBytes: fmt.MAX_BACKUP_BYTES,
      maxFileBytes: fmt.MAX_BACKUP_BYTES,
      onProgress: function (done, total) {
        var percent = 46 + Math.round((done / Math.max(1, total)) * 20);
        progress("applying", percent, "解压备份包");
      },
    };
    await extractZip(sourceZipPath, stagingDir, extractOptions);

    // r19.18：解包后立即剪除旧/新备份内容中的 writer-lock 条目（解包阶段排除），
    // 之后写入与最终复验共用同一 runtimeLockInfo 集合；目标写入前锁内容已不在 staging。
    if (runtimeLockInfo.entries.length > 0) {
      for (var lke = 0; lke < runtimeLockInfo.entries.length; lke += 1) {
        var lockEntry = runtimeLockInfo.entries[lke];
        var stagedLockPath = join(stagingDir, lockEntry.entry);
        if (!util.isInsidePath(stagingDir, stagedLockPath)) {
          runtimeLockPruneFailures.push({ entry: lockEntry.entry, error: "entry-outside-staging" });
        } else if (await util.pathExists(stagedLockPath)) {
          var pruneResult = await util.removeFileStrict(stagedLockPath);
          if (!pruneResult.ok || pruneResult.stillExists) {
            runtimeLockPruneFailures.push({ entry: lockEntry.entry, error: pruneResult.error || "still-exists" });
          } else {
            runtimeLockPrunedEntries += 1;
          }
        }
        skipped.push({
          id: lockEntry.kind === "plugin" ? "插件 " + String(lockEntry.pluginId || "") + "/" + lockEntry.rel : lockEntry.rel,
          reason: lockEntry.reason,
        });
      }
      if (logger) {
        try {
          logger.info(
            "r19.18 恢复：备份内容中的 writer-lock 条目 " + runtimeLockInfo.entries.length + " 项已从 staging 剪除并登记跳过（" +
              (lockEntryKindSummary(runtimeLockInfo) || "runtime-lock") + "）"
          );
          if (runtimeLockPruneFailures.length > 0) { var pruneWarnMsg = "r19.18 恢复：staging 锁条目剪除未完全确认（不会写入目标，仍将跳过）：" + runtimeLockPruneFailures.slice(0, 4).map(function (item) { return item.entry + "：" + item.error; }).join("；"); if (typeof logger.warn === "function") logger.warn(pruneWarnMsg); else if (typeof logger.info === "function") logger.info(pruneWarnMsg); }
        } catch (_) {
          // 日志失败不得阻断恢复
        }
      }
    }

    // 安全备份目标 workspace.json（恢复前快照；全新实例通常只有默认空工作区记录）
    // ── 2) 原注册表快照：写盘 + 回读 + 字节/SHA 双重比对全部成功，才允许写目标数据 ──
    // 快照失败必须中止；不得再降级为 registrySnapshotPath=null 后继续恢复。
    progress("applying", 67, "保存目标当前工作区注册表快照");
    if (journal.registryState === "existed") {
      var rollbackDir = join(paths.stateDir, "rollback");
      var snapshotPath = join(rollbackDir, "pre-restore-" + jobId + "-workspace.json");
      try {
        // 目录创建、快照写入、回读和完整性检查全部在同一失败契约内：
        // rollback 路径是普通文件等创建失败也必须转换成 RESTORE_SNAPSHOT_FAILED，
        // 而不是把原始 EEXIST 漏给上层。
        await util.ensureDir(rollbackDir);
        await util.writeFileAtomic(snapshotPath, journal.registryBytes, { mode: 0o600 });
        var snapshotBytes = await readFile(snapshotPath);
        var snapshotSha = util.sha256Buffer(snapshotBytes);
        if (!snapshotBytes.equals(journal.registryBytes) || snapshotSha !== journal.registrySha256) {
          throw util.errorWithCode("RESTORE_SNAPSHOT_INVALID", "恢复前 registry 快照回读内容与原文不一致，已中止（目标数据未写入）", 500);
        }
        journal.registrySnapshotPath = snapshotPath;
      } catch (error) {
        if (error && error.code === "RESTORE_SNAPSHOT_INVALID") throw error;
        var snapshotFailure = util.errorWithCode(
          "RESTORE_SNAPSHOT_FAILED",
          "创建目录/写入/回读恢复前 registry 快照失败，已中止（目标数据未写入）：" + util.errText(error),
          500
        );
        snapshotFailure.cause = error;
        throw snapshotFailure;
      }
    }

    // r19.18：写入目标前巡检 writer-lock。默认不新建/不抢占；仅接管同进程遗留的本任务锁
    // （统一在成功/失败/回滚/异常路径释放）或隔离可证明已退出 PID 的本插件旧恢复锁；
    // 其他组件/未知锁只记录诊断并保留原状。
    try {
      runtimeLockPrepared = await util.prepareRestoreWriterLock(paths);
    } catch (lockError) {
      runtimeLockPrepared = {
        primaryPath: null,
        acquired: false,
        adopted: 0,
        handles: [],
        diagnostics: [],
        quarantined: [],
        warnings: ["writer-lock 巡检异常（未修改任何锁）：" + util.errText(lockError)],
        logLines: [],
      };
      if (logger) logger.error("r19.18 writer-lock 巡检异常：" + util.errText(lockError));
    }
    if (runtimeLockPrepared && Array.isArray(runtimeLockPrepared.quarantined) && runtimeLockPrepared.quarantined.length > 0) {
      journal.writerLockQuarantined = runtimeLockPrepared.quarantined.map(function (item) { return item.from; });
    }
    if (runtimeLockPrepared && Array.isArray(runtimeLockPrepared.logLines)) {
      for (var lli = 0; lli < runtimeLockPrepared.logLines.length; lli += 1) {
        if (logger) logger.info(runtimeLockPrepared.logLines[lli]);
      }
    }
    if (runtimeLockPrepared && Array.isArray(runtimeLockPrepared.warnings)) {
      for (var lwi = 0; lwi < runtimeLockPrepared.warnings.length; lwi += 1) {
        if (logger) { if (typeof logger.warn === "function") logger.warn(runtimeLockPrepared.warnings[lwi]); else if (typeof logger.info === "function") logger.info(runtimeLockPrepared.warnings[lwi]); }
      }
    }

    // 1) 创建目标工作区目录
    progress("applying", 68, "准备工作区目录");
    for (var m = 0; m < mapping.length; m += 1) {
      assertTargetAllowed(paths, mapping[m].to);
      await ensureDirTracked(mapping[m].to, journal.createdDirs);
    }

    // 2) 恢复会话日志（必要时重写 header.cwd）
    progress("applying", 69, "写入会话记录");
    var sessions = Array.isArray(manifest.contents.sessions) ? manifest.contents.sessions : [];
    var restoredSessions = 0;
    var sessionIds = {};
    var skippedSessionIds = [];
    var titleCachePlan = [];
    var titleCacheDir = join(paths.storagesDir, "session_projcache", "sessions");
    for (var si = 0; si < sessions.length; si += 1) {
      var session = sessions[si];
      if (!session.complete) {
        skipped.push({ id: session.id, reason: session.incompleteReason || "备份时不完整" });
        skippedSessionIds.push(session.id);
        continue;
      }
      var stagedSessionPath = join(stagingDir, session.file);
      if (!(await util.pathExists(stagedSessionPath))) throw util.errorWithCode("RESTORE_STAGING_MISSING", "staging 缺少会话文件：" + session.file, 500);
      var targetCwd = mappingLookup(mapping, session.cwd);
      if (targetCwd === null) throw util.errorWithCode("RESTORE_MAPPING_MISSING", "会话无目标工作区映射：" + session.id, 500);
      var sessionCompression = /\.zstd$/.test(session.file) ? "zstd" : "none";
      var sessionFileName = sessionCompression === "zstd" ? fmt.SESSION_LOG_BASENAME : "session.v4.jsonl";
      var projectDir = join(paths.sessionsDir, fmt.projectKey(targetCwd));
      var sessionDir = join(projectDir, fmt.encodeSegment(session.id));
      var logPath = join(sessionDir, sessionFileName);
      if (await util.pathExists(logPath)) throw util.errorWithCode("RESTORE_SESSION_CONFLICT", "目标会话已存在，拒绝覆盖：" + session.id, 409);
      // 记录 sessionDir 是否由本次恢复创建：回滚时只有“本次新建”的目录才参与目录清理；
      // 既有 sessionDir 只允许删除本次新写入的日志文件，绝不递归删除整个目录。
      var sessionDirExistedBefore = await util.pathExists(sessionDir);
      await ensureDirTracked(sessionDir, journal.createdDirs);
      var bytes = await readFile(stagedSessionPath);
      if (targetCwd !== session.cwd) {
        bytes = util.rewriteSessionCwd(bytes, sessionCompression, targetCwd);
      }
      // r19.9：在事务内从已恢复会话日志按上游 session/title 事件重建标题投影缓存行，
      // 不等待用户打开会话；标题缺失（真正未命名）不伪造行。
      var titleView = util.sessionEventLines(bytes, sessionCompression);
      if (!titleView.ok || !titleView.header) {
        throw util.errorWithCode(
          "RESTORE_TITLE_METADATA_INVALID",
          "会话日志无法解析，不能建立标题索引：" + session.id + "：" + (titleView.errors || []).join("；"),
          422
        );
      }
      var titleRecord = buildSessionTitleCacheRecord(titleView.header, titleView.eventLines);
      if (!/^[A-Za-z0-9_-]+$/.test(session.id)) {
        throw util.errorWithCode("RESTORE_TITLE_INDEX_FAILED", "会话 id 不是安全的投影缓存键，无法建立标题索引：" + session.id, 422);
      }
      titleCachePlan.push({
        sessionId: session.id,
        path: join(titleCacheDir, session.id + ".json"),
        record: titleRecord.record,
        hasTitle: titleRecord.hasTitle,
        title: titleRecord.title,
        titleSeq: titleRecord.titleSeq,
      });
      await util.writeFileAtomic(logPath, bytes, { mode: 0o600 });
      journal.createdFiles.push(logPath);
      if (!sessionDirExistedBefore) journal.createdSessionDirs.push(sessionDir);
      restoredSessions += 1;
      sessionIds[session.id] = true;
      if (si % 10 === 0) progress("applying", 69 + Math.round(((si + 1) / Math.max(1, sessions.length)) * 6), "写入会话记录 " + (si + 1) + "/" + sessions.length);
    }

    // 2.5) 写入标题投影缓存（session_projcache per-record 文档）；失败/回滚不得留下半套索引。
    progress("applying", 76, "重建会话标题索引");
    var restoredTitleCacheFiles = 0;
    var restoredTitles = 0;
    var untitledSessions = 0;
    if (titleCachePlan.length > 0) {
      await ensureDirTracked(titleCacheDir, journal.createdDirs);
    }
    for (var ti = 0; ti < titleCachePlan.length; ti += 1) {
      var cachePlan = titleCachePlan[ti];
      var cachePath = cachePlan.path;
      var cacheExisted = await util.pathExists(cachePath);
      if (cacheExisted) {
        var originalCache = await readFile(cachePath);
        journal.titleCacheBackups.push({ path: cachePath, bytes: originalCache, sha256: util.sha256Buffer(originalCache) });
      } else {
        journal.createdFiles.push(cachePath);
      }
      var cacheDocument = JSON.stringify({ version: fmt.TITLE_CACHE_DOMAIN_VERSION, record: cachePlan.record }) + "\n";
      await util.writeFileAtomic(cachePath, cacheDocument, { mode: 0o600 });
      var cacheReadBack = await readFile(cachePath, "utf8");
      var cacheParsed = JSON.parse(cacheReadBack);
      if (!cacheParsed || cacheParsed.version !== fmt.TITLE_CACHE_DOMAIN_VERSION || JSON.stringify(cacheParsed.record) !== JSON.stringify(cachePlan.record)) {
        throw util.errorWithCode("RESTORE_TITLE_INDEX_FAILED", "标题索引写入后回读不一致：" + cachePlan.sessionId, 500);
      }
      restoredTitleCacheFiles += 1;
      if (cachePlan.hasTitle) restoredTitles += 1;
      else untitledSessions += 1;
    }

    // 3) 恢复附件
    progress("applying", 78, "写入附件");
    var attachments = Array.isArray(manifest.contents.attachments) ? manifest.contents.attachments : [];
    var restoredAttachments = 0;
    for (var ai = 0; ai < attachments.length; ai += 1) {
      var attachment = attachments[ai];
      var rel = attachment.entry.slice(fmt.ATTACHMENT_ENTRY_PREFIX.length);
      var dest = join(paths.attachmentsDir, rel);
      if (!util.isInsidePath(paths.attachmentsDir, dest)) throw util.errorWithCode("RESTORE_TARGET_UNSAFE", "附件目标越界：" + attachment.entry, 500);
      if (await util.pathExists(dest)) {
        var existingSha = await util.sha256File(dest);
        if (existingSha === attachment.sha256) continue;
        throw util.errorWithCode("RESTORE_FILE_CONFLICT", "目标附件已存在且内容不同：" + dest, 409);
      }
      await ensureDirTracked(dirname(dest), journal.createdDirs);
      await util.copyFileAtomic(join(stagingDir, attachment.entry), dest);
      journal.createdFiles.push(dest);
      restoredAttachments += 1;
    }

    // 4) 恢复工作区产出文件
    progress("applying", 82, workspaceScope === "excluded" ? "此备份不包含工作区文件，跳过写入" : "写入工作区产出文件");
    var workspaceFiles = workspaceRestoreGroups(manifest);
    var restoredWorkspaceFiles = 0;
    for (var wi = 0; wi < workspaceFiles.length; wi += 1) {
      var group = workspaceFiles[wi];
      var groupTarget = mappingLookup(mapping, group.workspacePath);
      if (groupTarget === null) throw util.errorWithCode("RESTORE_MAPPING_MISSING", "工作区无目标映射：" + group.workspacePath, 500);
      for (var fi = 0; fi < group.files.length; fi += 1) {
        var fileDecl = group.files[fi];
        var targetFile = join(groupTarget, fileDecl.rel);
        if (!util.isInsidePath(groupTarget, targetFile)) throw util.errorWithCode("RESTORE_TARGET_UNSAFE", "工作区文件目标越界：" + fileDecl.rel, 500);
        // r19.18：runtimeLockInfo 已在解包后剪除并登记 skipped；此处直接跳过，绝不写入目标。
        if (runtimeLockInfo.byEntry[fileDecl.entry]) continue;
        if (isRuntimeLockTarget(paths, targetFile)) {
          skipped.push({ id: fileDecl.rel, reason: "运行时锁/临时状态（writer-lock）不恢复" });
          continue;
        }
        if (await util.pathExists(targetFile)) {
          var same = (await util.sha256File(targetFile)) === fileDecl.sha256;
          if (same) continue;
          throw util.errorWithCode("RESTORE_FILE_CONFLICT", "目标文件已存在且内容不同：" + targetFile, 409);
        }
        await ensureDirTracked(dirname(targetFile), journal.createdDirs);
        // 用户可见目录禁止 copyfile/chmod（及可能的 fsync/rename）；目标已确认不存在，
        // 直接流式写入最终路径。只有 copyFileDirect 排他创建成功后，才通过 onCreated
        // 登记 journal；EEXIST/既有文件绝不登记、绝不删除。
        await util.copyFileDirect(join(stagingDir, fileDecl.entry), targetFile, {
          onCreated: function (createdPath) {
            journal.createdFiles.push(createdPath);
          },
        });
        restoredWorkspaceFiles += 1;
      }
    }

    // 4.5) r19.9：恢复用户插件 payload（仅备份内实际文件；不下载网络）。
    // 默认关闭由“只登记 dependencies/node_modules、不加入 dsh.profile.bundles、不新增启用行”
    // 在上游 profile/loader 契约中建立；冷重启时 loader 看不到任何被恢复插件。
    progress("applying", 86, "恢复用户插件文件（默认关闭）");
    var pluginPayloads = Array.isArray(manifest.contents.pluginPayloads) ? manifest.contents.pluginPayloads : [];
    var installableSet = {};
    for (var ip = 0; ip < pluginNow.installablePackages.length; ip += 1) installableSet[pluginNow.installablePackages[ip]] = true;
    var payloadById = {};
    for (var pb = 0; pb < pluginPayloads.length; pb += 1) {
      if (pluginPayloads[pb] && pluginPayloads[pb].id) payloadById[pluginPayloads[pb].id] = pluginPayloads[pb];
    }
    var restoredPluginIds = [];
    var restoredPluginPackages = [];
    var restoredPluginFiles = 0;
    var restoredPluginManifestFiles = [];
    var profilePackagePath = paths.profileDir ? join(paths.profileDir, "package.json") : null;
    var profilePackageNow = await readTargetProfilePackageSafe(paths);
    var installableIds = Object.keys(installableSet).sort();
    if (installableIds.length > 0) {
      if (!profilePackageNow.valid || !profilePackageNow.text) {
        throw util.errorWithCode("RESTORE_PROFILE_PACKAGE_INVALID", "目标 profile/package.json 不可读，拒绝登记恢复插件：" + profilePackageNow.error, 500);
      }
      journal.profilePackageBackup = {
        path: profilePackagePath,
        existed: true,
        bytes: Buffer.from(profilePackageNow.text, "utf8"),
        sha256: util.sha256Buffer(Buffer.from(profilePackageNow.text, "utf8")),
      };
      var nextProfile = JSON.parse(profilePackageNow.text);
      if (!nextProfile.dependencies || typeof nextProfile.dependencies !== "object" || Array.isArray(nextProfile.dependencies)) nextProfile.dependencies = {};
      var nextBundles = nextProfile.dsh && nextProfile.dsh.profile && Array.isArray(nextProfile.dsh.profile.bundles) ? nextProfile.dsh.profile.bundles : [];
      for (var ii = 0; ii < installableIds.length; ii += 1) {
        var pkgId = installableIds[ii];
        var payloadEntry = payloadById[pkgId];
        if (!payloadEntry || payloadEntry.available !== true) continue;
        if (pkgId === util.RESCUE_PLUGIN_PACKAGE_ID || pkgId.indexOf("@deepseek-ai/") === 0) continue;
        var expectedRel = fmt.pluginInstallRelPath(pkgId);
        if (!expectedRel || payloadEntry.installRelPath !== expectedRel) {
          throw util.errorWithCode("RESTORE_PLUGIN_TARGET_UNSAFE", "插件安装相对路径非法：" + pkgId, 422);
        }
        if (nextBundles.indexOf(pkgId) !== -1) {
          throw util.errorWithCode("RESTORE_PLUGIN_CONFLICT", "目标 profile bundles 已启用同名插件，拒绝按默认关闭安装：" + pkgId, 409);
        }
        var pkgTargetRoot = join(paths.profileDir, expectedRel);
        if (!util.isInsidePath(join(paths.profileDir, "node_modules"), pkgTargetRoot) || pkgTargetRoot === join(paths.profileDir, "node_modules")) {
          throw util.errorWithCode("RESTORE_PLUGIN_TARGET_UNSAFE", "插件安装目标越界：" + pkgId, 422);
        }
        if (await util.pathExists(pkgTargetRoot)) {
          throw util.errorWithCode("RESTORE_PLUGIN_CONFLICT", "目标插件安装路径已存在，拒绝覆盖：" + expectedRel, 409);
        }
        var pkgFiles = Array.isArray(payloadEntry.files) ? payloadEntry.files : [];
        for (var pf = 0; pf < pkgFiles.length; pf += 1) {
          var payloadFile = pkgFiles[pf];
          if (!fmt.isSafePluginRelativePath(payloadFile.path) || payloadFile.entry !== payloadEntry.entryPrefix + payloadFile.path) {
            throw util.errorWithCode("RESTORE_PLUGIN_TARGET_UNSAFE", "插件文件路径不安全：" + pkgId + "/" + String(payloadFile.path || ""), 422);
          }
          // r19.18：插件 payload 中的 writer-lock 条目已在解包后剪除并登记 skipped；不写入插件安装目录。
          if (runtimeLockInfo.byEntry[payloadFile.entry]) continue;
          var pluginStageFile = join(stagingDir, payloadFile.entry);
          if (!(await util.pathExists(pluginStageFile))) throw util.errorWithCode("RESTORE_STAGING_MISSING", "staging 缺少插件文件：" + payloadFile.entry, 500);
          var pluginDest = join(pkgTargetRoot, payloadFile.path);
          if (!util.isInsidePath(pkgTargetRoot, pluginDest) || pluginDest === pkgTargetRoot) {
            throw util.errorWithCode("RESTORE_PLUGIN_TARGET_UNSAFE", "插件文件目标越界：" + pkgId + "/" + payloadFile.path, 422);
          }
          if (await util.pathExists(pluginDest)) throw util.errorWithCode("RESTORE_PLUGIN_CONFLICT", "目标插件文件已存在：" + expectedRel + "/" + payloadFile.path, 409);
          await ensureDirTracked(dirname(pluginDest), journal.createdDirs);
          await util.copyFileAtomic(pluginStageFile, pluginDest);
          journal.createdFiles.push(pluginDest);
          restoredPluginFiles += 1;
          restoredPluginManifestFiles.push({ path: pluginDest, size: payloadFile.size, sha256: payloadFile.sha256, pluginId: pkgId });
        }
        if (payloadEntry.kind === "plugin") {
          // 只有顶层用户插件登记到 profile dependencies；依赖包仅落位 node_modules（与 DSHM 安装器一致）。
          nextProfile.dependencies[pkgId] = typeof payloadEntry.version === "string" && payloadEntry.version.length > 0 ? payloadEntry.version : "unknown";
          restoredPluginIds.push(pkgId);
        }
        restoredPluginPackages.push({
          id: pkgId,
          version: payloadEntry.version || "unknown",
          kind: payloadEntry.kind,
          bundle: payloadEntry.bundle === true,
          installRelPath: expectedRel,
          files: pkgFiles.length,
          // 默认关闭/启用状态在最终路径与有效启用来源复验后写入，不能在安装前硬编码。
          defaultOff: null,
          enabled: null,
        });
      }
      journal.profilePackageWriteAttempted = true;
      await util.writeFileAtomic(profilePackagePath, JSON.stringify(nextProfile, null, 2) + "\n", { mode: 0o600 });
    }
    // 5) 写回 workspace.json（最后一步；恢复后必须冷重启）
    progress("applying", 90, "写入工作区注册表");
    var registry = null;
    if (manifest.contents.workspaceRegistry) {
      var registryBytes = await readFile(join(stagingDir, manifest.contents.workspaceRegistry.entry));
      var originalRegistry = readVerifiedRegistryProjection(registryBytes, manifest.contents.workspaceRegistry).registry;
      var rewrite = fmt.rewriteWorkspaceRegistry(originalRegistry, mapping, { skippedSessionIds: skippedSessionIds });
      if (!rewrite.ok) throw util.errorWithCode("RESTORE_REGISTRY_INVALID", "改写工作区注册表失败：" + rewrite.errors.join(","), 500);
      registry = rewrite.registry;
    } else {
      var built = fmt.buildWorkspaceRegistryFromManifest(manifest, mapping, randomUUID, targetVersionsNow.workspaceDomainVersion);
      if (!built.ok) throw util.errorWithCode("RESTORE_REGISTRY_INVALID", "构造工作区注册表失败：" + built.errors.join(","), 500);
      registry = fmt.pruneSkippedSessionReferences(built.registry, skippedSessionIds);
    }
    var registryCheck = fmt.validateWorkspaceRegistry(registry);
    if (!registryCheck.ok) throw util.errorWithCode("RESTORE_REGISTRY_INVALID", "恢复后的 workspace.json 校验失败：" + registryCheck.errors.join(","), 500);
    // 在写目标文件之前冻结“预期 registry”依据：后续复验不得重新读取目标文件当预期值。
    // 语义比较使用按键排序的 canonical JSON，覆盖 global/workspaceIds/tables/记录全部字段。
    var expectedRegistryText = JSON.stringify(registry, null, 2) + "\n";
    var expectedRegistryCanonical = canonicalRegistryJson(registry);
    journal.registryExpectedCanonical = expectedRegistryCanonical;
    journal.registryExpected = registry;
    var registryAtWrite = await readTargetRegistry(paths);
    if (registryAtWrite.exists !== registryBefore.exists || (registryAtWrite.sha256 || null) !== (registryBefore.sha256 || null)) {
      throw util.errorWithCode("RESTORE_PREVIEW_STALE", "写入前发现目标 workspace.json 已变化，拒绝覆盖", 409);
    }
    // 在真正写之前置位：即使 writeFileAtomic 抛错、写入结果未知，回滚也按“可能已写”处理；
    // 若只在写成功后置位，失败时无法区分“没写”和“写了但报错”。
    journal.registryWriteAttempted = true;
    await util.writeFileAtomic(paths.workspaceRegistryPath, expectedRegistryText, { mode: 0o600 });
    journal.registryWriteCompleted = true;

    // 6) 复验（以已校验的 staging 为可信源，逐附件/工作区文件/会话事件复算）
    progress("applying", 94, "复验恢复结果");
    var verify = await verifyRestore(runtime, manifest, mapping, sessionIds, stagingDir, {
      registry: registry,
      canonical: expectedRegistryCanonical,
      source: "restore-plan",
    }, runtimeLockInfo.byEntry);
    if (!verify.ok) {
      throw util.errorWithCode("RESTORE_VERIFY_FAILED", "恢复后复验失败：" + verify.errors.join("；"), 500);
    }
    // r19.9：额外复验标题索引与插件文件/默认关闭声明（均为最终路径回读）。
    var postErrors = [];
    for (var tvi = 0; tvi < titleCachePlan.length; tvi += 1) {
      var titleCheck = titleCachePlan[tvi];
      try {
        var titleReadText = await readFile(titleCheck.path, "utf8");
        var titleReadJson = JSON.parse(titleReadText);
        if (!titleReadJson || titleReadJson.version !== fmt.TITLE_CACHE_DOMAIN_VERSION || JSON.stringify(titleReadJson.record) !== JSON.stringify(titleCheck.record)) {
          postErrors.push("标题索引复验不一致：" + titleCheck.sessionId);
        }
      } catch (error) {
        postErrors.push("标题索引复验失败：" + titleCheck.sessionId + "：" + util.errText(error));
      }
    }
    for (var pfi = 0; pfi < restoredPluginManifestFiles.length; pfi += 1) {
      var installedFile = restoredPluginManifestFiles[pfi];
      try {
        var installedInfo = await stat(installedFile.path);
        if (!installedInfo.isFile()) postErrors.push("恢复后插件文件不是普通文件：" + installedFile.path);
        else {
          if (installedInfo.size !== installedFile.size) postErrors.push("恢复后插件文件大小不一致：" + installedFile.path);
          if ((await util.sha256File(installedFile.path)) !== installedFile.sha256) postErrors.push("恢复后插件文件 SHA-256 不一致：" + installedFile.path);
        }
      } catch (error) {
        postErrors.push("插件文件复验失败：" + installedFile.path + "：" + util.errText(error));
      }
    }
    if (restoredPluginIds.length > 0) {
      try {
        var finalProfile = JSON.parse(await readFile(profilePackagePath, "utf8"));
        var finalBundles = finalProfile && finalProfile.dsh && finalProfile.dsh.profile && Array.isArray(finalProfile.dsh.profile.bundles) ? finalProfile.dsh.profile.bundles : [];
        var finalDeps = finalProfile && finalProfile.dependencies && typeof finalProfile.dependencies === "object" ? finalProfile.dependencies : {};
        for (var rpi = 0; rpi < restoredPluginIds.length; rpi += 1) {
          var rid = restoredPluginIds[rpi];
          if (finalBundles.indexOf(rid) !== -1) postErrors.push("恢复插件被错误启用（出现在 dsh.profile.bundles）：" + rid);
          if (!Object.prototype.hasOwnProperty.call(finalDeps, rid)) postErrors.push("恢复插件未登记到 profile dependencies：" + rid);
        }
      } catch (error) {
        postErrors.push("复验 profile/package.json 失败：" + util.errText(error));
      }
    }
    // r19.10：最终复验“默认关闭”与救援插件/核心身份。必须在设置结果字段之前完成；
    // 任何失败都抛错进入既有回滚（会恢复 profile/package.json、删除本次插件文件等）。
    var enablePackageIds = [];
    var targetPluginAfter = await readPluginTargetState(paths);
    var afterFp = pluginTargetFingerprintOf(targetPluginAfter);
    var beforeFp = targetPluginBefore ? pluginTargetFingerprintOf(targetPluginBefore) : null;
    if (beforeFp) {
      if (JSON.stringify(beforeFp.pluginRows) !== JSON.stringify(afterFp.pluginRows)) {
        postErrors.push("目标 .dshm-plugin-rows.yml 在恢复过程中发生变化（行文件字节/存在状态不一致）");
      }
      if (JSON.stringify(beforeFp.profilePatch) !== JSON.stringify(afterFp.profilePatch)) {
        postErrors.push("目标 profile/cordis.patch.yml 在恢复过程中发生变化");
      }
      if (JSON.stringify(beforeFp.homePatch) !== JSON.stringify(afterFp.homePatch)) {
        postErrors.push("目标 $DSH_HOME/cordis.patch.yml 在恢复过程中发生变化");
      }
      if (JSON.stringify(beforeFp.rescuePlugin) !== JSON.stringify(afterFp.rescuePlugin)) {
        postErrors.push("当前救援插件的文件/身份/bundles 启用状态在恢复后发生变化（疑似被覆盖、移除或停用）");
      }
      if (JSON.stringify(beforeFp.coreComponents) !== JSON.stringify(afterFp.coreComponents)) {
        postErrors.push("当前 DSH 核心组件在恢复后发生变化（疑似被覆盖、移除或停用）");
      }
      if (installableIds.length === 0) {
        if (JSON.stringify(beforeFp.profilePackage) !== JSON.stringify(afterFp.profilePackage)) {
          postErrors.push("未安装插件的恢复不得改动 profile/package.json，但最终内容与恢复前不一致");
        }
      } else {
        // profile/package.json 只允许新增受控 dependencies；bundles 与救援依赖/其它字段必须保持。
        try {
          var beforeProfile = targetPluginBefore.profilePackageJson || null;
          var afterProfile = JSON.parse(await readFile(profilePackagePath, "utf8"));
          if (!beforeProfile || !afterProfile || typeof afterProfile !== "object" || Array.isArray(afterProfile)) {
            postErrors.push("恢复后 profile/package.json 无法解析");
          } else {
            if (JSON.stringify(beforeProfile.dsh) !== JSON.stringify(afterProfile.dsh)) {
              postErrors.push("恢复后 profile/package.json 的 dsh 配置（含 dsh.profile.bundles）与恢复前不一致");
            }
            var beforeDeps = beforeProfile.dependencies && typeof beforeProfile.dependencies === "object" ? beforeProfile.dependencies : {};
            var afterDeps = afterProfile.dependencies && typeof afterProfile.dependencies === "object" ? afterProfile.dependencies : {};
            var beforeKeys = Object.keys(beforeProfile).filter(function (k) { return k !== "dependencies"; }).sort();
            var afterKeys = Object.keys(afterProfile).filter(function (k) { return k !== "dependencies"; }).sort();
            if (JSON.stringify(beforeKeys) !== JSON.stringify(afterKeys)) postErrors.push("恢复后 profile/package.json 顶层字段发生变化");
            for (var bki = 0; bki < beforeKeys.length && postErrors.length < 20; bki += 1) {
              var keyName = beforeKeys[bki];
              if (JSON.stringify(beforeProfile[keyName]) !== JSON.stringify(afterProfile[keyName])) {
                postErrors.push("恢复后 profile/package.json 字段发生变化：" + keyName);
              }
            }
            for (var depKey in beforeDeps) {
              if (!Object.prototype.hasOwnProperty.call(beforeDeps, depKey)) continue;
              if (installableIds.indexOf(depKey) !== -1) continue;
              if (JSON.stringify(beforeDeps[depKey]) !== JSON.stringify(afterDeps[depKey])) {
                postErrors.push("恢复后 profile/package.json 既有依赖被改动：" + depKey);
              }
            }
            if (JSON.stringify(beforeDeps[rescueId]) !== JSON.stringify(afterDeps[rescueId])) {
              postErrors.push("恢复后 rescue 插件依赖声明发生变化：" + rescueId);
            }
            for (var rbk = 0; rbk < beforePkgBundlesSafe(beforeProfile).length; rbk += 1) {
              if (beforePkgBundlesSafe(beforeProfile)[rbk] === rescueId && beforePkgBundlesSafe(afterProfile).indexOf(rescueId) === -1) {
                postErrors.push("恢复后当前救援插件被移出 profile bundles");
              }
            }
          }
        } catch (error) {
          postErrors.push("复验 profile/package.json 失败：" + util.errText(error));
        }
      }
    }
    if (installableIds.length > 0 && pluginNow.enableCandidates && Object.keys(pluginNow.enableCandidates.tokens || {}).length > 0) {
      var postEnable = await inspectTargetPluginEnableSources(paths, pluginNow.enableCandidates);
      if (postEnable.conflicts.length > 0) {
        postErrors.push("恢复后仍有有效启用配置可能执行恢复插件：" + postEnable.conflicts.slice(0, 4).join("；"));
      }
      enablePackageIds = postEnable.active.map(function (item) { return item.owner; });
      for (var rpe = 0; rpe < restoredPluginPackages.length; rpe += 1) {
        var enabledNow = enablePackageIds.indexOf(restoredPluginPackages[rpe].id) !== -1;
        restoredPluginPackages[rpe].enabled = enabledNow;
        restoredPluginPackages[rpe].defaultOff = enabledNow !== true;
        if (enabledNow) postErrors.push("恢复插件仍被有效启用配置指向：" + restoredPluginPackages[rpe].id);
      }
    }
    if (postErrors.length > 0) {
      throw util.errorWithCode("RESTORE_VERIFY_FAILED", "恢复后复验失败（标题索引/插件）：" + postErrors.slice(0, 8).join("；"), 500);
    }

    var actualRestoredPlugins = [];
    for (var arp = 0; arp < pluginNow.plugins.length; arp += 1) {
      var plan = pluginNow.plugins[arp];
      var installedPkg = null;
      for (var ipk = 0; ipk < restoredPluginPackages.length; ipk += 1) {
        if (restoredPluginPackages[ipk].id === plan.id) { installedPkg = restoredPluginPackages[ipk]; break; }
      }
      actualRestoredPlugins.push({
        id: plan.id,
        name: plan.name,
        version: plan.version,
        bundle: plan.bundle === true,
        status: installedPkg ? "restored-default-off" : "not-installed",
        defaultOff: installedPkg ? installedPkg.enabled === false : false,
        disabledReason: plan.disabledReason,
        reason: plan.reason,
      });
    }
    var allRestoredPluginsDefaultOffNow = restoredPluginPackages.every(function (p) { return p.enabled === false; });
    if (allRestoredPluginsDefaultOffNow !== true) {
      throw util.errorWithCode("RESTORE_VERIFY_FAILED", "恢复后默认关闭校验未通过：存在 enabled!==false 的恢复插件", 500);
    }
    var restoredPluginRestore = {
      hasPayload: pluginNow.hasPayload,
      legacyOnly: pluginNow.legacyOnly,
      plugins: actualRestoredPlugins,
      legacyPlugins: pluginNow.legacyPlugins,
      skippedCurrentRescue: pluginNow.skippedCurrentRescue,
      riskyPlugins: pluginNow.riskyPlugins,
      riskyCount: pluginNow.riskyCount,
      riskToken: pluginNow.riskToken,
      runtimeEvidence: pluginNow.runtimeEvidence || [],
      backupEvidence: pluginNow.backupEvidence || [],
      historicalEvidence: pluginNow.historicalEvidence || [],
      unmatchedEvidence: pluginNow.unmatchedEvidence || [],
      installedPluginIds: restoredPluginIds.slice(),
      installedPackages: restoredPluginPackages,
      installedFiles: restoredPluginFiles,
      allRestoredPluginsDefaultOff: allRestoredPluginsDefaultOffNow,
      defaultOffMechanism: "dependencies/node_modules 登记但不加入 dsh.profile.bundles，且不新增启用行；目标 bundles/rows/patch 中不存在指向恢复包的有效启用配置",
      notice: allRestoredPluginsDefaultOffNow
        ? (pluginNow.riskyCount > 0
          ? "高风险：以下插件存在故障证据，建议卸载；所有恢复插件均已默认关闭。"
          : "未发现具有明确故障证据的插件；所有恢复插件均已默认关闭。")
        : "恢复后默认关闭校验未通过。",
      legacyNotice: pluginNow.legacyPlugins.length > 0 ? "旧备份只有插件清单，缺少插件文件，未恢复安装。" : "",
    };

    progress("done", 100, "恢复完成，请冷重启 DSHM");
    var stagingCleanup = await util.removeTreeStrict(stagingDir);
    var extraWarnings = (verify.warnings || []).concat(Array.isArray(manifest.warnings) ? manifest.warnings : []);
    if (!stagingCleanup.ok || stagingCleanup.stillExists) {
      extraWarnings.push("staging 清理未确认（可能残留临时目录）：" + stagingDir + "：" + (stagingCleanup.error || "still-exists"));
    }
    if (runtimeLockPrepared && Array.isArray(runtimeLockPrepared.warnings)) extraWarnings = extraWarnings.concat(runtimeLockPrepared.warnings);
    if (runtimeLockPruneFailures.length > 0) {
      extraWarnings.push("staging 中 writer-lock 条目剪除未完全确认（不会写入目标，写入/复验仍跳过）：" + runtimeLockPruneFailures.slice(0, 4).map(function (item) { return item.entry + "：" + item.error; }).join("；"));
    }
    // r19.18：成功路径也必须在返回前释放本任务接管/持有的 writer-lock（幂等；异常在 finally 兜底）。
    await releaseRuntimeLocksOnce();
    if (runtimeLockRelease && runtimeLockRelease.ok !== true) {
      extraWarnings.push("本次恢复任务 writer-lock 释放未确认：" + (runtimeLockRelease.errors || []).join("；"));
    }
    var runtimeLockSummary = buildRuntimeLockReport(runtimeLockPrepared, runtimeLockInfo, runtimeLockRelease, runtimeLockPruneFailures, runtimeLockPrunedEntries);
    var runtimeLockText = buildRuntimeLockText(runtimeLockSummary);
    var crossVersionNotice =
      restoreMode === fmt.RESTORE_MODE_CROSS_VERSION
        ? "跨版本恢复写入及文件复验成功。此结果不代表目标核心已通过兼容性验收。必须立即冷重启，并在重启后核对会话、工作区、附件和文件。"
        : "";
    var baseReportText = buildRestoreReportText(restoredSessions, registry, restoredWorkspaceFiles, restoredAttachments, skipped);
    var preRestoreText = preRestoreBackup.created
      ? "\n恢复前安全快照（pre-restore）：" + String(preRestoreBackup.name || "—") + "（" + String(preRestoreBackup.file || "—") + "）"
      : (preRestoreBackup.skipped ? "\n恢复前安全快照（pre-restore）：未创建（" + String(preRestoreBackup.reason || "没有可备份内容") + "）" : "");
    var report = {
      ok: true,
      jobId: jobId,
      needsColdRestart: true,
      sourceKind: sourceKind,
      sourceSubtype: sourceKind,
      chainFingerprint: sourceKind === "incremental" ? (internal.chainFingerprint || null) : null,
      incremental: internal.incremental || null,
      restoreMode: restoreMode,
      crossVersion: restoreMode === fmt.RESTORE_MODE_CROSS_VERSION,
      versionLevel: versionNow.level,
      sourceVersions: fmt.pickVersionFields(versionEvidenceNow.source),
      targetVersions: fmt.pickVersionFields(targetVersionsNow),
      versionDifferences: versionNow.differences,
      crossVersionNotice: crossVersionNotice,
      stage: "done",
      restoredSessions: restoredSessions,
      restoredWorkspaces: Object.keys(registry.tables.workspaces).length,
      restoredWorkspaceFiles: restoredWorkspaceFiles,
      restoredAttachments: restoredAttachments,
      restoredTitleCacheFiles: restoredTitleCacheFiles,
      restoredTitles: restoredTitles,
      untitledSessions: untitledSessions,
      restoredPlugins: restoredPluginIds.slice(),
      restoredPluginPackages: restoredPluginPackages,
      restoredPluginFiles: restoredPluginFiles,
      pluginRestore: restoredPluginRestore,
      skipped: skipped,
      skippedSessionIds: skippedSessionIds,
      warnings: extraWarnings,
      verified: true,
      registryVerified: true,
      verifyWarnings: Array.isArray(verify.warnings) ? verify.warnings : [],
      mapping: mapping,
      registryPath: paths.workspaceRegistryPath,
      restoreSafetyRegistrySaved: journal.registryState === "existed",
      registrySnapshotPath: journal.registrySnapshotPath || null,
      preRestoreBackup: preRestoreBackup,
      runtimeLock: runtimeLockSummary,
      reportText: (crossVersionNotice ? baseReportText + "\n" + crossVersionNotice : baseReportText) + preRestoreText + runtimeLockText,
      finishedAt: util.nowIso(),
    };
    if (logger) logger.info("恢复完成：sessions=" + restoredSessions + " workspaces=" + report.restoredWorkspaces + " files=" + restoredWorkspaceFiles);
    return report;
  } catch (error) {
    var rollback = await rollbackRestore(runtime, journal, [util.errText(error)]);
    // r19.18：回滚完成后立即释放本任务接管/持有的 writer-lock；若回滚/报告构建再抛异常，由 finally 兜底。
    await releaseRuntimeLocksOnce();
    var failureLockSummary = buildRuntimeLockReport(runtimeLockPrepared, runtimeLockInfo, runtimeLockRelease, runtimeLockPruneFailures, runtimeLockPrunedEntries);
    var failureLockText = buildRuntimeLockText(failureLockSummary);
    var failureWarnings = [];
    if (runtimeLockPrepared && Array.isArray(runtimeLockPrepared.warnings)) failureWarnings = failureWarnings.concat(runtimeLockPrepared.warnings);
    if (runtimeLockRelease && runtimeLockRelease.ok !== true) failureWarnings.push("本次恢复任务 writer-lock 释放未确认：" + (runtimeLockRelease.errors || []).join("；"));
    if (runtimeLockPruneFailures.length > 0) failureWarnings.push("staging 中 writer-lock 条目剪除未完全确认：" + runtimeLockPruneFailures.slice(0, 4).map(function (item) { return item.entry + "：" + item.error; }).join("；"));
    if (logger) logger.error("恢复失败并回滚：error=" + util.errText(error) + " rollback=" + JSON.stringify(rollback.messages));
    var failureText = "恢复失败：" + util.errText(error);
    if (preRestoreBackup.created) {
      failureText += "\n恢复前安全快照（pre-restore）：" + String(preRestoreBackup.name || "—") + "（" + String(preRestoreBackup.file || "—") + "）";
    } else if (preRestoreBackup.skipped) {
      failureText += "\n恢复前安全快照（pre-restore）：未创建（" + String(preRestoreBackup.reason || "没有可备份内容") + "）";
    }
    if (rollback.rolledBack) {
      failureText += "\n已回滚到恢复前状态（文件/会话目录/目录/workspace.json 均已确认恢复或清理）。";
    } else if (rollback.noTargetChanges === true) {
      failureText += "\n未发生目标数据写入（staging/快照除外），未执行目标回滚。";
      if (rollback.registryUnknown) failureText += " 原 workspace.json 状态未知，未触碰该文件，需要人工核对。";
      for (var wf = 0; wf < (rollback.failures || []).length; wf += 1) {
        failureText += "\n- " + rollback.failures[wf].path + "（" + rollback.failures[wf].error + "）";
      }
    } else {
      failureText += "\n回滚未完成，目标可能已被部分修改，仍需冷重启并人工检查以下路径：";
      for (var ff = 0; ff < (rollback.failures || []).length; ff += 1) {
        failureText += "\n- " + rollback.failures[ff].path + "（" + rollback.failures[ff].error + "）";
      }
      if (rollback.registrySnapshotPath) failureText += "\n恢复前 registry 快照：" + rollback.registrySnapshotPath;
    }
    // 未能确认干净回滚时，目标可能已被本次恢复改变：必须如实要求冷重启，
    // 不能因为“恢复失败”就声称目标未变。
    var needsColdRestart = rollback.rolledBack !== true && rollback.noTargetChanges !== true;
    failureText += failureLockText;
    return {
      ok: false,
      jobId: jobId,
      sourceKind: sourceKind,
      sourceSubtype: sourceKind,
      chainFingerprint: sourceKind === "incremental" ? (internal.chainFingerprint || null) : null,
      incremental: internal.incremental || null,
      restoreMode: restoreMode,
      crossVersion: restoreMode === fmt.RESTORE_MODE_CROSS_VERSION,
      versionLevel: versionNow.level,
      sourceVersions: fmt.pickVersionFields(versionEvidenceNow.source),
      targetVersions: fmt.pickVersionFields(targetVersionsNow),
      stage: stage,
      error: util.errText(error),
      code: error.code || "RESTORE_FAILED",
      rolledBack: rollback.rolledBack,
      rollbackFailures: rollback.failures || [],
      rollbackWarnings: rollback.warnings || [],
      rollbackMessages: rollback.messages,
      registrySnapshotPath: rollback.registrySnapshotPath || null,
      registryWriteAttempted: rollback.registryWriteAttempted === true,
      registryUnknown: rollback.registryUnknown === true,
      noTargetChanges: rollback.noTargetChanges === true,
      needsColdRestart: needsColdRestart,
      // 保留被包装错误的底层原因（JSON 友好的 text/code），便于区分快照目录创建失败
      // 与写入/回读失败；不把 Error 对象直接放进报告。
      cause: error && error.cause ? util.errText(error.cause) : null,
      causeCode: error && error.cause && error.cause.code ? String(error.cause.code) : null,
      preRestoreBackup: preRestoreBackup,
      runtimeLock: failureLockSummary,
      warnings: failureWarnings,
      reportText: failureText,
      finishedAt: util.nowIso(),
    };
  } finally {
    // r19.18：异常路径兜底——只要本任务接管/创建了 writer-lock，离开恢复流程前必须尝试释放；
    // releaseRuntimeLocksOnce 幂等，成功/失败/回滚路径已释放时不会重复删除他人锁。
    try {
      await releaseRuntimeLocksOnce();
    } catch (finalLockError) {
      if (logger) logger.error("r19.18 writer-lock：finally 释放本任务锁异常：" + util.errText(finalLockError));
    }
  }
}

/** 递归按键排序，得到与 JSON 格式/键顺序无关的完整语义表示。 */
function canonicalRegistryValue(value) {
  if (Array.isArray(value)) return value.map(canonicalRegistryValue);
  if (value !== null && typeof value === "object") {
    var out = Object.create(null);
    var keys = Object.keys(value).sort();
    for (var i = 0; i < keys.length; i += 1) out[keys[i]] = canonicalRegistryValue(value[keys[i]]);
    return out;
  }
  return value;
}

function canonicalRegistryJson(registry) {
  return JSON.stringify(canonicalRegistryValue(registry));
}

/** 只输出定位信息（工作区 id / 字段名），不转储聊天或凭据内容。 */
function describeRegistryDiff(expected, actual) {
  var parts = [];
  if (!expected || typeof expected !== "object" || !actual || typeof actual !== "object") return "内容不同";
  var eg = expected.global && typeof expected.global === "object" ? expected.global : {};
  var ag = actual.global && typeof actual.global === "object" ? actual.global : {};
  var globalKeys = ["initialized", "workspaceIds", "defaultWorkspaceId", "archivedSessionIds", "pinnedSessionIds"];
  for (var g = 0; g < globalKeys.length; g += 1) {
    if (canonicalRegistryJson(eg[globalKeys[g]]) !== canonicalRegistryJson(ag[globalKeys[g]])) {
      parts.push("global." + globalKeys[g]);
    }
  }
  var et = expected.tables && expected.tables.workspaces && typeof expected.tables.workspaces === "object" ? expected.tables.workspaces : {};
  var at = actual.tables && actual.tables.workspaces && typeof actual.tables.workspaces === "object" ? actual.tables.workspaces : {};
  var expectedIds = Object.keys(et).sort();
  var actualIds = Object.keys(at).sort();
  var missing = expectedIds.filter(function (id) { return !Object.prototype.hasOwnProperty.call(at, id); });
  var extra = actualIds.filter(function (id) { return !Object.prototype.hasOwnProperty.call(et, id); });
  if (missing.length > 0) parts.push("缺少工作区 " + missing.slice(0, 3).join(","));
  if (extra.length > 0) parts.push("多出工作区 " + extra.slice(0, 3).join(","));
  for (var i = 0; i < expectedIds.length; i += 1) {
    var id = expectedIds[i];
    if (!Object.prototype.hasOwnProperty.call(at, id)) continue;
    if (canonicalRegistryJson(et[id]) !== canonicalRegistryJson(at[id])) parts.push("工作区内容不同 " + id);
  }
  return parts.length > 0 ? parts.slice(0, 6).join("；") : "内容不同";
}

/**
 * 从已校验 staging 重建预期 registry（用于测试入口或调用方未传执行期预期时）。
 * 这里只使用 staging 原始 registry + manifest 计划，不读取目标 workspace.json。
 */
async function buildExpectedRegistryFromStaging(manifest, mapping, stagingDir) {
  var decl = manifest && manifest.contents ? manifest.contents.workspaceRegistry : null;
  if (!decl || typeof decl.entry !== "string" || typeof decl.sha256 !== "string") {
    return { ok: false, reason: "manifest 缺少 workspaceRegistry 条目，无法从 staging 独立重建" };
  }
  try {
    var bytes = await readFile(join(stagingDir, decl.entry));
    if (util.sha256Buffer(bytes) !== decl.sha256) {
      return { ok: false, reason: "staging workspace.json SHA-256 与 manifest 不一致" };
    }
    var original = readVerifiedRegistryProjection(bytes, decl).registry;
    var skippedSessionIds = Array.isArray(manifest.contents.sessions)
      ? manifest.contents.sessions.filter(function (item) { return item.complete !== true && typeof item.id === "string"; }).map(function (item) { return item.id; })
      : [];
    var rewrite = fmt.rewriteWorkspaceRegistry(original, mapping, { skippedSessionIds: skippedSessionIds });
    if (!rewrite.ok) return { ok: false, reason: "改写预期 registry 失败：" + rewrite.errors.join(",") };
    var check = fmt.validateWorkspaceRegistry(rewrite.registry);
    if (!check.ok) return { ok: false, reason: "预期 registry 结构校验失败：" + check.errors.join(",") };
    return {
      ok: true,
      registry: rewrite.registry,
      canonical: canonicalRegistryJson(rewrite.registry),
      source: "staging",
    };
  } catch (error) {
    return { ok: false, reason: "从 staging 重建预期 registry 失败：" + util.errText(error) };
  }
}

/**
 * 恢复后复验（P0）。
 *
 * 可信源：已解压并通过 expectedHashes 校验的 staging；manifest 只是“声明”，
 * 必须先通过 fmt.validateManifest 的结构校验，不能盲信未验证字段。
 * 复算内容：
 *   · 每个可恢复会话的事件数量与逐条事件文本（header 只允许 cwd 不同）；
 *   · 每个附件 / 工作区产出文件的最终尺寸与 SHA-256；
 *   · 目标 registry 必须完整等于本次执行计划（execution-plan 预期）或由 staging
 *     独立重建的预期；不能只做“可读/结构合法”检查。
 * 任何缺失、读取失败、哈希不一致、事件缺失/变化、registry 内容偏差都使复验失败。
 */
async function verifyRestore(runtime, manifest, mapping, restoredSessionIds, stagingDir, expectedRegistry, skipLockEntries) {
  var paths = runtime.paths;
  var errors = [];
  var warnings = [];

  var manifestCheck = fmt.validateManifest(manifest);
  if (!manifestCheck.ok) {
    return { ok: false, errors: ["manifest 结构校验失败：" + manifestCheck.errors.slice(0, 8).join(",")], warnings: [] };
  }

  var scan = null;
  try {
    scan = await scanSessionArtifacts(paths);
  } catch (error) {
    return { ok: false, errors: ["复验时扫描目标会话失败：" + util.errText(error)], warnings: [] };
  }
  var found = {};
  for (var i = 0; i < scan.artifacts.length; i += 1) found[scan.artifacts[i].id] = scan.artifacts[i];

  var expectedSessions = Array.isArray(manifest.contents.sessions) ? manifest.contents.sessions.filter(function (item) { return item.complete === true; }) : [];
  for (var s = 0; s < expectedSessions.length; s += 1) {
    var session = expectedSessions[s];
    var artifact = found[session.id];
    if (!artifact) {
      errors.push("复验时找不到会话：" + session.id);
      continue;
    }
    if (restoredSessionIds && restoredSessionIds[session.id] !== true) {
      errors.push("恢复结果未登记该会话：" + session.id);
      continue;
    }
    var expectedCompression = /\.zstd$/.test(String(session.file)) ? "zstd" : "none";
    if (artifact.compression !== expectedCompression) {
      errors.push("会话压缩类型与 manifest 不一致：" + session.id);
    }
    try {
      // 1) staging 可信副本：SHA/尺寸必须与 manifest 一致，并解析出完整事件
      var stagedPath = join(stagingDir, session.file);
      var stagedBytes = await readFile(stagedPath);
      var stagedSha = util.sha256Buffer(stagedBytes);
      if (stagedSha !== session.sha256) errors.push("staging 会话 SHA-256 与 manifest 不一致：" + session.id);
      if (stagedBytes.length !== session.size) errors.push("staging 会话尺寸与 manifest 不一致：" + session.id);
      var stagedView = util.sessionEventLines(stagedBytes, expectedCompression);
      if (!stagedView.ok || !stagedView.header) {
        errors.push("staging 会话事件无法完整解析：" + session.id + "：" + stagedView.errors.join(","));
        continue;
      }
      if (typeof session.events === "number" && stagedView.eventCount !== session.events) {
        errors.push("staging 事件数量与 manifest 不一致：" + session.id + "（" + stagedView.eventCount + " != " + session.events + "）");
      }
      if (typeof session.frames === "number" && stagedView.frameCount !== session.frames) {
        errors.push("staging zstd 帧数与 manifest 不一致：" + session.id + "（" + stagedView.frameCount + " != " + session.frames + "）");
      }

      // 2) 恢复后的目标会话：事件数量与逐条事件必须和 staging 完全一致
      var snapshot = await util.readStableFile(artifact.filePath, { retries: 0 });
      if (snapshot.stable !== true) errors.push("恢复后会话读取不稳定：" + session.id);
      var restoredView = util.sessionEventLines(snapshot.bytes, artifact.compression);
      if (!restoredView.ok || !restoredView.header) {
        errors.push("恢复后会话事件无法完整解析：" + session.id + "：" + restoredView.errors.join(","));
        continue;
      }
      if (restoredView.eventCount !== stagedView.eventCount) {
        errors.push("恢复后事件数量变化：" + session.id + "（" + restoredView.eventCount + " != " + stagedView.eventCount + "）");
      }
      var eventPairs = Math.min(restoredView.eventLines.length, stagedView.eventLines.length);
      for (var ev = 0; ev < eventPairs; ev += 1) {
        if (restoredView.eventLines[ev] !== stagedView.eventLines[ev]) {
          errors.push("恢复后事件内容变化：" + session.id + "（第 " + (ev + 1) + " 条事件）");
          break;
        }
      }
      var expectedCwd = mappingLookup(mapping, session.cwd);
      if (expectedCwd === null) {
        errors.push("恢复后会话无目标 cwd 映射：" + session.id);
      } else {
        // 逐字段比较，避免 JSON 键顺序不同造成假差异；只允许 cwd 不同。
        var headerChanged = false;
        for (var hk = 0; hk < fmt.SESSION_HEADER_ALLOWED_KEYS.length; hk += 1) {
          var headerKey = fmt.SESSION_HEADER_ALLOWED_KEYS[hk];
          if (headerKey === "cwd") continue;
          if (restoredView.header[headerKey] !== stagedView.header[headerKey]) headerChanged = true;
        }
        if (restoredView.header.cwd !== expectedCwd) headerChanged = true;
        if (headerChanged) errors.push("恢复后 header 除 cwd 外发生变化：" + session.id);
        if (expectedCwd === session.cwd && util.sha256Buffer(snapshot.bytes) !== stagedSha) {
          errors.push("无需重映射的会话恢复后字节不一致：" + session.id);
        }
      }
    } catch (error) {
      errors.push("复验会话失败：" + session.id + "：" + util.errText(error));
    }
  }

  // 3) 附件：staging 与最终目标都复算尺寸 + SHA-256
  var attachments = Array.isArray(manifest.contents.attachments) ? manifest.contents.attachments : [];
  for (var ai = 0; ai < attachments.length; ai += 1) {
    var attachment = attachments[ai];
    var attRel = String(attachment.entry).slice(fmt.ATTACHMENT_ENTRY_PREFIX.length);
    var attDest = join(paths.attachmentsDir, attRel);
    if (!util.isInsidePath(paths.attachmentsDir, attDest)) {
      errors.push("附件目标越界：" + attachment.entry);
      continue;
    }
    try {
      var stagedAtt = join(stagingDir, attachment.entry);
      var stagedAttInfo = await stat(stagedAtt);
      if (!stagedAttInfo.isFile()) {
        errors.push("staging 附件不是普通文件：" + attachment.entry);
      } else {
        if (stagedAttInfo.size !== attachment.size) errors.push("staging 附件尺寸与 manifest 不一致：" + attachment.entry);
        if ((await util.sha256File(stagedAtt)) !== attachment.sha256) errors.push("staging 附件 SHA-256 与 manifest 不一致：" + attachment.entry);
      }
      var destInfo = await stat(attDest);
      if (!destInfo.isFile()) {
        errors.push("恢复后附件不是普通文件：" + attachment.entry);
      } else {
        if (destInfo.size !== attachment.size) errors.push("恢复后附件尺寸不一致：" + attachment.entry);
        if ((await util.sha256File(attDest)) !== attachment.sha256) errors.push("恢复后附件 SHA-256 不一致：" + attachment.entry);
      }
    } catch (error) {
      errors.push("复验附件失败：" + attachment.entry + "：" + util.errText(error));
    }
  }

  // 4) 工作区产出文件：staging 与最终目标都复算尺寸 + SHA-256
  var workspaceFiles = workspaceRestoreGroups(manifest);
  for (var wi = 0; wi < workspaceFiles.length; wi += 1) {
    var group = workspaceFiles[wi];
    var groupTarget = mappingLookup(mapping, group.workspacePath);
    if (groupTarget === null) {
      errors.push("复验时工作区无目标映射：" + group.workspacePath);
      continue;
    }
    for (var fi = 0; fi < group.files.length; fi += 1) {
      var fileDecl = group.files[fi];
      // r19.18：与解包剪除、写入跳过保持一致，最终复验不要求被排除的 writer-lock 条目落盘。
      if (skipLockEntries && skipLockEntries[fileDecl.entry]) continue;
      var targetFile = join(groupTarget, fileDecl.rel);
      if (!util.isInsidePath(groupTarget, targetFile)) {
        errors.push("工作区文件目标越界：" + fileDecl.rel);
        continue;
      }
      if (isRuntimeLockTarget(paths, targetFile)) continue;
      try {
        var stagedWs = join(stagingDir, fileDecl.entry);
        var stagedWsInfo = await stat(stagedWs);
        if (!stagedWsInfo.isFile()) {
          errors.push("staging 工作区文件不是普通文件：" + fileDecl.rel);
        } else {
          if (stagedWsInfo.size !== fileDecl.size) errors.push("staging 工作区文件尺寸与 manifest 不一致：" + fileDecl.rel);
          if ((await util.sha256File(stagedWs)) !== fileDecl.sha256) errors.push("staging 工作区文件 SHA-256 与 manifest 不一致：" + fileDecl.rel);
        }
        var targetInfo = await stat(targetFile);
        if (!targetInfo.isFile()) {
          errors.push("恢复后工作区文件不是普通文件：" + fileDecl.rel);
        } else {
          if (targetInfo.size !== fileDecl.size) errors.push("恢复后工作区文件尺寸不一致：" + fileDecl.rel);
          if ((await util.sha256File(targetFile)) !== fileDecl.sha256) errors.push("恢复后工作区文件 SHA-256 不一致：" + fileDecl.rel);
        }
      } catch (error) {
        errors.push("复验工作区文件失败：" + fileDecl.rel + "：" + util.errText(error));
      }
    }
  }

  // 5) 注册表复验：必须与执行计划/ staging 独立重建的完整内容一致，
  //    不能只检查“目标文件可读且结构合法”。
  var registryRead = await util.readWorkspaceRegistry(paths.workspaceRegistryPath);
  var expectedRegistryValue = null;
  if (expectedRegistry && typeof expectedRegistry === "object" && (expectedRegistry.canonical || expectedRegistry.registry)) {
    expectedRegistryValue = {
      ok: true,
      registry: expectedRegistry.registry || null,
      canonical: expectedRegistry.canonical || canonicalRegistryJson(expectedRegistry.registry),
      source: expectedRegistry.source || "caller",
    };
  } else {
    expectedRegistryValue = await buildExpectedRegistryFromStaging(manifest, mapping, stagingDir);
  }
  if (!expectedRegistryValue.ok) {
    errors.push("无法建立独立的预期 workspace.json 依据：" + (expectedRegistryValue.reason || "unknown"));
  }
  if (!registryRead.readable || !registryRead.schemaValid) {
    errors.push("恢复后 workspace.json 不可读或结构异常：" + registryRead.errors.slice(0, 6).join("；"));
  } else {
    var registry = registryRead.registry;
    if (expectedRegistryValue.ok) {
      var actualCanonical = canonicalRegistryJson(registry);
      if (actualCanonical !== expectedRegistryValue.canonical) {
        errors.push(
          "恢复后 workspace.json 内容与本次恢复计划不一致：" +
            describeRegistryDiff(expectedRegistryValue.registry, registry)
        );
      }
    }
    var table = registryRead.projection.workspaces;
    for (var id in table) {
      if (!Object.prototype.hasOwnProperty.call(table, id)) continue;
      var record = table[id];
      for (var ri = 0; ri < record.resourcePaths.length; ri += 1) {
        var workspacePath = record.resourcePaths[ri];
        if (!fmt.isAbsolutePosixPath(workspacePath)) errors.push("工作区路径非法：" + id);
        else if (!(await util.isDirectory(workspacePath))) warnings.push("工作区目录尚不存在（会话目录会在首次使用前由系统创建）：" + workspacePath);
      }
      if (!Array.isArray(record.sessionIds)) errors.push("工作区 sessionIds 缺失：" + id);
    }
  }
  return { ok: errors.length === 0, errors: errors, warnings: warnings };
}

function buildRestoreReportText(sessions, registry, files, attachments, skipped) {
  var lines = [];
  lines.push("恢复成功。");
  lines.push("- 会话：" + sessions + " 个");
  lines.push("- 工作区：" + Object.keys(registry.tables.workspaces).length + " 个");
  lines.push("- 工作区产出文件：" + files + " 个");
  lines.push("- 附件：" + attachments + " 个");
  if (skipped.length > 0) {
    lines.push("- 跳过的不完整/冲突会话：" + skipped.length + " 个（详见恢复报告）");
  }
  lines.push("");
  lines.push("必须冷重启：请划掉 DSHM 后台并重新打开应用，重启前不要新建会话，否则恢复的工作区注册表可能被运行中的实例覆盖。");
  return lines.join("\n");
}

// ── 只读检查入口（供 Node 24 行为测试；不写目标） ──────────────────────────
export async function inspectRestoreTargetForTests(paths) {
  return readTargetState(paths);
}

export async function buildTargetMappingForTests(paths, sourcePaths) {
  return buildTargetMapping(paths, sourcePaths);
}

// 只读复验函数没有副作用；导出给 Node 24 行为测试直接构造篡改场景。
// 生产路径仍只由 executeRestore 在 staging 存在时调用。
// expectedRegistry 省略时，registry 预期值由 staging + manifest 独立重建（不读目标）。
export async function verifyRestoreForTests(runtime, manifest, mapping, restoredSessionIds, stagingDir, expectedRegistry, skipLockEntries) {
  return verifyRestore(runtime, manifest, mapping, restoredSessionIds, stagingDir, expectedRegistry, skipLockEntries);
}
