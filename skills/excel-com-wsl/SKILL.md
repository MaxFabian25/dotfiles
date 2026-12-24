---
name: excel-com-wsl
description: Open, recalculate, edit, and save `.xlsx` workbooks in Windows desktop Excel from WSL over COM (`powershell.exe`). Use when verifying true Excel calculations, cached values on openpyxl files, LibreOffice differences, input sensitivity, or workbook repairs, and before writing or debugging Excel COM PowerShell (`0x800A03EC`, casts, timeouts).
---

# Excel over COM from WSL

Desktop Excel on Windows is the authority for workbook repair and calculation results (LibreOffice recalculation does not prove Excel opens a file cleanly or produces identical numbers). Drive it from WSL over COM through Windows PowerShell. This needs WSL, desktop Excel on its Windows host, and Bun in WSL.

## Check a workbook

```sh
bun --no-env-file --config=/dev/null scripts/excel.mjs model.xlsx --read Result --read 'Model!B2:B4' --set Growth=0.1 --save baseline.xlsx
```

### Reference syntax and quoting

- `REF` is a workbook-scoped name or a `Sheet!A1` cell/rectangle. Quote sheet names containing characters outside letters (any script/accent, e.g. `Økonomi!A1`), digits, and underscores (e.g. `'My sheet'!A1`), doubling embedded apostrophes (`'It''s'!B2`).
- In shell scripts and agent shells, wrap a quoted `REF` in double quotes (`--read "'It''s'!B2"`) and omit `$` anchors (`B2` instead of `$B$2`, or escape as `\$`) so double-quoted shells do not expand variables ([incidents](references/incidents.md)); in interactive bash, avoid double-quoted `!` history expansion.
- `--set REF=VALUE` accepts numbers, `true`, `false`, `null`, or text; `--set REF==0.1` writes formula `=0.1`. `REF` ends at the first `=` outside a leading quoted sheet name (`--set "'a=b'!A1=5"` sets `A1` on sheet `a=b`).
- Read [references/ref-parsing.md](references/ref-parsing.md) before copying an `errors` entry or `address` back as a `REF`, using quoted/non-ASCII sheets, sheet-scoped names, multi-area ranges, table columns, or non-range names, or changing `REF` parsing in `excel-job.ps1`/`excel.mjs`.

### Execution and JSON output

The script copies the workbook and `scripts/excel-job.ps1` into a Windows temp job folder, starts an isolated hidden Excel (macros, link updates, events, alerts off), opens the copy (recording repairs), recalculates, reads each `REF`, applies any `--set` edits and recalculates, saves, reopens, reads again, quits Excel, and deletes the job folder.

- For busy-Excel retries and `Excel gave no answer for …` read errors, read [references/busy-excel.md](references/busy-excel.md).
- For `errors` scanning and `errors_unscanned` rules, read [references/error-scan.md](references/error-scan.md). To compare a result with the older `SpecialCells` output, read [references/error-scan-history.md](references/error-scan-history.md).

`excel.mjs` prints JSON (or writes `--json OUT.json` and prints one line):

| Field | Holds |
|---|---|
| `open` | `load` (`normal`, `repair` or `extract data`), `repaired`, `failed_loads`, `external_links` |
| `settings` | calculation mode as opened, iteration, force full calculation |
| `base`, `after`, `reopened.values` | each `REF` at open, after sets, and after save/reopen (`address` plus `value`, `text`, `formula`, or `values`); an error value reads as `{"error": "#DIV/0!"}` |
| `ok` | true when Excel finished, every read succeeded, and error scanning covered every sheet |
| `errors` | addresses of the cells holding formula error values, by sheet, such as `'Model'!C1,A2:A4` |
| `errors_unscanned` | sheets the scan could not list (`sheet` and `reason`) |
| `error`, `error_line` | failure reason and stopping line of `excel-job.ps1` |
| `busy_retries` | count of busy-Excel wait retries |
| `runner` | `timed_out` and `stopped` process outcomes |
| `excel` | Excel `version`, `build`, `os`, `pid`, Office log `session`, and `session_reason` if absent |
| `killed_after_quit` | true when Excel still ran 15 s after its quit and the job stopped it |
| `stop_error` | why that stop failed; this Excel may still run, also when `ok` is true |
| `office_logs`, `runner.office_logs` | session Office logs deleted (`session`, `removed`, `bytes`, `left`, `reason`) |
| `timings_ms` | milliseconds since the job started, taken at the end of each step, so subtract the step before it to get one step's own time |

### Failure handling, caching, logs, and claims

- **Exit status:** 0 (`ok: true`) only when Excel finished, all reads succeeded, and all sheets scanned; 2, with the reason on stderr and no JSON, for wrong arguments, such as a workbook that is not there; otherwise 1 with `error` (damaged files populate `failed_loads`). A failed read (such as a missing `REF`) fails the job while preserving successful reads and any `--save` output (a `REF` failing at both open and reopen counts twice).
- **Timeouts and process cleanup:** `--job-timeout` (300 s) stops only this job's Excel and PowerShell; `--calc-timeout` (120 s) caps each calculation and busy wait. When PowerShell ends without a result, the script stops that job's Excel by its process ID. When `--job-timeout` runs out while Excel is still starting, the script first waits up to 60 s for that ID ([incidents](references/incidents.md)).
- **Cached values:** `--save` keeps Excel's saved copy with populated formula caches (needed for `openpyxl` outputs delivered to readers that do not recalculate).
- **Office logs:** Excel writes ~80 MiB of temp logs per crashed/stopped session; `scripts/office-logs.ps1` deletes only this job's session logs without failing the job. Read [references/office-logs.md](references/office-logs.md) if `office_logs` reports a `reason` or `left` files, before editing `office-logs.ps1`, or before starting Excel from a custom script.
- **Serialization and claims:** run one Excel job at a time (Microsoft does not support unattended interactive COM). Where the `work-across-tailscale-machines` skill is installed, take its `windows-desktop` claim before starting, with `--note 'excel-com-wsl: a hidden Excel over COM; the foreground and the clipboard stay free'`, and release it when done.

## Prove a change to the scripts

```sh
bun --no-env-file --config=/dev/null scripts/test_fixtures.mjs EVIDENCE_DIR
```

Builds its workbooks with the exceljs bundled into it, runs real-Excel regression fixtures, and prints PASS/FAIL per check. The run takes the `windows-desktop` claim itself and gives it back at the end, so release your own claim first. It exits 3 with the holder's name, before it starts any Excel, when someone else holds the claim. With `--no-excel` it takes no claim, starts no Excel and can run beside another session's Excel job. Read [references/testing.md](references/testing.md) before running it after any script edit. When a sandboxed agent reaches Excel through a file queue served outside its sandbox, run the same cases through that queue too, so the agent route itself is tested.

## Rules for your own scripts

Before writing or debugging custom PowerShell COM automation (process ownership, COM release order, busy-Excel message filter, `CorruptLoad`, `InvokeMember` typing, `CalculationState`, error codes, or UTF-8 JSON), read [references/own-scripts.md](references/own-scripts.md).

**Done check:** results are saved outside the job folder, the job folder and session Office logs are gone, the job's own Excel has ended (its ID is `excel.pid` in the result; the user's Excel may come and go), and any `windows-desktop` claim is released.

Read [references/incidents.md](references/incidents.md) before changing or dropping a rule here.
