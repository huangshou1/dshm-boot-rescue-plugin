# FIX_REPORT-r5 — dshm-boot-rescue v1.1.0 离线源码候选 r5

## 0. 基线核对（修改前）

以 `dshm-boot-rescue-1.1.0-src-candidate-r4.zip` 为唯一源码基线：

| 项 | 期望 | 实际 | 结果 |
|---|---|---|---|
| 字节数 | 212719 | 212719 | 一致 |
| 文件条目 | 47 | 47 | 一致 |
| SHA-256 | fedea3042d83afdb04cb44dc193dea03971999619da9e99b8c8bc38f92ffaf5e | 同左 | 一致 |
| CRC | 无错误 | testzip()=None | 一致 |

未改变包名、版本、备份 API 前缀，也未改变既有安全边界。修改前基线独立执行：A PASS=69、B 55 项通过。

## 1. pending-only 页面双入口修复

修改 `lib/client.js`：

- 新增共享页面状态机 `window.__DSHM_PAGE_STATE__`（单文件内、零依赖）：
  - 失败识别包含标准标题 **以及** pending-only 文本：`web boot: N entries did not activate`、
    `pending (waiting for service: …)`、loader import/apply/resolve/initialize 失败、
    client-modules bundle 加载失败、import failed；
  - loading 识别：`[data-dsh-boot-spinner]` / “Loading plugins”；
  - healthy 识别：HEALTHY_UI_SELECTOR，但**排除本插件自己创建的 DOM**
    （`#dshm-boot-rescue-overlay`、`.dbr-overlay`、`.dshm-sec-*`、launcher 等）；
  - unknown：不挂载任何入口；MutationObserver 有界观察（120s），不使用 setInterval。
- 救援面板：只在 `state=failure` 挂载；状态变为 healthy/loading/unknown 时移除
  `#dshm-boot-rescue-overlay` 并停止观察；`__DSHM_BOOT_RESCUE_ACTIVE__` 仅在覆盖层存在时为 true。
- 安全中心启动器：只在 `state=healthy` 且救援未激活时创建；状态变为 failure/loading/unknown 时
  移除 launcher（必要时关闭面板）；不再用本地“标题/健康 UI”双规则。
- 因此：标准失败页与 pending-only 只有救援入口；健康页只有启动器；service-down 只有救援 fallback；
  loading 不挂载；延迟变化后错误入口会被移除。

新增 `test/browser/dom-mount.test.mjs`（真实 Chromium，CDP，零第三方依赖）：

- 覆盖 standard-failure、pending-only、healthy、service-down、loading、delayed-pending、delayed-healthy；
- 用 `document.querySelectorAll` 实际统计 overlay / fallback / launcher 数量（不匹配整段 HTML/源码文案）；
- service-down 让实际使用的 `/dshm-boot-rescue/state` 返回 500（不是只让未使用的 `/health` 失败）；
- 客户端加载前用抛错 getter 定义 `__ModuleLoader__` / `__DSH_BOOT__`，并断言 `getterHits===0`；
- 记录页面异常数组。**本机无 Chromium，本文件未执行；外部需用真实 Chromium 运行。**

## 2. rows disabled → Web boot 部分链证据

新增 `test/node/incident-regression-chain.test.mjs`：

- 从合成 `.dshm-plugin-rows.yml` 原文开始；
- 调用 app 侧 `composeUserRows()`（`test/node/dshm-reference/dshm-user-rows.github-main.cjs`，
  GitHub main `1cb0db6`，blob `fccbfc127d92…`，**不是安装版应用源码**）生成
  profile `cordis.patch.yml`；disabled 行来自上游输出，不在链条中途手工写 disabled:true；
- 使用安装核心固定版本原文 `applyEntryPatches()`（`test/node/dshm-reference/apply-entry-patches.mjs`）
  得到 Loader entry.disabled；
- 使用安装核心原样 `parseDshClient/optionalStringArray` 与 `processOne` 过滤条件片段
  （`client-modules-excerpt.mjs`，不是完整 `processOne` 类）；
- 覆盖：enabled 对照组进入客户端图、disabled 组被过滤、未知 id 不误伤、id/name mismatch 按原语义、
  重新启用恢复、其它条目不变、写后重读、回滚后重核；
- 显式 `CHAIN_GAPS` 列出缺口，测试名称与注释均声明“部分链 / 不宣称完整链通过”。

**必须明确的缺口**：

1. 安装版 DSHM 应用侧 `composeUserRows/ensureProfile` 固定版本源码不可得（仅有公开 main 代理）；
2. `prepareProfilePatches` 源码已摘录但未执行（依赖 profileContext/compatibility）；
3. 完整 `client-modules processOne` 类方法依赖 cordis loader 实例，只执行了原始解析函数 + 过滤条件片段。

因此：**不得宣称 rows→Web boot 完整链已通过**；即使未来合成完整链通过，也只能是 C 级机制证据，
真实事故“rows 操作为何未生效”仍需真机冷重启验收。

## 3. 状态与文档同步

当前状态统一为：
**已由外部复核在官方 Node v24.2.0、Linux x64 执行，原有 45 项测试全部通过，并完成非空多帧合成 zstd 会话恢复验证；尚未完成 openharmony/arm64/jitless 真机 D 级验收。**

已更新：`lib/index.js` 限制文案、`README.md`、`docs/DESIGN.md`、`test/node/README.md`、
`test/node/PROVENANCE.md`、`tools/check.mjs` 状态文案；原有 Node 测试文件头同步说明外部复核状态。
历史 r4 报告保留在 `docs/history/FIX_REPORT-r4.md`、`docs/history/TEST_REPORT-r4.md`，未篡改。

## 4. 保持不变的既有修复

isAbsolute/cleanupPreviews、manifest/rows fail closed、own/legacy resolver、空下载根拒绝、
attachRescue 作用域与写后复核、恢复目标严格三态、核心版本 exact 硬门槛、零静态 inject、
无 dsh.client、零第三方运行依赖。

## 5. 修改后本地实际执行

| 等级 | 结果 | 说明 |
|---|---|---|
| A 静态检查 | **PASS=80 / FAIL=0 / SKIP=0，退出码 0** | 结构/源码检查，不是行为验证 |
| B Python 辅助模型 | **testsRun=60 / failures=0 / errors=0 / skipped=0，退出码 0** | 不执行 JS/Chromium |
| C Node 行为测试 | **本机未执行（0 项）** | 本机无 Node；外部已执行 r4 原有 45 项，但 r5 新增/修改用例未复跑 |
| D 真机验收 | **未执行（0 项）** | — |

新增 Chromium 测试与 chain 测试均因本机无 Node/Chromium 未执行；本轮不声明它们通过。

## 6. 未完成/阻塞

1. 外部 Node 24 需复跑 r5 新增 chain 测试及修改后的原有测试；本机 C=0。
2. 外部真实 Chromium 需复跑 `test/browser/dom-mount.test.mjs`（尤其 pending-only）；
   本机无 Chromium，不能宣称双入口修复已经被浏览器验证。
3. rows→Web boot 完整链仍缺固定版本应用侧源码；不得宣称完整链通过。
4. 真机 D 级验收（安装、冷重启、真实救援/恢复）未执行。
