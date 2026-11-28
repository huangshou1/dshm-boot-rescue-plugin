# P2-1 备份会话性能复测方法（r15）

> 仅使用独立临时目录、合成会话、合成附件和合成 ZIP。不得读取真实 DSH_HOME 的
> sessions/attachments/workspace/备份正文/token/cookie。

## 1. 功能回归（可随 Node 全量运行）

```bash
node --test test/node/session-performance.test.mjs
```

覆盖：
- `inspectSessionBytesAsync`：JSONL 正常/大量事件/1 MiB 长行/无末尾换行/坏 JSON；
- zstd：首帧 header+事件、多帧、空首帧、跨帧行、torn、校验失败；
- 容量失败不得写 staging；
- 两阶段读取之间变更必须 `SESSION_CHANGED_DURING_BACKUP` 并清理 staging；
- `sessionPlan` 不保存 `bytes` 的源码契约。

## 2. 外部性能复测夹具（三次重复）

在同一台 Linux x64/Node 24.22.3 上，用独立临时目录生成：

1. **JSONL 多会话**：4 个 32 MiB 明文 `session.v4.jsonl`，每个含合法 header 和大量事件；
2. **单帧 zstd**：1 个 128 MiB 明文会话，首帧包含 header + 事件，压缩为单个 zstd 帧；
3. **多帧 zstd**：4 个 32 MiB 明文、每个 4 帧；
4. **大附件 ZIP**：1 个 256 MiB 合成附件 + 合法 manifest，使用现有 `createBackup`/`verifyBackupFile`
   生成并验证，不使用真实备份。

## 3. 必须记录

- 输入文件大小、明文大小、条目数、压缩方式；
- `createBackup`/`verifyBackupFile` 墙钟耗时；
- Host job 的 `startedAt`/`finishedAt`（如使用后台任务）；
- 用 `process.memoryUsage()` 固定间隔采样并记录 `rss`、`heapUsed`、`external`、`arrayBuffers`
  的最大值；不能用 `process.memoryUsage()` 单点代替峰值；
- 用 `perf_hooks.monitorEventLoopDelay` 或等效方式记录最大事件循环延迟；
- 自动轮询次数、真实进度、终态后是否停止轮询；
- 每次原始结果，不只报告平均值。

## 4. 对照要求

外部审查应以同一夹具、同一 Node/Chromium 和同一采样方法，对 r14 与 r15 各跑三次；
记录每次原始结果，不只报告平均值。

## 5. r15 外部对照结果

外部独立桌面已在同一组合成夹具上完成对照：

| 夹具 | r14 峰值 RSS | r15 峰值 RSS |
|---|---|---|
| 4×32 MiB JSONL 明文会话 | 328–333 MiB | 134–135 MiB |
| 128 MiB 单帧 zstd 会话 | 467–472 MiB | 334–335 MiB |
| 对应最长事件循环阻塞 | 295–376 ms | 66–95 ms |
| 256 MiB ZIP 校验 | — | 未报告性能回退 |

这些是外部桌面对应夹具的结果，不是本机结果，也不是通用性能承诺。ZIP 只报告无回退，
没有提供逐项数值，本文不补造。单帧 zstd 的 334–335 MiB 仍说明会完整解压一个明文
Buffer，P2-1 仍只是部分修复。

