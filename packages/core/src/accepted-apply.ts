// The write side of the accepted installations, as accepted_installations.py has it: prepare stages
// each release a sync installs and checks what it would replace, and apply puts the release in place
// and keeps its receipt. Receipts, work folders and version folders keep that engine's on-disk form,
// so either engine can finish or take over what the other left. A refused or failed step leaves the
// replacement recorded as pending, and the next sync finishes it or takes it over.
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { decodeJson, writeAtomicFileSync } from "@dotfiles/platform";
import { Option, Schema } from "effect";
import {
  alignedCatalog,
  digestOf,
  isCatalogued,
  isClaudeCache,
  ownWork,
  resolveOwnWork,
  resolvePendingWork,
} from "./accepted-installations.ts";
import type {
  AcceptedInstallations,
  AcceptedRecord,
  Artifact,
  ArtifactKind,
  EditedFolder,
  PendingRecord,
  Read,
  Receipt,
  Stop,
} from "./accepted-installations.ts";
import { resolveLoadedDir } from "./claude-host.ts";
import type { LoadedPlugin } from "./codex-host.ts";
import { patchFields } from "./configuration.ts";
import { isInstallManaged } from "./description.ts";
import {
  bytesDigest,
  canonicalJsonDigest,
  errorMessage,
  factKeyId,
  isLeftAlone,
  isPlainRecord,
  stringifyCanonicalJson,
  versionFolder,
} from "./host-state.ts";
import type { Host, Observation } from "./host-state.ts";
import {
  ABSENT,
  CLAUDE_RUNTIME_MARKERS,
  ConcurrentEditError,
  bindings,
  codexVersionImage,
  contents,
  exists,
  fieldsImageOf,
  image,
  imageDigest,
  isDirectory,
  isFile,
  isLinked,
  isMissing,
  isOldPluginLink,
  same,
  samePath,
  treeEntries,
  unownedEntry,
} from "./installed-image.ts";
import type { Image } from "./installed-image.ts";
import { STEPS } from "./stop-steps.ts";
import {
  HELD_RETRIES,
  StillHeldError,
  errorCodeOf,
  stagingFolder,
  whileHeld,
} from "./portable.ts";
import type { HeldRetries } from "./portable.ts";
import { materialiseProjection } from "./projection-harness.ts";
import {
  compareCodePoints,
  encodeStrictUtf8,
  parseJson,
  stringifyJson,
} from "./json-io.ts";
import {
  BuildError,
  SourceUnreadError,
  unlessUnread,
} from "./recipe-builder.ts";
import type { BuiltTree, PackageBuilder } from "./recipe-builder.ts";
import {
  ChangedDuringWriteError,
  FilesError,
  copyTree,
  failureText,
  followed,
} from "./sync-files.ts";
import type { Files } from "./sync-files.ts";
import type { HostPlan } from "./host-plan.ts";

export { copyTree, failureText } from "./sync-files.ts";

// The manifests Codex 0.171.0-alpha.12 reads a plugin's version from: the root plugin.json when it
// names an Agent Plugins schema, otherwise the first of the other three.
const MANIFESTS = [
  "plugin.json",
  ".codex-plugin/plugin.json",
  ".claude-plugin/plugin.json",
  ".cursor-plugin/plugin.json",
] as const;
const AGENT_PLUGIN_SCHEMAS = "https://agent-plugins.org/schemas/";

const decodeBegun = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Array(Schema.String)),
  { onExcessProperty: "error" },
);

/** A move Windows refused: of the tree at path into its place, or, with into, of a plugin's stage into the new folder
 * into, which was then not created. The sync goes on, and the next one tries the move again. */
export class HeldMoveError extends Schema.TaggedError<
  HeldMoveError,
  { readonly brand: unique symbol }
>()("HeldMoveError", {
  message: Schema.String,
  path: Schema.String,
  into: Schema.NullOr(Schema.String),
  refusal: Schema.String,
  attempts: Schema.Finite,
  waited: Schema.Finite,
}) {
  static of(
    where: string,
    refusal: StillHeldError,
    into: string | null = null,
  ): HeldMoveError {
    return new HeldMoveError({
      message: `${where}: ${refusal.message}`,
      path: where,
      into,
      refusal: refusal.message,
      attempts: refusal.attempts,
      waited: refusal.waited,
    });
  }

  // The line a sync prints for it.
  // Not `line`: JavaScriptCore gives every Error instance an own `line` property, its source line.
  get notice(): string {
    const move = this.into === null ? "the move" : `its move to ${this.into}`;
    const outcome =
      this.into === null
        ? "this change waits, and the next pull tries it again"
        : `${this.into} was not created, the folder the app loads stays in use, and the next pull tries again`;
    return (
      `Move refused: ${this.path}: Windows refused ${move} on each of ${String(this.attempts)} tries over ` +
      `${String(this.waited)} seconds (${this.refusal}), as it does while a program holds a file in the ` +
      `folder being moved open, or while access rules forbid the move; ${outcome}`
    );
  }
}

/** A step a sync stops on: a host command or the builder said no, or a writer the plan needs was not given. */
export class ApplyError extends Schema.TaggedError<
  ApplyError,
  { readonly brand: unique symbol }
>()("ApplyError", { message: Schema.String }) {}

export interface PreparedArtifact {
  readonly artifact: Artifact;
  readonly target: Image;
  readonly before: unknown;
  readonly beforePath: string;
  readonly bindings: ReadonlyArray<unknown>;
  readonly destinationBefore: unknown;
  readonly pristine: Image | null;
  readonly source: string | null;
  readonly data: Uint8Array | null;
  // A replacement this sync finishes, recorded by an earlier run for this same release.
  readonly pending: PendingRecord | null;
  // A replacement this sync takes over for a newer release.
  readonly takenOver: PendingRecord | null;
  // The receipt and earlier folders prepare verified for an aligned build or a Codex cache.
  readonly receipt: Receipt | null;
  readonly retained: ReadonlyArray<readonly [string, Image]>;
  // The plugin's folders that hold something the engine can't account for, which apply copies aside.
  readonly aside: ReadonlyArray<readonly [string, unknown]>;
}

/** What only the AcceptedApply that prepared it can apply. */
export class PreparedToken {
  readonly #identity: string;
  constructor(identity: string) {
    this.#identity = identity;
  }
  get identity(): string {
    return this.#identity;
  }
}

/** Why each of these packages, or projections by their identity, waits: Git couldn't fetch what it is built from. */
export type UnreadSources = ReadonlyMap<string, SourceUnreadError>;

/** The line that a sync prints for each of them. */
export const unreadNotices = (unread: UnreadSources): ReadonlyArray<string> =>
  Array.from(
    unread,
    ([waiting, { url, message }]) =>
      `Source not read: ${waiting} from ${url} waits, and the next pull tries again: ${message}`,
  );

export interface Prepared {
  readonly artifacts: ReadonlyArray<PreparedToken>;
  readonly unread: UnreadSources;
  readonly built: Readonly<Record<string, BuiltTree>>;
  readonly claude: Readonly<Record<string, BuiltTree>>;
  readonly catalogs: ReadonlyMap<string, Uint8Array | null>;
}

// The builds of the packages that a sync needs, by package, Claude Code plugin and role.
interface Releases {
  readonly built: Readonly<Record<string, BuiltTree>>;
  readonly claude: Readonly<Record<string, BuiltTree>>;
  readonly roles: Readonly<Record<string, Uint8Array>>;
}

const releaseOf = (
  { key, entry }: Artifact,
  { built, claude }: Releases,
): BuiltTree | undefined =>
  (key?.host ?? "codex") === "codex"
    ? built[entry?.name ?? ""]
    : claude[key?.subject ?? ""];

/** What comes out of one package's build. */
const RELEASED_KINDS: ReadonlySet<ArtifactKind> = new Set([
  "plugin",
  "directory",
  "role",
]);

const BUILT_KINDS: ReadonlySet<ArtifactKind> = new Set([
  ...RELEASED_KINDS,
  "opencode",
  "antigravity",
]);

// What prepare has built and checked before the runtime configuration is validated.
export interface Draft {
  readonly unread: UnreadSources;
  readonly prepared: ReadonlyArray<PreparedArtifact>;
  readonly built: Readonly<Record<string, BuiltTree>>;
  readonly claude: Readonly<Record<string, BuiltTree>>;
  readonly catalogs: ReadonlyMap<string, Uint8Array | null>;
}

/** Installs a plugin with the host's own command. */
export type NativeInstall = (host: Host, identity: string) => void;
/** Names source, or the release when null, as the plugin's source in the personal catalog. */
export type CatalogPoint = (identity: string, source: string | null) => void;

export type SyncWarning = (line: string, kind?: "edited-backup") => void;

export interface ApplyOptions {
  // Where a step's notes go, a line each, as Python prints them to stderr.
  readonly warn?: SyncWarning | undefined;
  readonly held?: HeldRetries | undefined;
}

interface MovedEdit {
  readonly edit: EditedFolder;
  readonly to: string;
  pending?: PendingRecord;
  interruptedSource?: string;
}

type Fields = Record<string, unknown>;
type Mutable<T> = { -readonly [K in keyof T]: T[K] };

// A ConcurrentEdit or an OSError, which apply answers by putting the replaced tree back.
export function isWriteFailure(error: unknown): boolean {
  return (
    error instanceof ConcurrentEditError ||
    error instanceof ChangedDuringWriteError ||
    error instanceof HeldMoveError ||
    error instanceof StillHeldError ||
    error instanceof FilesError ||
    errorCodeOf(error) !== ""
  );
}

function removeTree(target: string): void {
  fs.rmSync(target, { recursive: true, force: true });
}

function utf8Json(data: Uint8Array): unknown {
  return parseJson(
    new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(data),
  );
}

// Each manifest Codex may read a plugin's version from given that version.
function versioned(tree: string, version: string): void {
  let written = 0;
  for (const relative of MANIFESTS) {
    const manifestPath = path.join(tree, ...relative.split("/"));
    if (isLinked(manifestPath) || !isFile(manifestPath)) {
      continue;
    }
    let manifest: unknown;
    try {
      manifest = utf8Json(fs.readFileSync(manifestPath));
    } catch (error) {
      throw new BuildError({
        message: `${manifestPath}: not a JSON manifest: ${failureText(error)}`,
      });
    }
    if (!isPlainRecord(manifest)) {
      throw new BuildError({ message: `${manifestPath}: not a JSON object` });
    }
    const schema = manifest["$schema"];
    if (
      relative === "plugin.json" &&
      !(typeof schema === "string" && schema.startsWith(AGENT_PLUGIN_SCHEMAS))
    ) {
      continue;
    }
    manifest["version"] = version;
    fs.writeFileSync(
      manifestPath,
      encodeStrictUtf8(`${stringifyJson(manifest, 2)}\n`),
    );
    written += 1;
  }
  if (written === 0) {
    throw new BuildError({
      message: `${tree}: no manifest for Codex to read the version from`,
    });
  }
}

// Whether a tree is the expected one, whole or with entries gone, as a removal that stopped part-way
// leaves it.
function remnant(actual: Image, expected: unknown): boolean {
  if (actual.kind !== "tree" || !isPlainRecord(expected)) {
    return false;
  }
  const entries = treeEntries(expected);
  return (
    expected["kind"] === "tree" &&
    Object.entries(actual.entries).every(([entry, value]) =>
      same(entries[entry] ?? null, value),
    )
  );
}

// Whether a stage holds the target or a copy of it that stopped part-way: each file whole, or a start
// of its source's bytes.
function unfinishedStage(
  found: Image,
  target: Image,
  stage: string,
  source: string,
): boolean {
  if (found.kind !== "tree" || target.kind !== "tree") {
    return false;
  }
  return Object.entries(found.entries).every(([entry, value]) => {
    const wanted = target.entries[entry];
    if (same(wanted ?? null, value)) {
      return true;
    }
    if (value.kind !== "file" || wanted?.kind !== "file") {
      return false;
    }
    const parts = entry.split("/");
    const full = fs.readFileSync(path.join(source, ...parts));
    const start = fs.readFileSync(path.join(stage, ...parts));
    return full.subarray(0, start.byteLength).equals(start);
  });
}

function directoryBaselines(receipt: Receipt | null): ReadonlyArray<unknown> {
  return receipt?.accepted ? [receipt.accepted.image] : [];
}

function rebound(recorded: ReadonlyArray<unknown>): ReadonlyArray<unknown> {
  return bindings(
    recorded.map((binding) => {
      const bound = isPlainRecord(binding) ? binding["path"] : undefined;
      if (typeof bound !== "string") {
        throw new ApplyError({
          message: "A path binding of the installation names no path",
        });
      }
      return bound;
    }),
  );
}

/** The write side of a device's accepted installations, for one sync. Leaving it with close() removes the trees
 * prepare staged. */
export class AcceptedApply {
  readonly owner: AcceptedInstallations;
  private readonly prepared = new Map<PreparedToken, PreparedArtifact>();
  // The plugins this sync has still to install with the host's own command.
  private installing = new Set<string>();
  private readonly staged: Array<string> = [];
  private readonly moved = new Map<string, MovedEdit>();
  private refusedMove: StillHeldError | null = null;
  private readonly warn: SyncWarning;
  private readonly held: HeldRetries;

  constructor(owner: AcceptedInstallations, options?: ApplyOptions) {
    this.owner = owner;
    this.warn =
      options?.warn ??
      ((line) => {
        process.stderr.write(`${line}\n`);
      });
    this.held = options?.held ?? HELD_RETRIES;
  }

  close(): void {
    for (const folder of this.staged.splice(0).reverse()) {
      removeTree(folder);
    }
  }

  private get roots() {
    return this.owner.roots;
  }

  // Check again after building, immediately before the move. A moved folder can be
  // restored only while both its receipt and its bytes are still accounted for.
  moveEdit(edit: EditedFolder, to: string): void {
    const { artifact, receipt, actual } = edit;
    if (
      !same(this.owner.receipt(artifact)?.stored ?? null, receipt.stored) ||
      !same(this.read(artifact), actual)
    ) {
      throw new ConcurrentEditError({
        problem: `Edited folder changed before backup: ${artifact.current}`,
        step: STEPS.pullAgain(),
      });
    }
    fs.renameSync(artifact.current, to);
    this.moved.set(artifact.identity, { edit, to });
  }

  // Unwind partial moves and unstarted replacements under the lock. A completed
  // install can be in a different version folder, leaving the old path vacant.
  // returning runs right before a folder goes back to its place.
  finishEdits(
    failed: boolean,
    report: (from: string, to: string) => void,
    returning: (folder: string) => void = () => {},
  ): void {
    for (const move of [...this.moved.values()].reverse()) {
      const from = move.edit.artifact.current;
      if (failed) {
        try {
          if (this.restoreEdit(move, returning)) continue;
        } catch (error) {
          this.warn(
            `Could not restore ${from} from ${move.to}: ${failureText(error)}`,
          );
        }
      }
      report(from, move.to);
    }
  }

  private ownsReceipt({
    edit: { artifact, receipt },
    pending,
  }: MovedEdit): boolean {
    const expected =
      pending === undefined
        ? receipt.stored
        : {
            schema: 1,
            identity: artifact.identity,
            accepted: receipt.accepted,
            pending,
          };
    return same(this.owner.receipt(artifact)?.stored ?? null, expected);
  }

  private restoreEdit(
    move: MovedEdit,
    returning: (folder: string) => void,
  ): boolean {
    const {
      edit: { artifact, receipt, actual },
      to,
      pending,
    } = move;
    const from = artifact.current;
    const vacant = () =>
      fs.lstatSync(from, { throwIfNoEntry: false }) === undefined;
    if (
      !vacant() ||
      !this.ownsReceipt(move) ||
      !same(this.read(artifact, to), actual)
    ) {
      return false;
    }
    if (pending !== undefined) {
      // The skill was absent only because this run moved it. Its new pending
      // receipt would reject the restored edit on every subsequent pull.
      if (
        !same(pending.bindings, rebound(pending.bindings)) ||
        this.owner.stopped(artifact, pending) !== "unstarted"
      ) {
        return false;
      }
      const staged = image(pending.staged);
      if (!isMissing(staged) && !same(staged, pending.target.image)) {
        // A prefix is evidence of a short write only if our copy actually failed.
        const source = move.interruptedSource;
        if (source === undefined) return false;
        const target = this.owner.target(artifact, source, null);
        if (
          !same(target, pending.target.image) ||
          !unfinishedStage(staged, target, pending.staged, source)
        ) {
          return false;
        }
      }
      // A short write may have filled the disk. Release only this verified
      // stage before writing back the pre-move receipt.
      this.removeWork(artifact, from, pending.staged, staged);
      this.writeReceipt(artifact, receipt.stored);
    }
    if (!vacant()) return false;
    if (artifact.kind === "plugin") returning(from);
    fs.renameSync(to, from);
    return true;
  }

  private read(artifact: Artifact, where?: string): Image {
    return this.owner.read(artifact, where);
  }

  // The staged source the personal catalog names for a Codex plugin: its accepted record's, while that
  // source and the folder the record names are intact. Null for the release, where the record names no
  // source, where either changed, and while this sync has still to install the plugin with `codex
  // plugin add`, which installs whatever the catalog names.
  catalogSource(identity: string): string | null {
    const record = this.installing.has(identity)
      ? null
      : this.owner.accepted(identity);
    const source = record?.source ?? null;
    if (record === null || source === null) {
      return null;
    }
    try {
      if (
        same(image(source.path), source.image) &&
        [record.image, source.image].some((held) =>
          same(image(record.path), held),
        )
      ) {
        return source.path;
      }
    } catch (error) {
      if (!isWriteFailure(error)) {
        throw error;
      }
    }
    return null;
  }

  // Whether this sync names the plugin's catalog source itself once the plugin's folder is in place,
  // which it does for each plugin it applies without `codex plugin add`.
  namesLater(identity: string): boolean {
    return (
      !this.installing.has(identity) &&
      [...this.prepared.values()].some(
        (item) => item.artifact.identity === identity,
      )
    );
  }

  // The plan cannot see a new plugin's exact bytes until the builder applies the host overlay.
  needsBackup(edit: EditedFolder, builder: PackageBuilder): boolean {
    if (!edit.upgrade) return true;
    const { artifact, actual } = edit;
    return !this.incomingImages(artifact, builder).some((known) =>
      same(actual, known),
    );
  }

  private incomingImages(artifact: Artifact, builder: PackageBuilder) {
    const name = artifact.entry?.name ?? "";
    const pkg = this.owner.setup.packages[name];
    if (pkg === undefined) {
      throw new BuildError({ message: `The setup has no package ${name}` });
    }
    const { pristine, source } = this.pluginSource(
      artifact,
      builder,
      builder.codex(pkg),
    );
    return [pristine, this.owner.target(artifact, source, null)];
  }

  // Moving even one folder can expose a different version to Codex. Check every
  // affected plugin, including a clean upgrade alongside an edited loose skill.
  checkBeforeMoves(
    plan: HostPlan,
    edits: ReadonlyArray<EditedFolder>,
    builder: PackageBuilder,
  ): void {
    const changing = new Set(
      plan.changes.flatMap(({ key }) =>
        key?.host === "codex" && key.surface === "tree" ? [key.subject] : [],
      ),
    );
    for (const artifact of this.owner.artifacts(plan.observations)) {
      if (artifact.kind !== "plugin" || artifact.key?.host !== "codex")
        continue;
      const edit = edits.find(
        (item) => item.artifact.identity === artifact.identity,
      );
      if (!edit && !changing.has(artifact.key.subject)) continue;
      const accepted = this.owner.receipt(artifact)?.accepted ?? null;
      this.checkedVersions(
        artifact,
        accepted,
        () => this.incomingImages(artifact, builder),
        edit,
      );
    }
  }

  // The build of a plugin, once it is the tree that the lock names.
  private lockedBuild(
    artifact: Artifact,
    builder: PackageBuilder,
    release: BuiltTree | undefined,
  ): BuiltTree {
    const name = artifact.entry?.name ?? "";
    const host = artifact.key?.host ?? "codex";
    if (release === undefined) {
      throw new BuildError({
        message: `The release has no ${host} build of ${artifact.key?.subject ?? name}`,
      });
    }
    if (
      builder.roots.treeDigestSync(release.root) !==
      this.owner.setup.lock[name]?.trees[host]?.digest
    ) {
      throw new BuildError({
        message: `Prepared plugin differs from its pinned tree: ${artifact.identity}: ${release.root}`,
      });
    }
    return release;
  }

  // A role's bytes, once they are what the lock names.
  private lockedRole(
    artifact: Artifact,
    builder: PackageBuilder,
    { roles }: Releases,
  ): Uint8Array {
    const subject = artifact.key?.subject ?? "";
    const role = roles[subject];
    if (role === undefined) {
      throw new BuildError({
        message: `The release has no agent definition ${subject}`,
      });
    }
    if (
      bytesDigest(builder.roots.neutralBytes(role)) !==
      digestOf(artifact.expected)
    ) {
      throw new BuildError({
        message: `Prepared role differs from its lock: ${artifact.identity}`,
      });
    }
    return role;
  }

  private projection(
    artifact: Artifact,
    builder: PackageBuilder,
    destination: string,
  ): void {
    const plan =
      artifact.kind === "opencode"
        ? this.owner.opencode
        : this.owner.antigravity;
    if (plan === null) {
      throw new ApplyError({
        message: `${artifact.identity}: no projection plan`,
      });
    }
    materialiseProjection({ plan, builder, destination });
  }

  private pluginSource(
    artifact: Artifact,
    builder: PackageBuilder,
    built: BuiltTree | undefined,
  ): { readonly pristine: Image; readonly source: string } {
    const name = artifact.entry?.name ?? "";
    const release = this.lockedBuild(artifact, builder, built);
    const pristine = image(release.root);
    if (artifact.kind === "directory") {
      return { pristine, source: release.root };
    }
    const source = path.join(this.stage(`${name}-`), "tree");
    copyTree(release.root, source);
    this.overlay(builder, artifact, source);
    return { pristine, source };
  }

  private releases(
    needed: ReadonlyArray<Artifact>,
    builder: PackageBuilder,
    packages: Iterable<string> = [],
    /** Gathers the packages whose source can't be fetched. Without it, the first one stops the build. */
    unread?: Map<string, SourceUnreadError>,
  ): Releases {
    const setup = this.owner.setup;
    const names = new Set(packages);
    for (const artifact of needed) {
      if (artifact.entry !== null && RELEASED_KINDS.has(artifact.kind)) {
        names.add(artifact.entry.name);
      }
    }
    const built: Record<string, BuiltTree> = {};
    const claude: Record<string, BuiltTree> = {};
    const roles: Record<string, Uint8Array> = {};
    for (const name of [...names].sort(compareCodePoints)) {
      const pkg = setup.packages[name];
      if (
        pkg === undefined ||
        pkg.source === null ||
        ![pkg.codex, pkg.claude].some(
          (placement) =>
            placement !== null && placement.installs.some(isInstallManaged),
        )
      ) {
        continue;
      }
      const build = () => builder.codex(pkg);
      // Nothing would stand in the place of an edited copy that this run has moved away. A stop puts that copy back.
      const isVacant = needed.some(
        ({ entry, identity }) =>
          entry?.name === name && this.moved.has(identity),
      );
      const release =
        unread === undefined || isVacant ? build() : unlessUnread(build);
      if (release instanceof SourceUnreadError) {
        unread?.set(name, release);
        continue;
      }
      built[name] = release;
      Object.assign(claude, builder.claude(pkg, release));
      if (pkg.codex?.installs.some((install) => install.enabled) === true) {
        Object.assign(roles, builder.roles(pkg, release));
      }
    }
    return { built, claude, roles };
  }

  // prepare up to the runtime configuration's validation: each artifact that is not in step built,
  // staged and checked against what it would replace.
  draft(
    observations: Readonly<Partial<Record<Host, Observation>>>,
    builder: PackageBuilder,
    packages: Iterable<string> = [],
  ): Draft {
    const artifacts = this.owner.artifacts(observations);
    const needed: Array<Artifact> = [];
    for (const artifact of artifacts) {
      const { key } = artifact;
      if (key !== null && isLeftAlone(observations[key.host], key)) {
        continue;
      }
      const outcome = this.owner.assess(artifact);
      if (outcome.kind === "local-edit") {
        throw new ConcurrentEditError({
          problem: `${artifact.identity}: ${outcome.detail}`,
          step: outcome.step,
        });
      }
      if (outcome.kind !== null) {
        needed.push(artifact);
      }
    }
    const catalogs = new Map<string, Uint8Array | null>();
    if (artifacts.some((artifact) => artifact.kind === "directory")) {
      const catalog = alignedCatalog(this.roots);
      catalogs.set(catalog, contents(catalog));
    }
    const unread = new Map<string, SourceUnreadError>();
    const releases = this.releases(needed, builder, packages, unread);
    const prepared: Array<PreparedArtifact> = [];
    for (const artifact of needed) {
      if (
        RELEASED_KINDS.has(artifact.kind) &&
        unread.has(artifact.entry?.name ?? "")
      ) {
        continue;
      }
      let source: string | null = null;
      let data = artifact.data;
      let pristine: Image | null = null;
      if (artifact.kind === "plugin" || artifact.kind === "directory") {
        ({ pristine, source } = this.pluginSource(
          artifact,
          builder,
          releaseOf(artifact, releases),
        ));
      } else if (
        artifact.kind === "opencode" ||
        artifact.kind === "antigravity"
      ) {
        const tree = path.join(this.stage(`${artifact.kind}-`), "tree");
        const stopped = unlessUnread(() => {
          this.projection(artifact, builder, tree);
        });
        if (stopped instanceof SourceUnreadError) {
          unread.set(artifact.identity, stopped);
          continue;
        }
        source = tree;
      } else if (artifact.kind === "role") {
        data = this.lockedRole(artifact, builder, releases);
      } else if (artifact.kind === "loose") {
        source = this.owner.looseSource(artifact);
      }
      prepared.push(this.prepareArtifact(artifact, source, data, pristine));
    }
    const { built, claude } = releases;
    return { prepared, built, claude, catalogs, unread };
  }

  // The rest of prepare, once the runtime configuration validated: the prepared artifacts this owner
  // alone can apply, checked once more.
  admit(draft: Draft): Prepared {
    const tokens = draft.prepared.map((item) => {
      const token = new PreparedToken(item.artifact.identity);
      this.prepared.set(token, item);
      return token;
    });
    this.installing = new Set(
      draft.prepared
        .filter((item) => item.artifact.native)
        .map((item) => item.artifact.identity),
    );
    const result: Prepared = {
      artifacts: tokens,
      built: draft.built,
      claude: draft.claude,
      catalogs: draft.catalogs,
      unread: draft.unread,
    };
    this.preflight(result);
    return result;
  }

  // prepare's checks against the accepted receipts, with nothing written, for each artifact whose
  // target needs no build: rules and configurations.
  rehearse(observations: Readonly<Partial<Record<Host, Observation>>>): void {
    for (const artifact of this.owner.artifacts(observations)) {
      if (
        artifact.kind !== "file" &&
        artifact.kind !== "fields" &&
        artifact.kind !== "retired-file"
      ) {
        continue;
      }
      const outcome = this.owner.assess(artifact);
      if (outcome.kind === "local-edit") {
        throw new ConcurrentEditError({
          problem: `${artifact.identity}: ${outcome.detail}`,
          step: outcome.step,
        });
      }
      if (outcome.kind !== null) {
        this.prepareArtifact(artifact, null, artifact.data, null);
      }
    }
  }

  // What this device has not accepted yet of everything that a sync builds. Only the receipts are read, because what
  // the installed folders hold is the plan's to compare.
  unbuilt(
    observations: Readonly<Partial<Record<Host, Observation>>>,
  ): ReadonlyArray<Artifact> {
    return this.owner
      .artifacts(observations)
      .filter(
        (artifact) =>
          BUILT_KINDS.has(artifact.kind) &&
          !(
            artifact.key !== null &&
            isLeftAlone(observations[artifact.key.host], artifact.key)
          ) &&
          this.owner.receipt(artifact)?.accepted?.intent !== artifact.intent,
      );
  }

  // prepare's builds, compared with the lock and written only to the builder's own folder.
  rehearseBuilds(
    needed: ReadonlyArray<Artifact>,
    builder: PackageBuilder,
  ): void {
    const releases = this.releases(needed, builder);
    for (const artifact of needed) {
      const { kind, key, entry } = artifact;
      if (kind === "role") {
        this.lockedRole(artifact, builder, releases);
      } else if (kind === "opencode" || kind === "antigravity") {
        this.projection(
          artifact,
          builder,
          path.join(builder.directory, "projections", kind),
        );
      } else {
        const { root } = this.lockedBuild(
          artifact,
          builder,
          releaseOf(artifact, releases),
        );
        const pkg = this.owner.setup.packages[entry?.name ?? ""];
        if (kind === "plugin" && pkg !== undefined && key !== null) {
          builder.overlay(pkg, key.host, key.subject, root);
        }
      }
    }
  }

  private stage(prefix: string): string {
    const scratch = path.join(this.roots.engine, ".sync", "accepted-images");
    fs.mkdirSync(scratch, { recursive: true });
    const folder = stagingFolder(prefix, scratch);
    this.staged.push(folder);
    return folder;
  }

  private overlay(
    builder: PackageBuilder,
    artifact: Artifact,
    source: string,
  ): void {
    const name = artifact.entry?.name ?? "";
    const pkg = this.owner.setup.packages[name];
    const key = artifact.key;
    if (pkg === undefined || key === null) {
      return;
    }
    for (const write of builder.overlay(pkg, key.host, key.subject, source)) {
      if (write.before === write.after) {
        continue;
      }
      if (write.after === null) {
        fs.rmSync(write.path, { force: true });
      } else {
        fs.mkdirSync(path.dirname(write.path), { recursive: true });
        fs.writeFileSync(write.path, write.after);
      }
    }
  }

  private prepareArtifact(
    candidate: Artifact,
    source: string | null,
    data: Uint8Array | null,
    pristine: Image | null,
  ): PreparedArtifact {
    const { artifact, receipt } = this.owner.resolveArtifact(candidate);
    const target = this.owner.target(artifact, source, data);
    const pending = receipt?.pending ?? null;
    let accepted = receipt?.accepted ?? null;
    let read: Read = (where) => this.read(artifact, where);
    let verified: ReadonlyArray<readonly [string, unknown]> = [];
    const base = {
      artifact,
      target,
      pristine,
      source,
      data,
      pending: null,
      takenOver: null,
      receipt: null,
      retained: [],
      aside: [],
    };
    const current = bindings([...artifact.aliases, artifact.current]);
    if (artifact.kind === "directory") {
      const retained = this.owner.directoryEvidence(artifact, receipt);
      verified = [target, ...directoryBaselines(receipt)].map(
        (known) => [artifact.current, known] as const,
      );
      const before = this.owner.baseline(artifact, accepted, read, verified);
      const destination = read(artifact.destination);
      if (!isMissing(destination) && !same(destination, target)) {
        throw new ConcurrentEditError({
          problem: `Immutable aligned build was edited: ${artifact.destination}`,
          step: STEPS.moveBuild(artifact.destination),
        });
      }
      return {
        ...base,
        before,
        beforePath: artifact.current,
        bindings: current,
        destinationBefore: destination,
        receipt,
        retained,
      };
    }
    if (artifact.kind === "plugin") {
      // The folder the host loads stays as it is, but the host stops loading it, so it has to hold what
      // the receipt, the pinned release or the target put there, the copy Codex makes of the catalog
      // source the receipt names, or the image its engine-made name was made for. What else a folder of
      // Claude Code's or an older one of Codex's holds is copied to the backup first.
      const known: Array<readonly [string, unknown]> = [
        [artifact.current, pristine],
        [artifact.current, target],
      ];
      if (accepted?.source) {
        known.push([accepted.path, accepted.source.image]);
      }
      const { versions: retained, unverified } =
        artifact.key?.host === "codex"
          ? this.checkedVersions(artifact, accepted, () => [pristine, target])
          : { versions: [], unverified: [] };
      known.push(...retained);
      const before = this.owner.baseline(artifact, accepted, read, known);
      const aside: Array<readonly [string, unknown]> = [...unverified];
      if (!this.owner.accountedFor(artifact, accepted, before, known)) {
        aside.push([artifact.current, before]);
      }
      const beside = this.owner.besideCurrent(artifact);
      if (beside !== null) {
        aside.push(beside);
      }
      return {
        ...base,
        receipt,
        retained,
        before,
        aside,
        beforePath: artifact.current,
        bindings: current,
        destinationBefore: read(artifact.destination),
      };
    }
    if (pending !== null && receipt !== null) {
      const state = this.owner.stopped(artifact, pending);
      if (
        state !== "lost" &&
        pending.target.intent === artifact.intent &&
        same(pending.target.image, target)
      ) {
        this.owner.knownPending(artifact, pending);
        return {
          ...base,
          before: pending.before,
          beforePath: pending.before_path,
          bindings: pending.bindings,
          destinationBefore: pending.destination_before,
          pending,
        };
      }
      if (state === null) {
        throw this.owner.unknownPartial(artifact, pending);
      }
      ({ accepted, read, verified } = this.owner.takenOver(
        artifact,
        receipt,
        pending,
        state,
      ));
    }
    const { start, atTarget } = this.owner.before(
      artifact,
      target,
      accepted,
      read,
      verified,
    );
    return {
      ...base,
      before: start,
      beforePath: artifact.current,
      bindings: current,
      destinationBefore: atTarget,
      takenOver: pending,
    };
  }

  // 'codex plugin add' can remove every sibling, not just the loaded folder.
  private cacheVersions(
    artifact: Artifact,
  ): ReadonlyArray<readonly [string, Image]> {
    const root = path.dirname(artifact.destination);
    try {
      const stat = fs.lstatSync(root, { throwIfNoEntry: false });
      if (stat === undefined) return [];
      if (!stat.isDirectory()) {
        throw new ConcurrentEditError({
          problem: `Unverified plugin cache preserved: ${root}`,
          step: STEPS.moveAside(root),
        });
      }
      return fs
        .readdirSync(root)
        .sort(compareCodePoints)
        .map((name) => path.join(root, name))
        .filter((where) => !isOldPluginLink(where))
        .map((where) => [where, codexVersionImage(where)] as const);
    } catch (error) {
      if (error instanceof ConcurrentEditError) throw error;
      throw new ConcurrentEditError({
        problem: `Could not verify plugin cache ${root}: ${errorMessage(error)}`,
        step: STEPS.fixNamed(),
      });
    }
  }

  /** The plugin's version folders in Codex's cache, and those of them that hold something no sync put there. The backup has
   * to hold a copy of each of these before an install. Throws where the one that Codex loads is such a folder. */
  private checkedVersions(
    artifact: Artifact,
    accepted: AcceptedRecord | null,
    incoming: () => ReadonlyArray<Image | null>,
    edit?: EditedFolder,
  ): {
    readonly versions: ReadonlyArray<readonly [string, Image]>;
    readonly unverified: ReadonlyArray<readonly [string, Image]>;
  } {
    const versions = this.cacheVersions(artifact);
    const begun = this.begunInstall(artifact);
    const unverified = versions.filter(([where, actual]) => {
      const current = samePath(where, artifact.current);
      if (current && edit && same(actual, edit.actual)) return false;
      if (accepted && this.recordedVersion(where, actual, accepted)) {
        return false;
      }
      // A sync that was killed before it saved its receipt left this one.
      if (begun.has(imageDigest(actual))) return false;
      if (
        (current || samePath(where, artifact.destination)) &&
        incoming().some((known) => same(actual, known))
      ) {
        return false;
      }
      // Once this sync has moved an edited folder to the backup, Codex would load the one before it.
      if (current && !this.moved.has(artifact.identity)) {
        throw new ConcurrentEditError({
          problem: `Unverified cached version preserved: ${where}, from which a running Codex session can still read its skills`,
          step: STEPS.moveAside(where),
        });
      }
      return true;
    });
    return { versions, unverified };
  }

  // The digests of what a native install puts in Codex's cache, written before it runs and removed once the receipt names
  // the result. Not in the receipt, because one that accepts nothing yet is refused.
  private begunPath(artifact: Artifact): string {
    return path.join(
      path.dirname(this.owner.directory),
      "installing",
      path.basename(this.owner.receiptPath(artifact.identity)),
    );
  }

  private begunInstall(artifact: Artifact): ReadonlySet<string> {
    const data = contents(this.begunPath(artifact));
    return new Set(
      data === null
        ? []
        : Option.getOrElse(
            decodeBegun(new TextDecoder().decode(data)),
            () => [],
          ),
    );
  }

  private beginInstall({ artifact, pristine, target }: PreparedArtifact): void {
    // With those of an earlier install that was killed, whose folder can still be there.
    const digests = new Set([
      ...this.begunInstall(artifact),
      ...[pristine, target].flatMap((known) =>
        known === null ? [] : [imageDigest(known)],
      ),
    ]);
    writeAtomicFileSync(
      this.begunPath(artifact),
      stringifyCanonicalJson([...digests]),
      {
        mode: 0o600,
        dirMode: 0o700,
        runRename: (publish) => whileHeld(publish, undefined, this.held),
      },
    );
  }

  private recordedVersion(
    where: string,
    actual: Image,
    accepted: AcceptedRecord,
  ): boolean {
    if (!samePath(path.dirname(where), path.dirname(accepted.path)))
      return false;
    if (samePath(where, accepted.path)) {
      return (
        same(actual, accepted.image) ||
        same(actual, accepted.source?.image ?? null)
      );
    }
    if (accepted.cached_versions !== undefined) {
      return (
        accepted.cached_versions[path.basename(where)] === imageDigest(actual)
      );
    }
    // Older receipts carry only the pinned release behind the install overlay.
    // The lock omits Claude runtime markers; they are unowned in a Codex cache.
    const provenance = accepted.provenance;
    if (
      !isPlainRecord(provenance) ||
      canonicalJsonDigest(provenance) !== accepted.intent ||
      Object.keys(treeEntries(actual)).some(
        (name) =>
          name.split("/").includes(".in_use") ||
          path.basename(name) === ".orphaned_at",
      )
    ) {
      return false;
    }
    const lock = provenance["lock"];
    const trees = isPlainRecord(lock) ? lock["trees"] : null;
    const codex = isPlainRecord(trees) ? trees["codex"] : null;
    return (
      isPlainRecord(codex) &&
      path.basename(where) === codex["version"] &&
      this.roots.treeDigestSync(where) === codex["digest"]
    );
  }

  /** The Codex plugins that load the folder their receipt names, for OldPlugins. Any other one waits for its sync. */
  loadedPlugins({
    observations,
    changes,
  }: Pick<HostPlan, "observations" | "changes">): ReadonlyArray<LoadedPlugin> {
    const changing = new Set(
      changes.flatMap(({ key }) => (key?.host === "codex" ? key.subject : [])),
    );
    return this.owner.artifacts(observations).flatMap((artifact) => {
      const { key, current } = artifact;
      if (
        artifact.kind !== "plugin" ||
        key?.host !== "codex" ||
        !observations.codex?.details.has(
          factKeyId({ ...key, surface: "plugin" }),
        )
      ) {
        return [];
      }
      let receipt: Receipt | null;
      try {
        receipt = this.owner.receipt(artifact);
      } catch {
        // The plan names what is wrong with it.
        return [];
      }
      const accepted = receipt?.accepted ?? null;
      if (accepted === null || !samePath(accepted.path, current)) return [];
      return [
        {
          loaded: current,
          changing: changing.has(key.subject),
          complete: () => same(this.read(artifact, current), accepted.image),
          known: (version) => {
            try {
              return this.recordedVersion(
                version,
                codexVersionImage(version),
                accepted,
              );
            } catch {
              return false;
            }
          },
        },
      ];
    });
  }

  private checkNativeCache(prepared: PreparedArtifact): void {
    const { artifact, retained } = prepared;
    const receipt =
      this.moved.get(artifact.identity)?.edit.receipt ?? prepared.receipt;
    if (
      !same(
        this.owner.receipt(artifact)?.stored ?? null,
        receipt?.stored ?? null,
      )
    ) {
      throw new ConcurrentEditError({
        problem: `Plugin receipt changed after preparation: ${this.owner.receiptPath(artifact.identity)}`,
        step: STEPS.pullAgain(),
      });
    }
    const before = new Map(retained);
    const now = new Map(this.cacheVersions(artifact));
    for (const where of new Set([...before.keys(), ...now.keys()])) {
      if (!same(before.get(where) ?? null, now.get(where) ?? null)) {
        throw new ConcurrentEditError({
          problem: `Plugin cache changed after preparation: ${where}`,
          step: STEPS.pullAgain(),
        });
      }
    }
  }

  private settledRead(
    artifact: Artifact,
    stale: PendingRecord,
    state: Stop,
  ): Read {
    return (where) =>
      state === "aside" && samePath(where, stale.target.path)
        ? stale.swap_before
        : this.read(artifact, where);
  }

  // Whether a path still reads as it did when the sync prepared the artifact. For a Claude plugin, the
  // folder named after the pinned release's version may also have gone from missing to a copy of
  // exactly that release: once the sync pins the marketplace, Claude Code copies the release there on
  // its own, and the native install the sync runs next writes the same bytes there.
  private asPrepared(
    prepared: PreparedArtifact,
    where: string,
    before: unknown,
    read: Read,
  ): boolean {
    const now = read(where);
    return (
      same(now, before) ||
      (isClaudeCache(prepared.artifact) &&
        samePath(where, prepared.artifact.destination) &&
        isMissing(before) &&
        prepared.pristine !== null &&
        same(now, prepared.pristine))
    );
  }

  private check(prepared: PreparedArtifact): void {
    const artifact = prepared.artifact;
    const changed = (problem: string) =>
      new ConcurrentEditError({ problem, step: STEPS.pullAgain() });
    if (!same(prepared.bindings, rebound(prepared.bindings))) {
      throw changed(
        `Path binding changed after preparation: ${this.owner.named(artifact)}`,
      );
    }
    if (prepared.pending !== null) {
      this.owner.knownPending(artifact, prepared.pending);
    } else {
      let read: Read = (where) => this.read(artifact, where);
      if (prepared.takenOver !== null) {
        const state = this.owner.stopped(artifact, prepared.takenOver);
        if (state === null) {
          throw this.owner.unknownPartial(artifact, prepared.takenOver);
        }
        read = this.settledRead(artifact, prepared.takenOver, state);
      }
      if (!(
        this.asPrepared(prepared, prepared.beforePath, prepared.before, read) &&
        this.asPrepared(
          prepared,
          artifact.destination,
          prepared.destinationBefore,
          read,
        )
      )) {
        throw changed(
          `Changed after preparation: ${this.owner.named(artifact)}`,
        );
      }
    }
    if (
      prepared.source !== null &&
      !same(image(prepared.source), prepared.target)
    ) {
      throw changed(
        `Prepared source changed: ${artifact.identity}: ${prepared.source}`,
      );
    }
    if (
      artifact.kind === "directory" &&
      (!same(
        this.owner.receipt(artifact)?.stored ?? null,
        prepared.receipt?.stored ?? null,
      ) ||
        !same(
          this.owner.directoryEvidence(artifact, prepared.receipt),
          prepared.retained,
        ))
    ) {
      throw changed(
        `Aligned receipt evidence changed after preparation: ${artifact.identity}: ${this.owner.receiptPath(artifact.identity)}`,
      );
    }
  }

  preflight(prepared: Prepared): void {
    for (const [catalog, before] of prepared.catalogs) {
      const now = contents(catalog);
      if (
        !(now === null
          ? before === null
          : before !== null && Buffer.from(now).equals(before))
      ) {
        throw new ConcurrentEditError({
          problem: `Aligned catalog changed after preparation: ${catalog}`,
          step: STEPS.pullAgain(),
        });
      }
    }
    for (const token of prepared.artifacts) {
      this.check(this.resolve(token));
    }
  }

  private resolve(token: PreparedToken): PreparedArtifact {
    const found = this.prepared.get(token);
    if (found === undefined) {
      throw new ApplyError({
        message: "Only this owner can apply its verified preparation",
      });
    }
    return found;
  }

  // A receipt as accepted_installations._save writes it: sorted keys, compact, through a temporary file
  // that only the user may read.
  private save(
    artifact: Artifact,
    accepted: unknown,
    pending: unknown = null,
  ): void {
    this.writeReceipt(artifact, {
      schema: 1,
      identity: artifact.identity,
      accepted,
      pending,
    });
  }

  private writeReceipt(artifact: Artifact, value: unknown): void {
    const directory = this.owner.directory;
    fs.mkdirSync(path.dirname(directory), { recursive: true });
    fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
    const target = this.owner.receiptPath(artifact.identity);
    writeAtomicFileSync(target, stringifyCanonicalJson(value), {
      mode: 0o600,
      beforeRename: () => {
        const move = this.moved.get(artifact.identity);
        if (move && !this.ownsReceipt(move)) {
          throw new ConcurrentEditError({
            problem: `Receipt changed after backup: ${artifact.identity}: ${target}`,
            step: STEPS.pullAgain(),
          });
        }
      },
      runRename: (publish) => whileHeld(publish, undefined, this.held),
    });
  }

  apply(
    token: PreparedToken,
    files: Files,
    native?: NativeInstall,
    catalog?: CatalogPoint,
  ): void {
    let prepared = this.resolve(token);
    const artifact = prepared.artifact;
    if (artifact.kind === "directory") {
      this.directory(prepared);
      return;
    }
    this.check(prepared);
    if (artifact.kind === "plugin") {
      this.plugin(prepared, files, native, catalog);
      return;
    }
    if (prepared.takenOver !== null) {
      this.settle(artifact, prepared.takenOver);
      prepared = { ...prepared, takenOver: null };
    }
    const destination = artifact.destination;
    const record: Mutable<AcceptedRecord> = {
      path: destination,
      bindings: bindings(artifact.aliases),
      intent: artifact.intent,
      image: prepared.target,
      provenance: artifact.provenance,
    };
    const accepted = this.owner.receipt(artifact)?.accepted ?? null;
    const installed = this.read(artifact, destination);
    if (same(installed, prepared.target)) {
      this.accept(artifact, record, accepted, prepared.pending);
      return;
    }
    const handEdited = this.owner.handEdited(artifact, accepted, installed);
    if (handEdited) {
      const before = contents(destination);
      if (
        before === null ||
        installed.kind !== "file" ||
        bytesDigest(before) !== installed.sha256
      ) {
        throw new ConcurrentEditError({
          problem: `Content changed before backup: ${this.owner.named(artifact)}`,
          step: STEPS.pullAgain(),
        });
      }
      const copy = files.keepSync(destination, before);
      this.warn(
        `Hand edit backed up before the release replaces it: ${copy} holds what ${destination} held`,
        "edited-backup",
      );
    }
    const work = path.join(
      path.dirname(destination),
      `.sync-${path.basename(destination)}-${crypto.randomUUID().replaceAll("-", "")}`,
    );
    const pending: Mutable<PendingRecord> =
      prepared.pending !== null
        ? { ...prepared.pending }
        : {
            before: prepared.before,
            before_path: prepared.beforePath,
            bindings: prepared.bindings,
            destination_before: prepared.destinationBefore,
            target: record,
            staged: path.join(work, "staged"),
            displaced: path.join(work, "displaced"),
            swap_before: prepared.destinationBefore,
          };
    try {
      this.save(artifact, accepted, pending);
      const move = this.moved.get(artifact.identity);
      if (
        move &&
        artifact.kind === "loose" &&
        prepared.pending === null &&
        same(installed, ABSENT)
      ) {
        move.pending = pending;
      }
      this.check(prepared);
      const actual = this.owner.knownPending(artifact, pending);
      if (!same(actual, prepared.target)) {
        if (prepared.source !== null) {
          this.tree(prepared, prepared.source, pending, accepted, actual);
        } else {
          this.writeFile(prepared, actual, files);
        }
      }
    } catch (error) {
      if (!isWriteFailure(error)) {
        throw error;
      }
      this.tryPutBack(artifact, pending);
      if (handEdited) {
        this.restoreUnstartedFile(artifact, accepted, pending);
      }
      if (
        error === this.refusedMove &&
        this.refusedMove !== null &&
        this.pendingUnchanged(artifact, pending, prepared.target)
      ) {
        throw HeldMoveError.of(destination, this.refusedMove);
      }
      throw error instanceof ConcurrentEditError ||
        error instanceof ChangedDuringWriteError
        ? this.leftPending(artifact, pending, error)
        : error;
    }
    if (!same(this.read(artifact, destination), prepared.target)) {
      throw this.leftPending(artifact, pending, {
        problem: `Effective output failed verification: ${this.owner.named(artifact)}`,
        step: STEPS.pullAgain(),
      });
    }
    this.accept(artifact, record, accepted, pending);
  }

  // A stop after the receipt recorded the replacement as pending. The next pull finishes it, unless what
  // stands there now is neither the old content nor the new.
  private leftPending(
    artifact: Artifact,
    pending: PendingRecord,
    { problem, step }: { readonly problem: string; readonly step: string },
  ): ConcurrentEditError {
    const recovers = () => {
      try {
        return (
          this.owner.receipt(artifact)?.pending === null ||
          this.owner.stopped(artifact, pending) !== null
        );
      } catch {
        return true;
      }
    };
    return new ConcurrentEditError({
      problem,
      step: recovers()
        ? step
        : this.owner.unknownPartial(artifact, pending).step,
    });
  }

  private restoreUnstartedFile(
    artifact: Artifact,
    accepted: AcceptedRecord | null,
    pending: PendingRecord,
  ): void {
    try {
      const current = this.owner.receipt(artifact);
      if (
        current !== null &&
        same(current.accepted, accepted) &&
        same(current.pending, pending) &&
        same(pending.bindings, rebound(pending.bindings)) &&
        this.owner.stopped(artifact, pending) === "unstarted"
      ) {
        this.save(artifact, accepted);
      }
    } catch (error) {
      this.warn(
        `Pending replacement retained for ${artifact.identity}: ${failureText(error)}`,
      );
    }
  }

  private writeFile(
    prepared: PreparedArtifact,
    actual: Image,
    files: Files,
  ): void {
    const artifact = prepared.artifact;
    const destination = artifact.destination;
    if (artifact.kind === "retired-file") {
      const checkUnchanged = () => {
        this.check(prepared);
        if (
          actual.kind !== "file" ||
          !same(this.read(artifact, destination), actual)
        ) {
          throw new ConcurrentEditError({
            problem: `Changed before retirement: ${this.owner.named(artifact)}`,
            step: STEPS.pullAgain(),
          });
        }
      };
      checkUnchanged();
      const resolved = followed(destination);
      files.rememberSync(resolved);
      checkUnchanged();
      whileHeld(() => fs.unlinkSync(destination), checkUnchanged, this.held);
      files.changed.push(resolved);
      return;
    }
    if (!same(this.read(artifact, destination), actual)) {
      throw new ConcurrentEditError({
        problem: `Changed before write: ${this.owner.named(artifact)}`,
        step: STEPS.pullAgain(),
      });
    }
    const before = contents(destination);
    const fields = artifact.fields;
    const data =
      fields !== null
        ? patchFields(before, fields, artifact.syntax)
        : (prepared.data ?? new Uint8Array());
    let read: Image = ABSENT;
    if (fields !== null) {
      read = fieldsImageOf(
        before,
        fields.map(([fieldPath]) => fieldPath),
        artifact.syntax,
      );
    } else if (before !== null) {
      read = { kind: "file", sha256: bytesDigest(before) };
    }
    if (!same(read, actual)) {
      throw new ConcurrentEditError({
        problem: `Content changed before write: ${this.owner.named(artifact)}`,
        step: STEPS.pullAgain(),
      });
    }
    files.writeSync(destination, data, before);
  }

  private accept(
    artifact: Artifact,
    record: Fields,
    accepted: AcceptedRecord | null,
    pending: PendingRecord | null,
  ): void {
    let changed: string | null = null;
    const displaced = pending?.displaced ?? null;
    if (pending !== null && displaced !== null && exists(displaced)) {
      try {
        if (!same(this.read(artifact, displaced), pending.swap_before)) {
          changed = "its tree is not the one its receipt holds";
        }
      } catch (error) {
        if (!isWriteFailure(error)) {
          throw error;
        }
        changed = problemOf(error);
      }
      if (changed === null) {
        record["backup"] = pending.displaced;
        record["backup_image"] = pending.swap_before;
      } else {
        this.warn(
          `Work folder left in place: ${path.dirname(displaced)}: the tree moved aside changed: ${changed}`,
        );
      }
    } else if (
      pending === null &&
      accepted !== null &&
      truthy(accepted.backup) &&
      accepted.path === record["path"] &&
      same(accepted.image, record["image"])
    ) {
      if ("backup" in accepted) {
        record["backup"] = accepted.backup;
      }
      if ("backup_image" in accepted) {
        record["backup_image"] = accepted.backup_image;
      }
    }
    const recordPath = String(record["path"]);
    if (
      pending !== null &&
      !("backup" in record) &&
      !(
        changed !== null &&
        displaced !== null &&
        ownWork(recordPath, displaced)
      )
    ) {
      this.discard(artifact, pending);
    }
    if (
      accepted !== null &&
      truthy(accepted.backup) &&
      accepted.backup !== record["backup"]
    ) {
      this.removeWork(
        artifact,
        accepted.path,
        accepted.backup ?? "",
        accepted.backup_image ?? null,
      );
    }
    this.save(artifact, record);
  }

  // Remove the work folder of a replacement a newer release took over or that moved nothing aside,
  // before its receipt stops naming it.
  private discard(artifact: Artifact, stale: PendingRecord): void {
    const work = path.dirname(stale.staged);
    if (!samePath(stale.displaced, path.join(work, "displaced"))) {
      if (exists(work)) {
        this.warn(
          `Work folder left in place: ${work}: its receipt names a displaced tree outside it`,
        );
      }
      return;
    }
    this.removeWork(
      artifact,
      stale.target.path,
      stale.staged,
      stale.target.image,
    );
  }

  private removeWork(
    _artifact: Artifact,
    destination: string,
    held: string,
    expected: unknown,
  ): void {
    const rawWork = path.dirname(held);
    const bound = resolveOwnWork(destination, held);
    if (bound === null) {
      if (exists(rawWork)) {
        this.warn(
          `Work folder left in place: ${rawWork}: it is not one of ${destination}'s work folders`,
        );
      }
      return;
    }
    const { work, held: boundHeld } = bound;
    const kept = (): string | null => {
      if (
        fs.readdirSync(work).some((name) => name !== path.basename(boundHeld))
      ) {
        return "it holds more than the tree";
      }
      if (!exists(boundHeld)) {
        return null;
      }
      if (!(
        isPlainRecord(expected) &&
        expected["kind"] === "tree" &&
        isPlainRecord(expected["entries"])
      )) {
        return "its record holds no image of the tree";
      }
      if (!remnant(image(boundHeld), expected)) {
        return "its tree is not the one its record holds";
      }
      return null;
    };
    let reason: string | null;
    try {
      reason = kept();
      if (reason === null) {
        removeTree(work);
      }
    } catch (error) {
      if (!isWriteFailure(error)) {
        throw error;
      }
      reason = problemOf(error);
    }
    if (reason !== null) {
      this.warn(`Work folder left in place: ${work}: ${reason}`);
    }
  }

  private pendingUnchanged(
    artifact: Artifact,
    pending: PendingRecord,
    target: Image,
  ): boolean {
    try {
      const receipt = this.owner.receipt(artifact);
      if (receipt === null || !same(receipt.pending, pending)) {
        return false;
      }
      const bound = resolvePendingWork(artifact.destination, pending);
      if (bound === null) {
        return false;
      }
      this.owner.knownPending(artifact, pending);
      return (
        this.owner.stopped(artifact, pending) === "unstarted" &&
        same(image(bound.staged), target)
      );
    } catch {
      return false;
    }
  }

  // Finish or set aside the replacement a newer release takes over: one that swapped is accepted, and
  // one that moved the old tree aside puts it back first.
  private settle(artifact: Artifact, stale: PendingRecord): void {
    const receipt = this.owner.receipt(artifact);
    const state = this.owner.stopped(artifact, stale);
    if (state === null || receipt === null || !same(receipt.pending, stale)) {
      throw new ConcurrentEditError({
        problem: `Pending replacement changed after preparation: ${this.owner.named(artifact)}, recorded in ${this.owner.receiptPath(artifact.identity)}`,
        step: STEPS.pullAgain(),
      });
    }
    if (state === "swapped") {
      this.accept(artifact, { ...stale.target }, receipt.accepted, stale);
      return;
    }
    if (state === "aside") {
      try {
        this.putBack(artifact, stale);
      } catch (error) {
        if (!isWriteFailure(error)) {
          throw error;
        }
        throw this.leftPending(artifact, stale, {
          problem: `Old tree left aside: ${stale.displaced}, from ${stale.target.path}: ${problemOf(error)}`,
          step: STEPS.pullAgain(),
        });
      }
    }
    this.discard(artifact, stale);
  }

  private putBack(artifact: Artifact, pending: PendingRecord): void {
    const bound = resolvePendingWork(artifact.destination, pending);
    if (bound === null) {
      throw this.owner.unknownPartial(artifact, pending);
    }
    const destination = bound.destination;
    const displaced = bound.displaced;
    if (!exists(displaced)) {
      return;
    }
    const ready = () => {
      if (!same(this.read(artifact, displaced), pending.swap_before)) {
        throw new ConcurrentEditError({
          problem: "it changed after it was moved aside",
          step: STEPS.pullAgain(),
        });
      }
      if (exists(destination) || isLinked(destination)) {
        throw new ConcurrentEditError({
          problem: "its place is taken",
          step: STEPS.pullAgain(),
        });
      }
    };
    ready();
    whileHeld(
      () => {
        fs.renameSync(displaced, destination);
      },
      ready,
      this.held,
    );
  }

  private tryPutBack(artifact: Artifact, pending: PendingRecord): void {
    try {
      this.putBack(artifact, pending);
    } catch (error) {
      if (!isWriteFailure(error)) {
        throw error;
      }
      this.warn(
        `Old tree left aside: ${pending.displaced}, from ${pending.target.path}: ${problemOf(error)}`,
      );
    }
  }

  // Stage the target beside the tree it replaces, record the old tree's image, move that tree aside and
  // the stage into its place, each move checked again before each try.
  private tree(
    prepared: PreparedArtifact,
    source: string,
    pending: Mutable<PendingRecord>,
    accepted: AcceptedRecord | null,
    actual: Image,
  ): void {
    const artifact = prepared.artifact;
    const bound = resolvePendingWork(artifact.destination, pending);
    if (bound === null) {
      throw this.owner.unknownPartial(artifact, pending);
    }
    const destination = bound.destination;
    const staged = bound.staged;
    const displaced = bound.displaced;
    const unowned = unownedEntry(actual);
    if (unowned !== undefined) {
      const entry = path.join(destination, unowned);
      throw new ConcurrentEditError({
        problem: `Unowned tree content preserved: ${entry}`,
        step: STEPS.moveAside(entry),
      });
    }
    const editedStage = () =>
      new ConcurrentEditError({
        problem: `Prepared stage was edited: ${staged}`,
        step: STEPS.moveAside(staged),
      });
    fs.mkdirSync(bound.work, { recursive: true });
    if (exists(staged)) {
      const found = image(staged);
      if (!(
        path.basename(staged) === "staged" &&
        ownWork(destination, staged) &&
        (same(found, prepared.target) ||
          unfinishedStage(found, prepared.target, staged, source))
      )) {
        throw editedStage();
      }
      if (!same(found, prepared.target)) {
        removeTree(staged);
      }
    }
    if (!exists(staged)) {
      try {
        copyTree(source, staged);
      } catch (error) {
        const move = this.moved.get(artifact.identity);
        if (move?.pending === pending && errorCodeOf(error) !== "EEXIST") {
          move.interruptedSource = source;
        }
        throw error;
      }
    }
    if (!same(image(staged), prepared.target)) {
      throw new ConcurrentEditError({
        problem: `Prepared stage failed verification: ${staged}`,
        step: STEPS.moveAside(staged),
      });
    }
    const stageIntact = () => {
      if (!same(image(staged), prepared.target)) {
        throw editedStage();
      }
    };
    const unchanged = () => {
      if (!same(this.read(artifact, destination), actual)) {
        throw new ConcurrentEditError({
          problem: `Tree changed before replacement: ${destination}`,
          step: STEPS.pullAgain(),
        });
      }
    };
    const ready = () => {
      if (exists(destination)) {
        throw new ConcurrentEditError({
          problem: `Tree changed during replacement: ${destination}`,
          step: STEPS.pullAgain(),
        });
      }
      stageIntact();
    };
    unchanged();
    if (!same(actual, ABSENT)) {
      pending.swap_before = actual;
    }
    this.save(artifact, accepted, pending);
    unchanged();
    fs.mkdirSync(path.dirname(destination), { recursive: true });
    if (exists(destination)) {
      if (exists(displaced)) {
        throw new ConcurrentEditError({
          problem: `Displaced tree already exists: ${displaced}`,
          step: STEPS.moveAside(displaced),
        });
      }
      stageIntact();
      this.move(
        () => {
          fs.renameSync(destination, displaced);
        },
        () => {
          unchanged();
          stageIntact();
        },
      );
    }
    ready();
    this.move(() => {
      fs.renameSync(staged, destination);
    }, ready);
  }

  private move(op: () => void, beforeRetry: () => void): void {
    try {
      whileHeld(op, beforeRetry, this.held);
    } catch (error) {
      if (error instanceof StillHeldError) {
        this.refusedMove = error;
      }
      throw error;
    }
  }

  // An aligned build is accepted where Claude Code's catalog already loads it, once its receipt, its
  // earlier folders and the published folder still read as prepare saw them.
  private directory(prepared: PreparedArtifact): void {
    const artifact = prepared.artifact;
    const changed = (problem: string) =>
      new ConcurrentEditError({ problem, step: STEPS.pullAgain() });
    if (
      !same(
        this.owner.receipt(artifact)?.stored ?? null,
        prepared.receipt?.stored ?? null,
      )
    ) {
      throw changed(
        `Aligned receipt changed after preparation: ${artifact.identity}: ${this.owner.receiptPath(artifact.identity)}`,
      );
    }
    if (
      !same(
        this.owner.directoryEvidence(artifact, prepared.receipt),
        prepared.retained,
      )
    ) {
      throw changed(
        `Previous aligned content changed after preparation: ${this.owner.named(artifact)}`,
      );
    }
    if (!same(prepared.bindings, rebound(prepared.bindings))) {
      throw changed(
        `Path binding changed after preparation: ${this.owner.named(artifact)}`,
      );
    }
    if (
      !samePath(artifact.current, artifact.destination) &&
      !same(this.read(artifact), prepared.before)
    ) {
      throw changed(
        `Loaded aligned content changed after preparation: ${this.owner.named(artifact)}`,
      );
    }
    const directory = path.join(
      this.roots.claudeHome,
      "marketplaces",
      "codex-aligned",
    );
    const parsed: unknown = decodeJson(
      fs.readFileSync(
        path.join(directory, ".claude-plugin", "marketplace.json"),
        "utf8",
      ),
    );
    const catalog = isPlainRecord(parsed) ? parsed : {};
    const loaded = resolveLoadedDir(
      new Map([["codex-aligned", { directory, catalog }]]),
      artifact.key?.subject ?? "",
      directory,
    );
    if (!samePath(loaded, artifact.destination)) {
      throw changed(
        `Aligned catalog no longer selects the prepared build: ${artifact.identity}: ${path.join(directory, ".claude-plugin", "marketplace.json")}`,
      );
    }
    if (
      !same(image(artifact.destination), prepared.target) ||
      prepared.source === null ||
      !same(image(prepared.source), prepared.target)
    ) {
      throw changed(
        `Published aligned content differs from preparation: ${artifact.identity} at ${artifact.destination}`,
      );
    }
    const record: Fields = {
      path: artifact.destination,
      bindings: bindings(artifact.aliases),
      intent: artifact.intent,
      image: prepared.target,
      provenance: artifact.provenance,
      delivery: "directory",
    };
    const receipt = prepared.receipt;
    if (receipt !== null) {
      const accepted = receipt.accepted;
      if (accepted?.delivery !== "directory") {
        record["legacy"] = receipt.stored;
      } else if ("legacy" in accepted) {
        record["legacy"] = accepted.legacy;
      }
    }
    this.save(artifact, record);
  }

  // A plugin goes into a version folder of its own beside the one the host loads, which stays as it
  // is; Claude Code's install record and the personal catalog then name the new folder.
  private plugin(
    prepared: PreparedArtifact,
    files: Files,
    native: NativeInstall | undefined,
    catalog: CatalogPoint | undefined,
  ): void {
    const artifact = prepared.artifact;
    const key = artifact.key;
    if (key === null) {
      throw new ApplyError({ message: `${artifact.identity}: no fact key` });
    }
    if (isCatalogued(artifact) && catalog === undefined) {
      throw new ApplyError({
        message: `Catalog writer required: ${artifact.identity}`,
      });
    }
    for (const [folder, held] of prepared.aside) {
      this.copyAside(artifact, folder, held, files);
    }
    let loaded = artifact.current;
    let retained = prepared.retained;
    if (artifact.native) {
      if (native === undefined) {
        throw new ApplyError({
          message: `Native installer required: ${artifact.identity}`,
        });
      }
      if (key.host === "codex") {
        this.checkNativeCache(prepared);
        this.beginInstall(prepared);
      }
      native(key.host, key.subject);
      this.installing.delete(artifact.identity);
      loaded = this.installedFolder(artifact);
      const output = this.read(artifact, loaded);
      if (
        ![prepared.pristine, prepared.target].some((known) =>
          same(output, known),
        )
      ) {
        throw new ConcurrentEditError({
          problem: `Unknown native output preserved: ${artifact.identity} at ${loaded}`,
          step: STEPS.moveAside(loaded),
        });
      }
      retained = [
        [loaded, output],
        ...(key.host === "codex"
          ? prepared.retained.filter(
              ([where]) =>
                !samePath(where, loaded) &&
                !isLinked(where) &&
                isDirectory(where),
            )
          : []),
      ];
    }
    const record =
      key.host === "claude" ? this.claudeRecord(artifact, loaded) : null;
    let folder: string;
    let source: { readonly path: string; readonly image: Image } | null;
    if (same(this.read(artifact, loaded), prepared.target)) {
      folder = loaded;
      source = this.source(prepared, loaded);
    } else {
      if (key.host === "codex") this.beginInstall(prepared);
      ({ folder, source } = this.writeFolder(prepared));
    }
    if (record !== null && !samePath(record.installPath, folder)) {
      record.entry["installPath"] = folder;
      files.writeSync(
        this.claudeInstalls,
        encodeStrictUtf8(stringifyJson(record.data, 2)),
        record.before,
      );
    }
    if (!same(this.read(artifact, folder), prepared.target)) {
      throw new ConcurrentEditError({
        problem: `Effective output failed verification: ${artifact.identity} at ${folder}`,
        step: STEPS.moveAside(folder),
      });
    }
    // After the check, so that a folder Codex replaced meanwhile stops the sync with the catalog naming
    // the source of the folder the receipt still names.
    if (isCatalogued(artifact) && catalog !== undefined) {
      catalog(key.subject, source === null ? null : source.path);
    }
    const receipt = this.owner.receipt(artifact);
    const named = [
      receipt?.accepted?.backup,
      receipt?.pending?.staged,
      receipt?.pending?.displaced,
    ];
    const left = [
      ...new Set(
        named.flatMap((held) =>
          held !== undefined && held !== "" && exists(path.dirname(held))
            ? [path.dirname(held)]
            : [],
        ),
      ),
    ].sort(compareCodePoints);
    if (left.length > 0) {
      this.warn(
        `Work folders left in place: ${left.join(", ")}: an earlier engine replaced ${artifact.identity} in ` +
          "place there, and this one leaves those folders as they are",
      );
    }
    const accepted: Fields = {
      path: folder,
      bindings: bindings(artifact.aliases),
      intent: artifact.intent,
      image: prepared.target,
      provenance: artifact.provenance,
    };
    if (source !== null) {
      accepted["source"] = source;
    }
    if (key.host === "codex") {
      accepted["cached_versions"] = Object.fromEntries(
        retained
          .filter(([where]) => !samePath(where, folder))
          .map(([where, actual]) => [
            path.basename(where),
            imageDigest(actual),
          ]),
      );
    }
    this.save(artifact, accepted);
    if (key.host === "codex") removeTree(this.begunPath(artifact));
  }

  // For a Codex plugin of the personal catalog in a folder the engine named, the source the catalog is
  // to name: the accepted image with the folder's name as the version of each manifest Codex may read
  // it from, staged under ~/.agents/plugins/sources/<plugin>/ in a folder named by its tree's digest.
  // Null for any other plugin, and for one in the folder of its release.
  private source(
    prepared: PreparedArtifact,
    folder: string,
  ): { readonly path: string; readonly image: Image } | null {
    const artifact = prepared.artifact;
    if (!isCatalogued(artifact) || samePath(folder, artifact.destination)) {
      return null;
    }
    const from = prepared.source;
    if (from === null) {
      throw new ApplyError({
        message: `${artifact.identity}: no prepared source`,
      });
    }
    const sources = path.join(this.roots.agentsHome, "plugins", "sources");
    fs.mkdirSync(sources, { recursive: true });
    const plugin = path.basename(path.dirname(folder));
    const work = stagingFolder(`.sync-${plugin}-`, sources);
    const staged = path.join(work, "tree");
    let destination: string | null = null;
    try {
      copyTree(from, staged);
      versioned(staged, path.basename(folder));
      const expected = image(staged);
      const into = path.join(
        sources,
        plugin,
        this.roots.treeDigestSync(staged).replace(/^sha256:/u, ""),
      );
      destination = into;
      if (exists(into) || isLinked(into)) {
        if (!same(image(into), expected)) {
          throw new ConcurrentEditError({
            problem: `Cached immutable source was edited: ${into}`,
            step: STEPS.moveAside(into),
          });
        }
      } else {
        const ready = () => {
          if (exists(into) || isLinked(into)) {
            throw new ConcurrentEditError({
              problem: `Tree changed during replacement: ${into}`,
              step: STEPS.pullAgain(),
            });
          }
          if (!same(image(staged), expected)) {
            throw new ConcurrentEditError({
              problem: `Prepared stage was edited: ${staged}`,
              step: STEPS.pullAgain(),
            });
          }
        };
        fs.mkdirSync(path.dirname(into), { recursive: true });
        ready();
        whileHeld(
          () => {
            fs.renameSync(staged, into);
          },
          ready,
          this.held,
        );
      }
      return { path: into, image: expected };
    } catch (error) {
      if (error instanceof StillHeldError) {
        throw HeldMoveError.of(staged, error, destination);
      }
      throw error;
    } finally {
      this.dropWork(work);
    }
  }

  private dropWork(work: string): void {
    try {
      removeTree(work);
    } catch (error) {
      this.warn(`Work folder left in place: ${work}: ${failureText(error)}`);
    }
  }

  private copyAside(
    artifact: Artifact,
    folder: string,
    held: unknown,
    files: Files,
  ): void {
    const copy = files.copyFolderSync(
      folder,
      path.join(artifact.key?.subject ?? "", path.basename(folder)),
      // Codex writes no such marker, so in its cache one is somebody's file.
      (name) => !isClaudeCache(artifact) || !CLAUDE_RUNTIME_MARKERS.has(name),
    );
    if (!same(this.read(artifact, copy), held)) {
      throw new ConcurrentEditError({
        problem: `Content changed before backup: ${artifact.identity} at ${folder}`,
        step: STEPS.pullAgain(),
      });
    }
    this.warn(
      `Plugin folder backed up before the release replaces it: ${copy} holds what ${folder} holds`,
      "edited-backup",
    );
  }

  // Where the app's own command put the release. Claude Code picks the folder's name, such as `<version>`,
  // `<version>-<12 hex digits>` for a marketplace that is pinned to a commit, or the commit's first 12 digits
  // for a plugin without a version, so its record says which one. Apply compares what the folder holds.
  private installedFolder(artifact: Artifact): string {
    const { destination } = artifact;
    if (artifact.key?.host !== "claude") return destination;
    const named = this.claudeInstall(artifact).installPath;
    return named !== undefined &&
      samePath(path.dirname(named), path.dirname(destination))
      ? named
      : destination;
  }

  private get claudeInstalls(): string {
    return path.join(
      this.roots.claudeHome,
      "plugins",
      "installed_plugins.json",
    );
  }

  // Claude Code's install record as read, parsed, and with the plugin's user-scope entry, which must
  // name the folder it loads. Only that entry's installPath changes.
  private claudeRecord(artifact: Artifact, loaded: string) {
    const { before, data, entry, installPath } = this.claudeInstall(artifact);
    if (
      entry === undefined ||
      installPath === undefined ||
      !samePath(installPath, loaded)
    ) {
      throw new ConcurrentEditError({
        problem: `Claude Code's install record does not name ${loaded} for ${artifact.identity}: ${this.claudeInstalls}`,
        step: STEPS.repairRecord(
          this.claudeInstalls,
          artifact.key?.subject ?? "",
          loaded,
        ),
      });
    }
    return { before, data, entry, installPath };
  }

  private claudeInstall(artifact: Artifact): {
    readonly before: Uint8Array | null;
    readonly data: Record<string, unknown>;
    readonly entry: Record<string, unknown> | undefined;
    readonly installPath: string | undefined;
  } {
    const before = contents(this.claudeInstalls);
    const parsed = before === null ? {} : utf8Json(before);
    const data = isPlainRecord(parsed) ? parsed : {};
    const plugins = data["plugins"];
    const listed = isPlainRecord(plugins)
      ? plugins[artifact.key?.subject ?? ""]
      : undefined;
    const users = (Array.isArray(listed) ? listed : []).filter(
      (entry): entry is Record<string, unknown> =>
        isPlainRecord(entry) && entry["scope"] === "user",
    );
    const entry = users.length === 1 ? users[0] : undefined;
    const named = entry?.["installPath"];
    return {
      before,
      data,
      entry,
      installPath: typeof named === "string" ? named : undefined,
    };
  }

  // Stage the target beside the plugin's folder, outside the one Codex reads versions from, and move it
  // into a version folder of its own with one rename, so a host sees all of it or none. The folder's
  // catalog source, if it needs one, is staged first, so a refused move of either leaves no new folder.
  private writeFolder(prepared: PreparedArtifact): {
    readonly folder: string;
    readonly source: { readonly path: string; readonly image: Image } | null;
  } {
    const artifact = prepared.artifact;
    const host = artifact.key?.host ?? "codex";
    const from = prepared.source;
    if (from === null) {
      throw new ApplyError({
        message: `${artifact.identity}: no prepared source`,
      });
    }
    const plugin = path.dirname(artifact.destination);
    const version =
      this.owner.setup.lock[artifact.entry?.name ?? ""]?.trees[host]?.version ??
      "";
    fs.mkdirSync(plugin, { recursive: true });
    const name = versionFolder(
      version,
      imageDigest(prepared.target),
      new Date(),
      fs.readdirSync(plugin),
    );
    const folder = path.join(
      plugin,
      host === "claude" ? name.replaceAll("+", "-") : name,
    );
    const source = this.source(prepared, folder);
    const work = stagingFolder(
      `.sync-${path.basename(plugin)}-`,
      path.dirname(plugin),
    );
    const staged = path.join(work, "staged");
    const ready = () => {
      if (exists(folder) || isLinked(folder)) {
        throw new ConcurrentEditError({
          problem: `Tree changed during replacement: ${folder}`,
          step: STEPS.pullAgain(),
        });
      }
      if (!same(this.read(artifact, staged), prepared.target)) {
        throw new ConcurrentEditError({
          problem: `Prepared stage was edited: ${staged}`,
          step: STEPS.pullAgain(),
        });
      }
    };
    try {
      copyTree(from, staged);
      ready();
      whileHeld(
        () => {
          fs.renameSync(staged, folder);
        },
        ready,
        this.held,
      );
    } catch (error) {
      if (error instanceof StillHeldError) {
        throw HeldMoveError.of(staged, error, folder);
      }
      throw error;
    } finally {
      this.dropWork(work);
    }
    return { folder, source };
  }
}

/** What a stop found, without the step that clears it, for a line that goes on. */
function problemOf(error: unknown): string {
  return error instanceof ConcurrentEditError
    ? error.problem
    : failureText(error);
}

function truthy(value: unknown): boolean {
  return (
    value !== undefined && value !== null && value !== "" && value !== false
  );
}
