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
