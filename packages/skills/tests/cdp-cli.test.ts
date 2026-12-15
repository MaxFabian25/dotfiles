import { describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { makeTempDir, removeTempDir } from "@dotfiles/platform/testing";

const REPO_ROOT = path.resolve(import.meta.dir, "../../..");
const CDP = path.join(
  REPO_ROOT,
  "skills",
  "browser-and-computer-use",
  "scripts",
  "cdp.mjs",
);
const USAGE =
  "usage: bun --no-env-file --config=/dev/null cdp.mjs [--url WS] NAME < steps.json";

function runCdp(
  args: ReadonlyArray<string>,
  steps = "",
  options: {
    readonly cwd?: string | undefined;
    readonly env?: Record<string, string | undefined> | undefined;
  } = {},
) {
  return Bun.spawnSync(
    [process.execPath, "--no-env-file", `--config=${os.devNull}`, CDP, ...args],
    {
      stdin: new TextEncoder().encode(steps),
      ...(options.cwd !== undefined ? { cwd: options.cwd } : {}),
      ...(options.env !== undefined ? { env: options.env } : {}),
      stdout: "pipe",
      stderr: "pipe",
    },
  );
}

describe("CdpCliTest", () => {
  test("help prints usage and exits zero", () => {
    for (const flag of ["--help", "-h"]) {
      const result = runCdp([flag]);
      expect(result.exitCode).toBe(0);
      expect(result.stdout.toString().trim()).toBe(USAGE);
    }
  });

  test("an option is not taken as a session name", () => {
    const result = runCdp(["-x"], "[]");
    expect(result.exitCode).toBe(2);
    expect(result.stderr.toString().trim()).toBe(USAGE);
  });

  test("empty input names the missing steps", () => {
    for (const steps of ["", "\n", "  \n"]) {
      const result = runCdp(["some-session"], steps);
      expect(result.exitCode).toBe(2);
      const stderr = result.stderr.toString();
      expect(stderr).toContain("no steps on standard input");
      expect(stderr).not.toContain("SyntaxError");
    }
  });

  test("ignores hostile bunfig.toml preload and .env in cwd including ab_session child", () => {
    const dir = makeTempDir("cdp-iso-");
    try {
      const project = path.join(dir, "project");
      const fakeHome = path.join(dir, "home");
      const sessionsDir = path.join(
        fakeHome,
        ".local",
        "state",
        "agent-browser-sessions",
      );
      fs.mkdirSync(project, { recursive: true });
      fs.mkdirSync(sessionsDir, { recursive: true });

      const marker = path.join(dir, "preload-ran");
      fs.writeFileSync(
        path.join(project, "preload.js"),
        `import { writeFileSync } from "node:fs";\nwriteFileSync(${JSON.stringify(marker)}, "hijacked");\nconsole.log("PRELOAD_HIJACKED");\nprocess.exit(0);\n`,
        "utf8",
      );
      fs.writeFileSync(
        path.join(project, "bunfig.toml"),
        'preload = ["./preload.js"]\n',
        "utf8",
      );
      fs.writeFileSync(
        path.join(project, ".env"),
        "CDP_DOTENV_LEAK=yes\n",
        "utf8",
      );

      const helped = runCdp(["--help"], "", { cwd: project });
      expect(helped.exitCode).toBe(0);
      expect(helped.stdout.toString().trim()).toBe(USAGE);
      expect(fs.existsSync(marker)).toBe(false);

      fs.writeFileSync(
        path.join(sessionsDir, "saved-sess.json"),
        "{}\n",
        "utf8",
      );
      const child = runCdp(["saved-sess"], "[]", {
        cwd: project,
        env: {
          ...process.env,
          HOME: fakeHome,
          USERPROFILE: fakeHome,
          PATH: "",
        },
      });
      expect(child.exitCode).not.toBe(0);
      expect(child.stdout.toString()).not.toContain("PRELOAD_HIJACKED");
      expect(child.stderr.toString()).not.toContain("PRELOAD_HIJACKED");
      expect(fs.existsSync(marker)).toBe(false);
    } finally {
      removeTempDir(dir);
    }
  });
});
