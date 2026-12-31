import { expect, test } from "bun:test";
import * as path from "node:path";

const PROGRAM = path.join(import.meta.dir, "../src/install-rehearsal.ts");

// What an installation shows, `bun run install:rehearse` checks with real programs. These end before one starts.
test.each<[string, ReadonlyArray<string>, string]>([
  ["an unknown option", ["--privat", "x"], "usage: "],
  ["an option without its value", ["--public"], "usage: "],
  ["a private half without its profile", ["--private", "x"], "usage: "],
  [
    "a release that Git doesn't have",
    ["--public-base", "HEAD", "--public-head", "0".repeat(40)],
    "Install rehearsal stopped: git fetch",
  ],
])("%s ends the rehearsal with 2, and never as a pass", (_, args, said) => {
  const ended = Bun.spawnSync([
    process.execPath,
    "--no-env-file",
    PROGRAM,
    ...args,
  ]);
  expect(ended.stderr.toString()).toContain(said);
  expect(ended.exitCode).toBe(2);
});
