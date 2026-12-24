import * as path from "node:path";
import {
  Deferred,
  Duration,
  Effect,
  FileSystem,
  Option,
  Schedule,
  Schema,
} from "effect";
import { FetchHttpClient, HttpClient } from "effect/http";
import { CdpClient } from "@dotfiles/platform";
import type { CdpError, CdpSession } from "@dotfiles/platform";
import { Stdio } from "../../lib/cli.ts";
import { failStart, findProgram, Processes } from "../../lib/processes.ts";
import { onSignals, signalNumber } from "../../lib/signals.ts";
import { startScript } from "../../lib/start.ts";
import type { Environment } from "../../lib/start.ts";
import { systemWords } from "../../lib/system-words.ts";
import {
  listValue,
  numberValue,
  parseArgs,
  stringValue,
  usageError,
} from "../lib/page-argparse.ts";
import type { ParserSpec } from "../lib/page-argparse.ts";

export const PAGE_LIMIT = 10;

export const SPEC: ParserSpec = {
  prog: "plain_page.mjs",
  description: `Read public pages that turn agent-browser away, in a Google Chrome started the ordinary way.

It starts Chrome with an empty profile of its own, loads each address in turn, prints the page's text, closes that
Chrome and deletes the profile. Nobody is signed in there, and it only reads: it has no way to click or type. On
macOS the window opens behind the others, and on Linux on the hidden display :99. It takes at most ${String(PAGE_LIMIT)} addresses.

It reads each page every second until its text stops growing or --wait seconds pass. It exits 3 when Chrome did not
start or stopped, 4 when a page still showed a bot check or a refusal, and 6 when a page did not load or showed no
text. The other pages are printed all the same.
`,
  positionals: [{ name: "urls", many: true }],
  options: [
    {
      flag: "--out",
      kind: "string",
      help: "save each page in this folder instead of printing it",
    },
    {
      flag: "--wait",
      kind: "float",
      default: 20,
      help: "the most seconds to wait for each page",
    },
  ],
};

class PlainPageError extends Schema.TaggedError<
  PlainPageError,
  { readonly brand: unique symbol }
>()("PlainPageError", { message: Schema.String }) {}

const fail = (message: string) => new PlainPageError({ message });

const START_LIMIT = Duration.seconds(30);
const CALL_LIMIT = Duration.seconds(15);
const TICK = Duration.seconds(1);
const HIDDEN_DISPLAY = ":99";

// Chrome tells pages that a program controls it when it starts with --headless, --enable-automation or a debugging
// port of 0, so it gets a port of its own choosing and neither flag.
export const chromeFlags = (profile: string, port: number) => [
  `--user-data-dir=${profile}`,
  `--remote-debugging-port=${String(port)}`,
  "--no-first-run",
  "--no-default-browser-check",
  // The profile is empty and deleted afterwards, so the user's keychain or keyring has nothing to keep for it.
  "--use-mock-keychain",
  "--password-store=basic",
  "about:blank",
];

// How to start Chrome without a window in front of the user.
export const startCommand = (
  chrome: string,
  flags: ReadonlyArray<string>,
  platform: NodeJS.Platform,
): ReadonlyArray<string> => {
  const bundle = /^(.+\.app)\/Contents\/MacOS\/[^/]+$/.exec(chrome)?.[1];
  return platform === "darwin" && bundle !== undefined
    ? ["open", "-g", "-n", "-a", bundle, "--args", ...flags]
    : [chrome, ...flags];
};

export const startEnvironment = (
  environment: Environment,
  platform: NodeJS.Platform,
): Environment =>
  platform === "linux"
    ? { ...environment, DISPLAY: HIDDEN_DISPLAY, WAYLAND_DISPLAY: undefined }
    : environment;

const Page = Schema.Struct({
  title: Schema.String,
  url: Schema.String,
  status: Schema.Finite,
  text: Schema.String,
});
export type Page = typeof Page.Type;

const READ = `JSON.stringify({
  title: document.title,
  url: location.href,
  status: performance.getEntriesByType("navigation")[0]?.responseStatus ?? 0,
  text: document.body?.innerText ?? "",
})`;

const CHECK =
  /just a moment|attention required|security (?:check|verification)|verify(?:ing)? (?:that )?you are (?:a )?human|prove your humanity|are you a robot|access denied|pardon our interruption|unusual traffic|captcha|datadome/i;
const REFUSALS = new Set([401, 403, 429, 503]);
const SHORT = 1500; // characters: a bot check says little, and an article that mentions one says much

export const verdict = ({ title, text, status }: Page) =>
  text.trim() === ""
    ? "empty"
    : text.length < SHORT &&
        (REFUSALS.has(status) || CHECK.test(`${title}\n${text}`))
      ? "refused"
      : "read";

export const publicAddress = (text: string) => {
  const url = URL.parse(text);
  return url !== null &&
    /^https?:$/.test(url.protocol) &&
    url.username === "" &&
    url.password === ""
    ? url
    : undefined;
};

export const fileName = (index: number, { hostname, pathname }: URL) => {
  const slug = `${hostname}${pathname}`
    .replaceAll(/[^A-Za-z0-9]+/g, "-")
    .replaceAll(/^-+|-+$/g, "")
    .slice(0, 80);
  return `${String(index + 1).padStart(2, "0")}-${slug}.txt`;
};

// oxlint-disable-next-line anti-slop/require-excess-property-error -- agent-browser's config holds many settings that this script doesn't read
const decodeConfig = Schema.decodeUnknownEffect(
  Schema.fromJsonString(
    Schema.Struct({ executablePath: Schema.NonEmptyString }),
  ),
  { onExcessProperty: "ignore" },
);

// The Chrome that the dotfiles pull names in agent-browser's config, or else one on PATH.
const findChrome = Effect.fnUntraced(function* (
  home: string,
  environment: Environment,
) {
  const files = yield* FileSystem.FileSystem;
  const config = path.join(home, ".agent-browser/config.json");
  const named = yield* files.readFileString(config).pipe(
    Effect.flatMap(decodeConfig),
    Effect.map(({ executablePath }) => executablePath),
    Effect.orElseSucceed(() => undefined),
  );
  const found =
    named ??
    (yield* findProgram("google-chrome-stable", environment)) ??
    (yield* findProgram("google-chrome", environment));
  return (
    found ??
    (yield* fail(
      `found no Google Chrome: ${config} names none and PATH has none. A dotfiles pull writes the first`,
    ))
  );
});

const freePort = Effect.try({
  try: () => {
    const server = Bun.listen({
      hostname: "127.0.0.1",
      port: 0,
      socket: { data: () => {} },
    });
    const { port } = server;
    server.stop(true);
    return port;
  },
  catch: (cause) => fail(`found no free port: ${String(cause)}`),
});

const run = Effect.fnUntraced(function* (
  cmd: ReadonlyArray<string>,
  env?: Environment,
) {
  const processes = yield* Processes;
  const done = yield* failStart(
    processes.run({ cmd, stdin: "", env }, START_LIMIT),
  ).pipe(
    Effect.mapError(({ program, message }) =>
      fail(`${program} did not start: ${message}`),
    ),
  );
  if (Option.isNone(done)) {
    return yield* fail(
      `${cmd[0] ?? ""} did not end within ${Duration.format(START_LIMIT)}`,
    );
  }
  return done.value;
});

// The profile's folder has a random name, so its flag names this Chrome and no other. pgrep and pkill leave
// themselves out.
const flagOf = (profile: string) => `user-data-dir=${profile}`;

const stopChrome = Effect.fnUntraced(function* (profile: string) {
  for (const signal of ["-TERM", "-KILL"]) {
    for (let tick = 0; tick < 20; tick += 1) {
      const { status } = yield* run(["pgrep", "-f", flagOf(profile)]);
      if (status === 1) {
        return;
      }
      if (tick === 0) {
        yield* run(["pkill", signal, "-f", flagOf(profile)]);
      }
      yield* Effect.sleep(Duration.millis(250));
    }
  }
  return yield* fail(`the Chrome on ${profile} did not stop`);
});

// oxlint-disable-next-line anti-slop/require-excess-property-error -- Chrome's answer names its versions too
const decodeVersion = Schema.decodeUnknownEffect(
  Schema.Struct({ webSocketDebuggerUrl: Schema.String }),
  { onExcessProperty: "ignore" },
);

const debuggerAddress = (port: number) =>
  HttpClient.get(`http://127.0.0.1:${String(port)}/json/version`).pipe(
    Effect.flatMap((response) => response.json),
    Effect.flatMap(decodeVersion),
    Effect.map(({ webSocketDebuggerUrl }) => webSocketDebuggerUrl),
    Effect.mapError(({ message }) => fail(message)),
  );

// Whether the system's table of open sockets names the hidden display. On WSL its socket file can be gone while the
// display runs, because it listens on an abstract address too, which the table shows with an @.
export const showsHiddenDisplay = (table: string) =>
  table
    .split("\n")
    .some((line) => /\s@?\/tmp\/\.X11-unix\/X99$/.test(line.trimEnd()));

const openSockets = Effect.flatMap(FileSystem.FileSystem, (files) =>
  files.readFileString("/proc/net/unix"),
).pipe(Effect.mapError((error) => fail(systemWords(error))));

// Starts Chrome on an empty profile and gives its debugging address. When the scope closes, that Chrome is stopped
// and the profile deleted, in this order.
export const openChrome = Effect.fnUntraced(function* (
  home: string,
  environment: Environment,
  platform: NodeJS.Platform,
) {
  const files = yield* FileSystem.FileSystem;
  const processes = yield* Processes;
  const chrome = yield* findChrome(home, environment);
  if (platform === "linux" && !showsHiddenDisplay(yield* openSockets)) {
    return yield* fail(
      `the hidden display ${HIDDEN_DISPLAY} is not running, and a window on the user's own display would cover their work`,
    );
  }
  const stdio = yield* Stdio;
  const report = (error: { readonly message: string }) =>
    stdio.err(`plain_page: ${error.message}\n`);
  const profile = yield* Effect.acquireRelease(
    files.makeTempDirectory({ prefix: "plain-page-" }),
    (folder) =>
      files
        .remove(folder, { recursive: true, force: true })
        .pipe(Effect.catch((error) => report({ message: systemWords(error) }))),
  ).pipe(Effect.mapError((error) => fail(systemWords(error))));
  const port = yield* freePort;
  yield* Effect.addFinalizer(() =>
    stopChrome(profile).pipe(
      Effect.provideService(Processes, processes),
      Effect.catch(report),
    ),
  );
  const cmd = startCommand(chrome, chromeFlags(profile, port), platform);
  const env = startEnvironment(environment, platform);
  if (cmd[0] === "open") {
    const { status, stderr } = yield* run(cmd, env);
    if (status !== 0) {
      return yield* fail(
        `open could not start Chrome: ${new TextDecoder().decode(stderr).trim()}`,
      );
    }
  } else {
    yield* failStart(processes.start({ cmd, stdin: "", env })).pipe(
      Effect.mapError(({ message }) =>
        fail(`Chrome did not start: ${message}`),
      ),
    );
  }
  return yield* debuggerAddress(port).pipe(
    Effect.retry(Schedule.spaced(Duration.millis(250))),
    Effect.timeoutOrElse({
      duration: START_LIMIT,
      orElse: () =>
        Effect.fail(
          fail(
            `Chrome opened no debugging port within ${Duration.format(START_LIMIT)}`,
          ),
        ),
    }),
  );
});

const unexpected = () => fail("Chrome sent an answer of another shape");

const answer =
  <S extends Schema.Top & { readonly DecodingServices: never }>(shape: S) =>
  (value: unknown) =>
    // oxlint-disable-next-line anti-slop/require-excess-property-error -- Chrome's answers hold more than this script reads
    Schema.decodeUnknownEffect(shape)(value, {
      onExcessProperty: "ignore",
    }).pipe(Effect.mapError(unexpected));

const Target = Schema.Struct({ targetId: Schema.String });
const Attached = Schema.Struct({ sessionId: Schema.String });
const Navigated = Schema.Struct({
  errorText: Schema.optionalKey(Schema.String),
});
const Evaluated = Schema.Struct({
  result: Schema.Struct({ value: Schema.fromJsonString(Page) }),
});

type Outcome =
  | { readonly kind: "read" | "refused" | "empty"; readonly page: Page }
  | { readonly kind: "failed"; readonly reason: string };

// Loads an address in a tab of its own, and reads it until its text stops growing. It turns on none of the DevTools
// domains, because a page can notice some of them.
export const readPage = Effect.fnUntraced(function* (
  browser: CdpSession,
  url: string,
  wait: Duration.Duration,
) {
  const { targetId } = yield* browser
    .send("Target.createTarget", { url: "about:blank" })
    .pipe(Effect.flatMap(answer(Target)));
  const { sessionId } = yield* browser
    .send("Target.attachToTarget", { targetId, flatten: true })
    .pipe(Effect.flatMap(answer(Attached)));
  const { errorText } = yield* browser
    .send("Page.navigate", { url }, sessionId)
    .pipe(Effect.flatMap(answer(Navigated)));
  const read = browser
    .send(
      "Runtime.evaluate",
      { expression: READ, returnByValue: true },
      sessionId,
    )
    .pipe(
      Effect.flatMap(answer(Evaluated)),
      Effect.map(({ result }) => result.value),
    );
  let outcome: Outcome = {
    kind: "failed",
    reason: errorText ?? "it gave no text in time",
  };
  if (errorText === undefined) {
    const ticks = Math.max(1, Math.ceil(Duration.toSeconds(wait)));
    let before = -1;
    for (let tick = 0; tick < ticks; tick += 1) {
      yield* Effect.sleep(TICK);
      // A page that is moving on to its next address has nothing to read for a moment.
      const page = yield* Effect.option(read);
      if (Option.isNone(page) || page.value.url === "about:blank") {
        continue;
      }
      const kind = verdict(page.value);
      outcome = { kind, page: page.value };
      const { length } = page.value.text;
      if (kind === "read" && length === before) {
        break;
      }
      before = length;
    }
  }
  yield* browser.send("Target.closeTarget", { targetId });
  return outcome;
});

const readAll = Effect.fnUntraced(function* (
  urls: ReadonlyArray<URL>,
  out: string | undefined,
  wait: Duration.Duration,
  socketUrl: string,
) {
  const stdio = yield* Stdio;
  const files = yield* FileSystem.FileSystem;
  const cdp = yield* CdpClient;
  const browser = yield* cdp.openSession(socketUrl, {
    openTimeout: CALL_LIMIT,
    callTimeout: CALL_LIMIT,
  });
  let refused = false;
  let missing = false;
  for (const [index, address] of urls.entries()) {
    const url = address.href;
    const outcome = yield* readPage(browser, url, wait);
    if (outcome.kind === "failed") {
      missing = true;
      yield* stdio.err(`${url} did not load: ${outcome.reason}\n`);
      continue;
    }
    const { page } = outcome;
    if (outcome.kind === "refused") {
      refused = true;
      yield* stdio.err(
        `${url} still shows a bot check or a refusal (status ${String(page.status)}): ${page.title}\n`,
      );
      continue;
    }
    if (outcome.kind === "empty") {
      missing = true;
      yield* stdio.err(`${url} showed no text\n`);
      continue;
    }
    const text = `${page.title}\n${page.url}\n\n${page.text.trim()}\n`;
    if (out === undefined) {
      yield* stdio.out(`${text}\n`);
      continue;
    }
    const file = path.join(out, fileName(index, address));
    yield* files.makeDirectory(out, { recursive: true }).pipe(
      Effect.andThen(files.writeFileString(file, text)),
      Effect.mapError((error) => fail(systemWords(error))),
    );
    yield* stdio.out(`${file}\n`);
  }
  return refused ? 4 : missing ? 6 : 0;
});

const words = (error: PlainPageError | CdpError) =>
  error instanceof PlainPageError
    ? error.message
    : `Chrome stopped answering at ${error.method}: ${error.message}`;

export const main = (
  argv: ReadonlyArray<string>,
  environment: Environment,
  home: string,
  platform: NodeJS.Platform = process.platform,
) =>
  Effect.gen(function* () {
    const stdio = yield* Stdio;
    let parsed = parseArgs(SPEC, argv);
    if (parsed.kind === "parsed") {
      const given = listValue(parsed.values, "urls");
      const wrong = given.find((url) => publicAddress(url) === undefined);
      const wait = numberValue(parsed.values, "wait");
      if (wrong !== undefined) {
        parsed = usageError(
          SPEC,
          `${wrong} is no public web address. Give http or https, without a user name or password`,
        );
      } else if (given.length > PAGE_LIMIT) {
        parsed = usageError(
          SPEC,
          `${String(given.length)} addresses, and it takes at most ${String(PAGE_LIMIT)}`,
        );
      } else if (!(wait > 0)) {
        parsed = usageError(SPEC, "--wait needs more than 0 seconds");
      }
    }
    if (parsed.kind === "exit") {
      yield* stdio.out(parsed.stdout);
      yield* stdio.err(parsed.stderr);
      return parsed.code;
    }
    const { values } = parsed;
    const stopped = yield* Deferred.make<number>();
    yield* onSignals(["SIGINT", "SIGTERM", "SIGHUP"], (signal) => {
      Deferred.doneUnsafe(stopped, Effect.succeed(128 + signalNumber(signal)));
    });
    const reading = Effect.scoped(
      Effect.flatMap(openChrome(home, environment, platform), (socketUrl) =>
        readAll(
          listValue(values, "urls").flatMap((url) => publicAddress(url) ?? []),
          stringValue(values, "out"),
          Duration.seconds(numberValue(values, "wait")),
          socketUrl,
        ),
      ),
    ).pipe(
      Effect.catch((error) =>
        Effect.as(stdio.err(`plain_page: ${words(error)}\n`), 3),
      ),
    );
    // A stop signal interrupts the reading, which stops Chrome and deletes the profile first.
    return yield* Effect.raceFirst(reading, Deferred.await(stopped));
  }).pipe(
    Effect.scoped,
    Effect.provide([CdpClient.layer, FetchHttpClient.layer]),
  );

if (import.meta.main) {
  startScript(main);
}
