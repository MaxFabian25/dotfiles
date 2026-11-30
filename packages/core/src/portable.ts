import * as os from "node:os";
import * as path from "node:path";
import { Effect } from "effect";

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
  readonly message?: unknown;
}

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
  const { errno, path: where } = fields(error);
  const code = pythonCode(error);
  if (typeof errno !== "number" || STRERROR[code] === undefined) {
    return strerror(error);
  }
  const number =
    process.platform === "win32" ? WINDOWS_ERRNO[code] : Math.abs(errno);
  const named =
    typeof where === "string" ? `: '${where.replaceAll("\\", "\\\\")}'` : "";
  return `[Errno ${String(number)}] ${strerror(error)}${named}`;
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
