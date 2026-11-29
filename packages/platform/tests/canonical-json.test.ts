import { describe, expect, test } from "bun:test";
import { Effect, Result } from "effect";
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
});
