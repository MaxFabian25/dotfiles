import { isPlainRecord } from "./host-state.ts";

const YAML_SAFE_BARE_RE = /^[A-Za-z0-9_./+$-][A-Za-z0-9 _./+$@:-]*$/u;
const YAML_RESERVED_RE =
  /^(?:true|false|yes|no|on|off|null|~|[-+]?(?:0x[0-9a-f]+|0o[0-7]+|\d+(?:\.\d+)?(?:e[-+]?\d+)?)|\.inf|-\.inf|\.nan)$/iu;

function formatYamlScalar(value: unknown): string {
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
  if (
    value.length > 0 &&
    !value.startsWith(" ") &&
    !value.endsWith(" ") &&
    !value.startsWith("-") &&
    !value.includes(": ") &&
    !value.endsWith(":") &&
    !value.includes(" #") &&
    !value.includes("\n") &&
    !value.includes("\r") &&
    !YAML_RESERVED_RE.test(value) &&
    YAML_SAFE_BARE_RE.test(value)
  ) {
    return value;
  }
  return JSON.stringify(value);
}

function emitYamlValue(
  value: unknown,
  indent: number,
  lines: Array<string>,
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
        emitYamlValue(item, indent + 2, lines);
      } else {
        lines.push(`${pad}- ${formatYamlScalar(item)}`);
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
      const formattedKey = formatYamlScalar(key);
      if (Array.isArray(val)) {
        if (val.length === 0) {
          lines.push(`${pad}${formattedKey}: []`);
        } else {
          lines.push(`${pad}${formattedKey}:`);
          emitYamlValue(val, indent + 2, lines);
        }
      } else if (isPlainRecord(val)) {
        if (Object.keys(val).length === 0) {
          lines.push(`${pad}${formattedKey}: {}`);
        } else {
          lines.push(`${pad}${formattedKey}:`);
          emitYamlValue(val, indent + 2, lines);
        }
      } else {
        lines.push(`${pad}${formattedKey}: ${formatYamlScalar(val)}`);
      }
    }
    return;
  }
  lines.push(`${pad}${formatYamlScalar(value)}`);
}

/**
 * Emit deterministic YAML preserving key insertion order (matching PyYAML's
 * `safe_dump(data, sort_keys=False, allow_unicode=True)`).
 */
export function dumpSimpleYaml(value: unknown): string {
  const lines: Array<string> = [];
  emitYamlValue(value, 0, lines);
  return `${lines.join("\n")}\n`;
}
