// What a reader of a stop does: only what its step says, with the files that its text names.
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

/** Do what every message of a stop says. Two of them can name the same file, which moves once. */
export function followAll(messages: ReadonlyArray<string>): void {
  const moved = new Set<string>();
  for (const message of messages) follow(message, moved);
}

/** Move and make the files, and set and take out the keys, that a stop's step names. */
export function follow(message: string, done = new Set<string>()): void {
  const step = stepOf(message);
  const moved = /move (.+?) into a backup folder elsewhere/u.exec(step);
  for (const file of moved?.[1]?.split(" and ") ?? []) {
    if (done.has(file)) continue;
    done.add(file);
    fs.renameSync(
      file,
      path.join(tempDir("dotfiles-aside-"), path.basename(file)),
    );
  }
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
