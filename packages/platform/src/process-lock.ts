import { dlopen, FFIType, ptr } from "bun:ffi";
import * as fs from "node:fs";
import * as path from "node:path";
import { Context, Effect, Layer, Schema } from "effect";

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

const LOCK_EX = 2;
const LOCK_NB = 4;
const LOCK_UN = 8;

const GENERIC_READ = 0x80000000;
const GENERIC_WRITE = 0x40000000;
const FILE_SHARE_READ = 0x00000001;
const FILE_SHARE_WRITE = 0x00000002;
const OPEN_ALWAYS = 4;
const FILE_ATTRIBUTE_NORMAL = 0x80;
const LOCKFILE_FAIL_IMMEDIATELY = 0x00000001;
const LOCKFILE_EXCLUSIVE_LOCK = 0x00000002;
const INVALID_HANDLE_VALUE = -1n;

interface NativeLockHandle {
  readonly release: () => void;
}

let cachedPosixLib: {
  readonly symbols: {
    readonly flock: (fd: number, operation: number) => number;
  };
} | null = null;

function getPosixFlock() {
  if (cachedPosixLib !== null) {
    return cachedPosixLib.symbols.flock;
  }
  const libName =
    process.platform === "darwin" ? "libSystem.B.dylib" : "libc.so.6";
  cachedPosixLib = dlopen(libName, {
    flock: { args: [FFIType.i32, FFIType.i32], returns: FFIType.i32 },
  });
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

export class ProcessLock extends Context.Service<
  ProcessLock,
  {
    readonly withLock: <A, E, R>(
      lockPath: string,
      body: Effect.Effect<A, E, R>,
    ) => Effect.Effect<A, E | ProcessLockError, R>;
  }
>()("@dotfiles/platform/process-lock/ProcessLock") {
  static readonly layer = Layer.succeed(
    ProcessLock,
    ProcessLock.of({
      withLock: (lockPath, body) =>
        Effect.acquireUseRelease(
          Effect.try({
            try: () => acquireNativeLock(lockPath),
            catch: (error): ProcessLockError => {
              if (
                error instanceof LockHeldError ||
                error instanceof LockIoError
              ) {
                return error;
              }
              return new LockIoError({
                lockPath,
                message: error instanceof Error ? error.message : String(error),
              });
            },
          }),
          () => body,
          (handle) =>
            Effect.sync(() => {
              handle.release();
            }),
        ),
    }),
  );
}
