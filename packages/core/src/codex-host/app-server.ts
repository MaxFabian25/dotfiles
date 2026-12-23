import * as path from "node:path";
import { CodexRefused, hooksList, safeText } from "@dotfiles/platform/codex";
import type { Codex, CodexGone, CodexRequest } from "@dotfiles/platform/codex";
import { Effect, Schema } from "effect";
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

/** The plugin hook keys Codex reports enabled and trusted for the Codex home codexHome, asked from home. */
export const readApprovedHooks = (
  cli: ReadonlyArray<string>,
  home: string,
  codexHome: string,
): Effect.Effect<ReadonlySet<string>, UnreadError> =>
  withCodex(
    {
      cli,
      codexHome,
      clientName: CLIENT_NAME,
      experimentalApi: true,
      limit: HOOKS_LIST_TIMEOUT_MS,
    },
    (codex) =>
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
        if (entry.errors.length > 0 || entry.warnings.length > 0) {
          return yield* unread(
            "hooks/list reported hook loading errors or warnings",
          );
        }
        const keys = new Set<string>();
        const approved = new Set<string>();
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
          if (!hook.pluginId || !hook.key.startsWith(`${hook.pluginId}:`)) {
            return yield* unread(
              "hooks/list returned an invalid plugin hook identity",
            );
          }
          if (hook.enabled && hook.trustStatus === "trusted") {
            approved.add(hook.key);
          }
        }
        return approved;
      }),
  ).pipe(
    Effect.mapError((error) =>
      unread(`Native hook state is unreadable: ${error.message}`),
    ),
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

// ChatGPT no longer accepts the account's sign-in, as when its token was revoked. Codex passes ChatGPT's answer on in
// an error of its own. Any other failed request, such as a 502, says nothing about the sign-in.
const isSignInRefused = (error: { readonly message: string }): boolean =>
  /remote plugin catalog request to \S+ failed with status 401\b/iu.test(
    error.message,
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
): Effect.Effect<PluginReadOutcome, CodexGone | CodexRefused> =>
  codex.ask(remotePluginRead(pluginName)).pipe(
    // The catalog can list a plugin that `codex plugin add` then refuses, such as one outside a Free ChatGPT plan.
    Effect.map(({ plugin: { summary } }): PluginReadOutcome =>
      summary?.availability === "DISABLED_BY_ADMIN" ||
      summary?.installPolicy === "NOT_AVAILABLE"
        ? { kind: "not-offered" }
        : { kind: "found" },
    ),
    Effect.catchIf(
      (error) => !isSignInRefused(error),
      (error) =>
        Effect.succeed<PluginReadOutcome>(
          isRemoteDisabled(error)
            ? { kind: "disabled", error }
            : isRemotePluginMissing(error)
              ? { kind: "not-offered" }
              : { kind: "error", error },
        ),
    ),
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
  | { readonly status: "sign-in-refused" }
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
        return yield* unread(safeText(loadError));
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
    Effect.catch((error) =>
      isSignInRefused(error)
        ? Effect.succeed<RemoteCatalogObservation>({
            status: "sign-in-refused",
          })
        : Effect.fail(unread(error.message)),
    ),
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
