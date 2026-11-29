import { describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { Effect } from "effect";
import { runCli } from "../src/index.ts";

describe("runCli", () => {
  test("returns 0 for version, 2 for unknown command, and 2 for sync --apply", () =>
    Effect.runPromise(
      Effect.gen(function* () {
        expect(yield* runCli(["version"])).toBe(0);
        expect(yield* runCli(["unknown-cmd"])).toBe(2);
        expect(yield* runCli(["sync", "--apply"])).toBe(2);
        expect(yield* runCli(["leaks"])).toBe(3);
      }),
    ));

  test("runs claims take, status, and release through the CLI", () =>
    Effect.runPromise(
      Effect.acquireUseRelease(
        Effect.sync(() =>
          fs.mkdtempSync(path.join(os.tmpdir(), "dotfiles-cli-")),
        ),
        (dir) =>
          Effect.gen(function* () {
            expect(
              yield* runCli([
                "claims",
                "take",
                "--dir",
                dir,
                "--name",
                "demo-claim",
                "--who",
                "cli-test",
                "--hours",
                "1",
              ]),
            ).toBe(0);
            expect(yield* runCli(["claims", "status", "--dir", dir])).toBe(0);
            expect(
              yield* runCli([
                "claims",
                "release",
                "--dir",
                dir,
                "--name",
                "demo-claim",
                "--who",
                "cli-test",
              ]),
            ).toBe(0);
          }),
        (dir) =>
          Effect.sync(() => {
            fs.rmSync(dir, { recursive: true, force: true });
          }),
      ),
    ));
});
