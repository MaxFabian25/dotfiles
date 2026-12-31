import * as fs from "node:fs";
import * as path from "node:path";
import { runTree } from "@dotfiles/platform";
import { Clock, DateTime, Effect } from "effect";
import { GIT_BASE_ARGS, nativeCliEnvironment } from "../host-state.ts";
import { osErrorText, utf8 } from "../portable.ts";
import { isFile } from "../sync-files.ts";
import { STEPS, saidText, stopText } from "../stop-steps.ts";
import { PullError, decodeTrimmedText } from "./ending.ts";
import type { PullOptions, ReleaseCommits } from "./ending.ts";

/** How long one git run may take. On a laptop short of memory, a fetch and a checkout each took over 3 minutes. */
const GIT_TIMEOUT_SECONDS = 900;
const MAIN = "refs/remotes/origin/main";
/** The branches that name the release to install. The first one that origin has counts. `tested` is the newest commit on
 * main that passed the full test run there, and CI moves it only forward. `live` can run ahead of it, and goes back to it
 * when that run fails. */
const RELEASE_BRANCHES = {
  public: ["tested"],
  private: ["live", "tested"],
} as const satisfies Record<keyof ReleaseCommits, ReadonlyArray<string>>;
/** The release that the last pull chose for this checkout. When the release goes back behind it, so does the checkout. */
const PULLED = "refs/dotfiles/pulled";
/** What main tracks in a checkout that a pull installs from. Origin has no such branch, so a plain `git pull` there
 * fetches, changes no file and prints this name, which says what to do instead. */
const NO_PLAIN_PULL =
  "refs/heads/only-the-dotfiles-pull-moves-this-checkout/to-read-newer-code-run-git-fetch-then-git-show-origin/main";

// ---------------------------------------------------------------------------------------------------------------------
// Git: the two checkouts a pull installs from.

export interface GitOptions {
  readonly env: Readonly<Record<string, string | undefined>>;
  /** The program and leading arguments git runs as, in place of git with the engine's line-ending settings. */
  readonly git?: ReadonlyArray<string> | undefined;
  /** The time limit of every git run, in place of each run's own. */
  readonly timeoutSeconds?: number | undefined;
}

const stop = (problem: string, step: string) =>
  new PullError({ message: stopText({ problem, step }) });

/** git -C root args, as the engine runs it, with its raw stdout bytes. */
export const gitBytes = Effect.fn("gitBytes")(function* (
  root: string,
  args: ReadonlyArray<string>,
  options: GitOptions,
) {
  const verb = args[0] ?? "";
  const limit = options.timeoutSeconds ?? GIT_TIMEOUT_SECONDS;
  const remote = verb === "fetch" || verb === "ls-remote";
  const failed = (how: string, said?: string) => {
    const problem = remote
      ? `${root}: could not read the newest release from origin: git ${verb} ${how}`
      : `${root}: git ${verb} ${how}`;
    if (said === undefined) {
      return stop(problem, STEPS.pullAgain());
    }
    const step = remote ? STEPS.reachOrigin(root) : STEPS.fixSaid("Git");
    return new PullError({ message: saidText({ problem, said, step }) });
  };
  const result = yield* runTree({
    cmd: [...(options.git ?? GIT_BASE_ARGS), "-C", root, ...args],
    env: nativeCliEnvironment(options.env),
    timeoutSeconds: limit,
  }).pipe(
    Effect.catchTags({
      TreeTimeoutError: () =>
        failed(
          `did not finish within ${String(limit)} seconds`,
          remote ? "Git had said nothing when its time was up" : undefined,
        ),
      TreeSpawnError: (error) => failed("did not start", error.message),
    }),
  );
  if (result.exitCode !== 0) {
    return yield* failed("failed", decodeTrimmedText(result.stderr));
  }
  return result.stdout;
});

/** git -C root args, as the engine runs it, with its stdout as text. A failure names the checkout, git's reason and
 * what to do. */
export const git = Effect.fn("git")(function* (
  root: string,
  args: ReadonlyArray<string>,
  options: GitOptions,
) {
  const verb = args[0] ?? "";
  const stdout = yield* gitBytes(root, args, options);
  return yield* Effect.try({
    try: () => {
      const output = utf8(stdout);
      return args.includes("-z")
        ? output
        : output.replaceAll("\r\n", "\n").replaceAll("\r", "\n").trim();
    },
    catch: () =>
      stop(`${root}: git ${verb} output is not valid UTF-8`, STEPS.fixNamed()),
  });
});

export const missingTested = (tree: string) =>
  stop(
    `${tree}: origin has no tested branch, which marks the release to install; pull left all checkouts untouched`,
    STEPS.markTested(),
  );

/** Stop on a checkout with uncommitted or untracked work, naming up to five of its files. */
const requireClean = Effect.fnUntraced(function* (
  tree: string,
  consequence: string,
  options: GitOptions,
) {
  const status = yield* git(
    tree,
    ["status", "--porcelain", "--untracked-files=normal"],
    options,
  );
  if (status === "") return;
  const lines = status.split("\n").map((line) => line.trim());
  const files = lines.map((line) => line.replace(/^\S+\s+/u, ""));
  const more = files.length > 5 ? ` and ${String(files.length - 5)} more` : "";
  const untracked = lines.filter((line) => line.startsWith("??")).length;
  return yield* stop(
    `${tree}: local changes in ${files.slice(0, 5).join(", ")}${more}; ${consequence}`,
    STEPS.clearCheckout(
      untracked === 0
        ? "tracked"
        : untracked === lines.length
          ? "untracked"
          : "both",
    ),
  );
});

const localCommits = Effect.fnUntraced(function* (tree: string) {
  // One word, so that last-stop.ts takes it for a time and not for another stop.
  const now = DateTime.formatIso(yield* DateTime.now).replace(
    /[-:]|\..*$/gu,
    "",
  );
  return yield* stop(
    `${tree}: selected release would discard local commits, which main lacks; no checkout was advanced`,
    STEPS.keepCommits(`local-work-${now}`),
  );
});

/** Fetch origin, a second time when the first try fails. Fetches in two worktrees of one repository that both find
 * origin/main moved collide on that ref, and the loser exits 1 with "cannot lock ref"; the ref then stands where the
 * winner put it, so the second try has nothing left to change. A fetch that ran out of time is not tried again. */
export const fetchOrigin = (root: string, options: GitOptions) => {
  // A single-branch fetch can succeed while leaving a cached origin/tested untouched. The pattern lets the fetch succeed
  // without a live branch, and --prune then drops the cached one.
  const fetch = git(
    root,
    [
      "fetch",
      "--atomic",
      "--prune",
      "--refmap=",
      "origin",
      `+refs/heads/main:${MAIN}`,
      "+refs/heads/tested:refs/remotes/origin/tested",
      "+refs/heads/live*:refs/remotes/origin/live*",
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
        ? missingTested(root)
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
 * nothing of the commits, so it stops with its own words. */
export const isAncestor = Effect.fn("isAncestor")(function* (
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
  const limit = options.timeoutSeconds ?? GIT_TIMEOUT_SECONDS;
  const ancestry = yield* runTree({
    cmd: command,
    env: options.env,
    timeoutSeconds: limit,
  }).pipe(
    Effect.catchTags({
      TreeTimeoutError: () =>
        stop(
          `${tree}: git merge-base did not finish within ${String(limit)} seconds`,
          STEPS.pullAgain(),
        ),
      TreeSpawnError: (error) =>
        stop(
          `${tree}: git merge-base did not start: ${error.message}`,
          STEPS.fixNamed(),
        ),
    }),
  );
  return ancestry.exitCode === 0;
});

/** The commit of the first of these branches that a list of "commit<separator>ref" lines names, or null. */
function firstListed(
  listed: string,
  separator: string,
  refs: ReadonlyArray<string>,
) {
  const commits = new Map(
    listed.split("\n").map((line) => {
      const at = line.indexOf(separator);
      return [line.slice(at + 1), line.slice(0, at)] as const;
    }),
  );
  const ref = refs.find((name) => commits.has(name));
  return ref === undefined ? null : { ref, commit: commits.get(ref) ?? "" };
}

const fetchedRelease = Effect.fnUntraced(function* (
  tree: string,
  side: keyof ReleaseCommits,
  options: GitOptions,
) {
  const refs = RELEASE_BRANCHES[side].map(
    (branch) => `refs/remotes/origin/${branch}`,
  );
  const listed = yield* git(
    tree,
    ["for-each-ref", "--format=%(objectname) %(refname)", ...refs],
    options,
  );
  const release = firstListed(listed, " ", refs);
  if (release === null) return yield* missingTested(tree);
  const { ref, commit } = release;
  if (!(yield* isAncestor(tree, commit, MAIN, options))) {
    const branch = ref.slice("refs/remotes/".length);
    return yield* stop(
      `${tree}: ${branch} is not a commit on origin/main; no checkout was advanced`,
      branch === "origin/live"
        ? STEPS.takeBackLive(commit)
        : STEPS.moveTested(commit),
    );
  }
  return commit;
});

const requireMain = Effect.fnUntraced(function* (
  tree: string,
  options: GitOptions,
) {
  const branch = yield* git(tree, ["branch", "--show-current"], options);
  if (branch !== "main") {
    return yield* stop(
      `${tree}: is on ${branch === "" ? "no branch" : branch}, and a pull installs main`,
      STEPS.switchToMain(),
    );
  }
});

const mainHead = Effect.fnUntraced(function* (
  tree: string,
  options: GitOptions,
) {
  yield* requireMain(tree, options);
  return yield* git(tree, ["rev-parse", "HEAD"], options);
});

/** Make a plain `git pull` in this checkout stop with an error, because it would take the newest main, past the release
 * and past a rollback. Answers a note when Git can't write that down now, such as while another program holds its lock.
 * The next pull tries again. */
const stopPlainPull = Effect.fnUntraced(
  function* (tree: string, options: GitOptions) {
    const key = "branch.main.merge";
    const now = yield* git(
      tree,
      ["config", "--default", "", "--get", key],
      options,
    );
    if (now !== NO_PLAIN_PULL) {
      yield* git(
        tree,
        ["config", "--replace-all", key, NO_PLAIN_PULL],
        options,
      );
    }
    return null;
  },
  (effect, tree) =>
    effect.pipe(
      Effect.catch((error) =>
        Effect.succeed(
          `${path.basename(tree)}: a plain git pull can move this checkout past its release until a later pull stops that: ${error.message}`,
        ),
      ),
    ),
);

/** The release that origin names now, or null when it has no such branch. Fetches nothing. */
export const originRelease = Effect.fnUntraced(function* (
  tree: string,
  side: keyof ReleaseCommits,
  options: GitOptions,
) {
  const refs = RELEASE_BRANCHES[side].map((branch) => `refs/heads/${branch}`);
  const listed = yield* git(
    tree,
    ["ls-remote", "--refs", "origin", ...refs],
    options,
  );
  return firstListed(listed, "\t", refs)?.commit ?? null;
});

const confirmRelease = Effect.fnUntraced(function* (
  tree: string,
  side: keyof ReleaseCommits,
  commit: string,
  options: GitOptions,
) {
  if ((yield* originRelease(tree, side, options)) !== commit) {
    return yield* stop(
      `${tree}: the release on origin changed or is missing, and both releases go in together`,
      STEPS.update(),
    );
  }
});

// Seeing the same private release on either side of the public read proves that the two releases fit, even if a branch
// moved between the reads. The public one only moves forward. The private one can go back in between, but only to a
// commit that passed its tests with a public release of before, and that uses nothing that a later one removed.
const releases = Effect.fnUntraced(function* (
  root: string,
  privateRoot: string | null,
  options: GitOptions,
  fetch: typeof fetchOrigin | null,
) {
  const read = Effect.fnUntraced(function* (
    tree: string,
    side: keyof ReleaseCommits,
  ) {
    if (fetch !== null) yield* fetch(tree, options);
    const commit = yield* fetchedRelease(tree, side, options);
    if (fetch === null && privateRoot !== null) {
      yield* confirmRelease(tree, side, commit, options);
    }
    return commit;
  });
  const privateCommit =
    privateRoot === null ? null : yield* read(privateRoot, "private");
  const publicCommit = yield* read(root, "public");
  if (privateRoot !== null && privateCommit !== null) {
    yield* confirmRelease(privateRoot, "private", privateCommit, options);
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
      stop(
        `${tree}: could not check release paths: ${osErrorText(cause)}`,
        STEPS.fixNamed(),
      ),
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
      return yield* stop(
        `${tree}: the release would overwrite local work at ${file.name}; no checkout was advanced`,
        STEPS.moveAside(path.join(tree, file.name)),
      );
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

/** The release that this checkout still has to leave because it was taken back, or null. */
const takenBack = Effect.fnUntraced(function* (
  tree: string,
  head: string,
  release: string,
  options: GitOptions,
) {
  const pulled = yield* git(
    tree,
    ["for-each-ref", "--format=%(objectname)", PULLED],
    options,
  );
  return pulled !== "" &&
    pulled !== release &&
    head !== release &&
    (yield* isAncestor(tree, release, pulled, options)) &&
    (yield* isAheadOnMain(tree, head, release, options))
    ? pulled
    : null;
});

/** Fast-forward clean checkouts that trail their release and keep checkouts already ahead on origin/main. When the
 * private release went back, its checkout goes back with it. When wait names another pair, that pair is the release, and
 * no checkout moves past it. */
export const update = Effect.fn("update")(function* (
  root: string,
  privateRoot: string | null,
  options: GitOptions & {
    readonly fetch?: typeof fetchOrigin | undefined;
    readonly wait?:
      | ((
          selected: ReleaseCommits,
          heads: ReleaseCommits,
        ) => Effect.Effect<{
          readonly release: ReleaseCommits;
          readonly note: string;
        } | null>)
      | undefined;
  },
) {
  const roots = checkouts(root, privateRoot);
  const heads = new Map<string, string>();
  const notes: Array<string> = [];
  for (const tree of roots) {
    yield* requireClean(tree, "pull left all checkouts untouched", options);
    heads.set(tree, yield* mainHead(tree, options));
    const note = yield* stopPlainPull(tree, options);
    if (note !== null) notes.push(note);
  }
  const newest = yield* releases(
    root,
    privateRoot,
    options,
    options.fetch ?? fetchOrigin,
  );
  const waiting =
    options.wait === undefined
      ? null
      : yield* options.wait(newest, {
          public: heads.get(root) ?? "",
          private: privateRoot === null ? null : (heads.get(privateRoot) ?? ""),
        });
  const selected = waiting?.release ?? newest;
  const targets: Array<readonly [string, string]> = [[root, selected.public]];
  if (privateRoot !== null && selected.private !== null) {
    targets.push([privateRoot, selected.private]);
  }
  if (waiting !== null) notes.push(waiting.note);
  for (const [tree, release] of targets) {
    const name = path.basename(tree);
    const head = heads.get(tree) ?? "";
    if (
      !(yield* isAncestor(tree, head, release, options)) &&
      !(yield* isAheadOnMain(tree, head, release, options))
    ) {
      return yield* localCommits(tree);
    }
    if (waiting !== null) continue;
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
    yield* requireClean(
      tree,
      "they appeared during pull, and no device files changed",
      options,
    );
    if (head !== initial) {
      const onMain =
        (yield* isAncestor(tree, head, release, options)) ||
        (yield* isAheadOnMain(tree, head, release, options));
      if (!onMain) return yield* localCommits(tree);
      if (!(yield* isAncestor(tree, initial, head, options))) {
        return yield* stop(
          `${tree}: its HEAD moved from ${initial.slice(0, 7)} to ${head.slice(0, 7)} during pull; no device files changed`,
          STEPS.pullAgain(),
        );
      }
    }
    heads.set(tree, head);
    return head;
  });
  const moveOf = Effect.fnUntraced(function* (tree: string, release: string) {
    const head = yield* verifiedHead(tree, release);
    if (
      tree === privateRoot &&
      (yield* takenBack(tree, head, release, options)) !== null
    ) {
      return { head, way: "back" } as const;
    }
    const trails =
      head !== release && (yield* isAncestor(tree, head, release, options));
    return { head, way: trails ? "forward" : "stay" } as const;
  });
  for (const [tree, release] of targets) {
    const { head, way } = yield* moveOf(tree, release);
    if (way !== "stay") yield* checkNewPaths(tree, head, release, options);
  }
  for (const [tree, release] of targets) {
    const { head, way } = yield* moveOf(tree, release);
    const keep =
      tree === privateRoot
        ? git(tree, ["update-ref", PULLED, release], options)
        : Effect.void;
    if (way === "back") {
      yield* git(tree, ["reset", "--quiet", "--keep", release], options);
      notes.push(
        `${path.basename(tree)}: the release was taken back, so this checkout goes back from ${head.slice(0, 7)} to ${release.slice(0, 7)}`,
      );
      // Last, so that a pull that ends in between leaves the next one the reason to go back.
      yield* keep;
      continue;
    }
    // First, so that a pull that ends in between still knows that it put the checkout there.
    yield* keep;
    if (way === "forward") {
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
    yield* requireClean(
      tree,
      "a release pull requires clean checkouts",
      options,
    );
  }
});

const COPY = "release-";
const DAY_MS = 86_400_000;

// A developer's git pull or edit can change the original checkouts while the device lock is held.
export const releaseSources = Effect.fn("releaseSources")(function* (
  options: PullOptions,
  release: ReleaseCommits,
  state: string,
  gitOptions: GitOptions,
) {
  const remove = (dir: string) =>
    Effect.try({
      try: () => fs.rmSync(dir, { recursive: true, force: true }),
      catch: osErrorText,
    }).pipe(
      Effect.catch((message) =>
        options.say.err(`Release files left in ${dir}: ${message}`),
      ),
    );
  const folder = yield* Effect.acquireRelease(
    Effect.try({
      try: () => fs.mkdtempSync(path.join(state, COPY)),
      catch: (error) => new PullError({ message: osErrorText(error) }),
    }),
    remove,
  );
  // A pull that was killed left its copy. Its sync can go on for a while and read it, so only old ones go.
  const now = yield* Clock.currentTimeMillis;
  const old = yield* Effect.try({
    try: () =>
      fs
        .readdirSync(state)
        .filter((name) => name.startsWith(COPY))
        .map((name) => path.join(state, name))
        .filter((dir) => now - fs.statSync(dir).mtimeMs > DAY_MS),
    catch: (error) => new PullError({ message: osErrorText(error) }),
  });
  yield* Effect.forEach(old, remove, { concurrency: 1, discard: true });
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

export const releaseCommits = Effect.fnUntraced(function* (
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
    return yield* stop(
      `${tree}: HEAD must match the release on origin to install, and HEAD is ${head.slice(0, 7)} while the release is ${commit.slice(0, 7)}`,
      STEPS.update(),
    );
  });
  yield* requireHead(options.root, release.public);
  if (options.privateRoot !== null)
    yield* requireHead(options.privateRoot, release.private);
  return release;
});
