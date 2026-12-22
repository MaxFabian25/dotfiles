import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { isPlainRecord } from "@dotfiles/core";
import { decodeJson } from "@dotfiles/platform";
import { Effect, Result, Schema } from "effect";
import type { CliIo } from "./stream-lines.ts";
import {
  AsyncLineReader,
  cleanEnvRecord,
  defaultCliIo,
  resolveCodexCli,
  wrapWindowsCmd,
} from "./stream-lines.ts";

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

export interface CodexTriggerRow {
  readonly target: string;
  readonly query: string;
  readonly should_trigger: boolean;
  readonly hits: number;
  readonly runs: number;
}

export interface CodexTriggerRunOptions {
  readonly codexCli?: string | undefined;
  readonly env?: Readonly<Record<string, string | undefined>> | undefined;
  readonly maxTools?: number | undefined;
  readonly timeoutMs?: number | undefined;
}

export interface MeasureCodexTriggersOptions extends CodexTriggerRunOptions {
  readonly queriesPath: string;
  readonly outPath: string;
  readonly runs?: number | undefined;
  readonly workers?: number | undefined;
  readonly runOne?:
    | ((
        entry: TriggerQuery,
        options: CodexTriggerRunOptions,
      ) => Effect.Effect<boolean, CodexTriggerError>)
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

const IGNORED_ITEM_TYPES = new Set(["agent_message", "reasoning", "error"]);

/**
 * Run `codex exec --ephemeral -s read-only --json` once for a single query and
 * return whether a tool call named `<target>/SKILL.md` within the tool and time
 * budgets.
 */
export const runCodexTriggerOnce = Effect.fn("runCodexTriggerOnce")(function* (
  entry: TriggerQuery,
  options: CodexTriggerRunOptions = {},
) {
  const baseEnv = options.env ?? process.env;
  const env = cleanEnvRecord(baseEnv);
  const cli = resolveCodexCli(options.codexCli, baseEnv) ?? "codex";
  const maxTools = options.maxTools ?? CODEX_TRIGGER_MAX_TOOLS;
  const timeoutMs = options.timeoutMs ?? CODEX_TRIGGER_TIMEOUT_MS;
  const namesSkill = buildSkillPathPattern(entry.target);

  return yield* Effect.tryPromise({
    try: async (signal) => {
      const workDir = fs.mkdtempSync(path.join(os.tmpdir(), "codex-trigger-"));
      const stderrDir = fs.mkdtempSync(
        path.join(os.tmpdir(), "codex-trigger-err-"),
      );
      const stderrPath = path.join(stderrDir, "stderr.log");
      fs.writeFileSync(stderrPath, "");

      const rawCommand = [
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
      ];
      const { command, isWindowsCmd } = wrapWindowsCmd(rawCommand, env);
      const proc = Bun.spawn(command, {
        stdin: "ignore",
        stdout: "pipe",
        stderr: Bun.file(stderrPath),
        env,
        ...(isWindowsCmd ? { windowsVerbatimArguments: true } : {}),
      });

      const onAbort = (): void => {
        try {
          proc.kill("SIGKILL");
        } catch {
          // already exited
        }
      };
      signal.addEventListener("abort", onAbort, { once: true });

      const lineReader = new AsyncLineReader(proc.stdout);
      const deadlineMs = performance.now() + timeoutMs;
      let timedOut = false;
      let tools = 0;

      try {
        while (true) {
          const remaining = deadlineMs - performance.now();
          const next = await lineReader.nextLine(remaining);
          if (next.kind === "timeout") {
            timedOut = true;
            return false;
          }
          if (next.kind === "eof") {
            break;
          }
          let parsed: unknown;
          try {
            parsed = decodeJson(next.value);
          } catch {
            continue;
          }
          if (!isPlainRecord(parsed)) {
            continue;
          }
          if (parsed["type"] === "turn.failed") {
            const errField = parsed["error"];
            const errMessage =
              isPlainRecord(errField) && typeof errField["message"] === "string"
                ? errField["message"]
                : JSON.stringify(errField);
            throw new CodexTriggerError({
              message: `Codex run failed: ${errMessage}`,
            });
          }
          const item = parsed["item"];
          if (!isPlainRecord(item)) {
            continue;
          }
          const itemType = item["type"];
          if (
            typeof itemType === "string" &&
            IGNORED_ITEM_TYPES.has(itemType)
          ) {
            continue;
          }
          if (namesSkill.test(JSON.stringify(item))) {
            return true;
          }
          tools += 1;
          if (tools >= maxTools * 2) {
            return false;
          }
        }

        const exitCode = await proc.exited;
        if (!timedOut && exitCode > 0) {
          const stderrText = fs.existsSync(stderrPath)
            ? new TextDecoder("utf-8")
                .decode(fs.readFileSync(stderrPath))
                .trim()
            : "";
          throw new CodexTriggerError({
            message: `codex exited with status ${String(exitCode)}: ${stderrText}`,
          });
        }
        return false;
      } finally {
        signal.removeEventListener("abort", onAbort);
        await lineReader.close();
        onAbort();
        await proc.exited;
        fs.rmSync(workDir, { recursive: true, force: true });
        fs.rmSync(stderrDir, { recursive: true, force: true });
      }
    },
    catch: (error) =>
      error instanceof CodexTriggerError
        ? error
        : new CodexTriggerError({
            message: error instanceof Error ? error.message : String(error),
          }),
  });
});

export function formatCodexTriggerRow(row: CodexTriggerRow): string {
  const kind = row.should_trigger ? "should" : "not   ";
  return `${String(row.hits)}/${String(row.runs)}  ${kind}  ${row.target}: ${row.query.slice(0, 70)}`;
}

export const measureCodexTriggers = Effect.fn("measureCodexTriggers")(
  function* (options: MeasureCodexTriggersOptions) {
    const runs = options.runs ?? 2;
    const workers = options.workers ?? 4;
    const rawJson: unknown = yield* Effect.try({
      try: (): unknown =>
        decodeJson(fs.readFileSync(options.queriesPath, "utf-8")),
      catch: (error) =>
        new CodexTriggerError({
          message: `Cannot read queries ${options.queriesPath}: ${error instanceof Error ? error.message : String(error)}`,
        }),
    });
    const queries = yield* Schema.decodeUnknownEffect(TriggerQueryListSchema, {
      onExcessProperty: "error",
    })(rawJson).pipe(
      Effect.mapError(
        (error) =>
          new CodexTriggerError({
            message: `Invalid queries JSON: ${String(error)}`,
          }),
      ),
    );

    const jobs: Array<TriggerQuery> = [];
    for (const entry of queries) {
      for (let i = 0; i < runs; i += 1) {
        jobs.push(entry);
      }
    }

    const runner = options.runOne ?? runCodexTriggerOnce;
    const hits = yield* Effect.forEach(
      jobs,
      (entry) => runner(entry, options),
      {
        concurrency: workers,
      },
    );

    const rows: Array<CodexTriggerRow> = queries.map((entry, index) => {
      const slice = hits.slice(index * runs, (index + 1) * runs);
      const count = slice.reduce((acc, hit) => acc + (hit ? 1 : 0), 0);
      return {
        ...entry,
        hits: count,
        runs,
      };
    });

    yield* Effect.try({
      try: () => {
        fs.writeFileSync(
          options.outPath,
          JSON.stringify(rows, null, 1),
          "utf-8",
        );
      },
      catch: (error) =>
        new CodexTriggerError({
          message: `Cannot write output ${options.outPath}: ${error instanceof Error ? error.message : String(error)}`,
        }),
    });

    return rows;
  },
);

export interface CodexTriggersCliArgs {
  readonly queriesPath: string;
  readonly outPath: string;
  readonly runs: number;
  readonly workers: number;
}

export function parseCodexTriggersArgs(
  argv: ReadonlyArray<string>,
): CodexTriggersCliArgs | { readonly error: string } {
  const positionals: Array<string> = [];
  let runs = 2;
  let workers = 4;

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
    } else if (arg === "--workers") {
      const raw = argv[i + 1];
      if (
        raw === undefined ||
        !/^\d+$/u.test(raw) ||
        Number.parseInt(raw, 10) < 1
      ) {
        return { error: "--workers requires a positive integer" };
      }
      workers = Number.parseInt(raw, 10);
      i += 1;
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
    return {
      error:
        "usage: codex-triggers QUERIES.json OUT.json [--runs N] [--workers N]",
    };
  }
  return {
    queriesPath,
    outPath,
    runs,
    workers,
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
  const result = yield* Effect.result(
    measureCodexTriggers({
      ...extraOptions,
      queriesPath: parsed.queriesPath,
      outPath: parsed.outPath,
      runs: parsed.runs,
      workers: parsed.workers,
    }),
  );
  if (Result.isFailure(result)) {
    io.stderr(`${result.failure.message}\n`);
    return 1;
  }
  for (const row of result.success) {
    io.stdout(`${formatCodexTriggerRow(row)}\n`);
  }
  return 0;
});

if (import.meta.main) {
  const code = await Effect.runPromise(
    runCodexTriggersCli(process.argv.slice(2)),
  );
  process.exit(code);
}
