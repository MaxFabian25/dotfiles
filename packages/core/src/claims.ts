import * as fs from "node:fs/promises";
import * as path from "node:path";
import { AtomicFs, encodeCanonicalJson, ProcessLock } from "@dotfiles/platform";
import type {
  AtomicFsError,
  CanonicalJsonError,
  ProcessLockError,
} from "@dotfiles/platform";
import { Clock, Duration, Effect, Schema } from "effect";
import { jsonText } from "@dotfiles/platform/json";
import { isGone } from "./host-observation.ts";
import { errorMessage } from "./host-state.ts";

export const CLAIM_NAME_PATTERN = /^[a-z0-9][a-z0-9-]{1,48}$/u;

export const ClaimRecordSchema = Schema.Struct({
  who: Schema.NonEmptyString,
  note: Schema.optional(Schema.String),
  since: Schema.NonEmptyString,
  until: Schema.NonEmptyString,
});
export type ClaimRecord = typeof ClaimRecordSchema.Type;

export class ClaimValidationError extends Schema.TaggedError<
  ClaimValidationError,
  { readonly brand: unique symbol }
>()("ClaimValidationError", {
  message: Schema.String,
}) {}

export class ClaimConflictError extends Schema.TaggedError<
  ClaimConflictError,
  { readonly brand: unique symbol }
>()("ClaimConflictError", {
  claim: Schema.String,
  holder: ClaimRecordSchema,
}) {}

export type ClaimError =
  | ClaimValidationError
  | ClaimConflictError
  | AtomicFsError
  | ProcessLockError
  | CanonicalJsonError;

// A claim with a field this version does not know is still held. Refusing the field would show the claim as free.
const decodeClaimRecord = Schema.decodeEffect(
  Schema.fromJsonString(
    Schema.StructWithRest(ClaimRecordSchema, [
      Schema.Record(Schema.String, Schema.Unknown),
    ]),
  ),
  { onExcessProperty: "error" },
);

function validateClaimName(
  name: string,
): Effect.Effect<string, ClaimValidationError> {
  if (!CLAIM_NAME_PATTERN.test(name)) {
    return Effect.fail(
      new ClaimValidationError({
        message: `Claim name must match ${CLAIM_NAME_PATTERN.source}, got ${jsonText(name)}`,
      }),
    );
  }
  return Effect.succeed(name);
}

function validateHours(
  hours: number,
): Effect.Effect<number, ClaimValidationError> {
  if (!Number.isFinite(hours) || hours <= 0 || hours > 12) {
    return Effect.fail(
      new ClaimValidationError({
        message: `Claim duration hours must be > 0 and <= 12, got ${String(hours)}`,
      }),
    );
  }
  return Effect.succeed(hours);
}

function claimFilePath(claimsDir: string, name: string): string {
  return path.join(claimsDir, `${name}.json`);
}

function claimLockPath(claimsDir: string): string {
  return path.join(claimsDir, ".lock");
}

function formatIsoSeconds(epochMs: number): string {
  return new Date(epochMs).toISOString().replace(/\.\d{3}Z$/u, "Z");
}

function isExpired(record: ClaimRecord, nowMs: number): boolean {
  const untilMs = Date.parse(record.until);
  return !Number.isFinite(untilMs) || untilMs <= nowMs;
}

const readActiveClaim = Effect.fn("readActiveClaim")(function* (
  claimsDir: string,
  name: string,
) {
  const afs = yield* AtomicFs;
  const raw = yield* afs.readBytesOptional(claimFilePath(claimsDir, name));
  if (raw === null) {
    return null;
  }
  const nowMs = yield* Clock.currentTimeMillis;
  const record = yield* decodeClaimRecord(new TextDecoder().decode(raw)).pipe(
    Effect.orElseSucceed(() => null),
  );
  if (record === null || isExpired(record, nowMs)) {
    return null;
  }
  return record;
});

export interface TakeClaimInput {
  readonly claimsDir: string;
  readonly name: string;
  readonly who: string;
  readonly hours?: number | undefined;
  readonly note?: string | undefined;
}

export const takeClaim = Effect.fn("takeClaim")(function* (
  input: TakeClaimInput,
) {
  const name = yield* validateClaimName(input.name);
  const hours = yield* validateHours(input.hours ?? 2);
  if (input.who.length === 0) {
    return yield* new ClaimValidationError({
      message: "Claim owner (--who) must be non-empty",
    });
  }
  const lock = yield* ProcessLock;
  const afs = yield* AtomicFs;
  return yield* lock.withLock(
    claimLockPath(input.claimsDir),
    Effect.gen(function* () {
      const nowMs = yield* Clock.currentTimeMillis;
      const existing = yield* readActiveClaim(input.claimsDir, name);
      if (existing !== null && existing.who !== input.who) {
        return yield* new ClaimConflictError({
          claim: name,
          holder: existing,
        });
      }
      const resolvedNote =
        input.note !== undefined && input.note.length > 0
          ? input.note
          : (existing?.note ?? "");
      const next: ClaimRecord = {
        who: input.who,
        note: resolvedNote,
        since: existing !== null ? existing.since : formatIsoSeconds(nowMs),
        until: formatIsoSeconds(nowMs + Math.round(hours * 3_600_000)),
      };
      const encoded = yield* encodeCanonicalJson(next);
      yield* afs.writeAtomicText(
        claimFilePath(input.claimsDir, name),
        `${encoded}\n`,
      );
      return next;
    }),
  );
});

export const releaseClaim = Effect.fn("releaseClaim")(function* (
  claimsDir: string,
  rawName: string,
  who: string,
) {
  const name = yield* validateClaimName(rawName);
  if (who.length === 0) {
    return yield* new ClaimValidationError({
      message: "Claim owner (--who) must be non-empty",
    });
  }
  const lock = yield* ProcessLock;
  return yield* lock.withLock(
    claimLockPath(claimsDir),
    Effect.gen(function* () {
      const existing = yield* readActiveClaim(claimsDir, name);
      if (existing !== null && existing.who !== who) {
        return yield* new ClaimConflictError({
          claim: name,
          holder: existing,
        });
      }
      yield* Effect.tryPromise({
        // oxlint-disable-next-line anti-slop/require-try-promise-abort-signal -- fs.rm has no AbortSignal parameter
        try: () => fs.rm(claimFilePath(claimsDir, name), { force: true }),
        catch: () => undefined,
      }).pipe(Effect.ignore);
      return existing !== null;
    }),
  );
});

export const listActiveClaims = Effect.fn("listActiveClaims")(function* (
  claimsDir: string,
) {
  const emptyFiles: ReadonlyArray<string> = [];
  const files = yield* Effect.tryPromise({
    // oxlint-disable-next-line anti-slop/require-try-promise-abort-signal -- fs.readdir has no AbortSignal parameter
    try: () => fs.readdir(claimsDir),
    catch: (error) =>
      new ClaimValidationError({
        message: `Unreadable dir: ${claimsDir}: ${errorMessage(error)}`,
      }),
  }).pipe(
    Effect.catch((error) =>
      isGone(claimsDir) ? Effect.succeed(emptyFiles) : Effect.fail(error),
    ),
  );

  const active: Array<{ readonly name: string; readonly record: ClaimRecord }> =
    [];
  for (const file of [...files].sort()) {
    if (!file.endsWith(".json")) {
      continue;
    }
    const name = file.slice(0, -".json".length);
    if (!CLAIM_NAME_PATTERN.test(name)) {
      continue;
    }
    const record = yield* readActiveClaim(claimsDir, name);
    if (record !== null) {
      active.push({ name, record });
    }
  }
  return active;
});

const MAX_WAIT_TIMEOUT_SECONDS = 43_200;

export interface WaitClaimInput {
  readonly claimsDir: string;
  readonly name: string;
  /** Maximum time to wait in seconds (>= 0 and <= 43200). */
  readonly timeoutSeconds: number;
  /** Poll interval in milliseconds (defaults to 1000). */
  readonly pollIntervalMs?: number | undefined;
}

export type WaitClaimResult =
  | { readonly status: "free"; readonly claim: string }
  | {
      readonly status: "timeout";
      readonly claim: string;
      readonly holder: ClaimRecord;
    };

/** Wait once until a claim is free (released or expired) or until timeoutSeconds elapses. Never acquires the claim. */
export const waitClaim = Effect.fn("waitClaim")(function* (
  input: WaitClaimInput,
) {
  const name = yield* validateClaimName(input.name);
  if (
    !Number.isFinite(input.timeoutSeconds) ||
    input.timeoutSeconds < 0 ||
    input.timeoutSeconds > MAX_WAIT_TIMEOUT_SECONDS
  ) {
    return yield* new ClaimValidationError({
      message: `Claim wait timeout must be >= 0 and <= ${String(MAX_WAIT_TIMEOUT_SECONDS)} seconds, got ${String(input.timeoutSeconds)}`,
    });
  }
  const pollIntervalMs = input.pollIntervalMs ?? 1000;
  if (!Number.isFinite(pollIntervalMs) || pollIntervalMs <= 0) {
    return yield* new ClaimValidationError({
      message: `Claim wait pollIntervalMs must be > 0, got ${String(pollIntervalMs)}`,
    });
  }
  const startMs = yield* Clock.currentTimeMillis;
  const deadlineMs = startMs + Math.round(input.timeoutSeconds * 1000);
  while (true) {
    const holder = yield* readActiveClaim(input.claimsDir, name);
    if (holder === null) {
      const free: WaitClaimResult = { status: "free", claim: name };
      return free;
    }
    const nowMs = yield* Clock.currentTimeMillis;
    if (isExpired(holder, nowMs)) {
      const free: WaitClaimResult = { status: "free", claim: name };
      return free;
    }
    if (nowMs >= deadlineMs) {
      const timedOut: WaitClaimResult = {
        status: "timeout",
        claim: name,
        holder,
      };
      return timedOut;
    }
    const remainingMs = deadlineMs - nowMs;
    const untilMs = Date.parse(holder.until);
    const expiryMs =
      Number.isFinite(untilMs) && untilMs > nowMs
        ? untilMs - nowMs
        : pollIntervalMs;
    const sleepMs = Math.max(
      1,
      Math.min(pollIntervalMs, remainingMs, expiryMs),
    );
    yield* Effect.sleep(Duration.millis(sleepMs));
  }
});
