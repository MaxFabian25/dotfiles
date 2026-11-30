import { describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { Effect, Result } from "effect";
import { processRunning, runTree } from "../src/index.ts";

function tempDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "dotfiles-run-tree-"));
}

const bun = process.execPath;

describe("runTree", () => {
  test("captures the command's bytes and exit status", async () => {
    const result = await Effect.runPromise(
      runTree({
        cmd: [
          bun,
          "-e",
          "process.stdout.write(new Uint8Array([0xff, 0x61])); process.stderr.write('said'); process.exit(7)",
        ],
      }),
    );
    expect(result.exitCode).toBe(7);
    expect([...result.stdout]).toEqual([0xff, 0x61]);
    expect(new TextDecoder().decode(result.stderr)).toBe("said");
  });

  test.skipIf(process.platform === "win32")(
    "the time limit stops the command and what it started",
    async () => {
      const dir = tempDir();
      const marker = path.join(dir, "grandchild");
      try {
        const started = Date.now();
        const outcome = await Effect.runPromise(
          Effect.result(
            runTree({
              cmd: ["sh", "-c", `sleep 60 & echo $! > "${marker}"; wait`],
              timeoutSeconds: 1,
            }),
          ),
        );
        expect(Result.isFailure(outcome)).toBe(true);
        if (Result.isFailure(outcome)) {
          expect(outcome.failure._tag).toBe("TreeTimeoutError");
        }
        expect(Date.now() - started).toBeLessThan(10_000);
        const grandchild = Number(fs.readFileSync(marker, "utf8").trim());
        const deadline = Date.now() + 5_000;
        while (processRunning(grandchild, null) && Date.now() < deadline) {
          await Bun.sleep(50);
        }
        expect(processRunning(grandchild, null)).toBe(false);
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    },
  );

  test.skipIf(process.platform === "win32")(
    "a caller that is hung up on or killed stops the command with what it started, unless it ignores the signal",
    async () => {
      const entry = path.resolve(import.meta.dir, "../src/run-tree.ts");
      for (const [signal, code, nohup] of [
        ["SIGTERM", 143, false],
        ["SIGHUP", 129, false],
        ["SIGHUP", null, true],
      ] as const) {
        const dir = tempDir();
        const marker = path.join(dir, "grandchild");
        const caller = [
          `const { Effect } = require("effect");`,
          `const { runTree } = require(${JSON.stringify(entry)});`,
          `Effect.runPromise(runTree({ cmd: ["sh", "-c", 'sleep 60 & echo $! > "${marker}.part"; mv "${marker}.part" "${marker}"; wait'], stopWithCaller: true }));`,
        ].join("\n");
        const child = Bun.spawn(
          [...(nohup ? ["nohup"] : []), bun, "-e", caller],
          {
            cwd: path.resolve(import.meta.dir, "../../.."),
            stdout: "ignore",
            stderr: "ignore",
          },
        );
        try {
          const deadline = Date.now() + 10_000;
          while (!fs.existsSync(marker) && Date.now() < deadline) {
            await Bun.sleep(20);
          }
          const grandchild = Number(fs.readFileSync(marker, "utf8").trim());
          child.kill(signal);
          if (code === null) {
            await Bun.sleep(300);
            expect(child.exitCode).toBeNull();
            expect(processRunning(grandchild, null)).toBe(true);
            child.kill("SIGTERM");
            expect(await child.exited).toBe(143);
          } else {
            expect(await child.exited).toBe(code);
          }
          const ending = Date.now() + 5_000;
          while (processRunning(grandchild, null) && Date.now() < ending) {
            await Bun.sleep(20);
          }
          expect(processRunning(grandchild, null)).toBe(false);
        } finally {
          child.kill("SIGKILL");
          fs.rmSync(dir, { recursive: true, force: true });
        }
      }
    },
    30_000,
  );

  test("a command that cannot start is a typed failure", async () => {
    const outcome = await Effect.runPromise(
      Effect.result(
        runTree({ cmd: [path.join(tempDir(), "no-such-program")] }),
      ),
    );
    expect(Result.isFailure(outcome)).toBe(true);
    if (Result.isFailure(outcome)) {
      expect(outcome.failure._tag).toBe("TreeSpawnError");
    }
  });
});
