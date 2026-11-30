import { describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { Effect } from "effect";
import { runCli } from "../src/index.ts";

describe("runCli", () => {
  test("returns 0 for version, 2 for invalid arguments, and 3 for a leak check without --private", () =>
    Effect.runPromise(
      Effect.gen(function* () {
        expect(yield* runCli(["version"])).toBe(0);
        expect(yield* runCli(["unknown-cmd"])).toBe(2);
        expect(yield* runCli(["sync", "--check", "--apply"])).toBe(2);
        expect(yield* runCli(["sync", "--bogus-flag"])).toBe(2);
        expect(yield* runCli(["drift", "--bogus-flag"])).toBe(2);
        expect(yield* runCli(["leaks"])).toBe(3);
        expect(
          yield* runCli([
            "leaks",
            "--private",
            "/tmp",
            "--message",
            "/tmp/a",
            "--pre-push",
            "origin",
          ]),
        ).toBe(2);
      }),
    ));

  test("refuses apply and candidate when their private description is missing", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dotfiles-cli-"));
    try {
      const missing = path.join(dir, "private");
      for (const mode of ["--apply", "--candidate"]) {
        expect(
          await Effect.runPromise(runCli(["sync", mode, "--private", missing])),
        ).toBe(3);
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }, 60_000);

  test("with --ending, sync records its status and exits 0 (test_with_ending_the_sync_prints_as_without_it_then_records_its_status_and_exits_0)", () =>
    Effect.runPromise(
      Effect.acquireUseRelease(
        Effect.sync(() =>
          fs.mkdtempSync(path.join(os.tmpdir(), "dotfiles-ending-")),
        ),
        (dir) =>
          Effect.gen(function* () {
            const ending = path.join(dir, "ending.json");
            expect(
              yield* runCli([
                "sync",
                "--apply",
                "--private",
                path.join(dir, "private"),
                "--ending",
                ending,
              ]),
            ).toBe(0);
            expect(fs.readFileSync(ending, "utf8")).toBe('{"status": 3}');
          }),
        (dir) =>
          Effect.sync(() => fs.rmSync(dir, { recursive: true, force: true })),
      ),
    ));

  test("runs claims take, conflict (exit 3), status, and release through the CLI", () =>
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
                "cli-owner-1",
                "--hours",
                "1",
              ]),
            ).toBe(0);
            // Competing owner must exit 3 (matching Python claims.py)
            expect(
              yield* runCli([
                "claims",
                "take",
                "--dir",
                dir,
                "--name",
                "demo-claim",
                "--who",
                "cli-owner-2",
                "--hours",
                "1",
              ]),
            ).toBe(3);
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
                "cli-owner-1",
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
