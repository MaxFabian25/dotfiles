// The part of Python 3.14's argparse that the imagegen scripts used: options that take one value (kept or appended,
// as text, a whole number or a float, with or without a fixed list of choices), flags that store true or false, -h,
// required options, abbreviations, the `--name=value` form, and argparse's usage and error lines with exit status 2.
import { Result } from "effect";

export type Value = string | number | boolean | ReadonlyArray<string>;

export interface Action {
  readonly flags: ReadonlyArray<string>; // such as ["--input"]; the first names the action in an error
  readonly dest: string;
  readonly kind: "store" | "true" | "false" | "append";
  readonly type?: "int" | "float";
  readonly choices?: ReadonlyArray<string>;
  readonly required?: boolean;
}

export interface Parser {
  readonly prog: string;
  readonly help: string; // argparse's whole help, as -h prints it; its usage ends at the first blank line
  readonly actions: ReadonlyArray<Action>;
  readonly defaults: Readonly<Record<string, Value | undefined>>;
}

// What argparse printed before it exited: the help on stdout with status 0, or an error on stderr with status 2.
export interface Exit {
  readonly status: number;
  readonly out: string;
  readonly err: string;
}

export interface Parsed {
  readonly values: ReadonlyMap<string, Value | undefined>;
  readonly extras: ReadonlyArray<string>; // the arguments no action took, which parse_args refuses
}

const HELP = ["-h", "--help"];
const NEGATIVE = /^-\.?\d/; // argparse's _negative_number_matcher, matched at the start only

export const usage = (parser: Parser) =>
  parser.help.slice(0, parser.help.indexOf("\n\n") + 1);

// parser.error(message).
export const error = (parser: Parser, message: string): Exit => ({
  status: 2,
  out: "",
  err: `${usage(parser)}${parser.prog}: error: ${message}\n`,
});

// Python's repr of a str.
export const repr = (text: string) => {
  const quote = text.includes("'") && !text.includes('"') ? '"' : "'";
  let body = "";
  for (const character of text) {
    const code = character.codePointAt(0) ?? 0;
    if (character === "\\" || character === quote) {
      body += `\\${character}`;
    } else if (character === "\n") {
      body += "\\n";
    } else if (character === "\r") {
      body += "\\r";
    } else if (character === "\t") {
      body += "\\t";
    } else if (code < 0x20 || (code >= 0x7f && code < 0xa0)) {
      body += `\\x${code.toString(16).padStart(2, "0")}`;
    } else {
      body += character;
    }
  }
  return `${quote}${body}${quote}`;
};

const DIGITS = String.raw`\d(?:_?\d)*`;
const INT = new RegExp(String.raw`^\s*[+-]?${DIGITS}\s*$`);
const FLOAT = new RegExp(
  String.raw`^\s*[+-]?(?:(?:${DIGITS}(?:\.(?:${DIGITS})?)?|\.${DIGITS})(?:[eE][+-]?${DIGITS})?|inf(?:inity)?|nan)\s*$`,
  "i",
);

// Python's int(text) and float(text), or none where Python raises ValueError.
export const parseInt = (text: string) =>
  INT.test(text) ? Number(text.trim().replaceAll("_", "")) : undefined;

export const parseFloat = (text: string) => {
  if (!FLOAT.test(text)) {
    return undefined;
  }
  const plain = text.trim().replaceAll("_", "").toLowerCase();
  const sign = plain.startsWith("-") ? -1 : 1;
  const unsigned = plain.replace(/^[+-]/, "");
  if (unsigned.startsWith("inf")) {
    return sign * Infinity;
  }
  return unsigned === "nan" ? Number.NaN : Number(plain);
};

type Kind =
  | { readonly kind: "value" }
  | { readonly kind: "unknown" }
  | { readonly kind: "ambiguous"; readonly matches: ReadonlyArray<string> }
  | {
      readonly kind: "option";
      readonly flag: string;
      readonly explicit: string | undefined;
      readonly sep: boolean; // whether the explicit value came after `=` rather than after a single-dash flag
    };

const flagsOf = (parser: Parser) => [
  ...HELP,
  ...parser.actions.flatMap((action) => action.flags),
];

// _parse_optional: what one argument is to this parser.
export const classify = (parser: Parser, argument: string): Kind => {
  const flags = flagsOf(parser);
  if (argument === "" || !argument.startsWith("-")) {
    return { kind: "value" };
  }
  if (flags.includes(argument)) {
    return { kind: "option", flag: argument, explicit: undefined, sep: false };
  }
  if (argument.length === 1) {
    return { kind: "value" };
  }
  const cut = argument.indexOf("=");
  const before = cut === -1 ? argument : argument.slice(0, cut);
  const after = cut === -1 ? undefined : argument.slice(cut + 1);
  if (after !== undefined && flags.includes(before)) {
    return { kind: "option", flag: before, explicit: after, sep: true };
  }
  const tuples: Array<{
    flag: string;
    explicit: string | undefined;
    sep: boolean;
  }> = [];
  if (argument.startsWith("--")) {
    for (const flag of flags) {
      if (flag.startsWith(before)) {
        tuples.push({ flag, explicit: after, sep: after !== undefined });
      }
    }
  } else {
    const short = argument.slice(0, 2);
    for (const flag of flags) {
      if (flag === short) {
        tuples.push({ flag, explicit: argument.slice(2), sep: false });
      } else if (flag.startsWith(before)) {
        tuples.push({ flag, explicit: after, sep: after !== undefined });
      }
    }
  }
  if (tuples.length > 1) {
    return { kind: "ambiguous", matches: tuples.map((tuple) => tuple.flag) };
  }
  const [only] = tuples;
  if (only !== undefined) {
    return { kind: "option", ...only };
  }
  if (NEGATIVE.test(argument) || argument.includes(" ")) {
    return { kind: "value" };
  }
  return { kind: "unknown" };
};

// parser.parse_known_args(argv), or what argparse printed before it exited.
export const parseKnown = (
  parser: Parser,
  argv: ReadonlyArray<string>,
): Result.Result<Parsed, Exit> => {
  const values = new Map<string, Value | undefined>(
    Object.entries(parser.defaults),
  );
  const extras: Array<string> = [];
  const seen = new Set<Action>();
  const kinds = argv.map((argument) => classify(parser, argument));
  const rest = argv.indexOf("--");
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index] ?? "";
    const kind: Kind =
      rest !== -1 && index >= rest
        ? { kind: "value" }
        : (kinds[index] ?? { kind: "value" });
    if (kind.kind === "ambiguous") {
      return Result.fail(
        error(
          parser,
          `ambiguous option: ${argument} could match ${kind.matches.join(", ")}`,
        ),
      );
    }
    if (kind.kind === "unknown" || kind.kind === "value") {
      extras.push(argument);
      continue;
    }
    if (HELP.includes(kind.flag)) {
      // -hx is -h followed by -x, which help ends before; --help=x, -h=x and -h-x are refused.
      if (
        kind.explicit !== undefined &&
        (kind.flag === "--help" ||
          kind.sep ||
          kind.explicit === "" ||
          kind.explicit.startsWith("-"))
      ) {
        return Result.fail(
          error(
            parser,
            `argument -h/--help: ignored explicit argument ${repr(kind.explicit)}`,
          ),
        );
      }
      return Result.fail({ status: 0, out: parser.help, err: "" });
    }
    const action = parser.actions.find((candidate) =>
      candidate.flags.includes(kind.flag),
    );
    if (action === undefined) {
      continue;
    }
    const name = action.flags.join("/");
    seen.add(action);
    if (action.kind === "true" || action.kind === "false") {
      if (kind.explicit !== undefined) {
        return Result.fail(
          error(
            parser,
            `argument ${name}: ignored explicit argument ${repr(kind.explicit)}`,
          ),
        );
      }
      values.set(action.dest, action.kind === "true");
      continue;
    }
    let given = kind.explicit;
    if (given === undefined) {
      const next = argv[index + 1];
      const nextKind = kinds[index + 1];
      if (
        next === undefined ||
        index + 1 === rest ||
        nextKind?.kind !== "value"
      ) {
        return Result.fail(
          error(parser, `argument ${name}: expected one argument`),
        );
      }
      given = next;
      index += 1;
    }
    let value: string | number = given;
    if (action.type !== undefined) {
      const number =
        action.type === "int" ? parseInt(given) : parseFloat(given);
      if (number === undefined) {
        return Result.fail(
          error(
            parser,
            `argument ${name}: invalid ${action.type} value: ${repr(given)}`,
          ),
        );
      }
      value = number;
    }
    if (
      action.choices !== undefined &&
      !action.choices.includes(String(value))
    ) {
      return Result.fail(
        error(
          parser,
          `argument ${name}: invalid choice: ${repr(String(value))} (choose from ${action.choices.map(repr).join(", ")})`,
        ),
      );
    }
    if (action.kind === "append") {
      const kept = values.get(action.dest);
      values.set(action.dest, [
        ...(typeof kept === "object" ? kept : []),
        String(value),
      ]);
    } else {
      values.set(action.dest, value);
    }
  }
  const missing = parser.actions.filter(
    (action) => action.required === true && !seen.has(action),
  );
  if (missing.length > 0) {
    return Result.fail(
      error(
        parser,
        `the following arguments are required: ${missing.map((action) => action.flags.join("/")).join(", ")}`,
      ),
    );
  }
  return Result.succeed({ values, extras });
};

// parser.parse_args(argv).
export const parse = (parser: Parser, argv: ReadonlyArray<string>) =>
  Result.flatMap(parseKnown(parser, argv), (parsed) =>
    parsed.extras.length > 0
      ? Result.fail(
          error(parser, `unrecognized arguments: ${parsed.extras.join(" ")}`),
        )
      : Result.succeed(parsed),
  );

// Typed reads of what parse_args stored under a dest.
export const text = (
  values: ReadonlyMap<string, Value | undefined>,
  dest: string,
) => {
  const value = values.get(dest);
  return typeof value === "string" ? value : undefined;
};

export const number = (
  values: ReadonlyMap<string, Value | undefined>,
  dest: string,
) => {
  const value = values.get(dest);
  return typeof value === "number" ? value : undefined;
};

export const flag = (
  values: ReadonlyMap<string, Value | undefined>,
  dest: string,
) => values.get(dest) === true;

export const list = (
  values: ReadonlyMap<string, Value | undefined>,
  dest: string,
): ReadonlyArray<string> | undefined => {
  const value = values.get(dest);
  return typeof value === "object" ? value : undefined;
};
