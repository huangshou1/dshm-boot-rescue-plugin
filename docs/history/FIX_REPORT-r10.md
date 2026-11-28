# r10 P0/P1 加固记录（未执行 Node/Chromium）

> 日期：2026-11-27（Asia/Shanghai）
> 范围：`dshm-boot-rescue-plugin第一次修订` 工作树（2026-11-27 由原 `build/rc1-clean-work` 整体迁移）；不涉及真实备份、真实会话、真实 profile 写入或冷重启。
> **本文件不是发布说明，也不代表可安装版本。** 本轮没有 Git commit/tag/push/Release。
> 2026-11-27 20:42：整个工作树已从 `build/rc1-clean-work` 迁移到本目录；旧路径只保留
> `MOVED-TO.md` 指针，不再保留源码副本。

## 1. 环境与基线

| 项 | 值 |
|---|---|
| 工作区 | `<workspace>` |
| 分支/HEAD | **无法核实**：设备策略禁止 `execve`，`git` 不可用；未发现可读 `.git` |
| Node CLI | **不可用**：`<DSHM_HOST_BIN>/node` → `Operation not permitted` |
| Chromium CLI | **不可用**：未安装可执行 Chromium；仅有 WebView/ArkWeb |
| Python | 3.12.14（宿主内嵌 CPython）；`test/python` 可执行 |
| 基线 Python | 89 tests，0 failures，0 errors，2 skipped（静态检查 PASS=97/FAIL=0/SKIP=1；JS 语法解析因无 esprima 跳过） |
| 最终 Python | 89 tests，0 failures，0 errors，1 skipped（静态检查 PASS=103/FAIL=0/SKIP=0） |

说明：本轮为做源码语法校验，在**工作区 `.tmp-agent/`**（非交付源码）临时放置了纯 Python
`esprima 4.0.1`；它使 `tools/check_static.py` 的 JS 语法解析从 SKIP 变为 PASS。该目录不属于
`package.json files`，不会被发布。Python 辅助检查不能替代 Node 24/Chromium/真机验收。

## 2. 逐项问题：复现 / 修改 / 测试

| # | 问题 | 旧代码复现（当前源码） | 修改 | 测试 |
|---|---|---|---|---|
| P0-1 | 早期失败回滚误删 workspace.json | `journal.registryExisted=false` 同时表示“不存在/未读取”；失败发生在 staging/解压前时 rollback 走 else 删除 | `restore.js`：三态 `registryState`、`registryWriteAttempted`、只回滚本次写过的 registry | `test/node/p0-restore-safety.test.mjs`：快照失败、absent 早期失败、未写 registry 回滚 |
| P0-2 | 快照失败降级继续 | 旧代码 `catch (_) { registrySnapshotPath=null; }` 后继续写目标 | 快照写+回读+字节/SHA 比对全部成功才写目标；失败抛 `RESTORE_SNAPSHOT_FAILED` | 同上（executeRestore 真实失败注入 → rollbackRestore） |
| P0-3 | zstd 首帧事件丢失 | 旧 `rewriteSessionCwd` 只用新 header 重建首帧，丢弃首帧换行后事件 | 保留首帧 `header` 之后的全部原明文，后续帧原字节；torn/跨帧 fail closed | 同上（首帧 header+3 事件、header-only、无尾换行、plain、跨帧/ torn） |
| P0-4 | 复验只看 cwd | 旧 `verifyRestore` 只检查 header.cwd | 以 staging 为可信源，逐事件、逐附件/工作区文件尺寸+SHA、registry 复验 | 同上（成功恢复后分别篡改附件/工作区文件/会话事件） |
| P0-5 | 锁损坏可抢占 / release 删他人锁 | 旧代码 parse 失败 `stale=true`；release 直接 unlink | owner token、损坏/不可读 fail closed、claim 互斥清理、release 只删自己的锁并返回结果 | 同上（损坏锁、owner mismatch、stale 清理） |
| P1-1 | 容量口径/90% 复验不一致 | 会话未预检；manifest > 8 MiB 时 writeZip 接受、写后 `readZipEntry` 在 90% 才 ZIP_LIMIT；verifier 未检查全部条目/归档大小 | `backup.js`: 统一 limits 预检；`zip.js`: 可注入 limits、归档/条目/总大小同口径；`format.js`: manifest 大小/前缀/可选字段校验 | `test/node/backup-capacity.test.mjs`（小上限注入，真实 createBackup/verify） |
| P1-2 | 任务 running 丢失 | `jobSnapshot` 不含 `running`；重开页面无法识别运行中任务 | `backup-service.js`: 返回真实布尔 running + failedPhase/警告 | `test/node/job-api.test.mjs` |
| P1-3 | verify/inspect 同步 12s 中止 | POST 内同步 await，客户端 12s AbortController | 后台任务；只读任务共存只读可用；预览在 done 前注册；Abort 显示“结果未知” | 同上 |
| P1-4 | 恢复失败报告易失 | `finalizeJobState` 遇 error 直接 return；state 保存失败静默 | 结构化 lastRestore（rolledBack/回滚失败/快照/reportText）；state 保存失败进入 job/diagnostics | 代码审查 + Python 断言；Node 用例覆盖 job 状态 |
| P1-5 | 前端轮询/失败呈现 | 无 in-flight/generation；失败仍可能显示不确定动画；90% 旧文案 | `client.js`: single-flight、generation、关闭失效、失败阶段标签、静态失败进度、只读任务结果 | 无 Chromium 本机执行；需外部复跑 |
| P2-3 | rows/patch-fallback 契约冲突 | 旧 `resolveTarget` 可转 `patch-fallback` | 严格 rows-only：解析失败只读 `rows-invalid-readonly`；文档同步 | `test/python/test_dshm_composition_model.py`、`test/node/incident-regression.test.mjs` 已更新 |

## 3. “90% + 字节超限”代码证据

已由代码路径确认（非真机日志）：

1. `manifest.json` 由 `JSON.stringify(manifest)` 生成；`readZipEntry` 默认上限 8 MiB。
   旧流程在打包前不检查 manifest 大小；若 manifest 超过 8 MiB，`writeZip` 可成功，
   写后 90% 的 `verifyWrittenZip → readZipEntry` 才抛 `ZIP_LIMIT`（消息含字节上限）。
2. 旧 `verifyWrittenZip` 未检查“全部条目解压总大小/归档文件大小”，而 `writeZip` 有
   `MAX_ARCHIVE_BYTES`；存在写端接受、读端拒绝的口径差。
3. 会话字节未在 staging 前预检，可能到打包/写后才失败。
4. 前端：旧 `jobSnapshot` 无 `running`；失败/中断时若仅保留 90% 进度且无 `failedPhase`，
   面板可能继续显示旧阶段或不确定动画。

已排除/未证实：

- 没有证据证明真实事故确实超过 4 GiB；不得把该反馈写成“已确认超限”。
- 没有截图/原始请求/console，无法确认红字具体文案、HTTP 状态或目标文件。
- 未在真机复现 90% 失败，也未读取真实备份正文。

## 3b. 兼容性影响

- `/backup/api/verify` 与 `/backup/api/inspect` 由“POST 内同步返回结果”改为
  “202 + `jobId`，结果经 `/backup/api/state` 的 `job.result` 读取”。这是用户明确要求的
  后台任务改造；面板已同步适配，旧的外部调用方需要改为轮询。
- `inspectBackup(runtime, file, options?)`、`verifyBackupFile(paths, file, options?)`、
  `writeZip(file, entries, limits?)` 增加的是可选参数，旧调用不变。
- `acquireLock()` 的 `release()` 现在返回 `{ok, released, reason, error}`；旧调用忽略返回值
  仍可工作，但不再静默吞掉释放失败。
- 恢复写入服务端安全闸门 `RESTORE_WRITE_GATE` 是**故意关闭**的；不是兼容性回退。

## 4. 未执行/未解决

- **Node 24 测试未执行**：`test/node/p0-restore-safety.test.mjs`、`backup-capacity.test.mjs`、
  `job-api.test.mjs` 及原有 Node 测试均未在本机运行；不得写成通过。
- **Chromium 测试未执行**：无 Chromium 可执行文件。
- **真机恢复/救援/冷重启**未执行（按授权禁止）。
- P2-1 大文件优化（整文件 readFile/同步 zstd/逐行 JSON）未做；仅记录方向。
- 持久化崩溃 journal 未实现：内存 journal 不等于崩溃自动回滚，文档已注明。
- `no-fiber` 仅是待验证信号，未据此宣称 Node 退出根因。
- “卸载旧备份后 Node 退出”事故未修复、未复现。
- 恢复写入保持 fail closed：`RESTORE_WRITE_GATE.enabled=false`，服务端 503。

## 5. 安全与数据边界

- 所有测试只用 `mkdtemp` 合成 home/core/会话/附件/工作区；未读取真实 sessions、attachments、
  workspace.json、备份正文或 token/cookie。
- 未执行任何真实备份/恢复/救援写入、插件安装/卸载、profile 配置写入或冷重启。
- 未创建 Git commit/tag/push/Release。
