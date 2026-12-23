/** The steps that clear a stop. A stop message says what was found and in which file or state, then one of these.
 * tests/stop-steps.test.ts follows each of them to an update that goes through. */

const MARK = " · ";
const AGAIN = "then pull again";

export const STEPS = {
  pullAgain: () =>
    "pull again: a pull starts from what is there now, and names what still blocks it",
  clearRows: () => `do what each attention row says, ${AGAIN}`,
  backedUp: () =>
    "an applying pull backs this up and installs the release, once nothing else blocks it",
  moveAside: (...paths: ReadonlyArray<string>) =>
    `move ${paths.join(" and ")} into a backup folder elsewhere, ${AGAIN}`,
  takeOut: (file: string, keys: ReadonlyArray<string>) =>
    `note the values of ${keys.join(", ")} in ${file} and take those keys out, ${AGAIN}`,
  startOver: (receipt: string, file: string, keys: ReadonlyArray<string>) =>
    `move ${receipt} into a backup folder elsewhere, note the values of ${keys.join(", ")} in ${file} and take those keys out, ${AGAIN}`,
  fixNamed: () => `fix the file or setting that this names, ${AGAIN}`,
  newerRelease: () =>
    "the release is at fault, not this machine: pull again once a newer release has fixed it",
  relock: (command: string) =>
    `run ${command} in the checkout that you edit and release it, or pull again once a newer release has the lock`,
  waitForLock: () => `wait until that run has ended, ${AGAIN}`,
  reachOrigin: (tree: string) =>
    `run \`git ls-remote origin main\` in ${tree} until it answers, ${AGAIN}; if it answers already, fix what Git says below`,
  reachAddress: () =>
    "pull again once this machine reaches that address; when it already does, a newer release must fix the pin",
  fixBelow: (who: string) => `fix what ${who} says below, ${AGAIN}`,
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
    `leave one entry with "scope": "user" for ${id} in ${file}, with "installPath": ${JSON.stringify(folder)}, ${AGAIN}`,
  markTested: () =>
    `run \`git fetch origin main && git push origin COMMIT:refs/heads/tested\` there with the newest commit whose tests passed on main, ${AGAIN}`,
  moveTested: () =>
    `run \`git push --force origin COMMIT:refs/heads/tested\` there with the newest commit whose tests passed on main, ${AGAIN}`,
  switchToMain: () => `run \`git switch main\` there, ${AGAIN}`,
  update: () => "pull again with --update",
  clearCheckout: () =>
    `move them into a backup folder elsewhere, or commit them to another branch and switch back to main, ${AGAIN}`,
  keepCommits: () =>
    `run \`git branch local-work && git reset --keep origin/tested\` there, which keeps those commits on the branch local-work, ${AGAIN}`,
} as const;

/** The text of a stop: what was found, then the step that clears it. */
export const stopText = (stop: {
  readonly problem: string;
  readonly step: string;
}): string => `${stop.problem}${MARK}${stop.step}`;

/** A stop's text with a step at the end of its first line, for text from another program or the system, which names
 * none. */
export function withStep(text: string, step: string = STEPS.fixNamed()) {
  if (text.includes(MARK)) return text;
  const [first = "", ...rest] = text.trimEnd().split("\n");
  return [stopText({ problem: first, step }), ...rest].join("\n");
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
