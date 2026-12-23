import * as fs from "node:fs";
import * as path from "node:path";
import { writeAtomicFileSync } from "@dotfiles/platform";
import { Option, Schema } from "effect";
import { folderTime, isWslHost } from "../host-state.ts";
import type { DeviceRoots } from "../host-state.ts";
import {
  OLD_PLUGINS,
  isDirectory,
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
  /** The folder was edited or is unknown. The sync has said so and leaves it. */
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
  /** Whether the loaded folder still holds every byte that the receipt accepted. */
  readonly complete: () => boolean;
  /** Whether another version folder holds what the receipt recorded for it. */
  readonly known: (version: string) => boolean;
}

function isFolder(where: string): boolean {
  return fs.lstatSync(where, { throwIfNoEntry: false })?.isDirectory() === true;
}

function subfolders(folder: string): ReadonlyArray<string> {
  return isDirectory(folder)
    ? fs
        .readdirSync(folder, { withFileTypes: true })
        .filter((entry) => entry.isDirectory())
        .map((entry) => entry.name)
    : [];
}

function versionsIn(plugin: string): ReadonlyArray<string> {
  return subfolders(plugin)
    .filter((name) => !name.startsWith("."))
    .map((name) => path.join(plugin, name));
}

// The sync names a folder before it copies the files, so a session can still have begun on the older one after that.
const COPY_MS = 10 * 60_000;

/** The processes that began before the next version took over from this one. */
function users(
  version: string,
  running: ReadonlyMap<string, CodexProcess>,
): ReadonlyArray<string> {
  const own = folderTime(path.basename(version)) ?? -Infinity;
  const replaced = Math.min(
    ...versionsIn(path.dirname(version))
      .map((other) => folderTime(path.basename(other)) ?? -Infinity)
      .filter((time) => time > own),
  );
  return [...running].flatMap(([id, { started }]) =>
    started === null || started < replaced + COPY_MS ? [id] : [],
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
 * `codex plugin add`, which deletes the old folders. So each one is copied into its record first, and a link to the copy
 * takes its place afterwards. It has to be a link: Codex picks the version to load among folders alone, and deletes an old
 * folder that is put back.
 *
 * Windows keeps and removes none, because no test has shown how Codex treats such a link there. */
export class OldPlugins {
  private readonly roots: DeviceRoots;
  private readonly options: OldPluginsOptions;
  private saidUnlisted = false;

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
    for (const name of subfolders(this.store)) {
      if (name.startsWith(".")) this.remove(path.join(this.store, name));
    }
    // Codex refuses to install a version whose place such a link holds.
    for (const link of this.lostLinks()) fs.rmSync(link, { force: true });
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

  /** The links whose copy is gone, as after someone deleted the copies by hand. */
  private lostLinks(): ReadonlyArray<string> {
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
            )
            .filter((link) => isOldPluginLink(link) && !fs.existsSync(link));
        } catch (error) {
          this.options.warn(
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
    this.options.warn(
      `Old Codex plugin folders take ${megabytes.toFixed(1)} MB and are up to ${String(days)} days old. They go once these Codex processes have ended: ${[...processes].join(", ")}`,
    );
  }

  private entryOf(version: string): string {
    return path.join(
      this.store,
      new Bun.CryptoHasher("sha256").update(version).digest("hex"),
    );
  }

  private read(entry: string): Kept {
    const kept = Option.getOrNull(
      decodeKept(fs.readFileSync(path.join(entry, "kept.json"), "utf8")),
    );
    if (kept === null) throw new Error("its kept.json is not readable");
    return kept;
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
        fs.existsSync(entry) && !isDirectory(path.join(entry, "tree"))
          ? this.read(entry)
          : null;
      this.publish(
        {
          schema: 1,
          path: version,
          processes: recorded?.left ? null : (recorded?.processes ?? null),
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
      // A record with a copy is about an earlier folder of that name.
      if (fs.existsSync(entry) && !isDirectory(path.join(entry, "tree")))
        return;
      this.publish({
        schema: 1,
        path: version,
        processes: users(version, running),
      });
    } catch (error) {
      this.options.warn(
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
    for (const name of subfolders(this.store)) {
      if (name.startsWith(".")) continue;
      const entry = path.join(this.store, name);
      const tree = path.join(entry, "tree");
      try {
        const kept = this.read(entry);
        if (!wanted(kept.path)) continue;
        const copied = isDirectory(tree);
        const plugin = plugins.find(
          ({ loaded }) => path.dirname(loaded) === path.dirname(kept.path),
        );
        if (
          copied
            ? !this.link(kept.path, tree)
            : !isFolder(kept.path) || plugin?.loaded === kept.path
        ) {
          this.discard(entry);
          continue;
        }
        if (kept.left || running === null) continue;
        const left = (kept.processes ?? [...running.keys()]).filter((id) =>
          running.has(id),
        );
        if (left.length === 0) {
          if (copied) {
            if (isLinked(kept.path)) fs.unlinkSync(kept.path);
            this.discard(entry);
          } else if (plugin !== undefined) {
            this.retire(plugin, kept, entry);
          }
          continue;
        }
        if (kept.processes === null) {
          this.write(entry, { ...kept, processes: left });
        }
        held.push({
          entry,
          folder: copied ? tree : kept.path,
          processes: left.map(
            (id) =>
              `PID ${id.split(":")[0] ?? ""} (${running.get(id)?.program ?? ""})`,
          ),
        });
      } catch (error) {
        this.options.warn(
          `Old plugin folder left as it is: ${entry}: ${failureText(error)}`,
        );
      }
    }
    return held;
  }

  private retire(plugin: LoadedPlugin, kept: Kept, entry: string): void {
    if (!plugin.complete()) return;
    if (!plugin.known(kept.path)) {
      this.write(entry, { ...kept, left: true });
      this.options.warn(
        `Old plugin folder left in place, because it doesn't hold what a sync put there: ${kept.path}`,
      );
      return;
    }
    // Moved out in one step, so that Codex sees all of the folder or none.
    const gone = path.join(this.store, `.old-${path.basename(entry)}`);
    fs.rmSync(gone, { recursive: true, force: true });
    fs.renameSync(kept.path, gone);
    this.discard(entry);
    this.remove(gone);
  }

  private running(): ReadonlyMap<string, CodexProcess> | null {
    try {
      return (this.options.processes ?? codexProcesses)();
    } catch (error) {
      if (!this.saidUnlisted) {
        this.options.warn(
          `Old plugin folders kept, because the running Codex sessions could not be listed: ${failureText(error)}`,
        );
      }
      this.saidUnlisted = true;
      return null;
    }
  }

  /** False where something else holds the path, such as the same version installed again. */
  private link(version: string, tree: string): boolean {
    if (isLinked(version)) return fs.readlinkSync(version) === tree;
    if (fs.existsSync(version)) return false;
    // Without its plugin's folder, the plugin was uninstalled.
    if (isDirectory(path.dirname(version))) fs.symlinkSync(tree, version);
    return true;
  }

  private write(entry: string, kept: Kept): void {
    writeAtomicFileSync(
      path.join(entry, "kept.json"),
      `${JSON.stringify(kept)}\n`,
      { mode: 0o600 },
    );
  }

  // Renamed first, so that a removal stopped part-way leaves a folder that the next sweep removes.
  private discard(entry: string): void {
    if (!fs.existsSync(entry)) return;
    const gone = path.join(
      path.dirname(entry),
      `.gone-${path.basename(entry)}`,
    );
    fs.rmSync(gone, { recursive: true, force: true });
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
