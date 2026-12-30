import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { Effect } from "effect";

export const IS_WINDOWS = process.platform === "win32";

/** Host null device usable by Git for Windows (which refuses Node's \\.\nul) and POSIX tools. */
export const NULL_DEVICE = IS_WINDOWS ? "nul" : "/dev/null";

/**
 * Ends a program or a wait that hangs. It says nothing about speed, because on a busy computer a start that takes a
 * second can take minutes. A stand-in that a test has to stop runs longer than this.
 */
export const HANG_MS = 15 * 60_000;

/** Ends a test that hangs. Longer, so that a wait in the test ends first and names what it waited for. */
export const TEST_HANG_MS = 20 * 60_000;

export function joinPath(...segments: ReadonlyArray<string>): string {
  return path.join(...segments);
}

/** Create a temporary directory and return its canonical realpath (resolving macOS /var -> /private/var and Windows 8.3 aliases). */
export function makeTempDir(
  prefix = "dotfiles-test-",
  baseDir: string = os.tmpdir(),
): string {
  const created = fs.mkdtempSync(path.join(baseDir, prefix));
  return fs.realpathSync(created);
}

function walkDirectories(root: string): Array<string> {
  const found = [root];
  try {
    if (!IS_WINDOWS) {
      fs.chmodSync(root, 0o755);
    }
    for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
      if (entry.isDirectory()) {
        found.push(...walkDirectories(path.join(root, entry.name)));
      }
    }
  } catch {
    // Unreadable folders are retried after chmod above on the next walk.
  }
  return found;
}

function isTransientCleanupError(error: unknown): boolean {
  if (typeof error !== "object" || error === null || !("code" in error)) {
    return false;
  }
  return (
    error.code === "EBUSY" ||
    error.code === "EPERM" ||
    error.code === "EACCES" ||
    error.code === "ENOTEMPTY"
  );
}

export interface RemoveTempDirOptions {
  /** Maximum retries on busy/locked Windows handles (defaults to 10). */
  readonly maxRetries?: number | undefined;
  /** Delay between retries in milliseconds (defaults to 50). */
  readonly retryDelayMs?: number | undefined;
  /** Optional removal hook for deterministic busy-cleanup tests. */
  readonly rm?: ((target: string) => void) | undefined;
}

/** Remove a temporary directory, resetting POSIX folder modes and retrying bounded transient busy errors on Windows. */
export function removeTempDir(
  dir: string,
  options?: RemoveTempDirOptions,
): void {
  if (!IS_WINDOWS) {
    for (const folder of walkDirectories(dir)) {
      try {
        fs.chmodSync(folder, 0o755);
      } catch {
        // Ignore entries that disappeared or are non-directories.
      }
    }
  }
  const maxRetries = options?.maxRetries ?? 10;
  const retryDelayMs = options?.retryDelayMs ?? 50;
  const rmFn =
    options?.rm ??
    ((target: string) => {
      fs.rmSync(target, { recursive: true, force: true });
    });
  for (let attempt = 0; ; attempt += 1) {
    try {
      rmFn(dir);
      return;
    } catch (error) {
      if (!isTransientCleanupError(error) || attempt >= maxRetries) {
        throw error;
      }
      Bun.sleepSync(retryDelayMs);
    }
  }
}

export function withTempDir<T>(
  prefix: string,
  use: (dir: string) => T,
  options?: RemoveTempDirOptions,
): T {
  const dir = makeTempDir(prefix);
  try {
    return use(dir);
  } finally {
    removeTempDir(dir, options);
  }
}

export const withTempDirEffect = <A, E, R>(
  prefix: string,
  use: (dir: string) => Effect.Effect<A, E, R>,
  options?: RemoveTempDirOptions,
): Effect.Effect<A, E, R> =>
  Effect.acquireUseRelease(
    Effect.sync(() => makeTempDir(prefix)),
    use,
    (dir) =>
      Effect.sync(() => {
        removeTempDir(dir, options);
      }),
  );

/** Apply a POSIX file mode on non-Windows hosts; no-op on Windows. */
export function setModeIfPosix(filePath: string, mode: number): void {
  if (!IS_WINDOWS) {
    fs.chmodSync(filePath, mode);
  }
}

/** Check whether filePath is an executable file (on Windows, any regular file). */
export function isExecutable(filePath: string): boolean {
  try {
    const stat = fs.statSync(filePath, { throwIfNoEntry: false });
    if (stat === undefined || stat.isDirectory()) {
      return false;
    }
    if (!IS_WINDOWS) {
      fs.accessSync(filePath, fs.constants.X_OK);
    }
    return true;
  } catch {
    return false;
  }
}

/** Look up an executable on PATH (or an explicit PATH string). */
export function findExecutable(
  name: string,
  options?: { readonly path?: string | undefined },
): string | null {
  return options?.path === undefined
    ? Bun.which(name)
    : Bun.which(name, { PATH: options.path });
}

/** Isolated git environment that ignores system and user git config and never prompts. */
export function isolatedGitEnv(
  extra?: Readonly<Record<string, string | undefined>>,
): Record<string, string | undefined> {
  return {
    ...process.env,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: NULL_DEVICE,
    GIT_TERMINAL_PROMPT: "0",
    ...extra,
  };
}
