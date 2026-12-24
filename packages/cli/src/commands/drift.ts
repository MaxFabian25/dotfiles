import * as path from "node:path";
import {
  DescriptionError,
  DeviceRoots,
  HostProfileError,
  detectCurrentDevice,
  deviceForProfile,
  diffExitCode,
  diffSetup,
  diffToJson,
  errorMessage,
  loadSetup,
  refuseLinkedAgentHomes,
  renderDiff,
  resolveHostProfile,
  resolveRoots,
} from "@dotfiles/core";
import { DigestCache, HostInfo } from "@dotfiles/platform";
import { Cause, Console, Effect } from "effect";
import { parseStandardOptions } from "../options.ts";
import type { OptionSpec } from "../options.ts";
import { BaseRuntimeLayer, resolvePublicOnlyFlag } from "../runtime.ts";

const DRIFT_SPEC: OptionSpec = {
  values: ["--public", "--private", "--profile"],
  booleans: [
    "--json",
    "--notes",
    "--full-audit",
    "--expected-unmanaged",
    "--public-only",
  ],
  help: [
    "usage: dotfiles drift [-h] [--public SETUP] [--private SETUP | --public-only] [--profile PROFILE] [--json] [--notes] [--full-audit] [--expected-unmanaged]",
    "",
    "Compare two rendered setup roots against this device.",
    "",
    "options:",
    "  -h, --help            show this help message and exit",
    "  --public SETUP        public setup directory",
    "  --private SETUP       optional private setup directory",
    "  --public-only         suppress sibling private setup auto-discovery",
    "  --profile PROFILE     select a host profile from setup/profiles/<id>.toml",
    "  --json                emit JSON output",
    "  --notes               list notes in full",
    "  --full-audit          run a full tree digest audit",
    "  --expected-unmanaged  apply expected-unmanaged rules",
  ].join("\n"),
};

export const runDrift = Effect.fn("runDrift")(function* (
  args: ReadonlyArray<string>,
  env: Readonly<Record<string, string | undefined>>,
) {
  const parsedRes = yield* parseStandardOptions(
    "Drift stopped",
    args,
    DRIFT_SPEC,
  );
  if (!parsedRes.ok) {
    return parsedRes.exitCode;
  }

  const publicArg = parsedRes.parsed.values.get("--public");
  const privateArg = parsedRes.parsed.values.get("--private");
  const profileArg = parsedRes.parsed.values.get("--profile");
  const publicOnlyRes = resolvePublicOnlyFlag(
    parsedRes.parsed.booleans,
    privateArg,
    env,
  );
  if (!publicOnlyRes.ok) {
    yield* Console.error(`Drift stopped: ${publicOnlyRes.message}`);
    return 2;
  }
  const { publicOnly } = publicOnlyRes;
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

    const status = diffExitCode(diff);
    if (jsonOutput) {
      yield* Console.log(diffToJson(diff, status));
    } else {
      yield* Console.log(renderDiff(diff, { notes: showNotes }).trimEnd());
    }
    return status;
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
