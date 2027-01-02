import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { isPlainRecord, isWslHost } from "@dotfiles/core";
import { decodeJson } from "@dotfiles/platform";
import { Effect, Option, Result, Schema, Stream } from "effect";
import { jsonText } from "@dotfiles/platform/json";
import {
  checkResultsPlace,
  replacesInput,
  writeResults,
} from "./results-file.ts";
import type { CliIo } from "./stream-lines.ts";
import {
  childLines,
  cleanEnvRecord,
  defaultCliIo,
  parseEvent,
  runTool,
  startChild,
  stopChild,
  tempFolder,
} from "./stream-lines.ts";
import type { TriggerCounts } from "./trigger-counts.ts";
import { cutOffNotes, formatCounts } from "./trigger-counts.ts";

export const CODEX_TRIGGER_MAX_TOOLS = 5;
export const CODEX_TRIGGER_TIMEOUT_MS = 180_000;

export class CodexTriggerError extends Schema.TaggedError<
  CodexTriggerError,
  { readonly brand: unique symbol }
>()("CodexTriggerError", {
  message: Schema.String,
}) {}

export const TriggerQuerySchema = Schema.Struct({
  target: Schema.String,
  query: Schema.String,
  should_trigger: Schema.Boolean,
});
export type TriggerQuery = typeof TriggerQuerySchema.Type;

export const TriggerQueryListSchema = Schema.Array(TriggerQuerySchema);

/** How a run ended: at a call that reads the skill, by itself without one, or at the tool or time limit before one. */
const CodexTriggerEndSchema = Schema.Literals(["skill", "result", "limit"]);
export type CodexTriggerEnd = typeof CodexTriggerEndSchema.Type;

/** A prompt and how each of its runs ended. */
const CodexTriggerRowSchema = Schema.Struct({
  ...TriggerQuerySchema.fields,
  ends: Schema.Array(CodexTriggerEndSchema),
});
export type CodexTriggerRow = typeof CodexTriggerRowSchema.Type;

/** A prompt as earlier versions saved it. Its runs without a hit are misses or cut-off runs, and it doesn't say which. */
const EarlierRowSchema = Schema.Struct({
  ...TriggerQuerySchema.fields,
  hits: Schema.Finite,
  runs: Schema.Finite,
});
type EarlierRow = typeof EarlierRowSchema.Type;

const SavedRowsSchema = Schema.Array(
  Schema.Union([CodexTriggerRowSchema, EarlierRowSchema]),
);

export interface CodexTriggerRunOptions {
  /** A program to run in place of the Codex pool. Only code can name one, so no setting sends the prompts to another account. */
  readonly codexCli?: string | undefined;
  readonly wsl?: boolean | undefined;
  readonly env?: Readonly<Record<string, string | undefined>> | undefined;
  readonly maxTools?: number | undefined;
  readonly timeoutMs?: number | undefined;
}

export interface MeasureCodexTriggersOptions extends CodexTriggerRunOptions {
  /** The prompts, or with `rerunCutOff` the results of an earlier measurement. */
  readonly queriesPath: string;
  readonly rerunCutOff?: boolean | undefined;
  readonly outPath: string;
  readonly runs?: number | undefined;
  readonly workers?: number | undefined;
  readonly runOne?:
    | ((
        entry: TriggerQuery,
        options: CodexTriggerRunOptions,
      ) => Effect.Effect<CodexTriggerEnd, CodexTriggerError>)
    | undefined;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
}

/**
 * Match `<target>/SKILL.md` (with POSIX or Windows/JSON-escaped backslashes)
 * without matching a skill whose name merely ends with `<target>`.
 */
export function buildSkillPathPattern(target: string): RegExp {
  return new RegExp(
    `(?<![\\w-])${escapeRegExp(target)}[\\\\/]+SKILL\\.md`,
    "u",
  );
}

/** The start of a skill's own header. A bare `name:` line can come from a command that only lists the names. */
const SKILL_HEADER_NAME =
  /^---[ \t]*\r?\nname:[ \t]*(["']?)(.+?)\1[ \t]*\r?$/gmu;

/**
 * Whether the text holds the header of this skill. A command can read the skill
 * without naming `<target>/SKILL.md`, such as `cat {prose,unslop}/SKILL.md`.
 */
function showsSkillHeader(text: string, target: string): boolean {
  return [...text.matchAll(SKILL_HEADER_NAME)].some(
    (match) => match[2] === target,
  );
}

const IGNORED_ITEM_TYPES = new Set([
  "agent_message",
  "reasoning",
  "error",
  "todo_list",
]);

/** The launcher of the Codex pool, which these prompts may use only in WSL on the work PC. */
const poolCodex = Effect.fnUntraced(function* (home: string, wsl: boolean) {
  if (!wsl) {
    return yield* new CodexTriggerError({
      message:
        "This test may use the Codex pool only on the work PC. Run it there, in WSL.",
    });
  }
  return path.join(home, ".local/bin/t3-codex-pool");
});

/**
 * Run `codex exec --ephemeral -s read-only --json` once for a single query and
 * return how it ended: whether a tool call named `<target>/SKILL.md` or printed
 * that skill's header, or the run finished or reached the tool or time budget without one.
 */
export const runCodexTriggerOnce = Effect.fn("runCodexTriggerOnce")(function* (
  entry: TriggerQuery,
  options: CodexTriggerRunOptions = {},
) {
  const baseEnv = options.env ?? process.env;
  // The pool's launcher stops without HOME.
  const home = baseEnv["HOME"] || os.homedir();
  const env = { ...cleanEnvRecord(baseEnv), HOME: home };
  const cli =
    options.codexCli ?? (yield* poolCodex(home, options.wsl ?? isWslHost()));
  const maxTools = options.maxTools ?? CODEX_TRIGGER_MAX_TOOLS;
  const timeoutMs = options.timeoutMs ?? CODEX_TRIGGER_TIMEOUT_MS;
  const namesSkill = buildSkillPathPattern(entry.target);

  return yield* Effect.gen(function* () {
    const workDir = yield* tempFolder("codex-trigger-");
    const stderrPath = path.join(
      yield* tempFolder("codex-trigger-err-"),
      "stderr.log",
    );
    const proc = yield* startChild(
      [
        cli,
        "exec",
        "--ephemeral",
        "--skip-git-repo-check",
        "-s",
        "read-only",
        "--json",
        "-c",
        "model_reasoning_effort=medium",
        "-C",
        workDir,
        entry.query,
      ],
      { env, stderrPath, stop: (child) => stopChild(child) },
    );
    let tools = 0;
    // How the run ends at this line, if it does.
    const endAt = (line: string) =>
      Effect.gen(function* () {
        const event = parseEvent(line);
        if (event["type"] === "turn.failed") {
          const error = event["error"];
          const message = isPlainRecord(error) ? error["message"] : undefined;
          return yield* new CodexTriggerError({
            message: `Codex run failed: ${typeof message === "string" ? message : JSON.stringify(error)}`,
          });
        }
        const item = event["item"];
        if (
          !isPlainRecord(item) ||
          (typeof item["type"] === "string" &&
            IGNORED_ITEM_TYPES.has(item["type"]))
        ) {
          return Option.none<CodexTriggerEnd>();
        }
        const output = item["aggregated_output"];
        if (
          namesSkill.test(JSON.stringify(item)) ||
          (typeof output === "string" && showsSkillHeader(output, entry.target))
        ) {
          return Option.some<CodexTriggerEnd>("skill");
        }
        // A tool counts at its start and at its end, not at each sign of progress in between.
        if (event["type"] === "item.updated") {
          return Option.none<CodexTriggerEnd>();
        }
        tools += 1;
        return tools >= maxTools * 2
          ? Option.some<CodexTriggerEnd>("limit")
          : Option.none<CodexTriggerEnd>();
      });
    const stopped = yield* childLines(proc).pipe(
      Stream.mapEffect(endAt),
      Stream.filter(Option.isSome),
      Stream.runHead,
    );
    if (Option.isSome(stopped)) {
      return stopped.value.value;
    }
    const exitCode = yield* Effect.promise(() => proc.exited);
    if (exitCode > 0) {
      return yield* new CodexTriggerError({
        message: `codex exited with status ${String(exitCode)}: ${fs.readFileSync(stderrPath, "utf-8").trim()}`,
      });
    }
    return "result" as const;
  }).pipe(
    Effect.timeoutOrElse({
      duration: timeoutMs,
      orElse: () => Effect.succeed("limit" as const),
    }),
    Effect.scoped,
    Effect.catchTag("ChildError", ({ message }) =>
      Effect.fail(new CodexTriggerError({ message })),
    ),
  );
});

const countEnds = (ends: ReadonlyArray<CodexTriggerEnd>): TriggerCounts => {
  const cutOff = ends.filter((end) => end === "limit").length;
  return {
    hits: ends.filter((end) => end === "skill").length,
    settled: ends.length - cutOff,
    cutOff,
  };
};

export function formatCodexTriggerSummary(
  rows: ReadonlyArray<CodexTriggerRow | EarlierRow>,
): ReadonlyArray<string> {
  const lines: Array<string> = [];
  const all: Array<TriggerCounts> = [];
  let hasUnrecordedEnds = false;
  for (const row of rows) {
    let result: string;
    if ("ends" in row) {
      const counts = countEnds(row.ends);
      all.push(counts);
      result = formatCounts(counts);
    } else {
      hasUnrecordedEnds ||= row.hits < row.runs;
      result = `${String(row.hits)} hit, ${String(row.runs - row.hits)} missed or cut off`;
    }
    const kind = row.should_trigger ? "should" : "not   ";
    lines.push(`${result}  ${kind}  ${row.target}: ${row.query.slice(0, 70)}`);
  }
  if (hasUnrecordedEnds) {
    lines.push(
      "An earlier version saved these results without how each run ended. A run without a hit can be a miss or a cut-off run, so they give no rate. Measure the prompts again to get one.",
    );
  }
  return [...lines, ...cutOffNotes(all)];
}

const readInput = Effect.fnUntraced(function* <A>(
  file: string,
  what: string,
  schema: Schema.Decoder<A>,
) {
  const rawJson: unknown = yield* Effect.try({
    try: (): unknown => decodeJson(fs.readFileSync(file, "utf-8")),
    catch: (error) =>
      new CodexTriggerError({
        message: `Cannot read ${what} ${file}: ${error instanceof Error ? error.message : String(error)}`,
      }),
  });
  return yield* Schema.decodeUnknownEffect(schema, {
    onExcessProperty: "error",
  })(rawJson).pipe(
    Effect.mapError(
      (error) =>
        new CodexTriggerError({
          message: `Invalid ${what} JSON: ${String(error)}`,
        }),
    ),
  );
});

/** Read saved results, also those of earlier versions, which hold only the totals of each prompt. */
export const readCodexTriggerResults = Effect.fn("readCodexTriggerResults")(
  function* (file: string) {
    const rows = yield* readInput(file, "earlier results", SavedRowsSchema);
    if (rows.length === 0) {
      return yield* new CodexTriggerError({
        message: `The earlier results ${file} hold no runs.`,
      });
    }
    return rows;
  },
);

interface PlannedPrompt {
  readonly item: TriggerQuery;
  /** How each run ended, or undefined for one that is still to run. */
  readonly ends: ReadonlyArray<CodexTriggerEnd | undefined>;
}

const planRuns = Effect.fnUntraced(function* (
  options: MeasureCodexTriggersOptions,
) {
  const plan: Array<PlannedPrompt> = [];
  if (options.rerunCutOff !== true) {
    const queries = yield* readInput(
      options.queriesPath,
      "queries",
      TriggerQueryListSchema,
    );
    for (const item of queries) {
      plan.push({
        item,
        ends: Array.from({ length: options.runs ?? 2 }, () => undefined),
      });
    }
    return plan;
  }
  for (const row of yield* readCodexTriggerResults(options.queriesPath)) {
    if (!("ends" in row)) {
      // Repeating every run without a hit would give each true miss a second chance and raise the rate.
      return yield* new CodexTriggerError({
        message: `An earlier version saved ${options.queriesPath} without how each run ended, so its cut-off runs can't be told from its misses. Measure the prompts again, or read the results with --summary.`,
      });
    }
    const { ends, ...item } = row;
    plan.push({
      item,
      ends: ends.map((end) => (end === "limit" ? undefined : end)),
    });
  }
  return plan;
});

const useResultsPlace = (file: string, use: () => void) =>
  Effect.try({
    try: use,
    catch: (error) =>
      new CodexTriggerError({
        message: `Cannot write output ${file}: ${error instanceof Error ? error.message : String(error)}`,
      }),
  });

export const measureCodexTriggers = Effect.fn("measureCodexTriggers")(
  function* (options: MeasureCodexTriggersOptions) {
    const plan = yield* planRuns(options);
    yield* useResultsPlace(options.outPath, () => {
      checkResultsPlace(options.outPath);
    });

    const runner = options.runOne ?? runCodexTriggerOnce;
    const ends = yield* Effect.forEach(
      plan.flatMap(({ item, ends }) => ends.map((end) => ({ item, end }))),
      ({ item, end }) =>
        end === undefined ? runner(item, options) : Effect.succeed(end),
      { concurrency: options.workers ?? 4 },
    );
    let next = 0;
    const rows = plan.map((prompt): CodexTriggerRow => {
      const start = next;
      next += prompt.ends.length;
      return { ...prompt.item, ends: ends.slice(start, next) };
    });

    yield* useResultsPlace(options.outPath, () => {
      writeResults(options.outPath, jsonText(rows, 1));
    });
    return rows;
  },
);

export interface CodexTriggersCliArgs {
  readonly queriesPath: string;
  readonly outPath: string;
  readonly runs: number;
  readonly workers: number;
  readonly maxTools: number | undefined;
  readonly rerunCutOff: boolean;
}

const USAGE =
  "usage: codex-triggers QUERIES.json OUT.json [--runs N] [--max-tools N] [--workers N]\n" +
  "       codex-triggers --rerun-cut-off EARLIER_OUT.json OUT.json [--max-tools N] [--workers N]\n" +
  "       codex-triggers --summary EARLIER_OUT.json";

export function parseCodexTriggersArgs(
  argv: ReadonlyArray<string>,
):
  | CodexTriggersCliArgs
  | { readonly summaryOf: string }
  | { readonly error: string } {
  if (argv[0] === "--summary") {
    const [, file, ...rest] = argv;
    return file === undefined || file.startsWith("-") || rest.length > 0
      ? { error: USAGE }
      : { summaryOf: file };
  }
  const positionals: Array<string> = [];
  let runs: number | undefined;
  let workers = 4;
  let maxTools: number | undefined;
  let rerunCutOff = false;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === undefined) {
      continue;
    }
    if (arg === "--runs") {
      const raw = argv[i + 1];
      if (raw === undefined || !/^\d+$/u.test(raw)) {
        return { error: "--runs requires a non-negative integer" };
      }
      runs = Number.parseInt(raw, 10);
      i += 1;
    } else if (arg === "--workers" || arg === "--max-tools") {
      const raw = argv[i + 1];
      if (
        raw === undefined ||
        !/^\d+$/u.test(raw) ||
        Number.parseInt(raw, 10) < 1
      ) {
        return { error: `${arg} requires a positive integer` };
      }
      if (arg === "--workers") {
        workers = Number.parseInt(raw, 10);
      } else {
        maxTools = Number.parseInt(raw, 10);
      }
      i += 1;
    } else if (arg === "--rerun-cut-off") {
      rerunCutOff = true;
    } else if (arg.startsWith("-")) {
      return { error: `Unknown option: ${arg}` };
    } else {
      positionals.push(arg);
    }
  }

  const queriesPath = positionals[0];
  const outPath = positionals[1];
  if (
    positionals.length !== 2 ||
    queriesPath === undefined ||
    outPath === undefined
  ) {
    return { error: USAGE };
  }
  if (rerunCutOff && runs !== undefined) {
    return {
      error: "--rerun-cut-off repeats the saved runs, so it takes no --runs",
    };
  }
  return {
    queriesPath,
    outPath,
    runs: runs ?? 2,
    workers,
    maxTools,
    rerunCutOff,
  };
}

export const runCodexTriggersCli = Effect.fn("runCodexTriggersCli")(function* (
  argv: ReadonlyArray<string>,
  io: CliIo = defaultCliIo,
  extraOptions: CodexTriggerRunOptions = {},
) {
  const parsed = parseCodexTriggersArgs(argv);
  if ("error" in parsed) {
    io.stderr(`${parsed.error}\n`);
    return 2;
  }
  if (
    "outPath" in parsed &&
    replacesInput(parsed.queriesPath, parsed.outPath)
  ) {
    io.stderr(
      `${parsed.outPath} is the same file as ${parsed.queriesPath}, so the results would replace it. Name another file for the results.\n`,
    );
    return 2;
  }
  const result = yield* Effect.result(
    "summaryOf" in parsed
      ? readCodexTriggerResults(parsed.summaryOf)
      : measureCodexTriggers({
          ...extraOptions,
          ...parsed,
          maxTools: parsed.maxTools ?? extraOptions.maxTools,
        }),
  );
  if (Result.isFailure(result)) {
    io.stderr(`${result.failure.message}\n`);
    if ("outPath" in parsed) {
      io.stderr(
        `The measurement stopped, so ${parsed.outPath} was not written.\n`,
      );
    }
    return 1;
  }
  for (const line of formatCodexTriggerSummary(result.success)) {
    io.stdout(`${line}\n`);
  }
  return 0;
});

if (import.meta.main) {
  await runTool(runCodexTriggersCli(process.argv.slice(2)));
}
