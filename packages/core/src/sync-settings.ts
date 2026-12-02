// The edits a sync makes to the hosts' own settings files, as sync_hosts.py and configuration.py make
// them: plugin switches, skill rows and hook trust in ~/.codex/config.toml, the same switches in
// Claude Code's settings.json, the plugin catalogs, and the managed fields of a configuration file.
// Each takes the parsed file and changes it in place; Files.toml and Files.json read and write it.
import { Schema } from "effect";
import type { FieldEntry } from "./configuration.ts";
import type { SkillMode } from "./host-state.ts";
import {
  PyObject,
  compareCodePoints,
  isPyObject,
  pyOf,
  samePyJson,
} from "./py-json.ts";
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
// its way created.
export function patchTomlFields(
  document: TomlDocument,
  fields: ReadonlyArray<FieldEntry>,
): void {
  for (const [path, desired] of fields) {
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
    if (!sameValue(document.get(path), desired)) {
      document.set(path, tomlValueOf(desired, path.join(".")));
    }
  }
}

function objectAt(data: PyObject, key: string): PyObject {
  const value = data.setdefault(key, new PyObject());
  if (!isPyObject(value)) {
    throw new TomlEditError({
      message: `${key} in the settings is not an object`,
    });
  }
  return value;
}

// Claude Code's half of _enabled: enabledPlugins[<id>] in settings.json.
export function setClaudePluginEnabled(
  data: PyObject,
  identity: string,
  enabled: boolean,
): void {
  objectAt(data, "enabledPlugins").set(identity, enabled);
}

// Claude Code's half of _skills: skillOverrides[<plugin>:<skill>], removed for the default.
export function setClaudeSkillOverride(
  data: PyObject,
  name: string,
  mode: SkillMode | null,
): void {
  const overrides = objectAt(data, "skillOverrides");
  if (mode === null) {
    overrides.delete(name);
  } else {
    overrides.set(name, mode === "explicit" ? "user-invocable-only" : mode);
  }
}

// merge_catalog: each entry added or updated, and, with managed, every entry it does not name removed.
export function mergeCatalog(
  data: PyObject,
  name: string,
  entries: ReadonlyArray<PyObject>,
  managed?: ReadonlySet<string> | null,
): void {
  const named = data.get("name");
  if (named !== undefined && named !== name) {
    throw new CatalogOwnerError({
      message: `Refusing to overwrite a different marketplace with ${name}`,
    });
  }
  data.setdefault("name", name);
  if (name === "personal") {
    data.setdefault("interface", pyOf({ displayName: "Personal" }));
  } else {
    data.setdefault("owner", pyOf({ name: "Dotfiles" }));
  }
  const current = data.setdefault("plugins", []);
  if (!Array.isArray(current)) {
    throw new TomlEditError({ message: `${name}: its plugins are not a list` });
  }
  if (managed !== undefined && managed !== null) {
    const kept = current.filter((item) => {
      const itemName = isPyObject(item) ? item.get("name") : undefined;
      return typeof itemName === "string" && managed.has(itemName);
    });
    current.splice(0, current.length, ...kept);
  }
  for (const entry of entries) {
    const previous = current.find(
      (item): item is PyObject =>
        isPyObject(item) &&
        samePyJson(item.get("name") ?? null, entry.get("name") ?? null),
    );
    if (previous === undefined) {
      current.push(entry);
    } else {
      for (const key of entry.keys()) {
        previous.set(key, entry.get(key) ?? null);
      }
    }
  }
}

export class CatalogOwnerError extends Schema.TaggedError<
  CatalogOwnerError,
  { readonly brand: unique symbol }
>()("CatalogOwnerError", { message: Schema.String }) {}
