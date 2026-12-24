import { expect, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { withTempDirEffect } from "@dotfiles/platform/testing";
import { Effect } from "effect";
import { PROSE_ROOT } from "./runtimes.ts";

const PROGRAMS = fs
  .globSync("skills/*/scripts/*.mjs", { cwd: path.join(PROSE_ROOT, "plugin") })
  .toSorted();
const NODE = Bun.which("node");

// Inside this repository a program finds packages that its users don't have.
test.each([
  ["Bun", [process.execPath, "--no-env-file", "--no-install"]],
  ...(NODE === null ? [] : ([["Node", [NODE]]] as const)),
] as const)(
  "each program of the plugin starts on %s from a folder that has no packages",
  (_, runtime) =>
    Effect.runPromise(
      withTempDirEffect("prose-alone-", (folder) =>
        Effect.sync(() => {
          fs.cpSync(path.join(PROSE_ROOT, "plugin"), folder, {
            recursive: true,
          });
          const { NODE_PATH: _packages, ...env } = process.env;
          for (const program of PROGRAMS) {
            const run = Bun.spawnSync(
              [...runtime, path.join(folder, program), "--help"],
              { cwd: folder, env, stderr: "pipe" },
            );
            expect(run.stderr.toString(), program).toBe("");
            expect(run.exitCode, program).toBe(0);
          }
          expect(PROGRAMS).toContain(
            path.join("skills", "prose", "scripts", "scan_prose.mjs"),
          );
        }),
      ),
    ),
);
