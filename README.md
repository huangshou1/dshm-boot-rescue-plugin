# dshm-boot-rescue

DSHM（HarmonyOS / DeepSeek Harness）安全中心插件：把启动救援、备份、校验和恢复入口合并到一个宿主侧插件中。

## 当前状态

- 版本：**1.1.0**
- 修订：**r15**
- 状态：**不是 stable，不是生产可用版本**
- 本轮未创建新 tag 或 Release；`main` 已包含 r15，具体以仓库 commit 为准

## 功能

- 正常页“安全中心”单入口，插件整行可点击选择；
- 面板显示真实运行版本；
- 启动器支持单击打开、拖拽定位和视口内 clamp；
- 启动失败页救援入口（由 Host `webServer.tapIndex` 注入），含“先紧急备份再救援”区域；
- 备份/恢复任务卡片显示真实进度和结果；停用/回滚使用不确定进度；
- 校验/预览为后台任务（POST 返回 202 + 任务号，经 `/api/state` 轮询结果），避免浏览器超时把“结果未知”误报为备份损坏；
- 校验进度来自真实 ZIP 条目明文字节和整包 SHA-256 读取字节（staging→逐条目→整包），不是定时器/固定百分比；
- 前端任务卡按 jobId 绑定 Host job，旧 done job 不会覆盖新提交/新运行任务；
- 状态页提供普通用户可读的运行摘要和使用注意事项；
- 备份/恢复页参考旧 dshm-backup v0.1.8：服务状态、目录复制、基线/最近手动、最多 20 条列表、验证/预览/两阶段恢复；
- 手动备份与紧急备份不使用原生 confirm，失败页 emergency 使用内联两阶段确认；
- 手动备份、紧急备份、恢复任务显示真实任务卡；
- 旧备份插件共存只读；
- 全新、同核心版本实例的恢复预览与恢复入口（默认拒绝非全新目标）。

## 验证状态

### 外部独立桌面

以下结果由外部独立桌面执行者提供，**不是本机执行结果**：

| 项目 | 结果 |
|---|---|
| Node 全量 | **101/101 通过** |
| Chromium 场景 | **16/16 通过** |
| Python 全量 | **89 项，0 失败，0 错误，2 跳过** |
| `tools/check.mjs` | **153/153 通过** |
| `npm pack` 发布清单 | **17 个文件** |

### 同夹具性能对照

外部桌面在同一组合成夹具上对照 r14 与 r15，单位为进程峰值 RSS；事件循环为最长阻塞：

| 夹具 | r14（修复前） | r15（修复后） |
|---|---|---|
| 4×32 MiB JSONL 明文会话 | 328–333 MiB | **134–135 MiB** |
| 128 MiB 单帧 zstd 会话 | 467–472 MiB | **334–335 MiB** |
| 对应最长事件循环阻塞 | 295–376 ms | **66–95 ms** |
| 256 MiB ZIP 校验 | — | **未报告性能回退** |

这些数字只对应上述合成夹具和该外部桌面环境，**不是通用性能承诺**。

### 测试手机

- 普通手动备份通过；
- 64 MiB 单帧 zstd 合成会话备份成功，耗时约 **4.76 秒**，新备份约 **11.5 MiB**；
- 备份 ZIP、旁文件、整包 SHA-256 一致；
- 用户亲眼确认进度条符合预期；
- 测试合成目录已清理，既有会话未改动。

### 本机

本机 HarmonyOS 环境仍不能执行 Node/Chromium；本机实际执行的是 Python 辅助检查和静态检查，
不能替代桌面 Node/Chromium。详见 [TEST_REPORT.md](TEST_REPORT.md)。

## 安装

使用 GitHub 仓库的 `main`（本轮未创建新 tag）：

```text
github:huangshou1/dshm-boot-rescue-plugin#main
```

> `main` 是移动引用，不是 stable 通道。需要可复现安装时，请固定仓库历史中的 r15 commit ID。
> 本轮没有创建 tag 或 Release，也不要把 `main` 描述为 stable。

## 使用

1. 安装后冷启动 DSHM；
2. 正常页点击“安全中心”进入面板；
3. 启动失败时，若 Host 仍存活，可在失败页打开救援入口；
4. 救援写入后必须冷重启，并在重启后只读确认是否生效。

## 文档

- [设计说明](docs/DESIGN.md)
- [迁移说明](docs/MIGRATION.md)
- [外部验收与性能记录 r15](docs/history/EXTERNAL-VALIDATION-r15.md)
- [当前修复报告 r15](docs/history/FIX_REPORT-r15.md)
- [当前测试报告 r15](docs/history/TEST_REPORT-r15.md)
- [P2-1 性能复测方法与结果](test/performance/README.md)
- [r14 修复报告](docs/history/FIX_REPORT-r14.md)
- [r14 测试报告](docs/history/TEST_REPORT-r14.md)
- [r13 修复报告](docs/history/FIX_REPORT-r13.md)
- [r13 测试报告](docs/history/TEST_REPORT-r13.md)
- [r13 测试夹具勘误](docs/history/R13-FIXTURE-ERRATA.md)
- [r12 口径勘误：20,000 与实际 40,000 条目](docs/history/R12-ERRATA.md)
- [r12 摘要](docs/history/RC12-FIX_REPORT.md)
- [r12 测试摘要](docs/history/RC12-TEST_REPORT.md)
- [r11 修复报告](docs/history/FIX_REPORT-r11.md)
- [r11 测试报告](docs/history/TEST_REPORT-r11.md)
- [r10 P0/P1 加固记录（含未执行边界）](docs/history/FIX_REPORT-r10.md)

## 备份安全

- 备份包中包含**明文聊天记录和工作区内容**；
- 设计上排除凭据文件，插件清单只保存 name/version；
- 不得把真实备份上传到公开仓库、对话、Issue 或 Release；
- 恢复前请确认备份目标、核心版本和冲突提示。

## 旧插件共存

检测到旧 `dshm-backup` 仍安装并启用时，本插件进入共存只读模式：备份写入、恢复、轮换和基线全部禁用，只允许只读列出/校验/预览。

- 只有明确确认旧插件不存在（`absent`）时才可能允许写入；
- 不自动停用、卸载或删除旧插件；
- 旧插件存在但状态无法确认时继续 fail closed。

## 恢复限制

- 只允许**全新实例**；
- 核心版本必须 **exact 匹配**；
- 备份格式必须兼容；
- 非全新目标、核心版本不一致或未知时一律拒绝；
- 不存在“确认后继续”的跨版本或非全新目标旁路；
- 恢复成功后必须冷重启，重启前不要新建会话；
- **恢复写入当前由服务端安全闸门关闭**：`/backup/api/restore` 返回 503
  `RESTORE_SAFETY_GATE`，前端按钮同样禁用；只有在 Node 24 的 P0 回归全部执行通过后，
  才允许由代码审查显式翻转 `RESTORE_WRITE_GATE`；
- 救援严格 rows-only：`.dshm-plugin-rows.yml` 结构无法解析时只读报错，不写
  `cordis.patch.yml` 的 `patch-fallback`；
- 内存 journal 不支持崩溃后自动回滚；回滚未确认时会保留恢复前 registry 快照并要求人工核对。

## 当前验收限制

- 外部桌面 Node 101/101、Chromium 16/16、Python 89 项（0 失败、0 错误、2 跳过）、
  `tools/check.mjs` 153/153 通过，`npm pack` 清单 17 个文件；
- 性能对照只覆盖同夹具的外部桌面运行；测试手机只完成普通手动备份和 64 MiB 单帧 zstd
  合成会话备份，**不是主力平板验收**；
- 面板响应时延和关闭/重新打开未单独形成真机结论；
- 未执行真实恢复；完整真实救援/恢复链尚未验收；
- 恢复写入、救援写入和跨版本恢复均未开放或未验收；
- 完整 rows→Web boot 与完整回滚链尚未闭合；
- 单会话仍整文件读入，单帧 zstd 仍完整解压为一个明文 Buffer，恢复端仍有整读/双份事件数组
  内存风险；本轮没有把 P2-1 描述为全部解决；
- 内存 journal 不等于崩溃自动回滚。

本版本不是生产可用版本，也不应被描述为“绝对安全”“完整恢复已验证”或 stable。

## 公开文件结构

```text
package.json
cordis.patch.yml
README.md
LICENSE
.gitignore
docs/
  DESIGN.md
  MIGRATION.md
lib/
  backup-service.js
  backup.js
  client.js
  coexistence-policy.json
  coexistence.js
  format.js
  index.js
  rescue.js
  restore.js
  util.js
  zip.js
```

## License

MIT。见 [LICENSE](LICENSE)。
