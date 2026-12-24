import { expect, spyOn, test } from "bun:test";
import { STEPS } from "@dotfiles/core";
import { Effect, Fiber } from "effect";
import { TestClock } from "effect/testing";
import { sayBlockers } from "../src/commands/sync.ts";

test("a new plan after a stop that takes more than 5 minutes is given up, and the message says to pull again", async () => {
  const log = spyOn(console, "log").mockImplementation(() => {});
  try {
    const plan = await Effect.runPromise(
      Effect.gen(function* () {
        const said = yield* Effect.forkChild(sayBlockers(Effect.never, false), {
          startImmediately: true,
        });
        yield* TestClock.adjust("4 minutes");
        expect(log).not.toHaveBeenCalled();
        yield* TestClock.adjust("1 minute");
        return yield* Fiber.join(said);
      }).pipe(Effect.provide(TestClock.layer())),
    );
    expect(plan).toBeUndefined();
    expect(log.mock.calls).toEqual([
      [
        `Sync could not plan again after the stop, so what blocks this machine now is not known: the new plan took more than 5 minutes · ${STEPS.pullAgain()}`,
      ],
    ]);
  } finally {
    log.mockRestore();
  }
});
