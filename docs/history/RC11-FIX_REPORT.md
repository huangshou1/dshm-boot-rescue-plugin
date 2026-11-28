# FIX_REPORT — r11（当前）

> 日期：2026-11-27（Asia/Shanghai）
> 范围：`dshm-boot-rescue-plugin第一次修订` 工作树。
> **状态：源码修复完成；Node 24 与 Chromium 未在本机执行，未做真机验收，未发布。**
> RC6 历史报告已保留在 [docs/history/RC6-FIX_REPORT.md](docs/history/RC6-FIX_REPORT.md)；
> r10 记录在 [docs/history/FIX_REPORT-r10.md](docs/history/FIX_REPORT-r10.md)；本轮细节在
> [docs/history/FIX_REPORT-r11.md](docs/history/FIX_REPORT-r11.md)。

## 本轮修复

1. **恢复后 workspace.json 内容复验**
   - 恢复执行前冻结“预期 registry”canonical JSON（来自恢复计划）；
   - 生产 `verifyRestore()` 必须与预期完整语义内容一致；
   - 测试入口未传预期时，从已校验 staging + manifest 独立重建，不读目标文件当预期；
   - 合法空 registry、缺/多工作区、错误路径、错误/遗漏 sessionIds 均失败。
2. **快照错误契约**
   - rollback 目录创建、快照写入、回读、SHA 校验纳入同一 `try`；
   - 统一 `RESTORE_SNAPSHOT_FAILED`，保留 `cause`；
   - 快照失败继续中止，目标不写，原 registry 不变。
3. **回滚测试夹具**
   - 测试先递归创建 `storages/` 父目录，确保真正进入 rollback 三态逻辑。
4. **前端 verify 错误详情**
   - failed/timeout 也渲染 `taskResultText()` 详情；
   - 完整性失败显示后端具体错误，纯文本转义。
5. **任务终态发布顺序**
   - 收尾前 job 保持 `running:true`、`phase:"finalizing"`；
   - 锁释放、state 保存、错误/warnings 归集完成后才发布 `running:false`；
   - 收尾异常也通过 `finally` 结束，不会永久运行。

## 历史声明修正

- 旧顶层报告关于 “Host `backup-service.js`/`backup.js`/`restore.js` 等未修改” 只适用于 RC6；
  当前 r10/r11 已修改这些文件；旧报告已保存为历史文件，不再作为当前状态描述。
- 旧顶层 TEST_REPORT 的 “Python 88 项” 是 RC6 历史值；当前实际为 89 项。

## 验证状态

详见 [TEST_REPORT.md](TEST_REPORT.md) 与 [docs/history/TEST_REPORT-r11.md](docs/history/TEST_REPORT-r11.md)。

- Python：89 tests / 0 failures / 0 errors / 1 skipped。
- 静态检查：103 pass / 0 fail / 0 skip（JS 语法解析使用临时加载的纯 Python esprima 4.0.1）。
- Node 24、Chromium、`tools/check.mjs`：**本机不可执行，未执行**。
- 未真机验收，未发布，未创建 installable release。
