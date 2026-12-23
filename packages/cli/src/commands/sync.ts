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
  validateRuntime,
  withStep,
} from "@dotfiles/core";
import type { Plan, SyncEnding } from "@dotfiles/core";
import { DigestCache, HostInfo } from "@dotfiles/platform";
import { Cause, Console, Effect, Predicate, Schema } from "effect";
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

interface Stopped {
  readonly status: 3;
  readonly stop: string;
}

const REPLAN_LIMIT = "5 minutes";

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

const sayStop = (cause: Cause.Cause<unknown>): Effect.Effect<Stopped> => {
  const stop = causeText(cause);
  return Effect.as(Console.error(`Sync stopped: ${stop}`), { status: 3, stop });
};

/** Print what blocks the machine once an update has stopped, from a plan made after the stop. */
const sayBlockers = (plan: Plan, json: boolean) => {
  if (json) return Console.log(diffToJson(plan.result));
  const rows =
    plan.blocked.length === 0
      ? "A new plan after the stop finds nothing that blocks this machine; the stop's own step still holds."
      : renderDiff({ ...plan.result, differences: plan.blocked }).trimEnd();
  return Console.log(
    `What blocks this machine after the stop:\n${rows}\n${planSummary(plan)}`,
  );
};

const SYNC_SPEC: OptionSpec = {
  values: ["--public", "--private", "--install-root", "--ending", "--profile"],
  booleans: [
    "--apply",
    "--check",
    "--candidate",
    "--json",
    "--notes",
    "--public-only",
  ],
  help: [
    "usage: dotfiles sync [-h] [--public SETUP] [--private SETUP | --public-only] [--profile PROFILE] [--apply | --check | --candidate] [--json] [--notes] [--install-root DIR] [--ending FILE]",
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
          Effect.catchCause((cause) =>
            Effect.gen(function* () {
              // Said before the new plan, which can fail or take minutes.
              const stopped = yield* sayStop(cause);
              const now = yield* planSync(setup, device, treeOptions).pipe(
                Effect.timeout(REPLAN_LIMIT),
                Effect.catchCause((why) =>
                  Effect.as(
                    Console.error(
                      `Sync could not plan again after the stop, so what blocks this machine now is not known: ${causeText(why)}`,
                    ),
                    null,
                  ),
                ),
              );
              if (now !== null) {
                assessment.plan = now;
                yield* sayBlockers(now, jsonOutput);
              }
              return stopped;
            }),
          ),
        );
        if ("stop" in applied) return applied;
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
    if ("stop" in plan) return plan;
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
    Effect.catchCause(sayStop),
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
              ...Array.from(
                new Set(plan.unread.map(({ detail }) => detail)),
                (detail) => ({ step: "sync", kind: "unread", detail }),
              ),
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
