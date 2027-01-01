import * as fs from "node:fs";
import * as path from "node:path";
import { Result, Schema } from "effect";
import { jsonText } from "@dotfiles/platform/json";
import {
  ALL_HOSTS,
  ALL_SURFACES,
  PlatformSchema,
  compareCodeUnits,
  deviceListOf,
  errorMessage,
  factKeyId,
  isPlainRecord,
  isWslHost,
  nativePlatform,
} from "./host-state.ts";
import { isGone } from "./host-observation.ts";
import type { FactKey, Platform } from "./host-state.ts";

export const PROFILE_ID_PATTERN = /^[a-z0-9][a-z0-9_-]*$/u;

export const ProfileIdSchema = Schema.String.pipe(
  Schema.check(Schema.isPattern(PROFILE_ID_PATTERN)),
);
export type ProfileId = typeof ProfileIdSchema.Type;

export const CapabilitySchema = Schema.Literals([
  "desktop",
  "browser",
  "wayland",
  "systemd",
  "launchd",
  "cua",
  "codex-runtime",
  "docker",
  "work",
  "personal",
]);
export type Capability = typeof CapabilitySchema.Type;

export const ProfileHarnessSchema = Schema.Literals([
  "claude",
  "codex",
  "antigravity",
  "opencode",
]);
export type ProfileHarness = typeof ProfileHarnessSchema.Type;

export const DEFAULT_PROFILE_HARNESSES: ReadonlyArray<ProfileHarness> = [
  "claude",
  "codex",
];

const SurfaceListMapSchema = Schema.Struct({
  marketplace: Schema.optional(Schema.Array(Schema.String)),
  plugin: Schema.optional(Schema.Array(Schema.String)),
  tree: Schema.optional(Schema.Array(Schema.String)),
  skill: Schema.optional(Schema.Array(Schema.String)),
  agent: Schema.optional(Schema.Array(Schema.String)),
  hook: Schema.optional(Schema.Array(Schema.String)),
  loose_skill: Schema.optional(Schema.Array(Schema.String)),
  rules: Schema.optional(Schema.Array(Schema.String)),
});

const ExpectedUnmanagedTableSchema = Schema.Struct({
  codex: Schema.optional(SurfaceListMapSchema),
  claude: Schema.optional(SurfaceListMapSchema),
});

export const RawHostProfileSchema = Schema.Struct({
  platform: Schema.optional(PlatformSchema),
  extends: Schema.optional(ProfileIdSchema),
  capabilities: Schema.optional(Schema.Array(CapabilitySchema)),
  harnesses: Schema.optional(Schema.Array(ProfileHarnessSchema)),
  home_layers: Schema.optional(Schema.Array(Schema.String)),
  rule_layers: Schema.optional(Schema.Array(Schema.String)),
  vault: Schema.optional(Schema.NullOr(Schema.String)),
  expected_unmanaged: Schema.optional(ExpectedUnmanagedTableSchema),
  account_homes: Schema.optional(Schema.Array(Schema.String)),
  /** Packages that the machine doesn't need. */
  skip_packages: Schema.optional(Schema.Array(Schema.String)),
  /** Files under config/agent-env/home whose place the machine's own programs hold. */
  skip_home_files: Schema.optional(Schema.Array(Schema.String)),
});
export type RawHostProfile = typeof RawHostProfileSchema.Type;

const HostConfigSchema = Schema.Struct({
  profile: ProfileIdSchema,
});

const decodeRawHostProfile = Schema.decodeUnknownResult(RawHostProfileSchema, {
  onExcessProperty: "error",
});

const decodeHostConfig = Schema.decodeUnknownResult(HostConfigSchema, {
  onExcessProperty: "error",
});

export class HostProfileError extends Schema.TaggedError<
  HostProfileError,
  { readonly brand: unique symbol }
>()("HostProfileError", {
  message: Schema.String,
}) {}

export interface HostProfile {
  readonly id: string;
  readonly platform?: Platform | undefined;
  readonly extends?: string | undefined;
  readonly capabilities: ReadonlyArray<Capability>;
  readonly harnesses: ReadonlyArray<ProfileHarness>;
  readonly homeLayers: ReadonlyArray<string>;
  readonly ruleLayers: ReadonlyArray<string>;
  readonly vault: string | null;
  readonly expectedUnmanaged: ReadonlyArray<FactKey>;
  readonly accountHomes: ReadonlyArray<string>;
  readonly skipPackages?: ReadonlyArray<string> | undefined;
  readonly skipHomeFiles?: ReadonlyArray<string> | undefined;
}

export interface ParsedProfileEntry {
  readonly id: string;
  readonly filePath: string;
  readonly raw: RawHostProfile;
  readonly expectedUnmanaged: ReadonlyArray<FactKey>;
  readonly accountHomes: ReadonlyArray<string>;
}

function validateAccountHomeGlob(pattern: string): boolean {
  const parts = pattern.split(/[/\\]+/u).filter((p) => p.length > 0);
  const hasAnchor =
    pattern.startsWith("/") ||
    pattern.startsWith("\\") ||
    /^[A-Za-z]:/u.test(pattern);
  return !(
    parts.length === 0 ||
    hasAnchor ||
    parts[0] === "~" ||
    parts.includes("..")
  );
}

function extractExpectedUnmanaged(
  table: typeof ExpectedUnmanagedTableSchema.Type | undefined,
): ReadonlyArray<FactKey> {
  if (table === undefined) {
    return [];
  }
  const seen = new Set<string>();
  const expected: Array<FactKey> = [];
  for (const host of ALL_HOSTS) {
    const surfaces = table[host];
    if (surfaces === undefined) {
      continue;
    }
    for (const surface of ALL_SURFACES) {
      const subjects = surfaces[surface];
      if (subjects === undefined) {
        continue;
      }
      for (const subject of subjects) {
        const key: FactKey = { host, surface, subject };
        const id = factKeyId(key);
        if (!seen.has(id)) {
          seen.add(id);
          expected.push(key);
        }
      }
    }
  }
  return expected;
}

function formatSchemaError(error: Schema.SchemaError): string {
  return error.message.replaceAll(/\n\s*/gu, " ");
}

/** Parse one setup/profiles/<id>.toml table, collecting errors into `errors`. */
export function parseProfileToml(
  id: string,
  filePath: string,
  data: Record<string, unknown>,
  errors: Array<string>,
): ParsedProfileEntry | undefined {
  if (!PROFILE_ID_PATTERN.test(id)) {
    errors.push(
      `${filePath}:: invalid profile id ${jsonText(id)}; expected ^[a-z0-9][a-z0-9_-]*$`,
    );
    return undefined;
  }
  const decoded = decodeRawHostProfile(data);
  if (Result.isFailure(decoded)) {
    errors.push(`${filePath}:: ${formatSchemaError(decoded.failure)}`);
    return undefined;
  }
  const raw = decoded.success;
  const accountHomes = raw.account_homes ?? [];
  for (const pattern of accountHomes) {
    if (!validateAccountHomeGlob(pattern)) {
      errors.push(
        `${filePath}:account_homes: expected a glob under the home folder, not ${jsonText(pattern)}`,
      );
      return undefined;
    }
  }
  return {
    id,
    filePath,
    raw,
    expectedUnmanaged: extractExpectedUnmanaged(raw.expected_unmanaged),
    accountHomes,
  };
}

export function defaultCapabilitiesFor(
  platform: Platform,
  wsl: boolean,
): ReadonlyArray<Capability> {
  if (platform === "linux") {
    return wsl
      ? ["desktop", "browser", "cua", "systemd", "codex-runtime"]
      : ["desktop", "browser", "cua", "systemd", "codex-runtime", "wayland"];
  }
  if (platform === "macos") {
    return ["desktop", "browser", "cua", "launchd", "codex-runtime"];
  }
  return ["desktop", "browser", "cua"];
}

const INFERRED_CAPABILITY_PROFILES = new WeakSet<HostProfile>();

/** Resolve single-parent `extends` chains across merged public+private profiles, checking cycles and missing parents. */
export function resolveProfileDefinitions(
  entries: Readonly<Record<string, ParsedProfileEntry>>,
  errors: Array<string>,
): Readonly<Record<string, HostProfile>> {
  const resolved: Record<string, HostProfile> = {};
  const visiting = new Set<string>();

  const visit = (
    id: string,
    chain: ReadonlyArray<string>,
  ): HostProfile | undefined => {
    const existing = Object.hasOwn(resolved, id) ? resolved[id] : undefined;
    if (existing !== undefined) {
      return existing;
    }
    const entry = Object.hasOwn(entries, id) ? entries[id] : undefined;
    if (entry === undefined) {
      return undefined;
    }
    if (visiting.has(id)) {
      const cycleStart = chain.indexOf(id);
      const cycle = [...chain.slice(cycleStart), id].join(" -> ");
      errors.push(
        `${entry.filePath}:extends: profile inheritance cycle: ${cycle}`,
      );
      return undefined;
    }
    visiting.add(id);
    let parent: HostProfile | undefined;
    const parentId = entry.raw.extends;
    if (parentId !== undefined) {
      if (!Object.hasOwn(entries, parentId)) {
        errors.push(
          `${entry.filePath}:extends: unknown parent profile ${jsonText(parentId)}`,
        );
        visiting.delete(id);
        return undefined;
      }
      parent = visit(parentId, [...chain, id]);
      if (parent === undefined) {
        visiting.delete(id);
        return undefined;
      }
    }
    visiting.delete(id);

    const platform = entry.raw.platform ?? parent?.platform;
    const explicitCapabilities =
      entry.raw.capabilities ??
      (parent !== undefined && !INFERRED_CAPABILITY_PROFILES.has(parent)
        ? parent.capabilities
        : undefined);
    const inferredCapabilities = explicitCapabilities === undefined;
    const capabilities =
      explicitCapabilities ??
      defaultCapabilitiesFor(
        platform ?? nativePlatform(),
        platform === undefined ? isWslHost() : false,
      );
    const harnesses =
      entry.raw.harnesses ?? parent?.harnesses ?? DEFAULT_PROFILE_HARNESSES;
    const homeLayers = entry.raw.home_layers ?? parent?.homeLayers ?? [];
    const ruleLayers = entry.raw.rule_layers ?? parent?.ruleLayers ?? [];
    const vault =
      entry.raw.vault !== undefined ? entry.raw.vault : (parent?.vault ?? null);
    const expectedUnmanaged =
      entry.raw.expected_unmanaged !== undefined
        ? entry.expectedUnmanaged
        : (parent?.expectedUnmanaged ?? []);
    const accountHomes =
      entry.raw.account_homes !== undefined
        ? entry.accountHomes
        : (parent?.accountHomes ?? []);
    const skipPackages = entry.raw.skip_packages ?? parent?.skipPackages;
    const skipHomeFiles = entry.raw.skip_home_files ?? parent?.skipHomeFiles;

    const profile: HostProfile = {
      id,
      ...(platform !== undefined ? { platform } : {}),
      ...(parentId !== undefined ? { extends: parentId } : {}),
      capabilities,
      harnesses,
      homeLayers,
      ruleLayers,
      vault,
      expectedUnmanaged,
      accountHomes,
      ...(skipPackages === undefined ? {} : { skipPackages }),
      ...(skipHomeFiles === undefined ? {} : { skipHomeFiles }),
    };
    if (inferredCapabilities) {
      INFERRED_CAPABILITY_PROFILES.add(profile);
    }
    resolved[id] = profile;
    return profile;
  };

  for (const id of Object.keys(entries).sort(compareCodeUnits)) {
    visit(id, []);
  }
  return resolved;
}

/** Zero-break OS-inferred default profile when no explicit profile is selected. */
export function defaultHostProfile(
  platform: Platform,
  wsl: boolean,
  _env?: Readonly<Record<string, string | undefined>>,
  deviceDefaults?: {
    readonly expectedUnmanaged?: ReadonlyArray<FactKey> | undefined;
    readonly accountHomes?: ReadonlyArray<string> | undefined;
  },
): HostProfile {
  return {
    id: deviceListOf(platform, wsl),
    platform,
    capabilities: defaultCapabilitiesFor(platform, wsl),
    harnesses: ProfileHarnessSchema.literals,
    homeLayers: [],
    ruleLayers: [],
    vault: null,
    expectedUnmanaged: deviceDefaults?.expectedUnmanaged ?? [],
    accountHomes: deviceDefaults?.accountHomes ?? [],
  };
}

export function profileHasCapability(
  profile: HostProfile | undefined,
  capability: Capability,
  defaultWhenOmitted = true,
): boolean {
  if (profile === undefined) {
    return defaultWhenOmitted;
  }
  return profile.capabilities.includes(capability);
}

export function profileIncludesHarness(
  profile: HostProfile | undefined,
  host: ProfileHarness,
): boolean {
  if (profile === undefined) {
    return true;
  }
  return profile.harnesses.includes(host);
}

function mergeFactKeys(
  primary: ReadonlyArray<FactKey>,
  secondary: ReadonlyArray<FactKey>,
): ReadonlyArray<FactKey> {
  if (secondary.length === 0) {
    return primary;
  }
  if (primary.length === 0) {
    return secondary;
  }
  const seen = new Set<string>();
  const out: Array<FactKey> = [];
  for (const key of [...primary, ...secondary]) {
    const id = factKeyId(key);
    if (!seen.has(id)) {
      seen.add(id);
      out.push(key);
    }
  }
  return out;
}

function mergeStrings(
  primary: ReadonlyArray<string>,
  secondary: ReadonlyArray<string>,
): ReadonlyArray<string> {
  if (secondary.length === 0) {
    return primary;
  }
  if (primary.length === 0) {
    return secondary;
  }
  const seen = new Set<string>();
  const out: Array<string> = [];
  for (const item of [...primary, ...secondary]) {
    if (!seen.has(item)) {
      seen.add(item);
      out.push(item);
    }
  }
  return out;
}

export function hostConfigPath(home: string): string {
  return path.join(home, ".config", "dotfiles", "host.toml");
}

function readHostConfigProfileId(home: string): string | undefined {
  const configPath = hostConfigPath(home);
  if (isGone(configPath)) {
    return undefined;
  }
  let stat: fs.Stats;
  try {
    stat = fs.statSync(configPath);
  } catch (error) {
    throw new HostProfileError({
      message: `Cannot stat ${configPath}: ${errorMessage(error)}`,
    });
  }
  if (!stat.isFile()) {
    throw new HostProfileError({
      message: `${configPath} must be a regular file`,
    });
  }
  let parsed: unknown;
  try {
    const raw = fs.readFileSync(configPath);
    const text = new TextDecoder("utf-8", { fatal: true }).decode(raw);
    parsed = Bun.TOML.parse(text);
  } catch (error) {
    throw new HostProfileError({
      message: `Invalid TOML in ${configPath}: ${errorMessage(error)}`,
    });
  }
  if (!isPlainRecord(parsed)) {
    throw new HostProfileError({
      message: `${configPath} must hold a TOML table`,
    });
  }
  const decoded = decodeHostConfig(parsed);
  if (Result.isFailure(decoded)) {
    throw new HostProfileError({
      message: `Invalid host config ${configPath}: ${formatSchemaError(decoded.failure)}`,
    });
  }
  return decoded.success.profile;
}

export interface ResolveHostProfileOptions {
  readonly profiles?: Readonly<Record<string, HostProfile>> | undefined;
  readonly expectedUnmanaged?: ReadonlyArray<FactKey> | undefined;
  readonly accountHomes?: ReadonlyArray<string> | undefined;
  readonly platform: Platform;
  readonly wsl: boolean;
  readonly home: string;
  readonly cliProfile?: string | undefined;
  readonly env?: Readonly<Record<string, string | undefined>> | undefined;
}

/** Resolve the active HostProfile using precedence:
 * 1. `--profile <id>`
 * 2. `DOTFILES_PROFILE`
 * 3. `~/.config/dotfiles/host.toml`
 * 4. OS-inferred zero-break default fallback.
 */
export function resolveHostProfile(
  options: ResolveHostProfileOptions,
): HostProfile {
  const env = options.env ?? process.env;
  const cliId =
    options.cliProfile !== undefined && options.cliProfile.trim().length > 0
      ? options.cliProfile.trim()
      : undefined;
  const envId =
    env["DOTFILES_PROFILE"] !== undefined &&
    env["DOTFILES_PROFILE"].trim().length > 0
      ? env["DOTFILES_PROFILE"].trim()
      : undefined;

  let requestedId: string | undefined;
  let source: string | undefined;
  if (cliId !== undefined) {
    requestedId = cliId;
    source = "--profile";
  } else if (envId !== undefined) {
    requestedId = envId;
    source = "DOTFILES_PROFILE";
  } else {
    const fileId = readHostConfigProfileId(options.home);
    if (fileId !== undefined) {
      requestedId = fileId;
      source = hostConfigPath(options.home);
    }
  }

  if (requestedId === undefined) {
    return defaultHostProfile(options.platform, options.wsl, env, {
      expectedUnmanaged: options.expectedUnmanaged,
      accountHomes: options.accountHomes,
    });
  }

  const profiles = options.profiles ?? {};
  const found = Object.hasOwn(profiles, requestedId)
    ? profiles[requestedId]
    : undefined;
  if (found === undefined) {
    const available = Object.keys(profiles).sort(compareCodeUnits);
    const list = available.length > 0 ? available.join(", ") : "(none)";
    throw new HostProfileError({
      message: `Unknown host profile ${jsonText(requestedId)} (from ${source ?? "config"}); available profiles: ${list}`,
    });
  }
  if (found.platform !== undefined && found.platform !== options.platform) {
    throw new HostProfileError({
      message: `Host profile ${jsonText(requestedId)} (from ${source ?? "config"}) requires platform ${found.platform}, but this host is ${options.platform}`,
    });
  }
  return {
    ...found,
    ...(INFERRED_CAPABILITY_PROFILES.has(found)
      ? { capabilities: defaultCapabilitiesFor(options.platform, options.wsl) }
      : {}),
    expectedUnmanaged: mergeFactKeys(
      found.expectedUnmanaged,
      options.expectedUnmanaged ?? [],
    ),
    accountHomes: mergeStrings(found.accountHomes, options.accountHomes ?? []),
  };
}

function loadRawProfilesDir(
  setupRoot: string,
  errors: Array<string>,
): Record<string, ParsedProfileEntry> {
  const dir = path.join(setupRoot, "profiles");
  if (!fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) {
    return {};
  }
  const out: Record<string, ParsedProfileEntry> = {};
  const files = fs
    .readdirSync(dir)
    .filter((name) => name.endsWith(".toml"))
    .sort(compareCodeUnits);
  for (const name of files) {
    const filePath = path.join(dir, name);
    const stem = path.basename(filePath, ".toml");
    let parsed: unknown;
    try {
      const rawBytes = fs.readFileSync(filePath);
      const text = new TextDecoder("utf-8", { fatal: true }).decode(rawBytes);
      parsed = Bun.TOML.parse(text);
    } catch (error) {
      errors.push(`${filePath}:: ${errorMessage(error)}`);
      continue;
    }
    if (!isPlainRecord(parsed)) {
      errors.push(`${filePath}:: expected a TOML table`);
      continue;
    }
    const entry = parseProfileToml(stem, filePath, parsed, errors);
    if (entry !== undefined) {
      out[stem] = entry;
    }
  }
  return out;
}

/** Load only `setup/profiles/*.toml` from public/private setup roots and resolve the active HostProfile. */
export function loadHostProfileForRoots(options: {
  readonly publicSetupRoot: string;
  readonly privateSetupRoot: string | null;
  readonly platform: Platform;
  readonly wsl: boolean;
  readonly home: string;
  readonly cliProfile?: string | undefined;
  readonly env?: Readonly<Record<string, string | undefined>> | undefined;
}): HostProfile {
  const errors: Array<string> = [];
  const pub = loadRawProfilesDir(options.publicSetupRoot, errors);
  const priv =
    options.privateSetupRoot !== null
      ? loadRawProfilesDir(options.privateSetupRoot, errors)
      : {};
  const profiles = resolveProfileDefinitions({ ...pub, ...priv }, errors);
  if (errors.length > 0) {
    throw new HostProfileError({ message: errors.join("\n") });
  }
  return resolveHostProfile({
    profiles,
    platform: options.platform,
    wsl: options.wsl,
    home: options.home,
    cliProfile: options.cliProfile,
    env: options.env,
  });
}
