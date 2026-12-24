/** Ways to damage a file so that a parser's deeper checks still get to see it. */
import { bytes, unzip, zip } from "../../tests/hidden-records-files.ts";

/** What only a fault in the module gives. Every other code is a reason to leave the file alone. */
export const FAULTS = new Set(["STOPPED", "INVALID_REPLY", "SECOND_LOOK"]);

export type Random = (below: number) => number;

/** Mulberry32: the same numbers again for the same seed. */
export function randomFrom(seed: number): Random {
  let state = seed >>> 0;
  return (below) => {
    state = (state + 0x6d2b79f5) >>> 0;
    let mixed = Math.imul(state ^ (state >>> 15), state | 1);
    mixed ^= mixed + Math.imul(mixed ^ (mixed >>> 7), mixed | 61);
    return ((((mixed ^ (mixed >>> 14)) >>> 0) / 2 ** 32) * below) | 0;
  };
}

const EDGES = [0, 1, 2, 0x7f, 0x80, 0xfe, 0xff];
const LONG_EDGES = [0, 1, 0x7fffffff, 0x80000000, 0xfffffffe, 0xffffffff];

const joined = (...parts: ReadonlyArray<Uint8Array>): Uint8Array =>
  new Uint8Array(Buffer.concat(parts));

/** Half of the changes hit the first 4 KB, where most formats keep the lengths. */
const place = (length: number, random: Random) =>
  random(random(2) === 0 ? Math.min(length, 4096) : length);

function change(bytes: Uint8Array, random: Random): Uint8Array {
  const at = place(bytes.length, random);
  switch (random(6)) {
    case 0:
      bytes[at] = random(256);
      return bytes;
    case 1:
      bytes[at] = EDGES[random(EDGES.length)] ?? 0;
      return bytes;
    case 2: {
      if (at + 4 > bytes.length) return bytes;
      const value = LONG_EDGES[random(LONG_EDGES.length)] ?? 0;
      new DataView(bytes.buffer, bytes.byteOffset).setUint32(
        at,
        value,
        random(2) === 0,
      );
      return bytes;
    }
    case 3:
      return bytes.slice(0, at);
    case 4: {
      const end = Math.min(bytes.length, at + 1 + random(64));
      return joined(bytes.subarray(0, at), bytes.subarray(end));
    }
    default: {
      const end = Math.min(bytes.length, at + 1 + random(256));
      return joined(bytes.subarray(0, end), bytes.subarray(at));
    }
  }
}

const PNG = [0x89, 0x50, 0x4e, 0x47];

/** Gives each PNG chunk a right checksum again, or the reader would stop at the first one. */
function repairPng(bytes: Uint8Array) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.length);
  let at = 8;
  while (at + 12 <= bytes.length) {
    const end = at + 8 + view.getUint32(at);
    if (end + 4 > bytes.length) return;
    view.setUint32(end, Bun.hash.crc32(bytes.subarray(at + 4, end)));
    at = end + 4;
  }
}

/** Damages one or two parts of an Office file and packs them again, so that the readers behind the ZIP see the damage. */
function damageParts(original: Uint8Array, random: Random): Uint8Array {
  const parts = unzip(original);
  const names = Object.keys(parts);
  for (let left = 1 + random(2); left > 0; left -= 1) {
    const name = names[random(names.length)] ?? "";
    const part = Uint8Array.from(Buffer.from(parts[name] ?? "", "latin1"));
    if (part.length > 0)
      parts[name] = Buffer.from(change(part, random)).toString("latin1");
  }
  return zip(parts, { isStored: true });
}

/** Writes a new index behind a PDF, or most changes would only move the old one away from its place. */
function repairPdf(damaged: Uint8Array): Uint8Array {
  const text = Buffer.from(damaged).toString("latin1");
  // Packed objects have no place of their own that a table could name.
  if (text.includes("/ObjStm")) return damaged;
  const root = /\/Root\s+(\d+)/u.exec(text)?.[1] ?? "1";
  const info = /\/Info\s+(\d+)/u.exec(text)?.[1] ?? "0";
  const table = [...text.matchAll(/(\d{1,9}) \d+ obj/gu)].map(
    ({ index, 1: number }) =>
      `${number} 1\n${String(index).padStart(10, "0")} 00000 n \n`,
  );
  return bytes(
    damaged,
    `\nxref\n${table.join("")}trailer\n<</Size 9/Root ${root} 0 R/Info ${info} 0 R>>\nstartxref\n${damaged.length + 1}\n%%EOF\n`,
  );
}

/** A damaged copy, with one to four changes. */
export function damage(original: Uint8Array, random: Random): Uint8Array {
  if (original[0] === 0x50 && original[1] === 0x4b && random(4) !== 0)
    return damageParts(original, random);
  let bytes: Uint8Array = original.slice();
  for (let left = 1 + random(4); left > 0 && bytes.length > 0; left -= 1)
    bytes = change(bytes, random);
  if (PNG.every((byte, at) => bytes[at] === byte) && random(8) !== 0)
    repairPng(bytes);
  if (bytes[0] === 0x25 && bytes[1] === 0x50 && random(4) !== 0)
    return repairPdf(bytes);
  return bytes;
}
