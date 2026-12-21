import * as os from "node:os";
import {
  SyncStep,
  resolveBun,
  schedule,
  usageEnding,
  userName,
} from "@dotfiles/core";
import { Console, Effect } from "effect";
import { parseEndingOptions } from "../options.ts";
import type { OptionSpec } from "../options.ts";
import {
  ENGINE_ROOT,
  finishEnding,
  resolvePublicOnlyFlag,
  resolvedPath,
  sayFor,
} from "../runtime.ts";

const SCHEDULE_SPEC: OptionSpec = {
  values: ["--root", "--private", "--profile"],
  booleans: ["--public-only", "--install", "--json"],
  help: [
    "usage: dotfiles schedule [-h] [--root ROOT] [--private PRIVATE | --public-only] [--profile PROFILE] [--install] [--json]",
    "",
    "options:",
    "  -h, --help         show this help message and exit",
    "  --root ROOT",
    "  --private PRIVATE",
    "  --public-only      schedule public-only pulls without a private checkout",
    "  --profile PROFILE  select a host profile from setup/profiles/<id>.toml",
    "  --install          install and enable the local schedule",
    "  --json             write only the ending to stdout, as one JSON document",
  ].join("\n"),
};

export const runSchedule = Effect.fn("runSchedule")(function* (
  args: ReadonlyArray<string>,
  env: Readonly<Record<string, string | undefined>>,
) {
  const read = yield* parseEndingOptions("schedule", args, SCHEDULE_SPEC);
  if (!read.ok) {
    return read.exitCode;
  }
  const { json } = read;
  const { values, booleans } = read.parsed;
  const privateArg = values.get("--private");
  const publicOnlyRes = resolvePublicOnlyFlag(booleans, privateArg, env);
  if (!publicOnlyRes.ok) {
    yield* Console.error(`Dotfiles schedule stopped: ${publicOnlyRes.message}`);
    return yield* finishEnding(
      usageEnding("schedule", publicOnlyRes.message),
      json,
    );
  }
  const { publicOnly } = publicOnlyRes;
  const privateRoot =
    publicOnly || privateArg === undefined ? null : resolvedPath(privateArg);
  const ending = yield* schedule({
    root: resolvedPath(values.get("--root") ?? ENGINE_ROOT),
    privateRoot,
    profile: values.get("--profile"),
    install: booleans.has("--install"),
    home: os.homedir(),
    platform: process.platform,
    env,
    bun: resolveBun({ env }),
    user: userName(env),
    uid: process.getuid?.() ?? 0,
    say: sayFor(json),
    syncStdout: json ? 2 : "inherit",
  }).pipe(Effect.provide(SyncStep.bun));
  return yield* finishEnding(ending, json);
});
