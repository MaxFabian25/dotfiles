import { describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { Effect } from "effect";
import { runCli } from "../src/index.ts";

// A private root that does not exist, so a sync this process runs stops before it reads or writes a home. Without
// it, a checkout beside dotfiles-private would apply to the real one.
const NO_PRIVATE = path.join(os.tmpdir(), "dotfiles-cli-test-no-private", "x");

describe("runCli", () => {
  test("returns 0 for version, 2 for unknown command/flags or combined sync modes, 3 for a sync whose description cannot load, and 3 for missing --private", () =>
    Effect.runPromise(
      Effect.gen(function* () {
        expect(yield* runCli(["version"])).toBe(0);
        expect(yield* runCli(["unknown-cmd"])).toBe(2);
        expect(yield* runCli(["sync", "--check", "--apply"])).toBe(2);
        expect(yield* runCli(["sync", "--bogus-flag"])).toBe(2);
        expect(
          yield* runCli(["sync", "--apply", "--private", NO_PRIVATE]),
        ).toBe(3);
        expect(
          yield* runCli(["sync", "--candidate", "--private", NO_PRIVATE]),
        ).toBe(3);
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
                NO_PRIVATE,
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
