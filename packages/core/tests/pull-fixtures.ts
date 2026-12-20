import * as fs from "node:fs";
import * as path from "node:path";
import { ProcessLock } from "@dotfiles/platform";
import { NULL_DEVICE, makeTempDir } from "@dotfiles/platform/testing";
import { Effect, Layer, Schema } from "effect";
import { pull, PullRunReceipt, SyncStep, SyncStepError } from "../src/index.ts";
import type {
  Ending,
  PullOptions,
  Say,
  Status,
  SyncEnding,
  SyncRequest,
} from "../src/index.ts";

/** The test process's environment without what would point a run at the developer's own agent homes or git config. */
export const ENV: Readonly<Record<string, string | undefined>> = (() => {
  const env: Record<string, string | undefined> = {
    ...process.env,
    // Python's os.devnull: git for Windows opens `nul` but refuses Node's `\\.\nul`.
    GIT_CONFIG_GLOBAL: NULL_DEVICE,
    GIT_CONFIG_NOSYSTEM: "1",
  };
  delete env["CLAUDE_CONFIG_DIR"];
  delete env["CODEX_HOME"];
  return env;
})();

export const PYTHON = Bun.which("python3") ?? Bun.which("python");

export function tempRoot(prefix = "dotfiles-pull-"): string {
  return makeTempDir(prefix);
}

export function gitIn(root: string, ...args: ReadonlyArray<string>): string {
  const result = Bun.spawnSync(["git", "-C", root, ...args], {
    env: ENV,
    stdout: "pipe",
    stderr: "pipe",
  });
  if (result.exitCode !== 0) {
    throw new Error(
      `git ${args.join(" ")} failed: ${result.stderr.toString()}`,
    );
  }
  return result.stdout.toString().trim();
}

export function repository(root: string, name: string): string {
  const folder = path.join(root, name);
  fs.mkdirSync(folder, { recursive: true });
  gitIn(folder, "init", "-q", "-b", "main");
  gitIn(folder, "config", "user.email", "test@example.invalid");
  gitIn(folder, "config", "user.name", "Test");
  return folder;
}

export function commit(root: string, name: string, text: string): string {
  const file = path.join(root, ...name.split("/"));
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
  gitIn(root, "add", name);
  gitIn(
    root,
    "-c",
    "user.email=test@example.invalid",
    "-c",
    "user.name=Test",
    "commit",
    "-qm",
    "fixture",
  );
  return gitIn(root, "rev-parse", "HEAD");
}

function markReleased(root: string): void {
  const origin = gitIn(root, "remote", "get-url", "origin");
  gitIn(origin, "pull", "-q", "--ff-only", root, "HEAD");
  gitIn(root, "update-ref", "refs/remotes/origin/main", "HEAD");
  gitIn(root, "update-ref", "refs/remotes/origin/tested", "HEAD");
}

export function commitRelease(root: string, name: string, text: string): void {
  commit(root, name, text);
  markReleased(root);
}

export function clone(root: string, source: string, name: string): string {
  const folder = path.join(root, name);
  // A CRLF checkout would look locally edited on Windows.
  gitIn(root, "clone", "-q", "-c", "core.autocrlf=false", source, folder);
  return folder;
}

/** The public and private pair a pull installs from, each a clone of an origin with one commit. Every commit on main
 * counts as tested at once, until a test calls setTested. */
export class Pair {
  readonly root = tempRoot();
  readonly publicOrigin = repository(this.root, "public-origin");
  readonly initial = commit(this.publicOrigin, "content", "first");
  readonly privateOrigin = repository(this.root, "private-origin");
  readonly privateInitial = commit(
    this.privateOrigin,
    "release.toml",
    `public_commit = "${this.initial}"\n`,
  );
  readonly public: string;
  readonly private: string;
  readonly home = path.join(this.root, "home");
  readonly state = path.join(this.home, ".local", "state", "dotfiles");
  readonly receipt = path.join(this.state, "last-applied.json");
  readonly runs = path.join(this.state, "pull-runs");

  constructor() {
    for (const origin of [this.publicOrigin, this.privateOrigin]) {
      gitIn(origin, "symbolic-ref", "refs/heads/tested", "refs/heads/main");
    }
    this.public = clone(this.root, this.publicOrigin, "public");
    this.private = clone(this.root, this.privateOrigin, "private");
  }

  /** Point an origin's tested branch at one commit, or remove it. */
  setTested(origin: string, at: string | null): void {
    gitIn(
      origin,
      "update-ref",
      "--no-deref",
      ...(at === null
        ? ["-d", "refs/heads/tested"]
        : ["refs/heads/tested", at]),
    );
  }

  head(tree: string): string {
    return gitIn(tree, "rev-parse", "HEAD");
  }

  dispose(): void {
    fs.rmSync(this.root, { recursive: true, force: true });
  }
}

export function readPullRun(pair: Pair, runId: string): PullRunReceipt {
  const file = path.join(pair.runs, `${runId}.json`);
  return Schema.decodeSync(Schema.fromJsonString(PullRunReceipt), {
    onExcessProperty: "error",
  })(fs.readFileSync(file, "utf8"));
}

export interface Heard {
  readonly out: Array<string>;
  readonly err: Array<string>;
  readonly say: Say;
}

export function listener(): Heard {
  const out: Array<string> = [];
  const err: Array<string> = [];
  return {
    out,
    err,
    say: {
      out: (line) => Effect.sync(() => void out.push(line)),
      err: (line) => Effect.sync(() => void err.push(line)),
    },
  };
}

/** A sync step that ends with the statuses given, one per run, and keeps each request. */
export function fakeSync(
  ...statuses: ReadonlyArray<Status | "crash" | "stop">
) {
  const requests: Array<SyncRequest> = [];
  const layer = Layer.succeed(
    SyncStep,
    SyncStep.of({
      run: (request) =>
        Effect.suspend(() => {
          requests.push(request);
          const status =
            statuses[Math.min(requests.length - 1, statuses.length - 1)] ?? 0;
          if (status === "crash") {
            return Effect.die(
              new TypeError("'list' object has no attribute 'get'"),
            );
          }
          if (status === "stop") {
            return Effect.fail(
              new SyncStepError({
                message: "sync.py exited 1 without recording how it ended",
              }),
            );
          }
          return Effect.succeed({ status });
        }),
    }),
  );
  return { requests, layer };
}

export interface RunOptions extends Partial<PullOptions> {
  readonly sync?: Layer.Layer<SyncStep>;
  readonly heard?: Heard;
}

/** pull with the pair's checkouts and home, a sync that ends 0, no tool installs, on Linux, unless options say else. */
export function runPull(pair: Pair, options: RunOptions = {}): Promise<Ending> {
  const heard = options.heard ?? listener();
  return Effect.runPromise(
    pull({
      root: pair.public,
      privateRoot: pair.private,
      update: false,
      apply: false,
      notes: false,
      waitSeconds: 0,
      home: pair.home,
      platform: "linux",
      env: ENV,
      command: "dotfiles pull --test",
      say: heard.say,
      syncStdout: "inherit",
      installTools: () => Effect.void,
      machineStarted: () => null,
      lockPollMs: 10,
      mcpLockPauseMs: 0,
      ...options,
    }).pipe(
      Effect.provide(
        Layer.mergeAll(ProcessLock.layer, options.sync ?? fakeSync(0).layer),
      ),
    ),
  );
}

/** A stand-in packages/cli/src/index.ts that records status, the way `dotfiles sync --ending` ends, and then runs then. */
export function recordingBunSync(
  status: unknown,
  then = "",
  details?: Omit<SyncEnding, "status">,
): string {
  return [
    'import * as fs from "node:fs";',
    'const ending = process.argv[process.argv.indexOf("--ending") + 1] ?? "";',
    `fs.writeFileSync(ending, ${JSON.stringify(JSON.stringify({ status, ...details }))}, "utf8");`,
    then,
  ].join("\n");
}

/** The value at keys inside a JSON-like value, or undefined. */
export function dig(value: unknown, ...keys: ReadonlyArray<string>): unknown {
  let at: unknown = value;
  for (const key of keys) {
    if (typeof at !== "object" || at === null || Array.isArray(at)) {
      return undefined;
    }
    at = Object.getOwnPropertyDescriptor(at, key)?.value;
  }
  return at;
}

export function releaseRemoval(root: string, name: string): void {
  gitIn(root, "rm", "-q", name);
  gitIn(
    root,
    "-c",
    "user.email=test@example.invalid",
    "-c",
    "user.name=Test",
    "commit",
    "-qm",
    "remove",
  );
  markReleased(root);
}
