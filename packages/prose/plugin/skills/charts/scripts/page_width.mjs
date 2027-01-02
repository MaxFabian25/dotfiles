#!/usr/bin/env node
// Check that web pages fit the phone and desktop test widths, with no text under 12 px.
//
// Usage: page_width.mjs PAGE [PAGE ...]
//
// PAGE is an HTML file or an http, https, or file URL. The script loads each page
// in agent-browser at 390 px and 1366 px wide and prints, for each width, the
// page's scroll width (document.documentElement.scrollWidth), whether it fits
// the viewport, and the smallest rendered text, followed by one indented line for
// each text run under 12 px. A wide table that scrolls inside its own container
// fits. SVG text counts at its computed font size times the scale from
// getScreenCTM(). Text drawn on a canvas is not measured.
//
// Exit status: 0 when every page fits at both widths and has no text under 12 px,
// 1 when any page overflows or has text under 12 px, and 2 when agent-browser is
// missing or a page cannot be loaded or measured.
//
// Runs on Node.js 22 or later and on Bun, with no dependencies.

import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { realpathSync, statSync } from "node:fs";
import { basename, delimiter, extname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const PROG = "page_width.mjs";
export const WIDTHS = [390, 1366];
export const TOOL = "agent-browser";
const MISSING =
  `${PROG}: agent-browser is not on PATH, so no page was measured. It loads ` +
  "each page in Chrome: install it the way this computer installs its tools, " +
  "run `agent-browser install`, then run this again.";
export const MEASURE =
  "JSON.stringify({scroll: document.documentElement.scrollWidth," +
  " viewport: document.documentElement.clientWidth})";
// Text runs smaller than this, in px as rendered, fail the charts skill's size rule.
export const SMALL = 12;
// The size of each visible text run, SVG text scaled by its screen transform, smallest first: the
// count, the smallest size, and each run under SMALL px (rounded to 0.1 px) with its first 40 characters.
export const FONTS = String.raw`
(() => {
  const out = [];
  const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
  let n;
  while ((n = walker.nextNode())) {
    const t = n.textContent.trim();
    const el = n.parentElement;
    if (!t || !el || el.closest('script,style,noscript,title')) continue;
    const cs = getComputedStyle(el);
    if (cs.display === 'none' || cs.visibility === 'hidden' || +cs.opacity === 0) continue;
    const r = el.getBoundingClientRect();
    if (r.width <= 2 || r.height <= 2) continue;
    let px = parseFloat(cs.fontSize);
    if (el instanceof SVGElement && el.getScreenCTM) {
      const m = el.getScreenCTM();
      if (m) px *= Math.hypot(m.a, m.b);
    }
    out.push([Math.round(px * 10) / 10, t.slice(0, 40)]);
  }
  out.sort((a, b) => a[0] - b[0]);
  return JSON.stringify({n: out.length, min: out.length ? out[0][0] : null,
                         small: out.filter(x => x[0] < 11.95)});
})()
`;

/** A page that could not be loaded or measured. */
export class PageError extends Error {}

/**
 * The full path of an executable on PATH, as Python's shutil.which finds it, or null.
 * @param {string} name
 * @returns {string | null}
 */
export const which = (name) => {
  const windows = process.platform === "win32";
  const extensions = windows
    ? [
        "",
        ...(process.env.PATHEXT || ".COM;.EXE;.BAT;.CMD")
          .split(";")
          .filter(Boolean),
      ]
    : [""];
  for (const folder of (process.env.PATH || "").split(delimiter)) {
    if (!folder) continue;
    for (const extension of extensions) {
      const candidate = join(folder, name + extension);
      try {
        const stats = statSync(candidate);
        if (stats.isFile() && (windows || (stats.mode & 0o111) !== 0))
          return candidate;
      } catch {
        // Not in this folder.
      }
    }
  }
  return null;
};

/**
 * The command line that runs TOOL with ARGS; Windows runs a .cmd shim through cmd.exe.
 * @param {string} tool
 * @param {ReadonlyArray<string>} args
 * @returns {[string, string[], boolean]}
 */
const commandLine = (tool, args) => {
  const extension = extname(tool).toLowerCase();
  if (
    process.platform === "win32" &&
    (extension === ".cmd" || extension === ".bat")
  ) {
    const quoted = [tool, ...args].map((arg) => `"${arg.replace(/"/g, '""')}"`);
    return [
      process.env.ComSpec || "cmd.exe",
      ["/d", "/s", "/c", `"${quoted.join(" ")}"`],
      true,
    ];
  }
  return [tool, [...args], false];
};

/** An agent-browser session of our own; call close() when done. */
export class Browser {
  /** @param {string} name */
  constructor(name) {
    /** @type {string} */
    this.session = `${name}-${randomBytes(3).toString("hex")}`;
    /** @type {string} */
    this.tool = which(TOOL) || TOOL;
  }

  /**
   * Run one agent-browser command in this session.
   * @param {ReadonlyArray<string>} args
   * @param {string} [stdin]
   * @returns {{ status: number, stdout: string, stderr: string }}
   */
  run(args, stdin) {
    const [command, argv, verbatim] = commandLine(this.tool, [
      "--session",
      this.session,
      ...args,
    ]);
    const result = spawnSync(command, argv, {
      input: stdin ?? "",
      encoding: "utf8",
      timeout: 120_000,
      windowsVerbatimArguments: verbatim,
      maxBuffer: 64 * 1024 * 1024,
    });
    if (result.error) {
      throw new PageError(
        `agent-browser ${args[0] ?? ""} failed: ${result.error.message}`,
      );
    }
    return {
      status: result.status ?? 1,
      stdout: result.stdout ?? "",
      stderr: result.stderr ?? "",
    };
  }

  /**
   * Run one command and return its trimmed standard output.
   * @param {...string} args
   * @returns {string}
   */
  call(...args) {
    return this.run(args).stdout.trim();
  }

  /**
   * Run one command, or throw PageError with agent-browser's reason.
   * @param {ReadonlyArray<string>} args
   * @param {string} problem
   * @returns {void}
   */
  must(args, problem) {
    const out = this.run(args);
    if (out.status) {
      const reason =
        (out.stdout + out.stderr).trim().split(/\r\n|\r|\n/)[0] || "no reason";
      throw new PageError(`${problem}: ${reason}`);
    }
  }

  /**
   * Load URL. A page that failed to load is never measured as the browser's error
   * page.
   * @param {string} url
   * @returns {void}
   */
  open(url) {
    this.must(["open", url], `${url}: agent-browser could not open it`);
  }

  /**
   * @param {number} width
   * @param {number} [waitMs]
   * @returns {void}
   */
  atWidth(width, waitMs = 1500) {
    this.must(
      ["set", "viewport", String(width), "900"],
      `agent-browser could not set the width to ${width} px`,
    );
    this.call("reload");
    this.call("wait", String(waitMs));
  }

  /**
   * Run a script that returns JSON.stringify(...) and parse its result.
   * @param {string} script
   * @returns {unknown}
   */
  json(script) {
    const lines = this.run(["eval", "--stdin"], script)
      .stdout.trim()
      .split(/\r\n|\r|\n/)
      .filter(Boolean);
    const last = lines.at(-1);
    if (last === undefined) return null;
    const inner = JSON.parse(last);
    if (typeof inner !== "string")
      throw new SyntaxError("agent-browser eval did not return a string");
    return JSON.parse(inner);
  }

  /** @returns {void} */
  close() {
    this.call("close");
  }
}

/**
 * @param {string} page
 * @returns {string}
 */
export const urlOf = (page) => {
  if (/^(?:https?|file):\/\//i.test(page)) return page;
  let isFile = false;
  try {
    isFile = statSync(page).isFile();
  } catch {
    isFile = false;
  }
  if (!isFile) throw new PageError(`${page}: no such file`);
  return pathToFileURL(resolve(page)).href;
};

/**
 * @typedef {{ width: number, scroll: number, viewport: number, fits: boolean }} Width
 * One page at one test width: the scroll width against the viewport's.
 */

/**
 * Open URL and set each test width in turn, yielding its measurement while the
 * page is at that width.
 * @param {Browser} browser
 * @param {string} url
 * @returns {Generator<Width, void, unknown>}
 */
export function* atEachWidth(browser, url) {
  browser.open(url);
  for (const width of WIDTHS) {
    browser.atWidth(width);
    /** @type {Width} */
    let result;
    try {
      const measured =
        /** @type {Record<string, unknown> | null} */ (browser.json(MEASURE)) ??
        {};
      if (!("scroll" in measured) || !("viewport" in measured))
        throw new SyntaxError("missing");
      const scroll = Math.trunc(Number(measured.scroll));
      const viewport = Math.trunc(Number(measured.viewport));
      if (!Number.isFinite(scroll) || !Number.isFinite(viewport))
        throw new SyntaxError("not a number");
      result = { width, scroll, viewport, fits: scroll <= viewport };
    } catch (error) {
      if (error instanceof PageError) throw error;
      throw new PageError(`${url}: agent-browser could not measure it`);
    }
    yield result;
  }
}

/**
 * @typedef {{ n: number, min: number | null, small: Array<[number, string]> }} TextSizes
 */

/**
 * The FONTS measurement of the page at its current width.
 * @param {Browser} browser
 * @param {string} url
 * @returns {TextSizes}
 */
export const textSizes = (browser, url) => {
  let sizes;
  try {
    sizes = browser.json(FONTS);
  } catch (error) {
    if (error instanceof PageError) throw error;
    sizes = null;
  }
  if (
    sizes === null ||
    typeof sizes !== "object" ||
    Array.isArray(sizes) ||
    !("small" in sizes)
  ) {
    throw new PageError(`${url}: agent-browser could not measure its text`);
  }
  return /** @type {TextSizes} */ (sizes);
};

/** A number as Python's format(value, "g") writes it. */
const formatG = (value) => {
  if (value === 0) return "0";
  const [mantissa, exponentText] = value.toExponential(5).split("e");
  const exponent = Number(exponentText);
  const trim = (digits) =>
    digits.includes(".") ? digits.replace(/\.?0+$/, "") : digits;
  if (exponent >= -4 && exponent < 6) return trim(value.toFixed(5 - exponent));
  return `${trim(mantissa)}e${exponent < 0 ? "-" : "+"}${String(Math.abs(exponent)).padStart(2, "0")}`;
};

const USAGE = `usage: ${PROG} [-h] PAGE [PAGE ...]`;

/**
 * @param {ReadonlyArray<string>} argv
 * @returns {number}
 */
export const main = (argv) => {
  const pages = [];
  let onlyPositional = false;
  for (const arg of argv) {
    if (!onlyPositional && arg === "--") {
      onlyPositional = true;
    } else if (
      !onlyPositional &&
      (arg === "-h" ||
        (arg.startsWith("--") && "--help".startsWith(arg) && arg.length > 2))
    ) {
      process.stdout.write(
        `${USAGE}\n\nCheck that web pages fit 390 px and 1366 px wide viewports, with no text under 12 px.\n`,
      );
      return 0;
    } else if (!onlyPositional && arg.startsWith("-") && arg !== "-") {
      process.stderr.write(
        `${USAGE}\n${PROG}: error: unrecognized arguments: ${arg}\n`,
      );
      return 2;
    } else {
      pages.push(arg);
    }
  }
  if (pages.length === 0) {
    process.stderr.write(
      `${USAGE}\n${PROG}: error: the following arguments are required: PAGE\n`,
    );
    return 2;
  }
  if (which(TOOL) === null) {
    process.stderr.write(`${MISSING}\n`);
    return 2;
  }
  let failed = false;
  const browser = new Browser("page-width");
  try {
    for (const page of pages) {
      const url = urlOf(page);
      for (const result of atEachWidth(browser, url)) {
        let verdict;
        if (result.fits) {
          verdict = "fits";
        } else {
          failed = true;
          verdict = `OVERFLOWS the ${result.viewport} px viewport by ${result.scroll - result.viewport} px`;
        }
        const sizes = textSizes(browser, url);
        let text =
          sizes.min === null
            ? "no text measured"
            : `smallest text ${formatG(sizes.min)} px`;
        if (sizes.small.length) {
          failed = true;
          text += `, ${sizes.small.length} of ${sizes.n} text runs UNDER ${SMALL} px`;
        }
        process.stdout.write(
          `${page} at ${result.width} px: scroll width ${result.scroll} px, ${verdict}; ${text}\n`,
        );
        for (const [px, words] of sizes.small) {
          process.stdout.write(`  ${formatG(px)} px: ${words}\n`);
        }
      }
    }
  } catch (error) {
    if (error instanceof PageError) {
      process.stderr.write(`${PROG}: ${error.message}\n`);
      return 2;
    }
    throw error;
  } finally {
    try {
      browser.close();
    } catch {
      // The session is already gone.
    }
  }
  return failed ? 1 : 0;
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

if (invokedDirectly()) process.exitCode = main(process.argv.slice(2));
