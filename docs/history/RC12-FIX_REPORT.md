# FIX_REPORT — r12（当前）

> 日期：2026-11-27（Asia/Shanghai）
> 范围：`dshm-boot-rescue-plugin第一次修订` 工作树。
> **状态：源码修复完成；本机仍无法执行 Node 24/Chromium；真实生产链与新增浏览器用例未在本机执行。**
> 未做真机写入/安装/重启/发布，`RESTORE_WRITE_GATE.enabled=false` 保持不变。
> r11 摘要保留在 [docs/history/RC11-FIX_REPORT.md](docs/history/RC11-FIX_REPORT.md)，
> 详细 r11 见 [docs/history/FIX_REPORT-r11.md](docs/history/FIX_REPORT-r11.md)；
> 本轮细节见 [docs/history/FIX_REPORT-r12.md](docs/history/FIX_REPORT-r12.md)。

## 本轮修复

1. **真实 verify 字节进度**
   - `verifyBackupFile(paths, filePath, {onProgress})` 收到可选回调；无回调行为不变。
   - `hashZipEntries(filePath, {onProgress})` 按真实非目录条目、已处理明文字节报告；目录不计入。
   - `util.sha256File(path, onProgress)` 增加真实读取字节回调，返回值契约不变。
   - 阶段：读取文件/中央目录 → manifest → 逐条目校验（10–60%）→ 整包 SHA-256（60–95%）
     → 旁文件/完成（97/100%）；百分比单调、不越界，无定时器或 10/40/80/90 合成数字。
   - `/backup/api/verify` 把 `startJob` 的 progress 传入真实校验器，不再只发 8% 和 100%。
   - `inspectBackup` 同样接入真实条目/整包字节进度，不再只有 5%→100%。
   - 测试覆盖无回调、空 ZIP、单/多条目、store/deflate、损坏 ZIP、回调异常；流式读取和错误语义保持不变。

2. **jobId 绑定与旧任务污染**
   - 所有 backup/verify/inspect/restore 及失败页 emergency POST 成功后都保存 `jobId`。
   - 新增任务归一化 `reconcileTaskWithJob`：pending 任务只接受相同 `jobId` 的 Host job；
     `submitting` 尚未拿到 jobId 时不接受任何旧 job；旧 done job 不会提前映射为新任务 done/failed。
   - `rescue/disable/rollback` 等非同源任务不被 backup job 覆盖。
   - 新 POST 成功会替换任务对象并清掉旧结果/错误/警告；旧展示不会穿透。
   - 关闭重开/刷新/首次打开可明确收养 Host 当前 running 任务并写入其 jobId；已有计时器/在途请求时不建第二条链。
   - `renderTaskCard` 变纯渲染；任务状态归一化与 DOM 渲染分离。

3. **测试**
   - 新增 `test/node/verify-progress.test.mjs`：真实 hash/sha/verify/inspect 进度，不替换校验器。
   - 新增浏览器真实生产链：真实 HTTP → 真实 `createBackupService` → 真实 `verifyBackupFile` →
     合成 40,000 条目 ZIP；断言 202、自动轮询、真实百分比/aria/宽度、损坏 ZIP 错误详情。
   - 新增浏览器 jobId 绑定、旧 job B/新 job A、轮询失败恢复、finalizing→done、手动刷新不建第二条链。
   - 补齐 r11：registry 额外工作区/额外字段/global 变化、快照 cause、absent registry 回滚删除、
     `result.stateWarning` 合入 `job.warnings`。
   - 保留全部既有 89 项 Node 与 6 组 Chromium 用例，未删除换通过。

## 未执行/未解决

- 本机 `node`、`npm`、`git` 仍被系统策略拒绝（`Operation not permitted`）；无 Chromium。
- 因此 Node 95 项、Chromium 10 组、`tools/check.mjs`、`npm pack --dry-run` **本机均未执行**；
  不得把外部审查的旧数字或测试文件数量写成通过数。
- r10 的 P2-1（大文件整文件读取、同步 zstd、逐行 JSON）未在本轮重写，继续列为未解决。
- 内存 journal 不等于崩溃自动回滚；本轮不声称崩溃恢复。
- 真机备份/恢复/救援/冷重启未验收；恢复闸门仍关闭。
