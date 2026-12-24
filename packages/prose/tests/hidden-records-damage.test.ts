import { expect, test } from "bun:test";
import { damage, FAULTS, randomFrom } from "../records/scripts/damage.ts";
import { pdf, stream, zip } from "./hidden-records-files.ts";
import { clean, fixture, refused } from "./hidden-records-module.ts";

const PLAIN_PDF = pdf(
  {
    1: "<</Type/Catalog/Pages 2 0 R/Metadata 5 0 R>>",
    2: "<</Type/Pages/Kids[3 0 R]/Count 1>>",
    3: "<</Type/Page/Parent 2 0 R/MediaBox[0 0 9 9]/Contents 4 0 R>>",
    4: stream("", "0 0 5 5 re f"),
    5: stream("/Subtype/XML", "<xmp:CreatorTool>Writer</xmp:CreatorTool>"),
    6: "<</Title(Report)/Author(Ann)>>",
  },
  "/Root 1 0 R/Info 6 0 R",
);

// The same damage in every run. `packages/prose/records/scripts/fuzz.ts` looks further, for as long as it is told to.
test.each([
  ["PNG", fixture("remote-manifest.png")],
  ["JPEG", fixture("credentials.jpg")],
  ["WebP", fixture("xmp.webp")],
  ["DOCX", fixture("word.docx")],
  ["PPTX", fixture("slides.pptx")],
  ["XLSX", fixture("workbook.xlsx")],
  ["PDF", PLAIN_PDF],
])(
  "a damaged %s is cleaned or left alone, and never stops the module",
  async (_name, whole) => {
    const random = randomFrom(1);
    let cleaned = 0;
    for (let trial = 0; trial < 100; trial += 1) {
      const file = damage(whole, random);
      const code = await clean(file).then(
        () => undefined,
        async () => (await refused(file)).split(":")[0] ?? "",
      );
      if (code === undefined) cleaned += 1;
      expect(
        FAULTS.has(code ?? ""),
        `trial ${String(trial)}: ${code ?? ""}`,
      ).toBe(false);
    }
    // When the first check refuses nearly every file, the damage never reaches the readers behind it.
    expect(cleaned).toBeGreaterThan(15);
    expect(cleaned).toBeLessThan(85);
  },
);

// Files that are built to keep the module busy

const TYPE = "application/vnd.openxmlformats-officedocument";
const RELATION =
  "http://schemas.openxmlformats.org/officeDocument/2006/relationships";
const repeat = (count: number, item: (at: number) => string) =>
  Array.from({ length: count }, (_, at) => item(at)).join("");
/** A document with one more part beside its text. */
const document = (body: string, type: string, part: string, links = "") =>
  zip({
    "[Content_Types].xml": `<Types><Override PartName="/word/document.xml" ContentType="${TYPE}.wordprocessingml.document.main+xml"/><Override PartName="/word/part.xml" ContentType="${TYPE}.${type}+xml"/></Types>`,
    "_rels/.rels": `<Relationships><Relationship Id="rId1" Type="${RELATION}/officeDocument" Target="word/document.xml"/></Relationships>`,
    "word/_rels/document.xml.rels": `<Relationships>${links}</Relationships>`,
    "word/document.xml": `<w:document>${body}</w:document>`,
    "word/part.xml": part,
  });
const pages = (count: number, page: string, notes: string) =>
  pdf({
    1: "<</Type/Catalog/Pages 2 0 R>>",
    2: `<</Type/Pages/Kids[${repeat(count, (at) => `${String(at + 9)} 0 R `)}]/MediaBox[0 0 9 9]>>`,
    3: notes,
    4: "<</Type/Annot/Subtype/Text/Contents(Page)>>",
    ...Object.fromEntries(
      Array.from({ length: count }, (_, at) => [at + 9, page]),
    ),
  });

/** A deck with one chart and the workbooks behind it, each with these rows. */
const charted = (
  formulas: string,
  books: ReadonlyArray<string>,
  names = "",
) => {
  const kinds = `${TYPE}.spreadsheetml.sheet`;
  const types = (...overrides: ReadonlyArray<string>) =>
    `<Types><Default Extension="xlsx" ContentType="${kinds}"/>${overrides.map((one) => one.replace(/^(\S+) (\S+)$/u, `<Override PartName="/$1" ContentType="${TYPE}.$2+xml"/>`)).join("")}</Types>`;
  const links = (...all: ReadonlyArray<string>) =>
    `<Relationships>${all.map((one, at) => one.replace(/^(\S+) (\S+)$/u, `<Relationship Id="rId${String(at + 1)}" Type="${RELATION}/$1" Target="/$2"/>`)).join("")}</Relationships>`;
  const book = (rows: string) =>
    zip({
      "[Content_Types].xml": types(
        "xl/workbook.xml spreadsheetml.sheet.main",
        "xl/worksheets/sheet1.xml spreadsheetml.worksheet",
      ),
      "_rels/.rels": links("officeDocument xl/workbook.xml"),
      "xl/_rels/workbook.xml.rels": links("worksheet xl/worksheets/sheet1.xml"),
      "xl/workbook.xml": `<workbook><sheet name="Sheet1" r:id="rId1"/>${names}</workbook>`,
      "xl/worksheets/sheet1.xml": `<worksheet><sheetData>${rows}</sheetData></worksheet>`,
    });
  const name = (at: number) => `ppt/embeddings/sheet${String(at)}.xlsx`;
  return zip({
    "[Content_Types].xml": types(
      "ppt/presentation.xml presentationml.presentation.main",
      "ppt/charts/chart1.xml drawingml.chart",
    ),
    "_rels/.rels": links("officeDocument ppt/presentation.xml"),
    "ppt/_rels/presentation.xml.rels": links("other ppt/charts/chart1.xml"),
    "ppt/presentation.xml": "<p:presentation/>",
    "ppt/charts/chart1.xml": `<c:chart>${formulas}${repeat(books.length, (at) => `<c:externalData r:id="rId${String(at + 1)}"/>`)}</c:chart>`,
    "ppt/charts/_rels/chart1.xml.rels": links(
      ...books.map((_, at) => `package ${name(at)}`),
    ),
    ...Object.fromEntries(books.map((rows, at) => [name(at), book(rows)])),
  });
};

const LONG: Readonly<Record<string, (count: number) => Uint8Array>> = {
  "headers that no page shows": (count) =>
    document(
      `<w:sectPr>${repeat(count, (at) => `<w:headerReference w:type="first" r:id="q${String(at)}"/>`)}</w:sectPr>`,
      "wordprocessingml.header",
      "<w:hdr/>",
      repeat(
        count,
        (at) =>
          `<Relationship Id="q${String(at)}" Type="${RELATION}/header" Target="part.xml"/>`,
      ),
    ),
  "styles, half of which hide their words": (count) =>
    document(
      repeat(
        count,
        (at) =>
          `<w:p><w:pPr><w:pStyle w:val="S${String(count - at)}"/></w:pPr></w:p>`,
      ),
      "wordprocessingml.styles",
      `<w:styles>${repeat(count, (at) => `<w:style w:styleId="S${String(at)}"><w:basedOn w:val="S${String(at % 1000)}"/>${at < count / 2 ? "<w:rPr><w:vanish/></w:rPr>" : ""}</w:style>`)}</w:styles>`,
    ),
  "values inside each other": (count) =>
    document(
      "",
      "drawingml.chart",
      `${repeat(5 * count, () => "<c:v>5")}${repeat(5 * count, () => "</c:v>")}`,
    ),
  "columns that stand between the cells": (count) =>
    document(
      "",
      "spreadsheetml.worksheet",
      `<worksheet><sheetData><row>${repeat(count, () => '<col min="1" max="16384" hidden="1"/><c/>')}</row></sheetData></worksheet>`,
    ),
  "ranges of a chart around each other": (count) =>
    charted(
      repeat(
        count,
        (at) =>
          `<c:f>Sheet1!$A$${String(at + 1)}:$XFD$${String(3 * count - at)}</c:f>`,
      ),
      [
        repeat(
          2 * count,
          (at) =>
            `<row r="${String(at + 1)}"><c r="A${String(at + 1)}"><v>5</v></c></row>`,
        ),
      ],
    ),
  "formulas of a chart with the same long name": (count) =>
    charted(
      repeat(count, () => "<c:f>Sheet1!Values</c:f>"),
      ['<row r="1"><c r="A1"><v>5</v></c></row>'],
      `<definedName name="Values">${repeat(count, () => "Sheet1!$A$1,")}</definedName>`,
    ),
  "workbooks behind the same chart": (count) =>
    charted(
      repeat(count / 2, () => "<c:f>Sheet1!$A$1</c:f>"),
      Array.from(
        { length: count / 16 },
        () => '<row r="1"><c r="A1"><v>5</v></c></row>',
      ),
    ),
  "pages with the same list of notes": (count) =>
    pages(
      count / 8,
      "<</Type/Page/Parent 2 0 R/Annots 3 0 R>>",
      `[${repeat(count / 8, () => "4 0 R ")}]`,
    ),
};

test.each(Object.entries(LONG))(
  "sixteen times as many %s take no more than about sixteen times as long",
  async (_name, build) => {
    const milliseconds = async (count: number) => {
      const file = build(count);
      const began = performance.now();
      await clean(file);
      return performance.now() - began;
    };
    const few = Math.max(await milliseconds(2000), await milliseconds(2000));
    // Looking at each one again for each other one would take 256 times as long.
    expect(await milliseconds(32_000)).toBeLessThan(60 * few);
  },
  90_000,
);

test("a PDF whose lists of pages all name each other is left alone", async () => {
  const file = pages(
    2500,
    "<</Type/Pages/Kids 3 0 R>>",
    `[${repeat(2500, (at) => `${String(at + 9)} 0 R `)}]`,
  );
  expect(await refused(file)).toBe(
    "UNSUPPORTED: The file holds objects that share very long lists, which this tool can't look into.",
  );
}, 60_000);

test.each([
  [
    "fonts share one long list of letters",
    (count: number) =>
      pdf({
        1: "<</Type/Catalog/Pages 2 0 R>>",
        2: `<</Type/Pages/Kids[]/Resources<</Font<<${repeat(count, (at) => `/F${String(at)} ${String(at + 9)} 0 R`)}>>>>>>`,
        3: `<<${repeat(count, (at) => `/a${String(at)} 5 0 R`)}>>`,
        ...Object.fromEntries(
          Array.from({ length: count }, (_, at) => [
            at + 9,
            "<</Type/Font/Subtype/Type3/Resources<<>>/CharProcs 3 0 R>>",
          ]),
        ),
      }),
  ],
  [
    "rules for layers share one long list",
    (count: number) =>
      pdf({
        1: "<</Type/Catalog/Pages 2 0 R/OCProperties<</D<</AS 3 0 R>>>>>>",
        2: "<</Type/Pages/Kids[]>>",
        3: `[${repeat(count, () => "4 0 R ")}]`,
        4: "<</Event/View/OCGs 5 0 R>>",
        5: `[${repeat(count, () => "6 0 R ")}]`,
        6: "<</Type/OCG/Name(Page)>>",
      }),
  ],
])(
  "a PDF whose %s is left alone",
  async (_name, build) => {
    expect(await refused(build(2500))).toBe(
      "UNSUPPORTED: The file holds objects that share very long lists, which this tool can't look into.",
    );
  },
  60_000,
);
