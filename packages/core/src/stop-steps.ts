/** The steps that clear a stop. A stop message says what was found and in which file or state, then one of these.
 * tests/stop-steps.test.ts follows each of them to an update that goes through. */
import { jsonText } from "@dotfiles/platform/json";

const MARK = " · ";
const AGAIN = "then pull again";
const WHOSE =
  "find out first who put this there and whether something uses it, and leave it and ask when that isn't known; then";

/** A managed key with the value it has to hold, or undefined for a key that has to go. */
export type KeyValue = readonly [key: string, value: string | undefined];

function setKeys(file: string, keys: ReadonlyArray<KeyValue>): string {
  const held = keys.flatMap(([key, value]) =>
    value === undefined ? [] : [`${key} = ${value}`],
  );
  const gone = keys.flatMap(([key, value]) => (value === undefined ? key : []));
  return [
    ...(held.length === 0 ? [] : [`set ${held.join(", ")} in ${file}`]),
    ...(gone.length === 0 ? [] : [`take ${gone.join(", ")} out of ${file}`]),
  ].join(" and ");
}

export const STEPS = {
  pullAgain: () =>
    "pull again: a pull starts from what is there now, and names what still blocks it",
  clearRows: () => `do what each attention row says, ${AGAIN}`,
  backedUp: () =>
    "an applying pull backs this up and installs the release, once nothing else blocks it",
  moveAside: (...paths: ReadonlyArray<string>) =>
    `${WHOSE} move ${paths.join(" and ")} into a backup folder elsewhere, ${AGAIN}`,
  moveBuild: (...paths: ReadonlyArray<string>) =>
    `${WHOSE} clear every other row, end the Claude Code sessions that can load this build, and move ${paths.join(" and ")} into a backup folder elsewhere, ${AGAIN}`,
  setBack: (file: string, keys: ReadonlyArray<KeyValue>) =>
    `${WHOSE} ${setKeys(file, keys)}, ${AGAIN}`,
  startOver: (receipt: string, file: string, keys: ReadonlyArray<KeyValue>) =>
    `${WHOSE} move ${receipt} into a backup folder elsewhere and ${setKeys(file, keys)}, ${AGAIN}`,
  makeFolder: (folder: string) => `make the folder ${folder}, ${AGAIN}`,
  setupFolder: (folder: string) => `name ${folder} instead`,
  allowAccess: (place: string) =>
    `give this account the right to read and change ${place} and everything in it, ${AGAIN}`,
  fixNamed: () => `fix the file or setting that this names, ${AGAIN}`,
  newerRelease: () =>
    "the release is at fault, not this machine: pull again once a newer release has fixed it",
  relock: (command: string) =>
    `run ${command} in the checkout that you edit and release it, or pull again once a newer release has the lock`,
  waitForLock: () => `wait until that run has ended, ${AGAIN}`,
  reachOrigin: (tree: string) =>
    `run \`git ls-remote origin main\` in ${tree} until it answers, ${AGAIN}; if it answers already, fix what Git says here`,
  reachAddress: () =>
    "pull again once this machine reaches that address; when it already does, a newer release must fix the pin",
  fixSaid: (who: string) => `fix what ${who} says here, ${AGAIN}`,
  lookAbove: (who: string) =>
    `fix what ${who} says above, ${AGAIN}; when it says nothing, only pull again`,
  crashed: () =>
    "pull again, and when it stops here again, fix the file that this names or report the crash as a bug in dotfiles",
  installMise: () => `install mise or put its folder on PATH, ${AGAIN}`,
  canonicalHome: () =>
    "rerun with `env -u CODEX_HOME -u CLAUDE_CONFIG_DIR` to target the canonical device home",
  thatCheckout: () =>
    "run bun packages/cli/src/index.ts sync or bun packages/cli/src/index.ts pull from that checkout",
  repairRecord: (file: string, id: string, folder: string) =>
    `leave one entry with "scope": "user" for ${id} in ${file}, with "installPath": ${jsonText(folder)}, ${AGAIN}`,
  markTested: () =>
    `run \`git fetch origin main && git push origin COMMIT:refs/heads/tested\` there with the newest commit whose tests passed on main, ${AGAIN}`,
  moveTested: (read: string) =>
    `run \`git push --force-with-lease=refs/heads/tested:${read} origin COMMIT:refs/heads/tested\` there with the newest commit whose tests passed on main, ${AGAIN}`,
  takeBackLive: (read: string) =>
    `run \`git push --force-with-lease=refs/heads/live:${read} origin refs/remotes/origin/tested:refs/heads/live\` there, which takes it back to the newest release whose tests passed on main, ${AGAIN}`,
  switchToMain: () => `run \`git switch main\` there, ${AGAIN}`,
  update: () => "pull again with --update",
  /** For a file that Git tracks a move is one more change, so such a file is committed or restored. */
  clearCheckout: (holds: "tracked" | "untracked" | "both") => {
    const discard =
      "discard them with `git restore --staged --worktree .` there";
    const other = {
      untracked: "move them into a backup folder elsewhere",
      tracked: `once it is known that nobody needs them, ${discard}`,
      both: `move the files that Git doesn't track into a backup folder elsewhere and, once it is known that nobody needs the other changes, ${discard}`,
    }[holds];
    return `${WHOSE} commit them to another branch and switch back to main, or ${other}, ${AGAIN}`;
  },
  keepCommits: (branch: string) =>
    `run \`git branch ${branch} && git reset --keep origin/tested\` there, which keeps those commits on the branch ${branch}, ${AGAIN}`,
} as const;

/** The text of a stop: what was found, then the step that clears it. */
export const stopText = (stop: {
  readonly problem: string;
  readonly step: string;
}): string => `${stop.problem}${MARK}${stop.step}`;

// The Mac's log has no times, so its readers take the last line that isn't indented for the stop, an empty one too.
const below = (lines: ReadonlyArray<string>) =>
  lines
    .filter((line) => line.trim() !== "")
    .map((line) => (/^\s/u.test(line) ? line : `  ${line}`));

/** A stop's text with a step at the end of its first line, for text from another program or the system, which names
 * none. */
export function withStep(text: string, step: string = STEPS.fixNamed()) {
  if (text.includes(MARK)) return text;
  const [first = "", ...rest] = text.trimEnd().split("\n");
  return [stopText({ problem: first, step }), ...below(rest)].join("\n");
}

/** A stop over another program's words: its reason on the first line, which is all that the readers of a scheduled
 * pull's log see, and the rest of its words below. */
export function saidText(stop: {
  readonly problem: string;
  readonly said: string;
  readonly step: string;
}): string {
  const lines = stop.said.trim().split(/\r?\n/u);
  const found = lines.findIndex((line) =>
    /^(?:fatal|error|ssh): /iu.test(line),
  );
  const [reason = ""] = lines.splice(Math.max(found, 0), 1);
  const problem = reason === "" ? stop.problem : `${stop.problem}: ${reason}`;
  return [stopText({ problem, step: stop.step }), ...below(lines)].join("\n");
}

/** The classes of a release that can't be built or read, whatever this machine holds. */
const RELEASE_FAULTS: ReadonlySet<unknown> = new Set([
  "BuildError",
  "OverlayError",
  "DescriptionError",
]);

/** An error's text as a stop prints it, with the step for its class when it names none itself. */
export function stopOf(error: unknown, text: string): string {
  const atFault =
    typeof error === "object" &&
    error !== null &&
    "_tag" in error &&
    RELEASE_FAULTS.has(error._tag);
  return withStep(text, atFault ? STEPS.newerRelease() : STEPS.fixNamed());
}
