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

export type RuntimeTarget = "linux-x64" | "darwin-arm64";

interface TargetDevice {
  readonly platform: Platform;
  /** What process.platform says there. */
  readonly os: NodeJS.Platform;
  /** What os.machine() says there. */
  readonly machine: string;
  /** What OpenAI's manifests call its processor. */
  readonly arch: string;
}

/** The devices a pull installs the runtime on, by OpenAI's name for each, in the pin file's order. */
export const RUNTIME_DEVICES: Readonly<Record<RuntimeTarget, TargetDevice>> = {
  "linux-x64": {
    platform: "linux",
    os: "linux",
    machine: "x86_64",
    arch: "x64",
  },
  "darwin-arm64": {
    platform: "macos",
    os: "darwin",
    machine: "arm64",
    arch: "arm64",
  },
};

export const RUNTIME_TARGETS: ReadonlyArray<RuntimeTarget> = [
  "linux-x64",
  "darwin-arm64",
];

const SHARED_KEYS = new Set(["public", "version", "plugins"]);
const TARGET_KEYS = new Set([
  "url",
  "archive",
  "archive_bytes",
  "tree",
  "tree_bytes",
]);

const HEADER = `# OpenAI's Codex workspace runtime, which carries the openai-primary-runtime plugin catalog, for Linux x64 and for
# Macs with Apple silicon. Every pull installs exactly the archive for its computer at
# ~/.cache/codex-runtimes/codex-primary-runtime and registers its catalog with Codex.
# \`bun packages/cli/src/index.ts codex-runtime review --write\` writes this file from each LATEST.json and archive. Do not edit it by hand.
`;

/** The runtime for one target. */
export interface RuntimePin {
  readonly target: RuntimeTarget;
  readonly version: string;
  readonly url: string;
  readonly archive: Digest;
  readonly archiveBytes: number;
  readonly tree: Digest;
  readonly treeBytes: number;
  readonly plugins: ReadonlyArray<string>;
}

/** The pin file: a pin for every target, all with the same version and plugins. */
export type RuntimePins = ReadonlyArray<RuntimePin>;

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

export function readRuntimePins(
  filePath: string,
  errors: Array<string>,
): RuntimePins | undefined {
  if (!fs.existsSync(filePath) || !fs.statSync(filePath).isFile()) {
    return undefined;
  }
  let data: unknown;
  try {
    const rawBytes = fs.readFileSync(filePath);
    const text = new TextDecoder("utf-8", { fatal: true }).decode(rawBytes);
    data = Bun.TOML.parse(text);
  } catch (error) {
    errors.push(`${filePath}:: ${errorMessage(error)}`);
    return undefined;
  }
  if (!isPlainRecord(data)) {
    errors.push(`${filePath}:: expected a TOML table`);
    return undefined;
  }
  const before = errors.length;
  const problem = (key: string, message: string) => {
    errors.push(`${filePath}:${key}: ${message}`);
  };
  const refuseUnknown = (
    table: Record<string, unknown>,
    prefix: string,
    known: (key: string) => boolean,
  ) => {
    for (const key of Object.keys(table).sort(compareCodeUnits)) {
      if (!known(key)) {
        problem(prefix + key, "unknown key");
      }
    }
  };
  const getString = (
    table: Record<string, unknown>,
    prefix: string,
    key: string,
  ): string | undefined => {
    const value = table[key];
    if (typeof value === "string") {
      return value;
    }
    problem(prefix + key, value === undefined ? "missing" : "expected str");
    return undefined;
  };
  const getDigest = (
    table: Record<string, unknown>,
    prefix: string,
    key: string,
  ): Digest | undefined => {
    const text = getString(table, prefix, key);
    const digest = text === undefined ? undefined : parseDigest(text);
    if (text !== undefined && digest === undefined) {
      problem(prefix + key, `not a sha256 digest: ${jsonText(text)}`);
    }
    return digest;
  };
  const getSize = (
    table: Record<string, unknown>,
    prefix: string,
    key: string,
  ): number | undefined => {
    const value = table[key];
    if (typeof value !== "number" || !Number.isInteger(value)) {
      problem(prefix + key, value === undefined ? "missing" : "expected int");
      return undefined;
    }
    if (value <= 0) {
      problem(prefix + key, "expected a positive size");
      return undefined;
    }
    return value;
  };

  if (data["public"] !== true) {
    problem("public", "a public file must say public = true");
  }
  refuseUnknown(
    data,
    "",
    (key) =>
      SHARED_KEYS.has(key) || RUNTIME_TARGETS.some((target) => target === key),
  );
  const version = getString(data, "", "version");
  if (version !== undefined && !RUNTIME_VERSION_PATTERN.test(version)) {
    problem("version", `not a bundle version: ${jsonText(version)}`);
  }
  const plugins = readPlugins(data["plugins"], problem);

  const pins: Array<RuntimePin> = [];
  for (const target of RUNTIME_TARGETS) {
    const table = data[target];
    if (!isPlainRecord(table)) {
      problem(target, table === undefined ? "missing" : "expected table");
      continue;
    }
    const prefix = `${target}.`;
    refuseUnknown(table, prefix, (key) => TARGET_KEYS.has(key));
    const url = getString(table, prefix, "url");
    if (url !== undefined && version !== undefined) {
      const message = runtimeUrlProblem(url, version);
      if (message !== undefined) {
        problem(`${prefix}url`, message);
      }
    }
    const archive = getDigest(table, prefix, "archive");
    const archiveBytes = getSize(table, prefix, "archive_bytes");
    const tree = getDigest(table, prefix, "tree");
    const treeBytes = getSize(table, prefix, "tree_bytes");
    if (
      version !== undefined &&
      plugins !== undefined &&
      url !== undefined &&
      archive !== undefined &&
      archiveBytes !== undefined &&
      tree !== undefined &&
      treeBytes !== undefined
    ) {
      pins.push({
        target,
        version,
        url,
        archive,
        archiveBytes,
        tree,
        treeBytes,
        plugins,
      });
    }
  }
  return errors.length > before ? undefined : pins;
}

function readPlugins(
  value: unknown,
  problem: (key: string, message: string) => void,
): ReadonlyArray<string> | undefined {
  if (!Array.isArray(value)) {
    problem("plugins", value === undefined ? "missing" : "expected list");
    return undefined;
  }
  const names: ReadonlyArray<unknown> = value;
  const plugins = names.filter(
    (item): item is string => typeof item === "string" && item.length > 0,
  );
  const sorted = [...new Set(plugins)].sort(compareCodeUnits);
  if (
    sorted.length !== names.length ||
    sorted.some((item, index) => item !== names[index])
  ) {
    problem("plugins", "expected sorted, distinct plugin names");
    return undefined;
  }
  return plugins;
}

function formatPinValue(value: unknown): string {
  if (Array.isArray(value)) {
    return `[${value.map((item) => escapeJsonNonAscii(JSON.stringify(item))).join(", ")}]`;
  }
  return escapeJsonNonAscii(JSON.stringify(value));
}

function lines(entries: ReadonlyArray<readonly [string, unknown]>): string {
  return entries
    .map(([key, value]) => `${key} = ${formatPinValue(value)}\n`)
    .join("");
}

/** The pin file's text. The version and the plugins are the first pin's, because all pins share them. */
export function renderRuntimePins(
  pins: readonly [RuntimePin, ...ReadonlyArray<RuntimePin>],
): string {
  return (
    HEADER +
    lines([
      ["public", true],
      ["version", pins[0].version],
      ["plugins", [...pins[0].plugins]],
    ]) +
    pins
      .map(
        (pin) =>
          `\n[${pin.target}]\n` +
          lines([
            ["url", pin.url],
            ["archive", pin.archive],
            ["archive_bytes", pin.archiveBytes],
            ["tree", pin.tree],
            ["tree_bytes", pin.treeBytes],
          ]),
      )
      .join("")
  );
}
