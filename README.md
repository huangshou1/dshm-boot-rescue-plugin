# dshm-boot-rescue

DSHM（HarmonyOS / DeepSeek Harness）安全中心插件：备份、校验、只读预览、全新实例恢复（同版本或经服务端独立确认的跨版本），以及启动失败页救援与回滚。

## 当前状态

- 版本：**1.2.0**（**r17 候选**）
- 状态：**不是 stable 版本，也不是生产可用版本**；**r17 真机验收尚未执行**。
- **恢复写入已在代码中开放**：`exact` 同版本恢复继续可用；核心/上游不同、但**备份格式、会话格式、工作区格式明确且一致**时，开放“跨版本只读预览 + 服务端独立校验的显式确认”受限路径。
- 跨版本写入成功只代表文件级校验与恢复后复验通过，**不代表目标核心已通过冷启动兼容性验收**，也不代表会话、工作区、附件在重启后一定可用。
- 自动基线默认关闭；只有 `config.json` 明确写 `baseline.enabled: true` 才会运行。
- **r17 已于 2026-12-04 完成外部独立桌面复核**：Node 24 为 135/135；Chromium 为 21/21；Python 为 108 项、0 失败、0 错误、2 跳过；`tools/check.mjs` 为 167 通过、0 失败；`tools/check_static.py` 为 115 通过、0 失败、1 跳过（esprima 不可用）；`npm pack --dry-run` 成功，包含 17 个发布文件。
- 以上是**外部独立桌面复核结果，不是 DSHM 本机执行结果**；**r17 尚未完成 HarmonyOS 真机验收**；桌面测试通过不等于目标核心冷启动后的跨版本语义兼容性已经验收。
- 本轮未创建新 tag 或 Release；`main` 是移动引用，具体以仓库 commit 为准。

## 功能

### 备份与只读校验

- 手动、紧急和基线备份；真实后台任务，不阻塞面板；
- 备份包含明文聊天和工作区内容；manifest 只记录必要元数据（插件 name/version 等），不导出凭据；
- 校验/预览逐条目校验大小、CRC32、SHA-256、manifest 和整包 SHA-256；
- 旧 `dshm-backup` 共存时只读列出、校验、预览；
- 所有新生成的备份由服务端记录 `triggerSource`（五类：`user-manual`、`startup-baseline`、`host-loader-failure`、`user-emergency-normal`、`user-emergency-failure-page`），并写入有界来源记录（最多 50 条，状态页展示最近 10 条）；历史备份没有来源记录时界面显示“历史备份，来源未记录”。

### 版本分类与恢复

服务端按四个版本字段比较备份来源与本机目标：`coreVersion`、`upstreamDshVersion`、`sessionFormatVersion`、`workspaceDomainVersion`。结果分为四类：

| 级别 | 含义 | 预览/恢复 |
|---|---|---|
| `exact` | 四个版本字段一致 | 同版本恢复（`restoreMode=exact`） |
| `core-mismatch` | 核心或上游 DSH 版本不同 | 仅当**备份格式可识别、会话格式与工作区格式都明确且一致**时生成只读预览（`restoreMode=cross-version`），必须由用户逐项阅读风险并显式确认；否则拒绝 |
| `format-mismatch` | 会话格式或工作区格式不同 | 拒绝，`BACKUP_FORMAT_INCOMPATIBLE`（422） |
| `unknown` | 核心版本未知、或数据格式版本未知 | 拒绝，`BACKUP_VERSION_UNKNOWN`（422） |

- 跨版本仅限上述 `core-mismatch` 且格式明确一致的场景；**核心未知、格式不同、格式未知仍不支持**；
- 预览由服务端独立计算，返回 `restoreMode`、`crossVersionRequired`、`crossVersion`、`versionLevel`、`versionWarnings`、`versionDifferences`、`versions`（来源/目标四项对照）、`crossVersionRisks`、`crossVersionNotice`；
- 预览有效期 30 分钟；仍要求目标全新、无冲突、完整性/容量校验通过、`previewId` 身份一致；
- 恢复执行前服务端会重算版本关系并与预览时冻结的版本元组**逐字段**比对，任一变化返回 `RESTORE_VERSION_CHANGED`（409），不进入 staging/写入；
- 跨版本提交必须带 `crossVersionConfirm: true`；缺少时返回 `CROSS_VERSION_CONFIRM_REQUIRED`（409），且不创建任务、不删除预览；该确认由**服务端独立校验**，`confirm:true`、`allowVersionMismatch` 或前端声称“已确认”都不能替代；
- 成功后返回 `restoreMode`、`crossVersion`、`versionLevel`、`sourceVersions`、`targetVersions`、`versionDifferences`、`crossVersionNotice`、`stage`，并提示跨版本结果“不代表目标核心已通过兼容性验收”，必须立即冷重启并核对；
- 不提供跨版本迁移器、不修改 manifest 版本号、不跳过预览/确认/CRC/SHA-256/容量/复验。

### 自动基线、异常抢备与来源审计

- 自动基线**默认关闭**：`config.json` 不存在时不创建配置文件、不调度自动基线、不写基线；只有 `baseline.enabled === true`（布尔真实值）才开启，缺失、`false`、字符串 `"true"`、数字 `1` 等一律视为关闭；
- `config.json` 解析失败或不是 JSON 对象时，**自动基线与自动异常抢备都暂停**，手动备份与手动紧急备份仍可用；状态页显示 `baselineConfig.loadError` 原因；
- 基线间隔判断不只看 `state.json`：取 `state.lastBaseline` 与备份目录中最新 baseline 文件的较新者；`state` 缺失/损坏时退回磁盘记录，两者都没有才允许生成；记录不一致时按更近的一次跳过并记日志。**手动备份与自动基线分别计时**，手动备份不会重置 24 小时基线间隔；自动基线关闭时不轮换，手动备份永不被轮换删除；
- 自动异常抢备保留，但**不再由 no-fiber 单独触发**：只有 `fiber.state === 3`（FAILED）才触发；no-fiber 只写入宿主失败诊断（`decision=diagnostic-only`）；两者并存时只按 `state=3` 触发，并在诊断中列出具体条目；
- 公开 `POST /backup/api/backup` 只创建手动备份：缺省 kind 视为 `manual`，`kind:"baseline"` 或任何非 manual 值返回 `BACKUP_KIND_NOT_ALLOWED`（400），且必须 `confirm:true`；
- `POST /backup/api/emergency` 只接受 `origin: "normal" | "failure-page"`，其他值返回 `INVALID_ORIGIN`（400），服务端映射为固定来源常量。

### 救援与回滚

- 救援入口只处理用户明确选择的第三方疑似故障行；
- 严格 rows-only：只写 `<profile>/.dshm-plugin-rows.yml`；结构无法解析时 fail closed；
- 需要可确认的 profile 和本机回环写权限；
- 写入前快照、写后回读校验，外部并发修改拒绝；
- 回滚只删除本插件精确标记块，不自动卸载插件或删除用户数据；
- 不增加自动恢复、自动救援写入或启动时自动执行恢复。

## 安装

```text
github:huangshou1/dshm-boot-rescue-plugin#main
```

`main` 会移动，不是 stable 通道；需要可复现安装时固定仓库历史中对应的 r17 commit（以仓库实际提交为准）。

## 测试状态

### r17

- **外部独立桌面复核（2026-12-04）**：Node 24 为 135/135，0 失败、0 取消；Chromium 为 21/21；Python 为 108 项、0 失败、0 错误、2 跳过；`tools/check.mjs` 为 167 通过、0 失败；`tools/check_static.py` 为 115 通过、0 失败、1 跳过（跳过原因是 esprima 不可用）；`npm pack --dry-run` 成功，包含 17 个发布文件；
- 上述数字来自**外部独立桌面环境**，**不是 DSHM 本机执行结果**，也不代表真机通过；
- **r17 真机验收尚未执行**；桌面测试通过不等于目标核心冷启动后的跨版本语义兼容性已经验收；
- 测试文件中的用例数量是静态计数，不是通过数；不得把 r16 的通过数当作 r17 结果。

### 历史验收（不是 r17 结论）

- r16 曾由外部桌面环境复跑 Node/Chromium/Python/静态检查，并有 r16 手机真机验收记录；这些是 **r16 的历史结果**，**不能写成 r17 验收**；
- 历史结果不扩写为 stable、生产可用、跨核心版本兼容性验收、非全新目标覆盖、自动恢复或崩溃后自动回滚能力。

## 使用

1. 安装后冷启动 DSHM；
2. 正常页点击“安全中心”；
3. 备份后先做只读“校验/预览”；恢复只对**全新实例**执行；
4. 同版本备份（`exact`）走常规恢复确认；跨版本备份（`core-mismatch`）会看到跨版本风险页：核对四项版本对照和 7 条风险，勾选“我已阅读并理解上述跨版本风险”，再点一次“再次点击确认恢复”；
5. 恢复完成或回滚未确认时必须立即冷重启；重启前不要新建会话、工作区或修改工作区文件；跨版本恢复后还要核对会话、工作区、附件和文件；
6. 需要自动基线时，在 `config.json` 中显式写 `{"baseline":{"enabled":true}}` 再冷启动；安全中心会显示“关闭（默认）/已明确开启”、延迟、间隔、最近来源和配置损坏提示；
7. 启动失败时，若 Host 仍存活，可在失败页打开救援入口；救援写入后必须冷重启，并在重启后只读确认是否生效。

## 文档

- [设计说明](docs/DESIGN.md)
- [迁移与使用说明](docs/MIGRATION.md)

## 安全限制

- 恢复写入虽已开放，但只在有效预览、全新目标、显式确认下允许；跨版本还要求备份格式可识别、会话/工作区格式明确且一致，并由服务端独立校验 `crossVersionConfirm`；
- **跨版本成功不代表冷启动后的核心兼容性已验收**；核心未知、格式不同、格式未知仍不支持，`allowVersionMismatch` 等旁路一律无效；
- 自动基线默认关闭，配置损坏时不会自动开启任务；no-fiber 不触发自动异常抢备；
- 不承诺任意版本可恢复、不承诺跨版本一定兼容，也不宣称 stable、生产可用或“绝对安全”；
- 单会话仍整文件读入，单帧 zstd 仍完整解压，恢复端仍有整读/双份事件数组和长行内存风险；
- 恢复写入不是自动恢复，启动时不会自动执行；崩溃后自动回滚不保证。

## 备份安全

- 备份包包含**明文聊天和工作区内容**；
- 不得把真实或合成备份上传到公开仓库、对话、Issue 或 Release；
- 恢复前确认目标全新、版本级别与预览一致；失败时按报告冷重启并人工核对。

## License

MIT。见 [LICENSE](LICENSE)。
