import { expect, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import {
  makeTempDir,
  removeTempDir,
  withTempDir,
} from "@dotfiles/platform/testing";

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

/** The real bridge's command, with `codex` as the only codex on PATH, more `fakes` beside it and a throwaway home. */
function bridge(
  root: string,
  codex: string,
  args: ReadonlyArray<string>,
  fakes: Readonly<Record<string, string>> = {},
) {
  const bin = path.join(root, "bin");
  fs.mkdirSync(bin);
  for (const [name, script] of Object.entries({ ...fakes, codex })) {
    fs.writeFileSync(path.join(bin, name), `#!/bin/sh\n${script}\n`, {
      mode: 0o755,
    });
  }
  return {
    command: ["bash", BRIDGE, ...args],
    env: {
      HOME: root,
      PATH: `${bin}:${process.env["PATH"] ?? ""}`,
      TMPDIR: root,
    },
  };
}

/** Runs the real bridge to its end, with the arguments of `bridge`. */
function runBridge(...given: Parameters<typeof bridge>) {
  const [root] = given;
  const { command, env } = bridge(...given);
  const done = Bun.spawnSync(command, {
    cwd: root,
    env,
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
        `codex exited 1 and did not create or change ${out}`,
      );
      expect(done.stderr).not.toMatch(/network|danger-full-access/);
    }),
);

posix("the bridge shows codex's last message when it made no image", () =>
  withTempDir("imagegen-codex-", (root) => {
    const done = runBridge(
      root,
      `while [ "$1" != -o ]; do shift; done\necho 'The image_gen tool is missing.' > "$2"`,
      ["--out", path.join(root, "final.png"), "--prompt", "a lighthouse"],
    );
    expect(done.exitCode).toBe(1);
    expect(done.stderr).toContain(
      "Last codex message:\nThe image_gen tool is missing.\n",
    );
  }),
);

posix.each(["abc", "", "-5", "1.5"])(
  "the bridge refuses the time limit '%s' before it starts codex",
  (limit) =>
    withTempDir("imagegen-codex-", (root) => {
      const started = path.join(root, "started");
      const done = runBridge(root, `touch '${started}'`, [
        "--out",
        path.join(root, "final.png"),
        "--prompt",
        "a lighthouse",
        "--timeout",
        limit,
      ]);
      expect(done.exitCode).toBe(1);
      expect(done.stderr).toContain(
        `--timeout takes a whole number of seconds, not '${limit}'.`,
      );
      expect(fs.existsSync(started)).toBe(false);
    }),
);

posix("the bridge says when codex ran out of time", () =>
  withTempDir("imagegen-codex-", (root) => {
    const out = path.join(root, "final.png");
    // Stands in for `timeout`, which not every system has, and exits as the real one does when the time is up.
    const done = runBridge(
      root,
      "exit 0",
      ["--out", out, "--prompt", "a lighthouse", "--timeout", "7"],
      { timeout: 'echo "$1" > limit\nexit 124' },
    );
    expect(fs.readFileSync(path.join(root, "limit"), "utf8")).toBe("7\n");
    expect(done.exitCode).toBe(1);
    expect(done.stderr).toContain(
      `codex was stopped after 7 seconds and did not create or change ${out}`,
    );
  }),
);

const WHOLE = "\\211PNG made up \\000\\000\\000\\000IEND\\256B\\140\\202";
posix.each([
  ["final.png", WHOLE, 0, ""],
  ["final.png", "\\211PNG made", 1, "left only a part of the image"],
  ["final.jpg", "made up", 0, "look whether the image is whole"],
])(
  "after a stop, %s that holds %j exits with %i",
  (name, bytes, exitCode, said) =>
    withTempDir("imagegen-codex-", (root) => {
      const out = path.join(root, name);
      const done = runBridge(
        root,
        `printf '${bytes}' > '${out}'`,
        ["--out", out, "--prompt", "a lighthouse", "--timeout", "7"],
        { timeout: 'shift; "$@"\nexit 124' },
      );
      expect(done.exitCode).toBe(exitCode);
      expect(done.stdout).toBe(exitCode === 0 ? `SAVED ${out}\n` : "");
      expect(done.stderr).toContain(said);
    }),
);

posix(
  "the bridge doesn't wait for input that never ends",
  async () => {
    const root = makeTempDir("imagegen-codex-");
    try {
      const out = path.join(root, "final.png");
      // Like `codex exec`, reads its input to the end before it starts.
      const { command, env } = bridge(
        root,
        `cat > /dev/null\necho made > '${out}'`,
        ["--out", out, "--prompt", "a lighthouse"],
      );
      const running = Bun.spawn(command, {
        cwd: root,
        env,
        stdin: "pipe",
        stdout: "pipe",
        stderr: "ignore",
        timeout: 10_000,
      });
      expect(await new Response(running.stdout).text()).toBe(`SAVED ${out}\n`);
      expect(await running.exited).toBe(0);
      await running.stdin.end();
    } finally {
      removeTempDir(root);
    }
  },
  20_000,
);
