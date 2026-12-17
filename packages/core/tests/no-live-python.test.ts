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
  "Write new code in this repository in Effect 4 on Bun. Python stays only under archive/, setup/snapshots/ or docs/.";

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
