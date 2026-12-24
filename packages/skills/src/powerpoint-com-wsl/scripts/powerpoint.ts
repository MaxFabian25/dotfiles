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
import * as fs from "node:fs";
import * as path from "node:path";
import { Clock, Duration, Effect, Option, Schema } from "effect";
import * as argparse from "../../lib/argparse.ts";
import { runScript, Stdio } from "../../lib/cli.ts";
import { Processes } from "../../lib/processes.ts";
import type { Running } from "../../lib/processes.ts";
import {
  decodeReplace,
  decodeUtf8Sig,
  dumps,
  isDict,
  isList,
  len,
  loads,
  resolvePath,
  rmtree,
  rstrip,
  str,
  strip,
  tail,
} from "../../lib/py.ts";
import type { PyValue } from "../../lib/py.ts";

export const PROG = "powerpoint.mjs";
const POWERSHELL = ["powershell.exe", "-NoProfile", "-NonInteractive"];
const USAGE = `usage: ${PROG} [-h] [--json JSON] [--pdf PDF] [--allow-running]
                      [--job-timeout JOB_TIMEOUT]
                      deck
`;

export const PARSER: argparse.Parser = {
  prog: PROG,
  positional: "deck",
  options: [
    { flag: "--json", kind: "store" },
    { flag: "--pdf", kind: "store" },
    { flag: "--allow-running", kind: "flag" },
    { flag: "--job-timeout", kind: "int" },
  ],
  usage: USAGE,
  help: `${USAGE}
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
`,
};

// A stop with a message on stderr and an exit status, as Python's sys.exit(message) and SystemExit(3) were.
export class ScriptExit extends Schema.TaggedError<
  ScriptExit,
  { readonly brand: unique symbol }
>()("ScriptExit", { message: Schema.String, status: Schema.Int }) {}

// Text a program printed, as Python's text mode reads it: UTF-8, with each \r\n or \r as \n.
const text = (bytes: Uint8Array) =>
  new TextDecoder("utf-8", { fatal: true, ignoreBOM: true })
    .decode(bytes)
    .replace(/\r\n?/g, "\n");

const windowsTemp = Effect.gen(function* () {
  const processes = yield* Processes;
  const asked = [...POWERSHELL, "-Command", "[IO.Path]::GetTempPath()"];
  const done = Option.getOrThrow(yield* processes.run({ cmd: asked }));
  if (done.status !== 0) {
    return yield* new ScriptExit({
      message: `${PROG}: ${asked.join(" ")} exited ${String(done.status)}: ${tail(strip(decodeReplace(done.stderr)), 800)}`,
      status: 1,
    });
  }
  const win = rstrip(strip(text(done.stdout)), "\\");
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
      message: `${PROG}: wslpath -u ${win} exited ${String(converted.status)}: ${tail(strip(decodeReplace(converted.stderr)), 800)}`,
      status: 1,
    });
  }
  return { wsl: strip(text(converted.stdout)), win };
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
    const text = yield* Effect.try({
      try: () => fs.readFileSync(path.join(work, "powerpoint.json"), "utf8"),
      catch: () => new ScriptExit({ message: "no record yet", status: 1 }),
    });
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
      strip(decodeReplace(ended.stdout)) ||
      tail(strip(decodeReplace(ended.stderr)), 300),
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
  const stdio = yield* Stdio;
  const temp = yield* windowsTemp;
  const job = `pptcom-${crypto.randomBytes(4).toString("hex")}`;
  const work = path.join(temp.wsl, job);
  const workWin = `${temp.win}\\${job}`;
  yield* Effect.sync(() => {
    fs.mkdirSync(work);
  });
  const body = Effect.gen(function* () {
    for (const script of ["measure.ps1", "own-powerpoint.ps1"]) {
      fs.copyFileSync(path.join(here, script), path.join(work, script));
    }
    fs.copyFileSync(deck, path.join(work, "deck.pptx"));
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
    const err = strip(decodeReplace(yield* driver.stderr));
    if (finished.value === 3) {
      return yield* new ScriptExit({ message: `${PROG}: ${err}`, status: 3 });
    }
    const report = path.join(work, "deck.json");
    if (finished.value !== 0 || !fs.existsSync(report)) {
      const why = err === "" ? "PowerShell printed no error" : tail(err, 800);
      return yield* new ScriptExit({
        message: `${PROG}: PowerPoint could not measure ${deck}: ${why}\n${(yield* endPowerPoint(work, workWin)).said}`,
        status: 1,
      });
    }
    if (pdf !== undefined) {
      fs.copyFileSync(path.join(work, "deck.pdf"), pdf);
    }
    if ((yield* recorded(work))?.before === 0) {
      const end = yield* endPowerPoint(work, workWin);
      if (!end.ended) {
        yield* stdio.err(`${PROG}: ${end.said}\n`);
      }
    }
    return loads(decodeUtf8Sig(fs.readFileSync(report)));
  });
  const cleanup = Effect.gen(function* () {
    rmtree(work);
    if (fs.existsSync(work)) {
      yield* stdio.err(`${PROG}: could not delete the job folder ${work}\n`);
    }
  });
  return yield* body.pipe(Effect.ensuring(cleanup));
});

// result[key], which fails as Python's KeyError did where the key is missing.
const item = (value: PyValue, key: string | number): PyValue => {
  if (typeof key === "string" && isDict(value) && value.has(key)) {
    return value.get(key) ?? null;
  }
  if (typeof key === "number" && isList(value) && key < value.length) {
    return value[key] ?? null;
  }
  throw new TypeError(`${str(value)} has no ${String(key)}`);
};

const list = (value: PyValue): Array<PyValue> => {
  if (isList(value)) {
    return value;
  }
  if (isDict(value)) {
    return [...value.keys()];
  }
  if (typeof value === "string") {
    return Array.from(value);
  }
  throw new TypeError(`${str(value)} is not iterable`);
};

// How many words PowerPoint broke across lines, in text boxes and table cells.
export const splits = (result: PyValue) => {
  const shapes = list(item(result, "pages")).flatMap((page) =>
    list(item(page, "shapes")),
  );
  const texts = [
    ...shapes.flatMap((shape) =>
      isDict(shape) && shape.has("text") ? [item(shape, "text")] : [],
    ),
    ...shapes.flatMap((shape) => {
      const rows = isDict(shape)
        ? (shape.get("rows") ?? [])
        : item(shape, "rows");
      return list(rows).flatMap((row) => list(item(row, "cells")));
    }),
  ];
  return texts.reduce<number>((total, found) => {
    const broken = isDict(found)
      ? (found.get("splits") ?? [])
      : item(found, "splits");
    return total + len(broken);
  }, 0);
};

export const main = (argv: ReadonlyArray<string>, here: string) =>
  Effect.gen(function* () {
    const stdio = yield* Stdio;
    const parsed = argparse.parse(PARSER, argv);
    if (parsed.kind === "exit") {
      yield* stdio.out(parsed.out);
      yield* stdio.err(parsed.err);
      return parsed.status;
    }
    const json = parsed.values.get("--json");
    const pdf = parsed.values.get("--pdf");
    const limit = parsed.values.get("--job-timeout");
    const result = yield* measure(
      here,
      resolvePath(parsed.positional),
      typeof pdf === "string" ? resolvePath(pdf) : undefined,
      parsed.values.get("--allow-running") === true,
      typeof limit === "bigint" ? Math.max(0, Number(limit)) : 900,
    ).pipe(
      Effect.catchTag("ScriptExit", (stopped) =>
        stdio.err(`${stopped.message}\n`).pipe(Effect.as(stopped.status)),
      ),
    );
    if (typeof result === "number") {
      return result;
    }
    if (typeof json === "string") {
      fs.writeFileSync(json, dumps(result), "utf8");
    }
    const count = splits(result);
    yield* stdio.out(
      `PowerPoint ${str(item(result, "version"))}: ${String(len(item(result, "pages")))} pages, ${String(count)} words broken across lines\n`,
    );
    return 0;
  });

if (import.meta.main) {
  runScript(
    main(process.argv.slice(2), import.meta.dir).pipe(
      Effect.provide(Processes.layer),
    ),
  );
}
