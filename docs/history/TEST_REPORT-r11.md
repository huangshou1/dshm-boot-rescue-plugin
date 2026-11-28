# TEST_REPORT — r11 实际执行记录

> 日期：2026-11-27（Asia/Shanghai）
> 只记录本轮真实执行过的命令/结果。Node/Chromium/真机未执行，见“未执行”一节。
> 历史 RC6 结果保留在 `RC6-TEST_REPORT.md`；历史 r10 在 `FIX_REPORT-r10.md` 中。

## 1. 环境

| 项 | 值 |
|---|---|
| 设备/平台 | HarmonyOS，aarch64（DSHM 宿主内） |
| 宿主 Node | v26.13.0（进程内），`jitless=true`，`zstd=true` |
| Node CLI | **不可执行**：`<DSHM_HOST_BIN>/node` → `Operation not permitted` |
| Node 24 | **本机不存在可用 24.x CLI**；实际版本无法记录。历史 RC6 外部记录为 v24.2.0，仅供参考，不是本轮环境 |
| Chromium | **无可执行二进制**；仅有 WebView/ArkWeb；`CHROMIUM_BIN` 未设置 |
| Python | 3.12.14（宿主内嵌 CPython） |
| esprima | 4.0.1，纯 Python，临时加载用于静态语法解析；不是项目运行依赖，未进入交付包 |
| Git | 不可用；无 `.git`；分支/HEAD 未核实 |

## 2. 实际执行

### 2.1 Python 全量

本轮先修正了 `test/python/run_all.py` 的目录解析：DSHM 内嵌 CPython 桥接的
`__file__` 可能指向 pip，runner 现在只接受 basename 为 `run_all.py` 的候选路径。

实际由宿主内嵌 CPython 执行的命令（宿主 Python 工具调用同一脚本）：

```bash
python3 test/python/run_all.py
```

本机 `python3` bash 包装器的 HTTP 桥曾返回“端点不可达”，因此实际执行使用宿主
`python` 工具加载同一文件；runner 的 `unittest.discover` 参数与实际输出一致。

结果：

```text
Ran 89 tests
OK (skipped=1)
89 tests / 0 failures / 0 errors / 1 skipped
```

跳过项：

- `test_materials_incident_fixture.IncidentFixtureTest.test_uploaded_zip_is_same_incident_copy`
  - 原因：本机没有报告提到的事故 ZIP 原件；不能补造。
  - 不是本轮代码失败，也不作为通过证据。

### 2.2 静态检查

命令：

```bash
python3 tools/check_static.py
```

结果：

```text
PASS=103  FAIL=0  SKIP=0
```

说明：

- 本轮在宿主内嵌 Python 临时加载了纯 Python `esprima 4.0.1`（下载到临时目录后加载，
  未写入交付包，未加入项目依赖），因此 JS 语法解析项执行并通过；
  没有该依赖的环境会显示 SKIP。
- 静态检查是 B 级辅助证据，不替代 Node 24 行为测试。

### 2.3 未执行

| 检查 | 原因 | 结果 |
|---|---|---|
| `node --test test/node/*.test.mjs` | Node CLI 被系统拒绝 execve | 未执行 |
| `node --test test/browser/...`（Chromium 场景） | 无可执行 Chromium / 未设置 CHROMIUM_BIN | 未执行 |
| `tools/check.mjs` | 需 Node | 未执行 |
| `npm pack --dry-run` | 需 Node | 未执行 |
| 真机备份/恢复/救援/冷重启 | 授权禁止 | 未执行 |

**不得把本轮描述为 Node 24 通过、Chromium 通过或真机通过。**

## 3. 外部审查基线（非本机）

审查环境报告：Node **85 项 / 83 pass / 2 fail**。两项失败对应当前修复：

1. 快照目录创建失败未转成 `RESTORE_SNAPSHOT_FAILED`；
2. 回滚测试夹具未创建 `storages/` 父目录，进入 rollback 前 ENOENT。

修复后新增：

- registry 内容复验对抗测试 +1；
- 任务终态顺序测试 +3；
- 浏览器测试 +2。

因此 Node 测试文件现为 **89 项**（85 + 4），浏览器场景 **6 组**（4 + 2）。
这些新增/修改用例仍需在 Node 24/Chromium 审查环境复跑，本机没有通过数字。

## 4. 不能声明的结论

- 未执行 Node 24，不能声明 Node 回归通过；
- 未执行 Chromium，不能声明面板交互通过；
- 未真机验收，不能声明恢复可用；
- 恢复写入仍由服务端 `RESTORE_SAFETY_GATE` 关闭；
- 未发布、未创建 tag/Release、未 commit/push。
