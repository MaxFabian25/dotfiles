import { expect, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { isolatedGitEnv, withTempDir } from "@dotfiles/platform/testing";

const SCRIPT = path.resolve(
  import.meta.dir,
  "../../../scripts/check-overlays.ts",
);

function inRoot(root: string, ...command: ReadonlyArray<string>) {
  return Bun.spawnSync([...command], {
    cwd: root,
    // CI names the pull request's base branch, which these repositories don't have.
    env: isolatedGitEnv({
      GIT_CEILING_DIRECTORIES: root,
      GITHUB_BASE_REF: undefined,
    }),
    stdout: "pipe",
    stderr: "pipe",
  });
}

const check = (root: string) =>
  inRoot(root, process.execPath, "--no-env-file", SCRIPT, "--repo", root);

function writeSetup(root: string): void {
  fs.mkdirSync(path.join(root, "setup"));
  fs.writeFileSync(
    path.join(root, "setup", "setup.toml"),
    "schema = 1\npublic = true\n",
  );
  fs.mkdirSync(path.join(root, "tests"));
  fs.writeFileSync(
    path.join(root, "tests", "overlay-exceptions.json"),
    '{"schema": 1, "exceptions": {}}',
  );
}

test("the overlay check says so when there is no commit to compare with", () =>
  withTempDir("check-overlays-", (root) => {
    writeSetup(root);
    const done = check(root);
    expect(done.stderr.toString()).toContain("so nothing was checked\n");
    expect(done.exitCode).toBe(0);
  }));

test("a runtime pin of an older form in the base commit doesn't stop the overlay check", () =>
  withTempDir("check-overlays-", (root) => {
    writeSetup(root);
    const pin = path.join(root, "setup", "codex-runtime.toml");
    fs.writeFileSync(pin, 'version = "1"\nurl = "https://example.invalid"\n');
    inRoot(root, "git", "init", "-q", "-b", "main");
    inRoot(root, "git", "add", "-A");
    const identity = ["-c", "user.name=t", "-c", "user.email=t@example.com"];
    const saved = inRoot(root, "git", ...identity, "commit", "-qm", "base");
    expect(saved.exitCode, saved.stderr.toString()).toBe(0);
    fs.rmSync(pin);
    const done = check(root);
    expect(done.stderr.toString()).toBe("");
    expect(done.exitCode).toBe(0);
  }));
