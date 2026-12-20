import { describe, expect, test } from "vite-plus/test";
import { DateTime, Effect, Result } from "effect";
import { encodeCanonicalJson } from "../src/index.ts";

describe("encodeCanonicalJson", () => {
  test("sorts object keys deterministically in UTF-16 code-unit order and strips undefined", () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const out = yield* encodeCanonicalJson({
          "10": "ten",
          "2": "two",
          b: 1,
          a: { d: true, c: undefined, b: -0 },
          unicode: "øæå",
        });
        expect(out).toBe(
          '{"10":"ten","2":"two","a":{"b":0,"d":true},"b":1,"unicode":"øæå"}',
        );
      }),
    ));

  test("rejects non-finite numbers with CanonicalJsonError", () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const res = yield* Effect.result(
          encodeCanonicalJson({ bad: Number.NaN }),
        );
        expect(Result.isFailure(res)).toBe(true);
        if (Result.isFailure(res)) {
          expect(res.failure._tag).toBe("CanonicalJsonError");
        }
      }),
    ));

  test("rejects Date, Map, Set, and sparse arrays instead of silently encoding {}", () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const sparse: Array<number> = [];
        sparse[0] = 1;
        sparse[2] = 3;
        const invalidInputs: ReadonlyArray<unknown> = [
          DateTime.toDateUtc(DateTime.makeUnsafe("2026-11-29T00:00:00Z")),
          new Map([["a", 1]]),
          new Set(["a"]),
          sparse,
          [1, undefined, 3],
        ];
        for (const input of invalidInputs) {
          const res = yield* Effect.result(encodeCanonicalJson(input));
          expect(Result.isFailure(res)).toBe(true);
          if (Result.isFailure(res)) {
            expect(res.failure._tag).toBe("CanonicalJsonError");
          }
        }
      }),
    ));
});
