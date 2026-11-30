import { expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { bunScript } from "../src/lib/cli.ts";

// On every system the tests run on, Windows included, where Bun refuses --config=/dev/null.
test("bunScript runs a script with no .env or bunfig.toml from the folder it starts in", () => {
  const box = fs.mkdtempSync(path.join(os.tmpdir(), "bun-script-"));
  try {
    const project = path.join(box, "project");
    fs.mkdirSync(project);
    fs.writeFileSync(
      path.join(project, "preload.js"),
      "console.log('preload');\nprocess.exit(0);\n",
    );
    fs.writeFileSync(
      path.join(project, "bunfig.toml"),
      'preload = ["./preload.js"]\n',
    );
    fs.writeFileSync(path.join(project, ".env"), "FROM_DOTENV=yes\n");
    const script = path.join(box, "script.mjs");
    fs.writeFileSync(
      script,
      "console.log(`script ${process.env.FROM_DOTENV ?? 'no .env'}`);\nprocess.exit(3);\n",
    );
    const done = Bun.spawnSync(bunScript(script), {
      cwd: project,
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(done.stderr.toString()).toBe("");
    expect([done.exitCode, done.stdout.toString()]).toEqual([
      3,
      "script no .env\n",
    ]);
  } finally {
    fs.rmSync(box, { recursive: true, force: true });
  }
});
