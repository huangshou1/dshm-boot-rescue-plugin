# TEST_REPORT — RC6

## Status

RC5 external review returned the candidate. RC6 is a targeted correction for absent-only
writes, per-row restore after preview, full preview detail, recovery result display and
error/protocol handling. Phone and external Chromium acceptance are **not**
claimed.

## Local execution

| Check | Result |
|---|---|
| `python3 tools/check_static.py` | **103 pass / 0 fail / 0 skip** |
| `python3 test/python/run_all.py` | **88 tests / 0 failures / 0 errors / 1 skip** |
| JS syntax (27 files, normalized esprima) | **27/27 pass** |
| Public package root/files presence | PASS |
| Public privacy/path/credential scan | PASS |
| Node 24 `test/node/*.test.mjs` | not executed locally (node-cli execution denied) |
| `tools/check.mjs` | not executed locally (Node unavailable) |
| Chromium | not executed locally (no Chromium executable) |
| `npm pack --dry-run` | not executed locally (npm is install-queue shim) |

The one skip is the synthetic incident-ZIP test; the ZIP is absent from this environment.

## Test source

- Python contract tests: absent-only strings/gates, unknown text, preview preservation,
  preview sections (mapping/manifest/skipped/conflicts), restore result, protocol error,
  stateError and running labels.
- Chromium source tests retain inline emergency confirmation (first click no POST, second
  posts once), manual backup under throwing `window.confirm`, normal backup task card,
  status summary and rescue-row selection.
- The 14 real Chromium categories requested by the reviewer require an external run; they
  are not reported as passed here.

## Limitations

- No real installation/restart/emergency/rescue/restore.
- Phone/tablet acceptance outstanding.
- D6 remains `D6_BACKUP_VERIFY_BLOCKED` due `TARGET_NOT_FRESH`.
- Complete rows→Web boot, rollback and real recovery chains remain unclosed.
