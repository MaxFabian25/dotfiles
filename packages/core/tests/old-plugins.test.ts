// The version folders that an update replaces, for the Codex sessions that began before it.
import {
  afterEach,
  describe,
  expect,
  setSystemTime,
  spyOn,
  test,
} from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { ProcessLock } from "@dotfiles/platform";
import { Effect } from "effect";
import {
  OldPlugins,
  codexOutranks,
  linuxCodexProcesses,
  macCodexProcesses,
} from "../src/codex-host/old-plugins.ts";
import type { CodexProcesses } from "../src/codex-host/old-plugins.ts";
import { AcceptedApply, applySync, planExitCode } from "../src/index.ts";
import {
  HOST_LAYERS,
  cleanUp,
  fixture,
  installed,
  kitFolder,
  noValidation,
  observe,
  oldPlugins,
  owner,
  plan,
  read,
  receiptPaths,
  reviseKit,
  running,
  sync,
  tempDir,
  write,
} from "./apply-fixtures.ts";
import type { Fixture } from "./apply-fixtures.ts";

afterEach(() => {
  setSystemTime();
  cleanUp();
});

/** `dotfiles sync --apply` with the processes that run now, and the exit code of the plan it ends with. */
async function update(
  f: Fixture,
  codexProcesses?: CodexProcesses,
  options: { readonly backupEdits?: () => void } = {},
) {
  const { plan: after } = await Effect.runPromise(
    applySync(f.setup, f.device, await plan(f), {
      ...options,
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

/** The plugin's version folders, without links. */
function folders(f: Fixture): ReadonlyArray<string> {
  return fs
    .readdirSync(kitFolder(f), { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => path.join(kitFolder(f), entry.name))
    .sort();
}

/** Make each record one of an engine that didn't name the next folder. */
function forgetNext(f: Fixture): void {
  for (const entry of store(f)) {
    const file = path.join(
      f.roots.codexHome,
      "dotfiles",
      "old-plugins",
      entry,
      "kept.json",
    );
    write(file, read(file).replace(/,"next":(?:"[^"]*"|null)/u, ""));
    expect(read(file)).not.toContain("next");
  }
}

/** New content under the version that the plugin has. */
function revise(f: Fixture, text: string): void {
  reviseKit(f, { "ordinary.txt": `${text}\n` });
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
new OldPlugins(DeviceRoots.current({ home, engine, env: {} }), { warn: console.error, processes: () => new Map([["10:1", { program: "codex", started: null }]]) }).replacing([plugin], () => {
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

    test.skipIf(process.getuid?.() === 0)(
      "leaves a link behind only where it can't be removed, which stops no update and is named",
      async () => {
        const f = await installedKit("1.0.0");
        f.setup = { ...f.setup, accountHomes: { linux: ["accounts/*/home"] } };
        const old = path.join(f.roots.codexHome, "dotfiles", "old-plugins");
        const [locked = "", free = ""] = ["one", "two"].map((name) => {
          const link = path.join(
            f.roots.home,
            `accounts/${name}/home/plugins/cache/personal/kit/0.9.0`,
          );
          fs.mkdirSync(path.dirname(link), { recursive: true });
          fs.symlinkSync(path.join(old, "0".repeat(64), "tree"), link);
          return link;
        });
        release(f, "2.0.0");
        fs.chmodSync(path.dirname(locked), 0o555);
        try {
          expect(await update(f)).toBe(0);
        } finally {
          fs.chmodSync(path.dirname(locked), 0o755);
        }
        expect(path.basename(installed(f) ?? "")).toStartWith("2.0.0");
        expect(f.warnings).toHaveLength(1);
        expect(f.warnings[0]).toStartWith(
          `Link to a deleted plugin copy not removed: ${locked}: `,
        );
        expect(links(path.dirname(locked))).toEqual([locked]);
        expect(links(path.dirname(free))).toEqual([]);
        expect(await update(f)).toBe(0);
        expect(links(path.dirname(locked))).toEqual([]);
        expect(f.warnings).toHaveLength(1);
      },
    );

    test("is named with its size and its processes from the third day", async () => {
      const f = await installedKit("1.0.0");
      f.codexProcesses = ["10:1"];
      write(path.join(installed(f) ?? "", "__pycache__", "left.pyc"), "out");
      release(f, "2.0.0");
      expect(await update(f)).toBe(0);
      const [folder = ""] = links(kitFolder(f)).map((link) =>
        path.dirname(fs.readlinkSync(link)),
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
      // Also in a sync that changes something, which looks at the folders twice.
      reviseKit(f, { "ordinary.txt": "newer\n" }, "2.0.0");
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
  const old = oldPlugins(f);
  const install = () => {
    fs.rmSync(plugin, { recursive: true });
    write(path.join(plugin, "2", "skills", "SKILL.md"), "two\n");
  };
  const folder = path.join(f.roots.codexHome, "dotfiles", "old-plugins");
  return { f, plugin, file, old, install, folder };
}

describe.skipIf(process.platform === "win32")(
  "the folder that new content of the same version replaces",
  () => {
    test("stays where it is for the sessions that began on it, also through a home that shares the plugins", async () => {
      const f = await installedKit("1.0.0");
      const pool = path.join(f.dir, "pool");
      fs.mkdirSync(pool);
      fs.symlinkSync(
        path.join(f.roots.codexHome, "plugins"),
        path.join(pool, "plugins"),
      );
      const old = installed(f) ?? "";
      const session = listing(old);
      const shared = listing(
        path.join(pool, path.relative(f.roots.codexHome, old)),
      );
      f.codexProcesses = ["10:1", "20:2"];
      revise(f, "newer");
      expect(await update(f)).toBe(0);
      expect(fs.lstatSync(old).isDirectory()).toBe(true);
      expect(read(path.join(installed(f) ?? "", "ordinary.txt"))).toBe(
        "newer\n",
      );

      f.codexProcesses = ["20:2", "30:3"];
      expect(await update(f)).toBe(0);
      expect([...lost(session), ...lost(shared)]).toEqual([]);

      f.codexProcesses = ["30:3"];
      expect(await update(f)).toBe(0);
      expect(folders(f)).toEqual([installed(f) ?? ""]);
      expect([store(f), f.warnings]).toEqual([[], []]);
    });

    test("goes with the update itself when no Codex runs", async () => {
      const f = await installedKit("1.0.0");
      revise(f, "newer");
      expect(await update(f)).toBe(0);
      expect(folders(f)).toEqual([installed(f) ?? ""]);
      expect([store(f), f.warnings]).toEqual([[], []]);
    });

    test("keeps its own sessions when a new version follows", async () => {
      const f = await installedKit("1.0.0");
      const first = listing(installed(f));
      f.codexProcesses = ["10:1"];
      revise(f, "newer");
      expect(await update(f)).toBe(0);
      const second = listing(installed(f));
      f.codexProcesses = ["10:1", "20:2"];
      release(f, "2.0.0");
      expect(await update(f)).toBe(0);
      expect([...lost(first), ...lost(second)]).toEqual([]);

      f.codexProcesses = ["20:2"];
      expect(await update(f)).toBe(0);
      expect(lost(first)).toEqual([...first.keys()]);
      expect(lost(second)).toEqual([]);

      f.codexProcesses = [];
      expect(await update(f)).toBe(0);
      expect(lost(second)).toEqual([...second.keys()]);
      expect(fs.readdirSync(kitFolder(f))).toEqual([
        path.basename(installed(f) ?? ""),
      ]);
      expect([store(f), f.warnings]).toEqual([[], []]);
    });

    test.each([
      ["new content", "", "newest", undefined],
      ["a new version", "", "", "2.0.0"],
      [
        "new content",
        ", also with a record that names no next folder",
        "newest",
        undefined,
      ],
      [
        "a new version",
        ", also with a record that names no next folder",
        "",
        "2.0.0",
      ],
    ] as const)(
      "stays for a session that began on it a second time, before %s came%s",
      async (_name, unnamed, text, version) => {
        const f = await installedKit("1.0.0");
        const old = installed(f);
        f.codexProcesses = ["10:1"];
        revise(f, "newer");
        expect(await update(f)).toBe(0);
        if (unnamed !== "") forgetNext(f);
        fs.rmSync(installed(f) ?? "", { recursive: true });
        expect(installed(f)).toBe(old);
        const session = listing(old);
        f.codexProcesses = ["10:1", "20:2"];
        if (version === undefined) revise(f, text);
        else release(f, version);
        expect(await update(f)).toBe(0);
        expect(installed(f)).not.toBe(old);

        f.codexProcesses = ["20:2"];
        expect(await update(f)).toBe(0);
        expect(lost(session)).toEqual([]);
        f.codexProcesses = [];
        expect(await update(f)).toBe(0);
        expect(folders(f)).toEqual([installed(f) ?? ""]);
        expect([store(f), f.warnings]).toEqual([[], []]);
      },
    );

    test("goes with the last session listed for it, also when the folder that took over goes first", async () => {
      const f = await installedKit("1.0.0");
      const old = installed(f) ?? "";
      f.codexProcesses = ["10:1"];
      revise(f, "newer");
      expect(await update(f)).toBe(0);
      const second = installed(f) ?? "";
      f.codexProcesses = ["10:1", "20:2"];
      revise(f, "newest");
      expect(await update(f)).toBe(0);
      // Its record is written again, for one process more than the folder that took over has.
      const id = new Bun.CryptoHasher("sha256").update(old).digest("hex");
      const kept = path.join(f.roots.codexHome, "dotfiles", "old-plugins", id);
      write(path.join(kept, "kept.json"), "{");
      f.codexProcesses = ["10:1", "20:2", "30:3"];
      expect(await update(f)).toBe(0);

      f.codexProcesses = ["30:3", "40:4"];
      expect(await update(f)).toBe(0);
      expect(folders(f)).toContain(old);
      expect(folders(f)).not.toContain(second);
      expect(await update(f)).toBe(0);
      expect(folders(f)).toContain(old);
      f.codexProcesses = ["40:4"];
      expect(await update(f)).toBe(0);
      expect(folders(f)).not.toContain(old);
      expect(f.warnings).toEqual([]);
    });

    test.skipIf(process.getuid?.() === 0)(
      "goes also when the record of the folder before it can't be changed, which is named",
      async () => {
        const f = await installedKit("1.0.0");
        const old = installed(f) ?? "";
        const id = new Bun.CryptoHasher("sha256").update(old).digest("hex");
        const kept = path.join(
          f.roots.codexHome,
          "dotfiles",
          "old-plugins",
          id,
        );
        f.codexProcesses = ["10:1"];
        revise(f, "newer");
        expect(await update(f)).toBe(0);
        const second = installed(f) ?? "";
        f.codexProcesses = ["10:1", "20:2"];
        revise(f, "newest");
        expect(await update(f)).toBe(0);
        // As in the test above, so that the second folder goes first.
        write(path.join(kept, "kept.json"), "{");
        f.codexProcesses = ["10:1", "20:2", "30:3"];
        expect(await update(f)).toBe(0);

        f.codexProcesses = ["30:3"];
        fs.chmodSync(kept, 0o555);
        try {
          expect(await update(f)).toBe(0);
        } finally {
          fs.chmodSync(kept, 0o700);
        }
        expect(folders(f)).toEqual([old, installed(f) ?? ""].sort());
        expect(folders(f)).not.toContain(second);
        expect(store(f)).toEqual([id]);
        expect(f.warnings).toHaveLength(1);
        expect(f.warnings[0]).toStartWith(
          `Old plugin folder's record not changed: ${kept}: `,
        );
        f.codexProcesses = [];
        expect(await update(f)).toBe(0);
        expect(folders(f)).toEqual([installed(f) ?? ""]);
        expect(store(f)).toEqual([]);
      },
    );

    // The folders and the desktop app's start on the machine where the pile was found.
    const written = [
      "2026-12-18T20:38:27Z",
      "2026-12-18T23:10:56Z",
      "2026-12-19T01:00:19Z",
      "2026-12-19T13:28:11Z",
      "2026-12-22T11:32:26Z",
      "2026-12-23T20:26:37Z",
      "2026-12-23T22:21:23Z",
      "2026-12-23T23:05:16Z",
    ];
    async function pile(): Promise<Fixture> {
      const f = fixture();
      for (const [at, time] of written.entries()) {
        setSystemTime(new Date(time));
        revise(f, `content ${String(at)}`);
        await sync(f);
      }
      expect(folders(f)).toHaveLength(written.length + 1);
      expect(store(f)).toEqual([]);
      setSystemTime(new Date("2026-12-24T08:00:00Z"));
      return f;
    }
    const since = (started: string | null): CodexProcesses => {
      const at = started === null ? null : Date.parse(started);
      return () => new Map([["10:1", { program: "codex", started: at }]]);
    };
    const contents = (f: Fixture) =>
      folders(f).map((folder) =>
        read(path.join(folder, "ordinary.txt")).trim(),
      );

    test.each([
      ["began on the fifth", "2026-12-22T20:38:33Z", [4, 5, 6, 7]],
      ["began after the last", "2026-12-23T23:30:00Z", [7]],
      // The name is older than the finished folder.
      ["began while the last was copied", "2026-12-23T23:07:00Z", [6, 7]],
      [
        "starts in the future",
        "2026-12-24T10:00:00Z",
        [-1, 0, 1, 2, 3, 4, 5, 6, 7],
      ],
    ])(
      "stays from an earlier pile only for a process that %s",
      async (_name, started, left) => {
        const f = await pile();
        expect(await update(f, since(started))).toBe(0);
        // -1 is the release itself, which has the first content.
        expect(contents(f)).toEqual(
          left.map((at) => `content ${String(Math.max(at, 0))}`),
        );
        expect(await update(f, since(started))).toBe(0);
        expect(contents(f)).toHaveLength(left.length);
        expect(await update(f)).toBe(0);
        expect(contents(f)).toEqual(["content 7"]);
        expect([store(f), f.warnings]).toEqual([[], []]);
      },
    );

    test("stays from an earlier pile for a process whose start is unknown, or when none can be listed", async () => {
      const f = await pile();
      const all = folders(f);
      const unlisted = (): never => {
        throw new Error("ps failed: not permitted");
      };
      expect(await update(f, unlisted)).toBe(0);
      expect(folders(f)).toEqual(all);
      expect(f.warnings).toEqual([
        "Old plugin folders kept, because the running Codex sessions could not be listed: ps failed: not permitted",
      ]);
      expect(await update(f, since(null))).toBe(0);
      expect(folders(f)).toEqual(all);
      expect(await update(f, unlisted)).toBe(0);
      expect(folders(f)).toEqual(all);
      expect(await update(f)).toBe(0);
      expect(contents(f)).toEqual(["content 7"]);
    });

    test("stays where somebody edited or added it, and is named once", async () => {
      const f = await installedKit("1.0.0");
      const edited = installed(f) ?? "";
      const added = path.join(kitFolder(f), "0.1.0");
      f.codexProcesses = ["10:1"];
      revise(f, "newer");
      expect(await update(f)).toBe(0);
      write(path.join(edited, "ordinary.txt"), "my edit\n");
      write(path.join(added, "mine.txt"), "mine\n");
      expect(await update(f)).toBe(0);
      expect(f.warnings).toEqual([]);

      f.codexProcesses = [];
      expect(await update(f)).toBe(0);
      expect(await update(f)).toBe(0);
      expect([...f.warnings].sort()).toEqual(
        [added, edited].map(
          (folder) =>
            `Old plugin folder left in place, because it doesn't hold what a sync put there: ${folder}`,
        ),
      );
      expect(read(path.join(edited, "ordinary.txt"))).toBe("my edit\n");
      expect(folders(f)).toEqual([added, edited, installed(f) ?? ""].sort());

      write(path.join(edited, "ordinary.txt"), "release 1.0.0\n");
      expect(await update(f)).toBe(0);
      expect(folders(f)).toEqual([added, installed(f) ?? ""].sort());
      expect(f.warnings).toHaveLength(2);
    });

    test.each([
      ["a new version comes", "2.0.0", ["10:1"]],
      ["new content of its version comes", "1.0.0", ["10:1"]],
      ["a new version comes after its last session", "2.0.0", []],
      ["new content comes after its last session", "1.0.0", []],
    ])(
      "goes into the backup whole where somebody edited or added it, when %s",
      async (_name, version, running) => {
        const f = await installedKit("1.0.0");
        const edited = installed(f) ?? "";
        const added = path.join(kitFolder(f), "0.1.0");
        f.codexProcesses = ["10:1"];
        revise(f, "newer");
        expect(await update(f)).toBe(0);
        write(path.join(edited, "ordinary.txt"), "my edit\n");
        write(path.join(added, "mine.txt"), "mine\n");
        const session = new Map([...listing(edited), ...listing(added)]);

        f.codexProcesses = running;
        reviseKit(f, { "ordinary.txt": "newest\n" }, version);
        expect(await update(f)).toBe(0);
        expect(read(path.join(installed(f) ?? "", "ordinary.txt"))).toBe(
          "newest\n",
        );
        expect(lost(session)).toEqual(
          running.length > 0 ? [] : [...session.keys()],
        );
        const named = f.warnings.map(
          (line) =>
            /^Plugin folder backed up before the release replaces it: (.+) holds what (.+) holds$/u.exec(
              line,
            ) ?? [line, "", ""],
        );
        expect(named).toHaveLength(2);
        expect(new Set(named.map(([, , from]) => from))).toEqual(
          new Set([added, edited]),
        );
        const inBackup = () =>
          new Map(
            named.flatMap(([, copy = "", from = ""]) =>
              [...listing(copy)].map(([file, text]) => [
                path.join(from, path.relative(copy, file)),
                text,
              ]),
            ),
          );
        expect(inBackup()).toEqual(session);

        f.codexProcesses = [];
        expect(await update(f)).toBe(0);
        expect(folders(f)).toEqual([installed(f) ?? ""]);
        expect(lost(session)).toEqual([...session.keys()]);
        expect(inBackup()).toEqual(session);
        expect([store(f), f.warnings.length]).toEqual([[], 2]);
      },
    );

    // A session that starts while the folders after the old one are out of the cache.
    const HOUR = 3_600_000;
    async function threeContents() {
      const start = Date.parse("2026-12-24T08:00:00Z");
      setSystemTime(start);
      const f = await installedKit("1.0.0");
      const running = new Map([
        ["10:1", { program: "codex", started: start + 1 }],
      ]);
      const old = installed(f) ?? "";
      setSystemTime(start + HOUR);
      revise(f, "newer");
      expect(await update(f, () => running)).toBe(0);
      const second = installed(f) ?? "";
      return { f, start, running, old, second };
    }

    test("stays for a session that began on it before the next sync put back the folder that a killed one took out", async () => {
      const { f, start, running, old, second } = await threeContents();
      setSystemTime(start + 2 * HOUR);
      revise(f, "third");
      expect(await update(f, () => running)).toBe(0);
      const kept = path.join(f.roots.codexHome, "dotfiles", "old-plugins");
      const id = new Bun.CryptoHasher("sha256").update(second).digest("hex");
      fs.renameSync(second, path.join(kept, `.old-${id}`));
      fs.rmSync(installed(f) ?? "", { recursive: true });
      expect(installed(f)).toBe(old);
      const session = listing(old);
      const late = [
        "40:4",
        { program: "codex", started: start + 3 * HOUR },
      ] as const;
      setSystemTime(start + 4 * HOUR);
      revise(f, "newest");
      expect(await update(f, () => new Map([...running, late]))).toBe(0);
      expect(await update(f, () => new Map([late]))).toBe(0);
      expect(lost(session)).toEqual([]);
      expect(await update(f)).toBe(0);
      expect(folders(f)).toEqual([installed(f) ?? ""]);
      expect([store(f), f.warnings]).toEqual([[], []]);
    });

    test("stays for a session that began on it while a sync that failed had the edited folder after it in the backup", async () => {
      const { f, start, running, old, second } = await threeContents();
      const file = path.join(second, "ordinary.txt");
      write(file, "my edit\n");
      setSystemTime(start + 2 * HOUR);
      revise(f, "newest");
      let session: ReadonlyMap<string, string> = new Map();
      const rename = fs.renameSync;
      const spy = spyOn(fs, "renameSync").mockImplementation((from, to) => {
        if (path.dirname(String(to)) === kitFolder(f) && to !== second) {
          expect(installed(f)).toBe(old);
          session = listing(old);
          throw new Error("disk full");
        }
        rename(from, to);
      });
      try {
        expect(
          await update(f, () => running, { backupEdits: () => {} }).then(
            String,
            String,
          ),
        ).toContain("disk full");
      } finally {
        spy.mockRestore();
      }
      expect(session.size).toBeGreaterThan(2);
      expect(read(file)).toBe("my edit\n");
      write(file, "newer\n");

      const late = [
        "40:4",
        { program: "codex", started: start + 2 * HOUR },
      ] as const;
      setSystemTime(start + 3 * HOUR);
      expect(await update(f, () => new Map([...running, late]))).toBe(0);
      expect(await update(f, () => new Map([late]))).toBe(0);
      expect(lost(session)).toEqual([]);
      expect(await update(f)).toBe(0);
      expect(folders(f)).toEqual([installed(f) ?? ""]);
      expect(store(f)).toEqual([]);
    });

    test.skipIf(process.getuid?.() === 0)(
      "stays while it cannot be read",
      async () => {
        const f = await installedKit("1.0.0");
        const old = installed(f) ?? "";
        const file = path.join(old, "ordinary.txt");
        f.codexProcesses = ["10:1"];
        revise(f, "newer");
        expect(await update(f)).toBe(0);
        fs.chmodSync(file, 0o000);
        f.codexProcesses = [];
        expect(await update(f)).toBe(0);
        expect(fs.existsSync(file)).toBe(true);
        fs.chmodSync(file, 0o644);
        expect(await update(f)).toBe(0);
        expect(folders(f)).toEqual([installed(f) ?? ""]);
      },
    );

    test.skipIf(process.getuid?.() === 0)(
      "leaves the cache in one move",
      async () => {
        const f = await installedKit("1.0.0");
        const old = installed(f) ?? "";
        f.codexProcesses = ["10:1"];
        revise(f, "newer");
        expect(await update(f)).toBe(0);
        // Nothing can be deleted in here, so a removal in place would leave a part.
        fs.chmodSync(path.join(old, "skills"), 0o555);
        f.codexProcesses = [];
        expect(await update(f)).toBe(0);
        expect(folders(f)).toEqual([installed(f) ?? ""]);
        const [gone = ""] = store(f);
        expect(gone).toStartWith(".old-");
        fs.chmodSync(
          path.join(
            f.roots.codexHome,
            "dotfiles",
            "old-plugins",
            gone,
            "skills",
          ),
          0o755,
        );
        expect(await update(f)).toBe(0);
        expect(store(f)).toEqual([]);
      },
    );

    test.skipIf(process.getuid?.() === 0)(
      "stops no update when the records cannot be reached",
      async () => {
        const f = await installedKit("1.0.0");
        const kept = path.join(f.roots.codexHome, "dotfiles", "old-plugins");
        fs.mkdirSync(kept, { recursive: true });
        fs.chmodSync(kept, 0o000);
        revise(f, "newer");
        try {
          expect(await update(f)).toBe(0);
        } finally {
          fs.chmodSync(kept, 0o700);
        }
        expect(read(path.join(installed(f) ?? "", "ordinary.txt"))).toBe(
          "newer\n",
        );
        expect(f.warnings[0]).toStartWith("Old plugin folders not checked: ");
      },
    );

    test.skipIf(process.getuid?.() === 0)(
      "is named once in a sync that cannot write its record",
      async () => {
        const f = await installedKit("1.0.0");
        const old = installed(f) ?? "";
        revise(f, "newer");
        await sync(f);
        revise(f, "newest");
        f.codexProcesses = ["10:1"];
        const kept = path.join(f.roots.codexHome, "dotfiles", "old-plugins");
        fs.mkdirSync(kept, { recursive: true });
        fs.chmodSync(kept, 0o555);
        try {
          expect(await update(f)).toBe(0);
        } finally {
          fs.chmodSync(kept, 0o700);
        }
        expect(
          f.warnings.filter((line) => line.includes(`${old}: `)),
        ).toHaveLength(1);
      },
    );

    test("is checked without a word while another sync holds the lock and nothing changes", async () => {
      const f = await installedKit("1.0.0");
      const code = await Effect.runPromise(
        Effect.gen(function* () {
          const lock = yield* ProcessLock;
          return yield* lock.withLock(
            path.join(f.roots.codexHome, "dotfiles", "sync.lock"),
            Effect.promise(() => update(f)),
            { record: { command: "another sync" } },
          );
        }).pipe(Effect.provide(HOST_LAYERS)),
      );
      expect([code, f.warnings]).toEqual([0, []]);
    });

    test("keeps its sessions through a new version when its record cannot be read", async () => {
      const f = await installedKit("1.0.0");
      const session = listing(installed(f));
      f.codexProcesses = ["10:1"];
      revise(f, "newer");
      expect(await update(f)).toBe(0);
      const kept = path.join(f.roots.codexHome, "dotfiles", "old-plugins");
      for (const entry of store(f)) {
        write(path.join(kept, entry, "kept.json"), "{");
      }
      release(f, "2.0.0");
      expect(await update(f)).toBe(0);
      expect([lost(session), f.warnings]).toEqual([[], []]);
      f.codexProcesses = [];
      expect(await update(f)).toBe(0);
      expect([store(f), f.warnings]).toEqual([[], []]);
    });

    test("stays while the folder that Codex loads isn't whole", async () => {
      const f = await installedKit("1.0.0");
      const old = installed(f) ?? "";
      f.codexProcesses = ["10:1"];
      revise(f, "newer");
      expect(await update(f)).toBe(0);
      fs.rmSync(path.join(installed(f) ?? "", "skills"), { recursive: true });
      f.codexProcesses = [];
      expect(await update(f).then(String, String)).toContain("Sync is blocked");
      expect(read(path.join(old, "ordinary.txt"))).toBe("release 1.0.0\n");
    });

    test("stays with the newest after a run that was killed before it saved the receipt", async () => {
      const f = await installedKit("1.0.0");
      const old = installed(f) ?? "";
      const saved = receiptPaths(f).map((file) => [file, read(file)] as const);
      revise(f, "newer");
      await sync(f);
      const newest = installed(f) ?? "";
      expect(newest).not.toBe(old);
      for (const [file, text] of saved) write(file, text);
      expect(
        new AcceptedApply(owner(f)).loadedPlugins({
          observations: { codex: observe(f) },
          changes: [],
        }),
      ).toEqual([]);

      // The sweep before the plan is applied has no receipt for the newest folder yet.
      const seen: Array<ReadonlyArray<string>> = [];
      const processes: CodexProcesses = () => {
        seen.push(folders(f));
        return new Map();
      };
      expect(await update(f, processes)).toBe(0);
      expect(seen[0]).toContain(old);
      expect(folders(f)).toEqual([newest]);
      expect(read(path.join(newest, "ordinary.txt"))).toBe("newer\n");
      expect(f.warnings).toEqual([]);
    });

    test("stays once Codex loads it again", async () => {
      const f = await installedKit("1.0.0");
      const old = installed(f) ?? "";
      f.codexProcesses = ["10:1"];
      revise(f, "newer");
      expect(await update(f)).toBe(0);
      fs.rmSync(installed(f) ?? "", { recursive: true });
      release(f, "1.0.0");
      expect(await update(f)).toBe(0);
      expect(installed(f)).toBe(old);
      f.codexProcesses = [];
      expect(await update(f)).toBe(0);
      expect(installed(f)).toBe(old);
      expect([store(f), f.warnings]).toEqual([[], []]);
    });

    test("is removed for good after a removal that was killed", async () => {
      const f = await installedKit("1.0.0");
      const old = installed(f) ?? "";
      f.codexProcesses = ["10:1"];
      revise(f, "newer");
      expect(await update(f)).toBe(0);
      const kept = path.join(f.roots.codexHome, "dotfiles", "old-plugins");
      const id = new Bun.CryptoHasher("sha256").update(old).digest("hex");
      fs.renameSync(old, path.join(kept, `.old-${id}`));
      fs.rmSync(path.join(kept, id), { recursive: true });
      f.codexProcesses = [];
      expect(await update(f)).toBe(0);
      expect([store(f), f.warnings]).toEqual([[], []]);
    });
  },
);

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

  test("writes an unreadable record again for every process that runs", () => {
    const { f, plugin, file, old, install, folder } = replaced();
    old.replacing([plugin], install);
    const [entry = ""] = store(f);
    write(path.join(folder, entry, "kept.json"), "{");
    f.codexProcesses = ["10:1", "20:2"];
    // Codex takes the link away with the plugin's folder, before any sweep.
    old.replacing([plugin], install);
    expect(read(file)).toBe("one\n");
    f.codexProcesses = ["20:2"];
    old.sweep();
    expect(read(file)).toBe("one\n");
    f.codexProcesses = [];
    old.sweep();
    expect([store(f), f.warnings]).toEqual([[], []]);
  });

  test("copies a folder whose record can be neither read nor written again", () => {
    const { f, plugin, file, old, install, folder } = replaced();
    const entry = path.join(
      folder,
      new Bun.CryptoHasher("sha256")
        .update(path.join(plugin, "1"))
        .digest("hex"),
    );
    // A folder in the record's place.
    write(path.join(entry, "kept.json", "file"), "");
    old.replacing([plugin], install);
    expect(read(file)).toBe("one\n");
    expect(store(f)).toHaveLength(1);
  });

  test("keeps a copy when nothing tells its folder, and names the step once", () => {
    const { f, plugin, old, install, folder } = replaced();
    old.replacing([plugin], install);
    const [entry = ""] = store(f);
    write(path.join(folder, entry, "kept.json"), "{");
    fs.unlinkSync(path.join(plugin, "1"));
    f.codexProcesses = [];
    old.sweep();
    old.sweep();
    expect(read(path.join(folder, entry, "tree", "skills", "SKILL.md"))).toBe(
      "one\n",
    );
    expect(f.warnings).toEqual([
      `Old plugin folder left as it is: ${path.join(folder, entry)}: its kept.json is not readable, and no folder or link in a plugin cache belongs to it. To end this message, delete that folder once no Codex runs`,
    ]);
  });

  test("leaves a folder that no sync put beside the records, and names it", () => {
    const { f, plugin, old, install, folder } = replaced();
    old.replacing([plugin], install);
    const [entry = ""] = store(f);
    const names = [
      ".notes",
      ".new-notes",
      ".old-notes",
      "mine",
      `${entry}-copy`,
    ];
    for (const name of names) {
      write(path.join(folder, name, "notes.txt"), "mine\n");
    }
    fs.copyFileSync(
      path.join(folder, entry, "kept.json"),
      path.join(folder, `${entry}-copy`, "kept.json"),
    );
    f.codexProcesses = [];
    old.sweep();
    old.sweep();
    for (const name of names) {
      expect(read(path.join(folder, name, "notes.txt"))).toBe("mine\n");
    }
    expect([...f.warnings].sort()).toEqual(
      names
        .map(
          (name) =>
            `Old plugin folder left as it is: ${path.join(folder, name)}: no sync put it there. To end this message, move it somewhere else`,
        )
        .sort(),
    );
  });

  test("puts a folder back that was edited between the check and the move", () => {
    const { f, plugin, file, old, folder } = replaced();
    write(path.join(plugin, "2", "skills", "SKILL.md"), "two\n");
    f.codexProcesses = [];
    old.sweep([
      {
        loaded: path.join(plugin, "2"),
        complete: () => true,
        known: () => {
          write(file, "my edit\n");
          return true;
        },
      },
    ]);
    expect(read(file)).toBe("my edit\n");
    expect(f.warnings).toEqual([
      `Old plugin folder left in place, because it doesn't hold what a sync put there: ${path.join(plugin, "1")}`,
    ]);
    expect(fs.readdirSync(folder)).toHaveLength(1);
  });

  test("keeps every process for a folder whose record was repaired", () => {
    const { f, plugin, old, folder } = replaced();
    const next = "1+notes.20260101T000000Z.0123456789ab";
    write(path.join(plugin, next, "skills", "SKILL.md"), "two\n");
    const loaded = {
      loaded: path.join(plugin, next),
      complete: () => true,
      known: () => true,
    };
    old.sweep([loaded]);
    const [entry = ""] = store(f);
    write(path.join(folder, entry, "kept.json"), "{");
    // By its start, 20 is a later session.
    const later = new OldPlugins(f.roots, {
      warn: () => {},
      processes: () =>
        new Map([["20:2", { program: "codex", started: Date.now() }]]),
    });
    later.sweep([loaded]);
    later.sweep([loaded]);
    expect(folders(f)).toContain(path.join(plugin, "1"));
  });

  test("left in place isn't counted with those that go", () => {
    const { f, plugin, old, folder } = replaced();
    const first = path.join(plugin, "1+notes.20260101T000000Z.0123456789ab");
    write(path.join(first, "skills", "SKILL.md"), "two\n");
    const known = {
      loaded: first,
      complete: () => true,
      known: () => false,
    };
    f.codexProcesses = [];
    old.sweep([known]);
    expect(f.warnings).toHaveLength(1);
    // The folder that took over goes, so the processes are listed again.
    const second = path.join(plugin, "1+notes.20260102T000000Z.0123456789ab");
    fs.renameSync(first, second);
    f.codexProcesses = ["10:1"];
    old.sweep([{ ...known, loaded: second }]);
    const at = Date.now() / 1000 - 5 * 86_400;
    for (const entry of store(f)) {
      fs.utimesSync(path.join(folder, entry, "kept.json"), at, at);
    }
    old.sweep([{ ...known, loaded: second }]);
    expect(f.warnings).toHaveLength(1);
  });

  /** Version 1 taken out of the cache with an edit in it, and its record, as a sync leaves them that was killed. */
  function takenOut() {
    const made = replaced();
    const { f, plugin, file, old, folder } = made;
    write(path.join(plugin, "2", "skills", "SKILL.md"), "two\n");
    const loaded = {
      loaded: path.join(plugin, "2"),
      complete: () => true,
      known: () => false,
    };
    old.sweep([loaded]);
    const [entry = ""] = store(f);
    write(file, "my edit\n");
    fs.renameSync(path.join(plugin, "1"), path.join(folder, `.old-${entry}`));
    f.codexProcesses = [];
    return { ...made, loaded };
  }

  test("puts a folder back after a run that was killed right after the move", () => {
    const { f, plugin, file, old, loaded } = takenOut();
    old.sweep([loaded]);
    expect(read(file)).toBe("my edit\n");
    expect(f.warnings).toEqual([
      `Old plugin folder left in place, because it doesn't hold what a sync put there: ${path.join(plugin, "1")}`,
    ]);
  });

  test("keeps and names a folder whose place is taken", () => {
    const { f, file, old, loaded, folder } = takenOut();
    write(file, "a later save\n");
    old.sweep([loaded]);
    old.sweep([loaded]);
    // Its place is free again, and the record goes.
    fs.rmSync(path.dirname(path.dirname(file)), { recursive: true });
    old.sweep([loaded]);
    old.sweep([loaded]);
    const [stranded = "", ...others] = store(f);
    expect(others).toEqual([]);
    expect(read(path.join(folder, stranded, "skills", "SKILL.md"))).toBe(
      "my edit\n",
    );
    expect(
      f.warnings.filter((line) => line.includes(path.join(folder, stranded))),
    ).toEqual([
      `Old plugin folder left as it is: ${path.join(folder, stranded)}: a sync took it out of the plugin cache and couldn't put it back, so it can hold an edit. To end this message, move it somewhere else`,
    ]);
  });

  test("puts a folder back that can be read neither before the move nor after it", () => {
    const { f, plugin, file, old } = replaced((made) => {
      // As an editor's lock.
      fs.symlinkSync("nobody", path.join(made, "1", ".#SKILL.md"));
    });
    write(path.join(plugin, "2", "skills", "SKILL.md"), "two\n");
    f.codexProcesses = [];
    old.sweep([
      {
        loaded: path.join(plugin, "2"),
        complete: () => true,
        known: () => true,
      },
    ]);
    expect(read(file)).toBe("one\n");
  });

  test("copies a folder for every process that runs when its record names no folder that took over", () => {
    const { f, plugin, file, old, install } = replaced();
    // Without a time in its name, no folder is known to have taken over.
    const newest = path.join(plugin, "2");
    write(path.join(newest, "skills", "SKILL.md"), "two\n");
    old.sweep([{ loaded: newest, complete: () => true, known: () => true }]);
    fs.rmSync(newest, { recursive: true });
    f.codexProcesses = ["10:1", "20:2"];
    old.replacing([plugin], install);
    f.codexProcesses = ["20:2"];
    old.sweep();
    expect(read(file)).toBe("one\n");
  });

  test("keeps a process that was listed when a start time fits no longer", () => {
    const { f, plugin } = replaced();
    const next = "1+notes.20260101T000000Z.0123456789ab";
    write(path.join(plugin, next, "skills", "SKILL.md"), "two\n");
    const loaded = {
      loaded: path.join(plugin, next),
      complete: () => true,
      known: () => true,
    };
    const old = new OldPlugins(f.roots, {
      warn: () => {},
      processes: () =>
        new Map([
          ["10:1", { program: "codex", started: Date.UTC(2026, 0, 3) }],
        ]),
    });
    // The start lies in the future, and then it doesn't.
    setSystemTime(new Date("2026-01-02T00:00:00Z"));
    old.sweep([loaded]);
    forgetNext(f);
    setSystemTime(new Date("2026-01-04T00:00:00Z"));
    old.sweep([loaded]);
    old.sweep([loaded]);
    expect(folders(f)).toContain(path.join(plugin, "1"));
  });

  test("copies a folder left in place for every process that runs", () => {
    const { f, plugin, file, old, install } = replaced();
    const next = path.join(plugin, "1+notes.20260101T000000Z.0123456789ab");
    write(path.join(next, "skills", "SKILL.md"), "two\n");
    f.codexProcesses = [];
    old.sweep([{ loaded: next, complete: () => true, known: () => false }]);
    f.codexProcesses = ["20:2"];
    old.replacing([plugin], install);
    expect(read(file)).toBe("one\n");
  });

  test("keeps the folder for a session that began during the install", () => {
    const { f, plugin, file, old, install } = replaced();
    old.replacing([plugin], () => {
      f.codexProcesses = ["10:1", "20:2"];
      install();
    });
    f.codexProcesses = ["20:2"];
    old.sweep();
    expect(read(file)).toBe("one\n");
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
    write(path.join(folder, ".new-abcdefg1", "tree", "SKILL.md"), "part\n");
    write(
      path.join(folder, `.gone-${"a".repeat(64)}`, "tree", "SKILL.md"),
      "part\n",
    );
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

  test("copies nothing when no Codex runs", () => {
    // A copy would fail on this link, and say so.
    const { f, plugin, old, install } = replaced((folder) => {
      fs.symlinkSync("missing", path.join(folder, "1", "broken"));
    });
    f.codexProcesses = [];
    old.replacing([plugin], install);
    expect([store(f), f.warnings]).toEqual([[], []]);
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
    write(path.join(proc, "stat"), "cpu 1 2\nbtime 1000\nprocesses 9\n");
    stat(1, "systemd", "S", 1);
    stat(process.pid, "bun", "R", 2);
    stat(10, "codex", "S", 100);
    stat(11, "codex-x86_64-un", "R", 200);
    stat(12, "codex", "Z", 300);
    stat(13, "my (codex) S 1", "S", 400);
    stat(14, "codex-notes", "S", 500);
    fs.mkdirSync(path.join(proc, "15"));
    write(path.join(proc, "uptime"), "1 1\n");
    const found = (first: number | null, second: number | null) =>
      new Map([
        ["10:100", { program: "codex", started: first }],
        ["11:200", { program: "codex-x86_64-un", started: second }],
      ]);
    expect(linuxCodexProcesses(proc, false)).toEqual(
      found(1_001_000, 1_002_000),
    );
    expect(linuxCodexProcesses(proc, true)).toEqual(found(null, null));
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
          {
            program: "/Applications/Codex.app/Contents/MacOS/Codex",
            started: Date.UTC(2026, 11, 22, 20, 38, 33),
          },
        ],
        [
          "23000:Tue Dec 1 20:38:38 2026",
          {
            program: "/Applications/Codex.app/Contents/Resources/codex",
            started: Date.UTC(2026, 11, 1, 20, 38, 38),
          },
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

describe("codexOutranks", () => {
  test("accepts semver and build-metadata upgrades, rejects downgrades and non-semver", () => {
    expect(
      codexOutranks(
        "4.13.21+notes.20261226T132549Z.bbb",
        "4.13.20+notes.20261226T120647Z.aaa",
      ),
    ).toBe(true);
    expect(codexOutranks("4.10.0+notes.2", "4.9.0+notes.1")).toBe(true);
    expect(
      codexOutranks(
        "4.13.21+notes.20261226T130000Z.bbb",
        "4.13.21+notes.20261226T120000Z.aaa",
      ),
    ).toBe(true);
    expect(codexOutranks("4.13.21+notes.20261226T130000Z.bbb", "4.13.21")).toBe(
      true,
    );
    expect(codexOutranks("2.0.0", "1.0.0")).toBe(true);

    expect(
      codexOutranks(
        "4.13.20+notes.20261226T120647Z.aaa",
        "4.13.21+notes.20261226T132549Z.bbb",
      ),
    ).toBe(false);
    expect(codexOutranks("4.13.21", "4.13.21+notes.20261226T130000Z.bbb")).toBe(
      false,
    );
    expect(codexOutranks("2.0.0", "2.0.0")).toBe(false);
    expect(codexOutranks("1.0.0", "local")).toBe(false);
    expect(codexOutranks("1.0.0", "1.0.0-alpha.1")).toBe(false);
  });
});

describe.skipIf(process.platform === "win32")(
  "a hook-bearing plugin folder that an update replaces",
  () => {
    const hookFile = JSON.stringify({
      hooks: {
        SessionStart: [
          { hooks: [{ type: "command", command: "true", timeout: 5 }] },
        ],
      },
    });

    function releaseHooked(f: Fixture, version: string, tag = version): void {
      reviseKit(
        f,
        {
          "ordinary.txt": `release ${tag}\n`,
          "hooks/hooks.json": hookFile,
        },
        version,
      );
    }

    function expectRealDir(where: string): void {
      const stat = fs.lstatSync(where, { throwIfNoEntry: false });
      expect(stat?.isDirectory()).toBe(true);
      expect(stat?.isSymbolicLink()).toBe(false);
    }

    function expectSymlink(where: string): void {
      const stat = fs.lstatSync(where, { throwIfNoEntry: false });
      expect(stat?.isSymbolicLink()).toBe(true);
    }

    function entryHashOf(where: string): string {
      return new Bun.CryptoHasher("sha256").update(where).digest("hex");
    }

    test("stays a real directory across upgrades in ~/.codex and retires per session", async () => {
      setSystemTime(new Date("2026-12-26T12:00:00Z"));
      const f = fixture();
      releaseHooked(f, "1.0.0");
      await sync(f);
      const firstPath = installed(f) ?? "";
      const first = listing(firstPath);
      f.codexProcesses = ["10:1"];

      setSystemTime(new Date("2026-12-26T12:05:00Z"));
      releaseHooked(f, "2.0.0");
      expect(await update(f)).toBe(0);
      expectRealDir(firstPath);
      expect(lost(first)).toEqual([]);
      expect(path.basename(installed(f) ?? "")).toStartWith("2.0.0");

      const fourDaysAgo = new Date("2026-12-22T12:00:00Z");
      const now = new Date("2026-12-26T12:05:00Z");
      for (const name of store(f)) {
        fs.utimesSync(
          path.join(
            f.roots.codexHome,
            "dotfiles",
            "old-plugins",
            name,
            "kept.json",
          ),
          fourDaysAgo,
          fourDaysAgo,
        );
      }
      expect(await update(f)).toBe(0);
      expect(f.warnings).toHaveLength(1);
      expect(f.warnings[0]).toMatch(
        /^Old Codex plugin folders take .* MB and are up to 4 days old\. They go once these Codex processes have ended: PID 10 \(codex\)$/,
      );
      f.warnings.length = 0;
      for (const name of store(f)) {
        fs.utimesSync(
          path.join(
            f.roots.codexHome,
            "dotfiles",
            "old-plugins",
            name,
            "kept.json",
          ),
          now,
          now,
        );
      }

      const secondPath = installed(f) ?? "";
      const second = listing(secondPath);
      f.codexProcesses = ["10:1", "20:2"];
      setSystemTime(new Date("2026-12-26T12:10:00Z"));
      releaseHooked(f, "3.0.0");
      expect(await update(f)).toBe(0);
      expectRealDir(firstPath);
      expectRealDir(secondPath);
      expect([...lost(first), ...lost(second)]).toEqual([]);

      f.codexProcesses = ["20:2"];
      expect(await update(f)).toBe(0);
      expect(lost(first)).toEqual([...first.keys()]);
      expect(fs.existsSync(firstPath)).toBe(false);
      expectRealDir(secondPath);

      f.codexProcesses = [];
      oldPlugins(f).sweep([
        {
          loaded: installed(f) ?? "",
          complete: () => false,
          known: () => true,
        },
      ]);
      expectRealDir(secondPath);

      expect(await update(f)).toBe(0);
      expect(lost(second)).toEqual([...second.keys()]);
      expect(store(f)).toEqual([]);
      expect(folders(f)).toEqual([installed(f) ?? ""]);
      expect(f.warnings).toEqual([]);
    });

    test("comes back as a real directory after an update was killed once Codex deleted it", async () => {
      const f = fixture();
      releaseHooked(f, "1.0.0");
      await sync(f);
      const firstPath = installed(f) ?? "";
      const session = listing(firstPath);
      f.codexProcesses = ["10:1"];
      releaseHooked(f, "2.0.0");
      const script = write(
        path.join(f.bin, "killed-hooked.ts"),
        `import * as fs from "node:fs";
import * as path from "node:path";
import { DeviceRoots } from ${JSON.stringify(path.resolve(import.meta.dir, "../src/index.ts"))};
import { OldPlugins } from ${JSON.stringify(path.resolve(import.meta.dir, "../src/codex-host/old-plugins.ts"))};
const [home, engine, plugin, source] = process.argv.slice(2);
new OldPlugins(DeviceRoots.current({ home, engine, env: {} }), { warn: console.error, processes: () => new Map([["10:1", { program: "codex", started: null }]]) }).replacing([plugin], () => {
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
      expectRealDir(firstPath);
      expect(lost(session)).toEqual([]);
      expect(path.basename(installed(f) ?? "")).toStartWith("2.0.0");
    });

    test("falls back to a symlink on downgrade so Codex still loads the lower version", async () => {
      const f = fixture();
      releaseHooked(f, "2.0.0");
      await sync(f);
      const beforePath = installed(f) ?? "";
      const session = listing(beforePath);
      f.codexProcesses = ["10:1"];

      releaseHooked(f, "1.0.0");
      expect(await update(f)).toBe(0);
      expectSymlink(beforePath);
      expect(lost(session)).toEqual([]);
      expect(path.basename(installed(f) ?? "")).toStartWith("1.0.0");

      f.codexProcesses = [];
      expect(await update(f)).toBe(0);
      expect(lost(session)).toEqual([...session.keys()]);
      expect(store(f)).toEqual([]);
    });

    test("stays a real directory in an account home on version and content upgrades, retires cleanly, and preserves edits", async () => {
      const f = fixture();
      releaseHooked(f, "4.13.20");
      await sync(f);
      const profile = path.join(f.roots.home, "accounts", "pool", "home");
      const cache = path.join(profile, "plugins", "cache", "personal", "kit");
      write(
        path.join(profile, "config.toml"),
        '[plugins."kit@personal"]\nenabled = true\n',
      );
      const accepted = installed(f) ?? "";
      const firstMirror = path.join(cache, path.basename(accepted));
      fs.cpSync(accepted, firstMirror, { recursive: true });
      f.setup = {
        ...f.setup,
        accountHomes: { linux: ["accounts/*/home"] },
      };

      const firstSession = listing(firstMirror);
      f.codexProcesses = ["10:1"];

      releaseHooked(f, "4.13.21");
      expect(await update(f)).toBe(0);
      expectRealDir(firstMirror);
      expect(lost(firstSession)).toEqual([]);

      expect(await update(f)).toBe(0);
      expectRealDir(firstMirror);

      const secondMirror = path.join(cache, path.basename(installed(f) ?? ""));
      const secondSession = listing(secondMirror);
      f.codexProcesses = ["10:1", "20:2"];
      releaseHooked(f, "4.13.21", "4.13.21-b");
      expect(await update(f)).toBe(0);
      expectRealDir(firstMirror);
      expectRealDir(secondMirror);
      expect([...lost(firstSession), ...lost(secondSession)]).toEqual([]);

      f.codexProcesses = ["20:2"];
      expect(await update(f)).toBe(0);
      expect(fs.existsSync(firstMirror)).toBe(false);
      expectRealDir(secondMirror);

      write(path.join(secondMirror, "ordinary.txt"), "local edit\n");
      f.codexProcesses = [];
      expect(await update(f)).toBe(0);
      expectRealDir(secondMirror);
      expect(read(path.join(secondMirror, "ordinary.txt"))).toBe(
        "local edit\n",
      );
      expect(f.warnings).toContain(
        `Old plugin folder left in place, because it doesn't hold what a sync put there: ${secondMirror}`,
      );
    });

    test("keeps the sole remaining restored directory in an account home if the newer version disappears", async () => {
      const f = fixture();
      releaseHooked(f, "1.0.0");
      await sync(f);
      const profile = path.join(f.roots.home, "accounts", "pool", "home");
      const cache = path.join(profile, "plugins", "cache", "personal", "kit");
      write(
        path.join(profile, "config.toml"),
        '[plugins."kit@personal"]\nenabled = true\n',
      );
      const accepted = installed(f) ?? "";
      const firstMirror = path.join(cache, path.basename(accepted));
      fs.cpSync(accepted, firstMirror, { recursive: true });
      f.setup = {
        ...f.setup,
        accountHomes: { linux: ["accounts/*/home"] },
      };

      f.codexProcesses = ["10:1"];
      releaseHooked(f, "2.0.0");
      expect(await update(f)).toBe(0);
      expectRealDir(firstMirror);

      const secondMirror = path.join(cache, path.basename(installed(f) ?? ""));
      fs.rmSync(secondMirror, { recursive: true });
      f.codexProcesses = [];
      oldPlugins(f).sweep([]);
      expectRealDir(firstMirror);
    });

    test("cross-device EXDEV retirement preserves a concurrent edit, retires clean folders, strands edits if path is taken, and recovers leftovers", async () => {
      const f = fixture();
      releaseHooked(f, "1.0.0");
      await sync(f);
      const firstPath = installed(f) ?? "";
      f.codexProcesses = ["10:1"];

      releaseHooked(f, "2.0.0");
      expect(await update(f)).toBe(0);
      expectRealDir(firstPath);

      const oldStore = path.join(f.roots.codexHome, "dotfiles", "old-plugins");
      const entryHash = entryHashOf(firstPath);
      const realRename = fs.renameSync;

      let injected = false;
      const concurrentSpy = spyOn(fs, "renameSync").mockImplementation(
        (from, to) => {
          if (
            String(from) === firstPath &&
            String(to) === path.join(oldStore, `.old-${entryHash}`)
          ) {
            injected = true;
            write(path.join(firstPath, "ordinary.txt"), "concurrent edit\n");
            throw Object.assign(new Error("EXDEV"), { code: "EXDEV" });
          }
          return realRename(from, to);
        },
      );
      try {
        f.codexProcesses = [];
        expect(await update(f)).toBe(0);
      } finally {
        concurrentSpy.mockRestore();
      }
      expect(injected).toBe(true);
      expectRealDir(firstPath);
      expect(read(path.join(firstPath, "ordinary.txt"))).toBe(
        "concurrent edit\n",
      );
      expect(
        JSON.parse(read(path.join(oldStore, entryHash, "kept.json"))),
      ).toMatchObject({ left: true });
      expect(f.warnings).toContain(
        `Old plugin folder left in place, because it doesn't hold what a sync put there: ${firstPath}`,
      );
      expect(
        fs
          .readdirSync(path.dirname(firstPath))
          .filter((name) => name.startsWith(".old-")),
      ).toEqual([]);

      const takenFixture = fixture();
      releaseHooked(takenFixture, "1.0.0");
      await sync(takenFixture);
      const takenPath = installed(takenFixture) ?? "";
      takenFixture.codexProcesses = ["10:1"];
      releaseHooked(takenFixture, "2.0.0");
      expect(await update(takenFixture)).toBe(0);
      const takenStore = path.join(
        takenFixture.roots.codexHome,
        "dotfiles",
        "old-plugins",
      );
      const takenHash = entryHashOf(takenPath);
      const takenAside = path.join(
        path.dirname(takenPath),
        `.old-${takenHash}`,
      );
      const takenSpy = spyOn(fs, "renameSync").mockImplementation(
        (from, to) => {
          const fromText = String(from);
          const toText = String(to);
          if (
            fromText === takenPath &&
            toText === path.join(takenStore, `.old-${takenHash}`)
          ) {
            write(path.join(takenPath, "ordinary.txt"), "stranded edit\n");
            throw Object.assign(new Error("EXDEV"), { code: "EXDEV" });
          }
          if (fromText === takenAside && toText === takenPath) {
            write(path.join(takenPath, "blocker.txt"), "taken\n");
            throw Object.assign(new Error("EEXIST"), { code: "EEXIST" });
          }
          if (
            fromText === takenAside &&
            path.basename(toText).startsWith("edited-")
          ) {
            throw Object.assign(new Error("EXDEV"), { code: "EXDEV" });
          }
          return realRename(from, to);
        },
      );
      try {
        takenFixture.codexProcesses = [];
        oldPlugins(takenFixture).sweep([
          {
            loaded: installed(takenFixture) ?? "",
            complete: () => true,
            known: () => true,
          },
        ]);
      } finally {
        takenSpy.mockRestore();
      }
      const stranded = store(takenFixture).find((name) =>
        name.startsWith("edited-"),
      );
      expect(stranded).toBeDefined();
      expect(read(path.join(takenStore, stranded ?? "", "ordinary.txt"))).toBe(
        "stranded edit\n",
      );
      expect(fs.existsSync(takenAside)).toBe(false);

      const cleanFixture = fixture();
      releaseHooked(cleanFixture, "1.0.0");
      await sync(cleanFixture);
      const cleanPath = installed(cleanFixture) ?? "";
      cleanFixture.codexProcesses = ["10:1"];
      releaseHooked(cleanFixture, "2.0.0");
      expect(await update(cleanFixture)).toBe(0);
      const cleanStore = path.join(
        cleanFixture.roots.codexHome,
        "dotfiles",
        "old-plugins",
      );
      const cleanHash = entryHashOf(cleanPath);
      const cleanSpy = spyOn(fs, "renameSync").mockImplementation(
        (from, to) => {
          if (
            String(from) === cleanPath &&
            String(to) === path.join(cleanStore, `.old-${cleanHash}`)
          ) {
            throw Object.assign(new Error("EXDEV"), { code: "EXDEV" });
          }
          return realRename(from, to);
        },
      );
      try {
        cleanFixture.codexProcesses = [];
        expect(await update(cleanFixture)).toBe(0);
      } finally {
        cleanSpy.mockRestore();
      }
      expect(fs.existsSync(cleanPath)).toBe(false);
      expect(store(cleanFixture)).toEqual([]);
      expect(
        fs
          .readdirSync(path.dirname(cleanPath))
          .filter((name) => name.startsWith(".")),
      ).toEqual([]);

      const crashFixture = fixture();
      releaseHooked(crashFixture, "1.0.0");
      await sync(crashFixture);
      const crashPath = installed(crashFixture) ?? "";
      crashFixture.codexProcesses = ["10:1"];
      releaseHooked(crashFixture, "2.0.0");
      expect(await update(crashFixture)).toBe(0);
      const crashHash = entryHashOf(crashPath);
      const crashAside = path.join(
        path.dirname(crashPath),
        `.old-${crashHash}`,
      );
      const orphanRestore = path.join(
        path.dirname(crashPath),
        ".restore-abcd1234",
      );
      write(path.join(crashPath, "ordinary.txt"), "crash edit\n");
      fs.renameSync(crashPath, crashAside);
      fs.mkdirSync(orphanRestore, { recursive: true });
      oldPlugins(crashFixture).sweep([]);
      expectRealDir(crashPath);
      expect(read(path.join(crashPath, "ordinary.txt"))).toBe("crash edit\n");
      expect(fs.existsSync(crashAside)).toBe(false);
      expect(fs.existsSync(orphanRestore)).toBe(false);
    });

    test("cross-device EXDEV restore moves via staged copy, falls back to symlink on failure, and cleans up interrupted copy removal", async () => {
      const f = fixture();
      releaseHooked(f, "1.0.0");
      await sync(f);
      const firstPath = installed(f) ?? "";
      const first = listing(firstPath);
      f.codexProcesses = ["10:1"];

      const realRename = fs.renameSync;
      let exdevRestored = false;
      const exdevSpy = spyOn(fs, "renameSync").mockImplementation(
        (from, to) => {
          if (
            String(from).endsWith(`${path.sep}tree`) &&
            String(to) === firstPath &&
            !String(from).includes(".restore-")
          ) {
            exdevRestored = true;
            throw Object.assign(new Error("EXDEV"), { code: "EXDEV" });
          }
          return realRename(from, to);
        },
      );
      try {
        releaseHooked(f, "2.0.0");
        expect(await update(f)).toBe(0);
      } finally {
        exdevSpy.mockRestore();
      }
      expect(exdevRestored).toBe(true);
      expectRealDir(firstPath);
      expect(lost(first)).toEqual([]);

      const oldStore = path.join(f.roots.codexHome, "dotfiles", "old-plugins");
      const entryHash = entryHashOf(firstPath);
      const leftoverTree = path.join(oldStore, entryHash, "tree");
      fs.cpSync(firstPath, leftoverTree, { recursive: true });
      oldPlugins(f).sweep([]);
      expect(fs.existsSync(leftoverTree)).toBe(false);
      expectRealDir(firstPath);
      expect(store(f)).toContain(entryHash);

      const failFixture = fixture();
      releaseHooked(failFixture, "1.0.0");
      await sync(failFixture);
      const failPath = installed(failFixture) ?? "";
      failFixture.codexProcesses = ["10:1"];
      const failSpy = spyOn(fs, "renameSync").mockImplementation((from, to) => {
        if (
          String(to) === failPath &&
          String(from).endsWith(`${path.sep}tree`)
        ) {
          if (String(from).includes(".restore-")) {
            throw Object.assign(new Error("EACCES"), { code: "EACCES" });
          }
          throw Object.assign(new Error("EXDEV"), { code: "EXDEV" });
        }
        return realRename(from, to);
      });
      try {
        releaseHooked(failFixture, "2.0.0");
        expect(await update(failFixture)).toBe(0);
      } finally {
        failSpy.mockRestore();
      }
      expectSymlink(failPath);
      const failHash = entryHashOf(failPath);
      expect(
        JSON.parse(
          read(
            path.join(
              failFixture.roots.codexHome,
              "dotfiles",
              "old-plugins",
              failHash,
              "kept.json",
            ),
          ),
        ),
      ).not.toHaveProperty("restored");
    });
  },
);
