import { describe, expect, setDefaultTimeout, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { Effect, Schema } from "effect";
import { Ending } from "@dotfiles/core";
import { runCli } from "../src/index.ts";
import {
  commit,
  ENV,
  Pair,
  recordingSync,
} from "../../core/tests/pull-fixtures.ts";

setDefaultTimeout(60_000);

const CLI = path.resolve(import.meta.dir, "../src/index.ts");
const decodeEnding = Schema.decodeUnknownSync(Ending, {
  onExcessProperty: "error",
});

describe("dotfiles pull and dotfiles schedule arguments", () => {
  test("refuse --apply until this engine's sync applies, an unknown flag, and a wait that is no number of seconds", () =>
    Effect.runPromise(
      Effect.gen(function* () {
        expect(yield* runCli(["pull", "--apply"])).toBe(2);
        expect(
          yield* runCli(["pull", "--update", "--apply", "--wait", "0"]),
        ).toBe(2);
        expect(yield* runCli(["pull", "--bogus"])).toBe(2);
        for (const refused of ["nan", "-1", "inf", "Infinity"]) {
          expect(yield* runCli(["pull", "--wait", refused])).toBe(2);
        }
        expect(yield* runCli(["pull", "stray"])).toBe(2);
        expect(yield* runCli(["schedule"])).toBe(2);
        expect(yield* runCli(["schedule", "--private", "/p", "--apply"])).toBe(
          2,
        );
      }),
    ));
});

describe("dotfiles pull reads its arguments as argparse reads pull.py's", () => {
  const ending = (args: ReadonlyArray<string>, home: string) => {
    const child = Bun.spawnSync(
      [process.execPath, CLI, "pull", "--json", ...args],
      {
        env: { ...ENV, HOME: home, USERPROFILE: home },
        stdout: "pipe",
        stderr: "pipe",
      },
    );
    const read = decodeEnding(JSON.parse(child.stdout.toString()));
    expect(child.exitCode).toBe(read.exitCode);
    return read;
  };

  test("a usage error exits 2 and is named one, and --help exits 0", () => {
    const pair = new Pair();
    try {
      for (const args of [
        ["--wait", ""],
        ["--wait=x"],
        ["--update=yes"],
        ["--wait"],
        ["--bogus"],
        ["--"],
      ]) {
        expect(ending(args, pair.home)).toMatchObject({
          status: "usage-error",
          exitCode: 2,
        });
      }
      for (const args of [["--help"], ["-h"], ["--he"], ["--bogus", "-h"]]) {
        expect(ending(args, pair.home)).toMatchObject({
          status: "help",
          exitCode: 0,
        });
      }
      expect(ending(["--wait", "x", "--help"], pair.home).status).toBe(
        "usage-error",
      );
    } finally {
      pair.dispose();
    }
  });

  test("a negative number is a flag's value, and --wait reads digits with underscores, as argparse and float() do", () => {
    const pair = new Pair();
    try {
      commit(pair.public, "sync.py", recordingSync(0));
      // A root named -1 is no checkout, so that pull stops at its clean check, after the parse took the value.
      const negative = ending(["--root", "-1", "--wait", "0"], pair.home);
      expect(negative.status).toBe("stopped");
      expect(negative.steps.map((step) => step.step)).toEqual(["lock"]);
      const underscored = ending(
        ["--root", pair.public, "--private", pair.private, "--wait", "1_000"],
        pair.home,
      );
      expect(underscored.status).not.toBe("usage-error");
      expect(underscored.steps.map((step) => step.step).slice(0, 2)).toEqual([
        "lock",
        "clean",
      ]);
    } finally {
      pair.dispose();
    }
  });

  test("--flag=value and a unique prefix of a flag are the flag", () => {
    const pair = new Pair();
    try {
      commit(pair.public, "sync.py", recordingSync(0));
      const read = ending(
        [`--root=${pair.public}`, `--priv=${pair.private}`, "--wait=0"],
        pair.home,
      );
      expect(read.status).not.toBe("usage-error");
      expect(read.steps.map((step) => step.step).slice(0, 2)).toEqual([
        "lock",
        "clean",
      ]);
    } finally {
      pair.dispose();
    }
  });
});

describe("dotfiles pull end to end", () => {
  test("with --json, stdout holds only the ending, and the sync's own report goes to stderr", async () => {
    const pair = new Pair();
    try {
      commit(
        pair.public,
        "sync.py",
        recordingSync(1, "print('the sync reports to stdout')"),
      );
      const child = Bun.spawnSync(
        [
          process.execPath,
          CLI,
          "pull",
          "--root",
          pair.public,
          "--private",
          pair.private,
          "--wait",
          "0",
          "--json",
        ],
        {
          env: { ...ENV, HOME: pair.home, USERPROFILE: pair.home },
          stdout: "pipe",
          stderr: "pipe",
        },
      );
      const ending = decodeEnding(JSON.parse(child.stdout.toString()));
      const uv = Bun.which("uv") !== null;
      expect(child.exitCode).toBe(uv ? 1 : 3);
      expect(child.exitCode).toBe(ending.exitCode);
      if (uv) {
        expect(ending.status).toBe("changes-remain");
        expect(ending.steps.map((step) => step.step)).toEqual([
          "lock",
          "clean",
          "sync",
          "home-files",
        ]);
        expect(child.stderr.toString()).toContain("the sync reports to stdout");
      } else {
        expect(ending.stop).toBe("uv is not on PATH to run sync.py");
      }
      expect(fs.existsSync(path.join(pair.state, "pull.lock"))).toBe(true);
      expect(fs.existsSync(path.join(pair.state, "pull.lock.holder"))).toBe(
        false,
      );
    } finally {
      pair.dispose();
    }
  });

  test.skipIf(process.platform === "win32" || Bun.which("uv") === null)(
    "a SIGTERM during the sync stops it, exits 143 and leaves no holder note and no record folder behind",
    async () => {
      const pair = new Pair();
      try {
        const started = path.join(pair.root, "sync-started");
        commit(
          pair.public,
          "sync.py",
          `import pathlib, time\npathlib.Path(${JSON.stringify(started)}).write_text("1")\ntime.sleep(60)\n`,
        );
        const child = Bun.spawn(
          [
            process.execPath,
            CLI,
            "pull",
            "--root",
            pair.public,
            "--private",
            pair.private,
            "--wait",
            "0",
          ],
          {
            env: { ...ENV, HOME: pair.home, USERPROFILE: pair.home },
            stdout: "ignore",
            stderr: "pipe",
          },
        );
        const deadline = Date.now() + 30_000;
        while (!fs.existsSync(started) && Date.now() < deadline) {
          await Bun.sleep(50);
        }
        expect(fs.existsSync(started)).toBe(true);
        expect(fs.existsSync(path.join(pair.state, "pull.lock.holder"))).toBe(
          true,
        );
        child.kill("SIGTERM");
        expect(await child.exited).toBe(143);
        expect(await new Response(child.stderr).text()).not.toContain(
          "Dotfiles pull stopped",
        );
        expect(fs.existsSync(path.join(pair.state, "pull.lock.holder"))).toBe(
          false,
        );
        expect(fs.readdirSync(path.join(pair.state, "sync-endings"))).toEqual(
          [],
        );
      } finally {
        pair.dispose();
      }
    },
  );

  test("schedule without --install names the files it would install", async () => {
    const pair = new Pair();
    try {
      const child = Bun.spawnSync(
        [
          process.execPath,
          CLI,
          "schedule",
          "--root",
          pair.public,
          "--private",
          pair.private,
          "--json",
        ],
        {
          env: { ...ENV, HOME: pair.home, USERPROFILE: pair.home },
          stdout: "pipe",
          stderr: "pipe",
        },
      );
      const ending = decodeEnding(JSON.parse(child.stdout.toString()));
      if (Bun.which("uv") === null) {
        expect([child.exitCode, ending.stop]).toEqual([
          3,
          "Install uv before scheduling dotfiles",
        ]);
        return;
      }
      expect([child.exitCode, ending.status]).toEqual([0, "in-step"]);
      expect(child.stderr.toString()).toContain("would install ");
      expect(fs.existsSync(path.join(pair.home, ".config"))).toBe(false);
    } finally {
      pair.dispose();
    }
  });
});
