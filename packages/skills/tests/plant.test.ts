import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { bunScript, splitLines } from "../src/lib/cli.ts";

const REPO = path.resolve(import.meta.dir, "../../..");
const BUNDLE = path.join(REPO, "skills/planted-error-checks/scripts/plant.mjs");
const PYTHON = Bun.which(process.platform === "win32" ? "python" : "python3");
// CI has Python, so a skipped test there would hide a bundle that can't run it.
const withPython =
  PYTHON === null && process.env["CI"] === undefined ? test.skip : test;

// The engine's own tests are in https://github.com/MaxFabian25/planted-errors. These prove that the bundle holds it.
describe("the plant.mjs that the skill ships", () => {
  let base = "";
  beforeEach(() => {
    base = fs.realpathSync(
      fs.mkdtempSync(path.join(os.tmpdir(), "plant-bundle-")),
    );
    fs.mkdirSync(path.join(base, "skill"));
    fs.mkdirSync(path.join(base, "project"));
    fs.copyFileSync(BUNDLE, path.join(base, "skill/plant.mjs"));
  });
  afterEach(() => {
    fs.rmSync(base, { recursive: true, force: true });
  });

  // Runs a copy of the bundle from a folder that holds nothing else, so no node_modules or NODE_PATH can help it.
  const plant = (...args: ReadonlyArray<string>) => {
    const env = { ...process.env };
    delete env["NODE_PATH"];
    const done = Bun.spawnSync(
      [...bunScript(path.join(base, "skill/plant.mjs")), ...args],
      {
        cwd: path.join(base, "skill"),
        env,
        stdout: "pipe",
        stderr: "pipe",
      },
    );
    return {
      status: done.exitCode,
      lines: splitLines(done.stdout.toString()),
      error: done.stderr.toString(),
    };
  };
  const project = (
    source: readonly [string, string],
    testFile: readonly [string, string],
    plants: unknown,
  ) => {
    const files = [source, testFile, ["plants.json", JSON.stringify(plants)]];
    return files.map(([name = "", text = ""]) => {
      const file = path.join(base, "project", name);
      fs.writeFileSync(file, text);
      return file;
    });
  };

  test("it prints a usage that names its own command, once", () => {
    const run = plant("--help");
    const config = process.platform === "win32" ? "NUL" : "/dev/null";
    expect([run.status, run.lines]).toEqual([2, []]);
    expect(run.error.match(/^Usage: .*?(?= \[)/gm)).toEqual([
      `Usage: bun --no-env-file --config=${config} plant.mjs`,
    ]);
  });

  test("it names the tools of this setup that take a run off a busy machine", () => {
    expect(fs.readFileSync(BUNDLE, "utf8")).toContain(
      "with omarchy-run where it is installed, or under nice -n 19",
    );
  });

  test("it scores a Bun test file and exits 1 on a missed plant", () => {
    const files = project(
      [
        "value.ts",
        "export const double = (n: number) => n * 2;\nexport const label = (n: number) => `n=${n}`;\n",
      ],
      [
        "value.test.ts",
        'import { expect, test } from "bun:test";\nimport { double } from "./value.ts";\ntest("doubles", () => { expect(double(3)).toBe(6); });\n',
      ],
      [
        ["triples", "n * 2", "n * 3"],
        ["relabels", "n=${n}", "N=${n}"],
      ],
    );
    const run = plant("--no-sandbox", ...files);
    expect([run.status, run.lines], run.error).toEqual([
      1,
      [
        "CAUGHT triples: doubles [AssertionError] failed",
        "MISSED relabels",
        "1 of 2 plants caught",
      ],
    ]);
  });

  test("it chooses errors in a diff's lines itself", () => {
    const [source = ""] = project(
      ["value.ts", "export const double = (n: number) => n;\n"],
      [
        "value.test.ts",
        'import { expect, test } from "bun:test";\nimport { double } from "./value.ts";\ntest("doubles", () => { expect(double(3)).toBeGreaterThan(2); });\n',
      ],
      [],
    );
    const root = path.dirname(source);
    const git = (...args: ReadonlyArray<string>) => {
      const done = Bun.spawnSync(
        ["git", "-c", "user.name=t", "-c", "user.email=t@example.com", ...args],
        { cwd: root, stderr: "pipe" },
      );
      expect(done.exitCode, done.stderr.toString()).toBe(0);
    };
    git("init", "-q");
    git("add", "-A");
    git("commit", "-q", "-m", "one");
    fs.writeFileSync(source, "export const double = (n: number) => n * 2;\n");
    const run = plant("--no-sandbox", "--diff", "HEAD", root);
    expect([run.status, run.lines.slice(0, 3)], run.error).toEqual([
      1,
      [
        "CAUGHT value.ts:1: `=> n * 2` became `=> undefined`: doubles [Error] failed, but not at an assertion",
        "MISSED value.ts:1: `2` became `3`",
        "Score: 2 of 3 errors caught (67%), 1 of them not at an assertion",
      ],
    ]);
  });

  // The other systems' sandboxes are the engine's to test. This proves that the skill's own command asks for one.
  const onLinux = process.platform === "linux" ? test : test.skip;
  onLinux("it runs nothing where the sandbox is missing", () => {
    const files = project(
      ["value.ts", "export const one = 1;\n"],
      ["value.test.ts", 'throw new Error("this ran");\n'],
      [["two", "= 1", "= 2"]],
    );
    const done = Bun.spawnSync(
      [...bunScript(path.join(base, "skill/plant.mjs")), ...files],
      { env: { PATH: base }, stdout: "pipe", stderr: "pipe" },
    );
    expect([done.exitCode, done.stdout.toString()]).toEqual([2, ""]);
    expect(done.stderr.toString()).toContain(
      "Install the package bubblewrap. Pass --no-sandbox",
    );
  });

  withPython(
    "it scores a unittest file and exits 0 when all are caught",
    () => {
      const files = project(
        ["value.py", "def double(number):\n    return number * 2\n"],
        [
          "test_value.py",
          "from pathlib import Path\nimport sys\nimport unittest\nsys.path.insert(0, str(Path(__file__).parent))\n" +
            "from value import double\n\n\nclass Value(unittest.TestCase):\n" +
            "    def test_double(self):\n        self.assertEqual(double(3), 6)\n\n\nunittest.main()\n",
        ],
        [
          ["triples", "number * 2", "number * 3"],
          ["raises", "return number * 2", "raise ValueError(number)"],
        ],
      );
      const run = plant("--no-sandbox", ...files);
      expect([run.status, run.lines], run.error).toEqual([
        0,
        [
          "CAUGHT triples: test_double [AssertionError] failed",
          "CAUGHT raises: test_double [ValueError] failed, but not at an assertion",
          "2 of 2 plants caught, 1 of them not at an assertion",
        ],
      ]);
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
    expect(
      readRepoFile(
        "skills/browser-and-computer-use/references/computer-use.md",
      ),
    ).toContain(
      "Within approved access, verify disabled or locked controls and visible sign-in state before recommending a route.",
    );
    expect(skill).toContain(
      "sending, posting, changing and new permissions need the user's request.",
    );
    expect(skill).toContain(
      "**Bot check or unexpected sign-out on a signed-in site:** stop and tell the user, because the account is at stake.",
    );
    expect(pageChecks).toContain(
      "for screenshot checks and temporary browser stand-ins that do not test graphics. Before a headed stand-in, verify the display works. For an unavailable display, follow the hidden-display guidance in [wsl-linux-apps.md](wsl-linux-apps.md). Stop on repeated resource failures.",
    );
  });
});
