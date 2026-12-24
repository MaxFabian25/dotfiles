import { dlopen, FFIType, ptr } from "bun:ffi";
import * as fs from "node:fs";
import * as path from "node:path";
import { Clock, Context, Effect, Layer, Option, Schema } from "effect";
import { jsonText } from "./plain-json.ts";

export class LockHeldError extends Schema.TaggedError<
  LockHeldError,
  { readonly brand: unique symbol }
>()("LockHeldError", {
  lockPath: Schema.String,
  message: Schema.String,
}) {}

export class LockIoError extends Schema.TaggedError<
  LockIoError,
  { readonly brand: unique symbol }
>()("LockIoError", {
  lockPath: Schema.String,
  message: Schema.String,
}) {}

export type ProcessLockError = LockHeldError | LockIoError;

const LOCK_SH = 1;
const LOCK_EX = 2;
const LOCK_NB = 4;
const LOCK_UN = 8;

const GENERIC_READ = 0x80000000;
const GENERIC_WRITE = 0x40000000;
const FILE_SHARE_READ = 0x00000001;
const FILE_SHARE_WRITE = 0x00000002;
const OPEN_EXISTING = 3;
const OPEN_ALWAYS = 4;
const FILE_ATTRIBUTE_NORMAL = 0x80;
const LOCKFILE_FAIL_IMMEDIATELY = 0x00000001;
const LOCKFILE_EXCLUSIVE_LOCK = 0x00000002;
const INVALID_HANDLE_VALUE = -1n;
const ERROR_FILE_NOT_FOUND = 2;
const ERROR_PATH_NOT_FOUND = 3;

interface NativeLockHandle {
  readonly release: () => void;
}

export interface PosixFlockLibrary {
  readonly symbols: {
    readonly flock: (fd: number, operation: number) => number;
  };
}

let cachedPosixLib: PosixFlockLibrary | null = null;

const LINUX_LIBC_CANDIDATES: ReadonlyArray<string> = [
  "libc.so.6",
  "libc.musl-x86_64.so.1",
  "libc.musl-aarch64.so.1",
  "libc.so",
];

export function resolvePosixFlock(
  platform: NodeJS.Platform,
  openLib: (libName: string) => PosixFlockLibrary,
): PosixFlockLibrary {
  const candidates =
    platform === "darwin" ? ["libSystem.B.dylib"] : LINUX_LIBC_CANDIDATES;
  const failures: Array<string> = [];
  for (const libName of candidates) {
    try {
      return openLib(libName);
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      failures.push(`${libName}: ${detail}`);
    }
  }
  throw new Error(
    `Failed to load flock from any libc candidate (${failures.join("; ")})`,
  );
}

function getPosixFlock() {
  if (cachedPosixLib !== null) {
    return cachedPosixLib.symbols.flock;
  }
  cachedPosixLib = resolvePosixFlock(process.platform, (libName) =>
    dlopen(libName, {
      flock: { args: [FFIType.i32, FFIType.i32], returns: FFIType.i32 },
    }),
  );
  return cachedPosixLib.symbols.flock;
}

let cachedWinLib: {
  readonly symbols: {
    readonly CreateFileW: (
      fileName: ReturnType<typeof ptr>,
      desiredAccess: number,
      shareMode: number,
      securityAttributes: number,
      creationDisposition: number,
      flagsAndAttributes: number,
      templateFile: number,
    ) => bigint;
    readonly LockFileEx: (
      handle: bigint,
      flags: number,
      reserved: number,
      numberOfBytesToLockLow: number,
      numberOfBytesToLockHigh: number,
      overlapped: ReturnType<typeof ptr>,
    ) => boolean;
    readonly UnlockFileEx: (
      handle: bigint,
      reserved: number,
      numberOfBytesToUnlockLow: number,
      numberOfBytesToUnlockHigh: number,
      overlapped: ReturnType<typeof ptr>,
    ) => boolean;
    readonly CloseHandle: (handle: bigint) => boolean;
    readonly OpenProcess: (
      desiredAccess: number,
      inheritHandle: number,
      processId: number,
    ) => bigint;
    readonly GetExitCodeProcess: (
      handle: bigint,
      exitCode: ReturnType<typeof ptr>,
    ) => boolean;
    readonly GetProcessTimes: (
      handle: bigint,
      creation: ReturnType<typeof ptr>,
      exit: ReturnType<typeof ptr>,
      kernel: ReturnType<typeof ptr>,
      user: ReturnType<typeof ptr>,
    ) => boolean;
    readonly GetLastError: () => number;
  };
} | null = null;

function getWinKernel32() {
  if (cachedWinLib !== null) {
    return cachedWinLib.symbols;
  }
  cachedWinLib = dlopen("kernel32.dll", {
    CreateFileW: {
      args: [
        FFIType.ptr,
        FFIType.u32,
        FFIType.u32,
        FFIType.ptr,
        FFIType.u32,
        FFIType.u32,
        FFIType.ptr,
      ],
      returns: FFIType.i64,
    },
    LockFileEx: {
      args: [
        FFIType.i64,
        FFIType.u32,
        FFIType.u32,
        FFIType.u32,
        FFIType.u32,
        FFIType.ptr,
      ],
      returns: FFIType.bool,
    },
    UnlockFileEx: {
      args: [FFIType.i64, FFIType.u32, FFIType.u32, FFIType.u32, FFIType.ptr],
      returns: FFIType.bool,
    },
    CloseHandle: {
      args: [FFIType.i64],
      returns: FFIType.bool,
    },
    OpenProcess: {
      args: [FFIType.u32, FFIType.i32, FFIType.u32],
      returns: FFIType.i64,
    },
    GetExitCodeProcess: {
      args: [FFIType.i64, FFIType.ptr],
      returns: FFIType.bool,
    },
    GetProcessTimes: {
      args: [FFIType.i64, FFIType.ptr, FFIType.ptr, FFIType.ptr, FFIType.ptr],
      returns: FFIType.bool,
    },
    GetLastError: {
      args: [],
      returns: FFIType.u32,
    },
  });
  return cachedWinLib.symbols;
}

function acquireNativeLock(rawLockPath: string): NativeLockHandle {
  const lockPath = path.resolve(rawLockPath);
  fs.mkdirSync(path.dirname(lockPath), { recursive: true });
  if (process.platform === "win32") {
    const k32 = getWinKernel32();
    const wideName = Buffer.from(`${lockPath}\0`, "utf16le");
    const handle = k32.CreateFileW(
      ptr(wideName),
      GENERIC_READ | GENERIC_WRITE,
      FILE_SHARE_READ | FILE_SHARE_WRITE,
      0,
      OPEN_ALWAYS,
      FILE_ATTRIBUTE_NORMAL,
      0,
    );
    if (handle === INVALID_HANDLE_VALUE || handle === 0n) {
      throw new LockIoError({
        lockPath,
        message: `CreateFileW failed for ${lockPath}`,
      });
    }
    const overlapped = new Uint8Array(32);
    const locked = k32.LockFileEx(
      handle,
      LOCKFILE_EXCLUSIVE_LOCK | LOCKFILE_FAIL_IMMEDIATELY,
      0,
      1,
      0,
      ptr(overlapped),
    );
    if (!locked) {
      k32.CloseHandle(handle);
      throw new LockHeldError({
        lockPath,
        message: `Another process holds ${lockPath}`,
      });
    }
    return {
      release: () => {
        try {
          k32.UnlockFileEx(handle, 0, 1, 0, ptr(overlapped));
        } finally {
          k32.CloseHandle(handle);
        }
      },
    };
  }

  const flock = getPosixFlock();
  const fd = fs.openSync(lockPath, "a+");
  const rc = flock(fd, LOCK_EX | LOCK_NB);
  if (rc !== 0) {
    fs.closeSync(fd);
    throw new LockHeldError({
      lockPath,
      message: `Another process holds ${lockPath}`,
    });
  }
  return {
    release: () => {
      try {
        flock(fd, LOCK_UN);
      } finally {
        fs.closeSync(fd);
      }
    },
  };
}

const PROCESS_QUERY_LIMITED_INFORMATION = 0x1000;
const STILL_ACTIVE = 259;

const ERROR_INVALID_PARAMETER = 87;

/** What Windows says of a process: gone, running since a creation time in 100-nanosecond steps, or running with no
 * time this user may read, as Python's portable._windows_start tells them apart. Only ERROR_INVALID_PARAMETER means no
 * process has the PID. Any other failure, such as ERROR_ACCESS_DENIED for an elevated process of the same user seen
 * from an unelevated one, or for a SYSTEM process, leaves a process that runs. */
type WindowsProcess =
  | { readonly kind: "gone" }
  | { readonly kind: "unreadable" }
  | { readonly kind: "running"; readonly start: string };

function windowsProcess(pid: number): WindowsProcess {
  const k32 = getWinKernel32();
  const handle = k32.OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid);
  if (handle === 0n) {
    return k32.GetLastError() === ERROR_INVALID_PARAMETER
      ? { kind: "gone" }
      : { kind: "unreadable" };
  }
  try {
    const code = new Uint32Array(1);
    const times = [0, 1, 2, 3].map(() => new Uint32Array(2));
    const [creation, exit, kernel, user] = times.map((time) => ptr(time));
    if (
      creation === undefined ||
      exit === undefined ||
      kernel === undefined ||
      user === undefined ||
      !k32.GetExitCodeProcess(handle, ptr(code)) ||
      !k32.GetProcessTimes(handle, creation, exit, kernel, user)
    ) {
      return { kind: "unreadable" };
    }
    // An open handle keeps an ended process's record.
    if (code[0] !== STILL_ACTIVE) {
      return { kind: "gone" };
    }
    const [low = 0, high = 0] = times[0] ?? [];
    return {
      kind: "running",
      start: ((BigInt(high) << 32n) | BigInt(low)).toString(),
    };
  } finally {
    k32.CloseHandle(handle);
  }
}

function linuxStart(pid: number): string | null {
  try {
    const stat = fs.readFileSync(`/proc/${String(pid)}/stat`, "utf8");
    const fields = stat
      .slice(stat.lastIndexOf(")") + 1)
      .trim()
      .split(/\s+/u);
    return fields[19] ?? null;
  } catch {
    return null;
  }
}

/** This process's start time as Python's portable.process_start gives it: field 22 of /proc/self/stat on Linux, the
 * creation time on Windows, null elsewhere. A holder note from either engine names its writer the same way. */
export function processStart(): string | null {
  if (process.platform !== "win32") {
    return linuxStart(process.pid);
  }
  const own = windowsProcess(process.pid);
  return own.kind === "running" ? own.start : null;
}

let procShowsHostCache: boolean | null = null;

/** Whether /proc lists this machine's processes. A sandbox with its own PID namespace mounts a /proc whose PID 1 is
 * its own launcher, and that /proc hides every process outside it. */
function procShowsHost(): boolean {
  if (procShowsHostCache === null) {
    try {
      const init = fs.readFileSync("/proc/1/cmdline").toString("utf8");
      const name = path.posix.basename(init.split("\0")[0] ?? "");
      procShowsHostCache = name === "init" || name === "systemd";
    } catch {
      procShowsHostCache = false;
    }
  }
  return procShowsHostCache;
}

/** Whether the process with this PID still runs and, where the start time can be read, is the one that started at
 * start. Where this cannot tell, as on macOS, it counts as running, as Python's portable.process_running does. */
export function processRunning(pid: number, start: string | null): boolean {
  const known = start !== null && /^\d+$/u.test(start);
  if (process.platform === "win32") {
    const found = windowsProcess(pid);
    return (
      found.kind === "unreadable" ||
      (found.kind === "running" && (!known || found.start === start))
    );
  }
  if (process.platform === "linux" && !procShowsHost()) {
    return true;
  }
  try {
    process.kill(pid, 0);
  } catch (error) {
    return !(
      typeof error === "object" &&
      error !== null &&
      "code" in error &&
      error.code === "ESRCH"
    );
  }
  if (!known || process.platform !== "linux") {
    return true;
  }
  const started = linuxStart(pid);
  return started === null || started === start;
}

const LockHolderSchema = Schema.Struct({
  pid: Schema.Int,
  procStart: Schema.NullOr(Schema.String),
  command: Schema.String,
  since: Schema.String,
});

/** The run a recording lock names in the note beside the lock: Python's exclusive_lock(record=True) and this
 * module's withLock(..., { record }) write the same note, so either engine names the other. */
export type LockHolder = typeof LockHolderSchema.Type;

const decodeLockHolder = Schema.decodeOption(
  Schema.fromJsonString(LockHolderSchema),
  { onExcessProperty: "error" },
);

function holderNote(lockPath: string): string {
  return `${path.resolve(lockPath)}.holder`;
}

function localIsoSeconds(epochMs: number): string {
  const at = new Date(epochMs);
  const pad = (value: number) => String(value).padStart(2, "0");
  const offset = -at.getTimezoneOffset();
  const sign = offset < 0 ? "-" : "+";
  const minutes = Math.abs(offset);
  return `${String(at.getFullYear())}-${pad(at.getMonth() + 1)}-${pad(at.getDate())}T${pad(at.getHours())}:${pad(at.getMinutes())}:${pad(at.getSeconds())}${sign}${pad(Math.floor(minutes / 60))}:${pad(minutes % 60)}`;
}

/** What a recording lock writes about its holder: the command that runs, which the note keeps to 300 characters. */
export interface LockRecord {
  readonly command: string;
}

/** Non-blocking probe: true if lockPath does not exist or is unlocked, false if held by another process.
 * Never creates a lock file when absent. */
export function lockFree(rawLockPath: string): boolean {
  const lockPath = path.resolve(rawLockPath);
  if (process.platform === "win32") {
    const k32 = getWinKernel32();
    const wideName = Buffer.from(`${lockPath}\0`, "utf16le");
    const handle = k32.CreateFileW(
      ptr(wideName),
      GENERIC_READ,
      FILE_SHARE_READ | FILE_SHARE_WRITE,
      0,
      OPEN_EXISTING,
      FILE_ATTRIBUTE_NORMAL,
      0,
    );
    if (handle === INVALID_HANDLE_VALUE || handle === 0n) {
      const err = k32.GetLastError();
      return err === ERROR_FILE_NOT_FOUND || err === ERROR_PATH_NOT_FOUND;
    }
    try {
      const overlapped = new Uint8Array(32);
      const locked = k32.LockFileEx(
        handle,
        LOCKFILE_FAIL_IMMEDIATELY,
        0,
        1,
        0,
        ptr(overlapped),
      );
      if (!locked) {
        return false;
      }
      k32.UnlockFileEx(handle, 0, 1, 0, ptr(overlapped));
      return true;
    } finally {
      k32.CloseHandle(handle);
    }
  }

  let fd: number;
  try {
    fd = fs.openSync(lockPath, "r");
  } catch (error) {
    return (
      typeof error === "object" &&
      error !== null &&
      "code" in error &&
      (error.code === "ENOENT" || error.code === "ENOTDIR")
    );
  }
  try {
    const flock = getPosixFlock();
    const rc = flock(fd, LOCK_SH | LOCK_NB);
    if (rc !== 0) {
      return false;
    }
    flock(fd, LOCK_UN);
    return true;
  } finally {
    fs.closeSync(fd);
  }
}

function lockHolder(lockPath: string): LockHolder | null {
  let note: string;
  try {
    note = fs.readFileSync(holderNote(lockPath), "utf8");
  } catch {
    return null;
  }
  const holder = Option.getOrNull(decodeLockHolder(note));
  return holder !== null && processRunning(holder.pid, holder.procStart)
    ? holder
    : null;
}

export class ProcessLock extends Context.Service<
  ProcessLock,
  {
    readonly withLock: <A, E, R>(
      lockPath: string,
      body: Effect.Effect<A, E, R>,
      options?: { readonly record?: LockRecord | undefined },
    ) => Effect.Effect<A, E | ProcessLockError, R>;
    /** The live run a recording lock names for lockPath, or null. */
    readonly holder: (lockPath: string) => Effect.Effect<LockHolder | null>;
    /** Non-blocking probe: true when lockPath is absent or unlocked, false when held. */
    readonly lockFree: (lockPath: string) => Effect.Effect<boolean>;
  }
>()("@dotfiles/platform/process-lock/ProcessLock") {
  static readonly layer = Layer.succeed(
    ProcessLock,
    ProcessLock.of({
      withLock: (lockPath, body, options) =>
        Effect.acquireUseRelease(
          Effect.gen(function* () {
            const now = yield* Clock.currentTimeMillis;
            return yield* Effect.try({
              try: () => {
                const handle = acquireNativeLock(lockPath);
                const record = options?.record;
                if (record === undefined) {
                  return handle;
                }
                const note = holderNote(lockPath);
                try {
                  fs.writeFileSync(
                    note,
                    jsonText({
                      pid: process.pid,
                      procStart: processStart(),
                      command: record.command.slice(0, 300),
                      since: localIsoSeconds(now),
                    }),
                    "utf8",
                  );
                } catch (error) {
                  handle.release();
                  throw error;
                }
                return {
                  release: () => {
                    try {
                      fs.rmSync(note, { force: true });
                    } finally {
                      handle.release();
                    }
                  },
                } satisfies NativeLockHandle;
              },
              catch: (error): ProcessLockError => {
                if (
                  error instanceof LockHeldError ||
                  error instanceof LockIoError
                ) {
                  return error;
                }
                return new LockIoError({
                  lockPath,
                  message:
                    error instanceof Error ? error.message : String(error),
                });
              },
            });
          }),
          () => body,
          (handle) =>
            Effect.sync(() => {
              handle.release();
            }),
        ),
      holder: (lockPath) => Effect.sync(() => lockHolder(lockPath)),
      lockFree: (lockPath) => Effect.sync(() => lockFree(lockPath)),
    }),
  );
}
