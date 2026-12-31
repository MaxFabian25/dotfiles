import { dlopen, FFIType } from "bun:ffi";
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { ProcessLock } from "@dotfiles/platform";
import type { ProcessLockError } from "@dotfiles/platform";
import { Data, Effect, Equal, Result, Schema } from "effect";
import { jsonText } from "@dotfiles/platform/json";
import type { Roots } from "./description.ts";
import { readSetup } from "./description-toml.ts";
import type { Difference, DifferenceKind } from "./drift.ts";
import { profileHasCapability } from "./host-profile.ts";
import type { HostProfile } from "./host-profile.ts";
import {
  FactValue,
  GIT_BASE_ARGS,
  PRIMARY_RUNTIME,
  bytesDigest,
  errorCode,
  errorMessage,
  isPlainRecord,
  parseDigest,
} from "./host-state.ts";
import type { DeviceRoots, Digest, FactKey, Unknown } from "./host-state.ts";
import { ConcurrentEditError } from "./installed-image.ts";
import { osErrorText } from "./portable.ts";
import { compareCodePoints } from "./json-io.ts";
import {
  RUNTIME_DEVICES,
  RUNTIME_ORIGIN,
  RUNTIME_PIN_FILE,
  RUNTIME_TARGETS,
  RUNTIME_VERSION_PATTERN,
  readRuntimePins,
  renderRuntimePins,
  runtimeUrlProblem,
} from "./runtime-pin.ts";
import type { RuntimePin, RuntimeTarget } from "./runtime-pin.ts";
import { STEPS, withStep } from "./stop-steps.ts";
import { which } from "./which.ts";

// OpenAI's Codex workspace runtime on Linux and macOS, as codex_runtime.py inspects and installs it. The bundle's
// identity is a manifest of its files and links; the receipt records each file's sha256 and lstat stamp, so
// a survey at the recorded stamps reads no file.
//
// OpenAI's desktop app keeps its own runtime at the same path. It takes the version from its server and replaces any
// other one, older or newer, while Codex's feature workspace_dependencies is on. Set that feature to false where the
// app runs, so that only the pull writes the folder.

export function latestRuntimeUrl(target: RuntimeTarget): string {
  return `${RUNTIME_ORIGIN}latest/${target}/LATEST.json`;
}
const ROOT = "codex-primary-runtime";
const CATALOG = `plugins/${PRIMARY_RUNTIME}`;
const SKIPPED = "__pycache__";
const HASH_CHUNK = 1 << 20;
// The archive's links into the folder its Python was built in, which dangle on every other machine. Python's
// `.` and `$` spelled out: no newline inside, one allowed at the end.
const BUILD_LINK =
  /^\/[^\n]*\/codex-primary-runtime-[^/]+\/python-download\/python\/([^\n]+)\n?$/u;

export const RUNTIME_KEY: FactKey = {
  host: "codex",
  surface: "marketplace",
  subject: PRIMARY_RUNTIME,
};

/** A failed read, download or check of the runtime, with the text Python's ValueError, RuntimeError or
 * OSError gives, which sync prints after "Sync stopped: ". */
export class CodexRuntimeError extends Schema.TaggedError<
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
  readonly Verified: { readonly copy: Copy; readonly writable: boolean };
  readonly Unverified: {
    readonly version: string | null;
    readonly reason: string;
    /** What has to go before a pull can install the runtime. */
    readonly place: string;
  };
}>;
const State = Data.taggedEnum<State>();

// Every path derives from the device's home, never from a receipt. The work folder sits beside the bundle,
// on the same file system, so the swap is two renames.
interface BundlePaths {
  readonly cache: string;
  readonly runtimes: string;
  readonly bundle: string;
  readonly work: string;
  readonly staged: string;
  readonly displaced: string;
  readonly record: string;
  readonly lock: string;
}

function bundlePaths(roots: DeviceRoots): BundlePaths {
  const cache = path.join(roots.home, ".cache");
  const runtimes = path.join(cache, "codex-runtimes");
  const work = path.join(runtimes, `.${ROOT}.dotfiles`);
  const state = path.join(roots.home, ".local/state/dotfiles");
  return {
    cache,
    runtimes,
    bundle: path.join(runtimes, ROOT),
    work,
    staged: path.join(work, "staged"),
    displaced: path.join(work, "displaced"),
    record: path.join(state, "codex-runtime.json"),
    lock: path.join(state, "codex-runtime.lock"),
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
const decodePythonJson = Schema.decodeSync(
  Schema.fromJsonString(Schema.Unknown, {
    reviver: (
      _key: string,
      value: unknown,
      context?: { readonly source?: string },
    ) =>
      typeof value === "number" &&
      context?.source !== undefined &&
      INTEGER.test(context.source)
        ? BigInt(context.source)
        : value,
  }),
  { onExcessProperty: "error" },
);

// JSON as Python's json.loads reads it: integers keep every digit, and a UTF-8 BOM is dropped.
function parsePythonJson(data: Uint8Array): unknown {
  return decodePythonJson(
    new TextDecoder("utf-8", { fatal: true }).decode(data),
  );
}

// JSON text as Python's json.dumps with ensure_ascii writes it: DEL and every non-ASCII UTF-16 unit as \uXXXX.
function asciiJson(json: string): string {
  return json.replace(/[^\0-~]/gu, (character) =>
    [...Array(character.length).keys()]
      .map(
        (index) =>
          `\\u${character.charCodeAt(index).toString(16).padStart(4, "0")}`,
      )
      .join(""),
  );
}

// sha256 over Python's json.dumps(rows, separators=(',', ':')).
function digest(manifest: Manifest): Digest {
  const rows = [...manifest.entries()]
    .sort(([a], [b]) => compareCodePoints(a, b))
    .map(([relative, entry]) =>
      jsonText(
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
  return bytesDigest(asciiJson(`[${rows.join(",")}]`));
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

const WRITE_BITS = 0o222;

// Take write permission from everything below root, so that a session that follows a link into the runtime can't
// change it by mistake. Two things stay writable. Root itself does, because moving a folder to another parent
// writes to it. Each __pycache__ does too, and one is made beside every module, because Python compiles its
// packages again on every start when it can't keep the result. Returns whether any permission changed; a rerun
// changes none.
const protect = (root: string) =>
  Effect.try({
    try: () => {
      let changed = false;
      const close = (target: string, info: fs.Stats) => {
        if ((info.mode & WRITE_BITS) !== 0) {
          fs.chmodSync(target, info.mode & 0o777 & ~WRITE_BITS);
          changed = true;
        }
      };
      const folders = [root];
      for (
        let folder = folders.pop();
        folder !== undefined;
        folder = folders.pop()
      ) {
        const names = fs.readdirSync(folder);
        const info = fs.lstatSync(folder);
        if (
          !names.includes(SKIPPED) &&
          names.some((name) => name.endsWith(".py"))
        ) {
          // A folder that is closed already gets its write permission back for this one step. Python may make the
          // same folder at this moment, and `recursive` accepts that.
          fs.chmodSync(folder, (info.mode & 0o777) | 0o200);
          fs.mkdirSync(path.join(folder, SKIPPED), { recursive: true });
          fs.chmodSync(folder, info.mode & 0o777);
        }
        for (const name of names) {
          if (name === SKIPPED) {
            continue;
          }
          const full = path.join(folder, name);
          const child = fs.lstatSync(full);
          if (child.isDirectory()) {
            folders.push(full);
          } else if (child.isFile()) {
            close(full, child);
          }
        }
        if (folder !== root) {
          close(folder, info);
        }
      }
      return changed;
    },
    catch: (error) => new CodexRuntimeError({ message: osErrorText(error) }),
  });

// Walk root with lstat. A file whose path and stamp are known takes the sha256 recorded there unread;
// any other file is hashed. `writable` says whether anything that protect closes is open.
function survey(
  root: string,
  shas: ReadonlyMap<string, string>,
): {
  readonly manifest: Manifest;
  readonly stamps: ReadonlyMap<string, Stamp>;
  readonly writable: boolean;
} {
  const manifest = new Map<string, Entry>();
  const stamps = new Map<string, Stamp>();
  let writable = false;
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
      writable ||=
        // Windows has no such permission on a folder, and no pull installs the runtime there.
        process.platform !== "win32" &&
        !info.isSymbolicLink() &&
        (Number(info.mode) & WRITE_BITS) !== 0;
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
  return { manifest, stamps, writable };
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

const REPR_ESCAPES: Readonly<Record<string, string>> = {
  "\\": "\\\\",
  "\t": "\\t",
  "\n": "\\n",
  "\r": "\\r",
};

// Python's repr of a str, for messages that quote a path or a value from the receipt: double quotes when only
// they spare an escape, and control characters as \xNN. Other characters Python counts unprintable stay raw.
function pythonRepr(text: string): string {
  const quote = text.includes("'") && !text.includes('"') ? '"' : "'";
  const escape = (character: string): string => {
    const named = REPR_ESCAPES[character];
    if (named !== undefined) {
      return named;
    }
    if (character === quote) {
      return `\\${character}`;
    }
    if (character === "'" || character === '"') {
      return character;
    }
    return `\\x${character.charCodeAt(0).toString(16).padStart(2, "0")}`;
  };
  // oxlint-disable-next-line eslint/no-control-regex -- repr escapes the C0 and C1 control characters.
  return `${quote}${text.replace(/[\\\0-\x1f\x7f-\x9f'"]/gu, escape)}${quote}`;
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
  fullAudit = false,
): State {
  const link = linked(paths);
  if (link !== undefined) {
    return State.Unverified({
      version: null,
      reason: `${roots.tokens(link)} is a link`,
      place: link,
    });
  }
  const place = paths.bundle;
  const bundle = probe(paths.bundle, true);
  if (bundle === undefined) {
    return State.Absent();
  }
  if (!bundle.isDirectory()) {
    return State.Unverified({ version: null, reason: "not a folder", place });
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
      place,
    });
  }
  const { manifest, stamps, writable } = survey(
    paths.bundle,
    fullAudit ? new Map() : known(copies),
  );
  const tree = digest(manifest);
  const version =
    copies.find((copy) => copy.tree === tree)?.version ??
    (tree === pin.tree ? pin.version : null);
  if (version !== null) {
    return State.Verified({
      copy: { version, tree, manifest, stamps },
      writable,
    });
  }
  if (receipt.accepted === null) {
    return State.Unverified({
      version: found,
      reason: "not installed by this device",
      place,
    });
  }
  return State.Unverified({
    version: found,
    reason: `edited: ${changes(receipt.accepted.manifest, manifest)}`,
    place,
  });
}

function readBundle(
  pin: RuntimePin,
  roots: DeviceRoots,
  paths: BundlePaths,
  machine: string,
  fullAudit: boolean,
): { readonly receipt: Receipt; readonly state: State } {
  if (machine !== RUNTIME_DEVICES[pin.target].machine) {
    throw new CodexRuntimeError({
      message: `the pinned runtime is built for ${pin.target}, and this machine is ${machine}`,
    });
  }
  const receipt = readReceipt(roots, paths.record);
  return {
    receipt,
    state: bundleState(pin, roots, paths, receipt, fullAudit),
  };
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
  cause: Unknown | null = null,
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
    cause,
  };
}

// At most one Difference keyed RUNTIME_KEY, expecting the pin's version registered; none when pin is null
// (a device that no pinned target runs on) or when install would change nothing and Codex offers the catalog.
//   missing     no bundle.
//   changed     another copy this device installed; one identical to the pin that it has not recorded; an
//               unfinished install; one that a session can write to; a bundle at the pin that Codex has not
//               registered.
//   local-edit  a link on the way; a folder this device did not install that differs from the pin; a bundle
//               it installed that has since been edited, naming up to five paths.
//   incomplete  an unreadable receipt or folder, a machine the runtime is not built for, or an unscoped
//               plugin listing failure when the verified bundle appears unregistered.
// The catalog counts as registered when Codex offers any '<plugin>@openai-primary-runtime'.
export const inspectCodexRuntime = Effect.fn("inspectCodexRuntime")(function* (
  pin: RuntimePin | null,
  roots: DeviceRoots,
  offered: ReadonlySet<string>,
  machine: string = os.machine(),
  unknown: ReadonlyArray<Unknown> = [],
  profile?: HostProfile,
  fullAudit: boolean = false,
): Effect.fn.Return<ReadonlyArray<Difference>> {
  if (pin === null) {
    return [];
  }
  if (
    profile !== undefined &&
    (!profileHasCapability(profile, "codex-runtime") ||
      machine !== RUNTIME_DEVICES[pin.target].machine)
  ) {
    return [];
  }
  const expected = FactValue.RuntimeCatalog({
    version: pin.version,
    registered: true,
    problem: "",
  });
  const paths = bundlePaths(roots);
  const read = yield* Effect.result(
    attempt(() => readBundle(pin, roots, paths, machine, fullAudit)),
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
  const unlisted = unknown.find(
    (u) => u.surfaces.has("plugin") && u.subjects === null,
  );
  const unread = (cause: Unknown) => [
    difference(
      "incomplete",
      expected,
      null,
      `${cause.source}: ${cause.reason}`,
      cause,
    ),
  ];
  return State.$match(state, {
    // A Codex that can't load its workspace's policy also refuses the marketplace of a new runtime.
    Absent: () =>
      unlisted?.online === true
        ? unread(unlisted)
        : [difference("missing", expected, null)],
    Unverified: ({ version, reason, place }) => [
      difference(
        "local-edit",
        expected,
        FactValue.RuntimeCatalog({
          version,
          registered,
          problem: withStep(reason, STEPS.moveAside(place)),
        }),
      ),
    ],
    Verified: ({ copy, writable }) => {
      const problem = verifiedProblem(pin, paths, receipt, copy, writable);
      const inPlace = copy.version === pin.version && problem === "";
      if (inPlace && registered) {
        return [];
      }
      if (unlisted !== undefined && (inPlace || unlisted.online)) {
        return unread(unlisted);
      }
      return [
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
  writable: boolean,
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
  if (!recorded) {
    return "not recorded by this device";
  }
  return writable ? "not write-protected" : "";
}

// ---------------------------------------------------------------------------------------------------------------------
// Install: download, check, unpack and swap in the pin's tree, as codex_runtime.install does.

/** The archive's bytes in order, as Python's Fetch yields them; the default downloads the URL. */
export type CodexRuntimeFetch = (
  url: string,
  signal?: AbortSignal,
) => AsyncIterable<Uint8Array> | Iterable<Uint8Array>;

export interface InstallCodexRuntimeOptions {
  readonly fetch?: CodexRuntimeFetch | undefined;
  /** One progress line; the default writes it to stderr, as Python's _say does. */
  readonly say?: ((line: string) => void) | undefined;
}

export type InstallCodexRuntimeError =
  CodexRuntimeError | ConcurrentEditError | ProcessLockError;

type InstallFailure = CodexRuntimeError | ConcurrentEditError;

function sameCopy(a: Copy | null, b: Copy | null): boolean {
  return a === null || b === null ? a === b : copiesEqual(a, b);
}

function sameReceipt(a: Receipt, b: Receipt): boolean {
  return sameCopy(a.accepted, b.accepted) && sameCopy(a.pending, b.pending);
}

function sameState(a: State, b: State): boolean {
  if (State.$is("Verified")(a) && State.$is("Verified")(b)) {
    return copiesEqual(a.copy, b.copy);
  }
  if (State.$is("Unverified")(a) && State.$is("Unverified")(b)) {
    return a.version === b.version && a.reason === b.reason;
  }
  return a._tag === b._tag;
}

// _Copy.dump in json.dumps' compact form: the manifest's own order, files and then links.
function dumpCopy(copy: Copy): string {
  const files: Array<string> = [];
  const links: Array<string> = [];
  for (const [relative, entry] of copy.manifest) {
    const key = jsonText(relative);
    if (Entry.$is("Link")(entry)) {
      links.push(`${key}:${jsonText(entry.target)}`);
      continue;
    }
    const stamp = copy.stamps.get(relative);
    if (stamp === undefined) {
      throw new Error(`${relative} has no stamp`);
    }
    files.push(
      `${key}:[${jsonText(entry.sha256)},${String(entry.executable)},${stamp.size},${stamp.mtimeNs},${stamp.inode},${stamp.ctimeNs}]`,
    );
  }
  return `{"version":${jsonText(copy.version)},"tree":${jsonText(copy.tree)},"files":{${files.join(",")}},"links":{${links.join(",")}}}`;
}

const TEMPORARY_LETTERS = "abcdefghijklmnopqrstuvwxyz0123456789_";

// _Bundle.save: the receipt's bytes as Python writes them, through a synced owner-only file renamed over the
// record.
function saveReceipt(paths: BundlePaths, receipt: Receipt): void {
  const folder = path.dirname(paths.record);
  fs.mkdirSync(folder, { recursive: true });
  const copy = (value: Copy | null) =>
    value === null ? "null" : dumpCopy(value);
  const data = asciiJson(
    `{"schema":1,"accepted":${copy(receipt.accepted)},"pending":${copy(receipt.pending)}}`,
  );
  const suffix = Array.from(
    crypto.randomBytes(8),
    (byte) => TEMPORARY_LETTERS[byte % TEMPORARY_LETTERS.length],
  ).join("");
  const temporary = path.join(folder, `.codex-runtime-${suffix}`);
  const handle = fs.openSync(temporary, "wx", 0o600);
  try {
    writeAll(handle, Buffer.from(data));
    fs.fsyncSync(handle);
  } finally {
    fs.closeSync(handle);
  }
  try {
    fs.chmodSync(temporary, 0o600);
    fs.renameSync(temporary, paths.record);
  } finally {
    fs.rmSync(temporary, { force: true });
  }
}

function writeAll(handle: number, bytes: Uint8Array): void {
  for (let offset = 0; offset < bytes.length;) {
    offset += fs.writeSync(handle, bytes, offset);
  }
}

// _delete: protect closes the folders of an installed tree, so every folder is made writable first.
function deleteTree(tree: string): void {
  const root = probe(tree, false);
  if (root === undefined) {
    return;
  }
  if (root.isSymbolicLink()) {
    throw new CodexRuntimeError({
      message: `${tree} is a symbolic link; refusing to remove an unrecognised entry`,
    });
  }
  if (!root.isDirectory()) {
    fs.unlinkSync(tree);
    return;
  }
  const folders = [tree];
  for (
    let folder = folders.pop();
    folder !== undefined;
    folder = folders.pop()
  ) {
    fs.chmodSync(folder, 0o700);
    for (const name of fs.readdirSync(folder)) {
      const child = path.join(folder, name);
      const childStat = fs.lstatSync(child);
      if (!childStat.isSymbolicLink() && childStat.isDirectory()) {
        folders.push(child);
      }
    }
  }
  fs.rmSync(tree, { recursive: true });
}

let libc: { readonly symbols: { readonly sync: () => void } } | null = null;

// os.sync: the renames must not reach the disk before the files they move; `wsl --shutdown` is a power cut
// for WSL.
function syncDisks(): void {
  libc ??= dlopen(
    process.platform === "darwin" ? "/usr/lib/libSystem.B.dylib" : "libc.so.6",
    { sync: { args: [], returns: FFIType.void } },
  );
  libc.symbols.sync();
}

// f'{size / 1e6:.1f} MB'. toFixed rounds an exact tie up where Python's format rounds it to even, and of a whole
// number of bytes the only tie at one decimal that differs is n.25.
function megabytes(size: bigint): string {
  const millions = Number(size) / 1e6;
  const tie = size % 1_000_000n === 250_000n;
  return `${(tie ? millions - 0.05 : millions).toFixed(1)} MB`;
}

const DOWNLOAD_IDLE_MS = 60_000;

// _download. The host answers 403 to a client's default User-Agent. Like urllib's timeout, the limit is on
// each wait for bytes, not on the whole download.
async function* download(
  url: string,
  signal?: AbortSignal,
): AsyncGenerator<Uint8Array> {
  const controller = new AbortController();
  const onAbort = () => controller.abort();
  if (signal !== undefined) {
    if (signal.aborted) {
      throw new Interrupted();
    }
    signal.addEventListener("abort", onAbort, { once: true });
  }
  let timer = setTimeout(() => controller.abort(), DOWNLOAD_IDLE_MS);
  try {
    const response = await globalThis
      .fetch(url, {
        headers: { "User-Agent": "dotfiles-codex-runtime" },
        signal: controller.signal,
      })
      .catch((error: unknown) => {
        if (signal?.aborted) {
          throw new Interrupted();
        }
        throw new CodexRuntimeError({
          message: `<urlopen error ${errorMessage(error)}>`,
        });
      });
    if (!response.ok) {
      throw new CodexRuntimeError({
        message: `HTTP Error ${String(response.status)}: ${response.statusText}`,
      });
    }
    if (response.body === null) {
      return;
    }
    const reader = response.body.getReader();
    try {
      for (;;) {
        const next = await reader.read().catch((error: unknown) => {
          if (signal?.aborted) {
            throw new Interrupted();
          }
          throw new CodexRuntimeError({
            message: `${url}: ${errorMessage(error)}`,
          });
        });
        if (next.done) {
          return;
        }
        clearTimeout(timer);
        timer = setTimeout(() => controller.abort(), DOWNLOAD_IDLE_MS);
        yield next.value;
      }
    } finally {
      void reader.cancel().catch(() => {});
    }
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", onAbort);
  }
}

function sayToStderr(line: string): void {
  process.stderr.write(`${line}\n`);
}

function sayToStdout(line: string): void {
  process.stdout.write(`${line}\n`);
}

class Interrupted extends Schema.TaggedError<
  Interrupted,
  { readonly brand: unique symbol }
>()("Interrupted", {}) {}

function checkSignal(signal: AbortSignal): void {
  if (signal.aborted) {
    throw new Interrupted();
  }
}

function raceAbort<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  checkSignal(signal);
  const deferred = Promise.withResolvers<T>();
  const onAbort = () => deferred.reject(new Interrupted());
  signal.addEventListener("abort", onAbort, { once: true });
  void promise.then(
    (value) => {
      signal.removeEventListener("abort", onAbort);
      deferred.resolve(value);
    },
    (error: unknown) => {
      signal.removeEventListener("abort", onAbort);
      deferred.reject(error);
    },
  );
  return deferred.promise;
}

// _fetch: download url to the new file, reading no more than size bytes; an error unless it has exactly that
// size and digest.
async function fetchArchive(
  fetch: CodexRuntimeFetch,
  pin: Pick<RuntimePin, "url" | "archive" | "archiveBytes">,
  file: string,
  signal: AbortSignal,
): Promise<void> {
  const hasher = new Bun.CryptoHasher("sha256");
  let total = 0;
  const handle = fs.openSync(file, "wx");
  let asyncIterator: AsyncIterator<Uint8Array> | null = null;
  try {
    const source = fetch(pin.url, signal);
    asyncIterator =
      Symbol.asyncIterator in source ? source[Symbol.asyncIterator]() : null;
    if (asyncIterator !== null) {
      for (;;) {
        const next = await raceAbort(asyncIterator.next(), signal);
        if (next.done) {
          break;
        }
        checkSignal(signal);
        total += next.value.length;
        if (total > pin.archiveBytes) {
          break;
        }
        hasher.update(next.value);
        writeAll(handle, next.value);
      }
    } else if (Symbol.iterator in source) {
      for (const chunk of source) {
        checkSignal(signal);
        total += chunk.length;
        if (total > pin.archiveBytes) {
          break;
        }
        hasher.update(chunk);
        writeAll(handle, chunk);
      }
    }
  } finally {
    fs.closeSync(handle);
    if (asyncIterator !== null) {
      void asyncIterator.return?.().catch(() => {});
    }
  }
  if (
    total !== pin.archiveBytes ||
    `sha256:${hasher.digest("hex")}` !== pin.archive
  ) {
    throw new CodexRuntimeError({
      message: `${pin.url} does not match its pinned size and sha256`,
    });
  }
}

// Restore a verified displaced copy back to paths.bundle if a previous swap crashed between its two renames.
function restoreDisplaced(paths: BundlePaths, receipt: Receipt): State | null {
  const accepted = receipt.accepted;
  if (
    accepted === null ||
    probe(paths.displaced, true)?.isDirectory() !== true ||
    probe(paths.displaced, false)?.isSymbolicLink() === true
  ) {
    return null;
  }
  const { manifest, stamps, writable } = survey(
    paths.displaced,
    known([accepted]),
  );
  if (digest(manifest) !== accepted.tree) {
    return null;
  }
  fs.renameSync(paths.displaced, paths.bundle);
  return State.Verified({
    copy: { version: accepted.version, tree: accepted.tree, manifest, stamps },
    writable,
  });
}

// Close a runtime that is installed already, such as one from a release that left it open. A new mode moves a
// file's stamp, so the files are hashed again and the receipt gets their new stamps.
const protectInstalled = Effect.fnUntraced(function* (
  paths: BundlePaths,
  current: Copy,
): Effect.fn.Return<Copy, InstallFailure> {
  if (!(yield* protect(paths.bundle))) {
    return current;
  }
  const { manifest, stamps } = yield* guarded(() =>
    survey(paths.bundle, new Map()),
  );
  if (digest(manifest) !== current.tree) {
    return yield* new ConcurrentEditError({
      problem: `${paths.bundle}: changed during the install`,
      step: STEPS.pullAgain(),
    });
  }
  return { ...current, manifest, stamps };
});

function removeEmptyDir(dir: string): void {
  if (
    probe(dir, true)?.isDirectory() === true &&
    fs.readdirSync(dir).length === 0
  ) {
    fs.rmdirSync(dir);
  }
}

// _reuse: the copy an interrupted install left unpacked and verified for this pin, when the work folder still
// holds it unchanged.
const reuse = Effect.fnUntraced(function* (
  paths: BundlePaths,
  pin: RuntimePin,
  receipt: Receipt,
): Effect.fn.Return<Copy | null, InstallFailure> {
  const pending = receipt.pending;
  if (pending === null || pending.tree !== pin.tree) {
    return null;
  }
  const unpacked = yield* guarded(
    () => probe(paths.staged, false)?.isDirectory() === true,
  );
  if (!unpacked) {
    return null;
  }
  // An older release may have left it open.
  yield* protect(paths.staged);
  const { manifest, stamps } = yield* guarded(() =>
    survey(paths.staged, known([pending])),
  );
  return digest(manifest) === pin.tree
    ? { version: pin.version, tree: pin.tree, manifest, stamps }
    : null;
});

// _prepare: download, check and unpack the pin's archive into the work folder's staged tree, which checkStaged then
// surveys. A failed or interrupted attempt removes its own archive and staged output without discarding any
// displaced copy.
async function prepare(
  paths: BundlePaths,
  pin: RuntimePin,
  fetch: CodexRuntimeFetch,
  say: (line: string) => void,
  signal: AbortSignal,
): Promise<void> {
  const archive = path.join(paths.work, "archive.tar.xz");
  fs.rmSync(archive, { force: true });
  fs.mkdirSync(paths.runtimes, { recursive: true });
  const needed =
    BigInt(pin.archiveBytes) + (BigInt(pin.treeBytes) * 125n) / 100n;
  const space = fs.statfsSync(paths.runtimes, { bigint: true });
  const free = space.bavail * space.bsize;
  if (free < needed) {
    throw new CodexRuntimeError({
      message: `${paths.runtimes} has ${megabytes(free)} free, and installing runtime ${pin.version} needs ${megabytes(needed)}`,
    });
  }
  fs.mkdirSync(paths.work, { recursive: true });
  const refuseLinkedStage = () => {
    if (probe(paths.staged, false)?.isSymbolicLink() === true) {
      throw new CodexRuntimeError({
        message: `${paths.staged} is a symbolic link; refusing to overwrite an unrecognised staging entry`,
      });
    }
  };
  refuseLinkedStage();
  let touchedStaged = false;
  try {
    say(
      `Codex runtime ${pin.version}: downloading ${megabytes(BigInt(pin.archiveBytes))}`,
    );
    await fetchArchive(fetch, pin, archive, signal).catch((error: unknown) => {
      if (!(error instanceof CodexRuntimeError)) throw error;
      const { message } = error;
      throw new CodexRuntimeError({
        message: withStep(
          message.includes(pin.url) ? message : `${pin.url}: ${message}`,
          STEPS.reachAddress(),
        ),
      });
    });
    refuseLinkedStage();
    touchedStaged = true;
    deleteTree(paths.staged);
    await extract(archive, paths.staged, signal);
    fs.unlinkSync(archive);
  } catch (error) {
    fs.rmSync(archive, { force: true });
    if (touchedStaged) {
      deleteTree(paths.staged);
    }
    removeEmptyDir(paths.work);
    throw error;
  }
}

// Close the tree that prepare unpacked, and survey it. When it isn't the pin's, it is removed.
const checkStaged = Effect.fnUntraced(
  function* (
    paths: BundlePaths,
    pin: RuntimePin,
  ): Effect.fn.Return<Copy, InstallFailure> {
    // Before the survey, because a new mode moves a file's stamp.
    yield* protect(paths.staged);
    const { manifest, stamps, version } = yield* guarded(() => ({
      ...survey(paths.staged, new Map()),
      version: bundleVersion(paths.staged),
    }));
    if (digest(manifest) !== pin.tree || version !== pin.version) {
      return yield* new CodexRuntimeError({
        message: withStep(
          `${pin.url} unpacks to another tree than the pin names`,
          STEPS.newerRelease(),
        ),
      });
    }
    return { version: pin.version, tree: pin.tree, manifest, stamps };
  },
  (check, paths) =>
    check.pipe(
      Effect.onError(() =>
        Effect.ignore(
          guarded(() => {
            deleteTree(paths.staged);
            removeEmptyDir(paths.work);
          }),
        ),
      ),
    ),
);

// The failures Python's install raises as RuntimeError, ValueError or OSError, with str(error)'s text. Anything
// else is a defect.
function installFailure(error: unknown): Effect.Effect<never, InstallFailure> {
  if (
    error instanceof CodexRuntimeError ||
    error instanceof ConcurrentEditError
  ) {
    return Effect.fail(error);
  }
  if (errorCode(error) !== "") {
    return Effect.fail(new CodexRuntimeError({ message: osErrorText(error) }));
  }
  return Effect.die(error);
}

function guarded<A>(run: () => A): Effect.Effect<A, InstallFailure> {
  return Effect.suspend(() => {
    try {
      return Effect.succeed(run());
    } catch (error) {
      return installFailure(error);
    }
  });
}

function guardedAsync<A>(
  run: (signal: AbortSignal) => Promise<A>,
): Effect.Effect<A, InstallFailure> {
  return Effect.callback<A, InstallFailure>((resume) => {
    const controller = new AbortController();
    const settled = run(controller.signal).then(
      (value) => {
        resume(Effect.succeed(value));
      },
      (error: unknown) => {
        if (error instanceof Interrupted) {
          return;
        }
        resume(installFailure(error));
      },
    );
    return Effect.promise(async () => {
      controller.abort();
      await settled;
    });
  });
}

/** Make the bundle hold exactly the pin's tree and return the catalog folder Codex must register, as
 * codex_runtime.install does, holding the same lock file.
 *
 * Idempotent: a rerun at the pin only re-reads stats, and a rerun after a crash, by either engine, finishes from
 * what the receipt and the disk hold. ConcurrentEditError for anything inspect calls a local edit,
 * CodexRuntimeError for a failed download, check or file operation, and either way the bundle is untouched.
 * It refuses a pin for another target than this computer's. */
export const installCodexRuntime = Effect.fn("installCodexRuntime")(function* (
  pin: RuntimePin,
  roots: DeviceRoots,
  options: InstallCodexRuntimeOptions = {},
): Effect.fn.Return<string, InstallCodexRuntimeError, ProcessLock> {
  const device = RUNTIME_DEVICES[pin.target];
  if (process.platform !== device.os || os.machine() !== device.machine) {
    return yield* new CodexRuntimeError({
      message: `the pinned Codex runtime is built for ${pin.target}, and this is ${process.platform} on ${os.machine()}`,
    });
  }
  const fetch = options.fetch ?? download;
  const say = options.say ?? sayToStderr;
  const paths = bundlePaths(roots);
  const catalog = path.join(paths.bundle, CATALOG);
  const lock = yield* ProcessLock;
  return yield* lock.withLock(
    paths.lock,
    Effect.gen(function* () {
      const receipt = yield* guarded(() => readReceipt(roots, paths.record));
      let state = yield* guarded(() => bundleState(pin, roots, paths, receipt));
      if (State.$is("Unverified")(state)) {
        return yield* new ConcurrentEditError({
          problem: `${paths.bundle}: ${state.reason}`,
          step: STEPS.moveAside(state.place),
        });
      }
      if (State.$is("Absent")(state)) {
        const restored = yield* guarded(() => restoreDisplaced(paths, receipt));
        if (restored !== null) {
          state = restored;
        }
      }
      const current = State.$is("Verified")(state) ? state.copy : null;
      if (current !== null && current.tree === pin.tree) {
        const adopted: Receipt = {
          accepted: yield* protectInstalled(paths, current),
          pending: null,
        };
        yield* guarded(() => {
          if (!sameReceipt(receipt, adopted)) {
            saveReceipt(paths, adopted);
          }
          deleteTree(paths.work);
        });
        return catalog;
      }
      const reused = yield* reuse(paths, pin, receipt);
      if (reused === null && which("xz") === null) {
        return yield* new CodexRuntimeError({
          message: withStep(
            "xz, which unpacks the runtime, is not on PATH; on a Mac, Homebrew installs it",
            STEPS.fixNamed(),
          ),
        });
      }
      const staged =
        reused ??
        (yield* guardedAsync((signal) =>
          prepare(paths, pin, fetch, say, signal),
        ).pipe(Effect.andThen(checkStaged(paths, pin))));
      const swapping: Receipt = { accepted: current, pending: staged };
      const again = yield* guarded(() => {
        syncDisks();
        saveReceipt(paths, swapping);
        return bundleState(pin, roots, paths, swapping);
      });
      if (!sameState(again, state)) {
        return yield* new ConcurrentEditError({
          problem: `${paths.bundle}: changed during the install`,
          step: STEPS.pullAgain(),
        });
      }
      yield* guarded(() => {
        deleteTree(paths.displaced);
        if (current !== null) {
          fs.renameSync(paths.bundle, paths.displaced);
        }
        fs.renameSync(paths.staged, paths.bundle);
        saveReceipt(paths, { accepted: staged, pending: null });
        deleteTree(paths.work);
      });
      say(
        `Codex runtime ${pin.version}: verified and installed at ${roots.tokens(paths.bundle)}`,
      );
      return catalog;
    }),
  );
});

// ---------------------------------------------------------------------------------------------------------------------
// Verify and review: re-hash the bundle on disk, or compare and refresh setup/codex-runtime.toml from LATEST.json.

export interface VerifyCodexRuntimeOptions {
  /** One output line; the default writes it to stdout, as Python's print does. */
  readonly say?: ((line: string) => void) | undefined;
}

/** Re-hash the whole bundle, ignoring the recorded stamps: 0 when it is the pin's tree, 2 otherwise, naming up to
 * 20 paths that differ from this device's recorded copy of the pin. */
export const verifyCodexRuntime = Effect.fn("verifyCodexRuntime")(function* (
  pin: RuntimePin,
  roots: DeviceRoots,
  options: VerifyCodexRuntimeOptions = {},
): Effect.fn.Return<0 | 2, CodexRuntimeError> {
  const say = options.say ?? sayToStdout;
  const paths = bundlePaths(roots);
  return yield* attempt((): 0 | 2 => {
    const where = roots.tokens(paths.bundle);
    const link = linked(paths);
    if (
      link !== undefined ||
      probe(paths.bundle, true)?.isDirectory() !== true
    ) {
      say(
        `${ROOT} at ${where}: ${link === undefined ? "absent" : `${roots.tokens(link)} is a link`}`,
      );
      return 2;
    }
    const { manifest } = survey(paths.bundle, new Map());
    let files = 0;
    for (const entry of manifest.values()) {
      if (Entry.$is("File")(entry)) {
        files += 1;
      }
    }
    if (digest(manifest) === pin.tree) {
      say(
        `${ROOT} ${pin.version} at ${where}: matches the pin (${files} files, ${manifest.size - files} links)`,
      );
      return 0;
    }
    const accepted = readReceipt(roots, paths.record).accepted;
    if (accepted === null || accepted.tree !== pin.tree) {
      say(
        `${ROOT} at ${where}: differs from the pin ${pin.version}, and this device has no record of its files`,
      );
      return 2;
    }
    const allPaths = new Set([...manifest.keys(), ...accepted.manifest.keys()]);
    const differing = [...allPaths]
      .filter(
        (relative) =>
          !Equal.equals(
            manifest.get(relative),
            accepted.manifest.get(relative),
          ),
      )
      .sort(compareCodePoints);
    say(
      `${ROOT} at ${where}: ${differing.length} paths differ from the pin ${pin.version}`,
    );
    for (const relative of differing.slice(0, 20)) {
      say(`  ${relative}`);
    }
    return 2;
  });
});

interface UpstreamRuntime {
  readonly target: RuntimeTarget;
  readonly version: string;
  readonly url: string;
  readonly archive: Digest;
  readonly archiveBytes: number;
}

function pythonStr(value: unknown): string {
  if (value === null || value === undefined) {
    return "None";
  }
  if (typeof value === "string") {
    return value;
  }
  if (typeof value === "boolean") {
    return value ? "True" : "False";
  }
  if (typeof value === "bigint" || typeof value === "number") {
    return String(value);
  }
  return JSON.stringify(value);
}

function pythonValueRepr(value: unknown): string {
  if (typeof value === "string") {
    return pythonRepr(value);
  }
  return pythonStr(value);
}

function parseUpstream(
  target: RuntimeTarget,
  data: Uint8Array,
): UpstreamRuntime {
  const expected: ReadonlyArray<readonly [string, string]> = [
    ["format", "tar.xz"],
    ["runtimeRootDirectoryName", ROOT],
    ["targetPlatform", RUNTIME_DEVICES[target].os],
    ["targetArch", RUNTIME_DEVICES[target].arch],
  ];
  let latest: unknown;
  try {
    latest = parsePythonJson(data);
  } catch (error) {
    throw new CodexRuntimeError({ message: errorMessage(error) });
  }
  if (!isPlainRecord(latest)) {
    throw new CodexRuntimeError({ message: "expected a JSON object" });
  }
  const version = latest["bundleVersion"];
  if (typeof version !== "string" || !RUNTIME_VERSION_PATTERN.test(version)) {
    throw new CodexRuntimeError({
      message: `bundleVersion is not a bundle version: ${pythonValueRepr(version)}`,
    });
  }
  for (const [key, expectedValue] of expected) {
    if (latest[key] !== expectedValue) {
      throw new CodexRuntimeError({
        message: `${key} is ${pythonValueRepr(latest[key])}, not ${pythonRepr(expectedValue)}`,
      });
    }
  }
  const url = latest["archiveUrl"];
  const size = latest["archiveSizeBytes"];
  if (typeof url !== "string") {
    throw new CodexRuntimeError({
      message: `archiveUrl is not a string: ${pythonValueRepr(url)}`,
    });
  }
  const problem = runtimeUrlProblem(url, version);
  if (problem !== undefined) {
    throw new CodexRuntimeError({
      message: `archiveUrl ${pythonRepr(url)}: ${problem}`,
    });
  }
  if (
    typeof size !== "bigint" ||
    size <= 0n ||
    size > BigInt(Number.MAX_SAFE_INTEGER)
  ) {
    throw new CodexRuntimeError({
      message: `archiveSizeBytes is not a positive size: ${pythonValueRepr(size)}`,
    });
  }
  const shaText = `sha256:${pythonStr(latest["archiveSha256"])}`;
  const archive = parseDigest(shaText);
  if (archive === undefined) {
    throw new CodexRuntimeError({
      message: `not a sha256 digest: ${pythonRepr(shaText)}`,
    });
  }
  return { target, version, url, archive, archiveBytes: Number(size) };
}

/** Whether git places folder in a linked worktree, such as a release's, rather than in a main checkout like the
 * canonical one every pull runs in. False whenever git cannot say. */
export function isLinkedWorktree(
  folder: string,
  gitCommand: ReadonlyArray<string> = GIT_BASE_ARGS,
): boolean {
  const result = Bun.spawnSync(
    [
      ...gitCommand,
      "-C",
      folder,
      "rev-parse",
      "--path-format=absolute",
      "--git-dir",
      "--git-common-dir",
    ],
    {
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
    },
  );
  if (result.exitCode !== 0) {
    return false;
  }
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(result.stdout);
  } catch {
    throw new CodexRuntimeError({
      message: "git rev-parse output is not UTF-8",
    });
  }
  const lines =
    text.length === 0
      ? []
      : text.replace(/(?:\r\n|\r|\n)$/u, "").split(/\r\n|\r|\n/u);
  if (lines.length < 2) {
    throw new CodexRuntimeError({
      message: `not enough values to unpack (expected 2, got ${lines.length})`,
    });
  }
  if (lines.length > 2) {
    throw new CodexRuntimeError({
      message: "too many values to unpack (expected 2)",
    });
  }
  return path.resolve(lines[0] ?? "") !== path.resolve(lines[1] ?? "");
}

function findWorktreeRoot(folder: string): string | null {
  let current = path.resolve(folder);
  for (;;) {
    if (probe(path.join(current, ".git"), false) !== undefined) {
      return current;
    }
    const parent = path.dirname(current);
    if (parent === current) {
      return null;
    }
    current = parent;
  }
}

// Unpacking the ~1.7 GB runtime archive in os.tmpdir() hits EDQUOT/ENOSPC on Linux hosts where /tmp is a
// small RAM-backed tmpfs with usrquota. Stage beside the linked worktree (on the user's real filesystem),
// falling back to os.tmpdir() only if the worktree's parent is not writable.
function makeReviewStagingDir(publicRoot: string): string {
  const toplevel = findWorktreeRoot(publicRoot);
  if (toplevel !== null) {
    const parent = path.dirname(toplevel);
    try {
      return fs.mkdtempSync(path.join(parent, ".codex-runtime-review-"));
    } catch (error) {
      const code = errorCode(error);
      if (code !== "EACCES" && code !== "EPERM" && code !== "EROFS") {
        throw error;
      }
    }
  }
  return fs.mkdtempSync(path.join(os.tmpdir(), "codex-runtime-review-"));
}

function inspectExtractedContents(
  tree: string,
  { target, version }: UpstreamRuntime,
): {
  readonly runtime: Record<string, unknown>;
  readonly plugins: ReadonlyArray<string>;
} {
  const runtimeRaw = parsePythonJson(
    fs.readFileSync(path.join(tree, "runtime.json")),
  );
  if (!isPlainRecord(runtimeRaw)) {
    throw new CodexRuntimeError({
      message: "runtime.json is not a JSON object",
    });
  }
  const found = {
    bundleVersion: runtimeRaw["bundleVersion"],
    targetPlatform: runtimeRaw["targetPlatform"],
    targetArch: runtimeRaw["targetArch"],
  };
  if (
    found.bundleVersion !== version ||
    found.targetPlatform !== RUNTIME_DEVICES[target].os ||
    found.targetArch !== RUNTIME_DEVICES[target].arch
  ) {
    throw new CodexRuntimeError({
      message: `runtime.json describes ${JSON.stringify(found)}`,
    });
  }
  const catalog = path.join(tree, CATALOG);
  const listingRaw = parsePythonJson(
    fs.readFileSync(path.join(catalog, ".agents/plugins/marketplace.json")),
  );
  if (!isPlainRecord(listingRaw)) {
    throw new CodexRuntimeError({
      message: "marketplace.json is not a JSON object",
    });
  }
  if (listingRaw["name"] !== PRIMARY_RUNTIME) {
    throw new CodexRuntimeError({
      message: `the catalog is named ${pythonValueRepr(listingRaw["name"])}, not ${PRIMARY_RUNTIME}`,
    });
  }
  const rawPlugins = listingRaw["plugins"];
  if (!Array.isArray(rawPlugins)) {
    throw new CodexRuntimeError({
      message: "marketplace.json plugins is not a list",
    });
  }
  const resolvedCatalog = fs.realpathSync(catalog);
  const plugins: Array<string> = [];
  for (const entry of rawPlugins) {
    if (!isPlainRecord(entry)) {
      throw new CodexRuntimeError({
        message: "marketplace.json plugin entry is not an object",
      });
    }
    const name = entry["name"];
    const source = entry["source"];
    if (
      typeof name !== "string" ||
      !isPlainRecord(source) ||
      typeof source["path"] !== "string"
    ) {
      throw new CodexRuntimeError({
        message: "marketplace.json plugin entry is missing name or source.path",
      });
    }
    const folder = realpath(path.resolve(catalog, source["path"]));
    if (!within(folder, resolvedCatalog)) {
      throw new CodexRuntimeError({
        message: `plugin ${name} sits outside the catalog`,
      });
    }
    const pluginJson = parsePythonJson(
      fs.readFileSync(path.join(folder, ".codex-plugin/plugin.json")),
    );
    if (!isPlainRecord(pluginJson)) {
      throw new CodexRuntimeError({
        message: `plugin ${name} plugin.json is not a JSON object`,
      });
    }
    const pluginVersion = pluginJson["version"];
    if (pluginVersion !== version) {
      throw new CodexRuntimeError({
        message: `plugin ${name} is at ${pythonStr(pluginVersion)}, not the bundle version ${version}`,
      });
    }
    plugins.push(name);
  }
  plugins.sort(compareCodePoints);
  return { runtime: runtimeRaw, plugins };
}

async function fetchBytes(
  fetch: CodexRuntimeFetch,
  url: string,
  signal: AbortSignal,
): Promise<Uint8Array> {
  const parts: Array<Uint8Array> = [];
  const source = fetch(url, signal);
  const asyncIterator =
    Symbol.asyncIterator in source ? source[Symbol.asyncIterator]() : null;
  try {
    if (asyncIterator !== null) {
      for (;;) {
        const next = await raceAbort(asyncIterator.next(), signal);
        if (next.done) {
          break;
        }
        checkSignal(signal);
        parts.push(next.value);
      }
    } else if (Symbol.iterator in source) {
      for (const chunk of source) {
        checkSignal(signal);
        parts.push(chunk);
      }
    }
  } finally {
    if (asyncIterator !== null) {
      void asyncIterator.return?.().catch(() => {});
    }
  }
  return Buffer.concat(parts);
}

function reviewGuardedAsync<A>(
  run: (signal: AbortSignal) => Promise<A>,
): Effect.Effect<A, CodexRuntimeError> {
  return Effect.callback<A, CodexRuntimeError>((resume) => {
    const controller = new AbortController();
    const settled = run(controller.signal).then(
      (value) => {
        resume(Effect.succeed(value));
      },
      (error: unknown) => {
        if (error instanceof Interrupted) {
          return;
        }
        if (error instanceof CodexRuntimeError) {
          resume(Effect.fail(error));
          return;
        }
        if (errorCode(error) !== "") {
          resume(
            Effect.fail(new CodexRuntimeError({ message: osErrorText(error) })),
          );
          return;
        }
        resume(
          Effect.fail(new CodexRuntimeError({ message: errorMessage(error) })),
        );
      },
    );
    return Effect.promise(async () => {
      controller.abort();
      await settled;
    });
  });
}

export interface ReviewCodexRuntimeOptions {
  readonly write: boolean;
  readonly fetch?: CodexRuntimeFetch | undefined;
  /** One output line; the default writes it to stdout, as Python's print does. */
  readonly say?: ((line: string) => void) | undefined;
  /** Override for process.platform (used in tests). */
  readonly platform?: NodeJS.Platform | undefined;
  /** Override for the git command (used in tests). */
  readonly gitCommand?: ReadonlyArray<string> | undefined;
}

/** The runtime's pin as its archive gives it: downloaded and checked against LATEST.json, unpacked through the
 * extraction that install uses, and removed again. */
function unpackUpstream(
  upstream: UpstreamRuntime,
  fetch: CodexRuntimeFetch,
  publicRoot: string,
  say: (line: string) => void,
): Effect.Effect<RuntimePin, CodexRuntimeError> {
  return Effect.acquireUseRelease(
    attempt(() => makeReviewStagingDir(publicRoot)),
    (temporary) =>
      reviewGuardedAsync(async (signal) => {
        const archive = path.join(temporary, "archive.tar.xz");
        const tree = path.join(temporary, ROOT);
        say(
          `Downloading ${upstream.target}, ${(upstream.archiveBytes / 1e6).toFixed(1)} MB`,
        );
        await fetchArchive(fetch, upstream, archive, signal);
        say("Its size and sha256 match LATEST.json.");
        await extract(archive, tree, signal);
        const { manifest, stamps } = survey(tree, new Map());
        const { runtime, plugins } = inspectExtractedContents(tree, upstream);
        let treeBytes = 0n;
        for (const stamp of stamps.values()) {
          treeBytes += stamp.size;
        }
        const pin: RuntimePin = {
          ...upstream,
          tree: digest(manifest),
          treeBytes: Number(treeBytes),
          plugins,
        };
        const files = stamps.size;
        say(
          `Unpacked tree ${pin.tree.slice(0, 19)}…: ${files} files and ${manifest.size - files} links, ` +
            `${(pin.treeBytes / 1e9).toFixed(2)} GB; no member leaves the bundle.`,
        );
        const runtimeInfo: ReadonlyArray<readonly [string, string]> = [
          ["node", "nodeVersion"],
          ["python", "pythonVersion"],
          ["libreoffice", "libreOfficeVersion"],
        ];
        for (const [label, key] of runtimeInfo) {
          say(`  ${label.padEnd(12)} ${pythonStr(runtime[key])}`);
        }
        say(
          `  ${"plugins".padEnd(12)} ${plugins.join(", ")}, each at ${pin.version}`,
        );
        return pin;
      }),
    (temporary) =>
      attempt(() => fs.rmSync(temporary, { recursive: true, force: true })),
  );
}

/** The pin file's text, from an unpacked archive for each target. */
const unpackPins = Effect.fn("unpackPins")(function* (
  upstreams: ReadonlyArray<UpstreamRuntime>,
  fetch: CodexRuntimeFetch,
  publicRoot: string,
  say: (line: string) => void,
  platform: NodeJS.Platform,
  gitCommand: ReadonlyArray<string>,
): Effect.fn.Return<string, CodexRuntimeError> {
  if (platform !== "linux") {
    return yield* new CodexRuntimeError({
      message:
        "review --write runs only on Linux, such as WSL, because the Linux archive holds paths that differ only in case",
    });
  }
  if (!(yield* attempt(() => isLinkedWorktree(publicRoot, gitCommand)))) {
    return yield* new CodexRuntimeError({
      message: `${publicRoot} is not in a linked worktree, and a change in a main checkout stops every pull; run review --write in a release worktree`,
    });
  }
  // One at a time, because an unpacked runtime takes up to 1.5 GB.
  const [first, ...others] = yield* Effect.forEach(
    upstreams,
    (upstream) => unpackUpstream(upstream, fetch, publicRoot, say),
    { concurrency: 1 },
  );
  if (first === undefined) {
    return yield* new CodexRuntimeError({ message: "no target to pin" });
  }
  const other = others.find(
    ({ plugins }) => !Equal.equals(plugins, first.plugins),
  );
  if (other !== undefined) {
    return yield* new CodexRuntimeError({
      message: `${other.target} offers ${other.plugins.join(", ")}, and ${first.target} offers ${first.plugins.join(", ")}`,
    });
  }
  return renderRuntimePins([first, ...others]);
});

/** Compare the pins with each target's LATEST.json: 0 when they agree, or while OpenAI's latest version differs
 * between the targets, because the pins move together. 1 when upstream differs or --write rewrote the pins, and
 * 3 when something could not be read or failed a check, in which case nothing is written.
 *
 * With write, on Linux and in a linked worktree: unpack each target's archive in turn, derive its pin, write the
 * file, and reload the description so that checkReferences holds enabled packages to the new plugins. A failed
 * reload restores the old file. */
export const reviewCodexRuntime = Effect.fn("reviewCodexRuntime")(function* (
  roots: Roots,
  options: ReviewCodexRuntimeOptions,
): Effect.fn.Return<0 | 1 | 3> {
  const fetch = options.fetch ?? download;
  const say = options.say ?? sayToStdout;
  const platform = options.platform ?? process.platform;
  const gitCommand = options.gitCommand ?? GIT_BASE_ARGS;
  const pinPath = path.join(roots.publicRoot, RUNTIME_PIN_FILE);
  const errors: Array<string> = [];
  const pinned = readRuntimePins(pinPath, errors);
  const upstreams: Array<UpstreamRuntime> = [];
  for (const target of RUNTIME_TARGETS) {
    const url = latestRuntimeUrl(target);
    const upstream = yield* Effect.result(
      reviewGuardedAsync(async (signal) =>
        parseUpstream(target, await fetchBytes(fetch, url, signal)),
      ),
    );
    if (Result.isFailure(upstream)) {
      errors.push(`${url}: ${upstream.failure.message}`);
    } else {
      upstreams.push(upstream.success);
    }
  }
  if (errors.length > 0) {
    say(errors.join("\n"));
    return 3;
  }
  let current = true;
  for (const upstream of upstreams) {
    const pin = pinned?.find(({ target }) => target === upstream.target);
    say(`${ROOT} ${upstream.target}`);
    say(
      pin !== undefined
        ? `  pinned    ${pin.version}  ${pin.archive.slice(0, 19)}…  ${megabytes(BigInt(pin.archiveBytes))}   ${pinPath}`
        : `  pinned    none   ${pinPath}`,
    );
    say(
      `  upstream  ${upstream.version}  ${upstream.archive.slice(0, 19)}…  ${megabytes(BigInt(upstream.archiveBytes))}   LATEST.json`,
    );
    current &&=
      pin !== undefined &&
      pin.url === upstream.url &&
      pin.archive === upstream.archive;
  }
  if (new Set(upstreams.map(({ version }) => version)).size > 1) {
    say(
      "OpenAI's latest version differs between the targets. The pins move together, so they wait until it is the same.",
    );
    return 0;
  }
  if (!options.write) {
    if (!current) {
      say(
        "Upstream differs from the pin. To pin it, start a release, then run on WSL from its public worktree:\n" +
          "  dotfiles codex-runtime review --write --public ~/worktrees/NAME/public/setup " +
          "--private ~/worktrees/NAME/private/setup",
      );
    }
    return current ? 0 : 1;
  }
  const unpackedResult = yield* Effect.result(
    unpackPins(upstreams, fetch, roots.publicRoot, say, platform, gitCommand),
  );
  if (Result.isFailure(unpackedResult)) {
    say(`${unpackedResult.failure.message}; nothing was written`);
    return 3;
  }
  const before =
    probe(pinPath, true)?.isFile() === true ? fs.readFileSync(pinPath) : null;
  const text = Buffer.from(unpackedResult.success, "utf8");
  if (before !== null && before.equals(text)) {
    say(`${pinPath} already holds this pin.`);
    return 0;
  }
  fs.writeFileSync(pinPath, text);
  const loaded = yield* Effect.result(readSetup(roots));
  if (Result.isFailure(loaded)) {
    if (before === null) {
      fs.rmSync(pinPath, { force: true });
    } else {
      fs.writeFileSync(pinPath, before);
    }
    say(
      `${loaded.failure.message}\nThe description does not load with this pin, so ${pinPath} was left as it was.`,
    );
    return 3;
  }
  say(`Wrote ${pinPath}.`);
  return 1;
});

// ---------------------------------------------------------------------------------------------------------------------
// Extraction: xz decompresses, and this module reads the tar stream as Python's tarfile does and writes each
// member through _member's rules.

const BLOCK = 512;

function blocks(size: number): number {
  return Math.ceil(size / BLOCK) * BLOCK;
}

// tarfile's ReadError and HeaderError, which _extract reports as `archive.tar.xz: <text>`.
class TarError extends Schema.TaggedError<
  TarError,
  { readonly brand: unique symbol }
>()("TarError", { message: Schema.String }) {}

class HeaderError extends Schema.TaggedError<
  HeaderError,
  { readonly brand: unique symbol }
>()("HeaderError", {
  problem: Schema.Literals([
    "empty",
    "truncated",
    "end",
    "invalid",
    "subsequent",
  ]),
  message: Schema.String,
}) {}

// Bytes from a stream, taken in exact counts.
class ByteStream {
  private head: Uint8Array = new Uint8Array(0);
  private readonly next: () => Promise<Uint8Array | null>;

  constructor(next: () => Promise<Uint8Array | null>) {
    this.next = next;
  }

  // Pass up to count bytes to sink, fewer only at the end; returns how many passed.
  async pipe(
    count: number,
    sink: (bytes: Uint8Array) => void,
  ): Promise<number> {
    let passed = 0;
    while (passed < count) {
      if (this.head.length === 0) {
        const chunk = await this.next();
        if (chunk === null) {
          break;
        }
        this.head = chunk;
        continue;
      }
      const take = Math.min(this.head.length, count - passed);
      sink(this.head.subarray(0, take));
      this.head = this.head.subarray(take);
      passed += take;
    }
    return passed;
  }

  async read(count: number): Promise<Uint8Array> {
    const parts: Array<Uint8Array> = [];
    await this.pipe(count, (bytes) => parts.push(bytes));
    return Buffer.concat(parts);
  }
}

const UTF8 = new TextDecoder("utf-8", { fatal: true });

// Python decodes a name that is not UTF-8 with surrogateescape; this engine refuses it.
function utf8(bytes: Uint8Array): string {
  try {
    return UTF8.decode(bytes);
  } catch {
    throw new TarError({ message: "a member's name or link is not UTF-8" });
  }
}

// nts: the text before the first NUL.
function nts(bytes: Uint8Array): string {
  const end = bytes.indexOf(0);
  return utf8(end < 0 ? bytes : bytes.subarray(0, end));
}

const OCTAL = /^[+-]?(?:0[oO]_?)?[0-7](?:_?[0-7])*$/u;
// oxlint-disable-next-line eslint/no-control-regex -- Python's str.strip counts \x1c to \x1f as whitespace.
const PYTHON_WHITESPACE = /^[\t\n\v\f\r\x1c-\x1f ]+|[\t\n\v\f\r\x1c-\x1f ]+$/gu;

// nti: an octal field, or GNU's base-256 form.
function nti(bytes: Uint8Array): number {
  const [first = 0] = bytes;
  if (first === 0o200 || first === 0o377) {
    let value = 0n;
    for (const byte of bytes.subarray(1)) {
      value = (value << 8n) | BigInt(byte);
    }
    return Number(
      first === 0o377
        ? -((1n << BigInt(8 * (bytes.length - 1))) - value)
        : value,
    );
  }
  const end = bytes.indexOf(0);
  const field = bytes.subarray(0, end < 0 ? bytes.length : end);
  if (field.some((byte) => byte > 0x7f)) {
    throw new HeaderError({ problem: "invalid", message: "invalid header" });
  }
  const text = Buffer.from(field)
    .toString("latin1")
    .replace(PYTHON_WHITESPACE, "");
  if (text === "") {
    return 0;
  }
  if (!OCTAL.test(text)) {
    throw new HeaderError({ problem: "invalid", message: "invalid header" });
  }
  const digits = text.replace(/^([+-]?)(?:0[oO])?/u, "$1").replaceAll("_", "");
  return Number.parseInt(digits, 8);
}

function checksums(header: Uint8Array): readonly [number, number] {
  let unsigned = 256;
  let signed = 256;
  for (let index = 0; index < BLOCK; index += 1) {
    if (index >= 148 && index < 156) {
      continue;
    }
    const byte = header[index] ?? 0;
    unsigned += byte;
    signed += byte > 127 ? byte - 256 : byte;
  }
  return [unsigned, signed];
}

// uid, gid, mtime, devmajor and devminor: read only for the errors tarfile raises on them.
const NUMBER_FIELDS: ReadonlyArray<readonly [number, number]> = [
  [108, 116],
  [116, 124],
  [136, 148],
  [329, 337],
  [337, 345],
];

const REGULAR = new Set(["0", "\0", "7", "S"]);
const SUPPORTED = new Set([
  "0",
  "\0",
  "1",
  "2",
  "5",
  "6",
  "7",
  "3",
  "4",
  "L",
  "K",
  "S",
]);
const GNU_TYPES = new Set(["L", "K", "S"]);

interface TarMember {
  readonly name: string;
  readonly linkname: string;
  readonly mode: number;
  readonly type: string;
  readonly size: number;
  // The data blocks after the header that the next header waits behind.
  readonly skip: number;
}

function isRegular(member: TarMember): boolean {
  return REGULAR.has(member.type);
}

function isFolder(member: TarMember): boolean {
  return member.type === "5";
}

// The records of a pax header: "%d %s=%s\n".
function paxRecords(data: Uint8Array): ReadonlyMap<string, string> {
  const records = new Map<string, string>();
  let position = 0;
  while (position < data.length && data[position] !== 0) {
    const match = /^([0-9]{1,20}) /u.exec(
      Buffer.from(data.subarray(position, position + 21)).toString("latin1"),
    );
    if (match === null) {
      throw new HeaderError({ problem: "invalid", message: "invalid header" });
    }
    const length = Number.parseInt(match[1] ?? "", 10);
    if (length < 5 || position + length > data.length) {
      throw new HeaderError({ problem: "invalid", message: "invalid header" });
    }
    const end = position + length - 1;
    const record = data.subarray(position + (match[1] ?? "").length + 1, end);
    const equals = record.indexOf(0x3d);
    if (equals <= 0 || data[end] !== 0x0a) {
      throw new HeaderError({ problem: "invalid", message: "invalid header" });
    }
    records.set(
      nts(record.subarray(0, equals)),
      utf8(record.subarray(equals + 1)),
    );
    position += length;
  }
  return records;
}

const PAX_SIZE =
  // oxlint-disable-next-line eslint/no-control-regex -- Python's int() strips \x1c to \x1f as whitespace.
  /^[\t\n\v\f\r\x1c-\x1f ]*[+-]?\d(?:_?\d)*[\t\n\v\f\r\x1c-\x1f ]*$/u;

function withPax(
  member: TarMember,
  pax: ReadonlyMap<string, string>,
): TarMember {
  if ([...pax.keys()].some((key) => key.startsWith("GNU.sparse."))) {
    throw new TarError({
      message: `${member.name} is a sparse file, which this engine does not unpack`,
    });
  }
  const size = pax.get("size");
  const name = pax.get("path");
  return {
    ...member,
    name: name === undefined ? member.name : name.replace(/\/+$/u, ""),
    linkname: pax.get("linkpath") ?? member.linkname,
    size: size === undefined ? member.size : paxNumber(size),
  };
}

// int(value), or 0 when Python's int refuses it.
function paxNumber(value: string): number {
  return PAX_SIZE.test(value)
    ? Number.parseInt(value.trim().replaceAll("_", ""), 10)
    : 0;
}

// Python's tarfile in stream mode: the first zero block ends the archive, and a header that is bad, short or
// missing ends it too unless it is the archive's first.
class TarStream {
  private skip = 0;
  private first = true;
  private readonly global = new Map<string, string>();
  private readonly bytes: ByteStream;

  constructor(bytes: ByteStream) {
    this.bytes = bytes;
  }

  async next(): Promise<TarMember | null> {
    if (this.skip > 0) {
      const skipped = await this.bytes.pipe(this.skip, () => {});
      if (skipped < this.skip) {
        throw new TarError({ message: "unexpected end of data" });
      }
      this.skip = 0;
    }
    const first = this.first;
    this.first = false;
    try {
      const member = await this.member(true);
      this.skip = member.skip;
      return member;
    } catch (error) {
      if (!(error instanceof HeaderError)) {
        throw error;
      }
      if (error.problem === "subsequent") {
        throw new TarError({ message: error.message });
      }
      if (error.problem === "end" || !first) {
        return null;
      }
      throw new TarError({
        message: error.problem === "empty" ? "empty file" : error.message,
      });
    }
  }

  // A regular member's data, which the next call to next skips past.
  async data(
    member: TarMember,
    sink: (bytes: Uint8Array) => void,
  ): Promise<void> {
    const passed = await this.bytes.pipe(member.size, sink);
    this.skip -= passed;
    if (passed < member.size) {
      throw new TarError({ message: "unexpected end of data" });
    }
  }

  private async following(): Promise<TarMember> {
    try {
      return await this.member(false);
    } catch (error) {
      if (error instanceof HeaderError) {
        throw new HeaderError({
          problem: "subsequent",
          message: error.message,
        });
      }
      throw error;
    }
  }

  private async member(dircheck: boolean): Promise<TarMember> {
    const header = await this.header(dircheck);
    if (header.type === "L" || header.type === "K") {
      const data = await this.bytes.read(blocks(header.size));
      const next = await this.following();
      const text = nts(data);
      if (header.type === "K") {
        return { ...next, linkname: text };
      }
      return {
        ...next,
        name: isFolder(next) ? text.replace(/\/$/u, "") : text,
      };
    }
    if (header.type === "S") {
      throw new TarError({
        message: `${header.name} is a sparse file, which this engine does not unpack`,
      });
    }
    if (header.type === "x" || header.type === "X" || header.type === "g") {
      const records = paxRecords(await this.bytes.read(blocks(header.size)));
      if (header.type === "g") {
        for (const [key, value] of records) {
          this.global.set(key, value);
        }
        return await this.following();
      }
      const local = new Map([...this.global, ...records]);
      const next = withPax(await this.following(), local);
      if (!local.has("size")) {
        return next;
      }
      const skip =
        isRegular(next) || !SUPPORTED.has(next.type) ? blocks(next.size) : 0;
      return { ...next, skip };
    }
    const skip =
      isRegular(header) || !SUPPORTED.has(header.type)
        ? blocks(header.size)
        : 0;
    const member = withPax({ ...header, skip }, this.global);
    return isFolder(member)
      ? { ...member, name: member.name.replace(/\/+$/u, "") }
      : member;
  }

  // frombuf.
  private async header(dircheck: boolean): Promise<TarMember> {
    const header = await this.bytes.read(BLOCK);
    if (header.length === 0) {
      throw new HeaderError({ problem: "empty", message: "empty header" });
    }
    if (header.length !== BLOCK) {
      throw new HeaderError({
        problem: "truncated",
        message: "truncated header",
      });
    }
    if (header.every((byte) => byte === 0)) {
      throw new HeaderError({ problem: "end", message: "end of file header" });
    }
    const field = (start: number, end: number) => header.subarray(start, end);
    const checksum = nti(field(148, 156));
    if (!checksums(header).includes(checksum)) {
      throw new HeaderError({ problem: "invalid", message: "bad checksum" });
    }
    let name = nts(field(0, 100));
    const mode = nti(field(100, 108));
    for (const [start, end] of NUMBER_FIELDS) {
      nti(field(start, end));
    }
    const size = nti(field(124, 136));
    let type = String.fromCharCode(header[156] ?? 0);
    const linkname = nts(field(157, 257));
    const prefix = nts(field(345, 500));
    if (dircheck && type === "\0" && name.endsWith("/")) {
      type = "5";
    }
    if (type === "5") {
      name = name.replace(/\/+$/u, "");
    }
    if (prefix !== "" && !GNU_TYPES.has(type)) {
      name = `${prefix}/${name}`;
    }
    return { name, linkname, mode, type, size, skip: 0 };
  }
}

// posixpath.normpath.
function normpath(text: string): string {
  if (text === "") {
    return ".";
  }
  let initial = text.startsWith("/") ? 1 : 0;
  if (text.startsWith("//") && !text.startsWith("///")) {
    initial = 2;
  }
  const parts: Array<string> = [];
  for (const part of text.split("/")) {
    if (part === "" || part === ".") {
      continue;
    }
    if (
      part !== ".." ||
      (initial === 0 && parts.length === 0) ||
      parts.at(-1) === ".."
    ) {
      parts.push(part);
    } else if (parts.length > 0) {
      parts.pop();
    }
  }
  return `${"/".repeat(initial)}${parts.join("/")}` || ".";
}

// posixpath.dirname.
function dirname(text: string): string {
  const head = text.slice(0, text.lastIndexOf("/") + 1);
  return head !== "" && !/^\/+$/u.test(head) ? head.replace(/\/+$/u, "") : head;
}

// posixpath.join.
function join(...parts: ReadonlyArray<string>): string {
  let joined = "";
  for (const [index, part] of parts.entries()) {
    if (index === 0 || part.startsWith("/")) {
      joined = part;
    } else if (joined === "" || joined.endsWith("/")) {
      joined += part;
    } else {
      joined += `/${part}`;
    }
  }
  return joined;
}

function abspath(text: string): string {
  return normpath(text.startsWith("/") ? text : join(process.cwd(), text));
}

// posixpath.relpath.
function relpath(target: string, start: string): string {
  const from = abspath(start)
    .split("/")
    .filter((part) => part !== "");
  const to = abspath(target)
    .split("/")
    .filter((part) => part !== "");
  let common = 0;
  while (
    common < from.length &&
    common < to.length &&
    from[common] === to[common]
  ) {
    common += 1;
  }
  const parts = [
    ...Array<string>(from.length - common).fill(".."),
    ...to.slice(common),
  ];
  return parts.length === 0 ? "." : join(...parts);
}

function systemError(
  code: "ENOTDIR" | "ELOOP",
  errno: number,
  where: string,
): Error {
  return Object.assign(new Error(`${code}: ${where}`), {
    code,
    errno: -errno,
    path: where,
  });
}

// posixpath.realpath(strict=ALLOW_MISSING): a part that does not exist is taken as written, a file with
// more parts after it is ENOTDIR, and a link loop is ELOOP.
function realpath(filename: string): string {
  const rest: Array<string | null> = filename.split("/").reverse();
  let count = rest.length;
  let resolved = filename.startsWith("/") ? "/" : process.cwd();
  const seen = new Map<string, string | null>();
  while (count > 0) {
    const name = rest.pop();
    if (name === undefined) {
      break;
    }
    if (name === null) {
      const link = rest.pop();
      if (typeof link === "string") {
        seen.set(link, resolved);
      }
      continue;
    }
    count -= 1;
    if (name === "" || name === ".") {
      continue;
    }
    if (name === "..") {
      resolved = resolved.slice(0, resolved.lastIndexOf("/")) || "/";
      continue;
    }
    const next = resolved === "/" ? `/${name}` : `${resolved}/${name}`;
    let target: string;
    try {
      const info = fs.lstatSync(next);
      if (!info.isSymbolicLink()) {
        if (count > 0 && !info.isDirectory()) {
          throw systemError("ENOTDIR", 20, next);
        }
        resolved = next;
        continue;
      }
      if (seen.has(next)) {
        const cached = seen.get(next);
        if (typeof cached !== "string") {
          throw systemError("ELOOP", 40, next);
        }
        resolved = cached;
        continue;
      }
      target = fs.readlinkSync(next);
    } catch (error) {
      if (errorCode(error) !== "ENOENT") {
        throw error;
      }
      resolved = next;
      continue;
    }
    if (target.startsWith("/")) {
      resolved = "/";
    }
    seen.set(next, null);
    rest.push(next, null);
    const parts = target.split("/").reverse();
    rest.push(...parts);
    count += parts.length;
  }
  return resolved;
}

function within(target: string, root: string): boolean {
  return target === root || target.startsWith(`${root}/`);
}

class FilterError extends Schema.TaggedError<
  FilterError,
  { readonly brand: unique symbol }
>()("FilterError", { message: Schema.String }) {}

// tarfile.data_filter for a file, folder or link member: the name in the destination, the link's normalised
// target, and a file's mode with no high bits, no group or other write, and owner read and write.
function dataFilter(member: TarMember, root: string): TarMember {
  const quoted = pythonRepr(member.name);
  let name = member.name.startsWith("/")
    ? member.name.replace(/^\/+/u, "")
    : member.name;
  if (name.split("/").includes("..")) {
    name = normpath(name);
  }
  const target = realpath(join(root, name));
  if (!within(target, root)) {
    throw new FilterError({
      message: `${quoted} would be extracted to ${pythonRepr(target)}, which is outside the destination`,
    });
  }
  let mode = member.mode & 0o755;
  if (isRegular(member) || member.type === "1") {
    if ((mode & 0o100) === 0) {
      mode &= ~0o111;
    }
    mode |= 0o600;
  }
  if (member.type !== "1" && member.type !== "2") {
    return { ...member, name, mode };
  }
  if (member.linkname.startsWith("/")) {
    throw new FilterError({
      message: `${quoted} is a link to an absolute path`,
    });
  }
  if (target === root) {
    throw new FilterError({
      message: `${quoted} would be extracted to ${pythonRepr(target)}, which is outside the destination`,
    });
  }
  const linkname = normpath(member.linkname);
  const linked = realpath(
    member.type === "2"
      ? join(root, dirname(name.replace(/\/+$/u, "")), linkname)
      : join(root, linkname),
  );
  if (!within(linked, root)) {
    throw new FilterError({
      message: `${quoted} would link to ${pythonRepr(linked)}, which is outside the destination`,
    });
  }
  return { ...member, name, mode, linkname };
}

// _member: one archive member as the bundle holds it, renamed below ROOT (hard-link targets too), a link into
// the build folder rewritten to the same file inside the bundle, then checked with tarfile.data_filter. null
// for the top folder itself.
function bundleMember(member: TarMember, root: string): TarMember | null {
  const slash = member.name.indexOf("/");
  const top = slash < 0 ? member.name : member.name.slice(0, slash);
  const name = slash < 0 ? "" : member.name.slice(slash + 1);
  if (top !== ROOT) {
    throw new CodexRuntimeError({
      message: `${member.name} is outside ${ROOT}/`,
    });
  }
  if (name === "") {
    return null;
  }
  if (!(isRegular(member) || ["1", "2", "5"].includes(member.type))) {
    throw new CodexRuntimeError({
      message: `${member.name} is not a file, folder or link`,
    });
  }
  let linkname = member.linkname;
  if (member.type === "1") {
    const cut = linkname.indexOf("/");
    if ((cut < 0 ? linkname : linkname.slice(0, cut)) !== ROOT) {
      throw new CodexRuntimeError({
        message: `${member.name} links to ${member.linkname}, outside ${ROOT}/`,
      });
    }
    linkname = cut < 0 ? "" : linkname.slice(cut + 1);
  } else if (member.type === "2") {
    const build = BUILD_LINK.exec(linkname);
    if (build !== null) {
      linkname = relpath(
        `dependencies/python/${build[1] ?? ""}`,
        dirname(name) || ".",
      );
    }
  }
  try {
    return dataFilter({ ...member, name, linkname }, root);
  } catch (error) {
    if (error instanceof FilterError) {
      throw new CodexRuntimeError({
        message: `${member.name}: ${error.message}`,
      });
    }
    throw error;
  }
}

// _extract: unpack the archive into the new folder destination through bundleMember. Each file is written once,
// never through an existing path, and a hard link becomes a copy of its target, with its own mode.
async function extract(
  archive: string,
  destination: string,
  signal: AbortSignal,
): Promise<void> {
  fs.mkdirSync(destination);
  const root = fs.realpathSync(destination);
  const written = new Set<string>();
  const label = path.basename(archive);
  const child = Bun.spawn(["xz", "--decompress", "--stdout", "--", archive], {
    stdin: "ignore",
    stdout: "pipe",
    stderr: "ignore",
  });
  const onAbort = () => child.kill();
  signal.addEventListener("abort", onAbort, { once: true });
  const reader = child.stdout.getReader();
  const tar = new TarStream(
    new ByteStream(async () => {
      checkSignal(signal);
      const next = await raceAbort(reader.read(), signal);
      if (!next.done) {
        return next.value;
      }
      if ((await child.exited) !== 0) {
        throw new TarError({ message: "invalid compressed data" });
      }
      return null;
    }),
  );
  try {
    for (let next = await tar.next(); next !== null; next = await tar.next()) {
      const member = bundleMember(next, root);
      if (member === null) {
        continue;
      }
      const target = path.join(destination, member.name);
      if (isFolder(member)) {
        fs.mkdirSync(target, { recursive: true });
        continue;
      }
      if (written.has(member.name)) {
        throw new CodexRuntimeError({
          message: `${member.name} appears twice in the archive`,
        });
      }
      written.add(member.name);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      if (member.type === "2") {
        fs.symlinkSync(member.linkname, target);
        continue;
      }
      const source = isRegular(member)
        ? null
        : fs.openSync(path.join(destination, member.linkname), "r");
      try {
        const output = fs.openSync(target, "wx");
        try {
          if (source === null) {
            await tar.data(member, (bytes) => writeAll(output, bytes));
          } else {
            copyFile(source, output);
          }
          fs.fchmodSync(output, member.mode);
        } finally {
          fs.closeSync(output);
        }
      } finally {
        if (source !== null) {
          fs.closeSync(source);
        }
      }
    }
  } catch (error) {
    if (error instanceof TarError) {
      throw new CodexRuntimeError({ message: `${label}: ${error.message}` });
    }
    throw error;
  } finally {
    signal.removeEventListener("abort", onAbort);
    child.kill();
    await child.exited;
  }
}

function copyFile(source: number, output: number): void {
  const buffer = Buffer.allocUnsafe(HASH_CHUNK);
  for (;;) {
    const read = fs.readSync(source, buffer, 0, HASH_CHUNK, null);
    if (read === 0) {
      return;
    }
    writeAll(output, buffer.subarray(0, read));
  }
}
