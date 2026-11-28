# FIX_REPORT-r4 — dshm-boot-rescue v1.1.0 离线源码候选 r4

## 0. 基线核对（修改前）

以 `dshm-boot-rescue-1.1.0-src-candidate-r3.zip` 为唯一源码基线，修改前实际核对：

| 项 | 期望 | 实际 | 结果 |
|---|---|---|---|
| ZIP 字节数 | 209233 | 209233 | 一致 |
| 文件数 | 46 | 46 | 一致 |
| SHA-256 | 1450e912d699a9e349e388941b83e2074efc566841830162d3991f9bacc63e5a | 同左 | 一致 |
| CRC | 无错误 | `testzip()` = None | 一致 |

r4 工作树由该 ZIP 解出（根目录重命名为 `dshm-boot-rescue-1.1.0-r4/`），未改变架构、路由、版本与恢复策略，仅做小范围修正。
修改前在 r3 基线上独立执行：A PASS=64/FAIL=0/SKIP=0，退出码 0；B 50 项通过/0 失败，退出码 0。

## 1. 修复 loader 未知状态 fail-open

修改 `lib/coexistence.js` 的 `findLoaderEntry()`：

- `entries` 先声明为 `null`，直接调用 `loader.entries()`，不再使用 `loader.entries() || []`；
- 只有 `Array.isArray(entries)` 为真才继续扫描；
- 非数组返回值（对象、字符串、数字、null、undefined 等）统一返回
  `{ known:false, entry:null, error:"loader.entries() 返回结构非法" }`；
- 只有明确返回 `[]` 才表示“已确认没有 loader entry”；
- `loader.known=false` 时，`detectLegacyBackupCoexistence()` 最终仍为 `state=unknown`、`writeAllowed=false`，备份运行时保持初始 writeBlocked，不写 state.json、不清理 pendingRestart、不跑备份/恢复/轮换/自动任务。

新增真实 Node 行为测试（`test/node/coexistence.test.mjs`）：

- 使用**真实 `detectLegacyBackupCoexistence()`** + 合成 home/profile（临时目录，不读真实设备）：
  - `loader.entries()` 返回 `[]` → `known:true`，最终 `absent/writeAllowed:true`；
  - 返回 `{}`、字符串、数字、`null`、`undefined` → `unknown/writeAllowed:false`，`facts.loaderKnown=false`；
  - `entries()` 抛错 → `unknown/writeAllowed:false`。
- 测试不再只覆盖 `classifyLegacyBackup()` 手工 facts；classify 矩阵测试仍保留。

## 2. 修正两项测试断言

### 2.1 `test/node/backup-paths.test.mjs`

- 目录、符号链接、`..` 穿越、相似前缀 sibling、非 ZIP 等拒绝用例改为断言**稳定错误码**：
  `error && error.code === "BACKUP_FILE_INVALID"`（通过 `expectInvalidCode` helper 统一断言）；
- 不再依赖“备份文件/备份路径”等自然语言文案；
- 符号链接用例仍只在 `try/catch` 内包 `symlinkSync` 的平台能力检测；链接创建成功后，拒绝断言在 try/catch 之外执行，失败会正常向外报告。

### 2.2 `test/node/backup-roundtrip.test.mjs`

- 删除对整个 manifest 字符串做 `token/cookie/apikey/password` substring 扫描的做法；
- 改为递归检查 manifest 的**对象字段名**：字段名去连字符/下划线并转小写后，识别 token、cookie、apikey、password、passwd、secret、credential、authorization；
- 说明文字值不参与敏感词判断：显式断言 `warnings: ["含 token 的说明文字不是字段名"]` 不误报；
- 单独断言 ZIP 条目不含 `host-ready.json`、`.credentials.yaml`、`credentials*.yml`、`cookies.json`、`tokens.json` 及 basename 含 `credential` 的条目；
- **保留**备份→校验→预览→恢复的完整实际执行及结果断言，未删除凭据检查、未跳过 roundtrip。

## 3. 报告修正

- FIX_REPORT 中“缺省 facts → absent”已更正为：
  **缺省/空 facts（没有任何 known 标记）→ unknown**；只有显式提供全部已知事实且确认未安装、未登记时才是 absent。
- 删除陈旧的历史 Node 20 计数，不再混用 r1、r2、r3 数字。
- 明确记录：外部复审提供的 r3 Node 20.20.2 诊断是 **42 项、40 通过、2 失败**；
  它是外部复审历史结果，**不是 Node 24 C 级结果**，也不是本轮执行结果。
- A/B/C/D 继续按实际执行环境记录；静态检查与 Python 模型不当作 Node 行为证明。

## 4. 保持不变的既有修复

- `lib/util.js` 显式导入 `isAbsolute`；`lib/backup-service.js` `cleanupPreviews` 定义存在；
- manifest/rows 结构未知 fail closed；
- own/legacy 统一 resolver；
- 空下载根拒绝（无 `DOWNLOAD_ROOT_PREFIX`/空前缀授权）；
- `attachRescue` 作用域修复与救援写后复核；
- 恢复目标严格三态检查与同核心版本 exact 硬门槛；
- 零静态 inject、无 dsh.client、零第三方运行依赖；
- 无自动卸载/删除、无真实配置写入。

## 5. 修改后测试（真实执行）

| 等级 | 结果 | 环境/说明 |
|---|---|---|
| A 静态检查 | **PASS=69 / FAIL=0 / SKIP=0，退出码 0** | 宿主 CPython 3.12.14 + esprima 4.0.1；结构/源码检查，不是功能行为验证 |
| B Python 辅助模型 | **testsRun=55 / failures=0 / errors=0 / skipped=0，退出码 0** | 不执行 JS，不能替代 C 级 |
| C Node 行为测试 | **未执行（0 项）** | 本机无可执行 Node（20/24 均无）；9 个 Node 测试文件仅语法解析 |
| D 真机验收 | **未执行（0 项）** | 未安装、未写配置、未救援/恢复 |

本机没有 Node，**未声明“离线源码候选通过现有诊断”**。

## 6. 未完成/未声称事项

- 本轮未执行任何 Node 测试；C 级为 0。
- 外部复审的 r3 Node 20.20.2 诊断（42 项、40 通过、2 失败）不是本轮执行、也不是 C 级；本轮未复跑。
- 真实 Web boot 救援写点、真机安装/救援/恢复仍需后续 Node 24 与单独授权验收。
