import { expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  IS_WINDOWS,
  makeTempDir,
  removeTempDir,
} from "@dotfiles/platform/testing";
import { Effect } from "effect";
import {
  checkSkillListing,
  runSkillTriggerOnce,
  runReadAccountSkillCli,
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

const readSkill = async (
  codexCli: string,
  options: { readonly callTimeoutMs?: number } = {},
) => {
  let out = "";
  let err = "";
  const code = await Effect.runPromise(
    runReadAccountSkillCli(
      ["example:task"],
      {
        stdout: (text) => {
          out += text;
        },
        stderr: (text) => {
          err += text;
        },
      },
      { codexCli, env: { PATH: process.env["PATH"] }, ...options },
    ),
  );
  return { code, out, err };
};

test("an app-server that gives no answer or an error makes the skill unavailable", () =>
  withDir(async (dir) => {
    const silent = standIn(dir, "codex", `process.stdin.resume();`);
    expect(await readSkill(silent, { callTimeoutMs: 300 })).toEqual({
      code: 1,
      out: "",
      err: "Account skill unavailable: Native app-server timed out: initialize\n",
    });
    const refusing = standIn(
      dir,
      "codex",
      `process.stdin.once("data", () => console.log("\\nnoise\\n" + JSON.stringify({ id: 1, error: { code: 7 } })));`,
    );
    expect(await readSkill(refusing)).toEqual({
      code: 1,
      out: "",
      err: 'Account skill unavailable: initialize: {"code":7}\n',
    });
  }));

// Windows has no SIGTERM: a stop there ends the program at once.
const testPosix = test.skipIf(IS_WINDOWS);

testPosix("a stopped session can still print and clean up after itself", () =>
  withDir(async (dir) => {
    const tool = JSON.stringify({
      type: "stream_event",
      event: {
        type: "content_block_start",
        content_block: { type: "tool_use", name: "Read" },
      },
    });
    const claudeCli = standIn(
      dir,
      "claude",
      `process.on("SIGTERM", () => {
  process.stdout.write("x".repeat(1_000) + "\\n", (error) => {
    require("node:fs").writeFileSync("cleaned", String(error ?? "printed"));
    process.exit();
  });
});
console.log(${JSON.stringify(tool)});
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
      const tools = [
        ["skill-triggers.ts", queries, path.join(dir, "out.json")],
        ["codex-triggers.ts", queries, path.join(dir, "out.json")],
        ["skill-listing.ts"],
        ["read-account-skill.ts", "example:task"],
      ];
      for (const [tool = "", ...args] of tools) {
        const temp = path.join(dir, `tmp-${tool}`);
        fs.mkdirSync(temp);
        const running = Bun.spawn(
          [
            process.execPath,
            "--no-env-file",
            `--config=${os.devNull}`,
            path.join(SRC, tool),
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
