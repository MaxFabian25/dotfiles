// JSON and text as Python's json module and str() hold them, so that a port prints what its Python script printed:
// whole numbers apart from floats, objects in the order their keys came, and Python's own number and escape forms.

import * as fs from "node:fs";
import * as nodePath from "node:path";

// A whole number as Python's json reads one, of any size.
export class PyInt {
  readonly value: bigint;
  constructor(value: bigint) {
    this.value = value;
  }
}

export type PyValue =
  null | boolean | PyInt | number | string | Array<PyValue> | PyDict;

// A dict keeps its keys in the order they were first set, as Python's does, also for keys that look like numbers.
export type PyDict = Map<string, PyValue>;

export const int = (value: number | bigint) =>
  new PyInt(typeof value === "bigint" ? value : BigInt(value));

export const isDict = (value: PyValue | undefined): value is PyDict =>
  value instanceof Map;

export const isList = (value: PyValue | undefined): value is Array<PyValue> =>
  Array.isArray(value);

// dict.get: the value under key, or none where value is no dict or lacks it.
export const get = (value: PyValue | undefined, key: string) =>
  isDict(value) ? (value.get(key) ?? null) : null;

// Python's truth value.
export const truthy = (value: PyValue | undefined): boolean => {
  if (value === undefined || value === null) {
    return false;
  }
  if (value instanceof PyInt) {
    return value.value !== 0n;
  }
  if (isDict(value)) {
    return value.size > 0;
  }
  if (isList(value)) {
    return value.length > 0;
  }
  if (typeof value === "string") {
    return value !== "";
  }
  return typeof value === "number" ? value !== 0 : value;
};

// `a or b`.
export const or = (value: PyValue | undefined, otherwise: PyValue) =>
  truthy(value) ? (value ?? null) : otherwise;

// len() of a list, dict or string, counted in code points as Python counts a string.
export const len = (value: PyValue) => {
  if (isList(value)) {
    return value.length;
  }
  if (isDict(value)) {
    return value.size;
  }
  if (typeof value === "string") {
    return Array.from(value).length;
  }
  throw new TypeError("object has no len()");
};

// `key in value`: a key of a dict, an item of a list, or a part of a string.
export const contains = (value: PyValue, key: string) => {
  if (isDict(value)) {
    return value.has(key);
  }
  if (isList(value)) {
    return value.some((item) => item === key);
  }
  if (typeof value === "string") {
    return value.includes(key);
  }
  throw new TypeError("argument is not iterable");
};

// The characters Python's str.strip() takes for white space.
const SPACE = "\t\n\v\f\r\x1c\x1d\x1e\x1f \x85\xa0                　";

export const strip = (text: string, characters = SPACE) => {
  let start = 0;
  let end = text.length;
  while (start < end && characters.includes(text.charAt(start))) {
    start += 1;
  }
  while (end > start && characters.includes(text.charAt(end - 1))) {
    end -= 1;
  }
  return text.slice(start, end);
};

export const rstrip = (text: string, characters: string) => {
  let end = text.length;
  while (end > 0 && characters.includes(text.charAt(end - 1))) {
    end -= 1;
  }
  return text.slice(0, end);
};

// text[-count:], counted in code points.
export const tail = (text: string, count: number) =>
  Array.from(text).slice(-count).join("");

const DIGITS = String.raw`\d(?:_?\d)*`;
const WHOLE = new RegExp(`^[+-]?${DIGITS}$`);
const FLOAT = new RegExp(
  `^[+-]?(?:${DIGITS}(?:\\.(?:${DIGITS})?)?|\\.${DIGITS})(?:[eE][+-]?${DIGITS})?$`,
);
const SPECIAL = /^([+-]?)(inf|infinity|nan)$/i;

// int(text) for text of ASCII digits, or none where Python's int() raises ValueError.
// Deliberate difference from Python's int(): accepts ASCII digits only and fails closed on non-ASCII Unicode digits
// (such as Arabic-Indic "٣"), which integer CLI flags reject with exit 2.
export const parseInt = (text: string) => {
  const bare = strip(text);
  return WHOLE.test(bare)
    ? new PyInt(BigInt(bare.replaceAll("_", "")))
    : undefined;
};

// float(text) for text of ASCII digits, or none where Python's float() raises ValueError.
export const parseFloat = (text: string) => {
  const bare = strip(text);
  const special = SPECIAL.exec(bare);
  if (special !== null) {
    const sign = special[1] === "-" ? -1 : 1;
    return special[2]?.toLowerCase() === "nan" ? Number.NaN : sign * Infinity;
  }
  return FLOAT.test(bare) ? Number(bare.replaceAll("_", "")) : undefined;
};

// repr(float): the shortest digits that read back, in fixed form from 1e-4 up to 1e16 and with an exponent outside.
export const floatRepr = (x: number) => {
  if (Number.isNaN(x)) {
    return "nan";
  }
  if (!Number.isFinite(x)) {
    return x > 0 ? "inf" : "-inf";
  }
  if (x === 0) {
    return Object.is(x, -0) ? "-0.0" : "0.0";
  }
  const [mantissa = "", power = "0"] = Math.abs(x).toExponential().split("e");
  const digits = mantissa.replace(".", "");
  const exponent = Number(power);
  const sign = x < 0 ? "-" : "";
  if (exponent >= -4 && exponent < 16) {
    if (exponent >= 0) {
      const whole = digits.slice(0, exponent + 1).padEnd(exponent + 1, "0");
      return `${sign}${whole}.${digits.slice(exponent + 1) || "0"}`;
    }
    return `${sign}0.${"0".repeat(-exponent - 1)}${digits}`;
  }
  const lead =
    digits.length > 1 ? `${digits[0] ?? ""}.${digits.slice(1)}` : digits;
  const shown = String(Math.abs(exponent)).padStart(2, "0");
  return `${sign}${lead}e${exponent < 0 ? "-" : "+"}${shown}`;
};

const hex = (code: number, width: number) =>
  code.toString(16).padStart(width, "0");

// Whether Python's str.isprintable() holds for one code point, near enough for the text of an error.
const printable = (code: number) =>
  !(
    code < 0x20 ||
    (code >= 0x7f && code < 0xa0) ||
    code === 0xad ||
    (code >= 0xd800 && code < 0xe000) ||
    code === 0x2028 ||
    code === 0x2029 ||
    code === 0xfeff
  );

const stringRepr = (text: string) => {
  const quote = text.includes("'") && !text.includes('"') ? '"' : "'";
  let shown = "";
  for (const character of text) {
    const code = character.codePointAt(0) ?? 0;
    if (character === quote || character === "\\") {
      shown += `\\${character}`;
    } else if (character === "\n") {
      shown += "\\n";
    } else if (character === "\r") {
      shown += "\\r";
    } else if (character === "\t") {
      shown += "\\t";
    } else if (printable(code)) {
      shown += character;
    } else if (code < 0x100) {
      shown += `\\x${hex(code, 2)}`;
    } else if (code < 0x10000) {
      shown += `\\u${hex(code, 4)}`;
    } else {
      shown += `\\U${hex(code, 8)}`;
    }
  }
  return `${quote}${shown}${quote}`;
};

// repr(value).
export const repr = (value: PyValue): string => {
  if (typeof value === "string") {
    return stringRepr(value);
  }
  if (isList(value)) {
    return `[${value.map(repr).join(", ")}]`;
  }
  if (isDict(value)) {
    return `{${[...value].map(([key, item]) => `${stringRepr(key)}: ${repr(item)}`).join(", ")}}`;
  }
  return str(value);
};

// str(value).
export const str = (value: PyValue): string => {
  if (value === null) {
    return "None";
  }
  if (typeof value === "boolean") {
    return value ? "True" : "False";
  }
  if (value instanceof PyInt) {
    return value.value.toString();
  }
  if (typeof value === "number") {
    return floatRepr(value);
  }
  return typeof value === "string" ? value : repr(value);
};

// json.loads(text), with NaN and Infinity as Python reads them.
export const loads = (text: string): PyValue => {
  let at = 0;
  const fail = (what: string): never => {
    throw new SyntaxError(`${what}: char ${String(at)}`);
  };
  const space = () => {
    while (at < text.length && " \t\n\r".includes(text.charAt(at))) {
      at += 1;
    }
  };
  const literal = (word: string, value: PyValue) => {
    if (text.startsWith(word, at)) {
      at += word.length;
      return value;
    }
    return fail("Expecting value");
  };
  const string = () => {
    at += 1;
    let found = "";
    for (;;) {
      const character = text.charAt(at);
      if (at >= text.length) {
        return fail("Unterminated string starting at");
      }
      if (character === '"') {
        at += 1;
        return found;
      }
      if (character < " ") {
        return fail("Invalid control character at");
      }
      if (character !== "\\") {
        found += character;
        at += 1;
        continue;
      }
      const escape = text.charAt(at + 1);
      const simple: Record<string, string> = {
        '"': '"',
        "\\": "\\",
        "/": "/",
        b: "\b",
        f: "\f",
        n: "\n",
        r: "\r",
        t: "\t",
      };
      if (escape in simple) {
        found += simple[escape] ?? "";
        at += 2;
      } else if (
        escape === "u" &&
        /^[0-9a-fA-F]{4}$/.test(text.slice(at + 2, at + 6))
      ) {
        found += String.fromCharCode(
          Number.parseInt(text.slice(at + 2, at + 6), 16),
        );
        at += 6;
      } else {
        return fail("Invalid \\escape");
      }
    }
  };
  const number = () => {
    const match = /^-?(?:0|[1-9]\d*)(\.\d+)?([eE][-+]?\d+)?/.exec(
      text.slice(at),
    );
    if (match === null) {
      return fail("Expecting value");
    }
    at += match[0].length;
    return match[1] === undefined && match[2] === undefined
      ? new PyInt(BigInt(match[0]))
      : Number(match[0]);
  };
  const value = (): PyValue => {
    space();
    const character = text.charAt(at);
    if (character === '"') {
      return string();
    }
    if (character === "{") {
      at += 1;
      const found: PyDict = new Map();
      space();
      if (text.charAt(at) === "}") {
        at += 1;
        return found;
      }
      for (;;) {
        space();
        if (text.charAt(at) !== '"') {
          return fail("Expecting property name enclosed in double quotes");
        }
        const key = string();
        space();
        if (text.charAt(at) !== ":") {
          return fail("Expecting ':' delimiter");
        }
        at += 1;
        found.set(key, value());
        space();
        if (text.charAt(at) === "}") {
          at += 1;
          return found;
        }
        if (text.charAt(at) !== ",") {
          return fail("Expecting ',' delimiter");
        }
        at += 1;
      }
    }
    if (character === "[") {
      at += 1;
      const found: Array<PyValue> = [];
      space();
      if (text.charAt(at) === "]") {
        at += 1;
        return found;
      }
      for (;;) {
        found.push(value());
        space();
        if (text.charAt(at) === "]") {
          at += 1;
          return found;
        }
        if (text.charAt(at) !== ",") {
          return fail("Expecting ',' delimiter");
        }
        at += 1;
      }
    }
    if (text.startsWith("NaN", at)) {
      return literal("NaN", Number.NaN);
    }
    if (text.startsWith("Infinity", at)) {
      return literal("Infinity", Infinity);
    }
    if (text.startsWith("-Infinity", at)) {
      return literal("-Infinity", -Infinity);
    }
    if (character === "t") {
      return literal("true", true);
    }
    if (character === "f") {
      return literal("false", false);
    }
    if (character === "n") {
      return literal("null", null);
    }
    return number();
  };
  const found = value();
  space();
  if (at !== text.length) {
    fail("Extra data");
  }
  return found;
};

// A JSON string as json.dumps writes it with ensure_ascii: every character outside space to ~ escaped.
const quoteJson = (text: string) => {
  let shown = '"';
  for (let index = 0; index < text.length; index += 1) {
    const character = text.charAt(index);
    const code = text.charCodeAt(index);
    const named: Record<string, string> = {
      '"': '\\"',
      "\\": "\\\\",
      "\n": "\\n",
      "\r": "\\r",
      "\t": "\\t",
      "\b": "\\b",
      "\f": "\\f",
    };
    if (character in named) {
      shown += named[character] ?? "";
    } else if (code < 0x20 || code > 0x7e) {
      shown += `\\u${hex(code, 4)}`;
    } else {
      shown += character;
    }
  }
  return `${shown}"`;
};

const numberJson = (x: number) => {
  if (Number.isNaN(x)) {
    return "NaN";
  }
  if (!Number.isFinite(x)) {
    return x > 0 ? "Infinity" : "-Infinity";
  }
  return floatRepr(x);
};

// json.dumps(value) with Python's defaults, or json.dumps(value, indent=indent).
export const dumps = (value: PyValue, indent?: number): string => {
  const write = (item: PyValue, depth: number): string => {
    if (item === null || typeof item === "boolean") {
      return item === null ? "null" : String(item);
    }
    if (item instanceof PyInt) {
      return item.value.toString();
    }
    if (typeof item === "number") {
      return numberJson(item);
    }
    if (typeof item === "string") {
      return quoteJson(item);
    }
    const parts = isList(item)
      ? item.map((entry) => write(entry, depth + 1))
      : [...item].map(
          ([key, entry]) => `${quoteJson(key)}: ${write(entry, depth + 1)}`,
        );
    const [open, close] = isList(item) ? ["[", "]"] : ["{", "}"];
    if (parts.length === 0) {
      return `${open}${close}`;
    }
    if (indent === undefined) {
      return `${open}${parts.join(", ")}${close}`;
    }
    const inner = `\n${" ".repeat(indent * (depth + 1))}`;
    return `${open}${inner}${parts.join(`,${inner}`)}\n${" ".repeat(indent * depth)}${close}`;
  };
  return write(value, 0);
};

// Bytes read as Python's decode("utf-8-sig") does: a leading byte-order mark dropped, and invalid UTF-8 refused.
export const decodeUtf8Sig = (bytes: Uint8Array) =>
  new TextDecoder("utf-8", { fatal: true }).decode(bytes);

// Bytes read as Python's decode(errors="replace") does.
export const decodeReplace = (bytes: Uint8Array) =>
  new TextDecoder("utf-8", { ignoreBOM: true }).decode(bytes);

// The text of a path as Python's pathlib gives it: no empty or `.` parts and no slash at the end.
export const pathText = (given: string) => {
  const lead =
    given.startsWith("//") && !given.startsWith("///")
      ? "//"
      : given.startsWith("/")
        ? "/"
        : "";
  const joined =
    lead +
    given
      .split("/")
      .filter((part) => part !== "" && part !== ".")
      .join("/");
  return joined === "" ? "." : joined;
};

// A plain value, as JSON.parse gives one, as Python holds it: a whole number as an int and any other as a float.
export const fromPlain = (value: unknown): PyValue => {
  if (value === undefined || value === null) {
    return null;
  }
  if (typeof value === "boolean" || typeof value === "string") {
    return value;
  }
  if (typeof value === "number") {
    return Number.isInteger(value) ? int(value) : value;
  }
  if (typeof value === "bigint") {
    return int(value);
  }
  if (value instanceof PyInt) {
    return value;
  }
  if (Array.isArray(value)) {
    return value.map(fromPlain);
  }
  if (value instanceof Map) {
    return new Map(
      [...value].map(([key, item]) => [String(key), fromPlain(item)]),
    );
  }
  if (typeof value === "object") {
    return new Map(
      Object.entries(value).map(([key, item]) => [key, fromPlain(item)]),
    );
  }
  return null; // a function or a symbol, which JSON holds no form of
};

// A Python value as a plain one, with each int as a number and each dict as an object.
export const toPlain = (value: PyValue): unknown => {
  if (value instanceof PyInt) {
    return Number(value.value);
  }
  if (isList(value)) {
    return value.map(toPlain);
  }
  if (isDict(value)) {
    return Object.fromEntries(
      [...value].map(([key, item]) => [key, toPlain(item)]),
    );
  }
  return value;
};

// shutil.rmtree(folder, ignore_errors=True): a file that is still held stays, with no error.
export const rmtree = (folder: string) => {
  try {
    fs.rmSync(folder, { recursive: true, force: true });
  } catch {
    // ignore_errors=True keeps what could not go.
  }
};

// Path.resolve(): absolute, with every part that exists resolved through its links.
export const resolvePath = (given: string): string => {
  const absolute = nodePath.resolve(given);
  try {
    return fs.realpathSync(absolute);
  } catch {
    const parent = nodePath.dirname(absolute);
    return parent === absolute
      ? absolute
      : nodePath.join(resolvePath(parent), nodePath.basename(absolute));
  }
};
