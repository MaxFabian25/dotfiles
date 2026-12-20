import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import { createRequire } from "node:module";
import * as os from "node:os";
import * as path from "node:path";
import { Effect, Layer, Option } from "effect";
import { recordingStdio, splitLines } from "../src/lib/cli.ts";
import {
  cloneSnapshot,
  estimate,
  fixed1,
  Machine,
  main,
} from "../src/planted-error-checks/scripts/plant.ts";
import { groupMemory } from "../src/planted-error-checks/scripts/memory.ts";

const REPO = path.resolve(import.meta.dir, "../../..");
const SCRIPT = path.join(
  REPO,
  "packages/skills/src/planted-error-checks/scripts/plant.ts",
);
const BUNDLE = path.join(REPO, "skills/planted-error-checks/scripts/plant.mjs");
const resolveOxlintBin = () => {
  const direct = path.join(REPO, "node_modules/oxlint/bin/oxlint");
  if (fs.existsSync(direct)) {
    return direct;
  }
  // Why: Bun isolated workspaces bundle oxlint under effect-config rather than hoisting it at repo root.
  const realEffectConfig = fs.realpathSync(
    path.join(REPO, "node_modules/effect-config/package.json"),
  );
  const oxlintPkg = createRequire(realEffectConfig).resolve(
    "oxlint/package.json",
  );
  return path.join(path.dirname(oxlintPkg), "bin/oxlint");
};
const PYTHON = Bun.which(process.platform === "win32" ? "python" : "python3");
const withPython = PYTHON === null ? test.skip : test;
const unix = process.platform === "win32" ? test.skip : test;

// The fixtures of the Python script's own tests, so the port is held to the lines that script printed.
const SOURCE =
  'def double(number):\n    return number * 2\n\n\ndef label(number):\n    return f"n={number}"\n';
const TEST =
  "from pathlib import Path\nimport sys\nimport unittest\nsys.path.insert(0, str(Path(__file__).parent))\n" +
  "from value import double\n\n\nclass Value(unittest.TestCase):\n" +
  "    def test_double(self):\n        self.assertEqual(double(3), 6)\n\n\nunittest.main()\n";
const CHECKS =
  "from pathlib import Path\nimport sys\nsys.path.insert(0, str(Path(__file__).parent))\n" +
  "from value import double, label\n\nevidence = Path(sys.argv[1])\nevidence.mkdir()\n" +
  'print("ERROR: the fixture was slow to answer")  # a line of its own, not a failed test\n' +
  'checks = [("doubles a number", double(3) == 6, f"got {double(3)}"), ("labels", label(1) == "n=1", ""),\n' +
  '          ("takes its second argument", sys.argv[2:] == ["--strict"], str(sys.argv[2:])),\n' +
  '          ("its folder is outside the copy", not evidence.resolve().is_relative_to(Path.cwd()), "")]\n' +
  "for name, passed, detail in checks:\n" +
  '    print(f"{\'PASS\' if passed else \'FAIL\'}  {name}" + ("" if passed else f"  {detail}"))\n' +
  "sys.exit(not all(passed for _, passed, _ in checks))\n";

// The same project in TypeScript, for the runs that need no Python.
const TS_SOURCE =
  "export const double = (n: number) => n * 2;\nexport const label = (n: number) => `n=${n}`;\n";
const TS_TEST =
  'import { expect, test } from "bun:test";\nimport { double } from "./value.ts";\n' +
  'test("doubles", () => {\n  expect(double(3)).toBe(6);\n});\ntest("runs", () => {});\n';
const TS_CHECKS =
  'import * as fs from "node:fs";\nimport * as path from "node:path";\nimport { double, label } from "./value.ts";\n' +
  "const evidence = process.argv[2] ?? '';\nfs.mkdirSync(evidence);\n" +
  'console.log("ERROR: the fixture was slow to answer");\n' +
  "const checks: Array<[string, boolean, string]> = [\n" +
  '  ["doubles a number", double(3) === 6, `got ${double(3)}`],\n  ["labels", label(1) === "n=1", ""],\n' +
  '  ["takes its second argument", JSON.stringify(process.argv.slice(3)) === \'["--strict"]\', ""],\n' +
  '  ["its folder is outside the copy", path.relative(process.cwd(), path.resolve(evidence)).startsWith(".."), ""],\n];\n' +
  'for (const [name, passed, detail] of checks) console.log(`${passed ? "PASS" : "FAIL"}  ${name}` + (passed ? "" : `  ${detail}`));\n' +
  "process.exit(checks.every(([, passed]) => passed) ? 0 : 1);\n";
const TRIPLED = ["triples", "number * 2", "number * 3"];
const TS_TRIPLED = ["triples", "n * 2", "n * 3"];
const ABSENT = ["absent", "number * 4", "x"];

let base = "";
let root = "";

beforeEach(() => {
  base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "plant-test-")));
  root = path.join(base, "project");
  fs.mkdirSync(path.join(root, "code"), { recursive: true });
  fs.writeFileSync(path.join(root, "code/value.py"), SOURCE);
  fs.writeFileSync(path.join(root, "code/test_value.py"), TEST);
  fs.writeFileSync(path.join(root, "code/value.ts"), TS_SOURCE);
  fs.writeFileSync(path.join(root, "code/value.test.ts"), TS_TEST);
});

afterEach(() => {
  fs.rmSync(base, { recursive: true, force: true });
});

const isThere = (pid: number) => {
  try {
    return process.kill(pid, 0);
  } catch {
    return false;
  }
};

const writePlants = (plants: unknown) => {
  const file = path.join(base, "plants.json");
  fs.rmSync(file, { force: true });
  if (plants !== null) {
    fs.writeFileSync(
      file,
      typeof plants === "string" ? plants : JSON.stringify(plants),
    );
  }
  return file;
};

// The caller's environment with these variables added. A caller that adds any lacks NO_COLOR, as a session that
// forces colour does.
const callerEnvironment = (added?: Record<string, string>) => {
  const environment: Record<string, string | undefined> = {
    ...process.env,
    ...added,
  };
  if (added !== undefined) {
    delete environment["NO_COLOR"];
  }
  return environment;
};

// Runs the script as a caller does, on a plants file that holds this list, this text or, for null, on none.
const plant = (
  plants: unknown,
  rest: ReadonlyArray<string> = [],
  options: {
    test?: string;
    source?: string;
    script?: string;
    env?: Record<string, string>;
  } = {},
) => {
  const file = writePlants(plants);
  const done = Bun.spawnSync(
    [
      process.execPath,
      "--no-env-file",
      options.script ?? SCRIPT,
      path.join(root, "code", options.source ?? "value.py"),
      path.join(root, "code", options.test ?? "test_value.py"),
      file,
      ...rest,
    ],
    { env: callerEnvironment(options.env), stdout: "pipe", stderr: "pipe" },
  );
  return {
    status: done.exitCode,
    lines: splitLines(done.stdout.toString()),
    error: done.stderr.toString(),
  };
};

// Runs main in this process on a stand-in machine, with stdout and stderr in one list in the order written.
const plantWith = async (
  plants: unknown,
  machine: Partial<Machine["Service"]>,
  options: {
    test?: string;
    source?: string;
    flags?: ReadonlyArray<string>;
  } = {},
) => {
  const file = writePlants(plants);
  const stdio = recordingStdio();
  const layer = Layer.succeed(
    Machine,
    Machine.of({
      loadAverage: () => Option.some(0.5),
      cpuCount: () => Option.some(4),
      groupMemory: groupMemory(),
      limitSeconds: 1800,
      floorSeconds: 120,
      floorBytes: 2e9,
      environment: { ...process.env },
      ...machine,
    }),
  );
  const status = await Effect.runPromise(
    main([
      ...(options.flags ?? []),
      path.join(root, "code", options.source ?? "value.ts"),
      path.join(root, "code", options.test ?? "value.test.ts"),
      file,
    ]).pipe(Effect.provide(Layer.merge(layer, stdio.layer))),
  );
  return { status, lines: splitLines(stdio.text()) };
};

describe("baseline coverage", () => {
  const ts = { source: "value.ts", test: "value.test.ts" };
  const empty = "No tests ran: check the filter and ignored paths.";

  withPython("an empty unittest selection stops before scoring", () => {
    const result = plant([TRIPLED], ["--", "-k", "unmatched"]);
    expect([result.status, result.lines]).toEqual([2, []]);
    expect(result.error).toContain(empty);
  });

  for (const [label, runner] of [
    ["native exit", "unittest.main()"],
    ["exit 5", "unittest.main(exit=False)\nsys.exit(5)"],
    ["exit disabled", "unittest.main(exit=False)"],
  ] as const) {
    withPython(
      `a unittest setup error keeps its traceback at zero tests (${label})`,
      () => {
        fs.writeFileSync(
          path.join(root, "code/test_value.py"),
          TEST.replace(
            "    def test_double",
            '    @classmethod\n    def setUpClass(cls):\n        raise RuntimeError("fixture could not start")\n\n    def test_double',
          ).replace("unittest.main()", runner),
        );
        const result = plant([TRIPLED]);
        expect([result.status, result.lines]).toEqual([2, []]);
        expect(result.error).toContain("RuntimeError: fixture could not start");
        expect(result.error).not.toContain(empty);
      },
    );
  }

  const forced = { ...ts, env: { FORCE_COLOR: "1" } };
  for (const [label, file, args] of [
    ["skipped", TS_TEST.replaceAll("test(", "test.skip("), []],
    ["unmatched", TS_TEST, ["--", "-t", "absent", "--pass-with-no-tests"]],
  ] as const) {
    test(`Bun with forced colour stops on ${label} tests`, () => {
      fs.writeFileSync(path.join(root, "code/value.test.ts"), file);
      const result = plant([TS_TRIPLED], args, forced);
      expect([result.status, result.lines]).toEqual([2, []]);
      expect(result.error).toContain(empty);
    });
  }

  test("Bun with forced colour still names the failing test", () => {
    const result = plant([TS_TRIPLED], [], forced);
    expect([result.status, result.lines]).toEqual([
      0,
      ["CAUGHT triples: doubles failed", "1 of 1 plants caught"],
    ]);
  });

  test("Bun must execute a test, including when a filter matches nothing", () => {
    expect(plant([TS_TRIPLED], ["--", "-t", "doubles"], ts).status).toBe(0);
    for (const [file, args] of [
      [TS_TEST, ["--", "-t", "unmatched"]],
      ["export const empty = true;", []],
      [TS_TEST.replaceAll("test(", "test.skip("), []],
    ] as const) {
      fs.writeFileSync(path.join(root, "code/value.test.ts"), file);
      const result = plant([TS_TRIPLED], args, ts);
      expect([result.status, result.lines]).toEqual([2, []]);
      expect(result.error).toContain(empty);
    }
  });

  test("Bun preserves the failure when every selected test fails", () => {
    fs.writeFileSync(
      path.join(root, "code/value.ts"),
      TS_SOURCE.replace("n * 2", "n * 4"),
    );
    const result = plant([TS_TRIPLED], ["--", "-t", "doubles"], ts);
    expect([result.status, result.lines]).toEqual([2, []]);
    expect(result.error).toContain("(fail) doubles");
    expect(result.error).not.toContain(empty);
  });

  const lint = { source: ".ignored/value.ts", test: ".ignored/lint.ts" };
  const control = ["no-debugger", "n * 2", "{ debugger; return n * 2; }"];
  const cases = [TS_TRIPLED, control];
  const flag = ["--lint-control=no-debugger"];
  const setup = (checker: string) => {
    const dir = path.join(root, "code/.ignored");
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "value.ts"), TS_SOURCE);
    fs.writeFileSync(path.join(dir, "lint.ts"), checker);
    fs.writeFileSync(path.join(dir, ".oxlintrc.json"), "{}");
  };

  test("a real lint control runs in a visible copy before scoring only the remaining plants", () => {
    setup(String.raw`
      import { basename } from "node:path";
      if (basename(process.cwd()).startsWith(".")) process.exit(0);
      const run = Bun.spawnSync([process.execPath, "--no-env-file", process.argv[2],
        "--format", "unix", "-c", ".oxlintrc.json", "-D", "no-debugger", "value.ts"], {timeout: 10000});
      if (/^value\.ts:.*eslint\(no-debugger\)/m.test(run.stdout.toString())) console.log("FAIL  no-debugger  value.ts");
      console.error(run.stderr.toString());
      process.exit(run.exitCode ?? 2);
    `);
    const result = plant(cases, [...flag, "--", resolveOxlintBin()], lint);
    expect([result.status, result.lines], result.error).toEqual([
      1,
      ["MISSED triples", "0 of 1 plants caught"],
    ]);
    expect(result.error).toContain("Verified lint control");
  }, 30000);

  test("after the control, only an exit-one diagnostic on the tested path earns credit", () => {
    for (const [status, target] of [
      [2, "value.ts"],
      [1, "other.ts"],
      [1, "value.ts"],
    ] as const) {
      setup(`const source = await Bun.file("value.ts").text();
        if (source.includes("debugger")) {
          console.log("FAIL  no-debugger  value.ts"); process.exit(1);
        }
        if (source.includes("n * 3")) {
          console.log("FAIL  no-triples  ${target}"); process.exit(${String(status)});
        }`);
      const result = plant(cases, flag, lint);
      const caught = status === 1 && target === "value.ts";
      expect(result.error).toContain("Verified lint control");
      expect(result.status).toBe(caught ? 0 : 1);
      expect(result.lines[0]).toStartWith(
        caught ? "CAUGHT triples" : "CRASHED triples",
      );
      expect(result.lines[1]).toBe(
        caught ? "1 of 1 plants caught" : "0 of 1 plants caught",
      );
    }
  }, 30000);

  test("a silent, misdirected or broken checker cannot earn a score", () => {
    for (const [status, message] of [
      [0, ""],
      [1, "FAIL  no-debugger  other.ts"],
      [1, "FAIL  wrong  value.ts"],
      [2, "FAIL  no-debugger  value.ts"],
      [1, "checker crashed"],
    ] as const) {
      setup(`if ((await Bun.file("value.ts").text()).includes("debugger")) {
        console.log(${JSON.stringify(message)}); process.exit(${String(status)}); }`);
      const result = plant(cases, flag, lint);
      expect([result.status, result.lines]).toEqual([2, []]);
      expect(result.error).toContain("Lint control failed");
      if (message) expect(result.error).toContain(message);
    }
    for (const invalid of [
      [control],
      [TS_TRIPLED],
      [...cases, control],
      [TS_TRIPLED, ["no-debugger", "missing", "new"]],
    ]) {
      expect(plant(invalid, flag, lint).status).toBe(2);
    }
  }, 30000);
});

describe("plant figures", () => {
  test("the estimate multiplies the figures it prints", () => {
    expect(estimate(0.26, Option.some(0.14), 2, 3)).toBe(
      "The unchanged copy took 0.3 s, so 2 plants should take about 0.6 s (1 more will not apply). " +
        "It used 0.1 CPU seconds, so they should use about 0.2.",
    );
    expect(estimate(0.26, Option.none(), 2, 2)).toBe(
      "The unchanged copy took 0.3 s, so 2 plants should take about 0.6 s. " +
        "This system counts no CPU time of child processes.",
    );
  });

  test("one decimal rounds as Python's format does, an exact tie to the even digit", () => {
    expect(
      [0.25, 0.75, 1.25, 0.35, 0.15, 2.05, 23.5, 0.04].map(fixed1),
    ).toEqual(["0.2", "0.8", "1.2", "0.3", "0.1", "2.0", "23.5", "0.0"]);
  });
});

describe("plant with Python tests", () => {
  withPython(
    "each plant is caught, missed or not applied and the source stays as it was",
    () => {
      const relabelled = ["relabels", "n={number}", "N={number}"];
      const first = plant([
        TRIPLED,
        relabelled,
        ABSENT,
        ["twice", "number", "x"],
        ["same", "number * 2", "number * 2"],
      ]);
      expect(first.status).toBe(1);
      expect(first.lines).toEqual([
        "CAUGHT triples: test_double failed",
        "MISSED relabels",
        "NOT APPLIED absent: the text to replace occurs 0 times",
        "NOT APPLIED twice: the text to replace occurs 4 times",
        "NOT APPLIED same: the text to replace occurs 1 times and the plant changes nothing",
        "1 of 5 plants caught",
      ]);
      expect(fs.readFileSync(path.join(root, "code/value.py"), "utf8")).toBe(
        SOURCE,
      );
      const rooted = plant([TRIPLED], [root]);
      expect([rooted.status, rooted.lines]).toEqual([
        0,
        ["CAUGHT triples: test_double failed", "1 of 1 plants caught"],
      ]);
      expect(plant([relabelled]).status).toBe(1);
    },
  );

  withPython(
    "a test gets the arguments after two dashes with a fresh folder for each run",
    () => {
      fs.writeFileSync(path.join(root, "code/test_checks.py"), CHECKS);
      const both = [
        "relabels and triples",
        'return number * 2\n\n\ndef label(number):\n    return f"n={number}"',
        'return number * 3\n\n\ndef label(number):\n    return f"N={number}"',
      ];
      const run = plant([TRIPLED, both], ["--", "{fresh}", "--strict"], {
        test: "test_checks.py",
      });
      expect([run.status, run.lines], run.error).toEqual([
        0,
        [
          "CAUGHT triples: doubles a number failed",
          "CAUGHT relabels and triples: doubles a number, labels failed",
          "2 of 2 plants caught",
        ],
      ]);
      const bare = plant([TRIPLED], [], { test: "test_checks.py" });
      expect([bare.status, bare.lines]).toEqual([2, []]);
      expect(bare.error).toContain("IndexError");
      const renamed = path.join(base, "fresh");
      fs.renameSync(root, renamed);
      root = renamed;
      const fresh = plant([TRIPLED], [root, "--", "{fresh}", "--strict"], {
        test: "test_checks.py",
      });
      expect([fresh.status, fresh.lines]).toEqual([
        0,
        ["CAUGHT triples: doubles a number failed", "1 of 1 plants caught"],
      ]);
    },
  );

  withPython(
    "a unittest run that also prints a FAIL line names only its failed tests",
    () => {
      const printing = TEST.replace(
        "        self.assert",
        '        print("FAIL  printed by the test")\n        self.assert',
      ).replace(
        "\n\n\nunittest.main()",
        "\n\n    def test_runs(self):\n        pass\n\n\nunittest.main()",
      );
      fs.writeFileSync(path.join(root, "code/test_value.py"), printing);
      const run = plant([TRIPLED]);
      expect([run.status, run.lines]).toEqual([
        0,
        ["CAUGHT triples: test_double failed", "1 of 1 plants caught"],
      ]);
    },
  );

  withPython(
    "a caught plant names its failed test in a session that forces colour",
    () => {
      const child =
        '        child = subprocess.run([sys.executable, "-c", "1/0"], capture_output=True, text=True)\n' +
        '        self.assertNotIn("\\x1b[", child.stderr)\n        self.assert';
      fs.writeFileSync(
        path.join(root, "code/test_value.py"),
        "import subprocess\n" + TEST.replace("        self.assert", child),
      );
      const env: Record<string, string> = {
        FORCE_COLOR: "1",
        PYTHON_COLORS: "1",
      };
      const run = plant([TRIPLED], [], { env });
      expect([run.status, run.lines], run.error).toEqual([
        0,
        ["CAUGHT triples: test_double failed", "1 of 1 plants caught"],
      ]);
    },
  );

  withPython(
    "a plant that crashes the checker before any test fails is crashed and not caught",
    () => {
      fs.writeFileSync(path.join(root, "code/test_checks.py"), CHECKS);
      const breaks = [
        "breaks the syntax",
        "def double(number):",
        "def double(number:",
      ];
      for (const [testFile, rest, failed] of [
        ["test_value.py", [], "test_double"],
        ["test_checks.py", ["--", "{fresh}", "--strict"], "doubles a number"],
      ] as const) {
        const run = plant([breaks, TRIPLED], rest, { test: testFile });
        expect([run.status, run.lines.slice(1)], run.error).toEqual([
          1,
          [`CAUGHT triples: ${failed} failed`, "1 of 2 plants caught"],
        ]);
        expect(run.lines[0]).toMatch(
          /^CRASHED breaks the syntax: no test failed, the run ended with: SyntaxError: /,
        );
      }
    },
  );

  withPython(
    "a failing unchanged copy or a file outside the root stops before any plant",
    () => {
      const tripled = ["triples", "number * 5", "number * 3"];
      const outside = plant([tripled], [path.join(root, "code/missing")]);
      expect([outside.status, outside.lines]).toEqual([2, []]);
      expect(outside.error).toContain("is no file under");
      fs.writeFileSync(
        path.join(root, "code/value.py"),
        SOURCE.replace("* 2", "* 5"),
      );
      const failing = plant([tripled]);
      expect([failing.status, failing.lines]).toEqual([2, []]);
      expect(failing.error).toContain("the unchanged copy fails");
      expect(failing.error).toContain("exited 1 and ended with:");
      expect(failing.error).toContain("AssertionError: 15 != 6");
    },
  );

  withPython(
    "copies leave out .git unless kept, and a linked worktree cannot keep it",
    () => {
      if (Bun.which("git") === null) {
        return;
      }
      const listing =
        '        listed = subprocess.run(["git", "ls-files", "value.py"], capture_output=True, text=True)\n' +
        '        self.assertEqual(listed.stdout, "value.py\\n", listed.stderr)\n        self.assert';
      fs.writeFileSync(
        path.join(root, "code/test_value.py"),
        "import subprocess\n" + TEST.replace("        self.assert", listing),
      );
      for (const args of [
        ["init", "-q"],
        ["add", "-A"],
      ]) {
        Bun.spawnSync(["git", "-C", root, ...args]);
      }
      const without = plant([TRIPLED], [root]);
      expect([without.status, without.lines]).toEqual([2, []]);
      expect(without.error).toContain("the unchanged copy fails");
      const kept = plant([TRIPLED], [root, "--keep-git"]);
      expect([kept.status, kept.lines], kept.error).toEqual([
        0,
        ["CAUGHT triples: test_double failed", "1 of 1 plants caught"],
      ]);
      const linked = path.join(base, "linked");
      fs.cpSync(path.join(root, "code"), path.join(linked, "code"), {
        recursive: true,
      });
      fs.writeFileSync(
        path.join(linked, ".git"),
        `gitdir: ${path.join(root, ".git")}\n`,
      );
      root = linked;
      const refused = plant([TRIPLED], [linked, "--keep-git"]);
      expect([refused.status, refused.lines]).toEqual([2, []]);
      expect(refused.error).toContain("is a file, as in a linked worktree");
    },
  );
});

describe("plant with Bun tests", () => {
  test("a bun test file's failed tests are named and the source stays as it was", () => {
    const run = plant(
      [TS_TRIPLED, ["relabels", "n=${n}", "N=${n}"], ["absent", "n * 4", "x"]],
      [],
      {
        source: "value.ts",
        test: "value.test.ts",
      },
    );
    expect([run.status, run.lines], run.error).toEqual([
      1,
      [
        "CAUGHT triples: doubles failed",
        "MISSED relabels",
        "NOT APPLIED absent: the text to replace occurs 0 times",
        "1 of 3 plants caught",
      ],
    ]);
    expect(fs.readFileSync(path.join(root, "code/value.ts"), "utf8")).toBe(
      TS_SOURCE,
    );
  });

  test("a script of its own making gets the arguments after two dashes and a fresh folder", () => {
    fs.writeFileSync(path.join(root, "code/checks.ts"), TS_CHECKS);
    const run = plant(
      [TS_TRIPLED, ["relabels", "`n=${n}`", "`N=${n}`"]],
      ["--", "{fresh}", "--strict"],
      {
        source: "value.ts",
        test: "checks.ts",
      },
    );
    expect([run.status, run.lines], run.error).toEqual([
      0,
      [
        "CAUGHT triples: doubles a number failed",
        "CAUGHT relabels: labels failed",
        "2 of 2 plants caught",
      ],
    ]);
  });

  test("a plant that breaks the import crashes the checker and is not caught", () => {
    fs.writeFileSync(path.join(root, "code/checks.ts"), TS_CHECKS);
    const run = plant(
      [
        ["breaks the export", "export const double", "const double"],
        TS_TRIPLED,
      ],
      ["--", "{fresh}", "--strict"],
      {
        source: "value.ts",
        test: "checks.ts",
      },
    );
    expect([run.status, run.lines.slice(1)], run.error).toEqual([
      1,
      ["CAUGHT triples: doubles a number failed", "1 of 2 plants caught"],
    ]);
    expect(run.lines[0]).toMatch(
      /^CRASHED breaks the export: no test failed, the run ended with: /,
    );
  });

  test("a plants file that is missing, malformed or empty stops with the reason", () => {
    for (const plants of [
      [],
      [["two", "parts"]],
      [["label", "old", 3]],
      { label: ["old", "new"] },
    ]) {
      const run = plant(plants);
      expect([run.status, run.lines]).toEqual([2, []]);
      expect(run.error).toContain(
        "must hold a list of at least one [label, old, new]",
      );
    }
    for (const text of [null, '[["label", "old"']) {
      const run = plant(text);
      expect([run.status, run.lines]).toEqual([2, []]);
      expect(run.error).toContain("plants.json: ");
    }
  });

  test("the wrong number of arguments prints the usage and exits 2", () => {
    for (const script of [SCRIPT, BUNDLE]) {
      const done = Bun.spawnSync([
        process.execPath,
        "--no-env-file",
        script,
        "--help",
      ]);
      expect(done.exitCode).toBe(2);
      expect(done.stderr.toString()).toContain(
        "Usage: bun --no-env-file --config=/dev/null plant.mjs",
      );
      expect(done.stderr.toString()).toContain(
        "On native Windows, use --config=NUL.",
      );
    }
  });

  test("a source that is not UTF-8 or a root that cannot be copied stops with the reason", () => {
    if (process.platform !== "win32") {
      Bun.spawnSync(["mkfifo", path.join(root, "code/pipe")]);
      const piped = plant([TS_TRIPLED], [], {
        source: "value.ts",
        test: "value.test.ts",
      });
      expect([piped.status, piped.lines]).toEqual([2, []]);
      expect(piped.error).toMatch(
        /^no copy of .*code could run with .*value\.ts: .*pipe/m,
      );
      fs.rmSync(path.join(root, "code/pipe"));
    }
    fs.writeFileSync(
      path.join(root, "code/value.ts"),
      Buffer.concat([
        Buffer.from("// caf\xe9\n", "latin1"),
        Buffer.from(TS_SOURCE),
      ]),
    );
    const run = plant([TS_TRIPLED], [], {
      source: "value.ts",
      test: "value.test.ts",
    });
    expect([run.status, run.lines]).toEqual([2, []]);
    expect(run.error).toMatch(
      /^no copy of .* could run with .*value\.ts: 'utf-8' codec can't decode/m,
    );
  });

  unix(
    "the test runs at a priority ten steps lower than the script's caller",
    () => {
      const expected = os.getPriority() + 10;
      if (expected > 19) {
        return;
      }
      fs.writeFileSync(
        path.join(root, "code/priority.ts"),
        'import * as os from "node:os";\nprocess.exit(os.getPriority() === Number(process.argv[2]) ? 0 : 1);\n',
      );
      const run = plant([["absent", "n * 4", "x"]], ["--", String(expected)], {
        source: "value.ts",
        test: "priority.ts",
      });
      expect([run.status, run.lines], run.error).toEqual([
        1,
        [
          "NOT APPLIED absent: the text to replace occurs 0 times",
          "0 of 1 plants caught",
        ],
      ]);
    },
  );

  test("a load above the CPU count warns once at start and the run goes on", async () => {
    const busy = await plantWith([TS_TRIPLED], {
      loadAverage: () => Option.some(23.5),
      cpuCount: () => Option.some(22),
    });
    expect([busy.status, busy.lines.slice(2)]).toEqual([
      0,
      ["CAUGHT triples: doubles failed", "1 of 1 plants caught"],
    ]);
    expect(busy.lines[0]).toContain("The 1-minute load is 23.5 on 22 CPUs");
    expect(busy.lines[0]).toContain("omarchy-run");
    expect(busy.lines[0]).toContain("nice -n 19 with fewer workers");
    expect(busy.lines[1]).toMatch(/^The unchanged copy took /);
    for (const machine of [
      { loadAverage: () => Option.some(22), cpuCount: () => Option.some(22) },
      { loadAverage: () => Option.none<number>() },
      {
        loadAverage: () => Option.some(99),
        cpuCount: () => Option.none<number>(),
      },
    ]) {
      const quiet = await plantWith([TS_TRIPLED], machine);
      expect([quiet.status, quiet.lines.slice(1)]).toEqual([
        0,
        ["CAUGHT triples: doubles failed", "1 of 1 plants caught"],
      ]);
      expect(quiet.lines[0]).toMatch(/^The unchanged copy took /);
    }
  });

  test("a plant whose test runs past the limit is not caught and the next plant still runs", async () => {
    const hangs = ["hangs", "n * 2;\n", "n * 2;\nawait Bun.sleep(60_000);\n"];
    const run = await plantWith([hangs, TS_TRIPLED], { limitSeconds: 3 });
    expect([run.status, run.lines.slice(1)]).toEqual([
      1,
      [
        "TIMED OUT hangs: the run took more than 3 s and named no failed test, so it doesn't count as caught",
        "CAUGHT triples: doubles failed",
        "1 of 2 plants caught",
      ],
    ]);
  });

  test("an endless loop is stopped after a limit taken from the unchanged copy, long before 30 minutes", async () => {
    const run = await plantWith(
      [["loops", "n * 2;\n", "n * 2;\nfor (;;) {}\n"]],
      { floorSeconds: 2 },
    );
    const [, loops = "", score] = run.lines;
    const seconds =
      /^TIMED OUT loops: the run took more than (\d+) s and /.exec(loops);
    expect([run.status, score]).toEqual([1, "0 of 1 plants caught"]);
    expect(Number(seconds?.[1])).toBeGreaterThanOrEqual(2);
    expect(Number(seconds?.[1])).toBeLessThan(120);
  });

  test("a log line of the code is no failed test when the limit stops the run", async () => {
    fs.writeFileSync(
      path.join(root, "code/check.ts"),
      'import { double } from "./value.ts";\nconsole.log(double(3) === 6 ? "PASS  doubles" : "FAIL  doubles");\n',
    );
    const run = await plantWith(
      [
        [
          "retries for ever",
          "n * 2;\n",
          'n * 2;\nconsole.log("ERROR: failed, retrying");\nfor (;;) {}\n',
        ],
      ],
      { limitSeconds: 2 },
      { test: "check.ts" },
    );
    expect([run.status, run.lines.slice(1)]).toEqual([
      1,
      [
        "TIMED OUT retries for ever: the run took more than 2 s and named no failed test, so it doesn't count as caught",
        "0 of 1 plants caught",
      ],
    ]);
  });

  test("a stopped run isn't caught by a name that the unchanged copy printed too", async () => {
    fs.writeFileSync(
      path.join(root, "code/value.test.ts"),
      'import { expect, test } from "bun:test";\nimport { double } from "./value.ts";\n' +
        'test("retries", () => {\n  console.log("(fail) retry 1 of 3");\n});\n' +
        'test("answers", () => new Promise<void>((done) => { if (double(3) === 6) done(); }), 60_000);\n',
    );
    const run = await plantWith([["triples", "n * 2", "n * 3"]], {
      limitSeconds: 3,
    });
    expect([run.status, run.lines.slice(1)]).toEqual([
      1,
      [
        "TIMED OUT triples: the run took more than 3 s and named no failed test, so it doesn't count as caught",
        "0 of 1 plants caught",
      ],
    ]);
  });

  test("no log line makes a stopped unittest file count as caught", async () => {
    const retry = (line: string) => [
      `logs ${line}`,
      "return number * 2",
      `print("${line}", flush=True)\n    while True: pass`,
    ];
    const lines = ["ERROR: request", "FAIL: request", "FAIL  request"];
    const run = await plantWith(
      lines.map(retry),
      { limitSeconds: 3 },
      { source: "value.py", test: "test_value.py" },
    );
    expect([run.status, run.lines.slice(1)]).toEqual([
      1,
      [
        ...lines.map(
          (line) =>
            `TIMED OUT logs ${line}: the run took more than 3 s, so it doesn't count as caught`,
        ),
        "0 of 3 plants caught",
      ],
    ]);
  }, 60_000);

  test("a linter that was stopped never counts as caught", async () => {
    fs.writeFileSync(
      path.join(root, "code/lint.ts"),
      `const source = await Bun.file("value.ts").text();
      if (source.includes("debugger")) { console.log("FAIL  no-debugger  value.ts"); process.exit(1); }
      if (source.includes("n * 3")) { console.log("FAIL  no-triples  value.ts"); for (;;) Bun.sleepSync(100); }`,
    );
    const run = await plantWith(
      [["no-debugger", "n * 2;", "n * 2; debugger;"], TS_TRIPLED],
      { limitSeconds: 3 },
      { test: "lint.ts", flags: ["--lint-control=no-debugger"] },
    );
    expect([run.status, run.lines.slice(-2)]).toEqual([
      1,
      [
        "TIMED OUT triples: the run took more than 3 s, so it doesn't count as caught",
        "0 of 1 plants caught",
      ],
    ]);
    // A linter has nothing to say about a clean file.
    expect(run.lines.join("\n")).not.toContain("printed nothing");
  }, 60_000);

  unix(
    "a script that is stopped while it copies the project leaves nothing behind",
    async () => {
      const tmp = path.join(base, "tmp");
      fs.mkdirSync(tmp);
      for (let n = 0; n < 2_000; n++)
        fs.writeFileSync(path.join(root, `code/file-${String(n)}.txt`), "");
      const script = Bun.spawn(
        [
          process.execPath,
          "--no-env-file",
          SCRIPT,
          path.join(root, "code/value.ts"),
          path.join(root, "code/value.test.ts"),
          writePlants([TS_TRIPLED]),
        ],
        {
          env: { ...process.env, TMPDIR: tmp },
          stdout: "ignore",
          stderr: "ignore",
        },
      );
      while (fs.readdirSync(tmp).length === 0) await Bun.sleep(1);
      script.kill("SIGINT");
      expect(await script.exited).toBe(130);
      expect(fs.readdirSync(tmp)).toEqual([]);
    },
    60_000,
  );

  unix(
    "a stopped script ends the test it runs and leaves no copies behind",
    async () => {
      const tmp = path.join(base, "tmp");
      const started = path.join(base, "started");
      fs.mkdirSync(tmp);
      const loops = [
        "loops",
        "n * 2;\n",
        `n * 2;\nconst child = Bun.spawn(["sleep", "300"]);\nrequire("node:fs").writeFileSync(${JSON.stringify(started)}, \`\${process.pid} \${child.pid}.\`);\nfor (;;) Bun.sleepSync(100);\n`,
      ];
      for (const [signal, status] of [
        ["SIGINT", 130],
        ["SIGHUP", 129],
        ["SIGTERM", 143],
      ] as const) {
        const script = Bun.spawn(
          [
            process.execPath,
            "--no-env-file",
            SCRIPT,
            path.join(root, "code/value.ts"),
            path.join(root, "code/value.test.ts"),
            writePlants([loops]),
          ],
          {
            env: { ...process.env, TMPDIR: tmp },
            stdout: "ignore",
            stderr: "ignore",
          },
        );
        let pids = "";
        while (!pids.endsWith(".")) {
          await Bun.sleep(20);
          pids = fs.existsSync(started) ? fs.readFileSync(started, "utf8") : "";
        }
        fs.rmSync(started);
        // People press Ctrl-C more than once.
        script.kill(signal);
        await Bun.sleep(1);
        script.kill(signal);
        expect(await script.exited).toBe(status);
        expect(fs.readdirSync(tmp)).toEqual([]);
        // A process that was killed can take a moment to go on a busy machine.
        for (const pid of pids.slice(0, -1).split(" ")) {
          for (let waited = 0; isThere(Number(pid)) && waited < 100; waited++)
            await Bun.sleep(100);
          expect(isThere(Number(pid))).toBe(false);
        }
      }
    },
  );

  const PATH_LINE =
    "import os, sys\nsys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))\nfrom value import double\n\n";
  const TEST_FUNCTION = "def test_double():\n    assert double(3) == 6\n\n";
  const REPORTS =
    "bad = 0\nfor t in [test_double]:\n    try:\n        t(); print('PASS  ' + t.__name__)\n" +
    "    except AssertionError:\n        bad = 1; print('FAIL  ' + t.__name__)\nsys.exit(bad)\n";
  const UNITTEST_CLASS =
    "import unittest\nclass Value(unittest.TestCase):\n    def test_double(self):\n        self.assertEqual(double(3), 6)\n\n";

  const SILENT = "test_value.py printed nothing for the unchanged copy.";

  test("a Python file whose tests never run misses the plant, with a warning that says why", () => {
    for (const text of [
      TEST_FUNCTION,
      "import pytest_mock_stand_in as pytest\n" + TEST_FUNCTION,
      "from unittest import mock\n" + TEST_FUNCTION,
      "if True:\n    def test_double():\n        assert double(3) == 6\n",
      "class TestDouble:\n    def test_it(self):\n        assert double(3) == 6\n",
      "def check_double():\n    assert double(3) == 6\n",
      UNITTEST_CLASS,
    ]) {
      fs.writeFileSync(path.join(root, "code/pytest_mock_stand_in.py"), "");
      fs.writeFileSync(path.join(root, "code/test_value.py"), PATH_LINE + text);
      const run = plant([TRIPLED]);
      expect([text, run.status, run.lines.at(-1)]).toEqual([
        text,
        1,
        "0 of 1 plants caught",
      ]);
      expect(run.error).toContain(SILENT);
    }
  }, 60_000);

  test("a script that prints only what fails is used, whatever its functions are called", () => {
    const fails = "print('FAIL  doubles')\n";
    const quiet = `def test_double():\n    if double(3) != 6:\n        ${fails}        sys.exit(1)\n\n`;
    for (const text of [
      `${quiet}test_double()\n`,
      `FIXTURE = '''\ndef test_x():\n    pass\n'''\nif double(3) != 6:\n    ${fails}    sys.exit(1)\n`,
      `${quiet}if __name__ == "__main__":\n    for name, run in list(globals().items()):\n        if name.startswith("test_"):\n            run()\n`,
      `def testbed():\n    return double(3)\n\nif testbed() != 6:\n    ${fails}    sys.exit(1)\n`,
      `import io\n${UNITTEST_CLASS}tests = unittest.defaultTestLoader.loadTestsFromTestCase(Value)\nif not unittest.TextTestRunner(stream=io.StringIO()).run(tests).wasSuccessful():\n    ${fails}    sys.exit(1)\n`,
    ]) {
      fs.writeFileSync(path.join(root, "code/test_value.py"), PATH_LINE + text);
      const run = plant([TRIPLED]);
      expect([text, run.status, run.lines.at(-1)], run.error).toEqual([
        text,
        0,
        "1 of 1 plants caught",
      ]);
      expect(run.error).toContain(SILENT);
    }
  }, 60_000);

  test("a stopped Python script of its own making is caught by the failure it printed", async () => {
    fs.writeFileSync(
      path.join(root, "code/test_value.py"),
      `${PATH_LINE}if double(3) != 6:\n    print('FAIL  doubles', flush=True)\n    while True: pass\n`,
    );
    const run = await plantWith(
      [TRIPLED],
      { limitSeconds: 3 },
      { source: "value.py", test: "test_value.py" },
    );
    expect([run.status, run.lines.slice(-2)]).toEqual([
      0,
      [
        "CAUGHT triples: doubles failed, and the run was stopped because it took more than 3 s",
        "1 of 1 plants caught",
      ],
    ]);
  }, 60_000);

  test("a Python script that runs its own tests is used, whatever its functions are called", () => {
    for (const text of [
      TEST_FUNCTION + REPORTS,
      `${TEST_FUNCTION}if __name__ == "__main__":\n    ${REPORTS.trimEnd().replaceAll("\n", "\n    ")}\n`,
      "class TestCase:\n    name = 'doubles'\n\n" +
        "passed = double(3) == 6\nprint(('PASS  ' if passed else 'FAIL  ') + TestCase.name)\nsys.exit(not passed)\n",
      `${TEST_FUNCTION}${UNITTEST_CLASS}unittest.main()\n`,
    ]) {
      fs.writeFileSync(path.join(root, "code/test_value.py"), PATH_LINE + text);
      const run = plant([TRIPLED]);
      expect([text, run.status, run.lines.at(-1)], run.error).toEqual([
        text,
        0,
        "1 of 1 plants caught",
      ]);
    }
  }, 60_000);

  test("a plant that fails a test before the limit stops its run is caught", async () => {
    fs.writeFileSync(
      path.join(root, "code/value.test.ts"),
      'import { expect, test } from "bun:test";\nimport { double } from "./value.ts";\n' +
        'test("doubles", () => {\n  expect(double(3)).toBe(6);\n});\n' +
        'test("answers", () => new Promise<void>((done) => { if (double(3) === 6) done(); }), 60_000);\n',
    );
    const run = await plantWith([TS_TRIPLED], { limitSeconds: 3 });
    expect([run.status, run.lines.slice(1)]).toEqual([
      0,
      [
        "CAUGHT triples: doubles failed, and the run was stopped because it took more than 3 s",
        "1 of 1 plants caught",
      ],
    ]);
  });

  const allocates =
    "const held: Array<Uint8Array> = [];\n" +
    "while (held.length < 30) held.push(new Uint8Array(50_000_000).fill(1));\n" +
    "Bun.sleepSync(40_000);\n";
  for (const [where, code] of [
    ["the test", allocates],
    [
      "a program that the test starts",
      `Bun.spawnSync([process.execPath, "-e", ${JSON.stringify(allocates)}]);\n`,
    ],
  ] as const) {
    unix(
      `a plant that fills the memory through ${where} is stopped and the next plant still runs`,
      async () => {
        const run = await plantWith(
          [["fills", "n * 2;\n", `n * 2;\n${code}`], TS_TRIPLED],
          { floorBytes: 1e9 },
        );
        expect([run.status, run.lines.slice(1)]).toEqual([
          1,
          [
            "OUT OF MEMORY fills: the run held more than 1.0 GB of memory and named no failed test, so it doesn't count as caught",
            "CAUGHT triples: doubles failed",
            "1 of 2 plants caught",
          ],
        ]);
      },
    );
  }

  test("before the first plant the unchanged run's wall and CPU time are scaled to every plant", async () => {
    const slow = TS_TEST.replace(
      "expect(double(3)).toBe(6);",
      "await Bun.sleep(500);\n  const began = process.cpuUsage();\n" +
        "  while ((process.cpuUsage(began).user + process.cpuUsage(began).system) / 1e6 < 0.2) {}\n  expect(double(3)).toBe(6);",
    ).replace('test("doubles", () =>', 'test("doubles", async () =>');
    fs.writeFileSync(path.join(root, "code/value.test.ts"), slow);
    const run = await plantWith(
      [TS_TRIPLED, ["relabels", "n=${n}", "N=${n}"], ["absent", "n * 4", "x"]],
      {},
    );
    expect([
      run.status,
      run.lines.slice(1).map((line) => line.split(":")[0]),
    ]).toEqual([
      1,
      [
        "CAUGHT triples",
        "MISSED relabels",
        "NOT APPLIED absent",
        "1 of 3 plants caught",
      ],
    ]);
    const match =
      /^The unchanged copy took (\d+\.\d) s, so (\d+) plants should take about (\d+\.\d) s \(1 more will not apply\)\. It used (\d+\.\d) CPU seconds, so they should use about (\d+\.\d)\.$/.exec(
        run.lines[0] ?? "",
      );
    expect(match).not.toBeNull();
    const [wall, plants, allWall, cpu, allCpu] = (match ?? [])
      .slice(1)
      .map(Number);
    expect(plants).toBe(2);
    expect(wall).toBeGreaterThanOrEqual(0.7);
    expect(cpu).toBeGreaterThanOrEqual(0.2);
    expect(cpu).toBeLessThan(wall ?? 0);
    expect(Math.abs((allWall ?? 0) - 2 * (wall ?? 0))).toBeLessThan(0.05);
    expect(Math.abs((allCpu ?? 0) - 2 * (cpu ?? 0))).toBeLessThan(0.05);
  });
});

describe("multi-file isolation and copy-on-write snapshots (S06)", () => {
  const ts = { source: "value.ts", test: "value.test.ts" };

  test("plants across two files in isolated copies without modifying either source", () => {
    const extraSource = "export const triple = (n: number) => n * 3;\n";
    const multiTest =
      'import { expect, test } from "bun:test";\n' +
      'import { double } from "./value.ts";\n' +
      'import { triple } from "./extra.ts";\n' +
      'test("doubles", () => { expect(double(3)).toBe(6); });\n' +
      'test("triples", () => { expect(triple(3)).toBe(9); });\n';
    fs.writeFileSync(path.join(root, "code/extra.ts"), extraSource);
    fs.writeFileSync(path.join(root, "code/value.test.ts"), multiTest);

    const run = plant(
      [TS_TRIPLED, ["quadruples", "n * 3", "n * 4", "code/extra.ts"]],
      [root],
      ts,
    );
    expect([run.status, run.lines], run.error).toEqual([
      0,
      [
        "CAUGHT triples: doubles failed",
        "CAUGHT quadruples: triples failed",
        "2 of 2 plants caught",
      ],
    ]);
    expect(fs.readFileSync(path.join(root, "code/value.ts"), "utf8")).toBe(
      TS_SOURCE,
    );
    expect(fs.readFileSync(path.join(root, "code/extra.ts"), "utf8")).toBe(
      extraSource,
    );
  });

  test("rejects root-escaping, absolute, empty, and missing per-fault file paths", () => {
    const outside = path.join(base, "outside.ts");
    fs.writeFileSync(outside, "export const x = 1;\n");
    for (const badPath of [
      "../outside.ts",
      outside,
      "",
      "code/does-not-exist.ts",
    ]) {
      const run = plant([["bad", "1", "2", badPath]], [root], ts);
      expect([run.status, run.lines]).toEqual([2, []]);
      expect(fs.readFileSync(outside, "utf8")).toBe("export const x = 1;\n");
    }
  });

  unix(
    "rejects escaping symlinks (relative and absolute) while allowing internal symlinks",
    () => {
      const outside = path.join(base, "secret.ts");
      fs.writeFileSync(outside, "export const secret = 1;\n");

      const relEscape = path.join(root, "code/rel-escape.ts");
      fs.symlinkSync("../../secret.ts", relEscape);
      const relRun = plant([TS_TRIPLED], [root], ts);
      expect([relRun.status, relRun.lines]).toEqual([2, []]);
      expect(relRun.error).toContain("escaping symlink");
      expect(fs.readFileSync(outside, "utf8")).toBe(
        "export const secret = 1;\n",
      );
      fs.rmSync(relEscape);

      const absEscape = path.join(root, "code/abs-escape.ts");
      fs.symlinkSync(path.join(root, "code/value.ts"), absEscape);
      const absRun = plant([TS_TRIPLED], [root], ts);
      expect([absRun.status, absRun.lines]).toEqual([2, []]);
      expect(absRun.error).toContain("escaping symlink");
      fs.rmSync(absEscape);

      const internalLink = path.join(root, "code/alias.ts");
      fs.symlinkSync("./value.ts", internalLink);
      const okRun = plant(
        [["via-link", "n * 2", "n * 3", "code/alias.ts"]],
        [root],
        ts,
      );
      expect([okRun.status, okRun.lines], okRun.error).toEqual([
        0,
        ["CAUGHT via-link: doubles failed", "1 of 1 plants caught"],
      ]);
      expect(fs.readFileSync(path.join(root, "code/value.ts"), "utf8")).toBe(
        TS_SOURCE,
      );
    },
  );

  test("dependency write in one run neither changes source nor leaks into the next copy", () => {
    const depDir = path.join(root, "node_modules/dep");
    fs.mkdirSync(depDir, { recursive: true });
    const depFile = path.join(depDir, "state.txt");
    fs.writeFileSync(depFile, "clean\n");
    const extraSource = "export const triple = (n: number) => n * 3;\n";
    fs.writeFileSync(path.join(root, "code/extra.ts"), extraSource);

    const depMutatingTest =
      'import { expect, test } from "bun:test";\n' +
      'import * as fs from "node:fs";\n' +
      'import * as path from "node:path";\n' +
      'import { double } from "./value.ts";\n' +
      'import { triple } from "./extra.ts";\n' +
      'const statePath = path.join(import.meta.dir, "../node_modules/dep/state.txt");\n' +
      'test("dep starts clean and write is isolated", () => {\n' +
      '  expect(fs.readFileSync(statePath, "utf8")).toBe("clean\\n");\n' +
      '  fs.writeFileSync(statePath, "mutated\\n");\n' +
      "  expect(double(3)).toBe(6);\n" +
      "  expect(triple(3)).toBe(9);\n" +
      "});\n";
    fs.writeFileSync(path.join(root, "code/value.test.ts"), depMutatingTest);

    const run = plant(
      [TS_TRIPLED, ["quadruples", "n * 3", "n * 4", "code/extra.ts"]],
      [root],
      ts,
    );
    expect([run.status, run.lines], run.error).toEqual([
      0,
      [
        "CAUGHT triples: dep starts clean and write is isolated failed",
        "CAUGHT quadruples: dep starts clean and write is isolated failed",
        "2 of 2 plants caught",
      ],
    ]);
    expect(fs.readFileSync(depFile, "utf8")).toBe("clean\n");
    expect(fs.readFileSync(path.join(root, "code/value.ts"), "utf8")).toBe(
      TS_SOURCE,
    );
    expect(fs.readFileSync(path.join(root, "code/extra.ts"), "utf8")).toBe(
      extraSource,
    );
  });

  test("failed runs leave no scratch folders behind and keep sources intact", () => {
    const isolatedTmp = path.join(base, "isolated-tmp");
    fs.mkdirSync(isolatedTmp, { recursive: true });
    const tmpEnv = {
      TMPDIR: isolatedTmp,
      TEMP: isolatedTmp,
      TMP: isolatedTmp,
    };

    const missedRun = plant([["relabels", "n=${n}", "N=${n}"]], [root], {
      ...ts,
      env: tmpEnv,
    });
    expect(missedRun.status).toBe(1);
    expect(fs.readdirSync(isolatedTmp)).toEqual([]);

    fs.writeFileSync(
      path.join(root, "code/value.ts"),
      TS_SOURCE.replace("n * 2", "n * 5"),
    );
    const failedBaseline = plant([TS_TRIPLED], [root], { ...ts, env: tmpEnv });
    expect(failedBaseline.status).toBe(2);
    expect(fs.readdirSync(isolatedTmp)).toEqual([]);
    expect(fs.readFileSync(path.join(root, "code/value.ts"), "utf8")).toBe(
      TS_SOURCE.replace("n * 2", "n * 5"),
    );
  });

  test("cloneSnapshot produces independent copies for both CoW and full-copy fallback", () => {
    const snap = path.join(base, "snap");
    fs.mkdirSync(path.join(snap, "sub"), { recursive: true });
    fs.writeFileSync(path.join(snap, "sub/dep.txt"), "original\n");

    for (const initialSupported of [true, false]) {
      const cowState = { supported: initialSupported };
      const dest = path.join(base, `clone-${String(initialSupported)}`);
      const mode = cloneSnapshot(snap, dest, cowState);
      expect(["cow", "copy"]).toContain(mode);
      if (!initialSupported) {
        expect(mode).toBe("copy");
      }
      fs.writeFileSync(path.join(dest, "sub/dep.txt"), "changed\n");
      expect(fs.readFileSync(path.join(snap, "sub/dep.txt"), "utf8")).toBe(
        "original\n",
      );
    }
  });

  unix(
    "R1-B1: cloneSnapshot fallback and plant accept internal relative symlinks when TMPDIR traverses a symlink",
    () => {
      const realTmp = path.join(base, "real-tmp");
      const linkTmp = path.join(base, "link-tmp");
      fs.mkdirSync(realTmp, { recursive: true });
      fs.symlinkSync(realTmp, linkTmp);

      const snap = path.join(realTmp, "snap-sym");
      fs.mkdirSync(path.join(snap, "code"), { recursive: true });
      fs.writeFileSync(
        path.join(snap, "code/value.ts"),
        "export const v = 1;\n",
      );
      fs.symlinkSync("./value.ts", path.join(snap, "code/alias.ts"));

      const viaSymlinkSnap = path.join(linkTmp, "snap-sym");
      const dest = path.join(base, "dest-sym");
      const mode = cloneSnapshot(viaSymlinkSnap, dest, { supported: false });
      expect(mode).toBe("copy");
      expect(
        fs.lstatSync(path.join(dest, "code/alias.ts")).isSymbolicLink(),
      ).toBe(true);
      expect(fs.readlinkSync(path.join(dest, "code/alias.ts"))).toBe(
        "./value.ts",
      );

      fs.mkdirSync(
        path.join(root, "node_modules/.bun/dep@1.0.0/node_modules/dep"),
        {
          recursive: true,
        },
      );
      fs.writeFileSync(
        path.join(
          root,
          "node_modules/.bun/dep@1.0.0/node_modules/dep/index.js",
        ),
        "module.exports = 1;\n",
      );
      fs.symlinkSync(
        ".bun/dep@1.0.0/node_modules/dep",
        path.join(root, "node_modules/dep"),
      );
      const symlinkTmpEnv = {
        TMPDIR: linkTmp,
        TEMP: linkTmp,
        TMP: linkTmp,
      };
      const r = plant([TS_TRIPLED], [root], { ...ts, env: symlinkTmpEnv });
      expect(r.status, r.error).toBe(0);
      expect(r.lines.join("\n")).toContain("1 of 1 plants caught");
    },
  );
});

describe("skill prose contracts (S19, S20, S22, S23, S24, S26)", () => {
  const readRepoFile = (rel: string) =>
    fs.readFileSync(path.join(REPO, rel), "utf8");

  test("S19 & S20: planted-error-checks triggers when writing checks and maps claimed behaviors to faults", () => {
    const skill = readRepoFile("skills/planted-error-checks/SKILL.md");
    const testSuites = readRepoFile(
      "skills/planted-error-checks/references/test-suites.md",
    );
    expect(skill).toContain(
      "Use when writing or changing a check, even a one-off acceptance script, before quoting",
    );
    expect(skill).toContain(
      "Check the claimed instance, engine and\n   viewport. Plant each fault where it arises",
    );
    expect(testSuites).toContain(
      "changed constants just\n  either side of each boundary",
    );
    expect(testSuites).toContain(
      "Map claimed behaviors to faults. Vary spelling and normalization, break set construction, test\n  both directions separately, and remove cleanup. Name claims left untested.",
    );
  });

  test("S22: prose decks skill description includes live or recorded demos", () => {
    const decks = readRepoFile("packages/prose/plugin/skills/decks/SKILL.md");
    expect(decks).toContain(
      "House rules for presentations, live or recorded demos, and slide decks",
    );
  });

  test("S23, S24, S26: browser-and-computer-use verifies controls/sign-in, WSL display, and human check results", () => {
    const skill = readRepoFile("skills/browser-and-computer-use/SKILL.md");
    const pageChecks = readRepoFile(
      "skills/browser-and-computer-use/references/page-checks.md",
    );
    expect(skill).toContain(
      "Within approved access, verify disabled or locked controls and visible sign-in state before recommending a route.",
    );
    expect(skill).toContain("Leave vendor approvals to the user.");
    expect(skill).toContain(
      "Pause for human checks; leave pending verification to the user and report the block. Read results before closing. Past 1h, set `--idle-timeout <time>` on `open`.",
    );
    expect(pageChecks).toContain(
      "for screenshot checks and temporary browser stand-ins that do not test graphics. Before a headed stand-in, verify the display works. For an unavailable display, follow the approved hidden-display guidance in SKILL.md. Stop on repeated resource failures.",
    );
  });
});
