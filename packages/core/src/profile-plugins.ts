// Keep the plugins of the account homes on this device on the copies ~/.codex accepted.
//
// An account home is a separate Codex home that another app keeps, such as each account of the Orca
// desktop app, with its own plugin cache. The private devices/<device list>.toml lists them as
// account_homes. Codex refreshes a plugin there from the catalog, which lacks the install overlay and
// harness adaptation the accepted ~/.codex copy carries, so sync replaces the home's copy of a plugin the
// home already has installed with the accepted ~/.codex copy. It installs nothing new, enables nothing
// and approves no hook. This module is the plan's side: which mirrors a sync would make, and what blocks
// them.
import * as fs from "node:fs";
import * as path from "node:path";
import { Effect } from "effect";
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
import { compareCodeUnits, errorMessage, isPlainRecord } from "./host-state.ts";
import type { DeviceRoots, Note } from "./host-state.ts";
import type { UnreadError } from "./host-observation.ts";
import {
  ABSENT,
  ConcurrentEditError,
  contents,
  image,
  isDirectory,
  pathKey,
  physical,
  same,
  samePath,
  treeEntries,
} from "./installed-image.ts";
import type { Image } from "./installed-image.ts";
import { pythonEquals } from "./python-canonical.ts";
import { BuildError, resolveChildPath } from "./recipe-builder.ts";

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

interface CopyRecord {
  readonly path: string;
  readonly image: unknown;
}

// The image sync last copied into this home for this plugin, if any.
function copied(
  roots: DeviceRoots,
  profile: string,
  subject: string,
): CopyRecord | null {
  const data = contents(receiptPath(roots, profile, subject));
  if (data === null) {
    return null;
  }
  const record: unknown = JSON.parse(new TextDecoder().decode(data));
  if (
    !isPlainRecord(record) ||
    record["schema"] !== 1 ||
    record["profile"] !== profile ||
    record["subject"] !== subject
  ) {
    throw new BuildError({
      message: `Unsupported account home receipt for ${subject} in ${profile}`,
    });
  }
  return {
    path: typeof record["path"] === "string" ? record["path"] : "",
    image: record["image"],
  };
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
      message: `Path leaves its source: ${JSON.stringify(relative)}`,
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
    const catalog: unknown = JSON.parse(new TextDecoder().decode(data));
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

function listed(folder: string, except: string): ReadonlyArray<string> {
  return fs
    .readdirSync(folder)
    .filter((name) => !name.startsWith("."))
    .map((name) => path.join(folder, name))
    .filter((entry) => !samePath(entry, except))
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
    cause: null,
  };
}

// The mirrors this device's account homes need, what blocks them, and notes on plugins left alone.
// accepted(identity) gives the receipt's accepted record of a ~/.codex install, or null while it is
// pending. approved(home) gives the plugin hook keys Codex reports trusted there; null skips the check.
export const inspectProfilePlugins = Effect.fn("inspectProfilePlugins")(
  function* (
    setup: Setup,
    roots: DeviceRoots,
    patterns: ReadonlyArray<string>,
    accepted: (identity: string) => AcceptedRecord | null,
    approved: ApprovedHooks | null,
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
                catch: (error) =>
                  new ConcurrentEditError({ message: errorMessage(error) }),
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
              !pythonEquals(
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
            const actual = image(target);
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
                references.push(image(native));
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
                ...replaced.filter(isDirectory).map((folder) => image(folder)),
              );
              if (!same(actual, ABSENT) && !knownCopy(actual, references)) {
                return yield* new ConcurrentEditError({
                  message: `${target} has files that are in none of the accepted ~/.codex copy, the copy it replaced, the release Codex installs, or the copy sync made; preserved for review`,
                });
              }
              const others = listed(path.dirname(target), target);
              if (same(actual, ABSENT) && others.length === 0) {
                return;
              }
              mirrors.push({
                profile,
                subject: plugin.subject,
                canonical,
                target,
                before: actual,
                superseded: others.map(
                  (other) => [other, image(other)] as const,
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
          Effect.catchDefect((defect) =>
            Effect.fail(
              new ConcurrentEditError({ message: errorMessage(defect) }),
            ),
          ),
          Effect.catchTags({
            UnreadError: blocked("incomplete"),
            ConcurrentEditError: blocked("local-edit"),
          }),
        );
      }
    }
    return { mirrors, differences, notes } satisfies ProfileInspection;
  },
);
