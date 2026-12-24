// The logic of scripts/excel.ts, kept out of that entry point so that scripts/test_fixtures.ts can share it: a
// bundle moves a module that two entry points share into scripts/lib/, where it is no entry point of its own.
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { Clock, Duration, Effect, Option, Schema } from "effect";
import * as argparse from "../lib/argparse.ts";
import { Stdio } from "../lib/cli.ts";
import { Processes } from "../lib/processes.ts";
import {
  contains,
  decodeReplace,
  decodeUtf8Sig,
  dumps,
  get,
  int,
  isDict,
  isList,
  len,
  loads,
  or,
  parseFloat,
  parseInt,
  pathText,
  resolvePath,
  rmtree,
  rstrip,
  str,
  strip,
  tail,
  truthy,
} from "../lib/py.ts";
import type { PyDict, PyValue } from "../lib/py.ts";

export const PROG = "excel.mjs";
const POWERSHELL = ["powershell.exe", "-NoProfile", "-NonInteractive"];
// A sheet name in single quotes at the start of a REF, with each apostrophe in it doubled. Excel allows = in one.
const QUOTED_SHEET = /^'(?:[^']|'')+'!/;

const USAGE = `usage: ${PROG} [-h] [--read REF] [--set REF=VALUE] [--save SAVE]
                 [--json JSON] [--job-timeout JOB_TIMEOUT]
                 [--calc-timeout CALC_TIMEOUT]
                 workbook
`;

export const PARSER: argparse.Parser = {
  prog: PROG,
  positional: "workbook",
  options: [
    { flag: "--read", kind: "append" },
    { flag: "--set", kind: "append" },
    { flag: "--save", kind: "store" },
    { flag: "--json", kind: "store" },
    { flag: "--job-timeout", kind: "int" },
    { flag: "--calc-timeout", kind: "int" },
    { flag: "--test-hold", kind: "int" },
    { flag: "--test-tag", kind: "store" },
  ],
  usage: USAGE,
  help: `${USAGE}
Check a workbook in desktop Excel on Windows from WSL.

positional arguments:
  workbook

options:
  -h, --help            show this help message and exit
  --read REF
  --set REF=VALUE
  --save SAVE           keep the copy Excel saved here
  --json JSON           write the result here
  --job-timeout JOB_TIMEOUT
  --calc-timeout CALC_TIMEOUT
`,
};

// A stop the script makes with a message on stderr and exit status 1, as Python's sys.exit(message) did.
export class ScriptExit extends Schema.TaggedError<
  ScriptExit,
  { readonly brand: unique symbol }
>()("ScriptExit", { message: Schema.String }) {}

// A --set VALUE as JSON: a whole number, a float, true, false, null, or the text itself.
export const value = (text: string): PyValue => {
  const whole = parseInt(text);
  if (whole !== undefined) {
    return whole;
  }
  const real = parseFloat(text);
  if (real !== undefined) {
    return real;
  }
  const lowered = text.toLowerCase();
  if (lowered === "true" || lowered === "false") {
    return lowered === "true";
  }
  return lowered === "null" ? null : text;
};

// The REF and the VALUE of a --set REF=VALUE, or none when it holds no = to cut at.
//
// The cut is the first = after a quoted sheet name, where the REF opens with one, so that every address a read
// gives can be set, and the first = otherwise. The = of a formula stays with the VALUE, as in REF==0.1.
export const splitSet = (
  item: string,
): readonly [string, string] | undefined => {
  const quoted = QUOTED_SHEET.exec(item);
  const cut = item.indexOf("=", quoted === null ? 0 : quoted[0].length);
  return cut >= 0 ? [item.slice(0, cut), item.slice(cut + 1)] : undefined;
};

// Text a program printed, as Python's text mode reads it: UTF-8, with each \r\n or \r as \n.
const text = (bytes: Uint8Array) =>
  new TextDecoder("utf-8", { fatal: true, ignoreBOM: true })
    .decode(bytes)
    .replace(/\r\n?/g, "\n");

// The Windows user's temp folder, as a WSL path and as Windows gives it.
export const windowsTemp = Effect.fn("windowsTemp")(function* (prog: string) {
  const processes = yield* Processes;
  const asked = [...POWERSHELL, "-Command", "[IO.Path]::GetTempPath()"];
  const done = Option.getOrThrow(yield* processes.run({ cmd: asked }));
  if (done.status !== 0) {
    return yield* new ScriptExit({
      message: `${prog}: ${asked.join(" ")} exited ${String(done.status)}: ${tail(strip(decodeReplace(done.stderr)), 800)}`,
    });
  }
  const win = rstrip(strip(text(done.stdout)), "\\");
  if (win === "") {
    return yield* new ScriptExit({
      message: `${prog}: Windows did not report a temp folder`,
    });
  }
  const converted = Option.getOrThrow(
    yield* processes.run({ cmd: ["wslpath", "-u", win] }),
  );
  if (converted.status !== 0) {
    return yield* new ScriptExit({
      message: `${prog}: wslpath -u ${win} exited ${String(converted.status)}: ${tail(strip(decodeReplace(converted.stderr)), 800)}`,
    });
  }
  return { wsl: strip(text(converted.stdout)), win };
});

// The process ID the job wrote, or none while the file is missing or still empty.
export const recorded = (pidFile: string) => {
  try {
    return parseInt(decodeUtf8Sig(fs.readFileSync(pidFile)));
  } catch {
    return undefined;
  }
};

// The file's modification time in seconds, as Python's st_mtime gives it.
const modified = (file: string) => {
  const nanoseconds = fs.statSync(file, { bigint: true }).mtimeNs;
  return (
    Number(nanoseconds / 1_000_000_000n) +
    Number(nanoseconds % 1_000_000_000n) * 1e-9
  );
};

// Stop the process whose ID the job wrote, if it is still the named program and started before the job wrote it.
//
// A process that started later only reuses the ID of one that has ended. The file's time is rounded up to the
// second, which is as fine as the comparison on Windows is given.
export const stop = Effect.fn("stop")(function* (
  pidFile: string,
  program: string,
) {
  const processes = yield* Processes;
  const pid = recorded(pidFile);
  if (pid === undefined) {
    return undefined;
  }
  const id = pid.value.toString();
  const written = String(Math.ceil(modified(pidFile)));
  const script =
    `$p = Get-Process -Id ${id} -ErrorAction SilentlyContinue; ` +
    `$written = [DateTimeOffset]::FromUnixTimeSeconds(${written}).UtcDateTime; ` +
    `if (-not $p) { 'gone' } ` +
    `elseif ($p.ProcessName -ne '${program}') { 'gone; the ID now belongs to ' + $p.ProcessName } ` +
    `elseif ($p.StartTime.ToUniversalTime() -gt $written) { 'gone; the ID now belongs to a process started ' + $p.StartTime.ToUniversalTime().ToString('o') + ', after ' + $written.ToString('o') } ` +
    `else { $why = ''; try { Stop-Process -Id ${id} -Force -ErrorAction Stop } catch { $why = ': ' + $_.Exception.Message }; ` +
    `if ($p.WaitForExit(60000)) { 'stopped' } else { 'still running' + $why } }`;
  const done = yield* processes.run(
    { cmd: [...POWERSHELL, "-Command", script] },
    Duration.seconds(120),
  );
  const outcome = Option.match(done, {
    onNone: () => "the stop did not answer",
    onSome: (finished) => strip(text(finished.stdout)),
  });
  const said: PyDict = new Map<string, PyValue>([
    ["pid", pid],
    ["program", program],
    ["outcome", outcome === "" ? "the stop printed nothing" : outcome],
  ]);
  return said;
});

// Delete the Office log files of the session of the job's Excel, which the job did not get to delete itself.
export const officeLogs = Effect.fn("officeLogs")(function* (
  work: string,
  workWin: string,
) {
  const processes = yield* Processes;
  const done = yield* processes.run(
    {
      cmd: [
        ...POWERSHELL,
        "-ExecutionPolicy",
        "Bypass",
        "-File",
        `${workWin}\\office-logs.ps1`,
        "-Dir",
        workWin,
      ],
      cwd: work,
    },
    Duration.seconds(120),
  );
  if (Option.isNone(done)) {
    return new Map<string, PyValue>([
      ["reason", "the deletion did not answer"],
    ]);
  }
  return deletion(text(done.value.stdout), text(done.value.stderr));
});

// What office-logs.ps1 printed, or why it printed no result.
const deletion = (stdout: string, stderr: string): PyValue => {
  try {
    return loads(stdout);
  } catch {
    const why = tail(strip(stderr), 300);
    return new Map<string, PyValue>([
      [
        "reason",
        `the deletion printed no result: ${why === "" ? "and no error" : why}`,
      ],
    ]);
  }
};

const item = (value: PyValue, key: string) => {
  if (isDict(value) && value.has(key)) {
    return value.get(key) ?? null;
  }
  throw new TypeError(`no ${key} in ${str(value)}`);
};

const entries = (value: PyValue): Array<[string, PyValue]> => {
  if (!truthy(value)) {
    return [];
  }
  if (isDict(value)) {
    return [...value];
  }
  throw new TypeError(`${str(value)} has no items()`);
};

// How many Office log files of the job's Excel stayed, or unknown when the deletion gave a reason and counted no file
// left, such as when it found no session or failed.
export const leftLogs = (result: PyDict): PyValue => {
  const logs = or(
    or(result.get("office_logs"), get(item(result, "runner"), "office_logs")),
    new Map(),
  );
  return truthy(get(logs, "reason")) && !truthy(get(logs, "left"))
    ? "unknown"
    : get(logs, "left");
};

// How many reads failed, and a sentence for each kind of answer the result lacks: a read, or a sheet's error scan.
export const unanswered = (
  result: PyDict,
): readonly [number, Array<string>] => {
  // A REF that fails at every stage counts once for each, because each stage's value is missing.
  const stages: Array<[string, PyValue]> = [
    ["at open", get(result, "base")],
    ["after the sets", get(result, "after")],
    [
      "after the save and reopen",
      get(or(get(result, "reopened"), new Map()), "values"),
    ],
  ];
  const reads = stages.flatMap(([stage, found]) =>
    entries(found).map(([ref, entry]) => ({ ref, stage, entry })),
  );
  const failed = reads.filter((read) => contains(read.entry, "read_error"));
  const said: Array<string> = [];
  const [first] = failed;
  if (first !== undefined) {
    said.push(
      `${String(failed.length)} of ${String(reads.length)} reads failed; the first is ${first.ref} ${first.stage}: ${str(item(first.entry, "read_error"))}`,
    );
  }
  const skipped = or(get(result, "errors_unscanned"), []);
  if (truthy(skipped)) {
    if (!isList(skipped)) {
      throw new TypeError("errors_unscanned is no list");
    }
    const count = skipped.length;
    const head = skipped[0] ?? null;
    said.push(
      `the error scan could not list the error cells of ${String(count)} sheet${count > 1 ? "s" : ""}; ` +
        `the first is ${str(item(head, "sheet"))}: ${str(item(head, "reason"))}`,
    );
  }
  return [failed.length, said];
};

// Fail a result that lacks an answer, keeping what Excel itself said went wrong.
//
// Where Excel finished, the copy it saved is whole. The result is not: a caller that reads only ok or the exit
// status would take a read that failed for an empty value, or a sheet nobody scanned for one without errors.
export const settle = (result: PyDict) => {
  const gaps = unanswered(result)[1];
  if (gaps.length > 0) {
    const error = get(result, "error");
    if (truthy(error) && typeof error !== "string") {
      throw new TypeError("sequence item 0: expected str instance");
    }
    result.set("ok", false);
    result.set(
      "error",
      [
        ...(typeof error === "string" && error !== "" ? [error] : []),
        ...gaps,
      ].join("; "),
    );
  }
};

const exists = (file: string) => fs.existsSync(file);

export interface Job {
  readonly book: string;
  readonly read: ReadonlyArray<string>;
  readonly sets: ReadonlyArray<PyDict>;
  readonly save: string | undefined;
  readonly jobTimeout: bigint;
  readonly calcTimeout: bigint;
  readonly hold: bigint;
  readonly tag: string; // what the job folder's name starts with after xlcom-, for test_fixtures.mjs to know its own
}

export const runJob = Effect.fn("runJob")(function* (here: string, job: Job) {
  const processes = yield* Processes;
  const stdio = yield* Stdio;
  const temp = yield* windowsTemp(PROG);
  const name = `xlcom-${job.tag}${crypto.randomBytes(4).toString("hex")}`;
  const work = path.join(temp.wsl, name);
  const workWin = `${temp.win}\\${name}`;
  yield* Effect.sync(() => {
    fs.mkdirSync(work);
  });
  const stopped: Array<PyValue> = [];
  const runner: PyDict = new Map<string, PyValue>([
    ["job_timeout_s", int(job.jobTimeout)],
    ["timed_out", false],
    ["stopped", stopped],
  ]);
  const body = Effect.gen(function* () {
    yield* Effect.sync(() => {
      for (const script of ["excel-job.ps1", "office-logs.ps1"]) {
        fs.copyFileSync(path.join(here, script), path.join(work, script));
      }
      fs.copyFileSync(job.book, path.join(work, "in.xlsx"));
      const spec: PyDict = new Map<string, PyValue>([
        ["workbook", `${workWin}\\in.xlsx`],
        ["out", `${workWin}\\out.xlsx`],
        ["read", [...job.read]],
        ["set", [...job.sets]],
        ["calc_timeout_s", int(job.calcTimeout)],
        ["hold_s", int(job.hold)],
      ]);
      fs.writeFileSync(path.join(work, "job.json"), dumps(spec), "utf8");
    });
    let said: Uint8Array = new Uint8Array();
    const driver = yield* processes.start({
      cmd: [
        ...POWERSHELL,
        "-ExecutionPolicy",
        "Bypass",
        "-File",
        `${workWin}\\excel-job.ps1`,
        "-Job",
        `${workWin}\\job.json`,
      ],
      cwd: work,
    });
    const limit = Duration.seconds(Math.max(0, Number(job.jobTimeout)));
    const ended = yield* driver.wait(limit);
    const pidFile = path.join(work, "excel.pid");
    if (Option.isSome(ended)) {
      said = yield* driver.stderr;
    } else {
      runner.set("timed_out", true);
      // A limit that falls while Excel is starting finds no process ID yet. Ending PowerShell then would leave
      // that Excel running with nothing to find it by, so give the job a moment to write the ID first.
      const deadline = (yield* Clock.currentTimeMillis) + 60_000;
      while (
        recorded(pidFile) === undefined &&
        driver.running() &&
        (yield* Clock.currentTimeMillis) < deadline
      ) {
        yield* Effect.sleep(Duration.millis(200));
      }
    }
    const report = path.join(work, "result.json");
    const timedOut = runner.get("timed_out") === true;
    if (timedOut || !exists(report)) {
      // The job's PowerShell is past its limit, or ended before it could quit its Excel.
      for (const [file, program] of [
        ["excel.pid", "EXCEL"],
        ["ps.pid", "powershell"],
      ] as const) {
        if (program === "powershell" && !driver.running()) {
          continue; // It has ended, so its ID could only name another process by now.
        }
        const outcome = yield* stop(path.join(work, file), program);
        if (outcome !== undefined) {
          stopped.push(outcome);
        }
      }
      if (recorded(pidFile) !== undefined) {
        runner.set("office_logs", yield* officeLogs(work, workWin));
      }
    }
    if (driver.running()) {
      yield* driver.kill;
    }
    let result: PyDict;
    if (exists(report)) {
      const found = loads(decodeUtf8Sig(fs.readFileSync(report)));
      if (!isDict(found)) {
        return yield* new ScriptExit({
          message: `${PROG}: result.json holds no object`,
        });
      }
      result = found;
    } else {
      const why = strip(decodeReplace(said));
      const reason = timedOut
        ? " (timed out)"
        : `: ${why === "" ? "PowerShell printed no error" : tail(why, 800)}`;
      result = new Map<string, PyValue>([
        ["ok", false],
        ["error", `the job ended without a result${reason}`],
      ]);
    }
    if (job.save !== undefined && truthy(result.get("ok"))) {
      fs.copyFileSync(path.join(work, "out.xlsx"), job.save);
      result.set("saved", job.save);
    }
    settle(result);
    result.set("runner", runner);
    return result;
  });
  const cleanup = Effect.gen(function* () {
    for (let attempt = 0; attempt < 20; attempt += 1) {
      // An Excel that has just ended can hold its workbook for a moment longer.
      rmtree(work);
      if (!exists(work)) {
        break;
      }
      yield* Effect.sleep(Duration.millis(500));
    }
    if (exists(work)) {
      yield* stdio.err(`${PROG}: could not delete the job folder ${work}\n`);
    }
  });
  return yield* body.pipe(Effect.ensuring(cleanup));
});

const isFile = (file: string) => {
  try {
    return fs.statSync(file).isFile();
  } catch {
    return false;
  }
};

const write = (stdio: Stdio["Service"], parsed: argparse.Parsed) =>
  Effect.gen(function* () {
    if (parsed.kind === "exit") {
      yield* stdio.out(parsed.out);
      yield* stdio.err(parsed.err);
    }
  });

export const main = (argv: ReadonlyArray<string>, here: string) =>
  Effect.gen(function* () {
    const stdio = yield* Stdio;
    const parsed = argparse.parse(PARSER, argv);
    if (parsed.kind === "exit") {
      yield* write(stdio, parsed);
      return parsed.status;
    }
    const option = (flag: string) => parsed.values.get(flag);
    const workbook = parsed.positional;
    if (!isFile(workbook)) {
      const refused = argparse.error(
        PARSER,
        `${pathText(workbook)} is not a file`,
      );
      yield* write(stdio, refused);
      return 2;
    }
    const sets: Array<PyDict> = [];
    const given = option("--set");
    for (const set of typeof given === "object" ? given : []) {
      const cut = splitSet(set);
      if (cut === undefined) {
        yield* write(
          stdio,
          argparse.error(PARSER, `--set needs REF=VALUE, not ${set}`),
        );
        return 2;
      }
      sets.push(
        new Map<string, PyValue>([
          ["ref", cut[0]],
          ["value", value(cut[1])],
        ]),
      );
    }
    const read = option("--read");
    const save = option("--save");
    const tag = option("--test-tag");
    const number = (flag: string, otherwise: bigint) => {
      const found = option(flag);
      return typeof found === "bigint" ? found : otherwise;
    };
    const result = yield* runJob(here, {
      book: resolvePath(workbook),
      read: typeof read === "object" ? read : [],
      sets,
      save: typeof save === "string" ? resolvePath(save) : undefined,
      jobTimeout: number("--job-timeout", 300n),
      calcTimeout: number("--calc-timeout", 120n),
      hold: number("--test-hold", 0n),
      tag: typeof tag === "string" ? tag : "",
    }).pipe(
      Effect.catchTag("ScriptExit", (stopped) =>
        stdio.err(`${stopped.message}\n`).pipe(Effect.as(undefined)),
      ),
    );
    if (result === undefined) {
      return 1;
    }
    const json = option("--json");
    if (typeof json === "string") {
      yield* Effect.sync(() => {
        fs.writeFileSync(json, dumps(result, 1), "utf8");
      });
      const load = get(or(result.get("open"), new Map()), "load");
      const listed = (key: string) => len(or(result.get(key), []));
      yield* stdio.out(
        `${PROG}: ok=${str(get(result, "ok"))} load=${str(load)} errors=${String(listed("errors"))} ` +
          `unscanned_sheets=${String(listed("errors_unscanned"))} read_errors=${String(unanswered(result)[0])} ` +
          `office_logs_left=${str(leftLogs(result))} error=${str(get(result, "error"))}\n`,
      );
    } else {
      yield* stdio.out(`${dumps(result, 1)}\n`);
    }
    return truthy(result.get("ok")) ? 0 : 1;
  });
