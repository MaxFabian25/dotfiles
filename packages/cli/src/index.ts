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
  isWslHost,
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
import { Cause, Console, Effect, Layer, Match } from "effect";

const ENGINE_ROOT = path.resolve(import.meta.dir, "../../..");

const detectTargetOs = (platform: NodeJS.Platform): TargetOs =>
  Match.value(platform).pipe(
    Match.when("win32", () => "windows" as const),
    Match.when("darwin", () => "macos" as const),
    Match.orElse(() => "linux" as const),
  );

interface ParsedFlags {
  readonly values: ReadonlyMap<string, string>;
  readonly booleans: ReadonlySet<string>;
  readonly positionals: ReadonlyArray<string>;
}

function parseArgs(
  args: ReadonlyArray<string>,
  valueFlags: ReadonlySet<string>,
  boolFlags: ReadonlySet<string>,
):
  | { readonly ok: true; readonly parsed: ParsedFlags }
  | {
      readonly ok: false;
      readonly message: string;
    } {
  const values = new Map<string, string>();
  const booleans = new Set<string>();
  const positionals: Array<string> = [];
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i] ?? "";
    if (valueFlags.has(arg)) {
      const next = args[i + 1];
      if (next === undefined || next.startsWith("--")) {
        return { ok: false, message: `Flag ${arg} requires a value` };
      }
      values.set(arg, next);
      i += 1;
    } else if (boolFlags.has(arg)) {
      booleans.add(arg);
    } else if (arg.startsWith("-")) {
      return { ok: false, message: `Unknown option: ${arg}` };
    } else {
      positionals.push(arg);
    }
  }
  return { ok: true, parsed: { values, booleans, positionals } };
}

const BaseRuntimeLayer = Layer.mergeAll(
  AtomicFs.layer,
  CommandRunner.layer,
  HostInfo.layer,
  ProcessLock.layer,
);

const DRIFT_VALUE_FLAGS = new Set(["--public", "--private"]);
const DRIFT_BOOL_FLAGS = new Set([
  "--json",
  "--notes",
  "--full-audit",
  "--expected-unmanaged",
]);

const runDrift = Effect.fn("runDrift")(function* (args: ReadonlyArray<string>) {
  const parsedRes = parseArgs(args, DRIFT_VALUE_FLAGS, DRIFT_BOOL_FLAGS);
  if (!parsedRes.ok) {
    yield* Console.error(`Drift stopped: ${parsedRes.message}`);
    return 2;
  }
  if (parsedRes.parsed.positionals.length > 0) {
    yield* Console.error(
      `Drift stopped: unexpected arguments: ${parsedRes.parsed.positionals.join(" ")}`,
    );
    return 2;
  }

  const publicArg = parsedRes.parsed.values.get("--public");
  const privateArg = parsedRes.parsed.values.get("--private");
  const jsonOutput = parsedRes.parsed.booleans.has("--json");
  const showNotes = parsedRes.parsed.booleans.has("--notes");
  const fullAudit = parsedRes.parsed.booleans.has("--full-audit");
  const applyExpectedUnmanaged = parsedRes.parsed.booleans.has(
    "--expected-unmanaged",
  );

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
    Effect.catchCause((cause) =>
      Effect.gen(function* () {
        yield* Console.error(`Sync stopped: ${Cause.pretty(cause)}`);
        return 3;
      }),
    ),
  );
});

const LEAKS_VALUE_FLAGS = new Set([
  "--public",
  "--private",
  "--message",
  "--pre-push",
]);
const LEAKS_BOOL_FLAGS = new Set<string>();

const runLeaks = Effect.fn("runLeaks")(function* (args: ReadonlyArray<string>) {
  const parsedRes = parseArgs(args, LEAKS_VALUE_FLAGS, LEAKS_BOOL_FLAGS);
  if (!parsedRes.ok) {
    yield* Console.error(`Leak check stopped: ${parsedRes.message}`);
    return 2;
  }
  if (parsedRes.parsed.positionals.length > 0) {
    yield* Console.error(
      `Leak check stopped: unexpected arguments: ${parsedRes.parsed.positionals.join(" ")}`,
    );
    return 2;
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

const CLAIMS_VALUE_FLAGS = new Set([
  "--dir",
  "--name",
  "--who",
  "--hours",
  "--note",
]);
const CLAIMS_BOOL_FLAGS = new Set<string>();

const runClaims = Effect.fn("runClaims")(function* (
  args: ReadonlyArray<string>,
) {
  const sub = args[0] ?? "status";
  const parsedRes = parseArgs(
    args.slice(1),
    CLAIMS_VALUE_FLAGS,
    CLAIMS_BOOL_FLAGS,
  );
  if (!parsedRes.ok) {
    yield* Console.error(`Claims failed: ${parsedRes.message}`);
    return 2;
  }

  const dirOverride = parsedRes.parsed.values.get("--dir");
  const nameFlag =
    parsedRes.parsed.values.get("--name") ?? parsedRes.parsed.positionals[0];
  const whoFlag = parsedRes.parsed.values.get("--who") ?? "dotfiles-cli";
  const hoursRaw = parsedRes.parsed.values.get("--hours");
  const note = parsedRes.parsed.values.get("--note");

  const runEffect = Effect.gen(function* () {
    const hostInfo = yield* HostInfo;
    const hostEnv = yield* hostInfo.current;
    const claimsDir = dirOverride ?? path.join(hostEnv.stateDir, "claims");

    if (sub === "status") {
      const active = yield* listActiveClaims(claimsDir);
      yield* Console.log(JSON.stringify(active, null, 2));
      return 0;
    }
    if (sub === "take") {
      if (nameFlag === undefined) {
        yield* Console.error("claims take requires a claim name");
        return 2;
      }
      const hours =
        hoursRaw !== undefined ? Number.parseFloat(hoursRaw) : undefined;
      const record = yield* takeClaim({
        claimsDir,
        name: nameFlag,
        who: whoFlag,
        hours,
        note,
      });
      yield* Console.log(JSON.stringify(record, null, 2));
      return 0;
    }
    if (sub === "release") {
      if (nameFlag === undefined) {
        yield* Console.error("claims release requires a claim name");
        return 2;
      }
      const released = yield* releaseClaim(claimsDir, nameFlag, whoFlag);
      yield* Console.log(JSON.stringify({ released }));
      return 0;
    }
    yield* Console.error(`Unknown claims subcommand: ${sub}`);
    return 2;
  });

  return yield* runEffect.pipe(
    Effect.provide(BaseRuntimeLayer),
    Effect.catchTag("ClaimConflictError", (conflict) =>
      Effect.gen(function* () {
        yield* Console.error(
          `Claim ${conflict.claim} is held by ${conflict.holder.who} until ${conflict.holder.until}`,
        );
        return 3;
      }),
    ),
    Effect.catch((error) =>
      Effect.gen(function* () {
        yield* Console.error(`Claims failed: ${errorMessage(error)}`);
        return 1;
      }),
    ),
    Effect.catchCause((cause) =>
      Effect.gen(function* () {
        yield* Console.error(`Claims failed: ${Cause.pretty(cause)}`);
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
      wsl: isWslHost(),
    });
    yield* Console.log(info.canonical);
    return 0;
  }
  if (command === "sync") {
    yield* Console.error(
      "Sync stopped: `dotfiles sync` is not yet at parity with Python (pending Wave 3 accepted_installations, codex_runtime, and profile_plugins); use `dotfiles drift [--json] [--notes]` for read-only parity checks",
    );
    return 2;
  }
  if (command === "drift") {
    return yield* runDrift(rest);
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
  try {
    const code = await Effect.runPromise(runCli(process.argv.slice(2)));
    process.exit(code);
  } catch (error) {
    process.stderr.write(`Stopped: ${errorMessage(error)}\n`);
    process.exit(3);
  }
}
