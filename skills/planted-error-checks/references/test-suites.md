# Planting faults in code test suites

The same method shows which tests in a code repository earn their keep. The source code is where the
faults go, and each test is a check.

- Choose faults at random from points in the code, such as a flipped comparison, a negated condition
  or a dropped return value, so the sample holds more than the faults you thought of. Record which
  tests fail for each one.
- Judge a class of tests by the faults only it caught, as well as by its time.
- Run each code fault in a sandbox, because a fault can flip a guard in code that manages real config.
  `plant.mjs` does so by default, with `bwrap` on Linux and `sandbox-exec` on macOS, and stops where
  neither works. Pass `--network` when a test needs the network. On macOS that includes each test that
  opens a port, on localhost too. Keep `--no-sandbox` for tests that you have read and that can't harm the machine. With another
  tool, use `bwrap --ro-bind / / --dev /dev --proc /proc --tmpfs /run --tmpfs /tmp --bind <copy> <copy> --unshare-all --die-with-parent`
  and a `HOME` of its own. Without the empty `/run`, a run still reaches Docker and systemd through
  their sockets. This line leaves open what `plant.mjs` closes: sockets and named pipes elsewhere, such as
  an SSH agent's in the home folder, the kernel's keys, and `AF_VSOCK`, which leads from a virtual machine
  to its host, as from WSL to Windows. Add `--tmpfs <folder>` for each folder that holds a socket or pipe.
  The other two need a filter of system calls.
- Run the clean copy in that sandbox first and leave the tests that fail there out of every score,
  because the sandbox made them fail. With another tool, add one copy with a crash planted, which
  proves the harness sees a failure.
- A mutation tester for the language, such as StrykerJS for JavaScript, makes faults of this kind.
- For the changed lines of a diff, `plant.mjs --diff A...B` picks the faults: 30 by default, the same
  ones in each run. Three dots take what `B` changed since it left `A`. Two dots also take the lines that
  only `A` changed since, which aren't yours. Commit first, because the files have to be as they are in
  `B`. It plants in JavaScript, TypeScript and Blood only.
- In Blood, it turns decisions round and nothing else, and Blood picks the tests. Put the project's `blood` on
  `PATH` and run `blood pkg fetch` first. An error that only a test in another language gets to, by starting the
  built program, is `NOT REACHED`.
- Check the test files that it names on stderr, and name better or faster ones with `--test=FILE`. A test
  that compares a file's text or checksum catches every fault without running the code, so name another one.
- In a large repository, read the estimate that it prints first and pass `--limit=N` when 30 faults take
  too long. Say the limit beside the score.
- `--seconds=N` ends the run after about N seconds and counts the rest as not tried. `--results=FILE` writes the
  outcome of each fault as JSON, with the version of each file that was tested, for a program that reads it.
- The score never covers a deleted line, also when the diff adds others. The tool names on stderr the places
  that only lose code. Where the diff removes a guard, plant a fault of your own.
- Choose faults of your own from the diff, with one plant for each of these:
  each branch the change adds; each failure of each call that leaves the process, such as a
  subprocess, the network or a file another program writes; each point where the code can be
  killed, refused or throw, with a test that asserts a non-zero exit and leftovers that the next run
  cannot read as success; and, for each guard, swapped same-type arguments, changed constants just
  either side of each boundary, removed list members, reordered statements, and a synthetic
  sensitive value leaked to output.
- When a stand-in for a command passes calls on to the real program, give it that program's absolute path,
  let it refuse to start itself, and put a time limit on the run. A stand-in that finds itself on `PATH`
  starts copies until the memory is full.
- Map claimed behaviors to faults. Vary spelling and normalization, break set construction, test
  both directions separately, and remove cleanup. Name claims left untested.
- For the faults you choose yourself, run this skill's `scripts/plant.mjs`, by its absolute path. Write
  its plant file in your scratch folder, because it serves this one run. With ROOT, a relative SOURCE
  and TEST start there:

  ```bash
  bun --no-env-file --config=/dev/null ~/.agents/skills/planted-error-checks/scripts/plant.mjs src/price.ts src/price.test.ts <scratch>/plants.json .
  ```

  Run it with `--help` first, which gives the plant file's format, the kinds of test file it takes, how it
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
  code and each plant is MISSED. The tool runs a Python test with ROOT's `.venv` when there is one, and
  `--python=PROGRAM` names another. It doesn't run pytest.

## Prove that the checker saw the file

`plant.mjs` doesn't stop when a custom test script ran no test, because such a script can
report results without printing a count. For a lint check, pass `--lint-control=RULE` before SOURCE,
as `--help` describes. For the rule `no-debugger`, the known violation in the plant file can be
`["no-debugger", "return 42;", "debugger; return 42;"]`. Include the plants to score as usual.

Have TEST translate the linter's diagnostic for that rule and file to the `FAIL` line that `--help`
gives, such as `FAIL  no-debugger  src/value.ts`. Reserve exit 2 for checker errors.
For each scored change, report the rule that fired on the same path. A checker error or
a diagnostic on another file alone counts as a crash and earns no credit. If an ignore pattern
still matches a subdirectory of the copy, use the smallest self-contained ROOT enclosing SOURCE and TEST
or change the fixture's ignore settings. Keep the same relative path for every check.
