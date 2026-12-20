import { describe, expect, test } from "vite-plus/test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  IS_WINDOWS,
  makeTempDir,
  removeTempDir,
} from "@dotfiles/platform/testing";

const REPO_ROOT = path.resolve(import.meta.dirname, "../../..");
const CDP = path.join(
  REPO_ROOT,
  "skills",
  "browser-and-computer-use",
  "scripts",
  "cdp.mjs",
);
const NULL_CONFIG = IS_WINDOWS ? "NUL" : "/dev/null";
const USAGE = `usage: bun --no-env-file --config=${NULL_CONFIG} cdp.mjs [--url WS] NAME < steps.json`;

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
      const dotenvHome = path.join(dir, "dotenv-home");
      const sessionsDir = path.join(
        fakeHome,
        ".local",
        "state",
        "agent-browser-sessions",
      );
      fs.mkdirSync(project, { recursive: true });
      fs.mkdirSync(sessionsDir, { recursive: true });
      fs.mkdirSync(dotenvHome, { recursive: true });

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
        `CDP_DOTENV_LEAK=yes\nHOME=${dotenvHome}\n`,
        "utf8",
      );

      const helped = runCdp(["--help"], "", { cwd: project });
      expect(helped.exitCode).toBe(0);
      expect(helped.stdout.toString().trim()).toBe(USAGE);
      expect(fs.existsSync(marker)).toBe(false);

      const cleanEnv: Record<string, string | undefined> = { ...process.env };
      delete cleanEnv["CDP_DOTENV_LEAK"];

      if (IS_WINDOWS) {
        fs.writeFileSync(
          path.join(sessionsDir, "saved-sess.json"),
          "{}\n",
          "utf8",
        );
        const winEnv: Record<string, string | undefined> = {
          ...cleanEnv,
          USERPROFILE: fakeHome,
          PATH: "",
        };
        delete winEnv["HOME"];
        const child = runCdp(["saved-sess"], "[]", {
          cwd: project,
          env: winEnv,
        });
        expect(child.exitCode).not.toBe(0);
        expect(child.stderr.toString()).toContain("holds no list of flags");
        expect(child.stderr.toString()).not.toContain("no saved flags");
        expect(child.stdout.toString()).not.toContain("PRELOAD_HIJACKED");
        expect(child.stderr.toString()).not.toContain("PRELOAD_HIJACKED");
        expect(fs.existsSync(marker)).toBe(false);
        return;
      }

      const binDir = path.join(dir, "bin");
      fs.mkdirSync(binDir, { recursive: true });
      const probeOut = path.join(dir, "probe.json");
      const probeScript = path.join(binDir, "agent-browser-probe.mjs");
      fs.writeFileSync(
        probeScript,
        `import { writeFileSync } from "node:fs";\nwriteFileSync(${JSON.stringify(probeOut)}, JSON.stringify({ argv: process.argv.slice(2), leak: process.env.CDP_DOTENV_LEAK ?? null }));\nprocess.exit(1);\n`,
        "utf8",
      );
      const fakeAgentBrowser = path.join(binDir, "agent-browser");
      fs.writeFileSync(
        fakeAgentBrowser,
        `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} --no-env-file --config=${os.devNull} ${JSON.stringify(probeScript)} "$@"\n`,
        "utf8",
      );
      fs.chmodSync(fakeAgentBrowser, 0o755);

      const posixEnv: Record<string, string | undefined> = {
        ...cleanEnv,
        HOME: fakeHome,
        USERPROFILE: fakeHome,
        PATH: `${binDir}:${process.env["PATH"] ?? ""}`,
      };

      // Negative control: without --no-env-file, project/.env leaks into the child.
      const leaked = Bun.spawnSync(
        [process.execPath, `--config=${os.devNull}`, CDP, "direct-sess"],
        {
          cwd: project,
          stdin: new TextEncoder().encode("[]"),
          env: posixEnv,
          stdout: "pipe",
          stderr: "pipe",
        },
      );
      expect(leaked.exitCode).not.toBe(0);
      expect(JSON.parse(fs.readFileSync(probeOut, "utf8"))).toMatchObject({
        leak: "yes",
      });

      // Direct cdp.mjs -> agent-browser path keeps .env and bunfig.toml out.
      fs.rmSync(probeOut);
      const direct = runCdp(["direct-sess"], "[]", {
        cwd: project,
        env: posixEnv,
      });
      expect(direct.exitCode).not.toBe(0);
      expect(JSON.parse(fs.readFileSync(probeOut, "utf8"))).toMatchObject({
        leak: null,
      });
      expect(fs.existsSync(marker)).toBe(false);

      // Saved session cdp.mjs -> ab_session.mjs -> agent-browser path keeps .env and bunfig.toml out.
      fs.rmSync(probeOut);
      fs.writeFileSync(
        path.join(sessionsDir, "saved-sess.json"),
        '{"flags":[]}\n',
        "utf8",
      );
      const child = runCdp(["saved-sess"], "[]", {
        cwd: project,
        env: posixEnv,
      });
      expect(child.exitCode).not.toBe(0);
      expect(JSON.parse(fs.readFileSync(probeOut, "utf8"))).toMatchObject({
        leak: null,
      });
      expect(child.stdout.toString()).not.toContain("PRELOAD_HIJACKED");
      expect(child.stderr.toString()).not.toContain("PRELOAD_HIJACKED");
      expect(fs.existsSync(marker)).toBe(false);
    } finally {
      removeTempDir(dir);
    }
  });
});
