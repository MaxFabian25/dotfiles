import { expect, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { withTempDir } from "@dotfiles/platform/testing";

const SCRIPT = path.resolve(
  import.meta.dir,
  "../../../scripts/check-overlays.ts",
);

test("the overlay check says so when there is no commit to compare with", () =>
  withTempDir("check-overlays-", (root) => {
    const setup = path.join(root, "setup");
    fs.mkdirSync(setup);
    fs.writeFileSync(path.join(setup, "setup.toml"), "schema = 1\n");
    fs.mkdirSync(path.join(root, "tests"));
    fs.writeFileSync(
      path.join(root, "tests", "overlay-exceptions.json"),
      '{"schema": 1, "exceptions": {}}',
    );
    const done = Bun.spawnSync(
      [process.execPath, "--no-env-file", SCRIPT, "--repo", root],
      {
        env: { PATH: process.env["PATH"], GIT_CEILING_DIRECTORIES: root },
        stdout: "pipe",
        stderr: "pipe",
      },
    );
    expect(done.stderr.toString()).toContain("so nothing was checked\n");
    expect(done.exitCode).toBe(0);
  }));
