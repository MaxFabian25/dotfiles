import { afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { Effect } from "effect";
import {
  lookCommand,
  renderSchedule,
  resolveBun,
  schedule,
  scheduledCommand,
  STEPS,
  SyncStep,
  windowsCommandLine,
} from "../src/index.ts";
import type { Registration, ScheduleOptions, Status } from "../src/index.ts";
import {
  ENV,
  fakeSync,
  listener,
  Pair,
  PYTHON,
  tempRoot,
} from "./pull-fixtures.ts";

const NS = "http://schemas.microsoft.com/windows/2004/02/mit/task";

function utf16(bytes: Uint8Array): string {
  expect([bytes[0], bytes[1]]).toEqual([0xff, 0xfe]);
  return new TextDecoder("utf-16le").decode(bytes.subarray(2));
}

function tag(xml: string, name: string): string | null {
  return new RegExp(`<${name}>([^<]*)</${name}>`, "u").exec(xml)?.[1] ?? null;
}

const commandsOf = (root: string, privateRoot: string, bun: string) => ({
  pull: scheduledCommand(root, privateRoot, bun),
  look: lookCommand(root, privateRoot, bun),
});

describe("the Windows schedule", () => {
  test("has one indefinite half-hour clock and an immediate logon trigger", () => {
    const commands = commandsOf(
      "C:\\dotfiles",
      "C:\\my repo",
      "C:\\mise\\shims\\bun.exe",
    );
    const files = renderSchedule("win32", "/home/fixture", commands, {
      nowMs: Date.parse("2026-10-15T23:59:30.123Z"),
      user: "fixture",
    });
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
    const cliEntry = path.join(
      "C:\\dotfiles",
      "packages",
      "cli",
      "src",
      "index.ts",
    );
    expect([tag(xml, "Command"), tag(xml, "Arguments")]).toEqual([
      "C:\\mise\\shims\\bun.exe",
      `${cliEntry} pull --root C:\\dotfiles --private "C:\\my repo" --update --apply`,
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
  test("the services run the quoted bun commands, the pull every half hour and the look every two minutes", () => {
    const home = "/home/fixture";
    const commands = commandsOf(
      "/repo",
      '/my "100%" repo',
      "/home/fixture/.local/share/mise/shims/bun",
    );
    const files = renderSchedule("linux", home, commands, {
      nowMs: 0,
      user: "fixture",
    });
    const folder = path.join(home, ".config/systemd/user");
    expect(files.map(([target]) => target)).toEqual([
      path.join(folder, "dotfiles-pull.service"),
      path.join(folder, "dotfiles-pull.timer"),
      path.join(folder, "dotfiles-look.service"),
      path.join(folder, "dotfiles-look.timer"),
    ]);
    const lines = (at: number) =>
      new TextDecoder().decode(files[at]?.[1]).split("\n");
    const service = lines(0);
    const cliEntry = path.join("/repo", "packages", "cli", "src", "index.ts");
    const escapedCli = cliEntry.replaceAll("\\", "\\\\");
    expect(service).toContain(
      `ExecStart="/home/fixture/.local/share/mise/shims/bun" "${escapedCli}" "pull" "--root" "/repo" "--private" "/my \\"100%%\\" repo" "--update" "--apply"`,
    );
    expect(lines(1)).toContain("OnUnitActiveSec=30min");
    expect(lines(2)).toContain(
      `ExecStart="/home/fixture/.local/share/mise/shims/bun" "${escapedCli}" "look" "--root" "/repo" "--private" "/my \\"100%%\\" repo"`,
    );
    // Only the look leaves systemd's own lines out of the journal, because other programs read the pull's.
    expect(lines(2)).toContain("LogLevelMax=notice");
    expect(lines(0)).not.toContain("LogLevelMax=notice");
    // A user's timers start at sign-in, and systemd may put off a timer by a minute unless told otherwise.
    expect(lines(1)).toContain("OnStartupSec=2min");
    expect(lines(3)).toContain("OnStartupSec=2min");
    expect(lines(3)).toContain("OnUnitActiveSec=2min");
    expect(lines(3)).toContain("AccuracySec=10s");
    expect(lines(2)).toContain("SyslogIdentifier=dotfiles-look");
  });

  test.skipIf(PYTHON === null)(
    "the launch agents are the property lists Python's plistlib writes",
    () => {
      const commands = commandsOf(
        "/repo",
        "/a&b<c>",
        "/Users/fixture/.local/share/mise/shims/bun",
      );
      const files = renderSchedule("darwin", "/Users/fixture", commands, {
        nowMs: 0,
        user: "fixture",
      });
      expect(files).toHaveLength(2);
      for (const [at, name, argv, seconds] of [
        [0, "pull", commands.pull, 1800],
        [1, "look", commands.look, 120],
      ] as const) {
        const [target, data] = files[at] ?? ["", new Uint8Array()];
        expect(target).toBe(
          path.join(
            "/Users/fixture",
            "Library/LaunchAgents",
            `dev.dotfiles.${name}.plist`,
          ),
        );
        // The paths are joined as schedule.py joins them, so on Windows they take its separator.
        const code = [
          "import pathlib, plistlib, sys",
          "home = pathlib.Path('/Users/fixture')",
          "state = home / '.local/state/dotfiles'",
          `data = {'Label': 'dev.dotfiles.${name}', 'ProgramArguments': ${JSON.stringify(argv)}, 'RunAtLoad': True,`,
          `        'StartInterval': ${String(seconds)}, 'Nice': 10, 'ProcessType': 'Interactive',`,
          `        'StandardOutPath': str(state / '${name}.log'),`,
          `        'StandardErrorPath': str(state / '${name}-error.log'), 'EnvironmentVariables': {'PATH': ':'.join([`,
          "        str(home / '.local/bin'), str(home / '.local/share/mise/shims'), '/opt/homebrew/bin',",
          "        '/usr/local/bin', '/usr/bin', '/bin'])}}",
          "sys.stdout.buffer.write(plistlib.dumps(data))",
        ].join("\n");
        const python = Bun.spawnSync([PYTHON ?? "python3", "-c", code]);
        expect(new TextDecoder().decode(data)).toBe(python.stdout.toString());
      }
    },
  );

  test("the pull runs through bun on the CLI entry point, and scheduling needs bun", () => {
    expect(scheduledCommand("/repo", "/private", "/bin/bun")).toEqual([
      "/bin/bun",
      path.join("/repo", "packages", "cli", "src", "index.ts"),
      "pull",
      "--root",
      "/repo",
      "--private",
      "/private",
      "--update",
      "--apply",
    ]);
    expect(() => scheduledCommand("/repo", "/private", null)).toThrow(
      "Install bun before scheduling dotfiles",
    );
  });

  test("resolveBun prefers a sibling mise shim over a versioned mise install", () => {
    const root = tempRoot("dotfiles-resolve-bun-");
    const isWin = process.platform === "win32";
    const exe = isWin ? "bun.exe" : "bun";
    const writeExe = (file: string) => {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, "");
      if (!isWin) {
        fs.chmodSync(file, 0o755);
      }
    };
    try {
      const installBin = path.join(
        root,
        "mise",
        "installs",
        "bun",
        "1.4.5",
        "bin",
      );
      const installedBun = path.join(installBin, exe);
      writeExe(installedBun);

      const envFor = (dir: string) => ({
        PATH: dir,
        PATHEXT: ".exe",
        NODEFAULTCURRENTDIRECTORYINEXEPATH: "1",
      });

      // Without a sibling shim, resolveBun keeps the versioned install from PATH.
      expect(resolveBun({ env: envFor(installBin) })).toBe(installedBun);

      // With a sibling mise shim present, resolveBun prefers the stable shim path.
      const shimBun = path.join(root, "mise", "shims", exe);
      writeExe(shimBun);
      expect(resolveBun({ env: envFor(installBin) })).toBe(shimBun);

      // A non-mise bun path is returned as-is.
      const plainBin = path.join(root, "bin");
      const plainBun = path.join(plainBin, exe);
      writeExe(plainBun);
      expect(resolveBun({ env: envFor(plainBin) })).toBe(plainBun);

      // Missing bun on PATH returns null.
      expect(resolveBun({ env: envFor("") })).toBeNull();
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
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
      bun: "/bin/bun",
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
  });

  test("the sync check gets an hour on every platform", async () => {
    for (const platform of ["win32", "darwin", "linux"] as const) {
      const { sync } = await install(0, false, platform);
      expect(sync.requests.map((request) => request.timeoutSeconds)).toEqual([
        3600,
      ]);
    }
  });

  test("on macOS each old job has ended before the new one is loaded", async () => {
    const { registered, p } = await install(0, false, "darwin");
    expect(registered).toEqual(
      ["dev.dotfiles.pull", "dev.dotfiles.look"].flatMap((label) => [
        {
          cmd: ["launchctl", "bootout", "--wait", `gui/1000/${label}`],
          check: false,
        },
        {
          cmd: [
            "launchctl",
            "bootstrap",
            "gui/1000",
            path.join(p.home, "Library/LaunchAgents", `${label}.plist`),
          ],
          check: true,
        },
      ]),
    );
  });

  test("on Linux both timers are started", async () => {
    const { registered } = await install(0, false, "linux");
    expect(registered.map(({ cmd }) => cmd.join(" "))).toEqual([
      "systemctl --user daemon-reload",
      "systemctl --user enable --now dotfiles-pull.timer dotfiles-look.timer",
    ]);
  });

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
        bun: "/bin/bun",
        user: "fixture",
        uid: 1000,
        say: listener().say,
        syncStdout: "inherit",
        register: () => Effect.void,
      }).pipe(Effect.provide(sync.layer)),
    );
    expect([ending.exitCode, ending.stop]).toEqual([
      3,
      `${p.private}: local changes in local-work; a release pull requires clean checkouts · ${STEPS.clearCheckout("untracked")}`,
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
        bun: "/bin/bun",
        user: "fixture",
        uid: 1000,
        say: heard.say,
        syncStdout: "inherit",
      }).pipe(Effect.provide(SyncStep.bunWith(["no-such-bun"]))),
    );
    expect(ending.exitCode).toBe(0);
    expect(heard.out).toEqual(
      ["pull.service", "pull.timer", "look.service", "look.timer"].map(
        (name) =>
          `would install ${path.join(p.home, `.config/systemd/user/dotfiles-${name}`)}`,
      ),
    );
    expect(fs.existsSync(path.join(p.home, ".config"))).toBe(false);
  });

  test("the schedule writer backup folder stamp carries microsecond precision", async () => {
    const stamps: Array<string> = [];
    for (let i = 0; i < 5; i += 1) {
      const { ending, p } = await install(0);
      expect(ending.exitCode).toBe(0);
      const backups = path.join(p.home, ".codex", "sync-backups", "dotfiles");
      const folders = fs.readdirSync(backups);
      expect(folders).toHaveLength(1);
      const stamp = folders[0] ?? "";
      expect(stamp).toMatch(/^\d{8}T\d{12}Z$/u);
      stamps.push(stamp);
    }
    expect(stamps.every((stamp) => stamp.endsWith("000Z"))).toBe(false);
  });
});
