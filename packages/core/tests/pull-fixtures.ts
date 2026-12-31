import * as fs from "node:fs";
import * as path from "node:path";
import { ProcessLock } from "@dotfiles/platform";
import {
  IS_WINDOWS,
  NULL_DEVICE,
  makeTempDir,
  removeTempDir,
} from "@dotfiles/platform/testing";
import { Effect, Layer, Result, Schema } from "effect";
import {
  pull,
  PullRunId,
  PullRunReceipt,
  SyncStep,
  SyncStepError,
} from "../src/index.ts";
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

export function markReleased(root: string): void {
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

interface SnapshotFile {
  readonly rel: string;
  readonly bytes: Uint8Array;
  readonly executable: boolean;
}

interface PairTemplate {
  readonly dirs: ReadonlyArray<string>;
  readonly files: ReadonlyArray<SnapshotFile>;
  readonly initial: string;
  readonly privateInitial: string;
}

let cachedPairTemplate: PairTemplate | null = null;

function snapshotTree(root: string): {
  readonly dirs: ReadonlyArray<string>;
  readonly files: ReadonlyArray<SnapshotFile>;
} {
  const dirs: Array<string> = [];
  const files: Array<SnapshotFile> = [];
  const walk = (dir: string): void => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      const rel = path.relative(root, full);
      if (entry.isSymbolicLink()) {
        throw new Error(`unexpected symlink in Pair template: ${rel}`);
      }
      if (entry.isDirectory()) {
        dirs.push(rel);
        walk(full);
      } else {
        const stat = fs.statSync(full);
        files.push({
          rel,
          bytes: new Uint8Array(fs.readFileSync(full)),
          executable: (stat.mode & 0o111) !== 0,
        });
      }
    }
  };
  walk(root);
  return { dirs, files };
}

function buildPairTemplate(): PairTemplate {
  const root = tempRoot("dotfiles-pull-template-");
  try {
    const publicOrigin = repository(root, "public-origin");
    const initial = commit(publicOrigin, "content", "first");
    const privateOrigin = repository(root, "private-origin");
    const privateInitial = commit(
      privateOrigin,
      "release.toml",
      `public_commit = "${initial}"\n`,
    );
    for (const origin of [publicOrigin, privateOrigin]) {
      gitIn(origin, "symbolic-ref", "refs/heads/tested", "refs/heads/main");
    }
    clone(root, publicOrigin, "public");
    clone(root, privateOrigin, "private");
    const { dirs, files } = snapshotTree(root);
    return { dirs, files, initial, privateInitial };
  } finally {
    removeTempDir(root);
  }
}

function getPairTemplate(): PairTemplate {
  if (cachedPairTemplate === null) {
    cachedPairTemplate = buildPairTemplate();
  }
  return cachedPairTemplate;
}

const REMOTE_ORIGIN_URL_RE =
  /(\[remote "origin"\](?:(?!^\[)[\s\S])*?^\s*url\s*=\s*)([^\r\n]+)/mu;

function rewriteOriginUrl(repoDir: string, originDir: string): void {
  const configPath = path.join(repoDir, ".git", "config");
  const before = fs.readFileSync(configPath, "utf8");
  const normalizedOrigin = originDir.replace(/\\/gu, "/");
  let replaced = false;
  const after = before.replace(
    REMOTE_ORIGIN_URL_RE,
    (_match, prefix: string) => {
      replaced = true;
      return `${prefix}${normalizedOrigin}`;
    },
  );
  if (!replaced) {
    throw new Error(`missing [remote "origin"] url in ${configPath}`);
  }
  fs.writeFileSync(configPath, after, "utf8");
}

function materializeTemplate(template: PairTemplate, dest: string): void {
  for (const dir of template.dirs) {
    fs.mkdirSync(path.join(dest, dir), { recursive: true });
  }
  for (const file of template.files) {
    const target = path.join(dest, file.rel);
    fs.writeFileSync(target, file.bytes);
    if (file.executable && !IS_WINDOWS) {
      fs.chmodSync(target, 0o755);
    }
  }
}

/** The public and private pair a pull installs from, each a clone of an origin with one commit. Every commit on main
 * counts as tested at once, until a test calls setTested. */
export class Pair {
  readonly root: string;
  readonly publicOrigin: string;
  readonly initial: string;
  readonly privateOrigin: string;
  readonly privateInitial: string;
  readonly public: string;
  readonly private: string;
  readonly home: string;
  readonly state: string;
  readonly receipt: string;
  readonly runs: string;

  constructor() {
    const template = getPairTemplate();
    this.root = tempRoot();
    try {
      materializeTemplate(template, this.root);
      this.publicOrigin = path.join(this.root, "public-origin");
      this.initial = template.initial;
      this.privateOrigin = path.join(this.root, "private-origin");
      this.privateInitial = template.privateInitial;
      this.public = path.join(this.root, "public");
      this.private = path.join(this.root, "private");
      rewriteOriginUrl(this.public, this.publicOrigin);
      rewriteOriginUrl(this.private, this.privateOrigin);
      this.home = path.join(this.root, "home");
      this.state = path.join(this.home, ".local", "state", "dotfiles");
      this.receipt = path.join(this.state, "last-applied.json");
      this.runs = path.join(this.state, "pull-runs");
    } catch (error) {
      removeTempDir(this.root);
      throw error;
    }
  }

  /** Point an origin's tested branch at one commit, or remove it. */
  setTested(origin: string, at: string | null): void {
    this.setBranch(origin, "tested", at);
  }

  /** Point the private origin's live branch at one commit, or remove it. */
  setLive(at: string | null): void {
    this.setBranch(this.privateOrigin, "live", at);
  }

  setBranch(origin: string, branch: string, at: string | null): void {
    const ref = `refs/heads/${branch}`;
    gitIn(
      origin,
      "update-ref",
      "--no-deref",
      ...(at === null ? ["-d", ref] : [ref, at]),
    );
  }

  head(tree: string): string {
    return gitIn(tree, "rev-parse", "HEAD");
  }

  dispose(): void {
    removeTempDir(this.root);
  }
}

/** What a pull needs of a pair. */
export type Computer = Pick<Pair, "home" | "private" | "public">;

export const bun = process.execPath;

export const runIdOf = Schema.decodeUnknownSync(PullRunId, {
  onExcessProperty: "error",
});

/** A stand-in git that runs code under Bun, in place of git with the engine's settings. */
export const fakeGit = (code: string) => [bun, "-e", code, "--"];

export const runWithLock = <A, E>(effect: Effect.Effect<A, E, ProcessLock>) =>
  Effect.runPromise(
    Effect.result(effect.pipe(Effect.provide(ProcessLock.layer))),
  );

export function failureMessage<A, E extends { readonly message: string }>(
  outcome: Result.Result<A, E>,
): string {
  if (Result.isSuccess(outcome)) {
    throw new Error("expected a failure");
  }
  return outcome.failure.message;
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
export function runPull(
  pair: Computer,
  options: RunOptions = {},
): Promise<Ending> {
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
      systemctl: null,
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
