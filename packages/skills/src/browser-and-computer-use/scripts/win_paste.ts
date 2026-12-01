import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  Cause,
  Deferred,
  Duration,
  Effect,
  Exit,
  Option,
  Result,
  Schema,
} from "effect";
import { runScript, Stdio } from "../../lib/cli.ts";
import {
  dumps,
  get,
  int,
  isDict,
  isList,
  loads,
  parseFloat,
  str,
  strip,
  truthy,
} from "../../lib/py.ts";
import type { PyDict, PyValue } from "../../lib/py.ts";
import { float, integer, parse, pick } from "../lib/session-argparse.ts";
import type { Parser } from "../lib/session-argparse.ts";

export const DESCRIPTION = `Paste text into a window on the Windows desktop from WSL, at a pixel of its screenshot, through cua-driver.exe.

  bun --no-env-file --config=/dev/null win_paste.mjs --pid PID --window-id ID --x X --y Y [--replace] < text

For a window with no accessibility tree, such as an Electron app's message box, where \`set_value\` has no
route and typed text stops when the window loses focus. Take PID, ID and the pixel from \`list_windows\` and a
\`get_window_state\` screenshot. It sends nothing but the click and the paste: look at the window afterwards,
then press the app's own send button yourself.

The steps run in one process, in this order, and each waits for the one before: read the window, read the
user's clipboard, put the text there, read it back and compare, click the pixel, paste, wait, put the user's
clipboard back. The wait comes before the clipboard goes back even when the paste failed, because a paste
that lands late takes whatever the clipboard holds then, and it is at least 10 seconds when the driver did
not answer, refused the steps or this command was interrupted, because the steps may still be running. A
signal that arrives during the wait or while the clipboard goes back is held until both are done. The
clipboard goes back only while it still holds the pasted text: a copy the user made meanwhile is left alone,
and the command then exits 1, because the window may have received that copy. On 11 November 2026 a
paste sent before the clipboard held the text put the user's own clipboard into a message box. The
clipboard's text is held in memory only and never printed, and a message quotes no driver output beyond an
error code. Give the command a time limit of 4 minutes: a driver call may take 20 seconds.

--replace selects all in the clicked field before the paste. The click goes to the window in the background.
The key combinations bring the window to the front for a moment, which the user sees, because a combination
sent in the background can arrive as plain letters. Tell the user before you run it.

Exit 3 means nothing was changed: the clipboard holds something other than plain text, such as an image, a
file or formatted text from a browser or Word, which this cannot put back. A text clipboard can also list
two formats that Chromium names for a copy's source page, which are accepted and do not come back with the
text. Exit 1 is any other failure. Its message says when the user's clipboard was not put back, and then
tell the user. An empty clipboard cannot be made empty again, so it holds the pasted text afterwards, which
the output says.`;

const USAGE = `usage: win_paste.mjs [-h] --pid PID --window-id WINDOW_ID --x X --y Y
                     [--replace] [--settle SETTLE]
`;

const OPTIONS = `options:
  -h, --help            show this help message and exit
  --pid PID
  --window-id WINDOW_ID
  --x X                 pixel in the window's screenshot
  --y Y
  --replace             select all in the field before the paste
  --settle SETTLE       seconds the app gets to take the paste
`;

const PARSER: Parser = {
  prog: "win_paste.mjs",
  usage: USAGE,
  help: `${USAGE}\n${DESCRIPTION}\n\n${OPTIONS}`,
  options: [
    { flag: "--pid", convert: integer, required: true },
    { flag: "--window-id", convert: integer, required: true },
    { flag: "--x", convert: integer, required: true },
    { flag: "--y", convert: integer, required: true },
    { flag: "--replace" },
    {
      flag: "--settle",
      convert: float("seconds", (number) =>
        number >= 0 && number <= 60 ? undefined : "between 0 and 60 seconds",
      ),
    },
  ],
};

const DRIVER =
  "/mnt/c/Users/{user}/AppData/Local/Programs/Cua/cua-driver/bin/cua-driver.exe";
// What a text-only clipboard listed, 2026-11-11, and the two Chromium names. On 12 November 2026 the user's
// clipboard listed both beside the four, with its text, and this refused it. By their names they record the page a
// copy came from, not the copy.
const PLAIN_TEXT: ReadonlySet<string> = new Set([
  "CF_LOCALE",
  "CF_OEMTEXT",
  "CF_TEXT",
  "CF_UNICODETEXT",
  "Chromium internal source RFH token",
  "Chromium internal source URL",
]);
const SIGNALS = ["SIGTERM", "SIGHUP", "SIGINT", "SIGQUIT"] as const;

// The driver refused, did not answer, or answered with something this cannot use. The message names the tool
// and the driver's error code and quotes no output, because a reply can hold the user's clipboard text.
export class Refused extends Schema.TaggedError<
  Refused,
  { readonly brand: unique symbol }
>()("Refused", { message: Schema.String }) {}

// This command was told to end.
export class Ended extends Schema.TaggedError<
  Ended,
  { readonly brand: unique symbol }
>()("Ended", { message: Schema.String }) {}

const ended = (number: number) =>
  new Ended({ message: `ended by signal ${String(number)}` });

// A reason that holds no driver output and no clipboard text: our own messages, or the error's type.
const why = (error: unknown) =>
  error instanceof Refused || error instanceof Ended
    ? error.message
    : `unexpected ${error instanceof Error ? error.constructor.name : typeof error}`;

// Python's format(x, 'g').
export const formatG = (x: number) => {
  if (!Number.isFinite(x)) {
    return Number.isNaN(x) ? "nan" : x > 0 ? "inf" : "-inf";
  }
  if (x === 0) {
    return Object.is(x, -0) ? "-0" : "0";
  }
  const exponent = Math.floor(Math.log10(Math.abs(Number(x.toPrecision(6)))));
  if (exponent < -4 || exponent >= 6) {
    const [mantissa = "", power = "0"] = x.toExponential(5).split("e");
    const trimmed = mantissa.includes(".")
      ? mantissa.replace(/0+$/, "").replace(/\.$/, "")
      : mantissa;
    const shown = Math.abs(Number(power));
    return `${trimmed}e${Number(power) < 0 ? "-" : "+"}${String(shown).padStart(2, "0")}`;
  }
  const fixed = x.toFixed(Math.max(0, 5 - exponent));
  return fixed.includes(".")
    ? fixed.replace(/0+$/, "").replace(/\.$/, "")
    : fixed;
};

export interface Settings {
  readonly timeout: number; // seconds per driver call
  readonly unsureWait: number; // seconds the clipboard keeps the text when nobody knows whether the steps still run
  readonly home: string; // the Windows home folder the driver runs in
  readonly driver: string;
}

type Environment = Readonly<Record<string, string | undefined>>;

// The settings from the environment, as Python read them at import, or why one is unusable.
export const settings = (environment: Environment) => {
  const seconds = (key: string, otherwise: number) => {
    const given = environment[key];
    return given === undefined || given === "" ? otherwise : parseFloat(given);
  };
  const timeout = seconds("WIN_PASTE_TIMEOUT", 20);
  const unsureWait = seconds("WIN_PASTE_UNSURE_WAIT", 10);
  if (timeout === undefined || unsureWait === undefined) {
    return Result.fail(
      "WIN_PASTE_TIMEOUT and WIN_PASTE_UNSURE_WAIT must be numbers of seconds",
    );
  }
  const given = environment["WIN_PASTE_HOME"];
  const home =
    given === undefined || given === ""
      ? `/mnt/c/Users/${path.basename(environment["HOME"] ?? os.homedir())}`
      : given;
  const driver = environment["WIN_PASTE_DRIVER"];
  return Result.succeed({
    timeout,
    unsureWait,
    home,
    driver:
      driver === undefined || driver === ""
        ? DRIVER.replace("{user}", path.basename(home))
        : driver,
  } satisfies Settings);
};

export type Call = (
  tool: string,
  args: PyDict,
) => Effect.Effect<PyDict, Refused>;

const errnoText: Readonly<Record<string, string>> = {
  ENOENT: "No such file or directory",
  EACCES: "Permission denied",
  ENOEXEC: "Exec format error",
  ENOTDIR: "Not a directory",
};

const oserror = (error: unknown, file: string) => {
  const code =
    error instanceof Error && "code" in error && typeof error.code === "string"
      ? error.code
      : "";
  const text = errnoText[code];
  const number = Object.entries(os.constants.errno).find(
    ([name]) => name === code,
  )?.[1];
  return text === undefined || number === undefined
    ? error instanceof Error
      ? error.message
      : String(error)
    : `[Errno ${String(number)}] ${text}: '${file}'`;
};

const signalNumber = (signal: NodeJS.Signals | number) =>
  typeof signal === "number" ? signal : (os.constants.signals[signal] ?? 1);

// One driver call. An interrupt kills the call, as Python's subprocess.run killed its child on any exception.
export const driverCall =
  (config: Settings): Call =>
  (tool, args) =>
    Effect.gen(function* () {
      const fail = (message: string) =>
        Effect.fail(new Refused({ message: `${tool}: ${message}` }));
      if (!fs.existsSync(config.home)) {
        return yield* fail(
          `cannot run the driver: ${oserror({ code: "ENOENT", message: "" }, config.home)}`,
        );
      }
      // A Windows program needs a Windows folder as its working directory. Its own session keeps a terminal's
      // Ctrl+C, which goes to the whole group, from ending the call that puts the clipboard back.
      const started = Result.try(() =>
        Bun.spawn([config.driver, "call", tool], {
          cwd: config.home,
          stdin: new TextEncoder().encode(dumps(args)),
          stdout: "pipe",
          stderr: "pipe",
          detached: true,
        }),
      );
      if (Result.isFailure(started)) {
        return yield* fail(
          `cannot run the driver: ${oserror(started.failure, config.driver)}`,
        );
      }
      const child = started.success;
      const output = new Response(child.stdout).bytes();
      void new Response(child.stderr).bytes();
      const status = yield* Effect.promise(() => child.exited).pipe(
        Effect.timeoutOption(Duration.millis(config.timeout * 1000)),
        Effect.onInterrupt(() =>
          Effect.promise(() => {
            child.kill("SIGKILL");
            return child.exited;
          }),
        ),
      );
      if (Option.isNone(status)) {
        child.kill("SIGKILL");
        yield* Effect.promise(() => child.exited);
        return yield* fail(
          `no reply within ${formatG(config.timeout)} seconds`,
        );
      }
      const code =
        child.signalCode === null
          ? status.value
          : -signalNumber(child.signalCode);
      if (code !== 0) {
        return yield* fail(`the driver exited with status ${String(code)}`);
      }
      const bytes = yield* Effect.promise(() => output);
      const reply = Result.try(() =>
        loads(new TextDecoder("utf-8", { fatal: true }).decode(bytes)),
      );
      if (Result.isFailure(reply)) {
        return yield* fail("the driver's reply was not JSON in UTF-8");
      }
      const value = reply.success;
      if (!isDict(value)) {
        return yield* fail("the driver's reply was not a JSON object");
      }
      // A refusal can come with exit 0, as `{"error_code": "clipboard_unavailable", "supported": false}` did.
      if (
        value.get("supported") === false ||
        ["error", "error_code", "isError"].some((key) => truthy(value.get(key)))
      ) {
        const shown = truthy(value.get("error_code") ?? null)
          ? str(value.get("error_code") ?? null)
          : "not given";
        return yield* fail(
          `refused, error code ${Array.from(shown).slice(0, 80).join("")}`,
        );
      }
      return value;
    });

// Calls back for each SIGTERM, SIGHUP, SIGINT and SIGQUIT, by number, until the returned function stops it.
export interface Signals {
  readonly listen: (on: (number: number) => void) => () => void;
}

export const processSignals: Signals = {
  listen: (on) => {
    const handlers = SIGNALS.map((name) => {
      const handler = () => {
        on(signalNumber(name));
      };
      process.on(name, handler);
      return [name, handler] as const;
    });
    return () => {
      for (const [name, handler] of handlers) {
        process.removeListener(name, handler);
      }
    };
  },
};

export interface Dependencies {
  readonly call: Call;
  readonly wait: (seconds: number) => Effect.Effect<void>;
  readonly signals: Signals;
  readonly unsureWait: number;
}

const same = (a: string, b: string) =>
  a.replaceAll("\r\n", "\n") === b.replaceAll("\r\n", "\n");

const SPACE = new RegExp(
  String.raw`[\t\n\v\f\r\x1c-\x1f \x85\xa0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000]+`,
  "u",
);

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

const textOf = (reply: PyValue) => {
  const text = get(reply, "text");
  return typeof text === "string" ? text : undefined;
};

const dict = (entries: ReadonlyArray<readonly [string, PyValue]>): PyDict =>
  new Map(entries);

export interface Request {
  readonly pid: number;
  readonly windowId: number;
  readonly x: number;
  readonly y: number;
  readonly replace: boolean;
  readonly settle: number;
  readonly text: string;
  readonly session: string;
}

// The paste itself, after the arguments and the text are read: Python's main() from its signal handlers on.
export const paste = (request: Request, using: Dependencies) =>
  Effect.gen(function* () {
    const stdio = yield* Stdio;
    let closedOut = false;
    // A reader that closed its end, as `| head -1` does, must not stop the clipboard going back.
    const say = (line: string) =>
      closedOut
        ? Effect.void
        : stdio.out(`${line}\n`).pipe(
            Effect.catchDefect(() =>
              Effect.sync(() => {
                closedOut = true;
              }),
            ),
          );
    const stop = (message: string, code = 1) =>
      Effect.as(stdio.err(`win_paste: ${message}\n`), code);
    const window: ReadonlyArray<readonly [string, PyValue]> = [
      ["pid", int(request.pid)],
      ["window_id", int(request.windowId)],
      ["session", request.session],
    ];

    // The signals that arrive once the wait and the restore have begun, which must not stop them. Before then a
    // signal ends what runs.
    let held: Array<number> | undefined;
    let early: number | undefined;
    const signalled = Deferred.makeUnsafe<number>();
    const stopListening = using.signals.listen((number) => {
      if (held !== undefined) {
        held.push(number);
      } else {
        early ??= number;
        Deferred.doneUnsafe(signalled, Effect.succeed(number));
      }
    });
    const endable = <A, E>(work: Effect.Effect<A, E>) =>
      Effect.raceFirst(
        work,
        Effect.flatMap(Deferred.await(signalled), (number) =>
          Effect.fail(ended(number)),
        ),
      );

    return yield* Effect.gen(function* () {
      const first = yield* Effect.exit(
        endable(
          Effect.gen(function* () {
            // a pixel click needs a read first
            yield* using.call(
              "get_window_state",
              dict([["include_accessibility_tree", false], ...window]),
            );
            const before = yield* using.call(
              "clipboard_read",
              dict([["include_text", true]]),
            );
            const listed = before.get("types");
            if (!isList(listed)) {
              return yield* new Refused({
                message:
                  "clipboard_read: the reply does not list the clipboard's types",
              });
            }
            return {
              types: new Set(listed.map((kind) => str(kind))),
              saved: textOf(before),
            };
          }),
        ),
      );
      if (Exit.isFailure(first)) {
        const error = Cause.squash(first.cause);
        return yield* stop(`nothing was changed: ${why(error)}`);
      }
      const { types, saved } = first.value;
      const refuse =
        ![...types].every((kind) => PLAIN_TEXT.has(kind)) ||
        (types.size > 0 && saved === undefined);
      if (refuse) {
        // A program chooses a format's name, so each is cut and kept on the message's one line.
        const kinds =
          [...types]
            .filter((kind) => !PLAIN_TEXT.has(kind))
            .sort(byCodePoint)
            .slice(0, 6)
            .map((kind) =>
              Array.from(strip(kind).split(SPACE).join(" "))
                .slice(0, 40)
                .join(""),
            )
            .join(", ") || "text the driver did not return";
        yield* stop(
          `nothing was changed: the clipboard holds more than plain text (${kinds}), which this cannot put ` +
            "back. Ask the user to copy something else first.",
          3,
        );
        if (early !== undefined) {
          return yield* stop(
            `nothing was changed: ended by signal ${String(early)}`,
          );
        }
        return 3;
      }

      // From here on every way out, expected or not, goes through the wait and the restore below.
      let failure: string | undefined;
      let wait = 0;
      const keys = request.replace
        ? [
            ["ctrl", "a"],
            ["ctrl", "v"],
          ]
        : [["ctrl", "v"]];
      const pasted = yield* Effect.exit(
        endable(
          Effect.gen(function* () {
            yield* using.call(
              "clipboard_write",
              dict([["text", request.text]]),
            );
            const back = textOf(
              yield* using.call(
                "clipboard_read",
                dict([["include_text", true]]),
              ),
            );
            if (!same(back ?? "", request.text)) {
              return yield* new Refused({
                message:
                  "the clipboard does not hold the text after writing it",
              });
            }
            yield* say("clipboard holds the text");
            // Sent in the background, a key combination can arrive as its letters alone and still report
            // success: on 11 November 2026 a text box received "av" for Ctrl+A, Ctrl+V. In the foreground the
            // driver brings the window forward for each combination and then puts the user's window back.
            const steps: Array<PyValue> = [
              dict([
                ["tool", "click"],
                [
                  "args",
                  dict([
                    ["x", int(request.x)],
                    ["y", int(request.y)],
                  ]),
                ],
              ]),
              ...keys.map((combination) =>
                dict([
                  ["tool", "hotkey"],
                  [
                    "args",
                    dict([
                      ["keys", [...combination]],
                      ["delivery_mode", "foreground"],
                    ]),
                  ],
                ]),
              ),
            ];
            wait = Math.max(request.settle, using.unsureWait); // until the driver has answered, the steps may still be running
            const report = yield* using.call(
              "run_steps",
              dict([["steps", steps], ["delay_ms", int(300)], ...window]),
            );
            wait = request.settle;
            const results = report.get("steps");
            if (
              report.get("ok") !== true ||
              !isList(results) ||
              results.length !== steps.length ||
              !results.every((step) => isDict(step) && step.get("ok") === true)
            ) {
              return yield* new Refused({
                message:
                  "run_steps: a step failed or is missing from the driver's report",
              });
            }
            yield* say(
              `sent the click and ${keys.map((combination) => combination.join("+")).join(" then ")}`,
            );
          }),
        ),
      );
      held = [];
      if (Exit.isFailure(pasted)) {
        const error = Cause.squash(pasted.cause);
        failure = why(error);
      }
      const restored = yield* Effect.exit(
        Effect.gen(function* () {
          // The app reads the clipboard after the keystroke, so the text stays until the paste has had its time.
          yield* using.wait(wait);
          // after the wait, so a copy made during it is seen
          const reply = yield* using.call(
            "clipboard_read",
            dict([["include_text", true]]),
          );
          const now = textOf(reply) ?? "";
          // An image the user copied meanwhile has no text, so only the types tell it from an empty clipboard.
          const listed = reply.get("types");
          const plain =
            isList(listed) && listed.every((kind) => PLAIN_TEXT.has(str(kind)));
          if (saved === undefined && same(now, request.text)) {
            yield* say(
              "the clipboard was empty before, so it holds the pasted text now",
            );
          } else if (
            saved === undefined &&
            now === "" &&
            isList(listed) &&
            listed.length === 0
          ) {
            yield* say("the clipboard is empty, as it was before"); // the first write failed
          } else if (saved !== undefined && same(now, request.text)) {
            yield* using.call("clipboard_write", dict([["text", saved]]));
            const back = textOf(
              yield* using.call(
                "clipboard_read",
                dict([["include_text", true]]),
              ),
            );
            if (!same(back ?? "", saved)) {
              return yield* new Refused({
                message: "it does not hold the user's text after writing it",
              });
            }
            yield* say("the user's clipboard is back");
          } else if (saved !== undefined && plain && same(now, saved)) {
            yield* say("the user's clipboard is back"); // it never left: the first write failed
          } else {
            const changed =
              "the clipboard changed during the paste and was left as it is; the window may hold other text";
            failure = `${failure === undefined ? "" : `${failure}; `}${changed}`;
          }
        }),
      );
      if (Exit.isFailure(restored)) {
        const error = Cause.squash(restored.cause);
        failure = `${failure === undefined ? "" : `${failure}; `}the user's clipboard was NOT put back: ${why(error)}`;
      }
      const [heldFirst] = held;
      if (heldFirst !== undefined && failure === undefined) {
        failure = `ended by signal ${String(heldFirst)}`; // the same words as a signal just before the wait
      }
      if (failure !== undefined) {
        return yield* stop(failure);
      }
      yield* say("pasted; look at the window before you send");
      return 0;
    }).pipe(Effect.ensuring(Effect.sync(stopListening)));
  });

export const main = (
  argv: ReadonlyArray<string>,
  environment: Environment,
  options: {
    readonly platform?: NodeJS.Platform;
    readonly stdin?: () => Uint8Array;
    readonly using?: Partial<Dependencies>;
  } = {},
) =>
  Effect.gen(function* () {
    const stdio = yield* Stdio;
    const stop = (message: string) =>
      Effect.as(stdio.err(`win_paste: ${message}\n`), 1);
    if ((options.platform ?? process.platform) === "win32") {
      return yield* stop(
        "run this from WSL, not from Windows itself; nothing was changed",
      );
    }
    const config = settings(environment);
    if (Result.isFailure(config)) {
      return yield* stop(config.failure);
    }
    const parsed = parse(PARSER, argv);
    if (parsed.kind === "exit") {
      yield* stdio.out(parsed.out);
      yield* stdio.err(parsed.err);
      return parsed.status;
    }
    const bytes = (options.stdin ?? (() => fs.readFileSync(0)))();
    const decoded = Result.try(() =>
      new TextDecoder("utf-8", { fatal: true }).decode(bytes),
    );
    if (Result.isFailure(decoded)) {
      return yield* stop(
        "standard input is not UTF-8 text; nothing was changed",
      );
    }
    const text = decoded.success;
    if (strip(text) === "") {
      return yield* stop("no text on standard input");
    }
    const { values } = parsed;
    return yield* paste(
      {
        pid: pick.number(values, "--pid"),
        windowId: pick.number(values, "--window-id"),
        x: pick.number(values, "--x"),
        y: pick.number(values, "--y"),
        replace: pick.flag(values, "--replace"),
        settle: pick.number(values, "--settle", 2),
        text,
        session: `win-paste-${String(process.pid)}`,
      },
      {
        call: driverCall(config.success),
        wait: (seconds) => Effect.sleep(Duration.millis(seconds * 1000)),
        signals: processSignals,
        unsureWait: config.success.unsureWait,
        ...options.using,
      },
    );
  });

if (import.meta.main) {
  runScript(main(process.argv.slice(2), process.env));
}
