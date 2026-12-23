// The version folders that an update replaces, for the Codex sessions that began before it.
import { afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { Effect } from "effect";
import {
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
      codexProcesses: codexProcesses ?? (() => f.codexProcesses),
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
new OldPlugins(DeviceRoots.current({ home, engine, env: {} }), { warn: console.error }).replacing([plugin], () => {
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
      write(path.join(f.roots.codexHome, "dotfiles", "old-plugins"), "");
      release(f, "2.0.0");
      expect(await update(f)).toBe(0);
      expect(path.basename(installed(f) ?? "")).toStartWith("2.0.0");
      expect(f.warnings.join("\n")).toContain(
        `Old plugin folder not kept for running Codex sessions: ${old}: `,
      );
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
    stat(10, "codex", "S", 100);
    stat(11, "codex-x86_64-un", "R", 200);
    stat(12, "codex", "Z", 300);
    stat(13, "my (codex) S 1", "S", 400);
    stat(14, "codex-notes", "S", 500);
    fs.mkdirSync(path.join(proc, "15"));
    write(path.join(proc, "uptime"), "1 1\n");
    expect([...linuxCodexProcesses(proc)].sort()).toEqual(["10:100", "11:200"]);
    expect(() => linuxCodexProcesses(path.join(proc, "missing"))).toThrow(
      "ENOENT",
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
`),
    ).toEqual([
      "21393:Tue Dec 22 20:38:33 2026",
      "23000:Tue Dec 1 20:38:38 2026",
    ]);
  });

  test("on macOS fail with what ps said", () => {
    expect(() => ps("ps: not permitted\n", 1)).toThrow(
      "ps failed: ps: not permitted",
    );
    expect(() => ps("")).toThrow("ps listed no process");
  });
});
