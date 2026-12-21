import * as fs from "node:fs";
import * as path from "node:path";
import { decodeJson, runTree } from "@dotfiles/platform";
import { Clock, Effect, Result } from "effect";
import { isPlainRecord, nativeCliEnvironment } from "../host-state.ts";
import { errorCodeOf, osErrorText, utf8, whileHeld } from "../portable.ts";
import { contents, isFile, lstatOrAbsent } from "../sync-files.ts";
import { PullError, decodeTrimmedText } from "./ending.ts";
import type { PullOptions } from "./ending.ts";

const BUN_DEPS_TIMEOUT_SECONDS = 180;

const DEPENDENCY_FIELDS = [
  "dependencies",
  "devDependencies",
  "optionalDependencies",
  "peerDependencies",
] as const;

const defaultInstallDeps = (
  repoRoot: string,
  options: PullOptions,
): Effect.Effect<void, PullError> => {
  const timeoutSeconds =
    options.installDepsTimeoutSeconds ?? BUN_DEPS_TIMEOUT_SECONDS;
  return runTree({
    cmd: [
      ...(options.installDepsCommand ?? [
        process.execPath,
        "install",
        "--frozen-lockfile",
      ]),
    ],
    cwd: repoRoot,
    env: nativeCliEnvironment(options.env),
    timeoutSeconds,
    stdout: "pipe",
    stderr: "pipe",
    stopWithCaller: true,
  }).pipe(
    Effect.catchTags({
      TreeTimeoutError: () =>
        Effect.fail(
          new PullError({
            message: `timed out after ${String(timeoutSeconds)} seconds`,
          }),
        ),
      TreeSpawnError: (error) =>
        Effect.fail(
          new PullError({ message: `did not start: ${error.message}` }),
        ),
    }),
    Effect.flatMap((result) => {
      if (result.exitCode !== 0) {
        const detail =
          decodeTrimmedText(result.stderr) ||
          decodeTrimmedText(result.stdout) ||
          `exited ${String(result.exitCode)}`;
        return Effect.fail(new PullError({ message: detail }));
      }
      return Effect.void;
    }),
  );
};

function readJsonRecord(filePath: string): Record<string, unknown> | null {
  try {
    const stat = lstatOrAbsent(filePath);
    if (stat === undefined || stat.isSymbolicLink() || !stat.isFile()) {
      return null;
    }
    const parsed: unknown = decodeJson(
      utf8(new Uint8Array(fs.readFileSync(filePath))),
    );
    return isPlainRecord(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function addDeclaredPackages(
  manifest: Record<string, unknown>,
  declared: Set<string>,
): number {
  let depCount = 0;
  for (const field of DEPENDENCY_FIELDS) {
    const section = manifest[field];
    if (isPlainRecord(section)) {
      for (const name of Object.keys(section)) {
        declared.add(name);
        depCount += 1;
      }
    }
  }
  const pkgName = manifest["name"];
  if (typeof pkgName === "string" && pkgName.length > 0) {
    declared.add(pkgName);
  }
  return depCount;
}

function collectDeclaredPackages(manifestRoot: string): Set<string> | null {
  const rootPkg = readJsonRecord(path.join(manifestRoot, "package.json"));
  if (rootPkg === null) {
    return null;
  }
  const declared = new Set<string>();
  let depCount = addDeclaredPackages(rootPkg, declared);

  const rawWorkspaces = rootPkg["workspaces"];
  if (rawWorkspaces !== undefined) {
    const patterns = Array.isArray(rawWorkspaces)
      ? rawWorkspaces
      : isPlainRecord(rawWorkspaces) && Array.isArray(rawWorkspaces["packages"])
        ? rawWorkspaces["packages"]
        : null;
    if (patterns === null) {
      return null;
    }
    let realManifestRoot: string;
    try {
      realManifestRoot = fs.realpathSync(manifestRoot);
    } catch {
      return null;
    }
    for (const rawPattern of patterns) {
      if (typeof rawPattern !== "string") {
        return null;
      }
      const trimmed = rawPattern.trim().replace(/\/+$/u, "");
      if (
        trimmed.length === 0 ||
        trimmed.startsWith("!") ||
        trimmed.startsWith("/") ||
        trimmed.includes("\\") ||
        trimmed.split("/").some((segment) => segment === "..")
      ) {
        return null;
      }
      const hasGlob = /[*?[\]{}]/u.test(trimmed);
      if (hasGlob) {
        let matches: Array<string>;
        try {
          matches = Array.from(
            new Bun.Glob(`${trimmed}/package.json`).scanSync({
              cwd: manifestRoot,
              onlyFiles: true,
              dot: false,
            }),
          );
        } catch {
          return null;
        }
        for (const relPkg of matches) {
          const pkgPath = path.resolve(manifestRoot, relPkg);
          let realPkgPath: string;
          try {
            realPkgPath = fs.realpathSync(pkgPath);
          } catch {
            return null;
          }
          const relFromRoot = path.relative(realManifestRoot, realPkgPath);
          if (
            relFromRoot.length === 0 ||
            relFromRoot.startsWith(`..${path.sep}`) ||
            path.isAbsolute(relFromRoot)
          ) {
            return null;
          }
          const wsPkg = readJsonRecord(pkgPath);
          if (wsPkg === null) {
            return null;
          }
          depCount += addDeclaredPackages(wsPkg, declared);
        }
      } else {
        const wsPkgPath = path.join(
          manifestRoot,
          ...trimmed.split("/"),
          "package.json",
        );
        const wsPkg = readJsonRecord(wsPkgPath);
        if (wsPkg === null) {
          return null;
        }
        depCount += addDeclaredPackages(wsPkg, declared);
      }
    }
  }

  return depCount > 0 ? declared : null;
}

function isBunStoreSymlink(
  linkPath: string,
  bunStoreRealPath: string,
): boolean {
  let rawTarget: string;
  let linkDirReal: string;
  try {
    rawTarget = fs.readlinkSync(linkPath);
    linkDirReal = fs.realpathSync(path.dirname(linkPath));
  } catch {
    return false;
  }
  const resolved = path.resolve(linkDirReal, rawTarget);
  const rel = path.relative(bunStoreRealPath, resolved);
  if (
    rel.length === 0 ||
    rel === ".." ||
    rel.startsWith(`..${path.sep}`) ||
    path.isAbsolute(rel)
  ) {
    return false;
  }
  const segments = rel.split(path.sep);
  return segments.length >= 3 && segments[1] === "node_modules";
}

function removeSymlinkOrJunction(target: string): void {
  try {
    whileHeld(() => fs.unlinkSync(target));
  } catch (error) {
    if (
      process.platform === "win32" &&
      (errorCodeOf(error) === "EPERM" || errorCodeOf(error) === "EISDIR")
    ) {
      whileHeld(() => fs.rmdirSync(target));
      return;
    }
    throw error;
  }
}

/** Remove top-level Bun isolated-linker symlinks (and their `.bin` shims) for packages no longer declared in
 * `manifestRoot/package.json` or its workspaces. Fails closed on missing or unreadable manifests and touches only
 * symlinks targeting `node_modules/.bun/<entry>/node_modules/...`. */
export function pruneStaleIsolatedNodeModules(
  manifestRoot: string,
  nodeModulesPath: string,
): ReadonlyArray<string> {
  const nmStat = lstatOrAbsent(nodeModulesPath);
  if (
    nmStat === undefined ||
    nmStat.isSymbolicLink() ||
    !nmStat.isDirectory()
  ) {
    return [];
  }
  const bunStorePath = path.join(nodeModulesPath, ".bun");
  const bunStoreStat = lstatOrAbsent(bunStorePath);
  if (
    bunStoreStat === undefined ||
    bunStoreStat.isSymbolicLink() ||
    !bunStoreStat.isDirectory()
  ) {
    return [];
  }
  let bunStoreRealPath: string;
  let nmRealPath: string;
  try {
    bunStoreRealPath = fs.realpathSync(bunStorePath);
    nmRealPath = fs.realpathSync(nodeModulesPath);
  } catch {
    return [];
  }
  const declared = collectDeclaredPackages(manifestRoot);
  if (declared === null) {
    return [];
  }

  const pruned: Array<string> = [];
  for (const entry of fs.readdirSync(nodeModulesPath, {
    withFileTypes: true,
  })) {
    if (entry.name.startsWith(".")) {
      continue;
    }
    const entryPath = path.join(nodeModulesPath, entry.name);
    if (entry.name.startsWith("@")) {
      const scopeStat = lstatOrAbsent(entryPath);
      if (
        scopeStat === undefined ||
        scopeStat.isSymbolicLink() ||
        !scopeStat.isDirectory()
      ) {
        continue;
      }
      for (const child of fs.readdirSync(entryPath, { withFileTypes: true })) {
        const pkgName = `${entry.name}/${child.name}`;
        if (declared.has(pkgName)) {
          continue;
        }
        const childPath = path.join(entryPath, child.name);
        const childStat = lstatOrAbsent(childPath);
        if (
          childStat !== undefined &&
          childStat.isSymbolicLink() &&
          isBunStoreSymlink(childPath, bunStoreRealPath)
        ) {
          removeSymlinkOrJunction(childPath);
          pruned.push(pkgName);
        }
      }
      if (fs.readdirSync(entryPath).length === 0) {
        try {
          fs.rmdirSync(entryPath);
        } catch {
          // Leave scope folder if recreated concurrently.
        }
      }
    } else {
      if (declared.has(entry.name)) {
        continue;
      }
      const entryStat = lstatOrAbsent(entryPath);
      if (
        entryStat !== undefined &&
        entryStat.isSymbolicLink() &&
        isBunStoreSymlink(entryPath, bunStoreRealPath)
      ) {
        removeSymlinkOrJunction(entryPath);
        pruned.push(entry.name);
      }
    }
  }

  if (pruned.length > 0) {
    const prunedSet = new Set(pruned);
    const binDir = path.join(nodeModulesPath, ".bin");
    const binStat = lstatOrAbsent(binDir);
    if (
      binStat !== undefined &&
      !binStat.isSymbolicLink() &&
      binStat.isDirectory()
    ) {
      let binRealPath: string | null = null;
      try {
        binRealPath = fs.realpathSync(binDir);
      } catch {
        binRealPath = null;
      }
      if (binRealPath !== null) {
        for (const binName of fs.readdirSync(binDir)) {
          const binPath = path.join(binDir, binName);
          const stat = lstatOrAbsent(binPath);
          if (stat === undefined || !stat.isSymbolicLink()) {
            continue;
          }
          let rawTarget: string;
          try {
            rawTarget = fs.readlinkSync(binPath);
          } catch {
            continue;
          }
          const resolved = path.resolve(binRealPath, rawTarget);
          const rel = path.relative(nmRealPath, resolved);
          if (
            rel.length === 0 ||
            rel === ".." ||
            rel.startsWith(`..${path.sep}`) ||
            path.isAbsolute(rel)
          ) {
            continue;
          }
          const parts = rel.split(path.sep);
          const first = parts[0];
          const second = parts[1];
          const targetPkg =
            first !== undefined && first.startsWith("@")
              ? second !== undefined
                ? `${first}/${second}`
                : ""
              : (first ?? "");
          if (prunedSet.has(targetPkg)) {
            removeSymlinkOrJunction(binPath);
          }
        }
      }
    }
  }

  return pruned.sort();
}

export const syncBunDeps = Effect.fn("syncBunDeps")(function* (
  source: string,
  checkout: string,
  state: string,
  label: "public" | "private",
  options: PullOptions,
) {
  if (!options.apply) {
    return null;
  }
  const lockPath = path.join(source, "bun.lock");
  if (!isFile(lockPath)) {
    return null;
  }
  const digestResult = yield* Effect.try({
    try: () => {
      const hasher = new Bun.CryptoHasher("sha256");
      hasher.update(fs.readFileSync(lockPath));
      return hasher.digest("hex");
    },
    catch: (error) => osErrorText(error),
  }).pipe(Effect.result);
  if (Result.isFailure(digestResult)) {
    const detail = digestResult.failure;
    yield* options.say.err(`Bun dependencies not synced (${label}): ${detail}`);
    return {
      outcome: "failed",
      detail,
      left: true,
      attention: [detail],
    } as const;
  }
  const digest = digestResult.success;
  const expectedStamp = `${digest} ${path.resolve(checkout)}`;
  const stampPath = path.join(state, `bun-lock-${label}.sha256`);
  const nodeModulesPath = path.join(checkout, "node_modules");
  const prunedResult = yield* Effect.try({
    try: () => pruneStaleIsolatedNodeModules(source, nodeModulesPath),
    catch: (error) => osErrorText(error),
  }).pipe(Effect.result);
  if (Result.isFailure(prunedResult)) {
    const detail = prunedResult.failure;
    yield* options.say.err(`Bun dependencies not synced (${label}): ${detail}`);
    return {
      outcome: "failed",
      detail,
      left: true,
      attention: [detail],
    } as const;
  }
  const pruned = prunedResult.success;
  const recorded = yield* contents(stampPath).pipe(
    Effect.map((bytes) => (bytes === null ? null : utf8(bytes).trim())),
    Effect.orElseSucceed(() => null),
  );
  if (
    pruned.length === 0 &&
    recorded === expectedStamp &&
    fs.existsSync(nodeModulesPath)
  ) {
    return null;
  }
  const installer =
    options.installDeps ??
    ((root: string, _label: "public" | "private") =>
      defaultInstallDeps(root, options));
  const installError = yield* Effect.try({
    try: () => {
      if (!fs.existsSync(nodeModulesPath)) {
        fs.rmSync(stampPath, { force: true });
        fs.mkdirSync(nodeModulesPath);
      } else if (pruned.length > 0) {
        fs.rmSync(stampPath, { force: true });
      }
    },
    catch: (error) => new PullError({ message: osErrorText(error) }),
  }).pipe(
    Effect.andThen(() => installer(source, label)),
    Effect.as(null),
    Effect.catch((error) => Effect.succeed(error.message || String(error))),
  );
  if (installError !== null) {
    yield* options.say.err(
      `Bun dependencies not synced (${label}): ${installError}`,
    );
    return {
      outcome: "failed",
      detail: installError,
      left: true,
      attention: [installError],
    } as const;
  }
  const now = yield* Clock.currentTimeMillis;
  const writeError = yield* Effect.try({
    try: () => {
      fs.mkdirSync(state, { recursive: true });
      const tmp = path.join(
        state,
        `bun-lock-${label}.sha256.tmp-${String(process.pid)}-${String(now)}`,
      );
      try {
        fs.writeFileSync(tmp, `${expectedStamp}\n`, "utf8");
        whileHeld(() => fs.renameSync(tmp, stampPath));
      } catch (err) {
        try {
          fs.rmSync(tmp, { force: true });
        } catch {
          // Best-effort cleanup of temp file.
        }
        throw err;
      }
    },
    catch: (error) => osErrorText(error),
  }).pipe(
    Effect.as(null),
    Effect.catch((msg) => Effect.succeed(msg)),
  );
  if (writeError !== null) {
    yield* options.say.err(
      `Bun dependencies not synced (${label}): ${writeError}`,
    );
    return {
      outcome: "failed",
      detail: writeError,
      left: true,
      attention: [writeError],
    } as const;
  }
  const detail =
    pruned.length > 0
      ? `bun.lock ${digest.slice(0, 12)} (pruned ${String(pruned.length)} stale isolated ${pruned.length === 1 ? "link" : "links"})`
      : `bun.lock ${digest.slice(0, 12)}`;
  yield* options.say.out(`Bun dependencies synced (${label}): ${detail}`);
  return {
    outcome: "done",
    detail,
    left: false,
    attention: [],
  } as const;
});
