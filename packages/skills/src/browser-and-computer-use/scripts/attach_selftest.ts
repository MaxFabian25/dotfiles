import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { Duration, Effect, Option, Result } from "effect";
import { jsonText } from "@dotfiles/platform/json";
import { bunScript, runScript, Stdio } from "../../lib/cli.ts";
import { dumps, get, loads, parseInt, strip, tail } from "../../lib/py.ts";
import { integer, parse, pick, text } from "../lib/session-argparse.ts";
import type { Parser } from "../lib/session-argparse.ts";

export const DESCRIPTION = `Attach to a throwaway Chrome several times and print how many attaches worked and ended with remote debugging off. For Linux.

Run it after an agent-browser or Chrome version change, and after a change to ab_session.mjs, approve_attach.mjs or
remote_debugging.mjs:

  bun --no-env-file --config=/dev/null attach_selftest.mjs [--cycles N] [--new-tab] [--wayland]

The unit tests of those scripts run against stand-ins, so they cannot show that a new Chrome or agent-browser
still behaves as the scripts expect. On 10 November 2026 Chrome ignored an Allow press that landed as its prompt
appeared, and only attaches to a real Chrome showed it.

It makes a folder under ~/.local/state with a Chrome profile that has remote debugging switched on, starts the
installed Chrome on it as a systemd user unit, readable by accessibility tools as approve_attach.mjs needs, and N
times runs \`ab_session.mjs attach --approve\` and \`close\` and reads the setting back. Then it attaches two sessions
and checks that the first close leaves the setting on and the second switches it off, that two closes at once switch
it off, and that an attach whose prompt gets a Cancel exits 6. The user's own Chrome and profile are never touched,
but a Chrome window opens on their desktop for the run. --new-tab starts Chrome on its New Tab page, which
agent-browser's tab list leaves out. --wayland starts Chrome as a native Wayland window instead of through X11. It
stops that Chrome and removes the folder, and exits 0 when every step went as expected.`;

const USAGE = `usage: attach_selftest.mjs [-h] [--cycles CYCLES] [--new-tab]
                           [--wayland] [--scripts SCRIPTS]
`;

const OPTIONS = `options:
  -h, --help         show this help message and exit
  --cycles CYCLES    attach and close this many times
  --new-tab          start Chrome on its New Tab page instead of about:blank
  --wayland          start Chrome as a native Wayland window, on WAYLAND_DISPLAY
  --scripts SCRIPTS  folder with ab_session.mjs and approve_attach.mjs
`;

const PARSER: Parser = {
  prog: "attach_selftest.mjs",
  usage: USAGE,
  help: `${USAGE}\n${DESCRIPTION}\n\n${OPTIONS}`,
  options: [
    { flag: "--cycles", convert: integer },
    { flag: "--new-tab" },
    { flag: "--wayland" },
    { flag: "--scripts", convert: text },
  ],
};

const HERE = import.meta.dir;
const EXTENSION = path.extname(import.meta.path); // .ts from the sources, .mjs from the skill's bundle
const ATTACH_LIMIT = Duration.seconds(90);
const CLOSE_LIMIT = Duration.seconds(60);
// remote_debugging.mjs status: the setting is off, or on while a connection is open
const OFF = 0;
const IN_USE = 3;
const REFUSED = 6; // ab_session.mjs attach, after a Cancel

type Environment = Readonly<Record<string, string | undefined>>;

interface Ran {
  // The exit status, negative for a signal as Python gave it, or none when the run passed its limit.
  readonly status: Option.Option<number>;
  readonly output: string;
}

const signalNumber = (signal: NodeJS.Signals | number) =>
  typeof signal === "number" ? signal : (os.constants.signals[signal] ?? 1);

// subprocess.run with both streams captured into one text, and a limit past which the program is killed.
const run = (
  argv: ReadonlyArray<string>,
  environment: Environment,
  limit?: Duration.Duration,
) =>
  Effect.gen(function* () {
    const program = Bun.which(argv[0] ?? "", {
      PATH: environment["PATH"] ?? "",
    });
    if (program === null) {
      return yield* Effect.fail(
        `[Errno 2] No such file or directory: '${argv[0] ?? ""}'`,
      );
    }
    const child = Bun.spawn([program, ...argv.slice(1)], {
      env: environment,
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
    });
    const output = Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ]);
    const exited = Effect.promise(() => child.exited);
    const ended =
      limit === undefined
        ? yield* Effect.asSome(exited)
        : yield* Effect.timeoutOption(exited, limit);
    if (Option.isNone(ended)) {
      child.kill("SIGKILL");
      yield* Effect.promise(() => child.exited);
    }
    const [stdout, stderr] = yield* Effect.promise(() => output);
    const status = Option.map(ended, (code) =>
      child.signalCode === null ? code : -signalNumber(child.signalCode),
    );
    return { status, output: stdout + stderr } satisfies Ran;
  });

// The browser process that holds the throwaway profile, once it has written its DevTools port.
const chromePid = (profile: string) => {
  try {
    const target = fs.readlinkSync(path.join(profile, "SingletonLock"));
    const pid = parseInt(target.slice(target.lastIndexOf("-") + 1));
    if (target.lastIndexOf("-") === -1 || pid === undefined) {
      return undefined;
    }
    process.kill(Number(pid.value), 0);
    return fs.existsSync(path.join(profile, "DevToolsActivePort"))
      ? Number(pid.value)
      : undefined;
  } catch {
    return undefined;
  }
};

// The Chrome the dotfiles pull names in agent-browser's config, else one on PATH: Omarchy's Chrome package installs
// google-chrome-stable and no google-chrome.
const findBrowser = (home: string, environment: Environment) => {
  const named = Result.try(() =>
    get(
      loads(
        fs.readFileSync(path.join(home, ".agent-browser/config.json"), "utf8"),
      ),
      "executablePath",
    ),
  );
  if (
    Result.isSuccess(named) &&
    typeof named.success === "string" &&
    named.success !== ""
  ) {
    return named.success;
  }
  const PATH = { PATH: environment["PATH"] ?? "" };
  return (
    Bun.which("google-chrome", PATH) ??
    Bun.which("google-chrome-stable", PATH) ??
    undefined
  );
};

export const main = (
  argv: ReadonlyArray<string>,
  environment: Environment,
  platform: NodeJS.Platform = process.platform,
) =>
  Effect.gen(function* () {
    const stdio = yield* Stdio;
    const parsed = parse(PARSER, argv);
    if (parsed.kind === "exit") {
      yield* stdio.out(parsed.out);
      yield* stdio.err(parsed.err);
      return parsed.status;
    }
    const cycles = pick.number(parsed.values, "--cycles", 5);
    const newTab = pick.flag(parsed.values, "--new-tab");
    const wayland = pick.flag(parsed.values, "--wayland");
    const scripts = pick.text(parsed.values, "--scripts") ?? HERE;
    const stop = (message: string) =>
      Effect.as(stdio.err(`attach_selftest: ${message}\n`), 1);
    if (platform !== "linux") {
      return yield* stop(
        "Linux only, because the approval goes through AT-SPI",
      );
    }
    const compositor = environment["WAYLAND_DISPLAY"] ?? "";
    if (wayland && compositor === "") {
      return yield* stop("--wayland needs WAYLAND_DISPLAY, such as wayland-1");
    }
    const realHome = environment["HOME"] ?? os.homedir();
    const browser = findBrowser(realHome, environment);
    if (browser === undefined) {
      return yield* stop("no installed Google Chrome found");
    }
    // The children get the throwaway home, so agent-browser finds this Chrome and saves its session files there.
    // They keep the caller's tools: a mise shim would look for its settings in that home.
    const found = Bun.which("agent-browser", {
      PATH: environment["PATH"] ?? "",
    });
    if (found === null) {
      return yield* stop("agent-browser is not on PATH");
    }
    const tag = `attach-selftest-${String(process.pid)}`;
    const home = path.join(realHome, ".local/state", tag);
    const profile = path.join(home, ".config/google-chrome");
    fs.mkdirSync(profile, { recursive: true });
    const mise = yield* Effect.result(
      run(["mise", "which", "agent-browser"], environment),
    );
    const named = Result.isSuccess(mise) ? strip(mise.success.output) : "";
    const real = named === "" || named.includes("\n") ? found : named;
    const children: Environment = {
      ...environment,
      HOME: home,
      XDG_CONFIG_HOME: path.join(home, ".config"),
      XDG_CACHE_HOME: path.join(home, ".cache"),
      PATH: `${path.dirname(real)}:${environment["PATH"] ?? ""}`,
    };
    const chrome = [
      "systemd-run",
      "--user",
      `--unit=${tag}`,
      "--collect",
      "--quiet",
      ...["HOME", "XDG_CONFIG_HOME", "XDG_CACHE_HOME"].map(
        (key) => `--setenv=${key}=${children[key] ?? ""}`,
      ),
      "/usr/bin/env",
      // Only one of the two is left, so Chrome can't fall back to the other.
      ...(wayland
        ? ["-u", "DISPLAY", `WAYLAND_DISPLAY=${compositor}`]
        : [
            "-u",
            "WAYLAND_DISPLAY",
            `DISPLAY=${environment["DISPLAY"] ?? ":0"}`,
          ]),
      "ACCESSIBILITY_ENABLED=1",
      browser,
      "--force-renderer-accessibility",
      "--password-store=basic",
      "--no-first-run",
      "--no-default-browser-check",
      ...(wayland ? ["--ozone-platform=wayland"] : []),
      ...(newTab ? [] : ["about:blank"]),
    ];
    const session = bunScript(path.join(scripts, `ab_session${EXTENSION}`));
    const setting = [
      ...bunScript(path.join(scripts, `remote_debugging${EXTENSION}`)),
      "status",
    ];
    const stopChrome = run(["systemctl", "--user", "stop", tag], environment);

    const cleanUp = Effect.gen(function* () {
      yield* Effect.ignore(stopChrome);
      fs.rmSync(home, { recursive: true, force: true });
      // agent-browser 0.42.0 leaves a closed session's .target file behind in its runtime folder.
      const runtime = path.join(
        environment["XDG_RUNTIME_DIR"] ?? "/nonexistent",
        "agent-browser",
      );
      const left = Result.try(() => fs.readdirSync(runtime));
      for (const name of Result.isSuccess(left) ? left.success : []) {
        if (name.startsWith(`${tag}-`) && name.endsWith(".target")) {
          fs.rmSync(path.join(runtime, name), { force: true });
        }
      }
    });

    // Starts Chrome with remote debugging switched on, as the user does before an attach, and gives its process ID.
    const startChrome = Effect.gen(function* () {
      fs.rmSync(path.join(profile, "DevToolsActivePort"), { force: true });
      fs.writeFileSync(
        path.join(profile, "Local State"),
        dumps(
          new Map([
            [
              "devtools",
              new Map([
                ["remote_debugging", new Map([["user-enabled", true]])],
              ]),
            ],
          ]),
        ),
      );
      const started = yield* run(chrome, environment);
      if (Option.getOrElse(started.status, () => 1) !== 0) {
        return yield* Effect.fail(
          `Command ${jsonText(chrome)} returned non-zero exit status ${String(Option.getOrElse(started.status, () => 1))}.`,
        );
      }
      const deadline = performance.now() + 30_000;
      let pid = chromePid(profile);
      while (pid === undefined) {
        if (performance.now() > deadline) {
          return yield* Effect.fail("Chrome did not start within 30 s");
        }
        yield* Effect.sleep(Duration.millis(500));
        pid = chromePid(profile);
      }
      return pid;
    });

    // The exit status of one of the skill's scripts, with its output shown when that is not the one expected.
    const expecting = Effect.fnUntraced(function* (
      argv: ReadonlyArray<string>,
      limit: Duration.Duration,
      expected: number,
    ) {
      const ran = yield* run(argv, children, limit);
      const status = Option.match(ran.status, {
        onNone: () => "timeout",
        onSome: String,
      });
      if (status === String(expected)) {
        return undefined;
      }
      yield* stdio.out(`${tail(ran.output, 600)}\n`);
      return status;
    });
    const attach = (pid: number, name: string) =>
      expecting(
        [...session, "attach", `--approve=${String(pid)}`, name],
        ATTACH_LIMIT,
        0,
      );
    const close = (name: string) =>
      expecting([...session, "close", name], CLOSE_LIMIT, 0);
    const reads = (expected: number) =>
      expecting(setting, CLOSE_LIMIT, expected);

    const single = Effect.fnUntraced(function* (count: number) {
      const name = `${tag}-${String(count)}`;
      const pid = yield* startChrome;
      const failed = yield* attach(pid, name);
      yield* close(name);
      const left = failed === undefined ? yield* reads(OFF) : undefined;
      if (chromePid(profile) === undefined) {
        return yield* Effect.fail(
          `Chrome stopped after attach ${String(count)}`,
        );
      }
      yield* stopChrome;
      yield* stdio.out(
        `attach ${String(count)}: ${failed !== undefined ? `FAILED (${failed})` : left !== undefined ? `FAILED, remote debugging not off (${left})` : "ok, remote debugging off"}\n`,
      );
      return failed === undefined && left === undefined;
    });

    // Runs steps on a fresh Chrome up to the first that fails, and says how it went.
    const story = Effect.fnUntraced(function* (
      title: string,
      went: string,
      steps: (
        pid: number,
      ) => ReadonlyArray<
        readonly [string, Effect.Effect<string | undefined, string>]
      >,
    ) {
      for (const [what, step] of steps(yield* startChrome)) {
        const status = yield* step;
        if (status !== undefined) {
          yield* stdio.out(`${title}: FAILED at ${what} (${status})\n`);
          yield* stopChrome;
          return false;
        }
      }
      yield* stdio.out(`${title}: ok, ${went}\n`);
      yield* stopChrome;
      return true;
    });
    const [first, second] = [`${tag}-first`, `${tag}-second`];

    const inOrder = story(
      "two sessions",
      "on until the second closed, then off",
      (pid) => [
        ["first attach", attach(pid, first)],
        ["second attach", attach(pid, second)],
        ["close of the first", close(first)],
        ["remote debugging still on for the second", reads(IN_USE)],
        ["close of the second", close(second)],
        ["remote debugging off", reads(OFF)],
      ],
    );
    const together = story("two closes at once", "off", (pid) => [
      ["first attach", attach(pid, first)],
      ["second attach", attach(pid, second)],
      [
        "the closes",
        Effect.map(
          Effect.all([close(first), close(second)], { concurrency: 2 }),
          ([one, two]) => one ?? two,
        ),
      ],
      ["remote debugging off", reads(OFF)],
    ]);

    // Presses Cancel as the user would, again until Chrome takes it.
    const cancel = (pid: number) =>
      Effect.gen(function* () {
        for (;;) {
          const pressed = yield* run(
            [
              ...bunScript(path.join(scripts, `atspi_do${EXTENSION}`)),
              "--pid",
              String(pid),
              "--role",
              "button",
              "--name",
              "^Cancel$",
              "--action",
              "press",
              "--skip-documents",
            ],
            environment,
            CLOSE_LIMIT,
          );
          if (Option.contains(pressed.status, 0)) {
            yield* Effect.sleep(Duration.millis(700));
          }
        }
      });
    // agent-browser waits 5 seconds for the answer, which a busy machine can miss, so there are three tries.
    const refused = Effect.gen(function* () {
      for (const which of ["first", "second", "third"]) {
        const right = yield* story(
          `a Cancel, ${which} try`,
          "the attach exits 6",
          (pid) => [
            [
              "the attach",
              Effect.raceFirst(
                expecting(
                  [...session, "attach", `--direct=${profile}`, first],
                  ATTACH_LIMIT,
                  REFUSED,
                ),
                cancel(pid),
              ),
            ],
          ],
        );
        if (right) {
          return true;
        }
      }
      return false;
    });

    const cycle = Effect.gen(function* () {
      let worked = 0;
      for (let count = 1; count <= cycles; count += 1) {
        worked += (yield* single(count)) ? 1 : 0;
      }
      const stories = [yield* inOrder, yield* together, yield* refused];
      return { worked, stories: stories.every(Boolean) };
    });

    const outcome = yield* Effect.result(cycle).pipe(Effect.ensuring(cleanUp));
    if (Result.isFailure(outcome)) {
      return yield* stop(outcome.failure);
    }
    yield* stdio.out(
      `${String(outcome.success.worked)} of ${String(cycles)} attached and switched off\n`,
    );
    return outcome.success.worked === cycles && outcome.success.stories ? 0 : 1;
  });

if (import.meta.main) {
  runScript(main(process.argv.slice(2), process.env));
}
