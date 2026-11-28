# FIX_REPORT-r7 — dshm-boot-rescue v1.1.0 离线候选 r7

## 0. 基线与范围

| 项 | 实际 |
|---|---|
| 基线说明 | 用户指定 `/mnt/agents/upload/dshm-boot-rescue-1.1.0-src-candidate-r6.zip`；该路径在当前沙箱不可见 |
| 实际使用基线 | `build/dshm-boot-rescue-1.1.0-src-candidate-r6.zip`（与指定包 SHA-256 完全一致，未使用其它同名包） |
| 基线 SHA-256 | `eb3d6f00d355e92afe7c06adceefa37aca1e22fd5d6f76cf9ce6b89bf03774fe` |
| 基线大小/条目 | 268709 B / 58；CRC 正常；内部 57 个内容文件哈希全部匹配 |
| 包名/版本 | `dshm-boot-rescue` / `1.1.0`（r7 只是未安装候选标识） |
| 工作树 | `build/dshm-boot-rescue-1.1.0-r7/`，从固定 r6 ZIP 独立解出 |

只修改了 `lib/client.js` 的正常页启动器/正常面板及其测试、候选文档。未修改 Host 路由、救援写入、恢复、
备份、共存判定、loader 检查、状态机判定、`package.json` 依赖、`cordis.patch.yml`、rows、bundles 或 profile 配置。

## 1. 正常面板运行版本显示

现有只读接口 `/health` 的真实返回结构（来自当前 r7 源码 `lib/rescue.js`）包含：
`ok`、`version`、`webServer`、`loader`、`route`、`tapIndex`、`injections`、`mode`。
本轮只使用其中已有的 `version` 字段。

修改：

- `lib/client.js` `model` 增加 `runtimeVersion`、`launcherPositioned`、`launcherCleanup`。
- 新增 `RUNTIME_VERSION_ATTR`、`normalizeRuntimeVersion()`、`renderRuntimeVersion()`、`setRuntimeVersion()`；
- `buildPanel()` 在标题下方增加“运行版本：未知”行（带 `data-dshm-security-runtime-version="1"`）；
- `bootstrap()` 的 `/health` 成功响应调用 `setRuntimeVersion(normalizeRuntimeVersion(payload))`，
  再按既有条件显示启动器；请求失败 `catch` 调用 `setRuntimeVersion("")`；
- 只接受 `payload.ok === true` 且 `payload.version` 为非空字符串、长度 ≤120；
  缺失、类型非法、空串、请求失败、服务不可用均显示“运行版本：未知”；
- 不写死版本，不因版本显示失败影响启动器/面板打开/救援状态识别；
- 不新增写请求、不自动刷新、不轮询、不增加 Host/API 写能力。

`lib/client.js` 版本显示逻辑使用 `model.runtimeVersion`，未出现 `"运行版本：1.1.0"` 硬编码。

## 2. 正常页启动器拖拽

修改只作用于 `[data-dshm-security-launcher]` 启动器（`showLauncher()` 内）：

- 单文件、零依赖 Pointer Events；保留 click 打开面板；
- 阈值 `LAUNCHER_DRAG_THRESHOLD = 7` CSS px；未超阈值仍按单击；
- 只处理主指针（`event.isPrimary`）；鼠标只接受主按钮（button 0）；已有 activePointer 时忽略额外触点；
- `setPointerCapture` / `releasePointerCapture`，处理 `pointerup`、`pointercancel`、`lostpointercapture`；
- 拖拽保持按下点相对偏移，设置 `left/top` 并清空 `right/bottom`；
- 拖拽后设置 `suppressClick`，不误触 openPanel；下一次独立 pointerdown 重置，下一次单击仍可打开；
- 始终 clamp 到视口内（`clampLauncherPosition`），`resize`/`orientationchange` 重新 clamp；
- `removeLauncher()` 调用 `model.launcherCleanup` 清理 window 监听并释放活动指针；
- 键盘 Enter/Space 产生 click（detail=0）不被拖拽抑制；健康页/失败页/pending-only/loading/delayed 的
  互斥与状态逻辑未改动；不增加存储、第三方依赖、ESM import/export/require/ModuleLoader。

## 3. 测试与文档

- `test/browser/dom-mount.test.mjs`：保留原十场景；新增 r7 真实 Chromium 测试：
  - 运行版本使用 mock `9.9.9-test`（证明非硬编码）；
  - 缺失版本字段显示“未知”；health 失败不显示假启动器；
  - 鼠标单击/小于阈值/拖拽后不打开/拖拽后下一次单击打开；
  - 触摸单击/触摸拖拽/触摸 cancel；
  - 四方向越界 clamp、resize clamp、lostpointercapture smoke；
  - 无存储、无写请求、getterHits=0。
- 新增 `test/python/test_r7_fixes.py`（B 级源码/测试结构回归）。
- 报告：`FIX_REPORT-r7.md`、`TEST_REPORT-r7.md`、`FINAL-CHECK-r7.json`。

## 4. 本机实际执行结果（如实记录）

| 等级 | 结果 |
|---|---|
| A 静态检查 | **PASS=93 / FAIL=0 / SKIP=0，退出码 0**（结构/源码检查，不是行为验证） |
| B Python 辅助模型 | **testsRun=70 / failures=0 / errors=0 / skipped=0，退出码 0** |
| C Node 24 | **本机未执行（0 项）**：本机没有 Node CLI |
| Chromium | **本机未执行**：本机没有 Chromium/CHROMIUM_BIN |
| D 真机 | **未执行** |

因此本轮**不能**宣称 r7 已通过 Node 24/Chromium 离线验收，也不能宣称 D1B 完成。
r6 既有外部 Node 24（52/52）与 Chromium 十场景结果属于 r6 历史结果，不能替代 r7 新增拖拽/版本测试。

## 5. 未闭合限制

1. r7 新增/修改的 Node/Chromium 测试需外部真实 Node v24.2.0 + Chromium 复跑；
2. 原十场景必须重跑，新增拖拽/触摸/版本测试必须执行，并记录实际测试数/通过数/失败数/退出码；
3. 本机无 Node/Chromium，所有 Web UI 行为结论目前仅为源码/结构检查；
4. D1B 的两次 apply 与 HTTP 超时诊断是独立只读事项，不属于 r7 功能开发授权，本轮不处理；
5. r7 是未安装离线候选，不修改真机目录，不安装、不重启。
