import { afterEach, beforeEach, expect, test } from "vite-plus/test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { Effect, Layer } from "effect";
import { recordingStdio } from "../src/lib/cli.ts";
import { main } from "../src/powerpoint-com-wsl/scripts/powerpoint.ts";
import { fakeWindows, WIN_TEMP } from "./office-fake-windows.ts";
import type { Behaviour, Outcome } from "./office-fake-windows.ts";

const REPO = path.resolve(import.meta.dirname, "../../..");
const HERE = path.join(REPO, "skills/powerpoint-com-wsl/scripts");
const BUNDLE = path.join(HERE, "powerpoint.mjs");
const USAGE =
  "usage: powerpoint.mjs [-h] [--json JSON] [--pdf PDF] [--allow-running] deck\n";

// What measure.ps1 writes for a deck of two slides: three words broken in a text box and two table cells.
const DECK =
  '\uFEFF{"version": "16.0", "pages": [{"shapes": [{"text": {"splits": ["Alexande|r"]}, "left": 1.5}, ' +
  '{"rows": [{"cells": [{"splits": ["a|b", "c|d"]}, {"lines": 1}]}]}, {"name": "pic"}]}, {"shapes": []}], ' +
  '"note": "Ø", "w": 960.0, "h": 5.4E-05}';

let base = "";
let deck = "";
let fake: ReturnType<typeof fakeWindows> | undefined;

beforeEach(() => {
  base = fs.realpathSync(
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
  expect(copied).toEqual(["deck.pptx", "measure.ps1"]);
  // As Python's json.dumps wrote it: spaces after separators, ASCII only, and floats in Python's form.
  expect(fs.readFileSync(json, "utf8")).toBe(
    '{"version": "16.0", "pages": [{"shapes": [{"text": {"splits": ["Alexande|r"]}, "left": 1.5}, ' +
      '{"rows": [{"cells": [{"splits": ["a|b", "c|d"]}, {"lines": 1}]}]}, {"name": "pic"}]}, {"shapes": []}], ' +
      '"note": "\\u00d8", "w": 960.0, "h": 5.4e-05}',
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
  expect(command.at(-3)).toMatch(/\\measure\.ps1$/u);
});

test("a PowerPoint already running stops the job with exit 3 and what measure.ps1 said", async () => {
  const json = path.join(base, "layout.json");
  const done = await powerpoint([deck, "--json", json], {
    script: measure(
      {},
      {
        status: 3,
        stdout: "  PowerPoint is already running; pass -AllowRunning\r\n",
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

test("a measure that failed exits 1 with the end of what it printed on both streams", async () => {
  const out = "out ".repeat(300);
  const err = "err é ".repeat(300);
  const done = await powerpoint([deck], {
    script: measure(
      { "deck.json": DECK },
      { status: 1, stdout: out, stderr: err },
    ),
  });
  expect(done.status).toBe(1);
  expect(done.err).toBe(
    `powerpoint.mjs: PowerPoint could not measure ${deck}: ${out.trim().slice(-800)} ${err.trim().slice(-800)}\n`,
  );
});

test("a measure that wrote no deck.json exits 1", async () => {
  const done = await powerpoint([deck], { script: measure({}, { status: 0 }) });
  expect(done.status).toBe(1);
  expect(done.err).toBe(
    `powerpoint.mjs: PowerPoint could not measure ${deck}:  \n`,
  );
});

test("Windows that reports no temp folder ends the run with exit 1", async () => {
  const done = await powerpoint([deck], { temp: "\r\n" });
  expect(done.status).toBe(1);
  expect(done.err).toBe(
    "powerpoint.mjs: Windows did not report a temp folder\n",
  );
});

test("wrong arguments exit 2 with argparse's usage and start nothing", async () => {
  const cases: ReadonlyArray<readonly [ReadonlyArray<string>, string]> = [
    [[], "the following arguments are required: deck"],
    [[deck, "--pdf"], "argument --pdf: expected one argument"],
    [
      [deck, "--allow-running=x"],
      "argument --allow-running: ignored explicit argument 'x'",
    ],
    [[deck, "--frob"], "unrecognized arguments: --frob"],
  ];
  for (const [argv, message] of cases) {
    const done = await powerpoint(argv);
    expect(done.status).toBe(2);
    expect(done.err).toBe(`${USAGE}powerpoint.mjs: error: ${message}\n`);
    expect(done.calls).toEqual([]);
    fake?.cleanup();
  }
});

test("-h prints argparse's help", async () => {
  const done = await powerpoint(["-h"]);
  expect(done.status).toBe(0);
  expect(done.out).toBe(
    `${USAGE}\nMeasure a deck in desktop PowerPoint on Windows from WSL.\n\npositional arguments:\n  deck\n\noptions:\n` +
      "  -h, --help       show this help message and exit\n  --json JSON      write the measurements here\n" +
      "  --pdf PDF        export PowerPoint's own PDF here\n  --allow-running  measure in a PowerPoint that is already open\n",
  );
});

test("the bundled powerpoint.mjs exits 2 with argparse's usage for wrong arguments", () => {
  const done = Bun.spawnSync([process.execPath, "--no-env-file", BUNDLE], {
    stdout: "pipe",
    stderr: "pipe",
  });
  expect(done.exitCode).toBe(2);
  expect(done.stderr.toString()).toBe(
    `${USAGE}powerpoint.mjs: error: the following arguments are required: deck\n`,
  );
});
