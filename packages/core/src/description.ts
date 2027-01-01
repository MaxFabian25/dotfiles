import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { Data, Schema } from "effect";
import { profileHasCapability } from "./host-profile.ts";
import type { HostProfile } from "./host-profile.ts";
import {
  ALIGNED_MARKETPLACE,
  ENGINE_MARKETPLACE,
  canonicalJsonDigest,
  compareCodeUnits,
} from "./host-state.ts";
import type {
  Commit,
  DeviceList,
  Digest,
  EntryName,
  FactKey,
  Host,
  Platform,
  RepoName,
  SkillMode,
} from "./host-state.ts";
import { RUNTIME_DEVICES } from "./runtime-pin.ts";
import type { RuntimePins } from "./runtime-pin.ts";

export const SCHEMA_VERSION = 1;

export const VisibilitySchema = Schema.Literals(["public", "private"]);
export type Visibility = typeof VisibilitySchema.Type;

export const HooksSchema = Schema.Literals(["off", "trusted"]);
export type Hooks = typeof HooksSchema.Type;

export function isHooks(value: unknown): value is Hooks {
  return value === "off" || value === "trusted";
}

export const ToolNotesSchema = Schema.Literals(["audit", "apply", "exempt"]);
export type ToolNotes = typeof ToolNotesSchema.Type;

export function isToolNotes(value: unknown): value is ToolNotes {
  return value === "audit" || value === "apply" || value === "exempt";
}

export const SkillRootSchema = Schema.Literals(["codex", "agents", "claude"]);
export type SkillRoot = typeof SkillRootSchema.Type;
export const ALL_SKILL_ROOTS: ReadonlyArray<SkillRoot> = [
  "codex",
  "agents",
  "claude",
];

export function isSkillRoot(value: unknown): value is SkillRoot {
  return value === "codex" || value === "agents" || value === "claude";
}

export const HOST_TOGGLES: Readonly<Record<Host, EntryName>> = {
  codex: "hosts/codex.toml",
  claude: "hosts/claude.toml",
};
export const RULES_ENTRY: EntryName = "rules/AGENTS.md";

export interface Roots {
  readonly publicRoot: string;
  readonly privateRoot: string | null;
}

function nonEmpty(value: string | undefined): string | undefined {
  return value !== undefined && value.length > 0 ? value : undefined;
}

export function isPublicOnlyEnv(
  env: Readonly<Record<string, string | undefined>> = process.env,
): boolean {
  const value = env["DOTFILES_PUBLIC_ONLY"]?.trim().toLowerCase();
  return value === "1" || value === "true";
}

export function isFolder(folder: string): boolean {
  return fs.existsSync(folder) && fs.statSync(folder).isDirectory();
}

export function resolveRoots(options?: {
  readonly publicRoot?: string | undefined;
  readonly privateRoot?: string | undefined;
  readonly publicOnly?: boolean | undefined;
  readonly engineDir?: string | undefined;
  readonly create?: boolean | undefined;
  readonly env?: Readonly<Record<string, string | undefined>> | undefined;
}): Roots {
  const env = options?.env ?? process.env;
  const engineDir =
    options?.engineDir ?? path.resolve(import.meta.dir, "../../..");
  const publicRoot =
    nonEmpty(options?.publicRoot) ??
    nonEmpty(env["AGENT_SETUP_PUBLIC"]) ??
    path.join(engineDir, "setup");
  const explicitPrivate = nonEmpty(options?.privateRoot);
  const publicOnly = options?.publicOnly ?? isPublicOnlyEnv(env);
  if (publicOnly && explicitPrivate !== undefined) {
    throw new DescriptionError({
      problems: ["--public-only cannot be combined with --private"],
    });
  }
  if (publicOnly) {
    return { publicRoot, privateRoot: null };
  }
  let privateRoot: string | null =
    explicitPrivate ?? nonEmpty(env["AGENT_SETUP_PRIVATE"]) ?? null;
  if (privateRoot === null) {
    const beside = (name: string) =>
      path.join(path.dirname(engineDir), name, "setup");
    const usual = beside("dotfiles-private");
    // A release worktree is NAME/public beside NAME/private. Beside a checkout of another name, private can be anything.
    const inRelease = path.basename(engineDir) === "public";
    privateRoot =
      [usual, ...(inRelease ? [beside("private")] : [])].find(isFolder) ??
      (options?.create === true ? usual : null);
  }
  return { publicRoot, privateRoot };
}

export function rootOf(roots: Roots, visibility: Visibility): string | null {
  return visibility === "public" ? roots.publicRoot : roots.privateRoot;
}

export function entryPath(
  root: string,
  kind: "packages" | "repos" | "skills",
  name: string,
): string {
  return path.join(root, kind, `${name}.toml`);
}

function posixBasename(posixPath: string): string {
  const trimmed = posixPath.replace(/\/+$/u, "");
  const idx = trimmed.lastIndexOf("/");
  return idx === -1 ? trimmed : trimmed.slice(idx + 1);
}

export interface Origin {
  readonly repository: string;
  readonly path: string;
  readonly commit: Commit | null;
}

export type Recipe = Data.TaggedEnum<{
  readonly GenericRecipe: {
    readonly repository: string;
    readonly commit: Commit;
    readonly subdirectory: string | null;
    readonly manifest: string;
    readonly select: ReadonlyArray<string>;
  };
  readonly CourseRecipe: {
    readonly repository: string;
    readonly commit: Commit;
    readonly select: ReadonlyArray<string>;
    readonly prefix: string;
    readonly trimDescriptions: ReadonlyArray<string>;
  };
  readonly PublicEmilRecipe: {
    readonly repository: string;
    readonly commit: Commit;
    readonly select: ReadonlyArray<string>;
  };
  readonly SnapshotRecipe: {
    readonly snapshot: Digest;
    readonly origins: Readonly<Record<string, Origin>>;
  };
}>;
export const Recipe = Data.taggedEnum<Recipe>();

export function recipeSkills(recipe: Recipe): ReadonlyArray<string> {
  return Recipe.$match(recipe, {
    GenericRecipe: (r) => r.select.map(posixBasename),
    PublicEmilRecipe: (r) => r.select.map(posixBasename),
    CourseRecipe: (r) =>
      r.select.map((item) => `${r.prefix}${posixBasename(item)}`),
    SnapshotRecipe: (r) => Object.keys(r.origins),
  });
}

export interface Frozen {
  readonly since: string;
  readonly upstream: string;
  readonly reason: string;
}

export type EntrySource = Data.TaggedEnum<{
  readonly BuildSource: {
    readonly recipe: Recipe;
    readonly packaging: number;
    readonly displayName: string;
    readonly frozen: Frozen | null;
    readonly metadata: Readonly<Record<string, unknown>>;
  };
  readonly RepoSource: {
    readonly repo: RepoName;
    readonly path: string | null;
    readonly imports: Readonly<Record<string, Digest>>;
  };
  readonly LocalSource: {
    readonly path: string;
    /** Worked out from the files under `path` by loadSetup. Setup files don't store it. */
    readonly digest: Digest;
    readonly variants: Readonly<Record<string, string>>;
  };
  readonly SnapshotSource: {
    readonly snapshots: Readonly<Partial<Record<SkillRoot, Digest>>>;
  };
}>;
export const EntrySource = Data.taggedEnum<EntrySource>();

export type BuildSource = Extract<
  EntrySource,
  { readonly _tag: "BuildSource" }
>;
export type RepoSource = Extract<EntrySource, { readonly _tag: "RepoSource" }>;
export type LocalSource = Extract<
  EntrySource,
  { readonly _tag: "LocalSource" }
>;
export type SnapshotSource = Extract<
  EntrySource,
  { readonly _tag: "SnapshotSource" }
>;
export type PackageSource = BuildSource | RepoSource | LocalSource | null;

export type Install = Data.TaggedEnum<{
  readonly EngineInstall: {
    readonly enabled: boolean;
    readonly keepCurrent: boolean;
  };
  readonly AlignedInstall: {
    readonly enabled: boolean;
    readonly agents: ReadonlySet<string> | null;
    readonly keepCurrent: boolean;
  };
  readonly MarketplaceInstall: {
    readonly marketplace: string;
    readonly enabled: boolean;
  };
}>;
export const Install = Data.taggedEnum<Install>();

export type EngineInstall = Extract<
  Install,
  { readonly _tag: "EngineInstall" }
>;
export type AlignedInstall = Extract<
  Install,
  { readonly _tag: "AlignedInstall" }
>;
export type MarketplaceInstall = Extract<
  Install,
  { readonly _tag: "MarketplaceInstall" }
>;
export type CodexInstall = EngineInstall | MarketplaceInstall;

export function isInstallManaged(install: Install): boolean {
  return Install.$match(install, {
    EngineInstall: (i) => i.enabled || i.keepCurrent,
    AlignedInstall: (i) => i.enabled || i.keepCurrent,
    MarketplaceInstall: (i) => i.enabled,
  });
}

export function installVia(install: Install, host: Host): string {
  return Install.$match(install, {
    EngineInstall: () => ENGINE_MARKETPLACE[host],
    AlignedInstall: () => ALIGNED_MARKETPLACE,
    MarketplaceInstall: (i) => i.marketplace,
  });
}

export function pluginId(
  packageName: string,
  install: Install,
  host: Host,
): string {
  return `${packageName}@${installVia(install, host)}`;
}

export interface PluginRoles {
  readonly directory: string;
}

export interface Adaptation {
  readonly repository: string;
  readonly base: Commit;
  readonly adapted: Commit;
  readonly harness: string | null;
}

export interface TextReplace {
  readonly windowsOnly: boolean;
  readonly path: string;
  readonly find: string;
  readonly replace: string;
}

export interface CodexPlacement {
  readonly installs: ReadonlyArray<CodexInstall>;
  readonly hooks: Hooks;
  readonly roles: PluginRoles | null;
  readonly adaptation: Adaptation | null;
  readonly windowsReplace: ReadonlyArray<TextReplace>;
  readonly replace: ReadonlyArray<TextReplace>;
}

export interface ClaudePlacement {
  readonly installs: ReadonlyArray<Install>;
  readonly modes: Readonly<Record<string, SkillMode>>;
  readonly windowsReplace: ReadonlyArray<TextReplace>;
  readonly replace: ReadonlyArray<TextReplace>;
}

export interface Package {
  readonly entryKind: "package";
  readonly name: EntryName;
  readonly visibility: Visibility;
  readonly note: string;
  readonly source: PackageSource;
  readonly modes: Readonly<Record<string, SkillMode>>;
  readonly toolNotes: ToolNotes;
  readonly codex: CodexPlacement | null;
  readonly claude: ClaudePlacement | null;
  readonly platforms: ReadonlySet<Platform>;
  readonly forbid: ReadonlyArray<string>;
}

export function packagePlacement(
  pkg: Package,
  host: Host,
): CodexPlacement | ClaudePlacement | null {
  return host === "codex" ? pkg.codex : pkg.claude;
}

export interface HostMarketplace {
  readonly name: string;
  readonly sparse: ReadonlyArray<string>;
}

export interface Repo {
  readonly entryKind: "repo";
  readonly name: RepoName;
  readonly visibility: Visibility;
  readonly note: string;
  readonly url: string;
  readonly commit: Commit;
  readonly codex: HostMarketplace | null;
  readonly claude: HostMarketplace | null;
}

export function repoMarketplace(
  repo: Repo,
  host: Host,
): HostMarketplace | null {
  return host === "codex" ? repo.codex : repo.claude;
}

export interface LooseSkill {
  readonly entryKind: "loose";
  readonly name: EntryName;
  readonly visibility: Visibility;
  readonly note: string;
  readonly source: SnapshotSource | LocalSource;
  readonly place: Readonly<Partial<Record<SkillRoot, boolean>>>;
  readonly codexEnableRow: boolean;
}

/** The source of an entry whose files these repositories hold, or null for one from somebody else's source. */
export function ownSource(entry: Package | LooseSkill): LocalSource | null {
  return entry.source !== null && EntrySource.$is("LocalSource")(entry.source)
    ? entry.source
    : null;
}

export interface NoteRule {
  readonly match: string;
  readonly note: string;
}

export interface Rules {
  readonly text: Uint8Array;
  readonly digest: Digest;
}

export interface LockedTree {
  readonly version: string;
  readonly digest: Digest;
}

export interface Lock {
  readonly intent: Digest;
  readonly trees: Readonly<Partial<Record<Host, LockedTree>>>;
  readonly roles: Readonly<Record<string, Digest>>;
  readonly placements: Readonly<Partial<Record<SkillRoot, Digest>>>;
  readonly hooks: number;
}

export interface Setup {
  readonly roots: Roots;
  readonly packages: Readonly<Record<EntryName, Package>>;
  readonly repos: Readonly<Record<RepoName, Repo>>;
  readonly loose: Readonly<Record<EntryName, LooseSkill>>;
  readonly hostSkills: Readonly<
    Partial<Record<Host, Readonly<Record<string, SkillMode>>>>
  >;
  readonly rules: Rules | null;
  readonly noteRules: ReadonlyArray<NoteRule>;
  readonly publicRepositories: ReadonlySet<string>;
  readonly lock: Readonly<Record<EntryName, Lock>>;
  /** Why loadSetup could not lock an own entry, or what is wrong with its files. */
  readonly ownProblems?: Readonly<Record<EntryName, string>> | undefined;
  readonly expectedUnmanaged: Readonly<
    Partial<Record<DeviceList, ReadonlyArray<FactKey>>>
  >;
  /** Plugins and marketplaces that a sync uninstalls wherever it finds them. */
  readonly retired?: ReadonlyArray<FactKey> | undefined;
  /** Every target's pin. After setupForPlatform, only this device's, or null when the device takes no runtime. */
  readonly runtime: RuntimePins | null;
  readonly accountHomes: Readonly<
    Partial<Record<DeviceList, ReadonlyArray<string>>>
  >;
  readonly profiles?: Readonly<Record<string, HostProfile>> | undefined;
}

export class DescriptionError extends Schema.TaggedError<
  DescriptionError,
  { readonly brand: unique symbol }
>()("DescriptionError", {
  problems: Schema.Array(Schema.String),
}) {
  override get message(): string {
    return this.problems.join("\n");
  }
}

export function setupForPlatform(
  setup: Setup,
  platform: Platform,
  options?: {
    readonly profile?: HostProfile | undefined;
    readonly machine?: string | undefined;
  },
): Setup {
  const packages: Record<EntryName, Package> = {};
  for (const [name, pkg] of Object.entries(setup.packages)) {
    if (
      (pkg.platforms.size === 0 || pkg.platforms.has(platform)) &&
      options?.profile?.skipPackages?.includes(name) !== true
    ) {
      packages[name] = pkg;
      continue;
    }
    const codex: CodexPlacement | null =
      pkg.codex === null
        ? null
        : {
            ...pkg.codex,
            installs: pkg.codex.installs.map((install): CodexInstall =>
              Install.$is("MarketplaceInstall")(install)
                ? Install.MarketplaceInstall({
                    marketplace: install.marketplace,
                    enabled: false,
                  })
                : Install.EngineInstall({
                    enabled: false,
                    keepCurrent: false,
                  }),
            ),
            hooks: "off",
            roles: null,
            adaptation: null,
            windowsReplace: [],
          };
    const claude: ClaudePlacement | null =
      pkg.claude === null
        ? null
        : {
            ...pkg.claude,
            installs: pkg.claude.installs.map((install) =>
              Install.$match(install, {
                MarketplaceInstall: (i) =>
                  Install.MarketplaceInstall({
                    marketplace: i.marketplace,
                    enabled: false,
                  }),
                EngineInstall: () =>
                  Install.EngineInstall({ enabled: false, keepCurrent: false }),
                AlignedInstall: (i) =>
                  Install.AlignedInstall({
                    enabled: false,
                    agents: i.agents,
                    keepCurrent: false,
                  }),
              }),
            ),
            modes: {},
            windowsReplace: [],
          };
    packages[name] = {
      ...pkg,
      modes: {},
      toolNotes: "audit",
      codex,
      claude,
    };
  }
  const profile = options?.profile;
  const machine = options?.machine ?? os.machine();
  const pins = (setup.runtime ?? []).filter(({ target }) => {
    const device = RUNTIME_DEVICES[target];
    return (
      device.platform === platform &&
      (profile === undefined ||
        (profileHasCapability(profile, "codex-runtime") &&
          device.machine === machine))
    );
  });
  return { ...setup, packages, runtime: pins.length === 0 ? null : pins };
}

function isLockComplete(entry: Package | LooseSkill, lock: Lock): boolean {
  if (entry.entryKind === "loose") {
    for (const root of ALL_SKILL_ROOTS) {
      if (
        entry.place[root] !== undefined &&
        lock.placements[root] === undefined
      ) {
        return false;
      }
    }
    return true;
  }
  for (const host of ["codex", "claude"] as const) {
    const placement = packagePlacement(entry, host);
    if (
      placement !== null &&
      placement.installs.some(isInstallManaged) &&
      lock.trees[host] === undefined
    ) {
      return false;
    }
  }
  if (
    entry.codex !== null &&
    entry.codex.installs.some((install) => install.enabled)
  ) {
    const hooksOk = entry.codex.hooks !== "trusted" || lock.hooks > 0;
    const rolesOk =
      entry.codex.roles === null || Object.keys(lock.roles).length > 0;
    return hooksOk && rolesOk;
  }
  return true;
}

function sortRecord<T>(record: Readonly<Record<string, T>>): Record<string, T> {
  const out: Record<string, T> = {};
  for (const key of Object.keys(record).sort(compareCodeUnits)) {
    const val = record[key];
    if (val !== undefined) {
      out[key] = val;
    }
  }
  return out;
}

function canonicalizeInstall(install: Install): Record<string, unknown> {
  return Install.$match(install, {
    EngineInstall: (i) => {
      const out: Record<string, unknown> = {
        type: "EngineInstall",
        enabled: i.enabled,
      };
      if (i.keepCurrent) {
        out["keep_current"] = true;
      }
      return out;
    },
    AlignedInstall: (i) => {
      const out: Record<string, unknown> = {
        type: "AlignedInstall",
        enabled: i.enabled,
        agents: i.agents === null ? null : [...i.agents].sort(compareCodeUnits),
      };
      if (i.keepCurrent) {
        out["keep_current"] = true;
      }
      return out;
    },
    MarketplaceInstall: (i) => ({
      type: "MarketplaceInstall",
      marketplace: i.marketplace,
      enabled: i.enabled,
    }),
  });
}

function canonicalizeReplace(item: TextReplace): Record<string, unknown> {
  return {
    type: item.windowsOnly ? "WindowsReplace" : "TextReplace",
    path: item.path,
    find: item.find,
    replace: item.replace,
  };
}

function canonicalizeRecipe(recipe: Recipe): Record<string, unknown> {
  return Recipe.$match(recipe, {
    GenericRecipe: (r) => ({
      type: "GenericRecipe",
      repository: r.repository,
      commit: r.commit,
      subdirectory: r.subdirectory,
      manifest: r.manifest,
      select: [...r.select],
    }),
    CourseRecipe: (r) => ({
      type: "CourseRecipe",
      repository: r.repository,
      commit: r.commit,
      select: [...r.select],
      prefix: r.prefix,
      trim_descriptions: [...r.trimDescriptions],
    }),
    PublicEmilRecipe: (r) => ({
      type: "PublicEmilRecipe",
      repository: r.repository,
      commit: r.commit,
      select: [...r.select],
    }),
    SnapshotRecipe: (r) => {
      const origins: Record<string, unknown> = {};
      for (const skill of Object.keys(r.origins).sort(compareCodeUnits)) {
        const origin = r.origins[skill];
        if (origin !== undefined) {
          origins[skill] = {
            type: "Origin",
            repository: origin.repository,
            path: origin.path,
            commit: origin.commit,
          };
        }
      }
      return {
        type: "SnapshotRecipe",
        snapshot: r.snapshot,
        origins,
      };
    },
  });
}

function canonicalizeSource(
  source: EntrySource | null,
): Record<string, unknown> | null {
  if (source === null) {
    return null;
  }
  return EntrySource.$match(source, {
    BuildSource: (s) => {
      const out: Record<string, unknown> = {
        type: "BuildSource",
        recipe: canonicalizeRecipe(s.recipe),
        packaging: s.packaging,
        display_name: s.displayName,
        frozen:
          s.frozen === null
            ? null
            : {
                type: "Frozen",
                since: s.frozen.since,
                upstream: s.frozen.upstream,
                reason: s.frozen.reason,
              },
      };
      if (Object.keys(s.metadata).length > 0) {
        out["metadata"] = sortRecord(s.metadata);
      }
      return out;
    },
    RepoSource: (s) => {
      const out: Record<string, unknown> = {
        type: "RepoSource",
        repo: s.repo,
        path: s.path,
      };
      if (Object.keys(s.imports).length > 0) {
        out["imports"] = sortRecord(s.imports);
      }
      return out;
    },
    LocalSource: (s) => {
      const out: Record<string, unknown> = {
        type: "LocalSource",
        path: s.path,
        digest: s.digest,
      };
      if (Object.keys(s.variants).length > 0) {
        out["variants"] = sortRecord(s.variants);
      }
      return out;
    },
    SnapshotSource: (s) => {
      const snapshots: Record<string, string> = {};
      for (const root of [...ALL_SKILL_ROOTS].sort(compareCodeUnits)) {
        const val = s.snapshots[root];
        if (val !== undefined) {
          snapshots[root] = val;
        }
      }
      return {
        type: "SnapshotSource",
        snapshots,
      };
    },
  });
}

export function canonicalizeEntry(
  entry: Package | LooseSkill,
): Record<string, unknown> {
  if (entry.entryKind === "loose") {
    const place: Record<string, boolean> = {};
    for (const root of [...ALL_SKILL_ROOTS].sort(compareCodeUnits)) {
      const val = entry.place[root];
      if (val !== undefined) {
        place[root] = val;
      }
    }
    const out: Record<string, unknown> = {
      type: "LooseSkill",
      source: canonicalizeSource(entry.source),
      place,
    };
    if (entry.codexEnableRow) {
      out["codex_enable_row"] = true;
    }
    return out;
  }

  let codex: Record<string, unknown> | null = null;
  if (entry.codex !== null) {
    codex = {
      type: "CodexPlacement",
      installs: entry.codex.installs.map(canonicalizeInstall),
      hooks: entry.codex.hooks,
      roles:
        entry.codex.roles === null
          ? null
          : { type: "PluginRoles", directory: entry.codex.roles.directory },
      adaptation:
        entry.codex.adaptation === null
          ? null
          : {
              type: "Adaptation",
              repository: entry.codex.adaptation.repository,
              base: entry.codex.adaptation.base,
              adapted: entry.codex.adaptation.adapted,
              harness: entry.codex.adaptation.harness,
            },
    };
    if (entry.codex.windowsReplace.length > 0) {
      codex["windows_replace"] =
        entry.codex.windowsReplace.map(canonicalizeReplace);
    }
    if (entry.codex.replace.length > 0) {
      codex["replace"] = entry.codex.replace.map(canonicalizeReplace);
    }
  }

  let claude: Record<string, unknown> | null = null;
  if (entry.claude !== null) {
    claude = {
      type: "ClaudePlacement",
      installs: entry.claude.installs.map(canonicalizeInstall),
    };
    if (Object.keys(entry.claude.modes).length > 0) {
      claude["modes"] = sortRecord(entry.claude.modes);
    }
    if (entry.claude.windowsReplace.length > 0) {
      claude["windows_replace"] =
        entry.claude.windowsReplace.map(canonicalizeReplace);
    }
    if (entry.claude.replace.length > 0) {
      claude["replace"] = entry.claude.replace.map(canonicalizeReplace);
    }
  }

  const out: Record<string, unknown> = {
    type: "Package",
    source: canonicalizeSource(entry.source),
    modes: sortRecord(entry.modes),
    tool_notes: entry.toolNotes,
    codex,
    claude,
  };
  if (entry.platforms.size > 0) {
    out["platforms"] = [...entry.platforms].sort(compareCodeUnits);
  }
  if (entry.forbid.length > 0) {
    out["forbid"] = [...entry.forbid];
  }
  return out;
}

export function computeIntent(
  entry: Package | LooseSkill,
  repos: Readonly<Record<RepoName, Repo>>,
): Digest {
  const plain = canonicalizeEntry(entry);
  const repo =
    entry.entryKind === "package" &&
    entry.source !== null &&
    EntrySource.$is("RepoSource")(entry.source)
      ? repos[entry.source.repo]
      : undefined;
  plain["resolved"] =
    repo !== undefined ? { url: repo.url, commit: repo.commit } : null;
  return canonicalJsonDigest(plain);
}

export function staleEntries(setup: Setup): ReadonlySet<EntryName> {
  const stale = new Set<EntryName>();
  const entries: Array<readonly [EntryName, Package | LooseSkill]> = [
    ...Object.entries(setup.packages).filter(([, pkg]) => pkg.source !== null),
    ...Object.entries(setup.loose),
  ];
  for (const [name, entry] of entries) {
    const lock = setup.lock[name];
    if (
      setup.ownProblems?.[name] !== undefined ||
      lock === undefined ||
      lock.intent !== computeIntent(entry, setup.repos) ||
      !isLockComplete(entry, lock)
    ) {
      stale.add(name);
    }
  }
  return stale;
}

export function entryVisibility(setup: Setup, name: EntryName): Visibility {
  return (
    setup.packages[name]?.visibility ??
    setup.loose[name]?.visibility ??
    setup.repos[name]?.visibility ??
    "private"
  );
}
