import { describe, expect, test } from "bun:test";
import {
  ARTIST,
  bytes,
  chunk,
  emf,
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
      '<w:settings><w:attachedTemplate r:id="rId1"/><w:linkStyles/><w:zoom/></w:settings>',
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
  // Without a template of its own, the setting changes nothing, and stays.
  const plain = {
    ...parts,
    "word/settings.xml": "<w:settings><w:linkStyles/></w:settings>",
    "word/_rels/settings.xml.rels": relations(),
  };
  expect(await after(plain)).toEqual(plain);
});

test("comments and tracked changes stay, and the report names their authors", async () => {
  const people = Array.from({ length: 14 }, (_, at) => `Bo ${String(at)}`);
  const parts = {
    "[Content_Types].xml": types(
      DOCUMENT,
      override("word/comments.xml", `${TYPE}.wordprocessingml.comments+xml`),
    ),
    "_rels/.rels": relations(
      relation("rId1", "officeDocument", "word/document.xml"),
    ),
    "word/document.xml": word(
      '<w:ins w:author="Ann" w:date="2026-12-24T10:11:12Z"><w:r><w:t>Hi</w:t></w:r></w:ins>',
    ),
    "word/_rels/document.xml.rels": relations(
      relation("rId1", "comments", "comments.xml"),
    ),
    "word/comments.xml": `<w:comments>${people.map((name) => `<w:comment w:author="${name}"><w:p><w:r><w:t>No</w:t></w:r></w:p></w:comment>`).join("")}</w:comments>`,
  };
  const { report, bytes: file } = await clean(zip(parts));
  expect(report).toMatchObject({
    records: [],
    kept: [
      { what: "tracked changes with names", value: "Ann" },
      { what: "comments with names", value: people.join(", ") },
      { what: "times", value: "2026-12-24" },
    ],
  });
  expect(unzip(file)).toEqual(parts);
});

/** The records and what stays, for a workbook with these parts beside its list of sheets. */
const workbook = (
  more: Readonly<Record<string, string | Uint8Array>>,
  links: ReadonlyArray<string>,
  ...overrides: ReadonlyArray<string>
) =>
  zip({
    "[Content_Types].xml": types(WORKBOOK, ...overrides),
    "_rels/.rels": relations(
      relation("rId1", "officeDocument", "xl/workbook.xml"),
    ),
    "xl/workbook.xml": `<workbook><sheets>${links.map((link) => `<sheet name="Sheet1" r:id="${/Id="(\w+)"/u.exec(link)?.[1] ?? ""}"/>`).join("")}</sheets></workbook>`,
    "xl/_rels/workbook.xml.rels": relations(...links),
    ...more,
  });

test("a shared workbook names everybody who worked on it", async () => {
  const kind = `${TYPE}.spreadsheetml`;
  const { report } = await clean(
    workbook(
      {
        "xl/revisions/revisionHeaders.xml":
          '<headers guid="{6D5B4F4B-9E43-4C22-8C0F-0F5C6E1B2A3D}"><header dateTime="2026-12-24T10:11:12Z" userName="Ann"/></headers>',
        "xl/revisions/userNames.xml":
          '<users count="1"><userInfo name="Bo" id="-1" dateTime="2026-12-23T10:11:12"/></users>',
      },
      [
        relation("rId1", "revisionHeaders", "revisions/revisionHeaders.xml"),
        relation("rId2", "usernames", "revisions/userNames.xml"),
      ],
      override(
        "xl/revisions/revisionHeaders.xml",
        `${kind}.revisionHeaders+xml`,
      ),
      override("xl/revisions/userNames.xml", `${kind}.userNames+xml`),
    ),
  );
  expect(report.kept).toEqual([
    { what: "people who worked on it", value: "Ann, Bo" },
    { what: "times", value: "2026-12-23 to 2026-12-24" },
  ]);
});

test("a pivot table loses who refreshed it and when, and keeps its data", async () => {
  const table = (more: string) =>
    `<pivotCacheDefinition r:id="rId1"${more} refreshedVersion="8"><cacheSource type="external" connectionId="1"/></pivotCacheDefinition>`;
  const name = "xl/pivotCache/pivotCacheDefinition1.xml";
  const book = (more: string) => `<workbook>${more}<sheets/></workbook>`;
  const file = workbook(
    {
      "xl/workbook.xml": book(
        '<fileSharing readOnlyRecommended="1" userName="Bo"/>',
      ),
      [name]: table(' refreshedBy="Ann" refreshedDate="46380.5"'),
      "xl/connections.xml":
        '<connections><connection id="1" sourceFile="C:\\Users\\ann\\test.mdb" name="test"/></connections>',
    },
    [
      relation(
        "rId1",
        "pivotCacheDefinition",
        "pivotCache/pivotCacheDefinition1.xml",
      ),
      relation("rId2", "connections", "connections.xml"),
    ],
    override(name, `${TYPE}.spreadsheetml.pivotCacheDefinition+xml`),
    override("xl/connections.xml", `${TYPE}.spreadsheetml.connections+xml`),
  );
  const { report, bytes: after } = await clean(file);
  expect(await found(file)).toEqual([
    "person and time userName=Bo",
    "person and time refreshedBy=Ann refreshedDate=46380.5",
  ]);
  expect(report.kept).toContainEqual({
    what: "a path on a computer",
    value: "C:\\Users\\ann\\test.mdb",
  });
  expect(unzip(after)).toMatchObject({
    [name]: table(""),
    "xl/workbook.xml": book('<fileSharing readOnlyRecommended="1"/>'),
  });
});

describe("a value that this tool doesn't know", () => {
  /** What stays of a cell's formula, or of an attribute that no program is known to write. */
  const stays = async (sheet: string) =>
    (
      await clean(
        workbook(
          { "xl/worksheets/sheet1.xml": `<worksheet>${sheet}</worksheet>` },
          [relation("rId1", "worksheet", "worksheets/sheet1.xml")],
          SHEET,
        ),
      )
    ).report.kept;

  test.each([
    "ann5",
    // The standards use these two as well, for a kind of writing and for a right.
    "Hans",
    "Grant",
    // Part of the names of two arrows in Office.
    "Bent",
    "ada1",
    "Ann",
    "S-1-5-21-2006190760-3459553193-1651965558-1001",
  ])("is named, such as %s", async (value) => {
    expect(await stays(`<row data="${value}"/>`)).toEqual([
      {
        what: "text that this tool doesn't know",
        value: `row data: ${value}`,
      },
    ]);
  });

  test.each([
    "AB12",
    "$A$1:$B$20",
    "FF9900",
    "04A0",
    "{6D5B4F4B-9E43-4C22-8C0F-0F5C6E1B2A3D}",
    "12700",
    "Page 1",
  ])("isn't %s, which programs write", async (value) => {
    expect(await stays(`<row data="${value}"/>`)).toEqual([]);
  });

  test.each([
    "\\\\server\\ann\\plan.xlsx",
    "%USERPROFILE%\\plan.xlsx",
    "~/plan.xlsx",
    "/home/ann/plan.xlsx",
    "Macintosh HD:ann:plan.xlsx",
    "file:///srv/plan.xlsx",
    "https://company-my.sharepoint.com/personal/ann/plan.xlsx",
  ])("is a path in a formula, such as %s", async (path) => {
    expect(await stays(`<c><f>LEN("${path}")</f></c>`)).toEqual([
      {
        what: "a path on a computer",
        value: path.startsWith("https") ? "/personal/ann/plan.xlsx" : path,
      },
    ]);
    expect(
      await stays('<c><f>LEN("https://host/?page=/home/a.xlsx")</f></c>'),
    ).toEqual([]);
  });
});

test("what Office itself writes into a new workbook and a new deck isn't named", async () => {
  const program = `<Properties><Application>Microsoft Excel</Application><AppVersion>16.0300</AppVersion></Properties>`;
  const { report } = await clean(
    workbook(
      {
        "xl/worksheets/sheet1.xml": "<worksheet/>",
        "docProps/app.xml": program,
        "docProps/core.xml": core(
          "<dc:title>PowerPoint Presentation</dc:title>",
        ),
        "xl/styles.xml":
          '<styleSheet><extLst><ext><xcalcf:calcFeatures><xcalcf:feature name="microsoft.com:RD"/><xcalcf:feature name="microsoft.com:LET_WF"/><xcalcf:feature name="microsoft.com:ARRAYTEXT_WF"/></xcalcf:calcFeatures></ext></extLst></styleSheet>',
      },
      [relation("rId1", "worksheet", "worksheets/sheet1.xml")],
      SHEET,
      APP,
      CORE,
      override("xl/styles.xml", `${TYPE}.spreadsheetml.styles+xml`),
    ),
  );
  // No link leads to these parts here.
  expect(report.kept).toEqual([
    {
      what: "parts that nothing in the file uses",
      value: "docProps/app.xml, docProps/core.xml, xl/styles.xml",
    },
  ]);
});

describe("a title", () => {
  const kept = async (title: string) => {
    const { report } = await clean(
      workbook(
        {
          "xl/worksheets/sheet1.xml": "<worksheet/>",
          "docProps/core.xml": core(`<dc:title>${title}</dc:title>`),
        },
        [relation("rId1", "worksheet", "worksheets/sheet1.xml")],
        SHEET,
        CORE,
      ),
    );
    return report.kept.flatMap(({ what, value }) =>
      what === "title" ? [value] : [],
    );
  };

  test.each([
    "PowerPoint Presentation",
    "PowerPoint-pr&#xE6;sentation",
    "Slide 1",
    "Dias nummer 12",
  ])("that PowerPoint gave isn't named: %s", async (title) => {
    expect(await kept(title)).toEqual([]);
  });

  test.each([
    "Decision Process",
    "PowerPoint",
    "PowerPoint Presentation Merge",
    "Slide",
    "2027",
  ])("that a person could have given is named: %s", async (title) => {
    expect(await kept(title)).toEqual([title]);
  });
});

test("a language without a name of its own isn't named", async () => {
  const kept = async (language: string) =>
    (
      await clean(
        zip({
          "[Content_Types].xml": types(DOCUMENT),
          "word/document.xml": word(`<w:lang w:eastAsia="${language}"/>`),
        }),
      )
    ).report.kept.filter(({ value }) => !value.startsWith("word/"));
  expect(await kept("LID4096")).toEqual([]);
  expect(await kept("x-none")).toEqual([]);
  expect(await kept("Quenby")).not.toEqual([]);
});

describe("the copy of a drawing that Word packs into an attribute", () => {
  const kept = async (packed: Uint8Array) =>
    (
      await clean(
        zip({
          "[Content_Types].xml": types(DOCUMENT),
          "word/document.xml": word(
            // Word breaks the text into lines.
            `<v:shape o:gfxdata="${Buffer.from(packed)
              .toString("base64")
              .replaceAll(/.{76}/gu, "$&&#xA;")}"/>`,
          ),
        }),
      )
    ).report.kept.filter(({ value }) => !value.startsWith("word/"));
  const drawing = (attributes: string) =>
    zip({
      "[Content_Types].xml": types(),
      "drs/e2oDoc.xml": `<wps:wsp><a:off x="0" y="0"/><a:tailEnd${attributes}/></wps:wsp>`,
    });

  test("isn't named when it only says how the drawing looks", async () => {
    expect(await kept(drawing(' type="none"'))).toEqual([]);
  });

  test("is opened, so that a name inside it is named", async () => {
    expect(JSON.stringify(await kept(drawing(' descr="Ann"')))).toContain(
      "Ann",
    );
  });

  test.each([
    ["it can't be opened", bytes("Ann Smith's drawing")],
    [
      "it holds another packed copy",
      drawing(` o:gfxdata="${Buffer.from(drawing("")).toString("base64")}"`),
    ],
    ["it holds far more than Office packs", drawing(" ".repeat(1_000_000))],
  ])("is named itself when %s", async (_name, packed) => {
    expect(await kept(packed)).toEqual([
      {
        what: "text that this tool doesn't know",
        value: "shape gfxdata: a packed drawing",
      },
    ]);
  });
});

test("a part that nothing uses is named", async () => {
  const file = workbook({ "xl/media/image1.png": png(IDAT) }, []);
  expect((await clean(file)).report.kept).toEqual([
    {
      what: "parts that nothing in the file uses",
      value: "xl/media/image1.png",
    },
  ]);
});

test("the number of a customer in a program's own data is named", async () => {
  const item = (data: string) =>
    workbook({ "customXml/item1.xml": data }, [
      relation("rId1", "customXml", "../customXml/item1.xml"),
    ]);
  const kept = async (data: string) => (await clean(item(data))).report.kept;
  expect(
    await kept('<data client="4512345678"><phone>+45 12345678</phone></data>'),
  ).toEqual([
    {
      what: "data that a program stored",
      value: "data client: 4512345678, phone: +45 12345678",
    },
  ]);
  // An id and a size name nobody.
  expect(
    await kept(
      '<data id="{6D5B4F4B-9E43-4C22-8C0F-112345678901}" size="12700"/>',
    ),
  ).toEqual([]);
});

test("a picture goes when it's only the small preview, and stays when a page shows it", async () => {
  const picture = "xl/media/image1.png";
  const parts = (...links: ReadonlyArray<string>) =>
    workbook({ [picture]: png(IDAT) }, links);
  const preview = relation("Ann", "metadata/thumbnail", "media/image1.png");
  const shown = relation("rId2", "image", "media/image1.png");
  expect(await found(parts(preview))).toEqual(["small preview"]);
  // The fuzzer found that a link was said to stay when it went with the preview.
  expect((await clean(parts(preview))).report.kept).toEqual([]);
  expect(await found(parts(preview, shown))).toEqual([]);
  expect(await found(parts(shown))).toEqual([]);
});

test("a link is read in both ways of writing it", async () => {
  const long = (id: string, kind: string, target: string) =>
    relation(id, kind, target).replace("/>", "></Relationship>");
  const PREVIEW = "docProps/thumbnail.png";
  const parts = {
    "[Content_Types].xml": types(DOCUMENT),
    "_rels/.rels": relations(
      long("rId1", "officeDocument", "word/document.xml"),
      long("rId2", "metadata/thumbnail", PREVIEW),
    ),
    "word/document.xml": word(""),
    [PREVIEW]: png(IDAT),
  };
  expect(await found(zip(parts))).toEqual(["small preview"]);
  expect(await after(parts)).toEqual({
    "[Content_Types].xml": parts["[Content_Types].xml"],
    "_rels/.rels": relations(
      long("rId1", "officeDocument", "word/document.xml"),
    ),
    "word/document.xml": parts["word/document.xml"],
  });
});

test("eight times as many parts take no more than about eight times as long", async () => {
  const milliseconds = async (count: number) => {
    const sheets = Array.from(
      { length: count },
      (_, at) => `xl/worksheets/s${String(at)}.xml`,
    );
    const file = workbook(
      Object.fromEntries(sheets.map((name) => [name, "<worksheet/>"])),
      sheets.map((name, at) =>
        relation(`rId${String(at)}`, "worksheet", `/${name}`),
      ),
      ...sheets.map((name) =>
        override(name, `${TYPE}.spreadsheetml.worksheet+xml`),
      ),
    );
    const began = performance.now();
    const { report } = await clean(file);
    expect(report).toMatchObject({ records: [], kept: [] });
    return performance.now() - began;
  };
  const few = Math.max(await milliseconds(2000), await milliseconds(2000));
  // A search through all parts for each part would take 64 times as long.
  expect(await milliseconds(16_000)).toBeLessThan(25 * few);
}, 90_000);

test("a part's name can start with any letter, and has to be text", async () => {
  const named = (name: string) =>
    workbook(
      { [name]: "<worksheet/>" },
      [relation("rId1", "worksheet", `/${name}`)],
      override(name, `${TYPE}.spreadsheetml.worksheet+xml`),
    );
  // The two bytes that write ø in UTF-8, and one that isn't UTF-8.
  expect((await clean(named("\xc3\xb8ljen.xml"))).report.kept).toEqual([
    { what: "names of parts", value: "øljen.xml" },
  ]);
  expect(await refused(named("\xf8ljen.xml"))).toBe(
    "DAMAGED: The file is damaged: a part's name is no text.",
  );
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
  test.each([
    [
      "GIF",
      gif(LOOP, bytes([0x21, 0xfe, 3], "Ann", [0]), IMAGE),
      gif(LOOP, IMAGE),
    ],
    ["EMF", emf([], "Ann"), emf([], "\0\0\0")],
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
      "part of two kinds",
      zip({
        ...PARTS,
        "[Content_Types].xml": types(
          DOCUMENT,
          override("word/document.xml", "a/b"),
        ),
      }),
      "DAMAGED: The file is damaged: it names two types for the part word/document.xml.",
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
      // The fuzzer found that this stopped the module.
      "tag that stops at the end of its part",
      zip({ ...PARTS, "word/document.xml": "<w:document/><w:body" }),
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
    // The small picture of the first page shows the page as it was when somebody saved the file.
    expect(Object.keys(left)).toEqual(
      Object.keys(before).filter((part) => part !== "docProps/thumbnail.jpeg"),
    );
    expect(left[content]).toBe(before[content] ?? "missing");
  },
);
