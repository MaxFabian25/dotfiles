// The rules of own-powerpoint.ps1 and measure.ps1 about which PowerPoint a job may end, run against the stand-ins in
// own-powerpoint.stand-ins.ps1. GitHub's runners have PowerShell. Elsewhere the tests need pwsh on PATH.
import { beforeAll, describe, expect, test } from "bun:test";
import * as path from "node:path";
import { Schema } from "effect";
import {
  IS_WINDOWS,
  makeTempDir,
  removeTempDir,
} from "../../platform/testing/fixtures.ts";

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

const run = async (part: string) => {
  const work = makeTempDir("own-powerpoint-");
  try {
    const child = Bun.spawn(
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
        "-Part",
        part,
      ],
      { stdout: "pipe", stderr: "pipe" },
    );
    const [out, err, status] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ]);
    expect(`${err}${String(status)}`).toEndWith("0");
    expect(out).not.toBe("");
    return { err, cases: decodeCases(out) };
  } finally {
    removeTempDir(work);
  }
};

// The outcome of a -End case: what it said, the processes it stopped, and the decks it closed, where "own" is the job's.
const end = (
  said: string,
  stopped: ReadonlyArray<number>,
  closed: ReadonlyArray<string> = ["own"],
) => ({ said, stopped: [...stopped], closed: [...closed], quits: 0 });

describe.skipIf(SHELL === null)("the PowerPoint of a job", () => {
  beforeAll(async () => {
    const parts = await Promise.all([run("end"), run("measure")]);
    cases = { ...parts[0].cases, ...parts[1].cases };
    errors = parts[1].err;
  });

  test("one that ends by itself is not stopped, and one that lingers is stopped by its ID", () => {
    expect(cases["ends"]).toEqual(end("ended", [], []));
    expect(cases["lingers"]).toEqual(end("stopped", [4242]));
    expect(cases["stuck"]).toEqual(end("running", [4242]));
  });

  test("an ID that has ended or belongs to another process by now is left alone", () => {
    for (const name of [
      "gone",
      "reused-by-another-program",
      "reused-by-a-later-powerpoint",
    ]) {
      expect(cases[name]).toEqual(end("ended", [], []));
    }
  });

  test("the job's PowerShell loses its deck, and is stopped only when it doesn't end then", () => {
    expect(cases["shell-ends"]).toEqual(end("ended", []));
    expect(cases["shell-hangs"]).toEqual(end("stopped", [999, 4242]));
    expect(cases["shell-reused"]).toEqual(end("stopped", [4242]));
    expect(cases["own-shell"]).toEqual(end("stopped", [4242]));
  });

  test("one with a window stays and loses only the job's deck, also when the window appears while it is busy", () => {
    expect(cases["window"]).toEqual(end("window", []));
    expect(cases["window-while-busy"]).toEqual(end("window", []));
    expect(cases["window-and-deck-stays"]).toEqual(
      end("window deck own", [], []),
    );
  });

  test("one with another deck, a deck in Protected View or a second process stays", () => {
    expect(cases["other-deck"]).toEqual(end("decks", []));
    expect(cases["protected-view"]).toEqual(end("decks", []));
    expect(cases["second-process"]).toEqual(end("second", []));
  });

  test("a deck is the job's only by its whole path, and only without a window", () => {
    expect(cases["same-names"]).toEqual(
      end("window deck T:\\user\\pptcom-1\\deck.pptx", []),
    );
    expect(cases["same-names-without-a-window"]).toEqual(
      end("decks deck https://drive/pptcom-1/deck.pptx", []),
    );
    expect(cases["short-folder-name"]).toEqual(
      end("decks deck T:\\PPTCOM~1\\deck.pptx", []),
    );
    expect(cases["own-deck-in-a-window"]).toEqual(
      end("decks deck own", [], []),
    );
  });

  test("the job's own slide show ends with its deck, and the user's stays", () => {
    expect(cases["own-deck-in-a-slide-show"]).toEqual(end("stopped", [4242]));
    expect(cases["users-slide-show"]).toEqual(end("decks", []));
  });

  test("one that was open before the job stays, whatever else the record says", () => {
    expect(cases["recorded-as-open-before"]).toEqual(end("before", []));
  });

  test("the script in own-scripts.md closes its own deck and leaves the user's of the same names", async () => {
    const { cases: found } = await run("recipe");
    expect(found["recipe"]).toMatchObject({
      said: ["job folder its own", "window deck the user's"],
      problem: "",
      fails: "unread deck own",
      stopped: [],
      closed: ["own"],
      left: ["the user's"],
    });
    expect(found["recipe-show"]).toMatchObject({
      said: ["job folder its own", "stopped"],
      problem: "the link test failed",
      stopped: [4242],
      closed: ["own"],
      left: [],
    });
    expect(found["recipe-spelled"]).toMatchObject({
      said: ["job folder its own", "stopped"],
      problem: "",
      stopped: [4242],
      closed: ["T:\\PPTCOM~1\\deck.pptx"],
      left: [],
    });
    expect(found["recipe"]?.["folder"]).toMatch(/^pptcom-[0-9a-f]{32}$/);
  });

  test("one that gives no answer in time is stopped, and the answer says so", () => {
    expect(cases["hangs"]).toEqual(end("stopped silent", [4242], []));
    expect(cases["refuses"]).toEqual(end("stopped silent", [4242], []));
    expect(cases["asks-to-retry-later"]).toEqual(
      end("stopped silent", [4242], []),
    );
    expect(cases["refuses-once"]).toEqual(end("stopped", [4242]));
  });

  test("where something can't be read, nothing is stopped", () => {
    expect(cases["no-usable-answer"]).toEqual(end("unread deck own", [], []));
    expect(cases["deck-windows-unread"]).toEqual(
      end("unread deck own", [], []),
    );
    expect(cases["no-answer-at-all"]).toEqual(end("unread", [], []));
    expect(cases["views-unread"]).toEqual(end("unread deck own", []));
    expect(cases["window-unread"]).toEqual(end("unread", []));
    expect(cases["no-process-list"]).toMatchObject({ stopped: [], closed: [] });
    expect(cases["process-list-lost"]).toEqual(end("unread", []));
    expect(cases["unknown"]).toEqual(end("unknown", []));
    expect(cases["without-a-record"]).toEqual({ said: "threw" });
    expect(cases["unknown-and-ended"]).toEqual(end("ended", [], []));
  });

  test("a job that finds no PowerPoint records the one it starts, and never quits it", () => {
    expect(cases["measures"]).toMatchObject({
      exit: 0,
      problem: null,
      record: OWN,
      started: 1,
      closed: 1,
      quit: 0,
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

  test("a job that got the user's PowerPoint after its count records no process", () => {
    expect(cases["attached-to-the-users"]).toMatchObject({
      record: { before: 0, reason: "nothing shows that a script started it" },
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
});
