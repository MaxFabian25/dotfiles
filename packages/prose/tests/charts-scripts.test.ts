import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { Schema } from "effect";
import { PROSE_ROOT, RUNTIMES, SCRIPTS, runScript } from "./runtimes.ts";

const ContrastLine = Schema.Struct({
  fg: Schema.String,
  bg: Schema.String,
  ratio: Schema.Finite,
  text: Schema.Boolean,
  large_text_and_marks: Schema.Boolean,
  below_min: Schema.Boolean,
});
const decodeContrastLine = Schema.decodeUnknownSync(ContrastLine, {
  onExcessProperty: "error",
});

// A chart drawn 600 px wide, and a page whose 900 px table scrolls inside its own container, with a
// body tall enough to need a vertical scrollbar.
const WIDE_PAGE = `<!doctype html><meta name="viewport" content="width=device-width">
<body style="margin:0"><div style="width:600px;height:20px">Chart</div></body>`;
const FITTING_PAGE = `<!doctype html><meta name="viewport" content="width=device-width">
<body style="margin:0"><div style="overflow-x:auto"><table style="width:900px"><tr><td>Wide
table</td></tr></table></div><div style="height:3000px"></div></body>`;
// A note set at 10 px under a 16 px chart title, and the same page with the note at 12 px.
const SMALL_TEXT_PAGE = `<!doctype html><meta name="viewport" content="width=device-width">
<body style="margin:0"><h1 style="font-size:16px">Title</h1>
<p style="font-size:10px">Source note</p></body>`;
const TWELVE_PX_PAGE = SMALL_TEXT_PAGE.replace(
  "font-size:10px",
  "font-size:12px",
);

const hasBrowser = Bun.which("agent-browser") !== null;

describe.each(RUNTIMES)("contrast.mjs on $name", (runtime) => {
  const contrast = (...args: ReadonlyArray<string>) =>
    runScript(runtime, SCRIPTS.contrast, args);
  const ratio = (fg: string, bg: string): number => {
    const result = contrast("--json", fg, bg);
    expect(result.exitCode, result.stderr).toBe(0);
    const line: unknown = JSON.parse(result.stdout);
    return decodeContrastLine(line).ratio;
  };

  test("black on white is twenty-one", () => {
    expect(ratio("#000", "#fff")).toBeCloseTo(21, 3);
  });

  test("a borderline grey fails text without rounding up", () => {
    const result = contrast("#777777", "#ffffff");
    expect(result.stdout).toContain("4.47:1");
    expect(result.stdout).toContain("text 4.5 FAIL");
  });

  test("alpha is composited over the background", () => {
    expect(ratio("rgba(0,0,0,0.5)", "#fff")).toBeCloseTo(
      ratio("#808080", "#fff"),
      1,
    );
  });

  test("oklch white matches hex white", () => {
    expect(ratio("oklch(1 0 0)", "#000")).toBeCloseTo(21, 2);
  });

  test("--min sets the exit status", () => {
    expect(contrast("--min", "4.5", "#777", "#fff").exitCode).toBe(1);
    expect(contrast("--min", "3", "#777", "#fff").exitCode).toBe(0);
  });

  // Python's min(1.0, max(0.0, nan)) is 0, so a NaN alpha (a template's 0/0) draws nothing and the
  // pair fails --min. A NaN channel counts as 0 the same way.
  test.each(["rgb(0,0,0,nan)", "rgba(0,0,0,NaN)"])(
    "a NaN alpha in %s clamps to 0 and fails --min",
    (fg) => {
      expect(contrast("--min", "4.5", fg, "white").exitCode).toBe(1);
      const result = contrast("--json", "--min", "4.5", fg, "white");
      expect(result.exitCode).toBe(1);
      expect(result.stdout).toContain('"ratio": 1.0,');
      expect(decodeContrastLine(JSON.parse(result.stdout))).toMatchObject({
        ratio: 1,
        below_min: true,
      });
    },
  );

  test("a NaN channel clamps to 0", () => {
    expect(ratio("rgb(nan,nan,nan)", "white")).toBe(21);
  });

  // Python's contrast.py gave 3.99:1, as for rgb(255,0,0).
  test("a channel above 255 clamps to 255", () => {
    expect(contrast("rgb(300,0,0)", "#ffffff").stdout).toContain("3.99:1");
  });

  test("one background for several foregrounds", () => {
    const result = contrast("--bg", "#fff", "#595959", "#949494");
    expect(result.stdout.trimEnd().split("\n")).toHaveLength(2);
  });

  test("an unknown colour is an error", () => {
    expect(contrast("teal-ish", "#fff").exitCode).toBe(2);
  });
});

describe.each(RUNTIMES)("page_width.mjs on $name", (runtime) => {
  let folder = "";

  beforeEach(() => {
    folder = fs.mkdtempSync(path.join(os.tmpdir(), "prose-page-width-"));
  });

  afterEach(() => {
    fs.rmSync(folder, { recursive: true, force: true });
  });

  const measure = (html: string) => {
    const page = path.join(folder, "page.html");
    fs.writeFileSync(page, html, "utf8");
    return runScript(runtime, SCRIPTS.pageWidth, [page]);
  };

  test("a missing browser tool is named", () => {
    const result = runScript(runtime, SCRIPTS.pageWidth, ["page.html"], {
      env: { PATH: path.join(PROSE_ROOT, "no-such-bin") },
    });
    expect(result.exitCode).toBe(2);
    expect(result.stderr).toContain("agent-browser is not on PATH");
  });

  test.skipIf(process.platform === "win32")(
    "a width that the browser refuses is an error, and no page is measured at another one",
    () => {
      const page = path.join(folder, "page.html");
      fs.writeFileSync(page, FITTING_PAGE);
      // A browser that keeps its own width, at which every page fits.
      fs.writeFileSync(
        path.join(folder, "agent-browser"),
        `#!/bin/sh
case "$3" in
  set) echo "viewport refused" >&2; exit 1 ;;
  eval) echo '"{\\"scroll\\": 1280, \\"viewport\\": 1280, \\"small\\": [], \\"n\\": 1, \\"min\\": 16}"' ;;
esac
`,
        { mode: 0o755 },
      );
      const result = runScript(runtime, SCRIPTS.pageWidth, [page], {
        env: { PATH: folder },
      });
      expect(result.exitCode, result.stdout).toBe(2);
      expect(result.stderr).toContain(
        "could not set the width to 390 px: viewport refused",
      );
    },
  );

  test.skipIf(!hasBrowser)("a page wider than the phone fails", () => {
    const result = measure(WIDE_PAGE);
    expect(result.exitCode, result.stdout + result.stderr).toBe(1);
    const lines = result.stdout.split("\n");
    expect(lines[0]).toContain("at 390 px: scroll width 600 px, OVERFLOWS");
    expect(lines[1]).toContain("at 1366 px: scroll width 1366 px, fits");
  });

  test.skipIf(!hasBrowser)(
    "a table scrolling in its own container passes",
    () => {
      const result = measure(FITTING_PAGE);
      expect(result.exitCode, result.stdout + result.stderr).toBe(0);
      expect(result.stdout.split(", fits")).toHaveLength(3);
    },
  );

  test.skipIf(!hasBrowser)("text under twelve px fails and is listed", () => {
    const result = measure(SMALL_TEXT_PAGE);
    expect(result.exitCode, result.stdout + result.stderr).toBe(1);
    const lines = result.stdout.split("\n");
    expect(lines[0]).toContain(
      "at 390 px: scroll width 390 px, fits; smallest text 10 px, " +
        "1 of 2 text runs UNDER 12 px",
    );
    expect(
      lines.filter((line) => line === "  10 px: Source note"),
    ).toHaveLength(2);
  });

  test.skipIf(!hasBrowser)("text at twelve px passes", () => {
    const result = measure(TWELVE_PX_PAGE);
    expect(result.exitCode, result.stdout + result.stderr).toBe(0);
    expect(result.stdout.split("smallest text 12 px")).toHaveLength(3);
    expect(result.stdout).not.toContain("UNDER");
  });

  test.skipIf(!hasBrowser)("a page that fails to load is an error", () => {
    const result = runScript(runtime, SCRIPTS.pageWidth, [
      "http://127.0.0.1:9/",
    ]);
    expect(result.exitCode, result.stdout).toBe(2);
    expect(result.stderr).toContain("could not open it");
  });
});
