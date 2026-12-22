import * as fs from "node:fs";
import * as path from "node:path";
import { runTree } from "@dotfiles/platform";
import { Effect } from "effect";
import { GIT_BASE_ARGS, nativeCliEnvironment } from "../host-state.ts";
import { osErrorText, utf8 } from "../portable.ts";
import { isFile } from "../sync-files.ts";
import { PullError, decodeTrimmedText, quoteCommandArg } from "./ending.ts";
import type { PullOptions, ReleaseCommits } from "./ending.ts";

const GIT_TIMEOUT_SECONDS = 180;
const ANCESTRY_TIMEOUT_SECONDS = 30;
const MAIN = "refs/remotes/origin/main";
/** The newest commit on main that passed the full test run there. CI moves this branch, only ever forward. */
const TESTED = "refs/remotes/origin/tested";

// ---------------------------------------------------------------------------------------------------------------------
// Git: the two checkouts a pull installs from.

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
      message: `${name}: git ${verb} failed: ${decodeTrimmedText(result.stderr)}`,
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

/** Fast-forward clean checkouts that trail origin/tested and keep checkouts already ahead on origin/main. When wait
 * names an installed pair, that pair is the release, and no checkout moves past it. */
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
  const notes: Array<string> = waiting === null ? [] : [waiting.note];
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

// A developer's git pull or edit can change the original checkouts while the device lock is held.
export const releaseSources = Effect.fn("releaseSources")(function* (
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
    return yield* new PullError({
      message: `${tree}: HEAD must match origin/tested to install. Run pull with --update after the full run on main passes.`,
    });
  });
  yield* requireHead(options.root, release.public);
  if (options.privateRoot !== null)
    yield* requireHead(options.privateRoot, release.private);
  return release;
});
