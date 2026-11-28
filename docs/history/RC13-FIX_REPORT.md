# FIX_REPORT — r13（当前）

> 日期：2026-11-27（Asia/Shanghai）
> 范围：`dshm-boot-rescue-plugin第一次修订` 工作树。
> **本轮是 r12 补验与报告校正，不是插件重新设计。**
> 本机仍无可用 Node/Chromium：真实生产链、超过 12 秒用例、Chromium 全量用例均未在本机执行；
> 不得把外部审查结果写成本机通过。`RESTORE_WRITE_GATE.enabled=false` 不变。
> r12 摘要保留在 [docs/history/RC12-FIX_REPORT.md](docs/history/RC12-FIX_REPORT.md)；
> r12 口径勘误见 [docs/history/R12-ERRATA.md](docs/history/R12-ERRATA.md)；
> 本轮细节见 [docs/history/FIX_REPORT-r13.md](docs/history/FIX_REPORT-r13.md)。

## 1. 源码核对与修改

- **功能源码未重写**：未改 verify 后台任务、真实字节进度、轮询/终态、jobId 门控或恢复闸门。
- `lib/backup.js` 仅修正一条进度注释，使其与实现一致：
  “低于 100 的相同/回退百分比跳过；100 允许重复报告”。任务状态机未改。
- 新增/扩展测试源码：
  - 真实生产链新增“超过 12 秒”用例：59,997 个 4 KiB store 条目 + manifest = 59,998 ZIP 条目，
    manifest 使用紧凑 JSON 以留在 8 MiB 上限内；真实 createBackupService、HTTP、verifyBackupFile、
    client.js、Chromium、真实条目哈希和整包 SHA；硬断言总耗时 ≥ 12,000ms。
  - 合成竞态测试补充：空 job/旧 running/旧 done 不覆盖新 jobId；timeout 仅同一 jobId 恢复；
    无本地任务收养 Host running；done 任务只收养不同的新 running；disable/rollback 不被 backup
    job 覆盖；失败页 emergency 旧 done 不覆盖新提交；renderTaskCard 纯渲染源码断言。
- **没有加入 sleep，没有固定百分比或定时器伪造进度，没有替换 verifyBackupFile/hashZipEntries/
  sha256File，没有用假 jobSequence 冒充真实生产链。**

## 2. 报告口径修正

- 真实生产链测试源码实际为 `makeSyntheticBackupZip(backupFile, 40000)`，
  即 **40,000 个 1 KiB store 附件 + manifest**；r12 详细报告中“20,000 条目”是错误描述，
  r13 按源码写为 40,000，旧报告不改测试执行记录，以 `R12-ERRATA.md` 勘误。
- `verifyBackupFile`/`inspectBackup` 的进度过滤实际是：低于 100 的相同或回退百分比跳过，
  100% 不受该条件限制；不得笼统写成“所有相同百分比都不重复”。源码行为未因此修改。

## 3. 未执行/边界

- 本机 `node`、`npm`、`git` 仍被系统策略拒绝；无 Chromium/`CHROMIUM_BIN`。
- Node 96 项、Chromium 15 组、超过 12 秒真实生产链、`tools/check.mjs`、`npm pack --dry-run`
  **本机均未执行**。
- 外部审查曾得到 r12 包 Node 95/95、Chromium 10/10、check.mjs 153 pass、生产链 8.580 秒；
  这些不是 r13 新增用例的本机结果，也**不满足 >12 秒要求**。
- 未做真机写入/恢复/救援/安装/卸载/冷重启/发布；未读取真实 sessions、工作区、备份正文、
  token、cookie 或私人文件。r10 P2-1 和内存 journal 非崩溃回滚的限制继续保留。
