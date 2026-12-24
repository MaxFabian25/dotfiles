import * as os from "node:os";
import * as path from "node:path";
import { CdpClient } from "@dotfiles/platform";
import { Duration, Effect, Layer, Option } from "effect";
import { jsonText } from "@dotfiles/platform/json";
import { runScript, Stdio } from "../../lib/cli.ts";
import { failStart, Processes } from "../../lib/processes.ts";
import {
  address,
  DebuggingError,
  defaultProfile,
  ended,
  endpoint,
  finish,
  holding,
  inTurn,
  leave,
  look,
  mine,
  pressOver,
  profileAt,
  sentence,
  stoppable,
  switchOff,
} from "../lib/remote-debugging.ts";
import type { Outcome, Profile } from "../lib/remote-debugging.ts";
import { parse, pick, text } from "../lib/session-argparse.ts";
import type { Parser } from "../lib/session-argparse.ts";

const DESCRIPTION = `Say whether the user's own Chrome allows remote debugging, or switch that off and read it back.

ab_session.mjs close and chrome-broker.mjs stop switch it off themselves. Run this when one of them says it is
STILL ON, when an attach failed, or when Chrome is closed:

  bun --no-env-file --config=/dev/null remote_debugging.mjs status
  bun --no-env-file --config=/dev/null remote_debugging.mjs off

off changes the saved setting when Chrome is closed. When Chrome runs, off opens a connection of its own, which
raises one "Allow remote debugging?" prompt, so the user must have said yes to attaching in this task. Press that
prompt as the browser skill says. It leaves the setting on while another program holds a connection, because
switching off would cut it, and names that program. While another of the skill's scripts switches the setting off,
off waits for it, up to 60 seconds.

Exit status: 0 it is off, 3 it stays on for another connection, 1 it is or may be still on.`;

const USAGE =
  "usage: remote_debugging.mjs [-h] [--profile FOLDER] [--windows] {status,off}\n";

const PARSER: Parser = {
  prog: "remote_debugging.mjs",
  usage: USAGE,
  help: `${USAGE}\n${DESCRIPTION}\n\npositional arguments:\n  {status,off}\n\noptions:\n  -h, --help        show this help message and exit\n  --profile FOLDER  Chrome's user data folder, the one that holds Local State\n  --windows         from WSL, the Chrome on Windows\n`,
  options: [{ flag: "--profile", convert: text }, { flag: "--windows" }],
  positional: "command",
};

const APPROVAL_LIMIT = Duration.minutes(2);
const CALL_LIMIT = Duration.seconds(30);

const failed = (message: string) => new DebuggingError({ message });

const ask = Effect.fnUntraced(function* (cmd: ReadonlyArray<string>) {
  const processes = yield* Processes;
  const done = yield* failStart(
    processes.run({ cmd, cwd: "/mnt/c", stdin: "" }, CALL_LIMIT),
  ).pipe(
    Effect.mapError((error) =>
      failed(`${error.program} did not start: ${error.message}`),
    ),
  );
  const said = Option.match(done, {
    onNone: () => "",
    onSome: ({ status, stdout }) =>
      status === 0 ? new TextDecoder().decode(stdout).trim() : "",
  });
  return said === ""
    ? yield* failed(`${cmd[0] ?? ""} did not name Windows' folders`)
    : said;
});

const windowsProfile = Effect.gen(function* () {
  const local = yield* ask([
    "/mnt/c/Windows/System32/cmd.exe",
    "/d",
    "/c",
    "echo %LOCALAPPDATA%",
  ]);
  const folder = yield* ask(["wslpath", "-u", local]);
  return profileAt(path.join(folder, "Google/Chrome/User Data"));
});

// Switches off over a connection of its own, once nobody else holds one.
const offAlone = Effect.fnUntraced(
  function* (profile: Profile) {
    const stdio = yield* Stdio;
    const cdp = yield* CdpClient;
    const first = yield* switchOff({ profile, own: () => false });
    const at = yield* address(profile.folder);
    if (first.state !== "on" || !first.unconnected || at === undefined) {
      return first;
    }
    yield* stdio.err(
      'remote_debugging: Chrome now shows one "Allow remote debugging?" prompt; press Allow on it\n',
    );
    return yield* stoppable((stopped) =>
      Effect.scoped(
        Effect.gen(function* () {
          const session = yield* Effect.raceFirst(
            cdp.openSession(endpoint(at), {
              openTimeout: APPROVAL_LIMIT,
              callTimeout: CALL_LIMIT,
            }),
            stopped,
          );
          return yield* leave(holding(profile, session));
        }),
      ).pipe(
        Effect.catchTag("CdpError", (error) =>
          Effect.gen(function* () {
            yield* ended({ profile, own: mine });
            const now = yield* switchOff({ profile, own: mine });
            return now.state === "on"
              ? ({ ...now, reason: error.message } satisfies Outcome)
              : now;
          }),
        ),
      ),
    );
  },
  (body, profile) => inTurn(profile, body),
);

const STATUS = { off: 0, "in-use": 3, on: 1, unknown: 1 } as const;

export const main = (
  argv: ReadonlyArray<string>,
  environment: Readonly<Record<string, string | undefined>>,
) =>
  Effect.gen(function* () {
    const stdio = yield* Stdio;
    const parsed = parse(PARSER, argv);
    if (parsed.kind === "exit") {
      yield* stdio.out(parsed.out);
      yield* stdio.err(parsed.err);
      return parsed.status;
    }
    const [command, ...more] = parsed.positional;
    if ((command !== "status" && command !== "off") || more.length > 0) {
      yield* stdio.err(USAGE);
      return 2;
    }
    const given = pick.text(parsed.values, "--profile");
    const profile =
      given !== undefined
        ? profileAt(path.resolve(given))
        : pick.flag(parsed.values, "--windows")
          ? yield* windowsProfile
          : defaultProfile(
              environment["HOME"] ?? os.homedir(),
              environment,
              process.platform,
            );
    if (command === "off") {
      const outcome = yield* offAlone(profile);
      yield* stdio.out(`${sentence(outcome, profile.folder)}\n`);
      return STATUS[outcome.state];
    }
    const seen = yield* look(profile);
    yield* stdio.out(
      `${jsonText({
        saved:
          seen.stored === undefined ? "unknown" : seen.stored ? "on" : "off",
        chrome: seen.running ? "running" : "closed",
        port: seen.serving ? "accepts connections" : "refuses connections",
        connections: seen.connections,
      })}\n`,
    );
    return seen.stored === false && !seen.serving
      ? 0
      : seen.connections.length > 0
        ? 3
        : 1;
  }).pipe(
    Effect.catchTag("DebuggingError", (error) =>
      Effect.gen(function* () {
        const stdio = yield* Stdio;
        yield* stdio.err(`remote_debugging: ${error.message}\n`);
        return 1;
      }),
    ),
  );

const live = Layer.mergeAll(
  CdpClient.layer,
  Processes.layer,
  Stdio.layerOutlivingReader,
);

// For chrome-broker.mjs, over the DevTools connection it holds to the Chrome that wrote portFile. Without a call, the
// connection was never approved. end ends it.
export const switchOffOver = (
  portFile: string,
  call:
    | ((
        method: string,
        params: Readonly<Record<string, unknown>>,
        sessionId?: string,
      ) => Promise<unknown>)
    | undefined,
  end: () => void,
) =>
  Effect.runPromise(
    finish({
      profile: profileAt(path.dirname(portFile)),
      own: mine,
      press:
        call === undefined
          ? undefined
          : pressOver((method, params, sessionId) =>
              Effect.tryPromise({
                // oxlint-disable-next-line anti-slop/require-try-promise-abort-signal -- the broker's own call gives up after 30 seconds and takes no signal
                try: () => call(method, params, sessionId),
                catch: (error) =>
                  failed(
                    error instanceof Error ? error.message : String(error),
                  ),
              }),
            ),
      end: Effect.sync(end),
    }).pipe(Effect.provide(Processes.layer)),
  );

export { sentence };

if (import.meta.main) {
  runScript(
    main(process.argv.slice(2), process.env).pipe(Effect.provide(live)),
  );
}
