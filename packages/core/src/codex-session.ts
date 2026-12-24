import * as BunChildProcessSpawner from "@effect/platform-bun/BunChildProcessSpawner";
import * as BunFileSystem from "@effect/platform-bun/BunFileSystem";
import * as BunPath from "@effect/platform-bun/BunPath";
import { CodexGone, codexSession } from "@dotfiles/platform/codex";
import type { Codex, CodexRefused } from "@dotfiles/platform/codex";
import { Effect, Layer } from "effect";
import type { Duration } from "effect";
import { errorMessage, nativeCliEnvironment } from "./host-state.ts";
import { interruptOnStopSignals } from "./pull/lock-signals.ts";

export interface WithCodexOptions {
  /** The Codex command without `app-server`. */
  readonly cli: ReadonlyArray<string>;
  readonly codexHome: string | undefined;
  /** Settings for this session only, each as `key=value`. */
  readonly settings?: ReadonlyArray<string> | undefined;
  readonly env?: Readonly<Record<string, string | undefined>> | undefined;
  readonly cwd?: string | undefined;
  readonly clientName: string;
  readonly experimentalApi?: boolean | undefined;
  /** How long Codex may take for each answer. */
  readonly limit: Duration.Input;
}

const spawner = BunChildProcessSpawner.layer.pipe(
  Layer.provide(Layer.merge(BunFileSystem.layer, BunPath.layer)),
);

/** Ask this machine's Codex something. Codex has stopped when this ends, also after SIGHUP, SIGINT or SIGTERM. */
export const withCodex = <A, E>(
  options: WithCodexOptions,
  use: (codex: Codex) => Effect.Effect<A, E>,
): Effect.Effect<A, E | CodexGone | CodexRefused> =>
  Effect.gen(function* () {
    const [program = "codex", ...args] = options.cli;
    const env = yield* Effect.try({
      try: () => nativeCliEnvironment(options.env),
      catch: (error) =>
        new CodexGone({
          method: "initialize",
          why: "not-started",
          reason: `Codex did not start (${errorMessage(error)})`,
          errorLines: [],
        }),
    });
    return yield* codexSession({
      command: [
        program,
        ...args,
        "app-server",
        "--stdio",
        ...(options.settings ?? []).flatMap((setting) => ["-c", setting]),
      ],
      env,
      home: options.codexHome,
      cwd: options.cwd,
      clientName: options.clientName,
      experimentalApi: options.experimentalApi,
      limit: options.limit,
    });
  }).pipe(
    Effect.flatMap(use),
    Effect.scoped,
    Effect.provide(spawner),
    interruptOnStopSignals,
  );
