// PROVENANCE: 从当前安装核心树的 client-modules 真实扫描逻辑提取的“Web boot 客户端图”模型。
// source: cores/<reference>/node_modules/@deepseek-ai/dsh-client-modules/lib/index.js
// source_sha256: d2d89461e1e7f15d6e24cd8ac3faaa2b931e066d5b5300f3c38aea29def38bcf
// 关键条件原文（processOne，约 L854-855）：
//   if (entry.options.name !== entryName || entry.fiber === void 0 || entry.disabled) continue;
// 本文件只把该真实条件独立成一个可测函数；不是另写的简化拼装器。
export function clientGraphEntries(entries) {
  const out = [];
  for (const entry of entries) {
    if (!entry || !entry.options || !entry.options.name) continue;
    if (entry.fiber === void 0 || entry.disabled) continue;
    out.push({ id: entry.options.id || entry.options.name, name: entry.options.name, inject: entry.options.inject || [] });
  }
  return out;
}
