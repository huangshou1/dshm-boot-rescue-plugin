# TEST_REPORT-r5 — dshm-boot-rescue v1.1.0 离线源码候选 r5

## 0. 环境与事实

| 项 | 事实 |
|---|---|
| 本机 Node/Chromium | **无**（node/node20/node24/chromium 均不存在） |
| 本机 A 级 | 实际执行 `tools/check_static.py`：**PASS=80 / FAIL=0 / SKIP=0，退出码 0** |
| 本机 B 级 | 实际执行 `test/python/run_all.py`：**60 项通过 / 0 失败 / 0 错误 / 0 跳过，退出码 0** |
| 外部 C 级（历史） | 官方 Node v24.2.0、Linux x64：r4 原有 45 项测试 45/45 通过；Node 20.20.2 也 45/45 通过 |
| 外部 zstd 补充（历史） | 非空多帧合成会话：1 会话、3 zstd 帧、1 合法 header + 3 事件；createBackup/verifyBackupFile/inspectBackup/executeRestore 全链通过；mappingMode=remap、cwd 改写、事件一致、首帧后字节一致、needsColdRestart=true |
| 外部 Chromium（历史） | Chromium 151.0.7922.108 合成用例：标准失败页、健康页、服务中断、加载页通过；**pending-only 失败**（r5 已改实现，待外部复跑） |
| r5 新增 Node/Chromium 测试 | **本机未执行**（无 Node/Chromium）；需外部复跑 |
| D 级真机 | **未执行** |
| 真实数据/凭据/备份 | 全部未使用；测试只用合成数据 |

## 1. A 级：静态检查（真实执行）

- 命令：`tools/check_static.py`；结果文件 `test/python/static-check-result.json`。
- **PASS=80 / FAIL=0 / SKIP=0，退出码 0**。
- 覆盖：包/manifest 结构、零依赖、无 dsh.client、零静态 inject、单文件客户端、
  禁用 API、路径/端口/凭据、路由隔离、共存 fail closed、写接口安全、快照/回滚/写后复核、
  备份限制、恢复门槛、无自动卸载/删除、**lib 全目录未定义标识符扫描**、manifest/rows 严格结构、
  页面状态互斥源码检查、部分链测试缺口检查、Chromium 测试结构检查、当前状态文案检查、
  `test/node`/`test/browser` 的 .mjs 语法解析。
- 注意：字符串/结构存在性检查**不是**功能行为验证。

## 2. B 级：Python 辅助模型（真实执行）

- 命令：`test/python/run_all.py`；结果文件 `test/python/python-test-result.json`。
- **testsRun=60 / failures=0 / errors=0 / skipped=0，退出码 0**。
- 覆盖：事故夹具、applyEntryPatches 参考模型、共存三态与结构模型、rows 严格模型、
  备份/恢复格式与限制、快照/回滚/写后复核、r2—r5 缺陷源码不变量、页面状态互斥源码结构、
  Node 测试可靠性模式、当前状态文案/历史保留。
- **B 级不执行 JS/Chromium，不能替代 C 级。**

## 3. C 级：Node 24 行为测试（本机未执行；外部历史通过 45 项）

- 外部已有结果：官方 Node v24.2.0、Linux x64，r4 原有 45 项测试 45/45 通过（0 失败/0 跳过），
  并完成非空多帧合成 zstd 会话恢复验证；Node 20.20.2 也有 45/45 通过。
- **本轮新增/修改的测试未由本机执行，也尚未有外部结果**：
  - `test/node/incident-regression-chain.test.mjs`（部分链，含明确缺口）；
  - 修改后的 `test/node/incident-regression.test.mjs`（UNIT-LEVEL 标注）、
    `test/node/backup-paths.test.mjs`、`test/node/backup-roundtrip.test.mjs`、
    `test/browser/dom-mount.test.mjs`（不是 Node 测试，但同属浏览器行为）。
- 本机 Node 版本：**无**；本轮不声明这些新增/修改测试通过。

## 4. D 级：真机验收（未执行）

Linux x64 C 级不是 openharmony/arm64/jitless 真机 D 级；安装、冷启动/冷重启、真实救援写入与恢复均未执行。

## 5. Chromium DOM 测试报告

- 工具：`test/browser/dom-mount.test.mjs`（真实 Chromium CDP，零第三方依赖）。
- 覆盖与断言：standard-failure、pending-only、healthy、service-down、loading、delayed-pending、
  delayed-healthy；统计 overlay/fallback/launcher 实际 DOM 数量；service-down 让 `/state` 返回 500；
  用抛错 getter 验证不读取 `__ModuleLoader__`/`__DSH_BOOT__`；记录页面异常。
- 本机无 Chromium → **NOT EXECUTED**；外部需运行：
  `CHROMIUM_BIN=/path/to/chromium node --test test/browser/dom-mount.test.mjs`
- 外部历史 Chromium 151 结果：标准失败页/健康页/服务中断/加载页通过；pending-only 失败（r4）。
  r5 实现已改，但尚未有外部 Chromium 复跑结果 → **pending-only 修复暂标“待外部验证”**。

## 6. rows → Web boot 证据链报告

- 已有：安装核心固定版本 `applyEntryPatches` 原文；`client-modules` 的 `parseDshClient` 与
  `processOne` 过滤条件原文；`prepareProfilePatches/prepareProfileEntries` 源码摘录（未执行）；
  app 侧 `composeUserRows` 的 GitHub main 代理（非安装版本）。
- 缺口：安装版应用侧 `composeUserRows/ensureProfile` 固定版本源码不可得；`prepareProfilePatches`
  未执行；完整 `processOne` 类未执行。**因此不宣称完整链通过**；
  r5 测试只证明“上游 compose 输出→applyEntryPatches→部分 client 扫描”的机制证据。
- 真实事故“rows 操作为何未生效”仍需真机冷重启验收，不能直接宣称根因闭环。

## 7. 最终自检问答

- 是否仍有手工 disabled:true 被当作完整拼行链证据？**没有**：旧测试已标记 UNIT-LEVEL；
  部分链测试从 rows 原文经 composeUserRows 产生 disabled，并显式列出缺口、不宣称完整链。
- pending-only 是否还会同时出现两个入口？**实现已修复为互斥**；本机无 Chromium，未能执行浏览器验证，
  需外部 Chromium 复跑确认（当前不宣称已验证）。
- 是否有真实配置/数据/备份被使用？**没有**；只用合成临时数据。
- 是否把 Linux x64 C 级写成真机 D 级？**没有**；D 级明确未执行。
- 是否还有“Node 24 未执行”的过期当前状态文案？**当前状态文档已更新**；历史 r4 报告保留在
  `docs/history/`，未篡改历史。
