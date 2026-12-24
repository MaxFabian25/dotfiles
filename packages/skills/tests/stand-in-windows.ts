// Stands in for powershell.exe, winps and wslpath in the runs of test_fixtures.mjs that windows-claim.test.ts starts.
// The folder STAND_IN gets one line per call in calls.jsonl, and its folder temp is `C:\T`. It starts no Excel and
// stops only the stand-in PowerShell of a job. It imports nothing slow, because each call is a process of its own.
import * as fs from "node:fs";
import * as path from "node:path";

// How a run goes, as environment variables.
export interface Plan {
  // What each job does in turn, with commas between: ends with a result, dies without one, or hangs until it is
  // stopped. After "lost" another task holds the claim, and after "expired" the run's own claim has run out.
  // "late" writes the ID of its Excel once the file go is in STAND_IN. "starting" alone keeps the first job's
  // excel.mjs from getting as far as a job folder. Both say in the file starting that they got there.
  readonly JOBS?: string;
  readonly PROCESSES?: string; // the JSON of Windows' process list, one line per question, the last for all after it
  readonly STOP?: string; // what the stop of a process prints
  readonly WIPES?: "logs"; // the deletion takes every log in the real Office log folder
  readonly LEAVES?: "all"; // the run leaves an Excel, a job folder and a helper folder
  readonly THEN?: "error"; // how the cases of stand-in-suite.ts end
}

export const claimFile = (home: string) =>
  path.join(home, ".local/state/dotfiles/claims/windows-desktop.json");

export const EXCEL_PID = 4242;

const local = (temp: string, windows: string) =>
  path.join(temp, ...windows.replace(/^C:\\T\\?/, "").split("\\"));

const lines = (file: string) =>
  fs.existsSync(file) ? fs.readFileSync(file, "utf8").split("\n") : [];

// Longer than a test runs, and not forever, because a test that failed leaves its stand-ins running.
const hang = () => {
  setTimeout(() => undefined, 120_000);
};

// Leaves the process IDs of this stand-in and of the excel.mjs that waits for it.
const announce = (root: string) => {
  const file = path.join(root, "starting");
  fs.writeFileSync(`${file}.new`, `${process.pid} ${process.ppid}`);
  fs.renameSync(`${file}.new`, file);
};

const runJob = (root: string, mode: string | undefined, claim: string) => {
  const write = (name: string, content: string) => {
    fs.writeFileSync(name, content);
  };
  write("ps.pid", String(process.pid));
  if (mode === "hangs") {
    hang();
  }
  if (mode === "late") {
    announce(root);
    hang();
    const asking = setInterval(() => {
      if (fs.existsSync(path.join(root, "go"))) {
        clearInterval(asking);
        write("excel.pid", String(EXCEL_PID));
      }
    }, 20);
    return;
  }
  write("excel.pid", String(EXCEL_PID));
  if (mode === "dies") {
    process.exit(1);
  }
  if (mode === "hangs") {
    return;
  }
  if (mode === "lost") {
    write(
      claim,
      JSON.stringify({
        who: "another task",
        since: "2026-01-01T00:00:00Z",
        until: "2999-01-01T00:00:00Z",
      }),
    );
  }
  if (mode === "expired") {
    write(
      claim,
      fs
        .readFileSync(claim, "utf8")
        .replace(/"until":\s*"[^"]*"/, '"until":"2026-01-01T00:00:00Z"'),
    );
  }
  fs.copyFileSync("in.xlsx", "out.xlsx");
  write(
    "result.json",
    JSON.stringify({
      ok: true,
      error: null,
      excel: { pid: EXCEL_PID },
      open: { load: "normal" },
      base: { Result: { value: 110.25 }, "Model!B2:B4": { values: [] } },
      reopened: { values: { Result: { value: 121 } } },
    }),
  );
};

const answer = (root: string, program: string, args: ReadonlyArray<string>) => {
  const temp = path.join(root, "temp");
  const calls = path.join(root, "calls.jsonl");
  const claim = claimFile(process.env["HOME"] ?? "");
  const { JOBS = "", PROCESSES = "[]", STOP = "stopped" } = process.env;
  const command = [program, ...args].join(" ");
  const jobsBefore = lines(calls).filter((line) =>
    line.includes("excel-job.ps1 -Job"),
  ).length;
  const held = fs.existsSync(claim) ? fs.readFileSync(claim, "utf8") : null;
  fs.appendFileSync(calls, `${JSON.stringify({ command, claim: held })}\n`);
  if (program === "wslpath") {
    console.log(temp);
    return;
  }
  if (program === "winps") {
    if (fs.readFileSync(0, "utf8").includes("xlcom-no-such-log")) {
      console.error("no log xlcom-no-such-log");
      process.exit(1);
    }
    console.log("read");
    return;
  }
  if (command.includes("GetTempPath")) {
    // The suite asks first, and then the excel.mjs of its first job, before that has a job folder.
    if (JOBS === "starting" && lines(calls).length > 3) {
      announce(root);
      hang();
      return;
    }
    console.log("C:\\T\\");
  } else if (command.includes("Win32_Process")) {
    const listed = PROCESSES.split("\n");
    const asked = lines(calls).filter((line) => line.includes("Win32_Process"));
    console.log(listed[asked.length - 1] ?? listed.at(-1));
  } else if (command.includes("excel-job.ps1 -Job")) {
    runJob(root, JOBS.split(",")[jobsBefore], claim);
  } else if (command.includes("Stop-Process -Id")) {
    const id = Number(/Get-Process -Id (\d+)/.exec(command)?.[1]);
    if (lines(path.join(root, "jobs.pid")).includes(String(id))) {
      process.kill(id);
    }
    console.log(STOP);
  } else if (command.includes("Set-Content -LiteralPath")) {
    const file = /Set-Content -LiteralPath '([^']*)'/.exec(command)?.[1] ?? "";
    fs.writeFileSync(local(temp, file), String(process.pid));
    if (command.includes("Start-Sleep")) {
      hang();
    }
  } else if (command.includes("Test-Path")) {
    console.log("False");
  } else if (command.includes("entries.ps1")) {
    const logs = path.join(temp, "Diagnostics", "EXCEL");
    for (const name of fs.readdirSync(logs)) {
      // As Office does when another session's Excel starts, and that session's own job when its Excel has ended.
      const onlyZeros = fs
        .readFileSync(path.join(logs, name))
        .every((byte) => byte === 0);
      if (
        process.env["WIPES"] === "logs" ||
        onlyZeros ||
        name.includes("OTHER-SESSION")
      ) {
        fs.rmSync(path.join(logs, name));
      }
    }
    const tag = /xlbusy-([0-9a-f]+)-/.exec(command)?.[1] ?? "";
    if (process.env["LEAVES"] === "all") {
      const job = path.join(temp, `xlcom-${tag}-00000000`);
      fs.mkdirSync(job);
      fs.writeFileSync(path.join(job, "result.json"), "{}");
      fs.mkdirSync(path.join(temp, `xlbusy-${tag}-00000000`));
      fs.writeFileSync(
        path.join(root, "evidence", "left.json"),
        JSON.stringify({ excel: { pid: EXCEL_PID } }),
      );
    }
  }
};

if (import.meta.main) {
  const [program = "", ...args] = process.argv.slice(2);
  const root = process.env["STAND_IN"] ?? "";
  if (args.some((arg) => arg.endsWith("excel-job.ps1"))) {
    fs.appendFileSync(path.join(root, "jobs.pid"), `${String(process.pid)}\n`);
  }
  answer(root, program, args);
}
