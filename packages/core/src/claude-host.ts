import * as fs from "node:fs";
import * as path from "node:path";
import { decodeJson } from "@dotfiles/platform";
import { Effect } from "effect";
import {
  ALIGNED_MARKETPLACE,
  ANTHROPIC_SKILLS,
  CATALOGS,
  Detail,
  ENGINE_MARKETPLACE,
  FactValue,
  Pin,
  bytesDigest,
  cloneUrl,
  compareCodeUnits,
  errorCode,
  errorMessage,
  factKeyId,
  getStringProp,
  isPlainRecord,
  isRelativeTo,
  parseCommit,
  readEngineMarketplace,
} from "./host-state.ts";
import type {
  Commit,
  DeviceRoots,
  Fact,
  FactKey,
  FactSet,
  ObserveRequest,
  SkillMode,
  Surface,
} from "./host-state.ts";
import {
  EntrySource,
  HOST_TOGGLES,
  Install,
  RULES_ENTRY,
  installVia,
  isInstallManaged,
  pluginId,
} from "./description.ts";
import type { Setup } from "./description.ts";
import { decodeJsonBytes, equalJson, parseJson } from "./json-io.ts";
import {
  Observer,
  UnreadError,
  OUT_OF_REACH,
  barredStep,
  inspectCheckout,
  isGone,
  isOutOfReach,
  observeLoose,
  observeTrees,
  parseFrontmatter,
  readUtf8Strict,
  runCliOutput,
  skillPaths,
} from "./host-observation.ts";
import type { TreeHashOptions } from "./host-observation.ts";
import { isFile, isLinked } from "./installed-image.ts";
import { STEPS, withStep } from "./stop-steps.ts";

const HOST = "claude" as const;
const CLAUDE_CATALOGS = CATALOGS.claude;
const ENGINE_MP = ENGINE_MARKETPLACE.claude;

function keyOf(surface: Surface, subject: string): FactKey {
  return { host: HOST, surface, subject };
}

export function portableSkillName(skill: string): string {
  return skill
    .toLowerCase()
    .replace(/[^a-z0-9-]+/gu, "-")
    .replace(/^-+|-+$/gu, "");
}

function splitPluginId(id: string): readonly [string, string] {
  const idx = id.indexOf("@");
  if (idx === -1) {
    return [id, ""];
  }
  return [id.slice(0, idx), id.slice(idx + 1)];
}

export function resolveLoadedDir(
  catalogs: ReadonlyMap<
    string,
    { readonly directory: string; readonly catalog: Record<string, unknown> }
  >,
  pluginIdStr: string,
  installDir: string,
): string {
  const [name, marketplace] = splitPluginId(pluginIdStr);
  const entry = catalogs.get(marketplace);
  if (entry === undefined) {
    return installDir;
  }
  const plugins = entry.catalog["plugins"] ?? [];
  if (!Array.isArray(plugins)) {
    throw new Error(
      `the ${marketplace} catalog lists no plugins: ${JSON.stringify(plugins)}`,
    );
  }
  const found = plugins.find(
    (p): p is Record<string, unknown> => isPlainRecord(p) && p["name"] === name,
  );
  const source = found?.["source"];
  if (typeof source !== "string") {
    return installDir;
  }
  const root = path.resolve(entry.directory, source);
  const resolvedRoot = fs.existsSync(root) ? fs.realpathSync(root) : root;
  const resolvedDir = fs.existsSync(entry.directory)
    ? fs.realpathSync(entry.directory)
    : path.resolve(entry.directory);
  if (!isRelativeTo(resolvedRoot, resolvedDir)) {
    throw new Error(`catalog source leaves its marketplace: ${pluginIdStr}`);
  }
  if (fs.statSync(root, { throwIfNoEntry: false })?.isDirectory() !== true) {
    throw new Error(
      `the folder Claude Code loads ${pluginIdStr} from is not on disk: ${source}`,
    );
  }
  return root;
}

/** The folder of a local marketplace that its catalog names for a plugin, or null for any other plugin. */
function localSource(
  catalogs: Parameters<typeof resolveLoadedDir>[0],
  id: string,
): string | null {
  const [name, marketplace] = splitPluginId(id);
  const local = catalogs.get(marketplace);
  const plugins = local?.catalog["plugins"];
  const entry = (Array.isArray(plugins) ? plugins : []).find(
    (item): item is Record<string, unknown> =>
      isPlainRecord(item) && item["name"] === name,
  );
  const source = entry?.["source"];
  return local !== undefined && typeof source === "string"
    ? path.resolve(local.directory, source)
    : null;
}

/** The step for a folder that Claude Code loads and that can't be read as the plugin that it holds. Once it is gone, a
 * sync makes it again, unless something above it in root is in the way: a plain file, or a link that leads out of root,
 * through which the sync would write to the same place. */
function stepForFolder(folder: string, root: string, error: unknown): string {
  const barred = barredStep(error, folder);
  if (barred !== null) return barred;
  if (isGone(folder)) return STEPS.fixNamed();
  const isInTheWay = (place: string) =>
    isLinked(place)
      ? !isRelativeTo(fs.realpathSync(place), fs.realpathSync(root))
      : isFile(place);
  let named = folder;
  for (
    let place = path.dirname(folder);
    isRelativeTo(place, root) && place !== root;
    place = path.dirname(place)
  ) {
    if (isInTheWay(place)) named = place;
  }
  return STEPS.moveBuild(named);
}

export interface NativeMarketplaceInfo {
  readonly root: string;
  readonly url: string;
  readonly commit: Commit;
  readonly pinned: boolean;
}

function withoutRef(source: Record<string, unknown>): Record<string, unknown> {
  const copy: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(source)) {
    if (key !== "ref") {
      Object.defineProperty(copy, key, {
        value,
        enumerable: true,
        writable: true,
        configurable: true,
      });
    }
  }
  return copy;
}

export const inspectNativeMarketplace = Effect.fn("inspectNativeMarketplace")(
  function* (
    roots: DeviceRoots,
    name: string,
    configured: Record<string, unknown>,
    registered: Record<string, unknown> | undefined,
  ) {
    if (registered === undefined) {
      return null;
    }
    const sourceVal = configured["source"];
    const source = isPlainRecord(sourceVal) ? sourceVal : null;
    const regSourceVal = registered["source"];
    const regSource = isPlainRecord(regSourceVal) ? regSourceVal : null;
    const kind = source !== null ? getStringProp(source, "source") : undefined;
    if (
      source === null ||
      regSource === null ||
      !equalJson(withoutRef(source), withoutRef(regSource)) ||
      (kind !== "git" && kind !== "github")
    ) {
      return yield* new UnreadError({
        message: `Native marketplace source disagrees with settings: ${name} in ${path.join(roots.claudeHome, "plugins", "known_marketplaces.json")} and in ${path.join(roots.claudeHome, "settings.json")}`,
      });
    }
    const rawUrl =
      kind === "git"
        ? (getStringProp(source, "url") ?? "")
        : (getStringProp(source, "repo") ?? "");
    const url = cloneUrl(rawUrl);
    const root = getStringProp(registered, "installLocation") ?? "";
    const expected = path.join(
      roots.claudeHome,
      "plugins",
      "marketplaces",
      name,
    );
    if (
      root !== expected ||
      !fs.existsSync(root) ||
      fs.realpathSync(root) !== path.resolve(root)
    ) {
      return yield* new UnreadError({
        message: `Native marketplace has an unexpected cache path: ${name} is at ${root || "no path"}, and Claude Code keeps it in the plain folder ${expected}`,
      });
    }
    const manifestRel =
      getStringProp(source, "path") ?? ".claude-plugin/marketplace.json";
    if (
      path.isAbsolute(manifestRel) ||
      manifestRel.split(/[/\\]+/u).includes("..")
    ) {
      return yield* new UnreadError({
        message: `Native marketplace manifest leaves its checkout: ${name}: ${manifestRel} in ${path.join(roots.claudeHome, "settings.json")}`,
      });
    }
    const manifestPath = path.join(root, manifestRel);
    const gitDir = path.join(root, ".git");
    if (
      !fs.existsSync(gitDir) ||
      !fs.statSync(gitDir).isDirectory() ||
      fs.realpathSync(gitDir) !== path.resolve(gitDir) ||
      !fs.existsSync(manifestPath) ||
      fs.realpathSync(manifestPath) !== path.resolve(manifestPath)
    ) {
      return yield* new UnreadError({
        message: `Native marketplace has a missing or linked Git directory or manifest: ${name}: ${gitDir} or ${manifestPath}`,
      });
    }
    const manifestData: unknown = yield* Effect.try({
      try: (): unknown => decodeJson(readUtf8Strict(manifestPath)),
      catch: (error) =>
        new UnreadError({
          message: `Cannot read native marketplace ${name}: ${manifestPath}: ${errorMessage(error)}`,
        }),
    });
    if (!isPlainRecord(manifestData) || manifestData["name"] !== name) {
      return yield* new UnreadError({
        message: `Native marketplace manifest has a different name: ${name}: ${manifestPath}`,
      });
    }
    const found = yield* inspectCheckout(root).pipe(
      Effect.mapError(
        (error) =>
          new UnreadError({
            message: `Cannot read native marketplace ${name}: ${root}: ${error.message}`,
          }),
      ),
    );
    if (found === null || found.url !== url) {
      return yield* new UnreadError({
        message: `Native marketplace checkout has a different origin: ${name}: ${root}`,
      });
    }
    if (!found.clean) {
      return yield* new UnreadError({
        message: `Native marketplace checkout has local changes: ${name}: ${root}`,
      });
    }
    const headText = yield* Effect.try({
      try: () => readUtf8Strict(path.join(gitDir, "HEAD")).trim(),
      catch: (error) =>
        new UnreadError({
          message: `Cannot read native marketplace ${name}: ${errorMessage(error)}`,
        }),
    });
    const detached = headText === found.head;
    const pinned =
      detached &&
      source["ref"] === found.head &&
      regSource["ref"] === found.head &&
      configured["autoUpdate"] === false &&
      registered["autoUpdate"] === false;
    return {
      root,
      url: found.url,
      commit: found.head,
      pinned,
    } satisfies NativeMarketplaceInfo;
  },
);

export function projectClaude(setup: Setup): FactSet {
  const facts = new Map<string, Fact>();
  const add = (
    surface: Surface,
    subject: string,
    value: FactValue,
    entry: string | null,
    follows: FactKey | null = null,
  ): FactKey => {
    const key = keyOf(surface, subject);
    facts.set(factKeyId(key), { key, value, entry, follows });
    return key;
  };

  for (const repo of Object.values(setup.repos)) {
    if (repo.claude !== null) {
      add(
        "marketplace",
        repo.claude.name,
        FactValue.GitMarketplace({ url: repo.url, commit: repo.commit }),
        repo.name,
      );
    }
  }

  const catalogs = new Map<string, Set<string>>();
  for (const pkg of Object.values(setup.packages)) {
    const placement = pkg.claude;
    if (placement === null) {
      continue;
    }
    const lock = setup.lock[pkg.name];
    const tree = lock?.trees.claude;

    for (const install of placement.installs) {
      const plugin = pluginId(pkg.name, install, HOST);
      const managed = isInstallManaged(install);
      if (
        Install.$is("EngineInstall")(install) ||
        Install.$is("AlignedInstall")(install)
      ) {
        const mp = installVia(install, HOST);
        let listed = catalogs.get(mp);
        if (listed === undefined) {
          listed = new Set<string>();
          catalogs.set(mp, listed);
        }
        if (managed) {
          listed.add(pkg.name);
        }
      }

      let pin: Pin;
      if (
        Install.$is("AlignedInstall")(install) ||
        (pkg.source !== null &&
          (EntrySource.$is("BuildSource")(pkg.source) ||
            EntrySource.$is("LocalSource")(pkg.source)))
      ) {
        pin =
          managed && tree !== undefined
            ? Pin.Released({ version: tree.version })
            : Pin.Unpinned();
      } else if (
        pkg.source !== null &&
        EntrySource.$is("RepoSource")(pkg.source)
      ) {
        const repo = setup.repos[pkg.source.repo];
        pin =
          repo !== undefined
            ? Pin.Pinned({ commit: repo.commit })
            : Pin.Unpinned();
      } else {
        pin = Pin.Unpinned();
      }

      const keptCurrent = managed && !install.enabled;
      const key = add(
        "plugin",
        plugin,
        FactValue.PluginValue({
          enabled: install.enabled,
          pin,
          fileOn: false,
          keptCurrent,
        }),
        pkg.name,
      );
      if (managed && tree !== undefined) {
        add(
          "tree",
          plugin,
          FactValue.TreeValue({ digest: tree.digest }),
          pkg.name,
          key,
        );
      }

      const isAligned = Install.$is("AlignedInstall")(install);
      const own = isAligned ? placement.modes : {};
      const modes: Record<string, SkillMode> = {};
      for (const [s, m] of Object.entries(pkg.modes)) {
        if (!(s in own)) {
          modes[s] = m;
        }
      }
      for (const [s, m] of Object.entries(own)) {
        if (m === "explicit") {
          modes[s] = m;
        }
      }
      for (const [skill, mode] of Object.entries(modes)) {
        if (mode !== "explicit" && !install.enabled) {
          continue;
        }
        const skillName = isAligned ? portableSkillName(skill) : skill;
        add(
          "skill",
          `${plugin}:${skillName}`,
          FactValue.SkillMode({ mode }),
          pkg.name,
          key,
        );
      }
    }
  }

  for (const [marketplace, listed] of catalogs.entries()) {
    add(
      "marketplace",
      marketplace,
      FactValue.EngineMarketplace({ plugins: listed }),
      null,
    );
  }

  for (const skill of Object.values(setup.loose)) {
    const placedOn = skill.place.claude;
    if (placedOn === undefined) {
      continue;
    }
    const lock = setup.lock[skill.name];
    let key: FactKey | null = null;
    const lockedDigest = lock?.placements.claude;
    if (lockedDigest !== undefined) {
      key = add(
        "loose_skill",
        `{claude_home}/skills/${skill.name}`,
        FactValue.FileValue({ digest: lockedDigest }),
        skill.name,
      );
    }
    if (!placedOn) {
      add(
        "skill",
        skill.name,
        FactValue.SkillMode({ mode: "off" }),
        skill.name,
        key,
      );
    }
  }

  const hostToggles = setup.hostSkills.claude ?? {};
  for (const [subject, mode] of Object.entries(hostToggles)) {
    add("skill", subject, FactValue.SkillMode({ mode }), HOST_TOGGLES.claude);
  }
  if (setup.rules !== null) {
    add(
      "rules",
      "CLAUDE.md",
      FactValue.FileValue({ digest: setup.rules.digest }),
      RULES_ENTRY,
    );
  }
  return facts;
}

interface ClaudePluginRecord {
  readonly id: string;
  readonly version: string;
  readonly installPath: string;
  readonly enabled: boolean;
  readonly scope: string | undefined;
}

function parseClaudePlugin(raw: unknown): ClaudePluginRecord {
  if (!isPlainRecord(raw)) {
    throw new TypeError("plugin entry is not an object");
  }
  const id = raw["id"];
  const version = raw["version"];
  const installPath = raw["installPath"];
  const enabled = raw["enabled"];
  if (
    typeof id !== "string" ||
    typeof version !== "string" ||
    typeof enabled !== "boolean"
  ) {
    throw new TypeError("plugin entry is missing required fields");
  }
  return {
    id,
    version,
    installPath: typeof installPath === "string" ? installPath : "",
    enabled,
    scope: typeof raw["scope"] === "string" ? raw["scope"] : undefined,
  };
}

/** A marketplace's catalog, empty when there is none. `unread` says why one that is there can't be read. */
function readCatalog(filePath: string): {
  readonly catalog: Record<string, unknown>;
  readonly unread?: string;
} {
  if (!fs.existsSync(filePath) || !fs.statSync(filePath).isFile()) {
    return {
      catalog: {},
      ...(isOutOfReach(filePath) ? { unread: OUT_OF_REACH } : {}),
    };
  }
  try {
    const parsed: unknown = decodeJson(readUtf8Strict(filePath));
    return isPlainRecord(parsed)
      ? { catalog: parsed }
      : { catalog: {}, unread: "JSON root is not an object" };
  } catch (error) {
    return { catalog: {}, unread: errorMessage(error) };
  }
}

function readAlignedEntrySafe(
  catalogs: ReadonlyMap<
    string,
    { readonly directory: string; readonly catalog: Record<string, unknown> }
  >,
  alignedDir: string,
  entryName: string,
  rawSource: unknown,
  enabledPlugins: Record<string, unknown>,
):
  | { readonly ok: true; readonly record: ClaudePluginRecord }
  | {
      readonly ok: false;
      readonly error: unknown;
    } {
  const identity = `${entryName}@${ALIGNED_MARKETPLACE}`;
  try {
    if (typeof rawSource !== "string") {
      throw new Error(
        `Aligned catalog source is not a relative path: ${identity}`,
      );
    }
    const loaded = resolveLoadedDir(catalogs, identity, alignedDir);
    const manifest: unknown = decodeJson(
      readUtf8Strict(path.join(loaded, ".claude-plugin", "plugin.json")),
    );
    if (
      !isPlainRecord(manifest) ||
      manifest["name"] !== entryName ||
      typeof manifest["version"] !== "string" ||
      manifest["version"].length === 0
    ) {
      throw new Error(
        `Aligned plugin manifest does not identify its build: ${identity}`,
      );
    }
    return {
      ok: true,
      record: {
        id: identity,
        version: manifest["version"],
        installPath: loaded,
        enabled: enabledPlugins[identity] === true,
        scope: "user",
      },
    };
  } catch (error) {
    return { ok: false, error };
  }
}

function resolveLoadedDirSafe(
  catalogs: ReadonlyMap<
    string,
    { readonly directory: string; readonly catalog: Record<string, unknown> }
  >,
  pluginIdStr: string,
  rootDir: string,
): string {
  try {
    return resolveLoadedDir(catalogs, pluginIdStr, rootDir);
  } catch {
    return rootDir;
  }
}

function readAlignmentExcludedSafe(alignmentPath: string):
  | { readonly ok: true; readonly excluded: ReadonlyArray<string> }
  | {
      readonly ok: false;
      readonly error: unknown;
    } {
  try {
    const parsed: unknown = decodeJson(readUtf8Strict(alignmentPath));
    const rawExcluded = isPlainRecord(parsed)
      ? parsed["excludedSkillNames"]
      : [];
    const excluded = Array.isArray(rawExcluded)
      ? rawExcluded.filter((item): item is string => typeof item === "string")
      : [];
    return { ok: true, excluded };
  } catch (error) {
    return { ok: false, error };
  }
}

function readClaudeSkillsSafe(
  roots: DeviceRoots,
  rootDir: string,
  loaded: string,
  wanted: ReadonlySet<string> | null,
  pSkills: ReadonlySet<string>,
  catalogs: ReadonlyMap<
    string,
    { readonly directory: string; readonly catalog: Record<string, unknown> }
  >,
  pluginIdStr: string,
):
  | {
      readonly ok: true;
      readonly explicit: Set<string>;
      readonly implicit: Set<string>;
    }
  | {
      readonly ok: false;
      readonly missingCache: boolean;
      readonly message: string;
    } {
  let stat: fs.Stats;
  try {
    stat = fs.statSync(rootDir);
  } catch (error) {
    if (errorCode(error) === "ENOENT") {
      return {
        ok: false,
        missingCache: true,
        message: withStep(
          `cache not on disk: ${roots.tokens(rootDir)}`,
          STEPS.moveAside(rootDir),
        ),
      };
    }
    return {
      ok: false,
      missingCache: false,
      message: withStep(
        `cache unreadable: ${roots.tokens(rootDir)}: ${errorMessage(error)}`,
        stepForFolder(
          rootDir,
          path.join(roots.claudeHome, "plugins", "cache"),
          error,
        ),
      ),
    };
  }
  if (!stat.isDirectory()) {
    return {
      ok: false,
      missingCache: false,
      message: withStep(
        `cache is not a directory: ${roots.tokens(rootDir)}`,
        STEPS.moveAside(rootDir),
      ),
    };
  }
  const folder = localSource(catalogs, pluginIdStr) ?? rootDir;
  try {
    const effectiveDir =
      catalogs.size > 0
        ? resolveLoadedDir(catalogs, pluginIdStr, rootDir)
        : rootDir;
    const explicit = new Set<string>();
    for (const [skill, skillFile] of skillPaths(effectiveDir).entries()) {
      if (wanted !== null && !wanted.has(skill)) {
        continue;
      }
      const meta = parseFrontmatter(readUtf8Strict(skillFile));
      if (meta["disable-model-invocation"] === true) {
        explicit.add(skill);
      }
    }
    const allSkills = skillPaths(loaded);
    const implicit = new Set<string>();
    for (const s of pSkills) {
      if (allSkills.has(s) && !explicit.has(s)) {
        implicit.add(s);
      }
    }
    return { ok: true, explicit, implicit };
  } catch (error) {
    return {
      ok: false,
      missingCache: false,
      message: withStep(
        `skills unreadable in ${roots.tokens(folder)}: ${errorMessage(error)}`,
        stepForFolder(
          folder,
          catalogs.get(splitPluginId(pluginIdStr)[1])?.directory ?? folder,
          error,
        ),
      ),
    };
  }
}

function readFileBytesSafe(filePath: string):
  | { readonly ok: true; readonly bytes: Uint8Array | null }
  | {
      readonly ok: false;
      readonly error: unknown;
    } {
  try {
    if (!fs.existsSync(filePath) || !fs.statSync(filePath).isFile()) {
      return { ok: true, bytes: null };
    }
    const buf = fs.readFileSync(filePath);
    return {
      ok: true,
      bytes: new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength),
    };
  } catch (error) {
    return { ok: false, error };
  }
}

export const observeClaude = Effect.fn("observeClaude")(function* (
  roots: DeviceRoots,
  cli: ReadonlyArray<string>,
  request: ObserveRequest,
  treeOptions?: TreeHashOptions,
) {
  const seen = new Observer(HOST, roots);

  const readJsonWithUnread = (
    filePath: string,
    surfaces: ReadonlyArray<Surface>,
  ): Record<string, unknown> => {
    const rawRes = readFileBytesSafe(filePath);
    if (!rawRes.ok) {
      seen.unread(filePath, rawRes.error, surfaces);
      return {};
    }
    if (rawRes.bytes === null) {
      if (isOutOfReach(filePath)) {
        seen.unread(filePath, OUT_OF_REACH, surfaces);
      }
      return {};
    }
    try {
      const parsed = parseJson(decodeJsonBytes(rawRes.bytes));
      if (!isPlainRecord(parsed)) {
        seen.unread(
          filePath,
          new UnreadError({ message: "JSON root is not an object" }),
          surfaces,
        );
        return {};
      }
      return parsed;
    } catch (error) {
      seen.unread(
        filePath,
        new UnreadError({ message: errorMessage(error) }),
        surfaces,
      );
      return {};
    }
  };

  const homeEnv: Record<string, string | undefined> = {
    ...process.env,
    CLAUDE_CONFIG_DIR: roots.claudeHome,
  };

  const version = yield* runCliOutput([...cli, "--version"], {
    env: homeEnv,
  }).pipe(
    Effect.map((out) => out.trim()),
    Effect.orElseSucceed(() => "unknown"),
  );

  let rawInventory: ReadonlyArray<ClaudePluginRecord> | null = null;
  let availableIds: Array<string> = [];
  yield* runCliOutput([...cli, "plugin", "list", "--available", "--json"], {
    env: homeEnv,
  }).pipe(
    Effect.tap((stdout) =>
      Effect.try({
        try: () => {
          const parsed: unknown = decodeJson(stdout);
          if (
            !isPlainRecord(parsed) ||
            !Array.isArray(parsed["installed"]) ||
            !Array.isArray(parsed["available"])
          ) {
            throw new TypeError("unexpected plugin list shape");
          }
          rawInventory = parsed["installed"].map(parseClaudePlugin);
          availableIds = parsed["available"].map((item) => {
            if (!isPlainRecord(item) || typeof item["pluginId"] !== "string") {
              throw new TypeError("available entry missing pluginId");
            }
            return item["pluginId"];
          });
        },
        catch: (error) => new UnreadError({ message: errorMessage(error) }),
      }),
    ),
    Effect.catch((error) =>
      Effect.sync(() => {
        seen.unread("claude plugin list --available --json", error, [
          "plugin",
          "tree",
          "skill",
        ]);
        rawInventory = null;
        availableIds = [];
      }),
    ),
  );

  const listed = rawInventory !== null;
  const installed: ReadonlyArray<ClaudePluginRecord> = rawInventory ?? [];
  const recordsPath = path.join(
    roots.claudeHome,
    "plugins",
    "installed_plugins.json",
  );
  const recordsObj = readJsonWithUnread(recordsPath, ["plugin"]);
  const records = isPlainRecord(recordsObj["plugins"])
    ? recordsObj["plugins"]
    : {};
  const settings = readJsonWithUnread(
    path.join(roots.claudeHome, "settings.json"),
    ["marketplace", "skill"],
  );
  const marketplacesPath = path.join(
    roots.claudeHome,
    "plugins",
    "known_marketplaces.json",
  );
  const marketplaces = readJsonWithUnread(marketplacesPath, ["marketplace"]);

  const skillsDir = path.join(roots.claudeHome, "skills");
  yield* observeLoose(
    seen,
    skillsDir,
    (_childPath, name) => !name.startsWith(".") && name !== "synced",
    treeOptions,
  );
  const inventory = installed.filter((plugin) => {
    const [name, marketplace] = splitPluginId(plugin.id);
    if (
      marketplace !== "skills-dir" ||
      plugin.scope !== "user" ||
      Object.hasOwn(records, plugin.id)
    ) {
      return true;
    }
    const key = seen.key("loose_skill", `${roots.tokens(skillsDir)}/${name}`);
    const folder = seen.details.get(factKeyId(key));
    return (
      folder?._tag !== "FolderDetail" || folder.path !== plugin.installPath
    );
  });

  const bundled = inventory.filter((p) => p.id.endsWith("@builtin"));
  if (bundled.length > 0) {
    seen.note(
      "unmodeled",
      "builtin plugins",
      `${String(bundled.length)} plugins bundled with Claude Code`,
    );
  }
  const bundledSet = new Set(bundled);
  let user = inventory.filter((p) => p.scope === "user" && !bundledSet.has(p));
  const scoped = inventory.length - user.length - bundled.length;
  if (scoped > 0) {
    seen.note(
      "device-local",
      "project installs",
      `${String(scoped)} project-scoped installs`,
    );
  }
  const offered = new Set<string>([
    ...inventory.map((p) => p.id),
    ...availableIds,
  ]);

  const pinOf = (plugin: ClaudePluginRecord): Pin | null => {
    const [, mp] = splitPluginId(plugin.id);
    if (CLAUDE_CATALOGS.has(mp)) {
      return Pin.Unpinned();
    }
    if (mp === ENGINE_MP || mp === ALIGNED_MARKETPLACE) {
      return Pin.Released({ version: plugin.version });
    }
    const list = records[plugin.id];
    if (Array.isArray(list)) {
      const userRec = list.find(
        (r): r is Record<string, unknown> =>
          isPlainRecord(r) && r["scope"] === "user",
      );
      const commit = parseCommit(userRec?.["gitCommitSha"]);
      if (commit !== undefined) {
        return Pin.Pinned({ commit });
      }
    }
    return null;
  };

  const engineOutputs = new Map<string, string>([
    [ENGINE_MP, path.join(roots.engine, "claude")],
    [
      ALIGNED_MARKETPLACE,
      path.join(roots.claudeHome, "marketplaces", ALIGNED_MARKETPLACE),
    ],
  ]);

  const catalogs = new Map<
    string,
    { readonly directory: string; readonly catalog: Record<string, unknown> }
  >();
  const extraMpsVal = settings["extraKnownMarketplaces"];
  const extraMps = isPlainRecord(extraMpsVal) ? extraMpsVal : {};
  seen.names("marketplace", [
    ...Object.keys(extraMps),
    ...Object.keys(marketplaces),
  ]);

  for (const [name, rawEntry] of Object.entries(extraMps)) {
    if (!isPlainRecord(rawEntry)) {
      continue;
    }
    const sourceVal = rawEntry["source"];
    const source = isPlainRecord(sourceVal) ? sourceVal : {};
    const kind = getStringProp(source, "source") ?? "";
    if (kind === "git" || kind === "github") {
      const regEntry = marketplaces[name];
      const nativeRes = yield* inspectNativeMarketplace(
        roots,
        name,
        rawEntry,
        isPlainRecord(regEntry) ? regEntry : undefined,
      ).pipe(
        Effect.match({
          onSuccess: (info) => ({ ok: true as const, info }),
          onFailure: (error) => ({ ok: false as const, error }),
        }),
      );
      if (!nativeRes.ok) {
        seen.unread(marketplacesPath, nativeRes.error, ["marketplace"], [name]);
        continue;
      }
      const rawUrl =
        kind === "git"
          ? (getStringProp(source, "url") ?? "")
          : (getStringProp(source, "repo") ?? "");
      const url = cloneUrl(rawUrl);
      const sparseVal = source["sparsePaths"];
      const sparse = Array.isArray(sparseVal)
        ? sparseVal.filter((s): s is string => typeof s === "string")
        : [];
      seen.add(
        "marketplace",
        name,
        FactValue.GitMarketplace({
          url,
          commit:
            nativeRes.info !== null && nativeRes.info.pinned
              ? nativeRes.info.commit
              : null,
        }),
        null,
        Detail.MarketplaceDetail({ sparse }),
      );
    } else if (kind === "directory") {
      const directory = getStringProp(source, "path") ?? "";
      const manifestPath = path.join(
        directory,
        ".claude-plugin",
        "marketplace.json",
      );
      const { catalog, unread } = readCatalog(manifestPath);
      const matches = catalog["name"] === name;
      if (matches) {
        catalogs.set(name, { directory, catalog });
      }
      if (matches && engineOutputs.has(name)) {
        const catalogued = readEngineMarketplace(catalog);
        if (catalogued === undefined) {
          catalogs.delete(name);
          seen.unread(
            manifestPath,
            "a catalog entry is not a table with a name of its own",
            ["marketplace"],
            [name],
          );
        } else {
          seen.add("marketplace", name, catalogued);
        }
        continue;
      }
      if (matches) {
        const checkoutRes = yield* inspectCheckout(directory).pipe(
          Effect.match({
            onSuccess: (info) => ({ ok: true as const, info }),
            onFailure: (error) => ({ ok: false as const, error }),
          }),
        );
        if (!checkoutRes.ok) {
          seen.unread(directory, checkoutRes.error, ["marketplace"], [name]);
          continue;
        }
        if (checkoutRes.info !== null) {
          if (checkoutRes.info.clean) {
            seen.add(
              "marketplace",
              name,
              FactValue.CheckoutMarketplace({
                url: checkoutRes.info.url,
                commit: checkoutRes.info.head,
              }),
            );
          } else {
            seen.unread(
              directory,
              "marketplace checkout has local changes",
              ["marketplace"],
              [name],
            );
          }
          continue;
        }
      }
      seen.note(
        "unmodeled",
        `extraKnownMarketplaces.${name}`,
        unread === undefined
          ? "directory source"
          : `directory source, whose .claude-plugin/marketplace.json can't be read: ${unread}`,
      );
    } else {
      seen.note(
        "unmodeled",
        `extraKnownMarketplaces.${name}`,
        `${kind} source`,
      );
    }
  }

  const enabledPlugins = isPlainRecord(settings["enabledPlugins"])
    ? settings["enabledPlugins"]
    : {};
  seen.names("plugin", [
    ...Object.keys(enabledPlugins),
    ...user.map(({ id }) => id),
  ]);
  // Claude Code still lists a plugin whose folder in its cache is gone, and copies it again when it is installed again. A
  // sync builds the folder of the engine's own marketplace again, and no other one.
  const cache = path.join(roots.claudeHome, "plugins", "cache");
  const gone = user.filter(({ id, installPath }) => {
    const source =
      splitPluginId(id)[1] === ENGINE_MP ? localSource(catalogs, id) : null;
    return (
      (isRelativeTo(installPath, cache) && isGone(installPath)) ||
      (source !== null && isGone(source))
    );
  });
  user = user.filter((plugin) => !gone.includes(plugin));
  if (gone.length > 0) {
    seen.note(
      "residue",
      "installed_plugins.json",
      `${String(gone.length)} installs whose folder is gone: ${gone.map(({ id }) => id).join(", ")}`,
    );
  }
  const aligned = new Map<string, ClaudePluginRecord>();
  const alignedCat = catalogs.get(ALIGNED_MARKETPLACE);
  if (alignedCat !== undefined) {
    const rawPlugins = Array.isArray(alignedCat.catalog["plugins"])
      ? alignedCat.catalog["plugins"]
      : [];
    const catalogIds = new Set<string>();
    for (const rawEntry of rawPlugins) {
      if (!isPlainRecord(rawEntry) || typeof rawEntry["name"] !== "string") {
        continue;
      }
      const identity = `${rawEntry["name"]}@${ALIGNED_MARKETPLACE}`;
      catalogIds.add(identity);
      const source = rawEntry["source"];
      const build =
        typeof source === "string"
          ? path.resolve(alignedCat.directory, source)
          : null;
      if (build !== null && isGone(build)) continue;
      const isOwn = build !== null && isRelativeTo(build, alignedCat.directory);
      const entryRes = readAlignedEntrySafe(
        catalogs,
        alignedCat.directory,
        rawEntry["name"],
        rawEntry["source"],
        enabledPlugins,
      );
      if (!entryRes.ok) {
        seen.unread(
          isOwn
            ? build
            : path.join(
                alignedCat.directory,
                ".claude-plugin",
                "marketplace.json",
              ),
          isOwn
            ? withStep(
                errorMessage(entryRes.error),
                stepForFolder(build, alignedCat.directory, entryRes.error),
              )
            : entryRes.error,
          ["plugin", "tree", "skill"],
          [identity],
        );
      } else {
        aligned.set(identity, entryRes.record);
      }
    }
    user = [...user.filter((p) => !catalogIds.has(p.id)), ...aligned.values()];
    for (const id of catalogIds) {
      offered.add(id);
    }
  }

  const pinless: Array<string> = [];
  for (const plugin of user) {
    const pin = pinOf(plugin);
    if (pin === null) {
      pinless.push(plugin.id);
      continue;
    }
    const detail = Detail.InstallDetail({
      version: plugin.version,
      root: plugin.installPath,
      release: null,
      url: null,
      path: null,
      hooks: 0,
      loaded: aligned.has(plugin.id) ? plugin.installPath : null,
    });
    seen.add(
      "plugin",
      plugin.id,
      FactValue.PluginValue({
        enabled: plugin.enabled,
        pin,
        fileOn: false,
        keptCurrent: false,
      }),
      null,
      detail,
    );
  }
  if (pinless.length > 0) {
    seen.unread(
      recordsPath,
      "no commit is recorded for these installs",
      ["plugin"],
      pinless,
    );
  }
  if (listed) {
    const knownIds = new Set<string>([
      ...inventory.map((p) => p.id),
      ...aligned.keys(),
    ]);
    const orphans = Object.keys(enabledPlugins)
      .filter((id) => !knownIds.has(id))
      .sort(compareCodeUnits);
    if (orphans.length > 0) {
      seen.note(
        "residue",
        "enabledPlugins",
        `${String(orphans.length)} entries for plugins that are not installed`,
      );
    }
  }

  const enabledByName = new Map<string, Array<string>>();
  for (const plugin of user) {
    if (plugin.enabled) {
      const [pName] = splitPluginId(plugin.id);
      const list = enabledByName.get(pName) ?? [];
      list.push(plugin.id);
      enabledByName.set(pName, list);
    }
  }

  const skillOverrides = isPlainRecord(settings["skillOverrides"])
    ? settings["skillOverrides"]
    : {};
  for (const [subject, value] of Object.entries(skillOverrides)) {
    if (value !== "on" && value !== "off" && value !== "user-invocable-only") {
      seen.note(
        "unmodeled",
        `skillOverrides.${subject}`,
        JSON.stringify(value, (_key, item: unknown) =>
          typeof item === "bigint" ? JSON.rawJSON(item.toString()) : item,
        ),
      );
      continue;
    }
    const mode: SkillMode =
      value === "user-invocable-only" ? "explicit" : value;
    const colonIdx = subject.indexOf(":");
    const pluginName = colonIdx === -1 ? subject : subject.slice(0, colonIdx);
    const skillName = colonIdx === -1 ? "" : subject.slice(colonIdx + 1);
    const owners = enabledByName.get(pluginName) ?? [];
    if (skillName === "") {
      seen.add("skill", subject, FactValue.SkillMode({ mode }));
    } else if (owners.length === 1 && owners[0] !== undefined) {
      const ownerId = owners[0];
      seen.add(
        "skill",
        `${ownerId}:${skillName}`,
        FactValue.SkillMode({ mode }),
        seen.key("plugin", ownerId),
      );
    } else if (pluginName === ANTHROPIC_SKILLS) {
      seen.add("skill", subject, FactValue.SkillMode({ mode }));
    } else {
      seen.note(
        "residue",
        `skillOverrides.${subject}`,
        "no single enabled install of that plugin",
      );
    }
  }

  const localSettings = path.join(
    roots.claudeHome,
    ".claude",
    "settings.local.json",
  );
  if (fs.existsSync(localSettings) && fs.statSync(localSettings).isFile()) {
    seen.note(
      "device-local",
      "settings.local.json",
      "skill overrides scoped to the project at {claude_home}",
    );
  }

  const namedSkills = new Map<string, Set<string>>();
  for (const subject of request.skills) {
    const colonIdx = subject.indexOf(":");
    if (colonIdx !== -1 && colonIdx + 1 < subject.length) {
      const pId = subject.slice(0, colonIdx);
      const sName = subject.slice(colonIdx + 1);
      if (pId.includes("@")) {
        const set = namedSkills.get(pId) ?? new Set<string>();
        set.add(sName);
        namedSkills.set(pId, set);
      }
    }
  }

  for (const plugin of user) {
    const rootDir = plugin.installPath;
    const [, mp] = splitPluginId(plugin.id);
    const follows = seen.key("plugin", plugin.id);
    const existingDetail = seen.details.get(factKeyId(follows));
    const loaded = resolveLoadedDirSafe(catalogs, plugin.id, rootDir);
    if (
      existingDetail !== undefined &&
      Detail.$is("InstallDetail")(existingDetail) &&
      loaded !== rootDir
    ) {
      seen.details.set(
        factKeyId(follows),
        Detail.InstallDetail({ ...existingDetail, loaded }),
      );
    }
    if (mp === ALIGNED_MARKETPLACE && plugin.enabled) {
      const alignmentPath = path.join(
        loaded,
        ".claude-plugin",
        "codex-alignment.json",
      );
      const alignRes = readAlignmentExcludedSafe(alignmentPath);
      if (!alignRes.ok) {
        seen.unread(alignmentPath, alignRes.error, ["skill"], [plugin.id]);
      } else {
        for (const name of alignRes.excluded) {
          const colon = name.indexOf(":");
          const bare = colon === -1 ? name : name.slice(colon + 1);
          seen.add(
            "skill",
            `${plugin.id}:${portableSkillName(bare)}`,
            FactValue.SkillMode({ mode: "off" }),
            follows,
          );
        }
      }
    }

    const partial =
      CLAUDE_CATALOGS.has(mp) || !(plugin.enabled || request.everything);
    const pSkills = namedSkills.get(plugin.id) ?? new Set<string>();
    const wanted = partial ? pSkills : null;
    if (partial && wanted !== null && wanted.size === 0) {
      continue;
    }
    const skillsRes = readClaudeSkillsSafe(
      roots,
      rootDir,
      loaded,
      wanted,
      pSkills,
      catalogs,
      plugin.id,
    );
    if (!skillsRes.ok) {
      const missingTree = skillsRes.missingCache
        ? seen.key("tree", plugin.id)
        : null;
      seen.unread(
        rootDir,
        skillsRes.message,
        ["skill"],
        [plugin.id],
        missingTree,
      );
      continue;
    }
    for (const skill of skillsRes.explicit) {
      const key = seen.key("skill", `${plugin.id}:${skill}`);
      if (!seen.facts.has(factKeyId(key))) {
        seen.add(
          "skill",
          key.subject,
          FactValue.SkillMode({ mode: "explicit" }),
          follows,
        );
      }
    }
    if (!CLAUDE_CATALOGS.has(mp)) {
      for (const skill of skillsRes.implicit) {
        const key = seen.key("skill", `${plugin.id}:${skill}`);
        if (!seen.facts.has(factKeyId(key))) {
          seen.add(
            "skill",
            key.subject,
            FactValue.SkillMode({ mode: "on" }),
            follows,
          );
        }
      }
    }
  }

  const rulesPath = path.join(roots.claudeHome, "CLAUDE.md");
  const rulesRes = readFileBytesSafe(rulesPath);
  if (!rulesRes.ok) {
    seen.unread(rulesPath, rulesRes.error, ["rules"]);
  } else if (rulesRes.bytes !== null) {
    seen.add(
      "rules",
      "CLAUDE.md",
      FactValue.FileValue({ digest: bytesDigest(rulesRes.bytes) }),
    );
  }

  const installedPaths = new Map<string, string>();
  const enabledTrees = new Map<string, string>();
  for (const plugin of user) {
    installedPaths.set(plugin.id, plugin.installPath);
    const [, mp] = splitPluginId(plugin.id);
    if (plugin.enabled && !CLAUDE_CATALOGS.has(mp)) {
      enabledTrees.set(plugin.id, plugin.installPath);
    }
  }
  const trees = new Map<string, string>();
  for (const id of request.trees) {
    const p = installedPaths.get(id);
    if (p !== undefined) {
      trees.set(id, p);
    }
  }
  if (request.everything) {
    for (const [id, p] of enabledTrees.entries()) {
      trees.set(id, p);
    }
  }
  yield* observeTrees(seen, trees, treeOptions);
  return seen.finish(version, offered);
});
