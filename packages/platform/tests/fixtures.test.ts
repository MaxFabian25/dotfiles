import { describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import { Effect } from "effect";
import {
  IS_WINDOWS,
  NULL_DEVICE,
  findExecutable,
  isExecutable,
  isolatedGitEnv,
  joinPath,
  makeTempDir,
  removeTempDir,
  setModeIfPosix,
  withTempDir,
  withTempDirEffect,
} from "../testing/fixtures.ts";

describe("portable testing fixtures", () => {
  test.skipIf(IS_WINDOWS)(
    "makeTempDir resolves symlinked temporary root aliases to their realpath",
    () => {
      withTempDir("dotfiles-alias-host-", (host) => {
        const realBase = joinPath(host, "real-tmp");
        const aliasBase = joinPath(host, "alias-tmp");
        fs.mkdirSync(realBase, { recursive: true });
        fs.symlinkSync(realBase, aliasBase);

        const created = makeTempDir("case-", aliasBase);
        try {
          expect(created.startsWith(realBase)).toBe(true);
          expect(created.startsWith(aliasBase)).toBe(false);
          expect(created).toBe(fs.realpathSync(created));
        } finally {
          removeTempDir(created);
        }
      });
    },
  );

  test("removeTempDir retries transient busy Windows errors within a bound and fails when exhausted", () => {
    const dir = makeTempDir("dotfiles-busy-rm-");
    let attempts = 0;
    removeTempDir(dir, {
      maxRetries: 5,
      retryDelayMs: 1,
      rm: (target) => {
        attempts += 1;
        if (attempts < 3) {
          const err: NodeJS.ErrnoException = new Error("resource busy");
          err.code = attempts === 1 ? "EBUSY" : "EPERM";
          throw err;
        }
        fs.rmSync(target, { recursive: true, force: true });
      },
    });
    expect(attempts).toBe(3);
    expect(fs.existsSync(dir)).toBe(false);

    const stuckDir = makeTempDir("dotfiles-stuck-rm-");
    let stuckAttempts = 0;
    try {
      expect(() =>
        removeTempDir(stuckDir, {
          maxRetries: 2,
          retryDelayMs: 1,
          rm: () => {
            stuckAttempts += 1;
            const err: NodeJS.ErrnoException = new Error("always busy");
            err.code = "EBUSY";
            throw err;
          },
        }),
      ).toThrow("always busy");
      expect(stuckAttempts).toBe(3);
    } finally {
      fs.rmSync(stuckDir, { recursive: true, force: true });
    }
  });

  test("provides null device, isolated git env, executable helpers, and Effect temp scoping", () =>
    Effect.runPromise(
      withTempDirEffect("dotfiles-effect-tmp-", (dir) =>
        Effect.sync(() => {
          expect(NULL_DEVICE).toBe(IS_WINDOWS ? "nul" : "/dev/null");
          const env = isolatedGitEnv({ CUSTOM_VAR: "1" });
          expect(env["GIT_CONFIG_GLOBAL"]).toBe(NULL_DEVICE);
          expect(env["GIT_CONFIG_NOSYSTEM"]).toBe("1");
          expect(env["CUSTOM_VAR"]).toBe("1");

          const script = joinPath(dir, "tool");
          fs.writeFileSync(script, "#!/bin/sh\n", "utf8");
          setModeIfPosix(script, 0o644);
          if (!IS_WINDOWS) {
            expect(isExecutable(script)).toBe(false);
          }
          setModeIfPosix(script, 0o755);
          expect(isExecutable(script)).toBe(true);
          expect(findExecutable("bun")).not.toBeNull();
        }),
      ),
    ));
});
