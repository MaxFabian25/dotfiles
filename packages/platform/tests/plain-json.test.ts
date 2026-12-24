import { expect, test } from "bun:test";
import { jsonText } from "../src/plain-json.ts";
import type { PlainJson } from "../src/plain-json.ts";

interface Row {
  readonly id: number;
  readonly note?: string;
  readonly at?: Date | undefined;
}

/** No field is needed, so TypeScript lets almost any record fit. */
type Options = Partial<Row>;

type Json =
  | string
  | number
  | boolean
  | null
  | ReadonlyArray<Json>
  | { readonly [key: string]: Json };

test("jsonText writes what JSON.stringify writes", () => {
  const row: Row = { id: 1, at: new Date(0) };
  const rows: ReadonlyArray<Row> = [row, { id: 2, note: "æ\u2028" }];
  const tree: Json = { a: [1, { b: null }], c: "d" };
  const problem: { name: string; message: string } = { name: "a", message: "" };
  expect(jsonText(rows)).toBe(JSON.stringify(rows));
  expect(jsonText(rows, 2)).toBe(JSON.stringify(rows, null, 2));
  expect(jsonText(tree)).toBe(JSON.stringify(tree));
  expect(jsonText({ tree })).toBe(JSON.stringify({ tree }));
  expect(jsonText(problem)).toBe(JSON.stringify(problem));
  expect(jsonText("a")).toBe('"a"');
  expect(jsonText(null)).toBe("null");
});

test("jsonText's type refuses a value that may have no JSON text", () => {
  const parsed: unknown = {};
  const settings: Record<string, unknown> = {};
  const anything: object = {};
  const maybe: string | undefined = [""][0];
  const maybeTree: { readonly tree: Json } | Json | undefined = [""][0];
  const present: {} = {};
  class Point {
    readonly x = 1;
  }
  const texts = [
    // @ts-expect-error -- `undefined` has no JSON text
    () => jsonText(undefined),
    // @ts-expect-error -- it may be `undefined`
    () => jsonText(maybe),
    // @ts-expect-error -- it may be `undefined`
    () => jsonText(maybeTree),
    // @ts-expect-error -- `{}` takes everything except `undefined` and `null`
    () => jsonText(present),
    // @ts-expect-error -- `{}` as a part of it
    () => jsonText({ present }),
    // @ts-expect-error -- nobody knows what it is
    () => jsonText(parsed),
    // @ts-expect-error -- nobody knows what is in it
    () => jsonText(settings),
    // @ts-expect-error -- a function is an `object` too
    () => jsonText(anything),
    // @ts-expect-error -- `map` passes the index as the indentation
    () => ["a"].map(jsonText),
    // @ts-expect-error -- a bigint throws
    () => jsonText(1n),
    // @ts-expect-error -- a bigint throws at any depth
    () => jsonText([{ size: 1n }]),
    // @ts-expect-error -- an error writes `{}`
    () => jsonText(new Error("a")),
    // @ts-expect-error -- a Map writes `{}`
    () => jsonText({ seen: new Map([["a", 1]]) }),
    // @ts-expect-error -- a promise writes `{}`
    () => jsonText(Promise.resolve(1)),
    // @ts-expect-error -- a function has no JSON text
    () => jsonText(Object.assign(() => 1, { a: 1 })),
    // @ts-expect-error -- a class has no JSON text
    () => jsonText(Point),
  ];
  expect(texts).toHaveLength(16);
  // `any` can be all of these.
  type Any = ReturnType<typeof JSON.parse>;
  type LooseTree =
    string | number | boolean | null | LooseTree[] | { [key: string]: Any };
  type LooseList =
    string | number | boolean | null | Any[] | { [key: string]: LooseList };
  type Fits<A> = [A] extends [PlainJson<A>] ? true : false;
  const fits: [
    Fits<Any>,
    Fits<{ rows: Any }>,
    Fits<Any[]>,
    Fits<LooseTree>,
    Fits<LooseList>,
    Fits<Row>,
    Fits<Options>,
    Fits<{ readonly rows: ReadonlyArray<Options> }>,
    Fits<Readonly<Record<string, Options>>>,
  ] = [false, false, false, false, false, true, true, true, true];
  expect(fits.filter(Boolean)).toHaveLength(4);
});
