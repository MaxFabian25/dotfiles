import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { Effect, Result } from "effect";
import { recordingStdio } from "../src/lib/cli.ts";
import {
  approveCommand,
  chromePid,
  close,
  daemonPid,
  describeClient,
  STILL_ON,
  stopDaemon,
} from "../src/browser-and-computer-use/scripts/ab_session.ts";
import type { Closing } from "../src/browser-and-computer-use/scripts/ab_session.ts";
import { defaultProfile } from "../src/browser-and-computer-use/lib/remote-debugging.ts";
import { LISTS_SOCKETS, standInChrome } from "./stand-in-chrome.ts";
import type { Outcome } from "../src/browser-and-computer-use/lib/remote-debugging.ts";

const SCRIPTS = path.resolve(
  import.meta.dir,
  "../src/browser-and-computer-use/scripts",
);
const SCRIPT = path.join(SCRIPTS, "ab_session.ts");
const unix = process.platform === "win32" ? test.skip : test;
const linux = process.platform === "linux" ? test : test.skip;
const withProc = fs.existsSync("/proc/self/environ") ? test : test.skip;

let root = "";
beforeEach(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "ab-session-")));
});
afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

const refusal = (
  result: Result.Result<number, { readonly message: string }>,
) => (Result.isFailure(result) ? result.failure.message : "");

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
  test("a profile without a lock asks for Chrome's pid", () => {
    expect(refusal(chromePid(path.join(root, "absent")))).toContain(
      "pass --approve=PID",
    );
  });

  unix("Chrome is found from its profile lock", () => {
    const lock = path.join(root, "SingletonLock");
    fs.symlinkSync(`Some-Host-${String(process.pid)}`, lock);
    expect(chromePid(lock)).toEqual(Result.succeed(process.pid));
    const ended = Bun.spawnSync(["true"]);
    const stale = path.join(root, "StaleLock");
    fs.symlinkSync(`Some-Host-${String(ended.pid)}`, stale);
    expect(refusal(chromePid(stale))).toContain("pass --approve=PID");
  });

  const searchable =
    process.platform !== "win32" && process.getuid?.() !== 0 ? test : test.skip;
  searchable(
    "a lock in a folder that cannot be searched asks for Chrome's pid",
    () => {
      const profile = path.join(root, "profile");
      fs.mkdirSync(profile);
      fs.symlinkSync(
        `Some-Host-${String(process.pid)}`,
        path.join(profile, "SingletonLock"),
      );
      fs.chmodSync(profile, 0);
      try {
        expect(
          refusal(chromePid(path.join(profile, "SingletonLock"))),
        ).toContain("pass --approve=PID");
      } finally {
        fs.chmodSync(profile, 0o700);
      }
    },
  );

  test("approve runs the same attach under the prompt helper", () => {
    const command = approveCommand(4711, "mine", ["get", "url"]);
    expect(command.slice(0, 4)).toEqual([
      process.execPath,
      "--no-env-file",
      `--config=${os.devNull}`,
      "--install=disable",
    ]);
    expect(command.slice(4, 8)).toEqual([
      path.join(SCRIPTS, "approve_attach.ts"),
      "--pid",
      "4711",
      "--",
    ]);
    expect(command.slice(8)).toEqual([
      process.execPath,
      "--no-env-file",
      `--config=${os.devNull}`,
      "--install=disable",
      SCRIPT,
      "attach",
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
    expect(moved.stderr).toContain("close it first");
  });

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
        XDG_RUNTIME_DIR: root,
        PATH: `${bin}${path.delimiter}${process.env["PATH"] ?? ""}`,
      };
      const done = session(environment, "attach", "mine", "get", "url");
      expect(done).toEqual({
        status: 3,
        stdout: "",
        stderr:
          "ab_session: mine is not attached: Chrome refused the connection\nab_session: remote debugging is off: it was off already\n",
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
          XDG_RUNTIME_DIR: root,
          PATH: `${bin}${path.delimiter}${process.env["PATH"] ?? ""}`,
        },
        "attach",
        "mine",
      );
      expect(done).toEqual({
        status: 3,
        stderr:
          "ab_session: mine is not attached: stopped by SIGTERM\nab_session: remote debugging is off: it was off already\n",
      });
      expect(fs.readFileSync(path.join(root, "closed"), "utf8")).toEndWith(
        " close\n",
      );
      expect(
        fs.readdirSync(path.join(root, ".local/state/agent-browser-sessions")),
      ).toEqual([]);
    },
  );

  // The shipped scripts, with a stand-in for the prompt helper that runs its command and forwards a stop.
  describe.skipIf(!LISTS_SOCKETS)("under --approve", () => {
    const shipped = () => {
      const scripts = path.join(root, "scripts");
      fs.cpSync(
        path.resolve(
          import.meta.dir,
          "../../../skills/browser-and-computer-use/scripts",
        ),
        scripts,
        { recursive: true },
      );
      fs.writeFileSync(
        path.join(scripts, "approve_attach.mjs"),
        `const command = process.argv.slice(process.argv.indexOf("--") + 1);
const child = Bun.spawn(command, { stdio: ["inherit", "inherit", "inherit"] });
process.on("SIGTERM", () => child.kill("SIGTERM"));
process.exit(await child.exited);
`,
      );
      return path.join(scripts, "ab_session.mjs");
    };
    const chromeAt = () =>
      standInChrome(defaultProfile(root, {}, process.platform).folder);
    const environment = (body: string) => {
      const bin = tool("bin", body);
      return {
        ...process.env,
        HOME: root,
        XDG_CONFIG_HOME: undefined,
        XDG_RUNTIME_DIR: root,
        PATH: `${bin}${path.delimiter}${process.env["PATH"] ?? ""}`,
      };
    };

    test("an attach that fails switches remote debugging off over a new connection and still exits 3", async () => {
      const chrome = chromeAt();
      const child = Bun.spawn(
        [
          process.execPath,
          "--no-env-file",
          shipped(),
          "attach",
          "--approve=1",
          "mine",
        ],
        {
          env: environment(
            'case "$*" in *"tab list"*) echo "refused"; exit 1;; esac',
          ),
          stdout: "pipe",
          stderr: "ignore",
        },
      );
      expect(await new Response(child.stdout).text()).toBe(
        "remote debugging is off: read back as off, and the port refuses connections\n",
      );
      expect(await child.exited).toBe(3);
      expect(chrome.savedOn()).toBe(false);
    });

    test("one that is stopped does too, and exits as stopped", async () => {
      const chrome = chromeAt();
      const done = await stopped(
        shipped(),
        environment(WAITS),
        "attach",
        "--approve=1",
        "mine",
      );
      expect(done.status).toBe(143);
      expect(chrome.savedOn()).toBe(false);
    });
  });

  unix(
    "names, saved flags and arguments it cannot use stop with a sentence and exit 1",
    () => {
      const environment = { ...process.env, HOME: root };
      expect(session(environment, "start", "a b", "--")).toEqual({
        status: 1,
        stdout: "",
        stderr: "ab_session: unusable session name 'a b'\n",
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
      expect(session(environment, "attach", "--approve", "x").stderr).toBe(
        `ab_session: no running Chrome found at ${root}/.config/google-chrome/SingletonLock; pass --approve=PID\n`,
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

  test("a daemon is named only when its process carries the session", () => {
    fs.writeFileSync(path.join(root, "mine.pid"), "4711\n");
    expect(daemonPid("mine", root, proc(4711, "mine"))).toBe(4711);
    expect(daemonPid("other", root, path.join(root, "proc"))).toBeUndefined(); // no pid file
    fs.writeFileSync(path.join(root, "reused.pid"), "4712\n");
    expect(
      daemonPid("reused", root, proc(4712, "someone-else")),
    ).toBeUndefined();
    fs.writeFileSync(path.join(root, "gone.pid"), "4713\n");
    expect(daemonPid("gone", root, path.join(root, "proc"))).toBeUndefined(); // no such process
  });

  const closeWith = (
    environment: Record<string, string>,
    status: number,
    stop: Closing["stopDaemon"],
    gone = true,
  ) => {
    const file = path.join(root, "saved.json");
    fs.writeFileSync(file, "{}");
    const stdio = recordingStdio();
    const result = Effect.runSync(
      close("mine", [], file, environment, {
        agentBrowserClose: () => Effect.succeed(status),
        waitUntilGone: () => Effect.succeed(gone),
        stopDaemon: stop,
        switchOff: () =>
          Effect.die("a session of its own has nothing to switch off"),
      }).pipe(Effect.provide(stdio.layer)),
    );
    return { result, saved: fs.existsSync(file) };
  };

  test("a failed close selects the same socket namespace as its command", () => {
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
      const done = closeWith(environment, 42, (name, directory) =>
        Effect.sync(() => {
          selected.push(daemonPid(name, directory, procs));
          return selected.at(-1) === expected;
        }),
      );
      expect(selected).toEqual([expected]);
      expect(done).toEqual({ result: 0, saved: false });
    }
  });

  test("a zero-exit close still stops a lingering daemon in the socket folder", () => {
    const pinned = path.join(root, "pinned");
    const stopped: Array<readonly [string, string]> = [];
    const done = closeWith(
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

  // Runs close on an attached session and gives its status, what it did in order, and what it said.
  const closeAttached = (outcome: Outcome, approved: boolean, status = 0) => {
    const file = path.join(root, "attached.json");
    fs.writeFileSync(file, "{}");
    const stdio = recordingStdio();
    const did: Array<string> = [];
    const result = Effect.runSync(
      close(
        "mine",
        ["--auto-connect", "--pin-tab"],
        file,
        {},
        {
          agentBrowserClose: () =>
            Effect.sync(() => {
              did.push("close");
              return status;
            }),
          waitUntilGone: () => Effect.succeed(true),
          stopDaemon: () => Effect.succeed(false),
          switchOff: (_name, _flags, given) =>
            Effect.sync(() => {
              did.push(`switch off ${given ? "over the connection" : "alone"}`);
              return outcome;
            }),
        },
        approved,
      ).pipe(Effect.provide(stdio.layer)),
    );
    return { result, did, said: stdio.text("err") };
  };

  test("closing an attached session switches remote debugging off first, while its connection is open", () => {
    expect(closeAttached({ state: "off", note: "read back" }, true)).toEqual({
      result: 0,
      did: ["switch off over the connection", "close"],
      said: "ab_session: remote debugging is off: read back\n",
    });
  });

  test("an attach that nobody approved ends before the setting is looked at", () => {
    const done = closeAttached(
      { state: "on", reason: "no connection", unconnected: true },
      false,
    );
    expect(done.did).toEqual(["close", "switch off alone"]);
    expect(done.said).toContain("STILL ON: no connection");
  });

  test("a setting that is still on gives exit 5, one kept on for another connection 0, and a failed close its own status", () => {
    const on: Outcome = { state: "on", reason: "x", unconnected: false };
    expect(closeAttached(on, true).result).toBe(STILL_ON);
    expect(closeAttached(on, true, 42).result).toBe(42);
    const kept = closeAttached({ state: "in-use", by: ["other task"] }, true);
    expect(kept.result).toBe(0);
    expect(kept.said).toContain("another connection is open: other task.");
  });

  test("another connection is named by its agent-browser session where it has one", () => {
    fs.writeFileSync(path.join(root, "theirs-x1.pid"), "4711\n");
    const client = { clientPort: 50000, pid: 4711, name: "agent-browser" };
    const missing = path.join(root, "none");
    expect(describeClient(client, [missing, root])).toBe(
      "agent-browser session theirs-x1 (process 4711)",
    );
    expect(describeClient({ ...client, pid: 4712 }, [missing, root])).toBe(
      "agent-browser (process 4712)",
    );
  });

  test("a failed close whose daemon cannot be found keeps the flags and its status", () => {
    expect(closeWith({}, 42, () => Effect.succeed(false))).toEqual({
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

  withProc(
    "a daemon that ignores close is stopped and another session's is left running",
    async () => {
      // Ignores SIGTERM, as the stuck daemons did, so only SIGKILL ends it.
      const daemon = async (name: string) => {
        const child = Bun.spawn(
          ["sh", "-c", "trap '' TERM; echo up; while :; do sleep 1; done"],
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
        const stdio = recordingStdio();
        const stop = (name: string) =>
          Effect.runPromise(
            stopDaemon(name, root).pipe(Effect.provide(stdio.layer)),
          );
        expect(await stop("wrong")).toBe(false); // the PID belongs to another session
        expect(await stop("mine")).toBe(true);
        expect(stdio.text("err")).toBe(
          `ab_session: mine's daemon ignored close, so process ${String(mine.pid)} was stopped\n`,
        );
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
