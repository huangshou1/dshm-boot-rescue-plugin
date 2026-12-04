# test/node/dshm-reference 来源说明

本目录下文件不是“自写的简化拼装器”，而是从**本机当前安装的核心树**提取/派生：

| 文件 | 来源 | SHA-256（整文件） | 提取方式 |
|---|---|---|---|
| apply-entry-patches.mjs | cores/<reference>/node_modules/@deepseek-ai/dsh-app-boot/lib/index.js | 1db887cbbe1e92722b43f416909a8b79f5fdb0e83c0971d9161816972e4b0fba | 原文提取 applyEntryPatches 函数及注释 |
| client-graph-model.mjs | cores/<reference>/node_modules/@deepseek-ai/dsh-client-modules/lib/index.js | d2d89461e1e7f15d6e24cd8ac3faaa2b931e066d5b5300f3c38aea29def38bcf | 提取 processOne 的 disabled/fiber 过滤条件（L854-855 原文） |

限制：
- 适用版本：本机安装核心 0.2.1-rc.2+dshm.73（builtAt 2026-10-18）；DSHM 应用版本未知。
- 本机无 Node CLI，Node 24 测试**本轮未执行**（C 级证据为 0）。


## r5 状态与完整链缺口

- 原有 Node 测试已由外部复核在官方 Node v24.2.0、Linux x64 执行（45/45 通过），并完成非空多帧合成 zstd 会话恢复验证；
  尚未完成 openharmony/arm64/jitless 真机 D 级验收。
- r5 新增 `dshm-user-rows.github-main.cjs`：GitHub main commit `1cb0db6` 的 app 侧源码代理（blob `fccbfc127d92…`），
  **不是安装版 DSHM 应用源码**；安装版 DSHM 应用版本未知。
- r5 新增 `client-modules-excerpt.mjs`：安装核心 `0.2.1-rc.2+dshm.73` 的 `parseDshClient/optionalStringArray` 原文
  与 `processOne` 过滤条件原文摘录；不是完整 `processOne` 类方法。
- r5 新增 `app-boot-prepare-profile-patches.excerpt.txt`：安装核心 `prepareProfilePatches/prepareProfileEntries`
  源码摘录（仅来源记录，未执行）。
- **完整链缺口**：缺少安装版应用侧 `composeUserRows/ensureProfile` 固定版本源码；`prepareProfilePatches` 未执行；
  完整 `processOne` 需要 cordis loader 实例未执行。因此 r5 只能给出“部分链机制证据”，不得宣称完整链通过。


## r6 状态与新增缺口说明

- 外部复核已确认：Node v24.2.0、Linux x64 原有 Node 测试 45/45 通过；Chromium 全量场景（含 pending-only、健康→失败、失败→健康）通过，getterHits=0；非空多帧合成 zstd 恢复验证通过。
- r6 修正 `client-modules-excerpt.mjs`：导出 `parseDshClient/optionalStringArray`，修复 Node 链测试
  模块加载失败（不得通过删除导入/跳过测试处理）。
- r6 链测试回滚生命周期新增“种子重置适配器”并第 4 次记录缺口：app 侧 ensureProfile 固定版本源码
  仍不可得；`CHAIN_GAPS` 保留并增加回滚生命周期缺口。**不宣称完整回滚链通过**。
- 尚未完成 openharmony/arm64/jitless 真机 D 级验收。

## r17 状态

- r17 未新增或修改 `test/node/dshm-reference/` 文件；上表来源与 SHA-256 不变。
- 本机没有可执行的 node，r17 Node 测试**本轮未在本机执行**；待外部桌面环境执行。
- 上述 r5/r6 外部结果和更早的 Chromium/Node 结果都是历史证据，不是 r17 验收结果。
- **r17 真机验收尚未执行**；不把历史通过数写成 r17 通过数，也不宣称完整链或冷启动兼容性已验收。
