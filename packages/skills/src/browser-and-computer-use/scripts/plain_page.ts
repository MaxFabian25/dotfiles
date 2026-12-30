import * as path from "node:path";
import {
  Deferred,
  Duration,
  Effect,
  FileSystem,
  Option,
  Ref,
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
const BRIEF = 500; // characters: a page can say "Loading" for a while before its own script fills in the text
const LONG_STILL = 5; // seconds without a change that so short a text has to show

export const SPEC: ParserSpec = {
  prog: "plain_page.mjs",
  description: `Read public pages that turn agent-browser away, in a browser started the ordinary way.

It starts the browser that agent-browser is set to, which is Google Chrome or, on some Linux machines, Ardia. That
browser gets an empty profile of its own, loads each address in turn, prints the page's text and closes, and the profile
is deleted. Nobody is signed in there, and it only reads: it has no way to click or type. On macOS the window opens
behind the others, and on Linux and WSL on the hidden display :99. It does not run on Windows. It takes at most
${String(PAGE_LIMIT)} addresses. The browser refuses every download, and no page can start the mail program.

It reads each page every second until the page has loaded and its text stands still, or --wait seconds pass. A text under
${String(BRIEF)} characters has to stand still for ${String(LONG_STILL)} seconds, because it can be a word such as "Loading". It exits
3 when Chrome did not start or stopped, 4 when a page still showed a bot check or a refusal, and 6 when a page did not
load, showed no text, or was still loading or changing, where the text so far is printed. The other pages are printed all
the same, and a line on stderr names each one whose site answered with an error status, such as 404. Text inside web
components (shadow DOM) is left out.
`,
  positionals: [{ name: "urls", many: true }],
  options: [
    {
      flag: "--out",
      kind: "string",
      help: "save each page in this folder instead of printing it, over an earlier file of the same address",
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
// port of 0, so it gets a port of its own choosing and neither flag. On macOS its first window would come to the front,
// also with `open -g`, so it starts without one. On Linux it needs that window, because it ends with its last one.
export const chromeFlags = (
  profile: string,
  port: number,
  platform: NodeJS.Platform,
) => [
  `--user-data-dir=${profile}`,
  `--remote-debugging-port=${String(port)}`,
  "--no-first-run",
  "--no-default-browser-check",
  // The profile is empty and deleted afterwards, so the user's keychain or keyring has nothing to keep for it.
  "--use-mock-keychain",
  "--password-store=basic",
  // Chrome holds a page back while other windows cover it, such as those of other agents on the hidden display. Text that
  // waits for a drawn frame would then never come.
  "--disable-backgrounding-occluded-windows",
  platform === "darwin" ? "--no-startup-window" : "about:blank",
];

// A page can jump to a mailto: address by itself, and Chrome then opens a draft in the user's mail program. This rule of
// the profile blocks the jump.
const PREFERENCES = '{"policy":{"url_blocklist":["mailto:*"]}}';

// How to start Chrome without a window in front of the user.
export const startCommand = (
  chrome: string,
  flags: ReadonlyArray<string>,
  platform: NodeJS.Platform,
): ReadonlyArray<string> => {
  const bundle = /^(.+\.app)\/Contents\/MacOS\/[^/]+$/.exec(chrome)?.[1];
  if (platform !== "darwin") {
    return [chrome, ...flags];
  }
  // Ardia's launcher takes --headless for itself and opens the ordinary app hidden, so no page is told of it.
  return bundle === undefined
    ? [chrome, "--headless", ...flags]
    : ["open", "-g", "-n", "-a", bundle, "--args", ...flags];
};

// Chrome on Linux leaves files in the temporary folder, so it gets the profile's folder for them.
export const startEnvironment = (
  environment: Environment,
  platform: NodeJS.Platform,
  profile: string,
): Environment =>
  platform === "linux"
    ? {
        ...environment,
        DISPLAY: HIDDEN_DISPLAY,
        WAYLAND_DISPLAY: undefined,
        TMPDIR: profile,
      }
    : environment;

const Page = Schema.Struct({
  title: Schema.String,
  url: Schema.String,
  status: Schema.Finite,
  type: Schema.String,
  loaded: Schema.Boolean,
  text: Schema.String,
});
export type Page = typeof Page.Type;

const READ = `JSON.stringify({
  title: document.title,
  url: location.href,
  status: performance.getEntriesByType("navigation")[0]?.responseStatus ?? 0,
  type: document.contentType,
  loaded: document.readyState === "complete",
  text: document.body?.innerText ?? "",
})`;

// An ordinary page can end with "protected by reCAPTCHA", in English or Danish.
const CHECK =
  /just a moment|attention required|security (?:check|verification)|verify(?:ing)? (?:that )?you are (?:a )?human|prove your humanity|are you a robot|robot or human|(?:press|activate) (?:and|&) hold|access denied|pardon our interruption|unusual traffic|(?<!(?:protected by|beskyttet af) (?:google )?(?:re|h))captcha|datadome/i;
const REFUSALS = new Set([401, 403, 429, 503]);
const SHORT = 1500; // characters: a bot check says little, and an article that mentions one says much

export const verdict = ({ title, text, status }: Page) =>
  text.length < SHORT &&
  (REFUSALS.has(status) || CHECK.test(`${title}\n${text}`))
    ? "refused"
    : text.trim() === ""
      ? "empty"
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

export const fileName = (
  index: number,
  { hostname, pathname, search }: URL,
) => {
  const slug = `${hostname}${pathname}${search}`
    .replaceAll(/[^A-Za-z0-9]+/g, "-")
    .replaceAll(/^-+|-+$/g, "")
    .slice(0, 200);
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
// themselves out, and read it as a pattern.
const flagOf = (profile: string) =>
  `user-data-dir=${profile.replaceAll(/[.*+?^${}()|[\]\\]/g, String.raw`\$&`)}`;

const stopChrome = Effect.fnUntraced(function* (profile: string) {
  // The first signal goes to the oldest process alone, which ends the others. Chrome writes a crash report into the
  // user's own Chrome folder when they all end at once.
  for (const signal of [["-TERM", "-o"], ["-KILL"]]) {
    for (let tick = 0; tick < 20; tick += 1) {
      const { status } = yield* run(["pgrep", "-f", flagOf(profile)]);
      if (status === 1) {
        return;
      }
      if (tick === 0) {
        yield* run(["pkill", ...signal, "-f", flagOf(profile)]);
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
  if (platform === "win32") {
    return yield* fail(
      "it runs on macOS, Linux and WSL, because on Windows its window would open in front of the user",
    );
  }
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
  const settings = path.join(profile, "Default");
  yield* files.makeDirectory(settings).pipe(
    Effect.andThen(
      files.writeFileString(path.join(settings, "Preferences"), PREFERENCES),
    ),
    Effect.mapError((error) => fail(systemWords(error))),
  );
  const port = yield* freePort;
  yield* Effect.addFinalizer(() =>
    stopChrome(profile).pipe(
      Effect.provideService(Processes, processes),
      Effect.catch(report),
    ),
  );
  const cmd = startCommand(
    chrome,
    chromeFlags(profile, port, platform),
    platform,
  );
  const env = startEnvironment(environment, platform, profile);
  let ended: Effect.Effect<never, PlainPageError> = Effect.never;
  if (cmd[0] === "open") {
    const { status, stderr } = yield* run(cmd, env);
    if (status !== 0) {
      return yield* fail(
        `open could not start Chrome: ${new TextDecoder().decode(stderr).trim()}`,
      );
    }
  } else {
    const child = yield* failStart(
      processes.start({ cmd, stdin: "", env }),
    ).pipe(
      Effect.mapError(({ message }) =>
        fail(`Chrome did not start: ${message}`),
      ),
    );
    ended = Effect.gen(function* () {
      if (Option.isNone(yield* child.wait(START_LIMIT))) {
        return yield* Effect.never;
      }
      const said = new TextDecoder().decode(yield* child.stderr).trim();
      return yield* fail(`Chrome ended before it opened a page: ${said}`);
    });
  }
  const address = debuggerAddress(port).pipe(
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
  return yield* Effect.raceFirst(address, ended);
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
  isDownload: Schema.optionalKey(Schema.Boolean),
});
const Evaluated = Schema.Struct({
  result: Schema.Struct({ value: Schema.fromJsonString(Page) }),
});

// A new profile can fail its first load for a moment.
const PASSING = /^net::ERR_(?:CONNECTION|NETWORK|CERT_VERIFIER)_/;

type Outcome =
  | {
      readonly kind: "read" | "growing" | "refused" | "empty";
      readonly page: Page;
    }
  | { readonly kind: "failed"; readonly reason: string };

// Loads an address in a tab of its own, and reads it until it has loaded and its text stops growing. The wait covers the
// whole page, because a site that never answers keeps Page.navigate waiting. It turns on none of the DevTools domains,
// because a page can notice some of them.
export const readPage = Effect.fnUntraced(function* (
  browser: CdpSession,
  url: string,
  wait: Duration.Duration,
) {
  const { targetId } = yield* browser
    .send("Target.createTarget", {
      url: "about:blank",
      newWindow: true,
      background: true,
    })
    .pipe(Effect.flatMap(answer(Target)));
  const { sessionId } = yield* browser
    .send("Target.attachToTarget", { targetId, flatten: true })
    .pipe(Effect.flatMap(answer(Attached)));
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
  const outcome = yield* Ref.make<Outcome>({
    kind: "failed",
    reason: `it gave no text within ${Duration.format(wait)}`,
  });
  const reading = Effect.gen(function* () {
    const load = browser
      .send("Page.navigate", { url }, sessionId)
      .pipe(Effect.flatMap(answer(Navigated)));
    let loading = yield* load;
    if (PASSING.test(loading.errorText ?? "")) {
      yield* Effect.sleep(TICK);
      loading = yield* load;
    }
    const { errorText, isDownload } = loading;
    if (errorText !== undefined) {
      const reason =
        isDownload === true
          ? "it is a file to download, and this script refuses downloads"
          : errorText;
      return yield* Ref.set(outcome, { kind: "failed", reason });
    }
    let before = -1;
    let still = 0;
    while (true) {
      yield* Effect.sleep(TICK);
      // A page that is moving on to its next address has nothing to read for a moment.
      const page = yield* Effect.option(read);
      if (Option.isNone(page) || page.value.url === "about:blank") {
        continue;
      }
      const { loaded, text } = page.value;
      if (page.value.url.startsWith("chrome-error:")) {
        const reason = "it moved on to an address that did not load";
        return yield* Ref.set(outcome, { kind: "failed", reason });
      }
      const kind = verdict(page.value);
      still = text.length === before ? still + 1 : 0;
      const settled =
        kind === "read" && still >= (text.length < BRIEF ? LONG_STILL : 1);
      yield* Ref.set(outcome, {
        kind: kind === "read" && !settled ? "growing" : kind,
        page: page.value,
      });
      if (settled) {
        return;
      }
      // Text read while the page still loads says nothing about where it ends.
      before = loaded ? text.length : -1;
    }
  });
  yield* Effect.timeoutOption(reading, wait);
  yield* browser.send("Target.closeTarget", { targetId });
  return yield* Ref.get(outcome);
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
    // A page's own wait ends the calls that load and read it, so this limit has to come later.
    callTimeout: Duration.sum(wait, CALL_LIMIT),
  });
  yield* browser.send("Browser.setDownloadBehavior", { behavior: "deny" });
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
      yield* stdio.err(
        `${url} showed no text (status ${String(page.status)}, ${page.type})\n`,
      );
      continue;
    }
    if (outcome.kind === "growing") {
      missing = true;
      yield* stdio.err(
        `${url} was still loading or changing after ${Duration.format(wait)}, so its text can be incomplete\n`,
      );
    }
    if (page.status >= 400) {
      yield* stdio.err(
        `${url} answered with status ${String(page.status)}, so its text can be an error page\n`,
      );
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
