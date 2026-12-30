import { expect, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { HANG_MS, TEST_HANG_MS, withTempDir } from "@dotfiles/platform/testing";

const ROOT = path.resolve(import.meta.dir, "../../..");

test("a plain bun test gives every file the one limit, not only the first", () => {
  withTempDir("default-timeout-", (dir) => {
    const files = ["first", "second", "third"].map((name) => {
      const file = path.join(dir, `${name}.test.ts`);
      fs.writeFileSync(
        file,
        [
          'import { beforeAll } from "bun:test";',
          // Only Bun's built-in vitest module tells a test its own limit.
          'import { test } from "vitest";',
          "beforeAll(() => Bun.sleep(300));",
          `test("${name}", ({ task }) => console.log("LIMIT=" + task.timeout));`,
        ].join("\n"),
      );
      return file;
    });
    // A hook that loses the shared limit falls back to these 100 ms.
    const run = Bun.spawnSync(
      [process.execPath, "--no-env-file", "test", "--timeout=100", ...files],
      { cwd: ROOT, stdin: "ignore", timeout: HANG_MS },
    );
    const said = run.stderr.toString();
    expect(said).not.toContain("timed out");
    const limits = run.stdout.toString().matchAll(/LIMIT=(\d+)/gu);
    expect([...limits].map(([, limit]) => Number(limit))).toEqual(
      files.map(() => TEST_HANG_MS),
    );
    expect(run.exitCode).toBe(0);
  });
});

/** The end of a test or hook that sets its own limit, a call that sets one for a file, or a wait of some seconds. */
const OWN_LIMIT =
  /^ *\}, (?:[\d_]{4,}|\{ timeout: [^}]*\})\);$|^ *\},\n *(?:[\d_]{4,}|[A-Z_]+|\{ timeout: [^}]*\}),\n *\);$|vi\.setConfig\(|= (?:Date|performance)\.now\(\) \+ [\d_]+;$/gmu;

test("no test, hook or wait sets a time limit of its own", () => {
  for (const own of [
    "test('a', () => {\n}, 60_000);",
    "test(\n  'a',\n  () => {\n  },\n  60_000,\n);",
    "test(\n  'a',\n  () => {\n  },\n  { timeout: 9 },\n);",
    "vi.setConfig({ testTimeout: 1 });",
    "const deadline = Date.now() + 5_000;",
  ])
    expect(own.match(OWN_LIMIT), own).toHaveLength(1);

  const found = [
    ...new Bun.Glob("packages/*/tests/**/*.test.ts").scanSync(ROOT),
  ].flatMap((file) =>
    path.resolve(ROOT, file) === path.resolve(import.meta.path)
      ? []
      : [
          ...fs
            .readFileSync(path.join(ROOT, file), "utf8")
            .replaceAll("\r\n", "\n")
            .matchAll(OWN_LIMIT),
        ].map(([own]) => `${file}: ${own.trim()}`),
  );
  expect(
    found,
    "A busy computer uses up any time. packages/platform/testing/default-timeout.ts ends what hangs, and a wait uses HANG_MS.",
  ).toEqual([]);
});
