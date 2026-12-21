import * as path from "node:path";

// The shipped Prose helper scripts run on Bun in this workspace.
export const PROSE_ROOT = path.resolve(import.meta.dir, "..");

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
  readonly name: "bun";
  readonly executable: string;
}

export const RUNTIMES: ReadonlyArray<Runtime> = [
  { name: "bun", executable: process.execPath },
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
    exitCode: result.exitCode ?? 1,
    stdout: result.stdout.toString(),
    stderr: result.stderr.toString(),
  };
};
