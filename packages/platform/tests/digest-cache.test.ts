import { describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { Effect, Layer } from "effect";
import { TestClock } from "effect/testing";
import {
  DEFAULT_FULL_AUDIT_INTERVAL_MS,
  DIGEST_CACHE_SCHEMA_VERSION,
  DigestCache,
} from "../src/index.ts";
import { makeTempDir, removeTempDir } from "@dotfiles/platform/testing";

describe("DigestCache (bigint statSync + 2s NTFS racy-git guard)", () => {
  test("refuses racy fresh files, hits cache once >2s old, invalidates on edit, and supports full audit", () =>
    Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const dir = fs.mkdtempSync(
            path.join(os.tmpdir(), "dotfiles-digest-"),
          );
          const tree = path.join(dir, "tree");
          const dbPath = path.join(dir, "cache.sqlite");
          fs.mkdirSync(path.join(tree, "sub"), { recursive: true });
          const fileA = path.join(tree, "a.txt");
          const fileB = path.join(tree, "sub", "b.txt");
          fs.writeFileSync(fileA, "hello", "utf8");
          fs.writeFileSync(fileB, "world", "utf8");
          const statA = fs.lstatSync(fileA, { bigint: true });
          const statB = fs.lstatSync(fileB, { bigint: true });
          const newestNs =
            statA.ctimeNs > statB.ctimeNs ? statA.ctimeNs : statB.ctimeNs;
          const newestMs = Number(newestNs / 1_000_000n);

          try {
            const run = Effect.gen(function* () {
              const cache = yield* DigestCache;

              // Within 2s of file creation/ctime: cached row must NOT be trusted as a hit
              yield* TestClock.setTime(newestMs + 500);
              const racyCold = yield* cache.snapshotTree(tree);
              expect(racyCold.cacheHits).toBe(0);
              expect(racyCold.cacheMisses).toBe(2);

              const racyRetry = yield* cache.snapshotTree(tree);
              expect(racyRetry.cacheHits).toBe(0);
              expect(racyRetry.cacheMisses).toBe(2);

              // Once clock is >2s past newest mtime/ctime, snapshot records safe cached_at_ns
              yield* TestClock.setTime(newestMs + 5_000);
              const safePopulate = yield* cache.snapshotTree(tree);
              expect(safePopulate.cacheHits).toBe(0);
              expect(safePopulate.cacheMisses).toBe(2);

              const warm = yield* cache.snapshotTree(tree);
              expect(warm.sha256).toBe(safePopulate.sha256);
              expect(warm.cacheHits).toBe(2);
              expect(warm.cacheMisses).toBe(0);

              const full = yield* cache.snapshotTree(tree, { full: true });
              expect(full.sha256).toBe(safePopulate.sha256);
              expect(full.cacheHits).toBe(0);
              expect(full.cacheMisses).toBe(2);

              fs.writeFileSync(fileA, "hello-changed", "utf8");
              const afterEdit = yield* cache.snapshotTree(tree);
              expect(afterEdit.sha256).not.toBe(safePopulate.sha256);
              expect(afterEdit.cacheHits).toBe(1);
              expect(afterEdit.cacheMisses).toBe(1);

              // hashFiles shares the same SQLite cache + 2s guard
              const hashedWarm = yield* cache.hashFiles([fileA, fileB]);
              expect(hashedWarm.get(fileA)?.cacheHit).toBe(true);
              expect(hashedWarm.get(fileB)?.cacheHit).toBe(true);
              fs.writeFileSync(fileA, "hello-changed-again", "utf8");
              const statAfterHashEdit = fs.lstatSync(fileA, { bigint: true });
              yield* TestClock.setTime(
                Number(statAfterHashEdit.ctimeNs / 1_000_000n) + 5_000,
              );
              const hashedAfterEdit = yield* cache.hashFiles([fileA, fileB]);
              expect(hashedAfterEdit.get(fileA)?.cacheHit).toBe(false);
              expect(hashedAfterEdit.get(fileB)?.cacheHit).toBe(true);
              // Second hashFiles call serves the freshly hashed fileA from cache.
              const hashedWarmAgain = yield* cache.hashFiles([fileA, fileB]);
              expect(hashedWarmAgain.get(fileA)?.cacheHit).toBe(true);
              expect(hashedWarmAgain.get(fileA)?.sha256).toBe(
                hashedAfterEdit.get(fileA)?.sha256,
              );
              expect(hashedWarmAgain.get(fileB)?.cacheHit).toBe(true);
              const hashedFull = yield* cache.hashFiles([fileB], {
                full: true,
              });
              expect(hashedFull.get(fileB)?.cacheHit).toBe(false);
            }).pipe(
              Effect.provide(
                Layer.mergeAll(
                  DigestCache.makeLayer(dbPath),
                  TestClock.layer(),
                ),
              ),
            );

            yield* run;
          } finally {
            fs.rmSync(dir, { recursive: true, force: true });
          }
        }),
      ),
    ));

  test("catches a same-size edit whose mtime is restored (via ctime), and a swapped file (via inode)", async () => {
    const dir = makeTempDir("dotfiles-digest-planted-");
    try {
      await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const tree = path.join(dir, "tree");
            const dbPath = path.join(dir, "cache.sqlite");
            fs.mkdirSync(tree, { recursive: true });
            const fileA = path.join(tree, "a.txt");
            const fileB = path.join(tree, "b.txt");
            fs.writeFileSync(fileA, "aaaa", "utf8");
            fs.writeFileSync(fileB, "bbbb", "utf8");
            // Pin exact whole-second mtime/atime so utimesSync restores mtimeNs to the exact nanosecond.
            const pinnedSec = 1_700_000_000;
            fs.utimesSync(fileA, pinnedSec, pinnedSec);
            fs.utimesSync(fileB, pinnedSec, pinnedSec);
            const origA = fs.lstatSync(fileA, { bigint: true });
            const origB = fs.lstatSync(fileB, { bigint: true });
            const baseMs = Number(
              (origA.ctimeNs > origB.ctimeNs ? origA.ctimeNs : origB.ctimeNs) /
                1_000_000n,
            );

            const run = Effect.gen(function* () {
              const cache = yield* DigestCache;
              yield* TestClock.setTime(baseMs + 5_000);
              const cold = yield* cache.snapshotTree(tree);
              expect(cold.cacheMisses).toBe(2);
              const warm = yield* cache.snapshotTree(tree);
              expect(warm.cacheHits).toBe(2);
              expect(warm.sha256).toBe(cold.sha256);

              // Planted mistake 1: rewrite fileA in place with same size and exact same mtimeNs.
              // On POSIX and NTFS, modifying a file and restoring mtime still advances ctime.
              fs.writeFileSync(fileA, "zzzz", "utf8");
              fs.utimesSync(fileA, pinnedSec, pinnedSec);
              const editedA = fs.lstatSync(fileA, { bigint: true });
              expect(editedA.size).toBe(origA.size);
              expect(editedA.mtimeNs).toBe(origA.mtimeNs);
              expect(editedA.ino).toBe(origA.ino);
              if (editedA.ctimeNs !== origA.ctimeNs) {
                yield* TestClock.setTime(
                  Number(editedA.ctimeNs / 1_000_000n) + 5_000,
                );
                const afterSameSize = yield* cache.snapshotTree(tree);
                expect(afterSameSize.sha256).not.toBe(cold.sha256);
                expect(afterSameSize.cacheMisses).toBe(1);
                expect(afterSameSize.cacheHits).toBe(1);
                const warmAfter = yield* cache.snapshotTree(tree);
                expect(warmAfter.cacheHits).toBe(2);
                expect(warmAfter.sha256).toBe(afterSameSize.sha256);
              }

              // Planted mistake 2: swap fileA and fileB atomically via rename (same size, same mtime, swapped inodes),
              // plus verify inode mismatch alone invalidates a cached entry even if all timestamps match.
              const beforeSwap = yield* cache.snapshotTree(tree);
              const tmpSwap = path.join(dir, "swap.tmp");
              fs.renameSync(fileA, tmpSwap);
              fs.renameSync(fileB, fileA);
              fs.renameSync(tmpSwap, fileB);
              const afterSwapStat = fs.lstatSync(fileA, { bigint: true });
              yield* TestClock.setTime(
                Math.max(
                  baseMs + 20_000,
                  Number(afterSwapStat.ctimeNs / 1_000_000n) + 5_000,
                ),
              );
              const afterSwap = yield* cache.snapshotTree(tree);
              expect(afterSwap.cacheMisses).toBe(2);
              expect(afterSwap.cacheHits).toBe(0);
              expect(afterSwap.sha256).not.toBe(beforeSwap.sha256);
              const byRel = new Map(
                afterSwap.entries.map((entry) => [entry.relativePath, entry]),
              );
              const beforeByRel = new Map(
                beforeSwap.entries.map((entry) => [entry.relativePath, entry]),
              );
              expect(byRel.get("a.txt")?.sha256).toBe(
                beforeByRel.get("b.txt")?.sha256,
              );
              expect(byRel.get("b.txt")?.sha256).toBe(
                beforeByRel.get("a.txt")?.sha256,
              );

              // Isolate inode guard: same size/mtime/ctime/dev with a different inode must miss.
              const swappedNowNs =
                BigInt(
                  Math.max(
                    baseMs + 25_000,
                    Number(afterSwapStat.ctimeNs / 1_000_000n) + 10_000,
                  ),
                ) * 1_000_000n;
              expect(
                cache.lookupCachedSync(fileA, afterSwapStat, swappedNowNs),
              ).toBe(byRel.get("a.txt")?.sha256 ?? null);
              const differentInodeStat: fs.BigIntStats = {
                ...afterSwapStat,
                ino: afterSwapStat.ino + 1n,
              };
              expect(
                cache.lookupCachedSync(fileA, differentInodeStat, swappedNowNs),
              ).toBeNull();
            }).pipe(
              Effect.provide(
                Layer.mergeAll(
                  DigestCache.makeLayer(dbPath),
                  TestClock.layer(),
                ),
              ),
            );

            yield* run;
          }),
        ),
      );
    } finally {
      removeTempDir(dir);
    }
  });

  test("recovers from missing, damaged, corrupt-row, and older-version cache databases", async () => {
    const dir = makeTempDir("dotfiles-digest-recover-");
    try {
      await Effect.runPromise(
        Effect.gen(function* () {
          const tree = path.join(dir, "tree");
          const dbPath = path.join(dir, "cache.sqlite");
          fs.mkdirSync(tree, { recursive: true });
          const fileA = path.join(tree, "a.txt");
          fs.writeFileSync(fileA, "truth", "utf8");
          const statA = fs.lstatSync(fileA, { bigint: true });
          const safeMs = Number(statA.ctimeNs / 1_000_000n) + 5_000;
          const truthDigest = new Bun.CryptoHasher("sha256")
            .update("truth")
            .digest("hex");

          const snapshotOnce = () =>
            Effect.scoped(
              Effect.gen(function* () {
                const cache = yield* DigestCache;
                yield* TestClock.setTime(safeMs);
                return yield* cache.snapshotTree(tree);
              }).pipe(
                Effect.provide(
                  Layer.mergeAll(
                    DigestCache.makeLayer(dbPath),
                    TestClock.layer(),
                  ),
                ),
              ),
            );

          // 1. Missing cache DB: creates fresh DB and hashes from disk.
          expect(fs.existsSync(dbPath)).toBe(false);
          const fromMissing = yield* snapshotOnce();
          expect(fromMissing.cacheMisses).toBe(1);
          expect(fromMissing.entries[0]?.sha256).toBe(truthDigest);
          const warm = yield* snapshotOnce();
          expect(warm.cacheHits).toBe(1);

          // 2. Damaged cache DB (garbage bytes): replaces DB and hashes from disk.
          fs.writeFileSync(dbPath, "not a valid sqlite database!!!", "utf8");
          const fromDamaged = yield* snapshotOnce();
          expect(fromDamaged.cacheMisses).toBe(1);
          expect(fromDamaged.entries[0]?.sha256).toBe(truthDigest);
          const warmAfterDamaged = yield* snapshotOnce();
          expect(warmAfterDamaged.cacheHits).toBe(1);

          // 3. Older schema version (user_version = 1 with old schema and poisoned digest): resets DB and never trusts old digest.
          fs.rmSync(dbPath, { force: true });
          fs.rmSync(`${dbPath}-wal`, { force: true });
          fs.rmSync(`${dbPath}-shm`, { force: true });
          const oldDb = new Database(dbPath);
          oldDb.run("PRAGMA user_version = 1;");
          oldDb.run(`
            CREATE TABLE file_digests (
              path TEXT PRIMARY KEY,
              size TEXT NOT NULL,
              mtime_ns TEXT NOT NULL,
              ctime_ns TEXT NOT NULL,
              ino TEXT NOT NULL,
              sha256 TEXT NOT NULL,
              cached_at_ns TEXT NOT NULL
            );
          `);
          oldDb
            .query(
              "INSERT INTO file_digests VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
            )
            .run(
              path.resolve(fileA),
              statA.size.toString(),
              statA.mtimeNs.toString(),
              statA.ctimeNs.toString(),
              statA.ino.toString(),
              "0".repeat(64),
              String(BigInt(safeMs) * 1_000_000n),
            );
          oldDb.close();

          const fromOlder = yield* snapshotOnce();
          expect(fromOlder.cacheMisses).toBe(1);
          expect(fromOlder.entries[0]?.sha256).toBe(truthDigest);
          const upgraded = new Database(dbPath, { readonly: true });
          const ver = upgraded
            .query<{ readonly user_version: number }, []>(
              "PRAGMA user_version;",
            )
            .get();
          upgraded.close();
          expect(ver?.user_version).toBe(DIGEST_CACHE_SCHEMA_VERSION);

          // 3b. Older user_version even when table columns match current schema: still resets DB and never trusts old digest.
          const downgrade = new Database(dbPath);
          downgrade.run("PRAGMA user_version = 1;");
          downgrade
            .query("UPDATE file_digests SET sha256 = ?1 WHERE path = ?2")
            .run("1".repeat(64), path.resolve(fileA));
          downgrade.close();
          const fromDowngradedVersion = yield* snapshotOnce();
          expect(fromDowngradedVersion.cacheMisses).toBe(1);
          expect(fromDowngradedVersion.entries[0]?.sha256).toBe(truthDigest);

          // 3c. This version's number, but a column too many or under another name: resets the DB, because no row could
          // be added.
          for (const change of [
            "ADD COLUMN extra TEXT NOT NULL DEFAULT ''",
            "RENAME COLUMN dev TO device",
          ]) {
            const altered = new Database(dbPath);
            altered.run(`ALTER TABLE file_digests ${change}`);
            altered.close();
            const fromAltered = yield* snapshotOnce();
            expect([change, fromAltered.cacheMisses]).toEqual([change, 1]);
            expect(fromAltered.entries[0]?.sha256).toBe(truthDigest);
            const warmAfterAltered = yield* snapshotOnce();
            expect([change, warmAfterAltered.cacheHits]).toEqual([change, 1]);
          }

          // 4. Corrupt row inside a valid current-version DB (non-hex sha256): treated as miss.
          const poisoned = new Database(dbPath);
          poisoned
            .query("UPDATE file_digests SET sha256 = ?1 WHERE path = ?2")
            .run("corrupt-not-hex", path.resolve(fileA));
          poisoned.close();
          const fromCorruptRow = yield* snapshotOnce();
          expect(fromCorruptRow.cacheMisses).toBe(1);
          expect(fromCorruptRow.entries[0]?.sha256).toBe(truthDigest);
        }),
      );
    } finally {
      removeTempDir(dir);
    }
  });

  test("tracks daily full audit cadence, prunes deleted and non-file rows on recordFullAudit, and supports sync lookup/record", async () => {
    const dir = makeTempDir("dotfiles-digest-audit-");
    try {
      expect(DEFAULT_FULL_AUDIT_INTERVAL_MS).toBe(86_400_000);
      await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const dbPath = path.join(dir, "cache.sqlite");
            const liveFile = path.join(dir, "live.txt");
            const goneFile = path.join(dir, "gone.txt");
            const symlinkedFile = path.join(dir, "becomes-dangling-link.txt");
            fs.writeFileSync(liveFile, "keep", "utf8");
            fs.writeFileSync(goneFile, "drop", "utf8");
            fs.writeFileSync(symlinkedFile, "replace", "utf8");
            const statLive = fs.lstatSync(liveFile, { bigint: true });
            const statGone = fs.lstatSync(goneFile, { bigint: true });
            const statLink = fs.lstatSync(symlinkedFile, { bigint: true });
            const baseMs =
              Number(
                [statLive.ctimeNs, statGone.ctimeNs, statLink.ctimeNs].reduce(
                  (a, b) => (a > b ? a : b),
                ) / 1_000_000n,
              ) + 5_000;

            const run = Effect.gen(function* () {
              const cache = yield* DigestCache;
              yield* TestClock.setTime(baseMs);
              // Fresh cache has never recorded a full audit.
              expect(yield* cache.isFullAuditDue()).toBe(true);

              const nowNs = BigInt(baseMs) * 1_000_000n;
              expect(
                cache.lookupCachedSync(liveFile, statLive, nowNs),
              ).toBeNull();
              const liveHex = new Bun.CryptoHasher("sha256")
                .update("keep")
                .digest("hex");
              const goneHex = new Bun.CryptoHasher("sha256")
                .update("drop")
                .digest("hex");
              const linkHex = new Bun.CryptoHasher("sha256")
                .update("replace")
                .digest("hex");
              cache.recordCachedSync(liveFile, statLive, liveHex, nowNs);
              cache.recordCachedSync(goneFile, statGone, goneHex, nowNs);
              cache.recordCachedSync(symlinkedFile, statLink, linkHex, nowNs);
              yield* cache.flush;
              expect(cache.lookupCachedSync(liveFile, statLive, nowNs)).toBe(
                liveHex,
              );

              // Sub-millisecond racy boundary: a cached file with non-zero sub-ms nanoseconds
              // rounds up to the next millisecond so cached_at = floorMs + 2001 must NOT be trusted.
              const subMsFile = path.join(dir, "subms.txt");
              const floorMs = 1_700_000_000_000n;
              const subMsNs = floorMs * 1_000_000n + 500_000n;
              const subMsStat: fs.BigIntStats = {
                ...statLive,
                mtimeNs: subMsNs,
                ctimeNs: subMsNs,
              };
              const boundaryCachedAtNs = (floorMs + 2_001n) * 1_000_000n;
              cache.recordCachedSync(
                subMsFile,
                subMsStat,
                liveHex,
                boundaryCachedAtNs,
              );
              yield* cache.flush;
              expect(
                cache.lookupCachedSync(
                  subMsFile,
                  subMsStat,
                  (floorMs + 5_000n) * 1_000_000n,
                ),
              ).toBeNull();

              // Delete goneFile and replace symlinkedFile with a dangling symlink (or dir on Windows):
              // recordFullAudit must prune both non-file/missing paths.
              fs.rmSync(goneFile);
              fs.rmSync(symlinkedFile);
              if (process.platform === "win32") {
                fs.mkdirSync(symlinkedFile);
              } else {
                fs.symlinkSync(path.join(dir, "missing-target"), symlinkedFile);
              }
              yield* cache.recordFullAudit;
              expect(yield* cache.isFullAuditDue()).toBe(false);

              // Still not due after 23 hours; due again at 24 hours.
              yield* TestClock.setTime(
                baseMs + DEFAULT_FULL_AUDIT_INTERVAL_MS - 60_000,
              );
              expect(yield* cache.isFullAuditDue()).toBe(false);
              yield* TestClock.setTime(baseMs + DEFAULT_FULL_AUDIT_INTERVAL_MS);
              expect(yield* cache.isFullAuditDue()).toBe(true);
            }).pipe(
              Effect.provide(
                Layer.mergeAll(
                  DigestCache.makeLayer(dbPath),
                  TestClock.layer(),
                ),
              ),
            );

            yield* run;

            // Verify goneFile, subMsFile, and symlinkedFile were pruned while liveFile remains.
            const inspectDb = new Database(dbPath, { readonly: true });
            const rows = inspectDb
              .query<{ readonly path: string }, []>(
                "SELECT path FROM file_digests",
              )
              .all();
            inspectDb.close();
            expect(rows.map((r) => r.path)).toEqual([path.resolve(liveFile)]);
          }),
        ),
      );
    } finally {
      removeTempDir(dir);
    }
  });

  test("falls back cleanly to read-through hashing when cache path cannot be opened", async () => {
    const dir = makeTempDir("dotfiles-digest-unwritable-");
    try {
      await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const tree = path.join(dir, "tree");
            const unwritableDbPath = path.join(dir, "db-is-a-directory");
            fs.mkdirSync(tree, { recursive: true });
            fs.mkdirSync(unwritableDbPath, { recursive: true });
            const fileA = path.join(tree, "a.txt");
            fs.writeFileSync(fileA, "fallback", "utf8");
            const expectedHex = new Bun.CryptoHasher("sha256")
              .update("fallback")
              .digest("hex");

            const run = Effect.gen(function* () {
              const cache = yield* DigestCache;
              expect(yield* cache.isFullAuditDue()).toBe(true);
              const snap = yield* cache.snapshotTree(tree);
              expect(snap.cacheHits).toBe(0);
              expect(snap.cacheMisses).toBe(1);
              expect(snap.entries[0]?.sha256).toBe(expectedHex);
              yield* cache.recordFullAudit;
              yield* cache.flush;
            }).pipe(Effect.provide(DigestCache.makeLayer(unwritableDbPath)));

            yield* run;
          }),
        ),
      );
    } finally {
      removeTempDir(dir);
    }
  });
});
