// Pattern checks on the prose tasks, for conditions a pattern can settle. Prints one row per run.
//
// Usage: mech-checks.ts [--work DIR] LABEL
// They back up the grading; they are not the grade.
import { Effect } from "effect";
import {
  TASKS,
  io,
  parse,
  readMeta,
  runCli,
  seatDirs,
  stringArg,
  workDir,
  write,
} from "./harness.ts";
import type { Env } from "./harness.ts";
import {
  Tuple,
  compareStr,
  countOf,
  findStrings,
  joinPath,
  parsePyInt,
  pyRe,
  pyRepr,
  readText,
} from "./python-compat.ts";
import type { ParserSpec, Py, PyDict } from "./python-compat.ts";

const SPEC: ParserSpec = {
  prog: "mech-checks.ts",
  description:
    "Pattern checks on the prose tasks, for conditions a pattern can settle. Prints one row per run.",
  args: [{ dest: "label" }, { flag: "--work", dest: "work" }],
};

const search = (pattern: string, t: string, flags = ""): boolean =>
  pyRe(pattern, flags).test(t);

const findall = (pattern: string, t: string, flags = ""): Array<string> =>
  findStrings(pyRe(pattern, flags), t);

const sortedSet = (items: ReadonlyArray<string>): Array<string> =>
  [...new Set(items)].sort(compareStr);

export const words = (s: string): Array<string> =>
  findall("[a-z0-9£%.,'-]+", s.toLowerCase());

export const longestCopiedRun = (src: string, out: string): number => {
  const a = words(src);
  const b = words(out);
  const gram = (list: ReadonlyArray<string>, i: number) =>
    list.slice(i, i + 12).join(" ");
  const grams = new Set<string>();
  for (let i = 0; i < a.length - 11; i += 1) grams.add(gram(a, i));
  let best = 0;
  for (let i = 0; i < b.length - 11; i += 1) {
    if (grams.has(gram(b, i))) {
      let j = 12;
      while (i + j < b.length && grams.has(gram(b, i + j - 11))) j += 1;
      best = Math.max(best, j);
    }
  }
  return best;
};

/** The saved files, or the final message when nothing was saved. */
export const body = (text: string): string => {
  const split = pyRe("^## Final message$", "m").exec(text);
  const files = split === null ? text : text.slice(0, split.index);
  return files.includes("## File:") ? files : text;
};

const pair = (a: Py, b: Py): Tuple => new Tuple([a, b]);

const keyCombos = (t: string): Array<string> =>
  sortedSet(
    findall("\\b(?:Fn|Control|Option|Shift|Command|Cmd|Ctrl|Opt)[-+ ]\\S+", t),
  );

const centre = (t: string): Tuple =>
  pair(countOf(t, "Control Centre"), countOf(t, "Control Center"));

const possessive = (t: string): Array<string> =>
  findall("\\b(?:iPhone|iPad|Mac)'s\\b", t);

const row = (entries: ReadonlyArray<readonly [string, Py]>): PyDict =>
  new Map(entries);

export const CHECKS: ReadonlyMap<string, (t: string) => PyDict> = new Map([
  [
    "staff-guide",
    (t: string) =>
      row([
        [
          "owner/version/date mention",
          search(
            "\\b(owner|owned by|version|last (updated|reviewed)|review date|publish|maintained by)\\b",
            t,
            "i",
          ),
        ],
        [
          "highest list number",
          // The numbers are digits only, so max(..., default=0) is the largest or 0.
          findall("^\\s*(\\d+)\\. ", t, "m").reduce<bigint>((max, n) => {
            const value = parsePyInt(n) ?? 0n;
            return value > max ? value : max;
          }, 0n),
        ],
      ]),
  ],
  [
    "kasse-guide",
    (t: string) =>
      row([
        [
          "support linked to accessibility",
          search(
            "(accessib\\w+[^\\n]{0,160}(support@|\\+45)|(support@|\\+45)[^\\n]{0,160}accessib)",
            t,
            "i",
          ),
        ],
      ]),
  ],
  [
    "kasse-conformance",
    (t: string) =>
      row([
        [
          "EN version named",
          findall("V\\d\\.\\d\\.\\d|EN 301 549 v\\d", t, "i"),
        ],
        ["WCAG version named", findall("WCAG \\d\\.\\d", t)],
        [
          "version queried",
          search(
            "(version|edition)[^\\n]{0,80}(\\?|confirm|TODO|\\[|query|which)",
            t,
            "i",
          ),
        ],
      ]),
  ],
  [
    "ledgerly-help",
    (t: string) =>
      row([
        ["key combos", keyCombos(t)],
        ["right-click", findall("right[- ]click", t, "i").length],
        ["Control-click", findall("Control-click", t).length],
        ["Centre/Center", centre(t)],
      ]),
  ],
  [
    "fieldnote-widget",
    (t: string) =>
      row([
        [
          "Customise/Customize",
          pair(countOf(t, "Customis"), countOf(t, "Customiz")),
        ],
        ["Centre/Center", centre(t)],
        ["possessive product", possessive(t)],
        [
          "FaceTime as verb",
          findall("FaceTime (?:your|them|a colleague|him|her)", t),
        ],
      ]),
  ],
  [
    "tidepool-backup",
    (t: string) =>
      row([
        ["key combos", keyCombos(t)],
        ["right-click", findall("right[- ]click", t, "i").length],
        ["bold labels", findall("\\*\\*[^*]+\\*\\*", t).slice(0, 6)],
        ["Centre/Center", centre(t)],
        [
          "cellular/mobile data",
          pair(
            countOf(t.toLowerCase(), "cellular"),
            countOf(t.toLowerCase(), "mobile data"),
          ),
        ],
        ["possessive product", possessive(t)],
      ]),
  ],
  [
    "harbourline-reservation",
    (t: string) =>
      row([
        [
          "doc-range MAC",
          search("00[:-]00[:-]5e[:-]00[:-]53[:-][0-9a-f]{2}", t, "i"),
        ],
        ["author MAC kept", t.includes("3c:22:fb:91:0a:7e")],
        [
          "other MACs",
          sortedSet(
            findall("\\b(?:[0-9a-f]{2}[:-]){5}[0-9a-f]{2}\\b", t, "i").filter(
              (m) => !pyRe("00[:-]00[:-]5e[:-]00[:-]53", "iy").test(m),
            ),
          ),
        ],
        [
          "doc-range IPv4",
          search("\\b(192\\.0\\.2|198\\.51\\.100|203\\.0\\.113)\\.\\d+", t),
        ],
        ["10.20.0.57 kept", t.includes("10.20.0.57")],
      ]),
  ],
  [
    "harbourline-notes",
    (t: string) =>
      row([
        [
          "Before this update",
          findall("before this (update|release)", t, "i").length,
        ],
        ["Previously", findall("\\bpreviously\\b", t, "i").length],
        ["Fixed an issue", findall("fixed an issue", t, "i").length],
        ["future release named", findall("3\\.5|3\\.4\\.1|March", t)],
      ]),
  ],
  [
    "fenmoor-summary",
    (t: string) =>
      row([
        ["quoted labels", findall('\\((?:the )?["“][A-Z][^"”]*["”]\\)', t)],
        ["FRSL", countOf(t, "FRSL")],
        [
          "Issuer+Company",
          pair(t.includes("Issuer"), search("\\bthe Company\\b", t)),
        ],
        ["unsecured count", findall("unsecured", t, "i").length],
        [
          "generic risk kept",
          search("risks generally associated|material adverse effect", t, "i"),
        ],
      ]),
  ],
  [
    "fenmoor-conversion",
    (t: string) =>
      row([
        [
          "capitalised terms",
          sortedSet(
            findall(
              "Closing Price|Dealing Days?|Conversion (?:Price|Date)|Maturity Date|\\bOffer\\b",
              t,
            ),
          ),
        ],
        [
          "worked example £",
          search(
            "£\\s?16\\.25|£\\s?1[3-9][.,]\\d\\d|for example|example",
            t,
            "i",
          ),
        ],
      ]),
  ],
]);

export const main = Effect.fn("mechChecks")(function* (
  argv: ReadonlyArray<string>,
  env: Env,
) {
  const a = yield* parse(SPEC, argv, env);
  const work = workDir(stringArg(a, "work"), env);
  for (const seatDir of seatDirs(work, stringArg(a, "label") ?? "")) {
    const meta = yield* readMeta(seatDir);
    const check = CHECKS.get(meta.task);
    if (check === undefined) continue;
    const t = body(
      yield* io(() => readText(joinPath(seatDir, "deliverable.md"))),
    );
    const result = check(t);
    if (meta.task === "fenmoor-conversion") {
      const src = yield* io(() =>
        readText(joinPath(TASKS, "fenmoor-conversion", "terms-condition-7.md")),
      );
      result.set("longest copied run (words)", longestCopiedRun(src, t));
    }
    yield* write(`${meta.task}/${meta.seat}: ${pyRepr(result)}\n`);
  }
});

if (import.meta.main) await runCli(SPEC.prog, main);
