// Keep the plugins of the account homes on this device on the copies ~/.codex accepted.
//
// An account home is a separate Codex home that another app keeps, such as each account of the Orca
// desktop app, with its own plugin cache. The private devices/<device list>.toml and the host
// profile list them as account_homes. Codex refreshes a plugin there from the catalog, which lacks the install overlay and
// harness adaptation the accepted ~/.codex copy carries, so sync replaces the home's copy of a plugin the
// home already has installed with the accepted ~/.codex copy. It installs nothing new, enables nothing
// and approves no hook. This module is the plan's side: which mirrors a sync would make, and what blocks
// them.
import * as fs from "node:fs";
import * as path from "node:path";
import { decodeJson, writeAtomicFileSync } from "@dotfiles/platform";
import { Effect } from "effect";
import { jsonText } from "@dotfiles/platform/json";
import { copyTree, failureText } from "./sync-files.ts";
import type { AcceptedRecord } from "./accepted-installations.ts";
import { pluginHookKeys } from "./codex-host.ts";
import {
  EntrySource,
  Install,
  isInstallManaged,
  pluginId,
} from "./description.ts";
import type { Install as InstallT, Package, Setup } from "./description.ts";
import type { Difference, EntryRef } from "./drift.ts";
import {
  compareCodeUnits,
  errorMessage,
  isPlainRecord,
  stringifyCanonicalJson,
} from "./host-state.ts";
import type { DeviceRoots, Note, Unknown } from "./host-state.ts";
import type { UnreadError } from "./host-observation.ts";
import {
  ABSENT,
  ConcurrentEditError,
  contents,
  exists,
  image,
  isDirectory,
  isLinked,
  isOldPluginLink,
  pathKey,
  physical,
  same,
  samePath,
  treeEntries,
} from "./installed-image.ts";
import type { Image, ImageCacheOptions } from "./installed-image.ts";
import {
  HELD_RETRIES,
  errorCodeOf,
  stagingFolder,
  textModeLines,
  whileHeld,
} from "./portable.ts";
import type { HeldRetries } from "./portable.ts";
import { BuildError, resolveChildPath } from "./recipe-builder.ts";
import { STEPS } from "./stop-steps.ts";

export interface Mirror {
  readonly profile: string;
  // The plugin id, such as pstack@personal.
  readonly subject: string;
  // The accepted copy in ~/.codex.
  readonly canonical: string;
  // The same version in the account home.
  readonly target: string;
  // Its image when planned.
  readonly before: Image;
  // The home's other versions of the plugin, which Codex no longer loads.
  readonly superseded: ReadonlyArray<readonly [string, Image]>;
  readonly config: Uint8Array;
}

export interface ProfileInspection {
  readonly mirrors: ReadonlyArray<Mirror>;
  readonly differences: ReadonlyArray<Difference>;
  readonly notes: ReadonlyArray<Note>;
}

// Gives the plugin hook keys Codex reports trusted in an account home.
export type ApprovedHooks = (
  home: string,
) => Effect.Effect<ReadonlySet<string>, UnreadError>;

// The account homes the device's account_homes globs name under the home folder.
export function profiles(
  home: string,
  patterns: ReadonlyArray<string>,
): ReadonlyArray<string> {
  const found = new Map<string, string>();
  for (const pattern of patterns) {
    const glob = new Bun.Glob(pattern);
    for (const relative of glob.scanSync({
      cwd: home,
      onlyFiles: false,
      dot: true,
      followSymlinks: false,
    })) {
      const full = path.join(home, relative);
      if (isDirectory(full)) {
        found.set(pathKey(full), full);
      }
    }
  }
  return [...found.values()].sort(compareCodeUnits);
}

function receiptPath(
  roots: DeviceRoots,
  profile: string,
  subject: string,
): string {
  const name = new Bun.CryptoHasher("sha256")
    .update(`${profile}\n${subject}`)
    .digest("hex");
  return path.join(
    roots.codexHome,
    "dotfiles",
    "account-homes",
    `${name}.json`,
  );
}

/** A replacement that a sync began. Its receipt says so until the new copy is in place. */
interface Replacing {
  // Where the home's copies go.
  readonly backup: string;
  // The folder in the home where the new copy is staged.
  readonly work: string;
}

interface CopyRecord {
  readonly path: string;
  readonly image: unknown;
  readonly replacing: Replacing | null;
}

// The names of the folders in a plugin's cache where a copy is staged, and where one waits on its way to another file
// system.
const STAGED = ".sync-";
const MOVING = ".move-";

// The image sync last copied into this home for this plugin, if any.
function copied(
  roots: DeviceRoots,
  profile: string,
  subject: string,
): CopyRecord | null {
  const file = receiptPath(roots, profile, subject);
  const data = contents(file);
  if (data === null) {
    return null;
  }
  const record: unknown = decodeJson(new TextDecoder().decode(data));
  if (
    !isPlainRecord(record) ||
    record["schema"] !== 1 ||
    record["profile"] !== profile ||
    record["subject"] !== subject
  ) {
    throw new ConcurrentEditError({
      problem: `Unsupported account home receipt for ${subject} in ${profile}: ${file}`,
      step: STEPS.moveAside(file),
    });
  }
  const { backup, work } = table(record, "replacing");
  return {
    path: typeof record["path"] === "string" ? record["path"] : "",
    image: record["image"],
    replacing:
      typeof backup === "string" && typeof work === "string"
        ? { backup, work }
        : null,
  };
}

// Whether a sync took the home's copies of a plugin away and was killed before it put the new one there. Without a copy
// that it moved, somebody else took them, as an uninstall does.
function takenAway(made: CopyRecord | null, plugin: string): boolean {
  if (made === null || made.replacing === null) return false;
  const { backup, work } = made.replacing;
  // The copy left its work folder, so it was in place, and somebody else took it since.
  if (isDirectory(work) && !exists(path.join(work, "staged"))) return false;
  return (
    (isDirectory(backup) &&
      namesIn(backup).some((name) => name !== "moved.json")) ||
    namesIn(plugin).some((name) => name.startsWith(MOVING))
  );
}

interface ManagedPlugin {
  readonly pkg: Package;
  readonly install: InstallT;
  readonly subject: string;
  readonly marketplace: string;
  readonly relative: string;
}

function managedPlugins(setup: Setup): ReadonlyArray<ManagedPlugin> {
  const plugins: Array<ManagedPlugin> = [];
  for (const pkg of Object.values(setup.packages)) {
    const tree =
      pkg.codex !== null ? setup.lock[pkg.name]?.trees.codex : undefined;
    if (pkg.codex === null || tree === undefined) {
      continue;
    }
    for (const install of pkg.codex.installs) {
      if (
        (Install.$is("EngineInstall")(install) ||
          Install.$is("MarketplaceInstall")(install)) &&
        isInstallManaged(install)
      ) {
        const subject = pluginId(pkg.name, install, "codex");
        const at = subject.indexOf("@");
        const name = subject.slice(0, at);
        const marketplace = subject.slice(at + 1);
        plugins.push({
          pkg,
          install,
          subject,
          marketplace,
          relative: `plugins/cache/${marketplace}/${name}/${tree.version}`,
        });
      }
    }
  }
  return plugins;
}

// sync_sources.child: a repository-relative path under root that does not leave it, links included.
function child(root: string, relative: string): string {
  const target = resolveChildPath(root, relative);
  const resolvedRoot = physical(root);
  const resolved = physical(target);
  if (
    resolved !== resolvedRoot &&
    !pathKey(resolved).startsWith(pathKey(resolvedRoot) + path.sep)
  ) {
    throw new BuildError({
      message: `Path leaves its source: ${jsonText(relative)}`,
    });
  }
  return path.join(root, ...relative.split("/"));
}

// The tree Codex itself installs this plugin from, when this device has it.
function nativeTree(
  setup: Setup,
  roots: DeviceRoots,
  plugin: ManagedPlugin,
  name: string,
): string | null {
  if (Install.$is("EngineInstall")(plugin.install)) {
    const data = contents(
      path.join(roots.agentsHome, "plugins", "marketplace.json"),
    );
    if (data === null) {
      return null;
    }
    const catalog: unknown = decodeJson(new TextDecoder().decode(data));
    const plugins =
      isPlainRecord(catalog) && Array.isArray(catalog["plugins"])
        ? catalog["plugins"]
        : [];
    const listed: unknown = plugins.find(
      (p: unknown) => isPlainRecord(p) && p["name"] === name,
    );
    const source =
      isPlainRecord(listed) && isPlainRecord(listed["source"])
        ? listed["source"]
        : {};
    const sourcePath = source["path"];
    return source["source"] === "local" && typeof sourcePath === "string"
      ? child(roots.home, sourcePath.replace(/^\.\//u, ""))
      : null;
  }
  if (
    plugin.pkg.source !== null &&
    EntrySource.$is("RepoSource")(plugin.pkg.source)
  ) {
    const commit = setup.repos[plugin.pkg.source.repo]?.commit;
    if (commit === undefined) {
      return null;
    }
    for (const engine of [roots.engine, roots.installedEngine()]) {
      if (engine !== undefined) {
        const folder = path.join(engine, "native", plugin.pkg.name, commit);
        if (isDirectory(folder)) {
          return folder;
        }
      }
    }
  }
  return null;
}

// Whether each entry of a copy is that entry of a reference: the accepted copy, the copy it replaced,
// the native release, or the copy sync made.
function knownCopy(actual: Image, references: ReadonlyArray<unknown>): boolean {
  if (actual.kind !== "tree") {
    return false;
  }
  return Object.entries(actual.entries).every(([entry, value]) =>
    references.some((reference) => {
      const held = treeEntries(reference)[entry];
      return held !== undefined && same(held, value);
    }),
  );
}

function namesIn(folder: string): ReadonlyArray<string> {
  return fs.readdirSync(folder);
}

function listed(folder: string, except: string): ReadonlyArray<string> {
  return namesIn(folder)
    .filter((name) => !name.startsWith("."))
    .map((name) => path.join(folder, name))
    .filter((entry) => !samePath(entry, except))
    .filter((entry) => !isOldPluginLink(entry))
    .sort(compareCodeUnits);
}

function parseToml(data: Uint8Array): Record<string, unknown> {
  const parsed: unknown = Bun.TOML.parse(
    new TextDecoder("utf-8", { fatal: true }).decode(data),
  );
  return isPlainRecord(parsed) ? parsed : {};
}

function table(value: unknown, key: string): Record<string, unknown> {
  const found = isPlainRecord(value) ? value[key] : undefined;
  return isPlainRecord(found) ? found : {};
}

function profileDifference(
  kind: Difference["kind"],
  entry: EntryRef,
  detail: string,
  cause: Unknown | null = null,
): Difference {
  return {
    kind,
    key: null,
    expected: null,
    observed: null,
    entry,
    follows: null,
    host: "codex",
    detail,
    cause,
  };
}

// The mirrors this device's account homes need, what blocks them, and notes on plugins left alone.
// accepted(identity) gives the receipt's accepted record of a ~/.codex install, or null while it is
// pending. approved(home) gives the plugin hook keys Codex reports trusted there; null skips the check.
// leftAlone(identity) says whether this sync leaves the ~/.codex install as it is.
export const inspectProfilePlugins = Effect.fn("inspectProfilePlugins")(
  function* (
    setup: Setup,
    roots: DeviceRoots,
    patterns: ReadonlyArray<string>,
    accepted: (identity: string) => AcceptedRecord | null,
    approved: ApprovedHooks | null,
    leftAlone: (identity: string) => boolean,
    imageCache?: ImageCacheOptions,
  ) {
    const mirrors: Array<Mirror> = [];
    const differences: Array<Difference> = [];
    const notes: Array<Note> = [];
    const canonicalConfig = contents(path.join(roots.codexHome, "config.toml"));
    const markets =
      canonicalConfig !== null
        ? table(parseToml(canonicalConfig), "marketplaces")
        : {};
    for (const profile of profiles(roots.home, patterns)) {
      const config = contents(path.join(profile, "config.toml"));
      if (config === null) {
        continue;
      }
      const settings = parseToml(config);
      let trusted: ReadonlySet<string> | null = null;
      for (const plugin of managedPlugins(setup)) {
        const switchedOn =
          table(table(settings, "plugins"), plugin.subject)["enabled"] === true;
        const keepCurrent =
          Install.$is("EngineInstall")(plugin.install) &&
          plugin.install.keepCurrent;
        if (!(switchedOn || keepCurrent)) {
          continue;
        }
        const entry: EntryRef = {
          name: plugin.pkg.name,
          visibility: plugin.pkg.visibility,
        };
        const record = accepted(`plugin:codex:${plugin.subject}`);
        // The receipt names the version folder of its own that sync wrote for the plugin in ~/.codex.
        const canonical =
          record !== null
            ? record.path
            : path.join(roots.codexHome, ...plugin.relative.split("/"));
        let relative = plugin.relative;
        if (record?.source !== undefined && record.source !== null) {
          // The catalog's source gives that folder's name as its version, and Codex in the home replaces a
          // copy held under any other name with that source.
          relative = `${relative.slice(0, relative.lastIndexOf("/"))}/${path.basename(canonical)}`;
        }
        const blocked =
          (kind: Difference["kind"]) => (error: { readonly message: string }) =>
            Effect.sync(() => {
              differences.push(
                profileDifference(kind, entry, `${profile}: ${error.message}`),
              );
            });
        yield* Effect.gen(function* () {
          const atHome = path.join(profile, ...relative.split("/"));
          const shared = samePath(
            physical(path.dirname(atHome)),
            physical(path.dirname(canonical)),
          );
          const target = shared
            ? atHome
            : yield* Effect.try({
                try: () => child(profile, relative),
                catch: unreadablePart,
              }).pipe(
                Effect.catch((error) =>
                  switchedOn ? Effect.fail(error) : Effect.succeed(null),
                ),
              );
          if (target === null) {
            return;
          }
          if (!shared) {
            if (!isDirectory(path.dirname(target))) {
              return;
            }
            if (
              !Bun.deepEquals(
                table(settings, "marketplaces")[plugin.marketplace],
                markets[plugin.marketplace],
              )
            ) {
              notes.push({
                kind: "device-local",
                host: "codex",
                subject: plugin.subject,
                detail: `${profile} configures the ${plugin.marketplace} marketplace differently from ~/.codex; its copy is left to Codex`,
              });
              return;
            }
            const acceptedImage = record?.image ?? null;
            const actual = image(target, null, "toml", imageCache);
            if (!same(actual, acceptedImage)) {
              const made = copied(roots, profile, plugin.subject);
              const native = nativeTree(
                setup,
                roots,
                plugin,
                plugin.subject.split("@")[0] ?? "",
              );
              const references: Array<unknown> =
                acceptedImage !== null ? [acceptedImage] : [];
              if (native !== null) {
                references.push(image(native, null, "toml", imageCache));
              }
              if (made !== null && made.path === target) {
                references.push(made.image);
              }
              // A home whose copy already matched ~/.codex has no copy receipt, so once a release gives
              // ~/.codex a new copy, the earlier copy is what the home still holds: in its own version
              // folder, or, from an engine that replaced copies in place, in the folder its receipt names
              // as backup.
              const replaced =
                record !== null
                  ? [...listed(path.dirname(canonical), canonical)]
                  : [];
              if (record?.backup !== undefined) {
                replaced.push(record.backup);
              }
              references.push(
                ...replaced
                  .filter(isDirectory)
                  .map((folder) => image(folder, null, "toml", imageCache)),
              );
              if (!same(actual, ABSENT) && !knownCopy(actual, references)) {
                return yield* new ConcurrentEditError({
                  problem: `${target} has files that are in none of the accepted ~/.codex copy, the copy it replaced, the release Codex installs, or the copy sync made; preserved for review`,
                  step: STEPS.moveAside(target),
                });
              }
              // An edit to an install that is left alone stays there, so there is no accepted copy to share.
              if (
                leftAlone(plugin.subject) &&
                !same(image(canonical, null, "toml", imageCache), acceptedImage)
              ) {
                return;
              }
              const others = listed(path.dirname(target), target);
              if (
                same(actual, ABSENT) &&
                others.length === 0 &&
                !takenAway(made, path.dirname(target))
              ) {
                return;
              }
              mirrors.push({
                profile,
                subject: plugin.subject,
                canonical,
                target,
                before: actual,
                superseded: others.map(
                  (other) =>
                    [other, image(other, null, "toml", imageCache)] as const,
                ),
                config,
              });
              differences.push(
                profileDifference(
                  "tree",
                  entry,
                  `${profile}: ${plugin.subject} ${path.basename(target)} from ~/.codex`,
                ),
              );
              return;
            }
          }
          if (
            switchedOn &&
            approved !== null &&
            plugin.pkg.codex?.hooks === "trusted"
          ) {
            const defined = pluginHookKeys(plugin.subject, target);
            if (defined.size > 0) {
              trusted ??= yield* approved(profile);
              const known = trusted;
              const missing = [...defined].filter((key) => !known.has(key));
              if (missing.length > 0) {
                differences.push(
                  profileDifference(
                    "approval",
                    entry,
                    `${profile}: approve ${String(missing.length)} ${plugin.subject} hooks in this account home`,
                  ),
                );
              }
            }
          }
        }).pipe(
          // Reads, parses and path checks above throw; each one blocks this plugin as a local edit.
          Effect.catchDefect((defect) => Effect.fail(unreadablePart(defect))),
          Effect.catchTags({
            // An account home has a sign-in of its own, so what depends on it doesn't stop a sync either.
            UnreadError: (error) =>
              error.online === true
                ? Effect.sync(() => {
                    const detail = `${profile}: ${error.message}`;
                    differences.push(
                      profileDifference("incomplete", entry, detail, {
                        source: "codex hooks/list",
                        reason: detail,
                        surfaces: new Set(["hook"]),
                        subjects: new Set([plugin.subject]),
                        missingTree: null,
                        online: true,
                      }),
                    );
                  })
                : blocked("incomplete")(error),
            ConcurrentEditError: blocked("local-edit"),
          }),
        );
      }
    }
    return { mirrors, differences, notes } satisfies ProfileInspection;
  },
);

function unreadablePart(error: unknown): ConcurrentEditError {
  return error instanceof ConcurrentEditError
    ? error
    : new ConcurrentEditError({
        problem: errorMessage(error),
        step: STEPS.fixNamed(),
      });
}

function unchangedCopy(target: string, planned: Image): void {
  if (!same(image(target), planned)) {
    throw new ConcurrentEditError({
      problem: `Account home plugin changed during sync: ${target}`,
      step: STEPS.pullAgain(),
    });
  }
}

function verifiedCopy(staged: string, expected: unknown): void {
  if (!same(image(staged), expected)) {
    throw new ConcurrentEditError({
      problem: `Staged copy failed verification: ${staged}`,
      step: STEPS.pullAgain(),
    });
  }
}

// What the plan read of each account home still holds: its settings and each copy a mirror replaces.
export function preflightMirrors(mirrors: ReadonlyArray<Mirror>): void {
  for (const mirror of mirrors) {
    const config = contents(path.join(mirror.profile, "config.toml"));
    if (config === null || !Buffer.from(config).equals(mirror.config)) {
      throw new ConcurrentEditError({
        problem: `Account home settings changed during sync: ${path.join(mirror.profile, "config.toml")}`,
        step: STEPS.pullAgain(),
      });
    }
    for (const [target, planned] of [
      [mirror.target, mirror.before] as const,
      ...mirror.superseded,
    ]) {
      unchangedCopy(target, planned);
    }
  }
}

// A home's copy moved into the sync backup, or back, with one rename, again while Windows refuses it and
// the copy is still the one planned; across file systems, moved aside on its own volume first, copied,
// verified against the retained source, and only then removed.
function moveCopy(
  from: string,
  planned: Image,
  to: string,
  held: HeldRetries,
  warn: (line: string) => void,
): void {
  try {
    whileHeld(
      () => {
        fs.renameSync(from, to);
      },
      () => {
        unchangedCopy(from, planned);
      },
      held,
    );
  } catch (error) {
    if (errorCodeOf(error) !== "EXDEV") {
      throw error;
    }
    const work = stagingFolder(
      `${MOVING}${path.basename(from)}-`,
      path.dirname(from),
    );
    const aside = path.join(work, "copy");
    let movedAside = false;
    try {
      whileHeld(
        () => {
          fs.renameSync(from, aside);
          movedAside = true;
        },
        () => {
          unchangedCopy(from, planned);
        },
        held,
      );
      fs.cpSync(aside, to, { recursive: true, verbatimSymlinks: true });
      if (!same(image(to), image(aside))) {
        throw new ConcurrentEditError({
          problem: `Cross-device backup copy failed verification: ${to}`,
          step: STEPS.pullAgain(),
        });
      }
    } catch (copyError) {
      fs.rmSync(to, { recursive: true, force: true });
      if (movedAside) {
        if (!exists(from) && !isLinked(from)) {
          try {
            fs.renameSync(aside, from);
            fs.rmSync(work, { recursive: true, force: true });
          } catch {
            // Retain the isolated copy in work if restoring to from fails.
          }
        }
      } else {
        fs.rmSync(work, { recursive: true, force: true });
      }
      throw copyError;
    }
    // Destination `to` is now verified against `aside`. Never delete `to` if removing `work`/`aside` fails.
    try {
      fs.rmSync(work, { recursive: true, force: true });
    } catch (cleanupError) {
      warn(
        `Cross-device move remnant left aside: ${work}, from ${from}: ${failureText(cleanupError)}`,
      );
    }
  }
}

function saveMirror(
  roots: DeviceRoots,
  mirror: Mirror,
  made: Pick<CopyRecord, "path" | "image"> & {
    readonly replacing?: Replacing;
  },
): void {
  const target = receiptPath(roots, mirror.profile, mirror.subject);
  const folder = path.dirname(target);
  fs.mkdirSync(path.dirname(folder), { recursive: true });
  fs.mkdirSync(folder, { recursive: true, mode: 0o700 });
  const data = stringifyCanonicalJson({
    schema: 1,
    profile: mirror.profile,
    subject: mirror.subject,
    ...made,
  });
  writeAtomicFileSync(target, `${data}\n`, {
    mode: 0o600,
    runRename: (publish) => whileHeld(publish),
  });
}

function removeWork(folder: string, warn: (line: string) => void): void {
  try {
    fs.rmSync(folder, { recursive: true, force: true });
  } catch (error) {
    warn(`Work folder left in place: ${folder}: ${failureText(error)}`);
  }
}

export interface MirrorWriter {
  readonly backup: string;
  readonly changed: Array<string>;
}

// profile_plugins.apply: each accepted ~/.codex plugin copied into its account home. The copies it
// replaces move to the sync backup and move back when a later step fails. A copy that cannot move back
// stays there, moved.json in the backup names it, and warn says why.
export function applyMirrors(
  mirrors: ReadonlyArray<Mirror>,
  roots: DeviceRoots,
  accepted: (identity: string) => AcceptedRecord | null,
  files: MirrorWriter,
  warn: (line: string) => void,
  held: HeldRetries = HELD_RETRIES,
): void {
  preflightMirrors(mirrors);
  for (const mirror of mirrors) {
    const record = accepted(`plugin:codex:${mirror.subject}`);
    if (
      record === null ||
      !samePath(record.path, mirror.canonical) ||
      !same(image(mirror.canonical), record.image)
    ) {
      throw new ConcurrentEditError({
        problem: `~/.codex has no verified copy of ${mirror.subject} to share: ${mirror.canonical}`,
        step: STEPS.pullAgain(),
      });
    }
    const earlier = copied(roots, mirror.profile, mirror.subject);
    const killed = earlier?.replacing ?? null;
    const work = stagingFolder(
      `${STAGED}${path.basename(mirror.target)}-`,
      path.dirname(mirror.target),
    );
    try {
      const staged = path.join(work, "staged");
      copyTree(mirror.canonical, staged);
      verifiedCopy(staged, record.image);
      preflightMirrors([mirror]);
      const backup = path.join(
        files.backup,
        "account-homes",
        path.relative(roots.home, mirror.profile),
        path.relative(
          path.join(mirror.profile, "plugins", "cache"),
          path.dirname(mirror.target),
        ),
      );
      fs.mkdirSync(path.dirname(backup), { recursive: true });
      fs.mkdirSync(backup, { recursive: true, mode: 0o700 });
      const placeable = () => {
        unchangedCopy(mirror.target, ABSENT);
        verifiedCopy(staged, record.image);
      };
      // The backup folder is new at every sync, so a copy in it is one this run moved.
      const copies: ReadonlyArray<readonly [string, Image]> = [
        [mirror.target, mirror.before],
        ...mirror.superseded,
      ];
      const recordMoves = () => {
        const names = copies.flatMap(([from]) =>
          fs.existsSync(path.join(backup, path.basename(from)))
            ? [{ from, to: path.join(backup, path.basename(from)) }]
            : [],
        );
        fs.writeFileSync(
          path.join(backup, "moved.json"),
          textModeLines(`${jsonText(names, 2)}\n`),
        );
      };
      const isEmpty = !copies.some(([from]) => exists(from));
      // What the receipt says of the copy that is still there stays, for a stop before the first move. Where a killed sync
      // took every copy, its backup stays the proof of that, in case this sync is stopped too.
      saveMirror(roots, mirror, {
        path: earlier?.path ?? "",
        image: earlier?.image ?? null,
        replacing: {
          backup: isEmpty && killed !== null ? killed.backup : backup,
          work,
        },
      });
      // Only now, because a receipt that names a work folder without its copy says that the copy is in place.
      if (
        killed !== null &&
        samePath(path.dirname(killed.work), path.dirname(mirror.target)) &&
        path.basename(killed.work).startsWith(STAGED)
      ) {
        removeWork(killed.work, warn);
      }
      try {
        if (isOldPluginLink(mirror.target)) fs.unlinkSync(mirror.target);
        for (const [from, planned] of copies) {
          if (fs.existsSync(from)) {
            unchangedCopy(from, planned);
            moveCopy(
              from,
              planned,
              path.join(backup, path.basename(from)),
              held,
              warn,
            );
          }
        }
        recordMoves();
        placeable();
        whileHeld(
          () => {
            fs.renameSync(staged, mirror.target);
          },
          placeable,
          held,
        );
      } catch (error) {
        try {
          for (const [from, planned] of copies) {
            const saved = path.join(backup, path.basename(from));
            if (!fs.existsSync(saved)) {
              continue;
            }
            let reason = "its place in the home is taken";
            if (!fs.existsSync(from)) {
              try {
                // A copy across file systems that stopped part-way left part of one under this name.
                unchangedCopy(saved, planned);
                moveCopy(saved, planned, from, held, warn);
                continue;
              } catch (failure) {
                reason = failureText(failure);
              }
            }
            warn(
              `Account home copy left in the sync backup: ${saved}, from ${from}: ${reason}`,
            );
          }
        } finally {
          recordMoves();
        }
        throw error;
      }
      if (!same(image(mirror.target), record.image)) {
        throw new ConcurrentEditError({
          problem: `Account home copy failed verification: ${mirror.target}`,
          step: STEPS.moveAside(mirror.target),
        });
      }
      // Before the work folder goes, whose missing copy is the proof that the new one was placed.
      saveMirror(roots, mirror, { path: mirror.target, image: record.image });
    } finally {
      removeWork(work, warn);
    }
    files.changed.push(mirror.target);
  }
}
