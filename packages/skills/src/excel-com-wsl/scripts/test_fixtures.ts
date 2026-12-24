// Proves excel.mjs in desktop Excel with workbooks that have each tripped its COM layer. See USAGE.
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { Workbook } from "exceljs";
import type {
  CellErrorValue,
  CellFormulaValue,
  CellValue,
  Worksheet,
} from "exceljs";
import { AtomicFs, HostInfo, ProcessLock } from "@dotfiles/platform";
import {
  Clock,
  Duration,
  Effect,
  Layer,
  Option,
  Predicate,
  Schedule,
  Schema,
} from "effect";
// From the files, because @dotfiles/core as a whole adds 600 kB to the bundle.
import { releaseClaim, takeClaim } from "../../../../core/src/claims.ts";
import { interruptOnStopSignals } from "../../../../core/src/pull/lock-signals.ts";
import { bunScript, runScript, splitLines, Stdio } from "../../lib/cli.ts";
import { decodeJson } from "../../lib/json.ts";
import { Processes } from "../../lib/processes.ts";
import { dumps, fromPlain, str, strip, toPlain } from "../../lib/py.ts";
import {
  leftLogs,
  officeLogs,
  recorded,
  settle,
  splitSet,
  stop,
} from "../excel-cli.ts";
import { readZip, writeZip } from "../zip.ts";

export const USAGE = `Prove excel.mjs in desktop Excel with workbooks that have each tripped its COM layer.

    bun --no-env-file --config=/dev/null test_fixtures.mjs EVIDENCE_DIR [--no-excel]

Prints PASS or FAIL per check and exits 1 on any FAIL. EVIDENCE_DIR must not exist yet, and keeps each job's JSON,
what it printed (NAME.out) and its stderr (NAME.stderr). A run holds the windows-desktop claim until it ends, and
exits 3 before it starts any Excel when another task holds that claim. --no-excel takes no claim and runs only the
cases that start no Excel: the stand-in workbooks, the cut of --set REF=VALUE, a job that excel.mjs turns away for its
arguments, the stop of a sleeping process and the crash check's read of Windows' log.`;

const PROG = "test_fixtures.mjs";
const POWERSHELL = [
  "powershell.exe",
  "-NoProfile",
  "-NonInteractive",
  "-Command",
];
const PS_FILE = [
  "powershell.exe",
  "-NoProfile",
  "-NonInteractive",
  "-ExecutionPolicy",
  "Bypass",
];
// The cells of the Many sheet: 150 separate error cells, whose list is longer than the 256 characters of an address
// that Range.Address gives.
export const MANY: ReadonlyArray<readonly [number, number]> = Array.from(
  { length: 150 },
  (_, index) => [2 * (index + 1), 1 + ((index + 1) % 7) * 2] as const,
);
// What marks a formula as a dynamic array formula, as Excel itself writes it.
const METADATA =
  '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n' +
  '<metadata xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" ' +
  'xmlns:xda="http://schemas.microsoft.com/office/spreadsheetml/2017/dynamicarray">' +
  '<metadataTypes count="1"><metadataType name="XLDAPR" minSupportedVersion="120000" copy="1" pasteAll="1" pasteValues="1" ' +
  'merge="1" splitFirst="1" rowColShift="1" clearFormats="1" clearComments="1" assign="1" coerce="1" cellMeta="1"/></metadataTypes>' +
  '<futureMetadata name="XLDAPR" count="1"><bk><extLst><ext uri="{bdbb8cdc-fa1e-496e-a857-3c3f30c029c3}">' +
  '<xda:dynamicArrayProperties fDynamic="1" fCollapsed="0"/></ext></extLst></bk></futureMetadata>' +
  '<cellMetadata count="1"><bk><rc t="1" v="0"/></bk></cellMetadata></metadata>';
// What a read or a set says of a reference that opens with a quote and is no sheet name in quotes and a range.
const UNDOUBLED = "double each apostrophe inside the quotes, as in 'It''s'!B2";
// What a read says of a reference or name of two rectangles, and of a name for which Excel has no range.
const TWO_RECTANGLES =
  "range has 2 rectangles; read each rectangle by its own REF";
const noRange = (name: string, length: number) =>
  `Excel gave no range for the name ${name}, whose text has ${String(length)} characters: it has none for a name that refers to no cells, ` +
  "to cells on several sheets, or to more rectangles than it gives as one range, so give each rectangle as a REF of its own";
// The names of refs.xlsx that list more rectangles than Excel gives as one range: 40 of two cells, and 150 cells.
export const PAIRS = Array.from({ length: 40 }, (_, index) => 1 + 3 * index)
  .map((row) => `S!$A$${String(row)}:$A$${String(row + 1)}`)
  .join(",");
export const SINGLES = Array.from({ length: 150 }, (_, index) => index + 1)
  .map((number) => `S!$${"ACEG".charAt(number % 4)}$${String(2 * number)}`)
  .join(",");

// A stop of the whole suite with a message on stderr and exit status 1, as sys.exit(message) was in Python.
export class SuiteExit extends Schema.TaggedError<
  SuiteExit,
  { readonly brand: unique symbol }
>()("SuiteExit", { message: Schema.String }) {}

// ---------------------------------------------------------------------------------------------------------------
// Plain values as the Python suite compared them.

type Plain = unknown;

// value.get(key) on a dict, or none.
const g = (value: Plain, key: string): Plain =>
  Predicate.isObject(value) && !(value instanceof Map) ? value[key] : undefined;

// value[key], which stops the suite as Python's KeyError did where the key is missing.
const k = (value: Plain, key: string): Plain => {
  if (Predicate.isObject(value) && key in value) {
    return value[key];
  }
  throw new Error(`KeyError: '${key}' in ${show(value)}`);
};

// value.get(key, default).
const gd = (value: Plain, key: string, otherwise: Plain): Plain =>
  Predicate.isObject(value) && key in value ? value[key] : otherwise;

const truthy = (value: Plain): boolean => {
  if (
    value === undefined ||
    value === null ||
    value === false ||
    value === 0 ||
    value === ""
  ) {
    return false;
  }
  if (Array.isArray(value)) {
    return value.length > 0;
  }
  if (value instanceof Map) {
    return value.size > 0;
  }
  return Predicate.isObject(value) ? Object.keys(value).length > 0 : true;
};

const or = (value: Plain, otherwise: Plain): Plain =>
  truthy(value) ? value : otherwise;

const isNone = (value: Plain) => value === undefined || value === null;

// Python's ==: dicts by their keys and values in any order, lists in order, None for a missing value.
export const same = (a: Plain, b: Plain): boolean => {
  if (isNone(a) || isNone(b)) {
    return isNone(a) && isNone(b);
  }
  if (typeof a === "boolean" || typeof b === "boolean") {
    return (
      Number(a) === Number(b) && typeof a !== "string" && typeof b !== "string"
    );
  }
  if (Array.isArray(a) || Array.isArray(b)) {
    return (
      Array.isArray(a) &&
      Array.isArray(b) &&
      a.length === b.length &&
      a.every((item, index) => same(item, b[index]))
    );
  }
  if (a instanceof Map || b instanceof Map) {
    return (
      a instanceof Map &&
      b instanceof Map &&
      a.size === b.size &&
      [...a].every(([key, item]) => b.has(key) && same(item, b.get(key)))
    );
  }
  if (Predicate.isObject(a) || Predicate.isObject(b)) {
    if (!Predicate.isObject(a) || !Predicate.isObject(b)) {
      return false;
    }
    const keys = Object.keys(a);
    return (
      keys.length === Object.keys(b).length &&
      keys.every((key) => key in b && same(a[key], b[key]))
    );
  }
  return a === b;
};

// `key in container`: a key of a dict, an item of a list, or a part of a string.
const has = (container: Plain, key: Plain): boolean => {
  if (typeof container === "string") {
    return typeof key === "string" && container.includes(key);
  }
  if (Array.isArray(container)) {
    return container.some((item) => same(item, key));
  }
  if (container instanceof Map) {
    return container.has(key);
  }
  return (
    Predicate.isObject(container) && typeof key === "string" && key in container
  );
};

const text = (value: Plain) => (typeof value === "string" ? value : "");
const list = (value: Plain): Array<Plain> =>
  Array.isArray(value) ? value : [];

// {key: value.get(key) for key in keys}.
const pick = (value: Plain, keys: ReadonlyArray<string>) =>
  Object.fromEntries(keys.map((key) => [key, g(value, key) ?? null]));

// str(value), as a FAIL line gives its detail.
const show = (value: Plain) => str(fromPlain(value));

// json.dumps(value, indent=1), as the evidence files hold it.
const jsonText = (value: Plain) => dumps(fromPlain(value), 1);

// The JSON a file holds, with any byte-order mark dropped.
const readJson = (file: string): Plain =>
  decodeJson(new TextDecoder().decode(fs.readFileSync(file)));

const writeText = (file: string, content: string) => {
  fs.writeFileSync(file, content, "utf8");
};

const isFile = (file: string) => {
  try {
    return fs.statSync(file).isFile();
  } catch {
    return false;
  }
};

// The Python suite's near(): a number close to the expected one, in rel_tol of 1e-9.
export const near = (entry: Plain, expected: number) => {
  const value = g(or(entry, {}), "value");
  const number = typeof value === "boolean" ? Number(value) : value;
  return (
    typeof number === "number" &&
    Math.abs(number - expected) <=
      1e-9 * Math.max(Math.abs(number), Math.abs(expected))
  );
};

// openpyxl's get_column_letter.
export const columnLetter = (column: number) => {
  let letters = "";
  for (let left = column; left > 0; left = Math.floor((left - 1) / 26)) {
    letters = String.fromCharCode(65 + ((left - 1) % 26)) + letters;
  }
  return letters;
};

// The PASS and FAIL lines, and the count of FAIL.
const makeChecks = (stdio: Stdio["Service"]) => {
  let failures = 0;
  return {
    check: (name: string, passed: boolean, detail: Plain = "") => {
      failures += passed ? 0 : 1;
      return stdio.out(
        `${passed ? "PASS" : "FAIL"}  ${name}${passed ? "" : `  ${show(detail)}`}\n`,
      );
    },
    note: (line: string) => stdio.out(`${line}\n`),
    failures: () => failures,
  };
};
type Checks = ReturnType<typeof makeChecks>;

// ---------------------------------------------------------------------------------------------------------------
// The workbooks.

// A cell value as openpyxl took one: text that opens with = is a formula, and the name of an error is that error.
const ERRORS: ReadonlyArray<CellErrorValue["error"]> = [
  "#NULL!",
  "#DIV/0!",
  "#VALUE!",
  "#REF!",
  "#NAME?",
  "#NUM!",
  "#N/A",
];
const cellValue = (value: string | number | boolean): CellValue => {
  if (typeof value !== "string") {
    return value;
  }
  if (value.startsWith("=") && value.length > 1) {
    return { formula: value.slice(1) };
  }
  const error = ERRORS.find((name) => name === value);
  return error === undefined ? value : { error };
};

const put = (
  sheet: Worksheet,
  address: string,
  value: string | number | boolean,
) => {
  sheet.getCell(address).value = cellValue(value);
};

// An array formula as openpyxl's ArrayFormula wrote one: the formula on the first cell of its range only.
const arrayFormula = (sheet: Worksheet, ref: string, formula: string) => {
  const first = ref.split(":")[0] ?? ref;
  const value: CellFormulaValue & { shareType: "array"; ref: string } = {
    formula: formula.replace(/^=/, ""),
    shareType: "array",
    ref,
  };
  sheet.getCell(first).value = value;
};

const protect = (sheet: Worksheet) =>
  Effect.promise(() => sheet.protect("synthetic", {}));

interface Name {
  readonly name: string;
  readonly text: string;
  readonly sheet?: number; // the index of the sheet the name is scoped to
}

interface Calculation {
  readonly forceFullCalc?: boolean;
  readonly refMode?: "R1C1";
}

const escapeXml = (value: string) =>
  value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");

// Saves a workbook with the defined names and calculation settings that openpyxl wrote, which exceljs cannot: a name
// scoped to a sheet, a name that refers to no cells, and a name of many rectangles as its text lists them.
const save = (
  book: Workbook,
  file: string,
  names: ReadonlyArray<Name> = [],
  calculation: Calculation = {},
) =>
  Effect.gen(function* () {
    const written = yield* Effect.promise(() => book.xlsx.writeBuffer());
    const parts = readZip(new Uint8Array(written));
    const workbook = parts.find((part) => part.name === "xl/workbook.xml");
    if (workbook === undefined) {
      return yield* new SuiteExit({
        message: `${PROG}: exceljs wrote no xl/workbook.xml`,
      });
    }
    let xml = new TextDecoder().decode(workbook.data);
    const calcPr =
      '<calcPr calcId="124519" fullCalcOnLoad="1"' +
      (calculation.refMode === undefined
        ? ""
        : ` refMode="${calculation.refMode}"`) +
      (calculation.forceFullCalc === true ? ' forceFullCalc="1"' : "") +
      "/>";
    const defined =
      names.length === 0
        ? ""
        : `<definedNames>${names
            .map(
              (name) =>
                `<definedName name="${escapeXml(name.name)}"${name.sheet === undefined ? "" : ` localSheetId="${String(name.sheet)}"`}>${escapeXml(name.text)}</definedName>`,
            )
            .join("")}</definedNames>`;
    if (!/<calcPr\b[^>]*\/>/.test(xml) || xml.includes("<definedNames")) {
      return yield* new SuiteExit({
        message: `${PROG}: xl/workbook.xml of ${path.basename(file)} is not as expected`,
      });
    }
    xml = xml.replace(/<calcPr\b[^>]*\/>/, `${defined}${calcPr}`);
    fs.writeFileSync(
      file,
      writeZip(
        parts.map((part) =>
          part === workbook
            ? { name: part.name, data: new TextEncoder().encode(xml) }
            : part,
        ),
      ),
    );
  });

// Turn the array formulas of a workbook into dynamic array formulas, which spill.
//
// A workbook writer writes an array formula the way Excel stored one before dynamic arrays, and Excel opens that as
// one formula across its whole range, where every cell is a formula cell. A formula cell that points at this
// metadata is a dynamic array formula: its first cell holds the formula and the others are spilled.
export const makeDynamic = (file: string) =>
  Effect.gen(function* () {
    const parts = readZip(fs.readFileSync(file)).map((part) => ({
      name: part.name,
      text: Buffer.from(part.data).toString("latin1"),
    }));
    let marked = 0;
    for (const part of parts) {
      if (part.name.startsWith("xl/worksheets/sheet")) {
        part.text = part.text.replace(
          /<c r="([A-Z]+[0-9]+)"([^>]*)><f t="array"/g,
          (_, cell: string, rest: string) => {
            marked += 1;
            return `<c r="${cell}"${rest} cm="1"><f t="array"`;
          },
        );
      }
    }
    if (marked === 0) {
      return yield* new SuiteExit({
        message: `${PROG}: ${path.basename(file)} holds no array formula to mark as dynamic`,
      });
    }
    parts.push({
      name: "xl/metadata.xml",
      text: Buffer.from(METADATA, "utf8").toString("latin1"),
    });
    for (const [name, end, entry] of [
      [
        "[Content_Types].xml",
        "</Types>",
        '<Override PartName="/xl/metadata.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheetMetadata+xml"/>',
      ],
      [
        "xl/_rels/workbook.xml.rels",
        "</Relationships>",
        '<Relationship Id="rIdMetadata" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/sheetMetadata" Target="metadata.xml"/>',
      ],
    ] as const) {
      const part = parts.find((candidate) => candidate.name === name);
      if (part === undefined || part.text.split(end).length - 1 !== 1) {
        return yield* new SuiteExit({
          message: `${PROG}: ${name} of ${path.basename(file)} is not as expected`,
        });
      }
      part.text = part.text.replace(end, entry + end);
    }
    fs.writeFileSync(
      file,
      writeZip(
        parts.map((part) => ({
          name: part.name,
          data: Buffer.from(part.text, "latin1"),
        })),
      ),
    );
  });

export const build = (out: string) =>
  Effect.gen(function* () {
    let book = new Workbook();
    let sheet = book.addWorksheet("Model");
    put(sheet, "A1", "Growth");
    put(sheet, "B1", 0.05);
    put(sheet, "A2", "Revenue, year 1");
    put(sheet, "B2", 100);
    put(sheet, "A3", "Revenue, year 2");
    put(sheet, "B3", "=B2*(1+Growth)");
    put(sheet, "A4", "Revenue, year 3");
    put(sheet, "B4", "=B3*(1+Growth)");
    const tinyNames = [
      { name: "Growth", text: "Model!$B$1" },
      { name: "Result", text: "Model!$B$4" },
    ];
    yield* save(book, path.join(out, "tiny.xlsx"), tinyNames);
    yield* save(book, path.join(out, "forcefull.xlsx"), tinyNames, {
      forceFullCalc: true,
    });

    book = new Workbook();
    sheet = book.addWorksheet("S");
    put(sheet, "A1", "=1/0");
    put(sheet, "A2", "=NA()");
    put(sheet, "A3", 5);
    yield* save(book, path.join(out, "errors.xlsx"));

    // Excel's SpecialCells cannot look at a protected sheet, so the scan asks in formulas, and lists the formula cells
    // holding errors there too, one of them with a hidden formula. A typed-in error value is no formula cell, and a
    // sheet whose only error value is typed in stays clean, protected or not.
    book = new Workbook();
    put(book.addWorksheet("Open"), "A1", "=NA()");
    sheet = book.addWorksheet("Typed");
    const typed: ReadonlyArray<string | boolean> = [
      "#N/A",
      "=1+1",
      "text",
      true,
      false,
      '=""',
      "TRUE",
      "=1=2",
      "x".repeat(300),
    ];
    typed.forEach((value, index) => {
      put(sheet, `A${String(index + 1)}`, value); // A9 is longer than the 255 characters a COUNTIF criterion may have.
    });
    for (const [title, formula] of [
      ["Locked", "=1/0"],
      ["LockedClean", "=1+1"],
    ] as const) {
      sheet = book.addWorksheet(title);
      put(sheet, "A1", formula);
      put(sheet, "B2", "=2+2");
      yield* protect(sheet);
    }
    sheet = book.getWorksheet("Locked") ?? sheet;
    put(sheet, "A3", "#N/A");
    put(sheet, "C5", "=NA()");
    sheet.getCell("C5").protection = { locked: true, hidden: true };
    sheet = book.addWorksheet("LockedTyped");
    put(sheet, "A1", "#N/A");
    put(sheet, "A2", 5);
    yield* protect(sheet);
    yield* save(book, path.join(out, "protected.xlsx"));

    // What SpecialCells left out or got wrong on a sheet it can look at: an error spilled below a clean first cell,
    // beside a formula error (Spill), alone (SpillOnly) and beside a typed-in error in a merged cell, which it counted
    // four times (Merged); a list of cells longer than an address may be (Many); and a sheet name with an apostrophe.
    // Far is protected, and its used range is the whole sheet.
    book = new Workbook();
    sheet = book.addWorksheet("Spill");
    arrayFormula(sheet, "A1:A3", "=IF(_xlfn.SEQUENCE(3)=2,NA(),1)");
    put(sheet, "C1", "=1/0");
    put(sheet, "A8", "#N/A");
    arrayFormula(
      book.addWorksheet("SpillOnly"),
      "B2:B5",
      "=IF(_xlfn.SEQUENCE(4)>2,NA(),1)",
    );
    sheet = book.addWorksheet("Merged");
    put(sheet, "A1", "#N/A");
    arrayFormula(sheet, "D2:D3", "=IF(_xlfn.SEQUENCE(2)=2,NA(),1)");
    sheet.mergeCells("A1:B2");
    sheet = book.addWorksheet("Joined");
    put(sheet, "A1", "=1/0");
    sheet.mergeCells("A1:B2");
    sheet = book.addWorksheet("Many");
    for (const [row, column] of MANY) {
      sheet.getCell(row, column).value = cellValue("=NA()");
    }
    sheet = book.addWorksheet("It's");
    put(sheet, "A1", 2);
    put(sheet, "B2", "=1/0");
    put(sheet, "C3", "=A1*3");
    sheet = book.addWorksheet("Far");
    put(sheet, "A1", "=NA()");
    put(sheet, "ZZ900000", "=1/0");
    put(sheet, "XFD1048576", 5);
    yield* protect(sheet);
    yield* save(book, path.join(out, "scan.xlsx"), [
      { name: "Tripled", text: "'It''s'!$C$3" },
    ]);
    yield* makeDynamic(path.join(out, "scan.xlsx"));

    // A workbook in R1C1 reference style puts the Excel that opens it first in that style, in which the A1 address
    // C10:C12 means columns 10 to 12.
    book = new Workbook();
    sheet = book.addWorksheet("Clean");
    put(sheet, "A1", 5);
    put(sheet, "B2", "=A1*2");
    sheet = book.addWorksheet("Column");
    put(sheet, "C10", "=NA()");
    put(sheet, "C11", "=1/0");
    put(sheet, "C12", "=NA()");
    yield* save(book, path.join(out, "r1c1.xlsx"), [], { refMode: "R1C1" });

    // Error cells so far apart that finding them takes more questions than the scan asks about one sheet.
    book = new Workbook();
    sheet = book.addWorksheet("Scattered");
    for (let number = 1; number <= 120; number += 1) {
      sheet.getCell(
        ((13001 * number) % 1048576) + 1,
        ((211 * number) % 16384) + 1,
      ).value = cellValue("=NA()");
    }
    put(book.addWorksheet("Small"), "A1", "=NA()");
    yield* save(book, path.join(out, "scattered.xlsx"));

    // References that the job took wrongly: of several rectangles, typed or through a name, whose Value2 is the first
    // rectangle only; a sheet named with a letter outside A to Z, which unquoted went to the name lookup; and a sheet
    // whose name holds "=", where --set cut the reference. Pairs and Singles list more rectangles than Excel gives as
    // one range, most of them over cells that are empty. Two names are scoped to the sheet with the letter outside A
    // to Z: Elsewhere, whose cell lies on another sheet, and FY2024, spelt as a cell's address, which Excel's own
    // screens refuse and a file from another tool can hold.
    book = new Workbook();
    sheet = book.addWorksheet("S");
    for (const row of [1, 2]) {
      for (const column of [1, 2, 3]) {
        sheet.getCell(row, column).value = row * 100 + column;
      }
    }
    sheet = book.addWorksheet("Økonomi");
    put(sheet, "A1", 7);
    put(sheet, "B1", "=A1*2");
    sheet = book.addWorksheet("a=b");
    put(sheet, "A1", 1);
    put(sheet, "B1", "=A1*2");
    yield* save(book, path.join(out, "refs.xlsx"), [
      { name: "Few", text: "S!$A$1:$A$2,S!$C$1:$C$2" },
      { name: "Pairs", text: PAIRS },
      { name: "Singles", text: SINGLES },
      { name: "Fixed", text: "5" },
      { name: "Beløb", text: "'Økonomi'!$A$1" },
      { name: "Elsewhere", text: "S!$A$1", sheet: 1 },
      { name: "FY2024", text: "'Økonomi'!$B$1", sheet: 1 },
    ]);

    const tiny = readZip(fs.readFileSync(path.join(out, "tiny.xlsx")));
    fs.writeFileSync(
      path.join(out, "damaged.xlsx"),
      writeZip(
        tiny.map((part) =>
          part.name === "xl/worksheets/sheet1.xml"
            ? {
                name: part.name,
                data: part.data.subarray(0, Math.floor(part.data.length / 2)),
              }
            : part,
        ),
      ),
    );

    // Large enough that a rebuild takes seconds, which is when Excel turns calls away. The read range sits on a
    // protected sheet, as it did when a read after the reopen first failed.
    book = new Workbook();
    sheet = book.addWorksheet("Controls");
    put(sheet, "A1", "Rate");
    put(sheet, "B1", 0.05);
    for (let row = 10; row < 16; row += 1) {
      for (const column of "BCD") {
        put(sheet, `${column}${String(row)}`, "=ROW()*Rate+COLUMN()");
      }
    }
    yield* protect(sheet);
    for (const number of [1, 2]) {
      const data = book.addWorksheet(`Data${String(number)}`);
      for (let row = 1; row <= 400; row += 1) {
        data.getCell(row, 1).value = row;
        for (let column = 2; column <= 201; column += 1) {
          const left = `${columnLetter(column - 1)}${String(row)}`;
          data.getCell(row, column).value = cellValue(
            `=SUMPRODUCT(($A$1:$A$400>${left})*1)*Rate+RAND()+OFFSET(${left},0,0)`,
          );
        }
      }
    }
    yield* save(book, path.join(out, "busy.xlsx"), [
      { name: "Rate", text: "Controls!$B$1" },
    ]);
  });

// ---------------------------------------------------------------------------------------------------------------
// Programs.

interface Ran {
  readonly status: number;
  readonly stdout: string;
  readonly stderr: string;
}

// Text a program printed, with each \r\n or \r as \n, as Python's text mode reads it.
const decoded = (bytes: Uint8Array) =>
  new TextDecoder().decode(bytes).replace(/\r\n?/g, "\n");

// subprocess.run(command, capture_output=True, text=True, timeout=…), which stops the suite past its limit and, with
// check, on a status other than 0.
const run = (
  command: ReadonlyArray<string>,
  options: {
    readonly cwd?: string;
    readonly input?: string;
    readonly timeout?: number;
    readonly check?: boolean;
    readonly env?: Record<string, string>;
  } = {},
): Ran => {
  const done = Bun.spawnSync([...command], {
    ...(options.cwd === undefined ? {} : { cwd: options.cwd }),
    ...(options.env === undefined ? {} : { env: options.env }),
    stdin:
      options.input === undefined
        ? "inherit"
        : new TextEncoder().encode(options.input),
    stdout: "pipe",
    stderr: "pipe",
    ...(options.timeout === undefined
      ? {}
      : { timeout: options.timeout * 1000, killSignal: "SIGKILL" }),
  });
  if (done.exitedDueToTimeout === true) {
    throw new Error(
      `TimeoutExpired: ${command.join(" ")} ran past ${String(options.timeout)} s`,
    );
  }
  const ran = {
    status: done.exitCode ?? 1,
    stdout: decoded(done.stdout),
    stderr: decoded(done.stderr),
  };
  if (options.check === true && ran.status !== 0) {
    throw new Error(
      `CalledProcessError: ${command.join(" ")} exited ${String(ran.status)}: ${ran.stderr}`,
    );
  }
  return ran;
};

type Output = "ignore" | "pipe" | number;

// subprocess.Popen(command, stdout=…, stderr=…, cwd=…).
const start = (
  command: ReadonlyArray<string>,
  options: {
    readonly cwd?: string;
    readonly stdout?: Output;
    readonly stderr?: Output;
  } = {},
) =>
  Bun.spawn([...command], {
    ...(options.cwd === undefined ? {} : { cwd: options.cwd }),
    stdin: "inherit",
    stdout: options.stdout ?? "ignore",
    stderr: options.stderr ?? "ignore",
  });
type Child = ReturnType<typeof start>;

// Popen.wait(timeout=…), which stops the suite past its limit.
const wait = (child: { readonly exited: Promise<number> }, seconds: number) =>
  Effect.promise(() => child.exited).pipe(
    Effect.timeoutOption(Duration.seconds(seconds)),
    Effect.flatMap(
      Option.match({
        onSome: (status: number) => Effect.succeed(status),
        onNone: () =>
          Effect.die(
            new Error(
              `TimeoutExpired: a process ran past ${String(seconds)} s`,
            ),
          ),
      }),
    ),
  );

const kill = (child: Child) =>
  Effect.promise(() => {
    child.kill("SIGKILL");
    return child.exited;
  });

const sleep = (seconds: number) =>
  Effect.sleep(Duration.millis(seconds * 1000));
const now = Effect.map(Clock.currentTimeMillis, (millis) => millis / 1000);

const decodeProcesses = Schema.decodeOption(
  Schema.fromJsonString(
    Schema.Array(
      Schema.Struct({
        ProcessId: Schema.Int,
        Name: Schema.String,
        CommandLine: Schema.NullOr(Schema.String),
      }),
    ),
  ),
  { onExcessProperty: "error" },
);

// The IDs of the Excels that COM started, in the process list Windows printed, or none from a read that failed. An
// Excel that the user opened has no /automation -Embedding on its command line.
export const parseExcels = (
  status: number,
  said: string,
): ReadonlyArray<number> | null =>
  status === 0
    ? Option.match(decodeProcesses(said), {
        onNone: () => null,
        onSome: (rows) =>
          rows
            .filter(
              (row) =>
                row.Name.toUpperCase() === "EXCEL.EXE" &&
                /\/automation\s+-embedding\b/i.test(row.CommandLine ?? ""),
            )
            .map((row) => row.ProcessId),
      })
    : null;

const comExcels = () => {
  const done = run(
    [
      ...POWERSHELL,
      "ConvertTo-Json -Compress -InputObject @(Get-CimInstance Win32_Process -Filter 'Name = ''EXCEL.EXE''' -ErrorAction Stop | Select-Object ProcessId, Name, CommandLine)",
    ],
    { timeout: 60 },
  );
  return { excels: parseExcels(done.status, done.stdout), stderr: done.stderr };
};

// The jobs of this run whose Excel still runs, by its process ID, or why nobody can tell.
export const leftExcels = (
  running: ReadonlyArray<number> | null,
  jobs: ReadonlyMap<number, string>,
): Plain => {
  if (running === null) {
    return "Windows gave no process list";
  }
  const left = running.filter((pid) => jobs.has(pid));
  return left.length === 0
    ? null
    : Object.fromEntries(left.map((pid) => [String(pid), jobs.get(pid)]));
};

const windowsTemp = () => {
  const win = strip(
    run([...POWERSHELL, "[IO.Path]::GetTempPath()"], {
      check: true,
      timeout: 60,
    }).stdout,
  ).replace(/\\+$/, "");
  const wsl = strip(run(["wslpath", "-u", win], { check: true }).stdout);
  return { temp: wsl, tempWin: win };
};

const glob = (folder: string, prefix: string) => {
  try {
    return fs
      .readdirSync(folder)
      .filter((name) => name.startsWith(prefix))
      .sort();
  } catch {
    return [];
  }
};

// One run of the suite. The names of its job and helper folders hold its tag, so it knows them from another session's.
interface Suite {
  readonly tag: string;
  // Takes the windows-desktop claim again before each job, or stops the run when another task has it by now.
  readonly keepClaim: Effect.Effect<void, SuiteExit>;
  job: Child | undefined; // the excel.mjs started last
}

const jobFolders = (temp: string, suite: Suite) =>
  glob(temp, `xlcom-${suite.tag}-`);

const helperName = (suite: Suite) =>
  `xlbusy-${suite.tag}-${crypto.randomBytes(4).toString("hex")}`;

// Every file under a folder whose name ends with suffix, as Path.rglob("*" + suffix) gave them.
const rglob = (folder: string, suffix: string) => {
  try {
    return fs
      .readdirSync(folder, { recursive: true, withFileTypes: true })
      .filter((entry) => entry.name.endsWith(suffix))
      .map((entry) => entry.name);
  } catch {
    return [];
  }
};

// The Python suite's line.split(" ", 2).
const splitTwice = (line: string) => {
  const first = line.indexOf(" ");
  if (first === -1) {
    return [line];
  }
  const second = line.indexOf(" ", first + 1);
  return second === -1
    ? [line.slice(0, first), line.slice(first + 1)]
    : [
        line.slice(0, first),
        line.slice(first + 1, second),
        line.slice(second + 1),
      ];
};

// The crashes of the suite's Excel that Windows' log printed, by process ID, or none from a read that did not finish.
export const parseCrashes = (
  status: number,
  said: string,
): Map<number, string> | null => {
  const lines = splitLines(said);
  if (
    status !== 0 ||
    lines.length === 0 ||
    strip(lines.at(-1) ?? "") !== "read"
  ) {
    return null;
  }
  const found = new Map<number, string>();
  for (const parts of lines.slice(0, -1).map(splitTwice)) {
    if (parts.length === 3 && parts[0] === "crash") {
      const id = Number.parseInt(parts[1] ?? "", 10);
      if (!/^\s*[+-]?\d+\s*$/.test(parts[1] ?? "")) {
        throw new Error(
          `ValueError: invalid literal for int(): ${parts[1] ?? ""}`,
        );
      }
      found.set(id, parts[2] ?? "");
    }
  }
  return found;
};

const excelCrashes = (sinceMs: number, log = "Application") => {
  const script =
    `$since = [DateTimeOffset]::FromUnixTimeMilliseconds(${String(sinceMs)}).LocalDateTime; ` +
    `try { $found = @(Get-WinEvent -FilterHashtable @{ LogName = '${log}'; Id = 1000; ProviderName = 'Application Error'; StartTime = $since } -ErrorAction Stop) } ` +
    "catch { if ($_.FullyQualifiedErrorId -notmatch 'NoMatchingEventsFound') { throw }; $found = @() }; " +
    "$found | Where-Object { $_.Properties[0].Value -eq 'EXCEL.EXE' } | " +
    "ForEach-Object { 'crash {0} {1}' -f [int]$_.Properties[8].Value, $_.Properties[3].Value }; 'read'";
  const done = run(["winps"], { input: script, timeout: 120 });
  return {
    crashes: parseCrashes(done.status, done.stdout),
    stderr: done.stderr === "" ? "" : `${done.stderr.trimEnd()}\n`,
  };
};

// The Excel process IDs that the job results in a folder recorded, by the name of the result.
export const jobExcels = (evidence: string) => {
  const found = new Map<number, string>();
  for (const name of fs
    .readdirSync(evidence)
    .filter((file) => file.endsWith(".json"))) {
    let result: Plain;
    try {
      result = readJson(path.join(evidence, name));
    } catch {
      continue;
    }
    if (!Predicate.isObject(result)) {
      continue;
    }
    const pids = [g(or(g(result, "excel"), {}), "pid")];
    for (const entry of list(gd(or(g(result, "runner"), {}), "stopped", []))) {
      if (g(entry, "program") === "EXCEL") {
        pids.push(g(entry, "pid"));
      }
    }
    for (const pid of pids) {
      if (typeof pid === "number" && Number.isInteger(pid)) {
        found.set(pid, name.slice(0, -".json".length));
      }
    }
  }
  return found;
};

export const crashedJobs = (
  crashed: Map<number, string> | null,
  jobs: Map<number, string>,
): Plain => {
  if (crashed === null) {
    return "the log gave no answer";
  }
  if (jobs.size === 0) {
    return "no job recorded its Excel";
  }
  const both = [...crashed.keys()]
    .filter((pid) => jobs.has(pid))
    .sort((a, b) => a - b);
  return both.length === 0
    ? null
    : Object.fromEntries(
        both.map((pid) => [jobs.get(pid) ?? "", crashed.get(pid) ?? ""]),
      );
};

// The folder of the job this run just started on `book`, with the process IDs of its Excel and its PowerShell.
//
// The folder is this job's when it was not in `known`, this run's folders there just before the job started, and its
// workbook copy has the bytes of `book`. The job is under way once it has written both process IDs.
const jobFolder = (
  temp: string,
  suite: Suite,
  known: ReadonlyArray<string>,
  book: string,
) =>
  Effect.gen(function* () {
    const wanted = fs.readFileSync(book);
    const deadline = (yield* now) + 120;
    while ((yield* now) < deadline) {
      for (const name of jobFolders(temp, suite)) {
        const found = known.includes(name)
          ? undefined
          : readJob(path.join(temp, name), wanted);
        if (found !== undefined) {
          return found;
        }
      }
      yield* sleep(0.2);
    }
    return yield* new SuiteExit({
      message: `${PROG}: no job folder for ${path.basename(book)} appeared`,
    });
  });

const readJob = (folder: string, wanted: Uint8Array) => {
  try {
    if (
      !Buffer.from(fs.readFileSync(path.join(folder, "in.xlsx"))).equals(wanted)
    ) {
      return undefined;
    }
    const [excel] = ["excel.pid", "ps.pid"].map((file) => {
      const id = strip(
        new TextDecoder().decode(fs.readFileSync(path.join(folder, file))),
      );
      if (!/^[+-]?\d+$/.test(id)) {
        throw new Error("the job is still writing an ID");
      }
      return Number(id);
    });
    return { folder, excel: excel ?? 0 };
  } catch {
    return undefined; // The job is still copying the workbook or writing an ID.
  }
};

const processName = (pid: number) =>
  strip(
    run(
      [
        ...POWERSHELL,
        `(Get-Process -Id ${String(pid)} -ErrorAction SilentlyContinue).ProcessName`,
      ],
      { timeout: 60 },
    ).stdout,
  );

const hasEnded = (outcome: string) => /^(?:stopped|gone)/.test(outcome);

// Whether the Excel of an ended job still ran, which this stops by a copy of the job's excel.pid. Once excel.mjs said
// that this Excel ended, its ID can only name somebody else's, so nothing is looked up or stopped.
export const stopUnreported = Effect.fnUntraced(function* (
  result: Plain,
  excel: number,
  pidFile: string,
) {
  const reported = list(k(k(result, "runner"), "stopped")).some(
    (entry) =>
      g(entry, "program") === "EXCEL" &&
      g(entry, "pid") === excel &&
      hasEnded(text(g(entry, "outcome"))),
  );
  const stopped = reported ? undefined : yield* stop(pidFile, "EXCEL");
  return (
    stopped !== undefined &&
    !str(stopped.get("outcome") ?? null).startsWith("gone")
  );
});

// Start one excel.mjs job, with what it prints in NAME.out and its stderr in NAME.stderr, both in the evidence
// folder: a job that ends without a result says why on stderr only.
const startJob = (
  suite: Suite,
  here: string,
  evidence: string,
  name: string,
  book: string,
  ...args: ReadonlyArray<string>
) => {
  const said = fs.openSync(path.join(evidence, `${name}.out`), "w");
  const complained = fs.openSync(path.join(evidence, `${name}.stderr`), "w");
  try {
    const job = start(
      [
        ...bunScript(path.join(here, "excel.mjs")),
        path.join(evidence, book),
        "--json",
        path.join(evidence, `${name}.json`),
        "--test-tag",
        `${suite.tag}-`,
        ...args,
      ],
      { stdout: said, stderr: complained },
    );
    suite.job = job;
    return job;
  } finally {
    fs.closeSync(said);
    fs.closeSync(complained);
  }
};

const DESKTOP = "windows-desktop";
// Each job takes the claim again, so it only has to outlast one job. After a killed run it keeps others out this long.
const CLAIM_HOURS = 0.5;

// The windows-desktop claim, under a name no other run has, because a second take by the same name succeeds.
const desktopClaim = (who: string) =>
  Effect.gen(function* () {
    const host = yield* HostInfo;
    const claimsDir = path.join((yield* host.current).stateDir, "claims");
    // Another task's take or release locks the store for a moment.
    const patient = {
      while: Predicate.isTagged("LockHeldError"),
      schedule: Schedule.spaced("100 millis"),
      times: 100,
    };
    const store = Layer.mergeAll(AtomicFs.layer, ProcessLock.layer);
    return {
      take: takeClaim({
        claimsDir,
        name: DESKTOP,
        who,
        hours: CLAIM_HOURS,
        note: "the test suite of excel-com-wsl: hidden Excels over COM, usually for 3 to 12 minutes; the foreground and the clipboard stay free",
      }).pipe(Effect.retry(patient), Effect.provide(store)),
      release: releaseClaim(claimsDir, DESKTOP, who).pipe(
        Effect.retry(patient),
        Effect.provide(store),
      ),
    };
  });

// Ends one job that this run left unfinished, deletes its folder and says whether its Excel is gone for certain.
export const endJob = (folder: string, folderWin: string) =>
  Effect.gen(function* () {
    const wrote = (file: string) => fs.existsSync(path.join(folder, file));
    const excelPid = path.join(folder, "excel.pid");
    const deadline = (yield* now) + 60;
    // An Excel that is still starting has no process ID to stop it by yet.
    while (
      recorded(excelPid) === undefined &&
      !wrote("result.json") &&
      (yield* now) < deadline
    ) {
      yield* sleep(0.2);
    }
    const stopped = yield* stop(excelPid, "EXCEL");
    const ended =
      stopped === undefined
        ? wrote("result.json") || !wrote("ps.pid")
        : hasEnded(str(stopped.get("outcome") ?? null));
    yield* stop(path.join(folder, "ps.pid"), "powershell");
    if (ended) {
      if (stopped !== undefined) {
        yield* officeLogs(folder, folderWin);
      }
      removeQuietly(folder);
    }
    return ended;
  });

// Ends the jobs that a stop or an error left unfinished. Gives the jobs whose Excel may still run, those by the name of
// their folder, and an ended job whose recorded Excel still runs by its own name.
const endJobs = (
  suite: Suite,
  evidence: string,
  temp: string,
  tempWin: string,
) =>
  Effect.gen(function* () {
    // excel.mjs goes first, or it could still start an Excel.
    if (suite.job !== undefined) {
      yield* kill(suite.job);
    }
    const unsure: Array<string> = [];
    for (const name of jobFolders(temp, suite)) {
      const ended = yield* endJob(
        path.join(temp, name),
        `${tempWin}\\${name}`,
      ).pipe(Effect.catchCause(() => Effect.succeed(false)));
      if (!ended) {
        unsure.push(name);
      }
    }
    const jobs = jobExcels(evidence);
    const running =
      jobs.size === 0
        ? []
        : yield* Effect.sync(() => comExcels().excels).pipe(
            Effect.catchCause(() => Effect.succeed(null)),
          );
    if (running === null) {
      unsure.push("every job (Windows gave no process list)");
    }
    for (const pid of running ?? []) {
      const name = jobs.get(pid);
      if (name !== undefined) {
        unsure.push(`${name} (process ${String(pid)})`);
      }
    }
    return unsure;
  });

const readCell = (file: string, sheet: string, address: string) =>
  Effect.promise(async () => {
    const book = new Workbook();
    await book.xlsx.readFile(file);
    const value = book.getWorksheet(sheet)?.getCell(address).value;
    return Predicate.isObject(value) && "formula" in value
      ? value.result
      : value;
  });

// The reference style that a workbook's calculation settings name, as openpyxl read calculation.refMode.
const refMode = (file: string) => {
  const workbook = readZip(fs.readFileSync(file)).find(
    (part) => part.name === "xl/workbook.xml",
  );
  const calcPr =
    /<calcPr\b[^>]*>/.exec(
      workbook === undefined ? "" : new TextDecoder().decode(workbook.data),
    )?.[0] ?? "";
  return /\brefMode="([^"]*)"/.exec(calcPr)?.[1] ?? "A1";
};

// ---------------------------------------------------------------------------------------------------------------
// The cases.

// The cases that run a job through real Excel.
const excelCases = (
  checks: Checks,
  here: string,
  evidence: string,
  temp: string,
  tempWin: string,
  suite: Suite,
) =>
  Effect.gen(function* () {
    const { check, note } = checks;
    yield* build(evidence);
    const begin = (
      name: string,
      book: string,
      ...args: ReadonlyArray<string>
    ) =>
      Effect.map(suite.keepClaim, () =>
        startJob(suite, here, evidence, name, book, ...args),
      );
    const finish = (name: string, running: Child) =>
      Effect.map(
        wait(running, 500),
        (code) =>
          [readJson(path.join(evidence, `${name}.json`)), code] as const,
      );
    const job = (name: string, book: string, ...args: ReadonlyArray<string>) =>
      Effect.flatMap(begin(name, book, ...args), (running) =>
        finish(name, running),
      );
    const printed = (name: string) =>
      fs.readFileSync(path.join(evidence, `${name}.out`), "utf8");

    const saved = path.join(evidence, "tiny-saved.xlsx");
    let [result, code] = yield* job(
      "tiny",
      "tiny.xlsx",
      "--read",
      "Growth",
      "--read",
      "Result",
      "--read",
      "Model!B2:B4",
      "--set",
      "Growth=0.1",
      "--save",
      saved,
    );
    yield* check(
      "a file with no cached values rebuilds",
      code === 0 && near(k(k(result, "base"), "Result"), 110.25),
      g(result, "base"),
    );
    yield* check(
      "a named input drives the result",
      near(g(or(g(result, "after"), {}), "Result"), 121),
      g(result, "after"),
    );
    yield* check(
      "the change survives a save and reopen",
      near(k(k(k(result, "reopened"), "values"), "Result"), 121),
      g(result, "reopened"),
    );
    yield* check(
      "a formula stays a formula",
      g(k(k(result, "base"), "Result"), "formula") === "=B3*(1+Growth)",
      k(k(result, "base"), "Result"),
    );
    yield* check(
      "a multi-cell range reads as rows",
      same(g(k(k(result, "base"), "Model!B2:B4"), "values"), [
        [100],
        [105],
        [110.25],
      ]),
      k(k(result, "base"), "Model!B2:B4"),
    );
    yield* check(
      "a clean file loads normally",
      k(k(result, "open"), "load") === "normal",
      k(result, "open"),
    );
    const cached = yield* readCell(saved, "Model", "B4");
    yield* check(
      "--save keeps Excel's calculated copy",
      near({ value: cached }, 121),
      cached,
    );

    [result, code] = yield* job(
      "errors",
      "errors.xlsx",
      "--read",
      "S!A1",
      "--read",
      "S!A2",
      "--read",
      "S!A1:A3",
    );
    yield* check(
      "error values come back by name",
      same(g(k(k(result, "base"), "S!A1"), "value"), { error: "#DIV/0!" }) &&
        same(g(k(k(result, "base"), "S!A2"), "value"), { error: "#N/A" }),
      g(result, "base"),
    );
    yield* check(
      "the error scan lists the cells",
      same(g(result, "errors"), ["'S'!A1:A2"]),
      g(result, "errors"),
    );
    yield* check(
      "a scan that ran on every sheet leaves the job passing",
      code === 0 && same(g(result, "errors_unscanned"), []),
      pick(result, ["ok", "error", "errors_unscanned"]),
    );

    let kept = path.join(evidence, "unread-saved.xlsx");
    [result, code] = yield* job(
      "unread",
      "tiny.xlsx",
      "--read",
      "NoSuchName",
      "--read",
      "Result",
      "--save",
      kept,
    );
    let said = printed("unread");
    yield* check(
      "a read that failed fails the job",
      code === 1 &&
        g(result, "ok") === false &&
        text(or(g(result, "error"), "")).startsWith(
          "2 of 4 reads failed; the first is NoSuchName at open: ",
        ) &&
        said.includes(" ok=False ") &&
        said.includes(" read_errors=2 "),
      { ...pick(result, ["ok", "error"]), exit: code, printed: said },
    );
    yield* check(
      "the reads that worked stay in a failed job's result",
      near(g(or(g(result, "base"), {}), "Result"), 110.25) &&
        near(
          g(or(g(or(g(result, "reopened"), {}), "values"), {}), "Result"),
          110.25,
        ) &&
        has(gd(or(g(result, "base"), {}), "NoSuchName", {}), "read_error"),
      g(result, "base"),
    );
    yield* check(
      "--save keeps the copy of a job that Excel finished with a failed read",
      isFile(kept) && g(result, "saved") === kept,
      g(result, "saved"),
    );

    [result, code] = yield* job(
      "protected",
      "protected.xlsx",
      "--read",
      "Open!A1",
    );
    said = printed("protected");
    yield* check(
      "the error scan lists the formula cells holding errors on a protected sheet, and no typed-in error value",
      same(g(result, "errors"), ["'Open'!A1", "'Locked'!A1,C5"]) &&
        same(g(result, "errors_unscanned"), []),
      pick(result, ["errors", "errors_unscanned"]),
    );
    yield* check(
      "a workbook with error cells on a protected sheet leaves the job passing",
      code === 0 &&
        g(result, "ok") === true &&
        said.includes(" errors=2 ") &&
        said.includes(" unscanned_sheets=0 "),
      { ...pick(result, ["ok", "error"]), exit: code, printed: said },
    );

    [result, code] = yield* job(
      "scan",
      "scan.xlsx",
      "--read",
      "Spill!A1",
      "--read",
      "Spill!A2",
      "--read",
      "SpillOnly!B5",
      "--read",
      "Merged!D3",
    );
    let base = or(g(result, "base"), {});
    const listed = list(or(g(result, "errors"), []));
    yield* check(
      "the fixture's dynamic array formulas spill in Excel",
      g(or(g(result, "open"), {}), "load") === "normal" &&
        ["Spill!A1", "Spill!A2", "SpillOnly!B5", "Merged!D3"].every(
          (ref) => g(gd(base, ref, {}), "has_spill") === true,
        ) &&
        near(g(base, "Spill!A1"), 1) &&
        ["Spill!A2", "SpillOnly!B5", "Merged!D3"].every((ref) =>
          same(g(gd(base, ref, {}), "value"), { error: "#N/A" }),
        ),
      { open: g(result, "open"), base },
    );
    yield* check(
      "the error scan lists an error spilled below a clean first cell",
      has(listed, "'Spill'!C1,A2") && has(listed, "'SpillOnly'!B4:B5"),
      listed,
    );
    yield* check(
      "the error scan lists a spilled error beside a typed-in error in a merged cell, and a merged formula cell once",
      has(listed, "'Merged'!D3") && has(listed, "'Joined'!A1"),
      listed,
    );
    yield* check(
      "the error scan lists every cell of a list longer than an address",
      has(
        listed,
        `'Many'!${MANY.map(([row, column]) => `${columnLetter(column)}${String(row)}`).join(",")}`,
      ),
      listed,
    );
    yield* check(
      "the error scan doubles an apostrophe in a sheet name",
      has(listed, "'It''s'!B2"),
      listed,
    );
    yield* check(
      "the error scan lists cells far apart on a protected sheet whose used range is the whole sheet",
      has(listed, "'Far'!A1,ZZ900000"),
      listed,
    );
    yield* check(
      "a scan that listed every such sheet leaves the job passing",
      code === 0 &&
        listed.length === 7 &&
        same(g(result, "errors_unscanned"), []),
      pick(result, ["ok", "error", "errors", "errors_unscanned"]),
    );

    // errors and a read's address name a sheet as Excel does, in quotes with an apostrophe in its name doubled, so
    // what the scan job listed for the sheet It's goes back in as a REF here, and this job's address into the next.
    const entry = text(
      listed.find((item) => text(item).startsWith("'It")) ?? "",
    );
    [result, code] = yield* job(
      "quoted",
      "scan.xlsx",
      "--read",
      entry,
      "--read",
      "'It''s'!C3",
      "--read",
      "Tripled",
      "--set",
      "'It''s'!A1=5",
    );
    base = or(g(result, "base"), {});
    let after = or(g(result, "after"), {});
    yield* check(
      "an entry copied from errors reads back, on a sheet whose name holds an apostrophe",
      entry === "'It''s'!B2" &&
        has(listed, entry) &&
        same(g(gd(base, entry, {}), "value"), { error: "#DIV/0!" }),
      { entry, base },
    );
    yield* check(
      "a read's address doubles an apostrophe in the sheet name, for a name that points at the sheet too",
      g(gd(base, entry, {}), "address") === "'It''s'!$B$2" &&
        g(gd(base, "'It''s'!C3", {}), "address") === "'It''s'!$C$3" &&
        g(gd(base, "Tripled", {}), "address") === "'It''s'!$C$3" &&
        near(g(base, "Tripled"), 6),
      base,
    );
    yield* check(
      "--set reaches a cell on a sheet whose name holds an apostrophe",
      code === 0 &&
        near(g(base, "'It''s'!C3"), 6) &&
        near(g(after, "'It''s'!C3"), 15) &&
        near(
          g(or(g(or(g(result, "reopened"), {}), "values"), {}), "'It''s'!C3"),
          15,
        ),
      pick(result, ["ok", "error", "base", "after"]),
    );
    const address = text(or(g(gd(base, entry, {}), "address"), ""));
    [result, code] = yield* job(
      "quoted-again",
      "scan.xlsx",
      "--read",
      address,
      "--read",
      "'It's'!B2",
    );
    base = or(g(result, "base"), {});
    yield* check(
      "an address copied from a read reads back, on a sheet whose name holds an apostrophe",
      address === "'It''s'!$B$2" &&
        same(g(gd(base, address, {}), "value"), { error: "#DIV/0!" }) &&
        g(gd(base, address, {}), "address") === address,
      { address, base },
    );
    yield* check(
      "an undoubled apostrophe in a quoted sheet name fails the read, with an error that says to double it",
      code === 1 &&
        text(gd(gd(base, "'It's'!B2", {}), "read_error", "")).includes(
          UNDOUBLED,
        ) &&
        text(or(g(result, "error"), "")).startsWith(
          "2 of 4 reads failed; the first is 'It's'!B2 at open: ",
        ),
      { ...pick(result, ["ok", "error", "base"]), exit: code },
    );
    kept = path.join(evidence, "quoted-set-saved.xlsx");
    [result, code] = yield* job(
      "quoted-set",
      "scan.xlsx",
      "--read",
      "'It''s'!C3",
      "--set",
      "'It's'!A1=5",
      "--save",
      kept,
    );
    yield* check(
      "an undoubled apostrophe in a set's quoted sheet name ends the job without a save, with an error that says to double it",
      code === 1 &&
        g(result, "ok") === false &&
        text(or(g(result, "error"), "")).includes(UNDOUBLED) &&
        near(g(or(g(result, "base"), {}), "'It''s'!C3"), 6) &&
        isNone(g(result, "after")) &&
        isNone(g(result, "reopened")) &&
        !has(result, "saved") &&
        !fs.existsSync(kept),
      {
        ...pick(result, ["ok", "error", "base", "after", "reopened", "saved"]),
        exit: code,
      },
    );

    // A range of several rectangles gives the values of its first one only, under the address of them all, so such
    // a read fails, typed or through a name, and each rectangle reads by its own REF.
    const several = ["S!A1:A2,C1:C2", "S!A1,C1:C2", "Few"];
    [result, code] = yield* job(
      "areas",
      "refs.xlsx",
      ...[
        ...several,
        "Pairs",
        "Singles",
        "Fixed",
        "S!A1:A2",
        "S!C1:C2",
      ].flatMap((ref) => ["--read", ref]),
    );
    base = or(g(result, "base"), {});
    yield* check(
      "a reference or name of several rectangles fails the read with their count, whether its first rectangle is one cell or more",
      several.every((ref) =>
        same(g(base, ref), { read_error: TWO_RECTANGLES }),
      ),
      pick(base, several),
    );
    yield* check(
      "a name of more rectangles than Excel gives as one range fails the read with the count its text lists, or with no range at all",
      same(g(base, "Pairs"), {
        read_error:
          "range has 40 rectangles; read each rectangle by its own REF",
      }) &&
        same(g(base, "Singles"), {
          read_error: noRange("Singles", SINGLES.length + 1),
        }),
      pick(base, ["Pairs", "Singles"]),
    );
    yield* check(
      "a name that refers to no cells fails the read with that reason",
      same(g(base, "Fixed"), { read_error: noRange("Fixed", 2) }),
      g(base, "Fixed"),
    );
    yield* check(
      "each rectangle reads by its own REF, in a job that the reads of several fail",
      code === 1 &&
        same(g(gd(base, "S!A1:A2", {}), "values"), [[101], [201]]) &&
        same(g(gd(base, "S!C1:C2", {}), "values"), [[103], [203]]) &&
        text(or(g(result, "error"), "")).startsWith(
          `12 of 16 reads failed; the first is S!A1:A2,C1:C2 at open: ${TWO_RECTANGLES}`,
        ),
      { ...pick(result, ["ok", "error", "base"]), exit: code },
    );
    [result, code] = yield* job(
      "areas-set",
      "refs.xlsx",
      "--read",
      "S!A1",
      "--set",
      "S!A1:A2,C1:C2=5",
    );
    yield* check(
      "--set on several rectangles ends the job",
      code === 1 &&
        text(or(g(result, "error"), "")).startsWith(
          "set target S!A1:A2,C1:C2 is not one cell",
        ) &&
        isNone(g(result, "after")) &&
        isNone(g(result, "reopened")),
      { ...pick(result, ["ok", "error", "after", "reopened"]), exit: code },
    );
    [result, code] = yield* job(
      "no-range-set",
      "refs.xlsx",
      "--read",
      "S!A1",
      "--set",
      "Fixed=5",
    );
    yield* check(
      "--set through a name that refers to no cells ends the job with that reason",
      code === 1 &&
        g(result, "error") === noRange("Fixed", 2) &&
        near(g(or(g(result, "base"), {}), "S!A1"), 101) &&
        isNone(g(result, "after")) &&
        isNone(g(result, "reopened")),
      {
        ...pick(result, ["ok", "error", "base", "after", "reopened"]),
        exit: code,
      },
    );

    // A sheet name with a letter outside A to Z needs no quotes, and a read's address goes into --set whole, with a
    // "=" in its sheet name. A REF with such a sheet name unquoted is looked up as a name first, which finds a name
    // scoped to that sheet wherever its cells lie and where it is spelt as a cell's address.
    [result, code] = yield* job(
      "letters",
      "refs.xlsx",
      "--read",
      "Økonomi!A1",
      "--read",
      "'Økonomi'!A1",
      "--read",
      "'Økonomi'!B1",
      "--read",
      "Beløb",
      "--read",
      "'a=b'!B1",
      "--read",
      "Økonomi!Elsewhere",
      "--read",
      "Økonomi!FY2024",
      "--set",
      "'a=b'!$A$1=5",
    );
    base = or(g(result, "base"), {});
    after = or(g(result, "after"), {});
    yield* check(
      "a name scoped to a sheet named with a letter outside A to Z reads where its cell lies on another sheet",
      near(g(base, "Økonomi!Elsewhere"), 101) &&
        g(gd(base, "Økonomi!Elsewhere", {}), "address") === "'S'!$A$1",
      g(base, "Økonomi!Elsewhere"),
    );
    yield* check(
      "such a name spelt as a cell's address reads the name, not the cell",
      near(g(base, "Økonomi!FY2024"), 14) &&
        g(gd(base, "Økonomi!FY2024", {}), "address") === "'Økonomi'!$B$1",
      g(base, "Økonomi!FY2024"),
    );
    yield* check(
      "an unquoted sheet name with a letter outside A to Z reads as the quoted one does",
      near(g(base, "Økonomi!A1"), 7) &&
        g(gd(base, "Økonomi!A1", {}), "address") === "'Økonomi'!$A$1" &&
        same(g(base, "Økonomi!A1"), g(base, "'Økonomi'!A1")) &&
        near(g(base, "'Økonomi'!B1"), 14),
      base,
    );
    yield* check(
      "a workbook name with a letter outside A to Z reads",
      near(g(base, "Beløb"), 7) &&
        g(gd(base, "Beløb", {}), "address") === "'Økonomi'!$A$1",
      g(base, "Beløb"),
    );
    yield* check(
      "--set takes a read's address on a sheet whose name holds =",
      g(gd(base, "'a=b'!B1", {}), "address") === "'a=b'!$B$1" &&
        near(g(base, "'a=b'!B1"), 2) &&
        near(g(after, "'a=b'!B1"), 10) &&
        near(
          g(or(g(or(g(result, "reopened"), {}), "values"), {}), "'a=b'!B1"),
          10,
        ),
      pick(result, ["ok", "error", "base", "after"]),
    );
    yield* check(
      "a job with such sheet names passes",
      code === 0 && g(result, "ok") === true,
      { ...pick(result, ["ok", "error"]), exit: code },
    );

    kept = path.join(evidence, "r1c1-saved.xlsx");
    [result, code] = yield* job(
      "r1c1",
      "r1c1.xlsx",
      "--read",
      "Clean!B2",
      "--save",
      kept,
    );
    yield* check(
      "the error scan lists the cells of a workbook in R1C1 reference style, and the saved copy keeps that style",
      code === 0 &&
        same(g(result, "errors"), ["'Column'!C10:C12"]) &&
        same(g(result, "errors_unscanned"), []) &&
        near(g(or(g(result, "base"), {}), "Clean!B2"), 10) &&
        isFile(kept) &&
        refMode(kept) === "R1C1",
      pick(result, ["ok", "error", "errors", "errors_unscanned", "base"]),
    );

    [result, code] = yield* job(
      "scattered",
      "scattered.xlsx",
      "--read",
      "Small!A1",
    );
    const skipped = list(or(g(result, "errors_unscanned"), []));
    yield* check(
      "the error scan names a sheet whose error cells it could not list, and lists the other sheet's",
      same(g(result, "errors"), ["'Small'!A1"]) &&
        same(
          skipped.map((item) => g(item, "sheet")),
          ["Scattered"],
        ) &&
        text(or(g(skipped[0], "reason"), "")) ===
          "its error values are spread over too many cells to list: the scan reads at most 2000000 cells of one sheet",
      pick(result, ["errors", "errors_unscanned"]),
    );
    said = printed("scattered");
    yield* check(
      "an error scan that could not tell for a sheet fails the job",
      code === 1 &&
        g(result, "ok") === false &&
        text(or(g(result, "error"), "")).includes(
          "the error scan could not list the error cells of 1 sheet; the first is Scattered: ",
        ) &&
        same(g(gd(or(g(result, "base"), {}), "Small!A1", {}), "value"), {
          error: "#N/A",
        }) &&
        said.includes(" unscanned_sheets=1 "),
      { ...pick(result, ["ok", "error", "base"]), exit: code, printed: said },
    );

    [result, code] = yield* job("damaged", "damaged.xlsx", "--read", "Result");
    const recordedDamage =
      g(result, "ok") === false &&
      String(
        or(
          or(g(or(g(result, "open"), {}), "failed_loads"), g(result, "error")),
          "",
        ),
      ).length > 0;
    yield* check(
      "a damaged file is recorded without a hang",
      recordedDamage || truthy(g(or(g(result, "open"), {}), "repaired")),
      result,
    );

    [result, code] = yield* job(
      "mixed",
      "tiny.xlsx",
      "--read",
      "Result",
      "--set",
      "Growth=0.1",
      "--set",
      "Model!B2=200",
    );
    yield* check(
      "sets of different types in one job",
      code === 0 && near(k(k(result, "after"), "Result"), 242),
      g(result, "error"),
    );
    [result, code] = yield* job(
      "mixed-formula",
      "tiny.xlsx",
      "--read",
      "Result",
      "--read",
      "Growth",
      "--set",
      "Growth==0.1",
      "--set",
      "Model!B2=200",
    );
    yield* check(
      "a formula then a whole number",
      code === 0 && near(k(k(result, "after"), "Result"), 242),
      g(result, "error"),
    );
    yield* check(
      "--set REF==0.1 writes the formula =0.1",
      g(gd(or(g(result, "after"), {}), "Growth", {}), "formula") === "=0.1" &&
        g(gd(or(g(result, "base"), {}), "Growth", {}), "formula") === "0.05",
      pick(result, ["base", "after"]),
    );

    [result, code] = yield* job(
      "forcefull",
      "forcefull.xlsx",
      "--read",
      "Result",
      "--set",
      "Growth=0.1",
    );
    yield* check(
      "force full calculation doesn't time out",
      code === 0 && near(k(k(result, "after"), "Result"), 121),
      g(result, "error"),
    );
    yield* check(
      "force full calculation is reported",
      g(or(g(result, "settings"), {}), "force_full_calculation") === true,
      g(result, "settings"),
    );

    // The limit has to fall in the hold, after the open: on 13 November 2026 a job's start mark came at up to 7.9 s,
    // and one job with a limit of 10 s was still opening the workbook when it fell.
    const outcomes = (found: Plain) =>
      list(k(k(found, "runner"), "stopped")).map((item) => [
        k(item, "program"),
        k(item, "outcome"),
      ]);
    [result, code] = yield* job(
      "timeout",
      "tiny.xlsx",
      "--read",
      "Result",
      "--job-timeout",
      "20",
      "--test-hold",
      "60",
    );
    let programs = outcomes(result);
    yield* check(
      "a job past its limit is stopped",
      code === 1 &&
        k(k(result, "runner"), "timed_out") === true &&
        has(programs, ["EXCEL", "stopped"]) &&
        has(programs, ["powershell", "stopped"]),
      g(result, "runner"),
    );
    [result, code] = yield* job(
      "timeout-at-start",
      "tiny.xlsx",
      "--read",
      "Result",
      "--job-timeout",
      "1",
      "--test-hold",
      "60",
    );
    programs = outcomes(result);
    yield* check(
      "a limit that falls while Excel starts still stops that Excel",
      code === 1 && has(programs, ["EXCEL", "stopped"]),
      g(result, "runner"),
    );

    // A second client keeps the job's Excel calculating, so the job's calls are turned away as a large workbook's are.
    // Whether its rebuilds land at all, and whether one lands on the copy the job reopened, is a matter of timing: on
    // 12 November 2026 two of three runs needed a third job before Excel turned one of the job's calls away. So the
    // job runs up to three times, until a rebuild lands on the reopened copy. Every one of those jobs has to pass and
    // one has to have waited for a busy Excel. A run in which no rebuild landed on the reopened copy says so in a NOTE
    // line, because its read after the reopen was then not under load.
    const helper = path.join(temp, helperName(suite));
    fs.mkdirSync(helper);
    const attempts: Array<readonly [Plain, number, Plain]> = [];
    yield* Effect.gen(function* () {
      fs.copyFileSync(
        path.join(here, "test-busy.ps1"),
        path.join(helper, "test-busy.ps1"),
      );
      for (const attempt of ["busy", "busy-2", "busy-3"]) {
        const known = jobFolders(temp, suite);
        const running = yield* begin(
          attempt,
          "busy.xlsx",
          "--read",
          "Controls!B10:D15",
          "--read",
          "Rate",
        );
        const { folder } = yield* jobFolder(
          temp,
          suite,
          known,
          path.join(evidence, "busy.xlsx"),
        );
        const report = path.join(helper, `${attempt}.json`);
        const complaint = fs.openSync(
          path.join(evidence, `${attempt}-helper.stderr`),
          "w",
        );
        let busy: Child;
        try {
          busy = start(
            [
              ...PS_FILE,
              "-File",
              `${tempWin}\\${path.basename(helper)}\\test-busy.ps1`,
              "-JobDir",
              `${tempWin}\\${path.basename(folder)}`,
              "-Log",
              `${tempWin}\\${path.basename(helper)}\\${attempt}.json`,
            ],
            { stderr: complaint, cwd: helper },
          );
        } finally {
          fs.closeSync(complaint);
        }
        const [found, status] = yield* finish(attempt, running);
        yield* wait(busy, 300);
        const helped: Plain = fs.existsSync(report)
          ? readJson(report)
          : {
              error: `the helper wrote no report; see ${attempt}-helper.stderr`,
            };
        writeText(
          path.join(evidence, `${attempt}-helper.json`),
          jsonText(helped),
        );
        attempts.push([found, status, helped]);
        if (status !== 0 || Number(gd(helped, "calls_on_saved_copy", 0)) > 0) {
          break;
        }
      }
    }).pipe(
      Effect.ensuring(
        Effect.sync(() => {
          fs.rmSync(helper, { recursive: true, force: true });
        }),
      ),
    );
    const last = attempts.at(-1);
    const lastHelped = last?.[2];
    yield* check(
      "the helper kept the job's Excel busy",
      attempts.every((item) => g(item[2], "bound") === true) &&
        attempts.some((item) => Number(gd(item[2], "calls", 0)) > 0),
      attempts.map((item) => item[2]),
    );
    if (!(Number(gd(lastHelped, "calls_on_saved_copy", 0)) > 0)) {
      yield* note(
        `NOTE  no rebuild landed on the reopened copy in ${String(attempts.length)} jobs, so the read after the reopen was not under load`,
      );
    }
    yield* check(
      "a busy Excel doesn't fail the job",
      attempts.every((item) => item[1] === 0) &&
        attempts.some((item) => Number(or(g(item[0], "busy_retries"), 0)) > 0),
      attempts.map((item) =>
        pick(item[0], ["error", "error_line", "busy_retries"]),
      ),
    );
    for (const stage of ["at open", "after the save and reopen"]) {
      const ranges = attempts.map((item) =>
        or(
          g(
            or(
              stage === "at open"
                ? g(item[0], "base")
                : g(or(g(item[0], "reopened"), {}), "values"),
              {},
            ),
            "Controls!B10:D15",
          ),
          {},
        ),
      );
      yield* check(
        `a range on a protected sheet reads ${stage} in every busy job`,
        ranges.every(
          (range) =>
            same(list(or(g(range, "values"), [null]))[0], [2.5, 3.5, 4.5]) &&
            list(k(range, "values")).length === 6,
        ),
        ranges,
      );
    }

    const known = jobFolders(temp, suite);
    const running = yield* begin(
      "driver-died",
      "tiny.xlsx",
      "--read",
      "Result",
      "--test-hold",
      "120",
    );
    const started = yield* jobFolder(
      temp,
      suite,
      known,
      path.join(evidence, "tiny.xlsx"),
    );
    // excel.mjs deletes the job's folder. The copy keeps the file's time, which stop compares the start time with.
    const pidFile = path.join(evidence, "driver-died.pid");
    const written = fs.statSync(path.join(started.folder, "excel.pid")).mtime;
    writeText(pidFile, String(started.excel));
    fs.utimesSync(pidFile, written, written);
    yield* stop(path.join(started.folder, "ps.pid"), "powershell");
    [result, code] = yield* finish("driver-died", running);
    const left = yield* stopUnreported(result, started.excel, pidFile);
    const stopped = has(k(k(result, "runner"), "stopped"), {
      pid: started.excel,
      program: "EXCEL",
      outcome: "stopped",
    });
    yield* check(
      "an Excel whose job died is stopped",
      code === 1 && stopped && !left,
      g(result, "runner"),
    );
    yield* check(
      "a job that died says why",
      text(or(g(result, "error"), "")).includes("ended without a result: "),
      g(result, "error"),
    );

    // Office writes four log files of up to 20 MiB for each Excel session to Diagnostics\EXCEL in the temp folder and
    // leaves them there. Each job deletes its own Excel's, by the session GUID that the files are named after, and
    // excel.mjs deletes them for a job it had to stop.
    const sessions = new Map<string, readonly [Plain, Plain]>();
    for (const name of fs
      .readdirSync(evidence)
      .filter((file) => file.endsWith(".json"))
      .sort()) {
      const found = readJson(path.join(evidence, name));
      if (!Predicate.isObject(found) || !("runner" in found)) {
        continue;
      }
      const logs = or(
        g(found, "office_logs"),
        g(k(found, "runner"), "office_logs"),
      );
      if (truthy(g(found, "excel")) || truthy(logs)) {
        sessions.set(name.slice(0, -".json".length), [
          or(
            g(or(g(found, "excel"), {}), "session"),
            g(or(logs, {}), "session"),
          ),
          logs,
        ]);
      }
    }
    const unrecorded = [...sessions]
      .filter(([, [session]]) => !truthy(session))
      .map(([name]) => name)
      .sort();
    yield* check(
      "each job whose Excel started records that Excel's Office session",
      sessions.has("tiny") && unrecorded.length === 0,
      unrecorded,
    );
    for (const [name, what] of [
      ["tiny", "a job deletes its Excel's Office logs"],
      [
        "timeout",
        "excel.mjs deletes the Office logs of an Excel it stopped past the job's limit",
      ],
      [
        "driver-died",
        "excel.mjs deletes the Office logs of an Excel it stopped because the job's PowerShell died",
      ],
    ] as const) {
      const found = readJson(path.join(evidence, `${name}.json`));
      let logs = or(
        name === "tiny"
          ? g(found, "office_logs")
          : g(k(found, "runner"), "office_logs"),
        {},
      );
      if (name === "timeout" && !truthy(g(logs, "removed"))) {
        // On a slow start the limit falls in the open, killing Excel ends the job's call, and the job deletes the
        // logs itself before excel.mjs gets to them, as in one run on 13 November 2026.
        logs = or(g(found, "office_logs"), logs);
      }
      yield* check(
        what,
        Number(gd(logs, "removed", 0)) > 0 &&
          g(logs, "left") === 0 &&
          !truthy(g(logs, "reason")),
        logs,
      );
    }
    said = printed("tiny");
    yield* check(
      "excel.mjs's one-line summary counts the Office logs a job left",
      said.includes(" office_logs_left=0 "),
      strip(said),
    );
    const folder = path.join(temp, "Diagnostics", "EXCEL");
    const stayed = [...sessions.values()]
      .filter(([session]) => truthy(session))
      .flatMap(([session]) => rglob(folder, `_${text(session)}.log`))
      .sort();
    yield* check(
      "no Office log of a job's Excel is left",
      stayed.length === 0,
      stayed,
    );

    // A job that ends without a result says why on stderr only. These jobs usually write nothing there, so the check is
    // that each one's file is there beside what it printed; the no-value job of standInCases shows what reaches it.
    const jobs = fs
      .readdirSync(evidence)
      .filter((file) => file.endsWith(".out"))
      .map((file) => file.slice(0, -".out".length))
      .sort();
    const lost = jobs.filter(
      (name) => !isFile(path.join(evidence, `${name}.stderr`)),
    );
    yield* check(
      "each job through real Excel keeps its stderr in the evidence folder",
      jobs.includes("tiny") &&
        jobs.includes("driver-died") &&
        lost.length === 0,
      lost.length > 0 ? lost : jobs,
    );
  });

// The JSON a stand-in run printed, or what it printed instead.
const printedJson = (done: Ran): Plain => {
  try {
    return decodeJson(done.stdout);
  } catch {
    return { stdout: done.stdout.slice(-300), stderr: done.stderr.slice(-300) };
  }
};

const parsedOr = (said: string, otherwise: Plain): Plain => {
  try {
    return decodeJson(said);
  } catch {
    return otherwise;
  }
};

// office-logs.ps1 on stand-in log files and stand-in session entries, in a temp folder and a registry key of its
// own, with no Excel: which session it finds, which files it deletes, and what it says when it finds or deletes
// none.
const officeLogCases = (
  checks: Checks,
  here: string,
  evidence: string,
  temp: string,
  tempWin: string,
  suite: Suite,
) =>
  Effect.gen(function* () {
    const { check } = checks;
    const helper = path.join(temp, helperName(suite));
    const win = `${tempWin}\\${path.basename(helper)}`;
    const sessions = `HKCU:\\Software\\xlcom-test-${path.basename(helper)}`;
    const guid = Object.fromEntries(
      [
        "own",
        "other",
        "held",
        "found",
        "empty",
        "stale",
        "late",
        "other_id",
        "unlistable",
        "no_files",
        "no_folder",
        "late_value",
      ].map((name) => [name, crypto.randomUUID().toUpperCase()]),
    );
    const id = (name: string) => guid[name] ?? "";
    const logs = path.join(helper, "tmp", "Diagnostics", "EXCEL");
    fs.mkdirSync(path.join(logs, "Additional"), { recursive: true });
    for (const [name, session] of Object.entries(guid)) {
      if (["no_files", "no_folder", "late_value"].includes(name)) {
        continue;
      }
      const folder =
        name === "unlistable"
          ? path.join(helper, "tmp2", "Diagnostics", "EXCEL")
          : logs;
      fs.mkdirSync(folder, { recursive: true });
      fs.writeFileSync(
        path.join(folder, `Primary1_${session}.log`),
        new Uint8Array(1000),
      );
    }
    fs.writeFileSync(
      path.join(logs, "Additional", `Additional2_${id("own")}.log`),
      new Uint8Array(1000),
    );
    const began = Math.floor(yield* now) - 100; // When each stand-in job wrote ps.pid; it wrote excel.pid 10 s later.

    // A session entry as Office writes it, stamped `offset` seconds after ps.pid, as a FILETIME.
    const entry = (process: number, name: string, offset: number) => ({
      ProcessId: process,
      SessionId: `{${id(name)}}`,
      SessionInitTime: String(
        (BigInt(began + offset) + 11644473600n) * 10_000_000n,
      ),
    });
    const entries: Record<string, ReturnType<typeof entry>> = {
      "1001": entry(1001, "found", 5),
      "1002": entry(1002, "stale", -5),
      "1003": entry(1003, "late", 15),
      "1004": entry(9999, "other_id", 5),
      "1005": entry(1005, "empty", 5),
    };
    // Each stand-in job: the process ID in its excel.pid (4 is the System process, never an Excel, and has no entry),
    // what its excel.session holds, if it has one, and how office-logs.ps1 runs for it.
    const jobs: ReadonlyArray<
      readonly [string, number, string | null, string]
    > = [
      ["own", 4, id("own"), ""],
      ["held", 4, id("held"), ""],
      ["not_a_guid", 4, "not-a-guid", ""],
      ["unrecorded", 4, null, ""],
      ["found", 1001, null, ""],
      ["empty_file", 1005, "", ""],
      ["stale", 1002, null, ""],
      ["late", 1003, null, ""],
      ["other_id", 1004, null, ""],
      ["record", 1001, null, "-Record"],
      ["record_none", 4, null, "-Record"],
      ["no_ps_pid", 1001, null, "-Record"],
      ["unlistable", 4, id("unlistable"), ""],
      ["no_files", 4, id("no_files"), ""],
      ["no_folder", 4, id("no_folder"), ""],
    ];
    // Office makes an entry before it writes its value: the late_value job's entry gets its value 3 s after -Record
    // starts, so -Record finds it only by trying again after a read that failed.
    for (const [job, process, session] of [
      ...jobs,
      ["late_value", 1006, null, "-Record"] as const,
    ]) {
      fs.mkdirSync(path.join(helper, job));
      for (const [file, offset] of [
        ["ps.pid", 0],
        ["excel.pid", 10],
      ] as const) {
        if (job !== "no_ps_pid" || file !== "ps.pid") {
          writeText(path.join(helper, job, file), String(process));
          fs.utimesSync(
            path.join(helper, job, file),
            began + offset,
            began + offset,
          );
        }
      }
      if (session !== null) {
        writeText(path.join(helper, job, "excel.session"), session);
      }
    }
    fs.copyFileSync(
      path.join(here, "office-logs.ps1"),
      path.join(helper, "office-logs.ps1"),
    );
    writeText(
      path.join(helper, "entries.json"),
      dumps(
        fromPlain({
          ...Object.fromEntries(
            Object.entries(entries).map(([key, value]) => [
              key,
              dumps(fromPlain(value)),
            ]),
          ),
          "1006": "",
        }),
      ),
    );
    writeText(
      path.join(helper, "entries.ps1"),
      "param([string] $Key, [string] $From)\n" +
        "New-Item -Path $Key -Force | Out-Null\n" +
        "$list = Get-Content -LiteralPath $From -Raw | ConvertFrom-Json\n" +
        "foreach ($p in $list.PSObject.Properties) { New-Item -Path (Join-Path $Key $p.Name) -Force | Out-Null; if ($p.Value) { " +
        "New-ItemProperty -LiteralPath (Join-Path $Key $p.Name) -Name '4' -PropertyType Binary -Value ([Text.Encoding]::UTF8.GetBytes($p.Value)) | Out-Null } }\n",
    );
    const unlistable = `${win}\\tmp2\\Diagnostics\\EXCEL`;
    const standInTemp = (folder: string) =>
      `$env:TMP = '${win}\\${folder}'; $env:TEMP = $env:TMP; $env:LOCALAPPDATA = $env:TMP; $env:USERPROFILE = $env:TMP;`;
    const holder = start(
      [
        ...POWERSHELL,
        `$f = [IO.File]::Open('${win}\\tmp\\Diagnostics\\EXCEL\\Primary1_${id("held")}.log', 'Open', 'Read', 'None'); ` +
          `Set-Content -LiteralPath '${win}\\held.ready' -Value 1; Start-Sleep -Seconds 120`,
      ],
      { cwd: helper },
    );
    const said: Record<string, Plain> = {};
    const kept: Record<string, boolean> = {};
    let summaries: Array<Plain> = [];
    let recordedFile: string | null = null;
    // Another session's job deletes logs of its own from the real folder at any time, so a file of this run's stands
    // in for all that is there.
    const real = path.join(temp, "Diagnostics", "EXCEL");
    const bystander = path.join(
      real,
      `Primary1_${crypto.randomUUID().toUpperCase()}.log`,
    );
    let spared = false;
    yield* Effect.gen(function* () {
      fs.mkdirSync(real, { recursive: true });
      // When an Excel starts, Office itself can delete the logs here that hold only zeros.
      writeText(bystander, "a log with content\n");
      run(
        [
          ...PS_FILE,
          "-File",
          `${win}\\entries.ps1`,
          "-Key",
          sessions,
          "-From",
          `${win}\\entries.json`,
        ],
        { timeout: 120, cwd: helper, check: true },
      );
      const appears = (file: string) =>
        Effect.gen(function* () {
          const deadline = (yield* now) + 60;
          while (
            !fs.existsSync(path.join(helper, file)) &&
            (yield* now) < deadline
          ) {
            yield* sleep(0.2);
          }
        });
      yield* appears("held.ready");
      for (const [job, , , mode] of jobs) {
        let command = `& '${win}\\office-logs.ps1' -Dir '${win}\\${job}' -Sessions '${sessions}' ${mode}`;
        if (job === "unlistable") {
          command =
            `${standInTemp("tmp2")} icacls '${unlistable}' /deny "$($env:USERNAME):(RD)" | Out-Null; ` +
            `try { ${command} } finally { icacls '${unlistable}' /remove:d $env:USERNAME | Out-Null }`;
        } else {
          command = `${standInTemp(job === "no_folder" ? "tmp3" : "tmp")} ${command}`;
        }
        said[job] = printedJson(
          run([...PS_FILE, "-Command", command], { timeout: 120, cwd: helper }),
        );
      }
      const recording = Bun.spawn(
        [
          ...PS_FILE,
          "-Command",
          `${standInTemp("tmp")} Set-Content -LiteralPath '${win}\\late_value.started' -Value 1; & '${win}\\office-logs.ps1' -Dir '${win}\\late_value' -Sessions '${sessions}' -Record`,
        ],
        { cwd: helper, stdin: "inherit", stdout: "pipe", stderr: "pipe" },
      );
      const output = new Response(recording.stdout).text();
      yield* appears("late_value.started"); // -Record reads at once, before the next PowerShell can write the value.
      const value = dumps(fromPlain(entry(1006, "late_value", 5)));
      run(
        [
          ...POWERSHELL,
          `New-ItemProperty -LiteralPath '${sessions}\\1006' -Name '4' -PropertyType Binary -Value ([Text.Encoding]::UTF8.GetBytes('${value}')) | Out-Null`,
        ],
        { timeout: 60, check: true },
      );
      yield* wait(recording, 60);
      said["late_value"] = parsedOr(yield* Effect.promise(() => output), {
        error: "-Record printed no JSON",
      });
      for (const [name, session] of Object.entries(guid)) {
        if (
          !["unlistable", "no_files", "no_folder", "late_value"].includes(name)
        ) {
          kept[name] = fs.existsSync(
            path.join(logs, `Primary1_${session}.log`),
          );
        }
      }
      kept["unlistable"] = fs.existsSync(
        path.join(
          helper,
          "tmp2",
          "Diagnostics",
          "EXCEL",
          `Primary1_${id("unlistable")}.log`,
        ),
      );
      kept["own_additional"] = fs.existsSync(
        path.join(logs, "Additional", `Additional2_${id("own")}.log`),
      );
      const recordFile = path.join(helper, "record", "excel.session");
      recordedFile = fs.existsSync(recordFile)
        ? strip(new TextDecoder().decode(fs.readFileSync(recordFile)))
        : null;
      fs.mkdirSync(path.join(helper, "no_script"));
      said["no_script"] = toPlain(
        yield* officeLogs(path.join(helper, "no_script"), `${win}\\no_script`),
      );
      summaries = [
        { office_logs: { left: 0, reason: null }, runner: {} },
        { office_logs: { left: 1, reason: "1 left: in use" }, runner: {} },
        { runner: { office_logs: said["no_script"] } },
      ].map((result) => {
        const value = fromPlain(result);
        return value instanceof Map ? toPlain(leftLogs(value)) : null;
      });
      spared = fs.existsSync(bystander);
    }).pipe(
      Effect.ensuring(
        Effect.gen(function* () {
          fs.rmSync(bystander, { force: true });
          yield* kill(holder);
          run(
            [
              ...POWERSHELL,
              `Remove-Item -LiteralPath '${sessions}' -Recurse -Force -ErrorAction SilentlyContinue`,
            ],
            { timeout: 60 },
          );
          for (let attempt = 0; attempt < 20; attempt += 1) {
            // The killed holder can keep its file open for a moment longer.
            removeQuietly(helper);
            if (!fs.existsSync(helper)) {
              break;
            }
            yield* sleep(0.5);
          }
        }),
      ),
    );
    writeText(
      path.join(evidence, "office-logs.json"),
      jsonText({ said, kept }),
    );
    const gone = strip(
      run([...POWERSHELL, `Test-Path -LiteralPath '${sessions}'`], {
        timeout: 60,
      }).stdout,
    );
    yield* check(
      "the stand-in cases leave no registry key behind",
      gone === "False",
      gone,
    );
    yield* check(
      "the stand-in cases delete no log of another session in the real Office log folder",
      spared,
      bystander,
    );
    const nothing = {
      session: null,
      removed: 0,
      bytes: 0,
      left: 0,
      reason: "no Office session was recorded for the job's Excel",
    };
    yield* check(
      "office-logs.ps1 deletes the recorded session's stand-in log files, here and in Additional, and no other session's",
      same(said["own"], {
        session: id("own"),
        removed: 2,
        bytes: 2000,
        left: 0,
        reason: null,
      }) &&
        !kept["own"] &&
        !kept["own_additional"] &&
        kept["other"] === true,
      { said: said["own"], kept },
    );
    const held = or(said["held"], {});
    yield* check(
      "office-logs.ps1 leaves a stand-in log file that another process holds, and says why",
      same(pick(held, ["session", "removed", "left"]), {
        session: id("held"),
        removed: 0,
        left: 1,
      }) &&
        text(or(g(held, "reason"), "")).startsWith("1 left: ") &&
        text(k(held, "reason")).includes("another process") &&
        kept["held"] === true,
      held,
    );
    yield* check(
      "office-logs.ps1 deletes nothing for a recorded session that is no GUID, or for a job that recorded none and whose process ID Office has no session for",
      same(said["not_a_guid"], nothing) && same(said["unrecorded"], nothing),
      pick(said, ["not_a_guid", "unrecorded"]),
    );
    yield* check(
      "office-logs.ps1 takes the session from Office's entry for a job that recorded none, or recorded an empty one",
      same(said["found"], {
        session: id("found"),
        removed: 1,
        bytes: 1000,
        left: 0,
        reason: null,
      }) &&
        same(said["empty_file"], {
          session: id("empty"),
          removed: 1,
          bytes: 1000,
          left: 0,
          reason: null,
        }),
      pick(said, ["found", "empty_file"]),
    );
    yield* check(
      "office-logs.ps1 refuses an entry stamped before ps.pid or after excel.pid, or for another process, and keeps its files",
      ["stale", "late", "other_id"].every((job) => same(said[job], nothing)) &&
        ["stale", "late", "other_id"].every((job) => kept[job] === true),
      { ...pick(said, ["stale", "late", "other_id"]), kept },
    );
    yield* check(
      "office-logs.ps1 -Record writes the session of Office's entry to excel.session, or says why it found none",
      same(said["record"], { session: id("found"), reason: null }) &&
        recordedFile === id("found") &&
        same(said["record_none"], {
          session: null,
          reason: "Office recorded no session for this Excel within 10 s",
        }) &&
        isNone(g(or(said["no_ps_pid"], {}), "session")) &&
        text(or(g(or(said["no_ps_pid"], {}), "reason"), "")).includes("ps.pid"),
      {
        ...pick(said, ["record", "record_none", "no_ps_pid"]),
        "excel.session": recordedFile,
      },
    );
    yield* check(
      "office-logs.ps1 -Record tries again after a read that failed, and finds an entry whose value Office writes later",
      same(said["late_value"], { session: id("late_value"), reason: null }),
      said["late_value"],
    );
    yield* check(
      "office-logs.ps1 says so when the recorded session has no log file, or Office wrote no log folder",
      same(said["no_files"], {
        session: id("no_files"),
        removed: 0,
        bytes: 0,
        left: 0,
        reason: "no log file of the session was found",
      }) &&
        same(said["no_folder"], {
          session: id("no_folder"),
          removed: 0,
          bytes: 0,
          left: 0,
          reason: "Office wrote no log folder",
        }),
      pick(said, ["no_files", "no_folder"]),
    );
    const unlisted = or(said["unlistable"], {});
    yield* check(
      "office-logs.ps1 says why when it cannot list the log folder, and deletes nothing",
      g(unlisted, "removed") === 0 &&
        text(or(g(unlisted, "reason"), "")).includes("denied") &&
        kept["unlistable"] === true,
      unlisted,
    );
    yield* check(
      "excel.mjs's summary counts the Office logs left, and says unknown when the deletion gave a reason and counted none left",
      same(summaries, [0, 1, "unknown"]),
      summaries,
    );
    yield* check(
      "excel.mjs reports a deletion that printed no result, with PowerShell's error",
      text(gd(gd(said, "no_script", {}), "reason", "")).startsWith(
        "the deletion printed no result: ",
      ) && text(k(k(said, "no_script"), "reason")).includes("office-logs.ps1"),
      said["no_script"],
    );
  });

const removeQuietly = (folder: string) => {
  try {
    fs.rmSync(folder, { recursive: true, force: true });
  } catch {
    // A file still held stays, as shutil.rmtree(ignore_errors=True) left it.
  }
};

// The cases that start no Excel: stand-in workbooks for the reads and the error scan, a job that excel.mjs turns
// away for its arguments, a sleeping PowerShell for the stop, and the cut of --set REF=VALUE.
const standInCases = (
  checks: Checks,
  here: string,
  evidence: string,
  temp: string,
  tempWin: string,
  suite: Suite,
) =>
  Effect.gen(function* () {
    const { check } = checks;
    const helper = path.join(temp, helperName(suite));
    fs.mkdirSync(helper);
    let sleeper: Child | undefined;
    let guard: Plain = {};
    let turnedAway = 0;
    let spared: Plain = null;
    let sparedAlive = false;
    let stopped: Plain = null;
    yield* Effect.gen(function* () {
      for (const name of ["test-read-guard.ps1", "excel-job.ps1"]) {
        fs.copyFileSync(path.join(here, name), path.join(helper, name));
      }
      const done = Bun.spawnSync(
        [
          ...PS_FILE,
          "-File",
          `${tempWin}\\${path.basename(helper)}\\test-read-guard.ps1`,
          "-JobScript",
          `${tempWin}\\${path.basename(helper)}\\excel-job.ps1`,
          "-Log",
          `${tempWin}\\${path.basename(helper)}\\reads.json`,
        ],
        {
          cwd: helper,
          stdin: "inherit",
          stdout: "pipe",
          stderr: "pipe",
          timeout: 120_000,
          killSignal: "SIGKILL",
        },
      );
      if (done.exitedDueToTimeout === true) {
        return yield* Effect.die(
          new Error("TimeoutExpired: test-read-guard.ps1 ran past 120 s"),
        );
      }
      fs.writeFileSync(path.join(evidence, "read-guard.stderr"), done.stderr);
      const report = path.join(helper, "reads.json");
      guard = fs.existsSync(report) ? readJson(report) : {};
      writeText(path.join(evidence, "read-guard.json"), jsonText(guard));

      // A job that excel.mjs turns away for its arguments starts no Excel and says why on stderr only.
      fs.writeFileSync(
        path.join(evidence, "no-workbook.xlsx"),
        new Uint8Array(),
      );
      turnedAway = yield* wait(
        startJob(
          suite,
          here,
          evidence,
          "no-value",
          "no-workbook.xlsx",
          "--set",
          "Growth",
        ),
        120,
      );
      const pidFile = path.join(helper, "sleeper.pid");
      sleeper = start(
        [
          ...POWERSHELL,
          `Set-Content -LiteralPath '${tempWin}\\${path.basename(helper)}\\sleeper.pid' -Value $PID; Start-Sleep -Seconds 120`,
        ],
        {
          cwd: helper,
        },
      );
      const deadline = (yield* now) + 60;
      while (recorded(pidFile) === undefined && (yield* now) < deadline) {
        yield* sleep(0.2);
      }
      const sleeperPid = Number(recorded(pidFile)?.value ?? 0);
      const asked = run(
        [
          ...POWERSHELL,
          `[DateTimeOffset]::new((Get-Process -Id ${String(sleeperPid)}).StartTime.ToUniversalTime()).ToUnixTimeMilliseconds()`,
        ],
        { timeout: 60 },
      );
      const startedAt = Number(strip(asked.stdout)) / 1000;
      // As if an earlier process, since ended, had written this ID one second before this one started. Through WSL,
      // a time set on a Windows file keeps whole seconds only.
      fs.utimesSync(
        pidFile,
        Math.floor(startedAt) - 1,
        Math.floor(startedAt) - 1,
      );
      const first = yield* stop(pidFile, "powershell");
      spared = first === undefined ? null : toPlain(first);
      sparedAlive = processName(sleeperPid) === "powershell";
      fs.utimesSync(pidFile, Math.ceil(startedAt), Math.ceil(startedAt)); // Written in the second the process started.
      const second = yield* stop(pidFile, "powershell");
      stopped = second === undefined ? null : toPlain(second);
    }).pipe(
      Effect.ensuring(
        Effect.gen(function* () {
          if (sleeper !== undefined) {
            yield* kill(sleeper);
          }
          removeQuietly(helper);
        }),
      ),
    );
    const reads = or(g(guard, "reads"), {});
    const scans = or(g(guard, "scans"), {});
    const read = (name: string) => gd(reads, name, {});
    const healthy =
      g(read("healthy_cell"), "value") === 5 &&
      g(read("empty_cell"), "formula") === "" &&
      same(g(read("healthy_rows"), "values"), [[1], [2]]);
    yield* check(
      "stand-in workbooks that answer read as values",
      healthy,
      reads,
    );
    let silent = [
      "no_range",
      "no_areas",
      "no_area_count",
      "no_count",
      "no_formula",
      "no_value",
      "no_values",
      "no_text",
    ].filter((name) => !has(read(name), "read_error"));
    yield* check(
      "a range whose row and column counts Excel refused still reads whole",
      same(g(read("no_rows"), "values"), [[1], [2]]),
      g(reads, "no_rows"),
    );
    yield* check(
      "a read that Excel refused is an error, not an empty value",
      truthy(reads) && silent.length === 0,
      silent.length > 0 ? pick(reads, silent) : reads,
    );
    yield* check(
      "a stand-in range of several rectangles is an error that names their count, whether its first rectangle is one cell or more",
      ["two_areas", "one_cell_first"].every((name) =>
        same(g(reads, name), { read_error: TWO_RECTANGLES }),
      ),
      pick(reads, ["two_areas", "one_cell_first"]),
    );
    yield* check(
      "a stand-in name with a text and no range is an error that says so, and one with neither is a refused read",
      same(g(reads, "long_name"), { read_error: noRange("long_name", 281) }) &&
        same(g(reads, "no_range"), {
          read_error: "Excel gave no answer for the range",
        }),
      pick(reads, ["long_name", "no_range"]),
    );
    yield* check(
      "a stand-in name whose range Excel gives on the second ask reads",
      g(read("late_range"), "value") === 5,
      g(reads, "late_range"),
    );
    const shortened = pick(reads, ["cut_to_one", "cut_short", "no_text"]);
    yield* check(
      "a stand-in name whose text lists more rectangles than Excel's range has fails the read with the count its text lists, " +
        "and one whose text Excel refused is a refused read",
      same(shortened, {
        cut_to_one: {
          read_error:
            "range has 40 rectangles; read each rectangle by its own REF",
        },
        cut_short: {
          read_error:
            "range has 40 rectangles; read each rectangle by its own REF",
        },
        no_text: {
          read_error: "Excel gave no answer for the text of the name no_text",
        },
      }),
      shortened,
    );
    const commaNames = [
      "in_quotes",
      "doubled_in_quotes",
      "in_parentheses",
      "in_string",
      "nested_columns",
      "escaped_column",
      "parenthesis_in_quotes",
      "apostrophe_in_column",
      "after_parentheses",
    ];
    const commas = pick(reads, commaNames);
    yield* check(
      "a stand-in name's text counts no comma inside a quoted sheet name, a function's parentheses, a string or a table's brackets as a union, " +
        "and counts the union after a parenthesis in quotes, an apostrophe in brackets or a function's parentheses",
      commaNames
        .slice(0, 6)
        .every((name) => g(or(commas[name], {}), "value") === 5) &&
        commaNames
          .slice(6)
          .every((name) => same(commas[name], { read_error: TWO_RECTANGLES })),
      commas,
    );
    const sets = or(g(guard, "sets"), {});
    yield* check(
      "--set through a stand-in name whose text lists several rectangles ends the job, where Excel gave one cell for it",
      same(sets, {
        healthy_cell: "cells: 1",
        cut_to_one: "set target cut_to_one is not one cell",
        two_areas: "set target two_areas is not one cell",
      }),
      sets,
    );

    yield* check(
      "a job takes a process for its Excel after the quit only by its ID, name and start time",
      same(g(guard, "own_excel"), [1]),
      g(guard, "own_excel"),
    );
    yield* check(
      "a job reports an Excel it stopped after the quit as killed, and a stop that Windows refused by its error",
      same(g(guard, "stops"), {
        stopped: { killed_after_quit: true },
        refused: { stop_error: "the stand-in stop was refused" },
      }),
      g(guard, "stops"),
    );

    const scan = (name: string) =>
      pick(gd(scans, name, {}), ["found", "unscanned"]);
    // The sheets a stand-in scan could not tell for, and the first one's reason.
    const named = (name: string) => {
      const found = list(or(g(gd(scans, name, {}), "unscanned"), []));
      return [
        found.map((item) => g(item, "sheet") ?? null),
        found.length > 0 ? text(or(g(found[0], "reason"), "")) : "",
      ] as const;
    };
    const clean = { found: [], unscanned: [] };
    yield* check(
      "the error scan of stand-in sheets lists cells, or none",
      same(scan("finds_cells"), { found: ["'S'!A1:A2"], unscanned: [] }) &&
        same(scan("no_error_cells"), clean) &&
        same(scan("typed_only"), clean) &&
        same(scan("several_sheets"), {
          found: ["'Open'!A1:A2", "'Other'!A1"],
          unscanned: [],
        }),
      scans,
    );
    yield* check(
      "the error scan asks one question of a sheet with no error value",
      same(g(gd(scans, "no_error_cells", {}), "asked"), [1]),
      g(scans, "no_error_cells"),
    );
    yield* check(
      "the error scan of stand-in sheets lists spilled errors, and no typed-in one beside them",
      same(scan("spilled"), { found: ["'Spill'!C1,A2:A3"], unscanned: [] }) &&
        same(scan("spilled_only"), {
          found: ["'Spill'!B4:B5"],
          unscanned: [],
        }) &&
        same(scan("typed_beside_spilled"), {
          found: ["'Mix'!A2,A4,C7:C9"],
          unscanned: [],
        }),
      pick(scans, ["spilled", "spilled_only", "typed_beside_spilled"]),
    );
    yield* check(
      "the error scan of stand-in sheets lists a long list whole, in reading order, under a sheet name with a doubled apostrophe",
      same(k(scan("long_list"), "found"), [
        `'Many'!${MANY.map(([row, column]) => `${columnLetter(column)}${String(row)}`).join(",")}`,
      ]) &&
        same(k(scan("reading_order"), "found"), ["'Block'!B2:D4,F2:F4,B6"]) &&
        same(k(scan("apostrophe"), "found"), ["'It''s'!B2"]),
      pick(scans, ["long_list", "reading_order", "apostrophe"]),
    );
    const quoted = or(g(guard, "quoted"), {});
    const again = or(g(guard, "quoted_again"), {});
    const addresses: Record<string, string> = {
      "'It''s'!B2": "'It''s'!$B$2",
      "'O''Neil''s'!C7": "'O''Neil''s'!$C$7",
      "'My sheet'!A1": "'My sheet'!$A$1",
      "S!A1": "'S'!$A$1",
      "'Økonomi'!A1": "'Økonomi'!$A$1",
      "Økonomi!B3": "'Økonomi'!$B$3",
      "Data_1!A1": "'Data_1'!$A$1",
      "Café!A2": "'Café'!$A$2",
      "'My sheet'!T[Owner''s share]": "'My sheet'!T[Owner''s share]",
      "S!T['#Items]": "'S'!T['#Items]",
    };
    const q = (ref: string) => gd(quoted, ref, {});
    yield* check(
      "a stand-in sheet named in quotes reads, with each doubled apostrophe in its name as one, and so do one with a letter outside A to Z, " +
        "quoted or not, unquoted ones with a digit and an underscore or with an accent as a combining mark, and a table column with an apostrophe in its name",
      truthy(quoted) &&
        Object.keys(addresses).every((ref) => g(q(ref), "value") === 5),
      quoted,
    );
    const expectedAgain = new Set([
      ...Object.values(addresses),
      "'Økonomi'!$B$2",
      "'Økonomi'!$FY$2024",
    ]);
    const againKeys = Predicate.isObject(again) ? Object.keys(again) : [];
    yield* check(
      "a stand-in read's address doubles an apostrophe in the sheet name, and reads back",
      Object.entries(addresses).every(
        ([ref, address]) =>
          g(q(ref), "address") === address &&
          g(gd(again, address, {}), "address") === address,
      ) &&
        againKeys.length === expectedAgain.size &&
        againKeys.every((key) => expectedAgain.has(key)),
      { quoted, quoted_again: again },
    );
    const undoubled = [
      "'It's'!B2",
      "'O'Neil''s'!C7",
      "'It''s!B2",
      "'A'!B'C'!D1",
    ];
    yield* check(
      "an undoubled apostrophe in a quoted stand-in sheet name is an error that says to double it",
      truthy(quoted) &&
        undoubled.every((ref) =>
          text(gd(q(ref), "read_error", "")).includes(UNDOUBLED),
        ),
      pick(quoted, undoubled),
    );
    const scoped = [
      "Økonomi!Elsewhere",
      "Økonomi!FY2024",
      "Økonomi!LocalConst",
      "Økonomi!Cut",
    ] as const;
    yield* check(
      "a stand-in reference whose unquoted sheet name holds a letter outside A to Z is looked up as a name first, as before the change, " +
        "so a name scoped to that sheet reads where its cell lies on another sheet and where it is spelt as a cell's address",
      g(q(scoped[0]), "value") === 5 &&
        g(q(scoped[0]), "address") === "'S'!$A$1" &&
        g(q(scoped[1]), "address") === "'Økonomi'!$B$2",
      pick(quoted, scoped.slice(0, 2)),
    );
    yield* check(
      "a stand-in name scoped to such a sheet, with a text and no range, is an error that says so",
      same(g(quoted, scoped[2]), { read_error: noRange(scoped[2], 2) }),
      g(quoted, scoped[2]),
    );
    yield* check(
      "a stand-in name scoped to such a sheet whose text lists two rectangles fails the read with that count, where Excel gave one cell for it",
      same(g(quoted, scoped[3]), { read_error: TWO_RECTANGLES }),
      g(quoted, scoped[3]),
    );
    const alone = ["'Økonomi'!Elsewhere", "S!Elsewhere", "S!Nowhere"];
    yield* check(
      "a stand-in sheet named in quotes or in A to Z is asked alone, as before the change, so a cell's address reads as the cell " +
        "and a name whose cell lies on another sheet fails with the sheet's error",
      g(q("'Økonomi'!FY2024"), "address") === "'Økonomi'!$FY$2024" &&
        alone.every((ref) =>
          text(gd(q(ref), "read_error", "")).endsWith(
            `has no range ${ref.split("!")[1] ?? ""}"`,
          ),
        ) &&
        same(g(guard, "name_lookups"), [
          "Økonomi!B3",
          "Café!A2",
          ...scoped,
          "My sheet!A1",
          "My-sheet!A1",
        ]),
      {
        ...pick(quoted, ["'Økonomi'!FY2024", ...alone]),
        name_lookups: g(guard, "name_lookups") ?? null,
      },
    );
    const refused = or(g(guard, "refused_lookups"), {});
    yield* check(
      "a stand-in name lookup that Excel refused is an error, and the read does not go on to the sheet",
      text(g(gd(refused, "rejected", {}), "read_error")).includes("refused") &&
        same(g(refused, "no_name"), {
          read_error: "Excel gave no answer for the range",
        }) &&
        same(g(refused, "no_names"), {
          read_error: "Excel gave no answer for the names",
        }),
      refused,
    );
    const broken = or(g(guard, "failed_lookups"), {});
    const brokenKeys = Predicate.isObject(broken) ? Object.keys(broken) : [];
    yield* check(
      "a stand-in name lookup that fails with an error other than a missing name's is an error, and the read does not go on to the sheet",
      same(brokenKeys, ["0x800AC472", "0x800706BA", "0x80010105", "other"]) &&
        brokenKeys.every((key) =>
          same(
            Object.keys(
              Predicate.isObject(g(broken, key)) ? (g(broken, key) ?? {}) : {},
            ),
            ["read_error"],
          ),
        ) &&
        brokenKeys
          .slice(0, 3)
          .every((code) =>
            text(g(g(broken, code), "read_error")).includes(
              `the stand-in lookup failed with ${code}`,
            ),
          ) &&
        text(g(g(broken, "other"), "read_error")).includes(
          "the stand-in lookup broke",
        ),
      broken,
    );
    yield* check(
      "an unquoted stand-in sheet name with a space or a hyphen is taken for a workbook name",
      ["My sheet!A1", "My-sheet!A1"].every((ref) =>
        text(gd(q(ref), "read_error", "")).includes("has no name"),
      ),
      pick(quoted, ["My sheet!A1", "My-sheet!A1"]),
    );
    // What a question costs is part of the answer: a scan that read every piece would pass the limit on such sheets.
    yield* check(
      "the error scan of stand-in sheets finds cells far apart, a column and a row of errors within a few questions",
      same(scan("far_apart"), {
        found: ["'Far'!A1,ZZ900000"],
        unscanned: [],
      }) &&
        same(scan("column_of_errors"), {
          found: ["'Column'!C1:C40000"],
          unscanned: [],
        }) &&
        same(scan("row_of_errors"), {
          found: ["'Row'!A20001:KN20001"],
          unscanned: [],
        }) &&
        ["far_apart", "column_of_errors", "row_of_errors"].every((name) => {
          const asked = Number(
            list(or(g(gd(scans, name, {}), "asked"), [0]))[0],
          );
          return asked > 0 && asked <= 150;
        }),
      pick(scans, ["far_apart", "column_of_errors", "row_of_errors"]),
    );
    const reasons: Record<string, readonly [ReadonlyArray<string>, string]> = {
      over_the_limit: [
        ["Wide"],
        "its error values are spread over too many cells to list: the scan reads at most 30000 cells of one sheet",
      ],
      any_is_an_error: [
        ["Old"],
        "Excel could not say whether A1:B3 holds an error value: ISERROR(SUM(A1:B3)) came back as code 2029",
      ],
      any_is_no_boolean: [
        ["Odd"],
        "Excel could not say whether A1:B3 holds an error value: ISERROR(SUM(A1:B3)) came back as 1",
      ],
      any_throws: [["Odd"], 'protected sheet."'],
      cells_are_an_error: [
        ["Old"],
        "Excel could not say which cells of A1:B3 hold error values: ISERROR(A1:B3)*(1+ISFORMULA(A1:B3)) came back as code 2029",
      ],
      cells_throw: [["Odd"], 'protected sheet."'],
      too_few_cells: [
        ["Odd"],
        "Excel could not say which cells of A1:B3 hold error values: 3 answers for 6 cells",
      ],
      one_cell_is_odd: [
        ["Odd"],
        "Excel could not say which cells of A1:B3 hold error values: one answer is '3'",
      ],
      one_cell_is_an_error: [
        ["Odd"],
        "Excel could not say which cells of A1:B3 hold error values: one answer is '-2146826259'",
      ],
      one_cell_is_missing: [
        ["Odd"],
        "Excel could not say which cells of A1:B3 hold error values: one answer is ''",
      ],
      spill_is_odd: [["Odd"], "Excel could not say whether A2 is spilled"],
    };
    const wrong = Object.fromEntries(
      Object.entries(reasons)
        .filter(([name, [sheets, reason]]) => {
          const [found, why] = named(name);
          return (
            !same(found, sheets) ||
            !why.endsWith(reason) ||
            !same(
              g(gd(scans, name, {}), "found"),
              name === "over_the_limit" ? ["'Small'!A1"] : [],
            )
          );
        })
        .map(([name]) => [name, g(scans, name) ?? null]),
    );
    yield* check(
      "an error scan that could not tell for a sheet names it with the reason, and lists no cell of it",
      truthy(scans) && Object.keys(wrong).length === 0,
      Object.keys(wrong).length > 0 ? wrong : scans,
    );
    const refusals = [
      "no_sheets",
      "no_name",
      "no_used_range",
      "no_first_row",
      "no_rows",
      "no_columns",
      "no_row_count",
      "no_column_count",
      "no_any",
      "refused_any",
      "no_cells",
      "refused_cells",
      "no_range",
      "refused_range",
      "no_spill",
    ];
    silent = refusals.filter((name) => !has(gd(scans, name, {}), "scan_error"));
    yield* check(
      "an error scan that Excel refused is an error, not an empty list",
      truthy(scans) && silent.length === 0,
      silent.length > 0 ? pick(scans, silent) : scans,
    );
    const failed = fromPlain({
      ok: false,
      error: "Excel stopped",
      base: { A: { read_error: "no such name" }, B: { value: 1 } },
    });
    const whole = fromPlain({
      ok: true,
      error: null,
      base: { B: { value: 1 } },
      errors_unscanned: [],
    });
    if (failed instanceof Map && whole instanceof Map) {
      settle(failed);
      settle(whole);
    }
    const failedPlain = toPlain(failed);
    const wholePlain = toPlain(whole);
    yield* check(
      "a job that Excel stopped keeps its error beside its failed reads, and a whole result stays whole",
      g(failedPlain, "error") ===
        "Excel stopped; 1 of 2 reads failed; the first is A at open: no such name" &&
        g(failedPlain, "ok") === false &&
        same(wholePlain, {
          ok: true,
          error: null,
          base: { B: { value: 1 } },
          errors_unscanned: [],
        }),
      [failedPlain, wholePlain],
    );
    const complaint = path.join(evidence, "no-value.stderr");
    const complained = isFile(complaint)
      ? new TextDecoder().decode(fs.readFileSync(complaint))
      : null;
    yield* check(
      "a job's stderr is kept in the evidence folder",
      turnedAway === 2 &&
        complained !== null &&
        complained.includes("--set needs REF=VALUE, not Growth"),
      { exit: turnedAway, stderr: complained },
    );
    yield* check(
      "a process that started after its ID was written is not stopped",
      text(gd(or(spared, {}), "outcome", "")).startsWith(
        "gone; the ID now belongs to a process started",
      ) && sparedAlive,
      spared,
    );
    yield* check(
      "a process that wrote its own ID is stopped",
      g(or(stopped, {}), "outcome") === "stopped",
      stopped,
    );
    const cuts: ReadonlyArray<
      readonly [string, readonly [string, string] | null]
    > = [
      ["Growth=0.1", ["Growth", "0.1"]],
      ["Growth==0.1", ["Growth", "=0.1"]],
      ["Model!B2=a=b", ["Model!B2", "a=b"]],
      ["'a=b'!$A$1=5", ["'a=b'!$A$1", "5"]],
      ["'a=b'!A1==0.1", ["'a=b'!A1", "=0.1"]],
      ["'It''s=1'!B2=x=y", ["'It''s=1'!B2", "x=y"]],
      ["'=='!A1=", ["'=='!A1", ""]],
      ["'It's'!A1=5", ["'It's'!A1", "5"]],
      ["'a=b!A1=5", ["'a", "b!A1=5"]],
      ["Model!B2='a=b'!A1", ["Model!B2", "'a=b'!A1"]],
      ["'a=b'!A1", null],
      ["Growth", null],
      ["S!T[a=b]=5", ["S!T[a", "b]=5"]],
      ["'My sheet'!T[a=b]=5", ["'My sheet'!T[a", "b]=5"]],
      ["'a=b'!A1=='c=d'!B2", ["'a=b'!A1", "='c=d'!B2"]],
    ];
    const cut = Object.fromEntries(
      cuts.map(([item]) => [item, splitSet(item) ?? null]),
    );
    yield* check(
      "--set REF=VALUE is cut at the first = after a quoted sheet name, and at the first = of a REF without one, which falls inside a table column's " +
        "name that holds =",
      same(cut, Object.fromEntries(cuts)),
      cut,
    );
  });

const crashLogCases = (checks: Checks, self: string, evidence: string) =>
  Effect.gen(function* () {
    const { check } = checks;
    const stdio = yield* Stdio;
    const ahead = excelCrashes(
      Math.floor((yield* Clock.currentTimeMillis) + 3_600_000),
    );
    yield* stdio.err(ahead.stderr);
    yield* check(
      "the crash check reads Windows' log and finds no Excel crash in the time ahead",
      ahead.crashes !== null && ahead.crashes.size === 0,
      ahead.crashes,
    );
    const missing = excelCrashes(0, "xlcom-no-such-log");
    yield* check(
      "the crash check fails when Windows' log gives no answer",
      missing.crashes === null,
    );
    yield* check(
      "the crash check keeps Windows' error",
      missing.stderr.includes("xlcom-no-such-log"),
      missing.stderr,
    );
    const parsed = [
      parseCrashes(
        0,
        "crash 12 combase.dll\nnote 14 other\ncrash 13 Some Module.dll\nread\n",
      ),
      parseCrashes(0, "crash 12 combase.dll\n"),
      parseCrashes(1, "crash 12 combase.dll\nread\n"),
      parseCrashes(0, ""),
    ];
    yield* check(
      "the crash check takes each crash the log printed, and no answer from a read that did not finish",
      same(parsed, [
        new Map([
          [12, "combase.dll"],
          [13, "Some Module.dll"],
        ]),
        null,
        null,
        null,
      ]),
      parsed,
    );
    const rejected = run([...bunScript(self), "--no-excel"], {
      cwd: evidence,
      env: { PATH: "" },
      timeout: 60,
    });
    yield* check(
      "a missing evidence directory prints usage and starts no suite",
      rejected.status !== 0 &&
        rejected.stderr.startsWith(USAGE.trim()) &&
        !fs.existsSync(path.join(evidence, "--no-excel")),
      rejected.stderr,
    );
    const standIn = path.join(evidence, "crash-check");
    fs.mkdirSync(standIn);
    writeText(
      path.join(standIn, "kept.json"),
      `\uFEFF${JSON.stringify({ ok: true, excel: { pid: 4242 } })}`,
    );
    writeText(
      path.join(standIn, "failed.json"),
      JSON.stringify({ ok: false, excel: { pid: 4343 }, error: "x" }),
    );
    writeText(
      path.join(standIn, "no-excel.json"),
      JSON.stringify({ ok: false, excel: null }),
    );
    writeText(
      path.join(standIn, "helper.json"),
      JSON.stringify({ bound: true, excel_pid: 4444 }),
    );
    writeText(path.join(standIn, "list.json"), "[1, 2]");
    writeText(path.join(standIn, "torn.json"), '{"excel": {"pid": 45');
    writeText(
      path.join(standIn, "text.json"),
      JSON.stringify({ excel: { pid: "4646" } }),
    );
    writeText(
      path.join(standIn, "stopped.json"),
      JSON.stringify({
        runner: {
          stopped: [
            { program: "EXCEL", pid: 4545 },
            { program: "powershell", pid: 4646 },
            { program: "EXCEL", pid: "4747" },
          ],
        },
      }),
    );
    const found = jobExcels(standIn);
    yield* check(
      "the crash check takes each job result's Excel and nothing else",
      same(
        found,
        new Map([
          [4242, "kept"],
          [4343, "failed"],
          [4545, "stopped"],
        ]),
      ),
      found,
    );
    yield* check(
      "the crash check catches an Excel recorded only by the runner, without counting PowerShell",
      same(crashedJobs(new Map([[4545, "combase.dll"]]), found), {
        stopped: "combase.dll",
      }) && crashedJobs(new Map([[4646, "combase.dll"]]), found) === null,
      found,
    );
    const verdicts = [
      crashedJobs(null, found),
      crashedJobs(new Map(), new Map()),
      crashedJobs(
        new Map([
          [4343, "combase.dll"],
          [9, "x"],
        ]),
        found,
      ),
      crashedJobs(new Map([[9, "combase.dll"]]), found),
      crashedJobs(new Map(), found),
    ];
    yield* check(
      "the crash check fails on a crashed job's Excel, on a log with no answer and on no job, and on nothing else",
      same(verdicts, [
        "the log gave no answer",
        "no job recorded its Excel",
        { failed: "combase.dll" },
        null,
        null,
      ]),
      verdicts,
    );
  });

// Runs the suite. `here` is the folder that holds excel.mjs and the PowerShell scripts, and `self` this script. A test
// gives cases of its own in place of those that need a real Excel.
export const main = (
  argv: ReadonlyArray<string>,
  here: string,
  self: string,
  throughExcel: typeof excelCases = excelCases,
) =>
  Effect.gen(function* () {
    const stdio = yield* Stdio;
    const [evidenceArgument = "", ...rest] = argv;
    if (
      argv.length < 1 ||
      argv.length > 2 ||
      !(rest.length === 0 || rest[0] === "--no-excel") ||
      evidenceArgument.startsWith("-")
    ) {
      yield* stdio.err(`${USAGE}\n`);
      return 1;
    }
    const full = argv.length === 1;
    const checks = makeChecks(stdio);
    const tag = crypto.randomBytes(4).toString("hex");
    const who = `excel-com-wsl test_fixtures.mjs ${tag}`;
    const claim = yield* desktopClaim(who);
    const suite: Suite = {
      tag,
      keepClaim: claim.take.pipe(
        Effect.asVoid,
        Effect.mapError(
          (error) =>
            new SuiteExit({
              message: Predicate.isTagged(error, "ClaimConflictError")
                ? `${PROG}: stopped before the next job: this run lost the ${DESKTOP} claim, which ${error.holder.who} now holds until ${error.holder.until}`
                : `${PROG}: stopped before the next job: the ${DESKTOP} claim could not be renewed: ${error.message}`,
            }),
        ),
      ),
      job: undefined,
    };
    let unsure: ReadonlyArray<string> = [];
    const cases = Effect.gen(function* () {
      const evidence = path.resolve(evidenceArgument);
      fs.mkdirSync(path.dirname(evidence), { recursive: true });
      fs.mkdirSync(evidence);
      const { temp, tempWin } = windowsTemp();
      const known = comExcels().excels ?? [];
      const startedMs = yield* Clock.currentTimeMillis;
      yield* Effect.gen(function* () {
        if (full) {
          yield* throughExcel(checks, here, evidence, temp, tempWin, suite);
        }
        yield* standInCases(checks, here, evidence, temp, tempWin, suite);
        yield* officeLogCases(checks, here, evidence, temp, tempWin, suite);
        yield* crashLogCases(checks, self, evidence);
        const jobs = jobExcels(evidence);
        const { excels, stderr } = comExcels();
        yield* stdio.err(stderr);
        if (full) {
          const crashes = excelCrashes(startedMs);
          yield* stdio.err(crashes.stderr);
          const why = crashedJobs(crashes.crashes, jobs);
          yield* checks.check("no job's Excel crashed", why === null, why);
        }
        const others = (excels ?? []).filter(
          (pid) => !known.includes(pid) && !jobs.has(pid),
        );
        if (others.length > 0) {
          yield* checks.note(
            `NOTE  COM started an Excel during this run that no job of the run recorded, process ${others.join(", ")}`,
          );
        }
        const left = leftExcels(excels, jobs);
        yield* checks.check(
          "no Excel process of this run left behind",
          left === null,
          left,
        );
        const folders = jobFolders(temp, suite);
        yield* checks.check(
          "no job folder of this run left behind",
          folders.length === 0,
          folders,
        );
        const helpers = glob(temp, `xlbusy-${tag}-`);
        yield* checks.check(
          "no helper folder of this run left behind",
          helpers.length === 0,
          helpers,
        );
      }).pipe(
        Effect.ensuring(
          Effect.map(endJobs(suite, evidence, temp, tempWin), (names) => {
            unsure = names;
          }),
        ),
      );
      yield* stdio.out(`${String(checks.failures())} failed\n`);
      return checks.failures() > 0 ? 1 : 0;
    }).pipe(
      Effect.catch((stopped) =>
        Effect.as(stdio.err(`${stopped.message}\n`), 1),
      ),
    );
    if (!full) {
      return yield* cases;
    }
    const giveBack = Effect.suspend(() =>
      unsure.length > 0
        ? stdio.err(
            `${PROG}: the Excel of ${unsure.join(", ")} may still run, so ${who} keeps the ${DESKTOP} claim until it runs out within half an hour\n`,
          )
        : claim.release.pipe(
            Effect.asVoid,
            Effect.catchTag("ClaimConflictError", ({ holder }) =>
              stdio.err(
                `${PROG}: this run lost the ${DESKTOP} claim, which ${holder.who} now holds\n`,
              ),
            ),
            Effect.catch((error) =>
              stdio.err(
                `${PROG}: the ${DESKTOP} claim of ${who} could not be released and runs out within half an hour: ${error.message}\n`,
              ),
            ),
          ),
    );
    return yield* Effect.acquireUseRelease(
      claim.take,
      () => cases,
      () => giveBack,
    ).pipe(
      Effect.catchTag("ClaimConflictError", ({ holder }) =>
        Effect.as(
          stdio.err(
            `${PROG}: no Excel was started, because ${holder.who} holds the ${DESKTOP} claim until ${holder.until}: ${holder.note ?? ""} · wait for its release, or use --no-excel, which needs no claim. Release a claim of your own first, because a run takes its own.\n`,
          ),
          3,
        ),
      ),
      Effect.catch((error) =>
        Effect.as(
          stdio.err(
            `${PROG}: no Excel was started, because the ${DESKTOP} claim could not be taken: ${error.message}\n`,
          ),
          1,
        ),
      ),
    );
  }).pipe(interruptOnStopSignals, Effect.provide(HostInfo.layer));

if (import.meta.main) {
  runScript(
    main(process.argv.slice(2), import.meta.dir, import.meta.path).pipe(
      Effect.provide(Processes.layer),
    ),
  );
}
