import * as path from "node:path";
import {
  DeviceRoots,
  LeakScanError,
  detectCurrentDevice,
  diffExitCode,
  diffSetup,
  diffToJson,
  errorMessage,
  hashDeviceDescriptor,
  listActiveClaims,
  loadSetup,
  parsePushUpdates,
  refuseLinkedAgentHomes,
  releaseClaim,
  renderDiff,
  resolveRoots,
  scanLeaks,
  takeClaim,
} from "@dotfiles/core";
import type { TargetOs } from "@dotfiles/core";
import {
  AtomicFs,
  CommandRunner,
  DigestCache,
  HostInfo,
  ProcessLock,
} from "@dotfiles/platform";
import { Console, Effect, Layer, Match } from "effect";

const detectTargetOs = (platform: NodeJS.Platform): TargetOs =>
  Match.value(platform).pipe(
    Match.when("win32", () => "windows" as const),
    Match.when("darwin", () => "macos" as const),
    Match.orElse(() => "linux" as const),
  );

function getFlagValue(
  args: ReadonlyArray<string>,
  flag: string,
): string | undefined {
  const idx = args.indexOf(flag);
  if (idx === -1 || idx + 1 >= args.length) {
    return undefined;
  }
  return args[idx + 1];
}

function hasFlag(args: ReadonlyArray<string>, flag: string): boolean {
  return args.includes(flag);
}

const BaseRuntimeLayer = Layer.mergeAll(
  AtomicFs.layer,
  CommandRunner.layer,
  HostInfo.layer,
  ProcessLock.layer,
);

const runSyncCheck = Effect.fn("runSyncCheck")(function* (
  args: ReadonlyArray<string>,
  applyExpectedUnmanaged: boolean,
) {
  if (hasFlag(args, "--apply")) {
    yield* Console.error(
      "Sync stopped: --apply is not yet enabled in the Wave 1 read-only Effect engine; use --check",
    );
    return 2;
  }

  const publicArg = getFlagValue(args, "--public");
  const privateArg = getFlagValue(args, "--private");
  const jsonOutput = hasFlag(args, "--json");
  const showNotes = hasFlag(args, "--notes");
  const fullAudit = hasFlag(args, "--full-audit");

  const runEffect = Effect.gen(function* () {
    yield* refuseLinkedAgentHomes();
    const roots = resolveRoots({
      publicRoot: publicArg,
      privateRoot: privateArg,
    });
    const setup = yield* loadSetup(roots);
    const engineDir = path.dirname(path.resolve(roots.publicRoot));
    const deviceRoots = DeviceRoots.current({ engine: engineDir });
    const device = detectCurrentDevice({ roots: deviceRoots });
    const hostInfo = yield* HostInfo;
    const hostEnv = yield* hostInfo.current;
    const cacheDbPath = path.join(hostEnv.stateDir, "digest-cache.sqlite");

    const diff = yield* Effect.gen(function* () {
      const cache = yield* DigestCache;
      return yield* diffSetup(setup, device, {
        treeOptions: { cache, snapshotOptions: { full: fullAudit } },
        applyExpectedUnmanaged,
      });
    }).pipe(Effect.provide(DigestCache.makeLayer(cacheDbPath)));

    if (jsonOutput) {
      yield* Console.log(diffToJson(diff));
    } else {
      yield* Console.log(renderDiff(diff, { notes: showNotes }).trimEnd());
    }
    return diffExitCode(diff);
  });

  return yield* runEffect.pipe(
    Effect.provide(BaseRuntimeLayer),
    Effect.catch((error) =>
      Effect.gen(function* () {
        yield* Console.error(`Sync stopped: ${errorMessage(error)}`);
        return 3;
      }),
    ),
  );
});

const runLeaks = Effect.fn("runLeaks")(function* (args: ReadonlyArray<string>) {
  const publicArg = getFlagValue(args, "--public") ?? process.cwd();
  const privateArg = getFlagValue(args, "--private");
  const messageArg = getFlagValue(args, "--message");
  const prePushDest = getFlagValue(args, "--pre-push");
  if (privateArg === undefined) {
    yield* Console.error("Leak check stopped: --private <dir> is required");
    return 3;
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
  );
});

const runClaims = Effect.fn("runClaims")(function* (
  args: ReadonlyArray<string>,
) {
  const sub = args[0] ?? "status";
  const claimsDir =
    getFlagValue(args, "--dir") ??
    path.join(DeviceRoots.current().codexHome, "dotfiles", "claims");

  const runEffect = Effect.gen(function* () {
    if (sub === "status") {
      const active = yield* listActiveClaims(claimsDir);
      yield* Console.log(JSON.stringify(active, null, 2));
      return 0;
    }
    if (sub === "take") {
      const name = getFlagValue(args, "--name") ?? args[1];
      const who = getFlagValue(args, "--who") ?? "dotfiles-cli";
      const hoursRaw = getFlagValue(args, "--hours");
      const note = getFlagValue(args, "--note");
      const hours =
        hoursRaw !== undefined ? Number.parseFloat(hoursRaw) : undefined;
      if (name === undefined) {
        yield* Console.error("claims take requires a claim name");
        return 2;
      }
      const record = yield* takeClaim({ claimsDir, name, who, hours, note });
      yield* Console.log(JSON.stringify(record, null, 2));
      return 0;
    }
    if (sub === "release") {
      const name = getFlagValue(args, "--name") ?? args[1];
      const who = getFlagValue(args, "--who") ?? "dotfiles-cli";
      if (name === undefined) {
        yield* Console.error("claims release requires a claim name");
        return 2;
      }
      const released = yield* releaseClaim(claimsDir, name, who);
      yield* Console.log(JSON.stringify({ released }));
      return 0;
    }
    yield* Console.error(`Unknown claims subcommand: ${sub}`);
    return 2;
  });

  return yield* runEffect.pipe(
    Effect.provide(BaseRuntimeLayer),
    Effect.catch((error) =>
      Effect.gen(function* () {
        yield* Console.error(`Claims failed: ${errorMessage(error)}`);
        return 1;
      }),
    ),
  );
});

export const runCli = Effect.fn("runCli")(function* (
  args: ReadonlyArray<string>,
) {
  const command = args[0] ?? "version";
  const rest = args.slice(1);
  if (command === "version") {
    const info = yield* hashDeviceDescriptor({
      id: "dotfiles-cli",
      os: detectTargetOs(process.platform),
      wsl: false,
    });
    yield* Console.log(info.canonical);
    return 0;
  }
  if (command === "sync") {
    return yield* runSyncCheck(rest, true);
  }
  if (command === "drift") {
    return yield* runSyncCheck(rest, false);
  }
  if (command === "leaks") {
    return yield* runLeaks(rest);
  }
  if (command === "claims") {
    return yield* runClaims(rest);
  }
  yield* Console.error(`Unknown dotfiles command: ${command}`);
  return 2;
});

if (import.meta.main) {
  const code = await Effect.runPromise(runCli(process.argv.slice(2)));
  process.exit(code);
}
