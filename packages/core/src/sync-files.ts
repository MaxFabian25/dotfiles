import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { Effect, Schema } from "effect";
import { jsonText } from "@dotfiles/platform/json";
import {
  bytesDigest,
  escapeJsonNonAscii,
  isPlainRecord,
} from "./host-state.ts";
import type { DeviceRoots } from "./host-state.ts";
import type { HeldRetries } from "./portable.ts";
import {
  errorCodeOf,
  osErrorText,
  textModeLines,
  utcStamp,
  whileHeld,
} from "./portable.ts";
import {
  decodeJsonBytes,
  encodeStrictUtf8,
  equalJson,
  parseJson,
  stringifyJson,
} from "./json-io.ts";
import { STEPS, stopText } from "./stop-steps.ts";
import { editToml } from "./toml-edit.ts";
import type { TomlDocument } from "./toml-edit.ts";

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
  problem: Schema.String,
  step: Schema.String,
}) {
  override get message(): string {
    return stopText(this);
  }
}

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

export function followed(target: string): string {
  return lstatOrAbsent(target)?.isSymbolicLink() === true
    ? fs.realpathSync(target)
    : target;
}

function boundTarget(target: string): string {
  const resolved = followed(target);
  const parent = path.dirname(resolved);
  try {
    return path.join(fs.realpathSync(parent), path.basename(resolved));
  } catch {
    return resolved;
  }
}

/** os.replace, again while Windows refuses it because another process holds the file open, re-checking
 * expected bytes and binding before each retry. */
function replace(
  source: string,
  target: string,
  beforeRetry: () => void,
  held?: HeldRetries,
): void {
  const retries = held?.retries ?? process.platform === "win32";
  const maxAttempts = held?.attempts ?? 20;
  const delayMs = held !== undefined ? held.delaySeconds * 1000 : 250;
  for (let attempt = 1; ; attempt += 1) {
    try {
      fs.renameSync(source, target);
      return;
    } catch (error) {
      const refused = ["EPERM", "EACCES", "EBUSY"].includes(errorCodeOf(error));
      if (!retries || !refused || attempt >= maxAttempts) {
        throw error;
      }
      Bun.sleepSync(delayMs);
      beforeRetry();
    }
  }
}

/** Writes a run's changes and keeps, in its backup folder, each file as it was before its first change, with a
 * files.json receipt naming each copy, as sync_files.Files does. A write names the bytes it expects to replace, and a
 * file that holds other bytes is left as it is. The *Sync methods throw ChangedDuringWriteError or the file system's
 * own error, for a sync's apply, which puts a replacement back on either. */
export class Files {
  readonly saved = new Map<string, Uint8Array | null>();
  private readonly copies = new Map<string, string>();
  readonly changed: Array<string> = [];
  readonly backup: string;
  readonly held: HeldRetries | undefined;

  constructor(backup: string, held?: HeldRetries) {
    this.backup = backup;
    this.held = held;
  }

  remember(target: string) {
    return Effect.try({
      try: () => this.rememberSync(target),
      catch: failure(target),
    });
  }

  rememberSync(target: string, flag: "w" | "wx" = "w"): Uint8Array | null {
    const resolved = followed(target);
    const before = readIfFile(resolved);
    if (!this.saved.has(resolved)) {
      // As Python's mkdir(parents=True, mode=0o700) does, the mode is the backup folder's own, not its parents'.
      fs.mkdirSync(path.dirname(this.backup), { recursive: true });
      fs.mkdirSync(this.backup, { recursive: true, mode: 0o700 });
      if (before !== null) {
        const copy = path.join(
          this.backup,
          `${String(this.saved.size + 1).padStart(4, "0")}-${path.basename(resolved)}`,
        );
        fs.writeFileSync(copy, before, { flag });
        fs.chmodSync(copy, 0o600);
        this.copies.set(resolved, copy);
      }
      this.saved.set(resolved, before);
      this.writeReceipt();
    }
    return before;
  }

  keep(target: string, expected: Uint8Array) {
    return Effect.try({
      try: () => this.keepSync(target, expected),
      catch: (error) =>
        error instanceof ChangedDuringWriteError
          ? error
          : failure(target)(error),
    });
  }

  /** Keep a hand edit before a write replaces it: target's bytes, which must be expected, go to a new file in the
   * backup folder, which is read back. Returns that copy's path. Throws ChangedDuringWriteError where the copy does
   * not hold expected, and the file system's own error where the copy's name is taken. */
  keepSync(target: string, expected: Uint8Array): string {
    const resolved = followed(target);
    this.rememberSync(resolved, "wx");
    const copy = this.copies.get(resolved);
    if (copy === undefined || !sameBytes(readIfFile(copy), expected)) {
      throw new ChangedDuringWriteError({
        path: resolved,
        problem: `The backup of a hand edit does not hold it: ${copy ?? resolved}`,
        step: STEPS.pullAgain(),
      });
    }
    return copy;
  }

  /** Copy a folder to the given place under `copied` in the backup folder, without the names at its top that keep
   * refuses. Returns the copy's path, and leaves it to the caller to compare what it holds. */
  copyFolderSync(
    source: string,
    place: string,
    keep: (name: string) => boolean,
  ): string {
    const copy = path.join(this.backup, "copied", place);
    fs.mkdirSync(path.dirname(this.backup), { recursive: true });
    fs.mkdirSync(copy, { recursive: true, mode: 0o700 });
    for (const name of fs.readdirSync(source).filter(keep)) {
      fs.cpSync(path.join(source, name), path.join(copy, name), {
        recursive: true,
        errorOnExist: true,
        force: false,
      });
    }
    return copy;
  }

  /** Copy a file or folder that something else is about to delete, read the copy back, and return where it is. Null when
   * nothing stands there, or only a link. A pipe or a socket in the folder holds nothing and stays out. The copy stands at
   * the given place under `retired`, beside the backup folders of the runs, and its name ends in a digest of what it holds.
   * So a run that is repeated finds the copy of the one before. */
  copyAside(source: string, place: string) {
    return Effect.try({
      try: () => {
        const found = fs.lstatSync(source, { throwIfNoEntry: false });
        if (found === undefined || found.isSymbolicLink()) return null;
        const canHold = (at: string) => {
          const entry = fs.lstatSync(at);
          return (
            entry.isFile() || entry.isDirectory() || entry.isSymbolicLink()
          );
        };
        const contentsOf = (root: string): string => {
          const held: Array<ReadonlyArray<string>> = [];
          const visit = (at: string, name: string) => {
            const entry = fs.lstatSync(at);
            if (entry.isSymbolicLink()) {
              held.push([name, "link", fs.readlinkSync(at)]);
            } else if (entry.isDirectory()) {
              held.push([name, "folder"]);
              for (const child of fs.readdirSync(at).toSorted()) {
                visit(path.join(at, child), `${name}/${child}`);
              }
            } else if (entry.isFile()) {
              held.push([name, "file", bytesDigest(fs.readFileSync(at))]);
            }
          };
          visit(root, "");
          return jsonText(held);
        };
        const contents = contentsOf(source);
        const digest = bytesDigest(contents).slice("sha256:".length);
        const wanted = path.join(
          path.dirname(this.backup),
          "retired",
          `${place}-${digest.slice(0, 16)}`,
        );
        // A copy that has lost files since, as to a program that archives old files, stays as it is.
        for (let n = 1; ; n += 1) {
          const saved = n === 1 ? wanted : `${wanted}-${String(n)}`;
          if (lstatOrAbsent(saved) !== undefined) {
            if (contentsOf(saved) === contents) return saved;
            continue;
          }
          const copy = `${saved}.unfinished`;
          // Of a run that was killed.
          fs.rmSync(copy, { recursive: true, force: true });
          fs.mkdirSync(path.dirname(copy), { recursive: true, mode: 0o700 });
          try {
            fs.cpSync(source, copy, {
              recursive: true,
              verbatimSymlinks: true,
              filter: canHold,
            });
            if (contentsOf(copy) !== contents) {
              throw new Error("it changed, or its copy differs");
            }
            whileHeld(() => fs.renameSync(copy, saved), undefined, this.held);
          } finally {
            fs.rmSync(copy, { recursive: true, force: true });
          }
          return saved;
        }
      },
      catch: (error) => {
        const at = isPlainRecord(error) ? error["path"] : undefined;
        const isBarred =
          ["EACCES", "EPERM"].includes(errorCodeOf(error)) &&
          typeof at === "string" &&
          at.startsWith(source);
        return new FilesError({
          path: source,
          message: stopText({
            problem: `Could not back up ${source} before it is deleted: ${failureText(error)}`,
            step: isBarred
              ? STEPS.allowAccess(path.dirname(source))
              : STEPS.fixNamed(),
          }),
        });
      },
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
      textModeLines(`${escapeJsonNonAscii(jsonText(receipt, 2))}\n`),
      "utf8",
    );
    fs.chmodSync(where, 0o600);
  }

  /** Replace the file with data when it still holds expected (null: no file). False when it already holds data. */
  write(target: string, data: Uint8Array, expected: Uint8Array | null) {
    return Effect.try({
      try: () => this.writeSync(target, data, expected),
      catch: (error) =>
        error instanceof ChangedDuringWriteError
          ? error
          : failure(target)(error),
    });
  }

  writeSync(
    target: string,
    data: Uint8Array,
    expected: Uint8Array | null,
  ): boolean {
    const resolved = followed(target);
    const before = readIfFile(resolved);
    const changed = new ChangedDuringWriteError({
      path: resolved,
      problem: `Changed during sync: ${resolved}`,
      step: STEPS.pullAgain(),
    });
    if (!sameBytes(before, expected)) {
      throw changed;
    }
    if (sameBytes(before, data)) {
      return false;
    }
    this.rememberSync(resolved);
    const folder = path.dirname(resolved);
    fs.mkdirSync(folder, { recursive: true });
    const physicalFolder = fs.realpathSync(folder);
    const physicalResolved = path.join(physicalFolder, path.basename(resolved));
    const temporary = path.join(
      physicalFolder,
      `.sync-${crypto.randomBytes(6).toString("hex")}`,
    );
    const checkUnchanged = () => {
      if (
        boundTarget(target) !== physicalResolved ||
        !sameBytes(readIfFile(physicalResolved), before)
      ) {
        throw changed;
      }
    };
    try {
      const found = fs.statSync(physicalResolved, {
        throwIfNoEntry: false,
      })?.mode;
      const mode = found === undefined ? 0o600 : found & 0o777;
      fs.writeFileSync(temporary, data, { mode, flag: "wx" });
      fs.chmodSync(temporary, mode);
      checkUnchanged();
      replace(temporary, physicalResolved, checkUnchanged, this.held);
    } finally {
      fs.rmSync(temporary, { force: true });
    }
    this.changed.push(resolved);
    return true;
  }

  /** Files.json: the parsed object changed in place, and written as indented JSON only when
   * that changes it. Whether it wrote. */
  jsonSync(
    target: string,
    change: (data: Record<string, unknown>) => void,
  ): boolean {
    const before = readIfFile(target);
    const { data, original } = changedJson(target, before, change);
    if (equalJson(data, original)) {
      return false;
    }
    return this.writeSync(
      target,
      encodeStrictUtf8(`${stringifyJson(data, 2)}\n`),
      before,
    );
  }

  /** As jsonSync, from the bytes before read earlier: the edit is written, or, when it changes nothing, the file is
   * checked to still hold those bytes. */
  jsonSinceSync(
    target: string,
    before: Uint8Array | null,
    change: (data: Record<string, unknown>) => void,
  ): boolean {
    const { data, original } = changedJson(target, before, change);
    const after =
      before !== null && equalJson(data, original)
        ? before
        : encodeStrictUtf8(`${stringifyJson(data, 2)}\n`);
    return this.writeSync(target, after, before);
  }

  /** Files.toml: the document changed in place and written back, every byte the change leaves kept. */
  tomlSync(target: string, change: (document: TomlDocument) => void): boolean {
    const before = readIfFile(target);
    const rendered = editToml(
      before === null ? "" : decoded(before, false),
      change,
      target,
    );
    return this.writeSync(target, new TextEncoder().encode(rendered), before);
  }
}

/** sync_files.RehearsalFiles: each edit run on the real files' contents, with nothing written. */
export class RehearsalFiles extends Files {
  constructor() {
    super("");
  }

  override rememberSync(target: string): Uint8Array | null {
    return readIfFile(target);
  }

  override writeSync(
    target: string,
    data: Uint8Array,
    _expected: Uint8Array | null,
  ): boolean {
    return !sameBytes(readIfFile(target), data);
  }
}

/** A file's JSON object as it was and as change leaves it. A failure that names no file gets this one's name. */
function changedJson(
  target: string,
  before: Uint8Array | null,
  change: (data: Record<string, unknown>) => void,
) {
  const inFile = (error: unknown) => {
    const text = failureText(error);
    return new FilesError({
      path: target,
      message: text.includes(target) ? text : `${target}: ${text}`,
    });
  };
  let data: unknown;
  try {
    data = before === null ? {} : parseJson(decodeJsonBytes(before));
  } catch (error) {
    throw inFile(error);
  }
  if (!isPlainRecord(data)) {
    throw inFile(new Error("the file holds no JSON object"));
  }
  const original = structuredClone(data);
  try {
    change(data);
  } catch (error) {
    throw inFile(error);
  }
  return { data, original };
}

// Strict UTF-8 decoding for managed TOML files, preserving a leading BOM unless dropped.
function decoded(data: Uint8Array, dropBom: boolean): string {
  return new TextDecoder("utf-8", { fatal: true, ignoreBOM: !dropBom }).decode(
    data,
  );
}

const PYTHON_CACHE = "__pycache__";

/** Human-readable text for what a write step raises (OS error text or error message). */
export function failureText(error: unknown): string {
  if (errorCodeOf(error) !== "") {
    return osErrorText(error);
  }
  if (typeof error === "object" && error !== null && "message" in error) {
    return String(error.message);
  }
  return String(error);
}

/** Copy a directory tree without Python caches, preserving file bytes and permissions. */
export function copyTree(source: string, destination: string): void {
  fs.mkdirSync(path.dirname(destination), { recursive: true });
  fs.mkdirSync(destination);
  for (const name of fs.readdirSync(source)) {
    if (name === PYTHON_CACHE) {
      continue;
    }
    const from = path.join(source, name);
    const to = path.join(destination, name);
    const stat = fs.statSync(from);
    if (stat.isDirectory()) {
      copyTree(from, to);
    } else {
      // Read and written, not copied by the system, so a copy stopped part-way leaves a short file.
      fs.writeFileSync(to, fs.readFileSync(from));
      fs.chmodSync(to, stat.mode & 0o7777);
    }
  }
  fs.chmodSync(destination, fs.statSync(source).mode & 0o7777);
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
