import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import * as posixPath from "node:path/posix";
import {
  decodeJson,
  encodeCanonicalJson,
  extractTar,
} from "@dotfiles/platform";
import { Cause, Effect, Schema } from "effect";
import { jsonText } from "@dotfiles/platform/json";
import {
  ALL_SKILL_ROOTS,
  EntrySource,
  Install,
  Recipe,
  computeIntent,
  installVia,
  isInstallManaged,
  ownSource,
  packagePlacement,
  pluginId,
  recipeSkills,
  rootOf,
} from "./description.ts";
import type {
  BuildSource,
  LocalSource,
  Lock,
  LockedTree,
  Package,
  Setup,
  SkillRoot,
  Visibility,
} from "./description.ts";
import {
  ALL_HOSTS,
  DeviceRoots,
  GIT_BASE_ARGS,
  bytesDigest,
  cloneUrl,
  compareCodeUnits,
  isPlainRecord,
  isRelativeTo,
  parseCommit,
  toPosixPath,
} from "./host-state.ts";
import type { Digest, Host, Platform } from "./host-state.ts";

const ALL_PLATFORMS: ReadonlyArray<Platform> = ["macos", "linux", "windows"];

function readStringRecord(value: unknown): Record<string, string> {
  if (!isPlainRecord(value)) {
    return {};
  }
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(value)) {
    if (typeof v === "string") {
      out[k] = v;
    }
  }
  return out;
}

function asStringOr(value: unknown, fallback: string): string {
  if (typeof value === "string") {
    return value;
  }
  if (typeof value === "number" || typeof value === "boolean") {
    return String(value);
  }
  return fallback;
}

function treeDigestSync(roots: DeviceRoots, dir: string): Digest {
  return roots.treeDigestSync(dir);
}
import {
  checkForbiddenText,
  checkSkillLinks,
  discoverOverlaySkillPaths,
  harnessGaps,
  parseSkillFrontmatter,
  planOverlays,
  readOptionalUtf8,
  adaptationFiles,
  skillsAddedBy,
  transformPolicyText,
  transformSkillText,
} from "./overlay-engine.ts";
import type {
  AdaptationSource,
  OverlayAdaptations,
  OverlayRegistry,
  OverlayWrite,
} from "./overlay-engine.ts";
import { pluginHookKeys } from "./codex-host.ts";
import { pythonErrorText } from "./installed-image.ts";
import { STEPS, saidText, stopOf, stopText, withStep } from "./stop-steps.ts";
import { dumpSimpleYaml } from "./yaml-emit.ts";

export class BuildError extends Schema.TaggedError<
  BuildError,
  { readonly brand: unique symbol }
>()("BuildError", {
  message: Schema.String,
}) {}

export interface BuiltTree {
  readonly name: string;
  readonly root: string;
  readonly version: string;
  readonly digest: Digest;
  readonly pristine: string | null;
}

const ALIGNED_ADAPTATION = "claude-host-names-1";
const DESCRIPTION_LIMIT = 1024;
const SKIP_PACKAGE_PARTS = new Set(["node_modules", ".in_use", "__pycache__"]);

function sha256Hex(bytes: Uint8Array): string {
  const hasher = new Bun.CryptoHasher("sha256");
  hasher.update(bytes);
  return hasher.digest("hex");
}

function sha256String(text: string): string {
  return sha256Hex(new TextEncoder().encode(text));
}

function canonicalStringSync(value: unknown): string {
  return Effect.runSync(encodeCanonicalJson(value));
}

function encodePythonSpacedSortedJson(value: unknown): string {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map(encodePythonSpacedSortedJson).join(", ")}]`;
  }
  const keys = Object.keys(value).sort(compareCodeUnits);
  const record = isPlainRecord(value) ? value : {};
  const entries = keys.map(
    (k) => `${jsonText(k)}: ${encodePythonSpacedSortedJson(record[k])}`,
  );
  return `{${entries.join(", ")}}`;
}

function escapeNonAsciiJson(jsonText: string): string {
  let out = "";
  for (let i = 0; i < jsonText.length; i += 1) {
    const code = jsonText.charCodeAt(i);
    if (code > 0x7f) {
      out += `\\u${code.toString(16).padStart(4, "0")}`;
    } else {
      out += jsonText[i] ?? "";
    }
  }
  return out;
}

function matchesSnapshotDigest(payload: unknown, digest: string): boolean {
  if (sha256String(canonicalStringSync(payload)) === digest) {
    return true;
  }
  const legacy = escapeNonAsciiJson(encodePythonSpacedSortedJson(payload));
  return sha256String(legacy) === digest;
}

function writeUtf8(filePath: string, text: string): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, new TextEncoder().encode(text));
}

function readUtf8(filePath: string): string {
  return new TextDecoder("utf-8", { fatal: true }).decode(
    fs.readFileSync(filePath),
  );
}

function readJsonRecord(filePath: string): Record<string, unknown> {
  const parsed: unknown = decodeJson(readUtf8(filePath));
  if (!isPlainRecord(parsed)) {
    throw new BuildError({ message: `Expected JSON object in ${filePath}` });
  }
  return parsed;
}

function escapeNonAscii(text: string): string {
  let out = "";
  for (let index = 0; index < text.length; index += 1) {
    const unit = text.charCodeAt(index);
    out +=
      unit > 0x7e
        ? `\\u${unit.toString(16).padStart(4, "0")}`
        : text.charAt(index);
  }
  return out;
}

function writeJsonPretty(
  filePath: string,
  value: unknown,
  options?: { readonly ensureAscii?: boolean | undefined },
): void {
  const rendered = `${JSON.stringify(value, null, 2)}\n`;
  writeUtf8(
    filePath,
    options?.ensureAscii === false ? rendered : escapeNonAscii(rendered),
  );
}

// As align_with_codex.write_json: through a temporary file that replaces the old one, keeping its mode, or 0o600.
function writeAlignedJson(filePath: string, value: unknown): void {
  const folder = path.dirname(filePath);
  fs.mkdirSync(folder, { recursive: true });
  const temporary = path.join(
    folder,
    `.tmp-${crypto.randomBytes(6).toString("hex")}`,
  );
  try {
    fs.writeFileSync(temporary, `${JSON.stringify(value, null, 2)}\n`, {
      flag: "wx",
    });
    const mode = fs.statSync(filePath, { throwIfNoEntry: false })?.mode;
    fs.chmodSync(temporary, mode === undefined ? 0o600 : mode & 0o777);
    renameWithRetry(temporary, filePath);
  } finally {
    fs.rmSync(temporary, { force: true });
  }
}

function makeStagingDir(parent: string, prefix: string): string {
  fs.mkdirSync(parent, { recursive: true });
  for (let attempt = 0; attempt < 100; attempt += 1) {
    const candidate = path.join(
      parent,
      `${prefix}${crypto.randomBytes(4).toString("hex")}`,
    );
    try {
      fs.mkdirSync(candidate);
      return candidate;
    } catch {
      // retry on collision
    }
  }
  throw new BuildError({
    message: `No free staging folder name under ${parent}`,
  });
}

function whileHeldSync<T>(op: () => T, attempts = 20, delayMs = 250): T {
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    try {
      return op();
    } catch (error) {
      const code: unknown =
        typeof error === "object" && error !== null
          ? Reflect.get(error, "code")
          : undefined;
      const retryable =
        process.platform === "win32" &&
        (code === "EPERM" || code === "EBUSY" || code === "EACCES");
      if (!retryable || attempt === attempts - 1) {
        throw error;
      }
      Bun.sleepSync(delayMs);
    }
  }
  throw new BuildError({ message: "whileHeldSync exhausted attempts" });
}

function renameWithRetry(source: string, target: string): void {
  whileHeldSync(() => {
    fs.renameSync(source, target);
  });
}

function removeTreeForce(target: string): void {
  if (!fs.existsSync(target)) {
    return;
  }
  whileHeldSync(() => {
    fs.rmSync(target, { recursive: true, force: true });
  });
}

function withStagingDir<T>(
  parent: string,
  prefix: string,
  use: (dir: string) => T,
): T {
  const dir = makeStagingDir(parent, prefix);
  try {
    return use(dir);
  } finally {
    removeTreeForce(dir);
  }
}

/** Build in a temporary folder, from the sources that the device's engine holds, and remove the folder afterwards. A
 * folder that can't be removed is a failure of its own, which names where it stays. */
export const withTemporaryBuilder = <A>(
  setup: Setup,
  device: DeviceRoots,
  use: (builder: PackageBuilder) => A,
): Effect.Effect<A, BuildError> => {
  // The folder has another name on each run, and the same failure has to read the same each time.
  const failed = (engine: string) => (error: unknown) =>
    new BuildError({
      message: [engine, toPosixPath(engine), path.basename(engine)].reduce(
        (text, name) => text.replaceAll(name, "[temporary folder]"),
        stopOf(error, pythonErrorText(error)),
      ),
    });
  return Effect.acquireUseRelease(
    Effect.try({
      try: () =>
        fs.realpathSync(
          fs.mkdtempSync(path.join(os.tmpdir(), "dotfiles-plan-")),
        ),
      catch: (error) =>
        new BuildError({ message: stopOf(error, pythonErrorText(error)) }),
    }),
    (engine) =>
      Effect.try({
        try: () => {
          const cache = path.join(device.engine, "sources");
          const seeds = fs.existsSync(cache)
            ? fs.readdirSync(cache).map((name) => path.join(cache, name))
            : [];
          const { home, codexHome, claudeHome, agentsHome } = device;
          return use(
            new PackageBuilder(
              setup,
              new DeviceRoots({
                home,
                codexHome,
                claudeHome,
                agentsHome,
                engine,
              }),
              engine,
              new SourceCache(path.join(engine, "sources"), seeds),
            ),
          );
        },
        catch: failed(engine),
      }),
    (engine) =>
      Effect.try({
        try: () => removeTreeForce(engine),
        catch: (error) =>
          new BuildError({
            message: `a temporary folder of this plan stays in ${path.dirname(engine)}: ${failed(engine)(error).message}`,
          }),
      }),
  ).pipe(
    // A caller reads one failure, so a build and a clean-up that both fail become one.
    Effect.catchCause((cause) => {
      const [build, cleanUp] = cause.reasons.filter(Cause.isFailReason);
      return build === undefined || cleanUp === undefined
        ? Effect.failCause(cause)
        : Effect.fail(
            new BuildError({
              message: `${cleanUp.error.message}; ${build.error.message}`,
            }),
          );
    }),
  );
};

/** Whether the install overlay changes the release of a Codex plugin. A check-only sync asks this too, so it writes only to
 * a temporary folder. */
export const isCodexBuildAdapted = (
  setup: Setup,
  device: DeviceRoots,
  pkg: Package,
  identity: string,
): Effect.Effect<boolean, BuildError> =>
  withTemporaryBuilder(setup, device, (builder) =>
    builder
      .overlay(pkg, "codex", identity, builder.codex(pkg).root)
      .some(({ before, after }) => before !== after),
  );

export function packageFiles(root: string): Record<string, string> {
  const resolved = path.resolve(root);
  const collected: Array<readonly [string, string]> = [];
  const walk = (current: string, parts: ReadonlyArray<string>) => {
    const entries = fs.readdirSync(current, { withFileTypes: true });
    for (const entry of entries) {
      if (SKIP_PACKAGE_PARTS.has(entry.name)) {
        continue;
      }
      const nextParts = [...parts, entry.name];
      const full = path.join(current, entry.name);
      const stat = fs.statSync(full);
      if (stat.isDirectory()) {
        walk(full, nextParts);
      } else if (stat.isFile() && entry.name !== ".orphaned_at") {
        const rel = nextParts.join("/");
        collected.push([rel, sha256Hex(fs.readFileSync(full))]);
      }
    }
  };
  if (fs.existsSync(resolved)) {
    walk(resolved, []);
  }
  collected.sort((a, b) => comparePartTuples(a[0], b[0]));
  const out: Record<string, string> = {};
  for (const [k, v] of collected) {
    out[k] = v;
  }
  return out;
}

function comparePartTuples(a: string, b: string): number {
  const pa = a.split("/");
  const pb = b.split("/");
  const len = Math.min(pa.length, pb.length);
  for (let i = 0; i < len; i += 1) {
    const cmp = compareCodeUnits(pa[i] ?? "", pb[i] ?? "");
    if (cmp !== 0) {
      return cmp;
    }
  }
  return pa.length - pb.length;
}

function recordsEqual(
  a: Readonly<Record<string, string>>,
  b: Readonly<Record<string, string>>,
): boolean {
  const keysA = Object.keys(a);
  const keysB = Object.keys(b);
  if (keysA.length !== keysB.length) {
    return false;
  }
  for (const key of keysA) {
    if (a[key] !== b[key]) {
      return false;
    }
  }
  return true;
}

export function snapshotContentHashes(root: string): Record<string, string> {
  const all = packageFiles(root);
  const out: Record<string, string> = {};
  for (const [rel, digest] of Object.entries(all)) {
    const parts = rel.split("/");
    if (
      parts.includes(".DS_Store") ||
      parts.includes("__pycache__") ||
      rel.endsWith(".pyc")
    ) {
      continue;
    }
    out[rel] = digest;
  }
  return out;
}

export function resolveChildPath(root: string, relative: string): string {
  if (
    relative.length === 0 ||
    relative.startsWith("/") ||
    relative.includes("\\") ||
    relative.includes(":") ||
    relative.split("/").includes("..")
  ) {
    throw new BuildError({
      message: `Not a repository-relative path: ${jsonText(relative)}`,
    });
  }
  const resolvedRoot = path.resolve(root);
  const target = path.resolve(resolvedRoot, ...relative.split("/"));
  if (!isRelativeTo(target, resolvedRoot)) {
    throw new BuildError({
      message: `Path leaves its source: ${jsonText(relative)}`,
    });
  }
  return target;
}

export function runGit(
  repository: string | null,
  args: ReadonlyArray<string>,
): Uint8Array {
  const cmd = [
    ...GIT_BASE_ARGS,
    ...(repository !== null ? ["-C", repository] : []),
    ...args,
  ];
  const proc = Bun.spawnSync(cmd, {
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
    timeout: 300_000,
  });
  if (proc.signalCode !== null && proc.signalCode !== undefined) {
    throw new BuildError({
      message: stopText({
        problem: `git ${args[0] ?? ""} terminated by signal ${proc.signalCode}`,
        step: STEPS.pullAgain(),
      }),
    });
  }
  if (proc.exitCode !== 0) {
    throw new BuildError({
      message: saidText({
        problem: `git ${args[0] ?? ""} failed${repository === null ? "" : ` in ${repository}`}`,
        said: new TextDecoder("utf-8").decode(proc.stderr),
        step: STEPS.fixSaid("Git"),
      }),
    });
  }
  return proc.stdout;
}

function runGitText(
  repository: string | null,
  args: ReadonlyArray<string>,
): string {
  return new TextDecoder("utf-8").decode(runGit(repository, args)).trim();
}

/** The origin that this checkout was given. `git remote get-url` would show it after the address rules in Git's settings,
 * and a cloud sandbox can send every fetch through an address of its own that way. */
function originOf(repository: string): string {
  return runGitText(repository, ["config", "--get", "remote.origin.url"]);
}

function requireCleanRepo(repository: string): void {
  if (
    runGitText(repository, ["rev-parse", "--is-bare-repository"]) === "true"
  ) {
    return;
  }
  if (runGitText(repository, ["status", "--porcelain"]).length > 0) {
    throw new BuildError({
      message: withStep(`Upstream checkout has local changes: ${repository}`),
    });
  }
}

function commitImmutableRelease(stage: string, release: string): void {
  if (fs.existsSync(release)) {
    if (!recordsEqual(packageFiles(release), packageFiles(stage))) {
      throw new BuildError({
        message: withStep(
          `Existing immutable release differs: ${release}`,
          STEPS.moveAside(release),
        ),
      });
    }
    return;
  }
  fs.mkdirSync(path.dirname(release), { recursive: true });
  renameWithRetry(stage, release);
}

export function readPluginManifest(root: string): Record<string, unknown> {
  for (const rel of [
    ".codex-plugin/plugin.json",
    ".claude-plugin/plugin.json",
    "plugin.json",
  ]) {
    const filePath = path.join(root, ...rel.split("/"));
    if (fs.existsSync(filePath) && fs.statSync(filePath).isFile()) {
      return readJsonRecord(filePath);
    }
  }
  throw new BuildError({ message: `No plugin manifest in ${root}` });
}

/**
 * Git source mirror cache and checkout manager (ports `sync_sources.Sources`).
 */
export class SourceCache {
  readonly directory: string;
  readonly seeds: Array<string>;

  constructor(directory: string, seeds: ReadonlyArray<string> = []) {
    this.directory = path.resolve(directory);
    this.seeds = [...seeds];
  }

  private static isAvailable(
    repository: string,
    commit: string,
    history: boolean,
  ): boolean {
    try {
      runGit(repository, ["cat-file", "-e", `${commit}^{commit}`]);
      if (history) {
        if (
          runGitText(repository, ["rev-parse", "--is-shallow-repository"]) ===
          "true"
        ) {
          return false;
        }
        runGit(repository, ["rev-list", "--count", commit]);
      }
      return true;
    } catch {
      return false;
    }
  }

  repository(url: string, commit: string, history = false): string {
    parseCommit(commit);
    const identity = cloneUrl(url);
    for (const seed of this.seeds) {
      try {
        const origin = originOf(seed);
        if (
          cloneUrl(origin) === identity &&
          SourceCache.isAvailable(seed, commit, history)
        ) {
          return seed;
        }
      } catch {
        // skip unreadable seed
      }
    }
    const key = sha256String(identity).slice(0, 24);
    const target = path.join(this.directory, key);
    if (!fs.existsSync(target)) {
      fs.mkdirSync(path.dirname(target), { recursive: true });
      runGit(null, ["init", "--bare", target]);
      runGit(target, ["remote", "add", "origin", identity]);
    }
    const actual = originOf(target);
    if (cloneUrl(actual) !== identity) {
      throw new BuildError({
        message: withStep(
          `Source cache has a different origin: ${target}`,
          STEPS.moveAside(target),
        ),
      });
    }
    if (!SourceCache.isAvailable(target, commit, history)) {
      const options = history ? ["--refetch"] : ["--depth=1"];
      if (
        history &&
        runGitText(target, ["rev-parse", "--is-shallow-repository"]) === "true"
      ) {
        options.push("--unshallow");
      }
      runGit(target, ["fetch", ...options, "origin", commit]);
      if (!SourceCache.isAvailable(target, commit, history)) {
        throw new BuildError({
          message: `Source lacks the required commit history: ${target} at ${commit}`,
        });
      }
    }
    return target;
  }

  extractTree(
    url: string,
    commit: string,
    destination: string,
    relative?: string,
  ): string {
    const repo = this.repository(url, commit);
    if (relative !== undefined && relative.length > 0) {
      resolveChildPath("/repository", relative);
    }
    const treeRef =
      relative !== undefined && relative.length > 0
        ? `${commit}:${relative}`
        : commit;
    fs.mkdirSync(destination, { recursive: true });
    extractTar(runGit(repo, ["archive", treeRef]), destination);
    return destination;
  }

  checkout(
    url: string,
    commit: string,
    destination: string,
    history = false,
  ): string {
    const repo = this.repository(url, commit, history);
    const created = !fs.existsSync(destination);
    if (created) {
      fs.mkdirSync(path.dirname(destination), { recursive: true });
      runGit(null, ["clone", "--no-local", "--no-checkout", repo, destination]);
      runGit(destination, ["remote", "set-url", "origin", url]);
    } else {
      const origin = originOf(destination);
      if (cloneUrl(origin) !== cloneUrl(url)) {
        throw new BuildError({
          message: withStep(`Checkout has a different origin: ${destination}`),
        });
      }
      if (runGitText(destination, ["status", "--porcelain"]).length > 0) {
        throw new BuildError({
          message: withStep(`Checkout has local changes: ${destination}`),
        });
      }
    }
    if (!SourceCache.isAvailable(destination, commit, history)) {
      const options = history ? ["--refetch"] : [];
      if (
        history &&
        runGitText(destination, ["rev-parse", "--is-shallow-repository"]) ===
          "true"
      ) {
        options.push("--unshallow");
      }
      runGit(destination, ["fetch", ...options, repo, commit]);
    }
    runGit(destination, ["checkout", "--quiet", "--detach", commit]);
    return destination;
  }
}

// ---------------------------------------------------------------------------
// Unified RecipeBuilder (collapses package, course, public_emil, standalone)
// ---------------------------------------------------------------------------

function exportCodexSkillRoot(
  stage: string,
  selected: ReadonlyArray<string>,
): {
  readonly exported: ReadonlyArray<string>;
  readonly omitted: ReadonlySet<string>;
} {
  const base = path.resolve(stage);
  const skillsRoot = path.join(base, "skills");
  const chosen = selected.map((rel) => path.resolve(base, rel));
  if (!chosen.every((p) => isRelativeTo(p, skillsRoot))) {
    return { exported: selected, omitted: new Set() };
  }
  const omitted = new Set<string>();
  const skillMds: Array<string> = [];
  const findSkillMds = (dir: string) => {
    if (!fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) {
      return;
    }
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        findSkillMds(full);
      } else if (entry.isFile() && entry.name === "SKILL.md") {
        skillMds.push(full);
      }
    }
  };
  findSkillMds(skillsRoot);
  for (const skillFile of skillMds) {
    if (!fs.existsSync(skillFile)) {
      continue;
    }
    const parent = path.dirname(skillFile);
    if (!chosen.some((p) => isRelativeTo(parent, p))) {
      for (const rel of Object.keys(packageFiles(parent))) {
        omitted.add(
          toPosixPath(
            path.relative(base, path.join(parent, ...rel.split("/"))),
          ),
        );
      }
      removeTreeForce(parent);
    }
  }
  return { exported: ["./skills/"], omitted };
}

function getMetadataString(
  metadata: Readonly<Record<string, unknown>>,
  key: string,
): string {
  const value = metadata[key];
  if (typeof value !== "string") {
    throw new BuildError({
      message: `Missing string build metadata field: ${key}`,
    });
  }
  return value;
}

export interface RecipeBuildResult {
  readonly release: string;
  readonly receipt: Record<string, unknown>;
}

/**
 * Single schema-driven recipe builder replacing `package.py`,
 * `course_package.py`, `public_emil_package.py`, and `standalone_package.py`.
 */
export function buildRecipe(options: {
  readonly name: string;
  readonly source: BuildSource;
  readonly checkoutOrSnapshot: string;
  readonly outputRoot: string;
}): RecipeBuildResult {
  const { name, source, checkoutOrSnapshot, outputRoot } = options;
  const releaseRoot = path.join(outputRoot, name);
  fs.mkdirSync(releaseRoot, { recursive: true });

  return Recipe.$match(source.recipe, {
    GenericRecipe: (recipe) => {
      requireCleanRepo(checkoutOrSnapshot);
      const commit = runGitText(checkoutOrSnapshot, [
        "rev-parse",
        recipe.commit,
      ]);
      const subdirectory = recipe.subdirectory ?? "";
      const tree =
        subdirectory.length > 0 ? `${commit}:${subdirectory}` : commit;

      return withStagingDir(releaseRoot, ".build-", (tmp) => {
        const stage = path.join(tmp, "package");
        fs.mkdirSync(stage, { recursive: true });
        extractTar(runGit(checkoutOrSnapshot, ["archive", tree]), stage);
        const original = packageFiles(stage);
        const upstream = readJsonRecord(
          path.join(stage, ...recipe.manifest.split("/")),
        );
        const rawVer =
          typeof upstream["version"] === "string"
            ? upstream["version"]
            : "0.1.0";
        const version =
          `${rawVer}+upstream.${commit.slice(0, 12)}` +
          (source.packaging > 0 ? `.codex${String(source.packaging)}` : "");
        const skills = recipe.select.length > 0 ? recipe.select : ["./skills/"];
        for (const skill of skills) {
          const dir = path.resolve(stage, skill);
          if (!fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) {
            throw new BuildError({
              message: `Missing selected skill directory: ${skill}`,
            });
          }
        }
        const { exported, omitted } = exportCodexSkillRoot(stage, skills);
        const skillsDir = path.join(stage, "skills");
        if (fs.existsSync(skillsDir)) {
          const walkSkills = (dir: string) => {
            for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
              const full = path.join(dir, entry.name);
              if (entry.isDirectory()) {
                walkSkills(full);
              } else if (entry.isFile() && entry.name === "SKILL.md") {
                const text = readUtf8(full);
                const parts = text.split("---", 3);
                const frontmatter = parts[1] ?? "";
                if (
                  /^disable-model-invocation:\s*true\s*$/mu.test(frontmatter)
                ) {
                  const sidecar = path.join(
                    path.dirname(full),
                    "agents",
                    "openai.yaml",
                  );
                  if (!fs.existsSync(sidecar)) {
                    writeUtf8(
                      sidecar,
                      "policy:\n  allow_implicit_invocation: false\n",
                    );
                  }
                }
              }
            }
          };
          walkSkills(skillsDir);
        }

        const manifest: Record<string, unknown> = {};
        for (const key of [
          "description",
          "author",
          "homepage",
          "license",
          "keywords",
        ]) {
          if (key in upstream) {
            manifest[key] = upstream[key];
          }
        }
        const authorObj = isPlainRecord(upstream["author"])
          ? upstream["author"]
          : {};
        const developerName =
          typeof authorObj["name"] === "string" ? authorObj["name"] : name;
        manifest["name"] = name;
        manifest["version"] = version;
        manifest["skills"] = exported;
        manifest["interface"] = {
          displayName: source.displayName,
          shortDescription: "Original upstream skills",
          developerName,
          category: "Developer Tools",
          websiteURL: getMetadataString(source.metadata, "url"),
        };

        const metadataDir = path.join(stage, ".codex-plugin");
        fs.mkdirSync(metadataDir, { recursive: true });
        const preserved: Record<string, string> = {};
        if ("plugin.json" in original) {
          const savedManifest = path.join(
            metadataDir,
            "upstream-manifests",
            "plugin.json",
          );
          if (fs.existsSync(savedManifest)) {
            throw new BuildError({
              message: "Upstream uses the manifest preservation path",
            });
          }
          fs.mkdirSync(path.dirname(savedManifest), { recursive: true });
          renameWithRetry(path.join(stage, "plugin.json"), savedManifest);
          preserved["plugin.json"] = toPosixPath(
            path.relative(stage, savedManifest),
          );
          writeJsonPretty(path.join(stage, "plugin.json"), manifest);
        }
        writeJsonPretty(path.join(metadataDir, "plugin.json"), manifest);
        const actual = packageFiles(stage);
        for (const [rel, digest] of Object.entries(original)) {
          if (omitted.has(rel)) {
            continue;
          }
          const checkPath = preserved[rel] ?? rel;
          if (actual[checkPath] !== digest) {
            throw new BuildError({
              message: `Upstream file changed: ${rel}`,
            });
          }
        }
        const packagingOnly = Object.keys(actual)
          .filter((k) => !(k in original))
          .sort();
        const receipt: Record<string, unknown> = {
          repository: getMetadataString(source.metadata, "url"),
          commit,
          subdirectory,
          version,
          selectedSkillRoots: [...skills],
          upstreamFileHashes: original,
          packagingOnlyFiles: packagingOnly,
        };
        if (omitted.size > 0) {
          receipt["omittedUpstreamFiles"] = [...omitted].sort();
        }
        if (Object.keys(preserved).length > 0) {
          receipt["preservedUpstreamFiles"] = preserved;
          receipt["adaptedManifestFiles"] = ["plugin.json"];
        }
        writeJsonPretty(path.join(metadataDir, "upstream.json"), receipt);
        const release = path.join(releaseRoot, version);
        commitImmutableRelease(stage, release);
        return { release, receipt };
      });
    },

    CourseRecipe: (recipe) => {
      requireCleanRepo(checkoutOrSnapshot);
      const extras = isPlainRecord(source.metadata["skillMetadata"])
        ? source.metadata["skillMetadata"]
        : {};
      const installedNames = recipeSkills(recipe);
      const selected = recipe.select.map((sourcePath, idx) => {
        const installedName =
          installedNames[idx] ?? posixPath.basename(sourcePath);
        const extra = isPlainRecord(extras[installedName])
          ? extras[installedName]
          : {};
        const entry: Record<string, unknown> = {
          sourcePath,
          sourceName: posixPath.basename(sourcePath),
          installedName,
          ...extra,
        };
        return entry;
      });
      const commit = runGitText(checkoutOrSnapshot, [
        "rev-parse",
        recipe.commit,
      ]);
      const version = `0.1.0+upstream.${commit.slice(0, 12)}.codex${String(source.packaging)}`;

      return withStagingDir(releaseRoot, ".build-", (tmp) => {
        const upstream = path.join(tmp, "source");
        const stage = path.join(tmp, "package");
        fs.mkdirSync(upstream, { recursive: true });
        fs.mkdirSync(stage, { recursive: true });
        extractTar(
          runGit(checkoutOrSnapshot, ["archive", commit, ...recipe.select]),
          upstream,
        );
        const sourceHashes: Record<string, Record<string, string>> = {};
        const changes: Record<string, Array<string>> = {};
        const rawReplacements = Array.isArray(
          source.metadata["markdownReplacements"],
        )
          ? source.metadata["markdownReplacements"]
          : [];
        const replacements: Array<readonly [string, string]> = [];
        for (const pair of rawReplacements) {
          if (
            Array.isArray(pair) &&
            pair.length === 2 &&
            typeof pair[0] === "string" &&
            typeof pair[1] === "string"
          ) {
            replacements.push([pair[0], pair[1]]);
          }
        }
        const displayPrefix =
          typeof source.metadata["skillDisplayNamePrefix"] === "string"
            ? source.metadata["skillDisplayNamePrefix"]
            : "";
        const provenanceFile =
          typeof source.metadata["provenanceFile"] === "string"
            ? source.metadata["provenanceFile"]
            : ".course-source.json";

        for (const selection of selected) {
          const sourcePath = String(selection["sourcePath"]);
          const sourceName = String(selection["sourceName"]);
          const installedName = String(selection["installedName"]);
          const original = path.join(upstream, ...sourcePath.split("/"));
          const target = path.join(stage, "skills", installedName);
          if (!fs.existsSync(path.join(original, "SKILL.md"))) {
            throw new BuildError({
              message: `Missing selected upstream skill: ${sourcePath}`,
            });
          }
          const originalFiles = packageFiles(original);
          sourceHashes[installedName] = originalFiles;
          for (const rel of Object.keys(originalFiles).sort()) {
            const srcFile = path.join(original, ...rel.split("/"));
            const dstFile = path.join(target, ...rel.split("/"));
            fs.mkdirSync(path.dirname(dstFile), { recursive: true });
            let data: Uint8Array = fs.readFileSync(srcFile);
            if (replacements.length > 0 && srcFile.endsWith(".md")) {
              let text = new TextDecoder("utf-8").decode(data);
              for (const [oldStr, newStr] of replacements) {
                text = text.replaceAll(oldStr, newStr);
              }
              data = new TextEncoder().encode(text);
            }
            fs.writeFileSync(dstFile, data);
          }

          const skillFile = path.join(target, "SKILL.md");
          const rawSkill = readUtf8(skillFile);
          const firstFence = rawSkill.indexOf("---");
          const secondFence = rawSkill.indexOf("---", firstFence + 3);
          const headerText = rawSkill.slice(firstFence + 3, secondFence);
          const body = rawSkill.slice(secondFence + 3);
          const parsedMeta = Bun.YAML.parse(headerText);
          const meta: Record<string, unknown> = isPlainRecord(parsedMeta)
            ? { ...parsedMeta }
            : {};
          meta["name"] = installedName;
          const explicit = meta["disable-model-invocation"] === true;
          delete meta["disable-model-invocation"];
          if (
            recipe.trimDescriptions.includes(installedName) &&
            typeof meta["description"] === "string"
          ) {
            meta["description"] =
              meta["description"].split(" Triggers on:", 1)[0] ??
              meta["description"];
          }
          if (
            typeof meta["description"] === "string" &&
            meta["description"].length > DESCRIPTION_LIMIT
          ) {
            throw new BuildError({
              message: `Description needs a reviewed Codex adaptation: ${skillFile}`,
            });
          }
          writeUtf8(
            skillFile,
            `---\n${dumpSimpleYaml(meta, { width: 1000 })}---${body}`,
          );

          const sidecarPath = path.join(target, "agents", "openai.yaml");
          const parsedSidecar = fs.existsSync(sidecarPath)
            ? Bun.YAML.parse(readUtf8(sidecarPath))
            : {};
          const agentObj: Record<string, unknown> = isPlainRecord(parsedSidecar)
            ? { ...parsedSidecar }
            : {};
          const ifaceObj: Record<string, unknown> = isPlainRecord(
            agentObj["interface"],
          )
            ? { ...agentObj["interface"] }
            : {};
          if (displayPrefix.length > 0) {
            const baseDisplay =
              typeof ifaceObj["display_name"] === "string"
                ? ifaceObj["display_name"]
                : sourceName;
            ifaceObj["display_name"] = `${displayPrefix}${baseDisplay}`;
          }
          ifaceObj["default_prompt"] = `Use $${installedName} for this task.`;
          agentObj["interface"] = ifaceObj;
          if (selection["allowImplicitInvocation"] === true) {
            const pol: Record<string, unknown> = isPlainRecord(
              agentObj["policy"],
            )
              ? { ...agentObj["policy"] }
              : {};
            pol["allow_implicit_invocation"] = true;
            agentObj["policy"] = pol;
          } else if (explicit) {
            const pol: Record<string, unknown> = isPlainRecord(
              agentObj["policy"],
            )
              ? { ...agentObj["policy"] }
              : {};
            pol["allow_implicit_invocation"] = false;
            agentObj["policy"] = pol;
          }
          writeUtf8(sidecarPath, dumpSimpleYaml(agentObj, { width: 100_000 }));

          const adapted = packageFiles(target);
          changes[installedName] = Object.keys(adapted).filter(
            (rel) => adapted[rel] !== originalFiles[rel],
          );
          const provenance: Record<string, unknown> = {
            repo: getMetadataString(source.metadata, "repository"),
            commit,
            collection: source.metadata["collection"],
            sourcePath,
            sourceName,
            installedName,
            normalizations: selection["normalizations"],
            sourceFiles: originalFiles,
          };
          writeJsonPretty(path.join(target, provenanceFile), provenance);
        }

        const rootFiles = runGitText(checkoutOrSnapshot, [
          "ls-tree",
          "--name-only",
          commit,
        ]).split(/\r?\n/u);
        for (const filename of rootFiles) {
          if (/^(?:LICENSE|LICENCE|COPYING)(?:\..+)?$/iu.test(filename)) {
            fs.writeFileSync(
              path.join(stage, filename),
              runGit(checkoutOrSnapshot, ["show", `${commit}:${filename}`]),
            );
          }
        }

        const iface = {
          displayName: source.displayName,
          shortDescription: getMetadataString(source.metadata, "description"),
          developerName: getMetadataString(source.metadata, "repository"),
          category: "Developer Tools",
          websiteURL: getMetadataString(source.metadata, "url"),
        };
        const portableManifest = {
          $schema: "https://agent-plugins.org/schemas/1.0.0/plugin.schema.json",
          name,
          version,
          description: getMetadataString(source.metadata, "description"),
          repository: getMetadataString(source.metadata, "url"),
          extensions: { "com.openai": { interface: iface } },
        };
        writeJsonPretty(path.join(stage, "plugin.json"), portableManifest);
        const metadataDir = path.join(stage, ".codex-plugin");
        fs.mkdirSync(metadataDir, { recursive: true });
        writeJsonPretty(path.join(metadataDir, "plugin.json"), {
          name,
          version,
          description: portableManifest.description,
          repository: portableManifest.repository,
          skills: "./skills/",
          interface: iface,
        });
        const receipt: Record<string, unknown> = {
          repository: getMetadataString(source.metadata, "url"),
          branch: source.metadata["branch"],
          commit,
          version,
          selectedSkills: selected,
          upstreamFileHashes: sourceHashes,
          compatibilityChangedFiles: changes,
          packagedFileHashes: packageFiles(stage),
        };
        writeJsonPretty(path.join(metadataDir, "upstream.json"), receipt);
        const release = path.join(releaseRoot, version);
        commitImmutableRelease(stage, release);
        return { release, receipt };
      });
    },

    PublicEmilRecipe: (recipe) => {
      requireCleanRepo(checkoutOrSnapshot);
      const installedNames = recipeSkills(recipe);
      const selected = recipe.select.map((sourcePath, idx) => {
        const skill = installedNames[idx] ?? posixPath.basename(sourcePath);
        return { sourcePath, sourceName: skill, installedName: skill };
      });
      const commit = runGitText(checkoutOrSnapshot, [
        "rev-parse",
        recipe.commit,
      ]);
      const version = `0.1.0+upstream.${commit.slice(0, 12)}.codex${String(source.packaging)}`;

      return withStagingDir(releaseRoot, ".build-", (tmp) => {
        const upstream = path.join(tmp, "source");
        const stage = path.join(tmp, "package");
        fs.mkdirSync(upstream, { recursive: true });
        fs.mkdirSync(stage, { recursive: true });
        extractTar(
          runGit(checkoutOrSnapshot, [
            "archive",
            commit,
            "LICENSE",
            ...recipe.select,
          ]),
          upstream,
        );
        const licenseBytes = fs.readFileSync(path.join(upstream, "LICENSE"));
        fs.writeFileSync(path.join(stage, "LICENSE"), licenseBytes);
        const upstreamHashes: Record<string, Record<string, string>> = {};
        const compatibilityChanges: Record<string, Array<string>> = {};

        for (const selection of selected) {
          const original = path.join(
            upstream,
            ...selection.sourcePath.split("/"),
          );
          const target = path.join(stage, "skills", selection.installedName);
          if (!fs.existsSync(path.join(original, "SKILL.md"))) {
            throw new BuildError({
              message: `Missing selected upstream skill: ${original}`,
            });
          }
          const sourceFiles = packageFiles(original);
          upstreamHashes[selection.installedName] = sourceFiles;
          for (const rel of Object.keys(sourceFiles)) {
            const dst = path.join(target, ...rel.split("/"));
            fs.mkdirSync(path.dirname(dst), { recursive: true });
            fs.copyFileSync(path.join(original, ...rel.split("/")), dst);
          }
          const header =
            readUtf8(path.join(target, "SKILL.md")).split("---", 3)[1] ?? "";
          const escaped = selection.installedName.replace(
            /[.*+?^${}()|[\]\\]/gu,
            "\\$&",
          );
          if (!new RegExp(`^name:\\s*${escaped}\\s*$`, "mu").test(header)) {
            throw new BuildError({
              message: `Upstream skill identity changed: ${selection.installedName}`,
            });
          }
          fs.writeFileSync(path.join(target, "LICENSE.txt"), licenseBytes);
          const packaged = packageFiles(target);
          compatibilityChanges[selection.installedName] = Object.entries(
            packaged,
          )
            .filter(([rel, digest]) => sourceFiles[rel] !== digest)
            .map(([rel]) => rel);
        }

        const iface = {
          displayName: source.displayName,
          shortDescription: getMetadataString(source.metadata, "description"),
          developerName: "Emil Kowalski (upstream); personal Codex packaging",
          category: "Developer Tools",
          websiteURL: getMetadataString(source.metadata, "url"),
        };
        const portableManifest = {
          $schema: "https://agent-plugins.org/schemas/1.0.0/plugin.schema.json",
          name,
          version,
          description: getMetadataString(source.metadata, "description"),
          repository: getMetadataString(source.metadata, "url"),
          license: "MIT",
          extensions: { "com.openai": { interface: iface } },
        };
        writeJsonPretty(path.join(stage, "plugin.json"), portableManifest);
        const metadataDir = path.join(stage, ".codex-plugin");
        fs.mkdirSync(metadataDir, { recursive: true });
        writeJsonPretty(path.join(metadataDir, "plugin.json"), {
          name,
          version,
          description: portableManifest.description,
          repository: portableManifest.repository,
          license: "MIT",
          skills: "./skills/",
          interface: iface,
        });
        const receipt: Record<string, unknown> = {
          repository: getMetadataString(source.metadata, "url"),
          branch: source.metadata["branch"],
          commit,
          version,
          selectedSkills: selected,
          upstreamFileHashes: upstreamHashes,
          compatibilityChangedFiles: compatibilityChanges,
          packagedFileHashes: packageFiles(stage),
        };
        writeJsonPretty(path.join(metadataDir, "upstream.json"), receipt);
        const release = path.join(releaseRoot, version);
        commitImmutableRelease(stage, release);
        return { release, receipt };
      });
    },

    SnapshotRecipe: (recipe) => {
      const record = readJsonRecord(
        path.join(checkoutOrSnapshot, "source.json"),
      );
      const expectedHashes = readStringRecord(record["fileHashes"]);
      const skillsDir = path.join(checkoutOrSnapshot, "skills");
      const actualHashes = snapshotContentHashes(skillsDir);
      if (!recordsEqual(actualHashes, expectedHashes)) {
        throw new BuildError({
          message: `Source snapshot differs from its receipt: ${name}`,
        });
      }
      const selected = Object.keys(recipe.origins).sort();
      const foundSkills = fs
        .readdirSync(skillsDir, { withFileTypes: true })
        .filter(
          (entry) =>
            entry.isDirectory() &&
            fs.existsSync(path.join(skillsDir, entry.name, "SKILL.md")),
        )
        .map((entry) => entry.name)
        .sort();
      if (jsonText(foundSkills) !== jsonText(selected)) {
        throw new BuildError({ message: `Selected skills changed: ${name}` });
      }
      const snapshotSha =
        typeof record["snapshotSha256"] === "string"
          ? record["snapshotSha256"]
          : "";
      const version = `0.1.0+snapshot.${snapshotSha.slice(0, 12)}.personal${String(source.packaging)}`;

      return withStagingDir(releaseRoot, ".build-", (tmp) => {
        const stage = path.join(tmp, "package");
        fs.cpSync(skillsDir, path.join(stage, "skills"), { recursive: true });
        const metadataDir = path.join(stage, ".codex-plugin");
        fs.mkdirSync(metadataDir, { recursive: true });
        const repositorySlug =
          typeof source.metadata["repository"] === "string" &&
          source.metadata["repository"].length > 0
            ? source.metadata["repository"]
            : null;
        const iface: Record<string, unknown> = {
          displayName: source.displayName,
          shortDescription: getMetadataString(source.metadata, "description"),
          developerName: repositorySlug ?? "Personal workflows",
          category: "Developer Tools",
        };
        const manifest: Record<string, unknown> = {
          name,
          version,
          description: getMetadataString(source.metadata, "description"),
          author: { name: "Personal packaging" },
          skills: "./skills/",
          interface: iface,
        };
        if (repositorySlug !== null) {
          const repoUrl = `https://github.com/${repositorySlug}`;
          manifest["repository"] = repoUrl;
          iface["websiteURL"] = repoUrl;
        }
        writeJsonPretty(path.join(metadataDir, "plugin.json"), manifest);
        const relSnap = isRelativeTo(checkoutOrSnapshot, outputRoot)
          ? toPosixPath(path.relative(outputRoot, checkoutOrSnapshot))
          : checkoutOrSnapshot;
        const receipt: Record<string, unknown> = {
          repository:
            typeof manifest["repository"] === "string"
              ? manifest["repository"]
              : "Personal local files",
          commit: record["commit"] ?? null,
          sourceKind: getMetadataString(source.metadata, "sourceKind"),
          version,
          selectedSkills: selected,
          selectedSources: record["selectedSources"] ?? {},
          sourceSnapshot: relSnap,
          snapshotSha256: snapshotSha,
          sourceFileHashes: expectedHashes,
          portabilityChanges: record["portabilityChanges"] ?? [],
          packagedFileHashes: packageFiles(stage),
        };
        writeJsonPretty(path.join(metadataDir, "upstream.json"), receipt);
        const release = path.join(releaseRoot, version);
        commitImmutableRelease(stage, release);
        return { release, receipt };
      });
    },
  });
}

// ---------------------------------------------------------------------------
// Composed export (`composed_package.py`) & Codex policy export (`codex_exports.py`)
// ---------------------------------------------------------------------------

export function composePackage(options: {
  readonly pkg: Package;
  readonly built: BuiltTree;
  readonly privateRoot: string | null;
  readonly outputRoot: string;
  readonly roots: DeviceRoots;
}): BuiltTree {
  const { pkg, built, privateRoot, outputRoot, roots } = options;
  if (pkg.source === null || !EntrySource.$is("RepoSource")(pkg.source)) {
    return built;
  }
  const importEntries = Object.entries(pkg.source.imports).sort((a, b) =>
    compareCodeUnits(a[0], b[0]),
  );
  if (importEntries.length === 0) {
    return built;
  }
  if (privateRoot === null) {
    throw new BuildError({
      message: `${pkg.name}: skill imports require the private snapshot store`,
    });
  }

  const resolvedImports: Array<{
    readonly name: string;
    readonly sourceDir: string;
    readonly receipt: Record<string, unknown>;
  }> = [];

  for (const [skillName, pinned] of importEntries) {
    const digest = pinned.startsWith("sha256:") ? pinned.slice(7) : pinned;
    const snapshot = resolveChildPath(privateRoot, `snapshots/${digest}`);
    const record = readJsonRecord(path.join(snapshot, "source.json"));
    const skillsDir = path.join(snapshot, "skills");
    const checkMembers = (dir: string) => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        const st = fs.lstatSync(full);
        if (st.isSymbolicLink() || (!st.isFile() && !st.isDirectory())) {
          throw new BuildError({
            message: `${pkg.name}: unsupported snapshot member: ${full}`,
          });
        }
        if (st.isDirectory()) {
          checkMembers(full);
        }
      }
    };
    checkMembers(skillsDir);
    const hashes = snapshotContentHashes(skillsDir);
    const original: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(record)) {
      if (k !== "snapshotSha256" && k !== "fileHashes") {
        original[k] = v;
      }
    }
    const recordHashes = readStringRecord(record["fileHashes"]);
    if (
      !matchesSnapshotDigest({ files: hashes, source: original }, digest) ||
      record["snapshotSha256"] !== digest ||
      !recordsEqual(hashes, recordHashes)
    ) {
      throw new BuildError({
        message: `${pkg.name}: imported snapshot differs from its pin: ${skillName}`,
      });
    }
    const sourceDir = resolveChildPath(skillsDir, skillName);
    if (!fs.existsSync(path.join(sourceDir, "SKILL.md"))) {
      throw new BuildError({
        message: `${pkg.name}: imported skill is missing: ${skillName}`,
      });
    }
    resolvedImports.push({
      name: skillName,
      sourceDir,
      receipt: {
        snapshot: pinned,
        origin: original,
        files: snapshotContentHashes(sourceDir),
      },
    });
  }
  return addSkills({ pkg, built, outputRoot, roots, skills: resolvedImports });
}

/** Adds whole skill folders to a built package, as a new version of it. */
function addSkills(options: {
  readonly pkg: Package;
  readonly built: BuiltTree;
  readonly outputRoot: string;
  readonly roots: DeviceRoots;
  readonly skills: ReadonlyArray<{
    readonly name: string;
    readonly sourceDir: string;
    /** Where the skill comes from, for the receipt in the built package. */
    readonly receipt: Record<string, unknown>;
  }>;
}): BuiltTree {
  const { pkg, built, outputRoot, roots, skills } = options;
  for (const { name } of skills) {
    if (fs.existsSync(path.join(built.root, "skills", name))) {
      throw new BuildError({
        message: `${pkg.name}: imported skill would replace existing content: ${name}`,
      });
    }
  }

  const parent = path.join(outputRoot, "composed", pkg.name);
  fs.mkdirSync(parent, { recursive: true });
  return withStagingDir(parent, ".compose-", (tmp) => {
    const staged = path.join(tmp, "tree");
    fs.cpSync(built.root, staged, { recursive: true });
    const importsReceipt: Record<string, unknown> = {};
    for (const item of skills) {
      fs.cpSync(item.sourceDir, path.join(staged, "skills", item.name), {
        recursive: true,
      });
      importsReceipt[item.name] = item.receipt;
    }
    const receiptPath = path.join(staged, ".dotfiles-composition.json");
    if (fs.existsSync(receiptPath)) {
      throw new BuildError({
        message: `${pkg.name}: source already contains a composition receipt`,
      });
    }
    writeJsonPretty(receiptPath, {
      schema: 1,
      base_version: built.version,
      base_digest: built.digest,
      imports: importsReceipt,
    });
    const rawDigest = treeDigestSync(roots, staged).slice(7);
    const sep = built.version.includes("+") ? "." : "+";
    const version = `${built.version}${sep}composed.${rawDigest.slice(0, 16)}`;

    for (const rel of [
      "plugin.json",
      ".codex-plugin/plugin.json",
      ".claude-plugin/plugin.json",
      ".cursor-plugin/plugin.json",
    ]) {
      const manifestPath = path.join(staged, ...rel.split("/"));
      if (!fs.existsSync(manifestPath)) {
        continue;
      }
      const data = readJsonRecord(manifestPath);
      data["version"] = version;
      const named = data["skills"];
      const selected = typeof named === "string" ? [named] : named;
      // An empty list means the default folder, which holds the new skills too.
      if (
        Array.isArray(selected) &&
        selected.length > 0 &&
        selected.every((s): s is string => typeof s === "string") &&
        !selected.some((s) => {
          const trimmed = s.replace(/\/+$/u, "");
          return trimmed === "skills" || trimmed === "./skills";
        })
      ) {
        data["skills"] = [
          ...selected,
          ...skills.map((item) => `./skills/${item.name}`),
        ];
      }
      writeJsonPretty(manifestPath, data, { ensureAscii: false });
    }

    const expected = treeDigestSync(roots, staged);
    const destination = path.join(parent, version);
    if (fs.existsSync(destination)) {
      if (treeDigestSync(roots, destination) !== expected) {
        throw new BuildError({
          message: withStep(
            `${pkg.name}: immutable composed export was edited: ${destination}`,
            STEPS.moveAside(destination),
          ),
        });
      }
    } else {
      renameWithRetry(staged, destination);
    }
    return {
      name: pkg.name,
      root: destination,
      version,
      digest: expected,
      pristine: null,
    } satisfies BuiltTree;
  });
}

export function exportCodexPolicy(options: {
  readonly pkg: Package;
  readonly built: BuiltTree;
  readonly outputRoot: string;
  readonly roots: DeviceRoots;
}): BuiltTree {
  const { pkg, built, outputRoot, roots } = options;
  const resolvedRoot = path.resolve(built.root);
  const paths = discoverOverlaySkillPaths(resolvedRoot);
  const explicit = new Set<string>();
  const implicit = new Set<string>();
  for (const [skillName, mode] of Object.entries(pkg.modes)) {
    if (mode === "explicit") {
      explicit.add(skillName);
    } else if (mode === "on") {
      implicit.add(skillName);
    }
  }
  if (pkg.claude !== null) {
    for (const [skillName, mode] of Object.entries(pkg.claude.modes)) {
      if (mode === "explicit") {
        explicit.add(skillName);
      }
    }
  }

  const allNames = [...new Set([...explicit, ...implicit])].sort();
  const missing = allNames.filter((name) => !(name in paths));
  if (missing.length > 0) {
    throw new BuildError({
      message: `${pkg.name}: missing invocation-policy skills: ${missing.join(", ")}`,
    });
  }

  const changes: Array<{
    readonly targetPath: string;
    readonly after: string;
    readonly skillName: string;
  }> = [];

  for (const skillName of allNames) {
    const skillPath = paths[skillName];
    if (skillPath === undefined) {
      continue;
    }
    const sidecarPath = path.join(
      path.dirname(skillPath),
      "agents",
      "openai.yaml",
    );
    const beforePolicy = readOptionalUtf8(sidecarPath);
    const afterPolicy = transformPolicyText(
      beforePolicy,
      implicit.has(skillName),
    );
    if (afterPolicy !== null && afterPolicy !== beforePolicy) {
      changes.push({ targetPath: sidecarPath, after: afterPolicy, skillName });
    }
    if (implicit.has(skillName)) {
      const beforeSkill = readOptionalUtf8(skillPath);
      if (beforeSkill !== null) {
        const afterSkill = transformSkillText(
          beforeSkill,
          `${pkg.name}:${skillName}`,
        );
        if (afterSkill !== beforeSkill) {
          changes.push({ targetPath: skillPath, after: afterSkill, skillName });
        }
      }
    }
  }

  if (changes.length === 0) {
    return built;
  }

  const parent = path.join(outputRoot, "codex-exports", pkg.name);
  fs.mkdirSync(parent, { recursive: true });
  return withStagingDir(parent, ".policy-", (tmp) => {
    const staged = path.join(tmp, "tree");
    fs.cpSync(built.root, staged, { recursive: true });
    for (const change of changes) {
      const rel = path.relative(resolvedRoot, path.resolve(change.targetPath));
      const dst = path.join(staged, rel);
      writeUtf8(dst, change.after);
    }
    const receipt: Record<string, unknown> = {
      schema: 2,
      upstream_version: built.version,
      upstream_digest: built.digest,
      explicit: changes
        .filter((c) => pkg.modes[c.skillName] !== "on")
        .map((c) => c.skillName),
    };
    const implicitChanged = [
      ...new Set(
        changes
          .filter((c) => pkg.modes[c.skillName] === "on")
          .map((c) => c.skillName),
      ),
    ].sort();
    if (implicitChanged.length > 0) {
      receipt["implicit"] = implicitChanged;
    }
    const receiptPath = path.join(staged, ".dotfiles-policy.json");
    if (fs.existsSync(receiptPath)) {
      throw new BuildError({
        message: `${pkg.name}: source already contains a policy export receipt`,
      });
    }
    writeJsonPretty(receiptPath, receipt);
    const rawDigest = treeDigestSync(roots, staged).slice(7);
    const sep = built.version.includes("+") ? "." : "+";
    const version = `${built.version}${sep}explicit.${rawDigest.slice(0, 16)}`;

    for (const rel of [
      "plugin.json",
      ".codex-plugin/plugin.json",
      ".claude-plugin/plugin.json",
      ".cursor-plugin/plugin.json",
    ]) {
      const manifestPath = path.join(staged, ...rel.split("/"));
      if (!fs.existsSync(manifestPath)) {
        continue;
      }
      const data = readJsonRecord(manifestPath);
      data["version"] = version;
      writeJsonPretty(manifestPath, data, { ensureAscii: false });
    }

    const expected = treeDigestSync(roots, staged);
    const destination = path.join(parent, version);
    if (fs.existsSync(destination)) {
      if (treeDigestSync(roots, destination) !== expected) {
        throw new BuildError({
          message: withStep(
            `${pkg.name}: immutable policy export was edited: ${destination}`,
            STEPS.moveAside(destination),
          ),
        });
      }
    } else {
      renameWithRetry(staged, destination);
    }
    return {
      name: pkg.name,
      root: destination,
      version,
      digest: expected,
      pristine: built.root,
    } satisfies BuiltTree;
  });
}

// ---------------------------------------------------------------------------
// Claude collection (`claude_package.py`) & Claude aligned (`align_with_codex.py`)
// ---------------------------------------------------------------------------

function claudeContract(
  release: string,
): Record<string, Record<string, unknown>> {
  const result: Record<string, Record<string, unknown>> = {};
  const skillsDir = path.join(release, "skills");
  if (!fs.existsSync(skillsDir)) {
    return result;
  }
  const names = fs
    .readdirSync(skillsDir, { withFileTypes: true })
    .filter(
      (e) =>
        e.isDirectory() &&
        fs.existsSync(path.join(skillsDir, e.name, "SKILL.md")),
    )
    .map((e) => e.name)
    .sort();
  for (const name of names) {
    const { metadata } = parseSkillFrontmatter(
      readUtf8(path.join(skillsDir, name, "SKILL.md")),
    );
    const skillName =
      typeof metadata["name"] === "string" ? metadata["name"] : name;
    result[skillName] = {
      "disable-model-invocation": metadata["disable-model-invocation"] ?? false,
      "user-invocable": metadata["user-invocable"] ?? true,
      "allowed-tools": metadata["allowed-tools"] ?? null,
    };
  }
  return result;
}

export function buildClaudeCollection(options: {
  readonly collection: string;
  readonly codexRelease: string;
  readonly description: string;
  readonly packaging: number;
  readonly catalogRoot: string;
  readonly explicit?: ReadonlySet<string> | undefined;
}): string {
  const {
    collection,
    codexRelease,
    description,
    packaging,
    catalogRoot,
    explicit = new Set<string>(),
  } = options;
  const source = readJsonRecord(
    path.join(codexRelease, ".codex-plugin", "upstream.json"),
  );
  const skillsDir = path.join(codexRelease, "skills");
  const skills = fs
    .readdirSync(skillsDir, { withFileTypes: true })
    .filter(
      (e) =>
        e.isDirectory() &&
        fs.existsSync(path.join(skillsDir, e.name, "SKILL.md")),
    )
    .map((e) => e.name)
    .sort();
  const parent = path.join(catalogRoot, "plugins", collection);
  fs.mkdirSync(parent, { recursive: true });

  return withStagingDir(parent, ".build-", (tmp) => {
    const stage = path.join(tmp, "package");
    fs.mkdirSync(path.join(stage, "skills"), { recursive: true });
    const originalHashes: Record<string, Record<string, string>> = {};
    const changedHeaders: Array<string> = [];
    const changedPolicies: Array<string> = [];
    const chosen: Array<string> = [];

    for (const skillName of skills) {
      const original = path.join(codexRelease, "skills", skillName);
      originalHashes[skillName] = packageFiles(original);
      const target = path.join(stage, "skills", skillName);
      fs.cpSync(original, target, { recursive: true });
      const skillPath = path.join(target, "SKILL.md");
      const rawSkill = readUtf8(skillPath);
      const firstFence = rawSkill.indexOf("---");
      const secondFence = rawSkill.indexOf("---", firstFence + 3);
      const prefix = rawSkill.slice(0, firstFence);
      let header = rawSkill.slice(firstFence + 3, secondFence);
      const body = rawSkill.slice(secondFence + 3);
      const sidecar = path.join(target, "agents", "openai.yaml");
      const sidecarParsed = fs.existsSync(sidecar)
        ? Bun.YAML.parse(readUtf8(sidecar))
        : {};
      const sidecarPolicy =
        isPlainRecord(sidecarParsed) && isPlainRecord(sidecarParsed["policy"])
          ? sidecarParsed["policy"]
          : {};
      const upstreamExplicit =
        sidecarPolicy["allow_implicit_invocation"] === false;
      const frontParsed = Bun.YAML.parse(header);
      const front = isPlainRecord(frontParsed) ? frontParsed : {};

      if (
        (upstreamExplicit || explicit.has(skillName)) &&
        front["disable-model-invocation"] !== true
      ) {
        header = header.replace(/^disable-model-invocation:[^\n]*\n/gmu, "");
        header += "disable-model-invocation: true\n";
        writeUtf8(skillPath, `${prefix}---${header}---${body}`);
        changedHeaders.push(skillName);
        if (!upstreamExplicit) {
          chosen.push(skillName);
        }
      }

      if (explicit.has(skillName) && fs.existsSync(sidecar)) {
        const before = readUtf8(sidecar);
        const after = transformPolicyText(before, false);
        if (after !== null && after !== before) {
          writeUtf8(sidecar, after);
          changedPolicies.push(skillName);
          if (!chosen.includes(skillName)) {
            chosen.push(skillName);
          }
        }
      }

      const verifyText = readUtf8(skillPath);
      const v1 = verifyText.indexOf("---");
      const v2 = verifyText.indexOf("---", v1 + 3);
      if (verifyText.slice(v2 + 3) !== body) {
        throw new BuildError({
          message: `Instruction body changed: ${skillName}`,
        });
      }
      const targetHashes = packageFiles(target);
      for (const [rel, digest] of Object.entries(
        originalHashes[skillName] ?? {},
      )) {
        if (
          rel === "agents/openai.yaml" &&
          changedPolicies.includes(skillName)
        ) {
          continue;
        }
        if (rel !== "SKILL.md" && targetHashes[rel] !== digest) {
          throw new BuildError({
            message: `Supporting content changed: ${skillName}/${rel}`,
          });
        }
      }
    }

    for (const entry of fs.readdirSync(codexRelease, { withFileTypes: true })) {
      if (entry.isFile() && entry.name.startsWith("LICENSE")) {
        fs.copyFileSync(
          path.join(codexRelease, entry.name),
          path.join(stage, entry.name),
        );
      }
    }

    const baseVer = String(source["version"]);
    let version = `${baseVer}.claude${String(packaging)}`;
    if (chosen.length > 0) {
      const sortedChosen = [...chosen].sort();
      version += `.explicit.${sha256String(sortedChosen.join("\n")).slice(0, 12)}`;
    }
    const metadataDir = path.join(stage, ".claude-plugin");
    fs.mkdirSync(metadataDir, { recursive: true });
    const repoUrl = String(source["repository"]);
    writeJsonPretty(path.join(metadataDir, "plugin.json"), {
      name: collection,
      version,
      description,
      author: { name: `Personal packaging; content from ${repoUrl}` },
      repository: repoUrl,
      skills: "./skills/",
    });
    const receipt: Record<string, unknown> = {
      collection,
      repository: repoUrl,
      commit: source["commit"],
      version,
      codexRelease,
      selectedSkills: skills,
      sourceFileHashes: originalHashes,
      explicitInvocationHeadersAdded: changedHeaders,
      instructionBodiesPreserved: true,
      supportingFilesPreserved: true,
      invocationContract: claudeContract(stage),
      packagedFileHashes: packageFiles(stage),
    };
    if (changedPolicies.length > 0) {
      receipt["explicitInvocationPoliciesSet"] = changedPolicies;
    }
    writeJsonPretty(path.join(metadataDir, "upstream.json"), receipt);
    const release = path.join(parent, version);
    commitImmutableRelease(stage, release);
    return release;
  });
}

/** All that follows a skill's front matter, also after a `---` in the body. */
export const instructionBody = (text: string): string =>
  text.split("---").slice(2).join("---");

function claudeHostNames(
  text: string,
  plugin: string,
  agentNames: ReadonlyArray<string>,
): string {
  let out = text.replaceAll("generalPurpose", "general-purpose");
  for (const agent of agentNames) {
    out = out.replaceAll(
      `subagent_type: "${agent}"`,
      `subagent_type: "${plugin}:${agent}"`,
    );
  }
  return out;
}

function discoverPackageAgents(root: string): Record<string, string> {
  const agentsDir = path.join(root, "agents");
  const out: Record<string, string> = {};
  if (!fs.existsSync(agentsDir) || !fs.statSync(agentsDir).isDirectory()) {
    return out;
  }
  const files = fs
    .readdirSync(agentsDir, { withFileTypes: true })
    .filter((e) => e.isFile() && e.name.endsWith(".md"))
    .map((e) => e.name)
    .sort();
  for (const fileName of files) {
    const full = path.join(agentsDir, fileName);
    const text = readUtf8(full);
    const parts = text.split("---", 3);
    const parsed = parts.length === 3 ? Bun.YAML.parse(parts[1] ?? "") : {};
    const front = isPlainRecord(parsed) ? parsed : {};
    const agentName =
      typeof front["name"] === "string" ? front["name"] : fileName.slice(0, -3);
    out[agentName] = full;
  }
  return out;
}

export interface AlignedBuildEntry {
  readonly name: string;
  readonly source: string;
  readonly version: string;
  readonly description: string;
}

export function buildClaudeAligned(options: {
  readonly name: string;
  readonly source: string;
  readonly disabled: ReadonlySet<string>;
  readonly catalogRoot: string;
  readonly keptSkills?: ReadonlySet<string> | undefined;
  readonly agents?: ReadonlySet<string> | null | undefined;
  readonly invocable?: ReadonlySet<string> | undefined;
  readonly version?: string | undefined;
  readonly roots?: DeviceRoots | undefined;
  readonly sourceLabel?: string | undefined;
  readonly developmentManifests?: ReadonlyArray<string> | undefined;
}): AlignedBuildEntry | null {
  const {
    name,
    source,
    disabled,
    catalogRoot,
    keptSkills = new Set<string>(),
    agents = null,
    invocable = new Set<string>(),
    roots,
    sourceLabel,
    developmentManifests = [],
  } = options;
  const resolvedSource = path.resolve(source);
  const relocations: Array<{
    readonly source: string;
    readonly destination: string;
    readonly sha256: string;
  }> = [];

  if (developmentManifests.length > 0) {
    const sorted = [...developmentManifests].sort();
    if (
      sorted.length !== 2 ||
      sorted[0] !== "package-lock.json" ||
      sorted[1] !== "package.json"
    ) {
      throw new BuildError({
        message:
          "Claude development manifests must name package.json and package-lock.json once each",
      });
    }
    for (const rel of sorted) {
      const orig = path.join(resolvedSource, rel);
      if (
        !fs.existsSync(orig) ||
        fs.lstatSync(orig).isSymbolicLink() ||
        !fs.lstatSync(orig).isFile()
      ) {
        throw new BuildError({
          message: `Development manifest is missing or linked: ${rel}`,
        });
      }
      const destRel = `provenance/development/${rel}`;
      for (const checkRel of [
        destRel,
        "provenance/development",
        "provenance",
      ]) {
        const checkPath = path.join(resolvedSource, ...checkRel.split("/"));
        if (fs.existsSync(checkPath)) {
          const st = fs.lstatSync(checkPath);
          if (
            st.isSymbolicLink() ||
            checkRel === destRel ||
            !st.isDirectory()
          ) {
            throw new BuildError({
              message: `Development manifest preservation path is occupied: ${destRel}`,
            });
          }
        }
      }
      relocations.push({
        source: rel,
        destination: destRel,
        sha256: sha256Hex(fs.readFileSync(orig)),
      });
    }
  }

  const data = readPluginManifest(resolvedSource);
  const rawSkillRoots = data["skills"] ?? ["./skills"];
  const skillRoots: ReadonlyArray<string> =
    typeof rawSkillRoots === "string"
      ? [rawSkillRoots]
      : Array.isArray(rawSkillRoots) &&
          rawSkillRoots.every((s): s is string => typeof s === "string")
        ? rawSkillRoots
        : ["./skills"];

  const selectedSet = new Set<string>();
  for (const rel of skillRoots) {
    const dir = path.resolve(resolvedSource, rel);
    if (!isRelativeTo(dir, resolvedSource)) {
      throw new BuildError({ message: `Skill escapes plugin: ${dir}` });
    }
    const candidates: Array<string> = [];
    const direct = path.join(dir, "SKILL.md");
    if (fs.existsSync(direct)) {
      candidates.push(direct);
    } else if (fs.existsSync(dir) && fs.statSync(dir).isDirectory()) {
      const walk = (cur: string) => {
        for (const entry of fs.readdirSync(cur, { withFileTypes: true })) {
          const full = path.join(cur, entry.name);
          if (entry.isDirectory()) {
            walk(full);
          } else if (entry.isFile() && entry.name === "SKILL.md") {
            candidates.push(full);
          }
        }
      };
      walk(dir);
    }
    for (const candidate of candidates) {
      const { metadata } = parseSkillFrontmatter(readUtf8(candidate));
      const skillName =
        typeof metadata["name"] === "string"
          ? metadata["name"]
          : path.basename(path.dirname(candidate));
      if (!disabled.has(`${name}:${skillName}`) || keptSkills.has(skillName)) {
        selectedSet.add(toPosixPath(path.relative(resolvedSource, candidate)));
      }
    }
  }

  const selected = [...selectedSet].sort(comparePartTuples);
  if (selected.length === 0) {
    return null;
  }

  const hasher = new Bun.CryptoHasher("sha256");
  hasher.update(jsonText(selected));
  hasher.update(ALIGNED_ADAPTATION);
  if (relocations.length > 0) {
    hasher.update(canonicalStringSync(relocations));
  }
  if (invocable.size > 0) {
    hasher.update(jsonText([...invocable].sort()));
  }
  if (agents !== null) {
    hasher.update(jsonText({ agents: [...agents].sort() }));
  }
  const sourceFiles: Array<readonly [string, string]> = [];
  const walkSource = (cur: string, parts: ReadonlyArray<string>) => {
    for (const entry of fs.readdirSync(cur, { withFileTypes: true })) {
      if (
        entry.name === ".git" ||
        entry.name === "node_modules" ||
        entry.name === "__pycache__"
      ) {
        continue;
      }
      const nextParts = [...parts, entry.name];
      const full = path.join(cur, entry.name);
      const st = fs.statSync(full);
      if (st.isDirectory()) {
        walkSource(full, nextParts);
      } else if (st.isFile()) {
        sourceFiles.push([nextParts.join("/"), full]);
      }
    }
  };
  walkSource(resolvedSource, []);
  sourceFiles.sort((a, b) => comparePartTuples(a[0], b[0]));
  for (const [rel, full] of sourceFiles) {
    hasher.update(rel);
    let content: Uint8Array = fs.readFileSync(full);
    if (
      roots !== undefined &&
      (rel.endsWith("upstream.json") || rel.endsWith("codex-alignment.json"))
    ) {
      content = roots.neutralFileBytes(rel, content);
    }
    hasher.update(content);
  }

  const baseVer = asStringOr(data["version"], "0.1.0").replace(/\+.*$/u, "");
  const version =
    options.version ??
    `${baseVer}+codex-aligned.${hasher.digest("hex").slice(0, 12)}`;
  const target = path.join(catalogRoot, "plugins", name, version);

  if (!fs.existsSync(target)) {
    fs.mkdirSync(path.dirname(target), { recursive: true });
    const skipCopy = new Set([
      ".git",
      ".out-of-scope",
      "node_modules",
      "__pycache__",
      ".codex-plugin",
      ".claude-plugin",
      ".cursor-plugin",
      ".codex-marketplace-install.json",
    ]);
    withStagingDir(path.dirname(target), ".build-", (tmp) => {
      const stage = path.join(tmp, "plugin");
      fs.cpSync(resolvedSource, stage, {
        recursive: true,
        filter: (src) => !skipCopy.has(path.basename(src)),
      });
      for (const reloc of relocations) {
        const dst = path.join(stage, ...reloc.destination.split("/"));
        fs.mkdirSync(path.dirname(dst), { recursive: true });
        renameWithRetry(path.join(stage, ...reloc.source.split("/")), dst);
      }

      const wanted = new Set(selected);
      const existingSkills: Array<string> = [];
      const findStagedSkills = (dir: string) => {
        if (!fs.existsSync(dir)) {
          return;
        }
        for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
          const full = path.join(dir, entry.name);
          if (entry.isDirectory()) {
            findStagedSkills(full);
          } else if (entry.isFile() && entry.name === "SKILL.md") {
            existingSkills.push(full);
          }
        }
      };
      findStagedSkills(stage);
      for (const skillFile of existingSkills) {
        if (!fs.existsSync(skillFile)) {
          continue;
        }
        const rel = toPosixPath(path.relative(stage, skillFile));
        if (!wanted.has(rel)) {
          removeTreeForce(path.dirname(skillFile));
        }
      }

      const adjusted: Array<Record<string, unknown>> = [];
      for (const rel of selected) {
        const stagePath = path.join(stage, ...rel.split("/"));
        const before = readUtf8(path.join(resolvedSource, ...rel.split("/")));
        const firstFence = before.indexOf("---");
        const secondFence = before.indexOf("---", firstFence + 3);
        const prefix = before.slice(0, firstFence);
        const header = before.slice(firstFence + 3, secondFence);
        const body = before.slice(secondFence + 3);
        const parsed = Bun.YAML.parse(header);
        const front: Record<string, unknown> = isPlainRecord(parsed)
          ? { ...parsed }
          : {};
        const sidecar = path.join(
          path.dirname(stagePath),
          "agents",
          "openai.yaml",
        );
        const sidecarParsed = fs.existsSync(sidecar)
          ? Bun.YAML.parse(readUtf8(sidecar))
          : {};
        const explicit =
          isPlainRecord(sidecarParsed) &&
          isPlainRecord(sidecarParsed["policy"]) &&
          sidecarParsed["policy"]["allow_implicit_invocation"] === false;
        const rawName = asStringOr(front["name"], "");
        const portableName = rawName
          .toLowerCase()
          .replace(/[^a-z0-9-]+/gu, "-")
          .replace(/^-+|-+$/gu, "");
        const changes: Record<string, unknown> = {};
        if (portableName !== rawName) {
          changes["name"] = portableName;
        }
        const dirSlug = posixPath.basename(posixPath.dirname(rel));
        if (invocable.has(dirSlug)) {
          if (front["disable-model-invocation"] === true) {
            changes["disable-model-invocation"] = false;
          }
        } else if (explicit && front["disable-model-invocation"] !== true) {
          changes["disable-model-invocation"] = true;
        }
        if (Object.keys(changes).length > 0) {
          Object.assign(front, changes);
          writeUtf8(
            stagePath,
            `${prefix}---\n${dumpSimpleYaml(front)}---${body}`,
          );
          adjusted.push({ path: rel, changes });
        }
        const check = readUtf8(stagePath);
        const c1 = check.indexOf("---");
        const c2 = check.indexOf("---", c1 + 3);
        if (check.slice(c2 + 3) !== body) {
          throw new BuildError({
            message: `Instruction body changed: ${rel}`,
          });
        }
      }

      if (agents !== null) {
        const stageAgents = discoverPackageAgents(stage);
        for (const [agentName, agentPath] of Object.entries(stageAgents)) {
          if (!agents.has(agentName)) {
            fs.rmSync(agentPath, { force: true });
          }
        }
      }

      const selectedAgents = discoverPackageAgents(stage);
      const selectedAgentNames = Object.keys(selectedAgents).sort();
      const docSet = new Set<string>(Object.values(selectedAgents));
      for (const rel of selected) {
        const skillDir = path.dirname(path.join(stage, ...rel.split("/")));
        const walkMd = (dir: string) => {
          for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
            const full = path.join(dir, entry.name);
            if (entry.isDirectory()) {
              walkMd(full);
            } else if (entry.isFile() && entry.name.endsWith(".md")) {
              docSet.add(full);
            }
          }
        };
        walkMd(skillDir);
      }

      const rewritten: Array<string> = [];
      for (const docPath of docSet) {
        const text = readUtf8(docPath);
        const adapted = claudeHostNames(text, name, selectedAgentNames);
        if (adapted !== text) {
          writeUtf8(docPath, adapted);
          rewritten.push(toPosixPath(path.relative(stage, docPath)));
        }
      }

      for (const rel of selected) {
        const origBody = instructionBody(
          readUtf8(path.join(resolvedSource, ...rel.split("/"))),
        );
        const curBody = instructionBody(
          readUtf8(path.join(stage, ...rel.split("/"))),
        );
        if (curBody !== claudeHostNames(origBody, name, selectedAgentNames)) {
          throw new BuildError({
            message: `Instruction body changed beyond host names: ${rel}`,
          });
        }
      }

      const nativeManifest: Record<string, unknown> = {};
      for (const key of [
        "description",
        "author",
        "homepage",
        "repository",
        "license",
      ]) {
        if (key in data) {
          nativeManifest[key] = data[key];
        }
      }
      nativeManifest["name"] = name;
      nativeManifest["version"] = version;
      nativeManifest["skills"] = selected.map(
        (rel) => `./${posixPath.dirname(rel)}`,
      );
      nativeManifest["agents"] = Object.values(selectedAgents).map(
        (p) => `./${toPosixPath(path.relative(stage, p))}`,
      );
      writeAlignedJson(
        path.join(stage, ".claude-plugin", "plugin.json"),
        nativeManifest,
      );

      const excludedSkillNames = [...disabled]
        .filter((k) => {
          if (!k.startsWith(`${name}:`)) {
            return false;
          }
          const skillPart = k.slice(name.length + 1);
          return !keptSkills.has(skillPart);
        })
        .sort();
      const receipt: Record<string, unknown> = {
        codexSource: sourceLabel ?? resolvedSource,
        codexVersion: data["version"] ?? null,
        selectedSkills: selected,
        excludedSkillNames,
        headerChanges: adjusted,
        instructionBodiesPreserved: rewritten.length === 0,
        hostNameRewrites: rewritten.sort(),
        agents: selectedAgentNames,
      };
      if (relocations.length > 0) {
        receipt["developmentManifests"] = relocations;
      }
      writeAlignedJson(
        path.join(stage, ".claude-plugin", "codex-alignment.json"),
        receipt,
      );
      renameWithRetry(stage, target);
    });
  }

  return {
    name,
    source: `./${toPosixPath(path.relative(catalogRoot, target))}`,
    version,
    description:
      typeof data["description"] === "string" ? data["description"] : name,
  };
}

// ---------------------------------------------------------------------------
// PackageBuilder (ports `sync_sources.Builder` & `lock_setup.refresh`)
// ---------------------------------------------------------------------------

export class PackageBuilder {
  readonly setup: Setup;
  readonly roots: DeviceRoots;
  readonly directory: string;
  readonly sources: SourceCache;

  constructor(
    setup: Setup,
    roots: DeviceRoots,
    directory: string,
    sources?: SourceCache,
  ) {
    this.setup = setup;
    this.roots = roots;
    this.directory = path.resolve(directory);
    this.sources =
      sources ?? new SourceCache(path.join(this.directory, "sources"));
    if (setup.roots.privateRoot !== null) {
      const stored = path.join(
        path.dirname(setup.roots.privateRoot),
        "sources",
      );
      if (fs.existsSync(stored) && fs.statSync(stored).isDirectory()) {
        for (const owner of fs.readdirSync(stored).sort()) {
          const ownerDir = path.join(stored, owner);
          if (!fs.statSync(ownerDir).isDirectory()) {
            continue;
          }
          for (const repo of fs.readdirSync(ownerDir).sort()) {
            const repoDir = path.join(ownerDir, repo);
            if (fs.existsSync(path.join(repoDir, "HEAD"))) {
              this.sources.seeds.push(repoDir);
            }
          }
        }
      }
    }
  }

  local(
    visibility: Visibility,
    source: LocalSource,
    placement?: SkillRoot,
  ): string {
    const visRoot = rootOf(this.setup.roots, visibility);
    if (visRoot === null) {
      throw new BuildError({
        message: "The local source needs its private repository",
      });
    }
    const tree = resolveChildPath(path.dirname(visRoot), source.path);
    if (
      !fs.existsSync(tree) ||
      !fs.statSync(tree).isDirectory() ||
      treeDigestSync(this.roots, tree) !== source.digest
    ) {
      throw new BuildError({
        message: withStep(
          `Owned source ${source.path} changed after the setup was read`,
          STEPS.pullAgain(),
        ),
      });
    }
    const variant =
      placement !== undefined ? source.variants[placement] : undefined;
    return variant !== undefined ? resolveChildPath(tree, variant) : tree;
  }

  private resolveRepoPluginPath(checkout: string, name: string): string {
    for (const rel of [
      ".codex-plugin/marketplace.json",
      ".claude-plugin/marketplace.json",
    ]) {
      const manifestPath = path.join(checkout, ...rel.split("/"));
      if (!fs.existsSync(manifestPath)) {
        continue;
      }
      const data = readJsonRecord(manifestPath);
      const plugins = Array.isArray(data["plugins"]) ? data["plugins"] : [];
      for (const entry of plugins) {
        if (!isPlainRecord(entry) || entry["name"] !== name) {
          continue;
        }
        const src = entry["source"];
        if (typeof src === "string") {
          return src;
        }
        if (
          isPlainRecord(src) &&
          src["source"] === "local" &&
          typeof src["path"] === "string"
        ) {
          return src["path"];
        }
      }
    }
    if (readPluginManifest(checkout)["name"] === name) {
      return ".";
    }
    throw new BuildError({
      message: `${name}: its pinned repository does not declare a local plugin path`,
    });
  }

  private buildFromSource(pkg: Package, source: BuildSource): string {
    return Recipe.$match(source.recipe, {
      SnapshotRecipe: (recipe) => {
        const privateRoot = this.setup.roots.privateRoot;
        if (privateRoot === null) {
          throw new BuildError({
            message: `${pkg.name}: its source snapshot needs the private repository`,
          });
        }
        const sha = recipe.snapshot.slice(7);
        const snapSource = path.join(privateRoot, "snapshots", sha);
        if (
          !fs.existsSync(snapSource) ||
          !fs.statSync(snapSource).isDirectory()
        ) {
          throw new BuildError({
            message: `${pkg.name}: missing source snapshot ${recipe.snapshot}`,
          });
        }
        const snapCopy = path.join(
          this.directory,
          "standalone-snapshots",
          pkg.name,
          sha,
        );
        if (!fs.existsSync(snapCopy)) {
          fs.mkdirSync(path.dirname(snapCopy), { recursive: true });
          fs.cpSync(snapSource, snapCopy, { recursive: true });
        }
        return buildRecipe({
          name: pkg.name,
          source,
          checkoutOrSnapshot: snapCopy,
          outputRoot: this.directory,
        }).release;
      },
      GenericRecipe: (recipe) => {
        const checkout = this.sources.repository(
          recipe.repository,
          recipe.commit,
        );
        return buildRecipe({
          name: pkg.name,
          source,
          checkoutOrSnapshot: checkout,
          outputRoot: this.directory,
        }).release;
      },
      CourseRecipe: (recipe) => {
        const checkout = this.sources.repository(
          recipe.repository,
          recipe.commit,
        );
        return buildRecipe({
          name: pkg.name,
          source,
          checkoutOrSnapshot: checkout,
          outputRoot: this.directory,
        }).release;
      },
      PublicEmilRecipe: (recipe) => {
        const checkout = this.sources.repository(
          recipe.repository,
          recipe.commit,
        );
        return buildRecipe({
          name: pkg.name,
          source,
          checkoutOrSnapshot: checkout,
          outputRoot: this.directory,
        }).release;
      },
    });
  }

  codex(pkg: Package, verify = true): BuiltTree {
    const source = pkg.source;
    if (source === null) {
      throw new BuildError({
        message: `${pkg.name} is supplied by the application, not built by sync`,
      });
    }
    let tree: string;
    if (EntrySource.$is("LocalSource")(source)) {
      const owned = this.local(pkg.visibility, source);
      tree = path.join(
        this.directory,
        "owned",
        pkg.name,
        source.digest.slice(7),
      );
      if (!fs.existsSync(tree)) {
        fs.mkdirSync(path.dirname(tree), { recursive: true });
        fs.cpSync(owned, tree, { recursive: true });
      }
      if (treeDigestSync(this.roots, tree) !== source.digest) {
        throw new BuildError({
          message: withStep(
            `${pkg.name}: the cached owned source was edited: ${tree}`,
            STEPS.moveAside(tree),
          ),
        });
      }
    } else if (EntrySource.$is("BuildSource")(source)) {
      tree = this.buildFromSource(pkg, source);
    } else {
      const repo = this.setup.repos[source.repo];
      if (repo === undefined) {
        throw new BuildError({
          message: `${pkg.name}: unknown repo ${source.repo}`,
        });
      }
      let parent = path.join(this.directory, "native", pkg.name, repo.commit);
      if (!verify) {
        const review = path.join(this.directory, ".sync", "review-native");
        parent = path.join(makeStagingDir(review, `${pkg.name}-`), "package");
      }
      if (!fs.existsSync(parent)) {
        fs.mkdirSync(path.dirname(parent), { recursive: true });
        withStagingDir(path.dirname(parent), ".native-", (tmp) => {
          const checkout = this.sources.extractTree(
            repo.url,
            repo.commit,
            path.join(tmp, "repo"),
          );
          const rel =
            source.path ?? this.resolveRepoPluginPath(checkout, pkg.name);
          let selected = resolveChildPath(checkout, rel);
          if (path.resolve(selected) !== path.resolve(checkout)) {
            const subCopy = path.join(tmp, "package");
            fs.cpSync(selected, subCopy, { recursive: true });
            selected = subCopy;
          }
          renameWithRetry(selected, parent);
        });
      }
      tree = parent;
    }

    const manifest = readPluginManifest(tree);
    let result: BuiltTree = {
      name: pkg.name,
      root: tree,
      version: asStringOr(manifest["version"], "0.1.0"),
      digest: treeDigestSync(this.roots, tree),
      pristine: null,
    };

    if (
      EntrySource.$is("RepoSource")(source) &&
      Object.keys(source.imports).length > 0
    ) {
      result = composePackage({
        pkg,
        built: result,
        privateRoot: this.setup.roots.privateRoot,
        outputRoot: this.directory,
        roots: this.roots,
      });
    }
    result = this.withAdaptedSkills(pkg, result);

    if (
      pkg.codex !== null &&
      pkg.codex.installs.some(
        (i) => Install.$is("EngineInstall")(i) && isInstallManaged(i),
      )
    ) {
      result = exportCodexPolicy({
        pkg,
        built: result,
        outputRoot: this.directory,
        roots: this.roots,
      });
    }

    if (verify) {
      const expected = this.setup.lock[pkg.name]?.trees["codex"];
      if (expected !== undefined && result.digest !== expected.digest) {
        throw new BuildError({
          message: `${pkg.name}: rebuilt tree ${result.digest} differs from lock ${expected.digest}`,
        });
      }
    }
    if (pkg.codex !== null && pkg.codex.replace.some((r) => !r.windowsOnly)) {
      this.effective(pkg, result);
    }
    return result;
  }

  /** The adaptation of a package, with its checkout, or null for a package without one. */
  private adaptation(pkg: Package): AdaptationSource | null {
    const adaptation = pkg.codex?.adaptation ?? null;
    if (adaptation === null) return null;
    const srcRepo = this.sources.repository(
      adaptation.repository,
      adaptation.base,
      true,
    );
    const checkoutRepo = this.sources.checkout(
      adaptation.repository,
      adaptation.adapted,
      path.join(this.roots.engine, "harness-adaptations", pkg.name),
      true,
    );
    try {
      runGit(checkoutRepo, ["cat-file", "-e", `${adaptation.base}^{commit}`]);
    } catch {
      runGit(checkoutRepo, ["fetch", srcRepo, adaptation.base]);
    }
    const base = runGitText(checkoutRepo, [
      "rev-parse",
      "--verify",
      `${adaptation.base}^{commit}`,
    ]);
    let ancestor: string | null = null;
    try {
      ancestor = runGitText(checkoutRepo, [
        "merge-base",
        adaptation.base,
        adaptation.adapted,
      ]);
    } catch {
      ancestor = null;
    }
    if (ancestor !== base) {
      throw new BuildError({
        message: `${pkg.name}: adaptation base must be an ancestor of its adapted commit`,
      });
    }
    return {
      repository: checkoutRepo,
      baseRef: adaptation.base,
      adaptedRef: adaptation.adapted,
    };
  }

  /** Adds the skills that only the package's adaptation has, before the build sets which skills agents may start. */
  private withAdaptedSkills(pkg: Package, built: BuiltTree): BuiltTree {
    const adaptation = this.adaptation(pkg);
    const names =
      adaptation === null ? [] : skillsAddedBy(adaptationFiles(adaptation));
    if (adaptation === null || names.length === 0) return built;
    const parent = path.dirname(adaptation.repository);
    return withStagingDir(parent, ".skills-", (stage) => {
      // From the commit and not from the checkout's folder, which can hold ignored files, such as macOS's .DS_Store.
      extractTar(
        runGit(adaptation.repository, [
          "archive",
          adaptation.adaptedRef,
          ...names.map((name) => `skills/${name}`),
        ]),
        stage,
      );
      return addSkills({
        pkg,
        built,
        outputRoot: this.directory,
        roots: this.roots,
        skills: names.map((name) => {
          const sourceDir = path.join(stage, "skills", name);
          return {
            name,
            sourceDir,
            receipt: {
              adaptation: pkg.codex?.adaptation?.repository,
              files: snapshotContentHashes(sourceDir),
            },
          };
        }),
      });
    });
  }

  overlay(
    pkg: Package,
    host: Host,
    identity: string,
    root: string,
    windows?: boolean,
  ): ReadonlyArray<OverlayWrite> {
    const label = host === "codex" ? "Codex" : "Claude";
    const explicit = new Set<string>();
    const implicit = new Set<string>();
    for (const [skillName, mode] of Object.entries(pkg.modes)) {
      if (mode === "explicit") {
        explicit.add(skillName);
      } else if (mode === "on") {
        implicit.add(skillName);
      }
    }
    if (host === "codex" && pkg.claude !== null) {
      for (const [skillName, mode] of Object.entries(pkg.claude.modes)) {
        if (mode === "explicit") {
          explicit.add(skillName);
        }
      }
    }
    if (host === "codex") {
      const paths = discoverOverlaySkillPaths(root);
      const receiptPath = path.join(root, ".dotfiles-policy.json");
      const exported = fs.existsSync(receiptPath)
        ? readJsonRecord(receiptPath)["explicit"]
        : [];
      const exportedSet = new Set(
        Array.isArray(exported)
          ? exported.filter((v): v is string => typeof v === "string")
          : [],
      );
      for (const name of Array.from(explicit)) {
        const skillPath = paths[name];
        if (skillPath === undefined) {
          continue;
        }
        const sidecar = readOptionalUtf8(
          path.join(path.dirname(skillPath), "agents", "openai.yaml"),
        );
        const parsed = sidecar !== null ? Bun.YAML.parse(sidecar) : {};
        const allow =
          isPlainRecord(parsed) && isPlainRecord(parsed["policy"])
            ? parsed["policy"]["allow_implicit_invocation"]
            : undefined;
        if (!exportedSet.has(name) && allow === false) {
          explicit.delete(name);
        }
      }
    }

    const registry: OverlayRegistry = {
      targets: { [label]: { [identity]: [...implicit].sort() } },
      explicitTargets: { [label]: { [identity]: [...explicit].sort() } },
    };

    const plugins: Record<
      string,
      {
        readonly repository: string;
        readonly baseRef: string;
        readonly adaptedRef: string;
        readonly hosts: ReadonlyArray<string>;
        readonly identities: ReadonlyArray<string>;
      }
    > = {};
    const adaptation = host === "codex" ? this.adaptation(pkg) : null;
    if (adaptation !== null) {
      plugins[pkg.name] = {
        ...adaptation,
        hosts: [label],
        identities: [identity],
      };
    }

    const placement = packagePlacement(pkg, host);
    const generalReplace =
      placement !== null
        ? placement.replace
            .filter((r) => !r.windowsOnly)
            .map((r) => [r.path, r.find, r.replace] as const)
        : [];
    const useWindows = windows ?? process.platform === "win32";
    const windowsReplace =
      placement !== null && useWindows
        ? [
            ...placement.windowsReplace,
            ...placement.replace.filter((r) => r.windowsOnly),
          ].map((r) => [r.path, r.find, r.replace] as const)
        : [];

    const adaptations: OverlayAdaptations = {
      plugins,
      toolNotes:
        pkg.toolNotes === "apply"
          ? {
              plugins: [pkg.name],
              rules: this.setup.noteRules.map((r) => ({
                match: r.match,
                note: r.note,
              })),
            }
          : undefined,
      replace:
        generalReplace.length > 0 ? { [pkg.name]: generalReplace } : undefined,
      windows:
        windowsReplace.length > 0 ? { [pkg.name]: windowsReplace } : undefined,
    };

    return planOverlays(
      registry,
      [{ host: label, identity, root }],
      adaptations,
    );
  }

  checkOverlays(
    pkg: Package,
    codex: BuiltTree,
    claude: Readonly<Record<string, BuiltTree>>,
  ): void {
    const platforms: ReadonlyArray<Platform> =
      pkg.platforms !== null ? [...pkg.platforms] : ALL_PLATFORMS;
    const windowFlags = [...new Set(platforms.map((p) => p === "windows"))];

    for (const host of ALL_HOSTS) {
      const placement = packagePlacement(pkg, host);
      if (placement === null) {
        continue;
      }
      for (const install of placement.installs) {
        if (
          !isInstallManaged(install) ||
          Install.$is("AlignedInstall")(install)
        ) {
          continue;
        }
        const identity = pluginId(pkg.name, install, host);
        const root = host === "codex" ? codex.root : claude[identity]?.root;
        if (root === undefined) {
          continue;
        }
        for (const isWin of windowFlags) {
          const writes = this.overlay(pkg, host, identity, root, isWin);
          if (pkg.forbid.length > 0) {
            checkForbiddenText(pkg.forbid, identity, root, writes);
          }
        }
      }
    }
  }

  effective(pkg: Package, built: BuiltTree): string {
    const placement =
      pkg.codex?.installs.find((i) => isInstallManaged(i)) ?? null;
    if (placement === null) {
      return built.root;
    }
    const destination = path.join(
      this.directory,
      ".sync",
      "effective",
      pkg.name,
      built.version,
    );
    removeTreeForce(destination);
    fs.mkdirSync(path.dirname(destination), { recursive: true });
    fs.cpSync(built.root, destination, { recursive: true });

    const identity = pluginId(pkg.name, placement, "codex");
    for (const write of this.overlay(
      pkg,
      "codex",
      identity,
      destination,
      false,
    )) {
      if (write.before !== write.after) {
        if (write.after === null) {
          fs.rmSync(write.path, { force: true });
        } else {
          writeUtf8(write.path, write.after);
        }
      }
    }

    const adaptation = pkg.codex?.adaptation ?? null;
    if (adaptation !== null && adaptation.harness !== null) {
      const gaps = harnessGaps(destination, adaptation.harness);
      if (gaps.length > 0) {
        throw new BuildError({
          message: `${pkg.name}: ${gaps.join(", ")} use Cursor names without linking ${adaptation.harness}`,
        });
      }
    }
    return destination;
  }

  claude(
    pkg: Package,
    codex: BuiltTree,
    verify = true,
  ): Record<string, BuiltTree> {
    if (pkg.claude === null) {
      return {};
    }
    const result: Record<string, BuiltTree> = {};
    const expected = this.setup.lock[pkg.name]?.trees["claude"];

    for (const install of pkg.claude.installs) {
      if (!isInstallManaged(install)) {
        continue;
      }
      const identity = pluginId(pkg.name, install, "claude");
      let root: string;
      if (Install.$is("AlignedInstall")(install)) {
        const eff = this.effective(pkg, codex);
        const disabled = new Set(
          Object.entries(pkg.modes)
            .filter(([, mode]) => mode === "off")
            .map(([skillName]) => `${pkg.name}:${skillName}`),
        );
        const provider = pkg.codex?.installs.find((i) => isInstallManaged(i));
        if (provider === undefined) {
          throw new BuildError({
            message: `${identity}: aligned install requires a managed Codex provider`,
          });
        }
        const sourceLabel = path.join(
          this.roots.codexHome,
          "plugins",
          "cache",
          installVia(provider, "codex"),
          pkg.name,
          codex.version,
        );
        let catalog = path.join(this.directory, ".sync", "claude-aligned");
        if (!verify) {
          catalog = makeStagingDir(path.dirname(catalog), "claude-reviewed-");
        }
        const devManifests =
          pkg.source !== null &&
          EntrySource.$is("BuildSource")(pkg.source) &&
          Array.isArray(pkg.source.metadata["claudeDevelopmentManifests"])
            ? pkg.source.metadata["claudeDevelopmentManifests"].filter(
                (v): v is string => typeof v === "string",
              )
            : [];
        const entry = buildClaudeAligned({
          name: pkg.name,
          source: eff,
          disabled,
          catalogRoot: catalog,
          keptSkills: new Set(Object.keys(pkg.claude.modes)),
          agents: install.agents,
          invocable: new Set(
            Object.entries(pkg.claude.modes)
              .filter(([, m]) => m === "on")
              .map(([s]) => s),
          ),
          version: verify ? expected?.version : undefined,
          roots: this.roots,
          sourceLabel,
          developmentManifests: devManifests,
        });
        if (entry === null) {
          throw new BuildError({
            message: `${identity}: aligned plugin has no selected skills`,
          });
        }
        root = path.resolve(catalog, entry.source);
        for (const skillPath of Object.values(
          discoverOverlaySkillPaths(root),
        )) {
          checkSkillLinks(identity, root, skillPath, readUtf8(skillPath));
        }
      } else if (Install.$is("EngineInstall")(install)) {
        const meta =
          pkg.source !== null && EntrySource.$is("BuildSource")(pkg.source)
            ? pkg.source.metadata
            : {};
        const descriptions = isPlainRecord(meta["claudeDescriptions"])
          ? meta["claudeDescriptions"]
          : {};
        const desc = descriptions[pkg.name];
        if (typeof desc !== "string") {
          throw new BuildError({
            message: `${identity}: no Claude packaging description in its recipe`,
          });
        }
        const packaging =
          typeof meta["claudePackaging"] === "number"
            ? meta["claudePackaging"]
            : 1;
        const explicit = new Set(
          Object.entries(pkg.modes)
            .filter(([, m]) => m === "explicit")
            .map(([s]) => s),
        );
        root = buildClaudeCollection({
          collection: pkg.name,
          codexRelease: codex.pristine ?? codex.root,
          description: desc,
          packaging,
          catalogRoot: path.join(this.directory, "claude"),
          explicit,
        });
      } else {
        root = codex.root;
      }

      const built: BuiltTree = {
        name: pkg.name,
        root,
        version: asStringOr(readPluginManifest(root)["version"], "0.1.0"),
        digest: treeDigestSync(this.roots, root),
        pristine: null,
      };
      if (
        verify &&
        expected !== undefined &&
        built.digest !== expected.digest
      ) {
        throw new BuildError({
          message: `${identity}: rebuilt tree ${built.digest} differs from lock ${expected.digest}`,
        });
      }
      result[identity] = built;
    }
    return result;
  }

  roles(
    pkg: Package,
    codex: BuiltTree,
    verify = true,
  ): Record<string, Uint8Array> {
    if (pkg.codex === null || pkg.codex.roles === null) {
      return {};
    }
    const dir = resolveChildPath(
      this.effective(pkg, codex),
      pkg.codex.roles.directory,
    );
    const out: Record<string, Uint8Array> = {};
    if (fs.existsSync(dir) && fs.statSync(dir).isDirectory()) {
      const files = fs
        .readdirSync(dir, { withFileTypes: true })
        .filter((e) => e.isFile() && e.name.endsWith(".toml"))
        .map((e) => e.name)
        .sort();
      for (const name of files) {
        out[name] = fs.readFileSync(path.join(dir, name));
      }
    }
    if (verify) {
      const expected = this.setup.lock[pkg.name]?.roles ?? {};
      const actual: Record<string, Digest> = {};
      for (const [name, data] of Object.entries(out)) {
        actual[name] = bytesDigest(this.roots.neutralBytes(data));
      }
      if (!recordsEqual(actual, expected)) {
        throw new BuildError({
          message: `${pkg.name}: rebuilt agent roles differ from the lock`,
        });
      }
    }
    return out;
  }
}

// ---------------------------------------------------------------------------
// Lock refresh (ports `lock_setup.refresh`)
// ---------------------------------------------------------------------------

export function checkSkillDescriptions(tree: string): void {
  const walk = (dir: string) => {
    if (!fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) {
      return;
    }
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full);
      } else if (entry.isFile() && entry.name === "SKILL.md") {
        const text = readUtf8(full);
        const parts = text.split("---", 3);
        const parsed =
          parts.length === 3 ? Bun.YAML.parse(parts[1] ?? "") : null;
        const desc = isPlainRecord(parsed) ? parsed["description"] : null;
        if (typeof desc === "string" && desc.length > DESCRIPTION_LIMIT) {
          throw new BuildError({
            message: `${full}: the description has ${String(desc.length)} characters; the limit is ${String(DESCRIPTION_LIMIT)}, so shorten it`,
          });
        }
      }
    }
  };
  walk(tree);
}

/** What the builds of a package lock. `accept` sees the Codex build first, and throws to refuse it. */
export function lockPackage(options: {
  readonly builder: PackageBuilder;
  readonly pkg: Package;
  readonly previous?: Lock | undefined;
  readonly accept?: ((built: BuiltTree) => void) | undefined;
}): Lock {
  const { builder, pkg, previous, accept } = options;
  const trees: Partial<Record<Host, LockedTree>> = { ...previous?.trees };
  let roles: Readonly<Record<string, Digest>> = previous?.roles ?? {};
  let hooks = previous?.hooks ?? 0;

  const hasManaged = [pkg.codex, pkg.claude].some(
    (p) => p !== null && p.installs.some((i) => isInstallManaged(i)),
  );
  if (pkg.source !== null && hasManaged) {
    const built = builder.codex(pkg, false);
    accept?.(built);
    trees["codex"] = { version: built.version, digest: built.digest };
    const claudeBuilt = builder.claude(pkg, built, false);
    for (const builtClaude of Object.values(claudeBuilt)) {
      trees["claude"] = {
        version: builtClaude.version,
        digest: builtClaude.digest,
      };
    }
    builder.checkOverlays(pkg, built, claudeBuilt);
    if (pkg.codex !== null && pkg.codex.installs.some((i) => i.enabled)) {
      const nextRoles: Record<string, Digest> = {};
      for (const [roleName, data] of Object.entries(
        builder.roles(pkg, built, false),
      )) {
        nextRoles[roleName] = bytesDigest(builder.roots.neutralBytes(data));
      }
      roles = nextRoles;
      if (pkg.codex.hooks === "trusted") {
        hooks = pluginHookKeys(pkg.name, built.root).size;
      }
    }
  }
  return {
    intent: computeIntent(pkg, builder.setup.repos),
    trees,
    roles,
    placements: previous?.placements ?? {},
    hooks,
  };
}

/** The setup with new locks for the named entries. Own entries have none to refresh, because loadSetup works them out. */
export function refreshLocks(options: {
  readonly setup: Setup;
  readonly builder: PackageBuilder;
  readonly names: ReadonlyArray<string>;
  readonly installedEngine?: string | null | undefined;
}): Setup {
  const { setup, builder, names, installedEngine = null } = options;
  const locks: Record<string, Lock> = { ...setup.lock };

  for (const name of names) {
    const pkg = setup.packages[name];
    const skill = setup.loose[name];
    if (pkg !== undefined) {
      if (ownSource(pkg) !== null) {
        continue;
      }
      locks[name] = lockPackage({
        builder,
        pkg,
        previous: locks[name],
        accept: (built) => {
          const release = built.pristine ?? built.root;
          if (
            installedEngine === null ||
            !isRelativeTo(release, builder.directory)
          ) {
            return;
          }
          const held = path.join(
            installedEngine,
            path.relative(builder.directory, release),
          );
          if (
            fs.existsSync(held) &&
            fs.statSync(held).isDirectory() &&
            !recordsEqual(packageFiles(held), packageFiles(release))
          ) {
            throw new BuildError({
              message: `${name}: this build differs from the installed release ${held}, which has the same name; raise packaging and lock again`,
            });
          }
        },
      });
    } else if (skill !== undefined) {
      if (EntrySource.$is("LocalSource")(skill.source)) {
        continue;
      }
      const placements: Partial<Record<SkillRoot, Digest>> = {};
      for (const place of ALL_SKILL_ROOTS) {
        if (skill.place[place] === undefined) {
          continue;
        }
        const snapDigest = skill.source.snapshots[place];
        if (snapDigest === undefined || setup.roots.privateRoot === null) {
          throw new BuildError({
            message: `${name}: missing private snapshot for ${place}`,
          });
        }
        placements[place] = treeDigestSync(
          builder.roots,
          path.join(setup.roots.privateRoot, "snapshots", snapDigest.slice(7)),
        );
      }
      locks[name] = {
        intent: computeIntent(skill, setup.repos),
        trees: {},
        roles: {},
        placements,
        hooks: 0,
      };
    } else {
      throw new BuildError({ message: `Unknown entry: ${name}` });
    }
  }

  return { ...setup, lock: locks };
}
