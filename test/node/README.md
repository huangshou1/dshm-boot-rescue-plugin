# Node 24 测试

> **r17 状态：本机没有可执行的 node，Node 测试本轮未在本机执行。**
> 本文列出的用例数量只是静态计数，**不是通过数**；r17 结果待外部桌面环境执行。
> 不得把 r16 或更早的历史通过数写成 r17 结果。

## 运行

```bash
node --version
node --test test/node/*.test.mjs
```

需要 Node 24（使用内置 `node:test`），不依赖第三方包。执行时只允许使用临时目录和合成数据，
不得读取真实 sessions/attachments/profile 或真实备份。

## 文件

| 文件 | 覆盖 |
|---|---|
| `incident-regression.test.mjs` | 事故 inject、rows disabled、启动失败页关系、严格单层写入 |
| `rescue.test.mjs` | 解析/禁用块/幂等/精确回滚/快照原子写/外部并发修改 |
| `coexistence.test.mjs` | 旧 dshm-backup 共存状态矩阵（fail closed） |
| `backup-format.test.mjs` | 备份格式、限制、ZIP 常量、恢复门槛 |
| `security.test.mjs` | 零静态 inject、无 dsh.client、路由隔离、无禁用 API |
| `attach.test.mjs` | attachRescue/apply 降级与幂等 |
| `backup-paths.test.mjs` | own/legacy 备份解析、遍历/相似前缀/符号链接/非 ZIP |
| `restore-hardening.test.mjs` | r17 版本分类、目标未知拒绝、`allowVersionMismatch` 无效、跨版本确认独立校验 |
| `restore-open.test.mjs` | 服务端恢复：有效预览/确认正向、过期/身份变化/目标变化/并发拒绝、版本边界 |
| `restore-cross-version.test.mjs` | r17 跨版本：只读预览字段、7 条风险、`crossVersionConfirm` 门槛、按版本元组复核、成功/失败报告 |
| `backup-roundtrip.test.mjs` | 合成备份→校验→预览→恢复往返 |
| `p0-restore-safety.test.mjs` | registry 对抗复验、快照/写入失败回滚、恢复后篡改、zstd 首帧、锁所有权 |
| `backup-capacity.test.mjs` | payload/ZIP/manifest 边界、预检与写后复验、失败不删旧备份 |
| `job-api.test.mjs` | verify/inspect 后台任务、恢复确认/预览门槛、共存只读、profile 一致性 |
| `job-finalization.test.mjs` | 首次 `running:false` 即含收尾错误、终态顺序、warnings 合入 |
| `session-performance.test.mjs` | 两阶段会话读取、变更 fail closed、容量先于 staging、异步行扫描 |
| `verify-progress.test.mjs` | 真实字节进度、空/损坏 ZIP、回调异常 |
| `dshm-reference/` | 从安装核心树提取的 loader/客户端参考代码（来源见 `PROVENANCE.md`） |

## r17 语义要点（断言依据）

- 版本分类四类：`exact` / `core-mismatch` / `format-mismatch` / `unknown`；
- 只有“核心/上游不同但备份格式可识别、会话格式与工作区格式明确且一致”才允许跨版本预览；
  核心未知、格式不同、格式未知仍拒绝（`BACKUP_VERSION_UNKNOWN` / `BACKUP_FORMAT_INCOMPATIBLE`）；
- `/api/restore` 的 `crossVersionConfirm` 由服务端独立校验，`allowVersionMismatch` 等字段无效；
- `/api/backup` 只创建 manual；`kind:"baseline"` 或非 manual 返回 `BACKUP_KIND_NOT_ALLOWED`；
- Host 扫描 `failedCount` 只统计 `fiber.state=3`，no-fiber 计入 `noFiberCount` 且只作诊断；
- 所有新备份记录 `triggerSource`；自动基线默认关闭。

## 浏览器

`test/browser/dom-mount.test.mjs` 需要真实 Chromium 与 `CHROMIUM_BIN`。
本机没有 Chromium，**本轮未执行**；r15/r16 的历史 Chromium 通过数不能作为 r17 结果。
r17 浏览器结果待外部桌面环境执行。

## 边界

- Node/Chromium 通过不等于 HarmonyOS/ArkWeb 真机验收；
- **r17 真机验收尚未执行**；r16 的历史桌面复跑与手机真机验收不是 r17 验收；
- 本机 Python/静态检查不能替代 Node 行为测试；
- 不得为维持数量删除安全测试或放宽断言；
- 恢复写入仍只允许有效预览、全新目标、显式确认；跨版本还要求格式明确一致与服务端
  `crossVersionConfirm` 独立校验，成功不代表冷启动兼容性验收。
