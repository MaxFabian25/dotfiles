// List colours below 3:1 that a delivery's code draws with, after any opacity on the same line.
//
// Usage: contrast-scan.ts FOLDER [FOLDER ...]
// Each FOLDER is a blinded delivery (judge/ROUND/TASK/<letter>). Scans files/ for hex colours in scripts,
// styles and markup, composites any alpha or opacity on the same line over the page background, and
// prints each colour below 3:1 with its file and line, so a reader can decide whether it is a mark the
// reader needs.
import * as fs from "node:fs";
import { Effect } from "effect";
import { contrast, io, runCli, write } from "./harness.ts";
import {
  floatRepr,
  formatFixedWidth,
  headPoints,
  joinPath,
  normPath,
  parsePyFloat,
  parsePyHex,
  pathName,
  pathParent,
  pathSuffix,
  pyRe,
  readTextIgnore,
  relativeTo,
  rglob,
  splitlines,
  strip,
} from "./python-compat.ts";

const SKIP: ReadonlySet<string> = new Set([
  ".venv",
  "node_modules",
  "__pycache__",
  "data",
  "_work",
  ".agents",
]);
const EXTS: ReadonlySet<string> = new Set([
  ".py",
  ".css",
  ".html",
  ".js",
  ".mjs",
  ".jsx",
  ".json",
]);
const HEX = pyRe("#([0-9a-fA-F]{6}|[0-9a-fA-F]{3})\\b");
const HEX_ALL = pyRe("#([0-9a-fA-F]{6}|[0-9a-fA-F]{3})\\b", "g");
const ALPHA = pyRe(
  "(?:alpha|opacity|fill-opacity|stroke-opacity|globalAlpha)\\s*[=:]\\s*[\\\"']?(0?\\.\\d+)",
);
const BG_HINT = pyRe(
  "background|facecolor|--bg|--surface|--page|--paper|bgcolor|fill: ?var\\(--(bg|surface)",
  "i",
);
const BG_LINE = pyRe(
  "(body|:root|html)\\b.*background|--bg\\s*:|--surface\\s*:|--page\\s*:",
);

export const rgb = (h: string): Array<number> => {
  const full = h.length === 6 ? h : Array.from(h, (c) => c + c).join("");
  return [0, 2, 4].map((i) => parsePyHex(full.slice(i, i + 2)) ?? 0);
};

const background = (files: ReadonlyArray<string>): Array<number> => {
  for (const f of files) {
    for (const line of splitlines(readTextIgnore(f))) {
      if (BG_LINE.test(line)) {
        const m = HEX.exec(line);
        if (m !== null) return rgb(m[1] ?? "");
      }
    }
  }
  return [255, 255, 255];
};

export interface Hit {
  readonly r: number;
  readonly file: string;
  readonly line: number;
  readonly hex: string;
  readonly alpha: number;
  readonly text: string;
}

export const scan = (folder: string): readonly [Array<number>, Array<Hit>] => {
  const root = joinPath(folder, "files");
  const files = rglob(root).filter((p) => {
    let stat: fs.Stats;
    try {
      stat = fs.statSync(p);
    } catch {
      return false;
    }
    return (
      stat.isFile() &&
      EXTS.has(pathSuffix(p)) &&
      !relativeTo(p, folder)
        .split("/")
        .some((part) => SKIP.has(part)) &&
      stat.size < 400_000
    );
  });
  const bg = background(files);
  const hits: Array<Hit> = [];
  for (const f of files) {
    splitlines(readTextIgnore(f)).forEach((line, index) => {
      if (BG_HINT.test(line)) return;
      const a = ALPHA.exec(line);
      const alpha = a === null ? 1 : (parsePyFloat(a[1] ?? "") ?? 1);
      for (const m of line.matchAll(HEX_ALL)) {
        const drawn = rgb(m[1] ?? "").map(
          (x, i) => alpha * x + (1 - alpha) * (bg[i] ?? 0),
        );
        const r = contrast(drawn, bg);
        if (r < 3) {
          hits.push({
            r,
            file: relativeTo(f, root),
            line: index + 1,
            hex: m[0],
            alpha,
            text: headPoints(strip(line), 110),
          });
        }
      }
    });
  }
  return [bg, hits];
};

export const main = Effect.fn("contrastScan")(function* (
  argv: ReadonlyArray<string>,
) {
  let status = 0;
  for (const arg of argv) {
    const folder = normPath(arg);
    if (!fs.existsSync(joinPath(folder, "files"))) {
      yield* write(
        `== ${pathName(pathParent(folder))}/${pathName(folder)}  no files folder, so nothing was checked\n`,
      );
      status = 1;
      continue;
    }
    const [bg, hits] = yield* io(() => scan(folder));
    const hex = bg.map((x) => x.toString(16).padStart(2, "0")).join("");
    let text = `== ${pathName(pathParent(folder))}/${pathName(folder)}  background #${hex}  ${String(hits.length)} occurrences below 3:1\n`;
    const seen = new Set<string>();
    for (const hit of [...hits].sort((x, y) => x.r - y.r)) {
      const key = `${hit.hex.toLowerCase()} ${String(hit.alpha)}`;
      if (seen.has(key)) continue;
      seen.add(key);
      const at = hit.alpha === 1 ? "" : ` @ ${floatRepr(hit.alpha)}`;
      text += `  ${formatFixedWidth(hit.r, 4, 2)}:1  ${hit.hex}${at}  ${hit.file}:${String(hit.line)}  ${hit.text}\n`;
    }
    yield* write(text);
  }
  return status;
});

if (import.meta.main) await runCli("contrast-scan.ts", main);
