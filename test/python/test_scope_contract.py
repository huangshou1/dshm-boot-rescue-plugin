#!/usr/bin/env python3
# B 级：两个客户端 IIFE 的作用域/跨作用域引用检查（需 esprima；缺失则 skip）。
import os
import sys
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(os.path.dirname(HERE))
ESPRIMA = os.environ.get("ESPRIMA_PY_PATH", "")
if ESPRIMA and os.path.isdir(ESPRIMA) and ESPRIMA not in sys.path:
    sys.path.insert(0, ESPRIMA)

try:
    import esprima  # type: ignore
except Exception:
    esprima = None

ALLOWED_GLOBALS = {
    "window", "document", "console", "fetch", "setTimeout", "clearTimeout",
    "AbortController", "MutationObserver", "URL", "JSON", "Math", "Date",
    "String", "Number", "Boolean", "Object", "Array", "RegExp", "Error",
    "Promise", "Infinity", "undefined", "NaN", "isFinite", "parseInt",
    "requestAnimationFrame", "Event", "KeyboardEvent", "PointerEvent",
    "HTMLElement", "Node", "HTMLInputElement", "encodeURIComponent",
    "decodeURIComponent", "TextDecoder", "TextEncoder",
}


def read(rel):
    with open(os.path.join(ROOT, rel), encoding="utf-8", errors="replace") as fh:
        return fh.read()


def walk(node):
    if isinstance(node, dict):
        yield node
        for value in node.values():
            for child in walk(value):
                yield child
    elif isinstance(node, list):
        for item in node:
            for child in walk(item):
                yield child


def pattern_names(node):
    out = []
    if isinstance(node, dict):
        if node.get("type") == "Identifier":
            out.append(node.get("name"))
        elif node.get("type") == "ObjectPattern":
            for prop in node.get("properties") or []:
                out.extend(pattern_names(prop.get("value")))
        elif node.get("type") == "ArrayPattern":
            for elem in node.get("elements") or []:
                out.extend(pattern_names(elem))
        elif node.get("type") == "RestElement":
            out.extend(pattern_names(node.get("argument")))
        elif node.get("type") == "AssignmentPattern":
            out.extend(pattern_names(node.get("left")))
    return [x for x in out if x]


def declared_names(fn):
    names = set()
    for node in walk(fn.get("body")):
        typ = node.get("type")
        if typ == "VariableDeclarator":
            names.update(pattern_names(node.get("id")))
        elif typ in ("FunctionDeclaration",) and node.get("id"):
            names.add(node["id"].get("name"))
        elif typ in ("FunctionExpression", "ArrowFunctionExpression"):
            if node.get("id"):
                names.add(node["id"].get("name"))
            for param in node.get("params") or []:
                names.update(pattern_names(param))
        elif typ == "CatchClause":
            names.update(pattern_names(node.get("param")))
    return names


def _parent_map(root):
    parent = {}
    def visit(node, par):
        if isinstance(node, dict):
            parent[id(node)] = par
            for value in node.values():
                visit(value, node)
        elif isinstance(node, list):
            for item in node:
                visit(item, par)
    visit(root, None)
    return parent


def referenced_identifiers(fn):
    body = fn.get("body") or {}
    parents = _parent_map(body)
    refs = set()
    for node in walk(body):
        if node.get("type") != "Identifier":
            continue
        par = parents.get(id(node))
        if isinstance(par, dict):
            ptype = par.get("type")
            if ptype == "MemberExpression" and par.get("property") is node and par.get("computed") is not True:
                continue
            if ptype == "Property" and par.get("shorthand") is True:
                continue
            if ptype in ("Property", "MethodDefinition", "PropertyDefinition") and par.get("key") is node and par.get("computed") is not True:
                continue
            if ptype in ("FunctionDeclaration", "FunctionExpression") and par.get("id") is node:
                continue
            if ptype in ("VariableDeclarator",) and par.get("id") is node:
                continue
            if ptype in ("FunctionDeclaration", "FunctionExpression", "ArrowFunctionExpression") and any(node is param for param in (par.get("params") or [])):
                continue
            if ptype == "CatchClause" and par.get("param") is node:
                continue
            if ptype in ("BreakStatement", "ContinueStatement", "LabeledStatement"):
                continue
        refs.add(node.get("name"))
    return refs - declared_names(fn)


def iife_functions(ast):
    out = []
    for stmt in ast.get("body") or []:
        expr = stmt.get("expression") or {}
        callee = expr.get("callee") or {}
        if stmt.get("type") == "ExpressionStatement" and expr.get("type") == "CallExpression" and callee.get("type") == "FunctionExpression":
            out.append(callee)
    return out


class ScopeContractTest(unittest.TestCase):
    def test_public_client_iife_scopes(self):
        if esprima is None:
            self.skipTest("esprima unavailable; scope check skipped")
        text = read("lib/client.js")
        ast = esprima.parseScript(text).toDict()
        funcs = iife_functions(ast)
        self.assertGreaterEqual(len(funcs), 3, "expected shared + failure + normal IIFEs")
        self.assertEqual(len(funcs), 3, "expected shared, failure and normal IIFEs")
        # In source order: shared page state, failure-page rescue, normal security panel.
        failure = funcs[1]
        normal = funcs[2]
        failure_names = {(n.get("id") or {}).get("name") for n in walk(failure.get("body") or {}) if n.get("type") == "FunctionDeclaration"}
        normal_names = {(n.get("id") or {}).get("name") for n in walk(normal.get("body") or {}) if n.get("type") == "FunctionDeclaration"}
        self.assertIn("buildOverlay", failure_names)
        self.assertIn("renderTaskCard", normal_names)
        self.assertIn("showLauncher", normal_names)
        failure_refs = referenced_identifiers(failure)
        normal_refs = referenced_identifiers(normal)
        # Explicit cross-IIFE regression names must not leak into the other scope.
        self.assertNotIn("esc", normal_refs)
        self.assertNotIn("isPreview", normal_refs)
        self.assertNotIn("esc", normal_refs - ALLOWED_GLOBALS)
        # New normal helpers must be declared locally.
        for name in ("escapeText", "taskPhaseLabel", "taskResultText", "taskBusy"):
            self.assertIn(name, normal_refs | declared_names(normal))
        # Failure still declares its own esc/isPreview; normal must not rely on them.
        self.assertIn("esc", declared_names(failure))
        self.assertIn("isPreview", declared_names(failure))
        # Explicit cross-scope/new-helper checks; avoid pretending property keys are identifiers.
        normal_decl = declared_names(normal)
        failure_decl = declared_names(failure)
        for name in ("esc", "isPreview"):
            self.assertNotIn(name, normal_decl)
            self.assertNotIn(name, normal_refs)
        for name in ("escapeText", "taskPhaseLabel", "taskResultText", "taskBusy"):
            self.assertIn(name, normal_decl)
        # The cross-IIFE names above are the newly introduced helper dependencies;
        # other identifiers are covered by the real Chromium DOM interactions.



if __name__ == "__main__":
    unittest.main(verbosity=2)
