# R12 报告勘误（由 r13 补验发现）

本文件只记录口径勘误，不改写 r12 的测试执行记录，也不把 r12 未执行项变成通过。

1. **真实生产链合成条目数量**
   - r12 实现：`test/browser/dom-mount.test.mjs` 调用
     `makeSyntheticBackupZip(backupFile, 40000)`，即 40,000 个 1 KiB store 附件 + manifest。
   - r12 `docs/history/FIX_REPORT-r12.md` 中“20,000 条目”是错误描述。
   - r13 报告统一写为 **40,000**；旧报告中该错误描述保留，以本勘误为准。

2. **进度去重条件**
   - r12 `lib/backup.js` 的实际条件是：低于 100 的相同或回退百分比被跳过；
     100% 不受该条件限制，允许再次报告。
   - r12 `docs/history/FIX_REPORT-r12.md` 中笼统的“相同百分比不重复”不准确。
   - 源码行为未为了此措辞修改；r13 文档按实际条件表述。
