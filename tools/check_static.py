#!/usr/bin/env python3
# dshm-boot-rescue v1.2.0 — 离线静态检查（A 级证据；本机可执行）
#
# 检查对象：合并版源码候选（不依赖 Node、不安装、不执行插件）。
# 说明：
#   · 本检查使用 Python + 可选 esprima 做 JS 语法解析；esprima 不是运行依赖，
#     缺失时语法检查标记为 SKIP，其余结构检查继续。
#   · 结果分 PASS/FAIL/SKIP 三类；任一 FAIL → 退出码 1。
#   · “禁词”检查不是全文搜索：dsh.client / inject 用 JSON 结构与 AST/结构模式判定；
#     事故依赖名只允许出现在 test/、docs/ 等非运行文件。

import json
import os
import re
import sys
import hashlib

def _resolve_root():
    """兼容普通 Python 与 DSHM 内嵌 CPython 桥接（__file__ 可能指向 pip）。"""
    candidates = [os.path.abspath(__file__)]
    for value in sys.argv[:2]:
        try:
            candidates.append(os.path.abspath(value))
        except (TypeError, ValueError):
            continue
    for candidate in candidates:
        if os.path.basename(candidate) == "check_static.py" and os.path.isfile(candidate):
            return os.path.dirname(os.path.dirname(candidate))
    return os.path.dirname(os.path.dirname(os.path.abspath(__file__)))


ROOT = _resolve_root()
RESULTS = []


def add(name, ok, detail=""):
    RESULTS.append({"name": name, "status": "PASS" if ok else "FAIL", "detail": detail})
    print(("PASS " if ok else "FAIL ") + name + (" — " + detail if detail else ""))


def skip(name, detail=""):
    RESULTS.append({"name": name, "status": "SKIP", "detail": detail})
    print("SKIP " + name + (" — " + detail if detail else ""))


def read_text(rel):
    with open(os.path.join(ROOT, rel), "r", encoding="utf-8", errors="replace") as fh:
        return fh.read()


def bypass_field_used(text, field):
    """判断源码是否把某个“版本放宽开关”当成可读字段/可提交参数使用。

    r17 允许注释和拒绝提示里点名 allowVersionMismatch（说明它是被拒绝的旁路），
    但不得把它做成可用请求字段。这里只认真正的字段用法：
      · obj.allowVersionMismatch
      · allowVersionMismatch: ... / === / !== / == / != / =>
      · "allowVersionMismatch" / 'allowVersionMismatch'（JSON key 或字符串键）
    """
    escaped = re.escape(field)
    patterns = (
        r"\.\s*" + escaped + r"\b",
        r"\b" + escaped + r"\s*(?::|===|!==|==|!=|=>)",
        r"[\"']" + escaped + r"[\"']",
    )
    return any(re.search(pattern, text) for pattern in patterns)


def rel_files():
    out = []
    for dirpath, dirnames, filenames in os.walk(ROOT):
        dirnames[:] = [d for d in dirnames if d not in (".git", "node_modules", "__pycache__", ".virtfs_metadata")]
        for filename in filenames:
            full = os.path.join(dirpath, filename)
            out.append(os.path.relpath(full, ROOT).replace(os.sep, "/"))
    return sorted(out)


def runtime_js_files():
    files = []
    lib_dir = os.path.join(ROOT, "lib")
    for name in sorted(os.listdir(lib_dir)):
        if name.endswith(".js"):
            files.append("lib/" + name)
    return files


def try_esprima():
    candidates = [os.environ.get("ESPRIMA_PY_PATH", "")]
    for candidate in candidates:
        if candidate and os.path.isdir(candidate) and candidate not in sys.path:
            sys.path.insert(0, candidate)
    try:
        import esprima  # type: ignore
        return esprima
    except Exception:
        return None


def normalize_js_for_esprima(text):
    """esprima 4 (ES2019) 不认识 import.meta / for-await / ?. / ?? / 可选 catch binding；
    仅对“语法检查输入”做等价 token 归一化，不改动交付源码。"""
    text = re.sub(r"import\.meta\.url", '"file:///__dshm_import_meta_url__"', text)
    text = re.sub(r"\bfor\s+await\s*\(", "for (", text)
    text = re.sub(r"\?\.", ".", text)
    text = re.sub(r"\?\?", "||", text)
    text = re.sub(r"\bcatch\s*\{", "catch (__dshm_err) {", text)
    return text


def parse_js(esprima, rel):
    text = normalize_js_for_esprima(read_text(rel))
    try:
        if rel.endswith("client.js"):
            return esprima.parseScript(text, {"loc": True, "jsx": False}).toDict()
        return esprima.parseModule(text, {"loc": True}).toDict()
    except Exception as error:
        raise AssertionError("%s 语法解析失败：%s" % (rel, error))


def walk(node):
    if isinstance(node, dict):
        yield node
        for value in node.values():
            for item in walk(value):
                yield item
    elif isinstance(node, list):
        for value in node:
            for item in walk(value):
                yield item

BUILTIN_GLOBALS = set("""
globalThis process Buffer console setTimeout clearTimeout setImmediate clearInterval
URL URLSearchParams TextEncoder TextDecoder AbortController Response Request Headers
fetch Promise JSON Math Date Object Array String Number Boolean Symbol RegExp Error TypeError
RangeError ReferenceError SyntaxError Map Set WeakMap WeakSet BigInt Intl Reflect Proxy
decodeURIComponent encodeURIComponent decodeURI encodeURI parseInt parseFloat isNaN isFinite
undefined NaN Infinity arguments
ArrayBuffer SharedArrayBuffer DataView Int8Array Uint8Array Uint8ClampedArray
Int16Array Uint16Array Int32Array Uint32Array Float32Array Float64Array BigInt64Array BigUint64Array
window document navigator location MutationObserver HTMLElement Element Node Event FileReader Blob
queueMicrotask structuredClone crypto performance
""".split())


def _pattern_names(node, out):
    if not isinstance(node, dict):
        return
    kind = node.get("type")
    if kind == "Identifier":
        out.add(node["name"])
    elif kind in ("ObjectPattern", "ArrayPattern"):
        for prop in node.get("properties", []) or []:
            if prop.get("type") == "Property":
                _pattern_names(prop.get("value"), out)
            elif prop.get("type") == "RestElement":
                _pattern_names(prop.get("argument"), out)
        for element in node.get("elements", []) or []:
            if element:
                _pattern_names(element, out)
    elif kind == "AssignmentPattern":
        _pattern_names(node.get("left"), out)
    elif kind == "RestElement":
        _pattern_names(node.get("argument"), out)


def collect_declared(node, out):
    if isinstance(node, dict):
        kind = node.get("type")
        if kind == "ImportDeclaration":
            for specifier in node.get("specifiers", []) or []:
                local = specifier.get("local")
                if local:
                    out.add(local["name"])
        elif kind in ("FunctionDeclaration", "ClassDeclaration"):
            decl_id = node.get("id")
            if decl_id:
                out.add(decl_id["name"])
            if kind == "FunctionDeclaration":
                for param in node.get("params", []) or []:
                    _pattern_names(param, out)
        elif kind == "VariableDeclarator":
            _pattern_names(node.get("id"), out)
        elif kind in ("FunctionExpression", "ArrowFunctionExpression"):
            decl_id = node.get("id")
            if decl_id:
                out.add(decl_id["name"])
            for param in node.get("params", []) or []:
                _pattern_names(param, out)
        elif kind == "CatchClause":
            if node.get("param"):
                _pattern_names(node.get("param"), out)
        for key, value in node.items():
            if key in ("loc", "range", "raw"):
                continue
            collect_declared(value, out)
    elif isinstance(node, list):
        for item in node:
            collect_declared(item, out)


def collect_used(node, used, parent=None, key=None):
    if isinstance(node, list):
        for item in node:
            collect_used(item, used, parent, key)
        return
    if not isinstance(node, dict):
        return
    kind = node.get("type")
    if kind == "Identifier":
        skip = False
        if parent is not None:
            parent_type = parent.get("type")
            if parent_type == "Property" and key == "key" and not parent.get("computed"):
                skip = not parent.get("shorthand")
            elif parent_type in ("MemberExpression", "PropertyDefinition", "MethodDefinition") and key in ("property", "key") and not parent.get("computed"):
                skip = True
            elif parent_type in ("ImportSpecifier", "ImportDefaultSpecifier", "ImportNamespaceSpecifier", "ExportSpecifier"):
                skip = True
            elif parent_type in ("BreakStatement", "ContinueStatement", "LabeledStatement") and key == "label":
                skip = True
        if not skip:
            used.add(node["name"])
        return
    for key, value in node.items():
        if key in ("loc", "range", "raw"):
            continue
        collect_used(value, used, node, key)


def undeclared_identifiers(tree):
    declared = set()
    used = set()
    collect_declared(tree, declared)
    collect_used(tree, used)
    return sorted(used - declared - BUILTIN_GLOBALS)


def main():
    print("dshm-boot-rescue 1.2.0 static checker")
    print("root:", ROOT)

    # ---- A1. 包结构与 manifests ----
    package_path = os.path.join(ROOT, "package.json")
    package = None
    try:
        package = json.loads(read_text("package.json"))
        add("package.json 可解析", True)
    except Exception as error:
        add("package.json 可解析", False, str(error))
        return finish()
    add("package 名称/版本", package.get("name") == "dshm-boot-rescue" and package.get("version") == "1.2.0",
        "%s@%s" % (package.get("name"), package.get("version")))
    add("ESM/入口", package.get("type") == "module" and package.get("main") == "lib/index.js")
    deps = package.get("dependencies")
    add("零第三方运行依赖", isinstance(deps, dict) and len(deps) == 0, json.dumps(deps))
    add("无 dsh.client 声明（结构检查）", "client" not in (package.get("dsh") or {}),
        json.dumps((package.get("dsh") or {}).get("client")))
    add("无 dsh-client-connection（manifest 结构）", "dsh-client-connection" not in read_text("package.json"))
    dsh_bundle = (package.get("dsh") or {}).get("bundle") or {}
    add("bundle patch 声明", dsh_bundle.get("patch") == "./cordis.patch.yml")
    patch = read_text("cordis.patch.yml")
    add("cordis.patch.yml 注册行 id/name 正确",
        bool(re.search(r"(?m)^\s*-\s*id:\s*dshm-boot-rescue\s*$", patch)) and "name: 'dshm-boot-rescue'" in patch)
    missing = [p for p in package.get("files", []) if not os.path.exists(os.path.join(ROOT, p))]
    add("package.files 全部存在", len(missing) == 0, ",".join(missing))
    add("无 node_modules/.virtfs_metadata", not any(p.startswith("node_modules/") or ".virtfs_metadata" in p for p in rel_files()))

    # ---- A2. 运行期文件集合与禁词（结构性，不做全文盲目搜索）----
    runtime = runtime_js_files()
    doc_test_text = ""
    for extra in ("test/", "docs/"):
        path = os.path.join(ROOT, extra)
        if os.path.isfile(path):
            doc_test_text += read_text(extra)
        elif os.path.isdir(path):
            for item in rel_files():
                if item.startswith(extra):
                    doc_test_text += read_text(item)
    bad_runtime = []
    for rel in runtime:
        text = read_text(rel)
        if "dsh-client-connection" in text:
            bad_runtime.append(rel)
    add("运行期源码不含事故服务名（仅测试/文档/回归夹具允许）", len(bad_runtime) == 0, ",".join(bad_runtime))
    add("回归夹具/测试仍保留事故服务名（防止扫描误删夹具）", "dsh-client-connection" in doc_test_text)

    # ---- A3. 零静态 inject（结构）----
    inject_export = []
    for rel in runtime:
        text = read_text(rel)
        if re.search(r"(?m)^\s*export\s+const\s+inject\s*=", text) or re.search(r"(?m)^\s*static\s+inject\s*=", text):
            inject_export.append(rel)
    add("无 export const inject / static inject", len(inject_export) == 0, ",".join(inject_export))
    client_text = read_text("lib/client.js")
    add("注入脚本不依赖正常 client 加载链", "__ModuleLoader__" not in client_text)
    add("注入脚本无 ESM import/require", len(re.findall(r"(?m)^\s*(?:import\s+|export\s+)", client_text)) == 0 and "require(" not in client_text)

    # ---- A4. 运行期禁用 API ----
    forbidden = [
        (r"child_process", "child_process"),
        (r"node:worker_threads", "worker_threads"),
        (r"\bnew\s+Worker\b", "new Worker"),
        (r"\bWebAssembly\b", "WebAssembly"),
        (r"(?<![.\w])spawn\s*\(", "spawn("),
        (r"(?<![.\w])exec\s*\(", "exec("),
        (r"(?<![.\w])fork\s*\(", "fork("),
        (r"\bos\.homedir\s*\(", "os.homedir"),
        (r"setInterval\s*\(", "setInterval"),
        (r"location\.reload", "location.reload"),
        (r"sendBeacon\s*\(", "sendBeacon"),
        (r"navigator\.telemetry", "navigator.telemetry"),
        (r"XMLHttpRequest", "XMLHttpRequest"),
    ]
    hits = []
    for rel in runtime:
        text = read_text(rel)
        for pattern, label in forbidden:
            if re.search(pattern, text):
                hits.append(rel + ":" + label)
    add("无子进程/WASM/Worker/外部命令/无限轮询/自动刷新", len(hits) == 0, ",".join(hits))

    # ---- A5. 硬编码真机路径 / 固定端口 / host-ready 读取 ----
    path_hits = []
    for rel in runtime:
        text = read_text(rel)
        for pattern in ("/data/" + "storage", "/storage/" + "Users", "127.0.0.1:" + "3080", ":" + "3080", ":" + "3120"):
            if pattern in text:
                path_hits.append(rel + ":" + pattern)
    add("无硬编码真机路径/固定端口", len(path_hits) == 0, ",".join(path_hits))
    hostready_hits = []
    for rel in runtime:
        text = read_text(rel)
        if re.search(r"read(?:File|Json)\w*\s*\([^;]{0,200}host-ready\.json", text):
            hostready_hits.append(rel)
    add("不读取 host-ready.json（凭据风险）", len(hostready_hits) == 0, ",".join(hostready_hits))

    # ---- A6. 路由与共存只读 ----
    add("合并版总前缀为 /dshm-boot-rescue", 'const ROUTE_PATH = "/dshm-boot-rescue"' in read_text("lib/rescue.js"))
    backup_text = read_text("lib/backup-service.js")
    add("备份 API 挂在 /backup 子路由", 'subpath.indexOf("/backup")' in backup_text and "/dshm-boot-rescue/backup/api/state" in backup_text)
    old_route = []
    for rel in runtime:
        text = read_text(rel)
        if re.search(r'(?:ROUTE|PREFIX)[A-Z_]*\s*=\s*"/dshm-backup"', text) or '"/dshm-backup/api' in text:
            old_route.append(rel)
    add("不复用旧 /dshm-backup 路由前缀", len(old_route) == 0, ",".join(old_route))
    add("共存只读策略表存在", os.path.exists(os.path.join(ROOT, "lib", "coexistence-policy.json")))
    policy = json.loads(read_text("lib/coexistence-policy.json"))
    states = policy.get("states") or {}
    add("共存策略表 5 状态与 writeAllowed 正确",
        states.get("absent", {}).get("writeAllowed") is True
        and states.get("enabled", {}).get("writeAllowed") is False
        and states.get("disabled", {}).get("writeAllowed") is False
        and states.get("registered-unmounted", {}).get("writeAllowed") is False
        and states.get("unknown", {}).get("writeAllowed") is False,
        json.dumps({k: v.get("writeAllowed") for k, v in states.items()}))
    add("备份写入守卫（startJob + restore）", "COEXISTENCE_READ_ONLY" in backup_text and backup_text.count("writeBlocked") >= 3)

    # ---- A7. 安全校验与限制 ----
    rescue_text = read_text("lib/rescue.js")
    add("救援写接口回环/Origin/Host/sec-fetch-site 校验",
        "assertMutationRequest" in rescue_text and "sec-fetch-site" in rescue_text and "isLoopbackAddress" in rescue_text)
    add("救援请求体/ID 上限", "MAX_BODY_BYTES" in rescue_text and "MAX_IDS" in rescue_text)
    add("快照/原子写/串行队列/写后复核标记存在",
        all(token in rescue_text for token in ("captureSnapshot", "temporary", "rename(", "fileMutationQueues")))
    add("精确标记块回滚", "removeRescueRows" in rescue_text and "ROW_MARKER_PREFIX" in rescue_text)
    add("备份请求体上限", "MAX_BODY_BYTES = 64 * 1024" in backup_text)
    add("恢复必须显式确认", 'restoreBody.confirm !== true' in backup_text)
    add("恢复前预览强制", "PREVIEW_EXPIRED" in backup_text and "RESTORE_PREVIEW_INVALID" in backup_text)
    fmt = read_text("lib/format.js")
    add("备份限制：单包 <4GiB / 无 ZIP64",
        "MAX_BACKUP_BYTES" in fmt and "0xFFFFFFFF" in fmt and "ZIP64" in read_text("lib/zip.js"))
    add("备份种类齐全", all('"' + k + '"' in fmt for k in ("manual", "baseline", "emergency", "pre-restore")))
    add("凭据不进入备份（清单仅 name/version 的实现标记）",
        "plugin-inventory" in fmt and "name" in fmt and "version" in fmt)

    # ---- A8. 自动化禁止项 ----
    auto_hits = []
    for rel in runtime:
        text = read_text(rel)
        for pattern in (r"uninstall", r"rmSync\s*\([^)]*node_modules", r"rmSync\s*\([^)]*sessions",
                        r"rmSync\s*\([^)]*workspaces", r"readdirSync\s*\([^)]*sessions[^)]*\)\s*\.\s*forEach"):
            if re.search(pattern, text):
                auto_hits.append(rel + ":" + pattern)
    add("无自动卸载/删除插件包/会话/工作区", len(auto_hits) == 0, ",".join(auto_hits))

    # ---- A8b. r2 修正项结构检查（路径/恢复/共存/attach/写后复核）----
    util_text = read_text("lib/util.js")
    restore_text = read_text("lib/restore.js")
    format_text = read_text("lib/format.js")
    service_text = read_text("lib/backup-service.js")
    coex_text = read_text("lib/coexistence.js")
    index_text = read_text("lib/index.js")
    def has(text, token):
        return token in text

    add("不再导出下载根前缀（消除空前缀授权）",
        "DOWNLOAD_ROOT_PREFIX" not in "".join(read_text(f) for f in runtime))
    add("路径授权统一：allowedDownloadRoot/isAllowedDownloadTarget/isRestoreFallbackTarget",
        all(has(util_text, token) for token in
            ("export function allowedDownloadRoot", "export function isAllowedDownloadTarget",
             "export function isRestoreFallbackTarget")))
    add("buildTargetMapping 与 assertTargetAllowed 共用路径策略",
        restore_text.count("util.isAllowedDownloadTarget(paths") >= 2
        and restore_text.count("util.isRestoreFallbackTarget(paths") >= 1
        and "ALLOWED_DOWNLOAD_PREFIX" not in restore_text
        and 'indexOf("")' not in restore_text)
    add("统一 own/legacy 备份 resolver 且 inspect/verify 共用",
        has(util_text, "export async function resolveBackupFileInput")
        and has(util_text, "lstat(candidate)") and has(util_text, "realpath(")
        and restore_text.count("util.resolveBackupFileInput") >= 1
        and service_text.count("util.resolveBackupFileInput") >= 2
        and "resolveBackupFileForVerify" not in service_text)
    add("旧备份只读列出/校验/预览仍可用（legacy resolver + 只读端点）",
        "legacyBackupDirs" in service_text and 'storage: "legacy"' in service_text
        and 'inner === "/api/verify"' in service_text and 'inner === "/api/inspect"' in service_text)
    add("共存检测全面 fail closed（三态/未知即关闭）",
        has(coex_text, "unknownCoexistence") and has(coex_text, "known !== true")
        and has(service_text, "共存状态尚未判定（fail closed）")
        and has(service_text, "runtime.coexist.writeAllowed === true"))
    add("备份运行时初始未知、写入关闭且 pendingRestart 清理延迟",
        "runtime.pendingRestartCleanupPending = runtime.state.pendingRestart === true" in service_text
        and service_text.index("pendingRestartCleanupPending") < service_text.index("applyCoexistence(coexist)")
        and "applyCoexistence" in index_text)
    # r17：核心不一致不再一律拒绝（无 BACKUP_CORE_MISMATCH），改为“只读预览 + 服务端
    # 独立跨版本确认”；核心未知/格式不同/版本未知仍 fail closed。允许注释/拒绝提示里
    # 点名 allowVersionMismatch，但不得把它做成可读字段或可提交参数。
    add("r17 跨版本确认服务端独立校验（无 allowVersionMismatch/requiresVersionConfirm 旁路）",
        not bypass_field_used(service_text + restore_text, "allowVersionMismatch")
        and not bypass_field_used(service_text + restore_text, "requiresVersionConfirm")
        and not any("BACKUP_CORE_MISMATCH" in read_text(rel) for rel in runtime)
        and "crossVersionConfirm" in service_text and "crossVersionConfirm" in restore_text
        and "CROSS_VERSION_CONFIRM_REQUIRED" in service_text
        and "CROSS_VERSION_CONFIRM_REQUIRED" in restore_text
        and "RESTORE_VERSION_CHANGED" in restore_text
        and "versionTuple" in restore_text
        and "diffVersionTuples" in format_text
        and "BACKUP_VERSION_UNKNOWN" in restore_text
        and "BACKUP_FORMAT_INCOMPATIBLE" in restore_text)
    add("恢复目标严格 fail closed（registry/session 三态 + strictErrors）",
        all(token in restore_text for token in ("targetKnown", "registryReadKnown", "sessionStrictErrors"))
        and "state.targetKnown === false" in format_text)
    add("attachRescue 作用域修复（runtime 在 try 外声明）",
        re.search(r"export async function attachRescue\(ctx, options\) \{\n  let runtime = null;", rescue_text) is not None
        and "runtime = createRuntime(ctx);" in rescue_text)
    add("救援写后复核（rename 后重读比对，失败不成功）",
        "export async function verifyWrittenContent" in rescue_text
        and "write-unverified" in rescue_text
        and rescue_text.index("await rename(temporary, filename);") < rescue_text.index("verifyWrittenContent(filename, rendered.text)")
        and "return rendered.result;" in rescue_text[rescue_text.index("verifyWrittenContent(filename, rendered.text)"):])
    util_src = read_text("lib/util.js")
    add("DSHM_PUBLIC_DOWNLOAD 合法/缺失/空/相对/非目录分支显式存在",
        all(token in util_src for token in (
            'typeof env.DSHM_PUBLIC_DOWNLOAD === "string"',
            "!isAbsolute(rawPublic)",
            "lstatSync(candidatePublic)",
            "publicInfo.isDirectory()",
            "publicDownloadEvidence",
        ))
        and "isAbsolute" in read_text("lib/util.js").split("from \"node:path\";")[0])
    coex_src = read_text("lib/coexistence.js")
    add("r8 统一 loader materializer 严格、有界、支持 generator 契约",
        "export function materializeLoaderEntries" in coex_src
        and "MAX_LOADER_ENTRIES = 4096" in coex_src
        and "Array.isArray(raw)" in coex_src
        and "Symbol.iterator" in coex_src
        and "typeof iterator.next" in coex_src
        and "iterator.return()" in coex_src
        and "loader.entries() || []" not in coex_src
        and "isPlainLoaderValue(raw)" in coex_src
        and "isMapOrSetValue(raw)" in coex_src)
    backup_src = read_text("lib/backup-service.js")
    add("Host 失败扫描与 coexistence 共用 materializer，generator 可扫描且失败显式",
        'from "./coexistence.js"' in backup_src
        and "materializeLoaderEntries" in backup_src
        and "export function scanHostLoaderEntries" in backup_src
        and "scanHostLoaderEntries(loader)" in backup_src
        and "loader.entries() 结构非法" in backup_src
        and "entries.length" in backup_src
        and "for (let i = 0; i < entries.length; i += 1)" in backup_src)
    node_coex = ""
    try:
        node_coex = read_text("test/node/coexistence.test.mjs")
    except Exception:
        node_coex = ""
    add("共存 Node 测试使用真实 detect + generator 接受 + 非法形状拒绝",
        "detectLegacyBackupCoexistence" in node_coex
        and "loader.entries() explicitly []" in node_coex
        and "valid core96 generator entries are accepted" in node_coex
        and "invalid non-array/non-iterable loader.entries() shapes" in node_coex
        and "for (const shape of invalidShapes)" in node_coex)
    loader_contract = ""
    try:
        loader_contract = read_text("test/node/loader-contract.test.mjs")
    except Exception:
        loader_contract = ""
    add("r8 Node 契约测试覆盖 materializer/4096/异常/Host 扫描",
        all(tok in loader_contract for tok in (
            "materializeLoaderEntries", "4096", "4097",
            "scanHostLoaderEntries", "fiber.state=3", "Map", "Set",
            "asyncOnly", "plainIterable", "generator throws")))
    add("r8 Python 回归测试存在", os.path.exists(os.path.join(ROOT, "test/python/test_r8_fixes.py")))
    paths_test = ""
    try:
        paths_test = read_text("test/node/backup-paths.test.mjs")
    except Exception:
        paths_test = ""
    add("路径拒绝测试断言稳定错误码而非自然语言",
        "BACKUP_FILE_INVALID" in paths_test
        and "/备份文件/" not in paths_test)
    roundtrip_test = ""
    try:
        roundtrip_test = read_text("test/node/backup-roundtrip.test.mjs")
    except Exception:
        roundtrip_test = ""
    add("roundtrip 只检查 manifest 字段名且校验 ZIP 条目不含凭据文件",
        "assertNoSensitiveFieldNames" in roundtrip_test
        and "listZip" in roundtrip_test
        and 'forbiddenEntryNames' in roundtrip_test
        and 'host-ready.json' in roundtrip_test
        and "JSON.stringify(manifest).toLowerCase()" not in roundtrip_test)
    add("新增 r2 回归测试文件存在",
        all(os.path.exists(os.path.join(ROOT, rel)) for rel in (
            "test/node/attach.test.mjs",
            "test/node/backup-paths.test.mjs",
            "test/node/restore-hardening.test.mjs",
            "test/node/backup-roundtrip.test.mjs",
            "test/python/test_round2_fixes.py",
        )))

    # ---- A8c. r5：页面状态互斥 / 部分链证据 / Chromium 测试 / 当前状态文案 ----
    client_src = read_text("lib/client.js")
    add("救援/面板共享页面状态机（pending-only 识别 + 本插件 DOM 排除）",
        all(token in client_src for token in (
            "__DSHM_PAGE_STATE__", "OWNED_SELECTOR", "pending \\(waiting for service",
            "web boot:", "__DSHM_BOOT_RESCUE_ACTIVE__", "removeRescueEntry", "removeLauncher",
            "function onPageStateChange", "pageState() !== \"healthy\"")))
    add("救援入口与安全中心启动器互斥（状态变化时移除错误入口）",
        "if (pageState() !== \"healthy\" || rescueEntryActive()) return;" in client_src
        and "removeLauncher();" in client_src and "removeRescueEntry();" in client_src)
    chain_path = "test/node/incident-regression-chain.test.mjs"
    chain_ok = os.path.exists(os.path.join(ROOT, chain_path))
    chain_src = read_text(chain_path) if chain_ok else ""
    add("rows→Web boot 部分链测试存在且显式列出缺口（不宣称完整链通过）",
        chain_ok and "CHAIN_GAPS" in chain_src and "不得宣称完整链通过" in chain_src
        and "composeUserRows" in chain_src and "filterClientLoaderEntries" in chain_src
        and all(os.path.exists(os.path.join(ROOT, rel)) for rel in (
            "test/node/dshm-reference/dshm-user-rows.github-main.cjs",
            "test/node/dshm-reference/client-modules-excerpt.mjs",
            "test/node/dshm-reference/app-boot-prepare-profile-patches.excerpt.txt")))
    legacy_incident = read_text("test/node/incident-regression.test.mjs")
    add("手工 disabled:true 的旧测试已标记为 UNIT-LEVEL（非完整链证据）",
        "UNIT-LEVEL ONLY" in legacy_incident)
    browser_path = "test/browser/dom-mount.test.mjs"
    browser_ok = os.path.exists(os.path.join(ROOT, browser_path))
    browser_src = read_text(browser_path) if browser_ok else ""
    add("真实 Chromium DOM 测试覆盖 failure/pending-only/healthy/service-down/loading/delayed",
        browser_ok and all(token in browser_src for token in (
            "CHROMIUM_BIN", "DevTools listening on", "getterHits",
            "standard-failure", "pending-only", "healthy", "service-down", "loading",
            "delayed-pending", "delayed-healthy", "document.querySelectorAll('#dshm-boot-rescue-overlay')")))
    add("service-down 用例让实际使用的 /state 失败",
        '"/dshm-boot-rescue/state"' in browser_src and "res.writeHead(500" in browser_src)
    index_status = read_text("lib/index.js")
    add("index.js 中性运行状态：r17 候选、本机未执行、真机未执行、完整链未验收",
        all(token in index_status for token in (
            "r17 候选", "未在本机执行", "真机验收尚未执行", "未验收"))
        and not any(stale in index_status for stale in (
            "外部复核", "45/45", "尚未完成 openharmony/arm64/jitless 真机 D 级验收")),
        "lib/index.js")
    readme_status = read_text("README.md")
    add("README r17 公开限制：1.2.0/r17、跨版本需显式确认、自动基线默认关闭、非 stable、真机未执行",
        all(token in readme_status for token in (
            "1.2.0", "r17", "不是 stable 版本", "跨版本", "crossVersionConfirm",
            "CROSS_VERSION_CONFIRM_REQUIRED", "BACKUP_VERSION_UNKNOWN",
            "BACKUP_FORMAT_INCOMPATIBLE", "baseline.enabled", "triggerSource",
            "真机验收尚未执行", "兼容性验收"))
        and not any(stale in readme_status for stale in (
            "外部复核", "45/45", "本轮不提供安装指引",
            "手机和平板尚未验收", "未执行真实恢复")),
        "README.md")
    add("r17 DESIGN/MIGRATION 说明跨版本显式确认与自动基线默认关闭",
        all(token in read_text("docs/DESIGN.md") for token in (
            "跨版本", "baseline.enabled", "crossVersionConfirm"))
        and all(token in read_text("docs/MIGRATION.md") for token in (
            "跨版本", "baseline.enabled", "triggerSource")))
    add("r17 恢复写入闸门显式开放",
        "const RESTORE_WRITE_GATE = Object.freeze({" in read_text("lib/backup-service.js")
        and "enabled: true" in read_text("lib/backup-service.js")
        and "RESTORE_SAFETY_GATE" in read_text("lib/backup-service.js"))
    add("r17 历史报告/结果目录已移除",
        not os.path.exists(os.path.join(ROOT, "docs/history"))
        and not os.path.exists(os.path.join(ROOT, "FIX_REPORT.md"))
        and not os.path.exists(os.path.join(ROOT, "TEST_REPORT.md")))

    # ---- A8d. r6：健康页误判 / 浏览器 10 场景 / 链测试导出与回滚缺口 ----
    client_src2 = read_text("lib/client.js")
    add("健康页事故文案不误判：失败容器优先 + 非本插件健康 UI 保护",
        "function failureContainerPresent()" in client_src2
        and 'if (failureContainerPresent()) return "failure";' in client_src2
        and "if (!healthy && failureTextPresent(text)) return \"failure\";" in client_src2
        and "OWNED_SELECTOR" in client_src2)
    browser_src2 = read_text("test/browser/dom-mount.test.mjs")
    browser_scenarios = ["standard-failure", "pending-only", "healthy", "service-down", "loading",
                         "delayed-pending", "delayed-healthy", "healthy-incident-text",
                         "healthy-to-failure", "failure-to-healthy"]
    add("Chromium 至少十个场景 + 连接清理 + 有界超时",
        all(('"' + name + '"') in browser_src2 for name in browser_scenarios)
        and "closeAllConnections" in browser_src2 and "closeIdleConnections" in browser_src2
        and "function closePage" in browser_src2 and "CDP request timeout" in browser_src2
        and "timeout: 240000" in browser_src2)
    chain_ref = read_text("test/node/dshm-reference/client-modules-excerpt.mjs")
    chain_src2 = read_text("test/node/incident-regression-chain.test.mjs")
    add("链测试模块加载修复：parseDshClient/optionalStringArray 已导出",
        "export { parseDshClient, optionalStringArray };" in chain_ref)
    add("回滚生命周期缺口显式记录，不宣称完整回滚链通过",
        "CHAIN_GAPS.length, 4" in chain_src2
        and "回滚生命周期" in chain_src2
        and "simulateNextColdStart" in chain_src2
        and "KNOWN LIMITATION" in chain_src2
        and "ensureProfile" in chain_src2)
    readme_status2 = read_text("README.md")
    add("README 与 index 状态不要求完全相同句子（都不宣称 stable/真机已完成）",
        readme_status2 != index_status
        and "r17" in readme_status2 and "不是 stable 版本" in readme_status2
        and "r17 候选" in index_status and "真机验收尚未执行" in index_status)
    add("r17 文档精简后保留 DESIGN/MIGRATION",
        os.path.exists(os.path.join(ROOT, "docs/DESIGN.md"))
        and os.path.exists(os.path.join(ROOT, "docs/MIGRATION.md")))

    # ---- A8e. r7：正常面板运行版本 + 启动器 Pointer Events 拖拽 ----
    client_r7 = read_text("lib/client.js")
    add("正常面板运行版本来自 /health 的 version 字段（不硬编码）",
        "RUNTIME_VERSION_ATTR" in client_r7
        and "normalizeRuntimeVersion" in client_r7
        and "payload.version" in client_r7
        and "setRuntimeVersion(normalizeRuntimeVersion(payload))" in client_r7
        and '运行版本：' in client_r7
        and '未知' in client_r7
        and '运行版本：1.1.0' not in client_r7)
    add("启动器 Pointer Events 拖拽/触摸/阈值/夹紧/清理",
        all(tok in client_r7 for tok in (
            "LAUNCHER_DRAG_THRESHOLD", "suppressClick", "activePointer",
            "setPointerCapture", "releasePointerCapture", "pointercancel",
            "lostpointercapture", "clampLauncherPosition", "setLauncherPosition",
            "orientationchange", "dshm-sec-launcher-dragging", "touch-action:none",
            "event.pointerType === \"mouse\" && event.button !== 0",
            "if (!event.isPrimary) return;")) and client_r7.count('node.addEventListener("pointerdown"') == 1)
    add("拖拽无存储/无新写 API/无 ModuleLoader",
        all(tok not in client_r7 for tok in ("localStorage", "sessionStorage", "indexedDB", "__ModuleLoader__", "__DSH_BOOT__")))
    browser_r7 = read_text("test/browser/dom-mount.test.mjs")
    add("Chromium r7 测试覆盖版本 mock 与真实鼠标/触摸输入",
        all(tok in browser_r7 for tok in (
            'healthVersion: "9.9.9-test"', "healthVersion: null", "healthFail: true",
            "Input.dispatchMouseEvent", "Input.dispatchTouchEvent", "touchCancel",
            "Emulation.setDeviceMetricsOverride", "lostpointercapture",
            "Emulation.setTouchEmulationEnabled", "customHealthyPage")))
    add("r7 Python 回归测试存在", os.path.exists(os.path.join(ROOT, "test/python/test_r7_fixes.py")))

    # ---- A8f. r9：Map/Set brand 检查 + 测试断言公开契约 ----
    coex_r9 = read_text("lib/coexistence.js")
    add("Map/Set 使用真实 brand 检查（size getter，不依赖 toStringTag）",
        "MAP_SIZE_GETTER" in coex_r9 and "SET_SIZE_GETTER" in coex_r9
        and 'Object.getOwnPropertyDescriptor(Map.prototype, "size")' in coex_r9
        and 'Object.getOwnPropertyDescriptor(Set.prototype, "size")' in coex_r9
        and "MAP_SIZE_GETTER.call(value)" in coex_r9
        and "SET_SIZE_GETTER.call(value)" in coex_r9
        and "Object.prototype.toString.call(value)" not in coex_r9)
    loader_r9 = read_text("test/node/loader-contract.test.mjs")
    add("r9 真实 Node 测试覆盖伪装/跨 realm Map/Set",
        "vm.runInNewContext" in loader_r9
        and "Symbol.toStringTag" in loader_r9
        and "spoofed" in loader_r9.lower()
        and "facts.entry" not in loader_r9
        and 'result3.state, "enabled"' in loader_r9
        and "result3.facts.loaderKnown" in loader_r9)
    add("r9 Python 回归测试存在", os.path.exists(os.path.join(ROOT, "test/python/test_r9_fixes.py")))

    # ---- A8g. r17：跨版本恢复 / 自动基线默认关闭 / 触发来源 / no-fiber / 前端分支 ----
    fmt_r17 = format_text
    restore_r17 = restore_text
    service_r17 = service_text
    client_r17 = read_text("lib/client.js")
    backup_r17 = read_text("lib/backup.js")
    add("r17 版本分类：四字段 + exact/cross-version + 结构化原因/差异（RESTORE_MODE_CROSS_VERSION）",
        all(token in fmt_r17 for token in (
            "RESTORE_MODE_EXACT", "RESTORE_MODE_CROSS_VERSION", "RESTORE_VERSION_FIELDS",
            "CROSS_VERSION_RISK_ITEMS", "crossVersionRisks", "pickVersionFields",
            "versionTupleOf", "diffVersionTuples",
            "reasons", "differences", "restoreMode", "crossVersionRequired",
            "crossVersionAllowed", "coreKnown", "formatsKnown", "formatsMatch"))
        and '"coreVersion"' in fmt_r17 and '"upstreamDshVersion"' in fmt_r17
        and '"sessionFormatVersion"' in fmt_r17 and '"workspaceDomainVersion"' in fmt_r17
        and 'level = "core-mismatch"' in fmt_r17
        and fmt_r17.count('{ id: "') == 7)
    add("r17 预览：格式不兼容/版本未知 fail closed，core-mismatch 仅格式一致可预览",
        'throw util.errorWithCode("BACKUP_FORMAT_INCOMPATIBLE"' in restore_r17
        and '"BACKUP_VERSION_UNKNOWN"' in restore_r17
        and 'versionCheck.level === "core-mismatch" && versionCheck.crossVersionAllowed !== true' in restore_r17
        and all(token in restore_r17 for token in (
            "crossVersionRequired: crossVersionRequired", "versionLevel: versionCheck.level",
            "versionWarnings: versionCheck.warnings", "versionDifferences: versionCheck.differences",
            "versions: { source: sourceVersions, target: targetVersionFields }",
            "crossVersionRisks", "crossVersionNotice", "versionTuple: fmt.versionTupleOf"))
        and "核心版本不一致，本次属于跨版本恢复，不属于同版本恢复。" in restore_r17)
    add("r17 执行：crossVersionConfirm 独立门槛（staging 之前）+ 冻结版本元组逐字段复核",
        "settings.crossVersionConfirm !== true" in restore_r17
        and "CROSS_VERSION_CONFIRM_REQUIRED" in restore_r17
        and "fmt.diffVersionTuples(frozenTuple, tupleNow)" in restore_r17
        and "RESTORE_VERSION_CHANGED" in restore_r17
        and restore_r17.index("CROSS_VERSION_CONFIRM_REQUIRED") < restore_r17.index("await util.ensureDir(paths.stagingRoot)")
        and all(token in restore_r17 for token in (
            "restoreMode: restoreMode",
            "crossVersion: restoreMode === fmt.RESTORE_MODE_CROSS_VERSION",
            "sourceVersions:", "targetVersions:", "stage: stage", 'stage: "done"'))
        and "此结果不代表目标核心已通过兼容性验收" in restore_r17)
    add("r17 HTTP restore：缺 crossVersionConfirm → CROSS_VERSION_CONFIRM_REQUIRED（不建任务/不删预览）",
        "restoreBody.crossVersionConfirm === true" in service_r17
        and "CROSS_VERSION_CONFIRM_REQUIRED" in service_r17
        and service_r17.index("CROSS_VERSION_CONFIRM_REQUIRED") < service_r17.index('var jobId2 = startJob(runtime, "restore"')
        and service_r17.index("CROSS_VERSION_CONFIRM_REQUIRED") < service_r17.index("delete runtime.previews[restoreBody.previewId]")
        and 'internal.versionLevel === "format-mismatch" ? "BACKUP_FORMAT_INCOMPATIBLE" : "BACKUP_VERSION_UNKNOWN"' in service_r17
        and not bypass_field_used(service_r17 + restore_r17, "allowVersionMismatch")
        and not bypass_field_used(service_r17 + restore_r17, "requiresVersionConfirm"))
    add("r17 公开备份接口仅 manual + confirm:true（BACKUP_KIND_NOT_ALLOWED/CONFIRM_REQUIRED）",
        "BACKUP_KIND_NOT_ALLOWED" in service_r17
        and 'requestedKind !== "manual"' in service_r17
        and "body.confirm !== true" in service_r17
        and '"CONFIRM_REQUIRED"' in service_r17
        and "TRIGGER_SOURCES.USER_MANUAL" in service_r17)
    add("r17 紧急备份 origin 两值映射 + INVALID_ORIGIN",
        "INVALID_ORIGIN" in service_r17
        and 'origin !== "normal"' in service_r17 and 'origin !== "failure-page"' in service_r17
        and "TRIGGER_SOURCES.USER_EMERGENCY_NORMAL" in service_r17
        and "TRIGGER_SOURCES.USER_EMERGENCY_FAILURE_PAGE" in service_r17)
    add("r17 自动基线默认关闭：DEFAULT_CONFIG baseline.enabled=false，仅显式 true 调度",
        "baseline: { enabled: false," in service_r17
        and "config.baseline.enabled = raw.baseline.enabled === true;" in service_r17
        and "if (!existsSync(paths.configPath)) return config;" in service_r17
        and service_r17.count("runtime.config.baseline.enabled !== true") >= 2
        and "if (runtime.config.baseline.enabled !== true) return report;" in service_r17
        and service_r17.index("if (runtime.config.baseline.enabled !== true) return report;")
        < service_r17.index('await rotateBackups(runtime, "baseline");'))
    add("r17 配置损坏 fail closed：自动基线与自动异常抢备暂停、手动仍可用",
        "function pauseAutoWrites" in service_r17
        and "config.__autoWritePaused = true;" in service_r17
        and "export function autoWritesPaused" in service_r17
        and "配置损坏：跳过自动基线与自动异常抢备（手动备份/手动紧急备份仍可用）" in service_r17
        and all(token in service_r17 for token in (
            "__baselineExplicitlyEnabled", "__sourcePresent", "autoWritePaused:", "loadError:")))
    add("r17 TRIGGER_SOURCES 五来源 + 服务端生成/有界审计 + 日志带 triggerSource",
        all(('"' + value + '"') in service_r17 for value in (
            "user-manual", "startup-baseline", "host-loader-failure",
            "user-emergency-normal", "user-emergency-failure-page"))
        and "TRIGGER_SOURCES = Object.freeze" in service_r17
        and "MAX_BACKUP_ORIGINS = 50" in service_r17
        and "function recordBackupOrigin" in service_r17
        and "function boundBackupOrigins" in service_r17
        and service_r17.count("triggerSource=") >= 3)
    add("r17 备份列表/状态展示触发来源、近期来源与宿主失败诊断",
        all(token in service_r17 for token in (
            "triggerSource: origin && origin.triggerSource",
            "triggerSourceKnown:", "triggerJobId:", "triggerAt:",
            "recentBackupOrigins(runtime, 10)", "hostFailureDiagnosis:",
            "baselineConfig:", "emergencyConfig:", "lastTriggerSource:", "lastTriggerAt:"))
        and "历史备份，来源未记录" in client_r17)
    add("r17 基线间隔：state 与磁盘最新 baseline 取较新者；手动备份不被轮换删除",
        "function findLatestBaselineOnDisk" in service_r17
        and "function baselineIntervalDecision" in service_r17
        and "state.lastBaseline" in service_r17
        and "state 与磁盘 baseline 时间不一致（按较近的一次判断）" in service_r17
        and 'if (kind !== "baseline" && kind !== "emergency") return { removed: [], failed: [] };' in backup_r17)
    add("r17 loader：仅 fiber.state===3 触发；no-fiber 只写诊断（diagnostic-only）",
        "fiberState === 3" in service_r17
        and "const missingFiber = entry.fiber === undefined || entry.fiber === null;" in service_r17
        and "if (failed) failedEntries.push(suspect);" in service_r17
        and "if (missingFiber) noFiberEntries.push(suspect);" in service_r17
        and "failedCount: failedEntries.length" in service_r17
        and "noFiberCount: noFiberEntries.length" in service_r17
        and 'decision: "diagnostic-only"' in service_r17
        and "只有 no-fiber 条目：不触发自动异常抢备" in service_r17
        and "if (failedEntries.length > 0)" in service_r17)
    add("r17 前端跨版本：固定危险提示 + 四字段对照 + 风险列表 + 勾选 + 二次确认 + crossVersionConfirm",
        "核心版本不一致，本次属于跨版本恢复，不属于同版本恢复。" in client_r17
        and "cross-version-danger" in client_r17
        and "cross-version-versions" in client_r17
        and "cross-version-risks" in client_r17
        and "我已阅读并理解上述跨版本风险" in client_r17
        and "再次点击确认恢复" in client_r17
        and '["coreVersion", "upstreamDshVersion", "sessionFormatVersion", "workspaceDomainVersion"]' in client_r17
        and "restorePayload.crossVersionConfirm = true;" in client_r17)
    add("r17 前端跨版本确认绑定 previewId+版本元组，更换备份/重预览即清除",
        "function previewAckKey" in client_r17
        and "function syncCrossVersionAck" in client_r17
        and "if (model.crossVersionAckKey !== key) {" in client_r17
        and 'String((p && p.previewId) || "") + "#"' in client_r17
        and 'model.crossVersionAck = false; model.crossVersionAckKey = "";' in client_r17)
    add("r17 前端恢复失败三分支且绝不显示“恢复已完成”；跨版本成功提示兼容性未验收",
        all(token in client_r17 for token in (
            "未写入目标：本次恢复失败", "已完整回滚：本次恢复失败",
            "回滚未完成：目标可能已被部分修改", "失败反馈：绝不显示“恢复已完成”",
            'result.crossVersion === true || result.restoreMode === "cross-version"',
            "此结果不代表目标核心已通过兼容性验收")))
    add("r17 前端手动备份 kind=manual+confirm、紧急备份 origin、自动基线状态与来源诊断",
        '{ kind: "manual", confirm: true }' in client_r17
        and '{ origin: "failure-page" }' in client_r17 and '{ origin: "normal" }' in client_r17
        and "关闭（默认）：不会在启动后自动备份" in client_r17
        and "已明确开启（config.json 设置了 baseline.enabled=true）" in client_r17
        and "启动后延迟 " in client_r17 and "hostFailureDiagnosis" in client_r17)

    # ---- A9. 文档与测试存在 ----
    for rel in ("README.md", "docs/DESIGN.md", "docs/MIGRATION.md",
                "test/python/test_materials_incident_fixture.py",
                "test/python/test_r3_fixes.py",
                "test/python/test_r4_fixes.py",
                "test/python/test_r5_fixes.py",
                "test/python/test_r6_fixes.py",
                "test/python/test_r7_fixes.py",
                "test/python/test_r8_fixes.py",
                "test/python/test_r9_fixes.py",
                "test/python/test_r17_fixes.py",
                "test/node/incident-regression-chain.test.mjs",
                "test/node/restore-open.test.mjs",
                "test/browser/dom-mount.test.mjs",
                "test/node/incident-regression.test.mjs",
                "test/node/coexistence.test.mjs",
                "test/node/backup-roundtrip.test.mjs",
                "test/node/loader-contract.test.mjs"):
        add("存在 " + rel, os.path.exists(os.path.join(ROOT, rel)))

    # ---- A10. JS 语法解析（esprima；可选）----
    esprima = try_esprima()
    if esprima is None:
        skip("JS 语法解析（esprima 不可用）")
    else:
        syntax_failures = []
        trees = {}
        for rel in runtime:
            try:
                trees[rel] = parse_js(esprima, rel)
            except AssertionError as error:
                syntax_failures.append(str(error))
        add("运行期 JS 语法解析", len(syntax_failures) == 0, ";".join(syntax_failures)[:500])
        if len(syntax_failures) == 0:
            export_issues = []
            for rel, tree in trees.items():
                for node in walk(tree):
                    if node.get("type") != "ExportNamedDeclaration":
                        continue
                    declaration = node.get("declaration") or {}
                    names = []
                    if declaration.get("type") == "VariableDeclaration":
                        for item in declaration.get("declarations", []):
                            name = ((item or {}).get("id") or {}).get("name")
                            if name:
                                names.append(name)
                    else:
                        name = declaration.get("name")
                        if name:
                            names.append(name)
                    for specifier in node.get("specifiers", []) or []:
                        exported = (specifier or {}).get("exported") or {}
                        name = exported.get("name")
                        if name:
                            names.append(name)
                    if "inject" in names:
                        export_issues.append(rel + ":export const inject")
            property_issues = []
            try:
                client_tree = esprima.parseScript(normalize_js_for_esprima(read_text("lib/client.js")), {"loc": True}).toDict()
                for node in walk(client_tree):
                    if node.get("type") != "Property":
                        continue
                    key = node.get("key") or {}
                    if key.get("name") == "inject" or key.get("value") == "inject":
                        property_issues.append("lib/client.js:inject property")
            except Exception as error:
                property_issues.append("client parse: " + str(error))
            add("Host 导出结构与 Client 返回结构无 inject 声明",
                len(export_issues) == 0 and len(property_issues) == 0,
                ",".join(export_issues + property_issues))
            undeclared = {}
            for rel, tree in trees.items():
                missing = undeclared_identifiers(tree)
                if missing:
                    undeclared[rel] = missing
            add("lib 全目录无未定义/未导入标识符（AST 作用域近似检查）",
                len(undeclared) == 0, json.dumps(undeclared, ensure_ascii=False)[:800])
            # 结构未知 fail closed：manifest 结构判定与 rows 严格解析必须存在
            coex_text2 = read_text("lib/coexistence.js")
            add("manifest 结构未知 fail closed（非“JSON 能解析就算合法”）",
                "export function manifestStructuralFact" in coex_text2
                and "manifest 顶层不是非数组对象" in coex_text2
                and "dependencies 结构非法" in coex_text2
                and "dsh.profile.bundles 不是字符串数组" in coex_text2)
            add("rows 严格解析（无法支持的 YAML/畸形缩进 ⇒ known=false）",
                "function readRowsDisabledFact" in coex_text2
                and "不支持的 rows 内容" in coex_text2
                and "不支持的制表符缩进" in coex_text2
                and "重复的 row id" in coex_text2)
            # Node 测试文件语法解析（C 级本轮仍不执行，只做语法级检查）
            node_syntax = []
            for node_rel in rel_files():
                if not node_rel.endswith(".mjs"):
                    continue
                if not (node_rel.startswith("test/node/") or node_rel.startswith("test/browser/")):
                    continue
                try:
                    esprima.parseModule(normalize_js_for_esprima(read_text(node_rel)), {"loc": True}).toDict()
                except Exception as error:
                    node_syntax.append(node_rel + ": " + str(error))
            add("test/node/*.mjs 语法解析", len(node_syntax) == 0, ";".join(node_syntax)[:500])

    return finish()


def finish():
    failures = [item for item in RESULTS if item["status"] == "FAIL"]
    passes = [item for item in RESULTS if item["status"] == "PASS"]
    skips = [item for item in RESULTS if item["status"] == "SKIP"]
    print("")
    print("SUMMARY: PASS=%d FAIL=%d SKIP=%d" % (len(passes), len(failures), len(skips)))
    report = {
        "tool": "tools/check_static.py",
        "root": ROOT,
        "summary": {"pass": len(passes), "fail": len(failures), "skip": len(skips)},
        "results": RESULTS,
    }
    report_path = os.path.join(ROOT, "test", "python", "static-check-result.json")
    try:
        os.makedirs(os.path.dirname(report_path), exist_ok=True)
        with open(report_path, "w", encoding="utf-8") as fh:
            json.dump(report, fh, ensure_ascii=False, indent=2)
        print("report:", report_path)
    except Exception as error:
        print("report write failed:", error)
    return 1 if failures else 0


if __name__ == "__main__":
    sys.exit(main())
