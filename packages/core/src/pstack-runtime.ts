import { Schema } from "effect";
import {
  isPlainRecord,
  locateCli,
  nativeCliEnvironment,
} from "./host-state.ts";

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

export interface CodexRpcRequest {
  readonly method: string;
  readonly params: Record<string, unknown>;
}

/**
 * Run a bounded sequence of JSON-RPC requests against `codex app-server --stdio`
 * with a hard deadline (SIGTERM -> SIGKILL) so callers never hang.
 */
export function runCodexAppServerRpc(options: {
  readonly codexHome?: string | undefined;
  readonly codexCli?: string | undefined;
  readonly overrides?: ReadonlyArray<string> | undefined;
  readonly experimentalApi?: boolean | undefined;
  readonly clientName?: string | undefined;
  readonly requests: ReadonlyArray<CodexRpcRequest>;
  readonly timeoutMs?: number | undefined;
}): ReadonlyArray<unknown> {
  const cli = options.codexCli ?? locateCli("CODEX_CLI", "codex");
  if (cli === undefined) {
    throw new PstackRuntimeError({
      message: "codex CLI not found; install it or set CODEX_CLI",
    });
  }
  const args = [cli, "app-server", "--stdio", ...(options.overrides ?? [])];
  const env = nativeCliEnvironment();
  if (options.codexHome !== undefined) {
    env["CODEX_HOME"] = options.codexHome;
  }

  const lines: Array<string> = [];
  const initParams: Record<string, unknown> = {
    clientInfo: {
      name: options.clientName ?? "dotfiles-engine",
      version: "1.0.0",
    },
  };
  if (options.experimentalApi === true) {
    initParams["capabilities"] = { experimentalApi: true };
  }
  lines.push(
    JSON.stringify({ id: 1, method: "initialize", params: initParams }),
  );
  lines.push(JSON.stringify({ method: "initialized" }));
  let nextId = 2;
  const expectedIds: Array<number> = [];
  for (const req of options.requests) {
    lines.push(
      JSON.stringify({ id: nextId, method: req.method, params: req.params }),
    );
    expectedIds.push(nextId);
    nextId += 1;
  }

  const input = new TextEncoder().encode(`${lines.join("\n")}\n`);
  const proc = Bun.spawnSync(args, {
    stdin: input,
    stdout: "pipe",
    stderr: "pipe",
    env,
    timeout: options.timeoutMs ?? 30_000,
  });
  if (proc.signalCode !== null && proc.signalCode !== undefined) {
    throw new PstackRuntimeError({
      message: `codex app-server terminated by signal ${proc.signalCode}`,
    });
  }
  const stdout = new TextDecoder("utf-8").decode(proc.stdout);
  const byId = new Map<number, Record<string, unknown>>();
  for (const rawLine of stdout.split(/\r?\n/u)) {
    const trimmed = rawLine.trim();
    if (trimmed.length === 0) {
      continue;
    }
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (isPlainRecord(parsed) && typeof parsed["id"] === "number") {
        byId.set(parsed["id"], parsed);
      }
    } catch {
      // ignore non-JSON diagnostic lines
    }
  }

  const initResp = byId.get(1);
  if (initResp === undefined || "error" in initResp) {
    throw new PstackRuntimeError({
      message: `Codex app-server initialize failed: ${JSON.stringify(initResp ?? "no response")}`,
    });
  }

  const results: Array<unknown> = [];
  for (let i = 0; i < expectedIds.length; i += 1) {
    const id = expectedIds[i];
    const req = options.requests[i];
    if (id === undefined || req === undefined) {
      continue;
    }
    const resp = byId.get(id);
    if (resp === undefined) {
      throw new PstackRuntimeError({
        message: `Codex exited before replying to ${req.method}`,
      });
    }
    if ("error" in resp) {
      throw new PstackRuntimeError({
        message: `Codex ${req.method} request was rejected: ${JSON.stringify(resp["error"])}`,
      });
    }
    results.push(resp["result"]);
  }
  return results;
}
