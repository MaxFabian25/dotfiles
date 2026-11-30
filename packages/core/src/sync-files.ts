import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { Effect, Schema } from "effect";
import { escapeJsonNonAscii } from "./host-state.ts";
import type { DeviceRoots } from "./host-state.ts";
import { errorCodeOf, osErrorText, utcStamp } from "./portable.ts";

export class FilesError extends Schema.TaggedError<
  FilesError,
  { readonly brand: unique symbol }
>()("FilesError", {
  path: Schema.String,
  message: Schema.String,
}) {}

/** A file that changed between the read a write was planned on and the write. */
export class ChangedDuringWriteError extends Schema.TaggedError<
  ChangedDuringWriteError,
  { readonly brand: unique symbol }
>()("ChangedDuringWriteError", {
  path: Schema.String,
  message: Schema.String,
}) {}

function failure(target: string) {
  return (error: unknown) =>
    new FilesError({ path: target, message: osErrorText(error) });
}

/** What lstat gives, or undefined where it fails for any reason: Python's os.path.islink and exists count a path that
 * cannot be reached, such as one under a file (ENOTDIR) or under a folder that cannot be entered, as absent. */
export function lstatOrAbsent(target: string): fs.Stats | undefined {
  try {
    return fs.lstatSync(target);
  } catch {
    return undefined;
  }
}

/** Whether a file is there, symlinks followed, as Python's Path.is_file says: false where stat fails for any reason. */
export function isFile(target: string): boolean {
  try {
    return fs.statSync(target).isFile();
  } catch {
    return false;
  }
}

function readIfFile(target: string): Uint8Array | null {
  return isFile(target) ? new Uint8Array(fs.readFileSync(target)) : null;
}

/** The file's bytes, or null where no file is, as sync_files.contents gives them; a symlink is followed. */
export const contents = (target: string) =>
  Effect.try({ try: () => readIfFile(target), catch: failure(target) });

export function sameBytes(a: Uint8Array | null, b: Uint8Array | null): boolean {
  if (a === null || b === null) {
    return a === b;
  }
  return a.byteLength === b.byteLength && a.every((byte, at) => byte === b[at]);
}

function followed(target: string): string {
  return lstatOrAbsent(target)?.isSymbolicLink() === true
    ? fs.realpathSync(target)
    : target;
}

/** os.replace, again while Windows refuses it because another process holds the file open. */
function replace(source: string, target: string): void {
  for (let attempt = 1; ; attempt += 1) {
    try {
      fs.renameSync(source, target);
      return;
    } catch (error) {
      const held = ["EPERM", "EACCES", "EBUSY"].includes(errorCodeOf(error));
      if (process.platform !== "win32" || !held || attempt === 20) {
        throw error;
      }
      Bun.sleepSync(250);
    }
  }
}

/** Writes a run's changes and keeps, in its backup folder, each file as it was before its first change, with a
 * files.json receipt naming each copy, as sync_files.Files does. A write names the bytes it expects to replace, and a
 * file that holds other bytes is left as it is. */
export class Files {
  readonly saved = new Map<string, Uint8Array | null>();
  readonly changed: Array<string> = [];
  readonly backup: string;

  constructor(backup: string) {
    this.backup = backup;
  }

  remember(target: string) {
    return Effect.try({
      try: () => {
        const resolved = followed(target);
        const before = readIfFile(resolved);
        if (!this.saved.has(resolved)) {
          this.saved.set(resolved, before);
          // As Python's mkdir(parents=True, mode=0o700) does, the mode is the backup folder's own, not its parents'.
          fs.mkdirSync(path.dirname(this.backup), { recursive: true });
          fs.mkdirSync(this.backup, { recursive: true, mode: 0o700 });
          if (before !== null) {
            const copy = path.join(
              this.backup,
              `${String(this.saved.size).padStart(4, "0")}-${path.basename(resolved)}`,
            );
            fs.writeFileSync(copy, before);
            fs.chmodSync(copy, 0o600);
          }
          this.writeReceipt();
        }
        return before;
      },
      catch: failure(target),
    });
  }

  private writeReceipt(): void {
    const receipt: Record<string, { existed: boolean; backup: string | null }> =
      {};
    let n = 0;
    for (const [saved, data] of this.saved) {
      n += 1;
      receipt[saved] = {
        existed: data !== null,
        backup:
          data === null
            ? null
            : `${String(n).padStart(4, "0")}-${path.basename(saved)}`,
      };
    }
    const where = path.join(this.backup, "files.json");
    fs.writeFileSync(
      where,
      `${escapeJsonNonAscii(JSON.stringify(receipt, null, 2))}\n`,
      "utf8",
    );
    fs.chmodSync(where, 0o600);
  }

  /** Replace the file with data when it still holds expected (null: no file). False when it already holds data. */
  write = Effect.fn("Files.write")(function* (
    this: Files,
    target: string,
    data: Uint8Array,
    expected: Uint8Array | null,
  ) {
    const resolved = yield* Effect.try({
      try: () => followed(target),
      catch: failure(target),
    });
    const before = yield* contents(resolved);
    const changed = new ChangedDuringWriteError({
      path: resolved,
      message: `Changed during sync: ${resolved}`,
    });
    if (!sameBytes(before, expected)) {
      return yield* changed;
    }
    if (sameBytes(before, data)) {
      return false;
    }
    yield* this.remember(resolved);
    const swapped = yield* Effect.try({
      try: () => {
        const folder = path.dirname(resolved);
        fs.mkdirSync(folder, { recursive: true });
        const temporary = path.join(
          folder,
          `.sync-${crypto.randomBytes(6).toString("hex")}`,
        );
        try {
          // Created with its final mode, so that bytes meant for a 0600 file are never readable under a wider one.
          const found = fs.statSync(resolved, { throwIfNoEntry: false })?.mode;
          const mode = found === undefined ? 0o600 : found & 0o777;
          fs.writeFileSync(temporary, data, { mode, flag: "wx" });
          fs.chmodSync(temporary, mode);
          if (!sameBytes(readIfFile(resolved), before)) {
            return false;
          }
          replace(temporary, resolved);
          return true;
        } finally {
          fs.rmSync(temporary, { force: true });
        }
      },
      catch: failure(resolved),
    });
    if (!swapped) {
      return yield* changed;
    }
    this.changed.push(resolved);
    return true;
  });
}

/** The backup folder of a run that writes the device's own files: CODEX_HOME/sync-backups/dotfiles/<UTC stamp>. */
export function backupDirectory(
  roots: DeviceRoots,
  epochNanos: bigint,
): string {
  return path.join(
    roots.codexHome,
    "sync-backups",
    "dotfiles",
    utcStamp(epochNanos),
  );
}
