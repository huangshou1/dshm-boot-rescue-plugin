# Node 24 测试

> **当前 r15 状态：外部独立桌面已执行 101/101 通过；本机 Node CLI 仍被系统策略拒绝，
> 本机没有执行。** 外部结果不是 HarmonyOS/ArkWeb 真机验收。
> 历史 RC6 外部结果“45/45 通过”只适用于旧的 RC6/Node v24.2.0 时间点，不能描述当前
> 101 项测试。

## 运行方式（PC / Node 24.x）

必须显式展开测试文件，不能把目录当模块：

```bash
node --test test/node/*.test.mjs
```

建议记录：

```bash
node --version
```

当前测试文件共 **101 项**（`^test(` 静态计数）；修改后数量可以增加，不得为维持数量删除用例。

## 文件

| 文件 | 覆盖 |
|---|---|
| `incident-regression.test.mjs` | 事故 inject；rows disabled 与 Web boot 客户端图关系；严格单层写入 |
| `rescue.test.mjs` | 解析/禁用块/幂等/精确回滚/快照原子写/外部并发修改 |
| `coexistence.test.mjs` | 旧 dshm-backup 共存 5 状态矩阵（fail closed） |
| `backup-format.test.mjs` | 备份格式/限制/ZIP 常量/恢复确认门槛 |
| `security.test.mjs` | 结构安全不变量（零静态 inject/无 dsh.client/无禁用 API/路由隔离） |
| `attach.test.mjs` | attachRescue/apply 真实调用：webServer 可用/暂不可用/ctx.get 抛错/有界降级/注入幂等 |
| `backup-paths.test.mjs` | own/legacy 统一 resolver：遍历/相似前缀/目录/符号链接/非 ZIP/空下载根 |
| `restore-hardening.test.mjs` | 恢复目标未知状态拒绝；核心版本硬门槛（无 allowVersionMismatch 旁路） |
| `backup-roundtrip.test.mjs` | 完全合成数据的备份→校验→预览→恢复往返（不含真实备份） |
| `p0-restore-safety.test.mjs` | registry 完整 canonical 对抗（含额外工作区/字段/global）、快照错误契约与 cause、回滚三态、absent 删除、zstd、锁所有权 |
| `backup-capacity.test.mjs` | payload/ZIP/manifest 边界、预检 vs 写后复验一致性、失败不删旧备份 |
| `job-api.test.mjs` | verify/inspect 后台任务、共存只读、安全闸门、profile 一致性、running 布尔 |
| `job-finalization.test.mjs` | 首次 `running:false` 即含 state 保存/锁释放错误；收尾顺序；stateWarning 合入 warnings |
| `session-performance.test.mjs` | P2-1：两阶段会话读取/变更 fail closed/容量先于 staging/异步 JSONL-zstd 行扫描 |
| `verify-progress.test.mjs` | 真实 hashZipEntries/sha256File/verifyBackupFile/inspectBackup 字节进度；空/损坏 ZIP；回调异常 |
| `dshm-reference/` | 从安装核心树提取的 applyEntryPatches/客户端图过滤条件（见 PROVENANCE.md） |

## 浏览器测试

`test/browser/dom-mount.test.mjs` 需要真实 Chromium 与 `CHROMIUM_BIN`。当前包含 16 组场景：

- 原有 DOM 挂载/互斥/拖拽等 4 组；
- verify 失败：进度 10→40→80→90、具体错误多行显示、“失败于写后校验”；
- 关闭面板停止轮询、重新打开恢复 Host 任务轮询；手动刷新不建第二条链；
- r12 jobId 绑定：旧 done job + 延迟 POST 不显示旧结果；旧 B/新 A 竞态；
- r12 轮询失败恢复、running→finalizing→done、终态停止；
- r12 真实生产链（真实 HTTP/service/verify + 合成 40,000 条目 ZIP）与损坏 ZIP。

本机无 Chromium，未执行；外部独立桌面已执行 16/16 通过，但不是真机验收。

## 证明力边界

- 通过 Node 24 测试只算 C 级证据；真机安装/救援/恢复仍属 D 级，未验收。
- Python 辅助测试不能替代本目录测试。
- 外部 101/101 不是本机结果，也不能消除单会话整读、单帧完整解压和恢复端内存残余。

r13 新增：
- 真实生产链超过 12 秒用例（59,997 × 4 KiB + manifest，硬断言总耗时 ≥12,000ms；未执行）；
- 合成 jobId 竞态：空 job/旧 running/旧 done、timeout 同 jobId 恢复、Host running 收养、done→新 running 收养、rescue/disable/rollback 不被 backup job 覆盖、失败页 emergency 旧 done 不覆盖；
- `renderTaskCard` 纯渲染源码契约（Node 计数）。

r14 补正：
- 原始 r13 外部 Chromium 13/15；两项失败是任务号十六进制正则、备份页刷新按钮名称；
- 长任务完整 jobId 改由 Host job/POST 记录比较，界面只校验展示前缀；
- 刷新按钮增加 `data-role=rescue-refresh` / `backup-refresh`，点击后断言实际 `/state`；
- 新增 timeout 不同 jobId 负向测试，Chromium 组数为 16（静态计数，不是通过数）；
- timeout 固定文案只显示一次。

r15 外部桌面：
- Node 101/101 通过，Chromium 16/16 通过；
- Python 89 项（0 失败、0 错误、2 跳过），`tools/check.mjs` 153/153；
- `npm pack` 发布清单 17 个文件；
- 这些是外部结果，不是本机结果；面板响应时延、关闭/重开和完整恢复链仍未单独验收。

