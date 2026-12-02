import { describe, expect, test } from "bun:test";
import * as path from "node:path";

const REPO_ROOT = path.resolve(import.meta.dir, "../../..");
const CDP = path.join(
  REPO_ROOT,
  "skills",
  "browser-and-computer-use",
  "scripts",
  "cdp.mjs",
);
const USAGE = "usage: node cdp.mjs [--url WS] NAME < steps.json";
const NODE = Bun.which("node");

function runCdp(args: ReadonlyArray<string>, steps = "") {
  if (NODE === null) {
    throw new Error("node is not installed");
  }
  return Bun.spawnSync([NODE, CDP, ...args], {
    stdin: new TextEncoder().encode(steps),
    stdout: "pipe",
    stderr: "pipe",
  });
}

describe("CdpCliTest", () => {
  test.skipIf(NODE === null)("help prints usage and exits zero", () => {
    for (const flag of ["--help", "-h"]) {
      const result = runCdp([flag]);
      expect(result.exitCode).toBe(0);
      expect(result.stdout.toString().trim()).toBe(USAGE);
    }
  });

  test.skipIf(NODE === null)("an option is not taken as a session name", () => {
    const result = runCdp(["-x"], "[]");
    expect(result.exitCode).toBe(2);
    expect(result.stderr.toString().trim()).toBe(USAGE);
  });

  test.skipIf(NODE === null)("empty input names the missing steps", () => {
    for (const steps of ["", "\n", "  \n"]) {
      const result = runCdp(["some-session"], steps);
      expect(result.exitCode).toBe(2);
      const stderr = result.stderr.toString();
      expect(stderr).toContain("no steps on standard input");
      expect(stderr).not.toContain("SyntaxError");
    }
  });
});
