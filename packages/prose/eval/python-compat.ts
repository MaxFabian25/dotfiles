// The evaluation tools were written in Python, and graders compare their output
// across rounds. These helpers reproduce the parts of Python 3.14 that the output
// depends on, so the ported tools print and write the same bytes: text decoding
// and line splitting, regular expression classes, float formatting and rounding,
// json, repr, path order, globbing, and copying trees.
import * as fs from "node:fs";
import * as path from "node:path";

// ---------------------------------------------------------------- text

const strictDecoder = new TextDecoder("utf-8", {
  fatal: true,
  ignoreBOM: true,
});

/** Bytes as Python's bytes.decode("utf-8") reads them: invalid UTF-8 throws. */
export const decodeStrict = (bytes: Uint8Array): string =>
  strictDecoder.decode(bytes);

/** Bytes as decode("utf-8", errors="ignore") reads them: each invalid sequence is dropped. */
export const decodeIgnore = (bytes: Uint8Array): string => {
  try {
    return strictDecoder.decode(bytes);
  } catch {
    // Fall through to the byte-by-byte decoder below.
  }
  const points: Array<number> = [];
  let out = "";
  const flush = () => {
    out += String.fromCodePoint(...points);
    points.length = 0;
  };
  let i = 0;
  while (i < bytes.length) {
    const lead = bytes[i] ?? 0;
    if (lead < 0x80) {
      points.push(lead);
      i += 1;
    } else {
      let need = 0;
      let point = 0;
      let lower = 0x80;
      let upper = 0xbf;
      if (lead >= 0xc2 && lead <= 0xdf) {
        need = 1;
        point = lead & 0x1f;
      } else if (lead >= 0xe0 && lead <= 0xef) {
        need = 2;
        point = lead & 0x0f;
        if (lead === 0xe0) lower = 0xa0;
        if (lead === 0xed) upper = 0x9f;
      } else if (lead >= 0xf0 && lead <= 0xf4) {
        need = 3;
        point = lead & 0x07;
        if (lead === 0xf0) lower = 0x90;
        if (lead === 0xf4) upper = 0x8f;
      }
      let next = i + 1;
      let complete = need > 0;
      for (let k = 0; k < need; k += 1) {
        const byte = bytes[next];
        if (byte === undefined || byte < lower || byte > upper) {
          complete = false;
          break;
        }
        point = (point << 6) | (byte & 0x3f);
        lower = 0x80;
        upper = 0xbf;
        next += 1;
      }
      if (complete) points.push(point);
      // An invalid lead byte is dropped alone; an incomplete sequence is dropped
      // up to the byte that broke it, which is read again as a new lead.
      i = need > 0 ? next : i + 1;
    }
    if (points.length > 4096) flush();
  }
  flush();
  return out;
};

/** Python's universal newlines, which Path.read_text() applies. */
export const translateNewlines = (text: string): string =>
  text.replace(/\r\n?/g, "\n");

/** Path.read_text(): UTF-8 with newline translation; invalid UTF-8 throws. */
export const readText = (file: string): string =>
  translateNewlines(decodeStrict(fs.readFileSync(file)));

/** Path.read_text(errors="ignore"). */
export const readTextIgnore = (file: string): string =>
  translateNewlines(decodeIgnore(fs.readFileSync(file)));

const LINE_BREAK = new RegExp(
  // oxlint-disable-next-line no-control-regex -- str.splitlines() breaks at these control characters too.
  "\\r\\n|[\\n\\r\\v\\f\\x1c-\\x1e\\x85\\u2028\\u2029]",
  "u",
);

/** str.splitlines(), which also breaks at \v, \f, \x1c-\x1e, \x85, U+2028 and U+2029. */
export const splitlines = (text: string): Array<string> => {
  const lines = text.split(LINE_BREAK);
  if (lines.at(-1) === "") lines.pop();
  return lines;
};

// The characters str.isspace() accepts, as a character-class body.
const SPACE =
  "\\t\\n\\v\\f\\r\\x1c-\\x1f \\x85\\xa0\\u1680\\u2000-\\u200a\\u2028\\u2029\\u202f\\u205f\\u3000";
const STRIP = new RegExp(`^[${SPACE}]+|[${SPACE}]+$`, "gu");

/** str.strip(). */
export const strip = (text: string): string => text.replace(STRIP, "");

/** Python's string order, by code point. */
export const compareStr = (a: string, b: string): number => {
  let i = 0;
  let j = 0;
  while (i < a.length && j < b.length) {
    const x = a.codePointAt(i) ?? 0;
    const y = b.codePointAt(j) ?? 0;
    if (x !== y) return x < y ? -1 : 1;
    i += x > 0xffff ? 2 : 1;
    j += y > 0xffff ? 2 : 1;
  }
  if (i < a.length) return 1;
  return j < b.length ? -1 : 0;
};

/** The first N code points, as Python's s[:n] slices. */
export const headPoints = (text: string, n: number): string =>
  Array.from(text).slice(0, n).join("");

/** The number of code points, as len(s). */
export const lenPoints = (text: string): number => Array.from(text).length;

/** str.count(sub) for a non-empty sub. */
export const countOf = (text: string, sub: string): number =>
  text.split(sub).length - 1;

// ---------------------------------------------------------------- regular expressions

const WORD = "\\p{L}\\p{N}_";
const BOUNDARY = `(?:(?<=[${WORD}])(?![${WORD}])|(?<![${WORD}])(?=[${WORD}]))`;
const SYNTAX = new Set("^$\\.*+?()[]{}|/");

/**
 * A JavaScript RegExp that matches as Python's re does for SOURCE: \w, \d, \s and
 * \b are Unicode-aware, . stops only at \n, and with "m" ^ and $ break only at \n.
 * FLAGS holds Python's i and m and JavaScript's g and y.
 */
export const pyRe = (source: string, flags = ""): RegExp => {
  const multiline = flags.includes("m");
  let out = "";
  let inClass = false;
  for (let i = 0; i < source.length; i += 1) {
    const ch = source[i] ?? "";
    if (ch === "\\") {
      const next = source[i + 1] ?? "";
      i += 1;
      if (next === "w") out += inClass ? WORD : `[${WORD}]`;
      else if (next === "W") out += `[^${WORD}]`;
      else if (next === "d") out += "\\p{Nd}";
      else if (next === "D") out += "\\P{Nd}";
      else if (next === "s") out += inClass ? SPACE : `[${SPACE}]`;
      else if (next === "S") out += `[^${SPACE}]`;
      else if (next === "b" && !inClass) out += BOUNDARY;
      else if (/[A-Za-z0-9]/.test(next)) out += `\\${next}`;
      else if (SYNTAX.has(next) || (inClass && next === "-"))
        out += `\\${next}`;
      else out += next;
    } else if (inClass) {
      if (ch === "]") inClass = false;
      out += ch;
    } else if (ch === "[") {
      inClass = true;
      out += ch;
      if (source[i + 1] === "^") {
        out += "^";
        i += 1;
      }
      if (source[i + 1] === "]") {
        out += "\\]";
        i += 1;
      }
    } else if (ch === ".") {
      out += "[^\\n]";
    } else if (ch === "^") {
      out += multiline ? "(?<![^\\n])" : "^";
    } else if (ch === "$") {
      out += multiline ? "(?![^\\n])" : "(?=\\n?$)";
    } else {
      out += ch;
    }
  }
  const js =
    "u" +
    (flags.includes("i") ? "i" : "") +
    (flags.includes("g") ? "g" : "") +
    (flags.includes("y") ? "y" : "");
  return new RegExp(out, js);
};

/** re.findall: the match, the one group, or a tuple of every group, "" for a group that did not take part. */
export const findall = (
  re: RegExp,
  text: string,
): Array<string | ReadonlyArray<string>> => {
  const global = re.global ? re : new RegExp(re.source, `${re.flags}g`);
  return Array.from(text.matchAll(global), (m) => {
    const groups = m.slice(1).map((g) => g ?? "");
    if (groups.length === 0) return m[0];
    if (groups.length === 1) return groups[0] ?? "";
    return groups;
  });
};

/** re.findall for a pattern with no groups or one group. */
export const findStrings = (re: RegExp, text: string): Array<string> =>
  findall(re, text).map((m) => (typeof m === "string" ? m : (m[0] ?? "")));

/** re.findall for a pattern with two groups. */
export const findPairs = (
  re: RegExp,
  text: string,
): Array<readonly [string, string]> =>
  findall(re, text).map((m) =>
    typeof m === "string" ? [m, ""] : [m[0] ?? "", m[1] ?? ""],
  );

// ---------------------------------------------------------------- numbers

/** A Python float, kept apart from ints so that it prints as Python prints it. */
export class PyFloat {
  readonly value: number;
  constructor(value: number) {
    this.value = value;
  }
}

/** repr(float). */
export const floatRepr = (x: number): string => {
  if (Number.isNaN(x)) return "nan";
  if (x === Infinity) return "inf";
  if (x === -Infinity) return "-inf";
  if (x === 0) return Object.is(x, -0) ? "-0.0" : "0.0";
  const [mantissa = "", exponentText = "0"] = x.toExponential().split("e");
  const exponent = Number(exponentText);
  const sign = mantissa.startsWith("-") ? "-" : "";
  const digits = mantissa.replace("-", "").replace(".", "");
  if (exponent < -4 || exponent >= 16) {
    const head = digits.length > 1 ? `${digits[0]}.${digits.slice(1)}` : digits;
    const power = String(Math.abs(exponent)).padStart(2, "0");
    return `${sign}${head}e${exponent < 0 ? "-" : "+"}${power}`;
  }
  if (exponent < 0) return `${sign}0.${"0".repeat(-exponent - 1)}${digits}`;
  if (digits.length <= exponent + 1) {
    return `${sign}${digits}${"0".repeat(exponent + 1 - digits.length)}.0`;
  }
  return `${sign}${digits.slice(0, exponent + 1)}.${digits.slice(exponent + 1)}`;
};

/** The exact value of a finite, non-negative double as numerator over a power of two. */
const exactRatio = (x: number): readonly [bigint, bigint] => {
  const view = new DataView(new ArrayBuffer(8));
  view.setFloat64(0, x);
  const high = view.getUint32(0);
  const low = view.getUint32(4);
  const biased = (high >>> 20) & 0x7ff;
  let mantissa = (BigInt(high & 0xfffff) << 32n) | BigInt(low);
  let exponent = -1074;
  if (biased !== 0) {
    mantissa |= 1n << 52n;
    exponent = biased - 1075;
  }
  return exponent >= 0
    ? [mantissa << BigInt(exponent), 1n]
    : [mantissa, 1n << BigInt(-exponent)];
};

/** format(x, ".Nf"): the exact value rounded half to even, keeping the sign of zero. */
export const formatFixed = (x: number, digits: number): string => {
  if (Number.isNaN(x)) return "nan";
  if (!Number.isFinite(x)) return x > 0 ? "inf" : "-inf";
  const negative = x < 0 || Object.is(x, -0);
  const [numerator, denominator] = exactRatio(Math.abs(x));
  const scaled = numerator * 10n ** BigInt(digits);
  let quotient = scaled / denominator;
  const twice = 2n * (scaled % denominator);
  if (twice > denominator || (twice === denominator && quotient % 2n === 1n)) {
    quotient += 1n;
  }
  const text = quotient.toString().padStart(digits + 1, "0");
  const body =
    digits > 0 ? `${text.slice(0, -digits)}.${text.slice(-digits)}` : text;
  return `${negative ? "-" : ""}${body}`;
};

/** round(x, digits) for a float, or round(x) when DIGITS is 0: half to even on the exact value. */
export const roundHalfEven = (x: number, digits = 0): number =>
  Number.isFinite(x) ? Number(formatFixed(x, digits)) : x;

/** format(x, "W.Nf"): right-aligned in WIDTH. */
export const formatFixedWidth = (
  x: number,
  width: number,
  digits: number,
): string => formatFixed(x, digits).padStart(width, " ");

const digitValue = (ch: string): string => {
  const point = ch.codePointAt(0) ?? 0;
  if (point < 0x80) return ch;
  // Unicode decimal digits come in runs that start at zero.
  let start = point;
  while (start > 0 && /\p{Nd}/u.test(String.fromCodePoint(start - 1))) {
    start -= 1;
  }
  return String((point - start) % 10);
};

const asciiDigits = (text: string): string =>
  text.replace(/\p{Nd}/gu, digitValue);

/** int(text): Python's syntax, Unicode digits and underscores included, or undefined. */
export const parsePyInt = (text: string): bigint | undefined => {
  const body = asciiDigits(strip(text));
  if (!/^[+-]?\d(?:_?\d)*$/u.test(body)) return undefined;
  return BigInt(body.replace(/_/g, ""));
};

/** int(text, 16), or undefined. */
export const parsePyHex = (text: string): number | undefined => {
  const body = strip(text);
  if (!/^[+-]?(?:0[xX])?_?[0-9a-fA-F](?:_?[0-9a-fA-F])*$/u.test(body)) {
    return undefined;
  }
  const negative = body.startsWith("-");
  const digits = body
    .replace(/^[+-]/, "")
    .replace(/^0[xX]/, "")
    .replace(/_/g, "");
  const value = Number.parseInt(digits, 16);
  return negative ? -value : value;
};

/** float(text): Python's syntax, or undefined. */
export const parsePyFloat = (text: string): number | undefined => {
  const body = asciiDigits(strip(text));
  const special = /^([+-]?)(inf|infinity|nan)$/iu.exec(body);
  if (special !== null) {
    const negative = special[1] === "-";
    if ((special[2] ?? "").toLowerCase() === "nan") return Number.NaN;
    return negative ? -Infinity : Infinity;
  }
  const decimal =
    /^[+-]?(?:\d(?:_?\d)*(?:\.(?:\d(?:_?\d)*)?)?|\.\d(?:_?\d)*)(?:[eE][+-]?\d(?:_?\d)*)?$/u;
  if (!decimal.test(body)) return undefined;
  return Number(body.replace(/_/g, ""));
};

// ---------------------------------------------------------------- values, json and repr

/** A Python tuple, for repr. */
export class Tuple {
  readonly items: ReadonlyArray<Py>;
  constructor(items: ReadonlyArray<Py>) {
    this.items = items;
  }
}

/** A dict keeps insertion order, which a plain object does not for integer-like keys. */
export type PyDict = Map<string, Py>;

/**
 * A value as Python's json module and repr see it. A JavaScript number is an int
 * when it is an integer, and otherwise a float; PyFloat is always a float.
 */
export type Py =
  | null
  | boolean
  | number
  | bigint
  | string
  | PyFloat
  | Tuple
  | ReadonlyArray<Py>
  | PyDict;

export const isDict = (value: Py | undefined): value is PyDict =>
  value instanceof Map;

export const isList = (value: Py | undefined): value is ReadonlyArray<Py> =>
  Array.isArray(value);

/** The number a Python int or float holds, or undefined. */
export const numberOf = (value: Py | undefined): number | undefined => {
  if (typeof value === "number") return value;
  if (typeof value === "bigint") return Number(value);
  if (value instanceof PyFloat) return value.value;
  return undefined;
};

/** Python truthiness. */
export const truthy = (value: Py | undefined): boolean => {
  if (value === undefined || value === null) return false;
  if (typeof value === "boolean") return value;
  if (typeof value === "number") return value !== 0;
  if (typeof value === "bigint") return value !== 0n;
  if (typeof value === "string") return value.length > 0;
  if (value instanceof PyFloat) return value.value !== 0;
  if (value instanceof Tuple) return value.items.length > 0;
  if (value instanceof Map) return value.size > 0;
  return value.length > 0;
};

/** Python ==, under which 1 == 1.0 and dicts compare without order. */
export const pyEquals = (a: Py | undefined, b: Py | undefined): boolean => {
  if (a === undefined || b === undefined) return a === b;
  const x = typeof a === "boolean" ? Number(a) : numberOf(a);
  const y = typeof b === "boolean" ? Number(b) : numberOf(b);
  if (x !== undefined || y !== undefined) {
    if (typeof a === "bigint" && typeof b === "bigint") return a === b;
    return x !== undefined && y !== undefined && x === y;
  }
  if (a === null || b === null) return a === b;
  if (typeof a === "string" || typeof b === "string") return a === b;
  if (a instanceof Map || b instanceof Map) {
    if (!(a instanceof Map && b instanceof Map) || a.size !== b.size) {
      return false;
    }
    for (const [key, value] of a) {
      if (!b.has(key) || !pyEquals(value, b.get(key))) return false;
    }
    return true;
  }
  if (a instanceof Tuple || b instanceof Tuple) {
    return (
      a instanceof Tuple &&
      b instanceof Tuple &&
      a.items.length === b.items.length &&
      a.items.every((item, i) => pyEquals(item, b.items[i]))
    );
  }
  if (!isList(a) || !isList(b)) return false;
  return a.length === b.length && a.every((item, i) => pyEquals(item, b[i]));
};

/** json.loads, keeping ints, floats and key order as Python does. Throws SyntaxError. */
export const loads = (text: string): Py => {
  let i = 0;
  const fail = (what: string): never => {
    throw new SyntaxError(`${what}: char ${String(i)}`);
  };
  const skip = () => {
    while (i < text.length && " \t\n\r".includes(text[i] ?? "x")) i += 1;
  };
  const string = (): string => {
    i += 1;
    let out = "";
    for (;;) {
      const ch = text[i];
      if (ch === undefined) return fail("Unterminated string");
      if (ch === '"') {
        i += 1;
        return out;
      }
      if (ch.charCodeAt(0) < 0x20) return fail("Invalid control character");
      if (ch !== "\\") {
        out += ch;
        i += 1;
        continue;
      }
      const esc = text[i + 1];
      i += 2;
      if (esc === "u") {
        const hex = text.slice(i, i + 4);
        if (!/^[0-9a-fA-F]{4}$/.test(hex))
          return fail("Invalid \\uXXXX escape");
        let unit = Number.parseInt(hex, 16);
        i += 4;
        if (unit >= 0xd800 && unit <= 0xdbff && text.startsWith("\\u", i)) {
          const low = text.slice(i + 2, i + 6);
          const lowUnit = /^[0-9a-fA-F]{4}$/.test(low)
            ? Number.parseInt(low, 16)
            : 0;
          if (lowUnit >= 0xdc00 && lowUnit <= 0xdfff) {
            unit = 0x10000 + ((unit - 0xd800) << 10) + (lowUnit - 0xdc00);
            i += 6;
          }
        }
        out +=
          unit > 0xffff
            ? String.fromCodePoint(unit)
            : String.fromCharCode(unit);
        continue;
      }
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
      const decoded = esc === undefined ? undefined : simple[esc];
      if (decoded === undefined) return fail("Invalid \\escape");
      out += decoded;
    }
  };
  const NUMBER = /-?(?:0|[1-9][0-9]*)(\.[0-9]+)?([eE][-+]?[0-9]+)?/y;
  const value = (): Py => {
    skip();
    const ch = text[i];
    if (ch === '"') return string();
    if (ch === "{") {
      i += 1;
      const dict: PyDict = new Map();
      skip();
      if (text[i] === "}") {
        i += 1;
        return dict;
      }
      for (;;) {
        skip();
        if (text[i] !== '"') return fail("Expecting property name");
        const key = string();
        skip();
        if (text[i] !== ":") return fail("Expecting ':' delimiter");
        i += 1;
        dict.set(key, value());
        skip();
        if (text[i] === "}") {
          i += 1;
          return dict;
        }
        if (text[i] !== ",") return fail("Expecting ',' delimiter");
        i += 1;
      }
    }
    if (ch === "[") {
      i += 1;
      const list: Array<Py> = [];
      skip();
      if (text[i] === "]") {
        i += 1;
        return list;
      }
      for (;;) {
        list.push(value());
        skip();
        if (text[i] === "]") {
          i += 1;
          return list;
        }
        if (text[i] !== ",") return fail("Expecting ',' delimiter");
        i += 1;
      }
    }
    for (const [word, result] of [
      ["null", null],
      ["true", true],
      ["false", false],
    ] as const) {
      if (text.startsWith(word, i)) {
        i += word.length;
        return result;
      }
    }
    NUMBER.lastIndex = i;
    const number = NUMBER.exec(text);
    if (number !== null) {
      i += number[0].length;
      if (number[1] === undefined && number[2] === undefined) {
        const whole = BigInt(number[0]);
        return whole >= BigInt(Number.MIN_SAFE_INTEGER) &&
          whole <= BigInt(Number.MAX_SAFE_INTEGER)
          ? Number(whole)
          : whole;
      }
      return new PyFloat(Number(number[0]));
    }
    for (const [word, result] of [
      ["NaN", Number.NaN],
      ["Infinity", Infinity],
      ["-Infinity", -Infinity],
    ] as const) {
      if (text.startsWith(word, i)) {
        i += word.length;
        return new PyFloat(result);
      }
    }
    return fail("Expecting value");
  };
  const result = value();
  skip();
  if (i !== text.length) fail("Extra data");
  return result;
};

const jsonString = (text: string, ensureAscii: boolean): string => {
  let out = '"';
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i] ?? "";
    const unit = ch.charCodeAt(0);
    if (ch === '"') out += '\\"';
    else if (ch === "\\") out += "\\\\";
    else if (ch === "\n") out += "\\n";
    else if (ch === "\r") out += "\\r";
    else if (ch === "\t") out += "\\t";
    else if (ch === "\b") out += "\\b";
    else if (ch === "\f") out += "\\f";
    else if (unit < 0x20 || (ensureAscii && unit > 0x7e)) {
      out += `\\u${unit.toString(16).padStart(4, "0")}`;
    } else out += ch;
  }
  return `${out}"`;
};

const jsonFloat = (x: number): string => {
  if (Number.isNaN(x)) return "NaN";
  if (x === Infinity) return "Infinity";
  if (x === -Infinity) return "-Infinity";
  return floatRepr(x);
};

export interface DumpOptions {
  readonly indent?: number;
  readonly ensureAscii?: boolean;
}

/** json.dumps with Python's defaults: ensure_ascii, and ", " between items when not indented. */
export const dumps = (value: Py, options: DumpOptions = {}): string => {
  const ensureAscii = options.ensureAscii ?? true;
  const indent = options.indent;
  const itemSep = indent === undefined ? ", " : ",";
  const encode = (v: Py, level: number): string => {
    if (v === null) return "null";
    if (v === true) return "true";
    if (v === false) return "false";
    if (typeof v === "string") return jsonString(v, ensureAscii);
    if (typeof v === "bigint") return v.toString();
    if (typeof v === "number") {
      return Number.isInteger(v) ? String(v) : jsonFloat(v);
    }
    if (v instanceof PyFloat) return jsonFloat(v.value);
    const entries: Array<string> =
      v instanceof Map
        ? Array.from(
            v,
            ([key, item]) =>
              `${jsonString(key, ensureAscii)}: ${encode(item, level + 1)}`,
          )
        : (v instanceof Tuple ? v.items : v).map((item) =>
            encode(item, level + 1),
          );
    const [open, close] = v instanceof Map ? ["{", "}"] : ["[", "]"];
    if (entries.length === 0) return `${open}${close}`;
    if (indent === undefined) return `${open}${entries.join(itemSep)}${close}`;
    const inner = `\n${" ".repeat(indent * (level + 1))}`;
    const outer = `\n${" ".repeat(indent * level)}`;
    return `${open}${inner}${entries.join(`${itemSep}${inner}`)}${outer}${close}`;
  };
  return encode(value, 0);
};

const NOT_PRINTABLE = /[\p{Cc}\p{Cf}\p{Cs}\p{Co}\p{Cn}\p{Zl}\p{Zp}\p{Zs}]/u;

/** repr(str). */
export const strRepr = (text: string): string => {
  const quote = text.includes("'") && !text.includes('"') ? '"' : "'";
  let out = quote;
  for (const ch of text) {
    const point = ch.codePointAt(0) ?? 0;
    if (ch === quote || ch === "\\") out += `\\${ch}`;
    else if (ch === "\t") out += "\\t";
    else if (ch === "\n") out += "\\n";
    else if (ch === "\r") out += "\\r";
    else if (point < 0x20 || point === 0x7f) {
      out += `\\x${point.toString(16).padStart(2, "0")}`;
    } else if (point < 0x7f || ch === " " || !NOT_PRINTABLE.test(ch)) {
      out += ch;
    } else if (point <= 0xff)
      out += `\\x${point.toString(16).padStart(2, "0")}`;
    else if (point <= 0xffff)
      out += `\\u${point.toString(16).padStart(4, "0")}`;
    else out += `\\U${point.toString(16).padStart(8, "0")}`;
  }
  return out + quote;
};

/** repr(value). */
export const pyRepr = (value: Py): string => {
  if (value === null) return "None";
  if (value === true) return "True";
  if (value === false) return "False";
  if (typeof value === "string") return strRepr(value);
  if (typeof value === "bigint") return value.toString();
  if (typeof value === "number") {
    return Number.isInteger(value) ? String(value) : floatRepr(value);
  }
  if (value instanceof PyFloat) return floatRepr(value.value);
  if (value instanceof Tuple) {
    const items = value.items.map(pyRepr);
    return items.length === 1
      ? `(${items[0] ?? ""},)`
      : `(${items.join(", ")})`;
  }
  if (value instanceof Map) {
    return `{${Array.from(value, ([k, v]) => `${strRepr(k)}: ${pyRepr(v)}`).join(", ")}}`;
  }
  return `[${value.map(pyRepr).join(", ")}]`;
};

/** str(value). */
export const pyStr = (value: Py): string =>
  typeof value === "string" ? value : pyRepr(value);

/** A number that came through JSON from JavaScript, as the int or float Python parsed it as. */
export const fromJsNumber = (value: number): Py =>
  Number.isInteger(value) && Math.abs(value) < 1e21
    ? value
    : new PyFloat(value);

/** A JSON-shaped JavaScript value, such as JSON.parse returns, as Python's json.loads would give it. */
export const fromJs = (value: unknown): Py => {
  if (value === null || value === undefined) return null;
  if (typeof value === "boolean" || typeof value === "string") return value;
  if (typeof value === "number") return fromJsNumber(value);
  if (Array.isArray(value)) return value.map((item: unknown) => fromJs(item));
  if (typeof value === "object") {
    return new Map(
      Object.entries(value).map(([k, v]): [string, Py] => [k, fromJs(v)]),
    );
  }
  return null;
};

/** A json value as a plain JavaScript value, for Schema decoding. */
export const toPlain = (value: Py): unknown => {
  if (value instanceof PyFloat) return value.value;
  if (typeof value === "bigint") return Number(value);
  if (value instanceof Tuple) return value.items.map(toPlain);
  if (value instanceof Map) {
    return Object.fromEntries(Array.from(value, ([k, v]) => [k, toPlain(v)]));
  }
  if (isList(value)) return value.map(toPlain);
  return value;
};

// ---------------------------------------------------------------- paths

interface SplitPath {
  readonly root: "" | "/" | "//";
  readonly parts: ReadonlyArray<string>;
}

const splitPath = (p: string): SplitPath => {
  let root: SplitPath["root"] = "";
  if (p.startsWith("/")) {
    root = p.startsWith("//") && !p.startsWith("///") ? "//" : "/";
  }
  return {
    root,
    parts: p.split("/").filter((part) => part !== "" && part !== "."),
  };
};

/** A path as PurePosixPath writes it: no empty or "." parts, ".." kept, "." for nothing. */
export const normPath = (p: string): string => {
  const { root, parts } = splitPath(p);
  return root + parts.join("/") || ".";
};

/** Path(a) / b / ...: an absolute part starts again. */
export const joinPath = (...segments: ReadonlyArray<string>): string => {
  let joined = "";
  for (const segment of segments) {
    if (segment.startsWith("/") || joined === "") joined = segment;
    else if (segment !== "") joined = `${joined}/${segment}`;
  }
  return normPath(joined);
};

/** Path.parts, with the root as its own first part. */
export const pathParts = (p: string): Array<string> => {
  const { root, parts } = splitPath(p);
  return root === "" ? [...parts] : [root, ...parts];
};

/** Path.name. */
export const pathName = (p: string): string => splitPath(p).parts.at(-1) ?? "";

/** Path.parent. */
export const pathParent = (p: string): string => {
  const { root, parts } = splitPath(p);
  return root + parts.slice(0, -1).join("/") || ".";
};

/** Path.suffix in Python 3.14, where "x." has the suffix ".". */
export const pathSuffix = (p: string): string => {
  const name = pathName(p).replace(/^\.+/, "");
  const dot = name.lastIndexOf(".");
  return dot === -1 ? "" : name.slice(dot);
};

/** Path.with_suffix(""). */
export const withoutSuffix = (p: string): string => {
  const name = pathName(p);
  const dot = name.lastIndexOf(".");
  if (dot === -1) return normPath(p);
  const stem = name.slice(0, dot);
  if (stem.replace(/^\.+/, "") === "") return normPath(p);
  return joinPath(pathParent(p), stem);
};

/** Path ordering, part by part. */
export const comparePaths = (a: string, b: string): number => {
  const x = normPath(a).split("/");
  const y = normPath(b).split("/");
  for (let i = 0; i < Math.min(x.length, y.length); i += 1) {
    const order = compareStr(x[i] ?? "", y[i] ?? "");
    if (order !== 0) return order;
  }
  return x.length - y.length;
};

/** PurePath.is_relative_to: lexical, after normalising both. */
export const isRelativeTo = (p: string, base: string): boolean => {
  const a = splitPath(p);
  const b = splitPath(base);
  return (
    a.root === b.root &&
    b.parts.length <= a.parts.length &&
    b.parts.every((part, i) => a.parts[i] === part)
  );
};

/** PurePath.relative_to for a path known to be inside BASE. */
export const relativeTo = (p: string, base: string): string =>
  splitPath(p).parts.slice(splitPath(base).parts.length).join("/") || ".";

/** Path.expanduser for "~" and "~/...". */
export const expandUser = (p: string, home: string): string =>
  p === "~" || p.startsWith("~/") ? joinPath(home, p.slice(2)) : p;

/** Path.resolve(): absolute, with symlinks resolved as far as the path exists. */
export const resolvePath = (p: string): string => {
  const absolute = path.resolve(p);
  try {
    return fs.realpathSync(absolute);
  } catch {
    const parent = path.dirname(absolute);
    return parent === absolute
      ? absolute
      : path.join(resolvePath(parent), path.basename(absolute));
  }
};

/** Path.as_uri() for an absolute path. */
export const asUri = (absolute: string): string => {
  let out = "file://";
  for (const byte of new TextEncoder().encode(absolute)) {
    const ch = String.fromCharCode(byte);
    out += /[A-Za-z0-9_.~/-]/.test(ch)
      ? ch
      : `%${byte.toString(16).toUpperCase().padStart(2, "0")}`;
  }
  return out;
};

// ---------------------------------------------------------------- files

/** fnmatch.fnmatchcase. */
export const fnmatch = (name: string, pattern: string): boolean => {
  let source = "";
  for (let i = 0; i < pattern.length; i += 1) {
    const ch = pattern[i] ?? "";
    if (ch === "*") source += "[\\s\\S]*";
    else if (ch === "?") source += "[\\s\\S]";
    else if (ch === "[") {
      let j = i + 1;
      if (pattern[j] === "!") j += 1;
      if (pattern[j] === "]") j += 1;
      while (j < pattern.length && pattern[j] !== "]") j += 1;
      if (j >= pattern.length) source += "\\[";
      else {
        let body = pattern.slice(i + 1, j).replace(/[\\\]]/g, "\\$&");
        if (body.startsWith("!")) body = `^${body.slice(1)}`;
        else if (body.startsWith("^")) body = `\\${body}`;
        source += `[${body}]`;
        i = j;
      }
    } else source += ch.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&");
  }
  return new RegExp(`^(?:${source})$`, "u").test(name);
};

const entries = (dir: string): Array<fs.Dirent> => {
  try {
    return fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return [];
  }
};

/**
 * Path.rglob("*") in Python 3.14's order: the folder's entries, then for each
 * folder taken from a stack, the entries of each subfolder. Symlinked folders are
 * listed but not entered.
 */
export const rglob = (root: string): Array<string> => {
  const found = entries(root).map((e) => joinPath(root, e.name));
  const stack = [root];
  for (let dir = stack.pop(); dir !== undefined; dir = stack.pop()) {
    for (const entry of entries(dir)) {
      if (entry.isDirectory()) {
        const sub = joinPath(dir, entry.name);
        for (const child of entries(sub)) found.push(joinPath(sub, child.name));
        stack.push(sub);
      }
    }
  }
  return found;
};

const lexists = (p: string): boolean => {
  try {
    fs.lstatSync(p);
    return true;
  } catch {
    return false;
  }
};

const isDirFollowing = (p: string): boolean => {
  try {
    return fs.statSync(p).isDirectory();
  } catch {
    return false;
  }
};

/** Path(root).glob(pattern), unsorted, for patterns of literal and wildcard parts. */
export const glob = (root: string, pattern: string): Array<string> => {
  let paths = [root];
  const parts = pattern.split("/").filter((part) => part !== "");
  parts.forEach((part, index) => {
    const last = index === parts.length - 1;
    if (!/[*?[]/.test(part)) {
      paths = paths
        .map((p) => joinPath(p, part))
        .filter((p) => (last ? lexists(p) : true));
      return;
    }
    paths = paths.flatMap((p) =>
      entries(p)
        .filter((e) => fnmatch(e.name, part))
        .map((e) => joinPath(p, e.name))
        .filter((child) => last || isDirFollowing(child)),
    );
  });
  return paths;
};

/** shutil.ignore_patterns. */
export const ignorePatterns =
  (...patterns: ReadonlyArray<string>) =>
  (name: string): boolean =>
    patterns.some((pattern) => fnmatch(name, pattern));

const copyStat = (src: string, dst: string): void => {
  const stat = fs.statSync(src);
  fs.chmodSync(dst, stat.mode & 0o7777);
  fs.utimesSync(dst, stat.atime, stat.mtime);
};

/** shutil.copy: the content and permission bits, following symlinks. */
export const copyFile = (src: string, dst: string): void => {
  fs.copyFileSync(src, dst);
  fs.chmodSync(dst, fs.statSync(src).mode & 0o7777);
};

export interface CopyTreeOptions {
  readonly ignore?: (name: string) => boolean;
  readonly symlinks?: boolean;
}

/** shutil.copytree: symlinks copied as links when SYMLINKS is set, otherwise followed. */
export const copyTree = (
  src: string,
  dst: string,
  options: CopyTreeOptions = {},
): void => {
  const listed = fs.readdirSync(src, { withFileTypes: true });
  fs.mkdirSync(dst, { recursive: true });
  for (const entry of listed) {
    if (options.ignore?.(entry.name) === true) continue;
    const from = path.join(src, entry.name);
    const to = path.join(dst, entry.name);
    if (entry.isSymbolicLink() && options.symlinks === true) {
      fs.symlinkSync(fs.readlinkSync(from), to);
    } else if (isDirFollowing(from)) {
      copyTree(from, to, options);
    } else {
      fs.copyFileSync(from, to);
      copyStat(from, to);
    }
  }
  copyStat(src, dst);
};

/** shutil.rmtree. */
export const rmTree = (p: string): void => {
  if (fs.lstatSync(p).isSymbolicLink()) {
    throw new Error(`Cannot call rmtree on a symbolic link: ${p}`);
  }
  fs.rmSync(p, { recursive: true });
};
