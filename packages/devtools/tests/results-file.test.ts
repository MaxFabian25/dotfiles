import { describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  NULL_DEVICE,
  makeTempDir,
  removeTempDir,
} from "@dotfiles/platform/testing";
import { Effect } from "effect";
import { runSkillTriggersCli } from "../src/index.ts";
import { checkResultsPlace, writeResults } from "../src/results-file.ts";
import { sameFile } from "../src/stream-lines.ts";

const IS_WINDOWS = process.platform === "win32";
const testPosix = test.skipIf(IS_WINDOWS);
// Root may write to a protected file or folder.
const testAsUser = test.skipIf(IS_WINDOWS || process.getuid?.() === 0);
const otherGroup = process
  .getgroups?.()
  .find((group) => group !== process.getgid?.());

const withDir = (use: (dir: string) => Promise<void> | void) => async () => {
  const dir = fs.realpathSync(makeTempDir("results-file-"));
  try {
    await use(dir);
  } finally {
    removeTempDir(dir);
  }
};

const modeOf = (file: string) => fs.statSync(file).mode & 0o777;

const ROW = {
  target: "prose",
  query: "Proofread this",
  should_trigger: true,
  run: 0,
  model: "m",
  tools: [],
  skills: [],
  end: "result",
  triggered: false,
};

const TOOL = [
  process.execPath,
  "--no-env-file",
  `--config=${NULL_DEVICE}`,
  path.resolve(import.meta.dir, "../src/skill-triggers.ts"),
  "--rerun-cut-off",
];
const SUMMARY =
  "model: m\nprose: should-trigger 0/1, 0 cut off; near-miss false triggers 0/0, 0 cut off\n";

function saveRow(dir: string, row: object = ROW): string {
  const earlier = path.join(dir, "earlier.json");
  fs.writeFileSync(earlier, JSON.stringify([row]));
  return earlier;
}

describe("an existing results file", () => {
  testAsUser(
    "that is write-protected is kept, and no session starts",
    withDir(async (dir) => {
      const queries = path.join(dir, "queries.json");
      const out = path.join(dir, "out.json");
      const started = path.join(dir, "started");
      const claudeCli = path.join(dir, "claude");
      fs.writeFileSync(
        queries,
        JSON.stringify([{ target: "t", query: "q", should_trigger: true }]),
      );
      fs.writeFileSync(claudeCli, `#!/bin/sh\n: > '${started}'\n`, {
        mode: 0o755,
      });
      fs.writeFileSync(out, "baseline", { mode: 0o444 });
      let err = "";
      const code = await Effect.runPromise(
        runSkillTriggersCli(
          [queries, out],
          {
            stdout: () => undefined,
            stderr: (text) => {
              err += text;
            },
          },
          { claudeCli, homeDir: dir },
        ),
      );
      expect(code).toBe(1);
      expect(err).toContain(`Cannot write output ${out}: EACCES`);
      expect(fs.existsSync(started)).toBe(false);
      expect(fs.readFileSync(out, "utf-8")).toBe("baseline");
      expect(modeOf(out)).toBe(0o444);
      expect(() => {
        writeResults(out, "new");
      }).toThrow("EACCES");
      expect(fs.readFileSync(out, "utf-8")).toBe("baseline");
    }),
  );

  testPosix(
    "keeps its rights",
    withDir((dir) => {
      const out = path.join(dir, "out.json");
      fs.writeFileSync(out, "old");
      for (const mode of [0o600, 0o664]) {
        fs.chmodSync(out, mode);
        writeResults(out, "new");
        expect(modeOf(out)).toBe(mode);
      }
      expect(fs.readFileSync(out, "utf-8")).toBe("new");
    }),
  );

  test.skipIf(IS_WINDOWS || otherGroup === undefined)(
    "keeps its group",
    withDir((dir) => {
      const out = path.join(dir, "out.json");
      fs.writeFileSync(out, "old");
      fs.chownSync(out, fs.statSync(out).uid, otherGroup ?? -1);
      writeResults(out, "new");
      expect(fs.statSync(out).gid).toBe(otherGroup ?? -1);
      expect(fs.readFileSync(out, "utf-8")).toBe("new");
    }),
  );
});

describe("a file that a shell is appending to", () => {
  for (const [place, descriptor] of [
    ["/dev/stdout", 1],
    ["/dev/stderr", 2],
    ["/dev/fd/3", 3],
  ] as const) {
    testPosix(
      `keeps its text and later output when the results go to ${place}`,
      withDir((dir) => {
        const earlier = saveRow(dir);
        const log = path.join(dir, "log");
        fs.writeFileSync(log, "before\n");
        const run = Bun.spawnSync(
          [
            "sh",
            "-c",
            `log=$1; shift; { "$@"; echo after >&${String(descriptor)}; } ${String(descriptor)}>> "$log"`,
            "sh",
            log,
            ...TOOL,
            earlier,
            place,
          ],
          { env: { HOME: dir, PATH: process.env["PATH"] } },
        );
        expect(run.stderr.toString()).toBe("");
        expect(run.stdout.toString()).toBe(descriptor === 1 ? "" : SUMMARY);
        expect(fs.readFileSync(log, "utf-8")).toBe(
          `before\n${JSON.stringify([ROW], null, 1)}${descriptor === 1 ? SUMMARY : ""}after\n`,
        );
      }),
    );
  }
});

describe("a place that can't take the results is refused beforehand", () => {
  const refuses = (dir: string, out: string, reason: string) => {
    const before = fs.readdirSync(dir);
    expect(() => {
      checkResultsPlace(out);
    }).toThrow(reason);
    expect(fs.readdirSync(dir)).toEqual(before);
  };

  testAsUser(
    "a folder that isn't writable",
    withDir((dir) => {
      const folder = path.join(dir, "folder");
      const old = path.join(folder, "old.json");
      fs.mkdirSync(folder);
      fs.writeFileSync(old, "old");
      fs.chmodSync(folder, 0o555);
      try {
        refuses(folder, old, "EACCES");
        refuses(folder, path.join(folder, "new.json"), "EACCES");
      } finally {
        fs.chmodSync(folder, 0o755);
      }
    }),
  );

  test(
    "a folder, or a file with a second name",
    withDir((dir) => {
      const old = path.join(dir, "old.json");
      fs.writeFileSync(old, "old");
      refuses(dir, dir, "it is a folder");
      fs.linkSync(old, path.join(dir, "second.json"));
      refuses(dir, old, "a hard link");
    }),
  );

  test(
    "a name that is empty or that of a folder",
    withDir((dir) => {
      const parent = `${dir}${path.sep}`;
      for (const out of ["", ".", "..", parent, `${parent}results/`]) {
        refuses(dir, out, "the name is empty or that of a folder");
      }
    }),
  );

  testPosix(
    "a descriptor that isn't open",
    withDir((dir) => {
      refuses(dir, "/dev/fd/987", "EBADF");
    }),
  );

  testPosix(
    "the file that standard output already goes to",
    withDir((dir) => {
      const log = path.join(dir, "log");
      const run = Bun.spawnSync([
        "sh",
        "-c",
        'log=$1; shift; "$@" >> "$log"',
        "sh",
        log,
        ...TOOL,
        saveRow(dir),
        log,
      ]);
      expect(run.exitCode).toBe(1);
      expect(run.stderr.toString()).toContain("Name /dev/stdout");
      expect(fs.readFileSync(log, "utf-8")).toBe("");
    }),
  );

  testPosix(
    "the file that standard error already goes to",
    withDir((dir) => {
      const log = path.join(dir, "log");
      fs.writeFileSync(log, "before\n");
      const run = Bun.spawnSync([
        "sh",
        "-c",
        'log=$1; shift; "$@" 2>> "$log"',
        "sh",
        log,
        ...TOOL,
        saveRow(dir),
        log,
      ]);
      expect(run.exitCode).toBe(1);
      expect(run.stdout.toString()).toBe("");
      expect(fs.readFileSync(log, "utf-8")).toStartWith(
        `before\nCannot write output ${log}: standard output or standard error already goes to this file`,
      );
    }),
  );

  testPosix(
    "standard input",
    withDir((dir) => {
      refuses(dir, "/dev/stdin", "it is standard input");
    }),
  );

  // Only an administrator can make a file that belongs to someone else, and GitHub's runners are one without a password.
  test.skipIf(IS_WINDOWS || process.env["GITHUB_ACTIONS"] !== "true")(
    "a file of another user",
    withDir((dir) => {
      const out = path.join(dir, "out.json");
      fs.writeFileSync(out, "old");
      fs.chmodSync(out, 0o666);
      expect(Bun.spawnSync(["sudo", "-n", "chown", "0:0", out]).exitCode).toBe(
        0,
      );
      refuses(dir, out, "it belongs to user 0 and group 0");
      expect(fs.readFileSync(out, "utf-8")).toBe("old");
    }),
  );
});

testPosix(
  "/dev/stdout never adds to the results that the runs come from",
  withDir((dir) => {
    const earlier = saveRow(dir);
    const run = Bun.spawnSync([
      "sh",
      "-c",
      'log=$1; shift; "$@" >> "$log"',
      "sh",
      earlier,
      ...TOOL,
      earlier,
      "/dev/stdout",
    ]);
    expect(run.exitCode).toBe(2);
    expect(fs.readFileSync(earlier, "utf-8")).toBe(JSON.stringify([ROW]));
  }),
);

testPosix(
  "results never replace the earlier ones that come through /dev/stdin",
  withDir((dir) => {
    const earlier = saveRow(dir);
    const run = Bun.spawnSync([
      "sh",
      "-c",
      'earlier=$1; shift; "$@" < "$earlier"',
      "sh",
      earlier,
      ...TOOL,
      "/dev/stdin",
      earlier,
    ]);
    expect(run.exitCode).toBe(2);
    expect(fs.readFileSync(earlier, "utf-8")).toBe(JSON.stringify([ROW]));
  }),
);

/** A named pipe that is open for reading and writing, where a full pipe refuses a write and an empty one a read. */
function withPipe(
  dir: string,
  use: (pipe: string, descriptor: number) => void,
): void {
  const pipe = path.join(dir, "pipe");
  expect(Bun.spawnSync(["mkfifo", pipe]).exitCode).toBe(0);
  const descriptor = fs.openSync(
    pipe,
    fs.constants.O_RDWR | fs.constants.O_NONBLOCK,
  );
  try {
    use(pipe, descriptor);
  } finally {
    fs.closeSync(descriptor);
  }
}

testPosix(
  "a slow reader gets every row from a pipe that refuses writes while it is full",
  withDir(async (dir) => {
    const text = "é".repeat(150_000);
    const received = path.join(dir, "received");
    const pipe = path.join(dir, "pipe");
    // The writes start here and not in a child, because Bun.spawn makes a pipe that it passes on wait again.
    let reader: Bun.Subprocess | undefined;
    try {
      withPipe(dir, (_, descriptor) => {
        reader = Bun.spawn(
          ["sh", "-c", 'sleep 0.3; exec cat "$1"', "sh", pipe],
          { stdout: Bun.file(received) },
        );
        writeResults(`/dev/fd/${String(descriptor)}`, text);
      });
      expect(await reader?.exited).toBe(0);
    } finally {
      reader?.kill();
    }
    expect(fs.readFileSync(received, "utf-8") === text).toBe(true);
  }),
);

testPosix(
  "a reader that closes early makes the write fail",
  withDir((dir) => {
    const pipe = path.join(dir, "pipe");
    expect(Bun.spawnSync(["mkfifo", pipe]).exitCode).toBe(0);
    const { O_NONBLOCK, O_RDONLY, O_WRONLY } = fs.constants;
    const reader = fs.openSync(pipe, O_RDONLY | O_NONBLOCK);
    const writer = fs.openSync(pipe, O_WRONLY | O_NONBLOCK);
    fs.closeSync(reader);
    try {
      expect(() => {
        writeResults(`/dev/fd/${String(writer)}`, "new");
      }).toThrow("EPIPE");
    } finally {
      fs.closeSync(writer);
    }
  }),
);

testPosix(
  "results reach a pipe that has a name of its own, and it stays a pipe",
  withDir((dir) => {
    withPipe(dir, (pipe, descriptor) => {
      const bytes = Buffer.alloc(100);
      checkResultsPlace(pipe);
      expect(() => fs.readSync(descriptor, bytes)).toThrow("EAGAIN");
      writeResults(pipe, "new");
      expect(bytes.toString("utf-8", 0, fs.readSync(descriptor, bytes))).toBe(
        "new",
      );
      expect(fs.statSync(pipe).isFIFO()).toBe(true);
    });
  }),
);

test(
  "results to /dev/stdout reach a pipe whole, before the summary",
  withDir((dir) => {
    const row = { ...ROW, query: "q".repeat(300_000) };
    const run = Bun.spawnSync([...TOOL, saveRow(dir, row), "/dev/stdout"]);
    expect(run.stderr.toString()).toBe("");
    expect(run.stdout.toString()).toBe(
      JSON.stringify([row], null, 1) + SUMMARY,
    );
  }),
);

test(
  "the check leaves a usable place as it was",
  withDir((dir) => {
    const old = path.join(dir, "old.json");
    fs.writeFileSync(old, "old");
    checkResultsPlace(old);
    checkResultsPlace(path.join(dir, "new.json"));
    checkResultsPlace(os.devNull);
    writeResults(os.devNull, "new");
    expect(fs.readdirSync(dir)).toEqual(["old.json"]);
    expect(fs.readFileSync(old, "utf-8")).toBe("old");
  }),
);

testPosix(
  "a link to a file that doesn't exist yet stays a link",
  withDir((dir) => {
    const folder = path.join(dir, "folder");
    fs.mkdirSync(folder);
    fs.symlinkSync("target.json", path.join(folder, "second"));
    fs.symlinkSync(path.join("folder", "second"), path.join(dir, "first"));
    checkResultsPlace(path.join(dir, "first"));
    expect(fs.readdirSync(folder)).toEqual(["second"]);
    writeResults(path.join(dir, "first"), "new");
    expect(fs.lstatSync(path.join(dir, "first")).isSymbolicLink()).toBe(true);
    expect(fs.lstatSync(path.join(folder, "second")).isSymbolicLink()).toBe(
      true,
    );
    expect(fs.readFileSync(path.join(folder, "target.json"), "utf-8")).toBe(
      "new",
    );
  }),
);

test.skipIf(process.platform !== "linux")(
  "the same file number on two disks is two files",
  () => {
    expect(fs.statSync("/proc").ino).toBe(fs.statSync("/sys").ino);
    expect(sameFile("/proc", "/sys")).toBe(false);
    expect(sameFile("/proc", "/proc/.")).toBe(true);
  },
);

test(
  "a prompts file with an unknown field is refused",
  withDir(async (dir) => {
    const queries = path.join(dir, "queries.json");
    const out = path.join(dir, "out.json");
    fs.writeFileSync(
      queries,
      JSON.stringify([
        { target: "t", query: "q", should_trigger: true, kind: "explicit" },
      ]),
    );
    let err = "";
    const code = await Effect.runPromise(
      runSkillTriggersCli([queries, out, "--runs", "0"], {
        stdout: () => undefined,
        stderr: (text) => {
          err += text;
        },
      }),
    );
    expect(code).toBe(1);
    expect(err).toContain("Invalid queries JSON");
    expect(fs.existsSync(out)).toBe(false);
  }),
);
