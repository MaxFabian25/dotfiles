import { describe, expect, test } from "vite-plus/test";
import * as fs from "node:fs";
import * as path from "node:path";
import { Effect, Result } from "effect";
import { AtomicFs, writeAtomicFileSync } from "../src/index.ts";
import { makeTempDir, removeTempDir } from "../testing/fixtures.ts";

describe("AtomicFs", () => {
  test("writes atomically, enforces CAS expectedSha256, and writes backup on overwrite", () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const dir = makeTempDir("dotfiles-atomic-");
        const target = path.join(dir, "nested", "config.json");
        const backups = path.join(dir, "backups");
        const afs = yield* AtomicFs;
        try {
          expect(yield* afs.readBytesOptional(target)).toBeNull();
          const sha1 = yield* afs.writeAtomicText(target, '{"v":1}\n');
          const read1 = yield* afs.readBytesOptional(target);
          expect(read1).not.toBeNull();

          const conflict = yield* Effect.result(
            afs.writeIfUnchanged(
              target,
              new TextEncoder().encode('{"v":2}\n'),
              "0000",
              backups,
            ),
          );
          expect(Result.isFailure(conflict)).toBe(true);
          if (Result.isFailure(conflict)) {
            expect(conflict.failure._tag).toBe("ConcurrentEditError");
          }

          const sha2 = yield* afs.writeIfUnchanged(
            target,
            new TextEncoder().encode('{"v":2}\n'),
            sha1,
            backups,
          );
          expect(sha2).not.toBe(sha1);
          expect(fs.readFileSync(target, "utf8")).toBe('{"v":2}\n');
          const backupFiles = fs.readdirSync(backups);
          expect(backupFiles.length).toBe(1);
        } finally {
          removeTempDir(dir);
        }
      }).pipe(Effect.provide(AtomicFs.layer)),
    ));

  test("applies final file mode to staged file before publication", () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const dir = makeTempDir("dotfiles-atomic-");
        const target = path.join(dir, "secret.json");
        const afs = yield* AtomicFs;
        let stagedMode: number | undefined;
        let stagedBesideTarget = false;
        try {
          yield* afs.writeAtomicText(target, '{"secret":true}\n', {
            mode: 0o600,
            beforeRename: (stagedPath) => {
              stagedBesideTarget = path.dirname(stagedPath) === dir;
              if (process.platform !== "win32") {
                stagedMode = fs.statSync(stagedPath).mode & 0o777;
              }
            },
          });
          expect(stagedBesideTarget).toBe(true);
          if (process.platform !== "win32") {
            expect(stagedMode).toBe(0o600);
            expect(fs.statSync(target).mode & 0o777).toBe(0o600);
          }
          expect(fs.readdirSync(dir)).toEqual(["secret.json"]);
        } finally {
          removeTempDir(dir);
        }
      }).pipe(Effect.provide(AtomicFs.layer)),
    ));

  test("failed replacement preserves existing file and cleans up staged temp file", () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const dir = makeTempDir("dotfiles-atomic-");
        const target = path.join(dir, "state.json");
        fs.writeFileSync(target, "original\n", "utf8");
        const afs = yield* AtomicFs;
        try {
          const outcome = yield* Effect.result(
            afs.writeAtomicText(target, "replacement\n", {
              mode: 0o600,
              rename: () => {
                const err: NodeJS.ErrnoException = new Error(
                  "simulated I/O error",
                );
                err.code = "EIO";
                throw err;
              },
            }),
          );
          expect(Result.isFailure(outcome)).toBe(true);
          expect(fs.readFileSync(target, "utf8")).toBe("original\n");
          expect(fs.readdirSync(dir)).toEqual(["state.json"]);
        } finally {
          removeTempDir(dir);
        }
      }).pipe(Effect.provide(AtomicFs.layer)),
    ));

  test("lost lock in beforeRename aborts immediately without replacing or retrying", () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const dir = makeTempDir("dotfiles-atomic-");
        const target = path.join(dir, "receipt.json");
        fs.writeFileSync(target, "before\n", "utf8");
        const afs = yield* AtomicFs;
        let guardCalls = 0;
        try {
          const outcome = yield* Effect.result(
            afs.writeAtomicText(target, "after\n", {
              mode: 0o600,
              beforeRename: () => {
                guardCalls += 1;
                throw new Error("lock lost before publish");
              },
            }),
          );
          expect(Result.isFailure(outcome)).toBe(true);
          expect(guardCalls).toBe(1);
          expect(fs.readFileSync(target, "utf8")).toBe("before\n");
          expect(fs.readdirSync(dir)).toEqual(["receipt.json"]);
        } finally {
          removeTempDir(dir);
        }
      }).pipe(Effect.provide(AtomicFs.layer)),
    ));

  test("retries transient Windows contention (EACCES/EBUSY) until replacement succeeds", () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const dir = makeTempDir("dotfiles-atomic-");
        const target = path.join(dir, "contended.json");
        fs.writeFileSync(target, "v1\n", "utf8");
        const afs = yield* AtomicFs;
        let attempts = 0;
        try {
          yield* afs.writeAtomicText(target, "v2\n", {
            mode: 0o600,
            retryDelayMs: 1,
            maxRetries: 5,
            rename: (from, to) => {
              attempts += 1;
              if (attempts === 1) {
                const err: NodeJS.ErrnoException = new Error("busy");
                err.code = "EBUSY";
                throw err;
              }
              if (attempts === 2) {
                const err: NodeJS.ErrnoException = new Error("access denied");
                err.code = "EACCES";
                throw err;
              }
              fs.renameSync(from, to);
            },
          });
          expect(attempts).toBe(3);
          expect(fs.readFileSync(target, "utf8")).toBe("v2\n");
          expect(fs.readdirSync(dir)).toEqual(["contended.json"]);
        } finally {
          removeTempDir(dir);
        }
      }).pipe(Effect.provide(AtomicFs.layer)),
    ));

  test("writeAtomicFileSync enforces mode before rename, cleans up on lost lock, and retries contention", () => {
    const dir = makeTempDir("dotfiles-atomic-sync-");
    const target = path.join(dir, "record.json");
    fs.writeFileSync(target, "v1\n", "utf8");
    try {
      let stagedMode: number | undefined;
      let attempts = 0;
      writeAtomicFileSync(target, "v2\n", {
        mode: 0o600,
        retryDelayMs: 1,
        beforeRename: (stagedPath) => {
          if (process.platform !== "win32") {
            stagedMode = fs.statSync(stagedPath).mode & 0o777;
          }
        },
        rename: (from, to) => {
          attempts += 1;
          if (attempts === 1) {
            const err: NodeJS.ErrnoException = new Error("transient lock");
            err.code = "EPERM";
            throw err;
          }
          fs.renameSync(from, to);
        },
      });
      expect(attempts).toBe(2);
      if (process.platform !== "win32") {
        expect(stagedMode).toBe(0o600);
        expect(fs.statSync(target).mode & 0o777).toBe(0o600);
      }
      expect(fs.readFileSync(target, "utf8")).toBe("v2\n");
      expect(fs.readdirSync(dir)).toEqual(["record.json"]);

      expect(() =>
        writeAtomicFileSync(target, "v3\n", {
          mode: 0o600,
          beforeRename: () => {
            throw new Error("lost ownership");
          },
        }),
      ).toThrow("lost ownership");
      expect(fs.readFileSync(target, "utf8")).toBe("v2\n");
      expect(fs.readdirSync(dir)).toEqual(["record.json"]);
    } finally {
      removeTempDir(dir);
    }
  });
});
