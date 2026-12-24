import { describe, expect, test } from "bun:test";
import {
  ARTIST,
  bytes,
  chunk,
  IDAT,
  png,
  riff,
  tiff,
  unzip,
  VP8L,
  vp8x,
  webp,
  zip,
} from "./hidden-records-files.ts";
import { clean, found, refused, fixture } from "./hidden-records-module.ts";

const TYPE = "application/vnd.openxmlformats-officedocument";
const RELATION = "http://schemas.openxmlformats.org/officeDocument/2006";
const override = (name: string, kind: string) =>
  `<Override PartName="/${name}" ContentType="${kind}"/>`;
const types = (...overrides: ReadonlyArray<string>) =>
  `<Types><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Default Extension="png" ContentType="image/png"/><Default Extension="bin" ContentType="${TYPE}.spreadsheetml.printerSettings"/>${overrides.join("")}</Types>`;
const relations = (...links: ReadonlyArray<string>) =>
  `<Relationships>${links.join("")}</Relationships>`;
const relation = (id: string, kind: string, target: string, more = "") =>
  `<Relationship Id="${id}" Type="${RELATION}/relationships/${kind}" Target="${target}"${more}/>`;

const CORE = override(
  "docProps/core.xml",
  "application/vnd.openxmlformats-package.core-properties+xml",
);
const APP = override("docProps/app.xml", `${TYPE}.extended-properties+xml`);
const CUSTOM = override("docProps/custom.xml", `${TYPE}.custom-properties+xml`);
const DOCUMENT = override(
  "word/document.xml",
  `${TYPE}.wordprocessingml.document.main+xml`,
);
const WORKBOOK = override(
  "xl/workbook.xml",
  `${TYPE}.spreadsheetml.sheet.main+xml`,
);
const SHEET = override(
  "xl/worksheets/sheet1.xml",
  `${TYPE}.spreadsheetml.worksheet+xml`,
);

const core = (...properties: ReadonlyArray<string>) =>
  `<cp:coreProperties>${properties.join("")}</cp:coreProperties>`;
const CREATOR = "<dc:creator>Ann &amp; Bo</dc:creator>";
const TITLE = "<dc:title>Report</dc:title>";
const word = (body: string) =>
  `<w:document><w:body>${body}</w:body></w:document>`;

/** What is left of a document's parts. */
const after = async (parts: Readonly<Record<string, string | Uint8Array>>) =>
  unzip((await clean(zip(parts))).bytes);

describe("the properties of a document", () => {
  const PARTS = {
    "[Content_Types].xml": types(DOCUMENT, CORE, APP, CUSTOM),
    "word/document.xml": word("<w:p>Hello</w:p>"),
    "docProps/core.xml": core(
      TITLE,
      CREATOR,
      "<cp:lastModifiedBy>Cy</cp:lastModifiedBy>",
      "<dc:language>da</dc:language>",
    ),
    "docProps/app.xml":
      "<Properties><Application>Word</Application><Company>Acme</Company><Pages>1</Pages></Properties>",
    "docProps/custom.xml":
      '<Properties><property name="Owner"><vt:lpwstr>Di</vt:lpwstr></property></Properties>',
  };

  test("go, except the title and the language", async () => {
    expect(await found(zip(PARTS))).toEqual([
      "document properties creator=Ann & Bo lastModifiedBy=Cy",
      "document properties Application=Word Company=Acme other fields=1",
      "document properties Owner=Di",
    ]);
    expect(await after(PARTS)).toEqual({
      ...PARTS,
      "docProps/core.xml": core(TITLE, "<dc:language>da</dc:language>"),
      "docProps/app.xml": "<Properties></Properties>",
      "docProps/custom.xml": "<Properties></Properties>",
    });
  });

  test.each([
    ["a field", '<w:fldSimple w:instr=" AUTHOR \\* MERGEFORMAT "/>'],
    [
      "a field in two runs",
      '<w:fldChar w:fldCharType="begin"/><w:instrText> AUT</w:instrText><w:instrText>HOR </w:instrText><w:fldChar w:fldCharType="end"/>',
    ],
    [
      "a box on a cover page",
      '<w:dataBinding w:xpath="/ns1:coreProperties[1]/ns0:creator[1]"/>',
    ],
  ])("stay when the page shows them in %s", async (_name, body) => {
    const parts = { ...PARTS, "word/document.xml": word(body) };
    const { report } = await clean(zip(parts));
    expect(report.kept).toContainEqual({ what: "creator", value: "Ann & Bo" });
    expect((await after(parts))["docProps/core.xml"]).toContain(CREATOR);
    expect((await after(parts))["docProps/core.xml"]).not.toContain("Cy");
  });

  test("the program's name stays where LibreOffice reads the file by it", async () => {
    const app = (version: string) =>
      `<Properties><Application>Microsoft Excel</Application><AppVersion>${version}</AppVersion></Properties>`;
    const book = (version: string) => ({
      "[Content_Types].xml": types(WORKBOOK, APP),
      "xl/workbook.xml": "<workbook/>",
      "docProps/app.xml": app(version),
    });
    expect((await after(book("16.0300")))["docProps/app.xml"]).toBe(
      "<Properties><Application>Microsoft Excel</Application></Properties>",
    );
    expect(await found(zip(book("12.0000")))).toEqual([]);
  });
});

test("a workbook loses the folder and the printer that it was made with", async () => {
  const sheet = (more: string) =>
    `<worksheet><pageSetup orientation="landscape"${more}/></worksheet>`;
  const book = (more: string) => `<workbook>${more}<sheets/></workbook>`;
  const drawing = relation("rId2", "drawing", "../drawings/drawing1.xml");
  const parts = {
    "[Content_Types].xml": types(WORKBOOK, SHEET),
    "xl/workbook.xml": book(
      '<mc:AlternateContent><mc:Choice Requires="x15"><x15ac:absPath url="C:\\Users\\ann\\"/></mc:Choice></mc:AlternateContent>',
    ),
    "xl/worksheets/sheet1.xml": sheet(' r:id="rId1"'),
    "xl/worksheets/_rels/sheet1.xml.rels": relations(
      relation(
        "rId1",
        "printerSettings",
        "../printerSettings/printerSettings1.bin",
      ),
      drawing,
    ),
    "xl/printerSettings/printerSettings1.bin": "H\0P\0\0\0secret",
  };
  expect(await found(zip(parts))).toEqual([
    "folder that it was saved in path=C:\\Users\\ann\\",
    "printer settings printer=HP",
  ]);
  expect(await after(parts)).toEqual({
    "[Content_Types].xml": parts["[Content_Types].xml"],
    "xl/workbook.xml": book(""),
    "xl/worksheets/sheet1.xml": sheet(""),
    "xl/worksheets/_rels/sheet1.xml.rels": relations(drawing),
  });
});

test("a presentation loses its editing history, and nothing points to it any more", async () => {
  const history = "ppt/changesInfos/changesInfo1.xml";
  const main = override(
    "ppt/presentation.xml",
    `${TYPE}.presentationml.presentation.main+xml`,
  );
  const parts = {
    "[Content_Types].xml": types(
      main,
      override(history, "application/vnd.ms-powerpoint.changesinfo+xml"),
    ),
    "ppt/presentation.xml": "<p:presentation/>",
    "ppt/_rels/presentation.xml.rels": relations(
      relation("rId9", "changesInfo", "changesInfos/changesInfo1.xml"),
    ),
    [history]: '<pc:chgInfo><pc:chgData name="Ann"/></pc:chgInfo>',
  };
  expect(await found(zip(parts))).toEqual(["editing history name=Ann"]);
  expect(await after(parts)).toEqual({
    "[Content_Types].xml": types(main),
    "ppt/presentation.xml": "<p:presentation/>",
    "ppt/_rels/presentation.xml.rels": relations(),
  });
});

test("a document loses its template's path", async () => {
  const settings = override(
    "word/settings.xml",
    `${TYPE}.wordprocessingml.settings+xml`,
  );
  const parts = {
    "[Content_Types].xml": types(DOCUMENT, settings),
    "word/document.xml": word(""),
    "word/settings.xml":
      '<w:settings><w:attachedTemplate r:id="rId1"/><w:zoom/></w:settings>',
    "word/_rels/settings.xml.rels": relations(
      relation(
        "rId1",
        "attachedTemplate",
        "file:///C:/Users/ann/x.dotm",
        ' TargetMode="External"',
      ),
    ),
  };
  expect(await found(zip(parts))).toEqual([
    "template path path=file:///C:/Users/ann/x.dotm",
  ]);
  expect(await after(parts)).toEqual({
    ...parts,
    "word/settings.xml": "<w:settings><w:zoom/></w:settings>",
    "word/_rels/settings.xml.rels": relations(),
  });
});

test("comments and tracked changes stay, and the report names their authors", async () => {
  const parts = {
    "[Content_Types].xml": types(
      DOCUMENT,
      override("word/comments.xml", `${TYPE}.wordprocessingml.comments+xml`),
    ),
    "word/document.xml": word('<w:ins w:author="Ann"><w:r/></w:ins>'),
    "word/comments.xml":
      '<w:comments><w:comment w:author="Bo">Hi</w:comment></w:comments>',
  };
  const { report, bytes: file } = await clean(zip(parts));
  expect(report).toMatchObject({
    records: [],
    kept: [
      { what: "tracked changes with names", value: "Ann" },
      { what: "comments with names", value: "Bo" },
    ],
  });
  expect(unzip(file)).toEqual(parts);
});

describe("what a document holds", () => {
  const holding = (name: string, kind: string, part: Uint8Array) => ({
    "[Content_Types].xml": types(DOCUMENT, override(name, kind)),
    "word/document.xml": word(""),
    [name]: part,
  });

  test("a picture and a workbook inside lose their own records", async () => {
    const photo = png(chunk("eXIf", tiff(ARTIST)), IDAT);
    const inner = zip({
      "[Content_Types].xml": types(WORKBOOK, CORE),
      "xl/workbook.xml": "<workbook/>",
      "docProps/core.xml": core(CREATOR),
    });
    const picture = holding("word/media/image1.png", "image/png", photo);
    expect(await found(zip(picture))).toEqual(["EXIF Artist=Ann"]);
    expect((await after(picture))["word/media/image1.png"]).toBe(
      Buffer.from(png(IDAT)).toString("latin1"),
    );
    const name = "word/embeddings/sheet1.xlsx";
    const book = holding(name, `${TYPE}.spreadsheetml.sheet`, inner);
    expect(await found(zip(book))).toEqual([
      "document properties creator=Ann & Bo",
    ]);
    const left = unzip(Buffer.from((await after(book))[name] ?? "", "latin1"));
    expect(left["docProps/core.xml"]).toBe(core());
  });

  const gif = (...blocks: ReadonlyArray<Uint8Array>) =>
    bytes("GIF89a", new Uint8Array(7), ...blocks, [0x3b]);
  const IMAGE = bytes([0x2c], new Uint8Array(9), [2, 1, 0x44, 0]);
  const LOOP = bytes([0x21, 0xff, 11], "NETSCAPE2.0", [3, 1, 0, 0, 0]);
  const emf = (words: string) =>
    bytes(
      [1, 0, 0, 0],
      new Uint8Array(36),
      " EMF",
      new Uint8Array(16),
      [3, 0, 0, 0, 68, 0, 0, 0],
      words,
    );
  test.each([
    [
      "GIF",
      gif(LOOP, bytes([0x21, 0xfe, 3], "Ann", [0]), IMAGE),
      gif(LOOP, IMAGE),
    ],
    ["EMF", emf("A\0n\0n\0"), emf("\0\0\0\0\0\0")],
    [
      "SVG",
      bytes("<svg><!-- Ann --><metadata><a/></metadata><g/></svg>"),
      bytes("<svg><g/></svg>"),
    ],
    [
      "WebP",
      webp(vp8x(8), VP8L, riff("EXIF", tiff(ARTIST))),
      webp(vp8x(0), VP8L),
    ],
  ])("a %s loses its records", async (_name, picture, bare) => {
    const parts = holding("word/media/image1.x", "image/x", picture);
    expect((await found(zip(parts))).length).toBeGreaterThan(0);
    expect((await after(parts))["word/media/image1.x"]).toBe(
      Buffer.from(bare).toString("latin1"),
    );
  });

  test("documents in documents are read three deep, and refused below that", async () => {
    const name = "word/embeddings/inner.docx";
    const nested = (depth: number): Uint8Array =>
      depth === 0
        ? zip({
            "[Content_Types].xml": types(DOCUMENT),
            "word/document.xml": word(""),
          })
        : zip(
            holding(
              name,
              `${TYPE}.wordprocessingml.document`,
              nested(depth - 1),
            ),
          );
    expect(await found(nested(3))).toEqual([]);
    expect(await refused(nested(4))).toBe(
      "UNSUPPORTED: The file holds documents nested too deeply" +
        ` in the part ${name}`.repeat(3) +
        ", which this tool can't look into.",
    );
  });

  test("a part that can't be read stops the whole file", async () => {
    const part = holding("word/x.bin", `${TYPE}.oleObject`, bytes("?"));
    expect(await refused(zip(part))).toBe(
      "UNSUPPORTED: The file holds the part word/x.bin, which this tool can't look into.",
    );
  });
});

describe("the container", () => {
  const PARTS = {
    "[Content_Types].xml": types(DOCUMENT),
    "word/document.xml": word("<w:p>Hello</w:p>"),
  };

  test("loses its times and the bytes that belong to no part", async () => {
    expect(await found(zip(PARTS, { time: 0x6000 }))).toEqual([
      "times of the parts last=1980-01-01",
    ]);
    expect((await clean(zip(PARTS, { time: 0x6000 }))).bytes).toEqual(
      zip(PARTS),
    );
    const end = whole.length - 22;
    const gap = bytes(whole.subarray(0, end), "secret", whole.subarray(end));
    expect(await found(gap)).toEqual(["data outside the parts"]);
    expect((await clean(gap)).bytes).toEqual(whole);
  });

  const whole = zip(PARTS);
  const swapped = (from: string, to: string, file: Uint8Array) =>
    bytes(Buffer.from(file).toString("latin1").replaceAll(from, to));
  /** The second part's place and its own header lie inside the first part's data, so a reader can see either. */
  const overlapping = () => {
    const inner = zip({ "b.xml": "<b/>" }, { isStored: true });
    const header = inner.subarray(0, 30 + 5 + 4);
    const file = zip({ "a.bin": header, "b.xml": "<b/>" }, { isStored: true });
    const at = 2 * (30 + 5) + header.length + 4;
    const view = Buffer.from(file.slice());
    // The list's second entry now names the header inside the first part.
    view.writeUInt32LE(30 + 5, at + 46 + 5 + 42);
    return bytes(view);
  };
  /** Changes two bytes of the first entry in the list of parts. */
  const listed = (field: number, value: number) => {
    const view = Buffer.from(whole.slice());
    view.writeUInt16LE(value, view.readUInt32LE(view.length - 6) + field);
    return bytes(view);
  };
  test.each([
    [
      "name that is longer than the file",
      listed(28, 0xffff),
      "DAMAGED: The file is damaged: a part has no name.",
    ],
    [
      "encrypted part",
      zip(PARTS, { flags: 1 }),
      "ENCRYPTED: The file is encrypted.",
    ],
    [
      "signature",
      zip({ ...PARTS, "_xmlsignatures/sig1.xml": "<a/>" }),
      "SIGNED: The file is signed, and any change breaks the signature.",
    ],
    [
      "macro",
      zip({
        ...PARTS,
        "[Content_Types].xml": types(DOCUMENT, override("a", "macroEnabled")),
      }),
      "UNSUPPORTED: The file holds macros, which this tool can't look into.",
    ],
    [
      "part that is there twice",
      swapped("two.xml", "one.xml", zip({ "one.xml": "", "two.xml": "" })),
      "DAMAGED: The file is damaged: it holds the part one.xml twice.",
    ],
    [
      "part inside another one",
      overlapping(),
      "DAMAGED: The file is damaged: its parts overlap.",
    ],
    [
      "changed byte in a part",
      zip(PARTS, { isStored: true }).with(60, 0x20),
      "DAMAGED: The file is damaged: the part [Content_Types].xml has a wrong checksum.",
    ],
    [
      "tag that never closes",
      zip({ ...PARTS, "word/document.xml": "<w:document>" }),
      "DAMAGED: The file is damaged: the part word/document.xml is no whole XML.",
    ],
    [
      "password",
      bytes(
        [0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1],
        "E\0n\0c\0r\0y\0p\0t\0e\0d\0P\0a\0c\0k\0a\0g\0e\0",
      ),
      "ENCRYPTED: The file is encrypted.",
    ],
  ])("a file with a %s is left alone", async (_name, file, reason) => {
    expect(await refused(file)).toBe(reason);
  });

  test("a cut-off file is never called clean", async () => {
    for (let length = 0; length < whole.length; length += 1)
      expect(await refused(whole.subarray(0, length))).toMatch(
        /^(?:TRUNCATED|UNKNOWN|DAMAGED): /u,
      );
  });
});

test.each([
  ["word.docx", "word/document.xml"],
  ["slides.pptx", "ppt/slides/slide1.xml"],
  ["workbook.xlsx", "xl/worksheets/sheet1.xml"],
])(
  "%s from a real program keeps its content and loses its author",
  async (name, content) => {
    const before = unzip(fixture(name));
    const left = unzip((await clean(fixture(name))).bytes);
    expect(before["docProps/core.xml"]).toContain("creator>");
    expect(left["docProps/core.xml"]).not.toMatch(/creator|lastModifiedBy/u);
    expect(Object.keys(left)).toEqual(Object.keys(before));
    expect(left[content]).toBe(before[content] ?? "missing");
  },
);
