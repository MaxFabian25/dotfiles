import { afterEach, beforeEach, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import * as vm from "node:vm";
import { CommandRunner } from "@dotfiles/platform";
import type { CommandRequest } from "@dotfiles/platform";
import { Effect, Layer } from "effect";
import { recordingStdio } from "../src/lib/cli.ts";
import {
  composeSheet,
  readPpm,
  writePng,
} from "../src/browser-and-computer-use/lib/page-image.ts";
import {
  main,
  MEASURE,
} from "../src/browser-and-computer-use/scripts/page_check.ts";

const withPoppler =
  Bun.which("pdftoppm") === null || Bun.which("pdfinfo") === null
    ? test.skip
    : test;

// A PDF of pages filled with these colours and sizes in points, for pdftoppm to render.
const pdfOf = (pages: ReadonlyArray<{ w: number; h: number; rgb: string }>) => {
  const objects: Array<string> = [];
  const kids = pages
    .map((_, index) => `${String(3 + index * 2)} 0 R`)
    .join(" ");
  objects.push("<< /Type /Catalog /Pages 2 0 R >>");
  objects.push(
    `<< /Type /Pages /Kids [${kids}] /Count ${String(pages.length)} >>`,
  );
  for (const [index, page] of pages.entries()) {
    const content = `${page.rgb} rg 0 0 ${String(page.w)} ${String(page.h)} re f`;
    objects.push(
      `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${String(page.w)} ${String(page.h)}] /Contents ${String(4 + index * 2)} 0 R >>`,
    );
    objects.push(
      `<< /Length ${String(content.length)} >>\nstream\n${content}\nendstream`,
    );
  }
  let body = "%PDF-1.4\n";
  const offsets: Array<number> = [];
  objects.forEach((object, index) => {
    offsets.push(body.length);
    body += `${String(index + 1)} 0 obj\n${object}\nendobj\n`;
  });
  const xref = body.length;
  body += `xref\n0 ${String(objects.length + 1)}\n0000000000 65535 f \n`;
  for (const offset of offsets) {
    body += `${String(offset).padStart(10, "0")} 00000 n \n`;
  }
  body += `trailer\n<< /Size ${String(objects.length + 1)} /Root 1 0 R >>\nstartxref\n${String(xref)}\n%%EOF\n`;
  return body;
};

const CLEAN = {
  innerWidth: 390,
  scrollWidth: 390,
  height: 800,
  wide: [],
  smallCount: 0,
  small: [],
  wrapped: [],
  unfocusableScrollers: [],
  regionWrapsScroller: [],
  scrollers: ["div.table-wrap 640/350"],
};

let folder = "";

beforeEach(() => {
  folder = fs.mkdtempSync(path.join(os.tmpdir(), "page-check-"));
});

afterEach(() => {
  fs.rmSync(folder, { recursive: true, force: true });
});

const BASELINE = "https://main.example.test";

interface FakeOptions {
  readonly failing?: string;
  readonly pdf?: string;
  readonly baseline?: unknown; // what the page at BASELINE measures
}

// agent-browser, answering each command as it does with --json, and pdfinfo and pdftoppm for real.
const fakeBrowser = (result: unknown, options: FakeOptions = {}) => {
  const requests: Array<CommandRequest> = [];
  const opened = new Map<string | undefined, string | undefined>();
  const real = Effect.runSync(
    Effect.service(CommandRunner).pipe(Effect.provide(CommandRunner.layer)),
  );
  const layer = Layer.succeed(
    CommandRunner,
    CommandRunner.of({
      run: (request) => {
        if (request.cmd[0] !== "agent-browser") {
          return real.run(request);
        }
        requests.push(request);
        const command = request.cmd[4];
        if (command === options.failing) {
          return Effect.succeed({
            exitCode: 1,
            stdout: JSON.stringify({
              success: false,
              error: "Browser crashed",
            }),
            stderr: "",
          });
        }
        if (command === "pdf" && options.pdf !== undefined) {
          fs.writeFileSync(request.cmd[5] ?? "", options.pdf);
        }
        const session = request.cmd[2];
        if (command === "open") {
          opened.set(session, request.cmd[5]);
        }
        const answer =
          opened.get(session) === BASELINE ? options.baseline : result;
        const data = command === "eval" ? { result: answer } : null;
        return Effect.succeed({
          exitCode: 0,
          stdout: JSON.stringify({ success: true, data }),
          stderr: "",
        });
      },
    }),
  );
  return { layer, requests };
};

const check = (
  result: unknown,
  argv: ReadonlyArray<string> = ["--widths", "390", "https://example.test"],
  options: FakeOptions = {},
) => {
  const browser = fakeBrowser(result, options);
  const stdio = recordingStdio();
  return Effect.runPromise(
    main(argv).pipe(Effect.provide(Layer.merge(stdio.layer, browser.layer))),
  ).then((code) => ({
    code,
    out: stdio.text("out"),
    err: stdio.text("err"),
    commands: browser.requests.map((request) => request.cmd.slice(4)),
    requests: browser.requests,
  }));
};

// The cases the Python page_check passed, with its expected strings.
test("a clean page with a focusable scroller exits 0", async () => {
  const run = await check(CLEAN);
  expect(run.code).toBe(0);
  expect(run.out).toContain("no problems");
  expect(run.out).toContain("scrolls inside: div.table-wrap 640/350");
  expect(run.out).toBe(
    "390 px: scrollWidth 390, height 800 px, no problems\n  scrolls inside: div.table-wrap 640/350\n",
  );
});

test("an unfocusable sideways scroller is a problem", async () => {
  const run = await check({
    ...CLEAN,
    unfocusableScrollers: ["div.table-wrap 640/350"],
  });
  expect(run.code).toBe(1);
  expect(run.out).toContain("1 problems");
  expect(run.out).toContain(
    "scroller not keyboard-focusable (missing tabindex): div.table-wrap 640/350",
  );
});

test("a focusable region wrapping a descendant scroller is a problem", async () => {
  const run = await check({
    ...CLEAN,
    regionWrapsScroller: ["section#data wraps div.table-wrap"],
  });
  expect(run.code).toBe(1);
  expect(run.out).toContain("1 problems");
  expect(run.out).toContain(
    "focusable region wraps descendant scroller: section#data wraps div.table-wrap",
  );
});

test("the measure script checks tabindex and role region", () => {
  expect(MEASURE).toContain("unfocusableScrollers");
  expect(MEASURE).toContain("hasAttribute('tabindex')");
  expect(MEASURE).toContain('[role="region"]');
  expect(MEASURE).toContain("regionWrapsScroller");
});

// Beyond the Python tests: what the script sent and printed for each kind of problem.
test("lists every problem in the order the Python script did", async () => {
  const run = await check(
    {
      innerWidth: 400,
      scrollWidth: 512,
      height: 1200,
      wide: ["div.hero reaches 512 px"],
      smallCount: 7,
      small: ["span.note 10px: Fine print", "p 11px: More"],
      wrapped: ["Sign up now"],
      unfocusableScrollers: ["div.t 640/350"],
      regionWrapsScroller: ["section#d wraps div.t"],
      scrollers: ["div.t 640/350"],
    },
    [
      "--widths",
      "390",
      "--min-text",
      "12.5",
      "--nowrap",
      ".cta",
      "https://example.test",
    ],
  );
  expect(run.code).toBe(1);
  expect(run.out).toBe(
    [
      "390 px: scrollWidth 512, height 1200 px, 7 problems",
      "  viewport is 400 px, not 390",
      "  page scrolls sideways: scrollWidth 512 px",
      "  sticks out: div.hero reaches 512 px",
      "  7 text elements below 12.5 px, such as span.note 10px: Fine print; p 11px: More",
      "  wraps: Sign up now",
      "  scroller not keyboard-focusable (missing tabindex): div.t 640/350",
      "  focusable region wraps descendant scroller: section#d wraps div.t",
      "  scrolls inside: div.t 640/350",
      "",
    ].join("\n"),
  );
  const script =
    run.requests.find((request) => request.cmd[4] === "eval")?.stdin ?? "";
  expect(script).toContain('const min = 12.5, nowrap = ".cta", vw');
});

test("runs each width in one session and closes it", async () => {
  const run = await check(CLEAN, [
    "--widths",
    "390, 1366,",
    "--height",
    "700",
    "page.html",
  ]);
  expect(run.code).toBe(1); // 1366 is not the 390 the fake page reports
  expect(run.commands).toEqual([
    ["open", "page.html"],
    ["set", "viewport", "390", "700"],
    ["reload"],
    ["wait", "--load", "load"],
    ["eval", "--stdin"],
    ["set", "viewport", "1366", "700"],
    ["reload"],
    ["wait", "--load", "load"],
    ["eval", "--stdin"],
    ["close"],
  ]);
  const sessions = new Set(
    run.requests.map((request) => request.cmd.slice(0, 4).join(" ")),
  );
  expect(sessions.size).toBe(1);
  expect([...sessions][0]).toMatch(
    /^agent-browser --session page-check-[0-9a-f]{6} --json$/,
  );
  const script =
    run.requests.find((request) => request.cmd[4] === "eval")?.stdin ?? "";
  // argparse left the default an int and made a given --min-text a float, and json.dumps wrote each so.
  expect(script).toContain('const min = 12, nowrap = "", vw');
  const given = await check(CLEAN, ["--min-text", "12", "page.html"]);
  const sent =
    given.requests.find((request) => request.cmd[4] === "eval")?.stdin ?? "";
  expect(sent).toContain('const min = 12.0, nowrap = "", vw');
});

test("opens a local file by its file URL", async () => {
  const page = path.join(folder, "a page.html");
  fs.writeFileSync(page, "<p>x</p>");
  const run = await check(CLEAN, ["--widths", "390", page]);
  expect(run.commands[0]?.[0]).toBe("open");
  expect(run.commands[0]?.[1]).toMatch(/^file:\/\/\/.*\/a%20page\.html$/);
});

test("exits 3 and still closes its session when agent-browser fails", async () => {
  const run = await check(CLEAN, ["--widths", "390", "https://example.test"], {
    failing: "reload",
  });
  expect(run.code).toBe(3);
  expect(run.err).toBe(
    "page_check stopped: agent-browser reload: Browser crashed\n",
  );
  expect(run.commands.at(-1)).toEqual(["close"]);
});

test("needs --out for --pdf and --shots", async () => {
  for (const flag of ["--pdf", "--shots"]) {
    const run = await check(CLEAN, [flag, "https://example.test"]);
    expect(run.code).toBe(2);
    expect(run.err).toEndWith(
      "page_check.mjs: error: --pdf and --shots need --out\n",
    );
    expect(run.commands).toEqual([]);
  }
});

test("prints its options as Python's argparse did", async () => {
  // The help starts two spaces after the longest option, short of argparse's column 24.
  const run = await check(CLEAN, ["--help"]);
  expect(run.code).toBe(0);
  expect(run.out.slice(run.out.indexOf("options:\n"))).toBe(
    [
      "options:",
      "  -h, --help           show this help message and exit",
      "  --widths WIDTHS      comma-separated viewport widths in px",
      "  --height HEIGHT",
      "  --min-text MIN_TEXT  smallest allowed text size in px",
      "  --nowrap NOWRAP      CSS selector of labels that must stay on one line",
      "  --baseline BASELINE  the page before a change, as a local HTML file or a URL",
      "  --out OUT            folder for --pdf and --shots output",
      "  --pdf                print to PDF, count pages, and draw a contact sheet",
      "  --shots              save a full-page screenshot per width",
      "",
    ].join("\n"),
  );
});

// One problem element as the measure script reports it for a comparison.
const wraps = (text: string, name = "a.nav") => ({
  kind: "wraps",
  tag: "a",
  name,
  text,
  detail: text,
  severity: 0,
});
const small = (text: string, size: number, name = "p") => ({
  kind: "small",
  tag: "p",
  name,
  text,
  detail: `${name} ${String(size)}px: ${text}`,
  severity: -size,
});
const wide = (name: string, reach: number, text = "") => ({
  kind: "wide",
  tag: name.split(/[#.]/)[0],
  name,
  text,
  detail: `${name} reaches ${String(reach)} px`,
  severity: 0,
});

const compare = (
  before: ReadonlyArray<unknown>,
  now: ReadonlyArray<unknown>,
  sizes: { before?: object; now?: object } = {},
) =>
  check(
    { ...CLEAN, scrollers: [], ...sizes.now, found: now },
    ["--widths", "390", "--baseline", BASELINE, "https://branch.example.test"],
    { baseline: { ...CLEAN, scrollers: [], ...sizes.before, found: before } },
  );

test("a comparison counts a moved, renumbered or renamed element as the same problem", async () => {
  const run = await compare(
    [
      wide("div#chart-1", 500),
      wide("section.hero", 512, "Welcome"),
      small("Fine print", 10),
    ],
    [
      small("Fine print", 11, "p#note"),
      wide("section.banner", 700, "Welcome"),
      wide("div#chart-7", 640),
    ],
  );
  expect(run.out).toBe(
    [
      "390 px: scrollWidth 390, height 800 px, 0 new, 0 worse, 3 old; baseline: scrollWidth 390, height 800 px, 3 problems",
      "  old: small text: p#note 11px: Fine print",
      "  old: sticks out: section.banner reaches 700 px: Welcome",
      "  old: sticks out: div#chart-7 reaches 640 px",
      "",
    ].join("\n"),
  );
  expect(run.code).toBe(0);
});

test("a comparison shows a new problem of a kind the baseline has", async () => {
  // The same label once more, a label that was only small before, and another element without text.
  const run = await compare(
    [
      wraps("Sign up"),
      wraps("Old label"),
      { ...wraps("New label"), kind: "small" },
      wide("div#map", 500),
    ],
    [
      wraps("Sign up"),
      wraps("Sign up"),
      wraps("New label"),
      wide("div#chart", 500),
    ],
  );
  expect(run.code).toBe(1);
  expect(run.out).toBe(
    [
      "390 px: scrollWidth 390, height 800 px, 3 new, 0 worse, 1 old; baseline: scrollWidth 390, height 800 px, 4 problems",
      "  new: wraps: Sign up",
      "  new: wraps: New label",
      "  new: sticks out: div#chart reaches 500 px",
      "  old: wraps: Sign up",
      "",
    ].join("\n"),
  );
});

test("a comparison shows what got worse", async () => {
  const run = await compare(
    [small("Terms", 11), small("Terms", 9)],
    [small("Terms", 9), small("Terms", 10)],
    { before: { scrollWidth: 400 }, now: { scrollWidth: 900 } },
  );
  expect(run.code).toBe(1);
  expect(run.out).toContain("0 new, 2 worse, 1 old;");
  expect(run.out).toContain(
    "  worse: page scrolls sideways: scrollWidth 900 px\n  worse: small text: p 10px: Terms\n  old: small text: p 9px: Terms\n",
  );
  const reordered = await compare(
    [small("Terms", 9), small("Terms", 11)],
    [small("Terms", 11), small("Terms", 9)],
  );
  expect(reordered.out).toContain("0 new, 0 worse, 2 old;");
  const narrower = await compare([], [], {
    before: { scrollWidth: 900 },
    now: { scrollWidth: 400 },
  });
  expect(narrower.code).toBe(0);
  expect(narrower.out).toContain(
    "  old: page scrolls sideways: scrollWidth 400 px\n",
  );
});

test("the measure script reports every problem for a comparison", async () => {
  // Ten elements that stick out and hold small text, with the parts of the DOM that the script reads.
  const elements = Array.from({ length: 10 }, (_, n) => ({
    tagName: "P",
    id: "",
    classList: [],
    childNodes: [{ nodeType: 3, textContent: "x" }],
    textContent: ` Row\n  ${String(n)} `,
    scrollWidth: 0,
    clientWidth: 0,
    getBoundingClientRect: () => ({ width: 500, right: 500 }),
    getClientRects: () => [{}],
  }));
  const document = {
    documentElement: { scrollWidth: 500, scrollHeight: 800 },
    querySelectorAll: (selector: string) =>
      selector === "body *" ? elements : [],
  };
  const measured = async (argv: ReadonlyArray<string>) => {
    const run = await check(CLEAN, argv);
    const script =
      run.requests.find((request) => request.cmd[4] === "eval")?.stdin ?? "";
    const result: unknown = vm.runInNewContext(script, {
      document,
      window: { innerWidth: 390 },
      getComputedStyle: () => ({ overflowX: "visible", fontSize: "10px" }),
    });
    return result;
  };
  const listed = { smallCount: 10, wide: { length: 8 }, small: { length: 5 } };
  const plain = await measured(["page.html"]);
  expect(plain).toMatchObject({ ...listed, found: undefined });
  const compared = await measured(["--baseline", BASELINE, "page.html"]);
  expect(compared).toMatchObject({ ...listed, found: { length: 20 } });
  expect(compared).toHaveProperty("found.19", {
    kind: "small",
    tag: "p",
    name: "p",
    text: "Row 9",
    detail: "p 10px: Row\n  9",
    severity: -10,
  });
});

test("a comparison lists 8 problems of a kind and counts the rest", async () => {
  const many = Array.from({ length: 10 }, (_, n) =>
    small(`Row ${String(n)}`, 9),
  );
  const run = await compare([], [...many, wraps("Sign up")]);
  expect(run.out).toContain("11 new, 0 worse, 0 old;");
  expect(run.out).toEndWith(
    "  new: small text: p 9px: Row 7\n  new: 2 more like the last\n  new: wraps: Sign up\n",
  );
});

test("a comparison measures the baseline first, in a session of its own", async () => {
  const run = await compare([], []);
  expect(run.code).toBe(0);
  const visit = [
    ["set", "viewport", "390", "900"],
    ["reload"],
    ["wait", "--load", "load"],
    ["eval", "--stdin"],
    ["close"],
  ];
  expect(run.commands).toEqual([
    ["open", BASELINE],
    ...visit,
    ["open", "https://branch.example.test"],
    ...visit,
  ]);
  const sessions = run.requests.map((request) => request.cmd[2]);
  expect(new Set(sessions.slice(0, 6)).size).toBe(1);
  expect(new Set(sessions.slice(6)).size).toBe(1);
  expect(sessions[0]).not.toBe(sessions[6]);
});

test("a baseline that cannot be measured exits 3 and compares nothing", async () => {
  const runs = [
    {
      run: await compare([], [], { before: { innerWidth: 1366 } }),
      reason: "viewport is 1366 px, not 390",
    },
    {
      run: await check(CLEAN, ["--baseline", BASELINE, "page.html"], {
        failing: "open",
      }),
      reason: "agent-browser open: Browser crashed",
    },
    {
      run: await check(CLEAN, ["--baseline", BASELINE, "page.html"]),
      reason: "agent-browser eval: ",
    },
  ];
  for (const { run, reason } of runs) {
    expect(run.code).toBe(3);
    expect(run.out).toBe("");
    expect(run.err).toStartWith(`page_check stopped: baseline: ${reason}`);
    expect(run.commands.at(-1)).toEqual(["close"]);
  }
});

test("saves a screenshot per width", async () => {
  const out = path.join(folder, "out");
  const run = await check(CLEAN, [
    "--widths",
    "390",
    "--shots",
    "--out",
    out,
    "https://example.test",
  ]);
  const shot = path.join(out, "width-390.png");
  expect(run.commands).toContainEqual(["screenshot", "--full", shot]);
  expect(run.out).toContain(`  screenshot: ${shot}\n`);
  expect(fs.statSync(out).isDirectory()).toBe(true);
});

withPoppler(
  "counts the PDF's pages and draws their contact sheet",
  async () => {
    const out = path.join(folder, "out");
    const pdf = pdfOf([
      { w: 72, h: 144, rgb: "1 0 0" },
      { w: 144, h: 72, rgb: "0 0 1" },
    ]);
    const run = await check(
      CLEAN,
      ["--widths", "390", "--pdf", "--out", out, "https://example.test"],
      {
        pdf,
      },
    );
    expect(run.code).toBe(0);
    const sheet = path.join(out, "contact-sheet.png");
    expect(run.out).toEndWith(
      `PDF: ${path.join(out, "page.pdf")}, 2 pages, contact sheet ${sheet}\n`,
    );
    expect(fs.readdirSync(out).sort()).toEqual([
      "contact-sheet.png",
      "page.pdf",
    ]);
    // At 40 dpi a 72-point page is 40 pixels across, so two cells of 80 by 80 with 8 pixels round each.
    const metadata = await new Bun.Image(fs.readFileSync(sheet)).metadata();
    expect([metadata.width, metadata.height]).toEqual([
      2 * 80 + 3 * 8,
      80 + 2 * 8,
    ]);
  },
);

test("lays the pages out as the Pillow sheet did", async () => {
  const page = (width: number, height: number, value: number) => ({
    width,
    height,
    pixels: new Uint8Array(width * height * 3).fill(value),
  });
  const pages = [1, 2, 3, 4, 5, 6, 7].map((n) =>
    page(n === 7 ? 2 : 3, 2, n * 10),
  );
  const sheet = composeSheet(pages, 6, 8);
  expect([sheet.width, sheet.height]).toEqual([6 * 3 + 7 * 8, 2 * 2 + 3 * 8]);
  const at = (x: number, y: number) => sheet.pixels[(y * sheet.width + x) * 3];
  expect(at(0, 0)).toBe(255);
  expect(at(8, 8)).toBe(10);
  expect(at(8 + 11, 8)).toBe(20); // the second cell starts one cell and one gap further
  expect(at(8, 8 + 10)).toBe(70); // the seventh page starts the second row
  expect(at(8 + 2, 8 + 10)).toBe(255); // and is narrower than its cell
  const png = await writePng(sheet);
  const decoded = await new Bun.Image(png).metadata();
  expect([decoded.width, decoded.height]).toEqual([sheet.width, sheet.height]);
  const ppm = new Uint8Array([
    ...new TextEncoder().encode("P6\n# pdftoppm\n2 1\n255\n"),
    1,
    2,
    3,
    4,
    5,
    6,
  ]);
  expect(readPpm(ppm)).toEqual({
    width: 2,
    height: 1,
    pixels: new Uint8Array([1, 2, 3, 4, 5, 6]),
  });
});
