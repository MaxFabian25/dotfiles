import { describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { Effect, Result } from "effect";
import { ProcessLock } from "../src/index.ts";

const REPO_ROOT = path.resolve(import.meta.dir, "..", "..", "..");

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

describe("ProcessLock (kernel FFI flock / LockFileEx)", () => {
  test("blocks concurrent acquisition and releases cleanly after scope exits", () =>
    Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const dir = makeTempDir("dotfiles-lock-");
          const lockPath = path.join(dir, "test.lock");
          const lock = yield* ProcessLock;
          try {
            const inner = yield* lock.withLock(
              lockPath,
              Effect.result(lock.withLock(lockPath, Effect.succeed("nested"))),
            );
            expect(Result.isFailure(inner)).toBe(true);
            if (Result.isFailure(inner)) {
              expect(inner.failure._tag).toBe("LockHeldError");
            }
            const after = yield* lock.withLock(
              lockPath,
              Effect.succeed("reacquired"),
            );
            expect(after).toBe("reacquired");
          } finally {
            fs.rmSync(dir, { recursive: true, force: true });
          }
        }),
      ).pipe(Effect.provide(ProcessLock.layer)),
    ));

  test("auto-releases kernel lock immediately after child process is SIGKILLed", async () => {
    const dir = makeTempDir("dotfiles-lock-kill-");
    const lockPath = path.join(dir, "kill.lock");
    const readyPath = path.join(dir, "ready");
    const holderScript = path.join(dir, "holder.ts");
    const platformEntry = path.join(
      REPO_ROOT,
      "packages",
      "platform",
      "src",
      "process-lock.ts",
    );
    fs.symlinkSync(
      path.join(REPO_ROOT, "node_modules"),
      path.join(dir, "node_modules"),
    );
    fs.writeFileSync(
      path.join(dir, "bunfig.toml"),
      '[install]\nauto = "disable"\n',
      "utf8",
    );
    fs.writeFileSync(
      holderScript,
      [
        `import * as fs from "node:fs";`,
        `import { Effect } from "effect";`,
        `import { ProcessLock } from ${JSON.stringify(platformEntry)};`,
        `const program = Effect.gen(function* () {`,
        `  const lock = yield* ProcessLock;`,
        `  yield* lock.withLock(${JSON.stringify(lockPath)}, Effect.gen(function* () {`,
        `    fs.writeFileSync(${JSON.stringify(readyPath)}, "locked", "utf8");`,
        `    yield* Effect.never;`,
        `  }));`,
        `}).pipe(Effect.provide(ProcessLock.layer));`,
        `await Effect.runPromise(program);`,
      ].join("\n"),
      "utf8",
    );

    const child = Bun.spawn([process.execPath, holderScript], {
      cwd: REPO_ROOT,
      stdout: "pipe",
      stderr: "pipe",
    });
    try {
      const deadline = Date.now() + 10_000;
      while (!fs.existsSync(readyPath) && Date.now() < deadline) {
        await Bun.sleep(25);
      }
      expect(fs.existsSync(readyPath)).toBe(true);

      const whileHeld = await Effect.runPromise(
        Effect.gen(function* () {
          const lock = yield* ProcessLock;
          return yield* Effect.result(
            lock.withLock(lockPath, Effect.succeed("should-not-acquire")),
          );
        }).pipe(Effect.provide(ProcessLock.layer)),
      );
      expect(Result.isFailure(whileHeld)).toBe(true);
      if (Result.isFailure(whileHeld)) {
        expect(whileHeld.failure._tag).toBe("LockHeldError");
      }

      child.kill("SIGKILL");
      await child.exited;

      const afterKill = await Effect.runPromise(
        Effect.gen(function* () {
          const lock = yield* ProcessLock;
          return yield* lock.withLock(lockPath, Effect.succeed("recovered"));
        }).pipe(Effect.provide(ProcessLock.layer)),
      );
      expect(afterKill).toBe("recovered");
    } finally {
      child.kill("SIGKILL");
      await child.exited;
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test("excludes Python portable.exclusive_lock on the same lock file", async () => {
    const pyBin = Bun.which("python3") ?? Bun.which("python");
    if (pyBin === null) {
      return;
    }
    const dir = makeTempDir("dotfiles-lock-py-");
    const lockPath = path.join(dir, "interop.lock");
    const readyPath = path.join(dir, "ready");
    const releasePath = path.join(dir, "release");
    const pyCode = [
      "import sys, time",
      "from pathlib import Path",
      `sys.path.insert(0, ${JSON.stringify(REPO_ROOT)})`,
      "from portable import exclusive_lock",
      `with exclusive_lock(${JSON.stringify(lockPath)}):`,
      `    Path(${JSON.stringify(readyPath)}).write_text("1", encoding="utf-8")`,
      `    while not Path(${JSON.stringify(releasePath)}).exists():`,
      "        time.sleep(0.02)",
    ].join("\n");

    const child = Bun.spawn([pyBin, "-B", "-c", pyCode], {
      cwd: REPO_ROOT,
      stdout: "pipe",
      stderr: "pipe",
    });
    try {
      const deadline = Date.now() + 10_000;
      while (!fs.existsSync(readyPath) && Date.now() < deadline) {
        await Bun.sleep(25);
      }
      expect(fs.existsSync(readyPath)).toBe(true);

      const whilePythonHolds = await Effect.runPromise(
        Effect.gen(function* () {
          const lock = yield* ProcessLock;
          return yield* Effect.result(
            lock.withLock(lockPath, Effect.succeed("oops")),
          );
        }).pipe(Effect.provide(ProcessLock.layer)),
      );
      expect(Result.isFailure(whilePythonHolds)).toBe(true);
      if (Result.isFailure(whilePythonHolds)) {
        expect(whilePythonHolds.failure._tag).toBe("LockHeldError");
      }

      fs.writeFileSync(releasePath, "go", "utf8");
      expect(await child.exited).toBe(0);

      const afterPythonReleases = await Effect.runPromise(
        Effect.gen(function* () {
          const lock = yield* ProcessLock;
          return yield* lock.withLock(lockPath, Effect.succeed("bun-acquired"));
        }).pipe(Effect.provide(ProcessLock.layer)),
      );
      expect(afterPythonReleases).toBe("bun-acquired");
    } finally {
      fs.writeFileSync(releasePath, "go", "utf8");
      child.kill();
      await child.exited;
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
