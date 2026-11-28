# FIX_REPORT — r15 详细

> 只做 P2-1 备份会话路径的最小性能修复；跨版本恢复、ZIP 校验和恢复写入未扩展。
> r15 已由外部独立桌面执行 Node 101/101、Chromium 16/16 和同夹具性能对照；
> 本机仍无 Node/Chromium，外部结果不是本机结果。
> 汇总见 [EXTERNAL-VALIDATION-r15.md](EXTERNAL-VALIDATION-r15.md)。

## 1. 文件级变化

### lib/util.js

新增：

- `decompressZstdFrameAsync(frameBuffer)`：Node 24 `zlib.zstdDecompress` 回调式解压；
  旧运行时降级为 `setImmediate` 后 `zstdDecompressSync`，保留兼容但明确残余同步阻塞。
- `scanUtf8LinesAsync`：对 Buffer 按 `\n` 扫描；只为当前行创建字符串；每 512 行或约 8ms
  `setImmediate` 让出；不保留完整文件字符串/行数组。
- `inspectSessionBytesAsync(bytes, compression)`：
  - 保留 header/headerLine、eventCount、frameCount、torn、complete、errors；
  - zstd 逐帧异步解压；
  - 跨帧行检查仍为“非最后帧必须换行结尾”；
  - 解码/边界/结构错误沿用原错误前缀；
  - 首个坏 JSON 事件停止解析，错误索引与同步实现一致；
  - 不返回事件行数组。

未改 `sessionEventLines`、`rewriteSessionCwd`、`decompressZstdFrame`、`compressZstdFrame`；
恢复端语义保持。

### lib/backup.js

`createBackupInner` 的会话路径改为两阶段：

**第一阶段（预检）**
- `readStableFile` 读取当前会话；
- `sha256Buffer(snapshot.bytes)` 计算整文件 SHA-256；
- `await inspectSessionBytesAsync` 取 header/事件数/帧数/torn/complete；
- `sessionPlan` 只保存 `sourceSize`、`sourceSha`、`sourceStable`、header/cwd/id、错误/完整性等；
- 不再保存 `snapshot.bytes`；
- 循环末释放局部 `snapshot/inspection/header` 引用。

**容量预检**
- 使用 `sourceSize` 计算 `plannedSessionBytes`、单条目、条目数、payload；
- 所有会话容量检查通过后才进入 staging。

**第二阶段（staging）**
- 逐会话重新 `readStableFile`；
- 要求 `stable===true`；
- 重新计算 SHA-256，与第一阶段 `sourceSize/sourceSha` 比较；
- 不一致抛 `SESSION_CHANGED_DURING_BACKUP`（409），外层 `createBackup` 清理 staging；
- 写入 staging 后再核对 staged size/SHA-256。

这样同时满足：
- 容量预检先于 staging；
- 两阶段之间变化 fail closed；
- 不把全部会话 Buffer 同时放入 sessionPlan。

### 测试/文档

- `test/node/session-performance.test.mjs`：5 项。
- `test/performance/README.md`：外部复测方法。
- 报告、README、SHA/包。

## 2. 安全契约逐项

| 契约 | 处理 |
|---|---|
| 容量预检先于正式 staging | 第一阶段只读/哈希/检查；容量检查完成后再第二阶段写 |
| 二次读取一致性 | stable + size + SHA-256；不一致 409 |
| 稳定快照/torn/跨帧行/首帧/header/id/cwd | 沿用 `inspectSessionBytes` 语义；新异步实现保留错误前缀和 complete |
| CRC/SHA/manifest/容量/核心版本/全新性 | 未改；ZIP 路径未动 |
| 后台任务/202/jobId/真实进度/轮询 | 未动 |
| 恢复复验 | 未动；`sessionEventLines` 仍为原语义 |

## 3. 新增测试与验证

`test/node/session-performance.test.mjs`：

1. JSONL 正常、3000 事件、1MiB 长行、无末尾换行、坏 JSON；
2. zstd 多帧、首帧 header、空首帧、跨帧行、torn、校验失败；
3. 容量失败：不发布备份、staging 为空；
4. 两阶段之间追加事件：`SESSION_CHANGED_DURING_BACKUP`、无 zip、staging 清理；
5. 源码契约：sessionPlan 不含 bytes、使用 async inspector/sourceSize/sourceSha/变更错误。

外部独立桌面复验：Node 101/101、Chromium 16/16、Python 89 项（0 失败、0 错误、
2 跳过）、`tools/check.mjs` 153/153、`npm pack` 17 个文件。

同夹具性能对照：

| 夹具 | r14 | r15 |
|---|---|---|
| 4×32 MiB JSONL 峰值 RSS | 328–333 MiB | 134–135 MiB |
| 128 MiB 单帧 zstd 峰值 RSS | 467–472 MiB | 334–335 MiB |
| 对应最长事件循环阻塞 | 295–376 ms | 66–95 ms |
| 256 MiB ZIP 校验 | — | 无性能回退 |

测试手机：普通手动备份通过；64 MiB 单帧 zstd 合成会话备份成功，约 4.76 秒，
新备份约 11.5 MiB；ZIP、旁文件和整包 SHA-256 一致；用户确认进度条符合预期；
测试合成目录已清理，既有会话未改动。

## 4. 残余风险

- 单个会话仍整文件读入；单帧 zstd 仍会完整解压为一个明文 Buffer。
- 第一阶段整文件 SHA 仍同步计算；长会话有短时阻塞。
- `readStableFile` 重试可能再次整读。
- 恢复端仍整读 staged/target + 两份事件数组，本轮未优化。
- ZIP manifest 8MiB/中央目录副本；未改。
- 长行仍可能生成一个大字符串；未加行长上限。
- 上述残余不能由 101/101 或单次手机备份消除；P2-1 仍只是部分修复。

## 5. 未执行与边界

本机 Node 101、Chromium 16、性能复测、check.mjs、npm pack 均未执行；原因是本机
Node/Chromium 不可用。外部结果不是本机结果，也不等于 HarmonyOS/ArkWeb 真机验收。

测试手机耗时只是本次单台测试设备结果，不是通用性能承诺；面板响应时延和关闭/重开
未单独形成真机结论；恢复写入、救援写入和跨版本恢复未开放或未验收。
未创建 tag/Release，不宣称 stable。

