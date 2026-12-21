import * as path from "node:path";
import {
  CATALOGS,
  ENGINE_MARKETPLACE,
  getStringProp,
  isPlainRecord,
} from "../host-state.ts";
import type { DeviceRoots, FactKey, Surface } from "../host-state.ts";

export const HOST = "codex" as const;
export const CODEX_CATALOGS = CATALOGS.codex;
export const ENGINE_MP = ENGINE_MARKETPLACE.codex;
export const FETCHED_RECORD = ".codex-marketplace-install.json";
export const PLUGIN_LISTING_TIMEOUT_MS = 300_000;
export const HOOKS_LIST_TIMEOUT_MS = 120_000;
export const REMOTE_PLUGIN_RPC_TIMEOUT_MS = 60_000;
export const ACCOUNT_CATALOG = "openai-curated-remote";
export const CURATED_CATALOG = "openai-curated";
export const ACCOUNT_CATALOG_SUFFIX = `@${ACCOUNT_CATALOG}`;
export const CURATED_CATALOG_SUFFIX = `@${CURATED_CATALOG}`;
export const REMOTE_PROBE_SENTINEL = "__dotfiles_remote_probe__";
export const EVERY_SKILL = "*";

export interface CodexPluginRecord {
  readonly pluginId: string;
  readonly name: string;
  readonly marketplaceName: string;
  readonly version: string;
  readonly enabled: boolean;
  readonly source: Record<string, unknown>;
}

export function keyOf(surface: Surface, subject: string): FactKey {
  return { host: HOST, surface, subject };
}

export function parseCodexPlugin(raw: unknown): CodexPluginRecord {
  if (!isPlainRecord(raw)) {
    throw new TypeError("plugin entry is not an object");
  }
  const id = raw["pluginId"];
  const name = raw["name"];
  const marketplaceName = raw["marketplaceName"];
  const version = raw["version"];
  const enabled = raw["enabled"];
  if (
    typeof id !== "string" ||
    typeof name !== "string" ||
    typeof marketplaceName !== "string" ||
    typeof version !== "string" ||
    typeof enabled !== "boolean"
  ) {
    throw new TypeError("plugin entry is missing required fields");
  }
  return {
    pluginId: id,
    name,
    marketplaceName,
    version,
    enabled,
    source: isPlainRecord(raw["source"]) ? raw["source"] : {},
  };
}

export function parseRemotePlugin(raw: unknown): CodexPluginRecord | null {
  if (!isPlainRecord(raw)) {
    throw new TypeError("remote plugin entry is not an object");
  }
  if (raw["installed"] === false) {
    return null;
  }
  const id = raw["id"];
  const name = raw["name"];
  const enabled = raw["enabled"];
  const localVersion = getStringProp(raw, "localVersion");
  const version =
    localVersion !== undefined && localVersion.length > 0
      ? localVersion
      : getStringProp(raw, "version");
  if (
    typeof id !== "string" ||
    id.length === 0 ||
    typeof name !== "string" ||
    name.length === 0 ||
    typeof version !== "string" ||
    typeof enabled !== "boolean"
  ) {
    throw new TypeError("remote plugin entry is missing required fields");
  }
  const remotePluginId = getStringProp(raw, "remotePluginId");
  return {
    pluginId: id,
    name,
    marketplaceName: ACCOUNT_CATALOG,
    version,
    enabled,
    source:
      remotePluginId !== undefined
        ? { source: "remote", remotePluginId }
        : { source: "remote" },
  };
}

export function cachePathOf(
  roots: DeviceRoots,
  plugin: CodexPluginRecord,
): string {
  return path.join(
    roots.codexHome,
    "plugins",
    "cache",
    plugin.marketplaceName,
    plugin.name,
    plugin.version,
  );
}
