import * as fs from "node:fs";
import * as path from "node:path";
import { Effect, Result, Schema } from "effect";
import type { CliIo } from "./stream-lines.ts";
import {
  cleanEnvRecord,
  defaultCliIo,
  endsWithin,
  resolveClaudeCli,
  runTool,
  startChild,
  stopChild,
  tempFolder,
} from "./stream-lines.ts";

const OVER_BUDGET_RE = /Skill listing over budget[^\n]*/u;
const SENT_SKILLS_RE = /Sending (\d+) skills via attachment/u;
const DEFAULT_TIMEOUT_MS = 600_000;

export class SkillListingError extends Schema.TaggedError<
  SkillListingError,
  { readonly brand: unique symbol }
>()("SkillListingError", {
  message: Schema.String,
}) {}

export interface SkillListingVerdict {
  readonly code: 0 | 1 | 2;
  readonly message: string;
}

export interface SkillListingOptions {
  readonly claudeCli?: string | undefined;
  readonly env?: Readonly<Record<string, string | undefined>> | undefined;
  readonly homeDir?: string | undefined;
  readonly timeoutMs?: number | undefined;
}

/**
 * Inspect a Claude Code debug log and decide whether the skill listing fit in
 * its context-window budget.
 */
export function skillListingVerdict(log: string): SkillListingVerdict {
  const over = OVER_BUDGET_RE.exec(log);
  if (over !== null) {
    return {
      code: 1,
      message: `Claude Code drops skill descriptions here (${over[0]}). Raise skillListingBudgetFraction in the Claude settings source, or remove skills.`,
    };
  }
  const sent = SENT_SKILLS_RE.exec(log);
  if (sent !== null) {
    return {
      code: 0,
      message: `Claude Code lists all ${sent[1]} skills with their descriptions.`,
    };
  }
  return {
    code: 2,
    message:
      "The debug log names no skill listing; check that the claude CLI still writes these lines.",
  };
}

/**
 * Run a single headless Claude Code session with `--debug-file` and report
 * whether every installed skill is listed with its description.
 */
export const checkSkillListing = Effect.fn("checkSkillListing")(function* (
  options: SkillListingOptions = {},
) {
  const baseEnv = options.env ?? process.env;
  const env = cleanEnvRecord(
    baseEnv,
    (key) => !key.startsWith("CLAUDECODE") && !key.startsWith("CLAUDE_CODE"),
  );
  const cli = resolveClaudeCli(options.claudeCli, baseEnv, options.homeDir);
  if (cli === undefined) {
    return yield* new SkillListingError({
      message: "claude CLI not found; install it or set CLAUDE_CLI",
    });
  }
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;

  return yield* Effect.gen(function* () {
    const dir = yield* tempFolder("skill-listing-");
    const logPath = path.join(dir, "debug.log");
    const proc = yield* startChild(
      [
        cli,
        "-p",
        "--model",
        "opus",
        "--permission-mode",
        "bypassPermissions",
        "--no-session-persistence",
        "--debug-file",
        logPath,
        "Reply OK.",
      ],
      {
        cwd: dir,
        env,
        stdin: "ignore",
        stderrPath: path.join(dir, "stderr.log"),
        stop: (child) => stopChild(child),
      },
    );
    if (!(yield* endsWithin(proc, timeoutMs))) {
      return yield* new SkillListingError({
        message: `claude timed out after ${String(Math.round(timeoutMs / 1000))} seconds`,
      });
    }
    return skillListingVerdict(
      fs.existsSync(logPath) ? fs.readFileSync(logPath, "utf-8") : "",
    );
  }).pipe(
    Effect.scoped,
    Effect.catchTag("ChildError", ({ message }) =>
      Effect.fail(new SkillListingError({ message })),
    ),
  );
});

export const runSkillListingCli = Effect.fn("runSkillListingCli")(function* (
  options: SkillListingOptions = {},
  io: CliIo = defaultCliIo,
) {
  const result = yield* Effect.result(checkSkillListing(options));
  if (Result.isFailure(result)) {
    io.stderr(`${result.failure.message}\n`);
    return 2;
  }
  const { code, message } = result.success;
  if (code === 0) {
    io.stdout(`${message}\n`);
  } else {
    io.stderr(`${message}\n`);
  }
  return code;
});

if (import.meta.main) {
  await runTool(runSkillListingCli());
}
