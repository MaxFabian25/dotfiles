import * as fs from "node:fs";
import * as path from "node:path";
import { pathToFileURL } from "node:url";
import { CommandRunner } from "@dotfiles/platform";
import { Duration, Effect, Predicate, Random, Result, Schema } from "effect";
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
import { composeSheet, readPpm, writePng } from "../lib/page-image.ts";

export const DESCRIPTION = `Check a web page's layout at set widths with agent-browser, in a session of its own.

At each width it reports the page's scrollWidth against the viewport, elements that stick out past the viewport
outside a scrolling container, sideways scrollers that lack keyboard focusability (\`tabindex\`) or sit inside a
focusable \`role="region"\` wrapper instead of being focusable themselves, the containers that scroll sideways,
visible text below --min-text pixels, and elements matching --nowrap that wrap onto a second line. With --pdf it
also prints the page to PDF, counts its pages, and draws a contact sheet of them; with --shots it saves a
full-page screenshot per width. It closes its session when done. Exit status 1 means a problem was found, 3 that
agent-browser failed.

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
  const wide = [];
  for (const el of all) {
    const box = el.getBoundingClientRect();
    if (!box.width || box.right <= vw + 1 || scrollers.some(s => s !== el && s.contains(el))) continue;
    if (wide.length < 8) wide.push(` +
  "`${name(el)} reaches ${Math.round(box.right)} px`" +
  String.raw`);
  }
  const small = [];
  let smallCount = 0;
  for (const el of all) {
    if (![...el.childNodes].some(n => n.nodeType === 3 && n.textContent.trim())) continue;
    const style = getComputedStyle(el), size = parseFloat(style.fontSize);
    if (style.display === 'none' || style.visibility === 'hidden' || !el.getClientRects().length) continue;
    if (size < min) {
      smallCount += 1;
      if (small.length < 5) small.push(` +
  "`${name(el)} ${size}px: ${el.textContent.trim().slice(0, 40)}`" +
  String.raw`);
    }
  }
  const wrapped = [];
  if (nowrap) for (const el of document.querySelectorAll(nowrap)) {
    const style = getComputedStyle(el);
    const line = parseFloat(style.lineHeight) || parseFloat(style.fontSize) * 1.2;
    if (el.getClientRects().length > 1 || el.getBoundingClientRect().height > line * 1.5)
      wrapped.push(el.textContent.trim().slice(0, 40));
  }
  const unfocusableScrollers = scrollers
    .filter(s => !s.hasAttribute('tabindex') || s.tabIndex < 0)
    .map(s => ` +
  "`${name(s)} ${s.scrollWidth}/${s.clientWidth}`" +
  String.raw`);
  const regionWrapsScroller = [...document.querySelectorAll('[role="region"]')]
    .filter(r => r.tabIndex >= 0 && !scrollers.includes(r) && scrollers.some(s => r.contains(s)))
    .map(r => {
      const child = scrollers.find(s => r.contains(s));
      return ` +
  "`${name(r)} wraps ${name(child)}`" +
  String.raw`;
    });
  return {innerWidth: vw, scrollWidth: doc.scrollWidth, height: doc.scrollHeight, wide, smallCount, small, wrapped,
          unfocusableScrollers, regionWrapsScroller,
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

const strings = (value: unknown): ReadonlyArray<string> =>
  Array.isArray(value) ? value.map((item) => pyStr(item)) : [];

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
    const url = fs.existsSync(page)
      ? pathToFileURL(fs.realpathSync(page)).href
      : page;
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
    ).replace("__NOWRAP__", pyJsonDumps(stringValue(values, "--nowrap") ?? ""));
    const token = yield* Random.nextIntBetween(0, 0x1000000);
    const session = `page-check-${token.toString(16).padStart(6, "0")}`;
    const ab = browser(session);
    const checked = Effect.gen(function* () {
      let problems = 0;
      yield* ab(["open", url]);
      if (out !== undefined) {
        yield* Effect.try({
          try: () => fs.mkdirSync(out, { recursive: true }),
          catch: (error) => new PageCheckError({ message: String(error) }),
        });
      }
      for (const w of widths) {
        yield* ab(["set", "viewport", String(w), String(height)]);
        yield* ab(["reload"]);
        yield* ab(["wait", "--load", "load"]);
        const evaluated = field(
          yield* ab(["eval", "--stdin"], script),
          "result",
        );
        const m = truthy(evaluated) ? evaluated : {};
        const get = (key: string) => field(m, key);
        const issues: Array<string> = [];
        if (get("innerWidth") !== w) {
          issues.push(
            `viewport is ${pyStr(get("innerWidth"))} px, not ${String(w)}`,
          );
        }
        const scrollWidth = get("scrollWidth") ?? 0;
        const innerWidth = Predicate.hasProperty(m, "innerWidth")
          ? get("innerWidth")
          : w;
        if (
          Predicate.isNumber(scrollWidth) &&
          Predicate.isNumber(innerWidth) &&
          scrollWidth > innerWidth
        ) {
          issues.push(
            `page scrolls sideways: scrollWidth ${pyStr(scrollWidth)} px`,
          );
        }
        issues.push(
          ...strings(get("wide") ?? []).map((item) => `sticks out: ${item}`),
        );
        if (truthy(get("smallCount"))) {
          issues.push(
            `${pyStr(get("smallCount"))} text elements below ${pyG(minText)} px, such as ` +
              strings(get("small") ?? []).join("; "),
          );
        }
        issues.push(
          ...strings(get("wrapped") ?? []).map((item) => `wraps: ${item}`),
        );
        issues.push(
          ...strings(get("unfocusableScrollers") ?? []).map(
            (item) =>
              `scroller not keyboard-focusable (missing tabindex): ${item}`,
          ),
        );
        issues.push(
          ...strings(get("regionWrapsScroller") ?? []).map(
            (item) => `focusable region wraps descendant scroller: ${item}`,
          ),
        );
        problems += issues.length;
        yield* stdio.out(
          `${String(w)} px: scrollWidth ${pyStr(get("scrollWidth"))}, height ${pyStr(get("height"))} px, ` +
            `${issues.length === 0 ? "no problems" : `${String(issues.length)} problems`}\n`,
        );
        for (const line of issues) {
          yield* stdio.out(`  ${line}\n`);
        }
        for (const scroller of strings(get("scrollers") ?? [])) {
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
    });
    const outcome = yield* Effect.result(checked).pipe(
      Effect.ensuring(Effect.ignore(ab(["close"]))),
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
