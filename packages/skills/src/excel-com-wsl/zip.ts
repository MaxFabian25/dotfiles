// Reads and writes the zip files that hold .xlsx workbooks, as Python's zipfile did for test_fixtures.py: each part
// by its name, stored or deflated, with no zip64.
import * as zlib from "node:zlib";

export interface Part {
  readonly name: string;
  readonly data: Uint8Array;
}

const END = 0x06054b50; // end of central directory record
const CENTRAL = 0x02014b50; // central directory file header
const LOCAL = 0x04034b50; // local file header

// The parts of a zip file, in the order its central directory lists them.
export const readZip = (bytes: Uint8Array): Array<Part> => {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let end = bytes.length - 22;
  while (end >= 0 && view.getUint32(end, true) !== END) {
    end -= 1;
  }
  if (end < 0) {
    throw new Error("not a zip file: no end of central directory");
  }
  const count = view.getUint16(end + 10, true);
  let at = view.getUint32(end + 16, true);
  const parts: Array<Part> = [];
  for (let index = 0; index < count; index += 1) {
    if (view.getUint32(at, true) !== CENTRAL) {
      throw new Error("not a zip file: a damaged central directory");
    }
    const method = view.getUint16(at + 10, true);
    const size = view.getUint32(at + 20, true);
    const nameLength = view.getUint16(at + 28, true);
    const extraLength = view.getUint16(at + 30, true);
    const commentLength = view.getUint16(at + 32, true);
    const local = view.getUint32(at + 42, true);
    const name = new TextDecoder().decode(
      bytes.subarray(at + 46, at + 46 + nameLength),
    );
    if (view.getUint32(local, true) !== LOCAL) {
      throw new Error(`not a zip file: no local header for ${name}`);
    }
    const start =
      local +
      30 +
      view.getUint16(local + 26, true) +
      view.getUint16(local + 28, true);
    const stored = bytes.subarray(start, start + size);
    if (method !== 0 && method !== 8) {
      throw new Error(`${name} is compressed by method ${String(method)}`);
    }
    parts.push({
      name,
      data: method === 0 ? stored.slice() : zlib.inflateRawSync(stored),
    });
    at += 46 + nameLength + extraLength + commentLength;
  }
  return parts;
};

// A zip file of these parts, each deflated, as zipfile.ZIP_DEFLATED wrote them.
export const writeZip = (parts: ReadonlyArray<Part>): Uint8Array => {
  const chunks: Array<Uint8Array> = [];
  const central: Array<Uint8Array> = [];
  let offset = 0;
  for (const part of parts) {
    const name = new TextEncoder().encode(part.name);
    const data = zlib.deflateRawSync(part.data);
    const crc = zlib.crc32(part.data);
    const header = new Uint8Array(30 + name.length);
    const local = new DataView(header.buffer);
    local.setUint32(0, LOCAL, true);
    local.setUint16(4, 20, true);
    local.setUint16(6, 0x0800, true); // the name is UTF-8
    local.setUint16(8, 8, true);
    local.setUint16(10, 0, true);
    local.setUint16(12, 0x21, true); // 1980-01-01
    local.setUint32(14, crc, true);
    local.setUint32(18, data.length, true);
    local.setUint32(22, part.data.length, true);
    local.setUint16(26, name.length, true);
    header.set(name, 30);
    const entry = new Uint8Array(46 + name.length);
    const listed = new DataView(entry.buffer);
    listed.setUint32(0, CENTRAL, true);
    listed.setUint16(4, 20, true);
    listed.setUint16(6, 20, true);
    listed.setUint16(8, 0x0800, true);
    listed.setUint16(10, 8, true);
    listed.setUint16(14, 0x21, true);
    listed.setUint32(16, crc, true);
    listed.setUint32(20, data.length, true);
    listed.setUint32(24, part.data.length, true);
    listed.setUint16(28, name.length, true);
    listed.setUint32(42, offset, true);
    entry.set(name, 46);
    chunks.push(header, data);
    central.push(entry);
    offset += header.length + data.length;
  }
  const size = central.reduce((total, entry) => total + entry.length, 0);
  const end = new Uint8Array(22);
  const record = new DataView(end.buffer);
  record.setUint32(0, END, true);
  record.setUint16(8, parts.length, true);
  record.setUint16(10, parts.length, true);
  record.setUint32(12, size, true);
  record.setUint32(16, offset, true);
  return Buffer.concat([...chunks, ...central, end]);
};
