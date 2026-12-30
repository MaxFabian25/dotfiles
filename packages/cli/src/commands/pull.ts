import * as os from "node:os";
import * as path from "node:path";
import {
  LOCK_WAIT_SECONDS,
  PullRunId,
  STEPS,
  SyncStep,
  isFolder,
  isPullRunId,
  pull,
  resolveRoots,
  stopText,
  usageEnding,
} from "@dotfiles/core";
import { ProcessLock } from "@dotfiles/platform";
import { Console, Effect, Layer, Schema } from "effect";
import { parseEndingOptions } from "../options.ts";
import type { OptionSpec } from "../options.ts";
import {
  ENGINE_ROOT,
  finishEnding,
  resolvePublicOnlyFlag,
  resolvedPath,
  sayFor,
} from "../runtime.ts";

function parseWaitSeconds(text: string): number | null {
  const trimmed = text.trim();
  if (trimmed === "") {
    return null;
  }
  const value = Number(trimmed);
  return Number.isNaN(value) ? null : value;
}

function waitSeconds(text: string): number | string {
  const value = parseWaitSeconds(text);
  if (value === null) {
    return `argument --wait: invalid seconds value: '${text}'`;
  }
  return value >= 0 && Number.isFinite(value)
    ? value
    : "argument --wait: give a number of seconds, zero or more";
}

const PULL_SPEC: OptionSpec = {
  values: ["--root", "--private", "--profile", "--wait", "--run-id"],
  booleans: [
    "--public-only",
    "--update",
    "--apply",
    "--notes",
    "--full-audit",
    "--json",
  ],
  check: (flag, value) => {
    if (flag === "--run-id" && !isPullRunId(value)) {
      return "argument --run-id: use 1–96 ASCII letters, digits, hyphens or underscores, starting with a letter or digit; Windows device names are reserved";
    }
    const wait = flag === "--wait" ? waitSeconds(value) : 0;
    return typeof wait === "string" ? wait : null;
  },
  help: [
    "usage: dotfiles pull [-h] [--root ROOT] [--private PRIVATE | --public-only] [--profile PROFILE] [--update] [--apply] [--notes] [--full-audit] [--wait WAIT] [--json] [--run-id ID]",
    "",
    "Pull reviewed dotfiles releases and reconcile this device. Check-only unless --apply is supplied.",
    "",
    "options:",
    "  -h, --help         show this help message and exit",
    "  --root ROOT",
    "  --private PRIVATE",
    "  --public-only      suppress sibling private checkout auto-discovery",
    "  --profile PROFILE  select a host profile from setup/profiles/<id>.toml",
    "  --update           fetch the release (origin/tested, or origin/live of the private repository), fast-forward clean trailing checkouts, keep checkouts already ahead on origin/main, and take the private one back when its release was taken back",
    "  --apply            install the release when each checkout is at or cleanly ahead of it on origin/main (use --update to fetch it)",
    "  --notes            list each of sync's notes in full instead of counting them",
    "  --full-audit       re-read every installed file, deliver the agent bundle again and re-run the installed-tools check",
    "  --wait WAIT        seconds to wait for another pull on this machine before stopping",
    "  --json             write only the ending to stdout, as one JSON document",
    "  --run-id ID        write a receipt for this unique run under the device's dotfiles state folder",
  ].join("\n"),
};

const decodeRunId = Schema.decodeUnknownSync(PullRunId, {
  onExcessProperty: "error",
});

export const runPull = Effect.fn("runPull")(function* (
  args: ReadonlyArray<string>,
  env: Readonly<Record<string, string | undefined>>,
) {
  const read = yield* parseEndingOptions("pull", args, PULL_SPEC);
  if (!read.ok) {
    return read.exitCode;
  }
  const { json } = read;
  const { values, booleans } = read.parsed;
  const privateArg = values.get("--private");
  const publicOnlyRes = resolvePublicOnlyFlag(booleans, privateArg, env);
  if (!publicOnlyRes.ok) {
    yield* Console.error(`Dotfiles pull stopped: ${publicOnlyRes.message}`);
    return yield* finishEnding(
      usageEnding("pull", publicOnlyRes.message),
      json,
    );
  }
  const { publicOnly } = publicOnlyRes;
  const text = values.get("--wait");
  const wait =
    text === undefined ? LOCK_WAIT_SECONDS : (parseWaitSeconds(text) ?? 0);
  const runId = values.get("--run-id");
  const root = resolvedPath(values.get("--root") ?? ENGINE_ROOT);
  for (const [flag, given] of [
    ["--root", root],
    ["--private", privateArg === undefined ? null : resolvedPath(privateArg)],
  ] as const) {
    if (
      given !== null &&
      path.basename(given) === "setup" &&
      !isFolder(path.join(given, "setup"))
    ) {
      const reason = stopText({
        problem: `${flag} takes a whole checkout, and ${given} is its setup folder`,
        step: STEPS.setupFolder(path.dirname(given)),
      });
      yield* Console.error(`Dotfiles pull stopped: ${reason}`);
      return yield* finishEnding(usageEnding("pull", reason), json);
    }
  }
  const { privateRoot: setup } = resolveRoots({
    engineDir: root,
    privateRoot:
      privateArg === undefined
        ? undefined
        : path.join(resolvedPath(privateArg), "setup"),
    publicOnly,
    env,
  });
  const privateSetup = setup === null ? null : path.resolve(root, setup);
  if (privateSetup !== null && path.basename(privateSetup) !== "setup") {
    const reason =
      "AGENT_SETUP_PRIVATE must point to the private checkout's setup directory";
    yield* Console.error(`Dotfiles pull stopped: ${reason}`);
    return yield* finishEnding(usageEnding("pull", reason), json);
  }
  const ending = yield* pull({
    root,
    privateRoot:
      privateSetup === null ? null : resolvedPath(path.dirname(privateSetup)),
    profile: values.get("--profile"),
    update: booleans.has("--update"),
    apply: booleans.has("--apply"),
    notes: booleans.has("--notes"),
    fullAudit: booleans.has("--full-audit"),
    waitSeconds: wait,
    home: os.homedir(),
    platform: process.platform,
    env,
    command: process.argv.join(" "),
    say: sayFor(json),
    syncStdout: json ? 2 : "inherit",
    runId: runId === undefined ? undefined : decodeRunId(runId),
  }).pipe(Effect.provide(Layer.mergeAll(ProcessLock.layer, SyncStep.bun)));
  return yield* finishEnding(ending, json);
});
