import { describe, expect, test } from "bun:test";
import {
  ARTIST,
  bytes,
  FRAME,
  HEADER,
  JFIF,
  jpeg,
  packedPdf,
  pdf,
  SCAN,
  segment,
  stream,
  tiff,
  version,
} from "./hidden-records-files.ts";
import { clean, fixture, found, refused } from "./hidden-records-module.ts";

const CATALOG = "<</Type/Catalog/Pages 2 0 R>>";
const PAGES = "<</Type/Pages/Kids[3 0 R]/Count 1>>";
const PAGE = "<</Type/Page/Parent 2 0 R/MediaBox[0 0 9 9]/Contents 4 0 R>>";
const CONTENTS = stream("", "0 0 5 5 re f");
const BASE = { 1: CATALOG, 2: PAGES, 3: PAGE, 4: CONTENTS };
const INFO =
  "<</Title(Report)/Author(Ann \\(B\\))/Creator<FEFF0043006F0064>/Trapped/True>>";
const xmp = (inside: string) =>
  stream(
    "/Type/Metadata/Subtype/XML",
    `<x:xmpmeta><rdf:RDF><rdf:Description>${inside}</rdf:Description></rdf:RDF></x:xmpmeta>`,
  );
const TOOL = "<xmp:CreatorTool>Writer</xmp:CreatorTool>";

const text = (file: Uint8Array) => Buffer.from(file).toString("latin1");
/** What the new file says, without its index. */
const after = async (file: Uint8Array) => {
  const result = text((await clean(file)).bytes);
  expect(result.startsWith(HEADER)).toBe(true);
  return result.slice(HEADER.length, result.lastIndexOf("xref\n0 1"));
};
const objects = (list: Readonly<Record<number, string | Uint8Array>>) =>
  Object.entries(list)
    .map(([number, body]) => `${number} 0 obj\n${text(bytes(body))}\nendobj\n`)
    .join("");

describe("a document's properties", () => {
  test.each([
    [
      "a table as its index",
      pdf({ ...BASE, 5: INFO }, "/Root 1 0 R/Info 5 0 R"),
    ],
    [
      "packed objects",
      version(
        packedPdf({ 1: CATALOG, 2: PAGES, 3: PAGE, 5: INFO }),
        { 4: CONTENTS },
        `/Root 1 0 R/Info 5 0 R/Prev ${text(packedPdf({ 1: CATALOG, 2: PAGES, 3: PAGE, 5: INFO })).lastIndexOf("7 0 obj")}`,
      ),
    ],
  ])(
    "go, except the title and what a printer needs, with %s",
    async (_name, file) => {
      const { report } = await clean(file);
      expect(report.records).toEqual([
        expect.objectContaining({
          kind: "document properties",
          fields: [
            { name: "Author", value: "Ann (B)" },
            { name: "Creator", value: "Cod" },
          ],
        }),
      ]);
      expect(report.kept).toEqual([{ what: "title", value: "Report" }]);
      expect(await after(file)).toBe(
        objects({ ...BASE, 5: "<</Title (Report)/Trapped /True>>" }),
      );
    },
  );

  test("leave no empty dictionary behind", async () => {
    const file = pdf(
      { ...BASE, 5: "<</Producer(Writer)>>" },
      "/Root 1 0 R/Info 5 0 R/ID[<01><02>]",
    );
    const { bytes: result } = await clean(file);
    expect(await after(file)).toBe(objects(BASE));
    expect(text(result)).toMatch(
      /trailer\n<<\/Size 5\/Root 1 0 R\/ID\[<([0-9a-f]{32})><\1>\]>>/u,
    );
  });
});

describe("XMP", () => {
  test.each(["/Metadata", "/Met#61data"])(
    "goes under the name %s",
    async (name) => {
      const file = pdf({
        ...BASE,
        1: `<</Type/Catalog${name} 5 0 R/Pages 2 0 R>>`,
        5: xmp(TOOL),
      });
      expect(await found(file)).toEqual(["XMP xmp:CreatorTool=Writer"]);
      expect(await after(file)).toBe(objects(BASE));
    },
  );

  test("keeps the standard that the file follows, and the title", async () => {
    const file = pdf({
      ...BASE,
      1: "<</Type/Catalog/Metadata 5 0 R/Pages 2 0 R>>",
      5: xmp(
        `${TOOL}<pdfaid:part>2</pdfaid:part><pdfaid:conformance>B</pdfaid:conformance><dc:title><rdf:Alt><rdf:li xml:lang="x-default">Report</rdf:li></rdf:Alt></dc:title>`,
      ),
    });
    const { bytes: result, report } = await clean(file);
    expect(report.kept).toEqual([
      {
        what: "standard that the file follows",
        value: "pdfaid:part 2, pdfaid:conformance B",
      },
    ]);
    const kept = text(result);
    expect(kept).toContain("<pdfaid:part>2</pdfaid:part>");
    expect(kept).toContain('<rdf:li xml:lang="x-default">Report</rdf:li>');
    expect(kept).not.toContain("Writer");
    // The new file has nothing left to remove.
    expect(await found(result)).toEqual([]);
  });
});

test("what programs note for themselves goes", async () => {
  const file = pdf({
    ...BASE,
    3: "<</Type/Page/PieceInfo<</Illustrator<</Private 5 0 R>>>>/LastModified(D:2026)/Parent 2 0 R/MediaBox[0 0 9 9]/Contents 4 0 R>>",
    5: "<</Author(Ann)>>",
  });
  expect(await found(file)).toEqual([
    "program data program=Illustrator",
    "time LastModified=D:2026",
  ]);
  expect(await after(file)).toBe(objects(BASE));
});

test("a photo loses its own records and keeps its place in the document", async () => {
  const page = {
    3: "<</Type/Page/Resources<</XObject<</I 5 0 R>>>>/Parent 2 0 R/MediaBox[0 0 9 9]/Contents 4 0 R>>",
  };
  const plain = jpeg(JFIF, FRAME, SCAN);
  const photo = jpeg(
    JFIF,
    segment(0xe1, "Exif\0\0", tiff(ARTIST)),
    FRAME,
    SCAN,
  );
  const file = pdf({
    ...BASE,
    ...page,
    5: stream("/Subtype/Image/Filter/DCTDecode/Width 1", photo),
  });
  expect(await found(file)).toEqual(["EXIF Artist=Ann"]);
  expect(await after(file)).toBe(
    objects({
      ...BASE,
      ...page,
      5: stream("/Subtype/Image/Filter/DCTDecode/Width 1", plain),
    }),
  );
});

describe("content credentials", () => {
  const FILE =
    "<</Type/Filespec/AFRelationship/C2PA_Manifest/F(m.c2pa)/EF<</F 6 0 R>>>>";
  test("go with their name, their list and their pin on the page", async () => {
    const file = pdf({
      1: "<</Type/Catalog/AF[5 0 R]/Names<</EmbeddedFiles<</Names[(m.c2pa) 5 0 R]>>>>/Pages 2 0 R>>",
      2: PAGES,
      3: "<</Type/Page/Annots[7 0 R]/Parent 2 0 R/MediaBox[0 0 9 9]/Contents 4 0 R>>",
      4: CONTENTS,
      5: FILE,
      6: stream("", "credentials"),
      7: "<</Type/Annot/Subtype/FileAttachment/FS 5 0 R>>",
    });
    expect(await found(file)).toEqual(["C2PA content credentials"]);
    expect(await after(file)).toBe(
      objects({
        1: "<</Type/Catalog/AF[]/Names<</EmbeddedFiles<</Names[]>>>>/Pages 2 0 R>>",
        2: PAGES,
        3: "<</Type/Page/Annots[]/Parent 2 0 R/MediaBox[0 0 9 9]/Contents 4 0 R>>",
        4: CONTENTS,
      }),
    );
  });
});

test("an object that only points to the credentials goes with them", async () => {
  const file = pdf({
    ...BASE,
    1: "<</Type/Catalog/AF[5 0 R]/Pages 2 0 R>>",
    5: "6 0 R",
    6: "<</AFRelationship/C2PA_Manifest/EF<</F 7 0 R>>>>",
    7: stream("", "credentials"),
  });
  expect(await found(file)).toEqual(["C2PA content credentials"]);
  expect(await after(file)).toBe(
    objects({ ...BASE, 1: "<</Type/Catalog/AF[]/Pages 2 0 R>>" }),
  );
});

test("an older version and what no page uses go", async () => {
  const old = pdf({ ...BASE, 4: stream("", "(secret) Tj"), 9: "(Ann)" });
  const file = version(
    old,
    { 4: CONTENTS },
    `/Root 1 0 R/Prev ${text(old).indexOf("xref\n")}`,
  );
  expect(await found(file)).toEqual(["data that the document doesn't use"]);
  expect(await after(file)).toBe(objects(BASE));
});

test.each([
  ["behind the version", "%PDF-1.7 made by Ann\n%\xe2\xe3\xcf\xd3\n"],
  ["behind the mark of a binary file", "%PDF-1.7\n%\xe2\xe3\xcf\xd3 Ann\n"],
])("words %s go", async (_name, header) => {
  const file = version(bytes(header), BASE);
  expect(await found(file)).toEqual([
    expect.stringMatching(/^data that the document doesn't use/u),
  ]);
  expect(await after(file)).toBe(objects(BASE));
});

test("comments stay, and the report says whose they are", async () => {
  const file = pdf({
    ...BASE,
    3: "<</Type/Page/Annots[5 0 R]/Parent 2 0 R/MediaBox[0 0 9 9]/Contents 4 0 R>>",
    5: "<</Type/Annot/Subtype/Text/T(Ann)/Contents(Why?)>>",
  });
  const { bytes: result, report } = await clean(file);
  expect(report.kept).toEqual([{ what: "comments with names", value: "Ann" }]);
  expect(text(result)).toContain("/T(Ann)/Contents(Why?)");
});

test("a real encrypted file is left alone", async () => {
  expect(await refused(fixture("basic-password.pdf"))).toBe(
    "ENCRYPTED: The file is encrypted.",
  );
});

describe("a file is left alone", () => {
  const root = (more: string) => ({
    ...BASE,
    1: `<</Type/Catalog/Pages 2 0 R${more}>>`,
  });
  test.each([
    [
      "when it's encrypted",
      pdf({ ...BASE, 5: "<</Filter/Standard>>" }, "/Root 1 0 R/Encrypt 5 0 R"),
      "ENCRYPTED",
    ],
    [
      "when it's signed",
      pdf({
        ...root("/AcroForm<</Fields[5 0 R]>>"),
        5: "<</FT/Sig/V<</Type/Sig/ByteRange[0 1 2 3]/Contents<00>>>>>",
      }),
      "SIGNED",
    ],
    [
      "with another file in it",
      pdf({
        ...root("/Names<</EmbeddedFiles<</Names[(a) 5 0 R]>>>>"),
        5: "<</Type/Filespec/F(notes.txt)/EF<</F 6 0 R>>>>",
        6: stream("", "Ann"),
      }),
      "UNSUPPORTED: The file holds the attached file notes.txt",
    ],
    [
      // The fuzzer found that the credentials stayed when the index named them as the document.
      "when its index names something else than a document",
      pdf({
        1: "<</AFRelationship/C2PA_Manifest/EF<</F 2 0 R>>>>",
        2: CONTENTS,
      }),
      "DAMAGED: The file is damaged: its index names no document.",
    ],
    [
      "with a form in XFA",
      pdf(root("/AcroForm<</XFA[(a) 4 0 R]>>")),
      "UNSUPPORTED",
    ],
    [
      // The fuzzer found that the new file had the broken line too.
      "when its first line names no version",
      version(bytes("%PDF-1\r7\n"), BASE),
      "DAMAGED: The file is damaged: its first line names no version.",
    ],
    [
      "when a stream is longer than it says",
      pdf({ ...BASE, 4: "<</Length 3>>\nstream\n0 0 5 5 re f\nendstream" }),
      "DAMAGED: The file is damaged: the object 4 has another length than it says.",
    ],
    [
      "when its objects lead round in a circle",
      pdf({ ...BASE, 4: "<</Length 4 0 R>>\nstream\n\nendstream" }),
      "DAMAGED",
    ],
  ])("%s", async (_name, file, reason) => {
    expect(await refused(file)).toStartWith(reason);
  });

  test("when it's cut off anywhere, also inside its newest version", async () => {
    const old = pdf(BASE);
    const file = version(
      old,
      { 4: stream("", "0 0 7 7 re f") },
      `/Root 1 0 R/Prev ${text(old).indexOf("xref\n")}`,
    );
    const whole = text((await clean(file)).bytes);
    const first = text((await clean(old)).bytes);
    const isWhole = file.length - "\n%%EOF\n".length;
    for (let length = 0; length < file.length; length += 1) {
      const cut = file.subarray(0, length);
      // The end mark holds nothing, and neither do the first bytes of a next version.
      if (length >= isWhole) expect(text((await clean(cut)).bytes)).toBe(whole);
      else if (
        length >= old.length - "\n%%EOF\n".length &&
        length < old.length + 7
      )
        expect(text((await clean(cut)).bytes)).toBe(first);
      else
        expect(await refused(cut)).toMatch(/^(?:TRUNCATED|UNKNOWN|DAMAGED): /u);
    }
  });
});

test("a real file loses what it says about its maker, and nothing else is found in it", async () => {
  const { bytes: result, report } = await clean(fixture("basic.pdf"));
  expect(report.records.map(({ kind }) => kind)).toContain(
    "document properties",
  );
  expect(await found(result)).toEqual([]);
});
