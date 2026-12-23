import * as fs from "node:fs";
import * as path from "node:path";
import { Effect } from "effect";

/** A stop without the ids, digests and times that differ on each run of the same stop. */
const lasting = (stop: string) => stop.replaceAll(/\b(?=\w*\d)\w{6,}\b/gu, "#");

/** Remember what an applying pull stopped with, or null when nothing stopped it, and return the first line of the
 * previous stop when this one differs. The scheduled pull repeats a stop every half hour, so its log needs the mark. */
export const rememberStop = (state: string, stop: string | null) =>
  Effect.sync((): string | null => {
    const file = path.join(state, "last-stop.txt");
    try {
      if (stop === null) {
        fs.rmSync(file, { force: true });
        return null;
      }
      const last = fs.existsSync(file) ? fs.readFileSync(file, "utf8") : stop;
      fs.writeFileSync(file, stop);
      return lasting(last) === lasting(stop)
        ? null
        : (last.split("\n")[0] ?? "");
    } catch {
      // A mark that can't be kept must not change how the pull ends.
      return null;
    }
  });
