import { describe, expect, test } from "vite-plus/test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { Effect, Layer } from "effect";
import { TestClock } from "effect/testing";
import { DigestCache } from "../src/index.ts";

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
              const hashedAfterEdit = yield* cache.hashFiles([fileA, fileB]);
              expect(hashedAfterEdit.get(fileA)?.cacheHit).toBe(false);
              expect(hashedAfterEdit.get(fileB)?.cacheHit).toBe(true);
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
});
