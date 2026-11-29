import { describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { AtomicFs, ProcessLock } from "@dotfiles/platform";
import { Effect, Layer, Result } from "effect";
import { TestClock } from "effect/testing";
import { listActiveClaims, releaseClaim, takeClaim } from "../src/claims.ts";

const ClaimsLayer = Layer.mergeAll(
  ProcessLock.layer,
  AtomicFs.layer,
  TestClock.layer(),
);

describe("claims (kernel ProcessLock + TestClock)", () => {
  test("creates, renews preserving since, rejects competing owner, and expires deterministically", () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dotfiles-claims-"));
        try {
          yield* TestClock.setTime(Date.parse("2026-11-29T12:00:00Z"));
          const first = yield* takeClaim({
            claimsDir: dir,
            name: "windows-pull",
            who: "thread-a",
            hours: 2,
            note: "pulling release",
          });
          expect(first.since).toBe("2026-11-29T12:00:00Z");
          expect(first.until).toBe("2026-11-29T14:00:00Z");

          const conflict = yield* Effect.result(
            takeClaim({
              claimsDir: dir,
              name: "windows-pull",
              who: "thread-b",
              hours: 1,
            }),
          );
          expect(Result.isFailure(conflict)).toBe(true);
          if (Result.isFailure(conflict)) {
            expect(conflict.failure._tag).toBe("ClaimConflictError");
          }

          yield* TestClock.adjust("1 hour");
          const renewed = yield* takeClaim({
            claimsDir: dir,
            name: "windows-pull",
            who: "thread-a",
            hours: 2,
          });
          expect(renewed.since).toBe("2026-11-29T12:00:00Z");
          expect(renewed.until).toBe("2026-11-29T15:00:00Z");
          expect(renewed.note).toBe("pulling release");

          const activeBefore = yield* listActiveClaims(dir);
          expect(activeBefore.length).toBe(1);

          yield* TestClock.adjust("2 hours");
          const activeAfterExpiry = yield* listActiveClaims(dir);
          expect(activeAfterExpiry.length).toBe(0);

          const takenAfterExpiry = yield* takeClaim({
            claimsDir: dir,
            name: "windows-pull",
            who: "thread-b",
            hours: 1,
          });
          expect(takenAfterExpiry.who).toBe("thread-b");

          const wrongRelease = yield* Effect.result(
            releaseClaim(dir, "windows-pull", "thread-a"),
          );
          expect(Result.isFailure(wrongRelease)).toBe(true);

          expect(yield* releaseClaim(dir, "windows-pull", "thread-b")).toBe(
            true,
          );
          expect(yield* listActiveClaims(dir)).toEqual([]);
        } finally {
          fs.rmSync(dir, { recursive: true, force: true });
        }
      }).pipe(Effect.provide(ClaimsLayer)),
    ));
});
