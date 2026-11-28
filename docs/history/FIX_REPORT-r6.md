# FIX_REPORT-r6 — dshm-boot-rescue v1.1.0 离线源码候选 r6

## 0. r5 基线核对（修改前）

| 项 | 期望 | 实际 | 结果 |
|---|---|---|---|
| ZIP 字节数 | 257202 | 257202 | 一致 |
| ZIP 条目数 | 55 | 55 | 一致 |
| SHA-256 | ef0c9bcfdd318d83351fdfdb08aa25d1468b932ef31bb9aafbd86888a28bac7d | 同左 | 一致 |
| CRC | 无错误 | testzip()=None | 一致 |
| 内部内容哈希 | 54 个匹配 | 54 个匹配 | 一致 |

未改变包名 `dshm-boot-rescue`、版本 `1.1.0`、`/dshm-boot-rescue/backup/*` API 前缀与既有安全边界。

## 1. 健康页事故文案误判

修改共享页面状态机（`lib/client.js`）：

- 新增 `failureContainerPresent()`：只扫描明确的启动失败容器/标记
  （`[data-dsh-boot]`、`[data-dsh-boot-failed]`、`[data-dshm-boot-failed]`）内部文本；命中时优先 failure。
- `computeState()` 顺序改为：
  1. 明确启动失败容器/标记 → failure；
  2. 计算非本插件健康 UI；**存在健康 UI 时不得仅凭 root 正文关键词判 failure**；
  3. 无健康 UI 时，正文失败信号（含 pending-only）仍判 failure；
  4. loading → loading；
  5. healthy → healthy；否则 unknown。
- 本插件 overlay/launcher/panel/input/textarea 继续通过 `OWNED_SELECTOR` 排除。
- 不删除 pending-only 识别、不削弱既有失败/健康用例。

`test/browser/dom-mount.test.mjs` 新增：
- `healthy-incident-text`：健康 UI 存在，聊天正文含 “Failed to load plugins / web boot: 1 entry did not activate /
  synthetic-plugin: import failed”，断言 overlay=0、fallback=0、launcher=1；
- `healthy-to-failure`、`failure-to-healthy` 延迟状态切换场景；
- 总场景 10 个。

## 2. Node 链测试模块加载失败

`test/node/dshm-reference/client-modules-excerpt.mjs` 增加：
`export { parseDshClient, optionalStringArray };`
修复 Node 24 下 `incident-regression-chain.test.mjs` 导入 `parseDshClient` 失败（tests=46，pass=45，fail=1 的直接原因）。
未删除导入、未跳过链测试。

## 3. 回滚测试的 profile 生命周期

链测试新增 `simulateNextColdStart()` 适配器：模拟下一次冷启动时先做核心种子覆盖（种子重置），
再调用 `composeUserRows()`，然后读取 managed rows；不手工删除旧 managed block。
同时新增显式 `KNOWN LIMITATION` 测试，证明“不做冷启动种子重置时 composeUserRows 提前返回、旧块保留”的缺口。

`CHAIN_GAPS` 增加第 4 项：**回滚生命周期依赖 app 侧 ensureProfile 的种子重置；固定版本 ensureProfile 源码不可得，
r6 仅用适配器做文件层验证，不宣称完整回滚链通过。**
继续保留 `CHAIN_GAPS` 与“部分链”表述；不把 GitHub main 代理冒充安装版应用源码。

## 4. Chromium 测试挂起

`test/browser/dom-mount.test.mjs`：

- `fixture.server.close()` 前调用 `closeAllConnections()` / `closeIdleConnections()`，并给 close 加 3s 上限；
- 增加 `closePage()`：`Target.closeTarget` + `Runtime.disable`；
- CDP WebSocket open 与每个 CDP 请求均设置 15s 有界超时；
- 测试整体 `timeout: 240000`；场景失败会抛出当前场景名并最终非零退出；
- 启动/导航/场景等待均有界，不再无限 pending；
- 保留真实 Chromium DOM 计数、service-down 让 `/dshm-boot-rescue/state` 失败、抛错 getter 断言 `getterHits=0`。

## 5. 交付附件修正

r6 提供真正对应的 `FINAL-CHECK-r6.json`：`candidate=r6`，ZIP 哈希/大小/条目数与实际上传文件一致；
Node/Chromium 明确区分本机未执行与外部复核，不把历史 r4/r5 结果写成本轮 r6 结果。

## 6. 状态与文档

外部复核 r5 已确认：
- Node v24.2.0、Linux x64：原有 Node 测试 45/45 通过；
- Chromium 修正测试连接清理后原七场景全部通过，healthy→failure、failure→healthy 通过；
- pending-only 双入口已修复；所有浏览器场景 getterHits=0；
- 非空多帧合成 zstd 恢复验证通过。

r6 当前状态已更新到 `lib/index.js`、`README.md`、`docs/DESIGN.md`、`test/node/README.md`、
`test/node/PROVENANCE.md`、`tools/check.mjs` 与测试头；历史 r5 报告保留在
`docs/history/FIX_REPORT-r5.md`、`docs/history/TEST_REPORT-r5.md`，未篡改。

**r6 新修复（健康页误判、链导出、回滚适配、Chromium 清理/超时）本机无 Node/Chromium，未执行，
需外部复跑；不得宣称 r6 已通过。** 尚未完成 openharmony/arm64/jitless 真机 D 级验收。

## 7. 本机实际执行

| 等级 | 结果 | 说明 |
|---|---|---|
| A 静态检查 | **PASS=87 / FAIL=0 / SKIP=0，退出码 0** | 结构/源码检查，不是行为验证 |
| B Python 辅助模型 | **testsRun=65 / failures=0 / errors=0 / skipped=0，退出码 0** | 不执行 JS/Chromium |
| C Node（本机） | **未执行（0 项）** | 本机无 Node |
| Chromium（本机） | **未执行** | 本机无 Chromium |
| D 真机 | **未执行（0 项）** | — |

外部 r5 结果不等于 r6 新用例结果；报告与 FINAL-CHECK 已区分。
