import * as fs from "node:fs";
import * as path from "node:path";
import {
  LockHeldError,
  ProcessLock,
  writeAtomicFileSync,
} from "@dotfiles/platform";
import { Effect, Schedule, Schema } from "effect";
import { errorCodeOf, osErrorText, whileHeld } from "./portable.ts";
import { RunCount } from "./pull-runs.ts";
import type { SyncPhaseTimings } from "./pull/sync-step.ts";

export const MAX_PULL_HISTORY = 10_000;

export const PullPhases = Schema.Struct({
  lockMs: Schema.optional(RunCount),
  fetchMs: Schema.optional(RunCount),
  cleanMs: Schema.optional(RunCount),
  prepareMs: Schema.optional(RunCount),
  syncMs: Schema.optional(RunCount),
  planMs: Schema.optional(RunCount),
  hostReadsMs: Schema.optional(Schema.Record(Schema.String, RunCount)),
  profileHooksMs: Schema.optional(RunCount),
  recheckMs: Schema.optional(RunCount),
  syncPrepareMs: Schema.optional(RunCount),
  applyMs: Schema.optional(RunCount),
  verifyMs: Schema.optional(RunCount),
  verifyHostReadsMs: Schema.optional(Schema.Record(Schema.String, RunCount)),
  verifyProfileHooksMs: Schema.optional(RunCount),
  postSyncMs: Schema.optional(RunCount),
  toolsMs: Schema.optional(RunCount),
  finalizeMs: Schema.optional(RunCount),
  installedCheckMs: Schema.optional(RunCount),
});
export type PullPhases = typeof PullPhases.Type;

/** The parts of `syncMs`. The pull has a `prepareMs` of its own, so the sync's gets another name. */
export const syncPhases = ({
  prepareMs,
  ...timings
}: SyncPhaseTimings): PullPhases => ({
  ...timings,
  syncPrepareMs: prepareMs,
});

export const PullHistoryRecord = Schema.Struct({
  start: Schema.String,
  end: Schema.String,
  installed: Schema.Boolean,
  public: Schema.optionalKey(Schema.String),
  private: Schema.optionalKey(Schema.String),
  status: Schema.Literals(["done", "changes_remain", "stopped", "failed"]),
  exitCode: RunCount,
  phases: PullPhases,
});
export type PullHistoryRecord = typeof PullHistoryRecord.Type;

export class PullHistoryError extends Schema.TaggedError<
  PullHistoryError,
  { readonly brand: unique symbol }
>()("PullHistoryError", {
  message: Schema.String,
}) {}

export const appendPullHistory = Effect.fnUntraced(function* (
  state: string,
  record: PullHistoryRecord,
  options?: { readonly maxRecords?: number | undefined },
) {
  const lock = yield* ProcessLock;
  const target = path.join(state, "pulls.jsonl");
  const maxRecords = options?.maxRecords ?? MAX_PULL_HISTORY;
  // With NaN or Infinity, `slice` would keep every line.
  const limit = Number.isFinite(maxRecords)
    ? Math.max(1, Math.floor(maxRecords))
    : MAX_PULL_HISTORY;
  yield* lock
    .withLock(
      path.join(state, "pulls.lock"),
      Effect.try({
        try: () => {
          fs.mkdirSync(state, { recursive: true, mode: 0o700 });
          let existing = "";
          try {
            existing = fs.readFileSync(target, "utf8");
          } catch (error) {
            if (errorCodeOf(error) !== "ENOENT") {
              throw error;
            }
          }
          const lines = existing
            .split(/\r?\n/u)
            .filter((line) => line.length > 0);
          lines.push(JSON.stringify(record));
          const retained = lines.slice(-limit);
          writeAtomicFileSync(target, `${retained.join("\n")}\n`, {
            mode: 0o600,
            runRename: (publish) => whileHeld(publish),
          });
        },
        catch: (error) =>
          new PullHistoryError({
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
