import { afterEach, beforeEach, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  IS_WINDOWS,
  makeTempDir,
  removeTempDir,
} from "@dotfiles/platform/testing";
import { Effect, Fiber, Layer } from "effect";
import { TestClock } from "effect/testing";
import { cuaCommand } from "../src/browser-and-computer-use/lib/cua-command.ts";
import { main } from "../src/browser-and-computer-use/scripts/cua-js.ts";
import { recordingStdio } from "../src/lib/cli.ts";
import { Processes } from "../src/lib/processes.ts";

const CUA_JS = path.resolve(
  import.meta.dir,
  "../../../skills/browser-and-computer-use/scripts/cua-js.mjs",
);

let dir = "";

beforeEach(() => {
  dir = makeTempDir("cua-js-test-");
});

afterEach(() => {
  removeTempDir(dir);
});

/** The machine's own PATH can hold the real driver and its wrapper. */
const searchPath = () => [dir, "/usr/bin", "/bin"].join(path.delimiter);

const run = async (
  args: ReadonlyArray<string>,
  stdin = "return 1",
  PATH = searchPath(),
) => {
  const child = Bun.spawn(
    [
      process.execPath,
      "--no-env-file",
      `--config=${os.devNull}`,
      CUA_JS,
      ...args,
    ],
    {
      cwd: dir,
      env: { ...process.env, PATH },
      stdin: new TextEncoder().encode(stdin),
      stdout: "pipe",
      stderr: "pipe",
    },
  );
  const [code, out, err] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]);
  return { code, out, err };
};

// Puts a cua-driver on PATH that keeps its arguments and its input, then prints `answer`.
const answering = (answer: unknown, status = 0, stderr = "") => {
  const text = typeof answer === "string" ? answer : JSON.stringify(answer);
  fs.writeFileSync(path.join(dir, "answer"), text);
  fs.writeFileSync(path.join(dir, "stderr"), stderr);
  fs.writeFileSync(
    path.join(dir, "cua-driver"),
    `#!/bin/sh\necho "$*" > '${dir}/argv'\ncat > '${dir}/request'\ncat '${dir}/answer'\ncat '${dir}/stderr' >&2\nexit ${String(status)}\n`,
    { mode: 0o755 },
  );
};

const request = (): unknown =>
  JSON.parse(fs.readFileSync(path.join(dir, "request"), "utf8"));

// The fake cua-driver is a shell script, which Windows cannot start from PATH.
const testPosix = test.skipIf(IS_WINDOWS);

testPosix("prints the script's console output and its value", async () => {
  answering({
    ok: true,
    console: ["one", "two"],
    console_truncated: true,
    value: { rows: [1, 2] },
    calls: [{ call: 1, line: 2, op: "click", ms: 5, ok: true }],
    duration_ms: 9,
  });
  expect(await run([])).toEqual({
    code: 0,
    out: 'console: one\nconsole: two\nconsole: (truncated)\n{"rows":[1,2]}\n',
    err: "",
  });
  expect(fs.readFileSync(path.join(dir, "argv"), "utf8")).toBe(
    "call run_script\n",
  );
  expect(request()).toEqual({ script: "return 1" });
});

testPosix(
  "asks through the wrapper where one is installed, because `cua-driver call` starts no driver",
  async () => {
    answering({ ok: true, value: "wrapped" });
    fs.renameSync(
      path.join(dir, "cua-driver"),
      path.join(dir, "cua-driver-defaults"),
    );
    fs.writeFileSync(path.join(dir, "cua-driver"), "#!/bin/sh\nexit 1\n", {
      mode: 0o755,
    });
    expect(await run([])).toEqual({ code: 0, out: "wrapped\n", err: "" });
  },
);

test("asks the driver itself on Windows, which has no wrapper", () => {
  expect(cuaCommand("win32", (name) => name)).toBe("cua-driver");
  expect(cuaCommand("linux", (name) => name)).toBe("cua-driver-defaults");
  expect(cuaCommand("linux", () => null)).toBe("cua-driver");
});

testPosix("sends the file and every option", async () => {
  answering({ ok: true, value: "text" });
  fs.writeFileSync(path.join(dir, "flow.js"), "return 'text'");
  const args = ["--session", "a", "--timeout-ms", "90000", "--max-calls", "7"];
  expect(await run([...args, "flow.js"], "")).toEqual({
    code: 0,
    out: "text\n",
    err: "",
  });
  expect(request()).toEqual({
    session: "a",
    timeout_ms: 90000,
    max_calls: 7,
    script: "return 'text'",
  });
});

testPosix("--calls adds the log of driver calls", async () => {
  answering({
    ok: true,
    calls: [
      { call: 1, line: 2, op: "click", ms: 5, ok: true },
      { call: 2, line: 3, op: "query", ms: 6, ok: false, detail: "no row" },
    ],
  });
  expect(await run(["--calls"])).toEqual({
    code: 0,
    out: "call 1 line 2 click 5ms ok: \ncall 2 line 3 query 6ms failed: no row\n",
    err: "",
  });
});

testPosix("names where a script failed and exits 1", async () => {
  answering({
    ok: false,
    console: ["before"],
    error: { line: 4, op: "click", call: 3, message: "no button" },
  });
  expect(await run([])).toEqual({
    code: 1,
    out: "console: before\n",
    err: "error (line 4, click, call 3): no button\n",
  });
  answering({ ok: false, error: null, reason: "off" });
  expect(await run([])).toEqual({
    code: 1,
    out: "",
    err: 'error: {"ok":false,"error":null,"reason":"off"}\n',
  });
});

testPosix("passes on output that is no JSON with its status", async () => {
  answering("partial\n", 5, "session expired\n");
  expect(await run([])).toEqual({
    code: 5,
    out: "",
    err: "partial\nsession expired\n",
  });
});

const NO_ANSWER =
  "and no answer. The script may have acted already, so read the app's state before you run it again.\n";

testPosix("warns when cua-driver ends without a word", async () => {
  answering("");
  expect(await run([])).toEqual({
    code: 2,
    out: "",
    err: `cua-driver ended with status 0 ${NO_ANSWER}`,
  });
  fs.writeFileSync(path.join(dir, "cua-driver"), "#!/bin/sh\nkill -9 $$\n");
  expect(await run([])).toEqual({
    code: 137,
    out: "",
    err: `cua-driver ended with status 137 ${NO_ANSWER}`,
  });
});

testPosix("a reader that stops early changes no exit status", async () => {
  answering({ ok: true, value: "x".repeat(300_000) });
  const piped = Bun.spawnSync(
    [
      "sh",
      "-c",
      '{ "$@"; echo $? > status; } | head -c 10',
      "sh",
      process.execPath,
      CUA_JS,
    ],
    {
      cwd: dir,
      env: {
        ...process.env,
        PATH: searchPath(),
      },
      stdin: new TextEncoder().encode("return 1"),
      stderr: "pipe",
    },
  );
  expect(piped.stdout.toString()).toHaveLength(10);
  expect(piped.stderr.toString()).toBe("");
  expect(fs.readFileSync(path.join(dir, "status"), "utf8")).toBe("0\n");
});

test("exits 2 for a wrong option or a cua-driver that cannot start", async () => {
  const usage = `Usage: bun --no-env-file --config=${IS_WINDOWS ? "NUL" : "/dev/null"} cua-js.mjs [--session NAME] [--timeout-ms N] [--max-calls N] [--calls] [FILE]\n`;
  expect(await run(["--nope"])).toEqual({ code: 2, out: "", err: usage });
  expect(await run(["one.js", "two.js"])).toMatchObject({ code: 2 });
  const missing = await run([], "return 1", dir);
  expect(missing).toMatchObject({ code: 2, out: "" });
  expect(missing.err).toStartWith("cua-driver did not start: ");
});

test("exits 1 for a script file that cannot be read", async () => {
  const missing = await run(["missing.js"]);
  expect(missing).toMatchObject({ code: 1, out: "" });
  expect(missing.err).toContain("ENOENT");
});

testPosix("prints an answer of more than a megabyte", async () => {
  const value = "x".repeat(3_000_000);
  answering({ ok: true, value });
  const { code, out, err } = await run([]);
  expect({ code, err, length: out.length }).toEqual({
    code: 0,
    err: "",
    length: value.length + 1,
  });
});

test("waits a minute longer than the script may run, then warns that it may have acted", async () => {
  const cases = [
    [[], "3 minutes", "3m"],
    [["--timeout-ms", "1000"], "3 minutes", "3m"],
    [["--timeout-ms", "240000"], "5 minutes", "5m"],
  ] as const;
  for (const [args, limit, shown] of cases) {
    const stdio = recordingStdio();
    const silent = Layer.mock(Processes, {
      run: (_request, wait) =>
        Effect.timeoutOption(Effect.never, wait ?? "1 hour"),
    });
    await Effect.gen(function* () {
      const running = yield* Effect.forkChild(
        main(args, Effect.succeed("return 1")),
      );
      yield* TestClock.adjust(limit);
      expect(yield* Fiber.join(running)).toBe(1);
    }).pipe(
      Effect.provide(Layer.mergeAll(stdio.layer, silent, TestClock.layer())),
      Effect.runPromise,
    );
    expect(stdio.text()).toBe(
      `cua-driver gave no answer within ${shown}. The script may have acted already, so read the app's state before you run it again.\n`,
    );
  }
});
