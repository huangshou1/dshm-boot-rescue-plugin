# TEST_REPORT-r8 — dshm-boot-rescue v1.1.0 离线候选 r8

## 0. 环境与分级

| 项 | 实际 |
|---|---|
| 本机 Node/Chromium | 无可用 Node/Chromium |
| A 静态检查 | **PASS=98 / FAIL=0 / SKIP=0，退出码 0** |
| B Python | **testsRun=74 / failures=0 / errors=0 / skipped=0，退出码 0** |
| C Node 24（r8） | **未执行（0 项）** |
| Chromium（r8） | **未执行** |
| D 真机 | 未执行 |
| 外部 r7 历史结果 | Node 52/52、Chromium 2/2 组；历史 r7 证据，不能替代 r8 |

## 1. 固定基线

- r7 ZIP：281784 B / 61 条目；
- SHA-256：`510cb3b24a70aa858e98b9f7c15597a41436b7605d5756709f88f6e0254c3109`；
- 基线内 60 个内容文件哈希匹配；
- r7 ZIP 未修改。

## 2. r8 Node 契约测试文件

新增 `test/node/loader-contract.test.mjs`：

- materializer Array/generator/空 generator；
- 旧插件 id/name、嵌套 generator；
- 非法结构（null/标量/Map/Set/plain iterable/async-only/array-like/function）；
- 异常 iterator/next/return/step getter/entry getter；
- 4096 边界与 4097 拒绝；
- Host 扫描 fiber.state=3/no-fiber；失败显式 ok:false；
- 合成数据，不触发真实备份或配置写入。

更新 `test/node/coexistence.test.mjs`：

- 保留原非法形状断言；
- 新增合法 generator 接受；
- 新增 Map/Set/plain iterable/array-like 拒绝。

## 3. A 级：静态检查

- **PASS=98 / FAIL=0 / SKIP=0；退出码 0**。
- 新增检查：统一 materializer、4096 上限、Array/generator 契约、Map/Set/plain/async 拒绝、
  Host 扫描共用 materializer、r8 Node/Python 测试存在。
- 这是结构/源码检查，不是 Node 行为执行。

## 4. B 级：Python 辅助模型

- **testsRun=74 / failures=0 / errors=0 / skipped=0；退出码 0**。
- 新增 `test_r8_fixes.py`：检查 materializer 契约、两条路径共用、Node 测试覆盖边界、
  原有安全修复保留。

## 5. Node 24（本机未执行）

本机 `node`/`node24` 不可用；无法记录 r8 的 Node 测试总数、通过数、失败数、跳过数、退出码。

外部执行命令（参考）：

`node --test test/node/`

必须真实记录 Node 版本和实际测试结果；r7 外部 52/52 不得填作 r8 结果。

## 6. Chromium（本机未执行）

r8 未修改 client.js；仍需外部真实 Chromium 重跑：

`CHROMIUM_BIN=/path/to/chromium node --test test/browser/dom-mount.test.mjs`

应重跑原十场景、r7 版本/鼠标/触摸/拖拽测试，以及 Enter/Space、状态切换监听器清理、
active pointer capture 丢失补测；不得修改 client 绕过。

## 7. 安全与边界

- 全部测试使用合成数据；
- 不读取真实备份、不模拟真实凭据；
- 不安装、不替换真机目录、不重启、不热挂载、不调用 apply；
- 不删除旧 dshm-backup；不开放备份写入；
- 不执行救援/恢复/主动备份。

## 8. 未闭合限制

1. r8 的 Node 24 与 Chromium 测试尚未本机执行，需外部真实环境复核；
2. 外部 r7 历史结果不能替代 r8；
3. r8 未安装，未做真机 D 级验收；
4. 不宣称 D1B/D2 已完成，不宣称完整 rows→Web boot/回滚链闭合。
