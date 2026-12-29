import { describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { CommandRunner, ProcessLock } from "@dotfiles/platform";
import { Effect, Layer } from "effect";
import {
  AcceptedInstallations,
  DeviceRoots,
  FactValue,
  Install,
  applySync,
  diffSetup,
  factKeyId,
  observeCodex,
  planSummary,
  planSync,
  projectCodex,
  renderDiff,
  requestOf,
} from "../src/index.ts";
import type { DeviceInfo, Observation, Setup } from "../src/index.ts";
import { resolveCodexCli } from "../src/pstack-runtime.ts";

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function withTempDir<A, E, R>(
  prefix: string,
  fn: (dir: string) => Effect.Effect<A, E, R>,
): Effect.Effect<A, E, R> {
  return Effect.acquireUseRelease(
    Effect.sync(() =>
      fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix))),
    ),
    fn,
    (dir) =>
      Effect.sync(() => {
        fs.rmSync(dir, { recursive: true, force: true });
      }),
  );
}

interface FakeCodexBehavior {
  readonly localInstalled?: ReadonlyArray<Record<string, unknown>>;
  readonly localAvailable?: ReadonlyArray<{ readonly pluginId: string }>;
  /** What `plugin list` prints to its error output before it fails. */
  readonly pluginListError?: string;
  readonly failOnAppServer?: boolean;
  readonly hangAppServer?: boolean;
  readonly ignoreSigterm?: boolean;
  readonly pidFile?: string;
  readonly pluginInstalledError?: {
    readonly code: number;
    readonly message: string;
  };
  readonly marketplaces?: ReadonlyArray<Record<string, unknown>>;
  readonly marketplaceLoadErrors?: ReadonlyArray<unknown>;
  readonly pluginReadByName?: Readonly<
    Record<
      string,
      | {
          readonly ok: true;
          readonly summary?: Readonly<Record<string, unknown>>;
        }
      | { readonly ok: false; readonly code: number; readonly message: string }
    >
  >;
  readonly pluginReadDefault?:
    | { readonly ok: true }
    | { readonly ok: false; readonly code: number; readonly message: string };
}

function writeFakeCodex(
  dir: string,
  behavior: FakeCodexBehavior,
): { readonly cli: ReadonlyArray<string>; readonly logPath: string } {
  const scriptPath = path.join(dir, "fake-codex.ts");
  const configPath = path.join(dir, "fake-codex-behavior.json");
  const logPath = path.join(dir, "fake-codex-calls.log");
  fs.writeFileSync(configPath, JSON.stringify(behavior), "utf8");
  fs.writeFileSync(logPath, "", "utf8");
  fs.writeFileSync(
    scriptPath,
    `import * as fs from "node:fs";
const args = process.argv.slice(2);
const cfg = JSON.parse(fs.readFileSync(${JSON.stringify(configPath)}, "utf8"));
fs.appendFileSync(${JSON.stringify(logPath)}, JSON.stringify(args) + "\\n", "utf8");

if (args[0] === "--version") {
  console.log("codex-cli 0.176.0-alpha.40");
  process.exit(0);
}

if (
  args[0] === "--disable" &&
  args[1] === "remote_plugin" &&
  args[2] === "plugin" &&
  args[3] === "list" &&
  args[4] === "--available" &&
  args[5] === "--json"
) {
  if (cfg.pluginListError) {
    console.error(cfg.pluginListError);
    process.exit(1);
  }
  console.log(JSON.stringify({
    installed: cfg.localInstalled ?? [],
    available: cfg.localAvailable ?? [],
  }));
  process.exit(0);
}

if (args[0] === "app-server" && args[1] === "--stdio") {
  if (cfg.failOnAppServer) {
    console.error("app-server should not have been invoked");
    process.exit(2);
  }
  if (cfg.ignoreSigterm) {
    process.on("SIGTERM", () => {});
  }
  if (typeof cfg.pidFile === "string") {
    fs.writeFileSync(cfg.pidFile, String(process.pid), "utf8");
  }
  const decoder = new TextDecoder();
  let buf = "";
  for await (const chunk of Bun.stdin.stream()) {
    buf += decoder.decode(chunk, { stream: true });
    let nl = buf.indexOf("\\n");
    while (nl !== -1) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      nl = buf.indexOf("\\n");
      if (!line) continue;
      const msg = JSON.parse(line);
      fs.appendFileSync(${JSON.stringify(logPath)}, JSON.stringify({ rpc: msg.method, params: msg.params }) + "\\n", "utf8");
      if (msg.method === "initialize") {
        console.log(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { userAgent: "fake-codex" } }));
      } else if (msg.method === "plugin/installed") {
        if (cfg.hangAppServer) {
          await new Promise(() => {});
        }
        if (cfg.pluginInstalledError) {
          console.log(JSON.stringify({ jsonrpc: "2.0", id: msg.id, error: cfg.pluginInstalledError }));
        } else {
          console.log(JSON.stringify({
            jsonrpc: "2.0",
            id: msg.id,
            result: {
              marketplaces: cfg.marketplaces ?? [],
              marketplaceLoadErrors: cfg.marketplaceLoadErrors ?? [],
            },
          }));
        }
      } else if (msg.method === "plugin/read") {
        const pluginName = msg.params?.pluginName ?? "";
        const entry = cfg.pluginReadByName?.[pluginName] ?? cfg.pluginReadDefault ?? {
          ok: false,
          code: -32600,
          message: "HTTP 404 Not Found: Plugin not found",
        };
        if (entry.ok) {
          console.log(JSON.stringify({
            jsonrpc: "2.0",
            id: msg.id,
            result: {
              plugin: {
                summary: { id: pluginName + "@openai-curated-remote", name: pluginName, ...entry.summary },
              },
            },
          }));
        } else {
          console.log(JSON.stringify({
            jsonrpc: "2.0",
            id: msg.id,
            error: {
              code: entry.code,
              message: entry.message.replace("{read}", () =>
                String(fs.readFileSync(${JSON.stringify(logPath)}, "utf8").split("plugin/read").length - 1)),
            },
          }));
        }
      }
    }
  }
  process.exit(0);
}

console.error("unexpected args: " + args.join(" "));
process.exit(1);
`,
    "utf8",
  );
  return { cli: [process.execPath, scriptPath], logPath };
}

function makeRoots(dir: string): DeviceRoots {
  const roots = new DeviceRoots({
    home: dir,
    codexHome: path.join(dir, ".codex"),
    claudeHome: path.join(dir, ".claude"),
    agentsHome: path.join(dir, ".agents"),
    engine: path.join(dir, "dotfiles"),
  });
  fs.mkdirSync(
    path.join(roots.codexHome, "plugins", "cache", "personal", "demo", "1.0.0"),
    {
      recursive: true,
    },
  );
  return roots;
}

function makeSetup(
  dir: string,
  packages: Setup["packages"],
  lock: Setup["lock"] = {},
): Setup {
  return {
    roots: { publicRoot: path.join(dir, "setup"), privateRoot: null },
    packages,
    repos: {},
    loose: {},
    hostSkills: {},
    rules: null,
    noteRules: [],
    publicRepositories: new Set(),
    lock,
    expectedUnmanaged: {},
    runtime: null,
    accountHomes: {},
  };
}

function remotePkg(name: string, enabled: boolean): Setup["packages"][string] {
  return {
    entryKind: "package",
    name,
    visibility: "public",
    note: "",
    source: null,
    modes: {},
    toolNotes: "audit",
    codex: {
      installs: [
        Install.MarketplaceInstall({
          marketplace: "openai-curated-remote",
          enabled,
        }),
      ],
      hooks: "off",
      roles: null,
      adaptation: null,
      windowsReplace: [],
      replace: [],
    },
    claude: null,
    platforms: new Set(),
    forbid: [],
  };
}

describe("Codex split listing and remote app-server RPC", () => {
  test("merges openai-curated-remote from plugin/installed, suppresses openai-curated, ignores workspace-directory, and checks wanted plugins via plugin/read", () =>
    Effect.runPromise(
      withTempDir("dotfiles-remote-rpc-merge-", (dir) =>
        Effect.gen(function* () {
          const roots = makeRoots(dir);
          const { cli } = writeFakeCodex(dir, {
            localInstalled: [
              {
                pluginId: "demo@personal",
                name: "demo",
                marketplaceName: "personal",
                version: "1.0.0",
                enabled: true,
                source: {
                  source: "local",
                  path: path.join(roots.engine, "demo"),
                },
              },
              {
                pluginId: "legacy@openai-curated",
                name: "legacy",
                marketplaceName: "openai-curated",
                version: "1.0.0",
                enabled: true,
                source: { source: "local", path: path.join(dir, "curated") },
              },
            ],
            localAvailable: [
              { pluginId: "other@openai-curated" },
              { pluginId: "pdf@openai-primary-runtime" },
            ],
            marketplaces: [
              {
                name: "workspace-directory",
                plugins: [
                  {
                    id: "ignored@workspace-directory",
                    name: "ignored",
                    version: "1.0.0",
                    enabled: true,
                    installed: true,
                  },
                ],
              },
              {
                name: "openai-curated-remote",
                plugins: [
                  {
                    id: "installed-app@openai-curated-remote",
                    name: "installed-app",
                    version: "1.0.0",
                    localVersion: "1.2.0",
                    enabled: true,
                    installed: true,
                    remotePluginId: "rp_123",
                  },
                  {
                    id: "not-installed@openai-curated-remote",
                    name: "not-installed",
                    version: "1.0.0",
                    enabled: false,
                    installed: false,
                  },
                ],
              },
            ],
            pluginReadByName: {
              "offered-app": { ok: true },
              "missing-app": {
                ok: false,
                code: -32600,
                message: "HTTP 404 Not Found: Plugin not found",
              },
              "failing-app": {
                ok: false,
                code: -32603,
                message:
                  "failed to send remote plugin catalog request: 502 Bad Gateway",
              },
            },
          });

          const setup = makeSetup(dir, {
            "installed-app": remotePkg("installed-app", true),
            "offered-app": remotePkg("offered-app", true),
            "missing-app": remotePkg("missing-app", true),
            "failing-app": remotePkg("failing-app", true),
          });
          const req = requestOf(projectCodex(setup));
          const obs = yield* observeCodex(roots, cli, req);

          expect(
            obs.facts.has(
              factKeyId({
                host: "codex",
                surface: "plugin",
                subject: "demo@personal",
              }),
            ),
          ).toBe(true);
          expect(
            obs.facts.has(
              factKeyId({
                host: "codex",
                surface: "plugin",
                subject: "installed-app@openai-curated-remote",
              }),
            ),
          ).toBe(true);
          expect(
            obs.details.get(
              factKeyId({
                host: "codex",
                surface: "plugin",
                subject: "installed-app@openai-curated-remote",
              }),
            ),
          ).toMatchObject({ version: "1.2.0" });
          expect(
            obs.facts.has(
              factKeyId({
                host: "codex",
                surface: "plugin",
                subject: "not-installed@openai-curated-remote",
              }),
            ),
          ).toBe(false);
          expect(
            obs.facts.has(
              factKeyId({
                host: "codex",
                surface: "plugin",
                subject: "ignored@workspace-directory",
              }),
            ),
          ).toBe(false);
          expect(
            obs.facts.has(
              factKeyId({
                host: "codex",
                surface: "plugin",
                subject: "legacy@openai-curated",
              }),
            ),
          ).toBe(false);
          expect(obs.offered.has("other@openai-curated")).toBe(false);
          expect(obs.offered.has("pdf@openai-primary-runtime")).toBe(true);
          expect(obs.offered.has("offered-app@openai-curated-remote")).toBe(
            true,
          );
          expect(obs.offered.has("missing-app@openai-curated-remote")).toBe(
            false,
          );

          const device: DeviceInfo = {
            platform: "linux",
            deviceList: "wsl",
            roots,
            hosts: [{ host: "codex", cli }],
            absent: [],
            wsl: true,
          };
          const diff = yield* diffSetup(setup, device, {
            observations: { codex: obs },
          });
          expect(
            diff.differences.find(
              (d) => d.key?.subject === "offered-app@openai-curated-remote",
            )?.kind,
          ).toBe("missing");
          expect(
            diff.differences.find(
              (d) => d.key?.subject === "failing-app@openai-curated-remote",
            )?.kind,
          ).toBe("incomplete");
          expect(
            diff.notes.find(
              (n) =>
                n.kind === "unavailable" &&
                n.subject === "missing-app@openai-curated-remote",
            ),
          ).toBeDefined();
        }),
      ).pipe(Effect.provide(CommandRunner.layer)),
    ));

  test("a plugin this account may not install is unavailable instead of missing, on both probe paths", () =>
    Effect.runPromise(
      withTempDir("dotfiles-remote-refused-", (dir) =>
        Effect.gen(function* () {
          const roots = makeRoots(dir);
          const setup = makeSetup(dir, {
            "plan-refused": remotePkg("plan-refused", true),
            "policy-refused": remotePkg("policy-refused", true),
            "admin-refused": remotePkg("admin-refused", true),
            "open-app": remotePkg("open-app", true),
          });
          const req = requestOf(projectCodex(setup));
          for (const [name, marketplaces] of [
            ["listed", [{ name: "openai-curated-remote", plugins: [] }]],
            ["omitted", []],
          ] as const) {
            const sub = path.join(dir, name);
            fs.mkdirSync(sub, { recursive: true });
            const { cli } = writeFakeCodex(sub, {
              marketplaces,
              pluginReadByName: {
                "plan-refused": {
                  ok: true,
                  summary: {
                    availability: "DISABLED_BY_ADMIN",
                    disabledReason: "plan_not_eligible",
                    installPolicy: "NOT_AVAILABLE",
                  },
                },
                "policy-refused": {
                  ok: true,
                  summary: {
                    availability: "AVAILABLE",
                    installPolicy: "NOT_AVAILABLE",
                  },
                },
                "admin-refused": {
                  ok: true,
                  summary: {
                    availability: "DISABLED_BY_ADMIN",
                    installPolicy: "AVAILABLE",
                  },
                },
                "open-app": {
                  ok: true,
                  summary: {
                    availability: "AVAILABLE",
                    installPolicy: "INSTALLED_BY_DEFAULT",
                  },
                },
              },
            });
            const obs = yield* observeCodex(roots, cli, req);
            expect(obs.unknown).toEqual([]);
            const diff = yield* diffSetup(
              setup,
              {
                platform: "linux",
                deviceList: "linux",
                roots,
                hosts: [{ host: "codex", cli }],
                absent: [],
                wsl: false,
              },
              { observations: { codex: obs } },
            );
            expect(
              diff.differences
                .filter((d) => d.key?.surface === "plugin")
                .map((d) => [d.key?.subject, d.kind]),
            ).toEqual([["open-app@openai-curated-remote", "missing"]]);
            expect(
              diff.notes
                .filter((n) => n.kind === "unavailable")
                .map((n) => n.subject)
                .sort(),
            ).toEqual([
              "admin-refused@openai-curated-remote",
              "plan-refused@openai-curated-remote",
              "policy-refused@openai-curated-remote",
            ]);
          }
        }),
      ).pipe(Effect.provide(CommandRunner.layer)),
    ));

  test("skips remote RPC and keeps openai-curated when features.remote_plugin = false", () =>
    Effect.runPromise(
      withTempDir("dotfiles-remote-rpc-disabled-", (dir) =>
        Effect.gen(function* () {
          const roots = makeRoots(dir);
          fs.writeFileSync(
            path.join(roots.codexHome, "config.toml"),
            "[features]\nremote_plugin = false\n",
            "utf8",
          );
          const { cli, logPath } = writeFakeCodex(dir, {
            failOnAppServer: true,
            localInstalled: [
              {
                pluginId: "gmail@openai-curated",
                name: "gmail",
                marketplaceName: "openai-curated",
                version: "1.0.0",
                enabled: true,
                source: { source: "local", path: path.join(dir, "curated") },
              },
            ],
            localAvailable: [{ pluginId: "slack@openai-curated" }],
          });
          const obs = yield* observeCodex(roots, cli, {
            trees: new Set(),
            skills: new Set(),
            everything: true,
            disables: new Set(),
          });
          expect(obs.unknown).toEqual([]);
          expect(
            obs.facts.has(
              factKeyId({
                host: "codex",
                surface: "plugin",
                subject: "gmail@openai-curated",
              }),
            ),
          ).toBe(true);
          expect(obs.offered.has("slack@openai-curated")).toBe(true);
          expect(fs.readFileSync(logPath, "utf8")).not.toContain("app-server");
        }),
      ).pipe(Effect.provide(CommandRunner.layer)),
    ));

  test("fails closed on silent 502 omission without wiping local facts or emitting remote residue", () =>
    Effect.runPromise(
      withTempDir("dotfiles-remote-rpc-502-", (dir) =>
        Effect.gen(function* () {
          const roots = makeRoots(dir);
          fs.writeFileSync(
            path.join(roots.codexHome, "config.toml"),
            `[plugins."visualize@openai-curated-remote"]\nenabled = false\n\n[[skills.config]]\nname = "visualize:draw"\nenabled = false\n`,
            "utf8",
          );
          const { cli } = writeFakeCodex(dir, {
            localInstalled: [
              {
                pluginId: "demo@personal",
                name: "demo",
                marketplaceName: "personal",
                version: "1.0.0",
                enabled: true,
                source: {
                  source: "local",
                  path: path.join(roots.engine, "demo"),
                },
              },
            ],
            marketplaces: [],
            marketplaceLoadErrors: [],
            pluginReadDefault: {
              ok: false,
              code: -32603,
              message: "failed to send remote plugin catalog request: 502",
            },
          });
          const setup = makeSetup(dir, {
            visualize: remotePkg("visualize", false),
          });
          const obs = yield* observeCodex(
            roots,
            cli,
            requestOf(projectCodex(setup)),
          );
          expect(
            obs.facts.has(
              factKeyId({
                host: "codex",
                surface: "plugin",
                subject: "demo@personal",
              }),
            ),
          ).toBe(true);
          expect(obs.unknown).toHaveLength(1);
          expect(
            obs.unknown[0]?.subjects?.has("visualize@openai-curated-remote"),
          ).toBe(true);
          expect(obs.unknown[0]?.subjects?.has("visualize:*")).toBe(true);
          expect(obs.notes.filter((n) => n.kind === "residue")).toEqual([]);

          // When no remote plugins are expected or configured (only request.everything = true),
          // silent 502 emits an empty-subjects unknown so diffSetup produces a top-level incomplete
          // without marking local plugins incomplete.
          fs.writeFileSync(
            path.join(roots.codexHome, "config.toml"),
            "",
            "utf8",
          );
          const obsEverything = yield* observeCodex(roots, cli, {
            trees: new Set(),
            skills: new Set(),
            everything: true,
            disables: new Set(),
          });
          expect(obsEverything.unknown).toHaveLength(1);
          expect(obsEverything.unknown[0]?.subjects?.size).toBe(0);
          const device: DeviceInfo = {
            platform: "linux",
            deviceList: "wsl",
            roots,
            hosts: [{ host: "codex", cli }],
            absent: [],
            wsl: true,
          };
          const diff = yield* diffSetup(makeSetup(dir, {}), device, {
            observations: { codex: obsEverything },
          });
          expect(
            diff.differences.some(
              (d) => d.kind === "incomplete" && d.key === null,
            ),
          ).toBe(true);
          expect(
            diff.differences.find((d) => d.key?.subject === "demo@personal")
              ?.kind,
          ).toBe("extra");
        }),
      ).pipe(Effect.provide(CommandRunner.layer)),
    ));

  test("handles absent remote marketplace when probe reports disabled/unauthenticated vs reachable 404", () =>
    Effect.runPromise(
      withTempDir("dotfiles-remote-rpc-probe-", (dir) =>
        Effect.gen(function* () {
          const roots = makeRoots(dir);
          const setup = makeSetup(dir, {
            alpha: remotePkg("alpha", true),
            beta: remotePkg("beta", true),
          });
          const req = requestOf(projectCodex(setup));

          const unauthDir = path.join(dir, "unauth");
          fs.mkdirSync(unauthDir, { recursive: true });
          const unauth = writeFakeCodex(unauthDir, {
            localAvailable: [{ pluginId: "keep@openai-curated" }],
            marketplaces: [],
            pluginReadDefault: {
              ok: false,
              code: -32600,
              message: "chatgpt authentication required",
            },
          });
          const unauthObs = yield* observeCodex(roots, unauth.cli, req);
          expect(unauthObs.unknown).toEqual([]);
          expect(unauthObs.offered.has("keep@openai-curated")).toBe(true);

          const reachableDir = path.join(dir, "reachable");
          fs.mkdirSync(reachableDir, { recursive: true });
          const reachable = writeFakeCodex(reachableDir, {
            localAvailable: [{ pluginId: "drop@openai-curated" }],
            marketplaces: [],
            pluginReadByName: {
              alpha: {
                ok: false,
                code: -32600,
                message: "404 Not Found",
              },
              beta: { ok: true },
            },
          });
          const reachableObs = yield* observeCodex(roots, reachable.cli, req);
          expect(reachableObs.unknown).toEqual([]);
          expect(reachableObs.offered.has("drop@openai-curated")).toBe(false);
          expect(reachableObs.offered.has("alpha@openai-curated-remote")).toBe(
            false,
          );
          expect(reachableObs.offered.has("beta@openai-curated-remote")).toBe(
            true,
          );
        }),
      ).pipe(Effect.provide(CommandRunner.layer)),
    ));

  test("fails closed on plugin/installed RPC error, marketplaceLoadErrors, and timeout without wiping local facts", () =>
    Effect.runPromise(
      withTempDir("dotfiles-remote-rpc-errors-", (dir) =>
        Effect.gen(function* () {
          const roots = makeRoots(dir);
          const setup = makeSetup(dir, {
            alpha: remotePkg("alpha", true),
          });
          const req = requestOf(projectCodex(setup));
          const localInstalled = [
            {
              pluginId: "demo@personal",
              name: "demo",
              marketplaceName: "personal",
              version: "1.0.0",
              enabled: true,
              source: {
                source: "local",
                path: path.join(roots.engine, "demo"),
              },
            },
          ];

          const rpcErrDir = path.join(dir, "rpc-err");
          fs.mkdirSync(rpcErrDir, { recursive: true });
          const rpcErr = writeFakeCodex(rpcErrDir, {
            localInstalled,
            pluginInstalledError: { code: -32603, message: "internal failure" },
          });
          const obsErr = yield* observeCodex(roots, rpcErr.cli, req);
          expect(obsErr.unknown).toHaveLength(1);
          expect(obsErr.unknown[0]?.reason).toContain("internal failure");
          expect(
            obsErr.facts.has(
              factKeyId({
                host: "codex",
                surface: "plugin",
                subject: "demo@personal",
              }),
            ),
          ).toBe(true);

          const loadErrDir = path.join(dir, "load-err");
          fs.mkdirSync(loadErrDir, { recursive: true });
          const loadErr = writeFakeCodex(loadErrDir, {
            localInstalled,
            marketplaces: [],
            marketplaceLoadErrors: [
              {
                name: "openai-curated-remote",
                message: "remote catalog failed to load",
              },
            ],
          });
          const obsLoadErr = yield* observeCodex(roots, loadErr.cli, req);
          expect(obsLoadErr.unknown).toHaveLength(1);
          expect(obsLoadErr.unknown[0]?.reason).toContain(
            "remote catalog failed to load",
          );
          expect(
            obsLoadErr.facts.has(
              factKeyId({
                host: "codex",
                surface: "plugin",
                subject: "demo@personal",
              }),
            ),
          ).toBe(true);

          const timeoutDir = path.join(dir, "timeout");
          fs.mkdirSync(timeoutDir, { recursive: true });
          const timeoutCli = writeFakeCodex(timeoutDir, {
            localInstalled,
            hangAppServer: true,
          });
          const obsTimeout = yield* observeCodex(
            roots,
            timeoutCli.cli,
            req,
            undefined,
            {
              remoteRpcTimeoutMs: 150,
            },
          );
          expect(obsTimeout.unknown).toHaveLength(1);
          expect(obsTimeout.unknown[0]?.reason).toContain("timed out");
          expect(
            obsTimeout.facts.has(
              factKeyId({
                host: "codex",
                surface: "plugin",
                subject: "demo@personal",
              }),
            ),
          ).toBe(true);
        }),
      ).pipe(Effect.provide(CommandRunner.layer)),
    ));

  test("AcceptedInstallations.inspect and planSync report incomplete instead of changed for codex tree when local plugin listing fails", () =>
    Effect.runPromise(
      withTempDir("dotfiles-tree-incomplete-", (dir) =>
        Effect.gen(function* () {
          const roots = makeRoots(dir);
          const digest = `sha256:${"a".repeat(64)}`;
          const setup = makeSetup(
            dir,
            {
              demo: {
                entryKind: "package",
                name: "demo",
                visibility: "public",
                note: "",
                source: null,
                modes: {},
                toolNotes: "audit",
                codex: {
                  installs: [
                    Install.EngineInstall({
                      enabled: true,
                      keepCurrent: false,
                    }),
                  ],
                  hooks: "off",
                  roles: null,
                  adaptation: null,
                  windowsReplace: [],
                  replace: [],
                },
                claude: null,
                platforms: new Set(),
                forbid: [],
              },
            },
            {
              demo: {
                intent: `sha256:${"b".repeat(64)}`,
                trees: { codex: { version: "1.0.0", digest } },
                placements: {},
                roles: {},
                hooks: 0,
              },
            },
          );
          const device: DeviceInfo = {
            platform: "linux",
            deviceList: "wsl",
            roots,
            hosts: [{ host: "codex", cli: ["codex"] }],
            absent: [],
            wsl: true,
          };
          const listingCause = {
            source:
              "codex --disable remote_plugin plugin list --available --json",
            reason: "command timed out",
            surfaces: new Set(["plugin", "tree", "hook", "skill"] as const),
            subjects: null,
            missingTree: null,
            online: false,
          };
          const mpKey = {
            host: "codex" as const,
            surface: "marketplace" as const,
            subject: "personal",
          };
          const failedObs: Observation = {
            host: "codex",
            version: "codex-cli 0.176.0-alpha.40",
            facts: new Map([
              [
                factKeyId(mpKey),
                {
                  key: mpKey,
                  value: FactValue.EngineMarketplace({
                    plugins: new Set(["demo"]),
                  }),
                  entry: null,
                  follows: null,
                },
              ],
            ]),
            offered: new Set(),
            notes: [],
            unknown: [listingCause],
            details: new Map(),
          };

          const owner = new AcceptedInstallations(setup, device, {
            configurations: false,
          });
          const inspected = yield* owner.inspect(
            { codex: failedObs },
            () => Effect.void,
          );
          const treeDiff = inspected.differences.find(
            (d) =>
              d.key?.surface === "tree" && d.key.subject === "demo@personal",
          );
          expect(treeDiff?.kind).toBe("incomplete");
          expect(treeDiff?.cause).toBe(listingCause);
          expect(treeDiff?.detail).toContain("command timed out");

          const plan = yield* planSync(setup, device, {
            configurations: false,
            approvedHooks: null,
            observations: { codex: failedObs },
          });
          expect(plan.changes).toEqual([]);
          expect(
            plan.blocked.some(
              (d) =>
                d.kind === "incomplete" &&
                d.key?.surface === "tree" &&
                d.key.subject === "demo@personal",
            ),
          ).toBe(true);
        }),
      ).pipe(Effect.provide(CommandRunner.layer)),
    ));

  test("plugin/read -32601 Method not found, non-plugin 'not found', and 401 fail closed instead of looking unavailable", () =>
    Effect.runPromise(
      withTempDir("dotfiles-remote-notfound-guard-", (dir) =>
        Effect.gen(function* () {
          const roots = makeRoots(dir);
          const setup = makeSetup(dir, {
            alpha: remotePkg("alpha", true),
          });
          const req = requestOf(projectCodex(setup));
          const cases: ReadonlyArray<{
            readonly name: string;
            readonly code: number;
            readonly message: string;
          }> = [
            {
              name: "method-not-found",
              code: -32601,
              message: "Method not found",
            },
            {
              name: "marketplace-not-found",
              code: -32600,
              message: "remote marketplace 'openai-curated-remote' not found",
            },
            {
              name: "unauthorized-401",
              code: -32600,
              message:
                "remote catalog request failed with status 401 Unauthorized",
            },
          ];

          for (const tc of cases) {
            const sub = path.join(dir, tc.name);
            fs.mkdirSync(sub, { recursive: true });

            // Path A: openai-curated-remote silently omitted from plugin/installed.
            const omittedDir = path.join(sub, "omitted");
            fs.mkdirSync(omittedDir, { recursive: true });
            const omitted = writeFakeCodex(omittedDir, {
              localInstalled: [],
              marketplaces: [],
              marketplaceLoadErrors: [],
              pluginReadDefault: {
                ok: false,
                code: tc.code,
                message: tc.message,
              },
            });
            const obsOmitted = yield* observeCodex(roots, omitted.cli, req);
            expect(obsOmitted.unknown).toHaveLength(1);
            expect(obsOmitted.unknown[0]?.reason).toContain(tc.message);

            // Path B: openai-curated-remote present, wanted plugin probed via plugin/read.
            const presentDir = path.join(sub, "present");
            fs.mkdirSync(presentDir, { recursive: true });
            const present = writeFakeCodex(presentDir, {
              localInstalled: [],
              marketplaces: [{ name: "openai-curated-remote", plugins: [] }],
              pluginReadByName: {
                alpha: { ok: false, code: tc.code, message: tc.message },
              },
            });
            const obsPresent = yield* observeCodex(roots, present.cli, req);
            expect(obsPresent.unknown).toHaveLength(1);
            expect(
              obsPresent.unknown[0]?.subjects?.has(
                "alpha@openai-curated-remote",
              ),
            ).toBe(true);
            expect(obsPresent.unknown[0]?.reason).toContain(tc.message);
          }
        }),
      ).pipe(Effect.provide(CommandRunner.layer)),
    ));

  test("failed remote RPC strips synthetic openai-curated entries, covers expected curated plugins as incomplete, and emits no curated residue", () =>
    Effect.runPromise(
      withTempDir("dotfiles-remote-fail-curated-", (dir) =>
        Effect.gen(function* () {
          const roots = makeRoots(dir);
          fs.writeFileSync(
            path.join(roots.codexHome, "config.toml"),
            `[plugins."legacy@openai-curated"]\nenabled = false\n\n[plugins."alpha@openai-curated-remote"]\nenabled = true\n`,
            "utf8",
          );
          const { cli } = writeFakeCodex(dir, {
            localInstalled: [
              {
                pluginId: "demo@personal",
                name: "demo",
                marketplaceName: "personal",
                version: "1.0.0",
                enabled: true,
                source: {
                  source: "local",
                  path: path.join(roots.engine, "demo"),
                },
              },
              {
                pluginId: "legacy@openai-curated",
                name: "legacy",
                marketplaceName: "openai-curated",
                version: "1.0.0",
                enabled: false,
                source: { source: "local", path: "/nonexistent/curated" },
              },
            ],
            localAvailable: [{ pluginId: "fallback@openai-curated" }],
            pluginInstalledError: { code: -32603, message: "502 Bad Gateway" },
          });
          const setup = makeSetup(dir, {
            alpha: remotePkg("alpha", true),
            fallback: {
              entryKind: "package",
              name: "fallback",
              visibility: "public",
              note: "",
              source: null,
              modes: {},
              toolNotes: "audit",
              codex: {
                installs: [
                  Install.MarketplaceInstall({
                    marketplace: "openai-curated",
                    enabled: true,
                  }),
                ],
                hooks: "off",
                roles: null,
                adaptation: null,
                windowsReplace: [],
                replace: [],
              },
              claude: null,
              platforms: new Set(),
              forbid: [],
            },
          });
          const device: DeviceInfo = {
            platform: "linux",
            deviceList: "linux",
            roots,
            hosts: [{ host: "codex", cli }],
            absent: [],
            wsl: false,
          };
          const obs = yield* observeCodex(
            roots,
            cli,
            requestOf(projectCodex(setup)),
          );
          expect(
            obs.facts.has(
              factKeyId({
                host: "codex",
                surface: "plugin",
                subject: "legacy@openai-curated",
              }),
            ),
          ).toBe(false);
          expect(obs.offered.has("fallback@openai-curated")).toBe(false);
          expect(obs.notes.filter((n) => n.kind === "residue")).toEqual([]);
          expect(obs.unknown).toHaveLength(1);
          expect(obs.unknown[0]?.subjects?.has("fallback@openai-curated")).toBe(
            true,
          );
          expect(
            obs.unknown[0]?.subjects?.has("alpha@openai-curated-remote"),
          ).toBe(true);

          const diff = yield* diffSetup(setup, device, {
            observations: { codex: obs },
          });
          const fallbackDiff = diff.differences.find(
            (d) =>
              d.key?.surface === "plugin" &&
              d.key.subject === "fallback@openai-curated",
          );
          expect(fallbackDiff?.kind).toBe("incomplete");
          const legacyDiff = diff.differences.find(
            (d) => d.key?.subject === "legacy@openai-curated",
          );
          expect(legacyDiff).toBeUndefined();
        }),
      ).pipe(Effect.provide(CommandRunner.layer)),
    ));

  test("plugin/read failure marks dependent skills incomplete and mid-session disabled error propagates original RPC text", () =>
    Effect.runPromise(
      withTempDir("dotfiles-remote-offer-skills-", (dir) =>
        Effect.gen(function* () {
          const roots = makeRoots(dir);
          const { cli } = writeFakeCodex(dir, {
            localInstalled: [],
            marketplaces: [{ name: "openai-curated-remote", plugins: [] }],
            pluginReadByName: {
              broken: {
                ok: false,
                code: -32603,
                message: "upstream 502 on plugin/read",
              },
              unauth: {
                ok: false,
                code: -32600,
                message:
                  "chatgpt authentication required for remote plugin catalog",
              },
            },
          });
          const pkgWithSkill = (name: string) => ({
            ...remotePkg(name, true),
            modes: { run: "off" as const },
          });
          const setup = makeSetup(dir, {
            broken: pkgWithSkill("broken"),
            unauth: remotePkg("unauth", true),
          });
          const device: DeviceInfo = {
            platform: "linux",
            deviceList: "linux",
            roots,
            hosts: [{ host: "codex", cli }],
            absent: [],
            wsl: false,
          };
          const obs = yield* observeCodex(
            roots,
            cli,
            requestOf(projectCodex(setup)),
          );
          const unauthUnknown = obs.unknown.find((u) =>
            u.subjects?.has("unauth@openai-curated-remote"),
          );
          expect(unauthUnknown?.reason).toContain(
            "chatgpt authentication required for remote plugin catalog",
          );

          const diff = yield* diffSetup(setup, device, {
            observations: { codex: obs },
          });
          const skillDiff = diff.differences.find(
            (d) => d.key?.surface === "skill" && d.key.subject === "broken:run",
          );
          expect(skillDiff?.kind).toBe("incomplete");
        }),
      ).pipe(Effect.provide(CommandRunner.layer)),
    ));

  test("a rejected ChatGPT sign-in leaves the online plugins alone and does not stop the rest of a sync", () =>
    Effect.runPromise(
      withTempDir("dotfiles-remote-signed-out-", (dir) =>
        Effect.gen(function* () {
          const roots = makeRoots(dir);
          const config = path.join(roots.codexHome, "config.toml");
          fs.writeFileSync(
            config,
            `[plugins."alpha@openai-bundled"]\nenabled = true\n`,
            "utf8",
          );
          const { cli, logPath } = writeFakeCodex(dir, {
            localInstalled: [
              {
                pluginId: "alpha@openai-bundled",
                name: "alpha",
                marketplaceName: "openai-bundled",
                version: "1.0.0",
                enabled: true,
                source: { source: "local", path: path.join(dir, "bundled") },
              },
            ],
            pluginReadDefault: {
              ok: false,
              code: -32603,
              // The text differs on each read.
              message: "failed with status 401 Unauthorized, error {read}",
            },
          });
          // One package with a copy to turn off here and a copy in the catalog that can't be read.
          const online = remotePkg("alpha", true);
          const setup = makeSetup(dir, {
            alpha: {
              ...online,
              codex: {
                installs: [
                  Install.MarketplaceInstall({
                    marketplace: "openai-bundled",
                    enabled: false,
                  }),
                  Install.MarketplaceInstall({
                    marketplace: "openai-curated-remote",
                    enabled: true,
                  }),
                ],
                hooks: "off",
                roles: null,
                adaptation: null,
                windowsReplace: [],
                replace: [],
              },
            },
          });
          const device: DeviceInfo = {
            platform: "linux",
            deviceList: "linux",
            roots,
            hosts: [{ host: "codex", cli }],
            absent: [],
            wsl: false,
          };
          const options = { configurations: false, approvedHooks: null };

          const plan = yield* planSync(setup, device, options);
          expect(plan.changes.map((d) => d.key?.subject)).toEqual([
            "alpha@openai-bundled",
          ]);
          expect(plan.blocked).toEqual([]);
          expect(plan.unread.map((d) => d.key?.subject)).toEqual([
            "alpha@openai-curated-remote",
          ]);
          expect(planSummary(plan)).toBe(
            "Managed changes: 1; blocking issues: 0; unmanaged differences left untouched: 0; not checked: 1.",
          );
          const report = renderDiff(plan.result);
          expect(report).toContain("not checked");
          expect(report).toContain("401 Unauthorized");
          expect(report).not.toContain("attention");

          const applied = yield* applySync(setup, device, plan, options);
          expect(applied.plan.blocked).toEqual([]);
          expect(Bun.TOML.parse(fs.readFileSync(config, "utf8"))).toEqual({
            plugins: { "alpha@openai-bundled": { enabled: false } },
          });
          expect(fs.readFileSync(logPath, "utf8")).not.toContain('"add"');
        }),
      ).pipe(
        Effect.provide(Layer.merge(CommandRunner.layer, ProcessLock.layer)),
      ),
    ));

  test("a plugin that the online catalog lists but can't answer for doesn't stop a sync either", () =>
    Effect.runPromise(
      withTempDir("dotfiles-remote-one-unread-", (dir) =>
        Effect.gen(function* () {
          const { cli } = writeFakeCodex(dir, {
            marketplaces: [{ name: "openai-curated-remote", plugins: [] }],
            pluginReadDefault: {
              ok: false,
              code: -32603,
              message: "failed with status 401 Unauthorized",
            },
          });
          const device: DeviceInfo = {
            platform: "linux",
            deviceList: "linux",
            roots: makeRoots(dir),
            hosts: [{ host: "codex", cli }],
            absent: [],
            wsl: false,
          };
          const plan = yield* planSync(
            makeSetup(dir, { alpha: remotePkg("alpha", true) }),
            device,
            { configurations: false, approvedHooks: null },
          );
          expect(plan.changes).toEqual([]);
          expect(plan.blocked).toEqual([]);
          expect(plan.unread.map((d) => d.key?.subject)).toEqual([
            "alpha@openai-curated-remote",
          ]);
        }),
      ).pipe(Effect.provide(CommandRunner.layer)),
    ));

  test("while the online catalog can't be read, a skill row that no entry names stays, since it may be an online plugin's", () =>
    Effect.runPromise(
      withTempDir("dotfiles-remote-skill-row-", (dir) =>
        Effect.gen(function* () {
          const roots = makeRoots(dir);
          fs.writeFileSync(
            path.join(roots.codexHome, "config.toml"),
            `[plugins."alpha@openai-bundled"]\nenabled = false\n\n[[skills.config]]\nname = "alpha:draw"\nenabled = false\n\n[[skills.config]]\nname = "alpha:run"\nenabled = false\n`,
            "utf8",
          );
          const { cli } = writeFakeCodex(dir, {
            localInstalled: [
              {
                pluginId: "alpha@openai-bundled",
                name: "alpha",
                marketplaceName: "openai-bundled",
                version: "1.0.0",
                enabled: false,
                source: { source: "local", path: path.join(dir, "bundled") },
              },
            ],
            pluginInstalledError: {
              code: -32603,
              message: "failed with status 401 Unauthorized",
            },
          });
          const setup = makeSetup(dir, {
            alpha: {
              ...remotePkg("alpha", true),
              modes: { run: "off" },
              codex: {
                installs: [
                  Install.MarketplaceInstall({
                    marketplace: "openai-bundled",
                    enabled: false,
                  }),
                ],
                hooks: "off",
                roles: null,
                adaptation: null,
                windowsReplace: [],
                replace: [],
              },
            },
          });
          const seen = yield* observeCodex(
            roots,
            cli,
            requestOf(projectCodex(setup)),
          );
          expect(
            [...seen.facts.values()]
              .filter(({ key }) => key.surface === "skill")
              .map(({ key }) => key.subject),
          ).toEqual(["alpha:run"]);
        }),
      ).pipe(Effect.provide(CommandRunner.layer)),
    ));

  test("what the inventory could not read names the server and shows no value from the configuration", () =>
    Effect.runPromise(
      withTempDir("dotfiles-remote-hidden-", (dir) =>
        Effect.gen(function* () {
          const text =
            'invalid type: string "open secret window", expected a map in `mcp_servers.linear.http_headers`';
          const roots = makeRoots(dir);
          fs.mkdirSync(roots.codexHome, { recursive: true });
          fs.appendFileSync(
            path.join(roots.codexHome, "config.toml"),
            '\n[mcp_servers.linear]\nurl = "https://linear.example/mcp"\n',
          );
          const request = requestOf(
            projectCodex(makeSetup(dir, { alpha: remotePkg("alpha", true) })),
          );
          for (const behavior of [
            { pluginListError: text },
            { pluginInstalledError: { code: -32603, message: text } },
            {
              marketplaceLoadErrors: [
                { name: "openai-curated-remote", message: text },
              ],
            },
          ]) {
            const { unknown } = yield* observeCodex(
              roots,
              writeFakeCodex(dir, { localInstalled: [], ...behavior }).cli,
              request,
            );
            const reasons = unknown.map(({ reason }) => reason).join("\n");
            expect(reasons).toContain(
              'invalid type: string "***", expected a map in `mcp_servers.linear.http_headers`',
            );
            expect(reasons).not.toMatch(/open|secret|window/u);
          }
        }),
      ).pipe(Effect.provide(CommandRunner.layer)),
    ));

  test.skipIf(process.platform === "win32")(
    "timeout escalates SIGTERM-ignoring app-server to SIGKILL and waits for child exit before returning",
    () =>
      Effect.runPromise(
        withTempDir("dotfiles-remote-sigkill-", (dir) =>
          Effect.gen(function* () {
            const roots = makeRoots(dir);
            const pidFile = path.join(dir, "child.pid");
            const { cli } = writeFakeCodex(dir, {
              localInstalled: [],
              hangAppServer: true,
              ignoreSigterm: true,
              pidFile,
            });
            const setup = makeSetup(dir, {
              alpha: remotePkg("alpha", true),
            });
            const obs = yield* observeCodex(
              roots,
              cli,
              requestOf(projectCodex(setup)),
              undefined,
              // Long enough for the stand-in to start and ignore SIGTERM.
              { remoteRpcTimeoutMs: 1_500 },
            );
            expect(obs.unknown).toHaveLength(1);
            expect(obs.unknown[0]?.reason).toContain("timed out");
            const pid = Number(fs.readFileSync(pidFile, "utf8").trim());
            expect(Number.isInteger(pid) && pid > 0).toBe(true);
            expect(isPidAlive(pid)).toBe(false);
          }),
        ).pipe(Effect.provide(CommandRunner.layer)),
      ),
  );

  test("resolveCodexCli probes ~/.local/bin/codex and ~/.local/share/mise/shims/codex on POSIX when PATH is empty", () =>
    Effect.runPromise(
      withTempDir("dotfiles-resolve-codex-", (dir) =>
        Effect.sync(() => {
          const env = { HOME: dir, PATH: "" };
          expect(() => resolveCodexCli(undefined, env, "linux")).toThrow(
            "codex CLI not found",
          );

          const miseShim = path.join(
            dir,
            ".local",
            "share",
            "mise",
            "shims",
            "codex",
          );
          fs.mkdirSync(path.dirname(miseShim), { recursive: true });
          fs.writeFileSync(miseShim, "#!/bin/sh\n", {
            encoding: "utf8",
            mode: 0o755,
          });
          expect(resolveCodexCli(undefined, env, "linux")).toBe(miseShim);

          const localBin = path.join(dir, ".local", "bin", "codex");
          fs.mkdirSync(path.dirname(localBin), { recursive: true });
          fs.writeFileSync(localBin, "#!/bin/sh\n", {
            encoding: "utf8",
            mode: 0o644,
          });
          // On POSIX, a non-executable ~/.local/bin/codex falls through to executable mise shim.
          if (process.platform !== "win32") {
            expect(resolveCodexCli(undefined, env, "linux")).toBe(miseShim);
            fs.chmodSync(localBin, 0o755);
          }
          expect(resolveCodexCli(undefined, env, "linux")).toBe(localBin);

          // PATH beats user-bin fallbacks when codex is on env.PATH, and win32 does not probe POSIX fallbacks.
          // Guard with process.platform !== "win32" because Windows temp paths contain drive-letter colons
          // (incompatible with POSIX ":" PATH splitting) and real win32 probes live Appx packages via PowerShell.
          if (process.platform !== "win32") {
            const pathDir = path.join(dir, "custom-bin");
            const pathCodex = path.join(pathDir, "codex");
            fs.mkdirSync(pathDir, { recursive: true });
            fs.writeFileSync(pathCodex, "#!/bin/sh\n", {
              encoding: "utf8",
              mode: 0o755,
            });
            expect(
              resolveCodexCli(undefined, { HOME: dir, PATH: pathDir }, "linux"),
            ).toBe(pathCodex);

            expect(() => resolveCodexCli(undefined, env, "win32")).toThrow(
              "codex CLI not found",
            );
          }

          expect(() =>
            resolveCodexCli(
              undefined,
              { ...env, CODEX_CLI: path.join(dir, "missing-codex") },
              "linux",
            ),
          ).toThrow("codex CLI not found");
        }),
      ),
    ));
});
