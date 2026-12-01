// JSON as Python's json module reads and writes it, for the files a sync edits in place: Claude Code's
// settings and install records, and the plugin catalogs. A sync rewrites such a file with
// json.dumps(data, indent=2, ensure_ascii=False), so the bytes it leaves depend on what JavaScript
// objects lose: the order of keys that look like array indexes, the difference between 1 and 1.0, and
// integers past 2^53. PyObject keeps every key in insertion order, and PyNumber keeps the number's
// own spelling until it is written back.
import { Schema } from "effect";

export class PyJsonError extends Schema.TaggedError<
  PyJsonError,
  { readonly brand: unique symbol }
>()("PyJsonError", { message: Schema.String }) {}

// A JSON number as json.loads gives it: an int when its spelling has no fraction or exponent, else a float.
export class PyNumber {
  readonly lexeme: string;
  constructor(lexeme: string) {
    this.lexeme = lexeme;
  }
  get isInt(): boolean {
    return /^-?\d+$/u.test(this.lexeme);
  }
  // What json.dumps writes for it: str(int) or float.__repr__.
  dumps(): string {
    if (this.isInt) {
      return BigInt(this.lexeme).toString();
    }
    return floatRepr(Number(this.lexeme));
  }
}

// A JSON object as a Python dict: keys stay in the order they were first set.
export class PyObject {
  readonly entries = new Map<string, PyJson>();
  get(key: string): PyJson | undefined {
    return this.entries.get(key);
  }
  has(key: string): boolean {
    return this.entries.has(key);
  }
  set(key: string, value: PyJson): void {
    this.entries.set(key, value);
  }
  delete(key: string): void {
    this.entries.delete(key);
  }
  // dict.setdefault: the value at key, after setting it to fallback when the key is absent.
  setdefault<T extends PyJson>(key: string, fallback: T): PyJson {
    const found = this.entries.get(key);
    if (found !== undefined) {
      return found;
    }
    this.entries.set(key, fallback);
    return fallback;
  }
  keys(): Array<string> {
    return [...this.entries.keys()];
  }
}

export type PyJson =
  null | boolean | string | PyNumber | PyObject | Array<PyJson>;

// float.__repr__: the shortest digits that read back as the same double, fixed between 1e-4 and 1e16
// and with an exponent of at least two digits elsewhere, as Python 3 writes it.
export function floatRepr(value: number): string {
  if (Number.isNaN(value)) {
    return "NaN";
  }
  if (!Number.isFinite(value)) {
    return value > 0 ? "Infinity" : "-Infinity";
  }
  if (value === 0) {
    return Object.is(value, -0) ? "-0.0" : "0.0";
  }
  const sign = value < 0 ? "-" : "";
  const [mantissa = "", exponentText = "0"] = Math.abs(value)
    .toExponential()
    .split("e");
  const digits = mantissa.replace(".", "");
  const exponent = Number(exponentText);
  if (exponent >= -4 && exponent < 16) {
    if (exponent < 0) {
      return `${sign}0.${"0".repeat(-exponent - 1)}${digits}`;
    }
    const whole = digits.slice(0, exponent + 1).padEnd(exponent + 1, "0");
    const fraction = digits.slice(exponent + 1);
    return `${sign}${whole}.${fraction === "" ? "0" : fraction}`;
  }
  const rest = digits.slice(1);
  const power = String(Math.abs(exponent)).padStart(2, "0");
  return `${sign}${digits.slice(0, 1)}${rest === "" ? "" : `.${rest}`}e${exponent < 0 ? "-" : "+"}${power}`;
}

const WHITESPACE = new Set([" ", "\t", "\n", "\r"]);

// json.loads: NaN, Infinity and -Infinity are numbers, and a repeated key keeps its first place with its
// last value.
export function parsePyJson(text: string): PyJson {
  let at = 0;
  const fail = (what: string): never => {
    throw new PyJsonError({ message: `${what} at char ${String(at)}` });
  };
  const skip = () => {
    while (at < text.length && WHITESPACE.has(text.charAt(at))) {
      at += 1;
    }
  };
  const value = (): PyJson => {
    skip();
    const c = text.charAt(at);
    if (c === "{") {
      at += 1;
      const object = new PyObject();
      skip();
      if (text.charAt(at) === "}") {
        at += 1;
        return object;
      }
      for (;;) {
        skip();
        if (text.charAt(at) !== '"') {
          fail("Expecting property name enclosed in double quotes");
        }
        const key = string();
        skip();
        if (text.charAt(at) !== ":") {
          fail("Expecting ':' delimiter");
        }
        at += 1;
        object.set(key, value());
        skip();
        const next = text.charAt(at);
        at += 1;
        if (next === "}") {
          return object;
        }
        if (next !== ",") {
          at -= 1;
          fail("Expecting ',' delimiter");
        }
      }
    }
    if (c === "[") {
      at += 1;
      const items: Array<PyJson> = [];
      skip();
      if (text.charAt(at) === "]") {
        at += 1;
        return items;
      }
      for (;;) {
        items.push(value());
        skip();
        const next = text.charAt(at);
        at += 1;
        if (next === "]") {
          return items;
        }
        if (next !== ",") {
          at -= 1;
          fail("Expecting ',' delimiter");
        }
      }
    }
    if (c === '"') {
      return string();
    }
    for (const [word, result] of [
      ["null", null],
      ["true", true],
      ["false", false],
      ["NaN", new PyNumber("NaN")],
      ["Infinity", new PyNumber("Infinity")],
      ["-Infinity", new PyNumber("-Infinity")],
    ] as const) {
      if (text.startsWith(word, at)) {
        at += word.length;
        return result;
      }
    }
    const number = /^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][-+]?\d+)?/u.exec(
      text.slice(at),
    );
    if (number === null) {
      return fail("Expecting value");
    }
    at += number[0].length;
    return new PyNumber(number[0]);
  };
  const string = (): string => {
    const start = at;
    at += 1;
    while (at < text.length) {
      const c = text.charAt(at);
      if (c === "\\") {
        at += 2;
        continue;
      }
      if (c === '"') {
        at += 1;
        let parsed: unknown;
        try {
          parsed = JSON.parse(text.slice(start, at));
        } catch {
          parsed = undefined;
        }
        if (typeof parsed !== "string") {
          at = start;
          return fail("Invalid string");
        }
        return parsed;
      }
      at += 1;
    }
    at = start;
    return fail("Unterminated string starting");
  };
  const result = value();
  skip();
  if (at !== text.length) {
    fail("Extra data");
  }
  return result;
}

export interface DumpsOptions {
  // json.dumps' indent: null writes one line with ", " and ": ".
  readonly indent?: number | null | undefined;
  readonly sortKeys?: boolean | undefined;
  // json.dumps' default is true; a sync writes its settings with false.
  readonly ensureAscii?: boolean | undefined;
}

function quote(text: string, ensureAscii: boolean): string {
  let out = '"';
  for (const ch of text) {
    const code = ch.codePointAt(0) ?? 0;
    if (ch === '"') {
      out += '\\"';
    } else if (ch === "\\") {
      out += "\\\\";
    } else if (ch === "\n") {
      out += "\\n";
    } else if (ch === "\r") {
      out += "\\r";
    } else if (ch === "\t") {
      out += "\\t";
    } else if (ch === "\b") {
      out += "\\b";
    } else if (ch === "\f") {
      out += "\\f";
    } else if (code < 0x20 || (ensureAscii && code > 0x7e)) {
      for (let unit = 0; unit < ch.length; unit += 1) {
        out += `\\u${ch.charCodeAt(unit).toString(16).padStart(4, "0")}`;
      }
    } else {
      out += ch;
    }
  }
  return `${out}"`;
}

// Python orders str by code point; JavaScript compares UTF-16 code units, which puts a surrogate pair
// below U+E000..U+FFFF.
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

// json.dumps(value, indent=..., sort_keys=..., ensure_ascii=...).
export function dumpsPyJson(value: PyJson, options?: DumpsOptions): string {
  const indent = options?.indent ?? null;
  const sortKeys = options?.sortKeys === true;
  const ensureAscii = options?.ensureAscii ?? true;
  const render = (item: PyJson, depth: number): string => {
    if (item === null) {
      return "null";
    }
    if (item === true || item === false) {
      return item ? "true" : "false";
    }
    if (typeof item === "string") {
      return quote(item, ensureAscii);
    }
    if (item instanceof PyNumber) {
      return item.dumps();
    }
    const open = indent === null ? "" : `\n${" ".repeat(indent * (depth + 1))}`;
    const close = indent === null ? "" : `\n${" ".repeat(indent * depth)}`;
    const separator = indent === null ? ", " : `,${open}`;
    if (Array.isArray(item)) {
      if (item.length === 0) {
        return "[]";
      }
      return `[${open}${item.map((element) => render(element, depth + 1)).join(separator)}${close}]`;
    }
    const keys = item.keys();
    if (keys.length === 0) {
      return "{}";
    }
    if (sortKeys) {
      keys.sort(compareCodePoints);
    }
    const parts = keys.map(
      (key) =>
        `${quote(key, ensureAscii)}: ${render(item.get(key) ?? null, depth + 1)}`,
    );
    return `{${open}${parts.join(separator)}${close}}`;
  };
  return render(value, 0);
}

// Python's == on two parsed values, as json.dumps(sort_keys=True) compares them before a write.
export function samePyJson(a: PyJson, b: PyJson): boolean {
  return (
    dumpsPyJson(a, { sortKeys: true }) === dumpsPyJson(b, { sortKeys: true })
  );
}

function equalPyNumber(
  a: PyNumber,
  b: PyNumber,
  strictNumberType: boolean,
): boolean {
  if (strictNumberType && a.isInt !== b.isInt) {
    return false;
  }
  if (a.isInt && b.isInt) {
    return BigInt(a.lexeme) === BigInt(b.lexeme);
  }
  if (!a.isInt && !b.isInt) {
    return Number(a.lexeme) === Number(b.lexeme);
  }
  const intNum = a.isInt ? a : b;
  const fltNum = a.isInt ? b : a;
  const fltVal = Number(fltNum.lexeme);
  if (!Number.isFinite(fltVal) || !Number.isInteger(fltVal)) {
    return false;
  }
  return BigInt(fltVal) === BigInt(intNum.lexeme);
}

function asNumeric(value: PyJson): PyNumber | null {
  if (value instanceof PyNumber) {
    return value;
  }
  if (typeof value === "boolean") {
    return new PyNumber(value ? "1" : "0");
  }
  return null;
}

function comparePyJson(a: PyJson, b: PyJson, strictTypes: boolean): boolean {
  if (a === b) {
    return true;
  }
  if (a === null || b === null) {
    return false;
  }
  if (typeof a === "string" || typeof b === "string") {
    return false;
  }
  if (strictTypes) {
    if (typeof a === "boolean" || typeof b === "boolean") {
      return false;
    }
    if (a instanceof PyNumber || b instanceof PyNumber) {
      return (
        a instanceof PyNumber &&
        b instanceof PyNumber &&
        equalPyNumber(a, b, true)
      );
    }
  } else if (
    typeof a === "boolean" ||
    typeof b === "boolean" ||
    a instanceof PyNumber ||
    b instanceof PyNumber
  ) {
    const na = asNumeric(a);
    const nb = asNumeric(b);
    return na !== null && nb !== null && equalPyNumber(na, nb, false);
  }
  if (Array.isArray(a) || Array.isArray(b)) {
    return (
      Array.isArray(a) &&
      Array.isArray(b) &&
      a.length === b.length &&
      a.every((item, index) =>
        comparePyJson(item, b[index] ?? null, strictTypes),
      )
    );
  }
  if (a.entries.size !== b.entries.size) {
    return false;
  }
  for (const [key, value] of a.entries) {
    if (!b.has(key)) {
      return false;
    }
    if (!comparePyJson(value, b.get(key) ?? null, strictTypes)) {
      return false;
    }
  }
  return true;
}

/** Python value equality for managed JSON fields: True == 1 == 1.0, False == 0 == 0.0, and large integers
 * compare with arbitrary precision. */
export function equalPyJson(a: PyJson, b: PyJson): boolean {
  return comparePyJson(a, b, false);
}

/** Lossless typed equality for registration snapshots: preserves integer/float/boolean distinction and
 * arbitrary-precision integer values. */
export function exactPyJsonEqual(a: PyJson, b: PyJson): boolean {
  return comparePyJson(a, b, true);
}

/** Encode text as strict UTF-8, refusing unpaired UTF-16 surrogates as Python's str.encode('utf-8') does. */
export function encodeStrictUtf8(text: string): Uint8Array {
  for (let index = 0; index < text.length; index += 1) {
    const unit = text.charCodeAt(index);
    if (unit >= 0xd800 && unit <= 0xdbff) {
      const next = text.charCodeAt(index + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        index += 1;
        continue;
      }
      throw new PyJsonError({
        message: `Unpaired UTF-16 surrogate U+${unit.toString(16).toUpperCase().padStart(4, "0")} cannot be encoded as UTF-8`,
      });
    }
    if (unit >= 0xdc00 && unit <= 0xdfff) {
      throw new PyJsonError({
        message: `Unpaired UTF-16 surrogate U+${unit.toString(16).toUpperCase().padStart(4, "0")} cannot be encoded as UTF-8`,
      });
    }
  }
  return new TextEncoder().encode(text);
}

function decodeStrictEncoding(
  encoding: "utf-8" | "utf-16le" | "utf-16be",
  data: Uint8Array,
): string {
  try {
    return new TextDecoder(encoding, { fatal: true, ignoreBOM: true }).decode(
      data,
    );
  } catch (error) {
    throw new PyJsonError({
      message: error instanceof Error ? error.message : String(error),
    });
  }
}

/** Decode JSON bytes as Python's json.loads(bytes) does: UTF-8 (with or without BOM) and UTF-16LE/BE (with BOM
 * or null-byte detection). */
export function decodeJsonBytes(data: Uint8Array): string {
  if (
    data.length >= 3 &&
    data[0] === 0xef &&
    data[1] === 0xbb &&
    data[2] === 0xbf
  ) {
    return decodeStrictEncoding("utf-8", data.subarray(3));
  }
  if (data.length >= 2 && data[0] === 0xfe && data[1] === 0xff) {
    return decodeStrictEncoding("utf-16be", data.subarray(2));
  }
  if (data.length >= 2 && data[0] === 0xff && data[1] === 0xfe) {
    return decodeStrictEncoding("utf-16le", data.subarray(2));
  }
  if (data.length >= 2) {
    const b0 = data[0] ?? 0;
    const b1 = data[1] ?? 0;
    if (b0 === 0 && b1 !== 0) {
      return decodeStrictEncoding("utf-16be", data);
    }
    if (b0 !== 0 && b1 === 0) {
      return decodeStrictEncoding("utf-16le", data);
    }
  }
  return decodeStrictEncoding("utf-8", data);
}

// A parsed value as a plain JavaScript value, for code that only reads it.
export function plainOf(value: PyJson | undefined): unknown {
  if (value === undefined || value === null || typeof value !== "object") {
    return value ?? null;
  }
  if (value instanceof PyNumber) {
    return Number(value.lexeme);
  }
  if (Array.isArray(value)) {
    return value.map(plainOf);
  }
  return Object.fromEntries(
    value.keys().map((key) => [key, plainOf(value.get(key))]),
  );
}

// A plain JavaScript value as a parsed one, for values a sync writes, such as a catalog entry.
export function pyOf(value: unknown): PyJson {
  if (value === null || value === undefined) {
    return null;
  }
  if (typeof value === "boolean" || typeof value === "string") {
    return value;
  }
  if (typeof value === "number") {
    return Number.isInteger(value)
      ? new PyNumber(String(value))
      : new PyNumber(floatRepr(value));
  }
  if (typeof value === "bigint") {
    return new PyNumber(value.toString());
  }
  if (value instanceof PyNumber || value instanceof PyObject) {
    return value;
  }
  if (Array.isArray(value)) {
    return value.map(pyOf);
  }
  if (typeof value === "object") {
    const object = new PyObject();
    for (const [key, element] of Object.entries(value)) {
      object.set(key, pyOf(element));
    }
    return object;
  }
  throw new PyJsonError({ message: `Not a JSON value: ${typeof value}` });
}

export function isPyObject(value: PyJson | undefined): value is PyObject {
  return value instanceof PyObject;
}
