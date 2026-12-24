import * as fs from "node:fs";
import * as path from "node:path";
import { runTree } from "@dotfiles/platform";
import type { TreeOutput } from "@dotfiles/platform";
import { Effect, Schema } from "effect";
import { bytesDigest } from "./host-state.ts";
import { osErrorText } from "./portable.ts";
import { STEPS, stopText } from "./stop-steps.ts";
import { which } from "./which.ts";

export class MiseInstallError extends Schema.TaggedError<
  MiseInstallError,
  { readonly brand: unique symbol }
>()("MiseInstallError", {
  message: Schema.String,
}) {}

const INSTALL_TIMEOUT_SECONDS = 900;

export interface MiseInstallOptions {
  /** The command that runs mise, which install appends its arguments to. Null when mise is not on PATH. */
  readonly mise?: ReadonlyArray<string> | null | undefined;
  /** Where mise's own report goes: this process's stdout, or with --json its stderr. */
  readonly stdout?: TreeOutput | undefined;
}

function digestOf(file: string): string {
  return bytesDigest(new Uint8Array(fs.readFileSync(file))).replace(
    /^sha256:/u,
    "",
  );
}

/** Install the tool versions the home mise config pins, once per config contents and again after a failed install.
 * A release writes tool versions and the npm PATH entry into the mise config, and Codex runs through launchers that
 * ask mise for the pinned Node, so each pin has to be installed before the next Codex command. */
export const installTools = Effect.fn("installTools")(function* (
  home: string,
  state: string,
  options?: MiseInstallOptions,
) {
  const config = path.join(home, ".config", "mise", "config.toml");
  const record = path.join(state, "mise-installed.sha256");
  const digest = yield* Effect.try({
    try: () =>
      fs.statSync(config, { throwIfNoEntry: false })?.isFile() === true
        ? digestOf(config)
        : null,
    catch: (error) => new MiseInstallError({ message: osErrorText(error) }),
  });
  if (digest === null) {
    return;
  }
  const installed = yield* Effect.try({
    try: () =>
      fs.statSync(record, { throwIfNoEntry: false })?.isFile() === true
        ? fs.readFileSync(record, "utf8").trim()
        : null,
    catch: (error) => new MiseInstallError({ message: osErrorText(error) }),
  });
  if (installed === digest) {
    return;
  }
  const mise =
    options?.mise !== undefined
      ? options.mise
      : (() => {
          const found = which("mise", { includeCurrentDirectory: false });
          return found === null ? null : [found];
        })();
  if (mise === null) {
    return yield* new MiseInstallError({
      message: stopText({
        problem: `${config} pins tools, but mise is not on PATH to install them`,
        step: STEPS.installMise(),
      }),
    });
  }
  // mise also reads version files in the folder it runs in, so it runs in the home folder, not the pull's checkout.
  const result = yield* runTree({
    cmd: [...mise, "--cd", home, "install", "--yes"],
    timeoutSeconds: INSTALL_TIMEOUT_SECONDS,
    stdout: options?.stdout ?? "inherit",
    stderr: "inherit",
  }).pipe(
    Effect.catchTags({
      TreeTimeoutError: () =>
        new MiseInstallError({
          message: stopText({
            problem: `mise install, for the tools that ${config} pins, did not finish within ${String(INSTALL_TIMEOUT_SECONDS)} seconds`,
            step: STEPS.pullAgain(),
          }),
        }),
      TreeSpawnError: (error) =>
        new MiseInstallError({
          message: `mise install did not start: ${error.message}`,
        }),
    }),
  );
  if (result.exitCode !== 0) {
    return yield* new MiseInstallError({
      message: stopText({
        problem: `mise install, for the tools that ${config} pins, exited ${String(result.exitCode)}`,
        step: STEPS.lookAbove("mise"),
      }),
    });
  }
  yield* Effect.try({
    try: () => {
      fs.mkdirSync(state, { recursive: true });
      fs.writeFileSync(record, `${digest}\n`, "utf8");
    },
    catch: (error) => new MiseInstallError({ message: osErrorText(error) }),
  });
});
