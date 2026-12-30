---
name: planted-error-checks
description: Planted-error and mutation testing for checks and test suites. Use when writing or changing a check, even a one-off acceptance script, before quoting an "N of N caught" score, deciding what counts as caught, injecting faults to verify tests, or calling a guard, hook, monitor, lint, checker, scorer, acceptance gate, or report, deck, or site check complete; also when checks pass yet errors escape, or to prune weak tests.
---

# Planted-error checks

A passing check suite proves only that the checks found nothing. Plant known errors in copies of
the document and run every check on each copy. A check that stays green on a planted error is
blind to it.

**Plant once, when you write or change the check.** Plant by hand or with `scripts/plant.mjs`, and put
each plant with its result into the pull request, or into your report where there is none. The project
keeps the check. The plants stay in a scratch folder outside it, so commit no list of plants and no
program that replays one. In five projects, replaying took 42% of the test time, and a week of its
failures showed no fault in a program.

## Write checks that can fail

- **Bind each check to its place.** Check a value in the shape, cell, element, or field that shows
  it, together with the words that name its scope, such as the plan, period, or row. A check that
  looks for the expected words anywhere on the page passes when a correct copy elsewhere, in the
  notes, a second label, or a quote about something else, vouches for a wrong value.
- **Keep expected values apart from the build's inputs.** Give the checks their own constants or
  their own answers file. A check that reads the file the build reads passes a wrong value planted
  in that file.
- **Check each source quote against its scope.** When a check confirms a claim from a saved source,
  match both the quote and the subject it is about, such as the tier or product, because a quote
  true of one tier passes for another.

## Check generated cases

Report how many passing trials reached each case out of all passing trials. Count a trial
once per case, even on retries. A timeout before a write misses the case where the write
succeeded but the reply was lost. Keep a seed or input that replays each case. For a missing
case, report the gap and adjust the generator or add a separate fixed example.

## Plant errors

1. List the errors people actually make, from three places:
   - the source data, such as a wrong figure, a dropped row, or a reworded note;
   - the generator code, such as a wrong colour, a moved shape, or a broken link;
   - the finished file, typed over the way someone editing it in its app would.

   Add every error a reviewer or the user has found. Check the claimed instance, engine and
   viewport. Plant each fault where it arises, because an error planted in generated output is often
   caught by a different check than the one meant to catch it.
2. Make each plant one small change that names what it changes and the check it is aimed at, such
   as in its label for `plant.mjs`. Have it fail when its target is missing, such as a string replace
   that raises when the old text is absent, and report that plant as NOT APPLIED.
3. Build each copy and compare its output with a clean build of the same tree. A plant that leaves
   the output unchanged is a NO CHANGE plant, and it proves nothing.
4. Include at least one clean copy with nothing planted for each check path, such as the fast path
   and a real-render path. Every clean copy must pass, which proves the checks do not fail on
   everything. A check that judges live input, such as a hook that denies, a monitor or a scorer,
   passes a clean copy its author made too easily, so take its clean side from outside your own
   work: a replay over real history, the fixes its own deny message recommends, a reviewer's
   near-misses, correct outputs made by someone who never saw the check, and, for checks on model
   prose, user-supplied text the model must preserve verbatim. Each wrong alarm on that clean side is
   a clean copy that failed, so fix the check, and report the wrong alarms out of the clean cases
   beside the caught count.

## Run

- Run each plant in its own copy of the project, so one plant cannot leak into another. Copy the
  sources the checks read into the copy, or freeze them for the run, because a symlinked source
  edited during the run changes every copy at once.
- Before a run of more than a handful of plants, read the load warning and the estimate that
  `plant.mjs` prints. With another tool, time one plant and multiply. Choose the number of workers and
  the machine from that total.
- Run copies in parallel where the tools and the machine's load allow it, and one at a time for a
  tool that holds one instance, such as desktop PowerPoint. On a shared machine, cap the workers and
  run them at low priority (`plant.mjs` lowers its own, another tool needs `nice -n 10`), or move many
  plants to another machine, with the `offload-to-omarchy` skill when it is installed.
- While you iterate, rerun only the plants your edits touch, by name: those whose plant, check,
  page or planted source lines changed. Give plants that share a behaviour their own `plant.mjs` call
  with a test filter after `--`. Start the full run only when nothing can still change what it reads: the user or a reviewer has seen the output, the last review's fixes
  are in, and no open question, probe or answer you wait for can change the files.
- Until the pull request or report holds the results, keep them in a scratch folder that survives a
  restart, which `/tmp` may not. A restart of the agent app cancels the shell tool's background jobs,
  so start every `plant.mjs` run, and any other run longer than a few minutes, as a job that outlives
  the app. Where `agent-job` is installed, use `agent-job start NAME -- COMMAND`
  and wait with `agent-job wait NAME --timeout SECONDS` in background mode. Where `omarchy-run` is
  installed, `omarchy-run start` does the same on a machine that has room. Elsewhere, use
  `tmux`, `systemd-run --user` or a terminal window that stays open.
- For a new check, first plant its error with the check absent and see it pass, then add the check
  and see it fail.
- When you brief a builder or subagent to prove its tests or checks, give it the path of this file.

## Test suites

For code with tests, get two scores and quote them side by side: one for the plants you chose, and one
for errors that the tool picks in your diff's lines. In the repository, run:

```bash
bun --no-env-file --config=/dev/null ~/.agents/skills/planted-error-checks/scripts/plant.mjs --diff origin/main...HEAD
```

Before either run, read [test-suites.md](references/test-suites.md).

## Report

Before you quote a score or close a result other than CAUGHT, read [reporting.md](references/reporting.md).

The work is complete when every plant applied and changed the output, every clean copy passed,
every plant is caught, closed as `reporting.md` says or a crash reported as "aimed check did not fire", and the pull request or report holds the results with the date they ran.
