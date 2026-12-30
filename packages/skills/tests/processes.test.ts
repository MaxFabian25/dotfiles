import { expect, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import {
  IS_WINDOWS,
  makeTempDir,
  removeTempDir,
} from "@dotfiles/platform/testing";
import { Duration, Effect, Fiber, Layer, Option, Result } from "effect";
import { TestClock } from "effect/testing";
import { printedPath, Processes } from "../src/lib/processes.ts";

// Holds its stdout open. It says when the program that started it has gone, and ends when the test asks for it, or
// by itself after a minute.
const HOLDER = `
const fs = require("node:fs");
const [folder, parent] = process.argv.slice(-2);
const gone = () => { try { process.kill(Number(parent), 0); return false; } catch { return true; } };
setInterval(() => {
  if (gone()) fs.writeFileSync(folder + "/orphaned", "");
  if (fs.existsSync(folder + "/stop")) process.exit();
}, 10);
setTimeout(() => process.exit(), 60_000);
`;
// Starts the holder on its own stdout, prints a line and ends.
const STARTER = `
const [folder, holder] = process.argv.slice(-2);
Bun.spawn([process.execPath, holder, folder, String(process.pid)], { stdio: ["ignore", "inherit", "ignore"] }).unref();
console.log("started");
`;

const exists = async (file: string) => {
  while (!fs.existsSync(file)) {
    await Bun.sleep(10);
  }
};

test("a printed path is trimmed, and one in another encoding than UTF-8 is refused", () => {
  const path = (bytes: ReadonlyArray<number>) =>
    Effect.runSync(Effect.result(printedPath("tool", Uint8Array.from(bytes))));
  // C:\Ø and a line end, in UTF-8 and in code page 1252.
  expect(path([0x43, 0x3a, 0x5c, 0xc3, 0x98, 0x0d, 0x0a])).toEqual(
    Result.succeed("C:\\Ø"),
  );
  expect(path([0x43, 0x3a, 0x5c, 0xd8, 0x0d, 0x0a])).toMatchObject({
    failure: {
      message: "tool printed a path that is not UTF-8: C:\\\uFFFD",
    },
  });
});

// On the Windows runner the holder never reports that its starter has gone, so the state under test is not reached.
const testPosix = test.skipIf(IS_WINDOWS);

testPosix(
  "the limit also ends a wait for a stream that another program holds open",
  async () => {
    const dir = makeTempDir("processes-test-");
    const holder = path.join(dir, "holder.cjs");
    const starter = path.join(dir, "starter.ts");
    fs.writeFileSync(holder, HOLDER);
    fs.writeFileSync(starter, STARTER);
    const stop = Effect.sync(() => {
      fs.writeFileSync(path.join(dir, "stop"), "");
    });
    try {
      await Effect.gen(function* () {
        const processes = yield* Processes;
        const cmd = [process.execPath, starter, dir, holder];
        const limited = yield* Effect.forkChild(
          processes.run({ cmd, stdin: "" }, Duration.seconds(30)),
        );
        yield* Effect.promise(() => exists(path.join(dir, "orphaned")));
        yield* TestClock.adjust("30 seconds");
        expect(yield* Fiber.join(limited)).toEqual(Option.none());

        // Without a limit it waits for the holder, and then has all of the output.
        const patient = yield* Effect.forkChild(
          processes.run({ cmd, stdin: "" }),
        );
        yield* stop;
        const done = Option.getOrThrow(yield* Fiber.join(patient));
        expect(done.status).toBe(0);
        expect(new TextDecoder().decode(done.stdout)).toBe("started\n");
      }).pipe(
        Effect.ensuring(stop),
        Effect.provide(Layer.merge(Processes.layer, TestClock.layer())),
        Effect.runPromise,
      );
    } finally {
      removeTempDir(dir);
    }
  },
);

testPosix("a program that reaches the limit is killed", async () => {
  const dir = makeTempDir("processes-test-");
  const pidFile = path.join(dir, "pid");
  try {
    await Effect.gen(function* () {
      const processes = yield* Processes;
      const cmd = [
        "sh",
        "-c",
        'echo $$ > "$0.new"; mv "$0.new" "$0"; exec sleep 3600',
        pidFile,
      ];
      const limited = yield* Effect.forkChild(
        processes.run({ cmd, stdin: "" }, Duration.seconds(30)),
      );
      yield* Effect.promise(() => exists(pidFile));
      yield* TestClock.adjust("30 seconds");
      expect(yield* Fiber.join(limited)).toEqual(Option.none());
    }).pipe(
      Effect.provide(Layer.merge(Processes.layer, TestClock.layer())),
      Effect.runPromise,
    );
    const pid = Number(fs.readFileSync(pidFile, "utf8"));
    expect(() => process.kill(pid, 0)).toThrow("ESRCH");
  } finally {
    removeTempDir(dir);
  }
});
