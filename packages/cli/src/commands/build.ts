import * as path from "node:path";
import {
  DescriptionError,
  DeviceRoots,
  Install,
  PackageBuilder,
  SourceCache,
  errorMessage,
  isInstallManaged,
  isPlatform,
  loadSetup,
  nativePlatform,
  resolveRoots,
  setupForPlatform,
  staleEntries,
} from "@dotfiles/core";
import type { Package } from "@dotfiles/core";
import { Cause, Console, Effect, Result } from "effect";
import { parseStandardOptions } from "../options.ts";
import type { OptionSpec } from "../options.ts";
import { BaseRuntimeLayer, resolvePublicOnlyFlag } from "../runtime.ts";

const BUILD_SPEC: OptionSpec = {
  values: [
    "--public",
    "--private",
    "--output",
    "--seed",
    "--platform",
    "--package",
  ],
  booleans: ["--unmanaged", "--public-only"],
  help: [
    "usage: dotfiles build [-h] --public SETUP --output DIR [--private SETUP | --public-only] [--seed DIR] [--platform PLATFORM] [--package NAME] [--unmanaged]",
    "",
    "Build locked packages into an isolated output directory.",
    "",
    "options:",
    "  -h, --help           show this help message and exit",
    "  --public SETUP       public setup directory (required)",
    "  --private SETUP      optional private setup directory",
    "  --public-only        suppress sibling private setup auto-discovery",
    "  --output DIR         isolated output directory (required)",
    "  --seed DIR           optional source cache seed directory (repeatable)",
    "  --platform PLATFORM  target platform (macos, linux, windows)",
    "  --package NAME       build only named package(s) (repeatable)",
    "  --unmanaged          also build unmanaged Codex engine packages",
  ].join("\n"),
};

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

export const runBuild = Effect.fn("runBuild")(function* (
  args: ReadonlyArray<string>,
  env: Readonly<Record<string, string | undefined>>,
) {
  const parsedRes = yield* parseStandardOptions(
    "Build stopped",
    args,
    BUILD_SPEC,
  );
  if (!parsedRes.ok) {
    return parsedRes.exitCode;
  }
  const publicArg = parsedRes.parsed.values.get("--public");
  const privateArg = parsedRes.parsed.values.get("--private");
  const publicOnlyRes = resolvePublicOnlyFlag(
    parsedRes.parsed.booleans,
    privateArg,
    env,
  );
  if (!publicOnlyRes.ok) {
    yield* Console.error(`Build stopped: ${publicOnlyRes.message}`);
    return 2;
  }
  const { publicOnly } = publicOnlyRes;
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
