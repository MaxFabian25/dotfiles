#!/usr/bin/env bun
/**
 * Validate the Prose source payload and an optional installed copy.
 *
 * Check payload hygiene, skill topology, local reference integrity, that each
 * skill's SKILL.md reaches every file in its references/, provenance registers,
 * and exact source-installed parity.
 *
 * The rules, finding codes, messages and JSON report match the Python
 * validator this file replaced, including its string, CSV, JSON and URL
 * semantics, so the helpers below follow Python rather than JavaScript.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import MarkdownIt from "markdown-it";
import { Console, Effect, Schema } from "effect";
import { jsonText } from "@dotfiles/platform/json";

export const REPORT_SCHEMA_VERSION = 1;
const EXPECTED_SKILLS: ReadonlySet<string> = new Set([
  "charts",
  "decks",
  "prose",
  "prose-maintainer",
]);
const MAX_FILE_BYTES = 8 * 1024 * 1024;
const MAX_FILE_COUNT = 20_000;
const MAX_TREE_DEPTH = 64;
const MAX_TEXT_LINES = 20_000;
const CACHE_DIRECTORY_NAMES: ReadonlySet<string> = new Set([
  "__pycache__",
  ".cache",
  ".coverage",
  ".hypothesis",
  ".mypy_cache",
  ".nox",
  ".pytest_cache",
  ".ruff_cache",
  ".tox",
  ".venv",
  "node_modules",
]);
const CACHE_FILE_NAMES: ReadonlySet<string> = new Set([
  ".coverage",
  ".DS_Store",
]);
const CACHE_SUFFIXES = [".pyc", ".pyo", ".swp", ".swo"] as const;

// Built from parts so this file does not itself contain the forbidden text.
const ABSOLUTE_USER_PATHS = [
  ["/", "Users", "/"].join(""),
  ["/", "private/", "Users", "/"].join(""),
];
const FILE_SCHEME = ["file", "://"].join("");
const TERMINOLOGY_RELATIVE = "skills/prose/references/terminology-records.csv";
const RESEARCH_CORPUS_RELATIVE =
  "skills/prose/references/source-evidence/research-corpus.md";
const SOURCE_AUTHORITIES_RELATIVE =
  "skills/prose/references/source-authorities.csv";
const CODEX_MANIFEST_RELATIVE = ".codex-plugin/plugin.json";
const CLAUDE_MANIFEST_RELATIVE = ".claude-plugin/plugin.json";
const DOTFILES_POLICY_RELATIVE = ".dotfiles-policy.json";
const TERM_ID_RE = /^TERM-[A-Z0-9][A-Z0-9-]*$/;
const SOURCE_ID_RE = /^(?:AUTH|LOCAL)-[A-Z0-9][A-Z0-9-]*$/;
const GOOGLE_PAGE_ID_RE = /^GOOGLE-STYLE-[0-9]+$/;
const GOOGLE_DECISION_ID_RE = /^GWL-[0-9]+$/;
const AUTHORITY_DESTINATION_RE = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/;
const EXPLICIT_VERSION_SUFFIX_RE = /^\.explicit\.[0-9a-f]+$/;
const RESEARCH_AUTHORITY_RE = /`(AUTH-[A-Z0-9][A-Z0-9-]*)`/g;
const TERMINOLOGY_FIELDS = [
  "term_id",
  "category",
  "preferred_designation",
  "part_of_speech",
  "source_id",
  "location_within_work",
  "evidence_basis",
  "scope",
  "verbatim_form_required",
  "forms_not_to_use",
  "selection_rule",
  "notes",
] as const;
const SOURCE_AUTHORITY_FIELDS = [
  "authority_id",
  "authority",
  "work",
  "edition_or_date",
  "source_locator",
  "locator_key",
  "permitted_evidence_bases",
  "citation",
  "evidence_record",
  "evidence_role",
  "maturity",
] as const;
const GOOGLE_PAGES = {
  path: "skills/prose/references/google-developer-documentation-pages.csv",
  fields: [
    "audit_sequence",
    "page_id",
    "navigation_section",
    "section_position",
    "title",
    "canonical_url",
    "last_updated",
    "accessed",
    "source_role",
    "scope",
    "disposition",
    "prose_licence_id",
    "code_licence_id",
  ],
} as const;
const GOOGLE_DECISIONS = {
  path: "skills/prose/references/google-developer-documentation-word-list-decisions.csv",
  fields: ["decision_id", "decision_categories", "destinations", "treatment"],
} as const;
const GOOGLE_ENTRIES = {
  path: "skills/prose/references/google-developer-documentation-word-list-entries.csv",
  fields: [
    "sequence",
    "partition",
    "anchor",
    "source_status",
    "decision_ids",
    "product_markers",
  ],
} as const;

export interface Finding {
  readonly code: string;
  readonly path: string;
  readonly message: string;
  readonly line?: number;
}

interface TreeSnapshot {
  /** Every regular file by relative path; null when it could not be read. */
  readonly files: ReadonlyMap<string, Uint8Array | null>;
  readonly skills: ReadonlySet<string>;
}

type Anchors = ReadonlyMap<string, ReadonlySet<string>>;
type Edges = Map<string, Set<string>>;

const finding = (
  code: string,
  relative: string,
  message: string,
  line?: number,
): Finding =>
  line === undefined
    ? { code, path: relative, message }
    : { code, path: relative, message, line };

// ---------------------------------------------------------------------------
// Python string semantics
// ---------------------------------------------------------------------------

/** Order strings by code point, as Python does, not by UTF-16 unit. */
export const compareCodePoints = (a: string, b: string): number => {
  const length = Math.min(a.length, b.length);
  for (let index = 0; index < length; index += 1) {
    const left = a.charCodeAt(index);
    const right = b.charCodeAt(index);
    if (left !== right) {
      const leftAstral = left >= 0xd800 && left <= 0xdfff;
      const rightAstral = right >= 0xd800 && right <= 0xdfff;
      if (leftAstral !== rightAstral) {
        return leftAstral ? 1 : -1;
      }
      return left - right;
    }
  }
  return a.length - b.length;
};

const sortedStrings = (values: Iterable<string>): Array<string> =>
  [...values].sort(compareCodePoints);

const compareFindings = (a: Finding, b: Finding): number =>
  compareCodePoints(a.path, b.path) ||
  (a.line ?? 0) - (b.line ?? 0) ||
  compareCodePoints(a.code, b.code) ||
  compareCodePoints(a.message, b.message);

// \p{Zl} and \p{Zp} are exactly U+2028 and U+2029.
// oxlint-disable-next-line eslint/no-control-regex -- Python splits lines at these control characters.
const PYTHON_LINE_BREAK = /\r\n|[\n\v\f\r\x1c-\x1e\x85\p{Zl}\p{Zp}]/u;
const PYTHON_LINE_BREAK_GLOBAL = new RegExp(PYTHON_LINE_BREAK.source, "gu");

/** Python's str.splitlines(). */
const splitLines = (text: string): Array<string> => {
  const lines = text.split(PYTHON_LINE_BREAK);
  if (lines.at(-1) === "") {
    lines.pop();
  }
  return lines;
};

/** Python's str.splitlines(keepends=True). */
const splitLinesKeepEnds = (text: string): Array<string> => {
  const lines: Array<string> = [];
  let start = 0;
  for (const match of text.matchAll(PYTHON_LINE_BREAK_GLOBAL)) {
    const end = match.index + match[0].length;
    lines.push(text.slice(start, end));
    start = end;
  }
  if (start < text.length) {
    lines.push(text.slice(start));
  }
  return lines;
};

const boundedLines = (text: string): Array<string> =>
  splitLines(text).slice(0, MAX_TEXT_LINES);

const PYTHON_SPACE =
  "[\\t\\n\\v\\f\\r\\x1c-\\x1f \\x85\\xa0\\u1680\\u2000-\\u200a\\u2028\\u2029\\u202f\\u205f\\u3000]";
const PYTHON_STRIP = new RegExp(`^${PYTHON_SPACE}+|${PYTHON_SPACE}+$`, "g");

/** Python's str.strip(), whose whitespace set differs from String#trim. */
const strip = (value: string): string => value.replace(PYTHON_STRIP, "");

/** Python's str.isdecimal(). */
const isDecimal = (value: string): boolean => /^\p{Nd}+$/u.test(value);

// Python's str.casefold() of every non-ASCII character whose fold contains
// ASCII, as code points: the character, then its fold. Every other character
// lower-cases to non-ASCII, so comparing a fold with ASCII text is exact.
const ASCII_FOLDS: ReadonlyMap<string, string> = new Map(
  [
    [0xdf, 0x73, 0x73],
    [0x130, 0x69, 0x307],
    [0x149, 0x2bc, 0x6e],
    [0x17f, 0x73],
    [0x1f0, 0x6a, 0x30c],
    [0x1e96, 0x68, 0x331],
    [0x1e97, 0x74, 0x308],
    [0x1e98, 0x77, 0x30a],
    [0x1e99, 0x79, 0x30a],
    [0x1e9a, 0x61, 0x2be],
    [0x1e9e, 0x73, 0x73],
    [0x212a, 0x6b],
    [0xfb00, 0x66, 0x66],
    [0xfb01, 0x66, 0x69],
    [0xfb02, 0x66, 0x6c],
    [0xfb03, 0x66, 0x66, 0x69],
    [0xfb04, 0x66, 0x66, 0x6c],
    [0xfb05, 0x73, 0x74],
    [0xfb06, 0x73, 0x74],
  ].map(([character = 0, ...fold]) => [
    String.fromCodePoint(character),
    String.fromCodePoint(...fold),
  ]),
);
const ASCII_FOLD_RE = new RegExp(`[${[...ASCII_FOLDS.keys()].join("")}]`, "g");

const casefold = (value: string): string =>
  value
    .replace(ASCII_FOLD_RE, (character) => ASCII_FOLDS.get(character) ?? "")
    .toLowerCase();

const NOT_PRINTABLE = /[\p{Cc}\p{Cf}\p{Cs}\p{Co}\p{Cn}\p{Zl}\p{Zp}\p{Zs}]/u;

/** Python's repr() of a str. */
export const pythonRepr = (value: string): string => {
  const quote = value.includes("'") && !value.includes('"') ? '"' : "'";
  let body = "";
  for (const character of value) {
    const code = character.codePointAt(0) ?? 0;
    const hex = code.toString(16);
    if (character === quote || character === "\\") {
      body += `\\${character}`;
    } else if (character === "\t") {
      body += "\\t";
    } else if (character === "\n") {
      body += "\\n";
    } else if (character === "\r") {
      body += "\\r";
    } else if (code < 0x20 || code === 0x7f) {
      body += `\\x${hex.padStart(2, "0")}`;
    } else if (code < 0x7f || !NOT_PRINTABLE.test(character)) {
      body += character;
    } else if (code < 0x100) {
      body += `\\x${hex.padStart(2, "0")}`;
    } else if (code < 0x10000) {
      body += `\\u${hex.padStart(4, "0")}`;
    } else {
      body += `\\U${hex.padStart(8, "0")}`;
    }
  }
  return `${quote}${body}${quote}`;
};

const UTF8_STRICT = new TextDecoder("utf-8", { fatal: true });
const UTF8_REPLACE = new TextDecoder("utf-8", { ignoreBOM: true });

/** Python's bytes.decode("utf-8-sig"), refusing NUL bytes. */
const decode = (data: Uint8Array | null | undefined): string | null => {
  if (data === null || data === undefined || data.includes(0)) {
    return null;
  }
  try {
    return UTF8_STRICT.decode(data);
  } catch {
    return null;
  }
};

const encodeUtf8 = (text: string): Uint8Array => new TextEncoder().encode(text);

const bytesEqual = (left: Uint8Array, right: Uint8Array): boolean =>
  left.length === right.length &&
  left.every((byte, index) => byte === right[index]);

// ---------------------------------------------------------------------------
// Python posixpath and urllib.parse
// ---------------------------------------------------------------------------

/** Python's posixpath.normpath(). */
export const normpath = (value: string): string => {
  if (value === "") {
    return ".";
  }
  let initialSlashes = value.startsWith("/") ? 1 : 0;
  if (initialSlashes && value.startsWith("//") && !value.startsWith("///")) {
    initialSlashes = 2;
  }
  const parts: Array<string> = [];
  for (const part of value.split("/")) {
    if (part === "" || part === ".") {
      continue;
    }
    if (
      part !== ".." ||
      (!initialSlashes && parts.length === 0) ||
      parts.at(-1) === ".."
    ) {
      parts.push(part);
    } else if (parts.length > 0) {
      parts.pop();
    }
  }
  return "/".repeat(initialSlashes) + parts.join("/") || ".";
};

const dirname = (value: string): string => {
  const head = value.slice(0, value.lastIndexOf("/") + 1);
  return head && head !== "/".repeat(head.length)
    ? head.replace(/\/+$/, "")
    : head;
};

const joinPath = (left: string, right: string): string =>
  right.startsWith("/")
    ? right
    : left === "" || left.endsWith("/")
      ? left + right
      : `${left}/${right}`;

interface SplitUrl {
  readonly scheme: string;
  readonly netloc: string;
  readonly path: string;
  readonly fragment: string;
}

const SCHEME_CHARS = /^[A-Za-z0-9+.-]+$/;

/**
 * Python 3.14's urllib.parse.urlsplit() for the links markdown-it renders.
 *
 * markdown-it percent-encodes brackets and non-ASCII text in every href, so
 * the IPv6 and NFKC netloc checks that make Python raise cannot apply.
 */
const urlsplit = (raw: string): SplitUrl => {
  // oxlint-disable-next-line eslint/no-control-regex -- urlsplit strips leading C0 controls and spaces.
  let url = raw.replace(/^[\x00-\x20]+/, "").replace(/[\t\r\n]/g, "");
  let scheme = "";
  let netloc = "";
  let fragment = "";
  const colon = url.indexOf(":");
  if (
    colon > 0 &&
    /^[A-Za-z]/.test(url) &&
    SCHEME_CHARS.test(url.slice(0, colon))
  ) {
    scheme = url.slice(0, colon).toLowerCase();
    url = url.slice(colon + 1);
  }
  if (url.startsWith("//")) {
    const delimiters = ["/", "?", "#"]
      .map((delimiter) => url.indexOf(delimiter, 2))
      .filter((index) => index >= 0);
    const end = Math.min(url.length, ...delimiters);
    netloc = url.slice(2, end);
    url = url.slice(end);
  }
  const hash = url.indexOf("#");
  if (hash >= 0) {
    fragment = url.slice(hash + 1);
    url = url.slice(0, hash);
  }
  const query = url.indexOf("?");
  if (query >= 0) {
    url = url.slice(0, query);
  }
  return { scheme, netloc, path: url, fragment };
};

/** Python's urllib.parse.unquote(): UTF-8 with replacement, ASCII runs only. */
export const unquote = (value: string): string => {
  if (!value.includes("%")) {
    return value;
  }
  // oxlint-disable-next-line eslint/no-control-regex -- the ASCII range starts at NUL.
  return value.replace(/[\x00-\x7f]+/g, (run) => {
    const [first = "", ...rest] = run.split("%");
    const bytes: Array<number> = [...encodeUtf8(first)];
    for (const item of rest) {
      if (/^[0-9A-Fa-f]{2}/.test(item)) {
        bytes.push(
          Number.parseInt(item.slice(0, 2), 16),
          ...encodeUtf8(item.slice(2)),
        );
      } else {
        bytes.push(0x25, ...encodeUtf8(item));
      }
    }
    return UTF8_REPLACE.decode(new Uint8Array(bytes));
  });
};

// ---------------------------------------------------------------------------
// Python json.loads with unique keys and no NaN or Infinity
// ---------------------------------------------------------------------------

/** A JSON value with Python's types: integers stay exact as bigint. */
export type JsonValue =
  | null
  | boolean
  | bigint
  | number
  | string
  | ReadonlyArray<JsonValue>
  | JsonObject;
export type JsonObject = ReadonlyMap<string, JsonValue>;

class JsonSyntaxError extends Schema.TaggedError<
  JsonSyntaxError,
  { readonly brand: unique symbol }
>()("JsonSyntaxError", { position: Schema.Finite }) {}

// Python refuses to convert integers longer than this (sys.int_info).
const MAX_INT_DIGITS = 4300;
const JSON_NUMBER = /-?(?:0|[1-9][0-9]*)(\.[0-9]+)?([eE][-+]?[0-9]+)?/y;
const JSON_SPACE = /[ \t\n\r]*/y;

const JSON_ESCAPES: ReadonlyMap<string, string> = new Map([
  ['"', '"'],
  ["\\", "\\"],
  ["/", "/"],
  ["b", "\b"],
  ["f", "\f"],
  ["n", "\n"],
  ["r", "\r"],
  ["t", "\t"],
]);

const parseJsonText = (text: string): JsonValue => {
  let position = 0;
  const fail = (): never => {
    throw new JsonSyntaxError({ position });
  };
  const skipSpace = () => {
    JSON_SPACE.lastIndex = position;
    JSON_SPACE.exec(text);
    position = JSON_SPACE.lastIndex;
  };
  const parseString = (): string => {
    position += 1;
    let result = "";
    for (;;) {
      const character = text[position];
      if (character === undefined || character < " ") {
        return fail();
      }
      position += 1;
      if (character === '"') {
        return result;
      }
      if (character !== "\\") {
        result += character;
        continue;
      }
      const escape = text[position] ?? "";
      position += 1;
      const simple = JSON_ESCAPES.get(escape);
      if (simple !== undefined) {
        result += simple;
      } else if (escape === "u") {
        const hex = text.slice(position, position + 4);
        if (!/^[0-9A-Fa-f]{4}$/.test(hex)) {
          return fail();
        }
        result += String.fromCharCode(Number.parseInt(hex, 16));
        position += 4;
      } else {
        return fail();
      }
    }
  };
  const parseValue = (): JsonValue => {
    const character = text[position];
    if (character === '"') {
      return parseString();
    }
    if (character === "{") {
      position += 1;
      const entries = new Map<string, JsonValue>();
      skipSpace();
      if (text[position] === "}") {
        position += 1;
        return entries;
      }
      for (;;) {
        if (text[position] !== '"') {
          return fail();
        }
        const key = parseString();
        skipSpace();
        if (text[position] !== ":") {
          return fail();
        }
        position += 1;
        skipSpace();
        const value = parseValue();
        if (entries.has(key)) {
          return fail();
        }
        entries.set(key, value);
        skipSpace();
        const next = text[position];
        position += 1;
        if (next === "}") {
          return entries;
        }
        if (next !== ",") {
          return fail();
        }
        skipSpace();
      }
    }
    if (character === "[") {
      position += 1;
      const items: Array<JsonValue> = [];
      skipSpace();
      if (text[position] === "]") {
        position += 1;
        return items;
      }
      for (;;) {
        items.push(parseValue());
        skipSpace();
        const next = text[position];
        position += 1;
        if (next === "]") {
          return items;
        }
        if (next !== ",") {
          return fail();
        }
        skipSpace();
      }
    }
    for (const [literal, value] of [
      ["null", null],
      ["true", true],
      ["false", false],
    ] as const) {
      if (text.startsWith(literal, position)) {
        position += literal.length;
        return value;
      }
    }
    JSON_NUMBER.lastIndex = position;
    const number = JSON_NUMBER.exec(text);
    if (number === null) {
      // Also NaN, Infinity and -Infinity, which the Python parser refused.
      return fail();
    }
    position = JSON_NUMBER.lastIndex;
    if (number[1] === undefined && number[2] === undefined) {
      if (number[0].replace("-", "").length > MAX_INT_DIGITS) {
        return fail();
      }
      return BigInt(number[0]);
    }
    return Number(number[0]);
  };
  skipSpace();
  const value = parseValue();
  skipSpace();
  if (position !== text.length) {
    return fail();
  }
  return value;
};

/** Parse UTF-8 JSON; undefined when it is invalid, has duplicate keys or nests too deep. */
export const parseJson = (
  data: Uint8Array | null | undefined,
): JsonValue | undefined => {
  const text = decode(data);
  if (text === null) {
    return undefined;
  }
  try {
    return parseJsonText(text);
  } catch {
    return undefined;
  }
};

const isObject = (value: JsonValue | undefined): value is JsonObject =>
  value instanceof Map;

const isArray = (
  value: JsonValue | undefined,
): value is ReadonlyArray<JsonValue> => Array.isArray(value);

/** Python's dict.get(): a missing key and JSON null are both None. */
const get = (value: JsonObject, key: string): JsonValue =>
  value.get(key) ?? null;

/** Python's == on decoded JSON, where True == 1 == 1.0. */
const pyEquals = (left: JsonValue, right: JsonValue): boolean => {
  const asNumber = (value: JsonValue): bigint | number | undefined =>
    typeof value === "boolean"
      ? BigInt(value)
      : typeof value === "bigint" || typeof value === "number"
        ? value
        : undefined;
  const leftNumber = asNumber(left);
  const rightNumber = asNumber(right);
  if (leftNumber !== undefined || rightNumber !== undefined) {
    if (leftNumber === undefined || rightNumber === undefined) {
      return false;
    }
    if (typeof leftNumber === typeof rightNumber) {
      return leftNumber === rightNumber;
    }
    const [integer, float] =
      typeof leftNumber === "bigint"
        ? [leftNumber, rightNumber]
        : [rightNumber, leftNumber];
    return Number.isInteger(float) && BigInt(float) === integer;
  }
  if (isArray(left) || isArray(right)) {
    return (
      isArray(left) &&
      isArray(right) &&
      left.length === right.length &&
      left.every((item, index) => pyEquals(item, right[index] ?? null))
    );
  }
  if (isObject(left) || isObject(right)) {
    return (
      isObject(left) && isObject(right) && objectsEqual(left, right, new Set())
    );
  }
  return left === right;
};

const objectsEqual = (
  left: JsonObject,
  right: JsonObject,
  ignored: ReadonlySet<string>,
): boolean => {
  const keys = (value: JsonObject) =>
    [...value.keys()].filter((key) => !ignored.has(key));
  const leftKeys = keys(left);
  return (
    leftKeys.length === keys(right).length &&
    leftKeys.every((key) => {
      const other = right.get(key);
      return other !== undefined && pyEquals(get(left, key), other);
    })
  );
};

// ---------------------------------------------------------------------------
// Python csv.DictReader with the excel dialect
// ---------------------------------------------------------------------------

const CSV_FIELD_LIMIT = 131_072;
const END_OF_LINE = null;

/** Lines as io.StringIO(text, newline="") yields them. */
const universalLines = (text: string): Array<string> =>
  text.match(/[^\r\n]*(?:\r\n|\r|\n)|[^\r\n]+$/g) ?? [];

/** Records as Python's csv.reader yields them, or null where it raises csv.Error. */
export const readCsv = (text: string): Array<Array<string>> | null => {
  const records: Array<Array<string>> = [];
  let fields: Array<string> = [];
  let field = "";
  let fieldLength = 0;
  let state:
    | "start-record"
    | "start-field"
    | "in-field"
    | "in-quoted-field"
    | "quote-in-quoted-field"
    | "eat-crnl" = "start-record";
  const save = () => {
    fields.push(field);
    field = "";
    fieldLength = 0;
  };
  const add = (character: string): boolean => {
    if (fieldLength >= CSV_FIELD_LIMIT) {
      return false;
    }
    field += character;
    fieldLength += 1;
    return true;
  };
  const isNewline = (character: string | null) =>
    character === "\n" || character === "\r";
  const endLine = (character: string | null) => {
    save();
    state = character === END_OF_LINE ? "start-record" : "eat-crnl";
  };
  const process = (character: string | null): boolean => {
    if (state === "start-record") {
      if (character === END_OF_LINE) {
        return true;
      }
      if (isNewline(character)) {
        state = "eat-crnl";
        return true;
      }
      state = "start-field";
    }
    if (state === "start-field") {
      if (character === END_OF_LINE || isNewline(character)) {
        endLine(character);
      } else if (character === '"') {
        state = "in-quoted-field";
      } else if (character === ",") {
        save();
      } else {
        state = "in-field";
        return add(character);
      }
      return true;
    }
    if (state === "in-field") {
      if (character === END_OF_LINE || isNewline(character)) {
        endLine(character);
      } else if (character === ",") {
        save();
        state = "start-field";
      } else {
        return add(character);
      }
      return true;
    }
    if (state === "in-quoted-field") {
      if (character === '"') {
        state = "quote-in-quoted-field";
      } else if (character !== END_OF_LINE) {
        return add(character);
      }
      return true;
    }
    if (state === "quote-in-quoted-field") {
      if (character === '"') {
        state = "in-quoted-field";
        return add(character);
      }
      if (character === ",") {
        save();
        state = "start-field";
      } else if (character === END_OF_LINE || isNewline(character)) {
        endLine(character);
      } else {
        // Not strict: text after a closing quote joins the field.
        state = "in-field";
        return add(character);
      }
      return true;
    }
    if (isNewline(character)) {
      return true;
    }
    if (character === END_OF_LINE) {
      state = "start-record";
      return true;
    }
    return false;
  };
  const endRecord = () => {
    if (state === "start-record") {
      records.push(fields);
      fields = [];
    }
  };
  // Not strict: data that ends inside a quoted field still ends the record.
  const endData = () => {
    if (fieldLength !== 0 || state === "in-quoted-field") {
      save();
      records.push(fields);
    }
  };
  for (const line of universalLines(text)) {
    for (const character of line) {
      if (!process(character)) {
        return null;
      }
    }
    if (!process(END_OF_LINE)) {
      return null;
    }
    endRecord();
  }
  endData();
  return records;
};

type CsvRow = ReadonlyMap<string, string>;

/** Every declared field is present in a row csvRows returned. */
const cell = (row: CsvRow, field: string): string => row.get(field) ?? "";

const csvRows = (
  snapshot: TreeSnapshot,
  relative: string,
  expectedFields: ReadonlyArray<string>,
  code: string,
  findings: Array<Finding>,
): Array<CsvRow> | null => {
  const text = decode(snapshot.files.get(relative));
  if (text === null) {
    findings.push(
      finding(code, relative, "The register must be readable UTF-8 CSV."),
    );
    return null;
  }
  const records = readCsv(text);
  const header = records?.[0] ?? [];
  if (
    records === null ||
    header.length !== expectedFields.length ||
    !expectedFields.every((field) => header.includes(field)) ||
    !header.every((field) => expectedFields.includes(field))
  ) {
    findings.push(
      finding(
        code,
        relative,
        "The register has an unsupported CSV header or row shape.",
      ),
    );
    return null;
  }
  const rows: Array<CsvRow> = [];
  // csv.DictReader skips blank records after the header.
  for (const [index, record] of records
    .slice(1)
    .filter((item) => item.length > 0)
    .entries()) {
    if (record.length !== header.length) {
      findings.push(
        finding(
          code,
          relative,
          "A register row does not match the declared header.",
          index + 2,
        ),
      );
      return null;
    }
    rows.push(
      new Map(header.map((field, column) => [field, record[column] ?? ""])),
    );
  }
  return rows;
};

// ---------------------------------------------------------------------------
// Tree scan
// ---------------------------------------------------------------------------

/** Read a bounded regular file without following a final symlink. */
const openRegular = (file: string): Uint8Array | null => {
  let descriptor: number | undefined;
  try {
    descriptor = fs.openSync(
      file,
      fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW,
    );
    const metadata = fs.fstatSync(descriptor);
    if (
      !metadata.isFile() ||
      metadata.size < 0 ||
      metadata.size > MAX_FILE_BYTES
    ) {
      return null;
    }
    const chunks: Array<Uint8Array> = [];
    let total = 0;
    while (total <= MAX_FILE_BYTES) {
      const chunk = new Uint8Array(
        Math.min(1 << 20, MAX_FILE_BYTES + 1 - total),
      );
      const count = fs.readSync(descriptor, chunk);
      if (count === 0) {
        break;
      }
      chunks.push(chunk.subarray(0, count));
      total += count;
    }
    return total <= MAX_FILE_BYTES ? Buffer.concat(chunks) : null;
  } catch {
    return null;
  } finally {
    if (descriptor !== undefined) {
      fs.closeSync(descriptor);
    }
  }
};

const lstat = (target: string): fs.Stats | null => {
  try {
    return fs.lstatSync(target);
  } catch {
    return null;
  }
};

const scanTree = (
  rootValue: string,
  findings: Array<Finding>,
  installed: boolean,
): TreeSnapshot | null => {
  const notDirectory = installed
    ? "installed-not-directory"
    : "source-not-directory";
  const root = path.resolve(rootValue);
  const rootStat = lstat(root);
  if (rootStat === null) {
    findings.push(
      finding(notDirectory, ".", "The release root cannot be inspected."),
    );
    return null;
  }
  if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
    findings.push(
      finding(
        rootStat.isSymbolicLink() ? "symlink-forbidden" : notDirectory,
        ".",
        "The release root must be a real directory.",
      ),
    );
    return null;
  }

  const files = new Map<string, Uint8Array | null>();
  const skills = new Set<string>();
  let entriesSeen = 0;

  const visit = (
    directory: string,
    parts: ReadonlyArray<string>,
    depth: number,
  ) => {
    const relativeDirectory = parts.join("/") || ".";
    if (depth > MAX_TREE_DEPTH) {
      findings.push(
        finding(
          "tree-too-deep",
          relativeDirectory,
          "Release directory nesting exceeds the limit.",
        ),
      );
      return;
    }
    let names: Array<string>;
    try {
      names = sortedStrings(fs.readdirSync(directory));
    } catch {
      findings.push(
        finding(
          "directory-unreadable",
          relativeDirectory,
          "A release directory cannot be inspected.",
        ),
      );
      return;
    }
    for (const name of names) {
      entriesSeen += 1;
      if (entriesSeen > MAX_FILE_COUNT) {
        findings.push(
          finding(
            "tree-too-large",
            relativeDirectory,
            "The release exceeds its entry limit.",
          ),
        );
        return;
      }
      const childParts = [...parts, name];
      const relative = childParts.join("/");
      const child = path.join(directory, name);
      const childStat = lstat(child);
      if (childStat === null) {
        findings.push(
          finding(
            "path-unreadable",
            relative,
            "A release path cannot be inspected.",
          ),
        );
        continue;
      }
      if (childStat.isSymbolicLink()) {
        findings.push(
          finding(
            "symlink-forbidden",
            relative,
            "Release payloads must not contain symbolic links.",
          ),
        );
        continue;
      }
      if (name === ".git") {
        if (installed) {
          findings.push(
            finding(
              "git-residue",
              relative,
              "Installed payloads must not contain VCS metadata.",
            ),
          );
        }
        continue;
      }
      if (casefold(relative) === "hooks/hooks.json") {
        findings.push(
          finding(
            "hook-artifact-present",
            relative,
            "The plugin must not provide the host's default hook configuration.",
          ),
        );
      }
      if (
        CACHE_DIRECTORY_NAMES.has(name) ||
        CACHE_FILE_NAMES.has(name) ||
        CACHE_SUFFIXES.some((suffix) => name.endsWith(suffix))
      ) {
        findings.push(
          finding(
            "generated-cache-present",
            relative,
            "Generated caches are not release payloads.",
          ),
        );
        continue;
      }
      if (childStat.isDirectory()) {
        if (parts.length === 1 && parts[0] === "skills") {
          skills.add(name);
        }
        visit(child, childParts, depth + 1);
        continue;
      }
      if (!childStat.isFile()) {
        findings.push(
          finding(
            "special-file-forbidden",
            relative,
            "Release payloads may contain regular files only.",
          ),
        );
        continue;
      }
      const loaded = openRegular(child);
      files.set(relative, loaded);
      if (loaded === null) {
        findings.push(
          finding(
            "file-unreadable",
            relative,
            "A regular release file could not be read safely.",
          ),
        );
      }
    }
  };

  visit(root, [], 0);
  return { files, skills };
};

// ---------------------------------------------------------------------------
// Source checks
// ---------------------------------------------------------------------------

const sortedFiles = (snapshot: TreeSnapshot) =>
  sortedStrings(snapshot.files.keys());

const scanText = (snapshot: TreeSnapshot, findings: Array<Finding>) => {
  for (const relative of sortedFiles(snapshot)) {
    const text = decode(snapshot.files.get(relative));
    if (text === null) {
      continue;
    }
    for (const [index, line] of boundedLines(text).entries()) {
      if (
        ABSOLUTE_USER_PATHS.some((hostPath) => line.includes(hostPath)) ||
        casefold(line).includes(FILE_SCHEME)
      ) {
        findings.push(
          finding(
            "absolute-path-forbidden",
            relative,
            "Release text must not expose host paths.",
            index + 1,
          ),
        );
        break;
      }
    }
  }
};

const validateRequired = (snapshot: TreeSnapshot, findings: Array<Finding>) => {
  const required = [CODEX_MANIFEST_RELATIVE];
  for (const name of EXPECTED_SKILLS) {
    required.push(
      `skills/${name}/SKILL.md`,
      `skills/${name}/agents/openai.yaml`,
    );
  }
  for (const relative of sortedStrings(required)) {
    if (!snapshot.files.has(relative)) {
      findings.push(
        finding(
          "required-path-missing",
          relative,
          "The release requires this regular file.",
        ),
      );
    }
  }
  for (const name of sortedStrings(EXPECTED_SKILLS)) {
    if (!snapshot.skills.has(name)) {
      findings.push(
        finding(
          "required-skill-directory-missing",
          `skills/${name}`,
          "The release requires this skill entry.",
        ),
      );
    }
  }
  for (const name of sortedStrings(snapshot.skills)) {
    if (!EXPECTED_SKILLS.has(name)) {
      findings.push(
        finding(
          "unexpected-skill-directory",
          `skills/${name}`,
          "Only the supported skill entries are discoverable.",
        ),
      );
    }
  }
};

const validateManifest = (snapshot: TreeSnapshot, findings: Array<Finding>) => {
  const value = parseJson(snapshot.files.get(CODEX_MANIFEST_RELATIVE));
  if (!isObject(value)) {
    findings.push(
      finding(
        "manifest-invalid",
        CODEX_MANIFEST_RELATIVE,
        "The plugin manifest must be a JSON object with unique keys.",
      ),
    );
  } else if (value.has("hooks")) {
    findings.push(
      finding(
        "manifest-hook-forbidden",
        CODEX_MANIFEST_RELATIVE,
        "The Prose manifest must not register hooks.",
      ),
    );
  }
};

const NOT_ANCHOR_CHARACTER = /[^\p{L}\p{M}\p{N}\p{Pc} -]/gu;

/** The anchor GitHub-style renderers give a heading title. */
const anchorBase = (title: string): string =>
  title.toLowerCase().replace(NOT_ANCHOR_CHARACTER, "").replaceAll(" ", "-");

/**
 * Resolve rendered local links and share heading anchors with provenance checks.
 *
 * Record each link that resolves to a payload file in edges, for the reach check.
 */
const validateMarkdown = (
  snapshot: TreeSnapshot,
  findings: Array<Finding>,
  edges: Edges,
): Anchors => {
  const parser = new MarkdownIt("commonmark");
  const anchors = new Map<string, Set<string>>();
  const links: Array<{ relative: string; href: string; line: number }> = [];
  for (const relative of sortedFiles(snapshot)) {
    if (!relative.endsWith(".md")) {
      continue;
    }
    const text = decode(snapshot.files.get(relative));
    if (text === null) {
      findings.push(
        finding("markdown-invalid", relative, "Markdown must be UTF-8 text."),
      );
      continue;
    }
    const tokens = parser.parse(text, {});
    const headings = new Set<string>();
    for (const [index, token] of tokens.entries()) {
      if (token.type === "heading_open") {
        const title = (tokens[index + 1]?.children ?? [])
          .filter(
            (child) => child.type === "text" || child.type === "code_inline",
          )
          .map((child) => child.content)
          .join("");
        const base = anchorBase(title);
        let anchor = base;
        let suffix = 0;
        while (headings.has(anchor)) {
          suffix += 1;
          anchor = `${base}-${String(suffix)}`;
        }
        headings.add(anchor);
      }
      for (const child of token.children ?? []) {
        if (child.type === "link_open" || child.type === "image") {
          const href = child.attrGet(
            child.type === "link_open" ? "href" : "src",
          );
          links.push({
            relative,
            href: href === null ? "" : String(href),
            line: (token.map?.[0] ?? 0) + 1,
          });
        }
      }
    }
    anchors.set(relative, headings);
  }
  for (const { relative, href, line } of links) {
    const url = urlsplit(href);
    if (url.scheme || url.netloc) {
      continue;
    }
    const target = unquote(url.path);
    const destination = target
      ? normpath(joinPath(dirname(relative), target))
      : relative;
    if (
      target.startsWith("/") ||
      target.includes("\\") ||
      destination.startsWith("../")
    ) {
      findings.push(
        finding(
          "markdown-link-invalid",
          relative,
          `Local link leaves the payload: ${pythonRepr(href)}.`,
          line,
        ),
      );
      continue;
    }
    if (!snapshot.files.has(destination)) {
      findings.push(
        finding(
          "markdown-link-missing",
          relative,
          `Local link target is missing: ${pythonRepr(href)}.`,
          line,
        ),
      );
      continue;
    }
    addEdge(edges, relative, destination);
    if (
      url.fragment &&
      destination.endsWith(".md") &&
      !(anchors.get(destination)?.has(unquote(url.fragment)) ?? false)
    ) {
      findings.push(
        finding(
          "markdown-anchor-missing",
          relative,
          `Local heading anchor is missing: ${pythonRepr(href)}.`,
          line,
        ),
      );
    }
  }
  return anchors;
};

const addEdge = (edges: Edges, from: string, to: string) => {
  const targets = edges.get(from) ?? new Set<string>();
  targets.add(to);
  edges.set(from, targets);
};

const hasAnchor = (
  anchors: Anchors,
  relative: string,
  anchor: string,
): boolean => anchors.get(relative)?.has(anchor) ?? false;

/** Check the authority register; each evidence_record it names is an edge. */
const validateSourceAuthorities = (
  snapshot: TreeSnapshot,
  anchors: Anchors,
  findings: Array<Finding>,
  edges: Edges,
): Set<string> => {
  const relative = SOURCE_AUTHORITIES_RELATIVE;
  const rows = csvRows(
    snapshot,
    relative,
    SOURCE_AUTHORITY_FIELDS,
    "source-authorities-invalid",
    findings,
  );
  const seenIds = new Set<string>();
  if (rows === null) {
    return seenIds;
  }
  for (const [index, row] of rows.entries()) {
    const line = index + 2;
    const authorityId = cell(row, "authority_id");
    const locator = cell(row, "evidence_record");
    if (!authorityId || seenIds.has(authorityId)) {
      findings.push(
        finding(
          "source-authorities-invalid",
          relative,
          "Every authority record needs a unique non-empty authority_id.",
          line,
        ),
      );
      continue;
    }
    seenIds.add(authorityId);
    if (locator.split("#").length !== 2) {
      findings.push(
        finding(
          "source-evidence-record-invalid",
          relative,
          "Each evidence_record must name one source-evidence Markdown path and anchor.",
          line,
        ),
      );
      continue;
    }
    const [evidencePath = "", anchor = ""] = locator.split("#");
    if (
      !evidencePath.startsWith("source-evidence/") ||
      !evidencePath.endsWith(".md") ||
      normpath(evidencePath) !== evidencePath ||
      evidencePath.startsWith("/") ||
      evidencePath.includes("\\") ||
      !anchor
    ) {
      findings.push(
        finding(
          "source-evidence-record-invalid",
          relative,
          "Each evidence_record must use a safe canonical source-evidence path and non-empty heading anchor.",
          line,
        ),
      );
      continue;
    }
    const payloadPath = `skills/prose/references/${evidencePath}`;
    if (decode(snapshot.files.get(payloadPath)) === null) {
      findings.push(
        finding(
          "source-evidence-record-missing",
          relative,
          `The evidence record for ${authorityId} names a missing file.`,
          line,
        ),
      );
      continue;
    }
    addEdge(edges, relative, payloadPath);
    if (!hasAnchor(anchors, payloadPath, anchor)) {
      findings.push(
        finding(
          "source-evidence-anchor-missing",
          relative,
          `The evidence record for ${authorityId} names a missing heading anchor.`,
          line,
        ),
      );
    }
  }
  return seenIds;
};

const validateTerminology = (
  snapshot: TreeSnapshot,
  authorityIds: ReadonlySet<string>,
  findings: Array<Finding>,
) => {
  const rows = csvRows(
    snapshot,
    TERMINOLOGY_RELATIVE,
    TERMINOLOGY_FIELDS,
    "terminology-register-invalid",
    findings,
  );
  if (rows === null) {
    return;
  }
  const seenIds = new Set<string>();
  for (const [index, row] of rows.entries()) {
    const line = index + 2;
    const termId = cell(row, "term_id");
    const sourceId = cell(row, "source_id");
    if (
      !TERM_ID_RE.test(termId) ||
      seenIds.has(termId) ||
      !strip(cell(row, "scope")) ||
      !strip(cell(row, "preferred_designation")) ||
      !SOURCE_ID_RE.test(sourceId)
    ) {
      findings.push(
        finding(
          "terminology-register-invalid",
          TERMINOLOGY_RELATIVE,
          "Every terminology row needs a unique valid term ID, source ID, scope, and preferred designation.",
          line,
        ),
      );
      continue;
    }
    seenIds.add(termId);
    if (!sourceId.startsWith("LOCAL-") && !authorityIds.has(sourceId)) {
      findings.push(
        finding(
          "terminology-source-missing",
          TERMINOLOGY_RELATIVE,
          `Term ${termId} names unknown authority ${pythonRepr(sourceId)}.`,
          line,
        ),
      );
    }
  }
};

const hasDuplicates = (values: ReadonlyArray<string>): boolean =>
  new Set(values).size !== values.length;

const validateGoogleRegisters = (
  snapshot: TreeSnapshot,
  anchors: Anchors,
  findings: Array<Finding>,
) => {
  const code = "google-register-invalid";
  const pages = csvRows(
    snapshot,
    GOOGLE_PAGES.path,
    GOOGLE_PAGES.fields,
    code,
    findings,
  );
  const decisions = csvRows(
    snapshot,
    GOOGLE_DECISIONS.path,
    GOOGLE_DECISIONS.fields,
    code,
    findings,
  );
  const entries = csvRows(
    snapshot,
    GOOGLE_ENTRIES.path,
    GOOGLE_ENTRIES.fields,
    code,
    findings,
  );

  if (pages !== null) {
    const pageIds = new Set<string>();
    const sequences = new Set<string>();
    for (const [index, row] of pages.entries()) {
      const pageId = cell(row, "page_id");
      const sequence = cell(row, "audit_sequence");
      if (
        !GOOGLE_PAGE_ID_RE.test(pageId) ||
        pageIds.has(pageId) ||
        !isDecimal(sequence) ||
        sequences.has(sequence) ||
        GOOGLE_PAGES.fields.some((field) => !strip(cell(row, field)))
      ) {
        findings.push(
          finding(
            code,
            GOOGLE_PAGES.path,
            "Every Google page needs a unique page ID, audit sequence, and complete provenance row.",
            index + 2,
          ),
        );
      }
      pageIds.add(pageId);
      sequences.add(sequence);
    }
    if (pages.length === 0) {
      findings.push(
        finding(
          code,
          GOOGLE_PAGES.path,
          "The Google page register must not be empty.",
        ),
      );
    }
  }

  let decisionIds: Set<string> | null = null;
  if (decisions !== null) {
    const ids = new Set<string>();
    decisionIds = ids;
    for (const [index, row] of decisions.entries()) {
      const decisionId = cell(row, "decision_id");
      const destinations = cell(row, "destinations").split(";");
      let invalid =
        !GOOGLE_DECISION_ID_RE.test(decisionId) ||
        ids.has(decisionId) ||
        GOOGLE_DECISIONS.fields.some((field) => !strip(cell(row, field))) ||
        destinations.some((destination) => !destination) ||
        hasDuplicates(destinations);
      for (const destination of destinations) {
        if (AUTHORITY_DESTINATION_RE.test(destination)) {
          continue;
        }
        const hash = destination.indexOf("#");
        const target = hash < 0 ? destination : destination.slice(0, hash);
        const fragment = hash < 0 ? "" : destination.slice(hash + 1);
        const payloadPath = `skills/prose/${target}`;
        if (
          !target.startsWith("references/") ||
          normpath(target) !== target ||
          destination.includes("\\") ||
          destination.includes("?") ||
          unquote(destination) !== destination ||
          !target.endsWith(".md") ||
          !snapshot.files.has(payloadPath) ||
          (hash >= 0 &&
            (!fragment || !hasAnchor(anchors, payloadPath, fragment)))
        ) {
          invalid = true;
        }
      }
      if (invalid) {
        findings.push(
          finding(
            code,
            GOOGLE_DECISIONS.path,
            "Every Google decision needs a unique ID and resolvable reference destinations.",
            index + 2,
          ),
        );
      }
      ids.add(decisionId);
    }
    if (decisions.length === 0) {
      findings.push(
        finding(
          code,
          GOOGLE_DECISIONS.path,
          "The Google decision register must not be empty.",
        ),
      );
    }
  }

  if (entries !== null) {
    const sequences = new Set<string>();
    const entryAnchors = new Set<string>();
    for (const [index, row] of entries.entries()) {
      const sequence = cell(row, "sequence");
      const anchor = cell(row, "anchor");
      const joined = cell(row, "decision_ids").split(";");
      const known = decisionIds;
      if (
        !isDecimal(sequence) ||
        sequences.has(sequence) ||
        !strip(anchor) ||
        entryAnchors.has(anchor) ||
        !strip(cell(row, "partition")) ||
        !strip(cell(row, "source_status")) ||
        joined.some((decisionId) => !decisionId) ||
        hasDuplicates(joined) ||
        (known !== null && joined.some((decisionId) => !known.has(decisionId)))
      ) {
        findings.push(
          finding(
            code,
            GOOGLE_ENTRIES.path,
            "Every Google word-list entry needs a unique sequence and anchor and valid decision joins.",
            index + 2,
          ),
        );
      }
      sequences.add(sequence);
      entryAnchors.add(anchor);
    }
    if (entries.length === 0) {
      findings.push(
        finding(
          code,
          GOOGLE_ENTRIES.path,
          "The Google word-list entry register must not be empty.",
        ),
      );
    }
  }
};

const validateResearchSources = (
  snapshot: TreeSnapshot,
  authorityIds: ReadonlySet<string>,
  findings: Array<Finding>,
) => {
  const text = decode(snapshot.files.get(RESEARCH_CORPUS_RELATIVE));
  if (text === null) {
    findings.push(
      finding(
        "research-corpus-invalid",
        RESEARCH_CORPUS_RELATIVE,
        "The research corpus must be UTF-8 Markdown.",
      ),
    );
    return;
  }
  for (const [index, line] of boundedLines(text).entries()) {
    for (const [, authorityId = ""] of line.matchAll(RESEARCH_AUTHORITY_RE)) {
      if (!authorityIds.has(authorityId)) {
        findings.push(
          finding(
            "research-source-missing",
            RESEARCH_CORPUS_RELATIVE,
            `The research rationale cites unknown authority ${pythonRepr(authorityId)}.`,
            index + 1,
          ),
        );
      }
    }
  }
};

/** Every file in a skill's references/ needs a chain of links from its SKILL.md. */
const validateReach = (
  snapshot: TreeSnapshot,
  edges: Edges,
  findings: Array<Finding>,
) => {
  for (const skill of sortedStrings(snapshot.skills)) {
    const skillPrefix = `skills/${skill}/`;
    const entry = `${skillPrefix}SKILL.md`;
    if (!snapshot.files.has(entry)) {
      continue;
    }
    const reached = new Set([entry]);
    const pending = [entry];
    for (
      let current = pending.pop();
      current !== undefined;
      current = pending.pop()
    ) {
      for (const target of edges.get(current) ?? []) {
        if (!reached.has(target) && target.startsWith(skillPrefix)) {
          reached.add(target);
          pending.push(target);
        }
      }
    }
    const prefix = `${skillPrefix}references/`;
    for (const relative of sortedFiles(snapshot)) {
      if (relative.startsWith(prefix) && !reached.has(relative)) {
        findings.push(
          finding(
            "reference-unreachable",
            relative,
            `No chain of links from ${entry} reaches this reference file.`,
          ),
        );
      }
    }
  }
};

// ---------------------------------------------------------------------------
// Installed parity
// ---------------------------------------------------------------------------

/** Claude's copy carries its own manifest and build record in .claude-plugin/. */
const claudeManifestParity = (
  source: TreeSnapshot,
  installed: TreeSnapshot,
  findings: Array<Finding>,
) => {
  const ours = parseJson(source.files.get(CODEX_MANIFEST_RELATIVE));
  const theirs = parseJson(installed.files.get(CLAUDE_MANIFEST_RELATIVE));
  // The checks of the source name its own manifest when that is broken.
  if (!isObject(ours)) {
    return;
  }
  if (!isObject(theirs)) {
    findings.push(
      finding(
        "installed-manifest-invalid",
        CLAUDE_MANIFEST_RELATIVE,
        "Claude's manifest doesn't hold a JSON object.",
      ),
    );
    return;
  }
  const base = (version: JsonValue): JsonValue =>
    typeof version === "string" ? (version.split("+")[0] ?? "") : version;
  if (
    !pyEquals(get(theirs, "name"), get(ours, "name")) ||
    !pyEquals(base(get(theirs, "version")), base(get(ours, "version")))
  ) {
    findings.push(
      finding(
        "installed-manifest-mismatch",
        CLAUDE_MANIFEST_RELATIVE,
        "Claude's manifest names a different plugin or version from the source.",
      ),
    );
  }
};

const explicitOpenaiYaml = (
  sourceBytes: Uint8Array | null,
): Uint8Array | null => {
  const needle = "allow_implicit_invocation: true";
  const text = decode(sourceBytes);
  if (text === null || text.split(needle).length !== 2) {
    return null;
  }
  return encodeUtf8(text.replace(needle, "allow_implicit_invocation: false"));
};

const explicitClaudeSkillMd = (
  sourceBytes: Uint8Array | null,
): Uint8Array | null => {
  const text = decode(sourceBytes);
  if (text === null) {
    return null;
  }
  const lines = splitLinesKeepEnds(text);
  if (lines.length === 0 || strip(lines[0] ?? "") !== "---") {
    return null;
  }
  const close = lines.findIndex(
    (line, index) => index > 0 && strip(line) === "---",
  );
  if (close < 0) {
    return null;
  }
  lines.splice(close, 0, "disable-model-invocation: true\n");
  return encodeUtf8(lines.join(""));
};

const codexExplicitManifestMatches = (
  sourceBytes: Uint8Array,
  installedBytes: Uint8Array,
): boolean => {
  const ours = parseJson(sourceBytes);
  const theirs = parseJson(installedBytes);
  if (!isObject(ours) || !isObject(theirs)) {
    return false;
  }
  const sourceVersion = get(ours, "version");
  const installedVersion = get(theirs, "version");
  if (
    typeof sourceVersion !== "string" ||
    typeof installedVersion !== "string"
  ) {
    return false;
  }
  return (
    installedVersion.startsWith(sourceVersion) &&
    EXPLICIT_VERSION_SUFFIX_RE.test(
      installedVersion.slice(sourceVersion.length),
    ) &&
    objectsEqual(theirs, ours, new Set(["version"]))
  );
};

/** Validate .dotfiles-policy.json when present and return its explicit skill set. */
const dotfilesExplicitSkills = (
  source: TreeSnapshot,
  installed: TreeSnapshot,
  findings: Array<Finding>,
): ReadonlySet<string> | null => {
  if (!installed.files.has(DOTFILES_POLICY_RELATIVE)) {
    return null;
  }
  const policy = parseJson(installed.files.get(DOTFILES_POLICY_RELATIVE));
  const manifest = parseJson(source.files.get(CODEX_MANIFEST_RELATIVE));
  const sourceVersion = isObject(manifest) ? get(manifest, "version") : null;
  const explicit = isObject(policy) ? get(policy, "explicit") : null;
  const names: Array<string> = [];
  if (isArray(explicit)) {
    for (const name of explicit) {
      if (typeof name !== "string" || !source.skills.has(name)) {
        break;
      }
      names.push(name);
    }
  }
  if (
    !isObject(policy) ||
    !pyEquals(get(policy, "schema"), 2n) ||
    !pyEquals(get(policy, "upstream_version"), sourceVersion) ||
    !isArray(explicit) ||
    explicit.length === 0 ||
    names.length !== explicit.length ||
    hasDuplicates(names)
  ) {
    findings.push(
      finding(
        "installed-policy-invalid",
        DOTFILES_POLICY_RELATIVE,
        "The dotfiles explicit-policy record does not match the source version or skills.",
      ),
    );
    return null;
  }
  return new Set(names);
};

const filterFiles = (
  snapshot: TreeSnapshot,
  keep: (relative: string) => boolean,
): TreeSnapshot => ({
  files: new Map([...snapshot.files].filter(([relative]) => keep(relative))),
  skills: snapshot.skills,
});

const payloadParity = (
  sourceSnapshot: TreeSnapshot,
  installedSnapshot: TreeSnapshot,
  findings: Array<Finding>,
) => {
  let source = sourceSnapshot;
  let installed = installedSnapshot;
  const isClaude =
    installed.files.has(CLAUDE_MANIFEST_RELATIVE) &&
    !installed.files.has(CODEX_MANIFEST_RELATIVE);
  const explicitSkills = dotfilesExplicitSkills(source, installed, findings);
  if (isClaude) {
    claudeManifestParity(source, installed, findings);
    source = filterFiles(source, (relative) => relative.startsWith("skills/"));
    installed = filterFiles(
      installed,
      (relative) => !relative.startsWith(".claude-plugin/"),
    );
  }
  if (explicitSkills !== null) {
    installed = filterFiles(
      installed,
      (relative) => relative !== DOTFILES_POLICY_RELATIVE,
    );
  }
  const sourcePaths = [...source.files.keys()];
  if (
    sourcePaths.length !== installed.files.size ||
    !sourcePaths.every((relative) => installed.files.has(relative))
  ) {
    findings.push(
      finding(
        "payload-file-set-mismatch",
        ".",
        "Installed payload file set differs from source.",
      ),
    );
  }
  for (const relative of sortedStrings(sourcePaths)) {
    const left = source.files.get(relative) ?? null;
    const right = installed.files.get(relative) ?? null;
    if (left === null || right === null || bytesEqual(left, right)) {
      continue;
    }
    if (explicitSkills !== null) {
      if (
        !isClaude &&
        relative === CODEX_MANIFEST_RELATIVE &&
        codexExplicitManifestMatches(left, right)
      ) {
        continue;
      }
      const parts = relative.split("/");
      const rest = parts.slice(2).join("/");
      if (
        parts.length >= 3 &&
        parts[0] === "skills" &&
        explicitSkills.has(parts[1] ?? "")
      ) {
        const expected =
          rest === "agents/openai.yaml"
            ? explicitOpenaiYaml(left)
            : isClaude && rest === "SKILL.md"
              ? explicitClaudeSkillMd(left)
              : null;
        if (expected !== null && bytesEqual(expected, right)) {
          continue;
        }
      }
    }
    findings.push(
      finding(
        "payload-digest-mismatch",
        relative,
        "Installed payload bytes differ from source bytes.",
      ),
    );
  }
};

// ---------------------------------------------------------------------------
// Entry points
// ---------------------------------------------------------------------------

const collectFindings = (source: string, installed: string | undefined) => {
  const findings: Array<Finding> = [];
  const sourceSnapshot = scanTree(source, findings, false);
  if (sourceSnapshot === null) {
    return findings;
  }
  scanText(sourceSnapshot, findings);
  validateRequired(sourceSnapshot, findings);
  validateManifest(sourceSnapshot, findings);
  const edges: Edges = new Map();
  const anchors = validateMarkdown(sourceSnapshot, findings, edges);
  const authorityIds = validateSourceAuthorities(
    sourceSnapshot,
    anchors,
    findings,
    edges,
  );
  validateTerminology(sourceSnapshot, authorityIds, findings);
  validateGoogleRegisters(sourceSnapshot, anchors, findings);
  validateResearchSources(sourceSnapshot, authorityIds, findings);
  validateReach(sourceSnapshot, edges, findings);
  if (installed !== undefined) {
    const installedSnapshot = scanTree(installed, findings, true);
    if (installedSnapshot !== null) {
      payloadParity(sourceSnapshot, installedSnapshot, findings);
    }
  }
  return findings;
};

/**
 * Every finding for SOURCE, and for INSTALLED against it when given, sorted.
 * Unreadable trees and files become findings, so this never fails.
 */
export const validate = (
  source: string,
  installed?: string,
): Effect.Effect<ReadonlyArray<Finding>> =>
  Effect.sync(() => collectFindings(source, installed).sort(compareFindings));

/** The --json report, byte for byte as Python's json.dumps(sort_keys=True, indent=2). */
export const renderJson = (findings: ReadonlyArray<Finding>): string =>
  jsonText(
    {
      checks_passed: findings.length === 0,
      findings: findings.map((item) =>
        item.line === undefined
          ? { code: item.code, message: item.message, path: item.path }
          : {
              code: item.code,
              line: item.line,
              message: item.message,
              path: item.path,
            },
      ),
      schema_version: REPORT_SCHEMA_VERSION,
    },
    2,
  );

export const renderText = (findings: ReadonlyArray<Finding>): string =>
  findings.length === 0
    ? "release validation passed"
    : findings
        .map((item) => {
          const location =
            item.line === undefined
              ? item.path
              : `${item.path}:${String(item.line)}`;
          return `${item.code}: ${location}: ${item.message}`;
        })
        .join("\n");

class UsageError extends Schema.TaggedError<
  UsageError,
  { readonly brand: unique symbol }
>()("UsageError", { message: Schema.String }) {}

type Command =
  | { readonly kind: "help" }
  | {
      readonly kind: "validate";
      readonly source: string;
      readonly installed: string | undefined;
      readonly json: boolean;
    };

const PROGRAM = "validate-release.ts";
const USAGE = `usage: ${PROGRAM} [-h] --source SOURCE [--installed INSTALLED] [--json]`;
const HELP = `${USAGE}

Validate the Prose source payload and an optional installed copy.

Check payload hygiene, skill topology, local reference integrity, that each
skill's SKILL.md reaches every file in its references/, provenance registers,
and exact source-installed parity.

options:
  -h, --help            show this help message and exit
  --source SOURCE       plugin source root
  --installed INSTALLED
                        actual installed plugin root
  --json                emit structured JSON findings`;

const LONG_OPTIONS = ["--help", "--source", "--installed", "--json"] as const;
type LongOption = (typeof LONG_OPTIONS)[number];

/** argparse's view of one argument: an option, or a value or positional. */
const classify = (
  argument: string,
):
  | { readonly option: LongOption; readonly inline: string | undefined }
  | "value"
  | "unknown" => {
  if (argument === "-h") {
    return { option: "--help", inline: undefined };
  }
  if (!argument.startsWith("-") || argument === "-") {
    return "value";
  }
  const equals = argument.indexOf("=");
  const name =
    argument.startsWith("--") && equals >= 0
      ? argument.slice(0, equals)
      : argument;
  const inline = name === argument ? undefined : argument.slice(equals + 1);
  // argparse accepts any unambiguous prefix of a long option.
  const matches =
    name.startsWith("--") && name.length > 2
      ? LONG_OPTIONS.filter((option) => option.startsWith(name))
      : [];
  const [option] = matches;
  if (matches.length === 1 && option !== undefined) {
    return { option, inline };
  }
  if (/^-\d+$|^-\d*\.\d+$/.test(argument) || argument.includes(" ")) {
    return "value";
  }
  return "unknown";
};

/** The flags argparse gave the Python validator: --source, --installed, --json. */
export const parseArguments = Effect.fn("parseArguments")(function* (
  argv: ReadonlyArray<string>,
) {
  let source: string | undefined;
  let installed: string | undefined;
  let json = false;
  const unrecognized: Array<string> = [];
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index] ?? "";
    if (argument === "--") {
      unrecognized.push(...argv.slice(index + 1));
      break;
    }
    const kind = classify(argument);
    if (kind === "value" || kind === "unknown") {
      unrecognized.push(argument);
      continue;
    }
    if (kind.option === "--help" || kind.option === "--json") {
      if (kind.inline !== undefined) {
        return yield* new UsageError({
          message: `argument ${kind.option === "--help" ? "-h/--help" : "--json"}: ignored explicit argument ${pythonRepr(kind.inline)}`,
        });
      }
      if (kind.option === "--help") {
        return { kind: "help" } satisfies Command;
      }
      json = true;
      continue;
    }
    let value = kind.inline;
    if (value === undefined) {
      const next = argv[index + 1];
      if (next === undefined || classify(next) !== "value") {
        return yield* new UsageError({
          message: `argument ${kind.option}: expected one argument`,
        });
      }
      value = next;
      index += 1;
    }
    if (kind.option === "--source") {
      source = value;
    } else {
      installed = value;
    }
  }
  if (source === undefined) {
    return yield* new UsageError({
      message: "the following arguments are required: --source",
    });
  }
  if (unrecognized.length > 0) {
    return yield* new UsageError({
      message: `unrecognized arguments: ${unrecognized.join(" ")}`,
    });
  }
  return { kind: "validate", source, installed, json } satisfies Command;
});

/** Run the CLI and return its exit code: 0 clean, 1 findings, 2 usage error. */
export const main = Effect.fn("main")(
  function* (argv: ReadonlyArray<string>) {
    const command = yield* parseArguments(argv);
    if (command.kind === "help") {
      yield* Console.log(HELP);
      return 0;
    }
    const findings = yield* validate(command.source, command.installed);
    yield* Console.log(
      command.json ? renderJson(findings) : renderText(findings),
    );
    return findings.length === 0 ? 0 : 1;
  },
  Effect.catchTag("UsageError", (error) =>
    Console.error(`${USAGE}\n${PROGRAM}: error: ${error.message}`).pipe(
      Effect.as(2),
    ),
  ),
);

if (import.meta.main) {
  process.exitCode = await Effect.runPromise(main(process.argv.slice(2)));
}
