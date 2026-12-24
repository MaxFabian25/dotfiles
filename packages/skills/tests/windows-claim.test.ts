// Runs of the bundled test_fixtures.mjs on a stand-in Windows and a stand-in claims store: whose claim it holds and
// when, and that its checks before and after the cases look at its own files and processes only.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import {
  IS_WINDOWS,
  makeTempDir,
  removeTempDir,
} from "@dotfiles/platform/testing";
import { Schema } from "effect";
import { claimFile, EXCEL_PID } from "./stand-in-windows.ts";
import type { Plan } from "./stand-in-windows.ts";

const SUITE = path.resolve(
  import.meta.dir,
  "../../../skills/excel-com-wsl/scripts/test_fixtures.mjs",
);
const COM = '"C:\\Office16\\EXCEL.EXE" /automation -Embedding';
const processes = (...rows: ReadonlyArray<readonly [number, string]>) =>
  JSON.stringify(
    rows.map(([ProcessId, CommandLine]) => ({
      ProcessId,
      Name: "EXCEL.EXE",
      CommandLine,
    })),
  );
const OTHERS = JSON.stringify({
  who: "another task",
  note: "a workbook repair",
  since: "2026-01-01T00:00:00Z",
  until: "2999-01-01T00:00:00Z",
});

let root = "";
let claim = "";

beforeEach(() => {
  root = makeTempDir("windows-claim-");
  claim = claimFile(root);
  fs.mkdirSync(path.join(root, "bin"));
  fs.mkdirSync(path.join(root, "temp"));
  for (const program of ["powershell.exe", "winps", "wslpath"]) {
    fs.writeFileSync(
      path.join(root, "bin", program),
      `#!/bin/sh\nexec "${process.execPath}" --no-env-file "${path.join(import.meta.dir, "stand-in-windows.ts")}" ${program} "$@"\n`,
      { mode: 0o755 },
    );
  }
});

afterEach(() => {
  removeTempDir(root);
});

const suite = (
  plan: Plan,
  args: ReadonlyArray<string> = [],
  evidence = "evidence",
  program = SUITE,
) => {
  const child = Bun.spawn(
    [
      process.execPath,
      "--no-env-file",
      program,
      path.join(root, evidence),
      ...args,
    ],
    {
      cwd: root,
      env: {
        HOME: root,
        PATH: path.join(root, "bin"),
        STAND_IN: root,
        ...plan,
      },
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
    },
  );
  const done = Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]).then(([status, out, err]) => ({ status, out, err }));
  return { child, done };
};

const holdClaim = (text: string) => {
  fs.mkdirSync(path.dirname(claim), { recursive: true });
  fs.writeFileSync(claim, text);
};

// A call of a Windows program, with what the claim file held at that moment.
const readCall = Schema.decodeSync(
  Schema.fromJsonString(
    Schema.Struct({
      command: Schema.String,
      claim: Schema.NullOr(Schema.String),
    }),
  ),
  { onExcessProperty: "error" },
);

const calls = () => {
  const file = path.join(root, "calls.jsonl");
  return fs.existsSync(file)
    ? fs
        .readFileSync(file, "utf8")
        .trimEnd()
        .split("\n")
        .map((line) => readCall(line))
    : [];
};

const jobCalls = () =>
  calls().filter(({ command }) => command.includes("excel-job.ps1 -Job"));

const readClaim = Schema.decodeSync(
  Schema.fromJsonString(
    Schema.Struct({
      who: Schema.String,
      note: Schema.String,
      since: Schema.String,
      until: Schema.String,
    }),
  ),
  { onExcessProperty: "error" },
);

const jobStarted = async () => {
  const temp = path.join(root, "temp");
  for (;;) {
    const found = fs
      .readdirSync(temp)
      .find((name) => fs.existsSync(path.join(temp, name, "excel.pid")));
    if (found !== undefined) return path.join(temp, found);
    await Bun.sleep(20);
  }
};

// The process IDs of a stand-in that has got as far as its plan says, and of the excel.mjs that waits for it.
const announced = async () => {
  const file = path.join(root, "starting");
  while (!fs.existsSync(file)) await Bun.sleep(20);
  const [standIn = 0, excelScript = 0] = fs
    .readFileSync(file, "utf8")
    .split(" ")
    .map(Number);
  return { standIn, excelScript };
};

const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

describe.skipIf(IS_WINDOWS)("the windows-desktop claim", () => {
  test("held by another task, it stops the run with the holder's name before anything starts", async () => {
    holdClaim(OTHERS);
    const { status, out, err } = await suite({}).done;
    expect(status).toBe(3);
    expect(out).toBe("");
    expect(err).toStartWith(
      "test_fixtures.mjs: no Excel was started, because another task holds the windows-desktop claim until 2999-01-01T00:00:00Z: a workbook repair · wait for its release",
    );
    expect(calls()).toEqual([]);
    expect(fs.existsSync(path.join(root, "evidence"))).toBe(false);
    expect(fs.readFileSync(claim, "utf8")).toBe(OTHERS);
  });

  test("is held under the suite's name while a job runs, and given back after an error", async () => {
    const { status } = await suite({ JOBS: "dies" }).done;
    expect(status).toBe(1);
    const held = readClaim(jobCalls()[0]?.claim ?? "");
    expect(held.who).toMatch(/^excel-com-wsl test_fixtures\.mjs [0-9a-f]{8}$/);
    expect(held.note).toContain("the test suite of excel-com-wsl");
    const left = Date.parse(held.until) - Date.now();
    expect(left).toBeGreaterThan(1_500_000);
    expect(left).toBeLessThanOrEqual(1_800_000);
    expect(fs.existsSync(claim)).toBe(false);
  });

  test("keeps a second run out, and is given back after a stop once the first run's Excel has ended", async () => {
    const first = suite({ JOBS: "hangs" });
    const folder = await jobStarted();
    const driver = Number(fs.readFileSync(path.join(folder, "ps.pid"), "utf8"));
    const held = fs.readFileSync(claim, "utf8");
    const second = await suite({}, [], "second").done;
    expect(second.status).toBe(3);
    expect(second.err).toContain(`because ${readClaim(held).who} holds`);
    expect(fs.readFileSync(claim, "utf8")).toBe(held);

    first.child.kill("SIGTERM");
    expect((await first.done).status).not.toBe(0);
    const stop = calls().find(({ command }) =>
      command.includes(`Stop-Process -Id ${String(EXCEL_PID)}`),
    );
    expect(stop?.claim).toBe(held);
    const jobWin = `C:\\T\\${path.basename(folder)}`;
    for (const command of [
      `Stop-Process -Id ${String(driver)}`,
      `${jobWin}\\office-logs.ps1 -Dir ${jobWin}`,
    ]) {
      expect(
        calls()
          .map((call) => call.command)
          .join("\n"),
      ).toContain(command);
    }
    expect(fs.readdirSync(path.join(root, "temp"))).toEqual([]);
    expect(fs.existsSync(claim)).toBe(false);
  });

  test("is given back after a stop only once the job's excel.mjs can start no Excel anymore", async () => {
    const run = suite({ JOBS: "starting" });
    const { standIn, excelScript } = await announced();
    try {
      run.child.kill("SIGTERM");
      expect((await run.done).status).not.toBe(0);
      expect(alive(excelScript)).toBe(false);
      expect(fs.existsSync(claim)).toBe(false);
    } finally {
      process.kill(standIn);
    }
  });

  test("is given back after a stop while Excel starts only once that Excel has its ID and has ended", async () => {
    const run = suite({ JOBS: "late" });
    const { excelScript } = await announced();
    run.child.kill("SIGTERM");
    // From here on only the suite can stop the job's Excel.
    while (alive(excelScript)) await Bun.sleep(20);
    fs.writeFileSync(path.join(root, "go"), "");
    expect((await run.done).status).not.toBe(0);
    const stop = calls().find(({ command }) =>
      command.includes(`Stop-Process -Id ${String(EXCEL_PID)}`),
    );
    expect(readClaim(stop?.claim ?? "").who).toContain("test_fixtures.mjs");
    expect(fs.readdirSync(path.join(root, "temp"))).toEqual([]);
    expect(fs.existsSync(claim)).toBe(false);
  });

  test("stays after an error when the Excel of a job that ended still runs", async () => {
    const { status, err } = await suite({
      JOBS: "ends,dies",
      PROCESSES: processes([EXCEL_PID, COM]),
    }).done;
    expect(status).toBe(1);
    expect(err).toMatch(
      /the Excel of \w+ \(process 4242\) may still run, so excel-com-wsl test_fixtures\.mjs [0-9a-f]{8} keeps the windows-desktop claim/,
    );
    expect(fs.existsSync(claim)).toBe(true);
  });

  const UNLISTED =
    /the Excel of every job \(Windows gave no process list\) may still run, so excel-com-wsl test_fixtures\.mjs [0-9a-f]{8} keeps the windows-desktop claim/;

  test("stays after an error when Windows gives no process list for a run that started an Excel", async () => {
    const { status, err } = await suite({
      JOBS: "dies",
      PROCESSES: "Get-CimInstance failed",
      STOP: "still running: Access is denied",
    }).done;
    expect(status).toBe(1);
    expect(err).toMatch(UNLISTED);
    expect(fs.existsSync(claim)).toBe(true);
  });

  const toTheEnd = (plan: Plan) =>
    suite(plan, [], "evidence", path.join(import.meta.dir, "stand-in-suite.ts"))
      .done;

  test("stays after an error when PowerShell no longer starts", async () => {
    const { status, err } = await toTheEnd({ THEN: "error" });
    expect(status).toBe(1);
    expect(err).toContain("the stand-in case failed");
    expect(err).toMatch(UNLISTED);
    expect(fs.existsSync(claim)).toBe(true);
  });

  test("is given back at a normal end, and stays there when Windows gives no process list", async () => {
    const listed = await toTheEnd({});
    expect(listed.out).toMatch(/\n\d+ failed\n$/);
    expect(listed.err).not.toContain("claim");
    expect(fs.existsSync(claim)).toBe(false);

    fs.rmSync(path.join(root, "evidence"), { recursive: true });
    const unlisted = await toTheEnd({ PROCESSES: "Get-CimInstance failed" });
    expect(unlisted.out).toMatch(/\n\d+ failed\n$/);
    expect(unlisted.err).toMatch(UNLISTED);
    expect(fs.existsSync(claim)).toBe(true);
  });

  test("stays after a stop when Windows did not end the run's Excel", async () => {
    const run = suite({
      JOBS: "hangs",
      STOP: "still running: Access is denied",
    });
    const folder = await jobStarted();
    const held = fs.readFileSync(claim, "utf8");
    run.child.kill("SIGTERM");
    const { status, err } = await run.done;
    expect(status).not.toBe(0);
    expect(err).toContain(
      `the Excel of ${path.basename(folder)} may still run, so ${readClaim(held).who} keeps the windows-desktop claim`,
    );
    expect(fs.readFileSync(claim, "utf8")).toBe(held);
  });

  test("lost to another task during a job, it stops the run before the next job and leaves the other's claim", async () => {
    const { status, err } = await suite({ JOBS: "lost,ends" }).done;
    expect(status).toBe(1);
    expect(err).toContain(
      "stopped before the next job: this run lost the windows-desktop claim, which another task now holds",
    );
    expect(jobCalls()).toHaveLength(1);
    expect(fs.readFileSync(claim, "utf8")).toContain("another task");
  });

  test("run out during a job, it is taken again before the next one", async () => {
    await suite({ JOBS: "expired,dies" }).done;
    const [first, second] = jobCalls().map((call) =>
      readClaim(call.claim ?? ""),
    );
    expect(second?.who).toBe(first?.who ?? "");
    expect(Date.parse(second?.until ?? "")).toBeGreaterThan(Date.now());
    expect(fs.existsSync(claim)).toBe(false);
  });
});

describe.skipIf(IS_WINDOWS)("a --no-excel run", () => {
  const LEFT = [
    "no Excel process of this run left behind",
    "no job folder of this run left behind",
    "no helper folder of this run left behind",
  ];
  const SPARED =
    "the stand-in cases delete no log of another session in the real Office log folder";

  test("takes no claim and passes its checks beside another session's job", async () => {
    holdClaim(OTHERS);
    const temp = path.join(root, "temp");
    const logs = path.join(temp, "Diagnostics", "EXCEL");
    fs.mkdirSync(logs, { recursive: true });
    fs.writeFileSync(path.join(logs, "Primary1_OTHER-SESSION.log"), "x");
    fs.mkdirSync(path.join(temp, "xlcom-0a1b2c3d"));
    fs.mkdirSync(path.join(temp, "xlbusy-0a1b2c3d-4e5f6a7b"));
    const { out } = await suite(
      {
        PROCESSES: [
          processes([777, COM]),
          processes([777, COM], [778, '"EXCEL.EXE" "book.xlsx"'], [779, COM]),
        ].join("\n"),
      },
      ["--no-excel"],
    ).done;
    for (const name of [...LEFT, SPARED]) {
      expect(out).toContain(`PASS  ${name}\n`);
    }
    expect(out).toContain(
      "NOTE  COM started an Excel during this run that no job of the run recorded, process 779\n",
    );
    expect(jobCalls()).toEqual([]);
    expect(calls().every((call) => call.claim === OTHERS)).toBe(true);
    expect(fs.readFileSync(claim, "utf8")).toBe(OTHERS);
    expect(fs.readdirSync(temp).sort()).toEqual([
      "Diagnostics",
      "xlbusy-0a1b2c3d-4e5f6a7b",
      "xlcom-0a1b2c3d",
    ]);
    expect(fs.readdirSync(logs)).toEqual([]);
  });

  test("fails for an Excel, a job folder and a helper folder of its own, and for a deleted log of another session", async () => {
    const { status, out } = await suite(
      {
        LEAVES: "all",
        WIPES: "logs",
        PROCESSES: processes([EXCEL_PID, COM]),
      },
      ["--no-excel"],
    ).done;
    expect(status).toBe(1);
    for (const name of [...LEFT, SPARED]) {
      expect(out).toContain(`FAIL  ${name}  `);
    }
  });
});
