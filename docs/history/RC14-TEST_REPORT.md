# TEST_REPORT — r14（当前）

> 日期：2026-11-27（Asia/Shanghai）
> **本机没有 Node 24 或 Chromium 执行结果。**
> r13 外部原始 Chromium 为 **13/15**，两项失败为测试夹具问题；外部临时修正副本后 15/15、
> 13.428 秒长任务均为外部结果，不得写成本机 r14 结果。
> r13 摘要保留在 `docs/history/RC13-TEST_REPORT.md`；r14 细节见
> [docs/history/TEST_REPORT-r14.md](docs/history/TEST_REPORT-r14.md)。

## 本机环境

| 项 | 实际值 |
|---|---|
| Node CLI | `<DSHM_HOST_BIN>/node` → `Operation not permitted` |
| npm | 同目录 npm → `Operation not permitted` |
| Chromium | 无可执行 Chromium；`CHROMIUM_BIN` 未设置 |
| Python | 3.12.14（宿主内嵌 CPython） |
| Git | 不可用（execve 被拒） |

## 本机实际执行

```text
宿主内嵌 CPython test/python/run_all.py
宿主内嵌 CPython tools/check_static.py
```

| 检查 | 结果 |
|---|---|
| Python 全量 | **89 tests / 0 failures / 0 errors / 1 skipped** |
| 静态检查 | **PASS=103 / FAIL=0 / SKIP=0** |
| JS 语法（临时纯 Python esprima 4.0.1） | **28 文件 / 0 失败** |
| Node 24 全量（96 项） | **未执行** |
| Chromium 全量（16 组） | **未执行** |
| >12 秒真实生产链 | **未执行** |
| `tools/check.mjs` | **未执行** |
| `npm pack --dry-run` | **未执行** |

本机尝试：

```text
node --version → Operation not permitted
node --test test/node/*.test.mjs → Operation not permitted
node tools/check.mjs → Operation not permitted
npm pack --dry-run → Operation not permitted
CHROMIUM_BIN=<unset>
```

## 外部审查基线（不是本机、不是 r14 新执行）

- 原始 r13 文件：Chromium **13/15**；两项夹具失败：
  十六进制任务号正则、备份页“刷新状态”选择器。
- 仅修正临时测试副本后：Chromium **15/15**；长任务 **13.428s**、POST 2ms、11 次轮询、
  心跳 8ms、中间百分比 22/28/34/39/44/49/55/88/100（100 为终态）。
- Node 96/96、check.mjs 153 pass 是外部基线；本机未执行。
- r12 的 8.580 秒不是 >12 秒，不能替代 r14 长任务。

## r14 新增/修正测试（未执行）

- 长任务完整 jobId 来自 Host job/POST；界面仅断言展示前缀；Host startedAt/finishedAt ≥12s。
- 刷新按钮稳定 data-role；点击后断言 `/state` 实际增加；close/reopen、timeout 恢复、收养使用正确页面按钮。
- timeout 不同 jobId B 的 done/failed/running 均不得覆盖；A running/done 才恢复；终态轮询停止。
- timeout 固定文案只出现一次；恢复后被替换。
- 中间百分比断言排除 100（两个生产链用例）。
- 原始 15 组及新增 timeout 负向测试共 **16 组**（静态计数，不是通过数）。

## 原始日志

- Python：`test/python/python-test-result.json`
- 静态：`test/python/static-check-result.json`
- Node/Chromium/>12 秒/check.mjs/npm pack：无日志，未执行。

## 证明力边界

桌面 Chromium 不等于 HarmonyOS/ArkWeb 真机验收；未做真机。恢复闸门仍关闭；
P2-1、大文件性能、内存 journal 非崩溃自动回滚等限制保留。
本 ZIP 不得作为金丝雀安装包。

## Chromium 原始摘要与日志边界

- **本机 r14：0 组执行**；无 Chromium 可执行文件，因此没有本机原始摘要/日志。
- **外部 r13 原始文件：13/15**；失败为测试夹具问题（任务号正则、刷新按钮名称）。
- **外部仅修正临时副本：15/15**；长任务 13.428s、POST 2ms、11 次轮询、心跳 8ms、
  百分比 22/28/34/39/44/49/55/88/100。
- 外部审查未向本工作区提供可直接引用的 stdout/stderr 原始日志文件；上述是外部摘要，
  不是本机 r14 日志。不得把 13.428s 写成 r14 本机结果。
