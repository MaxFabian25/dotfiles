import { describe, expect, test } from "bun:test";
import { Effect } from "effect";
import {
  answering,
  noArguments,
  numberIn,
  onlyArgument,
  readArguments,
  required,
  wholeNumber,
} from "../src/lib/arguments.ts";
import { recordingStdio } from "../src/lib/cli.ts";
import { holds, plainly } from "../src/lib/json.ts";

// A program with one option of each kind and one file, which prints what it was given.
const program = (argv: ReadonlyArray<string>) => {
  const stdio = recordingStdio();
  let given: unknown;
  const status = Effect.runSync(
    Effect.gen(function* () {
      const { values, positionals } = yield* readArguments(argv, {
        count: { type: "string", default: "2" },
        ref: { type: "string", multiple: true },
        name: { type: "string" },
        all: { type: "boolean" },
      });
      const file = yield* onlyArgument("file", positionals);
      const { "--name": name } = yield* required({ "--name": values.name });
      given = {
        file,
        name,
        count: yield* wholeNumber("--count", values.count),
        ref: values.ref ?? [],
        all: values.all === true,
      };
      return 0;
    }).pipe(
      answering({ name: "x.mjs", usage: "usage: x.mjs\n", help: "the help\n" }),
      Effect.provide(stdio.layer),
    ),
  );
  return { status, given, out: stdio.text("out"), err: stdio.text("err") };
};

describe("a program's arguments", () => {
  test("reach it with their defaults, and everything after -- as it is", () => {
    expect(
      program(["--name=-a b", "--ref", "x", "--ref=y=z", "--all", "f"]),
    ).toEqual({
      status: 0,
      given: {
        file: "f",
        name: "-a b",
        count: 2,
        ref: ["x", "y=z"],
        all: true,
      },
      out: "",
      err: "",
    });
    expect(program(["--name", "n", "--", "--all"]).given).toMatchObject({
      file: "--all",
      all: false,
    });
  });

  test("print the help for -h and --help, with exit 0", () => {
    for (const flag of ["-h", "--help"]) {
      expect(program(["--name", "n", flag])).toEqual({
        status: 0,
        given: undefined,
        out: "the help\n",
        err: "",
      });
    }
  });

  test.each([
    [["f"], "the following arguments are required: --name"],
    [["--name", "n"], "the following arguments are required: file"],
    [["--name", "n", "f", "g", "h"], "unrecognized arguments: g h"],
    [
      ["--name", "n", "--count", "1.0", "f"],
      'argument --count: invalid int value: "1.0"',
    ],
    // A number holds about 16 digits, so this one would reach the program as another.
    [
      ["--name", "n", "--count", "12345678901234567890", "f"],
      'argument --count: invalid int value: "12345678901234567890"',
    ],
    [["f", "--name"], "Option '--name <value>' argument missing"],
    [["--na", "n", "f"], "Unknown option '--na'"],
  ] as const)("refuse %j with the usage and exit 2", (argv, message) => {
    const done = program(argv);
    expect([done.status, done.given, done.out]).toEqual([2, undefined, ""]);
    expect(done.err).toStartWith(`usage: x.mjs\nx.mjs: error: ${message}`);
    expect(done.err.split("\n")).toHaveLength(3);
  });

  test("required names every value that is missing, and none that is empty", () => {
    const missing = Effect.runSync(
      Effect.flip(required({ "--a": undefined, "--b": "", "--c": undefined })),
    );
    expect(missing.message).toBe(
      "the following arguments are required: --a, --c",
    );
    expect(Effect.runSync(required({ "--b": "" }))).toEqual({ "--b": "" });
    expect(Effect.runSync(noArguments([]))).toBeUndefined();
  });

  test("a failure that is not about the arguments goes on to the program", () => {
    const failure = Effect.runSync(
      Effect.flip(
        Effect.fail("another failure").pipe(
          answering({ name: "x.mjs", usage: "", help: "" }),
          Effect.provide(recordingStdio().layer),
        ),
      ),
    );
    expect(failure).toBe("another failure");
  });
});

test("a number is written in decimal digits and is finite", () => {
  for (const [text, number] of [
    ["7", 7],
    [" +7 ", 7],
    ["-1_000.5", -1000.5],
    ["1.", 1],
    [".5e1", 5],
    ["", undefined],
    [".", undefined],
    ["1e400", undefined],
    ["inf", undefined],
    ["NaN", undefined],
    ["0x10", undefined],
    ["1__0", undefined],
    ["_1", undefined],
    ["1 2", undefined],
  ] as const) {
    expect([text, numberIn(text)]).toEqual([text, number]);
  }
});

test("a JSON value holds something unless it is null, false, zero or empty", () => {
  for (const value of [undefined, null, false, 0, "", [], {}]) {
    expect([value, holds(value)]).toEqual([value, false]);
  }
  for (const value of [true, -1, "0", [null], { a: null }]) {
    expect([value, holds(value)]).toEqual([value, true]);
  }
});

test("a JSON value stands in a sentence as text without quotes, and otherwise as JSON", () => {
  expect(
    ["a 'b'", null, undefined, true, 1, ["Ø"], { a: 1 }].map(plainly),
  ).toEqual(["a 'b'", "null", "null", "true", "1", '["Ø"]', '{"a":1}']);
});
