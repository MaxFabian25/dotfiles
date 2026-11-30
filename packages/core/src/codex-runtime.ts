import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { Data, Effect, Equal, Result, Schema } from "effect";
import type { Difference, DifferenceKind } from "./drift.ts";
import {
  FactValue,
  PRIMARY_RUNTIME,
  bytesDigest,
  errorCode,
  errorMessage,
  parseDigest,
} from "./host-state.ts";
import type { DeviceRoots, Digest, FactKey } from "./host-state.ts";
import type { RuntimePin } from "./runtime-pin.ts";

// OpenAI's Codex workspace runtime on Linux, as codex_runtime.py inspects it. The bundle's identity is a
// manifest of its files and links; the receipt records each file's sha256 and lstat stamp, so a survey at
// the recorded stamps reads no file.

const RUNTIME_TARGET = "linux-x64";
const ROOT = "codex-primary-runtime";
const SKIPPED = "__pycache__";
const HASH_CHUNK = 1 << 20;

export const RUNTIME_KEY: FactKey = {
  host: "codex",
  surface: "marketplace",
  subject: PRIMARY_RUNTIME,
};

class CodexRuntimeError extends Schema.TaggedError<
  CodexRuntimeError,
  { readonly brand: unique symbol }
>()("CodexRuntimeError", {
  message: Schema.String,
}) {}

type Entry = Data.TaggedEnum<{
  readonly File: { readonly sha256: string; readonly executable: boolean };
  readonly Link: { readonly target: string };
}>;
const Entry = Data.taggedEnum<Entry>();

type Manifest = ReadonlyMap<string, Entry>;

// A file as lstat reported it when this device unpacked or verified it. Nanosecond times and inodes pass
// 2^53, so every field is a bigint, read from lstat and from the receipt's digits alike.
interface Stamp {
  readonly size: bigint;
  readonly mtimeNs: bigint;
  readonly inode: bigint;
  readonly ctimeNs: bigint;
}

interface Copy {
  readonly version: string;
  readonly tree: Digest;
  readonly manifest: Manifest;
  readonly stamps: ReadonlyMap<string, Stamp>;
}

interface Receipt {
  readonly accepted: Copy | null;
  readonly pending: Copy | null;
}

type State = Data.TaggedEnum<{
  readonly Absent: {};
  readonly Verified: { readonly copy: Copy };
  readonly Unverified: {
    readonly version: string | null;
    readonly reason: string;
  };
}>;
const State = Data.taggedEnum<State>();

interface BundlePaths {
  readonly cache: string;
  readonly runtimes: string;
  readonly bundle: string;
  readonly work: string;
  readonly record: string;
}

function bundlePaths(roots: DeviceRoots): BundlePaths {
  const cache = path.join(roots.home, ".cache");
  const runtimes = path.join(cache, "codex-runtimes");
  return {
    cache,
    runtimes,
    bundle: path.join(runtimes, ROOT),
    work: path.join(runtimes, `.${ROOT}.dotfiles`),
    record: path.join(roots.home, ".local/state/dotfiles/codex-runtime.json"),
  };
}

const StampedRow = Schema.Tuple([
  Schema.String,
  Schema.Boolean,
  Schema.BigInt,
  Schema.BigInt,
  Schema.BigInt,
  Schema.BigInt,
]);

// Python's loaders read the keys they need and pass over any other.
const OtherKeys = [Schema.Record(Schema.String, Schema.Unknown)] as const;

const CopySchema = Schema.StructWithRest(
  Schema.Struct({
    version: Schema.String,
    tree: Schema.String,
    files: Schema.Record(Schema.String, StampedRow),
    links: Schema.Record(Schema.String, Schema.String),
  }),
  OtherKeys,
);

const ReceiptEnvelope = Schema.Struct({
  schema: Schema.Literal(1n),
  accepted: Schema.Unknown,
  pending: Schema.Unknown,
});

const RuntimeJson = Schema.StructWithRest(
  Schema.Struct({ bundleVersion: Schema.String }),
  OtherKeys,
);

const decodeEnvelope = Schema.decodeUnknownResult(ReceiptEnvelope, {
  onExcessProperty: "error",
});
const decodeCopy = Schema.decodeUnknownResult(CopySchema, {
  onExcessProperty: "error",
});
const decodeRuntimeJson = Schema.decodeUnknownResult(RuntimeJson, {
  onExcessProperty: "error",
});

const INTEGER = /^-?\d+$/u;

// JSON as Python's json.loads reads it: integers keep every digit, and a UTF-8 BOM is dropped.
function parsePythonJson(data: Uint8Array): unknown {
  const text = new TextDecoder("utf-8", { fatal: true }).decode(data);
  return JSON.parse(
    text,
    (_key: string, value: unknown, context?: { readonly source?: string }) =>
      typeof value === "number" &&
      context?.source !== undefined &&
      INTEGER.test(context.source)
        ? BigInt(context.source)
        : value,
  );
}

// Python orders str by code point; JavaScript compares UTF-16 code units, which puts a surrogate pair
// below U+E000..U+FFFF.
function compareCodePoints(a: string, b: string): number {
  const length = Math.min(a.length, b.length);
  for (let index = 0; index < length; index += 1) {
    const left = a.charCodeAt(index);
    const right = b.charCodeAt(index);
    if (left !== right) {
      return codePointRank(left) - codePointRank(right);
    }
  }
  return a.length - b.length;
}

function codePointRank(unit: number): number {
  if (unit >= 0xe000) {
    return unit - 0x800;
  }
  return unit >= 0xd800 ? unit + 0x2000 : unit;
}

// sha256 over Python's json.dumps(rows, separators=(',', ':')): ensure_ascii escapes DEL and every
// non-ASCII UTF-16 unit as \uXXXX.
function digest(manifest: Manifest): Digest {
  const rows = [...manifest.entries()]
    .sort(([a], [b]) => compareCodePoints(a, b))
    .map(([relative, entry]) =>
      JSON.stringify(
        Entry.$match(entry, {
          File: ({ sha256, executable }) => [
            relative,
            "file",
            sha256,
            executable,
          ],
          Link: ({ target }) => [relative, "link", target],
        }),
      ),
    );
  const json = `[${rows.join(",")}]`.replace(/[^\0-~]/gu, (character) =>
    [...Array(character.length).keys()]
      .map(
        (index) =>
          `\\u${character.charCodeAt(index).toString(16).padStart(4, "0")}`,
      )
      .join(""),
  );
  return bytesDigest(json);
}

function stampKey(relative: string, stamp: Stamp): string {
  return `${relative}\0${stamp.size}\0${stamp.mtimeNs}\0${stamp.inode}\0${stamp.ctimeNs}`;
}

function known(copies: ReadonlyArray<Copy>): ReadonlyMap<string, string> {
  const shas = new Map<string, string>();
  for (const copy of copies) {
    for (const [relative, entry] of copy.manifest) {
      const stamp = copy.stamps.get(relative);
      if (Entry.$is("File")(entry) && stamp !== undefined) {
        shas.set(stampKey(relative, stamp), entry.sha256);
      }
    }
  }
  return shas;
}

function hashFile(file: string): string {
  const hasher = new Bun.CryptoHasher("sha256");
  const buffer = Buffer.allocUnsafe(HASH_CHUNK);
  const handle = fs.openSync(file, "r");
  try {
    for (;;) {
      const read = fs.readSync(handle, buffer, 0, HASH_CHUNK, null);
      if (read === 0) {
        break;
      }
      hasher.update(buffer.subarray(0, read));
    }
  } finally {
    fs.closeSync(handle);
  }
  return hasher.digest("hex");
}

// Walk root with lstat. A file whose path and stamp are known takes the sha256 recorded there unread;
// any other file is hashed.
function survey(
  root: string,
  shas: ReadonlyMap<string, string>,
): {
  readonly manifest: Manifest;
  readonly stamps: ReadonlyMap<string, Stamp>;
} {
  const manifest = new Map<string, Entry>();
  const stamps = new Map<string, Stamp>();
  const folders: Array<readonly [string, string]> = [[root, ""]];
  for (let next = folders.pop(); next !== undefined; next = folders.pop()) {
    const [folder, prefix] = next;
    for (const name of fs.readdirSync(folder)) {
      if (name === SKIPPED) {
        continue;
      }
      const full = path.join(folder, name);
      const relative = prefix + name;
      const info = fs.lstatSync(full, { bigint: true });
      if (info.isDirectory()) {
        folders.push([full, `${relative}/`]);
      } else if (info.isSymbolicLink()) {
        manifest.set(relative, Entry.Link({ target: fs.readlinkSync(full) }));
      } else if (info.isFile()) {
        const stamp: Stamp = {
          size: info.size,
          mtimeNs: info.mtimeNs,
          inode: info.ino,
          ctimeNs: info.ctimeNs,
        };
        const sha256 = shas.get(stampKey(relative, stamp)) ?? hashFile(full);
        manifest.set(
          relative,
          Entry.File({ sha256, executable: (info.mode & 0o100n) !== 0n }),
        );
        stamps.set(relative, stamp);
      } else {
        throw new CodexRuntimeError({
          message: `${relative} is not a file, folder or link`,
        });
      }
    }
  }
  return { manifest, stamps };
}

function stampsEqual(
  a: ReadonlyMap<string, Stamp>,
  b: ReadonlyMap<string, Stamp>,
): boolean {
  if (a.size !== b.size) {
    return false;
  }
  for (const [relative, left] of a) {
    const right = b.get(relative);
    if (
      right === undefined ||
      left.size !== right.size ||
      left.mtimeNs !== right.mtimeNs ||
      left.inode !== right.inode ||
      left.ctimeNs !== right.ctimeNs
    ) {
      return false;
    }
  }
  return true;
}

function copiesEqual(a: Copy, b: Copy): boolean {
  return (
    a.version === b.version &&
    a.tree === b.tree &&
    stampsEqual(a.stamps, b.stamps)
  );
}

function changes(before: Manifest, after: Manifest): string {
  const sorted = (paths: Iterable<string>) =>
    [...paths].sort(compareCodePoints);
  const changed = sorted(
    [...before.keys()].filter(
      (relative) =>
        after.has(relative) &&
        !Equal.equals(before.get(relative), after.get(relative)),
    ),
  );
  const added = sorted(
    [...after.keys()].filter((relative) => !before.has(relative)),
  );
  const removed = sorted(
    [...before.keys()].filter((relative) => !after.has(relative)),
  );
  const groups: ReadonlyArray<readonly [ReadonlyArray<string>, string]> = [
    [changed, "changed"],
    [added, "added"],
    [removed, "removed"],
  ];
  const counts = groups
    .filter(([paths]) => paths.length > 0)
    .map(([paths, what]) => `${paths.length} ${what}`)
    .join(", ");
  return `${counts} (${[...changed, ...added, ...removed].slice(0, 5).join(", ")})`;
}

// Python's repr of a str in the common case, for messages that quote a value from the receipt.
function pythonRepr(text: string): string {
  return `'${text.replaceAll("\\", "\\\\").replaceAll("'", "\\'")}'`;
}

function schemaMessage(error: Schema.SchemaError): string {
  return error.message.replaceAll(/\n\s*/gu, " ");
}

function loadCopy(
  data: unknown,
  unreadable: (message: string) => CodexRuntimeError,
): Copy {
  const decoded = decodeCopy(data);
  if (Result.isFailure(decoded)) {
    throw unreadable(schemaMessage(decoded.failure));
  }
  const raw = decoded.success;
  const manifest = new Map<string, Entry>();
  const stamps = new Map<string, Stamp>();
  for (const [
    relative,
    [sha256, executable, size, mtimeNs, inode, ctimeNs],
  ] of Object.entries(raw.files)) {
    manifest.set(relative, Entry.File({ sha256, executable }));
    stamps.set(relative, { size, mtimeNs, inode, ctimeNs });
  }
  for (const [relative, target] of Object.entries(raw.links)) {
    manifest.set(relative, Entry.Link({ target }));
  }
  const tree = parseDigest(raw.tree);
  if (tree === undefined) {
    throw unreadable(`not a sha256 digest: ${pythonRepr(raw.tree)}`);
  }
  if (digest(manifest) !== tree) {
    throw unreadable(
      `the copy of runtime ${raw.version} does not digest to its tree`,
    );
  }
  return { version: raw.version, tree, manifest, stamps };
}

// Python 3.14's Path.exists, is_dir, is_file and is_symlink answer false on any OSError.
function probe(target: string, follow: boolean): fs.Stats | undefined {
  try {
    return follow ? fs.statSync(target) : fs.lstatSync(target);
  } catch {
    return undefined;
  }
}

function readReceipt(roots: DeviceRoots, record: string): Receipt {
  if (probe(record, true)?.isFile() !== true) {
    return { accepted: null, pending: null };
  }
  const data = fs.readFileSync(record);
  const unreadable = (message: string) =>
    new CodexRuntimeError({
      message: `${roots.tokens(record)} is unreadable: ${message}`,
    });
  let parsed: unknown;
  try {
    parsed = parsePythonJson(data);
  } catch (error) {
    throw unreadable(errorMessage(error));
  }
  const envelope = decodeEnvelope(parsed);
  if (Result.isFailure(envelope)) {
    throw unreadable("not a schema 1 runtime receipt");
  }
  const { accepted, pending } = envelope.success;
  return {
    accepted: accepted === null ? null : loadCopy(accepted, unreadable),
    pending: pending === null ? null : loadCopy(pending, unreadable),
  };
}

function bundleVersion(folder: string): string | null {
  let parsed: unknown;
  try {
    parsed = parsePythonJson(
      fs.readFileSync(path.join(folder, "runtime.json")),
    );
  } catch {
    return null;
  }
  const decoded = decodeRuntimeJson(parsed);
  return Result.isSuccess(decoded) ? decoded.success.bundleVersion : null;
}

// The first link on the way to the bundle or its work folder. Codex resolves a linked bundle and then
// refuses its catalog, and the work folder must stay on the bundle's filesystem.
function linked(paths: BundlePaths): string | undefined {
  return [paths.cache, paths.runtimes, paths.bundle, paths.work].find(
    (candidate) => probe(candidate, false)?.isSymbolicLink() === true,
  );
}

// A bundle whose runtime.json names no version this device recorded or the pin names is unverified without
// hashing 1.7 GB. Otherwise the folder is surveyed, rehashing only files whose stamps moved.
function bundleState(
  pin: RuntimePin,
  roots: DeviceRoots,
  paths: BundlePaths,
  receipt: Receipt,
): State {
  const link = linked(paths);
  if (link !== undefined) {
    return State.Unverified({
      version: null,
      reason: `${roots.tokens(link)} is a link`,
    });
  }
  const bundle = probe(paths.bundle, true);
  if (bundle === undefined) {
    return State.Absent();
  }
  if (!bundle.isDirectory()) {
    return State.Unverified({ version: null, reason: "not a folder" });
  }
  const found = bundleVersion(paths.bundle);
  const copies = [receipt.pending, receipt.accepted].filter(
    (copy) => copy !== null,
  );
  if (
    found === null ||
    !(found === pin.version || copies.some((copy) => copy.version === found))
  ) {
    return State.Unverified({
      version: found,
      reason:
        receipt.accepted !== null
          ? `edited: runtime.json names ${found || "no version"}`
          : "not installed by this device",
    });
  }
  const { manifest, stamps } = survey(paths.bundle, known(copies));
  const tree = digest(manifest);
  const version =
    copies.find((copy) => copy.tree === tree)?.version ??
    (tree === pin.tree ? pin.version : null);
  if (version !== null) {
    return State.Verified({ copy: { version, tree, manifest, stamps } });
  }
  if (receipt.accepted === null) {
    return State.Unverified({
      version: found,
      reason: "not installed by this device",
    });
  }
  return State.Unverified({
    version: found,
    reason: `edited: ${changes(receipt.accepted.manifest, manifest)}`,
  });
}

function readBundle(
  pin: RuntimePin,
  roots: DeviceRoots,
  paths: BundlePaths,
  machine: string,
): { readonly receipt: Receipt; readonly state: State } {
  if (machine !== "x86_64") {
    throw new CodexRuntimeError({
      message: `the pinned runtime is built for ${RUNTIME_TARGET}, and this machine is ${machine}`,
    });
  }
  const receipt = readReceipt(roots, paths.record);
  return { receipt, state: bundleState(pin, roots, paths, receipt) };
}

// The failures Python's inspect turns into INCOMPLETE: its own ValueErrors and any OSError, which Node
// raises with an errno code. Anything else is a defect.
function attempt<A>(run: () => A): Effect.Effect<A, CodexRuntimeError> {
  return Effect.suspend(() => {
    try {
      return Effect.succeed(run());
    } catch (error) {
      if (error instanceof CodexRuntimeError) {
        return Effect.fail(error);
      }
      if (errorCode(error) !== "") {
        return Effect.fail(
          new CodexRuntimeError({ message: errorMessage(error) }),
        );
      }
      return Effect.die(error);
    }
  });
}

function difference(
  kind: DifferenceKind,
  expected: FactValue,
  observed: FactValue | null,
  detail = "",
): Difference {
  return {
    kind,
    key: RUNTIME_KEY,
    expected,
    observed,
    entry: null,
    follows: null,
    host: null,
    detail,
    cause: null,
  };
}

// At most one Difference keyed RUNTIME_KEY, expecting the pin's version registered; none when pin is null
// (any platform but Linux) or when install would change nothing and Codex offers the catalog.
//   missing     no bundle.
//   changed     another copy this device installed; one identical to the pin that it has not recorded; an
//               unfinished install; a bundle at the pin that Codex has not registered.
//   local-edit  a link on the way; a folder this device did not install that differs from the pin; a bundle
//               it installed that has since been edited, naming up to five paths.
//   incomplete  an unreadable receipt or folder, or a machine the runtime is not built for.
// The catalog counts as registered when Codex offers any '<plugin>@openai-primary-runtime'.
export const inspectCodexRuntime = Effect.fn("inspectCodexRuntime")(function* (
  pin: RuntimePin | null,
  roots: DeviceRoots,
  offered: ReadonlySet<string>,
  machine: string = os.machine(),
): Effect.fn.Return<ReadonlyArray<Difference>> {
  if (pin === null) {
    return [];
  }
  const expected = FactValue.RuntimeCatalog({
    version: pin.version,
    registered: true,
    problem: "",
  });
  const paths = bundlePaths(roots);
  const read = yield* Effect.result(
    attempt(() => readBundle(pin, roots, paths, machine)),
  );
  if (Result.isFailure(read)) {
    return [
      difference(
        "incomplete",
        expected,
        null,
        `${roots.tokens(paths.bundle)}: ${read.failure.message}`,
      ),
    ];
  }
  const { receipt, state } = read.success;
  const registered = [...offered].some((identity) =>
    identity.endsWith(`@${PRIMARY_RUNTIME}`),
  );
  return State.$match(state, {
    Absent: () => [difference("missing", expected, null)],
    Unverified: ({ version, reason }) => [
      difference(
        "local-edit",
        expected,
        FactValue.RuntimeCatalog({
          version,
          registered,
          problem: `${reason}; move it aside, then pull again`,
        }),
      ),
    ],
    Verified: ({ copy }) => {
      const problem = verifiedProblem(pin, paths, receipt, copy);
      return copy.version === pin.version && registered && problem === ""
        ? []
        : [
            difference(
              "changed",
              expected,
              FactValue.RuntimeCatalog({
                version: copy.version,
                registered,
                problem,
              }),
            ),
          ];
    },
  });
});

function verifiedProblem(
  pin: RuntimePin,
  paths: BundlePaths,
  receipt: Receipt,
  copy: Copy,
): string {
  if (probe(paths.work, true) !== undefined) {
    return "an unfinished install";
  }
  if (copy.tree !== pin.tree) {
    return copy.version !== pin.version
      ? ""
      : `another tree, ${copy.tree.slice(0, 19)}`;
  }
  const recorded =
    receipt.pending === null &&
    receipt.accepted !== null &&
    copiesEqual(receipt.accepted, copy);
  return recorded ? "" : "not recorded by this device";
}
