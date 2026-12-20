import { describe, expect, test } from "vite-plus/test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { Effect } from "effect";
import type { CliIo, TriggerQuery } from "../src/index.ts";
import {
  CODEX_TRIGGER_MAX_TOOLS,
  runCodexTriggerOnce,
  runCodexTriggersCli,
} from "../src/index.ts";

const ENTRY: TriggerQuery = {
  target: "prose",
  query: "Proofread this paragraph",
  should_trigger: true,
};

function eventLine(itemType: string, fields: Record<string, unknown>): string {
  return JSON.stringify({
    type: "item.completed",
    item: { type: itemType, ...fields },
  });
}

function printsCode(lines: ReadonlyArray<string>): string {
  return lines
    .map((line) => `process.stdout.write(${JSON.stringify(`${line}\n`)});`)
    .join("\n");
}

function makeStandInCodex(dir: string, scriptBody: string): string {
  const scriptPath = path.join(dir, "codex-fake.ts");
  fs.writeFileSync(scriptPath, scriptBody, "utf-8");
  if (process.platform === "win32") {
    const cmdPath = path.join(dir, "codex.cmd");
    fs.writeFileSync(
      cmdPath,
      `@echo off\r\n"${process.execPath}" "${scriptPath}" %*\r\n`,
      "utf-8",
    );
    return cmdPath;
  }
  const shPath = path.join(dir, "codex");
  fs.writeFileSync(
    shPath,
    `#!/bin/sh\nexec "${process.execPath}" "${scriptPath}" "$@"\n`,
    "utf-8",
  );
  fs.chmodSync(shPath, 0o755);
  return shPath;
}

async function runStandIn(
  body: string,
  entry: TriggerQuery = ENTRY,
  timeoutMs?: number,
): Promise<boolean> {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "codex-trig-test-"));
  try {
    const codexCli = makeStandInCodex(tempDir, body);
    return await Effect.runPromise(
      runCodexTriggerOnce(entry, { codexCli, timeoutMs }),
    );
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
}

async function runMeasurement(body: string): Promise<{
  readonly code: number;
  readonly stdout: string;
  readonly stderr: string;
  readonly outExists: boolean;
  readonly outJson: unknown;
}> {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "codex-trig-cli-"));
  try {
    const codexCli = makeStandInCodex(tempDir, body);
    const queriesPath = path.join(tempDir, "queries.json");
    const outPath = path.join(tempDir, "out.json");
    fs.writeFileSync(queriesPath, JSON.stringify([ENTRY]), "utf-8");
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
    const code = await Effect.runPromise(
      runCodexTriggersCli([queriesPath, outPath, "--runs", "1"], io, {
        codexCli,
      }),
    );
    const outExists = fs.existsSync(outPath);
    const outJson: unknown = outExists
      ? JSON.parse(fs.readFileSync(outPath, "utf-8"))
      : null;
    return { code, stdout, stderr, outExists, outJson };
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
}

describe("codex-triggers", () => {
  test("a tool call naming the skill counts", async () => {
    const call = eventLine("command_execution", {
      command: "cat /home/me/.agents/skills/prose/SKILL.md",
    });
    expect(await runStandIn(printsCode(["not json", "3", call]))).toBe(true);
  });

  test("a Windows path counts", async () => {
    const call = eventLine("command_execution", {
      command: String.raw`type C:\Users\me\.agents\skills\prose\SKILL.md`,
    });
    expect(await runStandIn(printsCode([call]))).toBe(true);
  });

  test("a Windows command with escaped backslashes counts", async () => {
    const command =
      String.raw`"C:\\Program Files\\PowerShell\\7\\pwsh.exe" -Command ` +
      String.raw`"Get-Content -LiteralPath C:\\Users\\me\\.agents\\skills\\agent-logs\\SKILL.md"`;
    const entry: TriggerQuery = { ...ENTRY, target: "agent-logs" };
    expect(
      await runStandIn(
        printsCode([eventLine("command_execution", { command })]),
        entry,
      ),
    ).toBe(true);
  });

  test("an escaped Windows path to a similarly named skill does not count", async () => {
    const command = String.raw`Get-Content -LiteralPath C:\\Users\\me\\.agents\\skills\\better-prose\\SKILL.md`;
    expect(
      await runStandIn(
        printsCode([eventLine("command_execution", { command })]),
      ),
    ).toBe(false);
  });

  test("a skill whose name ends the same does not count", async () => {
    const call = eventLine("command_execution", {
      command: "cat /home/me/.agents/skills/better-prose/SKILL.md",
    });
    expect(await runStandIn(printsCode([call]))).toBe(false);
  });

  test("text naming the skill does not count", async () => {
    const message = eventLine("agent_message", {
      text: "I would read prose/SKILL.md",
    });
    expect(await runStandIn(printsCode([message]))).toBe(false);
  });

  test("stops counting after the tool limit", async () => {
    const other = eventLine("command_execution", { command: "ls" });
    const late = eventLine("command_execution", {
      command: "cat prose/SKILL.md",
    });
    const lines = [
      ...Array.from({ length: CODEX_TRIGGER_MAX_TOOLS * 2 }, () => other),
      late,
    ];
    expect(await runStandIn(printsCode(lines))).toBe(false);
  });

  test("config warnings leave the full tool budget", async () => {
    const warning = eventLine("error", {
      message: "`[features].multi_agent` is deprecated.",
    });
    const other = eventLine("command_execution", { command: "ls" });
    const last = eventLine("command_execution", {
      command: "cat prose/SKILL.md",
    });
    const lines = [
      warning,
      warning,
      warning,
      ...Array.from({ length: (CODEX_TRIGGER_MAX_TOOLS - 1) * 2 }, () => other),
      last,
    ];
    expect(await runStandIn(printsCode(lines))).toBe(true);
  });

  test("the time limit stops a silent run as a miss", async () => {
    const started = Date.now();
    const found = await runStandIn(
      "await new Promise((resolve) => setTimeout(resolve, 30000));",
      ENTRY,
      200,
    );
    expect(found).toBe(false);
    expect(Date.now() - started).toBeLessThan(10_000);
  });

  test("a measurement scores and reports each query", async () => {
    const call = eventLine("command_execution", {
      command: "cat /home/me/.agents/skills/prose/SKILL.md",
    });
    const result = await runMeasurement(printsCode([call]));
    expect(result.code).toBe(0);
    expect(result.stdout).toBe(
      "1/1  should  prose: Proofread this paragraph\n",
    );
    expect(result.outJson).toEqual([{ ...ENTRY, hits: 1, runs: 1 }]);
  });

  test("a failed turn stops the measurement and names the failure", async () => {
    const warning = eventLine("error", {
      message: "`[features].multi_agent` is deprecated.",
    });
    const failed = JSON.stringify({
      type: "turn.failed",
      error: { message: "You’ve hit your usage limit." },
    });
    const result = await runMeasurement(
      `${printsCode([warning, failed])}\nprocess.exit(1);`,
    );
    expect(result.code).not.toBe(0);
    expect(result.stderr).toContain("You’ve hit your usage limit.");
    expect(result.outExists).toBe(false);
  });

  test("codex failing before any event stops the measurement", async () => {
    const result = await runMeasurement(
      `process.stderr.write("Error: No such file or directory (os error 2)\\n");\nprocess.exit(1);`,
    );
    expect(result.code).not.toBe(0);
    expect(result.stderr).toContain("No such file or directory");
    expect(result.outExists).toBe(false);
  });
});
