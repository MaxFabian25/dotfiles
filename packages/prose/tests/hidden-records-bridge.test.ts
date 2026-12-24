import { describe, expect, test } from "bun:test";
import { Effect } from "effect";
import { openModule } from "../records/host/module.ts";

// A small module with the exports of the real one, because the real one never gives the replies that these tests need.
type Code = ReadonlyArray<number>;
const size = (n: number): Code =>
  n < 128 ? [n] : [(n & 127) | 128, ...size(n >> 7)];
const int = (n: number): Code =>
  n < 64 ? [n] : [(n & 127) | 128, ...int(n >> 7)];
const constant = (n: number): Code => [0x41, ...int(n)];
const list = (...items: ReadonlyArray<Code>): Code => [
  ...size(items.length),
  ...items.flat(),
];
const code = (...parts: ReadonlyArray<Code>): Code => parts.flat();
const sized = (body: Code): Code => [...size(body.length), ...body];
const text = (value: string): Code => sized([...Buffer.from(value)]);
const section = (id: number, body: Code): Code => [id, ...sized(body)];

const I32 = 0x7f;
const type = (inputs: number, outputs: 0 | 1): Code => [
  0x60,
  ...list(...Array.from({ length: inputs }, () => [I32])),
  ...list(...Array.from({ length: outputs }, () => [I32])),
];
const FIRST_AT = 1024;
const SECOND_AT = 4096;
/**
 * Replies with `first` to a file with bytes and with `second` to an empty one. It stops on three bytes, and from then on
 * at every file.
 */
const moduleWith = ({
  first = "",
  second = first,
  imports = [],
  last = "__blood_last_trap_ptr",
}: {
  first?: string;
  second?: string;
  imports?: ReadonlyArray<Code>;
  last?: string;
}) => {
  const reply = (at: number, value: string) =>
    code(
      [0x20, 2],
      constant(at),
      constant(value.length),
      [0xfc, 0x0a, 0, 0],
      constant(value.length),
    );
  const bodies: ReadonlyArray<Code> = [
    [],
    // Every allocation takes the next free place.
    [0x23, 0, 0x23, 0, 0x20, 0, 0x6a, 0x24, 0],
    constant(0),
    code(
      [0x23, 1, 0x04, 0x40, 0x00, 0x0b],
      [0x20, 1],
      constant(3),
      [0x46, 0x04, 0x40],
      constant(1),
      [0x24, 1, 0x00, 0x0b],
      [0x20, 1, 0x45, 0x04, I32],
      reply(SECOND_AT, second),
      [0x05],
      reply(FIRST_AT, first),
      [0x0b],
    ),
    constant(0),
    constant(8),
  ];
  const names = [
    "__wasm_call_ctors",
    "blood_alloc",
    "blood_free",
    "records_report",
    "records_clean",
    last,
  ];
  const data = (at: number, value: Code): Code => [
    0,
    ...constant(at),
    0x0b,
    ...value,
  ];
  return Uint8Array.from([
    ...Buffer.from("\0asm\x01\0\0\0", "latin1"),
    ...section(1, list(type(0, 0), type(2, 1), type(4, 1), type(0, 1))),
    ...(imports.length > 0 ? section(2, list(...imports)) : []),
    ...section(3, list([0], [1], [1], [2], [2], [3])),
    ...section(5, list([0, 32])),
    ...section(
      6,
      list([I32, 1, ...constant(16_384), 0x0b], [I32, 1, ...constant(0), 0x0b]),
    ),
    ...section(
      7,
      list(
        [...text("memory"), 2, 0],
        ...names.map((name, at) => [
          ...text(name),
          0,
          ...size(at + imports.length),
        ]),
      ),
    ),
    ...section(10, list(...bodies.map((body) => sized([0, ...body, 0x0b])))),
    ...section(
      11,
      list(
        // The fourth kind of trap.
        data(8, sized([4, 0, 0, 0])),
        data(FIRST_AT, text(first)),
        data(SECOND_AT, text(second)),
      ),
    ),
  ]);
};
const report = (records: number, ...kept: ReadonlyArray<string>) =>
  JSON.stringify({
    version: 1,
    format: "PNG",
    records: Array.from({ length: records }, () => ({
      kind: "EXIF",
      place: "eXIf",
      bytes: 1,
      fields: [],
    })),
    kept: kept.map((what) => ({ what, value: "" })),
  });
const FILE = Uint8Array.of(1);
/** Why the file isn't cleaned, or that it is. */
const answer = (module: Uint8Array<ArrayBuffer>, file = FILE) =>
  Effect.runPromise(
    openModule(module).pipe(
      Effect.flatMap(({ clean }) => clean(file)),
      Effect.match({
        onSuccess: () => "cleaned",
        onFailure: ({ code, message }) => `${code}: ${message}`,
      }),
    ),
  );

describe("the second look", () => {
  test("lets a result through that holds what it should", async () => {
    expect(
      await answer(
        moduleWith({ first: report(1, "title"), second: report(0, "title") }),
      ),
    ).toBe("cleaned");
  });

  test.each([
    [
      "still holds a record",
      report(1),
      report(1),
      "SECOND_LOOK: The result still holds EXIF, so nothing was written.",
    ],
    [
      "lost what had to stay",
      report(1, "orientation"),
      report(0),
      "SECOND_LOOK: The result lost its orientation, so nothing was written.",
    ],
    [
      "can't be read any more",
      report(1),
      '{"version":1,"code":"DAMAGED","message":"No."}',
      "SECOND_LOOK: The result can't be read again, so nothing was written: No.",
    ],
  ])("refuses a result that %s", async (_name, first, second, reason) => {
    expect(await answer(moduleWith({ first, second }))).toBe(reason);
  });
});

test("a module that stops gives the reason, and reads the next file afresh", async () => {
  const module = await Effect.runPromise(
    openModule(moduleWith({ first: report(0) })),
  );
  const stopped = await Effect.runPromise(
    Effect.flip(module.report(Uint8Array.of(1, 2, 3))),
  );
  expect(stopped.message).toBe(
    "The records module stopped on this file: index out of bounds.",
  );
  expect((await Effect.runPromise(module.report(FILE))).records).toEqual([]);
});

test.each([
  ["another version", '{"version":2,"code":"X","message":""}'],
  ["no JSON", "?"],
])("a reply with %s is refused", async (_name, first) => {
  expect(await answer(moduleWith({ first }))).toStartWith("INVALID_REPLY: ");
});

test.each([
  [
    "takes something from its host",
    moduleWith({ imports: [[...text("env"), ...text("now"), 0, 0]] }),
    "MODULE: The records module must import nothing from its host.",
  ],
  [
    "lacks an export",
    moduleWith({ last: "other" }),
    "MODULE: The records module must export __blood_last_trap_ptr.",
  ],
])("a module that %s isn't started", async (_name, module, reason) => {
  expect(await answer(module)).toBe(reason);
});
