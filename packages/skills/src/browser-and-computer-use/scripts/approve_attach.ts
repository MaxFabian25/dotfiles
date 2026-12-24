import * as os from "node:os";
import { Clock, Duration, Effect, Result, Schema } from "effect";
import { runScript, Stdio } from "../../lib/cli.ts";
import {
  ACTION,
  atspi,
  openAccessibilityBus,
  REGISTRY_ROOT,
} from "../lib/dbus-atspi.ts";
import type { Node } from "../lib/dbus-atspi.ts";
import { asBoolean } from "../lib/dbus-connection.ts";
import { integer, parse, pick } from "../lib/session-argparse.ts";
import type { Parser } from "../lib/session-argparse.ts";

export const DESCRIPTION = `Run a command that attaches to the user's Chrome on Linux, and approve only the prompts that command raises.

Chrome asks "Allow remote debugging?" for each new DevTools connection. This script records the Allow buttons
already on screen, starts COMMAND, and presses each Allow button that appears while COMMAND runs, through AT-SPI
on the session's accessibility bus. Chrome ignores a press that lands as the prompt appears, so it presses again
while the prompt stays. It never presses a prompt that was there before it started, because that one belongs to
another connection. It exits with COMMAND's status. A stop signal or Ctrl+C goes on to COMMAND, which cleans up.

  bun --no-env-file --config=/dev/null approve_attach.mjs --pid CHROME_PID -- bun --no-env-file --config=/dev/null ab_session.mjs attach NAME

\`ab_session.mjs attach --approve NAME\` runs its attach this way. Use it only after the user said yes to attaching in
this task. CHROME_PID is Chrome's browser process, the one without --type= in its arguments. --max caps the prompts
it presses, so give it the number that COMMAND raises: 1 for one connection. A prompt left over from a failed attempt
stays on screen until someone cancels it. For Linux, WSLg's display :0 included.

Chrome joins the accessibility bus only when, as it started, ACCESSIBILITY_ENABLED=1 was in its environment or
the desktop's AT-SPI switch (org.a11y.Status IsEnabled) was on, and it shows what is in its windows only when
it was also started with --force-renderer-accessibility. Without either the prompt cannot be found, so the script
exits 4 before it starts COMMAND, and no prompt is raised. On 11 November 2026 an attach to a Chrome the user
had opened themselves timed out and left its prompt over their window, which is why the check exists.`;

const USAGE =
  "usage: approve_attach.mjs [-h] --pid PID [--max MAX] command [command ...]\n";

const PARSER: Parser = {
  prog: "approve_attach.mjs",
  usage: USAGE,
  help: `${USAGE}\n${DESCRIPTION}\n\npositional arguments:\n  command     the attach command, after --\n\noptions:\n  -h, --help  show this help message and exit\n  --pid PID   process ID of Chrome's browser process\n  --max MAX   most prompts to approve\n`,
  options: [
    { flag: "--pid", convert: integer, required: true },
    { flag: "--max", convert: integer },
  ],
  positional: "command",
};

const PROMPT = ["alert", "Allow remote debugging?"] as const;
const BUTTON_ROLES: ReadonlySet<string> = new Set(["push button", "button"]); // Omarchy's at-spi2-core 2.62.1 names the role "button"
const BUTTON = "Allow";
const PAGE = "document web";
const AT_ONCE = 32; // nodes asked about at the same time
const REPRESS = 1; // seconds; a press Chrome accepts takes the prompt down within this
export const ABSENT = "/org/a11y/atspi/null"; // the path AT-SPI gives for a child the application does not expose
export const NO_TREE = 4; // exit status when Chrome exposes no accessibility tree
const RETRY =
  "Run the attach without --approve and ask the user to click Allow, or ask them to restart Chrome that way.";

// The (bus name, path) pairs of a GetChildren reply that name a real node.
export const exposed = (nodes: ReadonlyArray<Node>) =>
  nodes.filter((node) => node[1] !== ABSENT);

// Whether any window of the application exposes something inside it. A Chrome started without
// --force-renderer-accessibility lists its windows and nothing in them.
export const hasTree = <N, E>(
  roots: ReadonlyArray<N>,
  children: (node: N) => Effect.Effect<ReadonlyArray<N>, E>,
) =>
  Effect.gen(function* () {
    for (const root of roots) {
      const found = yield* Effect.result(
        Effect.gen(function* () {
          for (const window of yield* children(root)) {
            if ((yield* children(window)).length > 0) {
              return true;
            }
          }
          return false;
        }),
      );
      if (Result.isSuccess(found) && found.success) {
        return true;
      }
    }
    return false;
  });

// Why Chrome's prompt cannot be pressed, given the accessibility bus's applications for its process, or none when
// it can.
export const unreadable = <N, E>(
  pid: number,
  roots: ReadonlyArray<N>,
  children: (node: N) => Effect.Effect<ReadonlyArray<N>, E>,
) =>
  Effect.gen(function* () {
    if (roots.length === 0) {
      return (
        `Chrome (pid ${String(pid)}) is not on the accessibility bus, so its prompt cannot be pressed, and the attach ` +
        "was not started. Chrome joins it only when ACCESSIBILITY_ENABLED=1 was in its environment as it " +
        `started, or the desktop's AT-SPI switch (org.a11y.Status IsEnabled) was on. ${RETRY}`
      );
    }
    if (!(yield* hasTree(roots, children))) {
      return (
        `Chrome (pid ${String(pid)}) exposes no accessibility tree, so its prompt cannot be pressed, and the attach ` +
        `was not started. Chrome exposes one only when started with --force-renderer-accessibility. ${RETRY}`
      );
    }
    return undefined;
  });

// The Allow button of every remote-debugging prompt under roots. `info` gives a node's role and name and
// `children` its child nodes. Page content is left out, and so is an Allow button outside such a prompt, such
// as a site permission bubble's. The nodes of one level are asked at the same time: agent-browser waits 5 seconds
// for the approval, and on a busy laptop asking node by node took longer on 24 December 2026.
export const allowButtons = <E>(
  roots: ReadonlyArray<string>,
  info: (node: string) => Effect.Effect<readonly [string, string], E>,
  children: (node: string) => Effect.Effect<ReadonlyArray<string>, E>,
) =>
  Effect.gen(function* () {
    const found = new Set<string>();
    const below = Effect.fnUntraced(function* (node: string, inside: boolean) {
      const [role, label] = yield* info(node);
      if (role === PAGE) {
        return [];
      }
      if (inside && BUTTON_ROLES.has(role) && label === BUTTON) {
        found.add(node);
      }
      const inPrompt = inside || (role === PROMPT[0] && label === PROMPT[1]);
      return (yield* children(node)).map((child) => [child, inPrompt] as const);
    });
    let level: ReadonlyArray<readonly [string, boolean]> = roots.map((root) => [
      root,
      false,
    ]);
    while (level.length > 0) {
      // A node that went away in the meantime has nothing below it.
      const next = yield* Effect.forEach(
        level,
        ([node, inside]) => Effect.orElseSucceed(below(node, inside), () => []),
        { concurrency: AT_ONCE },
      );
      level = next.flat();
    }
    return found;
  });

// Python's format(x, '.1f'): the nearest one-decimal number, with an exact tie going to the even digit.
const fixed1 = (x: number) => {
  const quarters = x * 4;
  if (Number.isInteger(quarters) && Math.abs(quarters % 2) === 1) {
    const down = Math.floor(x * 10);
    return ((down % 2 === 0 ? down : down + 1) / 10).toFixed(1);
  }
  return x.toFixed(1);
};

const byCodePoint = (a: string, b: string) => {
  const left = Array.from(a, (c) => c.codePointAt(0) ?? 0);
  const right = Array.from(b, (c) => c.codePointAt(0) ?? 0);
  for (let index = 0; index < Math.min(left.length, right.length); index += 1) {
    const step = (left[index] ?? 0) - (right[index] ?? 0);
    if (step !== 0) {
      return step;
    }
  }
  return left.length - right.length;
};

// The command could not start.
export class StartError extends Schema.TaggedError<
  StartError,
  { readonly brand: unique symbol }
>()("StartError", { message: Schema.String }) {}

// A command that is running: its exit status once it has ended, none before.
export interface Process {
  readonly poll: Effect.Effect<number | undefined>;
}

// Starts the process, presses each Allow button that appears while it runs, on at most `limit` prompts, and
// returns its status. `buttons` lists the buttons on screen now; the ones present before the start are never
// pressed, and are read before it starts, so that a prompt the process raises at once is never counted among them.
// A prompt this run pressed that is still up after REPRESS seconds is pressed again.
export const approve = <E, F>(
  start: Effect.Effect<Process, F>,
  buttons: Effect.Effect<ReadonlySet<string>, E>,
  press: (button: string) => Effect.Effect<boolean, E>,
  limit: number,
  report: (text: string) => Effect.Effect<void>,
  clock: Effect.Effect<number> = Effect.map(
    Clock.currentTimeMillis,
    (ms) => ms / 1000,
  ),
  pause: Duration.Duration = Duration.millis(200),
) =>
  Effect.gen(function* () {
    const earlier = yield* buttons;
    const process = yield* start;
    yield* report(`${String(earlier.size)} earlier prompt(s) left alone`);
    const began = yield* clock;
    const pressed = new Map<string, number>(); // each prompt this run approved, with the time of its last press
    for (;;) {
      const ended = yield* process.poll;
      if (ended !== undefined) {
        return ended;
      }
      const shown = [...(yield* buttons)]
        .filter((button) => !earlier.has(button))
        .sort(byCodePoint);
      for (const button of shown) {
        const now = yield* clock;
        const last = pressed.get(button);
        const again = last !== undefined;
        const skip = again ? now - last < REPRESS : pressed.size >= limit;
        if (skip || (yield* process.poll) !== undefined) {
          continue;
        }
        const done = yield* press(button);
        pressed.set(button, now);
        yield* report(
          `pressed Allow ${again ? "again " : ""}after ${fixed1(now - began)}s: ${done ? "True" : "False"}`,
        );
      }
      yield* Effect.sleep(pause);
    }
  });

// A node as one string, so a set can hold it. Bus names and object paths hold no space, and the space sorts before
// every character they do hold, so the strings sort as Python sorted the (name, path) tuples.
const key = (node: Node) => `${node[0]} ${node[1]}`;
const unkey = (text: string): Node => {
  const cut = text.indexOf(" ");
  return [text.slice(0, cut), text.slice(cut + 1)];
};

const signalNumber = (signal: NodeJS.Signals | number) =>
  typeof signal === "number" ? signal : (os.constants.signals[signal] ?? 1);

// Starts the command with this process's streams. A stop signal goes on to it, because the command cleans up after
// itself, and this run ends when it does.
export const startCommand = (
  command: ReadonlyArray<string>,
  environment: Readonly<Record<string, string | undefined>>,
) =>
  Effect.try({
    try: (): Process => {
      // Listening comes first, so that no stop can end this process and leave the command running.
      let child: Bun.Subprocess | undefined;
      let early: NodeJS.Signals | undefined;
      for (const signal of ["SIGTERM", "SIGHUP", "SIGINT"] as const) {
        process.on(signal, () => {
          early = signal;
          child?.kill(signal);
        });
      }
      const started = Bun.spawn([...command], {
        env: environment,
        stdin: "inherit",
        stdout: "inherit",
        stderr: "inherit",
      });
      child = started;
      if (early !== undefined) {
        started.kill(early);
      }
      return {
        poll: Effect.sync(() =>
          started.signalCode !== null
            ? -signalNumber(started.signalCode)
            : (started.exitCode ?? undefined),
        ),
      };
    },
    catch: (error) =>
      new StartError({
        message: `cannot run ${command[0] ?? ""}: ${error instanceof Error ? error.message : String(error)}`,
      }),
  });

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
    const pid = pick.number(parsed.values, "--pid");
    const limit = pick.number(parsed.values, "--max", 4);
    const command = parsed.positional;
    const say = (text: string) => stdio.err(`approve_attach: ${text}\n`);

    const outcome = yield* Effect.result(
      Effect.gen(function* () {
        const bus = atspi(yield* openAccessibilityBus(environment));
        const info = (node: string) =>
          Effect.all([bus.roleName(unkey(node)), bus.name(unkey(node))], {
            concurrency: 2,
          });
        const children = (node: string) =>
          Effect.map(bus.children(unkey(node)), (nodes) =>
            exposed(nodes).map(key),
          );
        const roots: Array<string> = [];
        for (const node of yield* children(key(REGISTRY_ROOT))) {
          const owner = yield* Effect.result(bus.busPid(unkey(node)[0]));
          if (Result.isSuccess(owner) && owner.success === pid) {
            roots.push(node);
          }
        }
        const reason = yield* unreadable(pid, roots, children);
        if (reason !== undefined) {
          yield* say(reason);
          return NO_TREE;
        }
        const buttons = allowButtons(roots, info, children);
        // A prompt that went away as it was pressed answers with an error, which counts as a press that did not
        // take, so the run goes on watching its command.
        const press = (button: string) =>
          Effect.flatMap(
            bus.call(unkey(button), ACTION, "DoAction", "i", [0]),
            ([done]) => asBoolean(done),
          ).pipe(
            Effect.catchTag("DBusErrorReply", () => Effect.succeed(false)),
          );
        // A broken bus stops at the first read of the buttons, before the command starts.
        const start = startCommand(command, environment);
        const status = yield* approve(start, buttons, press, limit, say);
        return ((status % 256) + 256) % 256;
      }).pipe(Effect.scoped),
    );
    if (Result.isFailure(outcome)) {
      const error = outcome.failure;
      yield* say(
        `${"errorName" in error ? `${error.errorName}: ` : ""}${error.message}`,
      );
      return 1;
    }
    return outcome.success;
  });

if (import.meta.main) {
  runScript(main(process.argv.slice(2), process.env));
}
