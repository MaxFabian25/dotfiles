import { describe, expect, test } from "bun:test";
import { Effect, Result } from "effect";
import { CommandRunner } from "../src/index.ts";

describe("CommandRunner", () => {
  test("captures stdout, stderr, and exitCode cleanly", () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const runner = yield* CommandRunner;
        const res = yield* runner.run({
          cmd: [
            process.execPath,
            "-e",
            'console.log("hi"); console.error("err");',
          ],
        });
        expect(res.exitCode).toBe(0);
        expect(res.stdout.trim()).toBe("hi");
        expect(res.stderr.trim()).toBe("err");
      }).pipe(Effect.provide(CommandRunner.layer)),
    ));

  test("aborts and kills a long-running subprocess on Effect.timeout", () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const runner = yield* CommandRunner;
        const res = yield* Effect.result(
          runner
            .run({
              cmd: [process.execPath, "-e", "await Bun.sleep(10000);"],
            })
            .pipe(Effect.timeout("150 millis")),
        );
        expect(Result.isFailure(res)).toBe(true);
      }).pipe(Effect.provide(CommandRunner.layer)),
    ));
});
