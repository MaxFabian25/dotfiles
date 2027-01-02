// Switches off "Allow remote debugging for this browser instance", the setting at chrome://inspect/#remote-debugging
// that lets programs ask for full control of the user's own Chrome, and reads it back. In a closed Chrome it also
// switches it on.
//
// Measured on Chrome 159 (macOS, Windows, and Linux under WSL): Chrome keeps the setting in its profile folder's
// "Local State" file, as devtools.remote_debugging.user-enabled. A running Chrome reads that file only as it starts,
// and writes it up to 10 seconds after a change, so an edit counts only while Chrome is closed. Switching off in a
// running Chrome closes its port at once and cuts every open connection, other tasks' included, so this looks for
// other connections first. DevTools does not list them, so the operating system's socket table has to.
import * as fs from "node:fs";
import * as net from "node:net";
import * as path from "node:path";
import { Clock, Duration, Effect, Option, Result, Schema } from "effect";
import { CdpError, ProcessLock } from "@dotfiles/platform";
import type { CdpSession } from "@dotfiles/platform";
import { failStart, Processes } from "../../lib/processes.ts";

export const INSPECT_PAGE = "chrome://inspect/#remote-debugging";

const LOCK = "agents-remote-debugging.lock"; // in the profile folder, so that every script finds the same one
const TURN_LIMIT = Duration.seconds(60);
const ENDED_LIMIT = Duration.seconds(5);

const RUN_LIMIT = Duration.seconds(30); // PowerShell took 3 s from WSL
const PROBE_LIMIT = Duration.seconds(2);
const READ_BACK_LIMIT = Duration.seconds(20); // Chrome writes Local State within 10 s
const POWERSHELL =
  "/mnt/c/Windows/System32/WindowsPowerShell/v1.0/powershell.exe";

// Runs in the inspect page. The box shows unticked until the browser has told the page its state, so an unticked box
// counts only once it has stayed so for 3 seconds. The tab closes itself, because the click cuts the connection that
// could have closed it.
export const PRESS = `(async () => {
  if (!location.href.startsWith("chrome://inspect")) return "loading";
  const box = () => document.querySelector("#remote-debugging-enabled");
  for (let left = 30; left > 0 && !box()?.checked; left -= 1) await new Promise((done) => setTimeout(done, 100));
  const found = box();
  setTimeout(() => window.close(), 300);
  if (!found) return "missing";
  if (!found.checked) return "off";
  if (found.disabled) return "locked";
  found.click();
  return "pressed";
})()`;

// Whose Chrome it is: this system's own, or Windows' as WSL sees it.
export type Where = "darwin" | "linux" | "windows";

export interface Profile {
  readonly folder: string; // the folder that holds Local State
  readonly where: Where;
}

export type Outcome =
  | { readonly state: "off"; readonly note: string }
  // Left on, because these programs still hold a connection.
  | { readonly state: "in-use"; readonly by: ReadonlyArray<string> }
  | {
      readonly state: "on";
      readonly reason: string;
      // Whether an approved connection is all that was missing.
      readonly unconnected: boolean;
    }
  // Nothing was read, because the browser is not known or its folder holds no settings.
  | { readonly state: "unknown"; readonly reason: string };

export class DebuggingError extends Schema.TaggedError<
  DebuggingError,
  { readonly brand: unique symbol }
>()("DebuggingError", { message: Schema.String }) {}

const failed = (message: string) => new DebuggingError({ message });

// One client's end of a connection to Chrome's port.
export interface Connection {
  readonly clientPort: number;
  readonly pid: number | undefined;
  readonly name: string;
}

interface End {
  readonly host: string;
  readonly port: number;
}

interface Socket {
  readonly listening: boolean;
  readonly local: End;
  readonly remote: End;
  readonly pid: number | undefined;
  readonly name: string;
}

// The browsers that agent-browser's --auto-connect looks for, Google Chrome first.
export const knownProfiles = (
  home: string,
  environment: Readonly<Record<string, string | undefined>>,
  platform: NodeJS.Platform,
): readonly [Profile, ...Array<Profile>] => {
  const at = (folder: string): Profile =>
    platform === "darwin"
      ? {
          folder: path.join(home, "Library/Application Support", folder),
          where: "darwin",
        }
      : {
          folder: path.join(
            environment["XDG_CONFIG_HOME"] ?? path.join(home, ".config"),
            folder,
          ),
          where: "linux",
        };
  return platform === "darwin"
    ? [
        at("Google/Chrome"),
        at("Google/Chrome Canary"),
        at("Chromium"),
        at("BraveSoftware/Brave-Browser"),
      ]
    : [
        at("google-chrome"),
        at("google-chrome-unstable"),
        at("chromium"),
        at("BraveSoftware/Brave-Browser"),
      ];
};

export const defaultProfile = (
  home: string,
  environment: Readonly<Record<string, string | undefined>>,
  platform: NodeJS.Platform,
): Profile => knownProfiles(home, environment, platform)[0];

// The profile of a folder given by path. WSL reaches Windows' drives under /mnt.
export const profileAt = (
  folder: string,
  platform: NodeJS.Platform = process.platform,
): Profile => ({
  folder,
  where:
    platform === "darwin"
      ? "darwin"
      : /^\/mnt\/[a-z]\//.test(folder)
        ? "windows"
        : "linux",
});

// oxlint-disable-next-line anti-slop/require-excess-property-error -- Local State holds Chrome's other settings too
const decodeLocalState = Schema.decodeUnknownResult(
  Schema.fromJsonString(
    Schema.Struct({
      devtools: Schema.optionalKey(
        Schema.Struct({
          remote_debugging: Schema.optionalKey(
            Schema.Struct({
              "user-enabled": Schema.optionalKey(Schema.Boolean),
            }),
          ),
        }),
      ),
    }),
  ),
  { onExcessProperty: "ignore" },
);

const isMissing = (error: unknown) =>
  error instanceof Error && "code" in error && error.code === "ENOENT";

const reading = <A>(what: string, read: () => A, missing: A) =>
  Effect.try({
    try: () => {
      try {
        return read();
      } catch (error) {
        if (isMissing(error)) {
          return missing;
        }
        throw error;
      }
    },
    catch: (error) =>
      failed(
        `could not read ${what}: ${error instanceof Error ? error.message : String(error)}`,
      ),
  });

const localState = (folder: string) => path.join(folder, "Local State");

// Whether Chrome's saved settings switch remote debugging on. A file without the setting means it was never switched
// on, and no file that nothing is known.
export const stored = Effect.fnUntraced(function* (folder: string) {
  const text = yield* reading(
    "Chrome's Local State",
    () => fs.readFileSync(localState(folder), "utf8"),
    undefined,
  );
  if (text === undefined) {
    return undefined;
  }
  const state = decodeLocalState(text);
  if (Result.isFailure(state)) {
    return yield* failed("Chrome's Local State is not the JSON it should be");
  }
  return state.success.devtools?.remote_debugging?.["user-enabled"] ?? false;
});

// Chrome's browser process on this folder: its ID, or true where only its lock shows, or none.
export const holder = (profile: Profile) => {
  if (profile.where === "windows") {
    return fs.existsSync(path.join(profile.folder, "lockfile")) || undefined;
  }
  return Option.getOrUndefined(
    Result.getSuccess(
      Result.try(() => {
        const target = fs.readlinkSync(
          path.join(profile.folder, "SingletonLock"),
        );
        const pid = Number(target.slice(target.lastIndexOf("-") + 1));
        process.kill(pid, 0);
        return pid;
      }),
    ),
  );
};

// The port and path Chrome wrote as it last switched the setting on. The file stays behind after a switch-off.
export const address = Effect.fnUntraced(function* (folder: string) {
  const text = yield* reading(
    "Chrome's DevToolsActivePort",
    () => fs.readFileSync(path.join(folder, "DevToolsActivePort"), "utf8"),
    "",
  );
  const [port = "", route = ""] = text.trim().split(/\r?\n/);
  return /^\d+$/.test(port) ? { port: Number(port), route } : undefined;
});

const LOOPBACK = "127.0.0.1";

// Where a DevTools client connects to that browser.
export const endpoint = ({
  port,
  route,
}: {
  readonly port: number;
  readonly route: string;
}) => `ws://${LOOPBACK}:${String(port)}${route}`;

// Whether a new connection gets in. One that is neither taken nor refused in time counts as taken.
const accepts = (port: number) =>
  Effect.callback<boolean>((resume) => {
    const socket = net.createConnection({ host: LOOPBACK, port });
    socket.once("connect", () => {
      resume(Effect.succeed(true));
      socket.destroy();
    });
    socket.once("error", () => {
      resume(Effect.succeed(false));
    });
    return Effect.sync(() => {
      socket.destroy();
    });
  }).pipe(
    Effect.timeoutOption(PROBE_LIMIT),
    Effect.map(Option.getOrElse(() => true)),
  );

const run = Effect.fnUntraced(function* (
  cmd: ReadonlyArray<string>,
  statuses: ReadonlyArray<number>,
  cwd?: string,
) {
  const processes = yield* Processes;
  const program = cmd[0] ?? "";
  const done = yield* failStart(
    processes.run({ cmd, cwd, stdin: "" }, RUN_LIMIT),
  ).pipe(
    Effect.mapError((error) =>
      failed(`${program} did not start: ${error.message}`),
    ),
  );
  if (Option.isNone(done)) {
    return yield* failed(
      `${program} did not end within ${Duration.format(RUN_LIMIT)}`,
    );
  }
  const text = new TextDecoder();
  const { status, stdout, stderr } = done.value;
  const said = text.decode(stderr).trim();
  if (!statuses.includes(status) || (status !== 0 && said !== "")) {
    return yield* failed(`${program} ended with ${String(status)}: ${said}`);
  }
  return text.decode(stdout);
});

// An end as each tool prints it, such as 127.0.0.1:9222, *:9222 or [::ffff:127.0.0.1]:9222.
const endOf = (text: string): End => {
  const colon = text.lastIndexOf(":");
  return {
    host: text
      .slice(0, Math.max(colon, 0))
      .replace(/%[^\]]*/, "")
      .replace(/^\[|\]$/g, "")
      .replace(/^::ffff:/i, ""),
    port: Number(text.slice(colon + 1)),
  };
};

// lsof -F prints one field a line: p and c for a process, then n and TST= for each of its sockets.
export const parseLsof = (text: string): ReadonlyArray<Socket> => {
  const sockets: Array<Socket> = [];
  let pid: number | undefined;
  let name = "";
  let ends = "";
  for (const line of text.split("\n")) {
    const value = line.slice(1);
    if (line.startsWith("p")) {
      pid = Number(value);
    } else if (line.startsWith("c")) {
      name = value;
    } else if (line.startsWith("n")) {
      ends = value;
    } else if (line === "TST=LISTEN" || line === "TST=ESTABLISHED") {
      const [local = "", remote = ""] = ends.split("->");
      sockets.push({
        listening: line === "TST=LISTEN",
        local: endOf(local),
        remote: endOf(remote),
        pid,
        name,
      });
    }
  }
  return sockets;
};

export const parseSs = (text: string): ReadonlyArray<Socket> =>
  text.split("\n").flatMap((line) => {
    const [state, , , local, remote, ...rest] = line.trim().split(/\s+/);
    if (
      (state !== "LISTEN" && state !== "ESTAB") ||
      local === undefined ||
      remote === undefined
    ) {
      return [];
    }
    const owner = /\(\("((?:[^"\\]|\\.)*)",pid=(\d+)/.exec(rest.join(" "));
    return [
      {
        listening: state === "LISTEN",
        local: endOf(local),
        remote: endOf(remote),
        pid: owner === null ? undefined : Number(owner[2]),
        name: owner?.[1] ?? "",
      },
    ];
  });

export const parsePowerShell = (text: string): ReadonlyArray<Socket> =>
  text.split(/\r?\n/).flatMap((line) => {
    const [state, local = "", remote = "", pid, ...name] = line
      .trim()
      .split(" ");
    return state === "Listen" || state === "Established"
      ? [
          {
            listening: state === "Listen",
            local: endOf(local),
            remote: endOf(remote),
            pid: Number(pid),
            name: name.join(" "),
          },
        ]
      : [];
  });

const sockets = Effect.fnUntraced(function* (where: Where, port: number) {
  const at = String(port);
  if (where === "darwin") {
    // lsof exits 1 when it finds nothing.
    return parseLsof(
      yield* run(["/usr/sbin/lsof", "-nP", `-iTCP:${at}`, "-FpcnT"], [0, 1]),
    );
  }
  const local = parseSs(
    yield* run(["ss", "-tanpH", `( sport = :${at} or dport = :${at} )`], [0]),
  );
  if (where === "linux") {
    return local;
  }
  const windows = parsePowerShell(
    yield* run(
      [
        POWERSHELL,
        "-NoProfile",
        "-NonInteractive",
        "-Command",
        `foreach ($side in 'LocalPort', 'RemotePort') { $of = @{ $side = ${at} }; Get-NetTCPConnection @of -ErrorAction SilentlyContinue | ForEach-Object { "$($_.State) $($_.LocalAddress):$($_.LocalPort) $($_.RemoteAddress):$($_.RemotePort) $($_.OwningProcess) $((Get-Process -Id $_.OwningProcess -ErrorAction SilentlyContinue).ProcessName)" } }; exit 0`,
      ],
      [0],
      "/mnt/c",
    ),
  );
  // Windows shows a WSL program's connection only from Chrome's end, and WSL knows whose it is.
  return [...windows, ...local.filter((socket) => !socket.listening)];
});

const EVERY_ADDRESS: ReadonlySet<string> = new Set(["*", "0.0.0.0", "::"]);

// Every client of the port that Chrome listens on, from Chrome's end of each connection, named by the client's end where
// that shows. The tools list each socket with that port number, also one at another address, such as a connection to
// another computer.
export const clients = (
  all: ReadonlyArray<Socket>,
  { host, port }: End,
): ReadonlyArray<Connection> => {
  const chromes = (end: End) =>
    end.port === port && (EVERY_ADDRESS.has(host) || end.host === host);
  const found = new Map<number, Connection>();
  for (const { listening, local, remote } of all) {
    if (!listening && chromes(local)) {
      found.set(remote.port, {
        clientPort: remote.port,
        pid: undefined,
        name: "an unknown program",
      });
    }
  }
  for (const { listening, local, remote, pid, name } of all) {
    if (!listening && chromes(remote) && pid !== undefined) {
      found.set(local.port, { clientPort: local.port, pid, name });
    }
  }
  return [...found.values()];
};

export const look = Effect.fnUntraced(function* (profile: Profile) {
  const on = yield* stored(profile.folder);
  const chrome = holder(profile);
  const at = chrome === undefined ? undefined : yield* address(profile.folder);
  // From the socket table rather than a probe, whose own connection would show among the clients.
  const all = at === undefined ? [] : yield* sockets(profile.where, at.port);
  // Another browser can hold the port that this one's old DevToolsActivePort file names.
  const listeners = all.filter(
    ({ listening, pid }) =>
      listening &&
      (typeof chrome !== "number" || pid === undefined || pid === chrome),
  );
  // Chrome's process is not known on Windows, where another program can hold the same port number at ::1.
  const listener =
    listeners.find(({ local }) => local.host === LOOPBACK) ?? listeners[0];
  return {
    stored: on,
    running: chrome !== undefined,
    serving: listener !== undefined,
    at,
    connections: listener === undefined ? [] : clients(all, listener.local),
  };
});

// The first of these browsers that takes DevTools connections.
export const firstServing = Effect.fnUntraced(function* (
  profiles: ReadonlyArray<Profile>,
) {
  for (const profile of profiles) {
    const seen = yield* Effect.result(look(profile));
    if (Result.isSuccess(seen) && seen.success.serving) {
      return profile;
    }
  }
  return undefined;
});

const SAVED =
  /("remote_debugging"\s*:\s*\{[^{}]*"user-enabled"\s*:\s*)(?:true|false)/g;

// Changes the saved setting of a Chrome that is closed, and nothing else in the file.
const editClosed = Effect.fnUntraced(function* (profile: Profile, to: boolean) {
  const file = localState(profile.folder);
  const edited = yield* Effect.try({
    try: () => {
      const text = fs.readFileSync(file, "utf8");
      if ([...text.matchAll(SAVED)].length !== 1) {
        return false;
      }
      const next = `${file}.${String(process.pid)}.tmp`;
      fs.writeFileSync(next, text.replace(SAVED, `$1${String(to)}`), {
        mode: fs.statSync(file).mode & 0o777,
      });
      if (holder(profile) !== undefined) {
        fs.unlinkSync(next);
        return false;
      }
      fs.renameSync(next, file);
      return true;
    },
    catch: (error) =>
      failed(
        `could not write Chrome's Local State: ${error instanceof Error ? error.message : String(error)}`,
      ),
  });
  if (
    !edited ||
    holder(profile) !== undefined ||
    (yield* stored(profile.folder)) !== to
  ) {
    return yield* failed(
      "Chrome's saved setting could not be changed while it was closed, or Chrome started meanwhile; run this again",
    );
  }
});

// Switches the setting on for the next start of a Chrome that is closed, and says what it found. A running Chrome takes
// the setting only from the box on its own page, and no connection can press that box before it is ticked.
export const switchOn = Effect.fnUntraced(function* (profile: Profile) {
  const seen = yield* look(profile);
  if (seen.serving) {
    return "Chrome is running and takes connections already";
  }
  if (seen.running) {
    return yield* failed(
      `Chrome is running and reads its saved setting only as it starts; tick the box at ${INSPECT_PAGE} as the browser skill says`,
    );
  }
  if (seen.stored === undefined) {
    return yield* failed("no Local State was found, so nothing was changed");
  }
  if (!seen.stored) {
    yield* editClosed(profile, true);
  }
  return "it is saved for the closed Chrome, which takes it over as it starts";
});

const off = (note: string): Outcome => ({ state: "off", note });
const on = (reason: string, unconnected = false): Outcome => ({
  state: "on",
  reason,
  unconnected,
});

const describe = ({ name, pid }: Connection) =>
  Effect.succeed(pid === undefined ? name : `${name} (process ${String(pid)})`);

export interface SwitchOff<R = never> {
  readonly profile: Profile;
  // Which connections belong to the caller.
  readonly own: (connection: Connection) => boolean;
  // Runs PRESS on the inspect page over the caller's approved connection and gives its answer. Its connection ends as
  // the setting goes off, so only the read-back says whether it worked.
  readonly press?: Effect.Effect<string, DebuggingError, R> | undefined;
  readonly describe?:
    ((connection: Connection) => Effect.Effect<string, never, R>) | undefined;
}

// Switches the setting off unless another connection is open, and reads it back. It never ends in a failure: what went
// wrong is the reason the setting is still on.
export const switchOff = <R = never>(using: SwitchOff<R>) =>
  Effect.gen(function* () {
    const { profile } = using;
    const seen = yield* look(profile);
    if (seen.stored === undefined && !seen.serving) {
      return {
        state: "unknown",
        reason: "no Local State was found, so nothing was read",
      } satisfies Outcome;
    }
    if (!seen.stored && !seen.serving) {
      return off("it was off already");
    }
    if (!seen.running) {
      yield* editClosed(profile, false);
      return off("changed in the settings of the closed Chrome");
    }
    if (!seen.serving) {
      return on(
        "Chrome is running and has it saved as on, but answers on no port",
      );
    }
    const others = seen.connections.filter((client) => !using.own(client));
    if (others.length > 0) {
      return {
        state: "in-use",
        by: yield* Effect.forEach(others, using.describe ?? describe, {
          concurrency: 1,
        }),
      } satisfies Outcome;
    }
    if (using.press === undefined || seen.connections.length === 0) {
      return on("no approved connection is open to switch it off with", true);
    }
    const answer = yield* Effect.result(using.press);
    if (Result.isSuccess(answer) && answer.success === "off") {
      return (yield* stored(profile.folder))
        ? on("Chrome's page shows it off and its settings show it on")
        : off(
            "the port stays open, because Chrome was started with a debugging flag",
          );
    }
    // Any answer but "pressed" means that the page changed nothing, so there is nothing to wait for.
    const unpressed = Result.isSuccess(answer) && answer.success !== "pressed";
    const deadline =
      (yield* Clock.currentTimeMillis) +
      (unpressed ? 0 : Duration.toMillis(READ_BACK_LIMIT));
    for (;;) {
      const now = (yield* stored(profile.folder)) !== false;
      // A closed port on Windows never answers WSL, so there only Windows' own socket table tells.
      const open =
        profile.where === "windows"
          ? (yield* look(profile)).serving
          : seen.at !== undefined && (yield* accepts(seen.at.port));
      if (!now && !open) {
        return off("read back as off, and the port refuses connections");
      }
      if ((yield* Clock.currentTimeMillis) >= deadline) {
        const said = Result.isSuccess(answer)
          ? `Chrome's page answered "${answer.success}"`
          : answer.failure.message;
        return on(
          `its settings show it ${now ? "on" : "off"} and the port ${open ? "accepts" : "refuses"} connections (${said})`,
        );
      }
      yield* Effect.sleep(Duration.millis(250));
    }
  }).pipe(
    Effect.catchTag("DebuggingError", (error) =>
      Effect.succeed(on(error.message)),
    ),
  );

// Runs body while no other script changes this Chrome's setting. The system frees the lock when its holder ends,
// however that happens.
export const inTurn = <A, R>(
  profile: Profile,
  body: Effect.Effect<A, DebuggingError, R>,
) =>
  Effect.gen(function* () {
    if (!fs.existsSync(profile.folder)) {
      return yield* body; // no browser has ever run there, and taking the lock would make the folder
    }
    const lock = yield* ProcessLock;
    const deadline =
      (yield* Clock.currentTimeMillis) + Duration.toMillis(TURN_LIMIT);
    for (;;) {
      const done = yield* lock
        .withLock(path.join(profile.folder, LOCK), Effect.result(body))
        .pipe(
          Effect.asSome,
          Effect.catchTags({
            LockHeldError: () => Effect.succeedNone,
            LockIoError: (error) =>
              Effect.fail(failed(`could not take the lock: ${error.message}`)),
          }),
        );
      if (Option.isSome(done)) {
        return yield* Effect.fromResult(done.value);
      }
      if ((yield* Clock.currentTimeMillis) > deadline) {
        return yield* failed(
          `another script has been switching it off in this Chrome for ${Duration.format(TURN_LIMIT)} and is not done, so this one did not wait longer`,
        );
      }
      yield* Effect.sleep(Duration.millis(100));
    }
  }).pipe(Effect.provide(ProcessLock.layer));

export interface Leaving<R = never> extends SwitchOff<R> {
  // Ends the caller's own connection.
  readonly end: Effect.Effect<void, never, R>;
}

// Waits until the system lists none of the caller's connections, because the next script would take one for another
// task's.
export const ended = <R>({ profile, own }: SwitchOff<R>) =>
  Effect.gen(function* () {
    const deadline =
      (yield* Clock.currentTimeMillis) + Duration.toMillis(ENDED_LIMIT);
    while (
      (yield* look(profile)).connections.some(own) &&
      (yield* Clock.currentTimeMillis) < deadline
    ) {
      yield* Effect.sleep(Duration.millis(100));
    }
  }).pipe(Effect.ignore);

// Switches off and ends the caller's connection, for a caller whose turn it is. An approved connection ends last,
// because the setting goes off over it. One that nobody approved ends first, so that it doesn't count as another
// task's.
export const leave = <R = never>(using: Leaving<R>) =>
  Effect.gen(function* () {
    if (using.press === undefined) {
      yield* using.end;
      yield* ended(using);
      return yield* switchOff(using);
    }
    const outcome = yield* switchOff(using);
    yield* using.end;
    if (outcome.state !== "off") {
      yield* ended(using);
    }
    return outcome;
  });

// What a script does with its connection when it is done. The connection ends also when the turn never comes.
export const finish = <R = never>(using: Leaving<R>) =>
  Effect.suspend(() => {
    let left = false;
    const end = Effect.suspend(() => {
      left = true;
      return using.end;
    });
    return inTurn(using.profile, leave({ ...using, end })).pipe(
      Effect.catchTag("DebuggingError", (error) =>
        Effect.succeed(on(error.message)),
      ),
      Effect.tap(() => (left ? Effect.void : using.end)),
    );
  });

export type Call = (
  method: string,
  params: Readonly<Record<string, unknown>>,
  sessionId?: string,
) => Effect.Effect<unknown, DebuggingError>;

const Fields = Schema.Record(Schema.String, Schema.Unknown);
const answerOf = <A>(schema: Schema.Decoder<A>) => {
  const decode = Schema.decodeUnknownEffect(schema, {
    onExcessProperty: "error",
  });
  return (answer: unknown) =>
    Effect.mapError(decode(answer), () =>
      failed("Chrome sent an answer of another shape"),
    );
};
const target = answerOf(
  Schema.StructWithRest(Schema.Struct({ targetId: Schema.String }), [Fields]),
);
const attached = answerOf(
  Schema.StructWithRest(Schema.Struct({ sessionId: Schema.String }), [Fields]),
);
const evaluated = answerOf(
  Schema.StructWithRest(
    Schema.Struct({
      result: Schema.StructWithRest(Schema.Struct({ value: Schema.String }), [
        Fields,
      ]),
    }),
    [Fields],
  ),
);

// PRESS over a DevTools connection, in a background tab.
export const pressOver = Effect.fnUntraced(function* (call: Call) {
  const { targetId } = yield* Effect.flatMap(
    call("Target.createTarget", { url: INSPECT_PAGE, background: true }),
    target,
  );
  const { sessionId } = yield* Effect.flatMap(
    call("Target.attachToTarget", { targetId, flatten: true }),
    attached,
  );
  // PRESS closes the tab itself once the page has loaded.
  let loaded = false;
  return yield* Effect.gen(function* () {
    for (let left = 50; ; left -= 1) {
      const { result } = yield* Effect.flatMap(
        call(
          "Runtime.evaluate",
          { expression: PRESS, awaitPromise: true, returnByValue: true },
          sessionId,
        ),
        evaluated,
      );
      loaded = result.value !== "loading";
      if (loaded || left === 0) {
        return result.value;
      }
      yield* Effect.sleep(Duration.millis(100));
    }
  }).pipe(
    Effect.ensuring(
      Effect.suspend(() =>
        loaded
          ? Effect.void
          : Effect.ignore(call("Target.closeTarget", { targetId })),
      ),
    ),
  );
});

export const STOPS = ["SIGTERM", "SIGHUP", "SIGINT"] as const;

// Gives body an effect that fails once a stop signal comes, to race with what the signal should end. No such signal
// ends this process while body runs, so that it can still switch off, or say what state the setting is in.
export const stoppable = <A, E, R>(
  body: (stopped: Effect.Effect<never, CdpError>) => Effect.Effect<A, E, R>,
) =>
  Effect.suspend(() => {
    const { promise, resolve } = Promise.withResolvers<NodeJS.Signals>();
    for (const name of STOPS) {
      process.on(name, resolve);
    }
    const stopped = Effect.flatMap(
      Effect.promise(() => promise),
      (signal) =>
        Effect.fail(
          new CdpError({ method: "signal", message: `stopped by ${signal}` }),
        ),
    );
    return Effect.ensuring(
      body(stopped),
      Effect.sync(() => {
        for (const name of STOPS) {
          process.removeListener(name, resolve);
        }
      }),
    );
  });

// A connection that this process holds.
export const mine = ({ pid }: Connection) => pid === process.pid;

// Leaves by a DevTools session that this process holds.
export const holding = (profile: Profile, session: CdpSession): Leaving => ({
  profile,
  own: mine,
  press: pressOver((method, params, sessionId) =>
    Effect.mapError(session.send(method, params, sessionId), (error) =>
      failed(`${error.method}: ${error.message}`),
    ),
  ),
  end: session.close,
});

// The sentence a script prints about an outcome, naming the folder where the caller can have the wrong one.
export const sentence = (outcome: Outcome, folder?: string) => {
  const where = folder === undefined ? "" : ` in ${folder}`;
  switch (outcome.state) {
    case "off":
      return `remote debugging is off${where}: ${outcome.note}`;
    case "in-use":
      return `remote debugging stays on${where}, because another connection is open: ${outcome.by.join(", ")}. Name that task in your report; only these scripts switch it off as they finish, and another program leaves it on`;
    case "on":
      return `remote debugging is STILL ON${where}: ${outcome.reason}`;
    case "unknown":
      return `remote debugging may still be on${where}: ${outcome.reason}`;
  }
};
