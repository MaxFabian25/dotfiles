import { describe, expect, setDefaultTimeout, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { CommandRunner } from "@dotfiles/platform";
import { Effect, Result } from "effect";
import { computePrivateDisplayNames, scanLeaks } from "../src/leaks.ts";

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

  test("flags private-only distinctive display names while allowing shared and common names and retaining all denylist detections", () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const dir = fs.mkdtempSync(
          path.join(os.tmpdir(), "dotfiles-leaks-dn-"),
        );
        const pub = path.join(dir, "public");
        const priv = path.join(dir, "private");
        fs.mkdirSync(path.join(pub, "setup", "packages"), { recursive: true });
        fs.mkdirSync(path.join(priv, "setup", "packages"), { recursive: true });
        fs.mkdirSync(path.join(priv, "config", "privacy"), { recursive: true });

        fs.writeFileSync(
          path.join(priv, "config", "privacy", "public-denylist.txt"),
          "KnownDenylistToken\n",
          "utf8",
        );
        // Shared display name present in both public and private setups.
        fs.writeFileSync(
          path.join(pub, "setup", "packages", "shared.toml"),
          'public = true\ndisplay_name = "Shared Demo Suite"\n',
          "utf8",
        );
        fs.writeFileSync(
          path.join(priv, "setup", "packages", "shared.toml"),
          'public = false\ndisplay_name = "Shared Demo Suite"\n',
          "utf8",
        );
        // Private-only distinctive display name + short/common display names.
        fs.writeFileSync(
          path.join(priv, "setup", "packages", "internal.toml"),
          'public = false\ndisplay_name = "Northwind Internal Portal"\n',
          "utf8",
        );
        fs.writeFileSync(
          path.join(priv, "setup", "packages", "common.toml"),
          'public = false\ndisplay_name = "Personal"\n',
          "utf8",
        );
        fs.writeFileSync(
          path.join(priv, "setup", "packages", "short.toml"),
          'public = false\ndisplay_name = "Tools"\n',
          "utf8",
        );

        const runner = yield* CommandRunner;
        try {
          expect(computePrivateDisplayNames(pub, priv)).toEqual([
            "Northwind Internal Portal",
          ]);

          yield* runner.run({ cmd: ["git", "init", "-q", pub] });
          yield* runner.run({
            cmd: ["git", "-C", pub, "config", "user.email", "test@example.com"],
          });
          yield* runner.run({
            cmd: ["git", "-C", pub, "config", "user.name", "Test"],
          });
          fs.writeFileSync(
            path.join(pub, "fixture.txt"),
            [
              "Shared Demo Suite is public",
              "Personal Tools are common words",
              "KnownDenylistToken on line 3",
              "Northwind Internal Portal leaked on line 4",
            ].join("\n") + "\n",
            "utf8",
          );
          yield* runner.run({ cmd: ["git", "-C", pub, "add", "fixture.txt"] });
          yield* runner.run({
            cmd: ["git", "-C", pub, "commit", "-q", "-m", "fixture"],
          });

          // Side-by-side comparison: old denylist-only check vs new extended check.
          const oldHits = yield* scanLeaks({
            publicRoot: pub,
            privateRoot: priv,
            includePrivateDisplayNames: false,
          });
          const newHits = yield* scanLeaks({
            publicRoot: pub,
            privateRoot: priv,
            includePrivateDisplayNames: true,
          });

          // Every prior detection is retained.
          for (const hit of oldHits) {
            expect(newHits).toContain(hit);
          }
          expect(oldHits).toContain("fixture.txt:3");
          expect(oldHits).not.toContain("fixture.txt:4");

          // New check catches private-only display name (line 4), ignores shared (line 1) and common/short (line 2).
          expect(newHits).toContain("fixture.txt:3");
          expect(newHits).toContain("fixture.txt:4");
          expect(newHits).not.toContain("fixture.txt:1");
          expect(newHits).not.toContain("fixture.txt:2");

          // Generic report omits matched text.
          const joined = newHits.join("\n").toLowerCase();
          expect(joined).not.toContain("northwind");
          expect(joined).not.toContain("knowndenylisttoken");
        } finally {
          fs.rmSync(dir, { recursive: true, force: true });
        }
      }).pipe(Effect.provide(CommandRunner.layer)),
    ));
});
