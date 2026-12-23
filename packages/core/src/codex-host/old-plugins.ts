import * as fs from "node:fs";
import * as path from "node:path";
import { writeAtomicFileSync } from "@dotfiles/platform";
import { Option, Schema } from "effect";
import type { DeviceRoots } from "../host-state.ts";
import { OLD_PLUGINS, isDirectory, isLinked } from "../installed-image.ts";
import { errorCodeOf, stagingFolder } from "../portable.ts";
import { copyTree, failureText } from "../sync-files.ts";

/** The Codex processes that run now, each named by its PID and start, so that a reused PID is another process. Throws
 * where they cannot be listed. */
export type CodexProcesses = () => ReadonlyArray<string>;

// The program, the desktop app, and the release binary's name, which Linux cuts to 15 characters.
const CODEX = /^codex(?:-(?:x86_64|aarch64).*)?$/iu;

export function linuxCodexProcesses(procRoot = "/proc"): ReadonlyArray<string> {
  // The /proc of a sandbox starts with the sandbox's own launcher and hides every process outside.
  const init = fs.readFileSync(path.join(procRoot, "1", "cmdline"), "utf8");
  if (!["init", "systemd"].includes(path.basename(init.split("\0")[0] ?? ""))) {
    throw new Error(`${procRoot} does not show this machine's processes`);
  }
  return fs.readdirSync(procRoot).flatMap((pid) => {
    if (!/^\d+$/u.test(pid)) return [];
    let stat: string;
    try {
      stat = fs.readFileSync(path.join(procRoot, pid, "stat"), "utf8");
    } catch (error) {
      if (["ENOENT", "ESRCH"].includes(errorCodeOf(error))) return [];
      throw error;
    }
    const nameEnd = stat.lastIndexOf(")");
    const name = stat.slice(stat.indexOf("(") + 1, nameEnd);
    const fields = stat
      .slice(nameEnd + 1)
      .trim()
      .split(/\s+/u);
    return CODEX.test(name) && fields[0] !== "Z"
      ? [`${pid}:${fields[19] ?? ""}`]
      : [];
  });
}

const PS = ["/bin/ps", "-axww", "-o", "pid=,lstart=,comm="];

export function macCodexProcesses(
  command: ReadonlyArray<string> = PS,
): ReadonlyArray<string> {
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
  if (rows.length === 0) throw new Error("ps listed no process");
  return rows.flatMap(([, pid = "", start = "", program = ""]) =>
    CODEX.test(path.posix.basename(program))
      ? [`${pid}:${start.replace(/\s+/gu, " ")}`]
      : [],
  );
}

function codexProcesses(): ReadonlyArray<string> {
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

export interface OldPluginsOptions {
  readonly warn: (line: string) => void;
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
    if (process.platform === "win32") {
      run();
      return;
    }
    for (const plugin of plugins) {
      for (const version of subfolders(plugin)) {
        if (!version.startsWith(".")) this.keep(path.join(plugin, version));
      }
    }
    try {
      run();
    } finally {
      this.settle((kept) => plugins.includes(path.dirname(kept)));
    }
  }

  any(): boolean {
    return subfolders(storeOf(this.roots)).length > 0;
  }

  /** Put back what a stopped update left out, and remove what no session needs any more. */
  sweep(): void {
    const store = storeOf(this.roots);
    for (const name of subfolders(store)) {
      if (name.startsWith(".")) this.remove(path.join(store, name));
    }
    this.settle(() => true);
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

  private settle(wanted: (version: string) => boolean): void {
    let running: ReadonlyArray<string> | null | undefined;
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
        const now = new Set(running);
        const left = (kept.processes ?? running).filter((id) => now.has(id));
        if (left.length === 0) {
          fs.rmSync(kept.path, { force: true });
          this.discard(entry);
        } else if (kept.processes === null) {
          this.write(entry, { ...kept, processes: left });
        }
      } catch (error) {
        this.options.warn(
          `Old plugin folder left as it is: ${entry}: ${failureText(error)}`,
        );
      }
    }
  }

  private running(): ReadonlyArray<string> | null {
    try {
      return (this.options.processes ?? codexProcesses)();
    } catch (error) {
      this.options.warn(
        `Old plugin folders kept, because the running Codex sessions could not be listed: ${failureText(error)}`,
      );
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
