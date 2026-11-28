# FIX_REPORT-r8 — dshm-boot-rescue v1.1.0 离线候选 r8

## 0. 基线与范围

| 项 | 实际 |
|---|---|
| 固定基线 | `build/dshm-boot-rescue-1.1.0-src-candidate-r7.zip` |
| 基线大小/条目 | 281784 B / 61 |
| 基线 SHA-256 | `510cb3b24a70aa858e98b9f7c15597a41436b7605d5756709f88f6e0254c3109`（实际值见 FINAL-CHECK；r7 未修改） |
| 包名/版本 | `dshm-boot-rescue` / `1.1.0`（r8 仅为未安装候选标识） |
| 修改范围 | `lib/coexistence.js`、`lib/backup-service.js`、对应 Node/Python 测试和候选文档 |

未修改 Host 路由、救援写入、恢复、备份格式、路径策略、client 状态机、版本显示或拖拽代码；
未修改 `package.json` 依赖、`cordis.patch.yml`、rows、bundles 或 profile 配置。

## 1. core.96 loader.entries() 契约

core.96 `@deepseek-ai/cordis-plugin-loader` 1.0.6 的 `EntryTree.entries()` 是 generator：

```js
*entries() {
  for (const entry of Object.values(this.store)) {
    yield entry;
    if (!entry.subtree) continue;
    yield* entry.subtree.entries();
  }
}
```

r7 只接受 Array，因此 core.96 合法 generator 被误判为 unknown。

r8 在 `lib/coexistence.js` 新增 **唯一** 的严格有界 materializer：
`materializeLoaderEntries(loader)`。

- 接受 Array；
- 接受同步、非 plain 的 iterable/generator（要求 `Symbol.iterator` 返回带 `next()` 的 iterator）；
- 最多 4096 项；第 4097 项即 unknown/error；
- 失败/超限时尽力调用 `iterator.return()`；清理异常不改变失败；
- 拒绝 null/undefined/string/number/boolean/bigint/symbol/function、Map/Set、普通对象
  （即使添加 Symbol.iterator）、async-only、array-like、iterator/next/return/字段 getter 抛错；
- 每个条目校验：entry 非 null 对象且非 Array、options 非 null 对象且非 Array、
  options.id/name 若存在必须是字符串；失败即 `ok:false`；
- 不把 generator 转成默认空数组；合法空 generator 才表示确认空 entries。

## 2. 两条消费路径共用同一实现

### 2.1 coexistence

`findLoaderEntry()` 调用 `materializeLoaderEntries(loader)`：

- 失败 ⇒ `{ known:false, entry:null, error:"loader.entries() 返回结构非法：…" }`；
- 成功 ⇒ 在已验证条目中匹配 `options.id` / `options.name === "dshm-backup"`；
- 合法空 generator + 其余事实已知时，分类器才可能给 absent/writeAllowed=true；
- 旧备份插件命中时继续禁止写入；enabled/disabled/registered-unmounted/unknown 策略不变。

### 2.2 Host 软失败扫描

`lib/backup-service.js` 新增 `scanHostLoaderEntries(loader)`，并导入同一个
`materializeLoaderEntries`（没有第二套宽松逻辑）：

- materialize 失败 ⇒ `{ ok:false, reason:"loader.entries() 结构非法：…" }`；
  `detectHostSidePluginFailures()` 显式返回失败，不再报告 `ok/suspects=[]`；
- 成功 ⇒ 遍历已验证条目，识别 `fiber.state === 3` 或 no-fiber；
- 字段 getter 抛错 ⇒ `ok:false`，不静默跳过；
- 纯扫描函数不写状态、不触发 emergency；副作用仍只在原 detector 内发生。

## 3. Node 测试

新增 `test/node/loader-contract.test.mjs`，覆盖：

- Array 原行为；
- 空 Array / 空 generator；
- generator 旧插件 id/name；
- core.96 嵌套 subtree generator；
- 合法空 generator + absent facts；
- 合法空 generator + manifest 登记旧插件 → 禁止写入；
- null/undefined/字符串/数字/普通对象/Map/Set/plain iterable/async-only；
- generator 首项/中途/结束抛错；
- null entry/Array entry/缺失 options/标量 options/id-name 类型非法/getter 抛错；
- 4096 边界与第 4097 项拒绝（含 iterator.return 的 finally 清理）；
- Host 扫描 generator 识别 fiber.state=3 与 no-fiber；
- 扫描失败显式 ok:false，不返回 suspects=[]。

同步更新 `test/node/coexistence.test.mjs`：保留全部非法形状拒绝断言，
新增合法 generator 接受、非法 Map/Set/plain iterable/array-like 拒绝断言。
新增 `test/python/test_r8_fixes.py`（B 级）。

## 4. 本机执行

| 等级 | 结果 |
|---|---|
| A 静态检查 | **PASS=98 / FAIL=0 / SKIP=0，退出码 0** |
| B Python | **testsRun=74 / failures=0 / errors=0 / skipped=0，退出码 0** |
| Node 24 | **本机未执行（无可用 Node CLI）** |
| Chromium | **本机未执行（无 Chromium）** |
| D 真机 | 未执行 |

外部 r7 的历史 Node/Chromium 结果属于 r7，不能替代 r8 新增/修改测试结果。

## 5. 未闭合限制

1. r8 新增/修改 Node 测试与 Chromium 回归尚未在真实 Node v24.2.0 + Chromium 环境执行；
2. r8 未安装、未替换真机目录、未重启、未调用 apply；
3. 不开放当前备份写入；旧 dshm-backup 仍保留；
4. D1B/D2 的诊断结果不回填为已完成；
5. 不宣称完整 rows→Web boot 链或完整回滚链已闭合。
