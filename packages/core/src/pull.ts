import * as fs from "node:fs";
import * as path from "node:path";
import {
  ProcessLock,
  processStart,
  runTree,
  writeAtomicFileSync,
} from "@dotfiles/platform";
import type { TreeOutput } from "@dotfiles/platform";
import {
  Cause,
  Clock,
  Context,
  DateTime,
  Effect,
  Exit,
  Layer,
  Option,
  Result,
  Runtime,
  Schema,
} from "effect";
import { syncAgentBun } from "./agent-bun.ts";
import type { AgentBunError } from "./agent-bun.ts";
import { reconcileMcpServers, mcpLines } from "./cua-mcp.ts";
import { deliverHomeFiles, deliveryLines } from "./home-files.ts";
import type { Delivery } from "./home-files.ts";
import {
  loadHostProfileForRoots,
  profileHasCapability,
} from "./host-profile.ts";
import type { HostProfile } from "./host-profile.ts";
import {
  DeviceRoots,
  GIT_BASE_ARGS,
  isPlainRecord,
  isWslHost,
  nativeCliEnvironment,
  refuseLinkedAgentHomes,
} from "./host-state.ts";
import type { Platform } from "./host-state.ts";
import { installTools } from "./mise-tools.ts";
import type { MiseInstallError } from "./mise-tools.ts";
import { machineStarted, sweepOldBuilds } from "./old-builds.ts";
import {
  errorCodeOf,
  osErrorText,
  stateFolder,
  utf8,
  wallClockNanos,
  whileHeld,
} from "./portable.ts";
import { PullAttention, RunCount, writePullRun } from "./pull-runs.ts";
import type { FinishedPull, PullRunId, RunningPull } from "./pull-runs.ts";
import { Files, contents, isFile, lstatOrAbsent } from "./sync-files.ts";
import { deliverWindowsHooks } from "./windows-hooks.ts";

const GIT_TIMEOUT_SECONDS = 180;
const BUN_DEPS_TIMEOUT_SECONDS = 180;
const ANCESTRY_TIMEOUT_SECONDS = 30;
const AGENT_DELIVERY_SCRIPT = path.join("scripts", "deliver-agent.ts");
const AGENT_DELIVERY_TIMEOUT_SECONDS = 120;
const HOOKS_RECONCILE_SCRIPT = path.join("scripts", "reconcile-hooks.ts");
const HOOKS_RECONCILE_TIMEOUT_SECONDS = 120;
const CLIENT_RECORD_REFRESH_SCRIPT = path.join(
  "scripts",
  "refresh-client-record.ts",
);
const CLIENT_RECORD_REFRESH_TIMEOUT_SECONDS = 30;
const INSTALLED_CHECK_SCRIPT = path.join("scripts", "check-installed.ts");
/** Seconds a pull waits for another pull on this machine, whether a person, an agent or the schedule started it. A
 * release's own pull passes 0, because finish has waited. */
export const LOCK_WAIT_SECONDS = 300;
/** On SIGTERM the script closes its browser, which can take about 16 seconds, and deletes its folder. */
const INSTALLED_CHECK_GRACE_SECONDS = 20;
/** The script ends by itself within 240 seconds. This limit leaves room for its grace and runTree's 5 seconds after it,
 * so that the check never holds the pull's lock for as long as another pull waits. */
const INSTALLED_CHECK_TIMEOUT_SECONDS =
  LOCK_WAIT_SECONDS - INSTALLED_CHECK_GRACE_SECONDS - 20;
const LOCK_POLL_MS = 2000;
const MAIN = "refs/remotes/origin/main";
/** The newest commit on main that passed the full test run there. CI moves this branch, only ever forward. */
const TESTED = "refs/remotes/origin/tested";
const LEFTOVER_AGE_MS = 86_400_000;
const LOOK = "its own output above, if any, says why";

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

const STATUS_NAMES = [
  "in-step",
  "changes-remain",
  "blocked",
  "stopped",
] as const;
const SYNC_OUTCOMES = ["done", "changes", "failed", "failed"] as const;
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
>()("@dotfiles/core/pull/SyncStep") {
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

export function quoteCommandArg(arg: string): string {
  return `'${arg.replaceAll("\\", "\\\\").replaceAll("'", "\\'")}'`;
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

// ---------------------------------------------------------------------------------------------------------------------
// Git: the two checkouts a pull installs from.

function text(bytes: Uint8Array): string {
  return new TextDecoder("utf-8")
    .decode(bytes)
    .replaceAll("\r\n", "\n")
    .replaceAll("\r", "\n")
    .trim();
}

export interface GitOptions {
  readonly env: Readonly<Record<string, string | undefined>>;
  /** The program and leading arguments git runs as, in place of git with the engine's line-ending settings. */
  readonly git?: ReadonlyArray<string> | undefined;
  /** The time limit of every git run, in place of each run's own. */
  readonly timeoutSeconds?: number | undefined;
}

/** git -C root args, as the engine runs it, with its stdout as text. A failure names the checkout and git's words. */
export const git = Effect.fn("git")(function* (
  root: string,
  args: ReadonlyArray<string>,
  options: GitOptions,
) {
  const name = path.basename(root);
  const verb = args[0] ?? "";
  const limit = options.timeoutSeconds ?? GIT_TIMEOUT_SECONDS;
  const result = yield* runTree({
    cmd: [...(options.git ?? GIT_BASE_ARGS), "-C", root, ...args],
    env: nativeCliEnvironment(options.env),
    timeoutSeconds: limit,
  }).pipe(
    Effect.catchTags({
      TreeTimeoutError: () =>
        new PullError({
          message: `${name}: git ${verb} did not finish within ${String(limit)} seconds`,
        }),
      TreeSpawnError: (error) =>
        new PullError({
          message: `${name}: git ${verb} failed: ${error.message}`,
        }),
    }),
  );
  if (result.exitCode !== 0) {
    return yield* new PullError({
      message: `${name}: git ${verb} failed: ${text(result.stderr)}`,
    });
  }
  return yield* Effect.try({
    try: () => {
      const output = utf8(result.stdout);
      return args.includes("-z")
        ? output
        : output.replaceAll("\r\n", "\n").replaceAll("\r", "\n").trim();
    },
    catch: () =>
      new PullError({
        message: `${name}: git ${verb} output is not valid UTF-8`,
      }),
  });
});

const missingTested = (tree: string, detail = "") =>
  new PullError({
    message: `${tree}: origin has no tested branch, which marks the release to install; run \`git push origin COMMIT:refs/heads/tested\` there with the newest commit whose tests passed on main; pull left all checkouts untouched${detail}`,
  });

/** Fetch origin, a second time when the first try fails. Fetches in two worktrees of one repository that both find
 * origin/main moved collide on that ref, and the loser exits 1 with "cannot lock ref"; the ref then stands where the
 * winner put it, so the second try has nothing left to change. A fetch that ran out of time is not tried again. */
export const fetchOrigin = (root: string, options: GitOptions) => {
  // A single-branch fetch can succeed while leaving a cached origin/tested untouched.
  const fetch = git(
    root,
    [
      "fetch",
      "--atomic",
      "--refmap=",
      "origin",
      `+refs/heads/main:${MAIN}`,
      `+refs/heads/tested:${TESTED}`,
    ],
    options,
  );
  return fetch.pipe(
    Effect.catchIf(
      (error) => !error.message.includes("did not finish within"),
      () => fetch,
    ),
    Effect.mapError((error) =>
      error.message.includes("couldn't find remote ref refs/heads/tested")
        ? missingTested(root, `. ${error.message}`)
        : error,
    ),
  );
};

function checkouts(
  root: string,
  privateRoot: string | null,
): ReadonlyArray<string> {
  return privateRoot === null ? [root] : [root, privateRoot];
}

/** Whether descendant holds ancestor. Any exit but 0 says it does not; a run that ran out of time or did not start says
 * nothing of the commits, so it stops with its own words, as subprocess.run's TimeoutExpired and OSError do in
 * pull.py. */
const isAncestor = Effect.fn("isAncestor")(function* (
  tree: string,
  ancestor: string,
  descendant: string,
  options: GitOptions,
) {
  const command = [
    ...(options.git ?? GIT_BASE_ARGS),
    "-C",
    tree,
    "merge-base",
    "--is-ancestor",
    ancestor,
    descendant,
  ];
  const limit = options.timeoutSeconds ?? ANCESTRY_TIMEOUT_SECONDS;
  const ancestry = yield* runTree({
    cmd: command,
    env: options.env,
    timeoutSeconds: limit,
  }).pipe(
    Effect.catchTags({
      TreeTimeoutError: () =>
        new PullError({
          message: `Command '[${command.map(quoteCommandArg).join(", ")}]' timed out after ${String(limit)} seconds`,
        }),
      TreeSpawnError: (error) =>
        new PullError({
          message: `${path.basename(tree)}: git merge-base failed: ${error.message}`,
        }),
    }),
  );
  return ancestry.exitCode === 0;
});

const testedCommit = Effect.fnUntraced(function* (
  tree: string,
  options: GitOptions,
) {
  const ref = yield* git(
    tree,
    ["for-each-ref", "--format=%(refname) %(objectname)", TESTED],
    options,
  );
  if (!ref.startsWith(`${TESTED} `)) {
    return yield* missingTested(tree);
  }
  const tested = ref.slice(TESTED.length + 1);
  if (!(yield* isAncestor(tree, tested, MAIN, options))) {
    return yield* new PullError({
      message: `${tree}: origin/tested is not a commit on origin/main; no checkout was advanced`,
    });
  }
  return tested;
});

const requireMain = Effect.fnUntraced(function* (
  tree: string,
  options: GitOptions,
) {
  const branch = yield* git(tree, ["branch", "--show-current"], options);
  if (branch !== "main") {
    return yield* new PullError({
      message: `${tree}: is on ${branch === "" ? "no branch" : branch}, and a pull installs main; run \`git switch main\` there before retrying`,
    });
  }
});

const mainHead = Effect.fnUntraced(function* (
  tree: string,
  options: GitOptions,
) {
  yield* requireMain(tree, options);
  return yield* git(tree, ["rev-parse", "HEAD"], options);
});

interface ReleaseCommits {
  readonly public: string;
  readonly private: string | null;
}

const confirmTested = Effect.fnUntraced(function* (
  tree: string,
  commit: string,
  options: GitOptions,
) {
  const ref = "refs/heads/tested";
  const live = yield* git(
    tree,
    ["ls-remote", "--refs", "origin", ref],
    options,
  );
  if (live !== `${commit}\t${ref}`) {
    return yield* new PullError({
      message: `${tree}: origin/tested changed or is missing. Run pull with --update to get both releases together.`,
    });
  }
});

// Both tested branches move only forward. Seeing the same private release on either side of the
// public read proves that the two releases stood together, even if a test run finished between reads.
const releases = Effect.fnUntraced(function* (
  root: string,
  privateRoot: string | null,
  options: GitOptions,
  fetch: typeof fetchOrigin | null,
) {
  const read = Effect.fnUntraced(function* (tree: string) {
    if (fetch !== null) yield* fetch(tree, options);
    const commit = yield* testedCommit(tree, options);
    if (fetch === null && privateRoot !== null) {
      yield* confirmTested(tree, commit, options);
    }
    return commit;
  });
  const privateCommit = privateRoot === null ? null : yield* read(privateRoot);
  const publicCommit = yield* read(root);
  if (privateRoot !== null && privateCommit !== null) {
    yield* confirmTested(privateRoot, privateCommit, options);
  }
  return { public: publicCommit, private: privateCommit };
});

// Let each checkout's filesystem decide which spellings share a file.
// Stop at the first blocking file or link, without following a link outside the checkout.
function occupiedPath(tree: string, name: string) {
  const ids: Array<string> = [];
  let current = tree;
  for (const component of name.split("/").filter(Boolean)) {
    current = path.join(current, component);
    const entry = fs.lstatSync(current, {
      bigint: true,
      throwIfNoEntry: false,
    });
    if (!entry) return [];
    ids.push(`${String(entry.dev)}:${String(entry.ino)}`);
    if (!entry.isDirectory()) break;
  }
  const last = ids.at(-1);
  return last ? [{ name, ids, last }] : [];
}

const occupiedPaths = (tree: string, names: string) =>
  Effect.try({
    try: () => names.split("\0").flatMap((name) => occupiedPath(tree, name)),
    catch: (cause) =>
      new PullError({
        message: `${tree}: could not check release paths: ${osErrorText(cause)}`,
      }),
  });

const checkNewPaths = Effect.fnUntraced(function* (
  tree: string,
  head: string,
  release: string,
  options: GitOptions,
) {
  const added = yield* git(
    tree,
    [
      "diff",
      "--no-renames",
      "--diff-filter=A",
      "--name-only",
      "-z",
      head,
      release,
      "--",
    ],
    options,
  );
  const incoming = yield* occupiedPaths(tree, added);
  if (incoming.length === 0) return;
  // Include ignored files. Collapse untracked directories such as dependency caches.
  const others = yield* git(
    tree,
    ["ls-files", "--others", "--directory", "--no-empty-directory", "-z"],
    options,
  );
  const local = yield* occupiedPaths(tree, others);
  const untracked = new Set(local.map((file) => file.last));
  const containsLocal = new Set(local.flatMap((file) => file.ids));
  for (const file of incoming) {
    if (
      containsLocal.has(file.last) ||
      file.ids.some((id) => untracked.has(id))
    ) {
      return yield* new PullError({
        message: `${tree}: the release would overwrite local work at ${file.name}; move it aside and retry. No checkout was advanced`,
      });
    }
  }
});

const isAheadOnMain = Effect.fnUntraced(function* (
  tree: string,
  head: string,
  release: string,
  options: GitOptions,
) {
  return (
    (yield* isAncestor(tree, release, head, options)) &&
    (yield* isAncestor(tree, head, MAIN, options))
  );
});

/** Fast-forward clean checkouts that trail origin/tested and keep checkouts already ahead on origin/main. */
export const update = Effect.fn("update")(function* (
  root: string,
  privateRoot: string | null,
  options: GitOptions & { readonly fetch?: typeof fetchOrigin | undefined },
) {
  const roots = checkouts(root, privateRoot);
  const heads = new Map<string, string>();
  for (const tree of roots) {
    if (
      (yield* git(
        tree,
        ["status", "--porcelain", "--untracked-files=normal"],
        options,
      )) !== ""
    ) {
      return yield* new PullError({
        message: `${tree}: local changes; pull left all checkouts untouched`,
      });
    }
    heads.set(tree, yield* mainHead(tree, options));
  }
  const selected = yield* releases(
    root,
    privateRoot,
    options,
    options.fetch ?? fetchOrigin,
  );
  const targets: Array<readonly [string, string]> = [[root, selected.public]];
  if (privateRoot !== null && selected.private !== null) {
    targets.push([privateRoot, selected.private]);
  }
  const notes: Array<string> = [];
  for (const [tree, release] of targets) {
    const name = path.basename(tree);
    const head = heads.get(tree) ?? "";
    if (
      !(yield* isAncestor(tree, head, release, options)) &&
      !(yield* isAheadOnMain(tree, head, release, options))
    ) {
      return yield* new PullError({
        message: `${tree}: selected release would discard local commits; no checkout was advanced`,
      });
    }
    const held = Number(
      yield* git(tree, ["rev-list", "--count", `${release}..${MAIN}`], options),
    );
    if (held > 0) {
      notes.push(
        `${name}: ${held === 1 ? "1 newer commit on main is" : `${String(held)} newer commits on main are`} held back until the tests pass there; this pull installs ${release.slice(0, 7)}`,
      );
    }
  }
  const verifiedHead = Effect.fnUntraced(function* (
    tree: string,
    release: string,
  ) {
    const initial = heads.get(tree) ?? "";
    const head = yield* mainHead(tree, options);
    const dirty = yield* git(
      tree,
      ["status", "--porcelain", "--untracked-files=normal"],
      options,
    );
    if (dirty !== "") {
      return yield* new PullError({
        message: `${tree}: changed during pull; no device files changed`,
      });
    }
    if (
      head !== initial &&
      !(
        (yield* isAncestor(tree, initial, head, options)) &&
        ((yield* isAncestor(tree, head, release, options)) ||
          (yield* isAheadOnMain(tree, head, release, options)))
      )
    ) {
      return yield* new PullError({
        message: `${tree}: changed during pull; no device files changed`,
      });
    }
    heads.set(tree, head);
    return head;
  });
  for (const [tree, release] of targets) {
    const head = yield* verifiedHead(tree, release);
    if (head !== release && (yield* isAncestor(tree, head, release, options))) {
      yield* checkNewPaths(tree, head, release, options);
    }
  }
  for (const [tree, release] of targets) {
    const head = yield* verifiedHead(tree, release);
    if (head !== release && (yield* isAncestor(tree, head, release, options))) {
      yield* git(
        tree,
        ["merge", "--ff-only", "--no-overwrite-ignore", release],
        options,
      );
    }
  }
  return { notes, selected };
});

export const clean = Effect.fn("clean")(function* (
  root: string,
  privateRoot: string | null,
  options: GitOptions,
) {
  for (const tree of checkouts(root, privateRoot)) {
    if (
      (yield* git(
        tree,
        ["status", "--porcelain", "--untracked-files=normal"],
        options,
      )) !== ""
    ) {
      return yield* new PullError({
        message: `${tree}: local changes; a release pull requires clean checkouts`,
      });
    }
  }
});

// ---------------------------------------------------------------------------------------------------------------------
// The machine's pull lock.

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
function interruptOnStopSignals<A, E, R>(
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
            message: `another pull still runs on this machine after ${String(patienceSeconds)} seconds (${who}); pull again once it has ended`,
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

// ---------------------------------------------------------------------------------------------------------------------
// The pull.

export interface PullOptions {
  readonly root: string;
  readonly privateRoot: string | null;
  readonly profile?: string | undefined;
  readonly resolvedProfile?: HostProfile | undefined;
  readonly update: boolean;
  readonly apply: boolean;
  readonly notes: boolean;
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
  readonly lockPollMs?: number | undefined;
  readonly mcpLockPauseMs?: number | undefined;
  readonly hooksReconcileTimeoutSeconds?: number | undefined;
  readonly clientRecordRefreshTimeoutSeconds?: number | undefined;
  readonly installedCheckTimeoutSeconds?: number | undefined;
  readonly agentBunInstall?:
    ((targetDir: string) => Effect.Effect<void, AgentBunError>) | undefined;
  readonly agentBunInstallCommand?: ReadonlyArray<string> | undefined;
  readonly agentBunTimeoutMs?: number | undefined;
}

/** The time as Python's datetime.now(timezone.utc).isoformat() writes it: to the microsecond, with no fraction when
 * the microseconds are 0. */
function isoUtcMicros(epochNanos: bigint): string {
  const seconds = new Date(Number(epochNanos / 1_000_000n))
    .toISOString()
    .slice(0, 19);
  const micros = (epochNanos / 1000n) % 1_000_000n;
  return `${seconds}${micros === 0n ? "" : `.${String(micros).padStart(6, "0")}`}+00:00`;
}

const AgentDeliveryOutput = Schema.Struct({
  digest: Schema.String,
});
// oxlint-disable-next-line anti-slop/require-excess-property-error -- scripts/deliver-agent.ts prints additional bundle metadata beyond the digest.
const decodeAgentDeliveryOutput = Schema.decodeUnknownResult(
  Schema.fromJsonString(AgentDeliveryOutput),
  { onExcessProperty: "ignore" },
);

const defaultInstallDeps = (
  repoRoot: string,
  options: PullOptions,
): Effect.Effect<void, PullError> => {
  const timeoutSeconds =
    options.installDepsTimeoutSeconds ?? BUN_DEPS_TIMEOUT_SECONDS;
  return runTree({
    cmd: [
      ...(options.installDepsCommand ?? [
        process.execPath,
        "install",
        "--frozen-lockfile",
      ]),
    ],
    cwd: repoRoot,
    env: nativeCliEnvironment(options.env),
    timeoutSeconds,
    stdout: "pipe",
    stderr: "pipe",
    stopWithCaller: true,
  }).pipe(
    Effect.catchTags({
      TreeTimeoutError: () =>
        Effect.fail(
          new PullError({
            message: `timed out after ${String(timeoutSeconds)} seconds`,
          }),
        ),
      TreeSpawnError: (error) =>
        Effect.fail(
          new PullError({ message: `did not start: ${error.message}` }),
        ),
    }),
    Effect.flatMap((result) => {
      if (result.exitCode !== 0) {
        const detail =
          text(result.stderr) ||
          text(result.stdout) ||
          `exited ${String(result.exitCode)}`;
        return Effect.fail(new PullError({ message: detail }));
      }
      return Effect.void;
    }),
  );
};

const DEPENDENCY_FIELDS = [
  "dependencies",
  "devDependencies",
  "optionalDependencies",
  "peerDependencies",
] as const;

function readJsonRecord(filePath: string): Record<string, unknown> | null {
  try {
    const stat = lstatOrAbsent(filePath);
    if (stat === undefined || stat.isSymbolicLink() || !stat.isFile()) {
      return null;
    }
    const parsed: unknown = JSON.parse(
      utf8(new Uint8Array(fs.readFileSync(filePath))),
    );
    return isPlainRecord(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function addDeclaredPackages(
  manifest: Record<string, unknown>,
  declared: Set<string>,
): number {
  let depCount = 0;
  for (const field of DEPENDENCY_FIELDS) {
    const section = manifest[field];
    if (isPlainRecord(section)) {
      for (const name of Object.keys(section)) {
        declared.add(name);
        depCount += 1;
      }
    }
  }
  const pkgName = manifest["name"];
  if (typeof pkgName === "string" && pkgName.length > 0) {
    declared.add(pkgName);
  }
  return depCount;
}

function collectDeclaredPackages(manifestRoot: string): Set<string> | null {
  const rootPkg = readJsonRecord(path.join(manifestRoot, "package.json"));
  if (rootPkg === null) {
    return null;
  }
  const declared = new Set<string>();
  let depCount = addDeclaredPackages(rootPkg, declared);

  const rawWorkspaces = rootPkg["workspaces"];
  if (rawWorkspaces !== undefined) {
    const patterns = Array.isArray(rawWorkspaces)
      ? rawWorkspaces
      : isPlainRecord(rawWorkspaces) && Array.isArray(rawWorkspaces["packages"])
        ? rawWorkspaces["packages"]
        : null;
    if (patterns === null) {
      return null;
    }
    let realManifestRoot: string;
    try {
      realManifestRoot = fs.realpathSync(manifestRoot);
    } catch {
      return null;
    }
    for (const rawPattern of patterns) {
      if (typeof rawPattern !== "string") {
        return null;
      }
      const trimmed = rawPattern.trim().replace(/\/+$/u, "");
      if (
        trimmed.length === 0 ||
        trimmed.startsWith("!") ||
        trimmed.startsWith("/") ||
        trimmed.includes("\\") ||
        trimmed.split("/").some((segment) => segment === "..")
      ) {
        return null;
      }
      const hasGlob = /[*?[\]{}]/u.test(trimmed);
      if (hasGlob) {
        let matches: Array<string>;
        try {
          matches = Array.from(
            new Bun.Glob(`${trimmed}/package.json`).scanSync({
              cwd: manifestRoot,
              onlyFiles: true,
              dot: false,
            }),
          );
        } catch {
          return null;
        }
        for (const relPkg of matches) {
          const pkgPath = path.resolve(manifestRoot, relPkg);
          let realPkgPath: string;
          try {
            realPkgPath = fs.realpathSync(pkgPath);
          } catch {
            return null;
          }
          const relFromRoot = path.relative(realManifestRoot, realPkgPath);
          if (
            relFromRoot.length === 0 ||
            relFromRoot.startsWith(`..${path.sep}`) ||
            path.isAbsolute(relFromRoot)
          ) {
            return null;
          }
          const wsPkg = readJsonRecord(pkgPath);
          if (wsPkg === null) {
            return null;
          }
          depCount += addDeclaredPackages(wsPkg, declared);
        }
      } else {
        const wsPkgPath = path.join(
          manifestRoot,
          ...trimmed.split("/"),
          "package.json",
        );
        const wsPkg = readJsonRecord(wsPkgPath);
        if (wsPkg === null) {
          return null;
        }
        depCount += addDeclaredPackages(wsPkg, declared);
      }
    }
  }

  return depCount > 0 ? declared : null;
}

function isBunStoreSymlink(
  linkPath: string,
  bunStoreRealPath: string,
): boolean {
  let rawTarget: string;
  let linkDirReal: string;
  try {
    rawTarget = fs.readlinkSync(linkPath);
    linkDirReal = fs.realpathSync(path.dirname(linkPath));
  } catch {
    return false;
  }
  const resolved = path.resolve(linkDirReal, rawTarget);
  const rel = path.relative(bunStoreRealPath, resolved);
  if (
    rel.length === 0 ||
    rel === ".." ||
    rel.startsWith(`..${path.sep}`) ||
    path.isAbsolute(rel)
  ) {
    return false;
  }
  const segments = rel.split(path.sep);
  return segments.length >= 3 && segments[1] === "node_modules";
}

function removeSymlinkOrJunction(target: string): void {
  try {
    whileHeld(() => fs.unlinkSync(target));
  } catch (error) {
    if (
      process.platform === "win32" &&
      (errorCodeOf(error) === "EPERM" || errorCodeOf(error) === "EISDIR")
    ) {
      whileHeld(() => fs.rmdirSync(target));
      return;
    }
    throw error;
  }
}

/** Remove top-level Bun isolated-linker symlinks (and their `.bin` shims) for packages no longer declared in
 * `manifestRoot/package.json` or its workspaces. Fails closed on missing or unreadable manifests and touches only
 * symlinks targeting `node_modules/.bun/<entry>/node_modules/...`. */
export function pruneStaleIsolatedNodeModules(
  manifestRoot: string,
  nodeModulesPath: string,
): ReadonlyArray<string> {
  const nmStat = lstatOrAbsent(nodeModulesPath);
  if (
    nmStat === undefined ||
    nmStat.isSymbolicLink() ||
    !nmStat.isDirectory()
  ) {
    return [];
  }
  const bunStorePath = path.join(nodeModulesPath, ".bun");
  const bunStoreStat = lstatOrAbsent(bunStorePath);
  if (
    bunStoreStat === undefined ||
    bunStoreStat.isSymbolicLink() ||
    !bunStoreStat.isDirectory()
  ) {
    return [];
  }
  let bunStoreRealPath: string;
  let nmRealPath: string;
  try {
    bunStoreRealPath = fs.realpathSync(bunStorePath);
    nmRealPath = fs.realpathSync(nodeModulesPath);
  } catch {
    return [];
  }
  const declared = collectDeclaredPackages(manifestRoot);
  if (declared === null) {
    return [];
  }

  const pruned: Array<string> = [];
  for (const entry of fs.readdirSync(nodeModulesPath, {
    withFileTypes: true,
  })) {
    if (entry.name.startsWith(".")) {
      continue;
    }
    const entryPath = path.join(nodeModulesPath, entry.name);
    if (entry.name.startsWith("@")) {
      const scopeStat = lstatOrAbsent(entryPath);
      if (
        scopeStat === undefined ||
        scopeStat.isSymbolicLink() ||
        !scopeStat.isDirectory()
      ) {
        continue;
      }
      for (const child of fs.readdirSync(entryPath, { withFileTypes: true })) {
        const pkgName = `${entry.name}/${child.name}`;
        if (declared.has(pkgName)) {
          continue;
        }
        const childPath = path.join(entryPath, child.name);
        const childStat = lstatOrAbsent(childPath);
        if (
          childStat !== undefined &&
          childStat.isSymbolicLink() &&
          isBunStoreSymlink(childPath, bunStoreRealPath)
        ) {
          removeSymlinkOrJunction(childPath);
          pruned.push(pkgName);
        }
      }
      if (fs.readdirSync(entryPath).length === 0) {
        try {
          fs.rmdirSync(entryPath);
        } catch {
          // Leave scope folder if recreated concurrently.
        }
      }
    } else {
      if (declared.has(entry.name)) {
        continue;
      }
      const entryStat = lstatOrAbsent(entryPath);
      if (
        entryStat !== undefined &&
        entryStat.isSymbolicLink() &&
        isBunStoreSymlink(entryPath, bunStoreRealPath)
      ) {
        removeSymlinkOrJunction(entryPath);
        pruned.push(entry.name);
      }
    }
  }

  if (pruned.length > 0) {
    const prunedSet = new Set(pruned);
    const binDir = path.join(nodeModulesPath, ".bin");
    const binStat = lstatOrAbsent(binDir);
    if (
      binStat !== undefined &&
      !binStat.isSymbolicLink() &&
      binStat.isDirectory()
    ) {
      let binRealPath: string | null = null;
      try {
        binRealPath = fs.realpathSync(binDir);
      } catch {
        binRealPath = null;
      }
      if (binRealPath !== null) {
        for (const binName of fs.readdirSync(binDir)) {
          const binPath = path.join(binDir, binName);
          const stat = lstatOrAbsent(binPath);
          if (stat === undefined || !stat.isSymbolicLink()) {
            continue;
          }
          let rawTarget: string;
          try {
            rawTarget = fs.readlinkSync(binPath);
          } catch {
            continue;
          }
          const resolved = path.resolve(binRealPath, rawTarget);
          const rel = path.relative(nmRealPath, resolved);
          if (
            rel.length === 0 ||
            rel === ".." ||
            rel.startsWith(`..${path.sep}`) ||
            path.isAbsolute(rel)
          ) {
            continue;
          }
          const parts = rel.split(path.sep);
          const first = parts[0];
          const second = parts[1];
          const targetPkg =
            first !== undefined && first.startsWith("@")
              ? second !== undefined
                ? `${first}/${second}`
                : ""
              : (first ?? "");
          if (prunedSet.has(targetPkg)) {
            removeSymlinkOrJunction(binPath);
          }
        }
      }
    }
  }

  return pruned.sort();
}

const syncBunDeps = Effect.fn("syncBunDeps")(function* (
  source: string,
  checkout: string,
  state: string,
  label: "public" | "private",
  options: PullOptions,
) {
  if (!options.apply) {
    return null;
  }
  const lockPath = path.join(source, "bun.lock");
  if (!isFile(lockPath)) {
    return null;
  }
  const digestResult = yield* Effect.try({
    try: () => {
      const hasher = new Bun.CryptoHasher("sha256");
      hasher.update(fs.readFileSync(lockPath));
      return hasher.digest("hex");
    },
    catch: (error) => osErrorText(error),
  }).pipe(Effect.result);
  if (Result.isFailure(digestResult)) {
    const detail = digestResult.failure;
    yield* options.say.err(`Bun dependencies not synced (${label}): ${detail}`);
    return {
      outcome: "failed",
      detail,
      left: true,
      attention: [detail],
    } as const;
  }
  const digest = digestResult.success;
  const expectedStamp = `${digest} ${path.resolve(checkout)}`;
  const stampPath = path.join(state, `bun-lock-${label}.sha256`);
  const nodeModulesPath = path.join(checkout, "node_modules");
  const prunedResult = yield* Effect.try({
    try: () => pruneStaleIsolatedNodeModules(source, nodeModulesPath),
    catch: (error) => osErrorText(error),
  }).pipe(Effect.result);
  if (Result.isFailure(prunedResult)) {
    const detail = prunedResult.failure;
    yield* options.say.err(`Bun dependencies not synced (${label}): ${detail}`);
    return {
      outcome: "failed",
      detail,
      left: true,
      attention: [detail],
    } as const;
  }
  const pruned = prunedResult.success;
  const recorded = yield* contents(stampPath).pipe(
    Effect.map((bytes) => (bytes === null ? null : utf8(bytes).trim())),
    Effect.orElseSucceed(() => null),
  );
  if (
    pruned.length === 0 &&
    recorded === expectedStamp &&
    fs.existsSync(nodeModulesPath)
  ) {
    return null;
  }
  const installer =
    options.installDeps ??
    ((root: string, _label: "public" | "private") =>
      defaultInstallDeps(root, options));
  const installError = yield* Effect.try({
    try: () => {
      if (!fs.existsSync(nodeModulesPath)) {
        fs.rmSync(stampPath, { force: true });
        fs.mkdirSync(nodeModulesPath);
      } else if (pruned.length > 0) {
        fs.rmSync(stampPath, { force: true });
      }
    },
    catch: (error) => new PullError({ message: osErrorText(error) }),
  }).pipe(
    Effect.andThen(() => installer(source, label)),
    Effect.as(null),
    Effect.catch((error) => Effect.succeed(error.message || String(error))),
  );
  if (installError !== null) {
    yield* options.say.err(
      `Bun dependencies not synced (${label}): ${installError}`,
    );
    return {
      outcome: "failed",
      detail: installError,
      left: true,
      attention: [installError],
    } as const;
  }
  const now = yield* Clock.currentTimeMillis;
  const writeError = yield* Effect.try({
    try: () => {
      fs.mkdirSync(state, { recursive: true });
      const tmp = path.join(
        state,
        `bun-lock-${label}.sha256.tmp-${String(process.pid)}-${String(now)}`,
      );
      try {
        fs.writeFileSync(tmp, `${expectedStamp}\n`, "utf8");
        whileHeld(() => fs.renameSync(tmp, stampPath));
      } catch (err) {
        try {
          fs.rmSync(tmp, { force: true });
        } catch {
          // Best-effort cleanup of temp file.
        }
        throw err;
      }
    },
    catch: (error) => osErrorText(error),
  }).pipe(
    Effect.as(null),
    Effect.catch((msg) => Effect.succeed(msg)),
  );
  if (writeError !== null) {
    yield* options.say.err(
      `Bun dependencies not synced (${label}): ${writeError}`,
    );
    return {
      outcome: "failed",
      detail: writeError,
      left: true,
      attention: [writeError],
    } as const;
  }
  const detail =
    pruned.length > 0
      ? `bun.lock ${digest.slice(0, 12)} (pruned ${String(pruned.length)} stale isolated ${pruned.length === 1 ? "link" : "links"})`
      : `bun.lock ${digest.slice(0, 12)}`;
  yield* options.say.out(`Bun dependencies synced (${label}): ${detail}`);
  return {
    outcome: "done",
    detail,
    left: false,
    attention: [],
  } as const;
});

const deliverAgent = Effect.fn("deliverAgent")(function* (
  options: PullOptions,
) {
  const privateRoot = options.privateRoot;
  if (!options.apply || privateRoot === null) {
    return null;
  }
  const script = path.join(privateRoot, AGENT_DELIVERY_SCRIPT);
  if (!isFile(script)) {
    return null;
  }
  const env: Record<string, string | undefined> = { ...options.env };
  if (process.platform === "win32" || options.platform === "win32") {
    for (const key of Object.keys(env)) {
      const upper = key.toUpperCase();
      if (upper === "HOME" || upper === "USERPROFILE") {
        delete env[key];
      }
    }
    env["USERPROFILE"] = options.home;
  }
  env["HOME"] = options.home;
  const result = yield* runTree({
    cmd: [process.execPath, "--no-env-file", script],
    cwd: privateRoot,
    env,
    timeoutSeconds: AGENT_DELIVERY_TIMEOUT_SECONDS,
    stdout: "pipe",
    stderr: "pipe",
    stopWithCaller: true,
  }).pipe(
    Effect.catchTags({
      TreeTimeoutError: () =>
        Effect.succeed(
          `timed out after ${String(AGENT_DELIVERY_TIMEOUT_SECONDS)} seconds`,
        ),
      TreeSpawnError: (error) =>
        Effect.succeed(`did not start: ${error.message}`),
    }),
  );
  if (typeof result === "string") {
    yield* options.say.err(`Agent bundle not delivered: ${result}`);
    return {
      outcome: "failed",
      detail: result,
      left: true,
      attention: [result],
    } as const;
  }
  if (result.exitCode !== 0) {
    const detail =
      text(result.stderr) ||
      text(result.stdout) ||
      `exited ${String(result.exitCode)}`;
    yield* options.say.err(`Agent bundle not delivered: ${detail}`);
    return {
      outcome: "failed",
      detail,
      left: true,
      attention: [detail],
    } as const;
  }
  const decoded = decodeAgentDeliveryOutput(text(result.stdout));
  const detail = Result.isSuccess(decoded) ? decoded.success.digest : undefined;
  yield* options.say.out(
    detail === undefined
      ? "Agent bundle delivered"
      : `Agent bundle delivered: ${detail}`,
  );
  return {
    outcome: "done",
    detail,
    left: false,
    attention: [],
  } as const;
});

const deliverHome = Effect.fn("deliverHome")(function* (
  options: PullOptions,
  state: string,
) {
  const privateRoot = options.privateRoot;
  if (
    privateRoot === null ||
    (options.platform !== "linux" &&
      options.platform !== "darwin" &&
      options.platform !== "win32")
  ) {
    return null;
  }
  const delivery: Delivery | string = yield* (
    options.platform === "win32"
      ? deliverWindowsHooks(privateRoot, options.home, state, {
          apply: options.apply,
        })
      : deliverHomeFiles(privateRoot, options.home, state, {
          apply: options.apply,
        })
  ).pipe(Effect.catch((error) => Effect.succeed(error.message)));
  if (typeof delivery === "string") {
    yield* options.say.err(`Home files not delivered: ${delivery}`);
    return {
      outcome: "failed",
      detail: delivery,
      left: true,
      attention: [delivery],
    } as const;
  }
  const lines = deliveryLines(delivery, options.apply);
  for (const line of lines) {
    yield* (
      line.startsWith("Home file left") ? options.say.err : options.say.out
    )(line);
  }
  const left =
    delivery.left.length > 0 || (!options.apply && delivery.written.length > 0);
  return {
    outcome:
      delivery.left.length > 0
        ? "left"
        : delivery.written.length > 0
          ? "changes"
          : "done",
    detail: `${String(delivery.written.length)} written, ${String(delivery.left.length)} left`,
    left,
    attention: options.apply
      ? deliveryLines({ ...delivery, written: [] }, true)
      : lines,
  } as const;
});

const syncAgentBunStep = Effect.fn("syncAgentBunStep")(function* (
  options: PullOptions,
) {
  if (options.privateRoot === null) {
    return null;
  }
  const outcome = yield* syncAgentBun(options.home, {
    apply: options.apply,
    env: nativeCliEnvironment(options.env),
    install: options.agentBunInstall,
    installCommand: options.agentBunInstallCommand,
    timeoutMs: options.agentBunTimeoutMs,
  }).pipe(Effect.catch((error) => Effect.succeed(error.message)));
  if (outcome === null) {
    return null;
  }
  if (typeof outcome === "string") {
    yield* options.say.err(`Agent Bun dependencies not synced: ${outcome}`);
    return {
      outcome: "failed",
      detail: outcome,
      left: true,
      attention: [outcome],
    } as const;
  }
  if (outcome.status === "pending") {
    const detail = outcome.reason ?? "sync pending";
    yield* options.say.out(`Agent Bun dependencies to sync: ${detail}`);
    return {
      outcome: "changes",
      detail,
      left: true,
      attention: [`Agent Bun dependencies to sync: ${detail}`],
    } as const;
  }
  if (outcome.status === "synced") {
    const detail = `synced ${outcome.digest.slice(0, 12)}`;
    yield* options.say.out(`Agent Bun dependencies synced: ${detail}`);
    return {
      outcome: "done",
      detail,
      left: false,
      attention: [],
    } as const;
  }
  return {
    outcome: "done",
    detail: "up to date",
    left: false,
    attention: [],
  } as const;
});

const reconcileHooks = Effect.fn("reconcileHooks")(function* (
  options: PullOptions,
) {
  const privateRoot = options.privateRoot;
  if (!options.apply || privateRoot === null || options.platform === "win32") {
    return null;
  }
  const script = path.join(privateRoot, HOOKS_RECONCILE_SCRIPT);
  if (!isFile(script)) {
    return null;
  }
  const env: Record<string, string | undefined> = { ...options.env };
  if (process.platform === "win32") {
    for (const key of Object.keys(env)) {
      const upper = key.toUpperCase();
      if (upper === "HOME" || upper === "USERPROFILE") {
        delete env[key];
      }
    }
    env["USERPROFILE"] = options.home;
  }
  env["HOME"] = options.home;
  const timeoutSeconds =
    options.hooksReconcileTimeoutSeconds ?? HOOKS_RECONCILE_TIMEOUT_SECONDS;
  const result = yield* runTree({
    cmd: [process.execPath, "--no-env-file", script],
    cwd: privateRoot,
    env,
    timeoutSeconds,
    stdout: "pipe",
    stderr: "pipe",
    stopWithCaller: true,
  }).pipe(
    Effect.catchTags({
      TreeTimeoutError: () =>
        Effect.succeed(`timed out after ${String(timeoutSeconds)} seconds`),
      TreeSpawnError: (error) =>
        Effect.succeed(`did not start: ${error.message}`),
    }),
  );
  if (typeof result === "string") {
    yield* options.say.err(`Hooks not reconciled: ${result}`);
    return {
      outcome: "failed",
      detail: result,
      left: true,
      attention: [result],
    } as const;
  }
  if (result.exitCode !== 0) {
    const detail =
      text(result.stderr) ||
      text(result.stdout) ||
      `exited ${String(result.exitCode)}`;
    yield* options.say.err(`Hooks not reconciled: ${detail}`);
    return {
      outcome: "failed",
      detail,
      left: true,
      attention: [detail],
    } as const;
  }
  const stdout = text(result.stdout);
  const detail = stdout.length > 0 ? stdout : undefined;
  yield* options.say.out(
    detail === undefined ? "Hooks reconciled" : `Hooks reconciled: ${detail}`,
  );
  return {
    outcome: "done",
    detail,
    left: false,
    attention: [],
  } as const;
});

const refreshClientRecord = Effect.fn("refreshClientRecord")(function* (
  options: PullOptions,
) {
  const privateRoot = options.privateRoot;
  if (!options.apply || privateRoot === null || options.platform === "win32") {
    return null;
  }
  const script = path.join(privateRoot, CLIENT_RECORD_REFRESH_SCRIPT);
  if (!isFile(script)) {
    return null;
  }
  const env: Record<string, string | undefined> = { ...options.env };
  if (process.platform === "win32") {
    for (const key of Object.keys(env)) {
      const upper = key.toUpperCase();
      if (upper === "HOME" || upper === "USERPROFILE") {
        delete env[key];
      }
    }
    env["USERPROFILE"] = options.home;
  }
  env["HOME"] = options.home;
  const timeoutSeconds =
    options.clientRecordRefreshTimeoutSeconds ??
    CLIENT_RECORD_REFRESH_TIMEOUT_SECONDS;
  const result = yield* runTree({
    cmd: [process.execPath, "--no-env-file", script],
    cwd: privateRoot,
    env,
    timeoutSeconds,
    stdout: "pipe",
    stderr: "pipe",
    stopWithCaller: true,
  }).pipe(
    Effect.catchTags({
      TreeTimeoutError: () =>
        Effect.succeed(`timed out after ${String(timeoutSeconds)} seconds`),
      TreeSpawnError: (error) =>
        Effect.succeed(`did not start: ${error.message}`),
    }),
  );
  if (typeof result === "string") {
    yield* options.say.err(`Client install record not refreshed: ${result}`);
    return {
      outcome: "failed",
      detail: result,
      left: true,
      attention: [result],
    } as const;
  }
  if (result.exitCode !== 0) {
    const detail =
      text(result.stderr) ||
      text(result.stdout) ||
      `exited ${String(result.exitCode)}`;
    yield* options.say.err(`Client install record not refreshed: ${detail}`);
    return {
      outcome: "failed",
      detail,
      left: true,
      attention: [detail],
    } as const;
  }
  const stdout = text(result.stdout);
  const detail = stdout.length > 0 ? stdout : undefined;
  if (detail !== undefined) {
    yield* options.say.out(`Client install record refreshed: ${detail}`);
  }
  return {
    outcome: "done",
    detail,
    left: false,
    attention: [],
  } as const;
});

const InstalledCheckOutput = Schema.Struct({
  summary: Schema.String,
  broken: Schema.Array(Schema.String),
  unclear: Schema.optional(Schema.Array(Schema.String)),
});
const decodeInstalledCheckOutput = Schema.decodeUnknownResult(
  Schema.fromJsonString(InstalledCheckOutput),
  { onExcessProperty: "error" },
);

function installedCheckFor(options: PullOptions, release: ReleaseCommits) {
  const privateRoot = options.privateRoot;
  if (
    privateRoot === null ||
    release.private === null ||
    options.platform === "win32"
  ) {
    return null;
  }
  const script = path.join(privateRoot, INSTALLED_CHECK_SCRIPT);
  if (!isFile(script)) {
    return null;
  }
  // A checker can write installed-check.json before failing. Only the pull
  // publishes a result after the process has exited.
  const file = path.join(stateFolder(options.home), "last-tool-check.json");
  const record = Effect.fnUntraced(function* (
    findings: typeof InstalledCheckOutput.Type | null,
  ) {
    const at = DateTime.formatIso(yield* DateTime.now);
    const result =
      findings === null
        ? { status: "incomplete" }
        : { broken: findings.broken, unclear: findings.unclear ?? [] };
    yield* Effect.try({
      try: () =>
        writeAtomicFileSync(
          file,
          `${JSON.stringify({ ...release, at, ...result }, null, 2)}\n`,
          {
            mode: 0o600,
            runRename: (publish) => whileHeld(publish),
          },
        ),
      catch: (error) =>
        new PullError({ message: `${file}: ${osErrorText(error)}` }),
    });
  });
  return {
    cwd: privateRoot,
    cmd: [
      process.execPath,
      "--no-env-file",
      script,
      "--release",
      release.public,
      release.private,
    ],
    record,
  };
}

const checkInstalledTools = Effect.fn("checkInstalledTools")(function* (
  options: PullOptions,
  check: NonNullable<ReturnType<typeof installedCheckFor>>,
) {
  const timeoutSeconds =
    options.installedCheckTimeoutSeconds ?? INSTALLED_CHECK_TIMEOUT_SECONDS;
  const result = yield* runTree({
    cmd: check.cmd,
    cwd: check.cwd,
    env: { ...options.env, HOME: options.home },
    timeoutSeconds,
    stdout: "pipe",
    stderr: "pipe",
    stopWithCaller: true,
    graceSeconds: INSTALLED_CHECK_GRACE_SECONDS,
  }).pipe(
    Effect.catchTags({
      TreeTimeoutError: () =>
        Effect.succeed(`timed out after ${String(timeoutSeconds)} seconds`),
      TreeSpawnError: (error) =>
        Effect.succeed(`did not start: ${error.message}`),
    }),
  );
  let unchecked: string;
  if (typeof result === "string") {
    unchecked = result;
  } else {
    const found = decodeInstalledCheckOutput(text(result.stdout));
    if (result.exitCode === 0 && Result.isSuccess(found)) {
      yield* check.record(found.success);
      const { summary, broken } = found.success;
      yield* options.say.out(`Installed tools checked: ${summary}`);
      for (const line of broken) {
        yield* options.say.err(`Installed tool broken: ${line}`);
      }
      if (broken.length > 0) {
        yield* options.say.err(
          "Dotfiles pull: the release is installed, but the tools above fail a real command; the next pull checks them again",
        );
      }
      return {
        outcome: broken.length > 0 ? "failed" : "done",
        detail: [summary, ...broken].join("; "),
        left: broken.length > 0,
        attention: broken,
      } as const;
    }
    unchecked =
      text(result.stderr) ||
      `exited ${String(result.exitCode)} without findings`;
  }
  yield* options.say.err(`Installed tools not checked: ${unchecked}`);
  return {
    outcome: "failed",
    detail: unchecked,
    left: true,
    attention: [`not checked: ${unchecked}`],
  } as const;
});

function platformOfNode(platform: NodeJS.Platform): Platform {
  if (platform === "win32") {
    return "windows";
  }
  if (platform === "darwin") {
    return "macos";
  }
  return "linux";
}

const pointMcpServers = Effect.fn("pointMcpServers")(function* (
  options: PullOptions,
  state: string,
  activeProfile: HostProfile | undefined,
) {
  const privateRoot = options.privateRoot;
  if (
    privateRoot === null ||
    (options.platform !== "linux" && options.platform !== "darwin") ||
    !profileHasCapability(activeProfile, "cua", true)
  ) {
    return null;
  }
  const outcome = yield* reconcileMcpServers(privateRoot, options.home, state, {
    apply: options.apply,
    env: options.env,
    lockPauseMs: options.mcpLockPauseMs,
  }).pipe(Effect.catch((error) => Effect.succeed(error.message)));
  if (typeof outcome === "string") {
    yield* options.say.err(`MCP servers not pointed: ${outcome}`);
    return {
      outcome: "failed",
      detail: outcome,
      left: true,
      attention: [outcome],
    } as const;
  }
  if (outcome === null) {
    return null;
  }
  const lines = mcpLines(outcome, options.apply);
  for (const line of lines) {
    yield* (
      line.startsWith("MCP server left") ? options.say.err : options.say.out
    )(line);
  }
  return {
    outcome:
      outcome.left.length > 0
        ? "left"
        : outcome.changed.length > 0
          ? "changes"
          : "done",
    detail: `${String(outcome.changed.length)} changed, ${String(outcome.left.length)} left`,
    left:
      outcome.left.length > 0 || (!options.apply && outcome.changed.length > 0),
    attention: options.apply ? lines.slice(outcome.changed.length) : lines,
  } as const;
});

const RUN_STATUSES = ["done", "changes_remain", "failed", "stopped"] as const;
type PullOutcome = {
  readonly status: FinishedPull["status"];
  readonly ending: Ending;
};

function outcomeFromExit(exit: Exit.Exit<PullOutcome>) {
  if (Exit.isSuccess(exit)) {
    const { status, ending } = exit.value;
    return { status, exitCode: ending.exitCode, stop: ending.stop };
  }
  if (!Cause.hasInterruptsOnly(exit.cause)) {
    return {
      status: "failed",
      exitCode: 3,
      stop: Cause.pretty(exit.cause),
    } as const;
  }
  let exitCode = 130;
  Runtime.defaultTeardown(exit, (code) => {
    exitCode = code;
  });
  return {
    status: "stopped",
    exitCode,
    stop: `Pull interrupted (exit ${String(exitCode)})`,
  } as const;
}

// A developer's git pull or edit can change the original checkouts while the device lock is held.
const releaseSources = Effect.fn("releaseSources")(function* (
  options: PullOptions,
  release: ReleaseCommits,
  state: string,
  gitOptions: GitOptions,
) {
  const folder = yield* Effect.acquireRelease(
    Effect.try({
      try: () => fs.mkdtempSync(path.join(state, "release-")),
      catch: (error) => new PullError({ message: osErrorText(error) }),
    }),
    (dir) =>
      Effect.try({
        try: () => fs.rmSync(dir, { recursive: true, force: true }),
        catch: osErrorText,
      }).pipe(
        Effect.catch((message) =>
          options.say.err(`Release files left in ${dir}: ${message}`),
        ),
      ),
  );
  const snapshot = Effect.fnUntraced(function* (
    checkout: string,
    commit: string,
    name: string,
  ) {
    const root = path.join(folder, name);
    yield* git(
      checkout,
      [
        "clone",
        "--local",
        "--shared",
        "--no-checkout",
        "--quiet",
        "--config",
        `core.hooksPath=${path.join(folder, "no-hooks")}`,
        "--",
        ".",
        root,
      ],
      gitOptions,
    );
    yield* git(
      root,
      ["checkout", "--quiet", "--detach", commit, "--"],
      gitOptions,
    );
    const modules = path.resolve(checkout, "node_modules");
    if (fs.existsSync(modules) || isFile(path.join(root, "bun.lock"))) {
      yield* Effect.try({
        try: () =>
          fs.symlinkSync(modules, path.join(root, "node_modules"), "junction"),
        catch: (error) => new PullError({ message: osErrorText(error) }),
      });
    }
    return root;
  });
  return {
    ...options,
    root: yield* snapshot(options.root, release.public, "dotfiles"),
    privateRoot:
      options.privateRoot === null || release.private === null
        ? null
        : yield* snapshot(
            options.privateRoot,
            release.private,
            "dotfiles-private",
          ),
  };
});

/** Pull reviewed dotfiles releases and reconcile this device, in pull.py's order: the lock, the update, the clean
 * check, the tools and optional client install record refresh before an applying sync, the sync, the agent bundle
 * (on --apply when the private checkout defines scripts/deliver-agent.ts), the home files, agent-bun (when the
 * private checkout is present and ~/.config/agent-bun/{package.json,bun.lock} exists), POSIX hook reconciliation
 * (on --apply when the private checkout defines scripts/reconcile-hooks.ts) and MCP servers after a sync that nothing
 * blocked, and after an applied sync the tools, optional client install record refresh, the release receipt, the
 * sweep of old plugin builds and the check of the installed tools (when the private checkout defines
 * scripts/check-installed.ts). Never fails: a stop is an ending with status 3 that names its reason. */
export const pull = (options: PullOptions) =>
  Effect.gen(function* () {
    const steps: Array<StepRecord> = [];
    const attention: Array<PullAttention> = [];
    let stage: FinishedPull["stage"] = "fetch";
    let failingStep = "fetch";
    let running: RunningPull | undefined;
    let syncEnding: SyncEnding | undefined;
    const record = (
      step: string,
      outcome: StepRecord["outcome"],
      detail?: string,
    ) =>
      steps.push(
        detail === undefined ? { step, outcome } : { step, outcome, detail },
      );
    const gitOptions: GitOptions = { env: options.env, git: options.git };
    const install =
      options.installTools ??
      ((home: string, state: string) =>
        installTools(home, state, { stdout: options.syncStdout }));
    const state = stateFolder(options.home);
    const { runId } = options;
    const stop = (
      status: "stopped" | "failed",
      reason: string,
    ): Effect.Effect<PullOutcome> =>
      Effect.as(options.say.err(`Dotfiles pull stopped: ${reason}`), {
        status,
        ending: endingOf("pull", 3, steps, reason),
      });
    const run = Effect.gen(function* () {
      if (runId !== undefined) {
        yield* Effect.uninterruptible(
          Effect.gen(function* () {
            const receipt: RunningPull = {
              runId,
              status: "running",
              pid: process.pid,
              procStart: processStart(),
              startedAt: DateTime.formatIso(yield* DateTime.now),
              public: null,
              private: null,
            };
            yield* writePullRun(state, receipt, "start");
            running = receipt;
          }),
        );
      }
      yield* refuseLinkedAgentHomes(options.env).pipe(
        Effect.mapError((error) => new PullError({ message: error.message })),
      );
      return yield* withPullLock(
        path.join(state, "pull.lock"),
        options.waitSeconds,
        {
          command: options.command,
          pollMs: options.lockPollMs,
          say: options.say,
        },
        Effect.gen(function* () {
          record("lock", "done");
          let selected: ReleaseCommits | undefined;
          if (options.update) {
            const updated = yield* update(
              options.root,
              options.privateRoot,
              gitOptions,
            );
            selected = updated.selected;
            const { notes } = updated;
            for (const note of notes) {
              yield* options.say.out(note);
            }
            record(
              "update",
              "done",
              notes.length > 0 ? notes.join("; ") : undefined,
            );
          }
          yield* clean(options.root, options.privateRoot, gitOptions);
          record("clean", "done");
          const release =
            options.apply || running !== undefined || selected !== undefined
              ? yield* releaseCommits(options, gitOptions, selected)
              : null;
          if (running !== undefined && release !== null) {
            running = { ...running, ...release };
            yield* writePullRun(state, running, "replace");
          }
          const sources =
            (options.apply || selected !== undefined) && release !== null
              ? yield* releaseSources(options, release, state, gitOptions)
              : options;
          stage = "sync";
          failingStep = "sync";
          let left = false;
          let publicDepsFailed = false;
          if (options.apply) {
            // A sync that wrote the mise config and stopped before its tools installed leaves Codex's launcher asking
            // mise for a Node that is not there, and every later sync then stops while reading Codex.
            const before = yield* install(options.home, state).pipe(
              Effect.as(null),
              Effect.catch((error) => Effect.succeed(error.message)),
            );
            if (before !== null) {
              yield* options.say.err(
                `Dotfiles pull: the tools the mise config pins did not install before the sync: ${before}`,
              );
            }
            record(
              "tools-before-sync",
              before === null ? "done" : "failed",
              before ?? undefined,
            );
            // Sync public Bun dependencies before sync.run() executes the newly fast-forwarded CLI.
            const publicDeps = yield* syncBunDeps(
              sources.root,
              options.root,
              state,
              "public",
              options,
            );
            if (publicDeps !== null) {
              record("bun-deps-public", publicDeps.outcome, publicDeps.detail);
              for (const detail of publicDeps.attention) {
                attention.push({
                  step: "bun-deps-public",
                  kind: publicDeps.outcome,
                  detail,
                });
              }
              publicDepsFailed = publicDeps.outcome === "failed";
              left = publicDeps.left || left;
            }
            const clientRecordBefore = yield* refreshClientRecord(sources);
            if (clientRecordBefore !== null) {
              record(
                "client-record-before-sync",
                clientRecordBefore.outcome,
                clientRecordBefore.detail,
              );
            }
          }
          const activeProfile =
            options.resolvedProfile ??
            (yield* Effect.try({
              try: () =>
                loadHostProfileForRoots({
                  publicSetupRoot: path.join(sources.root, "setup"),
                  privateSetupRoot:
                    sources.privateRoot === null
                      ? null
                      : path.join(sources.privateRoot, "setup"),
                  platform: platformOfNode(options.platform),
                  wsl: options.platform === "linux" && isWslHost(),
                  home: options.home,
                  cliProfile: options.profile,
                  env: options.env,
                }),
              catch: (error) =>
                new PullError({
                  message:
                    error instanceof Error ? error.message : String(error),
                }),
            }));
          const sync = yield* SyncStep;
          // Windows gets an hour: there the first open of each of the sync's 15,400 files waits on Defender's scan.
          syncEnding = yield* sync.run({
            installRoot: options.root,
            root: sources.root,
            privateRoot: sources.privateRoot,
            ...(options.profile !== undefined
              ? { profile: options.profile }
              : {}),
            state,
            apply: options.apply,
            notes: options.notes,
            timeoutSeconds: options.platform === "win32" ? 3600 : 1200,
            stdout: options.syncStdout,
          });
          const { status } = syncEnding;
          record("sync", SYNC_OUTCOMES[status], STATUS_NAMES[status]);
          let privateDepsFailed = false;
          let agentFailed = false;
          let homeFailed = false;
          let agentBunFailed = false;
          let hooksFailed = false;
          let mcpFailed = false;
          if (status === 0 || status === 1) {
            if (sources.privateRoot !== null && options.privateRoot !== null) {
              const privateDeps = yield* syncBunDeps(
                sources.privateRoot,
                options.privateRoot,
                state,
                "private",
                options,
              );
              if (privateDeps !== null) {
                record(
                  "bun-deps-private",
                  privateDeps.outcome,
                  privateDeps.detail,
                );
                for (const detail of privateDeps.attention) {
                  attention.push({
                    step: "bun-deps-private",
                    kind: privateDeps.outcome,
                    detail,
                  });
                }
                privateDepsFailed = privateDeps.outcome === "failed";
                left = privateDeps.left || left;
              }
            }
            // Before home files so Windows hook registration sees the delivered agent bundle.
            if (!privateDepsFailed) {
              const agent = yield* deliverAgent(sources);
              if (agent !== null) {
                record("agent-bundle", agent.outcome, agent.detail);
                for (const detail of agent.attention) {
                  attention.push({
                    step: "agent-bundle",
                    kind: agent.outcome,
                    detail,
                  });
                }
                agentFailed = agent.outcome === "failed";
                left = agent.left || left;
              }
            }
            // Before the tools, so that a failed install holds back no home file.
            const home = yield* deliverHome(sources, state);
            if (home !== null) {
              record("home-files", home.outcome, home.detail);
              for (const detail of home.attention) {
                attention.push({
                  step: "home-files",
                  kind: home.outcome,
                  detail,
                });
              }
              homeFailed = home.outcome === "failed";
              left = home.left || left;
            }
            if (!homeFailed && sources.privateRoot !== null) {
              const agentBun = yield* syncAgentBunStep(sources);
              if (agentBun !== null) {
                record("agent-bun", agentBun.outcome, agentBun.detail);
                for (const detail of agentBun.attention) {
                  attention.push({
                    step: "agent-bun",
                    kind: agentBun.outcome,
                    detail,
                  });
                }
                agentBunFailed = agentBun.outcome === "failed";
                left = agentBun.left || left;
              }
            }
            if (!privateDepsFailed && !agentFailed) {
              const hooks = yield* reconcileHooks(sources);
              if (hooks !== null) {
                record("hooks-reconcile", hooks.outcome, hooks.detail);
                for (const detail of hooks.attention) {
                  attention.push({
                    step: "hooks-reconcile",
                    kind: hooks.outcome,
                    detail,
                  });
                }
                hooksFailed = hooks.outcome === "failed";
                left = hooks.left || left;
              }
            }
            // After the home files, which bring the wrapper it points the servers at.
            const servers = yield* pointMcpServers(
              sources,
              state,
              activeProfile,
            );
            if (servers !== null) {
              record("mcp-servers", servers.outcome, servers.detail);
              for (const detail of servers.attention) {
                attention.push({
                  step: "mcp-servers",
                  kind: servers.outcome,
                  detail,
                });
              }
              mcpFailed = servers.outcome === "failed";
              left = servers.left || left;
            }
          }
          let clientRecordFailed = false;
          if ((status === 0 || status === 1) && options.apply) {
            stage = "tools";
            failingStep = "tools";
            yield* install(options.home, state);
            record("tools-after-sync", "done");
            if (!privateDepsFailed) {
              const clientRecordAfter = yield* refreshClientRecord(sources);
              if (clientRecordAfter !== null) {
                record(
                  "client-record-after-tools",
                  clientRecordAfter.outcome,
                  clientRecordAfter.detail,
                );
                for (const detail of clientRecordAfter.attention) {
                  attention.push({
                    step: "client-record-after-tools",
                    kind: clientRecordAfter.outcome,
                    detail,
                  });
                }
                clientRecordFailed = clientRecordAfter.outcome === "failed";
                left = clientRecordAfter.left || left;
              }
            }
          }
          const depsFailed = publicDepsFailed || privateDepsFailed;
          const postSyncFailures = [
            ...(depsFailed ? ["Bun dependency sync"] : []),
            ...(agentFailed ? ["agent bundle delivery"] : []),
            ...(homeFailed ? ["home file delivery"] : []),
            ...(agentBunFailed ? ["agent-bun dependency sync"] : []),
            ...(hooksFailed ? ["hook reconciliation"] : []),
            ...(mcpFailed ? ["MCP server configuration"] : []),
            ...(clientRecordFailed ? ["client install record refresh"] : []),
          ];
          if (status === 1 && options.apply) {
            yield* options.say.err(
              "Dotfiles pull: managed changes remain after applying, listed above under drift; the pair is not recorded as applied, and the next pull retries them",
            );
          } else if (
            status === 0 &&
            postSyncFailures.length > 0 &&
            options.apply
          ) {
            yield* options.say.err(
              `Dotfiles pull: ${postSyncFailures.join(", ")} failed; the pair is not recorded as applied, and the next pull retries it`,
            );
          }
          if (
            status === 0 &&
            !depsFailed &&
            !agentFailed &&
            !hooksFailed &&
            !homeFailed &&
            !agentBunFailed &&
            !mcpFailed &&
            !clientRecordFailed &&
            options.apply &&
            release !== null
          ) {
            stage = "finalize";
            // A repeat keeps the original installation date. Retire its old pass
            // before publishing the installation, even if the checker never starts.
            const check = installedCheckFor(sources, release);
            if (check !== null) {
              failingStep = "installed-tools";
              yield* check.record(null);
            }
            failingStep = "receipt";
            yield* writeAppliedReceipt(state, release);
            record("receipt", "done");
            failingStep = "old-builds";
            const roots = DeviceRoots.current({
              home: options.home,
              env: options.env,
            });
            const swept = yield* sweepOldBuilds(
              roots.claudeHome,
              path.join(state, "builds-out-of-use.json"),
              (yield* Clock.currentTimeMillis) / 1000,
              (options.machineStarted ?? machineStarted)(),
            );
            for (const [build, reason] of swept.left) {
              yield* options.say.err(
                `Old plugin build left in place: ${build}: ${reason}`,
              );
            }
            for (const build of swept.removed) {
              yield* options.say.err(
                `Dotfiles pull: removed the old plugin build ${build}`,
              );
            }
            record(
              "old-builds",
              "done",
              `${String(swept.removed.length)} removed`,
            );
            // After the receipt, because a broken tool does not undo the installation.
            if (check !== null) {
              failingStep = "installed-tools";
              const tools = yield* checkInstalledTools(sources, check);
              record("installed-tools", tools.outcome, tools.detail);
              for (const detail of tools.attention) {
                attention.push({
                  step: "installed-tools",
                  kind: tools.outcome,
                  detail,
                });
              }
              left = tools.left || left;
            }
          }
          // 1 from an applying pull says that a managed file/server still differs or a post-sync step failed.
          const exit: Status = status === 0 && left ? 1 : status;
          if (exit === 0) {
            stage = "complete";
            failingStep = "complete";
          } else if (exit === 1) {
            stage = "sync";
            failingStep = "sync";
          }
          return {
            ending: endingOf("pull", exit, steps, null),
            status: RUN_STATUSES[exit],
          };
        }).pipe(Effect.scoped),
      );
    }).pipe(
      Effect.catch((error) =>
        stop(
          error instanceof PullError && stage === "fetch"
            ? "stopped"
            : "failed",
          error.message,
        ),
      ),
      Effect.catchDefect((defect) =>
        stop(
          "failed",
          `dotfiles pull crashed with ${Cause.pretty(Cause.die(defect))}`,
        ),
      ),
    );
    return yield* interruptOnStopSignals(run).pipe(
      Effect.onExit(
        Effect.fnUntraced(function* (exit) {
          if (running === undefined) {
            return;
          }
          const outcome = outcomeFromExit(exit);
          const report = syncEnding?.report;
          const reason = outcome.stop ?? syncEnding?.stop;
          const observed = syncEnding?.status;
          const leftSummary =
            observed === 0 &&
            outcome.status === "changes_remain" &&
            attention.length > 0
              ? attention.map(({ detail }) => detail).join("; ")
              : undefined;
          yield* writePullRun(
            state,
            {
              ...running,
              status: outcome.status,
              exitCode: outcome.exitCode,
              finishedAt: DateTime.formatIso(yield* DateTime.now),
              stage,
              configApplied: options.apply && observed === 0,
              toolsInstalled: steps.some(
                ({ step, outcome }) =>
                  step === "tools-after-sync" && outcome === "done",
              ),
              managedChanges:
                report?.managedChanges ?? (observed === 0 ? 0 : null),
              blockingIssues:
                report?.blockingIssues ??
                (observed === 0 || observed === 1 ? 0 : null),
              summary:
                reason ??
                leftSummary ??
                report?.summary ??
                outcome.status.replace("_", " "),
              attention: [
                ...(report?.attention ?? []),
                ...attention,
                ...(reason === undefined
                  ? []
                  : [
                      {
                        step: failingStep,
                        kind: outcome.status,
                        detail: reason,
                      },
                    ]),
              ],
            },
            "replace",
          ).pipe(
            Effect.catch((error) =>
              Exit.isSuccess(exit)
                ? Effect.fail(error)
                : options.say.err(`Dotfiles pull stopped: ${error.message}`),
            ),
          );
        }),
      ),
      Effect.catch((error) => stop("failed", error.message)),
      Effect.map(({ ending }) => ending),
    );
  });

const releaseCommits = Effect.fnUntraced(function* (
  options: PullOptions,
  gitOptions: GitOptions,
  selected: ReleaseCommits | undefined,
) {
  if (!options.apply) {
    if (selected !== undefined) {
      return selected;
    }
    const head = (tree: string) => git(tree, ["rev-parse", "HEAD"], gitOptions);
    return {
      public: yield* head(options.root),
      private:
        options.privateRoot === null ? null : yield* head(options.privateRoot),
    };
  }
  if (selected === undefined && options.privateRoot !== null) {
    // Diagnose a local branch before contacting either remote, even when offline.
    yield* requireMain(options.root, gitOptions);
    yield* requireMain(options.privateRoot, gitOptions);
  }
  const release =
    selected ??
    (yield* releases(options.root, options.privateRoot, gitOptions, null));
  const requireHead = Effect.fnUntraced(function* (
    tree: string,
    commit: string | null,
  ) {
    if (commit === null) return;
    const head = yield* mainHead(tree, gitOptions);
    if (head === commit) return;
    if (yield* isAheadOnMain(tree, head, commit, gitOptions)) return;
    return yield* new PullError({
      message: `${tree}: HEAD must match origin/tested to install. Run pull with --update after the full run on main passes.`,
    });
  });
  yield* requireHead(options.root, release.public);
  if (options.privateRoot !== null)
    yield* requireHead(options.privateRoot, release.private);
  return release;
});

const writeAppliedReceipt = Effect.fn("writeAppliedReceipt")(function* (
  state: string,
  commits: ReleaseCommits,
) {
  const receipt = path.join(state, "last-applied.json");
  const before = yield* contents(receipt);
  const previous = yield* Effect.try({
    try: (): unknown => (before === null ? {} : JSON.parse(utf8(before))),
    catch: (error) =>
      new PullError({ message: `${receipt}: ${osErrorText(error)}` }),
  });
  if (!isPlainRecord(previous)) {
    return yield* new PullError({
      message: `${receipt}: holds no table of commits`,
    });
  }
  if (
    previous["public"] === commits.public &&
    previous["private"] === commits.private &&
    previous["toolsInstalled"] === true
  ) {
    return;
  }
  const at = isoUtcMicros(yield* wallClockNanos);
  yield* new Files(path.join(state, "receipt-backups")).write(
    receipt,
    new TextEncoder().encode(
      `${JSON.stringify({ at, ...commits, toolsInstalled: true }, null, 2)}\n`,
    ),
    before,
  );
});
