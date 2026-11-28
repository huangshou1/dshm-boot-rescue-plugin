# TEST_REPORT — r11（当前）

> 日期：2026-11-27（Asia/Shanghai）
> **本轮没有 Node 24、Chromium 或真机执行结果。** 本文件只记录实际执行过的 Python/静态
> 检查、环境、跳过原因，以及外部审查基线与未验证边界；不得把“源码修复”写成“测试通过”。
> RC6 历史测试报告保留在 [docs/history/RC6-TEST_REPORT.md](docs/history/RC6-TEST_REPORT.md)。
> 本轮详细记录：[docs/history/TEST_REPORT-r11.md](docs/history/TEST_REPORT-r11.md)。

## 环境

| 项 | 实际值 |
|---|---|
| 平台 | HarmonyOS / arm64，DSHM 宿主 |
| Node CLI | `<DSHM_HOST_BIN>/node` → `Operation not permitted`（系统策略拒绝 execve） |
| Chromium | 无可执行 Chromium；只有 ArkWeb/WebView；`CHROMIUM_BIN` 未设置 |
| Python | 3.12.14（宿主内嵌 CPython） |
| Git | 不可用（execve 被拒），无 `.git`，分支/HEAD 未核实 |
| 工作区 | `dshm-boot-rescue-plugin第一次修订` |

## 实际执行

`test/python/run_all.py` 已修正桥接环境下的目录解析；由宿主内嵌 CPython 执行同一脚本。
`python3` bash 包装器的 HTTP 桥在本机曾返回“端点不可达”，因此实际执行使用宿主
`python` 工具加载该脚本；输出仍来自同一 `unittest.discover`。

```bash
python3 test/python/run_all.py
python3 tools/check_static.py
```

| 检查 | 结果 |
|---|---|
| Python 全量 | **89 tests / 0 failures / 0 errors / 1 skipped** |
| 静态检查 | **103 pass / 0 fail / 0 skip** |
| JS 语法解析（静态检查内） | PASS；使用临时加载的纯 Python `esprima 4.0.1`（非项目依赖，未进入交付包） |
| Node `node --test test/node/*.test.mjs` | **未执行**：Node CLI 被系统拒绝 |
| Chromium 场景 | **未执行**：无可执行 Chromium |
| `tools/check.mjs` | **未执行**：Node 不可用 |
| `npm pack --dry-run` | **未执行**：npm 依赖 Node 启动 |
| 真机备份/恢复/救援 | **未执行**（授权禁止） |

跳过项：

- `test_materials_incident_fixture.py` 中要求事故 ZIP 原件的用例：本机没有该附件，
  跳过 1 项；不是本轮代码失败。
- 未使用任何真实备份/会话/token 作为测试输入。

## 外部审查基线（不是本机执行）

审查环境提供：Node 85 项，83 pass，2 fail。该结果指向本轮已修复的两处问题：

1. 快照目录创建失败未转成 `RESTORE_SNAPSHOT_FAILED`；
2. 回滚测试夹具未创建 `storages/` 父目录，测试在进入 rollback 前 ENOENT。

本轮新增了 registry 内容复验对抗测试、任务终态顺序测试和浏览器测试；这些**仍需在
Node 24/Chromium 审查环境复跑**，本机无法给出通过数。

## 结论边界

- 可声明的只有：源码修复、Python 辅助测试、静态检查。
- 不可声明：Node 24 通过、Chromium 通过、真机通过、可安装发布。
- 恢复写入仍保持服务端 `RESTORE_SAFETY_GATE` fail closed，直到 Node 24 P0 回归全部通过。
