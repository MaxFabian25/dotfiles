import { describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { Effect } from "effect";
import { runCli } from "../src/index.ts";

describe("dotfiles feeds CLI", () => {
  test("prints help and validates arguments cleanly", () =>
    Effect.runPromise(
      Effect.gen(function* () {
        expect(yield* runCli(["feeds", "--help"])).toBe(0);
        expect(yield* runCli(["feeds", "audit", "--help"])).toBe(0);
        expect(yield* runCli(["feeds", "scan", "--help"])).toBe(0);
        expect(yield* runCli(["feeds", "plan", "--help"])).toBe(0);
        expect(yield* runCli(["feeds", "mark-reviewed", "--help"])).toBe(0);
        expect(yield* runCli(["feeds"])).toBe(2);
        expect(yield* runCli(["feeds", "bogus"])).toBe(2);
        expect(
          yield* runCli([
            "feeds",
            "mark-reviewed",
            "--feed",
            "demo",
            "--commit",
            "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
            "--reject-id",
            "only-id",
          ]),
        ).toBe(2);
      }),
    ));

  test("audits real public setup/feeds, and rejects a missing private root and broken target paths", () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const publicSetup = path.resolve(import.meta.dir, "../../../setup");
        const audit = ["feeds", "audit", "--public", publicSetup];
        expect(yield* runCli([...audit, "--public-only"])).toBe(0);
        expect(
          yield* runCli([
            ...audit,
            "--private",
            path.join(os.tmpdir(), "nonexistent-private-setup-dir"),
          ]),
        ).toBe(1);

        const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "feeds-cli-"));
        try {
          const badSetup = path.join(tmp, "repo", "setup");
          fs.mkdirSync(path.join(badSetup, "feeds"), { recursive: true });
          fs.writeFileSync(
            path.join(badSetup, "feeds", "broken.toml"),
            [
              "public = true",
              'repository = "https://github.com/example/repo.git"',
              'kind = "target"',
              "",
              "[[subscriptions]]",
              'id = "missing-target"',
              'path = "skills/a"',
              'targets = ["does/not/exist"]',
              'reviewed_commit = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"',
              'mode = "distill"',
            ].join("\n"),
            "utf8",
          );
          expect(
            yield* runCli([
              "feeds",
              "audit",
              "--public",
              badSetup,
              "--public-only",
            ]),
          ).toBe(1);
        } finally {
          fs.rmSync(tmp, { recursive: true, force: true });
        }
      }),
    ));
});
