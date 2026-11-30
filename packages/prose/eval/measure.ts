// Measure each delivered HTML page in a browser at 390 px and 1366 px.
//
// Usage: measure.ts [--work DIR] [--map] [--out FILE] LABEL[/TASK]|FOLDER ...
// A FOLDER is a blinded task, judge/ROUND/TASK, or one lettered run in it.
// Reports the page's scroll width against the viewport and the smallest rendered text, both measured
// by the charts skill's page_width.mjs, with SVG text scaled by its screen transform (canvas text is
// not measured). With --map, also reports the region fills and outlines of the SVG with the most paths,
// blended over the map background, with contrast.
import * as fs from "node:fs";
import { Effect } from "effect";
import {
  Browser,
  FONTS,
  SMALL,
  atEachWidth,
  contrast,
  filesOf,
  io,
  listArg,
  lum,
  pages,
  parse,
  runCli,
  specs,
  stringArg,
  workDir,
  write,
} from "./harness.ts";
import type { Env } from "./harness.ts";
import {
  PyFloat,
  asUri,
  formatFixed,
  fromJs,
  isList,
  joinPath,
  normPath,
  numberOf,
  parsePyFloat,
  parsePyHex,
  pathParts,
  pyStr,
  resolvePath,
  roundHalfEven,
} from "./python-compat.ts";
import type { ParserSpec, Py, PyDict } from "./python-compat.ts";

const MAP = String.raw`
(() => {
  const svgs = [...document.querySelectorAll('svg')];
  if (!svgs.length) return JSON.stringify({error: 'no svg'});
  const svg = svgs.sort((a, b) => b.querySelectorAll('path').length - a.querySelectorAll('path').length)[0];
  const box = svg.getBoundingClientRect();
  let bg = null;
  for (const r of svg.querySelectorAll('rect')) {
    const b = r.getBoundingClientRect();
    const f = getComputedStyle(r).fill;
    if (b.width * b.height > 0.8 * box.width * box.height && f !== 'none') { bg = f; break; }
  }
  for (let el = svg; !bg && el; el = el.parentElement) {
    const c = getComputedStyle(el).backgroundColor;
    if (c && c !== 'transparent' && !c.endsWith(', 0)')) bg = c;
  }
  const scale = m => (m ? Math.hypot(m.a, m.b) : 1);
  const regions = [];
  for (const p of svg.querySelectorAll('path')) {
    const cs = getComputedStyle(p);
    if (cs.fill === 'none' || cs.display === 'none') continue;
    const b = p.getBoundingClientRect();
    if (b.width < 1 && b.height < 1) continue;
    const fixed = cs.vectorEffect === 'non-scaling-stroke';
    regions.push({fill: cs.fill, fo: +cs.fillOpacity * +cs.opacity, stroke: cs.stroke,
                  so: +cs.strokeOpacity * +cs.opacity,
                  sw: parseFloat(cs.strokeWidth) * (fixed ? 1 : scale(p.getScreenCTM()))});
  }
  return JSON.stringify({bg: bg || 'rgb(255, 255, 255)', regions});
})()
`;

const SPEC: ParserSpec = {
  prog: "measure.ts",
  description:
    "Measure each delivered HTML page in a browser at 390 px and 1366 px.",
  args: [
    { dest: "runs", nargs: "+", metavar: "LABEL[/TASK]|FOLDER" },
    {
      flag: "--map",
      dest: "map",
      nargs: "true",
      help: "also measure map fills and outlines",
    },
    { flag: "--out", dest: "out" },
    { flag: "--work", dest: "work" },
  ],
};

/** A value Python would index or call a method on, or a TypeError. */
const dictOf = (value: Py | undefined, what: string): PyDict => {
  if (value instanceof Map) return value;
  throw new TypeError(`${what} is not a JSON object`);
};

const field = (value: Py | undefined, key: string): Py => {
  const dict = dictOf(value, "the measurement");
  const got = dict.get(key);
  if (got === undefined) throw new TypeError(`no ${key} in the measurement`);
  return got;
};

const num = (value: Py | undefined, what: string): number => {
  const n = numberOf(value);
  if (n === undefined) throw new TypeError(`${what} is not a number`);
  return n;
};

/** The channels of a CSS rgb() or rgba() colour, or undefined for another colour. */
export const rgb = (css: Py | undefined): Array<number> | undefined => {
  if (typeof css !== "string") throw new TypeError("a colour is not a string");
  if (!css.startsWith("rgb")) return undefined;
  const points = Array.from(css);
  const open = points.indexOf("(");
  if (open === -1) throw new TypeError(`${css}: substring not found`);
  return points
    .slice(open + 1, -1)
    .join("")
    .replaceAll("/", ",")
    .split(",")
    .slice(0, 3)
    .map((x) => {
      const value = parsePyFloat(x);
      if (value === undefined) {
        throw new TypeError(`could not convert string to float: ${x}`);
      }
      return value;
    });
};

const blend = (
  c: ReadonlyArray<number>,
  alpha: number,
  bg: ReadonlyArray<number>,
): Array<number> =>
  c.slice(0, bg.length).map((a, i) => a * alpha + (bg[i] ?? 0) * (1 - alpha));

/** OKLab lightness. */
export const okL = (c: ReadonlyArray<number>): number => {
  const lin = c.map((x) =>
    x / 255 <= 0.04045 ? x / 255 / 12.92 : ((x / 255 + 0.055) / 1.055) ** 2.4,
  );
  const [r = 0, g = 0, b = 0] = lin;
  const l = 0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b;
  const m = 0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b;
  const s = 0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b;
  return (
    0.2104542553 * l ** (1 / 3) +
    0.793617785 * m ** (1 / 3) -
    0.004072032 * s ** (1 / 3)
  );
};

const hex2 = (x: number): string => {
  const n = roundHalfEven(x);
  const digits = Math.abs(n).toString(16);
  return n < 0 ? `-${digits}` : digits.padStart(2, "0");
};

export const hexed = (c: ReadonlyArray<number>): string =>
  `#${c.map(hex2).join("")}`;

const channels = (h: string): Array<number> =>
  [1, 3, 5].map((i) => {
    const value = parsePyHex(
      Array.from(h)
        .slice(i, i + 2)
        .join(""),
    );
    if (value === undefined) {
      throw new TypeError(`invalid literal for int() with base 16: ${h}`);
    }
    return value;
  });

/**
 * Background, fills lightest first with count and contrast, the three commonest outlines, and the
 * OKLab lightness span of the fills.
 */
export const mapCells = (d: PyDict): Array<string> => {
  const bg = rgb(d.get("bg"));
  if (bg === undefined) throw new TypeError("the map background is not rgb()");
  const list = d.get("regions");
  if (!isList(list)) throw new TypeError("regions is not a list");
  const fills = new Map<string, number>();
  for (const r of list) {
    const fill = rgb(field(r, "fill"));
    if (fill === undefined || fill.length === 0) continue;
    const h = hexed(blend(fill, num(field(r, "fo"), "fo"), bg));
    fills.set(h, (fills.get(h) ?? 0) + 1);
  }
  // Counter keys compare as Python tuples, so a width of 1 and one of 1.0 are one outline.
  const strokes = new Map<string, { h: string; w: Py; n: number }>();
  for (const r of list) {
    const stroke = rgb(field(r, "stroke"));
    if (stroke === undefined) continue;
    const sw = field(r, "sw");
    if (!(num(sw, "sw") > 0)) continue;
    const h = hexed(blend(stroke, num(field(r, "so"), "so"), bg));
    const w: Py =
      sw instanceof PyFloat ? new PyFloat(roundHalfEven(sw.value, 2)) : sw;
    const k = `${h} ${String(num(w, "sw"))}`;
    const seen = strokes.get(k);
    if (seen === undefined) strokes.set(k, { h, w, n: 1 });
    else seen.n += 1;
  }
  const asRgb = new Map<string, Array<number>>();
  for (const h of [
    ...fills.keys(),
    ...Array.from(strokes.values(), (s) => s.h),
  ]) {
    asRgb.set(h, channels(h));
  }
  const rgbOf = (h: string): Array<number> => asRgb.get(h) ?? [];
  const classes = [...fills.keys()].sort(
    (a, b) => -lum(rgbOf(a)) - -lum(rgbOf(b)),
  );
  const fillCells = classes
    .map(
      (h) =>
        `${h} ×${String(fills.get(h) ?? 0)} ${formatFixed(contrast(rgbOf(h), bg), 2)}`,
    )
    .join(", ");
  const strokeCells = [...strokes.values()]
    .sort((a, b) => b.n - a.n)
    .slice(0, 3)
    .map(
      (s) =>
        `${s.h} ${pyStr(s.w)}px ×${String(s.n)} ${formatFixed(contrast(rgbOf(s.h), bg), 2)}`,
    )
    .join(", ");
  const first = classes[0];
  const last = classes.at(-1);
  const span =
    first === undefined || last === undefined
      ? 0
      : okL(rgbOf(first)) - okL(rgbOf(last));
  return [hexed(bg), fillCells, strokeCells || "none", formatFixed(span, 2)];
};

/** Rows for the width, text and map tables. */
export const measurePage = (
  browser: Browser,
  page: string,
  withMap: boolean,
): readonly [Array<string>, Array<Array<string>>, Array<Array<string>>] => {
  const widths: Array<string> = [];
  const fits: Array<boolean> = [];
  const fonts: Array<Array<string>> = [];
  const maps: Array<Array<string>> = [];
  for (const measured of atEachWidth(browser, asUri(resolvePath(page)))) {
    const width = measured.width;
    widths.push(String(measured.scroll));
    fits.push(measured.fits);
    const f = dictOf(fromJs(browser.json(FONTS)), "the text measurement");
    const small = f.get("small");
    if (!isList(small)) throw new TypeError("small is not a list");
    const examples = small
      .slice(0, 3)
      .map((run: Py) => {
        if (!isList(run) || run.length !== 2) {
          throw new TypeError("a small text run is not a pair");
        }
        const [px = null, text = null] = run;
        return `${pyStr(px)}px ${pyStr(text)}`;
      })
      .join("; ");
    fonts.push([
      String(width),
      pyStr(field(f, "min")),
      `${String(small.length)}/${pyStr(field(f, "n"))}`,
      examples,
    ]);
    if (withMap) {
      const d = dictOf(fromJs(browser.json(MAP)), "the map measurement");
      maps.push(
        d.has("regions")
          ? [String(width), ...mapCells(d)]
          : [String(width), pyStr(d.get("error") ?? "?"), "", "", ""],
      );
    }
  }
  return [[...widths, fits.every(Boolean) ? "yes" : "no"], fonts, maps];
};

const table = (
  header: ReadonlyArray<string>,
  rows: ReadonlyArray<ReadonlyArray<string>>,
): string =>
  [
    `| ${header.join(" | ")} |`,
    `| ${header.map(() => "---").join(" | ")} |`,
    ...rows.map((r) => `| ${r.join(" | ")} |`),
  ].join("\n");

export const main = Effect.fn("measure")(function* (
  argv: ReadonlyArray<string>,
  env: Env,
) {
  const a = yield* parse(SPEC, argv, env);
  const work = workDir(stringArg(a, "work"), env);
  const withMap = a.get("map") === true;
  const widthRows: Array<Array<string>> = [];
  const fontRows: Array<Array<string>> = [];
  const mapRows: Array<Array<string>> = [];
  yield* Effect.acquireUseRelease(
    Effect.sync(() => new Browser("measure")),
    (browser) =>
      Effect.gen(function* () {
        for (const seatDir of specs(work, listArg(a, "runs"), env)) {
          const run = pathParts(seatDir).slice(-3).join("/");
          for (const rel of yield* pages(seatDir)) {
            const [widths, fonts, maps] = yield* io(() =>
              measurePage(browser, joinPath(filesOf(seatDir), rel), withMap),
            );
            widthRows.push([run, rel, ...widths]);
            fontRows.push(...fonts.map((r) => [run, rel, ...r]));
            mapRows.push(...maps.map((r) => [run, rel, ...r]));
            yield* write(
              `${run} ${rel}: scroll widths ${widths[0] ?? ""} and ${widths[1] ?? ""}\n`,
            );
          }
        }
      }),
    (browser) => io(() => browser.close()),
  );
  const sections = [
    "Scroll width of each page; it fits when it equals the viewport.",
    table(["Run", "Page", "390 px", "1366 px", "Fits"], widthRows),
    `Smallest rendered text, and how many text runs are below ${String(SMALL)} px.`,
    table(["Run", "Page", "Width", "Smallest", "Below", "Examples"], fontRows),
  ];
  if (withMap) {
    sections.push(
      "Map region fills, lightest first, with region count and contrast against the background, and the commonest outlines.",
      table(
        [
          "Run",
          "Page",
          "Width",
          "Background",
          "Fills",
          "Outlines",
          "OKLab L span",
        ],
        mapRows,
      ),
    );
  }
  const text = `${sections.join("\n\n")}\n`;
  const out = stringArg(a, "out");
  if (out !== undefined) {
    yield* io(() => fs.writeFileSync(normPath(out), text));
  }
  yield* write(text);
});

if (import.meta.main) await runCli(SPEC.prog, main);
