import * as fs from "node:fs";
import * as path from "node:path";
import {
  BuildError,
  DescriptionError,
  DeviceRoots,
  PackageBuilder,
  SourceCache,
  errorMessage,
  findStaleLocks,
  loadSetup,
  ownSource,
  refreshLocks,
  renderRoot,
  resolveRoots,
  rootOf,
} from "@dotfiles/core";
import type { Visibility } from "@dotfiles/core";
import { AtomicFs } from "@dotfiles/platform";
import { Cause, Console, Effect } from "effect";
import { jsonText } from "@dotfiles/platform/json";
import { parseStandardOptions } from "../options.ts";
import type { OptionSpec } from "../options.ts";
import { BaseRuntimeLayer, resolvePublicOnlyFlag } from "../runtime.ts";

const LOCK_SPEC: OptionSpec = {
  values: ["--public", "--private", "--output", "--entry", "--seed"],
  booleans: ["--write", "--check", "--json", "--public-only"],
  help: [
    "usage: dotfiles lock [-h] --public SETUP [--private SETUP | --public-only] [--output DIR] [--entry NAME ...] [--seed DIR ...] [--write | --check [--json]]",
    "",
    "Preview or write the lock digests of entries from other people's sources.",
    "The digests of own skills and packages are worked out from their files and stored nowhere.",
    "",
    "options:",
    "  -h, --help       show this help message and exit",
    "  --public SETUP   public setup directory (required)",
    "  --private SETUP  optional private setup directory",
    "  --public-only    suppress sibling private setup auto-discovery",
    "  --output DIR     isolated build output directory (required unless --check)",
    "  --entry NAME     entry name to refresh or check (repeatable)",
    "  --seed DIR       optional source cache seed directory (repeatable)",
    "  --write          write updated lock files",
    "  --check          check for stale locks and unusable own entries without writing",
    '  --json           with --check, also write {"stale": [NAME, ...]}, the entries without a matching lock, to stdout',
  ].join("\n"),
};

export const runLock = Effect.fn("runLock")(function* (
  args: ReadonlyArray<string>,
  env: Readonly<Record<string, string | undefined>>,
) {
  const parsedRes = yield* parseStandardOptions(
    "Lock stopped",
    args,
    LOCK_SPEC,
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
    yield* Console.error(`Lock stopped: ${publicOnlyRes.message}`);
    return 2;
  }
  const { publicOnly } = publicOnlyRes;
  const outputArg = parsedRes.parsed.values.get("--output");
  const entries = parsedRes.parsed.multiValues.get("--entry") ?? [];
  const checkOnly = parsedRes.parsed.booleans.has("--check");
  const writeFiles = parsedRes.parsed.booleans.has("--write");
  if (checkOnly && writeFiles) {
    yield* Console.error(
      "Lock stopped: --check cannot be combined with --write",
    );
    return 2;
  }
  const json = parsedRes.parsed.booleans.has("--json");
  if (json && !checkOnly) {
    yield* Console.error("Lock stopped: --json needs --check");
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
      const findings = findStaleLocks(setup).filter(
        (item) => selected.size === 0 || selected.has(item.name),
      );
      if (json) {
        yield* Console.log(jsonText({ stale: findings.map((f) => f.name) }));
      }
      for (const { name, reason, refreshCommand } of findings) {
        yield* Console.error(
          `${name}: ${reason}${refreshCommand === null ? "" : `; run ${refreshCommand}`}`,
        );
      }
      return findings.length > 0 ? 1 : 0;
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
    for (const name of entries) {
      const entry = setup.packages[name] ?? setup.loose[name];
      const source = entry === undefined ? null : ownSource(entry);
      if (source !== null) {
        yield* Console.log(
          `${name}: nothing to lock, because its digests are worked out from ${source.path}`,
        );
      }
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
