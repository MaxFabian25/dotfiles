import * as fs from "node:fs";
import * as path from "node:path";
import { decodeJson } from "@dotfiles/platform";
import { readUtf8Strict } from "../host-observation.ts";
import { errorMessage, isPlainRecord } from "../host-state.ts";

function camelToSnake(event: string): string {
  return event.replace(/(?<!^)(?=[A-Z])/gu, "_").toLowerCase();
}

function stateKeys(source: string, events: unknown): Set<string> {
  if (!isPlainRecord(events)) {
    throw new TypeError("hooks must be a mapping");
  }
  const out = new Set<string>();
  for (const [event, groups] of Object.entries(events)) {
    if (!Array.isArray(groups)) {
      throw new TypeError(`hooks.${event} must be a list`);
    }
    const snake = camelToSnake(event);
    const groupList: ReadonlyArray<unknown> = groups;
    for (let groupIdx = 0; groupIdx < groupList.length; groupIdx += 1) {
      const entry = groupList[groupIdx];
      if (!isPlainRecord(entry) || !Array.isArray(entry["hooks"])) {
        throw new TypeError(
          `hooks.${event}[${String(groupIdx)}] missing hooks list`,
        );
      }
      for (let idx = 0; idx < entry["hooks"].length; idx += 1) {
        out.add(`${source}:${snake}:${String(groupIdx)}:${String(idx)}`);
      }
    }
  }
  return out;
}

export function pluginHookKeys(
  pluginIdStr: string,
  rootDir: string,
): Set<string> {
  const hooksFile = path.join(rootDir, "hooks", "hooks.json");
  if (!fs.existsSync(hooksFile) || !fs.statSync(hooksFile).isFile()) {
    return new Set();
  }
  const parsed: unknown = decodeJson(readUtf8Strict(hooksFile));
  if (!isPlainRecord(parsed)) {
    throw new TypeError("hooks.json must be a JSON object");
  }
  return stateKeys(`${pluginIdStr}:hooks/hooks.json`, parsed["hooks"]);
}

function fileHookKeys(source: string): Set<string> | string | null {
  if (!fs.existsSync(source) || !fs.statSync(source).isFile()) {
    return new Set();
  }
  if (path.basename(source) !== "hooks.json") {
    return null;
  }
  try {
    const parsed: unknown = decodeJson(readUtf8Strict(source));
    if (!isPlainRecord(parsed)) {
      throw new TypeError("hooks.json must be a JSON object");
    }
    return stateKeys(source, parsed["hooks"]);
  } catch (error) {
    const name = error instanceof Error ? error.name : "Error";
    return `${name}: ${errorMessage(error)}`;
  }
}

function rsplitThree(text: string): string {
  let end = text.length;
  for (let i = 0; i < 3; i += 1) {
    const idx = text.lastIndexOf(":", end - 1);
    if (idx === -1) {
      return text;
    }
    end = idx;
  }
  return text.slice(0, end);
}

// pathlib's is_absolute: on Windows a path needs a drive and a root, or must be a UNC or device path, so
// `/home/...` from a Codex in WSL is not absolute there.
function isAbsoluteOn(platform: NodeJS.Platform, source: string): boolean {
  if (platform !== "win32") {
    return source.startsWith("/");
  }
  const head = source.slice(0, 3).replaceAll("/", "\\");
  return head.startsWith(":\\", 1) || head.startsWith("\\\\");
}

export function findStrayApprovals(
  names: ReadonlyArray<string>,
  defined: ReadonlySet<string>,
  platform: NodeJS.Platform = process.platform,
): { readonly stray: number; readonly unreadable: Record<string, string> } {
  const files = new Map<string, Set<string> | string | null>();
  let stray = 0;
  for (const name of names) {
    const source = rsplitThree(name);
    if (source.replace(/^\/+/u, "").startsWith("<")) {
      continue;
    }
    if (isAbsoluteOn(platform, source)) {
      if (!files.has(source)) {
        files.set(source, fileHookKeys(source));
      }
      const entry = files.get(source);
      if (entry instanceof Set && !entry.has(name)) {
        stray += 1;
      }
    } else if (source.endsWith(":hooks/hooks.json")) {
      if (!defined.has(name)) {
        stray += 1;
      }
    }
  }
  const unreadable: Record<string, string> = {};
  for (const [source, keys] of files.entries()) {
    if (typeof keys === "string") {
      unreadable[source] = keys;
    }
  }
  return { stray, unreadable };
}
