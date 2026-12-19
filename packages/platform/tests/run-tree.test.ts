import { describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { Effect, Fiber, Result } from "effect";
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
    "a command a signal ends has minus the signal's number, as Python's returncode",
    async () => {
      const result = await Effect.runPromise(
        runTree({ cmd: ["sh", "-c", "kill -9 $$"] }),
      );
      expect(result.exitCode).toBe(-9);
    },
  );

  test("the time limit stops the command and what it started", async () => {
    // The command starts a child, names it in the marker and waits on it; a slow start gets a longer limit.
    const startsAChild = [
      `const child = Bun.spawn([process.execPath, "-e", "setTimeout(() => {}, 60000)"]);`,
      `require("node:fs").writeFileSync(process.argv[1] + ".part", String(child.pid));`,
      `require("node:fs").renameSync(process.argv[1] + ".part", process.argv[1]);`,
      `await child.exited;`,
    ].join("\n");
    for (const limit of [3, 10, 30]) {
      const dir = tempDir();
      const marker = path.join(dir, "started");
      try {
        const began = Date.now();
        const outcome = await Effect.runPromise(
          Effect.result(
            runTree({
              cmd: [bun, "-e", startsAChild, marker],
              timeoutSeconds: limit,
            }),
          ),
        );
        expect(Result.isFailure(outcome)).toBe(true);
        if (Result.isFailure(outcome)) {
          expect(outcome.failure._tag).toBe("TreeTimeoutError");
        }
        expect(Date.now() - began).toBeLessThan((limit + 10) * 1000);
        if (!fs.existsSync(marker)) {
          continue;
        }
        const grandchild = Number(fs.readFileSync(marker, "utf8"));
        const deadline = Date.now() + 5_000;
        while (processRunning(grandchild, null) && Date.now() < deadline) {
          await Bun.sleep(50);
        }
        expect(processRunning(grandchild, null)).toBe(false);
        return;
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    }
    throw new Error(
      "The command never started its child within the longest limit",
    );
  }, 60_000);

  test.skipIf(process.platform === "win32")(
    "a caller that is hung up on or killed stops the command with what it started, runs its finalizers and exits 128 plus the signal, unless it ignores the signal",
    async () => {
      const entry = path.resolve(import.meta.dir, "../src/run-tree.ts");
      for (const [signal, code, nohup] of [
        ["SIGTERM", 143, false],
        ["SIGHUP", 129, false],
        ["SIGHUP", null, true],
      ] as const) {
        const dir = tempDir();
        const marker = path.join(dir, "grandchild");
        const finalized = path.join(dir, "finalized");
        const caller = [
          `const { Effect, Runtime } = require("effect");`,
          `const { runTree } = require(${JSON.stringify(entry)});`,
          `const run = runTree({ cmd: ["sh", "-c", 'sleep 60 & echo $! > "${marker}.part"; mv "${marker}.part" "${marker}"; wait'], stopWithCaller: true });`,
          `const finalizer = Effect.sync(() => require("node:fs").writeFileSync(${JSON.stringify(finalized)}, "1"));`,
          `Effect.runPromiseExit(run.pipe(Effect.ensuring(finalizer))).then((exit) => Runtime.defaultTeardown(exit, (code) => process.exit(code)));`,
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
            expect(fs.existsSync(finalized)).toBe(true);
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

  describe.skipIf(process.platform === "win32")("a grace period", () => {
    const tidyingUp = (dir: string, onTerm: string) => [
      "sh",
      "-c",
      `trap '${onTerm}' TERM; : > "${dir}/started"; while :; do sleep 0.05; done`,
    ];
    const tidies = (dir: string) =>
      tidyingUp(dir, `sleep 0.3; : > "${dir}/tidied"; exit 0`);
    const waitForStart = async (dir: string) => {
      const deadline = Date.now() + 20_000;
      while (
        !fs.existsSync(path.join(dir, "started")) &&
        Date.now() < deadline
      ) {
        await Bun.sleep(20);
      }
    };

    test("lets the command tidy up before the time limit's failure", async () => {
      // A start that is slower than the limit gets a longer one.
      for (const limit of [1, 10, 30]) {
        const dir = tempDir();
        try {
          const outcome = await Effect.runPromise(
            Effect.result(
              runTree({
                cmd: tidies(dir),
                timeoutSeconds: limit,
                graceSeconds: 20,
              }),
            ),
          );
          if (!fs.existsSync(path.join(dir, "started"))) continue;
          expect(
            Result.isFailure(outcome) ? outcome.failure._tag : "it ended",
          ).toBe("TreeTimeoutError");
          expect(fs.existsSync(path.join(dir, "tidied"))).toBe(true);
          return;
        } finally {
          fs.rmSync(dir, { recursive: true, force: true });
        }
      }
      throw new Error("The command never started within the longest limit");
    }, 60_000);

    test("lets the command tidy up before an interrupted caller goes on", async () => {
      const dir = tempDir();
      try {
        const fiber = Effect.runFork(
          runTree({ cmd: tidies(dir), graceSeconds: 20 }),
        );
        await waitForStart(dir);
        await Effect.runPromise(Fiber.interrupt(fiber));
        expect(fs.existsSync(path.join(dir, "tidied"))).toBe(true);
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    }, 30_000);

    test("lets the command tidy up before a caller that gets a signal exits, longer than the 5 seconds without one", async () => {
      const dir = tempDir();
      const caller = [
        `const { Effect, Runtime } = require("effect");`,
        `const { runTree } = require(${JSON.stringify(path.resolve(import.meta.dir, "../src/run-tree.ts"))});`,
        `const run = runTree({ cmd: ${JSON.stringify(tidyingUp(dir, `sleep 6; : > "${dir}/tidied"; exit 0`))}, stopWithCaller: true, graceSeconds: 20 });`,
        `Effect.runPromiseExit(run).then((exit) => Runtime.defaultTeardown(exit, (code) => process.exit(code)));`,
      ].join("\n");
      const child = Bun.spawn([bun, "-e", caller], {
        cwd: path.resolve(import.meta.dir, "../../.."),
        stdout: "ignore",
        stderr: "ignore",
      });
      try {
        await waitForStart(dir);
        child.kill("SIGTERM");
        expect(await child.exited).toBe(143);
        expect(fs.existsSync(path.join(dir, "tidied"))).toBe(true);
      } finally {
        child.kill("SIGKILL");
        fs.rmSync(dir, { recursive: true, force: true });
      }
    }, 60_000);

    test("ends with a kill for a command that ignores the request", async () => {
      const dir = tempDir();
      try {
        const fiber = Effect.runFork(
          runTree({
            cmd: [
              "sh",
              "-c",
              `trap '' TERM; echo $$ > "${dir}/pid"; : > "${dir}/started"; while :; do sleep 0.05; done`,
            ],
            graceSeconds: 0.3,
          }),
        );
        await waitForStart(dir);
        const command = Number(fs.readFileSync(path.join(dir, "pid"), "utf8"));
        await Effect.runPromise(Fiber.interrupt(fiber));
        const deadline = Date.now() + 5_000;
        while (processRunning(command, null) && Date.now() < deadline) {
          await Bun.sleep(20);
        }
        expect(processRunning(command, null)).toBe(false);
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    }, 30_000);
  });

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
