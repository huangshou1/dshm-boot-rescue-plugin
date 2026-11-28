# Node 24 测试

> **r16 状态：本机仍不能执行 Node，以下为测试文件中的用例数量，不是通过数。**
> 当前静态计数 **105 项**；r16 新增恢复开放路径尚未在本机或外部桌面执行。
> 不得把 r15 的 101/101 写成本轮结果。

## 运行

```bash
node --version
node --test test/node/*.test.mjs
```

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
| `restore-hardening.test.mjs` | 目标未知状态拒绝、核心版本硬门槛、无 `allowVersionMismatch` 旁路 |
| `backup-roundtrip.test.mjs` | 合成备份→校验→预览→恢复往返 |
| `restore-open.test.mjs` | 服务端恢复开放：有效预览/确认正向、过期/身份变化/核心不符/目标变化/并发拒绝 |
| `p0-restore-safety.test.mjs` | registry 对抗复验、快照/写入失败回滚、恢复后篡改、zstd 首帧、锁所有权 |
| `backup-capacity.test.mjs` | payload/ZIP/manifest 边界、预检与写后复验、失败不删旧备份 |
| `job-api.test.mjs` | verify/inspect 后台任务、恢复确认/预览门槛、共存只读、profile 一致性 |
| `job-finalization.test.mjs` | 首次 `running:false` 即含收尾错误、终态顺序、warnings 合入 |
| `session-performance.test.mjs` | 两阶段会话读取、变更 fail closed、容量先于 staging、异步行扫描 |
| `verify-progress.test.mjs` | 真实字节进度、空/损坏 ZIP、回调异常 |
| `dshm-reference/` | 从安装核心树提取的 loader/客户端参考代码（来源见 `PROVENANCE.md`） |

## 浏览器

`test/browser/dom-mount.test.mjs` 需要真实 Chromium 与 `CHROMIUM_BIN`，当前静态计数 16 组。
本机无 Chromium，未执行；r15 的 16/16 不能作为 r16 结果。

## 边界

- Node/Chromium 通过不等于 HarmonyOS/ArkWeb 真机验收；
- 本机 Python/静态检查不能替代 Node 行为测试；
- 不得为维持数量删除安全测试或放宽断言；
- 恢复写入仍只允许 exact 核心版本、全新目标、有效预览和显式确认。
