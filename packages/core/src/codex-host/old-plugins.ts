import * as fs from "node:fs";
import * as path from "node:path";
import { writeAtomicFileSync } from "@dotfiles/platform";
import { Option, Schema } from "effect";
import type { DeviceRoots } from "../host-state.ts";
import {
  OLD_PLUGINS,
  isDirectory,
  isLinked,
  isOldPluginLink,
} from "../installed-image.ts";
import { errorCodeOf, stagingFolder } from "../portable.ts";
import { copyTree, failureText } from "../sync-files.ts";

/** The programs of the Codex processes that run now, each under its PID and start, so that a reused PID is another
 * process. Throws where they cannot be listed. */
export type CodexProcesses = () => ReadonlyMap<string, string>;

// The program, the desktop app, and the release binary's name, which Linux cuts to 15 characters.
const CODEX = /^codex(?:-(?:x86_64|aarch64).*)?$/iu;

function includingThisOne(pids: ReadonlyArray<string>, source: string): void {
  if (!pids.includes(String(process.pid))) {
    throw new Error(`${source} left out the process that asked`);
  }
}

export function linuxCodexProcesses(
  procRoot = "/proc",
): ReadonlyMap<string, string> {
  // The /proc of a sandbox starts with the sandbox's own launcher and hides every process outside.
  const init = fs.readFileSync(path.join(procRoot, "1", "cmdline"), "utf8");
  if (!["init", "systemd"].includes(path.basename(init.split("\0")[0] ?? ""))) {
    throw new Error(`${procRoot} does not show this machine's processes`);
  }
  const pids = fs.readdirSync(procRoot).filter((name) => /^\d+$/u.test(name));
  includingThisOne(pids, procRoot);
  const found = new Map<string, string>();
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
      found.set(`${pid}:${fields[19] ?? ""}`, name);
    }
  }
  return found;
}

const PS = ["/bin/ps", "-axww", "-o", "pid=,lstart=,comm="];

export function macCodexProcesses(
  command: ReadonlyArray<string> = PS,
): ReadonlyMap<string, string> {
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
      .map(([, pid = "", start = "", program = ""]) => [
        `${pid}:${start.replace(/\s+/gu, " ")}`,
        program,
      ]),
  );
}

function codexProcesses(): ReadonlyMap<string, string> {
  return process.platform === "darwin"
    ? macCodexProcesses()
    : linuxCodexProcesses();
}

const KeptSchema = Schema.Struct({
  schema: Schema.Literal(1),
  /** The version folder the copy stands in for. */
  path: Schema.String,
  /** The Codex processes that ran once the update was in place, or null until they were listed. */
  processes: Schema.NullOr(Schema.Array(Schema.String)),
});
type Kept = typeof KeptSchema.Type;

const decodeKept = Schema.decodeUnknownOption(
  Schema.fromJsonString(KeptSchema),
  { onExcessProperty: "error" },
);

function storeOf(roots: DeviceRoots): string {
  return path.join(roots.codexHome, OLD_PLUGINS);
}

function subfolders(folder: string): ReadonlyArray<string> {
  return isDirectory(folder)
    ? fs
        .readdirSync(folder, { withFileTypes: true })
        .filter((entry) => entry.isDirectory())
        .map((entry) => entry.name)
    : [];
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
  readonly processes: ReadonlyArray<string>;
}

export interface OldPluginsOptions {
  readonly warn: (line: string) => void;
  /** The account homes, whose links the sweep checks as well. */
  readonly homes?: ReadonlyArray<string> | undefined;
  readonly processes?: CodexProcesses | undefined;
}

/** Keeps the version folders an update replaces for the Codex sessions that began before it.
 *
 * A session lists its skills by path when it starts and opens each file only when it needs it. `codex plugin add`
 * deletes the folders those paths name. So each one is copied to CODEX_HOME/dotfiles/old-plugins first, and a link to
 * the copy takes its place afterwards. It has to be a link: Codex picks the version to load among folders alone, and
 * deletes an old folder that is put back. The copy goes once every Codex process that ran at the update has ended. A
 * later session, and a resumed one, gets a new list.
 *
 * Windows keeps none, because no test has shown how Codex treats such a link there. */
export class OldPlugins {
  private readonly roots: DeviceRoots;
  private readonly options: OldPluginsOptions;

  constructor(roots: DeviceRoots, options: OldPluginsOptions) {
    this.roots = roots;
    this.options = options;
  }

  /** Run what replaces the versions in these plugin folders. A run killed part-way leaves copies that the next sweep
   * puts in place. */
  replacing(plugins: ReadonlyArray<string>, run: () => void): void {
    if (process.platform === "win32" || plugins.length === 0) {
      run();
      return;
    }
    const before = this.running();
    for (const plugin of before?.size === 0 ? [] : plugins) {
      for (const version of subfolders(plugin)) {
        if (!version.startsWith(".")) this.keep(path.join(plugin, version));
      }
    }
    try {
      run();
    } finally {
      // Listed again, because a session can have begun since.
      this.settle(
        (kept) => plugins.includes(path.dirname(kept)),
        before === null ? null : undefined,
      );
    }
  }

  /** Whether a sweep has anything to look at. */
  due(): boolean {
    return (
      subfolders(storeOf(this.roots)).length > 0 || this.lostLinks().length > 0
    );
  }

  /** Put back what a stopped update left out, and remove what no session needs any more. */
  sweep(): void {
    const store = storeOf(this.roots);
    for (const name of subfolders(store)) {
      if (name.startsWith(".")) this.remove(path.join(store, name));
    }
    // Codex refuses to install a version whose place such a link holds.
    for (const link of this.lostLinks()) fs.rmSync(link, { force: true });
    const held = this.settle(() => true);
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
      .map(({ entry, processes }) => {
        const { mtimeMs } = fs.statSync(path.join(entry, "kept.json"));
        const days = Math.floor((Date.now() - mtimeMs) / DAY_MS);
        return { days, entry, processes };
      })
      .filter(({ days }) => days >= REMARK_DAYS);
    if (old.length === 0) return;
    const megabytes = old
      .map(({ entry }) => bytesIn(entry) / 1e6)
      .reduce((sum, size) => sum + size, 0);
    const days = Math.max(...old.map((item) => item.days));
    const processes = new Set(old.flatMap((item) => item.processes));
    this.options.warn(
      `Old Codex plugin folders take ${megabytes.toFixed(1)} MB and are up to ${String(days)} days old. They go once these Codex processes have ended: ${[...processes].join(", ")}`,
    );
  }

  private keep(version: string): void {
    const store = storeOf(this.roots);
    let work: string | null = null;
    try {
      fs.mkdirSync(store, { recursive: true, mode: 0o700 });
      work = stagingFolder(".new-", store);
      copyTree(version, path.join(work, "tree"));
      this.write(work, { schema: 1, path: version, processes: null });
      const entry = path.join(
        store,
        new Bun.CryptoHasher("sha256").update(version).digest("hex"),
      );
      this.discard(entry);
      fs.renameSync(work, entry);
    } catch (error) {
      this.options.warn(
        `Old plugin folder not kept for running Codex sessions: ${version}: ${failureText(error)}`,
      );
      if (work !== null) this.remove(work);
    }
  }

  private settle(
    wanted: (version: string) => boolean,
    listed?: null,
  ): ReadonlyArray<Held> {
    let running: ReadonlyMap<string, string> | null | undefined = listed;
    const held: Array<Held> = [];
    const store = storeOf(this.roots);
    for (const name of subfolders(store)) {
      if (name.startsWith(".")) continue;
      const entry = path.join(store, name);
      try {
        const kept = Option.getOrNull(
          decodeKept(fs.readFileSync(path.join(entry, "kept.json"), "utf8")),
        );
        if (kept === null) throw new Error("its kept.json is not readable");
        if (!wanted(kept.path)) continue;
        if (!this.link(kept.path, path.join(entry, "tree"))) {
          this.discard(entry);
          continue;
        }
        if (running === undefined) running = this.running();
        if (running === null) continue;
        const now = running;
        const left = (kept.processes ?? [...now.keys()]).filter((id) =>
          now.has(id),
        );
        if (left.length === 0) {
          fs.rmSync(kept.path, { force: true });
          this.discard(entry);
          continue;
        }
        if (kept.processes === null) {
          this.write(entry, { ...kept, processes: left });
        }
        held.push({
          entry,
          processes: left.map(
            (id) => `PID ${id.split(":")[0] ?? ""} (${now.get(id) ?? ""})`,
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

  private running(): ReadonlyMap<string, string> | null {
    try {
      return (this.options.processes ?? codexProcesses)();
    } catch (error) {
      this.options.warn(
        `Old plugin folders kept, because the running Codex sessions could not be listed: ${failureText(error)}`,
      );
      return null;
    }
  }

  /** False where something else holds the path, such as the same version installed again, or the copy is gone. */
  private link(version: string, tree: string): boolean {
    if (!isDirectory(tree)) return false;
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
