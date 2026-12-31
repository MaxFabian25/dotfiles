import { expect, test } from "bun:test";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, normalize } from "node:path";
import { HANG_MS, withTempDir } from "@dotfiles/platform/testing";
import { Schema } from "effect";
import { commit, ENV, gitIn, repository } from "./pull-fixtures.ts";

const ROOT = join(import.meta.dir, "../../..");
const script = join(ROOT, "scripts/test-scope.ts");
const workflow: unknown = Bun.YAML.parse(
  readFileSync(join(ROOT, ".github/workflows/tests.yml"), "utf8"),
);

const systems = {
  matrix: { os: ["macos-latest", "ubuntu-latest", "windows-latest"] },
};

const cron: unknown = expect.stringMatching(/^\d+ \d+ \* \* \*$/u);

test("each system runs its tests in the shared workflow, and every end on main is reported", () => {
  expect(workflow).toMatchObject({
    on: {
      workflow_dispatch: null,
      pull_request: null,
      push: { branches: ["main"] },
      // What the selection misses on a push comes out here.
      schedule: [{ cron }],
    },
    concurrency: {
      "cancel-in-progress":
        "${{ github.event_name == 'pull_request' && github.run_attempt == 1 }}",
    },
    jobs: {
      test: {
        strategy: systems,
        with: {
          "runs-on": "${{ matrix.os }}",
          "main-affected-only": true,
          report: false,
        },
      },
      main: {
        needs: "test",
        if: "always()",
        with: {
          results: "${{ toJSON(needs) }}",
          "chosen-at": "${{ needs.test.outputs.chosen-at }}",
        },
      },
    },
  });
});

test("the checks that the rule for main asks for run on every pull request, and fail unless all systems passed", () => {
  expect(workflow).toMatchObject({
    jobs: {
      "effect-verify": {
        name: "effect-verify (${{ matrix.os }})",
        needs: "test",
        // GitHub counts a skipped check as passed.
        if: "${{ always() && github.event_name == 'pull_request' }}",
        strategy: systems,
        steps: [{ run: 'test "${{ needs.test.result }}" = success' }],
      },
    },
  });
});

/** Every kind of name that the selection can hold. */
const TESTS = [
  "packages/cli/tests/a.test.ts",
  "packages/core/tests/a.test.ts",
  "packages/core/tests/script-languages.test.ts",
  "packages/devtools/tests/a.test.ts",
  "packages/platform/tests/a.test.ts",
  "packages/platform/tests/default-timeout.test.ts",
  "packages/platform/tests/fixtures.test.ts",
  "packages/prose/eval/tests/a.test.ts",
  "packages/prose/tests/a.test.ts",
  "packages/skills/tests/a.test.ts",
  "packages/skills/tests/agents-pointers.test.ts",
  "packages/skills/tests/skill-help-copies.test.ts",
  "packages/skills/tests/skill-sizes.test.ts",
  "packages/visual/tests/a.test.ts",
];

const decodeSelection = Schema.decodeUnknownSync(
  Schema.fromJsonString(
    Schema.Union([
      Schema.Array(Schema.String),
      Schema.Struct({ everything: Schema.String }),
    ]),
  ),
  { onExcessProperty: "error" },
);

function run(root: string, base: string) {
  return Bun.spawnSync([process.execPath, "--no-env-file", script], {
    cwd: root,
    env: { ...ENV, BASE_SHA: base },
    timeout: HANG_MS,
  });
}

function select(root: string, base: string) {
  const result = run(root, base);
  expect(result.exitCode, result.stderr.toString()).toBe(0);
  return decodeSelection(result.stdout.toString());
}

/** A repository with one commit after `base`, which changes this file. */
function change(root: string, file: string) {
  const repo = repository(root, "fixture");
  for (const name of TESTS) {
    mkdirSync(join(repo, dirname(name)), { recursive: true });
    writeFileSync(join(repo, name), "test");
  }
  gitIn(repo, "add", "-A");
  const base = commit(repo, "README.md", "notes");
  commit(repo, file, "new");
  return { base, repo };
}

/** The tests that a change to this file selects, without those that read the whole checkout. */
function selected(file: string): ReadonlyArray<string> | string {
  let found: ReadonlyArray<string> | string = [];
  withTempDir("scope-", (root) => {
    const { base, repo } = change(root, file);
    const names = select(repo, base);
    found =
      "everything" in names
        ? "everything"
        : names.filter(
            (name) => !name.endsWith(".test.ts") || name.endsWith("/a.test.ts"),
          );
  });
  return found;
}

const [
  cli = "",
  core = "",
  devtools = "",
  platform = "",
  evaluation = "",
  prose = "",
  skills = "",
  visual = "",
] = TESTS.filter((name) => name.endsWith("/a.test.ts"));

/** The check that installs the release over the last one. */
const install = "install-rehearsal";

test("a change to the instructions keeps the tests that read the whole checkout", () => {
  withTempDir("scope-", (root) => {
    const { base, repo } = change(root, "AGENTS.md");
    expect(select(repo, base)).toEqual(
      TESTS.filter((name) => !name.endsWith("/a.test.ts")),
    );
  });
});

test.each<[string, ReadonlyArray<string> | string]>([
  ["docs/adr/0001.md", []],
  ["packages/core/src/index.ts", [cli, core, devtools, skills, install]],
  ["packages/cli/src/index.ts", [cli, core, skills, install]],
  ["packages/devtools/src/index.ts", [devtools]],
  ["packages/devtools/src/install-rehearsal.ts", [devtools, install]],
  ["packages/devtools/src/release-sync.ts", [devtools, install]],
  [
    "packages/platform/testing/helper.ts",
    [cli, core, devtools, platform, evaluation, prose, skills, visual, install],
  ],
  [
    "packages/prose/plugin/a.md",
    [cli, core, evaluation, prose, skills, install],
  ],
  ["packages/visual/plugin/a.md", [cli, core, skills, visual, install]],
  ["skills/a/SKILL.md", [cli, core, skills, install]],
  ["setup/a.toml", [cli, core, skills, install]],
  ["config/a.json", [cli, core, skills, install]],
  ["packages/prose/bunfig.toml", "everything"],
  ["unknown.conf", "everything"],
])("a change to %s selects its readers", (file, names) => {
  expect(selected(file)).toEqual(names);
});

test.each([
  "packages/prose/records/src/png.blood",
  "packages/prose/plugin/skills/prose/scripts/hidden_records.wasm",
])("a change to %s builds the hidden-records module again", (file) => {
  expect(selected(file)).toEqual([
    cli,
    core,
    evaluation,
    prose,
    skills,
    "hidden-records",
    install,
  ]);
});

test("a move counts at both ends, and a file without a commit counts too", () => {
  withTempDir("scope-", (root) => {
    const { repo } = change(root, "packages/visual/plugin/a.md");
    const base = gitIn(repo, "rev-parse", "HEAD");
    gitIn(repo, "mv", "packages/visual/plugin/a.md", "AGENTS.md");
    gitIn(repo, "commit", "-qm", "move");
    expect(select(repo, base)).toContain(visual);
    const moved = gitIn(repo, "rev-parse", "HEAD");
    expect(select(repo, moved)).not.toContain(visual);
    gitIn(repo, "mv", "AGENTS.md", "packages/visual/plugin/a.md");
    expect(select(repo, moved)).toContain(visual);
  });
});

test("a tracked link or a submodule selects everything", () => {
  withTempDir("scope-", (root) => {
    const { base, repo } = change(root, "docs/example.md");
    const blob = gitIn(repo, "rev-parse", "HEAD:README.md");
    for (const entry of [`120000,${blob}`, `160000,${base}`]) {
      gitIn(repo, "update-index", "--add", "--cacheinfo", `${entry},indirect`);
      expect(select(repo, base)).toHaveProperty("everything");
    }
  });
});

test("what every test file preloads selects everything", () => {
  const bunfig: unknown = Bun.TOML.parse(
    readFileSync(join(ROOT, "bunfig.toml"), "utf8"),
  );
  // oxlint-disable-next-line anti-slop/require-excess-property-error -- bunfig.toml holds other settings that this test doesn't read
  const { preload } = Schema.decodeUnknownSync(
    Schema.Struct({
      test: Schema.Struct({ preload: Schema.NonEmptyArray(Schema.String) }),
    }),
    { onExcessProperty: "ignore" },
  )(bunfig).test;
  for (const file of preload) {
    expect([file, selected(normalize(file).replaceAll("\\", "/"))]).toEqual([
      file,
      "everything",
    ]);
  }
});

test("a comparison that Git can't make fails, so that everything runs", () => {
  withTempDir("scope-", (root) => {
    const { base, repo } = change(root, "AGENTS.md");
    expect(select(repo, "")).toHaveProperty("everything");
    expect(run(repo, "f".repeat(40)).exitCode).not.toBe(0);
    expect(run(root, base).exitCode).not.toBe(0);
  });
});
