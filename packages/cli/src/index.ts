import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { parseArgs as parseNodeArgs } from "node:util";
import {
  AcceptedApply,
  AcceptedInstallations,
  BuildError,
  DeviceRoots,
  HostRehearsal,
  RUNTIME_PIN_FILE,
  applySync,
  auditFeeds,
  buildFeedPlan,
  decodeFeedScanReport,
  failureText,
  installTools,
  markFeedReviewed,
  readRuntimePin,
  reviewCodexRuntime,
  scanFeeds,
  stateFolder,
  validateRuntime,
  verifyCodexRuntime,
  DescriptionError,
  HostProfileError,
  Install,
  LeakScanError,
  PackageBuilder,
  SourceCache,
  detectCurrentDevice,
  deviceForProfile,
  diffExitCode,
  diffSetup,
  diffToJson,
  errorMessage,
  findStaleOrEditedEntries,
  hashDeviceDescriptor,
  isInstallManaged,
  isPublicOnlyEnv,
  isPullRunId,
  isPlatform,
  isWslHost,
  listActiveClaims,
  loadSetup,
  nativePlatform,
  parsePushUpdates,
  planExitCode,
  planSummary,
  planSync,
  refuseLinkedAgentHomes,
  refreshLocks,
  releaseClaim,
  samePath,
  renderDiff,
  renderRoot,
  resolveHostProfile,
  resolveRoots,
  rootOf,
  scanLeaks,
  setupForPlatform,
  staleEntries,
  takeClaim,
  waitClaim,
  helpEnding,
  listenForPullStopSignals,
  LOCK_WAIT_SECONDS,
  pull,
  PullRunId,
  resolveBun,
  schedule,
  SyncStep,
  usageEnding,
  userName,
} from "@dotfiles/core";
import type {
  Ending,
  FeedPlan,
  FeedScanReport,
  Package,
  Plan,
  Say,
  SyncEnding,
  TargetOs,
  Visibility,
} from "@dotfiles/core";
import {
  AtomicFs,
  CommandRunner,
  DigestCache,
  HostInfo,
  ProcessLock,
} from "@dotfiles/platform";
import {
  Cause,
  Console,
  Effect,
  Exit,
  Layer,
  Match,
  Result,
  Runtime,
  Schema,
} from "effect";

// A sync that refuses to plan: its message follows "Sync stopped:".
class SyncRefused extends Schema.TaggedError<
  SyncRefused,
  { readonly brand: unique symbol }
>()("SyncRefused", {
  message: Schema.String,
}) {}

const ENGINE_ROOT = path.resolve(import.meta.dir, "../../..");

const detectTargetOs = (platform: NodeJS.Platform): TargetOs =>
  Match.value(platform).pipe(
    Match.when("win32", () => "windows" as const),
    Match.when("darwin", () => "macos" as const),
    Match.orElse(() => "linux" as const),
  );

interface ParsedFlags {
  readonly values: ReadonlyMap<string, string>;
  readonly multiValues: ReadonlyMap<string, ReadonlyArray<string>>;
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
  const multiValues = new Map<string, Array<string>>();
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
      const list = multiValues.get(arg) ?? [];
      list.push(next);
      multiValues.set(arg, list);
      i += 1;
    } else if (boolFlags.has(arg)) {
      booleans.add(arg);
    } else if (arg.startsWith("-")) {
      return { ok: false, message: `Unknown option: ${arg}` };
    } else {
      positionals.push(arg);
    }
  }
  return { ok: true, parsed: { values, multiValues, booleans, positionals } };
}

const BaseRuntimeLayer = Layer.mergeAll(
  AtomicFs.layer,
  CommandRunner.layer,
  HostInfo.layer,
  ProcessLock.layer,
);

const DRIFT_VALUE_FLAGS = new Set(["--public", "--private", "--profile"]);
const DRIFT_BOOL_FLAGS = new Set([
  "--json",
  "--notes",
  "--full-audit",
  "--expected-unmanaged",
  "--public-only",
]);

const runDrift = Effect.fn("runDrift")(function* (
  args: ReadonlyArray<string>,
  env: Readonly<Record<string, string | undefined>>,
) {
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
  const profileArg = parsedRes.parsed.values.get("--profile");
  const publicOnly =
    parsedRes.parsed.booleans.has("--public-only") || isPublicOnlyEnv(env);
  if (publicOnly && privateArg !== undefined) {
    yield* Console.error(
      "Drift stopped: --public-only cannot be combined with --private",
    );
    return 2;
  }
  const jsonOutput = parsedRes.parsed.booleans.has("--json");
  const showNotes = parsedRes.parsed.booleans.has("--notes");
  const fullAudit = parsedRes.parsed.booleans.has("--full-audit");
  const applyExpectedUnmanaged = parsedRes.parsed.booleans.has(
    "--expected-unmanaged",
  );

  const runEffect = Effect.gen(function* () {
    yield* refuseLinkedAgentHomes(env);
    const roots = yield* Effect.try({
      try: () =>
        resolveRoots({
          publicRoot: publicArg,
          privateRoot: privateArg,
          publicOnly: publicOnly ? true : undefined,
          env,
        }),
      catch: (error) =>
        error instanceof DescriptionError
          ? error
          : new DescriptionError({ problems: [errorMessage(error)] }),
    });
    const setup = yield* loadSetup(roots);
    const engineDir = path.dirname(path.resolve(roots.publicRoot));
    const deviceRoots = DeviceRoots.current({ engine: engineDir, env });
    const detected = detectCurrentDevice({ roots: deviceRoots, env });
    const profile = yield* Effect.try({
      try: () =>
        resolveHostProfile({
          profiles: setup.profiles,
          expectedUnmanaged: setup.expectedUnmanaged[detected.deviceList],
          accountHomes: setup.accountHomes[detected.deviceList],
          platform: detected.platform,
          wsl: detected.wsl,
          home: deviceRoots.home,
          cliProfile: profileArg,
          env,
        }),
      catch: (error) =>
        error instanceof HostProfileError
          ? error
          : new HostProfileError({ message: errorMessage(error) }),
    });
    const device = deviceForProfile(detected, profile);
    const hostInfo = yield* HostInfo;
    const hostEnv = yield* hostInfo.current;
    const cacheDbPath = path.join(hostEnv.stateDir, "digest-cache.sqlite");

    const diff = yield* Effect.gen(function* () {
      const cache = yield* DigestCache;
      return yield* diffSetup(setup, device, {
        treeOptions: { cache, snapshotOptions: { full: fullAudit } },
        applyExpectedUnmanaged,
        profile,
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

const SYNC_VALUE_FLAGS = new Set([
  "--public",
  "--private",
  "--install-root",
  "--ending",
  "--profile",
]);
const SYNC_BOOL_FLAGS = new Set([
  "--apply",
  "--check",
  "--candidate",
  "--json",
  "--notes",
  "--public-only",
]);

const runSync = Effect.fn("runSync")(function* (
  args: ReadonlyArray<string>,
  env: Readonly<Record<string, string | undefined>>,
) {
  const parsedRes = parseArgs(args, SYNC_VALUE_FLAGS, SYNC_BOOL_FLAGS);
  if (!parsedRes.ok) {
    yield* Console.error(`Sync stopped: ${parsedRes.message}`);
    return 2;
  }
  const { values, booleans, positionals } = parsedRes.parsed;
  if (positionals.length > 0) {
    yield* Console.error(
      `Sync stopped: unexpected arguments: ${positionals.join(" ")}`,
    );
    return 2;
  }
  const publicOnly = booleans.has("--public-only") || isPublicOnlyEnv(env);
  if (publicOnly && values.get("--private") !== undefined) {
    yield* Console.error(
      "Sync stopped: --public-only cannot be combined with --private",
    );
    return 2;
  }
  const modes = ["--apply", "--check", "--candidate"].filter((flag) =>
    booleans.has(flag),
  );
  if (modes.length > 1) {
    yield* Console.error(
      `Sync stopped: ${modes.join(" and ")} cannot be combined`,
    );
    return 2;
  }
  const jsonOutput = booleans.has("--json");
  const showNotes = booleans.has("--notes");
  const ending = values.get("--ending");
  const profileArg = values.get("--profile");

  const applying = booleans.has("--apply");
  const candidate = booleans.has("--candidate");
  const installRoot = values.get("--install-root");
  if (installRoot !== undefined && (candidate || ending === undefined)) {
    yield* Console.error(
      "Sync stopped: --install-root requires --ending and cannot be combined with --candidate",
    );
    return 2;
  }
  const assessment: { plan?: Plan } = {};
  const backups: Array<string> = [];
  const runEffect = Effect.gen(function* () {
    yield* refuseLinkedAgentHomes(env);
    const roots = yield* Effect.try({
      try: () =>
        resolveRoots({
          publicRoot: values.get("--public"),
          privateRoot: values.get("--private"),
          publicOnly: publicOnly ? true : undefined,
          env,
        }),
      catch: (error) =>
        error instanceof DescriptionError
          ? error
          : new DescriptionError({ problems: [errorMessage(error)] }),
    });
    const setup = yield* loadSetup(roots);
    // Pull reads a temporary release but builds plugins where the hosts can keep using them.
    const engineDir =
      installRoot === undefined
        ? path.dirname(path.resolve(roots.publicRoot))
        : path.resolve(installRoot);
    const deviceRoots = DeviceRoots.current({ engine: engineDir, env });
    const installed = deviceRoots.installedEngine();
    // A candidate's engine is not the one Claude installs from, so its plan also lists the plugin builds
    // it cannot see as changes. Only a stop or a blocker tells whether the pull could apply the release.
    if (
      installed !== undefined &&
      !samePath(installed, engineDir) &&
      !candidate
    ) {
      return yield* new SyncRefused({
        message: `this device installs from the checkout at ${installed}, whose plugin builds this engine at ${engineDir} cannot see; run bun packages/cli/src/index.ts sync or bun packages/cli/src/index.ts pull from that checkout`,
      });
    }
    const detected = detectCurrentDevice({ roots: deviceRoots, env });
    const profile = yield* Effect.try({
      try: () =>
        resolveHostProfile({
          profiles: setup.profiles,
          expectedUnmanaged: setup.expectedUnmanaged[detected.deviceList],
          accountHomes: setup.accountHomes[detected.deviceList],
          platform: detected.platform,
          wsl: detected.wsl,
          home: deviceRoots.home,
          cliProfile: profileArg,
          env,
        }),
      catch: (error) =>
        error instanceof HostProfileError
          ? error
          : new HostProfileError({ message: errorMessage(error) }),
    });
    const device = deviceForProfile(detected, profile);
    const hostInfo = yield* HostInfo;
    const hostEnv = yield* hostInfo.current;
    const cacheDbPath = path.join(hostEnv.stateDir, "digest-cache.sqlite");
    const projected = setupForPlatform(setup, device.platform, { profile });
    const plan = yield* Effect.gen(function* () {
      const cache = yield* DigestCache;
      const treeOptions = { treeOptions: { cache }, profile };
      let current: Plan = yield* planSync(setup, device, treeOptions);
      assessment.plan = current;
      if (candidate) {
        // The apply step, which a candidate never reaches, validates changed settings and checks each
        // file against the copy it last accepted, and a pull stops there too.
        const owner = new AcceptedInstallations(projected, device, { profile });
        yield* validateRuntime(owner.configurations, device.roots, {
          proposed: true,
        });
        const observations = current.observations;
        yield* Effect.try({
          try: () => {
            new AcceptedApply(owner).rehearse(observations);
            new HostRehearsal(projected, device, current).run();
          },
          catch: (error) => new SyncRefused({ message: failureText(error) }),
        });
      }
      if (applying) {
        const applied = yield* applySync(setup, device, current, {
          ...treeOptions,
          backupEdits: (from, to) => {
            backups.push(`Edited copy moved aside: ${from} -> ${to}`);
          },
          warn: (line, kind) => {
            if (kind === "edited-backup") {
              backups.push(line);
            } else {
              process.stderr.write(`${line}\n`);
            }
          },
          installTools: installTools(
            deviceRoots.home,
            stateFolder(deviceRoots.home),
          ),
          command: ["dotfiles", ...args].join(" ").slice(0, 300),
        }).pipe(
          Effect.tapError(() =>
            current.blocked.length > 0 && !jsonOutput
              ? Console.log(
                  renderDiff(current.result, { notes: showNotes }).trimEnd(),
                )
              : Effect.void,
          ),
        );
        current = applied.plan;
        assessment.plan = current;
        if (applied.backup !== null) {
          yield* Console.error(`Backups: ${applied.backup}`);
        }
        for (const held of applied.held) {
          yield* Console.error(held.notice);
        }
      }
      return current;
    }).pipe(Effect.provide(DigestCache.makeLayer(cacheDbPath)));
    if (jsonOutput) {
      yield* Console.log(diffToJson(plan.result));
    } else {
      yield* Console.log(
        renderDiff(plan.result, { notes: showNotes }).replace(/\n$/u, ""),
      );
      yield* Console.log(planSummary(plan));
    }
    if (candidate && plan.blocked.length === 0) {
      return { status: 0 } as const;
    }
    return { status: planExitCode(plan) };
  });

  const result = yield* runEffect.pipe(
    Effect.provide(BaseRuntimeLayer),
    Effect.catch((error) =>
      Effect.gen(function* () {
        const stop = errorMessage(error);
        yield* Console.error(`Sync stopped: ${stop}`);
        return { status: 3, stop } as const;
      }),
    ),
    Effect.catchCause((cause) =>
      Effect.gen(function* () {
        const stop = Cause.pretty(cause);
        yield* Console.error(`Sync stopped: ${stop}`);
        return { status: 3, stop } as const;
      }),
    ),
  );
  for (const detail of backups) {
    yield* Console.error(detail);
  }
  if (ending === undefined) {
    return result.status;
  }
  const plan = assessment.plan;
  const report: SyncEnding =
    plan === undefined
      ? result
      : {
          ...result,
          report: {
            managedChanges: plan.changes.length,
            blockingIssues: plan.blocked.length,
            summary: planSummary(plan),
            attention: [
              ...plan.blocked.map(({ kind, detail, entry, host }) => ({
                step: "sync",
                kind,
                detail,
                ...(entry === null ? {} : { entry: entry.name }),
                ...(host === null ? {} : { host }),
              })),
              ...backups.map((detail) => ({
                step: "sync",
                kind: "edited-backup",
                detail,
              })),
            ],
          },
        };
  return yield* Effect.try({
    try: () => {
      fs.writeFileSync(ending, JSON.stringify(report));
      return 0;
    },
    catch: errorMessage,
  }).pipe(
    Effect.catch((message) =>
      Effect.as(
        Console.error(`Sync stopped: cannot record how it ended: ${message}`),
        3,
      ),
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
  "--timeout",
  "--poll-ms",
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
  const timeoutRaw = parsedRes.parsed.values.get("--timeout");
  const pollMsRaw = parsedRes.parsed.values.get("--poll-ms");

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
    if (sub === "wait") {
      if (nameFlag === undefined) {
        yield* Console.error("claims wait requires a claim name");
        return 2;
      }
      const timeoutSeconds =
        timeoutRaw !== undefined ? Number.parseFloat(timeoutRaw) : 300;
      const pollIntervalMs =
        pollMsRaw !== undefined ? Number.parseFloat(pollMsRaw) : undefined;
      const result = yield* waitClaim({
        claimsDir,
        name: nameFlag,
        timeoutSeconds,
        pollIntervalMs,
      });
      yield* Console.log(JSON.stringify(result, null, 2));
      if (result.status === "timeout") {
        yield* Console.error(
          `Claim ${result.claim} is still held by ${result.holder.who} until ${result.holder.until}`,
        );
        return 124;
      }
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

const BUILD_VALUE_FLAGS = new Set([
  "--public",
  "--private",
  "--output",
  "--seed",
  "--platform",
  "--package",
]);
const BUILD_BOOL_FLAGS = new Set(["--unmanaged", "--public-only"]);

function switchOnPackageInstalls(pkg: Package): Package {
  return {
    ...pkg,
    codex:
      pkg.codex === null
        ? null
        : {
            ...pkg.codex,
            installs: pkg.codex.installs.map((i) =>
              Install.$is("EngineInstall")(i)
                ? Install.EngineInstall({
                    enabled: true,
                    keepCurrent: i.keepCurrent,
                  })
                : i,
            ),
          },
    claude:
      pkg.claude === null
        ? null
        : {
            ...pkg.claude,
            installs: pkg.claude.installs.map((i) =>
              Install.$is("EngineInstall")(i)
                ? Install.EngineInstall({
                    enabled: true,
                    keepCurrent: i.keepCurrent,
                  })
                : Install.$is("AlignedInstall")(i)
                  ? Install.AlignedInstall({
                      enabled: true,
                      agents: i.agents,
                      keepCurrent: i.keepCurrent,
                    })
                  : i,
            ),
          },
  };
}

const runBuild = Effect.fn("runBuild")(function* (
  args: ReadonlyArray<string>,
  env: Readonly<Record<string, string | undefined>>,
) {
  const parsedRes = parseArgs(args, BUILD_VALUE_FLAGS, BUILD_BOOL_FLAGS);
  if (!parsedRes.ok) {
    yield* Console.error(`Build stopped: ${parsedRes.message}`);
    return 2;
  }
  const publicArg = parsedRes.parsed.values.get("--public");
  const privateArg = parsedRes.parsed.values.get("--private");
  const publicOnly =
    parsedRes.parsed.booleans.has("--public-only") || isPublicOnlyEnv(env);
  if (publicOnly && privateArg !== undefined) {
    yield* Console.error(
      "Build stopped: --public-only cannot be combined with --private",
    );
    return 2;
  }
  const outputArg = parsedRes.parsed.values.get("--output");
  if (publicArg === undefined || outputArg === undefined) {
    yield* Console.error("Build stopped: --public and --output are required");
    return 2;
  }
  const platformRaw = parsedRes.parsed.values.get("--platform");
  if (platformRaw !== undefined && !isPlatform(platformRaw)) {
    yield* Console.error(`Build stopped: unknown platform ${platformRaw}`);
    return 2;
  }
  const seeds = (parsedRes.parsed.multiValues.get("--seed") ?? []).map((s) =>
    path.resolve(s),
  );
  const selectedPkgs = new Set(
    parsedRes.parsed.multiValues.get("--package") ?? [],
  );
  const includeUnmanaged = parsedRes.parsed.booleans.has("--unmanaged");

  const runEffect = Effect.gen(function* () {
    const output = path.resolve(outputArg);
    const roots = yield* Effect.try({
      try: () =>
        resolveRoots({
          publicRoot: publicArg,
          privateRoot: privateArg,
          publicOnly: publicOnly ? true : undefined,
          env,
        }),
      catch: (error) =>
        error instanceof DescriptionError
          ? error
          : new DescriptionError({ problems: [errorMessage(error)] }),
    });
    const loaded = yield* loadSetup(roots);
    const stale = staleEntries(loaded);
    if (stale.size > 0) {
      yield* Console.error(
        `Build stopped: stale locks: ${[...stale].sort().join(", ")}`,
      );
      return 2;
    }
    const targetPlatform = platformRaw ?? nativePlatform();
    const setup = setupForPlatform(loaded, targetPlatform);
    const deviceRoots = DeviceRoots.current({ engine: output });
    const sources = new SourceCache(
      path.join(output, ".sync", "sources"),
      seeds,
    );
    const builder = new PackageBuilder(setup, deviceRoots, output, sources);

    const errors: Array<string> = [];
    let builtCount = 0;
    let unmanagedCount = 0;

    for (const name of Object.keys(setup.packages).sort()) {
      const rawPkg = setup.packages[name];
      if (
        rawPkg === undefined ||
        rawPkg.source === null ||
        (selectedPkgs.size > 0 && !selectedPkgs.has(name))
      ) {
        continue;
      }
      const managed = [rawPkg.codex, rawPkg.claude].some(
        (p) => p !== null && p.installs.some((i) => isInstallManaged(i)),
      );
      let pkg = rawPkg;
      if (!managed) {
        const hasCodexEngine =
          rawPkg.codex !== null &&
          rawPkg.codex.installs.some((i) => Install.$is("EngineInstall")(i));
        if (!includeUnmanaged || !hasCodexEngine) {
          continue;
        }
        pkg = switchOnPackageInstalls(rawPkg);
      }

      const stepRes = yield* Effect.try({
        try: () => {
          const codex = builder.codex(pkg);
          const claude = builder.claude(pkg, codex);
          if (!managed) {
            return { managed: false as const, codex, claude, roleCount: 0 };
          }
          builder.checkOverlays(pkg, codex, claude);
          const roles =
            pkg.codex !== null && pkg.codex.installs.some((i) => i.enabled)
              ? builder.roles(pkg, codex)
              : {};
          return {
            managed: true as const,
            codex,
            claude,
            roleCount: Object.keys(roles).length,
          };
        },
        catch: (error) => errorMessage(error),
      }).pipe(Effect.result);

      if (Result.isFailure(stepRes)) {
        errors.push(name);
        yield* Console.log(`FAILED ${name}: ${stepRes.failure}`);
      } else if (!stepRes.success.managed) {
        unmanagedCount += 1;
        yield* Console.log(
          `built unmanaged ${name} codex: ${stepRes.success.codex.version} ${stepRes.success.codex.digest}`,
        );
        for (const id of Object.keys(stepRes.success.claude).sort()) {
          const tree = stepRes.success.claude[id];
          if (tree !== undefined) {
            yield* Console.log(
              `built unmanaged ${name} ${id}: ${tree.version} ${tree.digest}`,
            );
          }
        }
      } else {
        builtCount += 1;
        yield* Console.log(
          `verified ${name}: Codex tree, ${String(Object.keys(stepRes.success.claude).length)} Claude tree(s), ${String(stepRes.success.roleCount)} role(s)`,
        );
      }
    }

    const unmanagedPart = includeUnmanaged
      ? `${String(unmanagedCount)} unmanaged packages built; `
      : "";
    yield* Console.log(
      `${String(builtCount)} packages rebuilt and verified; ${unmanagedPart}${String(errors.length)} failed. No host configuration or installed cache changed.`,
    );
    return errors.length > 0 ? 1 : 0;
  });

  return yield* runEffect.pipe(
    Effect.provide(BaseRuntimeLayer),
    Effect.catch((error) =>
      Effect.gen(function* () {
        yield* Console.error(`Build stopped: ${errorMessage(error)}`);
        return 3;
      }),
    ),
    Effect.catchCause((cause) =>
      Effect.gen(function* () {
        yield* Console.error(`Build stopped: ${Cause.pretty(cause)}`);
        return 3;
      }),
    ),
  );
});

const LOCK_VALUE_FLAGS = new Set([
  "--public",
  "--private",
  "--output",
  "--entry",
  "--seed",
]);
const LOCK_BOOL_FLAGS = new Set([
  "--refresh-owned",
  "--write",
  "--check",
  "--public-only",
]);

const runLock = Effect.fn("runLock")(function* (
  args: ReadonlyArray<string>,
  env: Readonly<Record<string, string | undefined>>,
) {
  const parsedRes = parseArgs(args, LOCK_VALUE_FLAGS, LOCK_BOOL_FLAGS);
  if (!parsedRes.ok) {
    yield* Console.error(`Lock stopped: ${parsedRes.message}`);
    return 2;
  }
  const publicArg = parsedRes.parsed.values.get("--public");
  const privateArg = parsedRes.parsed.values.get("--private");
  const publicOnly =
    parsedRes.parsed.booleans.has("--public-only") || isPublicOnlyEnv(env);
  if (publicOnly && privateArg !== undefined) {
    yield* Console.error(
      "Lock stopped: --public-only cannot be combined with --private",
    );
    return 2;
  }
  const outputArg = parsedRes.parsed.values.get("--output");
  const entries = parsedRes.parsed.multiValues.get("--entry") ?? [];
  const checkOnly = parsedRes.parsed.booleans.has("--check");
  const refreshOwned = parsedRes.parsed.booleans.has("--refresh-owned");
  const writeFiles = parsedRes.parsed.booleans.has("--write");
  if (checkOnly && writeFiles) {
    yield* Console.error(
      "Lock stopped: --check cannot be combined with --write",
    );
    return 2;
  }
  if (checkOnly) {
    if (publicArg === undefined) {
      yield* Console.error("Lock stopped: --public is required for --check");
      return 2;
    }
    const checkEffect = Effect.gen(function* () {
      const roots = yield* Effect.try({
        try: () =>
          resolveRoots({
            publicRoot: publicArg,
            privateRoot: privateArg,
            publicOnly: publicOnly ? true : undefined,
            env,
          }),
        catch: (error) =>
          error instanceof DescriptionError
            ? error
            : new DescriptionError({ problems: [errorMessage(error)] }),
      });
      const setup = yield* loadSetup(roots);
      const unknown = entries.filter(
        (name) => !(name in setup.packages) && !(name in setup.loose),
      );
      if (unknown.length > 0) {
        yield* Console.error(
          `Lock stopped: unknown entries: ${unknown.join(", ")}`,
        );
        return 2;
      }
      const selected = new Set(entries);
      const findings = (yield* findStaleOrEditedEntries(
        setup,
        DeviceRoots.current(),
      )).filter((item) => selected.size === 0 || selected.has(item.name));
      if (findings.length > 0) {
        for (const finding of findings) {
          yield* Console.error(
            `${finding.name}: ${finding.reason}; run ${finding.refreshCommand}`,
          );
        }
        return 1;
      }
      return 0;
    });
    return yield* checkEffect.pipe(
      Effect.provide(BaseRuntimeLayer),
      Effect.catch((error) =>
        Effect.gen(function* () {
          yield* Console.error(`Lock stopped: ${errorMessage(error)}`);
          return 3;
        }),
      ),
      Effect.catchCause((cause) =>
        Effect.gen(function* () {
          yield* Console.error(`Lock stopped: ${Cause.pretty(cause)}`);
          return 3;
        }),
      ),
    );
  }
  if (
    publicArg === undefined ||
    outputArg === undefined ||
    entries.length === 0
  ) {
    yield* Console.error(
      "Lock stopped: --public, --output, and at least one --entry are required",
    );
    return 2;
  }
  const seeds = (parsedRes.parsed.multiValues.get("--seed") ?? []).map((s) =>
    path.resolve(s),
  );

  const runEffect = Effect.gen(function* () {
    const output = path.resolve(outputArg);
    const roots = yield* Effect.try({
      try: () =>
        resolveRoots({
          publicRoot: publicArg,
          privateRoot: privateArg,
          publicOnly: publicOnly ? true : undefined,
          env,
        }),
      catch: (error) =>
        error instanceof DescriptionError
          ? error
          : new DescriptionError({ problems: [errorMessage(error)] }),
    });
    const setup = yield* loadSetup(roots);
    const unknown = entries.filter(
      (name) => !(name in setup.packages) && !(name in setup.loose),
    );
    if (unknown.length > 0) {
      yield* Console.error(
        `Lock stopped: unknown entries: ${unknown.join(", ")}`,
      );
      return 2;
    }
    const device = DeviceRoots.current();
    const buildRoots = DeviceRoots.current({ engine: output });
    const builder = new PackageBuilder(
      setup,
      buildRoots,
      output,
      new SourceCache(path.join(output, ".sync", "sources"), seeds),
    );
    const refreshed = yield* Effect.try({
      try: () =>
        refreshLocks({
          setup,
          builder,
          names: entries,
          owned: refreshOwned,
          installedEngine: device.installedEngine() ?? device.engine,
        }),
      catch: (error) => new BuildError({ message: errorMessage(error) }),
    });

    const atomicFs = yield* AtomicFs;
    const backupDir = path.join(output, ".sync", "lock-backups");
    const visibilities: ReadonlyArray<Visibility> = ["public", "private"];
    for (const vis of visibilities) {
      const root = rootOf(setup.roots, vis);
      if (root === null) {
        continue;
      }
      const rendered = renderRoot(refreshed, vis, root);
      for (const [relative, data] of Object.entries(rendered)) {
        const dest = path.join(root, ...relative.split("/"));
        const before =
          fs.existsSync(dest) && fs.statSync(dest).isFile()
            ? fs.readFileSync(dest)
            : null;
        const same =
          before !== null &&
          before.byteLength === data.byteLength &&
          before.every((b, idx) => b === data[idx]);
        if (same) {
          continue;
        }
        yield* Console.log(`${writeFiles ? "write " : "would write "}${dest}`);
        if (writeFiles) {
          const expectedSha256 =
            before === null
              ? null
              : new Bun.CryptoHasher("sha256").update(before).digest("hex");
          yield* atomicFs.writeIfUnchanged(
            dest,
            data,
            expectedSha256,
            backupDir,
          );
        }
      }
    }
    return 0;
  });

  return yield* runEffect.pipe(
    Effect.provide(BaseRuntimeLayer),
    Effect.catch((error) =>
      Effect.gen(function* () {
        yield* Console.error(`Lock stopped: ${errorMessage(error)}`);
        return 3;
      }),
    ),
    Effect.catchCause((cause) =>
      Effect.gen(function* () {
        yield* Console.error(`Lock stopped: ${Cause.pretty(cause)}`);
        return 3;
      }),
    ),
  );
});

function resolved(target: string): string {
  try {
    return fs.realpathSync(target);
  } catch {
    return path.resolve(target);
  }
}

function sayFor(json: boolean): Say {
  return {
    out: (line) => (json ? Console.error(line) : Console.log(line)),
    err: (line) => Console.error(line),
  };
}

const finish = Effect.fn("finish")(function* (ending: Ending, json: boolean) {
  if (json) {
    yield* Console.log(JSON.stringify(ending, null, 2));
  }
  return ending.exitCode;
});

interface ScriptFlags {
  readonly values: ReadonlyArray<string>;
  readonly booleans: ReadonlyArray<string>;
  readonly required: ReadonlyArray<string>;
  readonly help: string;
  /** Optional per-value validation error message returned while reading flag values. */
  readonly check?: (flag: string, value: string) => string | null;
}

type ScriptArgs =
  | {
      readonly kind: "run";
      readonly values: ReadonlyMap<string, string>;
      readonly booleans: ReadonlySet<string>;
    }
  | { readonly kind: "help" }
  | { readonly kind: "usage"; readonly message: string };

function parseScriptArgs(
  args: ReadonlyArray<string>,
  flags: ScriptFlags,
): ScriptArgs {
  const options: Record<
    string,
    {
      readonly type: "string" | "boolean";
      readonly short?: string;
      readonly multiple?: boolean;
    }
  > = {
    help: { type: "boolean", short: "h" },
  };
  for (const flag of flags.values) {
    options[flag.slice(2)] = { type: "string", multiple: true };
  }
  for (const flag of flags.booleans) {
    options[flag.slice(2)] = { type: "boolean" };
  }

  let parsed: ReturnType<typeof parseNodeArgs>;
  try {
    parsed = parseNodeArgs({
      args: [...args],
      options,
      strict: true,
      allowPositionals: false,
      tokens: true,
    });
  } catch (error) {
    return {
      kind: "usage",
      message: error instanceof Error ? error.message : String(error),
    };
  }

  const values = new Map<string, string>();
  const booleans = new Set<string>();
  for (const token of parsed.tokens ?? []) {
    if (token.kind === "option-terminator") {
      return {
        kind: "usage",
        message: `unrecognized arguments: ${args.slice(token.index).join(" ")}`,
      };
    }
    if (token.kind !== "option") {
      continue;
    }
    if (token.name === "help") {
      return { kind: "help" };
    }
    const flag = `--${token.name}`;
    if (token.value === undefined) {
      booleans.add(flag);
      continue;
    }
    const refused = flags.check?.(flag, token.value) ?? null;
    if (refused !== null) {
      return { kind: "usage", message: refused };
    }
    values.set(flag, token.value);
  }

  const missing = flags.required.filter((flag) => !values.has(flag));
  if (missing.length > 0) {
    return {
      kind: "usage",
      message: `the following arguments are required: ${missing.join(", ")}`,
    };
  }
  return { kind: "run", values, booleans };
}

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

function wantsJson(args: ReadonlyArray<string>, flags: ScriptFlags): boolean {
  return flags.booleans.includes("--json") && args.includes("--json");
}

const scriptArgs = Effect.fn("scriptArgs")(function* (
  command: Ending["command"],
  args: ReadonlyArray<string>,
  flags: ScriptFlags,
) {
  const json = wantsJson(args, flags);
  const parsed = parseScriptArgs(args, flags);
  if (parsed.kind === "run") {
    return { json, parsed };
  }
  if (parsed.kind === "help") {
    yield* json ? Console.error(flags.help) : Console.log(flags.help);
    return { json, ended: yield* finish(helpEnding(command), json) };
  }
  yield* Console.error(`Dotfiles ${command} stopped: ${parsed.message}`);
  return {
    json,
    ended: yield* finish(usageEnding(command, parsed.message), json),
  };
});

const PULL_FLAGS: ScriptFlags = {
  values: ["--root", "--private", "--profile", "--wait", "--run-id"],
  booleans: ["--public-only", "--update", "--apply", "--notes", "--json"],
  required: [],
  check: (flag, value) => {
    if (flag === "--run-id" && !isPullRunId(value)) {
      return "argument --run-id: use 1–96 ASCII letters, digits, hyphens or underscores, starting with a letter or digit; Windows device names are reserved";
    }
    const wait = flag === "--wait" ? waitSeconds(value) : 0;
    return typeof wait === "string" ? wait : null;
  },
  help: [
    "usage: dotfiles pull [-h] [--root ROOT] [--private PRIVATE | --public-only] [--profile PROFILE] [--update] [--apply] [--notes] [--wait WAIT] [--json] [--run-id ID]",
    "",
    "Pull reviewed dotfiles releases and reconcile this device. Check-only unless --apply is supplied.",
    "",
    "options:",
    "  -h, --help         show this help message and exit",
    "  --root ROOT",
    "  --private PRIVATE",
    "  --public-only      suppress sibling private checkout auto-discovery",
    "  --profile PROFILE  select a host profile from setup/profiles/<id>.toml",
    "  --update           fetch origin/tested, fast-forward clean trailing checkouts, and keep checkouts already ahead on origin/main",
    "  --apply            install origin/tested when each checkout is at or cleanly ahead of origin/tested on origin/main (use --update to fetch it)",
    "  --notes            list each of sync's notes in full instead of counting them",
    "  --wait WAIT        seconds to wait for another pull on this machine before stopping",
    "  --json             write only the ending to stdout, as one JSON document",
    "  --run-id ID        write a receipt for this unique run under the device's dotfiles state folder",
  ].join("\n"),
};
const decodeRunId = Schema.decodeUnknownSync(PullRunId, {
  onExcessProperty: "error",
});

const runPull = Effect.fn("runPull")(function* (
  args: ReadonlyArray<string>,
  env: Readonly<Record<string, string | undefined>>,
) {
  const read = yield* scriptArgs("pull", args, PULL_FLAGS);
  if ("ended" in read) {
    return read.ended;
  }
  const { json } = read;
  const { values, booleans } = read.parsed;
  const privateArg = values.get("--private");
  const publicOnly = booleans.has("--public-only") || isPublicOnlyEnv(env);
  if (publicOnly && privateArg !== undefined) {
    const reason = "--public-only cannot be combined with --private";
    yield* Console.error(`Dotfiles pull stopped: ${reason}`);
    return yield* finish(usageEnding("pull", reason), json);
  }
  const text = values.get("--wait");
  const wait =
    text === undefined ? LOCK_WAIT_SECONDS : (parseWaitSeconds(text) ?? 0);
  const runId = values.get("--run-id");
  const root = resolved(values.get("--root") ?? ENGINE_ROOT);
  const { privateRoot: setup } = resolveRoots({
    engineDir: root,
    privateRoot:
      privateArg === undefined
        ? undefined
        : path.join(resolved(privateArg), "setup"),
    publicOnly,
    env,
  });
  const privateSetup = setup === null ? null : path.resolve(root, setup);
  if (privateSetup !== null && path.basename(privateSetup) !== "setup") {
    const reason =
      "AGENT_SETUP_PRIVATE must point to the private checkout's setup directory";
    yield* Console.error(`Dotfiles pull stopped: ${reason}`);
    return yield* finish(usageEnding("pull", reason), json);
  }
  const ending = yield* pull({
    root,
    privateRoot:
      privateSetup === null ? null : resolved(path.dirname(privateSetup)),
    profile: values.get("--profile"),
    update: booleans.has("--update"),
    apply: booleans.has("--apply"),
    notes: booleans.has("--notes"),
    waitSeconds: wait,
    home: os.homedir(),
    platform: process.platform,
    env,
    command: process.argv.join(" "),
    say: sayFor(json),
    syncStdout: json ? 2 : "inherit",
    runId: runId === undefined ? undefined : decodeRunId(runId),
  }).pipe(Effect.provide(Layer.mergeAll(ProcessLock.layer, SyncStep.bun)));
  return yield* finish(ending, json);
});

const SCHEDULE_FLAGS: ScriptFlags = {
  values: ["--root", "--private", "--profile"],
  booleans: ["--public-only", "--install", "--json"],
  required: [],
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

const runSchedule = Effect.fn("runSchedule")(function* (
  args: ReadonlyArray<string>,
  env: Readonly<Record<string, string | undefined>>,
) {
  const read = yield* scriptArgs("schedule", args, SCHEDULE_FLAGS);
  if ("ended" in read) {
    return read.ended;
  }
  const { json } = read;
  const { values, booleans } = read.parsed;
  const privateArg = values.get("--private");
  const publicOnly = booleans.has("--public-only") || isPublicOnlyEnv(env);
  if (publicOnly && privateArg !== undefined) {
    const reason = "--public-only cannot be combined with --private";
    yield* Console.error(`Dotfiles schedule stopped: ${reason}`);
    return yield* finish(usageEnding("schedule", reason), json);
  }
  const privateRoot =
    publicOnly || privateArg === undefined ? null : resolved(privateArg);
  const ending = yield* schedule({
    root: resolved(values.get("--root") ?? ENGINE_ROOT),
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
  return yield* finish(ending, json);
});

const CODEX_RUNTIME_HELP = [
  "usage: dotfiles codex-runtime [-h] {review,verify} ...",
  "",
  "OpenAI's Codex workspace runtime on Linux, and the openai-primary-runtime plugin catalog inside it.",
  "",
  "positional arguments:",
  "  {review,verify}",
  "    review        compare the pin with LATEST.json; --write rewrites it",
  "    verify        re-hash this device's bundle and compare it with the pin",
  "",
  "options:",
  "  -h, --help      show this help message and exit",
].join("\n");

const CODEX_RUNTIME_REVIEW_FLAGS: ScriptFlags = {
  values: ["--public", "--private"],
  booleans: ["--write"],
  required: [],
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

const CODEX_RUNTIME_VERIFY_FLAGS: ScriptFlags = {
  values: ["--public"],
  booleans: [],
  required: [],
  help: [
    "usage: dotfiles codex-runtime verify [-h] [--public PUBLIC]",
    "",
    "options:",
    "  -h, --help         show this help message and exit",
    "  --public PUBLIC",
  ].join("\n"),
};

const runCodexRuntime = Effect.fn("runCodexRuntime")(function* (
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
    const parsed = parseScriptArgs(rest, CODEX_RUNTIME_REVIEW_FLAGS);
    if (parsed.kind === "help") {
      yield* Console.log(CODEX_RUNTIME_REVIEW_FLAGS.help);
      return 0;
    }
    if (parsed.kind === "usage") {
      yield* Console.error(
        `dotfiles codex-runtime review: error: ${parsed.message}`,
      );
      return 2;
    }
    const roots = resolveRoots({
      publicRoot: parsed.values.get("--public"),
      privateRoot: parsed.values.get("--private"),
      env,
    });
    return yield* reviewCodexRuntime(roots, {
      write: parsed.booleans.has("--write"),
    });
  }
  if (sub === "verify") {
    const parsed = parseScriptArgs(rest, CODEX_RUNTIME_VERIFY_FLAGS);
    if (parsed.kind === "help") {
      yield* Console.log(CODEX_RUNTIME_VERIFY_FLAGS.help);
      return 0;
    }
    if (parsed.kind === "usage") {
      yield* Console.error(
        `dotfiles codex-runtime verify: error: ${parsed.message}`,
      );
      return 2;
    }
    const roots = resolveRoots({
      publicRoot: parsed.values.get("--public"),
      env,
    });
    const pinPath = path.join(roots.publicRoot, RUNTIME_PIN_FILE);
    const errors: Array<string> = [];
    const pin = readRuntimePin(pinPath, errors);
    if (pin === undefined) {
      yield* Console.error(
        errors.length > 0 ? errors.join("\n") : `${pinPath}: no runtime pin`,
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

const FEEDS_HELP = [
  "usage: dotfiles feeds [-h] {audit,scan,plan,mark-reviewed} ...",
  "",
  "Validate, scan, triage and advance declarative upstream skill feeds (setup/feeds/*.toml).",
  "",
  "positional arguments:",
  "  {audit,scan,plan,mark-reviewed}",
  "    audit          validate feed manifests and verify local target paths",
  "    scan           resolve upstream HEADs, save path-filtered diffs and emit feed-plan.json",
  "    plan           render triage plan from a saved scan directory (or run a fresh scan)",
  "    mark-reviewed  atomically advance reviewed_commit and optionally record a rejection",
  "",
  "options:",
  "  -h, --help      show this help message and exit",
].join("\n");

const FEEDS_AUDIT_FLAGS: ScriptFlags = {
  values: ["--public", "--private"],
  booleans: ["--public-only", "--json"],
  required: [],
  help: [
    "usage: dotfiles feeds audit [-h] [--public SETUP] [--private SETUP | --public-only] [--json]",
    "",
    "options:",
    "  -h, --help         show this help message and exit",
    "  --public SETUP     public setup directory",
    "  --private SETUP    optional private setup directory",
    "  --public-only      suppress sibling private setup auto-discovery",
    "  --json             emit JSON output",
  ].join("\n"),
};

const FEEDS_SCAN_FLAGS: ScriptFlags = {
  values: ["--public", "--private", "--out", "--previous", "--feed"],
  booleans: ["--public-only", "--json"],
  required: [],
  help: [
    "usage: dotfiles feeds scan [-h] [--public SETUP] [--private SETUP | --public-only] [--out DIR] [--previous DIR] [--feed ID] [--json]",
    "",
    "options:",
    "  -h, --help         show this help message and exit",
    "  --public SETUP     public setup directory",
    "  --private SETUP    optional private setup directory",
    "  --public-only      suppress sibling private setup auto-discovery",
    "  --out DIR          directory to write diffs/, feed-scan.json and feed-plan.json",
    "  --previous DIR     earlier scan directory to compare diffs (same/changed/new)",
    "  --feed ID          scan only one feed by id",
    "  --json             emit JSON output",
  ].join("\n"),
};

const FEEDS_PLAN_FLAGS: ScriptFlags = {
  values: ["--public", "--private", "--scan", "--feed"],
  booleans: ["--public-only", "--json"],
  required: [],
  help: [
    "usage: dotfiles feeds plan [-h] [--scan DIR] [--public SETUP] [--private SETUP | --public-only] [--feed ID] [--json]",
    "",
    "options:",
    "  -h, --help         show this help message and exit",
    "  --scan DIR         existing scan directory containing feed-scan.json",
    "  --public SETUP     public setup directory (used when --scan is omitted)",
    "  --private SETUP    optional private setup directory",
    "  --public-only      suppress sibling private setup auto-discovery",
    "  --feed ID          filter plan to one feed id",
    "  --json             emit JSON output",
  ].join("\n"),
};

const FEEDS_MARK_REVIEWED_FLAGS: ScriptFlags = {
  values: [
    "--public",
    "--private",
    "--feed",
    "--subscription",
    "--commit",
    "--reject-id",
    "--reject-reason",
    "--reject-path",
    "--reject-date",
  ],
  booleans: ["--public-only", "--json"],
  required: ["--feed", "--commit"],
  help: [
    "usage: dotfiles feeds mark-reviewed [-h] --feed ID --commit SHA [--subscription SUB] [--reject-id ID --reject-reason TEXT [--reject-path PATH] [--reject-date YYYY-MM-DD]] [--public SETUP] [--private SETUP | --public-only] [--json]",
    "",
    "options:",
    "  -h, --help               show this help message and exit",
    "  --feed ID                feed id to update",
    "  --subscription SUB       update only one subscription id (default: all in feed)",
    "  --commit SHA             40-char lowercase hex reviewed commit SHA",
    "  --reject-id ID           optional rejection ledger id to append",
    "  --reject-reason TEXT     reason for the rejection entry",
    "  --reject-path PATH       optional relative path scope for the rejection",
    "  --reject-date DATE       optional YYYY-MM-DD date (default: today UTC)",
    "  --public SETUP           public setup directory",
    "  --private SETUP          optional private setup directory",
    "  --public-only            suppress sibling private setup auto-discovery",
    "  --json                   emit JSON output",
  ].join("\n"),
};

function resolveFeedSetupDirs(
  publicFlag: string | undefined,
  privateFlag: string | undefined,
  publicOnly: boolean,
  env: Readonly<Record<string, string | undefined>>,
): {
  readonly publicSetup: string;
  readonly privateSetup?: string | undefined;
} {
  const publicSetup =
    publicFlag !== undefined
      ? path.resolve(publicFlag)
      : path.join(ENGINE_ROOT, "setup");
  if (publicOnly || isPublicOnlyEnv(env)) {
    if (privateFlag !== undefined) {
      throw new DescriptionError({
        problems: ["--public-only cannot be combined with --private"],
      });
    }
    return { publicSetup };
  }
  if (privateFlag !== undefined) {
    return { publicSetup, privateSetup: path.resolve(privateFlag) };
  }
  const resolved = resolveRoots({
    publicRoot: publicSetup,
    engineDir: path.dirname(publicSetup),
    env,
  });
  if (resolved.privateRoot !== null && fs.existsSync(resolved.privateRoot)) {
    return { publicSetup, privateSetup: resolved.privateRoot };
  }
  return { publicSetup };
}

function formatPlanText(plan: FeedPlan): string {
  const lines: Array<string> = [
    `feeds plan (${plan.generatedAt}): ` +
      `${String(plan.counts["up-to-date"])} up-to-date, ` +
      `${String(plan.counts["no-op"])} no-op, ` +
      `${String(plan.counts["auto-merge-candidate"])} auto-merge-candidate, ` +
      `${String(plan.counts["decision-required"])} decision-required, ` +
      `${String(plan.counts.error)} error`,
  ];
  for (const item of plan.items) {
    const rev = item.reviewedCommit.slice(0, 9);
    const head = item.headCommit !== null ? item.headCommit.slice(0, 9) : "-";
    const detail =
      item.reasons.length > 0 ? ` — ${item.reasons.join("; ")}` : "";
    lines.push(
      `  [${item.action}] ${item.feedId}/${item.subscriptionId} (${rev}..${head}, ${String(item.changedFiles.length)} files, ${String(item.rejections.length)} rejections)${detail}`,
    );
  }
  return lines.join("\n");
}

const runFeeds = Effect.fn("runFeeds")(function* (
  args: ReadonlyArray<string>,
  env: Readonly<Record<string, string | undefined>>,
) {
  const sub = args[0];
  if (sub === undefined) {
    yield* Console.error(
      "usage: dotfiles feeds [-h] {audit,scan,plan,mark-reviewed} ...\n" +
        "dotfiles feeds: error: the following arguments are required: command",
    );
    return 2;
  }
  if (sub === "-h" || sub === "--help") {
    yield* Console.log(FEEDS_HELP);
    return 0;
  }
  const rest = args.slice(1);
  if (sub === "audit") {
    const parsed = parseScriptArgs(rest, FEEDS_AUDIT_FLAGS);
    if (parsed.kind === "help") {
      yield* Console.log(FEEDS_AUDIT_FLAGS.help);
      return 0;
    }
    if (parsed.kind === "usage") {
      yield* Console.error(`dotfiles feeds audit: error: ${parsed.message}`);
      return 2;
    }
    if (
      (parsed.booleans.has("--public-only") || isPublicOnlyEnv(env)) &&
      parsed.values.get("--private") !== undefined
    ) {
      yield* Console.error(
        "dotfiles feeds audit: error: --public-only cannot be combined with --private",
      );
      return 2;
    }
    const dirs = resolveFeedSetupDirs(
      parsed.values.get("--public"),
      parsed.values.get("--private"),
      parsed.booleans.has("--public-only"),
      env,
    );
    const result = auditFeeds(dirs);
    if (parsed.booleans.has("--json")) {
      yield* Console.log(
        JSON.stringify(
          {
            ok: result.errors.length === 0,
            feeds: result.feeds.length,
            subscriptions: result.feeds.reduce(
              (acc, f) => acc + f.subscriptions.length,
              0,
            ),
            errors: result.errors,
          },
          null,
          2,
        ),
      );
    } else if (result.errors.length === 0) {
      const subCount = result.feeds.reduce(
        (acc, f) => acc + f.subscriptions.length,
        0,
      );
      yield* Console.log(
        `OK: ${String(result.feeds.length)} feed(s), ${String(subCount)} subscription(s) verified`,
      );
    } else {
      for (const err of result.errors) {
        yield* Console.error(err);
      }
    }
    return result.errors.length === 0 ? 0 : 1;
  }
  if (sub === "scan") {
    const parsed = parseScriptArgs(rest, FEEDS_SCAN_FLAGS);
    if (parsed.kind === "help") {
      yield* Console.log(FEEDS_SCAN_FLAGS.help);
      return 0;
    }
    if (parsed.kind === "usage") {
      yield* Console.error(`dotfiles feeds scan: error: ${parsed.message}`);
      return 2;
    }
    if (
      (parsed.booleans.has("--public-only") || isPublicOnlyEnv(env)) &&
      parsed.values.get("--private") !== undefined
    ) {
      yield* Console.error(
        "dotfiles feeds scan: error: --public-only cannot be combined with --private",
      );
      return 2;
    }
    const dirs = resolveFeedSetupDirs(
      parsed.values.get("--public"),
      parsed.values.get("--private"),
      parsed.booleans.has("--public-only"),
      env,
    );
    const outDir = parsed.values.get("--out");
    const previousDir = parsed.values.get("--previous");
    const outcome = yield* Effect.result(
      scanFeeds({
        ...dirs,
        outDir: outDir !== undefined ? path.resolve(outDir) : undefined,
        previousDir:
          previousDir !== undefined ? path.resolve(previousDir) : undefined,
        feedId: parsed.values.get("--feed"),
      }).pipe(Effect.provide(Layer.merge(CommandRunner.layer, AtomicFs.layer))),
    );
    if (Result.isFailure(outcome)) {
      yield* Console.error(outcome.failure.message);
      return 1;
    }
    const { scan, plan } = outcome.success;
    if (parsed.booleans.has("--json")) {
      yield* Console.log(JSON.stringify({ scan, plan }, null, 2));
    } else {
      yield* Console.log(formatPlanText(plan));
    }
    return plan.counts.error > 0 ? 1 : 0;
  }
  if (sub === "plan") {
    const parsed = parseScriptArgs(rest, FEEDS_PLAN_FLAGS);
    if (parsed.kind === "help") {
      yield* Console.log(FEEDS_PLAN_FLAGS.help);
      return 0;
    }
    if (parsed.kind === "usage") {
      yield* Console.error(`dotfiles feeds plan: error: ${parsed.message}`);
      return 2;
    }
    if (
      (parsed.booleans.has("--public-only") || isPublicOnlyEnv(env)) &&
      parsed.values.get("--private") !== undefined
    ) {
      yield* Console.error(
        "dotfiles feeds plan: error: --public-only cannot be combined with --private",
      );
      return 2;
    }
    const scanDir = parsed.values.get("--scan");
    const feedFilter = parsed.values.get("--feed");
    let plan: FeedPlan;
    if (scanDir !== undefined) {
      const scanFile = path.join(path.resolve(scanDir), "feed-scan.json");
      if (!fs.existsSync(scanFile)) {
        yield* Console.error(`missing feed-scan.json at ${scanFile}`);
        return 1;
      }
      const rawText = yield* Effect.try({
        try: () => fs.readFileSync(scanFile, "utf8"),
        catch: (error) =>
          error instanceof Error ? error.message : String(error),
      }).pipe(Effect.result);
      if (Result.isFailure(rawText)) {
        yield* Console.error(
          `cannot read feed-scan.json at ${scanFile}: ${rawText.failure}`,
        );
        return 1;
      }
      const parsedScan = yield* Effect.result(
        decodeFeedScanReport(rawText.success),
      );
      if (Result.isFailure(parsedScan)) {
        yield* Console.error(
          `invalid feed-scan.json at ${scanFile}: ${parsedScan.failure.message}`,
        );
        return 1;
      }
      const filtered: FeedScanReport =
        feedFilter !== undefined
          ? {
              ...parsedScan.success,
              subscriptions: parsedScan.success.subscriptions.filter(
                (s) => s.feedId === feedFilter,
              ),
            }
          : parsedScan.success;
      plan = buildFeedPlan(filtered);
    } else {
      const dirs = resolveFeedSetupDirs(
        parsed.values.get("--public"),
        parsed.values.get("--private"),
        parsed.booleans.has("--public-only"),
        env,
      );
      const outcome = yield* Effect.result(
        scanFeeds({ ...dirs, feedId: feedFilter }).pipe(
          Effect.provide(Layer.merge(CommandRunner.layer, AtomicFs.layer)),
        ),
      );
      if (Result.isFailure(outcome)) {
        yield* Console.error(outcome.failure.message);
        return 1;
      }
      plan = outcome.success.plan;
    }
    if (parsed.booleans.has("--json")) {
      yield* Console.log(JSON.stringify(plan, null, 2));
    } else {
      yield* Console.log(formatPlanText(plan));
    }
    return plan.counts.error > 0 ? 1 : 0;
  }
  if (sub === "mark-reviewed") {
    const parsed = parseScriptArgs(rest, FEEDS_MARK_REVIEWED_FLAGS);
    if (parsed.kind === "help") {
      yield* Console.log(FEEDS_MARK_REVIEWED_FLAGS.help);
      return 0;
    }
    if (parsed.kind === "usage") {
      yield* Console.error(
        `dotfiles feeds mark-reviewed: error: ${parsed.message}`,
      );
      return 2;
    }
    const rejectId = parsed.values.get("--reject-id");
    const rejectReason = parsed.values.get("--reject-reason");
    if ((rejectId !== undefined) !== (rejectReason !== undefined)) {
      yield* Console.error(
        "dotfiles feeds mark-reviewed: error: --reject-id and --reject-reason must be passed together",
      );
      return 2;
    }
    if (
      (parsed.booleans.has("--public-only") || isPublicOnlyEnv(env)) &&
      parsed.values.get("--private") !== undefined
    ) {
      yield* Console.error(
        "dotfiles feeds mark-reviewed: error: --public-only cannot be combined with --private",
      );
      return 2;
    }
    const dirs = resolveFeedSetupDirs(
      parsed.values.get("--public"),
      parsed.values.get("--private"),
      parsed.booleans.has("--public-only"),
      env,
    );
    const outcome = yield* Effect.result(
      markFeedReviewed({
        ...dirs,
        feedId: parsed.values.get("--feed") ?? "",
        subscriptionId: parsed.values.get("--subscription"),
        commit: parsed.values.get("--commit") ?? "",
        ...(rejectId !== undefined && rejectReason !== undefined
          ? {
              reject: {
                id: rejectId,
                reason: rejectReason,
                path: parsed.values.get("--reject-path"),
                recordedAt: parsed.values.get("--reject-date"),
              },
            }
          : {}),
      }).pipe(Effect.provide(AtomicFs.layer)),
    );
    if (Result.isFailure(outcome)) {
      yield* Console.error(outcome.failure.message);
      return 1;
    }
    if (parsed.booleans.has("--json")) {
      yield* Console.log(JSON.stringify(outcome.success, null, 2));
    } else {
      yield* Console.log(
        `Updated ${outcome.success.id} (${outcome.success.filePath})`,
      );
    }
    return 0;
  }
  yield* Console.error(`Unknown feeds subcommand: ${sub}`);
  return 2;
});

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
