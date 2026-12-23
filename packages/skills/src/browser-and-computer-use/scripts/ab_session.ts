import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { Duration, Effect, Result, Schema } from "effect";
import { bunScript, runScript, Stdio } from "../../lib/cli.ts";
import {
  dumps,
  get,
  isDict,
  isList,
  loads,
  parseInt,
  PyInt,
  repr,
  str,
  strip,
  tail,
  truthy,
} from "../../lib/py.ts";
import type { PyValue } from "../../lib/py.ts";

export const USAGE = `Run agent-browser commands in one named session with the same launch flags every time.

While the session runs, a command that leaves out a launch flag keeps its value, but one that changes or adds
--profile, --user-agent or --args relaunches the browser on a blank page without its session cookies. Once the
session's daemon has stopped, a command without the flags starts a browser without the profile.

  ab_session.mjs start NAME FLAG... -- [COMMAND...]   save NAME's flags, then run COMMAND, usually open URL
  ab_session.mjs attach NAME [COMMAND...]             start NAME on the user's running Chrome, pinned to its tab
  ab_session.mjs attach --approve[=PID] NAME [COMMAND...]
                                                      the same on Linux, pressing Allow on the prompts this attach raises
  ab_session.mjs run NAME COMMAND...                  run COMMAND with NAME's saved flags
  ab_session.mjs close NAME                           close NAME with its saved flags and forget them

Run each as \`bun --no-env-file --config=/dev/null ab_session.mjs ...\`.

attach stops with exit 3 and agent-browser's error when Chrome refused the session or nobody approved it in time.
It closes that session, so attach again. --approve runs the attach under approve_attach.mjs, which
exits 4 without attaching when Chrome shows accessibility tools nothing, because it started without
ACCESSIBILITY_ENABLED=1 while the desktop's AT-SPI switch was off, or without --force-renderer-accessibility, and
takes Chrome's browser process from the default profile's SingletonLock unless PID is given. Use it only after
the user said yes to attaching in this task, or for a read that the browser skill exempts from that yes.

close ends the session's daemon itself when agent-browser's own close fails, as it did on WSL on 10 November
2026 after attaches nobody approved: on Linux it reads the daemon's PID from the session's pid file, checks that
the process carries this session's name, and stops it.

start also saves DISPLAY and WAYLAND_DISPLAY, and run and close put them back, so a browser that stopped
starts again on the display it first used, such as the hidden :99, and not on the user's desktop.

On Linux, start adds --force-renderer-accessibility to a --headed session's --args, so that AT-SPI tools such as
cua-driver can read its pages: without it, Chrome showed them a stub of 3 nodes instead of a page's tree on
24 November 2026. agent-browser does not pass ACCESSIBILITY_ENABLED=1 on to Chrome, so the flag is the route.

The flags live in ~/.local/state/agent-browser-sessions/NAME.json. For macOS and Linux. On Windows, start the
session with windows-session.ps1, and pass it the same flags when you start that session again.
`;

const ATTACH = ["--auto-connect", "--pin-tab"];
const A11Y_FLAG = "--force-renderer-accessibility";
const HERE = import.meta.dir;
const EXTENSION = path.extname(import.meta.path); // .ts from the sources, .mjs from the skill's bundle

type Environment = Record<string, string | undefined>;

// What the script reads from the machine, so a test can stand in for it.
export interface Host {
  readonly home: string;
  readonly platform: NodeJS.Platform;
  readonly environment: Environment; // this run's environment, changed as Python changed os.environ
  readonly proc: string; // the /proc folder
}

export const host = (environment: Environment): Host => {
  const home = environment["HOME"] ?? os.homedir();
  // One agent-browser for every call: a shell started before an upgrade still has the older version first on its
  // PATH, and two versions on one session restart its daemon, which closes its pages.
  const shims = path.join(home, ".local/share/mise/shims");
  const pinned = fs.existsSync(path.join(shims, "agent-browser"))
    ? { PATH: `${shims}${path.delimiter}${environment["PATH"] ?? ""}` }
    : {};
  return {
    home,
    platform: process.platform,
    environment: { ...environment, ...pinned },
    proc: "/proc",
  };
};

// A stop with a message on stderr and exit 1, as Python's sys.exit(text) was.
export class Exit extends Schema.TaggedError<
  Exit,
  { readonly brand: unique symbol }
>()("SessionExit", { message: Schema.String }) {}

const exit = (message: string) => new Exit({ message });

const stateDir = (home: string) =>
  path.join(home, ".local/state/agent-browser-sessions");

export const stateFile = (home: string, name: string) =>
  /^[A-Za-z0-9_.-]+$/.test(name)
    ? Result.succeed(path.join(stateDir(home), `${name}.json`))
    : Result.fail(exit(`ab_session: unusable session name ${repr(name)}`));

const display = (environment: Environment): PyValue =>
  new Map<string, PyValue>(
    ["DISPLAY", "WAYLAND_DISPLAY"].map((key) => [
      key,
      environment[key] ?? null,
    ]),
  );

export const withAccessibility = (
  flags: ReadonlyArray<string>,
  platform: NodeJS.Platform,
): ReadonlyArray<string> => {
  if (platform !== "linux" || !flags.includes("--headed")) {
    return flags;
  }
  for (let index = 0; index < flags.length; index += 1) {
    let flag = flags[index] ?? "";
    let value: string;
    let rest: ReadonlyArray<string>;
    if (flag.startsWith("--args=")) {
      value = flag.slice("--args=".length);
      flag = "--args";
      rest = flags.slice(index + 1);
    } else if (flag === "--args" && index + 1 < flags.length) {
      value = flags[index + 1] ?? "";
      rest = flags.slice(index + 2);
    } else {
      continue;
    }
    if (value.split(/[\n,]/).includes(A11Y_FLAG)) {
      return flags;
    }
    const separator = value.includes("\n") ? "\n" : ","; // --args takes one or the other
    return [
      ...flags.slice(0, index),
      flag,
      `${value}${separator}${A11Y_FLAG}`,
      ...rest,
    ];
  }
  return [...flags, "--args", A11Y_FLAG];
};

const useDisplay = (environment: Environment, saved: PyValue) => {
  if (!isDict(saved)) {
    return;
  }
  for (const [key, value] of saved) {
    if (value === null) {
      delete environment[key];
    } else {
      environment[key] = str(value);
    }
  }
};

const signalNumber = (signal: NodeJS.Signals | number) =>
  typeof signal === "number" ? signal : (os.constants.signals[signal] ?? 1);

const which = (program: string, environment: Environment) =>
  program.includes("/")
    ? program
    : Bun.which(program, { PATH: environment["PATH"] ?? "" });

const cannotRun = (program: string) =>
  exit(`ab_session: cannot run ${program}: it is not on PATH`);

// Runs a command in this process's place, as os.execvp did: with this process's streams, ending with its exit
// status, or by the signal that ended it. A signal sent to this process goes on to the command.
export const replace = (
  argv: ReadonlyArray<string>,
  environment: Environment,
) =>
  Effect.gen(function* () {
    const program = which(argv[0] ?? "", environment);
    if (program === null) {
      return yield* cannotRun(argv[0] ?? "");
    }
    const child = Bun.spawn([program, ...argv.slice(1)], {
      env: environment,
      stdin: "inherit",
      stdout: "inherit",
      stderr: "inherit",
    });
    const forward = (signal: NodeJS.Signals) => {
      child.kill(signal);
    };
    // A terminal sends Ctrl+C and Ctrl+\ to the whole group, the command included, so those are only kept from
    // ending this process first.
    const ignore = () => {};
    process.on("SIGTERM", forward);
    process.on("SIGHUP", forward);
    process.on("SIGINT", ignore);
    process.on("SIGQUIT", ignore);
    const status = yield* Effect.promise(() => child.exited).pipe(
      Effect.ensuring(
        Effect.sync(() => {
          process.removeListener("SIGTERM", forward);
          process.removeListener("SIGHUP", forward);
          process.removeListener("SIGINT", ignore);
          process.removeListener("SIGQUIT", ignore);
        }),
      ),
    );
    if (child.signalCode !== null) {
      process.kill(process.pid, child.signalCode);
      yield* Effect.sleep(Duration.seconds(1));
      return 128 + signalNumber(child.signalCode);
    }
    return status;
  });

interface Ran {
  readonly status: number;
  readonly stdout: string;
  readonly stderr: string;
}

// subprocess.run of a command, its output captured or left on this process's streams.
const runCommand = (
  argv: ReadonlyArray<string>,
  environment: Environment,
  capture: boolean,
) =>
  Effect.gen(function* () {
    const program = which(argv[0] ?? "", environment);
    if (program === null) {
      return yield* cannotRun(argv[0] ?? "");
    }
    const child = Bun.spawn([program, ...argv.slice(1)], {
      env: environment,
      stdin: "inherit",
      stdout: capture ? "pipe" : "inherit",
      stderr: capture ? "pipe" : "inherit",
    });
    const [status, stdout, stderr] = yield* Effect.promise(() =>
      Promise.all([
        child.exited,
        capture ? new Response(child.stdout).text() : Promise.resolve(""),
        capture ? new Response(child.stderr).text() : Promise.resolve(""),
      ]),
    );
    const code =
      child.signalCode === null ? status : -signalNumber(child.signalCode);
    return { status: code, stdout, stderr } satisfies Ran;
  });

// Runs the session's first command, which makes the attach, and returns agent-browser's error when it fails.
export const attachError = (
  name: string,
  flags: ReadonlyArray<string>,
  environment: Environment,
) =>
  Effect.gen(function* () {
    const done = yield* runCommand(
      ["agent-browser", "--session", name, ...flags, "--json", "tab", "list"],
      environment,
      true,
    );
    const parsed = Result.try(() => loads(done.stdout));
    const reply = Result.isSuccess(parsed) ? parsed.success : null;
    if (done.status === 0 && truthy(get(reply, "success"))) {
      return undefined;
    }
    const error = get(reply, "error");
    if (truthy(error)) {
      return str(error);
    }
    const output = tail(strip(done.stdout + done.stderr), 300);
    return output === "" ? `exit status ${String(done.status)}` : output;
  });

// Chrome's browser process, from the HOST-PID target of its profile folder's SingletonLock link.
export const chromePid = (lock: string) => {
  const refused = exit(
    `ab_session: no running Chrome found at ${lock}; pass --approve=PID`,
  );
  const target = Result.try(() => fs.readlinkSync(lock));
  if (Result.isFailure(target)) {
    return Result.fail(refused);
  }
  const cut = target.success.lastIndexOf("-");
  const pid = cut === -1 ? undefined : parseInt(target.success.slice(cut + 1));
  if (pid === undefined) {
    return Result.fail(refused);
  }
  const number = Number(pid.value);
  try {
    process.kill(number, 0);
  } catch (error) {
    if (!(
      error instanceof Error &&
      "code" in error &&
      error.code === "EPERM"
    )) {
      return Result.fail(refused);
    }
  }
  return Result.succeed(number);
};

export const approveCommand = (
  pid: number,
  name: string,
  rest: ReadonlyArray<string>,
) => [
  ...bunScript(path.join(HERE, `approve_attach${EXTENSION}`)),
  "--pid",
  String(pid),
  "--",
  ...bunScript(path.join(HERE, `ab_session${EXTENSION}`)),
  "attach",
  name,
  ...rest,
];

// The PID in NAME's pid file, or none unless that process carries NAME as its session. The check keeps a recycled
// PID, or another session's daemon, from being stopped.
export const daemonPid = (name: string, runtime: string, proc: string) => {
  try {
    const pid = parseInt(
      fs.readFileSync(path.join(runtime, `${name}.pid`), "utf8"),
    );
    if (pid === undefined) {
      return undefined;
    }
    const environment = fs
      .readFileSync(path.join(proc, pid.value.toString(), "environ"))
      .toString("latin1")
      .split("\0");
    return environment.includes(`AGENT_BROWSER_SESSION=${name}`)
      ? Number(pid.value)
      : undefined;
  } catch {
    return undefined;
  }
};

// Ends NAME's daemon after its own close failed. True once that process is gone.
export const stopDaemon = (name: string, runtime: string, proc = "/proc") =>
  Effect.gen(function* () {
    const stdio = yield* Stdio;
    const pid = daemonPid(name, runtime, proc);
    if (pid === undefined) {
      return false;
    }
    for (const sent of ["SIGTERM", "SIGKILL"] as const) {
      const killed = Result.try(() => process.kill(pid, sent));
      if (Result.isFailure(killed)) {
        const error = killed.failure;
        if (
          error instanceof Error &&
          "code" in error &&
          error.code === "ESRCH"
        ) {
          return true;
        }
        return yield* Effect.die(error);
      }
      for (let tick = 0; tick < 20; tick += 1) {
        yield* Effect.sleep(Duration.millis(100));
        if (daemonPid(name, runtime, proc) === undefined) {
          yield* stdio.err(
            `ab_session: ${name}'s daemon ignored close, so process ${String(pid)} was stopped\n`,
          );
          return true;
        }
      }
    }
    return false;
  });

export const socketDir = (environment: Environment) => {
  const pinned = environment["AGENT_BROWSER_SOCKET_DIR"];
  if (pinned !== undefined && pinned !== "") {
    return pinned;
  }
  return path.join(
    environment["XDG_RUNTIME_DIR"] ?? "/nonexistent",
    "agent-browser",
  );
};

export const waitUntilGone = (
  name: string,
  runtime: string,
  timeout = Duration.seconds(2),
  proc = "/proc",
) =>
  Effect.gen(function* () {
    const deadline = performance.now() + Duration.toMillis(timeout);
    while (daemonPid(name, runtime, proc) !== undefined) {
      if (performance.now() >= deadline) {
        return false;
      }
      yield* Effect.sleep(Duration.millis(50));
    }
    return true;
  });

// What close calls, so a test can stand in for agent-browser and the daemon.
export interface Closing {
  readonly agentBrowserClose: (
    name: string,
    flags: ReadonlyArray<string>,
  ) => Effect.Effect<number, Exit>;
  readonly waitUntilGone: (
    name: string,
    runtime: string,
  ) => Effect.Effect<boolean>;
  readonly stopDaemon: (
    name: string,
    runtime: string,
  ) => Effect.Effect<boolean, never, Stdio>;
}

export const closing = (environment: Environment, proc: string): Closing => ({
  agentBrowserClose: (name, flags) =>
    Effect.map(
      runCommand(
        ["agent-browser", "--session", name, ...flags, "close"],
        environment,
        false,
      ),
      (done) => done.status,
    ),
  waitUntilGone: (name, runtime) =>
    waitUntilGone(name, runtime, Duration.seconds(2), proc),
  stopDaemon: (name, runtime) => stopDaemon(name, runtime, proc),
});

export const close = (
  name: string,
  flags: ReadonlyArray<string>,
  file: string,
  environment: Environment,
  using: Closing,
) =>
  Effect.gen(function* () {
    const status = yield* using.agentBrowserClose(name, flags);
    const runtime = socketDir(environment);
    if (status === 0) {
      if (!(yield* using.waitUntilGone(name, runtime))) {
        yield* using.stopDaemon(name, runtime);
      }
      fs.unlinkSync(file);
      return 0;
    }
    if (yield* using.stopDaemon(name, runtime)) {
      fs.unlinkSync(file);
      return 0;
    }
    return status;
  });

// Python's == on the values json.loads gives: dicts whatever their order, and 1 == 1.0 == True.
const same = (a: PyValue, b: PyValue): boolean => {
  const numeric = (value: PyValue) =>
    value instanceof PyInt
      ? Number(value.value)
      : typeof value === "boolean"
        ? Number(value)
        : value;
  if (isDict(a) || isDict(b)) {
    return (
      isDict(a) &&
      isDict(b) &&
      a.size === b.size &&
      [...a].every(
        ([key, value]) => b.has(key) && same(value, b.get(key) ?? null),
      )
    );
  }
  if (isList(a) || isList(b)) {
    return (
      isList(a) &&
      isList(b) &&
      a.length === b.length &&
      a.every((value, index) => same(value, b[index] ?? null))
    );
  }
  return numeric(a) === numeric(b);
};

const readSaved = (file: string) =>
  Result.mapError(
    Result.try(() => loads(fs.readFileSync(file, "utf8"))),
    (error) =>
      exit(
        `ab_session: ${file} is not JSON: ${error instanceof Error ? error.message : String(error)}`,
      ),
  );

const program = (args: ReadonlyArray<string>, machine: Host, using: Closing) =>
  Effect.gen(function* () {
    const stdio = yield* Stdio;
    const environment = machine.environment;
    const [op = "", nameArgument = "", ...given] = args;
    if (args.length < 2 || !["start", "attach", "run", "close"].includes(op)) {
      return yield* exit(USAGE);
    }
    const attach = op === "attach";
    if (attach && nameArgument.startsWith("--approve")) {
      const [session, ...after] = given;
      if (session === undefined) {
        return yield* exit("ab_session: attach --approve needs a NAME");
      }
      const cut = nameArgument.indexOf("=");
      let pid: number;
      if (cut === -1) {
        pid = yield* Effect.fromResult(
          chromePid(
            path.join(machine.home, ".config/google-chrome/SingletonLock"),
          ),
        );
      } else {
        const parsed = parseInt(nameArgument.slice(cut + 1));
        if (parsed === undefined) {
          return yield* exit(
            `ab_session: invalid literal for int() with base 10: ${repr(nameArgument.slice(cut + 1))}`,
          );
        }
        pid = Number(parsed.value);
      }
      return yield* replace(approveCommand(pid, session, after), environment);
    }
    const name = nameArgument;
    const verb = attach ? "start" : op;
    const rest = attach ? [...ATTACH, "--", ...given] : given;
    const file = yield* Effect.fromResult(stateFile(machine.home, name));
    if (verb === "start") {
      const cut = rest.indexOf("--");
      if (cut === -1) {
        return yield* exit("ab_session: start needs FLAG... -- [COMMAND...]");
      }
      const given = rest.slice(0, cut);
      const command = rest.slice(cut + 1);
      const flags = attach ? given : withAccessibility(given, machine.platform);
      const record: PyValue = new Map<string, PyValue>([
        ["flags", [...flags]],
        ["display", display(environment)],
      ]);
      if (fs.existsSync(file)) {
        const saved = yield* Effect.fromResult(readSaved(file));
        if (!same(saved, record)) {
          return yield* exit(
            `ab_session: ${name} already runs with ${repr(saved)}; close it first`,
          );
        }
      } else {
        fs.mkdirSync(stateDir(machine.home), { recursive: true });
        fs.writeFileSync(file, dumps(record));
      }
      if (attach) {
        const error = yield* attachError(name, flags, environment);
        if (error !== undefined) {
          yield* stdio.err(`ab_session: ${name} is not attached: ${error}\n`);
          yield* close(name, flags, file, environment, using);
          return 3;
        }
      }
      if (command.length > 0) {
        return yield* replace(
          ["agent-browser", "--session", name, ...flags, ...command],
          environment,
        );
      }
      return 0;
    }
    if (!fs.existsSync(file)) {
      return yield* exit(
        `ab_session: no saved flags for ${name}; run start first`,
      );
    }
    const saved = yield* Effect.fromResult(readSaved(file));
    const savedFlags = get(saved, "flags");
    if (!isList(savedFlags)) {
      return yield* exit(`ab_session: ${file} holds no list of flags`);
    }
    const flags = savedFlags.map((flag) => str(flag));
    useDisplay(
      environment,
      isDict(saved) ? (saved.get("display") ?? null) : null,
    );
    if (verb === "run") {
      if (rest.length === 0) {
        return yield* exit("ab_session: run needs a COMMAND");
      }
      return yield* replace(
        ["agent-browser", "--session", name, ...flags, ...rest],
        environment,
      );
    }
    return yield* close(name, flags, file, environment, using);
  });

export const main = (
  args: ReadonlyArray<string>,
  machine: Host,
  using?: Closing,
) =>
  Effect.gen(function* () {
    const stdio = yield* Stdio;
    const outcome = yield* Effect.result(
      program(
        args,
        machine,
        using ?? closing(machine.environment, machine.proc),
      ),
    );
    if (Result.isFailure(outcome)) {
      yield* stdio.err(`${outcome.failure.message}\n`);
      return 1;
    }
    // A status Python's sys.exit took as negative, for a command a signal ended, is that number modulo 256.
    return ((outcome.success % 256) + 256) % 256;
  });

if (import.meta.main) {
  runScript(main(process.argv.slice(2), host(process.env)));
}
