# Scoring and reporting planted-error runs

Report CAUGHT, CRASHED, MISSED, TIMED OUT, OUT OF MEMORY, NOT APPLIED, NO CHANGE and "aimed check did not fire"
separately, and the clean copies' result. The score is caught out of the plants that applied and changed the
output. Fix or remove each NOT APPLIED and NO CHANGE plant before you quote a score.

A plant that names the check it is aimed at, as step 2 asks, counts as CAUGHT only when that check
fails. `plant.mjs --help` says what each of its outcomes means. Give each plant its test as
`{"test": "NAME"}` in the fourth field, and `plant.mjs` keeps CAUGHT BY ANOTHER TEST out of its
count. It does count a line that ends in "but not at an assertion". There the planted code broke with
the named error, such as a TypeError, and no check judged it, so count it yourself as "aimed check did
not fire" unless that error is what the test looks for. When `plant.mjs` exits 2 after the last plant,
trust no CAUGHT line: fix the test that failed on the unchanged copy, and rerun. When another check, a
build guard or a crash catches the plant instead of the aimed check, or stops the run before the
aimed check runs, report it as "aimed check did not fire", outside the caught count. Rerun the same
plant in a copy without the check or guard that caught it. The plant is CAUGHT when the aimed check
then fails, and MISSED when it passes, so close it as the MISSED paragraph below says. A crash, a
CRASHED plant included, leaves nothing to remove, so it stays "aimed check did not fire". Never edit
a plant or a record so that the tally reads N of N. Count a TIMED OUT or OUT OF
MEMORY plant from `plant.mjs` as not caught, and close it as the MISSED paragraph says, such as with
a test that fails within a time limit.

A fault chosen at random names no check, so count it as caught when any test fails, and say beside
its score how its tool counted a crash or a time-out, because some tools count
both as caught.

`plant.mjs --diff` counts neither as caught. It lists each error that no test caught by file and line.
A MISSED one can leave the code's meaning as it was, and the tool can't tell, so read each such line.
Leave its score as printed, and say beside it which MISSED errors mean the same and why. A NOT REACHED
one is a line that no test runs, so it needs a test, or is dead code. In Blood, look first whether a test in another
language runs the line by starting the built program, because the tool doesn't see those tests.

Quote the number "not at an assertion" beside the score too. Those errors only stopped the code, for
example because the sandbox refused a write, so perhaps no test checks for them. The CAUGHT lines name
them with file, line and error type. Read each one, and add an assertion where none checks the behaviour.

Name who chose the plants beside every score. A score on plants the author chose shows only that
the tests can fail, so quote it beside the score of a random or reviewer-chosen sample, or label it
as the author's own.

A MISSED plant shows that the tests would let that fault through. It says nothing about what the
code does today until you run the unchanged code on an input that reaches the planted line. Close
each MISSED plant in one of four ways: with a test that catches it; by deleting the code when it is
dead, which no caller or input reaches, or redundant with code that a test covers; with a reason in
the pull request or report when the fault cannot change what a user sees; or, past the stop point in
the reviewer paragraph below, with the sentence there that names the gap.

Say what the score cannot measure: errors nobody planted, and whether a page gives a fair impression.
Quote a score only after one run of the change over real input of its kind, in the state you found
it, such as the whole journal, every line shape the real data holds, or the real app. When that run
cannot happen, write "not run live" in place of the score. For a filter that withholds, such as a
credential filter, also run the base and the new version over the same real input and compare what
each withholds. A score earned on stand-in inputs, such as fixtures or a saved copy of a page,
carries the label "stand-in only, last run live on DATE".

Pair the checks with a fresh reviewer who checks facts and impressions. Before the first round,
write down that, until the stop point, a reviewer's plant the tests miss is closed with a test, or
by deleting dead or redundant code as the MISSED paragraph says, when it changes what a user sees on
an input that occurs. The stop point comes when none of the author's
plants or one reviewer's plants is left open: each one is caught, closed in one of the MISSED
paragraph's first three ways, or reported as "aimed check did not fire" after a crash. Past it, name
each later gap that only a new plant shows in one sentence of the pull request or report, and repair
it only when it shows behaviour the code gets wrong today.
