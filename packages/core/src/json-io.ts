import { Schema } from "effect";
import { isPlainRecord } from "./host-state.ts";

declare global {
  interface JSON {
    rawJSON(text: string): unknown;
  }
}

export class JsonParseError extends Schema.TaggedError<
  JsonParseError,
  { readonly brand: unique symbol }
>()("JsonParseError", { message: Schema.String }) {}

const INTEGER_RE = /^-?\d+$/u;

// Order strings by Unicode code point rather than UTF-16 code units, matching
// existing runtime manifest digests and sort order.
export function compareCodePoints(a: string, b: string): number {
  const length = Math.min(a.length, b.length);
  for (let index = 0; index < length; index += 1) {
    const left = a.charCodeAt(index);
    const right = b.charCodeAt(index);
    if (left !== right) {
      return codePointRank(left) - codePointRank(right);
    }
  }
  return a.length - b.length;
}

function codePointRank(unit: number): number {
  if (unit >= 0xe000) {
    return unit - 0x800;
  }
  return unit >= 0xd800 ? unit + 0x2000 : unit;
}

function decodeStrict(
  encoding: "utf-8" | "utf-16le" | "utf-16be",
  data: Uint8Array,
): string {
  try {
    return new TextDecoder(encoding, { fatal: true, ignoreBOM: true }).decode(
      data,
    );
  } catch (error) {
    throw new JsonParseError({
      message: error instanceof Error ? error.message : String(error),
    });
  }
}

/** Decode JSON bytes strictly, supporting UTF-8 (with or without BOM) and UTF-16LE/BE. */
export function decodeJsonBytes(data: Uint8Array): string {
  if (
    data.length >= 3 &&
    data[0] === 0xef &&
    data[1] === 0xbb &&
    data[2] === 0xbf
  ) {
    return decodeStrict("utf-8", data.subarray(3));
  }
  if (data.length >= 2 && data[0] === 0xfe && data[1] === 0xff) {
    return decodeStrict("utf-16be", data.subarray(2));
  }
  if (data.length >= 2 && data[0] === 0xff && data[1] === 0xfe) {
    return decodeStrict("utf-16le", data.subarray(2));
  }
  if (data.length >= 2) {
    const b0 = data[0] ?? 0;
    const b1 = data[1] ?? 0;
    if (b0 === 0 && b1 !== 0) {
      return decodeStrict("utf-16be", data);
    }
    if (b0 !== 0 && b1 === 0) {
      return decodeStrict("utf-16le", data);
    }
  }
  return decodeStrict("utf-8", data);
}

/** Encode text as strict UTF-8, refusing unpaired UTF-16 surrogates. */
export function encodeStrictUtf8(text: string): Uint8Array {
  if (!text.isWellFormed()) {
    throw new JsonParseError({
      message: "Unpaired UTF-16 surrogate cannot be encoded as UTF-8",
    });
  }
  return new TextEncoder().encode(text);
}

const decodeExactJson = Schema.decodeSync(
  Schema.fromJsonString(Schema.Unknown, {
    reviver: (
      _key: string,
      value: unknown,
      context?: { readonly source?: string },
    ) =>
      typeof value === "number" &&
      !Number.isSafeInteger(value) &&
      context?.source !== undefined &&
      INTEGER_RE.test(context.source)
        ? BigInt(context.source)
        : value,
  }),
  { onExcessProperty: "error" },
);

/** Parse JSON while preserving integers outside Number.isSafeInteger as bigint. */
export function parseJson(text: string): unknown {
  try {
    return decodeExactJson(text);
  } catch (error) {
    throw new JsonParseError({
      message: error instanceof Error ? error.message : String(error),
    });
  }
}

/** Serialize JSON natively, refusing unpaired UTF-16 surrogates and writing bigint losslessly. */
export function stringifyJson(value: unknown, indent?: number): string {
  return JSON.stringify(
    value,
    (key: string, v: unknown) => {
      if (!key.isWellFormed() || (typeof v === "string" && !v.isWellFormed())) {
        throw new JsonParseError({
          message: "Unpaired UTF-16 surrogate cannot be encoded as UTF-8",
        });
      }
      return typeof v === "bigint" ? JSON.rawJSON(v.toString()) : v;
    },
    indent,
  );
}

/** Strict structural equality for parsed JSON values (objects regardless of key order, arrays in order). */
export function equalJson(a: unknown, b: unknown): boolean {
  if (a === b || (Number.isNaN(a) && Number.isNaN(b))) {
    return true;
  }
  if (typeof a === "number" && typeof b === "bigint") {
    return Number.isInteger(a) && BigInt(a) === b;
  }
  if (typeof a === "bigint" && typeof b === "number") {
    return Number.isInteger(b) && a === BigInt(b);
  }
  if (Array.isArray(a) || Array.isArray(b)) {
    return (
      Array.isArray(a) &&
      Array.isArray(b) &&
      a.length === b.length &&
      a.every((item, index) => equalJson(item, b[index]))
    );
  }
  if (isPlainRecord(a) && isPlainRecord(b)) {
    const keysA = Object.keys(a).filter((key) => a[key] !== undefined);
    const keysB = Object.keys(b).filter((key) => b[key] !== undefined);
    return (
      keysA.length === keysB.length &&
      keysA.every(
        (key) =>
          Object.hasOwn(b, key) &&
          b[key] !== undefined &&
          equalJson(a[key], b[key]),
      )
    );
  }
  return false;
}
