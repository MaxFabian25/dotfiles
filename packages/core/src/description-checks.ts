import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { decodeJson } from "@dotfiles/platform";
import { Result, Schema } from "effect";
import { jsonText } from "@dotfiles/platform/json";
import {
  ALL_HOSTS,
  ANTHROPIC_SKILLS,
  CATALOGS,
  GIT_BASE_ARGS,
  PRIMARY_RUNTIME,
  compareCodeUnits,
  errorCode,
  errorMessage,
  isRelativeTo,
} from "./host-state.ts";
import type { Host } from "./host-state.ts";
import { RUNTIME_DEVICES } from "./runtime-pin.ts";
import {
  EntrySource,
  Install,
  Recipe,
  entryPath,
  installVia,
  pluginId,
  isInstallManaged,
  packagePlacement,
  recipeSkills,
  repoMarketplace,
  rootOf,
} from "./description.ts";
import type {
  Package,
  Roots,
  Setup,
  SkillRoot,
  TextReplace,
  Visibility,
} from "./description.ts";

const STRIPPED_GIT_VARS = new Set([
  "GIT_DIR",
  "GIT_WORK_TREE",
  "GIT_COMMON_DIR",
  "GIT_CEILING_DIRECTORIES",
  "GIT_CONFIG_PARAMETERS",
  "GIT_CONFIG_COUNT",
]);

const SKILL_ROOTS_BY_HOST: Readonly<Record<Host, ReadonlyArray<SkillRoot>>> = {
  codex: ["codex", "agents"],
  claude: ["claude"],
};

function resolveThroughSymlinks(targetPath: string): string {
  const resolved = path.resolve(targetPath);
  const trailing: Array<string> = [];
  let cursor = resolved;
  while (true) {
    if (fs.existsSync(cursor)) {
      const real = fs.realpathSync.native(cursor);
      return trailing.length === 0 ? real : path.join(real, ...trailing);
    }
    const parent = path.dirname(cursor);
    if (parent === cursor) {
      return resolved;
    }
    trailing.unshift(path.basename(cursor));
    cursor = parent;
  }
}

function discoverWorktree(targetPath: string): string | null {
  const resolved = path.resolve(targetPath);
  let existing: string | undefined;
  let cursor = resolved;
  while (true) {
    if (fs.existsSync(cursor)) {
      const stat = fs.statSync(cursor);
      if (!stat.isDirectory()) {
        throw new Error(`${cursor} is not a directory`);
      }
      existing = fs.realpathSync.native(cursor);
      break;
    }
    const parent = path.dirname(cursor);
    if (parent === cursor) {
      break;
    }
    cursor = parent;
  }
  if (existing === undefined) {
    throw new Error(`${targetPath} has no existing ancestor`);
  }

  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (v !== undefined && !STRIPPED_GIT_VARS.has(k)) {
      env[k] = v;
    }
  }
  env["LC_ALL"] = "C";
  env["LANGUAGE"] = "C";
  env["GIT_DISCOVERY_ACROSS_FILESYSTEM"] = "1";

  const proc = Bun.spawnSync(
    [...GIT_BASE_ARGS, "-C", existing, "rev-parse", "--show-toplevel"],
    { stdout: "pipe", stderr: "pipe", env, timeout: 30_000 },
  );
  if (proc.signalCode !== null && proc.signalCode !== undefined) {
    throw new Error(`git timed out or exited by signal ${proc.signalCode}`);
  }
  const stdoutText = new TextDecoder("utf-8").decode(proc.stdout);
  const stderrText = new TextDecoder("utf-8").decode(proc.stderr);

  if (proc.exitCode === 0) {
    if (!stdoutText.endsWith("\n")) {
      throw new Error(
        `git returned an invalid worktree path: ${jsonText(stdoutText)}`,
      );
    }
    const top = stdoutText.replace(/\r?\n$/u, "");
    if (top.length === 0 || top.includes("\0") || !path.isAbsolute(top)) {
      throw new Error(
        `git returned an invalid worktree path: ${jsonText(stdoutText)}`,
      );
    }
    const tree = fs.realpathSync.native(top);
    if (!fs.statSync(tree).isDirectory() || !isRelativeTo(existing, tree)) {
      throw new Error(
        `git returned an invalid worktree path: ${jsonText(stdoutText)}`,
      );
    }
    return tree;
  }

  const normalizedStderr = stderrText.replaceAll("\r\n", "\n");
  const notRepo =
    "fatal: not a git repository (or any of the parent directories): .git\n";
  if (
    proc.exitCode === 128 &&
    stdoutText === "" &&
    normalizedStderr === notRepo
  ) {
    let ancestor = existing;
    while (true) {
      const marker = path.join(ancestor, ".git");
      try {
        fs.lstatSync(marker);
        throw new Error(
          `git exited 128: ${normalizedStderr.trim()}; found Git metadata at ${marker}`,
        );
      } catch (error) {
        if (errorCode(error) !== "ENOENT") {
          throw error;
        }
      }
      const parent = path.dirname(ancestor);
      if (parent === ancestor) {
        break;
      }
      ancestor = parent;
    }
    return null;
  }

  const detail = `git exited ${String(proc.exitCode)}: ${stderrText.trim() || "no diagnostic"}`;
  throw new Error(
    stdoutText ? `${detail}; stdout=${jsonText(stdoutText)}` : detail,
  );
}

export function checkPlacement(roots: Roots): ReadonlyArray<string> {
  if (roots.privateRoot === null) {
    return [];
  }
  let publicPath: string;
  let privatePath: string;
  let publicTree: string | null;
  let privateTree: string | null;
  try {
    publicPath = resolveThroughSymlinks(roots.publicRoot);
    privatePath = resolveThroughSymlinks(roots.privateRoot);
    publicTree = discoverWorktree(roots.publicRoot);
  } catch (error) {
    return [
      `${roots.publicRoot}:: cannot discover Git worktree: ${errorMessage(error)}`,
    ];
  }
  try {
    privateTree = discoverWorktree(roots.privateRoot);
  } catch (error) {
    return [
      `${roots.privateRoot}:: cannot discover Git worktree: ${errorMessage(error)}`,
    ];
  }
  const publicBoundary = publicTree ?? publicPath;
  const privateBoundary = privateTree ?? privatePath;
  if (
    isRelativeTo(privatePath, publicBoundary) ||
    isRelativeTo(publicPath, privateBoundary)
  ) {
    return [
      `${roots.privateRoot}:: the private root may not sit inside the public root's worktree, or the reverse`,
    ];
  }
  return [];
}

export function checkPrivacy(setup: Setup, errors: Array<string>): void {
  const root = setup.roots.publicRoot;
  const allowed = setup.publicRepositories;

  const checkRepository = (filePath: string, key: string, url: string) => {
    if (url !== "" && !allowed.has(url)) {
      errors.push(
        `${filePath}:${key}: ${url} is not on public_repositories in setup.toml`,
      );
    }
  };

  for (const [name, pkg] of Object.entries(setup.packages)) {
    const filePath = entryPath(root, "packages", name);
    const source = pkg.source;
    if (source === null) {
      errors.push(
        `${filePath}:source: catalog and account toggles are private`,
      );
    } else if (
      EntrySource.$is("RepoSource")(source) &&
      Object.keys(source.imports).length > 0
    ) {
      errors.push(`${filePath}:source.imports: source snapshots are private`);
    } else if (EntrySource.$is("BuildSource")(source)) {
      Recipe.$match(source.recipe, {
        CourseRecipe: () => {
          errors.push(`${filePath}:source.build: courses are private`);
        },
        SnapshotRecipe: () => {
          errors.push(`${filePath}:source.build: snapshots are private`);
        },
        GenericRecipe: (r) => {
          checkRepository(filePath, "source.repository", r.repository);
        },
        PublicEmilRecipe: (r) => {
          checkRepository(filePath, "source.repository", r.repository);
        },
      });
    }
    if (pkg.codex?.adaptation !== null && pkg.codex?.adaptation !== undefined) {
      checkRepository(
        filePath,
        "codex.adaptation.repository",
        pkg.codex.adaptation.repository,
      );
    }
  }

  for (const [name, repo] of Object.entries(setup.repos)) {
    checkRepository(entryPath(root, "repos", name), "url", repo.url);
  }
  for (const [name, loose] of Object.entries(setup.loose)) {
    if (EntrySource.$is("SnapshotSource")(loose.source)) {
      errors.push(
        `${entryPath(root, "skills", name)}:source.snapshot: personal snapshots are private`,
      );
    }
  }
  for (const host of Object.keys(setup.hostSkills)) {
    errors.push(
      `${path.join(root, "hosts", `${host}.toml`)}:: host toggles are private`,
    );
  }
  if (setup.rules !== null) {
    errors.push(
      `${path.join(root, "rules", "AGENTS.md")}:: shared rules are private`,
    );
  }
  for (const device of Object.keys(setup.expectedUnmanaged)) {
    errors.push(
      `${path.join(root, "devices", `${device}.toml`)}:: device lists are private`,
    );
  }
}

export function checkReferences(
  setup: Setup,
  visibility: Visibility,
  errors: Array<string>,
): void {
  const root = rootOf(setup.roots, visibility);
  if (root === null) {
    return;
  }
  const repos = setup.repos;
  for (const [name, pkg] of Object.entries(setup.packages)) {
    if (pkg.visibility !== visibility) {
      continue;
    }
    const filePath = entryPath(root, "packages", name);
    const source = pkg.source;
    if (
      source !== null &&
      EntrySource.$is("RepoSource")(source) &&
      !(source.repo in repos)
    ) {
      errors.push(`${filePath}:source.repo: unknown repo ${source.repo}`);
    }
    for (const host of ALL_HOSTS) {
      const placement = packagePlacement(pkg, host);
      const installs = placement?.installs ?? [];
      for (let index = 0; index < installs.length; index += 1) {
        const install = installs[index];
        if (
          install === undefined ||
          !Install.$is("MarketplaceInstall")(install)
        ) {
          continue;
        }
        const key = `${host}.install[${String(index)}].via`;
        if (source !== null && EntrySource.$is("RepoSource")(source)) {
          const repo = repos[source.repo];
          const marketplace =
            repo !== undefined ? repoMarketplace(repo, host) : null;
          if (
            repo !== undefined &&
            (install.enabled || !CATALOGS[host].has(install.marketplace)) &&
            (marketplace === null || marketplace.name !== install.marketplace)
          ) {
            errors.push(
              `${filePath}:${key}: repo ${source.repo} does not register ${install.marketplace} in ${host}`,
            );
          }
        } else if (
          source === null &&
          !CATALOGS[host].has(install.marketplace)
        ) {
          errors.push(
            `${filePath}:${key}: unknown marketplace ${install.marketplace}; without a source it must be a ${host} catalog`,
          );
        } else if (
          source === null &&
          install.marketplace === PRIMARY_RUNTIME &&
          install.enabled
        ) {
          for (const { target, version, plugins } of setup.runtime ?? []) {
            const { platform } = RUNTIME_DEVICES[target];
            if (
              (pkg.platforms.size === 0 || pkg.platforms.has(platform)) &&
              !plugins.includes(name)
            ) {
              errors.push(
                `${filePath}:${key}: the pinned ${platform} runtime ${version} offers no ${name}; set platforms to keep it off ${platform}, or pin a runtime that has it`,
              );
            }
          }
        } else if (
          source !== null &&
          (EntrySource.$is("BuildSource")(source) ||
            EntrySource.$is("LocalSource")(source)) &&
          install.enabled
        ) {
          errors.push(
            `${filePath}:${key}: a build installs through the engine, not ${install.marketplace}`,
          );
        }
      }
    }
  }
}

function isSafeRepoRelativePath(value: string): boolean {
  if (
    value === "" ||
    value.startsWith("/") ||
    value.includes("\\") ||
    value.includes(":")
  ) {
    return false;
  }
  const parts = value.split("/");
  return !parts.includes("..");
}

function toggleOwner(
  setup: Setup,
  host: Host,
  key: string,
): string | undefined {
  if (
    key.includes(":") &&
    !(host === "claude" && key.startsWith(`${ANTHROPIC_SKILLS}:`))
  ) {
    return "a plugin skill belongs to its package";
  }
  for (const [name, skill] of Object.entries(setup.loose)) {
    const placed = SKILL_ROOTS_BY_HOST[host].filter(
      (root) => skill.place[root] !== undefined,
    );
    if (placed.length > 0) {
      const ownedKeys = new Set<string>([
        name,
        ...placed.map((root) => `{${root}_home}/skills/${name}/SKILL.md`),
      ]);
      if (ownedKeys.has(key)) {
        return `owned by the loose skill ${name}`;
      }
    }
  }
  return undefined;
}

function checkClaudeOff(
  pkg: Package,
  filePath: string,
  errors: Array<string>,
): void {
  const off = Object.entries(pkg.modes)
    .filter(([, mode]) => mode === "off")
    .map(([skill]) => skill)
    .sort(compareCodeUnits);
  const hasManagedEngine =
    pkg.claude?.installs.some(
      (install) =>
        Install.$is("EngineInstall")(install) && isInstallManaged(install),
    ) ?? false;
  if (off.length > 0 && hasManagedEngine) {
    errors.push(
      `${filePath}:skills.off: ${off.join(", ")} stay offered in Claude Code, which ignores skillOverrides for a personal-collections install; remove them from source.select and raise source.packaging`,
    );
  }
}

function checkClaudeModes(
  pkg: Package,
  filePath: string,
  selected: ReadonlyArray<string>,
  errors: Array<string>,
): void {
  const claude = pkg.claude;
  if (claude === null || Object.keys(claude.modes).length === 0) {
    return;
  }
  if (!claude.installs.some(Install.$is("AlignedInstall"))) {
    errors.push(
      `${filePath}:claude.skills: a Claude mode needs an aligned Claude install`,
    );
  }
  const recipe =
    pkg.source !== null && EntrySource.$is("BuildSource")(pkg.source)
      ? pkg.source.recipe
      : undefined;
  const every =
    recipe !== undefined &&
    Recipe.$is("GenericRecipe")(recipe) &&
    recipe.select.length === 0;
  const selectedSet = new Set(selected);
  for (const skill of Object.keys(claude.modes).sort(compareCodeUnits)) {
    const mode = claude.modes[skill];
    if (mode === undefined) {
      continue;
    }
    const key = `${filePath}:claude.skills.${mode}`;
    const pkgMode = pkg.modes[skill];
    if (recipe === undefined || !(every || selectedSet.has(skill))) {
      errors.push(`${key}: ${skill} is not a selected skill`);
    } else if (
      pkgMode !== "off" &&
      !(pkgMode === "explicit" && mode === "on")
    ) {
      errors.push(
        `${key}: ${skill} is ${pkgMode ?? "auto"} for the package; a Claude mode needs an off skill, or is on for an explicit one`,
      );
    }
  }
}

function sameReplaces(
  a: ReadonlyArray<{
    readonly path: string;
    readonly find: string;
    readonly replace: string;
  }>,
  b: ReadonlyArray<{
    readonly path: string;
    readonly find: string;
    readonly replace: string;
  }>,
): boolean {
  if (a.length !== b.length) {
    return false;
  }
  return a.every(
    (item, idx) =>
      item.path === b[idx]?.path &&
      item.find === b[idx]?.find &&
      item.replace === b[idx]?.replace,
  );
}

export function checkInvariants(setup: Setup, errors: Array<string>): void {
  const roots = setup.roots;
  // A sync would install it and take it off again in turn.
  const installed = new Set<string>();
  for (const host of ALL_HOSTS) {
    for (const [name, pkg] of Object.entries(setup.packages)) {
      for (const install of packagePlacement(pkg, host)?.installs ?? []) {
        installed.add(`${host}\0plugin\0${pluginId(name, install, host)}`);
        installed.add(`${host}\0marketplace\0${installVia(install, host)}`);
      }
    }
    for (const repo of Object.values(setup.repos)) {
      const marketplace = repoMarketplace(repo, host);
      if (marketplace !== null) {
        installed.add(`${host}\0marketplace\0${marketplace.name}`);
      }
    }
  }
  for (const { host, surface, subject } of setup.retired ?? []) {
    if (installed.has(`${host}\0${surface}\0${subject}`)) {
      errors.push(
        `retired.toml:${host}.${surface}: ${subject} is retired, and the description still installs it`,
      );
    }
  }
  for (const entry of [
    ...Object.values(setup.packages),
    ...Object.values(setup.loose),
  ]) {
    if (entry.source !== null && EntrySource.$is("LocalSource")(entry.source)) {
      for (const rel of [
        entry.source.path,
        ...Object.values(entry.source.variants),
      ]) {
        if (!isSafeRepoRelativePath(rel)) {
          errors.push(
            `${entry.name}:source.local: expected a contained repository-relative path`,
          );
        }
      }
    }
  }

  for (const [name, pkg] of Object.entries(setup.packages)) {
    const root = rootOf(roots, pkg.visibility) ?? roots.publicRoot;
    const filePath = entryPath(root, "packages", name);
    if (
      pkg.source !== null &&
      EntrySource.$is("LocalSource")(pkg.source) &&
      Object.keys(pkg.source.variants).length > 0
    ) {
      errors.push(
        `${filePath}:source.variants: only loose skills have host variants`,
      );
    }
    if (
      pkg.source !== null &&
      EntrySource.$is("RepoSource")(pkg.source) &&
      Object.keys(pkg.source.imports).length > 0
    ) {
      for (const skill of Object.keys(pkg.source.imports)) {
        if (
          skill === "" ||
          skill === "." ||
          skill === ".." ||
          /[/\\:]/u.test(skill)
        ) {
          errors.push(
            `${filePath}:source.imports: expected a single skill directory name`,
          );
        }
      }
      for (const host of ALL_HOSTS) {
        const placement = packagePlacement(pkg, host);
        if (
          placement !== null &&
          placement.installs.some(
            (install) =>
              install.enabled &&
              !Install.$is("EngineInstall")(install) &&
              !Install.$is("AlignedInstall")(install),
          )
        ) {
          errors.push(
            `${filePath}:source.imports: composed packages install through an engine catalog`,
          );
        }
      }
    }

    for (const host of ALL_HOSTS) {
      const placement = packagePlacement(pkg, host);
      const installs = placement?.installs ?? [];
      const managedCount = installs.filter(isInstallManaged).length;
      if (managedCount > 1) {
        errors.push(
          `${filePath}:${host}.install: at most one enabled or kept-current install per host`,
        );
      }
      const vias = new Set(
        installs.map((install) => installVia(install, host)),
      );
      if (vias.size !== installs.length) {
        errors.push(
          `${filePath}:${host}.install: at most one install through each marketplace`,
        );
      }
      for (let index = 0; index < installs.length; index += 1) {
        const install = installs[index];
        if (install === undefined || placement === null) {
          continue;
        }
        const key = `${host}.install[${String(index)}]`;
        const managed = isInstallManaged(install);
        if (Install.$is("EngineInstall")(install) && pkg.source === null) {
          errors.push(`${filePath}:${key}: an engine install needs a source`);
        }
        if (
          host === "claude" &&
          Install.$is("EngineInstall")(install) &&
          managed &&
          pkg.toolNotes === "apply"
        ) {
          errors.push(
            `${filePath}:${key}: Claude Code runs this install from the catalog, where tool notes do not reach; give it an aligned Claude install`,
          );
        }
        if (
          host === "claude" &&
          managed &&
          placement.windowsReplace.length > 0 &&
          !Install.$is("MarketplaceInstall")(install)
        ) {
          errors.push(
            `${filePath}:${key}: Windows patches require a native marketplace install`,
          );
        }
        if (
          host === "claude" &&
          managed &&
          placement.replace.length > 0 &&
          (pkg.source === null || !Install.$is("MarketplaceInstall")(install))
        ) {
          errors.push(
            `${filePath}:${key}: claude.replace requires a source-backed native marketplace install`,
          );
        }
        if (
          host === "claude" &&
          managed &&
          pkg.codex !== null &&
          pkg.codex.replace.length > 0 &&
          !Install.$is("AlignedInstall")(install) &&
          !sameReplaces(placement.replace, pkg.codex.replace)
        ) {
          errors.push(
            `${filePath}:${key}: codex.replace reaches Claude only through an aligned install or matching native claude.replace`,
          );
        }
        if (
          Install.$is("AlignedInstall")(install) &&
          managed &&
          !(pkg.codex !== null && pkg.codex.installs.some(isInstallManaged))
        ) {
          errors.push(
            `${filePath}:${key}: an enabled or kept-current aligned copy needs an enabled or kept-current Codex install`,
          );
        }
        if (
          host === "codex" &&
          !install.enabled &&
          managed &&
          pkg.codex !== null &&
          (pkg.codex.roles !== null || pkg.codex.hooks === "trusted")
        ) {
          errors.push(
            `${filePath}:${key}.keep_current: a kept-current install gets no Codex roles or hook approval; enable it, or drop its roles and trusted hooks`,
          );
        }
      }
    }

    const selected =
      pkg.source !== null && EntrySource.$is("BuildSource")(pkg.source)
        ? recipeSkills(pkg.source.recipe)
        : [];
    if (
      selected.length > 0 &&
      pkg.source !== null &&
      EntrySource.$is("BuildSource")(pkg.source) &&
      !Recipe.$is("GenericRecipe")(pkg.source.recipe)
    ) {
      const selectedSet = new Set(selected);
      for (const skill of Object.keys(pkg.modes).sort(compareCodeUnits)) {
        if (!selectedSet.has(skill)) {
          errors.push(`${filePath}:skills: ${skill} is not a selected skill`);
        }
      }
    }
    checkClaudeModes(pkg, filePath, selected, errors);
    checkClaudeOff(pkg, filePath, errors);
  }

  for (const host of ALL_HOSTS) {
    const modes = setup.hostSkills[host];
    if (modes === undefined) {
      continue;
    }
    const base = roots.privateRoot ?? roots.publicRoot;
    const filePath = path.join(base, "hosts", `${host}.toml`);
    for (const key of Object.keys(modes).sort(compareCodeUnits)) {
      const owner = toggleOwner(setup, host, key);
      if (owner !== undefined) {
        errors.push(`${filePath}:skills.${key}: ${owner}`);
      }
    }
  }

  for (const [name, skill] of Object.entries(setup.loose)) {
    const root = rootOf(roots, skill.visibility) ?? roots.publicRoot;
    const filePath = entryPath(root, "skills", name);
    const placeKeys = Object.keys(skill.place).sort(compareCodeUnits);
    if (
      EntrySource.$is("LocalSource")(skill.source) &&
      Object.keys(skill.source.variants).length > 0
    ) {
      const variantKeys = Object.keys(skill.source.variants).sort(
        compareCodeUnits,
      );
      if (
        variantKeys.length !== placeKeys.length ||
        variantKeys.some((k, i) => k !== placeKeys[i])
      ) {
        errors.push(
          `${filePath}:source.variants: names a path for each placement, and only those`,
        );
      }
    }
    if (EntrySource.$is("SnapshotSource")(skill.source)) {
      const snapKeys = Object.keys(skill.source.snapshots).sort(
        compareCodeUnits,
      );
      if (
        snapKeys.length !== placeKeys.length ||
        snapKeys.some((k, i) => k !== placeKeys[i])
      ) {
        errors.push(
          `${filePath}:source.snapshot: names a snapshot for each place the skill goes, and only those`,
        );
      }
    }
    if (
      skill.codexEnableRow &&
      !SKILL_ROOTS_BY_HOST.codex.some((r) => skill.place[r] === true)
    ) {
      errors.push(
        `${filePath}:codex_enable_row: needs the skill placed on under codex or agents`,
      );
    }
  }

  const overlap = Object.keys(setup.packages)
    .filter((name) => name in setup.loose)
    .sort(compareCodeUnits);
  for (const name of overlap) {
    errors.push(
      `${name}:: a package and a loose skill share the name, and the lock keys both by name`,
    );
  }
}

export interface ReplacementIdentity {
  readonly key: string;
  readonly packageName: string;
  readonly host: Host;
  readonly kind: "replace" | "windows_replace";
  readonly path: string;
  readonly find: string;
  readonly replace: string;
}

export interface OverlayException {
  readonly reason: string;
}

const OverlayExceptionsFileSchema = Schema.Struct({
  schema: Schema.Literal(1),
  exceptions: Schema.Record(
    Schema.String,
    Schema.Struct({
      reason: Schema.String,
    }),
  ),
});

const decodeOverlayExceptionsFile = Schema.decodeUnknownResult(
  OverlayExceptionsFileSchema,
  { onExcessProperty: "error" },
);

export const REPLACEMENT_EXCEPTION_MESSAGE =
  "Prefer an additive note or a maintained upstream change.";

/** Stable key identifying a text replacement by package, host, kind, file path, and exact find/replace pair. */
export function replacementIdentityKey(
  packageName: string,
  host: Host,
  item: TextReplace,
): string {
  const kind = item.windowsOnly ? "windows_replace" : "replace";
  const digest = crypto
    .createHash("sha256")
    .update(jsonText([item.find, item.replace]))
    .digest("hex")
    .slice(0, 16);
  return `${packageName}:${host}:${kind}:${item.path}#${digest}`;
}

/** Collect every configured text replacement (including Windows-only replacements) keyed by identity. */
export function collectReplacementIdentities(
  setup: Setup,
): ReadonlyMap<string, ReplacementIdentity> {
  const out = new Map<string, ReplacementIdentity>();
  for (const name of Object.keys(setup.packages).sort(compareCodeUnits)) {
    const pkg = setup.packages[name];
    if (pkg === undefined) {
      continue;
    }
    for (const host of ALL_HOSTS) {
      const placement = packagePlacement(pkg, host);
      if (placement === null) {
        continue;
      }
      for (const item of [...placement.replace, ...placement.windowsReplace]) {
        const kind = item.windowsOnly ? "windows_replace" : "replace";
        const key = replacementIdentityKey(pkg.name, host, item);
        out.set(key, {
          key,
          packageName: pkg.name,
          host,
          kind,
          path: item.path,
          find: item.find,
          replace: item.replace,
        });
      }
    }
  }
  return out;
}

/** Load reviewed text-replacement exceptions from tests/overlay-exceptions.json. */
export function loadOverlayExceptions(
  filePath: string,
): Readonly<Record<string, OverlayException>> {
  const raw: unknown = decodeJson(fs.readFileSync(filePath, "utf8"));
  const decoded = decodeOverlayExceptionsFile(raw);
  if (Result.isFailure(decoded)) {
    throw new Error(
      `${filePath}: invalid overlay exceptions file (${String(decoded.failure)})`,
    );
  }
  return decoded.success.exceptions;
}

/** Compare current replacements against base; every added or changed replacement requires a reviewed reason. */
export function checkReplacementExceptions(
  current: Setup,
  base: Setup,
  exceptions: Readonly<Record<string, OverlayException>>,
): ReadonlyArray<string> {
  const baseIds = collectReplacementIdentities(base);
  const currentIds = collectReplacementIdentities(current);
  const errors: Array<string> = [];
  for (const [key, id] of currentIds) {
    if (baseIds.has(key)) {
      continue;
    }
    const entry = exceptions[key];
    if (entry === undefined || entry.reason.trim().length === 0) {
      errors.push(
        `${id.packageName} (${id.host}.${id.kind} ${id.path}, key ${key}): ${REPLACEMENT_EXCEPTION_MESSAGE}`,
      );
    }
  }
  return errors.sort(compareCodeUnits);
}
