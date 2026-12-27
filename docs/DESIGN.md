# 设计说明（r19.28／1.8.3 候选）

## 恢复模式实现（r19.28／1.8.3）

沿用 r19.25 的纯 Host 恢复模块，零第三方运行依赖。它不复制原生 ArkTS 的“Host 尚未启动时跳过 Host 启动链”能力；路由和页面仍依赖现有 `webServer` 和 `tapIndex`。恢复来源由 `DSHM_RECOVERY_DIR` 与运行时推导出的 `<dsh>/recovery` 交叉核对。

- **完整数据恢复判新**：工作区注册表的读取、JSON 解析和 schema 校验分开，单个 UTF-8 BOM 仅在解析时去除。识别 v2 直接目录记录和已核实的 DSH 0.4 v3 工作区／环境目录资源；磁盘字节仍用于摘要、备份、事务前像和回滚。只接受可完整盘点的空实例或唯一的系统默认空白工作区；路径须有独立 Host 证据。同版本旧备份的误标须以原始载荷 SHA-256 和实际格式纠正，不开放跨核心的格式旁路。
- **页面内确认与检查点展示**：恢复模式确认绑定预览动作、槽位和期限；冷重启另绑本次待重启结果。首次点击仅展开确认，明确确认才 POST。槽位取当前目录，创建原因取清单，缺失或损坏另显示失败原因。

- **只读检查点来源**：`last-good` 与 `checkpoints/slot-1..3` 只读，不轮换、不改写；可预览后向正常 `ondevice` 恢复。非空 `coreVersion` 须是安全版本名，且 `<dsh>/cores/<version>` 已安装并具备现有核心锚点；不依赖当前核心或 `state.json` 健康。保留 manifest version=1、固定六文件、大小与 SHA、拒绝符号链接和多余载荷的约束。五分钟单次预览绑定原始 manifest 和文件字节；写入前保留并核验私有前像。原有配置及 marker 事务、`skip-next-healthy.json` 和独立冷重启确认不变。
- **配置快照**：只含 `<dsh>/state.json`、profile `package.json`/`cordis.patch.yml`/`.dshm-plugin-rows.yml`/`.dsh-market/state.json`、home `cordis.patch.yml`。私有存储在 `$DSH_HOME/dshm-boot-rescue/recovery-private-*`，不属于会话、工作区或完整数据备份。原生检查点从不复制、改名、删除或重打包。
- **核心回滚**：保留 CoreStore 的 previous 结构校验、effective current 选择、写前私有快照、原子交换并回读验证和失败还原。核心成功后仅尝试删除正常 home 的 `.dshm-boot-failed` 普通文件；返回核心结果、私有快照位置及清理结果。标记不存在无需清理；清理失败不撤销核心回滚。
- **安全模式**：version 1 JSON 对象即为可识别标记，不要求 `source`。单独判断存在、待生效、来源/所有权和当前 safe-home，当前已生效优先。进入预览拒绝已有或无法核实的标记；执行验证私有快照后无覆盖发布。取消预览同时绑定标记字节和已核验的快照原始 manifest 字节；该 manifest 记录六项载荷的摘要或缺失状态。取消执行重新核验，任一项变化或无法核验时不删除标记。快照摘要只存于 Host 的预览记录。
- **重启边界**：保留独立确认、原生恢复目录支持和任务忙检查，并与恢复动作共用只读、profile 确认、共存和写锁门禁。持有共享写锁时才执行 `host-exit-mode=app-restart` 写入（正常 `apply(ctx)` 运行时提供写锁）；不停止当前 Host 后同进程调用 `node::Start`。HTTP 返回仅说明请求已写入，不证明重启完成。新版内置安全中心可提供退出；否则走桌面快捷方式“恢复模式”原生恢复页兜底。仅同步 GitHub 不等于设备已运行新版内置核心。
- **启动失败诊断**：有界读取正常 home 的原生文本或 JSON 标记、最近 10 份 `boot-fail-*.json` 和 `boot-summary.json`；投影原因、阶段、时间，兼容 `at`、`createdAt`、`timestamp` 与 `reason`、`message`、`code`。只展示脱敏首行及日志状态，不返回原始日志、路径、凭据。没有自动网络上传。

原生契约依据（公开源码）：`hostcore/app/dshm-recovery.cjs`、`hostruntime/src/main/ets/recovery/RecoveryController.ets`、`hostruntime/src/main/ets/core/Naming.ets`，sol5766/dshm main tree `cc74006b777a78cb6d9ba4f7a4566ea84c42f31b`。插件实现未直接复制 ArkTS UI/序列化器。

> **r19.23 历史候选（1.7.6）**；下列 r19.23 及更早的验证结果为历史记录。

> 历史 r19.21 本地候选（包版本 1.7.4）描述：风险摘要只列直接肇事对象、affected 单列且不自动勾选、自动勾选提示按真实复选框生成、手动改选清空过期自动数量、复制诊断区分角色与当前选择；真实 40k/60k 备份的完整 `/state` 超时放宽、ZIP 中央目录解析让出事件循环、hashZipEntries 复用只读句柄并保留逐条 local header/CRC32/大小/SHA-256 校验；任务 timeout 后保留终态、不同 jobId 不覆盖；失败页显式打开的安全中心不被 page-state failure 关闭；保留前版 r19.20 本地候选（1.7.3）风险证据权威/权威空状态、r19.19 writer-lock、r19.18 自动备份独立浅色子视图/触摸滚动、r19.17 十项真机缺陷修复与增量 A+ 等全部既有修复。恢复模式当前实现见上文“恢复模式实现（r19.28／1.8.3）”。
> 不把设计意图写成已验证结果。当前**不是 r17 候选，不是 stable，也不是生产可用版本**。
> r19.4 外部独立审验发现重复标记未全部 fail closed，r19.4 未通过；r19.5 修复重复标记全量
> fail closed，r19.6 收口异常边界；r19.7 保留 r19.6 全部修复并新增自动备份/清理；
> r19.8 修复健康判定、完整校验、设置保存与前端提示缺陷；r19.9 新增向后兼容的会话标题缓存重建与用户插件恢复（默认关闭/风险警示/独立确认）并升级到 1.4.0；
> r19.10 修复有效启用行绕过默认关闭、把 profile/rows/救援插件/核心纳入预览指纹、默认关闭改为最终复验后动态判定、插件版本兼容对齐上游 semver includePrerelease:true，并修正跨版本文案；
> r19.11 修复嵌套 group config 与预设 config.plugins 启用行绕过默认关闭，按上游 applyPatches 语义合成目标启用树并在预览/执行前/最终复验复用，修复 SemVer 单独运算符与空 `||` 分支边界；
> r19.12 仅修复 SemVer 核心版本字段 major/minor/patch 与范围展开 +1 的安全整数边界（9007199254740991/9007199254740992、超安全 major/minor/patch、范围越界/递增溢出），不重写或削弱 r19.11 已通过的嵌套启用/回滚实现；
> r19.14 修复自动备份只允许回答完成与合法启动补备两个来源且只产 baseline（删除 Host loader state=3 自动 emergency，改为仅诊断）、待补备标记结构化可追溯、空备份 BACKUP_EMPTY、四类备份单一判定与 pre-restore、启动图篡改/失败页/loader 证据进入 manifest 与恢复风险令牌、任务锁与停用/恢复互斥、自动备份小气泡与四类后缀说明；r19.13 的气泡入口健康基线警示保持不变；
> r19.15 升级备份格式到 v2（v1 仍可读取/恢复），新增周期全量＋文件级增量自动基线链、`answerEvery` 每 N 次有效回答备份一次（计数与去重持久化、启动补备受阈值与结构化标记约束）、`incrementalEvery` 控制全量重置周期、增量链完整校验与临时 staging 重建后复用既有恢复流程、链感知清理（按可独立恢复快照点保留/整链保留/懒校验缓存）与带引用检查的单文件删除、救援首页快路径 `view=rescue`、真实阶段懒诊断 `/diagnostics`、启动补备 15s/失败扫描 25s 延迟、任务槽/写入门禁异常释放、失败页 P0 状态链与界面调整；
> r19.16 仅做缺陷修复：统一自动备份小气泡为深色家族（展开态入口不再翻白）、修复失败页 P0 完整界面链的 DOM/真实 Chromium 测试夹具与真实 Chromium 夹具路由、备份行 data-file/data-name 与阈值输入显式 min/max/step 属性，并新增删除路由端到端 Node 测试；未新增功能。
> r19.18 修复 r19.17 交付后确认的三项问题：顶部入口单行横向滑动、自动备份独立浅色子视图与主体纵向触摸滚动、紧急备份恢复后的 `writer-lock` EEXIST；不改变备份格式 v2、文件级增量算法、rows-only 与既有安全确认/回滚契约。
> r19.5/r19.6/r19.7/r19.8/r19.9/r19.10/r19.11/r19.12/r19.13/r19.14 尚未经过外部独立桌面复跑，r19.15 与 r19.16 外部独立审验亦未执行，且**真实 DSHM／ArkWeb／HarmonyOS 真机验收仍未执行**。
> 恢复写入成功只代表文件级校验/复验通过，不代表目标核心的冷启动兼容性已验收。

## 1. 形态

- 纯宿主插件，无 `dsh.client`、无静态 inject、零第三方运行依赖；
- `lib/index.js` 负责挂载和路由组合；
- `lib/rescue.js` 负责启动失败页注入、救援 rows 写入与回滚；
- `lib/backup-service.js` 负责备份/恢复服务的任务、状态、HTTP 子路由、自动基线与触发来源审计；
- `lib/backup.js`、`lib/restore.js`、`lib/zip.js`、`lib/format.js`、`lib/util.js`
  分别负责打包、恢复、ZIP、格式和通用文件操作；
- `lib/client.js` 是 webServer `tapIndex` 注入的单文件 UI。

## 2. 版本分类与恢复模式

### 2.1 四个版本字段

`RESTORE_VERSION_FIELDS` 固定为：

| 字段 | 含义 |
|---|---|
| `coreVersion` | 安装核心版本 |
| `upstreamDshVersion` | 上游 DSH 版本 |
| `sessionFormatVersion` | 会话格式版本（数字） |
| `workspaceDomainVersion` | 工作区注册表格式版本（数字） |

`describeVersionComparison(source, target)` 除原有 `level/warnings` 外，新增
`reasons[]`、`source`、`target`、`differences[]`、`restoreMode`、`crossVersionRequired`、
`crossVersionAllowed`、`coreKnown`、`formatsKnown`、`formatsMatch`。

### 2.2 四类 level

| level | 判定 | 恢复处理 |
|---|---|---|
| `exact` | 四个版本字段一致 | `restoreMode=exact`，常规同版本恢复 |
| `core-mismatch` | 核心版本不同，或上游 DSH 版本不同（两者均可确认时） | 仅当核心可确认且 `formatsMatch` 时 `restoreMode=cross-version`、`crossVersionRequired=true`；否则不允许跨版本 |
| `format-mismatch` | 会话格式或工作区格式不同 | 拒绝 |
| `unknown` | 核心版本未知（`unknown`/空/未确认），或会话/工作区格式版本未知 | 拒绝 |

- **跨版本只限“核心/上游不同但备份格式可识别、会话格式与工作区格式明确且一致”**；
- 核心未知、格式不同、格式未知都不进入跨版本流程；
- 只有格式明确且相等（`formatsKnown && formatsMatch`）才设置 `crossVersionAllowed=true`；
- 新增导出：`RESTORE_MODE_EXACT`、`RESTORE_MODE_CROSS_VERSION`、`RESTORE_VERSION_FIELDS`、
  `CROSS_VERSION_RISK_ITEMS`、`crossVersionRisks()`、`pickVersionFields()`、
  `versionTupleOf()`、`diffVersionTuples()`。

### 2.3 版本元组冻结

预览时把 `{source, target}` 的四个字段冻结为 `internal.versionTuple`；执行恢复前重新
`describeVersionComparison` 并逐字段比对。任何字段变化、`exact ↔ cross-version` 模式变化、
或退化为 `unknown` / `format-mismatch`，都在 staging/目录/写入之前拒绝。

## 3. 备份

- 目标为当前 profile 对应的 DSHM home；
- r19.15 起新备份写 `formatVersion: 2`（v1 兼容读取）；顶层 `kind` 仍为四类，`subtype` 区分 `full`/`incremental`，只有自动健康基线 `baseline` 允许增量（见 §4.19）；
- 排除凭据、临时文件、`.virtfs_metadata`、会话临时文件等已声明规则；
- 备份包内含明文聊天和工作区内容，manifest 只记录插件 name/version 等元数据；
- 打包前汇总容量、条目数、单条目和 manifest 上限；写后重新读取并校验；
- 会话采用两阶段：先只读计算 size/SHA 和结构检查，容量预检通过后重读并比对
  size/SHA/稳定状态，再写 staging；变化时 fail closed 并清理 staging；
- 备份任务和校验/预览/恢复共用单任务槽，避免并发写；
- 每条新备份的来源由服务端生成并记录（见第 4 节），不信任客户端提交的来源字符串。

## 4. 触发来源、自动备份、设置迁移与清理策略

### 4.1 triggerSource

`TRIGGER_SOURCES` 保留/新增：

| 常量 | 值 | 产生方式 |
|---|---|---|
| `USER_MANUAL` | `user-manual` | 公开 `POST /backup/api/backup`（只允许 manual） |
| `ANSWER_COMPLETE` | `answer-complete` | 回答完整结束事件（`session/event` + `turn/end` 且 `reason.kind === "completed"`） |
| `STARTUP_CATCHUP` | `startup-catchup` | 每次启动后的一次校验，有未备份会话变更或待补备标记时 |
| `STARTUP_BASELINE` | `startup-baseline` | 仅旧记录兼容映射；r19.7 不再周期调度 |
| `HOST_LOADER_FAILURE` | `host-loader-failure` | Host loader 检测到 `fiber.state=3` 后自动异常抢备 |
| `USER_EMERGENCY_NORMAL` | `user-emergency-normal` | `POST /backup/api/emergency` 且 `origin=normal` |
| `USER_EMERGENCY_FAILURE_PAGE` | `user-emergency-failure-page` | `POST /backup/api/emergency` 且 `origin=failure-page` |

- 服务端把来源写入 `state.backupOrigins`，有界 50 条（按时间取最新）；
- 任务开始/完成/失败日志带 `triggerSource`；状态暴露 `settings` 与 `recentBackupOrigins`。

### 4.2 自动备份只有两个触发来源

1. **回答完成后备份**：
   - Host 在 `createBackupService()` 中通过 `ctx.on("session/event", ..., { global: true })` 订阅 DSH 核心事件；
     该事件在 `@deepseek-ai/dsh-session` 的提交路径发布；仅当 `event.type === "turn/end"` 且
     `event.data.reason.kind === "completed"` 才触发，流式分片/中间事件/非 completed 结束不触发；
   - 触发后置 `state.pendingCatchupBackup=true`（持久标记），尝试 `ctx.get("sessions").flush(session)`，
     再以会话文件 identity（size/mtimeNs/ctimeNs）静默窗口等待稳定；超时/持续变化则记录
     “会话仍在写入或状态未稳定”，不发布、不清理；
   - 备份期间不并发：若当前有任务运行，只置 `pendingAfterJob`，任务结束后最多合并补一份包含最新状态的备份；
   - 不调用会话/模型 abort/cancel；
   - 自动备份 `requireHealthy:true`，拒绝发布含 `stable:false`、`complete:false` 或 `torn` 的所谓健康基线。
2. **下次启动补备**：
   - `scheduleStartupTasks()` 每次启动只调用一次 `scheduleStartupCatchup()`；
   - 比较上次成功健康备份（扫描本插件 backupDir 内含合法 manifest 且健康的最新备份）的 `createdAt`
     与会话文件最新 mtime，或检查 `state.pendingCatchupBackup`；只补一份，没有变化不备份；
   - 配置/设置损坏或共存只读时跳过。
3. **明确不实现**：退出应用、进入后台、应用退出后的独立任务、运行周期间隔/每日定时器。
   应用进程关闭期间不产生备份也不删除旧备份。若 `ctx.on` 不可用，`settings.answerEvent` 报告阻塞并保留启动补备。
4. 旧 `DEFAULT_CONFIG.baseline` 仅用于读取旧 `config.json` 的 `baseline.enabled/keepBaseline/keepEmergency`
   作为迁移初始值，不再注册延迟/最小间隔的周期调度；`baselineConfig` 仅为兼容字段，不再含间隔调度。

### 4.2.1 r19.8 健康完整性规则

- 健康结果覆盖完整扫描与纳入过程：`scanSessionArtifacts` 的 `known/absent/strictErrors`、每会话读取/解析失败、`planItem.complete!==true`、零会话、会话被省略都记入 `healthIssues`；
- `requireHealthy:true` 在发布与清理之前直接拒绝（`SESSION_NOT_HEALTHY` / `SESSION_NOT_STABLE`），不允许靠 warn 后省略异常会话得到健康结果；
- 手动诊断包可保存但 `manifest.health.healthy=false`、`issues` 非空、`report.healthy=false`；清理/启动安全判定绝不把它当作健康；
- 零会话/会话目录缺失保守视为不健康；`complete:true` 仍只代表日志结构可恢复。
- `readBackupHealth()` 必须调用 `verifyBackupFile(..., {requireSidecar:true})` 做真实完整 ZIP 校验（结构、必需/未预期条目、manifest、所有受保护 payload SHA、plugin-inventory 一致性、整包 SHA 和旁文件），并检查备份自身 health 与全部会话；清理前 `healthyCount===0` 时暂停清理（fail closed），删除健康文件时保护最后一份真实完整校验通过的健康备份；不引入弱缓存。
- 清理/启动补备不得仅凭 manifest 声明判断健康；校验异常、缺失/额外条目、SHA 不一致、manifest 不可解析均按不健康处理。

### 4.2.2 r19.8 设置保存与自动任务串行

- PUT 设置读取请求体并确认任务空闲后，立即提升 epoch、清除旧定时器/旧回调，并增加 `settingsSavingCount` 阻止任何自动来源启动；
- 设置读取、校验、持久化、runtime 状态替换、epoch 更新在 `settingsWriteQueue` 中串行；任务运行中仍返回 409；
- 保存进行中到达的合法回答完成事件记录为最多一份 `pendingDuringSettingsSave`，保存完成后若新设置允许才按新状态调度一次，旧事件/旧回调保持失效；
- 保存设置不再调用 `scheduleStartupCatchup()`，不清除待补备标记；`startup-catchup` 仅由真实启动流程触发；
- 前端以“Host 权威状态与提交目标一致 + 非暂停/损坏”判定成功：主动关闭显示“设置已保存，自动备份已关闭”，主动开启且 `autoActive:true` 显示“设置已保存并生效”，损坏/暂停/不一致仍显示原因；
- 两处任务卡片样式统一补充 `.dbk-job-meta`（约 11px/1.5、常规字重、弱化色、overflow-wrap:anywhere、text-size-adjust:100%），仅限定该类选择器。

### 4.3 设置持久化与升级迁移

- 权威文件：`$DSH_HOME/dshm-boot-rescue/backup-settings.json`（schemaVersion 1）；
  `GET/PUT /dshm-boot-rescue/backup/api/settings`，复用回环/Host/Origin/Sec-Fetch-Site/Content-Type/body 上限校验。
- 没有历史设置（无 `config.json` 且无 UI 设置文件）：默认 `autoBackup={enabled:true,afterAnswer:true,startupCatchup:true}`、
  `cleanup.scope="B"`、`keep={manual:null, baseline:3, emergency:2, pre-restore:null}`。
- 只有旧 `config.json`：`source="legacy-config"`，`baseline.enabled===true` 才映射为自动开启（明确 false/缺失/非布尔均关闭），
  `keepBaseline`/`keepEmergency` 作为保留初始值；不自动改写旧配置。
- 存在合法 UI 设置文件：`source="ui-file"`，优先于 config；首次 PUT 成功后写入并成为权威来源。
- `config.json` 损坏：`configCorrupt=true`，自动备份/清理/自动异常抢备暂停，状态显示原因；手动备份/手动紧急备份仍可用。
- UI 设置文件损坏或字段非法：`corrupt=true`，不回退旧设置继续删除，自动任务 fail closed；界面可重新保存修复。
- PUT 白名单只允许 `autoBackup`、`cleanup`、可选 `confirmScopeC`；拒绝额外字段、任意路径与 `backupDir/minFreeBytes` 等。
  保留份数仅接受 1-100 整数；任务运行中返回 409 `BACKUP_SETTINGS_BUSY`；写入原子化、请求 0600、串行化。
- 从非 C 切换 C 必须 `confirmScopeC===true`（Host 独立校验，否则 409 `SCOPE_C_CONFIRM_REQUIRED`），且 manual/pre-restore 都必须是有效正整数。
- 保存事务在 PUT 读取请求体并确认任务空闲后立即进入串行窗口：递增回调 epoch、清掉旧启动延迟与静默等待定时器、
  清 pendingAfterJob/pendingStartupCatchup，并增加 `settingsSavingCount`；保存进行中旧回调/旧设置不得启动自动任务。
  事件在保存窗口内到达时最多保留一份最新待办，保存完成后按新设置决定是否补一次。
- 保存设置不再调用 `scheduleStartupCatchup()`，也不清除 state 中的待补备标记；`startup-catchup` 只由真正的下一次 Host 启动流程触发。
- 落盘且运行时应用成功才返回 `applied:true`；客户端保存成功后重新 GET `/state` 读取权威状态，并以“权威状态与提交目标一致”判定成功：
  主动关闭确认后显示“设置已保存，自动备份已关闭”，主动开启且 `autoActive:true` 显示“设置已保存并生效”，损坏/暂停/不一致仍提示原因。
- 降低保留份数或保存设置本身不删除任何文件、不启动任何备份。

### 4.4 清理范围与保留策略

- 清理只在 `runBackupWithRetention()` 中、新备份 `ok:true && healthy:true`（发布 + 最终路径复验成功）后调用 `cleanupBackups()`。
- 范围：A 仅 `baseline`；B `baseline`/`emergency`；C `manual`/`baseline`/`emergency`/`pre-restore`；
  每个受管理类型分别按保留份数从新到旧保留，不按合计 N 份。
- 只处理 `runtime.paths.backupDir` 内 `util.listBackupEntries` 标记 `recognized===true` 的文件
  （严格 `format.BACKUP_FILE_NAME_PATTERN`）及其 `.sha256`；未识别 ZIP 永不删除；不处理 legacy 目录、rollback、staging、恢复目标。
- `readBackupHealth()` 对每个识别文件执行真实完整 ZIP 校验（`verifyBackupFile(..., {requireSidecar:true})`：ZIP 结构、
  必需/未预期条目、manifest 与实际内容、所有受保护 payload SHA-256、plugin-inventory 一致性、整包 SHA-256 与旁文件），
  并检查备份自身 `health.healthy===true`、`issues` 为空、会话数非零且全部 `complete===true && stable===true && !torn`；
  不再仅读 manifest。没有至少一份通过完整校验的健康备份时整体暂停清理（`pausedReason="no-verified-healthy-backup"`）。
- 若删除某健康文件会让剩余已完整校验的健康文件数降为 0，则跳过并记入 `protected`，保护最后一份真实完整校验通过的已知健康备份。
- 删除 ZIP 失败则不删旁文件，记 `failed(type=zip)`；ZIP 成功但旁文件失败记 `residual` 与 `failed(partial=true)`，
  不伪称完全清理；清理失败不推翻新备份，`cleanup` 结果写入任务 result、`state.lastCleanup` 并显示在界面。
- 自动备份失败/最终复验失败/健康条件不满足均不调用清理；不完整手动/紧急备份 `healthy:false` 也跳过清理。
- `complete:true` 仅表达会话日志结构可恢复，不代表模型回答完整；静默窗口不是回答完成证明。

### 4.5 配置与设置损坏行为

- `config.json` 损坏时 `pauseAutoWrites()`：自动备份/启动补备/自动清理/自动异常抢备暂停，手动备份与手动紧急备份仍可用；
- `backup-settings.json` 损坏同 fail closed；两种损坏都以状态字段与界面原因明确展示，不回退默认开启。

### 4.6 Host loader 软失败判定

- 只有 `entry.fiber.state === 3`（FAILED）触发自动异常抢备；
- `no-fiber` 只写 `hostFailureDiagnosis`（`decision=diagnostic-only`），不单独触发；
- 两者并存只按 `state=3` 触发，诊断列出具体条目；诊断只读，不修改插件状态。

## 4.7 会话标题恢复（r19.9）

- **真实来源（只读核对当前核心 0.3.0-rc.2+dshm.40）**：
  - `@deepseek-ai/dsh-session-title/src/index.ts`：`session/title` 是 log-only 事件，fold 取最后一条（last-wins），title projection 的 wire 值即 title 字符串；`SessionTitleSource` 仅 fallback/provider/user，标题文本由上游归一化后写入事件；
  - `@deepseek-ai/dsh-api-session-controller/src/list.ts`：冷列表对每个会话调用 `sessionProjections.getProjectionsFromCache(header, summaryKeys)`；缓存缺失时 title 为 null；
  - `@deepseek-ai/dsh-session-projection-cache/src/spec.ts` 与 `dsh-storage-json/src/per-record-unit.ts`：domain `session_projcache`，version 7，per-record 文档位于 `<DSH_HOME>/storages/session_projcache/sessions/<id>.json`，格式 `{version:7, record:{identity:{formatVersion,createdAt,cwd,isSeeded,inheritedEventCount}, rows:{title:{ver:1,seq,val}}}}`；identity 由 header 生命周期字段约束；
  - `@deepseek-ai/dsh-client-ui-workspace/src/client/tree.ts`：侧边栏行使用会话 title；缺失时渲染上游本地化“未命名”。
- **恢复实现**：`buildSessionTitleCacheRecord(header, eventLines)` 按 `session/title` last-wins 生成 title 行（`ver:1, seq: titleEvent.seq, val: 原样标题`），不截断/不伪造；无 title 事件时 rows 为空，冷列表仍显示上游“未命名”。seeded 会话从最终 `session/end-seed{inherited:true}` 推导 `inheritedEventCount`；损坏的 title 事件/seeded 缺少标记抛 `RESTORE_TITLE_METADATA_INVALID`。`executeRestore` 在会话写入后、事务内原子写缓存并回读复验，最终 verify 再次回读；失败由 journal 回滚删除新建缓存或恢复被覆盖缓存，不留下半套标题索引。
- **旧备份兼容**：标题依据在会话日志中，旧备份同样可重建；日志无 title 事件时明确报告保持未命名，不宣称“所有标题均已恢复”。
- **边界**：需要后续真实 DSHM 冷重启/真实侧边栏加载验证；测试用冷列表模拟只读 header/缓存，不打开会话、不触发模型请求。

## 4.8 用户插件 payload 与默认关闭（r19.9）

- **备份格式**：`contents.pluginPayloads`（新增可选字段，旧备份可缺省）按包记录 `id/name/version/kind(plugin|dependency)/source/installRelPath/entryPrefix/bundle/patch/dependencyIds/requiredBy/missingDependencies/available/issue/files[{path,entry,size,sha256}]`；仅收集 `<profile>/node_modules/<id>` 实际普通文件（拒绝符号链接逃逸/路径穿越/特殊文件/凭据缓存；不收集 @deepseek-ai/* 核心组件；跳过当前救援插件 `dshm-boot-rescue` 并报告保留当前版本）；依赖按 profile 平铺递归收集为 `kind:"dependency"`。插件文件进入 `expectedPayloadHashes`、ZIP 完整校验、预览绑定和恢复后回读复验。
- **默认关闭真实契约**：`@deepseek-ai/dsh-app-boot/src/profile.ts` + `dsh-plugin-manager/src/index.ts:selectBundle`：只有 `profile/package.json` 的 `dsh.profile.bundles` 中的 bundle 才贡献 patch 层并被 loader 加载。恢复仅把插件文件落位 `profile/node_modules/<id>`，把顶层插件登记到 `profile/package.json` `dependencies`，**不加入 `dsh.profile.bundles`、不新增启用行、不写 `.dshm-plugin-rows.yml`、不写 config.json**；依赖包只落位 node_modules 不登记顶层依赖。当前救援插件跳过覆盖/停用并保留。
- **回滚**：journal 记录本次创建的插件文件/目录与 `profile/package.json` 原文快照；失败回滚删除本次插件文件并恢复 package.json 原字节，不留下半安装/已启用插件。
- **旧备份**：无 `pluginPayloads` 时只展示 plugin-inventory 清单，明确“缺少插件文件，未恢复安装”，不安装/不启用/不伪造成功。
- **pre-restore 备份**：备份引擎所有 kind（含 pre-restore）都包含用户插件 payload 与标题所需日志，因此下次 pre-restore 可覆盖插件状态；本次恢复失败另有上述精确回滚。

## 4.9 风险插件证据与确认（r19.9）

- 只按明确证据分类：loader `fiber.state=3` / 既有 Host 失败扫描 `lastPluginFailure.failedEntries` / 既有救援异常 `rescueAnomalies`；manifest `available:false`、package.json/patch 不可读、文件清单异常；`engines.dsh` / `engines.node` / `dsh.bundle.platforms` / `os` / `cpu` 与当前环境不兼容；跨插件重复 patch 行 id；依赖声明缺失或引用目标不存在。无证据插件不列入风险列表。
- 每项记录插件名称/id/版本、风险类别、具体证据、证据来源（loader/host-diagnosis/rescue-rows/package.json/manifest）、建议操作；预览顶部独立红色高危横幅，显示数量与逐条列表；无风险只显示“未发现具有明确故障证据的插件；所有恢复插件仍将默认关闭”。
- `riskToken = SHA-256(canonical({backupSha, risky:[id,version,categories,items[{category,source,evidence,action}]]}))`；存在风险时 Host 要求 `confirmRiskyPlugins:true` 且 `riskyPluginsToken` 匹配；路由创建任务前校验，`executeRestore` 重新分析风险/fingerprint 并再次校验；风险证据变化、文件变化、预览变化或重新选择备份后旧确认失效（`RISKY_PLUGINS_CHANGED` / `RISKY_PLUGIN_CONFIRM_STALE` / `RISKY_PLUGIN_CONFIRM_REQUIRED`）。恢复完成后风险列表继续显示；问题插件与其他插件一样默认关闭，不自动卸载/删除/启用。
- 目标已有同名插件目录/依赖/bundle 或 profile package 不可读时作为硬冲突 `canRestore=false`，拒绝覆盖；路径穿越/绝对路径/重复插件 id/符号链接由 manifest 校验、ZIP 安全条目检查与收集器拒绝。
- 前端：预览最显著位置渲染横幅、独立勾选确认并绑定 previewId+riskToken；结果页继续保留横幅；两处样式均含 `.dshm-plugin-risk-*` 高对比红色、可换行与 text-size-adjust；真实 Chromium 截图尚待有 Chromium 环境执行。

## 5. 校验与预览

- 校验/预览是后台任务（POST 返回 202 + jobId，经 `/api/state` 轮询）；
- 校验逐条目检查大小、CRC32、声明 SHA-256 和整包 SHA-256；有旁文件时再比对；
- 预览确认 manifest、来源版本、目标是否全新、路径映射和冲突；
- 版本处理（`inspectBackup`）：
  - `format-mismatch` → `BACKUP_FORMAT_INCOMPATIBLE`（422）；
  - `unknown` → `BACKUP_VERSION_UNKNOWN`（422）；
  - `core-mismatch` 且 `crossVersionAllowed !== true` → `BACKUP_FORMAT_INCOMPATIBLE`（422）；
  - `core-mismatch` 且允许时，生成**只读预览**，要求用户后续显式跨版本确认；
- 预览仍要求：目标全新、无冲突、容量/完整性校验通过、TTL 30 分钟、`previewId` 身份一致；
- preview 新增字段：`restoreMode`、`crossVersionRequired`、`crossVersion`、`versionLevel`、
  `versionWarnings`、`versionDifferences`、`versions:{source,target}`、`crossVersionRisks[]`、
  `crossVersionNotice`；
- internal（服务端）新增：`versionTuple`、`restoreMode`、`crossVersionRequired`、
  `versionLevel`、`versionWarnings`、`sourceVersions`、`targetVersionFields`、
  `versionDifferences`、`crossVersionRisks`；
- 跨版本风险由服务端生成 7 条固定项（会话、工作区/注册表、引用关系、插件恢复边界
  `plugin-restore-limits`（仅实际 payload 可用才恢复、全部默认关闭、旧清单不安装、外部配置
  与凭据不恢复、成功不代表兼容/安全验收）、复验成功≠兼容性验收、冷启动风险、回滚不保证完整）。

## 4.10 目标有效启用来源与默认关闭复验（r19.10，r19.11 扩展嵌套与补丁语义）

- **真实启用来源**：`profile/package.json` 的 `dsh.profile.bundles`；`.dshm-plugin-rows.yml` 经 rows/patch 语义解析后的有效启用项（支持 `- id` 覆盖、`- insert:` 嵌套行、`disabled` 显式覆盖与 last-wins、last-wins 同名 mount 替换）；`profile/cordis.patch.yml` 与 `$DSH_HOME/cordis.patch.yml`（loader 实际读取的 patch 层）。`name`/`id` 与待恢复包的包名、payload name、patch 行 id 匹配（含 `token/` 子路径）。
- **冲突规则**：任一来源存在可能启用待恢复包的有效配置时预览 `canRestore=false`，执行在 staging 前再次分析并拒绝；不删除/改写用户既有配置。注释、`disabled:true`、被移除行、无关插件行不误伤；合法 rows/patches 原文件字节保持不变。文件不可读、解析失败、id/name/disabled/流式括号损坏、未知运行时/无效范围均 fail closed。
- **默认关闭**：保留“只登记 dependencies/node_modules、不加入 bundles、不新增启用行”；预览字段 `allRestoredPluginsDefaultOff:false` + `defaultOffPlanned:true`。恢复完成后从最终路径回读插件文件 SHA/大小，重新解析目标 bundles/rows/profile patch/home patch，确认没有任何有效启用配置指向恢复包；`installedPackages[].enabled` 取自该实际检查；`allRestoredPluginsDefaultOff` 仅在所有恢复包 `enabled===false` 时为 true，否则抛 `RESTORE_VERIFY_FAILED` 进入完整回滚。风险插件不自动卸载/删除/启用，同样受默认关闭约束。

## 4.11 插件预览指纹与恢复后身份复验（r19.10）

- `readTargetState.paths` 的 `targetFingerprint` 新增 `pluginTarget`：`profile/package.json`、`.dshm-plugin-rows.yml`、`profile/cordis.patch.yml`、`$DSH_HOME/cordis.patch.yml` 的存在/可读/SHA-256；当前救援插件 `dshm-boot-rescue` 的目录存在、package.json 存在/SHA/name/version、递归文件集 SHA、是否在 `dsh.profile.bundles`；DSH 核心 `dshm-core.json` 与 `@deepseek-ai/dsh/package.json` 的存在/SHA。
- 执行前在任何 staging 解压/目录创建/目标写入前重读目标并比较；profile 任意字段/依赖/格式、bundles、rows、patch、救援插件或核心变化 → `RESTORE_PREVIEW_STALE`。路由只用 Host 保存的 `internal` 预览/风险令牌，不信任前端指纹/风险/启用状态。
- 恢复后复验救援插件文件/身份/启用状态、核心组件、rows 与 profile/home patch 与恢复前一致；`profile/package.json` 只允许新增受控 dependencies，bundles/既有依赖/救援依赖/其它字段不变；任何不一致抛错回滚。

## 4.12 插件 SemVer 兼容判断（r19.10，r19.11 对齐 7.8.6 边界）

- 对齐上游 `dsh-app-boot/src/plugin-compatibility.ts`：`semver.satisfies(runtimeVersion, range, {includePrerelease:true})`；运行时版本优先读取核心树 `@deepseek-ai/dsh-app-boot/package.json`，缺失时回退 `@deepseek-ai/dsh/package.json`；`engines.dsh` 存在时只按它，忽略 peers；否则只检查 `@deepseek-ai/dsh` 与 `@deepseek-ai/dsh-*` peerDependencies；仅 peer 支持 `workspace:^`/`workspace:~`/`workspace:*`（等价当前运行时版本）；`engines.dsh` 的 workspace 范围视为不满足。
- 自有实现覆盖：严格 SemVer 版本比较（prerelease 标识数值/字典序、build 忽略）；`=/>/>=/</<=`、`^`（含 `^0.0.x`/`^0.x` 上限与 includePrerelease 下界）、`~`/`~>`、x/X/* 与部分版本、空格 AND、`||`、连字符范围、预发布版本/范围；`includePrerelease:true` 不做“仅同 core 才允许 prerelease”过滤。无效/空范围、无法解析的版本/运行时、非字符串声明按 `engine-metadata-invalid`（准确证据）；合法范围不满足按 `engine-incompatible`；无 DSH/Node/平台要求的正常插件不生成风险项。
- `engines.node`、`dsh.bundle.platforms`、`os`/`cpu` 同样使用自有的结构/平台检查；类型异常按 `engine-metadata-invalid`。

## 4.14 嵌套启用来源与上游补丁语义合成（r19.11）

- **解析器**：对目标 patch 文件实现递归 YAML 子集解析（顶层 patch 序列、entry 映射、`insert` 序列、`config` 任意嵌套 map/list、块标量、流式集合、`!!js` 动态标记与注释/引号），保留行号与来源文件；不再跳过未知键的嵌套块。
- **加载顺序**：目标 `dsh.profile.bundles` 按顺序加载 bundle package 的 `dsh.bundle.patch`（多 patch 支持；bundle/包/manifest/patch 缺失或不可读按上游 loader 跳过该 bundle；bundle 结构非法、路径越界/不安全或可读 patch 无法解析按 fail closed 处理）；随后叠加 `profile/cordis.patch.yml`、`.dshm-plugin-rows.yml`（作为下一次启动组合的 rows 层）与 `$DSH_HOME/cordis.patch.yml`。bundle patch 先于 profile patch，因此可正确模拟对既有 bundle group/preset 的 config 替换与 insert。
- **applyPatches 模拟**：维护 `entries` id 映射与 data 树；`insert` 在目标缺失/非 group 时跳过，在 group 上追加 `config` 并递归 mount；override 要求 id 存在，`name` 存在且不等于目标 name 时跳过；group 的 `config` 覆盖先递归 unmount 旧子行，应用覆盖后若仍为 group 且 config 为数组再 mount 新子行；`disabled`/`group` 等其余键 last-wins。已移除子行 id 记入 unmounted，后续对旧 id 的 override 不误伤。
- **有效树遍历**：group-like（`group:true` 或 `cordis:group`/`@deepseek-ai/cordis-plugin-group` 名称）挂载 `config` 数组行；非 group 但 `config.plugins` 为数组时按预设挂载子行；递归任意层数；每层同 id 后写 last-wins；祖先/自身 `disabled:true` 视为不启用。`disabled`/`group`/挂载 `config` 为动态表达式、挂载行列表含非映射条目、或无法证明时 fail closed（命中候选或可能挂载恢复行时拒绝）。对旧子行被 config 替换移除、注释、无关嵌套、`disabled:true` 不误伤；合法文件字节不变。保留 r19.10 的保守规则：匹配恢复包 id/name 但静态目标是缺失的顶层行仍按可能启用处理（若该 id 已被 config 替换移除则跳过）。
- **复用**：预览 `inspectBackup`、执行前 `executeRestore` 复核、最终复验共用 `inspectTargetPluginEnableSources`；最终复验前外部注入嵌套启用 rows/patch 触发 `RESTORE_VERIFY_FAILED` 并进入既有回滚，回滚只撤销事务写入，不删除/改写外部 rows/patch。

## 4.16 SemVer 核心字段与范围展开安全整数边界（r19.12）

- **统一边界契约**：`parseSemverVersion()` 与 `parseSemverPartial()` 共用 `parseSemverCoreNumber()`：major/minor/patch 必须匹配非负十进制整数且 `Number.isSafeInteger(value)` 为真、`value <= 9007199254740991`；`9007199254740992.0.0`、更大主版本、超安全 minor/patch、`Infinity`/`NaN` 以及被 Number 舍入为超安全整数的字段均解析失败。`evaluateSemverRange` 返回 `ok:false, compatible:false`，`versionSatisfies` 返回 false；插件风险归入 `engine-metadata-invalid`。`9007199254740991.0.0` 为合法最大安全整数版本（对 `*` 为 true，与上游 7.8.6 一致）。
- **范围展开 +1**：`^`、`~`、`~>`、x 范围（含 >、<=、无运算符、=）、连字符范围右端点等所有 major/minor/patch 递增统一使用 `semverNextCoreNumber()`：仅当 `value` 是安全整数且 `< MAX_SAFE_INTEGER`、递增后仍为安全整数时返回新值，否则整个范围无效（`ok:false`）。不生成 Infinity 或超安全比较边界。例：`^9007199254740991.0.0`、`~9007199254740991`、`9007199254740991.x`、`9007199254740991.0.0 - 9007199254740991.0.9007199254740991` 无效；`~9007199254740991.0.0`、`~9007199254740991.0.9007199254740991`、`9007199254740991.0.x`、`9007199254740991.0.0 - 9007199254740991.0.0`、`^1.9007199254740991.0` 合法并保持与上游一致的结果。
- **合法不满足 vs 非法范围**：`>=9007199254740991.0.0`、`~9007199254740991.0.0`、精确 `9007199254740991.0.0` 是合法范围，对当前 0.3.0-rc.2 返回 `ok:true, compatible:false` → `engine-incompatible`；`<=999999999999999999999.0.0`、`^9007199254740991.0.0` 等非法范围返回 `ok:false` → `engine-metadata-invalid`。插件集成不得把非法范围/版本当兼容省略风险。
- **严格安全契约**：所有出现在范围中的数值核心字段（即使位于 x 通配之后、按上游 invalid-x-order 可能被忽略）也必须安全整数，超安全字段一律按无效范围 fail closed；该严格性不改变任何合法范围结果。
- **预发布数字标识与长度**：不套用核心字段安全整数拒绝规则；沿用上游 7.8.6 的数值化/字符串与 `compareIdentifiers` 行为（例如 `1.0.0-9007199254740992` 与 `...993` 在 Number 舍入后比较相等；`...990` < `...991`；`999999999999999999999` 仍为合法标识）。同时对齐上游 `MAX_LENGTH=256`：直接版本（trim 前）超 256 字符、完整比较器（`^`/`~`/`~>`/比较/连字符完整端点）的版本部分超 256 字符均非法；Range 解析前剥离 build metadata；x 范围後附 prerelease 行为保持 r19.11 既有契约，本轮不改变。以 7.8.6 差分确认。
- **既有规则不变**：单独 `^`/`~`/`~>` 非法；空 `||` 分支为 `*`、任一非空分支非法则整体非法；`^0.0.2`、`1.2.x`、`24.x`、复合 AND、`||`、连字符、预发布下界、build metadata；`engines.dsh` 优先、`@deepseek-ai/dsh`/`@deepseek-ai/dsh-*` peers、仅 peer 支持 `workspace:^/~/*`、`includePrerelease:true`。**r19.11 的 bundle→profile→rows→home 合成、多层 group/config.plugins、config 替换/unmount、insert、disabled/name mismatch/last-wins、动态 fail closed、预览/执行前/最终复验与回滚实现未重写、未削弱。**

## 4.18 r19.14 自动备份语义、故障证据、任务锁与小气泡

- 自动备份只允许 `answer-complete` 与 `startup-catchup` 两个来源且只产 `baseline`；`fiber.state=3` 与 no-fiber 仅写 `lastPluginFailure` 诊断（`diagnostic-only`），绝不自动创建任务或 emergency。
- `pendingCatchupBackup` 必须为 `schemaVersion=1`、`eventType=turn/end`、`reasonKind=completed`、`source=session/event`、合法 `eventAt/seq` 的结构化标记；裸 `true`/非法结构忽略并清除；初始化不写标记；恢复冷启动首次抑制补备。
- 四类备份由 `format.js` 的 `BACKUP_DECISIONS`/`BACKUP_KIND_META` 统一判定；文件名后缀、`manifest.kind`、`backupAction`、`source.triggerSource`、展示、清理与健康基线判断一致。空内容（零会话/工作区文件/附件/插件 payload）一律 `BACKUP_EMPTY`，不发布、不清理。
- 恢复前 best-effort 创建 `pre-restore` 快照；空目标跳过并记录，非空快照失败以 `RESTORE_PRE_SNAPSHOT_FAILED` 中止且目标未写。
- 启动图诊断在 `tapIndex` 对实际下发 HTML 与 `clientModules.graph()` 做结构对比，识别条目重定向与原始插件行移除；连同失败页派生 token、loader 失败与救援异常写入 manifest `faultEvidence`；恢复预览/执行重新计算风险列表与 `riskToken`（绑定备份 SHA、插件 id/名称/版本/类别/来源/证据/建议）；正常插件不被标记。
- `/dshm-boot-rescue/disable` 与失败页 `/restore` 通过共享写入门禁与备份/恢复任务互斥，运行中返回 409 `job-busy` 与真实 `job`；写后回读核对并返回 `rowsPath/rowsSha256/verified`；前端从 Host 权威任务状态恢复或释放残留占用。
- 正常页备份/恢复标签旁新增独立“自动备份”小气泡（非 tab，五标签不变），集中展示自动备份设置；备份/恢复界面直接解释四类后缀与 A/B/C 清理范围。

## 4.19 备份格式 v2 与文件级增量链（r19.15）

- **版本与子类型**：`BACKUP_FORMAT_VERSION = 2`、`BACKUP_FORMAT_VERSION_LEGACY = 1`、`BACKUP_FORMAT_VERSIONS = [1, 2]`、`BACKUP_SUBTYPES = ["full", "incremental"]`；顶层 `kind` 仍固定四类（`manual`/`baseline`/`emergency`/`pre-restore`），`baseline` 用 `subtype` 区分全量/增量，`manual`/`emergency`/`pre-restore` 只允许 `full`。旧 v1（无 `subtype`/`incremental`）继续可读取、预览、恢复；校验对 v1 里出现 `subtype`/`incremental` 做拒绝。
- **文件名**：增量基线 `dshm-backup-baseline-inc-YYYYMMDD-HHMMSS-<8位小写字母数字>.zip`，全量基线原名不变；`BACKUP_FILE_NAME_PATTERN` 只允许 `baseline` 带 `-inc`，其他三类严格拒绝 `-inc`；`parseBackupFileName` 返回 `{kind, subtype, incremental}`。
- **v2 全量基线 manifest**：`formatVersion:2`、`kind:"baseline"`、`subtype:"full"`、`incremental:{formatVersion:2, chainId, index:0, isFullBaseline:true}`；`chainId` 为 16–64 位小写十六进制。
- **v2 增量基线 manifest**：`formatVersion:2`、`kind:"baseline"`、`subtype:"incremental"`、`incremental:{formatVersion:2, chainId, index>=1, isFullBaseline:false, baselineFile, baselineSha256, parentFile, parentSha256, localEntries:[...], tombstones:[{entry,sha256}], logicalFiles:[{entry,size,sha256}], storage:{localFiles,localBytes,inheritedFiles,tombstonedFiles}}`。`baselineFile` 必须严格命名且为 `baseline` 全量包；`parentFile` 必须严格命名 `baseline` 包；`index===1` 时父包必须是基线本身；`manifest.incremental` 字段白名单固定，未知字段拒绝。
- **完整逻辑状态 + 增量差异**：`manifest.contents` 仍是完整逻辑状态（会话、附件、工作区文件、`workspaceRegistry`、插件 payload），`incremental.logicalFiles` 必须与 `deriveLogicalEntries(manifest)` 逐项一致（含大小/SHA、无重复、排序）；`tombstones` 只能列出当前 `contents` 中确实不存在的条目且不得与 `logicalFiles` 重叠；`localEntries` 只允许逻辑条目、registry 与 `plugin-inventory.json`；`storage` 四字段必须是非负安全整数；校验会交叉检查 `storage.localFiles`/`tombstonedFiles` 与实际数量。
- **增量 ZIP 内容**：只写 `localEntries` 声明的本地变化文件 + `workspace-registry.json`（如有）+ `plugin-inventory.json` + `manifest.json`；未变化文件由父包继承、删除项写墓碑、已删除/继承文件不写入本 ZIP。`expectedPayloadHashes(manifest)` 对增量只返回 `localEntries` 中的本 ZIP 条目（继承条目由链校验逐成员核对 SHA）；全量/v1 返回全部逻辑条目与 registry。
- **自动增量规划**（`resolveAutoIncrementalPlan`，只读、异常静默回退 full）：
  - `incrementalEvery <= 1` → 永远 full（`cycle-disabled`）；
  - 最新基线为 v1/非 v2 → 新全量链（`legacy-parent`/`no-v2-parent`）；
  - 最新基线链校验失败、不健康、容量异常、元数据不一致 → 新全量链（`chain-invalid:...`）；
  - 最新 `index >= incrementalEvery` → 新全量链（`cycle-full`）；
  - 否则 incremental，`index = 最新 index + 1`，`chainId`/`baselineFile`/`baselineSha256`/`parent` 来自已校验链，`ancestorFaultEvidence` 取整条链每成员 `faultEvidence`。
- **创建**：自动基线在 `createBackup` 中先按 staging 全量计算当前逻辑快照与容量（重建后的完整快照仍做容量校验），再按父包逻辑清单计算 `localLogical` 与 `tombstones`；`localLogical` 与墓碑都为空时，若 registry、插件清单、payload 元数据也未变化则抛 `BACKUP_NO_CHANGES`（409），不发布空增量、不清理；否则写增量 manifest/ZIP。manual/emergency/pre-restore 忽略 `autoIncremental`，永远是独立全量、无 `incremental` 块、无 `-inc` 文件名。成功后 `result` 包含 `formatVersion`、`subtype` 与 `incrementalReport{chainId,index,isFullBaseline,baselineFile,parentFile,localFiles,inheritedFiles,tombstonedFiles,localBytes,chainLength,chainBytesBefore}`。增量 `faultEvidence` 与祖先链合并（当前证据优先，祖先补空/并集）。
- **链容量**：链内 ZIP 总大小受 `MAX_BACKUP_BYTES` 限制；单成员仍受单 ZIP 容量限制；链长度上限 `MAX_CHAIN_LENGTH=5000`。

## 4.20 回答计数、全量/增量周期与自动备份设置（r19.15）

- **设置字段**：`autoBackup` 白名单新增 `answerEvery`（1–20，默认 3）与 `incrementalEvery`（1–20，默认 5），范围常量 `AUTO_EVERY_MIN=1`/`AUTO_EVERY_MAX=20`；默认值 `ANSWER_EVERY_DEFAULT=3`、`INCREMENTAL_EVERY_DEFAULT=5`。新安装与旧默认初始化都会带上这两个字段；旧设置文件缺失时按默认值加载并保留旧开关/清理/保留份数；`GET /backup/api/settings` 返回 `answerEveryDefault`/`incrementalEveryDefault`/两个 `range`；`PUT` 缺省字段沿用当前值（兼容旧客户端），非法值返回 400 `BACKUP_SETTINGS_INVALID`。
- **事件计数**：`handleSessionEvent` 只在 `event.type==="turn/end" && event.data.reason.kind==="completed"` 时继续；`extractAnswerIdentity` 必须能绑定 `sessionId + turn + eventSeq`，缺任一则 `ignored-unidentifiable`（不累计、不触发、记录原因）；`answerSeen` 以 session 为键记录最大事件序号，同一 `session + 最大事件序号` 为重复（`duplicate`），进程重载后仍去重；最多保留 `ANSWER_SEEN_MAX_SESSIONS=200` 个会话。可追溯事件使 `answerCount+1`、写 `lastAnswerCounted`、写结构化待补备标记（`schemaVersion:1, eventType:"turn/end", reasonKind:"completed", source:"session/event", eventAt, seq, sessionId, turn, eventSeq, count`）。
- **触发条件**：`answerCount >= effectiveAnswerEvery(runtime)` 才启动自动备份；未达阈值只累计并显示进度（`lastAnswerStatus.state="counted"`，携带 `count/threshold/remaining`）；阈值到达后若任务运行中则记 `pendingAfterJob`，否则等待会话稳定后启动自动基线；设置保存中到达的事件记 `pendingDuringSettingsSave`/`pendingEvent`，保存完成后最多按新设置补一份；同一时间只有一条应答链（`answerRunInFlight`），期间新事件记 `pendingAnswerRerun`，结束后最多补一份。
- **状态与扣减**：`state.answerCount`、`state.answerSeen`、`state.lastAnswerCounted` 持久化在 Host state 中；自动基线成功发布后只扣除本次任务启动时累计的 `runningAnswerCount`（备份期间新到回答保留到下一轮），且只清除本次任务使用的待补备标记（`marker.seq === runningMarkerSeq`），新标记保留；失败/异常保留计数与标记；手动/紧急/恢复前备份不计入、不重置、不改变自动轮次。
- **启动补备**：延迟 15 秒（`AUTO_DEFAULT_STARTUP_CATCHUP_DELAY_MS`）执行；`startupCatchupDecision` 要求：存在合法待补备标记（未被更晚健康基线覆盖）、`answerCount >= answerEvery`、最近健康基线后确有会话变更；`!pending`/`markerCovered`/`!thresholdMet`/恢复后抑制 → `needed=false`；无法确认会话变更 → `blocked=true`；只因文件时间变化而无待补备标记 → 不触发；启动补备也走 `startAutomaticBackup` 内的阈值硬门槛，不绕过 `answerEvery`；旧版合法待补备标记但无 `answerCount` 时最多按 1 次累计处理，仍受阈值约束。
- **增量进度**：`incrementalProgressSnapshot` 由最新自动基线链头推导 `incrementalEvery`、`chainId`、`headFile`、`headSubtype`、`incrementalsSinceFull`、`nextIsFull`、`nextSubtype`、`nextIndex`、`note`；无基线时下一次视为全量；`answerProgress` 返回 `count/threshold/remaining/thresholdMet/lastCounted/pendingMarker{...}`/`dedupSessions`。完整状态与 `?jobOnly=1` 轻量状态都包含 `answerProgress`/`incrementalProgress`。
- **后台让位**：启动补备延迟 15 秒、启动失败扫描延迟 25 秒（`STARTUP_FAILURE_SCAN_DELAY_MS`），先保证救援首页与任务轮询可用；`startJob` 在完成/失败/异常路径释放写入门禁与任务槽，日志/状态保存失败不得让任务永久占用。

## 4.21 链校验、重建恢复、链感知清理与删除（r19.15）

- **`verifyBackupChain(paths, filePath, options)`**：目标是全量/v1 时退化为单文件完整校验；目标是增量时先检查严格基线命名，沿 `parentFile` 回溯到全量基线（同目录、严格命名、无路径分隔符、防环、`MAX_CHAIN_LENGTH`），逐成员做完整 ZIP/旁文件校验与元数据校验（`chainId` 一致、`index` 连续、`baselineFile/baselineSha256` 指向链首、`parentFile/parentSha256` 指向上一成员、`subtype`/`isFullBaseline` 与 `kind` 一致、文件名 kind/subtype 与 manifest 一致），再校验继承/本地/墓碑闭合、`logicalFiles` 与 `contents` 一致、`storage` 计数一致与链总大小 ≤ `MAX_BACKUP_BYTES`。返回 `{ok, verified, healthy, errors, chain:[{file,name,size,sha256,manifestSha,manifest,pointHealthy,index}], manifest, chainId, index, subtype, kind, filenameKind, filenameSubtype, kindConsistent, subtypeConsistent, logicalFiles, chainFingerprint, chainBytes, createdAt, healthIssues, incompleteSessions, reason}`；`healthy = 链完整 && 目标成员点健康`；`chainFingerprintOf` 对按链顺序的 `{name,sha256,size,manifestSha}` 做 SHA-256。
- **`readBackupHealth` 链感知**：内部调用链校验；返回既有字段并追加 `subtype`/`filenameSubtype`/`subtypeConsistent`/`chainId`/`index`/`chainFiles`/`chainFingerprint`；增量目标健康即整链完整 + 目标点健康。
- **`materializeChainSnapshot`**：目标为全量/v1 时直接返回原文件（`tempDir=null`）；增量为目标时在 `stagingRoot` 下解出基线并逐个应用增量（删墓碑→覆盖本地条目→清理非预期→核对 `stateDir` 恰为期望条目且大小/SHA 一致，越界/符号链接/缺条目/不一致抛 `BACKUP_INTEGRITY_FAILED`），生成独立全量 `snapshot.zip` 与重建 manifest（`subtype:"full"`、独立 `incremental:{formatVersion:2,chainId,index:0,isFullBaseline:true}`、`reconstruction:{chainId,index,members,reconstructedAt}`），写后复验；链校验失败抛 `BACKUP_CHAIN_INVALID`；成功返回 `{ok, zipPath, manifest, reconstructedManifestSha, snapshotSha256, snapshotSize, chain, chainFingerprint, chainResult, tempDir, ...}`，任何异常清理临时目录。
- **恢复集成**（`lib/restore.js`）：`inspectBackup` 先对增量目标 `materializeChainSnapshot`，后续版本/目标/冲突/插件风险/计数/预览都基于重建快照；原始目标的整包 SHA 与 `.sha256` 旁文件另行核对，预览返回 `chain:{isIncremental, chainId, index, chainLength, members, chainFingerprint, snapshotSha256, snapshotSize, baselineFile, parentFile}` 并在 `internal` 冻结 `chainFingerprint`/重建逻辑身份；全量/v1 也返回同形 `chain`（`isIncremental:false`, `chainLength:1`）。`executeRestore` 写入前再次 `verifyBackupChain`（缺失/篡改/断裂 → `BACKUP_CHAIN_INVALID` 422）、比对 `chainFingerprint` 与目标 SHA（变化 → `BACKUP_CHANGED` 409）、再 `materializeChainSnapshot` 并比对重建逻辑身份（不一致 → `BACKUP_CHANGED`）；成功/失败/回滚后一律清理临时目录。其余确认、跨版本、风险令牌、目标全新、预检、复验、回滚、冷重启流程不变。
- **清理（链感知 + 懒校验/缓存）**：`cleanupBackups(runtime, {triggerKind, newBackup, healthCache})` 只处理当前 backupDir 内严格命名文件与 `.sha256`；基线按 `chainId` 分链；保留点=每个成员文件（全量基线或增量均可独立恢复），取最新 `keep.baseline` 个点，命中保留点的链整链保留，否则整链候选删除；manual/emergency/pre-restore 各文件一个保留点；文件名 kind/subtype 与 manifest 不一致受保护。不预先全量校验：先用 `readManifestMetaOnly` 分组/定保留；健康门槛优先信任 `newBackup`（刚由发布复验 + manifest health 完整验证），否则按最新优先校验非候选直到证明存在健康备份（缓存命中复用），仍无则再校验候选，全部失败 → paused（fail closed）；基线候选另要求“候选之外存在已验证健康基线或新备份即健康基线”，否则保护全部基线候选。删除前对候选做完整链/文件校验（缓存）；基线链按新成员→基线反向依赖顺序删除，ZIP 删除失败即停止并保护更早/父成员；ZIP 确认删除才计入 removed，旁文件失败/残留进入 residual/failed(partial)。结果写 `state.lastCleanup`（含 `removed/failed/residual/protected/paused/reason`）。
- **`findChainDependents(paths, filePath)`**：只在当前 backupDir 内检查；沿 `-inc` 文件的 `parentFile`/`baselineFile` 引用关系回溯，不要求链完整；无法读 manifest 的 `-inc` 文件保守视为依赖。
- **`deleteBackup(runtime, filePath)`**：只允许当前 backupDir 内严格命名普通文件、非符号链接；仍被引用 → `BACKUP_IN_USE_BY_CHAIN`（409，附 `dependents`）；先删 ZIP 并确认不存在，再删 `.sha256` 并确认不存在；ZIP 删除失败 → `BACKUP_DELETE_FAILED`（不删旁文件）；ZIP 已删但旁文件失败/未确认 → `BACKUP_DELETE_PARTIAL`（`ok:false`, `fileDeleted:true`, `sidecarDeleted:false`, `residual`）；返回 `fileDeleted/sidecarDeleted/removed/residual`。
- **HTTP 删除**：`POST /dshm-boot-rescue/backup/api/delete`（`confirm:true` 必需，`DELETE_NOT_ALLOWED` 400 拒绝缺路径/越界/未识别名，`CONFIRM_REQUIRED` 400，共存只读 423，只读 503，任务运行中 `JOB_BUSY` 409 附 `job`）；以 job kind `"delete"` 异步执行（先 `findChainDependents` 再 `deleteBackup`），返回 `{ok:true, jobId, poll}`；失败响应保留 `code/file/fileDeleted/sidecarDeleted/residual/dependents`；只有 ZIP 与旁文件都确认删除后才清理 `verified`/`backupOrigins`/`incrementalHead` 并保存 state。

## 4.22 救援首页快路径、懒诊断与失败页 P0（r19.15）

- **`GET /state?view=rescue`（或 `?fast=1`）**：`buildState(runtime, {fast:true})` 使用缓存/后台刷新的已安装插件扫描（`readInstalledPluginEntries(..., {allowStale:true, quickBudgetMs:INSTALLED_SCAN_QUICK_BUDGET_MS})`：120s 内存缓存；缓存缺失/过旧时做默认 350ms 预算的有界快速扫描并返回已得条目，未覆盖部分由 `/diagnostics` 补齐；完整路径缓存 <8s 复用、否则有界 4s 预算扫描），`enrichState(state, runtime, {fast:true})` 只调用备份服务 `buildLightState()`（等同 `?jobOnly=1`，不扫描备份列表、不校验 ZIP），响应 `view:"rescue"`、`fast:true` 与真实时延；失败页首次快速状态后若诊断 idle 会后台触发诊断。停用/恢复写前校验用 `buildState({fast:true, requireInstalledScan:true})`：仍不等待重型诊断/备份列表校验，但等待有界完整插件扫描，避免把尚未扫描到的已知插件误判为不可操作。
- **`GET /diagnostics`**：只读（`?refresh=1` 可请求刷新），首次调用启动有界后台诊断（`ensureDiagnostics`），之后只读状态；固定三阶段 `installed-plugin-scan`/`boot-graph`/`risk-evidence`，每阶段 `{name,label,state:"pending|running|done|failed",startedAt,finishedAt,ms,detail}`，整体 `diagnosisSnapshot` 返回 `{state:"idle|running|done|failed", startedAt, finishedAt, elapsedMs, stages, error, dirty}`；阶段失败如实 `failed` 并写 error/detail，不伪造完成、不显示假进度；总预算 `DIAGNOSIS_OVERALL_BUDGET_MS`，阶段 `runStage` 记录真实耗时。
- **启动图缓存**：`injectRescue` 在注入前分析本次实际下发 HTML（含其他插件改写），按 HTML SHA + `BOOT_GRAPH_CACHE_TTL_MS=60000` 缓存；签名变化重置诊断（`boot-graph-updated`）。
- **轻量状态**：`GET /backup/api/state?jobOnly=1` 返回 `buildJobOnlyState`（`ok/light/job/coexistence/writeAllowed/writeBlockedReason/settings/answerProgress/incrementalProgress/incrementalHead` 等），不扫描备份列表/不重新校验 ZIP；完整状态额外包含 `answerProgress`/`incrementalProgress`/`incrementalHead` 与备份的 `subtype/label/incremental` 信息。
- **任务/写入门禁**：`startJob` 在任务完成、失败、异常及日志/状态保存失败路径都释放写入门禁（`writeGate.owner`）与任务槽，避免按钮永久禁用；任务运行中 `/disable` 与失败页 `/restore` 仍返回 409 `job-busy` 与真实 `job`。
- **前端 P0 状态链**：失败页先渲染诚实壳层（不等待 `/state`、不伪造数据或可用性），再异步填充；紧急备份轮询 `?jobOnly=1` 并绑定 `jobId`（旧 job 不覆盖新提交，连续失配/终态才释放或收养）；任务进入终态后停止轮询并拉取权威快速状态刷新（`refreshEmergencyState({terminalJob})`），`normalizeState` 保留选择/过滤/视图/状态文案；正常面板 `refreshState` 失败时保留上次数据并提示非致命 stale 警告，不把已有数据清空为不可用；`taskBusy` 只认 `model.busy`、提交中任务或 Host 当前 `job.running===true`；写操作后拉取权威快速状态，失败不伪报成功；诊断轮询/合并失败不影响救援操作。

## 4.23 r19.16 缺陷修复：深色小气泡统一、输入/行属性与删除路由端到端（r19.16）

- **范围**：仅缺陷修复，不新增功能；备份格式 v2、增量链、回答计数、设置字段、救援快路径、诊断阶段与失败页 P0 状态链的接口语义均不变（r19.15 的 §4.19–§4.22 继续适用）。服务端仅修复删除路由端到端测试暴露的两处缺陷（真实 `/state` 元数据读取与删除任务 `Error` 分支残留字段，见下），不改变任何安全/删除/恢复语义。
- **深色统一小气泡**：`.dshm-sec-bubble` 由白底改为 `background:#1d232b;color:#fff;font-family:'HarmonyOS Sans',system-ui,sans-serif`，边框/圆角/阴影沿用原约定（`border:1px solid rgba(0,0,0,.18)`、`border-radius:14px`、`box-shadow:0 10px 28px rgba(15,20,26,.2)`）；`.dshm-sec-auto-bubble` 同族深色（`background:#1d232b;color:#f3f6fa;font-family:'HarmonyOS Sans',system-ui,sans-serif`），保留 `max-height:min(42vh,360px)`、`overflow-y:auto`、`overflow-x:hidden` 与内联非遮罩定位，不引入 fixed/absolute/inset；`.dshm-sec-auto-entry[aria-expanded='true']` 保持 `background:#1d232b;color:#fff`（不再翻白）。标题/关闭按钮/卡片/说明文字/提示/按钮/输入框在 `.dshm-sec-auto-bubble` 作用域内使用深色覆盖（其中主要按钮与输入框保留浅色控件以保证对比度）。关闭/焦点/内部点击行为不变。
- **输入与行身份**：`answer-every`/`incremental-every` 输入同时设置 IDL 属性与显式 `setAttribute("min"/"max"/"step")`（并显式 `inputmode="numeric"`）；保留份数输入显式 `min`/`step` 属性；备份行增加 `data-file`（原始文件路径）与 `data-name`（展示名）属性，仅用于精确行身份与测试行匹配，不改变列表/选择/删除 UI 行为。
- **正常面板滚动保持**：沿用 `captureScrollState`/`restoreScrollState`、`focusWithoutScroll` 与 `resetBody: tabChanged || previewChanged || emergencyChanged`（r19.15 客户端实现）；r19.16 修正 DOM 夹具的滚动复位/时序并新增真实 Chromium `scroll-evidence.json` 证据，确认刷新/选中/保存/开合气泡/轮询重绘不跳回顶部，仅真正切换标签/打开或返回预览/切换紧急态显式回到新视图顶部。
- **失败页 P0 与测试根因**：r19.16 未改客户端 P0 逻辑，仅修复 DOM 夹具（后代/子代选择器、固定 sleep 改 waitFor、按 `data-file` 匹配行、部分删除正则、深色期望）与真实 Chromium 合成夹具的 `/delete`/`/disable`/`/inspect`/`/settings` 路径；r19.15 的 11 项 DOM 失败与 2 项真实 Chromium 失败按产品侧/夹具侧归因，断言未删除、未跳过、未放宽。实际通过数以 r19.16 交付说明与 `test-results/` 为准。
- **删除路由端到端**：新增 `test/node/r19.16-delete-route.test.mjs`（2 项），经真实 `apply(ctx)` 路由与临时 `DSH_HOME` 覆盖 `POST /dshm-boot-rescue/backup/api/delete`：确认/路径校验；手动备份删除任务（ZIP＋`.sha256` 旁文件＋`state.verified`/`backupOrigins`/列表清理）；`BACKUP_DELETE_PARTIAL`（旁文件目录占位，如实报告 `fileDeleted/sidecarDeleted/residual`）；回答事件生成全量＋增量链；被引用父包拒绝 `BACKUP_IN_USE_BY_CHAIN`＋`dependents`；先删增量再删全量。
- **真实 `/state` 元数据读取修复**：`readBackupManifestMeta` 在 `lib/backup-service.js` 中使用 `readZipEntry(entry.file, fmt.MANIFEST_ENTRY)` 读取 manifest，但 r19.15 未从 `./zip.js` 导入 `readZipEntry`；真实备份列表因此无法解析 manifest，`kindSource` 回退 `filename-only`、`incremental`/`formatVersion` 为 `null`（真实备份的增量链标签/依赖/子类型信息被隐藏，仅测试夹具的 mock 路径看似正常）。r19.16 补 `import { readZipEntry } from "./zip.js";`，并保持 `readBackupManifestMeta` 返回 `{kind, formatVersion, subtype, incremental:{chainId,index,isFullBaseline,baselineFile,parentFile,localFiles,inheritedFiles,tombstonedFiles}, ...}`，使真实 `/state` 列表恢复 manifest 派生元数据（不改变列表结构/选择/删除逻辑）。
- **删除任务 `Error` 分支残留字段修复**：`buildJobError(source)` 的 `source instanceof Error` 分支此前只复制 `dependents`/`file`（及 restoreReport 转发），丢失 `fileDeleted`/`sidecarDeleted`/`residual`；当 `deleteBackup` 抛出 `BACKUP_DELETE_PARTIAL` 等结构化 Error 时，job.error 无法把“ZIP 已删/旁文件残留/残留列表”持久化给前端。r19.16 在 Error 分支补 `fileDeleted`（布尔）、`sidecarDeleted`（布尔）、`residual`（字符串数组，最多 20 条），与普通对象分支一致；`dependents`/`file` 行为不变。`r19.16-delete-route.test.mjs` 端到端断言 `BACKUP_DELETE_PARTIAL` 的 `error.fileDeleted === true`、`error.sidecarDeleted === false`、`error.residual` 含占位旁文件路径，并断言 `/state` 增量条目的 `subtype`/`incremental.chainId`/`baselineFile`/`parentFile` 与 `kindSource`/`formatVersion` 诊断输出。
- **版本/身份**：`package.json` 1.6.1、`cordis.patch.yml` v1.6.1、`lib/index.js`/`lib/rescue.js`/`lib/backup-service.js` 头 v1.6.1；`lib/index.js` 运行状态为 r19.16 候选（仅缺陷修复，已跑 Node/DOM/真实 Chromium 回归）。**r19.16 外部独立审验尚未执行，r19.16 真机验收尚未执行**。

## 4.17 气泡精简使用说明健康基线警示（r19.13）

- `renderHelp()` 按入口模式选择说明：气泡入口且非紧急时渲染 `renderCompactHelp()`；侧边栏入口或紧急救援状态渲染 `renderFullHelp()`。
- r19.13 在 `renderCompactHelp()` 的步骤列表中、紧接“紧急备份”步骤之后，新增独立条目“紧急备份不等于健康基线。”；该条目由气泡入口真实 DOM 渲染。侧边栏完整说明与紧急救援说明中的现有警示保持不变（两版“重要提醒”均含“紧急备份不等于健康基线。”；紧急版“怎么做紧急备份”仍含“紧急备份包含明文内容，不会标记为健康基线。”）。
- 范围：SemVer、嵌套启用来源/上游补丁合成、恢复/回滚、自动备份/清理、标题缓存、插件 payload/风险确认、预览指纹与跨版本确认均未修改；`lib/client.js` 仅新增该精简说明条目，r19.7 DOM 契约测试补充 compact/full 两处警示断言，真实 Chromium dom-mount 对应断言保持不变。

## 4.15 SemVer 7.8.6 边界修正（r19.11）

- 上游核心 node-semver 精确版本为 **7.8.6**；`semver.satisfies(version, range, {includePrerelease:true})` 差分参考已 vendored 到 `test/reference/semver-7.8.6/`（测试专用，不进入发布包）。
- 单独 `^`、`~`、`~>`（含仅尾部空格）上游 `validRange` 为 `null`，修复后判无效范围/`engine-metadata-invalid`，不再当 `*`；带空格的 `^ 1.5.0`/`~ 1.5.0` 仍正常。
- `||`、`1.2.3 ||`、`|| 1.2.3` 等含空分支的范围按上游解析为 `*`（合法且当前版本满足）；任一非空分支非法（如 `1.2.3 || bad`、`bad ||`、`|| bad`、`|||`）则整个范围无效。空字符串/纯空白范围仍按上游插件包装先判不兼容。
- 保留 `^0.0.x`、x 范围、预发布 `~` 下界、build metadata 忽略、连字符范围、`includePrerelease:true` 等行为；36 版本 × 84 范围共 3024 组合与 7.8.6 差分全部一致，并验证风险分类：可识别的不满足为 `engine-incompatible`，无效范围为 `engine-metadata-invalid`，上游接受的空 `||` 分支不得误报。

## 4.13 跨版本文案（r19.10）

- `CROSS_VERSION_RISK_ITEMS` 中 `no-plugin-restore` → `plugin-restore-limits`；`client.js` 兜底数组同文本；Host 与前端不得出现相反说法。文案明确：仅实际 payload 可用才恢复用户插件安装文件、全部默认关闭、旧备份只有清单不安装、插件外部配置与凭据不恢复、恢复成功不代表插件兼容/安全验收通过。
- `restore.js` 顶部“绝不安装/启用/停用插件”旧注释与 DESIGN/README/MIGRATION 同步改为真实插件恢复边界；DOM/Chromium 覆盖同版本、跨版本、新 payload、旧 inventory-only 文案。

## 6. 恢复执行

`executeRestore(runtime, internal, { onProgress, crossVersionConfirm })`：

1. 预览必须是可恢复状态且无冲突；
2. `restoreMode=cross-version` 且 `crossVersionConfirm !== true` →
   `CROSS_VERSION_CONFIRM_REQUIRED`（409），**在 staging 解压、目录创建、目标写入之前**；
3. 重新计算版本关系，并与 `internal.versionTuple` 逐字段比对；变化时
   `RESTORE_VERSION_CHANGED`（409，消息列出哪一项变化），退化为未知/格式不兼容时返回
   `BACKUP_VERSION_UNKNOWN` / `BACKUP_FORMAT_INCOMPATIBLE`；
4. 复核备份文件路径、大小、整包 SHA-256；
   - 增量目标（`subtype=incremental`）：写入前再次 `verifyBackupChain`（基线 + 全部增量 + 旁文件 + 链元数据 + 继承/墓碑闭合 + 链容量），任一失败在目标写入前抛 `BACKUP_CHAIN_INVALID`；与预览冻结的 `chainFingerprint` 和目标 SHA 比对，变化抛 `BACKUP_CHANGED`；再 `materializeChainSnapshot` 重建独立全量临时快照并核对重建逻辑身份，不一致抛 `BACKUP_CHANGED`；临时目录在成功/失败/回滚后一律清理（见 §4.21）；
5. 重新检查目标全新、目标指纹、映射和冲突；
6. staging 解压并逐条目校验 CRC/大小/SHA-256；
7. 写目标前保存 registry 快照并回读比对；
8. 用内存 journal 记录本次创建的文件/目录和 registry 三态；
9. 写会话、附件、工作区文件和 registry；
10. 以 staging 为可信源做恢复后逐项复验；
11. 成功返回 `needsColdRestart=true` 并设置 `pendingRestart`；失败尽力回滚。

成功报告新增：`restoreMode`、`crossVersion`、`versionLevel`、`sourceVersions`、
`targetVersions`、`versionDifferences`、`crossVersionNotice`、`stage`。
失败报告新增：`restoreMode`、`crossVersion`、`versionLevel`、`sourceVersions`、
`targetVersions`、`stage`；仍含 `code`、`rolledBack`、`noTargetChanges`、`rollbackFailures`、
`rollbackWarnings`、`registrySnapshotPath`、`needsColdRestart`。

跨版本成功提示原文：

> 跨版本恢复写入及文件复验成功。此结果不代表目标核心已通过兼容性验收。必须立即冷重启，并在重启后核对会话、工作区、附件和文件。

**成功不代表冷启动兼容性验收**：文件写入和恢复后复验只证明本工具的文件级一致性，
不证明目标核心能正确打开会话、识别工作区/注册表和附件引用。

## 7. HTTP 契约

### `POST /backup/api/restore`

- 必须 `confirm:true`，否则 `CONFIRM_REQUIRED`；
- 预览为 cross-version 时必须 `crossVersionConfirm:true`，否则
  `CROSS_VERSION_CONFIRM_REQUIRED`（409，且**不创建任务、不删除预览**）；
- `allowVersionMismatch` 等未知字段一律无效，不能替代 `crossVersionConfirm`；
- 预览的版本级别不是 exact/core-mismatch 时按格式不兼容或版本未知拒绝；
- 任务提交后删除对应预览；执行前服务端还会独立重算版本元组。

### `POST /backup/api/backup`（公开接口）

- 只创建 manual；`kind:"baseline"` 或任何非 manual → `BACKUP_KIND_NOT_ALLOWED`（400）；
- 必须 `confirm:true`，否则 `CONFIRM_REQUIRED`（400）；
- 缺省 kind 视为 manual，来源固定 `user-manual`。

### `POST /backup/api/emergency`

- body 可带 `origin: "normal" | "failure-page"`；其他值 → `INVALID_ORIGIN`（400）；
- 映射常量：`user-emergency-normal` / `user-emergency-failure-page`，不接受任意客户端字符串；
- 自动异常抢备（`host-loader-failure`）只由内部 loader 扫描触发，公开接口不能指定。

### `POST /backup/api/delete`（r19.15）

- 必须 `confirm:true`，否则 `CONFIRM_REQUIRED`（400）；
- `file` 必须解析到当前插件 backupDir 内、符合严格命名规则的普通备份文件；旧目录/外部路径/未识别名/符号链接 → `DELETE_NOT_ALLOWED`（400）；
- 共存只读 → `COEXISTENCE_READ_ONLY`（423）；只读 → `READ_ONLY`（503）；任务运行中 → `JOB_BUSY`（409，带真实 `job`）；
- 以 job kind `"delete"` 异步执行：`findChainDependents` 检查引用，仍被后续增量引用 → `BACKUP_IN_USE_BY_CHAIN`（409，带 `dependents`）；`deleteBackup` 先删 ZIP 后删 `.sha256` 并确认；ZIP 删除失败 → `BACKUP_DELETE_FAILED`；ZIP 已删但旁文件残留 → `BACKUP_DELETE_PARTIAL`（`fileDeleted:true, sidecarDeleted:false, residual`）；
- 成功 `202 {ok:true, jobId, poll}`；只有 ZIP 与旁文件都确认删除后才清理 `verified`/`backupOrigins`/`incrementalHead` 并保存 state；绝不伪报已删除。

### `GET /state?view=rescue` 与 `GET /diagnostics`（r19.15）

- `GET /dshm-boot-rescue/state?view=rescue`（或 `?fast=1`）：快速返回基本框架、紧急备份与停用入口所需状态；`enrichState(state, runtime, {fast:true})` 只取 `buildLightState()`（不扫描备份列表/不校验 ZIP），已安装插件扫描用 120s 内存缓存并在后台刷新；响应带 `view:"rescue"`、`fast:true` 与真实时延；
- `GET /dshm-boot-rescue/diagnostics`（只读；`?refresh=1`）：返回 `diagnosis:{state, startedAt, finishedAt, elapsedMs, stages[], error, dirty}`、`bootDiagnosis`、`clientDiagnosis`、`riskEvidence`、`counts`、`installedScan`、`timings`；三阶段真实状态，失败不伪造完成；
- `GET /dshm-boot-rescue/backup/api/state?jobOnly=1`：轻量任务/写入/设置/回答与增量进度状态，不扫描备份列表、不校验 ZIP。

## 8. 前端（lib/client.js）

- 预览：cross-version 显示固定危险提示“核心版本不一致，本次属于跨版本恢复，不属于同版本恢复。”
  + 四项版本对照 + 7 条风险 + 复选框“我已阅读并理解上述跨版本风险”；
- 勾选后仍需再点一次“再次点击确认恢复”才提交，提交带 `crossVersionConfirm:true`；
- 勾选/二次确认绑定 `previewId` + 版本元组；换备份、重预览、版本变化即清除；
- 恢复结果：`ok !== true` 时绝不出现“恢复已完成”；分三支（未写目标 / 已完整回滚 /
  回滚未完成）；跨版本成功显示兼容性未验收提示；
- 手动备份提交 `{kind:"manual",confirm:true}`；紧急备份带 `origin`；
- 安全中心显示自动基线状态（关闭（默认）/已明确开启 + 延迟/间隔/最近来源）、
  触发来源映射、宿主失败诊断（含 `fiber.state=3` 触发条目与 no-fiber 仅诊断结论）。
- 入口：DSHM 侧边栏“安全中心”由 DOM 注入的低频补挂入口打开；浮动气泡是同一面板的快捷入口。
  侧边栏入口只在健康页、Host `/health` 通过且侧边栏 DOM 可挂载时存在；找不到侧边栏时可退化为
  右缘悬浮入口，但用户隐藏气泡后该兜底入口也不得再出现。隐藏气泡只移除气泡 DOM，
  不改变任何安全逻辑或自动任务。
- 五标签页：`救援`、`备份/恢复`、`状态/诊断`、`使用说明`、`气泡设置`；沿用
  `.dshm-sec-tabs` / `.dshm-sec-tab` / `active`，并补 `role=tablist|tab|tabpanel`、
  `aria-selected`、`aria-controls`、`aria-labelledby` 和方向键/Home/End。
  每次只渲染当前标签主体；全局状态提示与任务卡片放在标签内容之外，切换标签不重置任务、
  不重复提交、不中断轮询。
- 两态：正常态默认 `状态/诊断`；`救援`页不渲染停用操作，仅存在历史救援写入时保留必要的
  回滚清理入口（仅状态可写且无任务冲突时可点击，仍走原 `/restore` 与 confirm）。
  真实紧急态默认 `救援`；完整救援操作保留，说明在本页上部，其他标签不重复长文。
- “备份/恢复”标签旁的“自动备份”小气泡（不新增第六标签；入口不是 tab、不参与标签键盘导航）：总开关、回答完成后备份、下次启动补备、`answerEvery`/`incrementalEvery` 阈值、回答计数与增量链进度、清理范围 A/B/C、四类保留份数、保存按钮、来源/损坏原因/回答事件不可用原因、最近触发/清理 removed/failed/residual/protected；不显示周期间隔或每日定时。正常态可编辑，紧急态只读；任务运行中保存禁用，Host 同时返回 409；保存成功后重新读取 Host 权威状态才显示“已生效”。降低保留份数不立即删除的提示固定显示。
- 使用说明：气泡入口为简洁版、侧边栏为详细版，默认折叠；选择/紧急状态仍在原处，失败页救援说明在真实异常时自动展开。
  紧急安全中心的详细说明只在首次进入紧急态时自动展开一次，用户收起后重渲染不得再次展开；
  关闭面板后重新进入可重新默认展开。原“使用注意事项”区块已删除，必要警示并入新说明。
- 恢复结果：摘要直接可见；文件路径、清单和完整报告放入默认折叠的 `<details>`，内容不截断。
- 颜色：背景色/文字色分别提供预设色块（`aria-pressed` + 蓝色边框）和 `#RRGGBB` 输入；
  合法值立即更新预览/真实气泡并同步色块，非法值显示错误且不改变原有效颜色；
  不再使用原生 `input[type=color]`。渲染时捕获/恢复活动输入，避免刷新导致焦点丢失。
- 图片：标准 file input + `FileReader` 在本机页面读取 PNG/JPEG/WebP/GIF，单张 ≤2 MiB；
  读取后用 `Image` 实际解码，只有 `naturalWidth/height > 0` 才提交；MIME 伪造、损坏或
  尺寸无效时显示错误并保留旧图。异步读取/解码带单调递增选择序号，旧回调不得覆盖新图、
  清除后的空状态或更新错误；清除/恢复默认同时使在途操作失效，读取中显示状态。
  图片模式透明、无边框/圆角/内边距/阴影，等比 `contain`、不叠文字、文字仅作 aria/title；
  可清除。图片以受限 data URL 保存到 Host 私有外观文件，不发起网络上传，不进入会话/工作区/备份包。
- 大小：50%～200%，滑块调整真实气泡的宽高/内边距/字号（非 `transform`），可点击区域随盒子同步。
- 气泡外观持久化：新增窄化 `GET/PUT /dshm-boot-rescue/ui-prefs`，只读写
  `$DSH_HOME/dshm-boot-rescue/bubble-ui.json`；字段白名单为
  `text/bg/fg/scale/hideBubble/image`。Host 独立校验文字长度、`#RRGGBB`、50–200 整数、
  布尔 hideBubble、允许类型 data URL、原始 ≤2 MiB、精确 `size`、禁止额外字段/SVG/远程 URL/路径；
  请求体上限 3 MiB。写入用临时文件 + rename 原子替换，单次只保留一份设置；损坏或非法文件
  回退默认并记录不含图片内容的日志，不暂停自动备份/异常检测/救援。
  GET/PUT 均要求本机回环、Host 回环、同源和 `sec-fetch-site`，PUT 复用现有 mutation 校验。
  客户端按字段跟踪 dirty：旧 GET 只填充未修改字段，已修改字段保留本页值；首次 PUT 等待
  本次 GET 完成后再提交完整合并结果，GET 失败时不写入默认快照并显示保存失败；
  当前页面不自动重试初始 GET，用户需刷新页面后重试。
  持久化图片用独立 `pendingStoredImage`/`storedImageToken` 管理：解码期间修改文字、颜色、
  大小或隐藏状态不取消图片，保存负载暂用待解码图片元数据，避免写成 `image:null`；
  只有清除、换图、恢复默认才使待解码图片失效。连续修改串行保存，旧 PUT 不覆盖新状态，
  保存失败显示“本页已生效，但保存失败，重启后可能恢复”。
  图片模式预览与真实气泡同为 `round(48 × scale)`，并显式覆盖 CSS `min-width:88px` /
  `min-height:36px` 为 0；回到文字模式时恢复文字预览最小值。
  不使用任何浏览器持久化存储；只影响外观与显隐，不参与任何安全判定。

### 8.1 r19.15 界面调整

- **小气泡内联化**：`.dshm-sec-auto-layer` 放在标签行与标签主体之间（`position:relative`），小气泡为流式内联区域，与其他气泡同风格（`dshm-sec-bubble dshm-sec-auto-bubble`），不使用 fixed/遮罩层、不遮挡列表、不锁页面滚动；有独立的标题/关闭按钮、内部滚动与 `role="dialog"`/`aria-expanded`/`aria-controls`。重绘时保留小气泡内部滚动位置；普通重绘（保存、刷新、任务进度）保持打开，只有真正切换标签、打开恢复预览、关闭面板时复位；点击面板空白/标签行/内容区关闭，点击小气泡或其入口不触发关闭。
- **四类后缀说明唯一位置**：`renderBackupKindGuide` 只在“备份/恢复”标签页调用一次（`data-role="backup-type-guide"`，含四类后缀、A/B/C 清理说明与 r19.15 增量链/保留份数说明）；小气泡只渲染自动备份设置（`renderAutoBackupSettings`），不再重复四类后缀说明。帮助/状态文案仍保留必要警示。
- **正常态无紧急备份入口**：备份/恢复页的操作区只在 `model.emergency === true` 时增加“紧急备份”按钮（两次点击确认）；正常态只提供“立即备份”（全量 manual）并显示“正常态只有手动备份（全量 manual）；紧急备份只在紧急救援界面/失败页提供”。`startEmergencyBackup` 在非紧急态也拒绝提交。
- **增量标签与链信息**：备份列表项显示 `subtype` 标签（全量基线/增量基线 #index）、依赖的全量基线/父包、链 ID 与序号；预览展示 `chain` 信息（是否增量、链长、成员、基线/父包、重建快照大小/SHA）及“增量链恢复先验证整条链并在临时 staging 重建完整逻辑快照，任一成员缺失/篡改/链断裂会拒绝恢复”的说明；清理范围说明注明保留份数按可独立恢复快照点计算、整链保留、不删仍被引用父包。
- **删除按钮**：每个备份条目提供“删除”按钮（`data-role="delete-backup"`），任务运行中或不可写时禁用；点击先 `window.confirm`，再 `POST /backup/api/delete {file, confirm:true}` 提交为 `delete` 任务；界面以真实任务进度/终态展示成功、`BACKUP_IN_USE_BY_CHAIN` 依赖列表、`BACKUP_DELETE_PARTIAL`/旁文件残留与失败原因，不用本地猜测替代 Host 结果；失败/409/部分完成后拉取权威状态。
- **设置与计数**：小气泡新增 `data-role="answer-every"` 与 `data-role="incremental-every"` 数值输入（1–20，默认 3/5，范围来自 Host 响应并带兜底），保存时校验并随 `PUT /backup/api/settings` 提交；显示 `data-role="answer-progress"`（已累计 X/Y、剩余、待补备标记、最近计数）与 `data-role="incremental-progress"`（当前链、已累计增量、下一次全量/增量、note）；权威目标比对对缺失字段按默认 3/5 归一化。
- **滚动与焦点保持**：`captureRescueScroll`/`restoreRescueScroll`、`captureScrollState`/`restoreScrollState` 在重绘、操作、轮询时保持面板内容、备份列表、小气泡与宿主页面滚动位置；`focusWithoutScroll` 恢复焦点而不滚动；只有真正切换标签、打开/返回预览、切换紧急态时显式回到新视图顶部；标签条只在真正切换标签时 `scrollIntoView`。
- **失败页 P0**：先渲染诚实壳层再异步拉取 `/state?view=rescue`；诊断区按 `/diagnostics` 真实阶段显示状态与耗时；紧急备份轮询 `/backup/api/state?jobOnly=1` 并绑定 `jobId`；终态后拉取权威快速状态并保留选择/过滤/状态文案；刷新失败保留上次数据并提示非致命 stale 警告。

### 8.1.1 r19.16 深色气泡与滚动/测试证据

- **深色统一**：`.dshm-sec-bubble` 与 `.dshm-sec-auto-bubble` 统一深色背景 `#1d232b`、浅色文字（`#fff`/`#f3f6fa`）与 `'HarmonyOS Sans'` 字体；`.dshm-sec-auto-entry[aria-expanded='true']` 保持深色；`.dshm-sec-auto-bubble` 的标题/关闭/卡片/提示/按钮/输入框有深色作用域覆盖；小气泡仍是内联非遮罩区域（`max-height:min(42vh,360px)`、`overflow-y:auto`），关闭与焦点行为不变。`lib/client.js` 的 r19.16 差异仅为这些 CSS 规则、`everyField`/`keepField` 的 `setAttribute("min"/"max"/"step")` 与备份行 `data-file`/`data-name`。
- **滚动保持证据**：正常面板沿用 r19.15 的 `captureScrollState`/`restoreScrollState` 重绘保持逻辑；r19.16 修正 DOM 假节点滚动复位与等待时序，并在 `test/browser/r19.15-ui.chromium.test.mjs` 输出 `test/browser/artifacts/r19.15/scroll-evidence.json`（刷新/开合气泡/气泡内部点击/保存/删除/关闭后滚动值），要求真实 Chromium 计算样式为 `rgb(29, 35, 43)` 背景与 `rgb(243, 246, 250)` 正文色。
- **失败页 P0 证据**：r19.16 不修改客户端 P0 逻辑；DOM 契约（77 项）修正后代/子代选择器、90ms/80ms 固定等待改 `waitFor`、按 `data-file` 精确匹配行、部分删除正则与深色期望；真实 Chromium 合成夹具补齐 `/delete`/`/disable`/`/inspect`/`/settings` 路径。断言未删除、未跳过、未放宽；实际结果以 r19.16 交付说明与 `test-results/` 日志为准。

## 9. 救援与回滚

- 只写 `<profile>/.dshm-plugin-rows.yml`，不回退到 `cordis.patch.yml`；
- profile 无法确认、连接非本机回环、结构无法解析、外部并发修改时 fail closed；
- 写入前保存快照，写后回读校验；
- 标记分三类：活跃（精确标记 + 匹配 id + 严格 `disabled: true` + 无额外缩进字段）、
  遗留（同样精确结构但 `disabled: false`）、异常（id 不匹配/缺行/非法值/额外字段）。
  只有活跃块计入 `disabledByRescue`；
- 恢复只删除活跃精确三行块；遗留块只移除本插件标记注释，保留 id 和 `disabled: false`，
  单独返回 `cleanedMarkers`，不伪报为恢复启用；异常块不自动删除或改写；
- 对遗留精确块再次停用时复用同一块改为 `disabled: true`，不追加重复 id/标记；
- `renderDisableRows()` 在纯函数内部对请求 ids 去重；即使绕过 HTTP 层直接传
  `["x","x","x"]`，也只生成一个标记块，`added/already/reactivated` 不重复计数；
- 空 marker id、同一 id 的两个异常块、重复的保护 id 全部按异常报告且文件字节不变；
  `buildCatalog()` 对重复 id 异常输出 `actionable=false`、`rescueMarkerState="anomaly"` 与原因；
- `/disable` 在匹配到任何标记异常 id 时返回 409 `rescue-marker-anomaly`，不进入写入；
- 客户端保留 id 为空字符串的异常条目，状态计数、统一入口提示与诊断不丢失该类异常；
- 救援列表不再提供行内恢复按钮；失败页底部统一入口按活跃/遗留数量显示，并保留 5 秒二次确认；
- 不自动停用/卸载插件，不删除用户数据；
- 写入/回滚成功后必须冷重启，重启后只读确认是否生效。
- r19.15 性能边界：失败页状态走 `view=rescue` 快路径（缓存/后台刷新已安装插件扫描、轻量备份状态、不扫描备份列表/不校验 ZIP），停止/恢复写前校验也走快路径；重型诊断由 `/diagnostics` 以真实阶段状态懒加载；启动补备延迟 15 秒、启动失败扫描延迟 25 秒，优先保证救援首页与任务轮询可用（见 §4.22）。
- 失败页 P0 状态链：先渲染诚实壳层再异步填充；任务终态后刷新权威快速状态、保留选择/过滤/状态文案；正常面板刷新失败保留上次数据；`taskBusy` 只认真实运行中的任务（见 §4.22、§8.1）。

## 10. 任务与状态

- 备份、校验、预览、恢复、删除共用一个运行中任务槽；重复提交返回 409（`JOB_BUSY` 附真实 `job`）；r19.15 起 `startJob` 在完成/失败/异常路径都释放写入门禁与任务槽；
- 任务状态包含真实 `running`、`failedPhase`、`warnings`、`stateSaveError`、
  `lockReleaseError`，终态后不再显示为运行中；
- r19.15 起删除以 job kind `"delete"` 执行，结果为 `{ok, delete:{fileDeleted,sidecarDeleted,...}, file, name}` 或带 `code/file/fileDeleted/sidecarDeleted/residual/dependents` 的失败；成功/部分完成/失败均按 Host 真实结果展示与落盘；
- 清理不再预先对全部历史备份做完整校验：先用 manifest 元数据分组，健康门槛优先信任新备份（`newBackup`），其余按最新优先懒校验并缓存（`healthCache`）；自动备份任务收尾不再长时间占用任务槽；
- 恢复成功或未确认干净回滚的失败会要求冷重启；
- 成功结果持久化到 state，刷新页面仍可读取。

## 11. 共存与写入权限

- 检测到旧 `dshm-backup` 时只读共存，备份写入、恢复、轮换和基线禁用；
- 只有明确 `absent` 且 profile 可确认时才允许写入；
- 状态未知一律 fail closed；不自动停用/卸载旧插件。

## 12. 当前边界与验收状态

- 包版本 1.6.1；当前为 **r19.16 真机验收候选（仅缺陷修复、不新增功能：深色统一小气泡、失败页 P0 完整界面链的 DOM/真实 Chromium 测试夹具与夹具路由修复、正常面板滚动保持证据、阈值输入 min/max/step 属性、备份行 data-file/data-name、删除路由端到端测试；r19.15 的备份格式 v2 与文件级增量自动基线链、每 N 次有效回答备份一次、增量链验证/重建恢复/链感知清理/依赖检查删除、救援首页快路径与真实阶段懒诊断、失败页 P0 状态链与界面调整保持；r19.14 及之前修复保持）**，
  **不是 r17 候选，不是 stable，不是生产可用**；
- **r19.3 已完成外部独立桌面审验（历史）**：Node 24 核心 135/135、Host `/ui-prefs` 8/8、
  新增真实 Chromium 11 组、原有 Chromium 21/21、60,000 条目长任务通过、契约 167、
  静态 115/1、Python 108/2、原始制品 `npm pack` 17 个并与原始上传 ZIP 逐字节一致。
  这些是**r19.3 的外部独立桌面结果，不能写成 r19.4/r19.5/r19.6 复跑，也不是真机结果**；
- **r19.4 外部独立审验发现“有效块＋异常重复标记没有全部 fail closed”，r19.4 未通过**；
  r19.5 改为先统计全部原始标记行，同一非空 id 出现多次时移除该 id 的全部 active/legacy，
  并保留异常位置/原因；
- r19.6 在 r19.5 基础上补齐空 marker id、同 id 两个异常块、保护 id 重复等边界，修复前端丢弃
  空 id 异常、并让 `/disable` 对标记异常明确返回 409 `rescue-marker-anomaly`；
- r19.7 保留 r19.6 全部修复，新增回答完成/启动补备两来源、独立设置文件与迁移、
  A/B/C 清理与健康备份保护，并升级包版本到 1.3.0；
- r19.8 修复会话省略/扫描失败健康判定、清理/启动补备完整校验、设置保存额外触发与并发窗口、
  前端关闭反馈与任务卡片字体，并将包版本升级到 1.3.1；
- 本轮修改同时涉及运行代码和文档，新 ZIP 必须重新计算 SHA-256 并重新核对发布清单；
  **不能沿用原始 ZIP 的“逐字节一致”结论**；
- **r19.15 与 r19.16 真机验收未执行，r19.15 与 r19.16 外部独立审验亦未执行**；r19.14/r19.13/r19.12/r19.11/r19.10/r19.9/r19.8/r19.7/r19.6/r19.5 亦未执行真机验收；真实侧边栏标题加载、真实插件 loader 禁用效果与冷重启、真实启用行/旧备份覆盖救援插件场景、真实增量链冷重启与恢复、文件选择器、GIF、触摸、大图内存和透明图片呈现仍需设备复核；
- 修订方本机自测（r19.16）：实际通过/失败/跳过项以交付根目录 r19.16 修复说明与 `test-results/` 日志为准，本节不预填未经本轮执行确认的数字；r19.15 历史数字（Node 252/252、DOM 66/77、Chromium 1/3、Python 136/0/0/2）见 `README.md` 测试状态，属于 r19.15 历史而非 r19.16 本轮结果；
- 用户于 2026-12-04 回报：r17 计划内其余手机和平板检验均已通过；自动基线显式开启、间隔、
  轮换、配置损坏四项真机测试按用户决定跳过；因存在跳过项，不宣称 r17 完整真机验收已执行。
  **r17 是历史结果，不能写成 r19.3 验收**；
- 跨版本仅限核心/上游不同但备份格式可识别、会话格式与工作区格式明确且一致的场景；
  核心未知、格式不同、格式未知仍不支持；不承诺任意版本可恢复；
- 跨版本成功不代表冷启动兼容性验收；`allowVersionMismatch` 等旁路无效；
- 自动备份仅两个来源（回答完成/下次启动补备），不实现退出、后台、周期或每日定时；配置/设置损坏不会回退默认开启；Host loader `fiber.state=3` 与 no-fiber 只写诊断，均不自动触发任何备份或 emergency；
- 单会话整文件读、单帧 zstd 完整解压、恢复端整读和长行内存风险仍存在；
- 完整恢复链、主力平板和崩溃后自动回滚未验收；不宣称“绝对安全”或“全部功能已验收”。


## 4.21 增量备份存放方案 A+（r19.17）

### 4.21.1 目录与文件

- 自动基线（`kind:"baseline"`）统一存放在 `<backupDir>/chains/<chainId>/`；每条链目录包含：
  - 全量基线 ZIP 与后续增量 ZIP（沿用 `dshm-backup-baseline[-inc]-YYYYMMDD-HHMMSS-<8位随机>.zip` 命名）；
  - 每个成员 ZIP 的同名 `.sha256` 旁文件；
  - `chain-index.json`（链索引，提交记录）与其 `.sha256`。
- `manual`、`emergency`、`pre-restore` 永远为独立全量，继续平铺在 `<backupDir>` 根目录，不进入 `chains/`。
- 旧 v1 全量包与旧 v2 平铺链继续在原位置识别；旧插件遗留目录永久只读。
- 备份 ZIP 内部格式、manifest（仍为 `formatVersion:2`）与已有 `.sha256` 均不改变；`parentFile`/`baselineFile` 仍为同目录裸文件名，禁止跨链目录引用。
- 链索引字段：`schemaVersion:1`、`layout:"chain-dir-v1"`、`chainId`、`kind:"baseline"`、`formatVersion:2`、`createdAt`、`updatedAt`、连续 `members[{index,name,subtype,size,sha256,manifestSha,createdAt}]`、`head{index,name,sha256}`、`chainFingerprint`、`chainBytes`；只含相对裸文件名，不允许绝对路径或路径分隔符。
- 链索引是提交记录，不是健康证明；健康仍由实际 ZIP、manifest、sidecar 与整链校验决定。

### 4.21.2 发布与提交顺序

- 新链：在 `chains/.tmp-chain-<chainId>-<随机>/` 中生成 ZIP、sidecar、链索引与索引 sidecar，完整复验后通过一次目录 `rename` 发布为 `chains/<chainId>/`，目标存在时拒绝覆盖。
- 追加增量：先验证已有链与索引；新成员按“ZIP → sidecar → 最终路径复验 → 原子提交 chain-index.json”发布；索引提交是成员生效点。索引提交前失败的文件是未提交成员：不进入可恢复列表/不视为健康，并阻止继续追加与自动清理；可通过完整校验后显式重建索引纳入，或显式清理。
- 链目录点前缀临时文件/目录（`.tmp-*`、`.deleting-*`）不参与扫描、不参与保留计数。

### 4.21.3 校验、恢复、删除与截断

- `verifyBackupChain` 对链目录布局验证链索引（JSON 结构 + sidecar SHA + 目录名=chainId + 索引成员与实测链一致）、完整校验全部已提交成员（含 sidecar/manifest），并检查链目录内容白名单；存在未提交成员时 `healthy=false`；索引缺失/损坏/成员不一致/缺父包/缺中间包/目录被改名/符号链接/跨目录引用均 fail closed。
- 任一点预览/恢复先验证整条已提交链；`materializeChainSnapshot` 在 staging 重建 `snapshot.zip` 后从最终路径重新打开校验。备份失败只清理本次备份自己的 staging 目录，不再误删其他任务（例如正在进行的恢复）的 `snapshot.zip`。
- 默认删除单位为整条链：`POST /backup/api/delete` 支持 `scope:"chain"`（整链删除）与 `scope:"chain-damaged"`（显式删除已损坏整链），先原子 rename 到隐藏 `.deleting-*` 再严格删除并回读确认；独立全量仍用原 `{file,confirm:true}` 单文件删除。
- 后缀截断 `scope:"truncate"` 与 `fromIndex`：先把缩短后的链索引原子提交，再删除不再被引用的后缀 ZIP/sidecar；禁止删除父包/中间包却保留后续增量；`fromIndex=0` 由整链删除处理。
- 旧 v2 平铺链不自动迁移、不追加增量；提供显式“迁移此链”/“迁移全部可迁移链”。迁移只移动 ZIP/sidecar，不修改旧 ZIP/manifest/SHA，使用 `.layout-tx` 日志支持前滚、回退与中断恢复；无法证明陈旧/完整的链阻塞而不列为健康。
- 同一 `chainId` 同时出现在平铺根层与链目录时判定布局冲突：不合并、不重复列出可恢复点、不自动删除/追加，自动清理保护。
- `state.verified` 与 `backupOrigins` 的路径键在迁移时同步重映射或在删除/截断后失效；内存元数据/健康缓存相应失效。

### 4.21.4 UI 与保留

- 备份列表按逻辑单位展示：每条自动基线链为一个可折叠顶层分组，链内显示全部可恢复快照点（默认展开点数）；物理文件清单、链技术细节、最近执行操作、四类后缀说明、高级清理项默认折叠，折叠状态保存在前端 `model.collapsed`，轮询/重绘不复位；错误时自动展开对应错误详情。
- 顶层列表上限为 20 个逻辑单位（链分组或独立备份），不再按 20 个物理 ZIP 截断；异常链显示明确原因并禁用预览/恢复；链删除按钮与点级“删除此点及之后”使用内联确认区，不依赖原生 `window.confirm`。
- 保留份数仍按可独立恢复的快照点计算：只要有保留点整链保留，无保留点整链候选删除；保留数允许 0（表示后续清理不保留该类型旧备份，但本次新验证成功的新备份与最后可用恢复点仍保留，保存设置不立即删除）。
- 自动备份总开关默认关闭（新安装/从未明确保存过开关的升级用户）；关闭时不累计回答次数、不创建回答完成标记、不启动启动补备、不执行自动清理；用户明确开启/关闭的选择保留。`answerEvery` 默认 3、`incrementalEvery` 默认 5，范围 1–20。



## 4.22 r19.18 界面布局、触摸滚动与 writer-lock 恢复

### 4.22.1 顶部入口条与自动备份独立浅色子视图

- **顶部入口条**：五标签（`role=tab`）保持为 `救援 → 备份/恢复 → 状态/诊断 → 使用说明 → 气泡设置`；“自动备份”是非 `role=tab` 的辅助入口，位于“备份/恢复”与“状态/诊断”之间。六者同一行横向排列：`.dshm-sec-tabs` 使用 `flex-wrap:nowrap; overflow-x:auto; overflow-y:hidden; touch-action:pan-x pan-y; overscroll-behavior-x:contain`，普通入口 `flex:0 0 auto; white-space:nowrap`，不因字体放大、320px 窄屏或长文字换行、不把“气泡设置”挤到第二行、不裁切；入口条自身显示细滚动条/可横向滑动。
- **默认样式与激活规则**：自动备份入口复用 `.dshm-sec-tab dshm-sec-auto-entry`，`dshm-sec-auto-entry` 只声明 `flex:0 0 auto; min-width:max-content`，不定义独立背景/文字色/阴影/尺寸；默认与其他普通入口同色同层级，激活时统一使用 `.dshm-sec-tab.active`（`#1d232b` 背景、浅色文字）。旧 `.dshm-sec-auto-entry` 黑底与 `.dshm-sec-auto-bubble` 深色作用域被移除。
- **独立子视图**：点击自动备份入口设置 `model.autoView=true` 并渲染 `[data-role="auto-backup-view"][data-section="auto-backup"]` 到普通 `.dshm-sec-body` 内；它替换当前标签内容而不是内联展开/浮层/旧气泡，不新增主导航标签。子视图顶部提供“← 返回备份/恢复”（`data-act="back-to-backup"`），返回后 `model.tab="backup"`、退出子视图、焦点回到备份/恢复标签、无旧层/旧气泡残留；切换任一标签、关闭面板或从备份页打开恢复预览也会退出子视图（预览与自动视图不叠加）。
- **浅色与普通滚动**：子视图使用普通浅色卡片、输入、按钮、提示与 `.dshm-sec-note`；不使用 `auto-layer`/`auto-backup-bubble`，子视图自身不设置内部 `overflow-y:auto` 或固定最大高度。`.dshm-sec-body` 作为面板剩余高度的普通滚动容器：`flex:1 1 auto; min-height:0; overflow-y:auto; overflow-x:hidden; -webkit-overflow-scrolling:touch; touch-action:auto`。基本开关默认展开，回答频率/增量周期/高级清理默认折叠（`model.collapsed` 保持）；展开全部分组后可滚到底部保存按钮；保存提示出现在子视图顶部/页面提示区，任务提示、删除结果仍在 `taskArea`/全局状态区；保存/任务/删除提示插入后主体仍可滚动。
- **触摸与不跳顶**：只有真正切换标签/子视图/预览/紧急态时主体回到新视图顶部；同视图重绘（保存、刷新、任务轮询）保持主体滚动位置与折叠状态。入口激活只通过 `scrollTabBarTo` 调整入口条自身 `scrollLeft`，不调用整页 `scrollIntoView`。从顶部入口条开始的触摸手势：横向由原生 `overflow-x` 处理；纵向由入口条上的 passive 监听判定后转发到 `body.scrollTop`（仅纵向且 body 可滚动时在 `touchmove` 阻止默认），确保“在顶部入口条上纵滑也能滚动页面”，横向滑动不阻断纵向滚动。
- **不能免俗的边界**：桌面 Chromium 的 CDP 触摸拖动只证明合成夹具与真实浏览器触摸事件下的行为；ArkWeb 真机仍需设备验收。

### 4.22.2 writer-lock 恢复链路（r19.18）

- **路径识别**：`runtimeLockCandidates` 覆盖 `<DSH_HOME>/writer-lock`、`<profile>/writer-lock`、`<workspaceRoot>/writer-lock`；`isRuntimeLockTarget`/`isRuntimeLockPath` 支持规范化、`..`、尾斜杠、祖先目录、realpath/符号链接等价与工作区映射后的目标路径。备份扫描和恢复预览/写入/复验共用同一识别逻辑。
- **备份与旧内容排除**：备份扫描通过 `skipAbsPrefixes`/`skipRealPrefixes` 排除候选锁目录；旧/新备份中的锁内容由 `collectRuntimeLockEntries` 统一识别（候选锁路径、插件 payload 中 `writer-lock` 段、工作区相对路径中的锁段及记录特征），在预览冲突/统计中跳过、解包后立即从 staging 剪除、写入阶段跳过、最终复验跳过；变更识别结果会触发 `RESTORE_PREVIEW_STALE`。`counts.workspaceFiles` 不计锁文件，新增 `counts.runtimeLockFiles` 与预览 `runtimeLocks`。
- **不抢占、不误删**：`prepareRestoreWriterLock` 默认**不创建** writer-lock。仅当锁带有效 `owner=dshm-boot-rescue`/`operation=restore` marker 且同进程时接管并在收尾释放；仅当 marker 属于本插件且 PID 明确退出（ESRCH）时隔离（rename 到 `stateDir/quarantine`，不删除）；外部活跃/未知/外部陈旧锁一律保留原状，只输出去重诊断。释放时再次核对 marker token/pid，只删除 marker 与本任务空锁目录，发现其他组件文件则拒绝删除并报告。
- **释放路径**：成功返回前、回滚完成后与 `finally` 兜底均幂等释放本任务接管/持有的锁；释放失败写入 warnings/report，不把已写目标的恢复误判为可回滚失败。`result.runtimeLock` 与 `/backup/api/state` 的 `restore.lastResult.runtimeLock` 保存脱敏诊断（不含 token/文件内容）；日志含 `r19.18 writer-lock：...`、`r19.18 任务锁已获取/已释放` 最小字段。
- **根因证据边界**：manual 与 emergency 全量备份/恢复共用 `createBackup`/`executeRestore` 路径，除 kind/来源外无分支；本机核心没有真机 `writer-lock` 目录锁协议实现，现有 12-20 旧 emergency 备份也不含 `writer-lock`；因此无法唯一归因真机失败是旧备份内容、目标遗留锁还是 Host/更新版核心锁协议。测试使用 `mkdir`/`rmdir` 模拟 Host 锁操作，真实路径、锁内文件、超时/重试与释放时序仍待真机确认。

## 4.23 r19.19 真机宿主 profile writer-lock（`.dshm-writer-lock`）

- **真机更正**：2026-12-20 手机横屏截图与只读检查确认，完整错误为
  `EEXIST: file already exists, mkdir '/data/storage/el2/base/haps/phone/files/dsh/home/profiles/ondevice/.dshm-writer-lock'`；
  该路径为空目录且持续存在。r19.18 的 §4.22.2 候选路径是错误猜测，不识别真实锁；其 `runtimeLock` 诊断的 `absent` 仅表示错误路径不存在。
- **宿主侧关联**：可读核心代码 `@deepseek-ai/dsh-plugin-manager` 的 `change()` 与 `updateBundle()` 会把事务交给
  `globalThis.__dshmProfileWriter(profile.dir, run)`（DSHM 宿主注入），启用/停用/卸载均经此路径；宿主实现位于不可读的 app bundle，无法确认其内部创建/释放与为何留下空目录。手机测试中，可逆重命名该空目录后，启用/停用 `dsh-cache-billing` 均成功且锁未持续残留；清后台重启后未操作插件时锁不出现。
- **候选与路径语义**：`runtimeLockCandidates` 首位为 `<profile>/.dshm-writer-lock`（role=`profile-host-writer`），旧 `<profile>/writer-lock`、`<DSH_HOME>/writer-lock`、`<workspaceRoot>/writer-lock` 仅作兼容；`pathHasWriterLockSegment`/`writerLockSegmentPrefix` 同时识别 `.dshm-writer-lock` 与 `writer-lock`。旧备份/插件 payload 的相对路径出现 `.dshm-writer-lock` 段时整棵子树排除；旧 `writer-lock` 仍按锁记录特征判别。
- **启动与恢复前隔离（唯一允许的自动处理）**：`cleanupStaleHostWriterLock` 与 `prepareRestoreWriterLock` 只对 `<profile>/.dshm-writer-lock` 执行：必须同时满足 ① 目录存在且为空目录；② `lstat.mtimeMs` 早于当前 Host 进程启动时刻（`Date.now() - process.uptime()*1000`，留 2s 余量，证明不是当前进程刚创建）；③ 不存在其他条目/文件/符号链接。满足时 rename 到 `<stateDir>/quarantine/host-writer-lock-*` 并写日志/诊断；不删除。当前进程创建的空锁、非空锁、同名文件/符号链接及外部未知锁一律保留原状并给出诊断警告。
- **不新建宿主锁**：插件不在恢复任务中创建 `.dshm-writer-lock`，也不接管/释放宿主锁；既有 `owner=dshm-boot-rescue:restore` marker 的接管/释放逻辑仅用于本插件遗留锁，保留不变。
- **备份/恢复排除**：备份扫描通过候选路径与 realpath 前缀排除 `.dshm-writer-lock`；default exclusions 增加 `DSH_HOME/profiles/**/.dshm-writer-lock/**` 等；恢复预览/统计、解包剪除、写入、最终复验共用 `collectRuntimeLockEntries` 排除集合；`runtimeLock.primaryPath` 指向真实路径，`preExisting` 记录 `empty`/`mtimeMs`/`state`/`action`。
- **边界**：r19.19 的启动/恢复前隔离依赖“单 Host 进程 + mtime 早于当前进程”的保守判据；若存在外部 DSH 进程同时持锁或锁由当前进程异常留下，不会自动删除，需人工/宿主修复。r19.19 代码尚未在真机安装验收；宿主 `__dshmProfileWriter` 的锁释放实现与空目录首次产生原因仍缺源码/日志证据；因此不宣称宿主根因已彻底修复。测试使用真实路径 `.dshm-writer-lock` 模拟旧备份内容、陈旧空锁（旧 mtime）、当前空锁、非空锁、同名文件、启动接线与恢复 E2E。

## 4.24 r19.19 定向审计修复：证据可信度、诊断准确性与安全一致性

- **失败页循环证据切断**：客户端 `buildFailureDiagnosisPayload()` 不再从 `model.riskEvidence` 回填 `matchedEntryIds`；仅当失败页文本实际匹配条目 id/name/packageName/alias 时才产生 `matches`/`matchedEntryIds`，匹配 token 会进入有限 `hints`。Host `diagnosisHandler` 用当前条目目录核对 token 与条目匹配，并核对 token 确实在 hints 中；裸合法 id、token 不在 hints、token 与 entry 不匹配均拒绝并计入 `rejectedMatches`。只有 Host 校验通过的 `verifiedMatches` 才生成 `failure-page-text` 证据；无真实 token 不生成“客户端启动失败证据/失败页命中”。启动图关联 id 单独保存在 `bootGraphRelatedEntryIds`，不进入失败页文本证据。旧备份/旧运行时中未校验的 `matchedEntryIds` 在合并/恢复时降级为 `historical-derived` 历史提示。
- **启动图结构诊断模型**：`analyzeBootGraph()` 输出四类结构：`implicated`（直接 URL/批次证据的第三方包）、`affectedEntries`（被重定向目标、被删行所有者、字段变化条目等受影响条目）、`redirects`/`batchAnomalies`/`missingRows`/`addedRows`/`fieldChanges`/`unknownDiagnostics` 明细、`unattributedAnomalies`（纯删行、新增行、字段/batch 变化、无法解析内容等未归因异常）。缺失行所有者只进入 affected/unattributed，不自动进入 implicated；纯删行即使没有重定向也报告“检测到启动图行移除，责任插件未确定”。普通第三方条目重定向标签为“客户端条目被重定向到该插件”，仅核心/受保护目标使用“内置/必需”标签；组合同一 URL 混入额外包不再因含目标 id 跳过；检查 `batches`（含 bootstrap URL/声明条目/rev，url）以及 entries 的 rev/inject/external/isolation/immediately 与 URL。新增行即使 URL 自洽也不自动视为正常；无法解析的 URL/字段进入 unknown/diagnostic。该分析是响应级事后结构诊断，不是防篡改/隔离边界；同进程插件可能影响 `clientModules.graph()` 或绕过检测。
- **备份/增量证据 provenance**：`buildFaultEvidence()` 生成 schemaVersion 2 的当前快照证据记录（`currentEvidence`），每条含来源类型、`capturedAt`、角色、插件 id/name、版本、payload SHA（由插件 payload 文件清单计算）、当前状态、chainId/index；Host 分别保留 boot-graph、failure-page-text、host-loader、rescue-anomaly 四类来源。`mergeFaultEvidence()` 当前字段只来自本次快照，祖先证据只进入 `historicalEvidence`（status=historical，保留原始 capturedAt/chainId/index/版本/payload）；旧 schema 的启动图/宿主/救援证据迁为历史，旧失败页提示降级为 historical-derived。恢复侧 `collectFaultRiskEvidence()` 分开返回当前运行时、备份快照、历史证据；当前故障按 id/name 与当前安装版本匹配，版本不同不归到旧备份版本；备份快照证据只有版本/payload 身份匹配且当前未更换版本时才作为强风险（标签含“备份创建时冻结证据（原始时间 ...）”），否则进入历史提示；历史证据不进入 `riskyPlugins`/`riskToken`；无法匹配的当前/备份证据单独进入 `unmatchedEvidence`。`riskToken` 摘要不包含当前运行时时间戳，避免预览/执行漂移。
- **旧 dshm-backup 共存**：`classifyLegacyBackup()` loader 事实优先：loader 条目启用（disabled!==true）时无论 installed/manifest/rows 如何均返回 enabled 且 writeAllowed=false；loader 条目 disabled 返回 disabled，仍保留 installed/registered/rowsDisabled/loaderPresent/loaderDisabled 完整 facts；只有所有事实 known 且能证明不存在/失效时才 absent。rows 解析支持重复 id 的 last-row-wins。
- **重复 rows**：`buildCatalog` 对用户行取最后一行；`renderDisableRows` 以最后一行判定有效状态并返回 `changed`；`/disable` 在有效启用时执行真实写入并回读，返回 `changed:true, verified:true`；有效停用时仍返回 not-actionable；无实际变更时 `changed:false, verified:false`，不暗示新的写入/回读。救援 marker 重复/畸形/截断仍 fail closed。
- **读接口来源校验**：`assertReadRequest` 对 `GET /state`、`GET /diagnostics` 与 `/backup/api/state`、`/backup/api/backups`（复用 `assertSettingsReadRequest`）执行回环 remoteAddress、回环 Host、Origin/Sec-Fetch-Site 校验，非法来源 403；合法同源/回环与失败页紧急读取路径保持可用。
- **文案与边界**：`verified:true` 统一解释为“内容一致性已确认（按字节回读；不代表 loader 已停用，冷重启后确认）”；文档明确启动图能力是事后诊断，不宣称防篡改、隔离恶意插件或覆盖所有注入方式；测试夹具使用真实测试插件 id 作为故障夹具，但生产代码不按名称特判，另有通用换名/组合 URL/batch 对抗测试。r19.19 仍为本地候选，真机安装验收、真实 Chromium 与外部独立审验均未执行。

## 4.25 r19.20 风险列表渲染竞态与可诊断性

- **故障现象**：外部审验以等待真实渲染 3 秒的方式复跑 r19.19 的 DOM 用例，结果 84/85；失败页缺少“直接肇事证据”“受影响条目（非肇事认定）”“客户端条目被重定向到该插件”。r19.19 的本地日志 85/85 与环境结果不一致。
- **根因（产品 + 测试时序，不是 fake DOM 差异）**：`applyDiagnosisData()` 仅在 `diagnosis.state === "done"` 时合并风险证据；r19.19 无条件 `model.riskEvidence = normalizeRiskEvidence(payload.riskEvidence)`。当诊断完成响应为空数组（旧/空诊断语义或 DOM 夹具默认 `riskEvidence: []`）时，state 初始渲染的已验证风险被清空，随后 `renderRiskList()` 隐藏并清空 `[data-role="risk-list"]`。旧 DOM 用例只等待 `POST /diagnosis` 后立即读取文本：本机运行赶在 `/diagnostics` 完成前，故“通过”；外部等待 3 秒让诊断完成，清空稳定发生，故仍失败。3 秒不是修复手段，而是暴露竞态。
- **协议修复**：Host `attachDiagnosisState()` 对 state 写入 `riskEvidenceAuthoritative:true`、`riskEvidenceEmptyAuthoritative`；`diagnosticsStateHandler` 写入 `riskEvidenceAuthoritative:true`、`riskEvidenceEmptyAuthoritative`、`bootDiagnosisAuthoritative:true`。客户端 `adoptIncomingRiskEvidence()`：非空数组 → 替换；空数组 → 仅当两个权威标志同时为真时清空；缺失或非权威空 → 保留已有已验风险并记诊断日志；`bootDiagnosis` 同理（权威或本地尚无数据时替换）。真实 Host 明确返回新的权威空状态时仍清空风险列表；请求完成顺序不再改变结果。
- **渲染与异常留痕**：`renderRiskList()` 找不到节点、`normalizeRiskEvidence()`/`applyDiagnosisData()`/`allRiskGroups()`/`renderRiskList()` 异常时，写入 `window.__DSHM_BOOT_RESCUE_ERRORS__`（最多 50 条，含 scope/message/at）并 `console.warn("[dshm-boot-rescue] …")`，同时 `model.riskRenderError` 记录最近一次错误；不再空 `catch` 静默吞掉。正常路径仍由 `panel.querySelector('[data-role="risk-list"]')` 更新 `innerHTML` 后设置 `hidden=false`，真实 DOM 与测试 DOM 的节点/hidden/textContent 行为一致。
- **测试**：保留 `r19.19 DOM: ...` 原用例与全部文案断言，增加“诊断完成（3/3 阶段）”等待及 `data-evidence-role` 角色、插件 id、建议文案断言；新增 `r19.20 DOM` 用例覆盖非权威空状态保留与权威空状态清空。真实 Chromium 用例使用 state 内 culprit/affected 风险 + 非权威空诊断（模拟外部失败顺序），等待诊断完成后验证两类文本、插件 id、风险列表未隐藏/清空、失败页 POST 的 `matchedEntryIds`/`matches` 为空且 hints 不含启动图 id，并保存截图。既有失败页 P0 真实 Chromium 用例复跑通过。
- **环境与日志对照**：r19.19 原环境命令为 `node --test test/browser/security-center.dom.test.mjs`（Node v22.23.5，jitless，85/85；日志在 r19.19 包内 `test-results/logs/dom-contract.log`）；外部复现为同一用例等待最长 3 秒，失败 84/85。r19.20 修复前以“等待诊断完成”的同一用例在 r19.19 产品上复现失败（`诊断完成后风险列表不得被隐藏`，记录于 r19.20 `test-results/logs/r19.19-dom-repro-fail.log`）；修复后同一用例单独与完整 DOM 均通过。真实 Chromium 142.0.7444.59 headless（Alpine aarch64 musl 构建，隔离 `.chromium-root`，加载 CJK 字体）在 r19.20 上运行 r19.20 风险角色场景与既有 P0 场景均通过；仅代表桌面合成夹具，不是 ArkWeb 真机结果。
- **边界**：不宣称防篡改、隔离恶意插件或覆盖所有注入方式；启动图仍是响应级事后结构诊断；同进程插件可影响 `clientModules.graph()` 或绕过检测；旧/祖先证据仅历史；当前进程遗留空锁需冷重启检查；宿主 `__dshmProfileWriter` 根因未完全确认；外部并发 DSH 进程不保证。r19.20 未真机安装验收、未外部独立审验，不是 stable/生产可用；未上传 GitHub、未创建 tag/Release、未评论 Issue。

## 4.26 r19.21 风险摘要角色、自动勾选状态与真实大备份响应

- **风险摘要与选择状态**：诊断条按 Host 风险证据角色拆分：`疑似故障插件／直接肇事对象` 只包含 culprit（`data-role=suspects`）；affected 单列 `data-role=affected-summary`（“受影响条目，未认定为肇事插件”）；`auto-select-note` 依据真实复选框状态生成：自动勾选时显示 `已自动勾选 N 个直接肇事对象；受影响条目未自动勾选`，手动改选时显示 `已手动调整选择（当前勾选 N 个）`，无 culprit 或仅 affected 时不得出现“已自动勾选”。手动改选、清除选择、刷新/写入重置清除 `autoSelected`；复制诊断分别输出直接肇事、受影响条目、自动勾选/当前选择与风险组角色；affected 永不因摘要/自动勾选被选中。
- **真实大备份响应性**：`GET /state` 完整状态需读取备份列表与 manifest，59,999 条目备份在本机约 12.5s，超过旧 12s 默认请求超时；现将完整状态读取超时放宽到 60s（`?jobOnly=1` 与写请求保持原超时，超时中止仍保留“结果未知”安全提示）。`parseCentralDirectory` 每 2000 条 `await setImmediate` 让出事件循环，避免 4 万/6 万条目解析阻塞 jobOnly 轮询/健康检查。`hashZipEntries` 复用只读文件句柄；store 且 ≤8MiB 的小条目直接读缓冲后执行相同的 local header/方法/名称/extra/CRC32/大小/SHA-256 校验（deflate 及大条目仍流式）。真实 40,000 条目生产链通过（完整套件总耗时约 193s、heartbeat 349ms）；59,999 条目真实长任务单独执行与完整套件均通过（完整套件总耗时约 282s、Host job 约 280.5s、heartbeat 1024ms、退出码 0）。
- **任务 timeout 终态**：600 次失败轮询后进入 timeout 时不再自动 `refreshState`；终态提示保留到用户手动刷新；刷新只允许同一 jobId 恢复，不同 jobId 的 done/failed/running 不覆盖；终态后停止轮询。失败页由救援页显式调用 `__DSHM_SECURITY_CENTER__.open()` 打开的安全中心，在 page-state 再次报告 failure 时保持打开（仅 loading 关闭）。
- **测试与边界**：新增 `r19.21 DOM` 两项用例；真实 Chromium 扩展 r19.20 风险角色断言并修复 r19.9/r19.10/dom-mount 旧契约；dom-mount 36 项均使用真实 Chromium（40k/60k 真实条目与真实校验，未减条目/未替换校验函数）。真实 Chromium 仅桌面合成夹具，不等于 ArkWeb 真机通过；r19.21 真机验收与外部独立审验尚未执行。
