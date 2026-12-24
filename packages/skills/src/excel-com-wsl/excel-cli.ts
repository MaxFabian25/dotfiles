// The logic of scripts/excel.ts, kept out of that entry point so that scripts/test_fixtures.ts can share it: a
// bundle moves a module that two entry points share into scripts/lib/, where it is no entry point of its own.
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import {
  Clock,
  Duration,
  Effect,
  FileSystem,
  Option,
  Result,
  Schema,
} from "effect";
import { jsonText } from "@dotfiles/platform/json";
import {
  answering,
  numberIn,
  onlyArgument,
  readArguments,
  wholeNumber,
  WrongArguments,
} from "../lib/arguments.ts";
import { Stdio } from "../lib/cli.ts";
import { jsonReader } from "../lib/json.ts";
import { resolvePath } from "../lib/paths.ts";
import { printedPath, Processes } from "../lib/processes.ts";

export const PROG = "excel.mjs";
const POWERSHELL = ["powershell.exe", "-NoProfile", "-NonInteractive"];
// A sheet name in single quotes at the start of a REF, with each apostrophe in it doubled. Excel allows = in one.
const QUOTED_SHEET = /^'(?:[^']|'')+'!/;

const USAGE = `usage: ${PROG} [-h] [--read REF] [--set REF=VALUE] [--save SAVE]
                 [--json JSON] [--job-timeout JOB_TIMEOUT]
                 [--calc-timeout CALC_TIMEOUT]
                 workbook
`;

const HELP = `${USAGE}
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
`;

const OPTIONS = {
  read: { type: "string", multiple: true },
  set: { type: "string", multiple: true },
  save: { type: "string" },
  json: { type: "string" },
  "job-timeout": { type: "string", default: "300" },
  "calc-timeout": { type: "string", default: "120" },
  "test-hold": { type: "string", default: "0" },
  "test-tag": { type: "string", default: "" },
} as const;

// What one REF gave, a read_error among it when the read failed.
const Reads = Schema.Record(
  Schema.String,
  Schema.StructWithRest(
    Schema.Struct({ read_error: Schema.optionalKey(Schema.String) }),
    [Schema.Record(Schema.String, Schema.Json)],
  ),
);

const maybe = <S extends Schema.Constraint>(schema: S) =>
  Schema.optionalKey(Schema.NullOr(schema));

// What office-logs.ps1 prints, or a reason alone when it printed nothing.
const Logs = Schema.StructWithRest(
  Schema.Struct({
    left: maybe(Schema.Finite),
    reason: maybe(Schema.String),
  }),
  [Schema.Record(Schema.String, Schema.Json)],
);
type Logs = typeof Logs.Type;

// What excel-job.ps1 writes into result.json, with the parts that this program reads named.
const JobResult = Schema.StructWithRest(
  Schema.Struct({
    ok: Schema.Boolean,
    error: maybe(Schema.String),
    open: maybe(
      Schema.StructWithRest(Schema.Struct({ load: maybe(Schema.String) }), [
        Schema.Record(Schema.String, Schema.Json),
      ]),
    ),
    base: maybe(Reads),
    after: maybe(Reads),
    reopened: maybe(
      Schema.StructWithRest(Schema.Struct({ values: maybe(Reads) }), [
        Schema.Record(Schema.String, Schema.Json),
      ]),
    ),
    errors: maybe(Schema.Array(Schema.String)),
    errors_unscanned: maybe(
      Schema.Array(
        Schema.Struct({ sheet: Schema.String, reason: Schema.String }),
      ),
    ),
    office_logs: maybe(Logs),
  }),
  [Schema.Record(Schema.String, Schema.Json)],
);
export type JobResult = typeof JobResult.Type;

const readResult = jsonReader(JobResult);
const readLogs = jsonReader(Logs);

// A stop the script makes with a message on stderr and exit status 1.
export class ScriptExit extends Schema.TaggedError<
  ScriptExit,
  { readonly brand: unique symbol }
>()("ScriptExit", { message: Schema.String }) {}

// A --set VALUE as JSON: a finite number, true, false, null, or the text itself.
export const value = (text: string) => {
  const lowered = text.toLowerCase();
  if (lowered === "true" || lowered === "false") {
    return lowered === "true";
  }
  return lowered === "null" ? null : (numberIn(text) ?? text);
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

// The end of what a program said went wrong, or what to say when it said nothing.
const ending = (said: Uint8Array | string, silence: string, count = 800) =>
  (typeof said === "string" ? said : new TextDecoder().decode(said))
    .trim()
    .slice(-count) || silence;

// Text a program printed, with each \r\n or \r as \n and U+FFFD for each byte that is no UTF-8.
const text = (bytes: Uint8Array) =>
  new TextDecoder("utf-8", { ignoreBOM: true })
    .decode(bytes)
    .replace(/\r\n?/g, "\n");

// The Windows user's temp folder, as a WSL path and as Windows gives it.
export const windowsTemp = Effect.fn("windowsTemp")(function* (prog: string) {
  const processes = yield* Processes;
  const asked = [...POWERSHELL, "-Command", "[IO.Path]::GetTempPath()"];
  const done = Option.getOrThrow(yield* processes.run({ cmd: asked }));
  if (done.status !== 0) {
    return yield* new ScriptExit({
      message: `${prog}: ${asked.join(" ")} exited ${String(done.status)}: ${ending(done.stderr, "")}`,
    });
  }
  const win = (yield* printedPath("powershell.exe", done.stdout)).replace(
    /\\+$/,
    "",
  );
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
      message: `${prog}: wslpath -u ${win} exited ${String(converted.status)}: ${ending(converted.stderr, "")}`,
    });
  }
  return { wsl: yield* printedPath("wslpath", converted.stdout), win };
});

// The process ID the job wrote, or none while the file is missing or still empty.
export const recorded = Effect.fnUntraced(function* (pidFile: string) {
  const files = yield* FileSystem.FileSystem;
  const id = yield* files.readFileString(pidFile).pipe(
    Effect.map((written) => written.trim()),
    Effect.orElseSucceed(() => ""),
  );
  return /^\d+$/.test(id) ? Number(id) : undefined;
});

// The file's modification time, rounded up to the second. The FileSystem service gives whole milliseconds, which would
// put a file that was written just after a full second before a process that started in the same millisecond.
const modified = (file: string) =>
  Effect.try({
    try: () => {
      const nanoseconds = fs.statSync(file, { bigint: true }).mtimeNs;
      return Number((nanoseconds + 999_999_999n) / 1_000_000_000n);
    },
    catch: (error) => (error instanceof Error ? error.message : String(error)),
  });

// Stop the process whose ID the job wrote, if it is still the named program and started before the job wrote it.
//
// A process that started later only reuses the ID of one that has ended. The file's time is rounded up to the
// second, which is as fine as the comparison on Windows is given.
export const stop = Effect.fn("stop")(function* (
  pidFile: string,
  program: string,
) {
  const processes = yield* Processes;
  const pid = yield* recorded(pidFile);
  if (pid === undefined) {
    return undefined;
  }
  const id = String(pid);
  const time = yield* Effect.result(modified(pidFile));
  if (Result.isFailure(time)) {
    return { pid, program, outcome: `not stopped: ${time.failure}` };
  }
  const written = String(time.success);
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
    onSome: (finished) =>
      text(finished.stdout).trim() || "the stop printed nothing",
  });
  return { pid, program, outcome };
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
    return { reason: "the deletion did not answer" };
  }
  const { stdout, stderr } = done.value;
  return yield* Effect.orElseSucceed(readLogs(text(stdout)), (): Logs => ({
    reason: `the deletion printed no result: ${ending(stderr, "and no error", 300)}`,
  }));
});

// How many Office log files of the job's Excel stayed, or unknown when the deletion gave a reason and counted no file
// left, such as when it found no session or failed.
export const leftLogs = (result: {
  readonly office_logs?: Logs | null;
  readonly runner: { readonly office_logs?: Logs };
}) => {
  const logs = result.office_logs ?? result.runner.office_logs;
  return logs?.reason && !logs.left ? "unknown" : (logs?.left ?? null);
};

// How many reads failed, and a sentence for each kind of answer the result lacks: a read, or a sheet's error scan.
export const unanswered = (
  result: Pick<JobResult, "base" | "after" | "reopened" | "errors_unscanned">,
): readonly [number, Array<string>] => {
  // A REF that fails at every stage counts once for each, because each stage's value is missing.
  const stages = [
    ["at open", result.base],
    ["after the sets", result.after],
    ["after the save and reopen", result.reopened?.values],
  ] as const;
  const reads = stages.flatMap(([stage, found]) =>
    Object.entries(found ?? {}).map(([ref, { read_error }]) => ({
      ref,
      stage,
      read_error,
    })),
  );
  const failed = reads.filter(({ read_error }) => read_error !== undefined);
  const said: Array<string> = [];
  const [first] = failed;
  if (first !== undefined) {
    said.push(
      `${String(failed.length)} of ${String(reads.length)} reads failed; the first is ${first.ref} ${first.stage}: ${String(first.read_error)}`,
    );
  }
  const skipped = result.errors_unscanned ?? [];
  const [head] = skipped;
  if (head !== undefined) {
    said.push(
      `the error scan could not list the error cells of ${String(skipped.length)} sheet${skipped.length > 1 ? "s" : ""}; ` +
        `the first is ${head.sheet}: ${head.reason}`,
    );
  }
  return [failed.length, said];
};

// Fail a result that lacks an answer, keeping what Excel itself said went wrong.
//
// Where Excel finished, the copy it saved is whole. The result is not: a caller that reads only ok or the exit
// status would take a read that failed for an empty value, or a sheet nobody scanned for one without errors.
export const settle = (result: JobResult): JobResult => {
  const gaps = unanswered(result)[1];
  return gaps.length === 0
    ? result
    : {
        ...result,
        ok: false,
        error: [...(result.error ? [result.error] : []), ...gaps].join("; "),
      };
};

export interface Job {
  readonly book: string;
  readonly read: ReadonlyArray<string>;
  readonly sets: ReadonlyArray<{
    readonly ref: string;
    readonly value: ReturnType<typeof value>;
  }>;
  readonly save: string | undefined;
  readonly jobTimeout: number;
  readonly calcTimeout: number;
  readonly hold: number;
  readonly tag: string; // what the job folder's name starts with after xlcom-, for test_fixtures.mjs to know its own
}

// What this program itself saw of a job.
interface Runner {
  readonly job_timeout_s: number;
  timed_out: boolean;
  readonly stopped: Array<{
    readonly pid: number;
    readonly program: string;
    readonly outcome: string;
  }>;
  office_logs?: Logs;
}

export const runJob = Effect.fn("runJob")(function* (here: string, job: Job) {
  const processes = yield* Processes;
  const files = yield* FileSystem.FileSystem;
  const stdio = yield* Stdio;
  const temp = yield* windowsTemp(PROG);
  const name = `xlcom-${job.tag}${crypto.randomBytes(4).toString("hex")}`;
  const work = path.join(temp.wsl, name);
  const workWin = `${temp.win}\\${name}`;
  yield* files.makeDirectory(work);
  const runner: Runner = {
    job_timeout_s: job.jobTimeout,
    timed_out: false,
    stopped: [],
  };
  const body = Effect.gen(function* () {
    for (const script of ["excel-job.ps1", "office-logs.ps1"]) {
      yield* files.copyFile(path.join(here, script), path.join(work, script));
    }
    yield* files.copyFile(job.book, path.join(work, "in.xlsx"));
    yield* files.writeFileString(
      path.join(work, "job.json"),
      jsonText({
        workbook: `${workWin}\\in.xlsx`,
        out: `${workWin}\\out.xlsx`,
        read: job.read,
        set: job.sets,
        calc_timeout_s: job.calcTimeout,
        hold_s: job.hold,
      }),
    );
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
    const limit = Duration.seconds(Math.max(0, job.jobTimeout));
    const ended = yield* driver.wait(limit);
    const pidFile = path.join(work, "excel.pid");
    if (Option.isSome(ended)) {
      said = yield* driver.stderr;
    } else {
      runner.timed_out = true;
      // A limit that falls while Excel is starting finds no process ID yet. Ending PowerShell then would leave
      // that Excel running with nothing to find it by, so give the job a moment to write the ID first.
      const deadline = (yield* Clock.currentTimeMillis) + 60_000;
      while (
        (yield* recorded(pidFile)) === undefined &&
        driver.running() &&
        (yield* Clock.currentTimeMillis) < deadline
      ) {
        yield* Effect.sleep(Duration.millis(200));
      }
    }
    const report = path.join(work, "result.json");
    if (runner.timed_out || !(yield* files.exists(report))) {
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
          runner.stopped.push(outcome);
        }
      }
      if ((yield* recorded(pidFile)) !== undefined) {
        runner.office_logs = yield* officeLogs(work, workWin);
      }
    }
    if (driver.running()) {
      yield* driver.kill;
    }
    const result: JobResult = (yield* files.exists(report))
      ? yield* Effect.mapError(
          readResult(yield* files.readFileString(report)),
          (error) =>
            new ScriptExit({
              message: `${PROG}: result.json holds no job result: ${error.message.replaceAll("\n", " ")}`,
            }),
        )
      : {
          ok: false,
          error: `the job ended without a result${runner.timed_out ? " (timed out)" : `: ${ending(said, "PowerShell printed no error")}`}`,
        };
    if (job.save === undefined || !result.ok) {
      return { ...settle(result), runner };
    }
    const { save } = job;
    yield* Effect.mapError(
      files.copyFile(path.join(work, "out.xlsx"), save),
      ({ message }) =>
        new ScriptExit({
          message: `${PROG}: could not write ${save}: ${message}`,
        }),
    );
    return { ...settle(result), saved: save, runner };
  });
  const cleanup = Effect.gen(function* () {
    const left = Effect.orElseSucceed(files.exists(work), () => true);
    for (let attempt = 0; attempt < 20; attempt += 1) {
      // An Excel that has just ended can hold its workbook for a moment longer.
      yield* Effect.ignore(
        files.remove(work, { recursive: true, force: true }),
      );
      if (!(yield* left)) {
        break;
      }
      yield* Effect.sleep(Duration.millis(500));
    }
    if (yield* left) {
      yield* stdio.err(`${PROG}: could not delete the job folder ${work}\n`);
    }
  });
  return yield* body.pipe(Effect.ensuring(cleanup));
});

// Says why the program stops, and gives its exit status.
const says = (message: string) =>
  Effect.gen(function* () {
    const stdio = yield* Stdio;
    yield* stdio.err(`${message}\n`);
    return 1;
  });

export const main = (argv: ReadonlyArray<string>, here: string) =>
  Effect.gen(function* () {
    const files = yield* FileSystem.FileSystem;
    const stdio = yield* Stdio;
    const { values, positionals } = yield* readArguments(argv, OPTIONS);
    const workbook = yield* onlyArgument("workbook", positionals);
    const jobTimeout = yield* wholeNumber(
      "--job-timeout",
      values["job-timeout"],
    );
    const calcTimeout = yield* wholeNumber(
      "--calc-timeout",
      values["calc-timeout"],
    );
    const hold = yield* wholeNumber("--test-hold", values["test-hold"]);
    const found = yield* Effect.option(files.stat(workbook));
    if (Option.isNone(found) || found.value.type !== "File") {
      return yield* new WrongArguments({
        message: `${workbook} is not a file`,
      });
    }
    const sets: Array<Job["sets"][number]> = [];
    for (const set of values.set ?? []) {
      const cut = splitSet(set);
      if (cut === undefined) {
        return yield* new WrongArguments({
          message: `--set needs REF=VALUE, not ${set}`,
        });
      }
      sets.push({ ref: cut[0], value: value(cut[1]) });
    }
    const result = yield* runJob(here, {
      book: yield* resolvePath(workbook),
      read: values.read ?? [],
      sets,
      save:
        values.save === undefined ? undefined : yield* resolvePath(values.save),
      jobTimeout,
      calcTimeout,
      hold,
      tag: values["test-tag"],
    });
    const { json } = values;
    if (json === undefined) {
      yield* stdio.out(`${jsonText(result, 1)}\n`);
    } else {
      yield* files.writeFileString(json, jsonText(result, 1));
      yield* stdio.out(
        `${PROG}: ok=${String(result.ok)} load=${String(result.open?.load ?? null)} errors=${String(result.errors?.length ?? 0)} ` +
          `unscanned_sheets=${String(result.errors_unscanned?.length ?? 0)} read_errors=${String(unanswered(result)[0])} ` +
          `office_logs_left=${String(leftLogs(result))} error=${String(result.error ?? null)}\n`,
      );
    }
    return result.ok ? 0 : 1;
  }).pipe(
    Effect.catchTags({
      ScriptExit: ({ message }) => says(message),
      UnreadablePath: ({ message }) => says(`${PROG}: ${message}`),
      PlatformError: ({ message }) => says(`${PROG}: ${message}`),
    }),
    answering({ name: PROG, usage: USAGE, help: HELP }),
  );
