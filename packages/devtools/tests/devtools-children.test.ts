import { expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  IS_WINDOWS,
  makeTempDir,
  removeTempDir,
} from "@dotfiles/platform/testing";
import { Effect, Fiber } from "effect";
import { TestClock } from "effect/testing";
import {
  checkSkillListing,
  measureSkillTriggers,
  runCodexTriggerOnce,
  runReadAccountSkillCli,
  runSkillTriggerOnce,
} from "../src/index.ts";

const SRC = path.resolve(import.meta.dir, "../src");

// A program under this name that runs the script and stands in for claude or codex.
const standIn = (dir: string, name: string, script: string) => {
  const source = path.join(dir, `${name}-fake.ts`);
  fs.writeFileSync(source, script);
  const file = path.join(dir, IS_WINDOWS ? `${name}.cmd` : name);
  fs.writeFileSync(
    file,
    IS_WINDOWS
      ? `@echo off\r\n"${process.execPath}" "${source}" %*\r\n`
      : `#!/bin/sh\nexec "${process.execPath}" "${source}" "$@"\n`,
    { mode: 0o755 },
  );
  return file;
};

const withDir = async (use: (dir: string) => Promise<void>) => {
  const dir = makeTempDir("devtools-children-");
  try {
    await use(dir);
  } finally {
    removeTempDir(dir);
  }
};

const exists = async (file: string) => {
  while (!fs.existsSync(file)) {
    await Bun.sleep(10);
  }
};

const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

const TOOL_CALL = JSON.stringify({
  type: "stream_event",
  event: {
    type: "content_block_start",
    content_block: { type: "tool_use", name: "Read" },
  },
});

const SILENT = "setTimeout(() => {}, 60_000);";

test("a skill listing that takes too long fails", () =>
  withDir(async (dir) => {
    const failure = await checkSkillListing({
      claudeCli: standIn(dir, "claude", SILENT),
      timeoutMs: 300,
    }).pipe(Effect.flip, Effect.runPromise);
    expect(failure.message).toBe("claude timed out after 0 seconds");
  }));

test("a session that ends while another program holds its output reports its status", () =>
  withDir(async (dir) => {
    const holder = `const fs = require("node:fs"); setInterval(() => { if (fs.existsSync("stop")) process.exit(); }, 20); setTimeout(() => process.exit(), 60_000);`;
    const claudeCli = standIn(
      dir,
      "claude",
      `Bun.spawn([process.execPath, "-e", ${JSON.stringify(holder)}], { stdio: ["ignore", "inherit", "ignore"] }).unref();
process.stderr.write("lost its login\\n");
process.exit(3);`,
    );
    try {
      const failure = await runSkillTriggerOnce("Fix it", dir, {
        claudeCli,
        exitedWaitMs: 100,
      }).pipe(Effect.flip, Effect.runPromise);
      expect(failure.message).toBe(
        "claude exited with status 3 on 'Fix it' before its result: lost its login",
      );
    } finally {
      fs.writeFileSync(path.join(dir, "stop"), "");
    }
  }));

const ENV = { PATH: process.env["PATH"] };

const readSkill = Effect.fnUntraced(function* (codexCli: string) {
  let out = "";
  let err = "";
  const code = yield* runReadAccountSkillCli(
    ["example:task"],
    {
      stdout: (text) => {
        out += text;
      },
      stderr: (text) => {
        err += text;
      },
    },
    { codexCli, env: ENV },
  );
  return { code, out, err };
});

test("an app-server that gives no answer or an error makes the skill unavailable", () =>
  withDir(async (dir) => {
    const asked = path.join(dir, "asked");
    const silent = standIn(
      dir,
      "codex",
      `process.stdin.on("data", () => require("node:fs").writeFileSync(${JSON.stringify(asked)}, ""));`,
    );
    const answer = await Effect.gen(function* () {
      const reading = yield* Effect.forkChild(readSkill(silent));
      yield* Effect.promise(() => exists(asked));
      yield* TestClock.adjust("1 minute");
      return yield* Fiber.join(reading);
    }).pipe(Effect.provide(TestClock.layer()), Effect.runPromise);
    expect(answer).toEqual({
      code: 1,
      out: "",
      err: "Account skill unavailable: Codex timed out: no answer to initialize within 1m\n",
    });
    const refusing = standIn(
      dir,
      "codex",
      `process.stdin.once("data", () => console.log("\\nnoise\\n" + JSON.stringify({ id: 1, error: { code: 7 } })));`,
    );
    expect(await Effect.runPromise(readSkill(refusing))).toEqual({
      code: 1,
      out: "",
      err: "Account skill unavailable: Codex refused initialize (code 7): no reason given\n",
    });
  }));

// Windows has no SIGTERM: a stop there ends the program at once.
const testPosix = test.skipIf(IS_WINDOWS);

testPosix("a stopped session can still print and clean up after itself", () =>
  withDir(async (dir) => {
    const claudeCli = standIn(
      dir,
      "claude",
      `process.on("SIGTERM", () => {
  process.stdout.write("x".repeat(1_000) + "\\n", (error) => {
    require("node:fs").writeFileSync("cleaned", String(error ?? "printed"));
    process.exit();
  });
});
console.log(${JSON.stringify(TOOL_CALL)});
${SILENT}`,
    );
    const run = await Effect.runPromise(
      runSkillTriggerOnce("Fix it", dir, { claudeCli, maxTools: 1 }),
    );
    expect(run).toEqual({ tools: ["Read"], skills: [], end: "limit" });
    expect(fs.readFileSync(path.join(dir, "cleaned"), "utf8")).toBe("printed");
  }),
);

testPosix(
  "SIGTERM stops the sessions a tool started and removes its temporary folders",
  () =>
    withDir(async (dir) => {
      const queries = path.join(dir, "queries.json");
      fs.writeFileSync(
        queries,
        JSON.stringify([{ target: "t", query: "q", should_trigger: true }]),
      );
      const script = `require("node:fs").writeFileSync(${JSON.stringify(path.join(dir, "pid."))} + process.ppid, String(process.pid)); process.stdin.on("end", () => process.argv[2] === "app-server" && process.exit()).resume(); ${SILENT}`;
      const claude = standIn(dir, "claude", script);
      const codex = standIn(dir, "codex", script);
      // The command itself runs only in WSL, so this starts its program with the stand-in.
      const codexTriggers = path.join(dir, "codex-triggers.ts");
      const from = (file: string) => JSON.stringify(path.join(SRC, file));
      fs.writeFileSync(
        codexTriggers,
        `import { runCodexTriggersCli } from ${from("codex-triggers.ts")};
import { runTool } from ${from("stream-lines.ts")};
await runTool(runCodexTriggersCli(process.argv.slice(2), undefined, { codexCli: ${JSON.stringify(codex)} }));`,
      );
      const tools = [
        ["skill-triggers.ts", queries, path.join(dir, "out.json")],
        [codexTriggers, queries, path.join(dir, "out.json")],
        ["skill-listing.ts"],
        ["read-account-skill.ts", "example:task"],
      ];
      for (const [tool = "", ...args] of tools) {
        const temp = path.join(dir, `tmp-${path.basename(tool)}`);
        fs.mkdirSync(temp);
        const running = Bun.spawn(
          [
            process.execPath,
            "--no-env-file",
            `--config=${os.devNull}`,
            path.resolve(SRC, tool),
            ...args,
          ],
          {
            env: {
              HOME: dir,
              TMPDIR: temp,
              PATH: process.env["PATH"],
              CLAUDE_CLI: claude,
              CODEX_CLI: codex,
            },
            stdio: ["ignore", "ignore", "ignore"],
          },
        );
        const pidFile = path.join(dir, `pid.${String(running.pid)}`);
        await exists(pidFile);
        while (fs.readFileSync(pidFile, "utf8") === "") {
          await Bun.sleep(10);
        }
        const child = Number(fs.readFileSync(pidFile, "utf8"));
        running.kill("SIGTERM");
        await running.exited;
        const left = alive(child);
        if (left) {
          process.kill(child, "SIGKILL");
        }
        expect({ tool, left, folders: fs.readdirSync(temp) }).toEqual({
          tool,
          left: false,
          folders: [],
        });
      }
    }),
  60_000,
);

testPosix("a session that closes its output still reports its own status", () =>
  withDir(async (dir) => {
    const claudeCli = standIn(
      dir,
      "claude",
      `process.on("SIGTERM", () => process.exit(9));
require("node:fs").closeSync(1);
setTimeout(() => process.exit(6), 300);`,
    );
    const failure = await runSkillTriggerOnce("Fix it", dir, {
      claudeCli,
      exitedWaitMs: 30_000,
    }).pipe(Effect.flip, Effect.runPromise);
    expect(failure.message).toStartWith("claude exited with status 6 on ");
  }),
);

testPosix("a session that ignores SIGTERM is killed after its grace", () =>
  withDir(async (dir) => {
    const claudeCli = standIn(
      dir,
      "claude",
      `process.on("SIGTERM", () => {});
require("node:fs").writeFileSync("pid", String(process.pid));
console.log(${JSON.stringify(TOOL_CALL)});
${SILENT}`,
    );
    const run = await Effect.runPromise(
      runSkillTriggerOnce("Fix it", dir, {
        claudeCli,
        maxTools: 1,
        terminateWaitMs: 200,
      }),
    );
    expect(run.end).toBe("limit");
    const pid = Number(fs.readFileSync(path.join(dir, "pid"), "utf8"));
    expect(alive(pid)).toBe(false);
  }),
);

testPosix("the time limit also stops a Codex that has closed its output", () =>
  withDir(async (dir) => {
    const codexCli = standIn(
      dir,
      "codex",
      `require("node:fs").closeSync(1); ${SILENT}`,
    );
    const found = await Effect.runPromise(
      runCodexTriggerOnce(
        { target: "t", query: "q", should_trigger: true },
        { codexCli, timeoutMs: 1_000 },
      ),
    );
    expect(found).toBe("limit");
  }),
);

testPosix("a working folder that cannot be removed keeps the result", () =>
  withDir(async (dir) => {
    const queriesPath = path.join(dir, "queries.json");
    const outPath = path.join(dir, "out.json");
    fs.writeFileSync(
      queriesPath,
      JSON.stringify([{ target: "t", query: "q", should_trigger: true }]),
    );
    let folder = "";
    let locked = "";
    try {
      const { summary } = await Effect.runPromise(
        measureSkillTriggers({
          queriesPath,
          outPath,
          runs: 1,
          model: "m",
          runOne: (_query, given) =>
            Effect.sync(() => {
              folder = given;
              locked = path.join(given, "locked");
              fs.mkdirSync(locked);
              fs.writeFileSync(path.join(locked, "file"), "");
              fs.chmodSync(locked, 0o555);
              return { tools: [], skills: ["t"], end: "result" as const };
            }),
        }),
      );
      expect(summary["t"]?.pos_hit).toBe(1);
      expect(fs.existsSync(outPath)).toBe(true);
      expect(fs.existsSync(locked)).toBe(true);
    } finally {
      fs.chmodSync(locked, 0o755);
      fs.rmSync(folder, { recursive: true, force: true });
    }
  }),
);

// What sends read-account-skill to the Windows program: a Windows profile, and a stand-in for bun.exe on PATH.
const handoff = (dir: string) => ({
  isWindows: false,
  isFile: (file: string) => file.endsWith(".ts"),
  env: {
    CODEX_HOME: "/mnt/c/Users/test/.codex",
    PATH: `${dir}${path.delimiter}${process.env["PATH"] ?? ""}`,
  },
});

testPosix("SIGTERM also stops the Windows program that reads the skill", () =>
  withDir(async (dir) => {
    const pidFile = path.join(dir, "pid");
    standIn(
      dir,
      "bun.exe",
      `require("node:fs").writeFileSync("pid.new", String(process.pid));
require("node:fs").renameSync("pid.new", "pid"); ${SILENT}`,
    );
    const program = path.join(dir, "program.ts");
    fs.writeFileSync(
      program,
      `import { runReadAccountSkillCli } from ${JSON.stringify(path.join(SRC, "read-account-skill.ts"))};
import { runTool } from ${JSON.stringify(path.join(SRC, "stream-lines.ts"))};
await runTool(runReadAccountSkillCli(["example:task"], undefined, {
  isWindows: false,
  isFile: ${String(handoff(dir).isFile)},
  env: ${JSON.stringify(handoff(dir).env)},
}));
`,
    );
    const running = Bun.spawn(
      [process.execPath, "--no-env-file", `--config=${os.devNull}`, program],
      { cwd: dir, stdio: ["ignore", "ignore", "ignore"] },
    );
    await exists(pidFile);
    const pid = Number(fs.readFileSync(pidFile, "utf8"));
    running.kill("SIGTERM");
    expect(await running.exited).toBe(143);
    const left = alive(pid);
    if (left) {
      process.kill(pid, "SIGKILL");
    }
    expect(left).toBe(false);
  }),
);

testPosix(
  "the Windows program passes on its status or runs into the limit",
  () =>
    withDir(async (dir) => {
      let err = "";
      const io = {
        stdout: () => undefined,
        stderr: (text: string) => {
          err += text;
        },
      };
      const read = runReadAccountSkillCli(["example:task"], io, handoff(dir));
      standIn(dir, "bun.exe", "process.exit(5);");
      expect(await Effect.runPromise(read)).toBe(5);

      const started = path.join(dir, "started");
      standIn(
        dir,
        "bun.exe",
        `require("node:fs").writeFileSync(${JSON.stringify(started)}, ""); ${SILENT}`,
      );
      const code = await Effect.gen(function* () {
        const reading = yield* Effect.forkChild(read);
        yield* Effect.promise(() => exists(started));
        yield* TestClock.adjust("2 minutes");
        return yield* Fiber.join(reading);
      }).pipe(Effect.provide(TestClock.layer()), Effect.runPromise);
      expect(code).toBe(1);
      expect(err).toBe(
        "Account skill unavailable: The Windows program did not answer within 120 seconds\n",
      );
    }),
);
