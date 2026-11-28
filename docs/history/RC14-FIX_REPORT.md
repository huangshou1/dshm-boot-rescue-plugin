# FIX_REPORT — r14（当前）

> 日期：2026-11-27（Asia/Shanghai）
> 范围：`dshm-boot-rescue-plugin第一次修订`。
> **本轮未在本机执行 Node/Chromium。** r13 外部原始 Chromium 为 13/15，两项失败已确认是
> 测试夹具问题；外部仅修正临时副本后为 15/15，13.428 秒长任务也是外部结果，不是本机结果。
> r12/r13 摘要保留在 `docs/history/RC12-*`、`RC13-*`；r14 细节见
> [docs/history/FIX_REPORT-r14.md](docs/history/FIX_REPORT-r14.md)。

## 1. 本轮实际修改

### 生产 UI（仅低严重度文案 + 稳定测试标记）

1. **timeout 文案重复修复**
   - 正常面板的 `taskResultText` 在 timeout 且已有 message 时返回空字符串；
     失败页在无 message 时保留既有 fallback 文案，不重复固定提示；
   - timeout 主提示仍由 `message` 显示一次，包含“Host 任务可能仍在处理”；
   - failed verify 分支完全保留，具体后端错误仍显示；
   - 相同 jobId 恢复后，任务 message/state 被正常任务内容替换。
2. **刷新按钮稳定定位标记**
   - 救援页刷新按钮增加 `data-role="rescue-refresh"`；
   - 备份页刷新按钮增加 `data-role="backup-refresh"`；
   - 不改变按钮名称、点击逻辑或轮询状态机。

### 测试夹具修复

- 长任务 jobId 不再限定十六进制：
  - 从 POST 记录和 `service.runtime.job` 取得完整 jobId；
  - 早期/终态 Host job 完整 id 比较；
  - 界面任务号只断言展示前缀；
  - 增加 Host `startedAt/finishedAt` 真实耗时断言（≥12,000ms）。
- 备份页刷新使用 `data-role="backup-refresh"`；救援页使用 `rescue-refresh`；
  - 点击前断言按钮存在；
  - 点击后断言实际产生新的 `/state` 请求；
  - 不再 `if(b)b.click()` 静默跳过。
- 新增 timeout 不同 jobId 负向测试：
  - timeout 绑定 A；
  - Host 依次返回 B 的 done、failed、running；
  - 卡片不得显示 B 的结果/错误/jobId/进度，身份不变；
  - 随后 A 的 running/done 才允许恢复；
  - `/state` 和 `/backup/api/state` 通过共享 control 返回同一 job；
  - 终态后断言轮询停止。
- “至少三个中间百分比”排除最终 100%，两个生产链用例都改。

## 2. 未改

- 未重写校验、真实进度、恢复安全、jobId 门控或任务状态机。
- `RESTORE_WRITE_GATE.enabled=false` 不变；无跨版本/非全新目标/闸门旁路。
- r12 的 40,000 条目用例和 r13 的 59,997×4 KiB 长任务用例均保留，未缩短。
- 未做真实备份/恢复/救援/安装/卸载/profile 写入/冷重启；未读取真实数据；未 commit/tag/push/Release。

## 3. 未执行

本机 Node/Chromium 仍被拒绝。Node 96、Chromium 16、>12 秒生产链、check.mjs、npm pack 均未执行；
不得把外部 15/15、13.428 秒或 r12 的 8.580 秒写成 r14 本机结果。
