import * as crypto from "node:crypto";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { Context, Effect, Layer, Schedule, Schema } from "effect";

export class AtomicFsError extends Schema.TaggedError<
  AtomicFsError,
  { readonly brand: unique symbol }
>()("AtomicFsError", {
  filePath: Schema.String,
  message: Schema.String,
  retryable: Schema.optional(Schema.Boolean),
}) {}

export class ConcurrentEditError extends Schema.TaggedError<
  ConcurrentEditError,
  { readonly brand: unique symbol }
>()("ConcurrentEditError", {
  filePath: Schema.String,
  expectedSha256: Schema.NullOr(Schema.String),
  actualSha256: Schema.NullOr(Schema.String),
}) {}

function sha256Bytes(bytes: Uint8Array): string {
  const hasher = new Bun.CryptoHasher("sha256");
  hasher.update(bytes);
  return hasher.digest("hex");
}

function isNotFound(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    error.code === "ENOENT"
  );
}

function isRetryableRename(error: unknown): boolean {
  if (typeof error !== "object" || error === null || !("code" in error)) {
    return false;
  }
  return (
    error.code === "EACCES" || error.code === "EPERM" || error.code === "EBUSY"
  );
}

const RENAME_RETRY = Schedule.spaced("100 millis");

const writeTempAndRename = Effect.fn("writeTempAndRename")(function* (
  filePath: string,
  bytes: Uint8Array,
) {
  const dir = path.dirname(filePath);
  const tmpName = `.${path.basename(filePath)}.${crypto.randomBytes(6).toString("hex")}.tmp`;
  const tmpPath = path.join(dir, tmpName);

  yield* Effect.tryPromise({
    // oxlint-disable-next-line anti-slop/require-try-promise-abort-signal -- fs.mkdir has no AbortSignal parameter
    try: () => fs.mkdir(dir, { recursive: true }),
    catch: (error) =>
      new AtomicFsError({
        filePath: dir,
        message: error instanceof Error ? error.message : String(error),
      }),
  });

  yield* Effect.acquireUseRelease(
    Effect.tryPromise({
      try: async (signal) => {
        try {
          await fs.writeFile(tmpPath, bytes, { signal });
          return tmpPath;
        } catch (error) {
          await fs.rm(tmpPath, { force: true }).catch(() => undefined);
          throw error;
        }
      },
      catch: (error) =>
        new AtomicFsError({
          filePath: tmpPath,
          message: error instanceof Error ? error.message : String(error),
        }),
    }),
    (stagedPath) =>
      Effect.tryPromise({
        // oxlint-disable-next-line anti-slop/require-try-promise-abort-signal -- fs.rename has no AbortSignal parameter
        try: () => fs.rename(stagedPath, filePath),
        catch: (error) =>
          new AtomicFsError({
            filePath,
            message: error instanceof Error ? error.message : String(error),
            retryable: isRetryableRename(error),
          }),
      }).pipe(
        Effect.retry({
          schedule: RENAME_RETRY,
          times: 10,
          while: (error) => error.retryable === true,
        }),
      ),
    (stagedPath) =>
      Effect.tryPromise({
        // oxlint-disable-next-line anti-slop/require-try-promise-abort-signal -- fs.rm has no AbortSignal parameter
        try: () => fs.rm(stagedPath, { force: true }),
        catch: () => undefined,
      }).pipe(Effect.ignore),
  );
});

export class AtomicFs extends Context.Service<
  AtomicFs,
  {
    readonly readBytesOptional: (
      filePath: string,
    ) => Effect.Effect<Uint8Array | null, AtomicFsError>;
    readonly writeAtomicBytes: (
      filePath: string,
      bytes: Uint8Array,
    ) => Effect.Effect<string, AtomicFsError>;
    readonly writeAtomicText: (
      filePath: string,
      text: string,
    ) => Effect.Effect<string, AtomicFsError>;
    readonly writeIfUnchanged: (
      filePath: string,
      bytes: Uint8Array,
      expectedSha256: string | null,
      backupDir?: string,
    ) => Effect.Effect<string, AtomicFsError | ConcurrentEditError>;
  }
>()("@dotfiles/platform/atomic-fs/AtomicFs") {
  static readonly layer = Layer.succeed(
    AtomicFs,
    AtomicFs.of({
      readBytesOptional: (filePath) =>
        Effect.tryPromise({
          try: async (signal) => {
            try {
              const data = await fs.readFile(filePath, { signal });
              return new Uint8Array(
                data.buffer,
                data.byteOffset,
                data.byteLength,
              );
            } catch (error) {
              if (isNotFound(error)) {
                return null;
              }
              throw error;
            }
          },
          catch: (error) =>
            new AtomicFsError({
              filePath,
              message: error instanceof Error ? error.message : String(error),
            }),
        }),

      writeAtomicBytes: (filePath, bytes) =>
        writeTempAndRename(filePath, bytes).pipe(Effect.as(sha256Bytes(bytes))),

      writeAtomicText: (filePath, text) => {
        const bytes = new TextEncoder().encode(text);
        return writeTempAndRename(filePath, bytes).pipe(
          Effect.as(sha256Bytes(bytes)),
        );
      },

      writeIfUnchanged: (filePath, bytes, expectedSha256, backupDir) =>
        Effect.gen(function* () {
          const current = yield* Effect.tryPromise({
            try: async (signal) => {
              try {
                const data = await fs.readFile(filePath, { signal });
                return new Uint8Array(
                  data.buffer,
                  data.byteOffset,
                  data.byteLength,
                );
              } catch (error) {
                if (isNotFound(error)) {
                  return null;
                }
                throw error;
              }
            },
            catch: (error) =>
              new AtomicFsError({
                filePath,
                message: error instanceof Error ? error.message : String(error),
              }),
          });
          const actualSha256 = current === null ? null : sha256Bytes(current);
          if (actualSha256 !== expectedSha256) {
            return yield* new ConcurrentEditError({
              filePath,
              expectedSha256,
              actualSha256,
            });
          }
          if (current !== null && backupDir !== undefined) {
            const backupPath = path.join(
              backupDir,
              `${path.basename(filePath)}.${actualSha256 ?? "absent"}.bak`,
            );
            yield* writeTempAndRename(backupPath, current);
          }
          yield* writeTempAndRename(filePath, bytes);
          return sha256Bytes(bytes);
        }),
    }),
  );
}
