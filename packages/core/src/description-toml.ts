import * as fs from "node:fs";
import * as path from "node:path";
import { Effect } from "effect";
import { jsonText } from "@dotfiles/platform/json";
import {
  ALIGNED_MARKETPLACE,
  ALL_HOSTS,
  ALL_SKILL_MODES,
  ALL_SURFACES,
  ENGINE_MARKETPLACE,
  bytesDigest,
  compareCodeUnits,
  errorMessage,
  isDeviceList,
  isPlainRecord,
  isPlatform,
  isSkillMode,
  parseCommit,
  parseDigest,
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
import {
  ALL_SKILL_ROOTS,
  DescriptionError,
  EntrySource,
  Install,
  Recipe,
  SCHEMA_VERSION,
  entryPath,
  installVia,
  isFolder,
  isHooks,
  isInstallManaged,
  isSkillRoot,
  isToolNotes,
  ownSource,
} from "./description.ts";
import type {
  Adaptation,
  ClaudePlacement,
  CodexInstall,
  CodexPlacement,
  Frozen,
  Hooks,
  HostMarketplace,
  LocalSource,
  Lock,
  LockedTree,
  LooseSkill,
  NoteRule,
  Origin,
  Package,
  PackageSource,
  PluginRoles,
  Repo,
  Roots,
  Rules,
  Setup,
  SkillRoot,
  SnapshotSource,
  TextReplace,
  ToolNotes,
  Visibility,
} from "./description.ts";
import {
  checkInvariants,
  checkPlacement,
  checkPrivacy,
  checkReferences,
} from "./description-checks.ts";
import { parseProfileToml, resolveProfileDefinitions } from "./host-profile.ts";
import type { ParsedProfileEntry } from "./host-profile.ts";
import { RUNTIME_PIN_FILE, readRuntimePins } from "./runtime-pin.ts";
import type { RuntimePins } from "./runtime-pin.ts";
import { STEPS, stopText } from "./stop-steps.ts";

const CLAUDE_MODES: ReadonlyArray<SkillMode> = ["explicit", "on"];
const VALID_BUILDS = ["course", "generic", "public-emil", "snapshot"] as const;

class TableReader {
  private readonly used = new Set<string>();
  readonly filePath: string;
  readonly data: Record<string, unknown>;
  readonly errors: Array<string>;
  readonly prefix: string;

  constructor(
    filePath: string,
    data: Record<string, unknown>,
    errors: Array<string>,
    prefix = "",
  ) {
    this.filePath = filePath;
    this.data = data;
    this.errors = errors;
    this.prefix = prefix;
  }

  error(key: string, message: string): void {
    this.errors.push(`${this.filePath}:${this.prefix}${key}: ${message}`);
  }

  markUsed(key: string): void {
    this.used.add(key);
  }

  has(key: string): boolean {
    return key in this.data;
  }

  getString(key: string, required: true): string | undefined;
  getString(key: string, required: false, fallback: string): string;
  getString(key: string, required: false, fallback: null): string | null;
  getString(
    key: string,
    required: boolean,
    fallback?: string | null,
  ): string | null | undefined {
    this.used.add(key);
    if (!(key in this.data)) {
      if (required) {
        this.error(key, "missing");
        return undefined;
      }
      return fallback;
    }
    const value = this.data[key];
    if (typeof value !== "string") {
      this.error(key, "expected str");
      return required ? undefined : fallback;
    }
    return value;
  }

  getBool(key: string, required: true): boolean | undefined;
  getBool(key: string, required: false, fallback: boolean): boolean;
  getBool(key: string, required: false, fallback: null): boolean | null;
  getBool(
    key: string,
    required: boolean,
    fallback?: boolean | null,
  ): boolean | null | undefined {
    this.used.add(key);
    if (!(key in this.data)) {
      if (required) {
        this.error(key, "missing");
        return undefined;
      }
      return fallback;
    }
    const value = this.data[key];
    if (typeof value !== "boolean") {
      this.error(key, "expected bool");
      return required ? undefined : fallback;
    }
    return value;
  }

  getInt(key: string, required: true): number | undefined;
  getInt(key: string, required: false, fallback: number): number;
  getInt(
    key: string,
    required: boolean,
    fallback?: number,
  ): number | undefined {
    this.used.add(key);
    if (!(key in this.data)) {
      if (required) {
        this.error(key, "missing");
        return undefined;
      }
      return fallback;
    }
    const value = this.data[key];
    if (typeof value !== "number" || !Number.isInteger(value)) {
      this.error(key, "expected int");
      return required ? undefined : fallback;
    }
    return value;
  }

  getArray(key: string, required: boolean): ReadonlyArray<unknown> | undefined {
    this.used.add(key);
    if (!(key in this.data)) {
      if (required) {
        this.error(key, "missing");
        return undefined;
      }
      return [];
    }
    const value = this.data[key];
    if (!Array.isArray(value)) {
      this.error(key, "expected list");
      return required ? undefined : [];
    }
    const items: ReadonlyArray<unknown> = value;
    return items;
  }

  getStrings(key: string, required = false): ReadonlyArray<string> {
    const arr = this.getArray(key, required);
    if (arr === undefined) {
      return [];
    }
    if (!arr.every((item): item is string => typeof item === "string")) {
      this.error(key, "expected a list of strings");
      return [];
    }
    return arr;
  }

  getDict(key: string): Record<string, unknown> {
    this.used.add(key);
    if (!(key in this.data)) {
      return {};
    }
    const value = this.data[key];
    if (!isPlainRecord(value)) {
      this.error(key, "expected dict");
      return {};
    }
    return value;
  }

  sub(key: string, required = false): TableReader | undefined {
    this.used.add(key);
    if (!(key in this.data)) {
      if (required) {
        this.error(key, "missing");
      }
      return undefined;
    }
    const value = this.data[key];
    if (!isPlainRecord(value)) {
      this.error(key, "expected dict");
      return undefined;
    }
    return new TableReader(
      this.filePath,
      value,
      this.errors,
      `${this.prefix}${key}.`,
    );
  }

  done(): void {
    for (const key of Object.keys(this.data)) {
      if (!this.used.has(key)) {
        this.error(key, "unknown key");
      }
    }
  }
}

function parseCommitField(table: TableReader, key: string): Commit {
  const text = table.getString(key, true);
  if (text === undefined) {
    return "";
  }
  const commit = parseCommit(text);
  if (commit === undefined) {
    table.error(key, `not a full commit: ${jsonText(text)}`);
    return "";
  }
  return commit;
}

function parseDigestValue(
  table: TableReader,
  key: string,
  raw: unknown,
): Digest {
  const digest = parseDigest(raw);
  if (digest === undefined) {
    table.error(key, `not a sha256 digest: ${JSON.stringify(raw)}`);
    return "";
  }
  return digest;
}

function parseRecipe(table: TableReader, build: string): Recipe | undefined {
  if (build === "snapshot") {
    const snapText = table.getString("snapshot", true);
    const snapshot =
      snapText !== undefined
        ? parseDigestValue(table, "snapshot", snapText)
        : "";
    const origins: Record<string, Origin> = {};
    const rawOrigins = table.getDict("origins");
    for (const [skill, value] of Object.entries(rawOrigins)) {
      if (!isPlainRecord(value)) {
        table.error(`origins.${skill}`, "expected a table");
        continue;
      }
      const originTable = new TableReader(
        table.filePath,
        value,
        table.errors,
        `${table.prefix}origins.${skill}.`,
      );
      const repository = originTable.getString("repository", true) ?? "";
      const relPath = originTable.getString("path", true) ?? "";
      const commitRaw = originTable.getString("commit", false, null);
      let commit: Commit | null = null;
      if (commitRaw !== null && commitRaw !== "") {
        const parsed = parseCommit(commitRaw);
        if (parsed === undefined) {
          originTable.error(
            "commit",
            `not a full commit: ${jsonText(commitRaw)}`,
          );
        } else {
          commit = parsed;
        }
      }
      originTable.done();
      origins[skill] = { repository, path: relPath, commit };
    }
    return Recipe.SnapshotRecipe({ snapshot, origins });
  }

  const repository = table.getString("repository", true) ?? "";
  const commit = parseCommitField(table, "commit");
  if (build === "generic") {
    return Recipe.GenericRecipe({
      repository,
      commit,
      subdirectory: table.getString("subdirectory", false, null),
      manifest: table.getString("manifest", true) ?? "",
      select: table.getStrings("select", false),
    });
  }
  if (build === "course") {
    return Recipe.CourseRecipe({
      repository,
      commit,
      select: table.getStrings("select", true),
      prefix: table.getString("prefix", false, ""),
      trimDescriptions: table.getStrings("trim_descriptions", false),
    });
  }
  if (build === "public-emil") {
    return Recipe.PublicEmilRecipe({
      repository,
      commit,
      select: table.getStrings("select", true),
    });
  }
  table.error(
    "build",
    `unknown build ${jsonText(build)}; expected one of [${VALID_BUILDS.map((b) => `'${b}'`).join(", ")}]`,
  );
  return undefined;
}

function parseLocalSource(table: TableReader): LocalSource {
  const localPath = table.getString("local", true) ?? "";
  // Commits from before own entries lost their stored checksums still have one. Nothing reads it.
  table.markUsed("tree");
  const rawVariants = table.getDict("variants");
  const variants: Record<string, string> = {};
  let badVariant = false;
  for (const [k, v] of Object.entries(rawVariants)) {
    if (!isSkillRoot(k) || typeof v !== "string") {
      badVariant = true;
    } else {
      variants[k] = v;
    }
  }
  if (badVariant) {
    table.error("variants", "expected codex, agents or claude relative paths");
  }
  return EntrySource.LocalSource({ path: localPath, digest: "", variants });
}

function parsePackageSource(table: TableReader | undefined): PackageSource {
  if (table === undefined) {
    return null;
  }
  if (table.has("local")) {
    return parseLocalSource(table);
  }
  if (table.has("repo")) {
    const repo = table.getString("repo", true) ?? "";
    const relPath = table.getString("path", false, null);
    const rawImports = table.getDict("imports");
    const imports: Record<string, Digest> = {};
    for (const [name, value] of Object.entries(rawImports)) {
      imports[name] = parseDigestValue(table, `imports.${name}`, value);
    }
    return EntrySource.RepoSource({ repo, path: relPath, imports });
  }
  const build = table.getString("build", true);
  const recipe = build !== undefined ? parseRecipe(table, build) : undefined;
  const frozenTable = table.sub("frozen");
  let frozen: Frozen | null = null;
  if (frozenTable !== undefined) {
    frozen = {
      since: frozenTable.getString("since", true) ?? "",
      upstream: frozenTable.getString("upstream", true) ?? "",
      reason: frozenTable.getString("reason", true) ?? "",
    };
    frozenTable.done();
  }
  const packaging = table.getInt("packaging", true) ?? 0;
  const displayName = table.getString("display_name", true) ?? "";
  const metadata = table.getDict("metadata");
  if (recipe === undefined) {
    return null;
  }
  return EntrySource.BuildSource({
    recipe,
    packaging,
    displayName,
    frozen,
    metadata,
  });
}

function parseInstall(
  table: TableReader,
  index: number,
  raw: unknown,
  host: Host,
): Install | undefined {
  const key = `install[${String(index)}]`;
  if (!isPlainRecord(raw)) {
    table.error(key, "expected an inline table");
    return undefined;
  }
  const item = new TableReader(
    table.filePath,
    raw,
    table.errors,
    `${table.prefix}${key}.`,
  );
  const name = item.getString("via", true) ?? "";
  const enabled = item.getBool("enabled", true) ?? false;
  const keepCurrent = item.getBool("keep_current", false, false);
  if (keepCurrent && enabled) {
    item.error(
      "keep_current",
      "applies only with enabled = false; an enabled install is kept current already",
    );
  }
  let install: Install;
  if (name === ENGINE_MARKETPLACE[host]) {
    install = Install.EngineInstall({ enabled, keepCurrent });
  } else if (host === "claude" && name === ALIGNED_MARKETPLACE) {
    const agents = item.has("agents")
      ? new Set(item.getStrings("agents"))
      : null;
    install = Install.AlignedInstall({ enabled, agents, keepCurrent });
  } else {
    if (keepCurrent) {
      item.error(
        "keep_current",
        `needs an engine or aligned install, not ${name}`,
      );
    }
    install = Install.MarketplaceInstall({ marketplace: name, enabled });
  }
  item.done();
  return install;
}

function parseInstalls(table: TableReader, host: Host): ReadonlyArray<Install> {
  const raw = table.getArray("install", true) ?? [];
  const out: Array<Install> = [];
  for (let index = 0; index < raw.length; index += 1) {
    const parsed = parseInstall(table, index, raw[index], host);
    if (parsed !== undefined) {
      out.push(parsed);
    }
  }
  return out;
}

function parseReplaces(
  table: TableReader,
  key: "windows_replace" | "replace",
): ReadonlyArray<TextReplace> {
  const windowsOnly = key === "windows_replace";
  const raw = table.getArray(key, false) ?? [];
  const out: Array<TextReplace> = [];
  for (let index = 0; index < raw.length; index += 1) {
    const item = raw[index];
    if (
      isPlainRecord(item) &&
      Object.keys(item).length === 3 &&
      typeof item["path"] === "string" &&
      item["path"].length > 0 &&
      typeof item["find"] === "string" &&
      item["find"].length > 0 &&
      typeof item["replace"] === "string" &&
      item["replace"].length > 0
    ) {
      out.push({
        windowsOnly,
        path: item["path"],
        find: item["find"],
        replace: item["replace"],
      });
    } else {
      table.error(
        `${key}[${String(index)}]`,
        "expected path, find and replace strings",
      );
    }
  }
  return out;
}

function parseRoles(table: TableReader | undefined): PluginRoles | null {
  if (table === undefined) {
    return null;
  }
  let roles: PluginRoles | null = null;
  if (table.getString("from", true) === "plugin") {
    roles = { directory: table.getString("directory", true) ?? "" };
  } else {
    table.error("from", "expected plugin");
  }
  table.done();
  return roles;
}

function parseClaudeModes(
  table: TableReader | undefined,
): Record<string, SkillMode> {
  const modes: Record<string, SkillMode> = {};
  if (table === undefined) {
    return modes;
  }
  for (const mode of CLAUDE_MODES) {
    for (const skill of table.getStrings(mode)) {
      if (skill in modes) {
        table.error(mode, `${skill} already has mode ${modes[skill] ?? ""}`);
      }
      modes[skill] = mode;
    }
  }
  if (table.has("off")) {
    table.markUsed("off");
    table.error("off", "a Claude mode is explicit or on");
  }
  table.done();
  return modes;
}

export function compileForbidRegex(pattern: string): RegExp {
  let body = pattern;
  const flagSet = new Set<string>(["u"]);
  const leadingFlags = /^\(\?([ims]+)\)/u.exec(body);
  if (leadingFlags?.[1] !== undefined) {
    for (const ch of leadingFlags[1]) {
      flagSet.add(ch);
    }
    body = body.slice(leadingFlags[0].length);
  }
  return new RegExp(body, [...flagSet].join(""));
}

function parsePackage(
  filePath: string,
  data: Record<string, unknown>,
  visibility: Visibility,
  errors: Array<string>,
): Package {
  const table = new TableReader(filePath, data, errors);
  table.getBool("public", false, false);
  const note = table.getString("note", false, "");
  const platforms = new Set<Platform>();
  for (const value of table.getStrings("platforms")) {
    if (!isPlatform(value)) {
      table.error("platforms", `invalid platform: ${jsonText(value)}`);
    } else {
      platforms.add(value);
    }
  }
  const sourceTable = table.sub("source");
  const source = parsePackageSource(sourceTable);
  if (sourceTable !== undefined) {
    sourceTable.done();
  }

  const modes: Record<string, SkillMode> = {};
  let toolNotes: ToolNotes = "audit";
  let forbid: ReadonlyArray<string> = [];
  const skills = table.sub("skills");
  if (skills !== undefined) {
    for (const mode of ALL_SKILL_MODES) {
      for (const skill of skills.getStrings(mode)) {
        if (skill in modes) {
          skills.error(mode, `${skill} already has mode ${modes[skill] ?? ""}`);
        }
        modes[skill] = mode;
      }
    }
    const rawToolNotes = skills.getString("tool_notes", false, "audit");
    if (!isToolNotes(rawToolNotes)) {
      skills.error(
        "tool_notes",
        `invalid tool_notes: ${jsonText(rawToolNotes)}`,
      );
    } else {
      toolNotes = rawToolNotes;
    }
    forbid = skills.getStrings("forbid");
    for (const pattern of forbid) {
      try {
        compileForbidRegex(pattern);
      } catch (error) {
        skills.error(
          "forbid",
          `${jsonText(pattern)} is not a regular expression: ${errorMessage(error)}`,
        );
      }
    }
    if (forbid.length > 0 && source === null) {
      skills.error(
        "forbid",
        "needs a [source], because only a package the engine builds is checked",
      );
    }
    skills.done();
  }

  const sharedWindowsReplace = parseReplaces(table, "windows_replace");
  const sharedReplace = parseReplaces(table, "replace");

  let codex: CodexPlacement | null = null;
  const codexTable = table.sub("codex");
  if (codexTable !== undefined) {
    const adaptationTable = codexTable.sub("adaptation");
    let adaptation: Adaptation | null = null;
    if (adaptationTable !== undefined) {
      adaptation = {
        repository: adaptationTable.getString("repository", true) ?? "",
        base: parseCommitField(adaptationTable, "base"),
        adapted: parseCommitField(adaptationTable, "adapted"),
        harness: adaptationTable.getString("harness", false, null),
      };
      adaptationTable.done();
    }
    const rawHooks = codexTable.getString("hooks", false, "off");
    let hooks: Hooks = "off";
    if (!isHooks(rawHooks)) {
      codexTable.error("hooks", `invalid hooks: ${jsonText(rawHooks)}`);
    } else {
      hooks = rawHooks;
    }
    const installs: Array<CodexInstall> = [];
    for (const item of parseInstalls(codexTable, "codex")) {
      if (!Install.$is("AlignedInstall")(item)) {
        installs.push(item);
      }
    }
    codex = {
      installs,
      hooks,
      roles: parseRoles(codexTable.sub("roles")),
      adaptation,
      windowsReplace: [
        ...sharedWindowsReplace,
        ...parseReplaces(codexTable, "windows_replace"),
      ],
      replace: [...sharedReplace, ...parseReplaces(codexTable, "replace")],
    };
    codexTable.done();
  }

  let claude: ClaudePlacement | null = null;
  const claudeTable = table.sub("claude");
  if (claudeTable !== undefined) {
    const claudeInstalls = parseInstalls(claudeTable, "claude");
    const applySharedToClaude =
      codex === null ||
      claudeInstalls.some(
        (install) =>
          Install.$is("MarketplaceInstall")(install) &&
          isInstallManaged(install),
      );
    claude = {
      installs: claudeInstalls,
      modes: parseClaudeModes(claudeTable.sub("skills")),
      windowsReplace: [
        // Not skipped for an aligned install, as `replace` is: it gets those edits from the Codex build, but no Windows patch.
        ...sharedWindowsReplace,
        ...parseReplaces(claudeTable, "windows_replace"),
      ],
      replace: [
        ...(applySharedToClaude ? sharedReplace : []),
        ...parseReplaces(claudeTable, "replace"),
      ],
    };
    claudeTable.done();
  }

  if (
    codex === null &&
    claude === null &&
    (sharedReplace.length > 0 || sharedWindowsReplace.length > 0)
  ) {
    table.error(
      sharedReplace.length > 0 ? "replace" : "windows_replace",
      "requires [codex] or [claude]",
    );
  }

  table.done();
  return {
    entryKind: "package",
    name: path.basename(filePath, ".toml"),
    visibility,
    note,
    source,
    modes,
    toolNotes,
    codex,
    claude,
    platforms,
    forbid,
  };
}

function parseMarketplace(
  table: TableReader | undefined,
): HostMarketplace | null {
  if (table === undefined) {
    return null;
  }
  const marketplace: HostMarketplace = {
    name: table.getString("marketplace", true) ?? "",
    sparse: table.getStrings("sparse"),
  };
  table.done();
  return marketplace;
}

function parseRepo(
  filePath: string,
  data: Record<string, unknown>,
  visibility: Visibility,
  errors: Array<string>,
): Repo {
  const table = new TableReader(filePath, data, errors);
  table.getBool("public", false, false);
  const repo: Repo = {
    entryKind: "repo",
    name: path.basename(filePath, ".toml"),
    visibility,
    note: table.getString("note", false, ""),
    url: table.getString("url", true) ?? "",
    commit: parseCommitField(table, "commit"),
    codex: parseMarketplace(table.sub("codex")),
    claude: parseMarketplace(table.sub("claude")),
  };
  table.done();
  return repo;
}

function parseLoose(
  filePath: string,
  data: Record<string, unknown>,
  visibility: Visibility,
  errors: Array<string>,
): LooseSkill {
  const table = new TableReader(filePath, data, errors);
  table.getBool("public", false, false);
  const note = table.getString("note", false, "");
  const codexEnableRow = table.getBool("codex_enable_row", false, false);
  const sourceTable = table.sub("source", true);
  let source: SnapshotSource | LocalSource = EntrySource.SnapshotSource({
    snapshots: {},
  });
  if (sourceTable !== undefined) {
    if (sourceTable.has("snapshot")) {
      const snapshots: Partial<Record<SkillRoot, Digest>> = {};
      const rawSnap = sourceTable.getDict("snapshot");
      for (const [root, digest] of Object.entries(rawSnap)) {
        const key = `snapshot.${root}`;
        if (!isSkillRoot(root)) {
          sourceTable.error(key, `invalid skill root: ${jsonText(root)}`);
          continue;
        }
        const parsed = parseDigest(digest);
        if (parsed === undefined) {
          sourceTable.error(
            key,
            `not a sha256 digest: ${JSON.stringify(digest)}`,
          );
          continue;
        }
        snapshots[root] = parsed;
      }
      source = EntrySource.SnapshotSource({ snapshots });
    } else if (sourceTable.has("local")) {
      source = parseLocalSource(sourceTable);
    } else {
      table.error("source", "expected snapshot or local");
    }
    sourceTable.done();
  }
  const place: Partial<Record<SkillRoot, boolean>> = {};
  const placeTable = table.sub("place", true);
  if (placeTable !== undefined) {
    for (const root of ALL_SKILL_ROOTS) {
      const value = placeTable.getBool(root, false, null);
      if (value !== null) {
        place[root] = value;
      }
    }
    placeTable.done();
  }
  table.done();
  return {
    entryKind: "loose",
    name: path.basename(filePath, ".toml"),
    visibility,
    note,
    source,
    place,
    codexEnableRow,
  };
}

function parseHostSkills(
  filePath: string,
  data: Record<string, unknown>,
  errors: Array<string>,
): Record<string, SkillMode> {
  const table = new TableReader(filePath, data, errors);
  const skills = table.sub("skills");
  const modes: Record<string, SkillMode> = {};
  if (skills !== undefined) {
    for (const key of Object.keys(skills.data)) {
      const value = skills.getString(key, true);
      if (value !== undefined) {
        if (!isSkillMode(value)) {
          skills.error(key, `invalid skill mode: ${jsonText(value)}`);
        } else {
          modes[key] = value;
        }
      }
    }
    skills.done();
  }
  table.done();
  return modes;
}

function parseDevice(
  filePath: string,
  data: Record<string, unknown>,
  errors: Array<string>,
): {
  readonly expected: ReadonlyArray<FactKey>;
  readonly accountHomes: ReadonlyArray<string>;
} {
  const table = new TableReader(filePath, data, errors);
  let accountHomes = table.getStrings("account_homes");
  for (const pattern of accountHomes) {
    const parts = pattern.split(/[/\\]+/u).filter((p) => p.length > 0);
    const hasAnchor =
      pattern.startsWith("/") ||
      pattern.startsWith("\\") ||
      /^[A-Za-z]:/u.test(pattern);
    if (
      parts.length === 0 ||
      hasAnchor ||
      parts[0] === "~" ||
      parts.includes("..")
    ) {
      table.error(
        "account_homes",
        `expected a glob under the home folder, not ${jsonText(pattern)}`,
      );
      accountHomes = [];
    }
  }
  const seen = new Set<string>();
  const expected: Array<FactKey> = [];
  for (const host of ALL_HOSTS) {
    const surfaces = table.sub(host);
    if (surfaces !== undefined) {
      for (const surface of ALL_SURFACES) {
        for (const subject of surfaces.getStrings(surface)) {
          const id = `${host}\0${surface}\0${subject}`;
          if (!seen.has(id)) {
            seen.add(id);
            expected.push({ host, surface, subject });
          }
        }
      }
      surfaces.done();
    }
  }
  table.done();
  return { expected, accountHomes };
}

/** retired.toml: per app, the plugins and marketplaces that a sync takes off every device. */
function parseRetired(
  filePath: string,
  data: Record<string, unknown>,
  errors: Array<string>,
): ReadonlyArray<FactKey> {
  const table = new TableReader(filePath, data, errors);
  table.getString("note", false, null);
  const retired: Array<FactKey> = [];
  for (const host of ALL_HOSTS) {
    const surfaces = table.sub(host);
    if (surfaces === undefined) continue;
    for (const surface of ["plugin", "marketplace"] as const) {
      for (const subject of surfaces.getStrings(surface)) {
        if (surface === "plugin" && !/^[^@]+@[^@]+$/u.test(subject)) {
          surfaces.error(surface, `expected NAME@MARKETPLACE, not ${subject}`);
        }
        retired.push({ host, surface, subject });
      }
    }
    surfaces.done();
  }
  table.done();
  return retired;
}

function parseLockFile(
  filePath: string,
  data: Record<string, unknown>,
  errors: Array<string>,
): Record<EntryName, Lock> {
  const locks: Record<EntryName, Lock> = {};
  for (const [name, raw] of Object.entries(data)) {
    if (!isPlainRecord(raw)) {
      errors.push(`${filePath}:${name}: expected a table`);
      continue;
    }
    const table = new TableReader(filePath, raw, errors, `${name}.`);
    const trees: Partial<Record<Host, LockedTree>> = {};
    for (const host of ALL_HOSTS) {
      const tree = table.sub(host);
      if (tree !== undefined) {
        const version = tree.getString("version", true) ?? "";
        const treeText = tree.getString("tree", true);
        const digest =
          treeText !== undefined
            ? parseDigestValue(tree, "tree", treeText)
            : "";
        trees[host] = { version, digest };
        tree.done();
      }
    }
    const rawRoles = table.getDict("roles");
    const roles: Record<string, Digest> = {};
    for (const [role, digest] of Object.entries(rawRoles)) {
      roles[role] = parseDigestValue(table, `roles.${role}`, digest);
    }
    const rawPlacements = table.getDict("placements");
    const placements: Partial<Record<SkillRoot, Digest>> = {};
    for (const [root, digest] of Object.entries(rawPlacements)) {
      if (!isSkillRoot(root)) {
        table.error(
          `placements.${root}`,
          `invalid skill root: ${jsonText(root)}`,
        );
        continue;
      }
      placements[root] = parseDigestValue(table, `placements.${root}`, digest);
    }
    const intentText = table.getString("intent", true);
    const intent =
      intentText !== undefined
        ? parseDigestValue(table, "intent", intentText)
        : "";
    const hooks = table.getInt("hooks", false, 0);
    table.done();
    locks[name] = { intent, trees, roles, placements, hooks };
  }
  return locks;
}

interface ParsedRoot {
  readonly packages: Record<EntryName, Package>;
  readonly repos: Record<RepoName, Repo>;
  readonly loose: Record<EntryName, LooseSkill>;
  readonly hostSkills: Partial<Record<Host, Record<string, SkillMode>>>;
  rules: Rules | null;
  noteRules: ReadonlyArray<NoteRule>;
  publicRepositories: Set<string>;
  lock: Record<EntryName, Lock>;
  lockPath: string | null;
  readonly expectedUnmanaged: Partial<
    Record<DeviceList, ReadonlyArray<FactKey>>
  >;
  retired: ReadonlyArray<FactKey>;
  runtime: RuntimePins | null;
  readonly accountHomes: Partial<Record<DeviceList, ReadonlyArray<string>>>;
  readonly profiles: Record<string, ParsedProfileEntry>;
}

function emptyRoot(): ParsedRoot {
  return {
    packages: {},
    repos: {},
    loose: {},
    hostSkills: {},
    rules: null,
    noteRules: [],
    publicRepositories: new Set<string>(),
    lock: {},
    lockPath: null,
    expectedUnmanaged: {},
    retired: [],
    runtime: null,
    accountHomes: {},
    profiles: {},
  };
}

function readTomlFile(
  filePath: string,
  errors: Array<string>,
): Record<string, unknown> | undefined {
  try {
    const rawBytes = fs.readFileSync(filePath);
    const text = new TextDecoder("utf-8", { fatal: true }).decode(rawBytes);
    const parsed: unknown = Bun.TOML.parse(text);
    if (!isPlainRecord(parsed)) {
      errors.push(`${filePath}:: expected a TOML table`);
      return undefined;
    }
    return parsed;
  } catch (error) {
    errors.push(`${filePath}:: ${errorMessage(error)}`);
    return undefined;
  }
}

function checkVisibilityFlag(table: TableReader, visibility: Visibility): void {
  table.markUsed("public");
  const flag = table.data["public"];
  if (visibility === "public" && flag !== true) {
    table.error("public", "a public file must say public = true");
  }
  if (visibility === "private" && "public" in table.data) {
    table.error(
      "public",
      "a private file must not carry the public key; move it to the public root to publish it",
    );
  }
}

function sortedTomlFiles(dir: string): ReadonlyArray<string> {
  if (!fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) {
    return [];
  }
  return fs
    .readdirSync(dir)
    .filter((name) => name.endsWith(".toml"))
    .sort(compareCodeUnits)
    .map((name) => path.join(dir, name));
}

/** What is wrong with a root that is a whole checkout, whose description is in its setup folder. Read as a root, it
 * would load nothing. A plan from it would take the root's plugins out of the two catalogs and count what they installed
 * as unmanaged. */
export function checkoutGivenAsRoot(
  rootDir: string,
  visibility: Visibility,
): string | null {
  const setup = path.join(rootDir, "setup");
  if (!isFolder(setup)) return null;
  return ["packages", "repos", "skills"].some(
    (kind) => sortedTomlFiles(path.join(rootDir, kind)).length > 0,
  )
    ? null
    : stopText({
        problem: `${rootDir}:: the ${visibility} root holds no entries, but it has a setup folder`,
        step: STEPS.setupFolder(setup),
      });
}

function readRoot(
  rootDir: string,
  visibility: Visibility,
  errors: Array<string>,
): ParsedRoot {
  const found = emptyRoot();
  if (!fs.existsSync(rootDir) || !fs.statSync(rootDir).isDirectory()) {
    errors.push(`${rootDir}:: the ${visibility} root does not exist`);
    return found;
  }
  const checkout = checkoutGivenAsRoot(rootDir, visibility);
  if (checkout !== null) {
    errors.push(checkout);
    return found;
  }

  const setupPath = path.join(rootDir, "setup.toml");
  const setupExists =
    fs.existsSync(setupPath) && fs.statSync(setupPath).isFile();
  if (visibility === "private") {
    if (setupExists) {
      errors.push(`${setupPath}:: setup.toml belongs to the public root`);
    }
  } else if (setupExists) {
    const data = readTomlFile(setupPath, errors);
    if (data !== undefined) {
      const table = new TableReader(setupPath, data, errors);
      const schema = table.getInt("schema", true);
      if (schema !== undefined && schema !== SCHEMA_VERSION) {
        table.error("schema", `expected ${String(SCHEMA_VERSION)}`);
      }
      checkVisibilityFlag(table, visibility);
      found.publicRepositories = new Set(
        table.getStrings("public_repositories"),
      );
      const noteRules: Array<NoteRule> = [];
      const rawRules = table.getArray("tool_note", false) ?? [];
      for (let index = 0; index < rawRules.length; index += 1) {
        const rawRule = rawRules[index];
        const ruleTable = new TableReader(
          setupPath,
          isPlainRecord(rawRule) ? rawRule : {},
          errors,
          `tool_note[${String(index)}].`,
        );
        noteRules.push({
          match: ruleTable.getString("match", true) ?? "",
          note: ruleTable.getString("note", true) ?? "",
        });
        ruleTable.done();
      }
      found.noteRules = noteRules;
      table.done();
    }
  } else {
    errors.push(`${setupPath}:: missing`);
  }

  const pinPath = path.join(rootDir, RUNTIME_PIN_FILE);
  if (visibility === "private") {
    if (fs.existsSync(pinPath)) {
      errors.push(`${pinPath}:: the runtime pin belongs to the public root`);
    }
  } else {
    found.runtime = readRuntimePins(pinPath, errors) ?? null;
  }

  for (const filePath of sortedTomlFiles(path.join(rootDir, "packages"))) {
    const data = readTomlFile(filePath, errors);
    if (data === undefined) {
      continue;
    }
    checkVisibilityFlag(new TableReader(filePath, data, errors), visibility);
    const entry = parsePackage(filePath, data, visibility, errors);
    found.packages[entry.name] = entry;
  }
  for (const filePath of sortedTomlFiles(path.join(rootDir, "repos"))) {
    const data = readTomlFile(filePath, errors);
    if (data === undefined) {
      continue;
    }
    checkVisibilityFlag(new TableReader(filePath, data, errors), visibility);
    const entry = parseRepo(filePath, data, visibility, errors);
    found.repos[entry.name] = entry;
  }
  for (const filePath of sortedTomlFiles(path.join(rootDir, "skills"))) {
    const data = readTomlFile(filePath, errors);
    if (data === undefined) {
      continue;
    }
    checkVisibilityFlag(new TableReader(filePath, data, errors), visibility);
    const entry = parseLoose(filePath, data, visibility, errors);
    found.loose[entry.name] = entry;
  }

  for (const host of ALL_HOSTS) {
    const hostPath = path.join(rootDir, "hosts", `${host}.toml`);
    if (fs.existsSync(hostPath) && fs.statSync(hostPath).isFile()) {
      const data = readTomlFile(hostPath, errors);
      if (data !== undefined) {
        found.hostSkills[host] = parseHostSkills(hostPath, data, errors);
      }
    }
  }

  for (const device of ["macos", "wsl", "linux", "windows"] as const) {
    const devPath = path.join(rootDir, "devices", `${device}.toml`);
    if (fs.existsSync(devPath) && fs.statSync(devPath).isFile()) {
      const data = readTomlFile(devPath, errors);
      if (data !== undefined) {
        const parsed = parseDevice(devPath, data, errors);
        found.expectedUnmanaged[device] = parsed.expected;
        found.accountHomes[device] = parsed.accountHomes;
      }
    }
  }
  for (const filePath of sortedTomlFiles(path.join(rootDir, "devices"))) {
    const stem = path.basename(filePath, ".toml");
    if (!isDeviceList(stem)) {
      errors.push(
        `${filePath}:: no device reads this list; name it macos, wsl, linux, windows`,
      );
    }
  }

  for (const filePath of sortedTomlFiles(path.join(rootDir, "profiles"))) {
    const stem = path.basename(filePath, ".toml");
    const data = readTomlFile(filePath, errors);
    if (data !== undefined) {
      const entry = parseProfileToml(stem, filePath, data, errors);
      if (entry !== undefined) {
        found.profiles[stem] = entry;
      }
    }
  }

  for (const filePath of sortedTomlFiles(rootDir)) {
    if (path.basename(filePath) !== "retired.toml") {
      continue;
    }
    const data = readTomlFile(filePath, errors);
    if (data !== undefined) {
      found.retired = parseRetired(filePath, data, errors);
    }
  }

  const rulesPath = path.join(rootDir, "rules", "AGENTS.md");
  if (fs.existsSync(rulesPath) && fs.statSync(rulesPath).isFile()) {
    const buf = fs.readFileSync(rulesPath);
    const bytes = new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
    found.rules = { text: bytes, digest: bytesDigest(bytes) };
  }

  const lockPath = path.join(rootDir, "lock.toml");
  found.lockPath = lockPath;
  if (fs.existsSync(lockPath) && fs.statSync(lockPath).isFile()) {
    const data = readTomlFile(lockPath, errors);
    if (data !== undefined) {
      found.lock = parseLockFile(lockPath, data, errors);
    }
  }
  return found;
}

function mergeRoots(
  roots: Roots,
  pub: ParsedRoot,
  priv: ParsedRoot,
  profileErrors?: Array<string>,
): Setup {
  const profiles =
    profileErrors === undefined
      ? {}
      : resolveProfileDefinitions(
          { ...pub.profiles, ...priv.profiles },
          profileErrors,
        );
  return {
    roots,
    packages: { ...pub.packages, ...priv.packages },
    repos: { ...pub.repos, ...priv.repos },
    loose: { ...pub.loose, ...priv.loose },
    hostSkills: { ...pub.hostSkills, ...priv.hostSkills },
    rules: priv.rules ?? pub.rules,
    noteRules: pub.noteRules,
    publicRepositories: pub.publicRepositories,
    lock: { ...pub.lock, ...priv.lock },
    expectedUnmanaged: {
      ...pub.expectedUnmanaged,
      ...priv.expectedUnmanaged,
    },
    retired: [...pub.retired, ...priv.retired],
    runtime: pub.runtime,
    accountHomes: priv.accountHomes,
    profiles,
  };
}

/** The setup as its files describe it. Own entries have no digest and no lock yet; loadSetup adds them. */
export const readSetup = Effect.fn("readSetup")(function* (roots: Roots) {
  return yield* Effect.suspend(() => {
    const errors: Array<string> = [];
    const pub = readRoot(roots.publicRoot, "public", errors);
    if (errors.length > 0) {
      return Effect.fail(new DescriptionError({ problems: errors }));
    }
    const alone = mergeRoots(
      { publicRoot: roots.publicRoot, privateRoot: null },
      pub,
      emptyRoot(),
    );
    checkPrivacy(alone, errors);
    checkReferences(alone, "public", errors);

    let priv = emptyRoot();
    if (roots.privateRoot !== null) {
      const placement = checkPlacement(roots);
      if (placement.length > 0) {
        return Effect.fail(
          new DescriptionError({ problems: [...errors, ...placement] }),
        );
      }
      priv = readRoot(roots.privateRoot, "private", errors);
      if (errors.length > 0) {
        return Effect.fail(new DescriptionError({ problems: errors }));
      }
      const pairs: ReadonlyArray<
        readonly [
          "packages" | "repos" | "skills",
          Record<string, unknown>,
          Record<string, unknown>,
        ]
      > = [
        ["packages", pub.packages, priv.packages],
        ["repos", pub.repos, priv.repos],
        ["skills", pub.loose, priv.loose],
      ];
      for (const [kind, pubMap, privMap] of pairs) {
        const dupes = Object.keys(pubMap)
          .filter((name) => name in privMap)
          .sort(compareCodeUnits);
        for (const name of dupes) {
          errors.push(
            `${entryPath(roots.privateRoot, kind, name)}:: ${name} is already defined in the public root`,
          );
        }
      }
    }

    const setup = mergeRoots(roots, pub, priv, errors);
    if (roots.privateRoot !== null) {
      checkReferences(setup, "private", errors);
    }
    for (const [id, profile] of Object.entries(setup.profiles ?? {})) {
      for (const name of profile.skipPackages ?? []) {
        if (!Object.hasOwn(setup.packages, name)) {
          errors.push(
            `setup/profiles/${id}.toml:skip_packages: the setup has no package ${name}`,
          );
        }
      }
    }
    for (const found of [pub, priv]) {
      for (const name of Object.keys(found.lock)) {
        if (!(name in found.packages) && !(name in found.loose)) {
          errors.push(
            `${found.lockPath ?? "lock.toml"}:${name}: locks only entries of its own root`,
          );
        }
      }
    }
    checkInvariants(setup, errors);
    if (errors.length > 0) {
      return Effect.fail(new DescriptionError({ problems: errors }));
    }
    return Effect.succeed(setup);
  });
});

// ---- TOML Emitter (schema-specific, matches description_toml.py) ----

class InlineTable {
  readonly entries: Readonly<Record<string, unknown>>;

  constructor(entries: Readonly<Record<string, unknown>>) {
    this.entries = entries;
  }
}

function escapeTomlString(text: string): string {
  let out = '"';
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i] ?? "";
    const code = ch.charCodeAt(0);
    if (ch === '"') out += '\\"';
    else if (ch === "\\") out += "\\\\";
    else if (ch === "\n") out += "\\n";
    else if (ch === "\t") out += "\\t";
    else if (ch === "\r") out += "\\r";
    else if (ch === "\b") out += "\\b";
    else if (ch === "\f") out += "\\f";
    else if (code < 0x20 || code === 0x7f) {
      out += `\\u${code.toString(16).padStart(4, "0")}`;
    } else {
      out += ch;
    }
  }
  return `${out}"`;
}

function formatKey(key: string): string {
  return /^[A-Za-z0-9_-]+$/u.test(key) ? key : escapeTomlString(key);
}

function formatValue(value: unknown, inline = false): string {
  if (typeof value === "boolean") {
    return value ? "true" : "false";
  }
  if (typeof value === "number") {
    return String(value);
  }
  if (typeof value === "string") {
    return escapeTomlString(value);
  }
  if (value instanceof InlineTable) {
    const entries = Object.entries(value.entries);
    if (entries.length === 0) {
      return "{}";
    }
    return `{ ${entries.map(([k, v]) => `${formatKey(k)} = ${formatValue(v, true)}`).join(", ")} }`;
  }
  if (Array.isArray(value)) {
    const items = value.map((item) => formatValue(item, inline));
    if (items.length > 3 && !inline) {
      return `[\n${items.map((item) => `  ${item},\n`).join("")}]`;
    }
    return `[${items.join(", ")}]`;
  }
  if (isPlainRecord(value)) {
    return formatValue(new InlineTable(value), true);
  }
  throw new TypeError(`Cannot emit TOML value: ${String(value)}`);
}

function emitTable(table: Record<string, unknown>, prefix = ""): string {
  const scalars: Array<readonly [string, unknown]> = [];
  const subtables: Array<readonly [string, Record<string, unknown>]> = [];
  for (const [k, v] of Object.entries(table)) {
    if (isPlainRecord(v) && !(v instanceof InlineTable)) {
      subtables.push([k, v]);
    } else {
      scalars.push([k, v]);
    }
  }
  let text = scalars
    .map(([k, v]) => `${formatKey(k)} = ${formatValue(v)}\n`)
    .join("");
  for (const [k, sub] of subtables) {
    const name = `${prefix}${formatKey(k)}`;
    const body = emitTable(sub, `${name}.`);
    const hasScalarOrEmpty =
      Object.keys(sub).length === 0 ||
      Object.values(sub).some(
        (v) => !isPlainRecord(v) || v instanceof InlineTable,
      );
    const header = hasScalarOrEmpty ? `[${name}]\n` : "";
    text += `${text ? "\n" : ""}${header}${body}`;
  }
  return text;
}

const SOURCE_KEY_ORDER: ReadonlyArray<string> = [
  "build",
  "snapshot",
  "repository",
  "commit",
  "subdirectory",
  "manifest",
  "packaging",
  "display_name",
  "prefix",
  "trim_descriptions",
  "select",
  "frozen",
  "origins",
  "metadata",
];

function dumpRecipe(recipe: Recipe): Record<string, unknown> {
  return Recipe.$match(recipe, {
    SnapshotRecipe: (r) => {
      const origins: Record<string, InlineTable> = {};
      for (const [skill, origin] of Object.entries(r.origins)) {
        const fields: Record<string, unknown> = {
          repository: origin.repository,
          path: origin.path,
        };
        if (origin.commit !== null) {
          fields["commit"] = origin.commit;
        }
        origins[skill] = new InlineTable(fields);
      }
      return {
        build: "snapshot",
        snapshot: r.snapshot,
        origins,
      };
    },
    GenericRecipe: (r) => {
      const out: Record<string, unknown> = {
        build: "generic",
        repository: r.repository,
        commit: r.commit,
      };
      if (r.subdirectory !== null) {
        out["subdirectory"] = r.subdirectory;
      }
      out["manifest"] = r.manifest;
      if (r.select.length > 0) {
        out["select"] = [...r.select];
      }
      return out;
    },
    CourseRecipe: (r) => {
      const out: Record<string, unknown> = {
        build: "course",
        repository: r.repository,
        commit: r.commit,
        prefix: r.prefix,
        select: [...r.select],
      };
      if (r.trimDescriptions.length > 0) {
        out["trim_descriptions"] = [...r.trimDescriptions];
      }
      return out;
    },
    PublicEmilRecipe: (r) => ({
      build: "public-emil",
      repository: r.repository,
      commit: r.commit,
      select: [...r.select],
    }),
  });
}

function dumpInstall(install: Install, host: Host): InlineTable {
  const out: Record<string, unknown> = {
    via: installVia(install, host),
    enabled: install.enabled,
  };
  if (!Install.$is("MarketplaceInstall")(install) && install.keepCurrent) {
    out["keep_current"] = true;
  }
  if (Install.$is("AlignedInstall")(install) && install.agents !== null) {
    out["agents"] = [...install.agents].sort(compareCodeUnits);
  }
  return new InlineTable(out);
}

function dumpLocal(source: LocalSource): Record<string, unknown> {
  const result: Record<string, unknown> = { local: source.path };
  if (Object.keys(source.variants).length > 0) {
    result["variants"] = new InlineTable({ ...source.variants });
  }
  return result;
}

function dumpPackage(pkg: Package): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  if (pkg.visibility === "public") {
    out["public"] = true;
  }
  if (pkg.note !== "") {
    out["note"] = pkg.note;
  }
  if (pkg.platforms.size > 0) {
    out["platforms"] = [...pkg.platforms].sort(compareCodeUnits);
  }
  const source = pkg.source;
  if (source !== null) {
    if (EntrySource.$is("LocalSource")(source)) {
      out["source"] = dumpLocal(source);
    } else if (EntrySource.$is("RepoSource")(source)) {
      const repoSource: Record<string, unknown> = { repo: source.repo };
      if (source.path !== null) {
        repoSource["path"] = source.path;
      }
      if (Object.keys(source.imports).length > 0) {
        const sorted: Record<string, Digest> = {};
        for (const k of Object.keys(source.imports).sort(compareCodeUnits)) {
          const val = source.imports[k];
          if (val !== undefined) {
            sorted[k] = val;
          }
        }
        repoSource["imports"] = new InlineTable(sorted);
      }
      out["source"] = repoSource;
    } else {
      const recipe = dumpRecipe(source.recipe);
      recipe["packaging"] = source.packaging;
      recipe["display_name"] = source.displayName;
      if (Object.keys(source.metadata).length > 0) {
        recipe["metadata"] = { ...source.metadata };
      }
      if (source.frozen !== null) {
        recipe["frozen"] = new InlineTable({
          since: source.frozen.since,
          upstream: source.frozen.upstream,
          reason: source.frozen.reason,
        });
      }
      const ordered: Record<string, unknown> = {};
      for (const key of SOURCE_KEY_ORDER) {
        if (key in recipe) {
          ordered[key] = recipe[key];
        }
      }
      out["source"] = ordered;
    }
  }

  const skills: Record<string, unknown> = {};
  for (const mode of ALL_SKILL_MODES) {
    const names = Object.entries(pkg.modes)
      .filter(([, m]) => m === mode)
      .map(([s]) => s)
      .sort(compareCodeUnits);
    if (names.length > 0) {
      skills[mode] = names;
    }
  }
  if (pkg.toolNotes !== "audit") {
    skills["tool_notes"] = pkg.toolNotes;
  }
  if (pkg.forbid.length > 0) {
    skills["forbid"] = [...pkg.forbid];
  }
  if (Object.keys(skills).length > 0) {
    out["skills"] = skills;
  }

  if (pkg.codex !== null) {
    const codex: Record<string, unknown> = {
      install: pkg.codex.installs.map((i) => dumpInstall(i, "codex")),
    };
    if (pkg.codex.hooks !== "off") {
      codex["hooks"] = pkg.codex.hooks;
    }
    if (pkg.codex.adaptation !== null) {
      const fields: Record<string, unknown> = {
        repository: pkg.codex.adaptation.repository,
        base: pkg.codex.adaptation.base,
        adapted: pkg.codex.adaptation.adapted,
      };
      if (pkg.codex.adaptation.harness !== null) {
        fields["harness"] = pkg.codex.adaptation.harness;
      }
      codex["adaptation"] = new InlineTable(fields);
    }
    if (pkg.codex.windowsReplace.length > 0) {
      codex["windows_replace"] = pkg.codex.windowsReplace.map(
        (r) =>
          new InlineTable({ path: r.path, find: r.find, replace: r.replace }),
      );
    }
    if (pkg.codex.replace.length > 0) {
      codex["replace"] = pkg.codex.replace.map(
        (r) =>
          new InlineTable({ path: r.path, find: r.find, replace: r.replace }),
      );
    }
    if (pkg.codex.roles !== null) {
      codex["roles"] = { from: "plugin", directory: pkg.codex.roles.directory };
    }
    out["codex"] = codex;
  }

  if (pkg.claude !== null) {
    const claude: Record<string, unknown> = {
      install: pkg.claude.installs.map((i) => dumpInstall(i, "claude")),
    };
    if (pkg.claude.windowsReplace.length > 0) {
      claude["windows_replace"] = pkg.claude.windowsReplace.map(
        (r) =>
          new InlineTable({ path: r.path, find: r.find, replace: r.replace }),
      );
    }
    if (pkg.claude.replace.length > 0) {
      claude["replace"] = pkg.claude.replace.map(
        (r) =>
          new InlineTable({ path: r.path, find: r.find, replace: r.replace }),
      );
    }
    const claudeSkills: Record<string, ReadonlyArray<string>> = {};
    for (const mode of CLAUDE_MODES) {
      const names = Object.entries(pkg.claude.modes)
        .filter(([, m]) => m === mode)
        .map(([s]) => s)
        .sort(compareCodeUnits);
      if (names.length > 0) {
        claudeSkills[mode] = names;
      }
    }
    if (Object.keys(claudeSkills).length > 0) {
      claude["skills"] = claudeSkills;
    }
    out["claude"] = claude;
  }
  return out;
}

function dumpRepo(repo: Repo): Record<string, unknown> {
  const out: Record<string, unknown> =
    repo.visibility === "public" ? { public: true } : {};
  if (repo.note !== "") {
    out["note"] = repo.note;
  }
  out["url"] = repo.url;
  out["commit"] = repo.commit;
  for (const host of ALL_HOSTS) {
    const mp = host === "codex" ? repo.codex : repo.claude;
    if (mp !== null) {
      const mOut: Record<string, unknown> = { marketplace: mp.name };
      if (mp.sparse.length > 0) {
        mOut["sparse"] = [...mp.sparse];
      }
      out[host] = mOut;
    }
  }
  return out;
}

function dumpLoose(skill: LooseSkill): Record<string, unknown> {
  const out: Record<string, unknown> =
    skill.visibility === "public" ? { public: true } : {};
  if (skill.note !== "") {
    out["note"] = skill.note;
  }
  if (skill.codexEnableRow) {
    out["codex_enable_row"] = true;
  }
  if (EntrySource.$is("LocalSource")(skill.source)) {
    out["source"] = dumpLocal(skill.source);
  } else {
    const snaps: Record<string, Digest> = {};
    for (const root of [...ALL_SKILL_ROOTS].sort(compareCodeUnits)) {
      const digest = skill.source.snapshots[root];
      if (digest !== undefined) {
        snaps[root] = digest;
      }
    }
    out["source"] = { snapshot: new InlineTable(snaps) };
  }
  const place: Record<string, boolean> = {};
  for (const root of [...ALL_SKILL_ROOTS].sort(compareCodeUnits)) {
    const on = skill.place[root];
    if (on !== undefined) {
      place[root] = on;
    }
  }
  out["place"] = place;
  return out;
}

function dumpLock(lock: Lock): Record<string, unknown> {
  const out: Record<string, unknown> = { intent: lock.intent };
  for (const host of ALL_HOSTS) {
    const tree = lock.trees[host];
    if (tree !== undefined) {
      out[host] = new InlineTable({ version: tree.version, tree: tree.digest });
    }
  }
  if (Object.keys(lock.roles).length > 0) {
    const sorted: Record<string, Digest> = {};
    for (const role of Object.keys(lock.roles).sort(compareCodeUnits)) {
      const val = lock.roles[role];
      if (val !== undefined) {
        sorted[role] = val;
      }
    }
    out["roles"] = new InlineTable(sorted);
  }
  if (Object.keys(lock.placements).length > 0) {
    const sorted: Record<string, Digest> = {};
    for (const root of [...ALL_SKILL_ROOTS].sort(compareCodeUnits)) {
      const val = lock.placements[root];
      if (val !== undefined) {
        sorted[root] = val;
      }
    }
    out["placements"] = new InlineTable(sorted);
  }
  if (lock.hooks > 0) {
    out["hooks"] = lock.hooks;
  }
  return out;
}

export function renderEntry(entry: Package | Repo | LooseSkill): string {
  if (entry.entryKind === "package") {
    return emitTable(dumpPackage(entry));
  }
  if (entry.entryKind === "repo") {
    return emitTable(dumpRepo(entry));
  }
  return emitTable(dumpLoose(entry));
}

export function renderSetupToml(setup: Setup): string {
  const head: Record<string, unknown> = {
    schema: SCHEMA_VERSION,
    public: true,
    public_repositories: [...setup.publicRepositories].sort(compareCodeUnits),
  };
  let text = emitTable(head);
  for (const rule of setup.noteRules) {
    text += `\n[[tool_note]]\nmatch = ${escapeTomlString(rule.match)}\nnote = ${escapeTomlString(rule.note)}\n`;
  }
  return text;
}

export function renderLock(locks: Readonly<Record<EntryName, Lock>>): string {
  const header =
    "# Generated from the setup description and verified package builds. Do not edit.\n";
  return (
    header +
    Object.keys(locks)
      .sort(compareCodeUnits)
      .map((name) => {
        const lock = locks[name];
        return lock !== undefined
          ? `\n${emitTable({ [name]: dumpLock(lock) })}`
          : "";
      })
      .join("")
  );
}

export function renderRoot(
  setup: Setup,
  visibility: Visibility,
  currentDir: string | null = null,
): Record<string, Uint8Array> {
  const encoder = new TextEncoder();
  const files: Record<string, Uint8Array> = {};

  const put = (
    relative: string,
    text: string | Uint8Array,
    unchanged: (existingPath: string) => boolean,
  ) => {
    const existingPath =
      currentDir !== null ? path.join(currentDir, relative) : null;
    if (
      existingPath !== null &&
      fs.existsSync(existingPath) &&
      fs.statSync(existingPath).isFile() &&
      unchanged(existingPath)
    ) {
      const buf = fs.readFileSync(existingPath);
      files[relative] = new Uint8Array(
        buf.buffer,
        buf.byteOffset,
        buf.byteLength,
      );
    } else {
      files[relative] = typeof text === "string" ? encoder.encode(text) : text;
    }
  };

  for (const name of Object.keys(setup.packages).sort(compareCodeUnits)) {
    const pkg = setup.packages[name];
    if (pkg !== undefined && pkg.visibility === visibility) {
      const rendered = renderEntry(pkg);
      put(`packages/${name}.toml`, rendered, (existing) => {
        const errs: Array<string> = [];
        const data = readTomlFile(existing, errs);
        if (data === undefined || errs.length > 0) return false;
        const parsed = parsePackage(existing, data, pkg.visibility, errs);
        return errs.length === 0 && renderEntry(parsed) === rendered;
      });
    }
  }
  for (const name of Object.keys(setup.repos).sort(compareCodeUnits)) {
    const repo = setup.repos[name];
    if (repo !== undefined && repo.visibility === visibility) {
      const rendered = renderEntry(repo);
      put(`repos/${name}.toml`, rendered, (existing) => {
        const errs: Array<string> = [];
        const data = readTomlFile(existing, errs);
        if (data === undefined || errs.length > 0) return false;
        const parsed = parseRepo(existing, data, repo.visibility, errs);
        return errs.length === 0 && renderEntry(parsed) === rendered;
      });
    }
  }
  for (const name of Object.keys(setup.loose).sort(compareCodeUnits)) {
    const skill = setup.loose[name];
    if (skill !== undefined && skill.visibility === visibility) {
      const rendered = renderEntry(skill);
      put(`skills/${name}.toml`, rendered, (existing) => {
        const errs: Array<string> = [];
        const data = readTomlFile(existing, errs);
        if (data === undefined || errs.length > 0) return false;
        const parsed = parseLoose(existing, data, skill.visibility, errs);
        return errs.length === 0 && renderEntry(parsed) === rendered;
      });
    }
  }

  if (visibility === "public") {
    const rendered = renderSetupToml(setup);
    put("setup.toml", rendered, (existing) => {
      const errs: Array<string> = [];
      const data = readTomlFile(existing, errs);
      if (data === undefined || errs.length > 0) return false;
      const keys = Object.keys(data);
      const allowed = new Set([
        "schema",
        "public",
        "public_repositories",
        "tool_note",
      ]);
      if (keys.some((k) => !allowed.has(k))) return false;
      const rawRules = Array.isArray(data["tool_note"])
        ? data["tool_note"]
        : [];
      const rawRepos = Array.isArray(data["public_repositories"])
        ? data["public_repositories"]
        : [];
      const repoSet = new Set(
        rawRepos.filter((r): r is string => typeof r === "string"),
      );
      if (
        data["schema"] !== SCHEMA_VERSION ||
        data["public"] !== true ||
        repoSet.size !== setup.publicRepositories.size ||
        [...setup.publicRepositories].some((r) => !repoSet.has(r)) ||
        rawRules.length !== setup.noteRules.length
      ) {
        return false;
      }
      return rawRules.every((rule, idx) => {
        if (!isPlainRecord(rule)) return false;
        const expected = setup.noteRules[idx];
        return (
          expected !== undefined &&
          rule["match"] === expected.match &&
          rule["note"] === expected.note
        );
      });
    });
  } else {
    for (const host of ALL_HOSTS) {
      const modes = setup.hostSkills[host];
      if (modes !== undefined && Object.keys(modes).length > 0) {
        const sorted: Record<string, SkillMode> = {};
        for (const k of Object.keys(modes).sort(compareCodeUnits)) {
          const val = modes[k];
          if (val !== undefined) {
            sorted[k] = val;
          }
        }
        const text = emitTable({ skills: sorted });
        put(`hosts/${host}.toml`, text, (existing) => {
          const errs: Array<string> = [];
          const data = readTomlFile(existing, errs);
          if (data === undefined || errs.length > 0) return false;
          const parsed = parseHostSkills(existing, data, errs);
          if (errs.length > 0) return false;
          const pKeys = Object.keys(parsed).sort(compareCodeUnits);
          const mKeys = Object.keys(modes).sort(compareCodeUnits);
          return (
            pKeys.length === mKeys.length &&
            pKeys.every((k, i) => k === mKeys[i] && parsed[k] === modes[k])
          );
        });
      }
    }
    if (setup.rules !== null) {
      files["rules/AGENTS.md"] = setup.rules.text;
    }
  }

  const storedLocks: Record<EntryName, Lock> = {};
  for (const [name, lock] of Object.entries(setup.lock)) {
    const entry = setup.packages[name] ?? setup.loose[name];
    if (entry?.visibility === visibility && ownSource(entry) === null) {
      storedLocks[name] = lock;
    }
  }
  files["lock.toml"] = encoder.encode(renderLock(storedLocks));
  return files;
}
