import { describe, expect, test } from "vite-plus/test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { Effect } from "effect";
import type { CliIo } from "../src/index.ts";
import { runSkillListingCli, skillListingVerdict } from "../src/index.ts";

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

describe("skillListingVerdict", () => {
  test("an over-budget listing names the overflow", () => {
    const verdict = skillListingVerdict(
      "[DEBUG] Skill listing over budget: 118 skills, 61418 chars > 30000 budget\n" +
        "[DEBUG] Sending 118 skills via attachment (initial)\n",
    );
    expect(verdict.code).toBe(1);
    expect(verdict.message).toContain("61418 chars > 30000 budget");
  });

  test("a listing within budget passes", () => {
    expect(
      skillListingVerdict(
        "[DEBUG] Sending 124 skills via attachment (initial)\n",
      ),
    ).toEqual({
      code: 0,
      message: "Claude Code lists all 124 skills with their descriptions.",
    });
  });

  test("a log without a listing is inconclusive", () => {
    expect(skillListingVerdict("").code).toBe(2);
  });
});

describe("runSkillListingCli", () => {
  test("reads the debug log of a session started without inherited Claude Code env vars", () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const tempDir = fs.mkdtempSync(
          path.join(os.tmpdir(), "skill-listing-test-"),
        );
        try {
          const claude = makeStandInClaude(
            tempDir,
            `
import * as fs from "node:fs";
for (const key of Object.keys(process.env)) {
  if (key.startsWith("CLAUDECODE") || key.startsWith("CLAUDE_CODE")) {
    console.error("inherited session var: " + key);
    process.exit(1);
  }
}
const idx = process.argv.indexOf("--debug-file");
const logPath = process.argv[idx + 1]!;
fs.writeFileSync(logPath, "[DEBUG] Sending 7 skills via attachment (initial)\\n", "utf-8");
`,
          );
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
          const code = yield* runSkillListingCli(
            {
              env: {
                ...process.env,
                CLAUDE_CLI: claude,
                CLAUDECODE: "1",
                CLAUDE_CODE_ENTRYPOINT: "cli",
              },
            },
            io,
          );
          expect(code).toBe(0);
          expect(stderr).toBe("");
          expect(stdout).toBe(
            "Claude Code lists all 7 skills with their descriptions.\n",
          );
        } finally {
          fs.rmSync(tempDir, { recursive: true, force: true });
        }
      }),
    ));
});
