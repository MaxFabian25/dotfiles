// The part of Python's argparse that the ported scripts used: long options, which a unique prefix may stand for,
// `--name=value`, flags, positionals, -h/--help, and errors that print the usage and exit 2.
import { pyRepr } from "./page-format.ts";

export interface OptionSpec {
  readonly flag: string; // such as "--url-prefix"
  readonly kind: "string" | "int" | "float" | "flag";
  readonly required?: boolean;
  readonly help?: string;
  readonly default?: string | number | boolean;
}

export interface PositionalSpec {
  readonly name: string;
  readonly many?: boolean; // nargs='+'
  readonly help?: string;
}

export interface ParserSpec {
  readonly prog: string;
  readonly description: string;
  readonly options: ReadonlyArray<OptionSpec>;
  readonly positionals: ReadonlyArray<PositionalSpec>;
}

export type Value = string | number | boolean | ReadonlyArray<string>;

export type Parsed =
  | {
      readonly kind: "parsed";
      readonly values: ReadonlyMap<string, Value>;
      // The options given on the command line, apart from those left at their defaults.
      readonly given: ReadonlySet<string>;
    }
  | {
      readonly kind: "exit";
      readonly code: number;
      readonly stdout: string;
      readonly stderr: string;
    };

const WIDTH = 78; // argparse wraps at the terminal's width less 2, and a pipe counts as 80 columns
const HELP_COLUMN = 24;

const dest = (flag: string) => flag.replace(/^-+/, "").replaceAll("-", "_");
const metavar = (option: OptionSpec) => dest(option.flag).toUpperCase();

const invocation = (option: OptionSpec) =>
  option.kind === "flag" ? option.flag : `${option.flag} ${metavar(option)}`;

// textwrap's break points inside a word: after a hyphen with two letters before it and a letter after it.
const HYPHEN_BREAK = /(?<=\p{L}{2}-)(?=\p{L}-?\p{L})/u;

const wrap = (words: ReadonlyArray<string>, first: string, indent: string) => {
  const lines: Array<string> = [];
  let line = first;
  let fresh = true;
  for (const word of words) {
    word.split(HYPHEN_BREAK).forEach((chunk, index) => {
      const gap = index === 0 ? " " : "";
      if (!fresh && line.length + gap.length + chunk.length > WIDTH) {
        lines.push(line);
        line = indent + chunk;
      } else {
        line = fresh ? line + chunk : line + gap + chunk;
      }
      fresh = false;
    });
  }
  lines.push(line);
  return lines.join("\n");
};

// argparse's get_lines: parts joined by spaces, a new line, at `indent`, before a part that would pass WIDTH.
const usageLines = (
  parts: ReadonlyArray<string>,
  indent: string,
  prefix?: string,
) => {
  const lines: Array<string> = [];
  let line: Array<string> = [];
  let length = (prefix ?? indent).length - 1;
  for (const part of parts) {
    if (length + 1 + part.length > WIDTH && line.length > 0) {
      lines.push(indent + line.join(" "));
      line = [];
      length = indent.length - 1;
    }
    line.push(part);
    length += part.length + 1;
  }
  if (line.length > 0) {
    lines.push(indent + line.join(" "));
  }
  if (prefix !== undefined && lines.length > 0) {
    lines[0] = (lines[0] ?? "").slice(indent.length);
  }
  return lines;
};

// The usage line as argparse writes it: wrapped with the options first and the positionals on lines of their own.
export const usage = (spec: ParserSpec): string => {
  const optionParts = [
    "[-h]",
    ...spec.options.map((option) =>
      option.required === true ? invocation(option) : `[${invocation(option)}]`,
    ),
  ];
  const positionalParts = spec.positionals.flatMap((positional) =>
    positional.many === true
      ? [positional.name, `[${positional.name} ...]`]
      : [positional.name],
  );
  const prefix = "usage: ";
  const whole = [spec.prog, ...optionParts, ...positionalParts].join(" ");
  if (prefix.length + whole.length <= WIDTH) {
    return prefix + whole;
  }
  const indent = " ".repeat(prefix.length + spec.prog.length + 1);
  const lines = [
    ...usageLines([spec.prog, ...optionParts], indent, prefix),
    ...usageLines(positionalParts, indent),
  ];
  return prefix + lines.join("\n");
};

// One argument's help, at `column`; a name too long to leave two spaces before it puts its help on the next line.
const helpLines = (name: string, help: string | undefined, column: number) => {
  const lead = `  ${name}`;
  if (help === undefined || help === "") {
    return lead;
  }
  const words = help.split(/\s+/).filter((word) => word !== "");
  const indent = " ".repeat(column);
  if (lead.length <= column - 2) {
    return wrap(words, lead.padEnd(column), indent);
  }
  return `${lead}\n${wrap(words, indent, indent)}`;
};

export const help = (spec: ParserSpec): string => {
  const names = [
    ...spec.positionals.map((positional) => positional.name),
    "-h, --help",
    ...spec.options.map(invocation),
  ];
  // argparse starts the help two spaces after the longest indented name, and at most at column 24.
  const column = Math.min(
    Math.max(...names.map((name) => name.length + 2)) + 2,
    HELP_COLUMN,
  );
  const sections = [usage(spec), spec.description.replace(/\n+$/, "")];
  if (spec.positionals.length > 0) {
    sections.push(
      [
        "positional arguments:",
        ...spec.positionals.map((positional) =>
          helpLines(positional.name, positional.help, column),
        ),
      ].join("\n"),
    );
  }
  sections.push(
    [
      "options:",
      helpLines("-h, --help", "show this help message and exit", column),
      ...spec.options.map((option) =>
        helpLines(invocation(option), option.help, column),
      ),
    ].join("\n"),
  );
  return `${sections.join("\n\n")}\n`;
};

// parser.error(message): the usage and the message on stderr, exit status 2.
export const usageError = (spec: ParserSpec, message: string): Parsed => ({
  kind: "exit",
  code: 2,
  stdout: "",
  stderr: `${usage(spec)}\n${spec.prog}: error: ${message}\n`,
});

const INT = /^\s*[+-]?\d+(?:_\d+)*\s*$/;
const FLOAT =
  /^\s*[+-]?(?:(?:\d+(?:_\d+)*)?\.?\d+(?:_\d+)*(?:[eE][+-]?\d+)?|\d+(?:_\d+)*\.|inf(?:inity)?|nan)\s*$/i;
const NEGATIVE_NUMBER = /^-\d+$|^-\d*\.\d+$/;

const convert = (option: OptionSpec, text: string): number | string | null => {
  if (option.kind === "int") {
    return INT.test(text)
      ? Number.parseInt(text.replaceAll("_", ""), 10)
      : null;
  }
  if (option.kind === "float") {
    if (!FLOAT.test(text)) {
      return null;
    }
    const plain = text.trim().replaceAll("_", "").toLowerCase();
    return /inf/.test(plain)
      ? plain.startsWith("-")
        ? -Infinity
        : Infinity
      : plain.endsWith("nan")
        ? Number.NaN
        : Number(plain);
  }
  return text;
};

export const parseArgs = (
  spec: ParserSpec,
  argv: ReadonlyArray<string>,
): Parsed => {
  const values = new Map<string, Value>();
  const given = new Set<string>();
  for (const option of spec.options) {
    if (option.kind === "flag") {
      values.set(dest(option.flag), false);
    } else if (option.default !== undefined) {
      values.set(dest(option.flag), option.default);
    }
  }
  const positionals: Array<string> = [];
  const unrecognized: Array<string> = [];
  let index = 0;
  let onlyPositionals = false;
  while (index < argv.length) {
    const argument = argv[index] ?? "";
    index += 1;
    if (onlyPositionals || !argument.startsWith("-") || argument === "-") {
      positionals.push(argument);
      continue;
    }
    if (NEGATIVE_NUMBER.test(argument)) {
      positionals.push(argument);
      continue;
    }
    if (argument === "--") {
      onlyPositionals = true;
      continue;
    }
    if (argument === "-h" || argument === "--help") {
      return { kind: "exit", code: 0, stdout: help(spec), stderr: "" };
    }
    const equals = argument.indexOf("=");
    const name = equals === -1 ? argument : argument.slice(0, equals);
    const exact = spec.options.find((option) => option.flag === name);
    const matches =
      exact === undefined
        ? [
            ...(name.startsWith("--") && "--help".startsWith(name)
              ? ["--help"]
              : []),
            ...spec.options
              .filter((option) => option.flag.startsWith(name))
              .map((option) => option.flag),
          ]
        : [name];
    if (name.startsWith("--") && matches.length > 1) {
      return usageError(
        spec,
        `ambiguous option: ${name} could match ${matches.join(", ")}`,
      );
    }
    if (matches[0] === "--help") {
      return { kind: "exit", code: 0, stdout: help(spec), stderr: "" };
    }
    const option =
      exact ??
      (name.startsWith("--")
        ? spec.options.find((candidate) => candidate.flag === matches[0])
        : undefined);
    if (option === undefined) {
      unrecognized.push(argument);
      continue;
    }
    if (option.kind === "flag") {
      if (equals !== -1) {
        return usageError(
          spec,
          `argument ${option.flag}: ignored explicit argument ${pyRepr(argument.slice(equals + 1))}`,
        );
      }
      values.set(dest(option.flag), true);
      continue;
    }
    let text: string;
    if (equals !== -1) {
      text = argument.slice(equals + 1);
    } else {
      const next = argv[index];
      if (
        next === undefined ||
        (next.startsWith("-") && next !== "-" && !NEGATIVE_NUMBER.test(next))
      ) {
        return usageError(
          spec,
          `argument ${option.flag}: expected one argument`,
        );
      }
      text = next;
      index += 1;
    }
    const converted = convert(option, text);
    if (converted === null) {
      return usageError(
        spec,
        `argument ${option.flag}: invalid ${option.kind} value: ${pyRepr(text)}`,
      );
    }
    values.set(dest(option.flag), converted);
    given.add(option.flag);
  }
  const missing = spec.options
    .filter(
      (option) => option.required === true && !values.has(dest(option.flag)),
    )
    .map((option) => option.flag);
  let taken = 0;
  for (const positional of spec.positionals) {
    if (positional.many === true) {
      const rest = positionals.slice(taken);
      if (rest.length === 0) {
        missing.push(positional.name);
      } else {
        values.set(positional.name, rest);
      }
      taken = positionals.length;
    } else if (taken < positionals.length) {
      values.set(positional.name, positionals[taken] ?? "");
      taken += 1;
    } else {
      missing.push(positional.name);
    }
  }
  if (missing.length > 0) {
    return usageError(
      spec,
      `the following arguments are required: ${missing.join(", ")}`,
    );
  }
  unrecognized.push(...positionals.slice(taken));
  if (unrecognized.length > 0) {
    return usageError(
      spec,
      `unrecognized arguments: ${unrecognized.join(" ")}`,
    );
  }
  return { kind: "parsed", values, given };
};

// Typed reads of parsed values, by the option's flag or the positional's name.
export const stringValue = (
  values: ReadonlyMap<string, Value>,
  name: string,
): string | undefined => {
  const value = values.get(dest(name));
  return typeof value === "string" ? value : undefined;
};

export const numberValue = (
  values: ReadonlyMap<string, Value>,
  name: string,
): number => {
  const value = values.get(dest(name));
  return typeof value === "number" ? value : Number.NaN;
};

export const flagValue = (
  values: ReadonlyMap<string, Value>,
  name: string,
): boolean => values.get(dest(name)) === true;

export const listValue = (
  values: ReadonlyMap<string, Value>,
  name: string,
): ReadonlyArray<string> => {
  const value = values.get(dest(name));
  return Array.isArray(value)
    ? value.filter((item) => typeof item === "string")
    : [];
};
