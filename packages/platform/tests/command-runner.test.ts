import { describe, expect, test } from "vite-plus/test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { Effect, Result } from "effect";
import { CommandRunner } from "../src/index.ts";

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

describe("CommandRunner", () => {
  test("captures stdout, stderr, and exitCode cleanly", () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const runner = yield* CommandRunner;
        const res = yield* runner.run({
          cmd: [
            process.execPath,
            "-e",
            'console.log("hi"); console.error("err");',
          ],
        });
        expect(res.exitCode).toBe(0);
        expect(res.stdout.trim()).toBe("hi");
        expect(res.stderr.trim()).toBe("err");
      }).pipe(Effect.provide(CommandRunner.layer)),
    ));

  test("aborts and actually terminates a long-running subprocess on Effect.timeout", () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dotfiles-cmd-"));
        const pidFile = path.join(dir, "child.pid");
        const runner = yield* CommandRunner;
        try {
          const res = yield* Effect.result(
            runner
              .run({
                cmd: [
                  process.execPath,
                  "-e",
                  `require("node:fs").writeFileSync(${JSON.stringify(pidFile)}, String(process.pid)); await Bun.sleep(30000);`,
                ],
              })
              .pipe(Effect.timeout("300 millis")),
          );
          expect(Result.isFailure(res)).toBe(true);
          yield* Effect.sleep("100 millis");
          if (fs.existsSync(pidFile)) {
            const pid = Number(fs.readFileSync(pidFile, "utf8").trim());
            expect(isPidAlive(pid)).toBe(false);
          }
        } finally {
          fs.rmSync(dir, { recursive: true, force: true });
        }
      }).pipe(Effect.provide(CommandRunner.layer)),
    ));
});
