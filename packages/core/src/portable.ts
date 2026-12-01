import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { Effect, Schema } from "effect";

/** The words Python's OSError.strerror gives for the errors a pull meets, so a message names a failure as the Python
 * engine named it. */
const STRERROR: Readonly<Record<string, string>> = {
  EACCES: "Permission denied",
  EBUSY: "Device or resource busy",
  EEXIST: "File exists",
  EISDIR: "Is a directory",
  ELOOP: "Too many levels of symbolic links",
  ENOENT: "No such file or directory",
  ENOSPC: "No space left on device",
  ENOTDIR: "Not a directory",
  ENOTEMPTY: "Directory not empty",
  EPERM: "Operation not permitted",
  EROFS: "Read-only file system",
};

interface SystemErrorFields {
  readonly code?: unknown;
  readonly errno?: unknown;
  readonly path?: unknown;
  readonly dest?: unknown;
  readonly message?: unknown;
  readonly syscall?: unknown;
}

/** The calls Python makes through the Windows API, whose OSError there reads `[WinError N] <message>`; open, read and
 * write go through its C runtime and keep `[Errno N]`. */
const WINDOWS_API_CALLS = new Set([
  "rename",
  "unlink",
  "rmdir",
  "mkdir",
  "scandir",
  "stat",
  "lstat",
]);

/** The Windows error behind each libuv code, with FormatMessage's text as Python trims it. libuv maps both
 * ERROR_FILE_NOT_FOUND and ERROR_PATH_NOT_FOUND to ENOENT; the first is the one a missing file gives. */
const WINDOWS_ERRORS: Readonly<Record<string, readonly [number, string]>> = {
  EACCES: [5, "Access is denied"],
  EBUSY: [
    32,
    "The process cannot access the file because it is being used by another process",
  ],
  EEXIST: [183, "Cannot create a file when that file already exists"],
  ENOENT: [2, "The system cannot find the file specified"],
  ENOTEMPTY: [145, "The directory is not empty"],
};

function fields(error: unknown): SystemErrorFields {
  return typeof error === "object" && error !== null ? error : {};
}

/** The error's code, such as "ENOENT", or "". */
export function errorCodeOf(error: unknown): string {
  const code = fields(error).code;
  return typeof code === "string" ? code : "";
}

/** Python's errno numbers on Windows, from its C runtime. An error there carries libuv's own numbers, such as 4048. */
const WINDOWS_ERRNO: Readonly<Record<string, number>> = {
  EACCES: 13,
  EBUSY: 16,
  EEXIST: 17,
  EISDIR: 21,
  ELOOP: 10062,
  ENOENT: 2,
  ENOSPC: 28,
  ENOTDIR: 20,
  ENOTEMPTY: 41,
  EPERM: 1,
  EROFS: 30,
};

/** The code Python gives the error: libuv names Windows' access denied EPERM, and Python names it EACCES. */
function pythonCode(error: unknown): string {
  const code = errorCodeOf(error);
  return process.platform === "win32" && code === "EPERM" ? "EACCES" : code;
}

/** What Python's OSError.strerror says for this error, such as "Permission denied". */
export function strerror(error: unknown): string {
  const known = STRERROR[pythonCode(error)];
  if (known !== undefined) {
    return known;
  }
  const message = fields(error).message;
  return typeof message === "string" ? message : String(error);
}

/** The error as str(OSError) gives it in Python: `[Errno 13] Permission denied: '/path'`, the path as repr writes it. */
export function osErrorText(error: unknown): string {
  const { errno, path: where, dest, syscall } = fields(error);
  const code = pythonCode(error);
  if (typeof errno !== "number" || STRERROR[code] === undefined) {
    return strerror(error);
  }
  const quoted = (value: string) => `'${value.replaceAll("\\", "\\\\")}'`;
  const named =
    typeof where === "string"
      ? `: ${quoted(where)}${typeof dest === "string" ? ` -> ${quoted(dest)}` : ""}`
      : "";
  const windows = WINDOWS_ERRORS[code];
  if (
    process.platform === "win32" &&
    typeof syscall === "string" &&
    WINDOWS_API_CALLS.has(syscall) &&
    windows !== undefined
  ) {
    return `[WinError ${String(windows[0])}] ${windows[1]}${named}`;
  }
  const number =
    process.platform === "win32" ? WINDOWS_ERRNO[code] : Math.abs(errno);
  return `[Errno ${String(number)}] ${strerror(error)}${named}`;
}

/** Text as Python's write_text writes it: on Windows each line end becomes CRLF. */
export function textModeLines(text: string): string {
  return process.platform === "win32" ? text.replaceAll("\n", "\r\n") : text;
}

/** What Python's portable.exclusive_lock raises while another run holds the lock: flock's EWOULDBLOCK, or on Windows
 * its own message. */
export function lockHeldText(lockPath: string): string {
  if (process.platform === "win32") {
    return `Another run holds ${lockPath}`;
  }
  return `[Errno ${process.platform === "darwin" ? "35" : "11"}] Resource temporarily unavailable`;
}

/** A move Windows still refused after while_held's last attempt, as portable.StillHeld: its text is the last
 * refusal's. */
export class StillHeldError extends Schema.TaggedError<
  StillHeldError,
  { readonly brand: unique symbol }
>()("StillHeldError", {
  message: Schema.String,
  attempts: Schema.Finite,
  waited: Schema.Finite,
}) {}

/** How while_held waits: Windows refuses to move a folder or replace a file another process holds open, and only
 * there is a refusal tried again. */
export interface HeldRetries {
  readonly retries: boolean;
  readonly attempts: number;
  readonly delaySeconds: number;
}

export const HELD_RETRIES: HeldRetries = {
  retries: process.platform === "win32",
  attempts: 20,
  delaySeconds: 0.25,
};

const REFUSALS = new Set(["EACCES", "EPERM", "EBUSY"]);

/** portable.while_held: move, run again while Windows refuses it. beforeRetry runs before each further attempt, and
 * whatever it throws ends the attempts. */
export function whileHeld<T>(
  move: () => T,
  beforeRetry?: () => void,
  retries: HeldRetries = HELD_RETRIES,
): T {
  for (let attempt = 0; ; attempt += 1) {
    try {
      return move();
    } catch (error) {
      if (!retries.retries || !REFUSALS.has(errorCodeOf(error))) {
        throw error;
      }
      if (attempt >= retries.attempts - 1) {
        throw new StillHeldError({
          message: osErrorText(error),
          attempts: retries.attempts,
          waited: retries.delaySeconds * attempt,
        });
      }
      Bun.sleepSync(retries.delaySeconds * 1000);
      beforeRetry?.();
    }
  }
}

const MKDTEMP_LETTERS = "abcdefghijklmnopqrstuvwxyz0123456789_";

/** portable.staging_folder: a new folder under folder to build a tree in that is then renamed into place, named
 * prefix plus what Python's tempfile.mkdtemp adds, owner-only; on Windows, with the folder's own access rules. */
export function stagingFolder(prefix: string, folder: string): string {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    const suffix =
      process.platform === "win32"
        ? crypto.randomBytes(4).toString("hex")
        : Array.from(
            crypto.randomBytes(8),
            (byte) => MKDTEMP_LETTERS[byte % MKDTEMP_LETTERS.length],
          ).join("");
    const candidate = path.join(folder, `${prefix}${suffix}`);
    try {
      if (process.platform === "win32") {
        fs.mkdirSync(candidate);
      } else {
        fs.mkdirSync(candidate, { mode: 0o700 });
      }
      return candidate;
    } catch (error) {
      if (errorCodeOf(error) !== "EEXIST") {
        throw error;
      }
    }
  }
  throw Object.assign(
    new Error(`No free staging folder name under ${folder}`),
    { code: "EEXIST" },
  );
}

/** The folder that holds the pull's lock, receipt and records, as mise_tools.state_folder gives it. */
export function stateFolder(home: string): string {
  return path.join(home, ".local", "state", "dotfiles");
}

/** `~/relative` for a path under home, else the path itself. */
export function homeRelative(home: string, target: string): string {
  const relative = path.relative(home, target);
  return relative !== "" &&
    !relative.startsWith("..") &&
    !path.isAbsolute(relative)
    ? `~/${relative.split(path.sep).join("/")}`
    : target;
}

/** The wall clock to the microsecond, as Python's datetime.now() reads it. Effect's default Clock anchors its
 * nanoseconds at Date.now(), which counts whole milliseconds, so the first stamp a process took from it ended in 000. */
export const wallClockNanos = Effect.sync(
  () =>
    BigInt(Math.floor((performance.timeOrigin + performance.now()) * 1000)) *
    1000n,
);

/** A UTC stamp as Python's strftime('%Y%m%dT%H%M%S%fZ') writes one, to the microsecond, from wallClockNanos.
 * Two writers that start a moment apart, such as the home files and the Windows hooks of one pull, get two folders. */
export function utcStamp(epochNanos: bigint): string {
  const iso = new Date(Number(epochNanos / 1_000_000n)).toISOString();
  const digits = iso.replace(/[-:]/gu, "").slice(0, 15);
  const micros = String((epochNanos / 1000n) % 1_000_000n).padStart(6, "0");
  return `${digits}${micros}Z`;
}

/** The user name as Python's getpass.getuser() reads it. */
export function userName(
  env: Readonly<Record<string, string | undefined>>,
): string {
  for (const variable of ["LOGNAME", "USER", "LNAME", "USERNAME"]) {
    const value = env[variable];
    if (value !== undefined && value !== "") {
      return value;
    }
  }
  return os.userInfo().username;
}

/** Bytes as Python's bytes.decode('utf-8') reads them: invalid UTF-8 throws, and a byte order mark stays a character. */
export function utf8(bytes: Uint8Array): string {
  return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(
    bytes,
  );
}
