// TOML files a sync edits in place, such as ~/.codex/config.toml, kept byte for byte except where an edit
// lands. The Python engine edits them with tomlkit, so each edit here places and spaces what it adds as
// tomlkit does: a new key goes after the last key or comment of its table, a new table after the first
// run of tables under its parent, with a blank line before it only when the text before it ends
// without one, and a rewritten array of tables gets one blank line between its rows. Every edit also
// updates a parsed copy of the document, and render() refuses to give text that does not parse back to
// that copy, so a layout this module misreads stops the write instead of changing other settings.
import { Schema } from "effect";
import { floatRepr } from "./py-json.ts";

export class TomlEditError extends Schema.TaggedError<
  TomlEditError,
  { readonly brand: unique symbol }
>()("TomlEditError", { message: Schema.String }) {}

// A float to write, which a JavaScript number cannot tell apart from an integer.
export class TomlFloat {
  readonly value: number;
  constructor(value: number) {
    this.value = value;
  }
}

export type TomlValue =
  string | number | boolean | TomlFloat | ReadonlyArray<TomlValue>;

export type TomlFields = ReadonlyArray<readonly [string, TomlValue]>;

interface Pair {
  readonly kind: "pair";
  readonly indent: string;
  readonly keyRaw: string;
  readonly key: ReadonlyArray<string>;
  readonly sep: string;
  valueRaw: string;
  // The comment after the value, and the line end.
  rest: string;
}

interface Other {
  readonly kind: "other";
  text: string;
  readonly blank: boolean;
}

type Entry = Pair | Other;

interface Section {
  readonly aot: boolean;
  indent: string;
  readonly headerRaw: string;
  rest: string;
  readonly path: ReadonlyArray<string>;
  body: Array<Entry>;
}

type Plain = Record<string, unknown>;

function refuse(message: string): never {
  throw new TomlEditError({ message });
}

function must<T>(value: T | undefined, what: string): T {
  return value === undefined ? refuse(what) : value;
}

function isBlank(entry: Entry | undefined): boolean {
  return entry?.kind === "other" && entry.blank;
}

const BARE = /^[A-Za-z0-9_-]+$/u;

// A key as tomlkit writes a new one: bare when it can be, else a basic string.
export function renderKey(key: string): string {
  return BARE.test(key) ? key : basicString(key);
}

const ESCAPES: Readonly<Record<string, string>> = {
  '"': '\\"',
  "\\": "\\\\",
  "\b": "\\b",
  "\t": "\\t",
  "\n": "\\n",
  "\f": "\\f",
  "\r": "\\r",
};

function basicString(text: string): string {
  let out = '"';
  for (const ch of text) {
    const code = ch.codePointAt(0) ?? 0;
    const escape = ESCAPES[ch];
    if (escape !== undefined) {
      out += escape;
    } else if (code < 0x20 || code === 0x7f) {
      out += `\\u${code.toString(16).padStart(4, "0")}`;
    } else {
      out += ch;
    }
  }
  return `${out}"`;
}

const SPECIAL_FLOATS: Readonly<Record<string, string>> = {
  Infinity: "inf",
  "-Infinity": "-inf",
  NaN: "nan",
};

// A value as tomlkit's item() writes a new one.
export function renderValue(value: TomlValue): string {
  if (typeof value === "string") {
    return basicString(value);
  }
  if (typeof value === "boolean") {
    return value ? "true" : "false";
  }
  if (typeof value === "number") {
    return Number.isInteger(value)
      ? String(value)
      : refuse(`a whole number was expected, not ${String(value)}`);
  }
  if (value instanceof TomlFloat) {
    const repr = floatRepr(value.value);
    return SPECIAL_FLOATS[repr] ?? repr;
  }
  return `[${value.map(renderValue).join(", ")}]`;
}

function plainValue(value: TomlValue): unknown {
  if (value instanceof TomlFloat) {
    return value.value;
  }
  if (typeof value === "object") {
    return value.map(plainValue);
  }
  return value;
}

function plainRow(fields: TomlFields): Plain {
  return Object.fromEntries(fields.map(([k, v]) => [k, plainValue(v)]));
}

function literalSafe(text: string): boolean {
  for (const ch of text) {
    const code = ch.codePointAt(0) ?? 0;
    if (ch === "'" || (code < 0x20 && ch !== "\t") || code === 0x7f) {
      return false;
    }
  }
  return true;
}

// tomlkit keeps a literal string literal when the new value can be written as one.
function replacementRaw(previousRaw: string, value: TomlValue): string {
  if (
    typeof value === "string" &&
    previousRaw.startsWith("'") &&
    !previousRaw.startsWith("'''") &&
    literalSafe(value)
  ) {
    return `'${value}'`;
  }
  return renderValue(value);
}

function samePath(a: ReadonlyArray<string>, b: ReadonlyArray<string>): boolean {
  return a.length === b.length && a.every((part, i) => part === b[i]);
}

function startsWith(
  path: ReadonlyArray<string>,
  prefix: ReadonlyArray<string>,
): boolean {
  return (
    path.length >= prefix.length && prefix.every((part, i) => part === path[i])
  );
}

function isTable(value: unknown): value is Plain {
  return (
    typeof value === "object" &&
    value !== null &&
    !Array.isArray(value) &&
    !(value instanceof Date)
  );
}

function deepEqual(a: unknown, b: unknown): boolean {
  if (a === b || (Number.isNaN(a) && Number.isNaN(b))) {
    return true;
  }
  if (a instanceof Date || b instanceof Date) {
    return (
      a instanceof Date && b instanceof Date && a.getTime() === b.getTime()
    );
  }
  if (Array.isArray(a) || Array.isArray(b)) {
    return (
      Array.isArray(a) &&
      Array.isArray(b) &&
      a.length === b.length &&
      a.every((item, i) => deepEqual(item, b[i]))
    );
  }
  if (!isTable(a) || !isTable(b)) {
    return false;
  }
  const keys = Object.keys(a);
  return (
    keys.length === Object.keys(b).length &&
    keys.every((key) => Object.hasOwn(b, key) && deepEqual(a[key], b[key]))
  );
}

function parseToml(text: string, what: string): Plain {
  let parsed: unknown;
  try {
    parsed = Bun.TOML.parse(text);
  } catch (error) {
    return refuse(
      `${what} does not parse as TOML: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  return isTable(parsed) ? parsed : refuse(`${what} is not a TOML table`);
}

const LINE_END = /^(?:\r\n|\n)/u;

// The line-level scanner. A value is kept as raw text: only its extent matters here, and the parsed
// copy comes from Bun's own TOML parser.
class Scanner {
  readonly text: string;
  at = 0;
  constructor(text: string) {
    this.text = text;
  }
  get done(): boolean {
    return this.at >= this.text.length;
  }
  peek(offset = 0): string {
    return this.text.charAt(this.at + offset);
  }
  atLineEnd(): boolean {
    return this.done || LINE_END.test(this.text.slice(this.at, this.at + 2));
  }
  fail(what: string): never {
    const line = this.text.slice(0, this.at).split("\n").length;
    return refuse(`line ${String(line)}: ${what}`);
  }
  spaces(): string {
    const start = this.at;
    while (this.peek() === " " || this.peek() === "\t") {
      this.at += 1;
    }
    return this.text.slice(start, this.at);
  }
  lineEnd(): void {
    const end = LINE_END.exec(this.text.slice(this.at, this.at + 2));
    if (end !== null) {
      this.at += end[0].length;
    } else if (!this.done) {
      this.fail("expected the end of the line");
    }
  }
  // Spaces, an optional comment and the line end.
  rest(): string {
    const start = this.at;
    this.spaces();
    if (this.peek() === "#") {
      while (!this.atLineEnd()) {
        this.at += 1;
      }
    }
    this.lineEnd();
    return this.text.slice(start, this.at);
  }
  keyParts(): Array<string> {
    const parts: Array<string> = [];
    for (;;) {
      this.spaces();
      parts.push(this.keyPart());
      this.spaces();
      if (this.peek() !== ".") {
        return parts;
      }
      this.at += 1;
    }
  }
  keyPart(): string {
    const start = this.at;
    if (this.peek() === '"') {
      this.basic();
      return decodeBasic(this.text.slice(start + 1, this.at - 1));
    }
    if (this.peek() === "'") {
      this.literal();
      return this.text.slice(start + 1, this.at - 1);
    }
    while (/[A-Za-z0-9_-]/u.test(this.peek())) {
      this.at += 1;
    }
    return start === this.at
      ? this.fail("expected a key")
      : this.text.slice(start, this.at);
  }
  basic(): void {
    this.at += 1;
    while (this.peek() !== '"') {
      if (this.atLineEnd()) {
        this.fail("unterminated string");
      }
      this.at += this.peek() === "\\" ? 2 : 1;
    }
    this.at += 1;
  }
  literal(): void {
    this.at += 1;
    while (this.peek() !== "'") {
      if (this.atLineEnd()) {
        this.fail("unterminated string");
      }
      this.at += 1;
    }
    this.at += 1;
  }
  multiline(quote: string): void {
    const fence = quote.repeat(3);
    this.at += 3;
    for (;;) {
      if (this.done) {
        this.fail("unterminated multi-line string");
      }
      if (quote === '"' && this.peek() === "\\") {
        this.at += 2;
      } else if (this.text.startsWith(fence, this.at)) {
        this.at += 3;
        for (let extra = 0; extra < 2 && this.peek() === quote; extra += 1) {
          this.at += 1;
        }
        return;
      } else {
        this.at += 1;
      }
    }
  }
  string(): boolean {
    if (this.text.startsWith('"""', this.at)) {
      this.multiline('"');
    } else if (this.text.startsWith("'''", this.at)) {
      this.multiline("'");
    } else if (this.peek() === '"') {
      this.basic();
    } else if (this.peek() === "'") {
      this.literal();
    } else {
      return false;
    }
    return true;
  }
  // A value's raw text: a string, a bracketed array or inline table, or a scalar up to a comment or the
  // line end.
  value(): string {
    const start = this.at;
    if (this.string()) {
      return this.text.slice(start, this.at);
    }
    if (this.peek() === "[" || this.peek() === "{") {
      let depth = 0;
      while (!this.done) {
        if (this.string()) {
          continue;
        }
        const c = this.peek();
        if (c === "#") {
          while (!this.atLineEnd()) {
            this.at += 1;
          }
          continue;
        }
        this.at += 1;
        if (c === "[" || c === "{") {
          depth += 1;
        } else if ((c === "]" || c === "}") && --depth === 0) {
          return this.text.slice(start, this.at);
        }
      }
      return this.fail("unterminated array or inline table");
    }
    while (!this.atLineEnd() && this.peek() !== "#") {
      this.at += 1;
    }
    const raw = this.text.slice(start, this.at).replace(/[ \t]+$/u, "");
    this.at = start + raw.length;
    return raw === "" ? this.fail("expected a value") : raw;
  }
}

const KEY_ESCAPES: Readonly<Record<string, string>> = {
  b: "\b",
  t: "\t",
  n: "\n",
  f: "\f",
  r: "\r",
  e: "\u001b",
  '"': '"',
  "\\": "\\",
};

function decodeBasic(body: string): string {
  return body.replace(
    /\\(u[0-9A-Fa-f]{4}|U[0-9A-Fa-f]{8}|x[0-9A-Fa-f]{2}|.)/gu,
    (_, escape: string) =>
      /^[uUx]/u.test(escape)
        ? String.fromCodePoint(Number.parseInt(escape.slice(1), 16))
        : (KEY_ESCAPES[escape] ?? refuse(`unknown escape \\${escape}`)),
  );
}

function renderEntries(body: ReadonlyArray<Entry>): string {
  return body
    .map((entry) =>
      entry.kind === "pair"
        ? `${entry.indent}${entry.keyRaw}${entry.sep}${entry.valueRaw}${entry.rest}`
        : entry.text,
    )
    .join("");
}

function newPair(key: string, valueRaw: string): Pair {
  return {
    kind: "pair",
    indent: "",
    keyRaw: renderKey(key),
    key: [key],
    sep: " = ",
    valueRaw,
    rest: "\n",
  };
}

const BLANK: () => Other = () => ({ kind: "other", text: "\n", blank: true });

export class TomlDocument {
  private readonly root: Array<Entry>;
  private readonly sections: Array<Section>;
  // What the document holds once every edit so far has landed.
  private readonly expected: Plain;

  private constructor(
    root: Array<Entry>,
    sections: Array<Section>,
    expected: Plain,
  ) {
    this.root = root;
    this.sections = sections;
    this.expected = expected;
  }

  static parse(text: string, what = "the TOML file"): TomlDocument {
    const expected = parseToml(text, what);
    const scanner = new Scanner(text);
    const root: Array<Entry> = [];
    const sections: Array<Section> = [];
    let body = root;
    while (!scanner.done) {
      const start = scanner.at;
      const indent = scanner.spaces();
      if (scanner.atLineEnd()) {
        scanner.lineEnd();
        body.push({
          kind: "other",
          text: text.slice(start, scanner.at),
          blank: true,
        });
      } else if (scanner.peek() === "#") {
        scanner.rest();
        body.push({
          kind: "other",
          text: text.slice(start, scanner.at),
          blank: false,
        });
      } else if (scanner.peek() === "[") {
        const headerStart = scanner.at;
        const aot = scanner.peek(1) === "[";
        scanner.at += aot ? 2 : 1;
        const path = scanner.keyParts();
        const close = aot ? "]]" : "]";
        if (!text.startsWith(close, scanner.at)) {
          scanner.fail("expected the end of a table header");
        }
        scanner.at += close.length;
        const headerRaw = text.slice(headerStart, scanner.at);
        const section: Section = {
          aot,
          indent,
          headerRaw,
          rest: scanner.rest(),
          path,
          body: [],
        };
        sections.push(section);
        body = section.body;
      } else {
        const keyStart = scanner.at;
        const key = scanner.keyParts();
        const keyText = text.slice(keyStart, scanner.at);
        const keyRaw = keyText.replace(/[ \t]+$/u, "");
        if (scanner.peek() !== "=") {
          scanner.fail("expected '='");
        }
        scanner.at += 1;
        scanner.spaces();
        const sep =
          keyText.slice(keyRaw.length) +
          text.slice(keyStart + keyText.length, scanner.at);
        const valueRaw = scanner.value();
        body.push({
          kind: "pair",
          indent,
          keyRaw,
          key,
          sep,
          valueRaw,
          rest: scanner.rest(),
        });
      }
    }
    const document = new TomlDocument(root, sections, expected);
    if (document.text() !== text) {
      refuse(`${what} has a layout this engine does not read back unchanged`);
    }
    return document;
  }

  private text(sectionCount = this.sections.length): string {
    return (
      renderEntries(this.root) +
      this.sections
        .slice(0, sectionCount)
        .map(
          (s) => `${s.indent}${s.headerRaw}${s.rest}${renderEntries(s.body)}`,
        )
        .join("")
    );
  }

  // The text, once it parses back to the document every edit meant to leave.
  render(what = "the TOML file"): string {
    const text = this.text();
    if (!deepEqual(parseToml(text, what), this.expected)) {
      refuse(
        `the edit of ${what} would not leave the settings it means to; it was not written`,
      );
    }
    return text;
  }

  // The parsed value at a path, after the edits so far.
  get(path: ReadonlyArray<string>): unknown {
    let value: unknown = this.expected;
    for (const key of path) {
      if (!isTable(value) || !Object.hasOwn(value, key)) {
        return undefined;
      }
      value = value[key];
    }
    return value;
  }

  private tableAt(path: ReadonlyArray<string>): Plain {
    const table = this.get(path);
    return isTable(table) ? table : refuse(`${path.join(".")} is not a table`);
  }

  private tableSection(path: ReadonlyArray<string>): Section | undefined {
    return this.sections.find((s) => !s.aot && samePath(s.path, path));
  }

  // The entries of the table at path: the root's, or those under its own header.
  private bodyOf(path: ReadonlyArray<string>): Array<Entry> | undefined {
    return path.length === 0 ? this.root : this.tableSection(path)?.body;
  }

  // Where tomlkit puts a new table that belongs to the table at parent: after the first run of headers
  // under that parent, or at the end of the document.
  private insertionIndex(parent: ReadonlyArray<string>): number {
    if (parent.length === 0) {
      return this.sections.length;
    }
    const first = this.sections.findIndex((s) => startsWith(s.path, parent));
    if (first < 0) {
      return this.insertionIndex(parent.slice(0, -1));
    }
    let end = first;
    while (
      startsWith(this.sections[end]?.path ?? [], parent) &&
      end < this.sections.length
    ) {
      end += 1;
    }
    return end;
  }

  // The last line before sectionIndex gets a line end, where the file ended without one.
  private endLine(sectionIndex: number): void {
    const previous = this.sections[sectionIndex - 1];
    const last = (previous === undefined ? this.root : previous.body).at(-1);
    if (last === undefined && previous !== undefined) {
      previous.rest += "\n";
    } else if (last?.kind === "pair") {
      last.rest += "\n";
    } else if (last !== undefined) {
      last.text += "\n";
    }
  }

  // The indent of new text at sectionIndex: a blank line when the text before ends with a line that is
  // not blank. Text that ends without a line end gets only the line end, as tomlkit's rendering adds.
  private leadingBlank(sectionIndex: number): string {
    const text = this.text(sectionIndex);
    if (text !== "" && !text.endsWith("\n")) {
      this.endLine(sectionIndex);
      return "";
    }
    return text === "" || /(?:^|\n)[ \t]*\r?\n$/u.test(text) ? "" : "\n";
  }

  private newSection(
    path: ReadonlyArray<string>,
    aot: boolean,
    indent: string,
  ): Section {
    const name = path.map(renderKey).join(".");
    return {
      aot,
      indent,
      headerRaw: aot ? `[[${name}]]` : `[${name}]`,
      rest: "\n",
      path,
      body: [],
    };
  }

  private rowSection(path: ReadonlyArray<string>, fields: TomlFields): Section {
    const section = this.newSection(path, true, "");
    section.body.push(
      ...fields.map(([key, value]) => newPair(key, renderValue(value))),
    );
    return section;
  }

  // The tables on the way to path in the parsed copy, created where missing, as setdefault(key, table()).
  private ensurePlain(path: ReadonlyArray<string>): Plain {
    let table = this.expected;
    for (const [i, key] of path.entries()) {
      const next = table[key];
      if (next === undefined) {
        const created: Plain = {};
        table[key] = created;
        table = created;
      } else if (
        isTable(next) &&
        this.sections.some((s) => startsWith(s.path, path.slice(0, i + 1)))
      ) {
        table = next;
      } else {
        return refuse(
          `${path.slice(0, i + 1).join(".")} is written in a TOML layout this engine does not edit, such as an inline table or dotted keys`,
        );
      }
    }
    return table;
  }

  // The header of the table at path, created where tomlkit's setdefault(key, table()) puts it.
  private ensureSection(path: ReadonlyArray<string>): Section {
    const existing = this.tableSection(path);
    if (existing !== undefined) {
      return existing;
    }
    this.ensurePlain(path);
    const index = this.insertionIndex(path.slice(0, -1));
    const section = this.newSection(path, false, this.leadingBlank(index));
    this.sections.splice(index, 0, section);
    return section;
  }

  // A new pair after the last key or comment of the table, as tomlkit's _get_last_index_before_table, with
  // a blank line before a header of the same scope that would follow it directly.
  private insertPair(owner: Section | null, pair: Pair): void {
    const body = owner === null ? this.root : owner.body;
    let at = body.length;
    while (isBlank(body[at - 1])) {
      at -= 1;
    }
    const previous = body[at - 1];
    if (previous?.kind === "pair" && !previous.rest.endsWith("\n")) {
      previous.rest += "\n";
    } else if (previous?.kind === "other" && !previous.text.endsWith("\n")) {
      previous.text += "\n";
    } else if (
      previous === undefined &&
      owner !== null &&
      !owner.rest.endsWith("\n")
    ) {
      owner.rest += "\n";
    }
    body.splice(at, 0, pair);
    if (at === body.length - 1) {
      const next =
        this.sections[owner === null ? 0 : this.sections.indexOf(owner) + 1];
      if (
        next !== undefined &&
        (owner === null || startsWith(next.path, owner.path)) &&
        !next.indent.includes("\n")
      ) {
        next.indent = `\n${next.indent}`;
      }
    }
  }

  // A pair whose dotted key, under a header or at the root, spells the whole path.
  private dottedPair(path: ReadonlyArray<string>): Pair | undefined {
    const scopes: Array<
      readonly [ReadonlyArray<string>, ReadonlyArray<Entry>]
    > = [
      [[], this.root],
      ...this.sections
        .filter((s) => !s.aot)
        .map((s) => [s.path, s.body] as const),
    ];
    for (const [scope, body] of scopes) {
      for (const entry of body) {
        if (
          entry.kind === "pair" &&
          entry.key.length > 1 &&
          samePath([...scope, ...entry.key], path)
        ) {
          return entry;
        }
      }
    }
    return undefined;
  }

  // table[key] = value: an existing value is replaced where it is, with its comment, and a new one goes
  // into its table, which is created when missing.
  set(path: ReadonlyArray<string>, value: TomlValue): void {
    const tablePath = path.slice(0, -1);
    const leaf = must(path.at(-1), "an empty key path");
    const pair =
      this.bodyOf(tablePath)?.find(
        (e): e is Pair => e.kind === "pair" && samePath(e.key, [leaf]),
      ) ?? this.dottedPair(path);
    if (pair !== undefined) {
      pair.valueRaw = replacementRaw(pair.valueRaw, value);
      this.tableAt(tablePath)[leaf] = plainValue(value);
      return;
    }
    const owner = tablePath.length === 0 ? null : this.ensureSection(tablePath);
    this.insertPair(owner, newPair(leaf, renderValue(value)));
    this.tableAt(tablePath)[leaf] = plainValue(value);
  }

  // del table[key] for a plain value.
  delete(path: ReadonlyArray<string>): void {
    const tablePath = path.slice(0, -1);
    const leaf = must(path.at(-1), "an empty key path");
    const body = must(
      this.bodyOf(tablePath),
      `${tablePath.join(".")} has no table of its own`,
    );
    const at = body.findIndex(
      (e) => e.kind === "pair" && samePath(e.key, [leaf]),
    );
    if (at < 0) {
      refuse(`${path.join(".")} is not a key of its own table`);
    }
    body.splice(at, 1);
    Reflect.deleteProperty(this.tableAt(tablePath), leaf);
  }

  // del parent[key] for a table that has a header of its own and no tables under it.
  deleteTable(path: ReadonlyArray<string>): void {
    const at = this.sections.findIndex((s) => !s.aot && samePath(s.path, path));
    if (
      at < 0 ||
      this.sections.some(
        (s) => s.path.length > path.length && startsWith(s.path, path),
      )
    ) {
      refuse(`${path.join(".")} is not a table this engine removes`);
    }
    this.sections.splice(at, 1);
    Reflect.deleteProperty(
      this.tableAt(path.slice(0, -1)),
      must(path.at(-1), "an empty key path"),
    );
  }

  // The rows of the array of tables at path, which must sit together.
  rows(path: ReadonlyArray<string>): Array<TomlRow> {
    const indexes = this.sections.flatMap((s, i) =>
      s.aot && samePath(s.path, path) ? [i] : [],
    );
    const first = indexes[0];
    const last = indexes.at(-1);
    if (first !== undefined && last !== undefined) {
      for (const section of this.sections.slice(first, last + 1)) {
        if (!section.aot || !samePath(section.path, path)) {
          refuse(
            `the [[${path.join(".")}]] tables are split by another table; put them together`,
          );
        }
      }
    }
    const values = this.get(path);
    return indexes.map((index, i) => {
      const row: unknown = Array.isArray(values) ? values[i] : undefined;
      return new TomlRow(
        this,
        must(this.sections[index], "a row"),
        isTable(row)
          ? row
          : refuse(`[[${path.join(".")}]] row ${String(i)} is not a table`),
      );
    });
  }

  // parent[key] = [kept rows..., new rows...], as _skills assigns skills.config: tomlkit writes the array
  // again with one blank line between its rows and none after the last.
  assignRows(
    path: ReadonlyArray<string>,
    kept: ReadonlyArray<TomlRow>,
    added: ReadonlyArray<TomlFields>,
  ): void {
    const parentPath = path.slice(0, -1);
    const leaf = must(path.at(-1), "an empty key path");
    const current = this.rows(path);
    const values = [...kept.map((row) => row.values), ...added.map(plainRow)];
    const built: Array<Section> = [
      ...kept.map((row) => {
        const body = [...row.section.body];
        while (isBlank(body.at(-1))) {
          body.pop();
        }
        return { ...row.section, body };
      }),
      ...added.map((fields) => this.rowSection(path, fields)),
    ];
    for (const section of built.slice(1)) {
      if (!section.indent.includes("\n")) {
        section.indent = `\n${section.indent}`;
      }
    }
    const firstRow = current[0];
    const lastRow = current.at(-1);
    if (firstRow !== undefined && lastRow !== undefined) {
      const start = this.sections.indexOf(firstRow.section);
      const end = this.sections.indexOf(lastRow.section) + 1;
      if (built.length > 0) {
        this.sections.splice(start, end - start, ...built);
      } else {
        // The emptied array becomes `config = []` in its table, whose header appears if it had none.
        this.sections.splice(start, end - start);
        const table = this.tableSection(parentPath);
        if (table === undefined) {
          const section = this.newSection(parentPath, false, "");
          section.body.push(newPair(leaf, "[]"));
          this.sections.splice(start, 0, section);
        } else {
          this.insertPair(table, newPair(leaf, "[]"));
        }
      }
      this.tableAt(parentPath)[leaf] = values;
      return;
    }
    const existing = this.get(path);
    if (existing !== undefined) {
      if (!Array.isArray(existing) || existing.length > 0) {
        refuse(
          `${path.join(".")} is written in a TOML layout this engine does not edit`,
        );
      }
      this.delete(path);
    }
    if (built.length === 0) {
      this.set(path, []);
      return;
    }
    this.ensurePlain(parentPath);
    const index = this.insertionIndex(parentPath);
    const head = must(built[0], "a row");
    head.indent = this.leadingBlank(index) + head.indent;
    this.sections.splice(index, 0, ...built);
    this.tableAt(parentPath)[leaf] = values;
  }

  // rows.append(table) for each new row, each ending with a blank line, as _every_skill_off appends.
  appendRows(
    path: ReadonlyArray<string>,
    added: ReadonlyArray<TomlFields>,
  ): void {
    const current = this.rows(path);
    const lastRow = current.at(-1);
    if (lastRow === undefined) {
      this.assignRows(path, [], added);
      for (const row of this.rows(path).slice(-added.length)) {
        row.section.body.push(BLANK());
      }
      return;
    }
    const index = this.sections.indexOf(lastRow.section) + 1;
    if (!this.text(index).endsWith("\n")) {
      this.endLine(index);
    }
    this.sections.splice(
      index,
      0,
      ...added.map((fields) => {
        const section = this.rowSection(path, fields);
        section.body.push(BLANK());
        return section;
      }),
    );
    const rows = this.get(path);
    if (!Array.isArray(rows)) {
      refuse(`${path.join(".")} is not an array of tables`);
    }
    rows.push(...added.map(plainRow));
  }

  // Set a key in one row of an array of tables.
  setInRow(row: TomlRow, key: string, value: TomlValue): void {
    const pair = row.section.body.find(
      (e): e is Pair => e.kind === "pair" && samePath(e.key, [key]),
    );
    if (pair === undefined) {
      this.insertPair(row.section, newPair(key, renderValue(value)));
    } else {
      pair.valueRaw = replacementRaw(pair.valueRaw, value);
    }
    row.values[key] = plainValue(value);
  }
}

// One [[...]] table of an array of tables, with what it holds.
export class TomlRow {
  readonly document: TomlDocument;
  readonly section: Section;
  readonly values: Plain;
  constructor(document: TomlDocument, section: Section, values: Plain) {
    this.document = document;
    this.section = section;
    this.values = values;
  }
  get(key: string): unknown {
    return this.values[key];
  }
  set(key: string, value: TomlValue): void {
    this.document.setInRow(this, key, value);
  }
}

// tomlkit.dumps(tomlkit.parse(text)) after change, for a change made with the edits above.
export function editToml(
  text: string,
  change: (document: TomlDocument) => void,
  what?: string,
): string {
  const document = TomlDocument.parse(text, what);
  change(document);
  return document.render(what);
}
