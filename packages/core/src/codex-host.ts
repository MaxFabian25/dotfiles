import * as fs from "node:fs";
import * as path from "node:path";
import { Effect, Schema } from "effect";
import {
  CATALOGS,
  Detail,
  ENGINE_MARKETPLACE,
  FactValue,
  PRIMARY_RUNTIME,
  Pin,
  bytesDigest,
  cloneUrl,
  compareCodeUnits,
  errorMessage,
  factKeyId,
  getStringProp,
  isPlainRecord,
  isRelativeTo,
  nativeCliEnvironment,
  parseCommit,
  readEngineMarketplace,
  upstreamVersion,
} from "./host-state.ts";
import type {
  Commit,
  DeviceRoots,
  Fact,
  FactKey,
  FactSet,
  ObserveRequest,
  SkillMode,
  Surface,
} from "./host-state.ts";
import {
  EntrySource,
  HOST_TOGGLES,
  Install,
  RULES_ENTRY,
  installVia,
  isInstallManaged,
  pluginId,
} from "./description.ts";
import type { Setup } from "./description.ts";
import {
  Observer,
  UnreadError,
  inspectCheckout,
  observeLoose,
  observeTrees,
  readUtf8Strict,
  runCliOutput,
  skillPaths,
} from "./host-observation.ts";
import type { TreeHashOptions } from "./host-observation.ts";

const HOST = "codex" as const;
const CODEX_CATALOGS = CATALOGS.codex;
const ENGINE_MP = ENGINE_MARKETPLACE.codex;
const FETCHED_RECORD = ".codex-marketplace-install.json";
const PLUGIN_LISTING_TIMEOUT_MS = 300_000;
const HOOKS_LIST_TIMEOUT_MS = 120_000;
const REMOTE_PLUGIN_RPC_TIMEOUT_MS = 60_000;
const ACCOUNT_CATALOG = "openai-curated-remote";
const CURATED_CATALOG = "openai-curated";
const ACCOUNT_CATALOG_SUFFIX = `@${ACCOUNT_CATALOG}`;
const CURATED_CATALOG_SUFFIX = `@${CURATED_CATALOG}`;
const REMOTE_PROBE_SENTINEL = "__dotfiles_remote_probe__";
export const EVERY_SKILL = "*";

function keyOf(surface: Surface, subject: string): FactKey {
  return { host: HOST, surface, subject };
}

function isLooseDir(childPath: string, name: string): boolean {
  if (name.startsWith(".")) {
    return false;
  }
  try {
    return fs.statSync(childPath).isDirectory();
  } catch {
    return false;
  }
}

function listLooseChildren(folder: string): ReadonlyArray<string> {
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
  const parsed: unknown = JSON.parse(readUtf8Strict(hooksFile));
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
    const parsed: unknown = JSON.parse(readUtf8Strict(source));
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

const VALID_TRUST_STATUSES = new Set([
  "trusted",
  "untrusted",
  "modified",
  "managed",
]);

// The plugin hook keys Codex reports enabled and trusted for the Codex home codexHome, asked from home.
export const readApprovedHooks = (
  cli: ReadonlyArray<string>,
  home: string,
  codexHome: string,
): Effect.Effect<ReadonlySet<string>, UnreadError> =>
  readApprovedHooksRpcEffect(cli, home, codexHome);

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

type CodexAppServerRequest = (
  method: string,
  params: Record<string, unknown>,
) => Promise<unknown>;

function withCodexAppServerSessionEffect<T>(options: {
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
                msg = JSON.parse(line);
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

function readApprovedHooksRpcEffect(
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

export function projectCodex(setup: Setup): FactSet {
  const facts = new Map<string, Fact>();
  const add = (
    surface: Surface,
    subject: string,
    value: FactValue,
    entry: string | null,
    follows: FactKey | null = null,
  ): FactKey => {
    const key = keyOf(surface, subject);
    facts.set(factKeyId(key), { key, value, entry, follows });
    return key;
  };

  for (const repo of Object.values(setup.repos)) {
    if (repo.codex !== null) {
      add(
        "marketplace",
        repo.codex.name,
        FactValue.GitMarketplace({ url: repo.url, commit: repo.commit }),
        repo.name,
      );
    }
  }

  let catalog: Set<string> | null = null;
  for (const pkg of Object.values(setup.packages)) {
    const placement = pkg.codex;
    if (placement === null) {
      continue;
    }
    const lock = setup.lock[pkg.name];
    const tree = lock?.trees.codex;
    let owner: FactKey | null = null;

    for (const install of placement.installs) {
      const managed = isInstallManaged(install);
      if (Install.$is("EngineInstall")(install)) {
        catalog ??= new Set();
        if (managed) {
          catalog.add(pkg.name);
        }
      }
      const plugin = pluginId(pkg.name, install, HOST);
      const repo =
        pkg.source !== null && EntrySource.$is("RepoSource")(pkg.source)
          ? setup.repos[pkg.source.repo]
          : undefined;
      let pin: Pin;
      if (
        Install.$is("EngineInstall")(install) ||
        (pkg.source !== null &&
          (EntrySource.$is("BuildSource")(pkg.source) ||
            EntrySource.$is("LocalSource")(pkg.source)))
      ) {
        pin =
          managed && tree !== undefined
            ? Pin.Released({ version: tree.version })
            : Pin.Unpinned();
      } else if (repo !== undefined) {
        pin = Pin.Pinned({ commit: repo.commit });
      } else if (
        installVia(install, HOST) === PRIMARY_RUNTIME &&
        setup.runtime !== null &&
        install.enabled
      ) {
        pin = Pin.Released({ version: setup.runtime.version });
      } else {
        pin = Pin.Unpinned();
      }

      const keptCurrent = managed && !install.enabled;
      const key = add(
        "plugin",
        plugin,
        FactValue.PluginValue({
          enabled: install.enabled,
          pin,
          fileOn: false,
          keptCurrent,
        }),
        pkg.name,
      );
      owner ??= key;
      if (!managed) {
        continue;
      }
      owner = key;
      if (tree !== undefined) {
        add(
          "tree",
          plugin,
          FactValue.TreeValue({ digest: tree.digest }),
          pkg.name,
          key,
        );
      }
      if (!install.enabled || lock === undefined) {
        continue;
      }
      if (placement.hooks === "trusted" && lock.hooks > 0) {
        add(
          "hook",
          plugin,
          FactValue.Approved({ hooks: lock.hooks }),
          pkg.name,
          key,
        );
      }
      for (const [role, digest] of Object.entries(lock.roles)) {
        add("agent", role, FactValue.FileValue({ digest }), pkg.name, key);
      }
    }

    const managedPolicies = placement.installs.some(isInstallManaged);
    for (const [skill, mode] of Object.entries(pkg.modes)) {
      if (!managedPolicies && mode !== "off") {
        continue;
      }
      add(
        "skill",
        `${pkg.name}:${skill}`,
        FactValue.SkillMode({ mode }),
        pkg.name,
        owner,
      );
    }

    if (!placement.installs.some((install) => install.enabled)) {
      const account = placement.installs.find(
        (install) => installVia(install, HOST) === ACCOUNT_CATALOG,
      );
      if (account !== undefined) {
        add(
          "skill",
          `${pkg.name}:${EVERY_SKILL}`,
          FactValue.SkillMode({ mode: "off" }),
          pkg.name,
          keyOf("plugin", pluginId(pkg.name, account, HOST)),
        );
      }
    }
  }

  if (catalog !== null) {
    add(
      "marketplace",
      ENGINE_MP,
      FactValue.EngineMarketplace({ plugins: catalog }),
      null,
    );
  }

  for (const skill of Object.values(setup.loose)) {
    const lock = setup.lock[skill.name];
    const pairs: ReadonlyArray<readonly ["codex" | "agents", string]> = [
      ["codex", "{codex_home}"],
      ["agents", "{agents_home}"],
    ];
    for (const [root, token] of pairs) {
      const placedOn = skill.place[root];
      if (placedOn === undefined) {
        continue;
      }
      const subject = `${token}/skills/${skill.name}`;
      let key: FactKey | null = null;
      const lockedDigest = lock?.placements[root];
      if (lockedDigest !== undefined) {
        key = add(
          "loose_skill",
          subject,
          FactValue.FileValue({ digest: lockedDigest }),
          skill.name,
        );
      }
      if (!placedOn) {
        add(
          "skill",
          `${subject}/SKILL.md`,
          FactValue.SkillMode({ mode: "off" }),
          skill.name,
          key,
        );
      } else if (skill.codexEnableRow) {
        add(
          "skill",
          `${subject}/SKILL.md`,
          FactValue.SkillMode({ mode: "on" }),
          skill.name,
          key,
        );
      }
    }
  }

  const hostToggles = setup.hostSkills.codex ?? {};
  for (const [subject, mode] of Object.entries(hostToggles)) {
    add("skill", subject, FactValue.SkillMode({ mode }), HOST_TOGGLES.codex);
  }
  if (setup.rules !== null) {
    add(
      "rules",
      "AGENTS.md",
      FactValue.FileValue({ digest: setup.rules.digest }),
      RULES_ENTRY,
    );
  }
  return facts;
}

interface CodexPluginRecord {
  readonly pluginId: string;
  readonly name: string;
  readonly marketplaceName: string;
  readonly version: string;
  readonly enabled: boolean;
  readonly source: Record<string, unknown>;
}

function parseCodexPlugin(raw: unknown): CodexPluginRecord {
  if (!isPlainRecord(raw)) {
    throw new TypeError("plugin entry is not an object");
  }
  const id = raw["pluginId"];
  const name = raw["name"];
  const marketplaceName = raw["marketplaceName"];
  const version = raw["version"];
  const enabled = raw["enabled"];
  if (
    typeof id !== "string" ||
    typeof name !== "string" ||
    typeof marketplaceName !== "string" ||
    typeof version !== "string" ||
    typeof enabled !== "boolean"
  ) {
    throw new TypeError("plugin entry is missing required fields");
  }
  return {
    pluginId: id,
    name,
    marketplaceName,
    version,
    enabled,
    source: isPlainRecord(raw["source"]) ? raw["source"] : {},
  };
}

function cachePathOf(roots: DeviceRoots, plugin: CodexPluginRecord): string {
  return path.join(
    roots.codexHome,
    "plugins",
    "cache",
    plugin.marketplaceName,
    plugin.name,
    plugin.version,
  );
}

function readCodexExplicitSkills(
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
    if (error instanceof UnreadError) {
      throw error;
    }
    throw new UnreadError({
      message: `skills unreadable in ${roots.tokens(rootDir)}: ${errorMessage(error)}`,
    });
  }
  return explicit;
}

function readConfigToml(
  configPath: string,
  seen: Observer,
): Record<string, unknown> {
  if (!fs.existsSync(configPath) || !fs.statSync(configPath).isFile()) {
    return {};
  }
  try {
    const parsed: unknown = Bun.TOML.parse(readUtf8Strict(configPath));
    return isPlainRecord(parsed) ? parsed : {};
  } catch (error) {
    seen.unread(configPath, error, ["marketplace", "plugin", "skill", "hook"]);
    return {};
  }
}

function readJsonRecordSafe(filePath: string):
  | { readonly ok: true; readonly data: Record<string, unknown> }
  | {
      readonly ok: false;
      readonly error: unknown;
    } {
  try {
    const parsed: unknown = JSON.parse(readUtf8Strict(filePath));
    return { ok: true, data: isPlainRecord(parsed) ? parsed : {} };
  } catch (error) {
    return { ok: false, error };
  }
}

function checkStagedSourcePath(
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

function readFetchedRevision(recordPath: string):
  | { readonly ok: true; readonly commit: Commit }
  | {
      readonly ok: false;
      readonly error: string;
    } {
  try {
    const raw: unknown = JSON.parse(readUtf8Strict(recordPath));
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

function readPluginHooksSafe(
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

function readSkillNamesSafe(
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

function readExplicitAndImplicitSafe(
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

function listTomlFileNames(dir: string):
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

function readFileBytesIfExists(filePath: string):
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

function parseRemotePlugin(raw: unknown): CodexPluginRecord | null {
  if (!isPlainRecord(raw)) {
    throw new TypeError("remote plugin entry is not an object");
  }
  if (raw["installed"] === false) {
    return null;
  }
  const id = raw["id"];
  const name = raw["name"];
  const enabled = raw["enabled"];
  const localVersion = getStringProp(raw, "localVersion");
  const version =
    localVersion !== undefined && localVersion.length > 0
      ? localVersion
      : getStringProp(raw, "version");
  if (
    typeof id !== "string" ||
    id.length === 0 ||
    typeof name !== "string" ||
    name.length === 0 ||
    typeof version !== "string" ||
    typeof enabled !== "boolean"
  ) {
    throw new TypeError("remote plugin entry is missing required fields");
  }
  const remotePluginId = getStringProp(raw, "remotePluginId");
  return {
    pluginId: id,
    name,
    marketplaceName: ACCOUNT_CATALOG,
    version,
    enabled,
    source:
      remotePluginId !== undefined
        ? { source: "remote", remotePluginId }
        : { source: "remote" },
  };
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

type PluginReadOutcome =
  | { readonly kind: "found" }
  | { readonly kind: "not-found" }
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
    return { kind: "found" };
  } catch (error) {
    if (isRemoteDisabledOrUnauthError(error)) {
      return { kind: "disabled", error };
    }
    if (isRemoteNotFoundError(error)) {
      return { kind: "not-found" };
    }
    return { kind: "error", error };
  }
}

type RemoteCatalogObservation =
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

function readRemoteCatalogRpcEffect(options: {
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
          } else if (outcome.kind === "not-found") {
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
        } else if (outcome.kind === "not-found") {
          // Unavailable on this account; omit from offered.
        } else {
          offerErrors.push({ pluginId: wantedId, error: outcome.error });
        }
      }
      return { status: "active", plugins: [], offered, offerErrors };
    },
  });
}

export interface ObserveCodexOptions {
  readonly remoteRpcTimeoutMs?: number | undefined;
}

export const observeCodex = Effect.fn("observeCodex")(function* (
  roots: DeviceRoots,
  cli: ReadonlyArray<string>,
  request: ObserveRequest,
  treeOptions?: TreeHashOptions,
  options?: ObserveCodexOptions,
) {
  const seen = new Observer(HOST, roots);
  const homeEnv: Record<string, string | undefined> = {
    ...process.env,
    CODEX_HOME: roots.codexHome,
  };

  const version = yield* runCliOutput([...cli, "--version"], {
    env: homeEnv,
  }).pipe(
    Effect.map((out) => out.trim()),
    Effect.orElseSucceed(() => "unknown"),
  );

  const configPath = path.join(roots.codexHome, "config.toml");
  const config = readConfigToml(configPath, seen);

  const configPlugins = isPlainRecord(config["plugins"])
    ? config["plugins"]
    : {};
  const configMarketplaces = isPlainRecord(config["marketplaces"])
    ? config["marketplaces"]
    : {};
  const configFeatures = isPlainRecord(config["features"])
    ? config["features"]
    : {};
  const remotePluginDisabled = configFeatures["remote_plugin"] === false;

  let rawInventory: ReadonlyArray<CodexPluginRecord> | null = null;
  let availableIds: Array<string> = [];
  yield* runCliOutput(
    [
      ...cli,
      "--disable",
      "remote_plugin",
      "plugin",
      "list",
      "--available",
      "--json",
    ],
    {
      timeoutMs: PLUGIN_LISTING_TIMEOUT_MS,
      env: homeEnv,
    },
  ).pipe(
    Effect.tap((stdout) =>
      Effect.try({
        try: () => {
          const parsed: unknown = JSON.parse(stdout);
          if (
            !isPlainRecord(parsed) ||
            !Array.isArray(parsed["installed"]) ||
            !Array.isArray(parsed["available"])
          ) {
            throw new TypeError("unexpected plugin list shape");
          }
          rawInventory = parsed["installed"].map(parseCodexPlugin);
          availableIds = parsed["available"].map((item) => {
            if (!isPlainRecord(item) || typeof item["pluginId"] !== "string") {
              throw new TypeError("available entry missing pluginId");
            }
            return item["pluginId"];
          });
        },
        catch: (error) => new UnreadError({ message: errorMessage(error) }),
      }),
    ),
    Effect.catch((error) =>
      Effect.sync(() => {
        seen.unread(
          "codex --disable remote_plugin plugin list --available --json",
          error,
          ["plugin", "tree", "hook", "skill"],
        );
        rawInventory = null;
        availableIds = [];
      }),
    ),
  );

  const listed = rawInventory !== null;
  let inventory: ReadonlyArray<CodexPluginRecord> = rawInventory ?? [];
  let remoteListed = true;

  const remoteCatalogPlugins =
    request.remoteCatalogPlugins ?? new Set<string>();
  const wantedRemotePlugins = request.wantedRemotePlugins ?? new Set<string>();
  const curatedCatalogPlugins =
    request.curatedCatalogPlugins ?? new Set<string>();
  const configuredRemotePlugins = new Set<string>(
    Object.keys(configPlugins).filter((id) =>
      id.endsWith(ACCOUNT_CATALOG_SUFFIX),
    ),
  );
  const configuredCuratedPlugins = new Set<string>(
    Object.keys(configPlugins).filter((id) =>
      id.endsWith(CURATED_CATALOG_SUFFIX),
    ),
  );
  const knownRemoteAndCuratedPlugins = new Set<string>([
    ...remoteCatalogPlugins,
    ...wantedRemotePlugins,
    ...configuredRemotePlugins,
    ...curatedCatalogPlugins,
    ...configuredCuratedPlugins,
  ]);
  const remoteAndCuratedPluginNames = new Set<string>();
  for (const id of knownRemoteAndCuratedPlugins) {
    if (id.endsWith(ACCOUNT_CATALOG_SUFFIX)) {
      remoteAndCuratedPluginNames.add(
        id.slice(0, -ACCOUNT_CATALOG_SUFFIX.length),
      );
    } else if (id.endsWith(CURATED_CATALOG_SUFFIX)) {
      remoteAndCuratedPluginNames.add(
        id.slice(0, -CURATED_CATALOG_SUFFIX.length),
      );
    }
  }
  const remoteFailureSubjectsSet = new Set<string>(
    knownRemoteAndCuratedPlugins,
  );
  for (const subject of [...request.skills, ...request.disables]) {
    const colonIdx = subject.indexOf(":");
    if (
      colonIdx !== -1 &&
      remoteAndCuratedPluginNames.has(subject.slice(0, colonIdx))
    ) {
      remoteFailureSubjectsSet.add(subject);
    }
  }
  const remoteFailureSubjects = [...remoteFailureSubjectsSet];

  if (listed && !remotePluginDisabled) {
    const rpcTimeoutMs =
      options?.remoteRpcTimeoutMs ?? REMOTE_PLUGIN_RPC_TIMEOUT_MS;
    const remoteResult: RemoteCatalogObservation =
      yield* readRemoteCatalogRpcEffect({
        cli,
        codexHome: roots.codexHome,
        timeoutMs: rpcTimeoutMs,
        wantedRemotePlugins,
        remoteCatalogPlugins,
        configuredRemotePlugins,
        everything: request.everything,
      }).pipe(
        Effect.catch((error) =>
          Effect.succeed<RemoteCatalogObservation>({
            status: "failed",
            source: "codex app-server plugin/installed",
            error,
          }),
        ),
      );

    if (remoteResult.status === "active") {
      const mergedIds = new Set(remoteResult.plugins.map((p) => p.pluginId));
      inventory = [
        ...inventory.filter(
          (p) =>
            p.marketplaceName !== CURATED_CATALOG && !mergedIds.has(p.pluginId),
        ),
        ...remoteResult.plugins,
      ];
      availableIds = [
        ...availableIds.filter((id) => !id.endsWith(CURATED_CATALOG_SUFFIX)),
        ...remoteResult.offered,
      ];
      for (const offerError of remoteResult.offerErrors) {
        seen.unread(
          "codex app-server plugin/read",
          offerError.error,
          ["plugin", "skill"],
          [offerError.pluginId],
        );
      }
      remoteListed = true;
    } else if (remoteResult.status === "inactive") {
      remoteListed = true;
    } else {
      remoteListed = false;
      // Strip synthetic openai-curated entries surfaced by `--disable remote_plugin`
      // because we do not know whether openai-curated-remote is active on this device.
      inventory = inventory.filter(
        (p) => p.marketplaceName !== CURATED_CATALOG,
      );
      availableIds = availableIds.filter(
        (id) => !id.endsWith(CURATED_CATALOG_SUFFIX),
      );
      seen.unread(
        remoteResult.source,
        remoteResult.error,
        ["plugin", "skill"],
        remoteFailureSubjects,
      );
    }
  }

  const listingSkills = inventory.filter((p) => p.enabled);
  inventory = inventory.map((plugin) => {
    const cfg = configPlugins[plugin.pluginId];
    if (
      plugin.source["source"] === "remote" &&
      isPlainRecord(cfg) &&
      cfg["enabled"] === false
    ) {
      return { ...plugin, enabled: false };
    }
    return plugin;
  });

  const installed = new Map<string, CodexPluginRecord>();
  const named = new Map<string, Array<CodexPluginRecord>>();
  for (const plugin of inventory) {
    installed.set(plugin.pluginId, plugin);
    const list = named.get(plugin.name) ?? [];
    list.push(plugin);
    named.set(plugin.name, list);
  }
  const offered = new Set<string>([...installed.keys(), ...availableIds]);

  const checkouts = new Set<string>();
  for (const [name, rawTable] of Object.entries(configMarketplaces)) {
    if (CODEX_CATALOGS.has(name) || !isPlainRecord(rawTable)) {
      continue;
    }
    const source = getStringProp(rawTable, "source") ?? "";
    const sourceType = getStringProp(rawTable, "source_type") ?? "";
    if (sourceType === "git") {
      seen.add(
        "marketplace",
        name,
        FactValue.GitMarketplace({
          url: cloneUrl(source),
          commit: parseCommit(rawTable["ref"]) ?? null,
        }),
      );
      continue;
    }
    if (sourceType === "local") {
      checkouts.add(name);
      const checkoutResult = yield* inspectCheckout(source).pipe(
        Effect.match({
          onSuccess: (info) => ({ ok: true as const, info }),
          onFailure: (error) => ({ ok: false as const, error }),
        }),
      );
      if (!checkoutResult.ok) {
        seen.unread(source, checkoutResult.error, ["marketplace"], [name]);
        continue;
      }
      if (checkoutResult.info !== null) {
        seen.add(
          "marketplace",
          name,
          FactValue.CheckoutMarketplace({
            url: checkoutResult.info.url,
            commit: checkoutResult.info.head,
          }),
        );
        if (!checkoutResult.info.clean) {
          seen.note(
            "device-local",
            name,
            `the checkout at ${roots.tokens(source)} has uncommitted changes`,
          );
        }
        continue;
      }
    }
    seen.note(
      "unmodeled",
      `marketplaces.${name}`,
      `${sourceType} source ${roots.tokens(source)}`,
    );
  }

  const personalPath = path.join(
    roots.agentsHome,
    "plugins",
    "marketplace.json",
  );
  let catalog: Record<string, unknown> = {};
  if (fs.existsSync(personalPath) && fs.statSync(personalPath).isFile()) {
    const readRes = readJsonRecordSafe(personalPath);
    if (!readRes.ok) {
      seen.unread(personalPath, readRes.error, ["marketplace"], [ENGINE_MP]);
    } else {
      catalog = readRes.data;
    }
    const catalogued =
      catalog["name"] === ENGINE_MP
        ? readEngineMarketplace(catalog)
        : undefined;
    if (catalog["name"] === ENGINE_MP && catalogued === undefined) {
      seen.unread(
        personalPath,
        "a catalog entry is not a table with a name of its own",
        ["marketplace"],
        [ENGINE_MP],
      );
      catalog = {};
    }
    if (catalogued !== undefined) {
      seen.add("marketplace", ENGINE_MP, catalogued);
      const rawPlugins = Array.isArray(catalog["plugins"])
        ? catalog["plugins"]
        : [];
      const orphans: Array<string> = [];
      for (const entry of rawPlugins) {
        if (
          listed &&
          isPlainRecord(entry) &&
          typeof entry["name"] === "string" &&
          !installed.has(`${entry["name"]}@${ENGINE_MP}`)
        ) {
          orphans.push(entry["name"]);
        }
      }
      if (orphans.length > 0) {
        seen.note(
          "residue",
          ENGINE_MP,
          `${String(orphans.length)} marketplace entries without an install: ${orphans.join(", ")}`,
        );
      }
    }
  }

  const localSources = new Map<string, Record<string, unknown>>();
  const catalogNames = new Map<string, number>();
  const catalogPlugins = Array.isArray(catalog["plugins"])
    ? catalog["plugins"]
    : [];
  for (const entry of catalogPlugins) {
    if (isPlainRecord(entry) && typeof entry["name"] === "string") {
      catalogNames.set(
        entry["name"],
        (catalogNames.get(entry["name"]) ?? 0) + 1,
      );
      if (catalog["name"] === ENGINE_MP && isPlainRecord(entry["source"])) {
        localSources.set(entry["name"], entry["source"]);
      }
    }
  }

  const releases = new Map<string, string | UnreadError>();
  const localReleases = new Set<string>();
  const protectedDir = path.join(roots.agentsHome, "plugins", "sources");

  for (const plugin of inventory) {
    if (plugin.source["source"] !== "local") {
      continue;
    }
    const identity = plugin.pluginId;
    const srcKeys = Object.keys(plugin.source);
    const srcPath = plugin.source["path"];
    if (
      srcKeys.length !== 2 ||
      typeof srcPath !== "string" ||
      !path.isAbsolute(srcPath)
    ) {
      if (plugin.marketplaceName === ENGINE_MP) {
        releases.set(
          identity,
          new UnreadError({
            message:
              "Codex reports malformed or contradictory local source metadata",
          }),
        );
      }
      continue;
    }
    const registered = localSources.get(plugin.name);
    const engineMpCfg = configMarketplaces[ENGINE_MP];
    const engineMpGit =
      isPlainRecord(engineMpCfg) && engineMpCfg["source_type"] === "git";
    const exact =
      plugin.marketplaceName === ENGINE_MP &&
      catalogNames.get(plugin.name) === 1 &&
      !engineMpGit &&
      registered !== undefined &&
      Object.keys(registered).length === 2 &&
      registered["source"] === "local" &&
      typeof registered["path"] === "string" &&
      registered["path"].length > 0 &&
      path.resolve(srcPath) ===
        path.resolve(path.dirname(roots.agentsHome), registered["path"]);

    const stagedRes = checkStagedSourcePath(srcPath, protectedDir);
    if (!stagedRes.ok) {
      releases.set(
        identity,
        new UnreadError({
          message: `The local source path is unreadable: ${errorMessage(stagedRes.error)}`,
        }),
      );
      continue;
    }

    if (stagedRes.staged) {
      releases.set(
        identity,
        new UnreadError({
          message:
            "The staged engine source does not match its registered package and content address",
        }),
      );
      const expectedParent = path.join(protectedDir, plugin.name);
      const base = path.basename(srcPath);
      if (
        exact &&
        path.resolve(path.dirname(srcPath)) === path.resolve(expectedParent) &&
        /^[0-9a-f]{64}$/u.test(base)
      ) {
        const digestResult = yield* roots.treeDigest(srcPath, treeOptions).pipe(
          Effect.match({
            onSuccess: (digest) => ({ ok: true as const, digest }),
            onFailure: (error) => ({ ok: false as const, error }),
          }),
        );
        if (!digestResult.ok) {
          releases.set(
            identity,
            new UnreadError({
              message: `The staged engine source is unreadable: ${digestResult.error.message}`,
            }),
          );
        } else if (digestResult.digest === `sha256:${base}`) {
          releases.set(identity, srcPath);
        }
      }
    } else if (
      isRelativeTo(srcPath, roots.engine) ||
      fs.existsSync(path.join(srcPath, ".codex-plugin", "upstream.json"))
    ) {
      releases.set(identity, srcPath);
    } else if (exact) {
      localReleases.add(identity);
    }
  }

  const fetched = new Map<string, Commit>();
  const resolvePin = Effect.fn("resolveCodexPin")(function* (
    plugin: CodexPluginRecord,
  ) {
    const mp = plugin.marketplaceName;
    const src = plugin.source;
    if (mp === PRIMARY_RUNTIME) {
      return Pin.Released({ version: plugin.version });
    }
    if (CODEX_CATALOGS.has(mp)) {
      return Pin.Unpinned();
    }
    const release = releases.get(plugin.pluginId);
    if (release instanceof UnreadError) {
      return yield* release;
    }
    if (release !== undefined || localReleases.has(plugin.pluginId)) {
      return Pin.Released({ version: upstreamVersion(plugin.version) });
    }
    const srcKind = src["source"];
    const refCommit = parseCommit(src["ref"]);
    if (
      (srcKind === "git" || srcKind === "git-subdir") &&
      refCommit !== undefined
    ) {
      return Pin.Pinned({ commit: refCommit });
    }
    if (srcKind === "local" && !checkouts.has(mp)) {
      const srcPath = getStringProp(src, "path") ?? "";
      let record: string | null = null;
      if (srcPath !== "") {
        let cursor = path.resolve(srcPath);
        while (true) {
          const candidate = path.join(cursor, FETCHED_RECORD);
          if (
            isRelativeTo(cursor, roots.codexHome) &&
            fs.existsSync(candidate) &&
            fs.statSync(candidate).isFile()
          ) {
            record = candidate;
            break;
          }
          const parent = path.dirname(cursor);
          if (parent === cursor) {
            break;
          }
          cursor = parent;
        }
      }
      if (record === null) {
        const tmpDir = path.join(roots.codexHome, ".tmp", "marketplaces", mp);
        const mpTable = configMarketplaces[mp];
        const inTmp =
          srcPath !== "" &&
          fs.existsSync(srcPath) &&
          fs.existsSync(tmpDir) &&
          isRelativeTo(fs.realpathSync(srcPath), fs.realpathSync(tmpDir));
        const found = inTmp ? yield* inspectCheckout(tmpDir) : null;
        if (
          found !== null &&
          isPlainRecord(mpTable) &&
          mpTable["source_type"] === "git"
        ) {
          const mpSource = getStringProp(mpTable, "source") ?? "";
          if (found.url !== cloneUrl(mpSource)) {
            return yield* new UnreadError({
              message: `The fetched marketplace has a different origin for ${mp}`,
            });
          }
          if (!found.clean) {
            return yield* new UnreadError({
              message: `The fetched marketplace has local changes for ${mp}`,
            });
          }
          return Pin.Pinned({ commit: found.head });
        }
        return yield* new UnreadError({
          message: `Codex keeps no record of the commit it fetched for ${mp}`,
        });
      }
      let rev = fetched.get(record);
      if (rev === undefined) {
        const revRes = readFetchedRevision(record);
        if (!revRes.ok) {
          return yield* new UnreadError({
            message: `${roots.tokens(record)} unreadable: ${revRes.error}`,
          });
        }
        rev = revRes.commit;
        fetched.set(record, rev);
      }
      return Pin.Pinned({ commit: rev });
    }
    return Pin.Released({ version: upstreamVersion(plugin.version) });
  });

  const hooksByPlugin = new Map<string, Set<string>>();
  for (const plugin of inventory) {
    if (!CODEX_CATALOGS.has(plugin.marketplaceName)) {
      const cacheDir = cachePathOf(roots, plugin);
      const hookRes = readPluginHooksSafe(plugin.pluginId, cacheDir);
      if (!hookRes.ok) {
        seen.unread(
          path.join(cacheDir, "hooks", "hooks.json"),
          hookRes.error,
          ["hook"],
          [plugin.pluginId],
        );
      } else {
        hooksByPlugin.set(plugin.pluginId, hookRes.keys);
      }
    }
  }

  for (const plugin of inventory) {
    const cacheDir = cachePathOf(roots, plugin);
    const src = plugin.source;
    const release = releases.get(plugin.pluginId);
    const isGit = src["source"] === "git" || src["source"] === "git-subdir";
    const srcUrl = getStringProp(src, "url") ?? "";
    const detail = Detail.InstallDetail({
      version: plugin.version,
      root: cacheDir,
      release: typeof release === "string" ? release : null,
      url: isGit ? cloneUrl(srcUrl) : null,
      path: isGit ? (getStringProp(src, "path") ?? null) : null,
      hooks: hooksByPlugin.get(plugin.pluginId)?.size ?? 0,
      loaded: null,
    });
    const pinResult = yield* resolvePin(plugin).pipe(
      Effect.match({
        onSuccess: (pin) => ({ ok: true as const, pin }),
        onFailure: (error) => ({ ok: false as const, error }),
      }),
    );
    if (!pinResult.ok) {
      seen.unread(
        getStringProp(src, "path") ?? "",
        pinResult.error,
        ["plugin"],
        [plugin.pluginId],
      );
      continue;
    }
    const cfg = configPlugins[plugin.pluginId];
    const fileOn =
      !plugin.enabled && isPlainRecord(cfg) && cfg["enabled"] === true;
    seen.add(
      "plugin",
      plugin.pluginId,
      FactValue.PluginValue({
        enabled: plugin.enabled,
        pin: pinResult.pin,
        fileOn,
        keptCurrent: false,
      }),
      null,
      detail,
    );
  }

  for (const [configuredId, rawTable] of Object.entries(configPlugins)) {
    if (!isPlainRecord(rawTable)) {
      continue;
    }
    if (isPlainRecord(rawTable["mcp_servers"])) {
      const serverNames = Object.keys(rawTable["mcp_servers"]).sort(
        compareCodeUnits,
      );
      seen.note(
        "unmodeled",
        `plugins."${configuredId}".mcp_servers`,
        serverNames.join(", "),
      );
    }
    if (!("enabled" in rawTable) || !listed) {
      continue;
    }
    if (
      !remoteListed &&
      (configuredId.endsWith(ACCOUNT_CATALOG_SUFFIX) ||
        configuredId.endsWith(CURATED_CATALOG_SUFFIX))
    ) {
      continue;
    }
    const inst = installed.get(configuredId);
    if (inst === undefined) {
      seen.note(
        "residue",
        configuredId,
        "config.toml has an entry for a plugin Codex does not have",
      );
    } else if (inst.enabled !== rawTable["enabled"]) {
      seen.note(
        "residue",
        configuredId,
        `config.toml says ${rawTable["enabled"] === true ? "on" : "off"}, Codex reports ${inst.enabled ? "on" : "off"}`,
      );
    }
  }

  const ownerOf = (name: string): FactKey | null => {
    const list = named.get(name) ?? [];
    const chosen = list.find((p) => p.enabled) ?? list[0];
    return chosen !== undefined ? seen.key("plugin", chosen.pluginId) : null;
  };

  const toggleSkill = (
    subject: string,
    mode: SkillMode,
    follows: FactKey | null = null,
  ) => {
    const existing = seen.facts.get(factKeyId(seen.key("skill", subject)));
    const finalMode: SkillMode =
      existing !== undefined &&
      FactValue.$is("SkillMode")(existing.value) &&
      existing.value.mode === "off"
        ? "off"
        : mode;
    seen.add(
      "skill",
      subject,
      FactValue.SkillMode({ mode: finalMode }),
      follows,
    );
  };

  const looseHomes = new Map<string, Array<string>>();
  for (const folder of [
    path.join(roots.codexHome, "skills"),
    path.join(roots.agentsHome, "skills"),
  ]) {
    for (const child of listLooseChildren(folder)) {
      const name = path.basename(child);
      const list = looseHomes.get(name) ?? [];
      list.push(roots.tokens(path.join(child, "SKILL.md")));
      looseHomes.set(name, list);
    }
  }

  const staleToggles = new Map<string, number>();
  let redundant = 0;
  let localToggles = 0;
  const every = new Set<string>();
  for (const subject of request.disables) {
    if (subject.endsWith(`:${EVERY_SKILL}`)) {
      every.add(subject.slice(0, -(EVERY_SKILL.length + 1)));
    }
  }
  const modesBySkill = new Map<string, Set<SkillMode>>();

  const skillsSection = isPlainRecord(config["skills"]) ? config["skills"] : {};
  const skillsConfig = Array.isArray(skillsSection["config"])
    ? skillsSection["config"]
    : [];
  for (const rawEntry of skillsConfig) {
    if (!isPlainRecord(rawEntry)) {
      continue;
    }
    const mode: SkillMode = rawEntry["enabled"] === true ? "on" : "off";
    if (typeof rawEntry["path"] === "string") {
      const entryPathVal = rawEntry["path"];
      if (
        isRelativeTo(entryPathVal, roots.codexHome) ||
        isRelativeTo(entryPathVal, roots.agentsHome)
      ) {
        toggleSkill(roots.tokens(entryPathVal), mode);
      } else {
        localToggles += 1;
      }
      continue;
    }
    const name = getStringProp(rawEntry, "name") ?? "";
    const colonIdx = name.indexOf(":");
    const pluginName = colonIdx === -1 ? name : name.slice(0, colonIdx);
    const skillName = colonIdx === -1 ? "" : name.slice(colonIdx + 1);
    if (skillName === "") {
      for (const subject of looseHomes.get(name) ?? [name]) {
        toggleSkill(subject, mode);
      }
    } else if (!listed) {
      continue;
    } else if (!named.has(pluginName)) {
      if (remoteListed) {
        staleToggles.set(pluginName, (staleToggles.get(pluginName) ?? 0) + 1);
      }
    } else if (every.has(pluginName) && !request.skills.has(name)) {
      const set = modesBySkill.get(name) ?? new Set<SkillMode>();
      set.add(mode);
      modesBySkill.set(name, set);
    } else if (mode === "off") {
      seen.add(
        "skill",
        name,
        FactValue.SkillMode({ mode }),
        ownerOf(pluginName),
      );
    } else if (
      (named.get(pluginName) ?? []).some((p) =>
        CODEX_CATALOGS.has(p.marketplaceName),
      )
    ) {
      seen.add(
        "skill",
        name,
        FactValue.SkillMode({ mode }),
        ownerOf(pluginName),
      );
    } else {
      redundant += 1;
    }
  }

  for (const pluginName of [...every].sort(compareCodeUnits)) {
    const subject = `${pluginName}:${EVERY_SKILL}`;
    const needed = new Set<string>();
    let failed = false;
    for (const copy of listingSkills.filter((p) => p.name === pluginName)) {
      const cacheDir = cachePathOf(roots, copy);
      const res = readSkillNamesSafe(
        roots.codexHome,
        cacheDir,
        copy.source["source"] === "remote",
      );
      if (!res.ok) {
        seen.unread(cacheDir, res.error, ["skill"], [subject]);
        failed = true;
        break;
      }
      for (const skill of res.names) {
        needed.add(skill);
      }
    }
    if (!failed) {
      const names = new Set<string>();
      for (const s of needed) {
        const full = `${pluginName}:${s}`;
        if (!request.skills.has(full)) {
          names.add(full);
        }
      }
      seen.details.set(
        factKeyId(seen.key("skill", subject)),
        Detail.OffRows({ names }),
      );
      const allOff = [...names].every((n) => {
        const set = modesBySkill.get(n);
        return set !== undefined && set.size === 1 && set.has("off");
      });
      if (allOff) {
        seen.add(
          "skill",
          subject,
          FactValue.SkillMode({ mode: "off" }),
          ownerOf(pluginName),
        );
      }
    }
  }

  if (staleToggles.size > 0) {
    let total = 0;
    for (const count of staleToggles.values()) {
      total += count;
    }
    const sortedNames = [...staleToggles.keys()].sort(compareCodeUnits);
    seen.note(
      "residue",
      "skills.config",
      `${String(total)} toggles for ${String(staleToggles.size)} plugins Codex no longer has: ${sortedNames.join(", ")}`,
    );
  }
  if (redundant > 0) {
    seen.note(
      "residue",
      "skills.config",
      `${String(redundant)} enables on skills of pinned plugins, which are on by default`,
    );
  }

  const namedSkills = new Map<string, Set<string>>();
  for (const subject of request.skills) {
    const idx = subject.indexOf(":");
    if (idx !== -1 && idx + 1 < subject.length) {
      const pName = subject.slice(0, idx);
      const sName = subject.slice(idx + 1);
      const set = namedSkills.get(pName) ?? new Set<string>();
      set.add(sName);
      namedSkills.set(pName, set);
    }
  }

  const enabledNames = new Set(
    inventory.filter((p) => p.enabled).map((p) => p.name),
  );
  for (const plugin of inventory) {
    if (!plugin.enabled && enabledNames.has(plugin.name)) {
      continue;
    }
    const cacheDir = cachePathOf(roots, plugin);
    const partial =
      CODEX_CATALOGS.has(plugin.marketplaceName) ||
      !(plugin.enabled || request.everything);
    const pSkills = namedSkills.get(plugin.name) ?? new Set<string>();
    const wanted = partial
      ? new Set(
          [...pSkills].filter(
            (s) => !request.disables.has(`${plugin.name}:${s}`),
          ),
        )
      : null;
    if (partial && wanted !== null && wanted.size === 0) {
      continue;
    }
    const skillRes = readExplicitAndImplicitSafe(
      roots,
      cacheDir,
      wanted,
      pSkills,
    );
    if (!skillRes.ok) {
      const subjects =
        wanted !== null
          ? [...wanted].map((s) => `${plugin.name}:${s}`)
          : [plugin.pluginId];
      seen.unread(cacheDir, skillRes.error, ["skill"], subjects);
      continue;
    }
    const follows = seen.key("plugin", plugin.pluginId);
    for (const skill of skillRes.explicit) {
      const key = seen.key("skill", `${plugin.name}:${skill}`);
      if (!seen.facts.has(factKeyId(key))) {
        seen.add(
          "skill",
          key.subject,
          FactValue.SkillMode({ mode: "explicit" }),
          follows,
        );
      }
    }
    if (!CODEX_CATALOGS.has(plugin.marketplaceName)) {
      for (const skill of skillRes.implicit) {
        const key = seen.key("skill", `${plugin.name}:${skill}`);
        if (!seen.facts.has(factKeyId(key))) {
          seen.add(
            "skill",
            key.subject,
            FactValue.SkillMode({ mode: "on" }),
            follows,
          );
        }
      }
    }
  }

  const agentsDir = path.join(roots.codexHome, "agents");
  const agentsListing = listTomlFileNames(agentsDir);
  if (!agentsListing.ok) {
    seen.unread(agentsDir, agentsListing.error, ["agent"]);
  } else {
    for (const name of agentsListing.files) {
      const digestRes = yield* roots
        .fileDigest(path.join(agentsDir, name))
        .pipe(
          Effect.match({
            onSuccess: (digest) => ({ ok: true as const, digest }),
            onFailure: (error) => ({ ok: false as const, error }),
          }),
        );
      if (!digestRes.ok) {
        seen.unread(agentsDir, digestRes.error, ["agent"]);
        break;
      }
      seen.add(
        "agent",
        name,
        FactValue.FileValue({ digest: digestRes.digest }),
      );
    }
  }

  const hooksSection = isPlainRecord(config["hooks"]) ? config["hooks"] : {};
  const hookState = isPlainRecord(hooksSection["state"])
    ? hooksSection["state"]
    : {};
  const pluginsWithHooks = [...hooksByPlugin.entries()]
    .filter(([, keys]) => keys.size > 0)
    .map(([id]) => id);
  if (pluginsWithHooks.length > 0) {
    const approvedResult = yield* readApprovedHooksRpcEffect(
      cli,
      roots.home,
      roots.codexHome,
    ).pipe(
      Effect.match({
        onSuccess: (approved) => ({ ok: true as const, approved }),
        onFailure: (error) => ({ ok: false as const, error }),
      }),
    );
    if (!approvedResult.ok) {
      seen.unread(
        "codex hooks/list",
        approvedResult.error,
        ["hook"],
        pluginsWithHooks,
      );
    } else {
      for (const [id, defined] of hooksByPlugin.entries()) {
        let count = 0;
        for (const k of defined) {
          if (approvedResult.approved.has(k)) {
            count += 1;
          }
        }
        if (count > 0 && installed.get(id)?.enabled === true) {
          seen.add(
            "hook",
            id,
            FactValue.Approved({ hooks: count }),
            seen.key("plugin", id),
          );
        }
      }
    }
  }

  const allDefinedHooks = new Set<string>();
  for (const keys of hooksByPlugin.values()) {
    for (const k of keys) {
      allDefinedHooks.add(k);
    }
  }
  const activeStateNames: Array<string> = [];
  for (const [name, rawVal] of Object.entries(hookState)) {
    if (
      isPlainRecord(rawVal) &&
      (rawVal["enabled"] ?? true) === true &&
      Boolean(rawVal["trusted_hash"])
    ) {
      activeStateNames.push(name);
    }
  }
  const { stray, unreadable } = findStrayApprovals(
    activeStateNames,
    allDefinedHooks,
  );
  if (stray > 0) {
    seen.note(
      "residue",
      "hooks.state",
      `${String(stray)} approvals of hooks no installed plugin or hooks file defines`,
    );
  }
  for (const source of Object.keys(unreadable).sort(compareCodeUnits)) {
    const reason = unreadable[source] ?? "";
    seen.note(
      "residue",
      "hooks.state",
      `approvals name ${roots.tokens(source)}, which cannot be read: ${reason}`,
    );
  }

  for (const folder of [
    path.join(roots.codexHome, "skills"),
    path.join(roots.agentsHome, "skills"),
  ]) {
    yield* observeLoose(seen, folder, isLooseDir, treeOptions);
  }

  const rulesPath = path.join(roots.codexHome, "AGENTS.md");
  const rulesRes = readFileBytesIfExists(rulesPath);
  if (!rulesRes.ok) {
    seen.unread(rulesPath, rulesRes.error, ["rules"]);
  } else if (rulesRes.bytes !== null) {
    seen.add(
      "rules",
      "AGENTS.md",
      FactValue.FileValue({ digest: bytesDigest(rulesRes.bytes) }),
    );
  }

  const deviceLocalCounts: ReadonlyArray<readonly [number, string]> = [
    [
      isPlainRecord(config["projects"])
        ? Object.keys(config["projects"]).length
        : 0,
      "project trusts",
    ],
    [localToggles, "project skill toggles"],
    [Object.keys(hookState).length, "hook trust hashes"],
    [
      isPlainRecord(config["mcp_servers"])
        ? Object.keys(config["mcp_servers"]).length
        : 0,
      "MCP servers",
    ],
    [
      isPlainRecord(config["apps"]) ? Object.keys(config["apps"]).length : 0,
      "app connectors",
    ],
  ];
  for (const [count, what] of deviceLocalCounts) {
    if (count > 0) {
      seen.note("device-local", what, `${String(count)} ${what}`);
    }
  }

  const trees = new Map<string, string>();
  for (const id of request.trees) {
    const p = installed.get(id);
    if (p !== undefined) {
      trees.set(id, cachePathOf(roots, p));
    }
  }
  if (request.everything) {
    for (const [id, p] of installed.entries()) {
      if (p.enabled && !CODEX_CATALOGS.has(p.marketplaceName)) {
        trees.set(id, cachePathOf(roots, p));
      }
    }
  }
  yield* observeTrees(seen, trees, treeOptions);
  return seen.finish(version, offered);
});
