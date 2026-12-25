// Whether a sync lost anything: each file that stood on a device before it and is gone after it has to be, byte for byte,
// in a copy that the sync named.
import * as fs from "node:fs";
import * as path from "node:path";
import { bytesDigest } from "../src/index.ts";

/** What each file below a folder holds, and where each link leads. */
export function standing(folder: string): ReadonlyMap<string, string> {
  const found = new Map<string, string>();
  const visit = (at: string) => {
    for (const entry of fs.readdirSync(at, { withFileTypes: true })) {
      const full = path.join(at, entry.name);
      if (entry.isDirectory()) visit(full);
      else found.set(full, held(full));
    }
  };
  visit(folder);
  return found;
}

const held = (file: string) =>
  fs.lstatSync(file).isSymbolicLink()
    ? `link to ${fs.readlinkSync(file)}`
    : bytesDigest(fs.readFileSync(file));

/** Each copy that a sync named, by the path of its original. */
export const copiesNamed = (said: string): ReadonlyMap<string, string> =>
  new Map(
    [...said.matchAll(/^.*: (.+) holds what (.+) held$/gmu)].map(
      ([, copy = "", original = ""]) => [original, copy],
    ),
  );

/** The files of before that are gone now, and that no copy which the syncs named still holds. */
export function lost(
  before: ReadonlyMap<string, string>,
  said: string,
): ReadonlyArray<string> {
  const copies = [...copiesNamed(said)];
  return [...before]
    .filter(
      ([file]) => fs.lstatSync(file, { throwIfNoEntry: false }) === undefined,
    )
    .filter(
      ([file, bytes]) =>
        !copies.some(([original, copy]) => {
          const saved = path.join(copy, path.relative(original, file));
          return (
            (file === original || file.startsWith(original + path.sep)) &&
            fs.lstatSync(saved, { throwIfNoEntry: false }) !== undefined &&
            held(saved) === bytes
          );
        }),
    )
    .map(([file]) => file);
}
