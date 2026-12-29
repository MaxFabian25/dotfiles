import * as path from "node:path";
import {
  CodexRefused,
  configLayers,
  configUpsert,
  configuredNames,
  hooksList,
  safeText,
} from "@dotfiles/platform/codex";
import type {
  Codex,
  CodexGone,
  CodexHook,
  CodexRequest,
} from "@dotfiles/platform/codex";
import { Effect, Schema } from "effect";
import { comparisonKey } from "../canonical-intent.ts";
import { withCodex } from "../codex-session.ts";
import { UnreadError } from "../host-observation.ts";
import { errorMessage, getStringProp, isPlainRecord } from "../host-state.ts";
import {
  ACCOUNT_CATALOG,
  ACCOUNT_CATALOG_SUFFIX,
  HOOKS_LIST_TIMEOUT_MS,
  REMOTE_PROBE_SENTINEL,
  parseRemotePlugin,
} from "./model.ts";
import type { CodexPluginRecord } from "./model.ts";

const CLIENT_NAME = "dotfiles_observer";

const VALID_TRUST_STATUSES = new Set([
  "trusted",
  "untrusted",
  "modified",
  "managed",
]);

const unread = (message: string) => new UnreadError({ message });

type PluginHook = CodexHook & { readonly pluginId: string };

/** The plugin hooks that Codex lists when it's asked from home. */
const listPluginHooks = (
  codex: Codex,
  home: string,
): Effect.Effect<
  ReadonlyArray<PluginHook>,
  UnreadError | CodexGone | CodexRefused
> =>
  Effect.gen(function* () {
    const { data } = yield* codex.ask(hooksList([home]));
    const [entry] = data;
    if (
      entry === undefined ||
      data.length !== 1 ||
      path.resolve(entry.cwd) !== path.resolve(home)
    ) {
      return yield* unread("hooks/list did not return the requested home");
    }
    const policy = entry.errors.find(({ workspacePolicy }) => workspacePolicy);
    if (policy !== undefined) {
      return yield* new UnreadError({
        message: `Codex can't load its workspace's policy: ${policy.text}`,
        online: true,
      });
    }
    if (entry.errors.length > 0 || entry.warnings.length > 0) {
      return yield* unread(
        "hooks/list reported hook loading errors or warnings",
      );
    }
    const keys = new Set<string>();
    const found: Array<PluginHook> = [];
    for (const hook of entry.hooks) {
      if (keys.has(hook.key)) {
        return yield* unread("hooks/list returned a duplicate hook key");
      }
      keys.add(hook.key);
      if (!VALID_TRUST_STATUSES.has(hook.trustStatus)) {
        return yield* unread("hooks/list returned an invalid hook state");
      }
      if (hook.source !== "plugin") {
        continue;
      }
      const { pluginId } = hook;
      if (!pluginId || !hook.key.startsWith(`${pluginId}:`)) {
        return yield* unread(
          "hooks/list returned an invalid plugin hook identity",
        );
      }
      found.push({ ...hook, pluginId });
    }
    return found;
  });

/** Asks Codex about the hooks in the Codex home codexHome. */
const withHooks = <A>(
  cli: ReadonlyArray<string>,
  codexHome: string,
  use: (
    codex: Codex,
  ) => Effect.Effect<A, UnreadError | CodexGone | CodexRefused>,
): Effect.Effect<A, UnreadError> =>
  withCodex(
    {
      cli,
      codexHome,
      clientName: CLIENT_NAME,
      experimentalApi: true,
      limit: HOOKS_LIST_TIMEOUT_MS,
    },
    use,
  ).pipe(
    Effect.mapError(
      (error) =>
        new UnreadError({
          message: `Native hook state is unreadable: ${error.message}`,
          online: error instanceof UnreadError && error.online === true,
        }),
    ),
  );

/** The plugin hook keys Codex reports enabled and trusted for the Codex home codexHome, asked from home. */
export const readApprovedHooks = (
  cli: ReadonlyArray<string>,
  home: string,
  codexHome: string,
): Effect.Effect<ReadonlySet<string>, UnreadError> =>
  withHooks(cli, codexHome, (codex) =>
    listPluginHooks(codex, home).pipe(
      Effect.map(
        (hooks) =>
          new Set(
            hooks
              .filter((hook) => hook.enabled && hook.trustStatus === "trusted")
              .map(({ key }) => key),
          ),
      ),
    ),
  );

type HookTrust = { readonly trusted_hash: string };

/** What to write to hooks.state for each of these plugins whose trust ended only because its content changed. */
function endedTrust(
  hooks: ReadonlyArray<PluginHook>,
  plugins: ReadonlySet<string>,
): ReadonlyMap<string, Readonly<Record<string, HookTrust>>> {
  const ended = new Map<string, Readonly<Record<string, HookTrust>>>();
  for (const plugin of plugins) {
    const trust: Record<string, HookTrust> = {};
    const own = hooks.filter(({ pluginId }) => pluginId === plugin);
    const trustedBefore = own.every(
      ({ key, enabled, trustStatus, currentHash }) => {
        if (trustStatus === "modified" && currentHash) {
          trust[key] = { trusted_hash: currentHash };
          return enabled;
        }
        return enabled && trustStatus === "trusted";
      },
    );
    if (trustedBefore && Object.keys(trust).length > 0) {
      ended.set(plugin, trust);
    }
  }
  return ended;
}

/** The version that the config.toml of Codex's home has now. */
const userConfigVersion = Effect.fnUntraced(function* (codex: Codex) {
  const { layers } = yield* codex.ask(configLayers);
  const user = layers.find(
    ({ name }) => name.type === "user" && (name.profile ?? null) === null,
  );
  return user === undefined
    ? yield* unread("config/read named no version of config.toml")
    : user.version;
});

/** Renews Codex's trust in the hooks of these plugins, and returns the plugins it did that for. Codex drops the trust when
 * anything in a plugin changes, and then calls the hooks modified. A plugin with a hook that Codex never trusted, or that
 * somebody took the trust from or switched off, stays as it is, because that takes a person's decision.
 *
 * The hash to trust comes from Codex, which read the plugin at a moment of its own. released therefore looks at the plugins
 * after that and returns those that are still the release's. A plugin whose hooks Codex then lists differently gets no
 * trust. An edit after that look ends the trust again, because the hash is the release's.
 *
 * Somebody can take the trust away meanwhile. The second list shows that until it is read, and after that Codex refuses the
 * write, because config.toml no longer has the version from before the list. */
export const renewHookTrust = (
  cli: ReadonlyArray<string>,
  home: string,
  codexHome: string,
  plugins: ReadonlySet<string>,
  released: Effect.Effect<ReadonlySet<string>, UnreadError>,
): Effect.Effect<ReadonlyArray<string>, UnreadError> =>
  withHooks(cli, codexHome, (codex) =>
    Effect.gen(function* () {
      const listed = endedTrust(yield* listPluginHooks(codex, home), plugins);
      if (listed.size === 0) return [];
      const still = yield* released;
      const expectedVersion = yield* userConfigVersion(codex);
      const again = endedTrust(yield* listPluginHooks(codex, home), still);
      const renewed = [...listed].filter(
        ([plugin, trust]) =>
          comparisonKey(again.get(plugin)) === comparisonKey(trust),
      );
      if (renewed.length > 0) {
        yield* codex.ask(
          configUpsert({
            filePath: path.join(codexHome, "config.toml"),
            keyPath: "hooks.state",
            value: Object.fromEntries(
              renewed.flatMap(([, trust]) => Object.entries(trust)),
            ),
            expectedVersion,
          }),
        );
      }
      return renewed.map(([plugin]) => plugin);
    }),
  );

const PluginsInstalled = Schema.Struct({
  marketplaces: Schema.Array(
    Schema.Struct({
      name: Schema.String,
      plugins: Schema.Array(Schema.Unknown),
    }),
  ),
  marketplaceLoadErrors: Schema.optional(Schema.Unknown),
});
const pluginsInstalled: CodexRequest<typeof PluginsInstalled.Type> = {
  method: "plugin/installed",
  params: {},
  answer: PluginsInstalled,
};

const PluginRead = Schema.Struct({
  plugin: Schema.Struct({
    summary: Schema.optional(
      Schema.Struct({
        availability: Schema.optional(Schema.Unknown),
        installPolicy: Schema.optional(Schema.Unknown),
      }),
    ),
  }),
});
const remotePluginRead = (
  pluginName: string,
): CodexRequest<typeof PluginRead.Type> => ({
  method: "plugin/read",
  params: { remoteMarketplaceName: ACCOUNT_CATALOG, pluginName },
  answer: PluginRead,
});

const isRemoteDisabled = (error: CodexGone | CodexRefused): boolean =>
  error instanceof CodexRefused &&
  /remote plugins are not enabled|chatgpt authentication required/iu.test(
    error.reason,
  );

// Not a JSON-RPC protocol error, such as -32601 Method not found, nor a "not found" about anything but a remote plugin.
const isRemotePluginMissing = (error: CodexGone | CodexRefused): boolean =>
  error instanceof CodexRefused &&
  error.code === -32600 &&
  /\bstatus\s+404\b|\b404\s+not\s+found\b|plugin\s+not\s+found|was\s+not\s+found\s+in\s+remote\s+marketplace/iu.test(
    error.reason,
  );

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
  | { readonly kind: "not-offered" }
  | { readonly kind: "disabled"; readonly error: unknown }
  | { readonly kind: "error"; readonly error: unknown };

const probeRemotePlugin = (
  codex: Codex,
  pluginName: string,
): Effect.Effect<PluginReadOutcome> =>
  codex.ask(remotePluginRead(pluginName)).pipe(
    Effect.match({
      // The catalog can list a plugin that `codex plugin add` then refuses, such as one outside a Free ChatGPT plan.
      onSuccess: ({ plugin: { summary } }): PluginReadOutcome =>
        summary?.availability === "DISABLED_BY_ADMIN" ||
        summary?.installPolicy === "NOT_AVAILABLE"
          ? { kind: "not-offered" }
          : { kind: "found" },
      onFailure: (error): PluginReadOutcome =>
        isRemoteDisabled(error)
          ? { kind: "disabled", error }
          : isRemotePluginMissing(error)
            ? { kind: "not-offered" }
            : { kind: "error", error },
    }),
  );

const nameOf = (pluginId: string) =>
  pluginId.slice(0, -ACCOUNT_CATALOG_SUFFIX.length);

/** Which of the plugins this account may install. */
const readOffers = Effect.fnUntraced(function* (
  codex: Codex,
  pluginIds: Iterable<string>,
) {
  const offered = new Set<string>();
  const offerErrors: Array<{
    readonly pluginId: string;
    readonly error: unknown;
  }> = [];
  for (const pluginId of pluginIds) {
    const outcome = yield* probeRemotePlugin(codex, nameOf(pluginId));
    if (outcome.kind === "found") {
      offered.add(pluginId);
    } else if (outcome.kind !== "not-offered") {
      offerErrors.push({ pluginId, error: outcome.error });
    }
  }
  return { offered, offerErrors };
});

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

export const readRemoteCatalog = (options: {
  readonly cli: ReadonlyArray<string>;
  readonly codexHome: string;
  readonly timeoutMs: number;
  readonly wantedRemotePlugins: ReadonlySet<string>;
  readonly remoteCatalogPlugins: ReadonlySet<string>;
  readonly configuredRemotePlugins: ReadonlySet<string>;
  readonly everything: boolean;
}): Effect.Effect<RemoteCatalogObservation, UnreadError> =>
  withCodex(
    {
      cli: options.cli,
      codexHome: options.codexHome,
      clientName: CLIENT_NAME,
      limit: options.timeoutMs,
    },
    Effect.fnUntraced(function* (
      codex: Codex,
    ): Effect.fn.Return<
      RemoteCatalogObservation,
      CodexGone | CodexRefused | UnreadError
    > {
      const installed = yield* codex.ask(pluginsInstalled);
      const loadError = findRemoteMarketplaceLoadError(
        installed.marketplaceLoadErrors,
      );
      if (loadError !== null) {
        const names = yield* configuredNames(options.codexHome);
        return yield* unread(safeText(loadError, names));
      }

      const remote = installed.marketplaces.find(
        ({ name }) => name === ACCOUNT_CATALOG,
      );
      if (remote !== undefined) {
        const plugins = yield* Effect.try({
          try: () =>
            remote.plugins
              .map(parseRemotePlugin)
              .filter((plugin) => plugin !== null),
          catch: (error) => unread(errorMessage(error)),
        });
        const installedIds = new Set(plugins.map(({ pluginId }) => pluginId));
        const offers = yield* readOffers(
          codex,
          [...options.wantedRemotePlugins].filter(
            (pluginId) => !installedIds.has(pluginId),
          ),
        );
        return { status: "active", plugins, ...offers };
      }

      const [probeId] = [
        ...options.wantedRemotePlugins,
        ...options.remoteCatalogPlugins,
        ...options.configuredRemotePlugins,
      ];
      if (probeId === undefined && !options.everything) {
        return { status: "inactive" };
      }
      const probe = yield* probeRemotePlugin(
        codex,
        probeId === undefined ? REMOTE_PROBE_SENTINEL : nameOf(probeId),
      );
      if (probe.kind === "disabled") {
        return { status: "inactive" };
      }
      if (probe.kind === "error") {
        return {
          status: "failed",
          source: "codex app-server plugin/read",
          error: probe.error,
        };
      }
      const others = yield* readOffers(
        codex,
        [...options.wantedRemotePlugins].filter((id) => id !== probeId),
      );
      const probeOffered =
        probe.kind === "found" &&
        probeId !== undefined &&
        options.wantedRemotePlugins.has(probeId);
      return {
        status: "active",
        plugins: [],
        offered: new Set([
          ...(probeOffered ? [probeId] : []),
          ...others.offered,
        ]),
        offerErrors: others.offerErrors,
      };
    }),
  ).pipe(
    Effect.mapError((error) => unread(error.message)),
    // One limit for all the questions, because their number grows with the plugins this device wants.
    Effect.timeoutOrElse({
      duration: options.timeoutMs,
      orElse: () =>
        Effect.fail(
          unread(
            `codex app-server remote plugin RPC timed out after ${String(options.timeoutMs)}ms`,
          ),
        ),
    }),
  );
