# TEST_REPORT — r12（当前）

> 日期：2026-11-27（Asia/Shanghai）
> **本机没有 Node 24 或 Chromium 执行结果。** 以下只记录实际执行的 Python/静态检查、
> 测试文件数量、环境限制和未执行项；不得把测试文件数量或外部审查旧结果冒充为本机通过。
> r11 摘要保留在 [docs/history/RC11-TEST_REPORT.md](docs/history/RC11-TEST_REPORT.md)；
> 本轮细节见 [docs/history/TEST_REPORT-r12.md](docs/history/TEST_REPORT-r12.md)。

## 环境

| 项 | 实际值 |
|---|---|
| 平台 | HarmonyOS / arm64，DSHM 宿主 |
| Node CLI | `<DSHM_HOST_BIN>/node` → `Operation not permitted` |
| Chromium | 无可执行 Chromium；`CHROMIUM_BIN` 未设置 |
| Python | 3.12.14（宿主内嵌 CPython） |
| Git | 不可用（execve 被拒），无 `.git` |
| 工作区 | `dshm-boot-rescue-plugin第一次修订` |

## 本机实际执行

```bash
# 宿主内嵌 CPython 执行同一 unittest 脚本
python3 test/python/run_all.py
# 直接执行静态检查
python3 tools/check_static.py
```

| 检查 | 本机结果 |
|---|---|
| Python 全量 | **89 tests / 0 failures / 0 errors / 1 skipped** |
| 静态检查 | **PASS=103 / FAIL=0 / SKIP=0** |
| JS 语法解析（静态检查内） | 28 个文件 PASS；临时加载纯 Python esprima 4.0.1，非项目依赖 |
| Node 测试文件数量 | **95 项**（仅 `^test(` 计数，不是通过数） |
| Chromium 测试文件 | **10 组**（仅计数，不是通过数） |
| Node 24 | **未执行** |
| Chromium | **未执行** |
| `tools/check.mjs` | **未执行** |
| `npm pack --dry-run` | **未执行** |

跳过：`test_uploaded_zip_is_same_incident_copy`（事故 ZIP 不在本机，1 项 skipped）。

## 新增测试（未执行）

- `test/node/verify-progress.test.mjs`：5 项。
- `test/browser/dom-mount.test.mjs`：新增 2 项真实生产链 + 2 项 jobId/轮询恢复；总 10 组。
- r11 漏测在既有 Node 文件中补断言，不新增“已通过”声明。

## 未验证边界

- Node 95 项、Chromium 10 组、真实生产链的百分比序列/耗时/轮询次数均未在本机观察。
- 外部审查的 89/89、6/6、check.mjs 153 pass 属于 r12 之前的包/环境，不能作为本轮结果。
- 真机备份/恢复/救援/冷重启未验收；恢复写入仍关闭。
