// configuration.validate_runtime: whether this device's Codex accepts the pstack models file and resolves
// the spawn override setting the pstack runtime configuration names.
import * as path from "node:path";
import { Effect, Option, Schema } from "effect";
import { ConfigurationItem } from "./configuration.ts";
import { fieldPathKey } from "./configuration.ts";
import {
  ANTIGRAVITY_EFFORTS,
  ANTIGRAVITY_MODELS,
  CLAUDE_ALIASES,
  OVERRIDE_KEY,
  parseModelEntries,
  resolveCodexCliSource,
  resolveModelTarget,
  runCodexAppServerRpc,
} from "./pstack-runtime.ts";
import type { CodexLauncherCategory } from "./pstack-runtime.ts";
import {
  errorMessage,
  isPlainRecord,
  isWslHost,
  locateCli,
  nativeCliEnvironment,
} from "./host-state.ts";
import type { DeviceRoots } from "./host-state.ts";
import { which } from "./which.ts";

export class RuntimeValidationError extends Schema.TaggedError<
  RuntimeValidationError,
  { readonly brand: unique symbol }
>()("RuntimeValidationError", {
  message: Schema.String,
}) {}

const fail = (message: string) => new RuntimeValidationError({ message });

const ModelPage = Schema.Struct({
  data: Schema.Array(
    Schema.Struct({
      model: Schema.String,
      supportedReasoningEfforts: Schema.Array(
        Schema.Struct({ reasoningEffort: Schema.String }),
      ),
    }),
  ),
  nextCursor: Schema.NullOr(Schema.Unknown),
});

export interface ValidateRuntimeOptions {
  readonly proposed: boolean;
  readonly rpc?: typeof runCodexAppServerRpc | undefined;
  readonly resolveCodexLauncher?:
    | ((explicitCli: string | undefined) => {
        readonly cli: string | undefined;
        readonly category: CodexLauncherCategory;
      })
    | undefined;
  readonly isWslHost?: (() => boolean) | undefined;
}

const rpc = (
  callRpc: typeof runCodexAppServerRpc,
  options: Parameters<typeof runCodexAppServerRpc>[0],
) =>
  Effect.tryPromise({
    // oxlint-disable-next-line anti-slop/require-try-promise-abort-signal -- runCodexAppServerRpc has no AbortSignal parameter; its own deadline stops the app server
    try: () => callRpc(options),
    catch: (error) => fail(errorMessage(error)),
  });

function codexConfigLabel(roots: DeviceRoots, proposed: boolean): string {
  const homeLabel =
    path.resolve(roots.codexHome) === path.resolve(roots.home, ".codex")
      ? "default CODEX_HOME"
      : "custom CODEX_HOME";
  return `${proposed ? "proposed" : "current"} pstack-models (${homeLabel})`;
}

function claudeCli(home: string): string | undefined {
  return locateCli("CLAUDE_CLI", "claude", [
    which("claude") ?? undefined,
    path.join(
      home,
      ".local",
      "bin",
      process.platform === "win32" ? "claude.exe" : "claude",
    ),
  ]);
}

// Every seat the models file names must exist in its harness: Codex models and efforts as Codex lists
// them, Claude aliases Claude Code accepts, and Antigravity models T3 offers.
const validateModels = Effect.fn("validateModels")(function* (
  roots: DeviceRoots,
  data: Uint8Array,
  options: ValidateRuntimeOptions,
) {
  const callRpc = options.rpc ?? runCodexAppServerRpc;
  const checkWslHost = options.isWslHost ?? isWslHost;
  const models = new Map<string, ReadonlySet<string>>();
  const seen = new Set<string>();
  let explicitCodexCli: string | undefined;
  if (checkWslHost()) {
    const routes = new TextDecoder()
      .decode(data)
      .split(/\r?\n/u)
      .filter((line) => line.startsWith("# WSL standalone Codex launcher:"));
    if (routes.length > 0) {
      const route =
        /^# WSL standalone Codex launcher: ~\/\.local\/bin\/([\w-]+)$/u.exec(
          routes[0] ?? "",
        );
      if (routes.length !== 1 || route?.[1] === undefined) {
        return yield* fail(
          "Expected one WSL standalone Codex launcher under ~/.local/bin",
        );
      }
      explicitCodexCli = path.join(roots.home, ".local", "bin", route[1]);
    }
  }
  const resolvedLauncher =
    options.resolveCodexLauncher !== undefined
      ? options.resolveCodexLauncher(explicitCodexCli)
      : explicitCodexCli !== undefined
        ? {
            cli: explicitCodexCli,
            category: "WSL standalone launcher" as const,
          }
        : options.rpc !== undefined
          ? { cli: undefined, category: "PATH" as const }
          : yield* Effect.try({
              try: () =>
                resolveCodexCliSource(undefined, nativeCliEnvironment()),
              catch: (error) => fail(errorMessage(error)),
            });
  const codexCli = resolvedLauncher.cli;
  const launcherCategory = resolvedLauncher.category;
  const configLabel = codexConfigLabel(roots, options.proposed);
  let cursor: string | null = null;
  for (;;) {
    const [raw] = yield* rpc(callRpc, {
      codexHome: roots.codexHome,
      codexCli,
      clientName: "pstack-runtime-validation",
      requests: [{ method: "model/list", params: { limit: 100, cursor } }],
    });
    // oxlint-disable-next-line anti-slop/require-excess-property-error -- Codex lists more about each model than the check reads
    const page = Schema.decodeUnknownOption(ModelPage, {
      onExcessProperty: "ignore",
    })(raw);
    if (Option.isNone(page)) {
      return yield* fail("Codex model/list returned an invalid catalog");
    }
    for (const model of page.value.data) {
      const existing = models.get(model.model);
      const nextEfforts = model.supportedReasoningEfforts.map(
        (e) => e.reasoningEffort,
      );
      models.set(
        model.model,
        new Set(
          existing === undefined ? nextEfforts : [...existing, ...nextEfforts],
        ),
      );
    }
    const next = page.value.nextCursor;
    if (next === null) {
      break;
    }
    if (typeof next !== "string" || next.length === 0 || seen.has(next)) {
      return yield* fail(
        "Codex model/list returned an invalid or repeated cursor",
      );
    }
    seen.add(next);
    cursor = next;
  }
  const entries = yield* Effect.try({
    try: () => parseModelEntries(data),
    catch: (error) => fail(errorMessage(error)),
  });
  for (const { section, role, model, effort } of entries) {
    if (model === "inherit-parent" || model === "auto") {
      continue;
    }
    const { harness, slug } = resolveModelTarget(section, model);
    if (harness === "antigravity") {
      if (!ANTIGRAVITY_MODELS.has(slug) || !ANTIGRAVITY_EFFORTS.has(effort)) {
        return yield* fail(
          `Unavailable Antigravity model or effort for ${section}/${role}: ${model}@${effort}`,
        );
      }
      continue;
    }
    if (harness !== "codex" && claudeCli(roots.home) === undefined) {
      return yield* fail("claude CLI not found; install it or set CLAUDE_CLI");
    }
    if (harness === "codex") {
      const supportedEfforts = models.get(slug);
      const distinctCount = models.size;
      const catalogSummary = `${String(distinctCount)} distinct ${distinctCount === 1 ? "model" : "models"}`;
      if (supportedEfforts === undefined) {
        return yield* fail(
          `Missing Codex model for ${section}/${role}: ${model}@${effort} (launcher: ${launcherCategory}, config: ${configLabel}, catalog: ${catalogSummary})`,
        );
      }
      if (!supportedEfforts.has(effort)) {
        return yield* fail(
          `Unsupported Codex effort for ${section}/${role}: ${model}@${effort} (launcher: ${launcherCategory}, config: ${configLabel}, catalog: ${catalogSummary})`,
        );
      }
    }
    if (harness === "claude-code" && !CLAUDE_ALIASES.has(slug)) {
      return yield* fail(
        `Unconfirmed Claude alias for ${section}/${role}: ${slug}`,
      );
    }
  }
});

// Codex must resolve the spawn override to the value the configuration sets: as configured now, or with
// proposed, as it would be once the sync writes it.
const validateCodex = Effect.fn("validateCodex")(function* (
  roots: DeviceRoots,
  enabled: unknown,
  options: ValidateRuntimeOptions,
) {
  const callRpc = options.rpc ?? runCodexAppServerRpc;
  const [raw] = yield* rpc(callRpc, {
    codexHome: roots.codexHome,
    clientName: "pstack-runtime-validation",
    overrides: options.proposed
      ? [
          "-c",
          `features.multi_agent_v2.${OVERRIDE_KEY}=${enabled === true ? "true" : "false"}`,
        ]
      : [],
    requests: [{ method: "config/read", params: { includeLayers: false } }],
  });
  const config = isPlainRecord(raw) ? raw["config"] : undefined;
  const features = isPlainRecord(config) ? config["features"] : undefined;
  const agents = isPlainRecord(features)
    ? features["multi_agent_v2"]
    : undefined;
  const resolved = isPlainRecord(agents) ? agents[OVERRIDE_KEY] : undefined;
  if (resolved !== enabled) {
    return yield* fail(
      "Codex did not resolve the requested spawn override setting",
    );
  }
});

export const validateRuntime = Effect.fn("validateRuntime")(function* (
  configurations: ReadonlyArray<ConfigurationItem>,
  roots: DeviceRoots,
  options: ValidateRuntimeOptions,
) {
  const models = configurations.find((item) => item.name === "pstack-models");
  const runtime = configurations.find((item) => item.name === "pstack-runtime");
  if (
    models !== undefined &&
    ConfigurationItem.$is("FileConfiguration")(models)
  ) {
    yield* validateModels(roots, models.data, options);
  }
  if (
    runtime !== undefined &&
    !ConfigurationItem.$is("FileConfiguration")(runtime) &&
    !ConfigurationItem.$is("BlockedConfiguration")(runtime)
  ) {
    const key = fieldPathKey(["features", "multi_agent_v2", OVERRIDE_KEY]);
    const enabled = runtime.fields.find(
      ([fieldPath]) => fieldPathKey(fieldPath) === key,
    )?.[1];
    yield* validateCodex(roots, enabled, options);
  }
});
