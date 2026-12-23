// The version folders that an update replaces, for the Codex sessions that began before it.
import { afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { Effect } from "effect";
import {
  OldPlugins,
  linuxCodexProcesses,
  macCodexProcesses,
} from "../src/codex-host/old-plugins.ts";
import type { CodexProcesses } from "../src/codex-host/old-plugins.ts";
import { applySync, planExitCode } from "../src/index.ts";
import {
  HOST_LAYERS,
  cleanUp,
  fixture,
  installed,
  kitFolder,
  noValidation,
  observe,
  plan,
  read,
  reviseKit,
  running,
  sync,
  tempDir,
  write,
} from "./apply-fixtures.ts";
import type { Fixture } from "./apply-fixtures.ts";

afterEach(cleanUp);

/** `dotfiles sync --apply` with the processes that run now, and the exit code of the plan it ends with. */
async function update(f: Fixture, codexProcesses?: CodexProcesses) {
  const { plan: after } = await Effect.runPromise(
    applySync(f.setup, f.device, await plan(f), {
      configurations: false,
      validate: noValidation,
      validateProposed: noValidation,
      approvedHooks: null,
      observe: () => ({ codex: observe(f) }),
      warn: (line) => {
        f.warnings.push(line);
      },
      codexProcesses: codexProcesses ?? (() => running(f)),
    }).pipe(Effect.provide(HOST_LAYERS)),
  );
  return planExitCode(after);
}

function release(f: Fixture, version: string): void {
  reviseKit(f, { "ordinary.txt": `release ${version}\n` }, version);
}

/** The files a session that starts now lists, each with what it holds. */
function listing(folder: string | null): ReadonlyMap<string, string> {
  if (folder === null) throw new Error("the plugin is not installed");
  return new Map(
    fs
      .readdirSync(folder, { recursive: true, withFileTypes: true })
      .filter((entry) => entry.isFile())
      .map((entry) => path.join(entry.parentPath, entry.name))
      .map((file) => [file, read(file)]),
  );
}

/** Those of the listed files that no longer open with what they held. */
function lost(listed: ReadonlyMap<string, string>): ReadonlyArray<string> {
  return [...listed].flatMap(([file, text]) =>
    fs.existsSync(file) && read(file) === text ? [] : [file],
  );
}

function store(f: Fixture): ReadonlyArray<string> {
  const folder = path.join(f.roots.codexHome, "dotfiles", "old-plugins");
  return fs.existsSync(folder) ? fs.readdirSync(folder) : [];
}

function links(folder: string): ReadonlyArray<string> {
  return fs
    .readdirSync(folder, { withFileTypes: true })
    .filter((entry) => entry.isSymbolicLink())
    .map((entry) => path.join(folder, entry.name));
}

async function installedKit(version: string): Promise<Fixture> {
  const f = fixture();
  release(f, version);
  await sync(f);
  return f;
}

describe.skipIf(process.platform === "win32")(
  "the version folder that an update replaces",
  () => {
    test.each([
      ["an upgrade", "1.0.0", "2.0.0"],
      ["a downgrade", "2.0.0", "1.0.0"],
    ])(
      "%s keeps every listed file for a running session, and Codex loads the release",
      async (_name, before, after) => {
        const f = await installedKit(before);
        const session = listing(installed(f));
        expect(session.size).toBeGreaterThan(2);
        f.codexProcesses = ["10:1"];

        release(f, after);
        expect(await update(f)).toBe(0);

        expect(lost(session)).toEqual([]);
        expect(path.basename(installed(f) ?? "")).toStartWith(after);
        expect(read(path.join(installed(f) ?? "", "ordinary.txt"))).toBe(
          `release ${after}\n`,
        );

        // Another program can get the same PID, and a session that starts now lists the release.
        f.codexProcesses = ["10:2", "11:3"];
        expect(await update(f)).toBe(0);
        expect(lost(session)).toEqual([...session.keys()]);
        expect(store(f)).toEqual([]);
        expect(
          fs
            .readdirSync(kitFolder(f))
            .filter((name) => name.startsWith(before)),
        ).toEqual([]);
        expect(f.warnings).toEqual([]);
      },
    );

    test("each goes when the last session that began before its own update ends", async () => {
      const f = await installedKit("1.0.0");
      const first = listing(installed(f));
      f.codexProcesses = ["10:1"];
      release(f, "2.0.0");
      expect(await update(f)).toBe(0);
      const second = listing(installed(f));
      f.codexProcesses = ["10:1", "20:2"];
      release(f, "3.0.0");
      expect(await update(f)).toBe(0);
      expect([...lost(first), ...lost(second)]).toEqual([]);

      f.codexProcesses = ["20:2"];
      expect(await update(f)).toBe(0);
      expect(lost(first)).toEqual([...first.keys()]);
      expect(lost(second)).toEqual([]);

      f.codexProcesses = [];
      expect(await update(f)).toBe(0);
      expect(lost(second)).toEqual([...second.keys()]);
      expect(store(f)).toEqual([]);
    });

    test("a release that comes back takes its place again", async () => {
      const f = await installedKit("1.0.0");
      const session = listing(installed(f));
      f.codexProcesses = ["10:1"];
      release(f, "2.0.0");
      expect(await update(f)).toBe(0);
      release(f, "1.0.0");
      expect(await update(f)).toBe(0);
      expect(path.basename(installed(f) ?? "")).toStartWith("1.0.0");
      expect(lost(session)).toEqual([]);
      f.codexProcesses = [];
      expect(await update(f)).toBe(0);
      expect(read(path.join(installed(f) ?? "", "ordinary.txt"))).toBe(
        "release 1.0.0\n",
      );
      expect(store(f)).toEqual([]);
    });

    test("comes back with the next sync after an update was killed once Codex had deleted it", async () => {
      const f = await installedKit("1.0.0");
      const session = listing(installed(f));
      f.codexProcesses = ["10:1"];
      release(f, "2.0.0");
      const script = write(
        path.join(f.bin, "killed.ts"),
        `import * as fs from "node:fs";
import * as path from "node:path";
import { DeviceRoots } from ${JSON.stringify(path.resolve(import.meta.dir, "../src/index.ts"))};
import { OldPlugins } from ${JSON.stringify(path.resolve(import.meta.dir, "../src/codex-host/old-plugins.ts"))};
const [home, engine, plugin, source] = process.argv.slice(2);
new OldPlugins(DeviceRoots.current({ home, engine, env: {} }), { warn: console.error, processes: () => new Map([["10:1", "codex"]]) }).replacing([plugin], () => {
  for (const name of fs.readdirSync(plugin)) fs.rmSync(path.join(plugin, name), { recursive: true });
  fs.cpSync(source, path.join(plugin, "2.0.0"), { recursive: true });
  process.kill(process.pid, "SIGKILL");
});
`,
      );
      const child = Bun.spawnSync(
        [
          process.execPath,
          "--no-env-file",
          script,
          f.roots.home,
          f.roots.engine,
          kitFolder(f),
          f.kitSource,
        ],
        { stdout: "pipe", stderr: "pipe" },
      );
      expect([child.signalCode, child.stderr.toString()]).toEqual([
        "SIGKILL",
        "",
      ]);
      expect(lost(session)).toEqual([...session.keys()]);

      expect(await update(f)).toBe(0);
      expect(lost(session)).toEqual([]);
      expect(path.basename(installed(f) ?? "")).toStartWith("2.0.0");
    });

    test("stays while the running sessions cannot be listed, and says why", async () => {
      const f = await installedKit("1.0.0");
      const session = listing(installed(f));
      const unlisted = (): never => {
        throw new Error("ps failed: not permitted");
      };
      release(f, "2.0.0");
      expect(await update(f, unlisted)).toBe(0);
      expect(lost(session)).toEqual([]);
      expect(f.warnings).toEqual([
        "Old plugin folders kept, because the running Codex sessions could not be listed: ps failed: not permitted",
      ]);
      f.codexProcesses = ["10:1"];
      expect(await update(f)).toBe(0);
      f.codexProcesses = [];
      expect(lost(session)).toEqual([]);
      expect(await update(f)).toBe(0);
      expect(lost(session)).toEqual([...session.keys()]);
    });

    test("that cannot be copied stops no update, and is named", async () => {
      const f = await installedKit("1.0.0");
      const old = installed(f) ?? "";
      f.codexProcesses = ["10:1"];
      write(path.join(f.roots.codexHome, "dotfiles", "old-plugins"), "");
      release(f, "2.0.0");
      expect(await update(f)).toBe(0);
      expect(path.basename(installed(f) ?? "")).toStartWith("2.0.0");
      expect(f.warnings.join("\n")).toContain(
        `Old plugin folder not kept for running Codex sessions: ${old}: `,
      );
    });

    test("is not copied when no Codex runs", async () => {
      const f = await installedKit("1.0.0");
      // A copy would fail here, and say so.
      write(path.join(f.roots.codexHome, "dotfiles", "old-plugins"), "");
      release(f, "2.0.0");
      expect(await update(f)).toBe(0);
      expect(f.warnings).toEqual([]);
    });

    test("leaves no link behind when somebody deletes the copies, here and in an account home", async () => {
      const f = await installedKit("1.0.0");
      const home = path.join(f.roots.home, "accounts", "one", "home");
      const cache = path.join(home, "plugins", "cache", "personal", "kit");
      f.setup = { ...f.setup, accountHomes: { linux: ["accounts/*/home"] } };
      f.codexProcesses = ["10:1"];
      release(f, "2.0.0");
      expect(await update(f)).toBe(0);
      const [link = ""] = links(kitFolder(f));
      fs.mkdirSync(cache, { recursive: true });
      const theirs = path.join(cache, "0.9.0");
      fs.symlinkSync(path.join(f.dir, "missing"), theirs);
      fs.symlinkSync(fs.readlinkSync(link), path.join(cache, "1.0.0"));

      fs.rmSync(path.join(f.roots.codexHome, "dotfiles", "old-plugins"), {
        recursive: true,
      });
      expect(await update(f)).toBe(0);
      expect(links(kitFolder(f))).toEqual([]);
      expect(links(cache)).toEqual([theirs]);
    });

    test("is named with its size and its processes from the third day", async () => {
      const f = await installedKit("1.0.0");
      f.codexProcesses = ["10:1"];
      write(path.join(installed(f) ?? "", "__pycache__", "left.pyc"), "out");
      release(f, "2.0.0");
      expect(await update(f)).toBe(0);
      const [entry = ""] = store(f);
      const folder = path.join(
        f.roots.codexHome,
        "dotfiles",
        "old-plugins",
        entry,
      );
      write(path.join(folder, "tree", "large.bin"), new Uint8Array(2_500_000));
      const age = (days: number) => {
        const at = Date.now() / 1000 - days * 86_400;
        fs.utimesSync(path.join(folder, "kept.json"), at, at);
      };
      age(2.9);
      expect(await update(f)).toBe(0);
      expect(f.warnings).toEqual([]);
      age(5.1);
      f.codexProcesses = ["10:1", "20:2"];
      expect(await update(f)).toBe(0);
      expect(f.warnings).toEqual([
        "Old Codex plugin folders take 2.5 MB and are up to 5 days old. They go once these Codex processes have ended: PID 10 (codex)",
      ]);
    });

    test("goes also when an edit elsewhere blocks the update", async () => {
      const f = await installedKit("1.0.0");
      f.codexProcesses = ["10:1"];
      release(f, "2.0.0");
      expect(await update(f)).toBe(0);
      f.codexProcesses = [];
      write(path.join(installed(f) ?? "", "ordinary.txt"), "my edit\n");
      expect(await update(f).then(String, String)).toContain("Sync is blocked");
      expect(store(f)).toEqual([]);
      expect(links(kitFolder(f))).toEqual([]);
    });

    test("in an account home stays for the sessions there, also when its release comes back", async () => {
      const f = fixture();
      // Without a note the folder has the release's own name, which the third release here takes again.
      f.setup = { ...f.setup, noteRules: [] };
      release(f, "1.0.0");
      await sync(f);
      const profile = path.join(f.roots.home, "accounts", "one", "home");
      const cache = path.join(profile, "plugins", "cache", "personal", "kit");
      write(
        path.join(profile, "config.toml"),
        '[plugins."kit@personal"]\nenabled = true\n',
      );
      const accepted = installed(f) ?? "";
      const own = path.join(cache, path.basename(accepted));
      fs.cpSync(accepted, own, { recursive: true });
      f.setup = {
        ...f.setup,
        accountHomes: { linux: ["accounts/*/home"] },
      };
      const session = listing(own);
      f.codexProcesses = ["10:1"];
      const loaded = () =>
        fs
          .readdirSync(cache, { withFileTypes: true })
          .filter((entry) => entry.isDirectory())
          .map((entry) => read(path.join(cache, entry.name, "ordinary.txt")));

      for (const version of ["2.0.0", "1.0.0", "3.0.0"]) {
        release(f, version);
        expect(await update(f)).toBe(0);
        expect(lost(session)).toEqual([]);
        expect(loaded()).toEqual([`release ${version}\n`]);
      }

      // Such a link is no copy to back up.
      expect(
        fs
          .readdirSync(path.join(f.roots.codexHome, "sync-backups"), {
            recursive: true,
            withFileTypes: true,
          })
          .filter((entry) => entry.isSymbolicLink()),
      ).toEqual([]);

      // A home that has only links left has no plugin, so it gets none.
      fs.rmSync(path.join(cache, "3.0.0"), { recursive: true });
      release(f, "4.0.0");
      expect(await update(f)).toBe(0);
      expect(lost(session)).toEqual([]);
      expect(loaded()).toEqual([]);

      f.codexProcesses = [];
      expect(await update(f)).toBe(0);
      expect(lost(session)).toEqual([...session.keys()]);
      expect(fs.readdirSync(cache)).toEqual([]);
    });
  },
);

/** A plugin with version 1 that Codex replaced with version 2 while process 10 ran, without the rest of a sync. */
function replaced(change: (plugin: string) => void = () => {}) {
  const f = fixture();
  const plugin = kitFolder(f);
  const file = write(path.join(plugin, "1", "skills", "SKILL.md"), "one\n");
  change(plugin);
  f.codexProcesses = ["10:1"];
  const old = new OldPlugins(f.roots, {
    warn: (line) => {
      f.warnings.push(line);
    },
    processes: () => running(f),
  });
  const install = () => {
    fs.rmSync(plugin, { recursive: true });
    write(path.join(plugin, "2", "skills", "SKILL.md"), "two\n");
  };
  const folder = path.join(f.roots.codexHome, "dotfiles", "old-plugins");
  return { f, plugin, file, old, install, folder };
}

describe.skipIf(process.platform === "win32")("OldPlugins", () => {
  test("leaves somebody else's link at an old path alone", () => {
    const { f, plugin, old, install } = replaced();
    old.replacing([plugin], install);
    const link = path.join(plugin, "1");
    fs.unlinkSync(link);
    fs.symlinkSync(f.kitSource, link);
    f.codexProcesses = [];
    old.sweep();
    expect(fs.readlinkSync(link)).toBe(f.kitSource);
    expect(store(f)).toEqual([]);
  });

  test("puts the links in place after an install that failed once the folders were gone", () => {
    const { plugin, file, old } = replaced();
    expect(() => {
      old.replacing([plugin], () => {
        fs.rmSync(path.join(plugin, "1"), { recursive: true });
        throw new Error("disk full");
      });
    }).toThrow("disk full");
    expect(read(file)).toBe("one\n");
  });

  test("keeps a copy whose record it cannot read, and names it", () => {
    const { f, plugin, file, old, install, folder } = replaced();
    old.replacing([plugin], install);
    const [entry = ""] = store(f);
    write(path.join(folder, entry, "kept.json"), "{");
    f.codexProcesses = [];
    old.sweep();
    expect(read(file)).toBe("one\n");
    expect(f.warnings).toEqual([
      `Old plugin folder left as it is: ${path.join(folder, entry)}: its kept.json is not readable`,
    ]);
  });

  test("drops the record and the link when the copy itself is gone", () => {
    const { f, plugin, old, install, folder } = replaced();
    old.replacing([plugin], install);
    const [entry = ""] = store(f);
    fs.rmSync(path.join(folder, entry, "tree"), { recursive: true });
    old.sweep();
    expect([links(plugin), store(f)]).toEqual([[], []]);
  });

  test("brings back no folder of a plugin that was uninstalled", () => {
    const { f, plugin, old, install } = replaced();
    old.replacing([plugin], install);
    fs.rmSync(plugin, { recursive: true });
    old.sweep();
    expect([fs.existsSync(plugin), f.warnings]).toEqual([false, []]);
    expect(store(f)).toHaveLength(1);
  });

  test("removes what a stopped copy or removal left", () => {
    const { f, old, folder } = replaced();
    write(path.join(folder, ".new-abc", "tree", "SKILL.md"), "part\n");
    write(path.join(folder, ".gone-abc", "tree", "SKILL.md"), "part\n");
    old.sweep();
    expect(store(f)).toEqual([]);
  });

  test("leaves nothing of a copy that failed", () => {
    const { f, plugin, old, install } = replaced((folder) => {
      fs.symlinkSync("missing", path.join(folder, "1", "broken"));
    });
    old.replacing([plugin], install);
    expect(store(f)).toEqual([]);
    expect(f.warnings).toHaveLength(1);
  });

  test("copies versions alone, and no work folder beside them", () => {
    const { f, plugin, old, install } = replaced((folder) => {
      write(path.join(folder, ".sync-work", "SKILL.md"), "part\n");
    });
    old.replacing([plugin], install);
    expect(store(f)).toHaveLength(1);
    expect(links(plugin)).toEqual([path.join(plugin, "1")]);
  });

  test("removes only a link, also when Codex puts a folder there in between", () => {
    const { f, plugin, file, folder, old, install } = replaced();
    old.replacing([plugin], install);
    new OldPlugins(f.roots, {
      warn: () => {},
      processes: () => {
        fs.unlinkSync(path.join(plugin, "1"));
        write(file, "one again\n");
        return new Map();
      },
    }).sweep();
    expect(read(file)).toBe("one again\n");
    old.sweep();
    expect([read(file), fs.readdirSync(folder)]).toEqual(["one again\n", []]);
  });

  test.skipIf(process.getuid?.() === 0)(
    "sets a copy aside before it removes it, so that a stopped removal goes on",
    () => {
      const { f, plugin, old, install, folder } = replaced();
      old.replacing([plugin], install);
      const [entry = ""] = store(f);
      fs.chmodSync(path.join(folder, entry, "tree", "skills"), 0o555);
      f.codexProcesses = [];
      old.sweep();
      const [aside = ""] = store(f);
      expect(aside).toBe(`.gone-${entry}`);
      fs.chmodSync(path.join(folder, aside, "tree", "skills"), 0o755);
      old.sweep();
      expect(store(f)).toEqual([]);
    },
  );
});

describe("the running Codex processes", () => {
  test("on Linux are those with the program's name, whatever else a name holds", () => {
    const proc = tempDir("dotfiles-proc-");
    const stat = (pid: number, name: string, state: string, start: number) =>
      write(
        path.join(proc, String(pid), "stat"),
        `${String(pid)} (${name}) ${state} ${Array.from({ length: 18 }, () => "0").join(" ")} ${String(start)} 0\n`,
      );
    const init = path.join(proc, "1", "cmdline");
    write(init, "/sbin/init\0splash\0");
    stat(1, "systemd", "S", 1);
    stat(process.pid, "bun", "R", 2);
    stat(10, "codex", "S", 100);
    stat(11, "codex-x86_64-un", "R", 200);
    stat(12, "codex", "Z", 300);
    stat(13, "my (codex) S 1", "S", 400);
    stat(14, "codex-notes", "S", 500);
    fs.mkdirSync(path.join(proc, "15"));
    write(path.join(proc, "uptime"), "1 1\n");
    expect(linuxCodexProcesses(proc)).toEqual(
      new Map([
        ["10:100", "codex"],
        ["11:200", "codex-x86_64-un"],
      ]),
    );
    expect(() => linuxCodexProcesses(path.join(proc, "missing"))).toThrow(
      "ENOENT",
    );
    fs.rmSync(path.join(proc, String(process.pid)), { recursive: true });
    expect(() => linuxCodexProcesses(proc)).toThrow(
      "left out the process that asked",
    );
    write(init, "bwrap\0--unshare-pid\0");
    expect(() => linuxCodexProcesses(proc)).toThrow(
      "does not show this machine's processes",
    );
  });

  // Each line as `ps` prints it on macOS 27.2.
  const ps = (text: string, code = 0) =>
    macCodexProcesses([
      process.execPath,
      "--no-env-file",
      "-e",
      `process.${code === 0 ? "stdout" : "stderr"}.write(${JSON.stringify(text)}); process.exitCode = ${String(code)};`,
    ]);

  test("on macOS are the program and the desktop app, and not the app's helpers", () => {
    expect(
      ps(`    1 Mon Dec 21 08:00:00 2026     /sbin/launchd
21393 Tue Dec 22 20:38:33 2026     /Applications/Codex.app/Contents/MacOS/Codex
23000 Tue Dec  1 20:38:38 2026     /Applications/Codex.app/Contents/Resources/codex
23189 Tue Dec 22 20:38:39 2026     /Applications/Codex.app/Contents/Frameworks/Codex (Renderer).app/Contents/MacOS/Codex (Renderer)
${String(process.pid)} Tue Dec 22 20:38:40 2026     /opt/bun
`),
    ).toEqual(
      new Map([
        [
          "21393:Tue Dec 22 20:38:33 2026",
          "/Applications/Codex.app/Contents/MacOS/Codex",
        ],
        [
          "23000:Tue Dec 1 20:38:38 2026",
          "/Applications/Codex.app/Contents/Resources/codex",
        ],
      ]),
    );
  });

  test("on macOS fail with what ps said", () => {
    expect(() => ps("ps: not permitted\n", 1)).toThrow(
      "ps failed: ps: not permitted",
    );
    // A list that was cut off.
    expect(() =>
      ps("    1 Mon Dec 21 08:00:00 2026     /sbin/launchd\n"),
    ).toThrow("ps left out the process that asked");
  });
});
