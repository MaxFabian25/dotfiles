// The edits a sync makes to the hosts' own settings files, as sync_hosts.py and configuration.py make
// them: plugin switches, skill rows and hook trust in ~/.codex/config.toml, the same switches in
// Claude Code's settings.json, the plugin catalogs, and the managed fields of a configuration file.
// Each takes the parsed file and changes it in place; Files.toml and Files.json read and write it.
import { Schema } from "effect";
import type { FieldEntry } from "./configuration-types.ts";
import { isPlainRecord } from "./host-state.ts";
import type { SkillMode } from "./host-state.ts";
import { compareCodePoints, equalJson } from "./json-io.ts";
import { TomlEditError, TomlFloat } from "./toml-edit.ts";
import type { TomlDocument, TomlFields, TomlValue } from "./toml-edit.ts";

const SKILL_ROWS = ["skills", "config"] as const;

// set_plugin_enabled: [plugins."<id>"] enabled = ..., a new table for a plugin the file does not list.
export function setPluginEnabled(
  document: TomlDocument,
  identity: string,
  enabled: boolean,
): void {
  document.set(["plugins", identity, "enabled"], enabled);
}

// The Codex half of _skills: the one [[skills.config]] row that names the skill by name or path, as on
// or off, or no row for the host's default (mode null or explicit).
export function setSkillRow(
  document: TomlDocument,
  field: "name" | "path",
  name: string,
  mode: SkillMode | null,
): void {
  const rows = document.rows(SKILL_ROWS);
  const matching = rows.filter((row) => row.get(field) === name);
  const wanted = mode === "off" || mode === "on";
  if (
    wanted &&
    matching.length === 1 &&
    matching[0]?.get("enabled") === (mode === "on")
  ) {
    return;
  }
  document.assignRows(
    SKILL_ROWS,
    rows.filter((row) => row.get(field) !== name),
    wanted
      ? [
          [
            [field, name],
            ["enabled", mode === "on"],
          ],
        ]
      : [],
  );
}

// _every_skill_off: every row of each name switched off, and an off row added for each name without one.
export function everySkillOff(
  document: TomlDocument,
  names: Iterable<string>,
): void {
  const rows = document.rows(SKILL_ROWS);
  const added: Array<TomlFields> = [];
  let changed = false;
  for (const name of [...new Set(names)].sort(compareCodePoints)) {
    const matching = rows.filter((row) => row.get("name") === name);
    for (const row of matching) {
      if (row.get("enabled") !== false) {
        row.set("enabled", false);
        changed = true;
      }
    }
    if (matching.length === 0) {
      added.push([
        ["name", name],
        ["enabled", false],
      ]);
    }
  }
  if (added.length > 0) {
    document.appendRows(SKILL_ROWS, added, rows);
  } else if (changed && !document.hasRowSections(SKILL_ROWS)) {
    document.assignRows(SKILL_ROWS, rows, []);
  }
}

// _hooks: Codex's trust taken back from each hook of the given plugins, and a hook's state table removed
// once nothing else is left in it.
export function revokeHookTrust(
  document: TomlDocument,
  plugins: ReadonlyArray<string>,
): void {
  const state = document.get(["hooks", "state"]);
  if (typeof state !== "object" || state === null || Array.isArray(state)) {
    return;
  }
  for (const key of Object.keys(state)) {
    if (!plugins.some((plugin) => key.startsWith(`${plugin}:`))) {
      continue;
    }
    const path = ["hooks", "state", key];
    for (const field of ["trusted_hash", "trusted_content_hash"]) {
      if (document.get([...path, field]) !== undefined) {
        document.delete([...path, field]);
      }
    }
    const left = document.get(path);
    if (
      typeof left === "object" &&
      left !== null &&
      Object.keys(left).length === 0
    ) {
      document.deleteTable(path);
    }
  }
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return false;
  }
  const proto: unknown = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function tomlValueOf(value: unknown, where: string): TomlValue {
  if (
    typeof value === "string" ||
    typeof value === "boolean" ||
    (typeof value === "number" && Number.isInteger(value))
  ) {
    return value;
  }
  if (typeof value === "number") {
    return new TomlFloat(value);
  }
  if (Array.isArray(value)) {
    return value.map((item) => tomlValueOf(item, where));
  }
  if (isPlainObject(value)) {
    const out: Record<string, TomlValue> = {};
    for (const [key, item] of Object.entries(value)) {
      out[key] = tomlValueOf(item, `${where}.${key}`);
    }
    return out;
  }
  throw new TomlEditError({
    message: `${where}: this engine writes only strings, numbers, booleans, arrays and inline tables of them`,
  });
}

function sameValue(a: unknown, b: unknown): boolean {
  if (a === b || (Number.isNaN(a) && Number.isNaN(b))) {
    return true;
  }
  if (Array.isArray(a) || Array.isArray(b)) {
    return (
      Array.isArray(a) &&
      Array.isArray(b) &&
      a.length === b.length &&
      a.every((item, i) => sameValue(item, b[i]))
    );
  }
  if (isPlainObject(a) && isPlainObject(b)) {
    const keys = Object.keys(a);
    return (
      keys.length === Object.keys(b).length &&
      keys.every((key) => Object.hasOwn(b, key) && sameValue(a[key], b[key]))
    );
  }
  return false;
}

// The TOML half of configuration.patch_fields: each managed key set where it differs, with the tables on
// its way created, or removed where a release dropped it.
export function patchTomlFields(
  document: TomlDocument,
  fields: ReadonlyArray<FieldEntry>,
): void {
  for (const [path, desired, operation] of fields) {
    for (const [i] of path.slice(0, -1).entries()) {
      const next = document.get(path.slice(0, i + 1));
      if (
        next !== undefined &&
        (typeof next !== "object" || next === null || Array.isArray(next))
      ) {
        throw new TomlEditError({
          message: `A managed TOML key traverses a non-table: ${path.join(".")}`,
        });
      }
      if (next === undefined) {
        break;
      }
    }
    const current = document.get(path);
    if (operation === "remove") {
      if (current !== undefined) {
        document.delete(path);
        document.dropEmptyTable(path.slice(0, -1));
      }
    } else if (!sameValue(current, desired)) {
      document.set(path, tomlValueOf(desired, path.join(".")));
    }
  }
}

function objectAt(
  data: Record<string, unknown>,
  key: string,
): Record<string, unknown> {
  if (!Object.hasOwn(data, key)) {
    const created: Record<string, unknown> = {};
    data[key] = created;
    return created;
  }
  const value = data[key];
  if (!isPlainRecord(value)) {
    throw new TomlEditError({
      message: `${key} in the settings is not an object`,
    });
  }
  return value;
}

// Claude Code's half of _enabled: enabledPlugins[<id>] in settings.json.
export function setClaudePluginEnabled(
  data: Record<string, unknown>,
  identity: string,
  enabled: boolean,
): void {
  objectAt(data, "enabledPlugins")[identity] = enabled;
}

// Claude Code's half of _skills: skillOverrides[<plugin>:<skill>], removed for the default.
export function setClaudeSkillOverride(
  data: Record<string, unknown>,
  name: string,
  mode: SkillMode | null,
): void {
  const overrides = objectAt(data, "skillOverrides");
  if (mode === null) {
    delete overrides[name];
  } else {
    overrides[name] = mode === "explicit" ? "user-invocable-only" : mode;
  }
}

// merge_catalog: each entry added or updated, and, with managed, every entry it does not name removed.
export function mergeCatalog(
  data: Record<string, unknown>,
  name: string,
  entries: ReadonlyArray<Record<string, unknown>>,
  managed?: ReadonlySet<string> | null,
): void {
  const named = data["name"];
  if (named !== undefined && named !== name) {
    throw new CatalogOwnerError({
      message: `Refusing to overwrite a different marketplace with ${name}`,
    });
  }
  if (!Object.hasOwn(data, "name")) {
    data["name"] = name;
  }
  if (name === "personal") {
    if (!Object.hasOwn(data, "interface")) {
      data["interface"] = { displayName: "Personal" };
    }
  } else if (!Object.hasOwn(data, "owner")) {
    data["owner"] = { name: "Dotfiles" };
  }
  if (!Object.hasOwn(data, "plugins")) {
    data["plugins"] = [];
  }
  const rawCurrent = data["plugins"];
  if (!Array.isArray(rawCurrent)) {
    throw new TomlEditError({ message: `${name}: its plugins are not a list` });
  }
  const current: Array<unknown> = rawCurrent;
  if (managed !== undefined && managed !== null) {
    const kept = current.filter((item) => {
      const itemName = isPlainRecord(item) ? item["name"] : undefined;
      return typeof itemName === "string" && managed.has(itemName);
    });
    current.splice(0, current.length, ...kept);
  }
  for (const entry of entries) {
    const previous = current.find(
      (item): item is Record<string, unknown> =>
        isPlainRecord(item) &&
        equalJson(item["name"] ?? null, entry["name"] ?? null),
    );
    if (previous === undefined) {
      current.push(entry);
    } else {
      for (const [key, value] of Object.entries(entry)) {
        previous[key] = value;
      }
    }
  }
}

export class CatalogOwnerError extends Schema.TaggedError<
  CatalogOwnerError,
  { readonly brand: unique symbol }
>()("CatalogOwnerError", { message: Schema.String }) {}
