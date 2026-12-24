import * as fs from "node:fs";
import * as path from "node:path";
import { pathToFileURL } from "node:url";
import { CommandRunner } from "@dotfiles/platform";
import { Duration, Effect, Predicate, Random, Result, Schema } from "effect";
import { jsonText } from "@dotfiles/platform/json";
import { runScript, Stdio } from "../../lib/cli.ts";
import { decodeJson } from "../../lib/json.ts";
import {
  flagValue,
  numberValue,
  parseArgs,
  stringValue,
  usageError,
} from "../lib/page-argparse.ts";
import type { ParserSpec } from "../lib/page-argparse.ts";
import {
  field,
  pyFloat,
  pyG,
  pyJsonDumps,
  pyStr,
  tail,
  truthy,
} from "../lib/page-format.ts";
import { judgeFindings, stableName } from "../lib/page-compare.ts";
import type { Finding } from "../lib/page-compare.ts";
import { composeSheet, readPpm, writePng } from "../lib/page-image.ts";

export const DESCRIPTION = `Check a web page's layout at set widths with agent-browser, in a session of its own.

At each width it reports the page's scrollWidth against the viewport, elements that stick out past the viewport
outside a scrolling container, sideways scrollers that lack keyboard focusability (\`tabindex\`) or sit inside a
focusable \`role="region"\` wrapper instead of being focusable themselves, the containers that scroll sideways,
visible text below --min-text pixels, and elements matching --nowrap that wrap onto a second line. With --pdf it
also prints the page to PDF, counts its pages, and draws a contact sheet of them; with --shots it saves a
full-page screenshot per width. It closes its session when done. Exit status 1 means a problem was found, 3 that
agent-browser failed, or that the page did not load or answered with an error such as 404.

With --baseline it first measures the page as it was before a change, and marks each problem as new, worse or old.
Exit status 1 then means a new or worse problem. It pairs each problem with at most one of the baseline's, of the same
kind and at the same width, and calls one without a partner new. The pairs that share the tag, the first 40 characters
of text, and the id or classes go first, then those that share a written id and a text that differs only in its
numbers, then those that share a written id alone, then those that share the tag and text alone. A written id alone
pairs two different texts only when neither is still without a partner on the other page. When two elements trade
texts that differ in more than numbers, each is therefore compared with the one that had its text before.
An element without text is known by its label, its placeholder, or its id or classes instead, where any two parts that
hold a digit count as equal, so #chart1 and #map2 can pair, and so do the ids of React's useId.
An id counts as written when it is made of words of 3 letters or more, such as #row-edit. The exception is an r with
one or two letters up to v, such as run, ref or red, because React's numbers look the same. An id with such a word, or
any other, such as #item-3 or #radix-_r_c_, may be generated and pass from one element to another, so it never decides
on its own.
When the two sides of a pair differ or an id may be generated, the line ends with a note on the baseline's version:
look there whether it is the same element. Worse means a text more than 0.1 px smaller, a page that scrolls more than
1 px further sideways, or an element that reaches further to the right than before by more than a tenth of the
viewport's width or 40 px, whichever is less. When a change fixes one element and breaks another that looks the same
in these lines, the broken one counts as old.

Look at the contact sheet or one screenshot per revision instead of many separate captures.
`;

export const SPEC: ParserSpec = {
  prog: "page_check.mjs",
  description: DESCRIPTION,
  positionals: [{ name: "page", help: "a local HTML file or a URL" }],
  options: [
    {
      flag: "--widths",
      kind: "string",
      default: "390,1366",
      help: "comma-separated viewport widths in px",
    },
    { flag: "--height", kind: "int", default: 900 },
    {
      flag: "--min-text",
      kind: "float",
      default: 12,
      help: "smallest allowed text size in px",
    },
    {
      flag: "--nowrap",
      kind: "string",
      default: "",
      help: "CSS selector of labels that must stay on one line",
    },
    {
      flag: "--baseline",
      kind: "string",
      help: "the page before a change, as a local HTML file or a URL",
    },
    {
      flag: "--out",
      kind: "string",
      help: "folder for --pdf and --shots output",
    },
    {
      flag: "--pdf",
      kind: "flag",
      help: "print to PDF, count pages, and draw a contact sheet",
    },
    {
      flag: "--shots",
      kind: "flag",
      help: "save a full-page screenshot per width",
    },
  ],
};

export const MEASURE =
  String.raw`
(() => {
  const min = __MIN__, nowrap = __NOWRAP__, vw = window.innerWidth, doc = document.documentElement;
  const all = [...document.querySelectorAll('body *')];
  const name = el => el.tagName.toLowerCase() + (el.id ? '#' + el.id :
    el.classList.length ? '.' + [...el.classList].slice(0, 2).join('.') : '');
  const scrollers = all.filter(el => /(auto|scroll)/.test(getComputedStyle(el).overflowX)
    && el.scrollWidth > el.clientWidth + 1);
  const found = __COMPARE__ ? [] : undefined;
  const note = (kind, el, detail, measure = 0) => {
    const text = el.textContent.trim() || el.getAttribute('alt') || el.getAttribute('aria-label')
      || el.labels?.[0]?.textContent || el.getAttribute('placeholder') || '';
    found?.push({kind, tag: el.tagName.toLowerCase(), name: name(el), detail, measure,
      text: text.replace(/\s+/g, ' ').trim().slice(0, 40)});
    return detail;
  };
  const wide = [];
  for (const el of all) {
    const box = el.getBoundingClientRect();
    if (!box.width || box.right <= vw + 1 || scrollers.some(s => s !== el && s.contains(el))) continue;
    const detail = note('wide', el, ` +
  "`${name(el)} reaches ${Math.round(box.right)} px`" +
  String.raw`, Math.round(box.right));
    if (wide.length < 8) wide.push(detail);
  }
  const small = [];
  let smallCount = 0;
  for (const el of all) {
    if (![...el.childNodes].some(n => n.nodeType === 3 && n.textContent.trim())) continue;
    const style = getComputedStyle(el), size = parseFloat(style.fontSize);
    if (style.display === 'none' || style.visibility === 'hidden' || !el.getClientRects().length) continue;
    if (size < min) {
      smallCount += 1;
      const detail = note('small', el, ` +
  "`${name(el)} ${size}px: ${el.textContent.trim().slice(0, 40)}`" +
  String.raw`, size);
      if (small.length < 5) small.push(detail);
    }
  }
  const wrapped = [];
  if (nowrap) for (const el of document.querySelectorAll(nowrap)) {
    const style = getComputedStyle(el);
    const line = parseFloat(style.lineHeight) || parseFloat(style.fontSize) * 1.2;
    if (el.getClientRects().length > 1 || el.getBoundingClientRect().height > line * 1.5)
      wrapped.push(note('wraps', el, el.textContent.trim().slice(0, 40)));
  }
  const unfocusableScrollers = scrollers
    .filter(s => !s.hasAttribute('tabindex') || s.tabIndex < 0)
    .map(s => note('scroller', s, ` +
  "`${name(s)} ${s.scrollWidth}/${s.clientWidth}`" +
  String.raw`));
  const regionWrapsScroller = [...document.querySelectorAll('[role="region"]')]
    .filter(r => r.tabIndex >= 0 && !scrollers.includes(r) && scrollers.some(s => r.contains(s)))
    .map(r => {
      const child = scrollers.find(s => r.contains(s));
      return note('region', r, ` +
  "`${name(r)} wraps ${name(child)}`" +
  String.raw`);
    });
  return {innerWidth: vw, scrollWidth: doc.scrollWidth, height: doc.scrollHeight, wide, smallCount, small, wrapped,
          unfocusableScrollers, regionWrapsScroller, found, url: location.href,
          status: performance.getEntriesByType('navigation')[0]?.responseStatus,
          scrollers: scrollers.map(s => ` +
  "`${name(s)} ${s.scrollWidth}/${s.clientWidth}`" +
  String.raw`)};
})()
`;

export class PageCheckError extends Schema.TaggedError<
  PageCheckError,
  { readonly brand: unique symbol }
>()("PageCheckError", { message: Schema.String }) {}

const fail = (message: string) => Effect.fail(new PageCheckError({ message }));

// How the script names each kind of problem that belongs to one element.
const LABELS = {
  wide: "sticks out",
  small: "small text",
  wraps: "wraps",
  scroller: "scroller not keyboard-focusable (missing tabindex)",
  region: "focusable region wraps descendant scroller",
};

const decodeFound = Schema.decodeUnknownEffect(
  Schema.Array(
    Schema.Struct({
      kind: Schema.Literals(["wide", "small", "wraps", "scroller", "region"]),
      tag: Schema.String,
      name: Schema.String,
      text: Schema.String,
      detail: Schema.String,
      measure: Schema.Finite,
    }),
  ),
  { onExcessProperty: "error" },
);

// The problems of the page as a whole.
const pageFindings = (m: unknown, w: number): Array<Finding> => {
  const findings: Array<Finding> = [];
  const inner = field(m, "innerWidth");
  if (inner !== w) {
    const line = `viewport is ${pyStr(inner)} px, not ${String(w)}`;
    findings.push({
      kind: "viewport",
      key: "viewport",
      name: "",
      measure: 0,
      line,
      detail: line,
    });
  }
  const scrollWidth = field(m, "scrollWidth") ?? 0;
  const innerWidth = Predicate.hasProperty(m, "innerWidth") ? inner : w;
  if (
    Predicate.isNumber(scrollWidth) &&
    Predicate.isNumber(innerWidth) &&
    scrollWidth > innerWidth
  ) {
    const detail = `scrollWidth ${pyStr(scrollWidth)} px`;
    findings.push({
      kind: "scroll",
      key: "scroll",
      name: "",
      measure: scrollWidth,
      line: `page scrolls sideways: ${detail}`,
      detail,
    });
  }
  return findings;
};

// Every problem of a page measured for a comparison, where the lists of a plain check stop at 5 or 8 elements.
const allFindings = Effect.fnUntraced(function* (m: unknown, w: number) {
  const found = yield* decodeFound(field(m, "found")).pipe(
    Effect.mapError(
      (error) =>
        new PageCheckError({ message: `agent-browser eval: ${error.message}` }),
    ),
  );
  return [
    ...pageFindings(m, w),
    ...found.map(({ kind, tag, name, text, measure, ...rest }): Finding => {
      // A plain check prints wrapped labels without their element, and the other kinds but small text without theirs.
      const detail =
        kind === "wraps"
          ? `${name}: ${rest.detail}`
          : kind === "small" || text === ""
            ? rest.detail
            : `${rest.detail}: ${text}`;
      return {
        kind,
        key: jsonText([
          kind,
          tag,
          text,
          text === "" ? stableName(name.slice(tag.length)) : "",
        ]),
        name,
        measure,
        line: `${LABELS[kind]}: ${detail}`,
        detail,
      };
    }),
  ];
});

const strings = (value: unknown): ReadonlyArray<string> =>
  Array.isArray(value) ? value.map((item) => pyStr(item)) : [];

const sizeText = (m: unknown) =>
  `scrollWidth ${pyStr(field(m, "scrollWidth"))}, height ${pyStr(field(m, "height"))} px`;

interface Report {
  readonly problems: number; // those that make the exit status 1
  readonly summary: string;
  readonly lines: ReadonlyArray<string>;
}

const plainReport = (m: unknown, w: number, minText: number): Report => {
  const listed = (key: string, label: string) =>
    strings(field(m, key)).map((item) => `${label}: ${item}`);
  const lines = [
    ...pageFindings(m, w).map(({ line }) => line),
    ...listed("wide", LABELS.wide),
    ...(truthy(field(m, "smallCount"))
      ? [
          `${pyStr(field(m, "smallCount"))} text elements below ${pyG(minText)} px, such as ` +
            strings(field(m, "small")).join("; "),
        ]
      : []),
    ...listed("wrapped", LABELS.wraps),
    ...listed("unfocusableScrollers", LABELS.scroller),
    ...listed("regionWrapsScroller", LABELS.region),
  ];
  return {
    problems: lines.length,
    summary:
      lines.length === 0 ? "no problems" : `${String(lines.length)} problems`,
    lines,
  };
};

interface Measured {
  readonly m: unknown;
  readonly findings: ReadonlyArray<Finding>;
}

const LISTED = 8; // lines per kind of problem

const comparisonReport = (
  before: Measured,
  current: ReadonlyArray<Finding>,
  w: number,
): Report => {
  const judged = judgeFindings(before.findings, current, w);
  const byStatus = (["new", "worse", "old"] as const).map(
    (status) =>
      [status, judged.filter((problem) => problem.status === status)] as const,
  );
  const counts = byStatus.map(
    ([status, group]) => `${String(group.length)} ${status}`,
  );
  return {
    problems: judged.filter(({ status }) => status !== "old").length,
    summary: `${counts.join(", ")}; baseline: ${sizeText(before.m)}, ${String(before.findings.length)} problems`,
    lines: byStatus.flatMap(([status, problems]) =>
      [...Map.groupBy(problems, ({ kind }) => kind).values()].flatMap(
        (group) => {
          // The doubtful ones first, so that the cut hides the certain ones.
          const sorted = group.toSorted((a, b) => b.doubt - a.doubt);
          const hidden = sorted.slice(LISTED);
          const guesses = hidden.filter(({ doubt }) => doubt > 0).length;
          return [
            ...sorted.slice(0, LISTED).map(({ line }) => `${status}: ${line}`),
            ...(hidden.length > 0
              ? [
                  `${status}: ${String(hidden.length)} more like the last` +
                    (guesses > 0
                      ? `, ${String(guesses)} of them uncertain`
                      : ""),
                ]
              : []),
          ];
        },
      ),
    ),
  };
};

// An address without its query, which can hold a sign-in's tokens.
const place = (address: string) => {
  const { protocol, host, pathname } = new URL(address);
  return `${protocol}//${host}${pathname}`;
};

// Where the page ended up, when that isn't the address that was opened. agent-browser adds a missing scheme itself.
const redirected = (opened: string, m: unknown): string | undefined => {
  const final = pyStr(field(m, "url") ?? "");
  const same =
    !URL.canParse(final) ||
    final.startsWith("file:") ||
    [opened, `http://${opened}`, `https://${opened}`].some(
      (address) => URL.canParse(address) && place(address) === place(final),
    );
  return same ? undefined : place(final);
};

// What a reader has to know about the two addresses before trusting the comparison.
const addressNotes = (
  baseline: { readonly opened: string; readonly m: unknown },
  page: { readonly opened: string; readonly m: unknown },
) => {
  const moved = [
    ["baseline", redirected(baseline.opened, baseline.m)],
    ["page", redirected(page.opened, page.m)],
  ] as const;
  const final = field(page.m, "url");
  return [
    ...moved.flatMap(([side, address]) =>
      address === undefined ? [] : [`note: the ${side} ended at ${address}`],
    ),
    ...(final !== undefined && final === field(baseline.m, "url")
      ? [
          "note: the baseline and the page are the same address, so this compares the page with itself",
        ]
      : []),
  ];
};

// The command line as Python's subprocess wrote it in an error.
const commandText = (argv: ReadonlyArray<string>) =>
  `[${argv.map((part) => `'${part}'`).join(", ")}]`;

// One agent-browser command in the script's session, with its `data` or the reason it failed.
const browser = (session: string) =>
  Effect.fnUntraced(function* (args: ReadonlyArray<string>, stdin?: string) {
    const runner = yield* CommandRunner;
    const argv = ["agent-browser", "--session", session, "--json", ...args];
    const result = yield* runner.run({ cmd: argv, stdin }).pipe(
      Effect.mapError(
        (error) => new PageCheckError({ message: error.message }),
      ),
      Effect.timeoutOrElse({
        duration: Duration.seconds(120),
        orElse: () =>
          fail(`Command '${commandText(argv)}' timed out after 120 seconds`),
      }),
    );
    const data = yield* Effect.try({
      try: (): unknown => decodeJson(result.stdout),
      catch: () =>
        new PageCheckError({
          message: `agent-browser ${args[0] ?? ""}: ${tail(result.stdout + result.stderr, 400)}`,
        }),
    });
    if (!truthy(field(data, "success"))) {
      return yield* fail(
        `agent-browser ${args[0] ?? ""}: ${pyStr(field(data, "error"))}`,
      );
    }
    const inner = field(data, "data");
    return truthy(inner) ? inner : {};
  });

const run = (argv: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    const runner = yield* CommandRunner;
    return yield* runner
      .run({ cmd: argv })
      .pipe(
        Effect.mapError(
          (error) => new PageCheckError({ message: error.message }),
        ),
      );
  });

// The page's measurements at one viewport width.
const measureAt = Effect.fnUntraced(function* (
  ab: ReturnType<typeof browser>,
  w: number,
  height: number | undefined,
  script: string,
) {
  yield* ab(["set", "viewport", String(w), String(height)]);
  yield* ab(["reload"]);
  yield* ab(["wait", "--load", "load"]);
  const evaluated = field(yield* ab(["eval", "--stdin"], script), "result");
  const m = truthy(evaluated) ? evaluated : {};
  const status = field(m, "status");
  if (Predicate.isNumber(status) && status >= 400) {
    return yield* fail(`the page answered with the error ${String(status)}`);
  }
  if (pyStr(field(m, "url") ?? "").startsWith("chrome-error:")) {
    return yield* fail("the page did not load");
  }
  return m;
});

const newSession = Effect.map(
  Random.nextIntBetween(0, 0x1000000),
  (token) => `page-check-${token.toString(16).padStart(6, "0")}`,
);

const pageUrl = (page: string) =>
  fs.existsSync(page) ? pathToFileURL(fs.realpathSync(page)).href : page;

export const pageCount = (pdf: string) =>
  Effect.gen(function* () {
    if (Bun.which("pdfinfo") === null) {
      return null;
    }
    const info = yield* run(["pdfinfo", pdf]);
    const found = /^Pages:\s+(\d+)/m.exec(info.stdout);
    return found === null ? null : Number(found[1]);
  });

// Tiles the PDF's pages into one image; needs pdftoppm, and returns none without it.
export const contactSheet = (pdf: string, out: string) =>
  Effect.gen(function* () {
    if (Bun.which("pdftoppm") === null) {
      return null;
    }
    const prefix = path.join(out, "sheet-page");
    const argv = ["pdftoppm", "-r", "40", pdf, prefix];
    const done = yield* run(argv);
    if (done.exitCode !== 0) {
      return yield* fail(
        `Command '${commandText(argv)}' returned non-zero exit status ${String(done.exitCode)}.`,
      );
    }
    const pages = yield* Effect.try({
      try: () =>
        fs
          .readdirSync(out)
          .filter(
            (name) => name.startsWith("sheet-page") && name.endsWith(".ppm"),
          )
          .sort()
          .map((name) => path.join(out, name)),
      catch: (error) => new PageCheckError({ message: String(error) }),
    });
    if (pages.length === 0) {
      return null;
    }
    const sheet = path.join(out, "contact-sheet.png");
    // Bun.Image takes no AbortSignal, so the short encode runs to its end before a stop takes effect.
    yield* Effect.uninterruptible(
      Effect.tryPromise({
        try: async () => {
          const images = pages.map((page) => readPpm(fs.readFileSync(page)));
          const png = await writePng(composeSheet(images, 6, 8));
          for (const page of pages) {
            fs.unlinkSync(page);
          }
          fs.writeFileSync(sheet, png);
        },
        catch: (error) =>
          new PageCheckError({
            message: error instanceof Error ? error.message : String(error),
          }),
      }),
    );
    return sheet;
  });

// int() of one comma-separated width, as Python read it.
const width = (text: string) => {
  const plain = text.trim();
  return /^[+-]?\d+(?:_\d+)*$/.test(plain)
    ? Result.succeed(Number.parseInt(plain.replaceAll("_", ""), 10))
    : Result.fail(`invalid literal for int() with base 10: '${text}'`);
};

// Path(folder) / name, as Python printed it.
const inFolder = (folder: string, name: string) => {
  if (process.platform === "win32") {
    return path.win32.join(folder, name);
  }
  const parts = folder.split("/").filter((part) => part !== "" && part !== ".");
  const root = folder.startsWith("/") ? "/" : "";
  return root + [...parts, name].join("/");
};

export const main = (argv: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    const stdio = yield* Stdio;
    let parsed = parseArgs(SPEC, argv);
    if (
      parsed.kind === "parsed" &&
      (flagValue(parsed.values, "--pdf") ||
        flagValue(parsed.values, "--shots")) &&
      stringValue(parsed.values, "--out") === undefined
    ) {
      parsed = usageError(SPEC, "--pdf and --shots need --out");
    }
    if (parsed.kind === "exit") {
      yield* stdio.out(parsed.stdout);
      yield* stdio.err(parsed.stderr);
      return parsed.code;
    }
    const values = parsed.values;
    const page = stringValue(values, "page") ?? "";
    const out = stringValue(values, "--out");
    const pdf = flagValue(values, "--pdf");
    const shots = flagValue(values, "--shots");
    const height = numberValue(values, "--height");
    const minText = numberValue(values, "--min-text");
    const url = pageUrl(page);
    const baseline = stringValue(values, "--baseline");
    const widths: Array<number> = [];
    for (const part of (stringValue(values, "--widths") ?? "").split(",")) {
      if (part.trim() === "") {
        continue;
      }
      const parsedWidth = width(part);
      if (Result.isFailure(parsedWidth)) {
        yield* stdio.err(`page_check: ${parsedWidth.failure}\n`);
        return 1;
      }
      widths.push(parsedWidth.success);
    }
    // json.dumps of --min-text, a float such as 12.0 when given and the int 12 by default, and of the selector.
    const script = MEASURE.replace(
      "__MIN__",
      parsed.given.has("--min-text") && Number.isFinite(minText)
        ? pyFloat(minText)
        : pyJsonDumps(minText),
    )
      .replace("__COMPARE__", String(baseline !== undefined))
      .replace(
        "__NOWRAP__",
        pyJsonDumps(stringValue(values, "--nowrap") ?? ""),
      );
    // A session of its own, so that the page under test starts without the baseline's cookies and storage.
    const measureBaseline = Effect.fnUntraced(function* (baselineUrl: string) {
      const measured = new Map<number, Measured>();
      const ab = browser(yield* newSession);
      yield* Effect.gen(function* () {
        yield* ab(["open", baselineUrl]);
        for (const w of widths) {
          const m = yield* measureAt(ab, w, height, script);
          const findings = yield* allFindings(m, w);
          const viewport = findings.find(({ kind }) => kind === "viewport");
          if (viewport !== undefined) {
            return yield* fail(viewport.line);
          }
          measured.set(w, { m, findings });
        }
      }).pipe(
        Effect.ensuring(Effect.ignore(ab(["close"]))),
        Effect.mapError(
          ({ message }) =>
            new PageCheckError({ message: `baseline: ${message}` }),
        ),
      );
      return measured;
    });
    const ab = browser(yield* newSession);
    const check = Effect.fnUntraced(
      function* (before?: ReadonlyMap<number, Measured>) {
        let problems = 0;
        yield* ab(["open", url]);
        if (out !== undefined) {
          yield* Effect.try({
            try: () => fs.mkdirSync(out, { recursive: true }),
            catch: (error) => new PageCheckError({ message: String(error) }),
          });
        }
        for (const w of widths) {
          const m = yield* measureAt(ab, w, height, script);
          const earlier = before?.get(w);
          if (earlier !== undefined && w === widths[0]) {
            const notes = addressNotes(
              { opened: pageUrl(baseline ?? ""), m: earlier.m },
              { opened: url, m },
            );
            for (const note of notes) {
              yield* stdio.out(`${note}\n`);
            }
          }
          const report =
            earlier === undefined
              ? plainReport(m, w, minText)
              : comparisonReport(earlier, yield* allFindings(m, w), w);
          problems += report.problems;
          yield* stdio.out(
            `${String(w)} px: ${sizeText(m)}, ${report.summary}\n`,
          );
          for (const line of report.lines) {
            yield* stdio.out(`  ${line}\n`);
          }
          for (const scroller of strings(field(m, "scrollers") ?? [])) {
            yield* stdio.out(`  scrolls inside: ${scroller}\n`);
          }
          if (shots && out !== undefined) {
            const shot = inFolder(out, `width-${String(w)}.png`);
            yield* ab(["screenshot", "--full", shot]);
            yield* stdio.out(`  screenshot: ${shot}\n`);
          }
        }
        if (pdf && out !== undefined) {
          const file = inFolder(out, "page.pdf");
          yield* ab(["pdf", file]);
          const count = yield* pageCount(file);
          const sheet = yield* contactSheet(file, out);
          yield* stdio.out(
            `PDF: ${file}, ${count === null ? "unknown number of" : String(count)} pages` +
              (sheet === null
                ? ""
                : `, contact sheet ${inFolder(out, "contact-sheet.png")}`) +
              "\n",
          );
        }
        return problems > 0 ? 1 : 0;
      },
      Effect.ensuring(Effect.ignore(ab(["close"]))),
    );
    const outcome = yield* Effect.result(
      baseline === undefined
        ? check()
        : Effect.flatMap(measureBaseline(pageUrl(baseline)), check),
    );
    if (Result.isFailure(outcome)) {
      yield* stdio.err(`page_check stopped: ${outcome.failure.message}\n`);
      return 3;
    }
    return outcome.success;
  });

if (import.meta.main) {
  runScript(
    main(process.argv.slice(2)).pipe(Effect.provide(CommandRunner.layer)),
  );
}
