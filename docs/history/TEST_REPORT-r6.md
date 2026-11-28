# TEST_REPORT-r6 — dshm-boot-rescue v1.1.0 离线源码候选 r6

## 0. 环境与结果区分

| 项 | 事实 |
|---|---|
| 本机 Node/Chromium | **无**（node/node20/node24/chromium 均不存在） |
| 本机 A 级 | `tools/check_static.py`：**PASS=87 / FAIL=0 / SKIP=0，退出码 0** |
| 本机 B 级 | `test/python/run_all.py`：**65 项通过 / 0 失败 / 0 错误 / 0 跳过，退出码 0** |
| 外部 r5 Node | 官方 Node v24.2.0、Linux x64：原有 Node 测试 **45/45 通过**（外部历史结果） |
| 外部 r5 Chromium | 修正连接清理后：原七场景 + healthy→failure + failure→healthy 通过；pending-only 双入口已修复；所有场景 getterHits=0（外部历史结果） |
| 外部 r5 zstd | 非空多帧合成会话：备份/校验/预览/恢复通过；mappingMode=remap、cwd 改写、事件一致、首帧后字节一致、needsColdRestart=true（外部历史结果） |
| **r6 新增/修改测试** | **本机未执行，也没有外部 r6 结果**；不得宣称 r6 已通过 |
| D 真机 | **未执行** |

## 1. A 级：静态检查（真实执行）

- **PASS=87 / FAIL=0 / SKIP=0，退出码 0**。
- 新增检查：健康页误判优先级与作用域；Chromium 10 场景结构、连接清理、有界超时；
  `parseDshClient/optionalStringArray` 已导出；回滚生命周期适配器与缺口；当前状态文案；
  历史 r5 报告保留；`test/node`、`test/browser` 的 .mjs 语法解析。
- 静态检查不是行为验证。

## 2. B 级：Python 辅助模型（真实执行）

- **testsRun=65 / failures=0 / errors=0 / skipped=0，退出码 0**。
- 覆盖 r2—r6 修复不变量、页面状态判定结构、链测试导出/缺口/回滚适配、Chromium 测试结构、
  当前状态文案与历史保留；不执行 JS/Chromium。

## 3. C 级：Node 测试（本机未执行；外部 r5 历史通过）

- 外部 r5：Node v24.2.0、Linux x64 原有 45 项测试 45/45 通过，0 失败/0 跳过。
- r5 曾出现 tests=46/pass=45/fail=1（`parseDshClient` 未导出）与链回滚失败；r6 已修代码，
  但**本机无 Node，不能复跑；需外部 r6 复跑确认**。
- 本机不声明 r6 新增/修改 Node 测试通过。

## 4. Chromium DOM 测试报告

- 测试：`test/browser/dom-mount.test.mjs`，真实 Chromium CDP，零第三方依赖。
- 场景：standard-failure、pending-only、healthy、service-down、loading、delayed-pending、
  delayed-healthy、healthy-incident-text、healthy-to-failure、failure-to-healthy（10 个）。
- 计数：实际 DOM `querySelectorAll` 统计 overlay/fallback/launcher；不匹配 HTML 字符串/源码文案。
- service-down 让实际使用的 `/dshm-boot-rescue/state` 返回 500；getter 抛错捕获 `getterHits=0`。
- 清理/超时：`closeAllConnections/closeIdleConnections`、Target/Page/WebSocket 清理、
  15s CDP 请求超时、240s 测试超时、失败输出场景并退出非零。
- **本机无 Chromium → NOT EXECUTED**；外部需运行：
  `CHROMIUM_BIN=/path/to/chromium node --test test/browser/dom-mount.test.mjs`
- 外部 r5 历史结果：原七场景 + 两个状态切换场景通过；pending-only 已修复；r6 的
  healthy-incident-text 是新增场景，**尚无外部结果**。

## 5. rows → Web boot 证据链报告

- 已导出 `parseDshClient/optionalStringArray`；`applyEntryPatches` 固定核心原文；
  `processOne` 过滤条件原文；`prepareProfilePatches` 源码摘录（未执行）；
  app 侧 `composeUserRows` 为 GitHub main 代理（非安装版应用源码）。
- `CHAIN_GAPS` 4 项：固定版本 app 侧 composeUserRows/ensureProfile 不可得；prepareProfilePatches 未执行；
  完整 processOne 类未执行；回滚生命周期依赖 ensureProfile 种子重置，r6 仅适配器文件层验证。
- 因此：**不得宣称 rows→Web boot 完整链通过，不得宣称完整回滚链通过，不得宣称真机事故根因闭环。**

## 6. 最终自检问答

- 健康页事故文案是否还会误挂救援？**实现已改为失败容器优先 + 健康 UI 保护**；本机无 Chromium，
  `healthy-incident-text` 仅静态/结构检查，**未执行，不能宣称已验证**。
- 手工 disabled:true 是否仍被当作完整链证据？**没有**；旧测试 UNIT-LEVEL，新链测试从 rows 原文出发，
  缺口显式保留。
- pending-only 双入口？r5 外部已确认修复；r6 未改变 pending-only 识别，未执行本地浏览器验证。
- parseDshClient 导出？**已导出**；本机无 Node，未复跑。
- 回滚生命周期？**仅适配器文件层验证，完整回滚链未闭合**。
- 真实配置/数据/备份/凭据？**未使用**。
- Linux x64 C 写成真机 D？**没有**，D 明确未执行。
- 过期“Node 24 未执行”当前状态文案？**已更新**；历史 r5 报告保留在 docs/history，未篡改。
- FINAL-CHECK 是否为真正 r6？**是**：candidate=r6，ZIP 哈希/大小/条目数与上传文件一致。
