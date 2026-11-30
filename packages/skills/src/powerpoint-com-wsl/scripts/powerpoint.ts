// Measure a deck in desktop PowerPoint on Windows from WSL, and optionally export PowerPoint's own PDF.
//
//     bun --no-env-file --config=/dev/null powerpoint.mjs DECK.pptx [--json OUT.json] [--pdf OUT.pdf] [--allow-running]
//
// Copies the deck and measure.ps1 to a job folder in the Windows user's temp folder, runs it there,
// copies the results out, and deletes the job folder. Stops with exit 3 when PowerPoint is already
// running, unless --allow-running is given, and never quits a PowerPoint it did not start. Exits 2
// for wrong arguments and 1 when PowerPoint could not measure the deck.
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { Duration, Effect, Option, Schema } from "effect";
import * as argparse from "../../lib/argparse.ts";
import { runScript, Stdio } from "../../lib/cli.ts";
import { Processes } from "../../lib/processes.ts";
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
const LIMIT = Duration.seconds(900);
const USAGE = `usage: ${PROG} [-h] [--json JSON] [--pdf PDF] [--allow-running] deck\n`;

export const PARSER: argparse.Parser = {
  prog: PROG,
  positional: "deck",
  options: [
    { flag: "--json", kind: "store" },
    { flag: "--pdf", kind: "store" },
    { flag: "--allow-running", kind: "flag" },
  ],
  usage: USAGE,
  help: `${USAGE}
Measure a deck in desktop PowerPoint on Windows from WSL.

positional arguments:
  deck

options:
  -h, --help       show this help message and exit
  --json JSON      write the measurements here
  --pdf PDF        export PowerPoint's own PDF here
  --allow-running  measure in a PowerPoint that is already open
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

export const measure = Effect.fn("measure")(function* (
  here: string,
  deck: string,
  pdf: string | undefined,
  allowRunning: boolean,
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
    fs.copyFileSync(
      path.join(here, "measure.ps1"),
      path.join(work, "measure.ps1"),
    );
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
    const finished = yield* processes.run({ cmd: command, cwd: work }, LIMIT);
    if (Option.isNone(finished)) {
      return yield* new ScriptExit({
        message: `${PROG}: PowerPoint did not finish measuring ${deck} within ${String(Duration.toSeconds(LIMIT))} s`,
        status: 1,
      });
    }
    const done = finished.value;
    const out = strip(decodeReplace(done.stdout));
    if (done.status === 3) {
      return yield* new ScriptExit({ message: `${PROG}: ${out}`, status: 3 });
    }
    const report = path.join(work, "deck.json");
    if (done.status !== 0 || !fs.existsSync(report)) {
      const err = strip(decodeReplace(done.stderr));
      return yield* new ScriptExit({
        message: `${PROG}: PowerPoint could not measure ${deck}: ${tail(out, 800)} ${tail(err, 800)}`,
        status: 1,
      });
    }
    if (pdf !== undefined) {
      fs.copyFileSync(path.join(work, "deck.pdf"), pdf);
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
    const result = yield* measure(
      here,
      resolvePath(parsed.positional),
      typeof pdf === "string" ? resolvePath(pdf) : undefined,
      parsed.values.get("--allow-running") === true,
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
