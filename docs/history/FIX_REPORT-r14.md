# FIX_REPORT — r14 详细

> r14 是夹具补正、timeout 低严重度文案修复与负向测试补充；未重新设计插件。
> 本机无 Node/Chromium；所有新增执行型测试未运行。

## 1. timeout 文案重复

r13 中 `taskResultText` 的 timeout 分支返回 `task.message`，而 `renderTaskCard` 的
message 已经渲染同一句，导致：

- message 区域显示“已停止自动刷新；Host 任务可能仍在处理，请手动刷新状态。”；
- result 区域再次显示同一句。

r14 改为：
- 正常面板 `taskResultText` 在 timeout 且有 message 时返回空字符串；
- 失败页在无 message 时保留既有 fallback 文案（兼容旧行为），有 message 时不重复；
- 主提示仍由 message 显示一次；
- failed verify 分支未改，具体后端错误仍保留；
- timeout 固定风险提示未删除；
- 同一 jobId 恢复后，任务 state/message 被 running/done 内容替换。

这是 UI 去重，没有改任务状态机。

## 2. 刷新按钮和选择器

生产 UI 增加稳定属性：
- 救援页“刷新状态”：`data-role="rescue-refresh"`；
- 备份页“刷新备份状态”：`data-role="backup-refresh"`。

测试修正：
- 关闭/重开用例使用 backup-refresh；点击前断言存在，点击后断言 `/state` 请求数增加；
- timeout 正/负向用例使用 backup-refresh，并断言 `/state` 实际增加；
- 收养用例位于默认救援页，使用 rescue-refresh，不机械替换成 backup-refresh；
- 不再 `if(b)b.click()` 静默跳过。

## 3. 超过 12 秒生产链

原有 59,997 × 4 KiB + manifest 用例保留，未缩短。r14 修正：
- 不再用十六进制正则限制任务号；
- POST 记录 `verifyPostJobId`，早期/终态从 `service.runtime.job` 取完整 jobId 比较；
- 界面只断言展示前缀（`String(id).slice(0,8)`），不把 8 字符当完整 ID；
- 增加 Host job `startedAt/finishedAt` 差值 ≥12,000ms；
- 保留 `totalMs>=12000`、POST 202/早返回、真实百分比、aria/宽度、心跳、自动终态、无 REQUEST_ABORTED/旧结果断言；
- 中间百分比排除最终 100。

## 4. timeout 不同 jobId 负向测试

流程：
1. 任务绑定 A，通过压缩轮询定时器（测试页面内，不改生产代码）产生 timeout；
2. Host 控制面同时让 `/state` 与 `/backup/api/state` 返回 B；
3. 依次 B done、failed、running，断言卡片不显示 B 的文案/错误/进度，身份仍是 timeout A；
4. 只有 A running/done 才允许恢复；
5. 终态后等待，断言轮询/状态请求停止。

控制面使用测试 server 的 `control`，两个端点返回同一对象，避免矛盾 Host 状态。
该测试是合成竞态测试，不是真实生产链。

## 5. 保留与边界

- 旧 done/running 不覆盖新 verify、空 job、收养、rescue/disable/rollback、失败页 emergency、
  损坏 ZIP、finalizing/终态停止、40,000 条用例和 59,997 长任务用例均保留。
- 未重写 verify/hash/sha、轮询、jobId 门控。
- `RESTORE_WRITE_GATE.enabled=false` 不变；无旁路；无真实写入/安装/冷重启。
- 未读取真实 sessions/工作区/备份正文/token/cookie；未 commit/tag/push/Release。
- P2-1、大文件性能、内存 journal 非崩溃回滚继续保留。
