import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { isPlainRecord } from "@dotfiles/core";
import { decodeJson } from "@dotfiles/platform";
import { Effect, Option, Result, Schema, Stream } from "effect";
import type { TriggerQuery } from "./codex-triggers.ts";
import { TriggerQueryListSchema } from "./codex-triggers.ts";
import type { CliIo } from "./stream-lines.ts";
import {
  childLines,
  cleanEnvRecord,
  defaultCliIo,
  endsWithin,
  parseEvent,
  resolveClaudeCli,
  runTool,
  startChild,
  stopChild,
  stringifyUnknown,
  tempFolder,
} from "./stream-lines.ts";

export const SKILL_TRIGGER_MAX_TOOLS = 5;
export const SKILL_TRIGGER_TIMEOUT_MS = 180_000;
const DEFAULT_EXITED_WAIT_MS = 1_000;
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
  readonly exitedWaitMs?: number | undefined;
  readonly terminateWaitMs?: number | undefined;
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

/** What a session has shown so far, one line of its output at a time. */
class SessionLog {
  readonly tools: Array<string> = [];
  readonly skills: Array<string> = [];
  answered = false;
  retry: Readonly<Record<string, unknown>> | undefined;
  result: Readonly<Record<string, unknown>> | undefined;
  private currentTool: string | undefined;
  private partialJson = "";

  add(line: string): void {
    const event = parseEvent(line);
    if (event["type"] === "result") {
      this.result = event;
    } else if (event["type"] === "system" && event["subtype"] === "api_retry") {
      this.retry = event;
    } else if (event["type"] === "stream_event") {
      this.answered = true;
      if (isPlainRecord(event["event"])) {
        this.addBlock(event["event"]);
      }
    }
  }

  private addBlock(event: Readonly<Record<string, unknown>>): void {
    const { type, content_block: block, delta } = event;
    if (type === "content_block_start") {
      if (isPlainRecord(block) && block["type"] === "tool_use") {
        this.currentTool =
          typeof block["name"] === "string" ? block["name"] : "";
        this.partialJson = "";
        this.tools.push(this.currentTool);
      }
    } else if (type === "content_block_delta") {
      if (isPlainRecord(delta) && typeof delta["partial_json"] === "string") {
        this.partialJson += delta["partial_json"];
      }
    } else if (type === "content_block_stop") {
      if (this.currentTool === "Skill") {
        this.skills.push(loadedSkill(this.partialJson));
      }
      this.currentTool = undefined;
    }
  }
}

function loadedSkill(json: string): string {
  try {
    const input: unknown = decodeJson(json);
    return isPlainRecord(input) && typeof input["skill"] === "string"
      ? input["skill"]
      : "";
  } catch {
    return json.slice(0, 80);
  }
}

function failureReason(
  result: Readonly<Record<string, unknown>>,
  stderr: string,
): string {
  const { result: text, errors, subtype } = result;
  return (
    (typeof text === "string" ? text : "") ||
    (Array.isArray(errors)
      ? errors.map((item) => stringifyUnknown(item)).join("; ")
      : "") ||
    stderr ||
    (typeof subtype === "string" ? subtype : "")
  );
}

function lastRetry(retry: Readonly<Record<string, unknown>>): string {
  const status = retry["error_status"] ?? undefined;
  const cause =
    status === undefined
      ? "a connection error"
      : `status ${stringifyUnknown(status)}`;
  return ` Its last retry followed ${cause}: ${stringifyUnknown(retry["error"])}.`;
}

/**
 * Run `claude -p` once for a single prompt in `folder`, streaming tool calls and
 * Skill invocations up to the tool or time budget.
 */
export const runSkillTriggerOnce = Effect.fn("runSkillTriggerOnce")(
  function* (
    query: string,
    folder: string,
    options: SkillTriggerRunOptions = {},
  ) {
    const baseEnv = options.env ?? process.env;
    const cli =
      resolveClaudeCli(options.claudeCli, baseEnv, options.homeDir) ?? "claude";
    const maxTools = options.maxTools ?? SKILL_TRIGGER_MAX_TOOLS;
    const timeoutMs = options.timeoutMs ?? SKILL_TRIGGER_TIMEOUT_MS;
    const terminateWaitMs =
      options.terminateWaitMs ?? DEFAULT_TERMINATE_WAIT_MS;
    const stderrPath = path.join(
      yield* tempFolder("skill-trigger-err-"),
      "stderr.log",
    );
    const log = new SessionLog();

    const { timedOut, proc } = yield* Effect.gen(function* () {
      const proc = yield* startChild(
        [
          cli,
          "-p",
          query,
          "--model",
          options.model ?? "opus",
          "--permission-mode",
          options.permissionMode ?? "bypassPermissions",
          "--disallowedTools",
          "Bash,Edit,Write,NotebookEdit",
          "--no-session-persistence",
          "--max-turns",
          "6",
          "--output-format",
          "stream-json",
          "--verbose",
          "--include-partial-messages",
        ],
        {
          cwd: folder,
          env: cleanEnvRecord(baseEnv, (key) => key !== "CLAUDECODE"),
          stdin: "ignore",
          stderrPath,
          // SIGTERM lets Claude remove its plugin-cache lease markers; SIGKILL leaves them behind.
          stop: (child) => stopChild(child, terminateWaitMs),
        },
      );
      // A program that the session started can hold its output open after the session itself has ended.
      const exitedWaitMs = options.exitedWaitMs ?? DEFAULT_EXITED_WAIT_MS;
      const ended = Effect.promise(() => proc.exited).pipe(
        Effect.andThen(Effect.sleep(exitedWaitMs)),
      );
      const unsettled = () =>
        log.result === undefined && log.tools.length < maxTools;
      const read = yield* childLines(proc).pipe(
        Stream.interruptWhen(ended),
        Stream.runForEachWhile((line) =>
          Effect.sync(() => {
            log.add(line);
            return unsettled();
          }),
        ),
        Effect.timeoutOption(timeoutMs),
      );
      if (Option.isSome(read) && unsettled()) {
        // Let the session end by itself, so that its own status is reported and not the stop's.
        yield* endsWithin(proc, exitedWaitMs);
      }
      return { timedOut: Option.isNone(read), proc };
    }).pipe(Effect.scoped);

    const { tools, skills, result, retry } = log;
    if (result !== undefined && result["is_error"] !== true) {
      const text = stringifyUnknown(result["result"]).slice(0, 160);
      return { tools, skills, end: "result", text } as const;
    }
    if (
      result === undefined &&
      (tools.length >= maxTools || (timedOut && log.answered))
    ) {
      return { tools, skills, end: "limit" } as const;
    }
    const stderr = fs.readFileSync(stderrPath, "utf-8").trim();
    const session = formatPyRepr(query);
    if (result !== undefined) {
      return yield* new SessionFailedError({
        message: `The session for ${session} failed: ${failureReason(result, stderr)}`,
      });
    }
    return yield* new SessionFailedError({
      message: timedOut
        ? `The session for ${session} had no answer from the model within ${String(Math.round(timeoutMs / 1000))} seconds.${retry === undefined ? "" : lastRetry(retry)}${stderr === "" ? "" : ` ${stderr}`}`
        : `claude exited with status ${String(proc.exitCode)} on ${session} before its result: ${stderr}`,
    });
  },
  Effect.scoped,
  Effect.catchTag("ChildError", ({ message }) =>
    Effect.fail(new SessionFailedError({ message })),
  ),
);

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
    const results = yield* tempFolder("skill-triggers-").pipe(
      Effect.flatMap((folder) =>
        Effect.forEach(
          jobs,
          (job) =>
            runner(job.item.query, folder, {
              ...options,
              permissionMode,
              model,
            }).pipe(Effect.map((result) => ({ job, result }))),
          { concurrency: workers },
        ),
      ),
      Effect.scoped,
      Effect.catchTag("ChildError", ({ message }) =>
        Effect.fail(new SessionFailedError({ message })),
      ),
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
  await runTool(runSkillTriggersCli(process.argv.slice(2)));
}
