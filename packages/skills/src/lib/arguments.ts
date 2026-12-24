// The arguments of a skill's program, read by Node's parseArgs. Wrong ones print the usage and the reason on stderr
// and exit 2, and -h prints the help.
import { parseArgs } from "node:util";
import type { ParseArgsConfig } from "node:util";
import { Effect, Schema } from "effect";
import { jsonText } from "@dotfiles/platform/json";
import { Stdio } from "./cli.ts";

export class WrongArguments extends Schema.TaggedError<
  WrongArguments,
  { readonly brand: unique symbol }
>()("WrongArguments", { message: Schema.String }) {}

export class HelpWanted extends Schema.TaggedError<
  HelpWanted,
  { readonly brand: unique symbol }
>()("HelpWanted", {}) {}

// The options by name, and the other arguments in order, among them everything after a --.
export const readArguments = <
  const T extends NonNullable<ParseArgsConfig["options"]>,
>(
  argv: ReadonlyArray<string>,
  options: T,
) =>
  Effect.gen(function* () {
    const parsed = yield* Effect.try({
      try: () =>
        parseArgs({
          args: [...argv],
          options: { ...options, help: { type: "boolean", short: "h" } },
          allowPositionals: true,
        }),
      catch: (error) =>
        new WrongArguments({
          message: (error instanceof Error
            ? error.message
            : String(error)
          ).replaceAll("\n", " "),
        }),
    });
    return "help" in parsed.values ? yield* new HelpWanted() : parsed;
  });

type Given = Readonly<Record<string, string | undefined>>;

const missing = (given: Given) =>
  Object.keys(given).filter((name) => given[name] === undefined);

const isWhole = <T extends Given>(
  given: T,
): given is T & Readonly<Record<keyof T, string>> =>
  missing(given).length === 0;

// The values, or a failure that names each one that was not given.
export const required = <T extends Given>(given: T) =>
  isWhole(given)
    ? Effect.succeed(given)
    : Effect.fail(
        new WrongArguments({
          message: `the following arguments are required: ${missing(given).join(", ")}`,
        }),
      );

// Refuses arguments that a program has no use for.
export const noArguments = (given: ReadonlyArray<string>) =>
  given.length === 0
    ? Effect.void
    : Effect.fail(
        new WrongArguments({
          message: `unrecognized arguments: ${given.join(" ")}`,
        }),
      );

// The one argument that a program takes beside its options.
export const onlyArgument = (name: string, given: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    const [first, ...more] = given;
    const found = yield* required({ [name]: first });
    yield* noArguments(more);
    return found[name] ?? "";
  });

// The finite number that a text spells in decimal digits, or none. An _ between two digits groups them.
export const numberIn = (text: string) => {
  const digits = text.trim().replace(/(?<=\d)_(?=\d)/g, "");
  const number = Number(digits);
  return /^[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/.test(digits) &&
    Number.isFinite(number)
    ? number
    : undefined;
};

export const wholeNumber = (option: string, text: string) => {
  const number = /[.eE]/.test(text) ? undefined : numberIn(text);
  return number !== undefined && Number.isSafeInteger(number)
    ? Effect.succeed(number)
    : Effect.fail(
        new WrongArguments({
          message: `argument ${option}: invalid int value: ${jsonText(text)}`,
        }),
      );
};

// Gives a program's main its answers to -h and to wrong arguments.
export const answering =
  (program: {
    readonly name: string;
    readonly usage: string; // ending in a newline
    readonly help: string;
  }) =>
  <E, R>(
    main: Effect.Effect<number, E | WrongArguments | HelpWanted, R>,
  ): Effect.Effect<number, E, R | Stdio> =>
    main.pipe(
      Effect.catch((error) =>
        Effect.gen(function* () {
          const stdio = yield* Stdio;
          if (error instanceof HelpWanted) {
            yield* stdio.out(program.help);
            return 0;
          }
          if (error instanceof WrongArguments) {
            yield* stdio.err(
              `${program.usage}${program.name}: error: ${error.message}\n`,
            );
            return 2;
          }
          return yield* Effect.fail(error);
        }),
      ),
    );
