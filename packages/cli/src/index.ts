import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  BuildError,
  DeviceRoots,
  Install,
  LeakScanError,
  PackageBuilder,
  SourceCache,
  detectCurrentDevice,
  diffExitCode,
  diffSetup,
  diffToJson,
  errorMessage,
  hashDeviceDescriptor,
  isInstallManaged,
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
  resolveRoots,
  rootOf,
  scanLeaks,
  setupForPlatform,
  staleEntries,
  takeClaim,
  endingOf,
  LOCK_WAIT_SECONDS,
  pull,
  schedule,
  SyncStep,
  userName,
} from "@dotfiles/core";
import type {
  Ending,
  Package,
  Say,
  Status,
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
import { Cause, Console, Effect, Layer, Match, Result, Schema } from "effect";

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

const SYNC_VALUE_FLAGS = new Set(["--public", "--private", "--ending"]);
const SYNC_BOOL_FLAGS = new Set([
  "--apply",
  "--check",
  "--candidate",
  "--json",
  "--notes",
]);

// Synchronize this device from the pinned public and private descriptions. Only the check is ported:
// it reports the plan and installs nothing.
const runSync = Effect.fn("runSync")(function* (args: ReadonlyArray<string>) {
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

  const runEffect = Effect.gen(function* () {
    const refused = modes.find((flag) => flag !== "--check");
    if (refused !== undefined) {
      return yield* new SyncRefused({
        message: `${refused} is not ported yet; run sync.py ${refused} from the engine checkout`,
      });
    }
    yield* refuseLinkedAgentHomes();
    const roots = resolveRoots({
      publicRoot: values.get("--public"),
      privateRoot: values.get("--private"),
    });
    const setup = yield* loadSetup(roots);
    // The engine is the checkout whose setup this sync reads, as for drift.
    const engineDir = path.dirname(path.resolve(roots.publicRoot));
    const deviceRoots = DeviceRoots.current({ engine: engineDir });
    const installed = deviceRoots.installedEngine();
    if (installed !== undefined && !samePath(installed, engineDir)) {
      return yield* new SyncRefused({
        message: `this device installs from the checkout at ${installed}, whose plugin builds this engine at ${engineDir} cannot see; run sync.py or pull.py from that checkout`,
      });
    }
    const device = detectCurrentDevice({ roots: deviceRoots });
    const hostInfo = yield* HostInfo;
    const hostEnv = yield* hostInfo.current;
    const cacheDbPath = path.join(hostEnv.stateDir, "digest-cache.sqlite");
    const plan = yield* Effect.gen(function* () {
      const cache = yield* DigestCache;
      return yield* planSync(setup, device, { treeOptions: { cache } });
    }).pipe(Effect.provide(DigestCache.makeLayer(cacheDbPath)));
    if (jsonOutput) {
      yield* Console.log(diffToJson(plan.result));
    } else {
      yield* Console.log(
        renderDiff(plan.result, { notes: showNotes }).replace(/\n$/u, ""),
      );
      yield* Console.log(planSummary(plan));
    }
    return planExitCode(plan);
  });

  const status = yield* runEffect.pipe(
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
  if (ending === undefined) {
    return status;
  }
  // How a sync tells the pull that started it how it ended: its status, then exit 0.
  return yield* Effect.try({
    try: () => {
      fs.writeFileSync(ending, `{"status": ${String(status)}}`);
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

const BUILD_VALUE_FLAGS = new Set([
  "--public",
  "--private",
  "--output",
  "--seed",
  "--platform",
  "--package",
]);
const BUILD_BOOL_FLAGS = new Set(["--unmanaged"]);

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

const runBuild = Effect.fn("runBuild")(function* (args: ReadonlyArray<string>) {
  const parsedRes = parseArgs(args, BUILD_VALUE_FLAGS, BUILD_BOOL_FLAGS);
  if (!parsedRes.ok) {
    yield* Console.error(`Build stopped: ${parsedRes.message}`);
    return 2;
  }
  const publicArg = parsedRes.parsed.values.get("--public");
  const privateArg = parsedRes.parsed.values.get("--private");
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
    const roots = resolveRoots({
      publicRoot: publicArg,
      privateRoot: privateArg,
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
const LOCK_BOOL_FLAGS = new Set(["--refresh-owned", "--write"]);

const runLock = Effect.fn("runLock")(function* (args: ReadonlyArray<string>) {
  const parsedRes = parseArgs(args, LOCK_VALUE_FLAGS, LOCK_BOOL_FLAGS);
  if (!parsedRes.ok) {
    yield* Console.error(`Lock stopped: ${parsedRes.message}`);
    return 2;
  }
  const publicArg = parsedRes.parsed.values.get("--public");
  const privateArg = parsedRes.parsed.values.get("--private");
  const outputArg = parsedRes.parsed.values.get("--output");
  const entries = parsedRes.parsed.multiValues.get("--entry") ?? [];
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
  const refreshOwned = parsedRes.parsed.booleans.has("--refresh-owned");
  const writeFiles = parsedRes.parsed.booleans.has("--write");

  const runEffect = Effect.gen(function* () {
    const output = path.resolve(outputArg);
    const roots = resolveRoots({
      publicRoot: publicArg,
      privateRoot: privateArg,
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

const stopped = Effect.fn("stopped")(function* (
  command: Ending["command"],
  json: boolean,
  status: Status,
  reason: string,
) {
  yield* Console.error(`Dotfiles ${command} stopped: ${reason}`);
  return yield* finish(endingOf(command, status, [], reason), json);
});

const NO_APPLY =
  "--apply waits for this engine's sync apply (D3b); until then `uv run --locked python pull.py --apply` applies";

const PULL_VALUE_FLAGS = new Set(["--root", "--private", "--wait"]);
const PULL_BOOL_FLAGS = new Set(["--update", "--apply", "--notes", "--json"]);

const runPull = Effect.fn("runPull")(function* (
  args: ReadonlyArray<string>,
  env: Readonly<Record<string, string | undefined>>,
) {
  const json = args.includes("--json");
  const parsedRes = parseArgs(args, PULL_VALUE_FLAGS, PULL_BOOL_FLAGS);
  if (!parsedRes.ok) {
    return yield* stopped("pull", json, 2, parsedRes.message);
  }
  const { values, booleans, positionals } = parsedRes.parsed;
  if (positionals.length > 0) {
    return yield* stopped(
      "pull",
      json,
      2,
      `unexpected arguments: ${positionals.join(" ")}`,
    );
  }
  const wait = Number(values.get("--wait") ?? String(LOCK_WAIT_SECONDS));
  if (!(wait >= 0 && wait < Number.POSITIVE_INFINITY)) {
    return yield* stopped(
      "pull",
      json,
      2,
      "--wait: give a number of seconds, zero or more",
    );
  }
  // D3b deletes the next line, once SyncStep can apply through this engine.
  if (booleans.has("--apply")) return yield* stopped("pull", json, 2, NO_APPLY);
  const privateArg = values.get("--private");
  const ending = yield* pull({
    root: resolved(values.get("--root") ?? ENGINE_ROOT),
    privateRoot: privateArg === undefined ? null : resolved(privateArg),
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
  }).pipe(Effect.provide(Layer.mergeAll(ProcessLock.layer, SyncStep.python)));
  return yield* finish(ending, json);
});

const SCHEDULE_VALUE_FLAGS = new Set(["--root", "--private"]);
const SCHEDULE_BOOL_FLAGS = new Set(["--install", "--json"]);

const runSchedule = Effect.fn("runSchedule")(function* (
  args: ReadonlyArray<string>,
  env: Readonly<Record<string, string | undefined>>,
) {
  const json = args.includes("--json");
  const parsedRes = parseArgs(args, SCHEDULE_VALUE_FLAGS, SCHEDULE_BOOL_FLAGS);
  if (!parsedRes.ok) {
    return yield* stopped("schedule", json, 2, parsedRes.message);
  }
  const { values, booleans, positionals } = parsedRes.parsed;
  const privateArg = values.get("--private");
  if (positionals.length > 0 || privateArg === undefined) {
    return yield* stopped(
      "schedule",
      json,
      2,
      privateArg === undefined
        ? "--private <dir> is required"
        : `unexpected arguments: ${positionals.join(" ")}`,
    );
  }
  const ending = yield* schedule({
    root: resolved(values.get("--root") ?? ENGINE_ROOT),
    privateRoot: resolved(privateArg),
    install: booleans.has("--install"),
    home: os.homedir(),
    platform: process.platform,
    env,
    uv: Bun.which("uv"),
    user: userName(env),
    uid: process.getuid?.() ?? 0,
    say: sayFor(json),
    syncStdout: json ? 2 : "inherit",
  }).pipe(Effect.provide(SyncStep.python));
  return yield* finish(ending, json);
});

export const runCli = Effect.fn("runCli")(function* (
  args: ReadonlyArray<string>,
  env: Readonly<Record<string, string | undefined>> = process.env,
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
    return yield* runSync(rest);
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
  if (command === "build") {
    return yield* runBuild(rest);
  }
  if (command === "lock") {
    return yield* runLock(rest);
  }
  if (command === "pull") {
    return yield* runPull(rest, env);
  }
  if (command === "schedule") {
    return yield* runSchedule(rest, env);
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
