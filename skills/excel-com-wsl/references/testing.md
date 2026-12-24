# Proving a change to the scripts with test_fixtures.mjs

## Running it and what it keeps

`EVIDENCE_DIR` keeps each job's result as `NAME.json`, what it printed as `NAME.out` and its stderr as `NAME.stderr`, because a job that ends without a result says why on stderr only. The `no-value` case, a job that `excel.mjs` turns away for a `--set` with no `=`, shows that the message reaches `no-value.stderr`. That job starts no Excel, so the check `each job through real Excel keeps its stderr in the evidence folder` covers the others, and fails when such a job has no `NAME.stderr` ([incidents](../references/incidents.md)).

A full run takes about 3 to 12 minutes, and a restart of the agent app cancels a run in the shell tool's foreground, so run each as a job that outlives the app, from the skill folder. Where `agent-job` is installed, give each run a name of its own: `WSL_INTEROP=/run/WSL/1_interop agent-job start excel-fixtures-1 --env WSL_INTEROP -- bun --no-env-file --config=/dev/null scripts/test_fixtures.mjs EVIDENCE_DIR`, with the `WSL_INTEROP` setting that a systemd unit needs to start Windows programs. It also needs `/mnt/c/Windows/System32` and `/mnt/c/Windows/System32/WindowsPowerShell/v1.0` on `PATH`. Then run `agent-job wait excel-fixtures-1 --timeout 1200` in your shell tool's background mode, with the next number for the next run. Elsewhere, use `tmux`, or `systemd-run --user` with both settings passed to it. With `--no-excel` after `EVIDENCE_DIR` it runs only the cases that start no Excel, which takes under a minute and is enough while you change the error scan's handling of an answer; the full run is still the proof. Run it after any change to a script, because "a formula calculated" passes while the cases below still fail.

## The claim, and what a run leaves alone

Each run holds the claim under a name of its own and takes it again before each job, for half an hour at a time. A run that lost the claim to another task stops before its next job and leaves that task's claim alone.

- **After an error, `SIGTERM`, `SIGINT` or `SIGHUP`** the run first ends the Excel and PowerShell of its unfinished job and deletes that job's folder, then releases the claim.
- **When an Excel of the run still runs or can't be seen to have ended**, also at a normal end, the run says so and the claim stays until it runs out.
- **After `SIGKILL`** nothing is cleaned up: the claim runs out within half an hour, and a folder `xlcom-TAG-…` in the Windows temp folder, with the tag from the claim's name, holds the job's `excel.pid`.

The checks at the end look at this run's own job folders, helper folders and recorded Excel processes, and at an Excel process only when COM started it. A `NOTE` line names an Excel that COM started during the run and no job recorded: another program's, or one whose job ended before it wrote the ID.

## The cases

Its busy case runs `scripts/test-busy.ps1` beside the job, which finds the job's Excel through the job's open workbook and its process ID and starts no Excel of its own. Whether that helper's rebuilds land is a matter of timing, so the case runs the job up to three times, and prints a `NOTE` line when none landed on the reopened copy. The helper's shutdown rule and the check `no job's Excel crashed`, which reads Windows' Application log for the suite's own Excel processes, are described in [references/quit-order.md](../references/quit-order.md). The reads that Excel refuses are tested without Excel, by `scripts/test-read-guard.ps1`.

The stand-in cases for `scripts/office-logs.ps1`, with session entries under a registry key of their own, show without Excel that it refuses an entry stamped before the job's `ps.pid` or after its `excel.pid`, or for another process, that it keeps another session's files and a file another process holds, and that it says why when it found no session or could not list the folder.
