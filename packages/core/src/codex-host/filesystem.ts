import * as fs from "node:fs";
import * as path from "node:path";
import { decodeJson } from "@dotfiles/platform";
import {
  OUT_OF_REACH,
  UnreadError,
  isOutOfReach,
  readUtf8Strict,
  skillPaths,
} from "../host-observation.ts";
import type { Observer } from "../host-observation.ts";
import {
  compareCodeUnits,
  errorMessage,
  isPlainRecord,
  isRelativeTo,
  parseCommit,
} from "../host-state.ts";
import type { Commit, DeviceRoots } from "../host-state.ts";
import { STEPS, withStep } from "../stop-steps.ts";
import { pluginHookKeys } from "./hooks.ts";

export function isLooseDir(childPath: string, name: string): boolean {
  if (name.startsWith(".")) {
    return false;
  }
  try {
    return fs.statSync(childPath).isDirectory();
  } catch {
    return false;
  }
}

export function listLooseChildren(folder: string): ReadonlyArray<string> {
  try {
    if (!fs.existsSync(folder) || !fs.statSync(folder).isDirectory()) {
      return [];
    }
    return fs
      .readdirSync(folder)
      .filter((name) => isLooseDir(path.join(folder, name), name))
      .map((name) => path.join(folder, name));
  } catch {
    return [];
  }
}

export function readCodexExplicitSkills(
  roots: DeviceRoots,
  rootDir: string,
  wanted: ReadonlySet<string> | null,
): Set<string> {
  if (!fs.existsSync(rootDir) || !fs.statSync(rootDir).isDirectory()) {
    throw new UnreadError({
      message: `cache not on disk: ${roots.tokens(rootDir)}`,
    });
  }
  const explicit = new Set<string>();
  try {
    for (const [skill, skillFile] of skillPaths(rootDir).entries()) {
      const sidecar = path.join(
        path.dirname(skillFile),
        "agents",
        "openai.yaml",
      );
      if (
        (wanted === null || wanted.has(skill)) &&
        fs.existsSync(sidecar) &&
        fs.statSync(sidecar).isFile()
      ) {
        const parsed: unknown = Bun.YAML.parse(readUtf8Strict(sidecar)) ?? {};
        if (!isPlainRecord(parsed)) {
          throw new Error(`${skill}: agents/openai.yaml has no policy table`);
        }
        const rawPolicy = parsed["policy"] ?? {};
        if (!isPlainRecord(rawPolicy)) {
          throw new Error(`${skill}: agents/openai.yaml has no policy table`);
        }
        if (rawPolicy["allow_implicit_invocation"] === false) {
          explicit.add(skill);
        }
      }
    }
  } catch (error) {
    const message =
      error instanceof UnreadError
        ? error.message
        : `skills unreadable in ${roots.tokens(rootDir)}: ${errorMessage(error)}`;
    throw new UnreadError({
      message: withStep(message, STEPS.moveAside(rootDir)),
    });
  }
  return explicit;
}

export function readConfigToml(
  configPath: string,
  seen: Observer,
): Record<string, unknown> {
  const surfaces = ["marketplace", "plugin", "skill", "hook"] as const;
  if (!fs.existsSync(configPath) || !fs.statSync(configPath).isFile()) {
    if (isOutOfReach(configPath)) {
      seen.unread(configPath, OUT_OF_REACH, surfaces);
    }
    return {};
  }
  try {
    const parsed: unknown = Bun.TOML.parse(readUtf8Strict(configPath));
    return isPlainRecord(parsed) ? parsed : {};
  } catch (error) {
    seen.unread(configPath, error, surfaces);
    return {};
  }
}

export function readJsonRecordSafe(filePath: string):
  | { readonly ok: true; readonly data: Record<string, unknown> }
  | {
      readonly ok: false;
      readonly error: unknown;
    } {
  try {
    const parsed: unknown = decodeJson(readUtf8Strict(filePath));
    return { ok: true, data: isPlainRecord(parsed) ? parsed : {} };
  } catch (error) {
    return { ok: false, error };
  }
}

export function checkStagedSourcePath(
  srcPath: string,
  protectedDir: string,
):
  | { readonly ok: true; readonly staged: boolean }
  | {
      readonly ok: false;
      readonly error: unknown;
    } {
  try {
    const resolvedSrc = fs.existsSync(srcPath)
      ? fs.realpathSync(srcPath)
      : path.resolve(srcPath);
    const resolvedProtected = fs.existsSync(protectedDir)
      ? fs.realpathSync(protectedDir)
      : path.resolve(protectedDir);
    return {
      ok: true,
      staged:
        isRelativeTo(srcPath, protectedDir) ||
        isRelativeTo(resolvedSrc, resolvedProtected),
    };
  } catch (error) {
    return { ok: false, error };
  }
}

export function readFetchedRevision(recordPath: string):
  | { readonly ok: true; readonly commit: Commit }
  | {
      readonly ok: false;
      readonly error: string;
    } {
  try {
    const raw: unknown = decodeJson(readUtf8Strict(recordPath));
    const parsed = isPlainRecord(raw)
      ? parseCommit(raw["revision"])
      : undefined;
    if (parsed === undefined) {
      return { ok: false, error: "missing or invalid revision" };
    }
    return { ok: true, commit: parsed };
  } catch (error) {
    return { ok: false, error: errorMessage(error) };
  }
}

export function readPluginHooksSafe(
  pluginIdStr: string,
  cacheDir: string,
):
  | { readonly ok: true; readonly keys: Set<string> }
  | {
      readonly ok: false;
      readonly error: unknown;
    } {
  try {
    return { ok: true, keys: pluginHookKeys(pluginIdStr, cacheDir) };
  } catch (error) {
    return { ok: false, error };
  }
}

function isUnmaterializedCacheDir(baseDir: string, cacheDir: string): boolean {
  const rel = path.relative(baseDir, cacheDir);
  if (rel === "" || rel.startsWith("..") || path.isAbsolute(rel)) {
    return false;
  }
  const baseStat = fs.statSync(baseDir, { throwIfNoEntry: false });
  if (baseStat === undefined) {
    return fs.lstatSync(baseDir, { throwIfNoEntry: false }) === undefined;
  }
  if (!baseStat.isDirectory()) {
    return false;
  }
  let current = baseDir;
  for (const segment of rel.split(/[\\/]+/)) {
    current = path.join(current, segment);
    const lstat = fs.lstatSync(current, { throwIfNoEntry: false });
    if (lstat === undefined) {
      return true;
    }
    if (lstat.isSymbolicLink()) {
      const target = fs.statSync(current);
      if (!target.isDirectory()) {
        return false;
      }
      continue;
    }
    if (!lstat.isDirectory()) {
      return false;
    }
  }
  return false;
}

export function readSkillNamesSafe(
  baseDir: string,
  cacheDir: string,
  allowMissingRoot: boolean,
):
  | { readonly ok: true; readonly names: ReadonlyArray<string> }
  | { readonly ok: false; readonly error: unknown } {
  try {
    if (allowMissingRoot && isUnmaterializedCacheDir(baseDir, cacheDir)) {
      return { ok: true, names: [] };
    }
    return { ok: true, names: [...skillPaths(cacheDir).keys()] };
  } catch (error) {
    return { ok: false, error };
  }
}

export function readExplicitAndImplicitSafe(
  roots: DeviceRoots,
  cacheDir: string,
  wanted: ReadonlySet<string> | null,
  pSkills: ReadonlySet<string>,
):
  | {
      readonly ok: true;
      readonly explicit: Set<string>;
      readonly implicit: Set<string>;
    }
  | { readonly ok: false; readonly error: unknown } {
  try {
    const explicit = readCodexExplicitSkills(roots, cacheDir, wanted);
    const allSkills = skillPaths(cacheDir);
    const implicit = new Set<string>();
    for (const s of pSkills) {
      if (allSkills.has(s) && !explicit.has(s)) {
        implicit.add(s);
      }
    }
    return { ok: true, explicit, implicit };
  } catch (error) {
    return { ok: false, error };
  }
}

export function listTomlFileNames(dir: string):
  | { readonly ok: true; readonly files: ReadonlyArray<string> }
  | {
      readonly ok: false;
      readonly error: unknown;
    } {
  try {
    if (!fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) {
      return { ok: true, files: [] };
    }
    const files = fs
      .readdirSync(dir)
      .filter((f) => f.endsWith(".toml"))
      .sort(compareCodeUnits);
    return { ok: true, files };
  } catch (error) {
    return { ok: false, error };
  }
}

export function readFileBytesIfExists(filePath: string):
  | { readonly ok: true; readonly bytes: Uint8Array | null }
  | {
      readonly ok: false;
      readonly error: unknown;
    } {
  try {
    if (!fs.existsSync(filePath) || !fs.statSync(filePath).isFile()) {
      return { ok: true, bytes: null };
    }
    const buf = fs.readFileSync(filePath);
    return {
      ok: true,
      bytes: new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength),
    };
  } catch (error) {
    return { ok: false, error };
  }
}
