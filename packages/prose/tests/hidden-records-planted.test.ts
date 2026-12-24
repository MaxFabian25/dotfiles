/**
 * Plants a name, a path and a day in every place that the standards let hold free text, and reads the cleaned file without
 * the module. `places.json` comes from the standards' own data, so a place that the module forgot is still in it.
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
import { clean } from "./hidden-records-module.ts";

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
const SEEN = new Set(
  "a:t w:t m:t x:t xltc:text p:text cx:pt x:v c:v xr:v x15:v xlrd:v xlrd2:v cx:v".split(
    " ",
  ),
);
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
  "cells of another workbook": (v) =>
    book(`<externalLink><cell><v>${v}</v></cell></externalLink>`, {
      type: `${TYPE}.spreadsheetml.externalLink+xml`,
    }),
  "the data of a pivot table": (v) =>
    book(`<records><r><s v="${v}"/></r></records>`, {
      type: `${TYPE}.spreadsheetml.pivotCacheRecords+xml`,
    }),
  "who refreshed a pivot table": (v) =>
    book(`<pivotCacheDefinition refreshedBy="${v}"/>`),
  "who asks to open a workbook read-only": (v) =>
    book("<a/>", { workbook: `<fileSharing userName="${v}"/>` }),
  "a hidden sheet": (v) =>
    book("<a/>", { workbook: `<sheet name="${v}" state="hidden"/>` }),
  "speaker notes": (v) =>
    book(`<p:notes><a:t>${v}</a:t></p:notes>`, {
      type: `${TYPE}.presentationml.notesSlide+xml`,
    }),
  "deleted text": (v) => book(`<w:del><w:delText>${v}</w:delText></w:del>`),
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
