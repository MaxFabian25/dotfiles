// Measure a deck in desktop PowerPoint on Windows from WSL, and optionally export PowerPoint's own PDF.
//
//     bun --no-env-file --config=/dev/null powerpoint.mjs DECK.pptx [--json OUT.json] [--pdf OUT.pdf] [--allow-running]
//                                      [--job-timeout 900]
//
// Copies the deck and its PowerShell scripts to a job folder in the Windows user's temp folder, runs measure.ps1
// there, copies the results out, and deletes the job folder. Stops with exit 3 when PowerPoint is already running,
// unless --allow-running is given. Exits 2 for wrong arguments and 1 when PowerPoint could not measure the deck.
// After each job, own-powerpoint.ps1 sees to it that the PowerPoint the job started ends, or decides that it has to
// stay. Unless it ended by itself, stderr says what became of it.
import * as crypto from "node:crypto";
import * as path from "node:path";
import { Clock, Duration, Effect, FileSystem, Option, Schema } from "effect";
import { jsonText } from "@dotfiles/platform/json";
import {
  answering,
  onlyArgument,
  readArguments,
  wholeNumber,
} from "../../lib/arguments.ts";
import { Stdio } from "../../lib/cli.ts";
import { jsonReader } from "../../lib/json.ts";
import { resolvePath } from "../../lib/paths.ts";
import { printedPath, Processes } from "../../lib/processes.ts";
import type { Running } from "../../lib/processes.ts";
import { startScript } from "../../lib/start.ts";

export const PROG = "powerpoint.mjs";
const POWERSHELL = ["powershell.exe", "-NoProfile", "-NonInteractive"];
const USAGE = `usage: ${PROG} [-h] [--json JSON] [--pdf PDF] [--allow-running]
                      [--job-timeout JOB_TIMEOUT]
                      deck
`;

const OPTIONS = {
  json: { type: "string" },
  pdf: { type: "string" },
  "allow-running": { type: "boolean" },
  "job-timeout": { type: "string", default: "900" },
} as const;

const HELP = `${USAGE}
Measure a deck in desktop PowerPoint on Windows from WSL.

positional arguments:
  deck

options:
  -h, --help            show this help message and exit
  --json JSON           write the measurements here
  --pdf PDF             export PowerPoint's own PDF here
  --allow-running       measure in a PowerPoint that is already open
  --job-timeout JOB_TIMEOUT
                        seconds before the job is stopped (900)
`;

const Text = Schema.StructWithRest(
  Schema.Struct({ splits: Schema.optionalKey(Schema.Array(Schema.String)) }),
  [Schema.Record(Schema.String, Schema.Json)],
);
const Row = Schema.StructWithRest(
  Schema.Struct({ cells: Schema.Array(Text) }),
  [Schema.Record(Schema.String, Schema.Json)],
);
const Shape = Schema.StructWithRest(
  Schema.Struct({
    text: Schema.optionalKey(Text),
    rows: Schema.optionalKey(Schema.Array(Row)),
  }),
  [Schema.Record(Schema.String, Schema.Json)],
);
const Page = Schema.StructWithRest(
  Schema.Struct({ shapes: Schema.Array(Shape) }),
  [Schema.Record(Schema.String, Schema.Json)],
);
// What measure.ps1 writes into deck.json, with the parts that this program reads named.
const Deck = Schema.StructWithRest(
  Schema.Struct({ version: Schema.String, pages: Schema.Array(Page) }),
  [Schema.Record(Schema.String, Schema.Json)],
);

const readDeck = jsonReader(Deck);

// A stop with a message on stderr and an exit status.
export class ScriptExit extends Schema.TaggedError<
  ScriptExit,
  { readonly brand: unique symbol }
>()("ScriptExit", { message: Schema.String, status: Schema.Int }) {}

// What a program printed, for a message, whatever its bytes are.
const printed = (bytes: Uint8Array) => new TextDecoder().decode(bytes).trim();

const windowsTemp = Effect.gen(function* () {
  const processes = yield* Processes;
  const asked = [...POWERSHELL, "-Command", "[IO.Path]::GetTempPath()"];
  const done = Option.getOrThrow(yield* processes.run({ cmd: asked }));
  if (done.status !== 0) {
    return yield* new ScriptExit({
      message: `${PROG}: ${asked.join(" ")} exited ${String(done.status)}: ${printed(done.stderr).slice(-800)}`,
      status: 1,
    });
  }
  const win = (yield* printedPath("powershell.exe", done.stdout)).replace(
    /\\+$/,
    "",
  );
  if (win === "") {
    return yield* new ScriptExit({
      message: `${PROG}: Windows did not report a temp folder`,
      status: 1,
    });
  }
  const converted = Option.getOrThrow(
    yield* processes.run({ cmd: ["wslpath", "-u", win] }),
  );
  if (converted.status !== 0) {
    return yield* new ScriptExit({
      message: `${PROG}: wslpath -u ${win} exited ${String(converted.status)}: ${printed(converted.stderr).slice(-800)}`,
      status: 1,
    });
  }
  return { wsl: yield* printedPath("wslpath", converted.stdout), win };
});

// What measure.ps1 recorded in powerpoint.json: how many PowerPoints it found running, null where Windows gave no
// count, its own PowerShell, and the PowerPoint it started, or the reason why it can't tell which one that is.
const Started = Schema.Struct({ pid: Schema.Int, started: Schema.String });
const PowerPointRecord = Schema.fromJsonString(
  Schema.Struct({
    before: Schema.NullOr(Schema.Int),
    shell: Started,
    powerpoint: Schema.optional(Started),
    reason: Schema.optional(Schema.String),
  }),
);

const recorded = Effect.fn("recorded")(
  function* (work: string) {
    const files = yield* FileSystem.FileSystem;
    const text = yield* files.readFileString(
      path.join(work, "powerpoint.json"),
    );
    return yield* Schema.decodeEffect(PowerPointRecord, {
      onExcessProperty: "error",
    })(text);
  },
  // Not written yet, or half written.
  Effect.option,
  Effect.map(Option.getOrUndefined),
);

// Waits for the process ID of a PowerPoint that is still starting: with PowerShell gone, nothing could find it.
const waitForRecord = Effect.fn("waitForRecord")(function* (
  work: string,
  driver: Running,
) {
  const starting = Effect.map(
    recorded(work),
    (record) =>
      record === undefined ||
      (record.before === 0 &&
        record.powerpoint === undefined &&
        record.reason === undefined),
  );
  const deadline = (yield* Clock.currentTimeMillis) + 60_000;
  while (
    (yield* starting) &&
    driver.running() &&
    (yield* Clock.currentTimeMillis) < deadline
  ) {
    yield* Effect.sleep(Duration.millis(200));
  }
});

// What each answer of own-powerpoint.ps1 -End means. Its header lists them.
const ANSWERS: Readonly<Record<string, string>> = {
  ended: "has ended",
  stopped: "was stopped",
  running: "did not stop and is still running",
  before: "was left running, because it was open before the job",
  window: "was left running, because it shows a window that may be the user's",
  second:
    "was left running, because a second PowerPoint process may be the user's",
  decks: "was left running, because it holds another deck",
  unread:
    "was left running, because Windows or PowerPoint did not say whether someone uses it",
};

// Ends the PowerPoint that a job started, once it may, and says what became of it or what may be left.
const endPowerPoint = Effect.fn("endPowerPoint")(function* (
  work: string,
  workWin: string,
) {
  const record = yield* recorded(work);
  if (record === undefined) {
    return {
      ended: false,
      said: "The job recorded no PowerPoint, so none was stopped.",
    };
  }
  if (record.before !== 0) {
    const open =
      record.before === null
        ? "Windows gave no count of the PowerPoints running before the job, so one may have been open"
        : "PowerPoint was open before the job";
    return {
      ended: false,
      said: `${open}, so nothing was stopped. It may still hold the job's deck ${workWin}\\deck.pptx, without a window.`,
    };
  }
  const processes = yield* Processes;
  const done = yield* processes.run(
    {
      cmd: [
        ...POWERSHELL,
        "-ExecutionPolicy",
        "Bypass",
        "-File",
        `${workWin}\\own-powerpoint.ps1`,
        "-End",
        workWin,
      ],
      cwd: work,
    },
    Duration.seconds(180),
  );
  const answer = Option.match(done, {
    onNone: () => "no answer within 180 s",
    onSome: (ended) =>
      printed(ended.stdout) || printed(ended.stderr).slice(-300),
  });
  const [, state = "", decks, silent] =
    /^(\w+)(?: deck (.+)| (silent))?$/.exec(answer) ?? [];
  const became = ANSWERS[state];
  const subject =
    record.powerpoint === undefined
      ? `A PowerPoint may be left: the job can't tell which process is its own${record.reason === undefined ? "" : ` (${record.reason})`}.`
      : `The job's PowerPoint (process ${String(record.powerpoint.pid)}) ${became ?? `may be left, because its stop failed: ${answer}`}.`;
  const said = [
    subject,
    ...(decks === undefined
      ? []
      : [`A deck that may be the job's was left open in it: ${decks}.`]),
    ...(silent === undefined
      ? []
      : [
          "It gave no answer about its decks, so one of another job would have been closed with it.",
        ]),
  ].join(" ");
  return { ended: state === "ended", said };
});

export const measure = Effect.fn("measure")(function* (
  here: string,
  deck: string,
  pdf: string | undefined,
  allowRunning: boolean,
  jobTimeout: number,
) {
  const processes = yield* Processes;
  const files = yield* FileSystem.FileSystem;
  const stdio = yield* Stdio;
  const temp = yield* windowsTemp;
  const job = `pptcom-${crypto.randomBytes(4).toString("hex")}`;
  const work = path.join(temp.wsl, job);
  const workWin = `${temp.win}\\${job}`;
  yield* files.makeDirectory(work);
  const body = Effect.gen(function* () {
    for (const script of ["measure.ps1", "own-powerpoint.ps1"]) {
      yield* files.copyFile(path.join(here, script), path.join(work, script));
    }
    yield* files.copyFile(deck, path.join(work, "deck.pptx"));
    const command = [
      ...POWERSHELL,
      "-ExecutionPolicy",
      "Bypass",
      "-File",
      `${workWin}\\measure.ps1`,
      "-Name",
      "deck",
      ...(pdf === undefined ? [] : ["-Pdf"]),
      ...(allowRunning ? ["-AllowRunning"] : []),
    ];
    const driver = yield* processes.start({ cmd: command, cwd: work });
    const finished = yield* driver.wait(Duration.seconds(jobTimeout));
    if (Option.isNone(finished)) {
      yield* waitForRecord(work, driver);
      const { said } = yield* endPowerPoint(work, workWin);
      // This ends only the WSL side of powershell.exe. The Windows side goes on where PowerPoint was open before, and
      // closes the job's deck there when it ends.
      yield* driver.kill;
      return yield* new ScriptExit({
        message: `${PROG}: PowerPoint did not finish measuring ${deck} within ${String(jobTimeout)} s. ${said}`,
        status: 1,
      });
    }
    const err = printed(yield* driver.stderr);
    if (finished.value === 3) {
      return yield* new ScriptExit({ message: `${PROG}: ${err}`, status: 3 });
    }
    const report = path.join(work, "deck.json");
    if (finished.value !== 0 || !(yield* files.exists(report))) {
      const why = err === "" ? "PowerShell printed no error" : err.slice(-800);
      return yield* new ScriptExit({
        message: `${PROG}: PowerPoint could not measure ${deck}: ${why}\n${(yield* endPowerPoint(work, workWin)).said}`,
        status: 1,
      });
    }
    if (pdf !== undefined) {
      yield* Effect.mapError(
        files.copyFile(path.join(work, "deck.pdf"), pdf),
        ({ message }) =>
          new ScriptExit({
            message: `${PROG}: could not write ${pdf}: ${message}`,
            status: 1,
          }),
      );
    }
    if ((yield* recorded(work))?.before === 0) {
      const end = yield* endPowerPoint(work, workWin);
      if (!end.ended) {
        yield* stdio.err(`${PROG}: ${end.said}\n`);
      }
    }
    return yield* Effect.mapError(
      readDeck(yield* files.readFileString(report)),
      (error) =>
        new ScriptExit({
          message: `${PROG}: deck.json holds no measurements: ${error.message.replaceAll("\n", " ")}`,
          status: 1,
        }),
    );
  });
  const cleanup = Effect.gen(function* () {
    yield* Effect.ignore(files.remove(work, { recursive: true, force: true }));
    if (yield* Effect.orElseSucceed(files.exists(work), () => true)) {
      yield* stdio.err(`${PROG}: could not delete the job folder ${work}\n`);
    }
  });
  return yield* body.pipe(Effect.ensuring(cleanup));
});

// How many words PowerPoint broke across lines, in text boxes and table cells.
const splits = ({ pages }: typeof Deck.Type) =>
  pages
    .flatMap(({ shapes }) => shapes)
    .flatMap(({ text, rows = [] }) => [
      ...(text === undefined ? [] : [text]),
      ...rows.flatMap(({ cells }) => cells),
    ])
    .reduce((total, found) => total + (found.splits?.length ?? 0), 0);

const says = (message: string, status: number) =>
  Effect.flatMap(Stdio, (stdio) => stdio.err(`${message}\n`)).pipe(
    Effect.as(status),
  );

export const main = (argv: ReadonlyArray<string>, here: string) =>
  Effect.gen(function* () {
    const files = yield* FileSystem.FileSystem;
    const stdio = yield* Stdio;
    const { values, positionals } = yield* readArguments(argv, OPTIONS);
    const { json, pdf } = values;
    const limit = yield* wholeNumber("--job-timeout", values["job-timeout"]);
    const result = yield* measure(
      here,
      yield* resolvePath(yield* onlyArgument("deck", positionals)),
      pdf === undefined ? undefined : yield* resolvePath(pdf),
      values["allow-running"] === true,
      Math.max(0, limit),
    );
    if (json !== undefined) {
      yield* files.writeFileString(json, jsonText(result));
    }
    yield* stdio.out(
      `PowerPoint ${result.version}: ${String(result.pages.length)} pages, ${String(splits(result))} words broken across lines\n`,
    );
    return 0;
  }).pipe(
    Effect.catchTags({
      ScriptExit: ({ message, status }) => says(message, status),
      UnreadablePath: ({ message }) => says(`${PROG}: ${message}`, 1),
      PlatformError: ({ message }) => says(`${PROG}: ${message}`, 1),
    }),
    answering({ name: PROG, usage: USAGE, help: HELP }),
  );

if (import.meta.main) {
  startScript((argv) => main(argv, import.meta.dir));
}
