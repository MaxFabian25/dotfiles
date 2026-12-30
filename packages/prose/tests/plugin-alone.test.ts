import { expect, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { HANG_MS, withTempDirEffect } from "@dotfiles/platform/testing";
import { Effect } from "effect";
import { PROSE_ROOT } from "./runtimes.ts";

// Inside this repository a program finds packages that its users don't have.
const PLUGIN = path.join(PROSE_ROOT, "plugin");
const PROGRAMS = fs
  .globSync("skills/*/scripts/**/*.{js,mjs}", { cwd: PLUGIN })
  .toSorted();
// `bun run` puts a `node` that is Bun in front, because bunfig.toml says `bun = true`.
const NODE = Bun.which("node", {
  PATH: (process.env["PATH"] ?? "")
    .split(path.delimiter)
    .filter((folder) => !path.basename(folder).startsWith("bun-node-"))
    .join(path.delimiter),
});

test("the plugin's programs import only each other and what Bun and Node both have", () => {
  const reader = new Bun.Transpiler({ loader: "js" });
  const imports = PROGRAMS.flatMap((program) =>
    reader
      .scanImports(
        fs
          .readFileSync(path.join(PLUGIN, program), "utf8")
          .replace(/^#!.*/, ""),
      )
      .map(({ path: name }) => `${program} imports ${name}`),
  );
  expect(imports.length).toBeGreaterThan(0);
  expect(
    imports.filter((line) => !/ imports (?:node:|\.\.?\/)/u.test(line)),
  ).toEqual([]);
});

test.each([
  ["Bun", process.execPath, ["--no-env-file", "--no-install"]],
  ["Node", NODE, []],
] as const)(
  "each program of the plugin starts on %s from a folder that has no packages",
  (name, runtime, options) => {
    if (runtime === null) {
      expect(process.env["CI"], `CI needs a real ${name}`).toBeUndefined();
      return;
    }
    return Effect.runPromise(
      withTempDirEffect("prose-alone-", (folder) =>
        Effect.sync(() => {
          fs.cpSync(PLUGIN, folder, { recursive: true });
          const { NODE_PATH: _packages, ...env } = process.env;
          for (const program of PROGRAMS) {
            const run = Bun.spawnSync(
              [runtime, ...options, path.join(folder, program), "--help"],
              { cwd: folder, env, stderr: "pipe", timeout: HANG_MS },
            );
            expect(run.stderr.toString(), program).toBe("");
            expect(run.exitCode, program).toBe(0);
          }
        }),
      ),
    );
  },
);
