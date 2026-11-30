import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { Effect } from "effect";
import {
  renderSchedule,
  schedule,
  scheduledCommand,
  SyncStep,
  windowsCommandLine,
} from "../src/index.ts";
import type { Registration, ScheduleOptions, Status } from "../src/index.ts";
import { ENV, fakeSync, listener, Pair, PYTHON } from "./pull-fixtures.ts";

// Each case runs git and child processes, which take seconds on a Windows runner.
setDefaultTimeout(60_000);

const NS = "http://schemas.microsoft.com/windows/2004/02/mit/task";

function utf16(bytes: Uint8Array): string {
  expect([bytes[0], bytes[1]]).toEqual([0xff, 0xfe]);
  return new TextDecoder("utf-16le").decode(bytes.subarray(2));
}

function tag(xml: string, name: string): string | null {
  return new RegExp(`<${name}>([^<]*)</${name}>`, "u").exec(xml)?.[1] ?? null;
}

describe("the Windows schedule", () => {
  test("has one indefinite half-hour clock and an immediate logon trigger", () => {
    const files = renderSchedule(
      "win32",
      "/home/fixture",
      ["python.exe", "pull.py", "--private", "C:\\my repo"],
      {
        nowMs: Date.parse("2026-10-15T23:59:30.123Z"),
        user: "fixture",
      },
    );
    expect(files.map(([target]) => target)).toEqual([
      path.join("/home/fixture", ".local/state/dotfiles", "pull-task.xml"),
    ]);
    const xml = utf16(files[0]?.[1] ?? new Uint8Array());
    expect(xml).toStartWith('<?xml version="1.0" encoding="UTF-16"?>\n');
    expect(xml).toContain(`xmlns="${NS}"`);
    expect(tag(xml, "StartBoundary")).toBe("2026-10-16T00:00:30+00:00");
    expect(tag(xml, "Interval")).toBe("PT30M");
    expect(tag(xml, "StopAtDurationEnd")).toBe("false");
    expect(xml).not.toContain("<Duration>");
    expect(xml).not.toContain("<EndBoundary>");
    expect(xml).toContain(
      "<LogonTrigger><Enabled>true</Enabled><UserId>fixture</UserId></LogonTrigger>",
    );
    expect(tag(xml, "LogonType")).toBe("InteractiveToken");
    expect([tag(xml, "Command"), tag(xml, "Arguments")]).toEqual([
      "python.exe",
      'pull.py --private "C:\\my repo"',
    ]);
  });

  test("joins arguments as Python's list2cmdline does", () => {
    expect(
      windowsCommandLine(["a b", 'say "hi"', "", "tail\\", "end\\ x", 'q\\"']),
    ).toBe('"a b" "say \\"hi\\"" "" tail\\ "end\\ x" q\\\\\\"');
    // A tab splits an argument as a space does, so it is quoted as well.
    expect(windowsCommandLine(["C:\\my\trepo", "x"])).toBe('"C:\\my\trepo" x');
  });
});

describe("the Linux and macOS schedules", () => {
  test("the service runs the quoted command and the timer starts it every half hour", () => {
    const home = "/home/fixture";
    const files = renderSchedule(
      "linux",
      home,
      ["/usr/bin/python3", "/repo/pull.py", "--private", '/my "100%" repo'],
      {
        nowMs: 0,
        user: "fixture",
      },
    );
    const folder = path.join(home, ".config/systemd/user");
    expect(files.map(([target]) => target)).toEqual([
      path.join(folder, "dotfiles-pull.service"),
      path.join(folder, "dotfiles-pull.timer"),
    ]);
    const service = new TextDecoder().decode(files[0]?.[1]).split("\n");
    expect(service).toContain(
      'ExecStart="/usr/bin/python3" "/repo/pull.py" "--private" "/my \\"100%%\\" repo"',
    );
    expect(new TextDecoder().decode(files[1]?.[1]).split("\n")).toContain(
      "OnUnitActiveSec=30min",
    );
  });

  test.skipIf(PYTHON === null)(
    "the launch agent is the property list Python's plistlib writes",
    () => {
      const argv = ["/bin/uv", "run", "a&b<c>"];
      const [[target, data] = ["", new Uint8Array()]] = renderSchedule(
        "darwin",
        "/Users/fixture",
        argv,
        {
          nowMs: 0,
          user: "fixture",
        },
      );
      expect(target).toBe(
        path.join(
          "/Users/fixture",
          "Library/LaunchAgents",
          "dev.dotfiles.pull.plist",
        ),
      );
      // The paths are joined as schedule.py joins them, so on Windows they take its separator.
      const code = [
        "import pathlib, plistlib, sys",
        "home = pathlib.Path('/Users/fixture')",
        "state = home / '.local/state/dotfiles'",
        `data = {'Label': 'dev.dotfiles.pull', 'ProgramArguments': ${JSON.stringify(argv)}, 'RunAtLoad': True,`,
        "        'StartInterval': 1800, 'ProcessType': 'Background', 'StandardOutPath': str(state / 'pull.log'),",
        "        'StandardErrorPath': str(state / 'pull-error.log'), 'EnvironmentVariables': {'PATH': ':'.join([",
        "        str(home / '.local/bin'), str(home / '.local/share/mise/shims'), '/opt/homebrew/bin',",
        "        '/usr/local/bin', '/usr/bin', '/bin'])}}",
        "sys.stdout.buffer.write(plistlib.dumps(data))",
      ].join("\n");
      const python = Bun.spawnSync([PYTHON ?? "python3", "-c", code]);
      expect(new TextDecoder().decode(data)).toBe(python.stdout.toString());
    },
  );

  test("the pull runs through uv on the locked project, and scheduling needs uv", () => {
    expect(scheduledCommand("/repo", "/private", "/bin/uv")).toEqual([
      "/bin/uv",
      "run",
      "--locked",
      "--project",
      "/repo",
      "python",
      path.join("/repo", "pull.py"),
      "--root",
      "/repo",
      "--private",
      "/private",
      "--update",
      "--apply",
    ]);
    expect(() => scheduledCommand("/repo", "/private", null)).toThrow(
      "Install uv before scheduling dotfiles",
    );
  });
});

describe("schedule --install", () => {
  const pairs: Array<Pair> = [];
  afterEach(() => {
    for (const made of pairs.splice(0)) {
      made.dispose();
    }
  });

  function install(
    status: Status | "stop",
    registrationFails = false,
    platform: NodeJS.Platform = "win32",
  ) {
    const p = new Pair();
    pairs.push(p);
    const registered: Array<Registration> = [];
    const heard = listener();
    const sync = fakeSync(status);
    const options: ScheduleOptions = {
      root: p.public,
      privateRoot: p.private,
      install: true,
      home: p.home,
      platform,
      env: { ...ENV, CODEX_HOME: undefined },
      uv: "/bin/uv",
      user: "fixture",
      uid: 1000,
      say: heard.say,
      syncStdout: "inherit",
      register: (registration) =>
        Effect.suspend(() => {
          registered.push(registration);
          return Effect.void;
        }).pipe(
          Effect.andThen(
            registrationFails ? Effect.die("unreachable") : Effect.void,
          ),
        ),
    };
    return Effect.runPromise(
      schedule(options).pipe(Effect.provide(sync.layer)),
    ).then((ending) => ({ ending, registered, heard, sync, p }));
  }

  test("goes on only after a sync check that found no drift", async () => {
    for (const status of [1, 2, 3, "stop"] as const) {
      const { ending, registered, p } = await install(status);
      expect(ending.exitCode).toBe(3);
      if (status !== "stop") {
        expect(ending.stop).toBe(
          "Resolve device drift before enabling its automatic pull schedule",
        );
      }
      expect(fs.existsSync(path.join(p.state, "pull-task.xml"))).toBe(false);
      expect(registered).toEqual([]);
    }
    const { ending, registered, heard, sync, p } = await install(0);
    expect(ending.exitCode).toBe(0);
    expect(sync.requests.map((request) => request.apply)).toEqual([false]);
    expect(sync.requests[0]?.privateRoot).toBe(p.private);
    expect(fs.existsSync(path.join(p.state, "pull-task.xml"))).toBe(true);
    expect(registered.map((registration) => registration.cmd)).toEqual([
      [
        "schtasks.exe",
        "/Create",
        "/TN",
        "dev.dotfiles.pull",
        "/XML",
        path.join(p.state, "pull-task.xml"),
        "/F",
      ],
    ]);
    expect(heard.out).toEqual([
      "Local pull schedule enabled; daily source review remains on the maintainer machine.",
    ]);
  }, 60_000);

  test("a dirty checkout stops the install before the sync", async () => {
    const p = new Pair();
    pairs.push(p);
    fs.writeFileSync(path.join(p.private, "local-work"), "keep me");
    const sync = fakeSync(0);
    const ending = await Effect.runPromise(
      schedule({
        root: p.public,
        privateRoot: p.private,
        install: true,
        home: p.home,
        platform: "linux",
        env: ENV,
        uv: "/bin/uv",
        user: "fixture",
        uid: 1000,
        say: listener().say,
        syncStdout: "inherit",
        register: () => Effect.void,
      }).pipe(Effect.provide(sync.layer)),
    );
    expect([ending.exitCode, ending.stop]).toEqual([
      3,
      `${p.private}: local changes; a release pull requires clean checkouts`,
    ]);
    expect(sync.requests).toEqual([]);
  });

  test("without --install the files are named and nothing is written", async () => {
    const p = new Pair();
    pairs.push(p);
    const heard = listener();
    const ending = await Effect.runPromise(
      schedule({
        root: p.public,
        privateRoot: p.private,
        install: false,
        home: p.home,
        platform: "linux",
        env: ENV,
        uv: "/bin/uv",
        user: "fixture",
        uid: 1000,
        say: heard.say,
        syncStdout: "inherit",
      }).pipe(Effect.provide(SyncStep.pythonWith(["no-such-python"]))),
    );
    expect(ending.exitCode).toBe(0);
    expect(heard.out).toEqual([
      `would install ${path.join(p.home, ".config/systemd/user/dotfiles-pull.service")}`,
      `would install ${path.join(p.home, ".config/systemd/user/dotfiles-pull.timer")}`,
    ]);
    expect(fs.existsSync(path.join(p.home, ".config"))).toBe(false);
  });
});
