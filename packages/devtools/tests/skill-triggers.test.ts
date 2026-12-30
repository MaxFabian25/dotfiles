import { describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { isPlainRecord } from "@dotfiles/core";
import { decodeJson } from "@dotfiles/platform";
import { makeTempDir, removeTempDir } from "@dotfiles/platform/testing";
import { Effect, Fiber, Result } from "effect";
import { TestClock } from "effect/testing";
import type {
  CliIo,
  MeasureSkillTriggersOptions,
  SkillTriggerRunResult,
} from "../src/index.ts";
import {
  SessionFailedError,
  formatSkillTriggerSummary,
  matchesSkillTarget,
  measureSkillTriggers,
  parseSkillTriggersArgs,
  readSessionModel,
  runSkillTriggerOnce,
  runSkillTriggersCli,
} from "../src/index.ts";

function makeStandInClaude(dir: string, scriptBody: string): string {
  const scriptPath = path.join(dir, "claude-fake.ts");
  fs.writeFileSync(scriptPath, scriptBody, "utf-8");
  if (process.platform === "win32") {
    const cmdPath = path.join(dir, "claude.cmd");
    fs.writeFileSync(
      cmdPath,
      `@echo off\r\n"${process.execPath}" "${scriptPath}" %*\r\n`,
      "utf-8",
    );
    return cmdPath;
  }
  const shPath = path.join(dir, "claude");
  fs.writeFileSync(
    shPath,
    `#!/bin/sh\nexec "${process.execPath}" "${scriptPath}" "$@"\n`,
    "utf-8",
  );
  fs.chmodSync(shPath, 0o755);
  return shPath;
}

const FAKE_SCRIPT = `
import * as fs from "node:fs";
const emit = (v: unknown) => process.stdout.write(JSON.stringify(v) + "\\n");
const stream = (event: unknown) => emit({ type: "stream_event", event });
emit({ type: "system", subtype: "init" });
stream({ type: "content_block_start", content_block: { type: "tool_use", name: "Skill" } });
stream({ type: "content_block_delta", delta: { partial_json: '{"skill": "prose:' } });
stream({ type: "content_block_delta", delta: { partial_json: 'prose"}' } });
stream({ type: "content_block_stop" });
const mode = process.argv[process.argv.indexOf("--permission-mode") + 1]!;
const model = process.argv[process.argv.indexOf("--model") + 1]!;
emit({ type: "result", is_error: false, result: mode + " " + model + " " + JSON.stringify(fs.readdirSync(".")) });
`;

const REFUSAL =
  "API Error: Request rejected (429) · All credentials for model claude-fable-5-2 are cooling down (last " +
  "error: rate_limit_error: This request would exceed your account's rate limit. Please try again later.) " +
  "(reset after 28m47s)";

const REFUSED_SCRIPT = `
const emit = (v: unknown) => process.stdout.write(JSON.stringify(v) + "\\n");
emit({ type: "system", subtype: "init" });
emit({ type: "result", subtype: "success", is_error: true, result: ${JSON.stringify(REFUSAL)} });
process.exit(1);
`;

const FIVE_TOOLS_SCRIPT = `
const emit = (v: unknown) => process.stdout.write(JSON.stringify(v) + "\\n");
for (let i = 0; i < 5; i += 1) {
  emit({ type: "stream_event", event: { type: "content_block_start", content_block: { type: "tool_use", name: "Read" } } });
}
await new Promise((resolve) => setTimeout(resolve, 3_600_000));
`;

const CRASHED_SCRIPT = `
process.stdout.write(JSON.stringify({ type: "system", subtype: "init" }) + "\\n");
process.stderr.write("Invalid API key · Please run /login\\n");
process.exit(3);
`;

// With a limit, the test clock reaches it once the session has written the file "printed".
async function runWithStandIn(
  source: string,
  limitOncePrintedSec?: number,
): Promise<SkillTriggerRunResult> {
  const tempDir = makeTempDir("skill-trig-test-");
  try {
    const binDir = path.join(tempDir, "bin");
    const probeDir = path.join(tempDir, "probe");
    fs.mkdirSync(binDir);
    fs.mkdirSync(probeDir);
    const claudeCli = makeStandInClaude(binDir, source);
    const options = { claudeCli, permissionMode: "default", model: "fable" };
    if (limitOncePrintedSec === undefined) {
      return await Effect.runPromise(
        runSkillTriggerOnce("Proofread this paragraph", probeDir, {
          ...options,
          terminateWaitMs: 500,
        }),
      );
    }
    return await Effect.gen(function* () {
      const running = yield* Effect.forkChild(
        runSkillTriggerOnce("Proofread this paragraph", probeDir, {
          ...options,
          timeoutMs: limitOncePrintedSec * 1000,
        }),
      );
      yield* Effect.promise(async () => {
        while (!fs.existsSync(path.join(probeDir, "printed"))) {
          await Bun.sleep(10);
        }
      });
      yield* TestClock.adjust(limitOncePrintedSec * 1000);
      return yield* Fiber.join(running);
    }).pipe(Effect.provide(TestClock.layer()), Effect.runPromise);
  } finally {
    try {
      removeTempDir(tempDir);
    } catch {
      // Windows may briefly hold the stand-in directory open after process exit.
    }
  }
}

// Prints an event, and writes the file "printed" once a line too long for the pipe has gone too, so that the event has
// been read by then.
const printsAndWaits = (event: Readonly<Record<string, unknown>>) => `
import * as fs from "node:fs";
process.stdout.write(${JSON.stringify(`${JSON.stringify(event)}\n`)} + "x".repeat(8_000_000) + "\\n", () => {
  fs.writeFileSync("printed", "");
});
await new Promise((resolve) => setTimeout(resolve, 3_600_000));
`;

describe("runSkillTriggerOnce", () => {
  test("records the skills a session loads", async () => {
    const result = await runWithStandIn(FAKE_SCRIPT);
    expect(result.skills).toEqual(["prose:prose"]);
    expect(result.tools).toEqual(["Skill"]);
    expect(result.end).toBe("result");
    expect(result.text).toBe("default fable []");
    expect(matchesSkillTarget("prose", result.skills)).toBe(true);
    expect(matchesSkillTarget("pros", result.skills)).toBe(false);
  });

  test("a session ending in an error fails instead of counting as a miss", async () => {
    let caught: unknown;
    try {
      await runWithStandIn(REFUSED_SCRIPT);
    } catch (err) {
      caught = err;
    }
    expect(String(caught)).toContain(
      `The session for 'Proofread this paragraph' failed: ${REFUSAL}`,
    );
  });

  test("an error result without result text uses errors, stderr, or subtype", async () => {
    const cases: ReadonlyArray<
      readonly [ReadonlyArray<string>, string, string]
    > = [
      [
        ["Invalid config file", "Org config refused"],
        "Bad JSON",
        "Invalid config file; Org config refused",
      ],
      [[], "Bad JSON", "Bad JSON"],
      [[], "", "error_during_execution"],
    ];

    for (const [errors, stderr, expectedReason] of cases) {
      const script = `
const emit = (v: unknown) => process.stdout.write(JSON.stringify(v) + "\\n");
process.stderr.write(${JSON.stringify(`${stderr}\n`)});
emit({ type: "stream_event", event: { type: "content_block_start", content_block: { type: "text" } } });
emit({ type: "result", subtype: "error_during_execution", is_error: true, errors: ${JSON.stringify(errors)} });
await new Promise((resolve) => setTimeout(resolve, 3_600_000));
`;
      let caught: unknown;
      try {
        await runWithStandIn(script);
      } catch (err) {
        caught = err;
      }
      expect(String(caught)).toContain(
        `The session for 'Proofread this paragraph' failed: ${expectedReason}`,
      );
    }
  });

  test("a session stopped at the tool limit counts", async () => {
    const result = await runWithStandIn(FIVE_TOOLS_SCRIPT);
    expect(result).toEqual({
      tools: ["Read", "Read", "Read", "Read", "Read"],
      skills: [],
      end: "limit",
    });
  });

  test("a skill loaded by the last call within the limit is recorded", async () => {
    const skillCall = FAKE_SCRIPT.slice(
      FAKE_SCRIPT.indexOf("stream({"),
      FAKE_SCRIPT.indexOf("const mode"),
    );
    const result = await runWithStandIn(`
const emit = (v: unknown) => process.stdout.write(JSON.stringify(v) + "\\n");
const stream = (event: unknown) => emit({ type: "stream_event", event });
for (let i = 0; i < 4; i += 1) {
  stream({ type: "content_block_start", content_block: { type: "tool_use", name: "Read" } });
  stream({ type: "content_block_stop" });
}
${skillCall}
await new Promise((resolve) => setTimeout(resolve, 3_600_000));
`);
    expect(result).toEqual({
      tools: ["Read", "Read", "Read", "Read", "Skill"],
      skills: ["prose:prose"],
      end: "limit",
    });
  });

  test("an unanswered session at the time limit reports its last retry", async () => {
    const cases: ReadonlyArray<readonly [number | null, string, string]> = [
      [429, "rate_limit", "status 429: rate_limit"],
      [null, "unknown", "a connection error: unknown"],
    ];

    for (const [status, error, cause] of cases) {
      const script = printsAndWaits({
        type: "system",
        subtype: "api_retry",
        attempt: 3,
        max_retries: 10,
        retry_delay_ms: 8000,
        error_status: status,
        error,
      });
      let caught: unknown;
      try {
        await runWithStandIn(script, 2);
      } catch (err) {
        caught = err;
      }
      expect(String(caught)).toContain(
        `The session for 'Proofread this paragraph' had no answer from the model within 2 seconds. Its last retry followed ${cause}.`,
      );
    }
  });

  test("a session stopped at the time limit after an answer counts", async () => {
    const script = printsAndWaits({
      type: "stream_event",
      event: { type: "content_block_start", content_block: { type: "text" } },
    });
    const result = await runWithStandIn(script, 2);
    expect(result).toEqual({ tools: [], skills: [], end: "limit" });
  });

  test("a session exiting without a result reports its exit status and stderr", async () => {
    let caught: unknown;
    try {
      await runWithStandIn(CRASHED_SCRIPT);
    } catch (err) {
      caught = err;
    }
    expect(String(caught)).toContain(
      "claude exited with status 3 on 'Proofread this paragraph' before its result: Invalid API key · Please run /login",
    );
  });
});

describe("readSessionModel and measureSkillTriggers", () => {
  test("reads the model from ~/.claude/settings.json with opus fallback", () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "session-model-"));
    try {
      expect(readSessionModel(tempDir)).toBe("opus");
      fs.mkdirSync(path.join(tempDir, ".claude"));
      const settingsPath = path.join(tempDir, ".claude", "settings.json");
      const cases: ReadonlyArray<readonly [string, string]> = [
        ['{"model": "claude-fable-5-2"}', "claude-fable-5-2"],
        ["{}", "opus"],
        ['{"model": 7}', "opus"],
        ["not json", "opus"],
        ["[]", "opus"],
      ];
      for (const [text, expected] of cases) {
        fs.writeFileSync(settingsPath, text, "utf-8");
        expect(readSessionModel(tempDir)).toBe(expected);
      }
    } finally {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });

  test("counts hits on should-trigger queries apart from near-miss false triggers", () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const tempDir = fs.mkdtempSync(
          path.join(os.tmpdir(), "skill-trig-measure-"),
        );
        try {
          const items = [
            {
              query: "Proofread this",
              target: "prose",
              should_trigger: true,
            },
            {
              query: "Write a poem",
              target: "prose",
              should_trigger: false,
            },
            {
              query: "Fix my essay",
              target: "prose",
              should_trigger: false,
            },
          ];
          const loaded: Record<string, ReadonlyArray<string>> = {
            "Proofread this": ["prose:prose"],
            "Write a poem": ["prose:prose"],
            "Fix my essay": [],
          };
          const queriesPath = path.join(tempDir, "queries.json");
          const outPath = path.join(tempDir, "out.json");
          fs.writeFileSync(queriesPath, JSON.stringify(items), "utf-8");

          const measurement = yield* measureSkillTriggers({
            queriesPath,
            outPath,
            runs: 1,
            model: "m",
            runOne: (query) =>
              Effect.succeed({
                tools: [],
                skills: loaded[query] ?? [],
                end: "result" as const,
              }),
          });
          expect(measurement.model).toBe("m");
          expect(measurement.summary["prose"]).toEqual({
            pos_hit: 1,
            pos_n: 1,
            pos_cut: 0,
            neg_hit: 1,
            neg_n: 2,
            neg_cut: 0,
          });
          const rawRows: unknown = decodeJson(
            fs.readFileSync(outPath, "utf-8"),
          );
          expect(Array.isArray(rawRows)).toBe(true);
          const triggered = Array.isArray(rawRows)
            ? rawRows.map((r) => (isPlainRecord(r) ? r["triggered"] : null))
            : [];
          expect(triggered).toEqual([true, true, false]);
        } finally {
          fs.rmSync(tempDir, { recursive: true, force: true });
        }
      }),
    ));

  test("a failed session stops the measurement and writes no output file", () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const tempDir = fs.mkdtempSync(
          path.join(os.tmpdir(), "skill-trig-fail-"),
        );
        try {
          const items = [
            {
              query: "Proofread this",
              target: "prose",
              should_trigger: true,
            },
            {
              query: "Write a poem",
              target: "prose",
              should_trigger: false,
            },
          ];
          const queriesPath = path.join(tempDir, "queries.json");
          const outPath = path.join(tempDir, "out.json");
          fs.writeFileSync(queriesPath, JSON.stringify(items), "utf-8");

          let stdout = "";
          let stderr = "";
          const io: CliIo = {
            stdout: (s) => {
              stdout += s;
            },
            stderr: (s) => {
              stderr += s;
            },
          };

          const exit = yield* Effect.result(
            measureSkillTriggers({
              queriesPath,
              outPath,
              runs: 1,
              model: "m",
              runOne: (query) =>
                query === "Write a poem"
                  ? Effect.fail(
                      new SessionFailedError({
                        message: "API Error: Request rejected (429)",
                      }),
                    )
                  : Effect.succeed({
                      tools: [],
                      skills: [],
                      end: "result" as const,
                    }),
            }),
          );
          expect(Result.isFailure(exit)).toBe(true);
          expect(fs.existsSync(outPath)).toBe(false);

          const cliCode = yield* runSkillTriggersCli(
            [queriesPath, outPath, "--runs", "1", "--model", "m"],
            io,
            { claudeCli: path.join(tempDir, "missing-claude") },
          );
          expect(cliCode).toBe(1);
          expect(stdout).toBe("");
          expect(stderr).toContain(`so ${outPath} was not written.`);
          expect(fs.existsSync(outPath)).toBe(false);
        } finally {
          fs.rmSync(tempDir, { recursive: true, force: true });
        }
      }),
    ));
});

const FINISHED: SkillTriggerRunResult = {
  tools: [],
  skills: [],
  end: "result",
};
const CUT_OFF: SkillTriggerRunResult = {
  tools: ["Read"],
  skills: [],
  end: "limit",
};
const HIT_THEN_CUT_OFF: SkillTriggerRunResult = {
  tools: ["Skill", "Read"],
  skills: ["prose:prose"],
  end: "limit",
};

async function measureInput(
  input: unknown,
  runOne: NonNullable<MeasureSkillTriggersOptions["runOne"]>,
  options: Partial<MeasureSkillTriggersOptions> = {},
) {
  const dir = makeTempDir("skill-trig-cut-");
  try {
    const queriesPath = path.join(dir, "in.json");
    const outPath = path.join(dir, "out.json");
    fs.writeFileSync(queriesPath, JSON.stringify(input), "utf-8");
    const measurement = await Effect.runPromise(
      measureSkillTriggers({
        queriesPath,
        outPath,
        runs: 1,
        model: "m",
        runOne,
        ...options,
      }),
    );
    const saved: unknown = decodeJson(fs.readFileSync(outPath, "utf-8"));
    return { lines: formatSkillTriggerSummary(measurement), saved };
  } finally {
    removeTempDir(dir);
  }
}

const REPEAT =
  "To repeat only the cut-off runs, run this tool with --rerun-cut-off OUT.json NEW.json. A higher --max-tools helps a run that reached the tool limit, but not one that reached the time limit.";
const CUT_OFF_MEANS =
  "A run is cut off when it reaches the tool or time limit before it uses the skill. It is neither a hit nor a miss, so no rate counts it.";

describe("cut-off runs", () => {
  const measureOutcomes = (
    positive: ReadonlyArray<SkillTriggerRunResult>,
    negative: ReadonlyArray<SkillTriggerRunResult>,
  ) => {
    const outcomes = [...positive, ...negative];
    return measureInput(
      outcomes.map((_, index) => ({
        target: "prose",
        query: String(index),
        should_trigger: index < positive.length,
      })),
      (query) => Effect.succeed(outcomes[Number(query)] ?? FINISHED),
    );
  };

  test("stand beside the rates, and a skill used before the cut is a hit", async () => {
    const { lines } = await measureOutcomes(
      [HIT_THEN_CUT_OFF, FINISHED, CUT_OFF, CUT_OFF],
      [HIT_THEN_CUT_OFF, FINISHED, FINISHED, CUT_OFF],
    );
    expect(lines).toEqual([
      "model: m",
      "prose: should-trigger 1/2, 2 cut off; near-miss false triggers 1/3, 1 cut off",
      CUT_OFF_MEANS,
      REPEAT,
    ]);
  });

  test("leave the rate unknown when no run settled", async () => {
    const { lines } = await measureOutcomes([CUT_OFF, CUT_OFF], [CUT_OFF]);
    expect(lines).toEqual([
      "model: m",
      "prose: should-trigger unknown, all 2 cut off; near-miss false triggers unknown, all 1 cut off",
      CUT_OFF_MEANS,
      "Unknown means that every run was cut off, so this measurement doesn't show whether the skill triggers. Don't read it as 0.",
      REPEAT,
    ]);
  });

  test("need no explanation when there are none", async () => {
    const { lines } = await measureOutcomes([HIT_THEN_CUT_OFF, FINISHED], []);
    expect(lines).toEqual([
      "model: m",
      "prose: should-trigger 1/2, 0 cut off; near-miss false triggers 0/0, 0 cut off",
    ]);
  });

  test("are the only saved runs that a rerun repeats", async () => {
    const row = (query: string, rest: object) => ({
      target: "prose",
      query,
      should_trigger: true,
      run: 1,
      model: "saved-model",
      triggered: false,
      ...rest,
    });
    const { model: _model, ...withoutModel } = row("no end or model", {
      tools: [],
      skills: [],
    });
    const settled = [
      row("miss", { ...FINISHED, text: "Done" }),
      row("hit", { ...HIT_THEN_CUT_OFF, triggered: true }),
      row("hit without end", { tools: [], skills: ["prose"], triggered: true }),
    ];
    const repeated: Array<string> = [];
    const { lines, saved } = await measureInput(
      [
        row("cut off", { ...CUT_OFF, kind: "explicit" }),
        ...settled,
        withoutModel,
        row("failed", { ...FINISHED, error: true }),
      ],
      (query, _folder, options) => {
        repeated.push(`${query} on ${String(options.model)}`);
        return Effect.succeed(
          query === "cut off" ? HIT_THEN_CUT_OFF : FINISHED,
        );
      },
      { rerunCutOff: true, model: undefined },
    );
    expect(repeated.toSorted()).toEqual([
      "cut off on saved-model",
      "failed on saved-model",
      "no end or model on opus",
    ]);
    expect(lines).toEqual([
      "model: saved-model, opus",
      "prose: should-trigger 3/6, 0 cut off; near-miss false triggers 0/0, 0 cut off",
    ]);
    expect(saved).toEqual([
      row("cut off", { ...HIT_THEN_CUT_OFF, triggered: true }),
      ...settled,
      { ...withoutModel, ...FINISHED, model: "opus" },
      row("failed", FINISHED),
    ]);
  });

  test("get more tool calls and turns from --max-tools", async () => {
    const dir = makeTempDir("skill-trig-cli-");
    try {
      const claudeCli = makeStandInClaude(
        dir,
        `
const emit = (v: unknown) => process.stdout.write(JSON.stringify(v) + "\\n");
for (let i = 0; i < 8; i += 1) {
  emit({ type: "stream_event", event: { type: "content_block_start", content_block: { type: "tool_use", name: "Read" } } });
}
emit({ type: "result", is_error: false, result: process.argv[process.argv.indexOf("--max-turns") + 1] });
`,
      );
      const earlier = path.join(dir, "earlier.json");
      const out = path.join(dir, "out.json");
      const saved = {
        target: "prose",
        query: "Proofread this",
        should_trigger: true,
        run: 0,
        model: "m",
        ...CUT_OFF,
        triggered: false,
      };
      fs.writeFileSync(earlier, JSON.stringify([saved]), "utf-8");
      let printed = "";
      const io: CliIo = {
        stdout: (text) => {
          printed += text;
        },
        stderr: (text) => {
          printed += text;
        },
      };
      const code = await Effect.runPromise(
        runSkillTriggersCli(
          ["--rerun-cut-off", earlier, out, "--max-tools", "9"],
          io,
          { claudeCli },
        ),
      );
      expect(printed).toBe(
        "model: m\nprose: should-trigger 0/1, 0 cut off; near-miss false triggers 0/0, 0 cut off\n",
      );
      expect(code).toBe(0);
      expect(decodeJson(fs.readFileSync(out, "utf-8"))).toEqual([
        {
          ...saved,
          tools: Array.from({ length: 8 }, () => "Read"),
          end: "result",
          text: "10",
        },
      ]);
    } finally {
      removeTempDir(dir);
    }
  });

  test("a rerun refuses what the saved runs already settle", () => {
    for (const extra of [
      ["--runs", "3"],
      ["--model", "m"],
    ]) {
      expect(
        parseSkillTriggersArgs(["--rerun-cut-off", "a", "b", ...extra]),
      ).toHaveProperty("error");
    }
    expect(parseSkillTriggersArgs(["a", "b", "--max-tools", "0"])).toEqual({
      error: "--max-tools requires a positive integer",
    });
  });
});

describe("the results file", () => {
  const settledRow = (query: string) => ({
    target: "prose",
    query,
    should_trigger: true,
    run: 0,
    model: "m",
    ...FINISHED,
    triggered: false,
  });
  const rerun = async (earlier: string, out: string, claudeCli?: string) => {
    let err = "";
    const code = await Effect.runPromise(
      runSkillTriggersCli(
        ["--rerun-cut-off", earlier, out],
        {
          stdout: () => undefined,
          stderr: (text) => {
            err += text;
          },
        },
        { claudeCli },
      ),
    );
    return { code, err };
  };

  test("never replaces the file that the runs come from", async () => {
    const dir = makeTempDir("skill-trig-same-");
    try {
      const started = path.join(dir, "started");
      const claudeCli = makeStandInClaude(
        dir,
        `require("node:fs").writeFileSync(${JSON.stringify(started)}, "");`,
      );
      const earlier = path.join(dir, "earlier.json");
      const text = JSON.stringify([{ ...settledRow("q"), ...CUT_OFF }]);
      fs.writeFileSync(earlier, text, "utf-8");
      const hardLink = path.join(dir, "hard.json");
      fs.linkSync(earlier, hardLink);
      const names = [
        earlier,
        path.relative(process.cwd(), earlier),
        [dir, "..", path.basename(dir), "earlier.json"].join(path.sep),
        hardLink,
      ];
      if (process.platform !== "win32") {
        const link = path.join(dir, "link.json");
        fs.symlinkSync(earlier, link);
        names.push(link);
      }
      for (const out of names) {
        const { code, err } = await rerun(earlier, out, claudeCli);
        expect({ out, code }).toEqual({ out, code: 2 });
        expect(err).toContain("is the same file as");
      }
      expect(fs.existsSync(started)).toBe(false);
      expect(fs.readFileSync(earlier, "utf-8")).toBe(text);
    } finally {
      removeTempDir(dir);
    }
  });

  test("a rerun of a file without runs fails and says so", async () => {
    const dir = makeTempDir("skill-trig-empty-");
    try {
      const earlier = path.join(dir, "earlier.json");
      fs.writeFileSync(earlier, "[]", "utf-8");
      const { code, err } = await rerun(earlier, path.join(dir, "out.json"));
      expect(code).toBe(1);
      expect(err).toContain(`The earlier results ${earlier} hold no runs.`);
    } finally {
      removeTempDir(dir);
    }
  });

  // Windows has neither the file size limit nor /dev/null, and restricts links.
  const testPosix = test.skipIf(process.platform === "win32");

  testPosix("stays whole when a write fails halfway", () => {
    const dir = makeTempDir("skill-trig-full-");
    try {
      const earlier = path.join(dir, "earlier.json");
      const out = path.join(dir, "out.json");
      const text = JSON.stringify([settledRow("q".repeat(8_000))]);
      fs.writeFileSync(earlier, text, "utf-8");
      fs.writeFileSync(out, "old results", "utf-8");
      const run = Bun.spawnSync(
        [
          "sh",
          "-c",
          'ulimit -f 2 && exec "$@"',
          "sh",
          process.execPath,
          "--no-env-file",
          `--config=${os.devNull}`,
          path.resolve(import.meta.dir, "../src/skill-triggers.ts"),
          "--rerun-cut-off",
          earlier,
          out,
        ],
        {
          env: {
            HOME: dir,
            PATH: process.env["PATH"],
            BUN_RUNTIME_TRANSPILER_CACHE_PATH: "0",
          },
        },
      );
      expect(run.exitCode).toBe(1);
      expect(run.stderr.toString()).toContain(`Cannot write output ${out}: `);
      expect(fs.readFileSync(out, "utf-8")).toBe("old results");
      expect(fs.readFileSync(earlier, "utf-8")).toBe(text);
      expect(fs.readdirSync(dir).toSorted()).toEqual([
        "earlier.json",
        "out.json",
      ]);
    } finally {
      removeTempDir(dir);
    }
  });

  testPosix("goes through a link or into a device", async () => {
    const dir = makeTempDir("skill-trig-link-");
    try {
      const earlier = path.join(dir, "earlier.json");
      const target = path.join(dir, "target.json");
      const link = path.join(dir, "link.json");
      fs.writeFileSync(earlier, JSON.stringify([settledRow("q")]), "utf-8");
      fs.writeFileSync(target, "old results", "utf-8");
      fs.symlinkSync(target, link);
      expect(await rerun(earlier, link)).toEqual({ code: 0, err: "" });
      expect(fs.lstatSync(link).isSymbolicLink()).toBe(true);
      expect(decodeJson(fs.readFileSync(target, "utf-8"))).toEqual([
        settledRow("q"),
      ]);
      expect(await rerun(earlier, os.devNull)).toEqual({ code: 0, err: "" });
    } finally {
      removeTempDir(dir);
    }
  });
});
