# Excel's Office logs

The [skill](../SKILL.md) says that each job deletes its Excel's Office logs. This file says why, what a `reason` means, and how a script of your own does the same. The header of `scripts/office-logs.ps1` says which files Office writes and how the script finds and deletes them.

## What Office leaves

A session's log files take 0.9 to 2.5 MB in all after a clean quit, and 80 MiB after a crash or a stop. Office's own cleanup is no guard: it can keep the files with content of earlier sessions, and delete nothing while another Excel is open ([incidents](incidents.md)). No setting found in Office's registry keys or its policies turns the logs off.

## What a job reports

`office_logs` says what the job deleted, and `runner.office_logs` does the same for a job whose Excel the script had to stop. A failure in that bookkeeping is a `reason` there and in `excel.session_reason`, and fails no job. Where Office records no session under the process ID, as another build might, each job waits for the entry until the script gives up, and deletes nothing.

## In a script of your own

While your Excel runs, read its session's GUID from the `4` value of `HKCU\Software\Microsoft\Office\Common\CrashPersistence\EXCEL\<PID>`, whose JSON holds `ProcessId`, `SessionId` and `SessionInitTime`, and once it has ended delete the files under `Diagnostics\EXCEL` in the temp folder whose names end in `_<GUID>.log`, as `scripts/office-logs.ps1` does. Office deletes that key when Excel quits, and keeps it when Excel crashes or is stopped, so an entry can be left by an earlier Excel with the same process ID. Take an entry only when its `ProcessId` is your Excel's and its `SessionInitTime`, a UTC FILETIME, falls between your script's start and the moment `New-Object` returned: in two probes on 13 November 2026 Office stamped it 0.26 and 0.30 s after Excel started and 1.6 and 2.4 s before `New-Object` returned.
