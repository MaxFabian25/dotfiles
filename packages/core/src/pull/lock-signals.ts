import * as fs from "node:fs";
import { ProcessLock } from "@dotfiles/platform";
import { Cause, Clock, Context, Effect, Option, Runtime } from "effect";
import type { Exit } from "effect";
import { STEPS, stopText } from "../stop-steps.ts";
import { PullError } from "./ending.ts";
import type { Say } from "./ending.ts";

/** Seconds a pull waits for another pull on this machine, whether a person, an agent or the schedule started it. A
 * release's own pull passes 0, because finish has waited. */
export const LOCK_WAIT_SECONDS = 300;
const LOCK_POLL_MS = 2000;

const STOP_SIGNALS = [
  ["SIGHUP", 1],
  ["SIGINT", 2],
  ["SIGTERM", 15],
] as const;

/** The signals this process ignores, from /proc/self/status on Linux. Elsewhere none counts as ignored. */
function ignoredStopSignals(): ReadonlySet<number> {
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

export function listenForPullStopSignals(
  onSignal: (signal: number) => void,
): () => void {
  const ignored = ignoredStopSignals();
  const listeners: Array<readonly [string, () => void]> = [];
  for (const [name, number] of STOP_SIGNALS) {
    if (ignored.has(number) || (process.platform === "win32" && number !== 2)) {
      continue;
    }
    const listener = () => onSignal(number);
    process.on(name, listener);
    listeners.push([name, listener]);
  }
  return () => {
    for (const [name, listener] of listeners) {
      process.off(name, listener);
    }
  };
}

/** Run body while SIGHUP, SIGINT and SIGTERM (except signals this process ignores, as under nohup) interrupt it
 * cleanly, running all of body's finalizers before failing with an interruption whose Runtime.InterruptExitCode is
 * 128 plus the signal's number. Listeners stay installed until body's finalizers finish, so a signal that arrives
 * after a child process ends (as under systemd KillMode=control-group) cannot kill the process before locks or
 * record folders are released. */
export function interruptOnStopSignals<A, E, R>(
  body: Effect.Effect<A, E, R>,
): Effect.Effect<A, E, R> {
  return Effect.suspend(() => {
    const received: { signal: number | null } = { signal: null };
    const waiters = new Set<(signal: number) => void>();
    const unlisten = listenForPullStopSignals((signal) => {
      if (received.signal === null) {
        received.signal = signal;
        for (const notify of waiters) {
          notify(signal);
        }
      }
    });
    const waitForSignal = Effect.callback<number>((resume) => {
      if (received.signal !== null) {
        resume(Effect.succeed(received.signal));
        return;
      }
      const notify = (signal: number) => {
        resume(Effect.succeed(signal));
      };
      waiters.add(notify);
      return Effect.sync(() => {
        waiters.delete(notify);
      });
    }).pipe(
      Effect.map(
        (signal): { readonly kind: "signal"; readonly signal: number } => ({
          kind: "signal",
          signal,
        }),
      ),
    );
    const runBody = Effect.exit(body).pipe(
      Effect.map((exit) => ({ kind: "body" as const, exit })),
    );
    return Effect.race(runBody, waitForSignal).pipe(
      Effect.ensuring(Effect.sync(unlisten)),
      Effect.flatMap((winner) => {
        if (winner.kind === "signal") {
          return Effect.failCause(
            Cause.annotate(
              Cause.interrupt(),
              Context.make(Runtime.InterruptExitCode, 128 + winner.signal),
            ),
          );
        }
        if (received.signal !== null) {
          return Effect.failCause(
            Cause.annotate(
              Cause.interrupt(),
              Context.make(Runtime.InterruptExitCode, 128 + received.signal),
            ),
          );
        }
        return winner.exit;
      }),
    );
  });
}

/** Run body holding the machine's pull lock, after waiting up to patience seconds for the pull that holds it, or stop
 * naming that pull. Without the wait, a pull started while another runs stopped with the operating system's "Resource
 * temporarily unavailable", which names neither the lock nor its holder. */
export const withPullLock = <A, E, R>(
  lockPath: string,
  patienceSeconds: number,
  options: {
    readonly command: string;
    readonly pollMs?: number | undefined;
    readonly say: Say;
  },
  body: Effect.Effect<A, E, R>,
) =>
  interruptOnStopSignals(
    Effect.gen(function* () {
      const lock = yield* ProcessLock;
      const deadline =
        (yield* Clock.currentTimeMillis) + patienceSeconds * 1000;
      let shown: string | null = null;
      for (;;) {
        // The body's own ending travels as a value through the lock, so that only the lock's LockHeldError means wait.
        const held = yield* lock
          .withLock(lockPath, Effect.asSome(Effect.exit(body)), {
            record: { command: options.command },
          })
          .pipe(
            Effect.catchTag("LockHeldError", () =>
              Effect.succeed(Option.none<Exit.Exit<A, E>>()),
            ),
          );
        if (Option.isSome(held)) {
          return yield* held.value;
        }
        const holder = yield* lock.holder(lockPath);
        const who =
          holder === null
            ? `the run that holds ${lockPath}`
            : `PID ${String(holder.pid)} since ${holder.since.slice(11, 16)}: ${holder.command.slice(0, 160)}`;
        if ((yield* Clock.currentTimeMillis) >= deadline) {
          return yield* new PullError({
            message: stopText({
              problem: `another pull still runs on this machine after ${String(patienceSeconds)} seconds (${who})`,
              step: STEPS.waitForLock(),
            }),
          });
        }
        // A pull that ends removes its note just before it frees the lock, so a note that went missing is no news.
        if (who !== shown && (holder !== null || shown === null)) {
          yield* options.say.err(`Waiting for another pull: ${who}`);
          shown = who;
        }
        yield* Effect.sleep(options.pollMs ?? LOCK_POLL_MS);
      }
    }),
  );
