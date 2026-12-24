import { jsonText } from "@dotfiles/platform/json";
import { isPlainRecord } from "./host-state.ts";

// YAML 1.1 + 1.2 ambiguous scalars that PyYAML or Bun.YAML resolve to non-strings
// when emitted unquoted (booleans, null, ints including underscores/binary/octal/hex/sexagesimal,
// floats including `.5`/`+.5`/`+.inf`/`.nan`, ISO dates/timestamps, merge/value indicators).
const YAML_RESERVED_RE =
  /^(?:y|yes|n|no|true|false|on|off|null|~|<<|=|[-+]?(?:0b[01_]+|0o?[0-7_]+|0x[0-9a-f_]+|(?:0|[1-9][0-9_]*)(?::[0-5]?[0-9])*|(?:\d[0-9_]*\.[0-9_]*|\.[0-9_]+)(?:e[-+]?\d+)?|\d[0-9_]*e[-+]?\d+|\d[0-9_]*(?::[0-5]?[0-9])+\.[0-9_]*|\.(?:inf|nan))|\d{4}-\d{1,2}-\d{1,2}(?:(?:[Tt]|[ \t]+)\d{1,2}:\d{2}:\d{2}(?:\.\d*)?(?:[ \t]*(?:Z|[-+]\d{1,2}(?::\d{2})?))?)?)$/iu;

const BLOCK_START_INDICATORS = new Set([
  ",",
  "[",
  "]",
  "{",
  "}",
  "#",
  "&",
  "*",
  "!",
  "|",
  ">",
  "'",
  '"',
  "%",
  "@",
  "`",
]);

function hasDisallowedControl(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (
      code < 0x20 ||
      code === 0x7f ||
      code === 0x85 ||
      code === 0x2028 ||
      code === 0x2029
    ) {
      return true;
    }
  }
  return false;
}

function canEmitPlain(value: string): boolean {
  if (value.length === 0) {
    return false;
  }
  const first = value[0] ?? "";
  const last = value[value.length - 1] ?? "";
  if (first === " " || last === " " || first === "\t" || last === "\t") {
    return false;
  }
  if (BLOCK_START_INDICATORS.has(first)) {
    return false;
  }
  if (
    (first === "-" || first === "?" || first === ":") &&
    (value.length === 1 || value[1] === " " || value[1] === "\t")
  ) {
    return false;
  }
  if (last === ":") {
    return false;
  }
  if (hasDisallowedControl(value)) {
    return false;
  }
  if (
    value.includes(": ") ||
    value.includes(":\t") ||
    value.includes(" #") ||
    value.includes("\t#")
  ) {
    return false;
  }
  if (YAML_RESERVED_RE.test(value)) {
    return false;
  }
  return true;
}

function wrapSingleLineText(
  text: string,
  columnStart: number,
  continuationIndent: number,
  bestWidth: number,
): string {
  if (columnStart + text.length <= bestWidth) {
    return text;
  }
  const pad = " ".repeat(continuationIndent);
  const out: Array<string> = [];
  let line = "";
  let col = columnStart;
  let i = 0;
  while (i < text.length) {
    if (text[i] === " ") {
      let end = i;
      while (end < text.length && text[end] === " ") {
        end += 1;
      }
      const spaces = text.slice(i, end);
      let nextWordEnd = end;
      while (nextWordEnd < text.length && text[nextWordEnd] !== " ") {
        nextWordEnd += 1;
      }
      const nextWord = text.slice(end, nextWordEnd);
      if (
        spaces.length === 1 &&
        line.length > 0 &&
        col > bestWidth &&
        nextWord.length > 0
      ) {
        out.push(line);
        line = `${pad}${nextWord}`;
        col = continuationIndent + nextWord.length;
        i = nextWordEnd;
        continue;
      }
      line += spaces;
      col += spaces.length;
      i = end;
    } else {
      let end = i;
      while (end < text.length && text[end] !== " ") {
        end += 1;
      }
      const word = text.slice(i, end);
      line += word;
      col += word.length;
      i = end;
    }
  }
  if (line.length > 0) {
    out.push(line);
  }
  return out.join("\n");
}

function formatYamlScalar(
  value: unknown,
  columnStart: number,
  continuationIndent: number,
  bestWidth: number,
): string {
  if (value === null || value === undefined) {
    return "null";
  }
  if (typeof value === "boolean") {
    return value ? "true" : "false";
  }
  if (typeof value === "number") {
    return Number.isFinite(value) ? String(value) : "null";
  }
  if (typeof value !== "string") {
    return JSON.stringify(value);
  }
  if (canEmitPlain(value)) {
    return wrapSingleLineText(
      value,
      columnStart,
      continuationIndent,
      bestWidth,
    );
  }
  if (!hasDisallowedControl(value)) {
    const escaped = value.replaceAll("'", "''");
    const wrapped = wrapSingleLineText(
      escaped,
      columnStart + 1,
      continuationIndent,
      bestWidth,
    );
    return `'${wrapped}'`;
  }
  return jsonText(value);
}

function emitYamlValue(
  value: unknown,
  indent: number,
  lines: Array<string>,
  bestWidth: number,
): void {
  const pad = " ".repeat(indent);
  if (Array.isArray(value)) {
    if (value.length === 0) {
      lines.push(`${pad}[]`);
      return;
    }
    for (const item of value) {
      if (isPlainRecord(item) || Array.isArray(item)) {
        lines.push(`${pad}-`);
        emitYamlValue(item, indent + 2, lines, bestWidth);
      } else {
        const prefix = `${pad}- `;
        lines.push(
          `${prefix}${formatYamlScalar(item, prefix.length, indent + 2, bestWidth)}`,
        );
      }
    }
    return;
  }
  if (isPlainRecord(value)) {
    const entries = Object.entries(value);
    if (entries.length === 0) {
      lines.push(`${pad}{}`);
      return;
    }
    for (const [key, val] of entries) {
      const formattedKey = formatYamlScalar(key, indent, indent + 2, bestWidth);
      if (Array.isArray(val)) {
        if (val.length === 0) {
          lines.push(`${pad}${formattedKey}: []`);
        } else {
          lines.push(`${pad}${formattedKey}:`);
          emitYamlValue(val, indent + 2, lines, bestWidth);
        }
      } else if (isPlainRecord(val)) {
        if (Object.keys(val).length === 0) {
          lines.push(`${pad}${formattedKey}: {}`);
        } else {
          lines.push(`${pad}${formattedKey}:`);
          emitYamlValue(val, indent + 2, lines, bestWidth);
        }
      } else {
        const prefix = `${pad}${formattedKey}: `;
        lines.push(
          `${prefix}${formatYamlScalar(val, prefix.length, indent + 2, bestWidth)}`,
        );
      }
    }
    return;
  }
  lines.push(`${pad}${formatYamlScalar(value, indent, indent + 2, bestWidth)}`);
}

/**
 * Emit deterministic YAML preserving key insertion order, matching PyYAML's
 * `safe_dump(data, sort_keys=False, allow_unicode=True, width=...)` scalar
 * quoting (plain scalars when safe, single-quoted otherwise, double-quoted for
 * control characters) and line wrapping.
 */
export function dumpSimpleYaml(
  value: unknown,
  options?: { readonly width?: number | undefined },
): string {
  const bestWidth = options?.width ?? 80;
  const lines: Array<string> = [];
  emitYamlValue(value, 0, lines, bestWidth);
  return `${lines.join("\n")}\n`;
}
