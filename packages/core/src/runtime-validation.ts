// configuration.validate_runtime: whether this device's Codex accepts the pstack models file and resolves
// the spawn override setting the pstack runtime configuration names.
import * as fs from "node:fs";
import * as path from "node:path";
import type { Codex, CodexRequest } from "@dotfiles/platform/codex";
import { Effect, Schema } from "effect";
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
} from "./pstack-runtime.ts";
import type { ResolvedCodexCli } from "./pstack-runtime.ts";
import { withCodex } from "./codex-session.ts";
import {
  errorMessage,
  isPlainRecord,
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

/** Codex offers other models to another account, and refuses its configuration while it can't load the policy of its
 * account's workspace, so a sync reports either and goes on. */
export class ModelNotOffered extends Schema.TaggedError<
  ModelNotOffered,
  { readonly brand: unique symbol }
>()("ModelNotOffered", {
  message: Schema.String,
  /** False when only the configuration wasn't checked, which says nothing about the models file. */
  aboutModels: Schema.Boolean,
}) {}

/** Names the launcher that runs Codex seats outside T3 on every host. */
const LAUNCHER_LINE = /^# Standalone Codex launcher:(.*)$/u;

const ModelPage = Schema.Struct({
  data: Schema.Array(
    Schema.Struct({
      model: Schema.String,
      supportedReasoningEfforts: Schema.Array(
        Schema.Struct({ reasoningEffort: Schema.String }),
      ),
    }),
  ),
  nextCursor: Schema.NullOr(Schema.String),
});
const modelList = (
  cursor: string | null,
): CodexRequest<typeof ModelPage.Type> => ({
  method: "model/list",
  params: { limit: 100, cursor },
  answer: ModelPage,
});

const ConfigRead = Schema.Struct({
  config: Schema.Struct({
    features: Schema.optional(
      Schema.NullOr(
        Schema.Struct({ multi_agent_v2: Schema.optional(Schema.Unknown) }),
      ),
    ),
  }),
});
const configRead: CodexRequest<typeof ConfigRead.Type> = {
  method: "config/read",
  params: { includeLayers: false },
  answer: ConfigRead,
};

const CLIENT_NAME = "pstack-runtime-validation";
const ANSWER_LIMIT = "30 seconds";

export interface ValidateRuntimeOptions {
  readonly proposed: boolean;
  readonly resolveCodexLauncher?:
    ((explicitCli: string | undefined) => ResolvedCodexCli) | undefined;
}

const resolveLauncher = (
  explicitCli: string | undefined,
  options: ValidateRuntimeOptions,
) =>
  Effect.try({
    try: () =>
      options.resolveCodexLauncher !== undefined
        ? options.resolveCodexLauncher(explicitCli)
        : resolveCodexCliSource(explicitCli, nativeCliEnvironment()),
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
  const models = new Map<string, ReadonlySet<string>>();
  const seen = new Set<string>();
  let explicitCodexCli: string | undefined;
  const routes = new TextDecoder()
    .decode(data)
    .split(/\r?\n/u)
    .flatMap((line) => LAUNCHER_LINE.exec(line)?.[1] ?? []);
  if (routes.length > 0) {
    const name = /^ ~\/\.local\/bin\/([\w-]+)$/u.exec(routes[0] ?? "")?.[1];
    if (routes.length !== 1 || name === undefined) {
      return yield* fail(
        "Expected one standalone Codex launcher under ~/.local/bin",
      );
    }
    const launcher = path.join(roots.home, ".local", "bin", name);
    // A new machine gets the launcher after its first sync, and a cloud sandbox never does.
    if (fs.existsSync(launcher)) {
      explicitCodexCli = launcher;
    }
  }
  const { cli, category: launcherCategory } = yield* resolveLauncher(
    explicitCodexCli,
    options,
  );
  const configLabel = codexConfigLabel(roots, options.proposed);
  const refused = yield* withCodex(
    {
      cli: [cli],
      codexHome: roots.codexHome,
      clientName: CLIENT_NAME,
      limit: ANSWER_LIMIT,
    },
    Effect.fnUntraced(function* (codex: Codex) {
      let cursor: string | null = null;
      for (;;) {
        const page: typeof ModelPage.Type = yield* codex.ask(modelList(cursor));
        for (const { model, supportedReasoningEfforts } of page.data) {
          models.set(
            model,
            new Set([
              ...(models.get(model) ?? []),
              ...supportedReasoningEfforts.map((e) => e.reasoningEffort),
            ]),
          );
        }
        cursor = page.nextCursor;
        if (cursor === null) {
          return null;
        }
        if (cursor.length === 0 || seen.has(cursor)) {
          return yield* fail(
            "Codex model/list returned an invalid or repeated cursor",
          );
        }
        seen.add(cursor);
      }
    }),
  ).pipe(
    Effect.catchTags({
      CodexRefused: ({ message }) => Effect.succeed(message),
      CodexGone: ({ message }) => Effect.fail(fail(message)),
    }),
  );
  const entries = yield* Effect.try({
    try: () => parseModelEntries(data),
    catch: (error) => fail(errorMessage(error)),
  });
  const lacking: Array<{ problem: string; wanted: string; seat: string }> = [];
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
      if (supportedEfforts?.has(effort) !== true) {
        lacking.push({
          problem:
            supportedEfforts === undefined
              ? "Missing Codex model"
              : "Unsupported Codex effort",
          wanted: `${slug}@${effort}`,
          seat: `${section}/${role}`,
        });
      }
    }
    if (harness === "claude-code" && !CLAUDE_ALIASES.has(slug)) {
      return yield* fail(
        `Unconfirmed Claude alias for ${section}/${role}: ${slug}`,
      );
    }
  }
  if (lacking.length === 0) {
    return;
  }
  const source = `launcher: ${launcherCategory}, config: ${configLabel}`;
  if (refused !== null) {
    return yield* new ModelNotOffered({
      message: `${refused} (${source})`,
      aboutModels: true,
    });
  }
  const wanted = Map.groupBy(
    lacking,
    (each) => `${each.problem} ${each.wanted}`,
  );
  const problems = [...wanted.values()].flatMap(([first, ...more]) =>
    first === undefined
      ? []
      : `${first.problem} for ${first.seat}${more.length > 0 ? ` and ${String(more.length)} more` : ""}: ${first.wanted}`,
  );
  return yield* new ModelNotOffered({
    message: `${problems.join("; ")} (${source}, catalog: ${String(models.size)} distinct ${models.size === 1 ? "model" : "models"})`,
    aboutModels: true,
  });
});

// Codex must resolve the spawn override to the value the configuration sets: as configured now, or with
// proposed, as it would be once the sync writes it.
const validateCodex = Effect.fn("validateCodex")(function* (
  roots: DeviceRoots,
  enabled: unknown,
  options: ValidateRuntimeOptions,
) {
  const { cli } = yield* resolveLauncher(undefined, options);
  const { config } = yield* withCodex(
    {
      cli: [cli],
      codexHome: roots.codexHome,
      settings: options.proposed
        ? [
            `features.multi_agent_v2.${OVERRIDE_KEY}=${enabled === true ? "true" : "false"}`,
          ]
        : [],
      clientName: CLIENT_NAME,
      limit: ANSWER_LIMIT,
    },
    (codex) => codex.ask(configRead),
  ).pipe(
    Effect.catchTags({
      CodexRefused: ({ message, workspacePolicy }) =>
        Effect.fail(
          workspacePolicy
            ? new ModelNotOffered({ message, aboutModels: false })
            : fail(message),
        ),
      CodexGone: ({ message }) => Effect.fail(fail(message)),
    }),
  );
  const agents = config.features?.multi_agent_v2;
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
  const notOffered =
    models !== undefined && ConfigurationItem.$is("FileConfiguration")(models)
      ? yield* validateModels(roots, models.data, options).pipe(
          Effect.as(null),
          Effect.catchTag("ModelNotOffered", Effect.succeed),
        )
      : null;
  let unresolved: ModelNotOffered | null = null;
  if (
    runtime !== undefined &&
    !ConfigurationItem.$is("FileConfiguration")(runtime) &&
    !ConfigurationItem.$is("BlockedConfiguration")(runtime)
  ) {
    const key = fieldPathKey(["features", "multi_agent_v2", OVERRIDE_KEY]);
    const enabled = runtime.fields.find(
      ([fieldPath]) => fieldPathKey(fieldPath) === key,
    )?.[1];
    unresolved = yield* validateCodex(roots, enabled, options).pipe(
      Effect.as(null),
      Effect.catchTag("ModelNotOffered", Effect.succeed),
    );
  }
  if (notOffered !== null && unresolved !== null) {
    return yield* new ModelNotOffered({
      message: `${notOffered.message}; ${unresolved.message}`,
      aboutModels: true,
    });
  }
  const unchecked = notOffered ?? unresolved;
  if (unchecked !== null) {
    return yield* unchecked;
  }
});

/** Whether the setup's models file differs from the installed one. */
export const changesModels = (
  configurations: ReadonlyArray<ConfigurationItem>,
): boolean =>
  configurations.some((item) => {
    if (
      item.name !== "pstack-models" ||
      !ConfigurationItem.$is("FileConfiguration")(item)
    ) {
      return false;
    }
    try {
      return !fs.readFileSync(item.destination).equals(item.data);
    } catch {
      return true;
    }
  });
