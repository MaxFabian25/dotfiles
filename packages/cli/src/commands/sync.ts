import * as fs from "node:fs";
import * as path from "node:path";
import {
  AcceptedApply,
  AcceptedInstallations,
  DescriptionError,
  DeviceRoots,
  HostProfileError,
  HostRehearsal,
  STEPS,
  applySync,
  changedStop,
  changesModels,
  detectCurrentDevice,
  deviceForProfile,
  diffToJson,
  errorCode,
  errorMessage,
  failureText,
  installTools,
  loadSetup,
  planExitCode,
  planSummary,
  planSync,
  refuseLinkedAgentHomes,
  renderDiff,
  resolveHostProfile,
  resolveRoots,
  samePath,
  setupForPlatform,
  stateFolder,
  stopOf,
  stopText,
  unreadNotices,
  validateRuntime,
  withStep,
  withTemporaryBuilder,
} from "@dotfiles/core";
import type {
  ApplyTimings,
  Plan,
  PlanTimings,
  SyncEnding,
  SyncPhaseTimings,
} from "@dotfiles/core";
import { DigestCache, digestCachePath, HostInfo } from "@dotfiles/platform";
import { Cause, Console, Effect, Predicate, Schema } from "effect";
import { jsonText } from "@dotfiles/platform/json";
import { parseStandardOptions } from "../options.ts";
import type { OptionSpec } from "../options.ts";
import { BaseRuntimeLayer, resolvePublicOnlyFlag } from "../runtime.ts";

// A sync that refuses to plan: its message follows "Sync stopped:".
class SyncRefused extends Schema.TaggedError<
  SyncRefused,
  { readonly brand: unique symbol }
>()("SyncRefused", {
  message: Schema.String,
}) {}

const STOPPED = 3;

interface Stopped {
  readonly status: typeof STOPPED;
  readonly stop: string;
}

function causeText(cause: Cause.Cause<unknown>): string {
  const error = Cause.squash(cause);
  // A step that throws, rather than fails, still names its file when its error is a system's or this engine's own.
  const known =
    Cause.hasFails(cause) ||
    errorCode(error) !== "" ||
    Predicate.hasProperty(error, "_tag");
  return known
    ? stopOf(error, failureText(error))
    : withStep(Cause.pretty(cause), STEPS.crashed());
}

/** Print what blocks the machine once an update has stopped, from a plan made after the stop, and return that plan, or
 * undefined when it fails too. Nothing here goes to stderr, where the stop has to stay the last line, but with --json. */
export const sayBlockers = Effect.fnUntraced(function* <E, R>(
  plan: Effect.Effect<Plan, E, R>,
  json: boolean,
) {
  const now = yield* plan.pipe(
    Effect.timeoutOrElse({
      duration: "5 minutes",
      orElse: () =>
        Effect.fail(
          new SyncRefused({
            message: stopText({
              problem: "the new plan took more than 5 minutes",
              step: STEPS.pullAgain(),
            }),
          }),
        ),
    }),
    Effect.catchCause((why) =>
      Effect.as(
        (json ? Console.error : Console.log)(
          `Sync could not plan again after the stop, so what blocks this machine now is not known: ${causeText(why)}`,
        ),
        undefined,
      ),
    ),
  );
  if (now === undefined) return now;
  if (json) {
    yield* Console.log(diffToJson(now.result, STOPPED));
  } else if (now.blocked.length === 0) {
    // Without the usual summary, which says that an update ran through and left changes.
    yield* Console.log(
      `A new plan after the stop finds nothing that blocks this machine, and ${String(now.changes.length)} changes to make. The stop's own step still holds.`,
    );
  } else {
    const rows = renderDiff({ ...now.result, differences: now.blocked });
    yield* Console.log(
      `What blocks this machine after the stop:\n${rows.trimEnd()}\n${planSummary(now)}`,
    );
  }
  return now;
});

const SYNC_SPEC: OptionSpec = {
  values: ["--public", "--private", "--install-root", "--ending", "--profile"],
  booleans: [
    "--apply",
    "--check",
    "--candidate",
    "--json",
    "--notes",
    "--full-audit",
    "--renew-hooks",
    "--public-only",
  ],
  help: [
    "usage: dotfiles sync [-h] [--public SETUP] [--private SETUP | --public-only] [--profile PROFILE] [--apply | --check | --candidate] [--json] [--notes] [--full-audit] [--renew-hooks] [--install-root DIR] [--ending FILE]",
    "",
    "Plan or reconcile installed skills, plugins, rules and tools.",
    "",
    "options:",
    "  -h, --help          show this help message and exit",
    "  --public SETUP      public setup directory",
    "  --private SETUP     optional private setup directory",
    "  --public-only       suppress sibling private setup auto-discovery",
    "  --profile PROFILE   select a host profile from setup/profiles/<id>.toml",
    "  --apply             apply managed changes to this device",
    "  --check             check device state without applying",
    "  --candidate         rehearse candidate changes without applying",
    "  --json              emit JSON output",
    "  --notes             list notes in full",
    "  --full-audit        re-read and hash every installed file instead of using the digest cache",
    "  --renew-hooks       with --apply, renew Codex's trust in the hooks of each plugin installed as this release holds it",
    "  --install-root DIR  target engine checkout (requires --ending; cannot be combined with --candidate)",
    "  --ending FILE       write JSON sync ending report to FILE",
  ].join("\n"),
};

export const runSync = Effect.fn("runSync")(function* (
  args: ReadonlyArray<string>,
  env: Readonly<Record<string, string | undefined>>,
) {
  const parsedRes = yield* parseStandardOptions(
    "Sync stopped",
    args,
    SYNC_SPEC,
  );
  if (!parsedRes.ok) {
    return parsedRes.exitCode;
  }
  const { values, booleans } = parsedRes.parsed;
  const publicOnlyRes = resolvePublicOnlyFlag(
    booleans,
    values.get("--private"),
    env,
  );
  if (!publicOnlyRes.ok) {
    yield* Console.error(`Sync stopped: ${publicOnlyRes.message}`);
    return 2;
  }
  const { publicOnly } = publicOnlyRes;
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
  const explicitFullAudit = booleans.has("--full-audit");
  const ending = values.get("--ending");
  const profileArg = values.get("--profile");

  const applying = booleans.has("--apply");
  const candidate = booleans.has("--candidate");
  const renewHooks = booleans.has("--renew-hooks");
  if (renewHooks && !applying) {
    yield* Console.error("Sync stopped: --renew-hooks requires --apply");
    return 2;
  }
  const installRoot = values.get("--install-root");
  if (installRoot !== undefined && (candidate || ending === undefined)) {
    yield* Console.error(
      "Sync stopped: --install-root requires --ending and cannot be combined with --candidate",
    );
    return 2;
  }
  const assessment: {
    plan: Plan | undefined;
    initialTimings: PlanTimings | undefined;
    applyTimings: ApplyTimings | undefined;
    verifyTimings: PlanTimings | undefined;
    applied: boolean | undefined;
  } = {
    plan: undefined,
    initialTimings: undefined,
    applyTimings: undefined,
    verifyTimings: undefined,
    applied: undefined,
  };
  const backups: Array<string> = [];
  const unread: Array<string> = [];
  let backupsSaid = 0;
  const sayBackups = Effect.suspend(() => {
    const fresh = backups.slice(backupsSaid);
    backupsSaid = backups.length;
    return Effect.forEach(fresh, (line) => Console.error(line), {
      concurrency: 1,
      discard: true,
    });
  });
  /** Say on a pull's update that it is blocked by something else than the last one was. */
  const sayChange = Effect.fnUntraced(function* (stop: string) {
    if (!applying || ending === undefined) return;
    const changed = yield* changedStop(
      stateFolder(DeviceRoots.current({ env }).home),
      stop,
      assessment.plan?.blocked.map(({ detail }) => detail),
    );
    if (changed !== null) yield* Console.error(changed);
  });
  // The stop is the last line on stderr, because the readers of a scheduled pull's log look for it there.
  const sayStop = Effect.fnUntraced(function* (cause: Cause.Cause<unknown>) {
    const stop = causeText(cause);
    yield* sayBackups;
    yield* sayChange(stop);
    yield* Console.error(`Sync stopped: ${stop}`);
    return { status: STOPPED, stop } satisfies Stopped;
  });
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
        message: stopText({
          problem: `this device installs from the checkout at ${installed}, whose plugin builds this engine at ${engineDir} cannot see`,
          step: STEPS.thatCheckout(),
        }),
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
    if (applying && device.hosts.some(({ host }) => host === "codex")) {
      // Codex refuses to list its plugins while its home folder is missing, as on a new machine.
      yield* Effect.try({
        try: () =>
          fs.mkdirSync(deviceRoots.codexHome, { recursive: true, mode: 0o700 }),
        catch: (error) => new SyncRefused({ message: failureText(error) }),
      });
    }
    const hostInfo = yield* HostInfo;
    const hostEnv = yield* hostInfo.current;
    const cacheDbPath = digestCachePath(hostEnv.stateDir);
    const projected = setupForPlatform(setup, device.platform, { profile });
    const plan = yield* Effect.gen(function* () {
      const cache = yield* DigestCache;
      const fullAudit =
        explicitFullAudit || (!candidate && (yield* cache.isFullAuditDue()));
      const initialTreeOptions = {
        treeOptions: { cache, snapshotOptions: { full: fullAudit } },
        profile,
      };
      const treeOptions = { treeOptions: { cache }, profile };
      let current: Plan = yield* planSync(setup, device, {
        ...initialTreeOptions,
        allowUncommitted: candidate,
      });
      assessment.plan = current;
      assessment.initialTimings = current.timings;
      if (candidate) {
        // The apply step, which a candidate never reaches, validates changed settings and checks each
        // file against the copy it last accepted, and a pull stops there too.
        const owner = new AcceptedInstallations(projected, device, { profile });
        yield* validateRuntime(owner.configurations, device.roots, {
          proposed: true,
        }).pipe(
          // A release that edits the models file is checked here for a misspelled model.
          Effect.catchTag("ModelNotOffered", (error) =>
            error.aboutModels && changesModels(owner.configurations)
              ? Effect.fail(error)
              : Effect.void,
          ),
        );
        const observations = current.observations;
        yield* Effect.try({
          try: () => {
            new AcceptedApply(owner).rehearse(observations);
            new HostRehearsal(projected, device, current).run();
          },
          catch: (error) => new SyncRefused({ message: failureText(error) }),
        });
        // Read as the engine that installs here, whose folder the receipts name, so that only what the
        // change touches is built.
        const installingRoots = DeviceRoots.current({
          engine: installed ?? engineDir,
          env,
        });
        const installing = new AcceptedApply(
          new AcceptedInstallations(
            projected,
            { ...device, roots: installingRoots },
            { profile },
          ),
        );
        const unbuilt = yield* Effect.try({
          try: () => installing.unbuilt(observations),
          catch: (error) => new SyncRefused({ message: failureText(error) }),
        });
        if (unbuilt.length > 0) {
          yield* withTemporaryBuilder(projected, installingRoots, (builder) => {
            installing.rehearseBuilds(unbuilt, builder);
          });
        }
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
          renewHooks,
          command: ["dotfiles", ...args].join(" ").slice(0, 300),
        }).pipe(
          Effect.catchCause((cause) =>
            Effect.gen(function* () {
              // Said before the new plan, which can fail or take minutes.
              const stopped = yield* sayStop(cause);
              // The plan from before the stop says nothing of the machine now, so a failed one leaves no counts.
              assessment.plan = yield* sayBlockers(
                planSync(setup, device, treeOptions),
                jsonOutput,
              );
              return stopped;
            }),
          ),
        );
        if ("stop" in applied) return applied;
        assessment.applyTimings = applied.timings;
        assessment.applied = applied.applied;
        // Without an apply, this is still the first plan.
        if (applied.applied) assessment.verifyTimings = applied.plan.timings;
        current = applied.plan;
        assessment.plan = current;
        if (applied.backup !== null) {
          yield* Console.error(`Backups: ${applied.backup}`);
        }
        for (const held of applied.held) {
          yield* Console.error(held.notice);
        }
        for (const notice of unreadNotices(applied.unread)) {
          unread.push(notice);
          yield* Console.error(notice);
        }
      }
      yield* cache.flush;
      if (fullAudit && !candidate && planExitCode(current) !== 3) {
        yield* cache.recordFullAudit;
      }
      return current;
    }).pipe(Effect.provide(DigestCache.makeLayer(cacheDbPath)));
    if ("stop" in plan) return plan;
    const status =
      candidate && plan.blocked.length === 0 ? 0 : planExitCode(plan);
    if (jsonOutput) {
      yield* Console.log(diffToJson(plan.result, status));
    } else {
      yield* Console.log(
        renderDiff(plan.result, { notes: showNotes }).replace(/\n$/u, ""),
      );
      yield* Console.log(planSummary(plan));
    }
    return { status };
  });

  const result = yield* runEffect.pipe(
    Effect.provide(BaseRuntimeLayer),
    Effect.catchCause(sayStop),
  );
  yield* sayBackups;
  if (ending === undefined) {
    return result.status;
  }
  const plan = assessment.plan;
  if (!("stop" in result) && plan !== undefined && plan.blocked.length > 0) {
    yield* sayChange("");
  }
  const hostReads = ({ hostReadsMs }: PlanTimings): Record<string, number> =>
    Object.fromEntries(
      Object.entries(hostReadsMs).flatMap(([host, ms]) =>
        ms === undefined ? [] : [[host, ms]],
      ),
    );
  const timings: SyncPhaseTimings | undefined =
    assessment.initialTimings === undefined
      ? undefined
      : {
          planMs: assessment.initialTimings.totalMs,
          hostReadsMs: hostReads(assessment.initialTimings),
          ...(assessment.initialTimings.profileHooksMs !== undefined
            ? { profileHooksMs: assessment.initialTimings.profileHooksMs }
            : {}),
          ...(assessment.applyTimings !== undefined
            ? {
                recheckMs: assessment.applyTimings.recheckMs,
                prepareMs: assessment.applyTimings.prepareMs,
                applyMs: assessment.applyTimings.applyMs,
                verifyMs: assessment.applyTimings.verifyMs,
              }
            : {}),
          ...(assessment.verifyTimings !== undefined
            ? {
                verifyHostReadsMs: hostReads(assessment.verifyTimings),
                verifyProfileHooksMs: assessment.verifyTimings.profileHooksMs,
              }
            : {}),
        };
  const report: SyncEnding = {
    ...(plan === undefined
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
              ...Array.from(
                new Set(plan.unread.map(({ detail }) => detail)),
                (detail) => ({ step: "sync", kind: "unread", detail }),
              ),
              ...unread.map((detail) => ({
                step: "sync",
                kind: "unread-source",
                detail,
              })),
              ...backups.map((detail) => ({
                step: "sync",
                kind: "edited-backup",
                detail,
              })),
            ],
          },
        }),
    ...(assessment.applied !== undefined
      ? { applied: assessment.applied }
      : {}),
    ...(timings !== undefined ? { timings } : {}),
  };
  return yield* Effect.try({
    try: () => {
      fs.writeFileSync(ending, jsonText(report));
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
