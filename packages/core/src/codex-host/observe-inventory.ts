import * as fs from "node:fs";
import * as path from "node:path";
import { decodeJson } from "@dotfiles/platform";
import { Effect } from "effect";
import {
  UnreadError,
  inspectCheckout,
  isGone,
  readPlace,
  readUtf8Strict,
  runCliOutput,
} from "../host-observation.ts";
import type { Observer, TreeHashOptions } from "../host-observation.ts";
import {
  Detail,
  FactValue,
  PRIMARY_RUNTIME,
  Pin,
  cloneUrl,
  compareCodeUnits,
  errorMessage,
  getStringProp,
  isPlainRecord,
  isRelativeTo,
  parseCommit,
  readEngineMarketplace,
  upstreamVersion,
} from "../host-state.ts";
import type { Commit, DeviceRoots, ObserveRequest } from "../host-state.ts";
import {
  configuredNames,
  isWorkspacePolicyError,
  safeText,
} from "@dotfiles/platform/codex";
import { readRemoteCatalog } from "./app-server.ts";
import type { RemoteCatalogObservation } from "./app-server.ts";
import {
  checkStagedSourcePath,
  readFetchedRevision,
  readPluginHooksSafe,
} from "./filesystem.ts";
import {
  ACCOUNT_CATALOG_SUFFIX,
  CODEX_CATALOGS,
  CURATED_CATALOG,
  CURATED_CATALOG_SUFFIX,
  ENGINE_MP,
  FETCHED_RECORD,
  PLUGIN_LISTING_TIMEOUT_MS,
  REMOTE_PLUGIN_RPC_TIMEOUT_MS,
  cachePathOf,
  parseCodexPlugin,
} from "./model.ts";
import type { CodexPluginRecord } from "./model.ts";
import { STEPS, withStep } from "../stop-steps.ts";

export interface ObservedPluginInventory {
  readonly listed: boolean;
  readonly remoteListed: boolean;
  readonly inventory: ReadonlyArray<CodexPluginRecord>;
  readonly listingSkills: ReadonlyArray<CodexPluginRecord>;
  readonly installed: ReadonlyMap<string, CodexPluginRecord>;
  readonly named: ReadonlyMap<string, ReadonlyArray<CodexPluginRecord>>;
  readonly offered: ReadonlySet<string>;
}

export const observePluginInventory = Effect.fn("observePluginInventory")(
  function* (params: {
    readonly roots: DeviceRoots;
    readonly cli: ReadonlyArray<string>;
    readonly request: ObserveRequest;
    readonly homeEnv: Readonly<Record<string, string | undefined>>;
    readonly configPlugins: Record<string, unknown>;
    readonly remotePluginDisabled: boolean;
    readonly remoteRpcTimeoutMs: number | undefined;
    readonly seen: Observer;
  }) {
    const {
      roots,
      cli,
      request,
      homeEnv,
      configPlugins,
      remotePluginDisabled,
      seen,
    } = params;

    let rawInventory: ReadonlyArray<CodexPluginRecord> | null = null;
    let availableIds: Array<string> = [];
    const names = yield* configuredNames(roots.codexHome);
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
        showError: (line) =>
          isWorkspacePolicyError(line)
            ? `Codex can't load its workspace's policy: ${safeText(line, names)}`
            : safeText(line, names),
        isOnline: isWorkspacePolicyError,
      },
    ).pipe(
      Effect.tap((stdout) =>
        Effect.try({
          try: () => {
            const parsed: unknown = decodeJson(stdout);
            if (
              !isPlainRecord(parsed) ||
              !Array.isArray(parsed["installed"]) ||
              !Array.isArray(parsed["available"])
            ) {
              throw new TypeError("unexpected plugin list shape");
            }
            rawInventory = parsed["installed"].map(parseCodexPlugin);
            availableIds = parsed["available"].map((item) => {
              if (
                !isPlainRecord(item) ||
                typeof item["pluginId"] !== "string"
              ) {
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
          const source =
            "codex --disable remote_plugin plugin list --available --json";
          if (error.online === true) {
            // Codex refuses to add a plugin or a marketplace as well. So a sync leaves both as they are, and the agent
            // files that belong to a plugin's release with them. The switch of a loose skill has no plugin to wait for.
            seen.unreadOnline(source, error, null, [
              "marketplace",
              "plugin",
              "tree",
              "hook",
              "agent",
            ]);
            const pluginSkills = [...request.skills].filter((subject) =>
              subject.includes(":"),
            );
            if (pluginSkills.length > 0) {
              seen.unreadOnline(source, error, pluginSkills, ["skill"]);
            }
          } else {
            seen.unread(source, error, ["plugin", "tree", "hook", "skill"]);
          }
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
    const wantedRemotePlugins =
      request.wantedRemotePlugins ?? new Set<string>();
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
        params.remoteRpcTimeoutMs ?? REMOTE_PLUGIN_RPC_TIMEOUT_MS;
      const remoteResult: RemoteCatalogObservation = yield* readRemoteCatalog({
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
              p.marketplaceName !== CURATED_CATALOG &&
              !mergedIds.has(p.pluginId),
          ),
          ...remoteResult.plugins,
        ];
        availableIds = [
          ...availableIds.filter((id) => !id.endsWith(CURATED_CATALOG_SUFFIX)),
          ...remoteResult.offered,
        ];
        for (const offerError of remoteResult.offerErrors) {
          seen.unreadOnline("codex app-server plugin/read", offerError.error, [
            offerError.pluginId,
          ]);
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
        seen.unreadOnline(
          remoteResult.source,
          remoteResult.error,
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

    return {
      listed,
      remoteListed,
      inventory,
      listingSkills,
      installed,
      named,
      offered,
    } satisfies ObservedPluginInventory;
  },
);

export const observeMarketplacesAndPlugins = Effect.fn(
  "observeMarketplacesAndPlugins",
)(function* (params: {
  readonly roots: DeviceRoots;
  readonly configPlugins: Record<string, unknown>;
  readonly configMarketplaces: Record<string, unknown>;
  readonly state: ObservedPluginInventory;
  readonly treeOptions: TreeHashOptions | undefined;
  readonly seen: Observer;
}) {
  const { roots, configPlugins, configMarketplaces, state, treeOptions, seen } =
    params;
  const { listed, remoteListed, inventory, installed } = state;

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
  const personal = seen.valueAt(
    personalPath,
    readPlace(personalPath, "file", (at): unknown =>
      decodeJson(readUtf8Strict(at)),
    ),
    ["marketplace"],
    [ENGINE_MP],
  );
  if (isPlainRecord(personal)) {
    catalog = personal;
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
      const own =
        exact &&
        path.resolve(path.dirname(srcPath)) === path.resolve(expectedParent) &&
        /^[0-9a-f]{64}$/u.test(base);
      if (own && isGone(srcPath)) {
        // Codex runs its own copy, and a sync stages the source again.
        releases.delete(identity);
        localReleases.add(identity);
      } else if (own) {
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
              message: withStep(
                `The staged engine source is unreadable: ${digestResult.error.message}`,
                STEPS.moveAside(srcPath),
              ),
            }),
          );
        } else if (digestResult.digest === `sha256:${base}`) {
          releases.set(identity, srcPath);
        } else {
          releases.set(
            identity,
            new UnreadError({
              message: withStep(
                "The staged engine source was edited",
                STEPS.moveAside(srcPath),
              ),
            }),
          );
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

  return hooksByPlugin;
});
