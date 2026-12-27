import { describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";

const REPO_ROOT = path.resolve(import.meta.dir, "..", "..", "..");

export const PYTHON_KEPT_UNDER: ReadonlyArray<string> = [
  "archive/",
  "setup/snapshots/",
  "docs/",
];

export const PYTHON_FIX =
  "Write a standalone script in Blood from ~/dotfiles-private/templates/blood-script.blood. Code that imports this repository stays in Effect 4 on Bun. Python stays only under archive/, setup/snapshots/ or docs/.";

const UV_RUN =
  /^#!\s*(?:(?:\S+\/)?env\s+(?:-S\s+)?)?(?:\S+\/)?uv\s+run\s+(.+)$/u;

export function isUvScript(firstLine: string): boolean {
  const args = UV_RUN.exec(firstLine.trimEnd())?.[1]?.split(/\s+/u);
  if (!args) {
    return false;
  }
  const options = args.values();
  for (const arg of options) {
    if (arg === "--" || !arg.startsWith("-")) {
      return false;
    }
    if (arg === "--script" || arg === "-s" || arg === "--gui-script") {
      return true;
    }
    if (["--with", "-w", "--python", "-p"].includes(arg)) {
      options.next();
    }
  }
  return false;
}

export const isPython = (name: string, firstLine: string): boolean =>
  name.endsWith(".py") ||
  /^#!.*\bpython[0-9.]*\b/u.test(firstLine) ||
  isUvScript(firstLine);

export function livePython(
  files: ReadonlyArray<string>,
  firstLine: (name: string) => string,
): Array<string> {
  return files
    .filter((name) => !PYTHON_KEPT_UNDER.some((dir) => name.startsWith(dir)))
    .filter((name) => isPython(name, firstLine(name)))
    .map((name) => `${name} is Python. ${PYTHON_FIX}`);
}

// Shell scripts that were here before 18 December 2026. This list only shrinks: delete a row when its script goes.
const SHELL_SCRIPTS: ReadonlySet<string> = new Set([
  "skills/imagegen/scripts/imagegen_codex.sh",
]);

const SHELL_FIX =
  "Write it in Blood from ~/dotfiles-private/templates/blood-script.blood and start it with #!/usr/bin/env blood-script. A script that imports this repository's code stays in Effect 4 on Bun.";

const isShell = (name: string, firstLine: string): boolean =>
  name.endsWith(".sh") || /^#!.*\b(?:bash|zsh)\b/u.test(firstLine);

function newShell(
  files: ReadonlyArray<string>,
  firstLine: (name: string) => string,
): Array<string> {
  return files
    .filter((name) => !PYTHON_KEPT_UNDER.some((dir) => name.startsWith(dir)))
    .filter((name) => !SHELL_SCRIPTS.has(name))
    .filter((name) => isShell(name, firstLine(name)))
    .map((name) => `${name} is a new shell script. ${SHELL_FIX}`);
}

const LABELS: ReadonlySet<string> = new Set([
  "name",
  "run-name",
  "description",
  "keywords",
]);

/**
 * Every text in a parsed file but its labels, because inputs, variables and matrix values reach a shell too.
 * A value of just "node" is a setting, such as a test environment.
 */
function textsOf(value: unknown): Array<string> {
  if (typeof value === "string") return value === "node" ? [] : [value];
  if (Array.isArray(value)) return value.flatMap(textsOf);
  if (typeof value !== "object" || value === null) return [];
  return Object.entries(value).flatMap(([key, child]) =>
    LABELS.has(key) && (typeof child === "string" || Array.isArray(child))
      ? []
      : textsOf(child),
  );
}

const NODE_WORD =
  /(?:^|[\s;&|(`"'])(?:[^\s"']*\bbin\/)?(?:npx|node|ts-node)(?=[\s<;&|)`"']|$)/u;
// These name Node without starting it: an option's value, a lookup, an install, a comparison and a GraphQL field.
// PowerShell's `$name = node` is no comparison. It starts Node.
const NODE_NAMED =
  /(?:--(?:target|platform|conditions|project|runtime|env|moduleResolution)[\s=]+|\b(?:command -v|which|install)\s+(?:-[^\s;&|]+\s+)*|\s(?:==|!=|(?<!(?:^|[;{])\s*\$[\w:]+\s+)=)\s+)["']?(?:npx|node|ts-node)\b["']?|\bnode\s*\{(?=\s|$)/gu;
// A quoted text comes first, so that a # inside it starts no comment.
const COMMENT = /("(?:\\.|[^"\\])*"|'[^']*')|(?:^|\s)(?:#|\/\/).*$/gu;

const NODE_FIX =
  "Use bun, or bun x for a package's command. If the line only names Node, add its form to NODE_NAMED.";

function nodeCommands(name: string, text: string): Array<string> {
  return textsOf(
    name.endsWith(".json") ? JSON.parse(text) : Bun.YAML.parse(text),
  )
    .flatMap((script) => script.split("\n"))
    .filter((line) =>
      NODE_WORD.test(line.replace(COMMENT, "$1").replace(NODE_NAMED, "")),
    )
    .map((line) => `${name} starts Node: ${line.trim()}\n${NODE_FIX}`);
}

function repoFiles(): Array<string> {
  const proc = Bun.spawnSync(
    ["git", "ls-files", "-z", "--cached", "--others", "--exclude-standard"],
    { cwd: REPO_ROOT, stdout: "pipe", stderr: "pipe" },
  );
  if (proc.exitCode !== 0) {
    throw new Error(`git ls-files failed: ${proc.stderr.toString()}`);
  }
  return proc.stdout
    .toString()
    .split("\0")
    .filter((name) => name.length > 0);
}

function readFirstLine(name: string): string {
  const full = path.join(REPO_ROOT, name);
  if (!fs.statSync(full, { throwIfNoEntry: false })?.isFile()) {
    return "";
  }
  const fd = fs.openSync(full, "r");
  try {
    const buf = Buffer.alloc(128);
    const n = fs.readSync(fd, buf, 0, buf.length, 0);
    return buf.subarray(0, n).toString("utf8").split("\n", 1)[0] ?? "";
  } finally {
    fs.closeSync(fd);
  }
}

// The built .mjs files of the skills may name Node, because the people who install them may not have Bun.
describe("no new shell scripts, and no Node in our own commands", () => {
  test("every live shell script is on the list", () => {
    expect(newShell(repoFiles(), readFirstLine)).toEqual([]);
  });

  test("the list names only scripts that still exist", () => {
    const files = new Set(repoFiles());
    expect([...SHELL_SCRIPTS].filter((name) => !files.has(name))).toEqual([]);
  });

  test("package scripts and workflows start nothing with Node", () => {
    const callers = repoFiles().filter(
      (name) =>
        /^(?:packages\/[^/]+\/)?package\.json$/u.test(name) ||
        /^\.github\/workflows\/[^/]+\.ya?ml$/u.test(name),
    );
    expect(callers).toContain("package.json");
    expect(callers.some((name) => name.startsWith(".github/"))).toBe(true);
    expect(
      callers.flatMap((name) =>
        nodeCommands(name, fs.readFileSync(path.join(REPO_ROOT, name), "utf8")),
      ),
    ).toEqual([]);
  });

  test("a new shell script is named with the fix", () => {
    const heads: Record<string, string> = {
      "scripts/sync.sh": "#!/bin/sh",
      "scripts/sync": "#!/usr/bin/env bash",
      ".githooks/pre-push": "#!/bin/sh",
      "scripts/tool.ts": "#!/usr/bin/env bun",
      "scripts/count": "#!/usr/bin/env blood-script",
      "skills/imagegen/scripts/imagegen_codex.sh": "#!/usr/bin/env bash",
      "docs/example.sh": "#!/bin/bash",
    };
    expect(newShell(Object.keys(heads), (name) => heads[name] ?? "")).toEqual([
      `scripts/sync.sh is a new shell script. ${SHELL_FIX}`,
      `scripts/sync is a new shell script. ${SHELL_FIX}`,
    ]);
  });

  const inPackage = (command: string) =>
    nodeCommands(
      "package.json",
      JSON.stringify({ scripts: { build: command } }),
    );
  const inWorkflow = (command: string) =>
    nodeCommands(
      ".github/workflows/tests.yml",
      JSON.stringify({ jobs: { test: { steps: [{ run: command }] } } }),
    );

  test.each([
    "npx vite build",
    "node scripts/build.mjs",
    "ts-node scripts/build.ts",
    "cd web && npx playwright install",
    "CI=1 timeout 30 node scripts/build.mjs",
    'node "$RUNNER_TEMP/build.mjs"',
    "node 'scripts/build.mjs'",
    "node $SCRIPT",
    "npx ${{ matrix.tool }} install",
    "node <<'EOF'\nconsole.log(1)\nEOF",
    "npx \\\n  vite build",
    "cat scripts/build.mjs | node",
    "cat scripts/build.mjs | node; echo done",
    "/usr/bin/node scripts/build.mjs",
    '"node" scripts/build.mjs',
    "sudo npx playwright install-deps",
    'if node "$GUARD" check; then',
    'version="$(node -p 1)"',
    "bash -c 'npx vite build'",
    "echo 'step # 2' && node scripts/build.mjs",
    "command -v node && node scripts/build.mjs --target node",
    "bun install --frozen-lockfile; node scripts/build.mjs",
    "$version = node -p 1",
    "if ($ready) { $env:OUT = npx tsx }",
  ])("a command that starts Node is named: %j", (command) => {
    const line = command.split("\n")[0] ?? "";
    for (const errors of [inPackage(command), inWorkflow(command)]) {
      expect(errors).toHaveLength(1);
      expect(errors[0]).toContain(`starts Node: ${line}`);
      expect(errors[0]).toContain("Use bun");
    }
  });

  test.each([
    "bun x vite build",
    "bun build --target node src/index.ts",
    "bun build --target=node src/index.ts",
    "bun test --conditions node",
    "ls node_modules/.bin",
    "cd packages/node && bun test",
    "# npx vite build was slower",
    "bun test # node is not needed",
    "const ending = read(); // node is not needed",
    "command -v node >/dev/null",
    "brew install node",
    "brew install --quiet node",
    '[ "$RUNTIME" = node ] && bun test',
    "[ $RUNTIME = node ] && bun test",
    "repository { issues { edges { node { id } } } }",
  ])("a command that starts no Node passes: %j", (command) => {
    expect(inPackage(command)).toEqual([]);
    expect(inWorkflow(command)).toEqual([]);
  });

  test.each<[string, (command: string) => object]>([
    [
      "a shared workflow's input",
      (command) => ({ jobs: { test: { with: { "test-command": command } } } }),
    ],
    [
      "an action's input",
      (command) => ({
        jobs: { test: { steps: [{ with: { publish: command } }] } },
      }),
    ],
    [
      "an input's default",
      (command) => ({
        on: { workflow_call: { inputs: { test: { default: command } } } },
      }),
    ],
    [
      "a matrix value",
      (command) => ({
        jobs: { test: { strategy: { matrix: { include: [{ command }] } } } },
      }),
    ],
    [
      "a variable",
      (command) => ({ jobs: { test: { env: { BUILD: command } } } }),
    ],
    [
      "a step's shell",
      (command) => ({ defaults: { run: { shell: `${command} {0}` } } }),
    ],
    [
      "a package file's tool settings",
      (command) => ({ wireit: { build: { command } } }),
    ],
  ])("a Node command is named in %s", (_, place) => {
    const errors = (command: string) =>
      nodeCommands("ci.yml", JSON.stringify(place(command)));
    expect(errors("npx tsx")).toHaveLength(1);
    expect(errors("bun test && node scripts/build.mjs")).toHaveLength(1);
    expect(errors("bun test && bun run build")).toEqual([]);
  });

  test("labels, comments and settings don't count", () => {
    const workflow = [
      "# npx vite build was slower",
      "name: Test on node 24",
      "jobs:",
      "  test:",
      "    steps:",
      "      - name: Install node modules",
      "        uses: actions/setup-node@v6",
      "        with:",
      "          node-version: 24",
      "      - name: Build",
      "        run: |",
      "          bun install",
      '          node "$RUNNER_TEMP/build.mjs"',
    ];
    for (const end of ["\n", "\r\n"]) {
      expect(nodeCommands("ci.yml", workflow.join(end))).toEqual([
        `ci.yml starts Node: node "$RUNNER_TEMP/build.mjs"\n${NODE_FIX}`,
      ]);
    }
    expect(
      nodeCommands(
        "package.json",
        JSON.stringify({
          description: "Runs on node too",
          keywords: ["node security"],
          engines: { node: ">=22" },
          jest: { testEnvironment: "node" },
        }),
      ),
    ).toEqual([]);
  });
});

describe("no live Python", () => {
  test("no file outside archive/, setup/snapshots/ and docs/ is Python", () => {
    expect(livePython(repoFiles(), readFirstLine)).toEqual([]);
  });

  test.each([
    "#!/usr/bin/env -S uv run --script",
    "#!/opt/homebrew/bin/uv run --script",
    "#!/usr/bin/env -S uv run --no-project -s",
    "#!/usr/bin/env -S uv run --with requests --script",
    "#!/usr/bin/env -S uv run -w requests --script",
    "#!/usr/bin/env -S uv run -w requests -s",
    "#!/usr/bin/env -S uv run --gui-script",
    "#!/usr/bin/env -S uv run --script\r",
  ])("uv script shebangs name the file and suggest the fix: %j", (line) => {
    const errors = livePython(
      ["scripts/runner", "archive/tool", "setup/snapshots/tool", "docs/tool"],
      () => line,
    );
    expect(errors).toHaveLength(1);
    expect(errors[0]).toContain("scripts/runner is Python.");
    expect(errors[0]).toContain("Effect 4 on Bun");
    expect(errors[0]).not.toContain("or Rust");
  });

  test.each([
    "#!/usr/bin/env -S uv run bun",
    "#!/usr/bin/env -S uv run bun --script",
    "#!/usr/bin/env -S uv run -w requests bun --script",
    "#!/usr/bin/env -S echo uv run --script",
    "#!/usr/bin/env -S uv run -- --script",
  ])("leaves non-Python commands alone: %s", (line) => {
    expect(isPython("scripts/runner", line)).toBe(false);
  });

  test("rejects a removed Python runner and an extensionless Python script while allowing docs, archive, and snapshots", () => {
    const heads: Record<string, string> = {
      "scripts/verify.py": "import sys\n",
      "scripts/helper": "#!/usr/bin/env python3\n",
      "scripts/shell-helper": "#!/usr/bin/env bash\n",
      "archive/old/runner.py": "import sys\n",
      "setup/snapshots/sample.py": "print('snapshot')\n",
      "docs/example.py": "print('example')\n",
      "docs/snippet": "#!/usr/bin/env python3\n",
    };
    expect(livePython(Object.keys(heads), (name) => heads[name] ?? "")).toEqual(
      [
        `scripts/verify.py is Python. ${PYTHON_FIX}`,
        `scripts/helper is Python. ${PYTHON_FIX}`,
      ],
    );
  });
});
