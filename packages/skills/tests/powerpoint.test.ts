import { afterEach, beforeEach, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import * as BunFileSystem from "@effect/platform-bun/BunFileSystem";
import { Effect, Layer } from "effect";
import { recordingStdio } from "../src/lib/cli.ts";
import { main } from "../src/powerpoint-com-wsl/scripts/powerpoint.ts";
import { fakeWindows, undeletable, WIN_TEMP } from "./office-fake-windows.ts";
import type { Behaviour, Outcome } from "./office-fake-windows.ts";

const REPO = path.resolve(import.meta.dir, "../../..");
const HERE = path.join(REPO, "skills/powerpoint-com-wsl/scripts");
const BUNDLE = path.join(HERE, "powerpoint.mjs");
const USAGE =
  "usage: powerpoint.mjs [-h] [--json JSON] [--pdf PDF] [--allow-running]\n" +
  "                      [--job-timeout JOB_TIMEOUT]\n                      deck\n";

// What measure.ps1 writes for a deck of two slides: three words broken in a text box and two table cells.
const DECK =
  '\uFEFF{"note": "first", "version": "16.0", "pages": [{"index": 1, "shapes": [{"left": 1.5, "text": {"splits": ["Alexande|r"]}}, ' +
  '{"rows": [{"cells": [{"splits": ["a|b", "c|d"]}, {"lines": 1}]}]}, {"name": "pic"}]}, {"shapes": []}], ' +
  '"name": "Ø", "w": 960.0, "h": 5.4E-05}';

let base = "";
let deck = "";
let fake: ReturnType<typeof fakeWindows> | undefined;

beforeEach(() => {
  // The native one writes out a short Windows name such as RUNNER~1, as the script does.
  base = fs.realpathSync.native(
    fs.mkdtempSync(path.join(os.tmpdir(), "powerpoint-test-")),
  );
  deck = path.join(base, "deck.pptx");
  fs.writeFileSync(deck, "PK a deck");
});

afterEach(() => {
  fake?.cleanup();
  fake = undefined;
  fs.rmSync(base, { recursive: true, force: true });
});

// A measure.ps1 that writes these files in its folder and ends as the outcome says.
const measure =
  (files: Record<string, string>, outcome: Outcome = { status: 0 }) =>
  (_script: string, work: string): Outcome => {
    for (const [name, content] of Object.entries(files)) {
      fs.writeFileSync(path.join(work, name), content);
    }
    return outcome;
  };

const powerpoint = async (
  argv: ReadonlyArray<string>,
  behaviour: Behaviour = {},
  files: typeof undeletable = BunFileSystem.layer,
) => {
  fake = fakeWindows(behaviour);
  const stdio = recordingStdio();
  const status = await Effect.runPromise(
    main(argv, HERE).pipe(
      Effect.provide(Layer.mergeAll(stdio.layer, fake.layer, files)),
    ),
  );
  return {
    status,
    out: stdio.text("out"),
    err: stdio.text("err"),
    calls: fake.calls,
    kills: fake.kills,
    limits: fake.limits,
    temp: fake.temp,
  };
};

const jobName = (
  calls: ReadonlyArray<{ readonly cmd: ReadonlyArray<string> }>,
) =>
  /pptcom-[0-9a-f]{8}/.exec(
    calls.map((call) => call.cmd.join(" ")).join("\n"),
  )?.[0] ?? "";

test("measures a deck with powerpoint.py's command line, writes its JSON and PDF, and counts the broken words", async () => {
  const json = path.join(base, "layout.json");
  const pdf = path.join(base, "deck.pdf");
  let copied: Array<string> = [];
  const done = await powerpoint(
    [deck, "--json", json, "--pdf", pdf, "--allow-running"],
    {
      script: (script, work) => {
        copied = fs.readdirSync(work).sort();
        return measure({ "deck.json": DECK, "deck.pdf": "%PDF" })(script, work);
      },
    },
  );
  const name = jobName(done.calls);
  expect(done.status).toBe(0);
  expect(done.err).toBe("");
  expect(done.out).toBe(
    "PowerPoint 16.0: 2 pages, 3 words broken across lines\n",
  );
  expect(done.calls.map((call) => call.cmd)).toEqual([
    [
      "powershell.exe",
      "-NoProfile",
      "-NonInteractive",
      "-Command",
      "[IO.Path]::GetTempPath()",
    ],
    ["wslpath", "-u", WIN_TEMP],
    [
      "powershell.exe",
      "-NoProfile",
      "-NonInteractive",
      "-ExecutionPolicy",
      "Bypass",
      "-File",
      `${WIN_TEMP}\\${name}\\measure.ps1`,
      "-Name",
      "deck",
      "-Pdf",
      "-AllowRunning",
    ],
  ]);
  expect(done.calls[2]?.cwd).toBe(path.join(done.temp, name));
  expect(copied).toEqual(["deck.pptx", "measure.ps1", "own-powerpoint.ps1"]);
  // Everything that measure.ps1 wrote, in its order, also what this program doesn't read.
  expect(fs.readFileSync(json, "utf8")).toBe(
    '{"note":"first","version":"16.0","pages":[{"index":1,"shapes":[{"left":1.5,"text":{"splits":["Alexande|r"]}},' +
      '{"rows":[{"cells":[{"splits":["a|b","c|d"]},{"lines":1}]}]},{"name":"pic"}]},{"shapes":[]}],' +
      '"name":"Ø","w":960,"h":0.000054}',
  );
  expect(fs.readFileSync(pdf, "utf8")).toBe("%PDF");
  expect(fs.readdirSync(done.temp)).toEqual([]);
});

test("without --pdf and --allow-running the job gets neither switch", async () => {
  const done = await powerpoint([deck], {
    script: measure({ "deck.json": DECK }),
  });
  expect(done.status).toBe(0);
  const command = done.calls[2]?.cmd ?? [];
  expect(command.slice(-2)).toEqual(["-Name", "deck"]);
  expect(done.limits).toEqual([900]);
  expect(command.at(-3)).toEndWith("\\measure.ps1");
});

test("a PowerPoint already running stops the job with exit 3 and what measure.ps1 said", async () => {
  const json = path.join(base, "layout.json");
  const done = await powerpoint([deck, "--json", json], {
    script: measure(
      {},
      {
        status: 3,
        stderr: "  PowerPoint is already running; pass -AllowRunning\r\n",
      },
    ),
  });
  expect(done.status).toBe(3);
  expect(done.out).toBe("");
  expect(done.err).toBe(
    "powerpoint.mjs: PowerPoint is already running; pass -AllowRunning\n",
  );
  expect(fs.existsSync(json)).toBe(false);
  expect(fs.readdirSync(done.temp)).toEqual([]);
});

test("a measure that failed exits 1 with the end of the error it printed", async () => {
  const err = "err é ".repeat(300);
  const done = await powerpoint([deck], {
    script: measure({ "deck.json": DECK }, { status: 1, stderr: err }),
  });
  expect(done.status).toBe(1);
  expect(done.err).toBe(
    `powerpoint.mjs: PowerPoint could not measure ${deck}: ${err.trim().slice(-800)}\nThe job recorded no PowerPoint, so none was stopped.\n`,
  );
});

const SHELL = '"shell":{"pid":999,"started":"639028224040000000"}';
const OWN = `{"before":0,${SHELL},"powerpoint":{"pid":4242,"started":"639028224050000000"}}`;

// A job that ends as given after it wrote powerpoint.json, and an own-powerpoint.ps1 that prints an answer.
const failing =
  (
    record: string | undefined,
    outcome: Outcome,
    answer: Outcome = { status: 0, stdout: "stopped\r\n" },
  ) =>
  (script: string, work: string): Outcome =>
    script.endsWith("\\own-powerpoint.ps1")
      ? answer
      : measure(
          record === undefined ? {} : { "powerpoint.json": record },
          outcome,
        )(script, work);

const ends = (calls: ReadonlyArray<{ readonly cmd: ReadonlyArray<string> }>) =>
  calls.filter((call) => call.cmd.includes("-End")).map((call) => call.cmd);

test("a job past its limit has its own PowerPoint ended", async () => {
  const done = await powerpoint([deck, "--job-timeout", "7"], {
    script: failing(OWN, { status: "hang" }),
  });
  const folder = `${WIN_TEMP}\\${jobName(done.calls)}`;
  expect(done.status).toBe(1);
  expect(done.err).toBe(
    `powerpoint.mjs: PowerPoint did not finish measuring ${deck} within 7 s. The job's PowerPoint (process 4242) was stopped.\n`,
  );
  expect(ends(done.calls)[0]?.slice(-4)).toEqual([
    "-File",
    `${folder}\\own-powerpoint.ps1`,
    "-End",
    folder,
  ]);
  expect(done.limits).toEqual([7]);
  expect(done.kills).toHaveLength(1);
  expect(fs.readdirSync(done.temp)).toEqual([]);
});

test("a job without a deck.json has its own PowerPoint ended", async () => {
  const done = await powerpoint([deck], {
    script: failing(OWN, { status: 0 }, { status: 0, stdout: "ended\r\n" }),
  });
  expect(done.status).toBe(1);
  expect(done.err).toBe(
    `powerpoint.mjs: PowerPoint could not measure ${deck}: PowerShell printed no error\nThe job's PowerPoint (process 4242) has ended.\n`,
  );
  expect(ends(done.calls)).toHaveLength(1);
  expect(done.kills).toEqual([]);
});

test("says when the job's PowerPoint was left, or its stop failed", async () => {
  for (const [answer, said] of [
    [{ stdout: "stopped silent" }, "It gave no answer about its decks"],
    [{ stdout: "running" }, "did not stop and is still running."],
    [{ stdout: "window" }, "was left running, because it shows a window"],
    [
      { stdout: "window deck C:\\Users\\u\\My decks\\deck.pptx" },
      "the user's. A deck that may be the job's was left open in it: C:\\Users\\u\\My decks\\deck.pptx.",
    ],
    [{ stdout: "before" }, "because it was open before the job"],
    [{ stdout: "second" }, "because a second PowerPoint process"],
    [{ stdout: "decks" }, "was left running, because it holds another deck"],
    [{ stdout: "unread" }, "Windows or PowerPoint did not say"],
    [
      { stderr: "no record" },
      "may be left, because its stop failed: no record",
    ],
    [{ status: "hang" }, "its stop failed: no answer within 180 s"],
  ] as const) {
    const done = await powerpoint([deck], {
      script: failing(OWN, { status: 1 }, { status: 0, ...answer }),
    });
    expect(done.err).toContain(said);
    fake?.cleanup();
  }
});

test("where PowerPoint was or may have been open before the job, nothing is stopped and the deck is named", async () => {
  for (const [before, said] of [
    ["2", "PowerPoint was open before the job"],
    ["null", "Windows gave no count"],
  ] as const) {
    for (const status of [1, "hang"] as const) {
      const done = await powerpoint([deck, "--allow-running"], {
        script: failing(`{"before":${before},${SHELL}}`, { status }),
      });
      expect(done.status).toBe(1);
      expect(done.err).toContain(said);
      expect(done.err).toContain(`${jobName(done.calls)}\\deck.pptx`);
      expect(ends(done.calls)).toEqual([]);
      fake?.cleanup();
    }
  }
});

test("after a job that finished, only a PowerPoint that did not end by itself is reported", async () => {
  for (const [answer, said] of [
    ["ended", ""],
    [
      "window",
      "powerpoint.mjs: The job's PowerPoint (process 4242) was left running, because it shows a window that may be the user's.\n",
    ],
  ] as const) {
    const done = await powerpoint([deck], {
      script: (script, work) =>
        script.endsWith("\\own-powerpoint.ps1")
          ? { status: 0, stdout: answer }
          : measure({ "deck.json": DECK, "powerpoint.json": OWN })(
              script,
              work,
            ),
    });
    expect(done.status).toBe(0);
    expect(done.out).toContain("2 pages");
    expect(done.err).toBe(said);
    expect(ends(done.calls)).toHaveLength(1);
    fake?.cleanup();
  }
});

test("a job that finished in a PowerPoint that was open before ends nothing", async () => {
  const done = await powerpoint([deck, "--allow-running"], {
    script: measure({
      "deck.json": DECK,
      "powerpoint.json": `{"before":1,${SHELL}}`,
    }),
  });
  expect(done.status).toBe(0);
  expect(done.err).toBe("");
  expect(ends(done.calls)).toEqual([]);
});

test("a negative limit counts as 0", async () => {
  const done = await powerpoint([deck, "--job-timeout=-5"], {
    script: measure({ "deck.json": DECK }),
  });
  expect(done.limits).toEqual([0]);
});

test("a PowerPoint whose process ID the job could not read is reported", async () => {
  const done = await powerpoint([deck], {
    script: failing(
      `{"before":0,${SHELL},"reason":"no window"}`,
      { status: 1 },
      { status: 0, stdout: "unknown" },
    ),
  });
  expect(done.err).toContain(
    "A PowerPoint may be left: the job can't tell which process is its own (no window).",
  );
});

test("no PowerPoint is said to be left once the job recorded why it knows none, and none runs", async () => {
  const LEFT =
    "A PowerPoint may be left: the job can't tell which process is its own.";
  for (const [reason, left] of [
    [',"reason":"no window"', false],
    ["", true],
  ] as const) {
    const done = await powerpoint([deck], {
      script: failing(
        `{"before":0,${SHELL}${reason}}`,
        { status: 1 },
        { status: 0, stdout: "ended" },
      ),
    });
    expect(done.err).toContain("PowerPoint could not measure");
    expect(done.err.includes("may be left")).toBe(left);
    expect(done.err.includes(LEFT)).toBe(left);
    expect(done.err).toEndWith("\n");
    expect(done.err).not.toEndWith("\n\n");
    fake?.cleanup();
  }
});

test("a limit that falls while PowerPoint starts waits for the process ID", async () => {
  const done = await powerpoint([deck], {
    script: (script, work) => {
      if (!script.endsWith("\\own-powerpoint.ps1")) {
        setTimeout(() => {
          fs.writeFileSync(path.join(work, "powerpoint.json"), OWN);
        }, 20);
      }
      return failing(`{"before":0,${SHELL}}`, { status: "hang" })(script, work);
    },
  });
  expect(done.err).toContain("(process 4242) was stopped.");
});

test("a deck.json without a list of pages ends in one sentence, exit 1 and no JSON file", async () => {
  const json = path.join(base, "layout.json");
  for (const [written, reason] of [
    ['{"version":"16.0","pages":{}}', '["pages"]'],
    ["not json", "JSON"],
  ] as const) {
    const done = await powerpoint([deck, "--json", json], {
      script: measure({ "deck.json": written }),
    });
    expect(done.status).toBe(1);
    expect(done.out).toBe("");
    expect(done.err).toStartWith(
      "powerpoint.mjs: deck.json holds no measurements: ",
    );
    expect(done.err).toContain(reason);
    expect(done.err.split("\n")).toHaveLength(2);
    expect(fs.existsSync(json)).toBe(false);
    fake?.cleanup();
  }
});

test("a deck that isn't there and a file that can't be written end the run with one sentence and exit 1, and leave no job folder", async () => {
  const missing = path.join(base, "no-such-folder/file");
  for (const argv of [
    [missing],
    [deck, "--json", missing],
    [deck, "--pdf", missing],
  ]) {
    const done = await powerpoint(argv, {
      script: measure({ "deck.json": DECK, "deck.pdf": "%PDF" }),
    });
    expect(done.status).toBe(1);
    expect(done.out).toBe("");
    expect(done.err).toStartWith("powerpoint.mjs: ");
    expect(done.err).toContain("ENOENT: no such file or directory");
    expect(done.err).toContain(missing);
    expect(done.err.split("\n")).toHaveLength(2);
    expect(fs.readdirSync(done.temp)).toEqual([]);
    fake?.cleanup();
  }
});

test("a powershell.exe that can't start ends the run with one sentence and exit 1, and leaves no job folder", async () => {
  // At the first question, and when the job starts.
  for (const [argument, calls] of [
    ["-Command", 1],
    ["-File", 3],
  ] as const) {
    const done = await powerpoint([deck], {
      missing: (cmd) => cmd.includes(argument),
    });
    expect([done.status, done.out]).toEqual([1, ""]);
    expect(done.err).toBe(
      "powerpoint.mjs: powershell.exe could not start: it is not there\n",
    );
    expect(done.calls).toHaveLength(calls);
    expect(fs.readdirSync(done.temp)).toEqual([]);
    fake?.cleanup();
  }
});

test("a job folder that can't be deleted is named, and the measurement counts all the same", async () => {
  const done = await powerpoint(
    [deck],
    { script: measure({ "deck.json": DECK }) },
    undeletable,
  );
  expect(done.err).toBe(
    `powerpoint.mjs: could not delete the job folder ${path.join(done.temp, jobName(done.calls))}\n`,
  );
  expect(done.status).toBe(0);
});

test("Windows that reports no temp folder ends the run with exit 1", async () => {
  const done = await powerpoint([deck], { temp: "\r\n" });
  expect(done.status).toBe(1);
  expect(done.err).toBe(
    "powerpoint.mjs: Windows did not report a temp folder\n",
  );
});

test("wrong arguments exit 2 with the usage and start nothing", async () => {
  const cases: ReadonlyArray<readonly [ReadonlyArray<string>, string]> = [
    [[], "the following arguments are required: deck"],
    [[deck, "--pdf"], "Option '--pdf <value>' argument missing"],
    [
      [deck, "--allow-running=x"],
      "Option '--allow-running' does not take an argument",
    ],
    [[deck, "other.pptx"], "unrecognized arguments: other.pptx"],
    [
      [deck, "--job-timeout", "soon"],
      'argument --job-timeout: invalid int value: "soon"',
    ],
  ];
  for (const [argv, message] of cases) {
    const done = await powerpoint(argv);
    expect(done.status).toBe(2);
    expect(done.err).toBe(`${USAGE}powerpoint.mjs: error: ${message}\n`);
    expect(done.calls).toEqual([]);
    fake?.cleanup();
  }
});

test("-h prints the help", async () => {
  const done = await powerpoint(["-h"]);
  expect(done.status).toBe(0);
  expect(done.out).toBe(
    `${USAGE}\nMeasure a deck in desktop PowerPoint on Windows from WSL.\n\npositional arguments:\n  deck\n\noptions:\n` +
      "  -h, --help            show this help message and exit\n  --json JSON           write the measurements here\n" +
      "  --pdf PDF             export PowerPoint's own PDF here\n" +
      "  --allow-running       measure in a PowerPoint that is already open\n" +
      "  --job-timeout JOB_TIMEOUT\n                        seconds before the job is stopped (900)\n",
  );
});

test("the bundled powerpoint.mjs exits 2 with the usage for wrong arguments", () => {
  const done = Bun.spawnSync([process.execPath, "--no-env-file", BUNDLE], {
    stdout: "pipe",
    stderr: "pipe",
  });
  expect(done.exitCode).toBe(2);
  expect(done.stderr.toString()).toBe(
    `${USAGE}powerpoint.mjs: error: the following arguments are required: deck\n`,
  );
});
