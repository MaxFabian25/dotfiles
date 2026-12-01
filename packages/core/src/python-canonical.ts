import { compareCodeUnits, isPlainRecord } from "./host-state.ts";
import { canonicalizeEntry } from "./description.ts";
import type { Lock, LooseSkill, NoteRule, Package } from "./description.ts";

// Receipts and projection intents that the Python engine wrote hold digests of Python's
// json.dumps(..., sort_keys=True, ensure_ascii=False), so the plan reproduces those bytes: compact
// separators without an indent, and Python's ", "/": " layout with one. JSON.stringify escapes strings
// as Python does with ensure_ascii=False. A whole-number float such as 3.0 reads back as 3 here, so a
// value Python spells "3.0" digests differently; no managed value holds one.
export function pythonJson(
  value: unknown,
  options?: { readonly indent?: number | undefined },
): string {
  const indent = options?.indent;
  const render = (item: unknown, depth: number): string => {
    if (item === null || item === undefined) {
      return "null";
    }
    if (typeof item === "boolean") {
      return item ? "true" : "false";
    }
    if (typeof item === "number" || typeof item === "bigint") {
      return String(item);
    }
    if (typeof item === "string") {
      return JSON.stringify(item);
    }
    const open =
      indent === undefined ? "" : `\n${" ".repeat(indent * (depth + 1))}`;
    const close = indent === undefined ? "" : `\n${" ".repeat(indent * depth)}`;
    const keySep = indent === undefined ? ":" : ": ";
    if (Array.isArray(item)) {
      if (item.length === 0) {
        return "[]";
      }
      const parts = item.map((elem: unknown) => render(elem, depth + 1));
      return `[${open}${parts.join(`,${open}`)}${close}]`;
    }
    if (isPlainRecord(item)) {
      const entries = Object.entries(item)
        .filter(([, v]) => v !== undefined)
        .sort(([a], [b]) => compareCodeUnits(a, b));
      if (entries.length === 0) {
        return "{}";
      }
      const parts = entries.map(
        ([k, v]) => `${JSON.stringify(k)}${keySep}${render(v, depth + 1)}`,
      );
      return `{${open}${parts.join(`,${open}`)}${close}}`;
    }
    throw new TypeError(`Unsupported JSON value: ${typeof item}`);
  };
  return render(value, 0);
}

// Python's json.dumps(value) with its defaults, which rendered plugin templates embed: ", " and ": "
// separators, DEL and non-ASCII escaped as \uXXXX UTF-16 code units, and keys in insertion order unless
// sortKeys is set.
export function pythonJsonDumps(
  value: unknown,
  options?: { readonly sortKeys?: boolean | undefined },
): string {
  const sortKeys = options?.sortKeys === true;
  const render = (item: unknown): string => {
    if (item === null || item === undefined) {
      return "null";
    }
    if (typeof item === "boolean") {
      return item ? "true" : "false";
    }
    if (typeof item === "number" || typeof item === "bigint") {
      return String(item);
    }
    if (typeof item === "string") {
      const quoted = JSON.stringify(item);
      let out = "";
      for (let index = 0; index < quoted.length; index += 1) {
        const unit = quoted.charCodeAt(index);
        out +=
          unit > 0x7e
            ? `\\u${unit.toString(16).padStart(4, "0")}`
            : quoted.charAt(index);
      }
      return out;
    }
    if (Array.isArray(item)) {
      return `[${item.map(render).join(", ")}]`;
    }
    if (isPlainRecord(item)) {
      const entries = Object.entries(item).filter(([, v]) => v !== undefined);
      if (sortKeys) {
        entries.sort(([a], [b]) => compareCodeUnits(a, b));
      }
      return `{${entries.map(([k, v]) => `${render(k)}: ${render(v)}`).join(", ")}}`;
    }
    throw new TypeError(`Unsupported JSON value: ${typeof item}`);
  };
  return render(value);
}

// Python's == on JSON values: dicts compare without regard to key order, a bool equals the number
// it stands for, and arbitrary-precision bigints compare accurately with numbers.
export function pythonEquals(a: unknown, b: unknown): boolean {
  const numOf = (v: unknown): number | bigint | null => {
    if (typeof v === "boolean") {
      return v ? 1 : 0;
    }
    if (typeof v === "number" || typeof v === "bigint") {
      return v;
    }
    return null;
  };
  const na = numOf(a);
  const nb = numOf(b);
  if (na !== null || nb !== null) {
    if (na === null || nb === null) {
      return false;
    }
    if (typeof na === "bigint" && typeof nb === "number") {
      return Number.isFinite(nb) && Number.isInteger(nb) && BigInt(nb) === na;
    }
    if (typeof na === "number" && typeof nb === "bigint") {
      return Number.isFinite(na) && Number.isInteger(na) && BigInt(na) === nb;
    }
    return na === nb;
  }
  if (a === b) {
    return true;
  }
  if (Array.isArray(a) || Array.isArray(b)) {
    return (
      Array.isArray(a) &&
      Array.isArray(b) &&
      a.length === b.length &&
      a.every((item, index) => pythonEquals(item, b[index]))
    );
  }
  if (!isPlainRecord(a) || !isPlainRecord(b)) {
    return false;
  }
  const left = Object.entries(a);
  return (
    left.length === Object.keys(b).length &&
    left.every(([key, value]) => key in b && pythonEquals(value, b[key]))
  );
}

// description._canonical of whole entries: the intent form plus the name, visibility and note that
// intent leaves out.
export function canonicalPackage(
  entry: Package | LooseSkill,
): Record<string, unknown> {
  return {
    ...canonicalizeEntry(entry),
    name: entry.name,
    visibility: entry.visibility,
    note: entry.note,
  };
}

export function canonicalLock(lock: Lock): Record<string, unknown> {
  const trees: Record<string, unknown> = {};
  for (const [host, tree] of Object.entries(lock.trees)) {
    if (tree !== undefined) {
      trees[host] = {
        type: "LockedTree",
        version: tree.version,
        digest: tree.digest,
      };
    }
  }
  return {
    type: "Lock",
    intent: lock.intent,
    trees,
    roles: { ...lock.roles },
    placements: { ...lock.placements },
    hooks: lock.hooks,
  };
}

export function canonicalNoteRules(
  rules: ReadonlyArray<NoteRule>,
): ReadonlyArray<Record<string, unknown>> {
  return rules.map((rule) => ({
    type: "NoteRule",
    match: rule.match,
    note: rule.note,
  }));
}
