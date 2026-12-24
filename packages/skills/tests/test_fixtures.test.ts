import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import * as BunFileSystem from "@effect/platform-bun/BunFileSystem";
import { Workbook } from "exceljs";
import { Effect, Fiber, Layer } from "effect";
import { TestClock } from "effect/testing";
import { readZip } from "../src/excel-com-wsl/zip.ts";
import {
  build,
  columnLetter,
  crashedJobs,
  endJob,
  jobExcels,
  leftExcels,
  MANY,
  main,
  PAIRS,
  parseCrashes,
  parseExcels,
  SINGLES,
  stopUnreported,
  USAGE,
} from "../src/excel-com-wsl/scripts/test_fixtures.ts";
import { recordingStdio } from "../src/lib/cli.ts";
import { Processes } from "../src/lib/processes.ts";
import { fakeWindows } from "./office-fake-windows.ts";

const REPO = path.resolve(import.meta.dir, "../../..");
const BUNDLE = path.join(
  REPO,
  "skills/excel-com-wsl/scripts/test_fixtures.mjs",
);

let out = "";

beforeAll(async () => {
  out = fs.realpathSync(
    fs.mkdtempSync(path.join(os.tmpdir(), "fixtures-test-")),
  );
  await Effect.runPromise(build(out));
});

afterAll(() => {
  fs.rmSync(out, { recursive: true, force: true });
});

// The XML of one part of a workbook the suite built.
const part = (book: string, name: string) => {
  const found = readZip(fs.readFileSync(path.join(out, book))).find(
    (entry) => entry.name === name,
  );
  return found === undefined ? "" : new TextDecoder().decode(found.data);
};

const sheetXml = (book: string, index: number) =>
  part(book, `xl/worksheets/sheet${String(index)}.xml`);

const read = async (book: string) => {
  const workbook = new Workbook();
  await workbook.xlsx.readFile(path.join(out, book));
  return workbook;
};

const names = (book: string) =>
  [
    ...part(book, "xl/workbook.xml").matchAll(
      /<definedName name="([^"]*)"(?: localSheetId="(\d+)")?>([^<]*)<\/definedName>/g,
    ),
  ].map(([, name, sheet, text]) => ({
    name,
    sheet,
    text: (text ?? "").replaceAll("&amp;", "&"),
  }));

const calcPr = (book: string) =>
  /<calcPr\b[^>]*\/>/.exec(part(book, "xl/workbook.xml"))?.[0] ?? "";

describe("the fixture workbooks, read back", () => {
  test("tiny.xlsx holds the model, its names and no cached values, and forcefull.xlsx asks for a full calculation", async () => {
    const sheet = (await read("tiny.xlsx")).getWorksheet("Model");
    expect(sheet?.getCell("B1").value).toBe(0.05);
    expect(sheet?.getCell("B2").value).toBe(100);
    expect(sheet?.getCell("B3").value).toEqual({ formula: "B2*(1+Growth)" });
    expect(sheet?.getCell("B4").value).toEqual({ formula: "B3*(1+Growth)" });
    expect(sheetXml("tiny.xlsx", 1)).not.toContain("<v>110.25</v>");
    expect(names("tiny.xlsx")).toEqual([
      { name: "Growth", sheet: undefined, text: "Model!$B$1" },
      { name: "Result", sheet: undefined, text: "Model!$B$4" },
    ]);
    expect(calcPr("tiny.xlsx")).toBe(
      '<calcPr calcId="124519" fullCalcOnLoad="1"/>',
    );
    expect(calcPr("forcefull.xlsx")).toBe(
      '<calcPr calcId="124519" fullCalcOnLoad="1" forceFullCalc="1"/>',
    );
    expect(names("forcefull.xlsx")).toEqual(names("tiny.xlsx"));
  });

  test("protected.xlsx protects three sheets, hides one formula and types its errors in as error values", async () => {
    const book = await read("protected.xlsx");
    expect(book.worksheets.map((sheet) => sheet.name)).toEqual([
      "Open",
      "Typed",
      "Locked",
      "LockedClean",
      "LockedTyped",
    ]);
    const protectedSheets = [1, 2, 3, 4, 5].map((index) =>
      /<sheetProtection sheet="1"/.test(sheetXml("protected.xlsx", index)),
    );
    expect(protectedSheets).toEqual([false, false, true, true, true]);
    const typed = book.getWorksheet("Typed");
    expect(
      [1, 2, 3, 4, 5, 6, 7, 8].map(
        (row) => typed?.getCell(`A${String(row)}`).value,
      ),
    ).toEqual([
      { error: "#N/A" },
      { formula: "1+1" },
      "text",
      true,
      false,
      { formula: '""' },
      "TRUE",
      { formula: "1=2" },
    ]);
    expect(typed?.getCell("A9").value).toBe("x".repeat(300));
    const locked = book.getWorksheet("Locked");
    expect(locked?.getCell("A3").value).toEqual({ error: "#N/A" });
    expect(locked?.getCell("C5").protection).toEqual({
      locked: true,
      hidden: true,
    });
    expect(book.getWorksheet("LockedTyped")?.getCell("A1").value).toEqual({
      error: "#N/A",
    });
  });

  test("scan.xlsx marks its array formulas as dynamic, as Excel writes them, and keeps its merges, cells and name", async () => {
    const book = await read("scan.xlsx");
    expect(book.worksheets.map((sheet) => sheet.name)).toEqual([
      "Spill",
      "SpillOnly",
      "Merged",
      "Joined",
      "Many",
      "It's",
      "Far",
    ]);
    expect(sheetXml("scan.xlsx", 1)).toContain(
      '<c r="A1" cm="1"><f t="array" ref="A1:A3">IF(_xlfn.SEQUENCE(3)=2,NA(),1)</f>',
    );
    expect(sheetXml("scan.xlsx", 2)).toContain(
      '<c r="B2" cm="1"><f t="array" ref="B2:B5">IF(_xlfn.SEQUENCE(4)&gt;2,NA(),1)</f>',
    );
    expect(sheetXml("scan.xlsx", 3)).toContain(
      '<c r="D2" cm="1"><f t="array" ref="D2:D3">',
    );
    const all = [1, 2, 3, 4, 5, 6, 7]
      .map((index) => sheetXml("scan.xlsx", index))
      .join("");
    expect(all.match(/ cm="1"/g)).toHaveLength(3);
    expect(part("scan.xlsx", "xl/metadata.xml")).toContain(
      '<xda:dynamicArrayProperties fDynamic="1" fCollapsed="0"/>',
    );
    expect(part("scan.xlsx", "[Content_Types].xml")).toContain(
      '<Override PartName="/xl/metadata.xml"',
    );
    expect(part("scan.xlsx", "xl/_rels/workbook.xml.rels")).toContain(
      'Target="metadata.xml"',
    );
    expect(sheetXml("scan.xlsx", 3)).toContain('<mergeCell ref="A1:B2"/>');
    expect(sheetXml("scan.xlsx", 4)).toContain('<mergeCell ref="A1:B2"/>');
    const many = book.getWorksheet("Many");
    expect(
      MANY.every(
        ([row, column]) =>
          JSON.stringify(many?.getCell(row, column).value) ===
          '{"formula":"NA()"}',
      ),
    ).toBe(true);
    expect(MANY).toHaveLength(150);
    const far = book.getWorksheet("Far");
    expect(far?.getCell("ZZ900000").value).toEqual({ formula: "1/0" });
    expect(far?.getCell("XFD1048576").value).toBe(5);
    expect(/<sheetProtection sheet="1"/.test(sheetXml("scan.xlsx", 7))).toBe(
      true,
    );
    expect(names("scan.xlsx")).toEqual([
      { name: "Tripled", sheet: undefined, text: "'It''s'!$C$3" },
    ]);
  });

  test("r1c1.xlsx asks for R1C1 reference style, and scattered.xlsx spreads 120 error cells over the sheet", async () => {
    expect(calcPr("r1c1.xlsx")).toBe(
      '<calcPr calcId="124519" fullCalcOnLoad="1" refMode="R1C1"/>',
    );
    const scattered = (await read("scattered.xlsx")).getWorksheet("Scattered");
    const cells: Array<string> = [];
    scattered?.eachRow((row) => {
      row.eachCell((cell) => {
        cells.push(cell.address);
      });
    });
    expect(cells).toHaveLength(120);
    expect(scattered?.getCell(13001 + 1, 211 + 1).value).toEqual({
      formula: "NA()",
    });
  });

  test("refs.xlsx holds names of several rectangles, of none, of a non-ASCII letter and scoped to the sheet Økonomi", async () => {
    const book = await read("refs.xlsx");
    expect(book.worksheets.map((sheet) => sheet.name)).toEqual([
      "S",
      "Økonomi",
      "a=b",
    ]);
    expect(book.getWorksheet("S")?.getCell("C2").value).toBe(203);
    expect(names("refs.xlsx")).toEqual([
      { name: "Few", sheet: undefined, text: "S!$A$1:$A$2,S!$C$1:$C$2" },
      { name: "Pairs", sheet: undefined, text: PAIRS },
      { name: "Singles", sheet: undefined, text: SINGLES },
      { name: "Fixed", sheet: undefined, text: "5" },
      { name: "Beløb", sheet: undefined, text: "'Økonomi'!$A$1" },
      { name: "Elsewhere", sheet: "1", text: "S!$A$1" },
      { name: "FY2024", sheet: "1", text: "'Økonomi'!$B$1" },
    ]);
    expect(PAIRS.split(",")).toHaveLength(40);
    expect(PAIRS.split(",")[1]).toBe("S!$A$4:$A$5");
    expect(SINGLES.split(",")).toHaveLength(150);
    expect(SINGLES.split(",").slice(0, 4)).toEqual([
      "S!$C$2",
      "S!$E$4",
      "S!$G$6",
      "S!$A$8",
    ]);
  });

  test("damaged.xlsx is tiny.xlsx with its sheet cut to half", () => {
    const tiny = readZip(fs.readFileSync(path.join(out, "tiny.xlsx")));
    const damaged = readZip(fs.readFileSync(path.join(out, "damaged.xlsx")));
    expect(damaged.map((entry) => entry.name)).toEqual(
      tiny.map((entry) => entry.name),
    );
    for (const [index, entry] of damaged.entries()) {
      const whole = tiny[index]?.data ?? new Uint8Array();
      const expected =
        entry.name === "xl/worksheets/sheet1.xml"
          ? whole.subarray(0, Math.floor(whole.length / 2))
          : whole;
      expect(Buffer.from(entry.data).equals(Buffer.from(expected))).toBe(true);
    }
  });

  test("busy.xlsx holds 160,000 formulas over a protected range", async () => {
    const book = await read("busy.xlsx");
    expect(book.getWorksheet("Controls")?.getCell("D15").value).toEqual({
      formula: "ROW()*Rate+COLUMN()",
    });
    expect(book.getWorksheet("Data2")?.getCell(400, 201).value).toEqual({
      formula:
        "SUMPRODUCT(($A$1:$A$400>GR400)*1)*Rate+RAND()+OFFSET(GR400,0,0)",
    });
    expect(book.getWorksheet("Data1")?.getCell(7, 1).value).toBe(7);
    expect(/<sheetProtection sheet="1"/.test(sheetXml("busy.xlsx", 1))).toBe(
      true,
    );
    expect(names("busy.xlsx")).toEqual([
      { name: "Rate", sheet: undefined, text: "Controls!$B$1" },
    ]);
  });
});

test("column letters run as openpyxl's get_column_letter gives them", () => {
  expect([1, 26, 27, 52, 200, 702, 703, 16384].map(columnLetter)).toEqual([
    "A",
    "Z",
    "AA",
    "AZ",
    "GR",
    "ZZ",
    "AAA",
    "XFD",
  ]);
});

test("the crash check takes each crash the log printed, and no answer from a read that did not finish", () => {
  expect(
    parseCrashes(
      0,
      "crash 12 combase.dll\nnote 14 other\ncrash 13 Some Module.dll\nread\n",
    ),
  ).toEqual(
    new Map([
      [12, "combase.dll"],
      [13, "Some Module.dll"],
    ]),
  );
  expect(parseCrashes(0, "crash 12 combase.dll\n")).toBeNull();
  expect(parseCrashes(1, "crash 12 combase.dll\nread\n")).toBeNull();
  expect(parseCrashes(0, "")).toBeNull();
});

test("the leftover check takes the Excels that COM started from the process list, and no answer from a read that failed", () => {
  const row = (
    ProcessId: number,
    Name: string,
    CommandLine: string | null,
  ) => ({
    ProcessId,
    Name,
    CommandLine,
  });
  const excel = '"C:\\Program Files\\Microsoft Office\\EXCEL.EXE"';
  const listed = JSON.stringify([
    row(11, "EXCEL.EXE", `${excel} /automation -Embedding`),
    row(12, "excel.exe", `${excel} /Automation  -embedding`),
    row(21, "EXCEL.EXE", excel),
    row(22, "EXCEL.EXE", `${excel} "C:\\Users\\u\\automation -Embedding.xlsx"`),
    row(23, "EXCEL.EXE", `${excel} /restore`),
    row(24, "EXCEL.EXE", null),
    row(25, "WINWORD.EXE", '"WINWORD.EXE" /automation -Embedding'),
  ]);
  expect(parseExcels(0, `${listed}\r\n`)).toEqual([11, 12]);
  expect(parseExcels(0, "[]\r\n")).toEqual([]);
  expect(parseExcels(1, listed)).toBeNull();
  expect(parseExcels(0, "")).toBeNull();
  expect(parseExcels(0, listed.slice(0, -1))).toBeNull();
});

test("the leftover check fails on an Excel that a job of this run recorded, and on no other", () => {
  const jobs = new Map([
    [11, "tiny"],
    [13, "scan"],
  ]);
  expect(leftExcels([11, 12], jobs)).toEqual({ "11": "tiny" });
  expect(leftExcels([12], jobs)).toBeNull();
  expect(leftExcels([12], new Map())).toBeNull();
  expect(leftExcels(null, jobs)).toBe("Windows gave no process list");
});

test("after a stop, a job whose PowerShell ran and gave no Excel ID in a minute may still have an Excel, and one without PowerShell has none", async () => {
  for (const started of [true, false]) {
    const fake = fakeWindows();
    try {
      const folder = path.join(fake.temp, "xlcom-0a1b2c3d");
      fs.mkdirSync(folder);
      if (started) fs.writeFileSync(path.join(folder, "ps.pid"), "999");
      const [early, ended] = await Effect.gen(function* () {
        const ending = yield* Effect.forkChild(endJob(folder, "C:\\job"));
        yield* TestClock.adjust("59 seconds");
        const done = ending.pollUnsafe() !== undefined;
        yield* TestClock.adjust("2 seconds");
        return [done, yield* Fiber.join(ending)] as const;
      }).pipe(
        Effect.provide(
          Layer.mergeAll(fake.layer, BunFileSystem.layer, TestClock.layer()),
        ),
        Effect.runPromise,
      );
      expect(early).toBe(false);
      expect(ended).toBe(!started);
      expect(fs.existsSync(folder)).toBe(started);
    } finally {
      fake.cleanup();
    }
  }
});

test("the case of a job that died looks for its Excel only when excel.mjs didn't see it end, and then by the start time too", async () => {
  const written = 1_700_000_000;
  const run = async (outcome: string, stop: string) => {
    const fake = fakeWindows({ stop });
    try {
      const pidFile = path.join(fake.temp, "driver-died.pid");
      fs.writeFileSync(pidFile, "4242");
      fs.utimesSync(pidFile, written, written);
      const stopped = [
        { program: "powershell", pid: 4242, outcome: "stopped" },
        { program: "EXCEL", pid: 4242, outcome },
      ];
      const left = await Effect.runPromise(
        stopUnreported({ runner: { stopped } }, 4242, pidFile).pipe(
          Effect.provide(Layer.merge(fake.layer, BunFileSystem.layer)),
        ),
      );
      return { left, asked: fake.calls.map((call) => call.cmd.join(" ")) };
    } finally {
      fake.cleanup();
    }
  };
  for (const outcome of ["stopped", "gone", "gone; the ID now belongs to x"]) {
    expect(await run(outcome, "stopped")).toEqual({ left: false, asked: [] });
  }
  const still = await run("still running", "stopped");
  expect(still.left).toBe(true);
  expect(still.asked).toHaveLength(1);
  expect(still.asked[0]).toContain(`FromUnixTimeSeconds(${String(written)})`);
  expect((await run("still running", "gone")).left).toBe(false);
});

test("the crash check takes each job result's Excel, also one only the runner recorded, and nothing else", () => {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), "crash-check-"));
  try {
    const write = (name: string, text: string) => {
      fs.writeFileSync(path.join(folder, name), text);
    };
    write(
      "kept.json",
      `\uFEFF${JSON.stringify({ ok: true, excel: { pid: 4242 } })}`,
    );
    write(
      "failed.json",
      JSON.stringify({ ok: false, excel: { pid: 4343 }, error: "x" }),
    );
    write("no-excel.json", JSON.stringify({ ok: false, excel: null }));
    write("list.json", "[1, 2]");
    write("torn.json", '{"excel": {"pid": 45');
    write("text.json", JSON.stringify({ excel: { pid: "4646" } }));
    write(
      "stopped.json",
      JSON.stringify({
        runner: {
          stopped: [
            { program: "EXCEL", pid: 4545 },
            { program: "powershell", pid: 4646 },
          ],
        },
      }),
    );
    const found = jobExcels(folder);
    expect(found).toEqual(
      new Map([
        [4242, "kept"],
        [4343, "failed"],
        [4545, "stopped"],
      ]),
    );
    expect(crashedJobs(new Map([[4545, "combase.dll"]]), found)).toEqual({
      stopped: "combase.dll",
    });
    expect(crashedJobs(new Map([[4646, "combase.dll"]]), found)).toBeNull();
    expect(crashedJobs(null, found)).toBe("the log gave no answer");
    expect(crashedJobs(new Map(), new Map())).toBe("no job recorded its Excel");
  } finally {
    fs.rmSync(folder, { recursive: true, force: true });
  }
});

test("wrong arguments print the usage and start no suite", async () => {
  for (const argv of [
    [],
    ["--no-excel"],
    ["a", "--excel"],
    ["a", "--no-excel", "b"],
  ]) {
    const stdio = recordingStdio();
    const status = await Effect.runPromise(
      main(argv, "", "").pipe(
        Effect.provide(
          Layer.mergeAll(stdio.layer, Processes.layer, BunFileSystem.layer),
        ),
      ),
    );
    expect(status).toBe(1);
    expect(stdio.text("err")).toBe(`${USAGE}\n`);
    expect(stdio.text("out")).toBe("");
  }
});

// The suite's own check runs the bundle this way, with no PATH, from a folder where `--no-excel` must not appear.
test("the bundled test_fixtures.mjs prints its usage for a missing evidence folder", () => {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), "fixtures-usage-"));
  try {
    const done = Bun.spawnSync(
      [process.execPath, "--no-env-file", BUNDLE, "--no-excel"],
      {
        cwd: folder,
        env: { PATH: "" },
        stdout: "pipe",
        stderr: "pipe",
      },
    );
    expect(done.exitCode).toBe(1);
    expect(done.stderr.toString()).toStartWith(USAGE.trim());
    expect(fs.readdirSync(folder)).toEqual([]);
  } finally {
    fs.rmSync(folder, { recursive: true, force: true });
  }
});
