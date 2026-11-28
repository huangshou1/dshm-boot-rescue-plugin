# TEST_REPORT — r15（当前）

> 日期：2026-11-28（Asia/Shanghai）
> 本机（HarmonyOS）仍不能执行 Node/Chromium；本文分开记录**外部独立桌面**、
> **测试手机**和**本机实际执行**，不把外部结果写成本机结果。
> 详细外部记录：[docs/history/EXTERNAL-VALIDATION-r15.md](docs/history/EXTERNAL-VALIDATION-r15.md)；
> r15 代码细节：[docs/history/TEST_REPORT-r15.md](docs/history/TEST_REPORT-r15.md)。

## 1. 外部独立桌面

| 项目 | 结果 |
|---|---|
| Node 全量 | **101/101 通过** |
| Chromium 场景 | **16/16 通过** |
| Python 全量 | **89 项，0 失败，0 错误，2 跳过** |
| `tools/check.mjs` | **153/153 通过** |
| `npm pack` 发布清单 | **17 个文件** |

外部桌面使用与 r14 相同的测试方法；这些结果覆盖对应测试套件，不等于 HarmonyOS/ArkWeb
真机验收，也不等于完整恢复链验收。

## 2. 同夹具性能对照（外部桌面）

| 夹具 | r14（修复前） | r15（修复后） |
|---|---|---|
| 4×32 MiB JSONL 明文会话峰值 RSS | 328–333 MiB | **134–135 MiB** |
| 128 MiB 单帧 zstd 峰值 RSS | 467–472 MiB | **334–335 MiB** |
| 对应最长事件循环阻塞 | 295–376 ms | **66–95 ms** |
| 256 MiB ZIP 校验 | — | **未报告性能回退** |

说明：

- 这些数字来自同一组合成夹具的外部桌面对照，不是通用性能承诺；
- 256 MiB ZIP 校验只报告“无性能回退”，未提供逐项数值，不能补造；
- 单帧 zstd 的 334–335 MiB 仍说明会完整解压一个明文 Buffer，残余风险仍在。

## 3. 测试手机

| 项目 | 结果 |
|---|---|
| 普通手动备份 | 通过 |
| 64 MiB 单帧 zstd 合成会话 | 备份成功，约 4.76 秒，新备份约 11.5 MiB |
| 备份 ZIP / 旁文件 / 整包 SHA-256 | 一致 |
| 进度条 | 用户亲眼确认符合预期 |
| 清理 | 测试合成目录已清理，既有会话未改动 |

耗时只是本次测试手机的单次结果；未据此推断其他机型或其他会话规模。

## 4. 本机实际执行

| 项目 | 结果 |
|---|---|
| Python 全量 | 89 tests, 0 failures, 0 errors, 2 skipped |
| 静态检查 | PASS=103, FAIL=0, SKIP=0（临时纯 Python esprima） |
| JS 语法解析 | 29 文件，0 失败 |

Python skipped：
- 上传 ZIP 不在默认路径；
- scope 测试在发现阶段仍标记 esprima unavailable。

静态 103 是本机临时加载 esprima 后取得；esprima 不进入项目依赖或交付包。
这些 Python/静态结果不能替代桌面 Node/Chromium。

## 5. 本机未执行

| 项目 | 原因 |
|---|---|
| Node 101 项 | `node` Operation not permitted |
| Chromium 16 组 | 无 Chromium/CHROMIUM_BIN |
| r15 性能复测 | 无 Node |
| `tools/check.mjs` | 无 Node |
| `npm pack --dry-run` | 无 npm |

原始尝试：

```text
node --test test/node/*.test.mjs → Operation not permitted
CHROMIUM_BIN= node --test test/browser/dom-mount.test.mjs → Operation not permitted
node tools/check.mjs → Operation not permitted
npm pack --dry-run → Operation not permitted
```

## 6. 测试数量

- Node：101 项（r14 96 + 5 项 P2-1 会话测试）；外部 101/101 通过。
- Chromium：16 组；外部 16/16 通过。
- Python：89 项，2 项跳过；外部与本机均为 89 项。
- 本机静态检查 103 项。

## 7. 新增测试/方法

- `test/node/session-performance.test.mjs`：5 项功能/对抗测试。
- `test/performance/README.md`：外部性能复测夹具、指标和 r15 结果。

## 8. 边界

- 桌面 Node/Chromium 不等于 HarmonyOS/ArkWeb 真机验收；
- 测试手机只完成普通手动备份和 64 MiB 单帧 zstd 合成会话备份，不是主力平板验收；
- 面板响应时延、关闭/重新打开未单独形成真机结论；
- 未做真实恢复、救援写入、跨版本恢复、安装/卸载、profile 写入或冷重启；
- `RESTORE_WRITE_GATE.enabled=false`；
- 未创建 tag 或 Release，不宣称 stable。
