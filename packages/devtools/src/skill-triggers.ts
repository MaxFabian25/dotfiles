import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { isPlainRecord } from "@dotfiles/core";
import { decodeJson } from "@dotfiles/platform";
import { Effect, Result, Schema } from "effect";
import type { TriggerQuery } from "./codex-triggers.ts";
import { TriggerQueryListSchema } from "./codex-triggers.ts";
import type { CliIo } from "./stream-lines.ts";
import {
  AsyncLineReader,
  cleanEnvRecord,
  defaultCliIo,
  raceTimeout,
  resolveClaudeCli,
  stringifyUnknown,
  wrapWindowsCmd,
} from "./stream-lines.ts";

export const SKILL_TRIGGER_MAX_TOOLS = 5;
export const SKILL_TRIGGER_TIMEOUT_MS = 180_000;
const DEFAULT_POLL_MS = 1_000;
const DEFAULT_TERMINATE_WAIT_MS = 20_000;

export class SessionFailedError extends Schema.TaggedError<
  SessionFailedError,
  { readonly brand: unique symbol }
>()("SessionFailedError", {
  message: Schema.String,
}) {}

export interface SkillTriggerRunResult {
  readonly tools: ReadonlyArray<string>;
  readonly skills: ReadonlyArray<string>;
  readonly end: "result" | "limit";
  readonly text?: string | undefined;
}

export interface SkillTriggerRow {
  readonly target: string;
  readonly query: string;
  readonly should_trigger: boolean;
  readonly run: number;
  readonly model: string;
  readonly tools: ReadonlyArray<string>;
  readonly skills: ReadonlyArray<string>;
  readonly end: "result" | "limit";
  readonly text?: string | undefined;
  readonly triggered: boolean;
}

export interface SkillTriggerSummary {
  readonly pos_hit: number;
  readonly pos_n: number;
  readonly neg_hit: number;
  readonly neg_n: number;
}

export interface SkillTriggerMeasurement {
  readonly model: string;
  readonly rows: ReadonlyArray<SkillTriggerRow>;
  readonly summary: Readonly<Record<string, SkillTriggerSummary>>;
}

export interface SkillTriggerRunOptions {
  readonly permissionMode?: string | undefined;
  readonly model?: string | undefined;
  readonly claudeCli?: string | undefined;
  readonly env?: Readonly<Record<string, string | undefined>> | undefined;
  readonly homeDir?: string | undefined;
  readonly maxTools?: number | undefined;
  readonly timeoutMs?: number | undefined;
  readonly pollMs?: number | undefined;
  readonly terminateWaitMs?: number | undefined;
  readonly nowMs?: (() => number) | undefined;
}

export interface MeasureSkillTriggersOptions extends SkillTriggerRunOptions {
  readonly queriesPath: string;
  readonly outPath: string;
  readonly runs?: number | undefined;
  readonly workers?: number | undefined;
  readonly runOne?:
    | ((
        query: string,
        folder: string,
        options: SkillTriggerRunOptions,
      ) => Effect.Effect<SkillTriggerRunResult, SessionFailedError>)
    | undefined;
}

/**
 * Read the model new Claude Code sessions start on from `~/.claude/settings.json`,
 * defaulting to `"opus"` when absent or invalid.
 */
export function readSessionModel(homeDir: string = os.homedir()): string {
  try {
    const raw = fs.readFileSync(
      path.join(homeDir, ".claude", "settings.json"),
      "utf-8",
    );
    const parsed: unknown = decodeJson(raw);
    if (isPlainRecord(parsed)) {
      const model = parsed["model"];
      if (typeof model === "string" && model.length > 0) {
        return model;
      }
    }
  } catch {
    // fall through to default
  }
  return "opus";
}

/**
 * Return true when any loaded skill name equals `target` or ends with `:<target>`.
 */
export function matchesSkillTarget(
  target: string,
  skills: ReadonlyArray<string>,
): boolean {
  const suffix = `:${target}`;
  return skills.some((skill) => skill === target || skill.endsWith(suffix));
}

function formatPyRepr(value: string): string {
  const escaped = value.replaceAll("\\", "\\\\").replaceAll("'", "\\'");
  return `'${escaped}'`;
}

/**
 * Run `claude -p` once for a single prompt in `folder`, streaming tool calls and
 * Skill invocations up to the tool or time budget.
 */
export const runSkillTriggerOnce = Effect.fn("runSkillTriggerOnce")(function* (
  query: string,
  folder: string,
  options: SkillTriggerRunOptions = {},
) {
  const permissionMode = options.permissionMode ?? "bypassPermissions";
  const model = options.model ?? "opus";
  const baseEnv = options.env ?? process.env;
  const env = cleanEnvRecord(baseEnv, (key) => key !== "CLAUDECODE");
  const cli =
    resolveClaudeCli(options.claudeCli, baseEnv, options.homeDir) ?? "claude";
  const maxTools = options.maxTools ?? SKILL_TRIGGER_MAX_TOOLS;
  const timeoutMs = options.timeoutMs ?? SKILL_TRIGGER_TIMEOUT_MS;
  const pollMs = options.pollMs ?? DEFAULT_POLL_MS;
  const terminateWaitMs = options.terminateWaitMs ?? DEFAULT_TERMINATE_WAIT_MS;
  const nowMs = options.nowMs ?? (() => performance.now());

  return yield* Effect.tryPromise({
    try: async (signal): Promise<SkillTriggerRunResult> => {
      const stderrDir = fs.mkdtempSync(
        path.join(os.tmpdir(), "skill-trigger-err-"),
      );
      const stderrPath = path.join(stderrDir, "stderr.log");
      fs.writeFileSync(stderrPath, "");

      try {
        const rawCommand = [
          cli,
          "-p",
          query,
          "--model",
          model,
          "--permission-mode",
          permissionMode,
          "--disallowedTools",
          "Bash,Edit,Write,NotebookEdit",
          "--no-session-persistence",
          "--max-turns",
          "6",
          "--output-format",
          "stream-json",
          "--verbose",
          "--include-partial-messages",
        ];
        const { command, isWindowsCmd } = wrapWindowsCmd(rawCommand, env);
        const proc = Bun.spawn(command, {
          cwd: folder,
          env,
          stdin: "ignore",
          stdout: "pipe",
          stderr: Bun.file(stderrPath),
          ...(isWindowsCmd ? { windowsVerbatimArguments: true } : {}),
        });

        const onAbort = (): void => {
          try {
            proc.kill("SIGTERM");
          } catch {
            // already exited
          }
        };
        signal.addEventListener("abort", onAbort, { once: true });

        const lineReader = new AsyncLineReader(proc.stdout);
        const tools: Array<string> = [];
        const skills: Array<string> = [];
        let currentTool: string | null = null;
        let partialJson = "";
        let failed: Record<string, unknown> | null = null;
        let answered = false;
        let retry: Record<string, unknown> | null = null;
        let unanswered = false;
        let brokeOut = false;

        const startMs = nowMs();

        try {
          while (nowMs() - startMs < timeoutMs && tools.length < maxTools) {
            const next = await lineReader.nextLine(pollMs);
            if (next.kind === "timeout") {
              if (proc.exitCode !== null) {
                brokeOut = true;
                break;
              }
              continue;
            }
            if (next.kind === "eof") {
              brokeOut = true;
              break;
            }
            let event: unknown;
            try {
              event = decodeJson(next.value);
            } catch {
              continue;
            }
            if (!isPlainRecord(event)) {
              continue;
            }
            if (event["type"] === "result") {
              if (event["is_error"] === true) {
                failed = event;
                brokeOut = true;
                break;
              }
              const text = stringifyUnknown(event["result"]).slice(0, 160);
              return { tools, skills, end: "result", text };
            }
            if (
              event["type"] === "system" &&
              event["subtype"] === "api_retry"
            ) {
              retry = event;
            }
            if (event["type"] !== "stream_event") {
              continue;
            }
            answered = true;
            const inner = event["event"];
            if (!isPlainRecord(inner)) {
              continue;
            }
            const kind = inner["type"];
            const contentBlock = inner["content_block"];
            if (
              kind === "content_block_start" &&
              isPlainRecord(contentBlock) &&
              contentBlock["type"] === "tool_use"
            ) {
              currentTool =
                typeof contentBlock["name"] === "string"
                  ? contentBlock["name"]
                  : "";
              partialJson = "";
              tools.push(currentTool);
            } else if (kind === "content_block_delta" && currentTool !== null) {
              const delta = inner["delta"];
              if (
                isPlainRecord(delta) &&
                typeof delta["partial_json"] === "string"
              ) {
                partialJson += delta["partial_json"];
              }
            } else if (kind === "content_block_stop" && currentTool !== null) {
              if (currentTool === "Skill") {
                try {
                  const decoded: unknown = decodeJson(partialJson);
                  const skillName =
                    isPlainRecord(decoded) &&
                    typeof decoded["skill"] === "string"
                      ? decoded["skill"]
                      : "";
                  skills.push(skillName);
                } catch {
                  skills.push(partialJson.slice(0, 80));
                }
              }
              currentTool = null;
            }
          }

          if (!brokeOut) {
            if (answered) {
              return { tools, skills, end: "limit" };
            }
            unanswered = true;
          }
        } finally {
          signal.removeEventListener("abort", onAbort);
          // SIGTERM lets Claude remove its plugin-cache lease markers; SIGKILL leaves them behind.
          if (proc.exitCode === null) {
            onAbort();
            const waited = await raceTimeout(proc.exited, terminateWaitMs);
            if (waited.timedOut) {
              try {
                proc.kill("SIGKILL");
              } catch {
                // already exited
              }
              await proc.exited;
            }
          }
          await lineReader.close();
        }

        const stderrText = fs.existsSync(stderrPath)
          ? new TextDecoder("utf-8").decode(fs.readFileSync(stderrPath)).trim()
          : "";

        const queryRepr = formatPyRepr(query);
        if (failed !== null) {
          const resultField = failed["result"];
          const errorsField = failed["errors"];
          const joinedErrors = Array.isArray(errorsField)
            ? errorsField.map((item) => stringifyUnknown(item)).join("; ")
            : "";
          const subtypeField = failed["subtype"];
          const reason =
            (typeof resultField === "string" && resultField.length > 0
              ? resultField
              : "") ||
            joinedErrors ||
            stderrText ||
            (typeof subtypeField === "string" ? subtypeField : "");
          throw new SessionFailedError({
            message: `The session for ${queryRepr} failed: ${reason}`,
          });
        }

        if (unanswered) {
          let last = "";
          if (retry !== null) {
            const status = retry["error_status"];
            const cause =
              status === null || status === undefined
                ? "a connection error"
                : `status ${stringifyUnknown(status)}`;
            last = ` Its last retry followed ${cause}: ${stringifyUnknown(retry["error"])}.`;
          }
          const timeoutSeconds = Math.round(timeoutMs / 1000);
          throw new SessionFailedError({
            message:
              `The session for ${queryRepr} had no answer from the model within ${String(timeoutSeconds)} seconds.` +
              last +
              (stderrText.length > 0 ? ` ${stderrText}` : ""),
          });
        }

        throw new SessionFailedError({
          message: `claude exited with status ${String(proc.exitCode)} on ${queryRepr} before its result: ${stderrText}`,
        });
      } finally {
        fs.rmSync(stderrDir, { recursive: true, force: true });
      }
    },
    catch: (error) =>
      error instanceof SessionFailedError
        ? error
        : new SessionFailedError({
            message: error instanceof Error ? error.message : String(error),
          }),
  });
});

export function formatSkillTriggerSummary(
  measurement: SkillTriggerMeasurement,
): ReadonlyArray<string> {
  const lines = [`model: ${measurement.model}`];
  for (const [target, counts] of Object.entries(measurement.summary)) {
    lines.push(
      `${target}: should-trigger ${String(counts.pos_hit)}/${String(counts.pos_n)}, near-miss false triggers ${String(counts.neg_hit)}/${String(counts.neg_n)}`,
    );
  }
  return lines;
}

export const measureSkillTriggers = Effect.fn("measureSkillTriggers")(
  function* (options: MeasureSkillTriggersOptions) {
    const runs = options.runs ?? 2;
    const workers = options.workers ?? 6;
    const permissionMode = options.permissionMode ?? "bypassPermissions";
    const model = options.model ?? readSessionModel(options.homeDir);

    const rawJson: unknown = yield* Effect.try({
      try: (): unknown =>
        decodeJson(fs.readFileSync(options.queriesPath, "utf-8")),
      catch: (error) =>
        new SessionFailedError({
          message: `Cannot read queries ${options.queriesPath}: ${error instanceof Error ? error.message : String(error)}`,
        }),
    });
    const items: ReadonlyArray<TriggerQuery> =
      yield* Schema.decodeUnknownEffect(TriggerQueryListSchema, {
        onExcessProperty: "error",
      })(rawJson).pipe(
        Effect.mapError(
          (error) =>
            new SessionFailedError({
              message: `Invalid queries JSON: ${String(error)}`,
            }),
        ),
      );

    const jobs: Array<{ readonly item: TriggerQuery; readonly run: number }> =
      [];
    for (const item of items) {
      for (let run = 0; run < runs; run += 1) {
        jobs.push({ item, run });
      }
    }

    const runner = options.runOne ?? runSkillTriggerOnce;
    const tempFolder = fs.mkdtempSync(
      path.join(os.tmpdir(), "skill-triggers-"),
    );

    const results = yield* Effect.ensuring(
      Effect.forEach(
        jobs,
        (job) =>
          runner(job.item.query, tempFolder, {
            ...options,
            permissionMode,
            model,
          }).pipe(Effect.map((result) => ({ job, result }))),
        { concurrency: workers },
      ),
      Effect.sync(() => {
        fs.rmSync(tempFolder, { recursive: true, force: true });
      }),
    );

    const rows: Array<SkillTriggerRow> = results.map(({ job, result }) => ({
      ...job.item,
      run: job.run,
      model,
      ...result,
      triggered: matchesSkillTarget(job.item.target, result.skills),
    }));

    yield* Effect.try({
      try: () => {
        fs.writeFileSync(
          options.outPath,
          JSON.stringify(rows, null, 1),
          "utf-8",
        );
      },
      catch: (error) =>
        new SessionFailedError({
          message: `Cannot write output ${options.outPath}: ${error instanceof Error ? error.message : String(error)}`,
        }),
    });

    const summary: Record<
      string,
      { pos_hit: number; pos_n: number; neg_hit: number; neg_n: number }
    > = {};
    for (const row of rows) {
      const counts = (summary[row.target] ??= {
        pos_hit: 0,
        pos_n: 0,
        neg_hit: 0,
        neg_n: 0,
      });
      if (row.should_trigger) {
        counts.pos_n += 1;
        counts.pos_hit += row.triggered ? 1 : 0;
      } else {
        counts.neg_n += 1;
        counts.neg_hit += row.triggered ? 1 : 0;
      }
    }

    return { model, rows, summary } satisfies SkillTriggerMeasurement;
  },
);

export interface SkillTriggersCliArgs {
  readonly queriesPath: string;
  readonly outPath: string;
  readonly runs: number;
  readonly workers: number;
  readonly permissionMode: string;
  readonly model: string | undefined;
}

export function parseSkillTriggersArgs(
  argv: ReadonlyArray<string>,
): SkillTriggersCliArgs | { readonly error: string } {
  const positionals: Array<string> = [];
  let runs = 2;
  let workers = 6;
  let permissionMode = "bypassPermissions";
  let model: string | undefined;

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
    } else if (arg === "--permission-mode") {
      const raw = argv[i + 1];
      if (raw === undefined) {
        return { error: "--permission-mode requires a value" };
      }
      permissionMode = raw;
      i += 1;
    } else if (arg === "--model") {
      const raw = argv[i + 1];
      if (raw === undefined) {
        return { error: "--model requires a value" };
      }
      model = raw;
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
        "usage: skill-triggers QUERIES.json OUT.json [--runs N] [--workers N] [--permission-mode MODE] [--model MODEL]",
    };
  }
  return {
    queriesPath,
    outPath,
    runs,
    workers,
    permissionMode,
    model,
  };
}

export const runSkillTriggersCli = Effect.fn("runSkillTriggersCli")(function* (
  argv: ReadonlyArray<string>,
  io: CliIo = defaultCliIo,
  extraOptions: SkillTriggerRunOptions = {},
) {
  const parsed = parseSkillTriggersArgs(argv);
  if ("error" in parsed) {
    io.stderr(`${parsed.error}\n`);
    return 2;
  }
  const result = yield* Effect.result(
    measureSkillTriggers({
      ...extraOptions,
      queriesPath: parsed.queriesPath,
      outPath: parsed.outPath,
      runs: parsed.runs,
      workers: parsed.workers,
      permissionMode: parsed.permissionMode,
      model: parsed.model ?? extraOptions.model,
    }),
  );
  if (Result.isFailure(result)) {
    io.stderr(
      `${result.failure.message}\nThe measurement stopped, so ${parsed.outPath} was not written.\n`,
    );
    return 1;
  }
  for (const line of formatSkillTriggerSummary(result.success)) {
    io.stdout(`${line}\n`);
  }
  return 0;
});

if (import.meta.main) {
  const code = await Effect.runPromise(
    runSkillTriggersCli(process.argv.slice(2)),
  );
  process.exit(code);
}
