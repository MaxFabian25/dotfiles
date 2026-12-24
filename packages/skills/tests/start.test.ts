import { expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { makeTempDir, removeTempDir } from "@dotfiles/platform/testing";

const LIB = path.resolve(import.meta.dir, "../src/lib");

// Prints what it was given and reads itself, then ends with a status of its own, or fails when it is asked to.
const SCRIPT = `
import { Effect, FileSystem } from ${JSON.stringify(Bun.resolveSync("effect", import.meta.dir))};
import { Stdio } from ${JSON.stringify(path.join(LIB, "cli.ts"))};
import { startScript } from ${JSON.stringify(path.join(LIB, "start.ts"))};
startScript((argv, environment, home) => Effect.gen(function* () {
  const files = yield* FileSystem.FileSystem;
  if (argv.includes("fail")) return yield* Effect.fail("it broke");
  yield* (yield* Stdio).out(JSON.stringify([argv, environment.GIVEN, home, yield* files.exists(import.meta.path)]));
  return 7;
}));
`;

test("a script gets its arguments, environment, home folder and this machine's files, and ends with its status", () => {
  const dir = makeTempDir("start-test-");
  try {
    const file = path.join(dir, "script.ts");
    fs.writeFileSync(file, SCRIPT);
    const start = (
      home: string | undefined,
      ...argv: ReadonlyArray<string>
    ) => {
      const done = Bun.spawnSync(
        [process.execPath, "--no-env-file", file, ...argv],
        {
          env: {
            ...process.env,
            GIVEN: "Ø",
            HOME: home,
            USERPROFILE: home, // Windows' own name for it
          },
          stdout: "pipe",
          stderr: "pipe",
        },
      );
      return {
        status: done.exitCode,
        out: done.stdout.toString(),
        err: done.stderr.toString(),
      };
    };
    expect(start(dir, "a", "--b=c")).toEqual({
      status: 7,
      out: JSON.stringify([["a", "--b=c"], "Ø", dir, true]),
      err: "",
    });
    // Windows hands a program its home folder even when the environment leaves it out.
    if (process.platform !== "win32") {
      expect(start(undefined).out).toBe(
        JSON.stringify([[], "Ø", os.userInfo().homedir, true]),
      );
    }
    const failed = start(dir, "fail");
    expect([failed.status, failed.out]).toEqual([1, ""]);
    expect(failed.err).toContain("it broke");
  } finally {
    removeTempDir(dir);
  }
});
