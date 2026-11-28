# TEST_REPORT — r13（当前）

> 日期：2026-11-27（Asia/Shanghai）
> **本机没有 Node 24 或 Chromium 执行结果。** 本轮只记录实际执行的 Python/静态检查、
> 测试数量、环境限制和未执行项；不得把测试数量、外部审查旧数字或 r12 的 8.580 秒
> 写成本轮通过。r12 摘要保留在 [docs/history/RC12-TEST_REPORT.md](docs/history/RC12-TEST_REPORT.md)；
> 本轮细节见 [docs/history/TEST_REPORT-r13.md](docs/history/TEST_REPORT-r13.md)。

## 环境

| 项 | 实际值 |
|---|---|
| 平台 | HarmonyOS / arm64，DSHM 宿主 |
| Node CLI | `<DSHM_HOST_BIN>/node` → `Operation not permitted` |
| Chromium | 无可执行 Chromium；`CHROMIUM_BIN` 未设置 |
| Python | 3.12.14（宿主内嵌 CPython） |
| Git | 不可用（execve 被拒），无 `.git` |

## 本机实际执行

```bash
# 宿主内嵌 CPython 加载同一 unittest 脚本
python3 test/python/run_all.py
# 直接执行静态检查
python3 tools/check_static.py
```

| 检查 | 结果 |
|---|---|
| Python 全量 | **89 tests / 0 failures / 0 errors / 1 skipped** |
| 静态检查 | **PASS=103 / FAIL=0 / SKIP=0** |
| JS 语法解析（静态检查内，临时纯 Python esprima 4.0.1） | **28 文件 / 0 失败** |
| Node 24 全量 | **未执行** |
| Chromium 全量 | **未执行** |
| 超过 12 秒真实生产链 | **未执行** |
| `tools/check.mjs` | **未执行** |
| `npm pack --dry-run` | **未执行** |

本机尝试：

```text
node --version → Operation not permitted
node --test test/node/*.test.mjs → Operation not permitted
node tools/check.mjs → Operation not permitted
npm pack --dry-run → Operation not permitted
CHROMIUM_BIN=<unset>；command -v chromium/chromium-browser/google-chrome 无结果
```

Python 跳过 1 项：事故 ZIP 不在本机默认路径，属于未核实素材，不是本轮代码失败。

## 测试数量（不是通过数）

- Node：**96 项**（`^test(` 静态计数；r12 95 + renderTaskCard 纯渲染源码断言 1）。
- Chromium：**15 组**（r12 10 + 超过 12 秒生产链 1 + timeout 1 + 收养 1 + rescue/disable/rollback 1 +
  失败页 emergency 1）。
- Python：89 项；1 skipped。

## 真实生产链

- 现有 r12 用例：40,000 个 1 KiB store 附件 + manifest；本机未执行。
- r13 新增 >12 秒用例：59,997 个 4 KiB store 附件 + manifest，真实 ZIP 条目哈希和整包 SHA；
  断言 POST 202/早返回、总耗时 ≥12,000ms、同 jobId、无 `REQUEST_ABORTED`/旧结果、至少 3 个真实
  中间百分比、aria 与宽度变化、自动终态、心跳、原始百分比/宽度记录。
- **本机没有执行该用例，也没有任何真实 >12 秒耗时或原始百分比序列。**
- 外部 r12 审查的 8.580 秒不满足 >12 秒；不得写成 r13 覆盖。

## 证明力边界

- 外部 Node 95/95、Chromium 10/10、check.mjs 153 pass 属于 r12 包，不能替代 r13 新增用例。
- 合成竞态测试不能冒充真实生产链。
- 真机、HarmonyOS/ArkWeb、恢复/救援写入、冷重启未验收；恢复闸门仍关闭。
- r10 P2-1 未解决；内存 journal 不等于崩溃自动回滚。

## 原始日志位置

| 项目 | 位置 |
|---|---|
| Python 全量结果 | `test/python/python-test-result.json`（89/0/0/1） |
| 静态检查结果 | `test/python/static-check-result.json`（103/0/0） |
| Node 24 全量 | 无日志：未执行（Node CLI Operation not permitted） |
| Chromium 全量 | 无日志：未执行（无 Chromium/CHROMIUM_BIN） |
| 超过 12 秒真实生产链 | 无日志：未执行；本机没有可写的原始百分比/耗时序列 |
| `tools/check.mjs` | 无日志：未执行 |
| `npm pack --dry-run` | 无日志：未执行 |

r13 新增测试的 `console.log` 只在真实 Chromium 运行时才会输出原始 POST/总耗时/轮询/百分比/宽度序列；
本机没有该输出，不得以外部 r12 的 8.580 秒代替。
