import * as fs from "node:fs";
import * as fsp from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { decodeJson, encodeCanonicalJson } from "@dotfiles/platform";
import type {
  DigestCache,
  FileDigestCache,
  SnapshotOptions,
} from "@dotfiles/platform";
import { Data, Effect, Schema } from "effect";
import { STEPS, stopText } from "./stop-steps.ts";
import { which } from "./which.ts";

export const COMMIT_PATTERN = /^[0-9a-f]{40}$/u;
export const DIGEST_PATTERN = /^sha256:[0-9a-f]{64}$/u;

export const CommitSchema = Schema.String.pipe(
  Schema.check(Schema.isPattern(COMMIT_PATTERN)),
);
export type Commit = typeof CommitSchema.Type;

export const DigestSchema = Schema.String.pipe(
  Schema.check(Schema.isPattern(DIGEST_PATTERN)),
);
export type Digest = typeof DigestSchema.Type;

export type EntryName = string;
export type RepoName = string;

export const HostSchema = Schema.Literals(["codex", "claude"]);
export type Host = typeof HostSchema.Type;
export const ALL_HOSTS: ReadonlyArray<Host> = ["codex", "claude"];

export const PlatformSchema = Schema.Literals(["macos", "linux", "windows"]);
export type Platform = typeof PlatformSchema.Type;

export function isPlatform(value: unknown): value is Platform {
  return value === "macos" || value === "linux" || value === "windows";
}

export const DeviceListSchema = Schema.Literals([
  "macos",
  "wsl",
  "linux",
  "windows",
]);
export type DeviceList = typeof DeviceListSchema.Type;

export function isDeviceList(value: unknown): value is DeviceList {
  return (
    value === "macos" ||
    value === "wsl" ||
    value === "linux" ||
    value === "windows"
  );
}

export const SkillModeSchema = Schema.Literals(["off", "explicit", "on"]);
export type SkillMode = typeof SkillModeSchema.Type;
export const ALL_SKILL_MODES: ReadonlyArray<SkillMode> = [
  "off",
  "explicit",
  "on",
];

export function isSkillMode(value: unknown): value is SkillMode {
  return value === "off" || value === "explicit" || value === "on";
}

export const SurfaceSchema = Schema.Literals([
  "marketplace",
  "plugin",
  "tree",
  "skill",
  "agent",
  "hook",
  "loose_skill",
  "rules",
]);
export type Surface = typeof SurfaceSchema.Type;
export const ALL_SURFACES: ReadonlyArray<Surface> = [
  "marketplace",
  "plugin",
  "tree",
  "skill",
  "agent",
  "hook",
  "loose_skill",
  "rules",
];

export const SURFACE_ORDER: Readonly<Record<Surface, number>> = {
  marketplace: 1,
  plugin: 2,
  tree: 3,
  skill: 5,
  agent: 6,
  hook: 7,
  loose_skill: 8,
  rules: 9,
};

export const NoteKindSchema = Schema.Literals([
  "unavailable",
  "dormant",
  "residue",
  "unmodeled",
  "device-local",
]);
export type NoteKind = typeof NoteKindSchema.Type;
export const ALL_NOTE_KINDS: ReadonlyArray<NoteKind> = [
  "unavailable",
  "dormant",
  "residue",
  "unmodeled",
  "device-local",
];

export const PRIMARY_RUNTIME = "openai-primary-runtime";
export const CATALOGS: Readonly<Record<Host, ReadonlySet<string>>> = {
  codex: new Set([
    "openai-bundled",
    PRIMARY_RUNTIME,
    "openai-curated",
    "openai-curated-remote",
  ]),
  claude: new Set(["claude-plugins-official", "anthropic-plugin-directory"]),
};
export const ENGINE_MARKETPLACE: Readonly<Record<Host, string>> = {
  codex: "personal",
  claude: "personal-collections",
};
export const ALIGNED_MARKETPLACE = "codex-aligned";
export const ANTHROPIC_SKILLS = "anthropic-skills";

export const GIT_BASE_ARGS: ReadonlyArray<string> = [
  "git",
  "-c",
  "core.autocrlf=false",
  "-c",
  "core.eol=lf",
];

const GENERATED: ReadonlyArray<readonly [string, string]> = [
  ["codex_home", "agents/*.toml"],
  ["tree", ".claude-plugin/codex-alignment.json"],
  ["tree", ".codex-plugin/upstream.json"],
  ["tree", ".claude-plugin/upstream.json"],
];

const TOKEN_PATH_RE =
  /(\{(?:engine|codex_home|claude_home|agents_home|home)\})([^\s"'`<>|,;()[\]{}]*)/gu;
const SKIPPED_PARTS = new Set([
  ".in_use",
  "node_modules",
  ".git",
  "__pycache__",
]);

export class HostStateError extends Schema.TaggedError<
  HostStateError,
  { readonly brand: unique symbol }
>()("HostStateError", {
  message: Schema.String,
}) {}

export function isPlainRecord(
  value: unknown,
): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function getStringProp(
  record: Record<string, unknown>,
  key: string,
): string | undefined {
  const val = record[key];
  return typeof val === "string" ? val : undefined;
}

export function errorMessage(error: unknown): string {
  if (error instanceof Error) {
    return error.message;
  }
  if (isPlainRecord(error) && typeof error["message"] === "string") {
    return error["message"];
  }
  return String(error);
}

export function errorCode(error: unknown): string {
  if (isPlainRecord(error) && typeof error["code"] === "string") {
    return error["code"];
  }
  return "";
}

export function compareCodeUnits(a: string, b: string): number {
  const len = Math.min(a.length, b.length);
  for (let i = 0; i < len; i += 1) {
    const diff = a.charCodeAt(i) - b.charCodeAt(i);
    if (diff !== 0) {
      return diff;
    }
  }
  return a.length - b.length;
}

export function parseCommit(text: unknown): Commit | undefined {
  if (typeof text !== "string" || !COMMIT_PATTERN.test(text)) {
    return undefined;
  }
  return text;
}

export function parseDigest(text: unknown): Digest | undefined {
  if (typeof text !== "string" || !DIGEST_PATTERN.test(text)) {
    return undefined;
  }
  return text;
}

export function bytesDigest(data: Uint8Array | string): Digest {
  const hasher = new Bun.CryptoHasher("sha256");
  hasher.update(data);
  return `sha256:${hasher.digest("hex")}`;
}

// JSON.stringify escapes lone surrogates and emits valid pairs as Unicode. An
// even number of backslashes before "u" spells literal text, not an escape.
const LONE_SURROGATE_ESCAPE =
  /(?<!\\)(?:\\\\)*\\u[dD][89a-fA-F][0-9a-fA-F]{2}/u;

/** RFC 8785 serialization at the lock and installation receipt boundary. */
export function stringifyCanonicalJson(value: unknown): string {
  const json = Effect.runSync(encodeCanonicalJson(value));
  if (LONE_SURROGATE_ESCAPE.test(json)) {
    throw new TypeError(
      "Lone surrogate cannot be serialized as canonical JSON",
    );
  }
  return json;
}

export function canonicalJsonDigest(value: unknown): Digest {
  return bytesDigest(stringifyCanonicalJson(value));
}

export function cloneUrl(raw: string): string {
  const text = raw.trim().replace(/\/+$/u, "");
  const match =
    /^(?:https:\/\/github\.com\/|git@github\.com:)?([\w.-]+)\/([\w.-]+?)(?:\.git)?(?:\/tree\/.*)?$/u.exec(
      text,
    );
  const slashCount = (text.match(/\//gu) ?? []).length;
  if (
    match !== null &&
    (text.startsWith("https://github.com/") ||
      text.startsWith("git@github.com:") ||
      slashCount === 1)
  ) {
    return `https://github.com/${match[1] ?? ""}/${match[2] ?? ""}.git`;
  }
  return text;
}

export function nativePlatform(): Platform {
  if (process.platform === "win32") {
    return "windows";
  }
  if (process.platform === "darwin") {
    return "macos";
  }
  return "linux";
}

export function isWslHost(): boolean {
  return (
    nativePlatform() === "linux" &&
    os.release().toLowerCase().includes("microsoft")
  );
}

export function deviceListOf(platform: Platform, wsl: boolean): DeviceList {
  if (wsl) {
    return "wsl";
  }
  return platform;
}

export function toPosixPath(value: string): string {
  return value.replaceAll("\\", "/");
}

function globSegmentMatches(segment: string, pattern: string): boolean {
  const escaped = pattern.replace(/[.+^${}()|[\]\\]/gu, "\\$&");
  const regexStr = `^${escaped.replaceAll("*", ".*").replaceAll("?", ".")}$`;
  return new RegExp(regexStr, "u").test(segment);
}

function matchesPattern(relative: string, pattern: string): boolean {
  const parts = relative.split("/").filter((part) => part.length > 0);
  const wanted = pattern.split("/").filter((part) => part.length > 0);
  if (parts.length !== wanted.length) {
    return false;
  }
  return parts.every((part, idx) =>
    globSegmentMatches(part, wanted[idx] ?? ""),
  );
}

function expandLeadingTilde(value: string): string {
  if (value === "~") {
    return os.homedir();
  }
  if (value.startsWith("~/") || value.startsWith("~\\")) {
    return path.join(os.homedir(), value.slice(2));
  }
  return value;
}

export function isRelativeTo(candidate: string, base: string): boolean {
  const rel = path.relative(path.resolve(base), path.resolve(candidate));
  return (
    rel === "" ||
    (rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel))
  );
}

function isSymlinkEntry(targetPath: string): boolean {
  const stat = fs.lstatSync(targetPath, { throwIfNoEntry: false });
  return stat !== undefined && stat.isSymbolicLink();
}

export function refuseLinkedAgentHomes(
  env: Readonly<Record<string, string | undefined>> = process.env,
): Effect.Effect<void, HostStateError> {
  return Effect.try({
    try: () => {
      const checks: ReadonlyArray<readonly [string, string]> = [
        ["CODEX_HOME", "config.toml"],
        ["CLAUDE_CONFIG_DIR", "settings.json"],
      ];
      for (const [variable, configName] of checks) {
        const value = env[variable];
        if (value === undefined || value === "") {
          continue;
        }
        const root = path.resolve(expandLeadingTilde(value));
        const target = path.join(root, configName);
        const rootIsLink = isSymlinkEntry(root);
        const targetIsLink = isSymlinkEntry(target);
        if (rootIsLink || targetIsLink) {
          const linked = targetIsLink ? target : root;
          throw new Error(
            stopText({
              problem: `${variable}=${root} is a linked shadow profile (${linked} is a symlink)`,
              step: STEPS.canonicalHome(),
            }),
          );
        }
      }
    },
    catch: (error) => new HostStateError({ message: errorMessage(error) }),
  });
}

export function nativeCliEnvironment(
  base?: Readonly<Record<string, string | undefined>>,
): Record<string, string> {
  const source = base ?? process.env;
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(source)) {
    if (v !== undefined) {
      env[k] = v;
    }
  }
  if (process.platform === "win32" && !env["PATHEXT"]) {
    env["PATHEXT"] = ".COM;.EXE;.BAT;.CMD";
  }
  const rawCount = env["GIT_CONFIG_COUNT"] ?? "0";
  const parsedCount = Number.parseInt(rawCount, 10);
  const count = Number.isNaN(parsedCount) ? 0 : parsedCount;
  if (count < 0) {
    throw new RangeError("GIT_CONFIG_COUNT cannot be negative");
  }
  env[`GIT_CONFIG_KEY_${String(count)}`] = "core.autocrlf";
  env[`GIT_CONFIG_VALUE_${String(count)}`] = "false";
  env[`GIT_CONFIG_KEY_${String(count + 1)}`] = "core.eol";
  env[`GIT_CONFIG_VALUE_${String(count + 1)}`] = "lf";
  env["GIT_CONFIG_COUNT"] = String(count + 2);
  return env;
}

export interface DeviceRootsConfig {
  readonly home: string;
  readonly codexHome: string;
  readonly claudeHome: string;
  readonly agentsHome: string;
  readonly engine: string;
}

function configuredHome(
  variable: string,
  explicitHome: string | undefined,
  env: Readonly<Record<string, string | undefined>>,
): string | undefined {
  const value = env[variable];
  if (
    value !== undefined &&
    value !== "" &&
    (explicitHome === undefined ||
      path.resolve(explicitHome) === path.resolve(os.homedir()))
  ) {
    return path.resolve(expandLeadingTilde(value));
  }
  return undefined;
}

/** Whether a tree digest covers the file at this path. */
export function countsInTree(relative: string): boolean {
  const parts = relative.split("/");
  return (
    parts.at(-1) !== ".orphaned_at" &&
    !parts.some((part) => SKIPPED_PARTS.has(part))
  );
}

interface CollectedTreeFile {
  readonly relative: string;
  readonly fullPath: string;
  readonly stat?: fs.BigIntStats | undefined;
}

function statBigInt(targetPath: string): fs.BigIntStats {
  return fs.statSync(targetPath, { bigint: true });
}

function collectTreeFiles(
  root: string,
  includeStat = false,
): ReadonlyArray<CollectedTreeFile> {
  const out: Array<CollectedTreeFile> = [];
  if (!fs.existsSync(root)) {
    return out;
  }

  const visit = (dir: string, relPrefix: string) => {
    let entries: Array<fs.Dirent>;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch (error) {
      const code = errorCode(error);
      if (code === "EACCES" || code === "EPERM") {
        throw new Error(`Cannot read ${dir}: ${errorMessage(error)}`);
      }
      throw error;
    }
    entries.sort((a, b) => compareCodeUnits(a.name, b.name));
    for (const entry of entries) {
      if (SKIPPED_PARTS.has(entry.name)) {
        continue;
      }
      const fullPath = path.join(dir, entry.name);
      const relative =
        relPrefix === "" ? entry.name : `${relPrefix}/${entry.name}`;
      if (entry.isSymbolicLink()) {
        try {
          const targetStat = statBigInt(fullPath);
          if (targetStat.isFile() && entry.name !== ".orphaned_at") {
            out.push(
              includeStat
                ? { relative, fullPath, stat: targetStat }
                : { relative, fullPath },
            );
          }
        } catch {
          // Broken symlink: skipped like Python Path.is_file()
        }
        continue;
      }
      if (entry.isDirectory()) {
        visit(fullPath, relative);
      } else if (entry.isFile() && entry.name !== ".orphaned_at") {
        out.push(
          includeStat
            ? { relative, fullPath, stat: statBigInt(fullPath) }
            : { relative, fullPath },
        );
      }
    }
  };

  visit(root, "");
  return out;
}

// The historical spelling of paths in backup indexes, home-file delivery records,
// and the runtime pin's TOML. These serialized strings are not hashed.
export function escapeJsonNonAscii(jsonText: string): string {
  let out = "";
  for (let i = 0; i < jsonText.length; i += 1) {
    const code = jsonText.charCodeAt(i);
    if (code >= 0x7f) {
      out += `\\u${code.toString(16).padStart(4, "0")}`;
    } else {
      out += jsonText[i] ?? "";
    }
  }
  return out;
}

function computeTreeDigest(
  roots: DeviceRoots,
  rootDir: string,
  options?: {
    readonly cache?: typeof DigestCache.Service | undefined;
    readonly snapshotOptions?: SnapshotOptions | undefined;
  },
): Effect.Effect<Digest, HostStateError> {
  return Effect.gen(function* () {
    const resolvedRoot = path.resolve(rootDir);
    const files = yield* Effect.try({
      try: () => collectTreeFiles(resolvedRoot),
      catch: (error) => new HostStateError({ message: errorMessage(error) }),
    });

    const generatedFiles: Array<{
      readonly relative: string;
      readonly fullPath: string;
    }> = [];
    const plainFiles: Array<{
      readonly relative: string;
      readonly fullPath: string;
    }> = [];

    for (const file of files) {
      const isGen = GENERATED.some(
        ([anchor, pattern]) =>
          anchor === "tree" && matchesPattern(file.relative, pattern),
      );
      if (isGen) {
        generatedFiles.push(file);
      } else {
        plainFiles.push(file);
      }
    }

    const digests: Record<string, string> = {};

    if (options?.cache !== undefined && plainFiles.length > 0) {
      const hashed = yield* options.cache
        .hashFiles(
          plainFiles.map((entry) => entry.fullPath),
          options.snapshotOptions,
        )
        .pipe(
          Effect.mapError(
            (error) =>
              new HostStateError({
                message: `Cannot digest tree ${resolvedRoot}: ${error.message}`,
              }),
          ),
        );
      for (const entry of plainFiles) {
        const item = hashed.get(entry.fullPath);
        if (item === undefined) {
          return yield* new HostStateError({
            message: `DigestCache omitted ${entry.fullPath}`,
          });
        }
        digests[entry.relative] = item.sha256;
      }
    } else {
      for (const entry of plainFiles) {
        const data = yield* Effect.tryPromise({
          try: (signal) => fsp.readFile(entry.fullPath, { signal }),
          catch: (error) =>
            new HostStateError({
              message: `Cannot read ${entry.fullPath}: ${errorMessage(error)}`,
            }),
        });
        const hasher = new Bun.CryptoHasher("sha256");
        hasher.update(
          new Uint8Array(data.buffer, data.byteOffset, data.byteLength),
        );
        digests[entry.relative] = hasher.digest("hex");
      }
    }

    for (const entry of generatedFiles) {
      const raw = yield* Effect.tryPromise({
        try: (signal) => fsp.readFile(entry.fullPath, { signal }),
        catch: (error) =>
          new HostStateError({
            message: `Cannot read ${entry.fullPath}: ${errorMessage(error)}`,
          }),
      });
      const bytes = new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength);
      const neutral = roots.neutralFileBytes(entry.relative, bytes);
      const hasher = new Bun.CryptoHasher("sha256");
      hasher.update(neutral);
      digests[entry.relative] = hasher.digest("hex");
    }

    return yield* Effect.try({
      try: () => canonicalJsonDigest(digests),
      catch: (error) => new HostStateError({ message: errorMessage(error) }),
    });
  });
}

export class DeviceRoots {
  readonly home: string;
  readonly codexHome: string;
  readonly claudeHome: string;
  readonly agentsHome: string;
  readonly engine: string;

  constructor(config: DeviceRootsConfig) {
    this.home = config.home;
    this.codexHome = config.codexHome;
    this.claudeHome = config.claudeHome;
    this.agentsHome = config.agentsHome;
    this.engine = config.engine;
  }

  static current(options?: {
    readonly home?: string | undefined;
    readonly engine?: string | undefined;
    readonly env?: Readonly<Record<string, string | undefined>> | undefined;
  }): DeviceRoots {
    const env = options?.env ?? process.env;
    const home = options?.home ?? os.homedir();
    const codexHome =
      configuredHome("CODEX_HOME", options?.home, env) ??
      path.join(home, ".codex");
    const claudeHome =
      configuredHome("CLAUDE_CONFIG_DIR", options?.home, env) ??
      path.join(home, ".claude");
    const agentsHome = path.join(home, ".agents");
    const engine = options?.engine ?? path.resolve(import.meta.dir, "../../..");
    return new DeviceRoots({ home, codexHome, claudeHome, agentsHome, engine });
  }

  installedEngine(): string | undefined {
    try {
      const registryPath = path.join(
        this.claudeHome,
        "plugins",
        "known_marketplaces.json",
      );
      const raw: unknown = decodeJson(fs.readFileSync(registryPath, "utf8"));
      if (!isPlainRecord(raw)) {
        return undefined;
      }
      const marketplace = raw[ENGINE_MARKETPLACE.claude];
      if (!isPlainRecord(marketplace)) {
        return undefined;
      }
      const source = marketplace["source"];
      if (!isPlainRecord(source)) {
        return undefined;
      }
      const sourcePath = getStringProp(source, "path");
      if (sourcePath === undefined || sourcePath.length === 0) {
        return undefined;
      }
      return path.resolve(path.dirname(sourcePath));
    } catch {
      return undefined;
    }
  }

  private tokenPairs(): ReadonlyArray<readonly [string, string]> {
    const map = new Map<string, string>();
    const entries: ReadonlyArray<readonly [string, string]> = [
      ["engine", this.engine],
      ["codex_home", this.codexHome],
      ["claude_home", this.claudeHome],
      ["agents_home", this.agentsHome],
      ["home", this.home],
    ];
    for (const [name, value] of entries) {
      const token = `{${name}}`;
      const spellings = [
        value,
        toPosixPath(value),
        value.replaceAll("\\", "\\\\"),
      ];
      for (const spelling of spellings) {
        if (!map.has(spelling)) {
          map.set(spelling, token);
        }
      }
    }
    return [...map.entries()].sort((a, b) => b[0].length - a[0].length);
  }

  neutralText(text: string): string {
    let result = text;
    for (const [spelling, token] of this.tokenPairs()) {
      result = result.replaceAll(spelling, token);
    }
    return result.replace(
      TOKEN_PATH_RE,
      (_match, token: string, rest: string) =>
        `${token}${rest.replaceAll("\\\\", "/").replaceAll("\\", "/")}`,
    );
  }

  neutralBytes(data: Uint8Array): Uint8Array {
    const text = new TextDecoder("utf-8", { fatal: false }).decode(data);
    return new TextEncoder().encode(this.neutralText(text));
  }

  neutralFileBytes(relative: string, data: Uint8Array): Uint8Array {
    if (!relative.endsWith(".json")) {
      return this.neutralBytes(data);
    }
    let parsed: unknown;
    try {
      parsed = decodeJson(new TextDecoder("utf-8").decode(data));
    } catch {
      return this.neutralBytes(data);
    }
    let changed = false;
    const walk = (item: unknown): unknown => {
      if (typeof item === "string") {
        const neutral = this.neutralText(item);
        if (neutral !== item) {
          changed = true;
        }
        return neutral;
      }
      if (Array.isArray(item)) {
        return item.map(walk);
      }
      if (isPlainRecord(item)) {
        const out: Record<string, unknown> = {};
        for (const [k, v] of Object.entries(item)) {
          out[k] = walk(v);
        }
        return out;
      }
      return item;
    };
    const walked = walk(parsed);
    if (!changed) {
      return data;
    }
    try {
      const serialized = Effect.runSync(encodeCanonicalJson(walked));
      return new TextEncoder().encode(serialized);
    } catch {
      return new TextEncoder().encode(JSON.stringify(walked));
    }
  }

  tokens(targetPath: string): string {
    for (const [spelling, token] of this.tokenPairs()) {
      if (
        targetPath === spelling ||
        targetPath.startsWith(`${spelling}/`) ||
        targetPath.startsWith(`${spelling}\\`)
      ) {
        return targetPath === spelling
          ? token
          : `${token}${toPosixPath(targetPath.slice(spelling.length))}`;
      }
    }
    return targetPath;
  }

  isGenerated(filePath: string): boolean {
    const resolved = path.resolve(filePath);
    for (const [anchor, pattern] of GENERATED) {
      if (anchor === "codex_home") {
        const root = path.resolve(this.codexHome);
        if (isRelativeTo(resolved, root)) {
          const rel = toPosixPath(path.relative(root, resolved));
          if (matchesPattern(rel, pattern)) {
            return true;
          }
        }
      }
    }
    return false;
  }

  fileDigest(filePath: string): Effect.Effect<Digest, HostStateError> {
    return Effect.tryPromise({
      try: async (signal) => {
        const buf = await fsp.readFile(filePath, { signal });
        const bytes = new Uint8Array(
          buf.buffer,
          buf.byteOffset,
          buf.byteLength,
        );
        const finalBytes = this.isGenerated(filePath)
          ? this.neutralFileBytes(path.basename(filePath), bytes)
          : bytes;
        return bytesDigest(finalBytes);
      },
      catch: (error) =>
        new HostStateError({
          message: `Cannot digest file ${filePath}: ${errorMessage(error)}`,
        }),
    });
  }

  treeDigest(
    rootDir: string,
    options?: {
      readonly cache?: typeof DigestCache.Service | undefined;
      readonly snapshotOptions?: SnapshotOptions | undefined;
    },
  ): Effect.Effect<Digest, HostStateError> {
    return computeTreeDigest(this, rootDir, options);
  }

  treeDigestSync(
    rootDir: string,
    cacheOptions?: {
      readonly cache: FileDigestCache;
      readonly full?: boolean | undefined;
      readonly nowNs: bigint;
    },
  ): Digest {
    const resolvedRoot = path.resolve(rootDir);
    const files = collectTreeFiles(resolvedRoot, cacheOptions !== undefined);
    const digests: Record<string, string> = {};
    for (const file of files) {
      const isGen = GENERATED.some(
        ([anchor, pattern]) =>
          anchor === "tree" && matchesPattern(file.relative, pattern),
      );
      if (!isGen && cacheOptions !== undefined && file.stat !== undefined) {
        if (cacheOptions.full !== true) {
          const hit = cacheOptions.cache.lookupCachedSync(
            file.fullPath,
            file.stat,
            cacheOptions.nowNs,
          );
          if (hit !== null) {
            digests[file.relative] = hit;
            continue;
          }
        }
        const raw = fs.readFileSync(file.fullPath);
        const bytes = new Uint8Array(
          raw.buffer,
          raw.byteOffset,
          raw.byteLength,
        );
        const hasher = new Bun.CryptoHasher("sha256");
        hasher.update(bytes);
        const hex = hasher.digest("hex");
        cacheOptions.cache.recordCachedSync(
          file.fullPath,
          file.stat,
          hex,
          cacheOptions.nowNs,
        );
        digests[file.relative] = hex;
        continue;
      }
      const raw = fs.readFileSync(file.fullPath);
      const bytes = new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength);
      const finalBytes = isGen
        ? this.neutralFileBytes(file.relative, bytes)
        : bytes;
      const hasher = new Bun.CryptoHasher("sha256");
      hasher.update(finalBytes);
      digests[file.relative] = hasher.digest("hex");
    }
    return canonicalJsonDigest(digests);
  }
}

export interface FactKey {
  readonly host: Host;
  readonly surface: Surface;
  readonly subject: string;
}

export function factKeyId(key: FactKey): string {
  return `${key.host}\0${key.surface}\0${key.subject}`;
}

export function compareFactKeys(a: FactKey, b: FactKey): number {
  const hostCmp = compareCodeUnits(a.host, b.host);
  if (hostCmp !== 0) {
    return hostCmp;
  }
  const surfCmp = SURFACE_ORDER[a.surface] - SURFACE_ORDER[b.surface];
  if (surfCmp !== 0) {
    return surfCmp;
  }
  return compareCodeUnits(a.subject, b.subject);
}

export type Pin = Data.TaggedEnum<{
  readonly Pinned: { readonly commit: Commit };
  readonly Released: { readonly version: string };
  readonly Unpinned: {};
}>;
export const Pin = Data.taggedEnum<Pin>();

export type FactValue = Data.TaggedEnum<{
  readonly GitMarketplace: {
    readonly url: string;
    readonly commit: Commit | null;
  };
  readonly CheckoutMarketplace: {
    readonly url: string;
    readonly commit: Commit;
  };
  readonly EngineMarketplace: { readonly plugins: ReadonlySet<string> };
  readonly PluginValue: {
    readonly enabled: boolean;
    readonly pin: Pin;
    readonly fileOn: boolean;
    readonly keptCurrent: boolean;
  };
  readonly SkillMode: { readonly mode: SkillMode };
  readonly TreeValue: { readonly digest: Digest };
  readonly FileValue: { readonly digest: Digest };
  readonly WorkingCopy: { readonly url: string; readonly within: string };
  readonly Approved: { readonly hooks: number };
  // openai-primary-runtime as a Linux device holds it: the bundle's version (null when runtime.json does
  // not say), whether Codex offers plugins from it, and why the copy is not simply at its version.
  readonly RuntimeCatalog: {
    readonly version: string | null;
    readonly registered: boolean;
    readonly problem: string;
  };
}>;
export const FactValue = Data.taggedEnum<FactValue>();

export function readEngineMarketplace(
  catalog: unknown,
): Extract<FactValue, { readonly _tag: "EngineMarketplace" }> | undefined {
  if (!isPlainRecord(catalog)) {
    return undefined;
  }
  const plugins = catalog["plugins"] ?? [];
  if (!Array.isArray(plugins)) {
    return undefined;
  }
  const names = new Set<string>();
  for (const item of plugins) {
    if (!isPlainRecord(item)) {
      return undefined;
    }
    const name = getStringProp(item, "name");
    if (name === undefined || names.has(name)) {
      return undefined;
    }
    names.add(name);
  }
  return FactValue.EngineMarketplace({ plugins: names });
}

const FOLDER_RE = /^(.+?)[+.-]notes\.([0-9]{8}T[0-9]{6}Z)\.([0-9a-f]{12})$/u;

function parseUtcStamp(stamp: string): number {
  const year = Number.parseInt(stamp.slice(0, 4), 10);
  const month = Number.parseInt(stamp.slice(4, 6), 10) - 1;
  const day = Number.parseInt(stamp.slice(6, 8), 10);
  const hour = Number.parseInt(stamp.slice(9, 11), 10);
  const minute = Number.parseInt(stamp.slice(11, 13), 10);
  const second = Number.parseInt(stamp.slice(13, 15), 10);
  return Date.UTC(year, month, day, hour, minute, second);
}

function formatUtcStamp(ms: number): string {
  const d = new Date(ms);
  const pad = (n: number) => String(n).padStart(2, "0");
  return (
    `${String(d.getUTCFullYear())}${pad(d.getUTCMonth() + 1)}${pad(d.getUTCDate())}` +
    `T${pad(d.getUTCHours())}${pad(d.getUTCMinutes())}${pad(d.getUTCSeconds())}Z`
  );
}

export function versionFolder(
  version: string,
  digest: string,
  now: Date,
  siblings: ReadonlyArray<string> = [],
): string {
  let maxMs = Math.floor(now.getTime() / 1000) * 1000;
  for (const name of siblings) {
    const match = FOLDER_RE.exec(name);
    if (match?.[2] !== undefined) {
      const nextMs = parseUtcStamp(match[2]) + 1000;
      if (nextMs > maxMs) {
        maxMs = nextMs;
      }
    }
  }
  const sep = version.includes("+") ? "." : "+";
  return `${version}${sep}notes.${formatUtcStamp(maxMs)}.${digest.slice(0, 12)}`;
}

export function namedFor(name: string, digest: string): boolean {
  const match = FOLDER_RE.exec(name);
  return match !== null && match[3] === digest.slice(0, 12);
}

/** When the sync named a version folder of its own, in milliseconds since the epoch, or null for any other name. */
export function folderTime(name: string): number | null {
  const stamp = FOLDER_RE.exec(name)?.[2];
  return stamp === undefined ? null : parseUtcStamp(stamp);
}

export function upstreamVersion(version: string): string {
  const match = FOLDER_RE.exec(version);
  return match?.[1] ?? version;
}

export function pinsEqual(a: Pin, b: Pin): boolean {
  return Pin.$match(a, {
    Pinned: (pa) => Pin.$is("Pinned")(b) && pa.commit === b.commit,
    Released: (ra) => Pin.$is("Released")(b) && ra.version === b.version,
    Unpinned: () => Pin.$is("Unpinned")(b),
  });
}

export function factValuesEqual(a: FactValue, b: FactValue): boolean {
  return FactValue.$match(a, {
    GitMarketplace: (va) =>
      FactValue.$is("GitMarketplace")(b) &&
      va.url === b.url &&
      va.commit === b.commit,
    CheckoutMarketplace: (va) =>
      FactValue.$is("CheckoutMarketplace")(b) &&
      va.url === b.url &&
      va.commit === b.commit,
    EngineMarketplace: (va) => {
      if (
        !FactValue.$is("EngineMarketplace")(b) ||
        va.plugins.size !== b.plugins.size
      ) {
        return false;
      }
      for (const p of va.plugins) {
        if (!b.plugins.has(p)) {
          return false;
        }
      }
      return true;
    },
    PluginValue: (va) =>
      FactValue.$is("PluginValue")(b) &&
      va.enabled === b.enabled &&
      va.fileOn === b.fileOn &&
      va.keptCurrent === b.keptCurrent &&
      pinsEqual(va.pin, b.pin),
    SkillMode: (va) => FactValue.$is("SkillMode")(b) && va.mode === b.mode,
    TreeValue: (va) => FactValue.$is("TreeValue")(b) && va.digest === b.digest,
    FileValue: (va) => FactValue.$is("FileValue")(b) && va.digest === b.digest,
    WorkingCopy: (va) =>
      FactValue.$is("WorkingCopy")(b) &&
      va.url === b.url &&
      va.within === b.within,
    Approved: (va) => FactValue.$is("Approved")(b) && va.hooks === b.hooks,
    RuntimeCatalog: (va) =>
      FactValue.$is("RuntimeCatalog")(b) &&
      va.version === b.version &&
      va.registered === b.registered &&
      va.problem === b.problem,
  });
}

export interface Fact {
  readonly key: FactKey;
  readonly value: FactValue;
  readonly entry: EntryName | null;
  readonly follows: FactKey | null;
}

export type FactSet = ReadonlyMap<string, Fact>;

export interface Note {
  readonly kind: NoteKind;
  readonly host: Host;
  readonly subject: string;
  readonly detail: string;
}

export type Detail = Data.TaggedEnum<{
  readonly InstallDetail: {
    readonly version: string;
    readonly root: string;
    readonly release: string | null;
    readonly url: string | null;
    readonly path: string | null;
    readonly hooks: number;
    readonly loaded: string | null;
  };
  readonly MarketplaceDetail: { readonly sparse: ReadonlyArray<string> };
  readonly FolderDetail: {
    readonly path: string;
    readonly url: string | null;
    readonly commit: Commit | null;
    readonly within: string | null;
  };
  readonly OffRows: { readonly names: ReadonlySet<string> };
}>;
export const Detail = Data.taggedEnum<Detail>();

export interface Unknown {
  readonly source: string;
  readonly reason: string;
  readonly surfaces: ReadonlySet<Surface>;
  readonly subjects: ReadonlySet<string> | null;
  readonly missingTree: FactKey | null;
  /** The answer depends on the account that the host is signed in to. A sync goes on without it. */
  readonly online: boolean;
}

/** Whether a sync writes nothing about this, because its state depends on the account that the host is signed in to. */
export const isLeftAlone = (
  observation: Observation | undefined,
  key: FactKey,
): boolean =>
  observation?.unknown.some(
    (unknown) =>
      unknown.online && unknownCovers(unknown, { key, follows: null }),
  ) === true;

/** isLeftAlone for each plugin of ~/.codex, by its identity. */
export const codexPluginLeftAlone =
  (observation: Observation | undefined) =>
  (identity: string): boolean =>
    isLeftAlone(observation, {
      host: "codex",
      surface: "plugin",
      subject: identity,
    });

export function unknownCovers(
  unknown: Unknown,
  fact: Pick<Fact, "key" | "follows">,
): boolean {
  if (!unknown.surfaces.has(fact.key.surface)) {
    return false;
  }
  if (unknown.subjects === null) {
    return true;
  }
  return (
    unknown.subjects.has(fact.key.subject) ||
    (fact.follows !== null && unknown.subjects.has(fact.follows.subject))
  );
}

export interface Observation {
  readonly host: Host;
  readonly version: string;
  readonly facts: FactSet;
  readonly offered: ReadonlySet<string>;
  readonly notes: ReadonlyArray<Note>;
  readonly unknown: ReadonlyArray<Unknown>;
  readonly details: ReadonlyMap<string, Detail>;
  /** Each plugin and marketplace that an entry in the app's own files names, whether or not the app still has it. */
  readonly named?: ReadonlySet<string> | undefined;
}

export interface ObserveRequest {
  readonly trees: ReadonlySet<string>;
  readonly skills: ReadonlySet<string>;
  readonly everything: boolean;
  readonly disables: ReadonlySet<string>;
  readonly remoteCatalogPlugins?: ReadonlySet<string> | undefined;
  readonly wantedRemotePlugins?: ReadonlySet<string> | undefined;
  readonly curatedCatalogPlugins?: ReadonlySet<string> | undefined;
}

export function requestOf(expected: FactSet): ObserveRequest {
  const trees = new Set<string>();
  const skills = new Set<string>();
  const disables = new Set<string>();
  const remoteCatalogPlugins = new Set<string>();
  const wantedRemotePlugins = new Set<string>();
  const curatedCatalogPlugins = new Set<string>();
  for (const fact of expected.values()) {
    if (fact.key.surface === "tree") {
      trees.add(fact.key.subject);
    } else if (fact.key.surface === "skill") {
      skills.add(fact.key.subject);
      if (FactValue.$is("SkillMode")(fact.value) && fact.value.mode === "off") {
        disables.add(fact.key.subject);
      }
    } else if (fact.key.host === "codex" && fact.key.surface === "plugin") {
      if (fact.key.subject.endsWith("@openai-curated-remote")) {
        remoteCatalogPlugins.add(fact.key.subject);
        if (FactValue.$is("PluginValue")(fact.value) && fact.value.enabled) {
          wantedRemotePlugins.add(fact.key.subject);
        }
      } else if (fact.key.subject.endsWith("@openai-curated")) {
        curatedCatalogPlugins.add(fact.key.subject);
      }
    }
  }
  return {
    trees,
    skills,
    everything: false,
    disables,
    remoteCatalogPlugins,
    wantedRemotePlugins,
    curatedCatalogPlugins,
  };
}

export function locateCli(
  envVar: string,
  binaryName: string,
  candidates: ReadonlyArray<string | undefined> = [],
  env: Readonly<Record<string, string | undefined>> = process.env,
): string | undefined {
  const override = env[envVar];
  if (override !== undefined && override !== "") {
    return fs.existsSync(override) && fs.statSync(override).isFile()
      ? override
      : undefined;
  }
  for (const candidate of candidates) {
    if (
      candidate !== undefined &&
      candidate !== "" &&
      fs.existsSync(candidate) &&
      fs.statSync(candidate).isFile()
    ) {
      return candidate;
    }
  }
  return which(binaryName) ?? undefined;
}
