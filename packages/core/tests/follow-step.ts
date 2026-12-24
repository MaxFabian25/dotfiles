// What a reader of a stop does: only what its step says, with the files that its text names.
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { read, tempDir } from "./apply-fixtures.ts";

/** The step in a stop's text, which stands at the end of its first line. */
export function stepOf(message: string): string {
  const [first = ""] = message.split("\n");
  const at = first.lastIndexOf(" · ");
  if (at === -1) throw new Error(`no step in: ${message}`);
  return first.slice(at + 3);
}

/** The paths that a stop's step says to move. */
export const movedBy = (message: string): ReadonlyArray<string> =>
  /move (.+?) into a backup folder elsewhere/u
    .exec(stepOf(message))?.[1]
    ?.split(" and ") ?? [];

/** Do what every message of a stop says, but leave the paths in kept where they are. Two messages can name the same file,
 * which moves once. Gives what has moved. */
export function followAll(
  messages: ReadonlyArray<string>,
  kept: Iterable<string> = [],
): Set<string> {
  const done = new Set(kept);
  for (const message of messages) follow(message, done);
  for (const file of kept) done.delete(file);
  return done;
}

/** Move and make the files, and set and take out the keys, that a stop's step names. */
export function follow(message: string, done = new Set<string>()): void {
  const step = stepOf(message);
  for (const file of movedBy(message)) {
    if (done.has(file)) continue;
    done.add(file);
    fs.renameSync(
      file,
      path.join(tempDir("dotfiles-aside-"), path.basename(file)),
    );
  }
  const [, closed] =
    /give this account the right to read and change (.+?) and everything in it, then /u.exec(
      step,
    ) ?? [];
  if (closed !== undefined) execFileSync("chmod", ["-R", "u+rwX", closed]);
  const [, made] = /make the folder (.+?), then /u.exec(step) ?? [];
  if (made !== undefined) fs.mkdirSync(made);
  const held = (line: string) => line.split("=")[0]?.trim() ?? "";
  const last = (key: string) => key.split(".").at(-1) ?? "";
  const [, sets = "", into = ""] =
    /set (.+?) in (\S+?)(?=, then | and take )/u.exec(step) ?? [];
  for (const pair of sets.split(", ").filter(Boolean)) {
    const [key = "", value = ""] = pair.split(" = ");
    const lines = read(into)
      .split("\n")
      .map((line) =>
        held(line) === last(key) ? `${last(key)}=${value}` : line,
      );
    fs.writeFileSync(into, lines.join("\n"));
  }
  const [, gone = "", from = ""] =
    /take (.+?) out of (\S+?)(?=, then )/u.exec(step) ?? [];
  for (const key of gone.split(", ").filter(Boolean)) {
    const lines = read(from)
      .split("\n")
      .filter((line) => held(line) !== last(key));
    fs.writeFileSync(from, lines.join("\n"));
  }
}
