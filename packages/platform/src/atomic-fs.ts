import * as crypto from "node:crypto";
import * as fsSync from "node:fs";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { Context, Duration, Effect, Layer, Schedule, Schema } from "effect";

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

export interface WriteAtomicOptions {
  /** POSIX file mode applied at exclusive creation and enforced before publication. */
  readonly mode?: number | undefined;
  /** Optional POSIX mode applied when creating the parent directory. */
  readonly dirMode?: number | undefined;
  /** Guard invoked immediately before each replacement attempt; throwing aborts publication and cleans up the staged file. */
  readonly beforeRename?:
    ((stagedPath: string) => void | Promise<void>) | undefined;
  /** Optional replacement hook (for testing transient contention or failure). */
  readonly rename?:
    ((from: string, to: string) => void | Promise<void>) | undefined;
  /** Optional prefix for the temporary file name beside the target. */
  readonly tempPrefix?: string | undefined;
  /** Retry delay in milliseconds for transient EACCES/EPERM/EBUSY rename contention (defaults to 100). */
  readonly retryDelayMs?: number | undefined;
  /** Maximum rename retries on transient contention (defaults to 10). */
  readonly maxRetries?: number | undefined;
}

export interface WriteAtomicSyncOptions {
  /** POSIX file mode applied at exclusive creation and enforced before publication. */
  readonly mode?: number | undefined;
  /** Optional POSIX mode applied when creating the parent directory. */
  readonly dirMode?: number | undefined;
  /** Guard invoked immediately before each replacement attempt; throwing aborts publication and cleans up the staged file. */
  readonly beforeRename?: ((stagedPath: string) => void) | undefined;
  /** Optional wrapper around the replacement call (e.g. a caller's own retry loop). */
  readonly runRename?: ((publish: () => void) => void) | undefined;
  /** Optional replacement hook (for testing transient contention or failure). */
  readonly rename?: ((from: string, to: string) => void) | undefined;
  /** Optional prefix for the temporary file name beside the target. */
  readonly tempPrefix?: string | undefined;
  /** Retry delay in milliseconds for transient EACCES/EPERM/EBUSY rename contention (defaults to 100). */
  readonly retryDelayMs?: number | undefined;
  /** Maximum rename retries on transient contention (defaults to 10). */
  readonly maxRetries?: number | undefined;
}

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

/** Stage data exclusively beside filePath with its final mode, run any ownership guard, and atomically rename into place. */
export function writeAtomicFileSync(
  filePath: string,
  data: Uint8Array | string,
  options?: WriteAtomicSyncOptions,
): void {
  const dir = path.dirname(filePath);
  const tmpName =
    options?.tempPrefix !== undefined
      ? `${options.tempPrefix}${crypto.randomBytes(6).toString("hex")}`
      : `.${path.basename(filePath)}.${crypto.randomBytes(6).toString("hex")}.tmp`;
  const tmpPath = path.join(dir, tmpName);
  fsSync.mkdirSync(
    dir,
    options?.dirMode === undefined
      ? { recursive: true }
      : { recursive: true, mode: options.dirMode },
  );
  const renameFn =
    options?.rename ?? ((from, to) => fsSync.renameSync(from, to));
  const publish = (): void => {
    options?.beforeRename?.(tmpPath);
    renameFn(tmpPath, filePath);
  };
  try {
    fsSync.writeFileSync(tmpPath, data, {
      flag: "wx",
      ...(options?.mode === undefined ? {} : { mode: options.mode }),
    });
    if (options?.mode !== undefined && process.platform !== "win32") {
      fsSync.chmodSync(tmpPath, options.mode);
    }
    if (options?.runRename !== undefined) {
      options.runRename(publish);
    } else {
      const maxRetries = options?.maxRetries ?? 10;
      const retryDelayMs = options?.retryDelayMs ?? 100;
      for (let attempt = 0; ; attempt += 1) {
        try {
          publish();
          break;
        } catch (error) {
          if (!isRetryableRename(error) || attempt >= maxRetries) {
            throw error;
          }
          Bun.sleepSync(retryDelayMs);
        }
      }
    }
  } finally {
    try {
      fsSync.rmSync(tmpPath, { force: true });
    } catch {
      // Do not mask an earlier write, guard, or rename error during cleanup.
    }
  }
}

const writeTempAndRename = Effect.fn("writeTempAndRename")(function* (
  filePath: string,
  bytes: Uint8Array,
  options?: WriteAtomicOptions,
) {
  const dir = path.dirname(filePath);
  const tmpName =
    options?.tempPrefix !== undefined
      ? `${options.tempPrefix}${crypto.randomBytes(6).toString("hex")}`
      : `.${path.basename(filePath)}.${crypto.randomBytes(6).toString("hex")}.tmp`;
  const tmpPath = path.join(dir, tmpName);
  const retrySchedule = Schedule.spaced(
    Duration.millis(options?.retryDelayMs ?? 100),
  );
  const maxRetries = options?.maxRetries ?? 10;
  const renameFn = options?.rename ?? ((from, to) => fs.rename(from, to));

  yield* Effect.tryPromise({
    // oxlint-disable-next-line anti-slop/require-try-promise-abort-signal -- fs.mkdir has no AbortSignal parameter
    try: () =>
      fs.mkdir(
        dir,
        options?.dirMode === undefined
          ? { recursive: true }
          : { recursive: true, mode: options.dirMode },
      ),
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
          await fs.writeFile(tmpPath, bytes, {
            signal,
            flag: "wx",
            ...(options?.mode === undefined ? {} : { mode: options.mode }),
          });
          if (options?.mode !== undefined && process.platform !== "win32") {
            await fs.chmod(tmpPath, options.mode);
          }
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
        try: async () => {
          if (options?.beforeRename !== undefined) {
            await options.beforeRename(stagedPath);
          }
          await renameFn(stagedPath, filePath);
        },
        catch: (error) =>
          new AtomicFsError({
            filePath,
            message: error instanceof Error ? error.message : String(error),
            retryable: isRetryableRename(error),
          }),
      }).pipe(
        Effect.retry({
          schedule: retrySchedule,
          times: maxRetries,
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
      options?: WriteAtomicOptions,
    ) => Effect.Effect<string, AtomicFsError>;
    readonly writeAtomicText: (
      filePath: string,
      text: string,
      options?: WriteAtomicOptions,
    ) => Effect.Effect<string, AtomicFsError>;
    readonly writeIfUnchanged: (
      filePath: string,
      bytes: Uint8Array,
      expectedSha256: string | null,
      backupDir?: string,
      options?: WriteAtomicOptions,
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

      writeAtomicBytes: (filePath, bytes, options) =>
        writeTempAndRename(filePath, bytes, options).pipe(
          Effect.as(sha256Bytes(bytes)),
        ),

      writeAtomicText: (filePath, text, options) => {
        const bytes = new TextEncoder().encode(text);
        return writeTempAndRename(filePath, bytes, options).pipe(
          Effect.as(sha256Bytes(bytes)),
        );
      },

      writeIfUnchanged: (filePath, bytes, expectedSha256, backupDir, options) =>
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
            yield* writeTempAndRename(backupPath, current, options);
          }
          yield* writeTempAndRename(filePath, bytes, options);
          return sha256Bytes(bytes);
        }),
    }),
  );
}
