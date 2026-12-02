import { describe, expect, test } from "bun:test";
import * as path from "node:path";
import { stringifyCanonicalJson } from "../src/host-state.ts";
import { Effect } from "effect";
import {
  DeviceRoots,
  EntrySource,
  computeIntent,
  editedOwned,
  loadSetup,
  staleEntries,
} from "../src/index.ts";
import type { LooseSkill } from "../src/index.ts";

const REPO_ROOT = path.resolve(import.meta.dir, "../../..");
const PUBLIC_SETUP = path.join(REPO_ROOT, "setup");

describe("RFC 8785 lock input", () => {
  test("serializes the RFC's primitive vector without losing Unicode or changing escape spelling", () => {
    const input: unknown = JSON.parse(
      '{"numbers":[333333333.33333329,1E30,4.50,2e-3,1e-27],"string":"\\u20ac$\\u000F\\u000aA\'\\u0042\\u0022\\u005c\\\\\\"\\/","literals":[null,true,false]}',
    );
    expect(stringifyCanonicalJson(input)).toBe(
      '{"literals":[null,true,false],"numbers":[333333333.3333333,1e+30,4.5,0.002,1e-27],"string":"€$\\u000f\\nA\'B\\"\\\\\\\\\\"/"}',
    );
  });

  test("sorts unescaped keys by UTF-16 and leaves array order and Unicode normalization alone", () => {
    expect(
      stringifyCanonicalJson([
        {
          "\uFB33": 7,
          "😀": 6,
          "€": 5,
          ö: 4,
          "\u0080": 3,
          "1": 2,
          "\r": 1,
        },
        { "2": "é", "10": "e\u0301" },
      ]),
    ).toBe(
      '[{"\\r":1,"1":2,"\u0080":3,"ö":4,"€":5,"😀":6,"\uFB33":7},{"10":"e\u0301","2":"é"}]',
    );
  });

  test("formats Appendix B double-precision boundaries", () => {
    const view = new DataView(new ArrayBuffer(8));
    for (const [bits, expected] of [
      [0x8000000000000000n, "0"],
      [0x0000000000000001n, "5e-324"],
      [0x7fefffffffffffffn, "1.7976931348623157e+308"],
      [0x4430000000000000n, "295147905179352830000"],
      [0x44b52d02c7e14af5n, "9.999999999999997e+22"],
      [0x44b52d02c7e14af6n, "1e+23"],
      [0x444b1ae4d6e2ef4fn, "999999999999999900000"],
      [0x444b1ae4d6e2ef50n, "1e+21"],
      [0x3eb0c6f7a0b5ed8cn, "9.999999999999997e-7"],
      [0x3eb0c6f7a0b5ed8dn, "0.000001"],
    ] as const) {
      view.setBigUint64(0, bits);
      expect(stringifyCanonicalJson(view.getFloat64(0))).toBe(expected);
    }
  });

  test("rejects lone surrogates in keys and values and rejects non-finite numbers", () => {
    for (const input of [{ "\uD800": 0 }, ["\uDEAD"], "\\\uD800"]) {
      expect(() => stringifyCanonicalJson(input)).toThrow("Lone surrogate");
    }
    for (const input of [Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(() => stringifyCanonicalJson(input)).toThrow("Non-finite number");
    }
    expect(stringifyCanonicalJson({ "\\ud800": "\\udead" })).toBe(
      '{"\\\\ud800":"\\\\udead"}',
    );
  });

  test("lock intents hash the literal UTF-8 bytes of a non-ASCII source", () => {
    const skill: LooseSkill = {
      entryKind: "loose",
      name: "test",
      visibility: "public",
      note: "",
      source: EntrySource.LocalSource({
        path: "skills/café-😀",
        digest:
          "sha256:0000000000000000000000000000000000000000000000000000000000000000",
        variants: {},
      }),
      place: { agents: true },
      codexEnableRow: false,
    };
    expect(computeIntent(skill, {})).toBe(
      "sha256:c91b53dd1c2f4a155a042142315f7b5934c857123825d48ae9a07a0a59dbab8d",
    );
  });
});

describe("PublicSetupLocks", () => {
  test("every lock matches its entry", () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const setup = yield* loadSetup({
          publicRoot: PUBLIC_SETUP,
          privateRoot: null,
        });
        expect([...staleEntries(setup)].sort()).toEqual([]);
      }),
    ));

  test("every owned source matches the tree its entry pins", () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const setup = yield* loadSetup({
          publicRoot: PUBLIC_SETUP,
          privateRoot: null,
        });
        const edited = yield* editedOwned(setup, DeviceRoots.current());
        expect([...edited.keys()].sort()).toEqual([]);
      }),
    ));
});
