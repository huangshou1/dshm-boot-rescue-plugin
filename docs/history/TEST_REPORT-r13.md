# TEST_REPORT — r13 详细

> 本机无 Node/Chromium；本文件不把外部数字或测试数量写成通过数。

## 实际执行

| 项目 | 结果 |
|---|---|
| 宿主内嵌 CPython `test/python/run_all.py` | 89 tests / 0 failures / 0 errors / 1 skipped |
| 宿主内嵌 CPython `tools/check_static.py` | PASS=103 / FAIL=0 / SKIP=0 |
| JS 语法（静态检查内，纯 Python esprima 4.0.1） | 28 文件 / 0 失败 |
| `node --test test/node/*.test.mjs` | 未执行：Node CLI Operation not permitted |
| Chromium 全量 | 未执行：无 CHROMIUM_BIN/Chromium |
| >12 秒生产链 | 未执行 |
| `node tools/check.mjs` | 未执行：Node CLI 被拒 |
| `npm pack --dry-run` | 未执行：npm CLI 被拒 |

## 测试数量

- Node：96 项，静态计数，不是通过数。
- Chromium：15 组，静态计数，不是通过数。
- Python：89 项，1 skipped（事故 ZIP 不在本机）。

## 真实生产链设计

- 40,000 条目的 r12 用例保留；
- 新增 59,997 × 4 KiB + manifest（59,998 ZIP entries）>12 秒用例；
- 真实服务/路由/校验器/客户端/Chromium，真实 ZIP 哈希与整包 SHA；
- 断言：POST 202 且早于完成；总耗时 ≥12s；同 jobId；无 REQUEST_ABORTED/旧结果；≥3 个真实百分比；
  单调；aria-valuenow 与宽度变化；自动终态；长任务心跳；记录原始序列。

**没有本机原始日志，也没有观察到真实百分比序列；不得填写 14%/20% 等外部旧数据作为本轮结果。**

## 外部审查基线（不是本机、不是 r13）

- r12 包 Node 95/95、Chromium 10/10、check.mjs 153 pass。
- r12 生产链 POST 3ms、总耗时 8.580s、7 次轮询、14/20/26/34/42/50/100。
- 这些不满足 >12 秒，也不能覆盖 r13 新增用例。

## 原始日志位置

- Python：`test/python/python-test-result.json`
- 静态检查：`test/python/static-check-result.json`
- Node/Chromium/>12 秒生产链/check.mjs/npm pack：无日志，未执行；不得填写外部 8.580 秒或百分比序列。
