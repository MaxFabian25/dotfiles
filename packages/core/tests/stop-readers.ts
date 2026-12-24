// How the programs outside this repository that pull on several machines, or watch their scheduled pulls, find the stop
// in a pull's output. Their patterns are copied here, so that a change to the messages that they can't read fails.
import { expect } from "bun:test";

/** A watcher counts no failed install while one of these says that the machine had no network. It sees one line. */
export const NO_NETWORK =
  /could not resolve (?:host|proxy)|failed to connect to|connection timed out|git fetch did not finish within/iu;

const SAID = /stopped: |Dotfiles pull: /u;
const COUNTS = /Managed changes: (\d+); blocking issues: (\d+)/u;

/** Check that every reader takes line for the reason that an update stopped. */
export function expectStopLine(
  output: { readonly stdout: string; readonly stderr: string },
  line: string,
): void {
  const all = `${output.stdout}\n${output.stderr}`.split("\n");
  // The command that pulls on other machines reads the first such line.
  expect(all.find((text) => text.includes("stopped:"))).toBe(line);
  // The watcher of the scheduled pulls reads the last one in the journal,
  expect(all.findLast((text) => SAID.test(text))).toBe(line);
  // and on a Mac, whose log has no times, only the last line on stderr that isn't indented, be it an empty one.
  const log = output.stderr.replace(/\n$/u, "").split("\n");
  expect(log.findLast((text) => !/^\s/u.test(text))).toBe(line);
  // Changes and no blocker read as an update that ran through.
  const counts = COUNTS.exec(output.stdout);
  expect(counts === null || Number(counts[2]) > 0).toBe(true);
}
