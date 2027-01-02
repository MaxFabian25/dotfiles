#!/usr/bin/env node
// Find prose patterns worth a second look in HTML, Markdown, or plain text.
//
// Usage:
//   scan_prose.mjs FILE [FILE ...]
//   scan_prose.mjs - < draft.txt
// Options:
//   --only house    only house choices (English by default, or Danish with --lang da)
//   --only unslop   only filler, cliché, and AI-style punctuation checks
//   --lang {en,da}  prose language (default: en, overriding .prose.toml)
//   --us-english    skip British-only spelling and day-month-year date checks
//   --british-english
//                   enforce British spelling and date checks, overriding .prose.toml
//   --passive       also flag passive verbs with no "by" actor (noisy, English only)
//   --serial-comma  force the serial-comma check on, overriding .prose.toml
//   --no-serial-comma
//                   skip the serial-comma check, for text whose style omits it
//   --json          print one JSON object per finding
//
// Optional `.prose.toml` config (discovered by walking up from each file or cwd
// for `-`, stopping at the repository root containing `.git`):
//   serial_comma = false   skip the serial-comma check unless --serial-comma is set
//   us_english = true      skip British-only spelling and date checks unless --british-english is set
//   lang = "da"            use Danish checks unless --lang is set
//
// HTML is read block by block (paragraphs, list items, table cells, headings,
// captions), so table cells are never joined into one sentence, and code, pre,
// script, and style are skipped. In Markdown, fenced and inline code are skipped
// and each table cell is its own block.
//
// Every finding is a lead, not a verdict: read the sentence and decide. The
// serial-comma check in particular is a heuristic.
//
// Exit status:
//   0  no findings
//   1  at least one finding, and every file was read
//   2  a usage error, a deleted current folder, or an input file that is
//      unreadable, not valid UTF-8, or under an invalid `.prose.toml`; the other
//      files are still checked, and the last line names each file not read
//
// Runs on Node.js 22 or later and on Bun, with no dependencies.

import { readFileSync, readSync, realpathSync, statSync } from "node:fs";
import { basename, dirname, isAbsolute, join } from "node:path";
import { fileURLToPath } from "node:url";
import HTML5_ENTITIES from "./html_entities.mjs";

const PROG = "scan_prose.mjs";
const USAGE =
  `usage: ${PROG} [-h] [--only {house,unslop}] [--lang {da,en}] [--passive]\n` +
  `${" ".repeat(PROG.length + 8)}[--us-english | --british-english]\n` +
  `${" ".repeat(PROG.length + 8)}[--serial-comma | --no-serial-comma] [--json]\n` +
  `${" ".repeat(PROG.length + 8)}files [files ...]`;

const CONFIG_NAME = ".prose.toml";
const CONFIG_KEYS = new Set(["serial_comma", "us_english", "lang"]);
const VALID_LANGS = ["da", "en"];

// ---------------------------------------------------------------------------
// Python string and regex semantics.
//
// The checks below keep the text of the patterns written for Python's `re`, and
// PyRe translates them: `\w`, `\b`, `\d` and `\s` are Unicode-aware there but
// ASCII in JavaScript, `.` excludes only `\n`, `$` also matches before a final
// `\n`, and IGNORECASE lets `i` match the Turkish `ı` and `İ` but keeps U+0345
// out of `\w`. Python indexes strings by code point, so snippets count code
// points rather than UTF-16 units.

const r = String.raw;
const SPACE = r`\t-\r\x1c-\x20\x85\xa0\u{1680}\u{2000}-\u{200a}\u{2028}\u{2029}\u{202f}\u{205f}\u{3000}`;
const IS_SPACE = new RegExp(`^[${SPACE}]$`, "u");
const LEADING_SPACE = new RegExp(`^[${SPACE}]+`, "u");
const TRAILING_SPACE = new RegExp(`[${SPACE}]+$`, "u");
const SPACE_RUN = new RegExp(`[${SPACE}]+`, "u");
const SPACE_RUNS = new RegExp(`[${SPACE}]+`, "gu");

const strip = (s) => s.replace(LEADING_SPACE, "").replace(TRAILING_SPACE, "");
const rstrip = (s) => s.replace(TRAILING_SPACE, "");
const lstrip = (s) => s.replace(LEADING_SPACE, "");
const split = (s) => strip(s).split(SPACE_RUN).filter(Boolean);
const isSpace = (s) => s.length > 0 && [...s].every((ch) => IS_SPACE.test(ch));
const lstripChars = (s, chars) => {
  let i = 0;
  while (i < s.length && chars.includes(s[i])) i += 1;
  return s.slice(i);
};
const cpLength = (s) => {
  let n = 0;
  for (const _ of s) n += 1;
  return n;
};
const cpIndex = (s, utf16Index) => cpLength(s.slice(0, utf16Index));

// str.isupper(): no lowercase or titlecase letter, and at least one uppercase.
const isUpper = (s) => {
  let cased = false;
  for (const ch of s) {
    if (/\p{Lowercase}|\p{Lt}/u.test(ch)) return false;
    if (/\p{Uppercase}/u.test(ch)) cased = true;
  }
  return cased;
};

// str.splitlines() line boundaries.
const splitlines = (s) => {
  // oxlint-disable-next-line no-control-regex -- Python's splitlines breaks at these control characters
  const lines = s.split(/\r\n|[\n\r\v\f\x1c-\x1e\x85\u{2028}\u{2029}]/u);
  if (lines.at(-1) === "") lines.pop();
  return lines;
};

const translate = (pattern, ignore) => {
  const word = ignore ? r`(?:(?!\u{345})[\p{L}\p{N}_])` : r`[\p{L}\p{N}_]`;
  const boundary = `(?:(?<=${word})(?!${word})|(?<!${word})(?=${word}))`;
  const caseless = (ch) =>
    ignore && (ch === "i" || ch === "I") ? `${ch}\u{131}\u{130}` : ch;
  const escape = (i, inClass) => {
    const ch = pattern[i + 1];
    const hex = (n) => `\\u{${pattern.slice(i + 2, i + 2 + n)}}`;
    if (ch === "U") return [hex(8), 10];
    if (ch === "u" && pattern[i + 2] !== "{") return [hex(4), 6];
    if (ch === '"' || ch === "'") return [ch, 2];
    if (ch === "d") return [r`\p{Nd}`, 2];
    if (inClass) {
      if (ch === "w") return [r`\p{L}\p{N}_`, 2];
      if (ch === "s") return [SPACE, 2];
      if ("WSDbB".includes(ch))
        throw new Error(`unsupported \\${ch} in a class: ${pattern}`);
    } else {
      if (ch === "w") return [word, 2];
      if (ch === "s") return [`[${SPACE}]`, 2];
      if (ch === "S") return [`[^${SPACE}]`, 2];
      if (ch === "b") return [boundary, 2];
      if ("WDB".includes(ch))
        throw new Error(`unsupported \\${ch}: ${pattern}`);
    }
    return [`\\${ch}`, 2];
  };
  let out = "";
  let i = 0;
  while (i < pattern.length) {
    const ch = pattern[i];
    if (ch === "\\") {
      const [text, length] = escape(i, false);
      out += text;
      i += length;
    } else if (ch === "[") {
      let body = "";
      let j = i + 1;
      const negated = pattern[j] === "^";
      if (negated) j += 1;
      let hasWord = false;
      while (pattern[j] !== "]") {
        if (j >= pattern.length) throw new Error(`unclosed class: ${pattern}`);
        if (pattern[j] === "\\") {
          hasWord ||= pattern[j + 1] === "w";
          const [text, length] = escape(j, true);
          body += text;
          j += length;
        } else {
          body += caseless(pattern[j]);
          j += 1;
        }
      }
      if (ignore && hasWord) {
        out += negated
          ? r`(?:\u{345}|[^` + body + "])"
          : r`(?:(?!\u{345})[` + body + "])";
      } else {
        out += `[${negated ? "^" : ""}${body}]`;
      }
      i = j + 1;
    } else {
      if (ch === ".") out += r`[^\n]`;
      else if (ch === "$") out += r`(?=\n?$)`;
      else if (ignore && (ch === "i" || ch === "I")) out += `[${caseless(ch)}]`;
      else out += ch;
      i += 1;
    }
  }
  return out;
};

const IGNORE = "i";

/** A compiled Python `re` pattern with the methods the scanner uses. */
class PyRe {
  constructor(pattern, flags = "") {
    const source = translate(pattern, flags === IGNORE);
    const base = flags === IGNORE ? "ui" : "u";
    this.global = new RegExp(source, `g${base}`);
    this.sticky = new RegExp(source, `y${base}`);
    this.whole = new RegExp(`^(?:${source})$`, base);
  }
  finditer(s) {
    return s.matchAll(this.global);
  }
  match(s, pos = 0) {
    this.sticky.lastIndex = pos;
    return this.sticky.exec(s);
  }
  fullmatch(s) {
    return this.whole.exec(s);
  }
  search(s, pos = 0) {
    this.global.lastIndex = pos;
    return this.global.exec(s);
  }
  sub(s, replacement) {
    return s.replace(
      this.global,
      typeof replacement === "function" ? replacement : () => replacement,
    );
  }
  split(s) {
    return s.split(this.global);
  }
}

const group1 = (_match, first) => first;

// ---------------------------------------------------------------------------
// Checks.

const WORD = r`[\w'’-]+`;
const ITEM = r`${WORD}(?: ${WORD}){0,2}`;
const SERIES = new PyRe(
  r`(?<![\w'’-])(${ITEM}), ((?:${ITEM}, )*)(${ITEM}) (?:and|or|nor) (?=(${WORD}))`,
);
// Words that name a state or version of the noun before them, as in "the data,
// current and target", an appositive pair rather than the end of a series.
const STATES = new Set([
  "current",
  "target",
  "future",
  "past",
  "present",
  "previous",
  "planned",
  "actual",
  "proposed",
  "existing",
  "old",
  "new",
  "original",
  "revised",
  "expected",
  "observed",
]);
// A preposition that ends a longer last item and one after the conjunction form a
// pair that shares its object, as in "a task, written with and without that rule".
const PREPOSITIONS = new Set([
  "about",
  "above",
  "across",
  "after",
  "against",
  "around",
  "at",
  "before",
  "below",
  "between",
  "by",
  "down",
  "during",
  "for",
  "from",
  "in",
  "inside",
  "into",
  "of",
  "off",
  "on",
  "out",
  "outside",
  "over",
  "through",
  "to",
  "under",
  "up",
  "with",
  "within",
  "without",
]);
const CLAUSE_END = r`(?=[,.;:!?)]|$)`;
// The rest of a list whose outer series already has a serial comma, as in
// "SharePoint and OneDrive, and Power BI" or "citations and references,
// tables and figures, or a stated combination": the matched conjunction joins
// a paired item inside the outer list rather than ending a list without a comma.
const LIST_TAIL = new PyRe(
  r`${ITEM}(?:, [^.;:!?]+)*, (?:and|or|nor) (${WORD})`,
);
// Words after ", and" that typically open a new clause rather than the final
// noun-phrase item of an outer list, as in "apples, pears and plums, and then we left".
const CLAUSE_STARTERS = new Set([
  "then",
  "we",
  "they",
  "he",
  "she",
  "it",
  "i",
  "you",
  "there",
  "so",
  "yet",
  "still",
  "also",
  "now",
  "when",
  "if",
  "because",
  "although",
  "though",
  "while",
  "where",
  "unless",
  "until",
  "since",
  "that",
  "which",
  "who",
  "not",
]);
const FUNCTION_WORDS = new Set([
  "who",
  "which",
  "that",
  "where",
  "when",
  "whose",
  "whom",
  "although",
  "but",
  "so",
  "because",
  "while",
  "as",
  "if",
  "then",
  "yet",
  "though",
  "unless",
  "since",
  "and",
  "or",
  "such",
  "including",
  "not",
  "to",
  "first",
  "whether",
  "especially",
  "like",
  "for",
  "from",
  "with",
  "without",
  "in",
  "on",
  "at",
  "by",
  "under",
  "about",
  "after",
  "before",
  "per",
  "than",
  "via",
  "into",
  "of",
  "the",
  "a",
  "an",
  "this",
  "these",
  "those",
  "it",
  "we",
  "they",
  "you",
  "he",
  "she",
  "our",
  "their",
  "its",
  "his",
  "her",
  "each",
  "every",
  "all",
  "both",
  "either",
]);
const OPENERS = [
  "however",
  "then",
  "also",
  "first",
  "second",
  "finally",
  "yes",
  "no",
  "so",
  "today",
  "here",
  "instead",
  "otherwise",
  "still",
  "meanwhile",
  "now",
  "next",
  "again",
  "indeed",
  "thus",
  "if",
  "when",
  "because",
  "although",
  "though",
  "while",
  "after",
  "before",
  "once",
  "since",
  "unless",
  "until",
  "as",
  "whether",
  "where",
  "in",
  "on",
  "at",
  "for",
  "by",
  "with",
  "from",
  "under",
  "over",
  "during",
  "without",
  "to",
  "of",
  "for example",
  "on either",
].map((opener) => new PyRe(r`${opener}\b`));
const BLOCK_TAGS = new Set([
  "p",
  "li",
  "td",
  "th",
  "h1",
  "h2",
  "h3",
  "h4",
  "h5",
  "h6",
  "caption",
  "dt",
  "dd",
  "figcaption",
  "blockquote",
  "summary",
  "title",
  "div",
  "section",
  "article",
  "main",
  "header",
  "footer",
  "aside",
  "nav",
  "ul",
  "ol",
  "dl",
  "table",
  "tr",
  "thead",
  "tbody",
  "figure",
  "details",
  "label",
  "button",
  "option",
]);
const SKIP_TAGS = new Set([
  "script",
  "style",
  "code",
  "pre",
  "svg",
  "template",
  "noscript",
  "kbd",
  "samp",
  "head",
]);
const KIND_OF_TAG = {
  td: "cell",
  th: "cell",
  li: "item",
  dt: "item",
  dd: "item",
  caption: "caption",
  figcaption: "caption",
  summary: "heading",
  h1: "heading",
  h2: "heading",
  h3: "heading",
  h4: "heading",
  h5: "heading",
  h6: "heading",
};

const ALL_KINDS = ["para", "item", "cell", "caption", "heading"];
const check = (group, name, pattern, message, options = {}) => ({
  group,
  name,
  pattern,
  message,
  kinds: new Set(options.kinds ?? ALL_KINDS),
  langs: new Set(options.langs ?? ["en"]),
  skipIfUs: options.skipIfUs ?? false,
});
const DA = { langs: ["da"] };

const words = (...items) => r`\b(?:` + items.join("|") + r`)\b`;

const MONTHS_EN =
  r`(?:January|February|March|April|May|June|July|August|September|October|` +
  r`November|December)`;
const MONTHS_DA_UPPER =
  r`(?:Januar|Februar|Marts|April|Maj|Juni|Juli|August|September|Oktober|` +
  r`November|December)`;
const MONTHS_DA_LOWER =
  r`(?:januar|februar|marts|april|maj|juni|juli|august|september|oktober|` +
  r`november|december)`;
const DAY = r`(?:[1-9]|[12]\d|3[01])`;
const US_SPELLING = new PyRe(
  words(
    r`(?:analyz|optimiz|organiz|prioritiz|summariz|categoriz|standardiz|` +
      r`normaliz|customiz|finaliz|localiz|capitaliz|italiciz|minimiz|maximiz|` +
      r`recogniz|realiz|characteriz|emphasiz|stabiliz|synchroniz|authoriz|` +
      r`visualiz)(?:e|es|ed|ing|er|ers|ation|ations)`,
    r`color(?:s|ed|ing)?`,
    r`behavior(?:s|al)?`,
    r`favor(?:s|ed|ing|able|ite|ites)?`,
    r`honor(?:s|ed|ing|able)?`,
    r`labor(?:s|ed|ing)?`,
    r`neighbor(?:s|ed|ing|hood|hoods)?`,
    r`humor(?:s|ed|ing)?`,
    r`flavor(?:s|ed|ing)?`,
    r`center(?:s|ed|ing)?`,
    r`fibers?`,
    r`liters?`,
    r`theaters?`,
    r`gray`,
    r`defense`,
    r`offense`,
    r`pretense`,
    r`cancel(?:ed|ing)`,
    r`label(?:ed|ing)`,
    r`model(?:ed|ing)`,
    r`travel(?:ed|ing|ers?)`,
    r`fulfill(?:s|ment)?`,
    r`enroll(?:s|ment)?`,
    r`installments?`,
    r`skillful`,
    r`willful`,
    r`artifacts?`,
    r`catalog(?:s|ed|ing)?`,
  ),
  IGNORE,
);
const EMOJI = r`(?:[\U0001f1e6-\U0001f1ff]{2}|[\U0001f300-\U0001faff\u{2600}-\u{266c}\u{2670}-\u{27bf}⭐✅❌])`;
const RANGE_PERCENT =
  r`(?<![\w%.,])\d+(?:[.,]\d+)?\s*` +
  r`(?:[–-]\s*\d+(?:[.,]\d+)?\s*%(?!\d)|` +
  r`%\s*[–-]\s*\d+(?:[.,]\d+)?(?![.,]\d|\s*%|\w))`;

const CHECKS = [
  check(
    "house",
    "ellipsis",
    new PyRe(r`(?<!\.)\.\.\.(?!\.)`),
    "use the ellipsis character (…) for an authored ellipsis",
  ),
  check(
    "house",
    "and-or",
    new PyRe(r`\band/or\b`, IGNORE),
    "write and, or, or 'or both'",
  ),
  check(
    "house",
    "etc",
    new PyRe(r`\betc\b\.?|\band so on\b`, IGNORE),
    "introduce an open list with 'for example' or 'such as' instead",
  ),
  check("house", "amongst", new PyRe(r`\bamongst\b`, IGNORE), "write 'among'"),
  check(
    "house",
    "connective",
    new PyRe(r`(?:^|[.!?] )(?:Moreover|Furthermore|In addition),`),
    "remove the needless connective",
  ),
  check(
    "house",
    "empty-phrase",
    new PyRe(
      r`\bunderscor\w* the (?:significance|importance)\b|\bplays? an? ` +
        r`(?:vital|crucial|key|pivotal|central|important) role\b`,
      IGNORE,
    ),
    "state the supported fact instead",
  ),
  check(
    "house",
    "leverage",
    new PyRe(r`\bleverag(?:e|es|ed|ing)\b`, IGNORE),
    "outside finance, use an exact verb",
  ),
  check(
    "house",
    "impact-verb",
    new PyRe(
      r`\b(?:impacts|impacted|impacting)\b|\b(?:to|will|can|may|could|might|would` +
        r`|does|did|not|that) impact\b`,
      IGNORE,
    ),
    "use impact only as a noun; use affect, change, increase, or reduce",
  ),
  check(
    "house",
    "functionality",
    new PyRe(r`\bfunctionality\b`, IGNORE),
    "name the feature, capability, or operation",
  ),
  check(
    "house",
    "compared-to",
    new PyRe(r`\bcompared to\b|\bin comparison to\b`, IGNORE),
    "use 'compared with' unless this is an analogy",
  ),
  check(
    "house",
    "different-than",
    new PyRe(r`\bdifferent than\b`, IGNORE),
    "prefer 'different from'",
  ),
  check(
    "house",
    "former-latter",
    new PyRe(r`\bthe (?:former|latter)\b`, IGNORE),
    "repeat the noun or use a descriptive label",
  ),
  check(
    "house",
    "comprised-of",
    new PyRe(r`\bcomprised of\b`, IGNORE),
    "state the relation with an exact verb, such as 'consists of'",
  ),
  check(
    "house",
    "us-spelling",
    US_SPELLING,
    "use British spelling in new English prose (or pass --us-english when keeping US English)",
    { skipIfUs: true },
  ),
  check(
    "house",
    "ordinal-date",
    new PyRe(
      r`\b(?:${DAY}(?:st|nd|rd|th)\s+(?:of\s+)?${MONTHS_EN}|` +
        r`${MONTHS_EN}\s+${DAY}(?:st|nd|rd|th))\b`,
    ),
    "write an English date without ordinal endings, such as '13 April 2026'",
  ),
  check(
    "house",
    "us-date",
    new PyRe(r`\b${MONTHS_EN}\s+${DAY},\s+\d{4}\b`),
    "write an English date as '13 April 2026' (or pass --us-english when keeping US English)",
    { skipIfUs: true },
  ),
  check(
    "house",
    "twelve-clock",
    new PyRe(
      r`(?<!:)\b12(?::00\s*(?:[ap]\.?m\.?|[AP]\.?M\.?)|` +
        r`\s*(?:[ap]\.m\.|[AP]\.M\.|[AP]M\b)|(?:[ap]m\b))`,
    ),
    "write 'noon' instead of '12 p.m.', or give an unambiguous date and time instead of '12 a.m.'",
  ),
  check(
    "house",
    "english-percent-space",
    new PyRe(r`(?<!\w)\d+(?:\.\d+)?\s+%(?!\w)`),
    "close '%' up to the numeral in English prose, as in '25%'",
  ),
  check(
    "house",
    "hard-copy",
    new PyRe(r`\bhard[- ]cop(?:y|ies)\b`, IGNORE),
    "name the exact medium, such as 'printed copy', unless preserving a governed term",
  ),
  check(
    "house",
    "action-noun",
    new PyRe(
      r`\b(?:perform(?:s|ed|ing)?\s+(?:a|an)\s+(?:restart|restore|analysis|` +
        r`review|check|audit|backup|update|upgrade|migration|comparison|` +
        r`calculation|evaluation|verification|validation|installation|search|` +
        r`scan|reset|rollback)|` +
        r`conduct(?:s|ed|ing)?\s+(?:a|an)\s+(?:analysis|review|audit|` +
        r`comparison|evaluation|assessment|investigation|inspection|study)|` +
        r`(?:make|makes|made|making)\s+(?:a|an)\s+(?:decision|comparison|` +
        r`recommendation|selection|modification|adjustment|calculation))\b`,
      IGNORE,
    ),
    "prefer the direct verb unless the noun names an established technical concept",
  ),
  check(
    "house",
    "24x7",
    new PyRe(r`\b24x7\b`, IGNORE),
    "write '24/7' or '24 hours a day, 7 days a week' instead of '24x7'",
  ),
  check(
    "house",
    "print-out",
    new PyRe(
      r`(?<!\ba )(?<!\bA )(?<!\bthe )(?<!\bThe )\bprint(?:s|ed|ing)?\s+out\b(?!\s+of\b)`,
      IGNORE,
    ),
    "write 'print' without 'out'",
  ),
  check(
    "house",
    "click-on",
    new PyRe(
      r`(?<!\ba )(?<!\bA )(?<!\bthe )(?<!\bThe )\bclick(?:s|ed|ing)?\s+on\b`,
      IGNORE,
    ),
    "write 'click' directly before its object, without 'on'",
  ),
  check(
    "house",
    "e-mail",
    new PyRe(r`(?<![@\w.-])\be-mail(?:s|ed|ing)?\b(?![\w.+-]*@)`, IGNORE),
    "write 'email' as one word",
  ),
  // Inspects Markdown and plain-text blocks where intra-line spaces survive;
  // HTML block normalisation collapses runs of whitespace.
  check(
    "house",
    "double-space",
    new PyRe(r`[.!?]  +(?=[A-Z“‘\"'(])`),
    "use one space after sentence-ending punctuation",
  ),
  // Checks '°C'/'°F' only; bare '300K' is omitted to avoid colliding with '300K' for thousands.
  check(
    "house",
    "temp-space",
    new PyRe(r`(?<!\w)\d+(?:[.,]\d+)?°[CF](?!\w)`),
    "put a space between a temperature value and '°C' or '°F', as in '50 °C'",
  ),
  check(
    "house",
    "kelvin-degree",
    new PyRe(r`(?<!\w)\d+(?:[.,]\d+)?\s*°K(?!\w)`),
    "omit the degree symbol with kelvin, as in '300 K'",
  ),
  check(
    "house",
    "range-percent",
    new PyRe(RANGE_PERCENT),
    "repeat '%' at both endpoints of a range, as in '25%–30%'",
  ),
  // Checks for a missing space before '%'; HTML block normalisation collapses
  // whitespace and Markdown prose routinely uses an ASCII space.
  check(
    "house",
    "danish-percent-space",
    new PyRe(r`(?<!\w)\d+(?:,\d+)?%(?!\d)`),
    "sæt et fast mellemrum før '%' i dansk prosa, fx '25 %'",
    DA,
  ),
  check(
    "house",
    "danish-clock",
    new PyRe(r`\b(?:kl\.?|klokken)\s*\d{1,2}:\d{2}\b`, IGNORE),
    "brug punktum mellem timer og minutter i danske klokkeslæt, fx 'kl. 16.00'",
    DA,
  ),
  check(
    "house",
    "danish-date-month-case",
    new PyRe(
      r`\b(?:(?:den|d\.)\s+${DAY}\.?\s+${MONTHS_DA_UPPER}\b|` +
        r`${DAY}\.?\s+${MONTHS_DA_UPPER}\s+\d{4}\b)`,
    ),
    "skriv danske månedsnavne med lille begyndelsesbogstav, fx '13. april 2026'",
    DA,
  ),
  check(
    "house",
    "danish-date-dot",
    new PyRe(r`\b${DAY}\s+${MONTHS_DA_LOWER}\b`),
    "sæt punktum efter dagen i danske datoer, fx '13. april 2026'",
    DA,
  ),
  check(
    "house",
    "danish-empty-opener",
    new PyRe(r`\bdet\s+bemærkes,?\s+at\b`, IGNORE),
    "erstat 'det bemærkes, at' med selve påstanden medmindre henvisningen har betydning",
    DA,
  ),
  check(
    "house",
    "danish-24x7",
    new PyRe(r`\b24x7\b`, IGNORE),
    "skriv '24/7' eller 'døgnet rundt' i stedet for '24x7'",
    DA,
  ),
  check(
    "house",
    "danish-temp-space",
    new PyRe(r`(?<!\w)\d+(?:[.,]\d+)?°[CF](?!\w)`),
    "sæt mellemrum mellem tal og '°C' eller '°F', fx '50 °C'",
    DA,
  ),
  check(
    "house",
    "danish-kelvin-degree",
    new PyRe(r`(?<!\w)\d+(?:[.,]\d+)?\s*°K(?!\w)`),
    "udelad gradtegnet ved kelvin, fx '300 K'",
    DA,
  ),
  check(
    "house",
    "danish-range-percent",
    new PyRe(RANGE_PERCENT),
    "gentag '%' ved begge endepunkter i et interval, fx '25 %-30 %'",
    DA,
  ),
  check(
    "unslop",
    "danish-em-dash",
    new PyRe(r`—|\s--\s`),
    "omskriv tankestregen med punktum, komma, parentes eller kolon",
    DA,
  ),
  check(
    "unslop",
    "danish-emoji",
    new PyRe(EMOJI),
    "udtryk tilstanden med ord",
    DA,
  ),
  check(
    "unslop",
    "em-dash",
    new PyRe(r`—|\s–\s|\s--\s`),
    "recast with a full stop, comma pair, parentheses, or colon",
  ),
  check(
    "unslop",
    "vocabulary",
    new PyRe(
      words(
        "delve",
        "delves",
        "delving",
        "crucial",
        "pivotal",
        "utili[sz]e",
        "utili[sz]es",
        "utili[sz]ed",
        "utili[sz]ing",
        "facilitates?",
        "facilitated",
        "foster",
        "fosters",
        "fostering",
        "enhances?",
        "enhanced",
        "showcases?",
        "showcased",
        "showcasing",
        "to underscore",
        "underscores",
        "underscored",
        "underscoring",
        "tapestry",
        "testament",
        "garner",
        "garnered",
        "additionally",
        "numerous",
        "intricate",
        "vibrant",
        "seamless",
        "seamlessly",
        "robust",
        "groundbreaking",
        "nestled",
      ),
      IGNORE,
    ),
    "prefer the plain word, or name the consequence",
  ),
  check(
    "unslop",
    "filler",
    new PyRe(
      r`\bin order to\b|\bdue to the fact that\b|\bin the event that\b|` +
        r`\bit is (?:important|worth) (?:to note|noting) that\b|` +
        r`\bit'?s worth noting\b`,
      IGNORE,
    ),
    "cut the filler",
  ),
  check(
    "unslop",
    "fancy-is",
    new PyRe(
      words("serves as", "serve as", "stands as", "boasts", "acts as a"),
      IGNORE,
    ),
    "say 'is' or 'has'",
  ),
  check(
    "unslop",
    "not-just",
    new PyRe(
      r`\bnot (?:just|only|merely) [^.;]{1,80}?\bbut\b|\bit'?s not [^.;]{1,50}, ` +
        r`it'?s\b`,
      IGNORE,
    ),
    "state the point directly",
  ),
  check(
    "unslop",
    "trailing-ing",
    new PyRe(
      r`, (?:highlighting|ensuring|reflecting|showcasing|fostering|underscoring|` +
        r`emphasi[sz]ing|demonstrating|cementing|solidifying) `,
      IGNORE,
    ),
    "give the conclusion its own sentence with evidence, or cut it",
  ),
  check(
    "unslop",
    "vague-attribution",
    new PyRe(
      r`\b(?:experts|studies|research|industry reports|observers|critics|many ` +
        r`people) (?:believe|suggest|say|show|argue|agree)\b`,
      IGNORE,
    ),
    "name the source or cut the claim",
  ),
  check(
    "unslop",
    "hedge-stack",
    new PyRe(
      r`\b(?:could|might|may|can) (?:potentially|possibly|perhaps|conceivably)\b`,
      IGNORE,
    ),
    "hedge once",
  ),
  check(
    "unslop",
    "chatbot",
    new PyRe(
      r`\bI hope this helps\b|\blet me know if\b|\bgreat question\b|` +
        r`\byou'?re absolutely right\b|^certainly!`,
      IGNORE,
    ),
    "remove the conversational leftover",
  ),
  check(
    "unslop",
    "generic-ending",
    new PyRe(
      r`\bthe future looks bright\b|\bonly time will tell\b|` +
        r`\bexciting times ahead\b`,
      IGNORE,
    ),
    "end on a specific fact or plan",
  ),
  check(
    "unslop",
    "mid-sentence-colon",
    new PyRe(
      r`(?:^|[.!?] )(?:${WORD} ){4,}${WORD}: [a-z]${WORD}(?: ${WORD}){4,}`,
    ),
    "check whether a full stop fits better, or capitalise after the colon if a complete sentence follows",
    { kinds: ["para", "item"] },
  ),
  check("unslop", "emoji", new PyRe(EMOJI), "express the state in words"),
];
const PASSIVE = check(
  "unslop",
  "passive",
  new PyRe(
    r`\b(?:is|are|was|were|be|been|being)\s+(?:\w+ly\s+)?(?:\w+ed|built|done|` +
      r`given|made|kept|known|seen|shown|taken|written|sent|held|found|told)\b` +
      r`(?![^.;]{0,40}\bby\b)`,
    IGNORE,
  ),
  "name the actor if it matters",
  { kinds: ["para", "item"] },
);

// ---------------------------------------------------------------------------
// HTML: the tokenizer of Python's html.parser.HTMLParser(convert_charrefs=True),
// fed the whole document at once and then closed, reduced to the events the
// scanner uses (start tags, end tags, data) and their line numbers.

const INVALID_CHARREFS = {
  0x00: "\u{fffd}",
  0x0d: "\r",
  0x80: "\u{20ac}",
  0x81: "\x81",
  0x82: "\u{201a}",
  0x83: "\u{192}",
  0x84: "\u{201e}",
  0x85: "\u{2026}",
  0x86: "\u{2020}",
  0x87: "\u{2021}",
  0x88: "\u{2c6}",
  0x89: "\u{2030}",
  0x8a: "\u{160}",
  0x8b: "\u{2039}",
  0x8c: "\u{152}",
  0x8d: "\x8d",
  0x8e: "\u{17d}",
  0x8f: "\x8f",
  0x90: "\x90",
  0x91: "\u{2018}",
  0x92: "\u{2019}",
  0x93: "\u{201c}",
  0x94: "\u{201d}",
  0x95: "\u{2022}",
  0x96: "\u{2013}",
  0x97: "\u{2014}",
  0x98: "\u{2dc}",
  0x99: "\u{2122}",
  0x9a: "\u{161}",
  0x9b: "\u{203a}",
  0x9c: "\u{153}",
  0x9d: "\x9d",
  0x9e: "\u{17e}",
  0x9f: "\u{178}",
};
const isInvalidCodepoint = (n) =>
  (n >= 0x1 && n <= 0x8) ||
  n === 0xb ||
  (n >= 0xe && n <= 0x1f) ||
  (n >= 0x7f && n <= 0x9f) ||
  (n >= 0xfdd0 && n <= 0xfdef) ||
  (n & 0xfffe) === 0xfffe;
const CHARREF = /&(#[0-9]+;?|#[xX][0-9a-fA-F]+;?|[^\t\n\f <&#;]{1,32};?)/gu;

const replaceCharref = (_match, s) => {
  if (s[0] === "#") {
    const hex = s[1] === "x" || s[1] === "X";
    const num = parseInt(
      s.slice(hex ? 2 : 1).replace(/;+$/, ""),
      hex ? 16 : 10,
    );
    if (Object.hasOwn(INVALID_CHARREFS, num)) return INVALID_CHARREFS[num];
    if ((num >= 0xd800 && num <= 0xdfff) || num > 0x10ffff) return "\u{fffd}";
    if (isInvalidCodepoint(num)) return "";
    return String.fromCodePoint(num);
  }
  if (Object.hasOwn(HTML5_ENTITIES, s)) return HTML5_ENTITIES[s];
  // Find the longest matching name, as the standard defines it.
  const chars = [...s];
  for (let x = chars.length - 1; x > 1; x -= 1) {
    const name = chars.slice(0, x).join("");
    if (Object.hasOwn(HTML5_ENTITIES, name))
      return HTML5_ENTITIES[name] + chars.slice(x).join("");
  }
  return `&${s}`;
};

/** html.unescape(): decode numeric and named character references. */
export const unescape = (s) =>
  s.includes("&") ? s.replace(CHARREF, replaceCharref) : s;

const STARTTAGOPEN = /<[a-zA-Z]/y;
const ENDTAGOPEN = /<\/[a-zA-Z]/y;
const COMMENTCLOSE = /--!?>/g;
const COMMENTABRUPTCLOSE = /-?>/y;
const TAGFIND = /([a-zA-Z][^\t\n\r\f />]*)(?:[\t\n\r\f ]|\/(?!>))*/uy;
const ATTRFIND =
  /((?<=['"\t\n\r\f /])[^\t\n\r\f />][^\t\n\r\f /=>]*)([\t\n\r\f ]*=[\t\n\r\f ]*('[^']*'|"[^"]*"|(?!['"])[^>\t\n\r\f ]*))?(?:[\t\n\r\f ]|\/(?!>))*/uy;
const LOCATETAGEND =
  /[a-zA-Z][^\t\n\r\f />]*[\t\n\r\f /]*(?:(?<=['"\t\n\r\f /])[^\t\n\r\f />][^\t\n\r\f /=>]*(?:[\t\n\r\f ]*=[\t\n\r\f ]*(?:'[^']*'|"[^"]*"|(?!['"])[^>\t\n\r\f ]*))?[\t\n\r\f /]*)*>?/uy;
const CHARREF_END = /[\t\n\r\f ;]/;
const CDATA_CONTENT_ELEMENTS = new Set([
  "script",
  "style",
  "xmp",
  "iframe",
  "noembed",
  "noframes",
]);
const RCDATA_CONTENT_ELEMENTS = new Set(["textarea", "title"]);

const stickyMatch = (re, s, pos) => {
  re.lastIndex = pos;
  return re.exec(s);
};

/** Tokenize SOURCE, calling HANDLER.starttag/endtag(tag, line) and data(text, line). */
const tokenizeHtml = (source, handler) => {
  let rawdata = "";
  let lineno = 1;
  let cdataElem = null;
  let interesting = null;
  let escapable = true;

  const updatepos = (i, j) => {
    for (
      let k = rawdata.indexOf("\n", i);
      k !== -1 && k < j;
      k = rawdata.indexOf("\n", k + 1)
    ) {
      lineno += 1;
    }
    return j;
  };
  const setCdataMode = (elem, isEscapable) => {
    cdataElem = elem;
    escapable = isEscapable;
    const letters = [...elem]
      .map((ch) => `[${ch.toLowerCase()}${ch.toUpperCase()}]`)
      .join("");
    interesting =
      elem === "plaintext"
        ? null
        : new RegExp(`</${letters}(?=[\\t\\n\\r\\f />])`, "g");
  };
  const clearCdataMode = () => {
    cdataElem = null;
    interesting = null;
    escapable = true;
  };
  const parseBogusComment = (i) => {
    const pos = rawdata.indexOf(">", i + 2);
    return pos === -1 ? -1 : pos + 1;
  };
  const parseComment = (i) => {
    const abrupt = stickyMatch(COMMENTABRUPTCLOSE, rawdata, i + 4);
    if (abrupt) return abrupt.index + abrupt[0].length;
    COMMENTCLOSE.lastIndex = i + 4;
    const close = COMMENTCLOSE.exec(rawdata);
    return close ? close.index + close[0].length : -1;
  };
  const parsePi = (i) => {
    const j = rawdata.indexOf(">", i + 2);
    return j === -1 ? -1 : j + 1;
  };
  const parseHtmlDeclaration = (i) => {
    if (rawdata.startsWith("<!--", i)) return parseComment(i);
    if (rawdata.startsWith("<![CDATA[", i)) {
      const j = rawdata.indexOf("]]>", i + 9);
      return j < 0 ? -1 : j + 3;
    }
    if (rawdata.slice(i, i + 9).toLowerCase() === "<!doctype") {
      const gtpos = rawdata.indexOf(">", i + 9);
      return gtpos === -1 ? -1 : gtpos + 1;
    }
    return parseBogusComment(i);
  };
  const parseStarttag = (i) => {
    const located = stickyMatch(LOCATETAGEND, rawdata, i + 1);
    const endpos = located.index + located[0].length;
    if (rawdata[endpos - 1] !== ">") return -1;
    const found = stickyMatch(TAGFIND, rawdata, i + 1);
    let k = found.index + found[0].length;
    const tag = found[1].toLowerCase();
    while (k < endpos) {
      const attr = stickyMatch(ATTRFIND, rawdata, k);
      if (!attr) break;
      k = attr.index + attr[0].length;
    }
    const end = strip(rawdata.slice(k, endpos));
    if (end !== ">" && end !== "/>") {
      handler.data(rawdata.slice(i, endpos), lineno);
      return endpos;
    }
    if (end.endsWith("/>")) {
      handler.starttag(tag, lineno);
      handler.endtag(tag, lineno);
    } else {
      handler.starttag(tag, lineno);
      if (CDATA_CONTENT_ELEMENTS.has(tag) || tag === "plaintext")
        setCdataMode(tag, false);
      else if (RCDATA_CONTENT_ELEMENTS.has(tag)) setCdataMode(tag, true);
    }
    return endpos;
  };
  const parseEndtag = (i) => {
    if (rawdata.indexOf(">", i + 2) < 0) return -1;
    if (!stickyMatch(ENDTAGOPEN, rawdata, i)) {
      return rawdata[i + 2] === ">" ? i + 3 : parseBogusComment(i);
    }
    const located = stickyMatch(LOCATETAGEND, rawdata, i + 2);
    const j = located.index + located[0].length;
    if (rawdata[j - 1] !== ">") return -1;
    handler.endtag(
      stickyMatch(TAGFIND, rawdata, i + 2)[1].toLowerCase(),
      lineno,
    );
    clearCdataMode();
    return j;
  };
  // Python counts offsets in code points; this is the one place where it shows.
  const codePointsBack = (s, count) => {
    let index = s.length;
    for (let left = count; left > 0; left -= 1) {
      if (index === 0) return -1;
      const low = s.charCodeAt(index - 1);
      const high = index >= 2 ? s.charCodeAt(index - 2) : 0;
      index -=
        low >= 0xdc00 && low <= 0xdfff && high >= 0xd800 && high <= 0xdbff
          ? 2
          : 1;
    }
    return index;
  };

  const goahead = (end) => {
    let i = 0;
    const n = rawdata.length;
    while (i < n) {
      let j;
      if (!cdataElem) {
        j = rawdata.indexOf("<", i);
        if (j < 0) {
          // A character reference may be cut in half at the end of the buffer.
          const last = rawdata.lastIndexOf("&");
          const amppos =
            last >= Math.max(i, codePointsBack(rawdata, 34)) ? last : -1;
          if (amppos >= 0 && !CHARREF_END.test(rawdata.slice(amppos))) break;
          j = n;
        }
      } else if (interesting === null) {
        j = n;
      } else {
        interesting.lastIndex = i;
        const match = interesting.exec(rawdata);
        if (!match) break;
        j = match.index;
      }
      if (i < j) {
        const text = rawdata.slice(i, j);
        handler.data(escapable ? unescape(text) : text, lineno);
      }
      i = updatepos(i, j);
      if (i === n) break;
      // With convert_charrefs, the text up to the next "<" has been handled, so
      // rawdata[i] is "<"; Python's branches for "&" here are unreachable.
      let k;
      if (stickyMatch(STARTTAGOPEN, rawdata, i)) k = parseStarttag(i);
      else if (rawdata.startsWith("</", i)) k = parseEndtag(i);
      else if (rawdata.startsWith("<!--", i)) k = parseComment(i);
      else if (rawdata.startsWith("<?", i)) k = parsePi(i);
      else if (rawdata.startsWith("<!", i)) k = parseHtmlDeclaration(i);
      else if (i + 1 < n || end) {
        handler.data("<", lineno);
        k = i + 1;
      } else break;
      if (k < 0) {
        if (!end) break;
        // At the end of the input an unclosed construct is dropped, or reported
        // as a comment, declaration or processing instruction; only a bare "</"
        // becomes data.
        if (
          !stickyMatch(STARTTAGOPEN, rawdata, i) &&
          rawdata.startsWith("</", i) &&
          i + 2 === n
        ) {
          handler.data("</", lineno);
        }
        k = n;
      }
      i = updatepos(i, k);
    }
    if (end && i < n) {
      const text = rawdata.slice(i, n);
      handler.data(escapable ? unescape(text) : text, lineno);
      i = updatepos(i, n);
    }
    rawdata = rawdata.slice(i);
  };

  if (source.length >= 1) {
    rawdata = source;
    goahead(false);
  }
  goahead(true);
};

const htmlBlocks = (source) => {
  const blocks = [];
  let buffer = [];
  const kinds = [];
  let skip = 0;
  let startLine = 1;
  const flush = () => {
    const text = strip(buffer.join("").replace(SPACE_RUNS, " "));
    if (text)
      blocks.push({ text, kind: kinds.at(-1) ?? "para", line: startLine });
    buffer = [];
  };
  tokenizeHtml(source, {
    starttag(tag, line) {
      if (SKIP_TAGS.has(tag)) {
        skip += 1;
        if ((tag === "code" || tag === "kbd" || tag === "samp") && skip === 1)
          buffer.push(" code ");
        return;
      }
      if (tag === "br") buffer.push(" ");
      if (BLOCK_TAGS.has(tag)) {
        flush();
        kinds.push(KIND_OF_TAG[tag] ?? "para");
        startLine = line;
      }
    },
    endtag(tag, line) {
      if (SKIP_TAGS.has(tag)) {
        skip = Math.max(0, skip - 1);
        return;
      }
      if (BLOCK_TAGS.has(tag)) {
        flush();
        kinds.pop();
        startLine = line;
      }
    },
    data(text, line) {
      if (skip) return;
      if (!buffer.length || !strip(buffer.join(""))) startLine = line;
      buffer.push(text);
    },
  });
  flush();
  return blocks;
};

// ---------------------------------------------------------------------------
// Markdown and plain text.

const FRONTMATTER_KEY = new PyRe(r`[A-Za-z0-9_-]+\s*:`);

/** Return the 0-based index of the first line after YAML frontmatter, or 0. */
const frontmatterEnd = (rawLines) => {
  if (!rawLines.length || strip(rawLines[0]) !== "---") return 0;
  let hasKey = false;
  for (let index = 1; index < rawLines.length; index += 1) {
    const stripped = strip(rawLines[index]);
    if (stripped === "---" || stripped === "...") return hasKey ? index + 1 : 0;
    if (FRONTMATTER_KEY.match(stripped)) hasKey = true;
  }
  return 0;
};

const INLINE_CODE = new PyRe("(?<!\\\\)(`+)(?!`)(.+?)(?<!`)\\1(?!`)");
const UNMATCHED_BACKTICK = new PyRe("(?<!\\\\)`+");
const STRONG_STARS = new PyRe(r`\*\*(\S(?:.*?\S)?)\*\*`);
const STRONG_UNDERSCORES = new PyRe(r`__(\S(?:.*?\S)?)__`);
const EM_STAR = new PyRe(r`(?<!\*)\*(\S(?:[^*]*?\S)?)\*(?!\*)`);
const EM_UNDERSCORE = new PyRe(r`(?<![\w_])_(\S(?:[^_]*?\S)?)_(?![\w_])`);
const LINK = new PyRe(r`!?\[([^\]]*)\]\([^)]*\)`);
const URL = new PyRe(r`https?://\S+`);
const QUOTE_MARKERS = new PyRe(r`^\s*(?:>\s*)+`);
const HEADING = new PyRe(r`\s*#{1,6}\s`);
const CELL_SPLIT = new PyRe(r`(?<!\\)\|`);
const RULE_CELL = new PyRe(r`:?-{2,}:?`);
const LIST_ITEM = new PyRe(r`\s*(?:[-*+]|\d+[.)])\s`);
const LIST_MARKER = new PyRe(r`^\s*(?:[-*+]|\d+[.)])\s+`);
const DANISH_DATE_LINE = new PyRe(
  r`\s*${DAY}\.\s+(?:${MONTHS_DA_UPPER}|${MONTHS_DA_LOWER})\b`,
);

const stripEmphasis = (text) => {
  text = STRONG_STARS.sub(text, group1);
  text = STRONG_UNDERSCORES.sub(text, group1);
  text = EM_STAR.sub(text, group1);
  return EM_UNDERSCORE.sub(text, group1);
};

const unmatchedBacktick = (block) => {
  const cleaned = INLINE_CODE.sub(block.text, "code");
  return [...UNMATCHED_BACKTICK.finditer(cleaned)].map((m) => [
    cpIndex(cleaned, m.index),
    m[0],
  ]);
};

const cleanInline = (text) => {
  text = INLINE_CODE.sub(text, "code");
  text = LINK.sub(text, group1);
  text = URL.sub(text, "link");
  return stripEmphasis(text);
};

const textBlocks = (source) => {
  const blocks = [];
  let lines = [];
  let kind = "para";
  let start = 1;
  let fenced = false;
  const flush = () => {
    const text = cleanInline(strip(lines.join(" ")));
    if (text) blocks.push({ text, kind, line: start });
    lines = [];
  };
  const rawLines = splitlines(source);
  const bodyStart = frontmatterEnd(rawLines);
  for (let index = bodyStart; index < rawLines.length; index += 1) {
    const number = index + 1;
    const unquoted = QUOTE_MARKERS.sub(rawLines[index], "");
    const stripped = strip(unquoted);
    if (stripped.startsWith("```") || stripped.startsWith("~~~")) {
      flush();
      fenced = !fenced;
      continue;
    }
    if (fenced) continue;
    const line = rstrip(unquoted);
    if (!strip(line)) {
      flush();
      continue;
    }
    if (HEADING.match(line)) {
      flush();
      kind = "heading";
      start = number;
      lines = [strip(lstripChars(strip(line), "#"))];
      flush();
      kind = "para";
      continue;
    }
    if (lstrip(line).startsWith("|")) {
      flush();
      let row = strip(INLINE_CODE.sub(line, "code"));
      if (row.startsWith("|")) row = row.slice(1);
      if (row.endsWith("|") && !row.endsWith("\\|")) row = row.slice(0, -1);
      for (const rawCell of CELL_SPLIT.split(row)) {
        const cell = cleanInline(strip(rawCell.replaceAll("\\|", "|")));
        if (cell && !RULE_CELL.fullmatch(cell))
          blocks.push({ text: cell, kind: "cell", line: number });
      }
      continue;
    }
    if (LIST_ITEM.match(line) && !DANISH_DATE_LINE.match(line)) {
      flush();
      kind = "item";
      start = number;
      lines = [LIST_MARKER.sub(line, "")];
      continue;
    }
    if (!lines.length) {
      kind = kind === "item" && isSpace(unquoted.slice(0, 1)) ? "item" : "para";
      start = number;
    }
    lines.push(strip(line));
  }
  flush();
  return blocks;
};

// ---------------------------------------------------------------------------
// Checks that need more than one pattern.

const SENTENCE_BREAK = new PyRe(r`(?<=[.!?;:])\s+`);
const PAIR = new PyRe(r`(${WORD})${CLAUSE_END}`);
const lower = (s) => s.toLowerCase();

const serialComma = (block) => {
  const found = [];
  for (const match of SERIES.finditer(block.text)) {
    const [, first, middle, last, after] = match;
    const later = [...middle.split(", ").filter(Boolean), last];
    if (later.some((item) => FUNCTION_WORDS.has(lower(split(item)[0]))))
      continue;
    const sentence = SENTENCE_BREAK.split(block.text.slice(0, match.index)).at(
      -1,
    );
    const opening = lower(lstripChars(sentence + first, "(“\"'"));
    if (
      !sentence.includes(",") &&
      OPENERS.some((opener) => opener.match(opening))
    )
      continue;
    const lastWords = split(last);
    const end = lastWords.at(-1);
    if (
      lastWords.length > 1 &&
      PREPOSITIONS.has(lower(end)) &&
      PREPOSITIONS.has(lower(after))
    ) {
      continue;
    }
    const rest = block.text.slice(match.index + match[0].length);
    const pair = PAIR.match(rest);
    if (
      pair &&
      !middle &&
      STATES.has(lower(last)) &&
      STATES.has(lower(pair[1])) &&
      !STATES.has(lower(split(first).at(-1)))
    ) {
      continue;
    }
    const tail = LIST_TAIL.match(rest);
    if (tail && !CLAUSE_STARTERS.has(lower(tail[1]))) continue;
    found.push([cpIndex(block.text, match.index), rstrip(match[0])]);
  }
  return found;
};

const RANGE_UNIT = new PyRe(
  r`\b\d+(?:\.\d+)?\s+to\s+\d+(?:\.\d+)?\s+` +
    r`(?:kg|g|mg|km|m|cm|mm|ms|kB|MB|GB|TB|KiB|MiB|GiB|TiB|kW|MW|MHz|GHz|°C|°F)(?!\w)`,
);
const PREVIOUS_WORD = new PyRe(r`([A-Za-z]+)\.?$`);
const IDENTIFIER_NOUNS = new Set([
  "batch",
  "case",
  "channel",
  "chapter",
  "class",
  "example",
  "figure",
  "flask",
  "group",
  "id",
  "item",
  "level",
  "line",
  "model",
  "no",
  "node",
  "number",
  "option",
  "part",
  "phase",
  "pin",
  "plate",
  "port",
  "row",
  "sample",
  "section",
  "slot",
  "stage",
  "step",
  "table",
  "test",
  "tier",
  "trial",
  "tube",
  "type",
  "unit",
  "version",
  "vial",
  "well",
]);

const rangeUnit = (block) => {
  const found = [];
  for (const match of RANGE_UNIT.finditer(block.text)) {
    const before = rstrip(block.text.slice(0, match.index));
    const prev = PREVIOUS_WORD.search(before);
    if (prev && IDENTIFIER_NOUNS.has(lower(prev[1]))) continue;
    found.push([cpIndex(block.text, match.index), match[0]]);
  }
  return found;
};

const TITLE_TOKEN = new PyRe(r`[A-Za-z][\w'’-]*`);

const titleCase = (block) => {
  const tokens = [...TITLE_TOKEN.finditer(block.text)].map((m) => m[0]);
  const long = tokens.slice(1).filter((t) => cpLength(t) >= 3);
  const capitalised = long.filter((t) => isUpper(t[0]) && !isUpper(t));
  return long.length >= 4 && capitalised.length / long.length > 0.6;
};

/** The match with up to 30 characters (code points) of context on each side. */
export const snippet = (text, start, match) => {
  const chars = [...text];
  const left = Math.max(0, start - 30);
  const right = Math.min(chars.length, start + cpLength(match) + 30);
  return (
    (left ? "…" : "") +
    chars.slice(left, right).join("") +
    (right < chars.length ? "…" : "")
  );
};

/** Return the findings in BLOCKS, in the order the Python scanner reports them. */
export const scan = (
  blocks,
  groups,
  passive,
  serial,
  { lang = "en", usEnglish = false } = {},
) => {
  const findings = [];
  const checks = CHECKS.filter(
    (c) =>
      groups.has(c.group) && c.langs.has(lang) && !(usEnglish && c.skipIfUs),
  );
  if (passive && lang === "en" && groups.has("unslop")) checks.push(PASSIVE);
  const add = (block, group, name, message, start, match) => {
    findings.push({
      line: block.line,
      kind: block.kind,
      group,
      check: name,
      message,
      text: snippet(block.text, start, match),
    });
  };
  for (const block of blocks) {
    for (const c of checks) {
      if (!c.kinds.has(block.kind)) continue;
      for (const match of c.pattern.finditer(block.text)) {
        add(
          block,
          c.group,
          c.name,
          c.message,
          cpIndex(block.text, match.index),
          match[0],
        );
      }
    }
    if (groups.has("house")) {
      for (const [start, text] of unmatchedBacktick(block)) {
        add(
          block,
          "house",
          "unmatched-backtick",
          "close or escape the unmatched backtick",
          start,
          text,
        );
      }
    }
    if (lang === "en" && groups.has("house")) {
      for (const [start, text] of rangeUnit(block)) {
        add(
          block,
          "house",
          "range-unit",
          "repeat the unit at both endpoints or group the range, as in '10 kg to 12 kg' or '(10 to 12) kg'",
          start,
          text,
        );
      }
    }
    if (
      lang === "en" &&
      serial &&
      groups.has("house") &&
      ["para", "item", "cell", "caption"].includes(block.kind)
    ) {
      for (const [start, text] of serialComma(block)) {
        add(
          block,
          "house",
          "serial-comma",
          "check for a missing serial comma before the last item",
          start,
          text,
        );
      }
    }
    if (
      lang === "en" &&
      groups.has("unslop") &&
      block.kind === "heading" &&
      titleCase(block)
    ) {
      add(block, "unslop", "title-case", "use sentence case", 0, block.text);
    }
  }
  return findings;
};

// ---------------------------------------------------------------------------
// Input.

class ReadError extends Error {}

const UTF8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
const decode = (bytes, name) => {
  try {
    return UTF8.decode(bytes);
  } catch {
    throw new ReadError(`${name}: invalid UTF-8`);
  }
};

let stdinRead = false;
const readStdin = () => {
  if (stdinRead) return "";
  stdinRead = true;
  const chunks = [];
  const chunk = Buffer.alloc(65536);
  for (;;) {
    let count;
    try {
      count = readSync(0, chunk, 0, chunk.length, null);
    } catch (error) {
      if (error.code === "EAGAIN") {
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
        continue;
      }
      if (error.code === "EOF") break;
      throw error;
    }
    if (count === 0) break;
    chunks.push(Buffer.from(chunk.subarray(0, count)));
  }
  return decode(Buffer.concat(chunks), "<stdin>");
};

const readSource = (path) => {
  if (path === "-") return readStdin();
  let bytes;
  try {
    bytes = readFileSync(path);
  } catch (error) {
    throw new ReadError(
      `${path}: ${error.code === "ENOENT" ? "No such file or directory" : error.message}`,
    );
  }
  // Python's text mode turns "\r\n" and "\r" into "\n".
  return decode(bytes, path).replace(/\r\n?/g, "\n");
};

const HTML_HINT = new PyRe(r`<(?:p|div|li|td|h[1-6]|body|html)\b`, IGNORE);

const readBlocks = (path) => {
  const source = readSource(path);
  const lowered = path.toLowerCase();
  const looksHtml =
    [".html", ".htm", ".xhtml"].some((suffix) => lowered.endsWith(suffix)) ||
    (path === "-" && HTML_HINT.search(source) !== null);
  return looksHtml ? htmlBlocks(source) : textBlocks(source);
};

// ---------------------------------------------------------------------------
// .prose.toml: the part of TOML that a valid config can use. A valid config holds
// only serial_comma and us_english as booleans and lang as a string, so this
// parser accepts comments, bare and quoted keys, booleans, and the four kinds of
// string; anything else (tables, dotted keys, other values) is an error, as it
// is a wrong type or an unknown key in full TOML.

export class ConfigError extends Error {}

const parseToml = (text) => {
  const data = {};
  let pos = 0;
  const fail = (message) => {
    const line = text.slice(0, pos).split("\n").length;
    throw new Error(`${message} (at line ${line})`);
  };
  const peek = (s) => text.startsWith(s, pos);
  const skipSpace = () => {
    while (text[pos] === " " || text[pos] === "\t") pos += 1;
  };
  // oxlint-disable-next-line no-control-regex -- TOML forbids these control characters in strings
  const isControl = (ch) => /[\x00-\x08\x0a-\x1f\x7f]/.test(ch);
  const newline = () => {
    if (peek("\n")) pos += 1;
    else if (peek("\r\n")) pos += 2;
    else return false;
    return true;
  };
  const comment = () => {
    if (!peek("#")) return;
    pos += 1;
    while (pos < text.length && text[pos] !== "\n" && !peek("\r\n")) {
      if (isControl(text[pos]))
        fail(`Found invalid character ${JSON.stringify(text[pos])}`);
      pos += 1;
    }
  };
  const escapeSequence = () => {
    const ch = text[pos + 1];
    const simple = {
      b: "\b",
      t: "\t",
      n: "\n",
      f: "\f",
      r: "\r",
      '"': '"',
      "\\": "\\",
    };
    if (Object.hasOwn(simple, ch)) {
      pos += 2;
      return simple[ch];
    }
    if (ch === "u" || ch === "U") {
      const digits = text.slice(pos + 2, pos + 2 + (ch === "u" ? 4 : 8));
      if (
        !/^[0-9A-Fa-f]+$/.test(digits) ||
        digits.length !== (ch === "u" ? 4 : 8)
      ) {
        fail("Invalid hex value");
      }
      const code = parseInt(digits, 16);
      if ((code >= 0xd800 && code <= 0xdfff) || code > 0x10ffff)
        fail("Escaped character is not a Unicode scalar value");
      pos += 2 + digits.length;
      return String.fromCodePoint(code);
    }
    return fail("Unescaped '\\' in a string");
  };
  const string = (quote, multiline) => {
    const delimiter = quote.repeat(multiline ? 3 : 1);
    pos += delimiter.length;
    if (multiline) newline();
    let value = "";
    for (;;) {
      if (pos >= text.length) fail("Unterminated string");
      if (peek(delimiter)) {
        if (!multiline) {
          pos += 1;
          return value;
        }
        let quotes = 0;
        while (text[pos + quotes] === quote) quotes += 1;
        if (quotes > 5) fail("Unterminated string");
        value += quote.repeat(quotes - 3);
        pos += quotes;
        return value;
      }
      const ch = text[pos];
      if (multiline && (ch === "\n" || peek("\r\n"))) {
        value += "\n";
        newline();
      } else if (quote === '"' && ch === "\\") {
        if (multiline) {
          let ahead = pos + 1;
          while (text[ahead] === " " || text[ahead] === "\t") ahead += 1;
          if (text[ahead] === "\n" || text.startsWith("\r\n", ahead)) {
            pos = ahead;
            for (;;) {
              skipSpace();
              if (!newline()) break;
            }
            continue;
          }
        }
        value += escapeSequence();
      } else {
        if (isControl(ch))
          fail(`Found invalid character ${JSON.stringify(ch)}`);
        value += ch;
        pos += 1;
      }
    }
  };
  const key = () => {
    if (peek('"') || peek("'")) return string(text[pos], false);
    const bare = /[A-Za-z0-9_-]+/y;
    bare.lastIndex = pos;
    const match = bare.exec(text);
    if (!match) fail("Invalid statement");
    pos += match[0].length;
    return match[0];
  };
  const value = () => {
    for (const quote of ['"', "'"]) {
      if (peek(quote.repeat(3))) return string(quote, true);
      if (peek(quote)) return string(quote, false);
    }
    for (const [word, result] of [
      ["true", true],
      ["false", false],
    ]) {
      if (peek(word)) {
        pos += word.length;
        return result;
      }
    }
    return fail("Unsupported value: only booleans and strings are valid here");
  };
  while (pos < text.length) {
    skipSpace();
    if (
      pos < text.length &&
      !peek("#") &&
      text[pos] !== "\n" &&
      !peek("\r\n")
    ) {
      if (peek("[")) fail("Tables are not valid here");
      const name = key();
      skipSpace();
      if (peek(".")) fail("Dotted keys are not valid here");
      if (!peek("=")) fail("Expected '=' after a key in a key/value pair");
      pos += 1;
      skipSpace();
      const parsed = value();
      if (Object.hasOwn(data, name)) fail("Cannot overwrite a value");
      data[name] = parsed;
      skipSpace();
    }
    comment();
    if (pos < text.length && !newline())
      fail("Expected newline or end of document after a statement");
  }
  return data;
};

const loadConfig = (configPath) => {
  let raw;
  try {
    raw = readFileSync(configPath);
  } catch (error) {
    throw new ConfigError(
      `${configPath}: could not read config: ${error.message}`,
    );
  }
  let data;
  try {
    // Python reads the config in text mode, which turns "\r\n" and "\r" into "\n".
    data = parseToml(decode(raw, configPath).replace(/\r\n?/g, "\n"));
  } catch (error) {
    if (error instanceof ReadError) throw new ConfigError(error.message);
    throw new ConfigError(`${configPath}: invalid TOML: ${error.message}`);
  }
  const unknown = Object.keys(data)
    .filter((key) => !CONFIG_KEYS.has(key))
    .sort();
  if (unknown.length)
    throw new ConfigError(`${configPath}: unknown keys: ${unknown.join(", ")}`);
  for (const key of ["serial_comma", "us_english"]) {
    if (key in data && typeof data[key] !== "boolean") {
      throw new ConfigError(`${configPath}: ${key} must be a boolean`);
    }
  }
  if ("lang" in data && !VALID_LANGS.includes(data.lang)) {
    throw new ConfigError(
      `${configPath}: lang must be one of ${VALID_LANGS.join(", ")}`,
    );
  }
  return data;
};

const kindOf = (p) => {
  try {
    return statSync(p);
  } catch {
    return null;
  }
};

// Relative paths and stdin find `.prose.toml` from the current folder, so a
// folder deleted under the shell stops the run like a bad config does.
const currentDir = () => {
  try {
    return process.cwd();
  } catch {
    throw new ConfigError(
      "the current folder no longer exists; " +
        "change to an existing folder or pass absolute paths",
    );
  }
};

// Path.resolve(): resolve symlinks as far as the path exists, then keep the rest.
const resolvePath = (p) => {
  const absolute = isAbsolute(p) ? p : `${currentDir()}/${p}`;
  try {
    return realpathSync.native(absolute);
  } catch {
    const parent = dirname(absolute);
    if (parent === absolute) return absolute;
    return join(resolvePath(parent), basename(absolute));
  }
};

const findConfig = (startDir) => {
  let current = resolvePath(startDir);
  for (;;) {
    const candidate = join(current, CONFIG_NAME);
    if (kindOf(candidate)?.isFile()) return candidate;
    if (kindOf(join(current, ".git")) !== null) return null;
    const parent = dirname(current);
    if (parent === current) return null;
    current = parent;
  }
};

const resolveSettings = (path, cliSerial, cliUsEnglish, cliLang, cache) => {
  const startDir = path === "-" ? currentDir() : dirname(resolvePath(path));
  const configPath = findConfig(startDir);
  let config = {};
  if (configPath !== null) {
    if (!cache.has(configPath)) cache.set(configPath, loadConfig(configPath));
    config = cache.get(configPath);
  }
  const serial =
    cliSerial ??
    (config.serial_comma === undefined ? true : config.serial_comma);
  const usEnglish =
    cliUsEnglish ??
    (config.us_english === undefined ? false : config.us_english);
  const lang = cliLang ?? config.lang ?? "en";
  return [serial, usEnglish, lang];
};

// ---------------------------------------------------------------------------
// Command line, parsed the way argparse parses it: long options may be
// abbreviated, and the files are one run of positional arguments.

class UsageError extends Error {}

const OPTIONS = {
  "--help": { help: true },
  "--only": { dest: "only", choices: ["house", "unslop"] },
  "--lang": { dest: "lang", choices: VALID_LANGS },
  "--passive": { dest: "passive", value: true },
  "--us-english": { dest: "usEnglish", value: true, group: "dialect" },
  "--british-english": { dest: "usEnglish", value: false, group: "dialect" },
  "--serial-comma": { dest: "serialComma", value: true, group: "serial" },
  "--no-serial-comma": { dest: "serialComma", value: false, group: "serial" },
  "--json": { dest: "json", value: true },
};
const NEGATIVE_NUMBER = /^-\d+$|^-\d*\.\d+$/;

const lookupOption = (arg) => {
  if (!arg.startsWith("-") || arg === "-") return null;
  if (arg === "-h") return ["--help", null];
  const eq = arg.indexOf("=");
  const name = arg.startsWith("--") && eq !== -1 ? arg.slice(0, eq) : arg;
  const explicit = name === arg ? null : arg.slice(eq + 1);
  if (Object.hasOwn(OPTIONS, name)) return [name, explicit];
  const matches =
    name.length > 2 && name.startsWith("--")
      ? Object.keys(OPTIONS).filter((o) => o.startsWith(name))
      : [];
  if (matches.length > 1) {
    throw new UsageError(
      `ambiguous option: ${name} could match ${matches.join(", ")}`,
    );
  }
  if (matches.length === 1) return [matches[0], explicit];
  if (NEGATIVE_NUMBER.test(arg) || arg.includes(" ")) return null;
  return ["?", arg];
};

const parseArgs = (argv) => {
  const args = {
    files: null,
    only: null,
    lang: null,
    passive: false,
    usEnglish: null,
    serialComma: null,
    json: false,
  };
  const extras = [];
  const seen = {};
  let index = 0;
  let positionalOnly = false;
  while (index < argv.length) {
    const option = positionalOnly ? null : lookupOption(argv[index]);
    if (option === null) {
      const run = [];
      while (index < argv.length) {
        if (!positionalOnly && argv[index] === "--") {
          positionalOnly = true;
        } else if (positionalOnly || lookupOption(argv[index]) === null) {
          run.push(argv[index]);
        } else break;
        index += 1;
      }
      if (args.files === null && run.length) args.files = run;
      else extras.push(...run);
      continue;
    }
    if (argv[index] === "--") {
      positionalOnly = true;
      index += 1;
      continue;
    }
    const [name, explicit] = option;
    index += 1;
    if (name === "?") {
      extras.push(explicit);
      continue;
    }
    const spec = OPTIONS[name];
    if (spec.help) return { help: true };
    if (spec.choices) {
      let value = explicit;
      if (value === null) {
        if (index >= argv.length || lookupOption(argv[index]) !== null) {
          throw new UsageError(`argument ${name}: expected one argument`);
        }
        value = argv[index];
        index += 1;
      }
      if (!spec.choices.includes(value)) {
        throw new UsageError(
          `argument ${name}: invalid choice: '${value}' (choose from ${spec.choices.join(", ")})`,
        );
      }
      args[spec.dest] = value;
      continue;
    }
    if (explicit !== null)
      throw new UsageError(
        `argument ${name}: ignored explicit argument '${explicit}'`,
      );
    if (spec.group) {
      const other = seen[spec.group];
      if (other !== undefined && other !== name) {
        throw new UsageError(
          `argument ${name}: not allowed with argument ${other}`,
        );
      }
      seen[spec.group] = name;
    }
    args[spec.dest] = spec.value;
  }
  if (args.files === null)
    throw new UsageError("the following arguments are required: files");
  if (extras.length)
    throw new UsageError(`unrecognized arguments: ${extras.join(" ")}`);
  return args;
};

const HELP = `${USAGE}

Find prose patterns worth a second look.

positional arguments:
  files                 HTML, Markdown, or text files; - reads standard input

options:
  -h, --help            show this help message and exit
  --only {house,unslop}
                        only house choices, or only filler, cliché, and
                        AI-style punctuation checks
  --lang {da,en}        prose language (default: en, overriding .prose.toml)
  --passive             also flag passive verbs with no "by" actor
  --us-english          skip British-only spelling and date checks
  --british-english     enforce British spelling and date checks
  --serial-comma        force the serial-comma check on
  --no-serial-comma     skip the serial-comma check
  --json                print one JSON object per finding
`;

const pythonJson = (finding) =>
  `{${Object.entries(finding)
    .map(([key, value]) => `${JSON.stringify(key)}: ${JSON.stringify(value)}`)
    .join(", ")}}`;

export const main = (argv) => {
  let args;
  try {
    args = parseArgs(argv);
  } catch (error) {
    if (!(error instanceof UsageError)) throw error;
    process.stderr.write(`${USAGE}\n${PROG}: error: ${error.message}\n`);
    return 2;
  }
  if (args.help) {
    process.stdout.write(HELP);
    return 0;
  }
  const groups = new Set(args.only ? [args.only] : ["house", "unslop"]);
  const cache = new Map();
  const out = [];
  const unread = [];
  let total = 0;
  const finish = (code, message) => {
    process.stdout.write(out.join(""));
    if (message) process.stderr.write(`${message}\n`);
    return code;
  };
  for (const path of args.files) {
    let serial;
    let usEnglish;
    let lang;
    try {
      [serial, usEnglish, lang] = resolveSettings(
        path,
        args.serialComma,
        args.usEnglish,
        args.lang,
        cache,
      );
    } catch (error) {
      if (error instanceof ConfigError) {
        if (args.files.length === 1)
          return finish(2, `error: ${error.message}`);
        unread.push({ path, reason: error.message });
        continue;
      }
      throw error;
    }
    let blocks;
    try {
      blocks = readBlocks(path);
    } catch (error) {
      if (error instanceof ReadError) {
        unread.push({ path, reason: error.message });
        continue;
      }
      throw error;
    }
    for (const finding of scan(blocks, groups, args.passive, serial, {
      lang,
      usEnglish,
    })) {
      total += 1;
      if (args.json) {
        out.push(`${pythonJson({ file: path, ...finding })}\n`);
      } else {
        out.push(
          `${path}:${finding.line}: ${finding.group}/${finding.check} ` +
            `(${finding.kind}): ${finding.message}: ${finding.text}\n`,
        );
      }
    }
  }
  const lines = unread.map(({ reason }) => `error: ${reason}`);
  if (!args.json) lines.push(`${total} finding${total !== 1 ? "s" : ""}`);
  if (unread.length) {
    const checked = args.files.length - unread.length;
    lines.push(
      `${checked} file${checked !== 1 ? "s" : ""} checked, ` +
        `${unread.length} not read: ${unread.map(({ path }) => path).join(", ")}`,
    );
    return finish(2, lines.join("\n"));
  }
  return finish(total ? 1 : 0, lines.join("\n"));
};

const invokedDirectly = () => {
  if (!process.argv[1]) return false;
  try {
    return (
      realpathSync(process.argv[1]) ===
      realpathSync(fileURLToPath(import.meta.url))
    );
  } catch {
    return basename(process.argv[1]) === PROG;
  }
};

export const runCli = (argv = process.argv.slice(2)) => {
  try {
    return main(argv);
  } catch {
    process.stderr.write("error: internal scanner failure\n");
    return 2;
  }
};

if (invokedDirectly()) process.exitCode = runCli(process.argv.slice(2));
