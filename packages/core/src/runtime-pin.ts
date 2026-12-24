import * as fs from "node:fs";
import { jsonText } from "@dotfiles/platform/json";
import {
  compareCodeUnits,
  errorMessage,
  escapeJsonNonAscii,
  isPlainRecord,
  parseDigest,
} from "./host-state.ts";
import type { Digest, Platform } from "./host-state.ts";

export const RUNTIME_ORIGIN =
  "https://persistent.oaistatic.com/codex-primary-runtime/";
export const RUNTIME_PIN_FILE = "codex-runtime.toml";

export const RUNTIME_VERSION_PATTERN = /^\d+(?:\.\d+)+$/u;
const KNOWN_KEYS = new Set([
  "public",
  "version",
  "url",
  "archive",
  "archive_bytes",
  "tree",
  "tree_bytes",
  "plugins",
]);

const HEADER = `# OpenAI's Codex workspace runtime for Linux x64, which carries the openai-primary-runtime plugin catalog.
# The Codex app installs it on macOS and Windows. On Linux every pull installs exactly this archive at
# ~/.cache/codex-runtimes/codex-primary-runtime and registers its catalog with Codex.
# \`bun packages/cli/src/index.ts codex-runtime review --write\` writes this file from LATEST.json and the archive. Do not edit it by hand.
`;

export interface RuntimePin {
  readonly version: string;
  readonly url: string;
  readonly archive: Digest;
  readonly archiveBytes: number;
  readonly tree: Digest;
  readonly treeBytes: number;
  readonly plugins: ReadonlyArray<string>;
  readonly platform: Platform;
}

export function runtimeUrlProblem(
  url: string,
  version: string,
): string | undefined {
  if (
    !url.startsWith(`${RUNTIME_ORIGIN}${version}/`) ||
    !url.endsWith(".tar.xz")
  ) {
    return `expected a .tar.xz under ${RUNTIME_ORIGIN}${version}/`;
  }
  return undefined;
}

export function readRuntimePin(
  filePath: string,
  errors: Array<string>,
): RuntimePin | undefined {
  if (!fs.existsSync(filePath) || !fs.statSync(filePath).isFile()) {
    return undefined;
  }
  let parsed: unknown;
  try {
    const rawBytes = fs.readFileSync(filePath);
    const text = new TextDecoder("utf-8", { fatal: true }).decode(rawBytes);
    parsed = Bun.TOML.parse(text);
  } catch (error) {
    errors.push(`${filePath}:: ${errorMessage(error)}`);
    return undefined;
  }
  if (!isPlainRecord(parsed)) {
    errors.push(`${filePath}:: expected a TOML table`);
    return undefined;
  }
  const data = parsed;
  const before = errors.length;
  const problem = (key: string, message: string) => {
    errors.push(`${filePath}:${key}: ${message}`);
  };

  if (data["public"] !== true) {
    problem("public", "a public file must say public = true");
  }
  const unknownKeys = Object.keys(data)
    .filter((key) => !KNOWN_KEYS.has(key))
    .sort(compareCodeUnits);
  for (const key of unknownKeys) {
    problem(key, "unknown key");
  }

  const getString = (key: string): string | undefined => {
    if (!(key in data)) {
      problem(key, "missing");
      return undefined;
    }
    const value = data[key];
    if (typeof value !== "string") {
      problem(key, "expected str");
      return undefined;
    }
    return value;
  };

  const getInt = (key: string): number | undefined => {
    if (!(key in data)) {
      problem(key, "missing");
      return undefined;
    }
    const value = data[key];
    if (typeof value !== "number" || !Number.isInteger(value)) {
      problem(key, "expected int");
      return undefined;
    }
    return value;
  };

  const version = getString("version");
  const url = getString("url");
  if (version !== undefined && !RUNTIME_VERSION_PATTERN.test(version)) {
    problem("version", `not a bundle version: ${jsonText(version)}`);
  }
  if (url !== undefined && version !== undefined) {
    const msg = runtimeUrlProblem(url, version);
    if (msg !== undefined) {
      problem("url", msg);
    }
  }

  const archiveText = getString("archive");
  const archive =
    archiveText !== undefined ? parseDigest(archiveText) : undefined;
  if (archiveText !== undefined && archive === undefined) {
    problem("archive", `not a sha256 digest: ${jsonText(archiveText)}`);
  }

  const treeText = getString("tree");
  const tree = treeText !== undefined ? parseDigest(treeText) : undefined;
  if (treeText !== undefined && tree === undefined) {
    problem("tree", `not a sha256 digest: ${jsonText(treeText)}`);
  }

  const archiveBytes = getInt("archive_bytes");
  if (archiveBytes !== undefined && archiveBytes <= 0) {
    problem("archive_bytes", "expected a positive size");
  }
  const treeBytes = getInt("tree_bytes");
  if (treeBytes !== undefined && treeBytes <= 0) {
    problem("tree_bytes", "expected a positive size");
  }

  let plugins: ReadonlyArray<string> | undefined;
  if (!("plugins" in data)) {
    problem("plugins", "missing");
  } else if (!Array.isArray(data["plugins"])) {
    problem("plugins", "expected list");
  } else {
    const rawPlugins = data["plugins"];
    const allNonEmptyStrings = rawPlugins.every(
      (item): item is string => typeof item === "string" && item.length > 0,
    );
    if (!allNonEmptyStrings) {
      problem("plugins", "expected sorted, distinct plugin names");
    } else {
      const sortedUnique = [...new Set(rawPlugins)].sort(compareCodeUnits);
      const sameOrder =
        sortedUnique.length === rawPlugins.length &&
        sortedUnique.every((item, idx) => item === rawPlugins[idx]);
      if (!sameOrder) {
        problem("plugins", "expected sorted, distinct plugin names");
      } else {
        plugins = rawPlugins;
      }
    }
  }

  if (
    errors.length > before ||
    version === undefined ||
    url === undefined ||
    archive === undefined ||
    archiveBytes === undefined ||
    tree === undefined ||
    treeBytes === undefined ||
    plugins === undefined
  ) {
    return undefined;
  }

  return {
    version,
    url,
    archive,
    archiveBytes,
    tree,
    treeBytes,
    plugins,
    platform: "linux",
  };
}

function formatPinValue(value: unknown): string {
  if (Array.isArray(value)) {
    return `[${value.map((item) => escapeJsonNonAscii(JSON.stringify(item))).join(", ")}]`;
  }
  return escapeJsonNonAscii(JSON.stringify(value));
}

export function renderRuntimePin(pin: RuntimePin): string {
  const entries: ReadonlyArray<readonly [string, unknown]> = [
    ["public", true],
    ["version", pin.version],
    ["url", pin.url],
    ["archive", pin.archive],
    ["archive_bytes", pin.archiveBytes],
    ["tree", pin.tree],
    ["tree_bytes", pin.treeBytes],
    ["plugins", [...pin.plugins]],
  ];
  return (
    HEADER +
    entries.map(([key, val]) => `${key} = ${formatPinValue(val)}\n`).join("")
  );
}
