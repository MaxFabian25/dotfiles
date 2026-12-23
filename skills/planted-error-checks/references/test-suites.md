# Planting faults in code test suites

The same method shows which tests in a code repository earn their keep. The source code is where the
faults go, and each test is a check.

- Choose faults at random from points in the code, such as a flipped comparison, a negated condition
  or a dropped return value, so the sample holds more than the faults you thought of. Record which
  tests fail for each one.
- Judge a class of tests by the faults only it caught, as well as by its time.
- Run each code fault in a sandbox with a read-only root and no network, such as
  `bwrap --ro-bind / / --dev /dev --proc /proc --tmpfs /tmp --bind <copy> <copy> --unshare-all --die-with-parent`,
  with `HOME` at a folder of its own, because a fault can flip a guard in code that manages real config.
- Run the clean copy in that sandbox first and leave the tests that fail there out of every score,
  because the sandbox made them fail. Add one copy with a crash planted, which proves the harness
  sees a failure.
- A mutation tester for the language, such as StrykerJS for JavaScript, makes faults of this kind.
  Where the private dotfiles repository is checked out, its `maintenance/ci-census/mutate_js.mjs`
  does it in this sandbox for an app whose tests run on `node --test`; the `README.md` beside it
  lists its follow-up and report scripts.
- Build the list of faults you choose yourself from the diff, with one plant for each of these:
  each branch the change adds; each failure of each call that leaves the process, such as a
  subprocess, the network or a file another program writes; each point where the code can be
  killed, refused or throw, with a test that asserts a non-zero exit and leftovers that the next run
  cannot read as success; and, for each guard, swapped same-type arguments, changed constants just
  either side of each boundary, removed list members, reordered statements, and a synthetic
  sensitive value leaked to output.
- Map claimed behaviors to faults. Vary spelling and normalization, break set construction, test
  both directions separately, and remove cleanup. Name claims left untested.
- For the faults you choose yourself, run this skill's `scripts/plant.mjs`, by its absolute path, as
  `bun --no-env-file --config=/dev/null .../scripts/plant.mjs SOURCE TEST PLANTS_JSON [ROOT] ...`. Run
  it with `--help` first, which gives the plant file's format, the kinds of test file it takes, how it
  runs each kind and in which folder, and its outcomes. Start it in the folder you run the tests from,
  as a job of the kind that the "Run" section of [SKILL.md](../SKILL.md) describes. If your own tests
  run with `--no-env-file`, put `BUN_OPTIONS=--no-env-file` before the command.
  `--config=/dev/null` keeps Bun from running a `bunfig.toml` preload from the current folder; on Windows, write `--config=NUL`, because Bun there refuses `/dev/null`.
  For a Vitest file, give a ROOT whose `node_modules` holds Vitest or Vite+. To run
  some of the tests, add `-- -k NAME` for unittest or `-- -t NAME` for Bun and Vitest. To run several
  unittest files, put this in a Python file beside your `tests` folder and give it as TEST:

  ```python
  import sys, unittest
  from pathlib import Path

  sys.path.insert(0, str(Path(__file__).parent))
  unittest.main(module=None, argv=["", "discover", "-s", "tests", *sys.argv[1:]])
  ```

  When a test starts a command of a Python project that is installed in
  editable mode, set `PYTHONPATH` to the folder that holds its code, or the command runs the original
  code and each plant is MISSED. The tool doesn't run pytest. It runs each plant without a sandbox of
  its own.

## Prove that the checker saw the file

`plant.mjs` doesn't stop when a custom test script ran no test, because such a script can
report results without printing a count. For a lint check, pass `--lint-control=RULE` before SOURCE,
as `--help` describes. For the rule `no-debugger`, the known violation in the list can be
`["no-debugger", "return 42;", "debugger; return 42;"]`. Include the plants to score as usual.

Have TEST translate the linter's diagnostic for that rule and file to the `FAIL` line that `--help`
gives, such as `FAIL  no-debugger  src/value.ts`. Reserve exit 2 for checker errors.
For each scored change, report the rule that fired on the same path. A checker error or
a diagnostic on another file alone counts as a crash and earns no credit. If an ignore pattern
still matches a subdirectory of the copy, use the smallest self-contained ROOT enclosing SOURCE and TEST
or change the fixture's ignore settings. Keep the same relative path for every check.
