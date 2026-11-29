import { Database } from "bun:sqlite";
import * as fs from "node:fs";
import * as fsp from "node:fs/promises";
import * as path from "node:path";
import { Clock, Context, Effect, Layer, Schema } from "effect";
import { encodeCanonicalJson } from "./canonical-json.ts";
import type { CanonicalJsonError } from "./canonical-json.ts";

export class DigestCacheError extends Schema.TaggedError<
  DigestCacheError,
  { readonly brand: unique symbol }
>()("DigestCacheError", {
  targetPath: Schema.String,
  message: Schema.String,
}) {}

export interface FileDigestEntry {
  readonly relativePath: string;
  readonly kind: "file" | "symlink";
  readonly sha256: string;
  readonly cacheHit: boolean;
}

export interface TreeSnapshot {
  readonly root: string;
  readonly entries: ReadonlyArray<FileDigestEntry>;
  readonly sha256: string;
  readonly cacheHits: number;
  readonly cacheMisses: number;
}

export interface SnapshotOptions {
  readonly full?: boolean | undefined;
  readonly concurrency?: number | undefined;
}

interface CacheRow {
  readonly size: string;
  readonly mtime_ns: string;
  readonly ctime_ns: string;
  readonly ino: string;
  readonly sha256: string;
  readonly cached_at_ns: string;
}

interface PendingUpsert {
  readonly fullPath: string;
  readonly size: string;
  readonly mtimeNs: string;
  readonly ctimeNs: string;
  readonly ino: string;
  readonly sha256: string;
  readonly cachedAtNs: string;
}

// Two-second safety margin guards against coarse NTFS/FAT/ext4 timestamp
// granularity where a rapid same-size rewrite leaves mtime/ctime unchanged.
const RACY_MARGIN_NS = 2_000_000_000n;

function sha256Hex(bytes: Uint8Array | string): string {
  const hasher = new Bun.CryptoHasher("sha256");
  hasher.update(bytes);
  return hasher.digest("hex");
}

function toPosixRelative(root: string, target: string): string {
  return path.relative(root, target).split(path.sep).join("/");
}

function openCacheDb(dbPath: string): Database {
  if (dbPath !== ":memory:") {
    fs.mkdirSync(path.dirname(path.resolve(dbPath)), { recursive: true });
  }
  const db = new Database(dbPath);
  db.run("PRAGMA busy_timeout = 5000;");
  db.run("PRAGMA journal_mode = WAL;");
  db.run("PRAGMA synchronous = NORMAL;");
  db.run(`
    CREATE TABLE IF NOT EXISTS file_digests (
      path TEXT PRIMARY KEY,
      size TEXT NOT NULL,
      mtime_ns TEXT NOT NULL,
      ctime_ns TEXT NOT NULL,
      ino TEXT NOT NULL,
      sha256 TEXT NOT NULL,
      cached_at_ns TEXT NOT NULL
    );
  `);
  return db;
}

function isCacheEntryFresh(cached: CacheRow, snapshotStartNs: bigint): boolean {
  const mtimeNs = BigInt(cached.mtime_ns);
  const ctimeNs = BigInt(cached.ctime_ns);
  const newestFileNs = mtimeNs >= ctimeNs ? mtimeNs : ctimeNs;
  const cachedAtNs = BigInt(cached.cached_at_ns);
  return (
    newestFileNs + RACY_MARGIN_NS < cachedAtNs &&
    newestFileNs + RACY_MARGIN_NS < snapshotStartNs
  );
}

function walkTreeEntries(root: string): ReadonlyArray<{
  readonly fullPath: string;
  readonly kind: "file" | "symlink";
}> {
  const collected: Array<{
    readonly fullPath: string;
    readonly kind: "file" | "symlink";
  }> = [];

  const visit = (dir: string) => {
    const entries = fs.readdirSync(dir, { withFileTypes: true });
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const entry of entries) {
      const fullPath = path.join(dir, entry.name);
      if (entry.isSymbolicLink()) {
        collected.push({ fullPath, kind: "symlink" });
      } else if (entry.isDirectory()) {
        visit(fullPath);
      } else if (entry.isFile()) {
        collected.push({ fullPath, kind: "file" });
      }
    }
  };

  visit(root);
  return collected;
}

export interface HashedFileResult {
  readonly sha256: string;
  readonly cacheHit: boolean;
}

export class DigestCache extends Context.Service<
  DigestCache,
  {
    readonly snapshotTree: (
      root: string,
      options?: SnapshotOptions,
    ) => Effect.Effect<TreeSnapshot, DigestCacheError | CanonicalJsonError>;
    readonly hashFiles: (
      paths: ReadonlyArray<string>,
      options?: SnapshotOptions,
    ) => Effect.Effect<ReadonlyMap<string, HashedFileResult>, DigestCacheError>;
  }
>()("@dotfiles/platform/digest-cache/DigestCache") {
  static readonly makeLayer = (dbPath: string) =>
    Layer.effect(
      DigestCache,
      Effect.acquireRelease(
        Effect.try({
          try: () => openCacheDb(dbPath),
          catch: (error) =>
            new DigestCacheError({
              targetPath: dbPath,
              message: error instanceof Error ? error.message : String(error),
            }),
        }),
        (db) =>
          Effect.sync(() => {
            db.close();
          }),
      ).pipe(
        Effect.map((db) => {
          const selectStmt = db.query<CacheRow, [string]>(
            "SELECT size, mtime_ns, ctime_ns, ino, sha256, cached_at_ns FROM file_digests WHERE path = ?1",
          );
          const upsertStmt = db.query<
            void,
            [string, string, string, string, string, string, string]
          >(
            `INSERT INTO file_digests (path, size, mtime_ns, ctime_ns, ino, sha256, cached_at_ns)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)
             ON CONFLICT(path) DO UPDATE SET
               size = excluded.size,
               mtime_ns = excluded.mtime_ns,
               ctime_ns = excluded.ctime_ns,
               ino = excluded.ino,
               sha256 = excluded.sha256,
               cached_at_ns = excluded.cached_at_ns`,
          );
          const upsertBatch = db.transaction(
            (rows: ReadonlyArray<PendingUpsert>) => {
              for (const row of rows) {
                upsertStmt.run(
                  row.fullPath,
                  row.size,
                  row.mtimeNs,
                  row.ctimeNs,
                  row.ino,
                  row.sha256,
                  row.cachedAtNs,
                );
              }
            },
          );

          return DigestCache.of({
            snapshotTree: (root, options) =>
              Effect.gen(function* () {
                const resolvedRoot = path.resolve(root);
                const fullAudit = options?.full === true;
                const concurrency = options?.concurrency ?? 16;
                const snapshotStartNs = yield* Clock.currentTimeNanos;

                const rawEntries = yield* Effect.try({
                  try: () => walkTreeEntries(resolvedRoot),
                  catch: (error) =>
                    new DigestCacheError({
                      targetPath: resolvedRoot,
                      message:
                        error instanceof Error ? error.message : String(error),
                    }),
                });

                const pendingUpserts: Array<PendingUpsert> = [];

                const hashedEntries = yield* Effect.forEach(
                  rawEntries,
                  (item) =>
                    Effect.gen(function* () {
                      const relativePath = toPosixRelative(
                        resolvedRoot,
                        item.fullPath,
                      );
                      if (item.kind === "symlink") {
                        const target = yield* Effect.tryPromise({
                          // oxlint-disable-next-line anti-slop/require-try-promise-abort-signal -- fs.readlink has no AbortSignal parameter
                          try: () => fsp.readlink(item.fullPath),
                          catch: (error) =>
                            new DigestCacheError({
                              targetPath: item.fullPath,
                              message:
                                error instanceof Error
                                  ? error.message
                                  : String(error),
                            }),
                        });
                        return {
                          relativePath,
                          kind: "symlink" as const,
                          sha256: sha256Hex(`symlink:${target}`),
                          cacheHit: false,
                        } satisfies FileDigestEntry;
                      }

                      const stat = yield* Effect.try({
                        try: () =>
                          fs.lstatSync(item.fullPath, { bigint: true }),
                        catch: (error) =>
                          new DigestCacheError({
                            targetPath: item.fullPath,
                            message:
                              error instanceof Error
                                ? error.message
                                : String(error),
                          }),
                      });

                      const sizeStr = stat.size.toString();
                      const mtimeNsStr = stat.mtimeNs.toString();
                      const ctimeNsStr = stat.ctimeNs.toString();
                      const inoStr = stat.ino.toString();

                      if (!fullAudit) {
                        const cached = yield* Effect.try({
                          try: () => selectStmt.get(item.fullPath),
                          catch: (error) =>
                            new DigestCacheError({
                              targetPath: dbPath,
                              message:
                                error instanceof Error
                                  ? error.message
                                  : String(error),
                            }),
                        });
                        if (
                          cached !== null &&
                          cached.size === sizeStr &&
                          cached.mtime_ns === mtimeNsStr &&
                          cached.ctime_ns === ctimeNsStr &&
                          cached.ino === inoStr &&
                          isCacheEntryFresh(cached, snapshotStartNs)
                        ) {
                          return {
                            relativePath,
                            kind: "file" as const,
                            sha256: cached.sha256,
                            cacheHit: true,
                          } satisfies FileDigestEntry;
                        }
                      }

                      const beforeReadNs = yield* Clock.currentTimeNanos;
                      const data = yield* Effect.tryPromise({
                        try: (signal) =>
                          fsp.readFile(item.fullPath, { signal }),
                        catch: (error) =>
                          new DigestCacheError({
                            targetPath: item.fullPath,
                            message:
                              error instanceof Error
                                ? error.message
                                : String(error),
                          }),
                      });
                      const digest = sha256Hex(
                        new Uint8Array(
                          data.buffer,
                          data.byteOffset,
                          data.byteLength,
                        ),
                      );
                      pendingUpserts.push({
                        fullPath: item.fullPath,
                        size: sizeStr,
                        mtimeNs: mtimeNsStr,
                        ctimeNs: ctimeNsStr,
                        ino: inoStr,
                        sha256: digest,
                        cachedAtNs: beforeReadNs.toString(),
                      });
                      return {
                        relativePath,
                        kind: "file" as const,
                        sha256: digest,
                        cacheHit: false,
                      } satisfies FileDigestEntry;
                    }),
                  { concurrency },
                );

                if (pendingUpserts.length > 0) {
                  yield* Effect.try({
                    try: () => {
                      upsertBatch(pendingUpserts);
                    },
                    catch: (error) =>
                      new DigestCacheError({
                        targetPath: dbPath,
                        message:
                          error instanceof Error
                            ? error.message
                            : String(error),
                      }),
                  });
                }

                const sorted = [...hashedEntries].sort((a, b) =>
                  a.relativePath < b.relativePath
                    ? -1
                    : a.relativePath > b.relativePath
                      ? 1
                      : 0,
                );
                const manifest = sorted.map((entry) => ({
                  kind: entry.kind,
                  path: entry.relativePath,
                  sha256: entry.sha256,
                }));
                const canonical = yield* encodeCanonicalJson(manifest);
                const treeSha256 = sha256Hex(canonical);
                let cacheHits = 0;
                let cacheMisses = 0;
                for (const entry of sorted) {
                  if (entry.cacheHit) {
                    cacheHits += 1;
                  } else {
                    cacheMisses += 1;
                  }
                }
                return {
                  root: resolvedRoot,
                  entries: sorted,
                  sha256: treeSha256,
                  cacheHits,
                  cacheMisses,
                } satisfies TreeSnapshot;
              }),
            hashFiles: (paths, options) =>
              Effect.gen(function* () {
                const fullAudit = options?.full === true;
                const concurrency = options?.concurrency ?? 16;
                const snapshotStartNs = yield* Clock.currentTimeNanos;
                const pendingUpserts: Array<PendingUpsert> = [];

                const pairs = yield* Effect.forEach(
                  paths,
                  (rawPath) =>
                    Effect.gen(function* () {
                      const fullPath = path.resolve(rawPath);
                      const stat = yield* Effect.try({
                        try: () => fs.statSync(fullPath, { bigint: true }),
                        catch: (error) =>
                          new DigestCacheError({
                            targetPath: fullPath,
                            message:
                              error instanceof Error
                                ? error.message
                                : String(error),
                          }),
                      });

                      const sizeStr = stat.size.toString();
                      const mtimeNsStr = stat.mtimeNs.toString();
                      const ctimeNsStr = stat.ctimeNs.toString();
                      const inoStr = stat.ino.toString();

                      if (!fullAudit) {
                        const cached = yield* Effect.try({
                          try: () => selectStmt.get(fullPath),
                          catch: (error) =>
                            new DigestCacheError({
                              targetPath: dbPath,
                              message:
                                error instanceof Error
                                  ? error.message
                                  : String(error),
                            }),
                        });
                        if (
                          cached !== null &&
                          cached.size === sizeStr &&
                          cached.mtime_ns === mtimeNsStr &&
                          cached.ctime_ns === ctimeNsStr &&
                          cached.ino === inoStr &&
                          isCacheEntryFresh(cached, snapshotStartNs)
                        ) {
                          return [
                            rawPath,
                            {
                              sha256: cached.sha256,
                              cacheHit: true,
                            } satisfies HashedFileResult,
                          ] as const;
                        }
                      }

                      const beforeReadNs = yield* Clock.currentTimeNanos;
                      const data = yield* Effect.tryPromise({
                        try: (signal) => fsp.readFile(fullPath, { signal }),
                        catch: (error) =>
                          new DigestCacheError({
                            targetPath: fullPath,
                            message:
                              error instanceof Error
                                ? error.message
                                : String(error),
                          }),
                      });
                      const digest = sha256Hex(
                        new Uint8Array(
                          data.buffer,
                          data.byteOffset,
                          data.byteLength,
                        ),
                      );
                      pendingUpserts.push({
                        fullPath,
                        size: sizeStr,
                        mtimeNs: mtimeNsStr,
                        ctimeNs: ctimeNsStr,
                        ino: inoStr,
                        sha256: digest,
                        cachedAtNs: beforeReadNs.toString(),
                      });
                      return [
                        rawPath,
                        {
                          sha256: digest,
                          cacheHit: false,
                        } satisfies HashedFileResult,
                      ] as const;
                    }),
                  { concurrency },
                );

                if (pendingUpserts.length > 0) {
                  yield* Effect.try({
                    try: () => {
                      upsertBatch(pendingUpserts);
                    },
                    catch: (error) =>
                      new DigestCacheError({
                        targetPath: dbPath,
                        message:
                          error instanceof Error
                            ? error.message
                            : String(error),
                      }),
                  });
                }

                return new Map<string, HashedFileResult>(pairs);
              }),
          });
        }),
      ),
    );
}
