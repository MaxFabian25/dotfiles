import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { Duration, Effect, Option, Result } from "effect";
import { runScript, Stdio } from "../../lib/cli.ts";
import { dumps, get, loads, parseInt, strip, tail } from "../../lib/py.ts";
import { integer, parse, pick, text } from "../lib/session-argparse.ts";
import type { Parser } from "../lib/session-argparse.ts";

export const DESCRIPTION = `Attach to a throwaway Chrome several times and print how many attaches worked. For Linux.

Run it after an agent-browser or Chrome version change, and after a change to ab_session.mjs or approve_attach.mjs:

  bun --no-env-file attach_selftest.mjs [--cycles N] [--new-tab]

The unit tests of those scripts run against stand-ins, so they cannot show that a new Chrome or agent-browser
still behaves as the scripts expect. On 10 November 2026 Chrome ignored an Allow press that landed as its prompt
appeared, and only attaches to a real Chrome showed it.

It makes a folder under ~/.local/state with a Chrome profile that has remote debugging switched on, starts the
installed Chrome on it as a systemd user unit, readable by accessibility tools as approve_attach.mjs needs, and runs \`ab_session.mjs attach --approve\` and \`close\` N times. The user's
own Chrome and profile are never touched, but a Chrome window opens on their desktop for the run. --new-tab
starts Chrome on its New Tab page, which agent-browser's tab list leaves out. It stops that Chrome and removes
the folder, and exits 0 when every attach worked.`;

const USAGE = `usage: attach_selftest.mjs [-h] [--cycles CYCLES] [--new-tab]
                           [--scripts SCRIPTS]
`;

const OPTIONS = `options:
  -h, --help         show this help message and exit
  --cycles CYCLES    attach and close this many times
  --new-tab          start Chrome on its New Tab page instead of about:blank
  --scripts SCRIPTS  folder with ab_session.mjs and approve_attach.mjs
`;

const PARSER: Parser = {
  prog: "attach_selftest.mjs",
  usage: USAGE,
  help: `${USAGE}\n${DESCRIPTION}\n\n${OPTIONS}`,
  options: [
    { flag: "--cycles", convert: integer },
    { flag: "--new-tab" },
    { flag: "--scripts", convert: text },
  ],
};

const HERE = import.meta.dir;
const EXTENSION = path.extname(import.meta.path); // .ts from the sources, .mjs from the skill's bundle
const ATTACH_LIMIT = Duration.seconds(90);
const CLOSE_LIMIT = Duration.seconds(60);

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
    const scripts = pick.text(parsed.values, "--scripts") ?? HERE;
    const stop = (message: string) =>
      Effect.as(stdio.err(`attach_selftest: ${message}\n`), 1);
    if (platform !== "linux") {
      return yield* stop(
        "Linux only, because the approval goes through AT-SPI",
      );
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
    fs.writeFileSync(
      path.join(profile, "Local State"),
      dumps(
        new Map([
          [
            "devtools",
            new Map([["remote_debugging", new Map([["user-enabled", true]])]]),
          ],
        ]),
      ),
    );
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
      "-u",
      "WAYLAND_DISPLAY",
      `DISPLAY=${environment["DISPLAY"] ?? ":0"}`,
      "ACCESSIBILITY_ENABLED=1",
      browser,
      "--force-renderer-accessibility",
      "--password-store=basic",
      "--no-first-run",
      "--no-default-browser-check",
      ...(newTab ? [] : ["about:blank"]),
    ];
    const session = [
      process.execPath,
      "--no-env-file",
      path.join(scripts, `ab_session${EXTENSION}`),
    ];

    const cleanUp = Effect.gen(function* () {
      yield* Effect.ignore(
        run(["systemctl", "--user", "stop", tag], environment),
      );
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

    const cycle = Effect.gen(function* () {
      const started = yield* run(chrome, environment);
      if (Option.getOrElse(started.status, () => 1) !== 0) {
        return yield* Effect.fail(
          `Command ${JSON.stringify(chrome)} returned non-zero exit status ${String(Option.getOrElse(started.status, () => 1))}.`,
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
      let worked = 0;
      for (let count = 1; count <= cycles; count += 1) {
        const name = `${tag}-${String(count)}`;
        const attach = yield* run(
          [...session, "attach", `--approve=${String(pid)}`, name],
          children,
          ATTACH_LIMIT,
        );
        const status = Option.match(attach.status, {
          onNone: () => "timeout",
          onSome: String,
        });
        worked += status === "0" ? 1 : 0;
        yield* stdio.out(
          `attach ${String(count)}: ${status === "0" ? "ok" : `FAILED (${status})`}\n`,
        );
        if (status !== "0") {
          yield* stdio.out(`${tail(attach.output, 600)}\n`);
        }
        const closed = yield* run(
          [...session, "close", name],
          children,
          CLOSE_LIMIT,
        );
        if (Option.isNone(closed.status)) {
          return yield* Effect.fail(
            `the close of ${name} took more than 60 seconds`,
          );
        }
        if (chromePid(profile) === undefined) {
          return yield* Effect.fail(
            `Chrome stopped after attach ${String(count)}`,
          );
        }
      }
      return worked;
    });

    const outcome = yield* Effect.result(cycle).pipe(Effect.ensuring(cleanUp));
    if (Result.isFailure(outcome)) {
      return yield* stop(outcome.failure);
    }
    yield* stdio.out(
      `${String(outcome.success)} of ${String(cycles)} attached\n`,
    );
    return outcome.success === cycles ? 0 : 1;
  });

if (import.meta.main) {
  runScript(main(process.argv.slice(2), process.env));
}
