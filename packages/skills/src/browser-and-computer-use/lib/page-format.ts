// Python's ways of writing values as text, so that the ported scripts print the lines their Python versions did.
import { Option, Predicate } from "effect";
import { jsonText } from "@dotfiles/platform/json";
import { decodeJson } from "../../lib/json.ts";

// json.loads that gives none for text it cannot read, and with loose for json.loads(text, strict=False).
export const parseJson = (
  text: string,
  loose = false,
): Option.Option<unknown> => {
  try {
    const value: unknown = loose ? parseJsonLoose(text) : decodeJson(text);
    return Option.some(value);
  } catch {
    return Option.none();
  }
};

// format(x, 'g'): six significant digits, trailing zeros dropped, exponent form below 1e-4 and from 1e6 on.
export const pyG = (x: number): string => {
  if (Number.isNaN(x)) {
    return "nan";
  }
  if (!Number.isFinite(x)) {
    return x > 0 ? "inf" : "-inf";
  }
  if (x === 0) {
    return Object.is(x, -0) ? "-0" : "0";
  }
  const [mantissa = "", power = "0"] = x.toExponential(5).split("e");
  const exponent = Number(power);
  const trim = (digits: string) =>
    digits.includes(".")
      ? digits.replace(/0+$/, "").replace(/\.$/, "")
      : digits;
  if (exponent < -4 || exponent >= 6) {
    const sign = exponent < 0 ? "-" : "+";
    return `${trim(mantissa)}e${sign}${String(Math.abs(exponent)).padStart(2, "0")}`;
  }
  return trim(x.toFixed(5 - exponent));
};

// repr() of a str: single quotes unless the text holds one and no double quote.
export const pyRepr = (text: string): string => {
  const quote = text.includes("'") && !text.includes('"') ? '"' : "'";
  let out = "";
  for (const char of text) {
    const code = char.codePointAt(0) ?? 0;
    if (char === "\\") {
      out += "\\\\";
    } else if (char === quote) {
      out += `\\${quote}`;
    } else if (char === "\n") {
      out += "\\n";
    } else if (char === "\r") {
      out += "\\r";
    } else if (char === "\t") {
      out += "\\t";
    } else if (code < 0x20 || (code >= 0x7f && code < 0xa0)) {
      out += `\\x${code.toString(16).padStart(2, "0")}`;
    } else {
      out += char;
    }
  }
  return `${quote}${out}${quote}`;
};

// A JSON number as Python prints the int or float that json.loads made of it.
// A whole number reads as an int, which json.loads makes of a JSON number without a fraction or exponent.
const pyNumber = (x: number): string =>
  Number.isInteger(x) && Math.abs(x) < 1e16 ? String(x) : pyFloat(x);

// repr() of a float: the shortest digits that read back, in exponent form below 1e-4 and from 1e16 on.
export const pyFloat = (x: number): string => {
  if (!Number.isFinite(x)) {
    return Number.isNaN(x) ? "nan" : x > 0 ? "inf" : "-inf";
  }
  if (x === 0) {
    return Object.is(x, -0) ? "-0.0" : "0.0";
  }
  if (Math.abs(x) >= 1e16 || Math.abs(x) < 1e-4) {
    const [mantissa = "", power = "0"] = x.toExponential().split("e");
    const exponent = Number(power);
    return `${mantissa}e${exponent < 0 ? "-" : "+"}${String(Math.abs(exponent)).padStart(2, "0")}`;
  }
  const text = String(x);
  return text.includes(".") ? text : `${text}.0`;
};

// str() of a value that json.loads made, or of None for a missing one.
export const pyStr = (value: unknown): string =>
  Predicate.isString(value) ? value : pyValueRepr(value);

const pyValueRepr = (value: unknown): string => {
  if (value === null || value === undefined) {
    return "None";
  }
  if (Predicate.isBoolean(value)) {
    return value ? "True" : "False";
  }
  if (Predicate.isNumber(value)) {
    return pyNumber(value);
  }
  if (Predicate.isString(value)) {
    return pyRepr(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => pyValueRepr(item)).join(", ")}]`;
  }
  if (Predicate.isObject(value)) {
    return `{${Object.entries(value)
      .map(([key, item]) => `${pyRepr(key)}: ${pyValueRepr(item)}`)
      .join(", ")}}`;
  }
  return typeof value === "bigint" ? value.toString() : "";
};

// hex(): 0x20 for 32.
export const pyHex = (x: number): string =>
  x < 0 ? `-0x${(-x).toString(16)}` : `0x${x.toString(16)}`;

// text[-count:], counted in characters as Python counts them.
export const tail = (text: string, count: number): string =>
  Array.from(text).slice(-count).join("");

// text[:count], counted in characters as Python counts them.
export const head = (text: string, count: number): string =>
  Array.from(text).slice(0, count).join("");

// Python's whitespace for str.strip and str.split, which holds the separators 0x1c to 0x1f and leaves out U+FEFF.
const SPACE =
  "\\t\\n\\v\\f\\r \\x1c-\\x1f\\x85\\xa0\\u1680\\u2000-\\u200a\\u2028\\u2029\\u202f\\u205f\\u3000";
const EDGES = new RegExp(`^[${SPACE}]+|[${SPACE}]+$`, "g");
const RUNS = new RegExp(`[${SPACE}]+`);

// str.strip() without arguments.
export const pyStrip = (text: string): string => text.replace(EDGES, "");

// str.split() without arguments.
export const pySplit = (text: string): Array<string> =>
  text.split(RUNS).filter((part) => part !== "");

// dict.get(key) on a value json.loads made: undefined where it is no object or lacks the key.
export const field = (value: unknown, key: string): unknown =>
  Predicate.hasProperty(value, key) ? value[key] : undefined;

// Python's truth value of a value json.loads made.
export const truthy = (value: unknown): boolean =>
  !(
    value === undefined ||
    value === null ||
    value === false ||
    value === 0 ||
    value === "" ||
    (Array.isArray(value) && value.length === 0) ||
    (Predicate.isObject(value) && Object.keys(value).length === 0)
  );

// json.dumps with its default separators and ensure_ascii, for bytes that must match what Python sent.
export const pyJsonDumps = (value: unknown): string => {
  if (value === null || value === undefined) {
    return "null";
  }
  if (Predicate.isBoolean(value)) {
    return value ? "true" : "false";
  }
  if (Predicate.isNumber(value)) {
    return Number.isFinite(value)
      ? pyNumber(value)
      : Number.isNaN(value)
        ? "NaN"
        : value > 0
          ? "Infinity"
          : "-Infinity";
  }
  if (Predicate.isString(value)) {
    return jsonText(value).replace(
      /[\u007f-\uffff]/g,
      (char) =>
        `\\u${(char.codePointAt(0) ?? 0).toString(16).padStart(4, "0")}`,
    );
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => pyJsonDumps(item)).join(", ")}]`;
  }
  if (Predicate.isObject(value)) {
    return `{${Object.entries(value)
      .map(([key, item]) => `${pyJsonDumps(key)}: ${pyJsonDumps(item)}`)
      .join(", ")}}`;
  }
  return "null";
};

// json.loads(text, strict=False): control characters may stand raw inside strings.
export const parseJsonLoose = (text: string): unknown => {
  try {
    return decodeJson(text);
  } catch (error) {
    let inString = false;
    let escaped = false;
    let out = "";
    for (const char of text) {
      const code = char.charCodeAt(0);
      if (inString) {
        if (escaped) {
          escaped = false;
        } else if (char === "\\") {
          escaped = true;
        } else if (char === '"') {
          inString = false;
        } else if (code < 0x20) {
          out += `\\u${code.toString(16).padStart(4, "0")}`;
          continue;
        }
      } else if (char === '"') {
        inString = true;
      }
      out += char;
    }
    if (out === text) {
      throw error;
    }
    return decodeJson(out);
  }
};
