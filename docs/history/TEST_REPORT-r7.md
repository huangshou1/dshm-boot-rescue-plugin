# TEST_REPORT-r7 — dshm-boot-rescue v1.1.0 离线候选 r7

## 0. 环境与结果分级

| 项 | 实际 |
|---|---|
| 本机 Node/Chromium | **无**（node/node20/node24/chromium 均不存在） |
| A 静态检查 | **PASS=93 / FAIL=0 / SKIP=0，退出码 0** |
| B Python 辅助模型 | **testsRun=70 / failures=0 / errors=0 / skipped=0，退出码 0** |
| C Node 24（r7） | **未执行（0 项）** |
| Chromium（r7） | **未执行**：无 `CHROMIUM_BIN` |
| D 真机 | **未执行** |
| 历史 r6 外部 Node | 52/52 通过（外部历史；不能替代 r7 新增测试） |
| 历史 r6 外部 Chromium | 十场景通过（外部历史；不能替代 r7 新增拖拽/版本测试） |

**本轮不宣称 r7 通过离线 C 级；真实 Node/Chromium 结果需外部复跑。**

## 1. 固定基线核验（实际执行）

| 项 | 实际 |
|---|---|
| 用户指定上传路径 | `/mnt/agents/upload/...-r6.zip` 在当前沙箱不可见 |
| 实际基线 | `build/dshm-boot-rescue-1.1.0-src-candidate-r6.zip` |
| 大小 | 268709 B |
| 条目 | 58 |
| SHA-256 | `eb3d6f00d355e92afe7c06adceefa37aca1e22fd5d6f76cf9ce6b89bf03774fe` |
| CRC | None |
| 内部 57 个内容文件 | 全部匹配 |
| r7 工作树 | `build/dshm-boot-rescue-1.1.0-r7/` |

## 2. A 级：静态检查

- 工具：`tools/check_static.py`；**PASS=93 / FAIL=0 / SKIP=0；退出码 0**。
- 新增 r7 检查：运行版本读取自 `/health.version` 且无硬编码；拖拽阈值/Pointer Events/capture/
  cancel/lost/resize/clamp/cleanup；无 localStorage/sessionStorage/indexedDB/ModuleLoader；
  Chromium 测试含真实 Input 管线、版本 mock、触摸/cancel/resize；`test_r7_fixes.py` 存在。
- 这是源码结构检查，不是 Web UI 行为验证。

## 3. B 级：Python 辅助模型

- `test/python/run_all.py`：**70 项通过 / 0 失败 / 0 错误 / 0 跳过，退出码 0**。
- 新增 `test_r7_fixes.py` 检查：版本显示来自 `/health.version`、缺失/失败显示未知；
  Pointer Events 阈值/capture/cancel/lost/夹紧/清理；无存储；浏览器测试包含真实输入与 mock 版本。

## 4. Node 24 测试（本机未执行）

- 现有 Node 测试文件保留；r7 未新增 Node 测试文件。
- 本机无 Node，**不能**记录 r7 的 Node 24 测试总数/通过数/失败数/退出码。
- 外部 r6 的 52/52 是历史结果；r7 修改了 `lib/client.js` 并新增浏览器测试，必须外部重新执行完整 Node 测试。

## 5. Chromium 测试（本机未执行）

### 5.1 原十场景（保留）

`test/browser/dom-mount.test.mjs` 仍覆盖：

1. standard-failure
2. pending-only
3. healthy
4. service-down
5. loading
6. delayed-pending
7. delayed-healthy
8. healthy-incident-text
9. healthy-to-failure
10. failure-to-healthy

### 5.2 r7 新增真实 Chromium 测试（同文件第二个 test）

- 正常单击只打开一个面板；
- 小于 7px 移动仍单击；
- 鼠标拖拽超过阈值：位置改变、面板不打开；拖拽后下一次独立单击打开；
- 触摸单击、触摸拖拽；
- 四方向拖出视口后 clamp；
- 拖拽后缩小视口 resize clamp；
- 触摸 cancel 后不打开、下一次触摸单击打开；
- lostpointercapture synthetic smoke；
- 版本 mock `9.9.9-test` 必须显示；缺失版本显示“未知”；health 失败不显示假启动器；
- 无存储位置、无写请求、getterHits=0。

### 5.3 执行方式（外部）

```bash
CHROMIUM_BIN=/path/to/chromium node --test test/browser/dom-mount.test.mjs
```

必须使用真实 Chromium 输入管线；本机未执行，不得填写为通过。

## 6. 只读/安全断言

- 不新增写请求；测试 server 记录请求方法，期望全部 GET/HEAD。
- 不写 localStorage/sessionStorage/IndexedDB；client.js 不含这些 API。
- 保留 getterHits=0 断言（不读取 `__ModuleLoader__`/`__DSH_BOOT__`）。
- 未安装、未热挂载、未重启、未修改真机目录；不读取真实备份/凭据。
- r7 ZIP 重新计算 SHA-256，不复用 r6 哈希。

## 7. 未闭合限制

1. 外部 Node v24.2.0 完整测试未执行（本机无 Node）；
2. 外部真实 Chromium 原十场景 + 新增拖拽/触摸/版本测试未执行（本机无 Chromium）；
3. r7 未安装、未做真机运行验收；D1B 的启动异常/HTTP 超时是独立只读事项；
4. 未宣称 D1B 完成或 D 级通过。
