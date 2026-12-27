# dshm-boot-rescue

> **r19.27 / 1.8.2 返工源码**：基于 r19.26 补齐冷重启写入门禁，并将取消安全模式的预览绑定到当时核验的私有快照。桌面测试与全量检测由独立测试执行方完成，结果见本地测试报告（未随本仓库上传）；真机验收尚未执行。

> 下列 r19.23（1.7.6）及更早的验证结果为历史记录。

DSHM（HarmonyOS / DeepSeek Harness）安全中心插件：备份、校验、只读预览、全新实例恢复（同版本或经服务端独立确认的跨版本），以及启动失败页救援与回滚。

## 当前状态

### r19.27 恢复模式边界

- 本插件只在 Host 进程已启动、路由/页面可用时提供集成入口；原生 ArkTS “Host 尚未启动时跳过 Host 链并直接进入恢复页”的能力不可被插件复制。Host 崩溃、无失败页/无注入链和原生层崩溃仍需 DSHM 原生恢复入口处理。
- `DSHM_RECOVERY_DIR` 必须与 `<dsh>/recovery` 真实路径吻合且目录结构有效才开放原生恢复写操作。`last-good` 与 `checkpoints/slot-1..3` 仅只读复用；插件不会轮换它们或写入原生健康快照。配置检查点恢复仅涉及 `state.json`、profile package/patch/rows/market state、home patch，不是会话/工作区/完整数据备份。
- 检查点只向正常 `ondevice` 实例恢复；快照若指定核心版本，该版本须已安装且通过结构校验，不要求与正在运行的核心相同，也不要求当前 `state.json` 健康。预览绑定原始 manifest 与六项载荷，执行前复验并先保存、回读私有配置前像。中途失败按原事务处理；成功后由用户另行确认整机冷重启。
- CoreStore 回滚仅在 previous 已安装且结构有效、与 effective current 不同且 state JSON 合法时允许；保留 `history`，写入前保存私有快照，原子替换并回读校验。核心状态写入失败时还原原字节；写入成功后仅清理正常 home 的 `.dshm-boot-failed` 普通文件。清理失败不撤销回滚，仍需另行确认冷重启。
- safe-home 采用原生隔离模式，不等于“只停用插件”或全新空 home。原生 version 1 标记即使没有 `source` 也识别为待生效；当前已运行 safe-home 优先显示。仅本插件拥有且尚未生效的标记可取消；执行时须重新核验标记及其私有快照与预览一致。不覆盖外部、损坏或无法核实的标记。
- 重启按钮另行确认后，仍须通过 profile 确认、只读、共存、任务忙和共享写锁检查，才能经 `<DSH_HOME>/host-exit-mode=app-restart` 请求 DSHM 重启。不在同一 Host 进程内重启 Node，请求返回不等于重启已完成。若实际已运行新版内置安全中心，由其提供退出；否则完全退出后用桌面 DSHM 快捷方式“恢复模式”进入原生恢复页，再选择“退出安全模式并重启”。源码同步到 GitHub 不等于设备运行新版内置核心。
- 状态区展示失败标记（原生纯文本或 JSON）、近 10 份启动失败记录和启动摘要的脱敏原因、阶段与时间，以及隔离元数据、Host-ready 脱敏字段和检查点状态。不返回原始日志、路径、凭据或任意载荷；缺失和无法核实不会显示成正常。

- 上一轮包版本：**1.7.4**（`package.json` 由 r19.20 的 1.7.3 升级为 1.7.4；`npm pack` 包名 `dshm-boot-rescue-1.7.4.tgz`，发布包仍为 17 个文件；实际打包/校验结果以 r19.21 修复说明与测试日志为准）。
- 上一轮制品身份：**r19.21 本地候选（1.7.4；修复风险摘要把 affected 误列为肇事、摘要“已自动勾选”与真实复选框不一致、手动改选后仍显示过期自动数量、复制诊断不区分 culprit/affected/当前选择；修复 59,999 条目真实备份下完整 `/state` 超出旧 12s 超时、ZIP 中央目录解析长时间阻塞事件循环，以及任务 timeout 后自动刷新导致终态提示一闪而过/不同 jobId 误覆盖；保留 r19.20 风险证据权威/权威空状态与 r19.19 writer-lock 真实路径修复、r19.18 顶部入口单行横滑/自动备份独立浅色子视图/触摸滚动、r19.17 A+ 链布局等全部既有修复）**。它不是 stable 版本，也不是生产可用版本；r19.21 真机安装验收与外部独立审验尚未执行。前一版 r19.20 本地候选（1.7.3）及更早版本为历史。
- **r19.3 已完成外部独立桌面审验；r19.4 外部审验发现重复标记未全部 fail closed、r19.4 未通过。** r19.5 修复重复标记全量 fail closed；r19.6 修复空 marker id 异常计数与 `/disable` 409 `rescue-marker-anomaly`；r19.7 新增回答完成后备份、下次启动补备、独立设置文件与 A/B/C 清理策略；r19.8 修复健康判定/完整校验/设置保存并发/前端提示/任务卡片字体；r19.9 保留全部既有修复与能力，修复恢复后侧边栏标题显示（按上游 session/title + session_projcache 契约在恢复事务内重建标题缓存），新增用户插件实际安装文件随备份恢复（恢复后全部默认关闭），以及带明确证据的“建议卸载插件”高危警示与 Host 独立风险确认；r19.10 修复目标已有有效启用行（rows/insert/profile/home patch）可绕过默认关闭、把 profile/rows/救援插件/核心配置纳入预览指纹并在执行前按 RESTORE_PREVIEW_STALE 拒绝、默认关闭改为最终路径与有效启用来源复验后动态判定、插件版本兼容对齐上游 semver includePrerelease:true 与 workspace peer，并修正跨版本“不恢复插件程序”的相反文案；r19.11 修复嵌套在 `group:true` 的 `config` 子行与非 group 预设 `config.plugins` 子行中的启用配置可绕过默认关闭（按上游 `applyPatches` 语义合成 bundle patches → profile patch → rows → home patch 并递归分析，覆盖多层 group、config 替换旧子行移除、向既有 group insert、disabled/name mismatch/同 id last-wins，动态或无法证明时 fail closed），修复 SemVer 对单独 `^`/`~`/`~>` 误判为通配、对 `||`/`1.2.3 ||`/`|| 1.2.3` 误判为无效范围的边界，并修正 Chromium 冲突文案断言；r19.12 仅修复 SemVer 核心版本字段 major/minor/patch 与范围展开 +1 的安全整数边界（>9007199254740991 的版本或范围不得误判合法/兼容；超安全/递增越界分别进入无效范围与 `engine-metadata-invalid`），不重写、不削弱 r19.11 已通过的嵌套启用来源/上游补丁合成/最终复验回滚实现。r19.13 仅修复气泡入口精简使用说明缺少“紧急备份不等于健康基线”警示。r19.14 修复：自动备份只允许回答完整结束与合法启动补备两个来源、只产生 `baseline`（删除 Host loader `fiber.state=3` 自动触发 `emergency` 抢备，改为只记录诊断）；待补备标记改为可追溯到真实 `turn/end completed` 事件的结构化证据，旧布尔标记与初始化不再产生虚假标记；没有有效内容时一律 `BACKUP_EMPTY` 失败，不发布空备份、不清理旧备份；四类备份（`baseline`/`emergency`/`manual`/`pre-restore`）由同一判定统一文件后缀、manifest、界面、清理与健康基线判断，并新增恢复前 `pre-restore` 安全快照；启动图篡改（内置/必需客户端条目被重定向到第三方插件 bundle、原始插件行被移除）与失败页派生证据进入紧急页风险列表、备份 manifest `faultEvidence`、恢复预览与结果，风险令牌绑定备份 SHA、插件 id/名称/版本/类别/来源/证据/建议；紧急备份与停用/恢复写入互斥，运行中返回真实任务信息，任务结束/页面重开/回调丢失后释放或恢复任务状态；备份/恢复旁新增独立“自动备份”小气泡集中展示设置并保持五标签页与紧急态只读；备份/恢复界面直接解释四类后缀与 A/B/C 清理范围。r19.5–r19.14 已有本机回归记录，尚未经过外部独立桌面复跑；r19.14 真机验收尚未执行。r19.15 新增备份格式 v2 与文件级增量自动基线链（周期全量＋增量、`incrementalEvery` 控制全量重置周期、`answerEvery` 控制每 N 次有效回答备份一次、计数与去重跨冷重启持久化、启动补备受阈值与可追溯标记约束）；增量链完整校验、临时 staging 重建完整逻辑快照后复用既有预览/跨版本/风险令牌/确认/复验/回滚流程；链感知清理按可独立恢复快照点保留并整链保留；带引用检查的单文件删除（ZIP＋旁文件，部分完成如实报告）；救援首页快路径 `view=rescue`、真实阶段懒诊断 `/diagnostics`、启动补备 15s 与失败扫描 25s 延迟；前端小气泡改为与其他气泡同风格的非遮罩内联交互且四类后缀说明只在备份/恢复标签展示，正常态不再提供紧急备份入口，新增增量标签/链信息、删除按钮、计数与链进度、滚动保持和失败页 P0 状态链；版本升级为 1.6.0。r19.16 仅做缺陷修复：修复失败页 P0 完整界面链的测试夹具/时序与真实 Chromium 夹具 `/delete`/`/disable`/`/inspect`/`/settings` 路由，统一自动备份小气泡为深色家族（背景 `#1d232b`、浅色文字 `#fff`/`#f3f6fa`、`HarmonyOS Sans`；展开态入口保持深色不再翻白），补齐正常面板滚动保持的 DOM 契约与真实 Chromium `scroll-evidence.json` 证据，阈值输入显式 min/max/step 属性，备份行增加 `data-file`/`data-name` 精确身份（无 UI 行为变化），并新增删除路由端到端 Node 测试（该端到端测试暴露并推动修复两处产品缺陷：`lib/backup-service.js` 未从 `./zip.js` 导入 `readZipEntry` 导致真实 `/state` 备份列表元数据回退为 `kindSource:"filename-only"`、`incremental:null`/`formatVersion:null`；`buildJobError` 的 `Error` 分支丢失 `fileDeleted`/`sidecarDeleted`/`residual` 导致删除任务部分失败残留详情丢失；均已修复并加静态/端到端检查）；版本升级为 1.6.1。**r19.15 外部独立审验尚未执行，r19.15 真机验收尚未执行**；外部桌面结果不是修订方本轮执行结果，也不是真机结果；具体数字与边界见[测试状态](#测试状态)。
- **自动备份默认策略（r19.17 起默认关闭）**：没有历史设置的新安装（既无 `config.json` 也无 `backup-settings.json`）默认关闭自动备份总开关、回答完成后备份和下次启动补备；总开关关闭时不累计回答计数、不创建回答完成标记、不启动启动补备、不执行自动清理。已有 `config.json` 或用户明确保存过 `backup-settings.json` 的选择优先（明确开启/关闭均保留），不会自动改写旧配置；首次在界面保存后 `backup-settings.json` 成为界面设置项的权威来源。`autoBackup.answerEvery`（每 N 次有效回答备份一次，1–20，默认 3）与 `autoBackup.incrementalEvery`（每几个增量后生成新全量基线，1–20，默认 5）不变；旧设置缺失这两个字段时按默认值 3/5 加载。
- **自动备份只保留两个触发来源**：一次回答完整结束（Host 订阅 DSH 核心 `session/event` 的 `turn/end` 且 `reason.kind === "completed"`，等待会话文件稳定；r19.15 起只有可追溯身份 `session + turn + 事件序号` 的完成事件才累计，累计达到 `answerEvery` 才触发，同一事件跨冷重启去重）与下次启动补备（必须有合法结构化待补备标记、累计达到阈值、且上次健康备份后确有未备份变化时才补一份；启动补备不绕过阈值，也不因纯时间变化触发）。不实现退出应用、进入后台、运行期间周期定时器或每日定时备份；应用进程关闭期间不产生备份、也不删除旧备份。
- **清理策略默认为 B**：A 只清理旧自动基线；B 自动基线与异常抢备分别按类型保留最新 N 份（默认 3/2）；C 将 manual、baseline、emergency、pre-restore 四类分别按用户设置的 N 份清理，从 A/B 切换到 C 需要界面确认且 Host 独立校验 `confirmScopeC:true`。r19.15 起保留份数按“可独立恢复的快照点”计算：基线按 `chainId` 分组为链，链内每个成员（全量基线或增量）各算一个快照点；只要有保留点，整条链全部保留；无保留点的链整链候选删除；删除按新成员→基线的反向依赖顺序，ZIP 删除未确认时停止并保护更早/父成员。降低保留份数不会立即删除文件，只会在下一次符合条件的新备份成功后生效；未识别 ZIP、旧插件目录、rollback/staging/恢复目标永不参与清理。
- **备份格式 v2 与增量链**：新生成的备份均为 `formatVersion: 2`，顶层 `kind` 仍为四类（`manual`/`baseline`/`emergency`/`pre-restore`），`subtype` 为 `full` 或 `incremental`；只有自动健康基线 `baseline` 允许 `incremental`，manual/emergency/pre-restore 永远是独立全量。增量文件名形如 `dshm-backup-baseline-inc-YYYYMMDD-HHMMSS-xxxxxxxx.zip`，只写入相对父包新增/变化的本地文件、`workspace-registry.json`、`plugin-inventory.json` 与 manifest；未变化文件由父包继承，删除项写入墓碑；`manifest.contents` 仍是**完整逻辑状态**，恢复/校验以它和 `incremental.logicalFiles/localEntries/tombstones` 的交叉校验为准。没有有效变化时不发布空增量（`BACKUP_NO_CHANGES`）。旧 v1 全量备份仍可列出、校验、预览与恢复；恢复器只读取格式版本 1 或 2，其他版本按格式不兼容拒绝。
- **备份删除（r19.17 链目录布局）**：独立 `manual`/`emergency`/`pre-restore` 仍使用原单文件删除；自动基线链以整链为默认删除单位（`POST /backup/api/delete` 的 `scope:"chain"` / `scope:"chain-damaged"`），或显式后缀截断 `scope:"truncate"`（删除 #k 及之后，禁止删父包/中间包却保留后续增量）；整链删除先 rename 到隐藏 `.deleting-*` 再严格删除并回读确认；删除/截断/迁移均为真实异步任务并要求 `confirm:true`；旧 v2 平铺链仍支持只读兼容与整链删除/截断。详见下文“增量备份存放方案 A+（r19.17）”。
- **救援首页快路径与懒诊断**：失败页救援状态请求 `GET /state?view=rescue` 只取轻量备份任务/写入状态（不扫描备份列表、不重新校验 ZIP），已安装插件扫描使用缓存并在后台刷新，基本框架、紧急备份与停用入口优先渲染；重型诊断由 `GET /diagnostics` 以真实阶段（`installed-plugin-scan`、`boot-graph`、`risk-evidence`）的 `idle/running/done/failed` 状态与真实耗时推进，不显示假进度；启动后 15 秒才做启动补备、25 秒才做失败扫描，优先保证救援界面可用。

### 增量备份存放方案 A+（r19.17）

- **目录布局**：自动基线统一存放在 `<backupDir>/chains/<chainId>/`；链目录内保存全量基线、后续增量、`chain-index.json`、`chain-index.json.sha256` 以及每个成员 ZIP 的 `.sha256`。`manual`/`emergency`/`pre-restore` 独立全量继续平铺在 `<backupDir>` 根目录；旧 v1 与旧 v2 平铺链继续原位识别。备份 ZIP 内容、manifest 与旧 `.sha256` 均不修改（备份格式仍为 v2），新增的链索引只记录 `schemaVersion:1`、`layout:"chain-dir-v1"`、`chainId`、连续成员（name/index/subtype/size/sha256/manifestSha/createdAt）、`head`、`chainFingerprint` 与 `chainBytes`，只使用相对裸文件名，不存绝对路径。
- **链索引是提交记录，不是健康证明**：健康仍由实际 ZIP、manifest、sidecar 与整链校验决定；索引缺失/损坏/成员不一致时 fail closed，不进入可恢复列表、不追加增量、不自动清理；只有对全部实际成员完整校验通过后才允许显式“重建链索引”。
- **发布**：新链在 `chains/.tmp-chain-<chainId>-<随机>/` 中生成并完整复验，通过一次目录 `rename` 发布为 `chains/<chainId>/`；追加增量按 ZIP → sidecar → 最终复验 → 原子提交 `chain-index.json` 的顺序发布；索引提交前失败的文件只是“未提交成员”，不得进入恢复列表、不得被误认为健康，存在未提交成员时阻止继续追加与自动清理。
- **删除/截断**：默认删除单位为整条链；允许“删除此点及之后”的后缀截断（先把缩短后的链索引原子提交，再删除不再被引用的后缀文件）；不允许删除父包/中间包却保留后续增量；选择 #0 截断等价于整链删除。整链删除先 rename 到隐藏 `.deleting-*`，再严格删除并回读确认；不完整链只能经独立显式确认执行“删除已损坏整条链”；独立全量仍使用原单文件删除。所有删除、截断和迁移均使用真实异步任务、写入门禁与确认。
- **旧格式迁移**：旧 v2 平铺链只读兼容、不自动迁移、不再追加增量；只提供显式“迁移此链”与“迁移全部可迁移链”。迁移只移动 ZIP 与 sidecar，不修改旧 ZIP/manifest/SHA；使用 `.layout-tx` 事务日志支持前滚、回退与中断恢复；迁移失败优先回退到原位置，无法回退则阻塞该链，绝不把半链列为健康；旧插件遗留目录永久只读，不迁移、不删除；迁移同步重映射或失效 `state.verified`、`backupOrigins` 与内存缓存中的旧路径。
- **恢复**：选择任一已提交快照点预览/恢复前先验证整条链与链索引；在 staging 重建独立全量 `snapshot.zip` 后按最终路径重新打开校验；快照重建的临时目录只能由拥有该任务身份的代码清理，备份失败只清理本次备份自己的 staging，不再误删正在进行的恢复所重建的快照。
- **安全**：只扫描 `chains/` 的直接子目录，不递归任意目录；`lstat`/`realpath` 拒绝符号链接与路径逃逸；`chainId` 白名单与成员严格命名；禁止跨链目录引用；同一 `chainId` 同时出现在平铺与链目录时标记布局冲突，不合并、不恢复、不自动删除；不改变文件级增量算法，不引入容器格式、内容寻址或跨链去重。
- **保留数与默认值**：保留份数允许 0（表示后续符合条件清理时不再保留该类型旧备份；本次新验证成功的新备份与最后可用恢复点仍保留，保存设置不立即删除）；自动备份总开关/回答后备份/启动补备默认关闭。
- **UI**：每条链默认显示为一个可折叠顶层分组，链内显示全部可恢复快照点；物理文件清单、链技术细节、最近执行操作、四类后缀说明、高级清理项默认折叠且轮询/重绘不复位；顶层列表上限改为 20 个逻辑单位（链分组或独立备份），不再按 20 个物理 ZIP 截断；异常链显示明确原因并禁用预览/恢复；复制或导出以整链为单位，需要单个独立备份时先重建为独立全量 ZIP。
- **恢复写入已在代码中开放**：`exact` 同版本恢复继续可用；核心/上游不同、但**备份格式、会话格式、工作区格式明确且一致**时，开放“跨版本只读预览 + 服务端独立校验的显式确认”受限路径。
- 跨版本写入成功只代表文件级校验与恢复后复验通过，**不代表目标核心已通过冷启动兼容性验收**，也不代表会话、工作区、附件在重启后一定可用。
- 真机文件选择器、GIF、触摸操作、大图内存、透明图片呈现，以及真实 ArkWeb 冷启动时序，仍需设备复核。
- **r19.18 只在本地交付候选制品：不上传 GitHub、不创建 tag/Release、不在 Issue 评论。** r19.17 的源码/文档历史提交与 ZIP 交付状态保持既有记录；r19.15/r19.16 的 GitHub 状态保持历史记录。

> r19.27 源码与文档已上传 GitHub（2026-12-27，用户明确指示）；本仓库仅上传必要源码/文档（18 个产品文件 + 既有 `.gitignore`，共 19 个受跟踪文件）；产品 ZIP、测试源码 ZIP、`test/`、`tools/`、日志、截图、修复说明、测试与打包报告、任务总结与反思、单文件交付包与上传记录均未上传；未创建 tag/Release、未评论 Issue、未 force push。上传前远端 `main` 为 `92d56bf3d6d0429b888d7ede0fbd11c54fb89447`；源码提交与本 README 文档状态提交见下方“r19.27 GitHub 源码上传记录”。

## GitHub 源码上传记录

- **r19.27 源码与文档已上传 GitHub（2026-12-27，用户明确指示）；本仓库仅上传必要源码/文档（18 个产品文件 + 既有 `.gitignore`，共 19 个受跟踪文件）；产品 ZIP、测试源码 ZIP、`test/`、`tools/`、日志、截图、修复说明、测试报告、任务总结与交付包未上传；未创建 tag/Release、未评论 Issue、未 force push。** 上传前远端 `main` 为 `92d56bf3d6d0429b888d7ede0fbd11c54fb89447`；源码提交与本 README 文档状态提交见下方“r19.27 GitHub 源码上传记录”。r19.27 桌面测试与全量检测已由独立测试执行方完成；真机验收尚未执行，不是 stable、不是生产可用。

### r19.27 GitHub 源码上传记录（2026-12-27）

- 仓库：<https://github.com/huangshou1/dshm-boot-rescue-plugin>，分支 `main`；上传前远端 `main`：`92d56bf3d6d0429b888d7ede0fbd11c54fb89447`。
- 源码提交 `c1`：`3b94a0d6501404af4186edb50d309155a79da72b` —— r19.27 发布源码/文档 18 个产品文件（`r19.27/product/`）加既有 `.gitignore`，共 19 个受跟踪文件；其中新增 `lib/recovery-mode.js`（r19.25 起的恢复模式核心模块），其余 17 个产品文件与 `r19.27/product` 一致；README 额外保留远端既有 r19.24/r19.22/r19.18 上传记录。本机产品 ZIP 未重新打包、未改写。
- 文档状态提交（本 README）：仅补充 r19.27 上传状态、源码提交 SHA、边界与上传范围说明；文件集合仍为 19 个受跟踪文件。
- 未上传：产品 ZIP（`dshm-boot-rescue-r19.27-source.zip`）、测试源码 ZIP（`dshm-boot-rescue-r19.27-tests.zip`）、`test/`、`tools/`、日志、截图、修复说明、测试与打包报告（`r19.27-测试与打包报告.md`）、任务总结与反思（`r19.27-任务总结与反思.md`）、单文件交付包（`dshm-boot-rescue-r19.27-delivery.zip`）、上传记录；未创建 tag/Release、未评论 Issue、未 force push、未修改其他分支。
- 本机已打包/校验制品未重新打包、未改写：产品 ZIP SHA-256 `f3e95d03c30722ee42d2b679ac1df9117226d959ffcca588f0d64d9ad0bd0c2b`；测试源码 ZIP SHA-256 `00217d0689ba36be36a54f726921fee0dbfd570602928d9d70c086944802bda4`；测试与打包报告 SHA-256 `006b998ecc34785e6677d893da3b85b4881b01ac6cc3d00b0d6b9e3f53fb63cc`；测试源码 ZIP 内 `package.json` 与产品 ZIP 一致，`npm pack` 仅发生 npm 规范化（末尾 LF），核对结果以本机报告为准。本机产品 ZIP 内 README 仍为上传前字节；远端 README 与本地差异仅为上传状态、上传记录与边界校正，且保留远端既有上传记录。
- r19.27 状态：桌面测试与全量检测已由独立测试执行方完成——Node 345/345、DOM 91/91、Python 169 tests（0 failures/errors，2 skipped）、真实 Chromium 16/16、`dom-mount` 36/36、`tools/check.mjs` 235/0、`tools/check_static.py` 165/0/1 skip；测试报告与日志保存在本机，未随 GitHub 上传。真机（DSHM/ArkWeb/HarmonyOS）验收尚未执行；不是 stable，不是生产可用。

- **r19.24 源码与文档已上传 GitHub（2026-12-25，用户明确指示）；产品 ZIP、测试源码 ZIP、`test/`、`tools/`、日志、截图、修复说明、交接提示词与上传记录未上传；未创建 tag/Release、未评论 Issue、未 force push。** 上传前远端 `main` 为 `f994f038d1b95aacc82ccc2879f11ec5fbcb694a`；源码提交与本 README 文档状态提交见下方“r19.24 GitHub 源码上传记录”。r19.24 代码修复完成，待外部定向验证；真机验收尚未执行，不是 stable、不是生产可用。
- **r19.22 源码与文档已上传 GitHub（2026-12-25，用户明确指示）；产品 ZIP、测试源码 ZIP、`test/`、`tools/`、日志、截图、修复说明、交接提示词与上传记录未上传；未创建 tag/Release、未评论 Issue、未 force push。** 上传前远端 `main` 为 `f889e044dfd4a100f19da7474421bad431ec2e62`；源码提交与本 README 文档状态提交见下方“r19.22 GitHub 源码上传记录”。r19.22 代码修复完成，待外部定向验证；真机验收尚未执行，不是 stable、不是生产可用。
- **r19.18 源码与文档已上传 GitHub（2026-12-20，用户明确指示）；产品 ZIP、测试源码 ZIP、`test/`、`tools/`、日志、截图、修复说明、交接提示词与上传记录未上传；未创建 tag/Release、未评论 Issue、未 force push。** 上传前远端 `main` 为 `768cfcd46e8380fc9094dc283418513ca0b4df55`；源码提交 `c1`：`a7f23ed58fe1e3f8cbbcb4fcd8fdbc0ee66f4c9c`与本 README 文档状态提交；用户于 2026-12-20 告知第三方检验通过（本仓库未附检验报告，修订方未独立复核）；r19.18 真机验收尚未执行，不是 stable、不是生产可用。r19.17 的源码/文档历史提交与 ZIP 交付状态保持既有记录；r19.15/r19.16 的 GitHub 状态保持历史记录。

### r19.24 GitHub 源码上传记录（2026-12-25）

- 仓库：<https://github.com/huangshou1/dshm-boot-rescue-plugin>，分支 `main`；上传前远端 `main`：`f994f038d1b95aacc82ccc2879f11ec5fbcb694a`。
- 源码提交 `c1`：`db32f1206d90df6c2c18d3db73a72dc29512c7ec` —— r19.24 发布源码/文档 18 个受跟踪文件（`.gitignore` + 17 个发布文件），内容来自 `r19.24/full-audit/`；本机产品 ZIP 未重新打包、未改写。
- 文档状态提交（本 README）：仅补充上传记录、提交 SHA 与边界；文件集合仍为 18 个。
- 未上传：产品 ZIP（`dshm-boot-rescue-plugin-r19.24-audit-20261225.zip`）、测试源码 ZIP（`r19.24-test-sources-20261225.zip`）、`test/`、`tools/`、日志、截图、修复说明、交接提示词、上传记录；未创建 tag/Release、未评论 Issue、未 force push、未修改其他分支。
- 本机已打包制品未重新打包、未改写：产品 ZIP SHA-256 `144ae1510681f43e4fea031a83149b1d1a40c9d65884f4c0b00bf7d7aef2bc96`；测试源码 ZIP SHA-256 `f22fc9e9b28dfb880aca4e7f05856d476a94bbe5c49911fe793cf94677e5b2f8`；其中 `README.md` 仍为上传前字节，远端 README 与本地差异仅为上传状态与边界校正。
- r19.24 状态：**代码修复完成，待外部定向验证**；真机（DSHM/ArkWeb/HarmonyOS）验收尚未执行；不是 stable，不是生产可用。本次只修复 `analyzePluginRestore()` 重复行作用域，保留 r19.23 证据归属规则；未执行完整恢复与打包回归，相关结果待外部验证。

### r19.22 GitHub 源码上传记录（2026-12-25）

- 仓库：<https://github.com/huangshou1/dshm-boot-rescue-plugin>，分支 `main`；上传前远端 `main`：`f889e044dfd4a100f19da7474421bad431ec2e62`。
- 源码提交 `c1`：`0aeb05b89a23e46c5086dfd6942630865ce358cc` —— r19.22 发布源码/文档 18 个受跟踪文件（`.gitignore` + 17 个发布文件），内容来自 `r19.22/full-audit/`；本机产品 ZIP 未重新打包、未改写。
- 文档状态提交（本 README）：仅补充上传记录、提交 SHA 与边界；文件集合仍为 18 个。
- 未上传：产品 ZIP（`dshm-boot-rescue-plugin-r19.22-audit-20261225.zip`）、测试源码 ZIP（`r19.22-test-sources-20261225.zip`）、`test/`、`tools/`、日志、截图、修复说明、交接提示词、上传记录；未创建 tag/Release、未评论 Issue、未 force push、未修改其他分支。
- 本机已打包制品未重新打包、未改写：产品 ZIP SHA-256 `3eef3fc8c7fe0b1f74c4cade67699d047860781dd5f35f129d3cbe6872337303`；测试源码 ZIP SHA-256 `a6ef8b6942f9911a2220a2732cee01988765e0941a50c86df0150c29d153e43a`；其中 `README.md` 仍为上传前字节，远端 README 与本地差异仅为上传状态与边界校正。
- r19.22 状态：**代码修复完成，待外部定向验证**；真机（DSHM/ArkWeb/HarmonyOS）验收尚未执行；不是 stable，不是生产可用。本次仅修正测试夹具，不改变产品运行逻辑，不代表 r13 回归、r12/r13/r14 或风险摘要已通过外部验证。

### r19.18 GitHub 源码上传记录（2026-12-20）

- 仓库：<https://github.com/huangshou1/dshm-boot-rescue-plugin>，分支 `main`；上传前远端 `main`：`768cfcd46e8380fc9094dc283418513ca0b4df55`。
- 源码提交 `c1`：`a7f23ed58fe1e3f8cbbcb4fcd8fdbc0ee66f4c9c` —— r19.18 发布源码/文档 18 个受跟踪文件（`.gitignore` + 17 个发布文件），与本机 `r19.18/release/` 逐字节一致。
- 文档状态提交（本 README）：仅更新上传状态、第三方检验告知与边界；文件集合仍为 18 个。
- 未上传：产品 ZIP（`dshm-boot-rescue-plugin-r19.18-ui-touch-writer-lock-20261220.zip`）、测试源码 ZIP（`r19.18-test-sources-20261220.zip`）、`test/`、`tools/`、日志、截图、修复说明、交接提示词、上传记录；未创建 tag/Release、未评论 Issue、未 force push、未修改其他分支。
- 本机已打包制品未重新打包、未改写：产品 ZIP SHA-256 `520fbb4f5a8dbf4547a33e71877abb01fcb23d939dbdc9ef22440c98e7df3866`；测试源码 ZIP SHA-256 `c37334920a19dd4c8a735d0cdd8f83e8e79606d110c038e7710caa0d92832ac8`；其中 `README.md` 仍为上传前字节，远端 README 与本地差异仅为上传状态/第三方检验告知/边界校正。
- **第三方检验**：用户于 2026-12-20 告知第三方检验通过；本仓库未附第三方检验报告，修订方未独立复核该报告。**r19.18 真机（DSHM/ArkWeb/HarmonyOS）验收尚未执行；不是 stable，不是生产可用。** 第三方检验通过不改变真机未验收、桌面 Chromium 合成夹具不等于 ArkWeb 真机的边界。
- 本机上传记录与校验：`r19.18-GitHub上传记录.md`、`r19.18-上传状态说明.md`、`test-results/logs/package-verify.log`。

## 功能

### 备份与只读校验

- 手动、紧急和基线备份；真实后台任务，不阻塞面板；新备份为格式 v2（`formatVersion:2`），自动健康基线按 `incrementalEvery` 生成“全量基线 + 至多 N-1 个增量”的链，manual/emergency/pre-restore 永远是独立全量；
- 备份包含明文聊天和工作区内容；manifest 只记录必要元数据（插件 name/version 等），不导出凭据；
- 校验/预览逐条目校验大小、CRC32、SHA-256、manifest 和整包 SHA-256；
- 旧 `dshm-backup` 共存时只读列出、校验、预览；
- 所有新生成的备份由服务端记录 `triggerSource`（当前来源：`user-manual`、`answer-complete`、`startup-catchup`、`user-emergency-normal`、`user-emergency-failure-page`、`restore-pre-snapshot`；`startup-baseline` 与 `host-loader-failure` 仅作历史记录兼容保留，不再作为当前自动触发来源），并写入有界来源记录（最多 50 条，状态页展示最近 10 条）；历史备份没有来源记录时界面显示“历史备份，来源未记录”。

### 增量链、链校验/恢复、清理与删除（r19.15）

- **格式 v2**：`BACKUP_FORMAT_VERSION = 2`；`subtype` 为 `full` 或 `incremental`；旧 v1 全量备份（无 `subtype`/`incremental`）仍可读取、校验、预览和恢复。增量基线文件名在 `baseline` 后加 `-inc`（如 `dshm-backup-baseline-inc-20261219-101500-ab12cd34.zip`）；全量基线文件名不变。
- **增量 manifest**：v2 全量 `baseline` 带 `incremental:{formatVersion:2, chainId, index:0, isFullBaseline:true}`；增量 `baseline` 带 `incremental:{formatVersion:2, chainId, index>=1, isFullBaseline:false, baselineFile, baselineSha256, parentFile, parentSha256, localEntries[], tombstones[{entry,sha256}], logicalFiles[{entry,size,sha256}], storage:{localFiles,localBytes,inheritedFiles,tombstonedFiles}}`。`contents` 始终是恢复所需的**完整逻辑状态**；`incremental.logicalFiles` 必须与 `contents` 推导结果逐项一致；`tombstones` 只允许列出当前确实不存在的条目；`expectedPayloadHashes` 对增量只要求本 ZIP 中的本地条目与本地 registry（继承条目由父包提供、由链校验核对）。
- **自动增量规划**：`resolveAutoIncrementalPlan` 只读检查最新基线：最新为 v1/非 v2、链校验失败/不健康、链容量异常、`index >= incrementalEvery` 或 `incrementalEvery <= 1` 时回退为新的独立全量基线（新 `chainId`），任何异常都静默回退全量，绝不阻断自动备份；否则生成 `index+1` 增量并继承父链故障证据（当前证据优先、祖先补空/并集）。
- **无变化不发布**：增量计算后既无逻辑文件变化也无墓碑，且 registry、插件清单、payload 元数据都未变化时，以 `BACKUP_NO_CHANGES`（409）失败，不发布空增量、不清理旧备份；旧备份与链保持不变。
- **链校验**：`verifyBackupChain` 对全量/v1 目标做单文件完整校验；对增量目标沿 `parentFile` 回溯到全量基线（同目录、严格命名、防环、链长上限 5000），逐成员做完整 ZIP/旁文件校验，并校验链元数据、`chainId`/`index`/`baselineFile`/`parentFile` 一致性、继承/本地/墓碑闭合、链总大小上限与逐成员健康；`readBackupHealth` 改为链感知，增量目标健康 = 整链完整且目标成员点健康。
- **恢复**：增量目标预览时先完整校验整链，在 staging 临时目录解出基线并逐个应用增量（删除墓碑、覆盖本地条目、清理非预期条目、每步核对精确状态与大小/SHA），重建为“独立全量”临时快照（`subtype:"full"` + 独立 `incremental` 元数据 + `reconstruction{chainId,index,members,reconstructedAt}`），再复用既有版本/目标/冲突/插件风险/计数检查、预览、跨版本确认、风险令牌、执行前复验与回滚流程；原始目标文件的整包 SHA 与 `.sha256` 旁文件另行核对。执行恢复前重新校验整链并比对预览冻结的 `chainFingerprint` 与目标 SHA；链成员缺失、被篡改、链断裂或重建逻辑快照不一致都在写入目标前拒绝（`BACKUP_CHAIN_INVALID`/`BACKUP_CHANGED`/`BACKUP_INTEGRITY_FAILED`）。临时快照目录在预览/执行结束（成功或失败回滚后）一律清理；墓碑文件不会被复活。
- **清理（链感知）**：基线按 `chainId` 分组为链；保留份数 `keep.baseline` 按“可独立恢复的快照点”计算（链内每个成员各算一个点，取最新 N 个点）；只要有保留点，整条链全部保留；无保留点的链整链候选删除。基线候选链删除前做完整链校验，并按新成员→基线的反向依赖顺序删除；ZIP 删除失败即停止并保护更早/父成员。清理不再预先全量校验所有备份：先用 manifest 元数据分组/定保留，健康门槛优先信任本次已完整验证的新备份（`newBackup`），其余按最新优先懒校验并缓存（`healthCache`）；候选之外无法证明存在健康备份/健康基线时 fail closed（paused），不删除。
- **单文件删除**：`POST /dshm-boot-rescue/backup/api/delete`（body `{file, confirm:true}`，任务 kind `delete`）先检查引用关系：仍被后续增量引用为父包/基线时返回 409 `BACKUP_IN_USE_BY_CHAIN`（附引用文件），不删任何文件；只允许当前备份目录内严格命名普通文件，符号链接/旧目录/未识别文件名拒绝；先删 ZIP 并确认不存在，再删 `.sha256` 旁文件并确认；ZIP 删除失败返回 `BACKUP_DELETE_FAILED` 且不删旁文件；ZIP 已删但旁文件失败/未确认返回 `BACKUP_DELETE_PARTIAL`（`fileDeleted:true, sidecarDeleted:false, residual`），绝不伪报已删除。只有 ZIP 与旁文件都确认删除后才清理 `verified`/`backupOrigins`/`incrementalHead` 记录。

### 版本分类与恢复

服务端按四个版本字段比较备份来源与本机目标：`coreVersion`、`upstreamDshVersion`、`sessionFormatVersion`、`workspaceDomainVersion`。结果分为四类：

| 级别 | 含义 | 预览/恢复 |
|---|---|---|
| `exact` | 四个版本字段一致 | 同版本恢复（`restoreMode=exact`） |
| `core-mismatch` | 核心或上游 DSH 版本不同 | 仅当**备份格式可识别、会话格式与工作区格式都明确且一致**时生成只读预览（`restoreMode=cross-version`），必须由用户逐项阅读风险并显式确认；否则拒绝 |
| `format-mismatch` | 会话格式或工作区格式不同 | 拒绝，`BACKUP_FORMAT_INCOMPATIBLE`（422） |
| `unknown` | 核心版本未知、或数据格式版本未知 | 拒绝，`BACKUP_VERSION_UNKNOWN`（422） |

- 跨版本仅限上述 `core-mismatch` 且格式明确一致的场景；**核心未知、格式不同、格式未知仍不支持**；
- 预览由服务端独立计算，返回 `restoreMode`、`crossVersionRequired`、`crossVersion`、`versionLevel`、`versionWarnings`、`versionDifferences`、`versions`（来源/目标四项对照）、`crossVersionRisks`、`crossVersionNotice`；
- 预览有效期 30 分钟；仍要求目标全新、无冲突、完整性/容量校验通过、`previewId` 身份一致；
- 恢复执行前服务端会重算版本关系并与预览时冻结的版本元组**逐字段**比对，任一变化返回 `RESTORE_VERSION_CHANGED`（409），不进入 staging/写入；
- 跨版本提交必须带 `crossVersionConfirm: true`；缺少时返回 `CROSS_VERSION_CONFIRM_REQUIRED`（409），且不创建任务、不删除预览；该确认由**服务端独立校验**，`confirm:true`、`allowVersionMismatch` 或前端声称“已确认”都不能替代；
- 成功后返回 `restoreMode`、`crossVersion`、`versionLevel`、`sourceVersions`、`targetVersions`、`versionDifferences`、`crossVersionNotice`、`stage`，并提示跨版本结果“不代表目标核心已通过兼容性验收”，必须立即冷重启并核对；
- 不提供跨版本迁移器、不修改 manifest 版本号、不跳过预览/确认/CRC/SHA-256/容量/复验。

### 自动备份、设置迁移、清理策略与故障诊断

- **两个自动触发来源**：
  - 回答完成后备份：接入 DSH 核心真实 `session/event`，仅在 `event.type === "turn/end" && event.data.reason.kind === "completed"` 时触发（流式分片、`assistant/message`、`step/end`、max-tokens/aborted/error 结束不会触发）；先尝试 `sessions.flush()` durability 检查点，再等待全部会话文件 identity 在静默窗口内稳定后生成一次自动基线（当轮到达全量重置点时为全量基线，否则为增量基线）；不暂停、不取消模型生成；若备份期间又有回答完成，不并发执行，当前任务结束后最多再合并补一份包含最新状态的备份。
  - **回答计数与去重（r19.15）**：只有 `turn/end` `reason.kind==="completed"` 且能绑定真实身份（`session + turn + 事件序号`）的事件才计入 `answerCount`；缺身份字段的事件按“不可追溯”忽略并记录原因，不累计、不触发；同一 `session + 最大事件序号` 在 `state.answerSeen` 中持久去重（最多保留 200 个会话），冷重启后仍不重复计数；只有 `answerCount >= answerEvery` 才启动自动备份。手动、紧急、恢复前备份不计数、不重置；自动备份成功后只扣除任务启动时已累计的应答数（备份期间新到达的回答保留到下一轮）；失败/异常保留已累计次数与待补备标记，下次仍可重试。界面在自动备份小气泡中显示进度（`answerProgress`：`count/threshold/remaining/thresholdMet/lastCounted/pendingMarker`）与增量链进度（`incrementalProgress`：当前链、链头、已累计增量数、下一次将生成全量还是增量）。
  - 下次启动补备：启动延迟 15 秒后在后台检查（优先让救援首页与任务轮询可用）；必须有可追溯到真实回答完成事件的结构化待补备标记（`schemaVersion=1`、`eventType=turn/end`、`reasonKind=completed`、`source=session/event`、`sessionId/turn/eventSeq/seq/eventAt`）、累计 `answerCount >= answerEvery`、且上次健康备份后确有会话变更，才补跑一次；**启动补备不绕过“每 N 次回答备份一次”阈值**，也不因纯时间变化触发；没有有效变化不生成重复备份；裸 `true` 或无法证明来源的旧标记会被忽略并清除，初始化不会写入待补备标记；恢复完成后的首次冷启动默认不补备，服务/卸载重装初始化也不会凭空生成备份。旧版本留下的合法待补备标记但无计数时，最多按 1 次已累计回答处理，仍受阈值约束。
  - **明确不实现**：退出应用时备份、进入后台时备份、应用退出后的独立备份任务、运行期间每隔 N 小时/天的周期定时器、每日固定时间备份。应用进程关闭期间不产生备份，也不删除旧备份。
  - 若当前运行环境没有可用的 `ctx.on("session/event")` 能力，`settings.answerEvent` 明确报告不可用及原因，保留启动补备；不会用退出事件冒充回答完成，也不会仅凭一次文件稳定读取宣称模型回答完成。
- **默认开启与升级迁移**：
  - 没有历史设置的新安装：总开关、回答完成后备份、下次启动补备默认开启；`answerEvery` 默认 3、`incrementalEvery` 默认 5（范围均为 1–20）；清理范围默认 B；默认保留 baseline 3 份、emergency 2 份，manual/pre-restore 在 A/B 下不参与清理（为 null）。
  - 已有 `config.json`：读取旧 `baseline.enabled` / `keepBaseline` / `keepEmergency` 作为初始值，不自动改写旧配置；明确关闭（`baseline.enabled:false`）继续关闭；缺失或非 `true` 也视为未开启；未开启历史自动基线的旧配置不会因新默认值被重新开启。
  - 首次在界面保存后写入 `$DSH_HOME/dshm-boot-rescue/backup-settings.json`（原子写、权限请求 0600、串行化写入），成为界面可见设置项权威来源；不写 `config.json` 或 profile config，不破坏 rescue rows-only 边界。旧设置文件缺少 `answerEvery`/`incrementalEvery` 时按默认 3/5 加载，保留旧开关、清理范围与保留份数；`PUT` 请求缺少这两个字段时沿用当前值（兼容旧客户端），非法值（非 1–20 整数）返回 `BACKUP_SETTINGS_INVALID`。
  - **三种状态严格区分**：配置缺失（按新安装/旧默认规则初始化）、配置损坏（`configCorrupt`，暂停自动备份与自动清理，手动备份与手动紧急备份仍可用）、用户明确关闭（`autoBackup.enabled:false`，持久保留且不再执行旧回调）。`backup-settings.json` 损坏同样 fail closed，不静默回退到旧设置继续删除。
- **设置接口**：`GET/PUT /dshm-boot-rescue/backup/api/settings`；复用回环地址、Host/Origin、Sec-Fetch-Site、Content-Type 和请求体大小校验；字段严格白名单 `autoBackup.{enabled,afterAnswer,startupCatchup,answerEvery,incrementalEvery}` 与 `cleanup.{scope,keep}`，拒绝任意路径和未开放字段（backupDir/minFreeBytes 等不能通过前端修改）；任务运行中（备份/恢复/校验/预览/删除）返回 409 `BACKUP_SETTINGS_BUSY`；保存使旧的启动延迟、静默等待与待执行回调 epoch 失效；修改阈值不会立即触发备份或删除旧文件，也不会清空已累计计数；只有落盘与运行时应用都成功才报告已生效；保存成功后前端重新读取 Host 权威状态。
- **保留份数校验**：只接受整数 1-100（`AUTO_KEEP_MAX`）；拒绝 0、负数、小数、字符串、null（必需类型）和超限值。C 范围要求 manual 与 pre-restore 也提供有效正整数，且 `confirmScopeC === true`（Host 独立校验，未确认返回 409 `SCOPE_C_CONFIRM_REQUIRED`）。
- **清理策略 A/B/C**：
  - A：只清理旧自动基线（baseline）；emergency、手动备份、恢复前快照不参与自动删除。
  - B：自动基线（baseline）与 emergency（紧急备份）分别按类型保留最新 N 份；manual 与 pre-restore 永不参与自动删除。
  - C：manual、baseline、emergency、pre-restore 四类受管理备份分别按类型保留用户设置的 N 份；不得按所有类型合计 N 份；手动备份也可能被自动删除。
  - 所有模式：保存设置/降低 N 不立即删除；只有新备份成功发布、最终路径复验通过且满足健康备份条件后才清理；只处理当前自己的 `backupDir` 中严格文件名规则（`dshm-backup-<kind>[-inc]-YYYYMMDD-HHMMSS-<8位小写字母数字>.zip`，其中 `-inc` 仅允许 `baseline`）的备份及其 `.sha256` 旁文件；未识别命名规则的 ZIP 列表显示“未识别类型”且不删除；文件名后缀与 manifest 类型/`subtype` 不一致的备份不参与清理、不作为健康基线；不递归删除目录；不触碰旧插件目录、rollback、staging、恢复目标或其他救援状态文件。
  - **链感知保留（r19.15）**：基线按 `chainId` 分链，保留份数按可独立恢复的快照点计算（链内每个成员各算一个点，取最新 `keep.baseline` 个点）；只要有保留点，整条链全部保留；无保留点的链整链候选删除。删除候选前校验完整链（结果缓存），按新成员→基线的反向依赖顺序删除；ZIP 删除失败停止并保护更早/父成员，不留下悬空引用。
  - **懒校验/缓存（r19.15）**：清理不预先对全部历史备份做完整 ZIP 校验；先用 manifest 元数据分组与定保留，健康门槛优先信任本次已完整验证的新备份（`newBackup`），否则按最新优先校验并缓存（`healthCache`）；无法证明存在健康备份/健康基线时暂停清理（fail closed）。
  - ZIP 删除失败时不继续删除其旁文件；ZIP 已删除但旁文件删除失败时报告为 `residual` 未完全清理；`removed`、`failed`、`residual`、`protected` 写入任务结果、持久 `state.lastCleanup` 并在界面任务卡片/设置卡片显示，不只写日志；清理失败不推翻已成功的新备份。
  - 保护最后一份已知可恢复的健康备份（基于 manifest 中所有会话 `complete===true && stable===true && !torn` 判定），不会仅按 mtime 和数量机械删除。
- **不完整会话与健康边界**：
  - 自动备份（回答完成/启动补备）`requireHealthy:true`：预检发现任意 `stable:false`、`complete:false` 或 `torn` 会话即 fail closed（`SESSION_NOT_STABLE`），不发布所谓健康基线、不清理旧备份；预检与 staging 之间会话变化仍 `SESSION_CHANGED_DURING_BACKUP`；界面显示会话仍在写入或状态未稳定。
  - 手动/紧急备份可以保留不完整快照，但任务结果 `healthy:false`、列出 `incompleteSessions`、界面明确警告部分会话可能不可恢复，且不得据此清理上一份健康基线或 emergency。
  - `complete:true` 只代表会话日志结构可恢复，不代表模型回答完整；文件静默窗口只降低中间快照概率，不是模型回答完成的证明。
- **触发来源审计**：`user-manual`、`user-emergency-normal`、`user-emergency-failure-page`、`restore-pre-snapshot` 保留；自动来源仅为 `answer-complete` 与 `startup-catchup`；历史 `startup-baseline`、`host-loader-failure` 仅保留在旧记录兼容映射中，不再作为当前自动调度来源。来源写入 `state.backupOrigins`（有界 50 条），历史备份无来源记录时显示“历史备份，来源未记录”。
- **自动备份绝不产生 `emergency`**：Host loader `fiber.state === 3`（FAILED）与 no-fiber 条目只写入宿主失败诊断（`decision=diagnostic-only`，列出 `failedEntries`/`noFiberEntries`），不再自动创建任何备份或任务；`emergency` 只能由用户在正常页或失败页显式触发紧急备份产生；手动紧急备份和恢复前 `pre-restore` 快照也绝不冒充健康基线。
- **空备份必须失败**：没有任何会话、工作区文件、附件或用户插件 payload 时，四类备份一律以 `BACKUP_EMPTY` 失败（不发布文件/旁文件、不清理旧备份、不留下 `.writing`）；`workspace.json`、`plugin-inventory.json`、manifest 本身不算有效内容。文件名后缀、`manifest.kind`、`manifest.backupAction`、`manifest.source.triggerSource`、列表/预览展示、清理范围与健康基线判断全部来自 `format.js` 的同一 `BACKUP_DECISIONS` 判定；错误组合被 manifest 校验与内部调用拒绝。
- **恢复前安全快照（pre-restore）**：恢复执行前 best-effort 创建 `pre-restore` 备份（含当前目标有效的会话/工作区文件/附件/用户插件 payload 与故障证据）；目标为全新空实例时明确记录“未创建（没有可备份内容）”且不阻塞恢复；非空快照创建失败时以 `RESTORE_PRE_SNAPSHOT_FAILED` 中止恢复，目标尚未写入；结果/报告/状态包含 `preRestoreBackup`，不参与默认 A/B 自动删除。
- **故障证据进入备份与恢复**：紧急页从实际下发的启动图（`index.html`）与 `clientModules.graph()` 做**响应级事后结构诊断**（核心/第三方条目重定向、组合 URL 混入、bootstrap/application batch、纯删行、新增行、关键字段变化与无法解析内容），并分别区分直接肇事证据、受影响条目与未归因异常；失败页文本证据只在 Host 用真实 token 校验条目 id/name/packageName/alias 一致后生成，启动图关联 id 单独保存在 `bootGraphRelatedEntryIds`，不回填为失败页命中。Host 分别生成/保存 `boot-graph`、`failure-page-text`、`host-loader`、`rescue-anomaly` 四类来源证据；当前快照证据与历史/祖先证据分开保存（保留原始 `capturedAt`、chainId/index、插件 id/name、版本/payload SHA、当前/历史状态），祖先或旧备份证据仅进入历史提示，版本或 payload SHA 变化时降级，不参与当前高风险确认令牌。恢复预览/执行由 Host 重新计算风险列表与 `riskToken`（只绑定强证据、备份 SHA 与插件身份）。正常插件不会被标记；插件仍默认关闭，不自动卸载/删除/启用。**该分析是事后诊断，不是恶意插件隔离或防篡改系统，也不覆盖所有注入方式；同进程插件可能影响 `clientModules.graph()` 或绕过检测。**
- **任务锁与停用互斥**：紧急备份完成、失败或异常退出后释放任务槽；`/dshm-boot-rescue/disable` 与失败页 `/restore` 在备份/恢复任务运行中返回 409（`code=job-busy`，携带真实 `job` 信息），写入 rows 前通过共享写入门禁与任务启动互斥；任务结束后可正常停用并回读核对 `rowsPath/rowsSha256`；页面刷新/重开/回调丢失时从 Host 权威任务状态恢复或释放前端残留“任务运行中”，不再永久误报占用。
- **自动备份小气泡与四类后缀说明**：正常页在“备份/恢复”标签旁提供独立“自动备份”入口（非标签页，五标签结构不变）；r19.15 起小气泡是标签行下方的**内联可展开区域**（不使用 fixed/遮罩层，不锁页面滚动），与其他气泡保持同一风格与关闭/焦点行为，集中展示自动备份开关、`answerEvery`/`incrementalEvery` 阈值、计数/链进度、两项触发来源、清理范围/保留份数、C 范围确认、来源诊断与清理结果；正常态可编辑、紧急态只读。**四类后缀与 A/B/C 清理说明只保留在“备份/恢复”标签页展示一次**（小气泡内不再重复四类后缀；帮助/状态文案仍保留必要警示）；保存设置或降低保留份数不会立即删除旧备份。
- 公开 `POST /backup/api/backup` 只创建手动备份：缺省 kind 视为 `manual`，`kind:"baseline"` 或任何非 manual 值返回 `BACKUP_KIND_NOT_ALLOWED`（400），且必须 `confirm:true`；`POST /backup/api/emergency` 只接受 `origin: "normal" | "failure-page"`，其他值返回 `INVALID_ORIGIN`（400）。

### 救援与回滚

- 救援入口只处理用户明确选择的第三方疑似故障行；
- 严格 rows-only：只写 `<profile>/.dshm-plugin-rows.yml`；结构无法解析时 fail closed；
- 需要可确认的 profile 和本机回环写权限；
- 写入前快照、写后回读校验，外部并发修改拒绝；
- **救援标记分状态处理**：只有“本插件精确标记 + 下一行 id 完全匹配 + 第三行严格
  `disabled: true` + 无额外缩进字段”的块才计为**活跃救援停用**；`disabled: false` 的精确块
  只显示“已重新启用，残留救援标记”，不计入活跃停用；id 不匹配、缺行、非法值或额外字段
  一律为异常块并保持只读。
- **重复标记全量 fail closed**：同一非空 id 只要出现多份标记（active+active、
  active+legacy、有效块+异常块、两个异常块等），该 id 的全部 active/legacy 都移除并作为异常
  报告；恢复/清理不得删除或改写该 id 的任何行。`renderDisableRows` 纯函数也会对请求 id 去重，
  重复输入只生成一个精确块。
- **异常边界与只读保护**：空 marker id、同 id 两个异常块、重复的保护 id 均按异常处理并保持
  文件字节不变；空 id 异常同样计入状态、统一入口提示与诊断，不会因 id 为空被前端丢弃；
  `/disable` 请求命中任何标记异常 id 时返回 409 `rescue-marker-anomaly`，不进入写入。
- **恢复与清理语义不同**：活跃块恢复时删除精确三行块；`disabled: false` 遗留块只移除本插件
  标记注释，保留 id 和 `disabled: false`，不得伪报为“恢复启用”，单独计入 `cleanedMarkers`；
  异常块不自动删除或改写。
- **再次停用复用遗留块**：对精确 `disabled: false` 遗留块再次选择停用时，原子改为
  `disabled: true` 并保留唯一标记，不追加重复 id/标记；活跃块仍归入 already。
- **恢复入口统一**：救援列表不再提供行内“恢复”按钮；底部统一入口按实际数量显示
  “恢复救援停用项（N）”“清理遗留救援标记（N）”或两类同时显示，第一次点击只准备，
  5 秒内第二次点击才提交，超时失效。恢复/清理成功后以 Host 重新读取的权威 state 为准。
  `restored` 与 `cleanedMarkers` 都为空时明确显示“没有实际变更”，不显示恢复成功。
- 回滚只删除或清理本插件精确标记块，不自动卸载插件或删除用户数据；
- 不增加自动恢复、自动救援写入或启动时自动执行恢复。
- **救援首页快路径（r19.15）**：失败页状态请求 `GET /dshm-boot-rescue/state?view=rescue`（或 `?fast=1`）只读取轻量备份任务/写入状态（`buildLightState`），不扫描备份列表、不重新校验 ZIP；已安装插件扫描走内存缓存（120s 内可用）并在后台刷新；缓存缺失/过旧时只做有界快速扫描（默认 350ms 预算，`quickBudgetMs`），返回已得条目，未覆盖部分由 `/diagnostics` 后续补齐回填，不阻塞基本框架、紧急备份与停用入口渲染；响应包含 `view:"rescue"`、`fast:true` 与真实时延字段。停用/恢复写前校验也使用快路径，但带 `requireInstalledScan:true` 等待有界完整扫描（不采信可能不完整的缓存，避免把尚未扫描到的已知插件误判为不可操作），不等待重型诊断。
- **真实阶段懒诊断（r19.15）**：`GET /dshm-boot-rescue/diagnostics`（只读；`?refresh=1` 可请求刷新）首次请求启动有界后台诊断，固定三阶段 `installed-plugin-scan`（扫描已安装插件清单）→ `boot-graph`（启动图诊断汇总）→ `risk-evidence`（汇总故障证据与风险建议）；每阶段有真实 `state`（`pending/running/done/failed`）、`startedAt/finishedAt/ms/detail`，整体有 `state/elapsedMs/error/dirty`，不使用假进度、阶段失败不伪造完成。启动图分析结果按 HTML SHA 缓存 60 秒；失败页派生诊断更新时重置并重新汇总。任务轮询/失败页只读 `GET /backup/api/state?jobOnly=1` 轻量状态，不触发备份列表扫描。
- **后台任务让位（r19.15）**：启动补备检查延迟 15 秒、启动失败扫描延迟 25 秒，优先保证救援首页与任务轮询可用；自动备份任务启动/完成/异常路径都会释放写入门禁与任务槽，失败日志不会让任务永久占用，避免停用/恢复按钮长时间禁用。
- **失败页 P0 状态链（r19.15）**：失败页先渲染诚实的壳层（不等待 `/state`，不伪造数据或可用性），再异步填充；紧急备份任务使用 `?jobOnly=1` 轻量轮询（绑定 jobId，旧 job 不覆盖新提交）；任务进入终态后停止轮询并拉取权威快速状态刷新，保留当前选择/过滤/状态文案；正常面板刷新失败时保留上次数据并提示非致命 stale 警告，不把已有数据清空为不可用；`taskBusy` 只认提交中或 Host 当前仍在运行的 job，已终止的旧任务不永久占用按钮。

## 安装

```text
github:huangshou1/dshm-boot-rescue-plugin#main
```

`#main` 安装的是远端 `main` **当前内容**，不是本 r19.16 候选 ZIP 的可复现 pin，也不保证与本 ZIP 逐字节一致。`main` 会移动，不是 stable 通道。

> **远端状态审验记录**：
> - 2026-12-10 用户提供的最后确认值为 r19.1（`3243fadaabf74c050087b162a368f02a43d70631`）；
> - 2026-12-11 已完成 r19.3 文档修订上传，文档修订提交为
>   `f1c2a50dc2880a15706ee972c3cc819a3e612044`；其后的安装说明更新不改变代码。
> - 2026-12-11 已完成 r19.5 源码上传，源码提交为
>   `0c67b75e91271d1b0aa3c3927f0635e6ca76faf7`；随后文档状态同步提交在该提交之后。
> - 2026-12-14 的 r19.6 第五次修订、2026-12-15 的 r19.7/r19.8/r19.9 与 2026-12-16 的 r19.10/r19.11、2026-12-17 的 r19.12、r19.13、r19.14 修订以及 **r19.15、r19.16 修订均尚未上传 GitHub**；远端 `main` 不包含 r19.6/r19.7/r19.8/r19.9/r19.10/r19.11/r19.12/r19.13/r19.14/r19.15/r19.16 修改。

- `#main` 会继续移动；安装前必须通过仓库页面或 `git ls-remote` 核对实际完整 commit。
- r19.5 源码已上传，但 **r19.5 完整 ZIP 未上传、未作为 GitHub Release 发布**；
  r19.6/r19.7/r19.8/r19.9/r19.10/r19.11/r19.12/r19.13/r19.14/r19.15/r19.16 源码与完整 ZIP 均未上传，未创建 tag/Release；ZIP 仍作为独立交付制品，源码提交不等于 Release。
- 可复现安装应固定实际完整 commit；不要根据 ZIP 文件名猜测 commit，也不要把历史 r19.1 快照当作当前值。

## 界面与入口

### 正常态入口

- 正常态通常有 **DSHM 侧边栏“安全中心”** 和 **浮动气泡** 两个入口，两者打开同一套五标签页面板。
- 侧边栏入口受页面是否为健康页、Host `/health` 是否通过、侧边栏 DOM 是否可挂载等条件限制；任一条件不满足时不保证注入。
- 浮动气泡默认显示、可拖动；隐藏气泡只影响入口显示，不影响自动备份、异常检测或救援触发。侧边栏可用时仍可完成完整手动操作。

### 紧急态入口

- 只有 **DSHM 已渲染可注入的插件启动失败页**，并且本插件注入链仍可用时，才显示紧急救援界面。
- 不得仅凭“Host 进程仍存活”推断失败页或救援入口一定存在。
- 不承诺 Host 级崩溃、无页面、半砖或注入链失效时仍可进入救援；这些场景仍需外部恢复手段。

五个标签页：

- **救援**：正常态只显示状态说明；不显示停用操作；存在活跃救援停用或 `disabled:false` 遗留标记时，显示对应的恢复/清理入口（状态可写且无任务冲突时才可点击）。真实紧急态默认进入本页，保留完整救援操作；行内恢复按钮已移除，统一使用底部入口；详细救援说明只自动展开一次。
- **备份/恢复**：手动备份、校验、预览、恢复、最近一次恢复结果、备份列表与单文件“删除”按钮（需确认；正常态只提供手动备份，紧急备份只在紧急救援界面/失败页提供）；列表区分全量/增量基线并显示链信息（链 ID、序号、依赖的全量基线/父包）；四类后缀与 A/B/C 清理说明在此标签页展示一次。
- **状态/诊断**：完整运行摘要和诊断；正常态默认进入本页。
- **“自动备份”独立浅色子视图（r19.18）**：不新增第六个标签页，仍是辅助入口；顶部入口条顺序为 `救援 → 备份/恢复 → 自动备份 → 状态/诊断 → 使用说明 → 气泡设置`，同一行横向滑动，不换行、不把“气泡设置”挤到第二行；自动备份入口默认与其他普通入口同色同尺寸同层级（复用 `.dshm-sec-tab` 默认样式，不再是黑底特殊按钮），激活态才统一使用 `.active` 深色。点击后进入**独立浅色子视图**（不是内联展开卡片、不是浮层、不是旧深色气泡，也不撑长备份页），顶部提供“← 返回备份/恢复”入口；子视图与普通标签共用 `.dshm-sec-body` 普通主体滚动容器、浅色背景/卡片/输入/按钮/提示，不使用旧 `auto-layer`/`auto-backup-bubble`，不新增主导航标签。内容包含总开关、回答完成后备份、下次启动补备、`answerEvery`/`incrementalEvery` 阈值、累计回答与增量链进度、清理范围 A/B/C、四类保留份数、保存按钮、权威状态反馈、来源/清理结果；不显示运行周期间隔或每日定时设置。基本开关默认展开，回答频率/增量周期/高级清理默认折叠且折叠状态经重绘/保存/返回保持；保存/任务/删除提示仍在普通页面提示区或全局任务区，不用旧气泡承载；子视图由正常主体滚动容器纵向滚动，展开全部分组后可滚到保存按钮，保存/提示后仍可滚动；从顶部入口条开始的纵向手势转发给主体滚动，横向滑动入口条不阻断纵向页面滚动。正常态可编辑；紧急态设置只读，不影响紧急备份和救援入口；保存成功后重新读取 Host 权威状态；降低保留份数不会立即删除文件的提示固定显示。
- **使用说明**：通过气泡点开的面板显示**简洁版**使用说明（保留最常用步骤与自动备份关键约束）；从 DSHM 侧边栏“安全中心”打开的面板显示**详细版**使用说明（含自动备份、迁移、清理策略 A/B/C、增量链/删除与不完整会话边界）；两者默认折叠。紧急救援状态下进入的说明保持原救援版，不在本页重复长文。
- **气泡设置**：显示/隐藏、文字、颜色、图片、大小、预览、恢复默认外观。

每次只渲染当前标签页或自动备份子视图的主体内容；全局状态提示和任务进度卡片位于标签/子视图主体之外，切换标签仍可见。切换标签不会提交任务、重置任务状态或中断轮询。r19.18 起重绘/操作/轮询会保持面板内容、备份列表、自动备份子视图与宿主页面的滚动位置；仅真正切换标签、进入/返回自动备份子视图、打开/返回预览、切换紧急态时显式回到新视图顶部，并尽量保留焦点。点击自动备份入口只滚动入口条自身使其进入视口，不调用整页 `scrollIntoView` 导致页面跳顶；普通重绘（保存、刷新、任务进度）保持子视图与折叠/滚动状态。切换标签、点击返回或关闭面板会退出自动备份子视图；打开恢复预览前必须先返回备份/恢复，预览与自动备份子视图不叠加。

### 气泡外观

- **颜色**：背景色和文字色分别提供一排预设色块，当前色块有蓝色边框并设置 `aria-pressed`；每组还有一个 `#RRGGBB` 文本输入框。点击色块或输入合法颜色会立即更新预览和真实气泡；非法输入会显示明确错误，不改变原有有效颜色。客户端不再依赖原生 `input[type=color]`。
- **图片**：通过“上传图片”按钮和标准 file input 选择本机 PNG、JPEG、WebP 或 GIF；使用 `FileReader` 在当前页面内读取，单张不超过 2 MiB。读取完成后还会用 `Image` 实际解码校验：MIME 伪造、内容损坏或尺寸无效的图片会被拒绝并保留此前有效图片。图片以受限 data URL 保存到插件私有外观文件，不上传外部网络，仅写入本机同源 Host，不进入会话、工作区或备份包。图片按等比 `contain` 显示，不裁剪、不拉伸；图片模式为透明、无边框、无圆角、无内边距、无阴影，不叠加气泡文字，原文字继续作为无障碍名称和 `title`。读取期间显示“正在读取图片……”；清除图片或恢复默认外观会使在途读取/解码失效，可随时恢复文字气泡。
- **大小**：50%～200%，默认 100%；滑块调整整个气泡的实际盒子尺寸（不是用 `transform` 缩放），因此可点击区域与视觉大小一致。

颜色、文字、图片、大小和显示状态保存在本机 Host 的插件私有外观文件
`$DSH_HOME/dshm-boot-rescue/bubble-ui.json`，仅通过同源 Host 读写，不上传外部网络；
页面重载、清理后台和 DSHM 冷重启后仍会恢复。
外观文件缺失、损坏或字段非法时只回退默认外观并记录不含图片内容的日志，不会暂停自动备份、
异常检测或救援。保存失败时界面会明确显示“本页已生效，但保存失败，重启后可能恢复”。
初始 `GET` 返回前只修改部分字段时，按字段合并：用户改过的字段保留本页值，未修改字段采用
Host 已保存值；首次 `PUT` 会等待本次 `GET` 完成，避免用默认背景/大小覆盖未修改设置。
如果初始 `GET /ui-prefs` 失败，不会用默认快照覆盖 Host 已有设置；本页修改可能暂时生效，
但不能视为已经持久化。界面会显示保存失败；当前页面**不会自动重新发起初始 GET**，
用户应刷新页面后重试。本轮未实现自动重试。
持久化图片解码期间修改文字、颜色、大小或隐藏状态不会取消图片；保存时会保留待解码图片
元数据而不是写入 `image:null`，清除、换图或恢复默认才使旧图片解码失效。
图片模式的“效果预览”与真实气泡使用同一计算尺寸 `round(48 × scale)`；图片模式显式将
`min-width`/`min-height` 置 0，文字模式再恢复文字预览所需最小值。
隐藏气泡只影响显示，不会关闭自动备份、异常检测、救援触发或任何安全功能；侧边栏可用时仍可完成全部手动操作。若侧边栏暂不可用且气泡已隐藏，不会额外保留浮动兜底入口。

### 两态差异

- **正常状态**：默认进入“状态/诊断”；“救援”页不显示停用操作；仅存在历史救援写入时保留必要回滚清理入口（状态可写且无任务冲突时才可点击）。**正常态不提供紧急备份入口**：备份/恢复标签中只有“立即备份”（全量 manual），紧急备份只在紧急救援界面或失败页提供。
- **紧急救援状态**：默认进入“救援”；保留原有状态/诊断与诊断信息，按原有条件显示停用、紧急备份、备份恢复和状态/诊断入口。详细救援说明首次进入自动展开一次；用户收起后，刷新、任务进度更新等重渲染不会再次展开；关闭面板后再次进入可重新默认展开。

### 失败页紧急卡片

- “建议先备份，再执行救援”卡片**只保留“紧急备份”一个按钮**；不再提供“备份与恢复”“状态 / 诊断”按钮或对应点击分支。
- 紧急备份仍保留两次点击确认、任务进度、成功/失败反馈，来源固定为
  `user-emergency-failure-page`，不会退化为 `user-manual`。
- 安全中心五标签页、全局状态和任务卡片仍保留；备份/恢复与诊断在正常启动后从安全中心进入。
- r19.15 起失败页先渲染基本框架/紧急备份卡片（不等待慢的完整状态），再异步填充状态；诊断区按真实阶段显示 `installed-plugin-scan` → `boot-graph` → `risk-evidence` 的进行/完成/失败状态与耗时，不显示假进度；紧急备份完成后按权威快速状态刷新并保留当前选择与状态文案，只有真实终态才释放按钮占用。r19.16 起该失败页 P0 完整链（壳层 → `/state?view=rescue` → `/diagnostics` 真实阶段 → 紧急备份 → 任务轮询 → 权威快速状态 → 选择 → 停用）由 DOM 契约与真实 Chromium 合成夹具端到端复验；客户端 P0 逻辑未改变，仅修复测试夹具时序/选择器与真实 Chromium 夹具路由。

## 测试状态

### r19.21 修订说明（修订方本机，尚未外部独立审验）

- **风险摘要与选择状态**：诊断条 `疑似故障插件／直接肇事对象` 只列 culprit；affected 单列“受影响条目，未认定为肇事插件”；`data-role=suspects` / `affected-summary` / `auto-select-note` 分离。自动勾选提示按真实复选框生成（自动/手动/无 culprit 仅 affected 三种），手动改选、清除选择、刷新/写入重置会清空过期 `autoSelected`；复制诊断分别输出直接肇事、受影响条目、自动勾选/当前选择与风险组角色。affected 永不因摘要或自动勾选被选中。新增 `r19.21 DOM` 两项用例与真实 Chromium 摘要/affected 复选框/手动改选断言。
- **r19.9／r19.10 旧契约 7 项逐项分类**：① r19.9 Test1 与 r19.10 Test1“默认开启/旧小气泡”属于旧契约：改为当前默认关闭、先显式开启并保存、独立 `open-auto-backup-view` 子视图、B 未确认不提交/C 确认提交/关闭保存；安全断言保留。② r19.9 Test2 与 r19.10 Test2“任务卡/全局任务区”属于旧 DOM 契约：改为当前 `.dshm-short-task-area [data-role=job-card]`、`.dbk-job-meta`，旧终态任务进入默认折叠历史区；仍保留任务号、开始时间、四类任务/四态、窄屏无溢出、verify SHA 失败、冷重启警示与自动备份失败文案。③ r19.9 Test3 与 r19.10 Test3“风险横幅/完成页全局作用域”属于旧作用域：限定 `[data-section=restore-preview]` 与恢复结果 `[data-section=restore-result]`；插件风险确认、错误令牌、Host 拒绝、默认关闭与结果警示全部保留。④ r19.9 Test4（原 r19.14 小气泡）属于旧入口：改为独立子视图、四类后缀说明默认折叠后展开、窄屏/截图；原安全文案与五标签断言保留。**未删除场景或安全断言。**
- **dom-mount 旧契约修正（逐项）**：合成 ZIP 夹具补齐 v2 `subtype:"full"`、真实 `data/plugin-inventory.json`、baseline 合法 `incremental`（非 baseline 不伪造）；60k 夹具为 59,997 个真实 4 KiB 条目 + inventory + manifest = 59,999 条目，真实字节与真实校验，未减条目、未替换校验函数；校验成功文案改为“内容一致性已确认／SHA-256 与清单一致／不代表可恢复性或插件安全验收”，失败与损坏 ZIP 保留细节；进度 10→40→80→90 改为高频真实轮询逐阶段出现；r12 jobId 绑定、r13 rescue/disable、失败页 emergency、r14 timeout 保留不同 jobId 不覆盖；r13 timeout 保留 600 次失败轮询、同 jobId 恢复与终态停止；r13 no-local-task 保留 running 任务号断言，旧 done 任务按当前/历史分离进入“最近执行操作”；r17 四个跨版本/同版本/恢复结果用例保留，同版本请求体不含 `crossVersionConfirm`；ui colors 改为真实计算 `backgroundColor`；ui tabs 使用 `open-auto-backup-view` 独立子视图入口并保留 320/360/400/480、20px 字体、不压缩/不裁字/不溢出；r19.14 来源/诊断按当前证据、历史来源未记录、culprit/affected 与 loader 仅诊断语义验证。
- **产品级新修复（由真实 60k 场景暴露）**：完整 `/state` 读取在 59,999 条目备份上约 12.5s，旧默认 12s 会中止并显示“请求已中止：结果未知”；现仅将完整状态读取超时放宽为 60s（轻量 `?jobOnly=1` 与写请求超时不变）。`parseCentralDirectory` 对 4 万/6 万条目每 2000 条让出事件循环，避免阻塞 jobOnly 状态与健康检查；`hashZipEntries` 复用只读句柄并对小 store 条目直接读缓冲后做同样的 local header/方法/名称/extra/CRC32/大小/SHA-256 校验（deflate 与大条目仍流式），最终完整套件 40k 总耗时约 193s、60k 总耗时约 282s；任务 timeout 后不再自动 `refreshState`，保留 timeout 终态，等待手动刷新，且只有同一 jobId 才可恢复；失败页由救援页显式 `open()` 的面板不再被 page-state failure 事件立刻关闭。
- **真实 Chromium 结果（桌面合成夹具，非 ArkWeb 真机）**：r19.9 **4/4**、r19.10 **5/5**、r19.11 **1/1**、r19.15 **6/6**（含 r19.20 风险角色、r19.15 P0、r19.18 正常态/链/触摸）；dom-mount **36/36**；其中 40,000 条目真实生产链 **通过**（真实 40k 条目/字节，约 191s），59,999 条目真实长任务 **单独通过**（59,997×4KiB + inventory + manifest；最终完整套件总耗时约 282s、Host job 约 280.5s、heartbeat 1024ms、退出码 0；真实进度单调 5→…→100%，≥3 个中间百分比）。所有套件使用真实 Chromium 142.0.7444.59 headless（Alpine aarch64 musl、隔离 `.chromium-root`、CJK 字体），不宣称 ArkWeb/真机通过。最终完整日志与场景清单以 `r19.21-修复说明.md` 和完整测试源码 ZIP 中的 `test-results/logs/` 为准。
- **结果与边界**：Node 全量、DOM 契约（88 项）、Python、`tools/check.mjs`、`tools/check_static.py`、`npm pack`（17 文件、与产品 ZIP 逐字节一致）最终结果见本说明与日志；真实 60k 场景在本机 1GB 内存设备上耗时约 282s，生产环境仍应关注超大备份的校验时长与内存/磁盘余量。**r19.21 真机安装验收与外部独立审验尚未执行；不是 stable、不是生产可用；未上传 GitHub、未创建 tag/Release、未评论 Issue。**

### r19.20 修订说明（修订方本机，尚未外部独立审验）

- **问题与根因**：外部审验发现 `r19.19 DOM: failure diagnosis payload has no boot-graph backfill and risk roles render separately` 实际失败（DOM 84/85，而非 r19.19 说明记录的 85/85）。页面缺少“直接肇事证据”“受影响条目（非肇事认定）”“客户端条目被重定向到该插件”。根因是**产品状态合并缺陷 + 测试时序依赖**，不是中文文案、DOM 节点缺失或 fake DOM 与真实 DOM 的行为差异：失败页初始 state 带有已验证 `riskEvidence`，但 r19.19 的 `applyDiagnosisData()` 在诊断回调 `state === "done"` 时无条件执行 `model.riskEvidence = normalizeRiskEvidence(payload.riskEvidence)`；当诊断响应为空数组（旧/空诊断语义，或 default DOM 诊断夹具返回 `riskEvidence: []`）时，已完成的风险列表被清空并隐藏。r19.19 新增 DOM 用例只等待 `POST /diagnosis`，随后立刻断言；本机运行恰好赶在 `/diagnostics` 完成前读取文本，所以日志记录 85/85；外部改为等待真实渲染最多 3 秒后，`/diagnostics` 完成并清空风险，3 秒后仍失败。这不是“断言太早”可以解释，而是等待后暴露了真实的产品竞态。
- **修复**：Host 的 `/state` 与 `/diagnostics` 现在显式返回 `riskEvidenceAuthoritative:true`、`riskEvidenceEmptyAuthoritative`（仅当风险数组为空时为 true）与 `bootDiagnosisAuthoritative:true`；客户端 `adoptIncomingRiskEvidence()` 仅在收到**非空**风险数组，或收到 **Host 明确声明的权威空状态**（两个权威标志同时为真）时替换；缺失数组、空数组但非权威空状态一律保留已有已验证风险，并记录诊断日志。`bootDiagnosis` 同样只在权威或本地尚无数据时替换。诊断刷新不再因偶然请求顺序清空已验证风险；真实 Host 明确返回新的权威空状态时仍会清空。
- **渲染可诊断性**：`renderRiskList()`、`normalizeRiskEvidence()`、`applyDiagnosisData()`、`allRiskGroups()` 不再静默吞异常；失败时写入 `window.__DSHM_BOOT_RESCUE_ERRORS__` 环形记录（最多 50 条，含 scope/message/at）并 `console.warn("[dshm-boot-rescue] …")`，同时写入 `model.riskRenderError`；风险列表仍由 `panel.querySelector('[data-role="risk-list"]')` 挂载，正常路径继续设置 `node.hidden=false` 与 `innerHTML`/`textContent`。
- **断言与测试修复（未删用例、未改文案绕过）**：保留原用例名与全部断言，新增等待“诊断完成（3/3 阶段）”后再读取风险列表；并对 `bad-plugin`（culprit，直接肇事证据、保持停用并建议卸载）、`other-plugin`（affected，明确非肇事认定、不要仅凭受影响状态自动停用或卸载）、`data-evidence-role` 角色标记与“普通第三方重定向不得显示内置/必需”分别断言。新增 `r19.20 DOM` 用例验证“非权威空状态保留、权威空状态才清空”。真实 Chromium 用例注入 culprit/affected 两类风险与启动图直接 redirect/缺失行/未归因异常，模拟“初始 state 有风险、诊断完成返回非权威空数组”，等待诊断完成后检查两类文本、插件 id 与风险列表可见，检查失败页 POST 的 `matchedEntryIds`/`matches` 均为空且 hints 不含启动图 id，并保存截图。
- **测试日志差异说明**：① r19.19 原环境命令为 `node --test test/browser/security-center.dom.test.mjs`（Node v22.23.5，85/85，日志 `test-results/logs/r19.19-dom-contract.log` 或原 `dom-contract.log`）；该结果是在旧用例“POST 后立即断言”的时序下取得。② 外部复现步骤：使用同一用例，将读取风险文本改为最长等待 3 秒；等待后仍缺少上述三类文本，DOM 84/85。③ 最终根因：r19.19 客户端对空 `riskEvidence` 的无条件替换（产品竞态），加上旧用例未等待诊断完成（测试时序缺陷）；fake DOM 与真实 DOM 均复现同一状态清空，并非 fake DOM 选择器/`textContent` 实现差异。④ 为什么 3 秒仍失败：3 秒足够让默认 `/diagnostics` 完成（约 1-2 秒），完成后 `payload.riskEvidence=[]` 清空 `model.riskEvidence`，`renderRiskList()` 随后隐藏并清空节点；等待越充分，失败越稳定。⑤ 修复后在 r19.20 上先把旧用例改为等待诊断完成，复现失败（断言“诊断完成后风险列表不得被隐藏”失败），随后修复产品，同一用例单独运行与完整 DOM 均通过；真实 Chromium 同一场景也通过。
- **真实 Chromium 验证（桌面合成夹具，非 ArkWeb 真机）**：使用真实 Chromium **142.0.7444.59** headless（Alpine aarch64 musl 构建；隔离 `.chromium-root`，安装 CJK 字体以保证中文可见）执行 `r19.15-ui.chromium.test.mjs`：新增 r19.20 风险角色场景 **1/1 通过**，既有失败页 P0“诊断→紧急备份→权威刷新→同页停用→无重载→滚动保持” **1/1 通过**（截图 `test/browser/artifacts/r19.20/r19.20-risk-roles.png` 与 `r19.20-risk-roles-full.png` 显示“直接肇事证据”“受影响条目（非肇事认定）”、`bad-plugin`/`other-plugin` 与建议文案；P0 截图在 `test/browser/artifacts/r19.15/emergency-disable-after-backup.png`）。真实 Chromium 只证明桌面合成夹具，不等于 ArkWeb 真机通过。
- **保留的后端修复**：r19.19 的启动图组合 URL/batch/纯删行/新增行/字段变化诊断、失败页 token 校验与证据切断、历史证据降级与原始时间保留、当前与备份证据分离、共存 loader 优先、重复 rows last-row-wins、读接口来源校验、writer-lock 修复、增量链与插件恢复全部保留，未回退。
- **测试与证据（本轮实际执行）**：Node 全量 **291/291**、DOM 契约 **86/86**、真实 Chromium 定向场景（r19.20 风险角色 + 既有 P0）**2/2**、Python **161 tests（0 failures/errors，2 skipped）**、`tools/check.mjs` **218 pass / 0 fail**、`tools/check_static.py` **164 pass / 0 fail / 1 skip**（esprima 不可用）、`npm pack` **17 文件**。日志与真实截图见本说明及完整测试源码 ZIP；**r19.20 真机安装验收未执行，外部独立审验未执行，不是 stable、不是生产可用**；未上传 GitHub、未创建 tag/Release、未评论 Issue。
- **边界**：本次修复保证真实 Host 的权威空状态仍可清空风险；旧版/非权威空响应现在只保留已验证风险并记日志，不会凭空生成风险。启动图分析仍是响应级事后结构诊断，不是防篡改/隔离系统；同进程插件可影响 `clientModules.graph()` 或绕过检测；缺失行责任未确定；旧/祖先证据仅历史；当前进程遗留空锁需冷重启检查；宿主 `__dshmProfileWriter` 根因未完全确认；外部并发 DSH 进程不保证。真实 Chromium 仅桌面合成夹具；真机与 ArkWeb 仍需设备验收。

### r19.19 修订说明（历史，1.7.2；修订方本机，尚未外部独立审验）

> 历史更正：本节记录的 DOM 85/85 是旧用例“POST 后立即断言、未等待诊断完成”的本机结果；外部审验实际为 84/85（等待 3 秒后暴露风险列表被空诊断清空）。根因、复现与修复见上方 r19.20 修订说明。

- **真机根因证据**：2026-12-20 手机真机复现确认，启用/卸载报错完整路径为
  `EEXIST: file already exists, mkdir '/data/storage/el2/base/haps/phone/files/dsh/home/profiles/ondevice/.dshm-writer-lock'`；该路径为空目录且持续存在。将空目录可逆重命名为 `.dshm-writer-lock.stale-backup-...` 后，`dsh-cache-billing` 启用与停用均成功，锁未再持续残留；重启 DSHM 后未操作插件时该锁不出现，正常启用/停用后也不残留。r19.18 源码只识别 `DSH_HOME/writer-lock`、`profile/writer-lock`、`workspace/writer-lock`，完全不识别宿主真实的 `<profile>/.dshm-writer-lock`，因此 state 显示 absent、备份/恢复不会排除、也不隔离该锁。
- **r19.19 实现（仅缺陷修复）**：
  1. `runtimeLockCandidates` 增加宿主真实主候选 `<profile>/.dshm-writer-lock`（role=`profile-host-writer`），旧 `writer-lock` 候选保留兼容；
     `pathHasWriterLockSegment`/`writerLockSegmentPrefix` 同时识别 `.dshm-writer-lock` 与 `writer-lock`；旧备份/插件 payload 中 `.dshm-writer-lock` 段整棵排除，不写入目标。
  2. 备份扫描跳过宿主真实锁（含 realpath 等价），default exclusions 增加宿主锁模式；恢复预览/解包剪除/写入/最终复验同步排除（`runtimeLock` state 的 `primaryPath` 指向真实路径）。
  3. **启动隔离**：`createBackupService` 启动时只读检查 `<profile>/.dshm-writer-lock`；仅当它是**空目录**且 **mtime 早于当前 Host 进程启动**（留 2s 余量，证明不是当前进程刚创建）时，rename 到 `<stateDir>/quarantine/host-writer-lock-*`（不删除、不抢占）；当前进程创建的空锁、非空/文件/符号链接保留原状并输出诊断/日志。恢复写入前 `prepareRestoreWriterLock` 使用同一判据；不会把宿主锁当成本插件任务锁，也不在恢复任务中新建宿主锁。
  4. 宿主正常操作期间的短时锁、非空锁、当前进程锁、外部未知锁一律保留；不提供“无条件删除锁”的行为。宿主 `__dshmProfileWriter` 实现仍在 app bundle 内不可读，r19.19 不宣称宿主根因已彻底修复，也不宣称 `.dshm-writer-lock` 的创建/释放实现已独立验证。
- **测试与证据（本轮实际执行）**：Node 定向锁测试 **11/11 通过**（`test/node/r19.18-lock-recovery.test.mjs` 扩展至 11 项，含真实 `.dshm-writer-lock` 与启动接线）；全量 Node **290/290 通过**（0 失败/0 跳过；`test-results/logs/node-all.log`；新增 `r19.19-boot-graph-audit` 3 项、`r19.19-evidence-audit` 3 项、`r19.19-rows-read-audit` 5 项、r19.9 版本/payload/当前故障集成测试 1 项及备份读接口来源校验 1 项）；DOM 契约 **85/85 通过**（`dom-contract.log`；新增失败页不回填启动图 id 与风险角色显示测试）；Python **161 tests（0 failures/errors，2 skipped）**（`python-run-all.log`）；`tools/check.mjs` **217 pass / 0 fail**；`tools/check_static.py` **163 pass / 0 fail / 1 skip**（esprima 不可用）；`npm pack` **17 文件**（`npm-pack.log`）。本轮**未执行真实 Chromium**（环境无 `CHROMIUM_BIN`）；UI 本轮有风险标签/角色与文案修复，但真实 Chromium 未执行，历史 Chromium 结果不写成 r19.19 结果；真实 Chromium 自动化若以后执行只代表桌面合成夹具，不等于 ArkWeb 真机通过。
- **r19.19 定向审计修复（证据可信度/诊断准确性/安全一致性）**：
  1. **切断失败页循环证据**：客户端 `buildFailureDiagnosisPayload()` 删除从 `model.riskEvidence` 回填 `matchedEntryIds` 的逻辑，`matchedEntryIds`/`matches` 只能来自失败页文本对条目 id/name/packageName/alias 的实际匹配；Host 校验上报 token 与当前条目目录的匹配（裸合法 id、token 不在 hints、token 与 entry 不匹配均拒绝并计入 `rejectedMatches`），只有校验通过的 `verifiedMatches` 才生成 `failure-page-text` 证据；无真实 token 不生成“客户端启动失败证据/失败页命中”。启动图关联 id 使用独立字段 `bootGraphRelatedEntryIds`。
  2. **启动图误归因与标签**：`implicated` 只保留有直接 URL/批次证据的第三方包；缺失行所有者只进入 `affectedEntries`，纯删行同时作为 `unattributedAnomalies` 的“检测到启动图行移除，责任插件未确定”；普通第三方行重定向显示“客户端条目被重定向到该插件”，只有核心/受保护条目使用“内置/必需”标签；`redirects`/`affectedEntries`/`unattributedAnomalies` 分别建模与展示。
  3. **启动图结构检查边界**：组合 URL 同时含目标包与额外攻击包时不再因含目标 id 跳过；检查 `entries` 的 URL/`rev`/`inject`/`external`/`isolation`/`immediately` 与 `batches`（含 bootstrap batch URL、声明条目、rev/url 变化）；纯删行、新增行、无法解析 URL/字段均进入异常/诊断，新增行即使 URL 自洽也不自动视为正常；测试使用多个无关合成包名，不依赖测试插件 id 白名单。
  4. **备份/增量旧证据传播**：当前快照字段与祖先证据分开保存，不再并集/OR 覆盖当前状态；每条证据记录原始 `capturedAt`、来源类型、原始 chainId/index、插件 id/name、版本/payload SHA、当前/历史状态；当前启动图干净时祖先证据只进入 `historicalEvidence`，不参与当前强告警/风险令牌；旧 schema 的启动图/宿主/救援证据迁移为历史，旧失败页 `matchedEntryIds` 因无法证明来源降级为 `historical-derived` 提示，不再显示为独立失败页文本命中；恢复预览/结果提供 `runtimeEvidence`/`backupEvidence`/`historicalEvidence`/`unmatchedEvidence` 分区；同 id 版本或 payload SHA 变化、当前安装版本变化均降级为历史提示；当前无关故障只进入未匹配证据。
  5. **旧 dshm-backup 共存 fail-open**：`classifyLegacyBackup()` 优先看 loader 事实；loader 仍存在启用条目时即使 installed=false、manifest 未登记或 rows 标停用也返回 enabled/unknown 且 writeAllowed=false；loader 条目 disabled 时返回 disabled 并保留完整 facts；只有安装/登记/loader/rows 均能证明不存在或失效才允许 absent。
  6. **重复 rows 状态**：普通用户行、UI/buildCatalog、`/disable` 与最终 rows 回读统一按 DSHM last-row-wins（`disabled:true` 后接 `disabled:false` 有效启用，`/disable` 执行真实写入并回读；逆序有效停用）；救援 marker 重复/畸形/截断仍按原规则 fail closed。
  7. **读接口来源校验**：`GET /state`、`GET /diagnostics` 以及备份只读 `/backup/api/state`、`/backup/api/backups` 使用与 `/ui-prefs` 一致的回环、Host、Origin/Sec-Fetch-Site 校验，非法来源明确 403；合法同源/回环读取与失败页紧急读取保持可用。
  8. **文案与边界**：`verified:true` 文案改为“内容一致性已确认（按字节回读；不代表 loader 已停用，冷重启后确认）”；无实际变更时 `/disable` 返回 `changed:false, verified:false`，不暗示新的写入/回读；README/UI 明确启动图能力是事后结构诊断，不宣称防篡改、隔离恶意插件或覆盖所有注入方式；测试包使用真实测试插件 id 作为故障夹具，但生产代码不按名称特判，另有通用换名/组合 URL/batch 对抗测试。
  9. **本轮边界**：以上为本地代码与自动化测试修复，**r19.19 代码尚未真机安装验收**，未宣称 stable/生产可用/防住恶意插件；真实 Chromium 本轮未执行；未上传 GitHub、未创建 tag/Release、未评论 Issue。`writer-lock` 真实路径修复保留，未回退；测试源码不随 GitHub 上传。
- **真机验证边界**：手机真机验证的是 r19.18 现场根因、可逆重命名可恢复、重启/正常启用停用不复现；**r19.19 代码尚未在真机安装验收**；宿主 `__dshmProfileWriter` 实现/空目录首次产生原因仍未取得，不宣称宿主根因已彻底修复。
- **版本/身份（历史）**：r19.19 的 `package.json` 为 1.7.2；r19.20 当前为 1.7.3。

### r19.18 修订说明（修订方本机，尚未外部独立审验）

- **界面要求复述与三张截图核对（修改前先复述，实施以已批准预览为准）**：
  - 顶部入口条：恢复单行横向排列，可左右滑动；不换行、不把“气泡设置”挤到第二行、不裁切；参考旧版横向滑动。对应截图 1（`screenshot_20261220_162140.png`）：顶部“自动备份”与“状态/诊断”呈黑底特殊按钮，且“气泡设置”被挤到第二行——r19.18 以单行 `flex-wrap:nowrap` + `overflow-x:auto` 修复，自动备份默认不再黑底。
  - 自动备份入口与独立浅色子视图：入口默认与其他普通入口同色同层级（不黑底、不特殊阴影/尺寸）；点击后进入**独立浅色子视图**（非内联展开卡片、非浮层、非旧深色气泡、非原页撑长），有明确“返回备份/恢复”；五标签结构不变，自动备份是辅助入口/子视图，不增加主导航标签；自动视图使用普通浅色卡片/输入/按钮/分隔线，不使用深色大面板或内部滚动卡片；必须在正常页面滚动容器中纵向滚动，展开/折叠、保存/任务/删除提示后仍能滚动，不阻断触摸滑动。对应截图 2（`screenshot_20261220_162214_com.dshm.dshclient.png`）：点击后在标签下方展开深色内联气泡、任务提示位于气泡内——r19.18 改为 `.dshm-sec-body` 内独立浅色子视图，保存提示在当前页面浅色提示区，任务/删除提示仍在全局任务区。对应截图 3（`screenshot_20261220_163842_com.dshm.dshclient.jpg`）：展开增量周期后深色面板很长、底部高级清理被截断且无法正常滚动——r19.18 移除深色气泡/内部滚动，由普通主体滚动容器纵向滚动，展开全部分组可滚到保存按钮。
  - 紧急备份恢复后的 `writer-lock EEXIST`：manual 全量恢复后可正常启用/卸载插件，emergency 恢复后仍报 `writer-lock` EEXIST；必须比较 manual 与 emergency 两条真实路径差异，不能只做通用排除或无条件删锁；不得删除活跃锁；本恢复任务创建的锁必须在成功/失败/回滚/异常全部释放；旧紧急备份内的锁在解包/写入/最终复验一致排除；陈旧锁仅在可证明所有权且非活跃时处理，否则给出诊断；新增真实 emergency 备份→恢复→锁操作 E2E 与 manual 对照，覆盖锁来自备份内容、锁由恢复任务创建两种情形；无法模拟 DSHM 包管理器锁协议时明确缺口并加最小诊断日志，不宣称真机已修复。实现与证据边界见下文。
- **范围**：修复三项交付缺陷，不改变备份格式（仍 v2，v1 兼容）、文件级增量算法、严格 rows-only、五标签页/正常紧急两态、默认关闭/风险确认/跨版本确认/恢复复验回滚等既有安全契约。① 顶部入口条恢复单行横向排列，可左右滑动，不换行、不把“气泡设置”挤到第二行、不裁切；② 自动备份入口默认与普通入口同色同层级，点击进入独立浅色子视图（非内联展开卡片/浮层/旧深色气泡/原页撑长），有明确“返回备份/恢复”，五标签不变，自动视图使用普通浅色卡片/输入/按钮/提示并在普通主体滚动容器内纵向滚动；③ 紧急备份恢复后的 `writer-lock` EEXIST：一致排除旧/新备份锁内容、不抢占不误删活跃/未知锁、可证明归属本恢复任务的锁在成功/失败/回滚/异常全部释放，并补真实 emergency→恢复→锁操作 E2E 与 manual 对照、诊断日志与缺口说明。
- **界面根因与实现（r19.18）**：r19.17 的 `.dshm-sec-tabs` 使用 `flex-wrap:wrap`，顶部入口在窄屏/字体放大时换行；“自动备份”是标签行下方独立 `auto-layer` 内的深色 `auto-backup-bubble`，设置了固定最大高度/内部滚动，且 `.dshm-sec-body` 未被约束为面板剩余高度的 `flex` 滚动容器；在深色气泡内展开全部分组后内容超过内部高度、外层不滚动，导致高级清理/保存按钮被截断或滑不动。r19.18 将 `.dshm-sec-tabs` 改为 `flex-wrap:nowrap; overflow-x:auto; overflow-y:hidden; touch-action:pan-x pan-y`，删除旧 `.dshm-sec-auto-entry` 黑底/旧 `auto-layer`/`auto-backup-bubble` 深色样式，自动入口改为普通 `.dshm-sec-tab` 并只在激活时统一 `.active`；点击切换到 `model.autoView` 独立浅色子视图，复用 `.dshm-sec-body` 普通主体滚动容器（`flex:1 1 auto; min-height:0; overflow-y:auto; -webkit-overflow-scrolling:touch`），不新增 `role=dialog`/overlay；返回按钮回到备份/恢复且焦点归位；切换标签/关闭面板/打开预览退出；从顶部入口条开始的纵向手势转发给主体 `scrollTop`，横向滑动不阻断纵向滚动；点击入口只滚动入口条自身，不 `scrollIntoView` 整页；保存/任务/删除提示仍在页面提示区或全局任务区。
- **writer-lock 根因证据与边界（r19.18）**：代码对照确认 `manual` 与 `emergency` 全量备份/恢复走同一 `createBackup`/`executeRestore` 路径，除 kind/来源外无分支；本机 DSH 核心未找到 `writer-lock` 字面量（核心为 `<filename>.lock` 与 `profile/package.json.lock`），仅 `dshmarket` 有 `reason:"writer-lock"` 分类，故真实 DSHM 包管理器 `mkdir writer-lock` 协议与失败现场无法在本机完整复现；现有两个 12-20 旧 emergency 备份为 `formatVersion:1`/`backupToolVersion:1.2.0`，ZIP 与 manifest 均不含 `writer-lock`，不能唯一归因。r19.18 实现了当前证据下可证明的最保守修复：备份扫描与旧/新备份恢复三阶段（预览冲突/统计、解包后立即剪除、写入跳过、最终复验跳过）统一识别 `DSH_HOME`/profile/workspace 根的 `writer-lock` 及 realpath/符号链接等价、祖先路径、插件 payload 与旧备份锁内容；恢复默认**不新建、不抢占** writer-lock，只接管可验证 `owner=dshm-boot-rescue`/`operation=restore` 且同进程的既有锁并在成功/失败/回滚/异常幂等释放，仅隔离本插件 marker 且 PID 明确退出的陈旧锁（rename 到 `stateDir/quarantine`，不删除）；外部活跃/未知/外部陈旧锁保留原状并输出诊断，不删除、不抢占。新增真实 emergency/manual 备份→恢复→模拟 Host `mkdir/rmdir` 锁操作 E2E 与锁内容/任务锁释放/异常路径测试；真实协议、锁内文件格式、超时重试与谁创建锁仍待真机确认，测试用目录锁模拟，**不宣称真机已修复**。
- **测试与证据（本轮实际执行）**：Node 定向 writer-lock 测试 **8/8 通过**（`test/node/r19.18-lock-recovery.test.mjs`）；DOM 契约 **84/84 通过**；真实 Chromium（Alpine aarch64 musl 142.0.7444.59 headless，桌面合成夹具，已加载 CJK 字体以保证中文宽度/渲染）`r19.15-ui.chromium.test.mjs` **5/5 通过**（含 CDP 真实触摸 `Input.dispatchTouchEvent` 拖动：标题/卡片空白/分组/说明文字起始纵向滚动、控件触摸不误触、顶部入口横向滑动与纵向滚动互不阻断、展开全部→滚到保存→保存/任务/删除提示后仍可滚动；证据 `test/browser/artifacts/r19.15/touch-evidence.json` 与截图）及 `r19.11-ui.chromium.test.mjs` **1/1 通过**；全量 Node **274/274 通过**（0 失败/0 跳过，含 r19.18 writer-lock 8 项）；Python **161 tests（0 failures/errors，2 skipped）**；`tools/check.mjs` **215 pass / 0 fail**；`tools/check_static.py` **161 pass / 0 fail / 1 skip**（esprima 不可用）；`npm pack` **17 文件**。真实 Chromium 自动化**只代表桌面合成夹具，不等于 ArkWeb 真机通过**；r19.18 真机验收尚未执行，外部独立审验尚未执行，**不是 stable，不是生产可用**。
- **版本/身份**：`package.json` 1.7.1，`cordis.patch.yml` v1.7.1，`lib/index.js`/`lib/rescue.js`/`lib/backup-service.js` 头 v1.7.1；`lib/index.js` 运行状态为 r19.18 候选。

### r19.17 修订说明（修订方本机，尚未外部独立审验）

- **范围**：本轮同时修复十项真机缺陷并实施已确认的增量备份存放方案 A+；不改变备份 ZIP 格式（仍 v2，v1 继续兼容）、文件级增量算法、严格 rows-only、五标签页/正常紧急两态、默认关闭/风险确认/跨版本确认/恢复复验回滚等既有安全契约。具体包括：删除按钮无响应（改内联确认、立即反馈、jobId/真实阶段、Host 确认后才移除条目）、全局任务状态串旧结果（任务提交序号与 Host jobId 对账、`finalizing` 才发布 done、旧任务进入默认折叠“最近执行操作”）、自动备份入口/气泡重做（轻量入口、五标签不变、分组与高级折叠、不依赖内部滚动条）、保留数 0、界面精简折叠（折叠状态跨轮询保持）、自动备份默认关闭、P0 紧急备份后停用（任务完成顺序、写入门禁释放、手动同步任务状态入口）、增量进度按真实字节/阶段单调推进、`snapshot.zip` ENOENT（备份失败只清理自身 staging）、`writer-lock` 泄漏（不进入备份、恢复不删除既有锁/过滤旧备份锁路径）。
- **A+ 存放方案**：自动基线链写入 `chains/<chainId>/` 与 `chain-index.json`（提交记录），`manual`/`emergency`/`pre-restore` 仍平铺；旧 v2 平铺链只读兼容、显式迁移（`.layout-tx` 事务、回退/前滚）、未迁移不追加；整链删除/后缀截断/损坏链显式删除/索引重建；同 chainId 冲突、缺父包/中间包、索引损坏、未提交成员、路径逃逸均 fail closed；恢复任一点前验证整链，重建快照后从最终路径重新打开校验。
- **证据与边界（本轮实际执行）**：Node 全套 **266/266 通过**（0 失败/0 跳过，退出码 0；`test-results/logs/node-all-final.log`）；DOM 契约 **82/82 通过**（`dom-contract.log`）；真实 Chromium（Alpine aarch64 musl 142.0.7444.59 headless，合成夹具）`r19.15-ui.chromium.test.mjs` **4/4 通过**（`chromium-r19.15.log`）、`r19.11-ui.chromium.test.mjs` **1/1 通过**（`chromium-r19.11.log`）；Python **152 tests OK（2 skipped）**（`py-all-2.log`）；`tools/check.mjs` **211 pass / 0 fail**（`check-mjs-3.log`）；`tools/check_static.py` **157 pass / 0 fail / 1 skip（esprima 不可用）**（`check-static-3.log`）。真实 Chromium 自动化只代表桌面合成夹具（不代表真机）；r19.16 真机验收候选历史与结果保留在下文 r19.16 修订说明中，不得当作 r19.17 结果；**r19.17 真机验收尚未执行，外部独立审验尚未执行，不是 stable，不是生产可用**。P0（紧急备份后停用）、删除点击、自动备份气泡布局与 `writer-lock` 的真机表现仍需设备复核；本轮不宣称真机通过。
- **版本/身份**：`package.json` 1.7.0，`cordis.patch.yml` v1.7.0，`lib/index.js`/`lib/rescue.js`/`lib/backup-service.js` 头 v1.7.0；`lib/index.js` 运行状态为 r19.17 候选。

### r19.16 修订说明（修订方本机，尚未外部独立审验）

- **范围（仅缺陷修复，不新增功能）**：r19.16 只修复 r19.15 交付后复核发现的缺陷与测试证据问题，不新增功能、不改备份格式/接口/设置字段语义；r19.15 的备份格式 v2、增量链、回答计数、救援快路径、失败页 P0 状态链与 r19.14 及之前修复保持不变，既有安全断言不删除、不放宽。产品代码除客户端深色气泡/输入属性/行身份外，还包括删除路由端到端测试暴露并修复的两处服务端缺陷（见下）。
- **深色统一小气泡与滚动保持**：`.dshm-sec-bubble` 与 `.dshm-sec-auto-bubble` 统一为深色家族（`background:#1d232b`、`color:#fff`/`#f3f6fa`、`font-family:'HarmonyOS Sans',system-ui,sans-serif`），`.dshm-sec-auto-entry[aria-expanded='true']` 保持深色不再翻白；标题/关闭/卡片/提示/按钮/输入框使用深色作用域覆盖；`.dshm-sec-bubble` 的边框/圆角/阴影保持不变；小气泡仍为标签行下方内联非遮罩区域，`max-height:min(42vh,360px)`、`overflow-y:auto`，关闭/焦点行为不变。正常面板滚动保持沿用 r19.15 客户端实现，r19.16 修正 DOM 夹具/时序并新增真实 Chromium `scroll-evidence.json` 证据。
- **输入属性与备份行身份**：`answer-every`/`incremental-every` 输入除属性外显式 `setAttribute("min"/"max"/"step")`，保留份数输入显式 `min`/`step` 属性；备份行新增 `data-file`/`data-name` 用于精确行身份，不改变 UI 行为。
- **P0 完整界面链与失败根因**：r19.15 记录 DOM **66/77**（11 失败）与真实 Chromium **1/3**（2 失败）。r19.16 将 11 项 DOM 失败逐项归为产品侧（深色统一小气泡、阈值输入 min/max/step 属性、备份行 data-file/data-name）与测试夹具/期望侧（假 DOM 支持后代/子代选择器、固定 sleep 改 waitFor、按 data-file 精确匹配行、部分删除正则、深色样式期望）；正常面板滚动保持由 DOM 契约与真实 Chromium 证据确认（客户端实现沿用 r19.15）。2 项真实 Chromium 失败根因为测试期望色（白）与统一后的深色不一致，以及真实 Chromium 合成夹具的 `/delete`/`/disable`/`/inspect`/`/settings` 路径不匹配（非产品 P0 逻辑缺陷）。测试断言未删除、未跳过、未放宽（深色期望由白改深）。
- **删除路由端到端测试**：新增 `test/node/r19.16-delete-route.test.mjs`（2 项），使用真实 `apply(ctx)` 路由与临时 `DSH_HOME`：`POST /dshm-boot-rescue/backup/api/delete` 确认/路径校验、手动备份删除任务（ZIP＋`.sha256` 旁文件＋状态清理）、`BACKUP_DELETE_PARTIAL` 旁文件残留、回答事件生成全量＋增量链、被引用父包 `BACKUP_IN_USE_BY_CHAIN`＋dependents、先删增量再删全量。测试同时核对真实 `/state` 列表中的 `subtype`、`incremental.chainId`、`baselineFile`、`parentFile` 与 `kindSource`/`formatVersion` 诊断信息。
- **真实 `/state` 元数据与删除任务残留字段修复（端到端测试发现）**：① `lib/backup-service.js` 的 `readBackupManifestMeta` 使用 `readZipEntry` 读取 `manifest.json`，但此前未从 `./zip.js` 导入 `readZipEntry`，导致真实 `/state` 备份列表元数据读取失败并回退为 `kindSource:"filename-only"`、`incremental:null`/`formatVersion:null`（真实备份的链信息/子类型被隐藏）；r19.16 补上 `import { readZipEntry } from "./zip.js";`，真实列表恢复 manifest 派生的 `kind`/`formatVersion`/`subtype`/`incremental`（`chainId`/`index`/`baselineFile`/`parentFile`/本地/继承/墓碑计数）。② `buildJobError` 的 `Error` 分支此前只复制 `dependents`/`file`，丢失 `fileDeleted`/`sidecarDeleted`/`residual`，删除任务部分失败时 `job.error` 无法展示残留；r19.16 将三者复制进 `job.error`（与普通对象分支一致），`BACKUP_DELETE_PARTIAL` 的 `fileDeleted:true`/`sidecarDeleted:false`/`residual` 可持久化并展示。两处均由 r19.16 静态检查与 `r19.16-delete-route.test.mjs` 端到端覆盖；**不修改备份格式或删除/安全语义**。
- **版本/身份**：`package.json` 1.6.1，`cordis.patch.yml` v1.6.1，`lib/index.js`/`lib/rescue.js`/`lib/backup-service.js` 头 v1.6.1；`lib/index.js` 运行状态为 r19.16 候选（仅缺陷修复，已跑 Node/DOM/真实 Chromium 回归）。
- **未执行/未通过（不宣称通过）**：r19.16 外部独立审验未执行；真实 DSHM／ArkWeb／HarmonyOS 真机验收未执行；r19.16 的 Node/DOM/真实 Chromium/Python/静态检查实际结果以交付根目录 r19.16 修复说明与 `test-results/` 日志为准（本节不预填未经本轮执行确认的数字）。**r19.16 外部独立审验尚未执行，r19.16 真机验收尚未执行。**

### 修订方本机自测（r19.16 本轮）

<!-- LEAD:FINAL-RESULTS -->

- **Node 全套（`test/node/*.test.mjs`，32 文件）**：**254/254 通过**（0 失败、0 跳过、0 取消，退出码 0；同一命令参数 `env -u NODE_OPTIONS TMPDIR=/tmp node --test --experimental-test-isolation=none --test-concurrency=1 --test-force-exit`）。受沙箱长跑重置影响，本轮按批顺序执行并保存逐批日志：`node-part1.log`（16：必需定向 14/14＋新增 `r19.16-delete-route` 2/2）、`node-auto-backup-settings.log`（27）、`node-part2a.log`（29）、`node-part2b.log`（23）、`node-part2c.log`（13）、`node-part2d.log`（13）、`node-part3.log`（48）、`node-part4.log`（85），合并记录 `test-results/logs/node-full.log`。必需定向：`r19.15-rescue-p0-and-perf` **3/3**、`r19.15-answer-counting` **5/5**、`r19.15-incremental-chain` **6/6**；既有套件含 `auto-backup-settings` 27/27、`r19.8-health-cleanup-settings` 12/12、`baseline-trigger` 17/17、`restore-cross-version` 12/12、`security` 6/6、`backup-capacity` 5/5、`backup-format` 4/4、`backup-paths` 3/3、`backup-roundtrip` 2/2 等全部通过。批跑期间 `auto-backup-settings` 第 3 项曾在 VM 卡顿窗口因 30s 等待超时失败（job 处于 done 收尾中）；单独重跑 **27/27** 通过，已作为环境抖动观察项记录在修复说明。
- **DOM 契约（`test/browser/security-center.dom.test.mjs`）**：**77/77 通过**（0 失败、0 跳过，退出码 0；175,876 ms；日志 `test-results/logs/dom-contract.log`）。r19.15 的 11 项失败全部修复并逐项归类为产品修复（深色统一小气泡、阈值输入 `min/max/step` 属性、备份行 `data-file`/`data-name`）与测试夹具/期望修正（假 DOM 支持后代/子代选择器、固定 sleep 改 `waitFor`、按 `data-file` 精确匹配行、部分删除正则、深色期望）；测试数保持 77、无删除/跳过/放宽安全断言。
- **真实 Chromium（桌面自动化）**：`r19.15-ui.chromium.test.mjs` **3/3 通过**（0 跳过，退出码 0；日志 `test-results/logs/chromium-r19.15.log`）；`r19.11-ui.chromium.test.mjs` **1/1 通过**（`chromium-r19.11.log`）；`r19.9-ui`/`r19.10-ui`/`dom-mount` 本轮未在最终代码上执行（r19.14 历史数字不写成 r19.16 结果）。真实 Chromium 实测：气泡卡片计算样式 `background rgb(29, 35, 43)`、`color rgb(243, 246, 250)`、标题 `rgb(255, 255, 255)`、字体族与入口/启动器一致；`auto-backup-bubble.png`、`preview-bubble-closed.png`、`scroll-preserved.png`、`delete-row-removed.png`、`emergency-disable-after-backup.png` 等 8 张截图见 `test/browser/artifacts/r19.15/` 与 `test-results/screenshots/r19.15/`；正常面板滚动证据 `scroll-evidence.json`（`test-results/logs/chromium-scroll-evidence.json`）：刷新/开气泡/内部点击 `body 240→240`、关闭气泡 `240→240`、保存设置 `150→150`（气泡内部 `40→40`）、关闭后 `150→150`、删除后 `150→150`；面板为固定覆盖层，`page` 恒为 0。P0 完整界面链（壳层→`/state?view=rescue`→真实诊断阶段→紧急备份→job 终态→权威快路径刷新→选择→停用成功回读 SHA，无重载/导航）在真实 Chromium 用例 2 通过。
- **Python / 结构检查（最终字节）**：`python3 test/python/run_all.py` → **run=147, failures=0, errors=0, skipped=2**（exit 0；日志 `test-results/logs/python-run-all.log`）；`node tools/check.mjs` → **206 pass / 0 fail**（exit 0；`check-mjs.log`）；`python3 tools/check_static.py` → **PASS=157 / FAIL=0 / SKIP=1**（exit 0，esprima 不可用；`check-static.log`）。
- **`npm pack`**：生成 `dshm-boot-rescue-1.6.1.tgz`（17 个文件），与产品 ZIP 的 17 个文件逐字节一致（核对结果见修复说明）。
- **未执行/未取得结果**：真实 Chromium `dom-mount` 全量（含 60,000 条目长任务/真实生产链）、`r19.9`/`r19.10` 在最终 client 上重跑、真实 DSHM／ArkWeb／HarmonyOS 真机验收、r19.16 外部独立审验。**下方 r19.15 自测数字（Node 252/252、DOM 66/77、Chromium 1/3、Python 136/0/0/2）属于 r19.15 历史，不是 r19.16 本轮结果。**

### r19.15 修订说明（历史，修订方本机，尚未外部独立审验）

- **范围**：本轮只做 r19.15 的备份格式 v2/增量链、回答计数阈值、救援性能与界面调整，不重写 r19.11–r19.14 已通过的嵌套启用来源/上游补丁合成/最终复验回滚、SemVer 边界、标题缓存、插件 payload/风险令牌/跨版本确认等实现；既有安全断言保留，不删除或放宽。
- **备份格式 v2 与增量链**：`BACKUP_FORMAT_VERSION=2`，`subtype` 为 `full`/`incremental`；v1 全量备份继续可列出、校验、预览与恢复；只有自动健康基线允许增量；增量文件名 `dshm-backup-baseline-inc-YYYYMMDD-HHMMSS-xxxxxxxx.zip`；manifest 新增 `incremental` 元数据（`chainId`/`index`/`isFullBaseline`/`baselineFile`/`baselineSha256`/`parentFile`/`parentSha256`/`localEntries`/`tombstones`/`logicalFiles`/`storage`），`contents` 保持完整逻辑状态并与 `logicalFiles`、墓碑规则交叉校验；增量 ZIP 只写本地变化文件、registry、插件清单与 manifest；无有效变化返回 `BACKUP_NO_CHANGES`。自动基线按 `incrementalEvery` 生成“全量 + 至多 N-1 个增量”；父链缺失/篡改/不健康/超容量/格式未知时静默回退新全量基线（新 `chainId`）。
- **链校验、恢复、清理与删除**：新增 `verifyBackupChain`、`materializeChainSnapshot`、`findChainDependents`、`deleteBackup`、`chainFingerprintOf`、`readManifestMetaOnly`、`resolveAutoIncrementalPlan`；`readBackupHealth` 链感知。增量恢复先校验整链，在 staging 重建独立全量临时快照后复用既有预览/确认/跨版本/风险令牌/执行前复核/回滚流程，墓碑不复活，链断裂/篡改/重建不一致在写入目标前拒绝；临时目录一律清理。清理按 `chainId` 分组、按可独立恢复快照点保留、整链保留、反向依赖顺序删除并懒校验/缓存（`newBackup`、`healthCache`）；删除校验引用（`BACKUP_IN_USE_BY_CHAIN`）、只删当前目录严格命名普通文件、先 ZIP 后旁文件并确认（`BACKUP_DELETE_PARTIAL` 如实报告部分完成）。
- **自动备份计数与设置**：新增 `autoBackup.answerEvery`（1–20，默认 3）与 `autoBackup.incrementalEvery`（1–20，默认 5）；旧设置缺失字段按 3/5 加载并保留旧开关/清理/保留份数；`PUT` 缺省沿用当前值；`answerCount`/`answerSeen` 持久化，只累计可追溯身份的 `turn/end completed` 事件并按 `session + 最大事件序号` 去重；达到阈值才触发，成功后扣除本次已累计应答数，失败保留计数与待补备标记；启动补备延迟 15 秒、必须同时满足结构化待补备标记 + 达到阈值 + 未备份变化，不绕过阈值、不因纯时间变化触发；启动失败扫描延迟 25 秒。
- **救援性能与失败页 P0**：新增 `GET /state?view=rescue`（或 `?fast=1`）快路径（轻量备份状态、缓存/后台刷新已安装插件扫描、真实时延，不扫描备份列表/不重新校验 ZIP）、`GET /diagnostics` 真实三阶段懒诊断（`installed-plugin-scan`/`boot-graph`/`risk-evidence`，真实 `state/elapsedMs/detail/error`，无假进度）、`GET /backup/api/state?jobOnly=1` 轻量任务状态、启动图分析按 HTML SHA 缓存 60 秒；`startJob` 在完成/失败/异常路径释放写入门禁与任务槽。前端失败页先渲染诚实壳层再异步填充；终态轮询后拉取权威快速状态并保留选择/过滤/状态文案；正常面板刷新失败保留上次数据而非清空；`taskBusy` 只认提交中或 Host 真实运行中的 job。
- **界面**：小气泡改为标签行下方内联可展开区域（与其他气泡同风格、非遮罩、不锁滚动、重绘保持内部滚动）；四类后缀与 A/B/C 清理说明只在备份/恢复标签页展示一次（小气泡不再重复）；正常态不再提供紧急备份入口（仅紧急救援界面/失败页提供）；备份列表显示全量/增量标签与链信息、快照点保留说明，新增单文件删除按钮及真实任务/错误/部分完成处理；自动备份设置新增两个阈值输入与回答/链进度；重绘/操作/轮询保持面板、列表、小气泡与宿主页面滚动位置（仅真正切换视图时回顶）；帮助/状态文案同步增量链、删除与计数说明。
- **版本/身份**：`package.json` 1.6.0，`cordis.patch.yml` v1.6.0，`lib/index.js`/`lib/rescue.js` 头 v1.6.0/r19.15。
- **未执行/未通过（不宣称通过）**：r19.15 外部独立审验未执行；真实 DSHM／ArkWeb／HarmonyOS 真机验收未执行；桌面 Node/Chromium 与 Python/静态检查的实际结果、通过/失败/跳过项以交付根目录的 **r19.15 修复说明** 与 `test-results/` 日志为准（本节不预填未经本轮执行确认的数字）。

### 修订方本机自测（r19.15 历史，非 r19.16 本轮结果）

> 以下为 r19.15 历史结果，不得写成 r19.16 结果。

<!-- LEAD:FINAL-RESULTS -->

- **Node 全套（`test/node/*.test.mjs`，30 套件）**：**252/252 通过**，0 失败、0 跳过、0 取消，退出码 0（`env -u NODE_OPTIONS TMPDIR=/tmp node --test --experimental-test-isolation=none --test-concurrency=1 --test-force-exit test/node/*.test.mjs`）。r19.15 新增：`r19.15-answer-counting` **5/5**、`r19.15-incremental-chain` **6/6**、`r19.15-rescue-p0-and-perf` **3/3**；适配后：`auto-backup-settings` **27/27**、`r19.8-health-cleanup-settings` **12/12**、`baseline-trigger` **17/17**、`backup-capacity` **5/5**、`restore-cross-version` **12/12**、`security` **6/6**；其余既有套件随全套一并通过。日志：`test-results/logs/node-full.log`（另有各套件单独日志）。
- **DOM 契约（`test/browser/security-center.dom.test.mjs`）**：**66/77 通过、11 失败**（退出码 1）。失败为 tests-dom 本轮新增的 10 项 r19.15 供应用例与 1 项改写的 r19.14 图例用例（编写后未先跑通，断言/夹具与当前实现存在偏差）；未通过项不宣称通过，列为下一轮定位项。日志：`test-results/logs/dom-contract.log`。
- **真实 Chromium（桌面自动化）**：`r19.11-ui.chromium.test.mjs` **1/1 通过**（最终 client.js）；`r19.15-ui.chromium.test.mjs` **1/3 通过、2 失败**（用例 1：气泡计算样式与测试预期色不一致；用例 2：一处断言失败待定位；已生成 3 张截图）；`r19.9-ui`/`r19.10-ui`/`dom-mount` 本轮**未在最终代码上执行**（r19.9/r19.10/r19.11 与 dom-mount 分批在 r19.14 的历史通过数不得写成 r19.15 结果；r19.9 的 r19.14 小气泡图例断言已按 r19.15 语义更新但未执行）。日志：`test-results/logs/chromium-r19.11.log`、`chromium-r19.15.log`；截图：`test-results/screenshots/r19.15/`（`backup-kind-guide.png`、`incremental-backup-list.png`、`diagnosis-running.png`）。
- **Python / 结构检查（docs-version 在最终小修前一轮执行）**：`python3 test/python/run_all.py` **run=136, failures=0, errors=0, skipped=2**（exit 0）；`node tools/check.mjs` **199 pass / 0 fail**（exit 0）；`python3 tools/check_static.py` **PASS=147 / FAIL=0 / SKIP=1**（exit 0，esprima 不可用）。其后 lib 仅做旧待补备计数推断修复与设置保存关闭清理等小修，三项未再重跑，列为待复核。
- **`npm pack`**：生成 `dshm-boot-rescue-1.6.0.tgz`（17 个文件），与产品 ZIP 的 17 个文件逐字节一致（核对见修复说明）。
- **未执行/未取得结果**：真实 Chromium `dom-mount` 全量（含 60,000 条目长任务/真实生产链）、r19.9/r19.10 在最终 client 上重跑、真实 DSHM／ArkWeb／HarmonyOS 真机验收、r19.15 外部独立审验。

> r19.15 实际结果见交付根目录 r19.15 修复说明 / `test-results/` 日志（Node 全套、DOM 契约、真实 Chromium 定向/全量、Python、`check.mjs`、`check_static.py`、`npm pack`）。**以上数字属于 r19.15 历史，不得写成 r19.16 结果。** 未取得结果或未执行的项不得写成通过；真实 Chromium `dom-mount` 全量、60,000 条目长任务与真实生产链、真机验收若未执行，均不宣称通过。
>
> 修订方本机环境：Node v22.23.5（Alpine/musl，`env -u NODE_OPTIONS`）、Python 3.12.14、npm 9.15.9；真实 Chromium 定向结果与截图（如有）见 `test-results/` 与 `test/browser/artifacts/r19.15/`。

### r19.13 修订说明（修订方本机，尚未外部独立审验）

- **缺陷**：真实 Chromium `dom-mount` 用例 `normal panel: summary, no rescue area, manual backup and bubble settings` 在气泡入口打开“使用说明”时，断言 `/紧急备份不等于健康基线/` 失败；原因是 `renderCompactHelp()` 精简说明缺少该警示，而 `renderFullHelp()` 已包含。
- **修复**：仅在 `lib/client.js` 的 `renderCompactHelp()` 精简步骤列表中新增独立条目“紧急备份不等于健康基线。”，位于“紧急备份”步骤之后；该文本由气泡入口真实 DOM 渲染。`renderFullHelp()` 现有普通版与紧急救援版警示保持不变（两版“重要提醒”均保留“紧急备份不等于健康基线。”；紧急版“怎么做紧急备份”仍保留“紧急备份包含明文内容，不会标记为健康基线。”），紧急救援说明未被削弱。
- **最小差异**：SemVer（r19.12 安全整数边界/MAX_LENGTH/预发布极端行为/插件风险分类）、r19.11 嵌套启用来源/上游 applyPatches 合成/最终复验回滚、恢复/回滚、自动备份与清理、标题缓存、插件 payload/风险令牌/跨版本文案均未改动；`lib/client.js` 仅新增该精简说明条目；DOM 契约测试 r19.7 用例补充 compact 与 full 两处警示断言（不删除、不放宽原断言）；版本/身份/文档同步 1.4.4/r19.13。
- **真实 Chromium 复验**：见下方“修订方本机自测”与交付说明（实际运行环境、通过/失败/SKIP 逐项列出；不将 SKIP、失败或环境受限项写成通过）。

### r19.12 修订说明（修订方本机，尚未外部独立审验）

- **仅 SemVer 安全整数边界修复**：本轮只修改 SemVer 数值边界，不新增功能、不重写 r19.11 的嵌套启用来源/上游 `applyPatches` 合成/最终复验回滚实现，也不改变自动备份、清理、标题缓存、插件 payload、风险证据、界面与跨版本契约。
- **版本 / 范围核心字段**：`parseSemverVersion()` 与 `parseSemverPartial()` 使用同一 `parseSemverCoreNumber()` 契约：major/minor/patch 必须是非负整数且 `Number.isSafeInteger(value)` 为真且 `<= 9007199254740991`；`9007199254740992.0.0`、更大主版本、超安全 minor/patch、`Infinity`/`NaN` 版本均不得当合法 SemVer，`evaluateSemverRange` 返回 `ok:false, compatible:false`，`versionSatisfies` 返回 false。`9007199254740991.0.0` 对 `*` 与上游 7.8.6 一致为 true。
- **范围展开 +1**：`^`、`~`、`~>`、x 范围、比较运算符和连字符范围中所有 major/minor/patch 加一均改用 `semverNextCoreNumber()`；9007199254740991 再 +1 非法，不生成 Infinity/超安全比较边界。例：`^9007199254740991.0.0`、`~9007199254740991`、`9007199254740991.x`、`9007199254740991.0.0 - 9007199254740991.0.9007199254740991` 为非法范围（`ok:false`）；`~9007199254740991.0.0`、`~9007199254740991.0.9007199254740991`、`9007199254740991.0.x`、`9007199254740991.0.0 - 9007199254740991.0.0` 与上游一致为合法范围（当前版本不满足时为 `ok:true, compatible:false`）。
- **用户明确案例**：`engines.dsh=<=999999999999999999999.0.0` 时 `versionSatisfies("0.3.0-rc.2", range)` 为 false，预览 `riskyCount` 包含该插件且类别为 `engine-metadata-invalid`；`>=9007199254740991.0.0`、`~9007199254740991.0.0`、精确 `9007199254740991.0.0` 等合法但当前不满足的范围进入 `engine-incompatible`；正常插件、`*`、`<=9007199254740991.0.0` 与 `workspace:^` peer 不被误报。
- **既有规则保留**：`engines.dsh` 优先、`@deepseek-ai/dsh`/`@deepseek-ai/dsh-*` peers、仅 peer 支持 `workspace:^/~/*`、`includePrerelease:true` 不变；单独 `^`/`~`/`~>` 仍非法；空 `||` 分支仍按上游解析为 `*`；任一非空分支非法仍整体非法；`^0.0.2`、`1.2.x`、`24.x`、复合 AND、`||`、连字符、预发布下界、build metadata 行为不回退。
- **预发布数字标识极端行为**：保持 r19.11 的实现与上游 7.8.6 一致，不把“核心字段安全整数”规则误套到预发布数字标识；例如 `1.0.0-9007199254740992` 与 `1.0.0-9007199254740993` 按上游 Number 舍入比较相等，`1.0.0-9007199254740990` 与 `...991` 按数值有序。同时按上游 7.8.6 差分补齐 `MAX_LENGTH=256` 长度边界：直接版本（trim 前）超 256 字符、完整比较器（含 `^`/`~`/`~>`/`>=`/连字符完整端点）的版本部分超 256 字符均非法；Range 解析前剥离 build metadata；x 范围後附 prerelease 的行为保持 r19.11 既有契约不变。测试直接与 7.8.6 差分确认。
- **与 r19.11 差分的范围**：新增 `test/node/r19.12-semver-safe-integer.test.mjs`（4 项）：版本边界、范围/递增边界、扩展差分矩阵（53 版本 × 167 范围 = **8851 组合**，含旧 3024 组合与数值边界/预发布极端标识）以及插件风险集成；保留并复跑 r19.11 9 项、r19.10 9 项、r19.9 10 项、r19.8 12 项 Node 回归与 DOM 契约。完整 Node/Chromium 测试源码随 `full-audit/` 交付（并另附测试源码 ZIP，便于独立复核）。
- **Chromium**：保留 r19.9 3 项、r19.10 5 项、r19.11 1 项真实 Chromium 测试源码；本机仍无 `CHROMIUM_BIN`，实际执行全部 SKIP、未生成截图、未宣称通过。**真实 Chromium、Node 24 与真机验收均未执行。**

### r19.11 修订说明（修订方本机，尚未外部独立审验）

- **嵌套启用来源**：不再只模拟顶层与 insert 直接子项。解析器按上游 YAML/patch 结构递归读取 `insert`、`config` 任意嵌套与预设 `config.plugins`；从目标 profile 的 `dsh.profile.bundles` 依次加载 bundle patch（`dsh.bundle.patch`，缺失/不可读按 loader 跳过该 bundle；bundle 结构非法或可读 patch 无法解析时 fail closed），再叠加 `profile/cordis.patch.yml`、`.dshm-plugin-rows.yml`（下一次组合语义）与 `$DSH_HOME/cordis.patch.yml`。模拟上游 `applyPatches` 的 mount/insert/override：`group:true` 的 `config` 子行、非 group 预设的 `config.plugins` 子行都会递归进入有效树；覆盖 `group:true` 的 `config` 会先移除旧子行再挂载新子行；向既有 group insert 会追加子行；`disabled` 覆盖、`name` 不匹配跳过、同 id 后写 last-wins 均按上游语义处理。已被 config 替换移除的旧子行与后续对旧 id 的 override 不再误伤；无关嵌套、注释、`disabled:true` 不误伤；动态 `disabled`/`config`/`group`、损坏文件或无法证明最终状态时 fail closed。预览、执行前与最终复验共用同一分析器。
- **最终复验与回滚**：恢复过程中（最终复验前）外部写入嵌套启用 rows/profile patch 时，最终复验按 `RESTORE_VERIFY_FAILED` 拒绝并走既有回滚；插件文件、profile/package.json、会话/标题缓存、workspace.json、staging 均恢复/清理，而外部 rows/patch 字节保持原样，不由回滚擅自删除或改写。
- **SemVer 7.8.6**：单独 `^`、`~`、`~>`（含仅尾部空格）按上游 7.8.6 判为无效范围/元数据风险，不再当作通配；`||`、`1.2.3 ||`、`|| 1.2.3` 按上游解析为 `*`（合法且当前版本满足），`1.2.3 || bad`、`bad ||`、`|| bad`、`|||` 仍整体无效；保留 `^0.0.x`、`~` 下界预发布、build 忽略、连字符范围等行为。测试直接以精确 vendored node-semver 7.8.6 对 36 个版本 × 84 个范围（3024 组合）做差分。
- **Chromium 断言**：修正 r19.10 真实 Chromium 冲突用例过窄的文案正则，覆盖“当前预览不允许恢复”，同时保留冲突文本、禁用恢复按钮与零 POST/ Host 拒绝断言；新增 r19.11 嵌套 group/config.plugins 冲突预览用例（截图前 scrollIntoView + 可见性断言）。本机仍无 `CHROMIUM_BIN`，真实 Chromium 测试全部 SKIP、未生成真实截图，不宣称通过。
- **测试**：新增 `test/node/r19.11-nested-enable-semver.test.mjs`（9 项：嵌套 group、嵌套预设 config.plugins、多层/替换/insert/disabled/name mismatch/last-wins/动态 disabled、旧子行移除与合法配置不误伤、真实上游 core bundle patch fixtures、既有 bundle group/preset、预览后修改 bundle、风险插件 + 正确 riskToken、最终复验前注入与完整回滚且外部变更保留、SemVer 7.8.6 差分与风险分类）；新增 `test/browser/r19.11-ui.chromium.test.mjs`；保留并复跑 r19.10 9 项、r19.9 10 项、r19.8 12 项 Node 回归与 DOM 契约。**真实 Chromium、Node 24 与真机验收均未执行。**

### r19.10 修订说明（修订方本机，尚未外部独立审验）

- **启用行冲突**：预览与执行前都检查目标全部实际启用来源：`profile/package.json` 的 `dsh.profile.bundles`、`.dshm-plugin-rows.yml` 按 rows/patch 语义解析后的有效启用项（含 `insert` 嵌套条目、`disabled` 覆盖、last-wins）、`profile/cordis.patch.yml` 与 `$DSH_HOME/cordis.patch.yml`。任何可能启用待恢复包（顶层插件、依赖包或其 patch 行 id/name）的有效配置都按冲突拒绝，要求先清理并重新预览；不删除用户既有配置。无关插件、注释、`disabled:true`、移除行不误判；rows 文件损坏/无法解析/未知字段流式括号不闭合时 fail closed。
- **默认关闭复验**：保留“只登记 dependencies/node_modules、不加入 bundles、不新增启用行”；`allRestoredPluginsDefaultOff` 在预览中为 `false` 且 `defaultOffPlanned:true`（不硬编码），只有恢复后最终路径回读 + 目标 bundles/rows/profile patch/home patch 有效启用状态复验全部通过才为 `true`；任何失败抛错并走既有完整回滚。`installedPackages[].enabled` 与结果页“已默认关闭”文案基于同一实际检查；风险插件同样受启用行约束，不能借风险确认绕过默认关闭。
- **预览指纹绑定**：`targetFingerprint` 新增 profile/package.json、rows、profile/home patch 的存在/可读/SHA-256，以及当前救援插件文件集/package.json 身份/bundles 启用状态与 DSH 核心身份。预览后移除救援插件 bundle、修改无关字段/格式、修改 rows、新增同名依赖/bundle/安装路径均在 staging 解压/目录创建/目标写入前拒绝（`RESTORE_PREVIEW_STALE`）。恢复后再次核对救援插件文件/身份/启用状态、核心组件、rows/patches 与 profile 既有字段/依赖未被改动；旧备份不会覆盖救援插件或核心。
- **SemVer 兼容**：不再用旧的简化 `versionSatisfies()`；新增与上游 node-semver `semver.satisfies(runtimeVersion, range, {includePrerelease:true})` 对齐的自有实现：精确/比较运算符、`^`（含 `^0.0.x` 上限）、`~`/`~>`、x/X/* 与部分版本、空格 AND、`||`、连字符范围、预发布版本/范围。`engines.dsh` 存在时只按它判断；否则按上游检查 `@deepseek-ai/dsh` 与 `@deepseek-ai/dsh-*` peerDependencies（仅 peer 支持 `workspace:^`/`workspace:~`/`workspace:*` 指当前运行时）。无效/空范围、无法解析的版本、非字符串声明与未知运行时按 `engine-metadata-invalid` 进入风险；合法范围不满足按 `engine-incompatible`；正常无要求插件不进入风险列表。
- **跨版本文案**：`CROSS_VERSION_RISK_ITEMS` 的 `no-plugin-restore` 更名 `plugin-restore-limits`，删除“本工具不恢复插件程序”错误陈述；Host 与客户端兜底统一为“仅当备份内含实际插件 payload 且校验可用时才恢复用户插件安装文件，且所有恢复插件默认关闭；旧备份只有清单时不安装；插件外部配置与凭据不恢复；恢复成功不代表插件兼容性或安全验收通过”。同步更新 `restore.js` 顶部注释、README/DESIGN/MIGRATION 与 DOM/Chromium 测试。
- **测试**：新增 `test/node/r19.10-plugin-default-off-preview.test.mjs`（启用行/insert/profile patch 冲突、损坏 rows、预览指纹失效、新增依赖/bundle/路径、正常保留救援与核心、SemVer 对齐及引擎风险、跨版本文案）与 DOM 文案测试；新增 `test/browser/r19.10-ui.chromium.test.mjs`（含截图滚动/可见性断言与冲突/跨版本预览），并修正 r19.9 Chromium 截图时序。**本机仍无 Node 24 与 CHROMIUM_BIN：真实 Chromium 测试全部 SKIP、未生成真实截图，Node 24 未执行；真实 DSHM/ArkWeb/真机未验证。**

### r19.9 修订说明（修订方本机，尚未外部独立审验）

- 会话标题：只读核对当前核心 0.3.0-rc.2+dshm.40 源码，标题唯一权威来源是会话日志 `session/title` 事件（last-wins），侧边栏冷列表依赖 `session_projcache` 持久投影缓存（`$DSH_HOME/storages/session_projcache/sessions/<id>.json`，`{version:7, record:{identity,rows:{title:{ver:1,seq,val}}}}`）；恢复事务内按上游规则重建标题缓存并回读复验，失败回滚不留下半套索引；真正无标题保持上游“未命名”，不伪造；
- 用户插件恢复：新备份收集 profile/node_modules 用户插件及其平铺依赖的实际文件（排除 @deepseek-ai/* 与当前救援插件），写入 `contents.pluginPayloads` 并进入 expectedPayloadHashes/完整校验/恢复预览绑定/最终复验；恢复只登记 dependencies 与 node_modules，不加入 `dsh.profile.bundles`、不新增启用行，冷重启前即默认关闭；旧备份无 payload 时明确显示“缺少插件文件，未恢复安装”；
- 风险插件：按明确证据识别加载失败（loader fiber.state=3、既有 Host 失败扫描/救援异常）、payload 不可用/异常、版本/平台/Node/DSH 不兼容、重复行 id、依赖缺失；预览最显著位置显示红色高危横幅和完整证据/建议；无证据插件不列入；存在风险时需独立 `confirmRiskyPlugins:true` 与绑定预览/风险/backup SHA 的 `riskToken`，Host 在路由与执行前重新核对，确认失效重新预览；恢复完成页继续保留风险列表，不自动卸载/删除/启用；
- 修正上一轮两份测试：`r19.9-ui.chromium.test.mjs` 在 C 未确认错误后重新选择 C、触发 change、重填份数并断言确认框实际可见；持续写入 Node 夹具初始追加次数可配置（默认 20 次）并加单测超时与 finally 清理；
- 版本升级为 1.4.0，`npm pack` 包名为 `dshm-boot-rescue-1.4.0.tgz`；新增 Node/DOM 回归与真实 Chromium 测试源码（本机无 Chromium/Node 24，未执行真实 Chromium、未生成截图，详见交付说明）。

### r19.8 修订说明（修订方本机，尚未外部独立审验）

- 阻断缺陷一：会话读取/解析失败、`strictErrors`、`absent`、零会话、torn、持续写入稳定快照失败统一进入健康判定；`requireHealthy:true` 在发布与清理前拒绝；手动诊断包若省略异常会话写入 `manifest.health.healthy=false`，清理/启动安全判定不得视为健康；
- 阻断缺陷二：`readBackupHealth()` 改为真实完整 ZIP 校验（ZIP 结构、必需/未预期条目、manifest 与实际内容一致、会话/附件/工作区 registry/工作区文件 payload SHA-256、plugin-inventory 一致性、整包 SHA-256 与 `.sha256` 旁文件）；清理前必须至少保留一份真实完整校验通过的健康备份，否则暂停清理；
- 阻断缺陷三：移除保存设置后对当前运行周期 `scheduleStartupCatchup()` 的调用；保存设置/修改开关/范围/份数不启动备份也不删除旧备份，待补备标记保留到下一次真实启动；
- 阻断缺陷四：设置保存开始即进入串行窗口（提升 epoch/清旧回调/`settingsSavingCount`），设置队列与任务启动使用一致 epoch；保存期间新回答事件合并暂存，保存完成后按新设置最多补一份；任务运行中继续 409；
- 前端：保存成功后以 Host 权威状态与提交目标一致为成功依据；主动关闭显示“设置已保存，自动备份已关闭”；两处任务卡片样式均补充 `.dbk-job-meta`（11px/1.5、常规字重、弱化颜色、任意换行、text-size-adjust）；
- 版本升级为 1.3.1，`npm pack` 包名为 `dshm-boot-rescue-1.3.1.tgz`；新增 Node 回归、DOM 回归与真实 Chromium 测试源码（`test/browser/r19.8-ui.chromium.test.mjs`）；Node 24、真实 Chromium 与真机验收边界见交付报告，未执行项均未宣称通过。

### r19.7 修订说明（修订方本机，尚未外部独立审验）

- 保留 r19.6 的空 marker id 异常、同 id 异常块、保护 id 重复、`/disable` 409 `rescue-marker-anomaly` 与 rows 字节不变修复；
- 新增自动备份两触发来源、下次启动补备、独立 `backup-settings.json` 与新安装默认开启/旧配置明确关闭迁移、
  A/B/C 清理矩阵、最后健康备份保护、未识别 ZIP 与旁文件残留、任务运行中 409、损坏设置 fail closed、
  旧回调失效以及不取消模型生成测试；
- 版本升级为 1.3.0，`npm pack` 包名为 `dshm-boot-rescue-1.3.0.tgz`；
- r19.7 结果仅有修订方本机（Node 22.23.5、Python 3.12.14）；**未执行 Node 24、真实 Chromium、
  外部独立桌面审验或真实 DSHM/ArkWeb/HarmonyOS 真机验收**；回答完成事件依据为已安装 DSH 核心
  `session/event` + `turn/end (reason.kind=completed)` 源码，不等同于真机验收。

### r19.6 修订说明（修订方本机，尚未外部独立审验）

- 在 r19.5 基础上补齐异常边界：空 marker id、同 id 两个异常块、保护 id 重复均 fail closed；
  `buildCatalog()` 对重复 id 异常直接输出 `actionable=false`、`rescueMarkerState="anomaly"` 与原因；
- 修复客户端把空 id 异常过滤掉的问题：状态计数、只读提示与诊断不再丢失空 marker id 异常；
- `/disable` 对命中标记异常的 id 明确返回 409 `rescue-marker-anomaly`，不写入且文件字节不变；
- 新增 Node 4 项、DOM 1 项回归测试；r19.6 结果仅有修订方本机（Node 22.23.5），
  未执行外部独立桌面审验、真实 Chromium、Node 24 或真实 DSHM 真机验收。

### r19.4 外部独立审验发现（未通过）

- 外部独立审验发现：同一 id 同时存在严格 active/legacy 块与 id 不匹配、非法 `disabled`、
  额外字段或截断的重复标记时，原实现只统计严格块，导致部分 active 仍可被恢复，
  没有做到“该 id 全部 fail closed”；
- 因此 **r19.4 未通过外部独立审验**，不得写成 r19.4 已通过；
- r19.5 修复后，重复判断会扫描全部原始标记行，任何非空 id 重复都会移除该 id 的全部
  active/legacy，并保留异常位置与原因；新增测试和结果见下方本机自测；
- 该缺陷是 r19.5 的修复对象，不是 r19.3 历史结果，也不是真机结论。

### r19.3 外部独立桌面复核（历史，不是 r19.4/r19.5 复跑）

以下结果由外部独立桌面环境审验方提供，**不是修订方本轮重新执行的结果**，也不是
DSHM 本机或真机结果：

| 项目 | 结果 |
|---|---|
| Node 24 原有核心回归 | 135/135 |
| Host `/ui-prefs` 独立测试 | 8/8 |
| 新增真实 Chromium 独立场景 | 11 组全部通过 |
| 原有真实 Chromium 核心回归 | 21/21 |
| 60,000 条目长任务 | 通过 |
| 契约检查 `check.mjs` | 167 项通过 |
| 静态检查 `check_static.py` | 115 项通过，1 项原有环境跳过 |
| Python | 108 项，0 失败、0 错误，2 项原有跳过 |
| 原始 r19.3 制品 `npm pack` | 17 个发布文件，与当时上传 ZIP 逐字节一致 |

- 上述 Node 24、Chromium、60,000 条目长任务等**不是修订方本机结果**；
- 上述结果**不等于真实 DSHM／ArkWeb／HarmonyOS 真机验收**；
- r19.3 真机文件选择器、GIF、触摸操作、大图内存和透明图片呈现仍需设备复核；
- “与上传 ZIP 逐字节一致”是**原始 r19.3 制品的历史审验结果**。r19.5/r19.6 修改了运行代码与文档，
  新 ZIP 必然不同，必须按新 ZIP 重新计算 SHA-256 和重新核对发布清单，不能沿用该结论；
- 原始 r19.3 ZIP SHA-256：`be433ed28faaf1a07d19d64d8db25546b80afb84e699d1f568ff73d52494f64b`；
- 原始桌面结果不扩写为 stable、生产可用、跨核心版本冷启动兼容性或真机通过；
- **这些结果属于 r19.3，不能写成 r19.4 的救援标记状态修复已通过外部桌面审验。**

### 修订方本机自测（r19.14 历史，非 r19.15/r19.16 本轮结果）

以下为修订方本机、本轮实际执行结果，与上面的外部独立审验分开归因：

- **Node 全套 238/238**：Node **v22.23.5**（Alpine v3.23 musl 环境；`env -u NODE_OPTIONS` 启用 JIT；`TMPDIR="$PWD/.tmp-tests"`），`test/node/*.test.mjs` 共 238 项全部通过（0 失败、0 跳过、0 取消）；含 r19.14 新增：自动备份语义/空备份/待补备标记/恢复抑制 6 项、启动图故障证据与 pre-restore 4 项、失败页诊断与任务锁 3 项，及既有 r19.8–r19.12 全部回归；版本/身份断言为 1.5.0/r19.14。日志：`test-results/node-full.log`。
- **DOM 契约 60/60**（同一 Node 环境，`TMPDIR="$PWD/.tmp-tests"`）：新增小气泡开关/切标签关闭/五标签/状态与任务卡在主体外、四类后缀说明等断言；未删除/放宽原断言；日志：`test-results/dom-full.log`。
- **Python 115 项**：0 失败、0 错误、2 跳过（既有环境跳过）；`check_static.py` 结果 136 通过 / 0 失败 / 1 跳过（esprima 不可用）；日志：`test-results/python-tests.log`、`test-results/check-static.log`。
- **`check.mjs` 189 通过，0 失败**；日志：`test-results/check-mjs.log`。
- **真实 Chromium**：本机安装真实 **Chromium 149.0.7827.53**（Alpine v3.23 musl 构建，安装于临时 loop ext4 镜像；以 `--single-process --no-zygote --disable-gpu --disable-dev-shm-usage` 等在 chroot 中运行；测试由宿主 Node v22.23.5 执行，`TMPDIR=/tmp`）。结果：
  - **r19.9 4/4 通过（含 r19.14 自动备份小气泡/四类后缀说明/320px+20px 字体/截图）、r19.10 5/5 通过、r19.11 1/1 通过**；真实截图已生成并逐项核对可见性（小气泡、四类后缀说明、嵌套启用冲突、任务卡片、风险预览、恢复结果、跨版本文案；见 `full-audit/test/browser/artifacts/r19.14/` 与 `test-results/screenshots/r19.14/`）。
  - **dom-mount 全量未完成**：一次全量运行在长任务期间触发 UML 会话死亡（日志未落盘）；已分批单独实测 **17/36 项通过**：polling stops、r12 jobId、r12 poll 失败恢复、r13 timeout、r13 no-local 收养、r13 rescue/disable、r13 failure-page emergency、r14 timeout、r19.14 诊断/基线/小气泡、ui tabs 五标签与 320/360/400/480 宽度、ui task 任务卡位置、r17 跨版本预览/确认失效/同版本预览/恢复结果四支反馈、emergency UI 只读。其余 19 项（含 60k 长任务/真实生产链/launcher 拖拽与图片外观等）本轮未取得结果。因此**不得宣称真实 Chromium 全量复验通过**，也不得把未执行项写成通过。
- **`npm pack` 17 个发布文件**（`dshm-boot-rescue-1.5.0.tgz`）。

**未执行/未通过（不宣称通过）**：真实 Chromium dom-mount 全量未完成（UML 会话死亡；已单独实测 17/36 项通过，其余未取得结果）；真实 DSHM／ArkWeb／HarmonyOS 真机验收未执行；60,000 条目长任务与真实生产链本轮未在 Chromium 单独执行；外部独立桌面/真机结果不属于本轮。完整 Node 测试源码与 Chromium 测试源码随 `full-audit/`（及单独测试源码 ZIP）交付；真实 Chromium 截图保留在 `full-audit/test/browser/artifacts/r19.14/` 并复制到 `test-results/screenshots/r19.14/`。

### r17 历史验收（历史，不是 r19.3 结论）

- 用户于 **2026-12-04** 回报：r17 本次计划内其余手机和平板检验均已通过；
- 自动基线显式开启、间隔、轮换、配置损坏四项真机测试已按用户决定跳过；
- 因存在明确跳过项，**不宣称“完整真机验收全部执行”**；跳过项只有桌面行为测试覆盖，
  不具有 r17 真机验收证据；
- r17 曾于 2026-12-04 完成外部独立桌面复核（Node 24 135/135、Chromium 21/21、
  Python 108 项、`check.mjs` 167、`check_static.py` 115/1、`npm pack` 17）；
- **r17 的历史结果不得写成 r19.3 真机结果**，也不得把 r19.3 的外部桌面结果扩写为真机通过；
- 历史结果不扩写为 stable、生产可用、跨核心版本兼容性验收、非全新目标覆盖、自动恢复或
  崩溃后自动回滚能力；
- 上述桌面测试来自精简前的完整审核源码包；本仓库已精简，不包含完整测试套件与检查工具，
  不能通过克隆本仓库复跑这些测试。

## 使用

1. 安装后冷启动 DSHM；
2. 正常页从 DSHM 侧边栏“安全中心”或浮动气泡进入；两者打开同一套五标签页，气泡入口的“使用说明”是简洁版；
3. 先看“状态/诊断”标签，确认救援、备份服务、旧备份插件和当前任务状态；
4. 要留后路先做“立即备份”（全量 manual；需要确认）；紧急备份只在紧急救援状态/失败页提供（需要点两次确认）；备份会包含明文聊天和工作区内容，不会标记为健康基线；
5. 备份后先做只读“校验/预览”；恢复只对**全新实例**执行；
6. 同版本备份（`exact`）走常规恢复确认；跨版本备份（`core-mismatch`）会看到跨版本风险页：核对四项版本对照和 7 条风险，勾选“我已阅读并理解上述跨版本风险”，再点一次“再次点击确认恢复”；
7. 恢复完成或回滚未确认时必须立即冷重启；重启前不要新建会话、工作区或修改工作区文件；跨版本恢复后还要核对会话、工作区、附件和文件；
8. “备份/恢复”标签中的“最近一次恢复结果”摘要直接显示；文件路径、跳过清单和完整报告默认折叠，点“查看完整详情”展开，内容不会被截断；
9. 在“备份/恢复”标签旁的“自动备份”内联小气泡中管理自动备份与清理（小气泡不是第六个标签页，五标签结构保持不变；紧急救援状态只读）：新安装默认开启回答完成后备份和下次启动补备；可修改总开关、两个自动来源开关、`answerEvery`/`incrementalEvery` 阈值、清理范围 A/B/C 与各类型保留份数。切换到 C 时需勾选明确确认；保存后会重新读取 Host 权威状态；降低保留份数不会立即删除文件，只在下一次新备份成功后生效；
10. 启动失败时，只有 DSHM 已渲染可注入的失败页且本插件注入链仍可用，才显示“紧急救援状态”和自动展开的救援使用说明；不能仅凭 Host 进程存活推断入口存在。安全中心默认进入“救援”标签，可先紧急备份（备份/恢复标签），再停用疑似故障插件；救援写入后必须冷重启，并在重启后只读确认是否生效。
11. r19.15 起：自动备份默认每 3 次有效回答备份一次、每 5 个增量后回到新的全量基线；可在“自动备份”小气泡里修改 `answerEvery`/`incrementalEvery`（1–20）并查看回答计数与增量链进度。增量备份依赖同一条链上更早的全量基线与增量，保留份数按可独立恢复的快照点计算、整链保留；删除仍被后续增量引用的父包/中间增量会被 Host 拒绝；删除先删 ZIP 再删 `.sha256`，只删当前备份目录内严格命名的普通文件。正常态不提供紧急备份入口，紧急备份仅在紧急救援界面或失败页提供。
12. r19.16 仅做缺陷修复、不新增功能：自动备份小气泡统一为深色家族（背景 `#1d232b`、浅色文字），展开态入口保持深色不翻白；关闭按钮、点击面板其他区域、切换标签、打开恢复预览或关闭面板会关闭小气泡，点击气泡内部不关闭，关闭后焦点回到入口；正常面板滚动保持由 DOM 契约与真实 Chromium 证据复验；失败页 P0 完整链与删除路由行为未改。

## 自动备份与清理使用说明

### 默认行为与升级迁移

- **新安装（无历史设置）**：自动备份总开关、回答完成后备份、下次启动补备默认关闭（r19.17 起；r19.18 保持）；清理范围默认 B，自动基线保留 3 份、emergency 保留 2 份。已有 `config.json` 或用户明确保存过的开关/阈值保留。
- **r19.15 默认阈值**：`answerEvery=3`（每 3 次有效回答备份一次）、`incrementalEvery=5`（每 5 个增量后生成新的独立全量基线；`1` = 每次自动备份都是全量）。旧设置文件缺少这两个字段时按 3/5 加载，保留旧开关、清理范围与保留份数；界面或 `PUT` 修改阈值不会立即触发备份或删除旧文件，也不会清空已累计计数。
- **旧配置升级**：`$DSH_HOME/dshm-boot-rescue/config.json` 存在时读取旧 `baseline.enabled`、`keepBaseline`、`keepEmergency` 作为初始值，不自动改写该文件。已有明确关闭（`baseline.enabled:false`）的设置继续关闭，不会因新增默认值重新开启；旧配置未开启自动基线时也不会自动开启新触发来源。
- **保存位置**：首次在界面保存后，设置写入 `$DSH_HOME/dshm-boot-rescue/backup-settings.json`（独立 Host 私有文件，原子写、权限请求 0600、串行化写入），之后它是界面可见设置项的权威来源；不会写入 DSHM/profile 的 `config.json`，也不会修改救援 rows-only 边界。
- **配置损坏 / 用户关闭 / 配置缺失是三种不同状态**：配置文件缺失按新安装或旧默认规则初始化；`config.json` 或 `backup-settings.json` 损坏时自动备份、自动清理与自动异常抢备暂停，界面显示原因，手动备份与手动紧急备份仍可用；用户明确关闭时持久保留关闭状态，关闭后已经排队的旧回调失效。Host loader `fiber.state=3` 与 no-fiber 只写诊断、不自动触发任何备份，因此不存在“配置损坏仍自动异常抢备”的旧路径。
- **不开放的字段**：`backupDir`、最小剩余空间等高级字段不能通过该前端接口修改。

### 两个自动触发来源（不实现退出/后台/周期定时）

1. **回答完成后备份**：Host 订阅 DSH 核心 `session/event`，仅在 `turn/end` 且 `reason.kind === "completed"` 时认为一次回答完整结束；流式分片、`assistant/message`、`step/end` 或 max-tokens/aborted/error 结束都不触发。r19.15 起只有绑定真实身份（`session + turn + 事件序号`）的完成事件才累计到 `answerCount`（`answerSeen` 持久去重，最多 200 个会话），达到 `answerEvery` 才触发；先尝试会话 durability flush，再等待会话文件在静默窗口内稳定，然后生成一次自动基线（`triggerSource:"answer-complete"`；当轮到达全量重置点生成全量基线，否则生成增量基线）。不暂停、不取消模型生成；备份期间又完成回答时不会并发执行，当前任务结束后最多补一份包含最新状态的备份；成功后只扣除本次任务启动时已累计的应答数。
2. **下次启动补备**：启动延迟 15 秒后检查；必须同时满足：存在可追溯到真实 `turn/end completed` 的结构化待补备标记、累计 `answerCount >= answerEvery`、且上次成功健康备份后确有会话变更；才有未备份成果时补跑一次（`triggerSource:"startup-catchup"`），没有变化不生成重复备份，不按错过的回答次数连续补多份。启动补备不绕过阈值，纯时间变化不触发；打开面板/刷新/切后台/重进页面/初始化都不是触发条件。
3. **明确不实现**：退出应用时备份、进入后台时备份、应用退出后的独立备份任务、运行期间每隔 N 小时/天的周期定时器、每日固定时间备份。应用进程关闭期间不产生备份，也不删除旧备份。
4. 如果当前环境没有可用的回答完成事件能力，安全中心会明确显示“回答完成事件不可用”及原因，并保留下次启动补备；不会用退出事件冒充，也不会仅凭一次文件稳定读取宣称模型回答完成。

### 清理范围与保留份数

| 范围 | 自动删除哪些类型 | 说明 |
|---|---|---|
| A | 只清理旧自动基线（baseline） | 异常抢备、手动备份、恢复前备份不参与 |
| B（默认） | baseline 与 emergency 分别按类型保留最新 N 份 | manual、pre-restore 永不参与；默认 baseline 3、emergency 2 |
| C | manual、baseline、emergency、pre-restore 四类分别按类型保留 N 份 | 手动备份与恢复前备份也可能被自动删除；从 A/B 切换到 C 必须在界面勾选确认，Host 另需独立校验 `confirmScopeC:true` |

- 保留份数接受 **0-100 的整数**（r19.17 起允许 0：表示后续清理不再保留该类型旧备份；本次新验证成功的新备份与最后可用恢复点仍保留）；拒绝负数、小数、非数字与超限值。C 范围必须为 manual 和 pre-restore 也设置有效保留份数；不得按所有类型合计只保留 N 份。
- **保存设置或降低保留份数不会立即删除文件**；只有下一次新备份成功发布、最终路径复验通过且满足健康备份条件后才按新策略清理。
- 只处理当前自己的 `backupDir` 中严格命名规则的备份及其 `.sha256` 旁文件；未识别命名规则的 ZIP、旧插件目录、rollback、staging、恢复目标和其他救援状态文件永不删除；不递归删除目录。
- r19.15 起保留份数按可独立恢复快照点计算：基线按 `chainId` 分链、链内每个成员各算一个点；只要有保留点，整条链全部保留；无保留点的链整链候选删除；删除按新成员→基线的反向依赖顺序，ZIP 删除未确认时停止并保护更早/父成员；清理前按最新优先懒校验并缓存，无法证明存在健康备份/健康基线时暂停清理。
- ZIP 删除失败时不删除其旁文件；旁文件残留会作为未完全清理（`failed/residual`）写入任务结果并在界面显示。清理失败不推翻已成功的新备份。
- 始终保护最后一份已知可恢复的健康备份；不会仅按 mtime 和数量机械删除。
- **单文件删除**：备份/恢复列表可删除当前备份目录内严格命名的单个备份（需确认）；仍被后续增量引用时 Host 返回 409 `BACKUP_IN_USE_BY_CHAIN` 且不删任何文件；ZIP 删除失败不删旁文件；ZIP 已删但旁文件残留报告 `BACKUP_DELETE_PARTIAL`（界面显示“ZIP 已删除但旁文件残留”），不伪报已删除；旧目录/外部路径/未识别文件名/符号链接一律拒绝。

### 不完整会话边界

- 自动备份发现 `stable:false`、`complete:false` 或 `torn` 会话时不发布健康基线、不清理旧备份；预检与 staging 之间会话变化时自动备份失败或延后，界面显示会话仍在写入或状态未稳定。
- 手动/紧急备份可以保留不完整快照，但会明确警告部分会话可能不可恢复，且不据此清理上一份健康基线或 emergency。
- `complete:true` 只代表会话日志结构可恢复，不代表模型回答完整；文件静默窗口不能作为模型回答完成的证明。

### 界面使用（气泡简洁版 / 侧边栏详细版）

- 通过**浮动气泡**点开的安全中心，“使用说明”标签显示**简洁版**（最常用操作 + 自动备份与清理的关键约束）；从 **DSHM 侧边栏“安全中心”** 打开的同一面板显示**详细版**使用说明（含迁移、清理 A/B/C 规则、增量链/删除与不完整会话边界）。两版均默认折叠。
- 紧急救援状态下进入的面板说明保持原救援说明，不改写为普通版；自动备份与清理小气泡的设置项在紧急态只读，不影响紧急备份和救援入口。
- 在顶部“自动备份”入口进入的独立浅色子视图中编辑“自动备份与清理设置”：保存成功后客户端重新读取 Host 权威状态并显示结果；任务运行中保存按钮禁用，Host 也会返回 409。子视图是普通页面视图，不遮挡列表、不锁页面滚动；使用普通主体滚动容器纵向滚动，展开全部分组后可滚到底部保存按钮，保存/任务/删除提示出现后仍可滚动；普通重绘（保存、刷新、任务进度）保持子视图、折叠与滚动位置，点击“返回备份/恢复”、切换标签、打开恢复预览或关闭面板才退出。
- 保存设置（包括修改开关、清理范围或保留份数）本身不会触发 `startup-catchup`、回答完成后备份或清理；`startup-catchup` 只在真正的下一次 Host 启动流程中运行。保存进行中到达的回答完成事件会合并暂存，保存完成后最多按新设置补一份；旧回调立即失效。
- 健康备份必须来自完整扫描且通过真实 ZIP 完整校验：会话读取/解析失败、`strictErrors`、sessions 目录缺失、零会话、不完整/torn 会话都不会生成或被视为健康备份，也不会触发旧备份清理；清理始终至少保留一份真实完整校验通过的健康备份。
- 前端保存反馈：主动开启且 Host 确认匹配并满足运行条件时显示“设置已保存并生效”；主动关闭且权威状态确认关闭时显示“设置已保存，自动备份已关闭”；设置损坏/暂停或权威状态与提交目标不一致时继续显示暂停/不一致警告。

## 文档

- [设计说明](docs/DESIGN.md)
- [迁移与使用说明](docs/MIGRATION.md)
- [MIT 许可证](LICENSE)
- 本仓库为**精简仓库**：只保留安装、运行、许可与必要文档所需的文件；完整测试源码与测试工具保存在外部审核源码包中，不随本仓库发布。

## 安全限制

- 恢复写入虽已开放，但只在有效预览、全新目标、显式确认下允许；跨版本还要求备份格式可识别、会话/工作区格式明确且一致，并由服务端独立校验 `crossVersionConfirm`；
- **跨版本成功不代表冷启动后的核心兼容性已验收**；核心未知、格式不同、格式未知仍不支持，`allowVersionMismatch` 等旁路一律无效；
- 自动备份仅两个来源（回答完成/下次启动补备），不实现退出、后台、周期或每日定时；配置/设置损坏时自动任务与自动清理暂停且不回退默认开启；no-fiber 不触发自动异常抢备；
- 增量链恢复要求整条链（全量基线 + 全部后续增量 + 旁文件）完整且一致；任一成员缺失/被篡改/链断裂/重建结果与预览不一致时在写入目标前拒绝；清理与删除不会留下悬空父包引用；备份格式 v2 不能被只接受 v1 的旧恢复器读取，升级/回退版本时不要让旧恢复器处理 v2 增量包；
- 不承诺任意版本可恢复、不承诺跨版本一定兼容，也不宣称 stable、生产可用或“绝对安全”；
- 单会话仍整文件读入，单帧 zstd 仍完整解压，恢复端仍有整读/双份事件数组和长行内存风险；
- 恢复写入不是自动恢复，启动时不会自动执行；崩溃后自动回滚不保证。

## 备份安全

- 备份包包含**明文聊天和工作区内容**；
- 不得把真实或合成备份上传到公开仓库、对话、Issue 或 Release；
- 恢复前确认目标全新、版本级别与预览一致；失败时按报告冷重启并人工核对。

## License

MIT。见 [LICENSE](LICENSE)。
