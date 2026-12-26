import { describe, expect, test } from "bun:test";
import { deflateSync, inflateSync } from "node:zlib";
import {
  ARTIST,
  bytes,
  chunk,
  FRAME,
  IDAT,
  JFIF,
  jpeg,
  ORIENTATION,
  png,
  riff,
  SCAN,
  segment,
  tiff,
  TURNED,
  u16le,
  u32,
  u32le,
  VP8L,
  vp8x,
  webp,
} from "./hidden-records-files.ts";
import { clean, fixture, found, refused } from "./hidden-records-module.ts";

/** Checks that a file loses its records and nothing else. */
const expectClean = async (
  file: Uint8Array,
  records: ReadonlyArray<string>,
  after: Uint8Array,
) => {
  expect(await found(file)).toEqual([...records]);
  expect((await clean(file)).bytes).toEqual(after);
};

const XMP =
  '<x:xmpmeta><rdf:Description xmp:CreatorTool="Paint 1"><dc:creator><rdf:Seq><rdf:li>Ann</rdf:li><rdf:li>Bo</rdf:li></rdf:Seq></dc:creator></rdf:Description></x:xmpmeta>';
const XMP_FOUND = "XMP dc:creator=Ann, Bo xmp:CreatorTool=Paint 1";
const CREDENTIALS = bytes(
  "\0\0\0\x20jumb....c2pa",
  "\x74claim_generator_info",
  [0x81, 0xa1],
  "\x64name\x65Maker",
);
const CREDENTIALS_FOUND = "C2PA content credentials claim generator=Maker";

test.each(["dc:creator", "xmp:CreatorTool"])(
  "a title that mentions %s hides nobody's name",
  async (name) => {
    for (const title of [
      `<dc:title>How ${name} works, "in short"</dc:title>`,
      `<rdf:Description dc:title="How ${name} works" rdf:about="x"/>`,
    ]) {
      const records = await found(
        png(chunk("iTXt", "XML:com.adobe.xmp\0\0\0\0\0", title + XMP), IDAT),
      );
      expect(records.join("\n")).toContain("dc:creator=Ann, Bo");
      expect(records.join("\n")).toContain("xmp:CreatorTool=Paint 1");
    }
  },
);

describe("PNG", () => {
  const LOOK = [
    chunk("gAMA", u32(45455)),
    chunk("iCCP", "profile\0\0", [1, 2]),
    chunk("pHYs", u32(11811), u32(11811), [1]),
    chunk("tRNS", [0, 1, 0, 2, 0, 3]),
  ];

  test("loses each kind of record and keeps the look", async () => {
    await expectClean(
      bytes(
        png(
          ...LOOK,
          chunk("tEXt", "Software\0Paint 1"),
          chunk("zTXt", "Author\0\0", deflateSync("Ann")),
          chunk("iTXt", "XML:com.adobe.xmp\0\0\0\0\0", XMP),
          chunk("tIME", [7, 234, 12, 24, 13, 5, 9]),
          chunk("caBX", CREDENTIALS),
          chunk("eXIf", tiff(ARTIST)),
          chunk("prVt", "secret"),
          IDAT,
        ),
        "after",
      ),
      [
        "text Software=Paint 1",
        "text Author=Ann",
        XMP_FOUND,
        "time modified=2026-12-24 13:05:09",
        CREDENTIALS_FOUND,
        "EXIF Artist=Ann",
        "program data",
        "data after the picture",
      ],
      png(...LOOK, IDAT),
    );
  });

  test("stays the right way up", async () => {
    const file = png(chunk("eXIf", tiff(ORIENTATION, ARTIST)), IDAT);
    await expectClean(
      file,
      ["EXIF Artist=Ann"],
      png(chunk("eXIf", TURNED), IDAT),
    );
    expect((await clean(file)).report.kept).toEqual([
      { what: "orientation", value: "6" },
    ]);
  });

  test("a real file keeps its pixels", async () => {
    const pixels = (file: Uint8Array) => {
      const at = Buffer.from(file).indexOf("IDAT");
      const size = Buffer.from(file).readUInt32BE(at - 4);
      return inflateSync(file.subarray(at + 4, at + 4 + size));
    };
    const file = fixture("remote-manifest.png");
    const after = (await clean(file)).bytes;
    expect(after.length).toBeLessThan(file.length);
    expect(pixels(after)).toEqual(pixels(file));
  });

  test.each([
    [
      "a wrong checksum",
      png(IDAT).with(20, 9),
      "DAMAGED: The file is damaged: the chunk IHDR has a wrong checksum.",
    ],
    ["no picture", png(), "DAMAGED: The file is damaged: it holds no picture."],
    [
      "data in its last chunk",
      bytes(png(IDAT).subarray(0, -12), chunk("IEND", "Ann")),
      "DAMAGED: The file is damaged: the chunk IEND is too long.",
    ],
    [
      "data behind a number",
      png(chunk("gAMA", u32(45455), "Ann"), IDAT),
      "DAMAGED: The file is damaged: the chunk gAMA is too long.",
    ],
    [
      "a chunk it needs that is unknown",
      png(chunk("CgBI", [0]), IDAT),
      "UNSUPPORTED: The file holds a chunk CgBI that the picture needs, which this tool can't look into.",
    ],
    [
      "a brightness map",
      png(chunk("gdAT", [0]), chunk("eXIf", tiff(ARTIST)), IDAT),
      "UNSUPPORTED: The file holds a brightness map for HDR screens, which this tool can't look into. So it still holds its records: EXIF (Artist: Ann).",
    ],
  ])("is left alone with %s", async (_name, file, reason) => {
    expect(await refused(file)).toBe(reason);
  });
});

describe("JPEG", () => {
  const ICC = segment(0xe2, "ICC_PROFILE\0", [1, 1, 5]);
  const ADOBE = segment(0xee, "Adobe", [0, 100, 0, 0, 0, 0, 1]);
  const jumbf = (sequence: number, data: Uint8Array) =>
    segment(0xeb, "JP", [0, 1], u32(sequence), "\0\0\0\x20jumb", data);

  test("loses each kind of record and keeps the look", async () => {
    await expectClean(
      bytes(
        jpeg(
          JFIF,
          segment(0xe1, "Exif\0\0", tiff(ARTIST)),
          segment(0xe1, "http://ns.adobe.com/xap/1.0/\0", XMP),
          ICC,
          segment(
            0xed,
            "Photoshop 3.0\x008BIM",
            [4, 4, 0, 0],
            u32(8),
            [0x1c, 2, 80, 0, 3],
            "Ann",
          ),
          jumbf(1, CREDENTIALS.subarray(0, 30)),
          jumbf(2, CREDENTIALS.subarray(30)),
          segment(0xec, "Ducky\0", [1]),
          ADOBE,
          FRAME,
          segment(0xfe, "made by Ann"),
          SCAN,
        ),
        "after",
      ),
      [
        "EXIF Artist=Ann",
        XMP_FOUND,
        "IPTC By-line=Ann",
        "program data name=Ducky",
        "comment comment=made by Ann",
        CREDENTIALS_FOUND,
        "data after the picture",
      ],
      jpeg(JFIF, ICC, ADOBE, FRAME, SCAN),
    );
  });

  test("keeps the orientation, the pixel density and the colours of its EXIF", async () => {
    const { report, bytes: after } = await clean(fixture("camera.jpg"));
    expect(report.records.map(({ kind }) => kind)).toEqual([
      "EXIF",
      "IPTC",
      "XMP",
    ]);
    expect(report.kept).toEqual([{ what: "pixel density", value: "" }]);
    expect(Buffer.from(after).includes("Canon")).toBe(false);
    const turned = segment(0xe1, "Exif\0\0", TURNED);
    await expectClean(
      jpeg(segment(0xe1, "Exif\0\0", tiff(ORIENTATION, ARTIST)), FRAME, SCAN),
      ["EXIF Artist=Ann"],
      jpeg(turned, FRAME, SCAN),
    );
  });

  // The folder at 38 belongs to the EXIF, and the one at 56 names the colours.
  const folder = (
    tag: number,
    kind: number,
    count: number,
    value: Uint8Array,
  ) => bytes(u16le(1), u16le(tag), u16le(kind), u32le(count), value, u32le(0));
  test("keeps the colours that its EXIF names", async () => {
    const exif = bytes(
      tiff(ARTIST, [0x8769, 4, 1, u32le(38)]),
      folder(0xa005, 4, 1, u32le(56)),
      folder(1, 2, 4, bytes("R03\0")),
    );
    const { report } = await clean(
      jpeg(segment(0xe1, "Exif\0\0", exif), FRAME, SCAN),
    );
    expect(report.records[0]?.fields).toEqual([
      { name: "Artist", value: "Ann" },
    ]);
    expect(report.kept).toEqual([{ what: "colour space", value: "Adobe RGB" }]);
  });

  test("is read once when its EXIF points back to itself", async () => {
    const exif = tiff(ARTIST, [0x8769, 4, 1, u32le(8)]);
    const { report } = await clean(
      jpeg(segment(0xe1, "Exif\0\0", exif), FRAME, SCAN),
    );
    expect(report.records[0]?.fields.length).toBeLessThan(4);
  });

  test("loses the small preview in its header and keeps the density", async () => {
    await expectClean(
      jpeg(
        segment(0xe0, "JFIF\0", [1, 1, 1, 1, 44, 1, 44, 1, 1], [7, 7, 7]),
        FRAME,
        SCAN,
      ),
      ["small preview"],
      jpeg(JFIF, FRAME, SCAN),
    );
  });

  test("names who signed real credentials", async () => {
    const records = await found(fixture("credentials.jpg"));
    expect(records.some((record) => record.startsWith("C2PA"))).toBe(true);
  });

  test.each([
    [
      "the layers of a JPEG XT",
      jpeg(segment(0xeb, "JP", [0, 1], u32(1), u32(16), "RESI"), FRAME, SCAN),
      "UNSUPPORTED: The file holds the extra layers of a JPEG XT, which this tool can't look into.",
    ],
    [
      "a brightness map",
      jpeg(
        segment(0xe1, "Exif\0\0", tiff(ARTIST)),
        segment(0xe1, "http://ns.adobe.com/xap/1.0/\0", "hdrgm:Version"),
        segment(0xfe, "Hi"),
        FRAME,
        SCAN,
      ),
      "UNSUPPORTED: The file holds a brightness map for HDR screens, which this tool can't look into. So it still holds its records: EXIF (Artist: Ann), XMP, comment (comment: Hi).",
    ],
    [
      "no picture",
      jpeg(JFIF),
      "DAMAGED: The file is damaged: it holds no picture.",
    ],
  ])("is left alone with %s", async (_name, file, reason) => {
    expect(await refused(file)).toBe(reason);
  });
});

describe("WebP", () => {
  test("loses each kind of record, also inside a frame, and says so in its header", async () => {
    const frame = (...chunks: ReadonlyArray<Uint8Array>) =>
      riff("ANMF", new Uint8Array(16), ...chunks);
    const ICCP = riff("ICCP", [1, 2, 3]);
    await expectClean(
      bytes(
        webp(
          vp8x(0x2e),
          ICCP,
          riff("ANIM", [0, 0, 0, 0, 0, 0]),
          frame(VP8L, riff("note", "Ann")),
          riff("EXIF", "Exif\0\0", tiff(ARTIST)),
          riff("XMP ", XMP),
          riff("C2PA", CREDENTIALS),
          riff("PRVT", "secret"),
        ),
        "after",
      ),
      [
        "program data",
        "EXIF Artist=Ann",
        XMP_FOUND,
        CREDENTIALS_FOUND,
        "program data",
        "data after the picture",
      ],
      webp(vp8x(0x22), ICCP, riff("ANIM", [0, 0, 0, 0, 0, 0]), frame(VP8L)),
    );
    await expectClean(
      webp(vp8x(0x08), VP8L, riff("EXIF", tiff(ORIENTATION, ARTIST))),
      ["EXIF Artist=Ann"],
      webp(vp8x(0x08), VP8L, riff("EXIF", TURNED)),
    );
  });

  test("has no room behind the numbers in its header", async () => {
    expect(
      await refused(webp(riff("VP8X", new Uint8Array(10), "Ann!"), VP8L)),
    ).toBe("DAMAGED: The file is damaged: its header is in the wrong place.");
    expect(
      await found(webp(vp8x(2), riff("ANIM", new Uint8Array(6), "Ann!"), VP8L)),
    ).toEqual(["program data"]);
  });

  test("a real file loses its XMP", async () => {
    expect((await found(fixture("xmp.webp"))).length).toBeGreaterThan(0);
  });
});

test.each([
  ["PNG", png(chunk("tEXt", "Author\0Ann"), IDAT)],
  ["JPEG", jpeg(JFIF, FRAME, SCAN)],
  ["WebP", webp(vp8x(0), VP8L)],
])("a cut-off %s is never called clean", async (_name, whole) => {
  for (let length = 0; length < whole.length; length += 1)
    expect(await refused(whole.subarray(0, length))).toMatch(
      /^(?:TRUNCATED|UNKNOWN|DAMAGED): /u,
    );
});
