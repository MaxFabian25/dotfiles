import { describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import * as fs from "node:fs";
import * as path from "node:path";
import { DigestCache } from "@dotfiles/platform";
import type { FileDigestCache } from "@dotfiles/platform";
import { makeTempDir, removeTempDir } from "@dotfiles/platform/testing";
import { Effect, Layer } from "effect";
import { TestClock } from "effect/testing";
import { DeviceRoots } from "../src/host-state.ts";
import {
  claudeCacheImage,
  codexVersionImage,
  image,
} from "../src/installed-image.ts";
import type { ImageCacheOptions } from "../src/installed-image.ts";

function countingCache(inner: FileDigestCache) {
  let hits = 0;
  let misses = 0;
  const wrapped: FileDigestCache = {
    lookupCachedSync: (filePath, stat, nowNs) => {
      const hit = inner.lookupCachedSync(filePath, stat, nowNs);
      if (hit !== null) hits += 1;
      return hit;
    },
    recordCachedSync: (filePath, stat, sha256, cachedAtNs) => {
      misses += 1;
      inner.recordCachedSync(filePath, stat, sha256, cachedAtNs);
    },
  };
  return {
    cache: wrapped,
    counts: () => ({ hits, misses }),
    reset: () => {
      hits = 0;
      misses = 0;
    },
  };
}

describe("installed-image and DeviceRoots.treeDigestSync with DigestCache", () => {
  test("matches uncached output, serves warm reads from cache, and bypasses cache on full audit", async () => {
    const dir = makeTempDir("dotfiles-image-cache-");
    try {
      await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const pluginDir = path.join(dir, "plugin");
            const dbPath = path.join(dir, "digest-cache.sqlite");
            fs.mkdirSync(path.join(pluginDir, "skills", "demo"), {
              recursive: true,
            });
            const fileA = path.join(pluginDir, "plugin.json");
            const fileB = path.join(pluginDir, "skills", "demo", "SKILL.md");
            const runtimeMarker = path.join(pluginDir, ".in_use");
            fs.writeFileSync(fileA, '{"name":"demo"}\n', "utf8");
            fs.writeFileSync(fileB, "---\nname: demo\n---\n", "utf8");
            fs.writeFileSync(runtimeMarker, "lease", "utf8");
            const statA = fs.lstatSync(fileA, { bigint: true });
            const statB = fs.lstatSync(fileB, { bigint: true });
            const statMarker = fs.lstatSync(runtimeMarker, { bigint: true });
            const newestNs = [
              statA.ctimeNs,
              statB.ctimeNs,
              statMarker.ctimeNs,
            ].reduce((a, b) => (a > b ? a : b));
            const safeMs = Number(newestNs / 1_000_000n) + 5_000;
            const safeNs = BigInt(safeMs) * 1_000_000n;

            const uncachedImage = image(pluginDir);
            const uncachedClaude = claudeCacheImage(pluginDir);
            const uncachedCodex = codexVersionImage(pluginDir);
            const roots = DeviceRoots.current({ home: dir, engine: dir });
            const uncachedTree = roots.treeDigestSync(pluginDir);

            const run = Effect.gen(function* () {
              const rawCache = yield* DigestCache;
              yield* TestClock.setTime(safeMs);
              const counted = countingCache(rawCache);
              const opts: ImageCacheOptions = {
                cache: counted.cache,
                full: false,
                nowNs: safeNs,
              };

              // Cold pass populates cache and matches uncached output exactly.
              expect(image(pluginDir, null, "toml", opts)).toEqual(
                uncachedImage,
              );
              expect(counted.counts()).toEqual({ hits: 0, misses: 3 });
              yield* rawCache.flush;

              // Warm pass serves every file from cache without reading bytes again.
              counted.reset();
              expect(image(pluginDir, null, "toml", opts)).toEqual(
                uncachedImage,
              );
              expect(counted.counts()).toEqual({ hits: 3, misses: 0 });

              counted.reset();
              expect(claudeCacheImage(pluginDir, opts)).toEqual(uncachedClaude);
              expect(counted.counts()).toEqual({ hits: 2, misses: 0 });

              counted.reset();
              expect(codexVersionImage(pluginDir, opts)).toEqual(uncachedCodex);
              expect(counted.counts()).toEqual({ hits: 3, misses: 0 });

              counted.reset();
              expect(roots.treeDigestSync(pluginDir, opts)).toBe(uncachedTree);
              expect(counted.counts()).toEqual({ hits: 2, misses: 0 });

              // Symlinked file inside a tree digested by DeviceRoots.treeDigestSync populates and hits cache.
              if (process.platform !== "win32") {
                const symlinkTree = path.join(dir, "symlink-tree");
                fs.mkdirSync(symlinkTree, { recursive: true });
                fs.symlinkSync(fileA, path.join(symlinkTree, "linked.json"));
                const expectedSymTree = roots.treeDigestSync(symlinkTree);
                counted.reset();
                expect(roots.treeDigestSync(symlinkTree, opts)).toBe(
                  expectedSymTree,
                );
                expect(counted.counts()).toEqual({ hits: 0, misses: 1 });
                yield* rawCache.flush;
                counted.reset();
                expect(roots.treeDigestSync(symlinkTree, opts)).toBe(
                  expectedSymTree,
                );
                expect(counted.counts()).toEqual({ hits: 1, misses: 0 });
              }

              // Full audit forces fresh reads for every file.
              counted.reset();
              expect(
                image(pluginDir, null, "toml", { ...opts, full: true }),
              ).toEqual(uncachedImage);
              expect(counted.counts()).toEqual({ hits: 0, misses: 3 });

              counted.reset();
              expect(
                roots.treeDigestSync(pluginDir, { ...opts, full: true }),
              ).toBe(uncachedTree);
              expect(counted.counts()).toEqual({ hits: 0, misses: 2 });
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

  test("catches planted mistakes through image(): same-size/same-mtime edit, swap, damaged DB, older DB version", async () => {
    const dir = makeTempDir("dotfiles-image-planted-");
    try {
      await Effect.runPromise(
        Effect.gen(function* () {
          const pluginDir = path.join(dir, "plugin");
          const dbPath = path.join(dir, "digest-cache.sqlite");
          fs.mkdirSync(pluginDir, { recursive: true });
          const fileA = path.join(pluginDir, "a.txt");
          const fileB = path.join(pluginDir, "b.txt");
          fs.writeFileSync(fileA, "alpha", "utf8");
          fs.writeFileSync(fileB, "bravo", "utf8");
          const pinnedSec = 1_700_000_000;
          fs.utimesSync(fileA, pinnedSec, pinnedSec);
          fs.utimesSync(fileB, pinnedSec, pinnedSec);
          const origA = fs.lstatSync(fileA, { bigint: true });
          const origB = fs.lstatSync(fileB, { bigint: true });
          const baseMs =
            Number(
              (origA.ctimeNs > origB.ctimeNs ? origA.ctimeNs : origB.ctimeNs) /
                1_000_000n,
            ) + 5_000;

          const readWithCache = (nowMs: number) =>
            Effect.scoped(
              Effect.gen(function* () {
                const rawCache = yield* DigestCache;
                yield* TestClock.setTime(nowMs);
                const counted = countingCache(rawCache);
                const img = image(pluginDir, null, "toml", {
                  cache: counted.cache,
                  full: false,
                  nowNs: BigInt(nowMs) * 1_000_000n,
                });
                yield* rawCache.flush;
                return { img, counts: counted.counts() };
              }).pipe(
                Effect.provide(
                  Layer.mergeAll(
                    DigestCache.makeLayer(dbPath),
                    TestClock.layer(),
                  ),
                ),
              ),
            );

          const initial = yield* readWithCache(baseMs);
          expect(initial.counts).toEqual({ hits: 0, misses: 2 });
          expect(initial.img).toEqual(image(pluginDir));

          const warm = yield* readWithCache(baseMs);
          expect(warm.counts).toEqual({ hits: 2, misses: 0 });

          // 1. Changed file keeping exact size and exact mtimeNs (ctime advances).
          fs.writeFileSync(fileA, "ALPHA", "utf8");
          fs.utimesSync(fileA, pinnedSec, pinnedSec);
          const afterEditStat = fs.lstatSync(fileA, { bigint: true });
          expect(afterEditStat.size).toBe(origA.size);
          expect(afterEditStat.mtimeNs).toBe(origA.mtimeNs);
          if (afterEditStat.ctimeNs !== origA.ctimeNs) {
            const editMs = Number(afterEditStat.ctimeNs / 1_000_000n) + 5_000;
            const afterEdit = yield* readWithCache(editMs);
            expect(afterEdit.counts).toEqual({ hits: 1, misses: 1 });
            expect(afterEdit.img).toEqual(image(pluginDir));
            expect(afterEdit.img).not.toEqual(initial.img);
          }

          // 2. Swapped files via rename.
          const beforeSwap = yield* readWithCache(baseMs + 20_000);
          const swapTmp = path.join(dir, "swap");
          fs.renameSync(fileA, swapTmp);
          fs.renameSync(fileB, fileA);
          fs.renameSync(swapTmp, fileB);
          const swapStat = fs.lstatSync(fileA, { bigint: true });
          const swapMs = Math.max(
            baseMs + 30_000,
            Number(swapStat.ctimeNs / 1_000_000n) + 5_000,
          );
          const afterSwap = yield* readWithCache(swapMs);
          expect(afterSwap.counts).toEqual({ hits: 0, misses: 2 });
          expect(afterSwap.img).toEqual(image(pluginDir));
          expect(afterSwap.img).not.toEqual(beforeSwap.img);

          // 3. Damaged cache DB file.
          fs.writeFileSync(dbPath, "damaged-bytes", "utf8");
          const afterDamaged = yield* readWithCache(swapMs);
          expect(afterDamaged.counts).toEqual({ hits: 0, misses: 2 });
          expect(afterDamaged.img).toEqual(image(pluginDir));

          // 4. Older schema version with poisoned checksum.
          fs.rmSync(dbPath, { force: true });
          fs.rmSync(`${dbPath}-wal`, { force: true });
          fs.rmSync(`${dbPath}-shm`, { force: true });
          const curA = fs.lstatSync(fileA, { bigint: true });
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
              curA.size.toString(),
              curA.mtimeNs.toString(),
              curA.ctimeNs.toString(),
              curA.ino.toString(),
              "f".repeat(64),
              String(BigInt(swapMs) * 1_000_000n),
            );
          oldDb.close();
          const afterOlder = yield* readWithCache(swapMs);
          expect(afterOlder.counts).toEqual({ hits: 0, misses: 2 });
          expect(afterOlder.img).toEqual(image(pluginDir));
        }),
      );
    } finally {
      removeTempDir(dir);
    }
  });
});
