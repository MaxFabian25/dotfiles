import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { RUNTIMES, SCRIPTS, runScript } from "./runtimes.ts";
import { SCAN_CASES } from "./scan-prose-cases.ts";
import type { Run, RunOptions } from "./runtimes.ts";

interface Finding {
  readonly check: string;
  readonly line: number;
  readonly message: string;
}

const parseFinding = (text: string): Finding => {
  const value: unknown = JSON.parse(text);
  if (
    typeof value === "object" &&
    value !== null &&
    "check" in value &&
    typeof value.check === "string" &&
    "line" in value &&
    typeof value.line === "number" &&
    "message" in value &&
    typeof value.message === "string"
  ) {
    return { check: value.check, line: value.line, message: value.message };
  }
  throw new Error(`not a finding: ${text}`);
};

const findings = (run: Run): ReadonlyArray<Finding> =>
  run.stdout
    .split("\n")
    .filter((line) => line !== "")
    .map(parseFinding);

const names = (run: Run): ReadonlyArray<string> =>
  findings(run).map((item) => item.check);

let folder = "";

beforeEach(() => {
  folder = fs.mkdtempSync(path.join(os.tmpdir(), "prose-scan-"));
});

afterEach(() => {
  fs.rmSync(folder, { recursive: true, force: true });
});

const writeFile = (relative: string, text: string): string => {
  const file = path.join(folder, relative);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text, "utf8");
  return file;
};

const LIST = "We bought apples, pears and plums.\n";

for (const runtime of RUNTIMES) {
  const scan = (args: ReadonlyArray<string>, options: RunOptions = {}): Run =>
    runScript(runtime, SCRIPTS.scanProse, args, options);

  let draftCount = 0;
  const checks = (
    text: string,
    suffix = ".md",
    ...extra: ReadonlyArray<string>
  ): ReadonlyArray<string> => {
    draftCount += 1;
    const file = writeFile(`${String(draftCount)}/draft${suffix}`, text);
    const result = scan(["--json", ...extra, file]);
    expect([0, 1], result.stderr).toContain(result.exitCode);
    return names(result);
  };

  describe(`scan_prose.mjs on ${runtime.name}`, () => {
    test("missing serial comma is flagged", () => {
      expect(checks(LIST)).toContain("serial-comma");
    });

    test("serial comma present is not flagged", () => {
      expect(checks("We bought apples, pears, and plums.\n")).not.toContain(
        "serial-comma",
      );
    });

    test("appositive pair is not flagged", () => {
      const text = "We compared the reporting data, current and target.\n";
      expect(checks(text)).not.toContain("serial-comma");
    });

    test("pair inside a list with its serial comma is not flagged", () => {
      for (const text of [
        "The stack is Microsoft 365, SharePoint and OneDrive, and Power BI.\n",
        "The scope includes editorial mechanics, paper format and organisation, headings, citations and references, tables and figures, or a stated combination.\n",
        "Identify the measure, comparator or baseline, and the period when time bounds the values.\n",
      ]) {
        expect(checks(text), text).not.toContain("serial-comma");
      }
    });

    test("pair of prepositions after a comma is not flagged", () => {
      for (const text of [
        "Compare one task, written with and without that rule.\n",
        "Time the suite, measured before and after the change.\n",
      ]) {
        expect(checks(text), text).not.toContain("serial-comma");
      }
    });

    test("series that resembles those exceptions is flagged", () => {
      for (const text of [
        "The table shows revenue, actual and planned costs.\n",
        "We compared the past, current and target.\n",
        "We bought apples, pears and plums, and then we left.\n",
        "We sampled the data before, during and after the move.\n",
        "We built it, set it up and shipped it.\n",
      ]) {
        expect(checks(text), text).toContain("serial-comma");
      }
    });

    test("no serial comma skips only that check", () => {
      const found = checks(
        "We bought apples, pears and plums, etc.\n",
        ".md",
        "--no-serial-comma",
      );
      expect(found).toEqual(["etc"]);
    });

    test("prose toml disables serial comma for nested files", () => {
      writeFile(".prose.toml", "serial_comma = false\n");
      const nested = writeFile(
        "src/posts/draft.md",
        "We bought apples, pears and plums, etc.\n",
      );

      const result = scan(["--json", nested]);
      expect(result.exitCode, result.stderr).toBe(1);
      expect(names(result)).toEqual(["etc"]);

      const override = scan(["--json", "--serial-comma", nested]);
      expect(override.exitCode, override.stderr).toBe(1);
      expect(names(override)).toEqual(["etc", "serial-comma"]);
    });

    test("prose toml lookup stops at git root", () => {
      writeFile(".prose.toml", "serial_comma = false\n");
      fs.mkdirSync(path.join(folder, "repo", ".git"), { recursive: true });
      const draft = writeFile("repo/draft.md", LIST);

      const result = scan(["--json", draft]);
      expect(result.exitCode, result.stderr).toBe(1);
      expect(names(result)).toEqual(["serial-comma"]);
    });

    test("prose toml applies to stdin from cwd and no serial comma overrides true", () => {
      writeFile(".prose.toml", "serial_comma = false\n");
      const result = scan(["--json", "-"], { stdin: LIST, cwd: folder });
      expect(result.exitCode, result.stderr).toBe(0);
      expect(result.stdout).toBe("");

      writeFile(".prose.toml", "serial_comma = true\n");
      const override = scan(["--json", "--no-serial-comma", "-"], {
        stdin: LIST,
        cwd: folder,
      });
      expect(override.exitCode, override.stderr).toBe(0);
      expect(override.stdout).toBe("");
    });

    test("invalid prose toml exits two", () => {
      for (const body of [
        "serial_comma = 'no'\n",
        "us_english = 'yes'\n",
        "lang = 'de'\n",
        "unknown_key = true\n",
        "not valid = [[\n",
      ]) {
        draftCount += 1;
        const root = String(draftCount);
        writeFile(`${root}/.prose.toml`, body);
        const draft = writeFile(`${root}/draft.md`, LIST);
        const result = scan([draft]);
        expect(result.exitCode, body).toBe(2);
        expect(result.stderr, body).toContain(".prose.toml");
      }
    });

    test("non utf-8 prose toml exits two", () => {
      const draft = writeFile("latin1/draft.md", LIST);
      fs.writeFileSync(
        path.join(folder, "latin1", ".prose.toml"),
        Buffer.from("serial_comma = false\n# caf\xe9\n", "latin1"),
      );
      const result = scan([draft]);
      expect(result.exitCode, result.stderr).toBe(2);
      expect(result.stderr).toContain(".prose.toml: invalid UTF-8");
    });

    // Windows refuses to delete a folder that a process is working in.
    test.skipIf(process.platform === "win32")(
      "deleted working folder exits two with one error line",
      () => {
        for (const arg of ["draft.md", "-"]) {
          const gone = path.join(folder, "gone");
          fs.mkdirSync(gone);
          const result = Bun.spawnSync(
            [
              "sh",
              "-c",
              'cd "$1" && rmdir "$1" && shift && exec "$@"',
              "sh",
              gone,
              runtime.executable,
              SCRIPTS.scanProse,
              arg,
            ],
            { stdin: new TextEncoder().encode(LIST) },
          );
          expect(result.stderr.toString(), arg).toBe(
            "error: the current folder no longer exists; " +
              "change to an existing folder or pass absolute paths\n",
          );
          expect(result.exitCode, arg).toBe(2);
        }
      },
    );

    test("unexpected internal throw exits two with one sanitized line", () => {
      const preload = writeFile(
        "crash-preload.mjs",
        `const originalSplit = String.prototype.split;
String.prototype.split = function (...args) {
  if (typeof this === "string" && this.includes("INJECT_INTERNAL_CRASH")) {
    throw new Error("boom: SENSITIVE_INPUT_FRAGMENT");
  }
  return originalSplit.apply(this, args);
};
`,
      );
      const draft = writeFile(
        "crash/draft.md",
        "Line with INJECT_INTERNAL_CRASH trigger.\n",
      );
      const result = Bun.spawnSync(
        [runtime.executable, "--preload", preload, SCRIPTS.scanProse, draft],
        { stdout: "pipe", stderr: "pipe" },
      );
      expect(result.exitCode).toBe(2);
      expect(result.stdout.toString()).toBe("");
      expect(result.stderr.toString()).toBe(
        "error: internal scanner failure\n",
      );
    });

    test("exit codes distinguish clean, findings, unreadable input, and usage errors", () => {
      const clean = writeFile("codes/clean.md", "A clean sentence.\n");
      const cleanRun = scan([clean]);
      expect(cleanRun.exitCode, cleanRun.stderr).toBe(0);

      const finding = writeFile("codes/finding.md", LIST);
      const findingRun = scan([finding]);
      expect(findingRun.exitCode, findingRun.stderr).toBe(1);

      const missingRun = scan([path.join(folder, "codes", "missing.md")]);
      expect(missingRun.exitCode, missingRun.stderr).toBe(2);

      const usageRun = scan(["--unknown-flag"]);
      expect(usageRun.exitCode, usageRun.stderr).toBe(2);
    });

    test("an unreadable file is named and the files after it are still checked", () => {
      const missing = path.join(folder, "mixed", "missing.md");
      const finding = writeFile("mixed/finding.md", LIST);
      const clean = writeFile("mixed/clean.md", "A clean sentence.\n");

      const run = scan([missing, finding, clean]);
      expect(run.stdout).toContain(`${finding}:1: house/serial-comma`);
      expect(run.stderr).toBe(
        `error: ${missing}: No such file or directory\n` +
          `1 finding\n2 files checked, 1 not read: ${missing}\n`,
      );
      expect(run.exitCode).toBe(2);

      const json = scan(["--json", missing, finding]);
      expect(names(json)).toEqual(["serial-comma"]);
      expect(json.stderr).toBe(
        `error: ${missing}: No such file or directory\n` +
          `1 file checked, 1 not read: ${missing}\n`,
      );
      expect(json.exitCode).toBe(2);
    });

    test("an invalid .prose.toml hides neither an unreadable file nor the files after it", () => {
      const missing = path.join(folder, "batch", "missing.md");
      writeFile("batch/bad/.prose.toml", 'lang = "xx"\n');
      const bad = writeFile("batch/bad/doc.md", "A clean sentence.\n");
      const finding = writeFile("batch/finding.md", LIST);

      const run = scan([missing, bad, finding]);
      expect(run.stdout).toContain(`${finding}:1: house/serial-comma`);
      expect(run.stderr).toContain(`error: ${missing}: No such file`);
      expect(run.stderr).toContain(".prose.toml");
      expect(run.stderr).toContain(
        `1 file checked, 2 not read: ${missing}, ${bad}`,
      );
      expect(run.exitCode).toBe(2);
    });

    test("introductory phrase and relative clause are not series", () => {
      const text =
        "However, the team and the boss agreed. We met John, who likes tea and coffee.\n";
      expect(checks(text)).not.toContain("serial-comma");
    });

    test("html table cells are not joined", () => {
      const html =
        "<table><tr><td>Red, green</td><td>blue and yellow</td></tr></table>";
      expect(checks(html, ".html")).toEqual([]);
    });

    test("html code is skipped", () => {
      expect(
        checks("<p>Run <code>a, b and c</code> now.</p>", ".html"),
      ).toEqual([]);
    });

    test("markdown code fence is skipped", () => {
      expect(checks("```\nx — y... and/or z\n```\n")).toEqual([]);
    });

    test("multi backtick inline code is skipped", () => {
      expect(checks("Use ``a — b and/or c`` here.\n")).toEqual([]);
    });

    test("unmatched inline backtick is flagged and valid spans pass", () => {
      expect(
        checks(
          "First capture at `aa0ad2220978a23663b7ca2eb34ab5b959c90d76).\n",
        ),
      ).toContain("unmatched-backtick");
      expect(
        checks("Første kontrol ved `abc123).\n", ".md", "--lang", "da"),
      ).toContain("unmatched-backtick");
      expect(
        checks("Use `foo\nbar` across lines and escape \\` once.\n"),
      ).toEqual([]);
      expect(
        checks("First capture at `aa0ad222).\n", ".md", "--only", "unslop"),
      ).toEqual([]);
    });

    test("markdown emphasis does not hide series or break openers", () => {
      for (const text of [
        "We bought *apples*, *pears* and *plums*.\n",
        "Use **red**, **green** and **blue**.\n",
      ]) {
        expect(checks(text), text).toContain("serial-comma");
      }
      expect(
        checks(
          "- **Intent clarification.** Before acting, clarify or disambiguate the input.\n",
        ),
      ).not.toContain("serial-comma");
    });

    test("markdown blockquote preserves sentence boundaries", () => {
      const text =
        "> We bought apples, pears and plums.\n> Moreover, it delves.\n";
      const found = new Set(checks(text));
      for (const name of ["serial-comma", "connective", "vocabulary"]) {
        expect(found.has(name), name).toBe(true);
      }
    });

    test("markdown table escaped pipe keeps cell intact", () => {
      const table =
        "| Col A | Col B |\n| --- | --- |\n| It is not just a \\| b but c | ok |\n";
      expect(checks(table)).toEqual(["not-just"]);
    });

    test("yaml frontmatter is skipped and body line numbers hold", () => {
      const text =
        "---\n" +
        "title: My Guide To Good Prose Style\n" +
        "description: Draft, edit or review prose.\n" +
        "---\n" +
        "\n" +
        "Bring pens and/or paper.\n";
      const result = scan(["--json", "-"], { stdin: text });
      expect(result.exitCode, result.stderr).toBe(1);
      expect(findings(result).map((item) => [item.check, item.line])).toEqual([
        ["and-or", 6],
      ]);
    });

    test("horizontal rules around prose are not treated as frontmatter", () => {
      const text = "---\n\nBring pens and/or paper.\n\n---\n";
      expect(checks(text)).toEqual(["and-or"]);
    });

    test("mid sentence colon guidance permits explanations", () => {
      const text =
        "The note explains the decision clearly: every check passed without error.\n";
      const result = scan(["--json", "-"], { stdin: text });
      expect(result.exitCode, result.stderr).toBe(1);
      const found = findings(result);
      expect(found).toHaveLength(1);
      const [finding] = found;
      expect(finding?.check).toBe("mid-sentence-colon");
      expect(finding?.message).not.toContain("only before a list or example");
    });

    test("unslop patterns are flagged", () => {
      const found = new Set(
        checks("It is not just fast but robust — it delves into data.\n"),
      );
      for (const name of ["em-dash", "vocabulary", "not-just"]) {
        expect(found.has(name), name).toBe(true);
      }
    });

    test("technical noun underscore is not flagged as vocabulary", () => {
      expect(
        checks("Use uppercase characters with underscore delimiters.\n"),
      ).not.toContain("vocabulary");
      for (const text of [
        "This result underscores the gap.\n",
        "The data were meant to underscore the trend.\n",
      ]) {
        expect(checks(text), text).toContain("vocabulary");
      }
    });

    test("house patterns are flagged", () => {
      const found = new Set(
        checks("Bring pens and/or paper, etc... Moreover, read it.\n"),
      );
      for (const name of ["and-or", "etc", "ellipsis"]) {
        expect(found.has(name), name).toBe(true);
      }
    });

    test("only limits the groups", () => {
      const found = checks(
        "We bought apples, pears and plums — fast.\n",
        ".md",
        "--only",
        "house",
      );
      expect(found).toEqual(["serial-comma"]);
    });

    test("title case heading is flagged", () => {
      expect(checks("# Getting Started With The New Dashboard\n")).toContain(
        "title-case",
      );
    });

    test("clean text exits zero", () => {
      const result = scan(["-"], { stdin: "The plans cost the same.\n" });
      expect(result.exitCode, result.stdout).toBe(0);
    });

    test("new english house checks flag slips and allow us opt out", () => {
      const text =
        "We will analyze the color on April 13, 2026 and April 13th at 12 p.m.\n" +
        "Growth reached 25 % on the hard copy.\n" +
        "Click on Save to print out the 24x7 report and perform a restart.\n";
      const found = new Set(checks(text));
      for (const name of [
        "us-spelling",
        "us-date",
        "ordinal-date",
        "twelve-clock",
        "english-percent-space",
        "hard-copy",
        "click-on",
        "print-out",
        "24x7",
        "action-noun",
      ]) {
        expect(found.has(name), name).toBe(true);
      }

      const usFound = checks(text, ".md", "--us-english");
      expect(usFound).not.toContain("us-spelling");
      expect(usFound).not.toContain("us-date");
      expect(usFound).toContain("ordinal-date");
      expect(usFound).toContain("twelve-clock");
    });

    test("british english forms are not flagged", () => {
      const text =
        "We will analyse the colour on 13 April 2026 at noon and at 9:12 p.m.\n" +
        "The talk was humorous, the bond length is 12 pm, and 24 × 7 = 168.\n" +
        "Growth reached 25% on the printed copy.\n" +
        "Set the print out of reach after we heard a click on the line.\n" +
        "Click Save to print the 24/7 report and restart the service.\n" +
        "Play F♯ on 1 May 2026.\n";
      expect(checks(text)).toEqual([]);
    });

    test("prose toml us english and british override", () => {
      writeFile(".prose.toml", "us_english = true\n");
      const draft = writeFile(
        "draft.md",
        "We will analyze the color on April 13, 2026.\n",
      );

      const result = scan(["--json", draft]);
      expect(result.exitCode, result.stdout + result.stderr).toBe(0);

      const override = scan(["--json", "--british-english", draft]);
      expect(override.exitCode, override.stderr).toBe(1);
      expect(new Set(names(override))).toEqual(
        new Set(["us-spelling", "us-date"]),
      );
    });

    test("danish checks flag slips and permit danish conventions", () => {
      const bad =
        "13. April 2026:\n" +
        "Det bemærkes, at væksten var 25% kl. 16:00 og klokken 17:30 " +
        "den 13 april 2026 og 14. Maj 2026.\n" +
        "Tjenesten kører 24x7 — se status ✅ 🇩🇰.\n";
      expect(new Set(checks(bad, ".md", "--lang", "da"))).toEqual(
        new Set([
          "danish-empty-opener",
          "danish-percent-space",
          "danish-clock",
          "danish-date-dot",
          "danish-date-month-case",
          "danish-24x7",
          "danish-em-dash",
          "danish-emoji",
        ]),
      );
      expect(
        checks("13. April 2026 markerer starten.\n", ".md", "--lang", "da"),
      ).toEqual(["danish-date-month-case"]);

      const good =
        "Væksten var 25\u{a0}% kl. 16.00 den 13. april 2026 og 14. maj 2026.\n" +
        "Se punkt 2. Maj er årets femte måned, 24 × 7 = 168, og tonen er F♯.\n" +
        "Vi købte æbler, pærer og blommer – og tallene dækker 200-250 rækker.\n";
      expect(checks(good, ".md", "--lang", "da")).toEqual([]);
    });

    test("prose toml lang da and cli override", () => {
      writeFile(".prose.toml", 'lang = """da"""\n');
      const draft = writeFile("draft.md", "Satsen var 25% kl. 16:00.\n");

      const da = scan(["--json", draft]);
      expect(da.exitCode, da.stderr).toBe(1);
      expect(new Set(names(da))).toEqual(
        new Set(["danish-percent-space", "danish-clock"]),
      );

      const en = scan(["--json", "--lang", "en", draft]);
      expect(en.exitCode, en.stdout + en.stderr).toBe(0);

      writeFile(".prose.toml", 'lang\u{a0}= "da"\n');
      const bad = scan(["--json", draft]);
      expect(bad.exitCode, bad.stdout + bad.stderr).toBe(2);
    });

    test("mechanical unit range and spacing checks", () => {
      const badEn =
        "She e-mailed us.  ‘Start again.’ Temperature rose from 20°C to 350 °K.\n" +
        "Growth stayed at 25–30% and 25.0%–30.5 across (10 to 12 kg).\n";
      expect(new Set(checks(badEn))).toEqual(
        new Set([
          "e-mail",
          "double-space",
          "temp-space",
          "kelvin-degree",
          "range-percent",
          "range-unit",
        ]),
      );
      expect(checks("Growth stayed at 25%–30 overall.\n")).toEqual([
        "range-percent",
      ]);
      expect(checks("Done.  “Start again.”\n")).toEqual(["double-space"]);

      const goodEn =
        "Write to e-mail@example.org or e-mail.team@example.org, or send an email. " +
        "Temperature rose from 20\u{a0}°C to 350\u{a0}K at a 45° angle.\n" +
        "Growth fell by 10 per cent, stayed at 25.0%–30.5%, and covered 10 kg to 12 kg, " +
        "(10 to 12) kg, and 10 minutes to 12 minutes.\n" +
        "Add sample 10 to 12 g of buffer.\n";
      expect(checks(goodEn)).toEqual([]);

      const badDa =
        "Temperaturen steg fra 20°C til 350 °K ved 25-30 % og 25,0\u{a0}%-30,5 fugtighed.\n";
      expect(new Set(checks(badDa, ".md", "--lang", "da"))).toEqual(
        new Set([
          "danish-temp-space",
          "danish-kelvin-degree",
          "danish-range-percent",
        ]),
      );
      expect(
        checks("Væksten lå på 25\u{a0}%-30 i alt.\n", ".md", "--lang", "da"),
      ).toEqual(["danish-range-percent"]);

      const goodDa =
        "Temperaturen steg fra 20\u{a0}°C til 350\u{a0}K ved 25,0\u{a0}%-30,5\u{a0}% " +
        "fugtighed og 45° hældning.\n";
      expect(checks(goodDa, ".md", "--lang", "da")).toEqual([]);
    });
  });

  // The Python scanner took these from the standard library's re and html.parser; the port
  // reimplements both, so these cases pin what Python did now that its oracle is gone.
  describe(`python semantics kept by the port on ${runtime.name}`, () => {
    test("word boundaries count non-ASCII letters as word characters", () => {
      const da = (text: string) => checks(text, ".md", "--lang", "da");
      expect(da("Over for rådet bemærkes, at planen er ændret.\n")).toEqual([]);
      expect(da("Det bemærkes, at planen er ændret.\n")).toEqual([
        "danish-empty-opener",
      ]);
    });

    test("html br separates words", () => {
      expect(
        checks("<p>Step one<br>in order to finish, wait.</p>\n", ".html"),
      ).toEqual(["filler"]);
    });

    for (const [group, cases] of Object.entries(SCAN_CASES)) {
      for (const { text, suffix, args, expected } of cases) {
        test(`${group}: ${JSON.stringify(text)} ${args.join(" ")}`, () => {
          expect(checks(text, suffix, ...args)).toEqual(expected);
        });
      }
    }
  });
}
