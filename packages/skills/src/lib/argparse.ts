// The part of Python's argparse that the ported scripts used: one required positional, options that take one value
// (kept or appended, as text or a whole number) and flags, with argparse's abbreviations, `--name=value` form, usage
// and error lines, and its exit status 2 for wrong arguments.
import { parseInt, repr } from "./py.ts";

export interface Option {
  readonly flag: string; // the long option, such as --read
  readonly kind: "append" | "store" | "int" | "flag";
}

export interface Parser {
  readonly prog: string;
  readonly positional: string;
  readonly options: ReadonlyArray<Option>;
  readonly usage: string; // argparse's usage line, as printed for an error
  readonly help: string; // argparse's whole help, as printed for -h
}

export type Values = ReadonlyMap<
  string,
  string | ReadonlyArray<string> | boolean | bigint
>;

export type Parsed =
  | {
      readonly kind: "parsed";
      readonly positional: string;
      readonly values: Values;
    }
  | {
      readonly kind: "exit";
      readonly status: number;
      readonly out: string;
      readonly err: string;
    };

// The exit and stderr of parser.error(message).
export const error = (parser: Parser, message: string): Parsed => ({
  kind: "exit",
  status: 2,
  out: "",
  err: `${parser.usage}${parser.prog}: error: ${message}\n`,
});

const HELP = ["-h", "--help"];
const NEGATIVE = /^-\d+$|^-\d*\.\d+$/;

// What one argument is: an option string with any `=value` it carries, a plain value, or an option it does not know.
const classify = (parser: Parser, argument: string) => {
  const flags = [...HELP, ...parser.options.map((option) => option.flag)];
  if (argument === "" || !argument.startsWith("-") || argument === "-") {
    return { kind: "value" } as const;
  }
  if (flags.includes(argument)) {
    return { kind: "option", flag: argument, explicit: undefined } as const;
  }
  if (argument.length === 1) {
    return { kind: "value" } as const;
  }
  const cut = argument.indexOf("=");
  if (cut !== -1 && flags.includes(argument.slice(0, cut))) {
    return {
      kind: "option",
      flag: argument.slice(0, cut),
      explicit: argument.slice(cut + 1),
    } as const;
  }
  if (argument.startsWith("--")) {
    const typed = cut === -1 ? argument : argument.slice(0, cut);
    const matches = flags.filter((flag) => flag.startsWith(typed));
    if (matches.length > 1) {
      return { kind: "ambiguous", typed: argument, matches } as const;
    }
    const [only] = matches;
    if (only !== undefined) {
      return {
        kind: "option",
        flag: only,
        explicit: cut === -1 ? undefined : argument.slice(cut + 1),
      } as const;
    }
  }
  if (NEGATIVE.test(argument) || argument.includes(" ")) {
    return { kind: "value" } as const;
  }
  return { kind: "unknown" } as const;
};

// parser.parse_args(argv).
export const parse = (parser: Parser, argv: ReadonlyArray<string>): Parsed => {
  const values = new Map<string, string | Array<string> | boolean | bigint>();
  const extras: Array<string> = [];
  let positional: string | undefined;
  let rest = false;
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index] ?? "";
    if (!rest && argument === "--") {
      rest = true;
      continue;
    }
    const kind = rest
      ? ({ kind: "value" } as const)
      : classify(parser, argument);
    if (kind.kind === "ambiguous") {
      return error(
        parser,
        `ambiguous option: ${kind.typed} could match ${kind.matches.join(", ")}`,
      );
    }
    if (kind.kind === "unknown") {
      extras.push(argument);
      continue;
    }
    if (kind.kind === "value") {
      if (positional === undefined) {
        positional = argument;
      } else {
        extras.push(argument);
      }
      continue;
    }
    if (HELP.includes(kind.flag)) {
      if (kind.explicit !== undefined) {
        return error(
          parser,
          `argument -h/--help: ignored explicit argument ${repr(kind.explicit)}`,
        );
      }
      return { kind: "exit", status: 0, out: parser.help, err: "" };
    }
    const option = parser.options.find(
      (candidate) => candidate.flag === kind.flag,
    );
    if (option === undefined) {
      continue;
    }
    if (option.kind === "flag") {
      if (kind.explicit !== undefined) {
        return error(
          parser,
          `argument ${option.flag}: ignored explicit argument ${repr(kind.explicit)}`,
        );
      }
      values.set(option.flag, true);
      continue;
    }
    let given = kind.explicit;
    if (given === undefined) {
      const next = argv[index + 1];
      if (
        next === undefined ||
        next === "--" ||
        classify(parser, next).kind !== "value"
      ) {
        return error(parser, `argument ${option.flag}: expected one argument`);
      }
      given = next;
      index += 1;
    }
    if (option.kind === "int") {
      const number = parseInt(given);
      if (number === undefined) {
        return error(
          parser,
          `argument ${option.flag}: invalid int value: ${repr(given)}`,
        );
      }
      values.set(option.flag, number.value);
    } else if (option.kind === "append") {
      const kept = values.get(option.flag);
      values.set(option.flag, [...(Array.isArray(kept) ? kept : []), given]);
    } else {
      values.set(option.flag, given);
    }
  }
  if (positional === undefined) {
    return error(
      parser,
      `the following arguments are required: ${parser.positional}`,
    );
  }
  if (extras.length > 0) {
    return error(parser, `unrecognized arguments: ${extras.join(" ")}`);
  }
  return { kind: "parsed", positional, values };
};
