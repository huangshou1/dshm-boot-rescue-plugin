# TEST_REPORT-r4 — dshm-boot-rescue v1.1.0 离线源码候选 r4

## 0. 执行环境与事实

| 项 | 事实 |
|---|---|
| 可执行 Node | **无**（`node`/`node20`/`node24` 均不存在；宿主 Node v24.2.0 运行时不是 CLI） |
| 本轮 C 级 Node 测试 | **未执行（0 项）**；9 个 `test/node/*.mjs` 仅通过 esprima 语法解析 |
| 外部复审 r3 Node 20.20.2 诊断 | **42 项、40 通过、2 失败**（外部历史结果，**非本轮执行、非 C 级**） |
| Python | 宿主内嵌 CPython 3.12.14（本轮执行 A/B） |
| 真机验收 | **未执行（D 级 0 项）** |
| 真实备份/凭据 | 未读取、未解包、未用于测试；仅临时目录合成数据 |
| 故障插件 | 未安装、未运行；仅只读分析上传 ZIP |
| GitHub | 只读；未 push、未建 tag/Release、未使用 Token |

## 1. A 级：静态检查（真实执行）

- 工具：`tools/check_static.py`（宿主 CPython 3.12.14；esprima 4.0.1 仅作解析）
- **实际结果：PASS=69 / FAIL=0 / SKIP=0；退出码 0**
- 结果文件：`test/python/static-check-result.json`
- r4 新增检查：`findLoaderEntry` 严格数组校验（非数组 known=false、无 `|| []`）、共存 Node 测试使用真实 detect detector 与异常 entries 形状、路径拒绝断言稳定错误码、roundtrip 字段名扫描与 ZIP 条目凭据检查。
- 注意：静态检查是结构/源码级检查，**不是功能行为验证**。

## 2. B 级：Python 辅助模型（真实执行）

- 工具：`test/python/run_all.py`
- **实际结果：testsRun=55 / failures=0 / errors=0 / skipped=0；退出码 0**
- 结果文件：`test/python/python-test-result.json`
- 覆盖：事故 ZIP 夹具；真实 `applyEntryPatches` 参考模型；共存三态/结构模型；manifest 结构严格模型；rows 严格模型；备份限制/合成 ZIP/凭据排除；快照/回滚/写后复核；r2/r3/r4 缺陷源码不变量与测试可靠性模式。
- **B 级不执行 JS，不能替代 C 级。**

## 3. C 级：Node 行为测试（未执行）

- 文件：9 个 `test/node/*.test.mjs`（含 `attach.test.mjs`、`backup-paths.test.mjs`、`restore-hardening.test.mjs`、`backup-roundtrip.test.mjs`、重写的 `coexistence.test.mjs`）
- 状态：**NOT EXECUTED（0 项）**
- 本机 Node 版本：**无**（20/24 均不可执行）；外部复审的 r3 Node 20.20.2 诊断（42 项、40 通过、2 失败）不是本轮执行结果。
- 因此本轮**没有**任何“Node 测试通过”的宣称。

## 4. D 级：真机验收（未执行）

未安装合并版、未在真实设备写入配置、未执行真实救援/恢复；不得宣称真机救援或真实恢复已通过。

## 5. 回归保持项（源码结构检查 + B 级模型）

- `isAbsolute` 显式导入；`cleanupPreviews` 定义存在；lib 全目录未定义标识符扫描为 0；
- manifest/rows 结构未知 fail closed；
- own/legacy 统一 resolver；空下载根拒绝；
- `attachRescue` 作用域与写后复核；
- 恢复目标严格检查与同核心版本 exact 硬门槛；
- 零静态 inject、无 dsh.client、零第三方运行依赖。

## 6. 剩余阻塞（发布门槛）

1. **[阻塞] 真实 Node 24 执行 `node --test test/node/`**：需记录 Node 版本、测试总数、通过/失败/跳过、退出码；本轮 C=0。
2. **[阻塞] 外部复审修复项复跑**：r3 Node 20.20.2 诊断的 2 项失败修复需外部复跑确认（本轮未复跑）。
3. **[阻塞] 真实 Web boot 救援写点可执行证明**：Node 24 无法证明时应停止交付安装包。
4. **固定 tag 发布**：两个基线仓库当前无 tag；需用户手动发布固定标签，不使用浮动 `#main`。
5. **真机验收（D 级）**：安装、冷重启、救援、恢复均未执行，必须单独授权。

## 7. 声明边界

- A/B 结果为真实执行；C/D 均为 0；未把静态检查/Python 模型当作 Node 行为证明。
- 未声明“离线源码候选通过现有诊断”（没有 Node 测试真实执行）。
- 未真实安装/写配置/救援/恢复/发布/读取凭据；未使用真实备份 ZIP。
