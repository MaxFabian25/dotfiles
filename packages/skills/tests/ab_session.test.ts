import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import * as BunFileSystem from "@effect/platform-bun/BunFileSystem";
import { Effect, Fiber, Layer } from "effect";
import type { FileSystem } from "effect";
import { TestClock } from "effect/testing";
import { recordingStdio } from "../src/lib/cli.ts";
import type { Stdio } from "../src/lib/cli.ts";
import { Processes } from "../src/lib/processes.ts";
import {
  approveCommand,
  attachError,
  close,
  daemonPid,
  describeClient,
  ownedBy,
  REFUSED,
  STILL_ON,
  stopDaemon,
} from "../src/browser-and-computer-use/scripts/ab_session.ts";
import type {
  Closing,
  Host,
} from "../src/browser-and-computer-use/scripts/ab_session.ts";
import {
  defaultProfile,
  knownProfiles,
  profileAt,
} from "../src/browser-and-computer-use/lib/remote-debugging.ts";
import { atspi, fakeBus } from "./dbus-fake-bus.ts";
import { LISTS_SOCKETS, standInChrome } from "./stand-in-chrome.ts";
import type { Outcome } from "../src/browser-and-computer-use/lib/remote-debugging.ts";

const SCRIPTS = path.resolve(
  import.meta.dir,
  "../src/browser-and-computer-use/scripts",
);
const SCRIPT = path.join(SCRIPTS, "ab_session.ts");
const unix = process.platform === "win32" ? test.skip : test;
const linux = process.platform === "linux" ? test : test.skip;

let root = "";
beforeEach(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "ab-session-")));
});
afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

// A stand-in agent-browser in a folder of its own, running this shell body.
const tool = (folder: string, body: string) => {
  const file = path.join(root, folder, "agent-browser");
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `#!/bin/sh\n${body}\n`);
  fs.chmodSync(file, 0o755);
  return path.dirname(file);
};

const session = (
  environment: Record<string, string | undefined>,
  ...args: ReadonlyArray<string>
) => {
  const done = Bun.spawnSync(
    [process.execPath, "--no-env-file", SCRIPT, ...args],
    {
      env: environment,
      stdout: "pipe",
      stderr: "pipe",
    },
  );
  return {
    status: done.exitCode,
    stdout: done.stdout.toString(),
    stderr: done.stderr.toString(),
  };
};

describe("finding Chrome", () => {
  unix(
    "attach --approve names the folders it looked in when no browser runs there, or none as that process",
    () => {
      const environment = {
        ...process.env,
        HOME: root,
        XDG_CONFIG_HOME: undefined,
      };
      const { folder } = defaultProfile(root, {}, process.platform);
      const none = session(environment, "attach", "--approve", "x");
      expect(none.status).toBe(1);
      expect(none.stderr).toContain(
        `no browser with remote debugging on found in ${folder}, `,
      );
      const ended = Bun.spawnSync(["true"]).pid;
      fs.mkdirSync(folder, { recursive: true });
      fs.symlinkSync(
        `Some-Host-${String(ended)}`,
        path.join(folder, "SingletonLock"),
      );
      const stale = session(
        environment,
        "attach",
        `--approve=${String(ended)}`,
        "x",
      );
      expect(stale.status).toBe(1);
      expect(stale.stderr).toContain(
        `process ${String(ended)} is not the browser process of ${folder}, `,
      );
    },
  );

  test("approve runs the same attach under the prompt helper, for one prompt", () => {
    const command = approveCommand(4711, "/profile", "mine", ["get", "url"]);
    expect(command.slice(0, 4)).toEqual([
      process.execPath,
      "--no-env-file",
      `--config=${os.devNull}`,
      "--install=disable",
    ]);
    expect(command.slice(4, 10)).toEqual([
      path.join(SCRIPTS, "approve_attach.ts"),
      "--pid",
      "4711",
      "--max",
      "1",
      "--",
    ]);
    expect(command.slice(10)).toEqual([
      process.execPath,
      "--no-env-file",
      `--config=${os.devNull}`,
      "--install=disable",
      SCRIPT,
      "attach",
      "--direct=/profile",
      "mine",
      "get",
      "url",
    ]);
  });
});

describe("a session", () => {
  unix(
    "runs the pinned agent-browser ahead of an older one on the path",
    () => {
      const older = tool("older", "echo older");
      const environment = {
        ...process.env,
        HOME: root,
        PATH: `${older}${path.delimiter}${process.env["PATH"] ?? ""}`,
      };
      expect(
        session(
          environment,
          "start",
          "one",
          "--",
          "open",
          "about:blank",
        ).stdout.trim(),
      ).toBe("older");
      tool(".local/share/mise/shims", "echo pinned");
      expect(
        session(
          environment,
          "start",
          "two",
          "--",
          "open",
          "about:blank",
        ).stdout.trim(),
      ).toBe("pinned");
    },
  );

  unix("later commands run on the display the session started on", () => {
    const bin = tool("bin", 'echo "$DISPLAY ${WAYLAND_DISPLAY-unset}"');
    const base: Record<string, string | undefined> = {
      ...process.env,
      HOME: root,
      PATH: `${bin}${path.delimiter}${process.env["PATH"] ?? ""}`,
    };
    delete base["DISPLAY"];
    delete base["WAYLAND_DISPLAY"];
    const hidden = { ...base, DISPLAY: ":99" };
    const desktop = { ...base, DISPLAY: ":0", WAYLAND_DISPLAY: "wayland-0" };
    expect(
      session(hidden, "start", "hid", "--headed", "--", "open", "about:blank")
        .stdout,
    ).toBe(":99 unset\n");
    expect(session(desktop, "run", "hid", "get", "url").stdout).toBe(
      ":99 unset\n",
    );
    expect(session(desktop, "close", "hid").stdout).toBe(":99 unset\n");
    expect(
      session(desktop, "start", "top", "--headed", "--", "open", "about:blank")
        .stdout,
    ).toBe(":0 wayland-0\n");
    expect(session(hidden, "run", "top", "get", "url").stdout).toBe(
      ":0 wayland-0\n",
    );
    const moved = session(
      hidden,
      "start",
      "top",
      "--headed",
      "--",
      "open",
      "about:blank",
    );
    expect([moved.status, moved.stdout]).toEqual([1, ""]);
    expect(moved.stderr).toBe(
      'ab_session: top already runs with {"flags":["--headed"' +
        (process.platform === "linux"
          ? ',"--args","--force-renderer-accessibility"'
          : "") +
        '],"display":{"DISPLAY":":0","WAYLAND_DISPLAY":"wayland-0"}}; close it first\n',
    );
  });

  unix(
    "a second start with the same flags goes on, whichever browser the session joined",
    () => {
      const bin = tool("bin", 'echo "$*"');
      const environment = {
        ...process.env,
        HOME: root,
        DISPLAY: ":9",
        WAYLAND_DISPLAY: "wayland-9",
        PATH: `${bin}${path.delimiter}${process.env["PATH"] ?? ""}`,
      };
      const folder = path.join(root, ".local/state/agent-browser-sessions");
      fs.mkdirSync(folder, { recursive: true });
      for (const browser of [null, "/home/u/.config/google-chrome"]) {
        fs.writeFileSync(
          path.join(folder, "mine.json"),
          JSON.stringify({
            flags: ["--pin-tab"],
            display: { DISPLAY: ":9", WAYLAND_DISPLAY: "wayland-9" },
            browser,
          }),
        );
        expect(
          session(environment, "start", "mine", "--pin-tab", "--", "get"),
        ).toEqual({
          status: 0,
          stdout: "--session mine --pin-tab get\n",
          stderr: "",
        });
      }
    },
  );

  unix(
    "a session that an earlier version saved goes on, and saved flags of another shape end in one sentence",
    () => {
      const bin = tool("bin", 'echo "$* on ${DISPLAY-unset}"');
      const environment = {
        ...process.env,
        HOME: root,
        DISPLAY: ":9",
        PATH: `${bin}${path.delimiter}${process.env["PATH"] ?? ""}`,
      };
      const folder = path.join(root, ".local/state/agent-browser-sessions");
      fs.mkdirSync(folder, { recursive: true });
      const save = (name: string, text: string) => {
        const file = path.join(folder, `${name}.json`);
        fs.writeFileSync(file, text);
        return file;
      };
      // Spaces after the separators and letters escaped, as the state files of 24 December 2026 and before have them.
      save(
        "old",
        '{"flags": ["--profile", "/tmp/\\u00d8"], "display": {"WAYLAND_DISPLAY": null, "DISPLAY": ":7"}, "browser": null}',
      );
      expect(session(environment, "run", "old", "get", "url").stdout).toBe(
        "--session old --profile /tmp/Ø get url on :7\n",
      );
      const unreadable = path.join(folder, "folder.json");
      fs.mkdirSync(unreadable);
      expect(session(environment, "run", "folder", "get", "url")).toEqual({
        status: 1,
        stdout: "",
        stderr: `ab_session: ${unreadable} holds no list of flags: EISDIR: illegal operation on a directory, read (${unreadable})\n`,
      });
      for (const text of ["[]", '{"flags": "--headed"}', '{"flags": [']) {
        const file = save("odd", text);
        const done = session(environment, "run", "odd", "get", "url");
        expect([done.status, done.stdout]).toEqual([1, ""]);
        expect(done.stderr).toStartWith(
          `ab_session: ${file} holds no list of flags: `,
        );
        expect(done.stderr.split("\n")).toHaveLength(2);
      }
    },
  );

  linux(
    "a headed session starts Chrome readable by accessibility tools on every command",
    () => {
      const bin = tool("bin", 'printf "%s|" "$@"');
      const environment = {
        ...process.env,
        HOME: root,
        PATH: `${bin}${path.delimiter}${process.env["PATH"] ?? ""}`,
      };
      const run = (...args: ReadonlyArray<string>) =>
        session(environment, ...args).stdout;
      const flag = "--force-renderer-accessibility";
      expect(
        run("start", "seen", "--headed", "--", "open", "about:blank"),
      ).toBe(`--session|seen|--headed|--args|${flag}|open|about:blank|`);
      expect(run("run", "seen", "get", "url")).toBe(
        `--session|seen|--headed|--args|${flag}|get|url|`,
      );
      expect(
        run(
          "start",
          "own",
          "--headed",
          "--args",
          "--no-sandbox",
          "--",
          "get",
          "url",
        ),
      ).toBe(`--session|own|--headed|--args|--no-sandbox,${flag}|get|url|`);
      expect(
        run(
          "start",
          "lines",
          "--headed",
          "--args=--a\n--b",
          "--",
          "get",
          "url",
        ),
      ).toBe(`--session|lines|--headed|--args|--a\n--b\n${flag}|get|url|`);
      expect(
        run(
          "start",
          "twice",
          "--headed",
          "--args",
          `--a,${flag}`,
          "--",
          "get",
          "url",
        ),
      ).toBe(`--session|twice|--headed|--args|--a,${flag}|get|url|`);
      expect(run("start", "quiet", "--", "get", "url")).toBe(
        "--session|quiet|get|url|",
      );
    },
  );

  // What a script says of a system on which Google Chrome never ran.
  const nothingRead = () =>
    `ab_session: remote debugging may still be on in ${defaultProfile(root, {}, process.platform).folder}: no Local State was found, so nothing was read\n`;

  unix(
    "a failed attach says agent-browser's error, closes the session and exits 3",
    () => {
      const bin = tool(
        "bin",
        'case "$*" in *"tab list"*) echo \'{"success": false, "error": "Chrome refused the connection"}\'; exit 1;; esac\necho "$*" >> "$HOME/closed"',
      );
      const environment = {
        ...process.env,
        HOME: root,
        XDG_CONFIG_HOME: undefined,
        XDG_RUNTIME_DIR: root,
        PATH: `${bin}${path.delimiter}${process.env["PATH"] ?? ""}`,
      };
      const done = session(environment, "attach", "mine", "get", "url");
      expect(done).toEqual({
        status: 3,
        stdout: "",
        stderr: `ab_session: mine is not attached: Chrome refused the connection\n${nothingRead()}`,
      });
      expect(fs.readFileSync(path.join(root, "closed"), "utf8")).toBe(
        "--session mine --auto-connect --pin-tab close\n",
      );
      expect(
        fs.existsSync(
          path.join(root, ".local/state/agent-browser-sessions/mine.json"),
        ),
      ).toBe(false);
    },
  );

  // Starts the session script and stops it with SIGTERM once the stand-in agent-browser waits for approval.
  const stopped = async (
    script: string,
    environment: Record<string, string | undefined>,
    ...args: ReadonlyArray<string>
  ) => {
    const child = Bun.spawn(
      [process.execPath, "--no-env-file", script, ...args],
      { env: environment, stdout: "pipe", stderr: "pipe" },
    );
    while (!fs.existsSync(path.join(root, "waiting"))) {
      await Bun.sleep(20);
    }
    child.kill("SIGTERM");
    const [status, stderr] = await Promise.all([
      child.exited,
      new Response(child.stderr).text(),
    ]);
    return { status, stderr };
  };
  const WAITS =
    'case "$*" in *"tab list"*) touch "$HOME/waiting"; exec sleep 60;; esac\necho "$*" >> "$HOME/closed"';

  unix(
    "an attach stopped while it waits for approval closes its session and says how the setting stands",
    async () => {
      const bin = tool("bin", WAITS);
      const done = await stopped(
        SCRIPT,
        {
          ...process.env,
          HOME: root,
          XDG_CONFIG_HOME: undefined,
          XDG_RUNTIME_DIR: root,
          PATH: `${bin}${path.delimiter}${process.env["PATH"] ?? ""}`,
        },
        "attach",
        "mine",
      );
      expect(done).toEqual({
        status: 3,
        stderr: `ab_session: mine is not attached: stopped by SIGTERM\n${nothingRead()}`,
      });
      expect(fs.readFileSync(path.join(root, "closed"), "utf8")).toEndWith(
        " close\n",
      );
      expect(
        fs.readdirSync(path.join(root, ".local/state/agent-browser-sessions")),
      ).toEqual([]);
    },
  );

  // The scripts with a stand-in Chrome, a stand-in agent-browser that holds a real connection to it, and an
  // accessibility bus that shows Chrome's window and no prompt, because the stand-in Chrome lets each connection in.
  describe.skipIf(!LISTS_SOCKETS)("attached to a browser", () => {
    // Ends the process that a pid file names, and says whether it still ran.
    const end = (file: string) => {
      try {
        process.kill(Number(fs.readFileSync(file, "utf8")), "SIGKILL");
        return true;
      } catch {
        return false;
      }
    };
    let bus: ReturnType<typeof fakeBus> | undefined;
    afterEach(() => {
      bus?.stop();
      bus = undefined;
      const sessions = path.join(root, "agent-browser");
      for (const file of fs.existsSync(sessions)
        ? fs.readdirSync(sessions).filter((entry) => entry.endsWith(".pid"))
        : []) {
        end(path.join(sessions, file));
      }
    });

    const known = (which: number) =>
      knownProfiles(root, {}, process.platform)[which]?.folder ?? "";
    const google = () => known(0);
    const chromium = () => known(2);
    const scripts = (more: Record<string, string> = {}, pid = process.pid) => {
      bus = fakeBus(
        atspi([
          {
            bus: ":1.5",
            pid,
            root: "/app",
            nodes: {
              "/app": { role: "application", children: ["/frame"] },
              "/frame": { role: "frame", children: ["/page"] },
              "/page": { role: "document web" },
            },
          },
        ]),
      );
      const bin = tool(
        "bin",
        `exec '${process.execPath}' --no-env-file '${path.join(import.meta.dir, "stand-in-agent-browser.ts")}' "$@"`,
      );
      const environment = {
        ...process.env,
        HOME: root,
        XDG_CONFIG_HOME: undefined,
        XDG_RUNTIME_DIR: root,
        DBUS_SESSION_BUS_ADDRESS: bus.address,
        PATH: `${bin}${path.delimiter}${process.env["PATH"] ?? ""}`,
        ...more,
      };
      const start = (...args: ReadonlyArray<string>) => {
        const child = Bun.spawn(
          [process.execPath, "--no-env-file", SCRIPT, ...args],
          { env: environment, stdout: "pipe", stderr: "pipe", detached: true },
        );
        const done = Promise.all([
          child.exited,
          new Response(child.stdout).text(),
          new Response(child.stderr).text(),
        ]).then(([status, stdout, stderr]) => ({ status, stdout, stderr }));
        return { child, done };
      };
      return {
        start,
        run: (...args: ReadonlyArray<string>) => start(...args).done,
      };
    };
    const APPROVE = `--approve=${String(process.pid)}`;
    const readBack = (folder = google()) =>
      `remote debugging is off in ${folder}: read back as off, and the port refuses connections\n`;
    const off = (folder?: string) => `ab_session: ${readBack(folder)}`;

    test("close switches the setting off over the session's own connection, without another prompt", async () => {
      const chrome = standInChrome(google());
      const { run } = scripts();
      // An attach that worked leaves the setting alone, because the session needs it.
      const attached = await run("attach", APPROVE, "one");
      expect([attached.status, attached.stdout]).toEqual([0, ""]);
      expect([chrome.savedOn(), chrome.prompts()]).toEqual([true, 1]);
      expect(await run("close", "one")).toEqual({
        status: 0,
        stdout: "",
        stderr: off(),
      });
      expect([chrome.savedOn(), chrome.prompts()]).toEqual([false, 1]);
    }, 30_000);

    test("close never cuts another task's connection, and names its session", async () => {
      const chrome = standInChrome(google());
      try {
        const other = await chrome.connect();
        const { run } = scripts();
        await run("attach", APPROVE, "one");
        await run("attach", APPROVE, "two");
        const first = await run("close", "one");
        expect(first.status).toBe(0);
        expect(first.stderr).toContain("agent-browser session two (process ");
        expect(first.stderr).toContain(`(process ${String(process.pid)})`);
        expect(other.readyState).toBe(WebSocket.OPEN);
        expect(chrome.savedOn()).toBe(true);
        other.close();
        expect((await run("close", "two")).stderr).toBe(off());
      } finally {
        await chrome.stop();
      }
    }, 30_000);

    test("of two sessions that close together, the last one switches the setting off", async () => {
      const chrome = standInChrome(google());
      const { run } = scripts();
      await run("attach", APPROVE, "one");
      await run("attach", APPROVE, "two");
      const both = await Promise.all([
        run("close", "one"),
        run("close", "two"),
      ]);
      expect(both.map(({ status }) => status)).toEqual([0, 0]);
      expect(both.filter(({ stderr }) => stderr === off())).toHaveLength(1);
      expect(chrome.savedOn()).toBe(false);
    }, 30_000);

    test("a session is judged by the browser it joined, not by Google Chrome", async () => {
      fs.mkdirSync(google(), { recursive: true });
      const other = standInChrome(chromium());
      const { run } = scripts({ STAND_IN_JOINS: chromium() });
      expect((await run("attach", "mine")).status).toBe(0);
      expect((await run("close", "mine")).stderr).toBe(off(chromium()));
      expect(other.savedOn()).toBe(false);
    }, 30_000);

    test("a port that Google Chrome used earlier does not make a session Google Chrome's", async () => {
      const other = standInChrome(chromium());
      fs.mkdirSync(google(), { recursive: true });
      fs.writeFileSync(path.join(google(), "Local State"), "{}");
      fs.writeFileSync(
        path.join(google(), "DevToolsActivePort"),
        `${String(other.port)}\n/devtools/browser/earlier`,
      );
      const { run } = scripts({ STAND_IN_JOINS: chromium() });
      await run("attach", "mine");
      expect((await run("close", "mine")).stderr).toBe(off(chromium()));
      expect(other.savedOn()).toBe(false);
    }, 30_000);

    test("--approve=PID joins the browser that runs as PID, also beside a Google Chrome", async () => {
      const chrome = standInChrome(google());
      const lock = path.join(google(), "SingletonLock");
      fs.unlinkSync(lock);
      fs.symlinkSync(`host-${String(process.ppid)}`, lock);
      const other = standInChrome(chromium());
      try {
        const { run } = scripts();
        expect((await run("attach", APPROVE, "mine")).status).toBe(0);
        expect([chrome.prompts(), other.prompts()]).toEqual([0, 1]);
        expect((await run("close", "mine")).stderr).toBe(off(chromium()));
        expect([chrome.savedOn(), other.savedOn()]).toEqual([true, false]);
      } finally {
        await chrome.stop();
      }
    }, 30_000);

    test("a session in a browser it does not know is never called off", async () => {
      const folder = path.join(root, "another");
      const other = standInChrome(folder);
      try {
        const { run } = scripts({ STAND_IN_JOINS: folder });
        await run("attach", "mine");
        const done = await run("close", "mine");
        expect(done.status).toBe(STILL_ON);
        expect(done.stderr).toStartWith(
          "ab_session: remote debugging may still be on: ",
        );
      } finally {
        await other.stop();
      }
    }, 30_000);

    test("an attach --approve that fails switches the setting off over a new connection and still exits 3", async () => {
      const chrome = standInChrome(google());
      const broken = tool(
        "broken",
        'case "$*" in *"tab list"*) echo "it broke"; exit 1;; esac',
      );
      const done = await scripts({
        PATH: `${broken}${path.delimiter}${process.env["PATH"] ?? ""}`,
      }).run("attach", APPROVE, "mine");
      expect([done.status, done.stdout]).toEqual([3, readBack()]);
      expect(chrome.savedOn()).toBe(false);
    }, 30_000);

    test("after a Cancel on the prompt of attach --approve, no script connects again, and it exits 6", async () => {
      const chrome = standInChrome(google(), undefined, "cancelled");
      try {
        const done = await scripts().run("attach", APPROVE, "mine");
        expect(done.status).toBe(REFUSED);
        expect(chrome.prompts()).toBe(1);
        expect(done.stderr).toContain("STILL ON");
      } finally {
        await chrome.stop();
      }
    }, 30_000);

    test("a Chrome whose prompt cannot be pressed is not connected to, and it exits 4", async () => {
      const chrome = standInChrome(google());
      try {
        const done = await scripts({}, 1).run("attach", APPROVE, "mine");
        expect(done.status).toBe(4);
        expect([chrome.prompts(), chrome.savedOn()]).toEqual([0, true]);
        expect(done.stderr.match(/is not on the accessibility bus/g)).toEqual([
          "is not on the accessibility bus",
        ]);
        expect(done.stderr).toContain(
          `ab_session: remote debugging is STILL ON in ${google()}: `,
        );
      } finally {
        await chrome.stop();
      }
    }, 30_000);

    // Ctrl+C reaches every process of the terminal's group, and a stop from a program only the script itself.
    test.each([
      ["Ctrl+C", "SIGINT", true, 130],
      ["SIGTERM", "SIGTERM", false, 143],
    ] as const)(
      "%s on an attach --approve ends its session and switches the setting off",
      async (_what, signal, group, status) => {
        const chrome = standInChrome(google());
        const waits = path.join(root, "waiting");
        const { child, done } = scripts({ STAND_IN_WAITS: waits }).start(
          "attach",
          APPROVE,
          "mine",
        );
        while (!fs.existsSync(waits)) {
          await Bun.sleep(20);
        }
        process.kill(group ? -child.pid : child.pid, signal);
        const ended = await done;
        expect(end(`${waits}.pid`)).toBe(false);
        expect([ended.status, ended.stdout]).toEqual([status, readBack()]);
        expect(chrome.savedOn()).toBe(false);
        expect(
          fs.readdirSync(
            path.join(root, ".local/state/agent-browser-sessions"),
          ),
        ).toEqual([]);
        expect(end(path.join(root, "agent-browser/mine.pid"))).toBe(false);
      },
      30_000,
    );

    test("a tab whose page never loads is closed again", async () => {
      const chrome = standInChrome(
        google(),
        Array.from({ length: 60 }, () => "loading"),
      );
      try {
        const { run } = scripts();
        await run("attach", APPROVE, "one");
        const done = await run("close", "one");
        expect(done.status).toBe(STILL_ON);
        expect(done.stderr).toContain('answered "loading"');
        expect(chrome.called.at(-1)).toBe("Target.closeTarget");
      } finally {
        await chrome.stop();
      }
    }, 60_000);
  });

  unix("a command that a signal ended ends the script by that signal", () => {
    const bin = tool("bin", "kill -TERM $$; sleep 5");
    const done = Bun.spawnSync(
      [process.execPath, "--no-env-file", SCRIPT, "start", "x", "--", "open"],
      {
        env: {
          ...process.env,
          HOME: root,
          PATH: `${bin}${path.delimiter}${process.env["PATH"] ?? ""}`,
        },
        stdout: "ignore",
        stderr: "ignore",
      },
    );
    expect(done.signalCode).toBe("SIGTERM");
  });

  unix(
    "an attach whose prompts nobody allows is stopped after a minute, and the program behind its launcher too",
    async () => {
      const waiting = path.join(root, "waiting");
      const bin = tool("bin", `sleep 60 & touch '${waiting}'; wait`);
      const waits = async () => {
        while (!fs.existsSync(waiting)) {
          await Bun.sleep(10);
        }
      };
      const PATH = `${bin}${path.delimiter}${process.env["PATH"] ?? ""}`;
      const error = await Effect.gen(function* () {
        const attach = yield* Effect.forkChild(
          attachError("x", [], { ...process.env, PATH }),
        );
        yield* Effect.promise(waits);
        yield* TestClock.adjust("59 seconds");
        expect(attach.pollUnsafe()).toBeUndefined();
        yield* TestClock.adjust("1 second");
        // This takes as long as the sleep lives, because that holds the launcher's output open.
        return yield* Fiber.join(attach);
      }).pipe(Effect.provide(TestClock.layer()), Effect.runPromise);
      expect(error).toBe("not every prompt was allowed within 1m");
    },
    20_000,
  );

  unix(
    "an attach that ignores the stop after a minute is killed five seconds later",
    async () => {
      const waiting = path.join(root, "waiting");
      const bin = tool("bin", `trap '' TERM; touch '${waiting}'; sleep 60`);
      const PATH = `${bin}${path.delimiter}${process.env["PATH"] ?? ""}`;
      const error = await Effect.gen(function* () {
        const attach = yield* Effect.forkChild(
          attachError("x", [], { ...process.env, PATH }),
        );
        yield* Effect.promise(async () => {
          while (!fs.existsSync(waiting)) await Bun.sleep(10);
        });
        yield* TestClock.adjust("64 seconds");
        yield* Effect.promise(() => Bun.sleep(300));
        expect(attach.pollUnsafe()).toBeUndefined();
        yield* TestClock.adjust("1 second");
        return yield* Fiber.join(attach);
      }).pipe(Effect.provide(TestClock.layer()), Effect.runPromise);
      expect(error).toBe("not every prompt was allowed within 1m");
    },
    20_000,
  );

  unix(
    "a state folder that can't be made and an agent-browser that can't start stop with a sentence and exit 1",
    () => {
      const bin = tool("bin", "exit 0");
      const environment = { ...process.env, HOME: root, PATH: bin };
      const start = () => {
        const done = session(environment, "start", "x", "--", "get", "url");
        expect([done.status, done.stdout]).toEqual([1, ""]);
        expect(done.stderr.split("\n")).toHaveLength(2);
        return done.stderr;
      };
      const local = path.join(root, ".local");
      fs.writeFileSync(local, "a file");
      expect(start()).toStartWith("ab_session: ENOTDIR: not a directory, ");
      fs.rmSync(local);
      fs.writeFileSync(path.join(bin, "agent-browser"), "#!/no-such-shell\n");
      expect(start()).toStartWith("ab_session: cannot run agent-browser: ");
    },
  );

  unix(
    "names, saved flags and arguments it cannot use stop with a sentence and exit 1",
    () => {
      const environment = { ...process.env, HOME: root };
      expect(session(environment, "start", "a b", "--")).toEqual({
        status: 1,
        stdout: "",
        stderr: 'ab_session: unusable session name "a b"\n',
      });
      expect(session(environment, "attach", "--approve=12a", "x")).toEqual({
        status: 1,
        stdout: "",
        stderr: 'ab_session: --approve needs a process ID, not "12a"\n',
      });
      expect(session(environment, "run", "nobody", "get", "url").stderr).toBe(
        "ab_session: no saved flags for nobody; run start first\n",
      );
      expect(session(environment, "start", "x", "--headed").stderr).toBe(
        "ab_session: start needs FLAG... -- [COMMAND...]\n",
      );
      expect(session(environment, "attach", "--approve").stderr).toBe(
        "ab_session: attach --approve needs a NAME\n",
      );
      expect(session(environment, "attach").stderr).toStartWith(
        "Run agent-browser commands",
      );
    },
  );
});

describe("closing", () => {
  const proc = (pid: number, name: string) => {
    const folder = path.join(root, "proc", String(pid));
    fs.mkdirSync(folder, { recursive: true });
    fs.writeFileSync(
      path.join(folder, "environ"),
      `HOME=/x\0AGENT_BROWSER_SESSION=${name}\0`,
    );
    return path.join(root, "proc");
  };

  // Runs an effect on this machine's files and programs, and gives what it wrote to stderr too.
  const run = async <A, E>(
    effect: Effect.Effect<A, E, FileSystem.FileSystem | Processes | Stdio>,
  ) => {
    const stdio = recordingStdio();
    const result = await Effect.runPromise(
      effect.pipe(
        Effect.provide(
          Layer.mergeAll(stdio.layer, BunFileSystem.layer, Processes.layer),
        ),
      ),
    );
    return { result, said: stdio.text("err") };
  };
  const machine = (environment: Record<string, string>): Host => ({
    home: root,
    platform: process.platform,
    environment,
    proc: path.join(root, "proc"),
  });

  test("a daemon is named only when its process carries the session", async () => {
    const named = async (name: string, procs = path.join(root, "proc")) =>
      (await run(daemonPid(name, root, procs))).result;
    fs.writeFileSync(path.join(root, "mine.pid"), "4711\n");
    expect(await named("mine", proc(4711, "mine"))).toBe(4711);
    expect(await named("other")).toBeUndefined(); // no pid file
    fs.writeFileSync(path.join(root, "reused.pid"), "4712\n");
    expect(await named("reused", proc(4712, "someone-else"))).toBeUndefined();
    fs.writeFileSync(path.join(root, "gone.pid"), "4713\n");
    expect(await named("gone")).toBeUndefined(); // no such process
  });

  unix(
    "without a /proc folder, as on macOS, ps names the daemon's session",
    async () => {
      // macOS hides the environment of its own programs, such as /bin/sleep, from ps.
      const child = Bun.spawn(
        [process.execPath, "-e", "await Bun.sleep(30000)"],
        {
          env: { AGENT_BROWSER_SESSION: "mine" },
        },
      );
      try {
        for (const name of ["mine", "theirs"]) {
          fs.writeFileSync(path.join(root, `${name}.pid`), String(child.pid));
        }
        const none = path.join(root, "no-proc");
        expect((await run(daemonPid("mine", root, none))).result).toBe(
          child.pid,
        );
        expect(
          (await run(daemonPid("theirs", root, none))).result,
        ).toBeUndefined();
      } finally {
        child.kill("SIGKILL");
      }
    },
  );

  const closeWith = async (
    environment: Record<string, string>,
    status: number,
    stop: Closing["stopDaemon"],
    gone = true,
  ) => {
    const file = path.join(root, "saved.json");
    fs.writeFileSync(file, "{}");
    const { result } = await run(
      close(
        "mine",
        [],
        file,
        machine(environment),
        {
          agentBrowserClose: () => Effect.succeed(status),
          waitUntilGone: () => Effect.succeed(gone),
          stopDaemon: stop,
          finish: () =>
            Effect.die("a session of its own has nothing to switch off"),
        },
        undefined,
      ),
    );
    return { result, saved: fs.existsSync(file) };
  };

  test("a failed close selects the same socket namespace as its command", async () => {
    const runtime = path.join(root, "runtime");
    const fallback = path.join(runtime, "agent-browser");
    const pinned = path.join(root, "pinned");
    fs.mkdirSync(fallback, { recursive: true });
    fs.mkdirSync(pinned);
    fs.writeFileSync(path.join(fallback, "mine.pid"), "4711");
    fs.writeFileSync(path.join(pinned, "mine.pid"), "4712");
    proc(4711, "mine");
    const procs = proc(4712, "mine");
    for (const [override, expected] of [
      [undefined, 4711],
      [pinned, 4712],
    ] as const) {
      const selected: Array<number | undefined> = [];
      const environment: Record<string, string> = { XDG_RUNTIME_DIR: runtime };
      if (override !== undefined) {
        environment["AGENT_BROWSER_SOCKET_DIR"] = override;
      }
      const done = await closeWith(environment, 42, (name, directory) =>
        Effect.map(daemonPid(name, directory, procs), (pid) => {
          selected.push(pid);
          return pid === expected;
        }),
      );
      expect(selected).toEqual([expected]);
      expect(done).toEqual({ result: 0, saved: false });
    }
  });

  test("a zero-exit close still stops a lingering daemon in the socket folder", async () => {
    const pinned = path.join(root, "pinned");
    const stopped: Array<readonly [string, string]> = [];
    const done = await closeWith(
      { AGENT_BROWSER_SOCKET_DIR: pinned },
      0,
      (name, directory) =>
        Effect.sync(() => {
          stopped.push([name, directory]);
          return true;
        }),
      false,
    );
    expect(done).toEqual({ result: 0, saved: false });
    expect(stopped).toEqual([["mine", pinned]]);
  });

  // Runs close on an attached session whose setting ends as given, and gives its status and what it said.
  const closeAttached = (outcome: Outcome, status = 0) => {
    const file = path.join(root, "attached.json");
    fs.writeFileSync(file, "{}");
    return run(
      close(
        "mine",
        ["--auto-connect", "--pin-tab"],
        file,
        machine({}),
        {
          agentBrowserClose: () => Effect.succeed(status),
          waitUntilGone: () => Effect.succeed(true),
          stopDaemon: () => Effect.succeed(false),
          finish: (_name, _flags, _browser, _approved, end) =>
            Effect.as(end, outcome),
        },
        profileAt(root),
      ),
    );
  };

  test("a setting that is still on gives exit 5, one kept on for another connection 0, and a failed close its own status", async () => {
    const on: Outcome = { state: "on", reason: "x", unconnected: false };
    expect((await closeAttached(on)).result).toBe(STILL_ON);
    expect((await closeAttached(on, 42)).result).toBe(42);
    const unknown = await closeAttached({ state: "unknown", reason: "x" });
    expect(unknown.result).toBe(STILL_ON);
    const kept = await closeAttached({ state: "in-use", by: ["other task"] });
    expect(kept.result).toBe(0);
    expect(kept.said).toContain("another connection is open: other task.");
  });

  test("a client that the system hides is never the session's own, also when its pid file is gone", () => {
    const hidden = { clientPort: 50000, pid: undefined, name: "unknown" };
    expect(ownedBy(undefined)(hidden)).toBe(false);
    expect(ownedBy(4711)(hidden)).toBe(false);
    expect(ownedBy(4711)({ ...hidden, pid: 4711 })).toBe(true);
  });

  test("another connection is named by its agent-browser session where it has one", async () => {
    fs.writeFileSync(path.join(root, "theirs-x1.pid"), "4711\n");
    const client = { clientPort: 50000, pid: 4711, name: "agent-browser" };
    const named = async (pid: number) => {
      const folders = [path.join(root, "none"), root];
      return (await run(describeClient({ ...client, pid }, folders))).result;
    };
    expect(await named(4711)).toBe(
      "agent-browser session theirs-x1 (process 4711)",
    );
    expect(await named(4712)).toBe("agent-browser (process 4712)");
  });

  test("a failed close whose daemon cannot be found keeps the flags and its status", async () => {
    expect(await closeWith({}, 42, () => Effect.succeed(false))).toEqual({
      result: 42,
      saved: true,
    });
  });

  unix(
    "a session name with a slash is refused and writes no state outside the sessions folder",
    () => {
      const home = path.join(root, "home");
      const state = path.join(home, ".local/state/agent-browser-sessions");
      fs.mkdirSync(state, { recursive: true });
      const bin = tool("bin", "exit 0");
      const done = session(
        {
          HOME: home,
          PATH: `${bin}:${process.env["PATH"] ?? ""}`,
        },
        "start",
        "../../escaped",
        "--",
        "open",
        "https://example.com",
      );
      expect(done.status).toBe(1);
      expect(done.stderr).toContain("unusable session name");
      expect(fs.existsSync(path.join(home, ".local/escaped.json"))).toBe(false);
      expect(fs.readdirSync(state)).toEqual([]);
    },
  );

  unix(
    "a daemon that ignores close is stopped and another session's is left running",
    async () => {
      // Ignores SIGTERM, as the stuck daemons did, so only SIGKILL ends it.
      const daemon = async (name: string) => {
        const child = Bun.spawn(
          [
            process.execPath,
            "--no-env-file",
            "-e",
            "process.on('SIGTERM', () => {}); console.log('up'); setInterval(() => {}, 1000)",
          ],
          {
            env: { ...process.env, AGENT_BROWSER_SESSION: name },
            stdout: "pipe",
          },
        );
        const reader = child.stdout.getReader();
        await reader.read();
        reader.releaseLock();
        return child;
      };
      const mine = await daemon("mine");
      const theirs = await daemon("theirs");
      try {
        fs.writeFileSync(path.join(root, "mine.pid"), String(mine.pid));
        fs.writeFileSync(path.join(root, "wrong.pid"), String(theirs.pid));
        // The PID belongs to another session.
        expect(await run(stopDaemon("wrong", root))).toEqual({
          result: false,
          said: "",
        });
        expect(await run(stopDaemon("mine", root))).toEqual({
          result: true,
          said: `ab_session: mine's daemon ignored close, so process ${String(mine.pid)} was stopped\n`,
        });
        expect(await mine.exited).not.toBeNull();
        expect(theirs.exitCode).toBeNull();
      } finally {
        mine.kill("SIGKILL");
        theirs.kill("SIGKILL");
      }
    },
    20_000,
  );
});
