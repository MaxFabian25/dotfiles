// Checks of the evaluation harness that need no model, browser or network.
import { afterEach, beforeEach, describe, expect, test } from "vite-plus/test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { Effect, Result } from "effect";
import { PyRandom } from "../eval/blind.ts";
import {
  ArgParseExit,
  SystemExit,
  TASKS,
  delivered,
  digest,
  parse,
} from "../eval/harness.ts";
import type { ArgValue, ParserSpec } from "../eval/harness.ts";
import {
  dumps,
  fromJs,
  isList,
  loads,
  pyRepr,
  rglob,
} from "../eval/python-compat.ts";
import type { Py, PyDict } from "../eval/python-compat.ts";
import {
  NEEDS_BOUNDARIES,
  buildCandidate,
  filterBoundaries,
} from "../eval/run-writers.ts";
import { ARGUMENT_CASES, SPEC } from "./tool-argument-cases.ts";
import {
  codexProse,
  installed,
  restoreUsage,
  whichProse,
} from "../eval/skill-usage.ts";

const ROOT = path.resolve(import.meta.dirname, "..");

const readJsonFile = (file: string): Py => loads(fs.readFileSync(file, "utf8"));

const dict = (value: Py | undefined): PyDict => {
  if (!(value instanceof Map)) throw new TypeError("not a JSON object");
  return value;
};

describe("eval harness", () => {
  let tmp = "";
  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), "prose-eval-"));
  });
  afterEach(() => {
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  test("candidate gets a Claude manifest and keeps its label", () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const dest = yield* buildCandidate(
          path.join(ROOT, "plugin"),
          path.join(tmp, "label"),
        );
        const manifest = dict(
          readJsonFile(path.join(dest, ".claude-plugin/plugin.json")),
        );
        const codex = dict(
          readJsonFile(path.join(ROOT, "plugin/.codex-plugin/plugin.json")),
        );
        expect([manifest.get("name"), manifest.get("version")]).toEqual([
          codex.get("name"),
          codex.get("version"),
        ]);
        expect(manifest.get("skills")).toEqual([
          "./skills/charts",
          "./skills/decks",
          "./skills/prose",
          "./skills/prose-maintainer",
        ]);
        const other = path.join(tmp, "other");
        fs.mkdirSync(path.join(other, "skills/prose"), { recursive: true });
        fs.writeFileSync(
          path.join(other, "skills/prose/SKILL.md"),
          "Changed.\n",
        );
        const again = yield* Effect.result(buildCandidate(other, dest));
        expect(Result.isFailure(again)).toBe(true);
        if (Result.isFailure(again)) {
          expect(again.failure).toBeInstanceOf(SystemExit);
        }
      }),
    ));

  test("boundaries keep the task regions sorted with three properties", () => {
    const feature = (nid: string) => ({
      type: "Feature",
      properties: {
        NUTS_ID: nid,
        NAME_LATN: `Sjælland ${nid}`,
        CNTR_CODE: nid.slice(0, 2),
        LEVL_CODE: 2,
      },
      geometry: null,
    });
    const geo = () =>
      fromJs({ features: [feature("SE11"), feature("DK02"), feature("DE30")] });
    const out = dict(loads(filterBoundaries(geo(), new Set(["DK02", "SE11"]))));
    const features = out.get("features");
    if (!isList(features)) throw new TypeError("no features");
    expect(
      features.map((f: Py) => dict(dict(f).get("properties")).get("NUTS_ID")),
    ).toEqual(["DK02", "SE11"]);
    expect(new Set(dict(dict(features[0]).get("properties")).keys())).toEqual(
      new Set(["NUTS_ID", "NAME_LATN", "CNTR_CODE"]),
    );
    expect(filterBoundaries(geo(), new Set(["DK02"]))).toContain("Sjælland");
  });

  test("boundary tasks match the prompts and ship no boundaries", () => {
    const named = fs
      .readdirSync(TASKS)
      .filter((task) => {
        const prompt = path.join(TASKS, task, "prompt.txt");
        return (
          fs.existsSync(prompt) &&
          fs.readFileSync(prompt, "utf8").includes("nordic_nuts2.geojson")
        );
      })
      .sort();
    expect(named).toEqual([...NEEDS_BOUNDARIES].sort());
    expect(rglob(TASKS).filter((p) => p.endsWith(".geojson"))).toEqual([]);
  });

  test("usage restore takes back only the writers' calls", () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const file = path.join(tmp, "claude.json");
        const before = dict(
          fromJs({
            "prose:charts": { usageCount: 5, lastUsedAt: 1 },
            "prose:prose": { usageCount: 3, lastUsedAt: 1 },
          }),
        );
        const after = {
          "prose:charts": { usageCount: 9, lastUsedAt: 4 },
          "prose:prose": { usageCount: 5, lastUsedAt: 4 },
          "prose:prose-maintainer": { usageCount: 1, lastUsedAt: 4 },
        };
        fs.writeFileSync(
          file,
          dumps(fromJs({ numStartups: 7, skillUsage: after })),
        );
        const invoked: ReadonlyArray<readonly [Py, number]> = [
          ["prose:charts", 3],
          ["prose", 2],
          ["prose:prose-maintainer", 1],
        ];
        const changed = yield* restoreUsage(before, invoked, file);
        const data = dict(readJsonFile(file));
        const usage = dict(data.get("skillUsage"));
        expect([...changed].sort()).toEqual([
          "prose:charts",
          "prose:prose",
          "prose:prose-maintainer",
        ]);
        expect(pyRepr(usage.get("prose:charts") ?? null)).toBe(
          "{'usageCount': 6, 'lastUsedAt': 4}",
        );
        expect(pyRepr(usage.get("prose:prose") ?? null)).toBe(
          pyRepr(before.get("prose:prose") ?? null),
        );
        expect(usage.has("prose:prose-maintainer")).toBe(false);
        expect(data.get("numStartups")).toBe(7);
      }),
    ));

  test("load checks name the Prose that loaded", () => {
    const home = os.homedir();
    const workspace = path.join(tmp, "ws");
    const skills = `${workspace}/.agents/skills`;
    const text =
      `<skills_instructions>\n- \`r1\` = \`${skills}\`\n- \`r2\` = \`${installed(home)[1]}/0.3.7/skills\`\n` +
      "- charts: House rules for charts (file: r1/charts/SKILL.md)\n" +
      "- other:thing: Unrelated (file: r9/thing/SKILL.md)\n</skills_instructions>";
    const rollout = path.join(tmp, "rollout.jsonl");
    fs.writeFileSync(
      rollout,
      `${dumps(fromJs({ payload: { content: [{ type: "input_text", text }] } }))}\n`,
    );
    const found = codexProse(rollout);
    expect(found).toEqual([`${skills}/charts/SKILL.md`]);
    expect(whichProse(found, skills, home)).toBe("candidate");
    expect(whichProse(found, undefined, home)).toBe("none");
    const inst = [`${installed(home)[0]}/0.3.7`];
    expect(whichProse(inst, undefined, home)).toBe("installed");
    expect(whichProse([...inst, ...found], skills, home)).toBe("both");
  });

  test("blind orders runs as Python's random.Random(seed).shuffle did", () => {
    // Orders printed by CPython 3.14 (and 3.10 and 3.12) for list(map(str, range(10))).
    const cases: ReadonlyArray<readonly [bigint, string]> = [
      [17n, "7305192468"],
      [-3n, "1560947283"],
      [2n ** 70n + 123456789n, "6198745023"],
    ];
    for (const [seed, order] of cases) {
      const runs = Array.from({ length: 10 }, (_, i) => String(i));
      new PyRandom(seed).shuffle(runs);
      expect(runs.join("")).toBe(order);
    }
  });

  test("delivered lists new and changed files only", () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const seat = path.join(tmp, "runs/label/task/seat");
        const ws = path.join(seat, "workspace");
        fs.mkdirSync(path.join(ws, "data"), { recursive: true });
        fs.writeFileSync(path.join(ws, "data/kept.csv"), "a\n");
        fs.writeFileSync(path.join(ws, "data/edited.csv"), "b\n");
        const inputs = new Map<string, Py>(
          rglob(ws)
            .filter((p) => fs.statSync(p).isFile())
            .map((p) => [path.relative(ws, p), digest(p)]),
        );
        fs.writeFileSync(path.join(seat, "inputs.json"), dumps(inputs));
        fs.writeFileSync(path.join(ws, "data/edited.csv"), "changed\n");
        fs.writeFileSync(path.join(ws, "page.html"), "<p>New</p>");
        fs.mkdirSync(path.join(ws, ".venv"));
        fs.writeFileSync(path.join(ws, ".venv/lib.py"), "");
        expect(yield* delivered(seat)).toEqual([
          "data/edited.csv",
          "page.html",
        ]);
      }),
    ));
});

// The tools' flags as argparse read them: the values here are what each tool's run used to get.
describe("tool arguments", () => {
  const values = (argv: ReadonlyArray<string>) =>
    Effect.runSync(parse(SPEC, argv));
  const exit = (argv: ReadonlyArray<string>) => {
    const result = Effect.runSync(Effect.result(parse(SPEC, argv)));
    if (Result.isSuccess(result)) throw new Error("parsed");
    expect(result.failure).toBeInstanceOf(ArgParseExit);
    return result.failure;
  };

  test("positionals, defaults and flags in any order", () => {
    const expected = new Map<string, ArgValue>([
      ["label", "r1"],
      ["seed", 1_000n],
      ["runs", ["a", "-1", "x y"]],
      ["map", true],
      ["parallel", 3n],
      ["work", "w"],
    ]);
    expect(
      values(["r1", "--work", "w", "1_000", "--map", "a", "-1", "x y"]),
    ).toEqual(expected);
    expect(
      values(["--map", "--work=w", "r1", "1_000", "--", "a", "-1", "x y"]),
    ).toEqual(expected);
  });

  test("a unique prefix names its flag", () => {
    expect(values(["--par", "7", "r1", "2", "a"]).get("parallel")).toBe(7n);
    expect(values(["--work=", "r1", "2", "a"]).get("work")).toBe("");
    expect(values(["--work", "x y", "r1", "2", "a"]).get("work")).toBe("x y");
    expect(values(["--work=--x", "r1", "2", "a"]).get("work")).toBe("--x");
  });

  test("help exits zero even after an unknown flag", () => {
    for (const argv of [["-h"], ["--help"], ["--he"], ["--nope", "-h"]]) {
      const failure = exit(argv);
      expect(failure.code).toBe(0);
      expect(failure.stdout).toContain("usage: tool.ts");
    }
  });

  test("usage errors exit two", () => {
    for (const [argv, message] of [
      [["r1", "2"], "the following arguments are required: runs"],
      [["r1", "x", "a"], "argument seed: invalid int value: 'x'"],
      [["r1", "2", "a", "--work"], "argument --work: expected one argument"],
      [
        ["r1", "2", "a", "--work", "--map"],
        "argument --work: expected one argument",
      ],
      [["r1", "2", "a", "--wo", "w"], "ambiguous option: --wo could match"],
      [
        ["r1", "2", "a", "--map=1"],
        "argument --map: ignored explicit argument '1'",
      ],
      [["r1", "2", "a", "--nope"], "unrecognized arguments: --nope"],
    ] as const) {
      const failure = exit(argv);
      expect(failure.code).toBe(2);
      expect(failure.stderr).toContain(`tool.ts: error: ${message}`);
    }
  });

  test("a positional too many is a usage error", () => {
    const one: ParserSpec = {
      prog: "one.ts",
      description: "",
      args: [{ dest: "label" }],
    };
    const result = Effect.runSync(Effect.result(parse(one, ["a", "b"])));
    expect(Result.isFailure(result)).toBe(true);
    if (Result.isFailure(result)) {
      expect(result.failure.stderr).toContain(
        "one.ts: error: unrecognized arguments: b",
      );
    }
  });

  for (const [group, cases] of Object.entries(ARGUMENT_CASES)) {
    for (const { argv, expected } of cases) {
      test(`${group}: ${JSON.stringify(argv)}`, () => {
        if (typeof expected === "string") {
          const failure = exit(argv);
          expect(failure.code).toBe(2);
          expect(failure.stderr).toSatisfy((text: string) =>
            text.endsWith(`tool.ts: error: ${expected}\n`),
          );
        } else {
          expect(Object.fromEntries(values(argv))).toEqual({
            label: "r1",
            seed: 2n,
            map: false,
            parallel: 3n,
            ...expected,
          });
        }
      });
    }
  }
});
