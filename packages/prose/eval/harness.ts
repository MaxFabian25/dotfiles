// Paths and helpers shared by the evaluation tools.
//
// Tasks live beside this file in tasks/. Everything a run produces goes to the work directory: --work,
// else $PROSE_EVAL_WORK, else ~/prose-eval. Runs are kept as runs/LABEL/TASK/SEAT/ with a meta.json.
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { Cause, Effect, Exit, Option, Schema } from "effect";
import {
  comparePaths,
  expandUser,
  glob,
  joinPath,
  loads,
  normPath,
  parsePyInt,
  pathName,
  pathParent,
  pathSuffix,
  readText,
  relativeTo,
  rglob,
  strRepr,
  toPlain,
} from "./python-compat.ts";
import type { Py, PyDict } from "./python-compat.ts";

// The browser session and the page-width and text-size measurements are the charts skill's
// page_width.mjs, which ships with the skill and has no dependencies.
export {
  Browser,
  FONTS,
  PageError,
  SMALL,
  WIDTHS,
  atEachWidth,
  textSizes,
} from "../plugin/skills/charts/scripts/page_width.mjs";

export const EVAL = import.meta.dir;
export const TASKS = path.join(EVAL, "tasks");

const SKIP_PARTS: ReadonlySet<string> = new Set([
  ".venv",
  "node_modules",
  "__pycache__",
  ".git",
  ".agents",
  ".claude",
]);

/** A file or process operation that failed, where Python would have stopped with a traceback. */
export class EvalError extends Schema.TaggedError<
  EvalError,
  { readonly brand: unique symbol }
>()("EvalError", {
  message: Schema.String,
}) {}

/** Python's SystemExit(message): the message on standard error and status 1. */
export class SystemExit extends Schema.TaggedError<
  SystemExit,
  { readonly brand: unique symbol }
>()("SystemExit", {
  message: Schema.String,
}) {}

/** A tool printing its help or a usage error and exiting. */
export class ArgParseExit extends Schema.TaggedError<
  ArgParseExit,
  { readonly brand: unique symbol }
>()("ArgParseExit", {
  code: Schema.Finite,
  stdout: Schema.String,
  stderr: Schema.String,
}) {}

export type ToolError = EvalError | SystemExit | ArgParseExit;

const messageOf = (cause: unknown): string =>
  cause instanceof Error ? cause.message : String(cause);

/** Run a synchronous file or process operation, failing with EvalError where it throws. */
export const io = <A>(thunk: () => A): Effect.Effect<A, EvalError> =>
  Effect.try({
    try: thunk,
    catch: (cause) => new EvalError({ message: messageOf(cause) }),
  });

/** What a tool reads from its process: the environment and the home folder. */
export interface Env {
  readonly vars: Readonly<Record<string, string | undefined>>;
  readonly home: string;
}

/** Write to standard output as print(text, end="") does. */
export const write = (text: string): Effect.Effect<void> =>
  Effect.sync(() => {
    process.stdout.write(text);
  });

export type ArgValue = string | boolean | bigint | ReadonlyArray<string>;

export interface ArgSpec {
  /** "--name" for an option; a positional has none. */
  readonly flag?: `--${string}`;
  readonly dest: string;
  /** "+" takes one or more values; "true" makes a flag that takes none. */
  readonly nargs?: "+" | "true";
  readonly metavar?: string;
  readonly int?: boolean;
  readonly help?: string;
  readonly default?: ArgValue;
}

export interface ParserSpec {
  readonly prog: string;
  readonly description: string;
  readonly args: ReadonlyArray<ArgSpec>;
}

const HELP_FLAGS: ReadonlySet<string> = new Set(["-h", "--help"]);

const metavarOf = (arg: ArgSpec): string =>
  arg.metavar ?? (arg.flag === undefined ? arg.dest : arg.dest.toUpperCase());

const usageOf = (spec: ParserSpec): string => {
  const parts = ["[-h]"];
  for (const arg of spec.args) {
    if (arg.flag === undefined) {
      const name = metavarOf(arg);
      parts.push(arg.nargs === "+" ? `${name} [${name} ...]` : name);
    } else {
      parts.push(
        arg.nargs === "true"
          ? `[${arg.flag}]`
          : `[${arg.flag} ${metavarOf(arg)}]`,
      );
    }
  }
  return `usage: ${spec.prog} ${parts.join(" ")}\n`;
};

const helpOf = (spec: ParserSpec): string => {
  const line = (name: string, help = "") =>
    help === "" ? `  ${name}\n` : `  ${name}\n      ${help}\n`;
  const positionals = spec.args.filter((arg) => arg.flag === undefined);
  const options = spec.args.filter((arg) => arg.flag !== undefined);
  return [
    usageOf(spec),
    `\n${spec.description}\n`,
    positionals.length === 0 ? "" : "\npositional arguments:\n",
    ...positionals.map((arg) => line(metavarOf(arg), arg.help)),
    "\noptions:\n",
    line("-h, --help", "show this help message and exit"),
    ...options.map((arg) =>
      line(
        arg.nargs === "true"
          ? (arg.flag ?? "")
          : `${arg.flag ?? ""} ${metavarOf(arg)}`,
        arg.help,
      ),
    ),
  ].join("");
};

/**
 * The tool's arguments by dest. Options take "--flag VALUE" or "--flag=VALUE", may be shortened
 * to a unique prefix, and may come before, between or after the positionals; "--" ends them.
 * Help exits 0 and a usage error exits 2, as argparse did.
 */
export const parse = (
  spec: ParserSpec,
  argv: ReadonlyArray<string>,
): Effect.Effect<ReadonlyMap<string, ArgValue>, ArgParseExit> => {
  const fail = (message: string) =>
    Effect.fail(
      new ArgParseExit({
        code: 2,
        stdout: "",
        stderr: `${usageOf(spec)}${spec.prog}: error: ${message}\n`,
      }),
    );
  const values = new Map<string, ArgValue>();
  for (const arg of spec.args) {
    if (arg.nargs === "true") values.set(arg.dest, false);
    else if (arg.default !== undefined) values.set(arg.dest, arg.default);
  }
  const store = (arg: ArgSpec, word: string): string | undefined => {
    if (arg.int !== true) {
      values.set(arg.dest, word);
      return undefined;
    }
    const parsed = parsePyInt(word);
    if (parsed === undefined) {
      return `argument ${arg.flag ?? metavarOf(arg)}: invalid int value: ${strRepr(word)}`;
    }
    values.set(arg.dest, parsed);
    return undefined;
  };

  const options = spec.args.filter((arg) => arg.flag !== undefined);
  const flags = [...HELP_FLAGS, ...options.map((arg) => arg.flag ?? "")];
  const nameOf = (word: string): string => word.split("=", 1)[0] ?? word;
  /** The flags WORD names exactly, else those it is a prefix of. */
  const matchesOf = (word: string): ReadonlyArray<string> => {
    const name = nameOf(word);
    if (flags.includes(name)) return [name];
    return name.startsWith("--")
      ? flags.filter((flag) => flag.startsWith(name))
      : [];
  };
  /** An option rather than a value: a known flag, else "-x" but not "-", "-1", "-.5" (in any script's digits, as Python's \d) or text with a space. */
  const isOption = (word: string): boolean =>
    word.startsWith("-") &&
    word !== "-" &&
    (matchesOf(word).length > 0 ||
      (!/^-\.?\p{Nd}/u.test(word) && !word.includes(" ")));

  const words: Array<string> = [];
  // Unknown options are reported at the end, as argparse did, so a later --help still prints help.
  const unknown: Array<string> = [];
  for (let index = 0; index < argv.length; index += 1) {
    const word = argv[index] ?? "";
    if (word === "--") {
      words.push(...argv.slice(index + 1));
      break;
    }
    if (!isOption(word)) {
      words.push(word);
      continue;
    }
    const name = nameOf(word);
    const inline = name === word ? undefined : word.slice(name.length + 1);
    const matches = matchesOf(word);
    if (matches.length > 1) {
      return fail(
        `ambiguous option: ${name} could match ${matches.join(", ")}`,
      );
    }
    const [flag] = matches;
    if (HELP_FLAGS.has(flag ?? "")) {
      if (inline !== undefined) {
        return fail(
          `argument -h/--help: ignored explicit argument ${strRepr(inline)}`,
        );
      }
      return Effect.fail(
        new ArgParseExit({ code: 0, stdout: helpOf(spec), stderr: "" }),
      );
    }
    const arg = options.find((option) => option.flag === flag);
    if (arg === undefined) {
      unknown.push(word);
      continue;
    }
    if (arg.nargs === "true") {
      if (inline !== undefined) {
        return fail(
          `argument ${flag}: ignored explicit argument ${strRepr(inline)}`,
        );
      }
      values.set(arg.dest, true);
      continue;
    }
    let value = inline;
    if (value === undefined) {
      const next = argv[index + 1];
      if (next === undefined || isOption(next)) {
        return fail(`argument ${flag}: expected one argument`);
      }
      value = next;
      index += 1;
    }
    const error = store(arg, value);
    if (error !== undefined) return fail(error);
  }

  const positionals = spec.args.filter((arg) => arg.flag === undefined);
  let next = 0;
  for (const [position, arg] of positionals.entries()) {
    const later = positionals.length - position - 1;
    if (arg.nargs === "+") {
      const end = Math.max(next, words.length - later);
      if (end === next) break;
      values.set(arg.dest, words.slice(next, end));
      next = end;
    } else {
      const word = words[next];
      if (word === undefined) break;
      const error = store(arg, word);
      if (error !== undefined) return fail(error);
      next += 1;
    }
  }
  const missing = positionals.filter((arg) => !values.has(arg.dest));
  if (missing.length > 0) {
    return fail(
      `the following arguments are required: ${missing.map(metavarOf).join(", ")}`,
    );
  }
  const extra = [...unknown, ...words.slice(next)];
  if (extra.length > 0) {
    return fail(`unrecognized arguments: ${extra.join(" ")}`);
  }
  return Effect.succeed(values);
};

/** A string option or positional, or undefined when it was not given. */
export const stringArg = (
  values: ReadonlyMap<string, ArgValue>,
  dest: string,
): string | undefined => {
  const value = values.get(dest);
  return typeof value === "string" ? value : undefined;
};

/** A positional that takes one or more values. */
export const listArg = (
  values: ReadonlyMap<string, ArgValue>,
  dest: string,
): ReadonlyArray<string> => {
  const value = values.get(dest);
  return typeof value === "object" ? value : [];
};

/** The work directory: ARG, else $PROSE_EVAL_WORK, else ~/prose-eval. */
export const workDir = (arg: string | undefined, env: Env): string =>
  expandUser(
    normPath(
      arg || env.vars["PROSE_EVAL_WORK"] || joinPath(env.home, "prose-eval"),
    ),
    env.home,
  );

export const digest = (file: string): string =>
  crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex");

const isDir = (p: string): boolean => {
  try {
    return fs.statSync(p).isDirectory();
  } catch {
    return false;
  }
};

const isFile = (p: string): boolean => {
  try {
    return fs.statSync(p).isFile();
  } catch {
    return false;
  }
};

const isSymlink = (p: string): boolean => {
  try {
    return fs.lstatSync(p).isSymbolicLink();
  } catch {
    return false;
  }
};

/** Path.exists(), which follows symlinks. */
export const exists = (p: string): boolean => fs.existsSync(p);

/** Finished runs of LABEL, optionally only TASK, as runs/LABEL/TASK/SEAT folders. */
export const seatDirs = (
  work: string,
  label: string,
  task?: string,
): Array<string> =>
  glob(
    joinPath(work, "runs", label),
    task === undefined ? "*/*/meta.json" : `${task}/*/meta.json`,
  )
    .sort(comparePaths)
    .map(pathParent);

/**
 * Expand LABEL or LABEL/TASK arguments into finished seat folders.
 *
 * An argument that is a folder, such as a blinded task in judge/ROUND/TASK, stands for itself or the
 * lettered runs inside it.
 */
export const specs = (
  work: string,
  args: ReadonlyArray<string>,
  env: Env,
): Array<string> =>
  args.flatMap((arg) => {
    const folder = expandUser(normPath(arg), env.home);
    if (isDir(folder)) {
      return exists(joinPath(folder, "inputs.json"))
        ? [folder]
        : glob(folder, "*/inputs.json").map(pathParent).sort(comparePaths);
    }
    const slash = arg.indexOf("/");
    const label = slash === -1 ? arg : arg.slice(0, slash);
    const task = slash === -1 ? "" : arg.slice(slash + 1);
    return seatDirs(work, label, task || undefined);
  });

/** A run's workspace: workspace/ in a run, files/ in a blinded copy. */
export const filesOf = (seatDir: string): string =>
  joinPath(
    seatDir,
    exists(joinPath(seatDir, "workspace")) ? "workspace" : "files",
  );

/** A JSON file as Python's json.loads reads it. */
export const readJson = (file: string): Effect.Effect<Py, EvalError> =>
  io(() => loads(readText(file)));

/** Decode a json value with SCHEMA, failing with EvalError. */
export const decodeJson = <
  S extends Schema.Top & { readonly DecodingServices: never },
>(
  schema: S,
  value: Py,
  file: string,
): Effect.Effect<S["Type"], EvalError> =>
  // oxlint-disable-next-line anti-slop/require-excess-property-error -- run files carry fields that each tool reads only some of.
  Schema.decodeUnknownEffect(schema)(toPlain(value)).pipe(
    Effect.mapError(
      (error) => new EvalError({ message: `${file}: ${error.message}` }),
    ),
  );

const Inputs = Schema.Record(Schema.String, Schema.Unknown);

/**
 * Files the writer created or changed, relative to its workspace.
 *
 * inputs.json holds the digest of each file the workspace started with, fetched files included.
 */
export const delivered = Effect.fnUntraced(function* (seatDir: string) {
  const workspace = filesOf(seatDir);
  const file = joinPath(seatDir, "inputs.json");
  const inputs = yield* decodeJson(Inputs, yield* readJson(file), file);
  return yield* io(() =>
    rglob(workspace)
      .sort(comparePaths)
      .flatMap((p) => {
        const rel = relativeTo(p, workspace);
        const parts = rel.split("/");
        if (
          !isFile(p) ||
          isSymlink(p) ||
          parts.some((part) => SKIP_PARTS.has(part))
        ) {
          return [];
        }
        if (
          parts.some(
            (part) => part.includes("venv") || part === "site-packages",
          )
        ) {
          return [];
        }
        return inputs[rel] === digest(p) ? [] : [rel];
      }),
  );
});

/** Delivered HTML pages, leaving out templates. */
export const pages = Effect.fnUntraced(function* (seatDir: string) {
  const files = yield* delivered(seatDir);
  return files.filter((rel) => {
    const suffix = pathSuffix(rel);
    return (
      (suffix === ".html" || suffix === ".htm") &&
      !pathName(rel).includes("template")
    );
  });
});

/** The json dict in a run's meta.json, and its task and seat. */
export interface Meta {
  readonly task: string;
  readonly seat: string;
  readonly fields: PyDict;
}

const MetaFields = Schema.Struct({ task: Schema.String, seat: Schema.String });

export const readMeta = Effect.fnUntraced(function* (seatDir: string) {
  const file = joinPath(seatDir, "meta.json");
  const value = yield* readJson(file);
  const { task, seat } = yield* decodeJson(MetaFields, value, file);
  const meta: Meta = {
    task,
    seat,
    fields: value instanceof Map ? value : new Map(),
  };
  return meta;
});

/** WCAG relative luminance of a colour with channels from 0 to 255. */
export const lum = (rgb: ReadonlyArray<number>): number => {
  const lin = rgb.map((c) =>
    c / 255 <= 0.04045 ? c / 255 / 12.92 : ((c / 255 + 0.055) / 1.055) ** 2.4,
  );
  return (
    0.2126 * (lin[0] ?? 0) + 0.7152 * (lin[1] ?? 0) + 0.0722 * (lin[2] ?? 0)
  );
};

export const contrast = (
  a: ReadonlyArray<number>,
  b: ReadonlyArray<number>,
): number => {
  const [hi = 0, lo = 0] = [lum(a), lum(b)].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
};

/** Run a tool's main as a process: its status, or how Python would have stopped. */
export const runCli = async (
  prog: string,
  main: (
    argv: ReadonlyArray<string>,
    env: Env,
  ) => Effect.Effect<number | void, ToolError>,
): Promise<void> => {
  const env: Env = { vars: process.env, home: os.homedir() };
  const exit = await Effect.runPromiseExit(main(process.argv.slice(2), env));
  if (Exit.isSuccess(exit)) {
    process.exitCode = exit.value ?? 0;
    return;
  }
  const failure = Cause.findErrorOption(exit.cause);
  if (Option.isNone(failure)) {
    process.stderr.write(`${Cause.pretty(exit.cause)}\n`);
    process.exitCode = 1;
    return;
  }
  const error = failure.value;
  if (error instanceof ArgParseExit) {
    process.stdout.write(error.stdout);
    process.stderr.write(error.stderr);
    process.exitCode = error.code;
  } else if (error instanceof SystemExit) {
    process.stderr.write(`${error.message}\n`);
    process.exitCode = 1;
  } else {
    process.stderr.write(`${prog}: ${error.message}\n`);
    process.exitCode = 1;
  }
};
