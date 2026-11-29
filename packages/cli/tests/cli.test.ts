import { describe, expect, test } from "bun:test";
import { Effect } from "effect";
import { runCli } from "../src/index.ts";

describe("runCli", () => {
  test("returns 0 for version and 2 for unknown command", () =>
    Effect.runPromise(
      Effect.gen(function* () {
        expect(yield* runCli(["version"])).toBe(0);
        expect(yield* runCli(["unknown-cmd"])).toBe(2);
      }),
    ));
});
