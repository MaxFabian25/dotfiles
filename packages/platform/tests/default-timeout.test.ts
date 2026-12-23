import { expect, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { withTempDir } from "@dotfiles/platform/testing";

const ROOT = path.resolve(import.meta.dir, "../../..");

test("a plain bun test gives every file 60 seconds, not only the first", () => {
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
      { cwd: ROOT, stdin: "ignore", timeout: 50_000 },
    );
    const said = run.stderr.toString();
    expect(said).not.toContain("timed out");
    expect(run.stdout.toString().match(/LIMIT=\d+/gu)).toEqual([
      "LIMIT=60000",
      "LIMIT=60000",
      "LIMIT=60000",
    ]);
    expect(run.exitCode).toBe(0);
  });
});
