import * as fs from "node:fs";
import * as path from "node:path";
import { decodeJson } from "@dotfiles/platform";
import { Effect, Option, Schema } from "effect";
import { jsonText } from "@dotfiles/platform/json";
import { ConfigurationItem, desiredConfigurations } from "./configuration.ts";
import type { FieldEntry, FieldPath } from "./configuration.ts";
import {
  EntrySource,
  Install,
  entryVisibility,
  packagePlacement,
  pluginId,
  rootOf,
} from "./description.ts";
import type { LooseSkill, Setup, SkillRoot } from "./description.ts";
import type {
  DeviceInfo,
  Difference,
  DifferenceKind,
  EntryRef,
} from "./drift.ts";
import { projectClaude } from "./claude-host.ts";
import { projectCodex } from "./codex-host.ts";
import type { HostProfile } from "./host-profile.ts";
import {
  ALIGNED_MARKETPLACE,
  Detail,
  ENGINE_MARKETPLACE,
  FactValue,
  Pin,
  bytesDigest,
  canonicalJsonDigest,
  errorCode,
  errorMessage,
  factKeyId,
  isPlainRecord,
  namedFor,
  pinsEqual,
  unknownCovers,
  upstreamVersion,
} from "./host-state.ts";
import type {
  DeviceRoots,
  FactKey,
  Host,
  Observation,
  Unknown,
} from "./host-state.ts";
import {
  ABSENT,
  ConcurrentEditError,
  bindings,
  claudeCacheImage,
  compareFieldPaths,
  contents,
  desiredFieldsImage,
  exists,
  hasUnowned,
  image,
  imageDigest,
  isDirectory,
  isFile,
  isLinked,
  isMissing,
  isOldPluginLink,
  physical,
  pythonErrorText,
  readFieldsImage,
  same,
  samePath,
  treeEntries,
  unownedEntry,
} from "./installed-image.ts";
import type {
  FieldSyntax,
  Image,
  ImageCacheOptions,
} from "./installed-image.ts";
import { barredStep, isGone } from "./host-observation.ts";
import { stringifyJson } from "./json-io.ts";
import { STEPS, stopText, withStep } from "./stop-steps.ts";
import type { KeyValue } from "./stop-steps.ts";
import { planProjection } from "./projection-harness.ts";
import type { ProjectionPlan } from "./projection-harness.ts";
import {
  canonicalLock,
  canonicalNoteRules,
  canonicalPackage,
} from "./canonical-intent.ts";
import { PackageBuilder, isCodexBuildAdapted } from "./recipe-builder.ts";
import type {
  ModelNotOffered,
  RuntimeValidationError,
} from "./runtime-validation.ts";

const RENDERER = 1;
// The work folder an engine stages a replacement in beside the version folder it replaces.
const WORK_FOLDER = /^\.sync-(.+)-[0-9a-f]{32}$/u;
const RETIRED_PROJECTION_FILES = [
  ["antigravity-hook-launcher", "antigravity-hook-adapter", "hook-adapter.py"],
  ["opencode-hook-launcher", "opencode-hook-adapter", "hook-adapter.py"],
  ["opencode-runtime-launcher", "opencode-runtime", "runtime.py"],
] as const;

export type ArtifactKind =
  | "plugin"
  | "directory"
  | "role"
  | "loose"
  | "file"
  | "retired-file"
  | "fields"
  | "opencode"
  | "antigravity";

// One thing a sync installs and keeps a receipt for: a plugin's cache folder, an aligned build, a
// Codex role, a loose skill, the rules file, a projection or a configuration.
export interface Artifact {
  readonly identity: string;
  readonly key: FactKey | null;
  readonly entry: EntryRef | null;
  readonly destination: string;
  readonly current: string;
  readonly aliases: ReadonlyArray<string>;
  readonly intent: string;
  readonly kind: ArtifactKind;
  readonly expected: FactValue | null;
  readonly data: Uint8Array | null;
  readonly fields: ReadonlyArray<FieldEntry> | null;
  readonly syntax: FieldSyntax;
  // Codex or Claude has still to install the plugin with its own command.
  readonly native: boolean;
  readonly provenance: unknown;
  // Claude: the catalog folder Claude Code runs the plugin from, not its cache.
  readonly loaded: string | null;
  // Claude: a folder beside current that holds a hand edit and that the next install can write over.
  readonly editedBeside: string | null;
}

export function isClaudeCache(artifact: Artifact): boolean {
  return artifact.kind === "plugin" && artifact.key?.host === "claude";
}

// A Codex plugin of the engine's personal catalog, whose entry names the source Codex installs it from.
export function isCatalogued(artifact: Artifact): boolean {
  return (
    artifact.kind === "plugin" &&
    artifact.key?.host === "codex" &&
    artifact.key.subject.endsWith(`@${ENGINE_MARKETPLACE.codex}`)
  );
}

const ImageJson = Schema.Unknown;
// Every other key a record holds, kept, so a record written back holds the bytes either engine wrote.
const OtherKeys = [Schema.Record(Schema.String, Schema.Unknown)] as const;

const AcceptedRecordSchema = Schema.StructWithRest(
  Schema.Struct({
    path: Schema.String,
    image: ImageJson,
    intent: Schema.String,
    bindings: Schema.Array(Schema.Unknown),
    provenance: Schema.optional(Schema.Unknown),
    delivery: Schema.optional(Schema.String),
    backup: Schema.optional(Schema.String),
    backup_image: Schema.optional(ImageJson),
    source: Schema.optional(
      Schema.NullOr(Schema.Struct({ path: Schema.String, image: ImageJson })),
    ),
    // Full image digests of verified Codex versions left beside the accepted one.
    cached_versions: Schema.optional(
      Schema.Record(Schema.String, Schema.String),
    ),
    legacy: Schema.optional(Schema.Unknown),
  }),
  OtherKeys,
);
export type AcceptedRecord = typeof AcceptedRecordSchema.Type;

// The in-place replacement an apply records before it moves anything, so the next sync can finish or
// take it over. Windows refusing a move leaves one behind.
const PendingSchema = Schema.StructWithRest(
  Schema.Struct({
    target: AcceptedRecordSchema,
    before: ImageJson,
    before_path: Schema.String,
    bindings: Schema.Array(Schema.Unknown),
    destination_before: ImageJson,
    staged: Schema.String,
    displaced: Schema.String,
    swap_before: ImageJson,
    pristine: Schema.optional(ImageJson),
  }),
  OtherKeys,
);
export type PendingRecord = typeof PendingSchema.Type;

const ReceiptSchema = Schema.Struct({
  schema: Schema.Literal(1),
  identity: Schema.String,
  accepted: Schema.NullOr(AcceptedRecordSchema),
  pending: Schema.optional(Schema.NullOr(PendingSchema)),
});
export interface Receipt {
  readonly accepted: AcceptedRecord | null;
  readonly pending: PendingRecord | null;
  // The receipt as stored, which an aligned build's first directory receipt keeps as its legacy record.
  readonly stored: unknown;
}

export interface EditedFolder {
  readonly artifact: Artifact;
  readonly actual: Image;
  readonly receipt: Receipt;
  // A changed plugin intent needs the build to distinguish an edit from the incoming release.
  readonly upgrade: boolean;
}

const RawReceipt = Schema.Struct({
  schema: Schema.Unknown,
  identity: Schema.Unknown,
  accepted: Schema.optional(Schema.Unknown),
  pending: Schema.optional(Schema.Unknown),
});

class ReadError extends Schema.TaggedError<
  ReadError,
  { readonly brand: unique symbol }
>()("ReadError", { problem: Schema.String, step: Schema.String }) {
  override get message(): string {
    return stopText(this);
  }
}

// Where a replacement stopped: swapped in, its old tree moved aside, not started, or with its tree gone.
export type Stop = "swapped" | "aside" | "unstarted" | "lost";

type Assessment =
  | {
      readonly kind: Exclude<DifferenceKind, "local-edit"> | null;
      readonly detail: string;
    }
  | {
      readonly kind: "local-edit";
      readonly detail: string;
      /** What clears it: one of STEPS. */
      readonly step: string;
    };

const NONE: Assessment = { kind: null, detail: "" };

function assessed(
  kind: Exclude<DifferenceKind, "local-edit">,
  detail: string,
): Assessment {
  return { kind, detail };
}

/** The catalog from which Claude Code loads the builds aligned with Codex. */
export const alignedCatalog = (roots: DeviceRoots): string =>
  path.join(
    roots.claudeHome,
    "marketplaces",
    ALIGNED_MARKETPLACE,
    ".claude-plugin",
    "marketplace.json",
  );

function edited(detail: string, step: string): Assessment {
  return { kind: "local-edit", detail, step };
}

// A recorded image read back from a receipt is stored JSON, compared only with same().
export type Read = (target: string) => unknown;

export interface AcceptedInstallationsOptions {
  readonly configurations?: boolean | undefined;
  readonly profile?: HostProfile | undefined;
  readonly imageCache?: ImageCacheOptions | undefined;
}

// The receipts of what this device accepted, and the plan's questions about each artifact. Only reads.
// The apply side (prepare, rehearse, apply) builds on artifacts(), receipt() and assess().
export class AcceptedInstallations {
  readonly setup: Setup;
  readonly device: DeviceInfo;
  readonly roots: DeviceRoots;
  readonly directory: string;
  readonly configurations: ReadonlyArray<ConfigurationItem>;
  readonly opencode: ProjectionPlan | null;
  readonly antigravity: ProjectionPlan | null;
  readonly imageCache: ImageCacheOptions | undefined;

  // setup is already projected for the device's platform.
  constructor(
    setup: Setup,
    device: DeviceInfo,
    options?: AcceptedInstallationsOptions,
  ) {
    this.setup = setup;
    this.device = device;
    this.roots = device.roots;
    this.imageCache = options?.imageCache;
    this.directory = path.join(this.roots.codexHome, "dotfiles", "accepted");
    const configured = options?.configurations ?? true;
    let configurations: Array<ConfigurationItem> = [];
    this.opencode = null;
    this.antigravity = null;
    if (configured) {
      configurations = [
        ...desiredConfigurations({
          publicRoot: path.dirname(setup.roots.publicRoot),
          privateRoot:
            setup.roots.privateRoot === null
              ? null
              : path.dirname(setup.roots.privateRoot),
          roots: this.roots,
          platform: device.platform,
          profile: options?.profile,
        }),
      ];
      this.opencode = planProjection({
        kind: "opencode",
        setup,
        roots: this.roots,
        platform: device.platform,
        adopted: isFile(this.receiptPath("configuration:opencode")),
        profile: options?.profile,
      });
      if (this.opencode !== null) {
        configurations.push(...this.opencode.configurations);
      }
      this.antigravity = planProjection({
        kind: "antigravity",
        setup,
        roots: this.roots,
        platform: device.platform,
        adopted: isFile(this.receiptPath("configuration:antigravity-skills")),
        profile: options?.profile,
      });
      if (this.antigravity !== null) {
        configurations.push(...this.antigravity.configurations);
      }
    }
    this.configurations = configurations;
  }

  receiptPath(identity: string): string {
    return path.join(
      this.directory,
      `${new Bun.CryptoHasher("sha256").update(identity).digest("hex")}.json`,
    );
  }

  /** The step after which a sync installs an artifact over what it can't account for. */
  afresh(artifact: Artifact, accepted: AcceptedRecord | null = null): string {
    const { current } = artifact;
    if (artifact.kind === "directory") return STEPS.moveBuild(current);
    if (artifact.fields === null) return STEPS.moveAside(current);
    const keys = this.differingKeys(artifact, accepted);
    return keys.length === 0
      ? STEPS.moveAside(this.receiptPath(artifact.identity))
      : STEPS.setBack(current, keys);
  }

  /** The stop for a receipt that is of no use. After its step a sync installs the artifact as if for the first time, so
   * the step also names what that sync would refuse to replace. */
  startOver(
    artifact: Artifact,
    problem: string,
  ): { readonly problem: string; readonly step: string } {
    const receipt = this.receiptPath(artifact.identity);
    if (artifact.fields !== null) {
      const keys = this.differingKeys(artifact, null);
      return {
        problem,
        step:
          keys.length === 0
            ? STEPS.moveAside(receipt)
            : STEPS.startOver(receipt, artifact.current, keys),
      };
    }
    const refused = this.refusedWithoutReceipt(artifact);
    if (refused.length === 0) {
      return { problem, step: STEPS.moveAside(receipt) };
    }
    const kept =
      artifact.kind === "plugin"
        ? ", from which a running Codex session can still read its skills"
        : "";
    return {
      problem: `${problem}, and without a receipt nothing accounts for ${refused.join(" and ")}${kept}`,
      step:
        artifact.kind === "directory"
          ? STEPS.moveBuild(receipt, ...refused)
          : STEPS.moveAside(receipt, ...refused),
    };
  }

  /** What a sync refuses to replace once the receipt of an artifact is gone, by the sync's own checks. What only a build
   * can tell is left out: it may well stay, and when it can't, the next stop names it. */
  private refusedWithoutReceipt(artifact: Artifact): ReadonlyArray<string> {
    const { current, destination } = artifact;
    try {
      if (artifact.kind === "plugin" && artifact.key?.host === "codex") {
        // As checkedVersions of accepted-apply.ts: only the loaded folder and the one to write may hold the release. An
        // older one is named too, because Codex loads it once the one after it has been moved away.
        const folder = path.dirname(destination);
        const mayBeRelease = (place: string) =>
          (samePath(place, current) || samePath(place, destination)) &&
          upstreamVersion(path.basename(place)) === path.basename(destination);
        if (isGone(folder)) return [];
        return fs
          .readdirSync(folder)
          .sort()
          .map((name) => path.join(folder, name))
          .filter((place) => !isOldPluginLink(place) && !mayBeRelease(place));
      }
      if (artifact.kind === "directory") {
        const isRefused = (place: string) =>
          !isGone(place) &&
          this.roots.treeDigestSync(place, this.imageCache) !==
            digestOf(artifact.expected);
        return [...new Set([current, destination])].filter(isRefused);
      }
      this.assessWith(artifact, null);
      return [];
    } catch (error) {
      return error instanceof ConcurrentEditError ? [current] : [];
    }
  }

  /** The managed keys that don't hold what the receipt recorded, or without one what the release sets, each with that
   * value. A key that the release adds is not in the receipt, so then the release's values count for every key. */
  private differingKeys(
    artifact: Artifact,
    accepted: AcceptedRecord | null,
  ): ReadonlyArray<KeyValue> {
    const { current, fields, syntax } = artifact;
    const release = recordedFields(desiredFieldsImage(fields ?? [], syntax));
    const recorded =
      accepted !== null && samePath(accepted.path, current)
        ? recordedFields(accepted.image)
        : [];
    const held = (keys: ReadonlyArray<RecordedField>) =>
      new Map(
        recordedFields(
          readFieldsImage(
            current,
            keys.map((key) => key.path),
            syntax,
          ),
        ).map((field) => [field.path.join("\0"), field]),
      );
    const now = held(release);
    const isAdded = release.some(
      ({ path: key, present }) =>
        present &&
        now.get(key.join("\0"))?.present === true &&
        !recorded.some(
          (field) => field.present && compareFieldPaths(field.path, key) === 0,
        ),
    );
    const wanted = isAdded || recorded.length === 0 ? release : recorded;
    const actual = held(wanted);
    return wanted
      .filter(
        (field) =>
          !same(actual.get(field.path.join("\0"))?.image ?? null, field.image),
      )
      .map(({ path: key, present, image: { value } }) => [
        key.map(bareKey).join("."),
        present ? written(value, syntax) : undefined,
      ]);
  }

  /** An artifact as a stop names it. */
  named({ identity, current }: Artifact): string {
    return identity.endsWith(current) ? identity : `${identity} at ${current}`;
  }

  unknownPartial(
    artifact: Artifact,
    pending: PendingRecord,
  ): ConcurrentEditError {
    const folder = path.dirname(artifact.destination);
    if (physicalParent(folder) === null) {
      const at = nearest(folder);
      const linked = isLinked(at);
      const receipt = this.receiptPath(artifact.identity);
      return new ConcurrentEditError({
        problem: `Refusing to replace ${this.named(artifact)} through ${at}, which is ${linked ? "a link" : "not a folder"}`,
        step:
          linked && at !== folder
            ? STEPS.makeFolder(folder)
            : STEPS.moveAside(
                ...(linked && exists(receipt) ? [receipt] : []),
                at,
              ),
      });
    }
    const problem = `Unknown partial installation preserved: ${this.named(artifact)}, which no longer fits the unfinished replacement in ${this.receiptPath(artifact.identity)}`;
    // Once its place is empty, the next sync goes on from the receipt, unless the rest of the replacement doesn't fit.
    const goesOn =
      artifact.fields === null &&
      !isGone(artifact.destination) &&
      this.stopped(artifact, pending, ABSENT) !== null;
    return new ConcurrentEditError(
      goesOn
        ? { problem, step: STEPS.moveAside(artifact.destination) }
        : this.startOver(artifact, problem),
    );
  }

  // A plugin's accepted record, or null when it has none or a replacement is pending.
  accepted(identity: string): AcceptedRecord | null {
    const receipt = this.readReceipt(identity, null);
    return receipt !== null && receipt.pending === null
      ? receipt.accepted
      : null;
  }

  private readReceipt(
    identity: string,
    artifact: Artifact | null,
  ): Receipt | null {
    const file = this.receiptPath(identity);
    const text = readReceiptText(file);
    if (text === null) {
      if (artifact !== null && identity.startsWith("rules:")) {
        this.refuseRetargetedRules(artifact);
      }
      return null;
    }
    const unreadable = (what: string) => {
      const problem = `${what}: ${file}`;
      return new ReadError(
        artifact === null
          ? { problem, step: STEPS.moveAside(file) }
          : this.startOver(artifact, problem),
      );
    };
    let value: unknown;
    try {
      value = decodeJson(text);
    } catch (error) {
      throw unreadable(
        `Accepted installation receipt that is not JSON (${errorMessage(error)})`,
      );
    }
    // oxlint-disable-next-line anti-slop/require-excess-property-error -- receipts keep fields this plan does not read, such as a migrated aligned build's legacy record
    const raw = Schema.decodeUnknownOption(RawReceipt, {
      onExcessProperty: "ignore",
    })(value);
    if (
      Option.isNone(raw) ||
      raw.value.schema !== 1 ||
      raw.value.identity !== identity
    ) {
      throw unreadable("Unsupported accepted installation receipt");
    }
    const accepted = raw.value.accepted ?? null;
    const pending = raw.value.pending ?? null;
    if (
      (accepted !== null && !isPlainRecord(accepted)) ||
      (pending !== null && !isPlainRecord(pending))
    ) {
      throw unreadable("Malformed accepted installation receipt");
    }
    if (!truthy(accepted) && !truthy(pending)) {
      throw unreadable("Empty accepted installation receipt");
    }
    // oxlint-disable-next-line anti-slop/require-excess-property-error -- as above, for the records inside
    const decoded = Schema.decodeUnknownOption(ReceiptSchema, {
      onExcessProperty: "ignore",
    })({
      ...raw.value,
      accepted: truthy(accepted) ? accepted : null,
      pending: truthy(pending) ? pending : null,
    });
    if (
      Option.isNone(decoded) ||
      (decoded.value.accepted !== null &&
        !isPlainRecord(decoded.value.accepted.image))
    ) {
      throw unreadable("Malformed accepted image");
    }
    const receipt: Receipt = {
      accepted: decoded.value.accepted,
      pending: decoded.value.pending ?? null,
      stored: value,
    };
    // A completed retirement owns no file, so its historical bindings no longer apply.
    if (
      artifact?.kind === "retired-file" &&
      receipt.pending === null &&
      receipt.accepted !== null &&
      same(receipt.accepted.image, ABSENT)
    ) {
      return null;
    }
    for (const record of [receipt.accepted, receipt.pending?.target ?? null]) {
      for (const binding of record?.bindings ?? []) {
        const bound = isPlainRecord(binding) ? binding["path"] : undefined;
        if (typeof bound !== "string") {
          throw unreadable("Malformed path binding");
        }
        if (!same(binding, bindings([bound])[0])) {
          const link = newLink(binding, bound, artifact?.kind ?? null);
          const problem = `Accepted path binding changed: ${identity}: ${bound} no longer resolves as ${file} records it`;
          throw new ConcurrentEditError(
            link === null && artifact !== null
              ? this.startOver(artifact, problem)
              : { problem, step: STEPS.moveAside(link ?? file) },
          );
        }
      }
    }
    return receipt;
  }

  // A rules artifact without a receipt of its own may still be named by another rules receipt, through a
  // shared link; a retargeted link there is someone else's edit.
  private refuseRetargetedRules(artifact: Artifact): void {
    if (!fs.existsSync(this.directory)) {
      return;
    }
    const names = new Set(artifact.aliases);
    for (const name of fs.readdirSync(this.directory).sort()) {
      if (!name.endsWith(".json")) {
        continue;
      }
      const file = path.join(this.directory, name);
      const record = parseJson(
        fs.readFileSync(file, "utf8"),
        file,
        STEPS.moveAside(file),
      );
      if (!isPlainRecord(record)) {
        continue;
      }
      const identity = record["identity"];
      if (typeof identity !== "string" || !identity.startsWith("rules:")) {
        continue;
      }
      const pending = record["pending"];
      const accepted =
        record["accepted"] ??
        (isPlainRecord(pending) ? pending["target"] : undefined) ??
        {};
      const recorded = isPlainRecord(accepted)
        ? accepted["bindings"]
        : undefined;
      for (const binding of Array.isArray(recorded) ? recorded : []) {
        const bound = isPlainRecord(binding) ? binding["path"] : undefined;
        if (
          typeof bound === "string" &&
          names.has(bound) &&
          !same(binding, bindings([bound])[0])
        ) {
          const paths =
            newLink(binding, bound, artifact.kind) !== null
              ? [bound]
              : this.refusedWithoutReceipt(artifact).length > 0
                ? [file, bound]
                : [file];
          throw new ConcurrentEditError({
            problem: `Shared rules link was retargeted: ${bound} no longer resolves as ${file} records it`,
            step: STEPS.moveAside(...paths),
          });
        }
      }
    }
  }

  receipt(artifact: Artifact): Receipt | null {
    return this.readReceipt(artifact.identity, artifact);
  }

  resolveArtifact(artifact: Artifact): {
    readonly artifact: Artifact;
    readonly receipt: Receipt | null;
  } {
    const receipt = this.receipt(artifact);
    if (artifact.fields === null || receipt === null) {
      return { artifact, receipt };
    }
    const fields = [...artifact.fields];
    for (const record of [receipt.accepted, receipt.pending?.target]) {
      if (!record || !samePath(record.path, artifact.destination)) continue;
      for (const recorded of recordedFields(record.image)) {
        if (
          leavesWhenDropped(artifact.identity, recorded) &&
          !fields.some(
            ([planned]) => compareFieldPaths(planned, recorded.path) === 0,
          )
        ) {
          fields.push([recorded.path, null, "remove"]);
        }
      }
    }
    return { artifact: { ...artifact, fields }, receipt };
  }

  artifacts(
    observations: Readonly<Partial<Record<Host, Observation>>>,
  ): ReadonlyArray<Artifact> {
    const units: Array<Artifact> = [];
    const rules = new Map<string, Artifact>();
    const devicePaths = {
      home: this.roots.home,
      codex_home: this.roots.codexHome,
      claude_home: this.roots.claudeHome,
      agents_home: this.roots.agentsHome,
      engine: this.roots.engine,
    };
    for (const state of this.device.hosts) {
      const facts =
        state.host === "codex"
          ? projectCodex(this.setup)
          : projectClaude(this.setup);
      const observation = observations[state.host];
      for (const fact of facts.values()) {
        const key = fact.key;
        const entry: EntryRef | null =
          fact.entry !== null &&
          (fact.entry in this.setup.packages || fact.entry in this.setup.loose)
            ? {
                name: fact.entry,
                visibility: entryVisibility(this.setup, fact.entry),
              }
            : null;
        if (key.surface === "tree") {
          units.push(
            this.pluginArtifact(
              key,
              fact.entry ?? "",
              entry,
              fact.value,
              facts,
              observation,
              devicePaths,
            ),
          );
        } else if (key.surface === "agent" || key.surface === "loose_skill") {
          const target =
            key.surface === "agent"
              ? path.join(this.roots.codexHome, "agents", key.subject)
              : this.expand(key.subject);
          const digest = digestOf(fact.value);
          const intent =
            key.surface === "agent"
              ? canonicalJsonDigest({
                  digest,
                  paths: devicePaths,
                  renderer: RENDERER,
                })
              : digest;
          units.push(
            this.artifact({
              identity: `${key.host}:${key.surface.toUpperCase()}:${key.subject}`,
              key,
              entry,
              destination: target,
              current: target,
              aliases: [target],
              intent,
              kind: key.surface === "agent" ? "role" : "loose",
              expected: fact.value,
            }),
          );
        } else if (key.surface === "rules" && this.setup.rules !== null) {
          const alias =
            key.host === "codex"
              ? path.join(this.roots.codexHome, "AGENTS.md")
              : path.join(this.roots.claudeHome, "CLAUDE.md");
          const target = physical(physical(alias));
          const previous = rules.get(target);
          rules.set(
            target,
            previous !== undefined
              ? { ...previous, aliases: [...previous.aliases, alias] }
              : this.artifact({
                  identity: `rules:${target}`,
                  key,
                  entry,
                  destination: target,
                  current: target,
                  aliases: [alias],
                  intent: this.setup.rules.digest,
                  kind: "file",
                  expected: fact.value,
                  data: this.setup.rules.text,
                }),
          );
        }
      }
    }
    units.push(...rules.values());
    for (const [identity, plan, kind] of [
      ["opencode:projection", this.opencode, "opencode"],
      ["antigravity:projection", this.antigravity, "antigravity"],
    ] as const) {
      if (plan !== null) {
        units.push(
          this.artifact({
            identity,
            destination: plan.destination,
            current: plan.destination,
            aliases: [plan.destination],
            intent: plan.intent,
            kind,
          }),
        );
      }
    }
    for (const config of this.configurations) {
      if (ConfigurationItem.$is("BlockedConfiguration")(config)) {
        continue;
      }
      const data = ConfigurationItem.$is("FileConfiguration")(config)
        ? config.data
        : null;
      const fields = ConfigurationItem.$is("FileConfiguration")(config)
        ? null
        : config.fields;
      const syntax: FieldSyntax = ConfigurationItem.$is("NpmrcConfiguration")(
        config,
      )
        ? "npmrc"
        : ConfigurationItem.$is("JsonConfiguration")(config)
          ? "json"
          : "toml";
      const intent =
        data !== null
          ? bytesDigest(data)
          : canonicalJsonDigest(
              [...(fields ?? [])].sort(([a], [b]) => compareFieldPaths(a, b)),
            );
      units.push(
        this.artifact({
          identity: `configuration:${config.name}`,
          destination: config.destination,
          current: config.destination,
          aliases: [config.destination],
          intent,
          kind: fields !== null ? "fields" : "file",
          data,
          fields,
          syntax,
        }),
      );
    }
    // Install launchers and switch their callers before retiring the old helpers.
    for (const [launcher, name, filename] of RETIRED_PROJECTION_FILES) {
      const replacement = this.configurations.find(
        (config) => config.name === launcher,
      );
      if (replacement === undefined) {
        continue;
      }
      const destination = path.join(
        path.dirname(replacement.destination),
        filename,
      );
      const identity = `configuration:${name}`;
      if (!exists(this.receiptPath(identity))) {
        continue;
      }
      units.push(
        this.artifact({
          identity,
          destination,
          current: destination,
          aliases: [destination],
          intent: canonicalJsonDigest(ABSENT),
          kind: "retired-file",
        }),
      );
    }
    return units;
  }

  private artifact(
    fields: Partial<Artifact> &
      Pick<
        Artifact,
        "identity" | "destination" | "current" | "aliases" | "intent" | "kind"
      >,
  ): Artifact {
    return {
      key: null,
      entry: null,
      expected: null,
      data: null,
      fields: null,
      syntax: "toml",
      native: false,
      provenance: null,
      loaded: null,
      editedBeside: null,
      ...fields,
    };
  }

  private pluginArtifact(
    key: FactKey,
    entryName: string,
    entry: EntryRef | null,
    expected: FactValue,
    facts: ReadonlyMap<string, { readonly value: FactValue }>,
    observation: Observation | undefined,
    devicePaths: Readonly<Record<string, string>>,
  ): Artifact {
    const pluginKey: FactKey = {
      host: key.host,
      surface: "plugin",
      subject: key.subject,
    };
    const detail = observation?.details.get(factKeyId(pluginKey));
    const install =
      detail !== undefined && Detail.$is("InstallDetail")(detail)
        ? detail
        : null;
    const lock = this.setup.lock[entryName];
    const version = lock?.trees[key.host]?.version;
    const pkg = this.setup.packages[entryName];
    if (lock === undefined || version === undefined || pkg === undefined) {
      throw new ReadError({
        problem: `${key.subject}: setup.toml and lock.toml hold no complete entry for ${entryName}`,
        step: STEPS.newerRelease(),
      });
    }
    const at = key.subject.indexOf("@");
    const name = key.subject.slice(0, at);
    const marketplace = key.subject.slice(at + 1);
    const home =
      key.host === "codex" ? this.roots.codexHome : this.roots.claudeHome;
    const cacheVersion =
      key.host === "claude" ? version.replaceAll("+", "-") : version;
    let destination = path.join(
      home,
      "plugins",
      "cache",
      marketplace,
      name,
      cacheVersion,
    );
    let current = install !== null ? install.root : destination;
    const identity = `plugin:${key.host}:${key.subject}`;
    const placement = packagePlacement(pkg, key.host);
    const chosen = placement?.installs.find(
      (i) => pluginId(pkg.name, i, key.host) === key.subject,
    );
    const directory =
      chosen !== undefined && Install.$is("AlignedInstall")(chosen);
    if (directory) {
      destination = path.join(
        this.roots.claudeHome,
        "marketplaces",
        marketplace,
        "plugins",
        name,
        version,
      );
      current =
        install !== null && install.loaded !== null
          ? install.loaded
          : destination;
    }
    const installed = observation?.facts.get(factKeyId(pluginKey));
    let pin: Pin | null =
      installed !== undefined && FactValue.$is("PluginValue")(installed.value)
        ? installed.value.pin
        : null;
    const work = WORK_FOLDER.exec(path.basename(current));
    if (key.host === "codex" && work !== null) {
      const folder = work[1] ?? "";
      current = path.join(path.dirname(current), folder);
      pin =
        pin !== null && Pin.$is("Released")(pin)
          ? Pin.Released({ version: folder })
          : pin;
    }
    const desired = facts.get(factKeyId(pluginKey))?.value;
    const desiredPin =
      desired !== undefined && FactValue.$is("PluginValue")(desired)
        ? desired.pin
        : Pin.Unpinned();
    const needsNative =
      installed === undefined ||
      (!Pin.$is("Unpinned")(desiredPin) &&
        (pin === null || !pinsEqual(pin, desiredPin)));
    const fingerprint: Record<string, unknown> = {
      lock: canonicalLock(lock),
      package: canonicalPackage(pkg),
      notes: canonicalNoteRules(this.setup.noteRules),
      renderer: RENDERER,
      host: key.host,
      paths: devicePaths,
    };
    if (pkg.source !== null && EntrySource.$is("RepoSource")(pkg.source)) {
      const repository = this.setup.repos[pkg.source.repo];
      if (repository === undefined) {
        throw new ReadError({
          problem: `${pkg.name}: the setup has no repository ${pkg.source.repo}`,
          step: STEPS.newerRelease(),
        });
      }
      fingerprint["repository"] = {
        url: repository.url,
        commit: repository.commit,
        selection:
          pkg.source.path !== null
            ? { path: pkg.source.path }
            : { marketplace_plugin: pkg.name },
      };
    }
    return this.artifact({
      identity,
      key,
      entry,
      destination,
      current,
      aliases: [destination],
      intent: canonicalJsonDigest(fingerprint),
      kind: directory ? "directory" : "plugin",
      expected,
      native: needsNative && !directory,
      provenance: fingerprint,
      loaded: install?.loaded ?? null,
      editedBeside:
        key.host === "claude" && install === null && !directory
          ? this.editedBeside(identity, destination)
          : null,
    });
  }

  // The folder beside destination that the last sync accepted for a plugin of Claude Code's, when it was edited since.
  // An uninstall by hand leaves that folder, and the next install can write over it: Claude Code names the folder after a
  // version in the plugin or its marketplace, or after the commit.
  private editedBeside(identity: string, destination: string): string | null {
    let accepted: AcceptedRecord | null;
    try {
      accepted = this.accepted(identity);
    } catch {
      // The plan reports a receipt that can't be read.
      return null;
    }
    if (
      accepted === null ||
      samePath(accepted.path, destination) ||
      !samePath(path.dirname(accepted.path), path.dirname(destination))
    ) {
      return null;
    }
    try {
      const held = claudeCacheImage(accepted.path, this.imageCache);
      return isMissing(held) || same(held, accepted.image)
        ? null
        : accepted.path;
    } catch {
      // The plan names what blocks the folder, such as a link in it.
      return accepted.path;
    }
  }

  read(artifact: Artifact, target?: string): Image {
    const where = target ?? artifact.current;
    if (isClaudeCache(artifact)) {
      return claudeCacheImage(where, this.imageCache);
    }
    return image(
      where,
      artifact.fields?.map(([fieldPath]) => fieldPath) ?? null,
      artifact.syntax,
      this.imageCache,
    );
  }

  // Whether what is installed still is what the receipt accepted. A release that adds or drops a
  // managed key changes the field set, so every key either side names is read: the receipt's keys must
  // still hold their accepted values and a newly managed key must still be absent. A key that an earlier
  // release took out, and this one does not name, is the machine's own.
  private unchanged(
    artifact: Artifact,
    actual: unknown,
    accepted: unknown,
  ): boolean {
    if (same(actual, accepted)) {
      return true;
    }
    if (
      artifact.fields === null ||
      !isPlainRecord(accepted) ||
      typeof accepted["kind"] !== "string" ||
      !accepted["kind"].endsWith("-fields")
    ) {
      return false;
    }
    const planned = artifact.fields.map(([fieldPath]) => fieldPath);
    const recorded = new Map<string, unknown>();
    const paths: Array<FieldPath> = [];
    for (const field of recordedFields(accepted)) {
      if (
        field.present ||
        planned.some((key) => compareFieldPaths(key, field.path) === 0)
      ) {
        recorded.set(field.path.join("\0"), field.image);
        paths.push(field.path);
      }
    }
    paths.push(...planned);
    const current = readFieldsImage(artifact.current, paths, artifact.syntax);
    return (
      current.kind === accepted["kind"] &&
      "fields" in current &&
      current.fields.every((field) =>
        same(
          field,
          recorded.get(field.path.join("\0")) ?? {
            path: field.path,
            present: false,
          },
        ),
      )
    );
  }

  readAsRecorded(
    artifact: Artifact,
    pending: PendingRecord,
    target: string,
  ): Image {
    if (artifact.fields === null) {
      return this.read(artifact, target);
    }
    const recorded = recordedFields(pending.target.image);
    return readFieldsImage(
      target,
      recorded.map((field) => field.path),
      artifact.syntax,
    );
  }

  knownPending(artifact: Artifact, pending: PendingRecord): Image {
    const bound = resolvePendingWork(artifact.destination, pending);
    if (bound === null) {
      throw this.unknownPartial(artifact, pending);
    }
    let actual = this.readAsRecorded(artifact, pending, bound.destination);
    let displacedKnown = false;
    if (truthy(pending.displaced) && same(actual, ABSENT)) {
      if (
        exists(bound.displaced) &&
        same(
          this.readAsRecorded(artifact, pending, bound.displaced),
          pending.swap_before,
        )
      ) {
        displacedKnown = true;
        actual = ABSENT;
      }
    }
    if (
      !displacedKnown &&
      !same(actual, pending.target.image) &&
      !same(actual, pending.before)
    ) {
      throw this.unknownPartial(artifact, pending);
    }
    return actual;
  }

  /** Where the replacement stopped, or null when what is there doesn't fit it. */
  stopped(
    artifact: Artifact,
    pending: PendingRecord,
    held?: Image,
  ): Stop | null {
    const bound = resolvePendingWork(artifact.destination, pending);
    if (bound === null) {
      return null;
    }
    const target = bound.destination;
    const displaced = bound.displaced;
    const actual = held ?? this.readAsRecorded(artifact, pending, target);
    if (same(actual, pending.target.image)) {
      return "swapped";
    }
    const vacant = same(actual, ABSENT);
    if (exists(displaced) || isLinked(displaced)) {
      if (
        vacant &&
        ownWork(target, displaced) &&
        same(
          this.readAsRecorded(artifact, pending, displaced),
          pending.swap_before,
        )
      ) {
        return "aside";
      }
      return null;
    }
    if (same(actual, pending.destination_before)) {
      return "unstarted";
    }
    return vacant ? "lost" : null;
  }

  takenOver(
    artifact: Artifact,
    receipt: Receipt,
    pending: PendingRecord,
    state: Stop,
  ): {
    readonly accepted: AcceptedRecord | null;
    readonly read: Read;
    readonly verified: ReadonlyArray<readonly [string, unknown]>;
  } {
    const target = pending.target.path;
    const verified: Array<readonly [string, unknown]> = [
      [pending.before_path, pending.before],
    ];
    if (state === "aside" || state === "unstarted") {
      verified.push([target, pending.destination_before]);
    }
    const accepted = state === "swapped" ? pending.target : receipt.accepted;
    const read: Read = (where) =>
      state === "aside" && samePath(where, target)
        ? pending.swap_before
        : this.read(artifact, where);
    return { accepted, read, verified };
  }

  // A file this engine installed and recorded where it is, edited since. Apply keeps a copy it has read
  // back and installs the release over it. Content the engine never recorded there stays unverified.
  handEdited(
    artifact: Artifact,
    accepted: AcceptedRecord | null,
    actual: unknown,
  ): boolean {
    return (
      (artifact.kind === "file" || artifact.kind === "role") &&
      accepted !== null &&
      samePath(accepted.path, artifact.current) &&
      isPlainRecord(accepted.image) &&
      accepted.image["kind"] === "file" &&
      isPlainRecord(actual) &&
      actual["kind"] === "file" &&
      !this.unchanged(artifact, actual, accepted.image)
    );
  }

  // Whether apply may go on from a folder of Claude Code's that the engine can't account for, such as one
  // edited by hand. It copies the folder to the backup and writes the release beside it, so a session
  // that runs from the folder keeps it.
  copiedAside(artifact: Artifact, actual: unknown): boolean {
    return (
      isClaudeCache(artifact) &&
      isPlainRecord(actual) &&
      actual["kind"] === "tree" &&
      !hasUnowned(actual)
    );
  }

  // The edited folder beside the current one with what it holds, or null. Throws ConcurrentEditError where no copy can
  // hold all of it.
  besideCurrent(artifact: Artifact): readonly [string, Image] | null {
    const where = artifact.editedBeside;
    if (where === null) {
      return null;
    }
    const held = this.read(artifact, where);
    const unowned = unownedEntry(held);
    if (unowned !== undefined) {
      const entry = path.join(where, unowned);
      throw new ConcurrentEditError({
        problem: `Unowned tree content preserved: ${entry}`,
        step: STEPS.moveAside(entry),
      });
    }
    return [where, held];
  }

  baseline(
    artifact: Artifact,
    accepted: AcceptedRecord | null,
    read: Read,
    verified: ReadonlyArray<readonly [string, unknown]>,
  ): unknown {
    const actual = read(artifact.current);
    if (
      this.accountedFor(artifact, accepted, actual, verified) ||
      this.copiedAside(artifact, actual)
    ) {
      return actual;
    }
    const unowned = isClaudeCache(artifact) ? unownedEntry(actual) : undefined;
    throw new ConcurrentEditError({
      problem: `Unverified existing content preserved: ${this.named(artifact)}, which holds something that neither a receipt nor the release accounts for`,
      step:
        unowned === undefined
          ? this.afresh(artifact, accepted)
          : STEPS.moveAside(path.join(artifact.current, unowned)),
    });
  }

  accountedFor(
    artifact: Artifact,
    accepted: AcceptedRecord | null,
    actual: unknown,
    verified: ReadonlyArray<readonly [string, unknown]>,
  ): boolean {
    return (
      isMissing(actual) ||
      this.handEdited(artifact, accepted, actual) ||
      (accepted !== null &&
        samePath(accepted.path, artifact.current) &&
        this.unchanged(artifact, actual, accepted.image)) ||
      verified.some(
        ([place, held]) =>
          samePath(place, artifact.current) && same(actual, held),
      ) ||
      // A folder named for the image it holds is one the engine wrote and nobody edited, also when the
      // sync that wrote it stopped before its receipt.
      (isPlainRecord(actual) &&
        actual["kind"] === "tree" &&
        namedFor(path.basename(artifact.current), imageDigest(actual)))
    );
  }

  // What a replacement starts from, or ConcurrentEditError where prepare refuses to replace it. It
  // starts from the installed content when that is already the release, or else from a verified
  // baseline.
  before(
    artifact: Artifact,
    target: Image | null,
    accepted: AcceptedRecord | null,
    read: Read,
    verified: ReadonlyArray<readonly [string, unknown]>,
  ): { readonly start: unknown; readonly atTarget: unknown } {
    const atTarget = read(artifact.destination);
    const start =
      target !== null && same(atTarget, target)
        ? read(artifact.current)
        : this.baseline(artifact, accepted, read, verified);
    const unowned = unownedEntry(atTarget);
    if (unowned !== undefined) {
      const entry = path.join(artifact.destination, unowned);
      throw new ConcurrentEditError({
        problem: `Unowned tree content preserved: ${entry}`,
        step: STEPS.moveAside(entry),
      });
    }
    return { start, atTarget };
  }

  // The desired image for artifacts that need no build.
  desired(artifact: Artifact): Image | null {
    if (
      artifact.kind === "file" ||
      artifact.kind === "fields" ||
      artifact.kind === "retired-file"
    ) {
      return this.target(artifact, null, artifact.data);
    }
    if (artifact.kind === "loose") {
      return this.target(artifact, this.looseSource(artifact), null);
    }
    return null;
  }

  looseSource(artifact: Artifact): string {
    const skill: LooseSkill | undefined =
      artifact.entry !== null
        ? this.setup.loose[artifact.entry.name]
        : undefined;
    if (skill === undefined) {
      throw new ReadError({
        problem: `${this.named(artifact)}: the setup has no such loose skill`,
        step: STEPS.newerRelease(),
      });
    }
    const rootName = (["codex", "claude", "agents"] as const).find((root) =>
      samePath(
        path.join(this.skillRoot(root), skill.name),
        artifact.destination,
      ),
    );
    if (rootName === undefined) {
      throw new ReadError({
        problem: `no skill root holds ${artifact.destination}`,
        step: STEPS.newerRelease(),
      });
    }
    let source: string;
    if (EntrySource.$is("LocalSource")(skill.source)) {
      source = new PackageBuilder(
        this.setup,
        this.roots,
        this.roots.engine,
      ).local(skill.visibility, skill.source, rootName);
    } else {
      const privateRoot = rootOf(this.setup.roots, "private");
      if (privateRoot === null) {
        throw new ReadError({
          problem: `${skill.name}: its snapshot requires the private repository`,
          step: STEPS.fixNamed(),
        });
      }
      const snapshot = skill.source.snapshots[rootName];
      if (snapshot === undefined) {
        throw new ReadError({
          problem: `${skill.name}: the setup names no snapshot for ${rootName}`,
          step: STEPS.newerRelease(),
        });
      }
      source = path.join(
        privateRoot,
        "snapshots",
        snapshot.replace(/^sha256:/u, ""),
      );
    }
    if (this.roots.treeDigestSync(source) !== digestOf(artifact.expected)) {
      throw new ReadError({
        problem: `${skill.name}: source bytes do not match the locked loose skill: ${source}`,
        step: STEPS.newerRelease(),
      });
    }
    return source;
  }

  private skillRoot(root: SkillRoot): string {
    const homes: Readonly<Record<SkillRoot, string>> = {
      codex: this.roots.codexHome,
      claude: this.roots.claudeHome,
      agents: this.roots.agentsHome,
    };
    return path.join(homes[root], "skills");
  }

  target(
    artifact: Artifact,
    source: string | null,
    data: Uint8Array | null,
  ): Image {
    if (artifact.kind === "retired-file") {
      return ABSENT;
    }
    if (artifact.fields !== null) {
      return desiredFieldsImage(artifact.fields, artifact.syntax);
    }
    if (source === null) {
      return { kind: "file", sha256: bytesDigest(data ?? new Uint8Array()) };
    }
    const target = image(source);
    const entries = Object.keys(treeEntries(target));
    if (
      isClaudeCache(artifact) &&
      entries.some((entry) => entry === ".in_use" || entry === ".orphaned_at")
    ) {
      throw new ReadError({
        problem: `Claude runtime metadata is not source content: ${artifact.identity}: ${source}`,
        step: STEPS.newerRelease(),
      });
    }
    if (hasUnowned(target)) {
      throw new ReadError({
        problem: `Excluded source content is not ownership evidence: ${artifact.identity}: ${source}`,
        step: STEPS.newerRelease(),
      });
    }
    return target;
  }

  // The source the personal catalog names for a plugin, or null.
  private catalogSource(artifact: Artifact): string | null {
    const file = path.join(
      this.roots.agentsHome,
      "plugins",
      "marketplace.json",
    );
    const data = contents(file);
    const parsed: unknown =
      data !== null
        ? parseJson(new TextDecoder().decode(data), file, STEPS.fixNamed())
        : {};
    const plugins =
      isPlainRecord(parsed) && Array.isArray(parsed["plugins"])
        ? parsed["plugins"]
        : [];
    const name = (artifact.key?.subject ?? "").split("@")[0];
    const listed: unknown =
      plugins.find(
        (plugin) => isPlainRecord(plugin) && plugin["name"] === name,
      ) ?? {};
    const source = isPlainRecord(listed) ? listed["source"] : undefined;
    if (
      !isPlainRecord(source) ||
      source["source"] !== "local" ||
      typeof source["path"] !== "string"
    ) {
      return null;
    }
    return path.join(path.dirname(this.roots.agentsHome), source["path"]);
  }

  // An in-step Codex personal plugin in a folder the engine named needs the catalog to name the source
  // staged for that folder, which carries the folder's name as its version.
  private catalogStep(
    artifact: Artifact,
    accepted: AcceptedRecord,
  ): Assessment {
    if (
      !isCatalogued(artifact) ||
      samePath(accepted.path, artifact.destination)
    ) {
      return NONE;
    }
    const source = accepted.source ?? null;
    const named = this.catalogSource(artifact);
    if (source === null || named === null || !samePath(named, source.path)) {
      return assessed(
        "changed",
        "Point the personal catalog at the adapted build, with its folder's name as its version",
      );
    }
    const actual = image(source.path, null, "toml", this.imageCache);
    if (isMissing(actual)) {
      return assessed(
        "changed",
        "Stage the adapted build the personal catalog names again",
      );
    }
    if (!same(actual, source.image)) {
      return edited(
        `The adapted build the personal catalog names was edited: ${source.path}`,
        STEPS.moveAside(source.path),
      );
    }
    return NONE;
  }

  private step(
    artifact: Artifact,
    accepted: AcceptedRecord | null,
  ): Assessment {
    const actual = this.read(artifact);
    if (accepted !== null) {
      if (!samePath(accepted.path, artifact.current)) {
        return assessed(
          "changed",
          this.besideCurrent(artifact) === null
            ? "Verify the installation at its new location"
            : "Copy the edited folder to the backup, then write the release beside it",
        );
      }
      if (!this.unchanged(artifact, actual, accepted.image)) {
        if (isMissing(actual)) {
          return assessed("missing", "Recreate an absent managed artifact");
        }
        if (this.handEdited(artifact, accepted, actual)) {
          return assessed(
            "changed",
            "Back up the hand edit, then install the release over it",
          );
        }
        const unowned = unownedEntry(actual);
        if (unowned !== undefined) {
          const entry = path.join(artifact.current, unowned);
          return edited(
            `Unowned tree content preserved: ${entry}`,
            STEPS.moveAside(entry),
          );
        }
        if (this.copiedAside(artifact, actual)) {
          return assessed(
            "changed",
            "Copy the edited folder to the backup, then write the release beside it",
          );
        }
        if (accepted.intent !== artifact.intent) {
          return assessed(
            "changed",
            "Verify exact desired content before replacing a stale receipt",
          );
        }
        if (same(actual, accepted.source?.image ?? null)) {
          return assessed(
            "changed",
            "Write the accepted image again in place of the copy Codex made of its catalog source",
          );
        }
        return edited(
          `Installed bytes differ from the accepted image: ${artifact.current}`,
          (artifact.kind === "plugin" || artifact.kind === "loose") &&
            actual.kind === "tree" &&
            isPlainRecord(accepted.image) &&
            accepted.image["kind"] === "tree"
            ? STEPS.backedUp()
            : this.afresh(artifact, accepted),
        );
      }
      if (
        accepted.intent === artifact.intent &&
        same(accepted.bindings, bindings(artifact.aliases))
      ) {
        // That folder is the built release itself, so it holds the locked tree, while the cache holds
        // the accepted image of the release with its install overlay.
        if (
          artifact.loaded !== null &&
          this.roots.treeDigestSync(artifact.loaded, this.imageCache) !==
            digestOf(artifact.expected)
        ) {
          return edited(
            `The folder Claude Code runs it from, ${artifact.loaded}, differs from its locked release`,
            STEPS.moveBuild(artifact.loaded),
          );
        }
        // An uninstall by hand takes the plugin out of Claude Code's record and leaves its folder.
        if (isClaudeCache(artifact) && artifact.native) {
          return assessed(
            "missing",
            "Install the release, which Claude Code's record doesn't name",
          );
        }
        return this.catalogStep(artifact, accepted);
      }
      return assessed("changed", "Prepare the reviewed desired image");
    }
    if (isMissing(actual)) {
      return assessed("missing", "Create an absent managed artifact");
    }
    return assessed(
      "changed",
      "Verify pinned desired bytes before receipt-only adoption; mismatches are refused",
    );
  }

  // What the aligned build's earlier accepted folder holds now, which apply checks again before it
  // accepts the build. Throws ConcurrentEditError where that content was edited.
  directoryEvidence(
    artifact: Artifact,
    receipt: Receipt | null,
  ): ReadonlyArray<readonly [string, Image]> {
    const accepted = receipt?.accepted ?? null;
    if (accepted === null) {
      return [];
    }
    const actual =
      accepted.delivery === "directory"
        ? image(accepted.path, null, "toml", this.imageCache)
        : claudeCacheImage(accepted.path, this.imageCache);
    const isDestination = samePath(accepted.path, artifact.destination);
    if (
      !isMissing(actual) &&
      !same(actual, accepted.image) &&
      !(
        isDestination &&
        this.roots.treeDigestSync(accepted.path, this.imageCache) ===
          digestOf(artifact.expected)
      )
    ) {
      throw new ConcurrentEditError({
        problem: `Previously accepted aligned content was edited: ${accepted.path}`,
        step: STEPS.moveBuild(accepted.path),
      });
    }
    // The apply publishes the new build before it asks again, and checks that folder itself.
    return isDestination ? [] : [[accepted.path, actual]];
  }

  // What the plan reports for one artifact: null when it is in step.
  assess(candidate: Artifact): Assessment {
    if (candidate.kind === "retired-file" && isLinked(candidate.destination)) {
      return NONE;
    }
    const { artifact, receipt } = this.resolveArtifact(candidate);
    return this.assessWith(artifact, receipt);
  }

  private assessWith(artifact: Artifact, receipt: Receipt | null): Assessment {
    const pending = receipt?.pending ?? null;
    const accepted = receipt?.accepted ?? null;
    if (artifact.kind === "retired-file") {
      const record = pending?.target ?? accepted;
      if (
        record === null ||
        !samePath(record.path, artifact.destination) ||
        (pending === null &&
          (!isFile(artifact.destination) ||
            !same(this.read(artifact), record.image)))
      ) {
        return NONE;
      }
    }
    if (
      pending !== null &&
      (artifact.kind === "plugin" || artifact.kind === "directory")
    ) {
      // Only an engine that swapped plugin folders in place wrote these; no device held one on
      // 2026-11-30, and this engine does not recover them.
      throw new ReadError(
        this.startOver(
          artifact,
          `its receipt records an in-place plugin replacement that an earlier engine left unfinished, which this engine does not recover: ${this.receiptPath(artifact.identity)}`,
        ),
      );
    }
    if (artifact.kind === "directory") {
      this.directoryEvidence(artifact, receipt);
      const accepted = receipt?.accepted ?? null;
      const actual = this.read(artifact);
      if (accepted !== null && !isMissing(actual)) {
        if (
          !same(actual, accepted.image) &&
          this.roots.treeDigestSync(artifact.current, this.imageCache) !==
            digestOf(artifact.expected)
        ) {
          throw new ConcurrentEditError({
            problem: `Loaded aligned build differs from its accepted image: ${this.named(artifact)}`,
            step: STEPS.moveBuild(artifact.current),
          });
        }
        if (
          accepted.delivery === "directory" &&
          accepted.path === artifact.destination &&
          samePath(artifact.current, artifact.destination) &&
          accepted.intent === artifact.intent &&
          same(actual, accepted.image)
        ) {
          return NONE;
        }
      }
      return assessed(
        "changed",
        "Verify and accept the catalog-selected aligned build",
      );
    }
    if (pending !== null && receipt !== null) {
      const state = this.stopped(artifact, pending);
      if (pending.target.intent === artifact.intent && state !== "lost") {
        this.knownPending(artifact, pending);
        return assessed("changed", "Finish a verified pending replacement");
      }
      if (state === null) {
        throw this.unknownPartial(artifact, pending);
      }
      const over = this.takenOver(artifact, receipt, pending, state);
      this.before(
        artifact,
        this.desired(artifact),
        over.accepted,
        over.read,
        over.verified,
      );
      return assessed(
        "changed",
        "Take over a stopped replacement for the newer release",
      );
    }
    const outcome = this.step(artifact, accepted);
    if (outcome.kind === "changed") {
      const target = this.desired(artifact);
      if (target !== null) {
        // prepare replaces only content it can account for, so the check asks prepare's question
        // wherever it has the release's image without a build.
        this.before(
          artifact,
          target,
          accepted,
          (where) => this.read(artifact, where),
          [],
        );
      }
    }
    return outcome;
  }

  // Codex's plugin/list refresh reinstalls each plugin of a non-curated marketplace whose source gives
  // a version other than its folder's name, and deletes its other folders. Sync points only the
  // personal catalog's source at the adapted build, so any other marketplace would lose it.
  private readonly refusal = Effect.fnUntraced(function* (
    this: AcceptedInstallations,
    artifact: Artifact,
  ): Effect.fn.Return<Assessment | null> {
    const { kind, key, entry } = artifact;
    const pkg = this.setup.packages[entry?.name ?? ""];
    if (
      kind !== "plugin" ||
      key?.host !== "codex" ||
      isCatalogued(artifact) ||
      pkg === undefined
    ) {
      return null;
    }
    const marketplace = key.subject.split("@").slice(1).join("@");
    return yield* isCodexBuildAdapted(
      this.setup,
      this.roots,
      pkg,
      key.subject,
    ).pipe(
      Effect.match({
        onFailure: ({ message }) => assessed("incomplete", message),
        onSuccess: (isAdapted) =>
          isAdapted
            ? assessed(
                "refused",
                stopText({
                  problem:
                    "its install overlay changes the plugin, and Codex would replace that " +
                    `adapted build with the ${marketplace} marketplace's release whenever a client lists plugins, ` +
                    'because sync points only the personal marketplace at adapted builds; install it with via = "personal", or drop the overlay',
                  step: STEPS.newerRelease(),
                }),
              )
            : null,
      }),
    );
  });

  // Files and Claude Code's plugin folders have their own verified copy step. Move only folders
  // previously installed at this path, never a link, an unfinished swap or a run folder.
  editedFolders(
    observations: Readonly<Partial<Record<Host, Observation>>>,
  ): ReadonlyArray<EditedFolder> {
    const edits: Array<EditedFolder> = [];
    for (const artifact of this.artifacts(observations)) {
      if (
        (artifact.kind !== "plugin" && artifact.kind !== "loose") ||
        isClaudeCache(artifact) ||
        isLinked(artifact.current)
      ) {
        continue;
      }
      let receipt: Receipt | null;
      let actual: Image;
      try {
        receipt = this.receipt(artifact);
        const accepted = receipt?.accepted;
        if (
          receipt?.pending !== null ||
          !accepted ||
          !samePath(accepted.path, artifact.current) ||
          !isPlainRecord(accepted.image) ||
          accepted.image["kind"] !== "tree"
        ) {
          continue;
        }
        actual = this.read(artifact);
        if (
          actual.kind !== "tree" ||
          hasUnowned(actual) ||
          this.unchanged(artifact, actual, accepted.image)
        ) {
          continue;
        }
        if (artifact.kind === "plugin" && accepted.intent !== artifact.intent) {
          if (
            !same(actual, accepted.source?.image ?? null) &&
            !namedFor(path.basename(artifact.current), imageDigest(actual))
          ) {
            edits.push({ artifact, receipt, actual, upgrade: true });
          }
          continue;
        }
      } catch {
        // An unreadable receipt or copy stays for the plan to report.
        continue;
      }
      let edited: boolean;
      try {
        edited = this.assess(artifact).kind === "local-edit";
      } catch (error) {
        edited = error instanceof ConcurrentEditError;
      }
      if (edited) {
        edits.push({ artifact, receipt, actual, upgrade: false });
      }
    }
    return edits;
  }

  expand(value: string): string {
    const tokens = [
      ["home", this.roots.home],
      ["codex_home", this.roots.codexHome],
      ["claude_home", this.roots.claudeHome],
      ["agents_home", this.roots.agentsHome],
      ["engine", this.roots.engine],
    ] as const;
    for (const [token, base] of tokens) {
      const prefix = `{${token}}`;
      if (value === prefix || value.startsWith(`${prefix}/`)) {
        const relative = value.slice(prefix.length).replace(/^\/+/u, "");
        const parts = relative
          .split("/")
          .filter((part) => part !== "" && part !== ".");
        if (
          parts.includes("..") ||
          relative.includes("\\") ||
          relative.includes(":")
        ) {
          break;
        }
        return path.join(base, ...parts);
      }
    }
    throw new ReadError({
      problem: `Not a managed device-relative path: ${value}`,
      step: STEPS.newerRelease(),
    });
  }

  // The plan's rows for everything this device accepted: one per artifact that is not in step, one per
  // configuration this device cannot satisfy, and one when the runtime configuration does not validate.
  readonly inspect = Effect.fnUntraced(function* (
    this: AcceptedInstallations,
    observations: Readonly<Partial<Record<Host, Observation>>>,
    validate: RuntimeValidator,
  ): Effect.fn.Return<InspectResult> {
    const { artifacts, differences } = yield* this.assessAll(observations);
    const configurations = this.configurations;
    const roots = this.roots;
    if (
      configurations.length === 0 ||
      differences.some((difference) => difference.key === null)
    ) {
      return { artifacts, differences };
    }
    return yield* validate(configurations, roots).pipe(
      Effect.as({ artifacts, differences }),
      Effect.catch((error) =>
        Effect.succeed({
          artifacts,
          differences: [
            ...differences,
            ownedDifference(
              "incomplete",
              null,
              null,
              null,
              `Runtime configuration validation failed: ${errorMessage(error)}`,
              error._tag === "ModelNotOffered"
                ? {
                    source: "codex app-server model/list",
                    reason: error.message,
                    surfaces: new Set(),
                    subjects: null,
                    missingTree: null,
                    online: true,
                  }
                : null,
            ),
          ],
        }),
      ),
    );
  });

  /** What the plan reports for one artifact, a check that can't be made included. */
  private assessOrSay(artifact: Artifact): Assessment {
    try {
      return this.assess(artifact);
    } catch (error) {
      const step = barredStep(error);
      const text = pythonErrorText(error);
      return error instanceof ConcurrentEditError
        ? edited(error.problem, error.step)
        : assessed("incomplete", step === null ? text : withStep(text, step));
    }
  }

  private readonly assessAll = Effect.fnUntraced(function* (
    this: AcceptedInstallations,
    observations: Readonly<Partial<Record<Host, Observation>>>,
  ): Effect.fn.Return<InspectResult> {
    const artifacts = this.artifacts(observations);
    const differences: Array<Difference> = [];
    for (const artifact of artifacts) {
      if (artifact.key !== null) {
        const observation = observations[artifact.key.host];
        const fact = {
          key: artifact.key,
          value: artifact.expected ?? FactValue.TreeValue({ digest: "" }),
          entry: artifact.entry?.name ?? null,
          follows:
            artifact.key.surface === "tree"
              ? {
                  host: artifact.key.host,
                  surface: "plugin" as const,
                  subject: artifact.key.subject,
                }
              : null,
        };
        const cause = observation?.unknown.find((u) => unknownCovers(u, fact));
        if (cause !== undefined) {
          differences.push(
            ownedDifference(
              "incomplete",
              artifact.key,
              artifact.expected,
              artifact.entry,
              `${cause.source}: ${cause.reason}`,
              cause,
            ),
          );
          continue;
        }
      }
      let outcome = this.assessOrSay(artifact);
      if (outcome.kind !== null && outcome.kind !== "incomplete") {
        outcome = (yield* this.refusal(artifact)) ?? outcome;
      }
      if (outcome.kind !== null) {
        differences.push(
          ownedDifference(
            outcome.kind,
            artifact.key,
            artifact.expected,
            artifact.entry,
            assessmentText(artifact, outcome),
          ),
        );
      }
    }
    for (const config of this.configurations) {
      if (ConfigurationItem.$is("BlockedConfiguration")(config)) {
        differences.push(
          ownedDifference(
            "incomplete",
            null,
            null,
            null,
            `configuration:${config.name}: ${config.reason}`,
          ),
        );
      }
    }
    return { artifacts, differences };
  });
}

export type RuntimeValidator = (
  configurations: ReadonlyArray<ConfigurationItem>,
  roots: DeviceRoots,
) => Effect.Effect<void, RuntimeValidationError | ModelNotOffered>;

export interface InspectResult {
  readonly artifacts: ReadonlyArray<Artifact>;
  readonly differences: ReadonlyArray<Difference>;
}

function ownedDifference(
  kind: DifferenceKind,
  key: FactKey | null,
  expected: FactValue | null,
  entry: EntryRef | null,
  detail: string,
  cause: Unknown | null = null,
): Difference {
  return {
    kind,
    key,
    expected,
    observed: null,
    entry,
    follows: null,
    host: null,
    detail,
    cause,
  };
}

function hasTraversalSegment(target: string): boolean {
  return target.split(/[\\/]/u).some((segment) => segment === "..");
}

/** The text of a receipt, or null when there is none. One that can't be read is not a missing one. */
function readReceiptText(file: string): string | null {
  try {
    return fs.readFileSync(file, "utf8");
  } catch (error) {
    if (["ENOENT", "ENOTDIR"].includes(errorCode(error))) return null;
    throw error;
  }
}

function lstatOrUndefined(target: string): fs.Stats | undefined {
  try {
    return fs.lstatSync(target);
  } catch {
    return undefined;
  }
}

/** The folder itself, or the nearest one above it that exists. */
function nearest(folder: string): string {
  let at = path.resolve(folder);
  while (lstatOrUndefined(at) === undefined && path.dirname(at) !== at) {
    at = path.dirname(at);
  }
  return at;
}

/** Resolve the physical parent directory without following symlinks at the directory itself or at the
 * first existing ancestor of a missing-parent chain. */
function physicalParent(dir: string): string | null {
  const at = nearest(dir);
  if (lstatOrUndefined(at)?.isDirectory() !== true) return null;
  try {
    return path.join(fs.realpathSync(at), path.relative(at, path.resolve(dir)));
  } catch {
    return null;
  }
}

export interface ValidatedWork {
  readonly work: string;
  readonly held: string;
}

export interface ValidatedPendingWork {
  readonly destination: string;
  readonly work: string;
  readonly staged: string;
  readonly displaced: string;
}

/** Validate held against destination's own work folder and bind to the trusted destination's physical parent. */
export function resolveOwnWork(
  destination: string,
  held: string,
): ValidatedWork | null {
  if (
    !path.isAbsolute(destination) ||
    !path.isAbsolute(held) ||
    hasTraversalSegment(destination) ||
    hasTraversalSegment(held)
  ) {
    return null;
  }
  const destResolved = path.resolve(destination);
  const destParent = path.dirname(destResolved);
  const heldResolved = path.resolve(held);
  const workResolved = path.dirname(heldResolved);
  const prefix = `.sync-${path.basename(destResolved)}-`;
  const name = path.basename(workResolved);
  const leaf = path.basename(heldResolved);
  if (
    !samePath(path.dirname(workResolved), destParent) ||
    !name.startsWith(prefix) ||
    !/^[0-9a-f]{32}$/u.test(name.slice(prefix.length)) ||
    (leaf !== "staged" && leaf !== "displaced")
  ) {
    return null;
  }
  const boundParent = physicalParent(destParent);
  if (boundParent === null) {
    return null;
  }
  const physicalWork = path.join(boundParent, name);
  const physicalHeld = path.join(physicalWork, leaf);
  if (
    isLinked(physicalWork) ||
    !isDirectory(physicalWork) ||
    isLinked(physicalHeld)
  ) {
    return null;
  }
  return { work: physicalWork, held: physicalHeld };
}

// Whether held is the staged tree or the tree moved aside in one of destination's own work folders.
export function ownWork(destination: string, held: string): boolean {
  return resolveOwnWork(destination, held) !== null;
}

/** Validate target, staging and displaced paths of a pending receipt as a single unit against destination's
 * designated swap directory, rejecting parent-traversal segments and binding all paths to destination's
 * physical parent. */
export function resolvePendingWork(
  destination: string,
  pending: PendingRecord,
): ValidatedPendingWork | null {
  const target = pending.target.path;
  const staged = pending.staged;
  const displaced = pending.displaced;
  if (
    !path.isAbsolute(destination) ||
    !path.isAbsolute(target) ||
    !path.isAbsolute(staged) ||
    !path.isAbsolute(displaced) ||
    hasTraversalSegment(destination) ||
    hasTraversalSegment(target) ||
    hasTraversalSegment(staged) ||
    hasTraversalSegment(displaced) ||
    !samePath(target, destination)
  ) {
    return null;
  }
  const destResolved = path.resolve(destination);
  const destParent = path.dirname(destResolved);
  const stagedResolved = path.resolve(staged);
  const displacedResolved = path.resolve(displaced);
  const workResolved = path.dirname(stagedResolved);
  const prefix = `.sync-${path.basename(destResolved)}-`;
  const name = path.basename(workResolved);
  if (
    path.basename(stagedResolved) !== "staged" ||
    path.basename(displacedResolved) !== "displaced" ||
    !name.startsWith(prefix) ||
    !/^[0-9a-f]{32}$/u.test(name.slice(prefix.length))
  ) {
    return null;
  }
  if (
    !samePath(stagedResolved, path.join(workResolved, "staged")) ||
    !samePath(displacedResolved, path.join(workResolved, "displaced")) ||
    !samePath(path.dirname(displacedResolved), workResolved) ||
    !samePath(path.dirname(workResolved), destParent)
  ) {
    return null;
  }
  const boundParent = physicalParent(destParent);
  if (boundParent === null) {
    return null;
  }
  const physicalWork = path.join(boundParent, name);
  const physicalStaged = path.join(physicalWork, "staged");
  const physicalDisplaced = path.join(physicalWork, "displaced");
  const physicalDest = path.join(boundParent, path.basename(destResolved));
  if (
    isLinked(physicalWork) ||
    isLinked(physicalStaged) ||
    isLinked(physicalDisplaced)
  ) {
    return null;
  }
  if (exists(physicalWork) && !isDirectory(physicalWork)) {
    return null;
  }
  return {
    destination: physicalDest,
    work: physicalWork,
    staged: physicalStaged,
    displaced: physicalDisplaced,
  };
}

/** Validate target, staging and displaced paths of a pending receipt as a single unit against destination's
 * designated swap directory. Permits a genuinely missing work folder on first attempt while validating its
 * location, naming and existing parent chain independently of existence. */
export function ownPendingWork(
  destination: string,
  pending: PendingRecord,
): boolean {
  return resolvePendingWork(destination, pending) !== null;
}

function assessmentText(artifact: Artifact, outcome: Assessment): string {
  const problem = `${artifact.identity}: ${outcome.detail}`;
  return outcome.kind === "local-edit"
    ? stopText({ problem, step: outcome.step })
    : problem;
}

// Whether a key that a receipt records and the release no longer names is taken out of the file. OpenCode's
// generated agents stay out. A mise key goes once, and what a machine adds under it later is its own.
function leavesWhenDropped(identity: string, field: RecordedField): boolean {
  return identity === "configuration:opencode"
    ? isOpencodeAgentField(field.path)
    : identity === "configuration:mise-tools" && field.present;
}

function isOpencodeAgentField(key: FieldPath): boolean {
  const [section, name, field] = key;
  if (section !== "agents") return false;
  return key.length === 2
    ? name === "comment-sicko" || name?.startsWith("pstack-") === true
    : key.length === 3 &&
        (name === "general" || name === "explore") &&
        field === "model";
}

/** The new link that keeps bound from resolving as its receipt recorded it, in the place of an installed copy or of the
 * folder that holds a plugin's or a skill's copies. Null for any other change: a link above may lead to much more than
 * this installation, so then the receipt has to go. */
function newLink(
  recorded: unknown,
  bound: string,
  kind: ArtifactKind | null,
): string | null {
  const links =
    isPlainRecord(recorded) && Array.isArray(recorded["links"])
      ? recorded["links"]
      : [];
  const isNew = (place: string) =>
    isLinked(place) &&
    !links.some((link) => isPlainRecord(link) && link["path"] === place);
  if (isNew(bound)) return bound;
  const folder = path.dirname(bound);
  return (kind === "plugin" || kind === "loose") && isNew(folder)
    ? folder
    : null;
}

const bareKey = (key: string) => (/^[\w-]+$/u.test(key) ? key : jsonText(key));

/** A value as its file writes it, so that a reader can copy it from a message. */
function written(value: unknown, syntax: FieldSyntax): string {
  if (syntax === "npmrc" && typeof value === "string") return value;
  if (syntax !== "toml") return stringifyJson(value);
  if (Array.isArray(value)) {
    return `[${value.map((item) => written(item, syntax)).join(", ")}]`;
  }
  if (isPlainRecord(value)) {
    const pairs = Object.entries(value).map(
      ([key, item]) => `${bareKey(key)} = ${written(item, syntax)}`,
    );
    return `{ ${pairs.join(", ")} }`;
  }
  return stringifyJson(value);
}

interface RecordedField {
  readonly path: FieldPath;
  readonly present: boolean;
  /** The field as the receipt holds it. */
  readonly image: Readonly<Record<string, unknown>>;
}

function recordedFields(value: unknown): ReadonlyArray<RecordedField> {
  const fields =
    isPlainRecord(value) && Array.isArray(value["fields"])
      ? value["fields"]
      : [];
  return fields.flatMap((field: unknown) =>
    isPlainRecord(field) && Array.isArray(field["path"])
      ? [
          {
            path: field["path"].map(String),
            present: field["present"] === true,
            image: field,
          },
        ]
      : [],
  );
}

function truthy(value: unknown): boolean {
  if (
    value === null ||
    value === undefined ||
    value === false ||
    value === ""
  ) {
    return false;
  }
  if (isPlainRecord(value)) {
    return Object.keys(value).length > 0;
  }
  return true;
}

export function digestOf(value: FactValue | null): string {
  if (
    value !== null &&
    (FactValue.$is("TreeValue")(value) || FactValue.$is("FileValue")(value))
  ) {
    return value.digest;
  }
  return "";
}

function parseJson(text: string, where: string, step: string): unknown {
  try {
    return decodeJson(text);
  } catch (error) {
    throw new ReadError({ problem: `${where}: ${errorMessage(error)}`, step });
  }
}
