---
name: planted-error-checks
description: Planted-error and mutation testing for checks and test suites. Use when writing or changing a check, even a one-off acceptance script, before quoting an "N of N caught" score, deciding what counts as caught, injecting faults to verify tests, or calling a guard, hook, monitor, lint, checker, scorer, acceptance gate, or report, deck, or site check complete; also when checks pass yet errors escape, or to prune weak tests.
---

# Planted-error checks

A check that stays green on a known error is blind to it. So plant known errors in copies of the document or the code, and run every check on each copy.

**Plant once, when you write or change the check.** Put each plant with its result into the pull request, or into your report where there is none. The project keeps the check. The plants stay in a scratch folder outside it, so commit no list of plants and no program that replays one. In five projects, replaying took 42% of the test time, and a week of its failures showed no fault in a program.

## Write checks that can fail

- **Bind each check to its place.** Check a value in the cell, element or field that shows it, together with the words that name its scope, such as the plan, the period or the row. A search of the whole page passes when a correct copy elsewhere vouches for a wrong value.
- **Keep expected values apart from the build's inputs.** A check that reads the file that the build reads passes a wrong value in that file.
- **Check each source quote against its subject,** because a quote that is true of one tier passes for another.

## Check generated cases

Report how many passing trials reached each case, out of all passing trials. Count a trial once per case, even on retries. A timeout before a write misses the case where the write succeeded but the reply was lost. Keep a seed or input that replays each case. For a missing case, report the gap, and adjust the generator or add a fixed example.

## Plant errors

1. List the errors that people make in the source data, in the code that builds the output, and in the finished file when someone edits it in its app. Add every error that a reviewer or the user has found. Plant each one where it arises, because another check often catches it in the output. Check the claimed instance, engine and viewport.
2. Make each plant one small change, with a label that names the change and the check it is aimed at. It fails when its target is missing, and counts as NOT APPLIED.
3. Compare the output with a clean build of the same tree. A plant that leaves the output unchanged is a NO CHANGE plant, and it proves nothing.
4. Run at least one clean copy for each path of the check. All of them must pass. For a check that judges live input, such as a hook that denies, a monitor or a scorer, take the clean side from outside your own work: real history, the repair that its own message recommends, a reviewer's near-misses, or text of the user that must stay as it is. Report the wrong alarms beside the caught count, and repair the check.

For a new check, plant its error with the check absent first and see it pass. Then add the check and see it fail.

## Run

- Give each plant its own copy of the project, with the sources that the checks read in the copy. A linked source that changes during the run changes every copy.
- Before more than a handful of plants, read the load warning and the estimate that `plant.mjs` prints, and choose the workers and the machine from them. With another tool, time one plant and multiply, and on Linux and macOS run it with `nice -n 10`. A tool that holds one instance, such as desktop PowerPoint, takes one copy at a time.
- While you iterate, rerun only the plants that your edits touch. Start the full run when nothing can still change what it reads.
- Start a run of more than a few minutes as a job that outlives the agent app: `agent-job start NAME -- COMMAND` where it is installed, or else `tmux` or `systemd-run --user`. Keep the results in a scratch folder that survives a restart, which `/tmp` may not.
- Give a helper that has to prove its checks the path of this file.

## Test suites

For code with tests, quote two scores side by side: one for the plants that you chose, and one for errors that the tool picks in the lines of your diff. Read [test-suites.md](references/test-suites.md) before either run.

```bash
bun --no-env-file --config=/dev/null ~/.agents/skills/planted-error-checks/scripts/plant.mjs --diff origin/main...HEAD
```

## Report

Before you quote a score or close a result other than CAUGHT, read [reporting.md](references/reporting.md).

The work is complete when every plant applied and changed the output, every clean copy passed, and every plant is caught, closed as `reporting.md` says, or a crash that you report as "aimed check did not fire". The pull request or report holds the results with the date they ran.
