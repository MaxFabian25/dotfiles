import * as fs from "node:fs";
import * as path from "node:path";
import { writeAtomicFileSync } from "@dotfiles/platform";
import { sameFile } from "./stream-lines.ts";

/**
 * The open descriptor that a name such as /dev/stdout stands for. The name alone decides, because macOS reports
 * another disk for /dev/fd/3 than for the file behind it.
 */
export function namedDescriptor(file: string): number | undefined {
  const [, stream, number] =
    /^\/dev\/(?:std(in|out|err)|fd\/(\d+))$/u.exec(file) ?? [];
  if (stream !== undefined) {
    return ["in", "out", "err"].indexOf(stream);
  }
  return number === undefined ? undefined : Number(number);
}

/** Whether results written to `output` would replace the file `input` that a tool reads. */
export function replacesInput(input: string, output: string): boolean {
  return sameFile(
    namedDescriptor(input) ?? input,
    namedDescriptor(output) ?? output,
  );
}

/** Write all of `text`. A pipe that another program left non-blocking refuses a write with EAGAIN while it is full. */
function writeDescriptor(descriptor: number, text: string): void {
  const bytes = Buffer.from(text, "utf-8");
  let offset = 0;
  while (offset < bytes.length) {
    try {
      offset += fs.writeSync(descriptor, bytes, offset);
    } catch (error) {
      if (!(
        error instanceof Error &&
        "code" in error &&
        error.code === "EAGAIN"
      )) {
        throw error;
      }
      Bun.sleepSync(10);
    }
  }
}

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

function replaceFile(
  file: string,
  old: fs.Stats,
  text: string,
  rename: (() => void) | undefined,
): void {
  fs.accessSync(file, fs.constants.W_OK);
  const target = fs.realpathSync(file);
  if ([1, 2].some((descriptor) => sameFile(descriptor, target))) {
    throw new Error(
      "standard output or standard error already goes to this file. Name /dev/stdout to put the results there too",
    );
  }
  if (old.nlink > 1) {
    throw new Error(
      "it has a second name, a hard link, that would keep the old results",
    );
  }
  writeAtomicFileSync(target, text, {
    mode: old.mode & 0o777,
    beforeRename: (staged) => {
      const { uid, gid } = fs.statSync(staged);
      if (uid !== old.uid || gid !== old.gid) {
        try {
          fs.chownSync(staged, old.uid, old.gid);
        } catch (cause) {
          throw new Error(
            `it belongs to user ${String(old.uid)} and group ${String(old.gid)}, and you can't give them a new file`,
            { cause },
          );
        }
      }
    },
    rename,
  });
}

function putResults(file: string, text: string, isRehearsal: boolean): void {
  const descriptor = namedDescriptor(file);
  if (descriptor === 0) {
    throw new Error("it is standard input");
  }
  if (descriptor !== undefined) {
    if (isRehearsal) {
      fs.fstatSync(descriptor);
    } else {
      writeDescriptor(descriptor, text);
    }
    return;
  }
  if (/(?:^|\/)\.{0,2}$/u.test(file.replaceAll(path.sep, "/"))) {
    throw new Error("the name is empty or that of a folder");
  }
  const old = fs.statSync(file, { throwIfNoEntry: false });
  const rename = isRehearsal ? () => undefined : undefined;
  if (old === undefined) {
    writeAtomicFileSync(missingTarget(file), text, { rename });
  } else if (old.isFile()) {
    replaceFile(file, old, text, rename);
  } else if (old.isDirectory()) {
    throw new Error("it is a folder");
  } else if (!isRehearsal) {
    fs.writeFileSync(file, text, "utf-8");
  }
}

/** Throw when `writeResults` could not write to `file` now. This goes through every step but the last. */
export function checkResultsPlace(file: string): void {
  putResults(file, "", true);
}

/**
 * Write results so that a failure leaves no half-written file. A complete new file replaces an old one and keeps its
 * rights, owner and group. A link stays a link, and a descriptor, device or pipe is written to directly.
 */
export function writeResults(file: string, text: string): void {
  putResults(file, text, false);
}
