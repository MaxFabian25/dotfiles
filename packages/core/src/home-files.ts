import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { Effect, Result, Schema } from "effect";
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

export class HomeFilesError extends Schema.TaggedError<
  HomeFilesError,
  { readonly brand: unique symbol }
>()("HomeFilesError", {
  message: Schema.String,
}) {}

/** What a delivery did: the paths under home it replaced or created (with apply off, the ones waiting for that), of
 * those the ones that held a copy edited on the device, which it saves in backup first, and the paths it left as they
 * are, with the reason. */
export interface Delivery {
  readonly written: ReadonlyArray<string>;
  readonly saved: ReadonlyArray<string>;
  readonly backup: string;
  readonly left: ReadonlyArray<readonly [string, string]>;
}

export function deliveryLines(
  delivery: Delivery,
  applied: boolean,
): Array<string> {
  const verb = applied ? "delivered" : "to deliver";
  const saved = new Set(delivery.saved);
  return [
    ...delivery.written.map((relative) =>
      !saved.has(relative)
        ? `Home file ${verb}: ~/${relative}`
        : applied
          ? `Home file delivered over an edited copy, which is saved in ${delivery.backup}: ~/${relative}`
          : `Home file to deliver over an edited copy, which the pull saves first: ~/${relative}`,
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

function digest(data: Uint8Array): string {
  return crypto.createHash("sha256").update(data).digest("hex");
}

const RecordSchema = Schema.Struct({
  files: Schema.Record(Schema.String, Schema.Array(Schema.String)),
});
// oxlint-disable-next-line anti-slop/require-excess-property-error -- Python reads only "files", so another key is ignored and the next write leaves it out
const decodeRecord = Schema.decodeUnknownResult(RecordSchema, {
  onExcessProperty: "ignore",
});

type Known = Readonly<Record<string, ReadonlyArray<string>>>;

function readRecord(record: string): Known {
  let raw: unknown;
  try {
    raw = JSON.parse(utf8(new Uint8Array(fs.readFileSync(record))));
  } catch (error) {
    if (errorCodeOf(error) === "ENOENT") {
      return {};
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
  return decoded.success.files;
}

function sortedKeys(value: Known): Known {
  return Object.fromEntries(
    Object.keys(value)
      .sort(compareCodeUnits)
      .map((name) => [name, value[name] ?? []]),
  );
}

function writeRecord(record: string, known: Known): void {
  fs.mkdirSync(path.dirname(record), { recursive: true });
  const temporary = path.join(
    path.dirname(record),
    `.home-files-${crypto.randomBytes(6).toString("hex")}`,
  );
  try {
    // Python's NamedTemporaryFile makes the record readable by its owner only.
    fs.writeFileSync(
      temporary,
      `${escapeJsonNonAscii(JSON.stringify({ files: sortedKeys(known) }, null, 2))}\n`,
      { mode: 0o600 },
    );
    fs.renameSync(temporary, record);
  } finally {
    fs.rmSync(temporary, { force: true });
  }
}

function executable(file: string): boolean {
  try {
    fs.accessSync(file, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

export interface DeliverOptions {
  readonly apply: boolean;
  /** Path under home to source file, in place of the private checkout's home files. */
  readonly sources?: Readonly<Record<string, string>> | undefined;
}

/** Deliver the private checkout's home files: each file under config/agent-env/home goes to the same path under home,
 * with the source's executable bit. A copy someone edited on the machine, or one no delivery made, is saved in the run's
 * backup folder before the release replaces it, and named. The record lists, for each path, the digests a copy there
 * may hold and still be the pull's own: what was last delivered and, from just before a replacement until the next
 * delivery finds it done, what replaces it. So a pull killed between the two leaves a copy the next pull still knows. */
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
  const known: Record<string, ReadonlyArray<string>> = {
    ...(yield* io(() => readRecord(record))),
  };
  let saved = JSON.stringify(sortedKeys(known));
  const sources =
    options.sources ?? (yield* io(() => homeSourceFiles(privateRoot)));
  const files = new Files(
    path.join(state, "home-file-backups", utcStamp(yield* wallClockNanos)),
  );
  const written: Array<string> = [];
  const overEdits: Array<string> = [];
  const left: Array<readonly [string, string]> = [];
  for (const [relative, source] of Object.entries(sources)) {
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
      const edited =
        current !== null &&
        !sameBytes(current, data) &&
        !ours.includes(digest(current));
      if (
        sameBytes(current, data) &&
        executable(destination) === wantExecutable
      ) {
        known[relative] = [digest(data)];
        return null;
      }
      if (options.apply) {
        if (!ours.includes(digest(data))) {
          const ahead = [...ours, digest(data)];
          // Before the file, and a record that cannot be written leaves the file.
          yield* io(() => writeRecord(record, { ...known, [relative]: ahead }));
          known[relative] = ahead;
          saved = JSON.stringify(sortedKeys(known));
        }
        yield* files.write(destination, data, current);
        if (executable(destination) !== wantExecutable) {
          yield* io(() =>
            fs.chmodSync(destination, wantExecutable ? 0o755 : 0o644),
          );
        }
        known[relative] = [digest(data)];
      }
      written.push(relative);
      if (edited) {
        overEdits.push(relative);
      }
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
  if (options.apply && JSON.stringify(sortedKeys(known)) !== saved) {
    yield* Effect.try({
      try: () => writeRecord(record, known),
      catch: (error) =>
        new HomeFilesError({
          message: `${record}: the files are delivered, but their record could not be written: ${osErrorText(error)}`,
        }),
    });
  }
  return {
    written,
    saved: overEdits,
    backup: files.backup,
    left,
  } satisfies Delivery;
});
