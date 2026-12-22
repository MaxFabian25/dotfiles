import { describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { AtomicFs, ProcessLock } from "@dotfiles/platform";
import { makeTempDir, removeTempDir } from "@dotfiles/platform/testing";
import { Effect, Fiber, Layer, Result } from "effect";
import { TestClock } from "effect/testing";
import {
  listActiveClaims,
  releaseClaim,
  takeClaim,
  waitClaim,
} from "../src/claims.ts";

const ClaimsLayer = Layer.mergeAll(
  ProcessLock.layer,
  AtomicFs.layer,
  TestClock.layer(),
);

describe("claims (kernel ProcessLock + TestClock)", () => {
  test("creates, renews preserving since, rejects competing owner, and expires deterministically", () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const dir = makeTempDir("dotfiles-claims-");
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
          removeTempDir(dir);
        }
      }).pipe(Effect.provide(ClaimsLayer)),
    ));

  test("a claim file that holds no claim counts as free", () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const dir = makeTempDir("dotfiles-claims-unreadable-");
        try {
          yield* TestClock.setTime(Date.parse("2026-11-29T12:00:00Z"));
          for (const text of ["{", "null", '{"who":"thread-a"}']) {
            fs.writeFileSync(path.join(dir, "windows-pull.json"), text);
            expect(yield* listActiveClaims(dir)).toEqual([]);
            const taken = yield* takeClaim({
              claimsDir: dir,
              name: "windows-pull",
              who: "thread-b",
              hours: 1,
            });
            expect(taken.who).toBe("thread-b");
          }
        } finally {
          removeTempDir(dir);
        }
      }).pipe(Effect.provide(ClaimsLayer)),
    ));

  test("a claim with a field this version does not know is still held", () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const dir = makeTempDir("dotfiles-claims-newer-");
        try {
          yield* TestClock.setTime(Date.parse("2026-11-29T12:00:00Z"));
          fs.writeFileSync(
            path.join(dir, "windows-pull.json"),
            JSON.stringify({
              who: "thread-a",
              since: "2026-11-29T11:00:00Z",
              until: "2026-11-29T13:00:00Z",
              machine: "laptop",
            }),
          );
          const taken = yield* Effect.result(
            takeClaim({
              claimsDir: dir,
              name: "windows-pull",
              who: "thread-b",
            }),
          );
          expect(
            Result.isFailure(taken) ? taken.failure._tag : "taken by thread-b",
          ).toBe("ClaimConflictError");
          expect(
            (yield* listActiveClaims(dir)).map(({ record }) => record.who),
          ).toEqual(["thread-a"]);
        } finally {
          removeTempDir(dir);
        }
      }).pipe(Effect.provide(ClaimsLayer)),
    ));

  test("waitClaim returns free on release, free on expiry, follows a new owner, and times out at deadline", () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const dir = makeTempDir("dotfiles-claims-w-");
        try {
          yield* TestClock.setTime(Date.parse("2026-11-29T12:00:00Z"));

          const waitForSleep = Effect.gen(function* () {
            while (true) {
              const sleeps = yield* TestClock.testClockWith((tc) =>
                Effect.sync(() => tc.stateUnsafe().sleeps),
              );
              if (sleeps.length > 0) {
                return;
              }
              yield* TestClock.testClockWith((tc) =>
                tc.withLive(Effect.sleep("1 millis")),
              );
            }
          });

          // 1. Release: waiter wakes and returns free without acquiring the claim.
          yield* takeClaim({
            claimsDir: dir,
            name: "desktop",
            who: "thread-a",
            hours: 2,
          });
          const releaseFiber = yield* Effect.forkChild(
            waitClaim({
              claimsDir: dir,
              name: "desktop",
              timeoutSeconds: 60,
              pollIntervalMs: 1000,
            }),
          );
          yield* waitForSleep;
          yield* TestClock.adjust("500 millis");
          yield* releaseClaim(dir, "desktop", "thread-a");
          yield* TestClock.adjust("1 second");
          const releasedRes = yield* Fiber.join(releaseFiber);
          expect(releasedRes).toEqual({ status: "free", claim: "desktop" });
          expect(yield* listActiveClaims(dir)).toEqual([]);

          // 2. Expiry: waiter returns free once the claim reaches its until time.
          yield* takeClaim({
            claimsDir: dir,
            name: "desktop",
            who: "thread-a",
            hours: 1,
          });
          const expiryFiber = yield* Effect.forkChild(
            waitClaim({
              claimsDir: dir,
              name: "desktop",
              timeoutSeconds: 7200,
              pollIntervalMs: 60_000,
            }),
          );
          yield* waitForSleep;
          yield* TestClock.adjust("1 hour");
          const expiredRes = yield* Fiber.join(expiryFiber);
          expect(expiredRes).toEqual({ status: "free", claim: "desktop" });

          // 3. New owner: claim changes hands before poll; waiter sees the new owner and times out at deadline.
          yield* takeClaim({
            claimsDir: dir,
            name: "desktop",
            who: "thread-a",
            hours: 1,
          });
          const handoffFiber = yield* Effect.forkChild(
            waitClaim({
              claimsDir: dir,
              name: "desktop",
              timeoutSeconds: 10,
              pollIntervalMs: 1000,
            }),
          );
          yield* waitForSleep;
          yield* TestClock.adjust("500 millis");
          yield* releaseClaim(dir, "desktop", "thread-a");
          yield* takeClaim({
            claimsDir: dir,
            name: "desktop",
            who: "thread-b",
            hours: 1,
          });
          yield* TestClock.adjust("10 seconds");
          const handoffRes = yield* Fiber.join(handoffFiber);
          expect(handoffRes.status).toBe("timeout");
          if (handoffRes.status === "timeout") {
            expect(handoffRes.holder.who).toBe("thread-b");
          }

          // 4. Timeout: claim stays occupied past deadline.
          const timeoutFiber = yield* Effect.forkChild(
            waitClaim({
              claimsDir: dir,
              name: "desktop",
              timeoutSeconds: 5,
              pollIntervalMs: 1000,
            }),
          );
          yield* waitForSleep;
          yield* TestClock.adjust("5 seconds");
          const timeoutRes = yield* Fiber.join(timeoutFiber);
          expect(timeoutRes.status).toBe("timeout");
          if (timeoutRes.status === "timeout") {
            expect(timeoutRes.holder.who).toBe("thread-b");
          }
        } finally {
          removeTempDir(dir);
        }
      }).pipe(Effect.provide(ClaimsLayer)),
    ));
});
