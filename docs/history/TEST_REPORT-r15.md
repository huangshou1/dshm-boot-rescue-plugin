# TEST_REPORT — r15 详细

> 本机无 Node/Chromium；本文分开记录外部独立桌面、测试手机和本机实际执行。
> 汇总见 [EXTERNAL-VALIDATION-r15.md](EXTERNAL-VALIDATION-r15.md)。

## 1. 外部独立桌面

| 项目 | 结果 |
|---|---|
| Node 全量 | 101/101 通过 |
| Chromium 场景 | 16/16 通过 |
| Python 全量 | 89 项，0 失败，0 错误，2 跳过 |
| `tools/check.mjs` | 153/153 通过 |
| `npm pack` 发布清单 | 17 个文件 |

外部桌面使用与 r14 相同的 Node/Chromium 和测试方法。这里的“通过”只覆盖对应测试套件，
不等于 HarmonyOS/ArkWeb 真机验收。

## 2. 同夹具性能对照

| 夹具 | r14（修复前） | r15（修复后） |
|---|---|---|
| 4×32 MiB JSONL 明文会话峰值 RSS | 328–333 MiB | 134–135 MiB |
| 128 MiB 单帧 zstd 峰值 RSS | 467–472 MiB | 334–335 MiB |
| 对应最长事件循环阻塞 | 295–376 ms | 66–95 ms |
| 256 MiB ZIP 校验 | — | 未报告性能回退 |

所有数字对应同一组合成夹具和该外部桌面，不是通用性能承诺；ZIP 只报告“无回退”，
没有逐项数值，不能补造。

## 3. 测试手机

- 普通手动备份通过；
- 64 MiB 单帧 zstd 合成会话备份成功，约 4.76 秒，新备份约 11.5 MiB；
- 备份 ZIP、旁文件、整包 SHA-256 一致；
- 用户亲眼确认进度条符合预期；
- 测试合成目录已清理，既有会话未改动。

耗时只是本次测试手机结果，不是通用性能承诺。

## 4. 本机实际执行

| 项目 | 结果 |
|---|---|
| Python 全量 | 89 tests, 0 failures, 0 errors, 2 skipped |
| 静态检查 | PASS=103, FAIL=0, SKIP=0（临时纯 Python esprima） |
| JS 语法解析 | 29 文件，0 失败 |

Python skipped：
- `test_uploaded_zip_is_same_incident_copy`（原始素材不在默认路径）；
- `test_public_client_iife_scopes`（scope 测试在发现阶段仍标记 esprima unavailable）。

静态 103 是本机临时加载 esprima 后取得；esprima 不进入项目依赖或交付包。

## 5. 本机未执行

| 项目 | 原因 |
|---|---|
| Node 101 项 | `node` Operation not permitted |
| Chromium 16 组 | 无 Chromium/CHROMIUM_BIN |
| r15 性能复测 | 无 Node |
| `tools/check.mjs` | 无 Node |
| `npm pack --dry-run` | 无 npm |

## 6. 新增测试

```bash
node --test test/node/session-performance.test.mjs
```

覆盖两阶段变更、容量先于 staging、sessionPlan 无 bytes、异步 JSONL/zstd 行扫描、
空首帧、多帧、跨帧、torn、校验失败、长行/坏 JSON。

## 7. 性能复测方法

见 `test/performance/README.md`：独立临时目录、合成 4×32MiB JSONL、128MiB 单帧 zstd、
4×32MiB 4 帧 zstd、256MiB ZIP；采样 RSS/heapUsed/external/arrayBuffers、
monitorEventLoopDelay、墙钟/Host startedAt/finishedAt、轮询与终态；记录原始结果，
不只平均值。

## 8. 边界

- 桌面 Node/Chromium 不等于 HarmonyOS/ArkWeb 真机验收；
- 测试手机只完成普通手动备份和 64 MiB 单帧 zstd 合成会话备份，不是主力平板验收；
- 面板响应时延、关闭/重新打开未单独形成真机结论；
- 未做真实恢复、救援写入、跨版本恢复、安装/卸载、profile 写入或冷重启；
- `RESTORE_WRITE_GATE.enabled=false`；恢复写入未开放；
- 未创建 tag 或 Release，不宣称 stable。
