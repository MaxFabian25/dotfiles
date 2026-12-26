import {
  errorMessage,
  hashDeviceDescriptor,
  isWslHost,
  listenForPullStopSignals,
} from "@dotfiles/core";
import type { TargetOs } from "@dotfiles/core";
import { Cause, Console, Effect, Exit, Match, Runtime } from "effect";
import { runBuild } from "./commands/build.ts";
import { runClaims } from "./commands/claims.ts";
import { runCodexRuntime } from "./commands/codex-runtime.ts";
import { runDrift } from "./commands/drift.ts";
import { runFeeds } from "./commands/feeds.ts";
import { runLeaks } from "./commands/leaks.ts";
import { runLock } from "./commands/lock.ts";
import { runLook } from "./commands/look.ts";
import { runPull } from "./commands/pull.ts";
import { runSchedule } from "./commands/schedule.ts";
import { runSync } from "./commands/sync.ts";

const detectTargetOs = (platform: NodeJS.Platform): TargetOs =>
  Match.value(platform).pipe(
    Match.when("win32", () => "windows" as const),
    Match.when("darwin", () => "macos" as const),
    Match.orElse(() => "linux" as const),
  );

const TOP_LEVEL_COMMANDS = [
  {
    name: "version",
    summary: "print the canonical device descriptor",
  },
  {
    name: "sync",
    summary: "plan or reconcile installed skills, plugins, rules and tools",
  },
  {
    name: "drift",
    summary: "compare two rendered setup roots",
  },
  {
    name: "leaks",
    summary: "scan public files or a PR message against the private denylist",
  },
  {
    name: "claims",
    summary: "inspect, take, wait on or release maintenance claims",
  },
  {
    name: "build",
    summary: "build locked packages into an isolated output directory",
  },
  {
    name: "lock",
    summary: "preview or write setup lock digests",
  },
  {
    name: "pull",
    summary: "pull reviewed releases and reconcile this device",
  },
  {
    name: "look",
    summary: "start the scheduled pull when a new release is out",
  },
  {
    name: "schedule",
    summary: "render or install the local pull schedule",
  },
  {
    name: "codex-runtime",
    summary: "review or verify the pinned Linux Codex workspace runtime",
  },
  {
    name: "feeds",
    summary: "audit, scan, triage and advance upstream skill feeds",
  },
] as const;

type TopLevelCommandName = (typeof TOP_LEVEL_COMMANDS)[number]["name"];

export const CLI_COMMAND_NAMES: ReadonlyArray<TopLevelCommandName> =
  TOP_LEVEL_COMMANDS.map((entry) => entry.name);

export const TOP_LEVEL_HELP = [
  `usage: dotfiles [-h] {${CLI_COMMAND_NAMES.join(",")}} ...`,
  "",
  "Manage reviewed dotfiles packages, locks, device reconciliation and releases.",
  "",
  "commands:",
  ...TOP_LEVEL_COMMANDS.map(
    (entry) => `  ${entry.name.padEnd(15)} ${entry.summary}`,
  ),
  "",
  "options:",
  "  -h, --help      show this help message and exit",
].join("\n");

const isTopLevelCommand = (value: string): value is TopLevelCommandName =>
  TOP_LEVEL_COMMANDS.some((entry) => entry.name === value);

export const runCli = Effect.fn("runCli")(function* (
  args: ReadonlyArray<string>,
  env: Readonly<Record<string, string | undefined>> = process.env,
) {
  const command = args[0] ?? "version";
  if (command === "-h" || command === "--help" || command === "help") {
    yield* Console.log(TOP_LEVEL_HELP);
    return 0;
  }
  const rest = args.slice(1);
  if (!isTopLevelCommand(command)) {
    yield* Console.error(`Unknown dotfiles command: ${command}`);
    return 2;
  }
  switch (command) {
    case "version": {
      const info = yield* hashDeviceDescriptor({
        id: "dotfiles-cli",
        os: detectTargetOs(process.platform),
        wsl: isWslHost(),
      });
      yield* Console.log(info.canonical);
      return 0;
    }
    case "sync":
      return yield* runSync(rest, env);
    case "drift":
      return yield* runDrift(rest, env);
    case "leaks":
      return yield* runLeaks(rest);
    case "claims":
      return yield* runClaims(rest);
    case "build":
      return yield* runBuild(rest, env);
    case "lock":
      return yield* runLock(rest, env);
    case "pull":
      return yield* runPull(rest, env);
    case "look":
      return yield* runLook(rest, env);
    case "schedule":
      return yield* runSchedule(rest, env);
    case "codex-runtime":
      return yield* runCodexRuntime(rest, env);
    case "feeds":
      return yield* runFeeds(rest, env);
  }
});

if (import.meta.main) {
  const args = process.argv.slice(2);
  if (args[0] === "pull") {
    // Pull's scoped listeners handle interruption. Keep the signal disposition through process exit
    // so a late stop cannot replace the result once those scopes have closed.
    listenForPullStopSignals(() => undefined);
  }
  const exit = await Effect.runPromiseExit(runCli(args));
  if (Exit.isSuccess(exit)) {
    process.exit(exit.value);
  }
  // A signal that stopped a child on this run's behalf ends the run as an interruption whose code is 128 plus the
  // signal's number, once the run's finalizers have given back its lock and removed its records.
  if (Cause.hasInterruptsOnly(exit.cause)) {
    Runtime.defaultTeardown(exit, (code) => process.exit(code));
  } else {
    process.stderr.write(
      `Stopped: ${errorMessage(Cause.squash(exit.cause))}\n`,
    );
    process.exit(3);
  }
}
