import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import * as posixPath from "node:path/posix";
import { decodeJson } from "@dotfiles/platform";
import { Schema } from "effect";
import { jsonText } from "@dotfiles/platform/json";
import { compileForbidRegex } from "./description-toml.ts";
import {
  GIT_BASE_ARGS,
  isPlainRecord,
  isRelativeTo,
  toPosixPath,
} from "./host-state.ts";

export class OverlayError extends Schema.TaggedError<
  OverlayError,
  { readonly brand: unique symbol }
>()("OverlayError", {
  message: Schema.String,
}) {}

export interface FrontmatterMatch {
  readonly header: string;
  readonly headerStart: number;
  readonly headerEnd: number;
  readonly fullEnd: number;
  readonly metadata: Record<string, unknown>;
}

export interface ToolNoteRule {
  readonly match: string;
  readonly note: string;
}

/** What an adaptation changes, as the difference between two commits of a local checkout. */
export interface AdaptationSource {
  readonly repository: string;
  readonly baseRef: string;
  readonly adaptedRef: string;
}

export interface AdaptationSpec extends AdaptationSource {
  readonly hosts: ReadonlyArray<string>;
  readonly identities?: ReadonlyArray<string> | undefined;
}

export interface OverlayAdaptations {
  readonly plugins: Readonly<Record<string, AdaptationSpec>>;
  readonly toolNotes?:
    | {
        readonly plugins: ReadonlyArray<string>;
        readonly rules: ReadonlyArray<ToolNoteRule>;
      }
    | undefined;
  readonly replace?:
    | Readonly<Record<string, ReadonlyArray<readonly [string, string, string]>>>
    | undefined;
  readonly windows?:
    | Readonly<Record<string, ReadonlyArray<readonly [string, string, string]>>>
    | undefined;
}

export interface OverlayRegistry {
  readonly targets: Readonly<
    Record<string, Readonly<Record<string, ReadonlyArray<string>>>>
  >;
  readonly explicitTargets?:
    | Readonly<Record<string, Readonly<Record<string, ReadonlyArray<string>>>>>
    | undefined;
}

export interface OverlayInstall {
  readonly host: string;
  readonly identity: string;
  readonly root: string;
}

export interface OverlayWrite {
  readonly path: string;
  readonly before: string | null;
  readonly after: string | null;
  readonly host: string;
  readonly identity: string;
}

const FRONTMATTER_RE = /^---\r?\n([\s\S]*?)\r?\n---(?=\r?\n|$)/u;
const SKILL_LINK_RE = /(?<![\w./-])\.\.\/(?:[\w.-]+\/)*SKILL\.md/gu;
const MARKDOWN_LINK_RE = /\]\(([^)\s]+)\)/gu;
const COLLECT_SKIP_DIRS = new Set([
  ".git",
  "node_modules",
  "references",
  "examples",
  "templates",
  "tests",
  "__pycache__",
]);

// Names only Cursor understands, matching invocation_overrides.py CURSOR_NAMES.
const CURSOR_NAMES_RE = new RegExp(
  [
    "`Task`|\\bTask (?:tool|subagent|call)",
    "AskQuestion",
    "\\btodo ?list\\b",
    "generalPurpose",
    "poteto-agent",
    "comment-sicko",
    "readonly: (?:true|false)|readonly/Ask",
    'environment: "(?:cloud|local)"',
    "cloud_base_branch",
    "run_in_background",
    "`resume`",
    "file_attachments",
    "\\bclaude-[a-z]+-\\d",
    "\\bgrok-\\d",
    "\\bgpt-\\d",
    "inherit-parent",
    "pstack-models\\.mdc",
    "\\.cursor/skills",
    "\\.cursor/plugins|\\.cursor-plugin",
    "\\.cursor/rules|always-applied rule",
    "agent-transcripts|\\.cursor/projects",
    "Bugbot|Cursor [Aa]utomation|cursor\\.(?:sh|com)/automations|[Cc]loud [Aa]gent|built-in PR tool",
  ].join("|"),
  "u",
);
const CURSOR_TODO_RE = /\btodo ?list\b/iu;

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
}

function deepEqual(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) {
    return true;
  }
  if (typeof a !== typeof b || a === null || b === null) {
    return false;
  }
  if (Array.isArray(a) && Array.isArray(b)) {
    if (a.length !== b.length) {
      return false;
    }
    for (let i = 0; i < a.length; i += 1) {
      if (!deepEqual(a[i], b[i])) {
        return false;
      }
    }
    return true;
  }
  if (isPlainRecord(a) && isPlainRecord(b)) {
    const keysA = Object.keys(a);
    const keysB = Object.keys(b);
    if (keysA.length !== keysB.length) {
      return false;
    }
    for (const key of keysA) {
      if (!(key in b) || !deepEqual(a[key], b[key])) {
        return false;
      }
    }
    return true;
  }
  return false;
}

function parseYamlRecord(
  text: string,
  errorLabel: string,
): Record<string, unknown> {
  if (text.trim().length === 0) {
    return {};
  }
  let parsed: unknown;
  try {
    parsed = Bun.YAML.parse(text);
  } catch (error) {
    throw new OverlayError({
      message: `${errorLabel}: ${error instanceof Error ? error.message : String(error)}`,
    });
  }
  if (parsed === null || parsed === undefined) {
    return {};
  }
  if (!isPlainRecord(parsed)) {
    throw new OverlayError({ message: errorLabel });
  }
  return parsed;
}

export function readOptionalUtf8(filePath: string): string | null {
  let stat: fs.Stats;
  try {
    stat = fs.statSync(filePath);
  } catch (error) {
    const code: unknown =
      typeof error === "object" && error !== null
        ? Reflect.get(error, "code")
        : undefined;
    if (code === "ENOENT" || code === "ENOTDIR") {
      return null;
    }
    throw error;
  }
  if (!stat.isFile()) {
    return null;
  }
  return new TextDecoder("utf-8", { fatal: true }).decode(
    fs.readFileSync(filePath),
  );
}

export function parseSkillFrontmatter(text: string): FrontmatterMatch {
  const match = FRONTMATTER_RE.exec(text);
  if (match === null || match[1] === undefined) {
    throw new OverlayError({ message: "Missing skill frontmatter" });
  }
  const header = match[1];
  const headerStart = text.indexOf(header, 3);
  const headerEnd = headerStart + header.length;
  const metadata = parseYamlRecord(
    header,
    "Skill frontmatter must be a mapping",
  );
  return {
    header,
    headerStart,
    headerEnd,
    fullEnd: match[0].length,
    metadata,
  };
}

export function replaceFrontmatterField(
  header: string,
  key: string,
  value: unknown,
): string {
  const pattern = new RegExp(
    `^${escapeRegex(key)}:[^\\n]*(?:\\n(?:[ \\t]+[^\\n]*|))*(?=\\n[^ \\t\\n]|$)`,
    "gm",
  );
  let count = 0;
  const replaced = header.replace(pattern, () => {
    count += 1;
    return `${key}: ${JSON.stringify(value)}`;
  });
  if (count !== 1) {
    throw new OverlayError({
      message: `Expected exactly one ${key} field`,
    });
  }
  return replaced;
}

export function transformSkillText(
  text: string,
  qualified: string,
  selected = true,
  explicit = false,
): string {
  const parsed = parseSkillFrontmatter(text);
  let header = parsed.header;
  const expected: Record<string, unknown> = { ...parsed.metadata };

  if (explicit && parsed.metadata["disable-model-invocation"] !== true) {
    if ("disable-model-invocation" in parsed.metadata) {
      header = replaceFrontmatterField(
        header,
        "disable-model-invocation",
        true,
      );
    } else {
      const appended = `${header}\ndisable-model-invocation: true`;
      let appendedMatches = false;
      try {
        const reparsed = parseYamlRecord(appended, "invalid");
        appendedMatches = deepEqual(reparsed, {
          ...parsed.metadata,
          "disable-model-invocation": true,
        });
      } catch {
        appendedMatches = false;
      }
      header = appendedMatches
        ? appended
        : `disable-model-invocation: true\n${header}`;
    }
    expected["disable-model-invocation"] = true;
  } else if (
    selected &&
    !explicit &&
    parsed.metadata["disable-model-invocation"] === true
  ) {
    header = replaceFrontmatterField(header, "disable-model-invocation", false);
    expected["disable-model-invocation"] = false;
  }

  const verified = parseYamlRecord(
    header,
    `Unexpected metadata change: ${qualified}`,
  );
  if (!deepEqual(verified, expected)) {
    throw new OverlayError({
      message: `Unexpected metadata change: ${qualified}`,
    });
  }
  return (
    text.slice(0, parsed.headerStart) + header + text.slice(parsed.headerEnd)
  );
}

export function transformPolicyText(
  text: string | null,
  allow = true,
): string | null {
  const before = parseYamlRecord(text ?? "", "Skill sidecar must be a mapping");
  const clonedRaw: unknown = decodeJson(JSON.stringify(before));
  const expected: Record<string, unknown> = isPlainRecord(clonedRaw)
    ? clonedRaw
    : {};
  const existingPolicy = expected["policy"];
  const policyObj: Record<string, unknown> = isPlainRecord(existingPolicy)
    ? { ...existingPolicy }
    : {};
  policyObj["allow_implicit_invocation"] = allow;
  expected["policy"] = policyObj;

  if (deepEqual(before, expected)) {
    return text;
  }

  let output = text ?? "";
  const value = allow ? "true" : "false";
  const beforePolicy = before["policy"];

  if (
    isPlainRecord(beforePolicy) &&
    "allow_implicit_invocation" in beforePolicy
  ) {
    let count = 0;
    output = output.replace(
      /^([ \t]+allow_implicit_invocation:[ \t]*)(?:true|false)\b/gm,
      (_match, prefix: string) => {
        count += 1;
        return `${prefix}${value}`;
      },
    );
    if (count !== 1) {
      throw new OverlayError({
        message: "Unexpected implicit invocation policy encoding",
      });
    }
  } else if ("policy" in before) {
    let count = 0;
    output = output.replace(/^policy:[ \t]*$/gm, () => {
      count += 1;
      return `policy:\n  allow_implicit_invocation: ${value}`;
    });
    if (count !== 1) {
      throw new OverlayError({
        message: "Unexpected policy mapping encoding",
      });
    }
  } else {
    const trimmed = output.replace(/\n+$/u, "");
    output =
      trimmed +
      (output.length > 0 ? "\n" : "") +
      `policy:\n  allow_implicit_invocation: ${value}\n`;
  }

  const verified = parseYamlRecord(output, "Unexpected sidecar change");
  if (!deepEqual(verified, expected)) {
    throw new OverlayError({ message: "Unexpected sidecar change" });
  }
  return output;
}

function runGitSync(
  repository: string | null,
  args: ReadonlyArray<string>,
): Uint8Array {
  const cmd = [
    ...GIT_BASE_ARGS,
    ...(repository !== null ? ["-C", repository] : []),
    ...args,
  ];
  const proc = Bun.spawnSync(cmd, {
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
    timeout: 60_000,
  });
  if (proc.signalCode !== null && proc.signalCode !== undefined) {
    throw new OverlayError({
      message: `git ${args[0] ?? ""} terminated by signal ${proc.signalCode}`,
    });
  }
  if (proc.exitCode !== 0) {
    const stderr = new TextDecoder("utf-8").decode(proc.stderr).trim();
    throw new OverlayError({
      message: `git ${args[0] ?? ""} failed: ${stderr}`,
    });
  }
  return proc.stdout;
}

const ADDED_SKILL_RE = /^skills\/([^/]+)\/SKILL\.md$/u;

/** The skills that only the adaptation has. Upstream's package doesn't bring them, so the build adds their folders. */
export function skillsAddedBy(
  files: ReturnType<typeof adaptationFiles>,
): ReadonlyArray<string> {
  return files.flatMap(([relative, base]) => {
    const name = base === null ? ADDED_SKILL_RE.exec(relative)?.[1] : undefined;
    return name === undefined ? [] : [name];
  });
}

export function adaptationFiles(
  adaptation: AdaptationSource,
): ReadonlyArray<readonly [string, string | null, string | null]> {
  const repo = adaptation.repository;
  const adaptedRef = new TextDecoder("utf-8")
    .decode(
      runGitSync(repo, [
        "rev-parse",
        "--verify",
        `${adaptation.adaptedRef}^{commit}`,
      ]),
    )
    .trim();
  const baseRef = new TextDecoder("utf-8")
    .decode(runGitSync(repo, ["merge-base", adaptation.baseRef, adaptedRef]))
    .trim();
  const rawListing = new TextDecoder("utf-8").decode(
    runGitSync(repo, [
      "diff",
      "--no-renames",
      "--name-status",
      "-z",
      baseRef,
      adaptedRef,
    ]),
  );
  const tokens = rawListing.split("\0");
  const out: Array<readonly [string, string | null, string | null]> = [];
  for (let i = 0; i + 1 < tokens.length; i += 2) {
    const status = tokens[i];
    const relative = tokens[i + 1];
    if (!status || !relative) {
      continue;
    }
    const parts = relative.split("/");
    if (relative.startsWith("/") || parts.includes("..")) {
      throw new OverlayError({
        message: `Adaptation path escapes the plugin: ${relative}`,
      });
    }
    const base =
      status === "A"
        ? null
        : new TextDecoder("utf-8").decode(
            runGitSync(repo, ["show", `${baseRef}:${relative}`]),
          );
    const adapted =
      status === "D"
        ? null
        : new TextDecoder("utf-8").decode(
            runGitSync(repo, ["show", `${adaptedRef}:${relative}`]),
          );
    if (posixPath.basename(relative) === "SKILL.md") {
      const added = ADDED_SKILL_RE.exec(relative)?.[1];
      if (
        adapted === null ||
        (base === null && added === undefined) ||
        parseSkillFrontmatter(adapted).metadata["name"] !==
          (base === null ? added : parseSkillFrontmatter(base).metadata["name"])
      ) {
        throw new OverlayError({
          message: `Adaptations may not remove or rename a skill, and a new one goes to skills/NAME/SKILL.md under its own name: ${relative}`,
        });
      }
    }
    out.push([relative, base, adapted]);
  }
  return out;
}

function mergeLf(
  current: string | null,
  base: string | null,
  adapted: string | null,
  label: string,
): string | null {
  if (current === adapted) {
    return current;
  }
  if (current === base) {
    return adapted;
  }
  if (current === null || base === null || adapted === null) {
    throw new OverlayError({
      message: `Review upstream change to an adapted file: ${label}`,
    });
  }
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), "harness-merge-"));
  try {
    const curPath = path.join(folder, "current");
    const basePath = path.join(folder, "base");
    const adaptedPath = path.join(folder, "adapted");
    fs.writeFileSync(curPath, current, "utf8");
    fs.writeFileSync(basePath, base, "utf8");
    fs.writeFileSync(adaptedPath, adapted, "utf8");
    const proc = Bun.spawnSync(
      [...GIT_BASE_ARGS, "merge-file", "-p", curPath, basePath, adaptedPath],
      { stdin: "ignore", stdout: "pipe", stderr: "pipe", timeout: 30_000 },
    );
    if (proc.exitCode !== 0) {
      throw new OverlayError({
        message: `Review harness adaptation conflict after an upstream change: ${label}`,
      });
    }
    return new TextDecoder("utf-8").decode(proc.stdout);
  } finally {
    fs.rmSync(folder, { recursive: true, force: true });
  }
}

export function mergeAdaptation(
  current: string | null,
  base: string | null,
  adapted: string | null,
  label: string,
): string | null {
  const crlfCopy =
    current !== null &&
    current.includes("\r\n") &&
    !current.replaceAll("\r\n", "").includes("\n");
  if (
    !crlfCopy ||
    (base !== null && base.includes("\r\n")) ||
    (adapted !== null && adapted.includes("\r\n"))
  ) {
    return mergeLf(current, base, adapted, label);
  }
  const merged = mergeLf(
    current.replaceAll("\r\n", "\n"),
    base === null ? null : base.replaceAll("\r\n", "\n"),
    adapted === null ? null : adapted.replaceAll("\r\n", "\n"),
    label,
  );
  return merged === null ? null : merged.replaceAll("\n", "\r\n");
}

/**
 * Append each rule's `note` after every match of `rule.match` outside YAML
 * frontmatter when the note is not already immediately present.
 * Matching `rule.match` directly and checking `body.startsWith(rule.note, end)`
 * matches Python's `(?>match)(?!note)` atomic-group semantics without backtracking.
 */
export function addToolNotes(
  text: string | null,
  rules: ReadonlyArray<ToolNoteRule>,
): string | null {
  if (text === null) {
    return null;
  }
  const fm = /^---\r?\n[\s\S]*?\r?\n---\r?\n/u.exec(text);
  const start = fm !== null ? fm[0].length : 0;
  let body = text.slice(start);
  for (const rule of rules) {
    const compiled = compileForbidRegex(rule.match);
    const flags = compiled.flags.includes("g")
      ? compiled.flags
      : `${compiled.flags}g`;
    const re = new RegExp(compiled.source, flags);
    body = body.replace(re, (matched, ...args: ReadonlyArray<unknown>) => {
      // Last two args for replace without groups or with groups: offset is before string
      const offsetArg = args.find((arg) => typeof arg === "number");
      const offset = typeof offsetArg === "number" ? offsetArg : 0;
      const end = offset + matched.length;
      if (body.startsWith(rule.note, end)) {
        return matched;
      }
      return `${matched}${rule.note}`;
    });
  }
  return text.slice(0, start) + body;
}

export function replaceOnce(
  text: string | null,
  find: string,
  replacement: string,
  label: string,
): string {
  if (text === null) {
    throw new OverlayError({
      message: `Review upstream change to an adapted file: ${label}`,
    });
  }
  const newline = text.includes("\r\n") ? "\r\n" : "\n";
  const normFind = find.replaceAll("\r\n", "\n").replaceAll("\n", newline);
  const normRepl = replacement
    .replaceAll("\r\n", "\n")
    .replaceAll("\n", newline);
  if (text.includes(normRepl)) {
    return text;
  }
  const first = text.indexOf(normFind);
  if (first === -1 || text.indexOf(normFind, first + normFind.length) !== -1) {
    throw new OverlayError({
      message: `Review upstream change to an adapted file: ${label}`,
    });
  }
  return text.slice(0, first) + normRepl + text.slice(first + normFind.length);
}

export function collectSkillFiles(root: string): Array<string> {
  if (!fs.existsSync(root) || !fs.statSync(root).isDirectory()) {
    return [];
  }
  const direct = path.join(root, "SKILL.md");
  if (fs.existsSync(direct) && fs.statSync(direct).isFile()) {
    return [direct];
  }
  const entries = fs
    .readdirSync(root, { withFileTypes: true })
    .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  const out: Array<string> = [];
  // The recursive call skips non-directories after following links, as Python's Path.is_dir does.
  for (const entry of entries) {
    if (!COLLECT_SKIP_DIRS.has(entry.name)) {
      out.push(...collectSkillFiles(path.join(root, entry.name)));
    }
  }
  return out;
}

export function discoverOverlaySkillPaths(
  root: string,
): Record<string, string> {
  const resolvedRoot = path.resolve(root);
  const direct = path.join(resolvedRoot, "SKILL.md");
  if (fs.existsSync(direct) && fs.statSync(direct).isFile()) {
    const text = readOptionalUtf8(direct);
    if (text === null) {
      throw new OverlayError({ message: `Unreadable skill: ${direct}` });
    }
    const { metadata } = parseSkillFrontmatter(text);
    const name =
      typeof metadata["name"] === "string"
        ? metadata["name"]
        : path.basename(resolvedRoot);
    return { [name]: direct };
  }

  let skillRoots: ReadonlyArray<string> = ["./skills/"];
  for (const rel of [
    "plugin.json",
    ".codex-plugin/plugin.json",
    ".claude-plugin/plugin.json",
  ]) {
    const manifestPath = path.join(resolvedRoot, ...rel.split("/"));
    if (fs.existsSync(manifestPath) && fs.statSync(manifestPath).isFile()) {
      const parsed: unknown = decodeJson(fs.readFileSync(manifestPath, "utf8"));
      if (isPlainRecord(parsed) && parsed["skills"] !== undefined) {
        const rawSkills = parsed["skills"];
        if (typeof rawSkills === "string") {
          skillRoots = [rawSkills];
        } else if (
          Array.isArray(rawSkills) &&
          rawSkills.every((s): s is string => typeof s === "string")
        ) {
          skillRoots = rawSkills.length > 0 ? rawSkills : ["./skills/"];
        }
      }
      break;
    }
  }

  const found: Record<string, string> = {};
  for (const rel of skillRoots) {
    const folder = path.resolve(resolvedRoot, rel);
    if (!isRelativeTo(folder, resolvedRoot)) {
      throw new OverlayError({
        message: `Skill path escapes plugin: ${folder}`,
      });
    }
    for (const skillFile of collectSkillFiles(folder)) {
      const text = readOptionalUtf8(skillFile);
      if (text === null) {
        throw new OverlayError({ message: `Unreadable skill: ${skillFile}` });
      }
      const { metadata } = parseSkillFrontmatter(text);
      const name =
        typeof metadata["name"] === "string"
          ? metadata["name"]
          : path.basename(path.dirname(skillFile));
      const existing = found[name];
      if (existing !== undefined && existing !== skillFile) {
        throw new OverlayError({
          message: `Duplicate exported skill: ${name}`,
        });
      }
      found[name] = skillFile;
    }
  }
  return found;
}

export function relinkSkills(
  text: string,
  skillFilePath: string,
  skills: Readonly<Record<string, string>>,
): string {
  const dir = path.dirname(skillFilePath);
  return text.replace(SKILL_LINK_RE, (matched) => {
    const name = matched.slice(3, -"/SKILL.md".length);
    const target = skills[name];
    if (target === undefined) {
      return matched;
    }
    const directTarget = path.resolve(dir, matched);
    if (fs.existsSync(directTarget) && fs.statSync(directTarget).isFile()) {
      return matched;
    }
    return toPosixPath(path.relative(dir, target));
  });
}

export function checkSkillLinks(
  identity: string,
  root: string,
  skillFilePath: string,
  text: string,
): void {
  const dir = path.dirname(skillFilePath);
  const broken = new Set<string>();
  for (const match of text.matchAll(SKILL_LINK_RE)) {
    const link = match[0];
    const resolved = path.resolve(dir, link);
    if (!fs.existsSync(resolved) || !fs.statSync(resolved).isFile()) {
      broken.add(link);
    }
  }
  if (broken.size > 0) {
    const rel = toPosixPath(
      path.relative(path.resolve(root), path.resolve(skillFilePath)),
    );
    const sorted = [...broken].sort().join(", ");
    throw new OverlayError({
      message: `${identity}: ${rel} links to ${sorted}, which the built plugin does not have`,
    });
  }
}

function listMarkdownFiles(dir: string): Array<string> {
  const out: Array<string> = [];
  const walk = (current: string) => {
    if (!fs.existsSync(current) || !fs.statSync(current).isDirectory()) {
      return;
    }
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      if (entry.name === "node_modules") {
        continue;
      }
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) {
        walk(full);
      } else if (entry.isFile() && entry.name.endsWith(".md")) {
        out.push(full);
      }
    }
  };
  walk(dir);
  return out;
}

export function harnessGaps(
  root: string,
  harness: string,
): ReadonlyArray<string> {
  const resolvedRoot = path.resolve(root);
  const skillsDir = path.join(resolvedRoot, "skills");
  const skills: Record<string, string> = {};
  if (fs.existsSync(skillsDir) && fs.statSync(skillsDir).isDirectory()) {
    for (const entry of fs.readdirSync(skillsDir, { withFileTypes: true })) {
      if (!entry.isDirectory()) {
        continue;
      }
      const skillMd = path.join(skillsDir, entry.name, "SKILL.md");
      if (fs.existsSync(skillMd) && fs.statSync(skillMd).isFile()) {
        skills[entry.name] = skillMd;
      }
    }
  }
  const names = Object.keys(skills).sort();
  const gaps: Array<string> = [];
  for (const name of names) {
    const skillMd = skills[name];
    if (skillMd === undefined) {
      continue;
    }
    const others = names.filter((other) => other !== name).map(escapeRegex);
    const routeRe =
      others.length > 0
        ? new RegExp(
            `the \\*\\*(${others.join("|")})\\*\\* skill|\`/(${others.join("|")})\``,
            "gu",
          )
        : null;
    const mdFiles = listMarkdownFiles(path.dirname(skillMd));
    let needsHarness = false;
    for (const mdFile of mdFiles) {
      const text = fs.readFileSync(mdFile, "utf8");
      if (CURSOR_NAMES_RE.test(text) || CURSOR_TODO_RE.test(text)) {
        needsHarness = true;
        break;
      }
      if (routeRe !== null) {
        for (const line of text.split(/\r?\n/u)) {
          for (const match of line.matchAll(routeRe)) {
            const target = match[1] ?? match[2];
            if (target !== undefined && !line.includes(`(../${target}/`)) {
              needsHarness = true;
              break;
            }
          }
          if (needsHarness) {
            break;
          }
        }
      }
      if (needsHarness) {
        break;
      }
    }
    if (!needsHarness) {
      continue;
    }
    const folder = toPosixPath(
      path.relative(resolvedRoot, path.dirname(skillMd)),
    );
    const skillText = fs.readFileSync(skillMd, "utf8");
    let linked = false;
    for (const match of skillText.matchAll(MARKDOWN_LINK_RE)) {
      const href = match[1]?.split("#")[0];
      if (
        href !== undefined &&
        posixPath.normalize(posixPath.join(folder, href)) === harness
      ) {
        linked = true;
        break;
      }
    }
    if (!linked) {
      gaps.push(name);
    }
  }
  return gaps;
}

function exportedPolicies(
  root: string,
): Record<string, (text: string) => string> {
  const resolvedRoot = path.resolve(root);
  const receiptPath = path.join(resolvedRoot, ".dotfiles-policy.json");
  if (!fs.existsSync(receiptPath) || !fs.statSync(receiptPath).isFile()) {
    return {};
  }
  const parsed: unknown = decodeJson(fs.readFileSync(receiptPath, "utf8"));
  if (!isPlainRecord(parsed)) {
    return {};
  }
  const paths = discoverOverlaySkillPaths(resolvedRoot);
  const policies: Record<string, (text: string) => string> = {};
  const implicit = Array.isArray(parsed["implicit"])
    ? parsed["implicit"].filter((v): v is string => typeof v === "string")
    : [];
  const explicit = Array.isArray(parsed["explicit"])
    ? parsed["explicit"].filter((v): v is string => typeof v === "string")
    : [];

  for (const [allow, list] of [
    [true, implicit] as const,
    [false, explicit] as const,
  ]) {
    for (const name of list) {
      const skillPath = paths[name];
      if (skillPath === undefined) {
        continue;
      }
      const folder = toPosixPath(
        path.relative(resolvedRoot, path.dirname(skillPath)),
      );
      policies[`${folder}/agents/openai.yaml`] = (text) =>
        transformPolicyText(text, allow) ?? text;
      if (allow) {
        policies[`${folder}/SKILL.md`] = (text) =>
          transformSkillText(text, name);
      }
    }
  }
  return policies;
}

export function planOverlays(
  registry: OverlayRegistry,
  installs: ReadonlyArray<OverlayInstall>,
  adaptations?: OverlayAdaptations,
): ReadonlyArray<OverlayWrite> {
  const effectiveAdaptations: OverlayAdaptations = adaptations ?? {
    plugins: {},
  };
  const writes: Array<OverlayWrite> = [];

  for (const { host, identity, root } of installs) {
    const resolvedRoot = fs.existsSync(root)
      ? fs.realpathSync(root)
      : path.resolve(root);
    const plugin = identity.split("@")[0] ?? identity;
    const staged = new Map<
      string,
      { readonly before: string | null; after: string | null }
    >();

    const resolveWithSymlinks = (candidate: string): string => {
      const abs = path.resolve(candidate);
      if (fs.existsSync(abs)) {
        return fs.realpathSync(abs);
      }
      const trailing: Array<string> = [];
      let cursor = abs;
      while (!fs.existsSync(cursor)) {
        const parent = path.dirname(cursor);
        if (parent === cursor) {
          return abs;
        }
        trailing.unshift(path.basename(cursor));
        cursor = parent;
      }
      return path.join(fs.realpathSync(cursor), ...trailing);
    };

    const stage = (
      targetPath: string,
      transform: (current: string | null) => string | null,
    ) => {
      const resolved = path.resolve(targetPath);
      const realTarget = resolveWithSymlinks(resolved);
      if (
        (!isRelativeTo(resolved, resolvedRoot) &&
          !isRelativeTo(resolved, path.resolve(root))) ||
        !isRelativeTo(realTarget, resolvedRoot)
      ) {
        throw new OverlayError({
          message: `Overlay path escapes the plugin: ${resolved}`,
        });
      }
      let entry = staged.get(resolved);
      if (entry === undefined) {
        const before = readOptionalUtf8(resolved);
        entry = { before, after: before };
        staged.set(resolved, entry);
      }
      entry.after = transform(entry.after);
    };

    const adaptation = effectiveAdaptations.plugins[plugin];
    if (
      adaptation !== undefined &&
      adaptation.hosts.includes(host) &&
      (adaptation.identities === undefined ||
        adaptation.identities.includes(identity))
    ) {
      const exported = exportedPolicies(resolvedRoot);
      const files = adaptationFiles(adaptation);
      const added = skillsAddedBy(files).map((name) => `skills/${name}/`);
      for (const [relative, rawBase, rawAdapted] of files) {
        // The build has copied these folders in, and they can hold files that aren't text.
        if (added.some((folder) => relative.startsWith(folder))) continue;
        const policy = exported[relative];
        const base =
          policy !== undefined && rawBase !== null ? policy(rawBase) : rawBase;
        const adapted =
          policy !== undefined && rawAdapted !== null
            ? policy(rawAdapted)
            : rawAdapted;
        const label = `${identity}:${relative}`;
        stage(path.join(resolvedRoot, ...relative.split("/")), (text) =>
          mergeAdaptation(text, base, adapted, label),
        );
      }
    }

    const replaceRules = [
      ...(effectiveAdaptations.replace?.[plugin] ?? []),
      ...(effectiveAdaptations.windows?.[plugin] ?? []),
    ];
    for (const [relative, find, replacement] of replaceRules) {
      const label = `${identity}:${relative}`;
      stage(path.join(resolvedRoot, ...relative.split("/")), (text) =>
        replaceOnce(text, find, replacement, label),
      );
    }

    const noteConfig = effectiveAdaptations.toolNotes;
    if (noteConfig !== undefined && noteConfig.plugins.includes(plugin)) {
      const folders = new Set(
        Object.values(discoverOverlaySkillPaths(resolvedRoot)).map((p) =>
          path.dirname(p),
        ),
      );
      const mdFiles = new Set<string>();
      for (const folder of folders) {
        for (const md of listMarkdownFiles(folder)) {
          mdFiles.add(md);
        }
      }
      for (const mdPath of [...mdFiles].sort()) {
        stage(mdPath, (text) => addToolNotes(text, noteConfig.rules));
      }
    }

    const available = discoverOverlaySkillPaths(resolvedRoot);
    const selected = new Set(registry.targets[host]?.[identity] ?? []);
    const explicit = new Set(
      registry.explicitTargets?.[host]?.[identity] ?? [],
    );

    const overlap = [...selected].filter((name) => explicit.has(name)).sort();
    if (overlap.length > 0) {
      throw new OverlayError({
        message: `Skills listed as both implicit and explicit-only in ${identity}: ${overlap.join(", ")}`,
      });
    }

    const allTargetSkills = [...new Set([...selected, ...explicit])].sort();
    const missing = allTargetSkills.filter((name) => !(name in available));
    if (missing.length > 0) {
      throw new OverlayError({
        message: `Review missing selected skills in ${identity}: ${missing.join(", ")}`,
      });
    }

    for (const name of allTargetSkills) {
      const skillPath = available[name];
      if (skillPath === undefined) {
        continue;
      }
      const qualified = `${plugin}:${name}`;
      const isSelected = selected.has(name);
      const isExplicit = explicit.has(name);
      stage(skillPath, (text) => {
        if (text === null) {
          throw new OverlayError({
            message: `Missing skill file: ${skillPath}`,
          });
        }
        return transformSkillText(text, qualified, isSelected, isExplicit);
      });
      const policyPath = path.join(
        path.dirname(skillPath),
        "agents",
        "openai.yaml",
      );
      if (host === "Codex" || fs.existsSync(policyPath)) {
        stage(policyPath, (text) => transformPolicyText(text, isSelected));
      }
    }

    for (const skillPath of Object.values(available)) {
      const resolved = path.resolve(skillPath);
      const currentText = staged.has(resolved)
        ? (staged.get(resolved)?.after ?? null)
        : readOptionalUtf8(resolved);
      if (currentText === null) {
        continue;
      }
      const relinked = relinkSkills(currentText, skillPath, available);
      if (relinked !== currentText) {
        stage(skillPath, () => relinked);
      }
      checkSkillLinks(identity, resolvedRoot, skillPath, relinked);
    }

    for (const [filePath, { before, after }] of staged.entries()) {
      writes.push({ path: filePath, before, after, host, identity });
    }
  }

  return writes;
}

export function checkForbiddenText(
  forbidPatterns: ReadonlyArray<string>,
  identity: string,
  root: string,
  writes: ReadonlyArray<OverlayWrite>,
): void {
  if (forbidPatterns.length === 0) {
    return;
  }
  const resolvedRoot = path.resolve(root);
  const edited = new Map<string, string | null>();
  for (const w of writes) {
    edited.set(path.resolve(w.path), w.after);
  }

  const folders = new Set<string>([
    path.join(resolvedRoot, "skills"),
    ...Object.values(discoverOverlaySkillPaths(resolvedRoot)).map((p) =>
      path.dirname(p),
    ),
  ]);
  const paths = new Set<string>();
  const walk = (dir: string) => {
    if (!fs.existsSync(dir)) {
      return;
    }
    const dirStat = fs.lstatSync(dir);
    if (!dirStat.isDirectory()) {
      return;
    }
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      const st = fs.lstatSync(full);
      if (st.isSymbolicLink()) {
        if (fs.existsSync(full) && fs.statSync(full).isDirectory()) {
          const rel = toPosixPath(path.relative(resolvedRoot, full));
          throw new OverlayError({
            message: `${identity}: ${rel} is a symlinked folder, which the forbid check does not read through`,
          });
        }
        if (fs.existsSync(full) && fs.statSync(full).isFile()) {
          paths.add(path.resolve(full));
        }
      } else if (st.isDirectory()) {
        walk(full);
      } else if (st.isFile()) {
        paths.add(path.resolve(full));
      }
    }
  };
  for (const folder of folders) {
    walk(folder);
    for (const editedPath of edited.keys()) {
      if (isRelativeTo(editedPath, folder)) {
        paths.add(editedPath);
      }
    }
  }
  if (paths.size === 0) {
    throw new OverlayError({
      message: `${identity}: no skill file to check against the forbid patterns`,
    });
  }

  const compiled = forbidPatterns.map((pattern) => ({
    pattern,
    regex: compileForbidRegex(pattern),
  }));

  for (const filePath of [...paths].sort()) {
    const text = edited.has(filePath)
      ? edited.get(filePath)
      : new TextDecoder("utf-8", { fatal: false }).decode(
          fs.readFileSync(filePath),
        );
    if (text === null || text === undefined) {
      continue;
    }
    for (const { pattern, regex } of compiled) {
      const match = regex.exec(text);
      if (match !== null) {
        const line = text.slice(0, match.index).split("\n").length;
        const rel = toPosixPath(path.relative(resolvedRoot, filePath));
        throw new OverlayError({
          message: `${identity}: ${rel}:${String(line)} still holds ${jsonText(match[0])}, which the package forbids with ${jsonText(pattern)}; extend its edits to cover it`,
        });
      }
    }
  }
}
