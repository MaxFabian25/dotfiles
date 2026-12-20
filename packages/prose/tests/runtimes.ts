import { execFileSync } from "node:child_process";
import * as path from "node:path";

// The skills' scripts ship to machines that may have Node and no Bun, so every
// script test runs on both. Set PROSE_REQUIRE_NODE=1 (CI does) to fail when Node
// is missing instead of testing Bun alone.
export const PROSE_ROOT = path.resolve(import.meta.dirname, "..");

export const SCRIPTS = {
  contrast: path.join(PROSE_ROOT, "plugin/skills/charts/scripts/contrast.mjs"),
  pageWidth: path.join(
    PROSE_ROOT,
    "plugin/skills/charts/scripts/page_width.mjs",
  ),
  scanProse: path.join(
    PROSE_ROOT,
    "plugin/skills/prose/scripts/scan_prose.mjs",
  ),
} as const;

export interface Runtime {
  readonly name: "bun" | "node";
  readonly executable: string;
}

export function nodeExecutable(command: string): string {
  // Resolve version manager shims before tests empty PATH or delete the working directory.
  const executable = execFileSync(
    command,
    ["-p", "process.versions.bun ? '' : process.execPath"],
    { encoding: "utf8", stdio: "pipe", timeout: 5_000 },
  ).trimEnd();
  if (!path.isAbsolute(executable)) {
    throw new Error(`expected Node.js from ${command}`);
  }
  return executable;
}

const node = Bun.which("node");
if (node === null && Bun.env["PROSE_REQUIRE_NODE"] === "1") {
  throw new Error("PROSE_REQUIRE_NODE=1 but node is not on PATH");
}

export const RUNTIMES: ReadonlyArray<Runtime> = [
  { name: "bun", executable: process.execPath },
  ...(node === null
    ? []
    : [{ name: "node" as const, executable: nodeExecutable(node) }]),
];

export interface Run {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
}

export interface RunOptions {
  readonly stdin?: string;
  readonly cwd?: string;
  readonly env?: Record<string, string>;
}

/** Run SCRIPT with ARGS on RUNTIME and wait for it to exit. */
export const runScript = (
  runtime: Runtime,
  script: string,
  args: ReadonlyArray<string>,
  options: RunOptions = {},
): Run => {
  const result = Bun.spawnSync([runtime.executable, script, ...args], {
    stdin: new TextEncoder().encode(options.stdin ?? ""),
    stdout: "pipe",
    stderr: "pipe",
    ...(options.cwd === undefined ? {} : { cwd: options.cwd }),
    ...(options.env === undefined ? {} : { env: options.env }),
  });
  return {
    exitCode: result.exitCode,
    stdout: result.stdout.toString(),
    stderr: result.stderr.toString(),
  };
};
