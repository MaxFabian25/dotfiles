import { expect, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { withTempDir } from "@dotfiles/platform/testing";

const REPO = path.resolve(import.meta.dir, "../../..");
const BRIDGE = path.join(REPO, "skills/imagegen/scripts/imagegen_codex.sh");

// Reads `codex exec` arguments as the real one does: `-i` takes every value up to the next flag or `--`, and a run
// without a prompt fails. The file it saves holds the images on its first line and then the prompt.
const CODEX = `
import * as fs from "node:fs";
const args = process.argv.slice(2);
const refuse = (why) => { console.error(why); process.exit(1); };
if (args.shift() !== "exec") refuse("the fake codex only knows exec");
const images = [];
const prompts = [];
while (args.length > 0) {
  const arg = args.shift();
  if (arg === "--") prompts.push(...args.splice(0));
  else if (arg === "-i") {
    while (args.length > 0 && !args[0].startsWith("-")) images.push(args.shift());
  } else if (["--cd", "-s", "-o", "-m"].includes(arg)) args.shift();
  else if (arg.startsWith("-") && arg !== "--skip-git-repo-check") refuse("unexpected argument " + arg);
  else if (!arg.startsWith("-")) prompts.push(arg);
}
if (prompts.length === 0) refuse("Reading prompt from stdin...\\nNo prompt provided via stdin.");
if (prompts.length > 1) refuse("unexpected argument " + prompts[1]);
fs.writeFileSync(/exact path: (.+)/.exec(prompts[0])[1], images.join(" ") + "\\n" + prompts[0]);
`;

/** Runs the real bridge with `codex` as the only codex on PATH and a throwaway home. */
function runBridge(root: string, codex: string, args: ReadonlyArray<string>) {
  const bin = path.join(root, "bin");
  fs.mkdirSync(bin);
  fs.writeFileSync(path.join(bin, "codex"), `#!/bin/sh\n${codex}\n`, {
    mode: 0o755,
  });
  const done = Bun.spawnSync(["bash", BRIDGE, ...args], {
    cwd: root,
    env: {
      HOME: root,
      PATH: `${bin}:${process.env["PATH"] ?? ""}`,
      TMPDIR: root,
    },
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
    timeout: 30_000,
  });
  return {
    exitCode: done.exitCode,
    stdout: done.stdout.toString(),
    stderr: done.stderr.toString(),
  };
}

// Windows has no bash that is certain to be there.
const posix = test.skipIf(process.platform === "win32");

posix.each([
  { flags: [], images: [], says: "Task: a lighthouse" },
  { flags: ["--edit", "a.png"], images: ["a.png"], says: "This is an EDIT" },
  {
    flags: ["--reference", "b.png"],
    images: ["b.png"],
    says: "style/composition references only",
  },
  {
    flags: ["--reference", "b.png", "--edit", "a.png", "--model", "some-model"],
    images: ["a.png", "b.png"],
    says: "Task: a lighthouse",
  },
])(
  "the bridge gives codex the prompt and the images of $flags",
  ({ flags, images, says }) =>
    withTempDir("imagegen-codex-", (root) => {
      const fake = path.join(root, "codex.mjs");
      fs.writeFileSync(fake, CODEX);
      for (const name of ["a.png", "b.png"]) {
        fs.writeFileSync(path.join(root, name), "input");
      }
      const out = path.join(root, "out", "final.png");
      const done = runBridge(
        root,
        `exec '${process.execPath}' --no-env-file '${fake}' "$@"`,
        ["--out", out, "--prompt", "a lighthouse", ...flags],
      );
      expect(done.stderr).not.toContain("Error");
      expect(done.stdout).toBe(`SAVED ${out}\n`);
      expect(done.exitCode).toBe(0);
      const [given, ...prompt] = fs.readFileSync(out, "utf8").split("\n");
      expect(given).toBe(images.join(" "));
      expect(prompt.join("\n")).toContain(says);
    }),
);

posix.each([{ earlier: undefined }, { earlier: "an earlier image" }])(
  "the bridge fails and shows codex's own error when codex makes no image over $earlier",
  ({ earlier }) =>
    withTempDir("imagegen-codex-", (root) => {
      const out = path.join(root, "final.png");
      if (earlier !== undefined) fs.writeFileSync(out, earlier);
      const done = runBridge(root, "echo 'Not logged in' >&2\nexit 1", [
        "--out",
        out,
        "--prompt",
        "a lighthouse",
      ]);
      expect(done.exitCode).toBe(1);
      expect(done.stderr).toContain("Not logged in");
      expect(done.stderr).toContain(
        `the expected output file was not created or changed: ${out}`,
      );
    }),
);
