import * as fs from "node:fs";
import * as path from "node:path";
import { CommandRunner, decodeJson } from "@dotfiles/platform";
import type { DigestCache, SnapshotOptions } from "@dotfiles/platform";
import { Effect, Schema } from "effect";
import { jsonText } from "@dotfiles/platform/json";
import {
  Detail,
  FactValue,
  GIT_BASE_ARGS,
  bytesDigest,
  cloneUrl,
  compareCodeUnits,
  errorCode,
  errorMessage,
  factKeyId,
  isPlainRecord,
  isRelativeTo,
  nativeCliEnvironment,
  parseCommit,
  toPosixPath,
} from "./host-state.ts";
import { STEPS, withStep } from "./stop-steps.ts";
import type {
  Commit,
  DeviceRoots,
  Fact,
  FactKey,
  Host,
  Note,
  NoteKind,
  Observation,
  Surface,
  Unknown,
} from "./host-state.ts";

export const DEFAULT_COMMAND_TIMEOUT_MS = 120_000;

export class UnreadError extends Schema.TaggedError<
  UnreadError,
  { readonly brand: unique symbol }
>()("UnreadError", {
  message: Schema.String,
  /** As in `Unknown`. */
  online: Schema.optional(Schema.Boolean),
}) {}

export interface TreeHashOptions {
  readonly cache?: typeof DigestCache.Service | undefined;
  readonly snapshotOptions?: SnapshotOptions | undefined;
}

/** Whether nothing stands at target. A broken link or a path that can't be read is not gone. */
export function isGone(target: string): boolean {
  const resolved = path.resolve(target);
  let place = resolved;
  while (true) {
    try {
      const stat = fs.lstatSync(place);
      if (place === resolved) return false;
      if (stat.isSymbolicLink()) {
        try {
          return fs.statSync(place).isDirectory();
        } catch {
          return false;
        }
      }
      return stat.isDirectory();
    } catch (error) {
      if (errorCode(error) !== "ENOENT") return false;
      const parent = path.dirname(place);
      if (parent === place) return true;
      place = parent;
    }
  }
}

/** Whether target leads nowhere although it isn't free. `existsSync` says false for this and for a free path. */
export const isOutOfReach = (target: string): boolean =>
  !fs.existsSync(target) && !isGone(target);
export const OUT_OF_REACH = "it is a broken link, or the way to it is closed";

/** What a read found: a free place, its content, or something that can't be read, and why. */
export type Place<A> =
  | { readonly state: "free" }
  | { readonly state: "read"; readonly value: A }
  | { readonly state: "unread"; readonly reason: unknown };

/** Reads a place of the user's own. Only a free one counts as nothing, so a sync never takes the others for free. */
export function readPlace<A>(
  target: string,
  kind: "file" | "folder",
  read: (target: string) => A,
): Place<A> {
  if (isGone(target)) return { state: "free" };
  if (isOutOfReach(target)) return { state: "unread", reason: OUT_OF_REACH };
  try {
    const stat = fs.statSync(target);
    return (kind === "file" ? stat.isFile() : stat.isDirectory())
      ? { state: "read", value: read(target) }
      : {
          state: "unread",
          reason: withStep(
            `it is there, but it is not a ${kind}`,
            STEPS.moveAside(target),
          ),
        };
  } catch (reason) {
    return { state: "unread", reason };
  }
}

export const readFolder = (folder: string): Place<ReadonlyArray<string>> =>
  readPlace(folder, "folder", (at) =>
    fs.readdirSync(at).sort(compareCodeUnits),
  );

export const readFileBytes = (file: string): Place<Uint8Array> =>
  readPlace(file, "file", (at) => new Uint8Array(fs.readFileSync(at)));

/** The step for a read that failed because this account has no right to a path, or because a link on the way there leads
 * to itself. Null for any other failure. */
export function barredStep(error: unknown, folder?: string): string | null {
  const at = isPlainRecord(error) ? error["path"] : undefined;
  const target = typeof at === "string" ? at : folder;
  if (target === undefined) return null;
  const way = [target];
  let place = path.resolve(target);
  while (path.dirname(place) !== place) {
    way.unshift((place = path.dirname(place)));
  }
  const loop = way.find(leadsToItself);
  if (loop !== undefined) return STEPS.moveAside(loop);
  const closed = closedPlace(target, way.slice(0, -1));
  return closed === null ? null : STEPS.allowAccess(closed);
}

function leadsToItself(place: string): boolean {
  try {
    fs.statSync(place);
    return false;
  } catch (error) {
    return errorCode(error) === "ELOOP";
  }
}

function closedPlace(
  target: string,
  above: ReadonlyArray<string>,
): string | null {
  const allows = (place: string, mode: number) => {
    try {
      fs.accessSync(place, mode);
      return true;
    } catch (error) {
      return !["EACCES", "EPERM"].includes(errorCode(error));
    }
  };
  const { X_OK, R_OK } = fs.constants;
  const closed = above.find(
    // A plain file in the place of a folder has no such right either, and is no matter of rights.
    (folder) => !allows(folder, X_OK) && fs.statSync(folder).isDirectory(),
  );
  return closed ?? (allows(target, R_OK) ? null : target);
}

export function readUtf8Strict(filePath: string): string {
  const buf = fs.readFileSync(filePath);
  return new TextDecoder("utf-8", { fatal: true }).decode(buf);
}

const FRONTMATTER_RE = /^---\r?\n([\s\S]*?)\r?\n---(?=\r?\n|$)/u;

export function parseFrontmatter(text: string): Record<string, unknown> {
  const match = FRONTMATTER_RE.exec(text);
  if (match?.[1] === undefined) {
    throw new Error("Missing skill frontmatter");
  }
  const parsed: unknown = Bun.YAML.parse(match[1]);
  if (!isPlainRecord(parsed)) {
    throw new Error("Skill frontmatter must be a mapping");
  }
  return parsed;
}

const COLLECT_SKIP_DIRS = new Set([
  ".git",
  "node_modules",
  "references",
  "examples",
  "templates",
  "tests",
  "__pycache__",
]);

function collectSkillFiles(rootDir: string, out: Array<string>): void {
  if (!fs.existsSync(rootDir) || !fs.statSync(rootDir).isDirectory()) {
    return;
  }
  const direct = path.join(rootDir, "SKILL.md");
  if (fs.existsSync(direct) && fs.statSync(direct).isFile()) {
    out.push(direct);
    return;
  }
  const children = fs.readdirSync(rootDir).sort(compareCodeUnits);
  for (const name of children) {
    if (COLLECT_SKIP_DIRS.has(name)) {
      continue;
    }
    const child = path.join(rootDir, name);
    try {
      if (fs.statSync(child).isDirectory()) {
        collectSkillFiles(child, out);
      }
    } catch {
      // Skip unreadable/broken entries during recursive discovery
    }
  }
}

export function skillPaths(rootDir: string): ReadonlyMap<string, string> {
  const direct = path.join(rootDir, "SKILL.md");
  if (fs.existsSync(direct) && fs.statSync(direct).isFile()) {
    const metadata = parseFrontmatter(readUtf8Strict(direct));
    const name =
      typeof metadata["name"] === "string" && metadata["name"].length > 0
        ? metadata["name"]
        : path.basename(rootDir);
    return new Map([[name, direct]]);
  }

  let relPaths: ReadonlyArray<string> = ["./skills/"];
  for (const manifestRel of [
    "plugin.json",
    ".codex-plugin/plugin.json",
    ".claude-plugin/plugin.json",
  ]) {
    const manifestPath = path.join(rootDir, manifestRel);
    if (fs.existsSync(manifestPath) && fs.statSync(manifestPath).isFile()) {
      const data: unknown = decodeJson(readUtf8Strict(manifestPath));
      if (isPlainRecord(data)) {
        const rawSkills = data["skills"];
        if (typeof rawSkills === "string" && rawSkills.length > 0) {
          relPaths = [rawSkills];
        } else if (
          Array.isArray(rawSkills) &&
          rawSkills.length > 0 &&
          rawSkills.every((item): item is string => typeof item === "string")
        ) {
          relPaths = rawSkills;
        }
      }
      break;
    }
  }

  const resolvedRoot = fs.realpathSync(rootDir);
  const found = new Map<string, string>();
  for (const relative of relPaths) {
    const folder = path.resolve(rootDir, relative);
    const resolvedFolder = fs.existsSync(folder)
      ? fs.realpathSync(folder)
      : folder;
    if (!isRelativeTo(resolvedFolder, resolvedRoot)) {
      throw new Error(`Skill path escapes plugin: ${resolvedFolder}`);
    }
    const files: Array<string> = [];
    collectSkillFiles(resolvedFolder, files);
    for (const skillFile of files) {
      const metadata = parseFrontmatter(readUtf8Strict(skillFile));
      const name =
        typeof metadata["name"] === "string" && metadata["name"].length > 0
          ? metadata["name"]
          : path.basename(path.dirname(skillFile));
      const existing = found.get(name);
      if (existing !== undefined && existing !== skillFile) {
        throw new Error(`Duplicate exported skill: ${name}`);
      }
      found.set(name, skillFile);
    }
  }
  return found;
}

export const runCliOutput = Effect.fn("runCliOutput")(function* (
  cmd: ReadonlyArray<string>,
  options?: {
    readonly timeoutMs?: number | undefined;
    readonly env?: Readonly<Record<string, string | undefined>> | undefined;
    readonly cwd?: string | undefined;
    /** How to show the last line of the command's error output. As it is by default. */
    readonly showError?: ((line: string) => string) | undefined;
    /** Whether that line says that the command failed because of the account that it is signed in to. */
    readonly isOnline?: ((line: string) => boolean) | undefined;
  },
) {
  const runner = yield* CommandRunner;
  const timeoutMs = options?.timeoutMs ?? DEFAULT_COMMAND_TIMEOUT_MS;
  const result = yield* runner
    .run({
      cmd,
      cwd: options?.cwd,
      env: nativeCliEnvironment(options?.env),
    })
    .pipe(
      Effect.timeout(timeoutMs),
      Effect.mapError((error) => {
        const msg = errorMessage(error);
        return new UnreadError({
          message:
            msg ||
            `command timed out after ${String(timeoutMs)}ms: ${cmd.join(" ")}`,
        });
      }),
    );
  if (result.exitCode !== 0) {
    const lines = result.stderr
      .split(/\r?\n/u)
      .map((line) => line.trim())
      .filter((line) => line.length > 0);
    const last = lines.at(-1);
    const summary =
      last !== undefined
        ? `${options?.showError?.(last) ?? last} (exit ${String(result.exitCode)} from ${cmd.join(" ")})`
        : `exit ${String(result.exitCode)} from ${cmd.join(" ")}`;
    return yield* new UnreadError({
      message: summary,
      online: last !== undefined && options?.isOnline?.(last) === true,
    });
  }
  return result.stdout.replaceAll("\r\n", "\n").replaceAll("\r", "\n");
});

export interface CheckoutInfo {
  readonly url: string;
  readonly head: Commit;
  readonly clean: boolean;
}

export const inspectCheckout = Effect.fn("inspectCheckout")(function* (
  dir: string,
) {
  const gitMarker = path.join(dir, ".git");
  if (!fs.existsSync(gitMarker)) {
    return null;
  }
  const gitPrefix = [...GIT_BASE_ARGS, "--no-optional-locks", "-C", dir];
  const originRaw = yield* runCliOutput([
    ...gitPrefix,
    "config",
    "--default",
    "",
    "--get",
    "remote.origin.url",
  ]).pipe(
    Effect.mapError(
      (error) =>
        new UnreadError({
          message: `git cannot read the checkout: ${error.message}`,
        }),
    ),
  );
  const origin = originRaw.trim();
  if (origin === "") {
    return null;
  }
  const headRaw = yield* runCliOutput([...gitPrefix, "rev-parse", "HEAD"]).pipe(
    Effect.mapError(
      (error) =>
        new UnreadError({
          message: `git cannot read the checkout: ${error.message}`,
        }),
    ),
  );
  const head = parseCommit(headRaw.trim());
  if (head === undefined) {
    return yield* new UnreadError({
      message: `git cannot read the checkout: invalid HEAD commit ${jsonText(headRaw.trim())}`,
    });
  }
  const statusRaw = yield* runCliOutput([
    ...gitPrefix,
    "status",
    "--porcelain",
  ]).pipe(
    Effect.mapError(
      (error) =>
        new UnreadError({
          message: `git cannot read the checkout: ${error.message}`,
        }),
    ),
  );
  return {
    url: cloneUrl(origin),
    head,
    clean: statusRaw.trim() === "",
  } satisfies CheckoutInfo;
});

export class Observer {
  readonly host: Host;
  readonly roots: DeviceRoots;
  readonly facts = new Map<string, Fact>();
  readonly notes: Array<Note> = [];
  readonly unknown: Array<Unknown> = [];
  readonly details = new Map<string, Detail>();
  readonly named = new Set<string>();

  constructor(host: Host, roots: DeviceRoots) {
    this.host = host;
    this.roots = roots;
  }

  key(surface: Surface, subject: string): FactKey {
    return { host: this.host, surface, subject };
  }

  add(
    surface: Surface,
    subject: string,
    value: FactValue,
    follows: FactKey | null = null,
    detail?: Detail,
  ): FactKey {
    const key = this.key(surface, subject);
    const id = factKeyId(key);
    this.facts.set(id, { key, value, entry: null, follows });
    if (detail !== undefined) {
      this.details.set(id, detail);
    }
    return key;
  }

  /** The entries of the app's own files that name a plugin or a marketplace. */
  names(
    surface: "plugin" | "marketplace",
    subjects: ReadonlyArray<string>,
  ): void {
    for (const subject of subjects) {
      this.named.add(factKeyId(this.key(surface, subject)));
    }
  }

  note(kind: NoteKind, subject: string, detail: string): void {
    this.notes.push({ kind, host: this.host, subject, detail });
  }

  unread(
    source: string,
    reason: unknown,
    surfaces: ReadonlyArray<Surface>,
    subjects: ReadonlyArray<string> | null = null,
    missingTree: FactKey | null = null,
  ): void {
    this.unknown.push({
      source: this.roots.tokens(source),
      reason: errorMessage(reason),
      surfaces: new Set(surfaces),
      subjects: subjects === null ? null : new Set(subjects),
      missingTree,
      online: false,
    });
  }

  /** What was read at target, or undefined. It reports a place that can't be read. */
  valueAt<A>(
    target: string,
    place: Place<A>,
    surfaces: ReadonlyArray<Surface>,
    subjects: ReadonlyArray<string> | null = null,
  ): A | undefined {
    if (place.state === "unread") {
      this.unread(target, place.reason, surfaces, subjects);
    }
    return place.state === "read" ? place.value : undefined;
  }

  /** The rules file. The sync that writes it repairs a broken link and names anything else that isn't a file, so both
   * count as missing here. */
  rulesAt(target: string): void {
    if (!fs.existsSync(target) || !fs.statSync(target).isFile()) return;
    const bytes = this.valueAt(target, readFileBytes(target), ["rules"]);
    if (bytes === undefined) return;
    this.add(
      "rules",
      path.basename(target),
      FactValue.FileValue({ digest: bytesDigest(bytes) }),
    );
  }

  unreadOnline(
    source: string,
    reason: unknown,
    subjects: ReadonlyArray<string> | null,
    surfaces: ReadonlyArray<Surface> = ["plugin", "skill"],
  ): void {
    this.unknown.push({
      source,
      reason: errorMessage(reason),
      surfaces: new Set(surfaces),
      subjects: subjects === null ? null : new Set(subjects),
      missingTree: null,
      online: true,
    });
  }

  finish(version: string, offered: ReadonlySet<string>): Observation {
    return {
      host: this.host,
      version,
      facts: this.facts,
      offered,
      notes: this.notes,
      unknown: this.unknown,
      details: this.details,
      named: this.named,
    };
  }
}

interface LinkedCheckout {
  readonly url: string;
  readonly head: Commit;
  readonly within: string;
  readonly cleanCommitted: boolean;
}

function resolveSymlinkTarget(folder: string): string | null {
  try {
    const lstat = fs.lstatSync(folder);
    if (!lstat.isSymbolicLink()) {
      return null;
    }
    return fs.realpathSync(folder);
  } catch {
    return null;
  }
}

const inspectLinkedCheckout = Effect.fn("inspectLinkedCheckout")(function* (
  folder: string,
) {
  const target = resolveSymlinkTarget(folder);
  if (target === null) {
    return null;
  }
  let top: string | null = null;
  let cursor = target;
  while (true) {
    if (fs.existsSync(path.join(cursor, ".git"))) {
      top = cursor;
      break;
    }
    const parent = path.dirname(cursor);
    if (parent === cursor) {
      break;
    }
    cursor = parent;
  }
  if (top === null) {
    return null;
  }
  const found = yield* inspectCheckout(top);
  if (found === null) {
    return null;
  }
  const within = toPosixPath(path.relative(top, target));
  const gitPrefix = [...GIT_BASE_ARGS, "--no-optional-locks", "-C", top];
  const trackedOut = yield* runCliOutput([
    ...gitPrefix,
    "ls-tree",
    "-r",
    "--name-only",
    "HEAD",
    "--",
    within,
  ]).pipe(
    Effect.mapError(
      (error) =>
        new UnreadError({
          message: `git cannot read the checkout: ${error.message}`,
        }),
    ),
  );
  const statusOut = yield* runCliOutput([
    ...gitPrefix,
    "status",
    "--porcelain",
    "--untracked-files=all",
    "--",
    within,
  ]).pipe(
    Effect.mapError(
      (error) =>
        new UnreadError({
          message: `git cannot read the checkout: ${error.message}`,
        }),
    ),
  );
  return {
    url: found.url,
    head: found.head,
    within,
    cleanCommitted:
      trackedOut.trim().length > 0 && statusOut.trim().length === 0,
  } satisfies LinkedCheckout;
});

function isDirSafe(targetPath: string): boolean {
  try {
    return fs.statSync(targetPath).isDirectory();
  } catch {
    return false;
  }
}

export const observeLoose = Effect.fn("observeLoose")(function* (
  observer: Observer,
  folder: string,
  keep: (childPath: string, name: string) => boolean,
  treeOptions?: TreeHashOptions,
) {
  const names =
    observer.valueAt(folder, readFolder(folder), ["loose_skill"]) ?? [];
  for (const name of names) {
    const child = path.join(folder, name);
    const subject = `${observer.roots.tokens(folder)}/${name}`;
    if (!name.startsWith(".") && !fs.existsSync(child)) {
      observer.note("residue", subject, "a skill that is a broken link");
      continue;
    }
    if (!isDirSafe(child) || !keep(child, name)) {
      continue;
    }
    yield* Effect.gen(function* () {
      const linked = yield* inspectLinkedCheckout(child);
      if (linked !== null && !linked.cleanCommitted) {
        observer.add(
          "loose_skill",
          subject,
          FactValue.WorkingCopy({ url: linked.url, within: linked.within }),
          null,
          Detail.FolderDetail({
            path: child,
            url: null,
            commit: null,
            within: null,
          }),
        );
        return;
      }
      const digest = yield* observer.roots.treeDigest(child, treeOptions);
      observer.add(
        "loose_skill",
        subject,
        FactValue.FileValue({ digest }),
        null,
        Detail.FolderDetail({
          path: child,
          url: linked?.url ?? null,
          commit: linked?.head ?? null,
          within: linked?.within ?? null,
        }),
      );
    }).pipe(
      Effect.catch((error) =>
        Effect.sync(() => {
          observer.unread(child, error, ["loose_skill"], [subject]);
        }),
      ),
    );
  }
});

export const observeTrees = Effect.fn("observeTrees")(function* (
  observer: Observer,
  trees: ReadonlyMap<string, string>,
  treeOptions?: TreeHashOptions,
) {
  for (const [plugin, rootDir] of trees.entries()) {
    yield* observer.roots.treeDigest(rootDir, treeOptions).pipe(
      Effect.tap((digest) =>
        Effect.sync(() => {
          observer.add(
            "tree",
            plugin,
            FactValue.TreeValue({ digest }),
            observer.key("plugin", plugin),
          );
        }),
      ),
      Effect.catch((error) =>
        Effect.sync(() => {
          const barred = barredStep(error, rootDir);
          const isFile =
            barred === null &&
            fs.statSync(rootDir, { throwIfNoEntry: false })?.isFile() === true;
          const step = isFile ? STEPS.moveAside(rootDir) : barred;
          observer.unread(
            rootDir,
            step === null ? error : withStep(errorMessage(error), step),
            ["tree"],
            [plugin],
          );
        }),
      ),
    );
  }
});
