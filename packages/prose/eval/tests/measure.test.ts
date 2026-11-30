// Check measure.ts against fixture pages with known values. Needs agent-browser and Chrome.
//
// Run from the repository root: bun --no-env-file test packages/prose/eval/tests
import { afterAll, beforeAll, describe, expect, spyOn, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { Effect } from "effect";
import { main } from "../measure.ts";

// Three regions on white: #808080 drawn as black at half opacity, #767676 and black. The group scales by 2, so the
// 0.5 outlines render 1 px wide, and so does the 1 px non-scaling outline.
const MAP = `<!doctype html><body style="margin:0">
<svg width="300" height="150"><rect width="300" height="150" fill="#ffffff"/>
<g transform="scale(2)" stroke="#767676">
<path d="M0 0h40v40h-40z" fill="#000000" fill-opacity="0.5" stroke-width="0.5"/>
<path d="M50 0h40v40h-40z" fill="#767676" stroke-width="0.5"/>
<path d="M100 0h40v40h-40z" fill="#000000" stroke-width="1" vector-effect="non-scaling-stroke"/>
</g></svg></body>`;
// 14 px body text, and SVG text at 10 and 5 user units in a viewBox drawn at twice its size: 20 px and 10 px.
const TEXT = `<!doctype html><body style="margin:0"><p style="font-size:14px">Body</p>
<svg width="200" height="100" viewBox="0 0 100 50"><text x="5" y="15" font-size="10">Big</text>
<text x="5" y="40" font-size="5">Tiny</text></svg></body>`;
const WIDE = `<!doctype html><body style="margin:0"><div style="width:600px;height:20px"></div></body>`;

describe.skipIf(Bun.which("agent-browser") === null)("measure", () => {
  let temp = "";
  let rows: Array<Array<string>> = [];
  let blinded: Array<Array<string>> = [];

  beforeAll(async () => {
    temp = fs.mkdtempSync(path.join(os.tmpdir(), "prose-measure-"));
    const work = temp;
    // The same pages as a run and as a blinded copy, whose workspace is files/.
    const blindedSeat = path.join(work, "judge/r1/task/A");
    for (const [seat, folder] of [
      [path.join(work, "runs/fixture/task/seat"), "workspace"],
      [blindedSeat, "files"],
    ] as const) {
      fs.mkdirSync(path.join(seat, folder), { recursive: true });
      fs.writeFileSync(path.join(seat, "meta.json"), "{}");
      fs.writeFileSync(path.join(seat, "inputs.json"), "{}");
      for (const [name, page] of [
        ["map.html", MAP],
        ["text.html", TEXT],
        ["wide.html", WIDE],
      ] as const) {
        fs.writeFileSync(path.join(seat, folder, name), page);
      }
    }
    const out = path.join(work, "measure.md");
    const argv = [
      "--work",
      work,
      "--map",
      "--out",
      out,
      "fixture",
      path.dirname(blindedSeat),
    ];
    const print = spyOn(process.stdout, "write").mockImplementation(() => true);
    try {
      await Effect.runPromise(
        main(argv, { vars: {}, home: os.homedir(), columns: 80 }),
      );
    } finally {
      print.mockRestore();
    }
    const all = fs
      .readFileSync(out, "utf8")
      .split("\n")
      .filter((line) => line.startsWith("| "))
      .map((line) => line.split(" | "));
    rows = all.filter((r) => r[0] === "| fixture/task/seat");
    blinded = all.filter((r) => r[0] === "| r1/task/A");
  }, 300_000);

  afterAll(() => {
    fs.rmSync(temp, { recursive: true, force: true });
  });

  const rowsFor = (page: string, cells: number) =>
    rows
      .filter((r) => r[1] === page && r.length === cells)
      .map((r) => r.slice(2));

  test("a blinded copy measures the same", () => {
    expect(blinded.map((r) => r.slice(1))).toEqual(rows.map((r) => r.slice(1)));
  });

  test("width flags a page wider than the phone", () => {
    expect(rowsFor("wide.html", 5)).toEqual([["600", "1366", "no |"]]);
    expect(rowsFor("map.html", 5)).toEqual([["390", "1366", "yes |"]]);
  });

  test("text is scaled by its screen transform", () => {
    expect(rowsFor("text.html", 6)).toEqual(
      ["390", "1366"].map((w) => [w, "10", "1/3", "10px Tiny |"]),
    );
  });

  test("map blends fills and scales outlines", () => {
    const cells = [
      "#ffffff",
      "#808080 ×1 3.95, #767676 ×1 4.54, #000000 ×1 21.00",
      "#767676 1px ×3 4.54",
      "0.60 |",
    ];
    expect(rowsFor("map.html", 7)).toEqual(
      ["390", "1366"].map((w) => [w, ...cells]),
    );
  });
});
