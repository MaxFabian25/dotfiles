import { describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { isWslHost } from "@dotfiles/core";
import { decodeJson } from "@dotfiles/platform";
import { makeTempDir, removeTempDir } from "@dotfiles/platform/testing";
import { Effect } from "effect";
import type {
  CliIo,
  CodexTriggerEnd,
  CodexTriggerRunOptions,
  TriggerQuery,
} from "../src/index.ts";
import {
  CODEX_TRIGGER_MAX_TOOLS,
  formatCodexTriggerSummary,
  measureCodexTriggers,
  parseCodexTriggersArgs,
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
): Promise<CodexTriggerEnd> {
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
    expect(await runStandIn(printsCode(["not json", "3", call]))).toBe("skill");
  });

  test("a Windows path counts", async () => {
    const call = eventLine("command_execution", {
      command: String.raw`type C:\Users\me\.agents\skills\prose\SKILL.md`,
    });
    expect(await runStandIn(printsCode([call]))).toBe("skill");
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
    ).toBe("skill");
  });

  test("an escaped Windows path to a similarly named skill does not count", async () => {
    const command = String.raw`Get-Content -LiteralPath C:\\Users\\me\\.agents\\skills\\better-prose\\SKILL.md`;
    expect(
      await runStandIn(
        printsCode([eventLine("command_execution", { command })]),
      ),
    ).toBe("result");
  });

  test("a skill whose name ends the same does not count", async () => {
    const call = eventLine("command_execution", {
      command: "cat /home/me/.agents/skills/better-prose/SKILL.md",
    });
    expect(await runStandIn(printsCode([call]))).toBe("result");
  });

  test.each([
    [
      "a list in braces",
      "cat skills/{prose,unslop}/SKILL.md",
      "---\nname: prose\ndescription: Edit text\n---\n",
    ],
    [
      "a loop",
      'for s in unslop prose; do cat "$s/SKILL.md"; done',
      "---\r\nname: prose\r\ndescription: Edit text\r\n",
    ],
    ["a quoted name", "cat */SKILL.md", '---\nname: "prose"\n---\n'],
  ])("a command that prints the skill counts: %s", async (_, command, text) => {
    const call = eventLine("command_execution", {
      command,
      aggregated_output: `# Another page\n${text}`,
    });
    expect(await runStandIn(printsCode([call]))).toBe("skill");
  });

  test.each([
    "---\nname: prose-review\n---\n",
    "---\nname: my-prose\n---\n",
    "name: charts\nname: prose\nname: unslop\n",
    "- prose: Edit text. Its header says name: prose\n",
  ])(
    "a command that prints something else does not count: %j",
    async (text) => {
      const call = eventLine("command_execution", {
        command: "cat skills/{other,unslop}/SKILL.md",
        aggregated_output: text,
      });
      expect(await runStandIn(printsCode([call]))).toBe("result");
    },
  );

  test("text naming the skill does not count", async () => {
    const message = eventLine("agent_message", {
      text: "I would read prose/SKILL.md",
    });
    expect(await runStandIn(printsCode([message]))).toBe("result");
  });

  test("a run that reaches the tool limit is cut off, whatever comes later", async () => {
    const other = eventLine("command_execution", { command: "ls" });
    const late = eventLine("command_execution", {
      command: "cat prose/SKILL.md",
    });
    const lines = [
      ...Array.from({ length: CODEX_TRIGGER_MAX_TOOLS * 2 }, () => other),
      late,
    ];
    expect(await runStandIn(printsCode(lines))).toBe("limit");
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
    expect(await runStandIn(printsCode(lines))).toBe("skill");
  });

  test("plan and progress events leave the full tool budget", async () => {
    const plan = (type: string) =>
      JSON.stringify({
        type,
        item: {
          type: "todo_list",
          items: [{ text: "Read prose/SKILL.md", completed: false }],
        },
      });
    const command = (type: string, text: string) =>
      JSON.stringify({
        type,
        item: { type: "command_execution", command: text },
      });
    const events = Array.from({ length: CODEX_TRIGGER_MAX_TOOLS - 1 }, () => [
      command("item.started", "ls"),
      command("item.updated", "ls"),
      command("item.updated", "ls"),
      command("item.completed", "ls"),
      plan("item.updated"),
    ]).flat();
    const lines = [plan("item.started"), ...events, plan("item.completed")];
    expect(await runStandIn(printsCode(lines))).toBe("result");
    expect(
      await runStandIn(
        printsCode([...lines, command("item.started", "cat prose/SKILL.md")]),
      ),
    ).toBe("skill");
    const oneMore = [
      command("item.started", "ls"),
      command("item.completed", "ls"),
    ];
    expect(await runStandIn(printsCode([...lines, ...oneMore]))).toBe("limit");
  });

  test("a run that reaches the time limit is cut off", async () => {
    const found = await runStandIn(
      "await new Promise((resolve) => setTimeout(resolve, 3_600_000));",
      ENTRY,
      200,
    );
    expect(found).toBe("limit");
  });

  test("a measurement scores and reports each query", async () => {
    const call = eventLine("command_execution", {
      command: "cat /home/me/.agents/skills/prose/SKILL.md",
    });
    const result = await runMeasurement(printsCode([call]));
    expect(result.code).toBe(0);
    expect(result.stdout).toBe(
      "1/1, 0 cut off  should  prose: Proofread this paragraph\n",
    );
    expect(result.outJson).toEqual([{ ...ENTRY, ends: ["skill"] }]);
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

const NEAR_MISS: TriggerQuery = {
  target: "prose",
  query: "Write a poem",
  should_trigger: false,
};
const CUT_OFF_MEANS =
  "A run is cut off when it reaches the tool or time limit before it uses the skill. It is neither a hit nor a miss, so no rate counts it.";
const UNKNOWN_MEANS =
  "Unknown means that every run was cut off, so this measurement doesn't show whether the skill triggers. Don't read it as 0.";
const REPEAT =
  "To repeat only the cut-off runs, run this tool with --rerun-cut-off OUT.json NEW.json. A higher --max-tools helps a run that reached the tool limit, but not one that reached the time limit.";
const EARLIER_MEANS =
  "An earlier version saved these results without how each run ended. A run without a hit can be a miss or a cut-off run, so they give no rate. Measure the prompts again to get one.";

async function withFiles<A>(
  input: unknown,
  use: (files: { dir: string; input: string; out: string }) => Promise<A>,
): Promise<A> {
  const dir = makeTempDir("codex-trig-cut-");
  try {
    const file = path.join(dir, "in.json");
    fs.writeFileSync(file, JSON.stringify(input), "utf-8");
    return await use({ dir, input: file, out: path.join(dir, "out.json") });
  } finally {
    removeTempDir(dir);
  }
}

async function runCli(
  argv: ReadonlyArray<string>,
  options: CodexTriggerRunOptions = {},
) {
  let stdout = "";
  let stderr = "";
  const code = await Effect.runPromise(
    runCodexTriggersCli(
      argv,
      {
        stdout: (text) => {
          stdout += text;
        },
        stderr: (text) => {
          stderr += text;
        },
      },
      options,
    ),
  );
  return { code, stdout, stderr };
}

describe("the Codex that gets the prompts", () => {
  const measureWith = (wsl?: boolean) =>
    withFiles([ENTRY], async ({ dir, input, out }) => {
      const personal = path.join(dir, "personal");
      const pool = path.join(dir, ".local", "bin");
      fs.mkdirSync(personal);
      fs.mkdirSync(pool, { recursive: true });
      const runsAs = (name: string) =>
        `require("node:fs").appendFileSync(${JSON.stringify(path.join(dir, "ran"))}, "${name} ");`;
      const codex = makeStandInCodex(personal, runsAs("personal"));
      fs.renameSync(
        makeStandInCodex(pool, runsAs("pool")),
        path.join(pool, "t3-codex-pool"),
      );
      const result = await runCli([input, out, "--runs", "1"], {
        wsl,
        env: {
          ...process.env,
          HOME: dir,
          CODEX_CLI: codex,
          PATH: `${personal}${path.delimiter}${process.env["PATH"] ?? ""}`,
        },
      });
      const ran = path.join(dir, "ran");
      return {
        ...result,
        ran: fs.existsSync(ran) ? fs.readFileSync(ran, "utf-8") : "",
        saved: fs.existsSync(out),
      };
    });

  test("is none outside WSL, and the tool says where it runs", async () => {
    const { code, stderr, ran, saved } = await measureWith(false);
    expect({ code, ran, saved }).toEqual({ code: 1, ran: "", saved: false });
    expect(stderr).toStartWith(
      "This test may use the Codex pool only on the work PC. Run it there, in WSL.\n",
    );
  });

  // The pool's launcher is a shell script.
  test.skipIf(process.platform === "win32")(
    "is the pool in WSL, also when CODEX_CLI and PATH name another",
    async () => {
      const { code, ran, saved } = await measureWith(true);
      expect({ code, ran, saved }).toEqual({
        code: 0,
        ran: "pool ",
        saved: true,
      });
    },
  );

  test("gets the user's home folder when HOME is missing or empty", () =>
    withFiles([], async ({ dir }) => {
      const seen = path.join(dir, "home");
      const codexCli = makeStandInCodex(
        dir,
        `require("node:fs").writeFileSync(${JSON.stringify(seen)}, process.env.HOME ?? "none");`,
      );
      for (const HOME of [undefined, ""]) {
        await Effect.runPromise(
          runCodexTriggerOnce(ENTRY, {
            codexCli,
            env: { ...process.env, HOME },
          }),
        );
        expect(fs.readFileSync(seen, "utf-8")).toBe(os.homedir());
        fs.rmSync(seen);
      }
    }));

  test("follows the computer when nothing else is said", async () => {
    const { ran } = await measureWith();
    expect(ran).toBe(isWslHost() ? "pool " : "");
  });
});

describe("cut-off Codex runs", () => {
  test("stand beside the rate of each prompt, outside it", () => {
    expect(
      formatCodexTriggerSummary([
        { ...ENTRY, ends: ["skill", "result", "limit", "limit"] },
        { ...NEAR_MISS, ends: ["result", "result"] },
      ]),
    ).toEqual([
      "1/2, 2 cut off  should  prose: Proofread this paragraph",
      "0/2, 0 cut off  not     prose: Write a poem",
      CUT_OFF_MEANS,
      REPEAT,
    ]);
  });

  test("leave the rate unknown when no run settled", () => {
    expect(
      formatCodexTriggerSummary([{ ...ENTRY, ends: ["limit", "limit"] }]),
    ).toEqual([
      "unknown, all 2 cut off  should  prose: Proofread this paragraph",
      CUT_OFF_MEANS,
      UNKNOWN_MEANS,
      REPEAT,
    ]);
  });

  test("are saved per prompt, in the order of the runs", () =>
    withFiles([ENTRY, NEAR_MISS], async ({ input, out }) => {
      const ends: Array<CodexTriggerEnd> = [
        "limit",
        "skill",
        "result",
        "result",
        "limit",
        "result",
      ];
      let next = 0;
      await Effect.runPromise(
        measureCodexTriggers({
          queriesPath: input,
          outPath: out,
          runs: 3,
          workers: 1,
          runOne: () => Effect.sync(() => ends[next++] ?? "skill"),
        }),
      );
      expect(decodeJson(fs.readFileSync(out, "utf-8"))).toEqual([
        { ...ENTRY, ends: ["limit", "skill", "result"] },
        { ...NEAR_MISS, ends: ["result", "limit", "result"] },
      ]);
    }));

  test("are the only saved runs that a rerun repeats", () =>
    withFiles(
      [
        { ...ENTRY, ends: ["skill", "limit", "result"] },
        { ...NEAR_MISS, ends: ["result", "limit"] },
      ],
      async ({ input, out }) => {
        const repeated: Array<string> = [];
        await Effect.runPromise(
          measureCodexTriggers({
            queriesPath: input,
            outPath: out,
            rerunCutOff: true,
            runOne: ({ query }) => {
              repeated.push(query);
              return Effect.succeed(query === ENTRY.query ? "skill" : "result");
            },
          }),
        );
        expect(repeated.toSorted()).toEqual([ENTRY.query, NEAR_MISS.query]);
        expect(decodeJson(fs.readFileSync(out, "utf-8"))).toEqual([
          { ...ENTRY, ends: ["skill", "skill", "result"] },
          { ...NEAR_MISS, ends: ["result", "result"] },
        ]);
      },
    ));

  test("get more tool calls from --max-tools", () =>
    withFiles([{ ...ENTRY, ends: ["limit"] }], async ({ dir, input, out }) => {
      const other = eventLine("command_execution", { command: "ls" });
      const calls = Array.from(
        { length: CODEX_TRIGGER_MAX_TOOLS * 2 },
        () => other,
      );
      const codexCli = makeStandInCodex(dir, printsCode(calls));
      const rerun = ["--rerun-cut-off", input, out];
      const same = await runCli(rerun, { codexCli });
      expect(same.stdout).toStartWith("unknown, all 1 cut off  should");
      const more = await runCli([...rerun, "--max-tools", "6"], { codexCli });
      expect(more).toEqual({
        code: 0,
        stdout: "0/1, 0 cut off  should  prose: Proofread this paragraph\n",
        stderr: "",
      });
    }));
});

describe("saved Codex results", () => {
  test("of an earlier version show their totals and no rate", () =>
    withFiles(
      [
        { ...ENTRY, hits: 1, runs: 3 },
        { ...NEAR_MISS, hits: 0, runs: 3 },
      ],
      async ({ input }) => {
        expect(await runCli(["--summary", input])).toEqual({
          code: 0,
          stdout: `${[
            "1 hit, 2 missed or cut off  should  prose: Proofread this paragraph",
            "0 hit, 3 missed or cut off  not     prose: Write a poem",
            EARLIER_MEANS,
          ].join("\n")}\n`,
          stderr: "",
        });
      },
    ));

  test("of an earlier version need no warning when every run hit", () =>
    withFiles([{ ...ENTRY, hits: 2, runs: 2 }], async ({ input }) => {
      const { stdout } = await runCli(["--summary", input]);
      expect(stdout).toBe(
        "2 hit, 0 missed or cut off  should  prose: Proofread this paragraph\n",
      );
    }));

  test("show the same summary again", () =>
    withFiles([{ ...ENTRY, ends: ["skill", "limit"] }], async ({ input }) => {
      const { stdout } = await runCli(["--summary", input]);
      expect(stdout).toStartWith("1/1, 1 cut off  should  prose:");
    }));

  test("of an earlier version are not repeated, because their misses would be too", () =>
    withFiles([{ ...ENTRY, hits: 1, runs: 2 }], async ({ dir, input, out }) => {
      const started = path.join(dir, "started");
      const codexCli = makeStandInCodex(
        dir,
        `require("node:fs").writeFileSync(${JSON.stringify(started)}, "");`,
      );
      const { code, stderr } = await runCli(["--rerun-cut-off", input, out], {
        codexCli,
      });
      expect(code).toBe(1);
      expect(stderr).toContain("read the results with --summary");
      expect(stderr).toContain(`so ${out} was not written.`);
      expect(fs.existsSync(started)).toBe(false);
      expect(fs.existsSync(out)).toBe(false);
    }));

  test("that are missing, empty or in another format fail and say so", () =>
    withFiles([], async ({ dir, input }) => {
      const other = path.join(dir, "other.json");
      fs.writeFileSync(other, JSON.stringify([{ ...ENTRY, ends: ["done"] }]));
      for (const [file, reason] of [
        [input, `The earlier results ${input} hold no runs.`],
        [path.join(dir, "none.json"), "Cannot read earlier results"],
        [other, "Invalid earlier results JSON"],
      ] as const) {
        const { code, stdout, stderr } = await runCli(["--summary", file]);
        expect({ file, code, stdout }).toEqual({ file, code: 1, stdout: "" });
        expect(stderr).toContain(reason);
      }
    }));

  test("are never replaced by the rerun that reads them", () =>
    withFiles([{ ...ENTRY, ends: ["limit"] }], async ({ dir, input }) => {
      const before = fs.readFileSync(input, "utf-8");
      const hardLink = path.join(dir, "hard.json");
      fs.linkSync(input, hardLink);
      for (const out of [input, hardLink]) {
        const { code, stderr } = await runCli(["--rerun-cut-off", input, out], {
          codexCli: path.join(dir, "missing-codex"),
        });
        expect({ out, code }).toEqual({ out, code: 2 });
        expect(stderr).toContain("is the same file as");
      }
      expect(fs.readFileSync(input, "utf-8")).toBe(before);
    }));

  test("have a place that is checked before any run starts", () =>
    withFiles([ENTRY], async ({ dir, input }) => {
      let runs = 0;
      const exit = await Effect.runPromiseExit(
        measureCodexTriggers({
          queriesPath: input,
          outPath: dir,
          runOne: () =>
            Effect.sync(() => {
              runs += 1;
              return "result" as const;
            }),
        }),
      );
      expect(exit._tag).toBe("Failure");
      expect(runs).toBe(0);
    }));

  test("take no option that they already settle", () => {
    for (const argv of [
      ["--rerun-cut-off", "a", "b", "--runs", "3"],
      ["--summary"],
      ["--summary", "a", "b"],
      ["--summary", "--runs"],
      ["a", "b", "--max-tools", "0"],
    ]) {
      expect(parseCodexTriggersArgs(argv)).toHaveProperty("error");
    }
  });
});
