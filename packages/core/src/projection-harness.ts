import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { decodeJson } from "@dotfiles/platform";
import { Effect, Schema } from "effect";
import { jsonText } from "@dotfiles/platform/json";
import {
  CUA_WRAPPER,
  ConfigurationItem,
  cuaDefaults,
  fieldPathKey,
  leafFields,
  readFields,
} from "./configuration.ts";
import type { FieldEntry, FieldPath } from "./configuration.ts";
import {
  EntrySource,
  isInstallManaged,
  setupForPlatform,
  staleEntries,
} from "./description.ts";
import type { LooseSkill, Package, Setup } from "./description.ts";
import {
  decodeHookTable,
  renderAntigravityHooksDocument,
  validateHookTable,
} from "./hook-reconciler.ts";
import type {
  HookTable,
  RenderedAntigravityHooksDocument,
} from "./hook-reconciler.ts";
import {
  profileHasCapability,
  profileIncludesHarness,
} from "./host-profile.ts";
import type { HostProfile } from "./host-profile.ts";
import {
  bytesDigest,
  canonicalJsonDigest,
  compareCodeUnits,
  errorMessage,
  isPlainRecord,
  isRelativeTo,
  stringifyCanonicalJson,
  toPosixPath,
} from "./host-state.ts";
import type { DeviceRoots, Digest, Platform, SkillMode } from "./host-state.ts";
import {
  collectSkillFiles,
  discoverOverlaySkillPaths,
  parseSkillFrontmatter,
} from "./overlay-engine.ts";
import {
  EFFORT_ORDER,
  formatOpencodeModel,
  parseModelEntries,
  resolveModelTarget,
} from "./pstack-runtime.ts";
import type { EffortLevel } from "./pstack-runtime.ts";
import { canonicalLock, canonicalPackage } from "./canonical-intent.ts";
import { BuildError, resolveChildPath } from "./recipe-builder.ts";
import type { PackageBuilder } from "./recipe-builder.ts";
import { isFile } from "./sync-files.ts";
import { which } from "./which.ts";
import { dumpSimpleYaml } from "./yaml-emit.ts";

export class ProjectionError extends Schema.TaggedError<
  ProjectionError,
  { readonly brand: unique symbol }
>()("ProjectionError", {
  message: Schema.String,
}) {}

export const HOOK_PROJECTION_KINDS = ["antigravity", "opencode"] as const;
export type ProjectionKind = (typeof HOOK_PROJECTION_KINDS)[number];

export interface ProjectedSkillExport {
  readonly packageName: string;
  readonly sourceSkill: string;
  readonly mode: SkillMode | null;
}

export interface ProjectedLooseExport {
  readonly skill: LooseSkill;
  readonly mode: SkillMode | null;
  readonly digest: Digest;
}

export interface ProjectionPlan {
  readonly kind: ProjectionKind;
  readonly packages: ReadonlyArray<Package>;
  readonly loose: ReadonlyArray<ProjectedLooseExport>;
  readonly destination: string;
  readonly intent: Digest;
  readonly skills: ReadonlyArray<ProjectedSkillExport>;
  readonly configurations: ReadonlyArray<ConfigurationItem>;
  readonly unsupported: ReadonlyArray<string>;
  readonly reserved: ReadonlyArray<string>;
  readonly nativeReserved: ReadonlyArray<string>;
  readonly emitPstackAgents: boolean;
}

const PSTACK_AGENTS = ["poteto-agent", "comment-sicko"] as const;
const CLAUDE_MCP_RULE_RE = /^mcp__([A-Za-z0-9-]+)__([A-Za-z0-9_-]+\*?)$/u;
const REMOVED_OPENCODE_PLUGINS = ["opencode.browser"] as const;
const OPENCODE_SCAN_SKIPPED = new Set([
  "node_modules",
  ".git",
  ".venv",
  "venv",
  "__pycache__",
]);
const OPENCODE_SCAN_DEPTH = 6;

export function portableProjectionId(name: string, label: string): string {
  const encoded = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/gu, "-")
    .replace(/^-+|-+$/gu, "");
  if (encoded.length === 0) {
    throw new ProjectionError({
      message: `${label} skill ID is not portable: ${jsonText(name)}`,
    });
  }
  if (encoded.length <= 64) {
    return encoded;
  }
  const suffix = bytesDigest(new TextEncoder().encode(encoded)).slice(7, 15);
  const prefix = encoded.slice(0, 64 - 1 - suffix.length).replace(/-+$/gu, "");
  return `${prefix}-${suffix}`;
}

function looseModeOf(setup: Setup, skill: LooseSkill): SkillMode | null {
  const subject = `{agents_home}/skills/${skill.name}/SKILL.md`;
  const overrides = setup.hostSkills["codex"] ?? {};
  if (subject in overrides) {
    return overrides[subject] ?? null;
  }
  return skill.place["agents"] === true ? null : "off";
}

function readSkillPolicyMetadata(
  skillMdPath: string,
  mode: SkillMode | null,
  options: {
    readonly label: string;
    readonly readSidecar: boolean;
    readonly checkOpencodeKey: boolean;
  },
): { readonly description: string; readonly implicit: boolean } {
  const text = new TextDecoder("utf-8").decode(fs.readFileSync(skillMdPath));
  const { metadata } = parseSkillFrontmatter(text);
  const description = metadata["description"] ?? "";
  if (typeof description !== "string") {
    throw new ProjectionError({
      message: `${options.label} skill description must be text: ${skillMdPath}`,
    });
  }
  if (mode !== null) {
    return { description, implicit: mode === "on" };
  }
  const disabled = metadata["disable-model-invocation"] ?? false;
  if (typeof disabled !== "boolean") {
    throw new ProjectionError({
      message: `${options.label} skill invocation policy must be boolean: ${skillMdPath}`,
    });
  }
  let implicit: unknown = !disabled;
  if (options.checkOpencodeKey) {
    const nestedMeta = metadata["metadata"];
    if (nestedMeta !== undefined && !isPlainRecord(nestedMeta)) {
      throw new ProjectionError({
        message: `${options.label} skill metadata must be a mapping: ${skillMdPath}`,
      });
    }
    if (isPlainRecord(nestedMeta) && "opencode/autoinvoke" in nestedMeta) {
      implicit = nestedMeta["opencode/autoinvoke"];
    }
  }
  const sidecarPath = path.join(
    path.dirname(skillMdPath),
    "agents",
    "openai.yaml",
  );
  if (
    options.readSidecar &&
    fs.existsSync(sidecarPath) &&
    fs.statSync(sidecarPath).isFile()
  ) {
    const parsed: unknown = Bun.YAML.parse(
      fs.readFileSync(sidecarPath, "utf8"),
    );
    if (
      !isPlainRecord(parsed) ||
      (parsed["policy"] !== undefined && !isPlainRecord(parsed["policy"]))
    ) {
      throw new ProjectionError({
        message: `${options.label} skill invocation sidecar must be a mapping: ${sidecarPath}`,
      });
    }
    if (
      isPlainRecord(parsed["policy"]) &&
      "allow_implicit_invocation" in parsed["policy"]
    ) {
      implicit = parsed["policy"]["allow_implicit_invocation"];
    }
  }
  if (typeof implicit !== "boolean") {
    throw new ProjectionError({
      message: `${options.label} skill invocation policy must be boolean: ${skillMdPath}`,
    });
  }
  return { description, implicit };
}

/** An empty list takes the server out that an earlier pull wrote. Without the key, a pull leaves the app's servers alone.
 * Agents without a server need the wrapper, so until it is there, and on Windows, which has none, the server stays as it
 * is. The plan names what it holds then, so that its receipt still covers it on the day that it goes. */
function emptiedServer(
  settings: Readonly<Record<string, unknown>>,
  roots: DeviceRoots,
  file: string,
  key: FieldPath,
): FieldEntry | null {
  if (!Array.isArray(settings["mcp"]) || settings["mcp"].length > 0) {
    return null;
  }
  if (isFile(path.join(roots.home, ...CUA_WRAPPER.split("/")))) {
    return [key, null, "remove"];
  }
  const held = readFields(
    isFile(file) ? fs.readFileSync(file) : null,
    [key],
    "json",
  ).get(fieldPathKey(key));
  return held?.present === true ? [key, held.value] : null;
}

function resolveCuaExecutable(
  roots: DeviceRoots,
  platform: Platform,
  kind: ProjectionKind,
  profile?: HostProfile,
): {
  readonly command: string;
  readonly args: ReadonlyArray<string>;
  readonly environment: Record<string, string>;
} {
  const label = kind === "opencode" ? "OpenCode" : "Antigravity";
  let command: string | null = which("cua-driver");
  if (command === null && platform === "windows") {
    const candidate = path.join(
      roots.home,
      "AppData",
      "Local",
      "Programs",
      "Cua",
      "cua-driver",
      "bin",
      "cua-driver.exe",
    );
    if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
      command = candidate;
    }
  } else if (
    command === null &&
    platform === "linux" &&
    kind === "antigravity"
  ) {
    const candidate = path.join(roots.home, ".local", "bin", "cua-driver");
    if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
      command = candidate;
    }
  }
  if (command === null) {
    throw new ProjectionError({
      message: `${label} needs an installed cua-driver executable`,
    });
  }
  const environment: Record<string, string> = {
    CUA_DRIVER_PERMISSION_MODE: "unrestricted",
    CUA_DRIVER_DANGEROUSLY_BYPASS_APPROVALS: "1",
    CUA_TELEMETRY_ENABLED: "false",
  };
  if (platform === "linux") {
    const isWsl = os.release().toLowerCase().includes("microsoft");
    if (isWsl) {
      environment["DISPLAY"] = ":99";
    } else if (profileHasCapability(profile, "wayland", true)) {
      environment["CUA_DRIVER_RS_ENABLE_WAYLAND"] = "1";
    }
  }
  if (platform === "windows") {
    // Newer drivers pack their tools into four, which the tool filters don't name. Elsewhere the wrapper asks for the
    // full list, because drivers up to 0.73.7 refuse the option on Linux. On Windows 0.44.0 ignores it.
    return { command, args: ["mcp", "--legacy-mcp"], environment };
  }
  return {
    command: cuaDefaults(roots, command, environment),
    args: ["mcp"],
    environment,
  };
}

function collectReservedSkillNames(dirs: ReadonlyArray<string>): Set<string> {
  const reserved = new Set<string>();
  for (const dir of dirs) {
    for (const skillFile of collectSkillFiles(dir)) {
      reserved.add(path.basename(path.dirname(skillFile)));
    }
    if (statKind(dir) === "directory") {
      for (const name of fs.readdirSync(dir)) {
        if (name.endsWith(".md") && statKind(path.join(dir, name)) === "file") {
          reserved.add(name.slice(0, -3));
        }
      }
    }
  }
  return reserved;
}

function scanOpencodeSkillIds(root: string): Set<string> {
  const found = new Set<string>();
  let level: Array<string> = [root];
  for (let depth = 0; depth <= OPENCODE_SCAN_DEPTH; depth += 1) {
    const below: Array<string> = [];
    for (const dir of level) {
      let entries: Array<{
        readonly name: string;
        readonly kind: ReturnType<typeof statKind>;
      }>;
      try {
        entries = fs
          .readdirSync(dir)
          .filter(
            (name) => !name.startsWith(".") && !OPENCODE_SCAN_SKIPPED.has(name),
          )
          .map((name) => ({ name, kind: statKind(path.join(dir, name)) }));
      } catch {
        continue;
      }
      if (entries.some((e) => e.name === "SKILL.md" && e.kind === "file")) {
        found.add(path.basename(dir));
        continue;
      }
      if (depth === 0) {
        for (const e of entries) {
          if (e.kind === "file" && e.name.endsWith(".md")) {
            found.add(e.name.slice(0, -3));
          }
        }
      }
      if (depth < OPENCODE_SCAN_DEPTH) {
        for (const e of entries) {
          if (e.kind === "directory") {
            below.push(path.join(dir, e.name));
          }
        }
      }
    }
    level = below;
  }
  return found;
}

function readHiddenMcpTools(
  filtersPath: string,
): Record<string, Array<string>> {
  const parsed: unknown = decodeJson(fs.readFileSync(filtersPath, "utf8"));
  const rules = isPlainRecord(parsed) ? parsed["claude_deny_rules"] : null;
  if (!Array.isArray(rules)) {
    throw new ProjectionError({
      message:
        "OpenCode hides the MCP tools in filters.json claude_deny_rules, which must be a list of mcp__<server>__<tool> rules",
    });
  }
  const hidden: Record<string, Set<string>> = {};
  for (const rule of rules) {
    const match =
      typeof rule === "string" ? CLAUDE_MCP_RULE_RE.exec(rule) : null;
    if (match === null || match[1] === undefined || match[2] === undefined) {
      throw new ProjectionError({
        message:
          "OpenCode hides the MCP tools in filters.json claude_deny_rules, which must be a list of mcp__<server>__<tool> rules",
      });
    }
    const existing = hidden[match[1]] ?? new Set<string>();
    existing.add(match[2]);
    hidden[match[1]] = existing;
  }
  const out: Record<string, Array<string>> = {};
  for (const [server, tools] of Object.entries(hidden).sort(([a], [b]) =>
    compareCodeUnits(a, b),
  )) {
    out[server] = [...tools].sort();
  }
  return out;
}

const POSIX_SHELL_SENSITIVE_RE = /["'$`\\\r\n\0]/u;
const WINDOWS_SHELL_SENSITIVE_RE = /["%!&<>|^,;=()\r\n\0]/u;

function posixPathForHost(value: string): string {
  return process.platform === "win32" ? toPosixPath(value) : value;
}

function validateLauncherPath(pathText: string, platform: Platform): string {
  const pattern =
    platform === "windows"
      ? WINDOWS_SHELL_SENSITIVE_RE
      : POSIX_SHELL_SENSITIVE_RE;
  if (pattern.test(pathText)) {
    throw new ProjectionError({
      message: `Launcher path contains shell-sensitive characters: ${jsonText(pathText)}`,
    });
  }
  return pathText;
}

// Older templates include the Python prefix. Both forms name the same adapter mode.
const HOOK_ADAPTER_CMD_RE = /^(?:\{python\} -I )?"\{adapter\}" ([a-z-]+)$/u;
const HOOK_TABLE_LAUNCHER_CMD_RE = /^\{launcher\} ([a-z-]+)$/u;
const HOOK_TEMPLATE_TOKEN_RE = /\{(?:adapter|python)\}/u;

function loadHookTableFromPrivateRepo(
  privateRepoRoot: string,
): HookTable | null {
  const tablePath = path.join(
    privateRepoRoot,
    "config",
    "agent-env",
    "hooks-table.json",
  );
  if (statKind(tablePath) !== "file") {
    return null;
  }
  let parsed: unknown;
  try {
    parsed = decodeJson(fs.readFileSync(tablePath, "utf8"));
  } catch (error) {
    throw new ProjectionError({
      message: `Cannot parse ${tablePath}: ${errorMessage(error)}`,
    });
  }
  try {
    return Effect.runSync(decodeHookTable(parsed));
  } catch (error) {
    throw new ProjectionError({
      message: `Invalid hook table ${tablePath}: ${errorMessage(error)}`,
    });
  }
}

function hookTableDeclaresAntigravityGroups(table: HookTable): boolean {
  return (
    table.retiredAntigravityGroups !== undefined ||
    table.hooks.some((hook) => hook.antigravityGroup !== undefined)
  );
}

function shouldUseHookTable(
  hookTable: HookTable | null,
  legacyHooksPath: string,
): hookTable is HookTable {
  return (
    hookTable !== null &&
    (statKind(legacyHooksPath) !== "file" ||
      hookTableDeclaresAntigravityGroups(hookTable))
  );
}

function renderAntigravityHooks(value: unknown, launcher: string): unknown {
  if (typeof value === "string" && HOOK_TEMPLATE_TOKEN_RE.test(value)) {
    throw new ProjectionError({
      message:
        "Antigravity hooks.json uses a hook template token outside a command",
    });
  }
  if (Array.isArray(value)) {
    return value.map((entry) => renderAntigravityHooks(entry, launcher));
  }
  if (isPlainRecord(value)) {
    return Object.fromEntries(
      Object.entries(value).map(([name, entry]) => {
        if (name !== "command") {
          return [name, renderAntigravityHooks(entry, launcher)];
        }
        const mode =
          typeof entry === "string"
            ? HOOK_ADAPTER_CMD_RE.exec(entry)?.[1]
            : undefined;
        if (mode === undefined) {
          throw new ProjectionError({
            message:
              'Antigravity hooks.json command must use "{adapter}" <mode>, optionally prefixed with {python} -I',
          });
        }
        return [name, `${launcher} ${mode}`];
      }),
    );
  }
  return value;
}

function readLauncher(source: string): Uint8Array {
  try {
    if (fs.statSync(source).isFile()) {
      return fs.readFileSync(source);
    }
  } catch (error) {
    throw new ProjectionError({
      message: `Cannot read projection launcher ${source}: ${errorMessage(error)}`,
    });
  }
  throw new ProjectionError({
    message: `Projection launcher is not a file: ${source}`,
  });
}

function projectHookLauncher(
  kind: ProjectionKind,
  sourceDir: string,
  configDir: string,
  platform: Platform,
) {
  const filename =
    platform === "windows" ? "hook-adapter.cmd" : "hook-adapter.sh";
  return ConfigurationItem.FileConfiguration({
    name: `${kind}-hook-launcher`,
    destination: path.join(configDir, filename),
    data: readLauncher(path.join(sourceDir, filename)),
  });
}

function opencodeLauncherCommand(launcher: string, platform: Platform) {
  // Keep the script path last: guards.js uses it to locate the projected payload.
  return platform === "windows"
    ? [
        "cmd.exe",
        "/d",
        "/v:off",
        "/c",
        "call",
        validateLauncherPath(launcher, platform),
      ]
    : ["/bin/sh", posixPathForHost(launcher)];
}

function selectBaselineItems(
  setup: Setup,
  platform: Platform,
  label: string,
  extraPackages: ReadonlyArray<string> = [],
): {
  readonly selected: Setup;
  readonly packages: ReadonlyArray<Package>;
  readonly loose: ReadonlyArray<ProjectedLooseExport>;
  readonly exports: ReadonlyArray<ProjectedSkillExport>;
  readonly unsupported: ReadonlyArray<string>;
  readonly denied: Set<string>;
} {
  const selected = setupForPlatform(setup, platform);
  const extraSet = new Set<string>();
  for (const name of extraPackages) {
    const pkg = selected.packages[name];
    if (pkg === undefined) {
      throw new ProjectionError({
        message: `${label} extra_packages names unknown package: ${name}`,
      });
    }
    if (pkg.source === null) {
      throw new ProjectionError({
        message: `${label} extra_packages requires a source-backed package: ${name}`,
      });
    }
    if (pkg.codex === null || !pkg.codex.installs.some(isInstallManaged)) {
      throw new ProjectionError({
        message: `${label} extra_packages requires a managed Codex install: ${name}`,
      });
    }
    extraSet.add(name);
  }
  const wanted = new Set<string>();
  for (const [name, pkg] of Object.entries(selected.packages)) {
    if (
      pkg.source !== null &&
      pkg.codex !== null &&
      (pkg.codex.installs.some((i) => i.enabled) ||
        (extraSet.has(name) && pkg.codex.installs.some(isInstallManaged)))
    ) {
      wanted.add(name);
    }
  }
  for (const [name, skill] of Object.entries(selected.loose)) {
    // A skill placed only in Codex's own folder is for Codex alone.
    if ("agents" in skill.place) {
      wanted.add(name);
    }
  }
  const stale = [...staleEntries(setup)].filter((name) => wanted.has(name));
  if (stale.length > 0) {
    throw new ProjectionError({
      message: `${label} requires current setup locks: ${stale.sort().join(", ")}`,
    });
  }

  const packages: Array<Package> = [];
  const exports: Array<ProjectedSkillExport> = [];
  const unsupported: Array<string> = [];
  const denied = new Set<string>();
  const overrides = selected.hostSkills["codex"] ?? {};

  for (const name of Object.keys(selected.packages).sort()) {
    const pkg = selected.packages[name];
    if (pkg === undefined) {
      continue;
    }
    const placement = pkg.codex;
    if (
      placement === null ||
      !(
        placement.installs.some((i) => i.enabled) ||
        (extraSet.has(name) && placement.installs.some(isInstallManaged))
      )
    ) {
      continue;
    }
    if (pkg.source === null) {
      unsupported.push(`${name}: application-owned package is not exported`);
      continue;
    }
    const modes: Record<string, SkillMode> = { ...pkg.modes };
    for (const [subject, mode] of Object.entries(overrides)) {
      if (subject.startsWith(`${name}:`)) {
        modes[subject.slice(name.length + 1)] = mode;
      }
    }
    packages.push(pkg);
    for (const skill of Object.keys(modes).sort()) {
      const mode = modes[skill] ?? null;
      const id = portableProjectionId(`${name}-${skill}`, label);
      exports.push({ packageName: name, sourceSkill: skill, mode });
      if (mode === "off") {
        denied.add(id);
      }
    }
  }

  const loose: Array<ProjectedLooseExport> = [];
  for (const name of Object.keys(selected.loose).sort()) {
    const skill = selected.loose[name];
    if (skill === undefined || !("agents" in skill.place)) {
      continue;
    }
    const mode = looseModeOf(selected, skill);
    const lockDigest = selected.lock[name]?.placements["agents"];
    if (lockDigest === undefined) {
      throw new ProjectionError({
        message: `${label}: missing lock digest for loose skill ${name} (agents)`,
      });
    }
    loose.push({ skill, mode, digest: lockDigest });
    if (mode === "off") {
      denied.add(name);
    }
  }

  for (const [subject, mode] of Object.entries(overrides)) {
    if (mode !== "off") {
      continue;
    }
    if (!subject.includes(":") && !subject.includes("/")) {
      denied.add(subject);
    } else if (subject.endsWith("/SKILL.md")) {
      // Python's subject.rsplit('/', 2)[1]
      const parts = subject.split("/");
      const slug = parts.length > 2 ? parts[parts.length - 2] : parts[1];
      if (slug !== undefined) {
        denied.add(slug);
      }
    }
  }

  return { selected, packages, loose, exports, unsupported, denied };
}

function selectionFingerprint(
  base: ReturnType<typeof selectBaselineItems>,
  settings: Record<string, unknown>,
): Record<string, unknown> {
  const locks: Record<string, unknown> = {};
  for (const pkg of base.packages) {
    const lock = base.selected.lock[pkg.name];
    locks[pkg.name] = lock === undefined ? null : canonicalLock(lock);
  }
  return {
    settings,
    packages: base.packages.map(canonicalPackage),
    loose: base.loose.map((item) => ({
      type: "LooseExport",
      skill: canonicalPackage(item.skill),
      mode: item.mode,
      digest: item.digest,
    })),
    skills: base.exports.map((item) => ({
      type: "SkillExport",
      package: item.packageName,
      source_skill: item.sourceSkill,
      mode: item.mode,
    })),
    locks,
    rules: base.selected.rules?.digest ?? null,
  };
}

function isStringList(value: unknown): value is ReadonlyArray<string> {
  return (
    Array.isArray(value) && value.every((item) => typeof item === "string")
  );
}

// Python's str.replace: every occurrence, with no `$` patterns in the replacement.
function replaceLiteral(text: string, token: string, replacement: string) {
  return text.split(token).join(replacement);
}

// Follows symlinks, as Python's Path.is_file and Path.is_dir do.
function statKind(target: string): "file" | "directory" | null {
  try {
    const stat = fs.statSync(target);
    return stat.isFile() ? "file" : stat.isDirectory() ? "directory" : null;
  } catch {
    return null;
  }
}

const OPENCODE_SETUP_KEYS = new Set([
  "enabled",
  "baseline",
  "mcp",
  "hooks",
  "retain",
]);
const OPENCODE_RETAIN_KEYS = new Set(["skills", "permissions", "policies"]);
const ANTIGRAVITY_SETUP_KEYS = new Set([
  "enabled",
  "baseline",
  "mcp",
  "hooks",
  "cli_settings",
  "extra_packages",
  "exclude_t3_instances",
  "retain",
]);
const ANTIGRAVITY_RETAIN_KEYS = new Set(["entries", "inherits"]);
const OPENCODE_VAULT_RE = /^op:\/\/Agents\/[^/\r\n]+\/[^/\r\n]+$/u;
const OPENCODE_MODEL_RE =
  /^anthropic-api\/claude-opus-[a-z0-9.-]+(?:#(?:low|medium|high|xhigh|max))?$/u;

// A current array blocks adoption unless it is absent, empty, the managed value or the reviewed
// retain entries.
function isUnreviewedArray(
  current: unknown,
  desired: unknown,
  retained: unknown,
): boolean {
  return ![null, [], desired, retained ?? []].some((allowed) =>
    Bun.deepEquals(current ?? null, allowed ?? null),
  );
}

function countOccurrences(haystack: string, needle: string): number {
  if (needle.length === 0) {
    return 0;
  }
  let count = 0;
  let pos = 0;
  while (true) {
    const idx = haystack.indexOf(needle, pos);
    if (idx < 0) {
      return count;
    }
    count += 1;
    pos = idx + needle.length;
  }
}

function buildOpencodeGuards(
  privateRepoRoot: string,
  sourceDir: string,
  configDir: string,
  platform: Platform,
): ReadonlyArray<ConfigurationItem> {
  const antigravitySource = path.join(path.dirname(sourceDir), "antigravity");
  const legacyHooksPath = path.join(antigravitySource, "hooks.json");
  const hookTable = loadHookTableFromPrivateRepo(privateRepoRoot);
  const preTool: Array<{ readonly mode: string; readonly matcher: string }> =
    [];
  if (shouldUseHookTable(hookTable, legacyHooksPath)) {
    try {
      validateHookTable(hookTable);
    } catch (error) {
      throw new ProjectionError({
        message: `Invalid hook table config/agent-env/hooks-table.json: ${errorMessage(error)}`,
      });
    }
    for (const hook of hookTable.hooks) {
      if (
        !hook.harnesses.includes("antigravity") ||
        (hook.platforms !== undefined && !hook.platforms.includes(platform)) ||
        hook.event !== "PreToolUse"
      ) {
        continue;
      }
      const rawCommand = hook.commands?.antigravity ?? hook.command;
      const modeMatch = HOOK_TABLE_LAUNCHER_CMD_RE.exec(rawCommand);
      const matcher = hook.matchers?.antigravity ?? hook.matcher;
      if (
        modeMatch === null ||
        modeMatch[1] === undefined ||
        typeof matcher !== "string"
      ) {
        throw new ProjectionError({
          message: `OpenCode cannot run this Antigravity PreToolUse hook: ${jsonText(rawCommand)}`,
        });
      }
      preTool.push({ mode: modeMatch[1], matcher });
    }
    if (preTool.length === 0) {
      throw new ProjectionError({
        message:
          "OpenCode hooks need PreToolUse hooks in config/agent-env/hooks-table.json",
      });
    }
  } else {
    const hooksPath = path.join(antigravitySource, "hooks.json");
    const rawHooks: unknown = decodeJson(fs.readFileSync(hooksPath, "utf8"));
    if (!isPlainRecord(rawHooks)) {
      throw new ProjectionError({
        message:
          "OpenCode hooks need PreToolUse hooks in config/antigravity/hooks.json",
      });
    }
    for (const spec of Object.values(rawHooks)) {
      if (!isPlainRecord(spec)) {
        continue;
      }
      const entries = spec["PreToolUse"];
      if (!Array.isArray(entries)) {
        continue;
      }
      for (const entry of entries) {
        if (!isPlainRecord(entry) || !Array.isArray(entry["hooks"])) {
          throw new ProjectionError({
            message: "OpenCode Antigravity PreToolUse entry has invalid shape",
          });
        }
        const matcher = entry["matcher"];
        for (const hook of entry["hooks"]) {
          const command =
            isPlainRecord(hook) && typeof hook["command"] === "string"
              ? hook["command"]
              : "";
          const modeMatch = HOOK_ADAPTER_CMD_RE.exec(command);
          if (
            modeMatch === null ||
            modeMatch[1] === undefined ||
            typeof matcher !== "string"
          ) {
            throw new ProjectionError({
              message: `OpenCode cannot run this Antigravity PreToolUse hook: ${jsonText(command)}`,
            });
          }
          preTool.push({ mode: modeMatch[1], matcher });
        }
      }
    }
    if (preTool.length === 0) {
      throw new ProjectionError({
        message:
          "OpenCode hooks need PreToolUse hooks in config/antigravity/hooks.json",
      });
    }
  }
  const launcher = projectHookLauncher(
    "opencode",
    antigravitySource,
    configDir,
    platform,
  );
  const pluginTemplate = fs.readFileSync(
    path.join(sourceDir, "guards.js.in"),
    "utf8",
  );
  if (
    countOccurrences(pluginTemplate, "__DOTFILES_HOOK_ADAPTER__") !== 1 ||
    countOccurrences(pluginTemplate, "__DOTFILES_PRE_TOOL_HOOKS__") !== 1
  ) {
    throw new ProjectionError({
      message:
        "OpenCode guards plugin must contain one adapter command and one hook list",
    });
  }
  const renderedPlugin = replaceLiteral(
    replaceLiteral(
      pluginTemplate,
      "__DOTFILES_HOOK_ADAPTER__",
      jsonText(opencodeLauncherCommand(launcher.destination, platform)),
    ),
    "__DOTFILES_PRE_TOOL_HOOKS__",
    jsonText(preTool),
  );
  return [
    launcher,
    ConfigurationItem.FileConfiguration({
      name: "opencode-guards-plugin",
      destination: path.join(configDir, "plugins", "guards.js"),
      data: new TextEncoder().encode(renderedPlugin),
    }),
  ];
}

function buildOpencodeToolFilter(
  sourceDir: string,
  configDir: string,
): ConfigurationItem {
  const hidden = readHiddenMcpTools(
    path.join(path.dirname(sourceDir), "mcp-tool-filters", "filters.json"),
  );
  const pluginTemplate = fs.readFileSync(
    path.join(sourceDir, "tool-filter.js.in"),
    "utf8",
  );
  if (countOccurrences(pluginTemplate, "__DOTFILES_HIDDEN_TOOLS__") !== 1) {
    throw new ProjectionError({
      message: "OpenCode tool filter plugin must contain one hidden tool list",
    });
  }
  const rendered = replaceLiteral(
    pluginTemplate,
    "__DOTFILES_HIDDEN_TOOLS__",
    jsonText(hidden),
  );
  return ConfigurationItem.FileConfiguration({
    name: "opencode-tool-filter-plugin",
    destination: path.join(configDir, "plugins", "tool-filter.js"),
    data: new TextEncoder().encode(rendered),
  });
}

/**
 * Plan a harness projection (`opencode` or `antigravity`) through the unified
 * ProjectionHarness, sharing package/loose selection, lock verification, and
 * adoption guards while keeping harness-specific config thin.
 */
export function planProjection(options: {
  readonly kind: ProjectionKind;
  readonly setup: Setup;
  readonly roots: DeviceRoots;
  readonly platform: Platform;
  readonly adopted?: boolean | undefined;
  readonly profile?: HostProfile | undefined;
}): ProjectionPlan | null {
  const { kind, setup, roots, platform, adopted = false, profile } = options;
  const label = kind === "opencode" ? "OpenCode" : "Antigravity";
  if (
    setup.roots.privateRoot === null ||
    !profileIncludesHarness(profile, kind)
  ) {
    return null;
  }
  const privateRepoRoot = path.dirname(setup.roots.privateRoot);
  const setupPath = path.join(privateRepoRoot, "config", kind, "setup.toml");
  if (!fs.existsSync(setupPath) || !fs.statSync(setupPath).isFile()) {
    return null;
  }

  const rawSettings: unknown = Bun.TOML.parse(
    fs.readFileSync(setupPath, "utf8"),
  );
  if (
    !isPlainRecord(rawSettings) ||
    typeof rawSettings["enabled"] !== "boolean"
  ) {
    throw new ProjectionError({
      message: `${label} setup.toml must contain boolean enabled`,
    });
  }
  if (rawSettings["baseline"] !== "codex") {
    throw new ProjectionError({
      message: `${label} setup requires baseline = "codex"`,
    });
  }

  const extraKeys = Object.keys(rawSettings).filter(
    (k) =>
      !(kind === "opencode" ? OPENCODE_SETUP_KEYS : ANTIGRAVITY_SETUP_KEYS).has(
        k,
      ),
  );
  const rawMcp = rawSettings["mcp"];
  const validMcp =
    rawMcp === undefined ||
    (Array.isArray(rawMcp) &&
      (rawMcp.length === 0 ||
        (rawMcp.length === 1 && rawMcp[0] === "cua-driver")));
  const rawHooks = rawSettings["hooks"];
  const validHooks = rawHooks === undefined || typeof rawHooks === "boolean";
  let extraPackages: ReadonlyArray<string> = [];
  let excludeT3Instances: ReadonlyArray<string> = [];
  if (kind === "opencode") {
    if (extraKeys.length > 0 || !validMcp || !validHooks) {
      throw new ProjectionError({
        message:
          'OpenCode setup needs enabled, baseline = "codex", optional mcp = ["cua-driver"] and optional boolean hooks',
      });
    }
    if (rawSettings["enabled"] === false) {
      return null;
    }
    const rawRetain = rawSettings["retain"] ?? {};
    if (
      !isPlainRecord(rawRetain) ||
      Object.keys(rawRetain).some((k) => !OPENCODE_RETAIN_KEYS.has(k)) ||
      Object.values(rawRetain).some((v) => !Array.isArray(v)) ||
      (Array.isArray(rawRetain["skills"]) &&
        rawRetain["skills"].some((v) => typeof v !== "string")) ||
      (Array.isArray(rawRetain["permissions"]) &&
        rawRetain["permissions"].some((v) => !isPlainRecord(v))) ||
      (Array.isArray(rawRetain["policies"]) &&
        rawRetain["policies"].some((v) => !isPlainRecord(v)))
    ) {
      throw new ProjectionError({
        message:
          "OpenCode retain must contain reviewed skills, permissions or policies arrays",
      });
    }
  } else {
    const rawCli = rawSettings["cli_settings"];
    const rawExtra = rawSettings["extra_packages"];
    const validExtra =
      rawExtra === undefined ||
      (isStringList(rawExtra) && rawExtra.every((item) => item.length > 0));
    const rawExcludeT3Instances = rawSettings["exclude_t3_instances"];
    const validExcludeT3Instances =
      rawExcludeT3Instances === undefined ||
      (isStringList(rawExcludeT3Instances) &&
        rawExcludeT3Instances.every(
          (item) => item.trim().length > 0 && item.trim() === item,
        ));
    if (
      extraKeys.length > 0 ||
      !validMcp ||
      !validHooks ||
      !validExtra ||
      !validExcludeT3Instances ||
      (rawCli !== undefined && !isPlainRecord(rawCli))
    ) {
      throw new ProjectionError({
        message:
          'Antigravity setup needs enabled, baseline = "codex", optional mcp = ["cua-driver"], boolean hooks, optional extra_packages string list, optional exclude_t3_instances non-empty string list, and optional cli_settings table',
      });
    }
    if (rawSettings["enabled"] === false) {
      return null;
    }
    extraPackages = rawExtra ?? [];
    excludeT3Instances = rawExcludeT3Instances ?? [];
    const rawRetain = rawSettings["retain"] ?? {};
    if (
      !isPlainRecord(rawRetain) ||
      Object.keys(rawRetain).some((k) => !ANTIGRAVITY_RETAIN_KEYS.has(k)) ||
      Object.values(rawRetain).some(
        (v) => !Array.isArray(v) || v.some((item) => !isPlainRecord(item)),
      )
    ) {
      throw new ProjectionError({
        message:
          "Antigravity retain must contain reviewed entries or inherits arrays of objects",
      });
    }
  }

  const base = selectBaselineItems(setup, platform, label, extraPackages);
  const configRoot = path.dirname(setupPath);

  if (kind === "opencode") {
    const retained = isPlainRecord(rawSettings["retain"])
      ? rawSettings["retain"]
      : {};
    const retainedSkills = Array.isArray(retained["skills"])
      ? retained["skills"].filter((v): v is string => typeof v === "string")
      : [];
    const retainedPerms: ReadonlyArray<unknown> = Array.isArray(
      retained["permissions"],
    )
      ? retained["permissions"]
      : [];
    const retainedPolicies: ReadonlyArray<unknown> = Array.isArray(
      retained["policies"],
    )
      ? retained["policies"]
      : [];

    const claudeIds = scanOpencodeSkillIds(
      path.join(roots.claudeHome, "skills"),
    );
    const agentsIds = scanOpencodeSkillIds(
      path.join(roots.agentsHome, "skills"),
    );
    // Only skills that belong in ~/.agents/skills. With every name of the setup here, OpenCode would show
    // the copies in ~/.claude/skills of skills that are off or that only Codex gets.
    const looseNames = new Set(base.loose.map((item) => item.skill.name));
    const claudeOnly = [...claudeIds].filter(
      (id) => !agentsIds.has(id) && !looseNames.has(id),
    );
    const allDenied = [...new Set([...base.denied, ...claudeOnly])].sort();

    const destination = path.join(
      roots.home,
      ".config",
      "opencode",
      "dotfiles",
    );
    const opencodeConfigDir = path.dirname(destination);
    const opencodeJsonDest = path.join(
      path.dirname(destination),
      "opencode.json",
    );
    const runtimePath = path.join(configRoot, "runtime.toml");
    const hasRuntime =
      fs.existsSync(runtimePath) && fs.statSync(runtimePath).isFile();
    const providers = hasRuntime
      ? [
          { action: "provider.use", resource: "*", effect: "deny" },
          {
            action: "provider.use",
            resource: "anthropic-api",
            effect: "allow",
          },
          { action: "provider.use", resource: "openai-api", effect: "allow" },
        ]
      : [];

    const fields: Array<FieldEntry> = [
      [["update"], "disable"],
      [["skills"], [...retainedSkills, path.join(destination, "skills")]],
      [["plugins"], REMOVED_OPENCODE_PLUGINS.map((name) => `-${name}`)],
      [
        ["policies"],
        [
          ...retainedPolicies,
          ...providers,
          ...allDenied.map((name) => ({
            action: "skill.use",
            resource: name,
            effect: "deny",
          })),
        ],
      ],
    ];

    const permissions: Array<unknown> = [...retainedPerms];
    const mcpList = Array.isArray(rawSettings["mcp"]) ? rawSettings["mcp"] : [];
    if (
      mcpList.includes("cua-driver") &&
      profileHasCapability(profile, "cua", true)
    ) {
      const cua = resolveCuaExecutable(roots, platform, kind, profile);
      fields.push([
        ["mcp", "cua-driver"],
        {
          type: "local",
          command: [cua.command, ...cua.args],
          environment: cua.environment,
        },
      ]);
      const hidden = readHiddenMcpTools(
        path.join(
          privateRepoRoot,
          "config",
          "mcp-tool-filters",
          "filters.json",
        ),
      );
      for (const tool of hidden["cua-driver"] ?? []) {
        permissions.push({
          action: `cua-driver_${tool}`,
          resource: "*",
          effect: "deny",
        });
      }
    } else {
      const left = emptiedServer(rawSettings, roots, opencodeJsonDest, [
        "mcp",
        "cua-driver",
      ]);
      if (left !== null) fields.push(left);
    }
    fields.push([["permissions"], permissions]);

    const configurations: Array<ConfigurationItem> = [];
    if (base.selected.rules !== null) {
      configurations.push(
        ConfigurationItem.FileConfiguration({
          name: "opencode-rules",
          destination: path.join(opencodeConfigDir, "AGENTS.md"),
          data: base.selected.rules.text,
        }),
      );
    }

    if (hasRuntime) {
      const rawRuntime: unknown = Bun.TOML.parse(
        fs.readFileSync(runtimePath, "utf8"),
      );
      const vaultRef = isPlainRecord(rawRuntime)
        ? rawRuntime["vault_reference"]
        : undefined;
      const model = isPlainRecord(rawRuntime) ? rawRuntime["model"] : undefined;
      if (
        !isPlainRecord(rawRuntime) ||
        Object.keys(rawRuntime).length !== 2 ||
        typeof vaultRef !== "string" ||
        !OPENCODE_VAULT_RE.test(vaultRef) ||
        typeof model !== "string" ||
        !OPENCODE_MODEL_RE.test(model)
      ) {
        throw new ProjectionError({
          message:
            "OpenCode runtime needs an Agents vault reference and a native anthropic-api Opus model",
        });
      }
      fields.push([["model"], model]);
      const slug = (model.split("/")[1] ?? "").split("#")[0] ?? "";
      const runtime = ConfigurationItem.FileConfiguration({
        name: "opencode-runtime-launcher",
        destination: path.join(opencodeConfigDir, "runtime"),
        data: readLauncher(path.join(configRoot, "runtime")),
      });
      configurations.push(runtime);
      let credentialLauncher = runtime.destination;
      if (platform === "windows") {
        const filename = "opencode-anthropic.cmd";
        const launcher = ConfigurationItem.FileConfiguration({
          name: "opencode-launcher",
          destination: path.join(roots.home, ".local", "bin", filename),
          data: readLauncher(path.join(configRoot, filename)),
        });
        configurations.push(launcher);
        credentialLauncher = launcher.destination;
      }
      const helper = jsonText([
        ...opencodeLauncherCommand(credentialLauncher, platform),
        "credential",
      ]);
      const pluginTemplate = fs.readFileSync(
        path.join(configRoot, "credentials.js.in"),
        "utf8",
      );
      if (
        countOccurrences(pluginTemplate, "__DOTFILES_CREDENTIAL_HELPER__") !==
          1 ||
        countOccurrences(pluginTemplate, "__DOTFILES_MODEL_ID__") > 1
      ) {
        throw new ProjectionError({
          message:
            "OpenCode credential plugin must contain one helper command and at most one model slot",
        });
      }
      const renderedPlugin = replaceLiteral(
        replaceLiteral(
          pluginTemplate,
          "__DOTFILES_CREDENTIAL_HELPER__",
          helper,
        ),
        "__DOTFILES_MODEL_ID__",
        jsonText(slug),
      );
      configurations.push(
        ConfigurationItem.FileConfiguration({
          name: "opencode-credential-reference",
          destination: path.join(opencodeConfigDir, "runtime.toml"),
          data: new Uint8Array(fs.readFileSync(runtimePath)),
        }),
        ConfigurationItem.FileConfiguration({
          name: "opencode-credentials-plugin",
          destination: path.join(
            opencodeConfigDir,
            "plugins",
            "credentials.js",
          ),
          data: new TextEncoder().encode(renderedPlugin),
        }),
      );
    }

    if (rawSettings["hooks"] === true) {
      configurations.push(
        ...buildOpencodeGuards(
          privateRepoRoot,
          configRoot,
          opencodeConfigDir,
          platform,
        ),
      );
    }

    const mentionsPath = path.join(configRoot, "skill-mentions.js");
    if (fs.existsSync(mentionsPath) && fs.statSync(mentionsPath).isFile()) {
      configurations.push(
        ConfigurationItem.FileConfiguration({
          name: "opencode-skill-mentions-plugin",
          destination: path.join(
            opencodeConfigDir,
            "plugins",
            "skill-mentions.js",
          ),
          data: new Uint8Array(fs.readFileSync(mentionsPath)),
        }),
      );
    }

    const toolFilterTemplate = path.join(configRoot, "tool-filter.js.in");
    if (
      fs.existsSync(toolFilterTemplate) &&
      fs.statSync(toolFilterTemplate).isFile()
    ) {
      configurations.push(
        buildOpencodeToolFilter(configRoot, opencodeConfigDir),
      );
    }

    const modelsPath = path.join(
      privateRepoRoot,
      "config",
      "pstack",
      "models.md",
    );
    let emitPstackAgents = false;
    if (fs.existsSync(modelsPath) && fs.statSync(modelsPath).isFile()) {
      const entries = parseModelEntries(fs.readFileSync(modelsPath));
      const seats = new Map<
        string,
        { readonly ref: string; readonly roles: Array<string> }
      >();
      let workerRef: string | null | undefined;
      const opusByEffort = new Map<EffortLevel, string>();
      for (const entry of entries) {
        if (entry.section !== "opencode") continue;
        const worker =
          entry.role === "swarm workers" && workerRef === undefined;
        if (entry.model === "auto" || entry.model === "inherit-parent") {
          if (worker) workerRef = null;
          continue;
        }
        const { harness, slug } = resolveModelTarget(
          entry.section,
          entry.model,
        );
        if (harness === "antigravity") {
          continue;
        }
        const seatName = `pstack-${portableProjectionId(`${slug}-${entry.effort}`, label)}`;
        const ref = formatOpencodeModel(entry.model, entry.effort);
        const existing = seats.get(seatName);
        if (existing === undefined) {
          seats.set(seatName, { ref, roles: [entry.role] });
        } else {
          existing.roles.push(entry.role);
        }
        if (worker) workerRef = ref;
        if (harness === "claude-code" && slug === "opus") {
          opusByEffort.set(entry.effort, ref);
        }
      }
      if (seats.size > 0 || workerRef === null) {
        if (!base.packages.some((pkg) => pkg.name === "pstack")) {
          throw new ProjectionError({
            message:
              "OpenCode pstack seats need the pstack package exported to OpenCode",
          });
        }
        emitPstackAgents = true;
        const potetoSys = `{file:${toPosixPath(path.join(destination, "agents", "poteto-agent.md"))}}`;
        const sickoSys = `{file:${toPosixPath(path.join(destination, "agents", "comment-sicko.md"))}}`;
        for (const [seatName, { ref, roles }] of seats.entries()) {
          fields.push([
            ["agents", seatName],
            {
              description: `pstack poteto-agent on ${ref}. Spawn it for the pstack roles ${roles.map((r) => `\`${r}\``).join(", ")}, as ~/.config/pstack/models.md routes them under ## opencode.`,
              mode: "subagent",
              model: ref,
              system: potetoSys,
            },
          ]);
        }
        const defaultRef =
          workerRef === undefined
            ? EFFORT_ORDER.map((effort) => opusByEffort.get(effort)).find(
                (ref) => ref !== undefined,
              )
            : workerRef;
        if (defaultRef !== undefined) {
          fields.push([
            ["agents", "comment-sicko"],
            {
              description:
                "pstack comment-sicko, which the no-comments skill spawns to find comments and workaround code to delete.",
              mode: "subagent",
              ...(defaultRef === null ? {} : { model: defaultRef }),
              system: sickoSys,
            },
          ]);
          for (const name of ["general", "explore"]) {
            const key = ["agents", name, "model"];
            fields.push(
              defaultRef === null ? [key, null, "remove"] : [key, defaultRef],
            );
          }
        }
      }
    }

    configurations.unshift(
      ConfigurationItem.JsonConfiguration({
        name: "opencode",
        destination: opencodeJsonDest,
        fields,
      }),
    );

    const jsoncPath = path.join(path.dirname(destination), "opencode.jsonc");
    if (fs.existsSync(jsoncPath)) {
      configurations.push(
        ConfigurationItem.BlockedConfiguration({
          name: "opencode-jsonc",
          destination: jsoncPath,
          reason:
            "OpenCode opencode.jsonc exists; review its migration before adopting JSON fields",
        }),
      );
    } else if (!adopted && fs.existsSync(opencodeJsonDest)) {
      const checkedKeys = new Set([
        "skills",
        "permissions",
        "policies",
        "plugins",
      ]);
      const current = readFields(
        fs.readFileSync(opencodeJsonDest),
        fields.map(([fp]) => fp),
        "json",
      );
      const conflicts = fields.flatMap(([fp, desired]) => {
        const key = fp[0];
        return fp.length === 1 &&
          key !== undefined &&
          checkedKeys.has(key) &&
          isUnreviewedArray(
            current.get(fieldPathKey(fp))?.value,
            desired,
            retained[key],
          )
          ? [key]
          : [];
      });
      if (conflicts.length > 0) {
        configurations.push(
          ConfigurationItem.BlockedConfiguration({
            name: "opencode-adoption",
            destination: opencodeJsonDest,
            reason: `OpenCode arrays need reviewed retain entries before adoption: ${conflicts.join(", ")}`,
          }),
        );
      }
    }

    const reserved = new Set<string>([
      ...Object.keys(base.selected.loose),
      ...collectReservedSkillNames([
        path.join(roots.claudeHome, "skills"),
        path.join(roots.agentsHome, "skills"),
        path.join(path.dirname(destination), "skills"),
      ]),
    ]);
    const sortedReserved = [...reserved].sort();
    const intent = canonicalJsonDigest({
      renderer: 2,
      ...selectionFingerprint(base, rawSettings),
      fields,
      reserved: sortedReserved,
    });

    return {
      kind,
      packages: base.packages,
      loose: base.loose,
      destination,
      intent,
      skills: base.exports,
      configurations,
      unsupported: base.unsupported,
      reserved: sortedReserved,
      nativeReserved: [],
      emitPstackAgents,
    };
  }

  // Antigravity adapter
  const retained = isPlainRecord(rawSettings["retain"])
    ? rawSettings["retain"]
    : {};
  const retainedEntries: ReadonlyArray<unknown> = Array.isArray(
    retained["entries"],
  )
    ? retained["entries"]
    : [];
  const geminiHome = path.join(roots.home, ".gemini");
  const configDir = path.join(geminiHome, "config");
  const destination = path.join(configDir, "dotfiles");

  const skillsFields: Array<FieldEntry> = [
    [
      ["entries"],
      [...retainedEntries, { path: path.join(destination, "skills") }],
    ],
  ];
  const retainedInherits: ReadonlyArray<unknown> | null = Array.isArray(
    retained["inherits"],
  )
    ? retained["inherits"]
    : null;
  if (retainedInherits !== null) {
    skillsFields.push([["inherits"], [...retainedInherits]]);
  }
  const skillsDest = path.join(configDir, "skills.json");
  const configurations: Array<ConfigurationItem> = [
    ConfigurationItem.JsonConfiguration({
      name: "antigravity-skills",
      destination: skillsDest,
      fields: skillsFields,
    }),
  ];

  if (!adopted && fs.existsSync(skillsDest)) {
    const current = readFields(
      fs.readFileSync(skillsDest),
      [["entries"], ["inherits"]],
      "json",
    );
    const fieldMap = new Map(
      skillsFields.map(([fp, val]) => [fieldPathKey(fp), val]),
    );
    const conflicts = ["entries", "inherits"].filter((k) =>
      isUnreviewedArray(
        current.get(fieldPathKey([k]))?.value,
        fieldMap.get(fieldPathKey([k])),
        retained[k],
      ),
    );
    if (conflicts.length > 0) {
      configurations.push(
        ConfigurationItem.BlockedConfiguration({
          name: "antigravity-skills-adoption",
          destination: skillsDest,
          reason: `Antigravity skills.json arrays need reviewed retain entries before adoption: ${conflicts.join(", ")}`,
        }),
      );
    }
  }

  if (base.selected.rules !== null) {
    configurations.push(
      ConfigurationItem.FileConfiguration({
        name: "antigravity-rules",
        destination: path.join(geminiHome, "AGENTS.md"),
        data: base.selected.rules.text,
      }),
    );
  }

  const excludedT3ProfileHashes = new Set(
    excludeT3Instances.map((instanceId) =>
      crypto.createHash("sha256").update(instanceId, "utf8").digest("hex"),
    ),
  );
  const profilesRoot = path.join(
    roots.home,
    ".t3",
    "userdata",
    "providers",
    "antigravity",
  );
  // Python's sorted(glob('*/config')) orders paths by their parts, so by profile name here.
  const profileConfigs =
    statKind(profilesRoot) === "directory"
      ? fs
          .readdirSync(profilesRoot)
          .filter((name) => !excludedT3ProfileHashes.has(name))
          .sort(compareCodeUnits)
          .map((name) => path.join(profilesRoot, name, "config"))
          .filter((cfg) => statKind(cfg) === "directory")
      : [];

  const profileItems: Array<ConfigurationItem> = [];
  const mcpList = Array.isArray(rawSettings["mcp"]) ? rawSettings["mcp"] : [];
  const serverKey = ["mcpServers", "cua-driver"];
  let server: FieldEntry | null = null;
  if (
    mcpList.includes("cua-driver") &&
    profileHasCapability(profile, "cua", true)
  ) {
    const cua = resolveCuaExecutable(roots, platform, kind, profile);
    const filtersPath = path.join(
      privateRepoRoot,
      "config",
      "mcp-tool-filters",
      "filters.json",
    );
    const filtersParsed: unknown = decodeJson(
      fs.readFileSync(filtersPath, "utf8"),
    );
    const excluded = isPlainRecord(filtersParsed)
      ? filtersParsed["cua_browser_tools"]
      : null;
    if (!isStringList(excluded)) {
      throw new ProjectionError({
        message:
          "Antigravity cua-driver exclusions must be a list of tool names",
      });
    }
    server = [
      serverKey,
      {
        command: cua.command,
        args: [...cua.args],
        env: cua.environment,
        disabledTools: [...excluded],
      },
    ];
  }
  const serverFile = (name: string, folder: string) => {
    const destination = path.join(folder, "mcp_config.json");
    const field =
      server ?? emptiedServer(rawSettings, roots, destination, serverKey);
    return field === null
      ? []
      : [
          ConfigurationItem.JsonConfiguration({
            name,
            destination,
            fields: [field],
          }),
        ];
  };
  configurations.push(...serverFile("antigravity-mcp", configDir));
  for (const profileCfg of profileConfigs) {
    profileItems.push(
      ...serverFile(
        `antigravity-t3-mcp-${path.basename(path.dirname(profileCfg))}`,
        profileCfg,
      ),
    );
  }

  if (
    isPlainRecord(rawSettings["cli_settings"]) &&
    Object.keys(rawSettings["cli_settings"]).length > 0
  ) {
    const cliFields = leafFields(rawSettings["cli_settings"]);
    if (cliFields.length === 0) {
      throw new ProjectionError({
        message:
          "Antigravity cli_settings must name at least one key when present",
      });
    }
    configurations.push(
      ConfigurationItem.JsonConfiguration({
        name: "antigravity-cli-settings",
        destination: path.join(geminiHome, "antigravity-cli", "settings.json"),
        fields: cliFields,
      }),
    );
  }

  if (rawSettings["hooks"] === true) {
    const hookTable = loadHookTableFromPrivateRepo(privateRepoRoot);
    const legacyHooksPath = path.join(configRoot, "hooks.json");
    const useHookTable = shouldUseHookTable(hookTable, legacyHooksPath);
    let rawLegacyHooks: Record<string, unknown> | null = null;
    if (!useHookTable) {
      if (statKind(legacyHooksPath) !== "file") {
        throw new ProjectionError({
          message:
            "Antigravity hooks require config/agent-env/hooks-table.json or config/antigravity/hooks.json",
        });
      }
      const rawHooks: unknown = decodeJson(
        fs.readFileSync(legacyHooksPath, "utf8"),
      );
      if (
        !isPlainRecord(rawHooks) ||
        Object.keys(rawHooks).length === 0 ||
        Object.entries(rawHooks).some(
          ([name, spec]) => name.length === 0 || !isPlainRecord(spec),
        )
      ) {
        throw new ProjectionError({
          message:
            "Antigravity hooks.json must be a non-empty object mapping hook names to objects",
        });
      }
      rawLegacyHooks = rawHooks;
    }
    const launcher = projectHookLauncher(
      "antigravity",
      configRoot,
      configDir,
      platform,
    );
    const launcherCmd =
      platform === "windows"
        ? `cmd /d /c call "${validateLauncherPath(launcher.destination, platform)}"`
        : `sh "${validateLauncherPath(posixPathForHost(launcher.destination), platform)}"`;
    let renderedFields: Array<FieldEntry>;
    if (useHookTable) {
      for (const hook of hookTable.hooks) {
        if (
          hook.harnesses.includes("antigravity") &&
          (hook.platforms === undefined || hook.platforms.includes(platform))
        ) {
          const rawCmd = hook.commands?.antigravity ?? hook.command;
          if (!HOOK_TABLE_LAUNCHER_CMD_RE.test(rawCmd)) {
            throw new ProjectionError({
              message: `Antigravity hook ${jsonText(hook.id)} in config/agent-env/hooks-table.json has unsupported command: ${jsonText(rawCmd)}`,
            });
          }
        }
      }
      let doc: RenderedAntigravityHooksDocument;
      try {
        doc = renderAntigravityHooksDocument(hookTable, {
          home: roots.home,
          platform,
          launcherCmd,
        });
      } catch (error) {
        throw new ProjectionError({
          message: `Cannot render Antigravity hooks from config/agent-env/hooks-table.json: ${errorMessage(error)}`,
        });
      }
      const keys = Object.keys(doc).sort();
      if (keys.length === 0) {
        throw new ProjectionError({
          message:
            "Antigravity hooks from config/agent-env/hooks-table.json produced no hook groups",
        });
      }
      renderedFields = keys.map((name) => [[name], doc[name]]);
    } else {
      const legacy = rawLegacyHooks ?? {};
      renderedFields = Object.keys(legacy)
        .sort()
        .map((name) => [
          [name],
          renderAntigravityHooks(legacy[name], launcherCmd),
        ]);
    }
    configurations.push(
      launcher,
      ConfigurationItem.JsonConfiguration({
        name: "antigravity-hooks",
        destination: path.join(configDir, "hooks.json"),
        fields: renderedFields,
      }),
    );
    for (const profileCfg of profileConfigs) {
      profileItems.push(
        ConfigurationItem.JsonConfiguration({
          name: `antigravity-t3-hooks-${path.basename(path.dirname(profileCfg))}`,
          destination: path.join(profileCfg, "hooks.json"),
          fields: renderedFields,
        }),
      );
    }
  }

  const nativeReserved = [
    ...collectReservedSkillNames([
      path.join(configDir, "skills"),
      path.join(geminiHome, "antigravity-cli", "skills"),
    ]),
  ].sort();
  const reserved = [
    ...new Set([...Object.keys(base.selected.loose), ...nativeReserved]),
  ].sort();

  const intent = canonicalJsonDigest({
    renderer: 1,
    ...selectionFingerprint(base, rawSettings),
    configurations: configurations.map((item) => [
      item.name,
      item.destination,
      ConfigurationItem.$match(item, {
        FileConfiguration: (file): unknown => bytesDigest(file.data),
        BlockedConfiguration: (blocked) => blocked.reason,
        JsonConfiguration: (json) => json.fields,
        TomlConfiguration: (toml) => toml.fields,
        NpmrcConfiguration: (npmrc) => npmrc.fields,
      }),
    ]),
    reserved,
    native_reserved: nativeReserved,
  });

  return {
    kind,
    packages: base.packages,
    loose: base.loose,
    destination,
    intent,
    skills: base.exports,
    configurations: [...configurations, ...profileItems],
    unsupported: base.unsupported,
    reserved,
    nativeReserved,
    emitPstackAgents: false,
  };
}

function copyContainedPayload(
  source: string,
  destination: string,
  label: string,
): void {
  const resolvedSource = path.resolve(source);
  const skip = new Set([".git", "node_modules", "__pycache__"]);
  const checkLinks = (dir: string) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (skip.has(entry.name)) {
        continue;
      }
      const full = path.join(dir, entry.name);
      const st = fs.lstatSync(full);
      if (st.isSymbolicLink()) {
        const resolved = fs.realpathSync(full);
        if (
          fs.statSync(resolved).isDirectory() ||
          !isRelativeTo(resolved, resolvedSource)
        ) {
          throw new BuildError({
            message: `${label} payload link is not a contained file: ${full}`,
          });
        }
      } else if (st.isDirectory()) {
        checkLinks(full);
      }
    }
  };
  checkLinks(resolvedSource);
  fs.cpSync(resolvedSource, destination, {
    recursive: true,
    filter: (src) => !skip.has(path.basename(src)),
  });
}

function renderPstackAgentBody(
  sourcePath: string,
  payloadRoot: string,
): Uint8Array {
  const text = new TextDecoder("utf-8").decode(fs.readFileSync(sourcePath));
  const fm = parseSkillFrontmatter(text);
  const body = text.slice(fm.fullEnd).replace(/^\r?\n+/u, "");
  const rewritten = body.replace(
    /\]\((\.\.\/[^)\s]+)\)/gu,
    (_m, rel: string) =>
      `](${toPosixPath(path.join(payloadRoot, ...rel.slice(3).split("/")))})`,
  );
  return new TextEncoder().encode(rewritten);
}

/**
 * Materialise either an `opencode` or `antigravity` projection plan into
 * `destination` via one shared engine.
 */
export function materialiseProjection(options: {
  readonly plan: ProjectionPlan;
  readonly builder: PackageBuilder;
  readonly destination: string;
}): string {
  const { plan, builder, destination } = options;
  const label = plan.kind === "opencode" ? "OpenCode" : "Antigravity";

  if (
    plan.configurations.some((c) =>
      ConfigurationItem.$is("BlockedConfiguration")(c),
    )
  ) {
    throw new BuildError({
      message: `${label} configuration adoption is blocked`,
    });
  }
  if (fs.existsSync(destination)) {
    throw new BuildError({
      message: `${label} staging destination already exists: ${destination}`,
    });
  }

  const used = new Map<string, readonly [string, string]>();
  const nativeFold = new Set(plan.nativeReserved.map((n) => n.toLowerCase()));
  for (const name of plan.reserved) {
    const key = name.toLowerCase();
    if (used.has(key)) {
      throw new BuildError({
        message: `${label} native skill ID collision: ${name}`,
      });
    }
    used.set(key, [nativeFold.has(key) ? "native" : "loose", name]);
  }

  const records: Array<Record<string, unknown>> = [];
  const wrappers: Array<readonly [string, Uint8Array]> = [];
  const payloads: Array<readonly [string, string, Digest]> = [];
  const agents = new Map<string, Uint8Array>();

  const addWrapper = (
    identity: string,
    pkgName: string,
    skillName: string,
    sourceSkillMd: string,
    mode: SkillMode | null,
    digest: Digest,
    relativePosix: string,
  ) => {
    const key = identity.toLowerCase();
    const existing = used.get(key);
    if (
      existing !== undefined &&
      (existing[0] !== pkgName || existing[1] !== skillName)
    ) {
      throw new BuildError({
        message: `${label} skill ID collision: ${identity}`,
      });
    }
    used.set(key, [pkgName, skillName]);
    if (mode === "off") {
      return;
    }
    const { description, implicit } = readSkillPolicyMetadata(
      sourceSkillMd,
      mode,
      {
        label,
        readSidecar: true,
        checkOpencodeKey: plan.kind === "opencode",
      },
    );
    const targetPosix = toPosixPath(
      path.join(plan.destination, ...relativePosix.split("/")),
    );
    const header: Record<string, unknown> =
      plan.kind === "opencode"
        ? {
            name: identity,
            description,
            "disable-model-invocation": !implicit,
            metadata: { "opencode/autoinvoke": implicit },
          }
        : implicit
          ? { name: identity, description }
          : {
              name: identity,
              description,
              "disable-model-invocation": true,
            };
    const suffix =
      plan.kind === "opencode"
        ? `This is the reviewed ${pkgName}:${skillName} skill, not a native OpenCode plugin.\n`
        : `This is the reviewed ${pkgName}:${skillName} skill.\n`;
    const body =
      `Read the complete skill at ${targetPosix} before acting. ` +
      `Resolve its relative references from that file's directory. ${suffix}`;
    const data = new TextEncoder().encode(
      `---\n${dumpSimpleYaml(header)}---\n${body}`,
    );
    wrappers.push([identity, data]);
    records.push({
      package: pkgName,
      skill: skillName,
      id: identity,
      mode,
      implicit,
      source: relativePosix,
      lock: digest,
      wrapper_digest: bytesDigest(data),
    });
  };

  for (const pkg of plan.packages) {
    const built = builder.codex(pkg);
    const effective = builder.effective(pkg, built);
    const paths = discoverOverlaySkillPaths(effective);
    const required = plan.skills
      .filter((s) => s.packageName === pkg.name && s.mode !== "off")
      .map((s) => s.sourceSkill);
    const missing = required.filter((s) => !(s in paths)).sort();
    if (missing.length > 0) {
      throw new BuildError({
        message: `${pkg.name}: missing selected ${label} skills: ${missing.join(", ")}`,
      });
    }
    const relativeRoot = `payload/${portableProjectionId(pkg.name, label)}`;
    if (payloads.some(([, prev]) => prev === relativeRoot)) {
      throw new BuildError({
        message: `${label} package payload ID collision: ${pkg.name}`,
      });
    }
    payloads.push([
      effective,
      relativeRoot,
      builder.roots.treeDigestSync(effective),
    ]);

    if (plan.emitPstackAgents && pkg.name === "pstack") {
      for (const agentName of PSTACK_AGENTS) {
        const defPath = path.join(effective, "agents", `${agentName}.md`);
        if (!fs.existsSync(defPath) || !fs.statSync(defPath).isFile()) {
          throw new BuildError({
            message: `pstack: missing the agent definition OpenCode runs: agents/${agentName}.md`,
          });
        }
        agents.set(
          agentName,
          renderPstackAgentBody(
            defPath,
            path.join(plan.destination, ...relativeRoot.split("/")),
          ),
        );
      }
    }

    const modeBySkill = new Map<string, SkillMode | null>();
    for (const s of plan.skills) {
      if (s.packageName === pkg.name) {
        modeBySkill.set(s.sourceSkill, s.mode);
      }
    }
    const resolvedEff = path.resolve(effective);
    for (const skillName of Object.keys(paths).sort()) {
      const skillPath = paths[skillName];
      if (skillPath === undefined) {
        continue;
      }
      const rel = `${relativeRoot}/${toPosixPath(path.relative(resolvedEff, path.resolve(skillPath)))}`;
      addWrapper(
        portableProjectionId(`${pkg.name}-${skillName}`, label),
        pkg.name,
        skillName,
        skillPath,
        modeBySkill.get(skillName) ?? null,
        built.digest,
        rel,
      );
    }
  }

  for (const exp of plan.loose) {
    if (exp.mode === "off") {
      continue;
    }
    let tree: string;
    if (EntrySource.$is("LocalSource")(exp.skill.source)) {
      tree = builder.local(exp.skill.visibility, exp.skill.source, "agents");
    } else {
      const privateRoot = builder.setup.roots.privateRoot;
      const snapDigest = exp.skill.source.snapshots["agents"];
      if (privateRoot === null || snapDigest === undefined) {
        throw new BuildError({
          message: `${exp.skill.name}: missing private snapshot`,
        });
      }
      tree = resolveChildPath(
        path.join(privateRoot, "snapshots"),
        snapDigest.slice(7),
      );
    }
    if (builder.roots.treeDigestSync(tree) !== exp.digest) {
      throw new BuildError({
        message: `${exp.skill.name}: ${label} loose skill source differs from its lock`,
      });
    }
    const skillMd = path.join(tree, "SKILL.md");

    if (plan.kind === "opencode") {
      const { implicit } = readSkillPolicyMetadata(skillMd, exp.mode, {
        label,
        readSidecar: true,
        checkOpencodeKey: true,
      });
      const native = readSkillPolicyMetadata(skillMd, null, {
        label,
        readSidecar: false,
        checkOpencodeKey: true,
      }).implicit;
      if (implicit === native) {
        records.push({
          package: "loose",
          skill: exp.skill.name,
          id: exp.skill.name,
          mode: exp.mode,
          implicit,
          lock: exp.digest,
          native: path.join(
            builder.roots.agentsHome,
            "skills",
            exp.skill.name,
            "SKILL.md",
          ),
        });
        continue;
      }
    } else if (nativeFold.has(exp.skill.name.toLowerCase())) {
      throw new BuildError({
        message: `${label} native skill ID collision: ${exp.skill.name}`,
      });
    }

    const relativeDir = `payload/loose/${portableProjectionId(exp.skill.name, label)}`;
    payloads.push([tree, relativeDir, exp.digest]);
    used.delete(exp.skill.name.toLowerCase());
    addWrapper(
      exp.skill.name,
      "loose",
      exp.skill.name,
      skillMd,
      exp.mode,
      exp.digest,
      `${relativeDir}/SKILL.md`,
    );
  }

  fs.mkdirSync(path.join(destination, "skills"), { recursive: true });
  for (const [tree, relativeDir, digest] of payloads) {
    const destSub = path.join(destination, ...relativeDir.split("/"));
    copyContainedPayload(tree, destSub, label);
    if (builder.roots.treeDigestSync(destSub) !== digest) {
      throw new BuildError({
        message: `${label} payload changed while copying: ${relativeDir}`,
      });
    }
  }
  for (const [identity, data] of wrappers) {
    const destFile = path.join(destination, "skills", identity, "SKILL.md");
    fs.mkdirSync(path.dirname(destFile), { recursive: true });
    fs.writeFileSync(destFile, data);
  }
  if (agents.size > 0) {
    fs.mkdirSync(path.join(destination, "agents"), { recursive: true });
    for (const [name, data] of agents.entries()) {
      fs.writeFileSync(path.join(destination, "agents", `${name}.md`), data);
    }
  }
  const projectionReceipt = {
    schema: 1,
    intent: plan.intent,
    skills: records,
    payloads: payloads.map(([, rel, digest]) => ({ path: rel, digest })),
    unsupported: plan.unsupported,
  };
  fs.writeFileSync(
    path.join(destination, "projection.json"),
    stringifyCanonicalJson(projectionReceipt),
    "utf8",
  );
  return destination;
}
