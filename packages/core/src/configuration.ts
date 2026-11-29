import * as fs from "node:fs";
import * as path from "node:path";
import { Data, Schema } from "effect";
import { isPlainRecord } from "./host-state.ts";
import type { DeviceRoots, Platform } from "./host-state.ts";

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

export type FieldPath = ReadonlyArray<string>;
export type FieldEntry = readonly [FieldPath, unknown];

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

export interface FieldLookupResult {
  readonly present: boolean;
  readonly value?: unknown;
}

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

function deepEqual(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) {
    return true;
  }
  if (a instanceof Date && b instanceof Date) {
    return a.getTime() === b.getTime();
  }
  if (typeof a !== typeof b || a === null || b === null) {
    return false;
  }
  if (Array.isArray(a) && Array.isArray(b)) {
    return (
      a.length === b.length && a.every((item, idx) => deepEqual(item, b[idx]))
    );
  }
  if (isPlainRecord(a) && isPlainRecord(b)) {
    const keysA = Object.keys(a);
    const keysB = Object.keys(b);
    return (
      keysA.length === keysB.length &&
      keysA.every((key) => key in b && deepEqual(a[key], b[key]))
    );
  }
  return false;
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
  const decoded = new TextDecoder("utf-8").decode(
    hasBom ? data.subarray(3) : data,
  );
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
  const parsed: unknown = JSON.parse(text);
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

function formatTomlScalar(value: unknown): string {
  if (typeof value === "boolean") {
    return value ? "true" : "false";
  }
  if (typeof value === "number") {
    return String(value);
  }
  if (typeof value === "string") {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map(formatTomlScalar).join(", ")}]`;
  }
  if (isPlainRecord(value)) {
    const inner = Object.entries(value)
      .map(([k, v]) => `${formatTomlKeySegment(k)} = ${formatTomlScalar(v)}`)
      .join(", ");
    return `{ ${inner} }`;
  }
  throw new ConfigurationError({
    message: `Unsupported TOML value type: ${typeof value}`,
  });
}

function formatTomlKeySegment(key: string): string {
  return /^[A-Za-z0-9_-]+$/u.test(key) ? key : JSON.stringify(key);
}

function splitLinesPreserveEndings(text: string): Array<string> {
  if (text.length === 0) {
    return [];
  }
  const matches = text.match(/[^\r\n]*(?:\r\n|\n|$)/gu) ?? [];
  return matches.filter((line, idx) =>
    idx < matches.length - 1 ? true : line.length > 0,
  );
}

function parseTomlKeySegments(raw: string): Array<string> | null {
  const segments: Array<string> = [];
  let i = 0;
  const len = raw.length;
  while (i < len) {
    while (i < len && (raw[i] === " " || raw[i] === "\t")) {
      i += 1;
    }
    if (i >= len) {
      return null;
    }
    const ch = raw[i];
    if (ch === '"' || ch === "'") {
      const quote = ch;
      let j = i + 1;
      let seg = "";
      while (j < len) {
        const c = raw[j] ?? "";
        if (quote === '"' && c === "\\" && j + 1 < len) {
          const next = raw[j + 1] ?? "";
          if (next === "n") seg += "\n";
          else if (next === "t") seg += "\t";
          else if (next === "r") seg += "\r";
          else seg += next;
          j += 2;
          continue;
        }
        if (c === quote) {
          break;
        }
        seg += c;
        j += 1;
      }
      if (j >= len || raw[j] !== quote) {
        return null;
      }
      segments.push(seg);
      i = j + 1;
    } else {
      let j = i;
      while (j < len && /[A-Za-z0-9_-]/u.test(raw[j] ?? "")) {
        j += 1;
      }
      if (j === i) {
        return null;
      }
      segments.push(raw.slice(i, j));
      i = j;
    }
    while (i < len && (raw[i] === " " || raw[i] === "\t")) {
      i += 1;
    }
    if (i < len) {
      if (raw[i] !== ".") {
        return null;
      }
      i += 1;
    }
  }
  return segments.length > 0 ? segments : null;
}

function stripTomlCommentFromLine(lineNoEnding: string): {
  readonly body: string;
  readonly comment: string;
} {
  let quote: "'" | '"' | null = null;
  for (let i = 0; i < lineNoEnding.length; i += 1) {
    const ch = lineNoEnding[i] ?? "";
    if (quote !== null) {
      if (quote === '"' && ch === "\\") {
        i += 1;
        continue;
      }
      if (ch === quote) {
        quote = null;
      }
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      continue;
    }
    if (ch === "#") {
      let start = i;
      while (
        start > 0 &&
        (lineNoEnding[start - 1] === " " || lineNoEnding[start - 1] === "\t")
      ) {
        start -= 1;
      }
      return {
        body: lineNoEnding.slice(0, start),
        comment: lineNoEnding.slice(start),
      };
    }
  }
  return { body: lineNoEnding, comment: "" };
}

function isBalancedSingleLineTomlValue(valueBody: string): boolean {
  const trimmed = valueBody.trim();
  if (trimmed.length === 0) {
    return false;
  }
  if (trimmed.startsWith('"""') || trimmed.startsWith("'''")) {
    const delim = trimmed.slice(0, 3);
    return trimmed.length >= 6 && trimmed.endsWith(delim);
  }
  let quote: "'" | '"' | null = null;
  let bracketDepth = 0;
  let braceDepth = 0;
  for (let i = 0; i < trimmed.length; i += 1) {
    const ch = trimmed[i] ?? "";
    if (quote !== null) {
      if (quote === '"' && ch === "\\") {
        i += 1;
        continue;
      }
      if (ch === quote) {
        quote = null;
      }
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
    } else if (ch === "[") {
      bracketDepth += 1;
    } else if (ch === "]") {
      bracketDepth -= 1;
    } else if (ch === "{") {
      braceDepth += 1;
    } else if (ch === "}") {
      braceDepth -= 1;
    }
  }
  return quote === null && bracketDepth === 0 && braceDepth === 0;
}

interface TomlSectionSpan {
  readonly path: ReadonlyArray<string> | null; // null = array-of-tables [[...]]
  readonly startLine: number;
  readonly endLine: number; // exclusive
}

function scanTomlSections(
  lines: ReadonlyArray<string>,
): Array<TomlSectionSpan> {
  const sections: Array<TomlSectionSpan> = [];
  let currentPath: ReadonlyArray<string> | null = [];
  let currentStart = 0;
  let multilineDelim: '"""' | "'''" | null = null;

  for (let i = 0; i < lines.length; i += 1) {
    const rawLine = (lines[i] ?? "").replace(/\r?\n$/u, "");
    if (multilineDelim !== null) {
      if (rawLine.includes(multilineDelim)) {
        multilineDelim = null;
      }
      continue;
    }
    const { body } = stripTomlCommentFromLine(rawLine);
    const trimmed = body.trim();
    if (trimmed.startsWith("[[") && trimmed.endsWith("]]")) {
      sections.push({ path: currentPath, startLine: currentStart, endLine: i });
      currentPath = null;
      currentStart = i + 1;
      continue;
    }
    if (trimmed.startsWith("[") && trimmed.endsWith("]")) {
      const parsed = parseTomlKeySegments(trimmed.slice(1, -1));
      if (parsed !== null) {
        sections.push({
          path: currentPath,
          startLine: currentStart,
          endLine: i,
        });
        currentPath = parsed;
        currentStart = i + 1;
        continue;
      }
    }
    const eqIdx = body.indexOf("=");
    if (eqIdx >= 0) {
      const rhs = body.slice(eqIdx + 1).trim();
      if (
        (rhs.startsWith('"""') && !rhs.slice(3).includes('"""')) ||
        (rhs.startsWith("'''") && !rhs.slice(3).includes("'''"))
      ) {
        multilineDelim = rhs.startsWith('"""') ? '"""' : "'''";
      }
    }
  }
  sections.push({
    path: currentPath,
    startLine: currentStart,
    endLine: lines.length,
  });
  return sections;
}

function pathsEqual(
  a: ReadonlyArray<string>,
  b: ReadonlyArray<string>,
): boolean {
  return a.length === b.length && a.every((seg, idx) => seg === b[idx]);
}

function findEqualsIndex(body: string): number {
  let quote: "'" | '"' | null = null;
  for (let i = 0; i < body.length; i += 1) {
    const ch = body[i] ?? "";
    if (quote !== null) {
      if (quote === '"' && ch === "\\") {
        i += 1;
        continue;
      }
      if (ch === quote) {
        quote = null;
      }
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
    } else if (ch === "=") {
      return i;
    }
  }
  return -1;
}

function patchTomlPreserving(
  originalText: string,
  expectedDoc: Record<string, unknown>,
  changes: ReadonlyArray<FieldEntry>,
): string {
  const lines = splitLinesPreserveEndings(originalText);
  const firstEnding = lines.find((line) => line.endsWith("\n"));
  const newline =
    firstEnding !== undefined && firstEnding.endsWith("\r\n") ? "\r\n" : "\n";

  for (const [fieldPath, desiredValue] of changes) {
    const sections = scanTomlSections(lines);
    const formattedValue = formatTomlScalar(desiredValue);
    let patchedExisting = false;

    for (const sec of sections) {
      if (sec.path === null) {
        continue;
      }
      if (sec.path.length >= fieldPath.length) {
        continue;
      }
      const prefixMatches = sec.path.every(
        (seg, idx) => seg === fieldPath[idx],
      );
      if (!prefixMatches) {
        continue;
      }
      const expectedKey = fieldPath.slice(sec.path.length);
      for (let lineIdx = sec.startLine; lineIdx < sec.endLine; lineIdx += 1) {
        const line = lines[lineIdx] ?? "";
        const ending = line.endsWith("\r\n")
          ? "\r\n"
          : line.endsWith("\n")
            ? "\n"
            : "";
        const lineNoEnd = line.slice(0, line.length - ending.length);
        const { body, comment } = stripTomlCommentFromLine(lineNoEnd);
        const eqIdx = findEqualsIndex(body);
        if (eqIdx < 0) {
          continue;
        }
        const lhs = body.slice(0, eqIdx);
        const keySegs = parseTomlKeySegments(lhs.trim());
        if (keySegs === null || !pathsEqual(keySegs, expectedKey)) {
          continue;
        }
        const rhs = body.slice(eqIdx + 1);
        if (!isBalancedSingleLineTomlValue(rhs)) {
          throw new ConfigurationError({
            message: `Refusing to patch multi-line TOML value for ${fieldPath.join(".")} without corrupting formatting`,
          });
        }
        lines[lineIdx] =
          `${lhs.trimEnd()} = ${formattedValue}${comment}${ending}`;
        patchedExisting = true;
        break;
      }
      if (patchedExisting) {
        break;
      }
    }

    if (patchedExisting) {
      continue;
    }

    const tablePath = fieldPath.slice(0, -1);
    const leafKey = fieldPath[fieldPath.length - 1] ?? "";
    const newLine = `${formatTomlKeySegment(leafKey)} = ${formattedValue}${newline}`;

    const matchingSection = sections.find(
      (sec) => sec.path !== null && pathsEqual(sec.path, tablePath),
    );
    if (matchingSection !== undefined) {
      let insertAt = matchingSection.endLine;
      while (
        insertAt > matchingSection.startLine &&
        (lines[insertAt - 1] ?? "").trim().length === 0
      ) {
        insertAt -= 1;
      }
      if (insertAt > 0) {
        const prev = lines[insertAt - 1] ?? "";
        if (!prev.endsWith("\n")) {
          lines[insertAt - 1] = `${prev}${newline}`;
        }
      }
      lines.splice(insertAt, 0, newLine);
      continue;
    }

    if (lines.length > 0) {
      const last = lines[lines.length - 1] ?? "";
      if (!last.endsWith("\n")) {
        lines[lines.length - 1] = `${last}${newline}`;
      }
      if (last.trim().length > 0) {
        lines.push(newline);
      }
    }
    if (tablePath.length > 0) {
      lines.push(
        `[${tablePath.map(formatTomlKeySegment).join(".")}]${newline}`,
      );
    }
    lines.push(newLine);
  }

  const rendered = lines.join("");
  let reparsed: unknown;
  try {
    reparsed = Bun.TOML.parse(rendered);
  } catch (error) {
    throw new ConfigurationError({
      message: `Patched TOML failed round-trip parse: ${error instanceof Error ? error.message : String(error)}`,
    });
  }
  if (!isPlainRecord(reparsed) || !deepEqual(reparsed, expectedDoc)) {
    throw new ConfigurationError({
      message:
        "Refusing to write TOML patch because round-trip verification detected a structural mismatch",
    });
  }
  return rendered;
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

  const doc = parseDocument(data, syntax);
  const changedFields: Array<FieldEntry> = [];
  for (const [fieldPath, desiredValue] of fields) {
    let table: Record<string, unknown> = doc;
    for (let i = 0; i < fieldPath.length - 1; i += 1) {
      const key = fieldPath[i] ?? "";
      const existing = table[key];
      if (existing === undefined) {
        const next: Record<string, unknown> = {};
        table[key] = next;
        table = next;
      } else if (isPlainRecord(existing)) {
        table = existing;
      } else {
        throw new ConfigurationError({
          message: `A managed ${syntax.toUpperCase()} key traverses a non-table: ${fieldPath.join(".")}`,
        });
      }
    }
    const leafKey = fieldPath[fieldPath.length - 1] ?? "";
    if (!(leafKey in table) || !deepEqual(table[leafKey], desiredValue)) {
      table[leafKey] = desiredValue;
      changedFields.push([fieldPath, desiredValue]);
    }
  }

  if (data !== null && changedFields.length === 0) {
    return data;
  }

  const originalText = data !== null ? stripBom(data).text : "";
  const rendered =
    syntax === "json"
      ? `${JSON.stringify(doc, null, 2)}\n`
      : patchTomlPreserving(originalText, doc, changedFields);
  return prependBomIfNeeded(new TextEncoder().encode(rendered), hasBom);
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

export function desiredConfigurations(options: {
  readonly publicRoot: string | null;
  readonly privateRoot: string | null;
  readonly roots: DeviceRoots;
  readonly platform: Platform;
  readonly environ?: Readonly<Record<string, string | undefined>> | undefined;
}): ReadonlyArray<ConfigurationItem> {
  const { publicRoot, privateRoot, roots, platform } = options;
  const environ = options.environ ?? process.env;
  const result: Array<ConfigurationItem> = [];

  if (publicRoot !== null) {
    const misePath = path.join(publicRoot, "config", "mise", "config.toml");
    if (fs.existsSync(misePath) && fs.statSync(misePath).isFile()) {
      const parsed: unknown = Bun.TOML.parse(fs.readFileSync(misePath, "utf8"));
      if (
        !isPlainRecord(parsed) ||
        !isPlainRecord(parsed["tools"]) ||
        Object.keys(parsed).some((k) => k !== "tools" && k !== "env") ||
        Object.values(parsed).some((v) => !isPlainRecord(v))
      ) {
        throw new ConfigurationError({
          message:
            "Public mise configuration must contain only a tools table and an optional env table",
        });
      }
      const fields: Array<FieldEntry> = Object.entries(parsed["tools"]).map(
        ([k, v]) => [["tools", k], v] as const,
      );
      if (isPlainRecord(parsed["env"])) {
        fields.push(...leafFields(parsed["env"], ["env"]));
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
      const parsed: unknown = Bun.TOML.parse(fs.readFileSync(npmPath, "utf8"));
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
        throw new ConfigurationError({
          message:
            "Public npm configuration must contain only top-level string, integer or boolean keys",
        });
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
      const parsed: unknown = Bun.TOML.parse(fs.readFileSync(bunPath, "utf8"));
      const fields = isPlainRecord(parsed) ? leafFields(parsed) : [];
      if (fields.length === 0) {
        throw new ConfigurationError({
          message: "Public bun configuration must name at least one key",
        });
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
    if (fs.existsSync(chromePath) && fs.statSync(chromePath).isFile()) {
      const parsed: unknown = Bun.TOML.parse(
        fs.readFileSync(chromePath, "utf8"),
      );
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
        throw new ConfigurationError({
          message:
            "agent-browser Chrome candidates need a list of paths for each of macos, linux and windows",
        });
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
      const settingsRaw: unknown = Bun.TOML.parse(
        fs.readFileSync(path.join(pstackDir, "runtime.toml"), "utf8"),
      );
      if (
        !isPlainRecord(settingsRaw) ||
        typeof settingsRaw["spawn_overrides"] !== "boolean" ||
        Object.keys(settingsRaw).some(
          (k) => k !== "spawn_overrides" && k !== "excluded_codex_models",
        )
      ) {
        throw new ConfigurationError({
          message:
            "Pstack runtime configuration needs boolean spawn_overrides and optional excluded_codex_models",
        });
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
        throw new ConfigurationError({
          message:
            "Pstack excluded_codex_models must be a list of nonempty bare model slugs",
        });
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
          throw new ConfigurationError({
            message: `Excluded Codex model for ${entry.section}/${entry.role}: ${slug} (excluded_codex_models)`,
          });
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
      const parsed: unknown = Bun.TOML.parse(
        fs.readFileSync(codexSettings, "utf8"),
      );
      const fields = isPlainRecord(parsed) ? leafFields(parsed) : [];
      if (fields.length === 0) {
        throw new ConfigurationError({
          message: "Private Codex settings must name at least one key",
        });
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
