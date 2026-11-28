# FIX_REPORT — r13 详细

> 日期：2026-11-27（Asia/Shanghai）
> r13 是补验与报告校正，不重新设计插件；本机无 Node/Chromium，所有新增执行型测试未运行。

## 1. 实际源码核对

### verify 进度去重

`lib/backup.js` 的 `report()` 实际逻辑：

```js
if (value <= lastProgress && value < 100) return;
lastProgress = value;
```

因此：
- 低于 100 的相同百分比不会重复回调；
- 低于 100 的回退百分比被跳过；
- **100% 不受 `value < 100` 条件限制，允许在已经到过 100 后继续报告**。

r12 文档中“相同百分比不重复”的笼统表述已由 `docs/history/R12-ERRATA.md` 勘误；
r13 未为措辞改任务状态机。`inspectBackup` 的 `reportProgress` 使用同一条件。

### 源码功能改动

- 功能实现未改：后台 verify、真实字节进度、自动轮询、jobId 门控、终态顺序、恢复闸门均保持。
- `lib/backup.js` 只改一条注释为准确条件。
- 新增测试与报告是主要变化。

## 2. r13 新增测试

### 超过 12 秒真实生产链（Chromium，未执行）

- 合成 59,997 个 4 KiB store 附件 + manifest = 59,998 ZIP 条目；
- manifest 紧凑 JSON，约 7.4 MiB，留在 8 MiB 读取上限内；
- 真实 `createBackupService` → 真实 HTTP → 真实 `verifyBackupFile` → 真实 `client.js` → 真实 Chromium；
- 没有 sleep、假百分比、定时器伪造、替换 verifyBackupFile/hashZipEntries/sha256File、假 jobSequence；
- 硬断言 `totalMs >= 12000`，并记录 POST 耗时、总耗时、轮询次数、心跳、原始百分比/宽度序列；
- 若外部环境实测不足 12 秒，该用例应失败，报告必须写“未覆盖 >12 秒”，不得放宽。

### 合成竞态测试（Chromium，未执行）

- 空 job、旧 running、旧 done 依次出现，新绑定 jobId A 不被覆盖且轮询不提前停止；
- timeout 任务只接受相同 jobId 恢复（用页面 setTimeout 压缩轮询间隔制造 timeout，不改生产代码）；
- 无本地任务收养 Host running 并写入 jobId；
- 本地 done 只收养不同的新 running；
- disable/rollback（rescue kind）不被 backup job 覆盖；
- 失败页 emergency 旧 done 不覆盖新提交；
- `renderTaskCard` 纯渲染源码断言（Node 96 项之一）。

这些是合成竞态/源码契约测试，不是真实生产链证据。

## 3. 报告校正

- 生产链实际调用 `makeSyntheticBackupZip(backupFile, 40000)`：40,000 个 1 KiB store 附件 + manifest。
- r12 详细报告的“20,000 条目”是错误的实现描述；保留旧报告，以 `R12-ERRATA.md` 勘误，r13 写 40,000。
- 没有篡改 r12 的测试执行记录；r12 的“未执行”仍是未执行。

## 4. 未执行与边界

- 本机 Node/Chromium 不可用；Node 96、Chromium 15、>12 秒生产链、check.mjs、npm pack 均未执行。
- 外部审查的 r12 包 Node 95/95、Chromium 10/10、check.mjs 153 pass、生产链 8.580 秒不是本机或 r13 结果；
  8.580 秒不满足 >12 秒。
- 恢复闸门仍 `RESTORE_WRITE_GATE.enabled=false`；未做真实备份/恢复/救援/安装/卸载/profile 写入/冷重启。
- 未读取真实 sessions、工作区、备份正文、token、cookie 或私人文件。
- r10 P2-1（大文件整文件读取、同步 zstd、逐行 JSON）仍未解决；内存 journal 不声称崩溃恢复。
