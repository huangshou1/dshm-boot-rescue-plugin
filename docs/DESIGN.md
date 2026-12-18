# 设计说明（r19.14 真机验收候选）

> 本文描述当前代码（包版本 1.5.0 / r19.14 真机验收候选：自动备份触发/来源类型与空备份修复、启动图/失败页故障诊断与恢复风险证据、紧急备份任务锁与停用、独立自动备份小气泡与四类后缀说明；r19.13 及之前修复保持不变）的实际实现和边界，
> 不把设计意图写成已验证结果。当前**不是 r17 候选，不是 stable，也不是生产可用版本**。
> r19.4 外部独立审验发现重复标记未全部 fail closed，r19.4 未通过；r19.5 修复重复标记全量
> fail closed，r19.6 收口异常边界；r19.7 保留 r19.6 全部修复并新增自动备份/清理；
> r19.8 修复健康判定、完整校验、设置保存与前端提示缺陷；r19.9 新增向后兼容的会话标题缓存重建与用户插件恢复（默认关闭/风险警示/独立确认）并升级到 1.4.0；
> r19.10 修复有效启用行绕过默认关闭、把 profile/rows/救援插件/核心纳入预览指纹、默认关闭改为最终复验后动态判定、插件版本兼容对齐上游 semver includePrerelease:true，并修正跨版本文案；
> r19.11 修复嵌套 group config 与预设 config.plugins 启用行绕过默认关闭，按上游 applyPatches 语义合成目标启用树并在预览/执行前/最终复验复用，修复 SemVer 单独运算符与空 `||` 分支边界；
> r19.12 仅修复 SemVer 核心版本字段 major/minor/patch 与范围展开 +1 的安全整数边界（9007199254740991/9007199254740992、超安全 major/minor/patch、范围越界/递增溢出），不重写或削弱 r19.11 已通过的嵌套启用/回滚实现；
> r19.14 修复自动备份只允许回答完成与合法启动补备两个来源且只产 baseline（删除 Host loader state=3 自动 emergency，改为仅诊断）、待补备标记结构化可追溯、空备份 BACKUP_EMPTY、四类备份单一判定与 pre-restore、启动图篡改/失败页/loader 证据进入 manifest 与恢复风险令牌、任务锁与停用/恢复互斥、自动备份小气泡与四类后缀说明；r19.13 的气泡入口健康基线警示保持不变；
> r19.5/r19.6/r19.7/r19.8/r19.9/r19.10/r19.11/r19.12 尚未经过外部独立桌面复跑，且**真实 DSHM／ArkWeb／HarmonyOS 真机验收仍未执行**。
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
- “备份/恢复”标签内新增“自动备份与清理”卡片（不新增第六标签）：总开关、回答完成后备份、下次启动补备、
  清理范围 A/B/C、四类保留份数、保存按钮、来源/损坏原因/回答事件不可用原因、最近触发/清理 removed/failed/residual/protected；
  不显示周期间隔或每日定时。正常态可编辑，紧急态只读；任务运行中保存禁用，Host 同时返回 409；
  保存成功后重新读取 Host 权威状态才显示“已生效”。降低保留份数不立即删除的提示固定显示。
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

## 10. 任务与状态

- 备份、校验、预览、恢复共用一个运行中任务槽；重复提交返回 409；
- 任务状态包含真实 `running`、`failedPhase`、`warnings`、`stateSaveError`、
  `lockReleaseError`，终态后不再显示为运行中；
- 恢复成功或未确认干净回滚的失败会要求冷重启；
- 成功结果持久化到 state，刷新页面仍可读取。

## 11. 共存与写入权限

- 检测到旧 `dshm-backup` 时只读共存，备份写入、恢复、轮换和基线禁用；
- 只有明确 `absent` 且 profile 可确认时才允许写入；
- 状态未知一律 fail closed；不自动停用/卸载旧插件。

## 12. 当前边界与验收状态

- 包版本 1.5.0；当前为 **r19.14 真机验收候选（自动备份语义/空备份/故障证据/任务锁/小气泡与四类后缀说明；r19.13 气泡入口健康基线警示与之前修复保持）**，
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
- **r19.14 真机验收仍未执行**，r19.13/r19.12/r19.11/r19.10/r19.9/r19.8/r19.7/r19.6/r19.5 亦未执行真机验收；真实侧边栏标题加载、真实插件 loader 禁用效果与冷重启、真实启用行/旧备份覆盖救援插件场景、文件选择器、GIF、触摸、大图内存和透明图片呈现仍需设备复核；
- 修订方本机自测（r19.14）：Node **v22.23.5** 全套 **238/238**、DOM 契约 **60/60**、Python **115 项**（0 失败、0 错误、2 跳过）、`check.mjs` **189 通过/0 失败**、`check_static.py` **136 通过/0 失败/1 跳过**（esprima 不可用）、`npm pack` 17 个发布文件；真实 **Chromium 149.0.7827.53** 下 r19.9 **4/4**（含 r19.14 小气泡/四类后缀/320px+20px 字体）、r19.10 **5/5**、r19.11 **1/1** 通过并生成/核对真实截图；**dom-mount 全量未完成**：一次全量运行在长任务期间触发 UML 会话死亡（日志未落盘）；已分批单独实测 **17/36 项通过**（含 r13/r14 timeout 与任务锁、r13 rescue/disable、r19.14 诊断、r17 恢复结果、五标签与任务卡位置），其余 19 项本轮未取得结果；**真机验收未执行**；详见 `README.md` 测试状态与 r19.14 修复说明；
- 用户于 2026-12-04 回报：r17 计划内其余手机和平板检验均已通过；自动基线显式开启、间隔、
  轮换、配置损坏四项真机测试按用户决定跳过；因存在跳过项，不宣称 r17 完整真机验收已执行。
  **r17 是历史结果，不能写成 r19.3 验收**；
- 跨版本仅限核心/上游不同但备份格式可识别、会话格式与工作区格式明确且一致的场景；
  核心未知、格式不同、格式未知仍不支持；不承诺任意版本可恢复；
- 跨版本成功不代表冷启动兼容性验收；`allowVersionMismatch` 等旁路无效；
- 自动备份仅两个来源（回答完成/下次启动补备），不实现退出、后台、周期或每日定时；配置/设置损坏不会回退默认开启；Host loader `fiber.state=3` 与 no-fiber 只写诊断，均不自动触发任何备份或 emergency；
- 单会话整文件读、单帧 zstd 完整解压、恢复端整读和长行内存风险仍存在；
- 完整恢复链、主力平板和崩溃后自动回滚未验收；不宣称“绝对安全”或“全部功能已验收”。
