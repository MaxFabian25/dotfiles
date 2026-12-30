import * as os from "node:os";
import * as path from "node:path";
import {
  DeviceRoots,
  RUNTIME_DEVICES,
  RUNTIME_PIN_FILE,
  readRuntimePins,
  resolveRoots,
  reviewCodexRuntime,
  verifyCodexRuntime,
} from "@dotfiles/core";
import { Console, Effect, Result } from "effect";
import { parseStandardOptions } from "../options.ts";
import type { OptionSpec } from "../options.ts";

const CODEX_RUNTIME_HELP = [
  "usage: dotfiles codex-runtime [-h] {review,verify} ...",
  "",
  "OpenAI's Codex workspace runtime on Linux and macOS, and the openai-primary-runtime plugin catalog inside it.",
  "",
  "positional arguments:",
  "  {review,verify}",
  "    review        compare the pins with each LATEST.json; --write rewrites them",
  "    verify        re-hash this device's bundle and compare it with the pin",
  "",
  "options:",
  "  -h, --help      show this help message and exit",
].join("\n");

const CODEX_RUNTIME_REVIEW_SPEC: OptionSpec = {
  values: ["--public", "--private"],
  booleans: ["--write"],
  help: [
    "usage: dotfiles codex-runtime review [-h] [--write] [--public PUBLIC] [--private PRIVATE]",
    "",
    "options:",
    "  -h, --help         show this help message and exit",
    "  --write            download, verify and rewrite setup/codex-runtime.toml",
    "  --public PUBLIC",
    "  --private PRIVATE",
  ].join("\n"),
};

const CODEX_RUNTIME_VERIFY_SPEC: OptionSpec = {
  values: ["--public"],
  help: [
    "usage: dotfiles codex-runtime verify [-h] [--public PUBLIC]",
    "",
    "options:",
    "  -h, --help         show this help message and exit",
    "  --public PUBLIC",
  ].join("\n"),
};

export const runCodexRuntime = Effect.fn("runCodexRuntime")(function* (
  args: ReadonlyArray<string>,
  env: Readonly<Record<string, string | undefined>>,
) {
  const sub = args[0];
  if (sub === undefined) {
    yield* Console.error(
      "usage: dotfiles codex-runtime [-h] {review,verify} ...\n" +
        "dotfiles codex-runtime: error: the following arguments are required: command",
    );
    return 2;
  }
  if (sub === "-h" || sub === "--help") {
    yield* Console.log(CODEX_RUNTIME_HELP);
    return 0;
  }
  const rest = args.slice(1);
  if (sub === "review") {
    const parsedRes = yield* parseStandardOptions(
      "dotfiles codex-runtime review: error",
      rest,
      CODEX_RUNTIME_REVIEW_SPEC,
    );
    if (!parsedRes.ok) {
      return parsedRes.exitCode;
    }
    const roots = resolveRoots({
      publicRoot: parsedRes.parsed.values.get("--public"),
      privateRoot: parsedRes.parsed.values.get("--private"),
      env,
    });
    return yield* reviewCodexRuntime(roots, {
      write: parsedRes.parsed.booleans.has("--write"),
    });
  }
  if (sub === "verify") {
    const parsedRes = yield* parseStandardOptions(
      "dotfiles codex-runtime verify: error",
      rest,
      CODEX_RUNTIME_VERIFY_SPEC,
    );
    if (!parsedRes.ok) {
      return parsedRes.exitCode;
    }
    const roots = resolveRoots({
      publicRoot: parsedRes.parsed.values.get("--public"),
      env,
    });
    const pinPath = path.join(roots.publicRoot, RUNTIME_PIN_FILE);
    const errors: Array<string> = [];
    const pin = readRuntimePins(pinPath, errors)?.find(
      ({ target }) =>
        RUNTIME_DEVICES[target].os === process.platform &&
        RUNTIME_DEVICES[target].machine === os.machine(),
    );
    if (pin === undefined) {
      yield* Console.error(
        errors.length > 0
          ? errors.join("\n")
          : `${pinPath}: no runtime pin for ${process.platform} on ${os.machine()}`,
      );
      return 3;
    }
    const home = env["HOME"] ?? env["USERPROFILE"];
    const deviceRoots = DeviceRoots.current({
      ...(home !== undefined && home !== "" ? { home } : {}),
      env,
    });
    const verified = yield* Effect.result(verifyCodexRuntime(pin, deviceRoots));
    if (Result.isFailure(verified)) {
      yield* Console.error(verified.failure.message);
      return 3;
    }
    return verified.success;
  }
  yield* Console.error(`Unknown codex-runtime subcommand: ${sub}`);
  return 2;
});
