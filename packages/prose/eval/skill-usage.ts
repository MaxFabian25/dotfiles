// Check which Prose each writer loaded and list the skills and skill files it used.
//
// Usage: skill-usage.ts [--work DIR] LABEL
// Reads each run's stream.jsonl (Claude) or rollout.jsonl (Codex) and writes runs/LABEL/skill-usage.md.
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import { Effect, Schema } from "effect";
import {
  EvalError,
  decodeJson,
  exists,
  io,
  parse,
  readJson,
  readMeta,
  runCli,
  seatDirs,
  stringArg,
  workDir,
  write,
} from "./harness.ts";
import type { Env } from "./harness.ts";
import {
  PyFloat,
  comparePaths,
  compareStr,
  dumps,
  findPairs,
  glob,
  isDict,
  isList,
  isRelativeTo,
  joinPath,
  loads,
  numberOf,
  pathName,
  pathParent,
  pyEquals,
  pyRe,
  pyStr,
  readText,
  readTextIgnore,
  splitlines,
  truthy,
} from "./python-compat.ts";
import type { ParserSpec, Py, PyDict } from "./python-compat.ts";

const SPEC: ParserSpec = {
  prog: "skill-usage.ts",
  description:
    "Check which Prose each writer loaded and list the skills and skill files it used.",
  args: [{ dest: "label" }, { flag: "--work", dest: "work" }],
};

export const claudeJson = (home: string): string =>
  joinPath(home, ".claude.json");

/** Where the installed Prose lives for Claude and for Codex. */
export const installed = (home: string): readonly [string, string] => [
  joinPath(home, ".claude/marketplaces/codex-aligned/plugins/prose"),
  joinPath(home, ".codex/plugins/cache/personal/prose"),
];

const SKILL_PATH = pyRe(
  "((?:[^\\s\\\"'`]*/)?(?<![\\w-])skills/([\\w.:-]+)/[^\\s\\\"'`]*?\\.(?:md|csv|py|js))",
  "g",
);
const CODEX_ROOT = pyRe("^- `(r\\d+)` = `([^`]+)`$", "mg");
const CODEX_SKILL = pyRe("^- ([\\w:.-]+): .*\\(file: ([^)\\s]+)\\)$", "mg");

/** dict.get on a json value, which must be a dict as in Python. */
export const get = (value: Py | undefined, key: string): Py => {
  if (!isDict(value))
    throw new TypeError(`'${typeof value}' object has no attribute 'get'`);
  return value.get(key) ?? null;
};

/** value or {}, as Python's "x or {}". */
const orDict = (value: Py): Py => (truthy(value) ? value : new Map());

/** Items Python would iterate over in "for item in value or []". */
const iterate = (value: Py): ReadonlyArray<Py> => {
  if (!truthy(value)) return [];
  if (isList(value)) return value;
  if (typeof value === "string") return Array.from(value);
  if (value instanceof Map) return [...value.keys()];
  throw new TypeError("the value is not iterable");
};

/** The json lines of a transcript, skipping lines that are not json. */
export const records = (file: string): Array<Py> =>
  splitlines(readTextIgnore(file)).flatMap((line) => {
    try {
      return [loads(line)];
    } catch {
      return [];
    }
  });

/** The newest Codex rollout of SESSION. */
export const codexRollout = (
  home: string,
  session: string,
): string | undefined =>
  glob(joinPath(home, ".codex", "sessions"), `*/*/*/rollout-*${session}.jsonl`)
    .sort(comparePaths)
    .at(-1);

/** (tool name, arguments as JSON text) for each tool call in a Claude stream or a Codex rollout. */
export const toolCalls = (file: string): Array<readonly [Py, string]> => {
  const calls: Array<readonly [Py, string]> = [];
  for (const entry of records(file)) {
    const content = get(orDict(get(entry, "message")), "content");
    for (const block of isList(content) ? content : []) {
      if (get(block, "type") === "tool_use") {
        calls.push([get(block, "name"), dumps(get(block, "input"))]);
      }
    }
    const payload = orDict(get(entry, "payload"));
    const type = get(payload, "type");
    if (
      type === "function_call" ||
      type === "custom_tool_call" ||
      type === "local_shell_call"
    ) {
      const args = get(payload, "arguments");
      const input = get(payload, "input");
      calls.push([
        get(payload, "name"),
        dumps(truthy(args) ? args : truthy(input) ? input : payload),
      ]);
    }
  }
  return calls;
};

/** Counts keyed as a Python Counter keys them: by value, with ints and floats that are equal as one. */
export class Counter {
  private readonly counts = new Map<string, { name: Py; count: number }>();

  private static keyOf(name: Py): string {
    if (name === null) return "None";
    if (typeof name === "string") return `s${name}`;
    const n = typeof name === "boolean" ? Number(name) : numberOf(name);
    if (n !== undefined) return `n${String(n)}`;
    throw new TypeError(`unhashable type: ${pyStr(name)}`);
  }

  add(name: Py, count = 1): void {
    const key = Counter.keyOf(name);
    const seen = this.counts.get(key);
    if (seen === undefined) this.counts.set(key, { name, count });
    else seen.count += count;
  }

  /** Counter addition: counts that stay positive, in first-seen order. */
  merge(other: Counter): void {
    for (const [name, count] of other.items()) this.add(name, count);
  }

  items(): Array<readonly [Py, number]> {
    return Array.from(this.counts.values(), (c) => [c.name, c.count] as const);
  }
}

/** Skill tool calls by the skill name the writer passed. */
export const skillCalls = (file: string): Counter => {
  const counter = new Counter();
  for (const [name, args] of toolCalls(file)) {
    if (name === "Skill") counter.add(get(loads(args), "skill"));
  }
  return counter;
};

/** Paths of the plugins named prose in a Claude stream's init event. */
export const claudeProse = (stream: string): Array<Py> => {
  for (const entry of records(stream)) {
    if (get(entry, "subtype") === "init") {
      return iterate(get(entry, "plugins")).flatMap((p) => {
        if (get(p, "name") !== "prose") return [];
        return [isDict(p) && p.has("path") ? get(p, "path") : ""];
      });
    }
  }
  return [];
};

/** SKILL.md paths of the Prose skills in the skill list Codex gave the model. */
export const codexProse = (rollout: string): Array<Py> => {
  for (const entry of records(rollout)) {
    for (const item of iterate(get(orDict(get(entry, "payload")), "content"))) {
      const raw = isDict(item) ? get(item, "text") : "";
      const text = truthy(raw) ? raw : "";
      if (typeof text !== "string") {
        throw new TypeError("a content item's text is not a string");
      }
      if (!text.includes("<skills_instructions>")) continue;
      const roots = new Map(findPairs(CODEX_ROOT, text));
      const found: Array<Py> = [];
      for (const [name, short] of findPairs(CODEX_SKILL, text)) {
        if (
          name === "charts" ||
          name === "prose" ||
          name === "prose-maintainer" ||
          name.startsWith("prose:")
        ) {
          const slash = short.indexOf("/");
          const root = slash === -1 ? short : short.slice(0, slash);
          const rest = slash === -1 ? "" : short.slice(slash + 1);
          const base = roots.get(root);
          found.push(base === undefined ? short : `${base}/${rest}`);
        }
      }
      return found;
    }
  }
  return [];
};

export type Loaded = "candidate" | "installed" | "both" | "none";

/** Name what loaded: candidate, installed, both, or none. CANDIDATE is the candidate's root or undefined. */
export const whichProse = (
  paths: ReadonlyArray<Py>,
  candidate: string | undefined,
  home: string,
): Loaded => {
  const strings = paths.map((p) => {
    if (typeof p !== "string")
      throw new TypeError("a plugin path is not a string");
    return p;
  });
  const cand =
    candidate !== undefined && strings.some((p) => isRelativeTo(p, candidate));
  const inst = strings.some((p) =>
    installed(home).some((root) => isRelativeTo(p, root)),
  );
  if (cand && inst) return "both";
  if (cand) return "candidate";
  return inst ? "installed" : "none";
};

// One skill's counter in ~/.claude.json. Entries are decoded only when a writer's
// calls touch them, so an unrelated entry in another shape does not stop the restore.
const UsageEntry = Schema.Struct({ usageCount: Schema.Finite });

const usageOf = Effect.fnUntraced(function* (data: Py) {
  const usage = yield* io(() => get(data, "skillUsage"));
  if (!truthy(usage)) return new Map<string, Py>();
  if (!isDict(usage)) {
    return yield* new EvalError({ message: "skillUsage is not a JSON object" });
  }
  return usage;
});

/** Claude's skill usage counters, keyed by skill. */
export const usageSnapshot = Effect.fnUntraced(function* (file: string) {
  return yield* usageOf(yield* readJson(file));
});

const subtract = (count: Py, calls: number): Py => {
  const n = numberOf(count) ?? 0;
  return count instanceof PyFloat ? new PyFloat(n - calls) : n - calls;
};

/**
 * Take the writers' Skill calls back off Claude's skill usage counters.
 *
 * BEFORE is the snapshot from before the runs; INVOKED counts Skill calls by the name the writer
 * passed. Counts that other sessions added meanwhile stay. Returns the keys changed.
 */
export const restoreUsage = Effect.fnUntraced(function* (
  before: PyDict,
  invoked: ReadonlyArray<readonly [Py, number]>,
  file: string,
) {
  const data = yield* readJson(file);
  const usage = yield* usageOf(data);
  const changed: Array<string> = [];
  for (const [name, calls] of invoked) {
    let key: string | undefined =
      typeof name === "string" && usage.has(name) && name !== ""
        ? name
        : undefined;
    key ??= [...usage.keys()].find(
      (k) =>
        k.split(":").at(-1) === name &&
        !pyEquals(usage.get(k), before.get(k) ?? null),
    );
    if (key === undefined) continue;
    const old = before.get(key) ?? null;
    const current = usage.get(key) ?? null;
    yield* decodeJson(UsageEntry, current, `skillUsage ${key}`);
    if (!isDict(current)) continue;
    const count = subtract(current.get("usageCount") ?? 0, calls);
    const value = numberOf(count) ?? 0;
    if (old === null && value <= 0) usage.delete(key);
    else if (old !== null) {
      const { usageCount } = yield* decodeJson(
        UsageEntry,
        old,
        `before ${key}`,
      );
      if (value <= usageCount && isDict(old)) usage.set(key, new Map(old));
      else current.set("usageCount", count);
    } else current.set("usageCount", count);
    changed.push(key);
  }
  if (changed.length > 0) {
    yield* io(() => {
      const tmp = joinPath(
        pathParent(file),
        `${pathName(file)}.eval-${crypto.randomBytes(3).toString("hex")}`,
      );
      fs.writeFileSync(tmp, dumps(data, { indent: 2, ensureAscii: false }));
      fs.chmodSync(tmp, fs.statSync(file).mode & 0o777);
      fs.renameSync(tmp, file);
    });
  }
  return changed;
});

const transcript = (seatDir: string): string =>
  joinPath(
    seatDir,
    exists(joinPath(seatDir, "stream.jsonl"))
      ? "stream.jsonl"
      : "rollout.jsonl",
  );

export const report = Effect.fnUntraced(function* (
  work: string,
  label: string,
) {
  const rows = [
    "| Run | Prose loaded | Skill tool | Skill files opened |",
    "| --- | --- | --- | --- |",
  ];
  for (const seatDir of seatDirs(work, label)) {
    const meta = yield* readMeta(seatDir);
    const file = transcript(seatDir);
    const run = `${meta.task}/${meta.seat}`;
    const loaded = pyStr(meta.fields.get("loaded") ?? "?");
    if (!exists(file)) {
      rows.push(`| ${run} | ${loaded} | transcript missing | |`);
      continue;
    }
    const [invoked, files] = yield* io(() => {
      const names = skillCalls(file)
        .items()
        .map(([name]) => name)
        .filter(truthy)
        .map((name) => {
          if (typeof name !== "string") {
            throw new TypeError(
              "a Skill call names its skill with a non-string",
            );
          }
          return name;
        })
        .sort(compareStr);
      const opened = new Set<string>();
      for (const [, args] of toolCalls(file)) {
        for (const [full, skill] of findPairs(SKILL_PATH, args)) {
          opened.add(
            `${skill}: ${full.split(`skills/${skill}/`).at(-1) ?? ""}`,
          );
        }
      }
      return [names, [...opened].sort(compareStr)] as const;
    });
    rows.push(
      `| ${run} | ${loaded} | ${invoked.join(", ") || "-"} | ${files.join("<br>") || "-"} |`,
    );
  }
  return `${rows.join("\n")}\n`;
});

export const main = Effect.fn("skillUsage")(function* (
  argv: ReadonlyArray<string>,
  env: Env,
) {
  const a = yield* parse(SPEC, argv, env);
  const work = workDir(stringArg(a, "work"), env);
  const label = stringArg(a, "label") ?? "";
  const out = joinPath(work, "runs", label, "skill-usage.md");
  const text = yield* report(work, label);
  yield* io(() => fs.writeFileSync(out, text));
  yield* write(yield* io(() => readText(out)));
});

if (import.meta.main) await runCli(SPEC.prog, main);
