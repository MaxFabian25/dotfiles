import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { decodeJson } from "@dotfiles/platform";
import { Effect, Option, Schema } from "effect";
import { isPlainRecord, nativeCliEnvironment } from "./host-state.ts";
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

export interface CodexRpcRequest {
  readonly method: string;
  readonly params: Record<string, unknown>;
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

function quoteCmdArg(arg: string): string {
  if (!/[\s"&|<>^()]/u.test(arg) && arg.length > 0) {
    return arg;
  }
  return `"${arg.replaceAll('"', '\\"')}"`;
}

function buildSpawnCommand(
  cli: string,
  extraArgs: ReadonlyArray<string>,
  env: Readonly<Record<string, string | undefined>>,
): Array<string> {
  const command = [cli, "app-server", "--stdio", ...extraArgs];
  const ext = path.extname(cli).toLowerCase();
  if (process.platform === "win32" && (ext === ".cmd" || ext === ".bat")) {
    const comspec = env["COMSPEC"] ?? "cmd.exe";
    return [comspec, "/d", "/s", "/c", command.map(quoteCmdArg).join(" ")];
  }
  return command;
}

class AsyncLineReader {
  private readonly reader: ReadableStreamDefaultReader<Uint8Array>;
  private readonly decoder = new TextDecoder("utf-8");
  private buffer = "";
  private eof = false;

  constructor(stream: ReadableStream<Uint8Array>) {
    this.reader = stream.getReader();
  }

  async nextLine(deadlineMs: number, method: string): Promise<string | null> {
    while (true) {
      const nl = this.buffer.indexOf("\n");
      if (nl >= 0) {
        const line = this.buffer.slice(0, nl).replace(/\r$/u, "");
        this.buffer = this.buffer.slice(nl + 1);
        return line;
      }
      if (this.eof) {
        if (this.buffer.length > 0) {
          const rest = this.buffer.replace(/\r$/u, "");
          this.buffer = "";
          return rest;
        }
        return null;
      }
      const remaining = deadlineMs - Date.now();
      if (remaining <= 0) {
        throw new PstackRuntimeError({
          message: `Codex timed out waiting for ${method}`,
        });
      }
      const result = await Effect.runPromise(
        Effect.promise(() => this.reader.read()).pipe(
          Effect.timeoutOption(remaining),
        ),
      );
      if (Option.isNone(result)) {
        throw new PstackRuntimeError({
          message: `Codex timed out waiting for ${method}`,
        });
      }
      const chunk = result.value;
      if (chunk.done) {
        this.eof = true;
        this.buffer += this.decoder.decode();
      } else {
        this.buffer += this.decoder.decode(chunk.value, { stream: true });
      }
    }
  }

  async close(): Promise<void> {
    try {
      await this.reader.cancel();
    } catch {
      // ignore stream cancellation errors during teardown
    }
  }
}

/**
 * Run a bounded sequence of JSON-RPC requests against `codex app-server --stdio`
 * over a live stdin/stdout pipe: writes each request, waits for its matching
 * response id while keeping stdin open (real `codex-cli` exits on stdin EOF
 * before answering queued requests), and enforces a hard deadline.
 */
export async function runCodexAppServerRpc(options: {
  readonly codexHome?: string | undefined;
  readonly codexCli?: string | undefined;
  readonly overrides?: ReadonlyArray<string> | undefined;
  readonly experimentalApi?: boolean | undefined;
  readonly clientName?: string | undefined;
  readonly requests: ReadonlyArray<CodexRpcRequest>;
  readonly timeoutMs?: number | undefined;
}): Promise<ReadonlyArray<unknown>> {
  const env = nativeCliEnvironment();
  if (options.codexHome !== undefined) {
    env["CODEX_HOME"] = options.codexHome;
  }
  const cli = resolveCodexCli(options.codexCli, env);
  const args = buildSpawnCommand(cli, options.overrides ?? [], env);
  const perRequestTimeoutMs = options.timeoutMs ?? 30_000;

  const isWindowsCmd =
    process.platform === "win32" &&
    (path.extname(cli).toLowerCase() === ".cmd" ||
      path.extname(cli).toLowerCase() === ".bat");
  const proc = Bun.spawn(args, {
    stdin: "pipe",
    stdout: "pipe",
    stderr: "ignore",
    env,
    ...(isWindowsCmd ? { windowsVerbatimArguments: true } : {}),
  });
  const lineReader = new AsyncLineReader(proc.stdout);
  const encoder = new TextEncoder();

  const sendMessage = async (payload: unknown): Promise<void> => {
    await proc.stdin.write(encoder.encode(`${JSON.stringify(payload)}\n`));
    await proc.stdin.flush();
  };

  let nextId = 0;
  const sendRequest = async (
    method: string,
    params: Record<string, unknown>,
  ): Promise<unknown> => {
    nextId += 1;
    const id = nextId;
    await sendMessage({ id, method, params });
    const deadline = Date.now() + perRequestTimeoutMs;
    while (true) {
      const line = await lineReader.nextLine(deadline, method);
      if (line === null) {
        throw new PstackRuntimeError({
          message: `Codex exited before replying to ${method}`,
        });
      }
      const trimmed = line.trim();
      if (trimmed.length === 0) {
        continue;
      }
      let parsed: unknown;
      try {
        parsed = decodeJson(trimmed);
      } catch {
        continue;
      }
      if (isPlainRecord(parsed) && parsed["id"] === id) {
        if ("error" in parsed) {
          throw new PstackRuntimeError({
            message: `Codex ${method} request was rejected: ${JSON.stringify(parsed["error"])}`,
          });
        }
        return parsed["result"];
      }
    }
  };

  try {
    const initParams: Record<string, unknown> = {
      clientInfo: {
        name: options.clientName ?? "dotfiles-engine",
        version: "1.0.0",
      },
    };
    if (options.experimentalApi === true) {
      initParams["capabilities"] = { experimentalApi: true };
    }
    await sendRequest("initialize", initParams);
    await sendMessage({ method: "initialized" });

    const results: Array<unknown> = [];
    for (const req of options.requests) {
      results.push(await sendRequest(req.method, req.params));
    }
    return results;
  } finally {
    try {
      await proc.stdin.end();
    } catch {
      // ignore closed pipe
    }
    await lineReader.close();
    const exited = Option.isSome(
      await Effect.runPromise(
        Effect.promise(() => proc.exited).pipe(Effect.timeoutOption(3_000)),
      ),
    );
    if (!exited) {
      try {
        proc.kill("SIGKILL");
      } catch {
        // already exited
      }
      await proc.exited;
    }
  }
}
