// The part of Python's argparse that approve_attach, atspi_do, attach_selftest and win_paste used: long options
// that take one value, some of them required, flags, and at most one positional that takes one or more values. It
// keeps argparse's abbreviations, `--name=value` form, error lines, -h, and exit status 2 for wrong arguments. The
// usage and help texts are argparse's own, written out by each script.
import { parseFloat, parseInt, repr } from "../../lib/py.ts";

export type Value = string | number | boolean;

export type Conversion = { readonly value: Value } | { readonly error: string };

export interface Option {
  readonly flag: string;
  // Turns the given text into the option's value, or says why argparse refused it. Absent for a flag.
  readonly convert?: (text: string) => Conversion;
  readonly required?: boolean;
}

export interface Parser {
  readonly prog: string;
  readonly usage: string; // argparse's usage, ending in a newline
  readonly help: string; // argparse's whole -h text
  readonly options: ReadonlyArray<Option>;
  readonly positional?: string; // the name of a positional with nargs="+"
}

export type Parsed =
  | {
      readonly kind: "parsed";
      readonly values: ReadonlyMap<string, Value>;
      readonly positional: ReadonlyArray<string>;
    }
  | {
      readonly kind: "exit";
      readonly status: number;
      readonly out: string;
      readonly err: string;
    };

// type=int. Deliberately rejects non-ASCII Unicode digits (such as "٣") with exit 2 instead of accepting them as Python's int() did.
export const integer = (text: string): Conversion => {
  const number = parseInt(text);
  return number === undefined
    ? { error: `invalid int value: ${repr(text)}` }
    : { value: Number(number.value) };
};

// type=str.
export const text = (given: string): Conversion => ({ value: given });

// A type function named name that reads a float and checks it, as win_paste's seconds() did.
export const float =
  (name: string, check: (number: number) => string | undefined) =>
  (given: string): Conversion => {
    const number = parseFloat(given);
    if (number === undefined) {
      return { error: `invalid ${name} value: ${repr(given)}` };
    }
    const refused = check(number);
    return refused === undefined ? { value: number } : { error: refused };
  };

const fail = (parser: Parser, message: string): Parsed => ({
  kind: "exit",
  status: 2,
  out: "",
  err: `${parser.usage}${parser.prog}: error: ${message}\n`,
});

const HELP = "--help";
const NEGATIVE = /^-\d+$|^-\d*\.\d+$/;

type Kind =
  | { readonly kind: "value" }
  | { readonly kind: "unknown" }
  | {
      readonly kind: "ambiguous";
      readonly typed: string;
      readonly matches: ReadonlyArray<string>;
    }
  | {
      readonly kind: "option";
      readonly flag: string;
      readonly explicit: string | undefined;
    };

const classify = (parser: Parser, argument: string): Kind => {
  const flags = [HELP, ...parser.options.map((option) => option.flag)];
  if (!argument.startsWith("-") || argument === "-") {
    return { kind: "value" };
  }
  if (argument === "-h") {
    return { kind: "option", flag: HELP, explicit: undefined };
  }
  if (flags.includes(argument)) {
    return { kind: "option", flag: argument, explicit: undefined };
  }
  const cut = argument.indexOf("=");
  const typed = cut === -1 ? argument : argument.slice(0, cut);
  const explicit = cut === -1 ? undefined : argument.slice(cut + 1);
  if (flags.includes(typed)) {
    return { kind: "option", flag: typed, explicit };
  }
  if (argument.startsWith("--")) {
    const matches = flags.filter((flag) => flag.startsWith(typed));
    if (matches.length > 1) {
      return { kind: "ambiguous", typed, matches };
    }
    const [only] = matches;
    if (only !== undefined) {
      return { kind: "option", flag: only, explicit };
    }
  }
  if (NEGATIVE.test(argument) || argument.includes(" ")) {
    return { kind: "value" };
  }
  return { kind: "unknown" };
};

const helpName = (flag: string) => (flag === HELP ? "-h/--help" : flag);

// parser.parse_args(argv).
export const parse = (parser: Parser, argv: ReadonlyArray<string>): Parsed => {
  const values = new Map<string, Value>();
  const extras: Array<string> = [];
  const positional: Array<string> = [];
  // The positional takes the first run of values, with the first `--` in it dropped; a later run is left over.
  let run: "none" | "open" | "closed" = "none";
  let rest = false;
  let droppedDashes = false;
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index] ?? "";
    if (!rest && argument === "--") {
      rest = true;
      if (run === "none" && parser.positional !== undefined) {
        run = "open";
      }
      if (!droppedDashes) {
        droppedDashes = true;
        continue;
      }
    }
    const kind: Kind = rest ? { kind: "value" } : classify(parser, argument);
    if (kind.kind === "ambiguous") {
      return fail(
        parser,
        `ambiguous option: ${kind.typed} could match ${kind.matches.join(", ")}`,
      );
    }
    if (kind.kind === "unknown") {
      extras.push(argument);
      if (run === "open") {
        run = "closed";
      }
      continue;
    }
    if (kind.kind === "value") {
      if (parser.positional !== undefined && run !== "closed") {
        run = "open";
        positional.push(argument);
      } else {
        extras.push(argument);
      }
      continue;
    }
    if (run === "open") {
      run = "closed";
    }
    const option = parser.options.find((one) => one.flag === kind.flag);
    if (option?.convert === undefined) {
      if (kind.explicit !== undefined) {
        return fail(
          parser,
          `argument ${helpName(kind.flag)}: ignored explicit argument ${repr(kind.explicit)}`,
        );
      }
      if (option === undefined) {
        return { kind: "exit", status: 0, out: parser.help, err: "" };
      }
      values.set(option.flag, true);
      continue;
    }
    let given = kind.explicit;
    if (given === undefined) {
      const next = argv[index + 1];
      if (
        next === undefined ||
        (!rest && next === "--") ||
        classify(parser, next).kind !== "value"
      ) {
        return fail(parser, `argument ${option.flag}: expected one argument`);
      }
      given = next;
      index += 1;
    }
    const converted = option.convert(given);
    if ("error" in converted) {
      return fail(parser, `argument ${option.flag}: ${converted.error}`);
    }
    values.set(option.flag, converted.value);
  }
  const missing = parser.options
    .filter((option) => option.required === true && !values.has(option.flag))
    .map((option) => option.flag);
  if (parser.positional !== undefined && positional.length === 0) {
    missing.push(parser.positional);
  }
  if (missing.length > 0) {
    return fail(
      parser,
      `the following arguments are required: ${missing.join(", ")}`,
    );
  }
  if (extras.length > 0) {
    return fail(parser, `unrecognized arguments: ${extras.join(" ")}`);
  }
  return { kind: "parsed", values, positional };
};

// A parsed value of the kind its option converts to, or the default when the option was not given.
export const pick = {
  number: (values: ReadonlyMap<string, Value>, flag: string, otherwise = 0) => {
    const value = values.get(flag);
    return typeof value === "number" ? value : otherwise;
  },
  text: (values: ReadonlyMap<string, Value>, flag: string) => {
    const value = values.get(flag);
    return typeof value === "string" ? value : undefined;
  },
  flag: (values: ReadonlyMap<string, Value>, flag: string) =>
    values.get(flag) === true,
};
