import { dlopen, FFIType, ptr } from "bun:ffi";
import * as fs from "node:fs";
import * as os from "node:os";
import { Cause, Context, Effect, Option, Runtime, Schema } from "effect";
import { processRunning } from "./process-lock.ts";

export class TreeTimeoutError extends Schema.TaggedError<
  TreeTimeoutError,
  { readonly brand: unique symbol }
>()("TreeTimeoutError", {
  command: Schema.Array(Schema.String),
  seconds: Schema.Finite,
}) {}

export class TreeSpawnError extends Schema.TaggedError<
  TreeSpawnError,
  { readonly brand: unique symbol }
>()("TreeSpawnError", {
  command: Schema.Array(Schema.String),
  message: Schema.String,
}) {}

/** "pipe" captures the stream, "inherit" passes this process's own, and a number names a file descriptor of this
 * process to write to, such as 2 for a child's stdout that must not mix with a JSON result on stdout. */
export type TreeOutput = "pipe" | "inherit" | number;

export interface TreeRequest {
  readonly cmd: ReadonlyArray<string>;
  readonly cwd?: string | undefined;
  readonly env?: Readonly<Record<string, string | undefined>> | undefined;
  readonly timeoutSeconds?: number | undefined;
  readonly stdout?: TreeOutput | undefined;
  readonly stderr?: TreeOutput | undefined;
  /** Stop the command, and what it started, when this process gets SIGINT, SIGTERM or SIGHUP, and then interrupt the
   * caller with Runtime.InterruptExitCode set to 128 plus the signal's number, so that its finalizers run, such as a
   * lock's release, before an entry point that ends with Runtime.defaultTeardown exits with that code. A signal this
   * process ignores, as under nohup, stays ignored. Without this the command runs on to its own end, which a git merge
   * needs so that it leaves no index.lock behind. */
  readonly stopWithCaller?: boolean | undefined;
  /** Before a stop, ask the command to end with SIGTERM and wait this long for it, for a command that itself has to stop
   * what it started in other sessions. Windows has no such request, so there the stop comes at once. */
  readonly graceSeconds?: number | undefined;
}

export interface TreeResult {
  /** The exit status, or minus the number of the signal that ended the command, as Python's returncode gives it. */
  readonly exitCode: number;
  readonly stdout: Uint8Array;
  readonly stderr: Uint8Array;
}

const STOP_SIGNALS = [
  ["SIGHUP", 1],
  ["SIGINT", 2],
  ["SIGTERM", 15],
] as const;

let cachedDarwinSigaction:
  ((sig: number, act: number, oact: ReturnType<typeof ptr>) => number) | null =
  null;

function getDarwinSigaction() {
  if (cachedDarwinSigaction !== null) {
    return cachedDarwinSigaction;
  }
  const lib = dlopen("libSystem.B.dylib", {
    sigaction: {
      args: [FFIType.i32, FFIType.ptr, FFIType.ptr],
      returns: FFIType.i32,
    },
  });
  cachedDarwinSigaction = lib.symbols.sigaction;
  return cachedDarwinSigaction;
}

/** The signals this process ignores, from /proc/self/status on Linux and sigaction(2) on macOS. */
function ignoredSignals(): ReadonlySet<number> {
  if (process.platform === "darwin") {
    try {
      const sigaction = getDarwinSigaction();
      const oact = new BigUint64Array(4);
      const ignored = new Set<number>();
      for (const [, number] of STOP_SIGNALS) {
        oact.fill(0n);
        if (sigaction(number, 0, ptr(oact)) === 0 && oact[0] === 1n) {
          ignored.add(number);
        }
      }
      return ignored;
    } catch {
      return new Set();
    }
  }
  if (process.platform !== "linux") {
    return new Set();
  }
  try {
    const status = fs.readFileSync("/proc/self/status", "utf8");
    const mask = BigInt(
      `0x${/^SigIgn:\s*([0-9a-f]+)$/mu.exec(status)?.[1] ?? "0"}`,
    );
    return new Set(
      STOP_SIGNALS.map(([, number]) => number).filter(
        (number) => ((mask >> BigInt(number - 1)) & 1n) === 1n,
      ),
    );
  } catch {
    return new Set();
  }
}

/** Stop the command and every process in its session (POSIX) or below it (Windows). */
function stopTree(pid: number): void {
  if (process.platform === "win32") {
    Bun.spawnSync(["taskkill", "/PID", String(pid), "/T", "/F"], {
      stdout: "ignore",
      stderr: "ignore",
    });
    return;
  }
  try {
    process.kill(-pid, "SIGKILL");
  } catch {
    // The session has ended already.
  }
}

async function endTree(
  command: { readonly pid: number; readonly exited: Promise<number> },
  graceMs: number,
): Promise<void> {
  if (graceMs > 0) {
    const { promise: graceOver, resolve } = Promise.withResolvers<void>();
    const timer = setTimeout(resolve, graceMs);
    try {
      process.kill(-command.pid, "SIGTERM");
    } catch {
      // The session has ended already.
    }
    await Promise.race([command.exited, graceOver]);
    clearTimeout(timer);
  }
  stopTree(command.pid);
}

async function bytesOf(
  stream: ReadableStream<Uint8Array> | number | undefined,
): Promise<Uint8Array> {
  if (stream === undefined || typeof stream === "number") {
    return new Uint8Array();
  }
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

interface Caller {
  signal: number | null;
  readonly stopped: Promise<void>;
}

const runCommand = Effect.fnUntraced(function* (
  request: TreeRequest,
  caller: Caller,
) {
  if (caller.signal !== null) {
    return yield* Effect.failCause(
      Cause.annotate(
        Cause.interrupt(),
        Context.make(Runtime.InterruptExitCode, 128 + caller.signal),
      ),
    );
  }
  const command = [...request.cmd];
  const spawned = yield* Effect.try({
    try: () =>
      Bun.spawn(command, {
        ...(request.cwd !== undefined ? { cwd: request.cwd } : {}),
        ...(request.env !== undefined ? { env: request.env } : {}),
        stdin: "ignore",
        stdout: request.stdout ?? "pipe",
        stderr: request.stderr ?? "pipe",
        detached: process.platform !== "win32",
      }),
    catch: (error) =>
      new TreeSpawnError({
        command,
        message: error instanceof Error ? error.message : String(error),
      }),
  });
  const graceMs =
    process.platform === "win32" ? 0 : (request.graceSeconds ?? 0) * 1000;
  let ending: Promise<void> | null = null;
  let isOver = false;
  const end = () => {
    const hasEnded = spawned.exitCode !== null || spawned.signalCode !== null;
    // A command that ended can leave a process that holds its output open. On Windows its number can be another
    // program's by then. On POSIX, while a process is left in the group, no other program gets the number. So a live
    // process with it is another's.
    if (
      isOver ||
      (hasEnded &&
        (process.platform === "win32" || processRunning(spawned.pid, null)))
    ) {
      return;
    }
    ending ??= endTree(spawned, graceMs);
  };
  const finished = Effect.tryPromise({
    try: async (signal) => {
      signal.addEventListener("abort", end, { once: true });
      const ended = Promise.all([
        spawned.exited,
        bytesOf(spawned.stdout),
        bytesOf(spawned.stderr),
      ]).then((all) => {
        isOver = true;
        return all;
      });
      // After the caller's stop, as Python's run_tree waits, at most 5 seconds for the command to end, since a process
      // that left its session can hold its output open.
      const stoppedEarly = caller.stopped.then(async () => {
        end();
        await Promise.race([spawned.exited, Bun.sleep(graceMs + 5000)]);
        return null;
      });
      const outcome = await Promise.race([ended, stoppedEarly]);
      if (outcome === null) {
        return null;
      }
      const [exited, stdout, stderr] = outcome;
      const ender = spawned.signalCode;
      const exitCode =
        ender === null
          ? exited
          : -(typeof ender === "number" ? ender : os.constants.signals[ender]);
      return { exitCode, stdout, stderr } satisfies TreeResult;
    },
    catch: (error) =>
      new TreeSpawnError({
        command,
        message: error instanceof Error ? error.message : String(error),
      }),
    // The time limit and an interrupted caller end here. Without the wait, the caller could exit before the stop.
  }).pipe(
    Effect.onInterrupt(() => Effect.promise(() => ending ?? Promise.resolve())),
  );
  const seconds = request.timeoutSeconds;
  const outcome = yield* seconds === undefined
    ? Effect.asSome(finished)
    : Effect.timeoutOption(finished, seconds * 1000);
  if (Option.isNone(outcome)) {
    // A process can take a moment to end after the kill, and until then it holds its working folder.
    yield* Effect.tryPromise({
      try: (signal) => {
        signal.addEventListener("abort", () => stopTree(spawned.pid), {
          once: true,
        });
        return spawned.exited;
      },
      catch: () => undefined,
    }).pipe(Effect.timeoutOption("5 seconds"), Effect.ignore);
    return yield* new TreeTimeoutError({ command, seconds: seconds ?? 0 });
  }
  if (caller.signal !== null || outcome.value === null) {
    return yield* Effect.failCause(
      Cause.annotate(
        Cause.interrupt(),
        Context.make(Runtime.InterruptExitCode, 128 + (caller.signal ?? 0)),
      ),
    );
  }
  return outcome.value;
});

/** Run a command to its end, as Python's portable.run_tree does: on POSIX it leads a session of its own, so a Ctrl+C
 * in its terminal reaches only the caller, and the time limit stops every process in that session. */
export const runTree = Effect.fn("runTree")(function* (request: TreeRequest) {
  const listeners: Array<readonly [string, () => void]> = [];
  const { promise: stopped, resolve } = Promise.withResolvers<void>();
  const caller: Caller = { signal: null, stopped };
  if (request.stopWithCaller === true) {
    const ignored = ignoredSignals();
    for (const [name, number] of STOP_SIGNALS) {
      if (
        ignored.has(number) ||
        (process.platform === "win32" && number !== 2)
      ) {
        continue;
      }
      const listener = () => {
        caller.signal = number;
        resolve();
      };
      process.on(name, listener);
      listeners.push([name, listener]);
    }
  }
  return yield* runCommand(request, caller).pipe(
    Effect.ensuring(
      Effect.sync(() => {
        for (const [name, listener] of listeners) {
          process.off(name, listener);
        }
      }),
    ),
  );
});
