import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { CommandRunner, LockIoError, ProcessLock } from "@dotfiles/platform";
import {
  Clock,
  Context,
  Deferred,
  Duration,
  Effect,
  Exit,
  Layer,
  Option,
  Predicate,
  Random,
  Result,
  Schema,
} from "effect";
import { jsonText } from "@dotfiles/platform/json";
import { bunScript, runScript, splitLines, Stdio } from "../../lib/cli.ts";
import { cuaCommand } from "../lib/cua-command.ts";
import {
  flagValue,
  listValue,
  numberValue,
  parseArgs,
  stringValue,
  usageError,
} from "../lib/page-argparse.ts";
import type { ParserSpec } from "../lib/page-argparse.ts";
import {
  field,
  head,
  parseJson,
  pyG,
  pyHex,
  pyRepr,
  pySplit,
  pyStr,
  pyStrip,
  tail,
  truthy,
} from "../lib/page-format.ts";

export const DESCRIPTION = `Read web pages in the user's own Chrome through cua-driver's accessibility tree, never DevTools.

Opens one Chrome window of its own in the given profile, loads each URL through that window's address
bar, and prints each page's text, or saves it under --out. It reads only the page, never the tab strip or
the rest of the browser, prints each table row on one line, and with --expand first opens collapsed FAQ
answers. It skips a page whose address bar shows another site, and says "signed out" for a page that sent it to a
sign-in page. It stops at a bot check, closes only its own window, and ends its cua-driver session. Requires the
user's own Chrome running, except on a Hyprland desktop as below, and cua-driver on PATH. A Chrome that automation
started, such as agent-browser's, is never used. On WSL, pass --cua cua-driver.exe to drive Chrome on the Windows desktop.
It reads each page again every 2 seconds until its text stops growing or --wait seconds pass. It exits 3 when it
stops, such as when cua-driver refuses a click, 4 at a bot check, 5 when it skipped a page, and 6 when a page
showed no text within --wait.

On a Hyprland desktop, such as the Omarchy laptop, it runs unattended: it starts a cua-driver daemon of its own
with the desktop's environment, opens each page in a window on a hidden workspace without taking focus, starts the
user's Chrome there when it isn't running and the keyring holding its cookie key is unlocked (see chrome_keyring.mjs),
which then quits when its last window closes, and reads each page's
address through AT-SPI with atspi_do.mjs. A Chrome the user started shows its pages there only when, as it
started, ACCESSIBILITY_ENABLED=1 was in its environment or the desktop's AT-SPI switch was on, and the script stops
at one that is not. Runs there go one at a time.
`;

export const SPEC: ParserSpec = {
  prog: "read_page.mjs",
  description: DESCRIPTION,
  positionals: [{ name: "urls", many: true }],
  options: [
    {
      flag: "--profile",
      kind: "string",
      default: "Default",
      help: "the Chrome profile directory holding the user's subscriptions",
    },
    {
      flag: "--out",
      kind: "string",
      help: "save each page here instead of printing it",
    },
    {
      flag: "--cua",
      kind: "string",
      help: "the cua-driver command; pass cua-driver.exe on WSL",
    },
    {
      flag: "--wait",
      kind: "float",
      default: 30,
      help: "the most seconds to wait for each page to show its text",
    },
    {
      flag: "--expand",
      kind: "flag",
      help: "open collapsed FAQ answers before reading",
    },
  ],
};

const BOT_CHECK =
  /Just a moment|Security Verification|DataDome|captcha|Are you a robot/i;
export const NYT_LIMIT = 5; // The NYT shows a bot check after a longer run of pages.
// A Chrome child that has exited but not yet been reaped shows `ps` the command line "[chrome] <defunct>".
export const NOT_OWN =
  /--(?:remote-debugging-(?:port|pipe)|headless|enable-automation|user-data-dir|type)\b|<defunct>$/;
const ROW =
  /^( *)- \[(\d+)\] AX(\w+)(?: "((?:[^"\\]|\\.)*)")?(?: = "((?:[^"\\]|\\.)*)")?/gms;
// Windows' UI Automation tree names roles without AX, leaves some text rows unnumbered, and puts values in
// brackets, where a link's value is its URL. It hides table rows, so a table's cells print one per line.
const UIA_ROW =
  /^( *)- (?:\[(\d+)\] )?(\w+)(?: "((?:[^"\\]|\\.)*)")?([^\n]*)/gms;
const UIA_VALUE = /value="((?:[^"\\]|\\.)*)"/s;
const UIA_ROLES: Readonly<Record<string, string>> = {
  Hyperlink: "Link",
  Edit: "TextField",
  Table: "Group",
};
const TAB_STRIP = /^(?:Expand Tabs|Tab groups|Search tabs|New Tab)\b/; // Chrome's strip follows the page
const CELLS = new Set(["Cell", "ColumnHeader", "RowHeader"]);
const EXPAND_LIMIT = 40;
// Linux's AT-SPI tree names roles in lowercase words and puts a text row's text after '='. A heading's, link's,
// button's or image's name repeats the text inside it, and other containers, such as sections, carry U+FFFC
// placeholders or repeat their contents, so only the named roles and the text rows keep text.
const ATSPI_ROW =
  /^( *)- (?:\[(\d+)\] )?([a-z]+(?: [a-z]+)*)(?: "((?:[^"\\]|\\.)*)")?(?: = "((?:[^"\\]|\\.)*)")?/gms;
const ATSPI_ROLES: Readonly<Record<string, string>> = {
  "document web": "WebArea",
  heading: "Heading",
  link: "Link",
  static: "StaticText",
  image: "Image",
  button: "Button",
  "push button": "Button",
  table: "Table",
  "table row": "Row",
  "table cell": "Cell",
  "table column header": "ColumnHeader",
  "column header": "ColumnHeader",
  "table row header": "RowHeader",
  "row header": "RowHeader",
};
const ATSPI_NAMED = new Set(["Heading", "Link", "Button", "Image"]);
export const PLACEHOLDER = String.fromCodePoint(0xfffc); // the object replacement character
export const A11Y_FLAG = "--force-renderer-accessibility";
export const HIDDEN = "special:read-page"; // a Hyprland workspace no key shows

export class ReadPageError extends Schema.TaggedError<
  ReadPageError,
  { readonly brand: unique symbol }
>()("ReadPageError", { message: Schema.String }) {}

const fail = (message: string) => Effect.fail(new ReadPageError({ message }));

export type Json = Record<string, unknown>;
type ToolArgs = { readonly [key: string]: Schema.Json };
export type Env = Readonly<Record<string, string | undefined>>;

export interface Completed {
  readonly returncode: number;
  readonly stdout: string;
  readonly stderr: string;
}

export interface DaemonProcess {
  // The exit status, or null while it runs, as Popen.poll gave it.
  readonly poll: () => number | null;
  readonly terminate: () => void;
  readonly kill: () => void;
  // Whether it exited within the seconds.
  readonly wait: (seconds: number) => Effect.Effect<boolean>;
}

export interface Serve {
  readonly process: DaemonProcess;
  readonly socket: string;
  readonly folder: string;
}

// What the script reads from and starts on the machine, so a test can stand in for each.
export class ReadPageSystem extends Context.Service<
  ReadPageSystem,
  {
    readonly platform: string;
    readonly environment: Env;
    readonly uid: () => number;
    readonly which: (name: string) => string | null;
    // subprocess.run with captured text output: input on stdin, env in place of the script's, a time limit.
    readonly run: (
      argv: ReadonlyArray<string>,
      options: {
        readonly input?: string;
        readonly env?: Env;
        readonly cwd?: string;
        readonly timeout: number;
      },
    ) => Effect.Effect<Completed, ReadPageError>;
    // A process in a session of its own with no stdin and both streams in the log file.
    readonly spawnDaemon: (
      argv: ReadonlyArray<string>,
      options: { readonly env: Env; readonly log: string },
    ) => Effect.Effect<DaemonProcess, ReadPageError>;
    readonly makeTempDir: (
      prefix: string,
    ) => Effect.Effect<string, ReadPageError>;
    // The path of another script of this skill, such as chrome_keyring, beside this one.
    readonly script: (name: string) => string;
  }
>()(
  "agent-dotfiles/packages/skills/src/browser-and-computer-use/scripts/read_page/ReadPageSystem",
) {}

const describe = (error: unknown) =>
  error instanceof Error ? error.message : String(error);

// The command line as Python's subprocess wrote it in an error.
const commandText = (argv: ReadonlyArray<string>) =>
  `[${argv.map((part) => pyRepr(part)).join(", ")}]`;

export const systemLayer = Layer.effect(
  ReadPageSystem,
  Effect.gen(function* () {
    const runner = yield* CommandRunner;
    const extension = import.meta.path.endsWith(".ts") ? ".ts" : ".mjs";
    const here = import.meta.dir;
    return ReadPageSystem.of({
      platform: process.platform,
      environment: { ...process.env },
      uid: () => (typeof process.getuid === "function" ? process.getuid() : 0),
      which: (name) => Bun.which(name),
      run: (argv, options) =>
        runner
          .run({
            cmd: argv,
            stdin: options.input,
            env: options.env,
            cwd: options.cwd,
          })
          .pipe(
            Effect.map((result): Completed => ({
              returncode: result.exitCode,
              stdout: result.stdout,
              stderr: result.stderr,
            })),
            Effect.mapError(
              (error) => new ReadPageError({ message: error.message }),
            ),
            Effect.timeoutOrElse({
              duration: Duration.seconds(options.timeout),
              orElse: () =>
                fail(
                  `Command '${commandText(argv)}' timed out after ${String(options.timeout)} seconds`,
                ),
            }),
          ),
      spawnDaemon: (argv, options) =>
        Effect.try({
          try: (): DaemonProcess => {
            const log = fs.openSync(options.log, "w");
            try {
              const child = Bun.spawn([...argv], {
                env: options.env,
                stdin: "ignore",
                stdout: log,
                stderr: log,
                detached: true,
              });
              return {
                poll: () =>
                  child.exitCode ?? (child.signalCode === null ? null : -1),
                terminate: () => {
                  child.kill("SIGTERM");
                },
                kill: () => {
                  child.kill("SIGKILL");
                },
                wait: (seconds) =>
                  Effect.promise(() => child.exited).pipe(
                    Effect.timeoutOption(Duration.seconds(seconds)),
                    Effect.map(Option.isSome),
                  ),
              };
            } finally {
              fs.closeSync(log);
            }
          },
          catch: (error) => new ReadPageError({ message: describe(error) }),
        }),
      makeTempDir: (prefix) =>
        Effect.try({
          try: () => fs.mkdtempSync(path.join(os.tmpdir(), prefix)),
          catch: (error) => new ReadPageError({ message: describe(error) }),
        }),
      script: (name) => path.join(here, `${name}${extension}`),
    });
  }),
);

const sleep = (seconds: number) =>
  Effect.sleep(Duration.millis(seconds * 1000));

// time.monotonic()
export const monotonic = Effect.map(
  Clock.monotonicTimeNanos,
  (nanos) => Number(nanos) / 1e9,
);

const tokenHex = (bytes: number) =>
  Effect.map(
    Effect.forEach(
      Array.from({ length: bytes }),
      () => Random.nextIntBetween(0, 256),
      {
        concurrency: 1,
      },
    ),
    (values) =>
      values.map((value) => value.toString(16).padStart(2, "0")).join(""),
  );

// Runs cleanup after body, also when body fails or is stopped, and lets an error of cleanup replace body's, as a
// Python finally block did.
const tryFinally = <A, E, R, E2, R2>(
  body: Effect.Effect<A, E, R>,
  cleanup: Effect.Effect<unknown, E2, R2>,
) =>
  Effect.uninterruptibleMask((restore) =>
    Effect.gen(function* () {
      const exit = yield* Effect.exit(restore(body));
      yield* cleanup;
      return yield* exit;
    }),
  );

// A JSON field as text, with the fallback for a missing or null one, where Python would have met None.
const str = (value: unknown, fallback = "") =>
  value === undefined || value === null ? fallback : pyStr(value);

export interface Driver {
  readonly command: string;
  readonly session: string;
  socket: string | undefined;
  readonly uia: boolean; // cua-driver.exe on WSL drives Windows
  call: (
    tool: string,
    args?: ToolArgs,
  ) => Effect.Effect<Json, ReadPageError, ReadPageSystem>;
  // Chrome's windows without its popups. Windows reports a minimized window 20 high; it still reads.
  windows: (
    pid: number,
  ) => Effect.Effect<Map<number, string>, ReadPageError, ReadPageSystem>;
  tree: (
    pid: number,
    window: number,
    args?: ToolArgs,
  ) => Effect.Effect<Json, ReadPageError, ReadPageSystem>;
}

// What a call the driver refused says: its code, then its text. The driver puts both at the top of its answer or
// under "refusal", and the whole answer stands in where it has no text.
const refusalText = (data: unknown) => {
  const refused = field(data, "refusal");
  const details = Predicate.isObject(refused) ? refused : data;
  const code = str(field(details, "code") ?? field(details, "error"));
  const text =
    str(field(details, "message") ?? field(details, "detail")) ||
    head(JSON.stringify(data), 1000);
  return code === "" ? text : `${code}: ${text}`;
};

export const makeDriver = (
  command: string,
  session: string,
  socket?: string,
  platform: string = process.platform,
): Driver => {
  const driver: Driver = {
    command,
    session,
    socket,
    uia: platform === "win32" || command.endsWith(".exe"),
    call: (tool, args = {}) =>
      Effect.gen(function* () {
        const system = yield* ReadPageSystem;
        const options =
          driver.socket === undefined ? [] : ["--socket", driver.socket];
        const result = yield* system.run([command, "call", ...options, tool], {
          input: jsonText({ session, ...args }),
          timeout: 180,
        });
        const parsed = parseJson(result.stdout, true);
        if (Option.isNone(parsed)) {
          const said = tail(pyStrip(result.stdout + result.stderr), 400);
          return yield* fail(
            `${tool}: ${said || `cua-driver printed nothing and exited ${String(result.returncode)}`}`,
          );
        }
        const data = parsed.value;
        if (
          result.returncode !== 0 ||
          truthy(field(data, "refusal")) ||
          truthy(field(data, "error"))
        ) {
          return yield* fail(`${tool}: ${refusalText(data)}`);
        }
        return Predicate.isObject(data) && !Array.isArray(data)
          ? Object.fromEntries(Object.entries(data))
          : {};
      }),
    windows: (pid) =>
      Effect.map(driver.call("list_windows", { pid }), (data) => {
        const found = new Map<number, string>();
        const windows = field(data, "windows");
        for (const window of Array.isArray(windows) ? windows : []) {
          const height = field(field(window, "bounds"), "height") ?? 0;
          if (
            (Predicate.isNumber(height) && height > 200) ||
            truthy(field(window, "minimized"))
          ) {
            found.set(
              Number(field(window, "window_id")),
              str(field(window, "title")),
            );
          }
        }
        return found;
      }),
    tree: (pid, window, args = {}) =>
      driver.call("get_window_state", {
        pid,
        window_id: window,
        include_screenshot: false,
        max_elements: 6000,
        timeout_ms: 15000,
        ...args,
      }),
  };
  return driver;
};

const markdown = (data: Json) => str(field(data, "tree_markdown"));

export interface Client {
  readonly address: string;
  readonly pid: number;
  readonly class?: string;
  readonly [key: string]: unknown;
}

// The Hyprland desktop, as the Omarchy laptop runs it, reached from a shell without the desktop's environment,
// such as a scheduled job's, through `hyprctl`, which finds the session without it.
export interface Desktop {
  readonly env: Env;
  why: string;
  note: string;
  // Runs body once no other run holds the lock, because two runs share the one window rule and each takes the
  // first new Chrome window it sees. It says so on stderr when it has to wait.
  withLock: <A, E, R>(
    body: Effect.Effect<A, E, R>,
  ) => Effect.Effect<A, E | ReadPageError, R | Stdio | ProcessLock>;
  hyprctl: (
    ...args: ReadonlyArray<string>
  ) => Effect.Effect<string, ReadPageError, ReadPageSystem>;
  windows: Effect.Effect<Map<number, Client>, ReadPageError, ReadPageSystem>;
  // Fails when the running Hyprland refuses one of WINDOW_COMMANDS, and changes no window.
  checkCommands: Effect.Effect<void, ReadPageError, ReadPageSystem>;
  open: (
    profile: string,
    url: string,
    wait?: number,
  ) => Effect.Effect<readonly [number, number], ReadPageError, ReadPageSystem>;
  atspi: (
    pid: number,
    ...args: ReadonlyArray<string>
  ) => Effect.Effect<Completed, ReadPageError, ReadPageSystem>;
  accessible: (
    pid: number,
  ) => Effect.Effect<boolean, ReadPageError, ReadPageSystem>;
  address: (
    pid: number,
    title: string,
  ) => Effect.Effect<string, ReadPageError, ReadPageSystem>;
  waitForAddress: (
    driver: Driver,
    pid: number,
    window: number,
    deadline: number,
  ) => Effect.Effect<string, ReadPageError, ReadPageSystem>;
  close: (
    pid: number,
    window: number,
  ) => Effect.Effect<void, ReadPageError, ReadPageSystem>;
  returnToActive: (
    pid: number,
    window: number,
  ) => Effect.Effect<void, ReadPageError, ReadPageSystem>;
}

// hyprctl clients -j by window address, or none for output that is no list of clients with hex addresses.
const clientsOf = (output: string): Option.Option<Map<number, Client>> => {
  const parsed = parseJson(output);
  if (Option.isNone(parsed) || !Array.isArray(parsed.value)) {
    return Option.none();
  }
  const clients = new Map<number, Client>();
  for (const client of parsed.value) {
    const address = field(client, "address");
    if (
      !Predicate.isString(address) ||
      !/^\s*(?:0x)?[0-9a-f]+\s*$/i.test(address)
    ) {
      return Option.none();
    }
    clients.set(Number.parseInt(address, 16), {
      ...Object.fromEntries(
        Object.entries(Predicate.isObject(client) ? client : {}),
      ),
      address,
      pid: Number(field(client, "pid")),
    });
  }
  return Option.some(clients);
};

// Every command on a window, as the Lua that `hyprctl dispatch` takes, by window address.
const WINDOW_COMMANDS = {
  keepRendering: (address: string) =>
    `hl.dsp.window.set_prop({ window = "address:${address}", prop = "render_unfocused", value = "1" })`,
  close: (address: string) =>
    `hl.dsp.window.close({ window = "address:${address}" })`,
  moveTo: (address: string, workspace: string) =>
    `hl.dsp.window.move({ workspace = "${workspace}", follow = false, window = "address:${address}" })`,
};

// shlex.quote
const quote = (part: string) =>
  part === ""
    ? "''"
    : /^[\w@%+=:,./-]+$/.test(part)
      ? part
      : `'${part.replaceAll("'", `'"'"'`)}'`;

// Raise with the tool's own error, unless it failed in the expected way.
const failed = (result: Completed, expected: string) =>
  result.returncode !== 0 && !result.stderr.includes(expected)
    ? fail(`atspi_do.mjs: ${tail(pyStrip(result.stdout + result.stderr), 300)}`)
    : Effect.void;

export const hyprland = (
  instance: { readonly instance: string; readonly wl_socket: string },
  environment: Env,
  uid: () => number,
): Desktop => {
  const runtime =
    environment["XDG_RUNTIME_DIR"] || `/run/user/${String(uid())}`;
  const env: Record<string, string | undefined> = {
    ...environment,
    XDG_RUNTIME_DIR: runtime,
    HYPRLAND_INSTANCE_SIGNATURE: instance.instance,
    WAYLAND_DISPLAY: instance.wl_socket,
    CUA_DRIVER_RS_ENABLE_WAYLAND: "1",
  };
  if (!("DBUS_SESSION_BUS_ADDRESS" in env)) {
    env["DBUS_SESSION_BUS_ADDRESS"] = `unix:path=${runtime}/bus`;
  }
  // With XWayland's display, cua-driver 0.84.0 refused clicks in Wayland windows on 2026-12-22.
  delete env["DISPLAY"];
  const desktop: Desktop = {
    env,
    why: "",
    note: "",
    withLock: (body) =>
      Effect.gen(function* () {
        const locks = yield* ProcessLock;
        const stdio = yield* Stdio;
        const file = path.join(
          env["XDG_RUNTIME_DIR"] ?? runtime,
          "read-page.lock",
        );
        let said = false;
        for (;;) {
          // The body's own outcome rides inside the lock's, so that only the lock's errors come out here.
          const attempt = yield* Effect.result(
            locks.withLock(file, Effect.exit(body)),
          );
          if (Result.isSuccess(attempt)) {
            return yield* attempt.success;
          }
          if (attempt.failure instanceof LockIoError) {
            return yield* fail(attempt.failure.message);
          }
          if (!said) {
            yield* stdio.err("read_page: waiting for another run to end\n");
            said = true;
          }
          yield* sleep(0.25);
        }
      }),
    hyprctl: (...args) =>
      Effect.gen(function* () {
        const system = yield* ReadPageSystem;
        const result = yield* system.run(["hyprctl", ...args], {
          env,
          timeout: 30,
        });
        if (result.returncode !== 0 || result.stdout.startsWith("error")) {
          return yield* fail(
            `hyprctl ${args[0] ?? ""}: ${tail(pyStrip(result.stdout + result.stderr), 300)}`,
          );
        }
        return result.stdout;
      }),
    windows: Effect.gen(function* () {
      const output = yield* desktop.hyprctl("clients", "-j");
      const clients = clientsOf(output);
      if (Option.isNone(clients)) {
        return yield* fail(`hyprctl clients: ${tail(pyStrip(output), 300)}`);
      }
      return clients.value;
    }),
    // A Hyprland update can change these commands, and a refused one leaves the window open. Each of them only
    // builds a command here, and Hyprland 0.57.2 builds none for an unknown name or for a move it can't read.
    checkCommands: Effect.suspend(() =>
      desktop.hyprctl(
        "eval",
        [
          WINDOW_COMMANDS.keepRendering("0x0"),
          WINDOW_COMMANDS.close("0x0"),
          WINDOW_COMMANDS.moveTo("0x0", "1"),
        ]
          .map((command) => `assert(${command})`)
          .join("\n"),
      ),
    ).pipe(
      Effect.asVoid,
      Effect.mapError(
        (error) =>
          new ReadPageError({
            message: `this Hyprland refuses a window command of read_page, so no page was opened: ${error.message}`,
          }),
      ),
    ),
    // Open url in a new Chrome window on the hidden workspace and return (window, Chrome's pid). A window rule
    // for Chrome's class, on only until the window appears and at most a minute, keeps it off the user's screen
    // and focus and lets it render there; Chrome on a hidden workspace without it shows the page no tree. The
    // window keeps rendering through a property set on it alone.
    open: (profile, url, wait = 45) =>
      Effect.gen(function* () {
        const system = yield* ReadPageSystem;
        const chrome =
          system.which("google-chrome-stable") ?? system.which("google-chrome");
        if (chrome === null) {
          return yield* fail("google-chrome-stable is not installed");
        }
        const command = [
          "env",
          "ACCESSIBILITY_ENABLED=1",
          chrome,
          `--profile-directory=${profile}`,
          A11Y_FLAG,
          "--new-window",
          url,
        ]
          .map(quote)
          .join(" ");
        if (command.includes("]==]")) {
          return yield* fail(`cannot pass this address to Hyprland: ${url}`);
        }
        const before = new Set((yield* desktop.windows).keys());
        // One rule, by name, serves every run; the generation stops an earlier run's timer turning off a later one.
        const generation = yield* tokenHex(4);
        const off = `if READ_PAGE_GENERATION == "${generation}" then READ_PAGE_RULE:set_enabled(false) end`;
        yield* desktop.hyprctl(
          "eval",
          `
            READ_PAGE_GENERATION = "${generation}"
            READ_PAGE_RULE = hl.window_rule({ name = "read-page", match = { class = "^google-chrome$" },
                workspace = "${HIDDEN} silent", no_initial_focus = true, render_unfocused = true })
            hl.timer(function() ${off} end, { type = "oneshot", timeout = 60000 })
            hl.exec_cmd([==[${command}]==])`,
        );
        const appear = Effect.gen(function* () {
          for (let attempt = 0; attempt < wait * 2; attempt += 1) {
            const fresh = [...(yield* desktop.windows).entries()].filter(
              ([address, client]) =>
                !before.has(address) && client.class === "google-chrome",
            );
            const [only] = fresh;
            if (fresh.length === 1 && only !== undefined) {
              const [window, client] = only;
              // Without this, a run's later windows stopped loading once the rule went off and read 0
              // characters or a header only, in 4 of 4 runs on the Omarchy laptop on 14 November 2026; with
              // it they read in full in 4 of 4.
              const set = yield* Effect.result(
                desktop.hyprctl(
                  "dispatch",
                  WINDOW_COMMANDS.keepRendering(client.address),
                ),
              );
              if (Result.isFailure(set)) {
                const closing = yield* Effect.result(
                  desktop.hyprctl(
                    "dispatch",
                    WINDOW_COMMANDS.close(client.address),
                  ),
                );
                if (Result.isFailure(closing)) {
                  return yield* fail(
                    `${set.failure.message}; closing window address:${client.address} also failed: ${closing.failure.message}; ask the user to close it`,
                  );
                }
                return yield* set.failure;
              }
              return [window, client.pid] as const;
            }
            if (fresh.length > 0) {
              // A Chrome restoring its last session opens several, and its own can't be told apart.
              return yield* fail(
                `${String(fresh.length)} Chrome windows opened at once and wait on the hidden workspace ` +
                  `${HIDDEN}; tell the user, who can show it with Hyprland's toggle_special`,
              );
            }
            yield* sleep(0.5);
          }
          return yield* fail("no new Chrome window appeared");
        });
        return yield* tryFinally(appear, desktop.hyprctl("eval", off));
      }),
    // Run atspi_do.mjs on Chrome's AT-SPI tree.
    atspi: (pid, ...args) =>
      Effect.gen(function* () {
        const system = yield* ReadPageSystem;
        return yield* system
          .run(
            [
              ...bunScript(system.script("atspi_do")),
              "--pid",
              String(pid),
              ...args,
            ],
            {
              env,
              timeout: 120,
            },
          )
          .pipe(
            Effect.mapError(
              (error) =>
                new ReadPageError({
                  message: `atspi_do.mjs could not run: ${error.message}`,
                }),
            ),
          );
      }),
    // Whether this Chrome shows its windows to accessibility tools. Chrome joins only when, as it starts,
    // ACCESSIBILITY_ENABLED=1 is in its environment or the desktop's AT-SPI IsEnabled is on, and every cua-driver
    // exit turns IsEnabled off (tested on the Omarchy laptop on 14 November 2026).
    accessible: (pid) =>
      Effect.gen(function* () {
        const result = yield* desktop.atspi(
          pid,
          "--role",
          "^application$",
          "--name",
          "",
          "--limit",
          "1",
        );
        yield* failed(result, "no accessible application");
        return result.returncode === 0;
      }),
    // The address of the page in the window with this title, from its AT-SPI document, because the address bar
    // there has no value. Windows with the same title, such as the user's own copy of a front page, give one
    // address when all show one site, and note says so. Otherwise '', with the reason in why.
    address: (pid, title) =>
      Effect.gen(function* () {
        desktop.note = "";
        if (title === "") {
          desktop.why = "the window has no title";
          return "";
        }
        const result = yield* desktop.atspi(
          pid,
          "--frame",
          title,
          "--role",
          "^document web$",
          "--name",
          "",
          "--skip-documents",
          "--uri",
        );
        yield* failed(result, "expected one frame");
        const found = splitLines(result.stdout)
          .filter((line) => line.startsWith("uri="))
          .map((line) => line.slice(4));
        const [first] = found;
        if (
          first !== undefined &&
          found.every((other) => sameSite(first, other))
        ) {
          desktop.note =
            found.length > 1
              ? ` (one of ${String(found.length)} windows with this title)`
              : "";
          return first;
        }
        desktop.why =
          found.length > 1
            ? `${String(found.length)} windows titled ${pyRepr(title)} show different sites`
            : result.returncode !== 0
              ? `no window titled ${pyRepr(title)} in the accessibility tree`
              : "its page has no address yet";
        return "";
      }),
    // The page's address, read again every 2 seconds while the page has none until the deadline, because a page
    // in a Chrome that the script has just started takes a while: The Economist's had none at 7 seconds and had
    // one at 10 on the Omarchy laptop on 14 November 2026.
    waitForAddress: (driver, pid, window, deadline) =>
      Effect.gen(function* () {
        for (;;) {
          const shown = yield* desktop.address(
            pid,
            (yield* driver.windows(pid)).get(window) ?? "",
          );
          if (shown !== "" || (yield* monotonic) >= deadline) {
            return shown;
          }
          yield* sleep(2);
        }
      }),
    close: (pid, window) =>
      Effect.gen(function* () {
        const client = (yield* desktop.windows).get(window);
        if (client === undefined) {
          return;
        }
        if (client.pid !== pid) {
          return yield* fail(
            `window ${String(window)} is no longer Chrome ${String(pid)}'s; ask the user to close it`,
          );
        }
        yield* desktop.hyprctl(
          "dispatch",
          WINDOW_COMMANDS.close(client.address),
        );
      }),
    // Move an unverified window off the hidden workspace onto the active workspace instead of closing it.
    returnToActive: (pid, window) =>
      Effect.gen(function* () {
        const client = (yield* desktop.windows).get(window);
        if (client === undefined || client.pid !== pid) {
          return;
        }
        const output = yield* desktop.hyprctl("activeworkspace", "-j");
        const workspace = Option.match(parseJson(output), {
          onNone: () => undefined,
          onSome: (parsed) => field(parsed, "id"),
        });
        if (workspace === undefined) {
          return yield* fail(
            `hyprctl activeworkspace: ${tail(pyStrip(output), 300)}`,
          );
        }
        yield* desktop.hyprctl(
          "dispatch",
          WINDOW_COMMANDS.moveTo(client.address, pyStr(workspace)),
        );
      }),
  };
  return desktop;
};

// The running Hyprland session, or null off Linux, without Hyprland, or with cua-driver.exe on WSL.
export const findDesktop = Effect.gen(function* () {
  const system = yield* ReadPageSystem;
  if (
    !system.platform.startsWith("linux") ||
    system.which("hyprctl") === null
  ) {
    return null;
  }
  const result = yield* system.run(["hyprctl", "instances", "-j"], {
    timeout: 30,
  });
  const broken = fail(
    `hyprctl instances: ${tail(pyStrip(result.stdout + result.stderr), 300)}`,
  );
  if (result.returncode !== 0) {
    return yield* broken;
  }
  const parsed = parseJson(result.stdout === "" ? "[]" : result.stdout);
  if (Option.isNone(parsed) || !Array.isArray(parsed.value)) {
    return yield* broken;
  }
  const listed: ReadonlyArray<unknown> = parsed.value;
  let found = listed.map((item) => ({
    instance: str(field(item, "instance")),
    wl_socket: str(field(item, "wl_socket")),
  }));
  if (found.length > 1) {
    found = found.filter(
      (item) =>
        item.instance === system.environment["HYPRLAND_INSTANCE_SIGNATURE"],
    );
    if (found.length !== 1) {
      return yield* fail(
        "several Hyprland sessions run; set HYPRLAND_INSTANCE_SIGNATURE to the desktop one",
      );
    }
  }
  const [only] = found;
  return only === undefined
    ? null
    : hyprland(only, system.environment, system.uid);
});

// A process's command line, or '' when it can't be read. cua-driver.exe on WSL reports Windows processes.
export const commandLine = (pid: number, cua: string) =>
  Effect.gen(function* () {
    const system = yield* ReadPageSystem;
    const argv =
      system.platform === "win32" || cua.endsWith(".exe")
        ? [
            "powershell.exe",
            "-NoProfile",
            "-NonInteractive",
            "-Command",
            `(Get-CimInstance Win32_Process -Filter "ProcessId=${String(Math.trunc(pid))}").CommandLine`,
          ]
        : ["ps", "-o", "command=", "-p", String(Math.trunc(pid))];
    const result = yield* Effect.result(system.run(argv, { timeout: 30 }));
    return Result.isSuccess(result) ? pyStrip(result.success.stdout) : "";
  });

// The user's own Chrome. Automation, such as agent-browser, starts Chrome with DevTools, headless or with a
// profile folder of its own, and Chrome's helper processes carry --type; skip all of those. On a Hyprland desktop,
// null when it isn't running, so that the first window starts it.
export const chrome = (driver: Driver, desktop: Desktop | null) =>
  Effect.gen(function* () {
    const parts = yield* ReadPageParts;
    const listed = field(yield* driver.call("list_apps"), "apps");
    const apps = (Array.isArray(listed) ? listed : []).filter(
      (app) =>
        truthy(field(app, "pid")) &&
        truthy(field(app, "running") ?? true) &&
        (field(app, "bundle_id") === "com.google.Chrome" ||
          ["Google Chrome", "chrome", "chrome.exe"].includes(
            str(field(app, "name")),
          )),
    );
    const pids = apps.map((app) => Number(field(app, "pid")));
    const lines = new Map<number, string>();
    for (const pid of pids) {
      lines.set(pid, yield* parts.commandLine(pid, driver.command));
    }
    const line = (pid: number) => lines.get(pid) ?? "";
    let own = pids.filter(
      (pid) => line(pid) !== "" && !NOT_OWN.test(line(pid)),
    );
    const [first] = pids;
    if (
      own.length === 0 &&
      pids.length === 1 &&
      first !== undefined &&
      line(first) === ""
    ) {
      own = pids; // the only Chrome, and its command line can't be read
    }
    if (desktop !== null && own.length === 0) {
      return null;
    }
    if (pids.length === 0) {
      return yield* fail(
        "Google Chrome is not running; start it, then run this again",
      );
    }
    const [mine] = own;
    if (own.length !== 1 || mine === undefined) {
      const found = pids
        .filter((pid) => !line(pid).includes("--type=")) // Chrome's helpers, one per tab and service
        .map(
          (pid) =>
            `pid ${String(pid)}: ${head(line(pid), 80) || "command line unreadable"}`,
        )
        .join("; ");
      return yield* fail(
        `can't tell which Chrome is the user's own (${found})`,
      );
    }
    if (desktop !== null && !(yield* desktop.accessible(mine))) {
      return yield* fail(
        "the user's Chrome started without accessibility, so its pages can't be read; ask the user " +
          `to quit it, or to start it with ACCESSIBILITY_ENABLED=1 and ${A11Y_FLAG}`,
      );
    }
    return mine;
  });

// Why this run must not start the user's Chrome, or '' when it may: Chrome started while the keyring is locked
// deletes the cookies it can't decrypt.
export const keyringRefusal = (env: Env) =>
  Effect.gen(function* () {
    const system = yield* ReadPageSystem;
    const name = "chrome_keyring.mjs";
    const script = system.script("chrome_keyring");
    // From the check's own folder, so that no file in the folder read_page started in reaches it.
    const check = yield* Effect.result(
      system.run([...bunScript(script), "check"], {
        env,
        cwd: path.dirname(script),
        timeout: 60,
      }),
    );
    if (Result.isFailure(check)) {
      return `${name} check could not run (${check.failure.message}), so Chrome was not started`;
    }
    return check.success.returncode === 0
      ? ""
      : pyStrip(check.success.stderr) ||
          `${name} check exited ${String(check.success.returncode)}`;
  });

// Start a cua-driver daemon of its own with the desktop's environment. The agents' own driver servers may have
// started without it, and a scheduled job's shell has none.
export const daemon = (command: string, desktop: Desktop) =>
  Effect.gen(function* () {
    const system = yield* ReadPageSystem;
    const parts = yield* ReadPageParts;
    const folder = yield* system.makeTempDir("read-page."); // short, because a Unix socket path must stay short
    const socket = path.join(folder, "s");
    const log = path.join(folder, "serve.log");
    const started = yield* system.spawnDaemon(
      [
        command,
        "serve",
        "--socket",
        socket,
        "--pid-file",
        path.join(folder, "pid"),
        "--no-overlay",
        "--grant",
        "existing-profile",
      ],
      { env: desktop.env, log },
    );
    const serve: Serve = { process: started, socket, folder };
    // A stop while it starts, such as a stop signal's, still stops the daemon, before main() holds it.
    yield* Effect.gen(function* () {
      for (let attempt = 0; attempt < 60; attempt += 1) {
        if (fs.existsSync(socket) || started.poll() !== null) {
          break;
        }
        yield* sleep(0.25);
      }
    }).pipe(Effect.onError(() => parts.stopDaemon(serve)));
    if (!fs.existsSync(socket)) {
      const said = yield* Effect.try({
        try: () => tail(pyStrip(fs.readFileSync(log, "utf8")), 300),
        catch: () => "",
      }).pipe(Effect.orElseSucceed(() => ""));
      yield* parts.stopDaemon(serve);
      return yield* fail(
        `cua-driver serve did not start: ${said || "it printed nothing"}`,
      );
    }
    return serve;
  });

export const stopDaemon = (serve: Serve) =>
  Effect.gen(function* () {
    serve.process.terminate();
    if (!(yield* serve.process.wait(10))) {
      serve.process.kill();
      yield* serve.process.wait(10);
    }
    fs.rmSync(serve.folder, { recursive: true, force: true });
  });

export const openWindow = (
  driver: Driver,
  pid: number,
  profile: string,
  url: string,
) =>
  Effect.gen(function* () {
    const system = yield* ReadPageSystem;
    const before = new Set((yield* driver.windows(pid)).keys());
    let target: Json;
    if (driver.uia) {
      // Windows drops the arguments of a launch by name, so launch the installed chrome.exe by its path.
      const listed = field(yield* driver.call("list_apps"), "apps");
      const found = (Array.isArray(listed) ? listed : [])
        .filter(
          (app) =>
            field(app, "name") === "Google Chrome" &&
            str(field(app, "bundle_id")).toLowerCase().endsWith("chrome.exe"),
        )
        .map((app) => field(app, "bundle_id"));
      if (found.length === 0) {
        return yield* fail("cua-driver lists no installed Google Chrome");
      }
      target = { path: found[0] };
    } else if (system.platform === "darwin") {
      target = { bundle_id: "com.google.Chrome" };
    } else {
      target = { name: "Google Chrome" };
    }
    yield* driver.call("launch_app", {
      ...target,
      creates_new_application_instance: true,
      additional_arguments: [
        `--profile-directory=${profile}`,
        "--new-window",
        url,
      ],
    });
    for (let attempt = 0; attempt < 30; attempt += 1) {
      const fresh = [...(yield* driver.windows(pid)).keys()].filter(
        (window) => !before.has(window),
      );
      const [only] = fresh;
      if (fresh.length === 1 && only !== undefined) {
        return only;
      }
      yield* sleep(1);
    }
    return yield* fail("no new Chrome window appeared");
  });

// The window's tree once its page shows text and that text has stopped growing, read again every 2 seconds
// until the deadline, when it returns the last read. Chrome on Windows builds a page's tree only once a tool asks
// for it: on 18 November 2026 a loaded page in a Chrome just started read empty at 1, 7 and 20 seconds and in
// full a second later. A page's scripts can still be adding text: on the Omarchy laptop on 14 November 2026 the
// FT's page had half its text when its address first showed. Text equal to `before`, the page the window showed
// before this one was asked for, counts as none.
export const settledTree = (
  driver: Driver,
  pid: number,
  window: number,
  deadline: number,
  before = "",
) =>
  Effect.gen(function* () {
    let data: Json = {};
    let size = 0;
    for (;;) {
      const again = yield* driver.tree(pid, window);
      const text = pageText(markdown(again));
      const grown = text === before ? 0 : Array.from(text).length;
      if (size > 0 && grown <= size) {
        return data;
      }
      data = again;
      size = grown;
      if ((yield* monotonic) >= deadline) {
        return data;
      }
      yield* sleep(2);
    }
  });

const ADDRESS_BAR =
  /\[(\d+)\] (?:AXTextField|Edit) "Address and search bar"(?: = "((?:[^"\\]|\\.)*)"|[^\n]*?value="((?:[^"\\]|\\.)*)")?/s;

export const addressBar = (driver: Driver, pid: number, window: number) =>
  Effect.gen(function* () {
    const data = yield* driver.tree(pid, window, {
      query: "Address and search bar",
      max_elements: 60,
    });
    const found = ADDRESS_BAR.exec(markdown(data));
    if (found === null) {
      return yield* fail(
        "the window has no address bar in its accessibility tree",
      );
    }
    return [
      `${str(field(data, "snapshot_id"))}:${found[1] ?? ""}`,
      found[2] || found[3] || "",
    ] as const;
  });

export const load = (
  driver: Driver,
  pid: number,
  window: number,
  url: string,
) =>
  Effect.gen(function* () {
    const parts = yield* ReadPageParts;
    const [token] = yield* parts.addressBar(driver, pid, window);
    yield* driver.call("set_value", {
      pid,
      window_id: window,
      element_token: token,
      value: url,
    });
    yield* driver.call("press_key", {
      pid,
      window_id: window,
      element_token: token,
      key: "return",
    });
  });

// urlsplit(url).hostname
const hostname = (url: string) => {
  const cleaned = url
    .replace(/[\t\r\n]/g, "")
    // oxlint-disable-next-line no-control-regex -- urlsplit strips the C0 controls and spaces before a URL
    .replace(/^[\u0000- ]+/, "");
  let rest = cleaned;
  const colon = rest.indexOf(":");
  if (colon > 0 && /^[A-Za-z][A-Za-z0-9+.-]*$/.test(rest.slice(0, colon))) {
    rest = rest.slice(colon + 1);
  }
  if (!rest.startsWith("//")) {
    return "";
  }
  const netloc = rest.slice(2).split(/[/?#]/)[0] ?? "";
  const hostPart = netloc.slice(netloc.lastIndexOf("@") + 1);
  const bracketed = /^\[([^\]]*)\]/.exec(hostPart);
  const name =
    bracketed === null ? (hostPart.split(":")[0] ?? "") : (bracketed[1] ?? "");
  return name.toLowerCase();
};

export const host = (url: string) => {
  const name = hostname(url.includes("//") ? url : `//${url}`);
  return name.startsWith("www.") ? name.slice(4) : name;
};

export const sameSite = (wanted: string, shown: string) => {
  const a = host(wanted);
  const b = host(shown);
  return (
    a !== "" &&
    b !== "" &&
    (a === b || a.endsWith(`.${b}`) || b.endsWith(`.${a}`))
  );
};

const SIGN_IN =
  /(?:^|[./_-])(?:sign-?in|(?:service|interactive)?log-?in|sso|oauth2?|authorize)(?:[./_-]|$)/i;

// Whether the wanted page sent its visitor to sign in. Such a sign-in page names the wanted site in its query, to
// return there, such as Google's `continue=`. That also tells it apart from a sign-in page in a window of the user's.
export const isSignInFor = (wanted: string, shown: string) => {
  const page = (url: string) =>
    URL.parse(/^[a-z][a-z0-9+.-]*:\/\//i.test(url) ? url : `https://${url}`);
  const signIn = (url: URL | null) =>
    url !== null && SIGN_IN.test(`${url.hostname}${url.pathname}`);
  const found = page(shown);
  return (
    found !== null &&
    signIn(found) &&
    !signIn(page(wanted)) &&
    [...found.searchParams.values()].some(
      (value) => /^https?:\/\//i.test(value) && sameSite(wanted, value),
    )
  );
};

type Row = readonly [
  depth: number,
  index: string | undefined,
  role: string,
  text: string,
];

// rows() for a Windows tree, in its macOS role names. A link's text is its name, and list items and groups,
// which repeat their contents' names, keep no text of their own.
const uiaRows = (tree: string): Array<Row> =>
  [...tree.matchAll(UIA_ROW)].map((m) => {
    const name = pyStrip(m[4] ?? "");
    const value = UIA_VALUE.exec(m[5] ?? "");
    const raw = m[3] ?? "";
    const role =
      raw === "Document" && (m[5] ?? "").includes("id=RootWebArea")
        ? "WebArea"
        : (UIA_ROLES[raw] ?? raw);
    const text =
      role === "ListItem" || role === "Group"
        ? ""
        : role === "Link" || role === "WebArea"
          ? name
          : (value === null ? "" : pyStrip(value[1] ?? "")) || name;
    return [(m[1] ?? "").length, m[2], role, text] as const;
  });

// rows() for a Linux AT-SPI tree, in macOS role names, leaving out the rows inside a named heading, link,
// button or image, whose name already holds their text.
const atspiRows = (tree: string): Array<Row> => {
  const found: Array<Row> = [];
  let named: number | null = null;
  for (const m of tree.matchAll(ATSPI_ROW)) {
    const depth = (m[1] ?? "").length;
    if (named !== null && depth > named) {
      continue;
    }
    named = null;
    const raw = m[3] ?? "";
    const role = ATSPI_ROLES[raw] ?? raw;
    const name = pyStrip((m[4] ?? "").replaceAll(PLACEHOLDER, ""));
    const value = pyStrip((m[5] ?? "").replaceAll(PLACEHOLDER, ""));
    let text: string;
    if (ATSPI_NAMED.has(role)) {
      text = name || value;
      named = text === "" ? null : depth;
    } else {
      text = role === "WebArea" ? name : value;
    }
    found.push([depth, m[2], role, text]);
  }
  return found;
};

// (depth, index, role, text) for each numbered row of the page's web area; none when the tree has no web area,
// because the rest of the window is the user's browser, not the page.
export const rows = (tree: string): Array<Row> => {
  const found = /^ *- \[\d+\] AX/m.test(tree)
    ? [...tree.matchAll(ROW)].map((m): Row => [
        (m[1] ?? "").length,
        m[2],
        m[3] ?? "",
        pyStrip(m[5] || m[4] || ""),
      ])
    : /^ *- (?:\[\d+\] )?document web\b/m.test(tree)
      ? atspiRows(tree)
      : uiaRows(tree);
  const start = found.findIndex((row) => row[2] === "WebArea");
  if (start === -1) {
    return [];
  }
  const area = found[start]?.[0] ?? 0;
  const page: Array<Row> = [];
  for (const row of found.slice(start + 1)) {
    if (row[0] <= area || TAB_STRIP.test(row[3])) {
      break;
    }
    page.push(row);
  }
  return page;
};

const PREFIXES: Readonly<Record<string, string>> = {
  Heading: "# ",
  Image: "[image] ",
  Link: "[link] ",
};

export const pageText = (tree: string): string => {
  const lines: Array<string> = [];
  let table: number | null = null;
  let cells: Array<Array<string>> | null = null;
  const endRow = () => {
    if (cells !== null && cells.some((cell) => cell.length > 0)) {
      lines.push(
        cells
          .map((cell) => cell.map((text) => pySplit(text).join(" ")).join(" "))
          .join(" | "),
      );
    }
    cells = null;
  };
  for (const [depth, , role, found] of rows(tree)) {
    let text = found;
    if (role === "Image" && text.includes("\n")) {
      text = splitLines(text)[0] ?? "";
    }
    if (table !== null && depth <= table) {
      endRow();
      table = null;
    }
    if (role === "Table") {
      table = depth;
      continue;
    }
    if (table !== null) {
      if (role === "Row") {
        endRow();
        cells = [];
      } else if (CELLS.has(role)) {
        cells = cells ?? [];
        cells.push(text === "" ? [] : [text]);
      } else if (text !== "" && cells !== null && cells.length > 0) {
        cells.at(-1)?.push(text);
      }
      continue;
    }
    if (text !== "") {
      lines.push((PREFIXES[role] ?? "") + text);
    }
  }
  endRow();
  return lines.join("\n");
};

// Button labels ending in a question mark with no answer below them, as an FAQ accordion shows them.
export const collapsedQuestions = (tree: string): Array<string> => {
  const page = rows(tree);
  const questions: Array<string> = [];
  page.forEach(([depth, , role, text], index) => {
    if (role !== "Button" || !text.endsWith("?")) {
      return;
    }
    const following = page[index + 1];
    if (
      following === undefined ||
      following[0] < depth ||
      ["Button", "Heading", "Link"].includes(following[2])
    ) {
      questions.push(text);
    }
  });
  return questions.slice(0, EXPAND_LIMIT);
};

const escapeRegExp = (text: string) =>
  text.replace(/[\\^$.*+?()[\]{}|/-]/g, "\\$&");

export const expand = (
  driver: Driver,
  pid: number,
  window: number,
  questions: ReadonlyArray<string>,
) =>
  Effect.gen(function* () {
    for (const question of questions) {
      const data = yield* driver.tree(pid, window, {
        query: question,
        max_elements: 40,
      });
      const found = new RegExp(
        `\\[(\\d+)\\] (?:AXButton|Button|button|push button) "${escapeRegExp(question)}"`,
      ).exec(markdown(data));
      if (found !== null) {
        yield* driver.call("click", {
          pid,
          window_id: window,
          element_token: `${str(field(data, "snapshot_id"))}:${found[1] ?? ""}`,
        });
        yield* sleep(0.8);
      }
    }
  });

// Close only this window, while Chrome is behind the user's app. Chrome on Windows can open it minimized,
// where cua-driver refuses every click and key, so Windows asks the window itself to close through UI
// Automation, after checking that its handle still belongs to that Chrome. Elsewhere press the window's own
// close button: macOS leaves it unnamed, as the leftmost title-bar button; others name it Close.
export const close = (driver: Driver, pid: number, window: number) =>
  Effect.gen(function* () {
    const system = yield* ReadPageSystem;
    if (driver.uia) {
      const script =
        "Add-Type -AssemblyName UIAutomationClient, UIAutomationTypes; " +
        `$e = [Windows.Automation.AutomationElement]::FromHandle([IntPtr]${String(Math.trunc(window))}); ` +
        `if ($e.Current.ProcessId -ne ${String(Math.trunc(pid))}) { exit 3 }; ` +
        "$e.GetCurrentPattern([Windows.Automation.WindowPattern]::Pattern).Close()";
      const result = yield* system.run(
        ["powershell.exe", "-NoProfile", "-NonInteractive", "-Command", script],
        { timeout: 60 },
      );
      if (result.returncode !== 0) {
        return yield* fail(
          `window ${String(window)} did not close; ask the user to close it`,
        );
      }
      return;
    }
    const data = yield* driver.tree(pid, window, { tree_format: "elements" });
    const elements = field(data, "elements");
    const listed: ReadonlyArray<unknown> = Array.isArray(elements)
      ? elements
      : [];
    const buttons = listed.filter(
      (element) =>
        field(element, "depth") === 1 &&
        ["AXButton", "Button"].includes(str(field(element, "role"))),
    );
    // (e.get('title') or e.get('name') or '')
    const label = (element: unknown) => {
      const title = field(element, "title");
      const name = field(element, "name");
      return str(truthy(title) ? title : truthy(name) ? name : "");
    };
    const named = buttons.filter(
      (element) => label(element).toLowerCase() === "close",
    );
    const unnamed = buttons
      .filter(
        (element) =>
          !truthy(field(element, "title")) && !truthy(field(element, "name")),
      )
      .sort(
        (a, b) =>
          Number(field(field(a, "frame"), "x")) -
          Number(field(field(b, "frame"), "x")),
      );
    const [button] =
      named.length > 0 ? named : system.platform === "darwin" ? unnamed : [];
    if (button === undefined) {
      return yield* fail(
        `window ${String(window)} has no button named Close; ask the user to close it`,
      );
    }
    const token = field(button, "element_token");
    yield* driver.call("click", {
      pid,
      window_id: window,
      ...(Predicate.isString(token) ? { element_token: token } : {}),
    });
  });

// The parts of the script that main() and each other call through here, so that a test can stand in for one, as
// the Python tests patched the module's functions.
export interface Parts {
  readonly findDesktop: Effect.Effect<
    Desktop | null,
    ReadPageError,
    ReadPageSystem
  >;
  readonly makeDriver: (
    command: string,
    session: string,
    platform: string,
  ) => Driver;
  readonly chrome: typeof chrome;
  readonly keyringRefusal: typeof keyringRefusal;
  readonly daemon: typeof daemon;
  readonly stopDaemon: (
    serve: Serve,
  ) => Effect.Effect<void, never, ReadPageSystem>;
  readonly commandLine: typeof commandLine;
  readonly openWindow: typeof openWindow;
  readonly settledTree: typeof settledTree;
  readonly addressBar: typeof addressBar;
  readonly load: typeof load;
  readonly expand: typeof expand;
  readonly close: typeof close;
}

/**
 * The parts run on the machine itself, so each passes ReadPageSystem on to its caller, as the module's functions did.
 *
 * @effect-expect-leaking ReadPageSystem
 */
export class ReadPageParts extends Context.Service<ReadPageParts, Parts>()(
  "agent-dotfiles/packages/skills/src/browser-and-computer-use/scripts/read_page/ReadPageParts",
) {}

export const defaultParts: Parts = {
  findDesktop,
  makeDriver: (command, session, platform) =>
    makeDriver(command, session, undefined, platform),
  chrome,
  keyringRefusal,
  daemon,
  stopDaemon,
  commandLine,
  openWindow,
  settledTree,
  addressBar,
  load,
  expand,
  close,
};

const slugOf = (url: string) => {
  const lowered = url.toLowerCase();
  const split = lowered.indexOf("//");
  const rest = split === -1 ? lowered : lowered.slice(split + 2);
  return rest
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(-90);
};

export const main = (argv: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    const stdio = yield* Stdio;
    const system = yield* ReadPageSystem;
    const parts = yield* ReadPageParts;
    let parsed = parseArgs(SPEC, argv);
    if (
      parsed.kind === "parsed" &&
      listValue(parsed.values, "urls").filter((url) =>
        url.includes("nytimes.com"),
      ).length > NYT_LIMIT
    ) {
      parsed = usageError(
        SPEC,
        `read at most ${String(NYT_LIMIT)} NYT pages per session`,
      );
    }
    if (parsed.kind === "exit") {
      yield* stdio.out(parsed.stdout);
      yield* stdio.err(parsed.stderr);
      return parsed.code;
    }
    const urls = listValue(parsed.values, "urls");
    const profile = stringValue(parsed.values, "--profile") ?? "Default";
    const out = stringValue(parsed.values, "--out");
    // On a Linux desktop this script starts a driver of its own, while on macOS it needs the one that all agents share.
    const cua =
      stringValue(parsed.values, "--cua") ??
      (system.platform === "darwin"
        ? cuaCommand(system.platform, system.which)
        : "cua-driver");
    const wait = numberValue(parsed.values, "--wait");
    const expandFirst = flagValue(parsed.values, "--expand");
    const driver = parts.makeDriver(
      cua,
      `read-page-${yield* tokenHex(3)}`,
      system.platform,
    );
    let desktop: Desktop | null = null;
    let serve: Serve | null = null;
    let pid: number | null = null;
    let window: number | null = null;
    let windowOwned = false;
    let skipped = false;
    let empty = false;

    const pages = Effect.gen(function* () {
      if (pid === null) {
        const refusal =
          desktop === null ? "" : yield* parts.keyringRefusal(desktop.env);
        if (refusal !== "") {
          return yield* fail(refusal);
        }
      }
      for (const [index, url] of urls.entries()) {
        let before = "";
        if (window !== null && driver.uia && pid !== null) {
          // Windows refuses the address bar's Return key in the background, so each page gets a window.
          yield* parts.close(driver, pid, window);
          for (let attempt = 0; attempt < 10; attempt += 1) {
            if (!(yield* driver.windows(pid)).has(window)) {
              break;
            }
            yield* sleep(1);
          }
          window = null;
        }
        if (desktop !== null) {
          // Linux ignores the Return key in the background too. The next window opens before the last one
          // closes, so that a Chrome this run started stays running until the end.
          const previous = window;
          const previousOwned = windowOwned;
          const [opened, openedPid] = yield* desktop.open(profile, url);
          window = opened;
          windowOwned = false;
          pid = pid ?? openedPid; // when null, this run started Chrome
          if (
            openedPid !== pid ||
            NOT_OWN.test(yield* parts.commandLine(openedPid, cua))
          ) {
            yield* desktop.close(openedPid, opened);
            window = previous;
            windowOwned = previousOwned;
            return yield* fail(
              `the window opened in Chrome ${String(openedPid)}, not in the user's own Chrome`,
            );
          }
          if (previous !== null && previousOwned) {
            yield* desktop.close(pid, previous);
          } else if (previous !== null) {
            yield* desktop.returnToActive(pid, previous);
            yield* stdio.err(
              `read_page moved window ${pyHex(previous)} to the active workspace, because it never ` +
                "showed an address.\n",
            );
          }
        } else if (window === null) {
          window = yield* parts.openWindow(driver, pid ?? 0, profile, url);
        } else {
          // The window shows the last page until the new one replaces it.
          before = pageText(markdown(yield* driver.tree(pid ?? 0, window)));
          yield* parts.load(driver, pid ?? 0, window, url);
        }
        const current = window;
        const owner = pid ?? 0;
        const deadline = (yield* monotonic) + wait;
        let data: Json;
        let shown: string;
        if (desktop !== null) {
          // Once the page has an address it has loaded, so read its tree, then its address once more, in
          // case the page's own script sent it to another site meanwhile. A page that never showed an
          // address is skipped without that second wait.
          shown = yield* desktop.waitForAddress(
            driver,
            owner,
            current,
            deadline,
          );
          data = {};
          if (shown !== "") {
            if (sameSite(url, shown)) {
              windowOwned = true;
            }
            data = yield* parts.settledTree(driver, owner, current, deadline);
            shown = yield* desktop.waitForAddress(
              driver,
              owner,
              current,
              deadline,
            );
          }
        } else {
          data = yield* parts.settledTree(
            driver,
            owner,
            current,
            deadline,
            before,
          );
          shown = (yield* parts.addressBar(driver, owner, current))[1];
        }
        const title = (yield* driver.windows(owner)).get(current) ?? "";
        if (
          BOT_CHECK.test(`${title}\n${head(pageText(markdown(data)), 2000)}`)
        ) {
          yield* stdio.err(
            `Stopped at a bot check on ${url}; tell the user.\n`,
          );
          return 4;
        }
        if (isSignInFor(url, shown)) {
          windowOwned = true;
          yield* stdio.err(
            `Skipped ${url}: signed out; the window shows a sign-in page at ${host(shown)}.\n`,
          );
          skipped = true;
          continue;
        }
        if (!sameSite(url, shown)) {
          const why =
            desktop !== null && shown === "" ? ` (${desktop.why})` : "";
          if (desktop !== null && shown !== "" && !windowOwned) {
            const unowned = current;
            window = null;
            yield* desktop.returnToActive(owner, unowned);
            yield* stdio.err(
              `Stopped on ${url}: window ${pyHex(unowned)} showed ${shown}, not ` +
                "the requested site; moved it to the active workspace instead of closing it.\n",
            );
            return 3;
          }
          yield* stdio.err(
            `Skipped ${url}: the window shows ${shown || "no address"}${why}.\n`,
          );
          skipped = true;
          continue;
        }
        windowOwned = true;
        if (expandFirst) {
          const questions = collapsedQuestions(markdown(data));
          if (questions.length > 0) {
            yield* parts.expand(driver, owner, current, questions);
            data = yield* driver.tree(owner, current);
          }
        }
        const text = pageText(markdown(data));
        if (text === "") {
          yield* stdio.err(
            `${url}: no page text within --wait ${pyG(wait)} seconds; run it again with a longer wait, ` +
              `such as --wait ${pyG(wait * 2)}.\n`,
          );
          empty = true;
        }
        const note = desktop === null ? "" : desktop.note;
        const page = `URL: ${url}\nADDRESS: ${shown}${note}\nTITLE: ${title}\n\n${text}\n`;
        if (out !== undefined) {
          const file = path.join(
            out,
            `${String(index + 1).padStart(2, "0")}-${slugOf(url)}.txt`,
          );
          yield* Effect.try({
            try: () => {
              fs.mkdirSync(out, { recursive: true });
              fs.writeFileSync(file, page, "utf8");
            },
            catch: (error) => new ReadPageError({ message: describe(error) }),
          });
          yield* stdio.out(
            `${String(Array.from(text).length).padStart(7)} characters  ${url}\n`,
          );
        } else {
          yield* stdio.out(`${page}\n`);
        }
      }
      return skipped ? 5 : empty ? 6 : 0;
    });

    const run = Effect.gen(function* () {
      if (!driver.uia) {
        desktop = yield* parts.findDesktop;
      }
      const found = desktop;
      if (found === null) {
        pid = yield* parts.chrome(driver, null);
        return yield* pages;
      }
      return yield* found.withLock(
        Effect.gen(function* () {
          yield* found.checkCommands;
          serve = yield* parts.daemon(cua, found);
          driver.socket = serve.socket;
          pid = yield* parts.chrome(driver, found);
          return yield* pages;
        }),
      );
    });

    const cleanup = Effect.gen(function* () {
      const closing = window;
      if (closing !== null) {
        const closed = yield* Effect.result(
          desktop !== null
            ? desktop.close(pid ?? 0, closing)
            : parts.close(driver, pid ?? 0, closing),
        );
        if (Result.isFailure(closed)) {
          yield* stdio.err(
            `read_page could not close window ${String(closing)}: ${closed.failure.message}\n`,
          );
        }
      }
      const held: Serve | null = serve;
      if (held === null || held.process.poll() === null) {
        yield* Effect.ignore(driver.call("end_session"));
      }
      if (held !== null) {
        yield* parts.stopDaemon(held);
      }
    });

    return yield* run.pipe(
      Effect.catchTag("ReadPageError", (error) =>
        Effect.as(stdio.err(`read_page stopped: ${error.message}\n`), 3),
      ),
      Effect.ensuring(cleanup),
    );
  });

// The signal numbers in a hex mask of ignored signals, such as Linux's SigIgn line or macOS's ps sigignore.
export const ignoredSignals = (
  mask: string | undefined,
): ReadonlySet<number> => {
  const hex = mask?.trim().replace(/^0x/i, "");
  if (hex === undefined || !/^[0-9a-f]+$/i.test(hex)) {
    return new Set();
  }
  const bits = BigInt(`0x${hex}`);
  const ignored = new Set<number>();
  for (let signal = 1; signal <= 64; signal += 1) {
    if ((bits >> BigInt(signal - 1)) & 1n) {
      ignored.add(signal);
    }
  }
  return ignored;
};

// Runs main until it returns or a stop signal comes. A stop signal ends main through its cleanup, which closes
// its window and daemon, with the status 128 plus the signal's number; a signal the caller ignores stays ignored.
export const stoppable = <E, R>(
  program: Effect.Effect<number, E, R>,
  ignored: ReadonlySet<number>,
  listen: (name: "SIGTERM" | "SIGHUP", onSignal: () => void) => void,
) =>
  Effect.gen(function* () {
    const stopped = yield* Deferred.make<number>();
    for (const [name, number] of [
      ["SIGTERM", os.constants.signals.SIGTERM],
      ["SIGHUP", os.constants.signals.SIGHUP],
    ] as const) {
      if (number !== undefined && !ignored.has(number)) {
        listen(name, () => {
          Deferred.doneUnsafe(stopped, Exit.succeed(128 + number));
        });
      }
    }
    return yield* Effect.raceFirst(program, Deferred.await(stopped));
  });

// The mask of signals this process inherited as ignored, which Python read as SIG_IGN, or none where unknown.
export const inheritedMask = () => {
  try {
    if (process.platform === "linux") {
      const status = fs.readFileSync("/proc/self/status", "utf8");
      return /^SigIgn:\s*([0-9a-f]+)$/m.exec(status)?.[1];
    }
    if (process.platform === "darwin") {
      const ps = Bun.spawnSync([
        "ps",
        "-o",
        "sigignore=",
        "-p",
        String(process.pid),
      ]);
      return ps.exitCode === 0 ? ps.stdout.toString() : undefined;
    }
  } catch {
    // An unreadable mask leaves every stop signal handled.
  }
  return undefined;
};

if (import.meta.main) {
  runScript(
    stoppable(
      main(process.argv.slice(2)),
      ignoredSignals(inheritedMask()),
      (name, onSignal) => {
        process.on(name, onSignal);
      },
    ).pipe(
      Effect.provideService(ReadPageParts, defaultParts),
      Effect.provide(
        Layer.merge(
          Layer.provide(systemLayer, CommandRunner.layer),
          ProcessLock.layer,
        ),
      ),
    ),
  );
}
