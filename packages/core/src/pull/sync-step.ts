import * as fs from "node:fs";
import * as path from "node:path";
import { runTree } from "@dotfiles/platform";
import type { TreeOutput } from "@dotfiles/platform";
import { Clock, Context, Effect, Layer, Schema } from "effect";
import { osErrorText, utf8 } from "../portable.ts";
import { PullAttention, RunCount } from "../pull-runs.ts";
import { Status, quoteCommandArg } from "./ending.ts";

const LEFTOVER_AGE_MS = 86_400_000;
const LOOK = "its own output above, if any, says why";

/** How long a sync may run. Windows gets an hour because there the first open of each of the sync's 15,400 files waits
 * on Defender's scan, and macOS because a Mac busy with other work took over 20 minutes for a sync that was still
 * going. */
export const syncTimeoutSeconds = (platform: NodeJS.Platform): number =>
  platform === "win32" || platform === "darwin" ? 3600 : 1200;

// ---------------------------------------------------------------------------------------------------------------------
// The sync step: runs the release checkout's own Bun/Effect TS sync CLI in a subprocess, so a self-updating
// pull runs the newly fast-forwarded release's engine.

export interface SyncRequest {
  /** The checkout that owns the device's plugin builds, even when root is a temporary release. */
  readonly installRoot: string;
  readonly root: string;
  readonly privateRoot: string | null;
  readonly profile?: string | undefined;
  readonly state: string;
  readonly apply: boolean;
  readonly notes: boolean;
  readonly timeoutSeconds: number;
  /** Where the sync's own report goes. */
  readonly stdout: TreeOutput;
}

const SyncEnding = Schema.Struct({
  status: Status,
  stop: Schema.optional(Schema.String),
  report: Schema.optional(
    Schema.Struct({
      managedChanges: RunCount,
      blockingIssues: RunCount,
      summary: Schema.String,
      attention: Schema.Array(PullAttention),
    }),
  ),
});
export type SyncEnding = typeof SyncEnding.Type;
// oxlint-disable-next-line anti-slop/require-excess-property-error -- A self-updating pull can read additive fields from a newer sync.
const readSyncEnding = Schema.decodeSync(Schema.fromJsonString(SyncEnding), {
  onExcessProperty: "ignore",
});

export class SyncStepError extends Schema.TaggedError<
  SyncStepError,
  { readonly brand: unique symbol }
>()("SyncStepError", {
  message: Schema.String,
}) {}

export class SyncStep extends Context.Service<
  SyncStep,
  {
    /** The sync's ending, or a failure when the subprocess did not report one. */
    readonly run: (
      request: SyncRequest,
    ) => Effect.Effect<SyncEnding, SyncStepError>;
  }
>()("@dotfiles/core/pull/sync-step/SyncStep") {
  /** The Bun/Effect TS sync CLI of the release checkout, run in a subprocess so a self-updating pull runs the newly
   * fast-forwarded release's engine. It writes its status to a per-run ending file and exits 0. */
  static readonly bun = SyncStep.bunWith(null);

  /** The Bun sync run by runtime, the program and leading arguments that run a TypeScript file, or with null by the
   * current Bun executable (`process.execPath`). */
  static bunWith(runtime: ReadonlyArray<string> | null) {
    return Layer.succeed(
      SyncStep,
      SyncStep.of({ run: (request) => runBunSync(request, runtime) }),
    );
  }
}

function removeLeftovers(records: string, now: number): void {
  let names: Array<string> = [];
  try {
    names = fs.readdirSync(records).filter((name) => name.startsWith("sync-"));
  } catch {
    return;
  }
  for (const name of names) {
    try {
      const folder = path.join(records, name);
      if (now - fs.statSync(folder).mtimeMs > LEFTOVER_AGE_MS) {
        fs.rmSync(folder, { recursive: true, force: true });
      }
    } catch {
      // A folder another run removed, or one that Windows still holds, costs this sync nothing.
    }
  }
}

const runSyncSubprocess = Effect.fn("runSyncSubprocess")(function* (
  request: SyncRequest,
  label: string,
  prefix: ReadonlyArray<string>,
  displayExecutable: string,
  entry: ReadonlyArray<string>,
) {
  // The record folder sits under the state folder, not in the temp folder, which programs other than this one clean.
  const records = path.join(request.state, "sync-endings");
  const now = yield* Clock.currentTimeMillis;
  const folder = yield* Effect.try({
    try: () => {
      fs.mkdirSync(records, { recursive: true });
      removeLeftovers(records, now);
      return fs.mkdtempSync(path.join(records, "sync-"));
    },
    catch: (error) => new SyncStepError({ message: osErrorText(error) }),
  });
  const ending = path.join(folder, "ending.json");
  const command = [
    ...prefix,
    ...entry,
    "--public",
    path.join(request.root, "setup"),
    request.apply ? "--apply" : "--check",
    ...(request.installRoot === request.root
      ? []
      : ["--install-root", request.installRoot]),
    ...(request.privateRoot === null
      ? ["--public-only"]
      : ["--private", path.join(request.privateRoot, "setup")]),
    ...(request.profile !== undefined ? ["--profile", request.profile] : []),
    ...(request.notes ? ["--notes"] : []),
    "--ending",
    ending,
  ];
  return yield* Effect.gen(function* () {
    const result = yield* runTree({
      cmd: command,
      cwd: request.root,
      timeoutSeconds: request.timeoutSeconds,
      stdout: request.stdout,
      stderr: "inherit",
      stopWithCaller: true,
    }).pipe(
      Effect.catchTags({
        // str(subprocess.TimeoutExpired), with the command pull.py runs: the release's executable, not uv's prefix.
        TreeTimeoutError: () =>
          new SyncStepError({
            message: `Command '[${[displayExecutable, ...command.slice(prefix.length)].map(quoteCommandArg).join(", ")}]' timed out after ${String(request.timeoutSeconds)} seconds`,
          }),
        TreeSpawnError: (error) =>
          new SyncStepError({
            message: `${label} did not start: ${error.message}`,
          }),
      }),
    );
    const code = result.exitCode;
    const recorded = yield* Effect.try({
      try: () => {
        if (!fs.existsSync(ending)) {
          return null;
        }
        return readSyncEnding(utf8(new Uint8Array(fs.readFileSync(ending))));
      },
      catch: (error) =>
        new SyncStepError({
          message: `${label} exited ${String(code)}, and its record of how it ended cannot be read: ${osErrorText(error)}; ${LOOK}`,
        }),
    });
    if (recorded === null) {
      const crash = code === 0 ? "" : ", as after a crash or a kill";
      return yield* new SyncStepError({
        message: `${label} exited ${String(code)} without recording how it ended${crash}; ${LOOK}`,
      });
    }
    if (code !== 0) {
      return yield* new SyncStepError({
        message: `${label} recorded status ${String(recorded.status)} and then exited ${String(code)}; ${LOOK}`,
      });
    }
    return recorded;
  }).pipe(
    Effect.ensuring(
      Effect.sync(() => {
        // A folder that Windows will not yet let go of must not turn a sync that ended well into a stop.
        try {
          fs.rmSync(folder, { recursive: true, force: true });
        } catch {
          // The next sync removes it once it is a day old.
        }
      }),
    ),
  );
});

const runBunSync = Effect.fn("runBunSync")(function* (
  request: SyncRequest,
  runtime: ReadonlyArray<string> | null,
) {
  const bun = runtime ?? [process.execPath];
  return yield* runSyncSubprocess(
    request,
    "dotfiles sync",
    bun,
    bun[0] ?? process.execPath,
    [path.join(request.root, "packages", "cli", "src", "index.ts"), "sync"],
  );
});
