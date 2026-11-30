// Inputs whose findings depend on what Python's re and html.parser did, with
// the findings scan_prose.py gave for each before the port (commit 4bd9a96e).
// Each group covers one class of input rather than one example.

export interface ScanCase {
  readonly text: string;
  readonly suffix: ".md" | ".html";
  readonly args: ReadonlyArray<string>;
  readonly expected: ReadonlyArray<string>;
}

const md = (
  text: string,
  expected: ReadonlyArray<string>,
  ...args: ReadonlyArray<string>
): ScanCase => ({ text, suffix: ".md", args, expected });

const html = (
  text: string,
  expected: ReadonlyArray<string>,
  ...args: ReadonlyArray<string>
): ScanCase => ({ text, suffix: ".html", args, expected });

const SKIP_TAGS = [
  "script",
  "style",
  "code",
  "pre",
  "svg",
  "template",
  "noscript",
  "kbd",
  "samp",
] as const;

export const SCAN_CASES: Record<string, ReadonlyArray<ScanCase>> = {
  // `\w` inside a class, as in the serial-comma check's [\w'’-]: letters and
  // digits of every script and the underscore are word characters.
  "word characters inside a character class": [
    md("Ask Søren, Åse and Øyvind.\n", ["serial-comma"]),
    md("We met Zoë, Chloé and Renée.\n", ["serial-comma"]),
    md("We tested α, β and γ.\n", ["serial-comma"]),
    md("Rooms 1A, 2B and 3C were booked.\n", ["serial-comma"]),
    md("Use ٣a, ٤b and ٥c.\n", ["serial-comma"]),
    md("Set foo_bar, baz_qux and quux.\n", ["serial-comma"]),
    md("Ask Søren, Åse, and Øyvind.\n", []),
  ],

  // `\w` and `\b` outside a class under IGNORECASE, as in the passive check.
  "word characters and boundaries outside a class": [
    md("The data was naïvely parsed.\n", ["passive"], "--passive"),
    md("The file was überzipped.\n", ["passive"], "--passive"),
    md("The text was spell_checked.\n", ["passive"], "--passive"),
    md("The data İS parsed.\n", ["passive"], "--passive"),
    md("The søwas cached.\n", [], "--passive"),
    md("The value was cachedø.\n", [], "--passive"),
  ],

  // Text inside every skipped element is not prose, nested skipped elements
  // included, and prose resumes once the outermost one closes.
  "html skipped elements": [
    ...SKIP_TAGS.map((tag) =>
      html(`<p>Plain text.</p>\n<${tag}>in order to see</${tag}>\n`, []),
    ),
    ...SKIP_TAGS.map((tag) =>
      html(`<p><${tag}>x</${tag}> We did it in order to see.</p>\n`, [
        "filler",
      ]),
    ),
    html("<head><title>in order to see</title></head><p>Plain.</p>\n", []),
    html("<STYLE>/* in order to */ p { color: red; }</STYLE>\n", []),
    html("<style>/* in order to */ p { color: red; }</style>\n", []),
    html("<pre><code>x</code> in order to see</pre>\n", []),
    html("<svg><style>a</style> in order to see</svg>\n", []),
    html("<template><kbd>x</kbd> in order to see</template>\n", []),
    html("<p>Plain.</p><noscript>in order to see\n", []),
    html("</code><p>We did it in order to see.</p>\n", ["filler"]),
  ],

  // Named, decimal and hexadecimal references, with and without the closing
  // semicolon, and the numbers that HTML maps to other characters.
  "html character references": [
    html("<p>We waited &mdash; then left.</p>\n", ["em-dash"]),
    html("<p>We waited &#8212; then left.</p>\n", ["em-dash"]),
    html("<p>We waited &#x2014; then left.</p>\n", ["em-dash"]),
    html("<p>We waited &#X2014; then left.</p>\n", ["em-dash"]),
    html("<p>We waited &#8212 then left.</p>\n", ["em-dash"]),
    html("<p>We waited &#151; then left.</p>\n", ["em-dash"]),
    html("<p>We waited &mdash then left.</p>\n", []),
    html("<p>We waited &amp;mdash; then left.</p>\n", []),
    html("<p>We waited &ampmdash; then left.</p>\n", []),
  ],

  // The passive check runs on paragraphs and list items only, so the
  // innermost block element decides.
  "block kinds": [
    ...["p", "div", "blockquote", "section", "li", "dt", "dd"].map((tag) =>
      html(
        `<${tag}>The value was cached.</${tag}>\n`,
        ["passive"],
        "--passive",
      ),
    ),
    ...["h1", "h2", "h3", "h4", "h5", "h6", "caption", "figcaption"].map(
      (tag) => html(`<${tag}>The value was cached</${tag}>\n`, [], "--passive"),
    ),
    html(
      "<details><summary>The value was cached</summary></details>\n",
      [],
      "--passive",
    ),
    ...["td", "th"].map((tag) =>
      html(
        `<table><tr><${tag}>The value was cached</${tag}></tr></table>\n`,
        [],
        "--passive",
      ),
    ),
    html(
      "<table><tr><td><p>The value was cached.</p></td></tr></table>\n",
      ["passive"],
      "--passive",
    ),
    html(
      "<table><tr><td><p>Intro.</p> The value was cached</td></tr></table>\n",
      [],
      "--passive",
    ),
    md(
      "| A | B |\n| --- | --- |\n| x | The value was cached |\n",
      [],
      "--passive",
    ),
    md("The value was cached.\n", ["passive"], "--passive"),
    md("# The value was cached\n", [], "--passive"),
    md("- The value was cached.\n", ["passive"], "--passive"),
    md("> The value was cached.\n", ["passive"], "--passive"),
  ],
};
