# 设计说明（r16）

> 本文描述当前代码实际实现和边界，不把设计意图写成已验证结果。
> r16 的恢复开放路径尚未在真机验收；备份/只读校验沿用 r15 基线。

## 1. 形态

- 纯宿主插件，无 `dsh.client`、无静态 inject、零第三方运行依赖；
- `lib/index.js` 负责挂载和路由组合；
- `lib/rescue.js` 负责启动失败页注入、救援 rows 写入与回滚；
- `lib/backup-service.js` 负责备份/恢复服务的任务、状态、HTTP 子路由；
- `lib/backup.js`、`lib/restore.js`、`lib/zip.js`、`lib/format.js`、`lib/util.js`
  分别负责打包、恢复、ZIP、格式和通用文件操作；
- `lib/client.js` 是 webServer `tapIndex` 注入的单文件 UI。

## 2. 备份

- 目标为当前 profile 对应的 DSHM home；
- 排除凭据、临时文件、`.virtfs_metadata`、会话临时文件等已声明规则；
- 备份包内含明文聊天和工作区内容，manifest 只记录插件 name/version 等元数据；
- 打包前汇总容量、条目数、单条目和 manifest 上限；写后重新读取并校验；
- 会话采用两阶段：先只读计算 size/SHA 和结构检查，容量预检通过后重读并比对
  size/SHA/stable，再写 staging；变化时 fail closed 并清理 staging；
- 备份任务和校验/预览/恢复共用单任务槽，避免并发写。

## 3. 校验与预览

- 校验/预览是后台任务（POST 返回 202 + jobId，经 `/api/state` 轮询）；
- 校验逐条目检查大小、CRC32、声明 SHA-256 和整包 SHA-256；有旁文件时再比对；
- 预览确认 manifest、来源核心版本、目标是否全新、路径映射和冲突；
- 预览只在内存保存 30 分钟；内部记录绑定备份文件路径、文件大小、整包 SHA-256、
  manifest 摘要、映射、目标指纹和版本级别；
- 非全新目标、状态未知、exact 以外的版本、冲突或过期预览均不可恢复。

## 4. 恢复（r16 开放）

`RESTORE_WRITE_GATE.enabled=true`。开放不等于跳过检查；服务端独立执行：

1. 显式 `confirm:true`；
2. 预览存在且未过期，`previewId` 对应同一备份路径、大小和整包 SHA-256；
3. 来源核心版本与目标 **exact** 匹配；没有 `allowVersionMismatch` 或改 manifest 版本号的旁路；
4. 预览及执行前都确认目标是全新实例，目标 fingerprint 未变化；
5. 当前没有其他互斥任务，profile/共存门禁允许写入；
6. 重新检查映射和冲突；
7. 解压到 staging，逐条目校验 CRC/大小/SHA-256；
8. 写目标前保存 registry 快照，并回读比对字节/SHA；
9. 用内存 journal 记录本次创建的文件/目录和 registry 三态；
10. 写会话、附件、工作区文件和 registry；
11. 以 staging 为可信源做恢复后逐项复验，registry 用写入前冻结的预期 canonical 内容比较；
12. 成功后返回 `needsColdRestart=true` 并设置 `pendingRestart`；失败则尽力回滚。

回滚只撤销 journal 可证明属于本次恢复的内容；不删除恢复前已存在的未知文件/目录。
失败报告会保留 `rolledBack`、回滚失败、registry 快照路径和报告文本。
内存 journal 不是崩溃恢复日志，进程崩溃后仍需人工核对已落盘快照。

## 5. 救援与回滚

- 只写 `<profile>/.dshm-plugin-rows.yml`，不回退到 `cordis.patch.yml`；
- profile 无法确认、连接非本机回环、结构无法解析、外部并发修改时 fail closed；
- 写入前保存快照，写后回读校验；回滚只删除本插件精确标记块；
- 不自动停用/卸载插件，不删除用户数据；
- 写入/回滚成功后必须冷重启，重启后只读确认是否生效。

## 6. 任务与状态

- 备份、校验、预览、恢复共用一个运行中任务槽；重复提交返回 409；
- 任务状态包含真实 `running`、`failedPhase`、`warnings`、`stateSaveError`、
  `lockReleaseError`，终态后不再显示为运行中；
- 恢复成功或未确认干净回滚的失败会要求冷重启；
- 成功结果持久化到 state，刷新页面仍可读取。

## 7. 共存与写入权限

- 检测到旧 `dshm-backup` 时只读共存，备份写入、恢复、轮换和基线禁用；
- 只有明确 `absent` 且 profile 可确认时才允许写入；
- 状态未知一律 fail closed；不自动停用/卸载旧插件。

## 8. 当前边界

- 恢复写入已在代码中开放，但 r16 新增路径尚未在本机 Node/Chromium 或真机执行；
- 只支持 exact 同核心版本、全新目标、有效预览和显式确认；
- 不支持跨版本迁移、非全新目标覆盖、自动恢复或启动时自动写入；
- 单会话整文件读、单帧 zstd 完整解压、恢复端整读和长行内存风险仍存在；
- 完整恢复链、主力平板和崩溃后自动回滚未验收；
- 不是 stable，不是“绝对安全”或“全部功能已验收”。
