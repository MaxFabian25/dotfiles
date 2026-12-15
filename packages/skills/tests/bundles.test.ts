import { expect, test } from "bun:test";
import * as path from "node:path";

const REPO = path.resolve(import.meta.dir, "../../..");

// Every skill runs the bundle it ships, so a bundle that differs from its source would run code nobody reviewed.
test("each committed skill bundle matches a fresh build of packages/skills/src", () => {
  const done = Bun.spawnSync(
    [
      process.execPath,
      "--no-env-file",
      path.join(REPO, "scripts/build-skills.ts"),
      "--check",
    ],
    { cwd: REPO, stdout: "pipe", stderr: "pipe" },
  );
  expect(done.stderr.toString()).toBe("");
  expect(done.exitCode).toBe(0);
}, 120_000);

test("refresh --check verifies both skill bundles and owned locks without writing", () => {
  const done = Bun.spawnSync(
    [
      process.execPath,
      "--no-env-file",
      path.join(REPO, "scripts/refresh.ts"),
      "--check",
      "--public-only",
    ],
    { cwd: REPO, stdout: "pipe", stderr: "pipe" },
  );
  expect(done.stderr.toString()).toBe("");
  expect(done.exitCode).toBe(0);
}, 120_000);
