import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join, normalize } from "node:path";
import { withTempDir } from "@dotfiles/platform/testing";
import { Schema } from "effect";
import { commit, ENV, gitIn, repository } from "./pull-fixtures.ts";

const script = join(import.meta.dir, "../../../scripts/test-scope.ts");
const workflow: unknown = Bun.YAML.parse(
  readFileSync(
    join(import.meta.dir, "../../../.github/workflows/tests.yml"),
    "utf8",
  ),
);

test("only a first pull request attempt selects tests, on all three required jobs", () => {
  const selection: unknown = expect.objectContaining({
    id: "scope",
    if: "github.event_name == 'pull_request' && github.run_attempt == 1",
    "working-directory": ".",
    env: {
      BASE: "${{ github.event.pull_request.base.sha }}",
      HEAD: "${{ github.event.pull_request.head.sha }}",
    },
    run: 'bun --no-env-file scripts/test-scope.ts "$BASE" "$HEAD" >> "$GITHUB_OUTPUT"',
  });
  const effect: unknown = expect.arrayContaining([
    selection,
    expect.objectContaining({ run: "bun audit --audit-level=high" }),
    expect.objectContaining({ run: "bun run verify:static" }),
    expect.objectContaining({
      if: "steps.scope.outputs.tests == ''",
      run: "bun run test",
    }),
    expect.objectContaining({
      if: "steps.scope.outputs.tests != ''",
      env: { TESTS: "${{ steps.scope.outputs.tests }}" },
      run: 'read -r -a paths <<< "$TESTS"\nbun run test:paths "${paths[@]}"\n',
    }),
    expect.objectContaining({
      if: "steps.scope.outputs.faults != 'skip'",
      run: "bun run verify:faults",
    }),
    expect.objectContaining({
      if: "runner.os == 'Linux' && steps.scope.outputs.records != 'skip'",
      run: "bun run records:check",
    }),
    expect.objectContaining({
      if: "runner.os == 'Linux'",
      name: "Public-only headless-linux smoke check",
    }),
    expect.objectContaining({
      if: "runner.os == 'Linux'",
      name: "Validate workflows with actionlint",
    }),
  ]);
  expect(workflow).toMatchObject({
    on: {
      workflow_dispatch: null,
      pull_request: null,
      push: { branches: ["main"] },
    },
    concurrency: {
      group:
        "tests-${{ github.event_name == 'pull_request' && github.run_attempt == 1 && github.ref || github.run_id }}",
      "cancel-in-progress":
        "${{ github.event_name == 'pull_request' && github.run_attempt == 1 }}",
    },
    jobs: {
      "effect-verify": {
        name: "effect-verify (${{ matrix.os }})",
        "runs-on": "${{ matrix.os }}",
        strategy: {
          matrix: { os: ["macos-latest", "ubuntu-latest", "windows-latest"] },
        },
        steps: effect,
      },
    },
  });
  expect(
    typeof workflow === "object" &&
      workflow !== null &&
      "jobs" in workflow &&
      typeof workflow.jobs === "object" &&
      workflow.jobs !== null
      ? Object.keys(workflow.jobs)
      : [],
  ).toEqual(["effect-verify"]);
});

function scope(root: string, base: string, head: string) {
  const result = Bun.spawnSync(
    [process.execPath, "--no-env-file", script, base, head],
    {
      cwd: root,
      env: ENV,
      timeout: 15_000,
    },
  );
  expect(result.exitCode).toBe(0);
  return {
    output: result.stdout.toString().trim(),
    reason: result.stderr.toString(),
  };
}

function merge(root: string, file: string) {
  const repo = repository(root, "fixture");
  const base = commit(repo, "README.md", "notes");
  gitIn(repo, "switch", "-q", "-c", "change");
  const head = commit(repo, file, "new");
  gitIn(repo, "switch", "-q", "main");
  gitIn(repo, "merge", "--no-ff", "-qm", "test merge", head);
  return { base, head, repo };
}

test("a change to the instructions keeps repository guards and skips unrelated suites", () => {
  withTempDir("scope-", (root) => {
    const { repo, base, head } = merge(root, "AGENTS.md");
    const { output } = scope(repo, base, head);
    expect(output).toContain("packages/skills/tests/agents-pointers.test.ts");
    expect(output).toContain("packages/core/tests/script-languages.test.ts");
    expect(output).toContain("packages/platform/tests/fixtures.test.ts");
    expect(output).toContain("packages/skills/tests/skill-sizes.test.ts");
    expect(output).not.toContain("packages/devtools");
    expect(output).not.toContain("packages/prose");
    expect(output).toContain("faults=skip");
    expect(scope(repo, head, base).output).toBe("");
    expect(scope(repo, "", head).output).toBe("");
  });
});

test("the selector includes readers outside the package, and both sides of a move", () => {
  withTempDir("scope-", (root) => {
    const { repo, base, head } = merge(
      root,
      "packages/prose/plugin/example.md",
    );
    const { output } = scope(repo, base, head);
    expect(output).toContain("packages/prose/tests");
    expect(output).toContain("packages/prose/eval/tests");
    expect(output).toContain("packages/skills");
    expect(output).toContain("packages/core");
    expect(output).toContain("faults=skip");
    expect(output).toContain("records=skip");
    gitIn(repo, "switch", "-q", "-c", "move");
    gitIn(repo, "mv", "packages/prose/plugin/example.md", "AGENTS.md");
    gitIn(repo, "commit", "-qm", "move");
    const moved = gitIn(repo, "rev-parse", "HEAD");
    gitIn(repo, "switch", "-q", "main");
    const before = gitIn(repo, "rev-parse", "HEAD");
    gitIn(repo, "merge", "--no-ff", "-qm", "test move", moved);
    expect(scope(repo, before, moved).output).toEqual(output);
  });
});

test("a runtime edit includes dependants and exercises its planted faults", () => {
  withTempDir("scope-", (root) => {
    const { repo, base, head } = merge(root, "packages/core/src/index.ts");
    const { output } = scope(repo, base, head);
    expect(output).toContain("packages/cli");
    expect(output).toContain("packages/skills");
    expect(output).toContain("packages/devtools");
    expect(output).not.toContain("packages/prose");
    expect(output).not.toContain("faults=skip");
  });
});

test.each([
  "packages/prose/records/src/png.blood",
  "packages/prose/plugin/skills/prose/scripts/hidden_records.wasm",
])("a change to %s builds the hidden-records module again", (file) => {
  withTempDir("scope-", (root) => {
    const { repo, base, head } = merge(root, file);
    const { output } = scope(repo, base, head);
    expect(output).toContain("packages/prose/tests");
    expect(output).not.toContain("records=skip");
  });
});

test("a platform edit selects all the Bun packages that depend on the platform", () => {
  withTempDir("scope-", (root) => {
    const { repo, base, head } = merge(
      root,
      "packages/platform/testing/helper.ts",
    );
    const { output } = scope(repo, base, head);
    expect(output.split("\n")[0]?.split("=")[1]?.split(" ").sort()).toEqual([
      "packages/cli",
      "packages/core",
      "packages/devtools",
      "packages/platform",
      "packages/skills",
    ]);
    expect(output).not.toContain("faults=skip");
  });
});

test("a CLI change leaves the independent development tools out", () => {
  withTempDir("scope-", (root) => {
    const { repo, base, head } = merge(root, "packages/cli/src/index.ts");
    const { output } = scope(repo, base, head);
    expect(output).toContain("packages/cli");
    expect(output).not.toContain("packages/devtools");
    expect(output).not.toContain("faults=skip");
  });
});

test("a tracked link or a submodule requires the full suite", () => {
  withTempDir("scope-", (root) => {
    const { repo, base, head } = merge(root, "docs/example.md");
    expect(scope(repo, base, head).output).toContain("tests=");
    const blob = gitIn(repo, "rev-parse", "HEAD:README.md");
    for (const [mode, object] of [
      ["120000", blob],
      ["160000", base],
    ]) {
      gitIn(
        repo,
        "update-index",
        "--add",
        "--cacheinfo",
        `${mode},${object},indirect`,
      );
      expect(scope(repo, base, head).output).toBe("");
    }
  });
});

test("what every test file preloads keeps every suite", () => {
  const bunfig: unknown = Bun.TOML.parse(
    readFileSync(join(import.meta.dir, "../../../bunfig.toml"), "utf8"),
  );
  // oxlint-disable-next-line anti-slop/require-excess-property-error -- bunfig.toml holds other settings that this test doesn't read
  const { preload } = Schema.decodeUnknownSync(
    Schema.Struct({
      test: Schema.Struct({ preload: Schema.NonEmptyArray(Schema.String) }),
    }),
    { onExcessProperty: "ignore" },
  )(bunfig).test;
  for (const file of preload) {
    withTempDir("scope-", (root) => {
      const { repo, base, head } = merge(root, normalize(file));
      expect([file, scope(repo, base, head).output]).toEqual([file, ""]);
    });
  }
});

test("unknown paths and unreadable comparisons keep every suite", () => {
  withTempDir("scope-", (root) => {
    const { repo, base, head } = merge(root, "unknown.conf");
    expect(scope(repo, base, head).output).toBe("");
    const missing = scope(root, base, head);
    expect(missing.output).toBe("");
    expect(missing.reason).toMatch(/not a git repository/iu);
  });
});
