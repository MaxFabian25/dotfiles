import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { CdpClient, CdpError } from "@dotfiles/platform";
import {
  Duration,
  Effect,
  Exit,
  Layer,
  Option,
  Result,
  Schema,
  Scope,
} from "effect";
import { bunScript, runScript, Stdio } from "../../lib/cli.ts";
import { failStart, Processes } from "../../lib/processes.ts";

// Drives one agent-browser session's page over the Chrome DevTools Protocol, for what agent-browser's own commands
// cannot do: real pointer presses, forced :hover states, Emulation.* settings, awaited evaluations.
//
//   bun --no-env-file --config=/dev/null cdp.mjs NAME < steps.json   run each step on NAME's current page
//   bun --no-env-file --config=/dev/null cdp.mjs --url WS NAME < steps.json
//
// A step is ["Domain.method", {params}] or ["sleep", ms]. Each result prints as one JSON line, and the first DevTools
// error stops the run with exit 1.
//
// As a module: const page = await connect('NAME'); await page.send('Runtime.evaluate', {...}); await page.close().

const USAGE = `usage: bun --no-env-file --config=${process.platform === "win32" ? "NUL" : "/dev/null"} cdp.mjs [--url WS] NAME < steps.json\n`;

// agent-browser, attaching to the page and detaching from it take well under a second where the browser answers.
const SETUP_LIMIT = Duration.seconds(30);
// The user's own Chrome holds the socket until they answer "Allow remote debugging?", as in cdp_insert_text.
const OPEN_LIMIT = Duration.minutes(3);
// One step can await a slow evaluation or a large screenshot. page-checks.md asks for parts that end well inside the
// shell tool's two minutes, so this stops only a page that has gone silent.
const CALL_LIMIT = Duration.minutes(5);

// Why a session's page could not be driven, in the words the caller sees.
class PageError extends Schema.TaggedError<
  PageError,
  { readonly brand: unique symbol }
>()("PageError", { message: Schema.String }) {}

const Fields = Schema.Record(Schema.String, Schema.Unknown);
const decodeTargets = Schema.decodeUnknownEffect(
  Schema.StructWithRest(
    Schema.Struct({
      targetInfos: Schema.Array(
        Schema.StructWithRest(
          Schema.Struct({
            targetId: Schema.String,
            type: Schema.String,
            url: Schema.String,
          }),
          [Fields],
        ),
      ),
    }),
    [Fields],
  ),
  { onExcessProperty: "error" },
);
const decodeAttached = Schema.decodeUnknownEffect(
  Schema.StructWithRest(Schema.Struct({ sessionId: Schema.String }), [Fields]),
  { onExcessProperty: "error" },
);
// A sleep with anything but a number is no call either.
const Method = Schema.String.check(
  Schema.makeFilter((name) => name !== "sleep"),
);
const decodeSteps = Schema.decodeEffect(
  Schema.fromJsonString(
    Schema.Array(
      Schema.Union([
        Schema.Tuple([
          Schema.Literal("sleep"),
          Schema.optionalKey(Schema.Finite),
        ]),
        Schema.Tuple([Method, Schema.optionalKey(Fields)]),
      ]),
    ),
  ),
  { onExcessProperty: "error" },
);
type Step = Effect.Success<ReturnType<typeof decodeSteps>>[number];

const isSleep = (step: Step): step is readonly ["sleep", number?] =>
  step[0] === "sleep";

const explain = (error: CdpError | PageError) =>
  error instanceof CdpError
    ? `${error.method}: ${error.message}`
    : error.message;

const agentBrowser = Effect.fn("agentBrowser")(function* (
  name: string,
  args: ReadonlyArray<string>,
) {
  const saved = path.join(
    os.homedir(),
    ".local/state/agent-browser-sessions",
    `${name}.json`,
  );
  // ab_session.mjs passes the session's saved launch flags, which a browser that starts again needs.
  const session = path.join(
    import.meta.dir,
    `ab_session${path.extname(import.meta.path)}`,
  );
  const cmd = fs.existsSync(saved)
    ? [...bunScript(session), "run", name, ...args]
    : ["agent-browser", "--session", name, ...args];
  const processes = yield* Processes;
  const finished = yield* failStart(
    processes.run({ cmd, stdin: "" }, SETUP_LIMIT),
  ).pipe(
    Effect.mapError(
      (error) =>
        new PageError({
          message: `${error.program} did not start: ${error.message}`,
        }),
    ),
  );
  if (Option.isNone(finished)) {
    return yield* new PageError({
      message: `${cmd.join(" ")} did not end within ${Duration.format(SETUP_LIMIT)}`,
    });
  }
  const { status, stdout, stderr } = finished.value;
  const text = new TextDecoder();
  const said = text.decode(stderr);
  if (status !== 0) {
    return yield* new PageError({
      message: `Command failed: ${cmd.join(" ")}\n${said}`.trimEnd(),
    });
  }
  const stdio = yield* Stdio;
  yield* stdio.err(said);
  return text.decode(stdout).trim();
});

// Opens the session's page until the scope closes.
const openPage = Effect.fn("openPage")(function* (
  name: string,
  url: string | undefined,
) {
  const socketUrl = url ?? (yield* agentBrowser(name, ["get", "cdp-url"]));
  const pageUrl = yield* agentBrowser(name, ["get", "url"]);
  const cdp = yield* CdpClient;
  const browser = yield* cdp.openSession(socketUrl, {
    openTimeout: OPEN_LIMIT,
    callTimeout: CALL_LIMIT,
  });
  const quickly = <A, E, R>(what: string, effect: Effect.Effect<A, E, R>) =>
    Effect.timeoutOrElse(effect, {
      duration: SETUP_LIMIT,
      orElse: () =>
        Effect.fail(
          new PageError({
            message: `the browser did not ${what} within ${Duration.format(SETUP_LIMIT)}`,
          }),
        ),
    });
  const unreadable = () =>
    new PageError({ message: "the browser sent an answer of another shape" });
  const sessionId = yield* quickly(
    "attach to the page",
    Effect.gen(function* () {
      const { targetInfos } = yield* browser
        .send("Target.getTargets")
        .pipe(
          Effect.flatMap((answer) =>
            Effect.mapError(decodeTargets(answer), unreadable),
          ),
        );
      const pages = targetInfos.filter(
        (target) => target.type === "page" && target.url === pageUrl,
      );
      const [page] = pages;
      if (page === undefined || pages.length !== 1) {
        return yield* new PageError({
          message: `${String(pages.length)} page targets show ${pageUrl}, so the session's page is ambiguous`,
        });
      }
      const attached = yield* browser
        .send("Target.attachToTarget", {
          targetId: page.targetId,
          flatten: true,
        })
        .pipe(
          Effect.flatMap((answer) =>
            Effect.mapError(decodeAttached(answer), unreadable),
          ),
        );
      // A headless tab that thinks it is in the background throttles its timers and requestAnimationFrame.
      yield* browser.send(
        "Emulation.setFocusEmulationEnabled",
        { enabled: true },
        attached.sessionId,
      );
      return attached.sessionId;
    }),
  );
  return {
    send: (method: string, params?: Readonly<Record<string, unknown>>) =>
      browser.send(method, params, sessionId).pipe(
        Effect.mapError((error) =>
          error.unanswered === true
            ? new PageError({
                message: `${explain(error)}. This step may have happened, so read the page's state before you run it again.`,
              })
            : error,
        ),
      ),
    detach: quickly(
      "detach from the page",
      browser.send("Target.detachFromTarget", { sessionId }),
    ),
  };
});

const runSteps = Effect.fn("runSteps")(function* (
  name: string,
  url: string | undefined,
  steps: ReadonlyArray<Step>,
) {
  const stdio = yield* Stdio;
  const page = yield* openPage(name, url);
  for (const [index, step] of steps.entries()) {
    if (isSleep(step)) {
      yield* Effect.sleep(Duration.millis(step[1] ?? 0));
      continue;
    }
    const [method, params] = step;
    const result = yield* page.send(method, params);
    yield* stdio.out(`${JSON.stringify({ step: index, method, result })}\n`);
  }
  yield* page.detach;
});

export const main = (
  argv: ReadonlyArray<string>,
  stdin: Effect.Effect<string>,
) =>
  Effect.gen(function* () {
    const stdio = yield* Stdio;
    const args = [...argv];
    const urlAt = args.indexOf("--url");
    const url = urlAt === -1 ? undefined : args.splice(urlAt, 2)[1];
    const [name] = args;
    if (name === "--help" || name === "-h") {
      yield* stdio.out(USAGE);
      return 0;
    }
    if (name === undefined || name === "" || name.startsWith("-")) {
      yield* stdio.err(USAGE);
      return 2;
    }
    const input = yield* stdin;
    if (input.trim() === "") {
      yield* stdio.err(`no steps on standard input\n${USAGE}`);
      return 2;
    }
    const steps = yield* Effect.result(decodeSteps(input));
    if (Result.isFailure(steps)) {
      yield* stdio.err(
        `standard input holds no JSON list of steps: ${steps.failure.message}\n`,
      );
      return 1;
    }
    const outcome = yield* Effect.result(
      Effect.scoped(runSteps(name, url, steps.success)),
    );
    if (Result.isFailure(outcome)) {
      yield* stdio.err(`${explain(outcome.failure)}\n`);
      return 1;
    }
    return 0;
  });

const live = Layer.mergeAll(
  CdpClient.layer,
  Processes.layer,
  Stdio.layerOutlivingReader,
);

// The page as Promises, for a program that imports this script.
export const connect = async (
  name: string,
  { url }: { readonly url?: string | undefined } = {},
) => {
  const scope = Scope.makeUnsafe();
  const release = () => Effect.runPromise(Scope.close(scope, Exit.void));
  const run = <A>(
    effect: Effect.Effect<
      A,
      CdpError | PageError,
      CdpClient | Processes | Stdio | Scope.Scope
    >,
  ) =>
    Effect.runPromise(
      effect.pipe(
        Effect.mapError((error) => new PageError({ message: explain(error) })),
        Effect.provide(live),
        Scope.provide(scope),
      ),
    );
  try {
    const page = await run(openPage(name, url));
    return {
      send: (method: string, params?: Readonly<Record<string, unknown>>) =>
        run(page.send(method, params)),
      close: async () => {
        try {
          await run(page.detach);
        } finally {
          await release();
        }
      },
    };
  } catch (error) {
    await release();
    throw error;
  }
};

if (import.meta.main) {
  runScript(
    main(
      process.argv.slice(2),
      Effect.promise(() => Bun.stdin.text()),
    ).pipe(Effect.provide(live)),
  );
}
