import { describe, expect, spyOn, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { Effect, Fiber, Result } from "effect";
import { processRunning, runTree } from "../src/index.ts";
import {
  makeTempDir,
  removeTempDir,
  withTempDirEffect,
} from "@dotfiles/platform/testing";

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
      const dir = makeTempDir("dotfiles-run-tree-");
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
        removeTempDir(dir);
      }
    }
    throw new Error(
      "The command never started its child within the longest limit",
    );
  }, 60_000);

  test.skipIf(process.platform === "win32")(
    "the time limit also stops what a command left behind that holds its output",
    () =>
      Effect.runPromise(
        withTempDirEffect("dotfiles-run-tree-", (dir) =>
          Effect.gen(function* () {
            const marker = path.join(dir, "left");
            const outcome = yield* Effect.result(
              runTree({
                cmd: ["sh", "-c", 'sleep 60 & echo $! > "$0"', marker],
                timeoutSeconds: 3,
              }),
            );
            expect(
              Result.isFailure(outcome) ? outcome.failure._tag : "it ended",
            ).toBe("TreeTimeoutError");
            const left = Number(fs.readFileSync(marker, "utf8"));
            for (let i = 0; i < 100 && processRunning(left, null); i += 1) {
              yield* Effect.sleep("50 millis");
            }
            expect(processRunning(left, null)).toBe(false);
          }),
        ),
      ),
    30_000,
  );

  test.skipIf(process.platform === "win32")(
    "the time limit leaves another program alone that got the ended command's number",
    async () => {
      const foreign = Bun.spawn(["sleep", "60"], { detached: true });
      const ended = Bun.spawn([bun, "-e", ""], { stdout: "pipe" });
      await ended.exited;
      // The number is given out again while something in a session of its own still holds the output.
      const reused = new Proxy(ended, {
        get: (target, key): unknown => {
          if (key === "pid") return foreign.pid;
          if (key === "stdout") return new ReadableStream();
          return Reflect.get(target, key, target);
        },
      });
      const spawn = spyOn(Bun, "spawn").mockImplementation(() => reused);
      try {
        const outcome = await Effect.runPromise(
          Effect.result(
            runTree({ cmd: ["made-up"], stderr: 2, timeoutSeconds: 1 }),
          ),
        );
        expect(
          Result.isFailure(outcome) ? outcome.failure._tag : "it ended",
        ).toBe("TreeTimeoutError");
        await Bun.sleep(200);
        expect(foreign.signalCode).toBeNull();
      } finally {
        spawn.mockRestore();
        foreign.kill("SIGKILL");
      }
    },
    20_000,
  );

  test.skipIf(process.platform === "win32")(
    "a caller that is hung up on or killed stops the command with what it started, runs its finalizers and exits 128 plus the signal, unless it ignores the signal",
    async () => {
      const entry = path.resolve(import.meta.dir, "../src/run-tree.ts");
      for (const [signal, code, nohup] of [
        ["SIGTERM", 143, false],
        ["SIGHUP", 129, false],
        ["SIGHUP", null, true],
      ] as const) {
        const dir = makeTempDir("dotfiles-run-tree-");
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
          removeTempDir(dir);
        }
      }
    },
    30_000,
  );

  describe.skipIf(process.platform === "win32")("a grace period", () => {
    const tidyingUp = (dir: string, onTerm: string) => [
      "sh",
      "-c",
      `trap '${onTerm}' TERM; : > "${dir}/started"; while test -d "${dir}"; do sleep 0.05; done`,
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
        const dir = makeTempDir("dotfiles-run-tree-");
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
          removeTempDir(dir);
        }
      }
      throw new Error("The command never started within the longest limit");
    }, 60_000);

    test("lets the command tidy up before an interrupted caller goes on", async () => {
      const dir = makeTempDir("dotfiles-run-tree-");
      try {
        const fiber = Effect.runFork(
          runTree({ cmd: tidies(dir), graceSeconds: 20 }),
        );
        await waitForStart(dir);
        await Effect.runPromise(Fiber.interrupt(fiber));
        expect(fs.existsSync(path.join(dir, "tidied"))).toBe(true);
      } finally {
        removeTempDir(dir);
      }
    }, 30_000);

    test("a signal during startup lets the command finish six seconds of cleanup before the caller exits", async () => {
      const dir = makeTempDir("dotfiles-run-tree-");
      const resume = path.join(dir, "resume");
      const caller = [
        `const { Effect, Runtime } = require("effect");`,
        `const { runTree } = require(${JSON.stringify(path.resolve(import.meta.dirname, "../src/run-tree.ts"))});`,
        `const fs = require("node:fs");`,
        `const spawn = Bun.spawn;`,
        `Bun.spawn = (...args) => {`,
        `  const child = spawn(...args);`,
        `  const deadline = Date.now() + 30_000;`,
        `  while (!fs.existsSync(${JSON.stringify(resume)}) && Date.now() < deadline) Bun.sleepSync(5);`,
        `  return child;`,
        `};`,
        `const run = runTree({ cmd: ${JSON.stringify(tidyingUp(dir, `sleep 6; : > "${dir}/tidied"; exit 0`))}, stopWithCaller: true, graceSeconds: 20 });`,
        `const release = Effect.sync(() => fs.writeFileSync(${JSON.stringify(path.join(dir, "released"))}, ""));`,
        `Effect.runPromiseExit(run.pipe(Effect.ensuring(release))).then((exit) => Runtime.defaultTeardown(exit, (code) => process.exit(code)));`,
      ].join("\n");
      const child = Bun.spawn([bun, "-e", caller], {
        cwd: path.resolve(import.meta.dir, "../../.."),
        stdout: "ignore",
        stderr: "inherit",
        timeout: 50_000,
        killSignal: "SIGKILL",
      });
      try {
        await waitForStart(dir);
        expect(fs.existsSync(path.join(dir, "started"))).toBe(true);
        child.kill("SIGTERM");
        fs.writeFileSync(resume, "");
        expect(await child.exited).toBe(143);
        expect(fs.existsSync(path.join(dir, "tidied"))).toBe(true);
        expect(fs.existsSync(path.join(dir, "released"))).toBe(true);
      } finally {
        child.kill("SIGKILL");
        await child.exited;
        removeTempDir(dir);
      }
    }, 60_000);

    test("interrupting a caller already stopping on a signal lets cleanup finish", async () => {
      const dir = makeTempDir("dotfiles-run-tree-");
      const command = tidyingUp(
        dir,
        `trap - TERM; : > "${dir}/closing"; sleep 1 && : > "${dir}/tidied"; exit`,
      );
      const caller = [
        `const { Effect, Fiber } = require("effect");`,
        `const { runTree } = require(${JSON.stringify(path.resolve(import.meta.dirname, "../src/run-tree.ts"))});`,
        `const run = runTree({ cmd: ${JSON.stringify(command)}, stopWithCaller: true, graceSeconds: 10 });`,
        `const fiber = Effect.runFork(run);`,
        `while (!require("node:fs").existsSync(${JSON.stringify(path.join(dir, "closing"))})) await Bun.sleep(5);`,
        `await Effect.runPromise(Fiber.interrupt(fiber));`,
        `process.exit(0);`,
      ].join("\n");
      const child = Bun.spawn([bun, "-e", caller], {
        cwd: path.resolve(import.meta.dirname, "../../.."),
        stdout: "ignore",
        stderr: "inherit",
        timeout: 35_000,
        killSignal: "SIGKILL",
      });
      try {
        await waitForStart(dir);
        expect(fs.existsSync(path.join(dir, "started"))).toBe(true);
        child.kill("SIGTERM");
        expect(await child.exited).toBe(0);
        expect(fs.existsSync(path.join(dir, "tidied"))).toBe(true);
      } finally {
        child.kill("SIGKILL");
        await child.exited;
        removeTempDir(dir);
      }
    }, 40_000);

    test("ends with a kill for a command that ignores the request", async () => {
      const dir = makeTempDir("dotfiles-run-tree-");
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
        removeTempDir(dir);
      }
    }, 30_000);
  });

  test("a command that cannot start reports a typed failure and leaves signal handlers alone", async () => {
    const listeners = () =>
      (["SIGHUP", "SIGINT", "SIGTERM"] as const).map((name) =>
        process.listeners(name),
      );
    const before = listeners();
    const outcome = await Effect.runPromise(
      withTempDirEffect("dotfiles-run-tree-", (dir) =>
        Effect.result(
          runTree({
            cmd: [path.join(dir, "no-such-program")],
            stopWithCaller: true,
          }),
        ),
      ),
    );
    expect(listeners()).toEqual(before);
    expect(Result.isFailure(outcome)).toBe(true);
    if (Result.isFailure(outcome)) {
      expect(outcome.failure._tag).toBe("TreeSpawnError");
    }
  });
});
