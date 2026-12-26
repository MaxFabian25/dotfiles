import { describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { ENV, Pair } from "../../core/tests/pull-fixtures.ts";

const CLI = path.resolve(import.meta.dir, "../src/index.ts");

/** Runs `dotfiles look` where a stand-in for the service manager says that the schedule is on, and exits with code when
 * it's asked to start the pull. The stand-in keeps a test from starting the pull of the machine that it runs on. */
function runLook(pair: Pair, code: number, ...args: ReadonlyArray<string>) {
  const bin = path.join(pair.root, "bin");
  fs.mkdirSync(bin, { recursive: true });
  for (const manager of ["systemctl", "launchctl"]) {
    fs.writeFileSync(
      path.join(bin, manager),
      `#!/bin/sh\ncase "$*" in *start*) echo "$@" >> "${pair.root}/started"; echo refused >&2; exit ${String(code)};; esac\n`,
      { mode: 0o755 },
    );
  }
  const child = Bun.spawnSync(
    [process.execPath, CLI, "look", "--root", pair.public, ...args],
    {
      env: {
        ...ENV,
        HOME: pair.home,
        PATH: `${bin}${path.delimiter}${ENV["PATH"] ?? ""}`,
      },
      stdout: "pipe",
      stderr: "pipe",
    },
  );
  const started = path.join(pair.root, "started");
  return {
    exitCode: child.exitCode,
    out: child.stdout.toString(),
    err: child.stderr.toString(),
    started: fs.existsSync(started) ? fs.readFileSync(started, "utf8") : "",
  };
}

describe.skipIf(process.platform === "win32")("dotfiles look", () => {
  test("starts the pull of the schedule for a release of both repositories", () => {
    const pair = new Pair();
    try {
      const ran = runLook(pair, 0, "--private", pair.private);
      expect([ran.exitCode, ran.err]).toEqual([0, ""]);
      expect(ran.out).toBe(
        `New release, so a pull starts: public ${pair.initial.slice(0, 7)}, private ${pair.privateInitial.slice(0, 7)}\n`,
      );
      expect(ran.started).toContain("pull");
    } finally {
      pair.dispose();
    }
  }, 60_000);

  test("exits 3 when the pull didn't start, and 0 when origin gave no answer", () => {
    const pair = new Pair();
    try {
      const refused = runLook(pair, 5, "--public-only");
      expect(refused.exitCode).toBe(3);
      expect(refused.err).toMatch(/^Dotfiles look stopped: .* 5: refused$/mu);
      fs.rmSync(pair.publicOrigin, { recursive: true });
      const silent = runLook(pair, 0, "--public-only");
      expect(silent.exitCode).toBe(0);
      expect(silent.err).toContain(
        "could not read the newest release from origin",
      );
    } finally {
      pair.dispose();
    }
  }, 60_000);

  test("refuses --public-only beside --private", () => {
    const pair = new Pair();
    try {
      const ran = runLook(pair, 0, "--public-only", "--private", pair.private);
      expect([ran.exitCode, ran.started]).toEqual([2, ""]);
      expect(ran.err).toContain("--public-only cannot be combined");
    } finally {
      pair.dispose();
    }
  }, 60_000);
});
