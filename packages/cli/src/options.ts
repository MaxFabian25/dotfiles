import { parseArgs as parseNodeArgs } from "node:util";
import { helpEnding, usageEnding } from "@dotfiles/core";
import type { Ending } from "@dotfiles/core";
import { Console, Effect } from "effect";
import { finishEnding } from "./runtime.ts";

export interface OptionSpec {
  readonly values?: ReadonlyArray<string> | undefined;
  readonly booleans?: ReadonlyArray<string> | undefined;
  readonly required?: ReadonlyArray<string> | undefined;
  readonly allowPositionals?: boolean | undefined;
  readonly help?: string | undefined;
  /** Optional per-occurrence validator invoked in CLI token order. */
  readonly check?: ((flag: string, value: string) => string | null) | undefined;
}

export interface ParsedOptions {
  readonly values: ReadonlyMap<string, string>;
  readonly multiValues: ReadonlyMap<string, ReadonlyArray<string>>;
  readonly booleans: ReadonlySet<string>;
  readonly positionals: ReadonlyArray<string>;
}

export type OptionParseResult =
  | { readonly kind: "run"; readonly parsed: ParsedOptions }
  | { readonly kind: "help" }
  | { readonly kind: "usage"; readonly message: string };

export function parseCommandOptions(
  args: ReadonlyArray<string>,
  spec: OptionSpec,
): OptionParseResult {
  const options: Record<
    string,
    {
      readonly type: "string" | "boolean";
      readonly short?: string;
      readonly multiple?: boolean;
    }
  > = {};
  if (spec.help !== undefined) {
    options["help"] = { type: "boolean", short: "h" };
  }
  for (const flag of spec.values ?? []) {
    options[flag.slice(2)] = { type: "string", multiple: true };
  }
  for (const flag of spec.booleans ?? []) {
    options[flag.slice(2)] = { type: "boolean" };
  }

  let parsed: ReturnType<typeof parseNodeArgs>;
  try {
    parsed = parseNodeArgs({
      args: [...args],
      options,
      strict: true,
      allowPositionals: spec.allowPositionals ?? false,
      tokens: true,
    });
  } catch (error) {
    return {
      kind: "usage",
      message: error instanceof Error ? error.message : String(error),
    };
  }

  const values = new Map<string, string>();
  const multiValues = new Map<string, Array<string>>();
  const booleans = new Set<string>();
  const positionals: Array<string> = [];

  for (const token of parsed.tokens ?? []) {
    if (token.kind === "option-terminator") {
      return {
        kind: "usage",
        message: `unrecognized arguments: ${args.slice(token.index).join(" ")}`,
      };
    }
    if (token.kind === "positional") {
      positionals.push(token.value);
      continue;
    }
    if (token.name === "help") {
      return { kind: "help" };
    }
    const flag = `--${token.name}`;
    if (token.value === undefined) {
      booleans.add(flag);
      continue;
    }
    const refused = spec.check?.(flag, token.value) ?? null;
    if (refused !== null) {
      return { kind: "usage", message: refused };
    }
    values.set(flag, token.value);
    const list = multiValues.get(flag) ?? [];
    list.push(token.value);
    multiValues.set(flag, list);
  }

  const missing = (spec.required ?? []).filter((flag) => !values.has(flag));
  if (missing.length > 0) {
    return {
      kind: "usage",
      message: `the following arguments are required: ${missing.join(", ")}`,
    };
  }

  return {
    kind: "run",
    parsed: { values, multiValues, booleans, positionals },
  };
}

export const parseStandardOptions = Effect.fn("parseStandardOptions")(
  function* (
    errorPrefix: string,
    args: ReadonlyArray<string>,
    spec: OptionSpec,
  ) {
    const result = parseCommandOptions(args, spec);
    if (result.kind === "run") {
      return { ok: true as const, parsed: result.parsed };
    }
    if (result.kind === "help") {
      if (spec.help !== undefined) {
        yield* Console.log(spec.help);
      }
      return { ok: false as const, exitCode: 0 };
    }
    yield* Console.error(`${errorPrefix}: ${result.message}`);
    return { ok: false as const, exitCode: 2 };
  },
);

function wantsJson(args: ReadonlyArray<string>, spec: OptionSpec): boolean {
  return (spec.booleans ?? []).includes("--json") && args.includes("--json");
}

export const parseEndingOptions = Effect.fn("parseEndingOptions")(function* (
  command: Ending["command"],
  args: ReadonlyArray<string>,
  spec: OptionSpec,
) {
  const json = wantsJson(args, spec);
  const result = parseCommandOptions(args, spec);
  if (result.kind === "run") {
    return { ok: true as const, json, parsed: result.parsed };
  }
  if (result.kind === "help") {
    if (spec.help !== undefined) {
      yield* json ? Console.error(spec.help) : Console.log(spec.help);
    }
    return {
      ok: false as const,
      exitCode: yield* finishEnding(helpEnding(command), json),
    };
  }
  yield* Console.error(`Dotfiles ${command} stopped: ${result.message}`);
  return {
    ok: false as const,
    exitCode: yield* finishEnding(usageEnding(command, result.message), json),
  };
});
