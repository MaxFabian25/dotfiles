import * as path from "node:path";
import { decodeJson } from "@dotfiles/platform";
import { Effect, Schema } from "effect";
import { UnreadError } from "../host-observation.ts";
import {
  errorMessage,
  getStringProp,
  isPlainRecord,
  nativeCliEnvironment,
} from "../host-state.ts";
import {
  ACCOUNT_CATALOG,
  ACCOUNT_CATALOG_SUFFIX,
  HOOKS_LIST_TIMEOUT_MS,
  REMOTE_PROBE_SENTINEL,
  parseRemotePlugin,
} from "./model.ts";
import type { CodexPluginRecord } from "./model.ts";

const VALID_TRUST_STATUSES = new Set([
  "trusted",
  "untrusted",
  "modified",
  "managed",
]);

class JsonRpcResponseError extends Schema.TaggedError<
  JsonRpcResponseError,
  { readonly brand: unique symbol }
>()("JsonRpcResponseError", {
  message: Schema.String,
  code: Schema.optional(Schema.Finite),
}) {}

function jsonRpcResponseError(
  method: string,
  raw: unknown,
): JsonRpcResponseError {
  const record = isPlainRecord(raw) ? raw : null;
  const code =
    record !== null &&
    typeof record["code"] === "number" &&
    Number.isFinite(record["code"])
      ? record["code"]
      : undefined;
  const detail =
    record !== null && typeof record["message"] === "string"
      ? record["message"]
      : JSON.stringify(raw);
  return new JsonRpcResponseError({
    message: `${method} failed: ${detail}`,
    code,
  });
}

function quoteCmdArg(arg: string): string {
  if (!/[\s"&|<>^()]/u.test(arg) && arg.length > 0) {
    return arg;
  }
  return `"${arg.replaceAll('"', '\\"')}"`;
}

function buildAppServerSpawn(
  cli: ReadonlyArray<string>,
  env: Readonly<Record<string, string | undefined>>,
): {
  readonly args: Array<string>;
  readonly windowsVerbatimArguments: boolean;
} {
  const command = [...cli, "app-server", "--stdio"];
  const exe = cli[0];
  if (process.platform === "win32" && exe !== undefined) {
    const ext = path.extname(exe).toLowerCase();
    if (ext === ".cmd" || ext === ".bat") {
      const comspec = env["COMSPEC"] ?? "cmd.exe";
      return {
        args: [comspec, "/d", "/s", "/c", command.map(quoteCmdArg).join(" ")],
        windowsVerbatimArguments: true,
      };
    }
  }
  return { args: command, windowsVerbatimArguments: false };
}

export type CodexAppServerRequest = (
  method: string,
  params: Record<string, unknown>,
) => Promise<unknown>;

export function withCodexAppServerSessionEffect<T>(options: {
  readonly cli: ReadonlyArray<string>;
  readonly codexHome: string;
  readonly timeoutMs: number;
  readonly timeoutMessage: string;
  readonly formatError?: ((error: unknown) => string) | undefined;
  readonly capabilities?: Record<string, unknown> | undefined;
  readonly run: (request: CodexAppServerRequest) => Promise<T>;
}): Effect.Effect<T, UnreadError> {
  const format = options.formatError ?? errorMessage;
  return Effect.acquireUseRelease(
    Effect.try({
      try: () => {
        const env = nativeCliEnvironment();
        env["CODEX_HOME"] = options.codexHome;
        const spawn = buildAppServerSpawn(options.cli, env);
        const proc = Bun.spawn(spawn.args, {
          stdin: "pipe",
          stdout: "pipe",
          stderr: "pipe",
          env,
          ...(spawn.windowsVerbatimArguments
            ? { windowsVerbatimArguments: true }
            : {}),
        });
        const stderrPromise = new Response(proc.stderr).text().catch(() => "");
        const reader = proc.stdout.getReader();
        return { proc, stderrPromise, reader };
      },
      catch: (error) => new UnreadError({ message: format(error) }),
    }),
    ({ proc, stderrPromise, reader }) =>
      Effect.tryPromise({
        try: async (signal) => {
          if (signal.aborted) {
            throw new Error("App server session aborted before start");
          }
          const onAbort = () => {
            void reader.cancel().catch(() => undefined);
            try {
              proc.kill();
            } catch {
              // ignore
            }
          };
          signal.addEventListener("abort", onAbort, { once: true });

          const decoder = new TextDecoder("utf-8");
          let buffer = "";

          const readStderrDetail = async (): Promise<string | undefined> => {
            if (signal.aborted) {
              return undefined;
            }
            const stderrText = await Promise.race([
              stderrPromise,
              Bun.sleep(500).then(() => ""),
            ]);
            const detail = stderrText
              .split(/\r?\n/u)
              .map((item) => item.trim())
              .filter((item) => item.length > 0)
              .at(-1);
            return detail !== undefined && detail.length > 0
              ? detail
              : undefined;
          };

          const nextLine = async (): Promise<string | null> => {
            while (true) {
              if (signal.aborted) {
                return null;
              }
              const nl = buffer.indexOf("\n");
              if (nl !== -1) {
                const line = buffer.slice(0, nl).replace(/\r$/u, "");
                buffer = buffer.slice(nl + 1);
                return line;
              }
              const chunk = await reader.read();
              if (chunk.done) {
                if (buffer.length > 0) {
                  const rest = buffer.replace(/\r$/u, "");
                  buffer = "";
                  return rest;
                }
                return null;
              }
              buffer += decoder.decode(chunk.value, { stream: true });
            }
          };

          const send = async (
            message: Record<string, unknown>,
            method: string,
          ) => {
            try {
              await proc.stdin.write(`${JSON.stringify(message)}\n`);
              await proc.stdin.flush();
            } catch (error) {
              if (signal.aborted) {
                throw error;
              }
              const detail = await readStderrDetail();
              throw new Error(
                detail !== undefined
                  ? `App server ended while sending ${method}: ${detail}`
                  : `App server ended while sending ${method}: ${errorMessage(error)}`,
              );
            }
          };

          let nextId = 0;
          const request: CodexAppServerRequest = async (method, params) => {
            if (signal.aborted) {
              throw new Error(`App server aborted before ${method}`);
            }
            nextId += 1;
            const id = nextId;
            await send({ jsonrpc: "2.0", id, method, params }, method);
            while (true) {
              const line = await nextLine();
              if (line === null) {
                if (signal.aborted) {
                  throw new Error(
                    `App server aborted while waiting for ${method}`,
                  );
                }
                const detail = await readStderrDetail();
                throw new Error(
                  detail !== undefined
                    ? `App server ended before replying to ${method}: ${detail}`
                    : `App server ended before replying to ${method}`,
                );
              }
              if (line.trim() === "") {
                continue;
              }
              let msg: unknown;
              try {
                msg = decodeJson(line);
              } catch {
                continue;
              }
              if (!isPlainRecord(msg)) {
                throw new Error("App server returned a non-object message");
              }
              if (msg["id"] !== id) {
                continue;
              }
              if (
                "error" in msg &&
                msg["error"] !== undefined &&
                msg["error"] !== null
              ) {
                throw jsonRpcResponseError(method, msg["error"]);
              }
              return msg["result"];
            }
          };

          try {
            const initParams: Record<string, unknown> = {
              clientInfo: { name: "dotfiles_observer", version: "1.0.0" },
            };
            if (options.capabilities !== undefined) {
              initParams["capabilities"] = options.capabilities;
            }
            await request("initialize", initParams);
            await send(
              { jsonrpc: "2.0", method: "initialized", params: {} },
              "initialized",
            );
            return await options.run(request);
          } finally {
            signal.removeEventListener("abort", onAbort);
          }
        },
        catch: (error) => new UnreadError({ message: format(error) }),
      }).pipe(
        Effect.timeoutOrElse({
          duration: options.timeoutMs,
          orElse: () =>
            Effect.fail(new UnreadError({ message: options.timeoutMessage })),
        }),
      ),
    ({ proc, reader }) =>
      Effect.promise(async () => {
        try {
          await proc.stdin.end();
        } catch {
          // ignore
        }
        try {
          await reader.cancel();
        } catch {
          // ignore
        }
        try {
          proc.kill();
        } catch {
          // ignore
        }
        const exitedAfterTerm = await Promise.race([
          proc.exited.then(() => true).catch(() => true),
          Bun.sleep(2000).then(() => false),
        ]);
        if (!exitedAfterTerm) {
          try {
            proc.kill("SIGKILL");
          } catch {
            // ignore
          }
          await Promise.race([
            proc.exited.catch(() => undefined),
            Bun.sleep(2000),
          ]);
        }
      }),
  );
}

export function readApprovedHooksRpcEffect(
  cli: ReadonlyArray<string>,
  home: string,
  codexHome: string,
): Effect.Effect<ReadonlySet<string>, UnreadError> {
  return withCodexAppServerSessionEffect({
    cli,
    codexHome,
    timeoutMs: HOOKS_LIST_TIMEOUT_MS,
    timeoutMessage: "Native hooks/list timed out",
    formatError: (error) =>
      `Native hook state is unreadable: ${errorMessage(error)}`,
    capabilities: { experimentalApi: true },
    run: async (request) => {
      const response = await request("hooks/list", { cwds: [home] });
      if (!isPlainRecord(response) || !Array.isArray(response["data"])) {
        throw new Error("hooks/list returned invalid data");
      }
      const entries: ReadonlyArray<unknown> = response["data"];
      const first = entries[0];
      if (
        entries.length !== 1 ||
        !isPlainRecord(first) ||
        typeof first["cwd"] !== "string" ||
        path.resolve(first["cwd"]) !== path.resolve(home)
      ) {
        throw new Error("hooks/list did not return the requested home");
      }
      if (
        !Array.isArray(first["errors"]) ||
        !Array.isArray(first["warnings"])
      ) {
        throw new Error("hooks/list returned invalid hook loading diagnostics");
      }
      if (first["errors"].length > 0 || first["warnings"].length > 0) {
        throw new Error("hooks/list reported hook loading errors or warnings");
      }
      if (!Array.isArray(first["hooks"])) {
        throw new Error("hooks/list returned an invalid hook list");
      }
      const approved = new Set<string>();
      const seenKeys = new Set<string>();
      for (const hook of first["hooks"]) {
        if (!isPlainRecord(hook)) {
          throw new Error("hooks/list returned a non-object hook");
        }
        const key = hook["key"];
        if (typeof key !== "string" || key.length === 0 || seenKeys.has(key)) {
          throw new Error(
            "hooks/list returned an invalid or duplicate hook key",
          );
        }
        seenKeys.add(key);
        if (
          typeof hook["enabled"] !== "boolean" ||
          typeof hook["trustStatus"] !== "string" ||
          !VALID_TRUST_STATUSES.has(hook["trustStatus"])
        ) {
          throw new Error("hooks/list returned an invalid hook state");
        }
        if (hook["source"] !== "plugin") {
          continue;
        }
        const plugin = hook["pluginId"];
        if (
          typeof plugin !== "string" ||
          plugin.length === 0 ||
          !key.startsWith(`${plugin}:`)
        ) {
          throw new Error(
            "hooks/list returned an invalid plugin hook identity",
          );
        }
        if (hook["enabled"] && hook["trustStatus"] === "trusted") {
          approved.add(key);
        }
      }
      return approved;
    },
  });
}

// The plugin hook keys Codex reports enabled and trusted for the Codex home codexHome, asked from home.
export const readApprovedHooks = (
  cli: ReadonlyArray<string>,
  home: string,
  codexHome: string,
): Effect.Effect<ReadonlySet<string>, UnreadError> =>
  readApprovedHooksRpcEffect(cli, home, codexHome);

function isRemoteDisabledOrUnauthError(error: unknown): boolean {
  if (!(error instanceof JsonRpcResponseError)) {
    return false;
  }
  return /remote plugins are not enabled|chatgpt authentication required/iu.test(
    error.message,
  );
}

function isRemoteNotFoundError(error: unknown): boolean {
  if (!(error instanceof JsonRpcResponseError)) {
    return false;
  }
  // Reject JSON-RPC protocol errors (e.g. -32601 Method not found, -32603 Internal error)
  // and generic "not found" errors unrelated to a missing remote plugin.
  if (error.code !== -32600) {
    return false;
  }
  return /\bstatus\s+404\b|\b404\s+not\s+found\b|plugin\s+not\s+found|was\s+not\s+found\s+in\s+remote\s+marketplace/iu.test(
    error.message,
  );
}

function findRemoteMarketplaceLoadError(rawErrors: unknown): string | null {
  if (!Array.isArray(rawErrors)) {
    return null;
  }
  for (const entry of rawErrors) {
    if (typeof entry === "string" && entry.includes(ACCOUNT_CATALOG)) {
      return entry;
    }
    if (!isPlainRecord(entry)) {
      continue;
    }
    const name =
      getStringProp(entry, "name") ??
      getStringProp(entry, "marketplaceName") ??
      getStringProp(entry, "marketplacePath") ??
      "";
    const message = getStringProp(entry, "message") ?? "";
    if (
      name === ACCOUNT_CATALOG ||
      name.includes(ACCOUNT_CATALOG) ||
      message.includes(ACCOUNT_CATALOG) ||
      JSON.stringify(entry).includes(ACCOUNT_CATALOG)
    ) {
      return message || JSON.stringify(entry);
    }
  }
  return null;
}

/** The catalog lists a plugin that `codex plugin add` then refuses, such as one outside a Free ChatGPT plan. */
function refusesInstall(plugin: Record<string, unknown>): boolean {
  const summary = plugin["summary"];
  return (
    isPlainRecord(summary) &&
    (summary["availability"] === "DISABLED_BY_ADMIN" ||
      summary["installPolicy"] === "NOT_AVAILABLE")
  );
}

type PluginReadOutcome =
  | { readonly kind: "found" }
  | { readonly kind: "not-offered" }
  | { readonly kind: "disabled"; readonly error: unknown }
  | { readonly kind: "error"; readonly error: unknown };

async function probeRemotePlugin(
  rpcRequest: CodexAppServerRequest,
  pluginName: string,
): Promise<PluginReadOutcome> {
  try {
    const response = await rpcRequest("plugin/read", {
      remoteMarketplaceName: ACCOUNT_CATALOG,
      pluginName,
    });
    if (!isPlainRecord(response) || !isPlainRecord(response["plugin"])) {
      return {
        kind: "error",
        error: new TypeError("plugin/read returned invalid plugin shape"),
      };
    }
    return {
      kind: refusesInstall(response["plugin"]) ? "not-offered" : "found",
    };
  } catch (error) {
    if (isRemoteDisabledOrUnauthError(error)) {
      return { kind: "disabled", error };
    }
    if (isRemoteNotFoundError(error)) {
      return { kind: "not-offered" };
    }
    return { kind: "error", error };
  }
}

export type RemoteCatalogObservation =
  | {
      readonly status: "active";
      readonly plugins: ReadonlyArray<CodexPluginRecord>;
      readonly offered: ReadonlySet<string>;
      readonly offerErrors: ReadonlyArray<{
        readonly pluginId: string;
        readonly error: unknown;
      }>;
    }
  | { readonly status: "inactive" }
  | {
      readonly status: "failed";
      readonly source: string;
      readonly error: unknown;
    };

export function readRemoteCatalogRpcEffect(options: {
  readonly cli: ReadonlyArray<string>;
  readonly codexHome: string;
  readonly timeoutMs: number;
  readonly wantedRemotePlugins: ReadonlySet<string>;
  readonly remoteCatalogPlugins: ReadonlySet<string>;
  readonly configuredRemotePlugins: ReadonlySet<string>;
  readonly everything: boolean;
}): Effect.Effect<RemoteCatalogObservation, UnreadError> {
  return withCodexAppServerSessionEffect({
    cli: options.cli,
    codexHome: options.codexHome,
    timeoutMs: options.timeoutMs,
    timeoutMessage: `codex app-server remote plugin RPC timed out after ${String(options.timeoutMs)}ms`,
    run: async (rpcRequest) => {
      const response = await rpcRequest("plugin/installed", {});
      if (
        !isPlainRecord(response) ||
        !Array.isArray(response["marketplaces"])
      ) {
        return {
          status: "failed",
          source: "codex app-server plugin/installed",
          error: new TypeError("plugin/installed returned invalid shape"),
        };
      }
      const loadError = findRemoteMarketplaceLoadError(
        response["marketplaceLoadErrors"],
      );
      if (loadError !== null) {
        return {
          status: "failed",
          source: "codex app-server plugin/installed",
          error: new UnreadError({ message: loadError }),
        };
      }

      const marketplaces: ReadonlyArray<unknown> = response["marketplaces"];
      const remoteMp = marketplaces.find(
        (mp): mp is Record<string, unknown> =>
          isPlainRecord(mp) && mp["name"] === ACCOUNT_CATALOG,
      );

      if (remoteMp !== undefined) {
        if (!Array.isArray(remoteMp["plugins"])) {
          return {
            status: "failed",
            source: "codex app-server plugin/installed",
            error: new TypeError(
              "openai-curated-remote marketplace missing plugins list",
            ),
          };
        }
        const plugins: Array<CodexPluginRecord> = [];
        for (const rawPlugin of remoteMp["plugins"]) {
          const parsed = parseRemotePlugin(rawPlugin);
          if (parsed !== null) {
            plugins.push(parsed);
          }
        }
        const installedIds = new Set(plugins.map((p) => p.pluginId));
        const offered = new Set<string>();
        const offerErrors: Array<{
          readonly pluginId: string;
          readonly error: unknown;
        }> = [];
        for (const wantedId of options.wantedRemotePlugins) {
          if (installedIds.has(wantedId)) {
            continue;
          }
          const pluginName = wantedId.slice(0, -ACCOUNT_CATALOG_SUFFIX.length);
          const outcome = await probeRemotePlugin(rpcRequest, pluginName);
          if (outcome.kind === "found") {
            offered.add(wantedId);
          } else if (outcome.kind === "not-offered") {
            // Unavailable on this account; omit from offered.
          } else {
            offerErrors.push({ pluginId: wantedId, error: outcome.error });
          }
        }
        return { status: "active", plugins, offered, offerErrors };
      }

      const needsProbe =
        options.wantedRemotePlugins.size > 0 ||
        options.remoteCatalogPlugins.size > 0 ||
        options.configuredRemotePlugins.size > 0 ||
        options.everything;
      if (!needsProbe) {
        return { status: "inactive" };
      }

      const probeId =
        options.wantedRemotePlugins.values().next().value ??
        options.remoteCatalogPlugins.values().next().value ??
        options.configuredRemotePlugins.values().next().value ??
        null;
      const probeName =
        probeId !== null
          ? probeId.slice(0, -ACCOUNT_CATALOG_SUFFIX.length)
          : REMOTE_PROBE_SENTINEL;
      const probeOutcome = await probeRemotePlugin(rpcRequest, probeName);
      if (probeOutcome.kind === "disabled") {
        return { status: "inactive" };
      }
      if (probeOutcome.kind === "error") {
        return {
          status: "failed",
          source: "codex app-server plugin/read",
          error: probeOutcome.error,
        };
      }

      const offered = new Set<string>();
      const offerErrors: Array<{
        readonly pluginId: string;
        readonly error: unknown;
      }> = [];
      if (
        probeOutcome.kind === "found" &&
        probeId !== null &&
        options.wantedRemotePlugins.has(probeId)
      ) {
        offered.add(probeId);
      }
      for (const wantedId of options.wantedRemotePlugins) {
        if (wantedId === probeId) {
          continue;
        }
        const pluginName = wantedId.slice(0, -ACCOUNT_CATALOG_SUFFIX.length);
        const outcome = await probeRemotePlugin(rpcRequest, pluginName);
        if (outcome.kind === "found") {
          offered.add(wantedId);
        } else if (outcome.kind === "not-offered") {
          // Unavailable on this account; omit from offered.
        } else {
          offerErrors.push({ pluginId: wantedId, error: outcome.error });
        }
      }
      return { status: "active", plugins: [], offered, offerErrors };
    },
  });
}
