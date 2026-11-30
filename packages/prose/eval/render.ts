// Render each run's delivered files to images for grading.
//
// Usage: render.ts [--work DIR] LABEL[/TASK] [LABEL[/TASK] ...]
// Writes renders/LABEL/TASK/SEAT/: full-page screenshots of HTML pages at 390 px and 1366 px through
// agent-browser, PDFs and page images of Office files through LibreOffice and pdftoppm, Vega-Lite specs
// through vl-convert, and copies of delivered images, with deliverables.txt listing what the writer made.
import { spawnSync } from "node:child_process";
import type { StdioOptions } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { Effect } from "effect";
import {
  Browser,
  delivered,
  filesOf,
  io,
  listArg,
  parse,
  runCli,
  specs,
  stringArg,
  workDir,
  write,
} from "./harness.ts";
import type { Env } from "./harness.ts";
import {
  asUri,
  copyFile,
  glob,
  headPoints,
  joinPath,
  pathName,
  pathParent,
  pathSuffix,
  readTextIgnore,
  resolvePath,
  withoutSuffix,
} from "./python-compat.ts";
import type { ParserSpec } from "./python-compat.ts";

const WIDTHS = [
  ["phone", 390],
  ["desktop", 1366],
] as const;

const SPEC: ParserSpec = {
  prog: "render.ts",
  description: "Render each run's delivered files to images for grading.",
  args: [
    { dest: "runs", nargs: "+", metavar: "LABEL[/TASK]" },
    { flag: "--work", dest: "work" },
  ],
};

/** subprocess.run: wait for COMMAND, killing it after TIMEOUT seconds; a missing program or a timeout throws. */
export const runCommand = (
  command: ReadonlyArray<string>,
  timeout: number,
  capture: boolean,
): number => {
  const [program = "", ...args] = command;
  const stdio: StdioOptions = capture ? ["inherit", "pipe", "pipe"] : "inherit";
  const result = spawnSync(program, args, {
    stdio,
    timeout: timeout * 1000,
    killSignal: "SIGKILL",
    maxBuffer: 1024 * 1024 * 1024,
  });
  if (result.error !== undefined) {
    throw new Error(`${program}: ${result.error.message}`);
  }
  return result.status ?? 1;
};

const office = (src: string, out: string, stem: string): void => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tmp"));
  try {
    runCommand(
      ["soffice", "--headless", "--convert-to", "pdf", "--outdir", tmp, src],
      300,
      true,
    );
    const pdf = glob(tmp, "*.pdf")[0];
    if (pdf !== undefined) {
      copyFile(pdf, joinPath(out, `${stem}.pdf`));
      runCommand(
        ["pdftoppm", "-r", "110", "-png", pdf, joinPath(out, stem)],
        300,
        false,
      );
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
};

const vega = (python: string, spec: string, png: string): void => {
  const code =
    "import sys, vl_convert as v; open(sys.argv[2], 'wb').write(v.vegalite_to_png(open(sys.argv[1]).read(), scale=2))";
  runCommand([python, "-I", "-c", code, spec, png], 120, true);
};

const isVega = (file: string): boolean => {
  const head = headPoints(readTextIgnore(file), 400);
  return head.includes('"$schema"') && head.includes("vega");
};

export const renderRun = Effect.fnUntraced(function* (
  work: string,
  seatDir: string,
  browser: Browser,
) {
  const task = pathName(pathParent(seatDir));
  const seat = pathName(seatDir);
  const out = joinPath(
    work,
    "renders",
    pathName(pathParent(pathParent(seatDir))),
    task,
    seat,
  );
  yield* io(() => fs.mkdirSync(out, { recursive: true }));
  const files = yield* delivered(seatDir);
  yield* io(() => {
    fs.writeFileSync(
      joinPath(out, "deliverables.txt"),
      files.map((rel) => `${rel}\n`).join(""),
    );
    for (const rel of files) {
      const src = joinPath(filesOf(seatDir), rel);
      const stem = withoutSuffix(rel).replaceAll("/", "__");
      const ext = pathSuffix(src).toLowerCase();
      if ([".png", ".jpg", ".jpeg", ".svg"].includes(ext)) {
        copyFile(src, joinPath(out, `${stem}${ext}`));
      } else if (ext === ".html" || ext === ".htm") {
        browser.call("open", asUri(resolvePath(src)));
        for (const [name, width] of WIDTHS) {
          browser.atWidth(width);
          browser.call(
            "screenshot",
            "--full",
            joinPath(out, `${stem}__${name}.png`),
          );
        }
      } else if ([".xlsx", ".xlsm", ".pptx", ".docx"].includes(ext)) {
        office(src, out, stem);
      } else if (ext === ".json" && isVega(src)) {
        vega(
          joinPath(work, ".venv", "bin", "python"),
          src,
          joinPath(out, `${stem}__vl.png`),
        );
      }
    }
  });
  return `${task}/${seat}: ${String(files.length)} files`;
});

export const main = Effect.fn("render")(function* (
  argv: ReadonlyArray<string>,
  env: Env,
) {
  const a = yield* parse(SPEC, argv, env);
  const work = workDir(stringArg(a, "work"), env);
  yield* Effect.acquireUseRelease(
    Effect.sync(() => new Browser("render")),
    (browser) =>
      Effect.gen(function* () {
        for (const seatDir of specs(work, listArg(a, "runs"), env)) {
          yield* write(`${yield* renderRun(work, seatDir, browser)}\n`);
        }
      }),
    (browser) => io(() => browser.close()),
  );
});

if (import.meta.main) await runCli(SPEC.prog, main);
