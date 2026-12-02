import * as fs from "node:fs";
import * as path from "node:path";
import { LockHeldError, ProcessLock, processRunning } from "@dotfiles/platform";
import { Effect, Option, Schedule, Schema } from "effect";
import { osErrorText, whileHeld } from "./portable.ts";

const RETAINED_RUNS = 50;

export const PullRunId = Schema.String.check(
  Schema.isPattern(/^[A-Za-z0-9][A-Za-z0-9_-]{0,95}$/u),
  Schema.isPattern(/^(?!(?:con|prn|aux|nul|com\d|lpt\d)$)/iu),
).pipe(Schema.brand("PullRunId"));
export type PullRunId = typeof PullRunId.Type;
export const isPullRunId = Schema.is(PullRunId);

export const PullAttention = Schema.Struct({
  step: Schema.String,
  kind: Schema.String,
  detail: Schema.String,
  entry: Schema.optional(Schema.String),
  host: Schema.optional(Schema.String),
});
export type PullAttention = typeof PullAttention.Type;

export const RunCount = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));
const runFields = {
  runId: PullRunId,
  pid: Schema.Int.check(Schema.isGreaterThan(0)),
  procStart: Schema.NullOr(Schema.String),
  startedAt: Schema.String,
  public: Schema.NullOr(Schema.String),
  private: Schema.NullOr(Schema.String),
  logPath: Schema.optional(Schema.String),
};

const RunningPull = Schema.Struct({
  ...runFields,
  status: Schema.Literal("running"),
});
export type RunningPull = typeof RunningPull.Type;

const FinishedPull = Schema.Struct({
  ...runFields,
  status: Schema.Literals(["done", "changes_remain", "stopped", "failed"]),
  exitCode: RunCount,
  finishedAt: Schema.String,
  stage: Schema.Literals(["fetch", "sync", "tools", "complete"]),
  configApplied: Schema.Boolean,
  toolsInstalled: Schema.Boolean,
  managedChanges: Schema.NullOr(RunCount),
  blockingIssues: Schema.NullOr(RunCount),
  summary: Schema.String,
  attention: Schema.Array(PullAttention),
});
export type FinishedPull = typeof FinishedPull.Type;

export const PullRunReceipt = Schema.Union([RunningPull, FinishedPull]);
export type PullRunReceipt = typeof PullRunReceipt.Type;

const readRunning = Schema.decodeUnknownOption(
  Schema.fromJsonString(RunningPull),
  {
    onExcessProperty: "error",
  },
);

export class PullRunReceiptError extends Schema.TaggedError<
  PullRunReceiptError,
  { readonly brand: unique symbol }
>()("PullRunReceiptError", {
  message: Schema.String,
}) {}

function pruneBeforeStarting(directory: string): void {
  const receipts = fs
    .readdirSync(directory, { withFileTypes: true })
    .filter(
      (entry) =>
        entry.isFile() &&
        entry.name.endsWith(".json") &&
        isPullRunId(entry.name.slice(0, -5)),
    )
    .map((entry) => {
      const file = path.join(directory, entry.name);
      return { file, mtime: fs.statSync(file).mtimeMs };
    })
    .sort((a, b) => a.mtime - b.mtime);
  let excess = receipts.length - RETAINED_RUNS + 1;
  for (const { file } of receipts) {
    if (excess <= 0) {
      break;
    }
    const running = readRunning(fs.readFileSync(file, "utf8"));
    if (
      Option.isSome(running) &&
      processRunning(running.value.pid, running.value.procStart)
    ) {
      continue;
    }
    fs.unlinkSync(file);
    excess -= 1;
  }
}

export const writePullRun = Effect.fnUntraced(function* (
  state: string,
  receipt: PullRunReceipt,
  mode: "start" | "replace",
) {
  const lock = yield* ProcessLock;
  const directory = path.join(state, "pull-runs");
  const target = path.join(directory, `${receipt.runId}.json`);
  const temporary = path.join(directory, ".receipt.tmp");
  // This lock reserves IDs and keeps pruning and the staging file independent of the longer machine pull lock.
  yield* lock
    .withLock(
      path.join(state, "pull-runs.lock"),
      Effect.try({
        try: () => {
          fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
          if (mode === "start") {
            if (fs.lstatSync(target, { throwIfNoEntry: false }) !== undefined) {
              throw new Error(
                `pull run ${receipt.runId} already has a receipt; use a new --run-id to start another pull`,
              );
            }
            pruneBeforeStarting(directory);
          }
          fs.rmSync(temporary, { force: true });
          try {
            fs.writeFileSync(
              temporary,
              `${JSON.stringify(receipt, null, 2)}\n`,
              {
                flag: "wx",
                mode: 0o600,
              },
            );
            whileHeld(() => fs.renameSync(temporary, target));
          } finally {
            fs.rmSync(temporary, { force: true });
          }
        },
        catch: (error) =>
          new PullRunReceiptError({
            message: `${target}: ${osErrorText(error)}`,
          }),
      }),
    )
    .pipe(
      Effect.retry({
        schedule: Schedule.spaced("50 millis"),
        times: 120,
        while: (error) => error instanceof LockHeldError,
      }),
    );
});
