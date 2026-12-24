import { jsonText } from "@dotfiles/platform/json";
import { compareCodeUnits, isPlainRecord } from "./host-state.ts";
import { canonicalizeEntry } from "./description.ts";
import type { Lock, LooseSkill, NoteRule, Package } from "./description.ts";

// Comparison of local evidence preserves the values a config reader can return, including
// integers beyond JSON's interoperable range. Lock and receipt hashes use JCS instead.
export function comparisonKey(value: unknown): string {
  if (value === null || value === undefined) {
    return "null";
  }
  if (
    typeof value === "boolean" ||
    typeof value === "number" ||
    typeof value === "bigint"
  ) {
    return String(value);
  }
  if (typeof value === "string") {
    return jsonText(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map(comparisonKey).join(",")}]`;
  }
  if (isPlainRecord(value)) {
    const entries = Object.entries(value)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => compareCodeUnits(a, b));
    return `{${entries.map(([key, item]) => `${jsonText(key)}:${comparisonKey(item)}`).join(",")}}`;
  }
  throw new TypeError(`Unsupported JSON value: ${typeof value}`);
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
