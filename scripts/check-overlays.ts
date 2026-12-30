#!/usr/bin/env bun
// Base-relative check for text replacements in setup/packages/*.toml.
// Compares the working tree's setup/ against the PR or branch base revision and requires a
// reviewed reason in tests/overlay-exceptions.json for every added or changed replacement.
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  checkReplacementExceptions,
  loadOverlayExceptions,
  loadSetup,
  resolveRoots,
} from "@dotfiles/core";
import { extractTar } from "@dotfiles/platform";
import { Effect } from "effect";

const REPO_ROOT = path.resolve(import.meta.dir, "..");

export interface CheckOverlaysOptions {
  readonly repoRoot: string;
  readonly baseRef?: string | undefined;
  readonly exceptionsPath: string;
}

function parseArgs(argv: ReadonlyArray<string>): CheckOverlaysOptions {
  let repoRoot = REPO_ROOT;
  let baseRef: string | undefined;
  let exceptionsPath: string | undefined;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--repo" && i + 1 < argv.length) {
      i += 1;
      repoRoot = path.resolve(argv[i] ?? repoRoot);
    } else if (arg === "--base" && i + 1 < argv.length) {
      i += 1;
      baseRef = argv[i];
    } else if (arg === "--exceptions" && i + 1 < argv.length) {
      i += 1;
      exceptionsPath = path.resolve(argv[i] ?? "");
    } else {
      throw new Error(`Unknown or incomplete argument: ${arg ?? ""}`);
    }
  }

  return {
    repoRoot,
    baseRef,
    exceptionsPath:
      exceptionsPath ?? path.join(repoRoot, "tests", "overlay-exceptions.json"),
  };
}

function gitRun(
  repoRoot: string,
  args: ReadonlyArray<string>,
): {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
} {
  const proc = Bun.spawnSync(["git", "-C", repoRoot, ...args], {
    stdout: "pipe",
    stderr: "pipe",
  });
  return {
    exitCode: proc.exitCode ?? 1,
    stdout: new TextDecoder().decode(proc.stdout).trim(),
    stderr: new TextDecoder().decode(proc.stderr).trim(),
  };
}

function resolveCommit(repoRoot: string, ref: string): string | null {
  const res = gitRun(repoRoot, ["rev-parse", "--verify", `${ref}^{commit}`]);
  return res.exitCode === 0 && res.stdout.length > 0 ? res.stdout : null;
}

function resolveMergeBase(repoRoot: string, ref: string): string | null {
  const commit = resolveCommit(repoRoot, ref);
  if (commit === null) {
    return null;
  }
  const head = resolveCommit(repoRoot, "HEAD");
  if (head === null) {
    return commit;
  }
  const mb = gitRun(repoRoot, ["merge-base", commit, head]);
  return mb.exitCode === 0 && mb.stdout.length > 0 ? mb.stdout : commit;
}

function resolveBaseCommit(
  repoRoot: string,
  explicitBase: string | undefined,
): string | null {
  if (explicitBase !== undefined) {
    const resolved = resolveMergeBase(repoRoot, explicitBase);
    if (resolved === null) {
      throw new Error(
        `Base ref "${explicitBase}" could not be resolved in ${repoRoot}`,
      );
    }
    return resolved;
  }

  const ghBase = process.env.GITHUB_BASE_REF?.trim();
  if (ghBase !== undefined && ghBase.length > 0) {
    for (const candidate of [`origin/${ghBase}`, ghBase]) {
      const resolved = resolveMergeBase(repoRoot, candidate);
      if (resolved !== null) {
        return resolved;
      }
    }
    throw new Error(
      `GITHUB_BASE_REF="${ghBase}" could not be resolved in ${repoRoot}; fetch base history first`,
    );
  }

  for (const candidate of ["origin/main", "main"]) {
    const resolved = resolveMergeBase(repoRoot, candidate);
    if (resolved !== null) {
      return resolved;
    }
  }
  for (const fallback of ["HEAD~1", "HEAD"]) {
    const resolved = resolveCommit(repoRoot, fallback);
    if (resolved !== null) {
      return resolved;
    }
  }
  return null;
}

const say = (text: string) => process.stderr.write(`${text}\n`);

export async function runCheckOverlays(
  options: CheckOverlaysOptions,
): Promise<number> {
  const currentSetupDir = path.join(options.repoRoot, "setup");
  if (!fs.existsSync(path.join(currentSetupDir, "setup.toml"))) {
    throw new Error(`Missing setup/setup.toml under ${options.repoRoot}`);
  }
  const exceptions = loadOverlayExceptions(options.exceptionsPath);
  const baseCommit = resolveBaseCommit(options.repoRoot, options.baseRef);
  if (baseCommit === null) {
    say(
      `check-overlays: ${options.repoRoot} has no commit to compare with, so nothing was checked`,
    );
    return 0;
  }

  const scratch = fs.realpathSync(
    fs.mkdtempSync(path.join(os.tmpdir(), "dotfiles-overlays-base-")),
  );
  const tarPath = path.join(scratch, "base-setup.tar");
  const baseTree = path.join(scratch, "tree");
  fs.mkdirSync(baseTree, { recursive: true });
  try {
    const arch = gitRun(options.repoRoot, [
      "archive",
      "--format=tar",
      `--output=${tarPath}`,
      baseCommit,
      "--",
      "setup",
      // The runtime pin replaces no text, and an older commit can hold it in a form that this code no longer reads.
      ":(exclude)setup/codex-runtime.toml",
    ]);
    if (arch.exitCode !== 0) {
      throw new Error(
        `git archive ${baseCommit} -- setup failed: ${arch.stderr}`,
      );
    }
    extractTar(new Uint8Array(fs.readFileSync(tarPath)), baseTree);

    const baseSetupDir = path.join(baseTree, "setup");
    const [baseSetup, currentSetup] = await Effect.runPromise(
      Effect.all(
        [
          loadSetup(
            resolveRoots({
              publicRoot: baseSetupDir,
              publicOnly: true,
              env: process.env,
            }),
          ),
          loadSetup(
            resolveRoots({
              publicRoot: currentSetupDir,
              publicOnly: true,
              env: process.env,
            }),
          ),
        ],
        { concurrency: 2 },
      ),
    );

    const errors = checkReplacementExceptions(
      currentSetup,
      baseSetup,
      exceptions,
    );
    if (errors.length > 0) {
      say(errors.join("\n"));
      return 1;
    }
    return 0;
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true });
  }
}

if (import.meta.main) {
  try {
    const opts = parseArgs(process.argv.slice(2));
    process.exitCode = await runCheckOverlays(opts);
  } catch (error) {
    say(
      `Overlay check stopped: ${error instanceof Error ? error.message : String(error)}`,
    );
    process.exitCode = 2;
  }
}
