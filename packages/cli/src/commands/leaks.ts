import * as path from "node:path";
import {
  LeakScanError,
  errorMessage,
  parsePushUpdates,
  scanLeaks,
} from "@dotfiles/core";
import { Cause, Console, Effect } from "effect";
import { parseStandardOptions } from "../options.ts";
import type { OptionSpec } from "../options.ts";
import { BaseRuntimeLayer, ENGINE_ROOT } from "../runtime.ts";

const LEAKS_SPEC: OptionSpec = {
  values: ["--public", "--private", "--message", "--pre-push"],
  help: [
    "usage: dotfiles leaks [-h] --private DIR [--public DIR] [--message FILE | --pre-push REMOTE]",
    "",
    "Scan public files or a PR message against the private denylist.",
    "",
    "options:",
    "  -h, --help         show this help message and exit",
    "  --public DIR       public checkout root (default: engine root)",
    "  --private DIR      private checkout root (required)",
    "  --message FILE     scan an additional message file",
    "  --pre-push REMOTE  read git pre-push updates from stdin for REMOTE",
  ].join("\n"),
};

export const runLeaks = Effect.fn("runLeaks")(function* (
  args: ReadonlyArray<string>,
) {
  const parsedRes = yield* parseStandardOptions(
    "Leak check stopped",
    args,
    LEAKS_SPEC,
  );
  if (!parsedRes.ok) {
    return parsedRes.exitCode;
  }

  const publicArg = parsedRes.parsed.values.get("--public") ?? ENGINE_ROOT;
  const privateArg = parsedRes.parsed.values.get("--private");
  const messageArg = parsedRes.parsed.values.get("--message");
  const prePushDest = parsedRes.parsed.values.get("--pre-push");
  if (privateArg === undefined) {
    yield* Console.error("Leak check stopped: --private <dir> is required");
    return 3;
  }
  if (messageArg !== undefined && prePushDest !== undefined) {
    yield* Console.error(
      "Leak check stopped: --message and --pre-push are mutually exclusive",
    );
    return 2;
  }

  const runEffect = Effect.gen(function* () {
    const publicRoot = path.resolve(publicArg);
    const privateRoot = path.resolve(privateArg);
    let pushed = undefined;
    if (prePushDest !== undefined) {
      const stdinText = yield* Effect.tryPromise({
        // oxlint-disable-next-line anti-slop/require-try-promise-abort-signal -- Bun.stdin.text has no AbortSignal parameter
        try: () => Bun.stdin.text(),
        catch: (error) =>
          new LeakScanError({
            message: `Cannot read stdin: ${errorMessage(error)}`,
          }),
      });
      pushed = yield* parsePushUpdates(publicRoot, stdinText, prePushDest);
    }
    const hits = yield* scanLeaks({
      publicRoot,
      privateRoot,
      messageFile: messageArg,
      pushed,
    });
    for (const hit of hits) {
      yield* Console.log(hit);
    }
    yield* Console.error(
      `${String(hits.length)} places hold a string the private denylist names`,
    );
    return hits.length > 0 ? 1 : 0;
  });

  return yield* runEffect.pipe(
    Effect.provide(BaseRuntimeLayer),
    Effect.catch((error) =>
      Effect.gen(function* () {
        yield* Console.error(`Leak check stopped: ${errorMessage(error)}`);
        return 3;
      }),
    ),
    Effect.catchCause((cause) =>
      Effect.gen(function* () {
        yield* Console.error(`Leak check stopped: ${Cause.pretty(cause)}`);
        return 3;
      }),
    ),
  );
});
