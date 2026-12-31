import * as fs from "node:fs";
import * as path from "node:path";
import { lockFree, runTree, writeAtomicFileSync } from "@dotfiles/platform";
import { jsonText } from "@dotfiles/platform/json";
import { Effect, Schema } from "effect";
import { osErrorText, stateFolder } from "./portable.ts";
import { decodeTrimmedText } from "./pull/ending.ts";
import type { ReleaseCommits, Say } from "./pull/ending.ts";
import {
  isAncestor,
  missingTested,
  originRelease,
} from "./pull/git-adapter.ts";
import type { GitOptions } from "./pull/git-adapter.ts";
import { readPair } from "./pull/pair-wait.ts";
import { SCHEDULE_LABEL } from "./schedule-files.ts";

/** The next look comes two minutes later, so this one doesn't wait for a slow answer. */
const ANSWER_TIMEOUT_SECONDS = 10;
const MANAGER_TIMEOUT_SECONDS = 30;

export class LookError extends Schema.TaggedError<
  LookError,
  { readonly brand: unique symbol }
>()("LookError", { message: Schema.String }) {}

/** How this device's service manager answers for the scheduled pull. */
interface PullJob {
  /** Exits 0 while the schedule is on. Somebody can have stopped it for quiet hours. */
  readonly isOn: ReadonlyArray<string>;
  /** Starts one run and returns at once. A run that is already going on stays the only one. */
  readonly start: ReadonlyArray<string>;
}

export function pullJob(
  platform: NodeJS.Platform,
  uid: number,
): PullJob | null {
  if (platform === "darwin") {
    const job = `gui/${String(uid)}/${SCHEDULE_LABEL}`;
    return {
      isOn: ["launchctl", "print", job],
      start: ["launchctl", "kickstart", job],
    };
  }
  if (platform === "linux") {
    const user = ["systemctl", "--user"];
    return {
      isOn: [...user, "is-active", "--quiet", "dotfiles-pull.timer"],
      start: [...user, "start", "--no-block", "dotfiles-pull.service"],
    };
  }
  return null;
}

export interface LookOptions {
  readonly root: string;
  readonly privateRoot: string | null;
  readonly home: string;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly job: PullJob;
  readonly say: Say;
  readonly git?: GitOptions["git"];
}

const same = (a: ReleaseCommits, b: ReleaseCommits | null) =>
  a.public === b?.public && a.private === b.private;

const ask = (cmd: ReadonlyArray<string>) =>
  runTree({ cmd, timeoutSeconds: MANAGER_TIMEOUT_SECONDS }).pipe(
    Effect.mapError(
      (error) =>
        new LookError({
          message: `${cmd.join(" ")} did not run: ${error._tag}`,
        }),
    ),
  );

/** Ask origin for the releases that passed their tests, and start the scheduled pull when this device neither has them
 * nor has tried them. A release that didn't install gets its next try from the pull's own half-hourly run, not from every
 * look. Returns whether it started a pull. */
export const look = Effect.fn("look")(function* (options: LookOptions) {
  const state = stateFolder(options.home);
  // Whatever moved in the meantime, the next look finds it once this pull has ended.
  if (!lockFree(path.join(state, "pull.lock"))) return false;
  const gitOptions: GitOptions = {
    env: options.env,
    git: options.git,
    timeoutSeconds: ANSWER_TIMEOUT_SECONDS,
  };
  const { privateRoot } = options;
  const release = (tree: string, side: keyof ReleaseCommits) =>
    originRelease(tree, side, gitOptions).pipe(
      Effect.filterOrFail(
        (commit) => commit !== null,
        () => missingTested(tree),
      ),
    );
  const newest: ReleaseCommits = yield* Effect.all(
    {
      public: release(options.root, "public"),
      private:
        privateRoot === null
          ? Effect.succeed(null)
          : release(privateRoot, "private"),
    },
    { concurrency: 2 },
  );
  const tried = path.join(state, "last-look.json");
  // A file that can't be read tells of no release, so the pull runs, and it names what is wrong with its receipt.
  const known = (file: string) =>
    readPair(file).pipe(Effect.orElseSucceed(() => null));
  const last = yield* known(tried);
  if (same(newest, last)) return false;
  // A release that was taken back before it installed has still moved the checkout, which the receipt doesn't tell.
  const takenBack =
    privateRoot !== null &&
    newest.private !== null &&
    typeof last?.private === "string" &&
    last.private !== newest.private &&
    (yield* isAncestor(privateRoot, newest.private, last.private, gitOptions));
  const applied = yield* known(path.join(state, "last-applied.json"));
  if (same(newest, applied) && !takenBack) return false;
  if ((yield* ask(options.job.isOn)).exitCode !== 0) return false;
  // A pull can have begun while origin answered.
  if (!lockFree(path.join(state, "pull.lock"))) return false;
  // Written first: a mark that can't be kept would otherwise start a pull at every look.
  yield* Effect.try({
    try: () => {
      writeAtomicFileSync(tried, `${jsonText({ ...newest }, 2)}\n`);
    },
    catch: (error) => new LookError({ message: osErrorText(error) }),
  });
  yield* ask(options.job.start).pipe(
    Effect.filterOrFail(
      ({ exitCode }) => exitCode === 0,
      ({ exitCode, stderr }) =>
        new LookError({
          message: `${options.job.start.join(" ")} exited ${String(exitCode)}: ${decodeTrimmedText(stderr)}`,
        }),
    ),
    // Without the mark, the next look tries again.
    Effect.tapError(() =>
      Effect.sync(() => {
        fs.rmSync(tried, { force: true });
      }),
    ),
  );
  yield* options.say.out(
    `New release, so a pull starts: public ${newest.public.slice(0, 7)}${newest.private === null ? "" : `, private ${newest.private.slice(0, 7)}`}`,
  );
  return true;
});
