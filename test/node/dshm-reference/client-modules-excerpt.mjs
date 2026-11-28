// PROVENANCE: 从本机安装核心树原样提取的 client-modules 片段（不是完整 processOne 类）。
// source: cores/<reference>/node_modules/@deepseek-ai/dsh-client-modules/lib/index.js
// source_sha256: d2d89461e1e7f15d6e24cd8ac3faaa2b931e066d5b5300f3c38aea29def38bcf
// parseDshClient/optionalStringArray: 原始文件第 39-101 行（含注释）
// processOne 过滤条件原文（约第 855 行）:
//   if (entry.options.name !== entryName || entry.fiber === void 0 || entry.disabled) continue;
// 说明：完整 processOne 还依赖 this.ctx/loader 实例、resolveSource、reconcilePackage 等；
// 本文件只把“原始解析函数 + 原始过滤条件”独立出来供合成测试使用，不得称为完整 client-modules 链。

/**
* Validate an optional string-array field read from a `dsh.client` declaration
* or from the boot wire.
* @param subject - diagnostic prefix naming the package or the wire row.
* @param field - field name as it appears in the diagnostic.
* @param value - the raw field value.
* @returns the validated array, or undefined when the field is absent.
* @throws {Error} when the value is present but is not an array of strings.
*/
function optionalStringArray(subject, field, value) {
	if (value === void 0) return void 0;
	if (!Array.isArray(value) || value.some((item) => typeof item !== "string")) throw new Error(`client-modules: ${subject} ${field} must be a string array`);
	return value;
}
/**
* Narrow an unknown parsed JSON value to the `dsh.client` declaration. Shared
* by the node half's Loader scan and the roster generator, so both read a
* package's browser declaration through one validator.
* @param pkgName - package name used as the diagnostic prefix.
* @param value - the raw `dsh.client` field of the package manifest.
* @returns the validated declaration, or undefined when the field is absent.
* @throws {Error} when the field is present but any member is malformed.
*/
function parseDshClient(pkgName, value) {
	if (value === void 0) return void 0;
	if (typeof value !== "object" || value === null) throw new Error(`client-modules: ${pkgName} has a non-object dsh.client declaration`);
	const decl = value;
	if (typeof decl.platform !== "string") throw new Error(`client-modules: ${pkgName} dsh.client.platform must be a string`);
	const inject = optionalStringArray(pkgName, "dsh.client.inject", decl.inject);
	const external = optionalStringArray(pkgName, "dsh.client.external", decl.external);
	if (decl.immediately !== void 0 && typeof decl.immediately !== "boolean") throw new Error(`client-modules: ${pkgName} dsh.client.immediately must be a boolean`);
	return {
		platform: decl.platform,
		...inject !== void 0 ? { inject } : {},
		...external !== void 0 ? { external } : {},
		...decl.immediately !== void 0 ? { immediately: decl.immediately } : {}
	};
}
/**
* The bare package-root specifier `specifier` names, or undefined for a subpath, a path, or any scheme-qualified
* specifier (`cordis:` builtins, `node:` modules, URLs).
* @param specifier - Loader row name.
* @returns the package name, or undefined.
*/
function exactPackageSpecifier(specifier) {
	if (specifier.startsWith("@")) {
		const parts = specifier.split("/");
		return parts.length === 2 && parts.every(Boolean) ? specifier : void 0;
	}
	return specifier.length > 0 && !specifier.includes("/") && !specifier.includes(":") ? specifier : void 0;
}
/**
* Normalize a module specifier onto the graph row that owns it: a plugin bundle
* IS its package's client half, so `<id>/client` (the exports subpath external
* bundles emit) and the bare package name resolve to the same exports. Both the
* require path and graph composition normalize here, which is what lets each
* importing package request the subpath its own code imports.
* @param spec - module specifier as a bundle requires it or a declaration spells it.
* @returns the specifier with a trailing `/client` removed.
*/
function stripClientSuffix(spec) {
	return spec.endsWith("/client") ? spec.slice(0, -7) : spec;
}


export { parseDshClient, optionalStringArray };

export function filterClientLoaderEntries(entries, entryName) {
  // 逐字对应原始 processOne 的过滤条件；entries 为 Loader 行数组。
  const visible = [];
  for (const entry of entries) {
    if (entry.options.name !== entryName || entry.fiber === void 0 || entry.disabled) continue;
    visible.push(entry);
  }
  return visible;
}
