// The rules of own-powerpoint.ps1 and measure.ps1 about which PowerPoint a job may end, run against the stand-ins in
// own-powerpoint.stand-ins.ps1. GitHub's runners have PowerShell. Elsewhere the tests need pwsh on PATH.
import { beforeAll, describe, expect, test } from "bun:test";
import * as path from "node:path";
import { Schema } from "effect";
import { IS_WINDOWS, withTempDir } from "../../platform/testing/fixtures.ts";

const SCRIPTS = path.resolve(
  import.meta.dir,
  "../../../skills/powerpoint-com-wsl/scripts",
);
const SHELL = Bun.which(IS_WINDOWS ? "powershell.exe" : "pwsh");
const OWN = {
  before: 0,
  powerpoint: { pid: 4242, started: "639028224050000000" },
  shell: { started: "639028224000000000" },
};

const decodeCases = Schema.decodeSync(
  Schema.fromJsonString(
    Schema.Record(Schema.String, Schema.Record(Schema.String, Schema.Unknown)),
  ),
  { onExcessProperty: "error" },
);

let cases: ReturnType<typeof decodeCases> = {};
let errors = "";

describe.skipIf(SHELL === null)("the PowerPoint of a job", () => {
  beforeAll(() => {
    withTempDir("own-powerpoint-", (work) => {
      const done = Bun.spawnSync(
        [
          SHELL ?? "",
          "-NoProfile",
          "-NonInteractive",
          ...(IS_WINDOWS ? ["-ExecutionPolicy", "Bypass"] : []),
          "-File",
          path.join(import.meta.dir, "own-powerpoint.stand-ins.ps1"),
          "-Scripts",
          SCRIPTS,
          "-Work",
          work,
        ],
        { stdout: "pipe", stderr: "pipe" },
      );
      errors = done.stderr.toString();
      expect(`${errors}${String(done.exitCode)}`).toEndWith("0");
      cases = decodeCases(done.stdout.toString());
    });
  }, 60_000);

  test("one that hangs is stopped by its ID, and the user's stays", () => {
    expect(cases["hangs"]).toMatchObject({
      outcome: "stopped",
      stopped: [4242],
    });
  });

  test("the job's PowerShell is stopped first, unless its ID belongs to another by now", () => {
    expect(cases["shell"]).toMatchObject({ stopped: [999, 4242] });
    expect(cases["reused-shell"]).toMatchObject({ stopped: [4242] });
  });

  test("a PowerPoint that the job could not record stays", () => {
    expect(cases["unknown"]).toMatchObject({
      outcome: "unknown",
      stopped: [999],
      closed: 0,
    });
  });

  test("one that quits when asked is not stopped, and one that lingers is", () => {
    expect(cases["quits"]).toMatchObject({ outcome: "quit", stopped: [] });
    expect(cases["lingers"]).toMatchObject({
      outcome: "stopped",
      stopped: [4242],
    });
  });

  test("one that outlives its stop is reported as running", () => {
    expect(cases["stuck"]).toMatchObject({ outcome: "running" });
  });

  test("an ID that has ended or belongs to another process by now is left alone", () => {
    for (const name of [
      "gone",
      "reused-by-another-program",
      "reused-by-a-later-powerpoint",
    ]) {
      expect(cases[name]).toMatchObject({
        outcome: "gone",
        stopped: [],
        closed: 0,
      });
    }
    expect(cases["reused-while-it-closed"]).toMatchObject({
      outcome: "quit",
      stopped: [],
    });
  });

  test("one with a window or another deck stays, because the user may have opened it", () => {
    expect(cases["window"]).toMatchObject({
      outcome: "window",
      stopped: [],
      closed: 0,
    });
    expect(cases["window-meanwhile"]).toMatchObject({
      outcome: "window",
      stopped: [],
    });
    expect(cases["other-deck"]).toMatchObject({
      outcome: "decks",
      stopped: [],
    });
  });

  test("a job that finds no PowerPoint records the one it starts, and quits it", () => {
    expect(cases["measures"]).toMatchObject({
      exit: 0,
      problem: null,
      record: OWN,
      started: 1,
      closed: 1,
      quit: 1,
      asked: 1,
      report: true,
    });
  });

  test("a job that fails keeps the record and closes its deck", () => {
    expect(cases["fails-to-open"]).toMatchObject({ record: OWN, closed: 0 });
    expect(cases["fails-to-export"]).toMatchObject({
      record: OWN,
      closed: 1,
      quit: 0,
    });
  });

  test("a job that finds PowerPoint open stops, or records no process and never quits it", () => {
    expect(cases["open-before"]).toMatchObject({ exit: 3, started: 0 });
    expect(errors).toContain("PowerPoint is already running");
    expect(cases["open-before-and-allowed"]).not.toHaveProperty(
      "record.powerpoint",
    );
    expect(cases["open-before-and-allowed"]).toMatchObject({
      record: { before: 1 },
      closed: 1,
      quit: 0,
      report: true,
    });
    expect(cases["open-before-and-fails"]).toMatchObject({
      record: { before: 1 },
      closed: 1,
      quit: 0,
    });
  });

  test("an empty process list is asked for once more, and then counts as an open PowerPoint", () => {
    expect(cases["one-empty-count"]).toMatchObject({
      record: OWN,
      asked: 2,
      report: true,
    });
    expect(cases["empty-counts"]).toMatchObject({
      exit: 3,
      started: 0,
      asked: 2,
    });
    expect(errors).toContain("Windows gave no process list twice");
    expect(cases["empty-counts-and-allowed"]).toMatchObject({
      record: { before: null },
      quit: 0,
    });
  });

  test("a job that finished leaves a PowerPoint that the user opened meanwhile", () => {
    expect(cases["opened-meanwhile"]).toMatchObject({ closed: 1, quit: 0 });
  });
});
