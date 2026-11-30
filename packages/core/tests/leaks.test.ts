import { describe, expect, setDefaultTimeout, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { CommandRunner } from "@dotfiles/platform";
import { Effect, Result } from "effect";
import { scanLeaks } from "../src/leaks.ts";

// The git runs take over Bun's 5 s default on Windows.
setDefaultTimeout(60_000);

describe("scanLeaks", () => {
  test("detects working-tree, unpublished-commit, and PR message leaks without printing the secret", () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dotfiles-leaks-"));
        const pub = path.join(dir, "public");
        const priv = path.join(dir, "private");
        const msg = path.join(dir, "pr.md");
        fs.mkdirSync(pub, { recursive: true });
        fs.mkdirSync(path.join(priv, "config", "privacy"), { recursive: true });
        fs.writeFileSync(
          path.join(priv, "config", "privacy", "public-denylist.txt"),
          "# comment\nSuperSecretToken # inline comment\n",
          "utf8",
        );

        const runner = yield* CommandRunner;
        try {
          yield* runner.run({ cmd: ["git", "init", "-q", pub] });
          yield* runner.run({
            cmd: ["git", "-C", pub, "config", "user.email", "test@example.com"],
          });
          yield* runner.run({
            cmd: ["git", "-C", pub, "config", "user.name", "Test"],
          });
          fs.writeFileSync(
            path.join(pub, "clean.txt"),
            "hello world\n",
            "utf8",
          );
          yield* runner.run({ cmd: ["git", "-C", pub, "add", "clean.txt"] });
          yield* runner.run({
            cmd: ["git", "-C", pub, "commit", "-q", "-m", "init"],
          });

          const cleanHits = yield* scanLeaks({
            publicRoot: pub,
            privateRoot: priv,
          });
          expect(cleanHits).toEqual([]);

          fs.writeFileSync(
            path.join(pub, "leaked.txt"),
            "contains supersecrettoken here\n",
            "utf8",
          );
          fs.writeFileSync(msg, "PR mentions SUPERSECRETTOKEN\n", "utf8");

          const dirtyHits = yield* scanLeaks({
            publicRoot: pub,
            privateRoot: priv,
            messageFile: msg,
          });
          expect(dirtyHits).toContain("leaked.txt:1");
          expect(dirtyHits).toContain("the public commit message");
          expect(dirtyHits.join("\n").toLowerCase()).not.toContain(
            "supersecrettoken",
          );
        } finally {
          fs.rmSync(dir, { recursive: true, force: true });
        }
      }).pipe(Effect.provide(CommandRunner.layer)),
    ));

  test("fails closed with LeakScanError when denylist is missing", () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dotfiles-leaks-m-"));
        try {
          const res = yield* Effect.result(
            scanLeaks({ publicRoot: dir, privateRoot: dir }),
          );
          expect(Result.isFailure(res)).toBe(true);
          if (Result.isFailure(res)) {
            expect(res.failure._tag).toBe("LeakScanError");
          }
        } finally {
          fs.rmSync(dir, { recursive: true, force: true });
        }
      }).pipe(Effect.provide(CommandRunner.layer)),
    ));

  test("fails closed with LeakScanError when git grep on commits exits 128", () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dotfiles-leaks-e-"));
        fs.mkdirSync(path.join(dir, "config", "privacy"), { recursive: true });
        fs.writeFileSync(
          path.join(dir, "config", "privacy", "public-denylist.txt"),
          "secret-token\n",
          "utf8",
        );
        try {
          const res = yield* Effect.result(
            scanLeaks({ publicRoot: dir, privateRoot: dir }),
          );
          expect(Result.isFailure(res)).toBe(true);
          if (Result.isFailure(res)) {
            expect(res.failure._tag).toBe("LeakScanError");
            expect(res.failure.message).toContain("git grep on commits failed");
          }
        } finally {
          fs.rmSync(dir, { recursive: true, force: true });
        }
      }).pipe(
        Effect.provideService(
          CommandRunner,
          CommandRunner.of({
            run: ({ cmd }) => {
              if (cmd.includes("rev-parse")) {
                return Effect.succeed({
                  exitCode: 0,
                  stdout: "abcdef1234567890\n",
                  stderr: "",
                });
              }
              if (cmd.includes("rev-list")) {
                return Effect.succeed({
                  exitCode: 0,
                  stdout: "abcdef1234567890\n",
                  stderr: "",
                });
              }
              if (cmd.includes("grep") && cmd.includes("abcdef1234567890")) {
                return Effect.succeed({
                  exitCode: 128,
                  stdout: "",
                  stderr: "fatal: bad object",
                });
              }
              return Effect.succeed({ exitCode: 1, stdout: "", stderr: "" });
            },
          }),
        ),
      ),
    ));
});
