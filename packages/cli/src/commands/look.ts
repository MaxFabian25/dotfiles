import * as os from "node:os";
import { look, pullJob } from "@dotfiles/core";
import { Console, Effect } from "effect";
import { parseStandardOptions } from "../options.ts";
import type { OptionSpec } from "../options.ts";
import {
  ENGINE_ROOT,
  resolvePublicOnlyFlag,
  resolvedPath,
  sayFor,
} from "../runtime.ts";

const LOOK_SPEC: OptionSpec = {
  values: ["--root", "--private"],
  booleans: ["--public-only"],
  help: [
    "usage: dotfiles look [-h] [--root ROOT] [--private PRIVATE | --public-only]",
    "",
    "Start the scheduled pull when origin names a release (tested, or a private live) that this device neither has nor has",
    "tried. Does nothing while a pull runs or while the schedule is stopped. `dotfiles schedule --install` runs this every two minutes.",
    "",
    "options:",
    "  -h, --help         show this help message and exit",
    "  --root ROOT",
    "  --private PRIVATE",
    "  --public-only      look without a private checkout",
  ].join("\n"),
};

export const runLook = Effect.fn("runLook")(function* (
  args: ReadonlyArray<string>,
  env: Readonly<Record<string, string | undefined>>,
) {
  const read = yield* parseStandardOptions(
    "Dotfiles look stopped",
    args,
    LOOK_SPEC,
  );
  if (!read.ok) return read.exitCode;
  const { values, booleans } = read.parsed;
  const privateArg = values.get("--private");
  const publicOnly = resolvePublicOnlyFlag(booleans, privateArg, env);
  if (!publicOnly.ok) {
    yield* Console.error(`Dotfiles look stopped: ${publicOnly.message}`);
    return 2;
  }
  const job = pullJob(process.platform, process.getuid?.() ?? 0);
  if (job === null) {
    yield* Console.error(
      "Dotfiles look stopped: it needs systemd or launchd, and here the scheduled pull runs every half hour without it",
    );
    return 2;
  }
  return yield* look({
    root: resolvedPath(values.get("--root") ?? ENGINE_ROOT),
    privateRoot:
      publicOnly.publicOnly || privateArg === undefined
        ? null
        : resolvedPath(privateArg),
    home: os.homedir(),
    env,
    job,
    say: sayFor(false),
  }).pipe(
    Effect.as(0),
    Effect.catchTags({
      // No answer from origin is no fault of this device. The pull's own run stops on it and says so.
      PullError: (error) =>
        Console.error(`Dotfiles look: ${error.message}`).pipe(Effect.as(0)),
      LookError: (error) =>
        Console.error(`Dotfiles look stopped: ${error.message}`).pipe(
          Effect.as(3),
        ),
    }),
  );
});
