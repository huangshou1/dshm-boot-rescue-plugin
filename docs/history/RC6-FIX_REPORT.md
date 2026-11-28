# FIX_REPORT — RC6

## Scope

Targeted changes only in `lib/client.js`, tests and reports. Host `backup-service.js`,
`backup.js`, `restore.js`, `coexistence.js`, `rescue.js` and other security modules are
unchanged. Package name `dshm-boot-rescue`, version `1.1.0`, and API prefix
`/dshm-boot-rescue/backup/*` remain.

## Absent-only write policy

- Normal `backupWriteAllowed()` now requires all three:
  `coexist.state === "absent"`, `backup.writeAllowed === true`,
  `coexist.writeAllowed === true`.
- Failure-page `emergencyState()` requires `coexist.state === "absent"` first.
  enabled/disabled/registered-unmounted/unknown/missing/abnormal structures all close
  the front-end write button even if synthetic data also sets writeAllowed true.
- Manual backup, normal emergency, restore and failure emergency action functions re-check
  the gate and taskBusy; they show an inline reason instead of silently returning.
- Unknown coexistence displays “旧备份插件状态未知，备份写入关闭”; known non-absent
  states display coexistence read-only text.

## Backup list preview/restore

- Preview success retains `preview`, `previewFile`, `previewId` and preview validity.
- Returning to the list only closes `previewView`; it no longer destroys a valid preview.
- Per-row restore is enabled when the selected row's preview is valid, writable and meets
  the exact/fresh/no-conflict/previewId gates; clicking reopens the preview for inline
  second confirmation.
- Selecting another row clears the previous preview, preventing cross-file restore.

## Preview and recovery result

- Preview now renders file/type/createdAt/size/SHA, counts, targetFresh, versionLevel,
  canRestore, mapping from/to/mode, manifest format/formatVersion/kind/createdAt/source/
  warnings/exclusions, skippedSessions id/reason, conflicts as per-item content, warnings,
  manifest warnings and targetFreshReasons.
- Added “最近一次恢复结果” from `backup.restore.lastResult` plus pendingRestart, supporting
  counts/restored counts, skipped, reportText and cold-restart warning.
- No cross-version bypass, no allowVersionMismatch, no requiresVersionConfirm, no raw backup
  or credential output.

## Status/error feedback

- Button labels distinguish submitting (“正在提交…”) from running (“备份中…”,
  “紧急备份中…”, “恢复中…”); no fabricated percent.
- `request()` rejects successful but empty/invalid JSON with
  “服务返回无法解析的数据”; HTTP 422 still has its explicit file-corruption text.
- `refreshState()` clears/sets `stateError` on success/failure and the backup card displays
  the concrete connection failure.
- Normal emergency action shows a reason if called while not writable.

## Tests

- Python UI/scope contracts extended for absent-only, preview preservation, preview
  sections, restore result, protocol error, stateError and running labels.
- Existing Chromium source tests retained/updated for inline emergency confirmation and
  throws from `window.confirm`.
- No real Chromium or phone run was performed in this environment.

## Local results

- static: 103 pass / 0 fail / 0 skip
- Python: 88 tests / 0 failures / 0 errors / 1 skip
- JS syntax: 27/27
- Node/Chromium/npm pack: not executed locally

No real install, restart, emergency backup, rescue or restore was performed.
