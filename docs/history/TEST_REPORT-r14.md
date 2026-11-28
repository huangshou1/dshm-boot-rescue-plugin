# TEST_REPORT — r14 详细

> 本机无 Node/Chromium；除 Python/静态外均未执行。

## 本机实际

| 项目 | 结果 |
|---|---|
| Python 全量 | 89 tests / 0 failures / 0 errors / 1 skipped |
| 静态检查 | PASS=103 / FAIL=0 / SKIP=0 |
| JS 语法解析 | 28 文件 / 0 失败 |
| Node 24 全量（96） | 未执行：Node CLI Operation not permitted |
| Chromium 全量（16） | 未执行：无 Chromium/CHROMIUM_BIN |
| >12 秒生产链 | 未执行 |
| check.mjs | 未执行 |
| npm pack | 未执行 |

## 外部 r13 原始结果与修正

- 原始 Chromium：13/15。
- 失败 1：十六进制任务号正则，实际任务号可为 `verify-9`。
- 失败 2：备份页按钮实际是“刷新备份状态”，测试找“刷新状态”。
- 外部仅修正临时副本后：15/15；长任务 13.428s、POST 2ms、11 polls、heartbeat 8ms、
  中间百分比 22/28/34/39/44/49/55/88/100。
- 这些是外部结果，不是本机 r14 结果；8.580s 是 r12 的，不满足 >12 秒。

## r14 测试清单（未执行）

- 长任务完整 jobId/Host 时间、中间百分比排除 100；
- 备份页/救援页稳定按钮，点击实际 `/state` 增加；
- 关闭/重开、timeout 恢复、收养；
- timeout 不同 jobId B done/failed/running 负向；
- timeout 文案只出现一次，恢复后替换；
- 原有 40,000 条生产链、59,997 长任务、损坏 ZIP、finalizing 等保留。

原始日志位置：Python/静态 JSON；其余无日志（未执行）。
桌面 Chromium 不等于 HarmonyOS/ArkWeb 真机。

## Chromium 原始摘要/日志

本机未执行，无原始日志。外部 r13 原始 13/15，修正临时副本后 15/15、13.428s；外部未提供
可直接引用的原始 stdout/stderr 文件。不得把外部摘要当作本机 r14 日志。
