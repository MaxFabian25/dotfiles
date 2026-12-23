import * as fs from "node:fs";
import * as path from "node:path";
import { Effect } from "effect";

const fileIn = (state: string) => path.join(state, "last-stop.txt");

/** A stop without the ids, digests and times that differ on each run of the same stop. */
const lasting = (stop: string) => stop.replaceAll(/\b(?=\w*\d)\w{6,}\b/gu, "#");

/** Remember what an applying pull stops with, and the rows that block it. Returns the line that says so when the last one
 * stopped with something else, or null. The scheduled pull repeats a stop every half hour, so its log needs the mark. It
 * goes above the stop, because the readers of that log take the last stop line for the reason. */
export const changedStop = (
  state: string,
  stop: string,
  rows: ReadonlyArray<string> = [],
) =>
  Effect.sync((): string | null => {
    const file = fileIn(state);
    const now = [stop, ...rows].join("\n").trim();
    try {
      const last = fs.existsSync(file) ? fs.readFileSync(file, "utf8") : now;
      fs.writeFileSync(file, now);
      return lasting(last) === lasting(now)
        ? null
        : `This stop differs from the last one, which was: ${last.split("\n")[0] ?? ""}`;
    } catch {
      // A mark that can't be kept must not change how the pull ends.
      return null;
    }
  });

/** Forget the last stop, after a pull that nothing stopped. */
export const forgetStop = (state: string) =>
  Effect.sync(() => {
    try {
      fs.rmSync(fileIn(state), { force: true });
    } catch {
      // As above.
    }
  });
