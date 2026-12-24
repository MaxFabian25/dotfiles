import * as fs from "node:fs";
import * as path from "node:path";
import { writeAtomicFileSync } from "@dotfiles/platform";
import { sameFile } from "./stream-lines.ts";

/** The file that a missing name leads to: the name itself, or the end of a link to a file that doesn't exist yet. */
function missingTarget(file: string): string {
  const entry = fs.lstatSync(file, { throwIfNoEntry: false });
  return entry?.isSymbolicLink() === true
    ? missingTarget(
        path.resolve(
          fs.realpathSync(path.dirname(file)),
          fs.readlinkSync(file),
        ),
      )
    : file;
}

function isMountPoint(file: string): boolean {
  const listed = file.replace(
    /[ \t\n\\]/gu,
    (char) => `\\${char.charCodeAt(0).toString(8).padStart(3, "0")}`,
  );
  try {
    return fs
      .readFileSync("/proc/self/mountinfo", "utf-8")
      .split("\n")
      .some((line) => line.split(" ")[4] === listed);
  } catch {
    // Only Linux mounts single files.
    return false;
  }
}

function putResults(file: string, text: string, isRehearsal: boolean): void {
  const old = fs.statSync(file, { throwIfNoEntry: false });
  const rename = isRehearsal ? () => undefined : undefined;
  if (old === undefined) {
    writeAtomicFileSync(missingTarget(file), text, { rename });
    return;
  }
  if (old.isDirectory()) {
    throw new Error("it is a folder");
  }
  // A shell that sent this descriptor to a file goes on writing to that file, so another must not take its place.
  // The last part of /dev/fd/3 is the descriptor's number.
  const descriptor = old.isFile()
    ? [1, 2, Number(path.basename(file))].find((fd) => sameFile(fd, file))
    : undefined;
  if (descriptor === undefined) {
    fs.accessSync(file, fs.constants.W_OK);
  }
  if (descriptor !== undefined || !old.isFile()) {
    if (!isRehearsal) {
      fs.writeFileSync(descriptor ?? file, text, "utf-8");
    }
    return;
  }
  const target = fs.realpathSync(file);
  if (old.nlink > 1) {
    throw new Error(
      "it has a second name, a hard link, that would keep the old results",
    );
  }
  if (isMountPoint(target)) {
    throw new Error("it is a mount point, which no new file can replace");
  }
  writeAtomicFileSync(target, text, {
    mode: old.mode & 0o777,
    beforeRename: (staged) => {
      const { uid, gid } = fs.statSync(staged);
      if (uid !== old.uid || gid !== old.gid) {
        fs.chownSync(staged, old.uid, old.gid);
      }
    },
    rename,
  });
}

/** Throw when `writeResults` could not write to `file` now. This goes through every step but the last. */
export function checkResultsPlace(file: string): void {
  putResults(file, "", true);
}

/**
 * Write results so that a failure leaves no half-written file. A complete new file replaces an old one and keeps its
 * rights, owner and group. A link stays a link, and a device, pipe or open descriptor is written to directly.
 */
export function writeResults(file: string, text: string): void {
  putResults(file, text, false);
}
