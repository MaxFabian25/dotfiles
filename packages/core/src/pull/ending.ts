import type { TreeOutput } from "@dotfiles/platform";
import { Cause, Exit, Runtime, Schema } from "effect";
import type { Effect } from "effect";
import type { AgentBunError } from "../agent-bun.ts";
import type { HostProfile } from "../host-profile.ts";
import type { Platform } from "../host-state.ts";
import type { MiseInstallError } from "../mise-tools.ts";
import type { FinishedPull, PullRunId } from "../pull-runs.ts";
import { STEPS, withStep } from "../stop-steps.ts";

export class PullError extends Schema.TaggedError<
  PullError,
  { readonly brand: unique symbol }
>()("PullError", {
  message: Schema.String,
}) {}

// ---------------------------------------------------------------------------------------------------------------------
// The ending: what a pull or a schedule install tells the program that started it, as an exit status and, with
// --json, as one JSON document on stdout. It replaces sync_ending.py's record file between pull.py and sync.py.

/** 0 in step, 1 managed changes remain, 2 blocked, 3 stopped or incomplete. */
export const Status = Schema.Literals([0, 1, 2, 3]);
export type Status = typeof Status.Type;

export const STATUS_NAMES = [
  "in-step",
  "changes-remain",
  "blocked",
  "stopped",
] as const;

export const SYNC_OUTCOMES = ["done", "changes", "failed", "failed"] as const;

/** Besides a run's four: arguments that argparse refuses, which exit 2, and --help, which exits 0. */
export const StatusName = Schema.Literals([
  ...STATUS_NAMES,
  "usage-error",
  "help",
]);
export type StatusName = typeof StatusName.Type;

export const StepRecord = Schema.Struct({
  step: Schema.String,
  outcome: Schema.Literals(["done", "changes", "left", "failed", "skipped"]),
  detail: Schema.optional(Schema.String),
});
export type StepRecord = typeof StepRecord.Type;

export const Ending = Schema.Struct({
  command: Schema.Literals(["pull", "schedule"]),
  status: StatusName,
  exitCode: Status,
  steps: Schema.Array(StepRecord),
  stop: Schema.NullOr(Schema.String),
});
export type Ending = typeof Ending.Type;

export function endingOf(
  command: Ending["command"],
  status: Status,
  steps: ReadonlyArray<StepRecord>,
  stop: string | null,
): Ending {
  return {
    command,
    status: STATUS_NAMES[status],
    exitCode: status,
    steps,
    stop,
  };
}

/** The ending of a run whose arguments argparse would refuse, which exits 2 as pull.py's usage error does. */
export function usageEnding(
  command: Ending["command"],
  reason: string,
): Ending {
  return {
    command,
    status: "usage-error",
    exitCode: 2,
    steps: [],
    stop: reason,
  };
}

/** The ending of --help, which prints the usage and exits 0. */
export function helpEnding(command: Ending["command"]): Ending {
  return { command, status: "help", exitCode: 0, steps: [], stop: null };
}

/** Where a run's own lines go: out for what it did or would do, err for what it left or why it stopped. With --json,
 * both go to stderr so that stdout holds only the ending. */
export interface Say {
  readonly out: (line: string) => Effect.Effect<void>;
  readonly err: (line: string) => Effect.Effect<void>;
}

export interface ReleaseCommits {
  readonly public: string;
  readonly private: string | null;
}

export interface PullOptions {
  readonly root: string;
  readonly privateRoot: string | null;
  readonly profile?: string | undefined;
  readonly resolvedProfile?: HostProfile | undefined;
  readonly update: boolean;
  readonly apply: boolean;
  readonly notes: boolean;
  readonly fullAudit?: boolean | undefined;
  readonly waitSeconds: number;
  readonly home: string;
  readonly platform: NodeJS.Platform;
  readonly env: Readonly<Record<string, string | undefined>>;
  /** The command line the lock's holder note names. */
  readonly command: string;
  readonly say: Say;
  /** Where the sync's own report goes: this process's stdout, or with --json its stderr. */
  readonly syncStdout: TreeOutput;
  readonly runId?: PullRunId | undefined;
  readonly git?: ReadonlyArray<string> | undefined;
  readonly installTools?:
    | ((home: string, state: string) => Effect.Effect<void, MiseInstallError>)
    | undefined;
  readonly installDeps?:
    | ((
        repoRoot: string,
        label: "public" | "private",
      ) => Effect.Effect<void, Error>)
    | undefined;
  readonly installDepsCommand?: ReadonlyArray<string> | undefined;
  readonly installDepsTimeoutSeconds?: number | undefined;
  readonly machineStarted?: (() => number | null) | undefined;
  /** The folder that stands for `/` when the pull looks at system packages. Tests set it. */
  readonly systemRoot?: string | undefined;
  readonly loginShell?: string | undefined;
  /** The command that talks to the user's systemd, or null where none runs. Left out, a Linux pull finds out. */
  readonly systemctl?: ReadonlyArray<string> | null | undefined;
  readonly lockPollMs?: number | undefined;
  readonly mcpLockPauseMs?: number | undefined;
  readonly hooksReconcileTimeoutSeconds?: number | undefined;
  readonly clientRecordRefreshTimeoutSeconds?: number | undefined;
  readonly installedCheckTimeoutSeconds?: number | undefined;
  readonly pairCheckTimeoutSeconds?: number | undefined;
  readonly agentBunInstall?:
    ((targetDir: string) => Effect.Effect<void, AgentBunError>) | undefined;
  readonly agentBunInstallCommand?: ReadonlyArray<string> | undefined;
  readonly agentBunTimeoutMs?: number | undefined;
  readonly maxPullHistory?: number | undefined;
}

export const RUN_STATUSES = [
  "done",
  "changes_remain",
  "failed",
  "stopped",
] as const;

export type PullOutcome = {
  readonly status: FinishedPull["status"];
  readonly ending: Ending;
};

export function outcomeFromExit(exit: Exit.Exit<PullOutcome>) {
  if (Exit.isSuccess(exit)) {
    const { status, ending } = exit.value;
    return { status, exitCode: ending.exitCode, stop: ending.stop };
  }
  if (!Cause.hasInterruptsOnly(exit.cause)) {
    return {
      status: "failed",
      exitCode: 3,
      stop: withStep(Cause.pretty(exit.cause), STEPS.crashed()),
    } as const;
  }
  let exitCode = 130;
  Runtime.defaultTeardown(exit, (code) => {
    exitCode = code;
  });
  return {
    status: "stopped",
    exitCode,
    stop: withStep(
      `Pull interrupted (exit ${String(exitCode)})`,
      STEPS.pullAgain(),
    ),
  } as const;
}

export function decodeTrimmedText(bytes: Uint8Array): string {
  return new TextDecoder("utf-8")
    .decode(bytes)
    .replaceAll("\r\n", "\n")
    .replaceAll("\r", "\n")
    .trim();
}

/** The time as Python's datetime.now(timezone.utc).isoformat() writes it: to the microsecond, with no fraction when
 * the microseconds are 0. */
export function isoUtcMicros(epochNanos: bigint): string {
  const seconds = new Date(Number(epochNanos / 1_000_000n))
    .toISOString()
    .slice(0, 19);
  const micros = (epochNanos / 1000n) % 1_000_000n;
  return `${seconds}${micros === 0n ? "" : `.${String(micros).padStart(6, "0")}`}+00:00`;
}

export function platformOfNode(platform: NodeJS.Platform): Platform {
  if (platform === "win32") {
    return "windows";
  }
  if (platform === "darwin") {
    return "macos";
  }
  return "linux";
}
