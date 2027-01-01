// ===== 共享页面状态机（救援面板与正常页启动器互斥的唯一判定）=====
// 目标：标准失败页 / pending-only 只能出现救援入口；健康页只能出现安全中心启动器；
// loading 与未知状态不挂载任何入口；救援/面板自身的 input/textarea 不算健康 UI。
(function () {
  "use strict";
  try {
    if (window.__DSHM_PAGE_STATE__) return;
  } catch (error) {
    return;
  }
  var HEALTHY_UI_SELECTOR = '[role="tree"],textarea,[contenteditable="true"],[role="textbox"],input:not([type="hidden"])';
  // 本插件自己创建的 DOM 不得被误判为“健康 UI”或“页面已进入正常状态”。
  var OWNED_SELECTOR = '#dshm-boot-rescue-overlay,[data-dshm-boot-rescue],.dbr-overlay,[data-dshm-security-launcher],.dshm-sec-launcher,.dshm-sec-overlay,[data-dshm-security-panel],.dshm-sec-panel,[data-dshm-security-sidebar],[data-dshm-security-edge],[data-dshm-security-panel-style]';
  var FAILURE_PATTERNS = [
    /Failed to load plugins/i,
    /web boot:\s*\d+\s+entr(?:y|ies)\s+did not activate/i,
    /pending \(waiting for service/i,
    /failed to import loader entry/i,
    /failed to apply loader entry/i,
    /failed to resolve loader entry/i,
    /failed to initialize loader entry/i,
    /client-modules:\s*bundle script\s+\S+\s+failed to load/i,
    /import failed\b/i
  ];
  var listeners = [];
  var lastState = null;
  var observer = null;
  var emitTimer = null;

  function isOwned(element) {
    try {
      return !!(element && element.closest && element.closest(OWNED_SELECTOR));
    } catch (error) {
      return false;
    }
  }

  function rootElement() {
    return document.getElementById("root") || document.body || null;
  }

  function rootText() {
    try {
      var root = rootElement();
      return root ? String(root.textContent || "").slice(0, 12000) : "";
    } catch (error) {
      return "";
    }
  }

  function failureTextPresent(text) {
    for (var index = 0; index < FAILURE_PATTERNS.length; index += 1) {
      if (FAILURE_PATTERNS[index].test(text)) return true;
    }
    return false;
  }

  function healthyUiPresent() {
    try {
      var nodes = document.querySelectorAll(HEALTHY_UI_SELECTOR);
      for (var index = 0; index < nodes.length; index += 1) {
        if (!isOwned(nodes[index])) return true;
      }
      return false;
    } catch (error) {
      return false;
    }
  }

  // 明确的启动失败容器/标记：优先于“正文关键词”，且文本作用域限制在失败容器内，
  // 避免健康页聊天正文讨论事故文案时误判为失败页。
  function failureContainerPresent() {
    try {
      var nodes = document.querySelectorAll("[data-dsh-boot],[data-dsh-boot-failed],[data-dshm-boot-failed]");
      for (var index = 0; index < nodes.length; index += 1) {
        var node = nodes[index];
        if (!node || isOwned(node)) continue;
        if (failureTextPresent(String(node.textContent || ""))) return true;
      }
      return false;
    } catch (error) {
      return false;
    }
  }

  function computeState() {
    try {
      if (!rootElement()) return "unknown";
      // 1) 明确启动失败容器/标记：优先 failure。
      if (failureContainerPresent()) return "failure";
      var text = rootText();
      var healthy = healthyUiPresent();
      // 2) 已确认存在非本插件的健康 UI 时，不得仅因聊天正文出现事故关键词判 failure；
      //    但非健康页（含 pending-only）仍允许用正文失败信号判 failure。
      if (!healthy && failureTextPresent(text)) return "failure";
      if (document.querySelector("[data-dsh-boot-spinner]")) return "loading";
      if (/Loading plugins/i.test(text)) return "loading";
      if (healthy) return "healthy";
      return "unknown";
    } catch (error) {
      return "unknown";
    }
  }

  function emit() {
    var next = computeState();
    if (next === lastState) return;
    lastState = next;
    for (var index = 0; index < listeners.length; index += 1) {
      try {
        listeners[index](next);
      } catch (error) {
        // 监听器异常不得影响页面
      }
    }
  }

  function scheduleEmit() {
    if (emitTimer) return;
    emitTimer = window.setTimeout(function () {
      emitTimer = null;
      emit();
    }, 50);
  }

  function startObserver() {
    try {
      if (observer || typeof MutationObserver === "undefined") {
        emit();
        return;
      }
      var target = document.documentElement || document.body;
      if (!target) return;
      // 正常页可能长期打开。持续监听宿主状态，但跳过本插件自己造成的进度/面板重绘。
      observer = new MutationObserver(function (records) {
        for (var i = 0; i < records.length; i += 1) {
          var record = records[i];
          var node = record.target;
          if (isOwned(node && node.nodeType === 1 ? node : node && node.parentElement)) continue;
          if (record.type === "childList") {
            var foreign = false;
            var changes = [record.addedNodes, record.removedNodes];
            for (var j = 0; j < changes.length && !foreign; j += 1) {
              for (var k = 0; k < changes[j].length; k += 1) {
                if (!isOwned(changes[j][k])) { foreign = true; break; }
              }
            }
            if (!foreign) continue;
          }
          scheduleEmit();
          break;
        }
      });
      observer.observe(target, { childList: true, characterData: true, subtree: true, attributes: true });
      emit();
    } catch (error) {
      // ignore
    }
  }

  window.__DSHM_PAGE_STATE__ = {
    get: computeState,
    refresh: emit,
    isOwned: isOwned,
    HEALTHY_UI_SELECTOR: HEALTHY_UI_SELECTOR,
    onChange: function (listener) {
      if (typeof listener !== "function") return;
      listeners.push(listener);
      try {
        listener(computeState());
      } catch (error) {
        // ignore
      }
    }
  };

  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", startObserver, { once: true });
  else startObserver();
})();

// dshm-boot-rescue — 失败页救援脚本（单文件、零依赖，由宿主 tapIndex 注入浏览器）。
//
// 失败页识别契约。关键行为：
//   * 只在 DSHM「插件加载失败页」挂载：根文本含 "Failed to load plugins" 且没有健康 UI 时。
//     失败页 root 在 #root 内、标题是一个 div，因此这里只按根节点文本检测。
//   * 已知失败文案全部识别：failed to import loader entry、failed to apply / resolve /
//     initialize loader entry、client-modules: bundle script ... failed to load、
//     web boot: N entries did not activate、<name>: pending (waiting for service: ...)。
//   * 插件启停只在进程启动时拼装，本页面里做任何重载都不会生效 —— 脚本从不触发页面重载，
//     只写带标记的停用行并提示「停用后请划掉后台重新打开应用」。
//   * 只用 var/function 传统语法（ArkWeb 兼容）；全部逻辑 try/catch；零遥测。
(function () {
  "use strict";

  try {
    if (window.__DSHM_BOOT_RESCUE__) return;
    window.__DSHM_BOOT_RESCUE__ = true;
  } catch (error) {
    return;
  }

  // ── 1. 常量 ───────────────────────────────────────────────────────────────
  var API_STATE = "/dshm-boot-rescue/state";
  var API_STATE_FAST = "/dshm-boot-rescue/state?view=rescue";
  var API_DIAGNOSIS = "/dshm-boot-rescue/diagnosis";
  var API_DIAGNOSTICS = "/dshm-boot-rescue/diagnostics";
  var API_BACKUP_STATE = "/dshm-boot-rescue/backup/api/state";
  var API_BACKUP_STATE_JOB = "/dshm-boot-rescue/backup/api/state?jobOnly=1";
  var API_BACKUP_EMERGENCY = "/dshm-boot-rescue/backup/api/emergency";
  var API_DISABLE = "/dshm-boot-rescue/disable";
  var API_RESTORE = "/dshm-boot-rescue/restore";
  var API_HEALTH = "/dshm-boot-rescue/health";
  // 失败页标题：「Failed to load plugins」渲染在 #root 内的一个 div 里，不是语义标题元素。
  var FAILURE_TITLE = "Failed to load plugins";
  // 健康 DSHM 界面一定存在树控件或可编辑控件；聊天里引用错误文本时用它排除误挂。
  var HEALTHY_UI_SELECTOR = '[role="tree"],textarea,[contenteditable="true"],[role="textbox"],input:not([type="hidden"])';
  var PREVIEW_ATTR = "data-dshm-boot-rescue-preview";
  var MAX_SELECTION = 32;
  var MAX_WATCH_MS = 120000;
  var MAX_FAILURE_TEXT = 12000;
  var RESTART_GUIDE = "停用后请划掉后台重新打开应用";
  var RESTART_DETAIL = "插件启停只在进程启动时拼装，重新打开本页面不会生效";
  var PREVIEW_NOTICE = "只读自检：不会修改任何配置";
  // 严格 rows-only：本版本不再有 patch-fallback 降级模式，面板也不展示该模式承诺。
  var SERVICE_DOWN_TITLE = "救援服务暂时不可用";
  var EMERGENCY_POLL_MS = 1200;
  var EMERGENCY_POLL_MAX = 600;
  var DIAG_POLL_MS = 650;
  var DIAG_POLL_MAX = 20;
  // 已知失败文案逐条识别（name 只用于诊断；不要求每条同时出现）：
  //   failed to import loader entry <name> (<pkg>)
  //   failed to apply / resolve / initialize loader entry <name> (<pkg>)
  //   client-modules: bundle script <url> failed to load
  //   web boot: N entries did not activate（整体错误，不单独提取名字）
  //   <name>: pending (waiting for service: <service>)
  var LOADER_HINT_PATTERNS = [
    /failed to import loader entry\s+([^\s(]+)(?:\s+\(([^)]+)\))?/i,
    /failed to apply loader entry\s+([^\s(]+)(?:\s+\(([^)]+)\))?/i,
    /failed to resolve loader entry\s+([^\s(]+)(?:\s+\(([^)]+)\))?/i,
    /failed to initialize loader entry\s+([^\s(]+)(?:\s+\(([^)]+)\))?/i
  ];
  var BUNDLE_HINT_PATTERN = /client-modules:\s*bundle script\s+([^\s]+)\s+failed to load/i;
  var ACTIVATION_PATTERN = /web boot:\s*\d+\s+entr(?:y|ies)\s+did not activate/i;
  var PENDING_HINT_PATTERN = /([^\s:]+):\s*pending \(waiting for service[^)]*\)/i;
  // dsh 0.2.1 的失败项实际文案是 "<name>: import failed: <message>" /
  // "<name>: import failed (see console for the import error)"（见核心 bundle 的 bZ()）。
  var IMPORT_FAILED_PATTERN = /([^\s:]+):\s*import failed\b/i;
  var ENTRY_FAILED_PATTERN = /([^\s:]+):\s*(?:activation failed\b|failed:\s*\S)/i;

  // ── 2. 运行时状态 ─────────────────────────────────────────────────────────
  var INSERTED = false;
  var observer = null;
  var watchStopTimer = null;
  var mountTimer = null;
  var restoreConfirmTimer = null;
  var panel = null;
  var isPreview = false;
  var failureText = "";
  var model = {
    version: "", generatedAt: "", mode: "rows", writable: true,
    readOnlyReason: "", readOnlyReasonCode: "", warning: "",
    rowsPath: "", profileDir: "",
    entries: [], rescueRows: {}, rescueLegacyRows: {}, rescueAnomalies: [], suspects: {}, selected: {}, autoSelected: {},
    riskEvidence: [], riskEvidenceAuthoritative: false, riskRenderError: "", bootDiagnosis: null, diagnosisSentSig: "",
    filter: "user", query: "", busy: false, confirmRestore: false,
    statusText: "", statusTone: "",
    backup: null, coexistence: null, task: null, emergencyArmed: false,
    detailsOpen: Object.create(null),
    stateLoaded: false, stateStale: false, selectionTouched: false,
    diagnosis: null, diagnosisPhase: "", diagnosisPollError: "", diagnosisStartedAt: 0,
    diagnosisPollActive: false, diagnosisPollInFlight: false,
    diagnosisPollTimer: null, diagnosisPollAttempts: 0, diagnosisGeneration: 0,
    diagnosisTimingDone: false, installedScan: null,
    jobTimer: null, jobAttempts: 0, jobFailures: 0,
    jobRequestInFlight: false, jobGeneration: 0
  };

  // 真实时延记录：只写真实时间戳/差值，不填充任何估算值。
  function beginRescueTiming() {
    var mountAt = Date.now();
    try {
      window.__DSHM_RESCUE_TIMING__ = { mountAt: mountAt, fastStateMs: null, diagnosisMs: null, firstPaintMs: null };
      return window.__DSHM_RESCUE_TIMING__;
    } catch (error) {
      return null;
    }
  }

  // r19.20：渲染/状态合并异常必须有可诊断日志，不能静默吞掉；同时写入窗口错误环形记录，便于“复制诊断”。
  function clientDiagnosticLog(scope, error) {
    var message = "";
    try {
      message = error && error.message ? String(error.message) : String(error);
      var entry = { scope: String(scope || "client"), message: message.slice(0, 500), at: Date.now() };
      try {
        if (typeof window !== "undefined" && window) {
          if (!Array.isArray(window.__DSHM_BOOT_RESCUE_ERRORS__)) window.__DSHM_BOOT_RESCUE_ERRORS__ = [];
          if (window.__DSHM_BOOT_RESCUE_ERRORS__.length < 50) window.__DSHM_BOOT_RESCUE_ERRORS__.push(entry);
        }
      } catch (_) { /* ignore */ }
      if (typeof console !== "undefined" && console && typeof console.warn === "function") {
        console.warn("[dshm-boot-rescue] " + entry.scope + "：" + entry.message);
      }
    } catch (_) {
      message = "diagnostic-log-failed";
    }
    return message;
  }

  /**
   * r19.20：合并 Host 返回的风险证据。
   *   · 非空数组：视为新的权威结果，替换；
   *   · 空数组：只有 Host 明确声明“权威空状态”才允许清空，否则保留已有的已验证风险（避免诊断轮询/旧夹具把风险列表清空）；
   *   · 缺失：保留已有风险。
   */
  function adoptIncomingRiskEvidence(raw, options) {
    var opts = options && typeof options === "object" ? options : {};
    var authoritative = opts.authoritative === true;
    var emptyAuthoritative = opts.emptyAuthoritative === true;
    var source = String(opts.source || "state");
    if (!Array.isArray(raw)) {
      if (model.riskEvidence.length > 0) clientDiagnosticLog("risk-evidence-missing", new Error("Host response has no riskEvidence array; preserved " + model.riskEvidence.length + " existing risk group(s) from " + source));
      return false;
    }
    var incoming = normalizeRiskEvidence(raw);
    if (incoming.length > 0) {
      model.riskEvidence = incoming;
      model.riskEvidenceAuthoritative = authoritative;
      return true;
    }
    if (authoritative === true && emptyAuthoritative === true) {
      model.riskEvidence = [];
      model.riskEvidenceAuthoritative = true;
      return true;
    }
    if (model.riskEvidence.length > 0) {
      clientDiagnosticLog("risk-evidence-empty-non-authoritative", new Error("preserved " + model.riskEvidence.length + " existing risk group(s) from " + source));
    }
    return false;
  }

  function setRescueTiming(key, value) {
    try {
      var timing = window.__DSHM_RESCUE_TIMING__;
      if (timing && typeof timing === "object") timing[key] = value;
    } catch (error) {
      // ignore
    }
  }

  // ── 3. 通用工具 ───────────────────────────────────────────────────────────
  function esc(value) {
    try {
      return String(value === undefined || value === null ? "" : value).replace(/[&<>"']/g, function (character) {
        return character === "&" ? "&amp;" : character === "<" ? "&lt;" : character === ">" ? "&gt;" : character === '"' ? "&quot;" : "&#39;";
      });
    } catch (error) {
      return "";
    }
  }

  function normalizeText(value) {
    try {
      return String(value === undefined || value === null ? "" : value).replace(/\s+/g, " ").trim();
    } catch (error) {
      return "";
    }
  }

  function asStringArray(value) {
    var output = [];
    var index;
    try {
      if (typeof value === "string") value = [value];
      if (!value || !value.length) return output;
      for (index = 0; index < value.length; index++) {
        var item = String(value[index] === undefined || value[index] === null ? "" : value[index]).trim();
        if (item && output.indexOf(item) === -1) output.push(item);
      }
    } catch (error) {
      clientDiagnosticLog("as-string-array", error);
      return [];
    }
    return output;
  }

  function formatTime(value) {
    try {
      var date = new Date(value);
      if (isNaN(date.getTime())) return "";
      var pad = function (number) { return number < 10 ? "0" + number : String(number); };
      return date.getFullYear() + "-" + pad(date.getMonth() + 1) + "-" + pad(date.getDate()) + " " +
        pad(date.getHours()) + ":" + pad(date.getMinutes()) + ":" + pad(date.getSeconds());
    } catch (error) {
      return "";
    }
  }

  function errorMessage(error) {
    return error && error.message ? String(error.message) : "未知错误";
  }

  // ── 4. 条目判定 ───────────────────────────────────────────────────────────
  function groupKey(entry) {
    try {
      return String(entry.packageName || entry.id || "");
    } catch (error) {
      return "";
    }
  }

  function aliasesOf(raw) {
    var output = [];
    try {
      var list = raw && raw.aliases;
      for (var index = 0; list && index < list.length; index++) {
        var value = String(list[index] === undefined || list[index] === null ? "" : list[index]).trim();
        if (value && output.indexOf(value) === -1) output.push(value);
      }
    } catch (error) {
      return [];
    }
    return output;
  }

  // 防御式合并同 id 条目（服务端已去重，这里只做兜底）。
  function normalizeEntries(list) {
    var output = [];
    var byId = {};
    if (!list || !list.length) return output;
    try {
      for (var index = 0; index < list.length; index++) {
        var raw = list[index];
        if (!raw || !raw.id) continue;
        var id = String(raw.id);
        var entry = byId[id];
        if (!entry) {
          entry = {
            id: id, groupId: String(raw.groupId || ""),
            name: String(raw.name || raw.packageName || id), packageName: String(raw.packageName || ""),
            version: String(raw.version || ""),
            aliases: aliasesOf(raw), builtin: !!raw.builtin, protected: !!raw.protected,
            protectedReason: String(raw.protectedReason || ""), installed: raw.installed !== false,
            hasUserRow: !!raw.hasUserRow, disabled: !!raw.disabled,
            disabledByRescue: !!raw.disabledByRescue, actionable: raw.actionable !== false,
            legacyRescueMarker: !!raw.legacyRescueMarker,
            rescueMarkerAnomaly: String(raw.rescueMarkerAnomaly || ""),
            reason: String(raw.reason || "")
          };
          byId[id] = entry;
          output.push(entry);
          continue;
        }
        var extraAliases = aliasesOf(raw);
        for (var aliasIndex = 0; aliasIndex < extraAliases.length; aliasIndex++) {
          if (entry.aliases.indexOf(extraAliases[aliasIndex]) === -1) entry.aliases.push(extraAliases[aliasIndex]);
        }
        entry.hasUserRow = entry.hasUserRow || !!raw.hasUserRow;
        entry.installed = entry.installed || raw.installed !== false;
        if (!entry.version && raw.version) entry.version = String(raw.version);
        entry.disabled = entry.disabled || !!raw.disabled;
        entry.disabledByRescue = entry.disabledByRescue || !!raw.disabledByRescue;
        entry.legacyRescueMarker = entry.legacyRescueMarker || !!raw.legacyRescueMarker;
        if (!entry.rescueMarkerAnomaly && raw.rescueMarkerAnomaly) entry.rescueMarkerAnomaly = String(raw.rescueMarkerAnomaly);
        entry.builtin = entry.builtin || !!raw.builtin;
        entry.protected = entry.protected || !!raw.protected;
        entry.actionable = entry.actionable && raw.actionable !== false;
        if (!entry.reason && raw.reason) entry.reason = String(raw.reason);
        if (!entry.protectedReason && raw.protectedReason) entry.protectedReason = String(raw.protectedReason);
      }
    } catch (error) {
      return output;
    }
    return output;
  }

  function findEntry(id) {
    try {
      for (var index = 0; index < model.entries.length; index++) {
        if (model.entries[index].id === id) return model.entries[index];
      }
    } catch (error) {
      return null;
    }
    return null;
  }

  function isRescueDisabled(entry) {
    try {
      return !!entry.disabledByRescue || !!model.rescueRows[entry.id];
    } catch (error) {
      return false;
    }
  }

  function isRescueLegacy(entry) {
    try {
      return !!entry.legacyRescueMarker || !!model.rescueLegacyRows[entry.id];
    } catch (error) {
      return false;
    }
  }

  // 可写 + 非内置/受保护 + 未被救援停用 + 未被配置禁用。
  function isActionable(entry) {
    try {
      if (!entry || !model.writable || entry.actionable === false) return false;
      if (entry.builtin || entry.protected) return false;
      if (isRescueDisabled(entry) || entry.disabled) return false;
      return true;
    } catch (error) {
      return false;
    }
  }

  function isUserEntry(entry) {
    return !entry.builtin && !entry.protected;
  }

  // ── 5. 失败页检测与疑似识别（SPEC 4.2）────────────────────────────────────
  function hasKnownFailure(text) {
    try {
      var index;
      for (index = 0; index < LOADER_HINT_PATTERNS.length; index++) {
        if (LOADER_HINT_PATTERNS[index].test(text)) return true;
      }
      return BUNDLE_HINT_PATTERN.test(text) || ACTIVATION_PATTERN.test(text) || PENDING_HINT_PATTERN.test(text)
        || IMPORT_FAILED_PATTERN.test(text);
    } catch (error) {
      return false;
    }
  }

  // 从 client-modules 的 bundle URL 里尽力取出包名 / 插件 id。
  function packageNamesFromUrl(url) {
    var names = [];
    try {
      var value = String(url || "");
      try { value = decodeURIComponent(value); } catch (decodeError) { /* 用原始值继续 */ }
      var match = /\/plugins\/([^\/\s?#]+)\//.exec(value);
      if (match && match[1]) names.push(match[1]);
      match = /node_modules\/((?:@[^\/\s?#]+\/)?[^\/\s?#]+)/.exec(value);
      if (match && match[1]) names.push(match[1]);
      var file = value.split(/[?#]/)[0].split("/").pop() || "";
      if (file) {
        var base = file.replace(/\.(?:js|cjs|mjs|json)(?:\.map)?$/i, "");
        if (base) names.push(base);
      }
    } catch (error) {
      return names;
    }
    return names;
  }

  function collectHints(text) {
    var hints = [];
    var index;
    var match;
    try {
      for (index = 0; index < LOADER_HINT_PATTERNS.length; index++) {
        var pattern = new RegExp(LOADER_HINT_PATTERNS[index].source, "gi");
        while ((match = pattern.exec(text))) {
          if (match[1]) hints.push(match[1]);
          if (match[2]) hints.push(match[2]);
        }
      }
      var bundlePattern = new RegExp(BUNDLE_HINT_PATTERN.source, "gi");
      while ((match = bundlePattern.exec(text))) {
        var names = packageNamesFromUrl(match[1]);
        for (index = 0; index < names.length; index++) hints.push(names[index]);
      }
      var pendingPattern = new RegExp(PENDING_HINT_PATTERN.source, "gi");
      while ((match = pendingPattern.exec(text))) {
        if (match[1]) hints.push(match[1]);
      }
      var importFailedPattern = new RegExp(IMPORT_FAILED_PATTERN.source, "gi");
      while ((match = importFailedPattern.exec(text))) {
        if (match[1]) hints.push(match[1]);
      }
      var entryFailedPattern = new RegExp(ENTRY_FAILED_PATTERN.source, "gi");
      while ((match = entryFailedPattern.exec(text))) {
        if (match[1]) hints.push(match[1]);
      }
    } catch (error) {
      return hints;
    }
    return hints;
  }

  function identifySuspects(entries, text) {
    var suspects = {};
    var index;
    try {
      var hints = collectHints(text);
      var lowerText = String(text || "").toLowerCase();
      var lowerHints = [];
      for (index = 0; index < hints.length; index++) {
        var hint = String(hints[index] === undefined || hints[index] === null ? "" : hints[index]).trim().toLowerCase();
        if (hint) lowerHints.push(hint);
      }
      for (index = 0; index < entries.length; index++) {
        var entry = entries[index];
        var values = [entry.id, entry.name, entry.packageName].concat(entry.aliases || []);
        for (var valueIndex = 0; valueIndex < values.length; valueIndex++) {
          var value = String(values[valueIndex] === undefined || values[valueIndex] === null ? "" : values[valueIndex]).trim().toLowerCase();
          if (value && lowerHints.indexOf(value) !== -1) { suspects[entry.id] = true; break; }
        }
      }
      // 兜底：较长且带 -/@/. 的 alias 出现在失败页文本里即命中（短 alias 只认精确命中）。
      for (index = 0; index < entries.length; index++) {
        if (suspects[entries[index].id]) continue;
        var aliases = entries[index].aliases || [];
        for (var aliasIndex = 0; aliasIndex < aliases.length; aliasIndex++) {
          var alias = String(aliases[aliasIndex] || "").trim().toLowerCase();
          if (alias.length >= 5 && /[-@.]/.test(alias) && lowerText.indexOf(alias) !== -1) {
            suspects[entries[index].id] = true;
            break;
          }
        }
      }
      // 整插件：命中 entry 的同 groupId 条目全部视为疑似（整组停用）。
      var groups = {};
      for (index = 0; index < entries.length; index++) {
        if (suspects[entries[index].id]) groups[groupKey(entries[index])] = true;
      }
      for (index = 0; index < entries.length; index++) {
        if (groups[groupKey(entries[index])]) suspects[entries[index].id] = true;
      }
    } catch (error) {
      return suspects;
    }
    return suspects;
  }

  function normalizeRiskEvidence(raw) {
    var output = [];
    try {
      if (!Array.isArray(raw)) return output;
      for (var index = 0; index < raw.length && output.length < 30; index++) {
        var item = raw[index];
        if (!item || typeof item !== "object") continue;
        var id = String(item.id || item.pluginId || "").trim();
        if (!id) continue;
        var items = [];
        if (Array.isArray(item.items)) {
          for (var j = 0; j < item.items.length && items.length < 20; j++) {
            var risk = item.items[j];
            if (!risk || typeof risk !== "object") continue;
            items.push({
              category: String(risk.category || "risk"),
              label: String(risk.label || risk.category || "风险证据"),
              source: String(risk.source || "未知来源"),
              sourceType: String(risk.sourceType || ""),
              evidence: String(risk.evidence || ""),
              action: String(risk.action || item.action || "保持停用并建议卸载该插件；冷重启后确认。")
            });
          }
        }
        output.push({
          id: id,
          name: String(item.name || id),
          packageName: String(item.packageName || ""),
          version: String(item.version || "unknown"),
          categories: asStringArray(item.categories),
          items: items,
          action: String(item.action || ""),
          role: String(item.role || "culprit"),
          matchedEntry: item.matchedEntry === true ? id : (typeof item.matchedEntry === "string" ? item.matchedEntry : "")
        });
      }
    } catch (error) {
      clientDiagnosticLog("normalize-risk-evidence", error);
      return [];
    }
    return output;
  }

  function entryMatchesRisk(entry, risk) {
    try {
      if (!entry || !risk) return false;
      if (risk.matchedEntry) return entry.id === risk.matchedEntry;
      var tokens = [risk.id, risk.packageName, risk.name];
      var values = [entry.id, entry.name, entry.packageName].concat(entry.aliases || []);
      for (var i = 0; i < tokens.length; i++) {
        var token = String(tokens[i] === undefined || tokens[i] === null ? "" : tokens[i]).trim().toLowerCase();
        if (!token) continue;
        for (var j = 0; j < values.length; j++) {
          var value = String(values[j] === undefined || values[j] === null ? "" : values[j]).trim().toLowerCase();
          if (value && value === token) return true;
        }
      }
    } catch (error) {
      return false;
    }
    return false;
  }

  // 返回失败页根节点；健康 UI、空页、加载页一律返回 null（永不挂载）。
  function findFailureRoot() {
    try {
      var root = document.getElementById("root") || document.body;
      if (!root || !root.querySelector) return null;
      if (healthyUiPresent()) return null;
      var text = normalizeText(root.textContent || "");
      if (!text) return null;
      failureText = text.slice(0, MAX_FAILURE_TEXT);
      // 兜底要求：有标题即挂载，不依赖细节文案；已知失败正则只作附加信号。
      if (text.indexOf(FAILURE_TITLE) === -1 && !hasKnownFailure(text)) return null;
      return root;
    } catch (error) {
      return null;
    }
  }

  function applyRiskSuspects() {
    var affected = Object.create(null);
    var direct = Object.create(null);
    var groups = model.bootDiagnosis && model.bootDiagnosis.affectedEntries;
    if (Array.isArray(groups)) groups.forEach(function (item) { if (item && item.pluginId) affected[item.pluginId] = true; });
    for (var i = 0; i < model.riskEvidence.length; i++) {
      var risk = model.riskEvidence[i];
      var matches = model.entries.filter(function (entry) { return entryMatchesRisk(entry, risk); });
      if (matches.length !== 1) continue;
      var id = matches[0].id;
      if (riskRoleOf(risk) === "culprit") direct[id] = true;
      else affected[id] = true;
    }
    Object.keys(affected).forEach(function (id) {
      if (!direct[id]) delete model.suspects[id];
    });
    Object.keys(direct).forEach(function (id) { model.suspects[id] = true; });
  }

  // ── 6. state 归一化（SPEC 5.2）────────────────────────────────────────────
  // options.preserveSelection: 保留当前选择/过滤/查询/状态文案，仅丢弃已消失的选中 id；
  // options.autoSelect === false: 即使未手动改动选择也不自动追加疑似项（用于任务结束后的权威刷新）。
  function normalizeState(state, options) {
    var opts = options || {};
    var preserveSelection = opts.preserveSelection === true;
    var preserveView = preserveSelection || opts.preserveView === true;
    var preserveStatus = preserveSelection || opts.preserveStatus === true;
    var autoSelect = opts.autoSelect !== false;
    var previousSelected = model.selected || {};
    var previousFilter = model.filter;
    var previousQuery = model.query;
    var previousStatusText = model.statusText;
    var previousStatusTone = model.statusTone;
    var previousConfirmRestore = model.confirmRestore;
    try {
      var data = state || {};
      model.version = String(data.version || "");
      model.generatedAt = String(data.generatedAt || "");
      model.mode = String(data.mode || "rows");
      model.writable = data.writable !== false;
      model.readOnlyReason = String(data.readOnlyReason || "");
      model.readOnlyReasonCode = String(data.readOnlyReasonCode || "");
      model.warning = String(data.warning || "");
      model.rowsPath = String(data.rowsPath || "");
      model.profileDir = String(data.profileDir || "");
      model.entries = normalizeEntries(data.entries);
      model.backup = data.backup && typeof data.backup === "object" ? data.backup : null;
      model.hostLoaderHistory = data.hostLoaderHistory || null;
      model.bootDiagnosis = data.bootDiagnosis && typeof data.bootDiagnosis === "object" ? data.bootDiagnosis : null;
      model.coexistence = data.coexistence || (model.backup && model.backup.coexistence) || null;
      model.rescueRows = {};
      model.rescueLegacyRows = {};
      model.rescueAnomalies = [];
      var index;
      var rescue = asStringArray(data.rescueRows);
      for (index = 0; index < rescue.length; index++) model.rescueRows[rescue[index]] = true;
      var legacy = asStringArray(data.rescueLegacyRows);
      for (index = 0; index < legacy.length; index++) model.rescueLegacyRows[legacy[index]] = true;
      if (Array.isArray(data.rescueAnomalies)) {
        for (index = 0; index < data.rescueAnomalies.length; index++) {
          var anomaly = data.rescueAnomalies[index];
          if (anomaly && typeof anomaly === "object") {
            // 空 marker id 也是结构异常（例如 "# [dshm-boot-rescue] disabled " 后没有 id）；
            // 不得因为 id 为空字符串而把该异常从计数与诊断中丢掉。
            model.rescueAnomalies.push({
              id: anomaly.id === undefined || anomaly.id === null ? "" : String(anomaly.id),
              reason: String(anomaly.reason || "invalid marker"),
              line: anomaly.line
            });
          }
        }
      }
      for (index = 0; index < model.entries.length; index++) {
        if (model.rescueRows[model.entries[index].id]) model.entries[index].disabledByRescue = true;
        if (model.rescueLegacyRows[model.entries[index].id]) model.entries[index].legacyRescueMarker = true;
      }
      model.suspects = identifySuspects(model.entries, failureText);
      adoptIncomingRiskEvidence(data.riskEvidence, {
        authoritative: data.riskEvidenceAuthoritative === true,
        emptyAuthoritative: data.riskEvidenceEmptyAuthoritative === true,
        source: "state",
      });
      applyRiskSuspects();
      var actionableSuspects = 0;
      for (index = 0; index < model.entries.length; index++) {
        var suspectEntry = model.entries[index];
        if (model.suspects[suspectEntry.id] && isActionable(suspectEntry)) actionableSuspects++;
      }
      var selected = 0;
      if (preserveSelection) {
        // 只保留仍存在的选中项；已消失的 id 才丢弃。
        var kept = {};
        for (index = 0; index < model.entries.length; index++) {
          var keptId = model.entries[index].id;
          if (previousSelected[keptId] && (model.selectionTouched || !model.autoSelected[keptId] || model.suspects[keptId])) kept[keptId] = true;
          else delete model.autoSelected[keptId];
        }
        model.selected = kept;
        if (model.selectionTouched === true) model.autoSelected = {};
        // 未手动改过选择时，可把新识别出的可操作疑似项并入选择（永不覆盖/清空已有选择）。
        if (autoSelect && model.selectionTouched !== true) {
          selected = countSelected();
          for (index = 0; index < model.entries.length && selected < MAX_SELECTION; index++) {
            var autoEntry = model.entries[index];
            if (model.selected[autoEntry.id] || !model.suspects[autoEntry.id] || !isActionable(autoEntry)) continue;
            model.selected[autoEntry.id] = true;
            model.autoSelected[autoEntry.id] = true;
            selected++;
          }
        }
      } else {
        // 自动勾选所有可操作的疑似项（最多 32 项）。
        model.selected = {};
        model.autoSelected = {};
        model.selectionTouched = false;
        for (index = 0; index < model.entries.length; index++) {
          var entry = model.entries[index];
          if (!model.suspects[entry.id] || !isActionable(entry)) continue;
          if (selected >= MAX_SELECTION) break;
          model.selected[entry.id] = true;
          model.autoSelected[entry.id] = true;
          selected++;
        }
      }
      if (preserveView && (previousFilter === "suspect" || previousFilter === "user" || previousFilter === "rescue" || previousFilter === "all")) {
        model.filter = previousFilter;
        model.query = previousQuery;
      } else {
        // 有「可操作」疑似时默认看「疑似故障」，否则默认「用户插件」。
        // 疑似高亮与诊断条不受影响：全部疑似项都受保护/不可操作时不再落入空标签页。
        model.filter = actionableSuspects ? "suspect" : "user";
        model.query = "";
      }
      model.confirmRestore = preserveSelection ? previousConfirmRestore : false;
      model.statusText = preserveStatus ? previousStatusText : "";
      model.statusTone = preserveStatus ? previousStatusTone : "";
      model.busy = false;
    } catch (error) {
      model.entries = [];
      model.suspects = {};
      model.selected = {};
      model.autoSelected = {};
    }
  }

  // ── 7. 样式（固定覆盖层 + 暗色适配，类前缀统一 dbr-）──────────────────────
  function detectDark() {
    try {
      if (document.body && document.body.hasAttribute("data-ds-dark-theme")) return true;
      if (document.documentElement && document.documentElement.hasAttribute("data-ds-dark-theme")) return true;
      if (document.documentElement) {
        var explicit = document.documentElement.getAttribute("data-theme") || document.documentElement.getAttribute("data-color-scheme");
        if (explicit === "dark") return true;
        if (explicit === "light") return false;
      }
      return !!(window.matchMedia && window.matchMedia("(prefers-color-scheme: dark)").matches);
    } catch (error) {
      return false;
    }
  }

  function injectStyles() {
    try {
      if (document.getElementById("dshm-boot-rescue-styles")) return;
      var style = document.createElement("style");
      style.id = "dshm-boot-rescue-styles";
      style.textContent = [
        ".dbr-overlay{--dbr-bg:#fff;--dbr-raised:#f5f6f8;--dbr-hover:#edf1f5;--dbr-border:#dde2e8;--dbr-border-strong:#c4ccd5;--dbr-text:#1c232b;--dbr-muted:#68727e;--dbr-faint:#8a939e;--dbr-accent:#c4543a;--dbr-accent-hover:#ab452d;--dbr-accent-ink:#fff;--dbr-warn-bg:#fff6e8;--dbr-warn-border:#ecc78d;--dbr-warn-text:#8a4a15;--dbr-danger:#c34a4a;--dbr-ok:#2b8f68;position:fixed;inset:0;z-index:2147483000;overflow:auto;overscroll-behavior:contain;padding:24px 12px 56px;background:rgba(10,14,20,.5);color:var(--dbr-text);font:13px/1.55 'HarmonyOS Sans',Inter,system-ui,-apple-system,'Segoe UI',sans-serif;text-align:left;-webkit-overflow-scrolling:touch}",
        ".dbr-overlay.dbr-dark{--dbr-bg:#1a1d21;--dbr-raised:#24272c;--dbr-hover:#2b2f35;--dbr-border:#33383f;--dbr-border-strong:#464d56;--dbr-text:#eef1f4;--dbr-muted:#a6aeb8;--dbr-faint:#7e8893;--dbr-accent:#e07a5f;--dbr-accent-hover:#ea8b72;--dbr-accent-ink:#17191c;--dbr-warn-bg:#2c241c;--dbr-warn-border:#6b4a27;--dbr-warn-text:#f1bd80;--dbr-danger:#e06868;--dbr-ok:#54b98d;background:rgba(0,0,0,.6)}",
        ".dbr-overlay *,.dbr-overlay *:before,.dbr-overlay *:after{box-sizing:border-box}.dbr-overlay [hidden]{display:none!important}.dbr-overlay button,.dbr-overlay input{font:inherit;color:inherit}.dbr-overlay button{appearance:none;border:0;background:transparent;cursor:pointer}.dbr-svg{width:18px;height:18px;fill:none;stroke:currentColor;stroke-width:1.8;stroke-linecap:round;stroke-linejoin:round;display:block;flex:0 0 auto}",
        ".dbr-card{width:min(760px, calc(100% - 24px));margin:0 auto;background:var(--dbr-bg);border:1px solid var(--dbr-border);border-radius:18px;box-shadow:0 18px 60px rgba(8,12,18,.28);overflow:hidden}",
        ".dbr-head{display:flex;align-items:flex-start;gap:14px;padding:20px 22px 16px;border-bottom:1px solid var(--dbr-border)}",
        ".dbr-emblem{width:42px;height:42px;display:flex;align-items:center;justify-content:center;flex:0 0 auto;color:var(--dbr-accent);background:var(--dbr-raised);border:1px solid var(--dbr-border);border-radius:12px}.dbr-emblem .dbr-svg{width:23px;height:23px}",
        ".dbr-head-main{min-width:0;flex:1}.dbr-kicker{display:flex;align-items:center;gap:8px;color:var(--dbr-muted);font-size:10px;font-weight:700;letter-spacing:.12em}.dbr-live{display:inline-flex;align-items:center;gap:5px;letter-spacing:0;font-weight:600;text-transform:none}.dbr-dot{width:6px;height:6px;border-radius:50%;background:var(--dbr-ok);box-shadow:0 0 0 3px rgba(43,143,104,.14)}.dbr-live.dbr-readonly-state .dbr-dot{background:var(--dbr-warn-text);box-shadow:0 0 0 3px rgba(210,138,62,.16)}.dbr-live.dbr-degraded-state .dbr-dot{background:var(--dbr-danger);box-shadow:0 0 0 3px rgba(195,74,74,.16)}.dbr-live.dbr-preview-state .dbr-dot{background:var(--dbr-faint);box-shadow:none}",
        ".dbr-title{font-size:19px;line-height:1.35;font-weight:650;letter-spacing:-.01em;margin-top:3px}.dbr-subtitle{margin-top:3px;color:var(--dbr-muted);font-size:12px}.dbr-version{margin-top:3px;color:var(--dbr-faint);font:10px/1.4 ui-monospace,SFMono-Regular,Consolas,monospace}",
        ".dbr-preview{flex:0 0 auto;padding:3px 9px;border:1px solid var(--dbr-warn-border);border-radius:999px;background:var(--dbr-warn-bg);color:var(--dbr-warn-text);font-size:10px;font-weight:650;white-space:nowrap}",
        ".dbr-diagnosis{display:grid;grid-template-columns:auto minmax(0,1fr);align-items:start;gap:4px 8px;margin:10px 20px 0;padding:8px 10px;border:1px solid var(--dbr-warn-border);border-radius:11px;background:var(--dbr-warn-bg);color:var(--dbr-warn-text);writing-mode:horizontal-tb}.dbr-diagnosis-text,.dbr-diagnosis-note{min-width:0;white-space:normal;overflow-wrap:anywhere}.dbr-diagnosis-text strong{display:block;font-size:12px}.dbr-diagnosis-text span,.dbr-diagnosis-note{display:block;font-size:11px;line-height:1.45}.dbr-diagnosis-note{grid-column:2;font-weight:650}",
        ".dbr-diagnosis-status{margin:10px 20px 0;padding:8px 11px;border:1px dashed var(--dbr-border-strong);border-radius:9px;background:var(--dbr-raised);color:var(--dbr-muted);font-size:11.5px;line-height:1.5}.dbr-diagnosis-status[data-tone='error']{border-color:var(--dbr-warn-border);background:var(--dbr-warn-bg);color:var(--dbr-warn-text)}.dbr-diagnosis-status[data-tone='warn']{border-color:var(--dbr-warn-border);background:var(--dbr-warn-bg);color:var(--dbr-warn-text)}",
        ".dbr-risk-list{margin:10px 20px 0;padding:10px 12px;border:1px solid var(--dbr-warn-border);border-left:4px solid var(--dbr-danger);border-radius:10px;background:var(--dbr-warn-bg);color:var(--dbr-warn-text)}",
        ".dbr-risk-title{font-size:12px;font-weight:700}.dbr-risk-item{margin-top:8px;padding:8px 9px;border:1px solid var(--dbr-warn-border);border-radius:8px;background:var(--dbr-bg);color:var(--dbr-text)}",
        ".dbr-risk-name{font-size:12px;font-weight:650;line-height:1.45;overflow-wrap:anywhere;word-break:break-word}",
        ".dbr-risk-line{margin-top:4px;font-size:11px;line-height:1.55;overflow-wrap:anywhere;word-break:break-word}",
        ".dbr-warning{display:flex;align-items:flex-start;gap:10px;margin:12px 20px 0;padding:11px 12px;border:1px solid var(--dbr-warn-border);border-left:3px solid var(--dbr-danger);border-radius:10px;background:var(--dbr-warn-bg);color:var(--dbr-warn-text)}.dbr-warning .dbr-svg{margin-top:1px;color:var(--dbr-danger)}.dbr-warning-text strong{display:block;font-size:12px}.dbr-warning-text span{display:block;margin-top:2px;font-size:11.5px;line-height:1.5}",
        ".dbr-notice{display:flex;flex-direction:column;gap:2px;margin:14px 20px 0;padding:11px 13px;border-left:3px solid var(--dbr-accent);border-radius:8px;background:var(--dbr-raised)}.dbr-notice strong{font-size:12.5px}.dbr-notice span{color:var(--dbr-muted);font-size:11.5px}",
        ".dbr-controls{padding:14px 20px 8px}.dbr-search{width:100%;height:40px;padding:0 12px;color:var(--dbr-text);background:var(--dbr-raised);border:1px solid var(--dbr-border-strong);border-radius:10px;outline:none}.dbr-search::placeholder{color:var(--dbr-faint)}.dbr-search:focus{border-color:var(--dbr-accent);box-shadow:0 0 0 3px rgba(196,84,58,.16)}",
        ".dbr-tabs{display:flex;align-items:center;gap:3px;margin-top:10px;min-width:0;max-width:100%;overflow-x:auto;scrollbar-width:none}.dbr-tabs::-webkit-scrollbar{display:none}.dbr-tab{flex:0 0 auto;min-height:32px;padding:5px 10px;border-radius:8px;color:var(--dbr-muted);font-size:11.5px;white-space:nowrap}.dbr-tab:hover{background:var(--dbr-hover)}.dbr-tab[aria-selected='true']{color:var(--dbr-text);background:var(--dbr-raised);font-weight:650}",
        ".dbr-list-meta{display:flex;align-items:center;justify-content:space-between;gap:12px;padding:0 20px;min-height:30px;color:var(--dbr-muted);font-size:11px}.dbr-meta-actions{display:flex;gap:12px}.dbr-text-btn{padding:3px 0;color:var(--dbr-muted);font-size:11px}.dbr-text-btn:hover{color:var(--dbr-text)}.dbr-text-btn[disabled]{opacity:.4;cursor:not-allowed}",
        ".dbr-list{max-height:42vh;overflow:auto;padding:0 12px 8px;scrollbar-color:var(--dbr-border-strong) transparent}",
        ".dbr-item{display:flex;align-items:center;gap:10px;min-height:54px;padding:7px 9px;border:1px solid transparent;border-radius:10px}.dbr-item+.dbr-item{margin-top:3px}.dbr-item:hover{background:var(--dbr-hover)}.dbr-item.dbr-selected{border-color:var(--dbr-accent);background:var(--dbr-raised)}.dbr-item.dbr-suspect:not(.dbr-selected){border-color:var(--dbr-warn-border)}.dbr-item-main{display:flex;align-items:center;gap:10px;flex:1;min-width:0;cursor:pointer}.dbr-item-main.dbr-inert{cursor:default}",
        ".dbr-check{width:18px;height:18px;flex:0 0 auto;accent-color:var(--dbr-accent);cursor:pointer}.dbr-check[disabled]{cursor:not-allowed;opacity:.4}.dbr-plugin{display:flex;flex-direction:column;min-width:0;flex:1;gap:1px}.dbr-name{overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-size:12.5px;font-weight:600}.dbr-meta{overflow:hidden;text-overflow:ellipsis;white-space:nowrap;color:var(--dbr-muted);font:10.5px/1.4 ui-monospace,SFMono-Regular,Consolas,monospace}",
        ".dbr-badges{display:flex;flex-wrap:wrap;justify-content:flex-end;gap:4px;flex:0 1 auto;max-width:46%}.dbr-badge{padding:2px 7px;border:1px solid var(--dbr-border);border-radius:999px;background:var(--dbr-raised);color:var(--dbr-muted);font-size:10px;font-weight:600;white-space:nowrap}.dbr-badge-warn{border-color:var(--dbr-warn-border);background:var(--dbr-warn-bg);color:var(--dbr-warn-text)}.dbr-badge-info{border-color:var(--dbr-border-strong);color:var(--dbr-text)}.dbr-badge-muted{opacity:.85}",
        ".dbr-row-btn{flex:0 0 auto;min-height:28px;padding:3px 9px;border:1px solid var(--dbr-border-strong);border-radius:7px;font-size:11px;font-weight:600;white-space:nowrap}.dbr-row-btn:hover{background:var(--dbr-hover)}.dbr-row-btn[disabled]{opacity:.4;cursor:not-allowed}.dbr-empty{padding:28px 12px;text-align:center;color:var(--dbr-muted);font-size:12px}",
        ".dbr-readonly{margin:12px 20px 0;padding:12px 14px;border:1px solid var(--dbr-warn-border);border-radius:10px;background:var(--dbr-warn-bg);color:var(--dbr-warn-text);font-size:11.5px;line-height:1.55}.dbr-readonly-title{font-size:12px;font-weight:650;margin-bottom:4px}.dbr-readonly p{margin:4px 0 0}.dbr-readonly code,.dbr-fallback code{display:inline-block;padding:1px 5px;border-radius:5px;background:rgba(0,0,0,.06);font:11px/1.5 ui-monospace,SFMono-Regular,Consolas,monospace;word-break:break-all}",
        ".dbr-dark .dbr-readonly code,.dbr-dark .dbr-fallback code{background:rgba(255,255,255,.08)}",
        ".dbr-foot{display:flex;flex-direction:column;gap:10px;margin-top:14px;padding:14px 20px 16px;border-top:1px solid var(--dbr-border);background:var(--dbr-raised)}.dbr-status{min-height:18px;color:var(--dbr-muted);font-size:11.5px}.dbr-status[data-tone='error']{color:var(--dbr-danger)}.dbr-status[data-tone='success']{color:var(--dbr-ok)}.dbr-status[data-tone='warn']{color:var(--dbr-warn-text)}.dbr-status[data-tone='preview']{color:var(--dbr-warn-text)}.dbr-actions{display:flex;flex-wrap:wrap;justify-content:flex-end;gap:8px}",
        ".dbr-btn{display:inline-flex;align-items:center;justify-content:center;gap:6px;min-height:38px;padding:7px 14px;border:1px solid var(--dbr-border-strong);border-radius:10px;background:var(--dbr-bg);font-size:12px;font-weight:600;white-space:nowrap}.dbr-btn:hover{background:var(--dbr-hover)}.dbr-btn .dbr-svg{width:15px;height:15px}.dbr-btn.dbr-primary{border-color:var(--dbr-accent);background:var(--dbr-accent);color:var(--dbr-accent-ink)}.dbr-btn.dbr-primary:hover{background:var(--dbr-accent-hover);border-color:var(--dbr-accent-hover)}.dbr-btn.dbr-restore-confirm{border-color:var(--dbr-warn-border);background:var(--dbr-warn-bg);color:var(--dbr-warn-text)}.dbr-btn[disabled]{opacity:.45;cursor:not-allowed}",
        ".dbr-overlay button:focus-visible,.dbr-overlay input:focus-visible{outline:2px solid var(--dbr-accent);outline-offset:2px}",
        ".dbr-fallback-body{padding:24px}.dbr-fallback-body p{margin:10px 0 0;color:var(--dbr-muted);font-size:12px;line-height:1.6}.dbr-fallback-body .dbr-title{font-size:17px}.dbr-hint{color:var(--dbr-warn-text)!important}",
        "@media(max-width:640px){.dbr-overlay{padding:12px 8px 32px}.dbr-card{width:calc(100% - 16px);border-radius:14px}.dbr-head{padding:16px 15px 13px}.dbr-controls{padding:12px 15px 6px}.dbr-diagnosis,.dbr-notice,.dbr-warning,.dbr-readonly{margin-left:15px;margin-right:15px}.dbr-list-meta{padding:0 15px}.dbr-list{padding-left:7px;padding-right:7px;max-height:38vh}.dbr-foot{padding:12px 15px 14px}.dbr-actions{display:grid;grid-template-columns:1fr 1fr}.dbr-actions .dbr-primary{grid-column:1/-1}.dbr-btn{min-height:42px}.dbr-badges{max-width:38%}}",
        "@media(prefers-reduced-motion:reduce){.dbr-overlay *{animation:none!important;transition:none!important}}"
      ].join("");
      style.textContent += [
        ".dbr-emergency{margin:12px 20px 0;padding:12px 13px;border:1px solid var(--dbr-border);border-radius:12px;background:var(--dbr-raised)}",
        ".dbr-emergency-head{display:flex;align-items:flex-start;gap:10px}.dbr-emergency-title{font-size:13px;font-weight:700;flex:1}.dbr-emergency-note{margin-top:7px;color:var(--dbr-muted);font-size:11.5px;line-height:1.5}",
        ".dbr-emergency .dbr-btn{margin-top:9px}",
        ".dbr-emergency-actions{display:flex;flex-wrap:wrap;gap:8px}.dbr-emergency-actions .dbr-btn{margin-top:9px}",
        ".dbr-rescue-state{display:flex;align-items:flex-start;gap:10px;margin:14px 20px 0;padding:11px 13px;border:1px solid var(--dbr-warn-border);border-left:4px solid var(--dbr-danger);border-radius:10px;background:var(--dbr-warn-bg);color:var(--dbr-warn-text)}",
        ".dbr-rescue-state strong{flex:0 0 auto;font-size:12.5px;white-space:nowrap}",
        ".dbr-rescue-state span{min-width:0;font-size:11.5px;line-height:1.5}",
        ".dbr-help{margin:12px 20px 0;border:1px solid var(--dbr-border-strong);border-radius:12px;background:var(--dbr-bg);overflow:hidden}",
        ".dbr-help>summary{display:flex;align-items:center;gap:8px;list-style:none;cursor:pointer;padding:11px 13px;background:var(--dbr-raised);border-left:4px solid var(--dbr-accent);font-size:12.5px;font-weight:700;color:var(--dbr-text)}",
        ".dbr-help>summary::-webkit-details-marker{display:none}",
        ".dbr-help>summary:before{content:'?';display:inline-flex;align-items:center;justify-content:center;width:18px;height:18px;flex:0 0 auto;border-radius:50%;background:var(--dbr-accent);color:var(--dbr-accent-ink);font-size:11px;font-weight:700}",
        ".dbr-help[open]>summary{border-bottom:1px solid var(--dbr-border)}",
        ".dbr-help-body{padding:10px 14px 13px;color:var(--dbr-muted);font-size:12px;line-height:1.65}",
        ".dbr-help-body h4{margin:11px 0 3px;color:var(--dbr-text);font-size:12px;font-weight:700}.dbr-help-body h4:first-child{margin-top:0}",
        ".dbr-help-body p{margin:3px 0}.dbr-help-body ol,.dbr-help-body ul{margin:4px 0;padding-left:19px}.dbr-help-body li{margin:2px 0}",
        ".dbr-selectable{cursor:pointer;transition:background .15s ease,border-color .15s ease}.dbr-selectable:hover{background:var(--dbr-hover);border-color:var(--dbr-border-strong)}.dbr-selectable:active{background:var(--dbr-raised)}.dbr-selectable:focus-visible{outline:2px solid var(--dbr-accent);outline-offset:2px}.dbr-selectable[aria-disabled='true']{cursor:not-allowed;opacity:.6}",
        ".dbk-job{margin-top:8px;padding:10px 11px;border:1px solid var(--dbr-border);border-radius:10px;background:var(--dbr-bg)}",
        ".dbk-job-title{display:flex;align-items:center;justify-content:space-between;gap:8px;font-size:12px;font-weight:650}.dbk-job-phase{color:var(--dbr-muted);font-size:11px;font-weight:500;white-space:nowrap}",
        ".dbk-bar{height:7px;margin-top:8px;overflow:hidden;border-radius:999px;background:var(--dbr-border)}",
        ".dbk-bar-inner{height:100%;width:0;border-radius:inherit;background:var(--dbr-accent);transition:width .2s ease}",
        ".dbk-bar.dbk-indeterminate .dbk-bar-inner{width:35%!important;animation:dbk-indeterminate 1.15s ease-in-out infinite}",
        ".dbk-job-message{margin-top:7px;color:var(--dbr-muted);font-size:11.5px;line-height:1.5;word-break:break-word}.dbk-job-result{margin-top:7px;padding-top:7px;border-top:1px solid var(--dbr-border);color:var(--dbr-text);font-size:11.5px;line-height:1.55;word-break:break-word}",
        ".dbk-job-meta{margin-top:6px;color:var(--dbr-muted);font-size:11px;line-height:1.5;font-weight:400;white-space:normal;word-break:break-word;overflow-wrap:anywhere;-webkit-text-size-adjust:100%;text-size-adjust:100%}",
        ".dshm-plugin-risk-banner{margin:10px 0;padding:12px 13px;border:2px solid #a31212;border-left:8px solid #a31212;border-radius:10px;background:#fff1f1;color:#5c0d0d;box-shadow:0 0 0 1px rgba(163,18,18,.12);overflow-wrap:anywhere;word-break:break-word;-webkit-text-size-adjust:100%;text-size-adjust:100%}",
        ".dshm-plugin-risk-title{font-size:14px;font-weight:800;line-height:1.4;color:#8a0b0b}",
        ".dshm-plugin-risk-sub{margin-top:5px;font-size:11.5px;line-height:1.55;color:#6b1414;font-weight:600}",
        ".dshm-plugin-risk-item{margin-top:9px;padding:9px 10px;border:1px solid #d77a7a;border-radius:8px;background:#fff;color:#3d0b0b}",
        ".dshm-plugin-risk-name{font-size:12px;font-weight:700;line-height:1.45;overflow-wrap:anywhere;word-break:break-word}",
        ".dshm-plugin-risk-line{margin-top:4px;font-size:11px;line-height:1.55;color:#4a1111;overflow-wrap:anywhere;word-break:break-word}",
        ".dshm-plugin-risk-ack{display:flex;align-items:flex-start;gap:7px;margin-top:10px;padding:8px 9px;border-radius:8px;background:#ffe0e0;color:#5c0d0d;font-size:11.5px;line-height:1.5;font-weight:700}",
        ".dshm-plugin-risk-ack input{margin-top:2px;flex:0 0 auto}",
        ".dshm-plugin-risk-safe{margin:8px 0;padding:9px 11px;border:1px solid #b8d7c0;border-radius:9px;background:#f1f9f3;color:#1f4d2e;font-size:11.5px;line-height:1.55;overflow-wrap:anywhere;word-break:break-word}",
        ".dshm-plugin-legacy-notice{margin-top:7px;padding:8px 9px;border:1px dashed #b7791f;border-radius:8px;background:#fff8e6;color:#6b4500;font-size:11px;line-height:1.55;overflow-wrap:anywhere;word-break:break-word}",
        ".dbk-job-error{color:var(--dbr-danger)}",
        "@keyframes dbk-indeterminate{0%{transform:translateX(-110%)}50%{transform:translateX(140%)}100%{transform:translateX(-110%)}}",
        "@media(prefers-reduced-motion:reduce){.dbk-bar.dbk-indeterminate .dbk-bar-inner{animation:none;width:100%!important;opacity:.55}}"
      ].join("");
      document.head.appendChild(style);
    } catch (error) {
      // 样式失败不影响功能：面板仍可操作，只是无样式。
    }
  }

  // ── 8. 同源 API ───────────────────────────────────────────────────────────
  function api(url, options) {
    try {
      var init = { credentials: "same-origin" };
      if (options) {
        if (options.method) init.method = options.method;
        if (options.headers) init.headers = options.headers;
        if (options.body !== undefined) init.body = options.body;
      }
      return fetch(url, init).then(function (response) {
        return response.json().catch(function () { return {}; }).then(function (body) {
          if (!response.ok || (body && body.ok === false)) {
            var failure = new Error((body && body.error) || ("HTTP " + response.status));
            failure.code = (body && body.code) || "";
            failure.status = response.status;
            failure.payload = body || null;
            failure.job = body && body.job ? body.job : null;
            throw failure;
          }
          return body || {};
        });
      });
    } catch (error) {
      return Promise.reject(error);
    }
  }

  function postJSON(url, payload) {
    return api(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(payload || {}) });
  }

  // 合并轻量状态（?jobOnly=1 / ?view=rescue）到已有完整 backup 状态，保留 backups/settings 等字段。
  function mergePlainObject(base, patch) {
    var out = {};
    var key;
    if (base && typeof base === "object") {
      for (key in base) if (Object.prototype.hasOwnProperty.call(base, key)) out[key] = base[key];
    }
    if (patch && typeof patch === "object") {
      for (key in patch) if (Object.prototype.hasOwnProperty.call(patch, key)) out[key] = patch[key];
    }
    return out;
  }

  function mergeBackupState(base, payload) {
    if (!payload || typeof payload !== "object") return base || null;
    var next = mergePlainObject(base || {}, payload);
    if (payload.settings && typeof payload.settings === "object") {
      next.settings = mergePlainObject(base && base.settings, payload.settings);
    }
    if (payload.diagnostics && typeof payload.diagnostics === "object" && base && base.diagnostics && typeof base.diagnostics === "object") {
      next.diagnostics = mergePlainObject(base.diagnostics, payload.diagnostics);
    }
    return next;
  }

  // ── 8b. 备份任务卡片 / 失败页紧急备份 ─────────────────────────────────────
  function realPercent(job) {
    try {
      if (!job || typeof job.percent !== "number" || !isFinite(job.percent)) return null;
      return Math.max(0, Math.min(100, Math.round(job.percent)));
    } catch (error) {
      return null;
    }
  }

  function formatBytes(value) {
    try {
      var n = Number(value);
      if (!isFinite(n) || n < 0) return "";
      if (n < 1024) return n + " B";
      if (n < 1024 * 1024) return (n / 1024).toFixed(1) + " KiB";
      return (n / (1024 * 1024)).toFixed(1) + " MiB";
    } catch (error) {
      return "";
    }
  }

  function jobStageLabel(phase) {
    var value = typeof phase === "string" ? phase : "";
    if (value === "queued") return "排队";
    if (value === "finalizing") return "收尾中";
    if (value === "scanning") return "扫描会话/目录";
    if (value === "staging") return "暂存与校验";
    if (value === "packing") return "打包 ZIP";
    if (value === "verifying" || value === "verify") return "写后校验";
    if (value === "applying") return "应用/复验";
    if (value === "deleting") return "删除备份文件";
    if (value === "done" || value === "completed") return "已完成";
    if (value === "failed" || value === "error") return "失败";
    return "";
  }

  function taskPhaseLabel(task) {
    if (!task) return "";
    if (task.state === "submitting") return "正在提交";
    if (task.state === "done") return "已完成";
    if (task.state === "failed") {
      var failedStage = jobStageLabel(task.failedPhase);
      return failedStage ? "失败于" + failedStage : "失败";
    }
    if (task.state === "timeout") return "已停止自动刷新";
    if (task.finalizing === true || task.phase === "finalizing") return "收尾中";
    if (task.phase === "queued" && (!task.jobId || task.message === "等待任务开始")) return "等待任务开始";
    var stage = jobStageLabel(task.phase);
    return stage || "阶段未知";
  }

  function taskResultText(task) {
    if (!task) return "";
    if (task.state === "failed") {
      var details = [];
      if (task.verify && Array.isArray(task.verify.errors) && task.verify.errors.length > 0) {
        details.push(task.verify.errors.slice(0, 5).join("；"));
      }
      if (task.error && task.error.reportText) details.push(String(task.error.reportText));
      return details.join("\n");
    }
    // timeout 主提示由 message 渲染一次；有 message 时 result 不再重复。
    // 保留失败页无 message 时的既有 fallback 文案（兼容旧行为）。
    if (task.state === "timeout") return task.message ? "" : "进度更新超时，请刷新状态，勿重复提交。";
    if (task.state !== "done") return "";
    var result = task.result || {};
    if (task.kind === "restore") {
      return "恢复已完成。恢复完成后必须冷重启；冷重启前不要新建会话、工作区或修改工作区文件。";
    }
    if (task.kind === "emergency" || task.kind === "manual" || task.kind === "baseline" || task.kind === "pre-restore") {
      var name = String(result.name || result.file || "").split("/").pop();
      var parts = [];
      if (name) parts.push("文件：" + name);
      if (result.size) parts.push("大小：" + formatBytes(result.size));
      if (result.sha256) parts.push("SHA-256：" + String(result.sha256).slice(0, 16) + "…");
      return "备份已完成" + (parts.length ? "（" + parts.join(" · ") + "）" : "") +
        (result.workspaceScope === "excluded" ? "。不含工作区文件；恢复不会还原或修改工作区文件" : "。包含工作区文件") +
        "。请妥善保管，不要上传公开仓库或对话。";
    }
    return task.message || "已完成。";
  }

  function renderTaskCard(task) {
    if (!task) return "";
    var pct = typeof task.percent === "number" ? task.percent : null;
    var hasPct = pct !== null && isFinite(pct);
    var terminal = task.state === "failed" || task.state === "timeout";
    var bar = hasPct || terminal
      ? '<div class="dbk-bar" role="progressbar" aria-label="任务进度" aria-valuemin="0" aria-valuemax="100" aria-valuenow="' + (hasPct ? pct : 0) + '"><div class="dbk-bar-inner" style="width:' + (hasPct ? pct : 0) + '%"></div></div>'
      : '<div class="dbk-bar dbk-indeterminate" role="progressbar" aria-label="任务处理中"><div class="dbk-bar-inner"></div></div>';
    var percentLine = hasPct ? " · " + pct + "%" : "";
    var message = task.message || "";
    if (task.state === "failed" && !message) message = "任务失败，请查看错误详情。";
    if (task.state === "timeout" && !message) message = "已停止自动刷新；Host 任务可能仍在处理，请手动刷新状态。";
    var result = task.state === "done" || task.state === "failed" || task.state === "timeout" ? taskResultText(task) : "";
    var tone = task.state === "failed" || task.state === "timeout" ? " dbk-job-error" : "";
    return '<div class="dbk-job' + tone + '" data-role="job-card">' +
      '<div class="dbk-job-title"><span>' + esc(task.label || "任务") + '</span><span class="dbk-job-phase">' + esc(taskPhaseLabel(task)) + percentLine + '</span></div>' +
      bar +
      (message ? '<div class="dbk-job-message">' + esc(message) + '</div>' : "") +
      (result ? '<div class="dbk-job-result">' + esc(result) + '</div>' : "") +
      '</div>';
  }

  function emergencyState() {
    if (!model.stateLoaded) return { ok: false, reason: "正在连接救援服务…" };
    var backup = model.backup;
    var coexist = model.coexistence || (backup && backup.coexistence) || null;
    if (!backup || backup.unavailable === true) {
      return { ok: false, reason: (backup && backup.error) || "备份服务不可用" };
    }
    if (!coexist) return { ok: false, reason: "共存状态未知，备份写入关闭" };
    var coexistState = typeof coexist.state === "string" ? coexist.state : "";
    if (coexistState !== "absent") {
      var knownStates = ["enabled", "disabled", "registered-unmounted"];
      return { ok: false, reason: knownStates.indexOf(coexistState) !== -1 ? (coexist.reason || "旧备份插件共存，备份写入关闭") : "旧备份插件状态未知，备份写入关闭" };
    }
    if (coexist.writeAllowed !== true) {
      return { ok: false, reason: coexist.reason || "旧备份插件共存，备份写入关闭" };
    }
    if (backup.writeAllowed !== true) {
      return { ok: false, reason: backup.writeBlockedReason || "备份服务当前不允许写入" };
    }
    if (backup.job && backup.job.running === true) {
      return { ok: false, reason: "已有备份/恢复任务运行中" };
    }
    return { ok: true, reason: "" };
  }

  function setEmergencyTask(task) {
    model.task = task || null;
    renderEmergencyCard();
  }

  function emergencyJobLabel(kind) {
    if (kind === "emergency") return "紧急备份";
    if (kind === "baseline") return "基线备份";
    if (kind === "pre-restore") return "恢复前安全快照";
    if (kind === "restore") return "恢复";
    if (kind === "verify") return "校验备份";
    if (kind === "inspect") return "检查/预览";
    return "手动备份";
  }

  function adoptEmergencyJob(job) {
    if (!job || typeof job !== "object") return;
    model.staleBoundJobCount = 0;
    var stillRunning = job.running === true || job.finalizing === true || job.phase === "finalizing";
    model.task = {
      label: emergencyJobLabel(job.kind),
      kind: job.kind || "emergency",
      state: stillRunning ? "running" : (job.phase === "done" || job.phase === "completed" ? "done" : "failed"),
      jobId: job.id || null,
      phase: job.phase || "",
      percent: realPercent(job),
      message: job.message ? String(job.message) : "",
      result: job.result || null
    };
    updateTaskFromJob(job);
  }

  function updateTaskFromJob(job) {
    var task = model.task;
    if (!task || !job) return;
    // 失败页紧急备份也做 jobId 绑定：旧 Host job 不能覆盖新提交/其他任务。
    if (!task.jobId || task.jobId !== job.id) return;
    task.label = emergencyJobLabel(job.kind);
    task.kind = job.kind || task.kind || "emergency";
    task.phase = job && job.phase ? String(job.phase) : "";
    task.failedPhase = job && job.failedPhase ? String(job.failedPhase) : "";
    task.percent = realPercent(job);
    task.message = job && job.message ? String(job.message) : "等待 Host 任务状态…";
    task.result = job && job.result ? job.result : null;
    var stillRunning = !!(job && (job.running === true || job.finalizing === true || job.phase === "finalizing"));
    if (stillRunning) {
      task.state = "running";
      if (job.finalizing === true || job.phase === "finalizing") {
        task.message = job.message && /收尾|finaliz/i.test(String(job.message))
          ? String(job.message)
          : "收尾中：释放任务锁、保存状态并释放写入门禁…";
      }
    } else if (job && (job.phase === "done" || job.phase === "completed")) task.state = "done";
    else if (job && (job.phase === "failed" || job.phase === "error" || job.error)) task.state = "failed";
    else task.state = "running";
    model.task = task;
  }

  function stopEmergencyPolling() {
    model.jobGeneration += 1;
    model.jobRequestInFlight = false;
    if (model.jobTimer) {
      window.clearTimeout(model.jobTimer);
      model.jobTimer = null;
    }
  }

  function startEmergencyPolling() {
    stopEmergencyPolling();
    model.jobAttempts = 0;
    model.jobFailures = 0;
    model.staleBoundJobCount = 0;
    if (!model.task && model.backup && model.backup.job && model.backup.job.running === true) {
      model.task = { label: "紧急备份", kind: "emergency", state: "running", jobId: model.backup.job.id };
      updateTaskFromJob(model.backup.job);
    }
    scheduleEmergencyPoll();
  }

  function scheduleEmergencyPoll() {
    if (!INSERTED || !model.task || model.task.state !== "running") return;
    if (model.jobAttempts >= EMERGENCY_POLL_MAX) {
      model.task.state = "timeout";
      model.task.message = "已停止自动刷新；Host 任务可能仍在处理，请手动刷新状态。";
      renderEmergencyCard();
      stopEmergencyPolling();
      refreshEmergencyState();
      return;
    }
    if (model.jobTimer || model.jobRequestInFlight) return;
    var generation = model.jobGeneration;
    model.jobTimer = window.setTimeout(function () {
      model.jobTimer = null;
      if (generation !== model.jobGeneration || model.jobRequestInFlight) return;
      model.jobRequestInFlight = true;
      model.jobAttempts += 1;
      api(API_BACKUP_STATE_JOB).then(function (payload) {
        if (generation !== model.jobGeneration) return;
        if (!payload || typeof payload !== "object") {
          model.jobRequestInFlight = false;
          model.jobFailures += 1;
          if (model.task) {
            model.task.message = "进度更新暂时失败，正在重试";
            renderEmergencyCard();
          }
          if (model.jobAttempts >= EMERGENCY_POLL_MAX) {
            if (model.task) {
              model.task.state = "timeout";
              model.task.message = "已停止自动刷新；Host 任务可能仍在处理，请手动刷新状态。";
              renderEmergencyCard();
            }
            stopEmergencyPolling();
            refreshEmergencyState();
          } else {
            scheduleEmergencyPoll();
          }
          return;
        }
        // 轻量 job 状态合并进已有 backup，保留备份列表/设置等完整字段。
        model.backup = mergeBackupState(model.backup, payload);
        if (payload.coexistence) model.coexistence = payload.coexistence;
        var job = payload.job;
        var wasRunning = model.task && model.task.state === "running";
        if (model.task && model.task.jobId && model.task.state === "running" && (!job || job.id !== model.task.jobId)) {
          // 刚提交后 Host 可能还短暂返回旧 job/空 job：连续失配达到阈值后才释放或收养，
          // 避免把正常任务误判为已结束（同时最终释放前端残留占用）。
          model.staleBoundJobCount = (model.staleBoundJobCount || 0) + 1;
          if (model.staleBoundJobCount >= 5) {
            if (job && job.running === true) {
              // Host 正在运行另一个真实任务：显示真实任务信息并跟随它。
              adoptEmergencyJob(job);
            } else {
              // Host 已无该任务：释放前端残留占用，避免永久提示“有任务正在进行”。
              model.task.state = "failed";
              model.task.percent = null;
              model.task.message = job
                ? "原任务已不在 Host 运行记录中（当前记录：" + String(job.kind || "任务") + " " + String(job.phase || "") + "）；已释放占用，请刷新状态后重试。"
                : "Host 中已无该任务记录（可能已结束或 Host 已重启）；已释放占用，请刷新状态后重试。";
            }
          }
        } else if (job) {
          model.staleBoundJobCount = 0;
          updateTaskFromJob(job);
        } else {
          model.staleBoundJobCount = 0;
        }
        renderPanel();
        model.jobRequestInFlight = false;
        if (model.task && model.task.state === "running") {
          scheduleEmergencyPoll();
          return;
        }
        if (wasRunning) {
          // 任务已到终态（完成/失败/释放）：停止轮询并拉取权威快速状态，保持当前选择与过滤。
          var terminalJob = job && job.running !== true ? job : model.backup && model.backup.job && model.backup.job.running !== true ? model.backup.job : null;
          stopEmergencyPolling();
          refreshEmergencyState({ terminalJob: terminalJob });
        }
      }, function () {
        if (generation !== model.jobGeneration) return;
        model.jobRequestInFlight = false;
        model.jobFailures += 1;
        if (!model.task) return;
        model.task.state = "running";
        model.task.message = "进度更新暂时失败，正在重试";
        renderEmergencyCard();
        if (model.jobAttempts >= EMERGENCY_POLL_MAX) {
          model.task.state = "timeout";
          model.task.message = "已停止自动刷新；Host 任务可能仍在处理，请手动刷新状态。";
          renderEmergencyCard();
          stopEmergencyPolling();
          refreshEmergencyState();
          return;
        }
        scheduleEmergencyPoll();
      });
    }, EMERGENCY_POLL_MS);
  }

  function renderEmergencyCard() {
    if (!panel) return;
    var scrollSnapshot = captureRescueScroll();
    try {
      var info = emergencyState();
      var note = panel.querySelector('[data-role="emergency-note"]');
      if (!info.ok) model.emergencyArmed = false;
      var active = model.task && (model.task.state === "submitting" || model.task.state === "running");
      if (active) model.emergencyArmed = false;
      if (note) note.textContent = !model.stateLoaded ? "正在连接救援服务…" : (!info.ok ? "当前不可用：" + info.reason : (model.emergencyArmed ? "紧急备份强制包含工作区文件，也含明文聊天，不会标记为健康基线。再次点击确认后提交。" : "建议先备份，再执行救援。紧急备份强制包含工作区文件，不会标记为健康基线。"));
      var button = panel.querySelector('[data-act="emergency"]');
      if (button) {
        button.disabled = !info.ok || model.busy || !!active || isPreview;
        button.textContent = model.task && model.task.state === "running" ? "紧急备份中…" : (active ? "正在提交…" : (model.emergencyArmed ? "再次点击确认紧急备份" : "紧急备份"));
        button.title = info.ok ? "创建一次紧急备份；不会标记为健康基线" : info.reason;
      }
      var taskNode = panel.querySelector('[data-role="emergency-task"]');
      if (taskNode) taskNode.innerHTML = renderTaskCard(model.task);
    } catch (error) {
      // 单个卡片失败不影响救援列表
    } finally {
      restoreRescueScroll(scrollSnapshot);
    }
  }

  function submitEmergency() {
    var info = emergencyState();
    if (!info.ok) {
      setEmergencyTask({ label: "紧急备份", kind: "emergency", state: "failed", message: "紧急备份不可用：" + info.reason, percent: null });
      return;
    }
    if (model.task && (model.task.state === "submitting" || model.task.state === "running")) {
      if (model.task.state === "submitting") {
        setStatus("正在提交紧急备份，请稍候…", "warn");
        return;
      }
      // 以 Host 真实任务状态恢复：仍在运行则显示真实任务信息；已无该任务则释放残留占用。
      api(API_BACKUP_STATE_JOB).then(function (payload) {
        if (payload && typeof payload === "object") {
          model.backup = mergeBackupState(model.backup, payload);
          if (payload.coexistence) model.coexistence = payload.coexistence;
          var job = payload.job;
          if (job && job.running === true) {
            adoptEmergencyJob(job);
            renderEmergencyCard();
            startEmergencyPolling();
            setStatus("当前有任务运行中：" + emergencyJobLabel(job.kind) + "（" + String(job.phase || "") + (Number.isFinite(job.percent) ? " " + job.percent + "%" : "") + "）；任务结束后再操作。", "warn");
          } else if (job && model.task && job.id === model.task.jobId) {
            // Host 任务已到终态：按真实终态收尾并刷新权威状态，释放占用。
            updateTaskFromJob(job);
            stopEmergencyPolling();
            renderPanel();
            refreshEmergencyState({ terminalJob: job });
            setStatus("当前任务已结束：" + emergencyJobLabel(job.kind) + "（" + String(job.phase || "done") + "）；已释放占用。", "warn");
          } else {
            model.task.state = "failed";
            model.task.percent = null;
            model.task.message = "Host 中已无该任务记录（可能已结束或 Host 已重启）；已释放占用，请重试。";
            stopEmergencyPolling();
            renderPanel();
            refreshEmergencyState();
            setStatus("已释放残留任务占用，请重新点击紧急备份。", "warn");
          }
        }
      }).catch(function () {
        setStatus("已有任务进行中（暂时无法读取 Host 真实任务状态），请稍候。", "warn");
      });
      return;
    }
    if (!model.emergencyArmed) {
      model.emergencyArmed = true;
      setEmergencyTask(null);
      renderEmergencyCard();
      return;
    }
    model.emergencyArmed = false;
    setEmergencyTask({ label: "紧急备份", kind: "emergency", state: "submitting", message: "正在提交…", percent: null });
    postJSON(API_BACKUP_EMERGENCY, { origin: "failure-page" }).then(function (payload) {
      if (!payload || payload.started !== true) {
        if (payload && payload.job && payload.job.running === true) {
          adoptEmergencyJob(payload.job);
          renderEmergencyCard();
          startEmergencyPolling();
          return;
        }
        setEmergencyTask({ label: "紧急备份", kind: "emergency", state: "failed", message: String(payload && payload.reason ? payload.reason : "Host 未开始紧急备份"), percent: null });
        return;
      }
      setEmergencyTask({ label: "紧急备份", kind: "emergency", state: "running", message: "任务已提交，等待 Host 任务状态…", percent: null, jobId: payload.jobId });
      startEmergencyPolling();
    }).catch(function (error) {
      setEmergencyTask({ label: "紧急备份", kind: "emergency", state: "failed", message: errorMessage(error), percent: null });
    });
  }

  function taskBusy() {
    try {
      if (model.busy) return true;
      // 只认提交中或 Host 当前仍在运行的 job；已终止的旧任务不得永久占用按钮。
      if (model.task && model.task.state === "submitting") return true;
      if (model.backup && model.backup.job && model.backup.job.running === true) return true;
      return false;
    } catch (error) {
      return true;
    }
  }

  /** 手动“同步任务状态”：只读 Host 权威状态，不清锁、不强行放行仍运行的任务。 */
  function syncRescueTaskState() {
    setStatus("正在读取 Host 权威任务状态…", "");
    return api(API_BACKUP_STATE_JOB).then(function (payload) {
      if (!payload || typeof payload !== "object") throw new Error("Host 未返回任务状态");
      model.backup = mergeBackupState(model.backup, payload);
      if (payload.coexistence) model.coexistence = payload.coexistence;
      var job = payload.job;
      if (job && job.running === true) {
        adoptEmergencyJob(job);
        renderPanel();
        startEmergencyPolling();
        setStatus("Host 任务仍在运行：" + emergencyJobLabel(job.kind) + "（" + String(job.phase || "") + "）；暂不放行停用。", "warn");
      } else if (job && model.task && model.task.jobId && job.id === model.task.jobId) {
        updateTaskFromJob(job);
        stopEmergencyPolling();
        renderPanel();
        refreshEmergencyState({ terminalJob: job });
        setStatus("已同步：任务已结束（" + emergencyJobLabel(job.kind) + "，" + String(job.phase || "done") + "），占用已释放。", "ok");
      } else if (model.task && model.task.state === "running") {
        model.task.state = "failed";
        model.task.percent = null;
        model.task.message = "Host 中已无该任务记录；已释放前端占用（未清 Host 锁）。";
        stopEmergencyPolling();
        renderPanel();
        refreshEmergencyState();
        setStatus("已同步：Host 无该运行任务，前端占用已释放。", "warn");
      } else {
        model.task = null;
        renderPanel();
        refreshEmergencyState();
        setStatus("任务状态已同步（Host 当前无运行任务）。", "ok");
      }
      return payload;
    }).catch(function (error) {
      setStatus("同步任务状态失败：" + errorMessage(error) + "；不影响 Host 真实任务，请稍后重试。", "error");
    });
  }

  // ── 9. 数据视图 ───────────────────────────────────────────────────────────
  function countSelected() {
    try { return Object.keys(model.selected).length; } catch (error) { return 0; }
  }

  function countRescueRows() {
    try { return Object.keys(model.rescueRows).length; } catch (error) { return 0; }
  }

  function countLegacyRescueRows() {
    try { return Object.keys(model.rescueLegacyRows).length; } catch (error) { return 0; }
  }

  function countRescueAnomalies() {
    try { return Array.isArray(model.rescueAnomalies) ? model.rescueAnomalies.length : 0; } catch (error) { return 0; }
  }

  function rescueActionLabel(confirming, active, legacy) {
    if (confirming) return "再次点击确认恢复/清理（5秒内）";
    if (active && legacy) return "恢复救援停用项（" + active + "）·清理遗留救援标记（" + legacy + "）";
    if (active) return "恢复救援停用项（" + active + "）";
    if (legacy) return "清理遗留救援标记（" + legacy + "）";
    return "恢复救援停用项";
  }

  function selectedActionableIds() {
    var ids = [];
    try {
      for (var index = 0; index < model.entries.length; index++) {
        var entry = model.entries[index];
        if (model.selected[entry.id] && isActionable(entry)) ids.push(entry.id);
      }
    } catch (error) {
      return ids;
    }
    return ids;
  }

  function suspectEntries() {
    var output = [];
    try {
      for (var index = 0; index < model.entries.length; index++) {
        var entry = model.entries[index];
        if (!model.suspects[entry.id]) continue;
        // 仅命中 affected/caution 的条目不进入“直接肇事对象”摘要；即使失败页文本也提到它。
        var hasCulprit = false;
        var hasOther = false;
        for (var riskIndex = 0; riskIndex < model.riskEvidence.length; riskIndex++) {
          var group = model.riskEvidence[riskIndex];
          if (!group || !entryMatchesRisk(entry, group)) continue;
          if (riskRoleOf(group) === "culprit") hasCulprit = true;
          else hasOther = true;
        }
        if (hasOther && !hasCulprit) continue;
        output.push(entry);
      }
    } catch (error) {
      return output;
    }
    return output;
  }

  function suspectText() {
    var names = [];
    var seen = {};
    var suspects = suspectEntries();
    for (var index = 0; index < suspects.length; index++) {
      names.push((suspects[index].name || suspects[index].id) + " [" + suspects[index].id + "]");
      seen[suspects[index].id] = true;
    }
    var culprits = culpritRiskGroups();
    for (var riskIndex = 0; riskIndex < culprits.length; riskIndex++) {
      var risk = culprits[riskIndex];
      var riskKey = risksKey(risk.id || risk.packageName);
      if (seen[riskKey]) continue;
      seen[riskKey] = true;
      names.push((risk.name || risk.id) + " [" + risk.id + "]");
    }
    return names.join(", ");
  }

  function risksKey(value) {
    return String(value === undefined || value === null ? "" : value);
  }

  function riskRoleOf(group) {
    var role = group && group.role !== undefined && group.role !== null ? String(group.role) : "culprit";
    return role === "affected" || role === "caution" ? role : "culprit";
  }

  // r19.21：直接肇事（culprit）与受影响（affected）严格分开；受影响/既有异常提示不得进入肇事摘要。
  function culpritRiskGroups() {
    var output = [];
    try {
      for (var index = 0; index < model.riskEvidence.length; index++) {
        var group = model.riskEvidence[index];
        if (group && riskRoleOf(group) === "culprit") output.push(group);
      }
    } catch (error) {
      clientDiagnosticLog("culprit-risk-groups", error);
    }
    return output;
  }

  function affectedRiskGroups() {
    var output = [];
    try {
      for (var index = 0; index < model.riskEvidence.length; index++) {
        var group = model.riskEvidence[index];
        if (group && riskRoleOf(group) === "affected") output.push(group);
      }
    } catch (error) {
      clientDiagnosticLog("affected-risk-groups", error);
    }
    return output;
  }

  function affectedText() {
    var names = [];
    var seen = {};
    var groups = affectedRiskGroups();
    for (var index = 0; index < groups.length; index++) {
      var group = groups[index];
      var key = risksKey(group.id || group.packageName);
      if (seen[key]) continue;
      seen[key] = true;
      names.push((group.name || group.id) + " [" + group.id + "]");
    }
    // 兜底：启动图 affectedEntries 即使没有进入 riskEvidence，也要在受影响摘要中列出（不进入肇事摘要）。
    var boot = model.bootDiagnosis;
    if (boot && Array.isArray(boot.affectedEntries)) {
      for (var bootIndex = 0; bootIndex < boot.affectedEntries.length; bootIndex++) {
        var affected = boot.affectedEntries[bootIndex] || {};
        var affectedId = risksKey(affected.pluginId || affected.id);
        if (!affectedId || seen[affectedId]) continue;
        seen[affectedId] = true;
        names.push((affected.pluginName || affected.name || affectedId) + " [" + affectedId + "]");
      }
    }
    return names.join(", ");
  }

  function autoSelectedCulpritIds() {
    var ids = [];
    try {
      for (var index = 0; index < model.entries.length; index++) {
        var entry = model.entries[index];
        if (model.selected[entry.id] && model.autoSelected && model.autoSelected[entry.id] && isActionable(entry)) ids.push(entry.id);
      }
    } catch (error) {
      clientDiagnosticLog("auto-selected-ids", error);
    }
    return ids;
  }

  // 自动勾选提示只能来自真实复选框选择，且用户手动改选后不得继续显示过期的“已自动勾选 N”。
  function autoSelectSummaryText() {
    var autoIds = autoSelectedCulpritIds();
    var selectedIds = selectedActionableIds();
    var parts = [];
    if (model.selectionTouched === true) {
      parts.push(selectedIds.length ? "已手动调整选择（当前勾选 " + selectedIds.length + " 个）" : "已手动调整选择（当前未勾选）");
    } else if (autoIds.length > 0) {
      parts.push("已自动勾选 " + autoIds.length + " 个直接肇事对象");
    }
    if (affectedText()) parts.push("受影响条目未自动勾选");
    return parts.join("；");
  }

  function selectionSummaryText() {
    var autoIds = autoSelectedCulpritIds();
    var selectedIds = selectedActionableIds();
    var parts = [];
    if (model.selectionTouched === true) parts.push("用户已手动调整选择");
    else if (autoIds.length > 0) parts.push("已自动勾选 " + autoIds.length + " 个直接肇事对象");
    else parts.push("未自动勾选任何对象");
    if (affectedText()) parts.push("受影响条目未自动勾选");
    parts.push("当前已勾选 " + selectedIds.length + " 个" + (selectedIds.length ? "：" + selectedIds.join(",") : ""));
    return parts.join("；");
  }

  function riskEvidenceForEntry(entry) {
    try {
      for (var index = 0; index < model.riskEvidence.length; index++) {
        if (entryMatchesRisk(entry, model.riskEvidence[index])) return model.riskEvidence[index];
      }
    } catch (error) {
      return null;
    }
    return null;
  }

  function synthesizedRiskGroups() {
    // r19.19：客户端不再根据 suspect/风险证据自行合成“失败页文本命中”证据。
    // 失败页文本证据只能来自 Host 对真实 token 的校验结果（riskEvidence 的 failure-page-text 项）。
    return [];
  }

  function allRiskGroups() {
    var risks = [];
    try {
      for (var i = 0; i < model.riskEvidence.length; i++) risks.push(model.riskEvidence[i]);
      var extra = synthesizedRiskGroups();
      for (var j = 0; j < extra.length; j++) risks.push(extra[j]);
    } catch (error) {
      clientDiagnosticLog("all-risk-groups", error);
      return risks;
    }
    return risks;
  }

  function renderRiskList() {
    if (!panel) return;
    try {
      var node = panel.querySelector('[data-role="risk-list"]');
      if (!node) {
        clientDiagnosticLog("render-risk-list", new Error("risk-list node not found"));
        return;
      }
      var groups = allRiskGroups();
      if (!groups.length) {
        node.hidden = true;
        node.innerHTML = "";
        model.riskRenderError = "";
        return;
      }
      var html = ['<div class="dbr-risk-title">风险判断与建议（' + groups.length + ' 项）</div>'];
      for (var index = 0; index < groups.length; index++) {
        var group = groups[index] || {};
        var name = group.name || group.id || "未知插件";
        var version = group.version || "unknown";
        var roleText = group.role === "affected"
          ? "受影响条目（非肇事认定）"
          : (group.role === "caution" ? "既有异常/诊断提示（非卸载建议）" : "直接肇事证据");
        html.push('<div class="dbr-risk-item" data-role="risk-item" data-id="' + esc(group.id || "") + '" data-evidence-role="' + esc(group.role || "culprit") + '">');
        html.push('<div class="dbr-risk-role">' + esc(roleText) + '</div>');
        html.push('<div class="dbr-risk-name">' + esc(name) + ' · id ' + esc(group.id || "—") + ' · 版本 ' + esc(version) +
          (group.packageName && group.packageName !== group.id ? ' · 包名 ' + esc(group.packageName) : "") + '</div>');
        var items = Array.isArray(group.items) ? group.items : [];
        for (var itemIndex = 0; itemIndex < items.length; itemIndex++) {
          var risk = items[itemIndex] || {};
          html.push('<div class="dbr-risk-line" data-role="risk-line">【' + esc(risk.label || risk.category || "风险证据") +
            '】证据来源：' + esc(risk.source || "—") + '；' + esc(risk.evidence || "") +
            '；建议：' + esc(risk.action || group.action || "保持停用并建议卸载该插件；冷重启后确认。") + '</div>');
        }
        html.push('</div>');
      }
      node.innerHTML = html.join("");
      node.hidden = false;
      model.riskRenderError = "";
    } catch (error) {
      // r19.20：风险列表渲染失败必须留痕，不能静默吞掉；救援操作仍继续可用。
      model.riskRenderError = clientDiagnosticLog("render-risk-list", error);
    }
  }

  function filteredEntries() {
    var output = [];
    try {
      var query = model.query.trim().toLowerCase();
      for (var index = 0; index < model.entries.length; index++) {
        var entry = model.entries[index];
        if (query) {
          var haystack = [entry.name, entry.id, entry.packageName].concat(entry.aliases || []).join(" ").toLowerCase();
          if (haystack.indexOf(query) !== -1) output.push(entry);
          continue;
        }
        if (model.filter === "suspect" && !model.suspects[entry.id]) continue;
        if (model.filter === "user" && !isUserEntry(entry)) continue;
        if (model.filter === "rescue" && !isRescueDisabled(entry) && !isRescueLegacy(entry) && !entry.disabled) continue;
        output.push(entry);
      }
      output.sort(function (left, right) {
        var suspectDelta = (model.suspects[right.id] ? 1 : 0) - (model.suspects[left.id] ? 1 : 0);
        if (suspectDelta) return suspectDelta;
        var actionableDelta = (isActionable(right) ? 1 : 0) - (isActionable(left) ? 1 : 0);
        if (actionableDelta) return actionableDelta;
        var leftName = String(left.name || left.id).toLowerCase();
        var rightName = String(right.name || right.id).toLowerCase();
        return leftName < rightName ? -1 : leftName > rightName ? 1 : 0;
      });
    } catch (error) {
      return output;
    }
    return output;
  }

  // ── 10. 面板渲染 ──────────────────────────────────────────────────────────
  var ICONS = {
    rescue: '<svg class="dbr-svg" viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="9"/><circle cx="12" cy="12" r="3.4"/><path d="M5.7 5.7 9.3 9.3m5.4 5.4 3.6 3.6m0-12.6-3.6 3.6m-5.4 5.4-3.6 3.6"/></svg>',
    warning: '<svg class="dbr-svg" viewBox="0 0 24 24" aria-hidden="true"><path d="M10.3 4.1 2.6 17.5A1.7 1.7 0 0 0 4.1 20h15.8a1.7 1.7 0 0 0 1.5-2.5L13.7 4.1a2 2 0 0 0-3.4 0Z"/><path d="M12 9v4m0 3.4v.01"/></svg>',
    copy: '<svg class="dbr-svg" viewBox="0 0 24 24" aria-hidden="true"><rect x="8" y="8" width="11" height="11" rx="2"/><path d="M16 8V6a2 2 0 0 0-2-2H6a2 2 0 0 0-2 2v8a2 2 0 0 0 2 2h2"/></svg>',
    arrow: '<svg class="dbr-svg" viewBox="0 0 24 24" aria-hidden="true"><path d="M5 12h14m-5-5 5 5-5 5"/></svg>'
  };

  function buildOverlay() {
    injectStyles();
    var overlay = document.createElement("div");
    overlay.className = "dbr-overlay" + (detectDark() ? " dbr-dark" : "");
    overlay.id = "dshm-boot-rescue-overlay";
    overlay.innerHTML = [
      '<section class="dbr-card" role="dialog" aria-labelledby="dbr-title">',
      '<header class="dbr-head">',
      '<div class="dbr-emblem">' + ICONS.rescue + '</div>',
      '<div class="dbr-head-main">',
      '<div class="dbr-kicker">DSHM BOOT RESCUE<span class="dbr-live" data-role="service-state"><span class="dbr-dot"></span><span data-role="service-label">救援服务在线</span></span></div>',
      '<div class="dbr-title" id="dbr-title">启动恢复中心</div>',
      '<div class="dbr-subtitle">插件加载中断。这里可以定位故障插件并临时停用，让 DSHM 恢复启动。</div>',
      '<div class="dbr-version" data-role="version"></div>',
      '</div>',
      '<span class="dbr-preview" data-role="preview-badge" hidden>只读自检</span>',
      '</header>',
      '<div class="dbr-rescue-state" data-role="rescue-state"><strong>紧急救援状态</strong><span>插件加载失败，DSHM 无法正常启动。请先看下面的救援使用说明，再动手处理。</span></div>',
      '<div class="dbr-diagnosis" data-role="diagnosis" hidden>' + ICONS.warning + '<div class="dbr-diagnosis-text"><strong data-role="suspect-title" hidden>疑似故障插件／直接肇事对象</strong><span data-role="suspects" hidden></span><span data-role="affected-summary" hidden></span></div><span class="dbr-diagnosis-note" data-role="auto-select-note" hidden></span></div>',
      '<div class="dbr-diagnosis-status" data-role="diagnosis-status" hidden></div>',
      '<div class="dbr-risk-list" data-role="risk-list" hidden></div>',
      '<div class="dbr-diagnosis-status" data-role="host-loader-history" hidden></div>',
      '<div class="dbr-warning" data-role="warning" hidden>' + ICONS.warning + '<div class="dbr-warning-text"><strong data-role="warning-title">降级模式警示</strong><span data-role="warning-text"></span></div></div>',
      '<div class="dbr-notice"><strong>' + RESTART_GUIDE + '</strong><span>' + RESTART_DETAIL + '</span></div>',
      '<details class="dbr-help" data-role="rescue-help" data-details-key="failure-rescue-help">',
      '<summary class="dbr-help-summary">救援使用说明（先看这里）</summary>',
      '<div class="dbr-help-body">',
      '<h4>1. 现在是什么情况</h4><p>DSHM 启动时没能加载某些插件，所以正常聊天界面起不来。这个页面是救援页，只负责让你先恢复启动，不会自动修复或删除插件。</p>',
      '<h4>2. 怎么做紧急备份</h4><p>点“紧急备份”，第一次只是准备；看清提示后再点一次确认才会开始。等进度走完再继续。紧急备份强制包含工作区文件，也含明文聊天，不会标记为健康基线。</p>',
      '<h4>3. 怎么选择备份并恢复</h4><p>本次救援页只提供“紧急备份”；备份/恢复、预览和跨版本确认需在应用能正常启动后从安全中心进入。恢复只能用于全新的空实例。</p>',
      '<h4>4. 什么时候用“停用”</h4><p>只在确认某个第三方插件导致启动失败时，勾选它并点“停用所选并等待重启”。不要停用 @deepseek-ai/* 内置行、救援插件自身或你不认识的行。</p>',
      '<h4>5. 恢复前要注意什么</h4><p>先备份；确认目标是全新实例；恢复前和恢复过程中不要新建会话、工作区或修改工作区文件；不要在主力实例上试验。</p>',
      '<h4>6. 恢复后检查什么</h4><p>立即划掉后台重新打开应用（冷重启），然后核对会话、工作区、附件和文件是否都在；跨版本恢复还必须人工确认兼容性。应用正常启动后可在安全中心查看最近一次结果。</p>',
      '</div></details>',
      '<section class="dbr-emergency" data-role="emergency">',
      '<div class="dbr-emergency-head"><div class="dbr-emergency-title">建议先备份，再执行救援</div></div>',
      '<div class="dbr-emergency-note" data-role="emergency-note"></div>',
      '<div class="dbr-emergency-actions">',
      '<button class="dbr-btn" data-act="emergency" type="button">紧急备份</button>',
      '<button class="dbr-btn" data-act="sync-task" type="button" data-role="sync-task">同步任务状态</button>',
      '</div>',
      '<div data-role="emergency-task"></div>',
      '</section>',
      '<div class="dbr-controls">',
      '<input class="dbr-search" data-role="search" type="search" autocomplete="off" spellcheck="false" placeholder="搜索插件名称、包名或入口 id" aria-label="搜索插件">',
      '<div class="dbr-tabs" role="tablist" aria-label="插件范围">',
      '<button class="dbr-tab" data-filter="suspect" role="tab" type="button">疑似故障</button>',
      '<button class="dbr-tab" data-filter="user" role="tab" type="button">用户插件</button>',
      '<button class="dbr-tab" data-filter="rescue" role="tab" type="button">已停用</button>',
      '<button class="dbr-tab" data-filter="all" role="tab" type="button">全部</button>',
      '</div>',
      '</div>',
      '<div class="dbr-list-meta"><span data-role="summary"></span><span class="dbr-meta-actions"><button class="dbr-text-btn" data-act="select-visible" type="button">选择当前可用项</button><button class="dbr-text-btn" data-act="clear" type="button">清除选择</button></span></div>',
      '<div class="dbr-list" data-role="list" role="list"></div>',
      '<div class="dbr-readonly" data-role="readonly" hidden></div>',
      '<footer class="dbr-foot">',
      '<div class="dbr-status" data-role="status" role="status" aria-live="polite"></div>',
      '<div class="dbr-actions">',
      '<button class="dbr-btn" data-act="copy" type="button">' + ICONS.copy + '<span>复制诊断</span></button>',
      '<button class="dbr-btn" data-act="restore-all" type="button"><span data-role="restore-label">恢复救援停用项</span></button>',
      '<button class="dbr-btn dbr-primary" data-act="disable" type="button"><span data-role="disable-label">停用所选并等待重启</span>' + ICONS.arrow + '</button>',
      '</div>',
      '</footer>',
      '</section>'
    ].join("");
    // 真实异常（非只读自检）时自动展开详细救援说明；只读自检默认折叠。
    try {
      var help = overlay.querySelector('[data-role="rescue-help"]');
      if (help) {
        var key = help.getAttribute("data-details-key");
        help.open = Object.prototype.hasOwnProperty.call(model.detailsOpen, key) ? model.detailsOpen[key] : !isPreview;
        help.addEventListener("toggle", function () {
          if (panel === overlay) model.detailsOpen[key] = help.open === true;
        });
      }
    } catch (error) {
      // ignore
    }
    return overlay;
  }

  function entryMarkup(entry) {
    var suspect = !!model.suspects[entry.id];
    var riskEvidence = riskEvidenceForEntry(entry);
    var rescueDisabled = isRescueDisabled(entry);
    var rescueLegacy = isRescueLegacy(entry);
    var markerAnomaly = !!entry.rescueMarkerAnomaly;
    var selected = !!model.selected[entry.id];
    var actionable = isActionable(entry);
    var classes = "dbr-item" + (selected ? " dbr-selected" : "") + (suspect ? " dbr-suspect" : "");
    var badges = [];
    if (suspect) badges.push('<span class="dbr-badge dbr-badge-warn">疑似故障</span>');
    if (riskEvidence) {
      var riskRole = riskEvidence.role || "culprit";
      badges.push('<span class="dbr-badge dbr-badge-warn">' + (riskRole === "affected" ? "受影响条目" : (riskRole === "caution" ? "风险提示" : "有故障证据")) + '</span>');
    }
    if (rescueDisabled) badges.push('<span class="dbr-badge dbr-badge-info">已由救援停用</span>');
    else if (rescueLegacy) badges.push('<span class="dbr-badge dbr-badge-info">已重新启用，残留救援标记</span>');
    else if (markerAnomaly) badges.push('<span class="dbr-badge dbr-badge-muted" title="' + esc(entry.rescueMarkerAnomaly) + '">救援标记异常（只读）</span>');
    else if (entry.disabled) badges.push('<span class="dbr-badge">配置已禁用</span>');
    if (entry.builtin) {
      badges.push('<span class="dbr-badge dbr-badge-muted" title="内置受保护条目，救援脚本不会修改">内置受保护</span>');
    } else if (entry.protected) {
      badges.push('<span class="dbr-badge dbr-badge-muted" title="' + esc(entry.protectedReason || "") + '">' + (entry.protectedReason === "self" ? "救援自身" : "受保护") + '</span>');
    } else if (!actionable && !rescueDisabled && !rescueLegacy && !markerAnomaly && entry.reason) {
      badges.push('<span class="dbr-badge dbr-badge-muted" title="' + esc(entry.reason) + '">未映射</span>');
    }
    var meta = [];
    if (entry.packageName && entry.packageName !== entry.id) meta.push("包名 " + entry.packageName);
    if (entry.version) meta.push("版本 " + entry.version);
    meta.push("入口 id: " + entry.id);
    if (entry.hasUserRow) meta.push("已有用户行");
    var checkbox = '<input class="dbr-check" type="checkbox" data-id="' + esc(entry.id) + '"' + (selected ? " checked" : "") + (actionable && !model.busy && !isPreview && model.stateLoaded ? "" : " disabled") + ' aria-label="选择 ' + esc(entry.name || entry.id) + '">';
    return '<div class="' + classes + '" role="listitem" data-id="' + esc(entry.id) + '">' +
      '<label class="dbr-item-main' + (actionable ? "" : " dbr-inert") + '">' + checkbox +
      '<span class="dbr-plugin"><span class="dbr-name" title="' + esc(entry.name || entry.id) + '">' + esc(entry.name || entry.id) + '</span>' +
      '<span class="dbr-meta" title="' + esc(meta.join(" · ")) + '">' + esc(meta.join(" · ")) + '</span></span></label>' +
      '<span class="dbr-badges">' + badges.join("") + '</span></div>';
  }

  function defaultStatus() {
    if (isPreview) return { text: PREVIEW_NOTICE, tone: "preview" };
    if (!model.stateLoaded) return { text: "正在连接救援服务…", tone: "" };
    if (!model.writable) return { text: model.readOnlyReason || "当前无法安全修改配置，已进入只读模式。", tone: "error" };
    var selected = countSelected();
    if (selected) return { text: "已选择 " + selected + " 个插件；只会写入带救援标记的临时停用行。", tone: "" };
    var rescueCount = countRescueRows();
    var legacyCount = countLegacyRescueRows();
    var anomalyCount = countRescueAnomalies();
    if (rescueCount && legacyCount) return { text: "当前有 " + rescueCount + " 个活跃救援停用项，另有 " + legacyCount + " 个已重新启用的遗留救援标记待清理。", tone: "" };
    if (rescueCount) return { text: "当前有 " + rescueCount + " 个插件由救援停用。", tone: "" };
    if (legacyCount) return { text: "当前有 " + legacyCount + " 个已重新启用的遗留救援标记；清理只移除标记，不改变 disabled:false。", tone: "warn" };
    if (anomalyCount) return { text: "检测到 " + anomalyCount + " 个救援标记结构异常，已保持只读，未自动改写。", tone: "warn" };
    return { text: "选择疑似故障插件后执行停用；不会删除插件或用户数据。", tone: "" };
  }

  function paintStatus() {
    if (!panel) return;
    try {
      var element = panel.querySelector('[data-role="status"]');
      if (!element) return;
      var text = model.statusText;
      var tone = model.statusTone;
      if (!text) {
        var preset = defaultStatus();
        text = preset.text;
        tone = preset.tone;
      }
      element.textContent = text;
      element.setAttribute("data-tone", tone || "");
    } catch (error) {
      // 状态渲染失败不抛出
    }
  }

  function setStatus(text, tone) {
    model.statusText = text || "";
    model.statusTone = tone || "";
    paintStatus();
  }

  // 交互重绘只更新局部 DOM：保持覆盖层/列表/宿主页面滚动位置与焦点，避免跳回顶部。
  function readScrollTop(node) {
    try {
      return node && typeof node.scrollTop === "number" && isFinite(node.scrollTop) ? node.scrollTop : null;
    } catch (error) {
      return null;
    }
  }

  function writeScrollTop(node, top) {
    try {
      if (node && typeof top === "number" && isFinite(top) && typeof node.scrollTop === "number") node.scrollTop = top;
    } catch (error) {
      // ignore
    }
  }

  function captureRescueScroll() {
    var snapshot = { overlay: null, list: null, page: [] };
    try {
      if (panel) {
        snapshot.overlay = readScrollTop(panel);
        snapshot.list = readScrollTop(panel.querySelector('[data-role="list"]'));
      }
      var nodes = [];
      if (document.scrollingElement) nodes.push(document.scrollingElement);
      if (document.documentElement) nodes.push(document.documentElement);
      if (document.body) nodes.push(document.body);
      for (var i = 0; i < nodes.length; i += 1) {
        var top = readScrollTop(nodes[i]);
        if (top !== null) snapshot.page.push({ node: nodes[i], top: top });
      }
    } catch (error) {
      // ignore
    }
    return snapshot;
  }

  function restoreRescueScroll(snapshot) {
    if (!snapshot) return;
    try {
      if (panel) {
        writeScrollTop(panel, snapshot.overlay);
        writeScrollTop(panel.querySelector('[data-role="list"]'), snapshot.list);
      }
      for (var i = 0; i < snapshot.page.length; i += 1) writeScrollTop(snapshot.page[i].node, snapshot.page[i].top);
    } catch (error) {
      // ignore
    }
  }

  function focusRescueNode(node) {
    try {
      if (!node || typeof node.focus !== "function") return;
      node.focus({ preventScroll: true });
    } catch (error) {
      try { node.focus(); } catch (innerError) { /* ignore */ }
    }
  }

  function captureRescueFocus() {
    try {
      var active = document.activeElement;
      if (!active || !panel || !panel.contains(active)) return null;
      if (active.getAttribute && active.getAttribute("data-role") === "search") return null;
      var id = active.getAttribute ? active.getAttribute("data-id") : null;
      if (id) return { id: String(id) };
      var act = active.getAttribute ? active.getAttribute("data-act") : null;
      if (act) return { act: String(act) };
    } catch (error) {
      // ignore
    }
    return null;
  }

  function restoreRescueFocus(snapshot) {
    if (!snapshot || !panel) return;
    try {
      var node = null;
      if (snapshot.id) {
        var checks = panel.querySelectorAll(".dbr-check");
        for (var i = 0; i < checks.length; i += 1) {
          if (checks[i].getAttribute("data-id") === snapshot.id) { node = checks[i]; break; }
        }
      } else if (snapshot.act) {
        node = panel.querySelector('[data-act="' + snapshot.act + '"]');
      }
      if (node) focusRescueNode(node);
    } catch (error) {
      // ignore
    }
  }

  function renderPanel() {
    if (!panel) return;
    var scrollSnapshot = captureRescueScroll();
    var focusSnapshot = captureRescueFocus();
    try {
      // 统一复位所有按钮：setBusy(true) 会禁用全部按钮，重渲染若只细化部分按钮，
      // 标签页等按钮会永久保持禁用。先按 busy 复位，再由下面的具体逻辑细化。
      var allButtons = panel.querySelectorAll("button");
      for (var allIndex = 0; allIndex < allButtons.length; allIndex++) allButtons[allIndex].disabled = !!model.busy;
      // 顶部状态 + 版本小字
      var label = "救援服务在线";
      var stateClass = "dbr-live";
      if (isPreview) { label = "只读自检"; stateClass += " dbr-preview-state"; }
      else if (!model.writable) { label = "救援服务只读"; stateClass += " dbr-readonly-state"; }
      var serviceLabel = panel.querySelector('[data-role="service-label"]');
      if (serviceLabel) serviceLabel.textContent = label;
      var serviceState = panel.querySelector('[data-role="service-state"]');
      if (serviceState) serviceState.className = stateClass;
      var versionLine = model.version ? "版本 " + model.version : "";
      if (model.generatedAt) {
        var stamp = formatTime(model.generatedAt);
        if (stamp) versionLine += (versionLine ? " · " : "") + "生成于 " + stamp;
      }
      var versionElement = panel.querySelector('[data-role="version"]');
      if (versionElement) versionElement.textContent = versionLine;
      var previewBadge = panel.querySelector('[data-role="preview-badge"]');
      if (previewBadge) previewBadge.hidden = !isPreview;

      // 疑似诊断条
      var diagnosis = panel.querySelector('[data-role="diagnosis"]');
      var suspectSummary = suspectText();
      var affectedSummary = affectedText();
      if (diagnosis) diagnosis.hidden = !(suspectSummary || affectedSummary);
      var suspectTitle = panel.querySelector('[data-role="suspect-title"]');
      if (suspectTitle) suspectTitle.hidden = !suspectSummary;
      var suspectElement = panel.querySelector('[data-role="suspects"]');
      if (suspectElement) {
        suspectElement.textContent = suspectSummary;
        suspectElement.hidden = !suspectSummary;
      }
      var affectedSummaryElement = panel.querySelector('[data-role="affected-summary"]');
      if (affectedSummaryElement) {
        affectedSummaryElement.textContent = affectedSummary ? "受影响条目，未认定为肇事插件：" + affectedSummary : "";
        affectedSummaryElement.hidden = !affectedSummary;
      }
      var autoSelectNoteText = autoSelectSummaryText();
      var autoSelectNoteElement = panel.querySelector('[data-role="auto-select-note"]');
      if (autoSelectNoteElement) {
        autoSelectNoteElement.textContent = autoSelectNoteText;
        autoSelectNoteElement.hidden = !autoSelectNoteText;
      }
      var loaderHistory = panel.querySelector('[data-role="host-loader-history"]');
      if (loaderHistory) {
        var history = model.hostLoaderHistory;
        var failed = history && Array.isArray(history.failedEntries) ? history.failedEntries : [];
        loaderHistory.hidden = !failed.length;
        loaderHistory.textContent = failed.length ? "历史 loader 诊断（" + (history.at || "时间未知") + "）：" + failed.slice(0, 5).map(function (item) { return item.name || item.id; }).join("、") : "";
      }
      renderRiskList();
      renderDiagnosisStatus();

      // 警告（严格 rows-only：不再有 patch-fallback 降级模式）
      var warningText = model.warning;
      var warningBox = panel.querySelector('[data-role="warning"]');
      if (warningBox) warningBox.hidden = !warningText;
      var warningTitle = panel.querySelector('[data-role="warning-title"]');
      if (warningTitle) warningTitle.textContent = "提示";
      var warningElement = panel.querySelector('[data-role="warning-text"]');
      if (warningElement) warningElement.textContent = warningText;

      // 失败页紧急备份（仅在原救援操作之前；不自动提交）
      renderEmergencyCard();

      // 标签页
      var tabs = panel.querySelectorAll(".dbr-tab");
      for (var tabIndex = 0; tabIndex < tabs.length; tabIndex++) {
        tabs[tabIndex].setAttribute("aria-selected", tabs[tabIndex].getAttribute("data-filter") === model.filter ? "true" : "false");
      }

      // 列表
      var visible = filteredEntries();
      var html = [];
      var actionableVisible = 0;
      for (var listIndex = 0; listIndex < visible.length; listIndex++) {
        html.push(entryMarkup(visible[listIndex]));
        if (isActionable(visible[listIndex])) actionableVisible++;
      }
      var list = panel.querySelector('[data-role="list"]');
      if (list) list.innerHTML = visible.length ? html.join("") : '<div class="dbr-empty">' + (model.stateLoaded ? "当前范围内没有匹配的插件" : "正在读取插件清单…") + '</div>';
      var summary = panel.querySelector('[data-role="summary"]');
      if (summary) summary.textContent = model.stateLoaded ? ("显示 " + visible.length + " 项 · 可操作 " + actionableVisible + " 项 · 已选择 " + countSelected() + " 项") : "正在读取状态…";
      var selectVisible = panel.querySelector('[data-act="select-visible"]');
      if (selectVisible) selectVisible.disabled = model.busy || !model.writable || isPreview || !model.stateLoaded || actionableVisible === 0;
      var clear = panel.querySelector('[data-act="clear"]');
      if (clear) clear.disabled = model.busy || countSelected() === 0;

      // 只读原因 + 手改指引
      var readonlyBox = panel.querySelector('[data-role="readonly"]');
      if (readonlyBox) {
        if (model.writable) {
          readonlyBox.hidden = true;
          readonlyBox.innerHTML = "";
        } else {
          var target = "";
          if (model.rowsPath) target = model.rowsPath;
          else if (model.profileDir) target = model.profileDir.replace(/\/+$/, "") + "/.dshm-plugin-rows.yml";
          else target = "当前 profile 目录下的 .dshm-plugin-rows.yml";
          readonlyBox.hidden = false;
          readonlyBox.innerHTML = '<div class="dbr-readonly-title">只读模式：按钮已禁用，不会写入任何配置</div>' +
            '<p>原因：' + esc(model.readOnlyReason || "当前无法安全修改配置，已进入只读模式。") + '</p>' +
            '<p>手改指引：编辑 <code>' + esc(target) + '</code>，为故障插件追加 <code>- id: &lt;entry id&gt;</code> 与 <code>&nbsp;&nbsp;disabled: true</code> 两行后保存；或到系统设置 → 插件 中卸载该插件。</p>';
        }
      }

      // 底部按钮
      var selectedCount = countSelected();
      var rescueCount = countRescueRows();
      var legacyRescueCount = countLegacyRescueRows();
      var disableButton = panel.querySelector('[data-act="disable"]');
      var restoreButton = panel.querySelector('[data-act="restore-all"]');
      var disableLabel = panel.querySelector('[data-role="disable-label"]');
      var restoreLabel = panel.querySelector('[data-role="restore-label"]');
      if (disableLabel) disableLabel.textContent = "停用所选并等待重启" + (selectedCount ? "（" + selectedCount + "）" : "");
      if (restoreLabel) restoreLabel.textContent = rescueActionLabel(model.confirmRestore, rescueCount, legacyRescueCount);
      if (disableButton) disableButton.disabled = model.busy || taskBusy() || !model.writable || isPreview || !model.stateLoaded || selectedCount === 0;
      if (disableButton) {
        disableButton.title = !model.stateLoaded ? "插件扫描/状态尚未加载完成" : (!model.writable ? (model.readOnlyReason || "当前只读") : (taskBusy() ? "备份/恢复任务占用中，任务结束后再停用" : (selectedCount === 0 ? "未选择插件" : "停用所选插件")));
      }
      if (restoreButton) {
        restoreButton.disabled = model.busy || taskBusy() || !model.writable || isPreview || !model.stateLoaded || (rescueCount + legacyRescueCount) === 0;
        restoreButton.className = "dbr-btn" + (model.confirmRestore ? " dbr-restore-confirm" : "");
      }
      var copyButton = panel.querySelector('[data-act="copy"]');
      if (copyButton) copyButton.disabled = model.busy;

      paintStatus();
    } catch (error) {
      // 单次渲染失败不影响宿主页面
    } finally {
      restoreRescueScroll(scrollSnapshot);
      restoreRescueFocus(focusSnapshot);
    }
  }

  // ── 11. 挂载 / 回退 ───────────────────────────────────────────────────────
  function wireEvents() {
    if (!panel) return;
    panel.addEventListener("input", onPanelInput);
    panel.addEventListener("change", onPanelChange);
    panel.addEventListener("click", onPanelClick);
  }

  function appendOverlay(overlay, interactive) {
    try {
      var host = document.body || document.getElementById("root") || document.documentElement;
      if (!host || !overlay) return false;
      host.appendChild(overlay);
      try { window.__DSHM_BOOT_RESCUE_ACTIVE__ = true; } catch (activeError) { /* ignore */ }
      if (interactive) {
        panel = overlay;
        wireEvents();
        renderPanel();
      }
      return true;
    } catch (error) {
      return false;
    }
  }

  // 服务不可用回退面板：不猜路径，只给同源 health 与手改指引。
  function buildFallback(error) {
    injectStyles();
    var overlay = document.createElement("div");
    overlay.className = "dbr-overlay" + (detectDark() ? " dbr-dark" : "");
    overlay.id = "dshm-boot-rescue-overlay";
    overlay.innerHTML = [
      '<section class="dbr-card dbr-fallback" role="dialog" aria-label="' + SERVICE_DOWN_TITLE + '">',
      '<div class="dbr-fallback-body">',
      '<div class="dbr-title">' + SERVICE_DOWN_TITLE + '</div>',
      '<p>无法读取救援状态：<code>' + esc(errorMessage(error)) + '</code></p>',
      '<p>可以尝试：打开 <code>' + API_HEALTH + '</code> 检查救援服务；或手动编辑当前 profile 的用户行文件，为故障插件追加 <code>- id: &lt;entry id&gt;</code> 与 <code>&nbsp;&nbsp;disabled: true</code> 两行；也可以在系统设置 → 插件 中卸载该插件。</p>',
      '<p class="dbr-hint">' + RESTART_GUIDE + '。' + RESTART_DETAIL + '。</p>',
      '</div></section>'
    ].join("");
    return overlay;
  }

  // ── 12. 写操作（成功后不重载页面，只更新 UI + 重启指引）──────────────────
  function setBusy(busy) {
    model.busy = !!busy;
    if (!panel) return;
    if (busy) {
      var buttons = panel.querySelectorAll("button");
      for (var index = 0; index < buttons.length; index++) buttons[index].disabled = true;
    } else {
      renderPanel();
    }
  }

  function markDisabled(ids, data) {
    var changed = {};
    var index;
    try {
      for (index = 0; index < ids.length; index++) changed[String(ids[index])] = true;
      var added = asStringArray(data && data.disabled);
      for (index = 0; index < added.length; index++) changed[added[index]] = true;
      var already = asStringArray(data && data.already);
      for (index = 0; index < already.length; index++) changed[already[index]] = true;
      var reactivated = asStringArray(data && data.reactivated);
      for (index = 0; index < reactivated.length; index++) {
        changed[reactivated[index]] = true;
        delete model.rescueLegacyRows[reactivated[index]];
      }
      if (data && data.rescueRows) {
        model.rescueRows = {};
        var rows = asStringArray(data.rescueRows);
        for (index = 0; index < rows.length; index++) model.rescueRows[rows[index]] = true;
      }
      var keys = Object.keys(changed);
      for (index = 0; index < keys.length; index++) {
        model.rescueRows[keys[index]] = true;
        var entry = findEntry(keys[index]);
        if (entry) {
          entry.disabledByRescue = true;
          entry.disabled = true;
        }
      }
      if (data && data.mode) model.mode = String(data.mode);
      if (data && data.warning) model.warning = String(data.warning);
    } catch (error) {
      return changed;
    }
    return changed;
  }

  // 任务终态/轮询发现 Host 无运行任务后拉取权威快速状态；保留选择/过滤/状态文案。
  // 刷新失败时保留上次数据（writable/entries/selected），仅提示非致命 stale 警告并释放占用。
  function refreshEmergencyState(options) {
    var opts = options || {};
    var terminalJob = opts.terminalJob && opts.terminalJob.running !== true ? opts.terminalJob : null;
    return api(API_STATE_FAST).then(function (state) {
      var wasStale = model.stateStale === true;
      normalizeState(state, { preserveSelection: true, autoSelect: false, preserveView: true, preserveStatus: true });
      if (terminalJob && model.backup) model.backup = mergeBackupState(model.backup, { job: terminalJob });
      if (wasStale && model.statusText && model.statusText.indexOf("状态刷新失败，显示上次状态") !== -1) {
        model.statusText = "";
        model.statusTone = "";
      }
      model.stateLoaded = true;
      model.stateStale = false;
      model.stateStaleReason = "";
      model.stateError = "";
      renderPanel();
      return state;
    }).catch(function (error) {
      model.stateStale = true;
      model.stateStaleReason = errorMessage(error);
      if (terminalJob && model.backup) model.backup = mergeBackupState(model.backup, { job: terminalJob });
      renderPanel();
      var prefix = model.statusText ? model.statusText + " · " : "";
      setStatus(prefix + "状态刷新失败，显示上次状态：" + model.stateStaleReason + "（可重试）", "warn");
      return null;
    });
  }

  // 写操作成功后拉取一次权威 fast state：以服务端 entries 为准重渲染，避免本地猜测与真实用户行不符。
  // 刷新失败时不得把结果未知写成成功；调用方可传入明确的刷新失败文案。
  function refreshAfterWrite(message, tone, refreshFailureMessage) {
    var previousFilter = model.filter;
    var previousQuery = model.query;
    api(API_STATE_FAST).then(function (state) {
      try {
        normalizeState(state, { preserveView: true, preserveStatus: false });
        model.stateLoaded = true;
        model.stateStale = false;
        model.stateStaleReason = "";
        model.stateError = "";
        // 权威状态显示 Host 已无正在运行的绑定任务时，释放前端残留占用。
        var hostJob = model.backup && model.backup.job;
        if (model.task && model.task.jobId && model.task.state === "running" && (!hostJob || hostJob.id !== model.task.jobId)) {
          model.task.state = "failed";
          model.task.percent = null;
          model.task.message = "Host 中已无该运行任务（可能已结束或 Host 已重启）；已释放占用，请刷新状态后重试。";
        }
        model.filter = previousFilter;
        model.query = previousQuery;
        model.selected = {};
        model.autoSelected = {};
        model.selectionTouched = false;
        var search = panel ? panel.querySelector('[data-role="search"]') : null;
        if (search) search.value = model.query;
        setStatus(message, tone);
        renderPanel();
      } catch (error) {
        var innerWarning = refreshFailureMessage || ((message ? message + "；" : "") + "权威状态刷新失败，显示上次状态：" + errorMessage(error));
        setStatus(innerWarning, refreshFailureMessage ? "error" : "warn");
        setBusy(false);
      }
    }).catch(function (error) {
      var warning = refreshFailureMessage || ((message ? message + "；" : "") + "权威状态刷新失败，显示上次状态：" + errorMessage(error));
      setStatus(warning, refreshFailureMessage ? "error" : "warn");
      setBusy(false);
    });
  }

  function doDisable() {
    if (isPreview) {
      setStatus(PREVIEW_NOTICE, "preview");
      return;
    }
    if (!model.stateLoaded) {
      setStatus("插件扫描/状态尚未加载完成，请稍候再试，或点击“同步任务状态”。", "warn");
      return;
    }
    if (!model.writable) {
      setStatus(model.readOnlyReason || "当前为只读模式，无法写入配置。", "error");
      return;
    }
    var ids = selectedActionableIds();
    if (!ids.length) {
      setStatus(countSelected() > 0 ? "已选择的条目不可操作（可能受保护、非用户插件或已停用），请改选可操作插件。" : "未选择插件：请先勾选要停用的插件。", "error");
      return;
    }
    if (ids.length > MAX_SELECTION) {
      setStatus("单次最多停用 " + MAX_SELECTION + " 个插件，请分批操作。", "error");
      return;
    }
    if (taskBusy()) {
      var busyJob = model.backup && model.backup.job ? model.backup.job : null;
      setStatus("当前有备份/恢复任务占用（" + (busyJob ? emergencyJobLabel(busyJob.kind) + " " + String(busyJob.phase || "") : "任务运行中") + "）；任务真正结束后再停用，可点击“同步任务状态”。", "warn");
      return;
    }
    setBusy(true);
    setStatus("正在写入临时停用行…", "");
    postJSON(API_DISABLE, { ids: ids }).then(function (result) {
      var data = result || {};
    markDisabled(ids, data);
      model.selected = {};
      model.autoSelected = {};
      model.confirmRestore = false;
      var addedCount = asStringArray(data.disabled).length;
      var reactivatedCount = asStringArray(data.reactivated).length;
      var message = (addedCount ? "已停用 " + addedCount + " 个插件。"
        : reactivatedCount ? "已重新停用 " + reactivatedCount + " 个插件（复用遗留标记，未追加重复行）。"
          : "所选插件已在救援停用列表中。") +
        (data.verified === true ? "内容一致性已确认：本次提交内容已按字节回读 rows 文件" + (data.rowsSha256 ? "（SHA-256 " + String(data.rowsSha256).slice(0, 16) + "…）" : "") + "；不代表 loader 已停用，冷重启后再确认。" : "") +
        RESTART_GUIDE + "。" + RESTART_DETAIL + "。";
      refreshAfterWrite(message, "success");
    }).catch(function (error) {
      setBusy(false);
      if (!handleWriteConflict(error, "停用")) setStatus("停用失败：" + errorMessage(error), "error");
    });
  }

  function doRestore(ids) {
    if (isPreview) {
      setStatus(PREVIEW_NOTICE, "preview");
      return;
    }
    if (!model.stateLoaded) {
      setStatus("正在连接救援服务，请稍候再试…", "warn");
      return;
    }
    if (!model.writable) {
      setStatus(model.readOnlyReason || "当前为只读模式，无法写入配置。", "error");
      return;
    }
    var restoringAll = !ids || !ids.length;
    var payload = restoringAll ? {} : { ids: ids };
    setBusy(true);
    setStatus("正在恢复活跃救援停用项并清理遗留标记…", "");
    postJSON(API_RESTORE, payload).then(function (result) {
      var data = result || {};
      var restored = Array.isArray(data.restored) ? data.restored.map(String) : [];
      var cleanedMarkers = Array.isArray(data.cleanedMarkers) ? data.cleanedMarkers.map(String) : [];
      var anomalies = Array.isArray(data.anomalies) ? data.anomalies : [];
      model.selected = {};
      model.autoSelected = {};
      model.confirmRestore = false;
      if (data.mode) model.mode = String(data.mode);
      var changed = data.changed === true || restored.length > 0 || cleanedMarkers.length > 0;
      var message = "";
      if (restored.length) {
        message += "已恢复 " + restored.length + " 个救援停用项。" + RESTART_GUIDE + "。";
      }
      if (cleanedMarkers.length) {
        message += "已清理 " + cleanedMarkers.length + " 个遗留救援标记；相关 entry 仍保持 disabled:false，不属于恢复启用。";
      }
      if (!changed) {
        message = "没有实际变更：没有可恢复的活跃救援项，也没有可清理的遗留标记。";
      }
      if (anomalies.length) {
        message += "另有 " + anomalies.length + " 个救援标记结构异常，已保持只读，未自动改写。";
      }
      var tone = restored.length || cleanedMarkers.length ? "success" : "warn";
      refreshAfterWrite(message, tone, "写入请求已返回，但权威状态刷新失败；恢复/清理结果未确认，请手动刷新状态。");
    }).catch(function (error) {
      setBusy(false);
      if (!handleWriteConflict(error, "恢复/清理")) setStatus("恢复失败：" + errorMessage(error), "error");
    });
  }

  function handleWriteConflict(error, actionLabel) {
    if (!error || !error.job) return false;
    var job = error.job;
    if (job.running === true) {
      adoptEmergencyJob(job);
      model.backup = mergeBackupState(model.backup || {}, { job: job });
      renderPanel();
      startEmergencyPolling();
      setStatus(
        actionLabel + "被阻止：当前有任务运行中（" + emergencyJobLabel(job.kind) + " " + String(job.phase || "") +
          (Number.isFinite(job.percent) ? " " + job.percent + "%" : "") + "）；任务结束后再操作。",
        "warn"
      );
      return true;
    }
    setStatus(actionLabel + "被阻止：" + errorMessage(error) + "；该任务已结束，请重试。", "warn");
    return true;
  }

  // ── 13. 复制诊断 ──────────────────────────────────────────────────────────
  function buildReport() {
    var lines = [];
    try {
      lines.push("DSHM 启动救援诊断");
      lines.push("版本: " + (model.version || "未知"));
      lines.push("时间: " + (formatTime(model.generatedAt) || new Date().toISOString()));
      lines.push("模式: " + (model.mode || "rows"));
      lines.push("只读: " + (model.writable ? "否" : "是"));
      if (!model.writable) lines.push("只读原因: " + (model.readOnlyReason || "未提供"));
      lines.push("rowsPath: " + (model.rowsPath || "未提供"));
      lines.push("profileDir: " + (model.profileDir || "未提供"));
      lines.push("疑似故障（直接肇事对象）: " + (suspectText() || "未识别"));
      lines.push("受影响条目（未认定为肇事插件）: " + (affectedText() || "无"));
      lines.push("自动勾选/当前选择: " + selectionSummaryText());
      var riskGroupsReport = allRiskGroups();
      if (riskGroupsReport.length) {
        lines.push("风险证据与建议:");
        for (var riskIndex = 0; riskIndex < riskGroupsReport.length; riskIndex++) {
          var riskGroup = riskGroupsReport[riskIndex];
          var reportRole = riskRoleOf(riskGroup) === "affected"
            ? "受影响条目（未认定为肇事插件）"
            : (riskRoleOf(riskGroup) === "caution" ? "既有异常/诊断提示" : "直接肇事证据");
          lines.push("  - [" + reportRole + "] " + (riskGroup.name || riskGroup.id) + " [" + riskGroup.id + "] 版本 " + (riskGroup.version || "unknown"));
          var riskItems = Array.isArray(riskGroup.items) ? riskGroup.items : [];
          for (var riskItemIndex = 0; riskItemIndex < riskItems.length; riskItemIndex++) {
            var riskItem = riskItems[riskItemIndex];
            lines.push("    【" + (riskItem.label || riskItem.category) + "】来源=" + (riskItem.source || "—") + "；证据=" + (riskItem.evidence || "") + "；建议=" + (riskItem.action || riskGroup.action || ""));
          }
        }
      } else {
        lines.push("风险证据与建议: 无");
      }
      if (model.bootDiagnosis || (model.backup && model.backup.bootGraphDiagnosis)) {
        var bootDiag = model.bootDiagnosis || model.backup.bootGraphDiagnosis;
        var reportImplicated = Array.isArray(bootDiag.implicated) ? bootDiag.implicated.map(function (item) { return item && item.pluginId; }).filter(Boolean) : [];
        lines.push("启动图结构诊断（响应级事后诊断，不是防篡改/隔离边界）: " + (bootDiag.ok === false
          ? "不可用（" + (bootDiag.reason || "unknown") + "）"
          : (bootDiag.tamperDetected
            ? "检测到结构异常" + (reportImplicated.length ? "（直接证据插件=" + reportImplicated.join(",") + "）" : "") +
              "；重定向 " + (bootDiag.redirectCount || 0) + " 项、受影响条目 " + (bootDiag.affectedEntryCount || 0) +
              " 项、缺失行 " + (bootDiag.missingRowCount || 0) + " 项、新增行 " + (bootDiag.addedRowCount || 0) +
              " 项、未归因异常 " + (bootDiag.unattributedCount || 0) + " 项"
            : "未发现结构异常（行数 " + (bootDiag.servedRowCount || 0) + "）")));
      }
      lines.push("已由救援停用（活跃）: " + (Object.keys(model.rescueRows).join(", ") || "无"));
      lines.push("已重新启用的遗留救援标记: " + (Object.keys(model.rescueLegacyRows).join(", ") || "无"));
      var anomalyNames = [];
      for (var anomalyIndex = 0; anomalyIndex < model.rescueAnomalies.length; anomalyIndex++) {
        var anomalyItem = model.rescueAnomalies[anomalyIndex];
        anomalyNames.push(String(anomalyItem.id || "?") + "（" + String(anomalyItem.reason || "invalid") + "）");
      }
      lines.push("救援标记异常: " + (anomalyNames.join("; ") || "无"));
      if (model.warning) lines.push("降级警示: " + model.warning);
      var timingReport = null;
      try { timingReport = window.__DSHM_RESCUE_TIMING__; } catch (timingError) { timingReport = null; }
      if (timingReport && typeof timingReport === "object") {
        lines.push("救援时延: mountAt=" + String(timingReport.mountAt) + ", firstPaintMs=" + String(timingReport.firstPaintMs) + ", fastStateMs=" + String(timingReport.fastStateMs) + ", diagnosisMs=" + String(timingReport.diagnosisMs));
      }
      if (model.diagnosis && typeof model.diagnosis === "object") {
        lines.push("诊断状态: " + String(model.diagnosis.state || "unknown") + (model.diagnosis.error ? "（" + diagnosisErrorText(model.diagnosis.error) + "）" : ""));
        var diagStages = Array.isArray(model.diagnosis.stages) ? model.diagnosis.stages : [];
        for (var ds = 0; ds < diagStages.length; ds += 1) {
          var dsItem = diagStages[ds] || {};
          lines.push("  阶段 " + String(dsItem.name || (ds + 1)) + ": " + String(dsItem.state || "unknown") + (dsItem.detail ? " · " + String(dsItem.detail) : ""));
        }
      }
      lines.push("失败页文本: " + (failureText || "未捕获"));
      if (isPreview) lines.push(PREVIEW_NOTICE);
    } catch (error) {
      return "DSHM 启动救援诊断（收集失败）";
    }
    return lines.join("\n");
  }

  function copyDiagnostics() {
    var report = buildReport();
    var done = function () { setStatus("诊断信息已复制到剪贴板。", "success"); };
    var fallback = function () {
      var area = null;
      var copied = false;
      try {
        area = document.createElement("textarea");
        area.value = report;
        area.setAttribute("readonly", "readonly");
        area.style.position = "fixed";
        area.style.top = "-1000px";
        area.style.opacity = "0";
        document.body.appendChild(area);
        area.select();
        copied = !!document.execCommand("copy");
      } catch (error) {
        copied = false;
      }
      try {
        if (area && area.parentNode) area.parentNode.removeChild(area);
      } catch (removeError) {
        // 忽略清理失败
      }
      if (copied) done();
      else setStatus("剪贴板不可用，请手动复制诊断信息。", "error");
    };
    try {
      if (navigator.clipboard && navigator.clipboard.writeText) navigator.clipboard.writeText(report).then(done, fallback);
      else fallback();
    } catch (error) {
      fallback();
    }
  }

  // ── 14. 事件 ──────────────────────────────────────────────────────────────
  function closestButton(node) {
    try {
      while (node && node !== panel) {
        if (node.nodeType === 1 && node.tagName === "BUTTON") return node;
        node = node.parentNode;
      }
    } catch (error) {
      return null;
    }
    return null;
  }

  function onPanelInput(event) {
    try {
      var target = event.target;
      if (!target || target.getAttribute("data-role") !== "search") return;
      model.query = String(target.value || "");
      model.statusText = "";
      model.statusTone = "";
      renderPanel();
    } catch (error) {
      // 搜索渲染失败不影响操作
    }
  }

  function onPanelChange(event) {
    try {
      var target = event.target;
      if (!target || !target.classList || !target.classList.contains("dbr-check")) return;
      if (isPreview) return;
      var id = target.getAttribute("data-id");
      if (!id) return;
      if (target.checked) {
        if (countSelected() >= MAX_SELECTION) {
          target.checked = false;
          setStatus("单次最多停用 " + MAX_SELECTION + " 个插件，请分批操作。", "error");
          return;
        }
        model.selected[id] = true;
      } else {
        delete model.selected[id];
      }
      model.selectionTouched = true;
      model.autoSelected = {};
      model.statusText = "";
      model.statusTone = "";
      renderPanel();
    } catch (error) {
      // 选择状态异常时保持原状
    }
  }

  function clearRestoreTimer() {
    if (restoreConfirmTimer) {
      window.clearTimeout(restoreConfirmTimer);
      restoreConfirmTimer = null;
    }
  }

  function onPanelClick(event) {
    try {
      var button = closestButton(event.target);
      if (!button || button.disabled) return;
      var filter = button.getAttribute("data-filter");
      if (filter) {
        model.filter = filter;
        model.query = "";
        var search = panel.querySelector('[data-role="search"]');
        if (search) search.value = "";
        model.statusText = "";
        model.statusTone = "";
        renderPanel();
        return;
      }
      var action = button.getAttribute("data-act");
      if (action === "emergency") {
        submitEmergency();
        return;
      }
      if (action === "sync-task") {
        syncRescueTaskState();
        return;
      }
      if (action === "select-visible") {
        var room = MAX_SELECTION - countSelected();
        if (room <= 0) {
          setStatus("单次最多停用 " + MAX_SELECTION + " 个插件，请先清除部分选择。", "error");
          return;
        }
        var visible = filteredEntries();
        var added = 0;
        var skipped = 0;
        for (var index = 0; index < visible.length; index++) {
          var entry = visible[index];
          if (!isActionable(entry) || model.selected[entry.id]) continue;
          if (added >= room) { skipped++; continue; }
          model.selected[entry.id] = true;
          added++;
        }
        model.autoSelected = {};
        model.statusText = "";
        model.statusTone = "";
        model.selectionTouched = true;
        renderPanel();
        if (skipped) setStatus("已选择前 " + added + " 项；单次最多 " + MAX_SELECTION + " 项。", "warn");
      } else if (action === "clear") {
        model.selected = {};
        model.autoSelected = {};
        model.selectionTouched = true;
        model.statusText = "";
        model.statusTone = "";
        renderPanel();
      } else if (action === "copy") {
        copyDiagnostics();
      } else if (action === "disable") {
        doDisable();
      } else if (action === "restore-all") {
        if (!model.writable) {
          setStatus(model.readOnlyReason || "当前为只读模式，无法写入配置。", "error");
          return;
        }
        if ((countRescueRows() + countLegacyRescueRows()) === 0) return;
        if (!model.confirmRestore) {
          model.confirmRestore = true;
          clearRestoreTimer();
          restoreConfirmTimer = window.setTimeout(function () {
            restoreConfirmTimer = null;
            model.confirmRestore = false;
            if (panel && !model.busy) renderPanel();
          }, 5000);
          setStatus("再次点击确认恢复/清理（5 秒内有效）；活跃项会被恢复，遗留标记只移除标记、保留 disabled:false。", "warn");
          renderPanel();
        } else {
          clearRestoreTimer();
          model.confirmRestore = false;
          doRestore(null);
        }
      }
    } catch (error) {
      setStatus("操作失败：" + errorMessage(error), "error");
    }
  }

  // ── 14b. 失败页派生诊断上报（仅发送有限提示 token，不发送整页/聊天文本）───
  function buildFailureDiagnosisPayload() {
    var text = failureText || "";
    var hints = collectHints(text);
    var rawHints = [];
    for (var h = 0; h < hints.length && rawHints.length < 64; h++) {
      var rawHint = String(hints[h] === undefined || hints[h] === null ? "" : hints[h]).replace(/\s+/g, " ").trim().slice(0, 120);
      if (rawHint && rawHints.indexOf(rawHint) === -1) rawHints.push(rawHint);
    }
    var lowerText = text.toLowerCase();
    var matchedIds = [];
    var matchedTokens = [];
    // r19.19：matchedEntryIds 只能来自失败页文本对条目 id/name/packageName/alias 的实际匹配。
    // 启动图风险 id 不再回填到失败页证据；启动图关联信息由 Host 用 bootGraphRelatedEntryIds 独立保存。
    for (var index = 0; index < model.entries.length && matchedIds.length < 32; index++) {
      var entry = model.entries[index];
      var values = [entry.id, entry.name, entry.packageName].concat(entry.aliases || []);
      var matchedToken = "";
      for (var valueIndex = 0; valueIndex < values.length; valueIndex++) {
        var value = String(values[valueIndex] === undefined || values[valueIndex] === null ? "" : values[valueIndex]).trim();
        if (!value) continue;
        var lowerValue = value.toLowerCase();
        if (rawHints.indexOf(value) !== -1 || rawHints.indexOf(lowerValue) !== -1) {
          matchedToken = value;
          break;
        }
        if (!matchedToken && lowerValue.length >= 5 && /[-@.]/.test(lowerValue) && lowerText.indexOf(lowerValue) !== -1) matchedToken = value;
      }
      if (!matchedToken) continue;
      matchedIds.push(entry.id);
      matchedTokens.push({ entryId: entry.id, token: matchedToken.slice(0, 120) });
      if (rawHints.indexOf(matchedToken) === -1 && rawHints.indexOf(matchedToken.toLowerCase()) === -1) rawHints.push(matchedToken.slice(0, 120));
    }
    var limitedHints = [];
    for (var mt = 0; mt < matchedTokens.length && limitedHints.length < 32; mt++) {
      var mtText = String(matchedTokens[mt].token || "").slice(0, 120);
      if (mtText && limitedHints.indexOf(mtText) === -1) limitedHints.push(mtText);
    }
    for (var rh = 0; rh < rawHints.length && limitedHints.length < 32; rh++) {
      var hint = String(rawHints[rh]).replace(/\s+/g, " ").trim().slice(0, 120);
      if (hint && limitedHints.indexOf(hint) === -1) limitedHints.push(hint);
    }
    var reasonKinds = [];
    if (/pending \(waiting for service/i.test(text)) reasonKinds.push("pending");
    if (/import failed/i.test(text)) reasonKinds.push("import-failed");
    if (/failed:\s*\w+/i.test(text)) reasonKinds.push("activation-failed");
    if (/web boot:\s*\d+\s+entr(?:y|ies)\s+did not activate/i.test(text)) reasonKinds.push("required-entry-inactive");
    var titleMatch = /Failed to load plugins/i.test(text) ? "Failed to load plugins" : "";
    var webBootMatch = /web boot:\s*\d+\s+entr(?:y|ies)\s+did not activate/i.exec(text);
    var webBootSummary = webBootMatch ? webBootMatch[0].slice(0, 200) : "";
    return {
      hints: limitedHints,
      matchedEntryIds: matchedIds,
      matches: matchedTokens.slice(0, 32),
      reasonKinds: reasonKinds.slice(0, 12),
      failureTitle: titleMatch,
      webBootSummary: webBootSummary
    };
  }

  function submitFailureDiagnosis() {
    try {
      if (isPreview) return Promise.resolve();
      var payload = buildFailureDiagnosisPayload();
      var signature = JSON.stringify(payload);
      if (model.diagnosisSentSig === signature) return Promise.resolve();
      model.diagnosisSentSig = signature;
      return postJSON(API_DIAGNOSIS, payload).catch(function () {
        model.diagnosisSentSig = "";
      });
    } catch (error) {
      // 诊断上报失败不影响页面救援
      return Promise.resolve();
    }
  }

  function diagnosisErrorText(value) {
    try {
      if (value && typeof value === "object") return String(value.message || value.error || JSON.stringify(value));
      if (value === undefined || value === null || value === "") return "未知错误";
      return String(value);
    } catch (error) {
      return "未知错误";
    }
  }

  function renderDiagnosisStatus() {
    if (!panel) return;
    try {
      var node = panel.querySelector('[data-role="diagnosis-status"]');
      if (!node) return;
      var text = "";
      var tone = "";
      var d = model.diagnosis;
      if (model.diagnosisPhase === "failed") {
        text = "诊断未完成：" + diagnosisErrorText(d && d.error ? d.error : model.diagnosisPollError);
        tone = "error";
      } else if (model.diagnosisPhase === "timeout") {
        text = "诊断仍在后台运行；已停止自动刷新，可稍后重试或复制诊断。";
        tone = "warn";
      } else if (d && typeof d === "object") {
        var state = String(d.state || "");
        var stages = Array.isArray(d.stages) ? d.stages : [];
        var total = stages.length;
        var done = 0;
        var runningLabel = "";
        for (var i = 0; i < stages.length; i += 1) {
          var stage = stages[i] || {};
          if (stage.state === "done") done += 1;
          if (stage.state === "running") runningLabel = String(stage.label || stage.name || "");
        }
        if (state === "done") {
          text = "诊断完成" + (total ? "（" + done + "/" + total + " 阶段）" : "");
          tone = "ok";
        } else if (state === "failed") {
          var failure = d.error !== undefined && d.error !== null && d.error !== "" ? d.error : model.diagnosisPollError;
          text = "诊断未完成：" + diagnosisErrorText(failure);
          tone = "error";
        } else if (runningLabel) {
          text = "诊断中：" + runningLabel + (total ? "（已完成 " + done + "/" + total + " 阶段）" : "");
        } else if (total && done > 0) {
          text = "诊断中…（已完成 " + done + "/" + total + " 阶段）";
        } else {
          text = "诊断中…";
        }
      } else if (model.diagnosisPollActive) {
        text = "诊断中…";
      } else if (model.diagnosisPollError) {
        text = "诊断状态读取失败：" + model.diagnosisPollError;
        tone = "warn";
      }
      node.textContent = text;
      node.hidden = !text;
      node.setAttribute("data-tone", tone || "");
    } catch (error) {
      // 诊断状态行失败不影响救援
    }
  }

  function stopDiagnosisPolling() {
    model.diagnosisGeneration += 1;
    model.diagnosisPollInFlight = false;
    model.diagnosisPollActive = false;
    if (model.diagnosisPollTimer) {
      window.clearTimeout(model.diagnosisPollTimer);
      model.diagnosisPollTimer = null;
    }
  }

  function finishDiagnosis(phase, errorText) {
    model.diagnosisPollActive = false;
    model.diagnosisPhase = phase;
    model.diagnosisPollError = errorText || "";
    if (!model.diagnosisTimingDone) {
      model.diagnosisTimingDone = true;
      var started = model.diagnosisStartedAt || Date.now();
      setRescueTiming("diagnosisMs", Math.max(0, Date.now() - started));
    }
  }

  // 诊断完成时合并风险证据/疑似项；仅在用户未手动改过选择时追加自动选择，永不覆盖用户选择。
  function applyDiagnosisData(payload, options) {
    try {
      if (!payload || typeof payload !== "object") return;
      var opts = options || {};
      if (payload.installedScan && typeof payload.installedScan === "object") model.installedScan = payload.installedScan;
      var diagnosis = payload.diagnosis && typeof payload.diagnosis === "object" ? payload.diagnosis : null;
      if (diagnosis) model.diagnosis = diagnosis;
      if (!diagnosis || diagnosis.state !== "done") return;
      if (payload.bootDiagnosis && typeof payload.bootDiagnosis === "object" && (payload.bootDiagnosisAuthoritative === true || !model.bootDiagnosis)) {
        model.bootDiagnosis = payload.bootDiagnosis;
      }
      if (Object.prototype.hasOwnProperty.call(payload, "hostLoaderHistory")) model.hostLoaderHistory = payload.hostLoaderHistory;
      adoptIncomingRiskEvidence(payload.riskEvidence, {
        authoritative: payload.riskEvidenceAuthoritative === true,
        emptyAuthoritative: payload.riskEvidenceEmptyAuthoritative === true,
        source: "diagnostics",
      });
      model.suspects = identifySuspects(model.entries, failureText);
      applyRiskSuspects();
      if (model.selectionTouched !== true && model.autoSelected) {
        Object.keys(model.autoSelected).forEach(function (id) {
          if (!model.suspects[id]) {
            delete model.selected[id];
            delete model.autoSelected[id];
          }
        });
      }
      if (opts.autoSelect !== false && model.selectionTouched !== true) {
        if (!model.autoSelected || typeof model.autoSelected !== "object") model.autoSelected = {};
        var selected = countSelected();
        for (var k = 0; k < model.entries.length && selected < MAX_SELECTION; k += 1) {
          var entry = model.entries[k];
          if (model.selected[entry.id] || !model.suspects[entry.id] || !isActionable(entry)) continue;
          model.selected[entry.id] = true;
          model.autoSelected[entry.id] = true;
          selected += 1;
        }
      } else if (model.selectionTouched === true) {
        model.autoSelected = {};
      }
    } catch (error) {
      // 诊断数据合并失败不影响救援；r19.20 起记录可诊断日志，不再静默吞掉。
      clientDiagnosticLog("apply-diagnosis-data", error);
    }
  }

  function scheduleDiagnosisPoll(generation, delay) {
    if (!INSERTED || generation !== model.diagnosisGeneration) return;
    if (model.diagnosisPollAttempts >= DIAG_POLL_MAX) {
      finishDiagnosis("timeout", "");
      renderPanel();
      return;
    }
    if (model.diagnosisPollTimer || model.diagnosisPollInFlight) return;
    model.diagnosisPollActive = true;
    model.diagnosisPollTimer = window.setTimeout(function () {
      model.diagnosisPollTimer = null;
      runDiagnosisPoll(generation);
    }, typeof delay === "number" && delay >= 0 ? delay : DIAG_POLL_MS);
  }

  function runDiagnosisPoll(generation) {
    if (!INSERTED || generation !== model.diagnosisGeneration) return;
    if (model.diagnosisPollAttempts >= DIAG_POLL_MAX) {
      finishDiagnosis("timeout", "");
      renderPanel();
      return;
    }
    model.diagnosisPollInFlight = true;
    model.diagnosisPollAttempts += 1;
    api(API_DIAGNOSTICS).then(function (payload) {
      if (generation !== model.diagnosisGeneration) return;
      model.diagnosisPollInFlight = false;
      if (!payload || typeof payload !== "object" || !payload.diagnosis || typeof payload.diagnosis !== "object") {
        finishDiagnosis("failed", "Host 未返回诊断状态");
        renderPanel();
        return;
      }
      model.diagnosis = payload.diagnosis;
      applyDiagnosisData(payload, { autoSelect: true });
      var state = model.diagnosis ? String(model.diagnosis.state || "") : "";
      if (state === "done") {
        finishDiagnosis("done", "");
        renderPanel();
        return;
      }
      if (state === "failed") {
        finishDiagnosis("failed", diagnosisErrorText(model.diagnosis.error));
        renderPanel();
        return;
      }
      renderPanel();
      if (model.diagnosisPollAttempts >= DIAG_POLL_MAX) {
        finishDiagnosis("timeout", "");
        renderPanel();
        return;
      }
      scheduleDiagnosisPoll(generation);
    }, function (error) {
      if (generation !== model.diagnosisGeneration) return;
      model.diagnosisPollInFlight = false;
      model.diagnosisPollError = errorMessage(error);
      if (model.diagnosisPollAttempts >= 3 || model.diagnosisPollAttempts >= DIAG_POLL_MAX) {
        finishDiagnosis("failed", model.diagnosisPollError);
        renderPanel();
        return;
      }
      renderPanel();
      scheduleDiagnosisPoll(generation);
    });
  }

  function startDiagnosisPolling() {
    try {
      if (isPreview) return;
      stopDiagnosisPolling();
      var generation = model.diagnosisGeneration;
      model.diagnosisPollAttempts = 0;
      model.diagnosisPollError = "";
      model.diagnosisPhase = "running";
      model.diagnosisPollActive = true;
      model.diagnosisTimingDone = false;
      model.diagnosisStartedAt = Date.now();
      renderPanel();
      scheduleDiagnosisPoll(generation, 0);
    } catch (error) {
      // 诊断轮询失败不影响手动救援
    }
  }

  // ── 15. 侦测 / 挂载生命周期 ───────────────────────────────────────────────
  function stopWatching() {
    try {
      if (observer) observer.disconnect();
    } catch (error) {
      // 忽略断开失败
    }
    observer = null;
    if (watchStopTimer) { window.clearTimeout(watchStopTimer); watchStopTimer = null; }
    if (mountTimer) { window.clearTimeout(mountTimer); mountTimer = null; }
  }

  function scheduleMount() {
    if (INSERTED || mountTimer) return;
    mountTimer = window.setTimeout(function () {
      mountTimer = null;
      try { mount(); } catch (error) { stopWatching(); }
    }, 100);
  }

  // 健康 UI 已出现时说明不是失败页；排除本插件自己创建的 input/textarea 等 DOM。
  function healthyUiPresent() {
    try {
      var shared = window.__DSHM_PAGE_STATE__;
      if (shared && typeof shared.get === "function") {
        return shared.get() === "healthy";
      }
      var nodes = document.querySelectorAll(HEALTHY_UI_SELECTOR);
      for (var index = 0; index < nodes.length; index += 1) {
        var node = nodes[index];
        if (node && node.closest && node.closest('#dshm-boot-rescue-overlay,.dbr-overlay,.dshm-sec-overlay,.dshm-sec-launcher')) continue;
        return true;
      }
      return false;
    } catch (error) {
      return false;
    }
  }

  function replaceRescueOverlay(overlay, interactive) {
    try {
      stopEmergencyPolling();
      stopDiagnosisPolling();
      var existing = document.getElementById("dshm-boot-rescue-overlay");
      if (existing && existing.parentNode) existing.parentNode.removeChild(existing);
      if (panel === existing) panel = null;
      return appendOverlay(overlay, interactive);
    } catch (error) {
      return false;
    }
  }

  function mount() {
    try {
      if (INSERTED) return;
      var root = findFailureRoot();
      if (!root) {
        if (healthyUiPresent()) stopWatching();
        return;
      }
      INSERTED = true;
      isPreview = !!(document.body && document.body.hasAttribute(PREVIEW_ATTR));
      // 一旦决定挂载就停止观察，避免自身 DOM 变更反复触发。
      stopWatching();
      var timing = beginRescueTiming();
      var mountAt = timing && typeof timing.mountAt === "number" ? timing.mountAt : Date.now();
      model.diagnosis = null;
      model.diagnosisPhase = "";
      model.diagnosisPollError = "";
      model.diagnosisPollActive = false;
      model.diagnosisTimingDone = false;
      model.installedScan = null;
      model.stateLoaded = false;
      model.stateStale = false;
      // 先渲染诚实壳层（不等待 /state，不伪造数据或可用性），再异步填充。
      appendOverlay(buildOverlay(), true);
      setRescueTiming("firstPaintMs", Math.max(0, Date.now() - mountAt));
      var fastStarted = Date.now();
      api(API_STATE_FAST).then(function (state) {
        try {
          normalizeState(state, { autoSelect: true });
          model.stateLoaded = true;
          model.stateStale = false;
          setRescueTiming("fastStateMs", Math.max(0, Date.now() - fastStarted));
          renderPanel();
          if (model.backup && model.backup.job && model.backup.job.running === true) startEmergencyPolling();
          var posted = submitFailureDiagnosis();
          if (posted && typeof posted.then === "function") posted.then(startDiagnosisPolling, startDiagnosisPolling);
          else startDiagnosisPolling();
        } catch (error) {
          replaceRescueOverlay(buildFallback(error), false);
        }
      }).catch(function (error) {
        replaceRescueOverlay(buildFallback(error), false);
      });
    } catch (error) {
      stopWatching();
    }
  }

  function startWatching() {
    try {
      if (INSERTED) return;
      // 首次检查：DOMContentLoaded 后立即执行一次。
      mount();
      if (INSERTED || observer || typeof MutationObserver === "undefined") return;
      var target = document.documentElement || document.body;
      if (!target) return;
      // 只观察、不轮询；失败页可能在首次检查之后才渲染出来。
      observer = new MutationObserver(scheduleMount);
      observer.observe(target, { childList: true, characterData: true, subtree: true });
      // 观察上限 120000ms，超时后永久停止，避免长期占用渲染进程。
      watchStopTimer = window.setTimeout(stopWatching, MAX_WATCH_MS);
    } catch (error) {
      stopWatching();
    }
  }

  function boot() {
    try {
      if (document.body && document.body.hasAttribute(PREVIEW_ATTR)) isPreview = true;
      if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", startWatching, { once: true });
      else startWatching();
    } catch (error) {
      stopWatching();
    }
  }

  function removeRescueEntry() {
    stopEmergencyPolling();
    stopDiagnosisPolling();
    try {
      var node = document.getElementById("dshm-boot-rescue-overlay");
      if (node && node.parentNode) node.parentNode.removeChild(node);
    } catch (error) {
      // ignore
    }
    INSERTED = false;
    try { window.__DSHM_BOOT_RESCUE_ACTIVE__ = false; } catch (activeError) { /* ignore */ }
  }

  function onPageStateChange(state) {
    try {
      if (state === "failure") {
        if (!INSERTED) startWatching();
        return;
      }
      // 健康页/加载页/未知状态：救援入口不得残留。
      removeRescueEntry();
      stopWatching();
    } catch (error) {
      // ignore
    }
  }

  boot();
  try {
    var pageStateApi = window.__DSHM_PAGE_STATE__;
    if (pageStateApi && typeof pageStateApi.onChange === "function") {
      pageStateApi.onChange(onPageStateChange);
    }
  } catch (pageStateError) {
    // ignore：旧页面/异常环境下仍按 boot 的初始探测工作
  }
})();

// ===== dshm-boot-rescue 正常页统一面板（与失败页救援脚本同文件、零依赖） =====
// 约束：只用 var/function 传统语法；无 JSX/无构建；全部逻辑 try/catch；零遥测；
// 不使用 setInterval、不自动刷新页面；所有写操作显式确认并由宿主复核。
(function () {
  "use strict";

  try {
    if (window.__DSHM_SECURITY_PANEL__) return;
    window.__DSHM_SECURITY_PANEL__ = true;
  } catch (error) {
    return;
  }

  var API = "/dshm-boot-rescue";
  var LAUNCH_DELAY_MS = 1200;
  var HEALTH_TIMEOUT_MS = 4000;
  var HEALTH_RETRY_DELAYS = [2000, 5000, 15000, 30000];
  var ENTRY_GRACE_MS = 1500;
  // r19.21：完整 /state 需读取备份列表与各备份 manifest；数万附件/数百 MB 的真实备份在慢设备上可能超过旧 12s 默认超时。
  // 仅放宽完整状态读取超时（轻量 jobOnly 轮询与写请求保持原超时）；超时中止仍保留“结果未知”安全提示。
  var STATE_TIMEOUT_MS = 60000;
  var JOB_POLL_MS = 1200;
  var JOB_POLL_MAX = 600;
  var FAILURE_TITLE = "Failed to load plugins";
  var HEALTHY_UI_SELECTOR = '[role="tree"],textarea,[contenteditable="true"],[role="textbox"],input:not([type="hidden"])';
  var PANEL_ATTR = "data-dshm-security-panel";
  var STYLE_ATTR = "data-dshm-security-panel-style";
  var RUNTIME_VERSION_ATTR = "data-dshm-security-runtime-version";
  var LAUNCHER_DRAG_THRESHOLD = 7;
  var RESTART_GUIDE = "写入成功≠故障已修复：请划掉后台重新打开应用（冷重启）；重启前不要新建会话。";
  // 气泡外观偏好：只影响气泡外观与是否显示，不参与任何安全判定、备份/恢复或救援逻辑。
  // 仅保存到本机 Host 私有 bubble-ui.json（页面重载/冷重启恢复）；不使用浏览器持久化存储。
  var DEFAULT_BUBBLE_TEXT = "安全中心";
  var DEFAULT_BUBBLE_BG = "#1d232b";
  var DEFAULT_BUBBLE_FG = "#ffffff";
  var DEFAULT_BUBBLE_SCALE = 100;
  var BUBBLE_SCALE_MIN = 50;
  var BUBBLE_SCALE_MAX = 200;
  var BUBBLE_IMAGE_MAX_BYTES = 2 * 1024 * 1024;
  var BUBBLE_IMAGE_TYPES = { "image/png": "PNG", "image/jpeg": "JPEG", "image/webp": "WebP", "image/gif": "GIF" };
  var BUBBLE_BG_PRESETS = ["#1d232b", "#ffffff", "#c4543a", "#2b8f68", "#2f6fed", "#7a4fd6", "#f3d19e", "#ff7ab6"];
  var BUBBLE_FG_PRESETS = ["#ffffff", "#1d232b", "#ffeebb", "#ffd6d6", "#d6f5ff", "#e8ffe8", "#ffd6f5", "#f3d19e"];

  function sanitizeBubbleText(value, fallback) {
    try {
      var text = String(value === undefined || value === null ? "" : value)
        .replace(/[\u0000-\u001f\u007f]/g, "")
        .replace(/\s+/g, " ")
        .trim();
      if (!text) return fallback;
      return text.length > 12 ? text.slice(0, 12) : text;
    } catch (error) {
      return fallback;
    }
  }

  var uiPrefs = {
    hideBubble: false,
    text: DEFAULT_BUBBLE_TEXT,
    bg: DEFAULT_BUBBLE_BG,
    fg: DEFAULT_BUBBLE_FG,
    scale: DEFAULT_BUBBLE_SCALE
  };

  var model = {
    open: false,
    entryMode: "bubble",
    tab: "status",
    emergency: false,
    helpOpen: false,
    helpAutoOpenPending: false,
    // r19.18：自动备份独立浅色子视图（非 tab、非浮层）；重绘时保留，切换标签/关闭面板时退出。
    autoView: false,
    workspaceScopeDraft: null,
    focusSection: "",
    busy: false,
    data: null,
    // 首屏只确认备份摘要。统一状态的救援与备份列表可能独立成功，jobOnly 也不代表列表已加载。
    panelLight: null,
    backupFullReady: false,
    stateRequestSeq: 0,
    stateLoading: false,
    backupStateError: "",
    lastJobOnlyState: null,
    recovery: null,
    recoveryError: "",
    recoveryBusy: false,
    recoveryPreview: null,
    recoveryPreviewTimer: null,
    recoveryConfirm: null,
    recoveryStateRequestSeq: 0,
    recoveryNeedsRestart: false,
    recoveryConfigRestart: null,
    recoverySafeModeRestart: null,
    recoveryRestartContext: null,
    recoveryRestartRequestedContext: null,
    status: "",
    tone: "",
    selectedEntry: "",
    selectedBackup: "",
    preview: null,
    jobTimer: null,
    jobAttempts: 0,
    jobFailures: 0,
    jobRequestInFlight: false,
    jobGeneration: 0,
    task: null,
    // r19.17：折叠状态（轮询/重绘不重置）、任务历史、任务提交序号与内联确认状态。
    collapsed: {},
    detailsOpen: Object.create(null),
    scrollRestoreSeq: 0,
    taskHistory: [],
    taskSeq: 0,
    taskSubmittedAt: 0,
    deleteConfirm: null,
    chainConfirm: null,
    truncateConfirm: null,
    migrateConfirm: null,
    backupMessage: "", backupTone: "", previewView: false, restoreArmed: false,
    // 跟踪上一次成功渲染的视图，用于区分“同视图重绘保持滚动”与“真正切换视图回到顶部”。
    renderedTab: "", renderedPreviewView: false, renderedEmergency: false, renderedAutoView: false,
    // r17 跨版本恢复：勾选与“二次确认”状态必须与具体 previewId/版本元组绑定；
    // 更换备份、重新预览或版本信息变化后立即清除。
    crossVersionAck: false, crossVersionAckKey: "",
    // r19.9 风险插件独立确认：绑定 previewId + riskToken，预览/证据/文件变化立即失效。
    riskyPluginsAck: false, riskyPluginsAckKey: "",
    stateError: "", emergencyArmed: false,
    bgDraft: null, fgDraft: null, bgError: "", fgError: "",
    image: null, imageError: "", imageSeq: 0, imageBusy: false,
    imageReader: null, imageDecoder: null,
    prefsRevision: 0, prefsLoaded: false, prefsLoadPromise: null, prefsLoadSeq: 0,
    prefsLoadSettled: false, prefsLoadOk: false,
    prefsDirty: { text: false, bg: false, fg: false, scale: false, hideBubble: false, image: false },
    pendingStoredImage: null, storedImageToken: 0,
    prefsSaveTimer: null, prefsSaveInFlight: false, prefsSavePending: false, prefsSaveError: "",
    launcher: null,
    panel: null,
    sidebarEntry: null,
    sidebarObserver: null,
    entryTimers: { launch: null, retry: null, grace: null, sidebar: null, settle: null },
    entryPageState: null,
    healthConfirmed: false,
    bootstrapInFlight: false,
    bootstrapGeneration: 0,
    bootstrapAttempts: 0,
    bootstrapComplete: false,
    entryUnavailable: false,
    edgeEntry: null,
    runtimeVersion: "",
    launcherPositioned: false,
    launcherCleanup: null
  };

  var SEC_TAB_SPECS = [
    ["rescue", "救援"],
    ["backup", "备份/恢复"],
    ["status", "状态/诊断"],
    ["help", "使用说明"],
    ["bubble", "气泡设置"]
  ];
  var SEC_TAB_MAP = { rescue: true, backup: true, status: true, help: true, bubble: true };

  function pageState() {
    try {
      var shared = window.__DSHM_PAGE_STATE__;
      if (shared && typeof shared.get === "function") return shared.get();
    } catch (error) {
      // fallthrough
    }
    return "unknown";
  }

  function isFailurePage() {
    return pageState() === "failure";
  }

  function rescueEntryActive() {
    try {
      return window.__DSHM_BOOT_RESCUE_ACTIVE__ === true;
    } catch (error) {
      return false;
    }
  }

  function request(method, path, body, timeoutMs) {
    var init = {
      method: method,
      cache: "no-store",
      credentials: "same-origin",
      headers: { "accept": "application/json" }
    };
    if (body !== undefined && body !== null) {
      init.headers["content-type"] = "application/json";
      init.body = JSON.stringify(body);
    }
    var controller = null;
    var timer = null;
    var healthDeadline = null;
    var limit = typeof timeoutMs === "number" && timeoutMs > 0 ? timeoutMs : HEALTH_TIMEOUT_MS * 3;
    function clearTimer() {
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
    }
    try {
      if (typeof AbortController === "function") {
        controller = new AbortController();
        init.signal = controller.signal;
        if (path !== "/health") {
          timer = setTimeout(function () {
            timer = null;
            try { controller.abort(); } catch (_) { /* ignore */ }
          }, limit);
        }
      }
    } catch (_) {
      controller = null;
    }
    if (path === "/health") {
      healthDeadline = new Promise(function (_, reject) {
        timer = setTimeout(function () {
          timer = null;
          var timeout = new Error("健康探测超时");
          timeout.code = "HEALTH_TIMEOUT";
          reject(timeout);
          if (controller) try { controller.abort(); } catch (_) { /* ignore */ }
        }, limit);
      });
    }
    var fetchResult;
    try { fetchResult = fetch(API + path, init); }
    catch (error) { fetchResult = Promise.reject(error); }
    var pending = fetchResult.then(function (response) {
      return response.text().then(function (text) {
        var payload = null;
        try { payload = text ? JSON.parse(text) : null; } catch (_) { payload = null; }
        if (!response.ok) {
          var error = new Error(payload && payload.error ? payload.error : "HTTP " + response.status);
          error.code = payload && payload.code ? payload.code : "HTTP_" + response.status;
          error.status = response.status;
          error.payload = payload;
          error.job = payload && payload.job ? payload.job : null;
          throw error;
        }
        if (!text || payload === null) {
          var protocolError = new Error("服务返回无法解析的数据");
          protocolError.code = "INVALID_RESPONSE";
          protocolError.status = response.status;
          throw protocolError;
        }
        return payload;
      });
    });
    if (healthDeadline) pending = Promise.race([pending, healthDeadline]);
    return pending.then(function (value) {
      clearTimer();
      return value;
    }, function (error) {
      clearTimer();
      // 中止只表示“结果未知”，绝不能映射成容量超限/备份损坏/HASH 不匹配。
      if (error && (error.name === "AbortError" || error.code === "ABORT_ERR")) {
        var aborted = new Error("请求已中止：结果未知（Host 可能仍在处理；不代表备份损坏）");
        aborted.code = "REQUEST_ABORTED";
        aborted.status = 0;
        throw aborted;
      }
      throw error;
    });
  }

  function setStatus(text, tone) {
    model.status = String(text || "");
    model.tone = tone || "";
    renderStatusOnly();
  }

  function renderStatusOnly() {
    try {
      var node = document.querySelector("[" + PANEL_ATTR + '="status"]');
      if (!node) return;
      node.textContent = model.status;
      node.className = "dshm-sec-status" + (model.tone ? " dshm-sec-status-" + model.tone : "");
    } catch (error) {
      // ignore
    }
  }

  function el(tag, className, text) {
    var node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined && text !== null) node.textContent = String(text);
    return node;
  }

  function nodeInside(parent, node) {
    try {
      var current = node;
      while (current) {
        if (current === parent) return true;
        current = current.parentNode;
      }
    } catch (error) {
      // ignore
    }
    return false;
  }

  function button(label, options) {
    var opts = options || {};
    var node = el("button", "dshm-sec-btn" + (opts.primary ? " dshm-sec-btn-primary" : "") + (opts.danger ? " dshm-sec-btn-danger" : ""), label);
    node.type = "button";
    node.disabled = opts.disabled === true;
    if (opts.title) node.title = String(opts.title);
    if (typeof opts.onClick === "function" && opts.disabled !== true) {
      node.addEventListener("click", function () {
        try { opts.onClick(); } catch (error) { setStatus("操作异常：" + errorMessage(error), "error"); }
      });
    }
    return node;
  }

  function errorMessage(error) {
    try {
      return error && error.message ? String(error.message) : String(error);
    } catch (_) {
      return "未知错误";
    }
  }

  function ensureStyle() {
    try {
      if (document.querySelector("style[" + STYLE_ATTR + "]")) return;
      var style = document.createElement("style");
      style.setAttribute(STYLE_ATTR, "1");
      style.textContent = [
        ".dshm-sec-launcher{position:fixed;right:18px;bottom:18px;z-index:2147483000;border:1px solid rgba(0,0,0,.18);border-radius:999px;background:#1d232b;color:#fff;font:600 13px/1 system-ui,sans-serif;padding:11px 16px;box-shadow:0 6px 18px rgba(0,0,0,.22);cursor:pointer;touch-action:none;user-select:none;-webkit-user-select:none}",
        ".dshm-sec-launcher:focus-visible{outline:3px solid #2f6fed;outline-offset:3px}",
        ".dshm-sec-launcher-dragging{cursor:grabbing;opacity:.92}",
        ".dshm-sec-overlay{position:fixed;inset:0;z-index:2147483001;background:rgba(15,20,26,.42);display:flex;align-items:stretch;justify-content:flex-end;padding:0}",
        ".dshm-sec-panel{width:min(480px,100vw);max-width:100vw;min-width:0;height:100%;max-height:none;box-sizing:border-box;display:flex;flex-direction:column;background:#fbfcfd;color:#1d232b;border-left:1px solid rgba(0,0,0,.14);box-shadow:-18px 0 48px rgba(0,0,0,.22);overflow:hidden;text-size-adjust:100%;-webkit-text-size-adjust:100%}",
        ".dshm-sec-head{display:flex;align-items:center;gap:10px;padding:12px 14px;border-bottom:1px solid rgba(0,0,0,.08);background:#fff;min-width:0}",
        ".dshm-sec-title{font:700 14px/1.3 system-ui,sans-serif;flex:1}",
        ".dshm-sec-title-row{display:flex;align-items:center;gap:8px}",
        ".dshm-sec-title-row>div:first-child{flex:1;font:700 15px/1.3 'HarmonyOS Sans',system-ui,sans-serif}",
        ".dshm-sec-sub{font:11px/1.4 ui-monospace,Menlo,Consolas,monospace;color:#6b7682}",
        ".dshm-sec-close{border:0;background:transparent;font-size:18px;line-height:1;cursor:pointer;color:#6b7682}",
        ".dshm-sec-tabs{display:flex;flex-wrap:nowrap;gap:6px;padding:8px 12px;border-bottom:1px solid rgba(0,0,0,.08);background:#fff;overflow-x:auto;overflow-y:hidden;scrollbar-width:thin;scrollbar-color:#b9c4d0 transparent;min-width:0;max-width:100%;box-sizing:border-box;flex:0 0 auto;position:relative;touch-action:pan-x pan-y;overscroll-behavior-x:contain;-webkit-overflow-scrolling:touch}",
        ".dshm-sec-tabs::-webkit-scrollbar{height:6px}",
        ".dshm-sec-tabs::-webkit-scrollbar-thumb{background:#b9c4d0;border-radius:999px}",
        ".dshm-sec-tabs::-webkit-scrollbar-track{background:transparent}",
        ".dshm-sec-tab{flex:0 0 auto;min-width:max-content;box-sizing:border-box;display:inline-flex;align-items:center;justify-content:center;min-height:32px;border:1px solid rgba(0,0,0,.12);background:#f2f4f7;border-radius:999px;padding:6px 12px;font-weight:600;font-size:12px;font-family:'HarmonyOS Sans',system-ui,sans-serif;line-height:1.2;cursor:pointer;color:#33404d;white-space:nowrap;text-size-adjust:100%;-webkit-text-size-adjust:100%}",
        ".dshm-sec-tab.active{background:#1d232b;color:#fff;border-color:#1d232b}",
        ".dshm-sec-tab:focus-visible{outline:2px solid #2f6fed;outline-offset:2px}",
        ".dshm-sec-auto-entry{flex:0 0 auto;min-width:max-content;}",
        ".dshm-sec-auto-view-top{display:flex;flex-wrap:wrap;align-items:center;gap:8px 10px;margin:0 0 10px}",
        ".dshm-sec-auto-view-back{flex:0 0 auto}",
        ".dshm-sec-auto-view-top .dshm-sec-sub{flex:1 1 170px;min-width:0;line-height:1.5}",
        ".dshm-sec-kind-guide{min-width:0;box-sizing:border-box}",
        ".dshm-sec-kind-list{list-style:none;margin:6px 0 8px;padding:0;display:flex;flex-direction:column;gap:6px;min-width:0}",
        ".dshm-sec-kind-item{display:block;min-width:0;padding:7px 8px;border:1px solid rgba(0,0,0,.08);border-radius:8px;background:#f8fafc;overflow-wrap:anywhere;word-break:break-word}",
        ".dshm-sec-kind-label{display:block;font:700 11.5px/1.45 'HarmonyOS Sans',system-ui,sans-serif;color:#1d232b;overflow-wrap:anywhere;word-break:break-word}",
        ".dshm-sec-kind-desc{display:block;margin-top:2px;font:400 11.5px/1.55 'HarmonyOS Sans',system-ui,sans-serif;color:#33404d;overflow-wrap:anywhere;word-break:break-word}",
        ".dshm-sec-kind-cleanup{margin-top:6px;padding:7px 8px;border:1px dashed rgba(0,0,0,.14);border-radius:8px;background:#fbfcfd;min-width:0;overflow-wrap:anywhere;word-break:break-word}",
        ".dshm-sec-kind-tag{font-weight:600;color:#33404d}",
        "@media(max-width:380px){.dshm-sec-tabs{gap:4px;padding:7px 8px}.dshm-sec-tab{padding:5px 9px;min-height:29px;font-size:11px}}",
        ".dshm-sec-task-area{flex:0 0 auto;padding:0 14px;background:#fbfcfd}",
        ".dshm-sec-swatches{display:flex;flex-wrap:wrap;gap:7px;margin:2px 0 4px}",
        ".dshm-sec-swatch{width:30px;height:30px;padding:0;border:2px solid transparent;border-radius:8px;box-shadow:inset 0 0 0 1px rgba(0,0,0,.14);cursor:pointer;touch-action:manipulation}",
        ".dshm-sec-swatch[aria-pressed='true']{border-color:#2f6fed;box-shadow:0 0 0 2px rgba(47,111,237,.32),inset 0 0 0 1px rgba(0,0,0,.14)}",
        ".dshm-sec-swatch:focus-visible{outline:2px solid #2f6fed;outline-offset:2px}",
        ".dshm-sec-hex{flex:0 1 120px;min-width:100px;height:34px;padding:0 9px;border:1px solid rgba(0,0,0,.16);border-radius:8px;background:#fff;color:#1d232b;font:12px/1.4 ui-monospace,Menlo,Consolas,monospace}",
        ".dshm-sec-hex:focus{outline:2px solid #2f6fed;outline-offset:1px}",
        ".dshm-sec-error{flex:1 1 100%;color:#8a1f11;font:11.5px/1.4 'HarmonyOS Sans',system-ui,sans-serif}",
        ".dshm-sec-file{position:absolute;width:1px;height:1px;padding:0;margin:-1px;overflow:hidden;clip:rect(0 0 0 0);white-space:nowrap;border:0}",
        ".dshm-sec-image-name{flex:1 1 100%;color:#56616d;font:11px/1.5 ui-monospace,Menlo,Consolas,monospace;word-break:break-all}",
        ".dshm-sec-range{flex:1;min-width:160px;accent-color:#2f6fed}",
        ".dshm-sec-scale{min-width:44px;text-align:right;font:600 12px/1.4 ui-monospace,Menlo,Consolas,monospace;color:#1d232b}",
        ".dshm-sec-body{flex:1 1 auto;min-height:0;padding:12px 14px;overflow-y:auto;overflow-x:hidden;min-width:0;max-width:100%;box-sizing:border-box;font:12px/1.55 system-ui,sans-serif;-webkit-overflow-scrolling:touch;overscroll-behavior:contain;touch-action:auto}",
        ".dshm-sec-note{padding:9px 10px;border-radius:10px;background:#fff7e6;border:1px solid #f3d19e;color:#6b4a09;margin:0 0 10px;font-size:12px}",
        ".dshm-sec-note-error{background:#fff1f0;border-color:#ffb3a7;color:#8a1f11}",
        ".dshm-sec-note-ok{background:#f0f9f2;border-color:#b7e1c1;color:#1f5f33}",
        ".dshm-sec-card{border:1px solid rgba(0,0,0,.1);border-radius:12px;padding:10px 12px;margin-bottom:10px;background:#fff}",
        ".dshm-sec-section-title{display:flex;align-items:center;gap:7px;margin:4px 0 8px;font:700 12px/1.3 'HarmonyOS Sans',system-ui,sans-serif;color:#1d232b}",
        ".dshm-sec-badge{display:inline-flex;align-items:center;gap:4px;padding:2px 8px;border:1px solid #b7e1c1;border-radius:999px;background:#f0f9f2;color:#1f5f33;font:600 10.5px/1.5 'HarmonyOS Sans',system-ui,sans-serif;white-space:nowrap}",
        ".dshm-sec-badge-emergency{border-color:#ffb3a7;background:#fff1f0;color:#8a1f11}",
        ".dshm-sec-badge-normal{border-color:#b7e1c1;background:#f0f9f2;color:#1f5f33}",
        ".dshm-sec-emergency-banner{margin:0 0 10px;padding:11px 12px;border:1px solid #ffb3a7;border-left:4px solid #c34a4a;border-radius:10px;background:#fff1f0;color:#8a1f11}",
        ".dshm-sec-emergency-banner strong{display:block;font-size:12.5px}",
        ".dshm-sec-emergency-banner span{display:block;margin-top:3px;font-size:11.5px;line-height:1.5}",
        ".dshm-sec-help{border:1px solid rgba(0,0,0,.12);border-radius:12px;background:#fff;margin-bottom:10px;overflow:hidden}",
        ".dshm-sec-help>summary{display:flex;align-items:center;gap:8px;list-style:none;cursor:pointer;padding:11px 12px;background:#f2f6fb;border-left:4px solid #1d232b;font:700 12.5px/1.3 'HarmonyOS Sans',system-ui,sans-serif;color:#1d232b}",
        ".dshm-sec-help>summary::-webkit-details-marker{display:none}",
        ".dshm-sec-help>summary:before{content:'?';display:inline-flex;align-items:center;justify-content:center;width:18px;height:18px;flex:0 0 auto;border-radius:50%;background:#1d232b;color:#fff;font:700 11px/1 'HarmonyOS Sans',system-ui,sans-serif}",
        ".dshm-sec-help[open]>summary{border-bottom:1px solid rgba(0,0,0,.1)}",
        ".dshm-sec-help-body{padding:10px 13px 12px;font:12px/1.65 'HarmonyOS Sans',system-ui,sans-serif;color:#33404d}",
        ".dshm-sec-help-body h4{margin:11px 0 3px;font:700 12px/1.4 'HarmonyOS Sans',system-ui,sans-serif;color:#1d232b}",
        ".dshm-sec-help-body h4:first-child{margin-top:0}",
        ".dshm-sec-help-body p{margin:3px 0}",
        ".dshm-sec-help-body ol,.dshm-sec-help-body ul{margin:4px 0;padding-left:19px}",
        ".dshm-sec-help-body li{margin:2px 0}",
        ".dshm-sec-hint{color:#6b7682}",
        ".dshm-sec-details{margin-top:8px;border:1px solid rgba(0,0,0,.1);border-radius:8px;background:#f8fafc;overflow:hidden}",
        ".dshm-sec-details>summary{cursor:pointer;padding:7px 9px;font:600 11.5px/1.4 'HarmonyOS Sans',system-ui,sans-serif;color:#33404d;list-style:none}",
        ".dshm-sec-details>summary::-webkit-details-marker{display:none}",
        ".dshm-sec-details>summary:before{content:'▸ ';color:#6b7682}",
        ".dshm-sec-details[open]>summary:before{content:'▾ '}",
        ".dshm-sec-details-body{padding:0 9px 9px}",
        ".dshm-sec-collapse{margin:6px 0;border:1px solid rgba(0,0,0,.1);border-radius:8px;background:#f8fafc;overflow:hidden;min-width:0}",
        ".dshm-sec-collapse-head{display:flex;width:100%;align-items:center;justify-content:space-between;gap:8px;box-sizing:border-box;border:0;background:transparent;padding:7px 9px;font:600 11.5px/1.4 'HarmonyOS Sans',system-ui,sans-serif;color:#33404d;text-align:left;cursor:pointer;min-width:0}",
        ".dshm-sec-collapse-body{padding:0 9px 8px;min-width:0}",
        ".dshm-sec-collapse-body[hidden]{display:none}",
        ".dshm-sec-chain{margin:8px 0;padding:7px 8px;border:1px solid rgba(0,0,0,.12);border-radius:10px;background:#fff;min-width:0}",
        ".dshm-sec-chain-head{display:flex;flex-wrap:wrap;align-items:center;gap:6px 8px;min-width:0}",
        ".dshm-sec-chain-title{flex:1 1 160px;min-width:0;font:700 12px/1.4 'HarmonyOS Sans',system-ui,sans-serif;color:#1d232b;overflow-wrap:anywhere;word-break:break-word}",
        ".dshm-sec-chain-meta{flex:1 1 100%;min-width:0;font:11px/1.5 ui-monospace,Menlo,Consolas,monospace;color:#56616d;overflow-wrap:anywhere;word-break:break-word}",
        ".dshm-sec-chain-points{display:flex;flex-direction:column;gap:2px;min-width:0;margin-top:4px}",
        ".dshm-sec-chain-points[hidden]{display:none}",
        ".dshm-sec-chain .dshm-sec-item{display:flex;flex-wrap:wrap;gap:6px;align-items:flex-start;min-width:0}",
        ".dshm-sec-chain .dshm-sec-item>div:first-child{flex:1 1 180px;min-width:0;overflow-wrap:anywhere;word-break:break-word}",
        ".dshm-sec-chain-actions{display:flex;flex-wrap:wrap;gap:6px;margin-top:6px}",
        ".dshm-sec-confirm{margin:6px 0;padding:7px 8px;border:1px solid #f3d19e;border-radius:8px;background:#fff7e6;color:#6b4a09;font-size:11.5px;line-height:1.5;overflow-wrap:anywhere;word-break:break-word}",
        ".dshm-sec-task-history{margin-top:6px}",
        ".dshm-sec-history-item{padding:5px 0;border-top:1px solid rgba(0,0,0,.08);font-size:11px;line-height:1.5;color:#56616d;overflow-wrap:anywhere;word-break:break-word}",
        ".dshm-sec-job-phase-finalizing{color:#8a5a00}",
        ".dshm-sec-pre{margin:6px 0 0;padding:8px;border-radius:7px;background:#eef2f6;color:#33404d;font:11px/1.55 ui-monospace,Menlo,Consolas,monospace;white-space:pre-wrap;word-break:break-word;max-height:280px;overflow:auto}",
        ".dshm-sec-field{display:flex;align-items:center;gap:8px;flex-wrap:wrap;margin:8px 0}",
        ".dshm-sec-field>label{min-width:80px;font-weight:600}",
        ".dshm-sec-input{flex:1;min-width:130px;height:34px;padding:0 9px;border:1px solid rgba(0,0,0,.16);border-radius:8px;background:#fff;color:#1d232b;font:12px/1.4 'HarmonyOS Sans',system-ui,sans-serif}",
        ".dshm-sec-input:focus{outline:2px solid #1d232b;outline-offset:1px}",
        ".dshm-sec-bubble-preview{display:inline-flex;align-items:center;justify-content:center;min-width:88px;min-height:36px;padding:9px 15px;border-radius:999px;border:1px solid rgba(0,0,0,.18);font:600 12.5px/1 'HarmonyOS Sans',system-ui,sans-serif;box-shadow:0 6px 18px rgba(0,0,0,.18)}",
        ".dshm-sec-switch{display:inline-flex;align-items:center;gap:8px;font-weight:600}",
        ".dshm-sec-nav-entry{display:flex;align-items:center;gap:8px;width:100%;min-height:36px;margin-top:2px;padding:0 12px;border:0;border-radius:8px;background:transparent;color:var(--dsw-alias-label-primary,#1d232b);font:600 13px/1.2 'HarmonyOS Sans',system-ui,sans-serif;cursor:pointer;text-align:left;box-sizing:border-box}",
        ".dshm-sec-nav-entry:hover{background:var(--dsw-alias-interactive-bg-secondary-hover,rgba(0,0,0,.06))}",
        ".dshm-sec-nav-entry:focus-visible{outline:2px solid var(--dsw-alias-brand-primary,#1d232b);outline-offset:2px}",
        ".dshm-sec-nav-entry .dshm-sec-nav-icon{display:inline-flex;align-items:center;justify-content:center;width:18px;height:18px;flex:0 0 auto}",
        ".dshm-sec-nav-entry .dshm-sec-nav-label{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}",
        ".dshm-sec-nav-entry.dshm-sec-nav-narrow{justify-content:center;padding:0;margin-top:4px}",
        ".dshm-sec-nav-entry.dshm-sec-nav-narrow .dshm-sec-nav-label{display:none}",
        ".dshm-sec-edge-entry{position:fixed;right:0;top:42%;z-index:2147482998;writing-mode:vertical-rl;text-orientation:upright;letter-spacing:.12em;padding:12px 7px;border:1px solid rgba(0,0,0,.18);border-right:0;border-radius:10px 0 0 10px;background:#1d232b;color:#fff;font:600 12px/1 'HarmonyOS Sans',system-ui,sans-serif;box-shadow:0 6px 18px rgba(0,0,0,.22);cursor:pointer}",
        "@media(max-width:560px){.dshm-sec-panel{width:100%;border-left:0}}",
        ".dshm-sec-row{display:flex;gap:8px;flex-wrap:wrap;align-items:center;margin:6px 0}",
        ".dshm-sec-btn{border:1px solid rgba(0,0,0,.16);background:#fff;border-radius:8px;padding:7px 11px;font:600 12px system-ui,sans-serif;cursor:pointer;color:#26313c}",
        ".dshm-sec-btn:disabled{opacity:.45;cursor:not-allowed}",
        ".dshm-sec-btn-primary{background:#1d232b;color:#fff;border-color:#1d232b}",
        ".dshm-sec-btn-danger{background:#fff1f0;color:#8a1f11;border-color:#ffb3a7}",
        ".dshm-sec-list{margin:0;padding:0;list-style:none;max-height:220px;overflow:auto}",
        ".dshm-sec-item{display:flex;flex-wrap:wrap;gap:6px 8px;align-items:flex-start;padding:7px 6px;border-radius:8px;min-width:0}",
        ".dshm-sec-item>div:first-child{flex:1 1 180px;min-width:0;overflow-wrap:anywhere;word-break:break-word}",
        ".dshm-sec-item:nth-child(odd){background:#f6f8fa}",
        ".dshm-sec-mono{font:11px/1.5 ui-monospace,Menlo,Consolas,monospace;color:#56616d;word-break:break-all}",
        ".dshm-sec-status{min-height:18px;margin-top:8px;font:11px/1.5 ui-monospace,Menlo,Consolas,monospace;color:#56616d;white-space:pre-wrap}",
        ".dshm-sec-status-error{color:#8a1f11}",".dshm-sec-status-ok{color:#1f5f33}",
        ".dshm-sec-checkbox{margin-top:2px}",
        ".dshm-sec-selectable{cursor:pointer;transition:background .15s ease,border-color .15s ease}.dshm-sec-selectable:hover{background:#eef3f8}.dshm-sec-selectable:active{background:#e4ebf2}.dshm-sec-selectable:focus-visible{outline:2px solid #1d232b;outline-offset:2px}.dshm-sec-selectable.dshm-sec-selected{background:#e8f0f8;border:1px solid #8fb4d6}.dshm-sec-selectable[aria-disabled='true']{cursor:not-allowed;opacity:.55}",
        ".dbk-job{margin:10px 0;padding:11px 12px;border:1px solid rgba(0,0,0,.12);border-radius:12px;background:#fff}",
        ".dbk-job-title{display:flex;align-items:center;justify-content:space-between;gap:8px;font:700 12px system-ui,sans-serif}.dbk-job-phase{color:#6b7682;font:500 11px system-ui,sans-serif;white-space:nowrap}",
        ".dbk-bar{height:7px;margin-top:8px;overflow:hidden;border-radius:999px;background:#e6eaef}.dbk-bar-inner{height:100%;width:0;border-radius:inherit;background:#1d232b;transition:width .2s ease}",
        ".dbk-bar.dbk-indeterminate .dbk-bar-inner{width:35%!important;animation:dbk-indeterminate 1.15s ease-in-out infinite}",
        ".dbk-job-message{margin-top:7px;color:#56616d;font:11.5px/1.5 system-ui,sans-serif;word-break:break-word}.dbk-job-result{margin-top:7px;padding-top:7px;border-top:1px solid #e6eaef;color:#26313c;font:11.5px/1.55 system-ui,sans-serif;word-break:break-word}.dbk-job-error{color:#8a1f11}",
        ".dbk-job-meta{margin-top:6px;color:#56616d;font:400 11px/1.5 system-ui,sans-serif;white-space:normal;word-break:break-word;overflow-wrap:anywhere;-webkit-text-size-adjust:100%;text-size-adjust:100%}",
        ".dshm-plugin-risk-banner{margin:10px 0;padding:12px 13px;border:2px solid #a31212;border-left:8px solid #a31212;border-radius:10px;background:#fff1f1;color:#5c0d0d;box-shadow:0 0 0 1px rgba(163,18,18,.12);overflow-wrap:anywhere;word-break:break-word;-webkit-text-size-adjust:100%;text-size-adjust:100%}",
        ".dshm-plugin-risk-title{font-size:14px;font-weight:800;line-height:1.4;color:#8a0b0b}",
        ".dshm-plugin-risk-sub{margin-top:5px;font-size:11.5px;line-height:1.55;color:#6b1414;font-weight:600}",
        ".dshm-plugin-risk-item{margin-top:9px;padding:9px 10px;border:1px solid #d77a7a;border-radius:8px;background:#fff;color:#3d0b0b}",
        ".dshm-plugin-risk-name{font-size:12px;font-weight:700;line-height:1.45;overflow-wrap:anywhere;word-break:break-word}",
        ".dshm-plugin-risk-line{margin-top:4px;font-size:11px;line-height:1.55;color:#4a1111;overflow-wrap:anywhere;word-break:break-word}",
        ".dshm-plugin-risk-ack{display:flex;align-items:flex-start;gap:7px;margin-top:10px;padding:8px 9px;border-radius:8px;background:#ffe0e0;color:#5c0d0d;font-size:11.5px;line-height:1.5;font-weight:700}",
        ".dshm-plugin-risk-ack input{margin-top:2px;flex:0 0 auto}",
        ".dshm-plugin-risk-safe{margin:8px 0;padding:9px 11px;border:1px solid #b8d7c0;border-radius:9px;background:#f1f9f3;color:#1f4d2e;font-size:11.5px;line-height:1.55;overflow-wrap:anywhere;word-break:break-word}",
        ".dshm-plugin-legacy-notice{margin-top:7px;padding:8px 9px;border:1px dashed #b7791f;border-radius:8px;background:#fff8e6;color:#6b4500;font-size:11px;line-height:1.55;overflow-wrap:anywhere;word-break:break-word}",
        "@keyframes dbk-indeterminate{0%{transform:translateX(-110%)}50%{transform:translateX(140%)}100%{transform:translateX(-110%)}}",
        "@media(prefers-reduced-motion:reduce){.dbk-bar.dbk-indeterminate .dbk-bar-inner{animation:none;width:100%!important;opacity:.55}}"
      ].join("\n");
      document.head.appendChild(style);
    } catch (error) {
      // ignore
    }
  }

  function normalizeRuntimeVersion(payload) {
    try {
      if (!payload || typeof payload !== "object" || payload.ok !== true) return "";
      var value = payload.version;
      if (typeof value !== "string") return "";
      value = value.trim();
      if (value.length === 0 || value.length > 120) return "";
      return value;
    } catch (error) {
      return "";
    }
  }

  function renderRuntimeVersion() {
    try {
      var node = model.panel && model.panel.versionNode;
      if (node) node.textContent = "运行版本：" + (model.runtimeVersion || "未知");
    } catch (error) {
      // ignore
    }
  }

  function setRuntimeVersion(value) {
    model.runtimeVersion = typeof value === "string" ? value : "";
    renderRuntimeVersion();
  }

  function launcherVisible() {
    return model.launcher && model.launcher.parentNode;
  }

  function viewportSize() {
    var width = window.innerWidth || (document.documentElement && document.documentElement.clientWidth) || 0;
    var height = window.innerHeight || (document.documentElement && document.documentElement.clientHeight) || 0;
    return { width: width, height: height };
  }

  function clampLauncherPosition(left, top, width, height) {
    var viewport = viewportSize();
    var maxLeft = Math.max(0, viewport.width - width);
    var maxTop = Math.max(0, viewport.height - height);
    return {
      left: Math.min(Math.max(0, left), maxLeft),
      top: Math.min(Math.max(0, top), maxTop)
    };
  }

  function setLauncherPosition(node, left, top) {
    node.style.left = Math.round(left) + "px";
    node.style.top = Math.round(top) + "px";
    node.style.right = "auto";
    node.style.bottom = "auto";
    model.launcherPositioned = true;
  }

  function clampCurrentLauncher() {
    try {
      if (!model.launcher || !model.launcherPositioned) return;
      var rect = model.launcher.getBoundingClientRect();
      var position = clampLauncherPosition(rect.left, rect.top, rect.width, rect.height);
      setLauncherPosition(model.launcher, position.left, position.top);
    } catch (error) {
      // ignore
    }
  }

  // 气泡外观只写行内样式/文本，不改变点击行为、拖拽和入口逻辑。
  function bubbleScale() {
    var value = Number(uiPrefs.scale);
    if (!isFinite(value)) value = DEFAULT_BUBBLE_SCALE;
    if (value < BUBBLE_SCALE_MIN) value = BUBBLE_SCALE_MIN;
    if (value > BUBBLE_SCALE_MAX) value = BUBBLE_SCALE_MAX;
    return value / 100;
  }

  function applyLauncherAppearance(node) {
    if (!node) return;
    try {
      var scale = bubbleScale();
      node.style.boxSizing = "border-box";
      node.style.overflow = "hidden";
      node.setAttribute("aria-label", uiPrefs.text);
      node.title = uiPrefs.text;
      if (model.image) {
        // 图片模式：透明、无相框、等比 contain；不叠加文字。
        node.textContent = "";
        node.style.color = "transparent";
        node.style.background = "transparent";
        node.style.backgroundImage = 'url("' + model.image.url + '")';
        node.style.backgroundSize = "contain";
        node.style.backgroundPosition = "center";
        node.style.backgroundRepeat = "no-repeat";
        node.style.backgroundOrigin = "border-box";
        node.style.backgroundClip = "border-box";
        node.style.border = "0";
        node.style.borderRadius = "0";
        node.style.boxShadow = "none";
        node.style.backdropFilter = "none";
        node.style.filter = "none";
        node.style.overflow = "visible";
        node.style.minWidth = "0";
        node.style.minHeight = "0";
        node.style.width = Math.round(48 * scale) + "px";
        node.style.height = Math.round(48 * scale) + "px";
        node.style.padding = "0";
        node.style.fontSize = "0";
        node.style.lineHeight = "0";
      } else {
        node.textContent = uiPrefs.text;
        node.style.backgroundImage = "none";
        node.style.background = uiPrefs.bg;
        node.style.color = uiPrefs.fg;
        node.style.width = "";
        node.style.height = "";
        node.style.minWidth = "";
        node.style.minHeight = Math.round(36 * scale) + "px";
        node.style.padding = Math.round(11 * scale) + "px " + Math.round(16 * scale) + "px";
        node.style.fontSize = Math.round(13 * scale * 10) / 10 + "px";
        node.style.lineHeight = "1";
        node.style.borderRadius = "999px";
        node.style.border = "1px solid rgba(0,0,0,.18)";
        node.style.boxShadow = "";
        node.style.backdropFilter = "";
        node.style.filter = "";
        node.style.backgroundOrigin = "";
        node.style.backgroundClip = "";
        node.style.overflow = "";
      }
    } catch (error) {
      // ignore
    }
  }

  function setLauncherHidden(hidden) {
    uiPrefs.hideBubble = hidden === true;
    markUiPrefsChanged("hideBubble");
    if (uiPrefs.hideBubble) {
      removeLauncher();
      removeEdgeEntry();
    } else {
      showLauncher();
    }
    ensureSidebarEntry();
    renderBubbleSettingsOnly();
  }

  function showLauncher() {
    try {
      if (!canMountNormalEntries()) return;
      if (uiPrefs.hideBubble === true) return;
      if (launcherVisible()) return;
      ensureStyle();
      var node = el("button", "dshm-sec-launcher", uiPrefs.text);
      node.type = "button";
      node.setAttribute("data-dshm-security-launcher", "1");
      applyLauncherAppearance(node);
      var suppressClick = false;
      var activePointer = null;

      function onViewportChange() {
        clampCurrentLauncher();
      }

      function releasePointerCapture(pointerId) {
        try {
          if (node.hasPointerCapture && node.hasPointerCapture(pointerId)) node.releasePointerCapture(pointerId);
        } catch (error) {
          // ignore
        }
      }

      function finishPointer(event) {
        if (!activePointer || !event || event.pointerId !== activePointer.pointerId) return;
        var moved = activePointer.moved;
        activePointer = null;
        releasePointerCapture(event.pointerId);
        try { node.classList.remove("dshm-sec-launcher-dragging"); } catch (error) { /* ignore */ }
        if (moved) suppressClick = true;
      }

      node.addEventListener("click", function (event) {
        if (suppressClick && event && event.detail > 0) {
          suppressClick = false;
          return;
        }
        suppressClick = false;
        openPanel({ mode: "bubble" });
      });

      node.addEventListener("pointerdown", function (event) {
        try {
          if (activePointer) return;
          if (!event.isPrimary) return;
          if (event.pointerType === "mouse" && event.button !== 0) return;
          suppressClick = false;
          var rect = node.getBoundingClientRect();
          activePointer = {
            pointerId: event.pointerId,
            startX: event.clientX,
            startY: event.clientY,
            startLeft: rect.left,
            startTop: rect.top,
            moved: false
          };
          if (node.setPointerCapture) node.setPointerCapture(event.pointerId);
        } catch (error) {
          activePointer = null;
        }
      });

      node.addEventListener("pointermove", function (event) {
        try {
          if (!activePointer || event.pointerId !== activePointer.pointerId) return;
          var dx = event.clientX - activePointer.startX;
          var dy = event.clientY - activePointer.startY;
          if (!activePointer.moved && (dx * dx + dy * dy) < (LAUNCHER_DRAG_THRESHOLD * LAUNCHER_DRAG_THRESHOLD)) return;
          if (!activePointer.moved) {
            activePointer.moved = true;
            node.classList.add("dshm-sec-launcher-dragging");
          }
          var position = clampLauncherPosition(activePointer.startLeft + dx, activePointer.startTop + dy, node.offsetWidth, node.offsetHeight);
          setLauncherPosition(node, position.left, position.top);
          if (event.cancelable) event.preventDefault();
        } catch (error) {
          // ignore
        }
      });

      node.addEventListener("pointerup", finishPointer);
      node.addEventListener("pointercancel", function (event) {
        try {
          if (activePointer && event && event.pointerId === activePointer.pointerId) {
            suppressClick = true;
            finishPointer(event);
          }
        } catch (error) {
          // ignore
        }
      });
      node.addEventListener("lostpointercapture", function (event) {
        try {
          if (activePointer && event && event.pointerId === activePointer.pointerId) finishPointer(event);
        } catch (error) {
          // ignore
        }
      });

      window.addEventListener("resize", onViewportChange);
      window.addEventListener("orientationchange", onViewportChange);
      model.launcherCleanup = function () {
        try {
          if (activePointer) {
            releasePointerCapture(activePointer.pointerId);
            activePointer = null;
          }
          node.classList.remove("dshm-sec-launcher-dragging");
        } catch (error) {
          // ignore
        }
        try { window.removeEventListener("resize", onViewportChange); } catch (error) { /* ignore */ }
        try { window.removeEventListener("orientationchange", onViewportChange); } catch (error) { /* ignore */ }
      };
      document.body.appendChild(node);
      model.launcher = node;
      model.launcherPositioned = false;
    } catch (error) {
      // ignore
    }
  }

  function openPanel(options) {
    var opts = options || {};
    try {
      var wasOpen = model.open === true;
      var wasEmergency = model.emergency === true;
      // 每次显式打开/切换入口都从普通视图开始；自动备份由入口重新进入。
      model.autoView = false;
      model.emergencyArmed = false;
      if (opts.mode === "sidebar") model.entryMode = "sidebar";
      else if (opts.mode === "bubble") model.entryMode = "bubble";
      // 真实异常（失败页/救援已挂载）或多入口显式要求时进入紧急救援态。
      model.emergency = opts.emergency === true || isFailurePage() || rescueEntryActive();
      if (!wasOpen) {
        // 正常态默认进入“状态/诊断”，真实紧急态默认进入“救援”。
        model.tab = model.emergency ? "rescue" : "status";
        model.helpOpen = opts.openHelp === true;
        // 紧急说明只在“首次进入紧急态”自动展开一次；之后由用户手动控制。
        model.helpAutoOpenPending = model.emergency === true;
        // 重新打开面板视为进入新视图：即使标签与上次相同也从顶部开始。
        model.renderedTab = "";
        model.renderedPreviewView = false;
        model.renderedEmergency = false;
        model.renderedAutoView = false;
      }
      if (opts.section === "backup") model.tab = "backup";
      else if (opts.section === "status") model.tab = "status";
      else if (opts.section === "help") model.tab = "help";
      else if (opts.section === "bubble") model.tab = "bubble";
      else if (opts.section === "rescue") model.tab = "rescue";
      else if (opts.section === "auto") { model.tab = "backup"; model.autoView = true; }
      model.focusSection = typeof opts.section === "string" ? opts.section : "";
      if (model.focusSection) model.renderedTab = "";
      ensureStyle();
      if (!model.panel) buildPanel();
      if (!model.open) {
        model.open = true;
        document.body.appendChild(model.panel.overlay);
      }
      if (!wasOpen && !model.emergency && !model.backupFullReady) refreshInitialPanelState();
      else {
        renderPanel();
        if (!model.stateLoading || wasEmergency !== model.emergency) refreshState();
      }
      if (model.tab === "status" && !model.recoveryBusy) refreshRecoveryState();
      focusPanelSection(model.focusSection);
    } catch (error) {
      // ignore
    }
  }

  function focusPanelSection(section) {
    if (!section || !model.panel || !model.panel.body) return;
    try {
      var node = model.panel.body.querySelector('[data-section="' + section + '"]');
      if (node && typeof node.scrollIntoView === "function") {
        node.scrollIntoView({ block: "start" });
      }
    } catch (error) {
      // ignore
    }
  }

  function closePanel() {
    try {
      model.open = false;
      model.stateRequestSeq += 1;
      model.stateLoading = false;
      model.scrollRestoreSeq += 1;
      model.recoveryConfirm = null;
      model.helpOpen = false;
      model.helpAutoOpenPending = false;
      model.autoView = false;
      model.workspaceScopeDraft = null;
      model.emergencyArmed = false;
      model.renderedTab = "";
      model.renderedPreviewView = false;
      model.renderedEmergency = false;
      model.renderedAutoView = false;
      try {
        if (model.panel && model.panel.autoEntry) {
          model.panel.autoEntry.setAttribute("aria-pressed", "false");
          model.panel.autoEntry.className = "dshm-sec-tab dshm-sec-auto-entry";
        }
      } catch (entryError) {
        // ignore
      }
      model.bgDraft = null;
      model.fgDraft = null;
      model.bgError = "";
      model.fgError = "";
      stopJobPolling();
      if (model.panel && model.panel.overlay && model.panel.overlay.parentNode) {
        model.panel.overlay.parentNode.removeChild(model.panel.overlay);
      }
    } catch (error) {
      // ignore
    }
  }

  function buildPanel() {
    var overlay = el("div", "dshm-sec-overlay");
    var panel = el("div", "dshm-sec-panel");
    var head = el("div", "dshm-sec-head");
    var titles = el("div", "dshm-sec-title");
    var titleRow = el("div", "dshm-sec-title-row");
    var title = el("div", "", "DSHM 安全中心");
    var badge = el("span", "dshm-sec-badge dshm-sec-badge-normal", "正常");
    badge.setAttribute("data-role", "state-badge");
    titleRow.appendChild(title);
    titleRow.appendChild(badge);
    var sub = el("div", "dshm-sec-sub", "状态 / 诊断 · 备份 / 恢复 · 使用说明");
    var runtimeVersion = el("div", "dshm-sec-sub", "运行版本：未知");
    runtimeVersion.setAttribute(RUNTIME_VERSION_ATTR, "1");
    titles.appendChild(titleRow);
    titles.appendChild(sub);
    titles.appendChild(runtimeVersion);
    var close = el("button", "dshm-sec-close", "×");
    close.type = "button";
    close.setAttribute("aria-label", "关闭");
    close.addEventListener("click", closePanel);
    head.appendChild(titles);
    head.appendChild(close);

    var tabs = el("div", "dshm-sec-tabs");
    tabs.setAttribute("role", "tablist");
    tabs.setAttribute("aria-label", "安全中心");
    var tabNodes = {};
    var tabButtons = [];
    for (var tabIndex = 0; tabIndex < SEC_TAB_SPECS.length; tabIndex += 1) {
      (function (key, label, index) {
        var tab = el("button", "dshm-sec-tab", label);
        tab.type = "button";
        tab.setAttribute("role", "tab");
        tab.setAttribute("data-tab", key);
        tab.setAttribute("id", "dshm-sec-tab-" + key);
        tab.setAttribute("aria-controls", "dshm-sec-panel-" + key);
        tab.setAttribute("aria-selected", "false");
        tab.tabIndex = -1;
        tab.addEventListener("click", function () {
          model.tab = key;
          model.autoView = false;
          renderPanel();
          if (key === "status" && !model.recoveryBusy) refreshRecoveryState();
        });
        tab.addEventListener("keydown", function (event) {
          var next = -1;
          if (event.key === "ArrowRight") next = (index + 1) % tabButtons.length;
          else if (event.key === "ArrowLeft") next = (index - 1 + tabButtons.length) % tabButtons.length;
          else if (event.key === "Home") next = 0;
          else if (event.key === "End") next = tabButtons.length - 1;
          if (next < 0) return;
          if (event.preventDefault) event.preventDefault();
          model.tab = SEC_TAB_SPECS[next][0];
          model.autoView = false;
          renderPanel();
          focusWithoutScroll(tabButtons[next]);
        });
        tabs.appendChild(tab);
        tabNodes[key] = tab;
        tabButtons.push(tab);
      })(SEC_TAB_SPECS[tabIndex][0], SEC_TAB_SPECS[tabIndex][1], tabIndex);
    }

    // r19.18：自动备份是非 tab 的辅助入口；与普通入口复用同一套 .dshm-sec-tab 默认/激活样式，
    // 点击后切换为独立浅色子视图（不再有旧深色小气泡层）。
    var autoEntry = el("button", "dshm-sec-tab dshm-sec-auto-entry", "自动备份");
    autoEntry.type = "button";
    autoEntry.id = "dshm-sec-tab-auto";
    autoEntry.setAttribute("data-role", "auto-backup-entry");
    autoEntry.setAttribute("data-act", "open-auto-backup-view");
    autoEntry.setAttribute("aria-controls", "dshm-sec-panel-auto");
    autoEntry.setAttribute("aria-pressed", "false");
    autoEntry.setAttribute("aria-label", "自动备份与清理设置");
    autoEntry.title = "自动备份与清理设置";
    autoEntry.addEventListener("click", function (event) {
      if (event && typeof event.stopPropagation === "function") event.stopPropagation();
      model.autoView = true;
      model.previewView = false;
      model.restoreArmed = false;
      model.crossVersionAck = false;
      model.crossVersionAckKey = "";
      model.riskyPluginsAck = false;
      model.riskyPluginsAckKey = "";
      renderPanel();
      // 让焦点跟随当前激活入口，避免旧标签焦点环与激活态并存造成误读。
      focusWithoutScroll(autoEntry);
    });
    if (tabNodes.status && tabNodes.status.parentNode === tabs) tabs.insertBefore(autoEntry, tabNodes.status);
    else tabs.appendChild(autoEntry);

    var body = el("div", "dshm-sec-body");
    body.setAttribute("role", "tabpanel");
    body.setAttribute("tabindex", "0");
    var status = el("div", "dshm-sec-status");
    status.setAttribute(PANEL_ATTR, "status");
    var taskArea = el("div", "dshm-sec-task-area");

    panel.appendChild(head);
    panel.appendChild(tabs);
    panel.appendChild(status);
    panel.appendChild(body);
    panel.appendChild(taskArea);
    overlay.appendChild(panel);
    overlay.addEventListener("click", function (event) {
      if (event && event.target === overlay) closePanel();
    });
    // r19.18：顶部入口条是独立横向滚动条，body 是 sibling 普通滚动容器；从入口条开始的纵向手势
    // 这里转发给 body.scrollTop（横向仍由原生 overflow-x 处理），避免"在入口条上滑不动页面"。
    // touchstart/touchend/touchcancel 用 passive，只有判定为纵向且 body 可滚动时才在 touchmove 阻止默认。
    var tabTouch = null;
    tabs.addEventListener("touchstart", function (event) {
      try {
        if (!event || !event.touches || event.touches.length !== 1) { tabTouch = null; return; }
        var touch = event.touches[0];
        tabTouch = { x: touch.clientX, y: touch.clientY, top: body.scrollTop, axis: "" };
      } catch (error) { tabTouch = null; }
    }, { passive: true });
    tabs.addEventListener("touchmove", function (event) {
      try {
        if (!tabTouch || !event || !event.touches || event.touches.length !== 1) return;
        var touch = event.touches[0];
        var dx = touch.clientX - tabTouch.x;
        var dy = touch.clientY - tabTouch.y;
        if (!tabTouch.axis) {
          if (Math.abs(dx) < 6 && Math.abs(dy) < 6) return;
          tabTouch.axis = Math.abs(dy) > Math.abs(dx) ? "y" : "x";
        }
        if (tabTouch.axis !== "y") return;
        var max = Math.max(0, body.scrollHeight - body.clientHeight);
        if (max <= 0) return;
        if (event.cancelable) event.preventDefault();
        body.scrollTop = Math.max(0, Math.min(max, tabTouch.top - dy));
      } catch (error) { /* ignore */ }
    }, { passive: false });
    tabs.addEventListener("touchend", function () { tabTouch = null; }, { passive: true });
    tabs.addEventListener("touchcancel", function () { tabTouch = null; }, { passive: true });
    model.panel = { overlay: overlay, panel: panel, tabsNode: tabs, tabs: tabNodes, tabButtons: tabButtons, autoEntry: autoEntry, body: body, status: status, taskArea: taskArea, versionNode: runtimeVersion, badge: badge };
    renderRuntimeVersion();
  }

  function currentStateRequest(seq) {
    return model.open && seq === model.stateRequestSeq;
  }

  function followStateJob(backup) {
    // Host 有运行中任务，或本地仍持有已绑定 jobId 的 pending 任务时继续原有单链轮询。
    var pendingBoundTask = !!(model.task && model.task.jobId && (model.task.state === "running" || model.task.state === "submitting" || model.task.state === "timeout"));
    if ((jobRunning(backup && backup.job) || pendingBoundTask) && !model.jobTimer && !model.jobRequestInFlight) startJobPolling();
  }

  function refreshInitialPanelState() {
    var seq = ++model.stateRequestSeq;
    var taskSeqAtStart = model.taskSeq;
    var taskAtStart = model.task;
    var jobOnlyAtStart = model.lastJobOnlyState;
    model.stateLoading = true;
    var pending;
    try {
      renderPanel();
      pending = request("GET", "/backup/api/state?view=panel");
    } catch (error) { pending = Promise.reject(error); }
    return pending.then(function (payload) {
      if (!currentStateRequest(seq) || model.emergency || isFailurePage() || rescueEntryActive()) return;
      var backup = payload && payload.backup;
      if (!payload || payload.ok !== true || payload.light !== true || payload.view !== "panel" || !backup || backup.ok !== true) return;
      // 若旧轻量响应期间出现较新的轮询或本地任务，不把旧任务状态写回首屏。
      if (model.lastJobOnlyState !== jobOnlyAtStart || model.taskSeq !== taskSeqAtStart || model.task !== taskAtStart) return;
      model.panelLight = backup;
      model.backupStateError = "";
      if (model.status === "正在读取状态…" || stateFailureStatus()) {
        model.status = "";
        model.tone = "";
      }
      // 首包不报告历史终态；若本地仍等一个任务，让轮询/完整状态确认，不凭 job 缺省判断丢失。
      if (jobRunning(backup.job)) reconcileTaskWithJob(backup.job, { allowAdopt: true, snapshotSeq: taskSeqAtStart });
      renderPanel();
      renderStatusOnly();
      followStateJob(backup);
    }).catch(function () {
      // 旧 Host 或轻量请求失败仍回到原有完整读取，避免阻断面板。
    }).then(function () {
      if (currentStateRequest(seq)) return refreshState({ initialSupplement: true });
    });
  }

  function stateFailureStatus() {
    return model.status.indexOf("状态刷新失败，以下为上次状态") === 0 || model.status.indexOf("状态读取失败：") === 0;
  }

  function fullBackupState(payload) {
    var backup = payload && payload.backup;
    return payload && payload.enrichMode !== "error" && backup && backup.ok !== false && backup.unavailable !== true && backup.light !== true && Array.isArray(backup.backups) ? backup : null;
  }

  function backupDetailsReady() {
    return model.backupFullReady && !model.backupStateError;
  }

  function refreshState(options) {
    if (!model.open) return Promise.resolve();
    var requestSeq = ++model.stateRequestSeq;
    var taskSeqAtStart = Number(model.taskSeq) || 0;
    var taskAtStart = model.task;
    var jobOnlyAtStart = model.lastJobOnlyState;
    model.stateLoading = true;
    return Promise.resolve().then(function () {
      if (!currentStateRequest(requestSeq)) return;
      if (model.backupStateError) renderPanel();
      if (!dataReady() && !backupState()) {
        model.status = "正在读取状态…";
        model.tone = "";
        renderStatusOnly();
      }
      return request("GET", "/state", undefined, STATE_TIMEOUT_MS);
    }).then(function (payload) {
      if (!currentStateRequest(requestSeq)) return payload;
      if (!payload || payload.ok !== true || payload.light === true || payload.enrichMode === "light") {
        throw new Error("Host 未返回完整状态");
      }
      var backup = payload.backup;
      var previousBackup = backupState();
      var hadNewPoll = model.lastJobOnlyState !== jobOnlyAtStart;
      var taskChanged = model.taskSeq !== taskSeqAtStart || model.task !== taskAtStart;
      model.stateLoading = false;
      model.stateError = "";
      model.data = payload;
      // HTTP 200 也可能只有救援结果。保留其有效数据和现有备份摘要，不把故障占位的 [] 当成空列表。
      if (!fullBackupState(payload)) {
        model.backupStateError = (backup && backup.error) || payload.mergedStateError || "Host 未返回完整备份状态";
        if (previousBackup && previousBackup !== model.panelLight && previousBackup.ok !== false && previousBackup.unavailable !== true) {
          model.data = mergePlainObject(payload, { backup: previousBackup, coexistence: previousBackup.coexistence });
        } else model.data = mergePlainObject(payload, { backup: null });
      } else {
        model.backupStateError = "";
        model.backupFullReady = true;
        if (hadNewPoll || taskChanged) {
          // 列表仍可补全，但不得用较旧任务/权限覆盖已收到的 jobOnly 或新提交。
          model.data = mergePlainObject(payload);
          model.data.backup = mergePlainObject(backup);
          if (hadNewPoll) mergeJobOnlyState(model.lastJobOnlyState);
          else {
            model.data.backup.job = previousBackup ? previousBackup.job : null;
            model.data.backup.writeGateOwner = previousBackup ? previousBackup.writeGateOwner : null;
            model.data.backup.writeGateBusy = !!(previousBackup && previousBackup.writeGateBusy);
            model.data.backup.jobFinalizing = !!(previousBackup && previousBackup.jobFinalizing);
          }
        }
        model.panelLight = null;
      }
      if (model.status === "正在读取状态…" || stateFailureStatus()) {
        model.status = "";
        model.tone = "";
      }
      var currentBackup = backupState();
      // 恢复状态单独读取：缺失/失败不能伪装成正常，也不覆盖现有救援状态。
      if (!model.recoveryBusy) loadRecoveryState();
      var currentJob = currentBackup && currentBackup.job;
      // 独立的历史终态（特别是 inspect）不能接管当前选择或打开旧预览；其结果仍保留在 Host 快照中。
      if (!model.backupStateError && !hadNewPoll && !taskChanged &&
          (!currentJob || jobRunning(currentJob) || (model.task && model.task.jobId && model.task.jobId === currentJob.id))) {
        reconcileTaskWithJob(currentJob, { allowAdopt: true, immediateStale: !(options && options.initialSupplement), snapshotSeq: taskSeqAtStart });
      }
      renderPanel();
      renderStatusOnly();
      followStateJob(currentBackup);
      return payload;
    }).catch(function (error) {
      if (!currentStateRequest(requestSeq)) return;
      model.stateLoading = false;
      model.stateError = errorMessage(error);
      model.backupStateError = model.stateError;
      renderPanel();
      // 已有上次数据时保留数据继续可用，只显示非致命刷新失败提示；无数据时才显示不可用。
      var haveState = !!(dataReady() || backupState());
      if (model.taskSeq === taskSeqAtStart && model.task === taskAtStart && model.lastJobOnlyState === jobOnlyAtStart) {
        setStatus(haveState ? "状态刷新失败，以下为上次状态：" + model.stateError + "（可点击刷新重试）" : "状态读取失败：" + model.stateError, haveState ? "warn" : "error");
      }
    });
  }

  function backupState() {
    var data = model.data || {};
    if (!model.emergency && !model.backupFullReady && model.panelLight) return model.panelLight;
    return data.backup && typeof data.backup === "object" ? data.backup : null;
  }

  function backupCoexistence(backup) {
    return (backup && backup.coexistence) || (model.data && model.data.coexistence) || null;
  }

  // 合并轻量状态（?jobOnly=1）到已有完整 backup，保留 backups/settings 等字段。
  function mergePlainObject(base, patch) {
    var out = {};
    var key;
    if (base && typeof base === "object") {
      for (key in base) if (Object.prototype.hasOwnProperty.call(base, key)) out[key] = base[key];
    }
    if (patch && typeof patch === "object") {
      for (key in patch) if (Object.prototype.hasOwnProperty.call(patch, key)) out[key] = patch[key];
    }
    return out;
  }

  function mergeJobOnlyState(payload) {
    if (!payload || typeof payload !== "object") return;
    model.lastJobOnlyState = payload;
    if (!model.data) model.data = {};
    var backup = backupState();
    if (!backup) backup = model.data.backup = {};
    // 轻量轮询只更新任务和与门禁相关的字段；不覆盖完整快照、列表或只读恢复数据。
    var fields = ["ok", "version", "writeAllowed", "writeBlockedReason", "coexistence", "job", "writeGateOwner", "writeGateBusy", "jobFinalizing", "settings", "diagnostics"];
    for (var i = 0; i < fields.length; i += 1) {
      var key = fields[i];
      if (!Object.prototype.hasOwnProperty.call(payload, key)) continue;
      var value = payload[key];
      if ((key === "settings" || key === "diagnostics") && value && typeof value === "object") {
        backup[key] = mergePlainObject(backup[key], value);
      } else {
        backup[key] = value;
      }
    }
    if (Object.prototype.hasOwnProperty.call(payload, "coexistence")) model.data.coexistence = backup.coexistence;
  }

  function jobRunning(job) {
    return !!(job && job.running === true);
  }

  function taskBusy() {
    try {
      if (model.busy) return true;
      // 只认提交中或 Host 当前仍在运行的 job；已完成的旧任务不得永久占用按钮。
      if (model.task && model.task.state === "submitting") return true;
      return jobRunning(backupState() && backupState().job);
    } catch (error) {
      return true;
    }
  }

  function taskPercent(job) {
    try {
      if (!job || typeof job.percent !== "number" || !isFinite(job.percent)) return null;
      return Math.max(0, Math.min(100, Math.round(job.percent)));
    } catch (error) {
      return null;
    }
  }

  function formatSize(value) {
    try {
      var n = Number(value);
      if (!isFinite(n) || n < 0) return "";
      if (n < 1024) return n + " B";
      if (n < 1024 * 1024) return (n / 1024).toFixed(1) + " KiB";
      return (n / (1024 * 1024)).toFixed(1) + " MiB";
    } catch (error) {
      return "";
    }
  }

  function jobStageLabel(phase) {
    var value = typeof phase === "string" ? phase : "";
    if (value === "queued") return "排队";
    if (value === "finalizing") return "收尾中";
    if (value === "scanning") return "扫描会话/目录";
    if (value === "staging") return "暂存与校验";
    if (value === "packing") return "打包 ZIP";
    if (value === "verifying" || value === "verify") return "写后校验";
    if (value === "applying") return "应用/复验";
    if (value === "deleting") return "删除备份文件";
    if (value === "done" || value === "completed") return "已完成";
    if (value === "failed" || value === "error") return "失败";
    return "";
  }

  function taskPhaseLabel(task) {
    if (!task) return "";
    if (task.state === "submitting") return "正在提交";
    if (task.state === "done") return "已完成";
    if (task.state === "failed") {
      var failedStage = jobStageLabel(task.failedPhase);
      return failedStage ? "失败于" + failedStage : "失败";
    }
    if (task.state === "timeout") return "已停止自动刷新";
    var stage = jobStageLabel(task.phase);
    if (stage) return stage;
    return "阶段未知";
  }

  function deleteErrorInfoOf(error) {
    try {
      if (!error || typeof error !== "object") return { code: "", message: error ? String(error) : "删除备份失败", dependents: [], residual: [], fileDeleted: false, sidecarDeleted: false, file: "" };
      var payload = error.payload && typeof error.payload === "object" ? error.payload : {};
      var job = error.job && typeof error.job === "object" ? error.job : {};
      var jobErr = job.error && typeof job.error === "object" ? job.error : {};
      var errObj = payload.error && typeof payload.error === "object" ? payload.error : {};
      var source = {};
      var sources = [jobErr, errObj, error, payload];
      for (var s = 0; s < sources.length; s += 1) {
        var src = sources[s] || {};
        for (var k in src) {
          if (Object.prototype.hasOwnProperty.call(src, k) && source[k] === undefined && k !== "payload" && k !== "job") source[k] = src[k];
        }
      }
      var message = "";
      if (typeof source.message === "string" && source.message) message = source.message;
      else if (typeof payload.error === "string" && payload.error) message = payload.error;
      else if (typeof error.message === "string" && error.message && error.message !== "[object Object]") message = error.message;
      else message = "删除备份失败";
      return {
        code: String(source.code || error.code || ""),
        message: message,
        dependents: Array.isArray(source.dependents) ? source.dependents.map(String) : [],
        residual: Array.isArray(source.residual) ? source.residual.map(String) : [],
        fileDeleted: source.fileDeleted === true,
        sidecarDeleted: source.sidecarDeleted === true,
        file: String(source.file || error.file || "")
      };
    } catch (err) {
      return { code: "", message: "删除备份失败", dependents: [], residual: [], fileDeleted: false, sidecarDeleted: false, file: "" };
    }
  }

  function deleteResultText(task) {
    var r = task && task.result && typeof task.result === "object" ? task.result : {};
    var del = r.delete && typeof r.delete === "object" ? r.delete : r;
    var name = String((r.name || r.file || del.file || "")).split("/").pop();
    if (del.ok === true || del.fileDeleted === true || del.sidecarDeleted === true) {
      if (del.fileDeleted === false && del.sidecarDeleted === false) return "删除任务已完成，但 Host 未报告删除结果" + (name ? "：" + name : "");
      if (del.fileDeleted === true && del.sidecarDeleted === false) return "ZIP 已删除但旁文件残留" + (Array.isArray(del.residual) && del.residual.length ? "：" + del.residual.join("、") : "") + (name ? "（" + name + "）" : "");
      return "已删除（ZIP 与 .sha256 旁文件均已确认删除）" + (name ? "：" + name : "");
    }
    return "删除任务已完成" + (name ? "：" + name : "");
  }

  function taskResultText(task) {
    if (!task) return "";
    if (task.state === "failed") {
      var details = [];
      if (task.kind === "verify" && task.verify && Array.isArray(task.verify.errors) && task.verify.errors.length > 0) {
        details.push(task.verify.errors.slice(0, 5).join("；"));
      }
      if (task.kind === "delete") {
        var deleteFailure = deleteErrorInfoOf(task.error);
        if (deleteFailure.code) details.push("错误码：" + deleteFailure.code);
        if (deleteFailure.message && deleteFailure.message !== task.message) details.push(deleteFailure.message);
        if (deleteFailure.dependents.length) details.push("仍被以下增量引用：" + deleteFailure.dependents.join("、"));
        if (deleteFailure.fileDeleted === true && deleteFailure.sidecarDeleted === false) {
          details.push("ZIP 已删除但旁文件残留" + (deleteFailure.residual.length ? "：" + deleteFailure.residual.join("、") : "") + "（不可视为完整删除）");
        } else {
          if (deleteFailure.residual.length) details.push("残留：" + deleteFailure.residual.join("、"));
          if (deleteFailure.fileDeleted === true) details.push("ZIP 已删除");
        }
      }
      if (task.error && task.error.reportText) details.push(String(task.error.reportText));
      return details.join("\n");
    }
    // timeout 固定提示只由 message 显示一次；result 返回空，避免同一句重复。
    if (task.state === "timeout") return "";
    if (task.state !== "done") return "";
    if (task.kind === "verify") {
      var verdict = task.verify || {};
      if (verdict.ok === true) return "内容一致性已确认：备份包可读，SHA-256 与清单一致（不代表可恢复性或插件安全验收）。";
      var verifyErrors = Array.isArray(verdict.errors) ? verdict.errors.slice(0, 5).join("；") : "";
      return "校验未通过（完整性失败）：文件可能损坏或与清单不一致。" + (verifyErrors ? "\n" + verifyErrors : "");
    }
    if (task.kind === "inspect") return "只读预览已生成，尚未写入目标。";
    if (task.kind === "restore") return "恢复已完成。必须立即冷重启；冷重启前不要新建会话、工作区或修改工作区文件。";
    if (task.kind === "delete") return deleteResultText(task);
    if (task.kind === "manual" || task.kind === "emergency" || task.kind === "baseline" || task.kind === "pre-restore") {
      var r = task.result || {};
      var name = String(r.name || r.file || "").split("/").pop();
      var parts = [];
      if (name) parts.push("文件：" + name);
      if (r.size) parts.push("大小：" + formatSize(r.size));
      if (r.sha256) parts.push("SHA-256：" + String(r.sha256).slice(0, 16) + "…");
      var lines = ["备份已完成" + (parts.length ? "（" + parts.join(" · ") + "）" : "") + "。请妥善保管，不要上传公开仓库或对话。"];
      lines.push("工作区范围：" + workspaceScopeLabel(r) + (workspaceScopeOf(r) === "excluded" ? "；" + WORKSPACE_EXCLUDED_RESTORE_NOTICE : ""));
      var subtypeText = backupSubtypeText(r);
      if (subtypeText) lines.push("备份类型：" + subtypeText);
      if (r.incremental && typeof r.incremental === "object") {
        var chainParts = [];
        if (r.incremental.chainId) chainParts.push("链 " + String(r.incremental.chainId));
        if (r.incremental.index !== undefined && r.incremental.index !== null) chainParts.push("序号 #" + r.incremental.index);
        if (r.incremental.baselineFile) chainParts.push("全量基线 " + String(r.incremental.baselineFile).split("/").pop());
        if (chainParts.length) lines.push("增量链：" + chainParts.join(" · "));
      }
      if (r.healthy === false) {
        var incomplete = Array.isArray(r.incompleteSessions) ? r.incompleteSessions.map(function (item) { return String((item && item.id) || "unknown"); }) : [];
        lines.push("警告：包含 " + (incomplete.length || "至少一个") + " 个不完整/不稳定会话，部分会话可能不可恢复；不得视为所有会话均可恢复。");
      }
      if (r.cleanup && typeof r.cleanup === "object") {
        var cremoved = Array.isArray(r.cleanup.removed) ? r.cleanup.removed : [];
        var cfailed = Array.isArray(r.cleanup.failed) ? r.cleanup.failed : [];
        var cresidual = Array.isArray(r.cleanup.residual) ? r.cleanup.residual : [];
        var cprotected = Array.isArray(r.cleanup.protected) ? r.cleanup.protected : [];
        var cleanupLine = "旧备份清理（" + String(r.cleanup.scope || "—") + "）：已删除 " + cremoved.length + " 个，失败/未完全清理 " + cfailed.length + " 项，旁文件残留 " + cresidual.length + " 项，受保护 " + cprotected.length + " 项";
        if (cfailed.length > 0) {
          var firstFail = cfailed[0] || {};
          cleanupLine += "；首项：" + String(firstFail.file || "—").split("/").pop() + "（" + String(firstFail.error || "unknown") + (firstFail.partial === true ? "，旁文件残留" : "") + "）";
        }
        if (r.cleanup.paused === true && r.cleanup.reason) cleanupLine += "；未清理原因：" + String(r.cleanup.reason);
        lines.push(cleanupLine + "。");
      }
      if (r.cleanupWarning) lines.push(String(r.cleanupWarning));
      return lines.join("\n");
    }
    return task.message || "已完成。";
  }

  function escapeText(value) {
    try {
      return String(value === undefined || value === null ? "" : value).replace(/[&<>"']/g, function (character) {
        return character === "&" ? "&amp;" : character === "<" ? "&lt;" : character === ">" ? "&gt;" : character === '"' ? "&quot;" : "&#39;";
      });
    } catch (error) {
      return "";
    }
  }

  // 四类备份后缀的唯一展示与释义来源：只在“备份/恢复”标签页展示一次。
  var BACKUP_KIND_GUIDE_ITEMS = [
    { kind: "baseline", label: "baseline（健康基线）", description: "回答完整结束后或合法启动补备产生的健康基线；紧急备份不属于此类。" },
    { kind: "emergency", label: "emergency（紧急现场备份）", description: "紧急救援时主动创建的现场备份，用于保留故障现场，不等于健康基线。" },
    { kind: "manual", label: "manual（手动备份）", description: "用户主动创建的手动备份；默认 A／B 清理范围不自动删除。" },
    { kind: "pre-restore", label: "pre-restore（恢复前安全快照）", description: "恢复操作前创建的安全快照，用于恢复失败或误操作时回退；默认 A／B 清理范围不自动删除。" }
  ];
  var BACKUP_CLEANUP_GUIDE_TEXT = "A 仅清理 baseline；B 分类型清理 baseline 和 emergency，是默认范围，manual 和 pre-restore 不自动删除；C 才包含 manual 和 pre-restore，切换时必须经过 Host 校验的显式确认；保存设置或降低保留份数不会立即删除，只会在后续符合条件的新健康备份成功后清理。";
  var WORKSPACE_EXCLUDED_RESTORE_NOTICE = "恢复不会还原或修改工作区文件。";
  var WORKSPACE_FORCED_BACKUP_NOTICE = "紧急备份和恢复前安全快照（若创建）始终强制包含工作区文件，不受此开关影响。";
  var BACKUP_PRIVACY_NOTICE = "备份包含明文聊天，且可能包含工作区文件；请妥善保管，不要上传到公开仓库或对话。";

  function includesWorkspaceFiles(settings) {
    return !settings || settings.includeWorkspaceFiles !== false;
  }

  function workspaceScopeOf(backup) {
    var scope = backup ? backup.workspaceScope : null;
    return scope === undefined ? "included" : scope;
  }

  function workspaceScopeLabel(backup) {
    var scope = workspaceScopeOf(backup);
    return scope === "excluded" ? "不含工作区文件" : (scope === "included" ? "包含工作区文件" : "工作区文件范围未确认");
  }

  function backupKindLabel(kind) {
    var value = typeof kind === "string" ? kind.trim() : "";
    for (var i = 0; i < BACKUP_KIND_GUIDE_ITEMS.length; i += 1) {
      if (BACKUP_KIND_GUIDE_ITEMS[i].kind === value) return BACKUP_KIND_GUIDE_ITEMS[i].label;
    }
    return "未识别类型";
  }

  function renderBackupKindGuide(container, context) {
    if (!container) return null;
    var card = el("div", "dshm-sec-card dshm-sec-kind-guide");
    card.setAttribute("data-role", "backup-type-guide");
    card.setAttribute("data-context", context === "bubble" ? "auto-bubble" : "backup-tab");
    card.appendChild(el("div", "dshm-sec-section-title", "四类备份后缀与清理范围"));
    var legend = el("ul", "dshm-sec-kind-list");
    legend.setAttribute("data-role", "backup-kind-legend");
    for (var i = 0; i < BACKUP_KIND_GUIDE_ITEMS.length; i += 1) {
      var item = BACKUP_KIND_GUIDE_ITEMS[i];
      var li = el("li", "dshm-sec-kind-item");
      li.setAttribute("data-kind", item.kind);
      li.appendChild(el("span", "dshm-sec-kind-label", item.label + "："));
      li.appendChild(el("span", "dshm-sec-kind-desc", item.description));
      legend.appendChild(li);
    }
    card.appendChild(legend);
    var cleanup = el("div", "dshm-sec-kind-cleanup");
    cleanup.setAttribute("data-role", "backup-cleanup-guide");
    cleanup.appendChild(el("div", "dshm-sec-kind-label", "清理范围与生效时机"));
    cleanup.appendChild(el("div", "dshm-sec-kind-desc", BACKUP_CLEANUP_GUIDE_TEXT));
    cleanup.appendChild(el("div", "dshm-sec-kind-desc", "紧急备份不等于健康基线；manual 与 pre-restore 在默认 A/B 清理范围下不自动删除。"));
    card.appendChild(cleanup);
    var incrementalGuide = el("div", "dshm-sec-kind-cleanup");
    incrementalGuide.setAttribute("data-role", "backup-incremental-guide");
    incrementalGuide.appendChild(el("div", "dshm-sec-kind-label", "增量链与保留份数"));
    incrementalGuide.appendChild(el("div", "dshm-sec-kind-desc", "保留份数按可独立恢复的快照点计算；增量链整链保留，不会删除仍被后续增量引用的父包。增量备份依赖同一条链上更早的全量基线/增量，删除父包前 Host 会检查引用关系，仍被引用的包会被拒绝删除。"));
    card.appendChild(incrementalGuide);
    container.appendChild(card);
    return card;
  }

  function jobKindLabel(kind) {
    if (kind === "restore") return "恢复";
    if (kind === "emergency") return "紧急备份";
    if (kind === "baseline") return "基线备份";
    if (kind === "pre-restore") return "恢复前安全快照";
    if (kind === "verify") return "校验备份";
    if (kind === "inspect") return "检查/预览";
    if (kind === "delete") return "删除备份";
    if (kind === "repair") return "修复链索引";
    if (kind === "migrate") return "迁移旧链";
    return "手动备份";
  }

  var BACKUP_TASK_KINDS = { manual: true, baseline: true, emergency: true, "pre-restore": true, verify: true, inspect: true, restore: true, delete: true, repair: true, migrate: true };

  function isBackupTaskKind(kind) {
    return !!(kind && BACKUP_TASK_KINDS[kind] === true);
  }

  function taskKindFromJob(job) {
    if (!job) return "manual";
    if (job.kind === "restore" || job.kind === "emergency" || job.kind === "baseline" || job.kind === "pre-restore" || job.kind === "verify" || job.kind === "inspect" || job.kind === "delete" || job.kind === "repair") return job.kind;
    return "manual";
  }

  function backupSubtypeRaw(item) {
    if (!item || typeof item !== "object") return "";
    var raw = String(item.subtype || item.manifestSubtype || "").toLowerCase();
    if (raw === "full" || raw === "incremental") return raw;
    if (item.incremental && typeof item.incremental === "object") {
      if (item.incremental.isFullBaseline === true) return "full";
      if (item.incremental.chainId || item.incremental.index !== undefined) return "incremental";
    }
    if (item.label) {
      if (String(item.label).indexOf("增量") !== -1) return "incremental";
      if (String(item.label).indexOf("全量") !== -1) return "full";
    }
    return "";
  }

  function backupSubtypeText(item) {
    var raw = backupSubtypeRaw(item);
    if (!raw) return "";
    var inc = item && item.incremental && typeof item.incremental === "object" ? item.incremental : null;
    var label = String(item && item.label ? item.label : (raw === "incremental" ? "增量基线" : "全量基线"));
    if (raw === "incremental") {
      var index = inc && inc.index !== undefined && inc.index !== null ? inc.index : null;
      if (label.indexOf("增量") === -1) label = "增量基线" + (index !== null ? " #" + index : "");
      else if (index !== null && label.indexOf("#") === -1) label += " #" + index;
      return label;
    }
    return label.indexOf("（独立）") === -1 ? label + "（独立）" : label;
  }

  function backupChainText(item) {
    var raw = backupSubtypeRaw(item);
    if (!raw) return "";
    var text = backupSubtypeText(item);
    if (raw === "full") return text;
    var inc = item && item.incremental && typeof item.incremental === "object" ? item.incremental : null;
    if (!inc) return text;
    var parts = [text];
    if (inc.chainId) parts.push("链 " + String(inc.chainId));
    if (inc.baselineFile) parts.push("依赖全量基线 " + String(inc.baselineFile));
    function listCount(value) {
      if (Array.isArray(value)) return value.length;
      if (typeof value === "number" && isFinite(value)) return value;
      return null;
    }
    var local = listCount(inc.localFiles);
    var inherited = listCount(inc.inheritedFiles);
    var tomb = listCount(inc.tombstonedFiles);
    if (local !== null) parts.push("本地 " + local + " 个");
    if (inherited !== null) parts.push("继承 " + inherited + " 个");
    if (tomb !== null) parts.push("墓碑 " + tomb + " 个");
    return parts.join(" · ");
  }

  function previewSubtypeRaw(p) {
    if (!p || typeof p !== "object") return "";
    var raw = backupSubtypeRaw(p);
    if (raw) return raw;
    if (p.chain && typeof p.chain === "object") {
      var chainRaw = String(p.chain.subtype || "").toLowerCase();
      if (chainRaw === "full" || chainRaw === "incremental") return chainRaw;
      if (p.chain.chainId || p.chain.index !== undefined) return "incremental";
    }
    var manifest = p.manifest && typeof p.manifest === "object" ? p.manifest : null;
    return manifest ? backupSubtypeRaw(manifest) : "";
  }

  /** 把 Host job 的状态归一化到 task；只由 reconcile 调用，不在 render 中改名。 */
  function applyJobToTask(task, job) {
    if (!task || !job) return;
    var finalizing = job.finalizing === true || (String(job.phase || "") === "done" && job.running === true);
    var stillRunning = job.running === true || finalizing || job.phase === "finalizing";
    task.jobId = job.id;
    task.phase = job.phase ? String(job.phase) : "";
    task.finalizing = finalizing;
    task.failedPhase = job.failedPhase ? String(job.failedPhase) : "";
    task.percent = taskPercent(job);
    task.message = job.message
      ? String(job.message)
      : (job.error
        ? (typeof job.error === "object" ? String(job.error.message || job.error.code || "任务失败") : errorMessage(job.error))
        : "等待 Host 任务状态…");
    task.result = job.result || null;
    task.error = job.error || null;
    task.jobWarnings = Array.isArray(job.warnings) ? job.warnings : [];
    if (stillRunning) {
      task.state = "running";
      if (finalizing || job.phase === "finalizing") {
        task.finishing = true;
        task.message = job.message && /收尾|finaliz/i.test(String(job.message))
          ? String(job.message)
          : "收尾中：释放任务锁、保存状态并释放写入门禁…";
      }
    } else if (job.phase === "done" || job.phase === "completed") task.state = "done";
    else if (job.phase === "failed" || job.phase === "error" || job.error) task.state = "failed";
    else task.state = "running";
    // 只读任务结果 → 前端状态；保持“执行失败”与“完整性失败”区分。
    if (!stillRunning && (job.phase === "done" || job.phase === "completed") && job.result) {
      if (job.kind === "verify" && job.result.verify) {
        task.verify = job.result.verify;
        task.state = job.result.verify.ok === true ? "done" : "failed";
        task.message = job.result.verify.ok === true ? "内容一致性已确认（SHA-256 与清单一致）" : "内容一致性校验未通过（完整性失败，文件可能损坏或与清单不一致）";
      } else if (job.kind === "inspect" && job.result.preview && job.result.previewId) {
        model.preview = job.result.preview;
        model.preview.previewId = job.result.previewId;
        model.previewFile = String(job.result.preview.file || model.previewFile || "");
        model.previewView = true;
        model.restoreArmed = false;
        // 每次重新预览都清除旧勾选/旧二次确认（即便 previewId 字符串巧合相同）。
        model.crossVersionAck = false;
        model.crossVersionAckKey = "";
      }
    }
    if (job.error && job.error.code === "REQUEST_ABORTED") {
      task.state = "failed";
      task.message = "请求中止：结果未知（不代表备份损坏）；Host 任务可能仍在处理。";
    }
  }

  function makeTaskFromJob(job) {
    var kind = taskKindFromJob(job);
    var task = { label: jobKindLabel(job.kind), kind: kind, state: "running", jobId: job.id };
    applyJobToTask(task, job);
    return task;
  }

  function taskHistoryKey(task) {
    return String(task.jobId || "") + "|" + String(task.state || "") + "|" + String(task.kind || "") + "|" + String(task.message || "").slice(0, 80);
  }

  function recordTaskHistory(task) {
    if (!task) return;
    var key = taskHistoryKey(task);
    var list = Array.isArray(model.taskHistory) ? model.taskHistory : [];
    for (var i = 0; i < list.length; i += 1) {
      if (list[i] && list[i].key === key) return;
    }
    list.unshift({
      key: key,
      label: task.label || "任务",
      kind: task.kind || "",
      state: task.state || "",
      jobId: task.jobId || null,
      phase: task.phase || "",
      percent: typeof task.percent === "number" ? task.percent : null,
      message: task.message || "",
      result: task.result || null,
      error: task.error || null,
      verify: task.verify || null,
      jobWarnings: Array.isArray(task.jobWarnings) ? task.jobWarnings.slice() : [],
      failedPhase: task.failedPhase || "",
      at: utilNowIso(),
    });
    if (list.length > 10) list = list.slice(0, 10);
    model.taskHistory = list;
  }

  function utilNowIso() {
    try { return new Date().toISOString(); } catch (_) { return ""; }
  }

  /** 新任务开始：旧终态进入历史，不保留旧结果/旧百分比；重置任务提交序号。 */
  function beginTask(label, kind) {
    if (model.task && (model.task.state === "done" || model.task.state === "failed" || model.task.state === "timeout")) {
      recordTaskHistory(model.task);
    }
    model.taskSeq = (Number(model.taskSeq) || 0) + 1;
    model.taskSubmittedAt = Date.now();
    model.task = {
      label: String(label || "任务"),
      kind: kind || "",
      state: "submitting",
      phase: "queued",
      message: "等待任务开始",
      percent: null,
      jobId: null,
      seq: model.taskSeq,
    };
    // 新任务开始时立即清掉旧任务遗留的全局状态文案，不继续展示上一次失败/预览结果。
    model.status = "等待任务开始：" + String(label || "任务");
    model.tone = "";
    renderStatusOnly();
    return model.task;
  }

  function isCollapsedKey(key, defaultCollapsed) {
    if (model.collapsed && Object.prototype.hasOwnProperty.call(model.collapsed, key)) return model.collapsed[key] === true;
    return defaultCollapsed === true;
  }

  function toggleCollapsedKey(key, defaultCollapsed) {
    if (!model.collapsed || typeof model.collapsed !== "object") model.collapsed = {};
    model.collapsed[key] = !isCollapsedKey(key, defaultCollapsed);
    renderPanel();
  }

  /** 可折叠分组：默认折叠状态保存在 model.collapsed，轮询/重绘不重置；错误时自动展开。 */
  function collapseGroup(key, title, defaultCollapsed, options) {
    var opts = options && typeof options === "object" ? options : {};
    var group = el("div", "dshm-sec-collapse");
    group.setAttribute("data-collapse-key", key);
    var open = !isCollapsedKey(key, defaultCollapsed) || !!opts.forceOpen;
    if (opts.forceOpen) {
      if (!model.collapsed || typeof model.collapsed !== "object") model.collapsed = {};
      model.collapsed[key] = false;
    }
    var head = button((open ? "▾ " : "▸ ") + String(title || ""), {
      onClick: function () { toggleCollapsedKey(key, defaultCollapsed); },
    });
    head.className = "dshm-sec-collapse-head";
    head.setAttribute("data-act", "toggle-collapse");
    head.setAttribute("data-collapse-target", key);
    head.setAttribute("aria-expanded", open ? "true" : "false");
    var bodyNode = el("div", "dshm-sec-collapse-body");
    if (!open) bodyNode.setAttribute("hidden", "hidden");
    group.appendChild(head);
    group.appendChild(bodyNode);
    return { wrap: group, head: head, body: bodyNode, open: open };
  }

  function renderTaskHistory(container) {
    var list = Array.isArray(model.taskHistory) ? model.taskHistory : [];
    var current = model.task;
    var currentKey = current ? taskHistoryKey(current) : "";
    for (var hi = 0; hi < list.length; hi += 1) {
      var hist = list[hi];
      if (!hist || hist.key === currentKey || (current && current.jobId && current.jobId === hist.jobId)) continue;
      var histText = String(hist.label || "任务") + " · " + String(hist.state || "") + (hist.percent !== null && hist.percent !== undefined ? " " + hist.percent + "%" : "") + (hist.message ? " · " + hist.message : "") + (hist.at ? " · " + fmtTimeText(hist.at) : "");
      var histResult = taskResultText(hist);
      if (histResult) histText += " · " + histResult;
      if (Array.isArray(hist.jobWarnings) && hist.jobWarnings.length) histText += " · " + hist.jobWarnings.join("；");
      container.appendChild(el("div", "dshm-sec-history-item", histText));
    }
  }

  /**
   * 任务身份绑定：pending 任务只能被相同 jobId 的 Host job 更新；旧 done/failed job
   * 不得覆盖新 submitting/running 任务。非同源 rescue/disable/rollback 不被 backup job 覆盖。
   * allowAdopt 仅用于刷新/首次打开：无任务、或上一个已完成任务且 Host 有新的 running 任务时
   * 明确收养并写入 jobId。
   */
  function reconcileTaskWithJob(job, options) {
    var allowAdopt = !!(options && options.allowAdopt === true);
    var immediateStale = !!(options && options.immediateStale === true);
    var snapshotSeq = typeof options === "object" && options !== null && Number.isFinite(options.snapshotSeq) ? options.snapshotSeq : null;
    var task = model.task;
    if (!task) {
      // 只收养 Host 正在运行的任务；旧终态 job 不占据当前任务状态。
      if (allowAdopt && job && job.running === true) {
        model.task = makeTaskFromJob(job);
        model.status = "Host 任务运行中：" + jobKindLabel(job.kind);
        model.tone = "ok";
      } else if (allowAdopt && job && job.running !== true && typeof job.id === "string") {
        // 旧终态任务进入备份/恢复历史；预览/校验结果仍可用于当前视图。
        var historyTask = makeTaskFromJob(job);
        recordTaskHistory(historyTask);
      }
      return;
    }
    if (!isBackupTaskKind(task.kind)) return; // rescue/disable/rollback 不归 backup job 管
    function staleLimit() { return immediateStale ? 1 : 5; }
    function noteStale() {
      task.staleJobCount = (task.staleJobCount || 0) + 1;
      return task.staleJobCount;
    }
    function markLost(currentJob) {
      task.state = "failed";
      task.percent = null;
      task.failedPhase = "";
      task.staleJobCount = 0;
      task.message = currentJob
        ? "原任务已不在 Host 运行记录中（当前记录：" + String(currentJob.kind || "任务") + " " + String(currentJob.phase || "") + "）；已释放占用，请刷新状态后重试。"
        : "Host 中已无该任务记录（可能已结束或 Host 已重启）；已释放占用，请刷新状态后重试。";
    }
    var pending = task.state === "submitting" || task.state === "running";
    if (!job) {
      if (pending && task.jobId && allowAdopt && noteStale() >= staleLimit()) markLost(null);
      return;
    }
    if (pending) {
      // POST 尚未返回 jobId：不得让任何旧 job 提前映射为 done/failed。
      if (!task.jobId) return;
      if (snapshotSeq !== null && snapshotSeq !== model.taskSeq) return;
      if (task.jobId !== job.id) {
        if (allowAdopt && noteStale() >= staleLimit()) {
          if (job.running === true) {
            recordTaskHistory(task);
            model.task = makeTaskFromJob(job);
            model.status = "Host 任务运行中：" + jobKindLabel(job.kind);
            model.tone = "ok";
          }
          else markLost(job);
        }
        return;
      }
      task.staleJobCount = 0;
      applyJobToTask(task, job);
      return;
    }
    if (task.state === "timeout") {
      if (task.jobId && task.jobId === job.id) applyJobToTask(task, job);
      return;
    }
    // 上一个任务已终态（done/failed/timeout）；只有明确允许收养且 Host 有新的 running 任务时才收养。
    if (allowAdopt && job.running === true && job.id !== task.jobId &&
        (task.state === "done" || task.state === "failed" || task.state === "timeout")) {
      recordTaskHistory(task);
      model.task = makeTaskFromJob(job);
      model.status = "Host 任务运行中：" + jobKindLabel(job.kind);
      model.tone = "ok";
    }
  }

  function renderTaskCard(body) {
    if (!model.task) return;
    var task = model.task;
    var pct = task.percent;
    var hasPct = typeof pct === "number" && isFinite(pct);
    var terminal = task.state === "failed" || task.state === "timeout";
    var message = task.message || "";
    if (task.state === "failed" && !message) message = "任务失败，请查看错误详情。";
    if (task.state === "timeout" && !message) message = "已停止自动刷新；Host 任务可能仍在处理，请手动刷新状态。";
    // failed/timeout 也渲染详情：verify 完整性失败会被映射为 failed，
    // 不能因为只看 done 而把后端具体错误（如 synthetic SHA mismatch）隐藏掉。
    var result = task.state === "done" || task.state === "failed" || task.state === "timeout" ? taskResultText(task) : "";
    // 完成状态也必须展示 job.warnings（例如 verify 结果已得到但 state.json 保存失败），
    // 不能只把 stateWarning 留在 task.result 里让前端永远不读。
    if ((task.state === "done" || terminal) && Array.isArray(task.jobWarnings) && task.jobWarnings.length > 0) {
      message += (message ? "\n" : "") + task.jobWarnings.join("\n");
    }
    var backup = backupState();
    var hostJob = backup && backup.job && task.jobId && backup.job.id === task.jobId ? backup.job : null;
    var metaParts = [];
    if (hostJob) {
      if (hostJob.startedAt) metaParts.push("开始时间：" + fmtTimeText(hostJob.startedAt));
      if (hostJob.id) metaParts.push("任务号 " + String(hostJob.id).slice(0, 8));
    }
    var card = body.querySelector('[data-role="job-card"]');
    if (!card) {
      card = el("div", "dshm-sec-card dbk-job");
      card.setAttribute("data-role", "job-card");
      card.innerHTML = '<div class="dbk-job-title"><span data-role="job-title"></span><span class="dbk-job-phase"></span></div>' +
        '<div class="dbk-bar" role="progressbar"><div class="dbk-bar-inner"></div></div>' +
        '<div class="dbk-job-message" hidden></div><div class="dbk-job-result" hidden></div><div class="dbk-job-meta" hidden></div>';
      body.appendChild(card);
    }
    var className = "dshm-sec-card dbk-job" + (terminal ? " dbk-job-error" : "");
    if (card.className !== className) card.className = className;
    function updateText(selector, text, optional) {
      var node = card.querySelector(selector);
      if (node.textContent !== text) node.textContent = text;
      if (optional && node.hidden !== !text) node.hidden = !text;
    }
    updateText('[data-role="job-title"]', String(task.label || "任务"));
    updateText(".dbk-job-phase", taskPhaseLabel(task) + (hasPct ? " · " + pct + "%" : ""));
    updateText(".dbk-job-message", message, true);
    updateText(".dbk-job-result", result, true);
    updateText(".dbk-job-meta", metaParts.join(" · "), true);
    // 失败/超时停止动画；保留真实百分比、失败阶段与结果细节。
    var bar = card.querySelector(".dbk-bar");
    var determinate = hasPct || terminal;
    var barClass = "dbk-bar" + (determinate ? "" : " dbk-indeterminate");
    if (bar.className !== barClass) bar.className = barClass;
    var aria = determinate ? ["任务进度", "0", "100", String(hasPct ? pct : 0)] : ["任务处理中", null, null, null];
    ["aria-label", "aria-valuemin", "aria-valuemax", "aria-valuenow"].forEach(function (name, index) {
      if (bar.getAttribute(name) === aria[index]) return;
      if (aria[index] === null) bar.removeAttribute(name);
      else bar.setAttribute(name, aria[index]);
    });
    var inner = bar.querySelector(".dbk-bar-inner");
    var width = determinate ? (hasPct ? pct : 0) + "%" : "";
    if (inner.style.width !== width) inner.style.width = width;
  }

  function refreshTaskCard() {
    if (!model.panel) return;
    var area = model.panel.taskArea;
    if (model.task) renderTaskCard(area);
    else while (area.firstChild) area.removeChild(area.firstChild);
    var summary = model.panel.body.querySelector('[data-role="diagnostic-task-status"]');
    if (summary) {
      var text = diagnosticTaskStatus(backupState());
      if (summary.textContent !== text) summary.textContent = text;
    }
    if (model.autoView) refreshAutoProgress();
    renderStatusOnly();
  }

  function setTask(task) {
    model.task = task || null;
    renderPanel();
  }

  // 滚动保持：重绘不把面板内容/宿主页面滚回顶部；仅真正的视图切换才显式回到新视图顶部。
  function readScrollTop(node) {
    try {
      return node && typeof node.scrollTop === "number" && isFinite(node.scrollTop) ? node.scrollTop : null;
    } catch (error) {
      return null;
    }
  }

  function writeScrollTop(node, top) {
    try {
      if (node && typeof top === "number" && isFinite(top) && typeof node.scrollTop === "number") node.scrollTop = top;
    } catch (error) {
      // ignore
    }
  }

  function focusWithoutScroll(node) {
    try {
      if (!node || typeof node.focus !== "function") return;
      node.focus({ preventScroll: true });
    } catch (error) {
      try { node.focus(); } catch (innerError) { /* ignore */ }
    }
  }

  function captureScrollState() {
    var state = { page: [], inner: Object.create(null), body: null, overlay: null, panel: null, tabsLeft: null };
    try {
      var nodes = [];
      if (document.scrollingElement) nodes.push(document.scrollingElement);
      if (document.documentElement) nodes.push(document.documentElement);
      if (document.body) nodes.push(document.body);
      for (var i = 0; i < nodes.length; i += 1) {
        var top = readScrollTop(nodes[i]);
        if (top !== null) state.page.push({ node: nodes[i], top: top });
      }
      if (model.panel) {
        state.body = readScrollTop(model.panel.body);
        state.overlay = readScrollTop(model.panel.overlay);
        state.panel = readScrollTop(model.panel.panel);
        var inner = model.panel.body.querySelectorAll("[data-scroll-key]");
        for (var j = 0; j < inner.length; j += 1) state.inner[inner[j].getAttribute("data-scroll-key")] = readScrollTop(inner[j]);
        if (model.panel.tabs && typeof model.panel.tabs.scrollLeft === "number" && isFinite(model.panel.tabs.scrollLeft)) {
          state.tabsLeft = model.panel.tabs.scrollLeft;
        }
      }
    } catch (error) {
      // ignore
    }
    return state;
  }

  function restoreScrollState(state, options) {
    if (!state) return;
    var resetBody = !!(options && options.resetBody === true);
    var sequence = ++model.scrollRestoreSeq;
    try {
      if (model.panel) {
        var panel = model.panel;
        var positions = [];
        function restore(node, top) {
          if (typeof top !== "number" || !isFinite(top)) return;
          writeScrollTop(node, top);
          positions.push({ node: node, target: top, after: readScrollTop(node) });
        }
        restore(panel.body, resetBody ? 0 : state.body);
        restore(panel.overlay, resetBody ? 0 : state.overlay);
        restore(panel.panel, resetBody ? 0 : state.panel);
        var inner = panel.body.querySelectorAll("[data-scroll-key]");
        for (var j = 0; j < inner.length; j += 1) {
          restore(inner[j], resetBody ? 0 : state.inner[inner[j].getAttribute("data-scroll-key")]);
        }
        if (!resetBody && state.tabsLeft !== null && panel.tabs && typeof panel.tabs.scrollLeft === "number") panel.tabs.scrollLeft = state.tabsLeft;
        if (model.open && !(options && options.skipFrame)) {
          var calibrate = function () {
            if (!model.open || model.panel !== panel || model.scrollRestoreSeq !== sequence) return;
            for (var k = 0; k < positions.length; k += 1) {
              var item = positions[k];
              // 只补偿布局尚未允许的滚动位置；用户已滚动时不覆盖。
              var current = readScrollTop(item.node);
              if (current === item.after || (current === 0 && item.target > 0 && item.after === item.target)) {
                writeScrollTop(item.node, item.target);
              }
            }
          };
          if (typeof window.requestAnimationFrame === "function") window.requestAnimationFrame(calibrate);
          else setTimeout(calibrate, 0);
        }
      }
      for (var i = 0; i < state.page.length; i += 1) writeScrollTop(state.page[i].node, state.page[i].top);
    } catch (error) {
      // ignore
    }
  }

  function captureDetailsState(body) {
    var details = body.querySelectorAll("details[data-details-key]");
    for (var i = 0; i < details.length; i += 1) {
      model.detailsOpen[details[i].getAttribute("data-details-key")] = details[i].open === true;
    }
  }

  function bindDetailsState(node, key, defaultOpen, onToggle) {
    node.setAttribute("data-details-key", key);
    node.open = Object.prototype.hasOwnProperty.call(model.detailsOpen, key) ? model.detailsOpen[key] : defaultOpen === true;
    node.addEventListener("toggle", function () {
      if (!model.panel || !model.panel.body.contains(node)) return;
      model.detailsOpen[key] = node.open === true;
      if (onToggle) onToggle(node.open === true);
    });
  }

  function capturePanelFocus() {
    try {
      var active = document.activeElement;
      if (!active || !model.panel || !model.panel.panel.contains(active)) return null;
      var act = active.getAttribute ? active.getAttribute("data-act") : null;
      if (!act) return null;
      return {
        act: act,
        value: typeof active.value === "string" ? active.value : null,
        start: typeof active.selectionStart === "number" ? active.selectionStart : null,
        end: typeof active.selectionEnd === "number" ? active.selectionEnd : null
      };
    } catch (error) {
      return null;
    }
  }

  function restorePanelFocus(snapshot) {
    if (!snapshot || !model.panel) return;
    try {
      var node = model.panel.panel.querySelector('[data-act="' + snapshot.act + '"]');
      if (!node) return;
      if (snapshot.value !== null && typeof node.value === "string" && node.value !== snapshot.value) node.value = snapshot.value;
      focusWithoutScroll(node);
      if (snapshot.start !== null && snapshot.end !== null && typeof node.setSelectionRange === "function") {
        node.setSelectionRange(snapshot.start, snapshot.end);
      }
    } catch (error) {
      // ignore
    }
  }

  function scrollTabBarTo(button) {
    try {
      var tabsNode = model.panel && model.panel.tabsNode;
      if (!tabsNode || !button) return;
      var current = Number(tabsNode.scrollLeft) || 0;
      var left = Number(button.offsetLeft) || 0;
      var right = left + (Number(button.offsetWidth) || 0);
      var viewLeft = current;
      var viewRight = current + (Number(tabsNode.clientWidth) || 0);
      var pad = 8;
      var target = current;
      if (left < viewLeft + pad) target = Math.max(0, left - pad);
      else if (right > viewRight - pad) target = Math.max(0, right - (Number(tabsNode.clientWidth) || 0) + pad);
      if (target === current) return;
      if (typeof tabsNode.scrollTo === "function") tabsNode.scrollTo({ left: target, behavior: "smooth" });
      else tabsNode.scrollLeft = target;
    } catch (error) {
      // ignore
    }
  }

  function updateTabUI(tab, viewChanged, autoView) {
    try {
      var buttons = model.panel.tabButtons || [];
      var activeButton = null;
      for (var i = 0; i < buttons.length; i += 1) {
        var key = buttons[i].getAttribute("data-tab");
        var active = autoView !== true && key === tab;
        buttons[i].className = "dshm-sec-tab" + (active ? " active" : "");
        buttons[i].setAttribute("aria-selected", active ? "true" : "false");
        buttons[i].tabIndex = active ? 0 : -1;
        if (active) activeButton = buttons[i];
      }
      var autoEntry = model.panel.autoEntry;
      if (autoEntry) {
        autoEntry.className = "dshm-sec-tab dshm-sec-auto-entry" + (autoView === true ? " active" : "");
        autoEntry.setAttribute("aria-pressed", autoView === true ? "true" : "false");
      }
      // 只在真正切换视图时滚动入口条自身；不调用 scrollIntoView，避免整页跳顶。
      if (viewChanged) {
        var entryToShow = autoView === true ? autoEntry : activeButton;
        scrollTabBarTo(entryToShow);
      }
      var body = model.panel.body;
      if (autoView === true) {
        body.setAttribute("id", "dshm-sec-panel-auto");
        body.setAttribute("aria-labelledby", "dshm-sec-tab-auto");
        body.setAttribute("data-tab", "auto");
      } else {
        body.setAttribute("id", "dshm-sec-panel-" + tab);
        body.setAttribute("aria-labelledby", "dshm-sec-tab-" + tab);
        body.setAttribute("data-tab", tab);
      }
    } catch (error) {
      // ignore
    }
  }

  function renderPanel() {
    if (!model.panel) return;
    var focusSnapshot = capturePanelFocus();
    var scrollSnapshot = captureScrollState();
    var previousTab = model.renderedTab;
    var previousPreviewView = model.renderedPreviewView === true;
    var previousEmergency = model.renderedEmergency === true;
    var scrollRestored = false;
    try {
      var emergency = model.emergency === true;
      if (!SEC_TAB_MAP[model.tab]) model.tab = emergency ? "rescue" : "status";
      var tab = model.tab;
      var previewActive = model.previewView === true && !!model.preview;
      var autoView = model.autoView === true;
      // 打开恢复预览时自动退出自动备份子视图，避免两种视图叠加。
      if (autoView && previewActive) {
        model.autoView = false;
        autoView = false;
      }
      if (tab !== "status" || autoView) model.recoveryConfirm = null;
      var previousAutoView = model.renderedAutoView === true;
      var tabChanged = previousTab !== tab || previousAutoView !== autoView;
      var previewChanged = previousPreviewView !== previewActive;
      var emergencyChanged = previousEmergency !== emergency;
      try {
        model.panel.panel.setAttribute("data-mode", emergency ? "emergency" : "normal");
        if (model.panel.badge) {
          model.panel.badge.textContent = emergency ? "紧急救援" : "正常";
          model.panel.badge.className = "dshm-sec-badge " + (emergency ? "dshm-sec-badge-emergency" : "dshm-sec-badge-normal");
        }
      } catch (badgeError) {
        // ignore
      }
      updateTabUI(tab, tabChanged, autoView);

      var backupForView = backupState();
      var coexistForView = backupCoexistence(backupForView);

      var body = model.panel.body;
      captureDetailsState(body);
      while (body.firstChild) body.removeChild(body.firstChild);
      if (autoView) renderAutoBackupView(body, backupForView, backupWriteAllowed(backupForView, coexistForView));
      else if (tab === "rescue") renderRescueTab(body);
      else if (tab === "backup") renderBackup(body);
      else if (tab === "status") renderDiagnostics(body);
      else if (tab === "help") renderHelpTab(body);
      else renderBubbleSettings(body);

      // 全局状态与任务卡片位于标签内容之外，切换标签不会丢失任务展示。
      refreshTaskCard();
      model.renderedTab = tab;
      model.renderedPreviewView = previewActive;
      model.renderedEmergency = emergency;
      model.renderedAutoView = autoView;
      // 同视图重绘保持用户当前滚动位置；切标签/切自动子视图/打开或返回预览/切换紧急态时回到新视图顶部。
      restoreScrollState(scrollSnapshot, { resetBody: tabChanged || previewChanged || emergencyChanged, skipFrame: !!model.focusSection });
      scrollRestored = true;
      restorePanelFocus(focusSnapshot);
      if (model.focusSection) {
        var focus = model.focusSection;
        model.focusSection = "";
        setTimeout(function () { focusPanelSection(focus); }, 0);
      }
    } catch (error) {
      if (!scrollRestored) restoreScrollState(scrollSnapshot, { resetBody: false });
      setStatus("面板渲染异常：" + errorMessage(error), "error");
    }
  }

  function dataReady() {
    return !!(model.data && model.data.ok === true);
  }

  function renderRescueTab(body) {
    if (model.emergency === true) {
      // 紧急态：说明在上，救援操作在下；不重复渲染其他标签内容。
      renderEmergencyBanner(body);
      renderHelp(body);
      renderRescue(body);
      var linkCard = el("div", "dshm-sec-card");
      linkCard.appendChild(el("div", "dshm-sec-sub", "紧急备份、备份校验与恢复在“备份/恢复”标签页；本页只处理故障插件的停用与回滚。"));
      var linkRow = el("div", "dshm-sec-row");
      linkRow.appendChild(button("去备份/恢复", {
        onClick: function () { model.tab = "backup"; renderPanel(); }
      }));
      linkCard.appendChild(linkRow);
      body.appendChild(linkCard);
      return;
    }
    var data = model.data || {};
    var card = el("div", "dshm-sec-card");
    card.setAttribute("data-section", "rescue");
    card.appendChild(el("div", "dshm-sec-section-title", "救援"));
    card.appendChild(el("div", "dshm-sec-note", "当前未检测到紧急救援状态。正常状态不显示停用操作；只有进入真实失败页救援后，才会出现停用故障插件的按钮。"));
    var row = el("div", "dshm-sec-row");
    row.appendChild(el("span", "dshm-sec-sub", "救援服务：" + (!dataReady() ? "状态未确认" : (data.writable === true ? "可写" : "只读/不可写"))));
    row.appendChild(button("查看状态/诊断", {
      onClick: function () { model.tab = "status"; renderPanel(); }
    }));
    card.appendChild(row);
    body.appendChild(card);
    renderRescueCleanup(body);
  }

  function renderHelpTab(body) {
    if (model.emergency === true) {
      // 紧急说明已在“救援”标签页展示，这里只给入口，不重复长文。
      var card = el("div", "dshm-sec-card");
      card.setAttribute("data-section", "help");
      card.appendChild(el("div", "dshm-sec-section-title", "使用说明"));
      card.appendChild(el("div", "dshm-sec-note", "当前为紧急救援状态，详细救援说明已显示在“救援”标签页；本页不再重复展示。"));
      var row = el("div", "dshm-sec-row");
      row.appendChild(button("去救援", {
        onClick: function () { model.tab = "rescue"; renderPanel(); }
      }));
      card.appendChild(row);
      body.appendChild(card);
      return;
    }
    renderHelp(body);
  }

  function renderRescue(body) {
    var data = model.data || {};
    var card = el("div", "dshm-sec-card");
    card.setAttribute("data-section", "rescue");
    card.appendChild(el("div", "dshm-sec-section-title", "异常救援操作（仅在紧急救援状态显示）"));
    var mode = String(data.mode || "unknown");
    var writable = data.writable === true;
    card.appendChild(el("div", "dshm-sec-sub", "模式：" + mode + " · 写入：" + (writable ? "可用" : "只读/不可用")));
    if (data.readOnlyReason) {
      var note = el("div", "dshm-sec-note dshm-sec-note-error", String(data.readOnlyReason));
      card.appendChild(note);
    }
    if (!dataReady()) {
      if (model.stateError) {
        card.appendChild(el("div", "dshm-sec-note dshm-sec-note-error", "状态读取失败：" + model.stateError + "（可点击刷新重试）"));
      } else {
        card.appendChild(el("div", "dshm-sec-note", "正在读取状态…"));
      }
      body.appendChild(card);
      return;
    }
    var entries = Array.isArray(data.entries) ? data.entries : [];
    var rescueRiskEvidence = Array.isArray(data.riskEvidence) ? data.riskEvidence : [];
    function rescueRiskForEntry(entry) {
      var entryId = String(entry && entry.id || "");
      for (var r = 0; r < rescueRiskEvidence.length; r += 1) {
        var group = rescueRiskEvidence[r] || {};
        if (String(group.id || "") === entryId || String(group.matchedEntry || "") === entryId || (group.packageName && group.packageName === entry.packageName)) return group;
      }
      return null;
    }
    if (rescueRiskEvidence.length > 0) {
      var riskCard = el("div", "dshm-sec-card");
      riskCard.setAttribute("data-role", "rescue-risk-evidence");
      riskCard.appendChild(el("div", "dshm-sec-section-title", "风险判断与建议（" + rescueRiskEvidence.length + " 项）"));
      riskCard.appendChild(el("div", "dshm-sec-sub", "以下证据来自实际下发的启动图对比、失败页派生提示或宿主 loader 失败诊断；正常插件不会被列入。恢复/卸载前请保持这些插件停用。"));
      for (var rr = 0; rr < rescueRiskEvidence.length; rr += 1) {
        var riskGroup = rescueRiskEvidence[rr] || {};
        var riskBox = el("div", "dshm-sec-item");
        riskBox.setAttribute("data-role", "rescue-risk-item");
        riskBox.setAttribute("data-id", String(riskGroup.id || ""));
        riskBox.appendChild(el("div", "dshm-sec-mono", String(riskGroup.name || riskGroup.id || "—") + " · id " + String(riskGroup.id || "—") + " · 版本 " + String(riskGroup.version || "unknown") + (riskGroup.packageName && riskGroup.packageName !== riskGroup.id ? " · 包名 " + String(riskGroup.packageName) : "")));
        var riskItems = Array.isArray(riskGroup.items) ? riskGroup.items : [];
        for (var ri = 0; ri < riskItems.length; ri += 1) {
          var riskItem = riskItems[ri] || {};
          riskBox.appendChild(el("div", "dshm-sec-sub", "【" + pluginRiskLabel(riskItem.category, riskItem.label) + "】证据来源：" + String(riskItem.source || "—") + "；" + String(riskItem.evidence || "") + "；建议：" + String(riskItem.action || riskGroup.action || "保持停用并建议卸载该插件；冷重启后确认。")));
        }
        riskCard.appendChild(riskBox);
      }
      card.appendChild(riskCard);
    }
    if (data.bootDiagnosis && data.bootDiagnosis.ok === false) {
      card.appendChild(el("div", "dshm-sec-note", "启动图诊断不可用（" + String(data.bootDiagnosis.reason || "unknown") + "）；以下风险仅基于失败页/宿主诊断可用证据。"));
    }
    card.appendChild(el("div", "", "疑似故障插件的 loader 行（仅展示可操作项；未映射真实 entry id 的候选已拒绝写入）："));
    var list = el("ul", "dshm-sec-list");
    list.setAttribute("data-scroll-key", "rescue-plugin-list");
    var actionable = 0;
    for (var i = 0; i < entries.length; i += 1) {
      var entry = entries[i] || {};
      if (entry.actionable !== true) continue;
      actionable += 1;
      var entryId = String(entry.id || "");
      var selected = model.selectedEntry === entryId;
      var item = el("li", "dshm-sec-item dshm-sec-selectable" + (selected ? " dshm-sec-selected" : ""));
      item.setAttribute("role", "radio");
      item.setAttribute("aria-checked", selected ? "true" : "false");
      item.setAttribute("aria-label", "选择插件 " + String(entry.name || entry.packageName || entryId));
      item.tabIndex = 0;
      if (!writable || model.busy || taskBusy()) item.setAttribute("aria-disabled", "true");
      var radio = el("input", "dshm-sec-checkbox");
      radio.type = "radio";
      radio.name = "dshm-sec-entry";
      radio.value = entryId;
      radio.checked = selected;
      radio.disabled = !writable || model.busy || taskBusy();
      (function (id, radioNode, itemNode) {
        function select() {
          if (!writable || model.busy || taskBusy()) return;
          model.selectedEntry = id;
          renderPanel();
        }
        radioNode.addEventListener("change", function () { model.selectedEntry = id; renderPanel(); });
        itemNode.addEventListener("click", function (event) {
          if (event && (event.target === radioNode || (event.target && event.target.tagName === "INPUT"))) return;
          select();
        });
        itemNode.addEventListener("keydown", function (event) {
          if (!event) return;
          if (event.key === "Enter" || event.key === " " || event.key === "Spacebar") {
            event.preventDefault();
            select();
          }
        });
      })(entryId, radio, item);
      var meta = el("div", "");
      meta.appendChild(el("div", "dshm-sec-mono", String(entry.id || "?")));
      var entryRisk = rescueRiskForEntry(entry);
      meta.appendChild(el("div", "dshm-sec-sub", "package=" + String(entry.packageName || "-") + " · name=" + String(entry.name || "-") + " · 版本=" + String(entry.version || "-") + " · 风险=" + (entryRisk ? String(entryRisk.name || entryRisk.id || "有故障证据") + "（" + (Array.isArray(entryRisk.categories) ? entryRisk.categories.map(function (category) { return pluginRiskLabel(category); }).join("/") : "有故障证据") + "）" : String(entry.risk || "-"))));
      item.appendChild(radio);
      item.appendChild(meta);
      list.appendChild(item);
    }
    if (actionable === 0) {
      card.appendChild(el("div", "dshm-sec-note", "没有可操作的第三方插件行。救援只处理用户明确选择、且能证明 id 映射的第三方行；不会停用自己、@deepseek-ai/* 内置或无法确认的核心行。"));
    } else {
      card.appendChild(list);
    }
    var row = el("div", "dshm-sec-row");
    row.appendChild(button("停用选中行（单层写入）", {
      primary: true,
      disabled: !writable || taskBusy(),
      title: writable ? "写入 .dshm-plugin-rows.yml；写入后需冷重启；不会自动叠加 home patch 或 bundles 层" : "当前为只读/不可用状态",
      onClick: disableSelected
    }));
    row.appendChild(button("回滚本插件救援写入", {
      disabled: !writable || taskBusy(),
      title: writable ? "只删除本插件精确标记块；回滚可能重新启用故障插件" : "当前为只读/不可用状态",
      onClick: restoreRescue
    }));
    var rescueRefresh = button("刷新状态", { disabled: model.busy, onClick: refreshState });
    rescueRefresh.setAttribute("data-role", "rescue-refresh");
    row.appendChild(rescueRefresh);
    card.appendChild(row);
    card.appendChild(el("div", "dshm-sec-note", "救援每次只执行一个经确认的写入层：默认仅写 profile 的 .dshm-plugin-rows.yml（单层）。不会在 rows 失败后自动升级到 home patch 或 bundles 层。写入成功不代表故障已修复；请冷重启，重启后回到本面板确认 loader 行已 disabled。"));
    body.appendChild(card);
  }

  function backupWriteAllowed(backup, coexist) {
    try {
      var cs = coexist && typeof coexist.state === "string" ? coexist.state : "";
      return !!(backup && backup.writeAllowed === true && coexist && coexist.writeAllowed === true && cs === "absent");
    } catch (error) { return false; }
  }

  function restoreGate() {
    if (!backupDetailsReady()) return { enabled: false, reason: "完整备份状态尚未确认" };
    var backup = backupState();
    var gate = backup && backup.restoreWriteGate;
    if (gate && gate.enabled === true) return { enabled: true, reason: "" };
    return {
      enabled: false,
      reason: (gate && gate.reason) || "Host 未返回恢复写入状态；为安全起见按关闭处理",
    };
  }

  function coexistLabel(state) {
    if (state === "absent") return "已移除";
    if (state === "enabled") return "仍存在并启用";
    if (state === "disabled") return "仍存在但已停用";
    if (state === "registered-unmounted") return "仍存在，未挂载";
    return "状态未知";
  }

  function fmtTimeText(value) {
    try {
      var d = new Date(value);
      if (isNaN(d.getTime())) return "—";
      function p(n) { return n < 10 ? "0" + n : String(n); }
      return d.getFullYear() + "-" + p(d.getMonth() + 1) + "-" + p(d.getDate()) + " " + p(d.getHours()) + ":" + p(d.getMinutes());
    } catch (error) { return "—"; }
  }

  function setBackupMessage(text, tone) {
    model.backupMessage = String(text || "");
    model.backupTone = tone || "";
    renderPanel();
  }

  var TRIGGER_SOURCE_LABELS = {
    "user-manual": "手动备份",
    "startup-baseline": "启动自动基线",
    "answer-complete": "回答完成后备份",
    "startup-catchup": "下次启动补备",
    "host-loader-failure": "历史记录：异常抢备（旧版本宿主插件失败触发）",
    "user-emergency-normal": "手动紧急备份（紧急救援状态）",
    "user-emergency-failure-page": "手动紧急备份（失败页）",
    "restore-pre-snapshot": "恢复前安全快照",
  };

  function triggerSourceText(item) {
    var source = item && item.triggerSource ? String(item.triggerSource) : "";
    if (!source) return "历史备份，来源未记录";
    return "来源：" + String(TRIGGER_SOURCE_LABELS[source] || source);
  }

  function durationText(ms) {
    var value = Number(ms);
    if (!isFinite(value) || value < 0) return "—";
    if (value >= 3600000) return Math.round(value / 3600000) + " 小时";
    if (value >= 60000) return Math.round(value / 60000) + " 分钟";
    return Math.round(value / 1000) + " 秒";
  }

  function answerProgressText(settings, fallbackEvery) {
    var progress = settings.answerProgress;
    if (!progress || typeof progress !== "object") return "已累计 — / — 次有效回答（Host 未返回计数）";
    var count = Number(progress.count);
    var threshold = Number(progress.threshold);
    var remaining = Number(progress.remaining);
    if (!isFinite(threshold) || threshold <= 0) threshold = fallbackEvery;
    var text = "有效回答计数：—（Host 未返回完整计数）";
    if (isFinite(count) && count >= 0 && isFinite(threshold)) {
      text = "已累计 " + count + " / " + threshold + " 次有效回答";
      if (progress.thresholdMet === true || (isFinite(remaining) && remaining <= 0)) {
        text += progress.pendingMarker ? "；已达阈值，存在待处理标记（等待可追溯事件/任务，不会重复计数）" : "；已达阈值，下一次有效回答结束/启动补备时触发自动备份";
      } else if (isFinite(remaining)) text += "；还差 " + Math.max(0, remaining) + " 次将触发自动备份";
      else text += "；阈值达成后将触发自动备份";
    }
    if (progress.lastCounted) text += " · 最近计数：" + (typeof progress.lastCounted === "object" ? fmtTimeText(progress.lastCounted.at || progress.lastCounted.time || "") : String(progress.lastCounted));
    return text;
  }

  function incrementalProgressText(settings, fallbackEvery) {
    var progress = settings.incrementalProgress;
    if (!progress || typeof progress !== "object") return "增量链进度：—（Host 未返回）";
    var every = Number(progress.incrementalEvery);
    if (!isFinite(every) || every < 1) every = fallbackEvery;
    var subtype = String(progress.headSubtype || "").toLowerCase();
    var label = progress.headFile ? String(progress.headFile).split("/").pop() : "";
    var type = subtype === "full" ? "全量基线" : (subtype === "incremental" ? "增量基线" : "");
    var head = type ? type + (label ? " " + label : "") : (label || "—");
    var text = "当前链：" + head + (progress.chainId ? "（链 " + String(progress.chainId) + "）" : "") + "；每 " + every + " 个增量后全量";
    var since = Number(progress.incrementalsSinceFull);
    if (isFinite(since) && since >= 0) text += "；已累计 " + since + " 个增量";
    var nextFull = progress.nextIsFull === true || String(progress.nextSubtype || "").toLowerCase() === "full";
    var index = progress.nextIndex;
    text += "；下一次自动备份将生成：" + (nextFull ? "全量基线" : "增量基线" + (index !== undefined && index !== null ? "（第 " + String(index) + " / " + every + " 个增量）" : ""));
    if (progress.note) text += " · " + String(progress.note);
    return text;
  }

  function refreshAutoProgress() {
    var backup = backupState();
    if (!backup || !backup.settings) return;
    var body = model.panel.body;
    function update(role, format) {
      var node = body.querySelector('[data-role="' + role + '"]');
      if (!node) return;
      var text = format(backup.settings, Number(node.getAttribute("data-default-every")));
      if (node.textContent !== text) node.textContent = text;
    }
    update("answer-progress", answerProgressText);
    update("incremental-progress", incrementalProgressText);
  }

  function renderAutoBackupSettings(body, backup, writeAllowed) {
    var settings = backup && backup.settings && typeof backup.settings === "object" ? backup.settings : null;
    var emergency = model.emergency === true;
    var card = el("div", "dshm-sec-card");
    card.setAttribute("data-role", "auto-backup-settings");
    card.appendChild(el("div", "dshm-sec-section-title", "自动备份与清理"));
    if (emergency) card.appendChild(el("div", "dshm-sec-note", "紧急救援状态：自动备份与清理设置只读；不影响紧急备份和救援入口。"));
    if (!settings) {
      card.appendChild(el("div", "dshm-sec-sub", "状态未知（Host 未返回自动备份设置）"));
      body.appendChild(card);
      return;
    }
    if (settings.corrupt === true || settings.configCorrupt === true || (settings.paused === true && settings.pausedReason)) {
      card.appendChild(el("div", "dshm-sec-note dshm-sec-note-error",
        "设置损坏或配置异常：自动备份与自动清理已暂停；" + (emergency ? "手动备份与手动紧急备份仍可用。" : "手动备份仍可用。") + "原因：" +
        String(settings.loadError || settings.configError || settings.pausedReason || "未知")));
    }
    var auto = settings.autoBackup && typeof settings.autoBackup === "object" ? settings.autoBackup : {};
    var cleanup = settings.cleanup && typeof settings.cleanup === "object" ? settings.cleanup : {};
    var keep = cleanup.keep && typeof cleanup.keep === "object" ? cleanup.keep : {};
    var editable = !emergency && writeAllowed && settings.taskBusy !== true && !taskBusy();
    function rangeFallback(raw, minValue, maxValue) {
      var lo = minValue;
      var hi = maxValue;
      if (raw && typeof raw === "object") {
        var rawMin = Number(raw.min);
        var rawMax = Number(raw.max);
        if (isFinite(rawMin) && rawMin >= 1) lo = rawMin;
        if (isFinite(rawMax) && rawMax >= lo) hi = rawMax;
      }
      return { min: lo, max: hi };
    }
    function everyValue(raw, fallback, range) {
      var value = Number(raw);
      if (!isFinite(value) || Math.floor(value) !== value || value < range.min || value > range.max) return fallback;
      return value;
    }
    var answerRange = rangeFallback(settings.answerEveryRange, 1, 20);
    var incrementalRange = rangeFallback(settings.incrementalEveryRange, 1, 20);
    var answerDefault = everyValue(settings.answerEveryDefault, 3, answerRange);
    var incrementalDefault = everyValue(settings.incrementalEveryDefault, 5, incrementalRange);
    var answerEveryValue = everyValue(auto.answerEvery, answerDefault, answerRange);
    var incrementalEveryValue = everyValue(auto.incrementalEvery, incrementalDefault, incrementalRange);
    var sourceLabel = settings.source === "ui-file"
      ? "UI 设置文件"
      : (settings.source === "legacy-config" ? "旧 config.json 初始值" : "新安装默认值");
    card.appendChild(el("div", "dshm-sec-sub",
      "设置来源：" + sourceLabel + (settings.uiFilePresent === true ? "（backup-settings.json 为权威来源）" : "（首次保存后 backup-settings.json 成为权威来源）")));
    // r19.18：按“基本开关／回答频率／增量周期／高级清理”分组；使用普通浅色卡片/输入/按钮，不使用内部滚动卡片。
    var basicGroup = collapseGroup("auto-basic", "基本开关", false);
    // r19.18：自动备份独立子视图默认只展开“基本开关”；回答频率、增量周期与高级清理默认折叠，内容由普通主体滚动容器纵向滚动。
    var answerGroup = collapseGroup("auto-answer", "回答频率", true);
    var incrementalGroup = collapseGroup("auto-incremental", "增量周期", true);
    var advancedGroup = collapseGroup("auto-advanced", "高级清理", true, { forceOpen: false });
    card.appendChild(basicGroup.wrap);
    card.appendChild(answerGroup.wrap);
    card.appendChild(incrementalGroup.wrap);
    card.appendChild(advancedGroup.wrap);
    function choiceBox(role, label, checked, disabled) {
      var wrap = el("label", "dshm-sec-switch");
      var box = document.createElement("input");
      box.type = "checkbox";
      box.setAttribute("data-role", role);
      box.checked = checked === true;
      box.disabled = disabled === true;
      wrap.appendChild(box);
      wrap.appendChild(el("span", "", label));
      return { wrap: wrap, box: box };
    }
    var enabledBox = choiceBox("auto-enabled", "自动备份总开关", auto.enabled, !editable);
    basicGroup.body.appendChild(enabledBox.wrap);
    var afterBox = choiceBox("after-answer", "回答完成后备份", auto.afterAnswer, !editable);
    basicGroup.body.appendChild(afterBox.wrap);
    var startupBox = choiceBox("startup-catchup", "下次启动补备", auto.startupCatchup, !editable);
    basicGroup.body.appendChild(startupBox.wrap);
    basicGroup.body.appendChild(el("div", "dshm-sec-sub", "总开关默认关闭；手动备份和紧急备份不受总开关影响。开启后才启用回答计数、启动补备和自动清理。"));
    var workspaceFilesBox = choiceBox("include-workspace-files", "包含工作区文件（手动备份和自动备份）",
      !emergency && model.workspaceScopeDraft !== null ? model.workspaceScopeDraft : includesWorkspaceFiles(settings), !editable);
    workspaceFilesBox.box.addEventListener("change", function () { model.workspaceScopeDraft = workspaceFilesBox.box.checked === true; });
    basicGroup.body.appendChild(workspaceFilesBox.wrap);
    basicGroup.body.appendChild(el("div", "dshm-sec-sub", "默认开启。关闭后新建的手动备份和自动备份不含工作区文件；用这些备份恢复不会还原或修改工作区文件。保存不会更改已有备份。"));
    basicGroup.body.appendChild(el("div", "dshm-sec-note", WORKSPACE_FORCED_BACKUP_NOTICE));
    function everyField(role, label, value, range, target) {
      var field = el("div", "dshm-sec-field");
      field.appendChild(el("label", "", label));
      var input = document.createElement("input");
      input.type = "number";
      input.min = String(range.min);
      input.max = String(range.max);
      input.step = "1";
      // 同时显式写入属性：真实浏览器中 IDL 属性会反射为属性；这里显式 setAttribute 便于
      // 静态/无反射 DOM 环境读取，并保证表单校验/无障碍属性在 HTML 层可见。
      input.setAttribute("min", String(range.min));
      input.setAttribute("max", String(range.max));
      input.setAttribute("step", "1");
      input.setAttribute("inputmode", "numeric");
      input.className = "dshm-sec-input";
      input.setAttribute("data-role", role);
      input.value = String(value);
      input.disabled = !editable;
      field.appendChild(input);
      (target || card).appendChild(field);
      return input;
    }
    everyField("answer-every", "每几次有效回答备份一次（" + answerRange.min + "–" + answerRange.max + "，默认 " + answerDefault + "）", answerEveryValue, answerRange, answerGroup.body);
    everyField("incremental-every", "增量周期：每几个增量后生成新的全量基线（" + incrementalRange.min + "–" + incrementalRange.max + "，默认 " + incrementalDefault + "）", incrementalEveryValue, incrementalRange, incrementalGroup.body);
    answerGroup.body.appendChild(el("div", "dshm-sec-sub", "有效回答阈值：默认 3，范围 1–20；按回答完整结束事件累计，达到阈值后触发一次自动备份。启动补备也受阈值/可追溯事件约束；打开安全中心、切后台或重进页面不会触发备份。"));
    answerGroup.body.appendChild(el("div", "dshm-sec-sub", "有效回答阈值为 1 时：每 1 次有效回答完整结束且会话稳定后都会触发自动备份（仍受可追溯事件与任务互斥约束）。"));
    incrementalGroup.body.appendChild(el("div", "dshm-sec-sub", "增量周期：默认 5，范围 1–20；1 = 每次自动备份都生成独立全量基线（关闭增量收益）。每积累 N 个增量后生成新的全量基线。"));
    incrementalGroup.body.appendChild(el("div", "dshm-sec-sub", "修改阈值不会立即触发备份或删除旧文件；保存设置不触发备份；阈值修改不清空已累计计数；老用户缺失字段默认 3/5。"));
    var answerProgressNode = el("div", "dshm-sec-sub", answerProgressText(settings, answerEveryValue));
    answerProgressNode.setAttribute("data-role", "answer-progress");
    answerProgressNode.setAttribute("data-default-every", String(answerEveryValue));
    answerGroup.body.appendChild(answerProgressNode);
    var incrementalProgressNode = el("div", "dshm-sec-sub", incrementalProgressText(settings, incrementalEveryValue));
    incrementalProgressNode.setAttribute("data-role", "incremental-progress");
    incrementalProgressNode.setAttribute("data-default-every", String(incrementalEveryValue));
    incrementalGroup.body.appendChild(incrementalProgressNode);
    var scopeField = el("div", "dshm-sec-field");
    scopeField.appendChild(el("label", "", "清理范围"));
    var scopeSelect = document.createElement("select");
    scopeSelect.className = "dshm-sec-input";
    scopeSelect.setAttribute("data-role", "cleanup-scope");
    scopeSelect.disabled = !editable;
    var scopeOptions = [
      ["A", "A：仅清理旧自动基线（baseline）"],
      ["B", "B：分类型清理 baseline 和 emergency（默认；manual/pre-restore 不自动删除）"],
      ["C", "C：包含 manual 和 pre-restore（切换需 Host 校验的显式确认）"],
    ];
    for (var si = 0; si < scopeOptions.length; si += 1) {
      var option = document.createElement("option");
      option.value = scopeOptions[si][0];
      option.textContent = scopeOptions[si][1];
      scopeSelect.appendChild(option);
    }
    scopeSelect.value = String(cleanup.scope || "B");
    scopeField.appendChild(scopeSelect);
    advancedGroup.body.appendChild(scopeField);
    advancedGroup.body.appendChild(el("div", "dshm-sec-sub", BACKUP_CLEANUP_GUIDE_TEXT));
    function keepField(role, label, value) {
      var field = el("div", "dshm-sec-field");
      field.appendChild(el("label", "", label));
      var input = document.createElement("input");
      input.type = "number";
      input.min = "0";
      input.step = "1";
      input.setAttribute("min", "0");
      input.setAttribute("step", "1");
      input.className = "dshm-sec-input";
      input.setAttribute("data-role", role);
      input.value = value === null || value === undefined ? "" : String(value);
      input.placeholder = role === "keep-manual" || role === "keep-pre-restore" ? "C 范围需填写 0-100" : "0-100";
      input.disabled = !editable;
      field.appendChild(input);
      advancedGroup.body.appendChild(field);
      return input;
    }
    keepField("keep-manual", "手动备份保留份数", keep.manual);
    keepField("keep-baseline", "自动基线保留份数", keep.baseline);
    keepField("keep-emergency", "异常抢备保留份数", keep.emergency);
    keepField("keep-pre-restore", "恢复前备份保留份数", keep["pre-restore"]);
    advancedGroup.body.appendChild(el("div", "dshm-sec-note", "保留份数允许输入 0：0 表示后续清理时不保留该类型的旧备份；本次新创建并验证成功的新备份仍会保留，保存设置不会立即删除任何备份，也不会把最后一个刚验证成功的可用恢复点删空。"));
    var needConfirm = cleanup.scope !== "C";
    var confirmBox = choiceBox("scope-c-confirm", "我了解切换到 C 后，手动备份和恢复前备份也可能被自动删除", false, !editable || !needConfirm);
    confirmBox.wrap.style.display = needConfirm ? "none" : "none";
    scopeSelect.addEventListener("change", function () {
      var show = needConfirm && String(scopeSelect.value) === "C";
      confirmBox.wrap.style.display = show ? "" : "none";
      if (!show) confirmBox.box.checked = false;
    });
    advancedGroup.body.appendChild(confirmBox.wrap);
    advancedGroup.body.appendChild(el("div", "dshm-sec-sub", "从 A/B 切换到 C 必须勾选确认，并由 Host 独立校验 confirmScopeC；未确认时拒绝保存。"));
    var saveRow = el("div", "dshm-sec-row");
    var saveButton = button("保存自动备份与清理设置", {
      primary: true,
      disabled: !editable,
      title: emergency ? "紧急态设置只读" : (editable ? "保存到 Host 私有设置文件并重新读取权威状态" : "当前不可编辑或任务运行中"),
      onClick: saveAutoBackupSettings
    });
    saveButton.setAttribute("data-act", "save-backup-settings");
    saveRow.appendChild(saveButton);
    card.appendChild(saveRow);
    card.appendChild(el("div", "dshm-sec-sub", "降低保留份数不会立即删除文件，只会在下一次符合条件的新备份成功后生效。"));
    var answerEvent = settings.answerEvent && typeof settings.answerEvent === "object" ? settings.answerEvent : null;
    if (answerEvent && answerEvent.available === true) {
      advancedGroup.body.appendChild(el("div", "dshm-sec-sub",
        "回答完成事件：已订阅 " + String(answerEvent.eventName || "session/event") + "（" + String(answerEvent.triggerCondition || "") + "）"));
    } else {
      advancedGroup.body.appendChild(el("div", "dshm-sec-note dshm-sec-note-error",
        "回答完成事件不可用：" + String((answerEvent && answerEvent.reason) || "未订阅") + "；已保留下次启动补备，不会用退出事件冒充回答完成。"));
    }
    if (settings.lastAnswer && typeof settings.lastAnswer === "object") {
      advancedGroup.body.appendChild(el("div", "dshm-sec-sub",
        "最近回答完成触发：" + String(settings.lastAnswer.state || "unknown") + " · " + fmtTimeText(settings.lastAnswer.at) + (settings.lastAnswer.reason ? " · " + String(settings.lastAnswer.reason) : "")));
    }
    if (settings.lastStartup && typeof settings.lastStartup === "object" && settings.lastStartup.checkedAt) {
      advancedGroup.body.appendChild(el("div", "dshm-sec-sub",
        "最近启动补备检查：" + fmtTimeText(settings.lastStartup.checkedAt) + " · " + (settings.lastStartup.needed ? "需要补备" : "无需补备") + " · " + String((settings.lastStartup.reasons || []).join("；"))));
    }
    var lastCleanup = settings.lastCleanup && typeof settings.lastCleanup === "object" ? settings.lastCleanup : null;
    if (lastCleanup) {
      var removed = Array.isArray(lastCleanup.removed) ? lastCleanup.removed : [];
      var failed = Array.isArray(lastCleanup.failed) ? lastCleanup.failed : [];
      var residual = Array.isArray(lastCleanup.residual) ? lastCleanup.residual : [];
      var protectedList = Array.isArray(lastCleanup.protected) ? lastCleanup.protected : [];
      var summary = "最近清理（" + String(lastCleanup.scope || "—") + "）：已删除 " + removed.length + " 个，失败/未完全清理 " + failed.length + " 项，残留 " + residual.length + " 项，受保护 " + protectedList.length + " 项。";
      if (lastCleanup.paused === true && lastCleanup.reason) summary += " 原因：" + String(lastCleanup.reason);
      advancedGroup.body.appendChild(el("div", "dshm-sec-sub", summary));
      for (var fi = 0; fi < Math.min(5, failed.length); fi += 1) {
        var failure = failed[fi] || {};
        advancedGroup.body.appendChild(el("div", "dshm-sec-note dshm-sec-note-error",
          "清理未完成：" + String(failure.file || "—") + "（" + String(failure.error || "unknown") + (failure.partial === true ? "，旁文件残留" : "") + "）"));
      }
      for (var ri = 0; ri < Math.min(5, residual.length); ri += 1) {
        var res = residual[ri] || {};
        advancedGroup.body.appendChild(el("div", "dshm-sec-note dshm-sec-note-error",
          "旁文件残留：" + String(res.file || "—") + "（" + String(res.error || "unknown") + "）"));
      }
    }
    body.appendChild(card);
  }

  function returnToBackupFromAuto() {
    model.autoView = false;
    model.tab = "backup";
    model.previewView = false;
    model.restoreArmed = false;
    model.crossVersionAck = false;
    model.crossVersionAckKey = "";
    model.riskyPluginsAck = false;
    model.riskyPluginsAckKey = "";
    renderPanel();
    try {
      var backupTab = model.panel && model.panel.tabs ? model.panel.tabs.backup : null;
      if (backupTab && typeof backupTab.focus === "function") focusWithoutScroll(backupTab);
    } catch (error) {
      // ignore
    }
  }

  function renderAutoBackupView(body, backup, writeAllowed) {
    try {
      var view = el("div", "dshm-sec-auto-view");
      view.setAttribute("data-role", "auto-backup-view");
      view.setAttribute("data-section", "auto-backup");
      var top = el("div", "dshm-sec-row dshm-sec-auto-view-top");
      var back = button("← 返回备份/恢复", { onClick: returnToBackupFromAuto });
      back.className = "dshm-sec-btn dshm-sec-auto-view-back";
      back.setAttribute("data-act", "back-to-backup");
      back.setAttribute("data-role", "auto-backup-back");
      top.appendChild(back);
      view.appendChild(top);
      if (model.backupMessage) {
        var messageNode = el("div", "dshm-sec-note" + (model.backupTone === "error" ? " dshm-sec-note-error" : (model.backupTone === "ok" ? " dshm-sec-note-ok" : "")), model.backupMessage);
        messageNode.setAttribute("data-role", "auto-backup-message");
        view.appendChild(messageNode);
      }
      if (backupDetailsReady()) renderAutoBackupSettings(view, backup, writeAllowed);
      else {
        view.appendChild(el("div", "dshm-sec-note", model.backupStateError && !model.stateLoading ? "自动备份设置尚未确认，请刷新重试。" : "正在读取完整的自动备份设置…"));
        view.appendChild(button("刷新备份状态", { disabled: model.busy, onClick: refreshState }));
      }
      body.appendChild(view);
    } catch (error) {
      // 自动备份子视图渲染失败不得阻塞其他页面
      try { body.appendChild(el("div", "dshm-sec-note dshm-sec-note-error", "自动备份设置渲染失败；请返回备份/恢复后重试。")); } catch (_) { /* ignore */ }
    }
  }

  function readKeepInput(role, label) {
    var panelNode = model.panel && model.panel.panel ? model.panel.panel : null;
    var node = panelNode ? panelNode.querySelector('[data-role="' + role + '"]') : null;
    if (!node) return null;
    var raw = String(node.value === undefined || node.value === null ? "" : node.value).trim();
    if (raw === "") return null;
    if (!/^\d+$/.test(raw)) throw new Error(label + " 保留份数必须是 0-100 的整数");
    var value = Number(raw);
    if (!isFinite(value) || Math.floor(value) !== value || value < 0 || value > 100) {
      throw new Error(label + " 保留份数必须是 0-100 的整数");
    }
    return value;
  }

  function readEveryInput(role, label, fallbackMin, fallbackMax) {
    var panelNode = model.panel && model.panel.panel ? model.panel.panel : null;
    var node = panelNode ? panelNode.querySelector('[data-role="' + role + '"]') : null;
    if (!node) throw new Error("缺少" + label + "输入框");
    var min = fallbackMin;
    var max = fallbackMax;
    if (node.min !== undefined && node.min !== null && node.min !== "" && isFinite(Number(node.min))) min = Number(node.min);
    if (node.max !== undefined && node.max !== null && node.max !== "" && isFinite(Number(node.max))) max = Number(node.max);
    var raw = String(node.value === undefined || node.value === null ? "" : node.value).trim();
    if (!/^\d+$/.test(raw)) throw new Error(label + " 必须是 " + min + "-" + max + " 的整数");
    var value = Number(raw);
    if (!isFinite(value) || Math.floor(value) !== value || value < min || value > max) {
      throw new Error(label + " 必须是 " + min + "-" + max + " 的整数");
    }
    return value;
  }

  function settingsTargetMatches(saved, target) {
    try {
      if (!saved || typeof saved !== "object" || !target || typeof target !== "object") return false;
      if (!saved.autoBackup || !saved.cleanup || !saved.cleanup.keep) return false;
      if (includesWorkspaceFiles(saved) !== includesWorkspaceFiles(target)) return false;
      for (var i = 0; i < ["enabled", "afterAnswer", "startupCatchup"].length; i += 1) {
        var key = ["enabled", "afterAnswer", "startupCatchup"][i];
        if (saved.autoBackup[key] !== target.autoBackup[key]) return false;
      }
      // 阈值字段：老 Host/旧状态缺失时按默认 3/5 归一化比较，避免误报不一致。
      var everyDefaults = { answerEvery: 3, incrementalEvery: 5 };
      var everyKeys = ["answerEvery", "incrementalEvery"];
      for (var e = 0; e < everyKeys.length; e += 1) {
        var ekey = everyKeys[e];
        var sv = saved.autoBackup[ekey];
        var tv = target.autoBackup[ekey];
        if (sv === undefined || sv === null) sv = everyDefaults[ekey];
        if (tv === undefined || tv === null) tv = everyDefaults[ekey];
        if (Number(sv) !== Number(tv)) return false;
      }
      if (saved.cleanup.scope !== target.cleanup.scope) return false;
      var keepKeys = ["manual", "baseline", "emergency", "pre-restore"];
      for (var k = 0; k < keepKeys.length; k += 1) {
        var name = keepKeys[k];
        var a = saved.cleanup.keep[name];
        var b = target.cleanup.keep[name];
        var aNull = a === null || a === undefined;
        var bNull = b === null || b === undefined;
        if (aNull !== bNull) return false;
        if (!aNull && Number(a) !== Number(b)) return false;
      }
      return true;
    } catch (error) {
      return false;
    }
  }

  function saveAutoBackupSettings() {
    if (!backupDetailsReady()) { setBackupMessage("自动备份设置尚未确认，无法保存。", "warn"); return; }
    var backup = backupState();
    var settings = backup && backup.settings && typeof backup.settings === "object" ? backup.settings : null;
    if (!settings) { setBackupMessage("Host 未返回自动备份设置，无法保存。", "error"); return; }
    if (model.emergency === true) { setBackupMessage("紧急救援状态设置只读，不能保存自动备份设置。", "warn"); return; }
    if (taskBusy()) { setBackupMessage("已有任务进行中，请等待完成后再保存设置。", "warn"); return; }
    var panelNode = model.panel && model.panel.panel ? model.panel.panel : null;
    function checked(role) {
      var node = panelNode ? panelNode.querySelector('[data-role="' + role + '"]') : null;
      return !!(node && node.checked === true);
    }
    var scopeNode = panelNode ? panelNode.querySelector('[data-role="cleanup-scope"]') : null;
    var workspaceFilesNode = panelNode ? panelNode.querySelector('[data-role="include-workspace-files"]') : null;
    var scope = scopeNode ? String(scopeNode.value || "") : "";
    try {
      if (["A", "B", "C"].indexOf(scope) === -1) throw new Error("清理范围非法");
      var answerEvery = readEveryInput("answer-every", "有效回答备份阈值", 1, 20);
      var incrementalEvery = readEveryInput("incremental-every", "增量周期", 1, 20);
      var keepManual = readKeepInput("keep-manual", "手动备份");
      var keepBaseline = readKeepInput("keep-baseline", "自动基线");
      var keepEmergency = readKeepInput("keep-emergency", "异常抢备");
      var keepPre = readKeepInput("keep-pre-restore", "恢复前备份");
      if (keepBaseline === null || keepEmergency === null) throw new Error("自动基线与异常抢备必须填写有效正整数保留份数");
      if (scope === "C" && (keepManual === null || keepPre === null)) {
        throw new Error("C 范围必须为手动备份和恢复前备份填写有效正整数保留份数");
      }
      var currentScope = settings.cleanup && settings.cleanup.scope ? String(settings.cleanup.scope) : "B";
      var confirmC = checked("scope-c-confirm");
      if (scope === "C" && currentScope !== "C" && !confirmC) {
        throw new Error("切换到 C 必须勾选确认：手动备份和恢复前备份也可能被自动删除");
      }
      var payload = {
        includeWorkspaceFiles: workspaceFilesNode ? workspaceFilesNode.checked === true :
          (model.workspaceScopeDraft !== null ? model.workspaceScopeDraft : includesWorkspaceFiles(settings)),
        autoBackup: {
          enabled: checked("auto-enabled"),
          afterAnswer: checked("after-answer"),
          startupCatchup: checked("startup-catchup"),
          answerEvery: answerEvery,
          incrementalEvery: incrementalEvery
        },
        cleanup: {
          scope: scope,
          keep: {
            manual: keepManual,
            baseline: keepBaseline,
            emergency: keepEmergency,
            "pre-restore": keepPre
          }
        }
      };
      if (scope === "C") payload.confirmScopeC = confirmC === true;
      model.busy = true;
      setBackupMessage("正在保存自动备份与清理设置…", "warn");
      request("PUT", "/backup/api/settings", payload).then(function (response) {
        return refreshState().then(function (state) {
          var confirmedBackup = fullBackupState(state);
          if (!confirmedBackup || !confirmedBackup.settings) throw new Error("保存后未能重新读取 Host 权威状态");
          var saved = confirmedBackup.settings;
          var matched = settingsTargetMatches(saved, payload);
          if (matched && model.workspaceScopeDraft === payload.includeWorkspaceFiles) model.workspaceScopeDraft = null;
          if (saved.corrupt === true || saved.configCorrupt === true || saved.paused === true) {
            setBackupMessage("设置已保存，但自动任务当前仍暂停：" + String(saved.pausedReason || saved.loadError || saved.configError || "请查看状态"), "warn");
          } else if (!matched) {
            setBackupMessage("设置已保存，但 Host 权威状态与提交目标不一致；请刷新状态核对。", "warn");
          } else if (payload.autoBackup.enabled === false) {
            if (response && response.autoActive === true) {
              setBackupMessage("设置已保存，但 Host 仍报告自动备份处于活动状态；请刷新状态核对。", "warn");
            } else {
              setBackupMessage("设置已保存，自动备份已关闭。", "ok");
            }
          } else if (response && response.autoActive === true) {
            setBackupMessage("设置已保存并生效（已重新读取 Host 权威状态）。", "ok");
          } else {
            setBackupMessage("设置已保存，但未确认运行时生效；请刷新状态核对。", "warn");
          }
        });
      }).catch(function (error) {
        setBackupMessage("保存设置失败：" + errorMessage(error) + (error && error.code ? "（" + String(error.code) + "）" : ""), "error");
      }).then(function () {
        model.busy = false;
        renderPanel();
      });
    } catch (error) {
      setBackupMessage("保存设置失败：" + errorMessage(error), "error");
    }
  }

  function appendBackupCompleteness(card) {
    var text = "正在加载备份列表与诊断；健康基线及恢复可用性尚未确认。";
    if (model.backupStateError && !model.stateLoading) {
      text = "备份列表与诊断加载失败，健康基线及恢复可用性尚未确认：" + model.backupStateError + "（可刷新重试）";
    }
    var note = el("div", "dshm-sec-note", text);
    note.setAttribute("data-role", "backup-state-completeness");
    note.setAttribute("role", "status");
    card.appendChild(note);
  }

  function renderBackup(body) {
    var data = model.data || {};
    var backup = backupState();
    var coexist = backupCoexistence(backup);
    var have = !!(backup && backup.ok !== false && backup.unavailable !== true);
    var writeAllowed = backupWriteAllowed(backup, coexist);
    var writable = writeAllowed;
    // 类型说明为非核心内容，默认折叠，避免信息堆叠占据当前操作区。
    var kindGuideGroup = collapseGroup("backup-kind-guide", "四类后缀与清理说明（默认折叠）", true);
    renderBackupKindGuide(kindGuideGroup.body, "backup-tab");
    body.appendChild(kindGuideGroup.wrap);
    var card = el("div", "dshm-sec-card");
    card.setAttribute("data-section", "backup");
    card.appendChild(el("div", "dshm-sec-section-title", "备份与恢复"));
    var status = "正在连接备份服务…";
    var tone = "warn";
    if (have) {
      if (writable && backup.writeGateBusy === true) status = "备份服务在线 · 当前有写入任务占用";
      else if (writable) { status = "备份服务在线 · 可写入"; tone = "ok"; }
      else { status = "备份服务只读：" + String(backup.writeBlockedReason || (coexist && (coexist.reason || coexistLabel(coexist.state))) || "共存状态未知"); }
      if (model.backupStateError) { status += "（上次确认）"; tone = "warn"; }
    } else if (!model.stateLoading && model.backupStateError) {
      status = "备份状态读取失败：" + model.backupStateError;
      tone = "error";
    }
    card.appendChild(el("div", "dshm-sec-note" + (tone === "error" ? " dshm-sec-note-error" : (tone === "ok" ? " dshm-sec-note-ok" : "")), status));
    var backupRefresh = button("刷新备份状态", { disabled: model.busy, onClick: refreshState });
    backupRefresh.setAttribute("data-role", "backup-refresh");
    if (!have) {
      card.appendChild(backupRefresh);
      body.appendChild(card);
      if (model.taskHistory.length) {
        var cachedHistory = collapseGroup("backup-history", "其他历史结果与诊断", true);
        renderTaskHistory(cachedHistory.body);
        body.appendChild(cachedHistory.wrap);
      }
      return;
    }
    if (coexist && typeof coexist.state === "string" && coexist.state !== "absent" && !writeAllowed) {
      var knownCoexist = ["enabled", "disabled", "registered-unmounted"].indexOf(coexist.state) !== -1;
      card.appendChild(el("div", "dshm-sec-note dshm-sec-note-error",
        knownCoexist
          ? "检测到旧备份插件，备份写入处于共存只读模式。" + String(coexist.reason || "")
          : "旧备份插件状态未知，备份写入关闭。" + String(coexist.reason || "")));
    } else if (!coexist && !writeAllowed) {
      card.appendChild(el("div", "dshm-sec-note dshm-sec-note-error", "旧备份插件状态未知，备份写入关闭。"));
    }
    var core = backup.core || backup.versions || data.core || {};
    var coreVersion = core.coreVersion || core.version || backup.coreVersion || backup.version || "—";
    var nodeVersion = core.nodeVersion || backup.nodeVersion || "—";
    var meta = [["核心版本", coreVersion], ["Node 版本", nodeVersion], ["备份目录", backup.backupDir || "—"]];
    for (var m = 0; m < meta.length; m += 1) {
      var mr = el("div", "dshm-sec-row");
      mr.appendChild(el("strong", "", meta[m][0] + "："));
      mr.appendChild(el("span", "dshm-sec-mono", String(meta[m][1])));
      card.appendChild(mr);
    }
    var copyRow = el("div", "dshm-sec-row");
    copyRow.appendChild(button("复制备份目录", { disabled: !backup.backupDir, onClick: function () { copyBackupDir(backup.backupDir); } }));
    card.appendChild(copyRow);
    if (model.backupMessage) card.appendChild(el("div", "dshm-sec-note" + (model.backupTone === "error" ? " dshm-sec-note-error" : (model.backupTone === "ok" ? " dshm-sec-note-ok" : "")), model.backupMessage));
    card.appendChild(el("div", "dshm-sec-sub", BACKUP_PRIVACY_NOTICE));
    if (backup.settings && !includesWorkspaceFiles(backup.settings)) {
      card.appendChild(el("div", "dshm-sec-note", "当前设置：新建的手动备份和自动备份不含工作区文件。"));
    }
    card.appendChild(el("div", "dshm-sec-sub", model.emergency === true ? "紧急救援状态：紧急备份只在失败页/本面板紧急救援态提供；手动备份仍是全量 manual。" : "正常态只有手动备份（全量 manual）；紧急备份只在紧急救援界面/失败页提供。"));
    var ops = el("div", "dshm-sec-row");
    var taskState = model.task ? model.task.state : "";
    var manualLabel = taskState === "submitting" ? "正在提交…" : (taskState === "running" ? "备份中…" : "立即备份");
    ops.appendChild(button(manualLabel, { primary: true, disabled: !writeAllowed || backup.writeGateBusy === true || taskBusy(), onClick: startManualBackup }));
    // 紧急备份入口只在紧急救援状态出现；正常状态只提供 manual 手动备份。
    if (model.emergency === true) {
      var emergencyLabel = taskState === "submitting" ? "正在提交…" : (taskState === "running" ? "紧急备份中…" : (model.emergencyArmed ? "再次点击确认紧急备份" : "紧急备份"));
      var emergencyButton = button(emergencyLabel, { disabled: !writeAllowed || taskBusy(), onClick: startEmergencyBackup });
      emergencyButton.setAttribute("data-role", "emergency-backup");
      emergencyButton.setAttribute("data-act", "emergency-backup");
      ops.appendChild(emergencyButton);
    }
    ops.appendChild(backupRefresh);
    card.appendChild(ops);
    if (model.emergency === true && model.emergencyArmed) card.appendChild(el("div", "dshm-sec-note dshm-sec-note-error", "紧急备份强制包含工作区文件，也含明文聊天，不会标记为健康基线。再次点击确认按钮才会提交。"));
    if (backup.restore && backup.restore.pendingRestart === true) card.appendChild(el("div", "dshm-sec-note dshm-sec-note-error", "请立即冷重启，再核对会话、工作区和文件。"));
    if (backupDetailsReady() && backup.restore && backup.restore.lastResult && backup.restore.lastResult.ok === false && (!model.task || model.task.kind !== "restore")) {
      card.appendChild(el("div", "dshm-sec-note dshm-sec-note-error", "最近一次恢复失败，详见“其他历史结果与诊断”。"));
    }
    body.appendChild(card);
    if (!backupDetailsReady()) {
      appendBackupCompleteness(card);
      return;
    }
    var historyGroup = collapseGroup("backup-history", "其他历史结果与诊断", true);
    renderTaskHistory(historyGroup.body);
    body.appendChild(historyGroup.wrap);
    var base = backup.baseline || null;
    var baseCard = el("div", "dshm-sec-card");
    baseCard.appendChild(el("div", "", "最近健康基线"));
    if (!base) baseCard.appendChild(el("div", "dshm-sec-sub", "暂无基线"));
    else {
      baseCard.appendChild(el("div", "dshm-sec-mono", String(base.name || base.file || "—")));
      baseCard.appendChild(el("div", "dshm-sec-sub", "时间 " + fmtTimeText(base.createdAt) + " · 大小 " + formatSize(base.size) + " · " + (base.verified === true ? "内容一致性已确认（上次校验 " + fmtTimeText(base.verifiedAt) + "）" : "当前未重新校验")));
      baseCard.appendChild(el("div", "dshm-sec-sub", triggerSourceText(base)));
    }
    baseCard.appendChild(el("div", "", "最近手动备份"));
    var manual = backup.lastManual || null;
    baseCard.appendChild(el("div", "dshm-sec-sub", manual ? String(manual.name || manual.file || "—") + " · " + fmtTimeText(manual.createdAt) + " · " + formatSize(manual.size) + " · " + triggerSourceText(manual) : "暂无手动备份"));
    var emergency = backup.emergency || null;
    if (emergency) baseCard.appendChild(el("div", "dshm-sec-sub", "最近异常抢备：" + String(emergency.name || emergency.file || "—") + " · " + fmtTimeText(emergency.at || emergency.createdAt) + (emergency.size ? " · " + formatSize(emergency.size) : "") + " · " + triggerSourceText(emergency)));
    var lastPreRestore = backup.lastPreRestore || null;
    if (lastPreRestore) baseCard.appendChild(el("div", "dshm-sec-sub", "最近恢复前安全快照：" + String(lastPreRestore.name || lastPreRestore.file || "—") + " · " + fmtTimeText(lastPreRestore.createdAt) + " · " + triggerSourceText(lastPreRestore)));
    historyGroup.body.appendChild(baseCard);
    var hostDiag = backup.hostFailureDiagnosis && typeof backup.hostFailureDiagnosis === "object" ? backup.hostFailureDiagnosis : null;
    if (hostDiag) {
      var diagCard = el("div", "dshm-sec-card");
      diagCard.setAttribute("data-role", "host-failure-diagnosis");
      diagCard.appendChild(el("div", "", "最近一次宿主插件失败诊断"));
      diagCard.appendChild(el("div", "dshm-sec-sub",
        "结论：" + (hostDiag.decision === "triggered"
          ? "历史记录：旧版本曾按 fiber.state=3 自动触发异常抢备（当前版本不再自动触发）"
          : hostDiag.decision === "diagnostic-only"
            ? "仅诊断（不自动触发备份）"
            : "无失败条目")));
      if (hostDiag.reason) diagCard.appendChild(el("div", "dshm-sec-sub", "原因：" + String(hostDiag.reason)));
      if (hostDiag.triggerSource) diagCard.appendChild(el("div", "dshm-sec-sub", triggerSourceText({ triggerSource: hostDiag.triggerSource })));
      if (hostDiag.at) diagCard.appendChild(el("div", "dshm-sec-sub", "原始诊断时间 " + fmtTimeText(hostDiag.at)));
       var failedItems = Array.isArray(hostDiag.failedEntries) ? hostDiag.failedEntries : [];
      for (var hf = 0; hf < failedItems.length; hf += 1) {
        var fi = failedItems[hf] || {};
        diagCard.appendChild(el("div", "dshm-sec-sub", "诊断条目（fiber.state=3，仅记录诊断）：" + String(fi.name || fi.id || "—") + " · state " + String(fi.state || "—")));
      }
      var noFiberItems = Array.isArray(hostDiag.noFiberEntries) ? hostDiag.noFiberEntries : [];
      if (noFiberItems.length) {
        var noFiberNames = [];
        for (var nf = 0; nf < noFiberItems.length && noFiberNames.length < 8; nf += 1) {
          var nfi = noFiberItems[nf] || {};
          var nfName = String(nfi.name || nfi.id || "").trim();
          if (nfName) noFiberNames.push(nfName);
        }
        diagCard.appendChild(el("div", "dshm-sec-sub", "仅诊断条目（no-fiber，不触发备份）：" + String(noFiberItems.length) + " 个" + (noFiberNames.length ? "：" + noFiberNames.join("、") : "")));
      }
      if (hostDiag.emergency && hostDiag.emergency.started === true) {
        diagCard.appendChild(el("div", "dshm-sec-sub", "历史记录：旧版本曾提交异常抢备任务：" + String(hostDiag.emergency.jobId || "—")));
      } else if (hostDiag.emergency) {
        diagCard.appendChild(el("div", "dshm-sec-sub", "未提交异常抢备：" + String(hostDiag.emergency.reason || "—")));
      }
      historyGroup.body.appendChild(diagCard);
    }
    var bootDiag = backup.bootGraphDiagnosis && typeof backup.bootGraphDiagnosis === "object" ? backup.bootGraphDiagnosis : null;
    if (bootDiag) {
      var bootCard = el("div", "dshm-sec-card");
      bootCard.setAttribute("data-role", "boot-graph-diagnosis");
      bootCard.appendChild(el("div", "", "最近一次启动图结构诊断（响应级事后诊断，不构成防篡改/隔离保证）"));
      bootCard.appendChild(el("div", "dshm-sec-sub", "说明：这是响应级事后结构诊断，不是防篡改或恶意插件隔离边界；同进程插件可能影响 clientModules.graph() 或绕过检测，且不覆盖所有注入方式。"));
      var implicatedForConclusion = Array.isArray(bootDiag.implicated) ? bootDiag.implicated : [];
      var bootConclusion = bootDiag.ok === false
        ? "诊断不可用：" + String(bootDiag.reason || "unknown")
        : bootDiag.tamperDetected === true
          ? ((implicatedForConclusion.length > 0 ? "检测到启动图结构异常并存在直接证据插件：" : "检测到启动图结构变化（未找到可直接归因的第三方插件）：") +
            "重定向 " + String(bootDiag.redirectCount || 0) + "，受影响条目 " + String(bootDiag.affectedEntryCount || 0) +
            "，缺失行 " + String(bootDiag.missingRowCount || 0) + "，新增行 " + String(bootDiag.addedRowCount || 0) +
            "，字段变化 " + String(bootDiag.fieldChangeCount || 0) + "，batch 异常 " + String(bootDiag.batchAnomalyCount || 0) +
            "，未归因异常 " + String(bootDiag.unattributedCount || 0))
          : "未发现启动图结构异常（下发条目 " + String(bootDiag.servedRowCount || 0) + " 个）";
      bootCard.appendChild(el("div", "dshm-sec-sub", "结论：" + bootConclusion));
      if (bootDiag.pristineAvailable === false) bootCard.appendChild(el("div", "dshm-sec-sub", "说明：未能读取原始启动图，仅按行 id 与 bundle 地址一致性判断；无法识别“仅被移除的行”。"));
      var implicatedList = Array.isArray(bootDiag.implicated) ? bootDiag.implicated : [];
      for (var bi = 0; bi < implicatedList.length; bi += 1) {
        var impl = implicatedList[bi] || {};
        var implItems = Array.isArray(impl.items) ? impl.items : [];
        bootCard.appendChild(el("div", "dshm-sec-sub", "直接肇事证据（建议对象）：" + String(impl.pluginId || "—")));
        for (var bj = 0; bj < implItems.length; bj += 1) {
          var br = implItems[bj] || {};
          bootCard.appendChild(el("div", "dshm-sec-sub",
            "【" + pluginRiskLabel(br.category, br.label) + "】证据来源：" + String(br.source || "—") + "；" + String(br.evidence || "") + "；建议：" + String(br.action || "保持停用并建议卸载该插件；冷重启后确认启动图恢复。")));
        }
      }
      var affectedList = Array.isArray(bootDiag.affectedEntries) ? bootDiag.affectedEntries : [];
      for (var afi = 0; afi < affectedList.length; afi += 1) {
        var affected = affectedList[afi] || {};
        var affectedItems = Array.isArray(affected.items) ? affected.items : [];
        bootCard.appendChild(el("div", "dshm-sec-sub", "受影响条目（非肇事认定）：" + String(affected.pluginId || "—") + (affected.missingRow === true ? "（原始行缺失）" : "")));
        for (var afj = 0; afj < affectedItems.length; afj += 1) {
          var afItem = affectedItems[afj] || {};
          bootCard.appendChild(el("div", "dshm-sec-sub",
            "【" + pluginRiskLabel(afItem.category, afItem.label) + "】证据来源：" + String(afItem.source || "—") + "；" + String(afItem.evidence || "") + "；建议：" + String(afItem.action || "受影响条目：责任插件未确定，不要仅凭受影响状态自动停用或卸载；检查启动图/日志并冷重启后确认。")));
        }
      }
      var unattributedList = Array.isArray(bootDiag.unattributedAnomalies) ? bootDiag.unattributedAnomalies : [];
      for (var uai = 0; uai < unattributedList.length && uai < 30; uai += 1) {
        var unattr = unattributedList[uai] || {};
        bootCard.appendChild(el("div", "dshm-sec-sub",
          "未归因异常：" + String(unattr.label || unattr.category || "结构异常") + "；证据来源：" + String(unattr.source || "—") + "；" + String(unattr.evidence || "") + "；建议：" + String(unattr.action || "责任插件未确定；不要自动卸载任何插件；冷重启后复核。")));
      }
      historyGroup.body.appendChild(bootCard);
    }
    renderRestoreResult(historyGroup.body, backup);
    if (!(backup.restore && (backup.restore.lastResult || backup.restore.pendingRestart === true))) {
      var emptyResult = el("div", "dshm-sec-card");
      emptyResult.setAttribute("data-section", "restore-result");
      emptyResult.appendChild(el("div", "", "最近一次恢复结果"));
      emptyResult.appendChild(el("div", "dshm-sec-sub", "暂无恢复记录。完成一次恢复后，这里会显示成功或失败的摘要和可展开的详细路径。"));
      historyGroup.body.appendChild(emptyResult);
    }
    if (model.previewView && model.preview) { renderPreviewView(body, backup, writable); return; }

    var allItems = Array.isArray(backup.backups) ? backup.backups.slice() : [];
    var servedChains = Array.isArray(backup.chains) ? backup.chains : [];
    var chainSummaryById = {};
    var servedHasSummary = {};
    for (var sc = 0; sc < servedChains.length; sc += 1) {
      if (servedChains[sc] && typeof servedChains[sc].chainId === "string") {
        chainSummaryById[servedChains[sc].chainId] = servedChains[sc];
        servedHasSummary[servedChains[sc].chainId] = true;
      }
    }
    function itemChainId(item) {
      if (item && item.kind === "baseline" && item.incremental && typeof item.incremental.chainId === "string" && item.incremental.chainId) return item.incremental.chainId;
      if (item && item.chainId) return item.chainId;
      return "";
    }
    function deriveChainSummary(chainId, members) {
      if (servedHasSummary[chainId]) return chainSummaryById[chainId];
      var layouts = {};
      var hasChainDir = false;
      var uncommitted = [];
      var latestAt = "";
      var total = 0;
      var sorted = members.slice().sort(function (a, b) {
        var ai = a && a.incremental && Number.isSafeInteger(a.incremental.index) ? a.incremental.index : -1;
        var bi = b && b.incremental && Number.isSafeInteger(b.incremental.index) ? b.incremental.index : -1;
        return ai - bi;
      });
      for (var mi = 0; mi < sorted.length; mi += 1) {
        var it = sorted[mi] || {};
        layouts[it.layout || "flat"] = true;
        if (it.layout === "chain-dir-v1") hasChainDir = true;
        if (it.chainDir) hasChainDir = true;
        total += Number.isFinite(it.size) ? it.size : 0;
        if (it.createdAt && (!latestAt || it.createdAt > latestAt)) latestAt = it.createdAt;
      }
      var layout = Object.keys(layouts).length > 1 ? "conflict" : (Object.keys(layouts)[0] || "flat");
      var status = layout === "conflict" ? "conflict" : (hasChainDir ? "ok" : "legacy");
      return {
        chainId: chainId,
        layout: layout,
        chainDir: hasChainDir && sorted[0] && sorted[0].chainDir ? sorted[0].chainDir : null,
        chainDirName: chainId,
        status: status,
        conflict: layout === "conflict",
        indexError: "",
        uncommittedMembers: uncommitted,
        pointCount: sorted.length,
        totalSize: total,
        headIndex: sorted.length ? (sorted[sorted.length - 1].incremental && Number.isSafeInteger(sorted[sorted.length - 1].incremental.index) ? sorted[sorted.length - 1].incremental.index : sorted.length - 1) : null,
        headName: sorted.length ? sorted[sorted.length - 1].name : null,
        latestAt: latestAt,
        migratable: layout === "flat" && sorted.length > 0,
        legacyReadOnly: false,
        members: sorted.map(function (it) { return { name: it.name, file: it.file, index: it.incremental ? it.incremental.index : null, size: it.size, createdAt: it.createdAt }; }),
        chainFingerprint: null,
      };
    }
    var chainGroups = {};
    var chainOrder = [];
    var standalone = [];
    for (var ii = 0; ii < allItems.length; ii += 1) {
      var item0 = allItems[ii] || {};
      var cid0 = itemChainId(item0);
      if (cid0) {
        if (!chainGroups[cid0]) { chainGroups[cid0] = []; chainOrder.push(cid0); }
        chainGroups[cid0].push(item0);
      } else {
        standalone.push(item0);
      }
    }
    var units = [];
    for (var co = 0; co < chainOrder.length; co += 1) {
      var cid = chainOrder[co];
      var members0 = chainGroups[cid];
      var summary0 = deriveChainSummary(cid, members0);
      var latest = "";
      for (var lm = 0; lm < members0.length; lm += 1) {
        var cm = members0[lm];
        if (cm && cm.createdAt && (!latest || cm.createdAt > latest)) latest = cm.createdAt;
      }
      units.push({ type: "chain", chainId: cid, members: members0, summary: summary0, createdAt: latest || summary0.latestAt || "" });
    }
    for (var si2 = 0; si2 < standalone.length; si2 += 1) {
      units.push({ type: "file", item: standalone[si2], createdAt: standalone[si2].createdAt || "" });
    }
    units.sort(function (a, b) {
      var av = Date.parse(a.createdAt || ""); var bv = Date.parse(b.createdAt || "");
      return (isFinite(bv) ? bv : 0) - (isFinite(av) ? av : 0);
    });
    if (units.length > 20) units = units.slice(0, 20);
    var listCard = el("div", "dshm-sec-card");
    listCard.setAttribute("data-role", "backup-list");
    listCard.appendChild(el("div", "", "备份列表（最多显示 20 个逻辑单位：链分组或独立备份；链内全部快照点均展开）"));

    // 内联确认区（不使用 window.confirm）：删除/截断/迁移/重建索引都先显示确认信息。
    if (model.deleteConfirm) {
      var delConfirm = el("div", "dshm-sec-confirm");
      delConfirm.setAttribute("data-role", "delete-confirm");
      delConfirm.appendChild(el("div", "", "确认删除该独立备份？将删除 ZIP 与 .sha256 旁文件，不可恢复；若仍被增量链引用，Host 会拒绝删除。"));
      delConfirm.appendChild(el("div", "dshm-sec-sub", "文件：" + String(model.deleteConfirm.name || model.deleteConfirm.file || "")));
      var delRow = el("div", "dshm-sec-row");
      var delOk = button("确认删除", { danger: true, disabled: taskBusy() || !writeAllowed, onClick: submitDeleteBackup });
      delOk.setAttribute("data-act", "confirm-delete-backup");
      var delCancel = button("取消", { onClick: function () { model.deleteConfirm = null; setStatus("已取消删除。", ""); renderPanel(); } });
      delCancel.setAttribute("data-act", "cancel-delete-backup");
      delRow.appendChild(delOk); delRow.appendChild(delCancel);
      delConfirm.appendChild(delRow);
      listCard.appendChild(delConfirm);
    }
    if (model.chainConfirm) {
      var cc = model.chainConfirm;
      var chainConf = el("div", "dshm-sec-confirm");
      chainConf.setAttribute("data-role", "chain-confirm");
      var ccText = cc.scope === "migrate-all"
        ? "确认把全部可迁移的旧平铺链显式迁移为链目录？迁移只移动 ZIP/sidecar，不修改旧 ZIP、manifest 或 SHA；失败会回退，无法回退时阻塞该链。"
        : cc.scope === "migrate"
          ? "确认把旧平铺链迁移为链目录？迁移只移动 ZIP 与 sidecar，不修改旧 ZIP、manifest 或 SHA。"
          : cc.scope === "rebuild-index"
            ? "确认重建链索引？只有在全部实际成员完整校验通过后才会写入新索引，不修改 ZIP/SHA。"
            : cc.scope === "chain-damaged"
              ? "确认删除已损坏的整条链？剩余文件将被严格删除且不可恢复。"
              : "确认删除整条链？该链的全部快照点与物理文件将被删除，不可恢复。";
      chainConf.appendChild(el("div", "", ccText));
      if (cc.chainId) chainConf.appendChild(el("div", "dshm-sec-sub", "链：" + cc.chainId + (cc.pointCount ? " · 快照点 " + cc.pointCount : "") + (cc.totalSize ? " · " + formatSize(cc.totalSize) : "")));
      var cRow = el("div", "dshm-sec-row");
      var cOk = button(cc.scope === "rebuild-index" ? "确认重建索引" : (cc.scope === "migrate" || cc.scope === "migrate-all" ? "确认迁移" : "确认删除整条链"), { danger: cc.scope !== "rebuild-index" && cc.scope !== "migrate" && cc.scope !== "migrate-all", disabled: taskBusy() || !writeAllowed && cc.scope !== "rebuild-index", onClick: function () { submitChainAction(cc); } });
      cOk.setAttribute("data-act", "confirm-chain-action");
      var cCancel = button("取消", { onClick: function () { model.chainConfirm = null; setStatus("已取消链操作。", ""); renderPanel(); } });
      cCancel.setAttribute("data-act", "cancel-chain-action");
      cRow.appendChild(cOk); cRow.appendChild(cCancel);
      chainConf.appendChild(cRow);
      listCard.appendChild(chainConf);
    }
    if (model.truncateConfirm) {
      var tc = model.truncateConfirm;
      var tcBox = el("div", "dshm-sec-confirm");
      tcBox.setAttribute("data-role", "truncate-confirm");
      tcBox.appendChild(el("div", "", "确认删除 #" + String(tc.fromIndex) + " 及之后共 " + String(tc.count) + " 个快照点？将保留 #0..#" + String(tc.fromIndex - 1) + "，删除父包/中间包却保留后续增量的操作被禁止。"));
      tcBox.appendChild(el("div", "dshm-sec-sub", "链：" + String(tc.chainId || "")));
      var tRow = el("div", "dshm-sec-row");
      var tOk = button("确认截断", { danger: true, disabled: taskBusy() || !writeAllowed, onClick: function () { submitTruncateAction(tc); } });
      tOk.setAttribute("data-act", "confirm-truncate");
      var tCancel = button("取消", { onClick: function () { model.truncateConfirm = null; setStatus("已取消截断。", ""); renderPanel(); } });
      tCancel.setAttribute("data-act", "cancel-truncate");
      tRow.appendChild(tOk); tRow.appendChild(tCancel);
      tcBox.appendChild(tRow);
      listCard.appendChild(tcBox);
    }

    function rowPreviewValid(file) {
      var rowCross = isCrossVersionPreview(model.preview);
      return !!(
        model.preview &&
        model.previewFile === file &&
        model.preview.canRestore === true &&
        (model.preview.versionLevel === "exact" || rowCross) &&
        model.preview.targetFresh === true &&
        !(Array.isArray(model.preview.conflicts) && model.preview.conflicts.length) &&
        String(model.preview.previewId || "") &&
        (!rowCross || (model.crossVersionAck === true && model.crossVersionAckKey === previewAckKey(model.preview)))
      );
    }
    function appendBackupRow(container, item, chainCtx) {
      var file = String(item.file || item.name || "");
      var row = el("div", "dshm-sec-item dshm-sec-selectable" + (model.selectedBackup === file ? " dshm-sec-selected" : ""));
      row.setAttribute("data-file", file);
      row.setAttribute("data-name", String(item.name || file || ""));
      if (chainCtx) {
        row.setAttribute("data-chain-id", chainCtx.summary.chainId);
        row.setAttribute("data-index", item.incremental && item.incremental.index !== undefined && item.incremental.index !== null ? String(item.incremental.index) : "");
        row.setAttribute("data-layout", chainCtx.summary.layout || "flat");
        if (chainCtx.uncommitted[item.name]) row.setAttribute("data-uncommitted", "1");
      }
      row.tabIndex = 0; row.setAttribute("role", "option"); row.setAttribute("aria-selected", model.selectedBackup === file ? "true" : "false");
      var main = el("div", "");
      main.appendChild(el("div", "dshm-sec-mono", String(item.name || file || "未命名备份")));
      var kindLine = el("div", "dshm-sec-sub");
      var kindTag = el("span", "dshm-sec-kind-tag", backupKindLabel(item.kind));
      kindTag.setAttribute("data-role", "backup-kind");
      kindLine.appendChild(kindTag);
      kindLine.appendChild(document.createTextNode(" · " + fmtTimeText(item.createdAt) + " · " + formatSize(item.size) + " · " + (item.verified === true ? "内容一致性已确认（上次校验 " + fmtTimeText(item.verifiedAt) + "）" : (item.hasSidecar === true ? "仅有旁文件（本次未重新校验）" : "当前未校验"))));
      main.appendChild(kindLine);
      var workspaceScope = el("div", "dshm-sec-sub", workspaceScopeLabel(item) +
        (workspaceScopeOf(item) === "excluded" ? "；" + WORKSPACE_EXCLUDED_RESTORE_NOTICE : ""));
      workspaceScope.setAttribute("data-role", "backup-workspace-scope");
      main.appendChild(workspaceScope);
      main.appendChild(el("div", "dshm-sec-sub", triggerSourceText(item)));
      var chainText = backupChainText(item);
      if (chainText) {
        var chainLine = el("div", "dshm-sec-sub");
        var chainTag = el("span", "dshm-sec-kind-tag", chainText);
        chainTag.setAttribute("data-role", "backup-subtype");
        chainLine.appendChild(chainTag);
        main.appendChild(chainLine);
      }
      if (chainCtx && chainCtx.uncommitted[item.name]) {
        main.appendChild(el("div", "dshm-sec-note dshm-sec-note-error", "未提交成员：不在链索引中，不得作为恢复来源。"));
      }
      row.appendChild(main);
      var blockedByChain = !!(chainCtx && (chainCtx.summary.status === "broken" || chainCtx.summary.status === "conflict" || chainCtx.uncommitted[item.name]));
      var previewBtn = button("预览", { disabled: taskBusy() || !file || blockedByChain, title: blockedByChain ? "链异常或未提交成员：禁止预览/恢复" : "", onClick: function () { if (blockedByChain) return; selectBackupFile(file); inspectSelectedBackup(); } });
      var previewValid = rowPreviewValid(file);
      var gate = restoreGate();
      var restoreBtn = button("恢复", { disabled: !writeAllowed || taskBusy() || !previewValid || !gate.enabled || blockedByChain, title: !gate.enabled ? gate.reason : (blockedByChain ? "链异常或未提交成员：禁止恢复" : (previewValid ? "打开该备份的预览并确认恢复" : "必须先预览该备份，且可写入、可恢复")), onClick: function () { if (!previewValid || !gate.enabled || blockedByChain) return; model.previewView = true; model.restoreArmed = false; renderPanel(); } });
      row.appendChild(previewBtn); row.appendChild(restoreBtn);
      var actionBtn = null;
      if (chainCtx) {
        var pointIndex = item.incremental && Number.isSafeInteger(item.incremental.index) ? item.incremental.index : -1;
        var canTruncate = pointIndex >= 0 && !blockedByChain && chainCtx.summary.status !== "legacy" ? true : (pointIndex >= 0 && chainCtx.summary.status === "legacy");
        actionBtn = button("删除此点及之后", { danger: true, disabled: !writeAllowed || taskBusy() || !file || !canTruncate, title: canTruncate ? "仅允许删除该快照点及之后的点（保留更早祖先）" : "链异常时只能整链处理", onClick: function () {
          if (!canTruncate || taskBusy()) return;
          var count = 1;
          for (var mi2 = 0; mi2 < chainCtx.members.length; mi2 += 1) {
            var ii2 = chainCtx.members[mi2] && chainCtx.members[mi2].incremental && Number.isSafeInteger(chainCtx.members[mi2].incremental.index) ? chainCtx.members[mi2].incremental.index : -1;
            if (ii2 >= pointIndex) count += 0;
          }
          count = 0;
          for (var mi3 = 0; mi3 < chainCtx.members.length; mi3 += 1) {
            var idx3 = chainCtx.members[mi3] && chainCtx.members[mi3].incremental && Number.isSafeInteger(chainCtx.members[mi3].incremental.index) ? chainCtx.members[mi3].incremental.index : -1;
            if (idx3 >= pointIndex) count += 1;
          }
          model.truncateConfirm = { chainId: chainCtx.summary.chainId, fromIndex: pointIndex, count: count, layout: chainCtx.summary.layout };
          setStatus("待确认截断：将删除 #" + pointIndex + " 及之后共 " + count + " 个快照点。", "warn");
          renderPanel();
        } });
        actionBtn.setAttribute("data-role", "truncate-chain");
        actionBtn.setAttribute("data-act", "truncate-chain");
        actionBtn.setAttribute("data-index", String(pointIndex));
        actionBtn.setAttribute("data-chain-id", chainCtx.summary.chainId);
      } else {
        actionBtn = button("删除", { danger: true, disabled: !writeAllowed || taskBusy() || !file, title: !writeAllowed ? "当前不可写入，无法删除备份" : (taskBusy() ? "当前有任务进行中，完成后再删除" : "确认后删除该备份 ZIP 与 .sha256 旁文件"), onClick: function () { confirmDeleteBackup(item); } });
        actionBtn.setAttribute("data-role", "delete-backup");
        actionBtn.setAttribute("data-act", "delete-backup");
      }
      row.appendChild(actionBtn);
      function choose() {
        if (taskBusy()) return;
        if (blockedByChain) { setStatus("链异常或未提交成员：当前点不可作为恢复来源。", "warn"); return; }
        selectBackupFile(file); renderPanel();
      }
      row.addEventListener("click", function (event) { if (event && (event.target === previewBtn || event.target === restoreBtn || event.target === actionBtn)) return; choose(); });
      row.addEventListener("keydown", function (event) {
        if (event && event.target && event.target !== row && event.target.tagName === "BUTTON") return;
        if (event && (event.key === "Enter" || event.key === " " || event.key === "Spacebar")) { event.preventDefault(); choose(); }
      });
      container.appendChild(row);
    }
    function layoutLabelOf(layout) {
      if (layout === "chain-dir-v1") return "链目录 chains/<chainId>/";
      if (layout === "conflict") return "布局冲突";
      return "旧格式平铺（可显式迁移）";
    }
    function chainStatusText(summary) {
      if (summary.status === "broken") return "异常：链索引缺失或损坏" + (summary.indexError ? "（" + summary.indexError + "）" : "");
      if (summary.status === "conflict") return "异常：同一 chainId 同时存在于多个位置，禁止恢复/自动删除";
      if (summary.status === "uncommitted") return "存在未提交成员：" + (summary.uncommittedMembers || []).slice(0, 4).join("、") + "（阻止继续追加与自动清理）";
      if (summary.layout === "flat") return "旧格式平铺链（只读兼容，可恢复；显式迁移后可继续追加增量）";
      return "链目录布局";
    }
    if (!units.length) listCard.appendChild(el("div", "dshm-sec-sub", "暂无备份。"));

    var migratableCount = 0;
    for (var uc = 0; uc < units.length; uc += 1) {
      if (units[uc].type === "chain" && units[uc].summary.migratable) migratableCount += 1;
    }
    if (migratableCount > 0) {
      var migrateAllRow = el("div", "dshm-sec-row");
      var migrateAllBtn = button("迁移全部可迁移链（" + migratableCount + "）", { disabled: !writeAllowed || taskBusy(), onClick: function () {
        if (taskBusy() || !writeAllowed) return;
        model.chainConfirm = { scope: "migrate-all", migratableCount: migratableCount };
        renderPanel();
      } });
      migrateAllBtn.setAttribute("data-act", "migrate-all-chains");
      migrateAllRow.appendChild(migrateAllBtn);
      listCard.appendChild(migrateAllRow);
    }
    for (var ui = 0; ui < units.length; ui += 1) {
      (function (unit) {
        if (unit.type === "file") {
          appendBackupRow(listCard, unit.item, null);
          return;
        }
        var summary = unit.summary;
        var members = unit.members.slice().sort(function (a, b) {
          var ai = a && a.incremental && Number.isSafeInteger(a.incremental.index) ? a.incremental.index : -1;
          var bi = b && b.incremental && Number.isSafeInteger(b.incremental.index) ? b.incremental.index : -1;
          return ai - bi;
        });
        var uncommitted = {};
        var uncommittedList = Array.isArray(summary.uncommittedMembers) ? summary.uncommittedMembers : [];
        for (var um2 = 0; um2 < uncommittedList.length; um2 += 1) uncommitted[uncommittedList[um2]] = true;
        var shortId = String(summary.chainId || "").slice(0, 10);
        var group = collapseGroup("chain:" + summary.chainId, "自动基线链 · " + shortId + "…（" + members.length + " 个快照点）", false);
        group.wrap.setAttribute("data-role", "backup-chain");
        group.wrap.setAttribute("data-chain-id", summary.chainId);
        group.wrap.setAttribute("data-layout", summary.layout || "flat");
        group.wrap.setAttribute("data-status", summary.status || "ok");
        var head = group.head;
        head.setAttribute("data-role", "backup-chain-toggle");
        group.body.appendChild(el("div", "dshm-sec-chain-meta", "布局：" + layoutLabelOf(summary.layout) + " · 快照点 " + members.length + " · 大小 " + formatSize(summary.totalSize) + (summary.headIndex !== null && summary.headIndex !== undefined ? " · 链头 #" + summary.headIndex : "")));
        var statusText = chainStatusText(summary);
        group.body.appendChild(el("div", "dshm-sec-sub", statusText));
        if (summary.conflict) group.body.appendChild(el("div", "dshm-sec-note dshm-sec-note-error", "同一 chainId 同时存在于平铺根层与链目录：不合并、不自动删除，请人工核对后再处理。"));
        if (summary.status === "broken") group.body.appendChild(el("div", "dshm-sec-note dshm-sec-note-error", "链索引异常，恢复入口已禁用；可在完整校验全部实际成员后显式重建索引，或显式删除已损坏整条链。"));
        var chainActions = el("div", "dshm-sec-chain-actions");
        if (summary.migratable && !summary.conflict && !summary.legacyReadOnly) {
          var migrateBtn = button("迁移为链目录", { disabled: !writeAllowed || taskBusy(), onClick: function () {
            if (taskBusy() || !writeAllowed) return;
            model.chainConfirm = { scope: "migrate", chainId: summary.chainId, pointCount: members.length, totalSize: summary.totalSize };
            renderPanel();
          } });
          migrateBtn.setAttribute("data-act", "migrate-chain");
          migrateBtn.setAttribute("data-chain-id", summary.chainId);
          chainActions.appendChild(migrateBtn);
        }
        if (summary.status === "broken" && summary.layout === "chain-dir-v1") {
          var rebuildBtn = button("重建链索引", { disabled: taskBusy(), onClick: function () {
            if (taskBusy()) return;
            model.chainConfirm = { scope: "rebuild-index", chainId: summary.chainId };
            renderPanel();
          } });
          rebuildBtn.setAttribute("data-act", "rebuild-chain-index");
          rebuildBtn.setAttribute("data-chain-id", summary.chainId);
          chainActions.appendChild(rebuildBtn);
        }
        if (summary.chainDir) {
          var copyChainBtn = button("复制链目录路径", { onClick: function () { copyBackupDir(summary.chainDir); } });
          chainActions.appendChild(copyChainBtn);
        }
        var deleteChainBtn = button(summary.status === "broken" ? "删除已损坏整条链" : "删除整条链", { danger: true, disabled: !writeAllowed || taskBusy(), onClick: function () {
          if (taskBusy() || !writeAllowed) return;
          model.chainConfirm = { scope: summary.status === "broken" ? "chain-damaged" : "chain", chainId: summary.chainId, pointCount: members.length, totalSize: summary.totalSize, layout: summary.layout };
          setStatus("待确认整链操作，请点击确认按钮继续。", "warn");
          renderPanel();
        } });
        deleteChainBtn.setAttribute("data-act", "delete-chain");
        deleteChainBtn.setAttribute("data-chain-id", summary.chainId);
        deleteChainBtn.setAttribute("data-role", "delete-chain");
        chainActions.appendChild(deleteChainBtn);
        group.body.appendChild(chainActions);
        group.body.appendChild(el("div", "dshm-sec-sub", summary.layout === "flat" ? "旧格式平铺链：只能显式迁移；未迁移时下一次自动备份会新建全量链，不向旧链追加增量。" : "默认删除单位为整条链；“删除此点及之后”只截断该点与后续点，保留更早祖先。"));
        var pointsBox = el("div", "dshm-sec-chain-points");
        for (var pi = 0; pi < members.length; pi += 1) {
          appendBackupRow(pointsBox, members[pi], { summary: summary, members: members, uncommitted: uncommitted, writeAllowed: writeAllowed });
        }
        group.body.appendChild(pointsBox);
        var filesGroup = collapseGroup("chain-files:" + summary.chainId, "物理文件清单（只读）", true);
        filesGroup.body.appendChild(el("div", "dshm-sec-sub", "chain-index.json / chain-index.json.sha256（链索引与 sidecar；索引不是健康证明）"));
        for (var pf = 0; pf < (summary.members || []).length; pf += 1) {
          var pmem = summary.members[pf] || {};
          filesGroup.body.appendChild(el("div", "dshm-sec-sub", String(pmem.name || "") + " / " + String(pmem.name || "") + ".sha256"));
        }
        for (var uf = 0; uf < uncommittedList.length; uf += 1) {
          filesGroup.body.appendChild(el("div", "dshm-sec-sub", String(uncommittedList[uf]) + "（未提交成员）"));
        }
        group.body.appendChild(filesGroup.wrap);
        var techGroup = collapseGroup("chain-tech:" + summary.chainId, "链技术细节（调试信息）", true);
        techGroup.body.appendChild(el("div", "dshm-sec-sub", "chainId：" + String(summary.chainId || "—")));
        techGroup.body.appendChild(el("div", "dshm-sec-sub", "layout：" + String(summary.layout || "—") + " · chainDir：" + String(summary.chainDir || "—")));
        techGroup.body.appendChild(el("div", "dshm-sec-sub", "head：" + (summary.headIndex !== null && summary.headIndex !== undefined ? "#" + summary.headIndex : "—") + " " + String(summary.headName || "—")));
        techGroup.body.appendChild(el("div", "dshm-sec-sub", "chainFingerprint：" + String(summary.chainFingerprint || "—（尚未完整校验）")));
        if (summary.indexError) techGroup.body.appendChild(el("div", "dshm-sec-sub", "indexError：" + String(summary.indexError)));
        group.body.appendChild(techGroup.wrap);
        listCard.appendChild(group.wrap);
      })(units[ui]);
    }
    var vr = el("div", "dshm-sec-row");
    vr.appendChild(button("校验选中备份", { disabled: !model.selectedBackup || taskBusy(), onClick: verifySelectedBackup }));
    listCard.appendChild(vr);
    body.appendChild(listCard);
  }

  function selectBackupFile(file) {
    model.selectedBackup = String(file || "");
    model.preview = null; model.previewFile = ""; model.previewView = false; model.restoreArmed = false;
    // 更换备份后，跨版本勾选与旧确认一律失效。
    model.crossVersionAck = false; model.crossVersionAckKey = "";
    model.riskyPluginsAck = false; model.riskyPluginsAckKey = "";
    model.backupMessage = ""; model.backupTone = "";
  }

  function copyBackupDir(dir) {
    if (!dir) { setBackupMessage("没有可复制的备份目录。", "error"); return; }
    function ok() { setBackupMessage("已复制备份目录：" + dir, "ok"); }
    function fail() { setBackupMessage("复制失败，请手动选择并复制：" + dir, "error"); }
    try {
      if (navigator && navigator.clipboard && typeof navigator.clipboard.writeText === "function") {
        navigator.clipboard.writeText(String(dir)).then(ok, function () { legacyCopy(String(dir), ok, fail); });
        return;
      }
    } catch (error) { /* fall through */ }
    legacyCopy(String(dir), ok, fail);
  }

  function legacyCopy(text, ok, fail) {
    try {
      var area = document.createElement("textarea");
      area.value = text; area.setAttribute("readonly", "readonly"); area.style.position = "fixed"; area.style.opacity = "0";
      document.body.appendChild(area); area.select();
      var copied = document.execCommand && document.execCommand("copy");
      document.body.removeChild(area);
      if (copied) ok(); else fail();
    } catch (error) { fail(); }
  }

  function previewText(value) {
    try {
      if (value === undefined || value === null) return "";
      if (typeof value === "string") return value;
      return JSON.stringify(value);
    } catch (error) { return ""; }
  }

  function previewLines(card, label, list) {
    if (!Array.isArray(list) || !list.length) return;
    card.appendChild(el("div", "dshm-sec-sub", label));
    for (var i = 0; i < list.length; i += 1) {
      var item = list[i];
      var text = item && typeof item === "object" ? previewText(item) : String(item || "");
      if (text) card.appendChild(el("div", "dshm-sec-sub", text));
    }
  }

  // 服务端会在 preview.crossVersionRisks 返回结构化风险；这里只保留同样的兜底文案
  // （风险列表本身不参与任何安全判定，服务端确认独立校验）。
  var CROSS_VERSION_RISK_TEXTS = [
    "会话可能无法打开，部分事件可能无法显示，或事件字段语义可能不兼容",
    "工作区、注册表、排序或状态信息可能无法被目标核心正确识别",
    "附件和工作区文件虽然写入成功，但引用关系可能不被目标核心识别",
    "仅当备份内含实际插件 payload 且校验可用时才恢复用户插件安装文件，且所有恢复插件默认关闭；旧备份只有清单时不安装；插件外部配置与凭据不恢复；恢复成功不代表插件兼容性或安全验收通过",
    "文件复验成功不等于目标核心已通过兼容性验收",
    "冷启动后可能出现数据缺失、功能异常或启动问题",
    "写入中途失败或进程崩溃时，不保证所有情况都能自动完整回滚",
  ];

  function versionText(value) {
    if (value === undefined || value === null || value === "") return "未知";
    return String(value);
  }

  function isCrossVersionPreview(p) {
    return !!(p && (p.restoreMode === "cross-version" || p.crossVersionRequired === true || p.versionLevel === "core-mismatch"));
  }

  /** 勾选/确认状态绑定 previewId + 完整版本元组：任一变化都清除旧确认。 */
  function previewAckKey(p) {
    var versions = p && p.versions && typeof p.versions === "object" ? p.versions : {};
    var source = versions.source && typeof versions.source === "object" ? versions.source : {};
    var target = versions.target && typeof versions.target === "object" ? versions.target : {};
    var fields = ["coreVersion", "upstreamDshVersion", "sessionFormatVersion", "workspaceDomainVersion"];
    var parts = [];
    for (var i = 0; i < fields.length; i += 1) parts.push(versionText(source[fields[i]]) + "|" + versionText(target[fields[i]]));
    return String((p && p.previewId) || "") + "#" + parts.join("~");
  }

  function syncCrossVersionAck(p) {
    var key = previewAckKey(p);
    if (model.crossVersionAckKey !== key) {
      model.crossVersionAckKey = key;
      model.crossVersionAck = false;
      model.restoreArmed = false;
    }
    return key;
  }

  function pluginRestoreOf(p) {
    return p && p.pluginRestore && typeof p.pluginRestore === "object" ? p.pluginRestore : null;
  }

  function pluginRiskAckKey(p) {
    var pr = pluginRestoreOf(p);
    return String((p && p.previewId) || "") + "#" + String((pr && pr.riskToken) || "");
  }

  function syncRiskyPluginsAck(p) {
    var key = pluginRiskAckKey(p);
    if (model.riskyPluginsAckKey !== key) {
      model.riskyPluginsAckKey = key;
      model.riskyPluginsAck = false;
      model.restoreArmed = false;
    }
    return key;
  }

  function pluginRiskLabel(category, preferredLabel) {
    // 启动图类别使用具体证据标签（区分核心/普通目标与受影响条目）；其它类别保持既有精确映射。
    if (typeof category === "string" && category.indexOf("boot-graph-") === 0 && typeof preferredLabel === "string" && preferredLabel.trim()) return preferredLabel.trim();
    var labels = {
      "loader-failure": "加载失败证据",
      "rescue-anomaly": "既有救援异常记录",
      "payload-missing": "插件 payload 缺失/不可用",
      "payload-anomaly": "插件 payload 清单/文件异常",
      "engine-incompatible": "版本/平台/Node/DSH 要求不兼容",
      "engine-metadata-invalid": "版本/兼容元数据无法解析",
      "duplicate-row-id": "插件行 id 重复冲突",
      "dependency-missing": "依赖声明缺失或引用目标不存在",
      "boot-graph-redirect": "客户端条目被重定向",
      "boot-graph-combo-url": "客户端条目被组合 URL 混入额外包",
      "boot-graph-row-removed": "启动图客户端行缺失（责任未确定）",
      "boot-graph-row-added": "启动图新增行（来源未确定）",
      "boot-graph-batch-url": "启动图 batch URL 异常",
      "boot-graph-field-changed": "启动图关键字段变化",
      "boot-graph-tamper": "启动图结构异常证据",
      "client-boot-failure": "客户端启动失败证据",
      "failure-page-text": "失败页文本命中（Host 校验）",
    };
    return labels[category] || String(category || "风险");
  }

  /** 极为醒目的独立高危横幅：红色、加粗标题、问题数量、逐条证据与操作建议。 */
  function buildPluginRiskBanner(pr, options) {
    var opts = options && typeof options === "object" ? options : {};
    var risky = Array.isArray(pr && pr.riskyPlugins) ? pr.riskyPlugins : [];
    var resultDefaultOffFailed = opts.resultOnly === true && pr && pr.allRestoredPluginsDefaultOff === false;
    var resultDefaultOffVerified = opts.resultOnly === true && pr && pr.allRestoredPluginsDefaultOff === true && pr.legacyOnly !== true;
    var banner = null;
    if (risky.length > 0) {
      banner = el("div", "dshm-plugin-risk-banner");
      banner.setAttribute("data-role", "plugin-risk-banner");
      banner.setAttribute("role", "alert");
      banner.appendChild(el("div", "dshm-plugin-risk-title", "⚠ 高风险：以下插件存在故障证据，建议卸载（" + risky.length + " 个）"));
      banner.appendChild(el("div", "dshm-plugin-risk-sub", resultDefaultOffFailed
        ? "恢复插件默认关闭复验未通过；请立即停止使用，冷重启并人工核对。不会自动卸载、删除或重新启用任何插件。"
        : resultDefaultOffVerified
          ? "这是针对问题子集的风险判断；所有恢复插件均已默认关闭（已通过最终路径与有效启用来源复验），不会自动卸载、删除或重新启用。请保持停用并建议卸载问题插件。"
          : "这是针对问题子集的风险判断；所有恢复插件仍计划默认关闭（提交前复核 bundles/rows/patch 有效启用来源；结果页仅在最终复验通过后显示已默认关闭），不会自动卸载、删除或重新启用。请保持停用并建议卸载问题插件。"));
      for (var i = 0; i < risky.length; i += 1) {
        var item = risky[i] || {};
        var itemBox = el("div", "dshm-plugin-risk-item");
        itemBox.setAttribute("data-role", "plugin-risk-item");
        itemBox.appendChild(el("div", "dshm-plugin-risk-name", String(item.name || item.id || "—") + " · id " + String(item.id || "—") + " · 版本 " + String(item.version || "—")));
        var items = Array.isArray(item.items) ? item.items : [];
        for (var j = 0; j < items.length; j += 1) {
          var risk = items[j] || {};
          itemBox.appendChild(el("div", "dshm-plugin-risk-line",
            "【" + pluginRiskLabel(risk.category, risk.label) + "】证据来源：" + String(risk.source || "—") + "；" + String(risk.evidence || "") + "；建议：" + String(risk.action || item.action || "建议卸载/排除该插件。")));
        }
        banner.appendChild(itemBox);
      }
      if (!opts.resultOnly) {
        var ackRow = document.createElement("label");
        ackRow.className = "dshm-plugin-risk-ack";
        ackRow.setAttribute("data-role", "risky-plugins-ack");
        var ackBox = document.createElement("input");
        ackBox.type = "checkbox";
        ackBox.checked = model.riskyPluginsAck === true;
        ackBox.setAttribute("data-role", "risky-plugins-confirm");
        ackBox.addEventListener("change", function () {
          model.riskyPluginsAck = ackBox.checked === true;
          model.restoreArmed = false;
          renderPanel();
        });
        ackRow.appendChild(ackBox);
        ackRow.appendChild(el("span", "", "我已知悉上述风险，仍要恢复这些插件（Host 会独立校验确认令牌）"));
        banner.appendChild(ackRow);
      }
    } else {
      banner = el("div", "dshm-plugin-risk-safe");
      banner.setAttribute("data-role", "plugin-risk-none");
      var resultLegacyOnly = opts.resultOnly === true && pr && pr.legacyOnly === true;
      banner.appendChild(el("div", "", resultDefaultOffFailed
        ? "未发现具有明确故障证据的插件；但恢复插件默认关闭复验未通过，请立即停止使用并人工核对。"
        : resultLegacyOnly
          ? "未发现具有明确故障证据的插件；旧备份仅含插件清单，未安装任何插件。"
          : "未发现具有明确故障证据的插件；所有恢复插件仍将默认关闭。"));
    }
    if (pr && pr.legacyOnly === true && Array.isArray(pr.legacyPlugins) && pr.legacyPlugins.length > 0) {
      var legacyBox = el("div", "dshm-plugin-legacy-notice");
      legacyBox.setAttribute("data-role", "plugin-legacy-notice");
      legacyBox.appendChild(el("div", "", "旧备份只有插件清单，缺少插件文件，未恢复安装（共 " + pr.legacyPlugins.length + " 个）："));
      for (var li = 0; li < Math.min(50, pr.legacyPlugins.length); li += 1) {
        var legacy = pr.legacyPlugins[li] || {};
        legacyBox.appendChild(el("div", "dshm-plugin-risk-line", "· " + String(legacy.name || legacy.id || "—") + " · 版本 " + String(legacy.version || "unknown") + " · " + String(legacy.reason || "缺少插件文件，未恢复安装")));
      }
      if (banner) banner.appendChild(legacyBox);
    }
    function appendEvidencePartition(title, list, note, role) {
      if (!Array.isArray(list) || list.length === 0) return;
      var box = el("div", "dshm-plugin-risk-safe");
      box.setAttribute("data-role", role || "plugin-evidence-partition");
      box.appendChild(el("div", "", title + "（" + String(list.length) + " 项）：" + note));
      for (var ei = 0; ei < list.length && ei < 30; ei += 1) {
        var ev = list[ei] || {};
        box.appendChild(el("div", "dshm-plugin-risk-line",
          "· " + String(ev.pluginId || "—") + " · " + String(ev.sourceType || "unknown") +
          " · 原始时间 " + String(ev.capturedAt || "unknown") +
          (ev.chainId ? " · chain " + String(ev.chainId).slice(0, 12) + "#" + String(ev.chainIndex === null || ev.chainIndex === undefined ? "—" : ev.chainIndex) : "") +
          (ev.version ? " · 版本 " + String(ev.version) : "") +
          (ev.reason ? " · 降级/说明 " + String(ev.reason) : "") +
          " · " + String(ev.label || ev.category || "") + "：" + String(ev.evidence || "")));
      }
      if (banner) banner.appendChild(box);
    }
    appendEvidencePartition("历史/旧备份证据（仅历史提示，不参与当前高风险确认）", pr && pr.historicalEvidence,
      "保留原始 capturedAt 与来源/链信息；不得当作当前实时检测或当前版本强风险。", "plugin-historical-evidence");
    if (!opts.resultOnly && pr && pr.noFaultEvidenceCount > 0) {
      banner.appendChild(el("div", "dshm-sec-sub", "备份中有 " + pr.noFaultEvidenceCount + " 个已安装插件未匹配到故障证据，无法据此判断风险。"));
    }
    if (pr && (Array.isArray(pr.runtimeEvidence) && pr.runtimeEvidence.length || Array.isArray(pr.backupEvidence) && pr.backupEvidence.length)) {
      var partNote = el("div", "dshm-sec-sub",
        "证据分区：当前运行时 " + String((pr.runtimeEvidence || []).length) + " 项；备份创建时冻结 " + String((pr.backupEvidence || []).length) + " 项；历史 " + String((pr.historicalEvidence || []).length) + " 项。当前运行时与备份证据分开匹配、分开显示。");
      if (banner) banner.appendChild(partNote);
    }
    return banner;
  }

  function renderPreviewView(body, backup, writable) {
    var p = model.preview || {};
    syncCrossVersionAck(p);
    syncRiskyPluginsAck(p);
    var cross = isCrossVersionPreview(p);
    var workspaceExcluded = workspaceScopeOf(p) === "excluded";
    var pluginRestore = pluginRestoreOf(p);
    var pluginRiskRequired = !!(pluginRestore && pluginRestore.riskyCount > 0);
    var card = el("div", "dshm-sec-card");
    card.setAttribute("data-section", "restore-preview");
    card.appendChild(el("div", "", "恢复预览"));
    if (pluginRestore) {
      // 独立高危警示必须位于预览主流程最显著位置，不折叠、不等恢复完成后才告知。
      card.appendChild(buildPluginRiskBanner(pluginRestore, {}));
      card.appendChild(el("div", "dshm-sec-sub",
        "插件恢复：" + (pluginRestore.hasPayload === true ? "备份包含插件文件" : "旧备份仅含插件清单") +
        " · 问题插件 " + String(pluginRestore.riskyCount || 0) + " 个 · 所有恢复插件均默认关闭（计划；不加入 profile bundles，不新增启用行；提交前检查 bundles/rows/patch 的有效启用来源，冲突则拒绝恢复）"));
    }
    var summary = el("div", "dshm-sec-card");
    summary.setAttribute("data-role", "backup-preview-summary");
    function row(label, value, role) {
      var line = el("div", "dshm-sec-row");
      line.appendChild(el("strong", "", label + "："));
      var valueNode = el("span", "dshm-sec-mono", String(value === undefined || value === null ? "—" : value));
      if (role) valueNode.setAttribute("data-role", role);
      line.appendChild(valueNode);
      summary.appendChild(line);
    }
    row("文件", String(p.file || model.previewFile || "—"));
    row("类型", backupKindLabel((p.manifest && p.manifest.kind) || p.kind), "backup-preview-kind");
    row("工作区范围", workspaceScopeLabel(p), "backup-preview-workspace-scope");
    row("创建时间", String((p.manifest && p.manifest.createdAt) || p.createdAt || "—"));
    row("大小", formatSize(p.size));
    row("SHA-256", String(p.sha256 || "").slice(0, 20) + (p.sha256 ? "…" : ""));
    card.appendChild(summary);
    if (workspaceExcluded) {
      var workspaceNotice = el("div", "dshm-sec-note", "此备份不含工作区文件。" + WORKSPACE_EXCLUDED_RESTORE_NOTICE);
      workspaceNotice.setAttribute("data-role", "restore-workspace-scope-warning");
      card.appendChild(workspaceNotice);
    }
    var previewSubtype = previewSubtypeRaw(p);
    var previewChain = p.incremental && typeof p.incremental === "object" ? p.incremental : (p.chain && typeof p.chain === "object" ? p.chain : null);
    if (previewSubtype) {
      var previewSubtypeLabel = previewSubtype === "incremental"
        ? "增量基线" + (previewChain && previewChain.index !== undefined && previewChain.index !== null ? " #" + String(previewChain.index) : "")
        : "全量基线";
      card.appendChild(el("div", "dshm-sec-sub", "备份子类型：" + previewSubtypeLabel));
    }
    var c = p.counts || {};
    card.appendChild(el("div", "dshm-sec-sub", "会话 " + String(c.sessions || 0) + " · 可恢复会话 " + String(c.restorableSessions || 0) + " · 工作区 " + String(c.workspaces || 0) + " · 文件 " + String(c.workspaceFiles || 0) + " · 附件 " + String(c.attachments || 0)));
    card.appendChild(el("div", "dshm-sec-sub", "目标全新：" + (p.targetFresh === true ? "是" : "否") + " · 版本级别：" + String(p.versionLevel || "unknown") + " · 恢复模式：" + (cross ? "跨版本" : "同版本") + " · 可恢复：" + (p.canRestore === true ? "是" : "否")));
    if (previewChain) {
      var chainInfoParts = [];
      if (previewChain.chainId) chainInfoParts.push("链 " + String(previewChain.chainId));
      if (previewChain.index !== undefined && previewChain.index !== null) chainInfoParts.push("序号 #" + String(previewChain.index));
      if (previewChain.baselineFile) chainInfoParts.push("全量基线 " + String(previewChain.baselineFile));
      if (previewChain.parentFile) chainInfoParts.push("父包 " + String(previewChain.parentFile));
      if (Array.isArray(previewChain.localFiles)) chainInfoParts.push("本地 " + previewChain.localFiles.length + " 个");
      if (Array.isArray(previewChain.inheritedFiles)) chainInfoParts.push("继承 " + previewChain.inheritedFiles.length + " 个");
      if (Array.isArray(previewChain.tombstonedFiles)) chainInfoParts.push("墓碑 " + previewChain.tombstonedFiles.length + " 个");
      var chainInfoNode = el("div", "dshm-sec-sub", "增量链：" + (chainInfoParts.length ? chainInfoParts.join(" · ") : "—"));
      chainInfoNode.setAttribute("data-role", "preview-chain-info");
      card.appendChild(chainInfoNode);
    }
    if (previewSubtype === "incremental" || previewChain) {
      var chainNote = el("div", "dshm-sec-note", "增量链恢复将先验证全量基线与所有后续增量，再在临时 staging 重建完整逻辑快照；任一成员缺失/被篡改/链断裂会拒绝恢复。");
      chainNote.setAttribute("data-role", "preview-chain-note");
      card.appendChild(chainNote);
    }
    if (cross) {
      // 危险提示：必须与 exact 流程明确区分。
      var danger = el("div", "dshm-sec-note dshm-sec-note-error", "核心版本不一致，本次属于跨版本恢复，不属于同版本恢复。");
      danger.setAttribute("data-role", "cross-version-danger");
      card.appendChild(danger);
      var versions = p.versions && typeof p.versions === "object" ? p.versions : {};
      var source = versions.source && typeof versions.source === "object" ? versions.source : {};
      var targetV = versions.target && typeof versions.target === "object" ? versions.target : {};
      var versionCard = el("div", "dshm-sec-card");
      versionCard.setAttribute("data-role", "cross-version-versions");
      versionCard.appendChild(el("div", "", "版本对照（来源 → 目标）"));
      var versionRows = [
        ["核心版本", source.coreVersion, targetV.coreVersion],
        ["上游 DSH 版本", source.upstreamDshVersion, targetV.upstreamDshVersion],
        ["会话格式版本", source.sessionFormatVersion, targetV.sessionFormatVersion],
        ["工作区格式版本", source.workspaceDomainVersion, targetV.workspaceDomainVersion],
      ];
      for (var vi = 0; vi < versionRows.length; vi += 1) {
        versionCard.appendChild(
          el("div", "dshm-sec-sub", versionRows[vi][0] + "：" + versionText(versionRows[vi][1]) + " → " + versionText(versionRows[vi][2]))
        );
      }
      card.appendChild(versionCard);
      card.appendChild(el("div", "dshm-sec-sub", "跨版本风险"));
      var risks = Array.isArray(p.crossVersionRisks) && p.crossVersionRisks.length ? p.crossVersionRisks : [];
      if (!risks.length) {
        risks = CROSS_VERSION_RISK_TEXTS.map(function (text) { return { text: text }; });
      }
      var riskList = el("div", "dshm-sec-card");
      riskList.setAttribute("data-role", "cross-version-risks");
      for (var ri = 0; ri < risks.length; ri += 1) {
        var riskText = risks[ri] && typeof risks[ri] === "object" ? risks[ri].text : risks[ri];
        riskList.appendChild(el("div", "dshm-sec-sub", "· " + String(riskText || "")));
      }
      card.appendChild(riskList);
      var ackRow = document.createElement("label");
      ackRow.className = "dshm-sec-row";
      ackRow.setAttribute("data-role", "cross-version-ack");
      var ackBox = document.createElement("input");
      ackBox.type = "checkbox";
      ackBox.checked = model.crossVersionAck === true;
      ackBox.setAttribute("data-act", "cross-version-ack");
      ackBox.addEventListener("change", function () {
        model.crossVersionAck = ackBox.checked === true;
        // 勾选变化后必须重新完成二次确认，旧确认立即失效。
        model.restoreArmed = false;
        renderPanel();
      });
      ackRow.appendChild(ackBox);
      ackRow.appendChild(el("span", "", "我已阅读并理解上述跨版本风险"));
      card.appendChild(ackRow);
    }
    var mapping = Array.isArray(p.mapping) ? p.mapping : [];
    if (mapping.length) {
      card.appendChild(el("div", "dshm-sec-sub", "路径映射"));
      for (var mi = 0; mi < mapping.length; mi += 1) {
        var m = mapping[mi] || {};
        card.appendChild(el("div", "dshm-sec-sub", String(m.from || "—") + " → " + String(m.to || "—") + " · " + String(m.mode || "—")));
      }
    }
    var manifest = p.manifest;
    if (manifest && typeof manifest === "object") {
      card.appendChild(el("div", "dshm-sec-sub", "manifest：format " + String(manifest.format || "—") + " · formatVersion " + String(manifest.formatVersion || "—") + " · kind " + String(manifest.kind || "—") + " · createdAt " + String(manifest.createdAt || "—")));
      if (manifest.source) card.appendChild(el("div", "dshm-sec-sub", "source：" + previewText(manifest.source)));
      previewLines(card, "manifest warnings", manifest.warnings);
      previewLines(card, "manifest exclusions", manifest.exclusions);
    }
    if (Array.isArray(p.skippedSessions) && p.skippedSessions.length) {
      card.appendChild(el("div", "dshm-sec-sub", "跳过会话"));
      for (var si = 0; si < p.skippedSessions.length; si += 1) {
        var skipped = p.skippedSessions[si] || {};
        card.appendChild(el("div", "dshm-sec-sub", "id " + String(skipped.id || "—") + " · " + String(skipped.reason || "—")));
      }
    }
    previewLines(card, "冲突", p.conflicts);
    previewLines(card, "版本警告", p.versionWarnings);
    previewLines(card, "警告", p.warnings);
    previewLines(card, "manifest 警告", manifest && manifest.warnings);
    previewLines(card, "目标全新原因", p.targetFreshReasons);
    var gate = restoreGate();
    var ackOk = (!cross || model.crossVersionAck === true) && (!pluginRiskRequired || model.riskyPluginsAck === true);
    var valid = gate.enabled && writable && p.canRestore === true && ackOk && p.targetFresh === true &&
      !(Array.isArray(p.conflicts) && p.conflicts.length) && !!String(p.previewId || "");
    if (!gate.enabled) {
      card.appendChild(el("div", "dshm-sec-note dshm-sec-note-error", "恢复写入未开放：" + gate.reason));
    } else if (!valid) {
      if (cross && model.crossVersionAck !== true) {
        card.appendChild(el("div", "dshm-sec-note dshm-sec-note-error", "请先勾选“我已阅读并理解上述跨版本风险”，再完成一次明确的二次确认。"));
      } else if (pluginRiskRequired && model.riskyPluginsAck !== true) {
        card.appendChild(el("div", "dshm-sec-note dshm-sec-note-error", "请先勾选“我已知悉上述风险，仍要恢复这些插件”，Host 才会接受风险插件恢复确认。"));
      } else {
        card.appendChild(el("div", "dshm-sec-note dshm-sec-note-error", "当前预览不允许恢复：需要全新目标、同版本或已确认的跨版本、无冲突、有效 previewId 且可写入。"));
      }
    } else if (cross) {
      card.appendChild(el("div", "dshm-sec-note dshm-sec-note-error", "跨版本恢复：提交后仍需再次点击确认。恢复写入及文件复验成功不代表目标核心已通过兼容性验收，完成后必须立即冷重启并人工核对。"));
    } else {
      card.appendChild(el("div", "dshm-sec-note", "恢复写入已开放：提交前请确认目标为全新实例，恢复完成后必须立即冷重启。"));
    }
    if (valid) {
      card.appendChild(el("div", "dshm-sec-sub", "恢复前安全快照若创建，将强制包含目标实例的工作区文件；这不会改变所选备份的恢复范围。"));
      if (model.restoreArmed) {
        var confirmScope = el("div", "dshm-sec-note", "所选备份：" + workspaceScopeLabel(p) + "。" +
          (workspaceExcluded ? WORKSPACE_EXCLUDED_RESTORE_NOTICE : "确认后将按预览恢复工作区文件。"));
        confirmScope.setAttribute("data-role", "restore-confirm-workspace-scope");
        card.appendChild(confirmScope);
      }
    }
    var rowActions = el("div", "dshm-sec-row");
    rowActions.appendChild(button("返回备份列表", { onClick: function () { model.previewView = false; model.restoreArmed = false; renderPanel(); } }));
    var restoreLabel = model.task && model.task.kind === "restore" && model.task.state === "running" ? "恢复中…" : (model.restoreArmed ? "再次点击确认恢复" : (cross ? "确认跨版本恢复" : "确认恢复"));
    rowActions.appendChild(button(restoreLabel, {
      danger: true,
      disabled: !valid || taskBusy(),
      onClick: function () {
        if (!valid) return;
        if (cross && model.crossVersionAck !== true) {
          setBackupMessage("必须先勾选“我已阅读并理解上述跨版本风险”。", "error");
          return;
        }
        if (pluginRiskRequired && model.riskyPluginsAck !== true) {
          setBackupMessage("必须先勾选“我已知悉上述风险，仍要恢复这些插件”。", "error");
          return;
        }
        if (!model.restoreArmed) {
          model.restoreArmed = true;
          var confirmation = cross ? "再次点击“再次点击确认恢复”才会提交跨版本恢复任务。" : "再次点击“再次点击确认恢复”才会创建恢复任务。";
          if (workspaceExcluded) confirmation += "此备份不含工作区文件。" + WORKSPACE_EXCLUDED_RESTORE_NOTICE;
          setBackupMessage(confirmation, "warn");
          return;
        }
        model.restoreArmed = false;
        startRestore();
      }
    }));
    card.appendChild(rowActions);
    body.appendChild(card);
  }

  function renderRestoreResult(body, backup) {
    var restore = backup && backup.restore ? backup.restore : null;
    if (!restore || (!restore.lastResult && restore.pendingRestart !== true)) return;
    var result = restore.lastResult || {};
    if (!restore.lastResult) {
      // 只有冷重启标记、没有结果记录：既不能宣称完成，也不能编造失败。
      var pendingCard = el("div", "dshm-sec-card");
      pendingCard.setAttribute("data-section", "restore-result");
      pendingCard.appendChild(el("div", "", "恢复后尚未冷重启"));
      pendingCard.appendChild(el("div", "dshm-sec-note dshm-sec-note-error", "检测到恢复后的冷重启标记。请立即冷重启，并在重启后核对会话、工作区、附件和文件。"));
      body.appendChild(pendingCard);
      return;
    }
    var ok = result.ok === true;
    var card = el("div", "dshm-sec-card");
    card.setAttribute("data-section", "restore-result");
    card.appendChild(el("div", "", ok ? "最近一次恢复结果" : "最近一次恢复失败"));
    // 摘要始终可见；路径、清单和完整报告默认折叠，但内容完整保留。
    var detailBody = null;
    var detailNode = null;
    function detailArea() {
      if (detailBody) return detailBody;
      var details = document.createElement("details");
      details.className = "dshm-sec-details";
      details.setAttribute("data-role", "restore-result-details");
      bindDetailsState(details, "restore-result", false);
      details.appendChild(el("summary", "", "查看完整详情（文件路径、清单与报告）"));
      detailBody = el("div", "dshm-sec-details-body");
      details.appendChild(detailBody);
      detailNode = details;
      return detailBody;
    }
    function detailReport(text) {
      if (!text) return;
      var pre = document.createElement("pre");
      pre.className = "dshm-sec-pre";
      pre.setAttribute("data-scroll-key", "restore-result-report");
      pre.textContent = String(text);
      detailArea().appendChild(pre);
    }
    var counts = result.counts || {};
    var parts = [];
    function count(label, values) {
      for (var i = 0; i < values.length; i += 1) {
        if (typeof values[i] !== "undefined" && values[i] !== null) return label + " " + String(values[i]);
      }
      return "";
    }
    if (ok) {
      var sessionText = count("会话", [counts.sessions, result.restoredSessions]);
      var workspaceText = count("工作区", [counts.workspaces, result.restoredWorkspaces]);
      var fileText = count("文件", [counts.files, result.restoredWorkspaceFiles, result.restoredFiles]);
      var attachText = count("附件", [counts.attachments, result.restoredAttachments]);
      [sessionText, workspaceText, fileText, attachText].forEach(function (value) { if (value) parts.push(value); });
      if (parts.length) card.appendChild(el("div", "dshm-sec-sub", parts.join(" · ")));
      var titleCache = result.titleCache && typeof result.titleCache === "object" ? result.titleCache : null;
      if (titleCache) {
        card.appendChild(el("div", "dshm-sec-sub",
          "标题索引：已重建 " + String(titleCache.files || 0) + " 个会话的标题缓存（其中 " + String(titleCache.restoredTitles || 0) + " 个有标题，" + String(titleCache.untitledSessions || 0) + " 个保持上游“未命名”）。"));
      }
      var preRestoreSuccess = result.preRestoreBackup && typeof result.preRestoreBackup === "object" ? result.preRestoreBackup : null;
      if (preRestoreSuccess) {
        card.appendChild(el("div", "dshm-sec-sub", preRestoreSuccess.created === true
          ? "恢复前安全快照（pre-restore）：已创建 " + String(preRestoreSuccess.name || "—") + "（" + String(preRestoreSuccess.file || "—") + "）；默认 A/B 清理范围不自动删除。"
          : "恢复前安全快照（pre-restore）：未创建（" + String(preRestoreSuccess.reason || "没有可备份内容") + "）。"));
      }
      var resultPluginRestore = result.pluginRestore && typeof result.pluginRestore === "object" ? result.pluginRestore : null;
      if (resultPluginRestore) {
        // 恢复完成后继续保留风险提示，不能因为已默认关闭就移除。
        card.appendChild(buildPluginRiskBanner(resultPluginRestore, { resultOnly: true }));
        var actualDefaultOff = resultPluginRestore.allRestoredPluginsDefaultOff === true;
        var legacyOnlyResult = resultPluginRestore.hasPayload !== true;
        card.appendChild(el("div", "dshm-sec-sub",
          "插件恢复：" + (!legacyOnlyResult ? "已安装 " + String((resultPluginRestore.installedPluginIds || []).length) + " 个用户插件到 profile" : "旧备份仅含插件清单，未恢复安装") +
          " · 问题插件 " + String(resultPluginRestore.riskyCount || 0) + " 个 · " +
          (legacyOnlyResult
            ? "旧备份未安装任何插件；未执行默认关闭复验，也不会自动安装/启用任何插件。"
            : actualDefaultOff
              ? "所有恢复插件均默认关闭（已通过最终路径与有效启用来源复验），未自动删除/启用任何插件。"
              : "恢复插件默认关闭复验未通过；请立即停止使用，冷重启并人工核对。")));
        if (resultPluginRestore.legacyNotice) card.appendChild(el("div", "dshm-plugin-legacy-notice", String(resultPluginRestore.legacyNotice)));
      }
      if ((Array.isArray(result.skipped) && result.skipped.length) || (Array.isArray(result.warnings) && result.warnings.length) || result.reportText) {
        previewLines(detailArea(), "跳过", result.skipped);
        previewLines(detailArea(), "警告", result.warnings);
        detailReport(result.reportText);
      }
      if (result.crossVersion === true || result.restoreMode === "cross-version") {
        card.appendChild(el("div", "dshm-sec-note dshm-sec-note-error",
          String(result.crossVersionNotice || "跨版本恢复写入及文件复验成功。此结果不代表目标核心已通过兼容性验收。必须立即冷重启，并在重启后核对会话、工作区、附件和文件。")));
      }
      if (restore.pendingRestart === true || result.pendingRestart === true || result.needsColdRestart === true) {
        card.appendChild(el("div", "dshm-sec-note dshm-sec-note-error", "恢复已完成，必须立即冷重启；重启前不要新建会话、工作区或修改工作区文件。"));
      }
    } else {
      // 失败反馈：绝不显示“恢复已完成”。
      var failureHead = "恢复失败" + (result.code ? "（" + String(result.code) + "）" : "") + "：" + String(result.error || result.message || "原因未知");
      card.appendChild(el("div", "dshm-sec-note dshm-sec-note-error", failureHead));
      if (result.stage) card.appendChild(el("div", "dshm-sec-sub", "失败阶段：" + String(result.stage)));
      var rolledBack = result.rolledBack === true;
      var noTargetChanges = result.noTargetChanges === true;
      if (noTargetChanges) {
        card.appendChild(el("div", "dshm-sec-sub", "未写入目标：本次恢复失败，没有修改目标会话/工作区/registry。"));
      } else if (rolledBack) {
        card.appendChild(el("div", "dshm-sec-sub", "已完整回滚：本次恢复失败，但已确认回滚到恢复前状态。"));
      } else {
        card.appendChild(el("div", "dshm-sec-note dshm-sec-note-error", "回滚未完成：目标可能已被部分修改。请立即冷重启并人工核对下方详情中的路径。"));
      }
      if (Array.isArray(result.rollbackFailures) && result.rollbackFailures.length) {
        detailArea().appendChild(el("div", "dshm-sec-sub", "回滚失败路径"));
        for (var rf = 0; rf < result.rollbackFailures.length; rf += 1) {
          var item = result.rollbackFailures[rf] || {};
          detailArea().appendChild(el("div", "dshm-sec-sub", String(item.path || "—") + "（" + String(item.error || "unknown") + "）"));
        }
      }
      if (Array.isArray(result.rollbackWarnings) && result.rollbackWarnings.length) {
        previewLines(detailArea(), "回滚警告", result.rollbackWarnings);
      }
      if (result.registrySnapshotPath) detailArea().appendChild(el("div", "dshm-sec-sub", "恢复前 registry 快照：" + String(result.registrySnapshotPath)));
      var preRestoreFail = result.preRestoreBackup && typeof result.preRestoreBackup === "object" ? result.preRestoreBackup : null;
      if (preRestoreFail) {
        card.appendChild(el("div", "dshm-sec-sub", preRestoreFail.created === true
          ? "恢复前安全快照（pre-restore）：已创建 " + String(preRestoreFail.name || "—") + "（" + String(preRestoreFail.file || "—") + "）。"
          : "恢复前安全快照（pre-restore）：未创建（" + String(preRestoreFail.reason || "没有可备份内容") + "）。"));
      }
      if (result.needsColdRestart === true) {
        card.appendChild(el("div", "dshm-sec-note dshm-sec-note-error", "目标可能已被改变，必须立即冷重启；重启后核对会话、工作区、附件和文件。"));
      }
      if (result.reportText) detailReport(result.reportText);
    }
    if (detailNode) card.appendChild(detailNode);
    body.appendChild(card);
  }

  function startManualBackup() {
    var backup = backupState();
    var coexist = backupCoexistence(backup);
    if (!backupWriteAllowed(backup, coexist)) { setBackupMessage("当前不可写入：需要旧备份插件 absent、备份与共存均允许写入且无运行中任务。", "error"); return; }
    if (backup.writeGateBusy === true || taskBusy()) { setBackupMessage("已有任务进行中，请等待完成后再提交备份。", "warn"); return; }
    beginTask("手动备份", "manual");
    model.backupMessage = "正在提交备份任务…"; model.backupTone = "warn"; model.busy = true; renderPanel();
    request("POST", "/backup/api/backup", { kind: "manual", confirm: true }).then(function (payload) {
      if (!payload || !payload.jobId) throw new Error("Host 未返回任务编号");
      model.task = { label: "手动备份", kind: "manual", state: "running", phase: "queued", message: "等待任务开始", percent: null, jobId: payload.jobId };
      model.status = "任务已受理（手动备份，任务号 " + String(payload.jobId).slice(0, 8) + "），等待 Host 进度";
      model.tone = "ok"; renderStatusOnly();
      model.backupMessage = "任务已提交（任务号 " + String(payload.jobId).slice(0, 8) + "），等待进度。"; model.backupTone = "ok";
      startJobPolling(); renderPanel();
    }).catch(function (error) {
      model.task = { label: "手动备份", kind: "manual", state: "failed", message: errorMessage(error), percent: null };
      setStatus("备份请求失败：" + errorMessage(error), "error");
      model.backupMessage = error && error.status === 409 ? "已有任务进行中，请等待完成或稍后刷新。" : "备份请求失败：" + errorMessage(error);
      model.backupTone = "error";
      if (error && error.status === 409) refreshState();
      renderPanel();
    }).then(function () { model.busy = false; renderPanel(); });
  }

  function confirmDeleteBackup(item) {
    var file = String(item && (item.file || item.name) || "");
    if (!file) return;
    if (taskBusy()) { setBackupMessage("已有任务进行中，请等待完成后再删除备份。", "warn"); return; }
    var name = String(item && (item.name || item.file) || file).split("/").pop();
    // r19.17：不使用原生 window.confirm（ArkWeb 下可能不弹框/直接返回 false，导致点击无反馈）。
    // 第一次点击立即在列表内显示确认区，确认后才发送请求。
    model.deleteConfirm = {
      file: file,
      name: name || file,
      subtype: backupSubtypeText(item),
      layout: item && item.layout ? item.layout : "flat",
    };
    model.backupMessage = "请在列表内确认删除：" + (name || file) + "（ZIP 与 .sha256 旁文件，不可恢复；仍被增量链引用时 Host 会拒绝）";
    model.backupTone = "warn";
    setStatus("待确认删除，请点击“确认删除”继续。", "warn");
    renderPanel();
  }

  function submitDeleteBackup() {
    var confirmItem = model.deleteConfirm;
    if (!confirmItem || !confirmItem.file) return;
    if (taskBusy()) { setBackupMessage("已有任务进行中，请等待完成后再删除备份。", "warn"); return; }
    var file = confirmItem.file;
    var name = confirmItem.name || file;
    var subtype = confirmItem.subtype || "";
    model.deleteConfirm = null;
    beginTask("删除备份", "delete");
    model.task.message = "等待任务开始";
    model.backupMessage = "正在提交删除任务…"; model.backupTone = "warn"; model.busy = true; renderPanel();
    request("POST", "/backup/api/delete", { file: file, confirm: true }).then(function (payload) {
      if (!payload || !payload.jobId) throw new Error("Host 未返回删除任务编号");
      model.task = { label: "删除备份", kind: "delete", state: "running", phase: "queued", message: "等待任务开始", percent: null, jobId: payload.jobId };
      model.status = "删除任务已受理（任务号 " + String(payload.jobId).slice(0, 8) + "），等待 Host 删除进度";
      model.tone = "ok"; renderStatusOnly();
      model.backupMessage = "删除任务已提交（任务号 " + String(payload.jobId).slice(0, 8) + "），等待进度。"; model.backupTone = "ok";
      startJobPolling(); renderPanel();
    }).catch(function (error) {
      var info = deleteErrorInfoOf(error);
      if (error && error.job && error.job.running === true) {
        model.task = makeTaskFromJob(error.job);
        model.backupMessage = "已有任务进行中：" + jobKindLabel(error.job.kind) + "；任务结束后再操作。";
        model.backupTone = "warn";
        startJobPolling();
        renderPanel();
        return;
      }
      var detail = [];
      if (info.code) detail.push("错误码 " + info.code);
      if (info.dependents.length) detail.push("仍被引用：" + info.dependents.join("、"));
      if (info.fileDeleted === true && info.sidecarDeleted === false) detail.push("ZIP 已删除但旁文件残留" + (info.residual.length ? "：" + info.residual.join("、") : ""));
      else if (info.residual.length) detail.push("残留：" + info.residual.join("、"));
      model.task = { label: "删除备份", kind: "delete", state: "failed", message: info.message || errorMessage(error), percent: null, error: info };
      model.backupMessage = "删除失败：" + (info.message || errorMessage(error)) + (detail.length ? "（" + detail.join("；") + "）" : "");
      model.backupTone = "error";
      setStatus(model.backupMessage, "error");
      if (error && (error.status === 409 || info.code === "JOB_BUSY" || info.code === "BACKUP_DELETE_PARTIAL" || info.fileDeleted === true)) refreshState();
      renderPanel();
    }).then(function () { model.busy = false; renderPanel(); });
  }

  function startScopedChainJob(label, kind, body, successText) {
    var backup = backupState();
    var coexist = (model.data && model.data.coexistence) || (backup && backup.coexistence);
    if (!backupWriteAllowed(backup, coexist)) { setStatus("当前不可写入：需要旧备份插件 absent、备份与共存均允许写入且无运行中任务。", "error"); renderPanel(); return; }
    if (taskBusy()) { setStatus("已有任务进行中，请等待完成后再操作。", "warn"); renderPanel(); return; }
    beginTask(label, kind);
    model.busy = true; renderPanel();
    request("POST", "/backup/api/delete", body).then(function (payload) {
      if (!payload || !payload.jobId) throw new Error("Host 未返回任务编号");
      model.task = { label: label, kind: kind, state: "running", phase: "queued", message: "等待任务开始", percent: null, jobId: payload.jobId };
      model.status = String(label) + "任务已受理（任务号 " + String(payload.jobId).slice(0, 8) + "），等待 Host 进度";
      model.tone = "ok"; renderStatusOnly();
      model.backupMessage = String(label) + "任务已提交（任务号 " + String(payload.jobId).slice(0, 8) + "），等待进度。";
      model.backupTone = "ok";
      startJobPolling(); renderPanel();
    }).catch(function (error) {
      model.task = { label: label, kind: kind, state: "failed", message: errorMessage(error), percent: null, error: error && error.payload ? error.payload : null };
      model.backupMessage = String(label) + "失败：" + errorMessage(error);
      model.backupTone = "error";
      setStatus(model.backupMessage, "error");
      renderPanel();
    }).then(function () { model.busy = false; renderPanel(); });
  }

  function submitChainAction(cc) {
    if (!cc || !cc.scope) return;
    var body = { scope: cc.scope, confirm: true };
    if (cc.chainId) body.chainId = cc.chainId;
    var label = cc.scope === "migrate" || cc.scope === "migrate-all" ? "迁移旧链" : (cc.scope === "rebuild-index" ? "重建链索引" : (cc.scope === "chain-damaged" ? "删除已损坏整条链" : "删除整条链"));
    var kind = cc.scope === "rebuild-index" ? "repair" : (cc.scope === "migrate" || cc.scope === "migrate-all" ? "migrate" : "delete");
    model.chainConfirm = null;
    startScopedChainJob(label, kind, body, "链操作已提交");
  }

  function submitTruncateAction(tc) {
    if (!tc || !tc.chainId) return;
    model.truncateConfirm = null;
    startScopedChainJob("截断链", "delete", { scope: "truncate", chainId: tc.chainId, fromIndex: tc.fromIndex, confirm: true }, "截断已提交");
  }

  // 仅在紧急救援状态（model.emergency === true）可用；正常状态不提供紧急备份入口。
  function startEmergencyBackup() {
    if (model.emergency !== true) {
      setBackupMessage("紧急备份只在紧急救援状态提供；正常状态请使用“立即备份”。", "warn");
      return;
    }
    var backup = backupState();
    var coexist = (model.data && model.data.coexistence) || (backup && backup.coexistence);
    if (!backupWriteAllowed(backup, coexist)) { setBackupMessage("当前不可写入紧急备份：需要旧备份插件 absent、备份与共存均允许写入。", "error"); return; }
    if (taskBusy()) { setBackupMessage("已有任务进行中，请等待完成后再提交紧急备份。", "warn"); return; }
    if (!model.emergencyArmed) { model.emergencyArmed = true; setBackupMessage("紧急备份强制包含工作区文件，也含明文聊天，不会标记为健康基线。再次点击确认后提交。", "warn"); return; }
    model.emergencyArmed = false;
    beginTask("紧急备份", "emergency");
    model.backupMessage = "正在提交紧急备份任务…"; model.backupTone = "warn"; model.busy = true; renderPanel();
    request("POST", "/backup/api/emergency", { origin: "normal" }).then(function (payload) {
      if (!payload || payload.started !== true) throw new Error(String(payload && payload.reason ? payload.reason : "Host 未开始紧急备份"));
      model.task = { label: "紧急备份", kind: "emergency", state: "running", phase: "queued", message: "等待任务开始", percent: null, jobId: payload.jobId };
      model.status = "任务已受理（紧急备份，任务号 " + String(payload.jobId).slice(0, 8) + "），等待 Host 进度";
      model.tone = "ok"; renderStatusOnly();
      model.backupMessage = "紧急备份任务已提交，等待进度。"; model.backupTone = "ok";
      startJobPolling(); renderPanel();
    }).catch(function (error) {
      model.task = { label: "紧急备份", kind: "emergency", state: "failed", message: errorMessage(error), percent: null };
      setStatus("紧急备份失败：" + errorMessage(error), "error");
      model.backupMessage = "紧急备份失败：" + errorMessage(error); model.backupTone = "error"; renderPanel();
    }).then(function () { model.busy = false; renderPanel(); });
  }

  function startRestore() {
    var p = model.preview || {};
    var backup = backupState();
    var coexist = (model.data && model.data.coexistence) || (backup && backup.coexistence);
    var gate = restoreGate();
    if (!gate.enabled) { setBackupMessage("恢复写入未开放：" + gate.reason, "error"); return; }
    if (!backupWriteAllowed(backup, coexist)) { setBackupMessage("当前不可写入恢复：需要旧备份插件 absent 且备份/共存均允许写入。", "error"); return; }
    if (taskBusy()) { setBackupMessage("已有任务进行中，请等待完成后再提交恢复。", "warn"); return; }
    var cross = isCrossVersionPreview(p);
    var pluginRestore = pluginRestoreOf(p);
    var pluginRiskRequired = !!(pluginRestore && pluginRestore.riskyCount > 0);
    // 预览/版本变化时清除旧勾选与旧二次确认。
    syncCrossVersionAck(p);
    syncRiskyPluginsAck(p);
    if (
      p.canRestore !== true ||
      p.targetFresh !== true ||
      (Array.isArray(p.conflicts) && p.conflicts.length) ||
      !String(p.previewId || "") ||
      (p.versionLevel !== "exact" && !cross) ||
      (cross && model.crossVersionAck !== true) ||
      (pluginRiskRequired && model.riskyPluginsAck !== true)
    ) {
      setBackupMessage(
        pluginRiskRequired && model.riskyPluginsAck !== true
          ? "风险插件恢复不可提交：必须先勾选“我已知悉上述风险，仍要恢复这些插件”，并满足全新目标、无冲突、预览有效。"
          : cross
          ? "跨版本恢复不可提交：必须先勾选“我已阅读并理解上述跨版本风险”，并满足全新目标、无冲突、预览有效。"
          : "预览不可恢复：必须全新目标、同版本、无冲突且持有有效 previewId。",
        "error"
      );
      return;
    }
    // 跨版本确认由服务端独立校验；这里按预览模式显式提交，不能只靠前端声称。
    var restorePayload = { confirm: true, previewId: String(p.previewId || "") };
    if (cross) restorePayload.crossVersionConfirm = true;
    if (pluginRiskRequired) {
      restorePayload.confirmRiskyPlugins = true;
      restorePayload.riskyPluginsToken = String((pluginRestore && pluginRestore.riskToken) || "");
    }
    beginTask("恢复", "restore");
    model.backupMessage = "正在提交恢复任务…"; model.backupTone = "warn"; model.busy = true; renderPanel();
    request("POST", "/backup/api/restore", restorePayload).then(function (response) {
      if (!response || !response.jobId) throw new Error("Host 未返回恢复任务编号");
      model.task = { label: "恢复", kind: "restore", state: "running", phase: "queued", message: "等待任务开始", percent: null, jobId: response.jobId };
      model.status = "任务已受理（恢复，任务号 " + String(response.jobId).slice(0, 8) + "），等待 Host 进度";
      model.tone = "ok"; renderStatusOnly();
      model.backupMessage = cross
        ? "跨版本恢复任务已提交；写入成功不代表目标核心兼容性验收通过，完成后必须立即冷重启并核对会话/工作区/附件/文件。"
        : "恢复任务已提交；恢复完成后必须立即冷重启。";
      model.backupTone = "ok";
      startJobPolling(); renderPanel();
    }).catch(function (error) {
      model.task = { label: "恢复", kind: "restore", state: "failed", message: errorMessage(error), percent: null };
      var codeText = error && error.code ? "（" + String(error.code) + "）" : "";
      model.backupMessage = "恢复启动失败" + codeText + "：" + errorMessage(error); model.backupTone = "error"; renderPanel();
    }).then(function () { model.busy = false; renderPanel(); });
  }

  function verifySelectedBackup() {
    var file = String(model.selectedBackup || "");
    if (!file) { setBackupMessage("请先点击选中一条备份记录。", "warn"); return; }
    if (taskBusy()) return;
    beginTask("校验备份", "verify");
    model.backupMessage = "正在提交校验任务…"; model.backupTone = "warn"; model.busy = true; renderPanel();
    request("POST", "/backup/api/verify", { file: file }).then(function (payload) {
      if (!payload || !payload.jobId) throw new Error("Host 未返回校验任务编号");
      model.task = { label: "校验备份", kind: "verify", state: "running", phase: "queued", message: "等待任务开始", percent: null, jobId: payload.jobId };
      model.status = "任务已受理（校验备份，任务号 " + String(payload.jobId).slice(0, 8) + "），等待 Host 进度";
      model.tone = "ok"; renderStatusOnly();
      model.backupMessage = "校验任务已提交（任务号 " + String(payload.jobId).slice(0, 8) + "），等待结果。"; model.backupTone = "ok";
      startJobPolling(); renderPanel();
    }).catch(function (error) {
      var aborted = error && (error.code === "REQUEST_ABORTED" || error.name === "AbortError");
      model.task = { label: "校验备份", kind: "verify", state: "failed", message: aborted ? "请求中止：校验结果未知（不代表备份损坏）；请刷新状态或重新校验。" : "校验任务启动失败：" + errorMessage(error), percent: null };
      model.backupMessage = model.task.message; model.backupTone = "error";
      if (!aborted) refreshState();
    }).then(function () { model.busy = false; renderPanel(); });
  }

  function inspectSelectedBackup() {
    var file = String(model.selectedBackup || "");
    if (!file) { setBackupMessage("请先点击选中一条备份记录。", "warn"); return; }
    if (taskBusy()) return;
    beginTask("检查/预览", "inspect");
    model.backupMessage = "正在提交只读预览任务…"; model.backupTone = "warn"; model.busy = true; renderPanel();
    request("POST", "/backup/api/inspect", { file: file }).then(function (payload) {
      if (!payload || !payload.jobId) throw new Error("Host 未返回预览任务编号");
      model.task = { label: "检查/预览", kind: "inspect", state: "running", phase: "queued", message: "等待任务开始", percent: null, jobId: payload.jobId };
      model.status = "任务已受理（检查/预览，任务号 " + String(payload.jobId).slice(0, 8) + "），等待 Host 进度";
      model.tone = "ok"; renderStatusOnly();
      model.backupMessage = "预览任务已提交，等待结果。"; model.backupTone = "ok";
      startJobPolling(); renderPanel();
    }).catch(function (error) {
      var aborted = error && (error.code === "REQUEST_ABORTED" || error.name === "AbortError");
      model.preview = null; model.previewView = false;
      model.task = { label: "检查/预览", kind: "inspect", state: "failed", message: aborted ? "请求中止：预览结果未知（不代表备份损坏）；请刷新状态或重新预览。" : "预览任务启动失败：" + errorMessage(error), percent: null };
      model.backupMessage = model.task.message; model.backupTone = "error";
      if (!aborted) refreshState();
    }).then(function () { model.busy = false; renderPanel(); });
  }

  // ── 15b. 使用说明 / 气泡设置 / 两态提示 ─────────────────────────────────
  function renderEmergencyBanner(body) {
    var banner = el("div", "dshm-sec-emergency-banner");
    banner.setAttribute("data-role", "emergency-banner");
    banner.appendChild(el("strong", "", "紧急救援状态"));
    banner.appendChild(el("span", "", "检测到插件加载异常。请先做“紧急备份”，再按下面已自动展开的使用说明处理故障插件；不要直接恢复或覆盖当前实例。"));
    body.appendChild(banner);
  }

  function normalRescueActionLabel(active, legacy) {
    if (active && legacy) return "恢复救援停用项（" + active + "）·清理遗留救援标记（" + legacy + "）";
    if (active) return "恢复救援停用项（" + active + "）";
    if (legacy) return "清理遗留救援标记（" + legacy + "）";
    return "恢复救援停用项";
  }

  // 正常态不提供“停用”按钮，但如果之前救援写入过临时停用行，必须留一个恢复入口，
  // 否则成功救援并冷重启后用户将无法撤销救援写入。
  function renderRescueCleanup(body) {
    var data = model.data || {};
    var rows = Array.isArray(data.rescueRows) ? data.rescueRows : [];
    var legacyRows = Array.isArray(data.rescueLegacyRows) ? data.rescueLegacyRows : [];
    var anomalies = Array.isArray(data.rescueAnomalies) ? data.rescueAnomalies : [];
    if (!rows.length && !legacyRows.length && !anomalies.length) return;
    var card = el("div", "dshm-sec-card");
    card.setAttribute("data-section", "rescue-cleanup");
    card.appendChild(el("div", "dshm-sec-section-title", "救援写入待清理"));
    if (rows.length) {
      card.appendChild(el("div", "dshm-sec-note", "检测到 " + rows.length + " 个活跃救援停用项。确认 DSHM 已能正常启动后，可以恢复这些临时停用行；恢复可能重新启用故障插件。"));
    }
    if (legacyRows.length) {
      card.appendChild(el("div", "dshm-sec-note", "检测到 " + legacyRows.length + " 个已重新启用的遗留救援标记（disabled:false）。清理只移除本插件标记，保留现有 id 和 disabled:false，不等于再次恢复启用。"));
    }
    if (anomalies.length) {
      card.appendChild(el("div", "dshm-sec-note dshm-sec-note-error", anomalies.length + " 个救援标记结构异常，已保持只读，不会自动删除或改写。"));
    }
    if ((rows.length || legacyRows.length) && data.writable !== true) {
      // 只读/不可写时不显示可执行写入按钮，只说明原因；服务端 /restore 仍会独立复核。
      card.appendChild(el("div", "dshm-sec-note dshm-sec-note-error", "当前状态只读或不可写，暂时不能回滚救援写入。" + (data.readOnlyReason ? "原因：" + String(data.readOnlyReason) : "")));
    } else if (rows.length || legacyRows.length) {
      var busy = model.busy || taskBusy();
      var row = el("div", "dshm-sec-row");
      row.appendChild(button(normalRescueActionLabel(rows.length, legacyRows.length), {
        disabled: busy,
        title: busy ? "当前有任务进行中或面板忙碌，完成后再操作" : "只处理本插件精确标记：活跃项恢复；遗留项仅清理标记",
        onClick: restoreRescue
      }));
      card.appendChild(row);
      if (busy) card.appendChild(el("div", "dshm-sec-sub", "当前有任务进行中，完成后再操作；不会绕过服务端检查。"));
    }
    var names = [];
    for (var i = 0; i < rows.length; i += 1) {
      var item = rows[i];
      var name = typeof item === "string" ? item : String((item && (item.id || item.name)) || "");
      if (name) names.push("活跃：" + name);
    }
    for (var j = 0; j < legacyRows.length; j += 1) {
      var legacyItem = legacyRows[j];
      var legacyName = typeof legacyItem === "string" ? legacyItem : String((legacyItem && (legacyItem.id || legacyItem.name)) || "");
      if (legacyName) names.push("遗留：" + legacyName);
    }
    if (names.length) card.appendChild(el("div", "dshm-sec-sub", names.join(" · ")));
    body.appendChild(card);
  }

  function helpSection(container, title) {
    container.appendChild(el("h4", "", title));
  }

  function helpParagraph(container, text) {
    container.appendChild(el("p", "", text));
  }

  function helpSteps(container, ordered, items) {
    var list = el(ordered === true ? "ol" : "ul", "");
    for (var i = 0; i < items.length; i += 1) list.appendChild(el("li", "", items[i]));
    container.appendChild(list);
  }

  function renderCompactHelp(container) {
    helpSection(container, "先看最常用的四步");
    helpSteps(container, false, [
      "先看上面的“状态 / 诊断”：确认救援、备份服务和旧备份插件状态是否正常。",
      "紧急备份只在紧急救援状态（启动失败/救援页）提供；第一次点击只是准备，再点一次确认后才会开始。",
      "紧急备份不等于健康基线。",
      "恢复只用于全新的空实例：选中备份 → 预览 → 确认 → 恢复；完成后必须冷重启。",
      "在顶部“自动备份”中调整备份和清理设置。只有回答完整结束、下次启动补备两个来源；四类后缀：baseline（健康基线）：回答完整结束后或合法启动补备产生，紧急备份不属于此类；emergency（紧急现场备份）：紧急救援时主动创建、用于保留故障现场，不等于健康基线；manual（手动备份）：用户主动创建，默认 A／B 清理范围不自动删除；pre-restore（恢复前安全快照）：恢复操作前创建、用于恢复失败或误操作时回退，默认 A／B 清理范围不自动删除；A 仅清理 baseline，B 分类型清理 baseline 和 emergency（默认范围），C 才包含 manual 和 pre-restore 且需 Host 校验的显式确认；保存设置或降低保留份数不会立即删除，只会在后续符合条件的新健康备份成功后清理。",
      "自动备份：每 N 次有效回答备份一次（默认 3，1–20）；启动补备也受阈值/可追溯事件约束，打开安全中心/切后台/重进不触发备份；增量周期默认 5（1–20，1=每次全量），保留份数按可恢复快照点计算、链整链保留；增量链恢复需完整链验证，删除父包前检查引用关系。",
      "恢复会同时重建会话标题缓存（冷重启后侧边栏直接显示标题）；用户插件随备份恢复但全部默认关闭；红色高危横幅列出建议卸载的插件，必须独立勾选确认才能继续；旧备份只有插件清单时不会安装插件。",
      "更完整的说明在侧边栏“安全中心”里；本说明只讲最常用、最关键的操作。"
    ]);
    helpParagraph(container, BACKUP_PRIVACY_NOTICE);
  }

  function renderFullHelp(container, emergency) {
    if (emergency) {
      helpSection(container, "现在是什么情况");
      helpParagraph(container, "DSHM 检测到插件加载失败，正常界面起不来，所以显示救援页。这里的操作只负责“让 DSHM 先启动”，不会自动修复或删除插件本身。");
      helpSection(container, "怎么做紧急备份");
      helpSteps(container, true, [
        "点“紧急备份”。第一次点击只是准备，不会马上开始。",
        "看清提示后，再点一次确认。",
        "等待进度走完；不要关闭页面或重复提交。紧急备份包含明文内容，不会标记为健康基线。"
      ]);
      helpSection(container, "怎么选择备份并恢复");
      helpSteps(container, true, [
        "本次救援页不提供恢复按钮；先让 DSHM 正常启动，再从安全中心的“备份/恢复”进入。",
        "在备份列表里选中一条备份。",
        "先点“预览”，确认目标全新、版本一致、无冲突、容量足够。",
        "按提示确认恢复；跨版本必须先勾选风险并再次确认。"
      ]);
      helpSection(container, "什么时候用“停用”");
      helpParagraph(container, "只在确认某个第三方插件导致启动失败时使用：勾选它并点“停用所选并等待重启”。不要停用 @deepseek-ai/* 内置行、救援插件自身或无法确认来源的行。停错了可以点“恢复救援停用项”回滚。");
      helpSection(container, "恢复前要注意什么");
      helpParagraph(container, "先备份；确认目标是全新的空实例；恢复前和恢复过程中不要新建会话、工作区或修改工作区文件；不要在主力实例上试验。");
      helpSection(container, "恢复后检查什么");
      helpParagraph(container, "写入成功后立即划掉后台重新打开应用（冷重启）；重启后核对会话、工作区、附件和文件是否都在；跨版本恢复还必须人工确认兼容性。最近一次结果可在“备份与恢复”里查看。");
      helpSection(container, "重要提醒");
      helpSteps(container, false, [
        "停用或回滚后必须冷重启，并在重启后重新检查是否生效。",
        BACKUP_PRIVACY_NOTICE,
        "恢复只能用于全新实例；跨版本恢复不代表兼容性验收通过。",
        "恢复完成后立即冷重启，不要继续使用当前实例。",
        "紧急备份不等于健康基线。"
      ]);
      return;
    }
    helpSection(container, "这个面板是做什么的");
    helpParagraph(container, "它把 DSHM 的安全相关操作放在一个地方：看当前状态、做常规手动备份、把备份恢复到全新实例，以及启动失败时的插件救援；紧急备份只在紧急救援状态提供。所有写入都只在本机进行，需要你明确确认。");

    helpSection(container, "状态 / 诊断怎么看");
    helpParagraph(container, "最上面的“状态 / 诊断”列出运行版本、救援是否可写、备份服务状态、旧备份插件、当前任务和是否需要冷重启。绿色是正常，黄色或红色是需要处理的提示。看不懂时先截图或复制诊断，不要直接点恢复。");

    helpSection(container, "气泡有什么用");
    helpParagraph(container, "气泡是随时能点开的快捷入口，点击后打开本面板。你可以在下面的“气泡设置”里隐藏气泡；隐藏只影响显示，不影响自动备份、异常检测和救援，手动功能仍可从侧边栏“安全中心”进入。");

    helpSection(container, "紧急备份怎么用");
    helpSteps(container, true, [
      "紧急备份只在紧急救援状态（启动失败页或安全中心紧急救援态）提供；正常状态只提供常规“立即备份”。",
      "点“紧急备份”。第一次点击只是准备，不会马上开始。",
      "看清提示后，再点一次“再次点击确认紧急备份”。",
      "等待进度条走完；不要关闭页面或重复提交。"
    ]);
    helpParagraph(container, "紧急备份强制包含工作区文件，也含明文聊天，不会标记为健康基线。");

    helpSection(container, "备份恢复怎么做");
    helpSteps(container, true, [
      "在“备份列表”里点一条备份，先点“预览”。",
      "预览会检查文件完整性、目标是否全新、版本是否一致、路径冲突和容量。",
      "同版本备份确认后即可恢复；跨版本必须先勾选风险，再点一次确认。",
      "恢复完成后立即冷重启，并核对会话、工作区、附件和文件。"
    ]);
    helpParagraph(container, "若预览显示不含工作区文件，" + WORKSPACE_EXCLUDED_RESTORE_NOTICE + "如果创建恢复前安全快照，它仍会强制包含目标实例的工作区文件。");
    helpParagraph(container, "恢复只能用于全新的空实例；不要在日常使用的实例上试验，也不要在恢复前、恢复中或恢复后的冷重启前新建会话、改动工作区文件。");

    helpSection(container, "恢复会话标题与用户插件怎么处理");
    helpSteps(container, false, [
      "会话标题：上游把标题保存在会话日志的 session/title 事件中；侧边栏冷列表读取持久投影缓存。恢复阶段会从已恢复日志按上游 last-wins 规则重建标题缓存，冷重启后无需逐个点开会话就能显示正确标题；真正没有有效标题的会话仍显示上游“未命名”，不伪造标题。",
      "用户插件：备份包含 profile 安装的用户插件及依赖的实际文件（不包含 @deepseek-ai/* 核心组件，也不覆盖当前救援插件）；恢复后所有插件默认关闭——只登记到 profile 依赖与 node_modules，不加入 profile 的 bundle 启用列表，不新增任何启用行，冷重启不会执行；之后可在插件页手动逐个启用。",
      "风险插件：存在加载失败证据（loader fiber.state=3、既有救援异常/失败诊断）、版本/平台/Node/DSH 要求不兼容、依赖缺失、重复行 id 或 payload 不可用等明确证据时，预览顶部会显示红色“高风险：以下插件存在故障证据，建议卸载”横幅并逐条列出证据与建议；无证据的正常插件不会列入。",
      "风险确认：有风险插件时必须独立勾选风险确认；Host 会重新核对风险列表、预览和 backup SHA 绑定的风险令牌后才允许恢复，预览/文件/证据变化会令旧确认失效。恢复完成后风险列表继续显示；问题插件仍只是默认关闭，不会自动卸载、删除或重新启用。",
      "旧备份：若 manifest 只有 plugin-inventory 而没有 pluginPayloads，界面明确显示“旧备份只有插件清单，缺少插件文件，未恢复安装”，不会把清单当作安装包，也不会伪造恢复成功；会话标题仍可依据旧备份日志兼容重建。"
    ]);

    helpSection(container, "自动备份与清理怎么用");
    helpParagraph(container, "点击顶部“自动备份”调整设置，点击“返回备份/恢复”返回。没有历史设置的新安装默认关闭自动备份、回答完成后备份和下次启动补备；已有 config.json 或 UI 明确保存过的设置优先，升级不会把明确开启/关闭的选择改写。保存后生效。");
    helpParagraph(container, "四类备份后缀：baseline（健康基线）：回答完整结束后或合法启动补备产生的健康基线；紧急备份不属于此类。emergency（紧急现场备份）：紧急救援时主动创建的现场备份，用于保留故障现场，不等于健康基线。manual（手动备份）：用户主动创建的手动备份；默认 A／B 清理范围不自动删除。pre-restore（恢复前安全快照）：恢复操作前创建的安全快照，用于恢复失败或误操作时回退；默认 A／B 清理范围不自动删除。");
    helpSteps(container, false, [
      "自动备份只保留两个触发来源：回答完整结束事件（达到“每 N 次有效回答备份一次”阈值后触发）与下次启动补备；排除退出/后台/周期定时器/每日定时。",
      "退出应用、进入后台、运行期间周期定时器或每日定时都不会触发自动备份；关闭自动备份后，已经在等待的旧回调也会失效。",
      "每 N 次有效回答备份一次（默认 3，范围 1–20）；启动补备也受阈值/可追溯事件约束，打开安全中心、切后台或重进页面不会触发备份。修改阈值不会立即触发备份或删除旧文件；保存设置不触发备份；阈值修改不清空已累计计数；老用户缺失字段默认 3/5。",
      "增量周期默认 5（1–20；1=每次全量）：每积累若干个增量后生成新的全量基线；保留份数按可恢复快照点计算，增量链整链保留，不会删除仍被后续增量引用的父包；删除父包前 Host 会检查引用关系。",
      "增量链恢复需完整链验证：先验证全量基线与所有后续增量，再在临时 staging 重建完整逻辑快照；任一成员缺失/被篡改/链断裂会拒绝恢复。",
      "清理范围：A 仅清理 baseline（旧自动基线）；B 分类型清理 baseline 和 emergency，是默认范围，manual 和 pre-restore 不自动删除；C 才包含 manual 和 pre-restore，从 A/B 切换到 C 时必须经过 Host 校验的显式确认（界面勾选并提交 confirmScopeC，Host 独立校验，未确认返回 409）。",
      "保留份数允许 0-100 的整数（0 表示后续清理不保留该类型旧备份；本次新验证成功的新备份与最后可用恢复点仍保留）；降低份数不会立即删除文件，只会在下一次新备份发布、最终复验通过且满足健康备份条件后生效。",
      "新备份包含不完整/不稳定会话时不会清理旧健康备份；手动备份/紧急备份仍会保留这种快照并明确警告部分会话可能不可恢复。complete:true 只表示会话日志结构可恢复，不等于模型回答完整。",
      "设置文件损坏时自动备份与自动清理暂停，手动备份仍可用；紧急救援状态下仍可手动紧急备份；界面会显示损坏原因。紧急救援状态下设置只读，不影响紧急备份和救援。",
      "问答完成事件不可用时界面会明确报告阻塞原因，并保留下次启动补备，不会用退出事件冒充回答完成。"
    ]);

    helpSection(container, "异常救援怎么用（只在紧急救援状态出现）");
    helpParagraph(container, "只有检测到插件加载失败、进入紧急救援状态时，面板才会显示“停用选中行”和“回滚本插件救援写入”。正常状态不会显示停用按钮；如果之前救援写入过临时停用行，正常态会显示“救援写入待清理”，可在那时回滚。");
    helpSteps(container, false, [
      "勾选疑似故障的第三方插件，点“停用选中行”。",
      "冷重启后回到本面板，只读确认 loader 行是否已停用。",
      "如果确认是误停用，再点“回滚本插件救援写入”，并再次冷重启。"
    ]);
    helpParagraph(container, "不要停用 @deepseek-ai/* 内置行、救援插件自身或无法确认来源的行。");

    helpSection(container, "最近一次恢复结果怎么看");
    helpParagraph(container, "成功或失败的摘要、会话/工作区/文件数量、是否需要冷重启会直接显示。文件路径、跳过清单和完整报告等大段内容默认折叠，点“查看完整详情”展开，内容不会被截断。");

    helpSection(container, "重要提醒");
    helpSteps(container, false, [
      "停用或回滚后必须冷重启，并在重启后重新检查是否生效。",
      BACKUP_PRIVACY_NOTICE,
      "恢复只能用于全新、同核心版本的实例；跨版本恢复必须额外确认，且不代表兼容性验收通过。",
      "执行恢复前、恢复过程中以及恢复完成后的冷重启前，不得创建任何对话、工作区或修改工作区文件。",
      "恢复完成后立即冷重启，不要继续使用当前实例。",
      "紧急备份不等于健康基线。"
    ]);
  }

  function renderHelp(body) {
    var emergency = model.emergency === true;
    var details = document.createElement("details");
    details.className = "dshm-sec-help";
    details.setAttribute("data-section", "help");
    details.setAttribute("data-role", "help");
    var detailsKey = emergency ? "security-help-emergency" : "security-help-normal";
    if (emergency && model.helpAutoOpenPending === true) {
      model.helpAutoOpenPending = false;
      model.helpOpen = true;
      model.detailsOpen[detailsKey] = true;
    }
    bindDetailsState(details, detailsKey, model.helpOpen, function (value) {
      model.helpOpen = value;
      if (emergency) summary.textContent = value ? "救援使用说明（可收起）" : "救援使用说明（点这里展开）";
    });
    var open = details.open;
    var summaryText;
    if (emergency) summaryText = open ? "救援使用说明（可收起）" : "救援使用说明（点这里展开）";
    else if (model.entryMode === "bubble") summaryText = "使用说明 · 最常用的操作（点这里展开）";
    else summaryText = "详细使用说明（点这里展开）";
    var summary = el("summary", "", summaryText);
    details.appendChild(summary);
    var content = el("div", "dshm-sec-help-body");
    if (!emergency && model.entryMode === "bubble") renderCompactHelp(content);
    else renderFullHelp(content, emergency);
    details.appendChild(content);
    body.appendChild(details);
  }

  function applyPreviewAppearance(node) {
    if (!node) return;
    try {
      var scale = bubbleScale();
      node.style.boxSizing = "border-box";
      node.style.overflow = "hidden";
      node.setAttribute("aria-label", uiPrefs.text);
      node.title = uiPrefs.text;
      if (model.image) {
        node.textContent = "";
        node.style.background = "transparent";
        node.style.backgroundImage = 'url("' + model.image.url + '")';
        node.style.backgroundSize = "contain";
        node.style.backgroundPosition = "center";
        node.style.backgroundRepeat = "no-repeat";
        node.style.backgroundOrigin = "border-box";
        node.style.backgroundClip = "border-box";
        node.style.border = "0";
        node.style.borderRadius = "0";
        node.style.boxShadow = "none";
        node.style.backdropFilter = "none";
        node.style.filter = "none";
        node.style.overflow = "visible";
        node.style.minWidth = "0";
        node.style.minHeight = "0";
        node.style.width = Math.round(48 * scale) + "px";
        node.style.height = Math.round(48 * scale) + "px";
        node.style.padding = "0";
        node.style.fontSize = "0";
        node.style.lineHeight = "0";
      } else {
        node.textContent = uiPrefs.text;
        node.style.backgroundImage = "none";
        node.style.background = uiPrefs.bg;
        node.style.color = uiPrefs.fg;
        node.style.width = "";
        node.style.height = "";
        node.style.minWidth = "";
        node.style.minHeight = Math.round(30 * scale) + "px";
        node.style.padding = Math.round(9 * scale) + "px " + Math.round(14 * scale) + "px";
        node.style.fontSize = Math.round(12 * scale * 10) / 10 + "px";
        node.style.lineHeight = "1";
        node.style.borderRadius = "999px";
        node.style.border = "1px solid rgba(0,0,0,.18)";
        node.style.boxShadow = "";
        node.style.backdropFilter = "";
        node.style.filter = "";
        node.style.backgroundOrigin = "";
        node.style.backgroundClip = "";
        node.style.overflow = "";
      }
    } catch (error) {
      // ignore
    }
  }

  function updateBubblePreview() {
    try {
      var node = model.panel && model.panel.body ? model.panel.body.querySelector('[data-role="bubble-preview"]') : null;
      applyPreviewAppearance(node);
    } catch (error) {
      // ignore
    }
  }

  function renderBubbleSettingsOnly() {
    try {
      if (model.panel) renderPanel();
    } catch (error) {
      // ignore
    }
  }

  function normalizeHexColor(value) {
    try {
      var text = String(value === undefined || value === null ? "" : value).trim();
      if (/^#[0-9a-fA-F]{6}$/.test(text)) return text.toLowerCase();
    } catch (error) {
      // ignore
    }
    return null;
  }

  function syncSwatches(kind) {
    try {
      var act = kind + "-swatch";
      var current = kind === "bg" ? uiPrefs.bg : uiPrefs.fg;
      var nodes = model.panel.body.querySelectorAll('[data-act="' + act + '"]');
      for (var i = 0; i < nodes.length; i += 1) {
        var color = String(nodes[i].getAttribute("data-color") || "").toLowerCase();
        nodes[i].setAttribute("aria-pressed", color === current ? "true" : "false");
      }
    } catch (error) {
      // ignore
    }
  }

  function syncImageUI() {
    try {
      var body = model.panel && model.panel.body;
      if (!body) return;
      var nameNode = body.querySelector('[data-role="image-name"]');
      if (nameNode) {
        if (model.imageBusy) nameNode.textContent = "正在读取图片……";
        else if (model.pendingStoredImage) nameNode.textContent = "正在恢复已保存图片……";
        else if (model.image) {
          nameNode.textContent = String(model.image.name) + " · " + formatSize(model.image.size) + " · " + String(BUBBLE_IMAGE_TYPES[model.image.type] || "图片");
        } else nameNode.textContent = "未选择图片";
      }
      var errorNode = body.querySelector('[data-role="image-error"]');
      if (errorNode) errorNode.textContent = model.imageError || "";
      var clear = body.querySelector('[data-act="bubble-image-clear"]');
      if (clear) clear.disabled = !model.image && model.imageBusy !== true && !model.pendingStoredImage;
    } catch (error) {
      // ignore
    }
  }

  function normalizeRemoteUiPrefs(raw) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
    var text = sanitizeBubbleText(raw.text, DEFAULT_BUBBLE_TEXT);
    var bg = normalizeHexColor(raw.bg) || DEFAULT_BUBBLE_BG;
    var fg = normalizeHexColor(raw.fg) || DEFAULT_BUBBLE_FG;
    var scale = Number(raw.scale);
    if (!isFinite(scale) || Math.round(scale) !== scale || scale < BUBBLE_SCALE_MIN || scale > BUBBLE_SCALE_MAX) scale = DEFAULT_BUBBLE_SCALE;
    var image = null;
    if (raw.image && typeof raw.image === "object") {
      var dataUrl = String(raw.image.dataUrl || "");
      var type = String(raw.image.type || "").toLowerCase();
      var size = Number(raw.image.size);
      var name = String(raw.image.name || "image");
      if (BUBBLE_IMAGE_TYPES[type] && /^data:image\/(?:png|jpeg|webp|gif);base64,/.test(dataUrl) && isFinite(size) && size > 0 && size <= BUBBLE_IMAGE_MAX_BYTES) {
        image = { url: dataUrl, name: name, type: type, size: size };
      }
    }
    return { text: text, bg: bg, fg: fg, scale: scale, hideBubble: raw.hideBubble === true, image: image };
  }

  function storedImageIsCurrent(token, imageToken, selectionSeq) {
    return token === model.prefsLoadSeq &&
      imageToken === model.storedImageToken &&
      model.imageSeq === selectionSeq &&
      model.prefsDirty.image !== true;
  }

  function decodeStoredImage(image, token, selectionSeq) {
    var imageToken = ++model.storedImageToken;
    model.pendingStoredImage = image;
    model.imageError = "";
    syncImageUI();
    var fail = function (message) {
      if (!storedImageIsCurrent(token, imageToken, selectionSeq)) return;
      model.pendingStoredImage = null;
      model.imageError = message || "已保存的图片无法解码，已保留文字气泡。";
      applyLauncherAppearance(model.launcher);
      updateBubblePreview();
      syncImageUI();
    };
    if (typeof Image !== "function") {
      fail("已保存的图片无法在当前环境解码，已保留文字气泡。");
      return;
    }
    var probe = new Image();
    probe.onload = function () {
      if (!storedImageIsCurrent(token, imageToken, selectionSeq)) return;
      var width = Number(probe.naturalWidth) || 0;
      var height = Number(probe.naturalHeight) || 0;
      if (!(width > 0 && height > 0)) {
        fail("已保存的图片无法解码，已保留文字气泡。");
        return;
      }
      if (!model.image) {
        model.image = { url: image.url, name: image.name, type: image.type, size: image.size, width: width, height: height };
      }
      model.pendingStoredImage = null;
      model.imageError = "";
      applyLauncherAppearance(model.launcher);
      updateBubblePreview();
      syncImageUI();
    };
    probe.onerror = function () {
      fail("已保存的图片无法解码，已保留文字气泡。");
    };
    try {
      probe.src = image.url;
    } catch (error) {
      fail("已保存的图片无法解码，已保留文字气泡。");
    }
  }

  function applyRemoteUiPrefs(prefs, token) {
    if (!prefs || token !== model.prefsLoadSeq) return;
    var dirty = model.prefsDirty;
    if (dirty.text !== true) uiPrefs.text = prefs.text;
    if (dirty.bg !== true) uiPrefs.bg = prefs.bg;
    if (dirty.fg !== true) uiPrefs.fg = prefs.fg;
    if (dirty.scale !== true) uiPrefs.scale = prefs.scale;
    if (dirty.hideBubble !== true) uiPrefs.hideBubble = prefs.hideBubble;
    if (uiPrefs.hideBubble === true) {
      removeLauncher();
      removeEdgeEntry();
    } else {
      showLauncher();
    }
    ensureSidebarEntry();
    applyLauncherAppearance(model.launcher);
    if (dirty.image !== true) {
      if (prefs.image) {
        if (!model.image && !model.pendingStoredImage) {
          decodeStoredImage(prefs.image, token, model.imageSeq);
        }
      } else {
        model.pendingStoredImage = null;
        model.storedImageToken += 1;
        model.image = null;
        model.imageError = "";
        updateBubblePreview();
        syncImageUI();
      }
    }
    if (model.open) renderPanel();
  }

  function ensureUiPrefsLoaded() {
    if (model.prefsLoadPromise) return model.prefsLoadPromise;
    var token = ++model.prefsLoadSeq;
    model.prefsLoadPromise = request("GET", "/ui-prefs").then(function (payload) {
      model.prefsLoaded = true;
      if (token !== model.prefsLoadSeq) {
        model.prefsLoadSettled = true;
        return;
      }
      var prefs = normalizeRemoteUiPrefs(payload && payload.prefs);
      if (prefs) applyRemoteUiPrefs(prefs, token);
      model.prefsLoadSettled = true;
      model.prefsLoadOk = prefs !== null;
      if (model.prefsSavePending) flushUiPrefsSave();
    }).catch(function () {
      // 读取失败不阻断安全中心、失败页救援或其他 Host 状态加载。
      model.prefsLoaded = true;
      model.prefsLoadSettled = true;
      model.prefsLoadOk = false;
      if (model.prefsSavePending) flushUiPrefsSave();
    });
    return model.prefsLoadPromise;
  }

  function buildUiPrefsPayload() {
    var scale = Number(uiPrefs.scale);
    if (!isFinite(scale)) scale = DEFAULT_BUBBLE_SCALE;
    scale = Math.max(BUBBLE_SCALE_MIN, Math.min(BUBBLE_SCALE_MAX, Math.round(scale)));
    return {
      text: sanitizeBubbleText(uiPrefs.text, DEFAULT_BUBBLE_TEXT),
      bg: normalizeHexColor(uiPrefs.bg) || DEFAULT_BUBBLE_BG,
      fg: normalizeHexColor(uiPrefs.fg) || DEFAULT_BUBBLE_FG,
      scale: scale,
      hideBubble: uiPrefs.hideBubble === true,
      image: (model.image || model.pendingStoredImage) ? {
        dataUrl: (model.image || model.pendingStoredImage).url,
        name: String((model.image || model.pendingStoredImage).name || "image"),
        type: String((model.image || model.pendingStoredImage).type || ""),
        size: Number((model.image || model.pendingStoredImage).size) || 0,
      } : null,
    };
  }

  function syncPrefsSaveUI() {
    try {
      var node = model.panel && model.panel.body ? model.panel.body.querySelector('[data-role="prefs-save-error"]') : null;
      if (!node) return;
      node.textContent = model.prefsSaveError || "";
      node.style.display = model.prefsSaveError ? "" : "none";
    } catch (error) {
      // ignore
    }
  }

  function flushUiPrefsSave() {
    if (!model.prefsSavePending) return;
    if (!model.prefsLoadSettled) {
      if (!model.prefsLoadPromise) ensureUiPrefsLoaded();
      return;
    }
    if (!model.prefsLoadOk) {
      model.prefsSavePending = false;
      model.prefsSaveError = "本页已生效，但保存失败，重启后可能恢复。";
      syncPrefsSaveUI();
      setStatus(model.prefsSaveError, "error");
      return;
    }
    model.prefsSavePending = false;
    var revision = model.prefsRevision;
    var payload = null;
    try {
      payload = buildUiPrefsPayload();
    } catch (error) {
      model.prefsSaveError = "本页已生效，但保存失败，重启后可能恢复。";
      syncPrefsSaveUI();
      return;
    }
    model.prefsSaveInFlight = true;
    request("PUT", "/ui-prefs", payload).then(function (response) {
      model.prefsSaveInFlight = false;
      if (!response || response.ok !== true) throw new Error("Host 未确认保存");
      if (model.prefsRevision !== revision) {
        model.prefsSavePending = true;
        flushUiPrefsSave();
        return;
      }
      model.prefsSaveError = "";
      syncPrefsSaveUI();
    }).catch(function () {
      model.prefsSaveInFlight = false;
      if (model.prefsRevision !== revision) {
        model.prefsSavePending = true;
        flushUiPrefsSave();
        return;
      }
      model.prefsSaveError = "本页已生效，但保存失败，重启后可能恢复。";
      syncPrefsSaveUI();
      setStatus(model.prefsSaveError, "error");
    });
  }

  function scheduleUiPrefsSave() {
    try {
      if (model.prefsSaveTimer) clearTimeout(model.prefsSaveTimer);
      model.prefsSaveTimer = setTimeout(function () {
        model.prefsSaveTimer = null;
        model.prefsSavePending = true;
        if (!model.prefsSaveInFlight) flushUiPrefsSave();
      }, 300);
    } catch (error) {
      model.prefsSavePending = true;
      if (!model.prefsSaveInFlight) flushUiPrefsSave();
    }
  }

  function markUiPrefsChanged(field) {
    if (field === "appearance") {
      model.prefsDirty.text = true;
      model.prefsDirty.bg = true;
      model.prefsDirty.fg = true;
      model.prefsDirty.scale = true;
      model.prefsDirty.image = true;
    } else if (field && model.prefsDirty[field] !== undefined) {
      model.prefsDirty[field] = true;
    }
    model.prefsRevision += 1;
    model.prefsSaveError = "";
    syncPrefsSaveUI();
    scheduleUiPrefsSave();
  }

  function cancelImageIo() {
    try {
      if (model.imageReader && typeof model.imageReader.abort === "function") model.imageReader.abort();
    } catch (error) {
      // ignore
    }
    model.imageReader = null;
    try {
      if (model.imageDecoder) {
        model.imageDecoder.onload = null;
        model.imageDecoder.onerror = null;
      }
    } catch (error) {
      // ignore
    }
    model.imageDecoder = null;
    model.storedImageToken += 1;
    model.pendingStoredImage = null;
    model.imageBusy = false;
  }

  function invalidateImageSelection() {
    model.imageSeq += 1;
    cancelImageIo();
    return model.imageSeq;
  }

  function failImageSelection(seq, message) {
    if (seq !== model.imageSeq) return;
    model.imageBusy = false;
    model.imageReader = null;
    model.imageDecoder = null;
    model.imageError = message;
    syncImageUI();
  }

  function decodeImageData(url, seq, file, kind) {
    if (typeof Image !== "function") {
      failImageSelection(seq, "当前环境无法执行图片解码；此前有效图片保持不变。");
      return;
    }
    var image = new Image();
    model.imageDecoder = image;
    image.onload = function () {
      if (seq !== model.imageSeq) return;
      model.imageDecoder = null;
      var width = Number(image.naturalWidth) || 0;
      var height = Number(image.naturalHeight) || 0;
      if (!(width > 0 && height > 0)) {
        failImageSelection(seq, "图片内容无法解码或已损坏；此前有效图片保持不变。");
        return;
      }
      model.image = {
        url: url,
        name: String(file.name || "image"),
        size: Number(file.size) || 0,
        type: kind,
        width: width,
        height: height
      };
      model.imageError = "";
      model.imageBusy = false;
      applyLauncherAppearance(model.launcher);
      updateBubblePreview();
      syncImageUI();
      markUiPrefsChanged("image");
    };
    image.onerror = function () {
      if (seq !== model.imageSeq) return;
      model.imageDecoder = null;
      failImageSelection(seq, "图片内容无法解码或已损坏；此前有效图片保持不变。");
    };
    try {
      image.src = url;
    } catch (error) {
      if (seq !== model.imageSeq) return;
      model.imageDecoder = null;
      failImageSelection(seq, "图片内容无法解码或已损坏；此前有效图片保持不变。");
    }
  }

  function syncScaleUI() {
    try {
      var node = model.panel && model.panel.body ? model.panel.body.querySelector('[data-role="scale-value"]') : null;
      if (node) node.textContent = String(uiPrefs.scale) + "%";
    } catch (error) {
      // ignore
    }
  }

  function applyColorValue(kind, color) {
    if (kind !== "bg" && kind !== "fg") return;
    uiPrefs[kind] = color;
    model[kind + "Draft"] = null;
    model[kind + "Error"] = "";
    applyLauncherAppearance(model.launcher);
    updateBubblePreview();
    syncSwatches(kind);
    markUiPrefsChanged(kind);
    try {
      var input = model.panel.body.querySelector('[data-act="' + kind + '-hex"]');
      if (input) input.value = color;
      var errorNode = model.panel.body.querySelector('[data-role="' + kind + '-error"]');
      if (errorNode) errorNode.textContent = "";
    } catch (error) {
      // ignore
    }
  }

  function handleColorInput(kind, input, errorNode) {
    var raw = String(input.value || "");
    model[kind + "Draft"] = raw;
    var color = normalizeHexColor(raw);
    if (!color) {
      model[kind + "Error"] = "请输入有效的 #RRGGBB，例如 #2f6fed；当前气泡颜色保持不变。";
      if (errorNode) errorNode.textContent = model[kind + "Error"];
      return;
    }
    uiPrefs[kind] = color;
    model[kind + "Error"] = "";
    if (errorNode) errorNode.textContent = "";
    applyLauncherAppearance(model.launcher);
    updateBubblePreview();
    syncSwatches(kind);
    markUiPrefsChanged(kind);
  }

  function renderColorGroup(container, label, kind, presets) {
    var field = el("div", "dshm-sec-field");
    field.appendChild(el("label", "", label));
    var row = el("div", "dshm-sec-swatches");
    var current = kind === "bg" ? uiPrefs.bg : uiPrefs.fg;
    for (var i = 0; i < presets.length; i += 1) {
      (function (color) {
        var swatch = el("button", "dshm-sec-swatch");
        swatch.type = "button";
        swatch.style.background = color;
        swatch.setAttribute("data-act", kind + "-swatch");
        swatch.setAttribute("data-color", color);
        swatch.setAttribute("aria-label", label + " " + color);
        swatch.setAttribute("aria-pressed", color === current ? "true" : "false");
        swatch.addEventListener("click", function () {
          applyColorValue(kind, color);
        });
        row.appendChild(swatch);
      })(presets[i]);
    }
    field.appendChild(row);
    var input = el("input", "dshm-sec-hex");
    input.type = "text";
    input.maxLength = 7;
    input.value = model[kind + "Draft"] !== null ? model[kind + "Draft"] : current;
    input.setAttribute("data-act", kind + "-hex");
    input.setAttribute("aria-label", label + "十六进制");
    var errorNode = el("div", "dshm-sec-error");
    errorNode.setAttribute("data-role", kind + "-error");
    errorNode.textContent = model[kind + "Error"] || "";
    input.addEventListener("input", function () {
      handleColorInput(kind, input, errorNode);
    });
    input.addEventListener("change", function () {
      var color = normalizeHexColor(input.value);
      if (color) {
        uiPrefs[kind] = color;
        model[kind + "Draft"] = null;
        model[kind + "Error"] = "";
        input.value = color;
        if (errorNode) errorNode.textContent = "";
        applyLauncherAppearance(model.launcher);
        updateBubblePreview();
        syncSwatches(kind);
        markUiPrefsChanged(kind);
      }
    });
    field.appendChild(input);
    field.appendChild(errorNode);
    container.appendChild(field);
  }

  function imageKind(file) {
    try {
      var type = String(file && file.type ? file.type : "").toLowerCase();
      if (BUBBLE_IMAGE_TYPES[type]) return type;
      var name = String(file && file.name ? file.name : "").toLowerCase();
      if (/\.png$/.test(name)) return "image/png";
      if (/\.jpe?g$/.test(name)) return "image/jpeg";
      if (/\.webp$/.test(name)) return "image/webp";
      if (/\.gif$/.test(name)) return "image/gif";
    } catch (error) {
      // ignore
    }
    return "";
  }

  function handleImageFile(file, input) {
    if (!file) return;
    var seq = ++model.imageSeq;
    cancelImageIo();
    model.imageError = "";
    var kind = imageKind(file);
    if (!kind) {
      failImageSelection(seq, "不支持的图片类型：仅支持 PNG、JPEG、WebP、GIF；此前有效图片保持不变。");
      return;
    }
    if (Number(file.size) > BUBBLE_IMAGE_MAX_BYTES) {
      failImageSelection(seq, "图片超过 2 MiB 限制（当前 " + formatSize(file.size) + "）；此前有效图片保持不变。");
      return;
    }
    if (typeof FileReader !== "function") {
      failImageSelection(seq, "当前页面不支持本机图片读取；此前有效图片保持不变。");
      return;
    }
    model.imageBusy = true;
    syncImageUI();
    var reader = new FileReader();
    model.imageReader = reader;
    reader.onload = function () {
      if (seq !== model.imageSeq) return;
      model.imageReader = null;
      try {
        var url = String(reader.result || "");
        if (!/^data:image\//i.test(url)) {
          failImageSelection(seq, "读取到的图片数据无效；此前有效图片保持不变。");
          return;
        }
        decodeImageData(url, seq, file, kind);
      } catch (error) {
        failImageSelection(seq, "图片内容无法解码或已损坏；此前有效图片保持不变。");
      }
    };
    reader.onerror = function () {
      if (seq !== model.imageSeq) return;
      model.imageReader = null;
      failImageSelection(seq, "读取图片失败，请重新选择；此前有效图片保持不变。");
    };
    reader.onabort = function () {
      if (seq !== model.imageSeq) return;
      model.imageReader = null;
      model.imageBusy = false;
      syncImageUI();
    };
    try {
      reader.readAsDataURL(file);
    } catch (error) {
      if (seq !== model.imageSeq) return;
      model.imageReader = null;
      failImageSelection(seq, "读取图片失败：" + errorMessage(error));
    }
  }

  function resetAppearance() {
    invalidateImageSelection();
    uiPrefs.text = DEFAULT_BUBBLE_TEXT;
    uiPrefs.bg = DEFAULT_BUBBLE_BG;
    uiPrefs.fg = DEFAULT_BUBBLE_FG;
    uiPrefs.scale = DEFAULT_BUBBLE_SCALE;
    model.image = null;
    model.imageError = "";
    model.bgDraft = null;
    model.fgDraft = null;
    model.bgError = "";
    model.fgError = "";
    applyLauncherAppearance(model.launcher);
    markUiPrefsChanged("appearance");
    renderPanel();
  }

  function renderBubbleSettings(body) {
    var card = el("div", "dshm-sec-card");
    card.setAttribute("data-section", "bubble");
    card.appendChild(el("div", "dshm-sec-section-title", "气泡设置"));
    card.appendChild(el("div", "dshm-sec-sub", "只改变气泡的显示与外观，不影响点击行为、功能入口，也不影响自动备份、异常检测或救援。"));

    var showField = el("div", "dshm-sec-field");
    var showLabel = document.createElement("label");
    showLabel.className = "dshm-sec-switch";
    var showBox = document.createElement("input");
    showBox.type = "checkbox";
    showBox.checked = uiPrefs.hideBubble !== true;
    showBox.setAttribute("data-act", "bubble-visible");
    showBox.addEventListener("change", function () {
      setLauncherHidden(showBox.checked !== true);
    });
    showLabel.appendChild(showBox);
    showLabel.appendChild(el("span", "", "显示安全中心气泡"));
    showField.appendChild(showLabel);
    card.appendChild(showField);
    card.appendChild(el("div", "dshm-sec-sub", "隐藏后气泡不再占用屏幕空间；手动功能仍可从侧边栏“安全中心”进入。若侧边栏暂不可用且气泡已隐藏，请重新显示气泡后再操作。"));
    card.appendChild(el("div", "dshm-sec-sub", "外观设置保存到本机 Host 的插件私有外观文件；不上传网络，页面重载或 DSHM 冷重启后仍会恢复。"));

    var textField = el("div", "dshm-sec-field");
    textField.appendChild(el("label", "", "气泡文字"));
    var textInput = el("input", "dshm-sec-input");
    textInput.type = "text";
    textInput.maxLength = 12;
    textInput.value = uiPrefs.text;
    textInput.setAttribute("data-act", "bubble-text");
    textInput.setAttribute("aria-label", "气泡文字");
    textInput.addEventListener("input", function () {
      var raw = String(textInput.value || "").replace(/[\u0000-\u001f\u007f]/g, "").replace(/\s+/g, " ");
      if (raw.length > 12) {
        raw = raw.slice(0, 12);
        textInput.value = raw;
      }
      uiPrefs.text = raw;
      applyLauncherAppearance(model.launcher);
      updateBubblePreview();
      markUiPrefsChanged("text");
    });
    textInput.addEventListener("change", function () {
      uiPrefs.text = sanitizeBubbleText(textInput.value, DEFAULT_BUBBLE_TEXT);
      textInput.value = uiPrefs.text;
      applyLauncherAppearance(model.launcher);
      updateBubblePreview();
      markUiPrefsChanged("text");
    });
    textField.appendChild(textInput);
    card.appendChild(textField);
    card.appendChild(el("div", "dshm-sec-sub", "图片模式下不叠加气泡文字；这里的文字继续作为无障碍名称和 title。"));

    renderColorGroup(card, "背景颜色", "bg", BUBBLE_BG_PRESETS);
    renderColorGroup(card, "文字颜色", "fg", BUBBLE_FG_PRESETS);

    var imageField = el("div", "dshm-sec-field");
    imageField.appendChild(el("label", "", "气泡图片"));
    var fileInput = document.createElement("input");
    fileInput.type = "file";
    fileInput.className = "dshm-sec-file";
    fileInput.setAttribute("accept", "image/png,image/jpeg,image/webp,image/gif");
    fileInput.setAttribute("data-act", "bubble-image-file");
    fileInput.setAttribute("aria-label", "选择气泡图片");
    fileInput.addEventListener("change", function () {
      var file = fileInput.files && fileInput.files[0] ? fileInput.files[0] : null;
      handleImageFile(file, fileInput);
      try { fileInput.value = ""; } catch (error) { /* ignore */ }
    });
    imageField.appendChild(fileInput);
    imageField.appendChild(button("上传图片", {
      onClick: function () {
        try { fileInput.click(); } catch (error) { setStatus("无法打开文件选择器：" + errorMessage(error), "error"); }
      }
    }));
    var clearImage = button("清除图片", {
      onClick: function () {
        invalidateImageSelection();
        model.image = null;
        model.imageError = "";
        applyLauncherAppearance(model.launcher);
        updateBubblePreview();
        syncImageUI();
        markUiPrefsChanged("image");
      }
    });
    clearImage.disabled = !model.image && model.imageBusy !== true && !model.pendingStoredImage;
    clearImage.setAttribute("data-act", "bubble-image-clear");
    imageField.appendChild(clearImage);
    var imageName = el("div", "dshm-sec-image-name", model.imageBusy
      ? "正在读取图片……"
      : (model.pendingStoredImage
        ? "正在恢复已保存图片……"
        : (model.image
        ? String(model.image.name) + " · " + formatSize(model.image.size) + " · " + String(BUBBLE_IMAGE_TYPES[model.image.type] || "图片")
        : "未选择图片")));
    imageName.setAttribute("data-role", "image-name");
    imageField.appendChild(imageName);
    var imageError = el("div", "dshm-sec-error");
    imageError.setAttribute("data-role", "image-error");
    imageError.textContent = model.imageError || "";
    imageField.appendChild(imageError);
    card.appendChild(imageField);
    card.appendChild(el("div", "dshm-sec-sub", "图片仅在本机页面通过 FileReader 读取并校验，随后保存到插件私有外观文件；不上传网络，不进入会话/工作区/备份包；支持 PNG、JPEG、WebP、GIF，单张不超过 2 MiB。"));

    var sizeField = el("div", "dshm-sec-field");
    sizeField.appendChild(el("label", "", "气泡大小"));
    var range = document.createElement("input");
    range.type = "range";
    range.className = "dshm-sec-range";
    range.min = String(BUBBLE_SCALE_MIN);
    range.max = String(BUBBLE_SCALE_MAX);
    range.step = "5";
    range.value = String(uiPrefs.scale);
    range.setAttribute("data-act", "bubble-scale");
    range.setAttribute("aria-label", "气泡大小百分比");
    var scaleValue = el("span", "dshm-sec-scale", String(uiPrefs.scale) + "%");
    scaleValue.setAttribute("data-role", "scale-value");
    range.addEventListener("input", function () {
      var value = Number(range.value);
      if (!isFinite(value)) value = DEFAULT_BUBBLE_SCALE;
      value = Math.max(BUBBLE_SCALE_MIN, Math.min(BUBBLE_SCALE_MAX, Math.round(value)));
      uiPrefs.scale = value;
      range.value = String(value);
      scaleValue.textContent = String(value) + "%";
      applyLauncherAppearance(model.launcher);
      updateBubblePreview();
      markUiPrefsChanged("scale");
    });
    sizeField.appendChild(range);
    sizeField.appendChild(scaleValue);
    card.appendChild(sizeField);

    var previewField = el("div", "dshm-sec-field");
    previewField.appendChild(el("label", "", "效果预览"));
    var preview = el("span", "dshm-sec-bubble-preview", uiPrefs.text);
    preview.setAttribute("data-role", "bubble-preview");
    applyPreviewAppearance(preview);
    previewField.appendChild(preview);
    card.appendChild(previewField);

    var saveError = el("div", "dshm-sec-note dshm-sec-note-error", model.prefsSaveError || "");
    saveError.setAttribute("data-role", "prefs-save-error");
    if (!model.prefsSaveError) saveError.style.display = "none";
    card.appendChild(saveError);

    var actions = el("div", "dshm-sec-row");
    actions.appendChild(button("恢复默认外观", {
      onClick: resetAppearance
    }));
    actions.appendChild(button("刷新状态", { disabled: model.busy, onClick: refreshState }));
    card.appendChild(actions);
    card.appendChild(el("div", "dshm-sec-sub", "颜色、文字、图片、大小和显示状态保存在本机 Host 私有外观文件；不上传网络，页面重载或 DSHM 冷重启后仍会恢复。"));
    body.appendChild(card);
  }

  function diagnosticTaskStatus(backup) {
    if (model.task) return taskPhaseLabel(model.task) + (typeof model.task.percent === "number" ? " " + model.task.percent + "%" : "");
    if (!backup || backup.ok !== true || backup.unavailable === true) return "尚未确认";
    return backup.job ? String(backup.job.phase || "进行中") : "空闲";
  }

  function renderDiagnostics(body) {
    var data = model.data || {};
    var backup = backupState();
    var coexist = backupCoexistence(backup);
    var card = el("div", "dshm-sec-card");
    card.setAttribute("data-section", "status");
    card.appendChild(el("div", "dshm-sec-section-title", "状态 / 诊断"));
    card.appendChild(el("div", "", "运行摘要"));
    function summaryRow(label, value, role) {
      var row = el("div", "dshm-sec-row");
      row.appendChild(el("strong", "", label + "："));
      var node = el("span", "", value);
      if (role) node.setAttribute("data-role", role);
      row.appendChild(node);
      card.appendChild(row);
    }
    var rescueStatus = !dataReady() ? (model.stateError && !model.stateLoading ? "未确认（读取失败）" : "尚未确认") : (data.writable === true ? "可用" : "只读") + (model.stateError ? "（上次确认）" : "");
    var coexistState = coexist && typeof coexist.state === "string" ? coexist.state : "";
    var coexistKnown = ["absent", "enabled", "disabled", "registered-unmounted"].indexOf(coexistState) !== -1;
    var backupStatus = model.backupStateError && !model.stateLoading ? "未确认（读取失败）" : "尚未确认";
    var haveBackup = !!(backup && backup.ok !== false && backup.unavailable !== true);
    if (haveBackup) {
      if (!coexistKnown) backupStatus = "状态未知/只读不可用";
      else if (backupWriteAllowed(backup, coexist)) backupStatus = backup.writeGateBusy === true ? "当前有写入任务占用" : "可写入";
      else if (coexistState !== "absent") backupStatus = "共存只读";
      else backupStatus = "只读/不可用";
      if (model.backupStateError) backupStatus += "（上次确认）";
    }
    var oldStatus = "状态未知";
    if (coexistState === "absent") oldStatus = "已移除";
    else if (coexistState === "enabled") oldStatus = "仍存在并启用";
    else if (coexistState === "disabled") oldStatus = "仍存在但已停用";
    else if (coexistState === "registered-unmounted") oldStatus = "仍存在，未挂载";
    summaryRow("运行版本", String(data.version || model.runtimeVersion || (haveBackup && backup.version) || "未知"));
    summaryRow("救援", rescueStatus);
    summaryRow("备份", backupStatus);
    summaryRow("旧备份插件", oldStatus);
    summaryRow("当前任务", diagnosticTaskStatus(backup), "diagnostic-task-status");
    var pendingRestart = haveBackup && backup.restore && backup.restore.pendingRestart;
    summaryRow("等待冷重启", pendingRestart === true ? "是，必须冷重启" : (haveBackup && backup.restore && pendingRestart === false ? "否" : "尚未确认"));
    if (!backupDetailsReady()) appendBackupCompleteness(card);
    var actions = el("div", "dshm-sec-row");
    var openBackup = button("去备份/恢复", { onClick: function () { model.tab = "backup"; renderPanel(); } });
    openBackup.setAttribute("data-role", "status-open-backup");
    actions.appendChild(openBackup);
    var statusRefresh = button("刷新状态", { disabled: model.busy, onClick: refreshState });
    statusRefresh.setAttribute("data-role", "status-refresh");
    actions.appendChild(statusRefresh);
    card.appendChild(actions);
    body.appendChild(card);
    renderRecoveryStatus(body);
  }

  function recoveryText(value, fallback) {
    if (value === undefined || value === null || value === "") return fallback || "未知";
    if (typeof value === "boolean") return value ? "是" : "否";
    if (typeof value === "string" || typeof value === "number") {
      var text = String(value).replace(/[\r\n\t]+/g, " ").trim();
      // Host recovery diagnostics must not expose credentials, local paths, or arbitrary payload blobs.
      text = text.replace(/\b(token|password|secret|authorization|cookie)\b\s*[:=]\s*\S+/ig, "$1=[已隐藏]");
      text = text.replace(/(?:[A-Za-z]:\\|\\\\|\/)(?:[^\s,;]+[\\/])+[^\s,;]*/g, "[本地路径已隐藏]");
      if (text.length > 240) text = text.slice(0, 240) + "…";
      return text || fallback || "未知";
    }
    return fallback || "未知";
  }

  function recoveryCheckpointState(item) {
    if (!item || typeof item !== "object") return "缺失";
    var integrity = String(item.integrity || item.integrityStatus || item.status || "").toLowerCase();
    if (item.missing === true || integrity === "missing" || integrity === "absent") return "缺失";
    if (item.corrupt === true || integrity === "corrupt" || integrity === "invalid" || integrity === "failed") return "损坏";
    if (item.valid === true || integrity === "valid" || integrity === "ok" || integrity === "verified") return "完整性已确认";
    return "未知（未确认完整性）";
  }

  function recoveryDetailLine(parent, label, value, fallback) {
    var line = el("div", "dshm-sec-sub", label + "：" + recoveryText(value, fallback));
    line.style.overflowWrap = "anywhere";
    line.style.wordBreak = "break-word";
    parent.appendChild(line);
  }

  function renderFailureDetail(parent, record) {
    recoveryDetailLine(parent, "原因", record.reason || record.message, "原因未记录");
    if (record.reason && record.message && record.message !== record.reason) recoveryDetailLine(parent, "补充信息", record.message);
    recoveryDetailLine(parent, "阶段", record.stage, "阶段未记录");
    recoveryDetailLine(parent, "时间", record.createdAt, "时间未记录");
  }

  // 与 Host 旧预览的五分钟有效期一致；新 Host 有 expiresAt 时取更早的时限。
  var RECOVERY_PREVIEW_MAX_AGE_MS = 5 * 60 * 1000;

  function recoveryCanonicalAction(action) {
    if (action === "checkpoint-restore") return "restore-checkpoint";
    if (action === "core-rollback") return "rollback-core";
    if (action === "safe-mode-enter") return "enter-safe-mode";
    if (action === "safe-mode-cancel") return "cancel-safe-mode";
    return action;
  }

  function recoveryActionLabel(action) {
    switch (recoveryCanonicalAction(action)) {
      case "restore-checkpoint": return "恢复原生检查点";
      case "rollback-core": return "回滚到上一核心版本";
      case "enter-safe-mode": return "安排进入原生安全模式";
      case "cancel-safe-mode": return "取消待生效安全模式";
      default: return "Host 恢复动作";
    }
  }

  function recoveryConfirmationMatches(confirmation, type, context) {
    return !!(confirmation && context && confirmation.type === type && confirmation.context === context &&
      confirmation.previewId === context.previewId && confirmation.action === context.action && confirmation.slot === context.slot);
  }

  function armRecoveryConfirmation(type, context) {
    model.recoveryConfirm = { type: type, context: context, previewId: context.previewId, action: context.action, slot: context.slot };
    setStatus(type === "action" ? "请在预览卡内二次确认；尚未提交恢复动作。" : "请在重启卡内二次确认；尚未请求重启。", "warn");
    renderPanel();
    // 重绘后把焦点放到说明区，而不是放到危险按钮上。
    var body = model.panel && model.panel.body;
    var box = body && body.querySelector('[data-role="recovery-' + type + '-confirm"]');
    if (box && typeof box.focus === "function") box.focus();
  }

  function recoveryConfirmationBox(role, heading) {
    var box = el("div", "dshm-sec-confirm");
    box.setAttribute("data-role", role);
    box.setAttribute("role", "group");
    box.setAttribute("aria-label", heading);
    box.setAttribute("tabindex", "-1");
    box.appendChild(el("div", "", heading));
    return box;
  }

  function appendRecoveryConfirmationButtons(box, confirmation, executeLabel, execute) {
    var row = el("div", "dshm-sec-row");
    var accept = button(executeLabel, { danger: true, disabled: model.recoveryBusy, onClick: execute });
    accept.setAttribute("data-act", "confirm-recovery-" + confirmation.type);
    row.appendChild(accept);
    var cancel = button("返回／取消确认", { disabled: model.recoveryBusy, onClick: function () {
      if (model.recoveryBusy || model.recoveryConfirm !== confirmation) return;
      model.recoveryConfirm = null;
      setStatus(confirmation.type === "action" ? "已返回原预览；未提交恢复动作。" : "已取消本次确认；未提交重启请求。", "");
      renderPanel();
    } });
    cancel.setAttribute("data-act", "cancel-recovery-" + confirmation.type);
    row.appendChild(cancel);
    box.appendChild(row);
  }

  function updateRecoveryRestartContext() {
    var previous = model.recoveryRestartContext;
    model.recoveryRestartContext = model.recoverySafeModeRestart || model.recoveryConfigRestart;
    model.recoveryNeedsRestart = !!model.recoveryRestartContext;
    if (previous !== model.recoveryRestartContext) {
      model.recoveryRestartRequestedContext = null;
      if (model.recoveryConfirm && model.recoveryConfirm.type === "restart") model.recoveryConfirm = null;
    }
  }

  function clearRecoveryPreview() {
    if (model.recoveryPreviewTimer !== null) clearTimeout(model.recoveryPreviewTimer);
    model.recoveryPreviewTimer = null;
    model.recoveryPreview = null;
    if (model.recoveryConfirm && model.recoveryConfirm.type === "action") model.recoveryConfirm = null;
  }

  function expireRecoveryPreview(preview) {
    if (model.recoveryPreview !== preview) return;
    clearRecoveryPreview();
    setStatus("恢复预览已过期；未提交写入，请重新预览。", "warn");
  }

  function recoveryRequestError(error, fallback) {
    var code = error && error.code;
    var prefix = typeof code === "string" && /^[A-Z][A-Z0-9_]{0,63}$/.test(code) ? code + "：" : "";
    return prefix + recoveryText(error && error.message, fallback);
  }

  function renderRecoveryRestart(card) {
    if (model.recoveryNeedsRestart !== true) {
      if (model.recoveryConfirm && model.recoveryConfirm.type === "restart") model.recoveryConfirm = null;
      return;
    }
    var restartCard = el("div", "dshm-sec-item");
    restartCard.setAttribute("data-role", "recovery-cold-restart");
    restartCard.appendChild(el("div", "dshm-sec-note dshm-sec-note-error", "恢复写入已完成并经过 Host 确认。必须整机冷重启后再核对；重启不会自动触发。"));
    if (model.recoveryRestartDetail) recoveryDetailLine(restartCard, "核心回滚结果", model.recoveryRestartDetail);
    if (model.recovery && model.recovery.supported === true && model.recoveryRestartContext) {
      var context = model.recoveryRestartContext;
      var confirmation = model.recoveryConfirm;
      if (model.recoveryRestartRequestedContext === context) {
        recoveryDetailLine(restartCard, "冷重启", "Host 已接受重启请求，但未确认已完成。若没有发生重启，可保存工作后手动完全退出并重启 DSHM。");
      }
      if (recoveryConfirmationMatches(confirmation, "restart", context)) {
        var box = recoveryConfirmationBox("recovery-restart-confirm", "再次确认整机冷重启？");
        box.appendChild(el("div", "", "请先保存其他工作。提交后只会写入 DSHM 原生 host-exit-mode 请求，由原生宿主处理；HTTP 成功只表示已请求重启，不表示已重启完成。"));
        appendRecoveryConfirmationButtons(box, confirmation, "确认请求整机冷重启", function () { submitRecoveryRestart(confirmation); });
        restartCard.appendChild(box);
      } else {
        restartCard.appendChild(button("预览并确认整机冷重启…", { disabled: model.recoveryBusy, onClick: function () { requestRecoveryRestart(context); } }));
      }
    } else {
      recoveryDetailLine(restartCard, "冷重启", "暂无法确认 Host 重启入口；请刷新状态，或保存工作后手动完全退出并重启 DSHM。");
    }
    card.appendChild(restartCard);
  }

  function renderRecoveryStatus(body) {
    if (model.recoveryPreview && model.recoveryPreview.expiresAt <= Date.now()) expireRecoveryPreview(model.recoveryPreview);
    var card = el("div", "dshm-sec-card");
    card.setAttribute("data-section", "recovery-state");
    card.appendChild(el("div", "dshm-sec-section-title", "恢复与启动状态"));
    if (!model.recovery) {
      card.appendChild(el("div", "dshm-sec-note dshm-sec-note-error", model.recoveryError || "恢复状态尚未读取；未知不代表正常。"));
      var retry = button("刷新恢复状态", { disabled: model.recoveryBusy, onClick: refreshRecoveryState });
      card.appendChild(retry);
      renderRecoveryRestart(card);
      body.appendChild(card);
      return;
    }
    var state = model.recovery;
    if (state.supported === false) {
      card.appendChild(el("div", "dshm-sec-note", "Host 恢复能力不受支持：" + recoveryText(state.unsupportedReason, "原因未提供")));
    }
    if (state.supported !== true && state.supported !== false) card.appendChild(el("div", "dshm-sec-note dshm-sec-note-error", "Host 是否支持恢复能力未知；写操作已隐藏。"));
    var mode = String(state.mode || "unknown");
    var safeMode = mode === "safe" || mode === "safe-mode" || mode === "quarantine" || mode === "safe-home";
    var flag = state.safeMode || {};
    var pendingOwned = flag.canCancel === true;
    var summary = el("div", "dshm-sec-item");
    summary.appendChild(el("div", "dshm-sec-sub", "模式：" + (safeMode ? "当前正处于原生 safe-home" : (mode === "safe-mode-scheduled" ? "已安排安全模式，尚未重启生效" : (mode === "normal" ? "正常 home" : "未知（" + mode + "）")))));
    if (flag.flagStatus === "corrupt") recoveryDetailLine(summary, "安全模式标记", "损坏或不是安全的普通文件");
    else if (flag.flagStatus === "unavailable") recoveryDetailLine(summary, "安全模式标记", "无法核实");
    else if (flag.flagStatus === "present") recoveryDetailLine(summary, "标记来源", flag.ownership === "owned" ? "本插件（私有快照已验证）" : (flag.ownership === "native" ? "原生恢复页" : (flag.ownership === "other" ? "其他来源（非本插件）" : "所有权无法证明")));
    var marker = state.failedMarker || {};
    recoveryDetailLine(summary, "失败标记", marker.status === "present" ? "存在" : (marker.status === "missing" ? "不存在" : (marker.exists === true ? "存在，但损坏或无法安全读取" : "无法核实")));
    if (marker.status === "present") {
      recoveryDetailLine(summary, "标记原因", marker.reason || marker.message, "原因未记录");
      if (marker.stage) recoveryDetailLine(summary, "标记阶段", marker.stage);
      if (marker.createdAt) recoveryDetailLine(summary, "标记时间", marker.createdAt);
    }
    var failureList = Array.isArray(state.bootFailures) ? state.bootFailures : [];
    var latest = state.latestBootFailure;
    recoveryDetailLine(summary, "最近一次启动失败", latest ? latest.name : (failureList.length ? "没有可读取的有效记录" : "无记录或不可读取"), "已记录");
    if (latest) renderFailureDetail(summary, latest);
    var bootSummary = state.bootSummary || {};
    recoveryDetailLine(summary, "启动摘要", bootSummary.status === "present" ? "已读取" : (bootSummary.status === "missing" ? "不存在" : "无法读取"));
    if (bootSummary.status === "present") renderFailureDetail(summary, bootSummary);
    var quarantine = state.quarantine;
    summary.appendChild(el("div", "dshm-sec-sub", "隔离：" + (quarantine && typeof quarantine === "object" ? recoveryText(quarantine.status, "状态未知") : recoveryText(quarantine, "状态未知"))));
    summary.appendChild(el("div", "dshm-sec-sub", "profile-quarantine.log：" + recoveryText(state.profileQuarantineLog && state.profileQuarantineLog.status, "未知") + (state.profileQuarantineLog && state.profileQuarantineLog.bytes ? "（" + state.profileQuarantineLog.bytes + " bytes，内容不导出）" : "")));
    var hostReady = state.hostReady || {};
    var hostRuntime = hostReady.runtime || {};
    summary.appendChild(el("div", "dshm-sec-sub", "Host-ready：" + recoveryText(hostReady.status, "未知") + " · runtime=" + recoveryText(hostRuntime.version || hostRuntime.coreVersion, "未知") + " · safeMode=" + recoveryText(hostRuntime.safeMode === true || hostReady.safeMode === true, "未知")));
    var core = state.core || {};
    var installed = core.installed || {};
    summary.appendChild(el("div", "dshm-sec-sub", "核心状态：" + recoveryText(core.status, "未知") + " · current=" + recoveryText(core.current, "空/未知") + " · previous=" + recoveryText(core.previous, "空/未知") + " · effective=" + recoveryText(core.effectiveCurrent, "未知") + " · current tree=" + recoveryText(installed.current && installed.current.valid, "未知") + " · previous tree=" + recoveryText(installed.previous && installed.previous.valid, "未知") + " · 可回滚=" + recoveryText(core.canRollback, "未知")));
    card.appendChild(summary);
    if (safeMode) {
      card.appendChild(el("div", "dshm-sec-note dshm-sec-note-error", "当前为安全模式：Host 使用 safe-home 隔离，插件不可用。此处不代表全新空 home，也不代表本插件能救援 Host 崩溃。退出安全模式请按 Host 提供的恢复指引操作；本页面不宣称已退出。"));
    } else {
      card.appendChild(el("div", "dshm-sec-sub", "本页面是插件管理界面，不是 Host 崩溃救援工具。"));
    }
    var snapshots = Array.isArray(state.snapshots) ? state.snapshots : [];
    var snapshotTitle = el("div", "dshm-sec-section-title", "恢复检查点（" + snapshots.length + "）");
    card.appendChild(snapshotTitle);
    if (!snapshots.length) card.appendChild(el("div", "dshm-sec-sub", "缺失：Host 未提供检查点；不能据此推断其他恢复源状态。"));
    for (var i = 0; i < snapshots.length; i += 1) {
      var snap = snapshots[i] || {};
      var item = el("div", "dshm-sec-item");
      var integrity = recoveryCheckpointState(snap);
      item.appendChild(el("div", "dshm-sec-mono", recoveryText(snap.slot || snap.label || snap.id, "检查点 " + (i + 1))));
      item.appendChild(el("div", "dshm-sec-sub", "完整性：" + integrity + " · 版本：" + recoveryText(snap.version, "未知") + " · 时间：" + recoveryText(snap.createdAt || snap.at, "未知")));
      if (integrity === "完整性已确认") recoveryDetailLine(item, "快照原因", snap.reason, "未记录");
      else if (integrity === "损坏") recoveryDetailLine(item, "失败原因", snap.failureReason || snap.reason, "Host 未提供原因");
      else if (integrity === "缺失") recoveryDetailLine(item, "检查点状态", snap.failureReason || snap.reason, "当前槽位没有快照");
      else recoveryDetailLine(item, "检查点状态", snap.failureReason || snap.reason, "Host 未提供可判定的完整性状态");
      if (state.supported === true && integrity === "完整性已确认" && snap.slot) {
        (function (slot, checkpointItem) {
          checkpointItem.appendChild(button((slot === "last-good" ? "预览恢复只读 last-good 来源" : "预览恢复此检查点"), {
            disabled: model.recoveryBusy,
            onClick: function () { runRecoveryAction("checkpoint-restore", slot); }
          }));
        })(String(snap.slot), item);
      }
      card.appendChild(item);
    }
    if (state.supported === true) {
      var actions = el("div", "dshm-sec-row");
      actions.appendChild(button("刷新恢复状态", { disabled: model.recoveryBusy, onClick: refreshRecoveryState }));
      if (safeMode) card.appendChild(el("div", "dshm-sec-note dshm-sec-note-error", "插件自身在 safe-home 可能不可用；不能在本页报告退出成功。请完全退出后使用 DSHM 桌面快捷方式“恢复模式”进入原生恢复页并选择“退出安全模式并重启”。若本设备实际已运行包含此功能的新版内置核心，可由新版内置安全中心接管退出。"));
      else if (mode === "normal") actions.appendChild(button("预览进入安全模式", { disabled: model.recoveryBusy, onClick: function () { runRecoveryAction("safe-mode-enter"); } }));
      else if (mode === "safe-mode-scheduled" && pendingOwned) actions.appendChild(button("预览取消待生效安全模式", { disabled: model.recoveryBusy, onClick: function () { runRecoveryAction("safe-mode-cancel"); } }));
      else if (mode === "safe-mode-scheduled" || flag.flagStatus === "corrupt" || flag.flagStatus === "unavailable") recoveryDetailLine(card, "安全模式", "本插件不会覆盖或取消该标记，请使用 DSHM 原生恢复页处理。");
      if (core.canRollback === true && core.previous) actions.appendChild(button("预览回滚到上一核心版本", { disabled: model.recoveryBusy, onClick: function () { runRecoveryAction("core-rollback", "previous"); } }));
      card.appendChild(actions);
      card.appendChild(el("div", "dshm-sec-sub", "所有恢复动作先由 Host 生成预览，再经二次确认；写入结果以 Host 回执为准，之后将重新读取状态。"));
      if (model.recoveryPreview) {
        var preview = model.recoveryPreview;
        var confirmation = model.recoveryConfirm;
        var previewCard = el("div", "dshm-sec-item");
        previewCard.setAttribute("data-role", "recovery-action-preview");
        previewCard.appendChild(el("div", "dshm-sec-section-title", "Host 恢复动作预览（尚未执行）"));
        recoveryDetailLine(previewCard, "动作摘要", preview.summary, "Host 未提供动作摘要");
        if (preview.requiresColdRestart === true) previewCard.appendChild(el("div", "dshm-sec-sub", "执行后需要冷重启。"));
        if (preview.backup) previewCard.appendChild(el("div", "dshm-sec-sub", "Host 预览报告包含安全备份；请核对上方摘要。"));
        var armed = recoveryConfirmationMatches(confirmation, "action", preview);
        if (armed) {
          var box = recoveryConfirmationBox("recovery-action-confirm", "二次确认：确认后才会请求 Host 执行恢复动作。");
          recoveryDetailLine(box, "动作", recoveryActionLabel(preview.action));
          if (preview.slot) recoveryDetailLine(box, "目标", preview.slot);
          recoveryDetailLine(box, "Host 摘要", preview.summary, "Host 未提供动作摘要");
          box.appendChild(el("div", "", preview.requiresColdRestart ? "执行后需要冷重启；重启仍需另行确认，不会自动触发。" : "此动作本身不请求整机冷重启。"));
          appendRecoveryConfirmationButtons(box, confirmation, "确认执行", function () { submitRecoveryAction(confirmation); });
          previewCard.appendChild(box);
        }
        var previewActions = el("div", "dshm-sec-row");
        if (!armed) previewActions.appendChild(button("确认并提交此恢复动作…", { disabled: model.recoveryBusy, onClick: function () { confirmRecoveryAction(preview); } }));
        previewActions.appendChild(button("取消预览", { disabled: model.recoveryBusy, onClick: function () {
          if (model.recoveryBusy || model.recoveryPreview !== preview) return;
          clearRecoveryPreview();
          setStatus("已取消恢复预览；未提交任何写入。", "");
          renderPanel();
        } }));
        previewActions.appendChild(button("刷新状态", { disabled: model.recoveryBusy, onClick: refreshRecoveryState }));
        previewCard.appendChild(previewActions);
        card.appendChild(previewCard);
      }
    }
    renderRecoveryRestart(card);
    body.appendChild(card);
  }

  function loadRecoveryState() {
    var seq = ++model.recoveryStateRequestSeq;
    return request("GET", "/recovery/state", undefined, STATE_TIMEOUT_MS).then(function (payload) {
      if (seq !== model.recoveryStateRequestSeq) return;
      model.recovery = payload && payload.recovery && typeof payload.recovery === "object" ? payload.recovery : null;
      model.recoveryError = model.recovery ? "" : "Host 未返回恢复状态";
    }).catch(function () {
      if (seq !== model.recoveryStateRequestSeq) return;
      model.recovery = null;
      model.recoveryError = "恢复状态读取失败；请稍后刷新。";
    }).then(function () {
      if (seq !== model.recoveryStateRequestSeq) return;
      if (!model.recovery || model.recovery.supported !== true) {
        clearRecoveryPreview();
        model.recoveryConfirm = null;
      } else if (model.recoverySafeModeRestart && model.recovery.safeMode &&
          (model.recovery.safeMode.active === true || model.recovery.safeMode.flagStatus === "missing")) {
        // 权威状态已不再有待生效的安排；其他配置恢复的重启要求保持独立。
        var previous = model.recoveryRestartContext;
        model.recoverySafeModeRestart = null;
        updateRecoveryRestartContext();
        if (previous && !model.recoveryNeedsRestart) {
          setStatus("Host 当前已没有待生效的安全模式安排；未提交冷重启请求。", "warn");
        }
      }
      if (model.open && model.tab === "status") renderPanel();
    });
  }

  function refreshRecoveryState() {
    if (model.recoveryBusy) return;
    model.recoveryBusy = true;
    if (model.open && model.tab === "status") renderPanel();
    return loadRecoveryState().then(function () {
      model.recoveryBusy = false;
      if (model.open && model.tab === "status") renderPanel();
    });
  }

  function runRecoveryAction(action, slot) {
    if (model.recoveryBusy) return;
    if (!model.recovery || model.recovery.supported !== true || !model.open || model.tab !== "status" || model.autoView) {
      setStatus("当前无法生成恢复预览；请刷新 Host 恢复状态。", "warn");
      return;
    }
    var requestBody = { action: "preview", targetAction: action };
    if (slot) requestBody.slot = slot;
    clearRecoveryPreview();
    model.recoveryConfirm = null;
    ++model.recoveryStateRequestSeq;
    model.recoveryBusy = true;
    var requestedAt = Date.now();
    setStatus("正在向 Host 请求恢复预览；不会执行写入。", "warn");
    renderPanel();
    request("POST", "/recovery/action", requestBody).then(function (payload) {
      if (!payload || payload.ok === false || typeof payload.previewId !== "string" || !payload.previewId) throw new Error("Host 未返回有效预览；未执行写入");
      var actionFromHost = payload.targetAction === undefined ? action : payload.targetAction;
      var slotFromHost = payload.slot === undefined ? (slot || "") : payload.slot;
      if (recoveryCanonicalAction(actionFromHost) !== recoveryCanonicalAction(action) || slotFromHost !== (slot || "")) {
        throw new Error("Host 返回的动作或目标与本次请求不一致；请重新预览");
      }
      var localDeadline = requestedAt + RECOVERY_PREVIEW_MAX_AGE_MS;
      var expiresAt = Number.isFinite(payload.expiresAt) ? Math.min(payload.expiresAt, localDeadline) : localDeadline;
      if (expiresAt <= Date.now()) throw new Error("Host 恢复预览已过期；请重新预览");
      var preview = { action: actionFromHost, slot: slotFromHost, previewId: payload.previewId, expiresAt: expiresAt,
        summary: payload.summary, requiresColdRestart: payload.requiresColdRestart === true, backup: payload.backup || null };
      model.recoveryPreview = preview;
      model.recoveryPreviewTimer = setTimeout(function () {
        if (model.recoveryPreview !== preview) return;
        expireRecoveryPreview(preview);
        if (model.open && model.tab === "status") renderPanel();
      }, Math.max(0, expiresAt - Date.now()));
      setStatus("Host 预览已生成，尚未执行；请核对后显式确认。", "warn");
    }).catch(function (error) {
      clearRecoveryPreview();
      setStatus(recoveryRequestError(error, "无法生成恢复预览；请刷新 Host 状态核实。"), "error");
    }).then(function () {
      model.recoveryBusy = false;
      renderPanel();
    });
  }

  function confirmRecoveryAction(expectedPreview) {
    var preview = model.recoveryPreview;
    if (model.recoveryBusy) return;
    if (!preview || preview !== expectedPreview || !model.recovery || model.recovery.supported !== true || !model.open || model.tab !== "status" || model.autoView) {
      setStatus("当前恢复预览已失效；未提交写入，请重新预览。", "warn");
      return;
    }
    if (preview.expiresAt <= Date.now()) {
      expireRecoveryPreview(preview);
      renderPanel();
      return;
    }
    armRecoveryConfirmation("action", preview);
  }

  function submitRecoveryAction(confirmation) {
    if (model.recoveryBusy) return;
    var preview = model.recoveryPreview;
    if (model.recoveryConfirm !== confirmation || !recoveryConfirmationMatches(confirmation, "action", preview) ||
        !model.recovery || model.recovery.supported !== true || !model.open || model.tab !== "status" || model.autoView) {
      if (model.recoveryConfirm === confirmation) clearRecoveryPreview();
      setStatus("恢复确认与当前预览不匹配；未提交写入，请重新预览。", "warn");
      renderPanel();
      return;
    }
    if (preview.expiresAt <= Date.now()) {
      expireRecoveryPreview(preview);
      renderPanel();
      return;
    }
    var body = { action: "execute", targetAction: preview.action, confirm: true, previewId: preview.previewId };
    if (preview.slot) body.slot = preview.slot;
    clearRecoveryPreview();
    ++model.recoveryStateRequestSeq;
    model.recoveryBusy = true;
    setStatus("恢复动作已提交，等待 Host 确认结果…", "warn");
    renderPanel();
    request("POST", "/recovery/action", body).then(function (result) {
      if (!result || result.ok !== true) throw new Error("Host 未明确确认恢复动作成功");
      var action = recoveryCanonicalAction(preview.action);
      if (action === "enter-safe-mode" || action === "cancel-safe-mode") {
        model.recoverySafeModeRestart = result.needsColdRestart === true ? preview : null;
      } else if (result.needsColdRestart === true) {
        model.recoveryConfigRestart = preview;
      }
      updateRecoveryRestartContext();
      if (result.result && result.result.coreRolledBack === true) {
        var cleanup = result.result.failedMarkerCleanup || {};
        model.recoveryRestartDetail = cleanup.status === "cleared" ? "核心已回滚，旧失败标记已清除。"
          : (cleanup.status === "not-needed" ? "核心已回滚；旧失败标记不存在，无需清理。"
            : "核心已回滚，但旧失败标记清理失败或未确认：" + recoveryText(cleanup.reason, "原因未提供"));
      }
      model.status = model.recoveryNeedsRestart ? "Host 已确认恢复写入完成；等待你另行确认整机冷重启。" : "Host 已确认恢复动作成功；正在重新读取权威状态。";
      if (model.recoveryRestartDetail) model.status = model.recoveryRestartDetail + " 仍需另行确认整机冷重启。";
      model.tone = "warn";
      renderPanel();
      return loadRecoveryState();
    }).catch(function (error) {
      setStatus(recoveryRequestError(error, "恢复动作未确认成功；请刷新 Host 状态核实。") + " 再次执行前请重新预览。", "error");
    }).then(function () {
      model.recoveryBusy = false;
      renderPanel();
    });
  }

  function recoveryRestartAllowed(context) {
    return !!(context && model.recoveryNeedsRestart === true && model.recoveryRestartContext === context &&
      model.recovery && model.recovery.supported === true && model.open && model.tab === "status" && !model.autoView);
  }

  function requestRecoveryRestart(context) {
    if (model.recoveryBusy) return;
    if (!recoveryRestartAllowed(context)) {
      if (model.recoveryConfirm && model.recoveryConfirm.type === "restart") model.recoveryConfirm = null;
      setStatus("当前没有可提交的冷重启确认；未请求重启，请刷新恢复状态。", "warn");
      renderPanel();
      return;
    }
    armRecoveryConfirmation("restart", context);
  }

  function submitRecoveryRestart(confirmation) {
    if (model.recoveryBusy) return;
    var context = model.recoveryRestartContext;
    if (model.recoveryConfirm !== confirmation || !recoveryConfirmationMatches(confirmation, "restart", context) || !recoveryRestartAllowed(context)) {
      if (model.recoveryConfirm === confirmation) model.recoveryConfirm = null;
      setStatus("冷重启确认已失效；未请求重启，请核对状态后重新确认。", "warn");
      renderPanel();
      return;
    }
    clearRecoveryPreview();
    model.recoveryConfirm = null;
    ++model.recoveryStateRequestSeq;
    model.recoveryBusy = true;
    setStatus("正在向 Host 提交整机冷重启请求…", "warn");
    renderPanel();
    request("POST", "/recovery/restart", { confirm: true }).then(function (payload) {
      if (!payload || payload.ok !== true || payload.restartRequested !== true) throw new Error("Host 未确认整机重启请求");
      model.recoveryRestartRequestedContext = context;
      setStatus("已请求整机冷重启；Host 接受了请求，但未确认重启完成。", "warn");
    }).catch(function (error) {
      setStatus(recoveryRequestError(error, "整机重启请求失败或结果未知；请勿误认为恢复已生效。"), "error");
    }).then(function () {
      model.recoveryBusy = false;
      renderPanel();
    });
  }

  /** 停用/回滚与备份/恢复任务互斥：若被运行中任务阻止，显示真实任务信息并跟随该任务直到结束。 */
  function handleNormalWriteConflict(error, actionLabel) {
    if (!error || !error.job) return false;
    var job = error.job;
    if (job.running === true) {
      model.task = makeTaskFromJob(job);
      model.busy = false;
      setStatus(
        actionLabel + "被阻止：当前有任务运行中（" + jobKindLabel(job.kind) + " " + String(job.phase || "") +
          (Number.isFinite(job.percent) ? " " + job.percent + "%" : "") + "）；任务结束后再操作。",
        "warn"
      );
      renderPanel();
      if (!model.jobTimer && !model.jobRequestInFlight) startJobPolling();
      return true;
    }
    model.busy = false;
    setStatus(actionLabel + "被阻止：" + errorMessage(error) + "；该任务已结束，请重试。", "warn");
    renderPanel();
    return true;
  }

  function disableSelected() {
    var id = String(model.selectedEntry || "");
    if (!id) { setStatus("先选择要停用的插件行。", "error"); return; }
    if (!window.confirm("停用 " + id + " ？\n\n只写入一个加载层（.dshm-plugin-rows.yml），不会自动叠加 home patch 或 bundles。写入后需要划掉后台重新打开应用。")) return;
    model.task = { label: "停用插件", kind: "rescue", state: "submitting", message: "正在提交停用写入…", percent: null };
    model.busy = true;
    renderPanel();
    request("POST", "/disable", { ids: [id] }).then(function (payload) {
      var changed = !!(payload && payload.changed === true);
      var consistency = payload && payload.verified === true
        ? "内容一致性已确认（本次提交内容已按字节回读 rows 文件" + (payload.rowsSha256 ? "，SHA-256 " + String(payload.rowsSha256).slice(0, 16) + "…" : "") + "；不代表 loader 已停用，冷重启后再确认实际状态）"
        : "";
      model.task = {
        label: "停用插件",
        kind: "rescue",
        state: "done",
        message: changed
          ? "已提交停用写入，待冷重启；重启后只读确认是否生效。" + (consistency ? "（" + consistency + "）" : "")
          : "该插件已处于停用状态，未执行新的写入；仍请冷重启后只读确认生效。",
        percent: null,
      };
      setStatus(
        changed
          ? "已提交停用写入：" + id + "（mode=" + String(payload && payload.mode) + (consistency ? "，" + consistency : "") + "）。" + RESTART_GUIDE
          : "该插件已处于停用状态，未执行新的写入：" + id + "。仍请冷重启后只读确认生效。",
        "ok"
      );
      return refreshState();
    }).catch(function (error) {
      if (!handleNormalWriteConflict(error, "停用")) {
        model.task = { label: "停用插件", kind: "rescue", state: "failed", message: errorMessage(error), percent: null };
        setStatus("停用失败：" + errorMessage(error), "error");
      }
    }).then(function () {
      model.busy = false;
      renderPanel();
    });
  }

  function restoreRescue() {
    if (!window.confirm("回滚本插件写入的救援停用行？\n\n只删除本插件精确标记块；回滚可能重新启用故障插件。")) return;
    model.task = { label: "回滚救援写入", kind: "rescue", state: "submitting", message: "正在提交回滚写入…", percent: null };
    model.busy = true;
    renderPanel();
    request("POST", "/restore", {}).then(function (payload) {
      var restored = Array.isArray(payload && payload.restored) ? payload.restored.map(String) : [];
      var cleaned = Array.isArray(payload && payload.cleanedMarkers) ? payload.cleanedMarkers.map(String) : [];
      var anomalies = payload && Array.isArray(payload.anomalies) ? payload.anomalies : [];
      var message = "";
      if (restored.length) message += "已恢复 " + restored.length + " 个救援停用项。" + RESTART_GUIDE + "。";
      if (cleaned.length) message += "已清理 " + cleaned.length + " 个遗留救援标记；相关 entry 仍保持 disabled:false。";
      if (!restored.length && !cleaned.length) message = "没有实际变更：没有可恢复的活跃救援项，也没有可清理的遗留标记。";
      if (anomalies.length) message += "另有 " + anomalies.length + " 个异常标记未处理。";
      model.task = { label: "回滚救援写入", kind: "rescue", state: "done", message: message, percent: null };
      setStatus(message, restored.length || cleaned.length ? "ok" : "warn");
      return refreshState().then(function () {
        if (model.stateError) {
          model.task = { label: "回滚救援写入", kind: "rescue", state: "failed", message: "写入请求已返回，但状态刷新失败；结果未确认，请手动刷新。", percent: null };
          renderPanel();
        }
      });
    }).catch(function (error) {
      if (!handleNormalWriteConflict(error, "回滚/清理")) {
        model.task = { label: "回滚救援写入", kind: "rescue", state: "failed", message: errorMessage(error), percent: null };
        setStatus("回滚失败：" + errorMessage(error), "error");
      }
    }).then(function () {
      model.busy = false;
      renderPanel();
    });
  }

  function stopJobPolling() {
    // generation 递增让所有在途响应对应的旧链失效；关闭面板/重开/手动刷新都不会
    // 出现“旧响应覆盖新状态”或第二条轮询链。
    model.jobGeneration += 1;
    model.jobRequestInFlight = false;
    if (model.jobTimer) {
      clearTimeout(model.jobTimer);
      model.jobTimer = null;
    }
  }

  function startJobPolling() {
    stopJobPolling();
    model.jobAttempts = 0;
    model.jobFailures = 0;
    scheduleJobPoll(80);
  }

  function applyTerminalJobOutcome(job) {
    try {
      if (!job || job.running === true) return;
      var done = job.phase === "done" || job.phase === "completed";
      if (job.kind === "verify" && done && model.task && model.task.state === "failed") {
        setStatus(model.task.message, "error");
      } else if (job.kind === "delete") {
        if (done) {
          setStatus("已删除（ZIP 与 .sha256 旁文件均已确认删除）", "ok");
        } else {
          var info = deleteErrorInfoOf(job.error || job);
          var parts = [];
          if (info.code) parts.push("错误码 " + info.code);
          if (info.dependents.length) parts.push("仍被引用：" + info.dependents.join("、"));
          if (info.fileDeleted === true && info.sidecarDeleted === false) parts.push("ZIP 已删除但旁文件残留" + (info.residual.length ? "：" + info.residual.join("、") : ""));
          else if (info.residual.length) parts.push("残留：" + info.residual.join("、"));
          setStatus("删除失败：" + (info.message || "未知错误") + (parts.length ? "（" + parts.join("；") + "）" : ""), "error");
        }
      } else if (job.kind === "emergency" && done) {
        setStatus("紧急备份已完成。", "ok");
      } else if (done) {
        setStatus(jobKindLabel(job.kind) + "已完成。", "ok");
      } else {
        var failInfo = deleteErrorInfoOf(job.error || job);
        setStatus(jobKindLabel(job.kind) + "失败：" + (failInfo.message || "未知错误") + (failInfo.code ? "（" + failInfo.code + "）" : ""), "error");
      }
    } catch (error) {
      // ignore
    }
  }

  function pollingLayoutKey() {
    var backup = backupState();
    var job = backup && backup.job;
    var task = model.task;
    var coexist = model.data && model.data.coexistence;
    var settings = model.autoView && backup && backup.settings;
    var answerEvent = settings && settings.answerEvent;
    // 仅任务百分比/文案/阶段变化时不重建操作区；门禁、任务身份、终态或自动设置区的内容变化仍需更新。
    return JSON.stringify([
      !!backup, backup && backup.unavailable, backup && backup.writeAllowed, backup && backup.writeBlockedReason,
      backup && backup.writeGateBusy, backup && backup.writeGateOwner, coexist,
      job && job.id, jobRunning(job), task && task.jobId, task && task.state, task && task.kind,
      model.previewView, model.taskHistory.length,
      !!settings, settings && settings.taskBusy, settings && settings.lastAnswer, settings && settings.lastStartup,
      answerEvent && [answerEvent.available, answerEvent.eventName, answerEvent.triggerCondition, answerEvent.reason]
    ]);
  }

  function scheduleJobPoll(delay) {
    if (!model.open) return;
    if (model.jobAttempts >= JOB_POLL_MAX) {
      if (model.task && (model.task.state === "running" || model.task.state === "submitting")) {
        // 只是停止自动获取；Host 任务可能仍在处理，不能据此判定 Host 失败。
        model.task.state = "timeout";
        model.task.message = "已停止自动刷新；Host 任务可能仍在处理，请手动刷新状态。";
        renderPanel();
        // r19.21：停止自动轮询后必须保留 timeout 终态，等待用户手动刷新；
        // 不能立刻自动 refreshState 把同一 running job 又恢复成 running（会使 timeout 提示一闪而过，
        // 也导致不同 jobId 的负向测试失去稳定的终态基线）。手动刷新时仍只允许同一 jobId 恢复。
      }
      return;
    }
    // single-flight：已有计时器或在途请求时不再创建新链。
    if (model.jobTimer || model.jobRequestInFlight) return;
    var generation = model.jobGeneration;
    model.jobTimer = window.setTimeout(function () {
      model.jobTimer = null;
      if (generation !== model.jobGeneration || model.jobRequestInFlight) return;
      model.jobRequestInFlight = true;
      model.jobAttempts += 1;
      var snapshotSeq = Number(model.taskSeq) || 0;
      request("GET", "/backup/api/state?jobOnly=1").then(function (payload) {
        if (generation !== model.jobGeneration) return null;
        var before = pollingLayoutKey();
        mergeJobOnlyState(payload);
        reconcileTaskWithJob(payload && payload.job, { allowAdopt: true, snapshotSeq: snapshotSeq });
        if (pollingLayoutKey() !== before) renderPanel();
        else refreshTaskCard();
        return payload && payload.job ? payload.job : null;
      }).then(function (job) {
        if (generation !== model.jobGeneration) return;
        model.jobRequestInFlight = false;
        if (!model.open) return;
        var pending = !!(model.task && (model.task.state === "running" || model.task.state === "submitting"));
        var taskTerminal = !!(model.task && (model.task.state === "failed" || model.task.state === "done" || model.task.state === "timeout"));
        // 新任务尚未拿到 jobId（POST 在途）时，Host 返回的任何 job 都是旧任务，绝不把它当成本任务结果。
        if (model.task && model.task.state === "submitting" && !model.task.jobId) {
          scheduleJobPoll();
          return;
        }
        // 已绑定 jobId 的新任务可能在 Host 上还没出现，或轮询先看到旧 job：
        // 不能因为旧 job 已完成就停止等待新 job。
        var waitingForBoundJob = pending && model.task.jobId && (!job || job.id !== model.task.jobId);
        if (waitingForBoundJob) {
          scheduleJobPoll();
        } else if (job && job.running === true) {
          scheduleJobPoll();
        } else if (job) {
          if (!model.task || !model.task.jobId || job.id !== model.task.jobId) {
            scheduleJobPoll();
            return;
          }
          if (!taskTerminal) {
            scheduleJobPoll();
            return;
          }
          stopJobPolling();
          applyTerminalJobOutcome(job);
          if (model.task && (model.task.state === "done" || model.task.state === "failed")) {
            recordTaskHistory(model.task);
            refreshState();
          }
        } else if (pending) {
          scheduleJobPoll();
        } else if (taskTerminal) {
          // Host 已无任务记录，保留本地终态，不发非必要的全量状态请求。
          stopJobPolling();
        }
      }, function () {
        if (generation !== model.jobGeneration) return;
        model.jobRequestInFlight = false;
        model.jobFailures += 1;
        if (model.task && (model.task.state === "running" || model.task.state === "submitting")) {
          // 连续失败时保持同一文案，避免每次重试都整面板重绘（600 次上限下会明显拖慢页面）。
          if (model.task.message !== "进度更新暂时失败，正在重试") {
            model.task.message = "进度更新暂时失败，正在重试";
            refreshTaskCard();
          }
        }
        if (model.jobAttempts < JOB_POLL_MAX) {
          scheduleJobPoll();
        } else if (model.task && model.task.state === "running") {
          model.task.state = "timeout";
          model.task.message = "已停止自动刷新；Host 任务可能仍在处理，请手动刷新状态。";
          renderPanel();
          stopJobPolling();
          // 与 scheduleJobPoll 的 timeout 分支一致：停止自动轮询后保留终态，等待用户手动刷新；
          // 不在后台自动 refreshState，避免 timeout 一闪而过或让旧任务/不同 jobId 意外恢复。
        }
      });
    }, typeof delay === "number" && delay >= 0 ? delay : JOB_POLL_MS);
  }

  // ── 16b. DSHM 侧边栏“安全中心”入口（纯 DOM 注入，不依赖 dsh.client） ─────
  // 目的：气泡只是快捷入口；隐藏气泡后，用户仍能从 DSHM 侧边栏打开同一套手动功能。
  // 侧边栏由 React 渲染，可能重绘；用 MutationObserver 低频率补挂，不修改应用状态。
  function findSidebarNav() {
    try {
      var toggles = document.querySelectorAll("[data-sidebar-toggle]");
      for (var index = 0; index < toggles.length; index += 1) {
        var node = toggles[index];
        for (var depth = 0; node && depth < 10; depth += 1) {
          var nav = node.querySelector ? node.querySelector("nav") : null;
          if (nav) return nav;
          node = node.parentElement || null;
        }
      }
    } catch (error) {
      // ignore
    }
    return null;
  }

  function buildSidebarEntry() {
    var entry = el("button", "dshm-sec-nav-entry");
    entry.type = "button";
    entry.setAttribute("data-dshm-security-sidebar", "1");
    entry.setAttribute("aria-label", "安全中心");
    entry.title = "安全中心";
    var icon = el("span", "dshm-sec-nav-icon");
    icon.setAttribute("aria-hidden", "true");
    icon.innerHTML = '<svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3l7 3v5.5c0 4.2-3 8-7 9.5-4-1.5-7-5.3-7-9.5V6z"/><path d="M8.8 12.1l2.1 2.1 4.3-4.4"/></svg>';
    entry.appendChild(icon);
    entry.appendChild(el("span", "dshm-sec-nav-label", "安全中心"));
    entry.addEventListener("click", function () {
      openPanel({ mode: "sidebar" });
    });
    return entry;
  }

  function updateSidebarEntryLayout() {
    try {
      var entry = model.sidebarEntry;
      var nav = findSidebarNav();
      if (!entry || !nav) return;
      var width = 0;
      try {
        var rect = nav.getBoundingClientRect ? nav.getBoundingClientRect() : null;
        width = rect && rect.width ? rect.width : 0;
      } catch (error) {
        width = 0;
      }
      if (width > 0 && width < 110) entry.classList.add("dshm-sec-nav-narrow");
      else entry.classList.remove("dshm-sec-nav-narrow");
    } catch (error) {
      // ignore
    }
  }

  function startSidebarObserver() {
    if (model.sidebarObserver || typeof MutationObserver === "undefined" || !document.body) return;
    try {
      var observer = new MutationObserver(function () {
        if (model.entryTimers.sidebar !== null || !canMountNormalEntries()) return;
        setEntryTimer("sidebar", ensureSidebarEntry, 350);
      });
      observer.observe(document.body, { childList: true, subtree: true });
      model.sidebarObserver = observer;
    } catch (error) {
      model.sidebarObserver = null;
    }
  }

  function mountEdgeEntry() {
    try {
      if (model.edgeEntry || uiPrefs.hideBubble === true || !canMountNormalEntries()) return;
      ensureStyle();
      var entry = el("button", "dshm-sec-edge-entry", "安全中心");
      entry.type = "button";
      entry.setAttribute("data-dshm-security-edge", "1");
      entry.setAttribute("aria-label", "打开安全中心");
      entry.addEventListener("click", function () {
        openPanel({ mode: "sidebar" });
      });
      document.body.appendChild(entry);
      model.edgeEntry = entry;
    } catch (error) {
      // ignore
    }
  }

  function removeEdgeEntry() {
    try {
      if (model.edgeEntry && model.edgeEntry.parentNode) model.edgeEntry.parentNode.removeChild(model.edgeEntry);
    } catch (error) {
      // ignore
    }
    model.edgeEntry = null;
  }

  function ensureSidebarEntry() {
    try {
      // 偏好回包、观察器也走首次健康确认；宽限期间不主动挪动已有入口。
      if (!canMountNormalEntries()) return;
      ensureStyle();
      var nav = findSidebarNav();
      if (!nav) {
        if (uiPrefs.hideBubble === true) removeEdgeEntry();
        else mountEdgeEntry();
        startSidebarObserver();
        return;
      }
      removeEdgeEntry();
      var entry = model.sidebarEntry || buildSidebarEntry();
      var more = nav.querySelector ? nav.querySelector('button[aria-haspopup="menu"]') : null;
      var moreDirect = more;
      while (moreDirect && moreDirect !== nav && moreDirect.parentNode !== nav) moreDirect = moreDirect.parentNode;
      if (moreDirect === nav) moreDirect = null;
      if (moreDirect) {
        if (entry.parentNode !== nav || entry.nextElementSibling !== moreDirect) nav.insertBefore(entry, moreDirect);
      } else if (entry.parentNode !== nav || nav.lastElementChild !== entry) {
        nav.appendChild(entry);
      }
      model.sidebarEntry = entry;
      updateSidebarEntryLayout();
      startSidebarObserver();
    } catch (error) {
      // ignore：侧边栏注入失败不影响气泡、救援或任何安全功能
    }
  }

  function removeSidebarEntry() {
    clearEntryTimer("sidebar");
    if (model.sidebarObserver) {
      model.sidebarObserver.disconnect();
      model.sidebarObserver = null;
    }
    try {
      if (model.sidebarEntry && model.sidebarEntry.parentNode) model.sidebarEntry.parentNode.removeChild(model.sidebarEntry);
    } catch (error) {
      // ignore
    }
    model.sidebarEntry = null;
    removeEdgeEntry();
  }

  function clearEntryTimer(key) {
    var timer = model.entryTimers[key];
    if (timer !== null) clearTimeout(timer);
    model.entryTimers[key] = null;
  }

  function setEntryTimer(key, callback, delay) {
    clearEntryTimer(key);
    model.entryTimers[key] = setTimeout(function () {
      model.entryTimers[key] = null;
      callback();
    }, delay);
  }

  function canMountNormalEntries() {
    return model.healthConfirmed && !model.entryUnavailable && pageState() === "healthy" && !rescueEntryActive();
  }

  function syncEntryPageState() {
    // 优先同步共享去抖状态及其救援监听器，避免本地提前提交后收不到反向变化。
    try {
      var shared = window.__DSHM_PAGE_STATE__;
      if (shared && typeof shared.refresh === "function") shared.refresh();
    } catch (_) { /* fall through */ }
    onPageStateChange(pageState());
  }

  function invalidateBootstrap() {
    clearEntryTimer("launch");
    clearEntryTimer("retry");
    model.bootstrapGeneration += 1;
    model.bootstrapAttempts = 0;
    model.bootstrapComplete = false;
    model.entryUnavailable = false;
    // 在途请求仍占用 single-flight；返回后根据新代次重新判断。
  }

  function bootstrap() {
    if (model.bootstrapInFlight || model.bootstrapComplete || model.entryTimers.retry !== null ||
        model.entryPageState !== "healthy" || rescueEntryActive()) return;
    if (pageState() !== "healthy") {
      // 共享观察器有 50 ms 去抖，瞬时状态可能永远不会发出 onChange。
      setEntryTimer("launch", function () {
        syncEntryPageState();
        bootstrap();
      }, 75);
      return;
    }
    var generation = model.bootstrapGeneration;
    var attempt = model.bootstrapAttempts++;
    model.bootstrapInFlight = true;
    Promise.resolve().then(function () {
      return request("GET", "/health", undefined, 12000);
    }).then(function (payload) {
      finish(payload && payload.ok === true ? payload : null);
    }, function () { finish(null); });

    function finish(payload, rechecked) {
      if (generation === model.bootstrapGeneration && !rechecked && model.entryPageState === "healthy" && pageState() !== "healthy") {
        setEntryTimer("settle", function () {
          if (generation === model.bootstrapGeneration) syncEntryPageState();
          finish(payload, true);
        }, 75);
        return;
      }
      model.bootstrapInFlight = false;
      if (generation !== model.bootstrapGeneration) {
        if (model.entryTimers.launch === null) bootstrap();
        return;
      }
      if (model.entryPageState !== "healthy" || pageState() !== "healthy" || rescueEntryActive()) return;
      if (payload) {
        model.bootstrapComplete = true;
        model.healthConfirmed = true;
        clearEntryTimer("retry");
        setRuntimeVersion(normalizeRuntimeVersion(payload));
        showLauncher();
        ensureSidebarEntry();
      } else if (attempt < HEALTH_RETRY_DELAYS.length) {
        setEntryTimer("retry", bootstrap, HEALTH_RETRY_DELAYS[attempt]);
      } else {
        model.bootstrapComplete = true;
        model.entryUnavailable = true;
        setRuntimeVersion("");
        removeLauncher();
        removeSidebarEntry();
      }
    }
  }

  function removeLauncher() {
    try {
      if (model.launcherCleanup) model.launcherCleanup();
    } catch (error) {
      // ignore
    }
    try {
      if (model.launcher && model.launcher.parentNode) model.launcher.parentNode.removeChild(model.launcher);
    } catch (error) {
      // ignore
    }
    model.launcher = null;
    model.launcherCleanup = null;
    model.launcherPositioned = false;
  }

  function onPageStateChange(state) {
    try {
      var next = state === "failure" || rescueEntryActive() ? "failure" : state;
      if (model.entryPageState === next) return;
      var initial = model.entryPageState === null;
      model.entryPageState = next;
      clearEntryTimer("grace");
      invalidateBootstrap();
      if (next === "healthy") {
        // 已有真实在线证据时，同步恢复入口；后台再探测，失败耗尽时撤下入口。
        showLauncher();
        ensureSidebarEntry();
        if (initial && !model.healthConfirmed) setEntryTimer("launch", bootstrap, LAUNCH_DELAY_MS);
        else bootstrap();
        return;
      }
      if (next === "failure") {
        // 失败页可能由救援入口显式打开面板，只清理正常态入口。
        removeLauncher();
        removeSidebarEntry();
        return;
      }
      setEntryTimer("grace", function () {
        if (model.entryPageState !== next) return;
        var current = pageState();
        if (current !== next) {
          syncEntryPageState();
          return;
        }
        removeLauncher();
        removeSidebarEntry();
        if (next === "loading" && model.open) closePanel();
      }, ENTRY_GRACE_MS);
    } catch (error) {
      // ignore
    }
  }

  // 供失败页救援界面打开“备份与恢复/状态诊断”视图；只暴露打开与关闭，不暴露任何写操作。
  try {
    window.__DSHM_SECURITY_CENTER__ = {
      open: function (options) { openPanel(options || {}); },
      close: function () { closePanel(); }
    };
  } catch (error) {
    // ignore
  }

  function start() {
    try {
      try { window.addEventListener("resize", updateSidebarEntryLayout); } catch (error) { /* ignore */ }
      setTimeout(ensureUiPrefsLoaded, 300);
      function subscribe() {
        try {
          var api = window.__DSHM_PAGE_STATE__;
          if (api && typeof api.onChange === "function") api.onChange(onPageStateChange);
        } catch (error) {
          // ignore
        }
        if (model.entryPageState === null) onPageStateChange(pageState());
      }
      if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", subscribe, { once: true });
      else subscribe();
    } catch (error) {
      // ignore
    }
  }

  start();
})();
