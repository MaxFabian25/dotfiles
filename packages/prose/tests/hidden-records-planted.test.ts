/**
 * Plants a name, a path and a day in every place that the standards let hold free text, and reads the cleaned file without
 * the module. `places.json` comes from the standards' own data, so a place that the module forgot is still in it.
 *
 * It also plants a text behind every mark of hidden content that `hidden.blood` lists.
 */
import { describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { deflateSync, inflateSync } from "node:zlib";
import places from "./fixtures/hidden-records/places.json";
import {
  box,
  bytes,
  chunk,
  emf,
  emfRecord,
  FRAME,
  IDAT,
  jbig2,
  jpeg,
  jpeg2000,
  pdf,
  png,
  riff,
  SCAN,
  segment,
  stream,
  tiff,
  u32,
  u32le,
  unzip,
  version,
  VP8L,
  vp8x,
  webp,
  wmf,
  zip,
} from "./hidden-records-files.ts";
import { clean, fixture, refused } from "./hidden-records-module.ts";

type Bytes = string | Uint8Array;

const KINDS = {
  name: (n: number) => `Quenby Zorvath${String(n)}q`,
  "Windows path": (n: number) => `C:\\Users\\quenby${String(n)}q\\plan.docx`,
  "Mac path": (n: number) => `/Users/quenby${String(n)}q/plan.docx`,
};
const DAY = "1987-06-05";

// Reading a file without the module

const inflated = (data: string) => {
  try {
    return inflateSync(Buffer.from(data, "latin1")).toString("latin1");
  } catch {
    return "";
  }
};

/** Everything that a file holds, unpacked, and with every way of writing a letter undone. */
const textOf = (file: Uint8Array): string => {
  const raw = Buffer.from(file).toString("latin1");
  const parts = raw.startsWith("PK")
    ? Object.entries(unzip(file)).flatMap(([name, part]) => [
        name,
        textOf(Buffer.from(part, "latin1")),
      ])
    : [
        ...[...raw.matchAll(/stream\n([\s\S]*?)\nendstream/gu)].map(
          ([, data = ""]) => inflated(data),
        ),
        ...[...raw.matchAll(/(?:zTXt|iCCP)[^\0]*\0\0([\s\S]*)/gu)].map(
          ([, data = ""]) => inflated(data),
        ),
      ];
  return [raw, ...parts]
    .join("\n")
    .replaceAll("\0", "")
    .replaceAll("</w:instrText><w:instrText>", "")
    .replaceAll(/&#(\d+);/gu, (_, code: string) =>
      String.fromCharCode(Number(code)),
    )
    .replaceAll(/#([0-9A-F]{2})/gu, (_, code: string) =>
      String.fromCharCode(Number.parseInt(code, 16)),
    )
    .replaceAll("\\\\", "\\");
};

interface Tally {
  /** In a file that is left alone, with the reason. */
  refused: number;
  removed: number;
  named: number;
  /** Still there without a word about it, or gone without one. */
  readonly silent: Array<string>;
}

/** Cleans a file and says what became of each planted value. The report has to show a day as `1987-06-05`. */
const count = async (
  tally: Tally,
  where: string,
  file: Uint8Array,
  planted: ReadonlyArray<string>,
  shown: (value: string) => string = (value) => value,
) => {
  const before = textOf(file);
  for (const value of planted)
    if (!before.includes(value)) throw new Error(`${where} holds no ${value}`);
  const result = await clean(file).catch((error: unknown) => {
    if (error instanceof Error && /can't look into/u.test(error.message))
      return undefined;
    throw error;
  });
  if (result === undefined) {
    tally.refused += planted.length;
    return;
  }
  const after = textOf(result.bytes);
  const { records, kept } = result.report;
  const report = JSON.stringify([records, kept]).replaceAll("\\\\", "\\");
  for (const value of planted)
    if (!after.includes(value) && records.length > 0) tally.removed += 1;
    else if (
      after.includes(value) &&
      (report.includes(value) || report.includes(shown(value)))
    )
      tally.named += 1;
    else tally.silent.push(`${where}: ${value}`);
};

const tallied = async (
  what: string,
  plant: (tally: Tally) => Promise<void>,
) => {
  const tally: Tally = { refused: 0, removed: 0, named: 0, silent: [] };
  await plant(tally);
  const { refused, removed, named, silent } = tally;
  console.info(
    `${what}: ${String(removed)} removed, ${String(named)} named, ${String(refused)} in files left alone, ${String(silent.length)} silent`,
  );
  expect(silent).toEqual([]);
  return removed + named + refused;
};

/** The report writes out the first few values of a kind, so a file gets no more than that. */
const chunks = <T>(list: ReadonlyArray<T>, size: number) =>
  Array.from({ length: Math.ceil(list.length / size) }, (_, at) =>
    list.slice(at * size, (at + 1) * size),
  );

// Office

const TYPE = "application/vnd.openxmlformats-officedocument";
const PACKAGE = "application/vnd.openxmlformats-package";
const RELATION =
  "http://schemas.openxmlformats.org/officeDocument/2006/relationships";
const SHEET = `${TYPE}.spreadsheetml.worksheet+xml`;

const link = (kind: string, target: string, more = "") =>
  `<Relationship Id="rId9" Type="${RELATION}/${kind}" Target="${target}"${more}/>`;
const OUTSIDE = ' TargetMode="External"';

/** A workbook with one more part, to which it links. */
const book = (
  part: Bytes,
  {
    type = SHEET,
    name = "xl/part1.xml",
    types = "",
    links = "",
    workbook = "",
    more = {},
  }: {
    readonly type?: string;
    readonly name?: string;
    readonly types?: string;
    readonly links?: string;
    readonly workbook?: string;
    readonly more?: Readonly<Record<string, Bytes>>;
  } = {},
) =>
  zip({
    "[Content_Types].xml": `<Types><Default Extension="rels" ContentType="${PACKAGE}.relationships+xml"/><Override PartName="/xl/workbook.xml" ContentType="${TYPE}.spreadsheetml.sheet.main+xml"/><Override PartName="/${name}" ContentType="${type}"/>${types}</Types>`,
    "_rels/.rels": `<Relationships><Relationship Id="rId1" Type="${RELATION}/officeDocument" Target="xl/workbook.xml"/></Relationships>`,
    "xl/workbook.xml": `<workbook>${workbook}</workbook>`,
    "xl/_rels/workbook.xml.rels": `<Relationships><Relationship Id="rId1" Type="${RELATION}/worksheet" Target="/${name}"/>${links}</Relationships>`,
    [name]: part,
    ...more,
  });

/** The kind of part in which Office writes the elements of a prefix. */
const typeOf = (element: string) => {
  const prefix = element.split(":")[0] ?? "";
  if (/^(?:w(?!oe)|m$)/u.test(prefix))
    return `${TYPE}.wordprocessingml.document+xml`;
  if (/^(?:p\d*|pc\d*|oac)$/u.test(prefix))
    return `${TYPE}.presentationml.slide+xml`;
  return /^(?:dgm|dsp)/u.test(prefix)
    ? `${TYPE}.drawingml.diagramData+xml`
    : SHEET;
};

/** What a reader sees on the page, in a cell or on a tab, so that the report has no reason to repeat it. */
const SEEN = new Set([
  ..."a:t w:t m:t x:t xltc:text p:text cx:pt x:v c:v xr:v x15:v xlrd:v xlrd2:v cx:v".split(
    " ",
  ),
  // Hidden content, which the report names by its place alone.
  "x:inputCells val",
]);
/** What Excel shows for a cell, a name, a tab or a printed page. A path to another file there is named all the same. */
const FORMULAS = new Set([
  ..."x:f xne:f xr:f xr:formula c:f c15:f x:definedName".split(" "),
  ...["c", "cx"].flatMap((prefix) =>
    ["odd", "even", "first"].flatMap((page) => [
      `${prefix}:${page}Header`,
      `${prefix}:${page}Footer`,
    ]),
  ),
  "x:sheet name",
  "x:tableColumn name",
  "x:tableColumn totalsRowLabel",
]);

/** Every attribute and text that Office's schemas leave free. An empty name stands for the element's own text. */
const inOffice = (isPath: boolean, size: number) =>
  Object.entries(places.office).flatMap(([element, names]) =>
    chunks(
      names.split(" ").filter((name) => {
        const place = `${element} ${name}`.trim();
        return !SEEN.has(place) && (isPath || !FORMULAS.has(place));
      }),
      size,
    ).map((some) => ({ element, some })),
  );

const markup = (
  element: string,
  values: ReadonlyArray<readonly [name: string, value: string]>,
) => {
  const attributes = values
    .filter(([name]) => name !== "")
    .map(([name, value]) => ` ${name}="${value}"`);
  const text = values.find(([name]) => name === "")?.[1] ?? "";
  return `<root><${element}${attributes.join("")}>${text}</${element}></root>`;
};

// PDF

const file = (
  extra: string,
  more: Readonly<Record<number, Bytes>> = {},
  trailer = "",
) =>
  pdf(
    {
      1: `<</Type/Catalog/Pages 2 0 R/Extra[${extra}]>>`,
      2: "<</Type/Pages/Kids[3 0 R]/Count 1>>",
      3: "<</Type/Page/Parent 2 0 R/MediaBox[0 0 9 9]/Contents 4 0 R>>",
      4: stream("", "0 0 5 5 re f"),
      ...more,
    },
    `/Root 1 0 R${trailer}`,
  );
const text = (value: string) => `(${value.replaceAll("\\", "\\\\")})`;
/** A name writes a space as `#20`. */
const named = (value: string) =>
  `/${value.replaceAll(/[^\w.-]/gu, (letter) => `#${letter.charCodeAt(0).toString(16).toUpperCase()}`)}`;

/** The words of a note, a form or the list of chapters, and what is read aloud for the words on a page. */
const SEEN_IN_PDF =
  /^(?:Annot\w+ (?:Contents|RC|CA|AC|OverlayText|V|DV|TU)|Field(?:Btn|Choice|Sig|Tx)\w* (?:V|DV|TU)|OutlineItem Title|StructElem (?:ActualText|E))$/u;

/** Every key that ISO 32000 gives a text or a time, with what tells its kind of dictionary from the others. */
const inPdf = (isPath: boolean, size: number) =>
  Object.entries(places.pdf)
    // Encrypted and signed files are left alone.
    .filter(([kind]) => !/^(?:Encryption|Signature|DocTimeStamp)/u.test(kind))
    .flatMap(([kind, keys]) => {
      const note = /^Annot(.+)$/u.exec(kind)?.[1];
      const about = /^Field./u.test(kind)
        ? "/FT/Tx"
        : kind === "OutlineItem"
          ? "/Parent 2 0 R"
          : kind === "StructElem"
            ? "/S/P/P 2 0 R"
            : note === undefined
              ? ""
              : `/Type/Annot/Subtype/${note}/Rect[0 0 1 1]`;
      return chunks(
        keys
          .split(" ")
          .filter((key) => isPath || !SEEN_IN_PDF.test(`${kind} ${key}`)),
        size,
      ).map((some) => ({ kind, about, some }));
    });

// Places outside the standards' lists of attributes and keys

const profile = (name: string, tag = "desc") =>
  bytes(
    new Uint8Array(128),
    u32(1),
    tag,
    u32(144),
    u32(13 + name.length),
    "desc\0\0\0\0",
    u32(name.length + 1),
    name,
    "\0",
  );
const gif = (...extra: ReadonlyArray<Bytes | ReadonlyArray<number>>) =>
  bytes(
    "GIF89a",
    [1, 0, 1, 0, 0, 0, 0],
    ...extra,
    [0x2c, 0, 0, 0, 0, 1, 0, 1, 0, 0, 2, 2, 0x44, 1, 0, 0x3b],
  );
const drawing = (part: Bytes, kind = "emf") =>
  book(part, {
    type: kind === "bmp" ? "image/bmp" : `image/x-${kind}`,
    name: `xl/media/image1.${kind}`,
  });
const svg = (inside: string) =>
  book(`<svg xmlns="http://www.w3.org/2000/svg">${inside}</svg>`, {
    type: "image/svg+xml",
    name: "xl/media/image1.svg",
  });
const artist = (value: string) =>
  bytes(tiff([0x013b, 2, value.length + 1, u32le(26)]), value, "\0");
const wide = (value: string) =>
  bytes([0xfe, 0xff], ...value.split("").map((letter) => `\0${letter}`));
const picture = (value: string) => png(chunk("tEXt", "Author\0", value), IDAT);
const drawn = (value: string) => file("", { 4: stream("", value) });

const OTHERS: Readonly<Record<string, (value: string) => Uint8Array>> = {
  "a workbook's comment in the markup": (v) => book(`<a><!--${v}--></a>`),
  "a comment in the list of types": (v) =>
    book("<a/>", { types: `<!--${v}-->` }),
  "a comment in a link file": (v) => book("<a/>", { links: `<!--${v}-->` }),
  "an instruction to a program": (v) => book(`<?program ${v}?><a/>`),
  "a text in CDATA": (v) => book(`<a><b><![CDATA[${v}]]></b></a>`),
  "a text in numbers": (v) =>
    book(
      `<a b="${v
        .split("")
        .map((letter) => `&#${String(letter.charCodeAt(0))};`)
        .join("")}"/>`,
    ),
  "a namespace": (v) => book(`<a xmlns:b="${v}"/>`),
  "a part's name": (v) =>
    book("<a/>", { name: `xl/${v.replaceAll(/[:\\/]/gu, "_")}.xml` }),
  "an unknown note on a link": (v) =>
    book("<a/>", {
      links: link("image", "https://host/a.png", `${OUTSIDE} by="${v}"`),
    }),
  "a text in a link file": (v) => book("<a/>", { links: v }),
  "an unknown note in the list of types": (v) =>
    book("<a/>", {
      types: `<Default Extension="png" ContentType="image/png" by="${v}"/>`,
    }),
  "an unknown ending in the list of types": (v) =>
    book("<a/>", {
      types: `<Default Extension="${v}" ContentType="image/png"/>`,
    }),
  "a link's number": (v) =>
    book("<a/>", { links: link("x", "part1.xml").replace("rId9", v) }),
  "a link's type": (v) =>
    book("<a/>", {
      links: `<Relationship Id="rId9" Type="${v}" Target="part1.xml"/>`,
    }),
  "a link to a missing part": (v) =>
    book("<a/>", { links: link("x", v.replaceAll(/[:\\/]/gu, "_")) }),
  "a link to a file": (v) =>
    book("<a/>", { links: link("hyperlink", v, OUTSIDE) }),
  "a linked workbook": (v) =>
    book("<a/>", { links: link("externalLinkPath", v, OUTSIDE) }),
  "a linked picture on the web": (v) =>
    book("<a/>", { links: link("image", `https://host/${v}`, OUTSIDE) }),
  "a template": (v) =>
    book("<a/>", { links: link("attachedTemplate", v, OUTSIDE) }),
  "a property of the document": (v) =>
    book(`<p><creator>${v}</creator></p>`, {
      type: `${PACKAGE}.core-properties+xml`,
      name: "docProps/core.xml",
    }),
  "the title": (v) =>
    book(`<p><title>${v}</title></p>`, {
      type: `${PACKAGE}.core-properties+xml`,
      name: "docProps/core.xml",
    }),
  "the company": (v) =>
    book(`<Properties><Company>${v}</Company></Properties>`, {
      type: `${TYPE}.extended-properties+xml`,
      name: "docProps/app.xml",
    }),
  "a property of one's own": (v) =>
    book(
      `<Properties><property name="Client"><lpwstr>${v}</lpwstr></property></Properties>`,
      {
        type: `${TYPE}.custom-properties+xml`,
        name: "docProps/custom.xml",
      },
    ),
  "a program's own data": (v) =>
    book(`<data client="${v}"/>`, {
      type: "application/xml",
      name: "customXml/item1.xml",
    }),
  "a comment in a program's own data": (v) =>
    book(`<data><!--${v}--></data>`, {
      type: "application/xml",
      name: "customXml/item1.xml",
    }),
  "a picture inside": (v) =>
    book(picture(v), { type: "image/png", name: "xl/media/image1.png" }),
  "a comment in a GIF inside": (v) =>
    book(gif([0x21, 0xfe, v.length], v, [0]), {
      type: "image/gif",
      name: "xl/media/image1.gif",
    }),
  "a program's data in a GIF inside": (v) =>
    book(gif([0x21, 0xff, 11], "PROGRAM 1.0", [v.length], v, [0]), {
      type: "image/gif",
      name: "xl/media/image1.gif",
    }),
  "the description of an EMF inside": (v) =>
    drawing(emf([], `Paint\0${v}\0\0`)),
  "a note in an EMF inside": (v) =>
    drawing(emf([emfRecord(70, u32le(v.length), v)])),
  "a note in two bytes for each letter": (v) =>
    drawing(
      emf([
        emfRecord(
          70,
          u32le(v.length * 2 + 4),
          "DATA",
          Buffer.from(v, "utf16le"),
        ),
      ]),
    ),
  "the name of a group in an EMF inside": (v) =>
    drawing(
      emf([
        emfRecord(
          70,
          u32le(v.length * 2 + 28),
          "GDIC",
          u32le(2),
          new Uint8Array(16),
          u32le(v.length),
          Buffer.from(v, "utf16le"),
        ),
      ]),
    ),
  "a comment in the newer form of an EMF": (v) =>
    drawing(
      emf([
        emfRecord(
          70,
          u32le(v.length + 16),
          "EMF+",
          [3, 0x40, 0, 0],
          u32le(v.length + 12),
          u32le(v.length),
          v,
        ),
      ]),
    ),
  "data after an EMF inside": (v) => drawing(bytes(emf([]), v)),
  "a note in a WMF inside": (v) => drawing(wmf(v), "wmf"),
  "an EMF in a WMF inside": (v) =>
    drawing(
      wmf(bytes("WMFC", new Uint8Array(30), emf([], `Paint\0${v}\0\0`))),
      "wmf",
    ),
  "data after a WMF inside": (v) => drawing(bytes(wmf("PLAN"), v), "wmf"),
  "data after a BMP inside": (v) =>
    drawing(bytes("BM", u32le(58), new Uint8Array(52), v), "bmp"),
  "the profile that a BMP names": (v) =>
    drawing(
      bytes(
        "BM",
        u32le(138 + v.length),
        new Uint8Array(8),
        u32le(124),
        new Uint8Array(52),
        "KNIL",
        new Uint8Array(52),
        u32le(124),
        u32le(v.length),
        new Uint8Array(4),
        v,
      ),
      "bmp",
    ),
  "a comment in an SVG inside": (v) => svg(`<!--${v}-->`),
  "the metadata of an SVG inside": (v) => svg(`<metadata>${v}</metadata>`),
  "the title of an SVG inside": (v) => svg(`<title>${v}</title>`),
  "a name in an SVG inside": (v) => svg(`<g id="${v}"/>`),
  "the small preview": (v) =>
    book("<a/>", {
      types: `<Override PartName="/docProps/thumbnail.png" ContentType="image/png"/>`,
      links: link("thumbnail", "/docProps/thumbnail.png"),
      more: { "docProps/thumbnail.png": picture(v) },
    }),
  "a workbook inside": (v) =>
    book(book(`<a b="${v}"/>`), {
      type: `${TYPE}.spreadsheetml.sheet`,
      name: "xl/embeddings/sheet1.xlsx",
    }),
  "who refreshed a pivot table": (v) =>
    book(`<pivotCacheDefinition refreshedBy="${v}"/>`),
  "who asks to open a workbook read-only": (v) =>
    book("<a/>", { workbook: `<fileSharing userName="${v}"/>` }),
  "a hidden sheet": (v) =>
    book("<a/>", { workbook: `<sheet name="${v}" state="hidden"/>` }),
  "a field in two pieces": (v) =>
    book(
      `<w:p><w:instrText>AUTHOR "${v.slice(0, 9)}</w:instrText><w:instrText>${v.slice(9)}"</w:instrText><w:fldChar/></w:p>`,
    ),

  "a PDF's information": (v) =>
    file("", { 9: `<</Author${text(v)}>>` }, "/Info 9 0 R"),
  "information inside a PDF": (v) =>
    file("<</Info 9 0 R>>", { 9: `<</Author${text(v)}>>` }),
  "a PDF's XMP": (v) =>
    file("<</Metadata 9 0 R>>", {
      9: stream("/Type/Metadata/Subtype/XML", `<dc:creator>${v}</dc:creator>`),
    }),
  "XML that a program stored": (v) =>
    file("<</Key 9 0 R>>", {
      9: stream("/Type/Metadata/Subtype/XML", `<dc:creator>${v}</dc:creator>`),
    }),
  "a comment in the calculation of a colour": (v) =>
    file("[/Separation/Black/DeviceCMYK 9 0 R]", {
      9: stream("/FunctionType 4/Domain[0 1]/Range[0 1]", `{ %${v}\n }`),
    }),
  "a program's part of a page": (v) =>
    file(`<</PieceInfo<</Program<</Private${text(v)}>>>>>>`),
  "an older version": (v) => {
    const old = file("<</Key 9 0 R>>", { 9: text(v) });
    return version(
      old,
      { 9: "(Page)" },
      `/Root 1 0 R/Prev ${String(Buffer.from(old).indexOf("xref\n"))}`,
    );
  },
  "an object that nothing uses": (v) => file("", { 9: text(v) }),
  "a comment in an object": (v) => file(`<<%${v}\n>>`),
  "a comment before an object": (v) =>
    file("", { 2: `<</Type/Pages/Kids[3 0 R]/Count 1>>%${v}\n` }),
  "a text in an object of its own": (v) =>
    file("<</Key 9 0 R>>", { 9: text(v) }),
  "a text in UTF-16": (v) =>
    file("9 0 R", {
      9: bytes(
        "<</Key(",
        ...[...wide(v)].map((one) => (one === 0x5c ? "\\\\" : [one])),
        ")>>",
      ),
    }),
  "a list of texts": (v) => file(`<</Key[${text(v)}]>>`),
  "a key": (v) => file(`<<${named(v)} 1>>`),
  "a name": (v) => file(`<</Key${named(v)}>>`),
  "the name of a style": (v) => file(`<</RoleMap<<${named(v)}/P>>>>`),
  "the name of an ink": (v) =>
    file(`[/Separation${named(v)}/DeviceCMYK 9 0 R]`),
  "the name of a font": (v) => file(`<</BaseFont${named(v)}>>`),
  "the name of a place": (v) => file(`<</Dests<<${named(v)}[3 0 R/Fit]>>>>`),
  "the name of a place in a tree": (v) =>
    file(`<</Names<</Dests<</Names[${text(v)}[3 0 R/Fit]]>>>>>>`),
  "a link to a file on the computer": (v) =>
    file(`<</S/URI/URI${text(`file:///${v}`)}>>`),
  "a link to another PDF": (v) => file(`<</S/GoToR/F${text(v)}/D[0/Fit]>>`),
  "a program to start": (v) => file(`<</S/Launch/Win<</F${text(v)}>>>>`),
  "a script": (v) => file(`<</S/JavaScript/JS${text(v)}>>`),
  "a packed script": (v) =>
    file("<</S/JavaScript/JS 9 0 R>>", {
      9: stream("/Filter/FlateDecode", new Uint8Array(deflateSync(bytes(v)))),
    }),
  "the values of marked words": (v) =>
    drawn(`/Span<</Author${text(v)}>>BDC EMC`),
  "the name of marked words": (v) => drawn(`${named(v)} BMC EMC`),
  "a comment between a page's instructions": (v) => drawn(`q %${v}\nQ`),
  "a page's small preview": (v) =>
    file("<</Thumb 9 0 R>>", { 9: stream("/Width 1/Height 1", v) }),
  "a colour profile in a PDF": (v) =>
    file("[/ICCBased 9 0 R]", { 9: stream("/N 3", profile(v)) }),
  "a comment in a scan": (v) =>
    file("9 0 R", {
      9: stream("/Subtype/Image/Filter/JBIG2Decode", jbig2(v)),
    }),
  "a comment in what scans share": (v) =>
    file("9 0 R", {
      8: stream("", jbig2(v)),
      9: stream(
        "/Subtype/Image/Filter/JBIG2Decode/DecodeParms<</JBIG2Globals 8 0 R>>",
        jbig2("Page"),
      ),
    }),
  "a comment in a JPEG 2000": (v) =>
    file("9 0 R", {
      9: stream("/Subtype/Image/Filter/JPXDecode", jpeg2000(v)),
    }),
  "a box in a JPEG 2000": (v) =>
    file("9 0 R", {
      9: stream(
        "/Subtype/Image/Filter/JPXDecode",
        box("jP  ", [13, 10, 0x87, 10]),
        box("xml ", v),
        box("jp2c", jpeg2000("Page")),
      ),
    }),
  "a colour profile in a JPEG 2000": (v) =>
    file("9 0 R", {
      9: stream(
        "/Subtype/Image/Filter/JPXDecode",
        box("jp2h", box("colr", [2, 0, 0], profile(v))),
        box("jp2c", jpeg2000("Page")),
      ),
    }),
  "the words of a small picture on a page": (v) =>
    drawn(`BI /W 1/H 1/Key ${text(v)} ID x EI`),
  "a comment in the letters of a font": (v) =>
    file("<</ToUnicode 9 0 R>>", {
      9: stream("", `/CIDInit /ProcSet findresource begin\n%${v}\nbegincmap`),
    }),
  "the colour profile of a photo in a PDF": (v) =>
    file("9 0 R", {
      9: stream(
        "/Subtype/Image/Filter/DCTDecode",
        jpeg(segment(0xe2, "ICC_PROFILE\0", [1, 1], profile(v)), FRAME, SCAN),
      ),
    }),
  "a photo in a PDF": (v) =>
    file("9 0 R", {
      9: stream(
        "/Subtype/Image/Filter/DCTDecode",
        jpeg(segment(0xfe, v), FRAME, SCAN),
      ),
    }),

  "a JPEG's EXIF": (v) =>
    jpeg(segment(0xe1, "Exif\0\0", artist(v)), FRAME, SCAN),
  "a JPEG's comment": (v) => jpeg(segment(0xfe, v), FRAME, SCAN),
  "a segment that a program added": (v) => jpeg(segment(0xe9, v), FRAME, SCAN),
  "a JPEG's colour profile": (v) =>
    jpeg(segment(0xe2, "ICC_PROFILE\0", [1, 1], profile(v)), FRAME, SCAN),
  "the maker of a colour profile": (v) =>
    jpeg(
      segment(0xe2, "ICC_PROFILE\0", [1, 1], profile(v, "dmnd")),
      FRAME,
      SCAN,
    ),
  "data behind a JPEG's note about its colours": (v) =>
    jpeg(segment(0xee, "Adobe", [0, 100, 0, 0, 0, 0, 0], v), FRAME, SCAN),
  "data after a JPEG": (v) => bytes(jpeg(FRAME, SCAN), v),
  "a PNG's text": picture,
  "a chunk that a program added": (v) => png(chunk("prVt", v), IDAT),
  "a PNG's colour profile": (v) =>
    png(
      chunk("iCCP", "ICC\0\0", new Uint8Array(deflateSync(profile(v)))),
      IDAT,
    ),
  "the name of a PNG's colour profile": (v) =>
    png(
      chunk("iCCP", `${v}\0\0`, new Uint8Array(deflateSync(profile("sRGB")))),
      IDAT,
    ),
  "the name of a palette in a PNG": (v) =>
    png(chunk("sPLT", `${v}\0`, [8]), IDAT),
  "a WebP's EXIF": (v) => webp(vp8x(8), VP8L, riff("EXIF", artist(v))),
  "a WebP's colour profile": (v) =>
    webp(vp8x(32), riff("ICCP", profile(v)), VP8L),
  "a WebP's chunk that a program added": (v) => webp(VP8L, riff("prVt", v)),
};

describe.each(Object.entries(KINDS))(
  "a %s is removed or named",
  (kind, make) => {
    const isPath = kind !== "name";
    let n = 0;
    const next = () => make((n += 1));

    test("in every attribute and element that Office's schemas leave free", async () => {
      const all = await tallied(`${kind}, Office`, async (tally) => {
        for (const { element, some } of inOffice(isPath, 5)) {
          const values = some.map((name) => [name, next()] as const);
          await count(
            tally,
            `${element} ${some.join(" ")}`,
            book(markup(element, values), { type: typeOf(element) }),
            values.map(([, value]) => value),
          );
        }
      });
      expect(all).toBeGreaterThan(2900);
    }, 60_000);

    test("in every kind of part that Office's schemas list", async () => {
      const all = await tallied(`${kind}, Office's parts`, async (tally) => {
        for (const [name, type] of Object.entries(places.parts)) {
          const planted = [next(), next(), next(), next(), next()] as const;
          const [attribute, inside, comment, outer, between] = planted;
          await count(
            tally,
            name,
            book(
              `<root own="${outer}">${between}<some value="${attribute}"/><some>${inside}</some><!--${comment}--></root>`,
              { type },
            ),
            planted,
          );
        }
      });
      expect(all).toBe(5 * 111);
    });

    test("in every key to which PDF's standard gives a text", async () => {
      const all = await tallied(`${kind}, PDF`, async (tally) => {
        for (const { kind: object, about, some } of inPdf(isPath, 5)) {
          const values = some.map((key) => [key, next()] as const);
          await count(
            tally,
            `${object} ${some.join(" ")}`,
            file(
              `<<${about}${values.map(([key, value]) => `/${key}${text(value)}`).join("")}>>`,
            ),
            values.map(([, value]) => value),
          );
        }
      });
      expect(all).toBeGreaterThan(400);
    });

    test("in every other place that a file has", async () => {
      const all = await tallied(`${kind}, other places`, async (tally) => {
        for (const [where, build] of Object.entries(OTHERS)) {
          const value = next();
          await count(tally, where, build(value), [
            // The name of a part can't hold every letter of a path.
            /^a part's|missing part$/u.test(where)
              ? value.replaceAll(/[:\\/]/gu, "_")
              : value,
          ]);
        }
      });
      expect(all).toBe(Object.keys(OTHERS).length);
    });
  },
);

test("the module's list of words is up to date with its source", () => {
  const read = (file: string) =>
    fs.readFileSync(path.join(import.meta.dir, "../records", file), "utf8");
  const words = new Set(
    [...read("src/words.blood").matchAll(/"([^"]+)"/gu)].map(
      ([, word]) => word,
    ),
  );
  const source = read("scripts/words.txt")
    .replaceAll(/^(?:#.*|\[\w+\])$/gmu, "")
    .match(/\p{L}{2,}/gu);
  expect((source ?? []).filter((word) => !words.has(word))).toEqual([]);
});

test("a day is removed or named wherever the standards let a text or a time stand", async () => {
  await tallied("day", async (tally) => {
    for (const { element, some } of inOffice(false, 1)) {
      const value = `${DAY}T10:11:12Z`;
      await count(
        tally,
        `${element} ${some.join(" ")}`,
        book(markup(element, [[some[0] ?? "", value]]), {
          type: typeOf(element),
        }),
        [value],
        () => DAY,
      );
    }
    for (const { kind, about, some } of inPdf(false, 1)) {
      const value = "D:19870605101112Z";
      await count(
        tally,
        `${kind} ${some.join(" ")}`,
        file(`<<${about}/${some[0] ?? ""}(${value})>>`),
        [value],
        () => DAY,
      );
    }
  });
}, 60_000);

// Content that a file marks as hidden, unused or cut away

const HIDDEN = "Quenby Zorvath 1200";
type Part = readonly [name: string, type: string, body: Bytes, kind?: string];

/** An Office file whose first part leads to the others by `rId1`, `rId2` and so on. A part without a kind has no link. */
const office = (first: Part, ...others: ReadonlyArray<Part>) => {
  const folder = path.dirname(first[0]);
  const types = [first, ...others].map(
    ([name, type]) =>
      `<Override PartName="/${name}" ContentType="${type.includes("/") ? type : `${TYPE}.${type}+xml`}"/>`,
  );
  const links = others.map(([name, , , kind = ""], at) =>
    kind === ""
      ? ""
      : `<Relationship Id="rId${String(at + 1)}" Type="${RELATION}/${kind}" Target="/${name}"/>`,
  );
  return zip({
    "[Content_Types].xml": `<Types><Default Extension="rels" ContentType="${PACKAGE}.relationships+xml"/>${types.join("")}</Types>`,
    "_rels/.rels": `<Relationships><Relationship Id="rId1" Type="${RELATION}/officeDocument" Target="${first[0]}"/></Relationships>`,
    [first[0]]: first[2],
    [`${folder}/_rels/${path.basename(first[0])}.rels`]: `<Relationships>${links.join("")}</Relationships>`,
    ...Object.fromEntries(others.map(([name, , body]) => [name, body])),
  });
};
const doc = (body: string, ...others: ReadonlyArray<Part>) =>
  office(
    [
      "word/document.xml",
      "wordprocessingml.document.main",
      `<w:document><w:body>${body}</w:body></w:document>`,
    ],
    ...others,
  );
/** A paragraph. `run` and `paragraph` are properties. */
const words = (text: string, run = "", paragraph = "") =>
  `<w:p><w:pPr>${paragraph}</w:pPr><w:r><w:rPr>${run}</w:rPr><w:t>${text}</w:t></w:r></w:p>`;
const styled = (styles: string): Part => [
  "word/styles.xml",
  "wordprocessingml.styles",
  `<w:styles>${styles}</w:styles>`,
  "styles",
];
const workbook = (
  sheet: string,
  { attributes = "", front = "", back = "" } = {},
  ...others: ReadonlyArray<Part>
) =>
  office(
    [
      "xl/workbook.xml",
      "spreadsheetml.sheet.main",
      `<workbook>${front}<sheets><sheet name="Sheet1" sheetId="1" r:id="rId1"${attributes}/></sheets>${back}</workbook>`,
    ],
    [
      "xl/worksheets/sheet1.xml",
      "spreadsheetml.worksheet",
      `<worksheet>${sheet}</worksheet>`,
      "worksheet",
    ],
    ...others,
  );
/** A cell with a text of its own. */
const cell = (place: string, text: string) =>
  `<c r="${place}" t="inlineStr"><is><t>${text}</t></is></c>`;
const strings = (...list: ReadonlyArray<string>): Part => [
  "xl/sharedStrings.xml",
  "spreadsheetml.sharedStrings",
  `<sst>${list.map((text) => `<si>${text}</si>`).join("")}</sst>`,
  "sharedStrings",
];
const inBook = (name: string, type: string, body: string) =>
  workbook("<sheetData/>", {}, [`xl/${name}.xml`, type, body, "other"]);
const show = (slide: string, attributes = "", ...others: ReadonlyArray<Part>) =>
  office(
    [
      "ppt/presentation.xml",
      "presentationml.presentation.main",
      '<p:presentation><p:sldIdLst><p:sldId id="256" r:id="rId1"/></p:sldIdLst></p:presentation>',
    ],
    [
      "ppt/slides/slide1.xml",
      "presentationml.slide",
      `<p:sld${attributes}>${slide}</p:sld>`,
      "slide",
    ],
    ...others,
  );
const letters = (text: string) =>
  `<p:txBody><a:p><a:r><a:t>${text}</a:t></a:r></a:p></p:txBody>`;
/** A picture in which the text stands among the pixels. */
const pixels = (text: string) =>
  png(chunk("IDAT", new Uint8Array(deflateSync(bytes(text), { level: 0 }))));
/** One page with these entries, and more objects from number 5 on. */
const paper = (
  page: string,
  more: Readonly<Record<number, Bytes>> = {},
  document = "",
  drawn = "0 0 5 5 re f",
) =>
  pdf({
    1: `<</Type/Catalog/Pages 2 0 R${document}>>`,
    2: "<</Type/Pages/Kids[3 0 R]/Count 1/MediaBox[0 0 90 90]>>",
    3: `<</Type/Page/Parent 2 0 R/Contents 4 0 R${page}>>`,
    4: stream("", drawn),
    ...more,
  });
const field = (extra: string) =>
  `<</Type/Annot/Subtype/Widget/FT/Tx/T(Text1)/Rect[1 1 9 9]${extra}>>`;
const layered = (text: string, standard: string, usage = "") =>
  paper(
    "/Resources<</Properties<</MC0 5 0 R>>>>",
    { 5: `<</Type/OCG/Name(Layer 1)${usage}>>` },
    `/OCProperties<</OCGs[5 0 R]/D<<${standard}>>>>`,
    `/OC /MC0 BDC (${text}) Tj EMC`,
  );
const CHART = "drawingml.chart";
const other = (isMarked: boolean, mark: string, rest = "") =>
  isMarked ? mark : rest;

/** Builds a file whose text only the mark hides, and the same file without the mark. */
type Marked = (text: string, isMarked: boolean) => Uint8Array;

/** The marks by the label that the report gives them. */
const MARKS: Readonly<Record<string, Readonly<Record<string, Marked>>>> = {
  "hidden objects": {
    "a shape on a slide": (v, on) =>
      show(
        `<p:sp><p:nvSpPr><p:cNvPr id="2" name="TextBox 1"${other(on, ' hidden="1"')}/></p:nvSpPr>${letters(v)}</p:sp>`,
      ),
    "a group of shapes on a slide": (v, on) =>
      show(
        `<p:grpSp><p:nvGrpSpPr><p:cNvPr id="2" name="Group 1" hidden="${other(on, "true", "false")}"></p:cNvPr></p:nvGrpSpPr><p:sp><p:nvSpPr><p:cNvPr id="3" name="TextBox 1"/></p:nvSpPr>${letters(v)}</p:sp></p:grpSp>`,
      ),
    "a chart on a slide": (v, on) =>
      show(
        `<p:graphicFrame><p:nvGraphicFramePr><p:cNvPr id="2" name="Chart 1"${other(on, ' hidden="1"')}><a:extLst/></p:cNvPr></p:nvGraphicFramePr><a:t>${v}</a:t></p:graphicFrame>`,
      ),
    "a picture on a slide": (v, on) =>
      show(
        "",
        "",
        [
          "ppt/slides/slide2.xml",
          "presentationml.slide",
          `<p:sld><p:pic><p:nvPicPr><p:cNvPr id="2" name="Picture 1"${other(on, ' hidden="1"')}/></p:nvPicPr></p:pic></p:sld>`,
          "other",
        ],
        ["ppt/media/image1.png", "image/png", pixels(v), "other"],
      ),
    "a drawing in Word": (v, on) =>
      doc(
        `<w:p><w:r><w:drawing><wp:anchor><wp:docPr id="1" name="Text Box 1"${other(on, ' hidden="1"')}/></wp:anchor></w:drawing></w:r></w:p>${words(v)}`,
      ),
    "an anchor in Word": (v, on) =>
      doc(
        `<w:p><w:r><w:drawing><wp:anchor hidden="${other(on, "1", "0")}"><wp:docPr id="1" name="Text Box 1"/></wp:anchor></w:drawing></w:r></w:p>${words(v)}`,
      ),
    "a shape in VML": (v, on) =>
      doc(
        `<w:p><w:r><w:pict><v:shape style="position:absolute;visibility:${other(on, "hidden", "visible")}"><v:textbox><w:txbxContent>${words(v)}</w:txbxContent></v:textbox></v:shape></w:pict></w:r></w:p>`,
      ),
    "a shape on a sheet": (v, on) =>
      inBook(
        "drawings/drawing1",
        "drawing",
        `<xdr:wsDr><xdr:sp><xdr:nvSpPr><xdr:cNvPr id="2" name="TextBox 1"${other(on, ' hidden="1"')}/></xdr:nvSpPr><a:t>${v}</a:t></xdr:sp></xdr:wsDr>`,
      ),
    "all objects of a workbook": (v, on) =>
      workbook(
        "<sheetData/>",
        {
          front: `<workbookPr showObjects="${other(on, "none", "all")}"/>`,
        },
        [
          "xl/drawings/drawing1.xml",
          "drawing",
          `<xdr:wsDr><a:t>${v}</a:t></xdr:wsDr>`,
          "other",
        ],
      ),
    "a part of an SVG": (v, on) =>
      book(
        `<svg xmlns="http://www.w3.org/2000/svg"><g display="${other(on, "none", "inline")}"><text>${v}</text></g></svg>`,
        { type: "image/svg+xml", name: "xl/media/image1.svg" },
      ),
    "a part of an SVG by its style": (v, on) =>
      book(
        `<svg xmlns="http://www.w3.org/2000/svg"><g style="visibility: ${other(on, "hidden", "visible")}"><text>${v}</text></g></svg>`,
        { type: "image/svg+xml", name: "xl/media/image1.svg" },
      ),
    "a picture that no longer fills a shape": (v, on) =>
      office(
        [
          "word/document.xml",
          "wordprocessingml.document.main",
          `<w:document><a:ext><${other(on, "a14:hiddenFill", "a14:fill")}><a:blipFill><a:blip r:embed="rId1"/></a:blipFill></${other(on, "a14:hiddenFill", "a14:fill")}></a:ext></w:document>`,
        ],
        ["word/media/image1.png", "image/png", pixels(v), "image"],
      ),
    "a picture behind the page": (v, on) =>
      office(
        [
          "word/document.xml",
          "wordprocessingml.document.main",
          '<w:document><w:background w:color="FFFFFF"><v:background><v:fill r:id="rId1"/></v:background></w:background></w:document>',
        ],
        ["word/media/image1.png", "image/png", pixels(v), "image"],
        [
          "word/settings.xml",
          "wordprocessingml.settings",
          `<w:settings>${other(on, "", "<w:displayBackgroundShape/>")}</w:settings>`,
          "settings",
        ],
      ),
  },
  "hidden sheets": {
    "a hidden sheet": (v, on) =>
      workbook(`<sheetData><row r="1">${cell("A1", v)}</row></sheetData>`, {
        attributes: other(on, ' state="veryHidden"'),
      }),
    "a workbook without a window": (v, on) =>
      workbook(`<sheetData><row r="1">${cell("A1", v)}</row></sheetData>`, {
        front: `<bookViews><workbookView${other(on, ' visibility="hidden"')}/></bookViews>`,
      }),
    "a second sheet in a workbook without tabs": (v, on) =>
      workbook(
        `<sheetData><row r="1">${cell("A1", v)}</row></sheetData>`,
        {
          front: `<bookViews><workbookView showSheetTabs="${other(on, "0", "1")}"/></bookViews>`,
          back: '<sheet name="Sheet2" r:id="rId2"/>',
        },
        [
          "xl/worksheets/sheet2.xml",
          "spreadsheetml.worksheet",
          "<worksheet/>",
          "worksheet",
        ],
      ),
  },
  "hidden slides": {
    "a hidden slide": (v, on) => show(letters(v), other(on, ' show="0"')),
  },
  "hidden rows or columns": {
    "a hidden row": (v, on) =>
      workbook(
        `<sheetData><row r="1"${other(on, ' hidden="1"')}>${cell("A1", v)}</row></sheetData>`,
      ),
    "a hidden column": (v, on) =>
      workbook(
        `<cols><col min="2" max="${other(on, "4", "2")}" hidden="1"/></cols><sheetData><row r="1">${cell("C1", v)}</row></sheetData>`,
      ),
    "a hidden column without places": (v, on) =>
      workbook(
        `<cols><col min="2" max="2" hidden="1"/></cols><sheetData><row>${other(on, "<c/>")}<c t="inlineStr"><is><t>${v}</t></is></c></row></sheetData>`,
      ),
    // What Excel writes after somebody hides the columns from D to the end.
    "a column up to the end of the sheet": (v, on) =>
      workbook(
        `<sheetFormatPr defaultColWidth="${other(on, "0", "9")}" defaultRowHeight="15"/><cols><col min="1" max="3" width="9"/><col min="7" max="16384" width="9" hidden="1"/></cols><sheetData><row r="5">${cell("F5", v)}</row></sheetData>`,
      ),
    "a hidden column whose place stands behind the cells": (v, on) =>
      workbook(
        `<sheetData><row r="1">${cell("B1", v)}</row></sheetData><cols><col min="2" max="2" hidden="${other(on, "1", "0")}"/></cols>`,
      ),
  },
  "cells whose format shows nothing": Object.fromEntries(
    (
      [
        ["a cell with this format", ' s="1"', "<xf/>"],
        ["a cell without a format of its own", "", ""],
      ] as const
    ).map(([where, own, before]) => [
      where,
      (v: string, on: boolean) =>
        workbook(
          `<sheetData><row r="1"><c r="A1" t="inlineStr"${own}><is><t>${v}</t></is></c></row></sheetData>`,
          {},
          [
            "xl/styles.xml",
            "spreadsheetml.styles",
            `<styleSheet><numFmts><numFmt numFmtId="164" formatCode="${other(on, ";;;", ";;;@")}"/></numFmts><cellStyleXfs><xf/></cellStyleXfs><cellXfs>${before}<xf numFmtId="164"/></cellXfs></styleSheet>`,
            "styles",
          ],
        ),
    ]),
  ),
  "cells under a merged cell": {
    "a cell in Excel": (v, on) =>
      workbook(
        `<sheetData><row r="1">${cell("A1", "Page")}</row><row r="2">${cell("B2", v)}</row></sheetData><mergeCells><mergeCell ref="A1:${other(on, "B2", "A2")}"/></mergeCells>`,
      ),
    "a cell in PowerPoint": (v, on) =>
      show(
        `<a:tbl><a:tr><a:tc gridSpan="2"/><a:tc${other(on, ' hMerge="1"')}><a:txBody><a:p><a:r><a:t>${v}</a:t></a:r></a:p></a:txBody></a:tc></a:tr></a:tbl>`,
      ),
    "a cell in Word": (v, on) =>
      doc(
        `<w:tbl><w:tr><w:tc><w:tcPr><w:vMerge${other(on, "", ' w:val="restart"')}/></w:tcPr>${words(v)}</w:tc></w:tr></w:tbl>`,
      ),
  },
  "hidden formulas": {
    "a formula on a protected sheet": (v, on) =>
      workbook(
        `<sheetData><row r="1"><c r="A1" s="1"><f>"${v}"&amp;1</f><v>1</v></c></row></sheetData><sheetProtection sheet="1"/>`,
        {},
        [
          "xl/styles.xml",
          "spreadsheetml.styles",
          `<styleSheet><cellXfs><xf/><xf><protection hidden="${other(on, "1", "0")}"/></xf></cellXfs></styleSheet>`,
          "styles",
        ],
      ),
  },
  "hidden names": {
    "a hidden name": (v, on) =>
      workbook("<sheetData/>", {
        back: `<definedNames><definedName name="Rate"${other(on, ' hidden="1"')}>"${v}"</definedName></definedNames>`,
      }),
  },
  "values of scenarios": {
    "a value for a scenario": (v, on) =>
      workbook(
        other(
          on,
          `<scenarios><scenario name="Good"><inputCells r="A1" val="${v}"/></scenario></scenarios>`,
          `<sheetData><row r="1">${cell("A1", v)}</row></sheetData>`,
        ),
      ),
  },
  "headings of tables that aren't shown": {
    "the name of a column": (v, on) =>
      inBook(
        "tables/table1",
        "spreadsheetml.table",
        `<table name="Table1" ref="A1:A2" headerRowCount="${other(on, "0", "1")}"><tableColumns><tableColumn id="1" name="${v}"/></tableColumns></table>`,
      ),
    "the label of a row of totals": (v, on) =>
      inBook(
        "tables/table1",
        "spreadsheetml.table",
        `<table name="Table1" ref="A1:A2"${other(on, "", ' totalsRowCount="1"')}><tableColumns><tableColumn id="1" name="Column1" totalsRowLabel="${v}"/></tableColumns></table>`,
      ),
  },
  "text that no cell uses": {
    "an entry in the list of texts": (v, on) =>
      workbook(
        `<sheetData><row r="1"><c r="A1" t="s"><v>0</v></c>${other(on, "", '<c r="B1" t="s"><v>1</v></c>')}</row></sheetData>`,
        {},
        strings("<t>Page</t>", `<r><t>${v}</t></r>`),
      ),
  },
  "copies of data for pivot tables": {
    "a record": (v, on) =>
      inBook(
        "pivotCache/pivotCacheRecords1",
        "spreadsheetml.pivotCacheRecords",
        `<pivotCacheRecords>${other(on, `<r><s v="${v}"/></r>`, `<?program ${v}?>`)}</pivotCacheRecords>`,
      ),
    "a value that records share": (v, on) =>
      inBook(
        "pivotCache/pivotCacheDefinition1",
        "spreadsheetml.pivotCacheDefinition",
        `<pivotCacheDefinition><cacheFields><cacheField name="Year"><sharedItems>${other(on, `<s v="${v}"/>`, `<?program ${v}?>`)}</sharedItems></cacheField></cacheFields></pivotCacheDefinition>`,
      ),
  },
  "cells from another workbook": {
    "a cell": (v, on) =>
      inBook(
        "externalLinks/externalLink1",
        "spreadsheetml.externalLink",
        `<externalLink><sheetData><row r="1"><cell r="A1">${other(on, `<v>${v}</v>`, `<?program ${v}?>`)}</cell></row></sheetData></externalLink>`,
      ),
  },
  "stored fields of data types and of pictures in cells": Object.fromEntries(
    ["rdrichvalue", "rdarray", "rdsupportingpropertybag"].map((name) => [
      name,
      (v: string, on: boolean) =>
        inBook(
          `richData/${name}`,
          `application/vnd.ms-excel.${name}+xml`,
          `<rvData><rv s="0">${other(on, `<v>${v}</v>`, `<v>5</v><?program ${v}?>`)}</rv></rvData>`,
        ),
    ]),
  ),
  "earlier values of cells": {
    "a changed cell": (v, on) =>
      inBook(
        "revisions/revisionLog1",
        "spreadsheetml.revisionLog",
        `<revisions><rcc rId="1" sId="1">${other(on, `<oc r="A1" t="inlineStr"><is><t>${v}</t></is></oc>`, `<?program ${v}?>`)}</rcc></revisions>`,
      ),
  },
  "hidden text": {
    "words in Word": (v, on) =>
      doc(words(v, `<w:vanish${other(on, "", ' w:val="0"')}/>`)),
    "words by their style": (v, on) =>
      doc(
        words(v, '<w:rStyle w:val="Strong"/>'),
        styled(
          `<w:style w:type="character" w:styleId="Quote"><w:rPr>${other(on, "<w:vanish/>")}</w:rPr></w:style><w:style w:type="character" w:styleId="Strong"><w:basedOn w:val="Quote"/></w:style>`,
        ),
      ),
    "words by their paragraph's style": (v, on) =>
      doc(
        words(v, "", '<w:pStyle w:val="Quote"/>'),
        styled(
          `<w:style w:type="paragraph" w:styleId="Quote"><w:rPr>${other(on, "<w:vanish/>")}</w:rPr></w:style>`,
        ),
      ),
    "words by the style that every paragraph has": (v, on) =>
      doc(
        words(v),
        styled(
          `<w:style w:type="paragraph" w:default="1" w:styleId="Normal"><w:rPr>${other(on, "<w:vanish/>")}</w:rPr></w:style>`,
        ),
      ),
    "words by the document's defaults": (v, on) =>
      doc(
        words(v),
        styled(
          `<w:docDefaults><w:rPrDefault><w:rPr>${other(on, "<w:vanish/>")}</w:rPr></w:rPrDefault></w:docDefaults>`,
        ),
      ),
    "words by their table's style": (v, on) =>
      doc(
        `<w:tbl><w:tblPr><w:tblStyle w:val="TableGrid"/></w:tblPr><w:tr><w:tc>${words(v)}</w:tc></w:tr></w:tbl>`,
        styled(
          `<w:style w:type="table" w:styleId="TableGrid"><w:rPr>${other(on, "<w:vanish/>")}</w:rPr></w:style>`,
        ),
      ),
    "a drawing between hidden words": (v, on) =>
      doc(
        `<w:p><w:r><w:rPr>${other(on, "<w:vanish/>")}</w:rPr><w:pict><v:shape><v:textbox><w:txbxContent>${words(v)}</w:txbxContent></v:textbox></v:shape></w:pict></w:r></w:p>`,
      ),
    "words in an equation": (v, on) =>
      doc(
        `<w:p><m:oMath><m:phant><m:phantPr><m:show m:val="${other(on, "0", "1")}"/></m:phantPr><m:e><m:r><m:t>${v}</m:t></m:r></m:e></m:phant></m:oMath></w:p>`,
      ),
  },
  "text below a collapsed heading": {
    "a heading": (v, on) =>
      doc(
        `${words("Heading", "", `<w15:collapsed${other(on, "", ' w:val="0"')}/>`)}${words(v)}`,
      ),
  },
  "deleted text and pictures in tracked changes": {
    "deleted words": (v, on) =>
      doc(
        other(
          on,
          `<w:p><w:del><w:r><w:delText>${v}</w:delText></w:r></w:del></w:p>`,
          `<w:p><w:ins><w:r><w:t>${v}</w:t></w:r></w:ins></w:p>`,
        ),
      ),
    "words that moved away": (v, on) =>
      doc(
        `<w:p><w:${other(on, "moveFrom", "moveTo")}><w:r><w:t>${v}</w:t></w:r></w:${other(on, "moveFrom", "moveTo")}></w:p>`,
      ),
    ...Object.fromEntries(
      (
        [
          ["a deleted picture", "del", "ins", "drawing"],
          ["a picture that moved away", "moveFrom", "moveTo", "drawing"],
          ["a deleted picture in VML", "del", "ins", "pict"],
          ["a deleted object", "del", "ins", "object"],
        ] as const
      ).map(([where, mark, rest, element]) => [
        where,
        (v: string, on: boolean) =>
          doc(
            `<w:p><w:${other(on, mark, rest)}><w:r><w:${element}><a:blip r:embed="rId1"/></w:${element}></w:r></w:${other(on, mark, rest)}></w:p>`,
            ["word/media/image1.png", "image/png", pixels(v), "image"],
          ),
      ]),
    ),
  },
  "building blocks": {
    "a block": (v, on) =>
      doc("<w:p/>", [
        "word/glossary/document.xml",
        "wordprocessingml.document.glossary",
        `<w:glossaryDocument><w:docParts><w:docPart><w:docPartPr><w:types><w:type w:val="${other(on, "autoTxt", "bbPlcHdr")}"/></w:types></w:docPartPr><w:docPartBody>${words(v)}</w:docPartBody></w:docPart></w:docParts></w:glossaryDocument>`,
        "glossaryDocument",
      ]),
  },
  "speaker notes": {
    "words below a slide": (v, on) =>
      show(other(on, "", letters(v)), "", [
        "ppt/notesSlides/notesSlide1.xml",
        "presentationml.notesSlide",
        `<p:notes>${other(on, letters(v), `<a:p><a:fld type="slidenum"><a:t>1</a:t></a:fld></a:p>`)}</p:notes>`,
        "notesSlide",
      ]),
    ...Object.fromEntries(
      (
        [
          ["a picture below a slide", "<p:pic><a:blip/></p:pic>"],
          ["a table or a chart below a slide", "<p:graphicFrame/>"],
          [
            "a shape filled with a picture below a slide",
            "<p:sp><a:blipFill><a:blip/></a:blipFill></p:sp>",
          ],
        ] as const
      ).map(([where, mark]) => [
        where,
        (v: string, on: boolean) =>
          show(
            "",
            "",
            [
              "ppt/notesSlides/notesSlide1.xml",
              "presentationml.notesSlide",
              // The small picture of the slide itself is no picture of its own.
              `<p:notes>${other(on, mark, '<p:sp><p:nvPr><p:ph type="sldImg"/></p:nvPr></p:sp>')}</p:notes>`,
              "notesSlide",
            ],
            ["ppt/media/image1.png", "image/png", pixels(v), "other"],
          ),
      ]),
    ),
  },
  "headers and footers that no page shows": {
    "a header of a document with another name": (v, on) =>
      office(
        [
          "word/document2.xml",
          "wordprocessingml.document.main",
          `<w:document><w:sectPr><w:headerReference w:type="first" r:id="rId1"/>${other(on, "", "<w:titlePg/>")}</w:sectPr></w:document>`,
        ],
        [
          "word/header1.xml",
          "wordprocessingml.header",
          `<w:hdr>${words(v)}</w:hdr>`,
          "header",
        ],
      ),
    ...Object.fromEntries(
      (
        [
          ["the first page's header", "header", "first"],
          ["the first page's footer", "footer", "first"],
          ["an even page's header", "header", "even"],
        ] as const
      ).map(([name, kind, type]) => [
        name,
        (v: string, on: boolean) =>
          doc(
            `<w:sectPr><w:${kind}Reference w:type="${type}" r:id="rId1"/>${other(!on && type === "first", "<w:titlePg/>")}</w:sectPr>`,
            [
              `word/${kind}1.xml`,
              `wordprocessingml.${kind}`,
              `<w:hdr>${words(v)}</w:hdr>`,
              kind,
            ],
            [
              "word/settings.xml",
              "wordprocessingml.settings",
              `<w:settings><w:evenAndOddHeaders w:val="${other(on, "0", "1")}"/></w:settings>`,
              "settings",
            ],
          ),
      ]),
    ),
    "the first page's header in Excel": (v, on) =>
      workbook(
        `<headerFooter differentFirst="${other(on, "0", "1")}"><firstHeader>&amp;C${v}</firstHeader></headerFooter>`,
      ),
    "an even page's footer in Excel": (v, on) =>
      workbook(
        `<headerFooter${other(on, "", ' differentOddEven="1"')}><evenFooter>&amp;C${v}</evenFooter></headerFooter>`,
      ),
  },
  "footnotes that no text refers to": Object.fromEntries(
    ["footnote", "endnote"].map((kind) => [
      `a ${kind}`,
      (v: string, on: boolean) =>
        doc(
          `<w:p><w:r><w:${kind}Reference w:id="${other(on, "1", "2")}"/></w:r></w:p>`,
          [
            `word/${kind}s.xml`,
            `wordprocessingml.${kind}s`,
            `<w:${kind}s><w:${kind} w:type="separator" w:id="0">${words("Page 9")}</w:${kind}><w:${kind} w:id="2">${words(v)}</w:${kind}></w:${kind}s>`,
            `${kind}s`,
          ],
        ),
    ]),
  ),
  "chart data that isn't drawn": {
    "a series that is filtered out": (v, on) =>
      inBook(
        "charts/chart1",
        CHART,
        `<c:chart><c15:${other(on, "filteredBarSeries", "ser")}><c:tx><c:v>${v}</c:v></c:tx></c15:${other(on, "filteredBarSeries", "ser")}></c:chart>`,
      ),
    "a hidden series of a newer chart": (v, on) =>
      inBook(
        "charts/chartEx1",
        "application/vnd.ms-office.chartex+xml",
        `<cx:chart><cx:series hidden="${other(on, "1", "0")}"><cx:tx><cx:v>${v}</cx:v></cx:tx></cx:series></cx:chart>`,
      ),
    "cells for labels that are off": (v, on) =>
      inBook(
        "charts/chart1",
        CHART,
        `<c:chart><c15:showDataLabelsRange val="${other(on, "0", "1")}"/><c15:datalabelsRange><c15:dlblRangeCache><c:pt idx="0"><c:v>${v}</c:v></c:pt></c15:dlblRangeCache></c15:datalabelsRange></c:chart>`,
      ),
    "a cell behind a chart": (v, on) =>
      behindChart(
        workbook(
          `<sheetData><row r="1">${cell("A1", "Page")}${cell("C1", v)}</row></sheetData>`,
        ),
        `Sheet1!$A$1:$${other(on, "B", "C")}$1`,
      ),
    "a cell on a second sheet behind a chart": (v, on) =>
      behindChart(
        workbook(
          `<sheetData><row r="1">${cell("A1", "Page")}</row></sheetData>`,
          { back: '<sheet name="Q1, \'26" r:id="rId2"/>' },
          [
            "xl/worksheets/sheet2.xml",
            "spreadsheetml.worksheet",
            `<worksheet><sheetData><row r="2">${cell("B2", v)}</row></sheetData></worksheet>`,
            "worksheet",
          ],
        ),
        `Sheet1!$A$1${other(on, "", ",'Q1, ''26'!$B$2")}`,
      ),
    ...Object.fromEntries(
      (
        [
          ["a note on a cell", "comments1", "spreadsheetml.comments"],
          ["a text box", "drawings/drawing1", "drawing"],
          ["a picture", "media/image1", "spreadsheetml.sheetMetadata"],
        ] as const
      ).map(([where, name, type]) => [
        `${where} behind a chart`,
        (v: string, on: boolean) =>
          behindChart(
            workbook("<sheetData/>", {}, [
              `xl/${other(on, name, "metadata")}.xml`,
              other(on, type, "spreadsheetml.sheetMetadata"),
              `<root><t>${v}</t></root>`,
              "other",
            ]),
          ),
      ]),
    ),
  },
  "cropped pictures, with the part that was cut away": Object.fromEntries(
    (
      [
        ["a picture on a slide", '<a:srcRect r="25000"/>', "<a:srcRect/>"],
        [
          "a picture in per cent",
          '<a:srcRect t="25%"/>',
          '<a:srcRect t="0%"/>',
        ],
        [
          "a picture that fills a shape",
          '<a:stretch><a:fillRect l="-9000"/></a:stretch>',
          '<a:stretch><a:fillRect l="9000"/></a:stretch>',
        ],
        [
          "a picture in VML",
          '<v:imagedata cropbottom="16384f"/>',
          '<v:imagedata cropbottom="0"/>',
        ],
        [
          "a picture in VML with a fraction",
          '<v:imagedata cropleft=".25"/>',
          '<v:imagedata cropleft="-.25"/>',
        ],
      ] as const
    ).map(([name, mark, rest]) => [
      name,
      (v: string, on: boolean) =>
        show(other(on, mark, rest), "", [
          "ppt/media/image1.png",
          "image/png",
          pixels(v),
          "other",
        ]),
    ]),
  ),
  "whole documents inside the file": {
    "a workbook on a slide": (v, on) =>
      show(other(on, "", letters(v)), "", [
        other(
          on,
          "ppt/embeddings/Microsoft_Excel_Worksheet1.xlsx",
          "ppt/tags/tag1.xml",
        ),
        other(on, `${TYPE}.spreadsheetml.sheet`, "presentationml.tags"),
        on
          ? workbook(`<sheetData><row r="1">${cell("A1", v)}</row></sheetData>`)
          : "<p:tagLst/>",
        "other",
      ]),
  },
  "parts that nothing in the file uses": {
    "a part without a link": (v, on) =>
      doc("<w:p/>", [
        "word/header1.xml",
        "wordprocessingml.header",
        `<w:hdr>${words(v)}</w:hdr>`,
        other(on, "", "other"),
      ]),
    "a slide that the list of slides leaves out": (v, on) =>
      show("", "", [
        "ppt/slides/slide2.xml",
        "presentationml.slide",
        `<p:sld>${letters(v)}</p:sld>`,
        other(on, "slide", "other"),
      ]),
    "a slide that the list leaves out, under another name": (v, on) =>
      office(
        [
          "ppt/presentation2.xml",
          "presentationml.presentation.main",
          `<p:presentation>${other(on, "", '<p:sldId id="256" r:id="rId1"/>')}</p:presentation>`,
        ],
        [
          "ppt/slides/slide1.xml",
          "presentationml.slide",
          `<p:sld>${letters(v)}</p:sld>`,
          "slide",
        ],
      ),
    "a picture that no element uses": (v, on) =>
      doc(
        `<w:p><w:r><w:drawing><a:blip r:embed="${other(on, "rId2", "rId1")}"/></w:drawing></w:r></w:p>`,
        ["word/media/image1.png", "image/png", pixels(v), "image"],
      ),
  },

  "hidden form fields": {
    "a hidden field": (v, on) =>
      paper("/Annots[5 0 R]", {
        5: field(`/V(${v})/F ${other(on, "2", "4")}`),
      }),
    "a field that only prints": (v, on) =>
      paper(`/Annots[${field(`/V(${v})/F ${other(on, "36", "4")}`)}]`),
    "a field on no page": (v, on) =>
      paper(
        other(on, "", "/Annots[5 0 R]"),
        { 5: field(`/V(${v})`) },
        "/AcroForm<</Fields[5 0 R]>>",
      ),
    "the value of a field for a password": (v, on) =>
      paper("/Annots[5 0 R]", {
        5: field(`/V(${v})/Ff ${other(on, "8192", "4096")}`),
      }),
  },
  "hidden notes and links": {
    "a hidden note": (v, on) =>
      paper(
        `/Annots[<</Type/Annot/Subtype/Text/Rect[1 1 9 9]/Contents(${v})/F ${other(on, "2", "28")}>>]`,
      ),
  },
  "layers that are off": {
    "a layer that is off": (v, on) =>
      layered(v, other(on, "/OFF[5 0 R]", "/OFF[]")),
    "a layer in a document where all are off": (v, on) =>
      layered(v, `/BaseState/OFF${other(on, "", "/ON[5 0 R]")}`),
    "a layer that is off by its use": (v, on) =>
      layered(
        v,
        "/AS[<</Event/View/Category[/View]/OCGs[5 0 R]>>]",
        `/Usage<</View<</ViewState/${other(on, "OFF", "ON")}>>>>`,
      ),
    "words that show while a layer is off": (v, on) =>
      paper(
        "/Resources<</Properties<</MC0 6 0 R>>>>",
        {
          5: "<</Type/OCG/Name(Layer 1)>>",
          6: `<</Type/OCMD/OCGs[5 0 R]/P/${other(on, "AllOff", "AllOn")}>>`,
        },
        "/OCProperties<</OCGs[5 0 R]/D<<>>>>",
        `/OC /MC0 BDC (${v}) Tj EMC`,
      ),
  },
  "hidden pages": {
    "a page to copy": (v, on) =>
      paper(
        "",
        { 5: "<</Type/Template/Contents 6 0 R>>", 6: stream("", `(${v}) Tj`) },
        `/Names<</${other(on, "Templates", "Pages")}<</Names[(Page) 5 0 R]>>>>`,
      ),
    "a page that is marked as hidden": (v, on) =>
      paper(`/Hid ${other(on, "true", "false")}`, {}, "", `(${v}) Tj`),
  },
  "cropped pages, with the part that was cut away": {
    "the edge of a page": (v, on) =>
      paper(
        `/CropBox[0 0 90 ${other(on, "45.5", "89.9")}]`,
        {},
        "",
        `(${v}) Tj`,
      ),
    "the edge of a page whose corners are given the other way": (v, on) =>
      paper(`/CropBox[90 90 ${other(on, "12 0", "0 0")}]`, {}, "", `(${v}) Tj`),
  },
  "pictures that no page draws": {
    "a picture among the resources": (v, on) =>
      paper(
        "/Resources<</XObject<</Im1 5 0 R/Im2 6 0 R>>>>",
        {
          5: stream("/Subtype/Image/Width 1/Height 1", v),
          6: stream("/Subtype/Image/Width 1/Height 1", "Page"),
        },
        "",
        `q /Im2 Do Q${other(on, "", " /Im1 Do")}`,
      ),
    "another version of a picture": (v, on) =>
      paper(
        "/Resources<</XObject<</Im1 5 0 R>>>>",
        {
          5: stream(
            `/Subtype/Image/Width 1/Height 1/${other(on, "Alternates[<</Image 6 0 R>>]", "SMask 6 0 R")}`,
            "Page",
          ),
          6: stream("/Subtype/Image/Width 1/Height 1", v),
        },
        "",
        "/Im1 Do",
      ),
  },
  "words that a page holds but doesn't show": {
    "words without colour": (v, on) =>
      paper("", {}, "", `BT ${other(on, "3", "0")} Tr (${v}) Tj ET`),
  },
};

/** A slide with a chart that draws the cells of a formula, and the workbook behind it. */
function behindChart(inside: Uint8Array, formula = "Sheet1!$A$1") {
  return zip({
    ...unzipped(
      show(
        "",
        "",
        [
          "ppt/charts/chart1.xml",
          CHART,
          `<c:chart><c:f>${formula.replaceAll("&", "&amp;")}</c:f><c:externalData r:id="rId1"/></c:chart>`,
          "other",
        ],
        [
          "ppt/embeddings/Microsoft_Excel_Worksheet1.xlsx",
          `${TYPE}.spreadsheetml.sheet`,
          inside,
        ],
      ),
    ),
    "ppt/charts/_rels/chart1.xml.rels": `<Relationships><Relationship Id="rId1" Type="${RELATION}/package" Target="../embeddings/Microsoft_Excel_Worksheet1.xlsx"/></Relationships>`,
  });
}
/** The file with another text in one of its parts. */
function withPart(
  file: Uint8Array,
  name: string,
  change: (part: string) => string,
) {
  return zip({ ...unzipped(file), [name]: change(unzip(file)[name] ?? "") });
}
/** The parts of a ZIP as bytes. */
function unzipped(archive: Uint8Array) {
  return Object.fromEntries(
    Object.entries(unzip(archive)).map(([name, part]) => [name, bytes(part)]),
  );
}

/** A part, an object, a page, or the name that a program shows for a sheet, a layer or a cell. */
const PLACE =
  /(?:xl|word|ppt)\/|object \d|page 1|: (?:Sheet1|Layer 1|Rate|Templates|(?:foot|end)note 2|the workbook's window|all but the open one, because the tabs are off)$/u;

const MARKED = Object.entries(MARKS).flatMap(([label, plants]) =>
  Object.entries(plants).map(([where, build]) => ({ label, where, build })),
);

describe.each(MARKED)("$label: $where", ({ label, build }) => {
  const look = async (isMarked: boolean) => {
    const planted = build(HIDDEN, isMarked);
    expect(textOf(planted)).toContain(HIDDEN);
    const { report, bytes: after } = await clean(planted);
    return { report, after };
  };

  test("stays, and the report names its place without its words", async () => {
    const { report, after } = await look(true);
    expect(textOf(after)).toContain(HIDDEN);
    const kept = report.kept.filter(({ what }) => what.startsWith(label));
    expect(kept).toHaveLength(1);
    expect(`${kept[0]?.what ?? ""}: ${kept[0]?.value ?? ""}`).toMatch(PLACE);
    expect(JSON.stringify(report)).not.toContain("Quenby");
  });

  test("isn't named without the mark", async () => {
    const { report } = await look(false);
    expect(report.kept.filter(({ what }) => what.startsWith(label))).toEqual(
      [],
    );
  });
});

/** Texts of nothing but words that the format uses too, behind a mark that leaves out what programs write there. */
const EVERYDAY = ["Merge with Block", "Stop the process", "Decision", "7"];
const BEHIND: Readonly<Record<string, string>> = {
  "words in Word": "hidden text",
  "words below a slide": "speaker notes",
  "the first page's header": "headers and footers that no page shows",
  "the first page's header in Excel": "headers and footers that no page shows",
  "the name of a column": "headings of tables that aren't shown",
  "the label of a row of totals": "headings of tables that aren't shown",
  rdrichvalue: "stored fields of data types and of pictures in cells",
  "a cell behind a chart": "chart data that isn't drawn",
};

test.each(
  Object.entries(BEHIND).flatMap(([where, label]) =>
    EVERYDAY.map((text) => ({ where, label, text })),
  ),
)("$where counts when it says $text", async ({ where, label, text }) => {
  const { report } = await clean(
    MARKS[label]?.[where]?.(text, true) ?? new Uint8Array(),
  );
  const isPageNumber = text === "7" && /header|rdrich/u.test(where);
  expect(report.kept.map(({ what }) => what)).toEqual(
    isPageNumber ? [] : [label],
  );
});

test("every list of phrases is in the order in which the module searches it", () => {
  const source = fs.readFileSync(
    path.join(import.meta.dir, "../records/src/phrases.blood"),
    "utf8",
  );
  const lists = source.split("pub const ").slice(1);
  expect(lists).toHaveLength(5);
  for (const list of lists) {
    const phrases = [...list.matchAll(/"([^"]+)"/gu)].map(
      ([, one = ""]) => one,
    );
    expect(phrases).toEqual(
      phrases.toSorted((a, b) =>
        Buffer.compare(Buffer.from(a), Buffer.from(b)),
      ),
    );
  }
});

describe("the cells that a chart's formula names", () => {
  const book = (names = "") =>
    workbook(
      `<sheetData><row r="2">${cell("B2", "Quenby")}</row></sheetData>`,
      { back: names },
    );
  const isNamed = async (formula: string, names = "") => {
    const { report } = await clean(behindChart(book(names), formula));
    return report.kept.some(
      ({ what }) => what === "chart data that isn't drawn",
    );
  };

  test.each([
    "Sheet1!$B$2",
    "Sheet1!B2",
    "SHEET1!$A$1:$C$3",
    "'Sheet1'!$B$1:$B$2",
    "[Book 1.xlsx]Sheet1!$B$2",
    "'[Book 1.xlsx]Sheet1'!$B$2",
    "Sheet1!$B:$B",
    "Sheet1!$2:$2",
    "(Sheet1!$A$1,Sheet1!$B$2)",
    "(Sheet1!$A$1:$A$9,Sheet1!$A$1:$A$9,Sheet1!$B$1:$B$9)",
  ])("%s takes in B2", async (formula) => {
    expect(await isNamed(formula)).toBe(false);
  });

  test.each([
    "Sheet1!$A$1:$A$9",
    "Sheet1!$C$1:$XFD$9",
    "Sheet1!$B$1",
    "Sheet1!$B$3:$B$9",
    "Sheet1!$A:$A",
    "Sheet1!$3:$9",
    "Sheet2!$B$2",
    "(Sheet1!$A$1:$A$9,Sheet1!$C$1:$C$9)",
    "Series",
    "",
  ])("%s leaves it out", async (formula) => {
    expect(await isNamed(formula)).toBe(true);
  });

  test("end with the formula's last row, also below another value", async () => {
    const isNamed = async (formula: string) => {
      const { report } = await clean(
        behindChart(
          workbook(
            `<sheetData><row r="1">${cell("B1", "Quenby")}</row><row r="2">${cell("B2", "Quenby")}</row></sheetData>`,
          ),
          formula,
        ),
      );
      return report.kept.length > 0;
    };
    expect(await isNamed("Sheet1!$B$1:$B$2")).toBe(false);
    expect(await isNamed("Sheet1!$B$1")).toBe(true);
  });

  test("hold a text of the workbook's list, where the reading of a word says nothing", async () => {
    const isNamed = async (entry: string) => {
      const { report } = await clean(
        behindChart(
          workbook(
            '<sheetData><row r="2"><c r="B2" t="s"><v>1</v></c></row></sheetData>',
            {},
            strings("<t>Quenby</t>", entry),
          ),
        ),
      );
      return report.kept.some(
        ({ what }) => what === "chart data that isn't drawn",
      );
    };
    expect(await isNamed("<r><t>Colu</t></r><r><t>mbus</t></r>")).toBe(true);
    expect(await isNamed("<r><t>Colu</t></r><r><t>mn1</t></r>")).toBe(false);
    expect(await isNamed("<t> </t><rPh><t>Quenby</t></rPh>")).toBe(false);
  });

  test("can't be told for two sheets in one part", async () => {
    const two = '<sheet name="Sheet2" r:id="rId1"/>';
    const formula = "(Sheet1!$B$2,Sheet2!$B$2)";
    expect(await isNamed(formula)).toBe(false);
    expect(await isNamed(formula, two)).toBe(true);
  });

  test("can stand under a name of the workbook", async () => {
    const names =
      '<definedNames><definedName name="Values">Sheet1!$B$2</definedName></definedNames>';
    expect(await isNamed("Sheet1!Values", names)).toBe(false);
    expect(await isNamed("[0]!values", names)).toBe(false);
    expect(await isNamed("Sheet1!Other", names)).toBe(true);
  });

  test("are those of every chart with the same workbook", async () => {
    const parts = unzipped(behindChart(book(), "Sheet1!$A$1"));
    const second = (formula: string) =>
      zip({
        ...parts,
        "ppt/charts/chart2.xml": bytes(
          `<c:chart><c:f>${formula}</c:f><c:externalData r:id="rId1"/></c:chart>`,
        ),
        "ppt/charts/_rels/chart2.xml.rels":
          parts["ppt/charts/_rels/chart1.xml.rels"] ?? "",
        "[Content_Types].xml": Buffer.from(parts["[Content_Types].xml"] ?? "")
          .toString()
          .replace(
            "</Types>",
            `<Override PartName="/ppt/charts/chart2.xml" ContentType="${TYPE}.${CHART}+xml"/></Types>`,
          ),
      });
    const named = async (formula: string) =>
      (await clean(second(formula))).report.kept.map(({ what }) => what);
    expect(await named("Sheet1!$B$2")).not.toContain(
      "chart data that isn't drawn",
    );
    expect(await named("Sheet1!$B$3")).toContain("chart data that isn't drawn");
  });
});

test("every place in the module's table has a plant", () => {
  const source = fs.readFileSync(
    path.join(import.meta.dir, "../records/src/hidden.blood"),
    "utf8",
  );
  const table = source.slice(
    source.indexOf("pub fn label("),
    source.indexOf("// Marks that aren't named"),
  );
  const labels = [...table.matchAll(/^ +\.\w+ => "([^"]+)",$/gmu)].map(
    ([, label]) => label,
  );
  expect(labels.length).toBeGreaterThan(30);
  expect(new Set(labels)).toEqual(new Set(Object.keys(MARKS)));
});

describe("the day of the last save in a deck's date fields", () => {
  const dated = (type: string, name: string, field = "datetimeFigureOut") => {
    const day = `<p:sp><p:txBody><a:p><a:fld id="{0A1B2C3D-0000-4000-8000-000000000000}" type="${field}"><a:rPr lang="en-GB"/><a:t>5 June 1987</a:t></a:fld><a:r><a:t>Click to edit</a:t></a:r></a:p></p:txBody></p:sp>`;
    return type === "slide"
      ? show(day)
      : show("", "", [
          `ppt/${name}/part1.xml`,
          `presentationml.${type}`,
          `<p:root>${day}</p:root>`,
          "other",
        ]);
  };

  test.each([
    ["slideLayout", "slideLayouts"],
    ["slideMaster", "slideMasters"],
    ["notesMaster", "notesMasters"],
    ["handoutMaster", "handoutMasters"],
    ["notesSlide", "notesSlides"],
  ])(
    "goes from a %s, where PowerPoint writes today's",
    async (type, folder) => {
      const file = dated(type, folder);
      const { report, bytes: after } = await clean(file);
      expect(report.records).toEqual([
        {
          kind: "day of the last save",
          place: "date fields on layouts, masters and notes pages",
          bytes: 11,
          fields: [{ name: "day", value: "5 June 1987" }],
        },
      ]);
      // Nothing else in the part changes.
      const name = `ppt/${folder}/part1.xml`;
      expect(unzip(after)[name]).toBe(
        unzip(file)[name]?.replace("5 June 1987", "") ?? "",
      );
      expect((await clean(after)).report.records).toEqual([]);
    },
  );

  test("is named on a slide, where another program may draw it", async () => {
    const { report, bytes: after } = await clean(dated("slide", "slides"));
    expect(report).toMatchObject({
      records: [],
      kept: [{ what: "days in date fields on slides", value: "5 June 1987" }],
    });
    expect(textOf(after)).toContain("5 June 1987");
  });

  test("stays in any other field", async () => {
    const { report, bytes: after } = await clean(
      dated("slideLayout", "slideLayouts", "footer"),
    );
    expect(report).toMatchObject({ records: [], kept: [] });
    expect(textOf(after)).toContain("5 June 1987");
  });

  test("goes from a real deck, which then ends in no records", async () => {
    const { report, bytes: after } = await clean(fixture("slides.pptx"));
    expect(
      report.records.find(({ kind }) => kind === "day of the last save")
        ?.fields,
    ).toEqual([{ name: "day", value: "9/24/2010" }]);
    expect(textOf(after)).not.toContain("9/24/2010");
    expect((await clean(after)).report).toMatchObject({
      records: [],
      kept: [],
    });
  });
});

test("a file can't write a line of its own into the report", async () => {
  const line = "1&#10;x.docx (DOCX): no records&#x1b;[2K&#x2028;&#x202e;";
  const planted = [
    // The id of a footnote, the target of a link, the name of a header, and that of a sheet.
    doc("<w:p/>", [
      "word/footnotes.xml",
      "wordprocessingml.footnotes",
      `<w:footnotes><w:footnote w:id="${line}">${words("5")}</w:footnote></w:footnotes>`,
      "footnotes",
    ]),
    withPart(doc("<w:p/>"), "word/_rels/document.xml.rels", (part) =>
      part.replace(
        "</Relationships>",
        `<Relationship Id="rId9" Type="${RELATION}/image" Target="${line}"/></Relationships>`,
      ),
    ),
    workbook("<sheetData/>", {
      back: `<sheet name="${line}" state="hidden" r:id="rId1"/>`,
    }),
    doc("<w:p/>", [
      "word/x\ny.docx (DOCX): no records\x1b[2K",
      "wordprocessingml.header",
      "<w:hdr/>",
    ]),
  ];
  for (const file of planted) {
    const { report } = await clean(file);
    const values = JSON.stringify(report.kept);
    expect(values).toContain("(DOCX): no records");
    expect(values).not.toMatch(CONTROL);
  }
});

/** A control character, which JSON writes as an escape, or a sign that breaks a line or turns its direction. */
const CONTROL = /\\|[\u007f-\u009f\u2028-\u202e]/u;

test("a part's name can't write a line of its own where it stands in a record or a refusal", async () => {
  const name = "word/x\ny.docx (DOCX): no records\x1b[2K.bin";
  const { report } = await clean(
    doc("<w:p/>", [
      name,
      "application/vnd.openxmlformats-officedocument.spreadsheetml.printerSettings",
      "Quenby",
      "printerSettings",
    ]),
  );
  expect(report.records).toMatchObject([
    { place: "word/x y.docx (DOCX): no records [2K.bin" },
  ]);
  const reason = await refused(
    doc("<w:p/>", [name, "application/octet-stream", "Quenby", "other"]),
  );
  expect(reason).toContain("word/x y.docx (DOCX): no records [2K.bin");
  expect(reason).not.toMatch(CONTROL);
});

/** Marks that ordinary files have, though nothing is hidden by them. The module's table gives the reason for each. */
const ORDINARY: Readonly<Record<string, () => Uint8Array>> = {
  "a layout that no slide uses": () =>
    show("", "", [
      "ppt/slideLayouts/slideLayout1.xml",
      "presentationml.slideLayout",
      `<p:sldLayout>${letters("Title")}</p:sldLayout>`,
      "slideLayout",
    ]),
  "the window of a cell's note": () =>
    workbook("<sheetData/>", {}, [
      "xl/drawings/vmlDrawing1.vml",
      "application/vnd.openxmlformats-officedocument.vmlDrawing",
      '<xml><v:shape style="visibility:hidden"><x:ClientData ObjectType="Note"/></v:shape></xml>',
      "vmlDrawing",
    ]),
  "the shape beside a button": () =>
    inBook(
      "drawings/drawing1",
      "drawing",
      '<xdr:wsDr><xdr:cNvPr id="2" name="Button 1" hidden="1"><a:extLst><a:ext><a14:compatExt spid="_x0000_s1025"/></a:ext></a:extLst></xdr:cNvPr></xdr:wsDr>',
    ),
  "a table of contents": () => doc(words("5", "<w:webHidden/>")),
  "the end of a paragraph": () =>
    doc(words("Page 5", "", "<w:rPr><w:vanish/></w:rPr>")),
  "words that were hidden before a tracked change": () =>
    doc(
      words("Page 5", "<w:rPrChange><w:rPr><w:vanish/></w:rPr></w:rPrChange>"),
    ),
  "words behind an empty piece that is hidden": () =>
    doc(
      "<w:p><w:r><w:rPr><w:vanish/></w:rPr></w:r><w:r><w:t>Page 5</w:t></w:r></w:p>",
    ),
  "the hidden lines around a form from a web page": () =>
    doc(
      `${words("Top of Form", "<w:vanish/>")}${words("Nederst p&#xE5; formularen", "<w:vanish/>")}`,
    ),
  "notes of nothing but spaces": () =>
    show("", "", [
      "ppt/notesSlides/notesSlide1.xml",
      "presentationml.notesSlide",
      `<p:notes>${letters(" \xc2\xa0&#xA0; &#160;")}</p:notes>`,
      "notesSlide",
    ]),
  "a workbook without tabs that has one sheet": () =>
    workbook("<sheetData/>", {
      front: '<bookViews><workbookView showSheetTabs="0"/></bookViews>',
    }),
  "columns without a width where every cell stands in another one": () =>
    workbook(
      `<sheetFormatPr defaultColWidth="0"/><cols><col min="1" max="2" width="9"/></cols><sheetData><row r="1">${cell("B1", "Page 5")}<c r="C1" s="1"/></row></sheetData>`,
    ),
  "an empty cell whose format shows nothing": () =>
    workbook('<sheetData><row r="1"><c r="A1" s="0"/></row></sheetData>', {}, [
      "xl/styles.xml",
      "spreadsheetml.styles",
      '<styleSheet><numFmts><numFmt numFmtId="164" formatCode=";;;"/></numFmts><cellXfs><xf numFmtId="164"/></cellXfs></styleSheet>',
      "styles",
    ]),
  "the workbook behind a new chart": () =>
    behindChart(
      workbook(
        `<sheetData><row r="1">${cell("A1", " ")}${cell("B1", "Series 1")}${cell("C1", "Column1")}</row><row r="2">${cell("A2", "Category 1")}<c r="B2"><v>4.3</v></c></row><row r="9">${cell("A9", "To resize chart data range, drag lower right corner of range.")}</row></sheetData>`,
      ),
      "(Sheet1!$A$2,Sheet1!$B$1:$B$2)",
    ),
  "a second copy for older programs": () =>
    doc(
      `<mc:AlternateContent><mc:Choice>${words("Page 5")}</mc:Choice><mc:Fallback>${words("Page 5")}</mc:Fallback></mc:AlternateContent>`,
    ),
  "a name that a filter writes": () =>
    workbook("<sheetData/>", {
      back: '<definedNames><definedName name="_xlnm._FilterDatabase" hidden="1">Sheet1!$A$1:$B$5</definedName><definedName name="_xlchart.v1.0" hidden="1">Sheet1!$A$1</definedName></definedNames>',
    }),
  "the reading of a Japanese word": () =>
    workbook(
      '<sheetData><row r="1"><c r="A1" t="s"><v>0</v></c></row></sheetData>',
      {},
      // Without its word, the second reading says nothing.
      strings(
        "<t>Page</t><rPh><t>Page</t></rPh>",
        "<t></t><rPh><t>Page</t></rPh>",
      ),
    ),
  "an empty row and an empty column": () =>
    workbook(
      '<cols><col min="2" max="16384" hidden="1"/></cols><sheetData><row r="1" hidden="1"><c r="A1" s="1"/></row></sheetData>',
    ),
  "a merged cell with nothing below": () =>
    workbook(
      `<sheetData><row r="1">${cell("A1", "Page 5")}<c r="B1"/></row></sheetData><mergeCells><mergeCell ref="A1:B1"/></mergeCells>`,
    ),
  "a crop that is only rounding": () =>
    show('<a:srcRect l="50" r="0"/><v:imagedata cropleft="20f"/>'),
  "a first page's header with only a page's number": () =>
    doc(
      '<w:sectPr><w:headerReference w:type="first" r:id="rId1"/></w:sectPr>',
      [
        "word/header1.xml",
        "wordprocessingml.header",
        "<w:hdr><w:p><w:r><w:instrText>PAGE</w:instrText></w:r><w:r><w:t>Page</w:t></w:r></w:p></w:hdr>",
        "header",
      ],
    ),
  "styles that the menu leaves out": () =>
    doc(
      words("Page 5"),
      styled(
        '<w:style w:type="character" w:styleId="Strong"><w:semiHidden/><w:hidden/></w:style>',
      ),
    ),
  "a table without a row of totals": () =>
    inBook(
      "tables/table1",
      "spreadsheetml.table",
      '<table name="Table1" ref="A1:A2"><tableColumns><tableColumn id="1" name="Column1"/></tableColumns></table>',
    ),
  "a new table without its row of headings": () =>
    inBook(
      "tables/table1",
      "spreadsheetml.table",
      '<table name="Table1" ref="A1:A2" headerRowCount="0"><tableColumns><tableColumn id="1" name="Column12" totalsRowLabel="Total"/></tableColumns></table>',
    ),
  "a header in Excel with only a page's number": () =>
    workbook(
      '<headerFooter><firstHeader>&amp;C&amp;"Arial,Bold"&amp;12&amp;K123456Page &amp;P of &amp;N</firstHeader></headerFooter>',
    ),
  "a drawing that a path cuts": () =>
    paper("", {}, "", "q 0 0 5 5 re W n 0 0 90 90 re f Q"),
  "a page's visible box around all of it": () =>
    paper("/CropBox[0 0 90 90]", {}, "", "0 0 5 5 re f"),
  "a note's window": () =>
    paper(
      "/Annots[<</Type/Annot/Subtype/Popup/Rect[1 1 9 9]/F 2/Open false>>]",
    ),
  "a layer that is on": () => layered("Page", "/ON[5 0 R]"),
};

test.each(Object.entries(ORDINARY))(
  "%s hides nothing",
  async (_where, build) => {
    expect((await clean(build())).report).toMatchObject({
      records: [],
      kept: [],
    });
  },
);
