import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { Effect, Layer, Predicate } from "effect";
import {
  leftLogs,
  main,
  splitSet,
  value,
} from "../src/excel-com-wsl/excel-cli.ts";
import { recordingStdio } from "../src/lib/cli.ts";
import { dumps, fromPlain, toPlain } from "../src/lib/py.ts";
import { fakeWindows, WIN_TEMP } from "./office-fake-windows.ts";
import type { Behaviour, Outcome } from "./office-fake-windows.ts";

const REPO = path.resolve(import.meta.dir, "../../..");
const HERE = path.join(REPO, "skills/excel-com-wsl/scripts");
const BUNDLE = path.join(HERE, "excel.mjs");
const POWERSHELL = ["powershell.exe", "-NoProfile", "-NonInteractive"];
const BOM = "\uFEFF";

// A value in printed JSON, by the keys that lead to it.
const at = (text: string, ...keys: ReadonlyArray<string>): unknown => {
  const parsed: unknown = JSON.parse(text);
  return keys.reduce<unknown>(
    (found, key) => (Predicate.isObject(found) ? found[key] : undefined),
    parsed,
  );
};

// What excel-job.ps1 writes for one job, as a PowerShell job would: with a byte-order mark, 1E-05 as PowerShell
// writes it, and a sheet name outside ASCII.
const RESULT =
  '{"ok": true, "error": null, "open": {"load": "normal"}, "base": {"Result": {"address": "\'Model\'!$B$4", "value": 110.25, ' +
  '"formula": "=B3*(1+Growth)"}, "Model!B2:B4": {"values": [[100], [105.0], [1E-05]]}}, "errors": ["\'Økonomi\'!A1"], ' +
  '"errors_unscanned": [], "timings_ms": {"open": 12}}';

// What Python's json.dumps(result, indent=1) printed for RESULT, with SAVED for the saved copy's path.
const PRINTED = `{
 "ok": true,
 "error": null,
 "open": {
  "load": "normal"
 },
 "base": {
  "Result": {
   "address": "'Model'!$B$4",
   "value": 110.25,
   "formula": "=B3*(1+Growth)"
  },
  "Model!B2:B4": {
   "values": [
    [
     100
    ],
    [
     105.0
    ],
    [
     1e-05
    ]
   ]
  }
 },
 "errors": [
  "'\\u00d8konomi'!A1"
 ],
 "errors_unscanned": [],
 "timings_ms": {
  "open": 12
 },
 "saved": "SAVED",
 "runner": {
  "job_timeout_s": 300,
  "timed_out": false,
  "stopped": []
 }
}
`;

const USAGE = `usage: excel.mjs [-h] [--read REF] [--set REF=VALUE] [--save SAVE]
                 [--json JSON] [--job-timeout JOB_TIMEOUT]
                 [--calc-timeout CALC_TIMEOUT]
                 workbook
`;

let base = "";
let book = "";
let fake: ReturnType<typeof fakeWindows> | undefined;

beforeEach(() => {
  base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "excel-test-")));
  book = path.join(base, "model.xlsx");
  fs.writeFileSync(book, "PK a workbook");
});

afterEach(() => {
  fake?.cleanup();
  fake = undefined;
  fs.rmSync(base, { recursive: true, force: true });
});

// A job script that writes these files in its folder and ends as the outcome says.
const job =
  (files: Record<string, string>, outcome: Outcome = { status: 0 }) =>
  (script: string, work: string): Outcome => {
    if (!script.endsWith("\\excel-job.ps1")) {
      return {
        status: 0,
        stdout:
          '{"session": "S1", "removed": 4, "bytes": 10, "left": 0, "reason": null}\r\n',
      };
    }
    for (const [name, content] of Object.entries(files)) {
      fs.writeFileSync(path.join(work, name), content);
    }
    return outcome;
  };

// Runs the script in this process on the stand-in Windows, with stdout and stderr in the order written.
const excel = async (
  argv: ReadonlyArray<string>,
  behaviour: Behaviour = {},
) => {
  fake = fakeWindows(behaviour);
  const stdio = recordingStdio();
  const status = await Effect.runPromise(
    main(argv, HERE).pipe(Effect.provide(Layer.merge(stdio.layer, fake.layer))),
  );
  return {
    status,
    out: stdio.text("out"),
    err: stdio.text("err"),
    calls: fake.calls,
    kills: fake.kills,
    temp: fake.temp,
  };
};

// The job folder a run made, by the command line that started excel-job.ps1.
const jobName = (
  calls: ReadonlyArray<{ readonly cmd: ReadonlyArray<string> }>,
) =>
  /xlcom-[0-9a-f]{8}/.exec(
    calls.map((call) => call.cmd.join(" ")).join("\n"),
  )?.[0] ?? "";

describe("a job that Excel finished", () => {
  test("starts the job with the command lines and job.json that excel.py gave, and prints the result as excel.py did", async () => {
    const saved = path.join(base, "saved.xlsx");
    let spec = "";
    let copied: Array<string> = [];
    const done = await excel(
      [
        book,
        "--read",
        "Result",
        "--read",
        "Model!B2:B4",
        "--set",
        "Growth=0.1",
        "--set",
        "'a=b'!A1=5",
        "--set",
        "REF==0.1",
        "--set",
        "X=true",
        "--set",
        "Y=NULL",
        "--set",
        "K=Øl",
        "--set",
        "M=12345678901234567890123",
        "--set",
        "N=1e-7",
        "--save",
        saved,
      ],
      {
        script: (script, work) => {
          spec = fs.readFileSync(path.join(work, "job.json"), "utf8");
          copied = fs.readdirSync(work).sort();
          return job({
            "excel.pid": "4242",
            "ps.pid": "999",
            "out.xlsx": "PK saved",
            "result.json": `${BOM}${RESULT}`,
          })(script, work);
        },
      },
    );
    const name = jobName(done.calls);
    const work = `${WIN_TEMP}\\${name}`;
    expect(done.status).toBe(0);
    expect(done.err).toBe("");
    // json.dumps escapes the path, so a Windows path prints with doubled backslashes.
    expect(done.out).toBe(
      PRINTED.replace("SAVED", JSON.stringify(saved).slice(1, -1)),
    );
    expect(done.calls.map((call) => call.cmd)).toEqual([
      [...POWERSHELL, "-Command", "[IO.Path]::GetTempPath()"],
      ["wslpath", "-u", WIN_TEMP],
      [
        ...POWERSHELL,
        "-ExecutionPolicy",
        "Bypass",
        "-File",
        `${work}\\excel-job.ps1`,
        "-Job",
        `${work}\\job.json`,
      ],
    ]);
    expect(done.calls[2]?.cwd).toBe(path.join(done.temp, name));
    expect(spec).toBe(
      `{"workbook": "${work.replaceAll("\\", "\\\\")}\\\\in.xlsx", "out": "${work.replaceAll("\\", "\\\\")}\\\\out.xlsx", ` +
        '"read": ["Result", "Model!B2:B4"], "set": [{"ref": "Growth", "value": 0.1}, {"ref": "\'a=b\'!A1", "value": 5}, ' +
        '{"ref": "REF", "value": "=0.1"}, {"ref": "X", "value": true}, {"ref": "Y", "value": null}, {"ref": "K", "value": "\\u00d8l"}, ' +
        '{"ref": "M", "value": 12345678901234567890123}, {"ref": "N", "value": 1e-07}], "calc_timeout_s": 120, "hold_s": 0}',
    );
    expect(copied).toEqual([
      "excel-job.ps1",
      "in.xlsx",
      "job.json",
      "office-logs.ps1",
    ]);
    expect(fs.readFileSync(saved, "utf8")).toBe("PK saved");
    expect(fs.readdirSync(done.temp)).toEqual([]);
    expect(done.kills).toEqual([]);
  });

  test("--json writes the result there and prints excel.py's one line", async () => {
    const json = path.join(base, "out.json");
    const done = await excel(
      [
        book,
        "--read",
        "Result",
        "--json",
        json,
        "--job-timeout",
        "30",
        "--calc-timeout",
        "7",
        "--test-hold",
        "5",
        "--test-tag",
        "0a1b2c3d-",
      ],
      {
        script: (script, work) => {
          expect(path.basename(work)).toMatch(/^xlcom-0a1b2c3d-[0-9a-f]{8}$/);
          expect(
            fs.readFileSync(path.join(work, "job.json"), "utf8"),
          ).toEndWith('"calc_timeout_s": 7, "hold_s": 5}');
          return job({ "result.json": RESULT })(script, work);
        },
      },
    );
    expect(done.status).toBe(0);
    expect(done.out).toBe(
      "excel.mjs: ok=True load=normal errors=1 unscanned_sheets=0 read_errors=0 office_logs_left=None error=None\n",
    );
    const written = fs.readFileSync(json, "utf8");
    expect(written.endsWith("\n")).toBe(false);
    expect(written).toContain(
      '\n "runner": {\n  "job_timeout_s": 30,\n  "timed_out": false,\n  "stopped": []\n }\n}',
    );
    expect(written).not.toContain('"saved"');
  });

  test("a failed read fails the job, keeps the reads that worked and the save, and counts each failed stage", async () => {
    const result = {
      ok: true,
      error: null,
      base: {
        NoSuchName: { read_error: "Exception from HRESULT: 0x800A03EC" },
        Result: { value: 110.25 },
      },
      after: null,
      reopened: {
        values: {
          NoSuchName: { read_error: "again" },
          Result: { value: 110.25 },
        },
      },
      errors: [],
      errors_unscanned: [
        { sheet: "It's", reason: "too many" },
        { sheet: "B", reason: "x" },
      ],
      office_logs: {
        session: "S",
        removed: 1,
        bytes: 1,
        left: 2,
        reason: "2 left: in use",
      },
    };
    const saved = path.join(base, "saved.xlsx");
    const json = path.join(base, "out.json");
    const done = await excel(
      [
        book,
        "--read",
        "NoSuchName",
        "--read",
        "Result",
        "--save",
        saved,
        "--json",
        json,
      ],
      {
        script: job({
          "out.xlsx": "PK",
          "result.json": JSON.stringify(result),
        }),
      },
    );
    expect(done.status).toBe(1);
    const error =
      "2 of 4 reads failed; the first is NoSuchName at open: Exception from HRESULT: 0x800A03EC; " +
      "the error scan could not list the error cells of 2 sheets; the first is It's: too many";
    expect(done.out).toBe(
      `excel.mjs: ok=False load=None errors=0 unscanned_sheets=2 read_errors=2 office_logs_left=2 error=${error}\n`,
    );
    const written = fs.readFileSync(json, "utf8");
    expect(at(written, "ok")).toBe(false);
    expect(at(written, "error")).toBe(error);
    expect(at(written, "saved")).toBe(saved);
    const whole = at(written);
    expect(
      Predicate.isObject(whole) ? Object.keys(whole).slice(-2) : [],
    ).toEqual(["saved", "runner"]);
    expect(fs.existsSync(saved)).toBe(true);
  });

  test("a job that Excel stopped keeps its error before the failed reads, and saves no copy", async () => {
    const saved = path.join(base, "saved.xlsx");
    const done = await excel([book, "--read", "A", "--save", saved], {
      script: job({
        "out.xlsx": "PK",
        "result.json": JSON.stringify({
          ok: false,
          error: "Excel stopped",
          base: { A: { read_error: "no such name" } },
        }),
      }),
    });
    expect(done.status).toBe(1);
    expect(at(done.out, "error")).toBe(
      "Excel stopped; 1 of 1 reads failed; the first is A at open: no such name",
    );
    expect(fs.existsSync(saved)).toBe(false);
  });
});

describe("a job that ended without a result", () => {
  test("says what PowerShell printed, stops the Excel it recorded and deletes its Office logs, and leaves the ended PowerShell", async () => {
    const done = await excel([book], {
      script: job(
        { "excel.pid": `${BOM}4242\r\n`, "ps.pid": "999" },
        { status: 1, stderr: `${"x".repeat(900)}\r\nat line 3\n` },
      ),
    });
    const name = jobName(done.calls);
    expect(done.status).toBe(1);
    expect(at(done.out, "error")).toBe(
      `the job ended without a result: ${`${"x".repeat(900)}\r\nat line 3`.slice(-800)}`,
    );
    expect(at(done.out, "runner")).toEqual({
      job_timeout_s: 300,
      timed_out: false,
      stopped: [{ pid: 4242, program: "EXCEL", outcome: "stopped" }],
      office_logs: {
        session: "S1",
        removed: 4,
        bytes: 10,
        left: 0,
        reason: null,
      },
    });
    const stop = done.calls[3]?.cmd ?? [];
    expect(stop.slice(0, 4)).toEqual([...POWERSHELL, "-Command"]);
    expect(stop[4]).toMatch(
      /^\$p = Get-Process -Id 4242 -ErrorAction SilentlyContinue; \$written = \[DateTimeOffset\]::FromUnixTimeSeconds\(\d+\)\.UtcDateTime; if \(-not \$p\) \{ 'gone' \} elseif \(\$p\.ProcessName -ne 'EXCEL'\)/,
    );
    expect(stop[4]).toContain(
      "elseif ($p.StartTime.ToUniversalTime() -gt $written) { 'gone; the ID now belongs to a process started '",
    );
    expect(done.calls[4]?.cmd).toEqual([
      ...POWERSHELL,
      "-ExecutionPolicy",
      "Bypass",
      "-File",
      `${WIN_TEMP}\\${name}\\office-logs.ps1`,
      "-Dir",
      `${WIN_TEMP}\\${name}`,
    ]);
    expect(done.calls).toHaveLength(5);
  });

  test("a job that printed nothing says so, and a stop and a deletion that printed nothing usable say so too", async () => {
    const done = await excel([book], {
      stop: "  \r\n",
      script: (script, work) =>
        script.endsWith("\\office-logs.ps1")
          ? {
              status: 1,
              stdout: "not json",
              stderr: "office-logs.ps1 : The term is not recognized\r\n",
            }
          : job({ "excel.pid": "4242" }, { status: 1 })(script, work),
    });
    expect(at(done.out, "error")).toBe(
      "the job ended without a result: PowerShell printed no error",
    );
    expect(at(done.out, "runner", "stopped")).toEqual([
      { pid: 4242, program: "EXCEL", outcome: "the stop printed nothing" },
    ]);
    expect(at(done.out, "runner", "office_logs")).toEqual({
      reason:
        "the deletion printed no result: office-logs.ps1 : The term is not recognized",
    });
  });

  test("a job past its limit stops its Excel and its PowerShell, deletes the Office logs and ends the driver", async () => {
    const json = path.join(base, "out.json");
    const done = await excel([book, "--job-timeout", "1", "--json", json], {
      script: job({ "excel.pid": "4242", "ps.pid": "999" }, { status: "hang" }),
    });
    expect(done.status).toBe(1);
    expect(done.out).toBe(
      "excel.mjs: ok=False load=None errors=0 unscanned_sheets=0 read_errors=0 office_logs_left=0 error=the job ended without a result (timed out)\n",
    );
    const written = fs.readFileSync(json, "utf8");
    expect(at(written, "runner", "timed_out")).toBe(true);
    expect(at(written, "runner", "stopped")).toEqual([
      { pid: 4242, program: "EXCEL", outcome: "stopped" },
      { pid: 999, program: "powershell", outcome: "stopped" },
    ]);
    expect(done.kills).toHaveLength(1);
    expect(fs.readdirSync(done.temp)).toEqual([]);
  });
});

describe("wrong arguments", () => {
  const refused = async (argv: ReadonlyArray<string>, message: string) => {
    const done = await excel(argv);
    expect(done.status).toBe(2);
    expect(done.out).toBe("");
    expect(done.err).toBe(`${USAGE}excel.mjs: error: ${message}\n`);
    expect(done.calls).toEqual([]);
  };

  test("a missing workbook", () =>
    refused([], "the following arguments are required: workbook"));
  test("a workbook that is no file, named as pathlib names it", () =>
    refused(
      [`${base}//sub/./nope.xlsx/`],
      `${base}/sub/nope.xlsx is not a file`,
    ));
  test("a --set without =", () =>
    refused([book, "--set", "Growth"], "--set needs REF=VALUE, not Growth"));
  test("a --set whose = lies in the quoted sheet name", () =>
    refused(
      [book, "--set", "'a=b'!A1"],
      "--set needs REF=VALUE, not 'a=b'!A1",
    ));
  test("a timeout that is no whole number", () =>
    refused(
      [book, "--job-timeout", "1.5"],
      "argument --job-timeout: invalid int value: '1.5'",
    ));
  test("an option with no value", () =>
    refused([book, "--read"], "argument --read: expected one argument"));
  test("an option followed by another", () =>
    refused(
      [book, "--read", "--json", "x"],
      "argument --read: expected one argument",
    ));
  test("unknown arguments", () =>
    refused(
      [book, "--frob", "-x", "other.xlsx"],
      "unrecognized arguments: --frob -x other.xlsx",
    ));
  test("an abbreviation of two options", () =>
    refused(
      [book, "--j=1"],
      "ambiguous option: --j=1 could match --json, --job-timeout",
    ));

  test("-h prints argparse's help and exits 0", async () => {
    const done = await excel(["--he"]);
    expect(done.status).toBe(0);
    expect(done.out).toStartWith(
      `${USAGE}\nCheck a workbook in desktop Excel on Windows from WSL.\n`,
    );
    expect(done.out).toContain(
      "\n  --save SAVE           keep the copy Excel saved here\n",
    );
    expect(done.out).not.toContain("--test-hold");
  });
});

test("Windows that reports no temp folder ends the run with exit 1", async () => {
  const done = await excel([book], { temp: "\\\r\n" });
  expect(done.status).toBe(1);
  expect(done.err).toBe("excel.mjs: Windows did not report a temp folder\n");
  expect(done.calls).toHaveLength(1);
});

test("a result that is no object ends the run with exit 1, saves nothing and leaves no job folder", async () => {
  const saved = path.join(base, "saved.xlsx");
  const done = await excel([book, "--save", saved], {
    script: job({ "out.xlsx": "PK", "result.json": "[1]" }),
  });
  expect(done.status).toBe(1);
  expect(done.out).toBe("");
  expect(done.err).toBe("excel.mjs: result.json holds no object\n");
  expect(fs.existsSync(saved)).toBe(false);
  expect(fs.existsSync(path.join(done.temp, jobName(done.calls)))).toBe(false);
});

test("abbreviations and --name=value reach the job as their options", async () => {
  let spec = "";
  const done = await excel(
    [
      "--re=Result",
      book,
      "--sa",
      path.join(base, "s.xlsx"),
      "--job-t",
      "30",
      "--calc",
      "7",
    ],
    {
      script: (script, work) => {
        spec = fs.readFileSync(path.join(work, "job.json"), "utf8");
        return job({ "out.xlsx": "PK", "result.json": RESULT })(script, work);
      },
    },
  );
  expect(done.status).toBe(0);
  expect(spec).toContain('"read": ["Result"], "set": [], "calc_timeout_s": 7');
  expect(at(done.out, "runner", "job_timeout_s")).toBe(30);
});

test("--set REF=VALUE is cut at the first = after a quoted sheet name, and at the first = of a REF without one", () => {
  const cuts: ReadonlyArray<
    readonly [string, readonly [string, string] | undefined]
  > = [
    ["Growth=0.1", ["Growth", "0.1"]],
    ["Growth==0.1", ["Growth", "=0.1"]],
    ["Model!B2=a=b", ["Model!B2", "a=b"]],
    ["'a=b'!$A$1=5", ["'a=b'!$A$1", "5"]],
    ["'It''s=1'!B2=x=y", ["'It''s=1'!B2", "x=y"]],
    ["'=='!A1=", ["'=='!A1", ""]],
    ["'a=b!A1=5", ["'a", "b!A1=5"]],
    ["'a=b'!A1", undefined],
    ["S!T[a=b]=5", ["S!T[a", "b]=5"]],
    ["'a=b'!A1=='c=d'!B2", ["'a=b'!A1", "='c=d'!B2"]],
  ];
  for (const [item, cut] of cuts) {
    expect(splitSet(item)).toEqual(cut);
  }
});

test("a --set VALUE is read as Python's int, float, true, false, null or text", () => {
  const values = [
    "5",
    " 7 ",
    "1_000",
    "-0",
    "0.1",
    "1e400",
    "nan",
    "1.",
    ".5",
    "True",
    "NULL",
    "1__0",
    "text",
    "=0.1",
  ].map(value);
  expect(dumps(values)).toBe(
    '[5, 7, 1000, 0, 0.1, Infinity, NaN, 1.0, 0.5, true, null, "1__0", "text", "=0.1"]',
  );
});

test("the summary counts the Office logs left, and says unknown when the deletion found no session or failed", () => {
  const left = [
    { office_logs: { left: 0, reason: null }, runner: {} },
    { office_logs: { left: 1, reason: "1 left: in use" }, runner: {} },
    { runner: { office_logs: { reason: "the deletion did not answer" } } },
    { runner: {} },
  ].map((result) => {
    const held = fromPlain(result);
    return held instanceof Map ? toPlain(leftLogs(held)) : undefined;
  });
  expect(left).toEqual([0, 1, "unknown", null]);
});

// The bundle a skill ships turns wrong arguments away before it starts any Windows program, on any system.
test("the bundled excel.mjs exits 2 with argparse's usage for wrong arguments", () => {
  const done = Bun.spawnSync(
    [process.execPath, "--no-env-file", BUNDLE, path.join(base, "nope.xlsx")],
    { stdout: "pipe", stderr: "pipe" },
  );
  expect(done.exitCode).toBe(2);
  expect(done.stderr.toString()).toStartWith(USAGE);
});
