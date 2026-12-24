import * as fs from "node:fs";
import * as path from "node:path";
import { isPublicOnlyEnv } from "@dotfiles/core";
import type { Ending, Say } from "@dotfiles/core";
import {
  AtomicFs,
  CommandRunner,
  HostInfo,
  ProcessLock,
} from "@dotfiles/platform";
import { Console, Effect, Layer } from "effect";
import { jsonText } from "@dotfiles/platform/json";

export const ENGINE_ROOT = path.resolve(import.meta.dir, "../../..");

export const BaseRuntimeLayer = Layer.mergeAll(
  AtomicFs.layer,
  CommandRunner.layer,
  HostInfo.layer,
  ProcessLock.layer,
);

export function resolvedPath(target: string): string {
  try {
    return fs.realpathSync(target);
  } catch {
    return path.resolve(target);
  }
}

export function sayFor(json: boolean): Say {
  return {
    out: (line) => (json ? Console.error(line) : Console.log(line)),
    err: (line) => Console.error(line),
  };
}

export const finishEnding = Effect.fn("finish")(function* (
  ending: Ending,
  json: boolean,
) {
  if (json) {
    yield* Console.log(jsonText(ending, 2));
  }
  return ending.exitCode;
});

export function resolvePublicOnlyFlag(
  booleans: ReadonlySet<string>,
  privateArg: string | undefined,
  env: Readonly<Record<string, string | undefined>>,
):
  | { readonly ok: true; readonly publicOnly: boolean }
  | { readonly ok: false; readonly message: string } {
  const publicOnly = booleans.has("--public-only") || isPublicOnlyEnv(env);
  if (publicOnly && privateArg !== undefined) {
    return {
      ok: false,
      message: "--public-only cannot be combined with --private",
    };
  }
  return { ok: true, publicOnly };
}
