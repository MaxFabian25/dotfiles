import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { decodeJson, runTree, writeAtomicFileSync } from "@dotfiles/platform";
import { Effect, Predicate, Result, Schema } from "effect";
import { jsonText } from "@dotfiles/platform/json";
import { compareCodeUnits } from "./host-state.ts";
import { errorCodeOf, osErrorText, utf8 } from "./portable.ts";
import { isFile, lstatOrAbsent } from "./sync-files.ts";

export const AGENT_BUN_SHIM_SCHEMA_VERSION = "v1";
/** A new machine downloads every package. In an empty Ubuntu that took more than two minutes. */
export const AGENT_BUN_INSTALL_TIMEOUT_MS = 15 * 60_000;
const AGENT_BUN_SHIM_MARKER = "_agentBunNodePathShim";

export class AgentBunError extends Schema.TaggedError<
  AgentBunError,
  { readonly brand: unique symbol }
>()("AgentBunError", {
  message: Schema.String,
}) {}

const SyncState = Schema.Struct({
  digest: Schema.String,
  schemaVersion: Schema.String,
});
const decodeSyncState = Schema.decodeResult(Schema.fromJsonString(SyncState), {
  onExcessProperty: "error",
});

export interface AgentBunShimResult {
  readonly patchedRoots: ReadonlyArray<string>;
  readonly writtenSubpaths: ReadonlyArray<string>;
  readonly skippedSubpaths: ReadonlyArray<string>;
}

export interface AgentBunSyncResult {
  readonly status: "up-to-date" | "pending" | "synced";
  readonly digest: string;
  readonly targetDir: string;
  readonly reason?: string | undefined;
  readonly shims?: AgentBunShimResult | undefined;
}

export interface SyncAgentBunOptions {
  readonly apply: boolean;
  readonly env?: Readonly<Record<string, string | undefined>> | undefined;
  readonly installCommand?: ReadonlyArray<string> | undefined;
  readonly timeoutMs?: number | undefined;
  readonly install?:
    ((targetDir: string) => Effect.Effect<void, AgentBunError>) | undefined;
}

function text(data: Uint8Array): string {
  return new TextDecoder("utf-8", { fatal: false }).decode(data).trim();
}

function isRecordObject(value: unknown): value is Record<string, unknown> {
  return Predicate.isObject(value) && !Array.isArray(value);
}

function isStrictlyInside(root: string, candidate: string): boolean {
  const rel = path.relative(root, candidate);
  return (
    rel.length > 0 &&
    rel !== ".." &&
    !rel.startsWith(`..${path.sep}`) &&
    !path.isAbsolute(rel)
  );
}

function validateSubpathKey(subpathKey: string): ReadonlyArray<string> | null {
  if (!subpathKey.startsWith("./")) {
    return null;
  }
  const subpathRel = subpathKey.slice(2);
  if (
    subpathRel.length === 0 ||
    subpathRel.includes("\\") ||
    subpathRel.endsWith("/")
  ) {
    return null;
  }
  const segments = subpathRel.split("/");
  if (
    segments.some(
      (segment) => segment.length === 0 || segment === "." || segment === "..",
    )
  ) {
    return null;
  }
  return segments;
}

function validatePackageName(
  packageName: string,
): ReadonlyArray<string> | null {
  if (
    packageName.length === 0 ||
    packageName.includes("\\") ||
    packageName.startsWith("/") ||
    packageName.endsWith("/") ||
    path.isAbsolute(packageName)
  ) {
    return null;
  }
  const segments = packageName.split("/");
  if (
    segments.some(
      (segment) => segment.length === 0 || segment === "." || segment === "..",
    )
  ) {
    return null;
  }
  return segments;
}

function resolveExportTarget(entry: unknown): string | null {
  if (Predicate.isString(entry)) {
    return entry;
  }
  if (Array.isArray(entry)) {
    for (const candidate of entry) {
      const resolved = resolveExportTarget(candidate);
      if (resolved !== null) {
        return resolved;
      }
    }
    return null;
  }
  if (!isRecordObject(entry)) {
    return null;
  }
  for (const condition of ["bun", "import", "node", "default"] as const) {
    if (Object.hasOwn(entry, condition)) {
      const resolved = resolveExportTarget(entry[condition]);
      if (resolved !== null) {
        return resolved;
      }
    }
  }
  return null;
}

function inspectExportsField(exportsField: unknown): {
  readonly rootExport: unknown;
  readonly subpathEntries: Array<readonly [string, unknown]>;
} {
  let rootExport: unknown = undefined;
  const subpathEntries: Array<readonly [string, unknown]> = [];
  if (Predicate.isString(exportsField) || Array.isArray(exportsField)) {
    rootExport = exportsField;
  } else if (isRecordObject(exportsField)) {
    const keys = Object.keys(exportsField);
    const isSubpathMap = keys.some((key) => key.startsWith("."));
    if (isSubpathMap) {
      rootExport = Object.hasOwn(exportsField, ".")
        ? exportsField["."]
        : undefined;
      for (const key of keys) {
        if (
          key === "." ||
          key === "./package.json" ||
          !key.startsWith("./") ||
          key.includes("*")
        ) {
          continue;
        }
        subpathEntries.push([key, exportsField[key]]);
      }
    } else {
      rootExport = exportsField;
    }
  }
  // Shallowest subpaths first so parent shims (e.g. ./ui) exist before nested ones (e.g. ./ui/testing).
  subpathEntries.sort(([a], [b]) => {
    const depthDiff = a.split("/").length - b.split("/").length;
    return depthDiff !== 0 ? depthDiff : compareCodeUnits(a, b);
  });
  return { rootExport, subpathEntries };
}

function validateTargetInsidePackage(
  pkgRoot: string,
  target: string,
  label: string,
): Effect.Effect<string, AgentBunError> {
  if (
    target.length === 0 ||
    target.includes("\\") ||
    path.isAbsolute(target) ||
    !target.startsWith("./")
  ) {
    return Effect.fail(
      new AgentBunError({
        message: `${label}: export target ${jsonText(target)} must be a relative path inside the package root`,
      }),
    );
  }
  const targetAbs = path.resolve(pkgRoot, ...target.slice(2).split("/"));
  if (!isStrictlyInside(pkgRoot, targetAbs)) {
    return Effect.fail(
      new AgentBunError({
        message: `${label}: export target ${jsonText(target)} escapes package root`,
      }),
    );
  }
  if (fs.existsSync(targetAbs)) {
    try {
      const realTarget = fs.realpathSync(targetAbs);
      if (!isStrictlyInside(pkgRoot, realTarget)) {
        return Effect.fail(
          new AgentBunError({
            message: `${label}: export target ${jsonText(target)} resolves via symlink outside package root`,
          }),
        );
      }
    } catch (error) {
      return Effect.fail(
        new AgentBunError({
          message: `${label}: cannot resolve target ${jsonText(target)}: ${osErrorText(error)}`,
        }),
      );
    }
  }
  return Effect.succeed(targetAbs);
}

function parseJsonObjectFile(
  filePath: string,
): Effect.Effect<Record<string, unknown>, AgentBunError> {
  return Effect.try({
    try: () => {
      const parsed: unknown = decodeJson(
        utf8(new Uint8Array(fs.readFileSync(filePath))),
      );
      if (!isRecordObject(parsed)) {
        throw new Error("JSON root must be an object");
      }
      return parsed;
    },
    catch: (error) =>
      new AgentBunError({
        message: `${filePath}: cannot parse package.json: ${osErrorText(error)}`,
      }),
  });
}

function isOwnedShimDirectory(subpathDir: string): boolean {
  const pkgJsonPath = path.join(subpathDir, "package.json");
  const stat = lstatOrAbsent(pkgJsonPath);
  if (stat === undefined || stat.isSymbolicLink() || !stat.isFile()) {
    return false;
  }
  try {
    const parsed: unknown = decodeJson(
      utf8(new Uint8Array(fs.readFileSync(pkgJsonPath))),
    );
    return isRecordObject(parsed) && parsed[AGENT_BUN_SHIM_MARKER] === true;
  } catch {
    return false;
  }
}

function isOnlyOwnedShimsOrEmpty(dir: string): boolean {
  const stat = lstatOrAbsent(dir);
  if (stat === undefined || stat.isSymbolicLink() || !stat.isDirectory()) {
    return false;
  }
  if (isOwnedShimDirectory(dir)) {
    return true;
  }
  try {
    const entries = fs.readdirSync(dir, { withFileTypes: true });
    return entries.every(
      (entry) =>
        !entry.isSymbolicLink() &&
        entry.isDirectory() &&
        isOnlyOwnedShimsOrEmpty(path.join(dir, entry.name)),
    );
  } catch {
    return false;
  }
}

function hasUnsafeAncestor(pkgRoot: string, subpathDir: string): boolean {
  const rel = path.relative(pkgRoot, subpathDir);
  const parts = rel.split(path.sep);
  let current = pkgRoot;
  for (let index = 0; index < parts.length - 1; index += 1) {
    const segment = parts[index];
    if (segment === undefined) {
      continue;
    }
    current = path.join(current, segment);
    const stat = lstatOrAbsent(current);
    if (stat !== undefined && (stat.isSymbolicLink() || !stat.isDirectory())) {
      return true;
    }
  }
  return false;
}

function toPosixRelative(fromDir: string, targetFile: string): string {
  const rel = path.relative(fromDir, targetFile).split(path.sep).join("/");
  return rel.startsWith(".") ? rel : `./${rel}`;
}

/** Materialize root `main` and static subpath `package.json` shims derived from `package.json#exports` so Bun's
 * `NODE_PATH` resolver resolves exports-only pure-ESM packages and their static subpaths under `--install=disable`. */
export const materializeNodePathShims = Effect.fn("materializeNodePathShims")(
  function* (
    nodeModulesDir: string,
    packageNames: ReadonlyArray<string>,
  ): Effect.fn.Return<AgentBunShimResult, AgentBunError> {
    const nodeModulesRoot = path.resolve(nodeModulesDir);
    const patchedRoots: Array<string> = [];
    const writtenSubpaths: Array<string> = [];
    const skippedSubpaths: Array<string> = [];
    if (packageNames.length === 0) {
      return { patchedRoots, writtenSubpaths, skippedSubpaths };
    }
    const realNodeModulesRoot = yield* Effect.try({
      try: () => fs.realpathSync(nodeModulesRoot),
      catch: (error) =>
        new AgentBunError({
          message: `${nodeModulesRoot}: cannot resolve node_modules directory: ${osErrorText(error)}`,
        }),
    });

    for (const packageName of packageNames) {
      const segments = validatePackageName(packageName);
      if (segments === null) {
        return yield* new AgentBunError({
          message: `Invalid package name ${jsonText(packageName)}`,
        });
      }
      const pkgLinkPath = path.resolve(nodeModulesRoot, ...segments);
      if (!isStrictlyInside(nodeModulesRoot, pkgLinkPath)) {
        return yield* new AgentBunError({
          message: `Package ${jsonText(packageName)} resolves outside node_modules`,
        });
      }
      const pkgRoot = yield* Effect.try({
        try: () => fs.realpathSync(pkgLinkPath),
        catch: (error) =>
          new AgentBunError({
            message: `${pkgLinkPath}: cannot resolve installed package: ${osErrorText(error)}`,
          }),
      });
      if (!isStrictlyInside(realNodeModulesRoot, pkgRoot)) {
        return yield* new AgentBunError({
          message: `Package ${jsonText(packageName)} resolves via symlink outside node_modules`,
        });
      }
      const pkgJsonPath = path.join(pkgRoot, "package.json");
      const pkgJsonStat = lstatOrAbsent(pkgJsonPath);
      if (
        pkgJsonStat === undefined ||
        pkgJsonStat.isSymbolicLink() ||
        !pkgJsonStat.isFile()
      ) {
        return yield* new AgentBunError({
          message: `${pkgJsonPath}: package.json must be a regular non-symlink file inside the package root`,
        });
      }
      const pkg = yield* parseJsonObjectFile(pkgJsonPath);
      if (!Object.hasOwn(pkg, "exports") || pkg["exports"] === undefined) {
        continue;
      }

      const { rootExport, subpathEntries } = inspectExportsField(
        pkg["exports"],
      );

      const existingMain = pkg["main"];
      const hasStringMain =
        Predicate.isString(existingMain) && existingMain.length > 0;
      if (!hasStringMain && rootExport !== undefined) {
        const rootTarget = resolveExportTarget(rootExport);
        if (rootTarget !== null) {
          const targetAbs = yield* validateTargetInsidePackage(
            pkgRoot,
            rootTarget,
            `${packageName} root export`,
          );
          const normalizedMain = toPosixRelative(pkgRoot, targetAbs);
          const updatedPkg: Record<string, unknown> = {
            ...pkg,
            main: normalizedMain,
          };
          yield* Effect.try({
            try: () => {
              writeAtomicFileSync(
                pkgJsonPath,
                `${JSON.stringify(updatedPkg, null, 2)}\n`,
                { tempPrefix: ".pkg-shim-" },
              );
            },
            catch: (error) =>
              new AgentBunError({
                message: `${pkgJsonPath}: cannot write main shim: ${osErrorText(error)}`,
              }),
          });
          patchedRoots.push(packageName);
        }
      }

      for (const [subpathKey, entry] of subpathEntries) {
        const subpathSegments = validateSubpathKey(subpathKey);
        if (subpathSegments === null) {
          return yield* new AgentBunError({
            message: `${packageName}: invalid export subpath ${jsonText(subpathKey)}`,
          });
        }
        const subpathRel = subpathSegments.join("/");
        const subpathDir = path.resolve(pkgRoot, ...subpathSegments);
        if (!isStrictlyInside(pkgRoot, subpathDir)) {
          return yield* new AgentBunError({
            message: `${packageName}: export subpath ${jsonText(subpathKey)} escapes package root`,
          });
        }
        const target = resolveExportTarget(entry);
        if (target === null) {
          continue;
        }
        const targetAbs = yield* validateTargetInsidePackage(
          pkgRoot,
          target,
          `${packageName} export ${subpathKey}`,
        );
        if (hasUnsafeAncestor(pkgRoot, subpathDir)) {
          skippedSubpaths.push(`${packageName}/${subpathRel}`);
          continue;
        }
        const existingStat = lstatOrAbsent(subpathDir);
        if (existingStat !== undefined) {
          if (
            existingStat.isSymbolicLink() ||
            !existingStat.isDirectory() ||
            !isOnlyOwnedShimsOrEmpty(subpathDir)
          ) {
            skippedSubpaths.push(`${packageName}/${subpathRel}`);
            continue;
          }
        }
        const relativeMain = toPosixRelative(subpathDir, targetAbs);
        const shimContent = `${jsonText(
          {
            type: "module",
            main: relativeMain,
            [AGENT_BUN_SHIM_MARKER]: true,
          },
          2,
        )}\n`;
        const shimPkgPath = path.join(subpathDir, "package.json");
        yield* Effect.try({
          try: () => {
            fs.mkdirSync(subpathDir, { recursive: true });
            writeAtomicFileSync(shimPkgPath, shimContent, {
              tempPrefix: ".subpath-shim-",
            });
          },
          catch: (error) =>
            new AgentBunError({
              message: `${shimPkgPath}: cannot write subpath shim: ${osErrorText(error)}`,
            }),
        });
        writtenSubpaths.push(`${packageName}/${subpathRel}`);
      }
    }

    return { patchedRoots, writtenSubpaths, skippedSubpaths };
  },
);

function computeSyncDigest(
  pkgBytes: Uint8Array,
  lockBytes: Uint8Array,
): string {
  const hasher = crypto.createHash("sha256");
  hasher.update("package.json\0");
  hasher.update(pkgBytes);
  hasher.update("\0bun.lock\0");
  hasher.update(lockBytes);
  hasher.update("\0schema\0");
  hasher.update(AGENT_BUN_SHIM_SCHEMA_VERSION);
  return hasher.digest("hex");
}

function readSyncState(statePath: string): typeof SyncState.Type | null {
  try {
    const raw = utf8(new Uint8Array(fs.readFileSync(statePath)));
    const decoded = decodeSyncState(raw);
    return Result.isSuccess(decoded) ? decoded.success : null;
  } catch (error) {
    if (errorCodeOf(error) === "ENOENT") {
      return null;
    }
    return null;
  }
}

function checkDeclaredDepsReady(
  nodeModulesDir: string,
  packageNames: ReadonlyArray<string>,
): string | null {
  if (packageNames.length === 0) {
    return null;
  }
  const nodeModulesRoot = path.resolve(nodeModulesDir);
  let realNodeModulesRoot: string;
  try {
    realNodeModulesRoot = fs.realpathSync(nodeModulesRoot);
  } catch {
    return "missing node_modules directory";
  }
  for (const packageName of packageNames) {
    const segments = validatePackageName(packageName);
    if (segments === null) {
      return `invalid dependency name ${jsonText(packageName)}`;
    }
    const pkgLinkPath = path.resolve(nodeModulesRoot, ...segments);
    if (!isStrictlyInside(nodeModulesRoot, pkgLinkPath)) {
      return `dependency ${jsonText(packageName)} resolves outside node_modules`;
    }
    let pkgRoot: string;
    try {
      pkgRoot = fs.realpathSync(pkgLinkPath);
    } catch {
      return `missing installed package ${packageName}`;
    }
    if (!isStrictlyInside(realNodeModulesRoot, pkgRoot)) {
      return `dependency ${jsonText(packageName)} resolves via symlink outside node_modules`;
    }
    const pkgJsonPath = path.join(pkgRoot, "package.json");
    const pkgJsonStat = lstatOrAbsent(pkgJsonPath);
    if (
      pkgJsonStat === undefined ||
      pkgJsonStat.isSymbolicLink() ||
      !pkgJsonStat.isFile()
    ) {
      return `missing installed package ${packageName}`;
    }
    let parsed: Record<string, unknown>;
    try {
      const raw: unknown = decodeJson(
        utf8(new Uint8Array(fs.readFileSync(pkgJsonPath))),
      );
      if (!isRecordObject(raw)) {
        return `unreadable node_modules/${packageName}/package.json`;
      }
      parsed = raw;
    } catch {
      return `unreadable node_modules/${packageName}/package.json`;
    }
    if (!Object.hasOwn(parsed, "exports") || parsed["exports"] === undefined) {
      continue;
    }
    const { rootExport, subpathEntries } = inspectExportsField(
      parsed["exports"],
    );
    if (rootExport !== undefined && resolveExportTarget(rootExport) !== null) {
      if (!Predicate.isString(parsed["main"]) || parsed["main"].length === 0) {
        return `missing string main in node_modules/${packageName}/package.json`;
      }
    }
    for (const [subpathKey, entry] of subpathEntries) {
      const subpathSegments = validateSubpathKey(subpathKey);
      if (subpathSegments === null) {
        return `invalid export subpath ${jsonText(subpathKey)} in ${packageName}`;
      }
      const target = resolveExportTarget(entry);
      if (target === null) {
        continue;
      }
      const subpathRel = subpathSegments.join("/");
      const subpathDir = path.resolve(pkgRoot, ...subpathSegments);
      if (!isStrictlyInside(pkgRoot, subpathDir)) {
        return `export subpath ${jsonText(subpathKey)} escapes ${packageName}`;
      }
      if (hasUnsafeAncestor(pkgRoot, subpathDir)) {
        continue;
      }
      const existingStat = lstatOrAbsent(subpathDir);
      if (existingStat === undefined) {
        return `missing subpath shim ${packageName}/${subpathRel}`;
      }
      if (existingStat.isSymbolicLink() || !existingStat.isDirectory()) {
        continue;
      }
      if (isOwnedShimDirectory(subpathDir)) {
        continue;
      }
      if (isOnlyOwnedShimsOrEmpty(subpathDir)) {
        return `missing subpath shim ${packageName}/${subpathRel}`;
      }
    }
  }
  return null;
}

const defaultInstallAgentBun = Effect.fn("defaultInstallAgentBun")(function* (
  targetDir: string,
  options: SyncAgentBunOptions,
): Effect.fn.Return<void, AgentBunError> {
  const timeoutMs = options.timeoutMs ?? AGENT_BUN_INSTALL_TIMEOUT_MS;
  const timeoutSeconds = Math.max(0.001, timeoutMs / 1000);
  const cmd = options.installCommand ?? [
    process.execPath,
    "--no-env-file",
    `--config=${os.devNull}`,
    "install",
    "--frozen-lockfile",
    "--ignore-scripts",
  ];
  const result = yield* runTree({
    cmd,
    cwd: targetDir,
    env: options.env ?? process.env,
    timeoutSeconds,
    stdout: "pipe",
    stderr: "pipe",
    stopWithCaller: true,
  }).pipe(
    Effect.catchTags({
      TreeTimeoutError: () =>
        Effect.fail(
          new AgentBunError({
            message: `agent-bun install timed out after ${String(timeoutMs)} ms`,
          }),
        ),
      TreeSpawnError: (error) =>
        Effect.fail(
          new AgentBunError({
            message: `agent-bun install did not start: ${error.message}`,
          }),
        ),
    }),
  );
  if (result.exitCode !== 0) {
    const detail =
      text(result.stderr) ||
      text(result.stdout) ||
      `exited ${String(result.exitCode)}`;
    return yield* new AgentBunError({
      message: `agent-bun install failed: ${detail}`,
    });
  }
});

/** Sync `~/.local/share/agent-bun` from `~/.config/agent-bun/{package.json,bun.lock}` and materialize `NODE_PATH`
 * shims for declared dependencies. Returns `null` when either config file is absent. */
export const syncAgentBun = Effect.fn("syncAgentBun")(function* (
  home: string,
  options: SyncAgentBunOptions,
): Effect.fn.Return<AgentBunSyncResult | null, AgentBunError> {
  const configDir = path.join(home, ".config", "agent-bun");
  const configPkgPath = path.join(configDir, "package.json");
  const configLockPath = path.join(configDir, "bun.lock");
  if (!isFile(configPkgPath) || !isFile(configLockPath)) {
    return null;
  }

  const pkgBytes = yield* Effect.try({
    try: () => new Uint8Array(fs.readFileSync(configPkgPath)),
    catch: (error) =>
      new AgentBunError({
        message: `${configPkgPath}: cannot read package.json: ${osErrorText(error)}`,
      }),
  });
  const lockBytes = yield* Effect.try({
    try: () => new Uint8Array(fs.readFileSync(configLockPath)),
    catch: (error) =>
      new AgentBunError({
        message: `${configLockPath}: cannot read bun.lock: ${osErrorText(error)}`,
      }),
  });
  const parsedPkg = yield* Effect.try({
    try: () => {
      const parsed: unknown = decodeJson(utf8(pkgBytes));
      if (!isRecordObject(parsed)) {
        throw new Error("JSON root must be an object");
      }
      return parsed;
    },
    catch: (error) =>
      new AgentBunError({
        message: `${configPkgPath}: invalid package.json: ${osErrorText(error)}`,
      }),
  });
  const rawDeps = parsedPkg["dependencies"];
  const packageNames = isRecordObject(rawDeps)
    ? Object.keys(rawDeps).sort(compareCodeUnits)
    : [];

  const digest = computeSyncDigest(pkgBytes, lockBytes);
  const targetDir = path.join(home, ".local", "share", "agent-bun");
  const statePath = path.join(targetDir, ".sync-state.json");
  const nodeModulesDir = path.join(targetDir, "node_modules");

  const currentState = readSyncState(statePath);
  const stateMatches =
    currentState !== null &&
    currentState.digest === digest &&
    currentState.schemaVersion === AGENT_BUN_SHIM_SCHEMA_VERSION;
  const depProblem = checkDeclaredDepsReady(nodeModulesDir, packageNames);

  if (stateMatches && depProblem === null) {
    return {
      status: "up-to-date",
      digest,
      targetDir,
    };
  }

  const reason = !stateMatches
    ? "config or lockfile changed"
    : (depProblem ?? "dependencies incomplete");

  if (!options.apply) {
    return {
      status: "pending",
      digest,
      targetDir,
      reason,
    };
  }

  yield* Effect.try({
    try: () => {
      fs.mkdirSync(targetDir, { recursive: true });
      // Invalidate any prior sync state before mutating targetDir so interrupted repairs always retry.
      fs.rmSync(statePath, { force: true });
      writeAtomicFileSync(path.join(targetDir, "package.json"), pkgBytes, {
        tempPrefix: ".agent-bun-pkg-",
      });
      writeAtomicFileSync(path.join(targetDir, "bun.lock"), lockBytes, {
        tempPrefix: ".agent-bun-lock-",
      });
    },
    catch: (error) =>
      new AgentBunError({
        message: `${targetDir}: cannot stage package.json and bun.lock: ${osErrorText(error)}`,
      }),
  });

  const installer =
    options.install ?? ((dir: string) => defaultInstallAgentBun(dir, options));
  yield* installer(targetDir);

  const shims = yield* materializeNodePathShims(nodeModulesDir, packageNames);

  yield* Effect.try({
    try: () => {
      writeAtomicFileSync(
        statePath,
        `${jsonText(
          {
            digest,
            schemaVersion: AGENT_BUN_SHIM_SCHEMA_VERSION,
          },
          2,
        )}\n`,
        { tempPrefix: ".sync-state-" },
      );
    },
    catch: (error) =>
      new AgentBunError({
        message: `${statePath}: cannot write sync state: ${osErrorText(error)}`,
      }),
  });

  return {
    status: "synced",
    digest,
    targetDir,
    shims,
  };
});
