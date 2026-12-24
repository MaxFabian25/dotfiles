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
  measure: 0,
});
const small = (text: string, size: number, name = "p") => ({
  kind: "small",
  tag: name.split(/[#.]/)[0],
  name,
  text,
  detail: `${name} ${String(size)}px: ${text}`,
  measure: size,
});
const wide = (name: string, reach: number, text = "") => ({
  kind: "wide",
  tag: name.split(/[#.]/)[0],
  name,
  text,
  detail: `${name} reaches ${String(reach)} px`,
  measure: reach,
});

const compare = (
  before: ReadonlyArray<unknown>,
  now: ReadonlyArray<unknown>,
  sizes: { before?: object; now?: object; width?: number } = {},
) => {
  const width = sizes.width ?? 390;
  const page = {
    ...CLEAN,
    innerWidth: width,
    scrollWidth: width,
    scrollers: [],
  };
  return check(
    { ...page, ...sizes.now, found: now },
    [
      "--widths",
      String(width),
      "--baseline",
      BASELINE,
      "https://branch.example.test",
    ],
    { baseline: { ...page, ...sizes.before, found: before } },
  );
};

test("a comparison counts a moved, renumbered or renamed element as the same problem", async () => {
  const run = await compare(
    [
      wide("div#chart-1", 500),
      wide("section.hero", 512, "Welcome"),
      small("Fine print", 10),
    ],
    [
      small("Fine print", 11, "p#note"),
      wide("section.banner", 530, "Welcome"),
      wide("div#chart-7", 500),
    ],
  );
  expect(run.out).toBe(
    [
      "390 px: scrollWidth 390, height 800 px, 0 new, 0 worse, 3 old; baseline: scrollWidth 390, height 800 px, 3 problems",
      "  old: small text: p#note 11px: Fine print (baseline: p 10px: Fine print)",
      "  old: sticks out: section.banner reaches 530 px: Welcome (baseline: section.hero reaches 512 px: Welcome)",
      "  old: sticks out: div#chart-7 reaches 500 px (baseline: div#chart-1 reaches 500 px)",
      "",
    ].join("\n"),
  );
  expect(run.code).toBe(0);
});

test("a comparison shows a new problem of a kind the baseline has", async () => {
  // The same label once more, one that was only small before, one on another tag, and another element without text.
  const run = await compare(
    [
      small("Price", 10, "p"),
      wraps("Sign up"),
      wraps("Old label"),
      { ...wraps("New label"), kind: "small" },
      wide("div#map", 500),
    ],
    [
      small("Price", 10, "td"),
      wraps("Sign up"),
      wraps("Sign up"),
      wraps("New label"),
      wide("div#chart", 500),
    ],
  );
  expect(run.code).toBe(1);
  expect(run.out).toBe(
    [
      "390 px: scrollWidth 390, height 800 px, 4 new, 0 worse, 1 old; baseline: scrollWidth 390, height 800 px, 5 problems",
      "  new: small text: td 10px: Price",
      "  new: wraps: a.nav: Sign up",
      "  new: wraps: a.nav: New label",
      "  new: sticks out: div#chart reaches 500 px",
      "  old: wraps: a.nav: Sign up",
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
    [
      "  worse: page scrolls sideways: scrollWidth 900 px (baseline: scrollWidth 400 px)",
      "  worse: small text: p 10px: Terms (baseline: p 11px: Terms)",
      "  old: small text: p 9px: Terms\n",
    ].join("\n"),
  );
  const narrower = await compare([], [], {
    before: { scrollWidth: 900 },
    now: { scrollWidth: 400 },
  });
  expect(narrower.code).toBe(0);
  expect(narrower.out).toContain(
    "  old: page scrolls sideways: scrollWidth 400 px (baseline: scrollWidth 900 px)\n",
  );
});

test("an element added beside an old one with the same label is the new one", async () => {
  const button = await compare(
    [wide("button#row-edit", 420, "Edit")],
    [
      wide("button#toolbar-edit", 1000, "Edit"),
      wide("button#row-edit", 420, "Edit"),
    ],
  );
  expect(button.out).toContain(
    "  new: sticks out: button#toolbar-edit reaches 1000 px: Edit\n  old: sticks out: button#row-edit reaches 420 px: Edit\n",
  );
  const card = small("Read more", 10, "a.card-link");
  const footer = small("Read more", 10, "a.footer-link");
  for (const now of [
    [card, footer],
    [footer, card],
  ]) {
    const link = await compare([footer], now);
    expect(link.out).toContain(
      "  new: small text: a.card-link 10px: Read more\n  old: small text: a.footer-link 10px: Read more\n",
    );
  }
  // The same class, where the old button may have moved a little too.
  for (const [added, kept] of [
    [1000, 420],
    [1000, 425],
    [400, 421],
  ] as const) {
    const pair = [
      wide("button.edit", added, "Edit"),
      wide("button.edit", kept, "Edit"),
    ];
    for (const now of [pair, pair.toReversed()]) {
      const position = await compare([wide("button.edit", 420, "Edit")], now);
      expect(position.out).toContain(
        `  new: sticks out: button.edit reaches ${String(added)} px: Edit\n`,
      );
      expect(position.out).toContain(
        `  old: sticks out: button.edit reaches ${String(kept)} px: Edit`,
      );
    }
  }
  const scroller = (size: string) => ({
    ...wide("div.t", 0, "Prices"),
    kind: "scroller",
    detail: `div.t ${size}`,
  });
  const sized = await compare(
    [scroller("600/200")],
    [scroller("600/200"), scroller("900/200")],
  );
  expect(sized.out).toContain(
    "div.t 900/200: Prices\n  old: scroller not keyboard-focusable (missing tabindex): div.t 600/200: Prices\n",
  );
});

test("a guess never takes the partner of a certain match", async () => {
  // The added button stands first and closest to both old ones, and one of those moved.
  const run = await compare(
    [
      wide("button.save", 500, "Edit"),
      wide("button.row", 420, "Edit"),
      wide("button.gone", 900, "Edit"),
    ],
    [
      wide("button.added", 420, "Edit"),
      wide("button.row", 440, "Edit"),
      wide("button.save", 500, "Edit"),
    ],
  );
  expect(run.out).toContain("0 new, 0 worse, 3 old;");
  expect(run.out).toEndWith(
    [
      "  old: sticks out: button.added reaches 420 px: Edit (baseline: button.gone reaches 900 px: Edit)",
      "  old: sticks out: button.row reaches 440 px: Edit (baseline: button.row reaches 420 px: Edit)",
      "  old: sticks out: button.save reaches 500 px: Edit\n",
    ].join("\n"),
  );
});

// An id that each library generates, and the one it gives the next element, read from the libraries' sources.
const GENERATED_IDS: ReadonlyArray<readonly [string, string, string]> = [
  ["React 18 and 19.0", ":rb:", ":rc:"],
  ["React 18, with a digit", ":r9:", ":ra:"],
  ["React 18, from the server", ":Rbmla:", ":Rcmla:"],
  ["React 18, a component's second id", ":RbmH1:", ":RcmH1:"],
  ["React 18, with an app's prefix", ":apprb:", ":apprc:"],
  ["React 19.1", "«rb»", "«rc»"],
  ["React 19.1, from the server", "«Rbmla»", "«Rcmla»"],
  ["React 19.1, with an app's prefix", "«apprb»", "«apprc»"],
  ["React 19.2", "_r_b_", "_r_c_"],
  ["React 19.2, with a digit", "_r_9_", "_r_a_"],
  ["React 19.2, from the server", "_R_bm_", "_R_cm_"],
  ["React 19.2, with an app's prefix", "_appr_b_", "_appr_c_"],
  ["React 19.2, with a prefix of words", "_my_app_r_b_", "_my_app_r_c_"],
  ["React 18, colons taken out", "chart-rb", "chart-rc"],
  ["React 18, colons taken out, later", "chart-rab", "chart-rac"],
  ["Radix on React 17", "radix-9", "radix-10"],
  ["Radix on React 18", "radix-:rb:", "radix-:rc:"],
  ["Radix on React 19.2", "radix-_r_b_", "radix-_r_c_"],
  ["Radix tabs", "radix-_r_b_-trigger-home", "radix-_r_c_-trigger-home"],
  ["Base UI", "base-ui-_r_b_", "base-ui-_r_c_"],
  ["Headless UI", "headlessui-menu-button-:rb:", "headlessui-menu-button-:rc:"],
  [
    "Headless UI on React 19.2",
    "headlessui-menu-button-_r_b_",
    "headlessui-menu-button-_r_c_",
  ],
  ["Headless UI for Vue", "headlessui-tabs-tab-v-0", "headlessui-tabs-tab-v-1"],
  ["MUI on React 17", "mui-9", "mui-10"],
  ["MUI labels", "_r_b_-label", "_r_c_-label"],
  ["Vue", "v-9", "v-10"],
  ["Vue, under an async component", "v-0-9", "v-0-10"],
  ["Vue, with an app's prefix", "app-9", "app-10"],
  ["Svelte", "c9", "c10"],
  ["Svelte, from the server", "app-s9", "app-s10"],
  ["Angular", "mat-input-9", "mat-input-10"],
];

test.each(GENERATED_IDS)(
  "a generated id passes on without hiding a problem: %s",
  async (_library, first, next) => {
    // The added button takes over the old one's id, so only the text can tell them apart.
    const button = await compare(
      [small("Edit", 10, `button#${first}`)],
      [
        small("Filter", 10, `button#${first}`),
        small("Edit", 10, `button#${next}`),
      ],
    );
    expect(button.out).toEndWith(
      `  new: small text: button#${first} 10px: Filter\n  old: small text: button#${next} 10px: Edit (baseline: button#${first} 10px: Edit)\n`,
    );
    const replaced = await compare(
      [small("Edit", 10, `button#${first}`)],
      [small("Filter", 10, `button#${first}`)],
    );
    expect(replaced.code).toBe(1);
    // With one text for both, how far they reach tells more than the id.
    const alike = await compare(
      [wide(`button#${first}`, 420, "Edit")],
      [
        wide(`button#${first}`, 1000, "Edit"),
        wide(`button#${next}`, 420, "Edit"),
      ],
    );
    expect(alike.out).toContain(
      `  new: sticks out: button#${first} reaches 1000 px: Edit (the baseline has 1 alike, and the id looks generated)\n`,
    );
    // A field without text whose number moved on is still the old one.
    const field = await compare(
      [wide(`input#${first}`, 440)],
      [wide(`input#${next}`, 440)],
    );
    expect(field.out).toEndWith(
      `  old: sticks out: input#${next} reaches 440 px (baseline: input#${first} reaches 440 px)\n`,
    );
    expect(field.code).toBe(0);
    // The same line can still be another element.
    const same = [wide(`input#${first}`, 440)];
    const unchanged = await compare(same, same);
    expect(unchanged.out).toEndWith(
      `  old: sticks out: input#${first} reaches 440 px (baseline: the same, but the id looks generated)\n`,
    );
  },
);

test("only an id made of plain words counts as written", async () => {
  const noted = async (id: string) => {
    const same = [wide(`div#${id}`, 440)];
    return (await compare(same, same)).out.includes("looks generated");
  };
  for (const id of ["main", "row-edit", "toolbarEdit", "site_header"]) {
    expect([id, await noted(id)]).toEqual([id, false]);
  }
  for (const id of [
    "x",
    "tab-a",
    "go",
    "tab-ab",
    "run",
    "ref",
    "badge-red",
    "item-3",
    "menu:content",
    "-main",
    "main--nav",
  ]) {
    expect([id, await noted(id)]).toEqual([id, true]);
  }
});

test("a written id pairs two texts only when neither is open on the other page", async () => {
  const container = await compare(
    [wide("main#content", 800, "Welcome")],
    [wide("main#content", 800, "Beta Welcome")],
  );
  expect(container.code).toBe(0);
  expect(container.out).toContain(
    "  old: sticks out: main#content reaches 800 px: Beta Welcome (baseline: main#content reaches 800 px: Welcome)\n",
  );
  // Two elements that trade their texts are compared by text.
  const traded = await compare(
    [wide("main#content", 500, "Welcome"), wide("main#aside", 500, "Beta")],
    [wide("main#aside", 500, "Welcome"), wide("main#content", 500, "Beta")],
  );
  expect(traded.out).toEndWith(
    [
      "  old: sticks out: main#aside reaches 500 px: Welcome (baseline: main#content reaches 500 px: Welcome)",
      "  old: sticks out: main#content reaches 500 px: Beta (baseline: main#aside reaches 500 px: Beta)\n",
    ].join("\n"),
  );
  // Fluent UI 9 on React 18 writes ids that look like one word. A menu added in front takes over the first one.
  const menus = [
    small("Edit", 11, "button#menurb"),
    small("Share", 11, "button#menurc"),
    small("More", 11, "button#menurd"),
  ];
  const shifted = [
    small("Filter", 11, "button#menurb"),
    small("Edit", 11, "button#menurc"),
    small("Share", 11, "button#menurd"),
  ];
  const added = await compare(menus, [
    ...shifted,
    small("More", 11, "button#menure"),
  ]);
  const repaired = await compare(menus, shifted);
  for (const [run, old] of [
    [added, 3],
    [repaired, 2],
  ] as const) {
    expect(run.code).toBe(1);
    expect(run.out).toContain(`1 new, 0 worse, ${String(old)} old;`);
    expect(run.out).toContain(
      "  new: small text: button#menurb 11px: Filter\n",
    );
  }
  // Beta has its partner already, so it doesn't keep the container from its own.
  const doubled = await compare(
    [wide("main#content", 800, "Welcome"), wide("main#aside", 500, "Beta")],
    [wide("main#content", 800, "Beta"), wide("main#aside", 500, "Beta")],
  );
  expect(doubled.code).toBe(0);
  expect(doubled.out).toContain("0 new, 0 worse, 2 old;");
  // Another kind of problem on the same element is a new one.
  const kinds = await compare(
    [small("Old label", 10, "a#promo")],
    [wraps("New label", "a#promo")],
  );
  expect(kinds.code).toBe(1);
  expect(kinds.out).toContain("1 new, 0 worse, 0 old;");
});

test("a counter with a written id stays the same problem when another had its number", async () => {
  for (const [likes, shares, moreLikes, moreShares] of [
    ["3", "5", "5", "6"],
    ["980 likes", "1,204 likes", "1,204 likes", "1,310.5 likes"],
  ] as const) {
    const run = await compare(
      [small(likes, 11, "span#likes"), small(shares, 11, "span#shares")],
      [
        small(moreLikes, 11, "span#likes"),
        small(moreShares, 11, "span#shares"),
      ],
    );
    expect(run.code).toBe(0);
    expect(run.out).toEndWith(
      [
        `  old: small text: span#likes 11px: ${moreLikes} (baseline: span#likes 11px: ${likes})`,
        `  old: small text: span#shares 11px: ${moreShares} (baseline: span#shares 11px: ${shares})\n`,
      ].join("\n"),
    );
  }
});

test("a numbered id never pairs two texts", async () => {
  // A row added on top takes over the first row's number.
  const rows = await compare(
    [small("Alpha", 10, "li#item-1"), small("Beta", 10, "li#item-2")],
    [
      small("Added", 10, "li#item-1"),
      small("Alpha", 10, "li#item-2"),
      small("Beta", 10, "li#item-3"),
    ],
  );
  expect(rows.out).toContain("1 new, 0 worse, 2 old;");
  expect(rows.out).toContain("  new: small text: li#item-1 10px: Added\n");
});

test("worse starts beyond rounding, and beyond a tenth of the width for what sticks out", async () => {
  const same = await compare(
    [small("Terms", 11.2), wide("a", 400, "Edit")],
    [small("Terms", 11.199), wide("a", 401, "Edit")],
    { before: { scrollWidth: 480 }, now: { scrollWidth: 481 } },
  );
  expect(same.code).toBe(0);
  expect(same.out).toContain("0 new, 0 worse, 3 old;");
  expect(same.out).not.toContain("(baseline:");
  const moved = await compare(
    [small("Terms", 10.3), wide("a", 400, "Edit")],
    [small("Terms", 10.2), wide("a", 439, "Edit")],
  );
  expect(moved.code).toBe(0);
  expect(moved.out).toContain(
    "  old: sticks out: a reaches 439 px: Edit (baseline: a reaches 400 px: Edit)\n",
  );
  const further = await compare(
    [small("Terms", 11.2), wide("a", 400, "Edit")],
    [small("Terms", 11), wide("a", 440, "Edit")],
    { before: { scrollWidth: 480 }, now: { scrollWidth: 482 } },
  );
  expect(further.code).toBe(1);
  expect(further.out).toContain("0 new, 3 worse, 0 old;");
  // A tenth of a narrow width, and 40 px at most.
  for (const [width, allowed] of [
    [320, 32],
    [1366, 40],
    [1920, 40],
  ] as const) {
    for (const [extra, code] of [
      [0, 0],
      [1, 1],
    ] as const) {
      const run = await compare(
        [wide("a", 2000, "Edit")],
        [wide("a", 2000 + allowed + extra, "Edit")],
        { width },
      );
      expect([width, extra, run.code]).toEqual([width, extra, code]);
    }
  }
});

test("the measure script reports every problem for a comparison", async () => {
  // Elements with the parts of the DOM that the script reads.
  const element = (tagName: string, parts: object = {}) => ({
    tagName,
    id: "",
    classList: [],
    childNodes: [],
    textContent: "",
    scrollWidth: 0,
    clientWidth: 0,
    tabIndex: -1,
    fontSize: "16px",
    overflowX: "visible",
    height: 10,
    right: 100,
    contains: (_other: unknown) => false,
    hasAttribute: () => false,
    getAttribute: (_name: string): string | null => null,
    getBoundingClientRect() {
      return { width: 50, right: this.right, height: this.height };
    },
    getClientRects: () => [{}],
    ...parts,
  });
  const rows = Array.from({ length: 10 }, (_, n) =>
    element("P", {
      childNodes: [{ nodeType: 3, textContent: "x" }],
      textContent: ` Row\n  ${String(n)} `,
      fontSize: "10px",
      right: 500,
    }),
  );
  const attribute = (name: string) => ({
    right: 500,
    getAttribute: (asked: string) => (asked === name ? `By ${name}` : null),
  });
  const scroller = element("DIV", {
    textContent: `${"A long first cell ".repeat(3)}end`,
    scrollWidth: 600,
    clientWidth: 200,
    overflowX: "auto",
  });
  const region = element("SECTION", {
    textContent: "Prices",
    tabIndex: 0,
    contains: (other: unknown) => other === scroller,
  });
  const label = element("A", { textContent: "Sign up", height: 60 });
  const elements = [
    ...rows,
    element("IMG", attribute("alt")),
    element("SVG", attribute("aria-label")),
    scroller,
    region,
    label,
    element("INPUT", {
      ...attribute("placeholder"),
      labels: [{ textContent: "Address" }],
    }),
    element("INPUT", attribute("placeholder")),
  ];
  const document = {
    documentElement: { scrollWidth: 500, scrollHeight: 800 },
    querySelectorAll: (selector: string) =>
      new Map<string, ReadonlyArray<unknown>>([
        ["body *", elements],
        [".label", [label]],
        ['[role="region"]', [region]],
      ]).get(selector) ?? [],
  };
  const measured = async (argv: ReadonlyArray<string>) => {
    const run = await check(CLEAN, ["--nowrap", ".label", ...argv]);
    const script =
      run.requests.find((request) => request.cmd[4] === "eval")?.stdin ?? "";
    const result: unknown = vm.runInNewContext(script, {
      document,
      window: { innerWidth: 390 },
      location: { href: "https://example.test/" },
      performance: { getEntriesByType: () => [{ responseStatus: 200 }] },
      getComputedStyle: (styled: object) => styled,
    });
    return result;
  };
  const listed = {
    smallCount: 10,
    wide: { length: 8 },
    small: { length: 5 },
    wrapped: ["Sign up"],
    unfocusableScrollers: ["div 600/200"],
    regionWrapsScroller: ["section wraps div"],
    url: "https://example.test/",
    status: 200,
  };
  const plain = await measured(["page.html"]);
  expect(plain).toMatchObject({ ...listed, found: undefined });
  const compared = await measured(["--baseline", BASELINE, "page.html"]);
  expect(compared).toMatchObject({ ...listed, found: { length: 27 } });
  const problem = (
    kind: string,
    tag: string,
    text: string,
    detail: string,
  ) => ({
    kind,
    tag,
    name: tag,
    text,
    detail,
    measure: 0,
  });
  const found = {
    10: {
      ...problem("wide", "img", "By alt", "img reaches 500 px"),
      measure: 500,
    },
    11: {
      ...problem("wide", "svg", "By aria-label", "svg reaches 500 px"),
      measure: 500,
    },
    12: {
      ...problem("wide", "input", "Address", "input reaches 500 px"),
      measure: 500,
    },
    13: {
      ...problem("wide", "input", "By placeholder", "input reaches 500 px"),
      measure: 500,
    },
    23: {
      ...problem("small", "p", "Row 9", "p 10px: Row\n  9"),
      measure: 10,
    },
    24: problem("wraps", "a", "Sign up", "Sign up"),
    25: problem(
      "scroller",
      "div",
      "A long first cell A long first cell A lo",
      "div 600/200",
    ),
    26: problem("region", "section", "Prices", "section wraps div"),
  };
  for (const [index, expected] of Object.entries(found)) {
    expect(compared).toHaveProperty(["found", index], expected);
  }
});

test("a page that answers with an error or does not load exits 3", async () => {
  const failed = [
    ...[400, 401, 403, 404, 500].map(
      (status) =>
        [
          { status },
          `the page answered with the error ${String(status)}`,
        ] as const,
    ),
    [
      { status: 0, url: "chrome-error://chromewebdata/" },
      "the page did not load",
    ],
  ] as const;
  for (const [sizes, reason] of failed) {
    const plain = await check({ ...CLEAN, ...sizes });
    const page = await compare([], [], { now: sizes });
    const baseline = await compare([], [], { before: sizes });
    for (const run of [plain, page, baseline]) {
      expect(run.code).toBe(3);
      expect(run.out).toBe("");
    }
    expect(plain.err).toBe(`page_check stopped: ${reason}\n`);
    expect(page.err).toBe(`page_check stopped: ${reason}\n`);
    expect(baseline.err).toBe(`page_check stopped: baseline: ${reason}\n`);
  }
  const fine = await check({ ...CLEAN, status: 200 });
  expect(fine.code).toBe(0);
});

test("a comparison names where a page ended, without its secrets", async () => {
  const branch = "https://branch.example.test/";
  const run = await compare([], [], {
    before: { url: "https://user:pw@login.example.test/start?token=abc#x" },
    now: { url: branch },
  });
  expect(run.out).toStartWith(
    "note: the baseline ended at https://login.example.test/start\n390 px: ",
  );
  const page = await compare([], [], {
    before: { url: `${BASELINE}/` },
    now: { url: `${branch}login` },
  });
  expect(page.out).toStartWith(
    `note: the page ended at ${branch}login\n390 px: `,
  );
  const direct = await compare([], [], {
    before: { url: `${BASELINE}/` },
    now: { url: branch },
  });
  expect(direct.out).toStartWith("390 px: ");
});

test("a comparison of a page with itself says so", async () => {
  const file = path.join(folder, "a page.html");
  fs.writeFileSync(file, "<p>x</p>");
  const m = {
    ...CLEAN,
    scrollers: [],
    found: [],
    url: "file:///a%20page.html",
  };
  const run = await check(
    m,
    ["--widths", "390", "--height", "700", "--baseline", file, file],
    { baseline: m },
  );
  expect(run.code).toBe(0);
  expect(run.out).toStartWith(
    "note: the baseline and the page are the same address, so this compares the page with itself\n390 px: ",
  );
  // Both pages are opened by their file URL and measured at the height that was asked for.
  const opened = run.commands.filter(([command]) => command === "open");
  expect(opened).toHaveLength(2);
  expect(opened[0]?.[1]).toMatch(/^file:\/\/\/.*\/a%20page\.html$/);
  expect(opened[1]).toEqual(opened[0]);
  const viewports = run.commands.filter(([command]) => command === "set");
  expect(viewports).toEqual([
    ["set", "viewport", "390", "700"],
    ["set", "viewport", "390", "700"],
  ]);
});

test("a comparison lists 8 problems of a kind and counts the rest", async () => {
  const many = Array.from({ length: 10 }, (_, n) =>
    small(`Row ${String(n)}`, 9),
  );
  const run = await compare([], [...many, wraps("Sign up")]);
  expect(run.out).toContain("11 new, 0 worse, 0 old;");
  expect(run.out).toEndWith(
    "  new: small text: p 9px: Row 7\n  new: 2 more like the last\n  new: wraps: a.nav: Sign up\n",
  );
  // The one that differs from the baseline stays in sight.
  const guess = await compare(
    [...many, small("Terms", 10)],
    [...many, small("Terms", 10, "p.legal")],
  );
  expect(guess.out).toContain(
    "  old: small text: p.legal 10px: Terms (baseline: p 10px: Terms)\n",
  );
  const numbered = many.map((_, n) =>
    small(`Row ${String(n)}`, 9, `p#row-${String(n)}`),
  );
  const uncertain = await compare(numbered, numbered);
  expect(uncertain.out).toEndWith(
    "  old: 2 more like the last, 2 of them uncertain\n",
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
