import { describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { Effect, Result } from "effect";
import { AtomicFs } from "../src/index.ts";

describe("AtomicFs", () => {
  test("writes atomically, enforces CAS expectedSha256, and writes backup on overwrite", () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dotfiles-atomic-"));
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
          fs.rmSync(dir, { recursive: true, force: true });
        }
      }).pipe(Effect.provide(AtomicFs.layer)),
    ));
});
