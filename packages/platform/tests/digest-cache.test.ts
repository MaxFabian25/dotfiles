import { describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { Clock, DateTime, Effect } from "effect";
import { DigestCache } from "../src/index.ts";

describe("DigestCache (bigint statSync + racy-git guard)", () => {
  test("hits SQLite stat cache on unchanged files, invalidates on edit, and supports full audit", () =>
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
          const nowMs = yield* Clock.currentTimeMillis;
          const past = DateTime.toDateUtc(DateTime.makeUnsafe(nowMs - 10_000));
          fs.utimesSync(fileA, past, past);
          fs.utimesSync(fileB, past, past);

          try {
            const run = Effect.gen(function* () {
              const cache = yield* DigestCache;
              const cold = yield* cache.snapshotTree(tree);
              expect(cold.entries.length).toBe(2);
              expect(cold.cacheHits).toBe(0);
              expect(cold.cacheMisses).toBe(2);

              const warm = yield* cache.snapshotTree(tree);
              expect(warm.sha256).toBe(cold.sha256);
              expect(warm.cacheHits).toBe(2);
              expect(warm.cacheMisses).toBe(0);

              const full = yield* cache.snapshotTree(tree, { full: true });
              expect(full.sha256).toBe(cold.sha256);
              expect(full.cacheHits).toBe(0);
              expect(full.cacheMisses).toBe(2);

              fs.writeFileSync(fileA, "hello-changed", "utf8");
              const afterEdit = yield* cache.snapshotTree(tree);
              expect(afterEdit.sha256).not.toBe(cold.sha256);
              expect(afterEdit.cacheHits).toBe(1);
              expect(afterEdit.cacheMisses).toBe(1);
            }).pipe(Effect.provide(DigestCache.makeLayer(dbPath)));

            yield* run;
          } finally {
            fs.rmSync(dir, { recursive: true, force: true });
          }
        }),
      ),
    ));
});
