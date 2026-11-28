# TEST_REPORT — r12 详细

> 本机无 Node 24/Chromium，以下除 Python/静态外均为**未执行**。

## 实际执行

| 命令/方式 | 结果 |
|---|---|
| 宿主内嵌 CPython 执行 `test/python/run_all.py` | 89 tests，0 failures，0 errors，1 skipped |
| 宿主内嵌 CPython 执行 `tools/check_static.py` | PASS=103，FAIL=0，SKIP=0 |
| JS 语法解析（静态检查内，临时 Python esprima 4.0.1） | 28 文件，0 失败 |
| `node --test test/node/*.test.mjs` | 未执行：Node CLI `Operation not permitted` |
| `CHROMIUM_BIN=... node --test test/browser/dom-mount.test.mjs` | 未执行：无 Chromium |
| `node tools/check.mjs` | 未执行：Node CLI 被拒 |
| `npm pack --dry-run` | 未执行：npm CLI 被拒 |

## 计数（不是通过数）

- Node：95 项（`grep -rhoE '^test\(' test/node/*.mjs`）。
- Chromium：10 组（`grep -cE '^test\(' test/browser/dom-mount.test.mjs`）。
- Python：89 项，其中 1 项因事故 ZIP 不在本机而 skip。

## 真实生产链测试设计

- 合成 ZIP：40,000 个 1 KiB store 附件 + manifest，不读取真实备份。
- 真实 HTTP server 转发 `/dshm-boot-rescue/backup/api/*` 到真实 `createBackupService.handle`。
- 真实 `verifyBackupFile` 逐条目 hash + 整包 SHA。
- 断言 POST 202 且先于任务完成；无手动刷新自动到终态；至少 3 个不同真实百分比；
  进度单调；最终 100；aria-valuenow 与宽度变化；POST/总耗时/轮询次数/during 心跳记录。
- 损坏 ZIP：复制后翻转字节；最终显示后端 CRC/SHA/ZIP 错误详情。
- 这些断言在本机**没有运行**；不得填写具体耗时/百分比序列。

## 未执行原因

```text
node --test test/node/*.test.mjs
→ <DSHM_HOST_BIN>/node: Operation not permitted (rc=126)
node tools/check.mjs → Operation not permitted
npm pack --dry-run → Operation not permitted
```

无外部 Chromium 可执行文件；`CHROMIUM_BIN` 未设置。

## 边界

- 外部审查 89/89、6/6、check.mjs 153 pass 是 r12 之前包的结果，不能作为本轮新测试通过证据。
- 真机验收、恢复/救援写入、冷重启未做；恢复闸门仍关闭。
- r10 P2-1 未解决；内存 journal 不等于崩溃恢复。
