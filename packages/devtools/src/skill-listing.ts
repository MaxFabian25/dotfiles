import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { Effect, Result, Schema } from "effect";
import type { CliIo } from "./stream-lines.ts";
import {
  cleanEnvRecord,
  defaultCliIo,
  raceTimeout,
  resolveClaudeCli,
  wrapWindowsCmd,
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

  return yield* Effect.tryPromise({
    try: async (signal) => {
      const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "skill-listing-"));
      try {
        const logPath = path.join(tempDir, "debug.log");
        const rawCmd = [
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
        ];
        const { command, isWindowsCmd } = wrapWindowsCmd(rawCmd, env);
        const proc = Bun.spawn(command, {
          cwd: tempDir,
          env,
          stdin: "ignore",
          stdout: "ignore",
          stderr: "ignore",
          ...(isWindowsCmd ? { windowsVerbatimArguments: true } : {}),
        });
        const onAbort = (): void => {
          try {
            proc.kill("SIGKILL");
          } catch {
            // already exited
          }
        };
        signal.addEventListener("abort", onAbort, { once: true });
        try {
          const raced = await raceTimeout(proc.exited, timeoutMs);
          if (raced.timedOut) {
            onAbort();
            await proc.exited;
            throw new SkillListingError({
              message: `claude timed out after ${String(Math.round(timeoutMs / 1000))} seconds`,
            });
          }
        } finally {
          signal.removeEventListener("abort", onAbort);
        }
        const text =
          fs.existsSync(logPath) && fs.statSync(logPath).isFile()
            ? new TextDecoder("utf-8").decode(fs.readFileSync(logPath))
            : "";
        return skillListingVerdict(text);
      } finally {
        fs.rmSync(tempDir, { recursive: true, force: true });
      }
    },
    catch: (error) =>
      error instanceof SkillListingError
        ? error
        : new SkillListingError({
            message: error instanceof Error ? error.message : String(error),
          }),
  });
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
  const code = await Effect.runPromise(runSkillListingCli());
  process.exit(code);
}
