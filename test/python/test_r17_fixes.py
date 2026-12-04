#!/usr/bin/env python3
# B 级：r17 契约静态回归（不执行 JS/Chromium；只读源码，不读取真实 sessions/
# attachments/profile/备份）。
#
# r17 语义要点：
#   · 版本分类 exact / core-mismatch / format-mismatch / unknown；
#   · 跨版本恢复只允许“核心/上游不同但数据格式明确且一致”，且必须由服务端独立校验
#     crossVersionConfirm（不要 allowVersionMismatch / requiresVersionConfirm 旁路）；
#   · 核心未知 → BACKUP_VERSION_UNKNOWN；格式不同 → BACKUP_FORMAT_INCOMPATIBLE；
#   · 自动基线默认关闭（只能 config.json 明确 baseline.enabled=true 开启）；
#   · 触发来源固定五值并由服务端写入/展示；no-fiber 只诊断，不触发异常抢备；
#   · 前端：固定危险提示 + 四字段版本对照 + 7 条风险 + 勾选 + 二次确认 + 失败三分支。
import json
import os
import unittest

from source_probe import ROOT, bypass_field_used, read, runtime_text


class R17FixesTest(unittest.TestCase):
    # ── 版本与错误码语义 ────────────────────────────────────────────────
    def test_version_1_2_0_and_core_mismatch_rejection_removed(self):
        package = json.loads(read("package.json"))
        self.assertEqual(package["version"], "1.2.0")
        self.assertEqual(package["name"], "dshm-boot-rescue")
        # r17 不再有“核心不一致一律拒绝”的 BACKUP_CORE_MISMATCH 分支。
        self.assertNotIn("BACKUP_CORE_MISMATCH", runtime_text())
        # 三个仍然存在的稳定错误码。
        restore = read("lib/restore.js")
        service = read("lib/backup-service.js")
        self.assertIn("BACKUP_VERSION_UNKNOWN", restore)
        self.assertIn("BACKUP_FORMAT_INCOMPATIBLE", restore)
        self.assertIn("CROSS_VERSION_CONFIRM_REQUIRED", restore)
        self.assertIn("BACKUP_VERSION_UNKNOWN", service)
        self.assertIn("BACKUP_FORMAT_INCOMPATIBLE", service)
        self.assertIn("CROSS_VERSION_CONFIRM_REQUIRED", service)

    def test_format_describe_version_comparison_structure(self):
        fmt = read("lib/format.js")
        for token in (
            "RESTORE_MODE_EXACT", "RESTORE_MODE_CROSS_VERSION",
            "RESTORE_VERSION_FIELDS", "CROSS_VERSION_RISK_ITEMS",
            "export function crossVersionRisks", "export function pickVersionFields",
            "export function versionTupleOf", "export function diffVersionTuples",
            "export function describeVersionComparison",
        ):
            self.assertIn(token, fmt, token)
        for field in ("coreVersion", "upstreamDshVersion", "sessionFormatVersion", "workspaceDomainVersion"):
            self.assertIn('"' + field + '"', fmt, field)
        # describeVersionComparison 返回的 r17 结构化字段。
        for token in ("reasons: []", "differences: []", "restoreMode: null",
                      "crossVersionRequired: false", "crossVersionAllowed: false",
                      "coreKnown: false", "formatsKnown: false", "formatsMatch: false"):
            self.assertIn(token, fmt, token)
        # 只有 core-mismatch 进入跨版本模式；格式/未知不产生恢复模式。
        self.assertIn('level = "core-mismatch"', fmt)
        self.assertIn("result.restoreMode = RESTORE_MODE_CROSS_VERSION", fmt)
        self.assertIn("crossVersionAllowed = result.coreKnown && result.formatsMatch", fmt)
        self.assertEqual(fmt.count('{ id: "'), 7, "跨版本风险必须固定 7 项")

    # ── 预览 ────────────────────────────────────────────────────────────
    def test_inspect_preview_version_gating(self):
        restore = read("lib/restore.js")
        # 格式不兼容 / 版本未知仍 fail closed。
        self.assertIn('throw util.errorWithCode("BACKUP_FORMAT_INCOMPATIBLE"', restore)
        self.assertIn('"BACKUP_VERSION_UNKNOWN"', restore)
        # core-mismatch 只有在格式明确一致（crossVersionAllowed）时才允许生成预览。
        self.assertIn('versionCheck.level === "core-mismatch" && versionCheck.crossVersionAllowed !== true', restore)
        # 预览新增的 r17 字段（全部由服务端计算）。
        self.assertIn("核心版本不一致，本次属于跨版本恢复，不属于同版本恢复。", restore)
        for token in ("crossVersionRequired: crossVersionRequired",
                      "versionLevel: versionCheck.level",
                      "versionWarnings: versionCheck.warnings",
                      "versionDifferences: versionCheck.differences",
                      "versions: { source: sourceVersions, target: targetVersionFields }",
                      "crossVersionRisks", "crossVersionNotice",
                      "versionTuple: fmt.versionTupleOf"):
            self.assertIn(token, restore, token)

    # ── 执行 ────────────────────────────────────────────────────────────
    def test_execute_restore_requires_independent_cross_confirm(self):
        restore = read("lib/restore.js")
        self.assertIn("settings.crossVersionConfirm !== true", restore)
        self.assertIn("CROSS_VERSION_CONFIRM_REQUIRED", restore)
        # 确认检查在任何 staging 目录创建之前。
        self.assertLess(
            restore.index("CROSS_VERSION_CONFIRM_REQUIRED"),
            restore.index("await util.ensureDir(paths.stagingRoot)"),
        )
        # 不得存在可替代 crossVersionConfirm 的放宽字段。
        self.assertFalse(bypass_field_used(restore, "allowVersionMismatch"))
        self.assertFalse(bypass_field_used(restore, "requiresVersionConfirm"))

    def test_execute_restore_rechecks_frozen_version_tuple(self):
        restore = read("lib/restore.js")
        self.assertIn("fmt.diffVersionTuples(frozenTuple, tupleNow)", restore)
        self.assertIn("RESTORE_VERSION_CHANGED", restore)
        self.assertIn("internal.versionTuple", restore)
        self.assertIn("fmt.versionTupleOf(", restore)
        # 执行前复核发现的未知/格式变化仍映射回稳定错误码。
        self.assertIn("versionNow.level === \"format-mismatch\" ? \"BACKUP_FORMAT_INCOMPATIBLE\" : \"BACKUP_VERSION_UNKNOWN\"", restore)
        # 成功/失败报告都带 r17 字段。
        for token in ("restoreMode: restoreMode",
                      "crossVersion: restoreMode === fmt.RESTORE_MODE_CROSS_VERSION",
                      "versionLevel:",
                      "sourceVersions: fmt.pickVersionFields(manifest.source)",
                      "targetVersions: fmt.pickVersionFields(targetVersionsNow)",
                      "stage: stage", "stage: \"done\""):
            self.assertIn(token, restore, token)
        self.assertIn("此结果不代表目标核心已通过兼容性验收", restore)
        self.assertIn("跨版本恢复写入及文件复验成功。", restore)

    def test_http_restore_requires_cross_version_confirm_without_side_effects(self):
        service = read("lib/backup-service.js")
        self.assertIn("restoreBody.confirm !== true", service)
        self.assertIn("restoreBody.crossVersionConfirm === true", service)
        self.assertIn("CROSS_VERSION_CONFIRM_REQUIRED", service)
        cross_gate = service.index("CROSS_VERSION_CONFIRM_REQUIRED")
        # 缺 crossVersionConfirm 时：不创建恢复任务、不删除预览。
        self.assertLess(cross_gate, service.index('var jobId2 = startJob(runtime, "restore"'))
        self.assertLess(cross_gate, service.index("delete runtime.previews[restoreBody.previewId]"))
        # exact / cross-version 之外（未知/格式不兼容）在路由层也拒绝。
        self.assertIn('internal.versionLevel === "format-mismatch" ? "BACKUP_FORMAT_INCOMPATIBLE" : "BACKUP_VERSION_UNKNOWN"', service)
        self.assertFalse(bypass_field_used(service, "allowVersionMismatch"))
        self.assertFalse(bypass_field_used(service, "requiresVersionConfirm"))

    # ── HTTP 备份/紧急备份 ──────────────────────────────────────────────
    def test_public_backup_only_manual_and_confirm(self):
        service = read("lib/backup-service.js")
        self.assertIn("BACKUP_KIND_NOT_ALLOWED", service)
        self.assertIn('requestedKind !== "manual"', service)
        self.assertIn('body.confirm !== true', service)
        self.assertIn('"CONFIRM_REQUIRED"', service)
        self.assertIn("TRIGGER_SOURCES.USER_MANUAL", service)
        # 缺省 kind 视为 manual（不是 baseline）。
        self.assertIn("var requestedKind = body.kind;", service)

    def test_emergency_origin_mapping(self):
        service = read("lib/backup-service.js")
        self.assertIn("INVALID_ORIGIN", service)
        self.assertIn('origin !== "normal"', service)
        self.assertIn('origin !== "failure-page"', service)
        self.assertIn("TRIGGER_SOURCES.USER_EMERGENCY_NORMAL", service)
        self.assertIn("TRIGGER_SOURCES.USER_EMERGENCY_FAILURE_PAGE", service)

    # ── 自动基线 ────────────────────────────────────────────────────────
    def test_baseline_default_disabled(self):
        service = read("lib/backup-service.js")
        self.assertIn("baseline: { enabled: false,", service)
        self.assertIn("config.baseline.enabled = raw.baseline.enabled === true;", service)
        self.assertIn("if (!existsSync(paths.configPath)) return config;", service)
        # 至少两处（调度注册 + 任务执行）以 !== true 判定关闭，且轮换前再判定一次。
        self.assertGreaterEqual(service.count("runtime.config.baseline.enabled !== true"), 2)
        self.assertIn("if (runtime.config.baseline.enabled !== true) return report;", service)
        self.assertLess(
            service.index("if (runtime.config.baseline.enabled !== true) return report;"),
            service.index('await rotateBackups(runtime, "baseline");'),
        )

    def test_config_corruption_pauses_auto_writes(self):
        service = read("lib/backup-service.js")
        self.assertIn("function pauseAutoWrites", service)
        self.assertIn("config.__autoWritePaused = true;", service)
        self.assertIn("export function autoWritesPaused", service)
        self.assertIn("配置损坏：跳过自动基线与自动异常抢备（手动备份/手动紧急备份仍可用）", service)
        # buildState 暴露原因，前端可展示；手动路径不受 __autoWritePaused 拦截。
        for token in ("baselineConfig:", "__baselineExplicitlyEnabled", "__sourcePresent",
                      "__loadError", "autoWritePaused:", "loadError:"):
            self.assertIn(token, service, token)

    def test_triggers_are_five_fixed_sources(self):
        service = read("lib/backup-service.js")
        for value in ("user-manual", "startup-baseline", "host-loader-failure",
                      "user-emergency-normal", "user-emergency-failure-page"):
            self.assertIn('"' + value + '"', service, value)
        self.assertIn("TRIGGER_SOURCES = Object.freeze", service)
        self.assertIn("MAX_BACKUP_ORIGINS = 50", service)
        self.assertIn("function recordBackupOrigin", service)
        self.assertIn("function boundBackupOrigins", service)
        # 任务开始/完成/失败日志与任务快照都带 triggerSource。
        self.assertGreaterEqual(service.count("triggerSource="), 3)
        self.assertIn("triggerSource: job.triggerSource || null", service)

    def test_backup_list_and_state_expose_trigger_source(self):
        service = read("lib/backup-service.js")
        for token in ("triggerSource: origin && origin.triggerSource ? origin.triggerSource : null,",
                      "triggerSourceKnown:", "triggerJobId:", "triggerAt:",
                      "recentBackupOrigins(runtime, 10)", "hostFailureDiagnosis: runtime.state.lastPluginFailure || null,",
                      "baselineConfig:", "emergencyConfig:", "lastTriggerSource:", "lastTriggerAt:"):
            self.assertIn(token, service, token)
        # 历史备份没有来源记录时，前端显示明确文案而不是伪造来源。
        client = read("lib/client.js")
        self.assertIn("历史备份，来源未记录", client)

    def test_baseline_interval_uses_newer_record(self):
        service = read("lib/backup-service.js")
        self.assertIn("function findLatestBaselineOnDisk", service)
        self.assertIn("function baselineIntervalDecision", service)
        self.assertIn("state 与磁盘 baseline 时间不一致（按较近的一次判断）", service)
        self.assertIn("state.lastBaseline", service)
        # 轮换只针对 baseline/emergency，手动备份永不被轮换删除。
        backup = read("lib/backup.js")
        self.assertIn('if (kind !== "baseline" && kind !== "emergency") return { removed: [], failed: [] };', backup)

    def test_no_fiber_does_not_trigger_emergency(self):
        service = read("lib/backup-service.js")
        # 触发依据只认 fiber.state===3；no-fiber 只进诊断。
        self.assertIn("fiberState === 3", service)
        self.assertIn("const missingFiber = entry.fiber === undefined || entry.fiber === null;", service)
        self.assertIn("if (failed) failedEntries.push(suspect);", service)
        self.assertIn("if (missingFiber) noFiberEntries.push(suspect);", service)
        self.assertIn("failedCount: failedEntries.length", service)
        self.assertIn("noFiberCount: noFiberEntries.length", service)
        self.assertIn('decision: "diagnostic-only"', service)
        self.assertIn("只有 no-fiber 条目：不触发自动异常抢备", service)
        # 只有 failedEntries 非空才触发；no-fiber 分支的 triggerSource 为 null。
        self.assertIn("if (failedEntries.length > 0)", service)
        self.assertIn("triggerSource: null", service)
        # r17 测试钩子存在（本机不执行，仅结构断言）。
        for hook in ("runBaselineTaskForTests", "scheduleStartupTasksForTests",
                     "detectHostSidePluginFailuresForTests"):
            self.assertIn("export function " + hook, service, hook)

    # ── 前端 ────────────────────────────────────────────────────────────
    def test_client_cross_version_danger_notice_and_ack(self):
        client = read("lib/client.js")
        self.assertIn("核心版本不一致，本次属于跨版本恢复，不属于同版本恢复。", client)
        self.assertIn("cross-version-danger", client)
        self.assertIn("cross-version-versions", client)
        self.assertIn("cross-version-risks", client)
        self.assertIn("我已阅读并理解上述跨版本风险", client)
        self.assertIn("再次点击确认恢复", client)
        # 四项版本对照必须来自服务端 versions.source/target。
        self.assertIn('["coreVersion", "upstreamDshVersion", "sessionFormatVersion", "workspaceDomainVersion"]', client)
        # 提交前勾选 + 二次确认，最终请求带 crossVersionConfirm:true。
        self.assertIn("restorePayload = { confirm: true, previewId:", client)
        self.assertIn("restorePayload.crossVersionConfirm = true;", client)
        # 风险列表兜底文案包含 7 条，且明确“复验成功不等于兼容性验收”。
        self.assertIn("文件复验成功不等于目标核心已通过兼容性验收", client)

    def test_client_cross_ack_bound_to_preview_and_version_tuple(self):
        client = read("lib/client.js")
        self.assertIn("function previewAckKey(p)", client)
        self.assertIn("function syncCrossVersionAck(p)", client)
        self.assertIn("if (model.crossVersionAckKey !== key) {", client)
        # key 绑定 previewId + 四字段来源/目标版本。
        self.assertIn('String((p && p.previewId) || "") + "#"', client)
        # 更换备份后清除勾选与旧确认。
        self.assertIn('model.crossVersionAck = false; model.crossVersionAckKey = "";', client)
        self.assertIn("model.crossVersionAck = ackBox.checked === true;", client)

    def test_client_restore_failure_branches_never_claim_done(self):
        client = read("lib/client.js")
        self.assertIn("未写入目标：本次恢复失败，没有修改目标会话/工作区/registry。", client)
        self.assertIn("已完整回滚：本次恢复失败，但已确认回滚到恢复前状态。", client)
        self.assertIn("回滚未完成：目标可能已被部分修改。请立即冷重启并人工核对下列路径。", client)
        self.assertIn("失败反馈：绝不显示“恢复已完成”。", client)
        # 失败分支（else）整段都不得出现“恢复已完成”。
        failure_start = client.index("var failureHead = ")
        failure_end = client.index("body.appendChild(card);", failure_start)
        self.assertNotIn("恢复已完成", client[failure_start:failure_end])
        # 跨版本成功提示：兼容性未验收 + 立即冷重启 + 人工核对。
        self.assertIn("result.crossVersion === true || result.restoreMode === \"cross-version\"", client)
        self.assertIn("此结果不代表目标核心已通过兼容性验收", client)

    def test_client_manual_emergency_and_baseline_display(self):
        client = read("lib/client.js")
        # 手动备份显式提交 kind=manual + confirm:true；不可提交 baseline。
        self.assertIn('{ kind: "manual", confirm: true }', client)
        # 紧急备份正常页/失败页各自带 origin。
        self.assertIn('{ origin: "failure-page" }', client)
        self.assertIn('{ origin: "normal" }', client)
        # 自动基线状态：默认关闭（含默认说明）、已明确开启、延迟/间隔、来源、诊断。
        self.assertIn("关闭（默认）：不会在启动后自动备份", client)
        self.assertIn("已明确开启（config.json 设置了 baseline.enabled=true）", client)
        self.assertIn("启动后延迟 ", client)
        self.assertIn("最小间隔 ", client)
        self.assertIn("配置已损坏：本次运行已暂停自动基线", client)
        self.assertIn("hostFailureDiagnosis", client)

    # ── 静态检查器自身 ──────────────────────────────────────────────────
    def test_static_checker_covers_r17_structure(self):
        checker = read("tools/check_static.py")
        for token in ("r17 版本分类", "CROSS_VERSION_CONFIRM_REQUIRED", "RESTORE_VERSION_CHANGED",
                      "BACKUP_KIND_NOT_ALLOWED", "baseline.enabled", "TRIGGER_SOURCES",
                      "no-fiber", "test_r17_fixes.py", "RESTORE_MODE_CROSS_VERSION"):
            self.assertIn(token, checker, token)
        self.assertIn("dshm-boot-rescue 1.2.0 static checker", checker)
        self.assertNotIn("同核心版本硬门槛", checker)


if __name__ == "__main__":
    unittest.main(verbosity=2)
