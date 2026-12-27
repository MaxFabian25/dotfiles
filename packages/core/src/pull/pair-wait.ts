import * as fs from "node:fs";
import * as path from "node:path";
import { runTree } from "@dotfiles/platform";
import { Clock, Effect, Schema } from "effect";
import { osErrorText } from "../portable.ts";
import { decodeTrimmedText } from "./ending.ts";
import type { PullOptions, ReleaseCommits } from "./ending.ts";
import { git, isAncestor, releaseSources } from "./git-adapter.ts";
import type { GitOptions } from "./git-adapter.ts";

const CHECK_TIMEOUT_SECONDS = 300;
/** A private half that takes longer has probably been forgotten. The pull then goes on, and the sync names the locks. */
const LONGEST_WAIT_SECONDS = 86_400;

// ---------------------------------------------------------------------------------------------------------------------
// Waiting for the private half of a paired change. Machines can fetch the public half first, and no sync can install it
// while a private lock still describes the entry as it was.

/** What `dotfiles lock --check --json` writes to stdout. */
export const LockCheck = Schema.Struct({ stale: Schema.Array(Schema.String) });
// oxlint-disable-next-line anti-slop/require-excess-property-error -- The new release's lock check can add fields.
const decodeLockCheck = Schema.decodeEffect(Schema.fromJsonString(LockCheck), {
  onExcessProperty: "ignore",
});

const Applied = Schema.Struct({
  public: Schema.String,
  private: Schema.NullOr(Schema.String),
});
// oxlint-disable-next-line anti-slop/require-excess-property-error -- The receipt also holds the date and the tools.
const decodeApplied = Schema.decodeEffect(Schema.fromJsonString(Applied), {
  onExcessProperty: "ignore",
});

class PairCheckError extends Schema.TaggedError<
  PairCheckError,
  { readonly brand: unique symbol }
>()("PairCheckError", {
  message: Schema.String,
}) {}

const checkError = (cause: unknown) =>
  new PairCheckError({ message: osErrorText(cause) });

/** The pair of releases that a file in the state folder names, or null without the file. */
export const readPair = Effect.fnUntraced(function* (file: string) {
  const text = yield* Effect.try({
    try: () => (fs.existsSync(file) ? fs.readFileSync(file, "utf8") : null),
    catch: checkError,
  });
  if (text === null) return null;
  return yield* decodeApplied(text).pipe(
    Effect.mapError(
      (error) => new PairCheckError({ message: `${file}: ${error.message}` }),
    ),
  );
});

/** The entries whose locks don't match in this pair, by the public release's own engine: it is the one that would
 * install the pair, and an older engine may read a new entry differently. */
const staleLocks = Effect.fnUntraced(function* (
  options: PullOptions,
  release: ReleaseCommits,
  state: string,
  gitOptions: GitOptions,
) {
  const sources = yield* releaseSources(options, release, state, gitOptions);
  if (sources.privateRoot === null) return [];
  const limit = options.pairCheckTimeoutSeconds ?? CHECK_TIMEOUT_SECONDS;
  const result = yield* runTree({
    cmd: [
      process.execPath,
      path.join(sources.root, "packages", "cli", "src", "index.ts"),
      "lock",
      "--check",
      "--json",
      "--public",
      path.join(sources.root, "setup"),
      "--private",
      path.join(sources.privateRoot, "setup"),
    ],
    cwd: sources.root,
    timeoutSeconds: limit,
    stopWithCaller: true,
  }).pipe(
    Effect.catchTag(
      "TreeTimeoutError",
      () =>
        new PairCheckError({
          message: `the lock check did not finish within ${String(limit)} seconds`,
        }),
    ),
  );
  return yield* decodeLockCheck(decodeTrimmedText(result.stdout)).pipe(
    Effect.map(({ stale }) => stale),
    Effect.mapError(
      () =>
        new PairCheckError({
          message: `the lock check exited ${String(result.exitCode)} without an answer: ${decodeTrimmedText(result.stderr)}`,
        }),
    ),
  );
});

/** How long this device has gone without the oldest public commit that it lacks. */
const waitedSeconds = Effect.fnUntraced(function* (
  root: string,
  from: string,
  to: string,
  options: GitOptions,
) {
  const times = yield* git(
    root,
    ["log", "--first-parent", "--format=%ct", `${from}..${to}`],
    options,
  );
  const oldest = Number(times.split("\n").at(-1));
  return (yield* Clock.currentTimeMillis) / 1000 - oldest;
});

/** The pair this device already has, and why it stays, when the two selected releases don't match yet. A private release
 * that was taken back goes all the same, and only the public one stays. Null when the
 * selected pair can go in, and also unless both checkouts stand at the pair that was last installed in full: a pull that
 * stopped halfway leaves them past it, and installing the older pair again would take the device back. A check that fails also gives null, so that it can't keep a device from the release that
 * repairs it: the pull then goes on and the sync judges the pair. */
export const waitForPair = Effect.fn("waitForPair")(
  function* (
    options: PullOptions,
    selected: ReleaseCommits,
    heads: ReleaseCommits,
    state: string,
    gitOptions: GitOptions,
  ) {
    if (options.privateRoot === null || selected.private === null) return null;
    // The pair this device last installed in full.
    const installed = yield* readPair(path.join(state, "last-applied.json"));
    if (
      installed === null ||
      installed.private === null ||
      installed.public !== heads.public ||
      installed.private !== heads.private ||
      installed.public === selected.public
    ) {
      return null;
    }
    const stale = yield* staleLocks(options, selected, state, gitOptions);
    if (stale.length === 0) return null;
    const waited = yield* waitedSeconds(
      options.root,
      installed.public,
      selected.public,
      gitOptions,
    );
    if (!(waited < LONGEST_WAIT_SECONDS)) return null;
    const wentBack =
      installed.private !== selected.private &&
      (yield* isAncestor(
        options.privateRoot,
        selected.private,
        installed.private,
        gitOptions,
      ));
    const kept = wentBack ? selected.private : installed.private;
    return {
      release: { public: installed.public, private: kept },
      note: `${path.basename(options.root)}: ${selected.public.slice(0, 7)} waits for its private half, whose locks do not match yet: ${stale.join(", ")}; this pull ${wentBack ? "installs" : "keeps the installed pair,"} public ${installed.public.slice(0, 7)} and private ${kept.slice(0, 7)}`,
    };
  },
  Effect.scoped,
  (effect, options) =>
    effect.pipe(
      Effect.catch((error) =>
        Effect.as(
          options.say.err(
            `Dotfiles pull: could not check whether the two releases match, so the sync decides: ${error.message}`,
          ),
          null,
        ),
      ),
    ),
);
