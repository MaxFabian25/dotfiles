import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { decodeJson, writeAtomicFileSync } from "@dotfiles/platform";
import { Effect, Result, Schema } from "effect";
import { jsonText } from "@dotfiles/platform/json";
import { compareCodeUnits, escapeJsonNonAscii } from "./host-state.ts";
import {
  errorCodeOf,
  osErrorText,
  strerror,
  utcStamp,
  utf8,
  wallClockNanos,
} from "./portable.ts";
import { Files, contents, lstatOrAbsent, sameBytes } from "./sync-files.ts";
import type { FilesError } from "./sync-files.ts";

export const HOME_SOURCE = "config/agent-env/home";
export const HOME_RECORD = "home-files.json";
export const UNDELIVERED =
  "differs from the release, and no pull delivered a copy there";

export class HomeFilesError extends Schema.TaggedError<
  HomeFilesError,
  { readonly brand: unique symbol }
>()("HomeFilesError", {
  message: Schema.String,
}) {}

/** What a delivery did: the paths under home it replaced or created (with apply off, the ones waiting for that), the
 * hand-edited ones among them with the backup that holds the edit (null with apply off), and the paths it left as they
 * are, with the reason. */
export interface Delivery {
  readonly written: ReadonlyArray<string>;
  readonly edited: ReadonlyArray<readonly [string, string | null]>;
  readonly left: ReadonlyArray<readonly [string, string]>;
  /** The paths it removed, or would with apply off, because only a release that was taken back had them. Absent when there
   * are none. */
  readonly removed?: ReadonlyArray<string>;
}

export function deliveryLines(
  delivery: Delivery,
  applied: boolean,
): Array<string> {
  const verb = applied ? "delivered" : "to deliver";
  return [
    ...delivery.edited.map(([relative, backup]) =>
      backup === null
        ? `Home file edited by hand, to back up before delivery: ~/${relative}`
        : `Home file edited by hand, backed up: ~/${relative} to ${backup}`,
    ),
    ...delivery.written.map((relative) => `Home file ${verb}: ~/${relative}`),
    ...(delivery.removed ?? []).map(
      (relative) =>
        `Home file ${applied ? "removed" : "to remove"}, which only the release that was taken back had: ~/${relative}`,
    ),
    ...delivery.left.map(
      ([relative, reason]) =>
        `Home file left as it is: ~/${relative} ${reason}`,
    ),
  ];
}

/** Path under the home folder to source file. Bytecode that a test run leaves in the source is no home file. */
export function homeSourceFiles(privateRoot: string): Record<string, string> {
  const root = path.join(privateRoot, HOME_SOURCE);
  try {
    if (!fs.statSync(root).isDirectory()) {
      return {};
    }
  } catch (error) {
    if (errorCodeOf(error) === "ENOENT") {
      return {};
    }
    throw new HomeFilesError({
      message: `${root}: cannot read the home files: ${strerror(error)}`,
    });
  }
  const found: Array<readonly [string, string]> = [];
  const walk = (folder: string) => {
    let entries: Array<fs.Dirent>;
    try {
      entries = fs.readdirSync(folder, { withFileTypes: true });
    } catch (error) {
      // A folder that cannot be listed would otherwise count as empty, and its files as not part of the release.
      throw new HomeFilesError({
        message: `${folder}: cannot list the home files: ${strerror(error)}`,
      });
    }
    const folders: Array<string> = [];
    for (const entry of entries) {
      const full = path.join(folder, entry.name);
      if (entry.isDirectory()) {
        if (entry.name !== "__pycache__") {
          folders.push(full);
        }
        continue;
      }
      let stat: fs.Stats;
      try {
        stat = fs.statSync(full);
      } catch (error) {
        // A folder that can be listed but not entered, or a link to nothing.
        throw new HomeFilesError({
          message: `${full}: cannot read the home file: ${strerror(error)}`,
        });
      }
      if (stat.isFile()) {
        found.push([path.relative(root, full).split(path.sep).join("/"), full]);
      }
    }
    for (const child of folders.sort(compareCodeUnits)) {
      walk(child);
    }
  };
  walk(root);
  return Object.fromEntries(found.sort(([a], [b]) => compareCodeUnits(a, b)));
}

export function digestBytes(data: Uint8Array): string {
  return crypto.createHash("sha256").update(data).digest("hex");
}

const RecordSchema = Schema.Struct({
  files: Schema.Record(Schema.String, Schema.Array(Schema.String)),
  /** The newest commit whose files can be in the home folder. */
  release: Schema.optional(Schema.String),
});
// oxlint-disable-next-line anti-slop/require-excess-property-error -- Python reads only "files", so another key is ignored and the next write leaves it out
const decodeRecord = Schema.decodeUnknownResult(RecordSchema, {
  onExcessProperty: "ignore",
});

type Known = Readonly<Record<string, ReadonlyArray<string>>>;
type DeliveryRecord = typeof RecordSchema.Type;

function readRecord(record: string): DeliveryRecord {
  let raw: unknown;
  try {
    raw = decodeJson(utf8(new Uint8Array(fs.readFileSync(record))));
  } catch (error) {
    if (errorCodeOf(error) === "ENOENT") {
      return { files: {} };
    }
    throw new HomeFilesError({
      message: `${record}: cannot read the record of delivered home files: ${error instanceof Error ? error.message : String(error)}. Without that file a pull takes over each copy that matches the release and leaves the others`,
    });
  }
  const decoded = decodeRecord(raw);
  if (Result.isFailure(decoded)) {
    throw new HomeFilesError({
      message: `${record}: the record of delivered home files is not a table of digest lists`,
    });
  }
  return decoded.success;
}

function sortedKeys(value: Known): Known {
  return Object.fromEntries(
    Object.keys(value)
      .sort(compareCodeUnits)
      .map((name) => [name, value[name] ?? []]),
  );
}

const recordText = ({ files, release }: DeliveryRecord) =>
  `${escapeJsonNonAscii(jsonText({ files: sortedKeys(files), release }, 2))}\n`;

function writeRecord(record: string, now: DeliveryRecord): void {
  writeAtomicFileSync(record, recordText(now), {
    mode: 0o600,
    tempPrefix: ".home-files-",
  });
}

function executable(file: string): boolean {
  try {
    fs.accessSync(file, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

export interface TakenBackFile {
  readonly path: string;
  /** SHA-256 hex digest of the file delivered by the taken-back release (following in-repo symlinks), or null if it does not resolve to a regular file blob. */
  readonly digest: string | null;
}

export interface DeliverOptions {
  readonly apply: boolean;
  /** Path under home to source file, in place of the private checkout's home files. */
  readonly sources?: Readonly<Record<string, string>> | undefined;
  /** Paths under home that this machine's profile leaves to the machine. */
  readonly skip?: ReadonlyArray<string> | undefined;
  readonly release?:
    | {
        readonly commit: string;
        /** The paths under home that only the release `from` has, when it was taken back for this one, and otherwise null. */
        readonly takenBack: (
          from: string,
        ) => Effect.Effect<ReadonlyArray<TakenBackFile> | null, HomeFilesError>;
      }
    | undefined;
}

/** Deliver the private checkout's home files: each file under config/agent-env/home goes to the same path under home,
 * with the source's executable bit. A copy someone edited on the machine after a delivery goes to a backup that is
 * read back before the release replaces it, and each backup is named. The record lists, for each path, the digests a
 * copy there may hold and still be the pull's own: what was last delivered and, from just before a replacement until
 * the next delivery finds it done, what replaces it. A first delivery records a digest only after the write or a
 * matching read. A failed first write cannot authorize replacing an independent file on the next pull.
 *
 * The record also names the release, before its first file goes in. So when that release is taken back, even after a
 * delivery that ended halfway, the files that only it had are removed, except those that someone edited since. */
export const deliverHomeFiles = Effect.fn("deliverHomeFiles")(function* (
  privateRoot: string,
  home: string,
  state: string,
  options: DeliverOptions,
) {
  const record = path.join(state, HOME_RECORD);
  const io = <A>(run: () => A) =>
    Effect.try({
      try: run,
      catch: (error) =>
        error instanceof HomeFilesError
          ? error
          : new HomeFilesError({ message: osErrorText(error) }),
    });
  const before = yield* io(() => readRecord(record));
  let known: Record<string, ReadonlyArray<string>> = { ...before.files };
  let release = before.release;
  let saved = recordText(before);
  const save = (files: Known) =>
    io(() => {
      const now = { files, release };
      if (recordText(now) === saved) return;
      writeRecord(record, now);
      saved = recordText(now);
    });
  const next = options.release;
  const takenBack =
    next === undefined || release === undefined || release === next.commit
      ? null
      : yield* next.takenBack(release);
  if (options.apply && next !== undefined && takenBack === null) {
    release = next.commit;
    yield* save(known);
  }
  const sources =
    options.sources ?? (yield* io(() => homeSourceFiles(privateRoot)));
  const files = new Files(
    path.join(state, "home-file-backups", utcStamp(yield* wallClockNanos)),
  );
  const written: Array<string> = [];
  const edited: Array<readonly [string, string | null]> = [];
  const left: Array<readonly [string, string]> = [];
  for (const [relative, source] of Object.entries(sources)) {
    if (options.skip?.includes(relative) === true) continue;
    const destination = path.join(home, ...relative.split("/"));
    const step = Effect.gen(function* () {
      const data = yield* io(() => new Uint8Array(fs.readFileSync(source)));
      const wantExecutable = executable(source);
      const kind = yield* io(() => lstatOrAbsent(destination));
      if (kind !== undefined && (kind.isSymbolicLink() || !kind.isFile())) {
        return "is not a plain file";
      }
      const current = yield* contents(destination);
      const ours = known[relative] ?? [];
      const foreign =
        current !== null &&
        !sameBytes(current, data) &&
        !ours.includes(digestBytes(current));
      if (foreign && ours.length === 0) {
        return UNDELIVERED;
      }
      if (
        sameBytes(current, data) &&
        executable(destination) === wantExecutable
      ) {
        known[relative] = [digestBytes(data)];
        return null;
      }
      if (options.apply) {
        const nextDigest = digestBytes(data);
        if (!ours.includes(nextDigest)) {
          // Verify that the record is writable even on a first delivery, without claiming the path.
          const ahead =
            ours.length === 0
              ? known
              : { ...known, [relative]: [...ours, nextDigest] };
          yield* io(() => writeRecord(record, { files: ahead, release }));
          known = ahead;
          saved = recordText({ files: known, release });
        }
        if (foreign) {
          edited.push([relative, yield* files.keep(destination, current)]);
        }
        yield* files.write(destination, data, current);
        if (executable(destination) !== wantExecutable) {
          yield* io(() =>
            fs.chmodSync(destination, wantExecutable ? 0o755 : 0o644),
          );
        }
        known[relative] = [nextDigest];
        if (ours.length === 0) {
          // Persist first delivery immediately so a kill during a later file still leaves this path tracked.
          yield* save(known);
        }
      } else if (foreign) {
        edited.push([relative, null]);
      }
      written.push(relative);
      return null;
    });
    const reason = yield* step.pipe(
      Effect.catchTags({
        ChangedDuringWriteError: () =>
          Effect.succeed("changed while the pull delivered it"),
        FilesError: (error: FilesError) =>
          Effect.succeed(`could not be delivered: ${error.message}`),
        HomeFilesError: (error: HomeFilesError) =>
          Effect.succeed(`could not be delivered: ${error.message}`),
      }),
    );
    if (reason !== null) {
      left.push([relative, reason]);
    }
  }
  const removed: Array<string> = [];
  let allRemoved = true;
  for (const { path: relative, digest: expected } of takenBack ?? []) {
    if (options.skip?.includes(relative) === true) continue;
    const ours = known[relative] ?? [];
    if (ours.length === 0 && expected === null) continue;
    const destination = path.join(home, ...relative.split("/"));
    const reason = yield* Effect.gen(function* () {
      const kind = yield* io(() => lstatOrAbsent(destination));
      if (kind !== undefined) {
        const current =
          kind.isSymbolicLink() || !kind.isFile()
            ? null
            : yield* contents(destination);
        const currentDigest = current === null ? null : digestBytes(current);
        const matched =
          currentDigest !== null &&
          (ours.includes(currentDigest) ||
            (expected !== null && currentDigest === expected));
        if (!matched) {
          // Unrecorded differing files may be independent local files (or edits after a killed write); leave them untouched.
          if (ours.length === 0) return null;
          return "was edited, and only the release that was taken back had it";
        }
        if (options.apply) yield* io(() => fs.rmSync(destination));
        removed.push(relative);
      }
      if (ours.length > 0) {
        const { [relative]: _gone, ...rest } = known;
        known = rest;
      }
      return null;
    }).pipe(
      Effect.catch((error) => {
        allRemoved = false;
        return Effect.succeed(`could not be removed: ${error.message}`);
      }),
    );
    if (reason !== null) left.push([relative, reason]);
  }
  // A file that couldn't be removed gets its next try from the next pull.
  if (next !== undefined && allRemoved) release = next.commit;
  if (options.apply) {
    yield* save(known).pipe(
      Effect.mapError(
        ({ message }) =>
          new HomeFilesError({
            message: `${record}: the files are delivered, but their record could not be written: ${message}`,
          }),
      ),
    );
  }
  return {
    written,
    edited,
    left,
    ...(removed.length === 0 ? {} : { removed }),
  } satisfies Delivery;
});
