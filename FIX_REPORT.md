# FIX_REPORT — r15（当前）

> 日期：2026-11-28（Asia/Shanghai）
> 本轮只修 P2-1 备份会话路径；跨版本恢复、ZIP 校验路径、恢复写入均未改。
> **代码修改已由外部独立桌面执行 101/101 Node、16/16 Chromium 和同夹具性能对照；
> 本机仍不能执行 Node/Chromium。** 外部结果与测试手机结果见
> [EXTERNAL-VALIDATION-r15.md](docs/history/EXTERNAL-VALIDATION-r15.md)。
> `RESTORE_WRITE_GATE.enabled=false` 保持不变。

## 1. 修改文件

| 文件 | 修改 |
|---|---|
| `lib/util.js` | 新增 `decompressZstdFrameAsync`、`scanUtf8LinesAsync`、`inspectSessionBytesAsync`；备份检查按行扫描，不生成完整字符串/行数组，异步 zstd，按 512 行或 8ms 让出事件循环 |
| `lib/backup.js` | `sessionPlan` 不再保存会话 bytes；第一阶段保存 size/SHA/header/完整性/稳定性；容量预检后第二阶段重读、核对 size/SHA/stable 并写 staging；staging 后再核对 size/SHA |
| `test/node/session-performance.test.mjs` | 新增 5 项 P2-1 回归/对抗测试 |
| `test/performance/README.md` | 外部性能复测方法与 r15 结果 |
| 报告/README/`tools/check.mjs` 头注释 | r15 更新 |

未改 ZIP 校验、`sha256File`、`hashZipEntries`、恢复复验、rescue、跨版本策略。

## 2. 安全契约保持

- **容量先于 staging**：第一阶段只读/检查/保存元数据，容量预检完成后才进入第二阶段 staging。
- **二次读取一致性**：第二阶段重新 `readStableFile`，要求 `stable===true` 且 size/SHA-256 与第一阶段一致；
  不一致抛 `SESSION_CHANGED_DURING_BACKUP`，outer catch 清理 staging，不发布混合备份。
- **staging 后核对**：写入后的 size/SHA-256 再与预检比较。
- **header/id/cwd/torn/跨帧行**：仍由同一 `inspectSessionBytes` 语义检查；新异步路径保留错误文本和 complete/torn/frameCount。
- **容量/CRC/SHA/manifest/fail-closed**：未放宽任何检查。
- **恢复 `sessionEventLines`/`rewriteSessionCwd`**：未改；单文件整读和同步 rewrite 仍为残余风险。
- 后台任务、202+jobId、完整 jobId、真实进度、single-flight、关闭重开、终态停止均未改。

## 3. 验证结果

### 外部独立桌面

- Node 101/101；
- Chromium 16/16；
- Python 89 项，0 失败、0 错误、2 跳过；
- `tools/check.mjs` 153/153；
- `npm pack` 发布清单 17 个文件。

### 同夹具性能

| 夹具 | r14 | r15 |
|---|---|---|
| 4×32 MiB JSONL 明文会话峰值 RSS | 328–333 MiB | 134–135 MiB |
| 128 MiB 单帧 zstd 峰值 RSS | 467–472 MiB | 334–335 MiB |
| 对应最长事件循环阻塞 | 295–376 ms | 66–95 ms |
| 256 MiB ZIP 校验 | — | 无性能回退 |

### 测试手机

- 普通手动备份通过；
- 64 MiB 单帧 zstd 合成会话备份成功，约 4.76 秒，新备份约 11.5 MiB；
- ZIP、旁文件和整包 SHA-256 一致；
- 用户亲眼确认进度条符合预期；
- 测试合成目录已清理，既有会话未改动。

## 4. 未执行与残余

- 本机 Node/Chromium 仍不可执行；本机没有重复执行 101 项/16 组/性能对照。
- 测试手机只是单台测试设备的有限验证；不是主力平板验收，也不是通用性能承诺。
- 面板响应时延、关闭/重新打开未单独形成真机结论。
- 残余：单会话仍整文件读入；单帧 zstd 仍有完整明文 Buffer；`sourceSha` 使用同步哈希；
  `readStableFile` 重试可能短暂二次读；恢复复验仍双份整读/事件数组；长行仍可能很大。
- P2-1 只是**部分修复**，不是全部大文件场景安全证明。
- 恢复写入、救援写入、跨版本恢复未开放或未验收；`RESTORE_WRITE_GATE.enabled=false`。
- 未创建 tag 或 Release，不宣称 stable。
