import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { Cause, Effect, Exit, Runtime, Schema } from "effect";
import { withCodex } from "./codex-session.ts";
import { nativeCliEnvironment } from "./host-state.ts";
import { discoverWindowsCodexAppCli } from "./drift.ts";
import { which } from "./which.ts";

export class PstackRuntimeError extends Schema.TaggedError<
  PstackRuntimeError,
  { readonly brand: unique symbol }
>()("PstackRuntimeError", {
  message: Schema.String,
}) {}

export const OVERRIDE_KEY = "expose_spawn_agent_model_overrides";
export const EFFORT_ORDER = ["low", "medium", "high", "xhigh", "max"] as const;
export type EffortLevel = (typeof EFFORT_ORDER)[number];

export const CLAUDE_ALIASES = new Set(["opus", "sonnet", "haiku", "fable"]);
export const OPENCODE_CLAUDE_MODELS: Readonly<Record<string, string>> = {
  opus: "claude-opus-5-5",
  sonnet: "claude-sonnet-5-5",
  haiku: "claude-haiku-5-5",
  fable: "claude-fable-5-2",
};
export const ANTIGRAVITY_MODELS = new Set([
  "gemini-4-neon",
  "gemini-helium",
  "gemini-pro-orchestrator-neon",
]);
export const ANTIGRAVITY_EFFORTS = new Set(["low", "medium", "high", "xhigh"]);
export const PSTACK_HARNESSES = new Set([
  "codex",
  "claude-code",
  "opencode",
  "antigravity",
]);

export interface ModelEntry {
  readonly section: string;
  readonly role: string;
  readonly model: string;
  readonly effort: EffortLevel;
}

function isEffortLevel(value: string): value is EffortLevel {
  return (
    value === "low" ||
    value === "medium" ||
    value === "high" ||
    value === "xhigh" ||
    value === "max"
  );
}

export function parseModelEntries(data: Uint8Array): ReadonlyArray<ModelEntry> {
  const text = new TextDecoder("utf-8").decode(data).replace(/^\uFEFF/u, "");
  let section: string | null = null;
  const seen = new Set<string>();
  const entries: Array<ModelEntry> = [];

  for (const line of text.split(/\r?\n/u)) {
    if (line.startsWith("## ")) {
      section = line.slice(3);
      if (!PSTACK_HARNESSES.has(section)) {
        throw new PstackRuntimeError({
          message: `Unknown pstack harness: ${section}`,
        });
      }
      continue;
    }
    if (section === null || line.trim().length === 0 || line.startsWith("#")) {
      continue;
    }
    const colon = line.indexOf(":");
    if (colon < 0) {
      throw new PstackRuntimeError({
        message: `Invalid or duplicate pstack role: ${section}/${line}`,
      });
    }
    const role = line.slice(0, colon);
    const values = line.slice(colon + 1).trim();
    const pairKey = `${section}\0${role}`;
    if (seen.has(pairKey)) {
      throw new PstackRuntimeError({
        message: `Invalid or duplicate pstack role: ${section}/${role}`,
      });
    }
    seen.add(pairKey);

    for (const item of values.split(", ")) {
      const at = item.lastIndexOf("@");
      if (at < 0) {
        throw new PstackRuntimeError({
          message: `Invalid pstack model value: ${item}`,
        });
      }
      const model = item.slice(0, at);
      const effort = item.slice(at + 1);
      if (!isEffortLevel(effort)) {
        throw new PstackRuntimeError({
          message: `Invalid pstack model value: ${item}`,
        });
      }
      entries.push({ section, role, model, effort });
    }
  }

  const sections = new Set(entries.map((e) => e.section));
  if (!sections.has("codex") || !sections.has("claude-code")) {
    throw new PstackRuntimeError({
      message: "Both pstack harness sections must have roles",
    });
  }
  return entries;
}

export function resolveModelTarget(
  section: string,
  model: string,
): { readonly harness: string; readonly slug: string } {
  const defaultHarness = section === "opencode" ? "claude-code" : section;
  let harness = defaultHarness;
  if (model.startsWith("codex:")) {
    harness = "codex";
  } else if (model.startsWith("claude:")) {
    harness = "claude-code";
  } else if (model.startsWith("antigravity:")) {
    harness = "antigravity";
  }
  const colon = model.indexOf(":");
  const slug = colon >= 0 ? model.slice(colon + 1) : model;
  return { harness, slug };
}

export function formatOpencodeModel(model: string, effort: string): string {
  const { harness, slug } = resolveModelTarget("opencode", model);
  if (harness === "antigravity") {
    throw new PstackRuntimeError({
      message: `OpenCode has no Antigravity provider for ${model}@${effort}`,
    });
  }
  if (harness === "codex") {
    return `openai-api/${slug}#${effort}`;
  }
  const mapped = OPENCODE_CLAUDE_MODELS[slug];
  if (mapped === undefined) {
    throw new PstackRuntimeError({
      message: `Unknown Claude model alias for OpenCode: ${slug}`,
    });
  }
  return `anthropic-api/${mapped}#${effort}`;
}

function existingExecutable(
  candidate: string | undefined,
  requireExec: boolean,
): string | undefined {
  if (candidate === undefined || candidate === "") {
    return undefined;
  }
  try {
    if (!fs.statSync(candidate).isFile()) {
      return undefined;
    }
    if (requireExec && process.platform !== "win32") {
      fs.accessSync(candidate, fs.constants.X_OK);
    }
    return candidate;
  } catch {
    return undefined;
  }
}

export type CodexLauncherCategory =
  | "standalone launcher"
  | "CODEX_CLI override"
  | "desktop app"
  | "PATH"
  | "local bin"
  | "mise shim";

export interface ResolvedCodexCli {
  readonly cli: string;
  readonly category: CodexLauncherCategory;
}

export function resolveCodexCliSource(
  explicitCli: string | undefined,
  env: Readonly<Record<string, string | undefined>>,
  platform: NodeJS.Platform = process.platform,
): ResolvedCodexCli {
  if (explicitCli !== undefined) {
    return { cli: explicitCli, category: "standalone launcher" };
  }
  const override = env["CODEX_CLI"];
  if (override !== undefined && override !== "") {
    const found = existingExecutable(override, false);
    if (found === undefined) {
      throw new PstackRuntimeError({
        message: "codex CLI not found; install it or set CODEX_CLI",
      });
    }
    return { cli: found, category: "CODEX_CLI override" };
  }
  let appCandidate: string | undefined;
  if (platform === "darwin") {
    appCandidate =
      "/Applications/ChatGPT.app/Contents/Resources/codex-cli/bin/codex";
  } else if (platform === "win32") {
    appCandidate = discoverWindowsCodexAppCli();
  }
  const fromApp = existingExecutable(appCandidate, false);
  if (fromApp !== undefined) {
    return { cli: fromApp, category: "desktop app" };
  }
  const fromPath = which("codex", { env, platform });
  if (fromPath !== null) {
    return { cli: fromPath, category: "PATH" };
  }
  if (platform !== "win32") {
    const home = env["HOME"] || os.homedir();
    const fallbacks: ReadonlyArray<readonly [string, CodexLauncherCategory]> = [
      [path.join(home, ".local", "bin", "codex"), "local bin"],
      [
        path.join(home, ".local", "share", "mise", "shims", "codex"),
        "mise shim",
      ],
    ];
    for (const [candidate, category] of fallbacks) {
      const found = existingExecutable(candidate, true);
      if (found !== undefined) {
        return { cli: found, category };
      }
    }
  }
  throw new PstackRuntimeError({
    message: "codex CLI not found; install it or set CODEX_CLI",
  });
}

export function resolveCodexCli(
  explicitCli: string | undefined,
  env: Readonly<Record<string, string | undefined>>,
  platform: NodeJS.Platform = process.platform,
): string {
  return resolveCodexCliSource(explicitCli, env, platform).cli;
}

/** For the private repository's check_daily_state.mjs, which imports this file from the installed checkout. New code uses
 * `withCodex`. Delete this once that script does too. SIGHUP, SIGINT or SIGTERM stops Codex and then ends the program, so
 * that a caller that catches every rejection cannot carry on. */
export const runCodexAppServerRpc = async (options: {
  readonly codexHome?: string | undefined;
  readonly requests: ReadonlyArray<{
    readonly method: string;
    readonly params: Readonly<Record<string, unknown>>;
  }>;
}): Promise<ReadonlyArray<unknown>> => {
  const exit = await Effect.runPromiseExit(
    withCodex(
      {
        cli: [resolveCodexCli(undefined, nativeCliEnvironment())],
        codexHome: options.codexHome,
        clientName: "dotfiles-engine",
        limit: "30 seconds",
      },
      (codex) =>
        Effect.forEach(
          options.requests,
          (request) => codex.ask({ ...request, answer: Schema.Unknown }),
          { concurrency: 1 },
        ),
    ),
  );
  if (Exit.isSuccess(exit)) {
    return exit.value;
  }
  if (Cause.hasInterruptsOnly(exit.cause)) {
    Runtime.defaultTeardown(exit, (code) => process.exit(code));
  }
  throw Cause.squash(exit.cause);
};
