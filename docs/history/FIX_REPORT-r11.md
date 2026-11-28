# FIX_REPORT — r11 源码修复详解

> 日期：2026-11-27（Asia/Shanghai）
> 本轮没有 Node 24/Chromium/真机执行结果；以下“修复”均为源码层面，配套测试已写入但未本机执行。
> 未创建 Git commit/tag/push/Release，未安装/卸载插件，未写真实 profile，未冷重启。

## 1. 恢复后 workspace.json 内容复验

### 旧问题

`verifyRestore()` 只做：

- `readWorkspaceRegistry()` 可读、结构合法；
- 每条工作区记录 path 是绝对路径、sessionIds 是数组。

它没有比较“最终 registry 是否等于本次恢复应写入的内容”。因此把目标 registry 替换成
结构合法的空 registry 仍会通过。

### 修复

- `executeRestore()` 在写目标 registry **之前**生成：
  - `expectedRegistryText = JSON.stringify(registry, null, 2) + "\n"`；
  - `expectedRegistryCanonical = canonicalRegistryJson(registry)`；
  - 存入 `journal.registryExpectedCanonical` / `journal.registryExpected`；
  - 随后才 `writeFileAtomic()`。
- `verifyRestore(runtime, manifest, mapping, ids, stagingDir, expectedRegistry)`：
  - 有执行期预期时直接使用；
  - 没有时调用 `buildExpectedRegistryFromStaging()`：从已校验 staging 的
    `workspaceRegistry` 原文 + manifest 的 skipped sessions 用同一个
    `fmt.rewriteWorkspaceRegistry()` 重建；不读取目标文件当预期。
- 比较方式：递归按键排序的 canonical JSON，覆盖 `global`、`tables.workspaces`、
  每个工作区的 `path/title/sessionIds/createdAt/updatedAt` 及其他实际字段。
  JSON 格式/键顺序不影响比较，内容完整参与。
- 失败时输出定位差异（global 字段、缺/多工作区、工作区内容不同），最多 6 项；
  不输出聊天内容或凭据。
- 无 registry 的备份（workspace registry 为空）由生产路径传入执行期预期；
  测试入口无法独立重建时 fail closed，报告“无法建立独立预期”。
- 原有会话逐事件、附件/工作区文件尺寸+SHA、registry 结构检查全部保留。

### 新增对抗测试

`test/node/p0-restore-safety.test.mjs`：

- 正确恢复且 registry 未变 → 通过；
- 合法空 registry → 失败；
- 删除工作区（global/table 同步清空，结构合法）→ 失败；
- 修改工作区 path → 失败；
- sessionIds 漏项 / 错误项 → 失败；
- 损坏 JSON / 文件缺失 → 失败；
- 每次篡改后恢复原文再次通过。

## 2. 快照错误契约

### 旧问题

```js
var rollbackDir = join(paths.stateDir, "rollback");
await util.ensureDir(rollbackDir);   // 在 try 外
try { ... } catch { ... RESTORE_SNAPSHOT_FAILED ... }
```

`rollback` 已是普通文件时，`ensureDir` 抛原始 EEXIST，`executeRestore` 返回
`code:"EEXIST"`，不是约定的 `RESTORE_SNAPSHOT_FAILED`。

### 修复

- `snapshotPath` 计算移到 `try` 外（纯字符串）；
- `ensureDir(rollbackDir)`、`writeFileAtomic`、`readFile`、文本/SHA 比对全部纳入同一
  `try`；
- 任一失败统一抛 `RESTORE_SNAPSHOT_FAILED`，并设置 `error.cause` 保留底层原因；
- `RESTORE_SNAPSHOT_INVALID`（回读内容不一致）保持明确错误码；
- 该块结束后才进入目标目录/会话/附件/工作区写入；快照失败仍然中止；
- 不把后续目标写入错误归类为快照失败。

测试 `snapshot failure aborts...` 继续断言：code、原 registry 字节、无目标会话目录、
`noTargetChanges:true`、不降级继续。

## 3. 回滚测试夹具

- `rollbackRestore only touches workspace.json...` 在写
  `storages/workspace.json` 前先 `mkdirSync(dirname(...), {recursive:true})`。
- 修复后测试真正执行 `rollbackRestore` 的三态分支，而不是在夹具阶段 ENOENT。
- 未删除测试、未跳过、未放宽断言、未改生产逻辑迁就夹具。

## 4. verify 错误详情前端显示

- 正常页与失败页的 `renderTaskCard()` 均改为：
  `done || failed || timeout` 时渲染 `taskResultText(task)`。
- `taskResultText()` 的 failed 分支拼接 `task.verify.errors`（最多 5 条），
  再拼接 `task.error.reportText`。
- 结果仍通过 `escapeText()`/`esc()` 写入 HTML；不使用未转义注入。
- 保留：自动轮询、90% 静态进度、失败阶段标签、关闭面板停止、重开恢复轮询。

浏览器测试新增（`test/browser/dom-mount.test.mjs`）：

- verify 进度 10/40/80/90，最终 failed + `failedPhase:"verifying"`；
- 面板文本包含 `synthetic SHA mismatch` 与第二条合成错误；
- 包含“失败于写后校验”；
- 关闭面板后轮询停止，重开后恢复。

## 5. 任务终态发布顺序

### 旧问题

`finally` 先执行：

```js
job.running = false;
job.finishedAt = util.nowIso();
```

然后才释放锁、保存 state、补充 `stateSaveError/lockReleaseError/warnings`。调用方可能先看到
`running:false` 且没有收尾错误，随后才出现错误。

### 修复

- `finally` 内先保存 `terminalPhase`，设置 `job.finalizing=true`、`job.phase="finalizing"`，
  **保持 `running=true`**；
- 锁释放、state 保存、错误/警告归集全部在这个阶段完成；
- 内层 `finally` 再一次性发布：
  - `job.finalizing=false`
  - `job.running=false`
  - `job.finishedAt=nowIso()`
  - `job.phase=terminalPhase`
- 收尾异常被 catch 记录到 warnings；内层 finally 仍发布终态，不会永久 running。
- `progress()` 在 finalizing 阶段拒绝覆盖阶段/消息。
- `jobSnapshot()` 增加 `finalizing`；前端阶段标签增加“收尾中”。

新增 `test/node/job-finalization.test.mjs`（3 项）：

1. 正常任务终态无错误；
2. `state.json` 变成目录注入 state 保存失败：第一次 `running:false` 即含
   `stateSaveError` + warning；
3. 任务运行中把锁替换为其他 owner：第一次终态即含 `lockReleaseError` + warning。
   不等待额外时间，不 mock startJob/saveState/锁。

## 6. 文档同步

- 顶层 `FIX_REPORT.md`/`TEST_REPORT.md` 改为 r11 当前状态索引；
- RC6 原文保存为 `docs/history/RC6-FIX_REPORT.md`、`RC6-TEST_REPORT.md`，未经改写；
- 新增本文件与 `docs/history/TEST_REPORT-r11.md`；
- `test/node/README.md` 更新当前测试数量/入口，历史 45/45 标注为旧版本外部结果。

## 7. 未解决/未验证

- Node 24 测试未执行（CLI execve 被系统拒绝）；
- Chromium 测试未执行（无可执行 Chromium）；
- `tools/check.mjs`、`npm pack --dry-run` 未执行（依赖 Node）；
- 真机恢复/救援/冷重启未执行；
- 恢复写入仍 fail closed（`RESTORE_WRITE_GATE.enabled=false`）。
