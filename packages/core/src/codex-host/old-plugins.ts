import * as fs from "node:fs";
import * as path from "node:path";
import { writeAtomicFileSync } from "@dotfiles/platform";
import { Option, Schema } from "effect";
import { jsonText } from "@dotfiles/platform/json";
import { folderTime, isWslHost } from "../host-state.ts";
import type { DeviceRoots } from "../host-state.ts";
import {
  OLD_PLUGINS,
  codexVersionImage,
  imageDigest,
  isDirectory,
  isFile,
  isLinked,
  isOldPluginLink,
} from "../installed-image.ts";
import { errorCodeOf, stagingFolder } from "../portable.ts";
import { copyTree, failureText } from "../sync-files.ts";

export interface CodexProcess {
  readonly program: string;
  /** In milliseconds since the epoch, or null where the machine's clock can't say. */
  readonly started: number | null;
}

/** The Codex processes that run now, whatever home they use, each under its PID and start, so that a reused PID is
 * another process. Throws where they cannot be listed. */
export type CodexProcesses = () => ReadonlyMap<string, CodexProcess>;

// The program, the desktop app, and the release binary's name, which Linux cuts to 15 characters.
const CODEX = /^codex(?:-(?:x86_64|aarch64).*)?$/iu;

function includingThisOne(pids: ReadonlyArray<string>, source: string): void {
  if (!pids.includes(String(process.pid))) {
    throw new Error(`${source} left out the process that asked`);
  }
}

// Linux counts a process's start in hundredths of a second since the machine started.
function machineStart(procRoot: string): number {
  const line = fs.readFileSync(path.join(procRoot, "stat"), "utf8");
  return Number(/^btime (\d+)$/mu.exec(line)?.[1]) * 1000;
}

/** On WSL the clock can jump forward when the PC wakes, which makes a start look later than it was. */
export function linuxCodexProcesses(
  procRoot = "/proc",
  wsl = isWslHost(),
): ReadonlyMap<string, CodexProcess> {
  // The /proc of a sandbox starts with the sandbox's own launcher and hides every process outside.
  const init = fs.readFileSync(path.join(procRoot, "1", "cmdline"), "utf8");
  if (!["init", "systemd"].includes(path.basename(init.split("\0")[0] ?? ""))) {
    throw new Error(`${procRoot} does not show this machine's processes`);
  }
  const pids = fs.readdirSync(procRoot).filter((name) => /^\d+$/u.test(name));
  includingThisOne(pids, procRoot);
  const booted = wsl ? Number.NaN : machineStart(procRoot);
  const found = new Map<string, CodexProcess>();
  for (const pid of pids) {
    let stat: string;
    try {
      stat = fs.readFileSync(path.join(procRoot, pid, "stat"), "utf8");
    } catch (error) {
      if (["ENOENT", "ESRCH"].includes(errorCodeOf(error))) continue;
      throw error;
    }
    const nameEnd = stat.lastIndexOf(")");
    const name = stat.slice(stat.indexOf("(") + 1, nameEnd);
    const fields = stat
      .slice(nameEnd + 1)
      .trim()
      .split(/\s+/u);
    if (CODEX.test(name) && fields[0] !== "Z") {
      const started = booted + Number(fields[19]) * 10;
      found.set(`${pid}:${fields[19] ?? ""}`, {
        program: name,
        started: Number.isNaN(started) ? null : started,
      });
    }
  }
  return found;
}

const PS = ["/bin/ps", "-axww", "-o", "pid=,lstart=,comm="];

export function macCodexProcesses(
  command: ReadonlyArray<string> = PS,
): ReadonlyMap<string, CodexProcess> {
  const result = Bun.spawnSync([...command], {
    env: { LC_ALL: "C", TZ: "UTC" },
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
    timeout: 15_000,
  });
  if (result.exitCode !== 0) {
    throw new Error(
      result.exitedDueToTimeout === true
        ? "ps timed out after 15 seconds"
        : `ps failed: ${result.stderr.toString().trim()}`,
    );
  }
  const rows = [
    ...result.stdout
      .toString()
      .matchAll(
        /^\s*(\d+)\s+(\w+\s+\w+\s+\d+\s+[\d:]+\s+\d{4})\s+(.+?)\s*$/gmu,
      ),
  ];
  includingThisOne(
    rows.map(([, pid = ""]) => pid),
    "ps",
  );
  return new Map(
    rows
      .filter(([, , , program = ""]) =>
        CODEX.test(path.posix.basename(program)),
      )
      .map(([, pid = "", start = "", program = ""]) => {
        const started = Date.parse(`${start} UTC`);
        return [
          `${pid}:${start.replace(/\s+/gu, " ")}`,
          { program, started: Number.isNaN(started) ? null : started },
        ];
      }),
  );
}

function codexProcesses(): ReadonlyMap<string, CodexProcess> {
  return process.platform === "darwin"
    ? macCodexProcesses()
    : linuxCodexProcesses();
}

const KeptSchema = Schema.Struct({
  schema: Schema.Literal(1),
  /** The version folder that the record is about. */
  path: Schema.String,
  /** The Codex processes that can need it, or null until they were listed. */
  processes: Schema.NullOr(Schema.Array(Schema.String)),
  /** The name of the folder that took over from it, or null without one. Records of an earlier engine lack it. */
  next: Schema.optional(Schema.NullOr(Schema.String)),
  /** Digest of a hook-bearing folder put back as a real directory, so a sweep can retire it in any home once unused. */
  restored: Schema.optional(Schema.String),
  /** The folder was edited or is unknown. The sync has said so, and leaves it until it holds the recorded content. */
  left: Schema.optional(Schema.Literal(true)),
});
type Kept = typeof KeptSchema.Type;

const decodeKept = Schema.decodeUnknownOption(
  Schema.fromJsonString(KeptSchema),
  { onExcessProperty: "error" },
);

/** A Codex plugin whose receipt and Codex name the same folder. */
export interface LoadedPlugin {
  readonly loaded: string;
  /** Whether this sync is about to install it anew, and so backs up each folder of it that isn't known. */
  readonly changing?: boolean;
  /** Whether the loaded folder still holds every byte that the receipt accepted. */
  readonly complete: () => boolean;
  /** Whether another version folder holds what the receipt recorded for it. */
  readonly known: (version: string) => boolean;
}

// The names that the sync gives in its store: an entry, what a stopped copy or removal left, and an old folder that it
// took out of the cache and couldn't put back.
const ENTRY = /^[0-9a-f]{64}$/u;
const LEFTOVER = /^\.(?:new-[a-z0-9_]{8}|(?:gone|old)-[0-9a-f]{64})$/u;
const CACHE_LEFTOVER = /^\.(?:old-[0-9a-f]{64}|restore-[a-z0-9_]{8})$/u;
const STRANDED = /^edited-[0-9a-f]{64}-\d+$/u;

function isFolder(where: string): boolean {
  return !isLinked(where) && isDirectory(where);
}

function subfolders(folder: string): ReadonlyArray<string> {
  return isDirectory(folder)
    ? fs
        .readdirSync(folder, { withFileTypes: true })
        .filter((entry) => entry.isDirectory())
        .map((entry) => entry.name)
    : [];
}

function digestOf(folder: string): string | null {
  try {
    return imageDigest(codexVersionImage(folder));
  } catch {
    return null;
  }
}

function versionsIn(plugin: string): ReadonlyArray<string> {
  return subfolders(plugin)
    .filter((name) => !name.startsWith("."))
    .map((name) => path.join(plugin, name));
}

// The sync names a folder before it copies the files, so a session can still have begun on the older one after that.
const COPY_MS = 10 * 60_000;

const SEMVER_BUILD = /^(\d+)\.(\d+)\.(\d+)(?:\+([A-Za-z0-9.-]+))?$/u;

/** True only when Codex's cache picker loads `newer` over `older` and leaves `older` on disk. */
export function codexOutranks(newer: string, older: string): boolean {
  const a = SEMVER_BUILD.exec(newer);
  const b = SEMVER_BUILD.exec(older);
  if (a === null || b === null) return false;
  for (let i = 1; i <= 3; i += 1) {
    const diff = Number(a[i]) - Number(b[i]);
    if (diff !== 0) return diff > 0;
  }
  const buildA = a[4] ?? "";
  const buildB = b[4] ?? "";
  return buildA !== "" && buildA > buildB;
}

function compareVersions(a: string, b: string): number {
  if (codexOutranks(a, b)) return 1;
  if (codexOutranks(b, a)) return -1;
  return 0;
}

function hasHooks(folder: string): boolean {
  return isFile(path.join(folder, "hooks", "hooks.json"));
}

function outrankingSibling(version: string): string | null {
  const own = path.basename(version);
  const higher = versionsIn(path.dirname(version))
    .map((other) => path.basename(other))
    .filter((name) => codexOutranks(name, own))
    .sort(compareVersions);
  return higher[0] ?? null;
}

/** The name of the folder that took over from this one. */
function successor(version: string): string | null {
  const own = folderTime(path.basename(version)) ?? -Infinity;
  const [next] = versionsIn(path.dirname(version))
    .map((other) => path.basename(other))
    .map((name) => ({ name, time: folderTime(name) ?? -Infinity }))
    .filter(({ time }) => time > own)
    .sort((a, b) => a.time - b.time);
  return next?.name ?? null;
}

function nextVersion(version: string): string | null {
  return outrankingSibling(version) ?? successor(version);
}

/** The processes that began before the next version took over. */
function users(
  next: string | null,
  running: ReadonlyMap<string, CodexProcess>,
): ReadonlyArray<string> {
  const replaced = folderTime(next ?? "") ?? Infinity;
  // A start in the future comes from a clock that was wrong, so it says nothing.
  const now = Date.now();
  return [...running].flatMap(([id, { started }]) =>
    started === null || started > now || started < replaced + COPY_MS
      ? [id]
      : [],
  );
}

const DAY_MS = 86_400_000;
const REMARK_DAYS = 3;

function bytesIn(folder: string): number {
  return fs
    .readdirSync(folder, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => fs.statSync(path.join(entry.parentPath, entry.name)).size)
    .reduce((sum, size) => sum + size, 0);
}

interface Held {
  readonly entry: string;
  readonly folder: string;
  readonly processes: ReadonlyArray<string>;
}

export interface OldPluginsOptions {
  readonly warn: (line: string) => void;
  /** The account homes, whose links the sweep checks as well. */
  readonly homes?: ReadonlyArray<string> | undefined;
  readonly processes?: CodexProcesses | undefined;
}

/** Keeps each old version folder of a Codex plugin while a Codex session that began on it runs, and then removes it.
 *
 * A session lists its skills by path when it starts and opens each file only when it needs it. CODEX_HOME/dotfiles/
 * old-plugins holds a record for each old folder, with the Codex processes that can need it. The folder goes once none of
 * them runs. A later session, and a resumed one, gets a new list.
 *
 * Under a new content of the same version, the old folder stays where it is. For a new version the sync runs
 * `codex plugin add`, which deletes the old folders. So each one is copied into its record first. Afterwards, a
 * hook-bearing plugin whose new version outranks the old one gets its folder back as a real directory (Codex's hook
 * verifier rejects a symlinked plugin root), while non-hook plugins, downgrades and non-semver versions get a link to
 * the copy so Codex neither picks nor deletes the old folder.
 *
 * Windows keeps and removes none, because no test has shown how Codex treats such a link there. */
export class OldPlugins {
  private readonly roots: DeviceRoots;
  private readonly options: OldPluginsOptions;
  private readonly said = new Set<string>();

  constructor(roots: DeviceRoots, options: OldPluginsOptions) {
    this.roots = roots;
    this.options = options;
  }

  private get store(): string {
    return path.join(this.roots.codexHome, OLD_PLUGINS);
  }

  /** Run what deletes the versions in these plugin folders. A run killed part-way leaves copies that the next sweep
   * puts in place. */
  replacing(plugins: ReadonlyArray<string>, run: () => void): void {
    if (process.platform === "win32" || plugins.length === 0) {
      run();
      return;
    }
    this.repairRecords();
    const before = this.running();
    if (before?.size !== 0) {
      for (const version of plugins.flatMap(versionsIn)) this.copy(version);
    }
    try {
      run();
    } finally {
      // Listed again, because a session can have begun since.
      this.settle(
        (version) => plugins.includes(path.dirname(version)),
        before && this.running(),
      );
    }
  }

  /** Put back what a stopped update left out, record the old folders of these plugins, and remove what no session needs
   * any more. */
  sweep(plugins: ReadonlyArray<LoadedPlugin> = []): void {
    if (process.platform === "win32") return;
    for (const folder of this.leftovers()) {
      const name = path.basename(folder);
      const entry = path.join(this.store, name.slice(".old-".length));
      // Its record goes only once the folder was compared, so this one can hold an edit.
      if (name.startsWith(".old-") && fs.existsSync(entry)) {
        const copied = isDirectory(path.join(entry, "tree"));
        this.putBack(folder, copied ? undefined : this.readable(entry)?.path);
      } else {
        this.remove(folder);
      }
    }
    this.repairRecords();
    // Codex refuses to install a version whose place such a link holds.
    for (const link of this.lostLinks()) {
      try {
        fs.rmSync(link, { force: true });
      } catch (error) {
        this.warnOnce(
          link,
          `Link to a deleted plugin copy not removed: ${link}: ${failureText(error)}`,
        );
      }
    }
    const old = plugins.flatMap(({ loaded }) =>
      versionsIn(path.dirname(loaded)).filter((version) => version !== loaded),
    );
    if (old.length === 0 && subfolders(this.store).length === 0) return;
    const running = this.running();
    if (running !== null) {
      for (const version of old) this.record(version, running);
    }
    const held = this.settle(() => true, running, plugins);
    try {
      this.remark(held);
    } catch (error) {
      this.options.warn(
        `Old plugin folders not measured: ${failureText(error)}`,
      );
    }
  }

  private leftovers(): ReadonlyArray<string> {
    const inStore = subfolders(this.store)
      .filter((name) => LEFTOVER.test(name))
      .map((name) => path.join(this.store, name));
    const inCaches = this.cached().filter(
      (folder) =>
        isFolder(folder) && CACHE_LEFTOVER.test(path.basename(folder)),
    );
    return [...inStore, ...inCaches];
  }

  /** One warning for each subject, because a sync looks at the old folders more than once. */
  private warnOnce(subject: string, line: string): void {
    if (!this.said.has(subject)) this.options.warn(line);
    this.said.add(subject);
  }

  /** Write each unreadable record again, for every process that runs. An entry is named by the hash of its folder's path,
   * so the folder or link in the cache tells which one it is. */
  private repairRecords(): void {
    const broken = subfolders(this.store)
      .filter((name) => ENTRY.test(name))
      .map((name) => path.join(this.store, name))
      .filter((entry) => this.readable(entry) === null);
    if (broken.length === 0) return;
    const versions = new Map(
      this.cached().map((version) => [this.entryOf(version), version]),
    );
    for (const entry of broken) {
      const version = versions.get(entry);
      try {
        if (version !== undefined) {
          this.write(entry, { schema: 1, path: version, processes: null });
        } else if (!isDirectory(path.join(entry, "tree"))) {
          this.discard(entry);
        }
      } catch (error) {
        this.warnOnce(
          entry,
          `Old plugin folder left as it is: ${entry}: ${failureText(error)}`,
        );
      }
    }
  }

  /** The links whose copy is gone, as after someone deleted the copies by hand. */
  private lostLinks(): ReadonlyArray<string> {
    return this.cached().filter(
      (link) => isOldPluginLink(link) && !fs.existsSync(link),
    );
  }

  /** Every version folder in the plugin caches, and every link in the place of one. */
  private cached(): ReadonlyArray<string> {
    return [this.roots.codexHome, ...(this.options.homes ?? [])].flatMap(
      (home) => {
        const cache = path.join(home, "plugins", "cache");
        try {
          return subfolders(cache)
            .map((marketplace) => path.join(cache, marketplace))
            .flatMap((folder) =>
              subfolders(folder).map((name) => path.join(folder, name)),
            )
            .flatMap((plugin) =>
              fs.readdirSync(plugin).map((name) => path.join(plugin, name)),
            );
        } catch (error) {
          this.warnOnce(
            cache,
            `Old plugin links not checked: ${cache}: ${failureText(error)}`,
          );
          return [];
        }
      },
    );
  }

  private remark(held: ReadonlyArray<Held>): void {
    // The record is last written when its update ends.
    const old = held
      .map((item) => {
        const { mtimeMs } = fs.statSync(path.join(item.entry, "kept.json"));
        return { ...item, days: Math.floor((Date.now() - mtimeMs) / DAY_MS) };
      })
      .filter(({ days }) => days >= REMARK_DAYS);
    if (old.length === 0) return;
    const megabytes = old
      .map(({ folder }) => bytesIn(folder) / 1e6)
      .reduce((sum, size) => sum + size, 0);
    const days = Math.max(...old.map((item) => item.days));
    const processes = new Set(old.flatMap((item) => item.processes));
    this.warnOnce(
      "size",
      `Old Codex plugin folders take ${megabytes.toFixed(1)} MB and are up to ${String(days)} days old. They go once these Codex processes have ended: ${[...processes].join(", ")}`,
    );
  }

  private entryOf(version: string): string {
    return path.join(
      this.store,
      new Bun.CryptoHasher("sha256").update(version).digest("hex"),
    );
  }

  private readable(entry: string): Kept | null {
    try {
      return Option.getOrNull(
        decodeKept(fs.readFileSync(path.join(entry, "kept.json"), "utf8")),
      );
    } catch {
      return null;
    }
  }

  /** Write a record in one move, with a copy of the folder for one that Codex is about to delete. */
  private publish(kept: Kept, copyOf?: string): void {
    fs.mkdirSync(this.store, { recursive: true, mode: 0o700 });
    const work = stagingFolder(".new-", this.store);
    try {
      if (copyOf !== undefined) copyTree(copyOf, path.join(work, "tree"));
      this.write(work, kept);
      const entry = this.entryOf(kept.path);
      this.discard(entry);
      fs.renameSync(work, entry);
    } catch (error) {
      this.remove(work);
      throw error;
    }
  }

  private copy(version: string): void {
    try {
      // Processes that began after the folder was replaced don't need it, whatever takes its place now.
      const entry = this.entryOf(version);
      const recorded =
        !isDirectory(path.join(entry, "tree")) && this.readable(entry);
      this.publish(
        {
          schema: 1,
          path: version,
          processes:
            recorded &&
            !recorded.left &&
            // Without a name, nothing tells whether Codex loaded this folder again.
            recorded.next !== null &&
            recorded.next === nextVersion(version)
              ? recorded.processes
              : null,
        },
        version,
      );
    } catch (error) {
      this.options.warn(
        `Old plugin folder not kept for running Codex sessions: ${version}: ${failureText(error)}`,
      );
    }
  }

  private record(
    version: string,
    running: ReadonlyMap<string, CodexProcess>,
  ): void {
    const entry = this.entryOf(version);
    try {
      const next = nextVersion(version);
      const processes = users(next, running);
      // A record with a copy is about an earlier folder of that name.
      if (!fs.existsSync(entry) || isDirectory(path.join(entry, "tree"))) {
        this.publish({ schema: 1, path: version, processes, next });
        return;
      }
      const kept = this.readable(entry);
      if (kept === null || kept.next === next) return;
      // Codex can have loaded this folder again once the one that took over was gone, as after an edit that a sync moved
      // to the backup. The ones already listed stay, because a start time can fit no longer.
      this.write(entry, {
        ...kept,
        processes: kept.processes && [
          ...new Set([...kept.processes, ...processes]),
        ],
        next,
      });
    } catch (error) {
      this.warnOnce(
        version,
        `Old plugin folder left as it is: ${version}: ${failureText(error)}`,
      );
    }
  }

  private settle(
    wanted: (version: string) => boolean,
    running: ReadonlyMap<string, CodexProcess> | null,
    plugins: ReadonlyArray<LoadedPlugin> = [],
  ): ReadonlyArray<Held> {
    const held: Array<Held> = [];
    const entries = subfolders(this.store)
      .filter((name) => !LEFTOVER.test(name))
      .map((name) => {
        const entry = path.join(this.store, name);
        const base = ENTRY.test(name)
          ? path.basename(this.readable(entry)?.path ?? "")
          : "";
        return { name, entry, base };
      })
      .sort((a, b) => compareVersions(b.base, a.base));
    for (const { name, entry } of entries) {
      const tree = path.join(entry, "tree");
      try {
        if (!ENTRY.test(name)) {
          throw new Error(
            `${STRANDED.test(name) ? "a sync took it out of the plugin cache and couldn't put it back, so it can hold an edit" : "no sync put it there"}. To end this message, move it somewhere else`,
          );
        }
        const read = this.readable(entry);
        if (read === null) {
          throw new Error(
            "its kept.json is not readable, and no folder or link in a plugin cache belongs to it. To end this message, delete that folder once no Codex runs",
          );
        }
        let kept: Kept = read;
        if (!wanted(kept.path)) continue;
        let copied = isDirectory(tree);
        if (
          copied &&
          kept.restored !== undefined &&
          isFolder(kept.path) &&
          digestOf(kept.path) === kept.restored
        ) {
          this.remove(tree);
          copied = false;
        }
        const plugin = plugins.find(
          ({ loaded }) => path.dirname(loaded) === path.dirname(kept.path),
        );
        const left =
          running === null
            ? null
            : (kept.processes ?? [...running.keys()]).filter((id) =>
                running.has(id),
              );
        if (copied) {
          if (!this.available(kept.path, tree)) {
            this.discard(entry);
            continue;
          }
          if (left !== null && left.length === 0) {
            if (isLinked(kept.path)) fs.unlinkSync(kept.path);
            this.discard(entry);
            continue;
          }
          const next = hasHooks(tree) ? outrankingSibling(kept.path) : null;
          const digest = next === null ? null : digestOf(tree);
          if (
            next !== null &&
            digest !== null &&
            isDirectory(path.dirname(kept.path))
          ) {
            const updated: Kept = {
              schema: 1,
              path: kept.path,
              processes: left ?? kept.processes,
              next,
              restored: digest,
            };
            this.write(entry, updated);
            if (this.moveBack(tree, kept.path, digest)) {
              copied = false;
              kept = updated;
            } else {
              this.write(entry, kept);
            }
          } else {
            this.link(kept.path, tree);
          }
        } else if (
          !isFolder(kept.path) ||
          plugin?.loaded === kept.path ||
          (kept.restored !== undefined && outrankingSibling(kept.path) === null)
        ) {
          this.discard(entry);
          continue;
        }
        if (running === null || left === null) continue;
        if (left.length === 0) {
          if (kept.restored !== undefined || plugin !== undefined) {
            this.retire(plugin ?? null, kept, entry);
          }
          continue;
        }
        if (kept.processes === null) {
          this.write(entry, { ...kept, processes: left });
        }
        // A folder left in place doesn't go with them.
        if (kept.left) continue;
        held.push({
          entry,
          folder: copied ? tree : kept.path,
          processes: left.map(
            (id) =>
              `PID ${id.split(":")[0] ?? ""} (${running.get(id)?.program ?? ""})`,
          ),
        });
      } catch (error) {
        this.warnOnce(
          entry,
          `Old plugin folder left as it is: ${entry}: ${failureText(error)}`,
        );
      }
    }
    return held;
  }

  private retire(plugin: LoadedPlugin | null, kept: Kept, entry: string): void {
    if (plugin !== null && !plugin.complete()) return;
    const before = digestOf(kept.path);
    const verified =
      kept.restored !== undefined
        ? before === kept.restored
        : plugin !== null && plugin.known(kept.path);
    if (verified) {
      // Moved out in one step, so that Codex sees all of the folder or none.
      const moved = this.isolateForRetire(kept.path, entry);
      if (moved === null) return;
      if (before !== null && digestOf(moved) === before) {
        this.passOn(kept.path);
        this.discard(entry);
        this.remove(moved);
        return;
      }
      // An edit was saved since the check.
      this.putBack(moved, kept.path);
    }
    if (kept.left || plugin?.changing) return;
    this.write(entry, { ...kept, processes: [], left: true });
    this.options.warn(
      `Old plugin folder left in place, because it doesn't hold what a sync put there: ${kept.path}`,
    );
  }

  private isolateForRetire(target: string, entry: string): string | null {
    const tag = `.old-${path.basename(entry)}`;
    const gone = path.join(this.store, tag);
    this.remove(gone);
    try {
      fs.renameSync(target, gone);
      return gone;
    } catch (error) {
      if (errorCodeOf(error) !== "EXDEV") {
        this.warnOnce(
          entry,
          `Old plugin folder left as it is: ${entry}: ${failureText(error)}`,
        );
        return null;
      }
    }
    const aside = path.join(path.dirname(target), tag);
    if (isFolder(aside) || isLinked(aside)) {
      this.warnOnce(
        entry,
        `Old plugin folder left as it is: ${entry}: ${aside} already exists`,
      );
      return null;
    }
    try {
      fs.renameSync(target, aside);
      return aside;
    } catch (error) {
      this.warnOnce(
        entry,
        `Old plugin folder left as it is: ${entry}: ${failureText(error)}`,
      );
      return null;
    }
  }

  private moveTree(
    from: string,
    to: string,
    expectedDigest: string | null,
    prefix: string,
  ): boolean {
    try {
      fs.renameSync(from, to);
      return true;
    } catch (error) {
      if (errorCodeOf(error) !== "EXDEV") return false;
    }
    const expected = expectedDigest ?? digestOf(from);
    if (expected === null) return false;
    const work = stagingFolder(prefix, path.dirname(to));
    const staged = path.join(work, "tree");
    let moved = false;
    try {
      copyTree(from, staged);
      if (digestOf(staged) === expected) {
        fs.renameSync(staged, to);
        moved = true;
      }
    } catch {
      return false;
    } finally {
      this.remove(work);
    }
    if (moved) {
      this.remove(from);
      return true;
    }
    return false;
  }

  private moveBack(tree: string, target: string, digest: string): boolean {
    if (isLinked(target)) this.remove(target);
    if (this.moveTree(tree, target, digest, ".restore-")) return true;
    this.link(target, tree);
    return false;
  }

  /** Name the following folder in each record that names this one, which a sweep has just taken out of the cache. Codex had
   * a later one to load all along, so the processes needn't be listed again. */
  private passOn(gone: string): void {
    this.replaceNext(gone, (kept) => ({
      ...kept,
      next: nextVersion(kept.path),
    }));
  }

  /** Call this before a folder goes back into the cache under its name. While it was out, Codex can have loaded the one
   * before it, and the name alone would hide that. So each record that names it lists every process anew. */
  returning(version: string): void {
    this.replaceNext(version, (kept) => ({
      ...kept,
      next: null,
      processes: null,
    }));
  }

  private replaceNext(version: string, change: (kept: Kept) => Kept): void {
    for (const name of subfolders(this.store)) {
      const entry = path.join(this.store, name);
      const kept = ENTRY.test(name) ? this.readable(entry) : null;
      if (
        kept?.next !== path.basename(version) ||
        path.dirname(kept.path) !== path.dirname(version)
      ) {
        continue;
      }
      try {
        this.write(entry, change(kept));
      } catch (error) {
        this.warnOnce(
          entry,
          `Old plugin folder's record not changed: ${entry}: ${failureText(error)}`,
        );
      }
    }
  }

  /** Move a folder back that left the cache, or keep it under a name of its own where its place is taken or gone. The next
   * sweep names that one. */
  private putBack(folder: string, version: string | undefined): void {
    if (version !== undefined) this.returning(version);
    if (
      version !== undefined &&
      this.moveTree(folder, version, null, ".restore-")
    ) {
      return;
    }
    const id = path.basename(folder).slice(".old-".length);
    const stranded = path.join(
      this.store,
      `edited-${id}-${String(Date.now())}`,
    );
    if (!this.moveTree(folder, stranded, null, ".new-")) {
      this.warnOnce(folder, `Old plugin folder left as it is: ${folder}`);
    }
  }

  private running(): ReadonlyMap<string, CodexProcess> | null {
    try {
      return (this.options.processes ?? codexProcesses)();
    } catch (error) {
      this.warnOnce(
        "processes",
        `Old plugin folders kept, because the running Codex sessions could not be listed: ${failureText(error)}`,
      );
      return null;
    }
  }

  /** False where something else holds the path, such as the same version installed again. */
  private available(version: string, tree: string): boolean {
    if (isLinked(version)) return fs.readlinkSync(version) === tree;
    return !fs.existsSync(version);
  }

  private link(version: string, tree: string): boolean {
    if (!this.available(version, tree)) return false;
    // Without its plugin's folder, the plugin was uninstalled.
    if (!isLinked(version) && isDirectory(path.dirname(version))) {
      fs.symlinkSync(tree, version);
    }
    return true;
  }

  private write(entry: string, kept: Kept): void {
    writeAtomicFileSync(path.join(entry, "kept.json"), `${jsonText(kept)}\n`, {
      mode: 0o600,
    });
  }

  // Renamed first, so that a removal stopped part-way leaves a folder that the next sweep removes.
  private discard(entry: string): void {
    if (!fs.existsSync(entry)) return;
    const gone = path.join(
      path.dirname(entry),
      `.gone-${path.basename(entry)}`,
    );
    this.remove(gone);
    fs.renameSync(entry, gone);
    this.remove(gone);
  }

  private remove(folder: string): void {
    try {
      fs.rmSync(folder, { recursive: true, force: true });
    } catch (error) {
      this.options.warn(
        `Old plugin folder not removed: ${folder}: ${failureText(error)}`,
      );
    }
  }
}
