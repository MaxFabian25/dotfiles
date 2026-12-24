import * as fs from "node:fs";
import * as path from "node:path";
import { Data, Schema } from "effect";
import type {
  FieldEntry,
  FieldLookupResult,
  FieldPath,
} from "./configuration-types.ts";
import { profileHasCapability } from "./host-profile.ts";
import type { HostProfile } from "./host-profile.ts";
import { isPlainRecord } from "./host-state.ts";
import type { DeviceRoots, Platform } from "./host-state.ts";
import {
  encodeStrictUtf8,
  equalJson,
  parseJson,
  stringifyJson,
} from "./json-io.ts";
import { STEPS, stopText } from "./stop-steps.ts";
import { patchTomlFields } from "./sync-settings.ts";
import { editToml } from "./toml-edit.ts";

const ALL_PLATFORMS: ReadonlyArray<Platform> = ["macos", "linux", "windows"];
import {
  OVERRIDE_KEY,
  parseModelEntries,
  resolveModelTarget,
} from "./pstack-runtime.ts";

export class ConfigurationError extends Schema.TaggedError<
  ConfigurationError,
  { readonly brand: unique symbol }
>()("ConfigurationError", {
  message: Schema.String,
}) {}

export type {
  FieldEntry,
  FieldLookupResult,
  FieldPath,
} from "./configuration-types.ts";

export type ConfigurationItem = Data.TaggedEnum<{
  readonly FileConfiguration: {
    readonly name: string;
    readonly destination: string;
    readonly data: Uint8Array;
  };
  readonly TomlConfiguration: {
    readonly name: string;
    readonly destination: string;
    readonly fields: ReadonlyArray<FieldEntry>;
  };
  readonly NpmrcConfiguration: {
    readonly name: string;
    readonly destination: string;
    readonly fields: ReadonlyArray<FieldEntry>;
  };
  readonly JsonConfiguration: {
    readonly name: string;
    readonly destination: string;
    readonly fields: ReadonlyArray<FieldEntry>;
  };
  readonly BlockedConfiguration: {
    readonly name: string;
    readonly destination: string;
    readonly reason: string;
  };
}>;
export const ConfigurationItem = Data.taggedEnum<ConfigurationItem>();

export const CUA_WRAPPER = ".local/bin/cua-driver-defaults";

const WINDOWS_ENV_RE = /%([^%]+)%/gu;
const NPMRC_SECTION_RE = /^\s*\[.*\]\s*$/u;

export function fieldPathKey(fieldPath: FieldPath): string {
  return fieldPath.join("\0");
}

export function leafFields(
  table: Readonly<Record<string, unknown>>,
  prefix: FieldPath = [],
): Array<FieldEntry> {
  const out: Array<FieldEntry> = [];
  for (const [key, value] of Object.entries(table)) {
    const nextPath = [...prefix, key];
    if (isPlainRecord(value)) {
      out.push(...leafFields(value, nextPath));
    } else {
      out.push([nextPath, value]);
    }
  }
  return out;
}

function stripBom(data: Uint8Array): {
  readonly text: string;
  readonly hasBom: boolean;
} {
  const hasBom =
    data.length >= 3 &&
    data[0] === 0xef &&
    data[1] === 0xbb &&
    data[2] === 0xbf;
  let decoded: string;
  try {
    decoded = new TextDecoder("utf-8", { fatal: true }).decode(
      hasBom ? data.subarray(3) : data,
    );
  } catch (error) {
    throw new ConfigurationError({
      message: error instanceof Error ? error.message : String(error),
    });
  }
  return { text: decoded, hasBom };
}

function parseDocument(
  data: Uint8Array | null,
  syntax: "json" | "toml",
): Record<string, unknown> {
  if (data === null) {
    return {};
  }
  const { text } = stripBom(data);
  if (syntax === "toml") {
    const parsed: unknown = Bun.TOML.parse(text);
    if (!isPlainRecord(parsed)) {
      throw new ConfigurationError({
        message: "A managed TOML file must hold a table",
      });
    }
    return parsed;
  }
  if (text.trim().length === 0) {
    return {};
  }
  let parsed: unknown;
  try {
    parsed = parseJson(text);
  } catch (error) {
    throw new ConfigurationError({
      message: error instanceof Error ? error.message : String(error),
    });
  }
  if (!isPlainRecord(parsed)) {
    throw new ConfigurationError({
      message: "A managed JSON file must hold an object",
    });
  }
  return parsed;
}

function npmrcLines(text: string): {
  readonly lines: Array<string>;
  readonly top: number;
} {
  const matches = text.match(/[^\r\n]*(?:\r\n|\n|$)/gu) ?? [];
  const lines = matches.filter((line, idx) =>
    idx < matches.length - 1 ? true : line.length > 0,
  );
  const topIdx = lines.findIndex((line) => NPMRC_SECTION_RE.test(line));
  return { lines, top: topIdx === -1 ? lines.length : topIdx };
}

function parseNpmrcEntry(line: string): readonly [string, string] | null {
  const stripped = line.trim();
  if (stripped.length === 0 || stripped[0] === ";" || stripped[0] === "#") {
    return null;
  }
  const eq = stripped.indexOf("=");
  const key = (eq >= 0 ? stripped.slice(0, eq) : stripped).trim();
  let value = eq >= 0 ? stripped.slice(eq + 1).trim() : "true";
  if (
    value.length >= 2 &&
    value[0] === value[value.length - 1] &&
    (value[0] === '"' || value[0] === "'")
  ) {
    value = value.slice(1, -1);
  }
  return [key, value];
}

function findNpmrcKey(
  lines: ReadonlyArray<string>,
  top: number,
  key: string,
): readonly [number, string] | null {
  for (let idx = top - 1; idx >= 0; idx -= 1) {
    const entry = parseNpmrcEntry(lines[idx] ?? "");
    if (entry !== null && entry[0] === key) {
      return [idx, entry[1]];
    }
  }
  return null;
}

export function readFields(
  data: Uint8Array | null,
  fields: ReadonlyArray<FieldPath>,
  syntax: "toml" | "json" | "npmrc" = "toml",
): Map<string, FieldLookupResult> {
  const out = new Map<string, FieldLookupResult>();
  if (syntax === "npmrc") {
    const text = data !== null ? stripBom(data).text : "";
    const { lines, top } = npmrcLines(text);
    for (const fieldPath of fields) {
      const key = fieldPath[0] ?? "";
      const found = findNpmrcKey(lines, top, key);
      out.set(
        fieldPathKey(fieldPath),
        found === null
          ? { present: false }
          : { present: true, value: found[1] },
      );
    }
    return out;
  }

  const doc = parseDocument(data, syntax);
  for (const fieldPath of fields) {
    let cursor: unknown = doc;
    let missing = false;
    for (const key of fieldPath) {
      if (!isPlainRecord(cursor)) {
        throw new ConfigurationError({
          message: `A managed ${syntax.toUpperCase()} key traverses a non-table: ${fieldPath.join(".")}`,
        });
      }
      if (!(key in cursor)) {
        missing = true;
        break;
      }
      cursor = cursor[key];
    }
    out.set(
      fieldPathKey(fieldPath),
      missing ? { present: false } : { present: true, value: cursor },
    );
  }
  return out;
}

function prependBomIfNeeded(bytes: Uint8Array, hasBom: boolean): Uint8Array {
  if (!hasBom) {
    return bytes;
  }
  const out = new Uint8Array(bytes.length + 3);
  out[0] = 0xef;
  out[1] = 0xbb;
  out[2] = 0xbf;
  out.set(bytes, 3);
  return out;
}

export function patchFields(
  data: Uint8Array | null,
  fields: ReadonlyArray<FieldEntry>,
  syntax: "toml" | "json" | "npmrc" = "toml",
): Uint8Array {
  const hasBom = data !== null && stripBom(data).hasBom;
  if (syntax === "npmrc" && fields.some(([, , op]) => op === "remove")) {
    throw new ConfigurationError({
      message: "Managed npmrc fields do not support removal",
    });
  }

  if (syntax === "npmrc") {
    const text = data !== null ? stripBom(data).text : "";
    const { lines, top: initialTop } = npmrcLines(text);
    let top = initialTop;
    const firstNewline = lines.find((line) => line.endsWith("\n"));
    const newline =
      firstNewline !== undefined && firstNewline.endsWith("\r\n")
        ? "\r\n"
        : "\n";
    for (const [fieldPath, desiredValue] of fields) {
      const key = fieldPath[0] ?? "";
      const valStr = String(desiredValue);
      const found = findNpmrcKey(lines, top, key);
      if (found !== null) {
        const [idx, currentVal] = found;
        if (currentVal !== valStr) {
          const existingLine = lines[idx] ?? "";
          const ending = existingLine.endsWith("\r\n")
            ? "\r\n"
            : existingLine.endsWith("\n")
              ? "\n"
              : "";
          lines[idx] = `${key}=${valStr}${ending}`;
        }
        continue;
      }
      if (top > 0) {
        const prev = lines[top - 1] ?? "";
        if (!prev.endsWith("\n")) {
          lines[top - 1] = `${prev}${newline}`;
        }
      }
      lines.splice(top, 0, `${key}=${valStr}${newline}`);
      top += 1;
    }
    return prependBomIfNeeded(new TextEncoder().encode(lines.join("")), hasBom);
  }

  const text = data !== null ? strictText(data) : "";
  if (syntax === "toml") {
    // As tomlkit's dumps after the edit: every byte the fields do not change stays.
    const rendered = editToml(
      text,
      (document) => {
        patchTomlFields(document, fields);
      },
      "a managed TOML file",
    );
    return prependBomIfNeeded(new TextEncoder().encode(rendered), hasBom);
  }
  // The file is written again only when a managed value changes, keeping every other key and its order.
  const document = text.trim().length === 0 ? {} : parseJson(text);
  if (!isPlainRecord(document)) {
    throw new ConfigurationError({
      message: "A managed JSON file must hold an object",
    });
  }
  let changed = false;
  fieldsLoop: for (const [fieldPath, desiredValue, operation] of fields) {
    let table: Record<string, unknown> = document;
    for (const key of fieldPath.slice(0, -1)) {
      if (!Object.hasOwn(table, key)) {
        if (operation === "remove") continue fieldsLoop;
        table[key] = {};
      }
      const next = table[key];
      if (!isPlainRecord(next)) {
        throw new ConfigurationError({
          message: `A managed JSON key traverses a non-object: ${fieldPath.join(".")}`,
        });
      }
      table = next;
    }
    const leaf = fieldPath.at(-1) ?? "";
    if (operation === "remove") {
      if (Object.hasOwn(table, leaf)) {
        delete table[leaf];
        changed = true;
      }
      continue;
    }
    if (!Object.hasOwn(table, leaf) || !equalJson(table[leaf], desiredValue)) {
      table[leaf] = desiredValue;
      changed = true;
    }
  }
  if (data !== null && !changed) {
    return data;
  }
  return prependBomIfNeeded(
    encodeStrictUtf8(`${stringifyJson(document, 2)}\n`),
    hasBom,
  );
}

// The text as Python's decode('utf-8-sig') gives it: a byte order mark dropped, invalid UTF-8 refused.
function strictText(data: Uint8Array): string {
  const hasBom =
    data.length >= 3 &&
    data[0] === 0xef &&
    data[1] === 0xbb &&
    data[2] === 0xbf;
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(
      hasBom ? data.subarray(3) : data,
    );
  } catch {
    throw new ConfigurationError({
      message: "A managed file is not UTF-8",
    });
  }
}

export function cuaDefaults(
  roots: DeviceRoots,
  command: string,
  environment: Record<string, string>,
): string {
  const wrapper = path.join(roots.home, ...CUA_WRAPPER.split("/"));
  if (!fs.existsSync(wrapper) || !fs.statSync(wrapper).isFile()) {
    return command;
  }
  environment["CUA_DRIVER_BIN"] = command;
  return wrapper;
}

function expandPathTemplate(
  template: string,
  home: string,
  environ: Readonly<Record<string, string | undefined>>,
): string | null {
  for (const match of template.matchAll(WINDOWS_ENV_RE)) {
    const varName = match[1];
    if (varName === undefined || !environ[varName]) {
      return null;
    }
  }
  return template
    .replaceAll("{home}", home)
    .replace(WINDOWS_ENV_RE, (_m, varName: string) => environ[varName] ?? "");
}

export function installedChrome(
  current: unknown,
  candidates: ReadonlyArray<string>,
  isFile: (p: string) => boolean = (p) =>
    fs.existsSync(p) && fs.statSync(p).isFile(),
): string | null {
  const installed = candidates.filter(isFile);
  const normalize = (p: string) => {
    const norm = path.normalize(p);
    return process.platform === "win32" ? norm.toLowerCase() : norm;
  };
  if (
    typeof current === "string" &&
    installed.some((candidate) => normalize(candidate) === normalize(current))
  ) {
    return current;
  }
  return installed[0] ?? null;
}

/** A settings file of the release that can't be used, which no change on this machine repairs. */
const unusable = (file: string, problem: string) =>
  new ConfigurationError({
    message: stopText({
      problem: `${file}: ${problem}`,
      step: STEPS.newerRelease(),
    }),
  });

function releaseToml(file: string): unknown {
  const text = fs.readFileSync(file, "utf8");
  try {
    return Bun.TOML.parse(text);
  } catch (error) {
    throw unusable(file, String(error));
  }
}

export function desiredConfigurations(options: {
  readonly publicRoot: string | null;
  readonly privateRoot: string | null;
  readonly roots: DeviceRoots;
  readonly platform: Platform;
  readonly environ?: Readonly<Record<string, string | undefined>> | undefined;
  readonly profile?: HostProfile | undefined;
}): ReadonlyArray<ConfigurationItem> {
  const { publicRoot, privateRoot, roots, platform, profile } = options;
  const environ = options.environ ?? process.env;
  const result: Array<ConfigurationItem> = [];

  if (publicRoot !== null) {
    const misePath = path.join(publicRoot, "config", "mise", "config.toml");
    if (fs.existsSync(misePath) && fs.statSync(misePath).isFile()) {
      const parsed = releaseToml(misePath);
      if (
        !isPlainRecord(parsed) ||
        !isPlainRecord(parsed["tools"]) ||
        Object.keys(parsed).some(
          (k) => k !== "tools" && k !== "env" && k !== "settings",
        ) ||
        Object.values(parsed).some((v) => !isPlainRecord(v))
      ) {
        throw unusable(
          misePath,
          "Public mise configuration must contain only a tools table and optional env and settings tables",
        );
      }
      const fields: Array<FieldEntry> = Object.entries(parsed["tools"]).map(
        ([k, v]) => [["tools", k], v] as const,
      );
      if (isPlainRecord(parsed["env"])) {
        fields.push(...leafFields(parsed["env"], ["env"]));
      }
      if (isPlainRecord(parsed["settings"])) {
        fields.push(...leafFields(parsed["settings"], ["settings"]));
      }
      result.push(
        ConfigurationItem.TomlConfiguration({
          name: "mise-tools",
          destination: path.join(roots.home, ".config", "mise", "config.toml"),
          fields,
        }),
      );
    }

    const npmPath = path.join(publicRoot, "config", "npm", "npmrc.toml");
    if (fs.existsSync(npmPath) && fs.statSync(npmPath).isFile()) {
      const parsed = releaseToml(npmPath);
      if (
        !isPlainRecord(parsed) ||
        Object.keys(parsed).length === 0 ||
        Object.values(parsed).some(
          (v) =>
            typeof v !== "string" &&
            typeof v !== "number" &&
            typeof v !== "boolean",
        )
      ) {
        throw unusable(
          npmPath,
          "Public npm configuration must contain only top-level string, integer or boolean keys",
        );
      }
      result.push(
        ConfigurationItem.NpmrcConfiguration({
          name: "npm-user",
          destination: path.join(roots.home, ".npmrc"),
          fields: Object.entries(parsed).map(([k, v]) => [
            [k],
            typeof v === "boolean" ? (v ? "true" : "false") : String(v),
          ]),
        }),
      );
    }

    const bunPath = path.join(publicRoot, "config", "bun", "bunfig.toml");
    if (fs.existsSync(bunPath) && fs.statSync(bunPath).isFile()) {
      const parsed = releaseToml(bunPath);
      const fields = isPlainRecord(parsed) ? leafFields(parsed) : [];
      if (fields.length === 0) {
        throw unusable(
          bunPath,
          "Public bun configuration must name at least one key",
        );
      }
      const folders: ReadonlyArray<readonly [string, string]> =
        platform === "windows"
          ? [["bun-user", roots.home]]
          : [
              ["bun-user", roots.home],
              ["bun-user-xdg", path.join(roots.home, ".config")],
            ];
      for (const [name, folder] of folders) {
        result.push(
          ConfigurationItem.TomlConfiguration({
            name,
            destination: path.join(folder, ".bunfig.toml"),
            fields,
          }),
        );
      }
    }

    const chromePath = path.join(
      publicRoot,
      "config",
      "agent-browser",
      "chrome.toml",
    );
    if (
      profileHasCapability(profile, "browser", true) &&
      fs.existsSync(chromePath) &&
      fs.statSync(chromePath).isFile()
    ) {
      const parsed = releaseToml(chromePath);
      if (
        !isPlainRecord(parsed) ||
        ALL_PLATFORMS.some(
          (p) =>
            !Array.isArray(parsed[p]) ||
            parsed[p].length === 0 ||
            !parsed[p].every(
              (item): item is string => typeof item === "string",
            ),
        ) ||
        Object.keys(parsed).length !== ALL_PLATFORMS.length
      ) {
        throw unusable(
          chromePath,
          "agent-browser Chrome candidates need a list of paths for each of macos, linux and windows",
        );
      }
      const dest = path.join(roots.home, ".agent-browser", "config.json");
      const rawPlatformList = parsed[platform];
      const templates = Array.isArray(rawPlatformList)
        ? rawPlatformList.filter((v): v is string => typeof v === "string")
        : [];
      const expanded = templates
        .map((t) => expandPathTemplate(t, roots.home, environ))
        .filter((v): v is string => v !== null);
      let current: unknown = null;
      try {
        const existingBytes =
          fs.existsSync(dest) && fs.statSync(dest).isFile()
            ? fs.readFileSync(dest)
            : null;
        current =
          readFields(existingBytes, [["executablePath"]], "json").get(
            fieldPathKey(["executablePath"]),
          )?.value ?? null;
      } catch {
        current = null;
      }
      const chosen = installedChrome(current, expanded);
      if (chosen === null) {
        result.push(
          ConfigurationItem.BlockedConfiguration({
            name: "agent-browser",
            destination: dest,
            reason: `No installed Google Chrome found for agent-browser. Install Google Chrome; Chrome for Testing is not accepted. Checked: ${expanded.join(", ")}`,
          }),
        );
      } else {
        result.push(
          ConfigurationItem.JsonConfiguration({
            name: "agent-browser",
            destination: dest,
            fields: [[["executablePath"], chosen]],
          }),
        );
      }
    }
  }

  if (privateRoot !== null) {
    const pstackDir = path.join(privateRoot, "config", "pstack");
    if (fs.existsSync(pstackDir) && fs.statSync(pstackDir).isDirectory()) {
      const modelsBytes = fs.readFileSync(path.join(pstackDir, "models.md"));
      const entries = parseModelEntries(modelsBytes);
      const runtimePath = path.join(pstackDir, "runtime.toml");
      const settingsRaw = releaseToml(runtimePath);
      if (
        !isPlainRecord(settingsRaw) ||
        typeof settingsRaw["spawn_overrides"] !== "boolean" ||
        Object.keys(settingsRaw).some(
          (k) => k !== "spawn_overrides" && k !== "excluded_codex_models",
        )
      ) {
        throw unusable(
          runtimePath,
          "Pstack runtime configuration needs boolean spawn_overrides and optional excluded_codex_models",
        );
      }
      const rawExcluded = settingsRaw["excluded_codex_models"] ?? [];
      if (
        !Array.isArray(rawExcluded) ||
        rawExcluded.some(
          (slug) =>
            typeof slug !== "string" ||
            slug.length === 0 ||
            /[\s:@,]/u.test(slug) ||
            slug === "auto" ||
            slug === "inherit-parent",
        )
      ) {
        throw unusable(
          runtimePath,
          "Pstack excluded_codex_models must be a list of nonempty bare model slugs",
        );
      }
      const excluded = new Set(
        rawExcluded.filter((v): v is string => typeof v === "string"),
      );
      for (const entry of entries) {
        if (entry.model === "auto" || entry.model === "inherit-parent") {
          continue;
        }
        const { harness, slug } = resolveModelTarget(
          entry.section,
          entry.model,
        );
        if (harness === "codex" && excluded.has(slug)) {
          throw unusable(
            runtimePath,
            `Excluded Codex model for ${entry.section}/${entry.role}: ${slug} (excluded_codex_models)`,
          );
        }
      }
      result.push(
        ConfigurationItem.FileConfiguration({
          name: "pstack-models",
          destination: path.join(roots.home, ".config", "pstack", "models.md"),
          data: modelsBytes,
        }),
        ConfigurationItem.TomlConfiguration({
          name: "pstack-runtime",
          destination: path.join(roots.codexHome, "config.toml"),
          fields: [
            [
              ["features", "multi_agent_v2", OVERRIDE_KEY],
              settingsRaw["spawn_overrides"],
            ],
          ],
        }),
      );
    }

    const codexSettings = path.join(
      privateRoot,
      "config",
      "codex",
      "settings.toml",
    );
    if (fs.existsSync(codexSettings) && fs.statSync(codexSettings).isFile()) {
      const parsed = releaseToml(codexSettings);
      const fields = isPlainRecord(parsed) ? leafFields(parsed) : [];
      if (fields.length === 0) {
        throw unusable(
          codexSettings,
          "Private Codex settings must name at least one key",
        );
      }
      result.push(
        ConfigurationItem.TomlConfiguration({
          name: "codex-settings",
          destination: path.join(roots.codexHome, "config.toml"),
          fields,
        }),
      );
    }
  }

  return result;
}
