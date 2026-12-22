import { describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { isPlainRecord } from "@dotfiles/core";
import { decodeJson } from "@dotfiles/platform";
import { makeTempDir, removeTempDir } from "@dotfiles/platform/testing";
import { Effect, Fiber, Result } from "effect";
import { TestClock } from "effect/testing";
import type { CliIo, SkillTriggerRunResult } from "../src/index.ts";
import {
  SessionFailedError,
  matchesSkillTarget,
  measureSkillTriggers,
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
await new Promise((resolve) => setTimeout(resolve, 60000));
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
await new Promise((resolve) => setTimeout(resolve, 60000));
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
await new Promise((resolve) => setTimeout(resolve, 60000));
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
            neg_hit: 1,
            neg_n: 2,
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
