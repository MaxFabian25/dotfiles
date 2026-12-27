import { Database } from "bun:sqlite";
import * as fs from "node:fs";
import * as fsp from "node:fs/promises";
import * as path from "node:path";
import { Clock, Context, Effect, Layer, Schema } from "effect";
import { encodeCanonicalJson } from "./canonical-json.ts";
import type { CanonicalJsonError } from "./canonical-json.ts";

/** Raise this with every change of the tables. It is part of the file's name. */
export const DIGEST_CACHE_SCHEMA_VERSION = 2;
export const DEFAULT_FULL_AUDIT_INTERVAL_MS = 24 * 60 * 60 * 1000;

/** Each layout has a file of its own, because an older release or another worktree on the same machine can't write to
 * a newer layout, and its pull then stops. Version 1 used `digest-cache.sqlite`. */
export const digestCachePath = (stateDir: string): string =>
  path.join(
    stateDir,
    `digest-cache-v${String(DIGEST_CACHE_SCHEMA_VERSION)}.sqlite`,
  );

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

export interface FileDigestCache {
  readonly lookupCachedSync: (
    filePath: string,
    stat: fs.BigIntStats,
    nowNs: bigint,
  ) => string | null;
  readonly recordCachedSync: (
    filePath: string,
    stat: fs.BigIntStats,
    sha256: string,
    cachedAtNs: bigint,
  ) => void;
}

interface CacheRow {
  readonly size: string;
  readonly mtime_ns: string;
  readonly ctime_ns: string;
  readonly ino: string;
  readonly dev: string;
  readonly sha256: string;
  readonly cached_at_ns: string;
}

interface PendingUpsert {
  readonly fullPath: string;
  readonly size: string;
  readonly mtimeNs: string;
  readonly ctimeNs: string;
  readonly ino: string;
  readonly dev: string;
  readonly sha256: string;
  readonly cachedAtNs: string;
}

// Two-second safety margin guards against coarse NTFS/FAT/ext4 timestamp
// granularity where a rapid same-size rewrite leaves mtime/ctime unchanged.
const RACY_MARGIN_MS = 2_000;
const SHA256_HEX_RE = /^[0-9a-f]{64}$/u;
const UNSIGNED_INT_RE = /^\d+$/u;
const SYNC_FLUSH_BATCH = 512;
const PRUNE_VACUUM_THRESHOLD = 1_000;
const LAST_FULL_AUDIT_KEY = "last_full_audit_ns";
const REQUIRED_DIGEST_COLUMNS = [
  "path",
  "size",
  "mtime_ns",
  "ctime_ns",
  "ino",
  "dev",
  "sha256",
  "cached_at_ns",
] as const;

function sha256Hex(bytes: Uint8Array | string): string {
  const hasher = new Bun.CryptoHasher("sha256");
  hasher.update(bytes);
  return hasher.digest("hex");
}

function toPosixRelative(root: string, target: string): string {
  return path.relative(root, target).split(path.sep).join("/");
}

function initCacheSchema(db: Database): void {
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
      dev TEXT NOT NULL,
      sha256 TEXT NOT NULL,
      cached_at_ns TEXT NOT NULL
    );
  `);
  db.run(`
    CREATE TABLE IF NOT EXISTS cache_meta (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );
  `);
  db.run(`PRAGMA user_version = ${String(DIGEST_CACHE_SCHEMA_VERSION)};`);
}

function isCacheSchemaValid(db: Database): boolean {
  const quickCheck = db
    .query<{ readonly quick_check: string }, []>("PRAGMA quick_check;")
    .get();
  if (quickCheck?.quick_check !== "ok") {
    return false;
  }
  const versionRow = db
    .query<{ readonly user_version: number }, []>("PRAGMA user_version;")
    .get();
  if (versionRow?.user_version !== DIGEST_CACHE_SCHEMA_VERSION) {
    return false;
  }
  const digestCols = new Set(
    db
      .query<{ readonly name: string }, []>("PRAGMA table_info(file_digests);")
      .all()
      .map((col) => col.name),
  );
  // One column more stops every new row when it needs a value.
  if (
    digestCols.size !== REQUIRED_DIGEST_COLUMNS.length ||
    REQUIRED_DIGEST_COLUMNS.some((col) => !digestCols.has(col))
  ) {
    return false;
  }
  const metaCols = new Set(
    db
      .query<{ readonly name: string }, []>("PRAGMA table_info(cache_meta);")
      .all()
      .map((col) => col.name),
  );
  return metaCols.has("key") && metaCols.has("value");
}

const cacheError = (targetPath: string) => (error: unknown) =>
  new DigestCacheError({
    targetPath,
    message: error instanceof Error ? error.message : String(error),
  });

const openCacheDbEffect = Effect.fnUntraced(function* (dbPath: string) {
  if (dbPath === ":memory:") {
    return yield* Effect.try({
      try: () => {
        const db = new Database(dbPath);
        initCacheSchema(db);
        return db;
      },
      catch: cacheError(dbPath),
    }).pipe(Effect.orElseSucceed(() => null));
  }
  const dirReady = yield* Effect.try({
    try: () => {
      fs.mkdirSync(path.dirname(path.resolve(dbPath)), { recursive: true });
      return true;
    },
    catch: cacheError(dbPath),
  }).pipe(Effect.orElseSucceed(() => false));
  if (!dirReady) {
    return null;
  }
  const existed = yield* Effect.try({
    try: () => fs.existsSync(dbPath),
    catch: cacheError(dbPath),
  }).pipe(Effect.orElseSucceed(() => false));
  if (existed) {
    const valid = yield* Effect.try({
      try: () => {
        const existing = new Database(dbPath);
        try {
          existing.run("PRAGMA busy_timeout = 5000;");
          if (isCacheSchemaValid(existing)) {
            existing.run("PRAGMA journal_mode = WAL;");
            existing.run("PRAGMA synchronous = NORMAL;");
            return existing;
          }
          existing.close();
          return null;
        } catch (error) {
          try {
            existing.close();
          } catch {
            // Best-effort close before replacing a damaged cache file.
          }
          throw error;
        }
      },
      catch: cacheError(dbPath),
    }).pipe(Effect.orElseSucceed(() => null));
    if (valid !== null) {
      return valid;
    }
    const removed = yield* Effect.try({
      try: () => {
        for (const target of [dbPath, `${dbPath}-wal`, `${dbPath}-shm`]) {
          fs.rmSync(target, { force: true });
        }
        return true;
      },
      catch: cacheError(dbPath),
    }).pipe(Effect.orElseSucceed(() => false));
    if (!removed) {
      return null;
    }
  }
  return yield* Effect.try({
    try: () => {
      const db = new Database(dbPath);
      initCacheSchema(db);
      return db;
    },
    catch: cacheError(dbPath),
  }).pipe(Effect.orElseSucceed(() => null));
});

function parseNsFloorMs(value: string): number | null {
  if (!UNSIGNED_INT_RE.test(value)) {
    return null;
  }
  const ms = value.length <= 6 ? 0 : Number(value.slice(0, -6));
  return Number.isSafeInteger(ms) ? ms : null;
}

function parseNsCeilMs(value: string): number | null {
  if (!UNSIGNED_INT_RE.test(value)) {
    return null;
  }
  const hi = value.length <= 6 ? 0 : Number(value.slice(0, -6));
  const lo = Number(value.slice(-6));
  const ms = lo > 0 ? hi + 1 : hi;
  return Number.isSafeInteger(ms) ? ms : null;
}

function isCacheEntryFresh(cached: CacheRow, snapshotStartNs: bigint): boolean {
  if (!SHA256_HEX_RE.test(cached.sha256)) {
    return false;
  }
  const mtimeMs = parseNsCeilMs(cached.mtime_ns);
  const ctimeMs = parseNsCeilMs(cached.ctime_ns);
  const cachedAtMs = parseNsFloorMs(cached.cached_at_ns);
  if (mtimeMs === null || ctimeMs === null || cachedAtMs === null) {
    return false;
  }
  const newestFileMs = mtimeMs >= ctimeMs ? mtimeMs : ctimeMs;
  const snapshotStartMs = Number(snapshotStartNs / 1_000_000n);
  return (
    newestFileMs + RACY_MARGIN_MS < cachedAtMs &&
    newestFileMs + RACY_MARGIN_MS < snapshotStartMs
  );
}

function statMatchesRow(
  cached: CacheRow,
  sizeStr: string,
  mtimeNsStr: string,
  ctimeNsStr: string,
  inoStr: string,
  devStr: string,
): boolean {
  return (
    cached.size === sizeStr &&
    cached.mtime_ns === mtimeNsStr &&
    cached.ctime_ns === ctimeNsStr &&
    cached.ino === inoStr &&
    cached.dev === devStr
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
    readonly lookupCachedSync: (
      filePath: string,
      stat: fs.BigIntStats,
      nowNs: bigint,
    ) => string | null;
    readonly recordCachedSync: (
      filePath: string,
      stat: fs.BigIntStats,
      sha256: string,
      cachedAtNs: bigint,
    ) => void;
    readonly flush: Effect.Effect<void>;
    readonly isFullAuditDue: (intervalMs?: number) => Effect.Effect<boolean>;
    readonly recordFullAudit: Effect.Effect<void>;
  }
>()("@dotfiles/platform/digest-cache/DigestCache") {
  static readonly makeLayer = (dbPath: string) =>
    Layer.effect(
      DigestCache,
      Effect.acquireRelease(
        Effect.gen(function* () {
          const db = yield* openCacheDbEffect(dbPath);
          const pendingSyncUpserts: Array<PendingUpsert> = [];
          const prepared =
            db === null
              ? null
              : (() => {
                  const selectStmt = db.query<CacheRow, [string]>(
                    "SELECT size, mtime_ns, ctime_ns, ino, dev, sha256, cached_at_ns FROM file_digests WHERE path = ?1",
                  );
                  const upsertStmt = db.query<
                    void,
                    [
                      string,
                      string,
                      string,
                      string,
                      string,
                      string,
                      string,
                      string,
                    ]
                  >(
                    `INSERT INTO file_digests (path, size, mtime_ns, ctime_ns, ino, dev, sha256, cached_at_ns)
                     VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)
                     ON CONFLICT(path) DO UPDATE SET
                       size = excluded.size,
                       mtime_ns = excluded.mtime_ns,
                       ctime_ns = excluded.ctime_ns,
                       ino = excluded.ino,
                       dev = excluded.dev,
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
                          row.dev,
                          row.sha256,
                          row.cachedAtNs,
                        );
                      }
                    },
                  );
                  const selectMetaStmt = db.query<
                    { readonly value: string },
                    [string]
                  >("SELECT value FROM cache_meta WHERE key = ?1");
                  const upsertMetaStmt = db.query<void, [string, string]>(
                    `INSERT INTO cache_meta (key, value) VALUES (?1, ?2)
                     ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
                  );
                  const selectPathsStmt = db.query<
                    { readonly path: string },
                    []
                  >("SELECT path FROM file_digests");
                  const deletePathStmt = db.query<void, [string]>(
                    "DELETE FROM file_digests WHERE path = ?1",
                  );
                  const deletePathsBatch = db.transaction(
                    (dead: ReadonlyArray<string>) => {
                      for (const deadPath of dead) {
                        deletePathStmt.run(deadPath);
                      }
                    },
                  );
                  return {
                    selectStmt,
                    upsertBatch,
                    selectMetaStmt,
                    upsertMetaStmt,
                    selectPathsStmt,
                    deletePathsBatch,
                  };
                })();
          const selectStmt = prepared?.selectStmt ?? null;
          const upsertBatch = prepared?.upsertBatch ?? null;
          const selectMetaStmt = prepared?.selectMetaStmt ?? null;
          const upsertMetaStmt = prepared?.upsertMetaStmt ?? null;
          const selectPathsStmt = prepared?.selectPathsStmt ?? null;
          const deletePathsBatch = prepared?.deletePathsBatch ?? null;

          const flushPendingSync = (): void => {
            if (pendingSyncUpserts.length === 0) {
              return;
            }
            const batch = pendingSyncUpserts.splice(0);
            if (upsertBatch === null) {
              return;
            }
            try {
              upsertBatch(batch);
            } catch {
              // Cache persistence is best-effort; never fail a read-through caller.
            }
          };

          const lookupCached = (
            fullPath: string,
            stat: fs.BigIntStats,
            snapshotStartNs: bigint,
          ): string | null => {
            if (selectStmt === null) {
              return null;
            }
            let cached: CacheRow | null;
            try {
              cached = selectStmt.get(fullPath);
            } catch {
              return null;
            }
            if (cached === null) {
              return null;
            }
            if (
              statMatchesRow(
                cached,
                stat.size.toString(),
                stat.mtimeNs.toString(),
                stat.ctimeNs.toString(),
                stat.ino.toString(),
                stat.dev.toString(),
              ) &&
              isCacheEntryFresh(cached, snapshotStartNs)
            ) {
              return cached.sha256;
            }
            return null;
          };

          return {
            db,
            pendingSyncUpserts,
            upsertBatch,
            selectMetaStmt,
            upsertMetaStmt,
            selectPathsStmt,
            deletePathsBatch,
            flushPendingSync,
            lookupCached,
          };
        }),
        (handle) =>
          Effect.sync(() => {
            handle.flushPendingSync();
            try {
              handle.db?.close();
            } catch {
              // Best-effort close on release.
            }
          }),
      ).pipe(
        Effect.map((handle) =>
          DigestCache.of({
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

                const hits: Array<FileDigestEntry> = [];
                const misses: Array<
                  | {
                      readonly kind: "symlink";
                      readonly relativePath: string;
                      readonly fullPath: string;
                    }
                  | {
                      readonly kind: "file";
                      readonly relativePath: string;
                      readonly fullPath: string;
                      readonly stat: fs.BigIntStats;
                    }
                > = [];

                for (const item of rawEntries) {
                  const relativePath = toPosixRelative(
                    resolvedRoot,
                    item.fullPath,
                  );
                  if (item.kind === "symlink") {
                    misses.push({
                      kind: "symlink",
                      relativePath,
                      fullPath: item.fullPath,
                    });
                    continue;
                  }
                  const stat = yield* Effect.try({
                    try: () => fs.lstatSync(item.fullPath, { bigint: true }),
                    catch: (error) =>
                      new DigestCacheError({
                        targetPath: item.fullPath,
                        message:
                          error instanceof Error
                            ? error.message
                            : String(error),
                      }),
                  });
                  if (!fullAudit) {
                    const hit = handle.lookupCached(
                      item.fullPath,
                      stat,
                      snapshotStartNs,
                    );
                    if (hit !== null) {
                      hits.push({
                        relativePath,
                        kind: "file",
                        sha256: hit,
                        cacheHit: true,
                      });
                      continue;
                    }
                  }
                  misses.push({
                    kind: "file",
                    relativePath,
                    fullPath: item.fullPath,
                    stat,
                  });
                }

                const pendingUpserts: Array<PendingUpsert> = [];
                const hashedMisses =
                  misses.length === 0
                    ? []
                    : yield* Effect.forEach(
                        misses,
                        (item) =>
                          Effect.gen(function* () {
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
                                relativePath: item.relativePath,
                                kind: "symlink" as const,
                                sha256: sha256Hex(`symlink:${target}`),
                                cacheHit: false,
                              } satisfies FileDigestEntry;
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
                              size: item.stat.size.toString(),
                              mtimeNs: item.stat.mtimeNs.toString(),
                              ctimeNs: item.stat.ctimeNs.toString(),
                              ino: item.stat.ino.toString(),
                              dev: item.stat.dev.toString(),
                              sha256: digest,
                              cachedAtNs: beforeReadNs.toString(),
                            });
                            return {
                              relativePath: item.relativePath,
                              kind: "file" as const,
                              sha256: digest,
                              cacheHit: false,
                            } satisfies FileDigestEntry;
                          }),
                        { concurrency },
                      );

                if (pendingUpserts.length > 0 && handle.upsertBatch !== null) {
                  yield* Effect.sync(() => {
                    try {
                      handle.upsertBatch?.(pendingUpserts);
                    } catch {
                      // Best-effort persistence; computed hashes remain valid.
                    }
                  });
                }

                const sorted = [...hits, ...hashedMisses].sort((a, b) =>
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
                const result = new Map<string, HashedFileResult>();
                const misses: Array<{
                  readonly rawPath: string;
                  readonly fullPath: string;
                  readonly stat: fs.BigIntStats;
                }> = [];

                for (const rawPath of paths) {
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
                  if (!fullAudit) {
                    const hit = handle.lookupCached(
                      fullPath,
                      stat,
                      snapshotStartNs,
                    );
                    if (hit !== null) {
                      result.set(rawPath, { sha256: hit, cacheHit: true });
                      continue;
                    }
                  }
                  misses.push({ rawPath, fullPath, stat });
                }

                if (misses.length > 0) {
                  const pendingUpserts: Array<PendingUpsert> = [];
                  const pairs = yield* Effect.forEach(
                    misses,
                    (item) =>
                      Effect.gen(function* () {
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
                          size: item.stat.size.toString(),
                          mtimeNs: item.stat.mtimeNs.toString(),
                          ctimeNs: item.stat.ctimeNs.toString(),
                          ino: item.stat.ino.toString(),
                          dev: item.stat.dev.toString(),
                          sha256: digest,
                          cachedAtNs: beforeReadNs.toString(),
                        });
                        return [
                          item.rawPath,
                          {
                            sha256: digest,
                            cacheHit: false,
                          } satisfies HashedFileResult,
                        ] as const;
                      }),
                    { concurrency },
                  );
                  for (const [rawPath, entry] of pairs) {
                    result.set(rawPath, entry);
                  }
                  if (
                    pendingUpserts.length > 0 &&
                    handle.upsertBatch !== null
                  ) {
                    yield* Effect.sync(() => {
                      try {
                        handle.upsertBatch?.(pendingUpserts);
                      } catch {
                        // Best-effort persistence; computed hashes remain valid.
                      }
                    });
                  }
                }

                return result;
              }),
            lookupCachedSync: (rawPath, stat, nowNs) =>
              handle.lookupCached(path.resolve(rawPath), stat, nowNs),
            recordCachedSync: (rawPath, stat, sha256, cachedAtNs) => {
              if (handle.upsertBatch === null) {
                return;
              }
              handle.pendingSyncUpserts.push({
                fullPath: path.resolve(rawPath),
                size: stat.size.toString(),
                mtimeNs: stat.mtimeNs.toString(),
                ctimeNs: stat.ctimeNs.toString(),
                ino: stat.ino.toString(),
                dev: stat.dev.toString(),
                sha256,
                cachedAtNs: cachedAtNs.toString(),
              });
              if (handle.pendingSyncUpserts.length >= SYNC_FLUSH_BATCH) {
                handle.flushPendingSync();
              }
            },
            flush: Effect.sync(() => {
              handle.flushPendingSync();
            }),
            isFullAuditDue: (intervalMs = DEFAULT_FULL_AUDIT_INTERVAL_MS) =>
              Effect.gen(function* () {
                if (handle.selectMetaStmt === null) {
                  return true;
                }
                const nowNs = yield* Clock.currentTimeNanos;
                const row = yield* Effect.try({
                  try: () =>
                    handle.selectMetaStmt?.get(LAST_FULL_AUDIT_KEY) ?? null,
                  catch: cacheError(dbPath),
                }).pipe(Effect.orElseSucceed(() => null));
                if (row === null) {
                  return true;
                }
                const lastMs = parseNsFloorMs(row.value);
                if (lastMs === null) {
                  return true;
                }
                const nowMs = Number(nowNs / 1_000_000n);
                return nowMs - lastMs >= Math.max(0, Math.floor(intervalMs));
              }),
            recordFullAudit: Effect.gen(function* () {
              handle.flushPendingSync();
              if (handle.db === null || handle.upsertMetaStmt === null) {
                return;
              }
              const nowNs = yield* Clock.currentTimeNanos;
              yield* Effect.try({
                try: () => {
                  handle.upsertMetaStmt?.run(
                    LAST_FULL_AUDIT_KEY,
                    nowNs.toString(),
                  );
                  if (
                    handle.selectPathsStmt !== null &&
                    handle.deletePathsBatch !== null
                  ) {
                    const dead: Array<string> = [];
                    for (const row of handle.selectPathsStmt.all()) {
                      const stat = fs.lstatSync(row.path, {
                        throwIfNoEntry: false,
                      });
                      if (stat === undefined || !stat.isFile()) {
                        dead.push(row.path);
                      }
                    }
                    if (dead.length > 0) {
                      handle.deletePathsBatch(dead);
                    }
                    if (dead.length >= PRUNE_VACUUM_THRESHOLD) {
                      handle.db?.run("PRAGMA wal_checkpoint(TRUNCATE);");
                      handle.db?.run("VACUUM;");
                    }
                  }
                },
                catch: cacheError(dbPath),
              }).pipe(Effect.ignore);
            }),
          }),
        ),
      ),
    );
}
