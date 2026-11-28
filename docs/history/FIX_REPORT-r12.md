# FIX_REPORT — r12 详细

> 日期：2026-11-27（Asia/Shanghai）
> 本文件记录源码修改；**不是执行通过记录**。本机无 Node/Chromium。

## 1. 真实 verify 进度

### util.sha256File(filePath, onProgress)

- 仍返回小写 SHA-256 字符串的 Promise；不传回调时行为不变。
- 传回调时先 `stat` 得到真实文件大小，回调 `(0,total)`；数据块读取后回调 `(done,total)`。
- 只报告实际从流读到的字节；不把文件整体读入内存。
- 回调异常被吞掉，不改变哈希结果。

### zip.hashZipEntries(filePath, options)

- 可选 `options.onProgress(doneBytes,totalBytes,info)`。
- `totalBytes` 只累加非目录条目的声明明文大小；目录条目完全跳过，不产生虚假工作量；
  `info={entry,entryIndex,entries}`。
- 每个条目仍通过 `computeEntrySha256` 流式读取、校验大小/CRC；每读一块调用字节回调。
- 返回值仍为 `{entries,totalSize}`；无回调时行为不变；回调异常被吞掉。

### backup.verifyBackupFile

- 新增 `options.onProgress(percent,message)`。
- 阶段与来源：
  - 2% 读取备份文件；
  - 5% 解析中央目录；
  - 8% 读取 manifest.json；
  - 10% 开始逐条目校验；10–60% 由 `hashZipEntries` 的真实 done/total 映射；
  - 60% 逐条目完成；60–95% 由 `util.sha256File` 的真实整包读取字节映射；
  - 95% 整包完成；97% 旁文件核对；100% 校验完成。
- 百分比单调、0..100 不越界，相同百分比不重复；不用定时器，不使用 10/40/80/90。
- 校验出错时保留原错误语义，不吞错；回调异常不影响结果。

### 服务与 inspect

- `/backup/api/verify` 初始 2%，把 `startJob` 的 progress 传入 `verifyBackupFile`；
  不再只发 8% 和 100%。
- `inspectBackup(options.onProgress)`：2/5/8%，10–70% 真实条目字节，70–90% 整包 SHA，
  90/92/95% 旁文件与目标检查，100% 预览完成。服务 `/api/inspect` 同样传入。
- 备份创建路径 `verifyWrittenZip` 仍使用 hashZipEntries 无进度调用，避免扩大范围。

## 2. jobId 绑定

- 正常页所有 backup/verify/inspect/restore POST 成功均保存 `jobId`；失败页 emergency 也保存。
- 新增 `reconcileTaskWithJob`：
  - `submitting/running` 且无 jobId：不接受任何 Host job；
  - 有 jobId：仅接受 `job.id === task.jobId`；
  - `timeout` 且同一 jobId：可恢复更新；
  - 非同源 `rescue/disable/rollback`：直接忽略 backup job；
  - 无任务或上一个 done 且 Host 有新的 running job：刷新/首次打开时收养并写入 jobId。
- 新 POST 成功创建全新 task 对象，清掉旧 result/error/jobWarnings/verify。
- `renderTaskCard` 不再改写任务；只渲染归一化后的 `model.task`；任务号元信息仅在 job.id 匹配时显示。
- `scheduleJobPoll` 在旧 job 已完成但新任务已绑定 jobId 时继续等待新 job，不因旧 job 停止。
- 保留 generation/single-flight；关闭仍递增 generation 并清 timer。

## 3. 测试

### 新增 Node `verify-progress.test.mjs`（5 项，未执行）

1. `hashZipEntries` 目录条目不计入、多条目字节进度、回调异常不破坏；
2. `sha256File` 真实字节进度且返回契约不变；
3. 真实 `createBackup` + `verifyBackupFile` 多阶段/多值/单调/100%，无回调与异常回调；
4. 损坏 ZIP/空 ZIP 失败且不抛出、进度单调；
5. `inspectBackup` 不再只有 5%/100%。

### 新增浏览器（未执行）

- 真实生产链 20,000 条目合成 ZIP：真实 HTTP 路由、真实 service、真实 verify；
  记录 POST 202/耗时、轮询次数、真实百分比、aria-valuenow、宽度；损坏 ZIP 显示后端错误。
- 初始旧 done job + 延迟 POST：等待期间不显示旧结果。
- POST 返回 A 后先返回旧 B 再 A：B 不覆盖 A。
- 轮询失败后恢复；running→finalizing→done；finalizing 继续、终态停止。
- 手动刷新不创建第二条轮询链（既有关闭/重开用例扩展）。

### r11 漏测

- registry 增加额外工作区、工作区额外字段、global 内容变化；
- 快照失败报告新增 `cause`/`causeCode` 并断言；
- `registryState=absent` + `registryWriteAttempted=true` 回滚删除并回读不存在；
- `result.stateWarning` 由 `startJob` 合入 `job.warnings`，完成态也展示 warnings。

## 4. 安全边界

- 未改 `RESTORE_WRITE_GATE.enabled=false`，无跨版本/非全新目标/闸门旁路。
- 未读取真实 sessions/工作区/备份正文/token/cookie/私人文件。
- 未执行真实备份/恢复/救援写入、插件安装/卸载、profile 配置写入、冷重启。
- 未 commit/tag/push/Release/上传真实备份。
- r10 P2-1 大文件整包读取、同步 zstd、逐行 JSON 未重写，继续列为未解决；
  内存 journal 不声称崩溃恢复。
