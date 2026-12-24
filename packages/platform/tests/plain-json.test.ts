import { expect, test } from "bun:test";
import { jsonText } from "../src/plain-json.ts";
import type { PlainJson } from "../src/plain-json.ts";

interface Row {
  readonly id: number;
  readonly note?: string;
}

test("jsonText writes what JSON.stringify writes", () => {
  const row: Row = { id: 1 };
  const rows: ReadonlyArray<Row> = [row, { id: 2, note: "æ\u2028" }];
  expect(jsonText(rows)).toBe(JSON.stringify(rows));
  expect(jsonText(rows, 2)).toBe(JSON.stringify(rows, null, 2));
  expect(jsonText("a")).toBe('"a"');
  expect(jsonText(null)).toBe("null");
});

test("jsonText's type refuses a value that may have no JSON text", () => {
  const parsed: unknown = {};
  const maybe: string | undefined = [""][0];
  const texts = [
    // @ts-expect-error -- `undefined` has no JSON text
    () => jsonText(undefined),
    // @ts-expect-error -- it may be `undefined`
    () => jsonText(maybe),
    // @ts-expect-error -- nobody knows what it is
    () => jsonText(parsed),
    // @ts-expect-error -- a bigint throws
    () => jsonText(1n),
    // @ts-expect-error -- an error writes `{}`
    () => jsonText(new Error("a")),
    // @ts-expect-error -- a Map writes `{}`
    () => jsonText(new Map([["a", 1]])),
    // @ts-expect-error -- a function has no JSON text
    () => jsonText(() => 1),
  ];
  expect(texts).toHaveLength(7);
  // `any` can be all of these.
  type OfAny = PlainJson<ReturnType<typeof JSON.parse>>;
  const refused: [OfAny] extends [never] ? true : false = true;
  expect(refused).toBe(true);
});
