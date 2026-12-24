/** Builds small files with chosen records in them, so that a test can say what has to go and what has to stay. */
import { deflateRawSync, deflateSync, inflateRawSync } from "node:zlib";

type Part = string | Uint8Array | ReadonlyArray<number>;

export const bytes = (...parts: ReadonlyArray<Part>): Uint8Array =>
  new Uint8Array(
    Buffer.concat(
      parts.map((part) =>
        typeof part === "string"
          ? Buffer.from(part, "latin1")
          : Buffer.from(Uint8Array.from(part)),
      ),
    ),
  );

const numberOf = (value: number, size: 2 | 4, isLittle = false): Uint8Array => {
  const out = new Uint8Array(size);
  const view = new DataView(out.buffer);
  if (size === 2) view.setUint16(0, value, isLittle);
  else view.setUint32(0, value, isLittle);
  return out;
};
export const u16 = (value: number) => numberOf(value, 2);
export const u32 = (value: number) => numberOf(value, 4);
export const u16le = (value: number) => numberOf(value, 2, true);
export const u32le = (value: number) => numberOf(value, 4, true);

// PNG

export const chunk = (name: string, ...data: ReadonlyArray<Part>) => {
  const body = bytes(...data);
  const named = bytes(name, body);
  return bytes(u32(body.length), named, u32(Bun.hash.crc32(named)));
};
export const IHDR = chunk("IHDR", u32(1), u32(1), [8, 2, 0, 0, 0]);
export const IDAT = chunk("IDAT", deflateSync(Uint8Array.of(0, 9, 8, 7)));
export const png = (...chunks: ReadonlyArray<Uint8Array>) =>
  bytes("\x89PNG\r\n\x1a\n", IHDR, ...chunks, chunk("IEND"));

// JPEG. The module never unpacks the picture, so its scan can be any bytes, a restart and a stuffed zero included.

export const segment = (marker: number, ...data: ReadonlyArray<Part>) => {
  const body = bytes(...data);
  return bytes([0xff, marker], u16(body.length + 2), body);
};
export const JFIF = segment(
  0xe0,
  "JFIF\0",
  [1, 1, 1],
  u16(300),
  u16(300),
  [0, 0],
);
export const FRAME = segment(0xc0, [8, 0, 1, 0, 1, 1, 1, 0x11, 0]);
export const SCAN = bytes(
  segment(0xda, [1, 1, 0, 0, 63, 0]),
  [1, 2, 0xff, 0, 3, 0xff, 0xd0, 4],
);
export const jpeg = (...segments: ReadonlyArray<Uint8Array>) =>
  bytes([0xff, 0xd8], ...segments, [0xff, 0xd9]);

// WebP

export const riff = (name: string, ...data: ReadonlyArray<Part>) => {
  const body = bytes(...data);
  return bytes(name, u32le(body.length), body, body.length % 2 ? [0] : []);
};
export const vp8x = (flags: number) =>
  riff("VP8X", [flags, 0, 0, 0], [0, 0, 0, 0, 0, 0]);
export const VP8L = riff("VP8L", [0x2f, 0, 0, 0, 0]);
export const webp = (...chunks: ReadonlyArray<Uint8Array>) => {
  const body = bytes("WEBP", ...chunks);
  return bytes("RIFF", u32le(body.length), body);
};

// EXIF

/** An EXIF with the given entries. Each is a tag, a kind, a count and four bytes of value. */
export const tiff = (
  ...entries: ReadonlyArray<readonly [number, number, number, Uint8Array]>
) =>
  bytes(
    "II*\0",
    u32le(8),
    u16le(entries.length),
    ...entries.flatMap(([tag, kind, count, value]) => [
      u16le(tag),
      u16le(kind),
      u32le(count),
      value,
    ]),
    u32le(0),
  );
export const ORIENTATION = [0x0112, 3, 1, u32le(6)] as const;
export const ARTIST = [0x013b, 2, 4, bytes("Ann\0")] as const;
/** What the module writes for a picture that lies on its side. */
export const TURNED = tiff(ORIENTATION);

// Pictures that only a document holds

export const emfRecord = (kind: number, ...data: ReadonlyArray<Part>) => {
  const body = bytes(...data);
  const rest = new Uint8Array((4 - (body.length % 4)) % 4);
  return bytes(u32le(kind), u32le(8 + body.length + rest.length), body, rest);
};
/** An EMF whose header leads to a description behind it. */
export const emf = (records: ReadonlyArray<Uint8Array>, description = "") => {
  const words = new Uint8Array(Buffer.from(description, "utf16le"));
  return bytes(
    emfRecord(
      1,
      new Uint8Array(32),
      " EMF",
      new Uint8Array(16),
      u32le(description.length),
      u32le(description === "" ? 0 : 88),
      new Uint8Array(20),
      words,
    ),
    ...records,
    emfRecord(14, new Uint8Array(12)),
  );
};
/** A WMF with one note. It counts in pairs of bytes. */
export const wmf = (note: string | Uint8Array) => {
  const body = bytes(note, new Uint8Array(note.length % 2));
  return bytes(
    [1, 0, 9, 0, 0, 3],
    new Uint8Array(12),
    u32le(5 + body.length / 2),
    [0x26, 6, 15, 0],
    u16le(body.length),
    body,
    u32le(3),
    [0, 0],
  );
};
/** The end of a page, and a comment. */
export const jbig2 = (value: string) =>
  bytes(
    u32(0),
    [49, 0, 1],
    u32(0),
    u32(1),
    [62, 0, 1],
    u32(value.length + 4),
    u32(0x20000000),
    value,
  );
export const jpeg2000 = (value: string) =>
  bytes(
    [0xff, 0x4f, 0xff, 0x64],
    u16(value.length + 4),
    [0, 1],
    value,
    [0xff, 0x90, 0, 0],
  );
export const box = (name: string, ...data: ReadonlyArray<Part>) => {
  const body = bytes(...data);
  return bytes(u32(8 + body.length), name, body);
};
// Office

/** A ZIP as Office writes it, without times. Each part is packed unless `isStored`. */
export const zip = (
  parts: Readonly<Record<string, Part>>,
  { time = 0, isStored = false, flags = 0 } = {},
) => {
  const front: Array<Uint8Array> = [];
  const list: Array<Uint8Array> = [];
  let at = 0;
  for (const [name, part] of Object.entries(parts)) {
    const data = bytes(part);
    const packed = isStored ? data : new Uint8Array(deflateRawSync(data));
    const common = bytes(
      u16le(20),
      u16le(flags),
      u16le(isStored ? 0 : 8),
      u16le(time),
      u16le(0x21),
      u32le(Bun.hash.crc32(data)),
      u32le(packed.length),
      u32le(data.length),
      u16le(name.length),
      u16le(0),
    );
    const own = bytes("PK\x03\x04", common, name, packed);
    front.push(own);
    list.push(
      bytes(
        "PK\x01\x02",
        u16le(20),
        common,
        new Uint8Array(10),
        u32le(at),
        name,
      ),
    );
    at += own.length;
  }
  const size = list.reduce((sum, { length }) => sum + length, 0);
  const count = u16le(list.length);
  return bytes(
    ...front,
    ...list,
    "PK\x05\x06\0\0\0\0",
    count,
    count,
    u32le(size),
    u32le(at),
    u16le(0),
  );
};

// PDF

type Objects = Readonly<Record<number, Part>>;

export const stream = (dict: string, ...data: ReadonlyArray<Part>) => {
  const body = bytes(...data);
  return bytes(
    `<<${dict}/Length ${body.length}>>\nstream\n`,
    body,
    "\nendstream",
  );
};

/** Adds objects and an index to a file, as a program does that saves a new version behind the old one. */
export const version = (
  before: Uint8Array,
  objects: Objects,
  trailer = "/Root 1 0 R",
) => {
  let file = before;
  let table = "xref\n";
  for (const [number, body] of Object.entries(objects)) {
    table += `${number} 1\n${String(file.length).padStart(10, "0")} 00000 n \n`;
    file = bytes(file, `${number} 0 obj\n`, body, "\nendobj\n");
  }
  const size = Math.max(...Object.keys(objects).map(Number)) + 1;
  return bytes(
    file,
    `${table}trailer\n<</Size ${size}${trailer}>>\nstartxref\n${file.length}\n%%EOF\n`,
  );
};
export const HEADER = "%PDF-1.7\n%\xe2\xe3\xcf\xd3\n";
export const pdf = (objects: Objects, trailer?: string) =>
  version(bytes(HEADER), objects, trailer);

/** The same with the objects in a stream, and with the index in another. */
export const packedPdf = (
  objects: Readonly<Record<number, string>>,
  trailer = "/Root 1 0 R",
  isStored = false,
) => {
  const pack = (data: Uint8Array) =>
    isStored ? data : new Uint8Array(deflateSync(data));
  const filter = isStored ? "" : "/Filter/FlateDecode";
  const numbers = Object.keys(objects).map(Number);
  const last = Math.max(...numbers);
  let list = "";
  let bodies = "";
  for (const number of numbers) {
    list += `${number} ${bodies.length} `;
    bodies += `${objects[number]} `;
  }
  const front = bytes(
    HEADER,
    `${last + 1} 0 obj\n`,
    stream(
      `/Type/ObjStm/N ${numbers.length}/First ${list.length}${filter}`,
      pack(bytes(list, bodies)),
    ),
    "\nendobj\n",
  );
  const rows = Array.from({ length: last + 3 }, (_, number) => {
    const place = numbers.indexOf(number);
    if (place >= 0) return bytes([2], u32(last + 1), [place]);
    if (number > last)
      return bytes(
        [1],
        u32(number > last + 1 ? front.length : HEADER.length),
        [0],
      );
    return bytes([0], u32(0), [0]);
  });
  return bytes(
    front,
    `${last + 2} 0 obj\n`,
    stream(
      `/Type/XRef/Size ${last + 3}/W[1 4 1]${trailer}${filter}`,
      pack(bytes(...rows)),
    ),
    `\nendobj\nstartxref\n${front.length}\n%%EOF\n`,
  );
};

/** The parts of a ZIP, as text of one character for each byte. */
export const unzip = (file: Uint8Array): Record<string, string> => {
  const data = Buffer.from(file);
  const end = data.lastIndexOf("PK\x05\x06");
  const parts: Record<string, string> = {};
  let at = data.readUInt32LE(end + 16);
  for (let left = data.readUInt16LE(end + 10); left > 0; left -= 1) {
    const nameSize = data.readUInt16LE(at + 28);
    const name = data.toString("latin1", at + 46, at + 46 + nameSize);
    const start = data.readUInt32LE(at + 42);
    const from =
      start +
      30 +
      data.readUInt16LE(start + 26) +
      data.readUInt16LE(start + 28);
    const packed = data.subarray(from, from + data.readUInt32LE(at + 20));
    parts[name] = (
      data.readUInt16LE(at + 10) === 0 ? packed : inflateRawSync(packed)
    ).toString("latin1");
    at +=
      46 + nameSize + data.readUInt16LE(at + 30) + data.readUInt16LE(at + 32);
  }
  return parts;
};
