import { HANG_MS } from "@dotfiles/platform/testing";
import { describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { Effect, Result } from "effect";
import {
  lockFree,
  ProcessLock,
  processRunning,
  processStart,
} from "../src/index.ts";
import { resolvePosixFlock } from "../src/process-lock.ts";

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
        // Why: Bun 1.5+ exits with code 13 on an unsettled top-level await with no ref'd handle (such as Effect.never).
        `    yield* Effect.sleep("1 hour");`,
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
      const deadline = Date.now() + HANG_MS;
      while (!fs.existsSync(readyPath) && Date.now() < deadline) {
        await Bun.sleep(25);
      }
      expect(fs.existsSync(readyPath)).toBe(true);

      const whileHeld = await Effect.runPromise(
        Effect.gen(function* () {
          const lock = yield* ProcessLock;
          const freeViaService = yield* lock.lockFree(lockPath);
          expect(freeViaService).toBe(false);
          expect(lockFree(lockPath)).toBe(false);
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

      expect(lockFree(lockPath)).toBe(true);
      const afterKill = await Effect.runPromise(
        Effect.gen(function* () {
          const lock = yield* ProcessLock;
          expect(yield* lock.lockFree(lockPath)).toBe(true);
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

  test("a recording lock names its holder while it holds the lock, and only then", () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const dir = makeTempDir("dotfiles-lock-holder-");
        const lockPath = path.join(dir, "pull.lock");
        const lock = yield* ProcessLock;
        try {
          expect(yield* lock.holder(lockPath)).toBeNull();
          const held = yield* lock.withLock(lockPath, lock.holder(lockPath), {
            record: { command: "dotfiles pull --update" },
          });
          expect(held?.pid).toBe(process.pid);
          expect(held?.command).toBe("dotfiles pull --update");
          expect(held?.since).toMatch(
            /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d[+-]\d\d:\d\d$/u,
          );
          expect(fs.existsSync(`${lockPath}.holder`)).toBe(false);
          expect(yield* lock.holder(lockPath)).toBeNull();
          for (const note of ["{", "null", '{"pid":1}']) {
            fs.writeFileSync(`${lockPath}.holder`, note);
            expect(yield* lock.holder(lockPath)).toBeNull();
          }
          fs.writeFileSync(
            `${lockPath}.holder`,
            JSON.stringify({
              pid: process.pid,
              procStart: "1",
              command: "a run whose PID this process has since reused",
              since: "2026-11-30T03:00:00+01:00",
            }),
          );
          const reused = yield* lock.holder(lockPath);
          expect(reused === null).toBe(
            process.platform === "linux" || process.platform === "win32",
          );
        } finally {
          fs.rmSync(dir, { recursive: true, force: true });
        }
      }).pipe(Effect.provide(ProcessLock.layer)),
    ));

  test("lockFree returns true for absent or unlocked files without creating a stray file", () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const dir = makeTempDir("dotfiles-lock-free-");
        const absentPath = path.join(dir, "absent.lock");
        const lock = yield* ProcessLock;
        try {
          expect(lockFree(absentPath)).toBe(true);
          expect(yield* lock.lockFree(absentPath)).toBe(true);
          expect(fs.existsSync(absentPath)).toBe(false);

          const heldProbe = yield* lock.withLock(
            absentPath,
            lock.lockFree(absentPath),
          );
          expect(heldProbe).toBe(false);
          expect(lockFree(absentPath)).toBe(true);
          expect(yield* lock.lockFree(absentPath)).toBe(true);
        } finally {
          fs.rmSync(dir, { recursive: true, force: true });
        }
      }).pipe(Effect.provide(ProcessLock.layer)),
    ));

  test("resolvePosixFlock falls back from libc.so.6 to musl candidates and aggregates all failures", () => {
    const attempted: Array<string> = [];
    const fakeFlock = () => 0;
    const resolved = resolvePosixFlock("linux", (libName) => {
      attempted.push(libName);
      if (libName === "libc.musl-x86_64.so.1") {
        return { symbols: { flock: fakeFlock } };
      }
      throw new Error(`cannot open ${libName}`);
    });
    expect(resolved.symbols.flock).toBe(fakeFlock);
    expect(attempted).toEqual(["libc.so.6", "libc.musl-x86_64.so.1"]);

    expect(() =>
      resolvePosixFlock("linux", (libName) => {
        throw new Error(`missing ${libName}`);
      }),
    ).toThrow(
      /libc\.so\.6: missing libc\.so\.6.*libc\.musl-x86_64\.so\.1: missing libc\.musl-x86_64\.so\.1.*libc\.musl-aarch64\.so\.1: missing libc\.musl-aarch64\.so\.1.*libc\.so: missing libc\.so/u,
    );
  });

  test("a PID that no process has is not running, and this process is", () => {
    // On Windows the first is the ERROR_INVALID_PARAMETER of OpenProcess, the one failure that means no process.
    expect(processRunning(4_194_300, null)).toBe(false);
    expect(processRunning(4_194_300, "1")).toBe(false);
    expect(processRunning(process.pid, processStart())).toBe(true);
  });
});
