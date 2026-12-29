import * as fs from "node:fs";
import * as path from "node:path";
import type { FileDigestCache } from "@dotfiles/platform";
import { Schema } from "effect";
import { ConfigurationError, readFields } from "./configuration.ts";
import type { FieldEntry, FieldPath } from "./configuration.ts";
import {
  bytesDigest,
  canonicalJsonDigest,
  compareCodeUnits,
  errorCode,
  errorMessage,
  isPlainRecord,
} from "./host-state.ts";
import { comparisonKey } from "./canonical-intent.ts";
import { STEPS, stopText, withStep } from "./stop-steps.ts";

// What a sync refuses to touch because someone else may have written it. Its message is the plan's
// local-edit detail.
export class ConcurrentEditError extends Schema.TaggedError<
  ConcurrentEditError,
  { readonly brand: unique symbol }
>()("ConcurrentEditError", {
  /** What was found, with the file or state that it was read from. */
  problem: Schema.String,
  /** One of STEPS. */
  step: Schema.String,
}) {
  override get message(): string {
    return stopText(this);
  }
}

export type FieldSyntax = "toml" | "json" | "npmrc";

export type FieldRead =
  | { readonly present: false }
  | { readonly present: true; readonly value: unknown };

export interface ImageField {
  readonly path: ReadonlyArray<string>;
  readonly present: boolean;
  readonly value?: unknown;
}

export type TreeEntry =
  | { readonly kind: "directory" }
  | { readonly kind: "file"; readonly sha256: string };

// Raw path, entry-kind and byte evidence of an installed artifact, in the JSON form receipts store.
export type Image =
  | { readonly kind: "absent" }
  | { readonly kind: "file"; readonly sha256: string }
  | {
      readonly kind: "tree";
      readonly entries: Readonly<Record<string, TreeEntry>>;
    }
  | {
      readonly kind: `${FieldSyntax}-fields`;
      readonly fields: ReadonlyArray<ImageField>;
    };

export const ABSENT: Image = { kind: "absent" };
/** The folders that an image leaves out. */
export const PYTHON_CACHE = "__pycache__";
export const CLAUDE_RUNTIME_MARKERS = new Set([".in_use", ".orphaned_at"]);

export function same(left: unknown, right: unknown): boolean {
  return comparisonKey(left) === comparisonKey(right);
}

export function imageDigest(value: unknown): string {
  return canonicalJsonDigest(value).slice("sha256:".length);
}

// value is an image as read or as a receipt recorded it.
export function isMissing(value: unknown): boolean {
  if (!isPlainRecord(value) || typeof value["kind"] !== "string") {
    return false;
  }
  const fields = value["fields"];
  return (
    value["kind"] === "absent" ||
    (value["kind"].endsWith("-fields") &&
      Array.isArray(fields) &&
      fields.every(
        (field) => !isPlainRecord(field) || field["present"] !== true,
      ))
  );
}

function lstatOrNull(target: string): fs.BigIntStats | null {
  try {
    return fs.lstatSync(target, { bigint: true });
  } catch (error) {
    if (errorCode(error) === "ENOENT" || errorCode(error) === "ENOTDIR") {
      return null;
    }
    throw error;
  }
}

// A symbolic link, or on Windows a junction, which Node reports as a link too.
export function isLinked(target: string): boolean {
  return lstatOrNull(target)?.isSymbolicLink() === true;
}

/** Where OldPlugins keeps the Codex plugin folders that an update replaced, below CODEX_HOME. */
export const OLD_PLUGINS = path.join("dotfiles", "old-plugins");

/** Whether this is a link that OldPlugins left in the place of a replaced version folder. Codex reads none of them as a
 * version, and to a sync nothing is there. */
export function isOldPluginLink(target: string): boolean {
  return (
    isLinked(target) &&
    path
      .dirname(path.dirname(fs.readlinkSync(target)))
      .endsWith(path.sep + OLD_PLUGINS)
  );
}

export function isFile(target: string): boolean {
  try {
    return fs.statSync(target).isFile();
  } catch {
    return false;
  }
}

export function isDirectory(target: string): boolean {
  try {
    return fs.statSync(target).isDirectory();
  } catch {
    return false;
  }
}

export function exists(target: string): boolean {
  try {
    fs.statSync(target);
    return true;
  } catch {
    return false;
  }
}

// sync_files.contents: a file's bytes, or null when no file is there.
export function contents(target: string): Uint8Array | null {
  return isFile(target) ? new Uint8Array(fs.readFileSync(target)) : null;
}

// Path equality as Python's pathlib spells it: Windows paths compare case-insensitively and with either
// separator.
export function samePath(left: string, right: string): boolean {
  return pathKey(left) === pathKey(right);
}

export function pathKey(target: string): string {
  const normal = path.normalize(target);
  const trimmed =
    normal.length > 1 &&
    /[\\/]$/u.test(normal) &&
    !/^[A-Za-z]:\\$/u.test(normal)
      ? normal.slice(0, -1)
      : normal;
  return process.platform === "win32" ? trimmed.toLowerCase() : trimmed;
}

function shadowHomeHint(target: string): string {
  const overridden = ["CODEX_HOME", "CLAUDE_CONFIG_DIR"].some((name) => {
    const value = process.env[name];
    if (value === undefined || value === "") {
      return false;
    }
    const base = pathKey(
      value.startsWith("~")
        ? path.join(process.env["HOME"] ?? "", value.slice(1))
        : value,
    );
    const key = pathKey(target);
    return key === base || key.startsWith(base + path.sep);
  });
  return overridden
    ? " (rerun with `env -u CODEX_HOME -u CLAUDE_CONFIG_DIR` for the canonical home)"
    : "";
}

export interface ImageCacheOptions {
  readonly cache: FileDigestCache;
  readonly full?: boolean | undefined;
  readonly nowNs: bigint;
}

function fileEntry(
  target: string,
  stat?: fs.BigIntStats,
  cacheOptions?: ImageCacheOptions,
): { kind: "file"; sha256: string } {
  if (cacheOptions !== undefined && stat !== undefined) {
    if (cacheOptions.full !== true) {
      const hit = cacheOptions.cache.lookupCachedSync(
        target,
        stat,
        cacheOptions.nowNs,
      );
      if (hit !== null) {
        return { kind: "file", sha256: `sha256:${hit}` };
      }
    }
    const digest = bytesDigest(fs.readFileSync(target));
    cacheOptions.cache.recordCachedSync(
      target,
      stat,
      digest.slice("sha256:".length),
      cacheOptions.nowNs,
    );
    return { kind: "file", sha256: digest };
  }
  return { kind: "file", sha256: bytesDigest(fs.readFileSync(target)) };
}

function partsOf(relative: string): ReadonlyArray<string> {
  return relative.split("/");
}

function unownedPart(name: string): boolean {
  return name === ".git" || name === "node_modules";
}

function compareParts(a: string, b: string): number {
  const left = partsOf(process.platform === "win32" ? a.toLowerCase() : a);
  const right = partsOf(process.platform === "win32" ? b.toLowerCase() : b);
  for (let i = 0; i < Math.min(left.length, right.length); i += 1) {
    const cmp = compareCodeUnits(left[i] ?? "", right[i] ?? "");
    if (cmp !== 0) {
      return cmp;
    }
  }
  return left.length - right.length;
}

interface WalkedEntry {
  readonly relative: string;
  readonly full: string;
  readonly stat: fs.BigIntStats;
}

// Every entry below root as POSIX relative paths, in pathlib's sorted rglob order. Links are listed,
// never followed.
function walk(root: string, codexVersion: boolean): ReadonlyArray<WalkedEntry> {
  const found: Array<WalkedEntry> = [];
  const visit = (folder: string, prefix: string) => {
    for (const name of fs.readdirSync(folder)) {
      const relative = prefix === "" ? name : `${prefix}/${name}`;
      const full = path.join(folder, name);
      const stat = fs.lstatSync(full, { bigint: true });
      found.push({ relative, full, stat });
      // The native installer deletes the entire version. Do not descend into
      // independent trees, or let a Python cache hide ordinary work from it.
      if (
        codexVersion &&
        (unownedPart(name) ||
          (stat.isFile() &&
            partsOf(relative).includes(PYTHON_CACHE) &&
            !name.endsWith(".pyc")))
      ) {
        throw new ConcurrentEditError({
          problem: `Unowned tree content preserved: ${full}`,
          step: STEPS.moveAside(full),
        });
      }
      if (stat.isDirectory()) {
        visit(full, relative);
      }
    }
  };
  visit(root, "");
  return found.sort((a, b) => compareParts(a.relative, b.relative));
}

// JSON config reads retain large integers as bigint. An integer can be an exact
// binary64 value or its shortest decimal spelling, which the settings writer uses.
// Keep other integers distinct so a local edit cannot pass as a rounded value.
function fieldEvidence(value: unknown): unknown {
  if (typeof value === "bigint") {
    const number = Number(value);
    return Number.isFinite(number) &&
      (BigInt(number) === value || String(number) === String(value))
      ? number
      : value;
  }
  if (Array.isArray(value)) {
    return value.map(fieldEvidence);
  }
  if (isPlainRecord(value)) {
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [key, fieldEvidence(item)]),
    );
  }
  return value;
}

function fieldsImage(
  values: ReadonlyArray<readonly [FieldPath, FieldRead]>,
  syntax: FieldSyntax,
): Image {
  const sorted = [...values].sort(([a], [b]) => compareFieldPaths(a, b));
  return {
    kind: `${syntax}-fields`,
    fields: sorted.map(([fieldPath, read]) =>
      read.present
        ? {
            path: [...fieldPath],
            present: true,
            value: fieldEvidence(read.value),
          }
        : { path: [...fieldPath], present: false },
    ),
  };
}

export function compareFieldPaths(a: FieldPath, b: FieldPath): number {
  for (let i = 0; i < Math.min(a.length, b.length); i += 1) {
    const cmp = compareCodeUnits(a[i] ?? "", b[i] ?? "");
    if (cmp !== 0) {
      return cmp;
    }
  }
  return a.length - b.length;
}

// The image of the managed fields at target: each field's value, or that it is absent.
export function readFieldsImage(
  target: string,
  fields: ReadonlyArray<FieldPath>,
  syntax: FieldSyntax,
): Image {
  if (exists(target) && !isFile(target)) {
    throw new ConcurrentEditError({
      problem: `Managed ${syntax} path is not a file: ${target}`,
      step: STEPS.moveAside(target),
    });
  }
  const data = contents(target);
  try {
    return fieldsImageOf(data, fields, syntax);
  } catch (error) {
    throw new ConfigurationError({
      message: withStep(`${target} can't be read: ${errorMessage(error)}`),
    });
  }
}

// The image of the managed fields in a file's bytes, null for no file.
export function fieldsImageOf(
  data: Uint8Array | null,
  fields: ReadonlyArray<FieldPath>,
  syntax: FieldSyntax,
): Image {
  const unique = new Map<string, FieldPath>();
  for (const fieldPath of fields) {
    unique.set(fieldPath.join("\0"), fieldPath);
  }
  const read = readFields(data, [...unique.values()], syntax);
  return fieldsImage(
    [...unique.entries()].map(([id, fieldPath]) => {
      const found = read.get(id);
      return [
        fieldPath,
        found?.present === true
          ? { present: true, value: found.value }
          : { present: false },
      ] as const;
    }),
    syntax,
  );
}

export function desiredFieldsImage(
  fields: ReadonlyArray<FieldEntry>,
  syntax: FieldSyntax,
): Image {
  return fieldsImage(
    fields.map(([fieldPath, value, operation]) => [
      fieldPath,
      operation === "remove" ? { present: false } : { present: true, value },
    ]),
    syntax,
  );
}

// accepted_installations.image. Leaves out the folders and files under __pycache__, which Python
// writes beside any module it imports, as tree digests do; a link or special file there is still
// refused.
export function image(
  target: string,
  fields?: ReadonlyArray<FieldPath> | null,
  syntax: FieldSyntax = "toml",
  cacheOptions?: ImageCacheOptions,
): Image {
  if (isOldPluginLink(target)) {
    return ABSENT;
  }
  if (isLinked(target)) {
    throw new ConcurrentEditError({
      problem: `Refusing a linked working copy: ${target}${shadowHomeHint(target)}`,
      step: STEPS.moveAside(target),
    });
  }
  if (fields !== undefined && fields !== null) {
    return readFieldsImage(target, fields, syntax);
  }
  const stat = lstatOrNull(target);
  if (stat === null) {
    return ABSENT;
  }
  if (stat.isFile()) {
    return fileEntry(target, stat, cacheOptions);
  }
  if (!stat.isDirectory()) {
    throw new ConcurrentEditError({
      problem: `Unsupported installed entry: ${target}`,
      step: STEPS.moveAside(target),
    });
  }
  return treeImage(target, false, cacheOptions);
}

export function codexVersionImage(
  target: string,
  cacheOptions?: ImageCacheOptions,
): Image {
  if (!fs.lstatSync(target).isDirectory()) {
    throw new ConcurrentEditError({
      problem: `Unverified plugin cache entry preserved: ${target}`,
      step: STEPS.moveAside(target),
    });
  }
  return treeImage(target, true, cacheOptions);
}

function treeImage(
  target: string,
  codexVersion: boolean,
  cacheOptions?: ImageCacheOptions,
): Image {
  const entries: Record<string, TreeEntry> = {};
  for (const { relative, full, stat: entry } of walk(target, codexVersion)) {
    if (entry.isSymbolicLink()) {
      throw new ConcurrentEditError({
        problem: `Refusing a linked tree entry: ${full}`,
        step: STEPS.moveAside(full),
      });
    }
    if (
      partsOf(relative).includes(PYTHON_CACHE) &&
      (entry.isDirectory() || entry.isFile())
    ) {
      continue;
    }
    if (entry.isDirectory()) {
      entries[relative] = { kind: "directory" };
    } else if (entry.isFile()) {
      entries[relative] = fileEntry(full, entry, cacheOptions);
    } else {
      throw new ConcurrentEditError({
        problem: `Unsupported installed entry: ${full}`,
        step: STEPS.moveAside(full),
      });
    }
  }
  return { kind: "tree", entries };
}

// A Claude plugin cache folder without the session leases and orphan time Claude Code writes there
// while a sync reads it.
export function claudeCacheImage(
  target: string,
  cacheOptions?: ImageCacheOptions,
): Image {
  if (isLinked(target) || !isDirectory(target)) {
    return image(target, null, "toml", cacheOptions);
  }
  const entries: Record<string, TreeEntry> = {};
  for (const name of fs.readdirSync(target).sort(compareParts)) {
    if (CLAUDE_RUNTIME_MARKERS.has(name)) {
      continue;
    }
    const child = image(path.join(target, name), null, "toml", cacheOptions);
    if (name === PYTHON_CACHE) {
      continue;
    }
    if (child.kind === "tree") {
      entries[name] = { kind: "directory" };
      for (const [relative, value] of Object.entries(child.entries)) {
        entries[`${name}/${relative}`] = value;
      }
    } else if (child.kind === "file") {
      entries[name] = child;
    }
  }
  return { kind: "tree", entries };
}

export function treeEntries(value: unknown): Readonly<Record<string, unknown>> {
  const entries = isPlainRecord(value) ? value["entries"] : undefined;
  return isPlainRecord(entries) ? entries : {};
}

/** The first folder in a tree that no release owns, such as .git, or undefined. */
export function unownedEntry(value: unknown): string | undefined {
  for (const entry of Object.keys(treeEntries(value))) {
    const parts = partsOf(entry);
    const at = parts.findIndex(unownedPart);
    if (at !== -1) return parts.slice(0, at + 1).join("/");
  }
  return undefined;
}

export function hasUnowned(value: unknown): boolean {
  return unownedEntry(value) !== undefined;
}

// pathlib's resolve(): links followed as far as the path exists, the rest kept as written.
export function physical(target: string): string {
  const absolute = path.resolve(target);
  const { root } = path.parse(absolute);
  const parts = absolute.slice(root.length).split(path.sep).filter(Boolean);
  let current = root;
  let hops = 0;
  const pending = [...parts];
  while (pending.length > 0) {
    const part = pending.shift() ?? "";
    const candidate = path.join(current, part);
    const stat = lstatOrNull(candidate);
    if (stat === null) {
      return path.join(candidate, ...pending);
    }
    if (stat.isSymbolicLink() && !isOldPluginLink(candidate)) {
      hops += 1;
      if (hops > 40) {
        return path.join(candidate, ...pending);
      }
      const resolved = path.resolve(current, fs.readlinkSync(candidate));
      const next = path.parse(resolved);
      current = next.root;
      pending.unshift(
        ...resolved.slice(next.root.length).split(path.sep).filter(Boolean),
      );
      continue;
    }
    current = candidate;
  }
  return current;
}

export interface Binding {
  readonly path: string;
  readonly physical: string;
  readonly links: ReadonlyArray<{
    readonly path: string;
    readonly target: string;
  }>;
}

// Each alias with the physical path it reaches and every link on the way, as receipts record them.
export function bindings(paths: ReadonlyArray<string>): ReadonlyArray<Binding> {
  return paths.map((alias) => {
    const chain: Array<string> = [];
    let cursor = alias;
    for (;;) {
      const parent = path.dirname(cursor);
      if (parent === cursor) {
        break;
      }
      chain.unshift(parent);
      cursor = parent;
    }
    chain.push(alias);
    const links = chain
      .filter((part) => isLinked(part) && !isOldPluginLink(part))
      .map((part) => ({ path: part, target: fs.readlinkSync(part) }));
    return { path: alias, physical: physical(physical(alias)), links };
  });
}

const STRERROR: Readonly<Record<string, readonly [number, string]>> = {
  ENOENT: [2, "No such file or directory"],
  EACCES: [13, "Permission denied"],
  EPERM: [1, "Operation not permitted"],
  ENOTDIR: [20, "Not a directory"],
  EISDIR: [21, "Is a directory"],
  ELOOP: [40, "Too many levels of symbolic links"],
};

// An error's text as Python's str() gives it for the OSErrors these reads raise, so a plan names a
// failed read the way the Python engine did.
export function pythonErrorText(error: unknown): string {
  if (typeof error === "object" && error !== null) {
    const code = errorCode(error);
    const known = STRERROR[code];
    const target =
      "path" in error && typeof error.path === "string" ? error.path : null;
    if (known !== undefined) {
      return target === null
        ? `[Errno ${String(known[0])}] ${known[1]}`
        : `[Errno ${String(known[0])}] ${known[1]}: '${target}'`;
    }
    if ("message" in error && typeof error.message === "string") {
      return error.message;
    }
  }
  return String(error);
}
