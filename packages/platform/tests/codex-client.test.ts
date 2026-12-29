import { describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import * as BunChildProcessSpawner from "@effect/platform-bun/BunChildProcessSpawner";
import * as BunFileSystem from "@effect/platform-bun/BunFileSystem";
import * as BunPath from "@effect/platform-bun/BunPath";
import { Effect, Fiber, Layer, Schema } from "effect";
import { TestClock } from "effect/testing";
import {
  CodexGone,
  CodexRefused,
  codexSession,
  HIDDEN,
  hooksList,
  skillsList,
} from "../src/codex-client.ts";
import type { CodexSessionOptions } from "../src/codex-client.ts";
import { decodeJson } from "../src/index.ts";
import { isolatedGitEnv, withTempDirEffect } from "../testing/fixtures.ts";

const spawner = BunChildProcessSpawner.layer.pipe(
  Layer.provide(Layer.merge(BunFileSystem.layer, BunPath.layer)),
);

const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

/** Wait for a file that the stand-in writes. The test's own limit ends a wait for one that never comes. */
const fileText = (file: string) =>
  Effect.promise(async (signal) => {
    while (!signal.aborted) {
      const text = fs.existsSync(file) ? fs.readFileSync(file, "utf8") : "";
      if (text.endsWith("\n")) {
        return text.trim();
      }
      await Bun.sleep(5);
    }
    return "";
  });

/** A stand-in for `codex app-server`. It introduces itself, then `body` handles each further `msg`. */
const standIn = (
  dir: string,
  body: string,
): Pick<CodexSessionOptions, "command" | "env" | "clientName" | "limit"> => {
  const script = path.join(dir, "stand-in.ts");
  fs.writeFileSync(
    script,
    `import * as fs from "node:fs";
import * as readline from "node:readline";
const DIR = ${JSON.stringify(dir)};
const note = (name: string, text: unknown) => fs.writeFileSync(DIR + "/" + name, String(text) + "\\n");
const say = (value: unknown) => process.stdout.write((typeof value === "string" ? value : JSON.stringify(value)) + "\\n");
note("pid", process.pid);
for await (const line of readline.createInterface({ input: process.stdin })) {
  const msg = JSON.parse(line);
  fs.appendFileSync(DIR + "/seen", line + "\\n");
  if (msg.method === "initialize") { say({ id: msg.id, result: { userAgent: "stand-in" } }); continue; }
  if (msg.id === undefined) continue;
${body}
}
`,
  );
  return {
    command: [process.execPath, "--no-env-file", script],
    env: process.env,
    clientName: "test",
    limit: "1 minute",
  };
};

const run = <A, E>(
  body: string,
  use: (
    options: ReturnType<typeof standIn>,
    dir: string,
  ) => Effect.Effect<A, E, Layer.Success<typeof spawner>>,
) =>
  Effect.runPromise(
    withTempDirEffect("codex-client-", (dir) =>
      use(standIn(dir, body), dir),
    ).pipe(Effect.provide(spawner)),
  );

const echo = (name: string) => ({
  method: name,
  answer: Schema.Struct({ name: Schema.String }),
});

describe("codexSession", () => {
  test("introduces itself, sends the Codex home and reads an answer with fields it does not know", () =>
    run(
      `  note("home", process.env["CODEX_HOME"]);
  say({ id: msg.id, extra: 1, result: { more: true, data: [{ cwd: "/w", extra: {}, warnings: [], errors: [], hooks: [{ key: "k", source: "user", enabled: true, trustStatus: "trusted", added: [1] }] }] } });`,
      (options, dir) =>
        Effect.gen(function* () {
          const codex = yield* codexSession({
            ...options,
            home: path.join(dir, "home"),
            experimentalApi: true,
          });
          const list = yield* codex.ask(hooksList(["/w"]));
          expect(list.data[0]?.hooks[0]?.key).toBe("k");
          expect(fs.readFileSync(path.join(dir, "home"), "utf8").trim()).toBe(
            path.join(dir, "home"),
          );
          const seen = fs
            .readFileSync(path.join(dir, "seen"), "utf8")
            .trim()
            .split("\n")
            .map((line) => decodeJson(line));
          expect(seen).toEqual([
            {
              jsonrpc: "2.0",
              id: 1,
              method: "initialize",
              params: {
                clientInfo: { name: "test", version: "1.0.0" },
                capabilities: { experimentalApi: true },
              },
            },
            { jsonrpc: "2.0", method: "initialized" },
            {
              jsonrpc: "2.0",
              id: 2,
              method: "hooks/list",
              params: { cwds: ["/w"] },
            },
          ]);
        }).pipe(Effect.scoped),
    ));

  test("matches answers that come out of order, between notices, stray lines and questions of Codex's own", () =>
    run(
      `  globalThis.held ??= [];
  globalThis.held.push(msg);
  if (globalThis.held.length < 2) continue;
  say("starting a tool, please wait");
  say("");
  say({ method: "remoteControl/status/changed", params: { status: "disabled" } });
  for (const { id, method } of globalThis.held.reverse()) {
    say({ id, method: "item/tool/requestUserInput", params: {} });
    say([1, 2]);
    say({ id, result: { name: method } });
  }`,
      (options) =>
        Effect.gen(function* () {
          const codex = yield* codexSession(options);
          const answers = yield* Effect.all(
            [codex.ask(echo("first")), codex.ask(echo("second"))],
            { concurrency: "unbounded" },
          );
          expect(answers).toEqual([{ name: "first" }, { name: "second" }]);
        }).pipe(Effect.scoped),
    ));

  test("a refusal names the method and the code", () =>
    run(
      `  say({ id: msg.id, error: { code: -32600, message: "not signed in", data: null } });`,
      (options) =>
        Effect.gen(function* () {
          const codex = yield* codexSession(options);
          const error = yield* Effect.flip(codex.ask(skillsList(["/w"])));
          expect(error).toBeInstanceOf(CodexRefused);
          expect(error).toMatchObject({
            method: "skills/list",
            code: -32600,
            reason: "not signed in",
          });
          expect(error.message).toBe(
            "Codex refused skills/list (code -32600): not signed in",
          );
        }).pipe(Effect.scoped),
    ));

  test("an answer of the wrong shape names the place and not the value", () =>
    run(
      `  say(msg.method === "skills/list"
    ? { id: msg.id, result: { data: [{ cwd: "/w", errors: [], skills: [{ name: { mail: "private@example.com" }, path: "/p", enabled: true }] }] } }
    : { id: msg.id, error: msg.method === "bare" ? { code: 7 } : "private@example.com" });`,
      (options) =>
        Effect.gen(function* () {
          const codex = yield* codexSession(options);
          const answer = yield* Effect.flip(codex.ask(skillsList(["/w"])));
          expect(answer).toBeInstanceOf(CodexGone);
          expect(answer).toMatchObject({
            why: "unreadable",
          });
          expect(answer.message).toContain("skills/list");
          expect(answer.message).toContain("data.0.skills.0.name");
          expect(answer.message).not.toContain("private");
          const refusal = yield* Effect.flip(codex.ask(echo("other")));
          expect(refusal).toMatchObject({ why: "unreadable" });
          expect(refusal.message).not.toContain("private");
          expect(yield* Effect.flip(codex.ask(echo("bare")))).toMatchObject({
            method: "bare",
            code: 7,
          });
        }).pipe(Effect.scoped),
    ));

  test("a Codex that dies reports its exit code and last error line, also to later questions", () =>
    run(
      `  process.stderr.write("loading\\n\\u001b[31mError\\u001b[0m: config.toml is broken\\n");
  process.exit(3);`,
      (options) =>
        Effect.gen(function* () {
          const codex = yield* codexSession(options);
          const error = yield* Effect.flip(codex.ask(hooksList(["/w"])));
          expect(error).toBeInstanceOf(CodexGone);
          expect(error).toMatchObject({
            why: "ended",
            method: "hooks/list",
          });
          expect(error.message).toBe(
            "Codex ended before it answered hooks/list (exit code 3): Error: config.toml is broken",
          );
          const later = yield* Effect.flip(codex.ask(skillsList(["/w"])));
          expect(later).toMatchObject({ why: "ended", method: "skills/list" });
        }).pipe(Effect.scoped),
    ));

  test("a dying Codex's credential stays out of the error", () =>
    run(
      `  process.stderr.write("refresh_token=made-up\\n");
  process.exit(1);`,
      (options) =>
        Effect.gen(function* () {
          const codex = yield* codexSession(options);
          const error = yield* Effect.flip(codex.ask(hooksList(["/w"])));
          expect(error.message).toContain(`refresh_token=${HIDDEN}`);
          expect(JSON.stringify(error)).not.toContain("made-up");
        }).pipe(Effect.scoped),
    ));

  // Codex repeats a value that stands where a table belongs, in a refusal and beside a normal answer.
  test("a value from the configuration stays out of refusals and of the problems beside an answer", () =>
    run(
      `  const text = 'invalid type: string "made-up", expected a map';
  say(msg.method === "hooks/list"
    ? { id: msg.id, result: { data: [{ cwd: "/w", hooks: [], warnings: [text], errors: [{ path: "/made-up/config.toml", message: text }] }] } }
    : { id: msg.id, error: { code: -32603, message: "failed to reload config: " + text } });`,
      (options) =>
        Effect.gen(function* () {
          const codex = yield* codexSession(options);
          const { data } = yield* codex.ask(hooksList(["/w"]));
          expect(data[0]).toMatchObject({
            warnings: ['invalid type: string "***", expected a map'],
            errors: [
              {
                text: '/***/config.toml: invalid type: string "***", expected a map',
                workspacePolicy: false,
              },
            ],
          });
          const refusal = yield* Effect.flip(codex.ask(skillsList(["/w"])));
          expect(refusal.message).toBe(
            'Codex refused skills/list (code -32603): failed to reload config: invalid type: string "***", expected a map',
          );
        }).pipe(Effect.scoped),
    ));

  test("names the plugin and the server at fault, and shows no value of the settings", () =>
    run(
      `  const text = \`\${process.env["CODEX_HOME"]}/plugins/cache/acme/beta-tools/1.2.0/hooks/hooks.json: invalid type: string "open secret window", expected a map in \\\`mcp_servers.linear.http_headers\\\`\`;
  if (msg.method === "hooks/list") {
    say({ id: msg.id, result: { data: [{ cwd: "/w", hooks: [], warnings: [text], errors: [{ path: "/w", message: text }] }] } });
  } else if (msg.method === "skills/list") {
    say({ id: msg.id, error: { code: -32603, message: text } });
  } else {
    process.stderr.write("Error: " + text + "\\n");
    process.exit(1);
  }`,
      (options, dir) =>
        Effect.gen(function* () {
          fs.writeFileSync(
            path.join(dir, "config.toml"),
            `[plugins."beta-tools@acme"]
enabled = true
[mcp_servers.linear]
http_headers = "open secret window"
`,
          );
          const codex = yield* codexSession({ ...options, home: dir });
          const { data } = yield* codex.ask(hooksList(["/w"]));
          const refusal = yield* Effect.flip(codex.ask(skillsList(["/w"])));
          const end = yield* Effect.flip(codex.ask(echo("other")));
          const texts = [
            data[0]?.warnings[0],
            data[0]?.errors[0]?.text,
            refusal.message,
            end.message,
          ];
          for (const text of texts) {
            expect(text).toContain("/acme/beta-tools/***/hooks/hooks.json");
            expect(text).toContain('string "***", expected a map');
            expect(text).toContain("mcp_servers.linear.http_headers");
          }
          expect(JSON.stringify([data, refusal, end])).not.toMatch(
            /open|secret|window/u,
          );
        }).pipe(Effect.scoped),
    ));

  test.each([
    ["[mcp_servers.linear]\nurl = 1\n", "mcp_servers.linear.url"],
    ["[mcp_servers.linear\n", "mcp_servers.***.url"],
    ['mcp_servers = "linear"\n', "mcp_servers.***.url"],
    [null, "mcp_servers.***.url"],
  ])(
    "takes the names from the home in the environment, and none from a file that it can't read: %#",
    (config, reason) =>
      run(
        `  say({ id: msg.id, error: { code: 1, message: "mcp_servers.linear.url" } });`,
        (options, dir) =>
          Effect.gen(function* () {
            if (config !== null) {
              fs.writeFileSync(path.join(dir, "config.toml"), config);
            }
            const codex = yield* codexSession({
              ...options,
              env: { ...options.env, CODEX_HOME: dir },
            });
            const refusal = yield* Effect.flip(codex.ask(echo("config/read")));
            expect(refusal).toMatchObject({ reason });
          }).pipe(Effect.scoped),
      ),
  );

  test("a refusal keeps up to 4,000 characters, because callers look for phrases in it", () =>
    run(
      `  const message = "error ".repeat(660) + "plugin not found";
  say({ id: msg.id, error: { code: 1, message: msg.method === "short" ? message : message + " error".repeat(20) } });`,
      (options) =>
        Effect.gen(function* () {
          const codex = yield* codexSession(options);
          const short = yield* Effect.flip(codex.ask(echo("short")));
          expect(short).toMatchObject({
            reason: `${"error ".repeat(660)}plugin not found`,
          });
          const long = yield* Effect.flip(codex.ask(echo("long")));
          expect(long).toMatchObject({
            reason: `${"error ".repeat(660)}plugin not found error error error error...`,
          });
        }).pipe(Effect.scoped),
    ));

  // Codex 0.180.0-alpha.24 gives both kinds of refusal the code -32603 and no other data.
  test.each([
    [true, "Failed to load cloud config bundle (workspace-managed policies)."],
    [true, "timed out waiting for cloud config bundle after 20s"],
    [true, "timed out refreshing cloud config bundle"],
    [true, "invalid cloud config bundle: invalid TOML"],
    [true, "Managed configuration sign-in is required"],
    [
      true,
      "Your authentication session could not be refreshed automatically. Please log out and sign in again.",
    ],
    [
      true,
      "Your access token could not be refreshed because your refresh token was revoked. Please log out and sign in again.",
    ],
    [
      true,
      "Your access token could not be refreshed. Please log out and sign in again.",
    ],
    [false, "/h/.codex/config.toml:1:9: invalid type: integer `3`"],
    // A fault in config.toml that repeats the words of the policy.
    [
      false,
      "/h/.codex/config.toml:1:1: unknown key `Your access token could not be refreshed`",
    ],
    [false, "Failed to read config file /h/.codex/config.toml: denied"],
  ])(
    "whether the workspace's policy is what fails is %p for: %s",
    (workspacePolicy, message) =>
      run(
        `  const message = ${JSON.stringify(message)};
  say(msg.method === "hooks/list"
    ? { id: msg.id, result: { data: [{ cwd: "/w", hooks: [], warnings: [], errors: [{ path: "/w", message }] }] } }
    : { id: msg.id, error: { code: -32603, message: "failed to read configuration layers: " + message } });`,
        (options) =>
          Effect.gen(function* () {
            const codex = yield* codexSession(options);
            const refusal = yield* Effect.flip(codex.ask(echo("config/read")));
            expect(refusal).toMatchObject({ workspacePolicy });
            expect(refusal.message.includes("its workspace's policy")).toBe(
              workspacePolicy,
            );
            const { data } = yield* codex.ask(hooksList(["/w"]));
            expect(data[0]?.errors).toMatchObject([{ workspacePolicy }]);
          }).pipe(Effect.scoped),
      ),
  );

  test("a program that is not there is an error with a name", () =>
    run("", (options, dir) =>
      Effect.gen(function* () {
        const error = yield* Effect.flip(
          codexSession({
            ...options,
            command: [path.join(dir, "no-codex"), "--secret=made-up"],
          }),
        );
        expect(error).toMatchObject({ why: "not-started" });
        expect(error.message).toContain("no-codex");
        expect(error.message).not.toContain("made-up");
      }).pipe(Effect.scoped),
    ));

  // The stand-in and a child of its own both ignore SIGTERM, as a hung Codex with a tool server would.
  const HANG = `  process.on("SIGTERM", () => {});
  const child = Bun.spawn([process.execPath, "-e", "process.on('SIGTERM', () => {}); setInterval(() => {}, 1000); console.log('up')"], { stdout: "pipe", stdin: "ignore", stderr: "ignore" });
  await child.stdout.getReader().read();
  note("hung", process.pid + " " + child.pid);
  await new Promise(() => {});`;
  const hungPids = (dir: string) =>
    fileText(path.join(dir, "hung")).pipe(
      Effect.map((text) => text.split(" ").map(Number)),
    );

  test("a Codex that hangs meets the limit, and it and its children are gone", () =>
    run(HANG, (options, dir) =>
      Effect.gen(function* () {
        const asking = yield* codexSession({
          ...options,
          limit: "30 seconds",
        }).pipe(
          Effect.flatMap((codex) => codex.ask(hooksList(["/w"]))),
          Effect.scoped,
          Effect.flip,
          Effect.forkChild,
        );
        const pids = yield* hungPids(dir);
        expect(pids.map(alive)).toEqual([true, true]);
        yield* TestClock.adjust("30 seconds");
        const error = yield* Fiber.join(asking);
        expect(error).toBeInstanceOf(CodexGone);
        expect(error).toMatchObject({
          why: "timed-out",
          method: "hooks/list",
        });
        expect(error.message).toContain("within 30s");
        expect(pids.map(alive)).toEqual([false, false]);
      }).pipe(Effect.provide(TestClock.layer())),
    ));

  test("a Codex that never introduces itself meets the limit too", () =>
    run("", (options, dir) =>
      Effect.gen(function* () {
        const script = path.join(dir, "mute.ts");
        fs.writeFileSync(
          script,
          `require("node:fs").writeFileSync(${JSON.stringify(path.join(dir, "hung"))}, process.pid + "\\n"); setInterval(() => {}, 1000);`,
        );
        const opening = yield* codexSession({
          ...options,
          command: [process.execPath, "--no-env-file", script],
        }).pipe(Effect.scoped, Effect.flip, Effect.forkChild);
        const pids = yield* hungPids(dir);
        yield* TestClock.adjust("1 minute");
        expect(yield* Fiber.join(opening)).toMatchObject({
          why: "timed-out",
          method: "initialize",
        });
        expect(pids.map(alive)).toEqual([false]);
      }).pipe(Effect.provide(TestClock.layer())),
    ));

  test("an interrupted caller leaves no process behind", () =>
    run(HANG, (options, dir) =>
      Effect.gen(function* () {
        const asking = yield* codexSession(options).pipe(
          Effect.flatMap((codex) => codex.ask(hooksList(["/w"]))),
          Effect.scoped,
          Effect.forkChild,
        );
        const pids = yield* hungPids(dir);
        yield* Fiber.interrupt(asking);
        expect(pids.map(alive)).toEqual([false, false]);
      }),
    ));

  test("a caller that fails between questions leaves no process behind", () =>
    run(`  say({ id: msg.id, result: {} });`, (options, dir) =>
      Effect.gen(function* () {
        const failure = yield* codexSession(options).pipe(
          Effect.andThen(Effect.fail("the caller's own problem")),
          Effect.scoped,
          Effect.flip,
        );
        expect(failure).toBe("the caller's own problem");
        const pid = Number(yield* fileText(path.join(dir, "pid")));
        expect(alive(pid)).toBe(false);
      }),
    ));

  test("blocks Git transports in the child environment, even when the caller allows them", () =>
    run(
      `  const ls = Bun.spawnSync(["git", "ls-remote", msg.params.bare, "HEAD"], { stdout: "pipe", stderr: "pipe" });
  const rev = Bun.spawnSync(["git", "-C", msg.params.work, "rev-parse", "HEAD"], { stdout: "pipe", stderr: "pipe" });
  const keys = Object.keys(process.env).filter((key) => key.toUpperCase() === "GIT_ALLOW_PROTOCOL");
  say({
    id: msg.id,
    result: {
      lsCode: ls.exitCode,
      lsErr: ls.stderr.toString(),
      revCode: rev.exitCode,
      keys,
      allowProtocol: process.env["GIT_ALLOW_PROTOCOL"] ?? "",
      callerEnv: process.env["CALLER_ENV"] ?? "",
    },
  });`,
      (options, dir) =>
        Effect.gen(function* () {
          const work = path.join(dir, "work");
          const bare = path.join(dir, "bare.git");
          fs.mkdirSync(work, { recursive: true });
          fs.writeFileSync(path.join(work, "a.txt"), "hello\n");
          const gitEnv = isolatedGitEnv({
            GIT_AUTHOR_NAME: "Test",
            GIT_AUTHOR_EMAIL: "test@example.com",
            GIT_COMMITTER_NAME: "Test",
            GIT_COMMITTER_EMAIL: "test@example.com",
          });
          for (const args of [
            ["init", "-b", "main"],
            ["add", "."],
            ["commit", "-m", "init"],
          ]) {
            const res = Bun.spawnSync(["git", ...args], {
              cwd: work,
              env: gitEnv,
              stdout: "pipe",
              stderr: "pipe",
            });
            expect(res.exitCode).toBe(0);
          }
          expect(
            Bun.spawnSync(["git", "clone", "--bare", work, bare], {
              cwd: dir,
              env: gitEnv,
              stdout: "pipe",
              stderr: "pipe",
            }).exitCode,
          ).toBe(0);

          const codex = yield* codexSession({
            ...options,
            env: {
              ...options.env,
              CALLER_ENV: "kept",
              GIT_ALLOW_PROTOCOL: "file:http:https:ssh",
              git_allow_protocol: "file:http:https:ssh",
            },
          });
          const result = yield* codex.ask({
            method: "check-git",
            params: { bare, work },
            answer: Schema.Struct({
              lsCode: Schema.Finite,
              lsErr: Schema.String,
              revCode: Schema.Finite,
              keys: Schema.Array(Schema.String),
              allowProtocol: Schema.String,
              callerEnv: Schema.String,
            }),
          });
          expect(result.lsCode).not.toBe(0);
          expect(result.lsErr).toContain("not allowed");
          expect(result.revCode).toBe(0);
          expect(result.keys).toEqual(["GIT_ALLOW_PROTOCOL"]);
          expect(result.allowProtocol).not.toBe("");
          expect(result.callerEnv).toBe("kept");
        }).pipe(Effect.scoped),
    ));
});
