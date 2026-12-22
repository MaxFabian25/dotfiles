import { afterEach, beforeEach, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  IS_WINDOWS,
  makeTempDir,
  removeTempDir,
} from "@dotfiles/platform/testing";
import { CdpClient } from "@dotfiles/platform";
import { Effect, Fiber, Layer, Option, Predicate } from "effect";
import type { Duration } from "effect";
import { TestClock } from "effect/testing";
import { main } from "../src/browser-and-computer-use/scripts/cdp.ts";
import { recordingStdio } from "../src/lib/cli.ts";
import { Processes } from "../src/lib/processes.ts";

const CDP = path.resolve(
  import.meta.dir,
  "../../../skills/browser-and-computer-use/scripts/cdp.mjs",
);
const PAGE = "https://example.com/";
const TAB = { type: "page", url: PAGE, targetId: "T1", title: "A tab" };

interface Call {
  readonly method: unknown;
  readonly params: unknown;
  readonly sessionId: unknown;
}

// A stand-in for Chrome's browser socket. It answers {} to a method that `answers` leaves out, nothing to "silent",
// and closes the socket at "close".
const fakeChrome = (answers: Readonly<Record<string, unknown>> = {}) => {
  const calls: Array<Call> = [];
  const silent = Promise.withResolvers<void>();
  const given: Readonly<Record<string, unknown>> = {
    "Target.getTargets": { targetInfos: [TAB, { ...TAB, type: "iframe" }] },
    "Target.attachToTarget": { sessionId: "S1" },
    ...answers,
  };
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch: (request, self) =>
      self.upgrade(request)
        ? undefined
        : new Response("upgrade required", { status: 426 }),
    websocket: {
      message(socket, raw) {
        const message: unknown = JSON.parse(String(raw));
        if (!Predicate.isObject(message)) {
          return;
        }
        const { id, method, params, sessionId } = Object.fromEntries(
          Object.entries(message),
        );
        calls.push({ method, params, sessionId });
        const answer = given[String(method)] ?? {};
        if (answer === "close") {
          socket.close();
        } else if (answer === "unknown") {
          const error = { code: -32601, message: "wasn't found" };
          socket.send(JSON.stringify({ id, error, sessionId }));
        } else if (answer === "silent") {
          silent.resolve();
        } else {
          socket.send(JSON.stringify({ id, result: answer, sessionId }));
        }
      },
    },
  });
  const url = `ws://127.0.0.1:${String(server.port)}/x`;
  // Resolves once the browser holds back an answer.
  return { calls, server, url, silent: silent.promise };
};

let dir = "";
let chrome: ReturnType<typeof fakeChrome> | undefined;

beforeEach(() => {
  dir = makeTempDir("cdp-test-");
});

afterEach(async () => {
  await chrome?.server.stop(true);
  chrome = undefined;
  removeTempDir(dir);
});

// Runs a program that finds an agent-browser of its own on PATH, which knows the fake Chrome and its page.
const withAgentBrowser = async (
  cmd: ReadonlyArray<string>,
  stdin: string,
  agentBrowser = `case "$*" in
  "--session s get cdp-url") echo "${chrome?.url ?? ""}" ;;
  "--session s get url") echo "a warning" >&2; echo "${PAGE}" ;;
esac`,
  reader?: string,
) => {
  const bin = path.join(dir, "bin");
  fs.mkdirSync(bin, { recursive: true });
  fs.writeFileSync(
    path.join(bin, "agent-browser"),
    `#!/bin/sh\n${agentBrowser}\n`,
    { mode: 0o755 },
  );
  const argv = [
    process.execPath,
    "--no-env-file",
    `--config=${os.devNull}`,
    ...cmd,
  ];
  const child = Bun.spawn(
    reader === undefined
      ? argv
      : ["sh", "-c", `{ "$@"; echo $? > status; } ${reader}`, "sh", ...argv],
    {
      cwd: dir,
      env: {
        HOME: dir,
        PATH: `${bin}${path.delimiter}${process.env["PATH"] ?? ""}`,
      },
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

// The fake agent-browser is a shell script, which Windows cannot start from PATH.
const testPosix = test.skipIf(IS_WINDOWS);

testPosix(
  "runs each step on the session's page and prints its result",
  async () => {
    chrome = fakeChrome({ "Runtime.evaluate": { result: { value: 7 } } });
    const run = await withAgentBrowser(
      [CDP, "s"],
      JSON.stringify([
        ["Runtime.evaluate", { expression: "7" }],
        ["sleep", 1],
        ["Page.reload"],
      ]),
    );
    expect(run).toEqual({
      code: 0,
      out: '{"step":0,"method":"Runtime.evaluate","result":{"result":{"value":7}}}\n{"step":2,"method":"Page.reload","result":{}}\n',
      err: "a warning\n",
    });
    expect(chrome.calls).toEqual([
      { method: "Target.getTargets", params: {}, sessionId: undefined },
      {
        method: "Target.attachToTarget",
        params: { targetId: "T1", flatten: true },
        sessionId: undefined,
      },
      {
        method: "Emulation.setFocusEmulationEnabled",
        params: { enabled: true },
        sessionId: "S1",
      },
      {
        method: "Runtime.evaluate",
        params: { expression: "7" },
        sessionId: "S1",
      },
      { method: "Page.reload", params: {}, sessionId: "S1" },
      {
        method: "Target.detachFromTarget",
        params: { sessionId: "S1" },
        sessionId: undefined,
      },
    ]);
  },
);

testPosix("takes the socket from --url", async () => {
  chrome = fakeChrome();
  const run = await withAgentBrowser(
    [CDP, "--url", chrome.url, "s"],
    '[["Page.reload", {}]]',
    `[ "$4" = url ] && echo "${PAGE}"`,
  );
  expect(run).toMatchObject({ code: 0, err: "" });
});

testPosix("stops at the first DevTools error with exit 1", async () => {
  chrome = fakeChrome({ "Page.nope": "unknown" });
  const run = await withAgentBrowser(
    [CDP, "s"],
    '[["Page.nope", {}], ["Page.reload", {}]]',
  );
  expect(run).toEqual({
    code: 1,
    out: "",
    err: "a warning\nPage.nope: wasn't found\n",
  });
  expect(chrome.calls.map((call) => call.method)).not.toContain("Page.reload");
});

testPosix("refuses to guess between two tabs on the same address", async () => {
  chrome = fakeChrome({ "Target.getTargets": { targetInfos: [TAB, TAB] } });
  const run = await withAgentBrowser([CDP, "s"], '[["Page.reload", {}]]');
  expect(run.code).toBe(1);
  expect(run.err).toContain(
    `2 page targets show ${PAGE}, so the session's page is ambiguous`,
  );
});

testPosix("passes on why agent-browser failed", async () => {
  const run = await withAgentBrowser(
    [CDP, "s"],
    "[]",
    'echo "no session s" >&2; exit 3',
  );
  expect(run.code).toBe(1);
  expect(run.err).toContain(
    "Command failed: agent-browser --session s get cdp-url\nno session s",
  );
});

testPosix("works as a module from a plain import", async () => {
  chrome = fakeChrome({
    "Runtime.evaluate": { result: { value: 7 } },
    "Page.nope": "unknown",
  });
  const program = path.join(dir, "program.ts");
  fs.writeFileSync(
    program,
    `const { connect } = await import(${JSON.stringify(CDP)});
const page = await connect("s", { url: ${JSON.stringify(chrome.url)} });
console.log(JSON.stringify(await page.send("Runtime.evaluate", { expression: "7" })));
await page.send("Page.nope").catch((error) => console.log(error instanceof Error, error.message));
await page.close();
console.log("closed");
`,
  );
  const run = await withAgentBrowser([program], "");
  expect(run).toMatchObject({
    code: 0,
    out: '{"result":{"value":7}}\ntrue Page.nope: wasn\'t found\nclosed\n',
  });
  expect(chrome.calls.at(-1)?.method).toBe("Target.detachFromTarget");
});

testPosix("says so when the browser closes the socket in a call", async () => {
  chrome = fakeChrome({ "Runtime.evaluate": "close" });
  const run = await withAgentBrowser(
    [CDP, "s"],
    '[["Runtime.evaluate", { "expression": "7" }]]',
  );
  expect(run).toMatchObject({
    code: 1,
    out: "",
    err: "a warning\nRuntime.evaluate: CDP WebSocket closed. This step may have happened, so read the page's state before you run it again.\n",
  });
});

testPosix(
  "runs every step when the program that reads its output stops early",
  async () => {
    // Longer than a pipe holds, so the reader has gone before the first result is out.
    const value = "x".repeat(300_000);
    const method = "Runtime.evaluate";
    const steps = JSON.stringify(
      ["add", "send", "check"].map((expression) => [method, { expression }]),
    );
    for (const reader of ["| head -c 10", "2>&1 | head -c 10"]) {
      const page = fakeChrome({ [method]: { result: { value } } });
      chrome = page;
      const run = await withAgentBrowser([CDP, "s"], steps, undefined, reader);
      const received = page.calls.filter((call) => call.method === method);
      await page.server.stop(true);
      expect(received.map((call) => call.params)).toEqual([
        { expression: "add" },
        { expression: "send" },
        { expression: "check" },
      ]);
      expect(run.out).toHaveLength(10);
      expect(run.err).toBe(reader.startsWith("2>&1") ? "" : "a warning\n");
      expect(fs.readFileSync(path.join(dir, "status"), "utf8")).toBe("0\n");
    }
  },
);

test("stops waiting for an agent-browser that gives no answer", async () => {
  const stdio = recordingStdio();
  const silent = Layer.mock(Processes, {
    run: (_request, limit) =>
      Effect.timeoutOption(Effect.never, limit ?? "1 day"),
  });
  const code = await Effect.gen(function* () {
    const running = yield* Effect.forkChild(
      main(["no-saved-session"], Effect.succeed("[]")),
    );
    yield* TestClock.adjust("30 seconds");
    return yield* Fiber.join(running);
  }).pipe(
    Effect.provide(
      Layer.mergeAll(stdio.layer, silent, CdpClient.layer, TestClock.layer()),
    ),
    Effect.runPromise,
  );
  expect({ code, err: stdio.text("err") }).toEqual({
    code: 1,
    err: "agent-browser --session no-saved-session get cdp-url did not end within 30s\n",
  });
});

// Runs the program in this process on a test clock, with an agent-browser that knows the page at `url`. Once
// `silent` resolves, the clock moves by `wait`.
const runAt = (
  url: string,
  steps: string,
  silent?: { readonly until: Promise<void>; readonly wait: Duration.Input },
) => {
  const stdio = recordingStdio();
  const started: Array<ReadonlyArray<string>> = [];
  const processes = Layer.mock(Processes, {
    run: ({ cmd }) =>
      Effect.sync(() => {
        started.push(cmd);
        const answer = cmd.at(-1) === "cdp-url" ? url : PAGE;
        return Option.some({
          status: 0,
          stdout: new TextEncoder().encode(`${answer}\n`),
          stderr: new Uint8Array(),
        });
      }),
  });
  return Effect.gen(function* () {
    const running = yield* Effect.forkChild(
      main(["no-saved-session"], Effect.succeed(steps)),
    );
    if (silent !== undefined) {
      yield* Effect.promise(() => silent.until);
      yield* TestClock.adjust(silent.wait);
    }
    const code = yield* Fiber.join(running);
    return { code, out: stdio.text("out"), err: stdio.text("err"), started };
  }).pipe(
    Effect.provide(
      Layer.mergeAll(
        stdio.layer,
        processes,
        CdpClient.layer,
        TestClock.layer(),
      ),
    ),
    Effect.runPromise,
  );
};

test("stops waiting for a browser that has gone silent", async () => {
  const cases = [
    [
      "Runtime.evaluate",
      "5 minutes",
      "Runtime.evaluate: no answer within 5m. This step may have happened, so read the page's state before you run it again.",
    ],
    [
      "Target.getTargets",
      "30 seconds",
      "the browser did not attach to the page within 30s",
    ],
    [
      "Target.detachFromTarget",
      "30 seconds",
      "the browser did not detach from the page within 30s",
    ],
  ] as const;
  for (const [method, wait, message] of cases) {
    const silent = fakeChrome({ [method]: "silent" });
    try {
      const run = await runAt(silent.url, '[["Runtime.evaluate", {}]]', {
        until: silent.silent,
        wait,
      });
      expect(run).toMatchObject({ code: 1, err: `${message}\n` });
    } finally {
      await silent.server.stop(true);
    }
  }
});

test("stops waiting for a socket that never opens", async () => {
  // Chrome holds the upgrade like this while it asks "Allow remote debugging?".
  const asked = Promise.withResolvers<void>();
  const server = Bun.listen({
    hostname: "127.0.0.1",
    port: 0,
    socket: {
      data: () => {
        asked.resolve();
      },
    },
  });
  try {
    const run = await runAt(`ws://127.0.0.1:${String(server.port)}/x`, "[]", {
      until: asked.promise,
      wait: "3 minutes",
    });
    expect(run.code).toBe(1);
    expect(run.err).toContain("did not open within 3m");
  } finally {
    server.stop(true);
  }
});

test("refuses steps of another shape before it starts anything", async () => {
  for (const steps of [
    "nope",
    "{}",
    '[["Page.reload", "now"]]',
    "[[7]]",
    '[["Page.reload"], ["sleep", {"ms": 50}]]',
  ]) {
    const run = await runAt("ws://127.0.0.1:9/x", steps);
    expect(run).toMatchObject({ code: 1, out: "", started: [] });
    expect(run.err).toStartWith("standard input holds no JSON list of steps: ");
  }
});

test("stops when the browser names no session for the page", async () => {
  chrome = fakeChrome({ "Target.attachToTarget": { sessionId: 7 } });
  const run = await runAt(chrome.url, '[["Page.reload", {}]]');
  expect(run).toMatchObject({
    code: 1,
    err: "the browser sent an answer of another shape\n",
  });
  expect(chrome.calls.map((call) => call.method)).not.toContain("Page.reload");
});
