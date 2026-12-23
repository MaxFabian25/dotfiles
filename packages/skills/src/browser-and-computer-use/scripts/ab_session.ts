import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { Duration, Effect, Option, Result, Schema } from "effect";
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
import { failStart, Processes } from "../../lib/processes.ts";
import {
  address,
  DebuggingError,
  defaultProfile,
  endpoint,
  finish,
  firstServing,
  holder,
  INSPECT_PAGE,
  knownProfiles,
  PRESS,
  profileAt,
  sentence,
  STOPS,
} from "../lib/remote-debugging.ts";
import type { Connection, Outcome, Profile } from "../lib/remote-debugging.ts";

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

attach stops with exit 3 and agent-browser's error when nobody approved the session in time: the first prompt within
20 seconds, and the second within 60 seconds from the start. It closes that session, so attach again.

--approve runs the attach under approve_attach.mjs, which exits 4 without attaching when Chrome shows accessibility
tools nothing, because it started without ACCESSIBILITY_ENABLED=1 while the desktop's AT-SPI switch was off, or
without --force-renderer-accessibility. It attaches to the first of Google Chrome, Chrome Canary, Chromium and Brave
that has remote debugging on, or to the one whose browser process is PID. That attach raises one prompt, which has
to be pressed within 5 seconds. Use it only after the user said yes to attaching in this task, or for a read that
the browser skill exempts from that yes.

close of an attached session first switches off "Allow remote debugging" in the browser it was attached to, over
the connection the session holds, reads the setting back and says so on stderr. It leaves the setting on, and names
the program, while another connection is open, because switching off would cut it. It exits 5 when the session is
closed and the setting is still on or can't be read, or when it can't tell which browser the session was attached to.
While another of the skill's scripts switches the setting off, close waits for it, up to 60 seconds.

An attach that fails, or that a signal or Ctrl+C stops, holds no approved connection to switch the setting off with.
With --approve it switches off over a new one, and without it, or on exit 4, it says that the setting is still on.
remote_debugging.mjs switches it off then. When the user presses Cancel on the prompt of attach --approve, it exits 6
and raises and presses no other prompt, so the setting stays on.

close ends the session's daemon itself when agent-browser's own close fails, as it did on WSL on 10 November
2026 after attaches nobody approved, or when that takes more than 20 seconds for an attached session: it reads the
daemon's PID from the session's pid file, checks that the process carries this session's name, and stops it.

start also saves DISPLAY and WAYLAND_DISPLAY, and run and close put them back, so a browser that stopped
starts again on the display it first used, such as the hidden :99, and not on the user's desktop.

On Linux, start adds --force-renderer-accessibility to a --headed session's --args, so that AT-SPI tools such as
cua-driver can read its pages: without it, Chrome showed them a stub of 3 nodes instead of a page's tree on
24 November 2026. agent-browser does not pass ACCESSIBILITY_ENABLED=1 on to Chrome, so the flag is the route.

The flags live in ~/.local/state/agent-browser-sessions/NAME.json. For macOS and Linux. On Windows, start the
session with windows-session.ps1, and pass it the same flags when you start that session again.
`;

const AUTO = "--auto-connect";
// How attach --approve calls attach: with the folder of the browser to join, whose exact address it then gives
// agent-browser. Measured with 0.45.1 on 23 December 2026: --auto-connect connects twice, so Chrome asks twice, and
// after a Cancel it connects twice more. An address makes it connect once, and fail at once on a Cancel, but wait only
// 5 seconds for the approval instead of 20, which is too short for a person.
const DIRECT = "--direct=";
const A11Y_FLAG = "--force-renderer-accessibility";
export const STILL_ON = 5; // exit status when the session closed and remote debugging is or may be still on
export const REFUSED = 6; // exit status of an attach whose prompt the user cancelled
const SWITCH_LIMIT = Duration.seconds(30);
// agent-browser gives up 20 seconds after the first prompt of --auto-connect, and never after the second. While it
// waits, a close waits too, until the session's process is stopped.
const ATTACH_LIMIT = Duration.seconds(60);
const CLOSE_LIMIT = Duration.seconds(20);
const UNAPPROVED_CLOSE_LIMIT = Duration.seconds(5);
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

// subprocess.run of a command, its output captured or left on this process's streams. stopped gets a way to stop it.
// With group, that stops every process the command started. agent-browser needs that, because it runs under a
// launcher: when only the launcher ends, the program behind it lives on, and starts the session again once it is gone.
const runCommand = (
  argv: ReadonlyArray<string>,
  environment: Environment,
  capture: boolean,
  stopped?: (stop: (signal: NodeJS.Signals) => void) => void,
  group = false,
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
      detached: group,
    });
    let over = false;
    stopped?.((signal) => {
      if (over) {
        return;
      }
      try {
        process.kill(group ? -child.pid : child.pid, signal);
      } catch {} // it ended just now
    });
    const [status, stdout, stderr] = yield* Effect.promise(() =>
      Promise.all([
        child.exited,
        capture ? new Response(child.stdout).text() : Promise.resolve(""),
        capture ? new Response(child.stderr).text() : Promise.resolve(""),
      ]),
    );
    over = true;
    const code =
      child.signalCode === null ? status : -signalNumber(child.signalCode);
    return { status: code, stdout, stderr } satisfies Ran;
  });

// Stops a command that still runs after a while. The timer keeps nothing waiting.
const after = (
  limit: Duration.Duration,
  stop: (signal: NodeJS.Signals) => void,
) => {
  setTimeout(() => {
    stop("SIGTERM");
  }, Duration.toMillis(limit)).unref();
};

// Runs a command that a stop signal ends early without ending this process, so that what follows can clean up. Gives
// the signal too.
const stoppable = <E, R>(
  start: (
    stopped: (stop: (signal: NodeJS.Signals) => void) => void,
  ) => Effect.Effect<Ran, E, R>,
) =>
  Effect.suspend(() => {
    let signal: NodeJS.Signals | undefined;
    let stop: (signal: NodeJS.Signals) => void = () => {};
    const received = (given: NodeJS.Signals) => {
      signal ??= given;
      stop("SIGTERM");
    };
    for (const name of STOPS) {
      process.on(name, received);
    }
    return start((given) => {
      stop = given;
      if (signal !== undefined) {
        given("SIGTERM");
      }
    }).pipe(
      Effect.map((ran) => ({ ...ran, signal })),
      Effect.ensuring(
        Effect.sync(() => {
          for (const name of STOPS) {
            process.removeListener(name, received);
          }
        }),
      ),
    );
  });

// Keeps a stop signal from ending this process while an effect runs. Ctrl+C reaches every process of the terminal's
// group, and the processes above this one pass theirs on too, so further signals arrive while it cleans up.
const sheltered = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.suspend(() => {
    const ignore = () => {};
    for (const name of STOPS) {
      process.on(name, ignore);
    }
    return Effect.ensuring(
      effect,
      Effect.sync(() => {
        for (const name of STOPS) {
          process.removeListener(name, ignore);
        }
      }),
    );
  });

// Runs the session's first command, which makes the attach, and returns agent-browser's error when it fails.
export const attachError = (
  name: string,
  flags: ReadonlyArray<string>,
  environment: Environment,
) =>
  Effect.gen(function* () {
    let late = false;
    const done = yield* stoppable((stopped) =>
      runCommand(
        ["agent-browser", "--session", name, ...flags, "--json", "tab", "list"],
        environment,
        true,
        (stop) => {
          stopped(stop);
          after(ATTACH_LIMIT, (signal) => {
            late = true;
            stop(signal);
          });
        },
        true,
      ),
    );
    if (done.signal !== undefined) {
      return `stopped by ${done.signal}`;
    }
    if (late) {
      return `not every prompt was allowed within ${Duration.format(ATTACH_LIMIT)}`;
    }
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

// The browser that attach --approve joins, with its process: the one that runs as PID, or else the first with remote
// debugging on.
const toApprove = (machine: Host, wanted: number | undefined) =>
  Effect.gen(function* () {
    const known = knownProfiles(
      machine.home,
      machine.environment,
      machine.platform,
    );
    const profile =
      wanted === undefined
        ? yield* firstServing(known)
        : known.find((candidate) => holder(candidate) === wanted);
    const pid = profile === undefined ? undefined : holder(profile);
    return profile === undefined || typeof pid !== "number"
      ? yield* exit(
          wanted === undefined
            ? `ab_session: no browser with remote debugging on found in ${known.map(({ folder }) => folder).join(", ")}`
            : `ab_session: process ${String(wanted)} is not the browser process of ${known.map(({ folder }) => folder).join(", ")}`,
        )
      : { profile, pid };
  }).pipe(Effect.provide(Processes.layer));

// Each command that this runs raises one prompt.
const approving = (pid: number) => [
  ...bunScript(path.join(HERE, `approve_attach${EXTENSION}`)),
  "--pid",
  String(pid),
  "--max",
  "1",
  "--",
];

export const approveCommand = (
  pid: number,
  folder: string,
  name: string,
  rest: ReadonlyArray<string>,
) => [
  ...approving(pid),
  ...bunScript(path.join(HERE, `ab_session${EXTENSION}`)),
  "attach",
  `${DIRECT}${folder}`,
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
    // macOS has no /proc, and its ps prints the environment after the command.
    const environment = fs.existsSync(proc)
      ? fs
          .readFileSync(path.join(proc, pid.value.toString(), "environ"))
          .toString("latin1")
          .split("\0")
      : Bun.spawnSync([
          "/bin/ps",
          "eww",
          "-o",
          "command=",
          "-p",
          pid.value.toString(),
        ])
          .stdout.toString()
          .split(/\s/);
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
  const runtime = environment["XDG_RUNTIME_DIR"];
  return runtime === undefined
    ? path.join(environment["HOME"] ?? os.homedir(), ".agent-browser")
    : path.join(runtime, "agent-browser");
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
    limit?: Duration.Duration,
  ) => Effect.Effect<number, Exit>;
  readonly waitUntilGone: (
    name: string,
    runtime: string,
  ) => Effect.Effect<boolean>;
  readonly stopDaemon: (
    name: string,
    runtime: string,
  ) => Effect.Effect<boolean, never, Stdio>;
  // Switches off remote debugging in the browser over NAME's connection, if NAME's attach was approved, and ends NAME.
  readonly finish: (
    name: string,
    flags: ReadonlyArray<string>,
    browser: Profile,
    approved: boolean,
    end: Effect.Effect<void, never, Stdio>,
  ) => Effect.Effect<Outcome, never, Stdio>;
}

// The folders where agent-browser keeps a NAME.pid file for each session's daemon.
const pidFolders = (machine: Host) => [
  socketDir(machine.environment),
  path.join(machine.home, ".agent-browser"),
];

const pidIn = (file: string) =>
  Result.getOrElse(
    Result.try(() => Number(fs.readFileSync(file, "utf8").trim())),
    () => undefined,
  );

// Whether a connection is the session's own. Without a pid file, or for a client the system hides, it is another's.
export const ownedBy =
  (daemon: number | undefined) =>
  ({ pid }: Connection) =>
    pid !== undefined && pid === daemon;

// A connection as the report names it, with the session when it belongs to agent-browser.
export const describeClient = (
  { name, pid }: Connection,
  folders: ReadonlyArray<string>,
) => {
  if (pid === undefined) {
    return name;
  }
  for (const folder of folders) {
    const files = Result.getOrElse(
      Result.try(() => fs.readdirSync(folder)),
      () => [],
    );
    const file = files.find(
      (entry) =>
        entry.endsWith(".pid") && pidIn(path.join(folder, entry)) === pid,
    );
    if (file !== undefined) {
      return `agent-browser session ${file.slice(0, -".pid".length)} (process ${String(pid)})`;
    }
  }
  return `${name} (process ${String(pid)})`;
};

// Asks agent-browser something about NAME and gives the answer's data.
const asking = (
  name: string,
  flags: ReadonlyArray<string>,
  environment: Environment,
) =>
  Effect.fnUntraced(function* (...command: ReadonlyArray<string>) {
    const processes = yield* Processes;
    const program = which("agent-browser", environment);
    if (program === null) {
      return yield* new DebuggingError({
        message: "agent-browser is not on PATH",
      });
    }
    const done = yield* failStart(
      processes.run(
        {
          cmd: [program, "--session", name, ...flags, "--json", ...command],
          env: environment,
          stdin: "",
        },
        SWITCH_LIMIT,
      ),
    ).pipe(
      Effect.mapError(
        (error) =>
          new DebuggingError({
            message: `agent-browser did not start: ${error.message}`,
          }),
      ),
    );
    const output = Option.match(done, {
      onNone: () => "",
      onSome: ({ stdout }) => new TextDecoder().decode(stdout),
    });
    const reply = Result.getOrElse(
      Result.try(() => loads(output)),
      () => null,
    );
    if (!truthy(get(reply, "success"))) {
      const error = get(reply, "error");
      return yield* new DebuggingError({
        message: `agent-browser ${command[0] ?? ""}: ${truthy(error) ? str(error) : "no answer"}`,
      });
    }
    return get(reply, "data");
  });

// Opens the inspect page in a tab of NAME's and runs PRESS there, which closes the tab once the page has loaded.
const pressThrough = Effect.fnUntraced(function* (
  ask: ReturnType<typeof asking>,
) {
  const tab = str(get(yield* ask("tab", "new", INSPECT_PAGE), "tabId"));
  for (let left = 20; ; left -= 1) {
    const answer = str(get(yield* ask("eval", PRESS), "result"));
    if (answer !== "loading") {
      return answer;
    }
    if (left === 0) {
      yield* ask("tab", "close", tab);
      return answer;
    }
    yield* Effect.sleep(Duration.millis(200));
  }
});

// The folder of the known browser that NAME is attached to, by the address agent-browser gives for it, or null.
const attachedTo = (
  machine: Host,
  name: string,
  flags: ReadonlyArray<string>,
) =>
  Effect.gen(function* () {
    const { home, environment, platform } = machine;
    const ask = asking(name, flags, environment);
    const url = str(get(yield* ask("get", "cdp-url"), "cdpUrl"));
    for (const { folder } of knownProfiles(home, environment, platform)) {
      const at = yield* address(folder);
      if (at !== undefined && endpoint(at) === url) {
        return folder;
      }
    }
    return null;
  }).pipe(
    Effect.orElseSucceed(() => null),
    Effect.provide(Processes.layer),
  );

export const closing = (machine: Host): Closing => {
  const { environment, proc } = machine;
  return {
    finish: (name, flags, browser, approved, end) => {
      const folders = pidFolders(machine);
      const daemon = folders
        .map((folder) => pidIn(path.join(folder, `${name}.pid`)))
        .find((pid) => pid !== undefined);
      return finish<Processes | Stdio>({
        profile: browser,
        own: ownedBy(daemon),
        press: approved
          ? pressThrough(asking(name, flags, environment))
          : undefined,
        describe: (client) => describeClient(client, folders),
        end,
      }).pipe(Effect.provide(Processes.layer));
    },
    agentBrowserClose: (name, flags, limit) =>
      Effect.map(
        runCommand(
          ["agent-browser", "--session", name, ...flags, "close"],
          environment,
          false,
          limit === undefined
            ? undefined
            : (stop) => {
                after(limit, stop);
              },
          limit !== undefined,
        ),
        (done) => done.status,
      ),
    waitUntilGone: (name, runtime) =>
      waitUntilGone(name, runtime, Duration.seconds(2), proc),
    stopDaemon: (name, runtime) => stopDaemon(name, runtime, proc),
  };
};

const endSession = (
  name: string,
  flags: ReadonlyArray<string>,
  file: string,
  environment: Environment,
  using: Closing,
  limit: Duration.Duration | undefined,
) =>
  Effect.gen(function* () {
    const status = yield* using.agentBrowserClose(name, flags, limit);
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

// The user's browser that a session is attached to, or null when that is not known.
type Attached = Profile | null;

// Ends the session. One attached to the user's browser first switches remote debugging off over its connection, if
// that was approved, which is the last chance to do that without another prompt.
export const close = (
  name: string,
  flags: ReadonlyArray<string>,
  file: string,
  environment: Environment,
  using: Closing,
  browser: Attached | undefined,
  approved = true,
) =>
  Effect.gen(function* () {
    const limit = approved ? CLOSE_LIMIT : UNAPPROVED_CLOSE_LIMIT;
    const end = endSession(
      name,
      flags,
      file,
      environment,
      using,
      browser === undefined ? undefined : limit,
    );
    if (browser === undefined) {
      return yield* end;
    }
    const stdio = yield* Stdio;
    if (browser === null) {
      const status = yield* end;
      const outcome: Outcome = {
        state: "unknown",
        reason:
          "the session did not record which browser it was attached to. Tell the user to look at chrome://inspect/#remote-debugging there",
      };
      yield* stdio.err(`ab_session: ${sentence(outcome)}\n`);
      return status === 0 ? STILL_ON : status;
    }
    let ended: Result.Result<number, Exit> = Result.succeed(1);
    const outcome = yield* using.finish(
      name,
      flags,
      browser,
      approved,
      Effect.map(Effect.result(end), (result) => {
        ended = result;
      }),
    );
    const status = yield* Effect.suspend(() => Effect.fromResult(ended));
    yield* stdio.err(`ab_session: ${sentence(outcome, browser.folder)}\n`);
    if (outcome.state === "on") {
      yield* stdio.err(
        `ab_session: switch it off with \`remote_debugging.mjs --profile '${browser.folder}' off\`, which raises a prompt while the browser runs. If the user pressed Cancel, tell them that it is on instead\n`,
      );
    }
    return status === 0 &&
      (outcome.state === "on" || outcome.state === "unknown")
      ? STILL_ON
      : status;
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
      let wanted: number | undefined;
      if (cut !== -1) {
        const parsed = parseInt(nameArgument.slice(cut + 1));
        if (parsed === undefined) {
          return yield* exit(
            `ab_session: invalid literal for int() with base 10: ${repr(nameArgument.slice(cut + 1))}`,
          );
        }
        wanted = Number(parsed.value);
      }
      const file = yield* Effect.fromResult(stateFile(machine.home, session));
      const { profile, pid } = yield* toApprove(machine, wanted);
      const { status, signal } = yield* stoppable((stopped) =>
        runCommand(
          approveCommand(pid, profile.folder, session, after),
          environment,
          false,
          stopped,
        ),
      );
      if (status === REFUSED && !fs.existsSync(file)) {
        return REFUSED;
      }
      // A failed attach has closed its session. 4 says that no prompt can be pressed, so there is only the setting to
      // read, and any other failure is switched off over a new connection.
      if (status === 4 && !fs.existsSync(file)) {
        const outcome = yield* finish({
          profile,
          own: () => false,
          end: Effect.void,
        }).pipe(Effect.provide(Processes.layer));
        yield* stdio.err(`ab_session: ${sentence(outcome, profile.folder)}\n`);
      } else if (status !== 0 && !fs.existsSync(file)) {
        yield* runCommand(
          [
            ...approving(pid),
            ...bunScript(path.join(HERE, `remote_debugging${EXTENSION}`)),
            "--profile",
            profile.folder,
            "off",
          ],
          environment,
          false,
        );
      }
      return signal === undefined ? status : 128 + signalNumber(signal);
    }
    const direct =
      attach && nameArgument.startsWith(DIRECT)
        ? nameArgument.slice(DIRECT.length)
        : undefined;
    const [name = "", ...words] =
      direct === undefined ? [nameArgument, ...given] : given;
    const file = yield* Effect.fromResult(stateFile(machine.home, name));
    let connect = [AUTO];
    if (direct !== undefined) {
      const at = yield* Effect.mapError(address(direct), ({ message }) =>
        exit(`ab_session: ${message}`),
      );
      if (at === undefined) {
        return yield* exit(
          `ab_session: no remote debugging address in ${direct}`,
        );
      }
      connect = ["--cdp", endpoint(at)];
    }
    const verb = attach ? "start" : op;
    const rest = attach ? [...connect, "--pin-tab", "--", ...words] : words;
    if (verb === "start") {
      const cut = rest.indexOf("--");
      if (cut === -1) {
        return yield* exit("ab_session: start needs FLAG... -- [COMMAND...]");
      }
      const given = rest.slice(0, cut);
      const command = rest.slice(cut + 1);
      const flags = attach ? given : withAccessibility(given, machine.platform);
      const record = new Map<string, PyValue>([
        ["flags", [...flags]],
        ["display", display(environment)],
      ]);
      const save = (browser?: string | null) => {
        fs.mkdirSync(stateDir(machine.home), { recursive: true });
        fs.writeFileSync(
          file,
          dumps(
            browser === undefined
              ? record
              : new Map([...record, ["browser", browser]]),
          ),
        );
      };
      if (fs.existsSync(file)) {
        const saved = yield* Effect.fromResult(readSaved(file));
        const kept = isDict(saved)
          ? new Map([...saved].filter(([key]) => key !== "browser"))
          : saved;
        if (!same(kept, record)) {
          return yield* exit(
            `ab_session: ${name} already runs with ${repr(saved)}; close it first`,
          );
        }
      } else if (!attach) {
        save();
      }
      if (attach) {
        const failed = yield* sheltered(
          Effect.gen(function* () {
            save(direct ?? null);
            const { home, platform } = machine;
            const likely =
              direct === undefined
                ? ((yield* firstServing(
                    knownProfiles(home, environment, platform),
                  )) ?? defaultProfile(home, environment, platform))
                : profileAt(direct, platform);
            const error = yield* attachError(name, flags, environment);
            if (error === undefined) {
              if (direct === undefined) {
                save(yield* attachedTo(machine, name, flags));
              }
              return undefined;
            }
            yield* stdio.err(`ab_session: ${name} is not attached: ${error}\n`);
            yield* close(name, flags, file, environment, using, likely, false);
            return /\b403\b/.test(error) ? REFUSED : 3; // what Chrome answers when the user presses Cancel
          }),
        ).pipe(Effect.provide(Processes.layer));
        if (failed !== undefined) {
          return failed;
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
    const browser = isDict(saved) ? saved.get("browser") : undefined;
    return yield* close(
      name,
      flags,
      file,
      environment,
      using,
      typeof browser === "string"
        ? profileAt(browser, machine.platform)
        : browser === null || flags.includes(AUTO)
          ? null
          : undefined,
    );
  });

export const main = (
  args: ReadonlyArray<string>,
  machine: Host,
  using?: Closing,
) =>
  Effect.gen(function* () {
    const stdio = yield* Stdio;
    const outcome = yield* Effect.result(
      program(args, machine, using ?? closing(machine)),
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
