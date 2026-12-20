import { describe, expect, test } from "vite-plus/test";
import { Effect } from "effect";
import { formatDevtoolsStatus } from "../src/index.ts";

describe("formatDevtoolsStatus", () => {
  test("sorts tool names canonically", () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const out = yield* formatDevtoolsStatus(["skill-draft", "leaks"]);
        expect(out).toBe('{"tools":["leaks","skill-draft"]}');
      }),
    ));
});
