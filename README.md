# dshm-boot-rescue

DSHM（HarmonyOS / DeepSeek Harness）安全中心插件：备份、校验、只读预览、全新实例恢复（同版本或经服务端独立确认的跨版本），以及启动失败页救援与回滚。

## 当前状态

- 包版本：**1.5.0**（`package.json` 由 1.4.4 升级为 1.5.0；`npm pack` 包名 `dshm-boot-rescue-1.5.0.tgz`，发布包仍为 17 个文件）。
- 当前制品身份：**r19.14 真机验收候选（自动备份触发/来源类型与空备份修复、故障插件诊断与恢复风险证据、紧急备份任务锁与停用、独立自动备份小气泡与四类后缀说明；r19.13 及之前修复保持不变）**。它不是 r17 候选，不是 stable 版本，也不是生产可用版本。
- **r19.3 已完成外部独立桌面审验；r19.4 外部审验发现重复标记未全部 fail closed、r19.4 未通过。** r19.5 修复重复标记全量 fail closed；r19.6 修复空 marker id 异常计数与 `/disable` 409 `rescue-marker-anomaly`；r19.7 新增回答完成后备份、下次启动补备、独立设置文件与 A/B/C 清理策略；r19.8 修复健康判定/完整校验/设置保存并发/前端提示/任务卡片字体；r19.9 保留全部既有修复与能力，修复恢复后侧边栏标题显示（按上游 session/title + session_projcache 契约在恢复事务内重建标题缓存），新增用户插件实际安装文件随备份恢复（恢复后全部默认关闭），以及带明确证据的“建议卸载插件”高危警示与 Host 独立风险确认；r19.10 修复目标已有有效启用行（rows/insert/profile/home patch）可绕过默认关闭、把 profile/rows/救援插件/核心配置纳入预览指纹并在执行前按 RESTORE_PREVIEW_STALE 拒绝、默认关闭改为最终路径与有效启用来源复验后动态判定、插件版本兼容对齐上游 semver includePrerelease:true 与 workspace peer，并修正跨版本“不恢复插件程序”的相反文案；r19.11 修复嵌套在 `group:true` 的 `config` 子行与非 group 预设 `config.plugins` 子行中的启用配置可绕过默认关闭（按上游 `applyPatches` 语义合成 bundle patches → profile patch → rows → home patch 并递归分析，覆盖多层 group、config 替换旧子行移除、向既有 group insert、disabled/name mismatch/同 id last-wins，动态或无法证明时 fail closed），修复 SemVer 对单独 `^`/`~`/`~>` 误判为通配、对 `||`/`1.2.3 ||`/`|| 1.2.3` 误判为无效范围的边界，并修正 Chromium 冲突文案断言；r19.12 仅修复 SemVer 核心版本字段 major/minor/patch 与范围展开 +1 的安全整数边界（>9007199254740991 的版本或范围不得误判合法/兼容；超安全/递增越界分别进入无效范围与 `engine-metadata-invalid`），不重写、不削弱 r19.11 已通过的嵌套启用来源/上游补丁合成/最终复验回滚实现。r19.13 仅修复气泡入口精简使用说明缺少“紧急备份不等于健康基线”警示。r19.14 修复：自动备份只允许回答完整结束与合法启动补备两个来源、只产生 `baseline`（删除 Host loader `fiber.state=3` 自动触发 `emergency` 抢备，改为只记录诊断）；待补备标记改为可追溯到真实 `turn/end completed` 事件的结构化证据，旧布尔标记与初始化不再产生虚假标记；没有有效内容时一律 `BACKUP_EMPTY` 失败，不发布空备份、不清理旧备份；四类备份（`baseline`/`emergency`/`manual`/`pre-restore`）由同一判定统一文件后缀、manifest、界面、清理与健康基线判断，并新增恢复前 `pre-restore` 安全快照；启动图篡改（内置/必需客户端条目被重定向到第三方插件 bundle、原始插件行被移除）与失败页派生证据进入紧急页风险列表、备份 manifest `faultEvidence`、恢复预览与结果，风险令牌绑定备份 SHA、插件 id/名称/版本/类别/来源/证据/建议；紧急备份与停用/恢复写入互斥，运行中返回真实任务信息，任务结束/页面重开/回调丢失后释放或恢复任务状态；备份/恢复旁新增独立“自动备份”小气泡集中展示设置并保持五标签页与紧急态只读；备份/恢复界面直接解释四类后缀与 A/B/C 清理范围。r19.13 已通过外部独立审验（2026-12-17 用户确认），r19.14 已通过外部独立审验（2026-12-19 用户确认），真机验收尚未执行；r19.5–r19.12 目前只有修订方本机回归，尚未经过外部独立桌面复跑。外部桌面结果不是修订方本轮执行结果，也不是真机结果；具体数字与边界见[测试状态](#测试状态)。
- **自动备份默认策略**：没有历史设置的新安装（既无 `config.json` 也无 `backup-settings.json`）默认开启自动备份总开关、回答完成后备份和下次启动补备；已有 `config.json` 的明确设置优先，用户明确关闭的选择升级后继续关闭，不会自动改写旧配置；首次在界面保存后 `backup-settings.json` 成为界面设置项的权威来源。
- **自动备份只保留两个触发来源**：一次回答完整结束（Host 订阅 DSH 核心 `session/event` 的 `turn/end` 且 `reason.kind === "completed"`，等待会话文件稳定）与下次启动补备（上次健康备份后有会话变更或存在待补备标记）。不实现退出应用、进入后台、运行期间周期定时器或每日定时备份；应用进程关闭期间不产生备份、也不删除旧备份。
- **清理策略默认为 B**：A 只清理旧自动基线；B 自动基线与异常抢备分别按类型保留最新 N 份（默认 3/2）；C 将 manual、baseline、emergency、pre-restore 四类分别按用户设置的 N 份清理，从 A/B 切换到 C 需要界面确认且 Host 独立校验 `confirmScopeC:true`。降低保留份数不会立即删除文件，只会在下一次符合条件的新备份成功后生效；未识别 ZIP、旧插件目录、rollback/staging/恢复目标永不参与清理。
- **恢复写入已在代码中开放**：`exact` 同版本恢复继续可用；核心/上游不同、但**备份格式、会话格式、工作区格式明确且一致**时，开放“跨版本只读预览 + 服务端独立校验的显式确认”受限路径。
- 跨版本写入成功只代表文件级校验与恢复后复验通过，**不代表目标核心已通过冷启动兼容性验收**，也不代表会话、工作区、附件在重启后一定可用。
- 真机文件选择器、GIF、触摸操作、大图内存、透明图片呈现，以及真实 ArkWeb 冷启动时序，仍需设备复核。
- 本轮未创建 tag 或 Release；r19.14 源码已上传 GitHub，但 **r19.14 完整 ZIP 未上传、未作为 GitHub Release 发布**；`main` 是移动引用，具体以安装时实际 commit 为准。

## 功能

### 备份与只读校验

- 手动、紧急和基线备份；真实后台任务，不阻塞面板；
- 备份包含明文聊天和工作区内容；manifest 只记录必要元数据（插件 name/version 等），不导出凭据；
- 校验/预览逐条目校验大小、CRC32、SHA-256、manifest 和整包 SHA-256；
- 旧 `dshm-backup` 共存时只读列出、校验、预览；
- 所有新生成的备份由服务端记录 `triggerSource`（当前来源：`user-manual`、`answer-complete`、`startup-catchup`、`user-emergency-normal`、`user-emergency-failure-page`、`restore-pre-snapshot`；`startup-baseline` 与 `host-loader-failure` 仅作历史记录兼容保留，不再作为当前自动触发来源），并写入有界来源记录（最多 50 条，状态页展示最近 10 条）；历史备份没有来源记录时界面显示“历史备份，来源未记录”。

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

### 自动备份、设置迁移、清理策略与故障诊断

- **两个自动触发来源**：
  - 回答完成后备份：接入 DSH 核心真实 `session/event`，仅在 `event.type === "turn/end" && event.data.reason.kind === "completed"` 时触发（流式分片、`assistant/message`、`step/end`、max-tokens/aborted/error 结束不会触发）；先尝试 `sessions.flush()` durability 检查点，再等待全部会话文件 identity 在静默窗口内稳定后生成一次完整备份；不暂停、不取消模型生成；若备份期间又有回答完成，不并发执行，当前任务结束后最多再合并补一份包含最新状态的备份。
  - 下次启动补备：启动后检查上次成功健康基线（baseline）之后会话是否发生变更，或存在可追溯到真实回答完成事件的结构化待补备标记（`schemaVersion/eventType/reasonKind/source/eventAt/seq`）；有未备份成果只补跑一次，没有变化不生成重复备份；裸 `true` 或无法证明来源的旧标记会被忽略并清除，初始化不会写入待补备标记；不按错过的回答次数连续补多份。恢复完成后的首次冷启动默认不补备，服务/卸载重装初始化也不会凭空生成备份。
  - **明确不实现**：退出应用时备份、进入后台时备份、应用退出后的独立备份任务、运行期间每隔 N 小时/天的周期定时器、每日固定时间备份。应用进程关闭期间不产生备份，也不删除旧备份。
  - 若当前运行环境没有可用的 `ctx.on("session/event")` 能力，`settings.answerEvent` 明确报告不可用及原因，保留启动补备；不会用退出事件冒充回答完成，也不会仅凭一次文件稳定读取宣称模型回答完成。
- **默认开启与升级迁移**：
  - 没有历史设置的新安装：总开关、回答完成后备份、下次启动补备默认开启；清理范围默认 B；默认保留 baseline 3 份、emergency 2 份，manual/pre-restore 在 A/B 下不参与清理（为 null）。
  - 已有 `config.json`：读取旧 `baseline.enabled` / `keepBaseline` / `keepEmergency` 作为初始值，不自动改写旧配置；明确关闭（`baseline.enabled:false`）继续关闭；缺失或非 `true` 也视为未开启；未开启历史自动基线的旧配置不会因新默认值被重新开启。
  - 首次在界面保存后写入 `$DSH_HOME/dshm-boot-rescue/backup-settings.json`（原子写、权限请求 0600、串行化写入），成为界面可见设置项权威来源；不写 `config.json` 或 profile config，不破坏 rescue rows-only 边界。
  - **三种状态严格区分**：配置缺失（按新安装/旧默认规则初始化）、配置损坏（`configCorrupt`，暂停自动备份与自动清理，手动备份与手动紧急备份仍可用）、用户明确关闭（`autoBackup.enabled:false`，持久保留且不再执行旧回调）。`backup-settings.json` 损坏同样 fail closed，不静默回退到旧设置继续删除。
- **设置接口**：`GET/PUT /dshm-boot-rescue/backup/api/settings`；复用回环地址、Host/Origin、Sec-Fetch-Site、Content-Type 和请求体大小校验；字段严格白名单 `autoBackup.{enabled,afterAnswer,startupCatchup}` 与 `cleanup.{scope,keep}`，拒绝任意路径和未开放字段（backupDir/minFreeBytes 等不能通过前端修改）；任务运行中（备份/恢复/校验/预览）返回 409 `BACKUP_SETTINGS_BUSY`；保存使旧的启动延迟、静默等待与待执行回调 epoch 失效；只有落盘与运行时应用都成功才报告已生效；保存成功后前端重新读取 Host 权威状态。
- **保留份数校验**：只接受整数 1-100（`AUTO_KEEP_MAX`）；拒绝 0、负数、小数、字符串、null（必需类型）和超限值。C 范围要求 manual 与 pre-restore 也提供有效正整数，且 `confirmScopeC === true`（Host 独立校验，未确认返回 409 `SCOPE_C_CONFIRM_REQUIRED`）。
- **清理策略 A/B/C**：
  - A：只清理旧自动基线（baseline）；emergency、手动备份、恢复前快照不参与自动删除。
  - B：自动基线（baseline）与 emergency（紧急备份）分别按类型保留最新 N 份；manual 与 pre-restore 永不参与自动删除。
  - C：manual、baseline、emergency、pre-restore 四类受管理备份分别按类型保留用户设置的 N 份；不得按所有类型合计 N 份；手动备份也可能被自动删除。
  - 所有模式：保存设置/降低 N 不立即删除；只有新备份成功发布、最终路径复验通过且满足健康备份条件后才清理；只处理当前自己的 `backupDir` 中严格文件名规则（`dshm-backup-<kind>-YYYYMMDD-HHMMSS-<8位小写字母数字>.zip`）的备份及其 `.sha256` 旁文件；未识别命名规则的 ZIP 列表显示“未识别类型”且不删除；文件名后缀与 manifest 类型不一致的备份不参与清理、不作为健康基线；不递归删除目录；不触碰旧插件目录、rollback、staging、恢复目标或其他救援状态文件。
  - ZIP 删除失败时不继续删除其旁文件；ZIP 已删除但旁文件删除失败时报告为 `residual` 未完全清理；`removed`、`failed`、`residual`、`protected` 写入任务结果、持久 `state.lastCleanup` 并在界面任务卡片/设置卡片显示，不只写日志；清理失败不推翻已成功的新备份。
  - 保护最后一份已知可恢复的健康备份（基于 manifest 中所有会话 `complete===true && stable===true && !torn` 判定），不会仅按 mtime 和数量机械删除。
- **不完整会话与健康边界**：
  - 自动备份（回答完成/启动补备）`requireHealthy:true`：预检发现任意 `stable:false`、`complete:false` 或 `torn` 会话即 fail closed（`SESSION_NOT_STABLE`），不发布所谓健康基线、不清理旧备份；预检与 staging 之间会话变化仍 `SESSION_CHANGED_DURING_BACKUP`；界面显示会话仍在写入或状态未稳定。
  - 手动/紧急备份可以保留不完整快照，但任务结果 `healthy:false`、列出 `incompleteSessions`、界面明确警告部分会话可能不可恢复，且不得据此清理上一份健康基线或 emergency。
  - `complete:true` 只代表会话日志结构可恢复，不代表模型回答完整；文件静默窗口只降低中间快照概率，不是模型回答完成的证明。
- **触发来源审计**：`user-manual`、`user-emergency-normal`、`user-emergency-failure-page`、`restore-pre-snapshot` 保留；自动来源仅为 `answer-complete` 与 `startup-catchup`；历史 `startup-baseline`、`host-loader-failure` 仅保留在旧记录兼容映射中，不再作为当前自动调度来源。来源写入 `state.backupOrigins`（有界 50 条），历史备份无来源记录时显示“历史备份，来源未记录”。
- **自动备份绝不产生 `emergency`**：Host loader `fiber.state === 3`（FAILED）与 no-fiber 条目只写入宿主失败诊断（`decision=diagnostic-only`，列出 `failedEntries`/`noFiberEntries`），不再自动创建任何备份或任务；`emergency` 只能由用户在正常页或失败页显式触发紧急备份产生；手动紧急备份和恢复前 `pre-restore` 快照也绝不冒充健康基线。
- **空备份必须失败**：没有任何会话、工作区文件、附件或用户插件 payload 时，四类备份一律以 `BACKUP_EMPTY` 失败（不发布文件/旁文件、不清理旧备份、不留下 `.writing`）；`workspace.json`、`plugin-inventory.json`、manifest 本身不算有效内容。文件名后缀、`manifest.kind`、`manifest.backupAction`、`manifest.source.triggerSource`、列表/预览展示、清理范围与健康基线判断全部来自 `format.js` 的同一 `BACKUP_DECISIONS` 判定；错误组合被 manifest 校验与内部调用拒绝。
- **恢复前安全快照（pre-restore）**：恢复执行前 best-effort 创建 `pre-restore` 备份（含当前目标有效的会话/工作区文件/附件/用户插件 payload 与故障证据）；目标为全新空实例时明确记录“未创建（没有可备份内容）”且不阻塞恢复；非空快照创建失败时以 `RESTORE_PRE_SNAPSHOT_FAILED` 中止恢复，目标尚未写入；结果/报告/状态包含 `preRestoreBackup`，不参与默认 A/B 自动删除。
- **故障证据进入备份与恢复**：紧急页从实际下发的启动图（`index.html`）与 `clientModules.graph()` 对比识别“内置/必需客户端条目被重定向到第三方插件 bundle”与“原始插件行被移除”，并合并失败页派生提示（仅有限 token，不发送整页/聊天内容）、Host loader 失败条目与救援异常；这些证据写入 manifest `faultEvidence`，恢复预览与执行时由 Host 重新计算风险列表与 `riskToken`（绑定备份 SHA、插件 id/名称/版本/风险类别/来源/证据/建议）。正常插件在正常启动图中不会被标记；恢复结果继续保留风险插件列表与“保持停用并建议卸载”的建议，插件仍全部默认关闭，不自动卸载/删除/启用。
- **任务锁与停用互斥**：紧急备份完成、失败或异常退出后释放任务槽；`/dshm-boot-rescue/disable` 与失败页 `/restore` 在备份/恢复任务运行中返回 409（`code=job-busy`，携带真实 `job` 信息），写入 rows 前通过共享写入门禁与任务启动互斥；任务结束后可正常停用并回读核对 `rowsPath/rowsSha256`；页面刷新/重开/回调丢失时从 Host 权威任务状态恢复或释放前端残留“任务运行中”，不再永久误报占用。
- **自动备份小气泡与四类后缀说明**：正常页在“备份/恢复”标签旁提供独立“自动备份”小气泡入口（非标签页，五标签结构不变），集中展示自动备份开关、两项触发来源、清理范围/保留份数、C 范围确认与来源诊断；正常态可编辑、紧急态只读；备份/恢复界面直接解释 `baseline`/`emergency`/`manual`/`pre-restore` 四类后缀与 A/B/C 清理范围，保存设置或降低保留份数不会立即删除旧备份。
- 公开 `POST /backup/api/backup` 只创建手动备份：缺省 kind 视为 `manual`，`kind:"baseline"` 或任何非 manual 值返回 `BACKUP_KIND_NOT_ALLOWED`（400），且必须 `confirm:true`；`POST /backup/api/emergency` 只接受 `origin: "normal" | "failure-page"`，其他值返回 `INVALID_ORIGIN`（400）。

### 救援与回滚

- 救援入口只处理用户明确选择的第三方疑似故障行；
- 严格 rows-only：只写 `<profile>/.dshm-plugin-rows.yml`；结构无法解析时 fail closed；
- 需要可确认的 profile 和本机回环写权限；
- 写入前快照、写后回读校验，外部并发修改拒绝；
- **救援标记分状态处理**：只有“本插件精确标记 + 下一行 id 完全匹配 + 第三行严格
  `disabled: true` + 无额外缩进字段”的块才计为**活跃救援停用**；`disabled: false` 的精确块
  只显示“已重新启用，残留救援标记”，不计入活跃停用；id 不匹配、缺行、非法值或额外字段
  一律为异常块并保持只读。
- **重复标记全量 fail closed**：同一非空 id 只要出现多份标记（active+active、
  active+legacy、有效块+异常块、两个异常块等），该 id 的全部 active/legacy 都移除并作为异常
  报告；恢复/清理不得删除或改写该 id 的任何行。`renderDisableRows` 纯函数也会对请求 id 去重，
  重复输入只生成一个精确块。
- **异常边界与只读保护**：空 marker id、同 id 两个异常块、重复的保护 id 均按异常处理并保持
  文件字节不变；空 id 异常同样计入状态、统一入口提示与诊断，不会因 id 为空被前端丢弃；
  `/disable` 请求命中任何标记异常 id 时返回 409 `rescue-marker-anomaly`，不进入写入。
- **恢复与清理语义不同**：活跃块恢复时删除精确三行块；`disabled: false` 遗留块只移除本插件
  标记注释，保留 id 和 `disabled: false`，不得伪报为“恢复启用”，单独计入 `cleanedMarkers`；
  异常块不自动删除或改写。
- **再次停用复用遗留块**：对精确 `disabled: false` 遗留块再次选择停用时，原子改为
  `disabled: true` 并保留唯一标记，不追加重复 id/标记；活跃块仍归入 already。
- **恢复入口统一**：救援列表不再提供行内“恢复”按钮；底部统一入口按实际数量显示
  “恢复救援停用项（N）”“清理遗留救援标记（N）”或两类同时显示，第一次点击只准备，
  5 秒内第二次点击才提交，超时失效。恢复/清理成功后以 Host 重新读取的权威 state 为准。
  `restored` 与 `cleanedMarkers` 都为空时明确显示“没有实际变更”，不显示恢复成功。
- 回滚只删除或清理本插件精确标记块，不自动卸载插件或删除用户数据；
- 不增加自动恢复、自动救援写入或启动时自动执行恢复。

## 安装

```text
github:huangshou1/dshm-boot-rescue-plugin#main
```

`#main` 安装的是远端 `main` **当前内容**，不是本 r19.14 候选 ZIP 的可复现 pin，也不保证与本 ZIP 逐字节一致。`main` 会移动，不是 stable 通道。

> **远端状态审验记录**：
> - 2026-12-10 用户提供的最后确认值为 r19.1（`3243fadaabf74c050087b162a368f02a43d70631`）；
> - 2026-12-11 已完成 r19.3 文档修订上传，文档修订提交为
>   `f1c2a50dc2880a15706ee972c3cc819a3e612044`；其后的安装说明更新不改变代码。
> - 2026-12-11 已完成 r19.5 源码上传，源码提交为
>   `0c67b75e91271d1b0aa3c3927f0635e6ca76faf7`；随后文档状态同步提交在该提交之后。
> - 2026-12-14 的 r19.6 第五次修订、2026-12-15 的 r19.7/r19.8/r19.9 与 2026-12-16 的 r19.10/r19.11、2026-12-17 的 r19.12 修订**均尚未上传 GitHub**；远端 `main` 不包含 r19.6/r19.7/r19.8/r19.9/r19.10/r19.11/r19.12 修改。
> - 2026-12-17 已完成 r19.13 源码上传，源码提交为
>   `0f06989bb9fdb477079f089a1e5b9bd8e1b7edc7`；随后文档状态同步提交为 `ec4b782b1f15f3d0a07ed4b5b48171b7beb3fc0d`。
> - 2026-12-19 已完成 r19.14 源码上传，源码提交为
>   `71973210157e7a93a8c46140c8ffa1ba89aa0033`；随后文档状态同步提交在该提交之后。

- `#main` 会继续移动；安装前必须通过仓库页面或 `git ls-remote` 核对实际完整 commit。
- r19.5、r19.13 与 r19.14 源码已上传，但 **r19.5/r19.13/r19.14 完整 ZIP 未上传、未作为 GitHub Release 发布**；
  r19.6/r19.7/r19.8/r19.9/r19.10/r19.11/r19.12 源码与完整 ZIP 均未上传，未创建 tag/Release；ZIP 仍作为独立交付制品，源码提交不等于 Release。
- 可复现安装应固定实际完整 commit；不要根据 ZIP 文件名猜测 commit，也不要把历史 r19.1 快照当作当前值。

## 界面与入口

### 正常态入口

- 正常态通常有 **DSHM 侧边栏“安全中心”** 和 **浮动气泡** 两个入口，两者打开同一套五标签页面板。
- 侧边栏入口受页面是否为健康页、Host `/health` 是否通过、侧边栏 DOM 是否可挂载等条件限制；任一条件不满足时不保证注入。
- 浮动气泡默认显示、可拖动；隐藏气泡只影响入口显示，不影响自动备份、异常检测或救援触发。侧边栏可用时仍可完成完整手动操作。

### 紧急态入口

- 只有 **DSHM 已渲染可注入的插件启动失败页**，并且本插件注入链仍可用时，才显示紧急救援界面。
- 不得仅凭“Host 进程仍存活”推断失败页或救援入口一定存在。
- 不承诺 Host 级崩溃、无页面、半砖或注入链失效时仍可进入救援；这些场景仍需外部恢复手段。

五个标签页：

- **救援**：正常态只显示状态说明；不显示停用操作；存在活跃救援停用或 `disabled:false` 遗留标记时，显示对应的恢复/清理入口（状态可写且无任务冲突时才可点击）。真实紧急态默认进入本页，保留完整救援操作；行内恢复按钮已移除，统一使用底部入口；详细救援说明只自动展开一次。
- **备份/恢复**：手动备份、紧急备份、校验、预览、恢复、最近一次恢复结果。
- **状态/诊断**：完整运行摘要和诊断；正常态默认进入本页。
- **备份/恢复内的自动备份与清理卡片**：不新增第六个标签页；在现有“备份/恢复”标签中增加“自动备份与清理”卡片（总开关、回答完成后备份、下次启动补备、清理范围 A/B/C、四类保留份数、保存按钮与权威状态反馈）；不显示运行周期间隔或每日定时设置。正常态可编辑；紧急救援态设置只读，不影响紧急备份和救援入口。保存成功后重新读取 Host 权威状态；降低保留份数不会立即删除文件的提示固定显示。
- **使用说明**：通过气泡点开的面板显示**简洁版**使用说明（保留最常用步骤并提示自动备份与清理卡片的关键约束）；从 DSHM 侧边栏“安全中心”打开的面板显示**详细版**使用说明（含自动备份、迁移、清理策略 A/B/C 与不完整会话边界）；两者默认折叠。紧急救援状态下进入的说明保持原救援版，不在本页重复长文。
- **气泡设置**：显示/隐藏、文字、颜色、图片、大小、预览、恢复默认外观。

每次只渲染当前标签页的主体内容；全局状态提示和任务进度卡片位于标签内容之外，切换标签仍可见。切换标签不会提交任务、重置任务状态或中断轮询。

### 气泡外观

- **颜色**：背景色和文字色分别提供一排预设色块，当前色块有蓝色边框并设置 `aria-pressed`；每组还有一个 `#RRGGBB` 文本输入框。点击色块或输入合法颜色会立即更新预览和真实气泡；非法输入会显示明确错误，不改变原有有效颜色。客户端不再依赖原生 `input[type=color]`。
- **图片**：通过“上传图片”按钮和标准 file input 选择本机 PNG、JPEG、WebP 或 GIF；使用 `FileReader` 在当前页面内读取，单张不超过 2 MiB。读取完成后还会用 `Image` 实际解码校验：MIME 伪造、内容损坏或尺寸无效的图片会被拒绝并保留此前有效图片。图片以受限 data URL 保存到插件私有外观文件，不上传外部网络，仅写入本机同源 Host，不进入会话、工作区或备份包。图片按等比 `contain` 显示，不裁剪、不拉伸；图片模式为透明、无边框、无圆角、无内边距、无阴影，不叠加气泡文字，原文字继续作为无障碍名称和 `title`。读取期间显示“正在读取图片……”；清除图片或恢复默认外观会使在途读取/解码失效，可随时恢复文字气泡。
- **大小**：50%～200%，默认 100%；滑块调整整个气泡的实际盒子尺寸（不是用 `transform` 缩放），因此可点击区域与视觉大小一致。

颜色、文字、图片、大小和显示状态保存在本机 Host 的插件私有外观文件
`$DSH_HOME/dshm-boot-rescue/bubble-ui.json`，仅通过同源 Host 读写，不上传外部网络；
页面重载、清理后台和 DSHM 冷重启后仍会恢复。
外观文件缺失、损坏或字段非法时只回退默认外观并记录不含图片内容的日志，不会暂停自动备份、
异常检测或救援。保存失败时界面会明确显示“本页已生效，但保存失败，重启后可能恢复”。
初始 `GET` 返回前只修改部分字段时，按字段合并：用户改过的字段保留本页值，未修改字段采用
Host 已保存值；首次 `PUT` 会等待本次 `GET` 完成，避免用默认背景/大小覆盖未修改设置。
如果初始 `GET /ui-prefs` 失败，不会用默认快照覆盖 Host 已有设置；本页修改可能暂时生效，
但不能视为已经持久化。界面会显示保存失败；当前页面**不会自动重新发起初始 GET**，
用户应刷新页面后重试。本轮未实现自动重试。
持久化图片解码期间修改文字、颜色、大小或隐藏状态不会取消图片；保存时会保留待解码图片
元数据而不是写入 `image:null`，清除、换图或恢复默认才使旧图片解码失效。
图片模式的“效果预览”与真实气泡使用同一计算尺寸 `round(48 × scale)`；图片模式显式将
`min-width`/`min-height` 置 0，文字模式再恢复文字预览所需最小值。
隐藏气泡只影响显示，不会关闭自动备份、异常检测、救援触发或任何安全功能；侧边栏可用时仍可完成全部手动操作。若侧边栏暂不可用且气泡已隐藏，不会额外保留浮动兜底入口。

### 两态差异

- **正常状态**：默认进入“状态/诊断”；“救援”页不显示停用操作；仅存在历史救援写入时保留必要回滚清理入口（状态可写且无任务冲突时才可点击）。
- **紧急救援状态**：默认进入“救援”；保留原有状态/诊断与诊断信息，按原有条件显示停用、紧急备份、备份恢复和状态/诊断入口。详细救援说明首次进入自动展开一次；用户收起后，刷新、任务进度更新等重渲染不会再次展开；关闭面板后再次进入可重新默认展开。

### 失败页紧急卡片

- “建议先备份，再执行救援”卡片**只保留“紧急备份”一个按钮**；不再提供“备份与恢复”“状态 / 诊断”按钮或对应点击分支。
- 紧急备份仍保留两次点击确认、任务进度、成功/失败反馈，来源固定为
  `user-emergency-failure-page`，不会退化为 `user-manual`。
- 安全中心五标签页、全局状态和任务卡片仍保留；备份/恢复与诊断在正常启动后从安全中心进入。

## 测试状态

### r19.14 修订说明（修订方本机回归；外部独立审验已通过；真机验收尚未执行）

- **自动备份语义与空备份**：自动备份仅允许回答完整结束（`turn/end completed`）与合法启动补备两个来源，且只生成 `baseline`；Host loader `fiber.state=3` 与 no-fiber 仅写失败诊断（`diagnostic-only`），不再自动触发任何备份或 `emergency`；待补备标记改为可追溯到真实 `turn/end completed` 事件的结构化证据，旧布尔/不可证明标记忽略并清除，初始化不写标记，恢复后首次冷启动抑制补备一次；四类备份（`baseline`/`emergency`/`manual`/`pre-restore`）由 `format.js` 统一判定文件名、manifest、来源、展示、清理与健康基线；无有效内容一律 `BACKUP_EMPTY`，不发布空备份、不清理旧备份。
- **故障证据、pre-restore 与任务锁**：紧急页对比实际下发启动图与 `clientModules.graph()`，识别“内置/必需客户端条目被重定向到第三方插件 bundle”与“原始插件行被移除”，合并失败页有限派生 token、loader 失败与救援异常写入 manifest `faultEvidence`；恢复预览/执行重算风险列表与 `riskToken`（绑定备份 SHA、插件 id/名称/版本/类别/来源/证据/建议），正常插件不误标，风险插件仍全部默认关闭且保留“保持停用并建议卸载”；恢复前 best-effort 创建 `pre-restore` 快照，空目标跳过记录，非空失败 `RESTORE_PRE_SNAPSHOT_FAILED` 中止且目标未写；`/disable` 与失败页 `/restore` 在备份/恢复运行中返回 409 与真实 `job`，结束后回读核对 `rowsPath/rowsSha256/verified`，前端按 Host 权威状态恢复或释放残留占用。
- **自动备份小气泡与四类后缀说明**：正常页在“备份/恢复”标签旁新增独立“自动备份”小气泡（非标签页，五标签结构不变），集中展示自动备份/清理设置与来源诊断，紧急态只读；备份/恢复界面直接解释四类后缀与 A/B/C 清理范围；保存设置或降低保留份数不会立即删除旧备份。
- **外部独立审验**：2026-12-19 用户确认 r19.14 通过外部独立审验；审验方未在本仓库提供逐项明细，本文不扩写其数字，也不将其等同于真机验收。下方“修订方本机自测”的失败/未完成记录按实际保留，不因外部审验通过而改写为通过。
- **真实 Chromium 复验**：见下方“修订方本机自测”与交付说明（r19.9 4/4、r19.10 5/5、r19.11 1/1；dom-mount 全量因 UML 会话死亡未完成，已单独实测 17/36 项通过，其余未取得结果；不将未执行/失败项写成通过）。

### r19.13 修订说明（修订方本机回归；外部独立审验已通过；真机验收尚未执行）

- **缺陷**：真实 Chromium `dom-mount` 用例 `normal panel: summary, no rescue area, manual backup and bubble settings` 在气泡入口打开“使用说明”时，断言 `/紧急备份不等于健康基线/` 失败；原因是 `renderCompactHelp()` 精简说明缺少该警示，而 `renderFullHelp()` 已包含。
- **修复**：仅在 `lib/client.js` 的 `renderCompactHelp()` 精简步骤列表中新增独立条目“紧急备份不等于健康基线。”，位于“紧急备份”步骤之后；该文本由气泡入口真实 DOM 渲染。`renderFullHelp()` 现有普通版与紧急救援版警示保持不变（两版“重要提醒”均保留“紧急备份不等于健康基线。”；紧急版“怎么做紧急备份”仍保留“紧急备份包含明文内容，不会标记为健康基线。”），紧急救援说明未被削弱。
- **最小差异**：SemVer（r19.12 安全整数边界/MAX_LENGTH/预发布极端行为/插件风险分类）、r19.11 嵌套启用来源/上游 applyPatches 合成/最终复验回滚、恢复/回滚、自动备份与清理、标题缓存、插件 payload/风险令牌/跨版本文案均未改动；`lib/client.js` 仅新增该精简说明条目；DOM 契约测试 r19.7 用例补充 compact 与 full 两处警示断言（不删除、不放宽原断言）；版本/身份/文档同步 1.4.4/r19.13。
- **外部独立审验**：2026-12-17 用户确认 r19.13 通过外部独立审验；审验方未在本仓库提供逐项明细，本文不扩写其数字，也不将其等同于真机验收。下方“修订方本机自测”的失败/未完成记录按实际保留，不因外部审验通过而改写为通过。
- **真实 Chromium 复验**：见下方“修订方本机自测”与交付说明（实际运行环境、通过/失败/SKIP 逐项列出；不将 SKIP、失败或环境受限项写成通过）。

### r19.12 修订说明（修订方本机，尚未外部独立审验）

- **仅 SemVer 安全整数边界修复**：本轮只修改 SemVer 数值边界，不新增功能、不重写 r19.11 的嵌套启用来源/上游 `applyPatches` 合成/最终复验回滚实现，也不改变自动备份、清理、标题缓存、插件 payload、风险证据、界面与跨版本契约。
- **版本 / 范围核心字段**：`parseSemverVersion()` 与 `parseSemverPartial()` 使用同一 `parseSemverCoreNumber()` 契约：major/minor/patch 必须是非负整数且 `Number.isSafeInteger(value)` 为真且 `<= 9007199254740991`；`9007199254740992.0.0`、更大主版本、超安全 minor/patch、`Infinity`/`NaN` 版本均不得当合法 SemVer，`evaluateSemverRange` 返回 `ok:false, compatible:false`，`versionSatisfies` 返回 false。`9007199254740991.0.0` 对 `*` 与上游 7.8.6 一致为 true。
- **范围展开 +1**：`^`、`~`、`~>`、x 范围、比较运算符和连字符范围中所有 major/minor/patch 加一均改用 `semverNextCoreNumber()`；9007199254740991 再 +1 非法，不生成 Infinity/超安全比较边界。例：`^9007199254740991.0.0`、`~9007199254740991`、`9007199254740991.x`、`9007199254740991.0.0 - 9007199254740991.0.9007199254740991` 为非法范围（`ok:false`）；`~9007199254740991.0.0`、`~9007199254740991.0.9007199254740991`、`9007199254740991.0.x`、`9007199254740991.0.0 - 9007199254740991.0.0` 与上游一致为合法范围（当前版本不满足时为 `ok:true, compatible:false`）。
- **用户明确案例**：`engines.dsh=<=999999999999999999999.0.0` 时 `versionSatisfies("0.3.0-rc.2", range)` 为 false，预览 `riskyCount` 包含该插件且类别为 `engine-metadata-invalid`；`>=9007199254740991.0.0`、`~9007199254740991.0.0`、精确 `9007199254740991.0.0` 等合法但当前不满足的范围进入 `engine-incompatible`；正常插件、`*`、`<=9007199254740991.0.0` 与 `workspace:^` peer 不被误报。
- **既有规则保留**：`engines.dsh` 优先、`@deepseek-ai/dsh`/`@deepseek-ai/dsh-*` peers、仅 peer 支持 `workspace:^/~/*`、`includePrerelease:true` 不变；单独 `^`/`~`/`~>` 仍非法；空 `||` 分支仍按上游解析为 `*`；任一非空分支非法仍整体非法；`^0.0.2`、`1.2.x`、`24.x`、复合 AND、`||`、连字符、预发布下界、build metadata 行为不回退。
- **预发布数字标识极端行为**：保持 r19.11 的实现与上游 7.8.6 一致，不把“核心字段安全整数”规则误套到预发布数字标识；例如 `1.0.0-9007199254740992` 与 `1.0.0-9007199254740993` 按上游 Number 舍入比较相等，`1.0.0-9007199254740990` 与 `...991` 按数值有序。同时按上游 7.8.6 差分补齐 `MAX_LENGTH=256` 长度边界：直接版本（trim 前）超 256 字符、完整比较器（含 `^`/`~`/`~>`/`>=`/连字符完整端点）的版本部分超 256 字符均非法；Range 解析前剥离 build metadata；x 范围後附 prerelease 的行为保持 r19.11 既有契约不变。测试直接与 7.8.6 差分确认。
- **与 r19.11 差分的范围**：新增 `test/node/r19.12-semver-safe-integer.test.mjs`（4 项）：版本边界、范围/递增边界、扩展差分矩阵（53 版本 × 167 范围 = **8851 组合**，含旧 3024 组合与数值边界/预发布极端标识）以及插件风险集成；保留并复跑 r19.11 9 项、r19.10 9 项、r19.9 10 项、r19.8 12 项 Node 回归与 DOM 契约。完整 Node/Chromium 测试源码随 `full-audit/` 交付（并另附测试源码 ZIP，便于独立复核）。
- **Chromium**：保留 r19.9 3 项、r19.10 5 项、r19.11 1 项真实 Chromium 测试源码；本机仍无 `CHROMIUM_BIN`，实际执行全部 SKIP、未生成截图、未宣称通过。**真实 Chromium、Node 24 与真机验收均未执行。**

### r19.11 修订说明（修订方本机，尚未外部独立审验）

- **嵌套启用来源**：不再只模拟顶层与 insert 直接子项。解析器按上游 YAML/patch 结构递归读取 `insert`、`config` 任意嵌套与预设 `config.plugins`；从目标 profile 的 `dsh.profile.bundles` 依次加载 bundle patch（`dsh.bundle.patch`，缺失/不可读按 loader 跳过该 bundle；bundle 结构非法或可读 patch 无法解析时 fail closed），再叠加 `profile/cordis.patch.yml`、`.dshm-plugin-rows.yml`（下一次组合语义）与 `$DSH_HOME/cordis.patch.yml`。模拟上游 `applyPatches` 的 mount/insert/override：`group:true` 的 `config` 子行、非 group 预设的 `config.plugins` 子行都会递归进入有效树；覆盖 `group:true` 的 `config` 会先移除旧子行再挂载新子行；向既有 group insert 会追加子行；`disabled` 覆盖、`name` 不匹配跳过、同 id 后写 last-wins 均按上游语义处理。已被 config 替换移除的旧子行与后续对旧 id 的 override 不再误伤；无关嵌套、注释、`disabled:true` 不误伤；动态 `disabled`/`config`/`group`、损坏文件或无法证明最终状态时 fail closed。预览、执行前与最终复验共用同一分析器。
- **最终复验与回滚**：恢复过程中（最终复验前）外部写入嵌套启用 rows/profile patch 时，最终复验按 `RESTORE_VERIFY_FAILED` 拒绝并走既有回滚；插件文件、profile/package.json、会话/标题缓存、workspace.json、staging 均恢复/清理，而外部 rows/patch 字节保持原样，不由回滚擅自删除或改写。
- **SemVer 7.8.6**：单独 `^`、`~`、`~>`（含仅尾部空格）按上游 7.8.6 判为无效范围/元数据风险，不再当作通配；`||`、`1.2.3 ||`、`|| 1.2.3` 按上游解析为 `*`（合法且当前版本满足），`1.2.3 || bad`、`bad ||`、`|| bad`、`|||` 仍整体无效；保留 `^0.0.x`、`~` 下界预发布、build 忽略、连字符范围等行为。测试直接以精确 vendored node-semver 7.8.6 对 36 个版本 × 84 个范围（3024 组合）做差分。
- **Chromium 断言**：修正 r19.10 真实 Chromium 冲突用例过窄的文案正则，覆盖“当前预览不允许恢复”，同时保留冲突文本、禁用恢复按钮与零 POST/ Host 拒绝断言；新增 r19.11 嵌套 group/config.plugins 冲突预览用例（截图前 scrollIntoView + 可见性断言）。本机仍无 `CHROMIUM_BIN`，真实 Chromium 测试全部 SKIP、未生成真实截图，不宣称通过。
- **测试**：新增 `test/node/r19.11-nested-enable-semver.test.mjs`（9 项：嵌套 group、嵌套预设 config.plugins、多层/替换/insert/disabled/name mismatch/last-wins/动态 disabled、旧子行移除与合法配置不误伤、真实上游 core bundle patch fixtures、既有 bundle group/preset、预览后修改 bundle、风险插件 + 正确 riskToken、最终复验前注入与完整回滚且外部变更保留、SemVer 7.8.6 差分与风险分类）；新增 `test/browser/r19.11-ui.chromium.test.mjs`；保留并复跑 r19.10 9 项、r19.9 10 项、r19.8 12 项 Node 回归与 DOM 契约。**真实 Chromium、Node 24 与真机验收均未执行。**

### r19.10 修订说明（修订方本机，尚未外部独立审验）

- **启用行冲突**：预览与执行前都检查目标全部实际启用来源：`profile/package.json` 的 `dsh.profile.bundles`、`.dshm-plugin-rows.yml` 按 rows/patch 语义解析后的有效启用项（含 `insert` 嵌套条目、`disabled` 覆盖、last-wins）、`profile/cordis.patch.yml` 与 `$DSH_HOME/cordis.patch.yml`。任何可能启用待恢复包（顶层插件、依赖包或其 patch 行 id/name）的有效配置都按冲突拒绝，要求先清理并重新预览；不删除用户既有配置。无关插件、注释、`disabled:true`、移除行不误判；rows 文件损坏/无法解析/未知字段流式括号不闭合时 fail closed。
- **默认关闭复验**：保留“只登记 dependencies/node_modules、不加入 bundles、不新增启用行”；`allRestoredPluginsDefaultOff` 在预览中为 `false` 且 `defaultOffPlanned:true`（不硬编码），只有恢复后最终路径回读 + 目标 bundles/rows/profile patch/home patch 有效启用状态复验全部通过才为 `true`；任何失败抛错并走既有完整回滚。`installedPackages[].enabled` 与结果页“已默认关闭”文案基于同一实际检查；风险插件同样受启用行约束，不能借风险确认绕过默认关闭。
- **预览指纹绑定**：`targetFingerprint` 新增 profile/package.json、rows、profile/home patch 的存在/可读/SHA-256，以及当前救援插件文件集/package.json 身份/bundles 启用状态与 DSH 核心身份。预览后移除救援插件 bundle、修改无关字段/格式、修改 rows、新增同名依赖/bundle/安装路径均在 staging 解压/目录创建/目标写入前拒绝（`RESTORE_PREVIEW_STALE`）。恢复后再次核对救援插件文件/身份/启用状态、核心组件、rows/patches 与 profile 既有字段/依赖未被改动；旧备份不会覆盖救援插件或核心。
- **SemVer 兼容**：不再用旧的简化 `versionSatisfies()`；新增与上游 node-semver `semver.satisfies(runtimeVersion, range, {includePrerelease:true})` 对齐的自有实现：精确/比较运算符、`^`（含 `^0.0.x` 上限）、`~`/`~>`、x/X/* 与部分版本、空格 AND、`||`、连字符范围、预发布版本/范围。`engines.dsh` 存在时只按它判断；否则按上游检查 `@deepseek-ai/dsh` 与 `@deepseek-ai/dsh-*` peerDependencies（仅 peer 支持 `workspace:^`/`workspace:~`/`workspace:*` 指当前运行时）。无效/空范围、无法解析的版本、非字符串声明与未知运行时按 `engine-metadata-invalid` 进入风险；合法范围不满足按 `engine-incompatible`；正常无要求插件不进入风险列表。
- **跨版本文案**：`CROSS_VERSION_RISK_ITEMS` 的 `no-plugin-restore` 更名 `plugin-restore-limits`，删除“本工具不恢复插件程序”错误陈述；Host 与客户端兜底统一为“仅当备份内含实际插件 payload 且校验可用时才恢复用户插件安装文件，且所有恢复插件默认关闭；旧备份只有清单时不安装；插件外部配置与凭据不恢复；恢复成功不代表插件兼容性或安全验收通过”。同步更新 `restore.js` 顶部注释、README/DESIGN/MIGRATION 与 DOM/Chromium 测试。
- **测试**：新增 `test/node/r19.10-plugin-default-off-preview.test.mjs`（启用行/insert/profile patch 冲突、损坏 rows、预览指纹失效、新增依赖/bundle/路径、正常保留救援与核心、SemVer 对齐及引擎风险、跨版本文案）与 DOM 文案测试；新增 `test/browser/r19.10-ui.chromium.test.mjs`（含截图滚动/可见性断言与冲突/跨版本预览），并修正 r19.9 Chromium 截图时序。**本机仍无 Node 24 与 CHROMIUM_BIN：真实 Chromium 测试全部 SKIP、未生成真实截图，Node 24 未执行；真实 DSHM/ArkWeb/真机未验证。**

### r19.9 修订说明（修订方本机，尚未外部独立审验）

- 会话标题：只读核对当前核心 0.3.0-rc.2+dshm.40 源码，标题唯一权威来源是会话日志 `session/title` 事件（last-wins），侧边栏冷列表依赖 `session_projcache` 持久投影缓存（`$DSH_HOME/storages/session_projcache/sessions/<id>.json`，`{version:7, record:{identity,rows:{title:{ver:1,seq,val}}}}`）；恢复事务内按上游规则重建标题缓存并回读复验，失败回滚不留下半套索引；真正无标题保持上游“未命名”，不伪造；
- 用户插件恢复：新备份收集 profile/node_modules 用户插件及其平铺依赖的实际文件（排除 @deepseek-ai/* 与当前救援插件），写入 `contents.pluginPayloads` 并进入 expectedPayloadHashes/完整校验/恢复预览绑定/最终复验；恢复只登记 dependencies 与 node_modules，不加入 `dsh.profile.bundles`、不新增启用行，冷重启前即默认关闭；旧备份无 payload 时明确显示“缺少插件文件，未恢复安装”；
- 风险插件：按明确证据识别加载失败（loader fiber.state=3、既有 Host 失败扫描/救援异常）、payload 不可用/异常、版本/平台/Node/DSH 不兼容、重复行 id、依赖缺失；预览最显著位置显示红色高危横幅和完整证据/建议；无证据插件不列入；存在风险时需独立 `confirmRiskyPlugins:true` 与绑定预览/风险/backup SHA 的 `riskToken`，Host 在路由与执行前重新核对，确认失效重新预览；恢复完成页继续保留风险列表，不自动卸载/删除/启用；
- 修正上一轮两份测试：`r19.9-ui.chromium.test.mjs` 在 C 未确认错误后重新选择 C、触发 change、重填份数并断言确认框实际可见；持续写入 Node 夹具初始追加次数可配置（默认 20 次）并加单测超时与 finally 清理；
- 版本升级为 1.4.0，`npm pack` 包名为 `dshm-boot-rescue-1.4.0.tgz`；新增 Node/DOM 回归与真实 Chromium 测试源码（本机无 Chromium/Node 24，未执行真实 Chromium、未生成截图，详见交付说明）。

### r19.8 修订说明（修订方本机，尚未外部独立审验）

- 阻断缺陷一：会话读取/解析失败、`strictErrors`、`absent`、零会话、torn、持续写入稳定快照失败统一进入健康判定；`requireHealthy:true` 在发布与清理前拒绝；手动诊断包若省略异常会话写入 `manifest.health.healthy=false`，清理/启动安全判定不得视为健康；
- 阻断缺陷二：`readBackupHealth()` 改为真实完整 ZIP 校验（ZIP 结构、必需/未预期条目、manifest 与实际内容一致、会话/附件/工作区 registry/工作区文件 payload SHA-256、plugin-inventory 一致性、整包 SHA-256 与 `.sha256` 旁文件）；清理前必须至少保留一份真实完整校验通过的健康备份，否则暂停清理；
- 阻断缺陷三：移除保存设置后对当前运行周期 `scheduleStartupCatchup()` 的调用；保存设置/修改开关/范围/份数不启动备份也不删除旧备份，待补备标记保留到下一次真实启动；
- 阻断缺陷四：设置保存开始即进入串行窗口（提升 epoch/清旧回调/`settingsSavingCount`），设置队列与任务启动使用一致 epoch；保存期间新回答事件合并暂存，保存完成后按新设置最多补一份；任务运行中继续 409；
- 前端：保存成功后以 Host 权威状态与提交目标一致为成功依据；主动关闭显示“设置已保存，自动备份已关闭”；两处任务卡片样式均补充 `.dbk-job-meta`（11px/1.5、常规字重、弱化颜色、任意换行、text-size-adjust）；
- 版本升级为 1.3.1，`npm pack` 包名为 `dshm-boot-rescue-1.3.1.tgz`；新增 Node 回归、DOM 回归与真实 Chromium 测试源码（`test/browser/r19.8-ui.chromium.test.mjs`）；Node 24、真实 Chromium 与真机验收边界见交付报告，未执行项均未宣称通过。

### r19.7 修订说明（修订方本机，尚未外部独立审验）

- 保留 r19.6 的空 marker id 异常、同 id 异常块、保护 id 重复、`/disable` 409 `rescue-marker-anomaly` 与 rows 字节不变修复；
- 新增自动备份两触发来源、下次启动补备、独立 `backup-settings.json` 与新安装默认开启/旧配置明确关闭迁移、
  A/B/C 清理矩阵、最后健康备份保护、未识别 ZIP 与旁文件残留、任务运行中 409、损坏设置 fail closed、
  旧回调失效以及不取消模型生成测试；
- 版本升级为 1.3.0，`npm pack` 包名为 `dshm-boot-rescue-1.3.0.tgz`；
- r19.7 结果仅有修订方本机（Node 22.23.5、Python 3.12.14）；**未执行 Node 24、真实 Chromium、
  外部独立桌面审验或真实 DSHM/ArkWeb/HarmonyOS 真机验收**；回答完成事件依据为已安装 DSH 核心
  `session/event` + `turn/end (reason.kind=completed)` 源码，不等同于真机验收。

### r19.6 修订说明（修订方本机，尚未外部独立审验）

- 在 r19.5 基础上补齐异常边界：空 marker id、同 id 两个异常块、保护 id 重复均 fail closed；
  `buildCatalog()` 对重复 id 异常直接输出 `actionable=false`、`rescueMarkerState="anomaly"` 与原因；
- 修复客户端把空 id 异常过滤掉的问题：状态计数、只读提示与诊断不再丢失空 marker id 异常；
- `/disable` 对命中标记异常的 id 明确返回 409 `rescue-marker-anomaly`，不写入且文件字节不变；
- 新增 Node 4 项、DOM 1 项回归测试；r19.6 结果仅有修订方本机（Node 22.23.5），
  未执行外部独立桌面审验、真实 Chromium、Node 24 或真实 DSHM 真机验收。

### r19.4 外部独立审验发现（未通过）

- 外部独立审验发现：同一 id 同时存在严格 active/legacy 块与 id 不匹配、非法 `disabled`、
  额外字段或截断的重复标记时，原实现只统计严格块，导致部分 active 仍可被恢复，
  没有做到“该 id 全部 fail closed”；
- 因此 **r19.4 未通过外部独立审验**，不得写成 r19.4 已通过；
- r19.5 修复后，重复判断会扫描全部原始标记行，任何非空 id 重复都会移除该 id 的全部
  active/legacy，并保留异常位置与原因；新增测试和结果见下方本机自测；
- 该缺陷是 r19.5 的修复对象，不是 r19.3 历史结果，也不是真机结论。

### r19.3 外部独立桌面复核（历史，不是 r19.4/r19.5 复跑）

以下结果由外部独立桌面环境审验方提供，**不是修订方本轮重新执行的结果**，也不是
DSHM 本机或真机结果：

| 项目 | 结果 |
|---|---|
| Node 24 原有核心回归 | 135/135 |
| Host `/ui-prefs` 独立测试 | 8/8 |
| 新增真实 Chromium 独立场景 | 11 组全部通过 |
| 原有真实 Chromium 核心回归 | 21/21 |
| 60,000 条目长任务 | 通过 |
| 契约检查 `check.mjs` | 167 项通过 |
| 静态检查 `check_static.py` | 115 项通过，1 项原有环境跳过 |
| Python | 108 项，0 失败、0 错误，2 项原有跳过 |
| 原始 r19.3 制品 `npm pack` | 17 个发布文件，与当时上传 ZIP 逐字节一致 |

- 上述 Node 24、Chromium、60,000 条目长任务等**不是修订方本机结果**；
- 上述结果**不等于真实 DSHM／ArkWeb／HarmonyOS 真机验收**；
- r19.3 真机文件选择器、GIF、触摸操作、大图内存和透明图片呈现仍需设备复核；
- “与上传 ZIP 逐字节一致”是**原始 r19.3 制品的历史审验结果**。r19.5/r19.6 修改了运行代码与文档，
  新 ZIP 必然不同，必须按新 ZIP 重新计算 SHA-256 和重新核对发布清单，不能沿用该结论；
- 原始 r19.3 ZIP SHA-256：`be433ed28faaf1a07d19d64d8db25546b80afb84e699d1f568ff73d52494f64b`；
- 原始桌面结果不扩写为 stable、生产可用、跨核心版本冷启动兼容性或真机通过；
- **这些结果属于 r19.3，不能写成 r19.4 的救援标记状态修复已通过外部桌面审验。**

### 修订方本机自测（r19.14 本轮实际执行）

以下为修订方本机、本轮实际执行结果，与上面的外部独立审验分开归因：

- **Node 全套 238/238**：Node **v22.23.5**（Alpine v3.23 musl 环境；`env -u NODE_OPTIONS` 启用 JIT；`TMPDIR="$PWD/.tmp-tests"`），`test/node/*.test.mjs` 共 238 项全部通过（0 失败、0 跳过、0 取消）；含 r19.14 新增：自动备份语义/空备份/待补备标记/恢复抑制 6 项、启动图故障证据与 pre-restore 4 项、失败页诊断与任务锁 3 项，及既有 r19.8–r19.12 全部回归；版本/身份断言为 1.5.0/r19.14。日志：`test-results/node-full.log`。
- **DOM 契约 60/60**（同一 Node 环境，`TMPDIR="$PWD/.tmp-tests"`）：新增小气泡开关/切标签关闭/五标签/状态与任务卡在主体外、四类后缀说明等断言；未删除/放宽原断言；日志：`test-results/dom-full.log`。
- **Python 115 项**：0 失败、0 错误、2 跳过（既有环境跳过）；`check_static.py` 结果 136 通过 / 0 失败 / 1 跳过（esprima 不可用）；日志：`test-results/python-tests.log`、`test-results/check-static.log`。
- **`check.mjs` 189 通过，0 失败**；日志：`test-results/check-mjs.log`。
- **真实 Chromium**：本机安装真实 **Chromium 149.0.7827.53**（Alpine v3.23 musl 构建，安装于临时 loop ext4 镜像；以 `--single-process --no-zygote --disable-gpu --disable-dev-shm-usage` 等在 chroot 中运行；测试由宿主 Node v22.23.5 执行，`TMPDIR=/tmp`）。结果：
  - **r19.9 4/4 通过（含 r19.14 自动备份小气泡/四类后缀说明/320px+20px 字体/截图）、r19.10 5/5 通过、r19.11 1/1 通过**；真实截图已生成并逐项核对可见性（小气泡、四类后缀说明、嵌套启用冲突、任务卡片、风险预览、恢复结果、跨版本文案；见 `full-audit/test/browser/artifacts/r19.14/` 与 `test-results/screenshots/r19.14/`）。
  - **dom-mount 全量未完成**：一次全量运行在长任务期间触发 UML 会话死亡（日志未落盘）；已分批单独实测 **17/36 项通过**：polling stops、r12 jobId、r12 poll 失败恢复、r13 timeout、r13 no-local 收养、r13 rescue/disable、r13 failure-page emergency、r14 timeout、r19.14 诊断/基线/小气泡、ui tabs 五标签与 320/360/400/480 宽度、ui task 任务卡位置、r17 跨版本预览/确认失效/同版本预览/恢复结果四支反馈、emergency UI 只读。其余 19 项（含 60k 长任务/真实生产链/launcher 拖拽与图片外观等）本轮未取得结果。因此**不得宣称真实 Chromium 全量复验通过**，也不得把未执行项写成通过。
- **`npm pack` 17 个发布文件**（`dshm-boot-rescue-1.5.0.tgz`）。

**未执行/未通过（不宣称通过）**：真实 Chromium dom-mount 全量未完成（UML 会话死亡；已单独实测 17/36 项通过，其余未取得结果）；真实 DSHM／ArkWeb／HarmonyOS 真机验收未执行；60,000 条目长任务与真实生产链本轮未在 Chromium 单独执行；外部独立桌面/真机结果不属于本轮。完整 Node 测试源码与 Chromium 测试源码随 `full-audit/`（及单独测试源码 ZIP）交付；真实 Chromium 截图保留在 `full-audit/test/browser/artifacts/r19.14/` 并复制到 `test-results/screenshots/r19.14/`。

### r17 历史验收（历史，不是 r19.3 结论）

- 用户于 **2026-12-04** 回报：r17 本次计划内其余手机和平板检验均已通过；
- 自动基线显式开启、间隔、轮换、配置损坏四项真机测试已按用户决定跳过；
- 因存在明确跳过项，**不宣称“完整真机验收全部执行”**；跳过项只有桌面行为测试覆盖，
  不具有 r17 真机验收证据；
- r17 曾于 2026-12-04 完成外部独立桌面复核（Node 24 135/135、Chromium 21/21、
  Python 108 项、`check.mjs` 167、`check_static.py` 115/1、`npm pack` 17）；
- **r17 的历史结果不得写成 r19.3 真机结果**，也不得把 r19.3 的外部桌面结果扩写为真机通过；
- 历史结果不扩写为 stable、生产可用、跨核心版本兼容性验收、非全新目标覆盖、自动恢复或
  崩溃后自动回滚能力；
- 上述桌面测试来自精简前的完整审核源码包；本仓库已精简，不包含完整测试套件与检查工具，
  不能通过克隆本仓库复跑这些测试。

## 使用

1. 安装后冷启动 DSHM；
2. 正常页从 DSHM 侧边栏“安全中心”或浮动气泡进入；两者打开同一套五标签页，气泡入口的“使用说明”是简洁版；
3. 先看“状态/诊断”标签，确认救援、备份服务、旧备份插件和当前任务状态；
4. 要留后路先做“紧急备份”（需要点两次确认）；备份会包含明文聊天和工作区内容，不会标记为健康基线；
5. 备份后先做只读“校验/预览”；恢复只对**全新实例**执行；
6. 同版本备份（`exact`）走常规恢复确认；跨版本备份（`core-mismatch`）会看到跨版本风险页：核对四项版本对照和 7 条风险，勾选“我已阅读并理解上述跨版本风险”，再点一次“再次点击确认恢复”；
7. 恢复完成或回滚未确认时必须立即冷重启；重启前不要新建会话、工作区或修改工作区文件；跨版本恢复后还要核对会话、工作区、附件和文件；
8. “备份/恢复”标签中的“最近一次恢复结果”摘要直接显示；文件路径、跳过清单和完整报告默认折叠，点“查看完整详情”展开，内容不会被截断；
9. 在“备份/恢复”标签旁的独立“自动备份”小气泡中管理自动备份与清理（小气泡不是第六个标签页，五标签结构保持不变；紧急救援状态只读）：新安装默认开启回答完成后备份和下次启动补备；可修改总开关、两个自动来源开关、清理范围 A/B/C 与各类型保留份数。切换到 C 时需勾选明确确认；保存后会重新读取 Host 权威状态；降低保留份数不会立即删除文件，只在下一次新备份成功后生效；
10. 启动失败时，只有 DSHM 已渲染可注入的失败页且本插件注入链仍可用，才显示“紧急救援状态”和自动展开的救援使用说明；不能仅凭 Host 进程存活推断入口存在。安全中心默认进入“救援”标签，可先紧急备份（备份/恢复标签），再停用疑似故障插件；救援写入后必须冷重启，并在重启后只读确认是否生效。

## 自动备份与清理使用说明

### 默认行为与升级迁移

- **新安装（无历史设置）**：自动备份总开关、回答完成后备份、下次启动补备默认开启；清理范围默认 B，自动基线保留 3 份、emergency 保留 2 份。
- **旧配置升级**：`$DSH_HOME/dshm-boot-rescue/config.json` 存在时读取旧 `baseline.enabled`、`keepBaseline`、`keepEmergency` 作为初始值，不自动改写该文件。已有明确关闭（`baseline.enabled:false`）的设置继续关闭，不会因新增默认值重新开启；旧配置未开启自动基线时也不会自动开启新触发来源。
- **保存位置**：首次在界面保存后，设置写入 `$DSH_HOME/dshm-boot-rescue/backup-settings.json`（独立 Host 私有文件，原子写、权限请求 0600、串行化写入），之后它是界面可见设置项的权威来源；不会写入 DSHM/profile 的 `config.json`，也不会修改救援 rows-only 边界。
- **配置损坏 / 用户关闭 / 配置缺失是三种不同状态**：配置文件缺失按新安装或旧默认规则初始化；`config.json` 或 `backup-settings.json` 损坏时自动备份、自动清理与自动异常抢备暂停，界面显示原因，手动备份与手动紧急备份仍可用；用户明确关闭时持久保留关闭状态，关闭后已经排队的旧回调失效。Host loader `fiber.state=3` 与 no-fiber 只写诊断、不自动触发任何备份，因此不存在“配置损坏仍自动异常抢备”的旧路径。
- **不开放的字段**：`backupDir`、最小剩余空间等高级字段不能通过该前端接口修改。

### 两个自动触发来源（不实现退出/后台/周期定时）

1. **回答完成后备份**：Host 订阅 DSH 核心 `session/event`，仅在 `turn/end` 且 `reason.kind === "completed"` 时认为一次回答完整结束；流式分片、`assistant/message`、`step/end` 或 max-tokens/aborted/error 结束都不触发。先尝试会话 durability flush，再等待会话文件在静默窗口内稳定，然后生成一次自动基线（`triggerSource:"answer-complete"`）。不暂停、不取消模型生成；备份期间又完成回答时不会并发执行，当前任务结束后最多补一份包含最新状态的备份。
2. **下次启动补备**：启动后检查上次成功健康备份后是否有会话变更，或是否存在明确的待补备标记；有未备份成果时只补跑一次（`triggerSource:"startup-catchup"`），没有变化不生成重复备份，不按错过的回答次数连续补多份。
3. **明确不实现**：退出应用时备份、进入后台时备份、应用退出后的独立备份任务、运行期间每隔 N 小时/天的周期定时器、每日固定时间备份。应用进程关闭期间不产生备份，也不删除旧备份。
4. 如果当前环境没有可用的回答完成事件能力，安全中心会明确显示“回答完成事件不可用”及原因，并保留下次启动补备；不会用退出事件冒充，也不会仅凭一次文件稳定读取宣称模型回答完成。

### 清理范围与保留份数

| 范围 | 自动删除哪些类型 | 说明 |
|---|---|---|
| A | 只清理旧自动基线（baseline） | 异常抢备、手动备份、恢复前备份不参与 |
| B（默认） | baseline 与 emergency 分别按类型保留最新 N 份 | manual、pre-restore 永不参与；默认 baseline 3、emergency 2 |
| C | manual、baseline、emergency、pre-restore 四类分别按类型保留 N 份 | 手动备份与恢复前备份也可能被自动删除；从 A/B 切换到 C 必须在界面勾选确认，Host 另需独立校验 `confirmScopeC:true` |

- 保留份数只接受 **1-100 的整数**；拒绝 0、负数、小数、非数字与超限值。C 范围必须为 manual 和 pre-restore 也设置有效正整数保留份数；不得按所有类型合计只保留 N 份。
- **保存设置或降低保留份数不会立即删除文件**；只有下一次新备份成功发布、最终路径复验通过且满足健康备份条件后才按新策略清理。
- 只处理当前自己的 `backupDir` 中严格命名规则的备份及其 `.sha256` 旁文件；未识别命名规则的 ZIP、旧插件目录、rollback、staging、恢复目标和其他救援状态文件永不删除；不递归删除目录。
- ZIP 删除失败时不删除其旁文件；旁文件残留会作为未完全清理（`failed/residual`）写入任务结果并在界面显示。清理失败不推翻已成功的新备份。
- 始终保护最后一份已知可恢复的健康备份；不会仅按 mtime 和数量机械删除。

### 不完整会话边界

- 自动备份发现 `stable:false`、`complete:false` 或 `torn` 会话时不发布健康基线、不清理旧备份；预检与 staging 之间会话变化时自动备份失败或延后，界面显示会话仍在写入或状态未稳定。
- 手动/紧急备份可以保留不完整快照，但会明确警告部分会话可能不可恢复，且不据此清理上一份健康基线或 emergency。
- `complete:true` 只代表会话日志结构可恢复，不代表模型回答完整；文件静默窗口不能作为模型回答完成的证明。

### 界面使用（气泡简洁版 / 侧边栏详细版）

- 通过**浮动气泡**点开的安全中心，“使用说明”标签显示**简洁版**（最常用操作 + 自动备份与清理的关键约束）；从 **DSHM 侧边栏“安全中心”** 打开的同一面板显示**详细版**使用说明（含迁移、清理 A/B/C 规则与不完整会话边界）。两版均默认折叠。
- 紧急救援状态下进入的面板说明保持原救援说明，不改写为普通版；自动备份与清理卡片的设置项在紧急态只读，不影响紧急备份和救援入口。
- 在“备份/恢复”标签中编辑“自动备份与清理”卡片：保存成功后客户端重新读取 Host 权威状态并显示结果；任务运行中保存按钮禁用，Host 也会返回 409。
- 保存设置（包括修改开关、清理范围或保留份数）本身不会触发 `startup-catchup`、回答完成后备份或清理；`startup-catchup` 只在真正的下一次 Host 启动流程中运行。保存进行中到达的回答完成事件会合并暂存，保存完成后最多按新设置补一份；旧回调立即失效。
- 健康备份必须来自完整扫描且通过真实 ZIP 完整校验：会话读取/解析失败、`strictErrors`、sessions 目录缺失、零会话、不完整/torn 会话都不会生成或被视为健康备份，也不会触发旧备份清理；清理始终至少保留一份真实完整校验通过的健康备份。
- 前端保存反馈：主动开启且 Host 确认匹配并满足运行条件时显示“设置已保存并生效”；主动关闭且权威状态确认关闭时显示“设置已保存，自动备份已关闭”；设置损坏/暂停或权威状态与提交目标不一致时继续显示暂停/不一致警告。

## 文档

- [设计说明](docs/DESIGN.md)
- [迁移与使用说明](docs/MIGRATION.md)
- [MIT 许可证](LICENSE)
- 本仓库为**精简仓库**：只保留安装、运行、许可与必要文档所需的文件；完整测试源码与测试工具保存在外部审核源码包中，不随本仓库发布。

## 安全限制

- 恢复写入虽已开放，但只在有效预览、全新目标、显式确认下允许；跨版本还要求备份格式可识别、会话/工作区格式明确且一致，并由服务端独立校验 `crossVersionConfirm`；
- **跨版本成功不代表冷启动后的核心兼容性已验收**；核心未知、格式不同、格式未知仍不支持，`allowVersionMismatch` 等旁路一律无效；
- 自动备份仅两个来源（回答完成/下次启动补备），不实现退出、后台、周期或每日定时；配置/设置损坏时自动任务与自动清理暂停且不回退默认开启；no-fiber 不触发自动异常抢备；
- 不承诺任意版本可恢复、不承诺跨版本一定兼容，也不宣称 stable、生产可用或“绝对安全”；
- 单会话仍整文件读入，单帧 zstd 仍完整解压，恢复端仍有整读/双份事件数组和长行内存风险；
- 恢复写入不是自动恢复，启动时不会自动执行；崩溃后自动回滚不保证。

## 备份安全

- 备份包包含**明文聊天和工作区内容**；
- 不得把真实或合成备份上传到公开仓库、对话、Issue 或 Release；
- 恢复前确认目标全新、版本级别与预览一致；失败时按报告冷重启并人工核对。

## License

MIT。见 [LICENSE](LICENSE)。
