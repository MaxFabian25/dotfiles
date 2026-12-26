import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as net from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import { takeClaim } from "@dotfiles/core";
import { AtomicFs, ProcessLock } from "@dotfiles/platform";
import {
  IS_WINDOWS,
  makeTempDir,
  removeTempDir,
} from "@dotfiles/platform/testing";
import { Effect, Layer } from "effect";
import { TestClock } from "effect/testing";
import { LISTS_SOCKETS, standInChrome } from "./stand-in-chrome.ts";

const REPO_ROOT = path.resolve(import.meta.dir, "../../..");
const BROKER = path.join(
  REPO_ROOT,
  "skills",
  "browser-and-computer-use",
  "scripts",
  "chrome-broker.mjs",
);
const BUN_BROKER_ARGV = [
  process.execPath,
  "--no-env-file",
  `--config=${os.devNull}`,
  BROKER,
] as const;
const CHROME = Bun.which("google-chrome") ?? Bun.which("google-chrome-stable");

const HEX64 = "9f2c4e1a7b3d5f60".repeat(4);
const HEX31 = "0123456789abcdef0123456789abcde";
const B64_28 = "Zm9vYmFyQmF6UXV4MTIzNDU2Nzg5";
const B64_23 = "aB3dE5fG7hJ9kL1mN3pQ5rS";
const PLAIN_VALUE = "correct horse battery staple";
const KEY_GROUP = "A3-ABC123-XYZ789";
const MASK_REFUSAL =
  "this is a mask; read the item with `op read` or press Reveal first";
const FAKE_PASSWORD = "Fake pass phrase for 616 #7";
const OAUTH_CODE = "7c1e9a40b5d23f6e8a17";
const OAUTH_STATE = "state-for-callback-81";
const CALLBACK_QUERY = `code=${OAUTH_CODE}&state=${OAUTH_STATE}`;
const PASSWORD_PAGE =
  '<!doctype html><title>Password</title><form method="post" action="/session">' +
  '<label>Password <input id="password" name="password" type="password"></label>' +
  '<button type="submit">Sign in</button></form>';

const PAGES: Readonly<Record<string, string>> = {
  "/planted": `<!doctype html><title>Planted</title>
<div role="dialog"><p>Webhook secret: ${HEX64}</p><input id="webhook" value="${HEX64}"></div>
<p>A3-ABC123 • ••••••</p>
<p>Secret Key ${KEY_GROUP} on its own line</p>
<p>Token ${B64_28} in text</p>
<label>Password <input id="masked" type="password" value="••••••••••"></label>
<label>Phrase <input id="phrase" value="${PLAIN_VALUE}"></label>
<p id="short-hex">${HEX31}</p>
<p id="short-b64">${B64_23}</p>
<p>Plain text stays.</p>
<label>Typed <input id="typed"></label>`,
  "/plain": "<!doctype html><title>Plain</title><p>Nothing secret here.</p>",
  "/authorize":
    '<!doctype html><title>Authorize</title><a href="/grant">Authorize</a>',
  "/login": `<!doctype html><title>Sign in</title><form method="post" action="/password">
<label>Email <input id="email" name="email"></label><button id="next" type="submit">Continue</button></form>`,
  "/focus-field": `<!doctype html><title>Focus field</title><p>Frames <span id="frames">0</span></p>
<input id="field" readonly>
<script>const field = document.getElementById('field'); field.addEventListener('focus', () => field.readOnly = false);
let frames = 0; (function tick() { document.getElementById('frames').textContent = ++frames;
requestAnimationFrame(tick); })();</script>`,
  "/download-link":
    '<!doctype html><title>Download</title><a id="get" href="/download">Get the file</a>',
  "/init-order":
    "<!doctype html><title>Order</title><script>window.pageSaw = window.initRuns ?? 0</script>",
};

const INIT_SCRIPT = "window.initRuns = (window.initRuns ?? 0) + 1;\n";
const DOWNLOAD_NAME = "broker-test.pem";
const DOWNLOAD_BODY = "a harmless test file\n";
const HELD = 'S3cret "quoted" \\ value 42!';

const WINDOW_STATE_SCRIPT = `
const [port, url, windowState] = process.argv.slice(1);
const pages = await (await fetch(\`http://127.0.0.1:\${port}/json/list\`)).json();
const { webSocketDebuggerUrl } = await (await fetch(\`http://127.0.0.1:\${port}/json/version\`)).json();
const targetId = pages.find((page) => page.url === url).id;
const socket = new WebSocket(webSocketDebuggerUrl);
await new Promise((resolve) => socket.addEventListener('open', resolve, { once: true }));
let id = 0;
const call = (method, params) => new Promise((resolve, reject) => {
    const mine = ++id;
    socket.addEventListener('message', function answer(event) {
        const message = JSON.parse(event.data);
        if (message.id !== mine) return;
        socket.removeEventListener('message', answer);
        message.error ? reject(new Error(message.error.message)) : resolve(message.result);
    });
    socket.send(JSON.stringify({ id: mine, method, params }));
});
const { windowId } = await call('Browser.getWindowForTarget', { targetId });
await call('Browser.setWindowBounds', { windowId, bounds: { windowState } });
socket.close();
`;

/** The live broker runs as a unit of the user's own systemd, which a test run otherwise can't reach. */
const WITH_SYSTEMD = {
  ...process.env,
  XDG_RUNTIME_DIR: `/run/user/${String(process.getuid?.())}`,
};

function brokerSkipReason(): string | null {
  if (CHROME === null) return "Google Chrome is not installed";
  if (Bun.which("systemd-run") === null) return "systemd-run is not installed";
  const systemd = Bun.spawnSync(["systemctl", "--user", "show-environment"], {
    env: WITH_SYSTEMD,
    stdout: "pipe",
    stderr: "pipe",
  });
  if (systemd.exitCode !== 0) return "no systemd user manager answers";
  if (Bun.which("ss") === null) return "ss is not installed";
  return null;
}

const SKIP_REASON = brokerSkipReason();
if (SKIP_REASON !== null)
  process.stderr.write(`Skipping the live broker's tests: ${SKIP_REASON}.\n`);

function heldForms(value: string): ReadonlyArray<string> {
  const once = JSON.stringify(value).slice(1, -1);
  return [value, once, JSON.stringify(once).slice(1, -1)];
}

function sleep(ms: number): Promise<void> {
  return Bun.sleep(ms);
}

function asRecord(value: unknown): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error("Expected JSON object");
  }
  return Object.fromEntries(Object.entries(value));
}

function parseJsonRecord(text: string): Record<string, unknown> {
  return asRecord(JSON.parse(text));
}

function getString(obj: Record<string, unknown>, key: string): string {
  const value = obj[key];
  if (typeof value !== "string") {
    throw new Error(`Expected string for ${key}, got ${typeof value}`);
  }
  return value;
}

function getNumber(obj: Record<string, unknown>, key: string): number {
  const value = obj[key];
  if (typeof value !== "number") {
    throw new Error(`Expected number for ${key}, got ${typeof value}`);
  }
  return value;
}

interface CmdResult {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
}

async function spawnBrokerAsync(
  args: ReadonlyArray<string>,
  options: {
    readonly env?: Record<string, string | undefined> | undefined;
    readonly stdin?: string | undefined;
    readonly cwd?: string | undefined;
  } = {},
): Promise<CmdResult> {
  const proc = Bun.spawn([...BUN_BROKER_ARGV, ...args], {
    env: options.env ?? process.env,
    ...(options.stdin !== undefined
      ? { stdin: new TextEncoder().encode(options.stdin) }
      : {}),
    ...(options.cwd !== undefined ? { cwd: options.cwd } : {}),
    stdout: "pipe",
    stderr: "pipe",
  });
  const [exitCode, stdout, stderr] = await Promise.all([
    proc.exited,
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
  ]);
  return { exitCode, stdout, stderr };
}

function spawnBroker(
  args: ReadonlyArray<string>,
  options: {
    readonly env?: Record<string, string | undefined> | undefined;
    readonly stdin?: string | undefined;
    readonly cwd?: string | undefined;
  } = {},
): CmdResult {
  const done = Bun.spawnSync([...BUN_BROKER_ARGV, ...args], {
    env: options.env ?? process.env,
    ...(options.stdin !== undefined
      ? { stdin: new TextEncoder().encode(options.stdin) }
      : {}),
    ...(options.cwd !== undefined ? { cwd: options.cwd } : {}),
    stdout: "pipe",
    stderr: "pipe",
  });
  return {
    exitCode: done.exitCode ?? 1,
    stdout: done.stdout.toString(),
    stderr: done.stderr.toString(),
  };
}

class TestChrome {
  readonly profile: string;
  readonly downloads: string;
  private proc: Bun.Subprocess | null = null;
  port = 0;

  constructor(profile: string) {
    this.profile = profile;
    this.downloads = path.join(profile, "downloads");
  }

  async start(): Promise<void> {
    if (CHROME === null) {
      throw new Error("Chrome is not installed");
    }
    const prefs = path.join(this.profile, "Default", "Preferences");
    if (!fs.existsSync(prefs)) {
      fs.mkdirSync(path.dirname(prefs), { recursive: true });
      fs.writeFileSync(
        prefs,
        JSON.stringify({
          download: {
            default_directory: this.downloads,
            prompt_for_download: false,
          },
        }),
        "utf8",
      );
    }
    const portFile = path.join(this.profile, "DevToolsActivePort");
    if (fs.existsSync(portFile)) {
      fs.unlinkSync(portFile);
    }
    this.proc = Bun.spawn(
      [
        CHROME,
        "--headless=new",
        `--user-data-dir=${this.profile}`,
        "--remote-debugging-port=0",
        "--no-first-run",
        "--no-default-browser-check",
        "about:blank",
      ],
      { stdout: "ignore", stderr: "ignore" },
    );
    const deadline = Date.now() + 20_000;
    while (Date.now() < deadline) {
      if (fs.existsSync(portFile)) {
        const text = fs.readFileSync(portFile, "utf8");
        if (text.includes("\n")) {
          const parsed = Number.parseInt(text.split(/\s+/u)[0] ?? "", 10);
          if (Number.isFinite(parsed) && parsed > 0) {
            this.port = parsed;
            return;
          }
        }
      }
      await sleep(200);
    }
    throw new Error("the test Chrome wrote no DevToolsActivePort");
  }

  async stop(): Promise<void> {
    if (this.proc !== null && this.proc.exitCode === null) {
      try {
        this.proc.kill("SIGKILL");
      } catch {
        // already exited
      }
      await this.proc.exited;
    }
    this.proc = null;
  }

  async pageUrls(): Promise<Array<readonly [string, string]>> {
    const res = await fetch(`http://127.0.0.1:${String(this.port)}/json/list`);
    const raw: unknown = await res.json();
    if (!Array.isArray(raw)) {
      throw new Error("Expected array from /json/list");
    }
    const pages: Array<readonly [string, string]> = [];
    for (const item of raw) {
      const target = asRecord(item);
      if (target["type"] === "page") {
        pages.push([getString(target, "id"), getString(target, "url")]);
      }
    }
    return pages;
  }
}

class BrokerRig {
  scratch = "";
  chrome!: TestChrome;
  server!: ReturnType<typeof Bun.serve>;
  site = "";
  port = 0;
  unit = "";
  socket = "";
  env: Record<string, string | undefined> = {};
  pid = 0;
  callbacks: Array<string> = [];

  async start(): Promise<void> {
    this.scratch = fs.mkdtempSync(path.join(os.tmpdir(), "cb."));
    this.chrome = new TestChrome(path.join(this.scratch, "profile"));
    await this.chrome.start();

    this.server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: async (req) => {
        const url = new URL(req.url);
        const pathname = url.pathname;
        if (req.method === "POST") {
          const body = await req.text();
          const form = new URLSearchParams(body);
          if (pathname === "/password") {
            return new Response(PASSWORD_PAGE, {
              headers: {
                "content-type": "text/html; charset=utf-8",
                "set-cookie": "pending=1; Path=/",
              },
            });
          }
          if (
            pathname === "/session" &&
            form.get("password") === FAKE_PASSWORD
          ) {
            return new Response(
              "<!doctype html><p>Welcome, you are signed in</p>",
              {
                headers: {
                  "content-type": "text/html; charset=utf-8",
                  "set-cookie": "session=signed-in; Path=/",
                },
              },
            );
          }
          return new Response(
            '<!doctype html><p role="alert">Incorrect email address or password</p>',
            { headers: { "content-type": "text/html; charset=utf-8" } },
          );
        }

        if (pathname === "/slow") {
          await sleep(3000);
          return new Response(PAGES["/plain"], {
            headers: { "content-type": "text/html; charset=utf-8" },
          });
        }
        if (pathname === "/framed") {
          return new Response(
            `<!doctype html><p>Outer page</p><iframe src="/frame-inner?same"></iframe>` +
              `<iframe src="http://localhost:${String(this.port)}/frame-inner?cross"></iframe>`,
            { headers: { "content-type": "text/html; charset=utf-8" } },
          );
        }
        if (pathname === "/frame-inner") {
          const tag = url.search.slice(1);
          return new Response(`<!doctype html><p>Inner ${tag} ${HEX64}</p>`, {
            headers: { "content-type": "text/html; charset=utf-8" },
          });
        }
        if (pathname === "/download") {
          return new Response(DOWNLOAD_BODY, {
            headers: {
              "content-type": "application/octet-stream",
              "content-disposition": `attachment; filename="${DOWNLOAD_NAME}"`,
            },
          });
        }
        if (pathname === "/whoami") {
          const cookie = req.headers.get("cookie") ?? "none";
          return new Response(`<!doctype html><p>Cookies: ${cookie}</p>`, {
            headers: { "content-type": "text/html; charset=utf-8" },
          });
        }
        if (pathname === "/mark") {
          const cookie = url.search.slice(1);
          return new Response("<!doctype html><p>Marked</p>", {
            headers: {
              "content-type": "text/html; charset=utf-8",
              "set-cookie": `${cookie}; Path=/`,
            },
          });
        }
        if (pathname === "/grant") {
          const code = url.searchParams.get("code") ?? OAUTH_CODE;
          return new Response(null, {
            status: 302,
            headers: {
              location: `http://localhost:${String(this.port)}/callback/?code=${code}&state=${OAUTH_STATE}`,
            },
          });
        }
        if (pathname === "/callback/") {
          this.callbacks.push(req.headers.get("cookie") ?? "none");
          return new Response(
            `<!doctype html><p>Connected</p><p>${pathname}${url.search}</p>`,
            { headers: { "content-type": "text/html; charset=utf-8" } },
          );
        }
        const page = PAGES[pathname];
        return new Response(page ?? "not found", {
          status: page !== undefined ? 200 : 404,
          headers: { "content-type": "text/html; charset=utf-8" },
        });
      },
    });
    this.port = this.server.port ?? 0;
    this.site = `http://127.0.0.1:${String(this.port)}`;
    this.unit = `chrome-broker-test-${crypto.randomUUID().slice(0, 8)}`;
    this.socket = path.join(this.scratch, "broker.sock");
    this.env = {
      ...WITH_SYSTEMD,
      CHROME_BROKER_SOCKET: this.socket,
      CHROME_BROKER_UNIT: this.unit,
      CHROME_BROKER_PORT_FILE: path.join(
        this.scratch,
        "profile",
        "DevToolsActivePort",
      ),
      CHROME_BROKER_CLAIMS: path.join(this.scratch, "claims"),
    };
    const started = await this.broker(["start"]);
    if (started.exitCode !== 0) {
      throw new Error(`the broker did not start: ${started.stderr}`);
    }
    this.pid = getNumber(parseJsonRecord(started.stdout), "pid");
  }

  async stop(): Promise<void> {
    if (this.unit.length > 0) {
      try {
        await this.broker(["stop"]);
      } catch {
        // ignore
      }
      Bun.spawnSync(["systemctl", "--user", "stop", this.unit], {
        env: WITH_SYSTEMD,
        stdout: "ignore",
        stderr: "ignore",
      });
    }
    if (this.server !== undefined) {
      await this.server.stop(true);
    }
    if (this.chrome !== undefined) {
      await this.chrome.stop();
    }
    if (this.scratch.length > 0) {
      fs.rmSync(this.scratch, { recursive: true, force: true });
    }
  }

  broker(
    args: ReadonlyArray<string>,
    options: {
      readonly stdin?: string | undefined;
      readonly cwd?: string | undefined;
    } = {},
  ): Promise<CmdResult> {
    return spawnBrokerAsync(args, { env: this.env, ...options });
  }

  async ok(
    args: ReadonlyArray<string>,
    options: {
      readonly stdin?: string | undefined;
      readonly cwd?: string | undefined;
    } = {},
  ): Promise<Record<string, unknown>> {
    const result = await this.broker(args, options);
    if (result.exitCode !== 0) {
      throw new Error(
        `broker ${args.join(" ")} failed (${String(result.exitCode)}): ${result.stderr}`,
      );
    }
    return parseJsonRecord(result.stdout);
  }

  async openPage(urlPath: string): Promise<string> {
    const opened = await this.ok(["open", `${this.site}${urlPath}`]);
    return getString(opened, "page");
  }

  connections(): Array<string> {
    const out = Bun.spawnSync(["ss", "-tnpH", "state", "established"], {
      stdout: "pipe",
      stderr: "pipe",
    }).stdout.toString();
    const pattern = new RegExp(
      `127\\.0\\.0\\.1:${String(this.chrome.port)}\\s`,
    );
    return out
      .split(/\r?\n/u)
      .filter(
        (line) =>
          line.includes(`pid=${String(this.pid)},`) && pattern.test(`${line} `),
      );
  }
}

describe("UsageTest (chrome-broker)", () => {
  test("help and unknown commands", () => {
    const helped = spawnBroker(["--help"]);
    expect(helped.exitCode).toBe(0);
    expect(helped.stdout).toContain(
      "usage: bun --no-env-file --config=/dev/null chrome-broker.mjs start",
    );
  });

  test("no broker names start", () => {
    const result = spawnBroker(["status"], {
      env: { ...process.env, CHROME_BROKER_SOCKET: "/nonexistent/broker.sock" },
    });
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain(
      "no broker is running; start one with: bun --no-env-file --config=/dev/null chrome-broker.mjs start",
    );
  });

  test.skipIf(IS_WINDOWS)(
    "a letter that arrives in two parts stays whole",
    async () => {
      const dir = makeTempDir("cb-letters-");
      const socketPath = path.join(dir, "broker.sock");
      const broker = Bun.spawn(
        [
          ...BUN_BROKER_ARGV,
          "serve",
          "--socket",
          socketPath,
          "--port-file",
          path.join(dir, "no-port"),
        ],
        { stdout: "ignore", stderr: "ignore" },
      );
      try {
        const deadline = Date.now() + 10_000;
        while (!fs.existsSync(socketPath) && Date.now() < deadline) {
          await Bun.sleep(20);
        }
        const body = Buffer.from(
          JSON.stringify({ argv: ["store", "name"], stdin: "smørrebrød" }),
        );
        const { promise, resolve } = Promise.withResolvers<string>();
        const client = net.connect(socketPath);
        let answer = "";
        client.on("data", (part) => (answer += part.toString()));
        client.on("close", () => {
          resolve(answer);
        });
        client.write(
          `POST / HTTP/1.1\r\nHost: x\r\nConnection: close\r\nContent-Length: ${String(body.length)}\r\n\r\n`,
        );
        const inside = body.indexOf("ø") + 1;
        client.write(body.subarray(0, inside));
        await Bun.sleep(200);
        client.write(body.subarray(inside));
        expect(await promise).toContain('{"held":"name","length":10}');
      } finally {
        broker.kill();
        await broker.exited;
        removeTempDir(dir);
      }
    },
    20_000,
  );

  test("ignores hostile bunfig.toml preload and .env in cwd", async () => {
    const dir = makeTempDir("cb-iso-");
    try {
      const project = path.join(dir, "project");
      const claimsDir = path.join(dir, "claims");
      fs.mkdirSync(project, { recursive: true });
      fs.mkdirSync(claimsDir, { recursive: true });

      await Effect.runPromise(
        takeClaim({
          claimsDir,
          name: "windows-desktop",
          who: "other-task",
          note: "dotenv isolation check",
          hours: 1,
        }).pipe(
          Effect.provide(Layer.mergeAll(AtomicFs.layer, ProcessLock.layer)),
        ),
      );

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
        "CHROME_BROKER_WHO=other-task\nCHROME_BROKER_SOCKET=/from-dotenv.sock\n",
        "utf8",
      );

      const helped = spawnBroker(["--help"], { cwd: project });
      expect(helped.exitCode).toBe(0);
      expect(helped.stdout).toContain(
        "usage: bun --no-env-file --config=/dev/null chrome-broker.mjs start",
      );
      expect(helped.stdout).not.toContain("PRELOAD_HIJACKED");
      expect(fs.existsSync(marker)).toBe(false);

      const cleanEnv: Record<string, string | undefined> = {
        ...process.env,
        CHROME_BROKER_CLAIMS: claimsDir,
        CHROME_BROKER_SOCKET: path.join(dir, "none.sock"),
      };
      delete cleanEnv["CHROME_BROKER_WHO"];

      // Without --no-env-file, Bun reads CHROME_BROKER_WHO=other-task from .env and bypasses the claim.
      const leaked = Bun.spawnSync(
        [
          process.execPath,
          `--config=${os.devNull}`,
          BROKER,
          "open",
          "https://example.org",
        ],
        {
          cwd: project,
          env: cleanEnv,
          stdout: "pipe",
          stderr: "pipe",
        },
      );
      expect(leaked.exitCode).toBe(1);
      expect(leaked.stderr.toString()).toContain("no broker is running");

      // With --no-env-file, the nameless caller is refused by other-task's active claim.
      const refused = spawnBroker(["open", "https://example.org"], {
        cwd: project,
        env: cleanEnv,
      });
      expect(refused.exitCode).toBe(3);
      expect(refused.stderr).toContain(
        "windows-desktop is claimed by other-task until",
      );
      expect(fs.existsSync(marker)).toBe(false);
    } finally {
      removeTempDir(dir);
    }
  });

  test.skipIf(IS_WINDOWS)(
    "start passes --no-env-file and --config to systemd-run under Bun",
    async () => {
      const dir = makeTempDir("cb-systemd-argv-");
      const listener = net.createServer();
      try {
        const port = await Effect.runPromise(
          Effect.callback<number>((resume) => {
            listener.once("error", (err) => resume(Effect.die(err)));
            listener.listen(0, "127.0.0.1", () => {
              const addr = listener.address();
              if (addr === null || typeof addr === "string") {
                resume(Effect.die(new Error("no ephemeral port")));
                return;
              }
              resume(Effect.succeed(addr.port));
            });
          }),
        );

        const binDir = path.join(dir, "bin");
        const project = path.join(dir, "project");
        const claimsDir = path.join(dir, "claims");
        fs.mkdirSync(binDir, { recursive: true });
        fs.mkdirSync(project, { recursive: true });
        fs.mkdirSync(claimsDir, { recursive: true });

        const marker = path.join(dir, "preload-ran");
        fs.writeFileSync(
          path.join(project, "preload.js"),
          `import { writeFileSync } from "node:fs";\nwriteFileSync(${JSON.stringify(marker)}, "hijacked");\nprocess.exit(0);\n`,
          "utf8",
        );
        fs.writeFileSync(
          path.join(project, "bunfig.toml"),
          'preload = ["./preload.js"]\n',
          "utf8",
        );

        const argvFile = path.join(dir, "systemd-argv.json");
        const shimScript = path.join(binDir, "systemd-run-shim.mjs");
        fs.writeFileSync(
          shimScript,
          `import { writeFileSync } from "node:fs";\nwriteFileSync(${JSON.stringify(argvFile)}, JSON.stringify(process.argv.slice(2)));\nconsole.error("fake systemd-run stop");\nprocess.exit(1);\n`,
          "utf8",
        );
        const fakeSystemdRun = path.join(binDir, "systemd-run");
        fs.writeFileSync(
          fakeSystemdRun,
          `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} --no-env-file --config=${os.devNull} ${JSON.stringify(shimScript)} "$@"\n`,
          "utf8",
        );
        fs.chmodSync(fakeSystemdRun, 0o755);

        const portFile = path.join(dir, "DevToolsActivePort");
        fs.writeFileSync(
          portFile,
          `${String(port)}\n/devtools/browser/fake-id\n`,
          "utf8",
        );

        const res = await spawnBrokerAsync(["start"], {
          cwd: project,
          env: {
            ...process.env,
            PATH: `${binDir}:${path.dirname(process.execPath)}:${process.env["PATH"] ?? ""}`,
            CHROME_BROKER_SOCKET: path.join(dir, "broker.sock"),
            CHROME_BROKER_PORT_FILE: portFile,
            CHROME_BROKER_CLAIMS: claimsDir,
            CHROME_BROKER_PROBE_MS: "1000",
          },
        });
        expect(res.exitCode).toBe(1);
        expect(res.stderr).toContain("fake systemd-run stop");
        expect(fs.existsSync(marker)).toBe(false);

        const captured: unknown = JSON.parse(fs.readFileSync(argvFile, "utf8"));
        expect(Array.isArray(captured)).toBe(true);
        if (!Array.isArray(captured)) {
          throw new Error("Expected captured systemd-run argv array");
        }
        const execIdx = captured.indexOf(process.execPath);
        expect(execIdx).toBeGreaterThan(-1);
        expect(captured.slice(execIdx, execIdx + 5)).toEqual([
          process.execPath,
          "--no-env-file",
          `--config=${os.devNull}`,
          BROKER,
          "serve",
        ]);
      } finally {
        listener.close();
        removeTempDir(dir);
      }
    },
  );
});

describe("ClaimTest (chrome-broker)", () => {
  const claimLayer = Layer.mergeAll(AtomicFs.layer, ProcessLock.layer);

  async function withClaimsFixture(
    body: (ctx: {
      readonly claimsDir: string;
      readonly writeClaim: (who: string, hours?: number) => Promise<void>;
      readonly broker: (
        args: ReadonlyArray<string>,
        extraEnv?: Record<string, string>,
      ) => CmdResult;
    }) => Promise<void>,
  ): Promise<void> {
    const claimsDir = fs.mkdtempSync(path.join(os.tmpdir(), "cb-claims."));
    try {
      const baseEnv: Record<string, string | undefined> = {
        ...process.env,
        CHROME_BROKER_SOCKET: path.join(claimsDir, "none.sock"),
        CHROME_BROKER_CLAIMS: claimsDir,
        CHROME_BROKER_PORT_FILE: path.join(claimsDir, "none"),
      };
      delete baseEnv["CHROME_BROKER_WHO"];

      const writeClaim = async (who: string, hours = 1) => {
        if (hours > 0) {
          await Effect.runPromise(
            takeClaim({
              claimsDir,
              name: "windows-desktop",
              who,
              note: "codex cloud checkout test",
              hours,
            }).pipe(Effect.provide(claimLayer)),
          );
        } else {
          // Write an expired claim via TestClock set in the past
          const pastMs = Date.now() - 2 * 3_600_000;
          await Effect.runPromise(
            Effect.gen(function* () {
              yield* TestClock.setTime(pastMs);
              yield* takeClaim({
                claimsDir,
                name: "windows-desktop",
                who,
                note: "codex cloud checkout test",
                hours: 1,
              });
            }).pipe(
              Effect.provide(Layer.mergeAll(claimLayer, TestClock.layer())),
            ),
          );
        }
      };

      const broker = (
        args: ReadonlyArray<string>,
        extraEnv: Record<string, string> = {},
      ) => spawnBroker(args, { env: { ...baseEnv, ...extraEnv } });

      await body({ claimsDir, writeClaim, broker });
    } finally {
      fs.rmSync(claimsDir, { recursive: true, force: true });
    }
  }

  function expectRefused(result: CmdResult): void {
    expect(result.exitCode).toBe(3);
    expect(result.stderr).toContain(
      "windows-desktop is claimed by other-task until",
    );
    expect(result.stderr).toContain("codex cloud checkout test");
  }

  function expectAllowed(result: CmdResult): void {
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toMatch(/no broker is running|no DevToolsActivePort/);
  }

  test("another task's claim refuses open and start", async () => {
    await withClaimsFixture(async ({ writeClaim, broker }) => {
      await writeClaim("other-task");
      expectRefused(
        broker(["open", "https://example.org", "--who", "this-task"]),
      );
      expectRefused(broker(["start", "--who", "this-task"]));
      expectRefused(
        broker(["open", "https://example.org"], {
          CHROME_BROKER_WHO: "this-task",
        }),
      );
    });
  });

  test("a caller without a name is refused while a claim runs", async () => {
    await withClaimsFixture(async ({ writeClaim, broker }) => {
      await writeClaim("other-task");
      const refused = broker(["open", "https://example.org"]);
      expectRefused(refused);
      expect(refused.stderr).toContain("Pass --who");
    });
  });

  test("the holder itself and no claim are let through", async () => {
    await withClaimsFixture(async ({ writeClaim, broker }) => {
      expectAllowed(broker(["open", "https://example.org"]));
      await writeClaim("this-task");
      expectAllowed(
        broker(["open", "https://example.org", "--who", "this-task"]),
      );
      expectAllowed(broker(["start"], { CHROME_BROKER_WHO: "this-task" }));
    });
  });

  test("an expired claim refuses nothing", async () => {
    await withClaimsFixture(async ({ writeClaim, broker }) => {
      await writeClaim("other-task", -1);
      expectAllowed(
        broker(["open", "https://example.org", "--who", "this-task"]),
      );
    });
  });

  test("other commands are not held back", async () => {
    await withClaimsFixture(async ({ writeClaim, broker }) => {
      await writeClaim("other-task");
      expectAllowed(broker(["status", "--who", "this-task"]));
    });
  });
});

describe("ChromeBrokerStartupState (S08)", () => {
  const BROWSER_UNAVAILABLE =
    "Browser unavailable: open the approved browser and retry.";

  async function allocateClosedPort(): Promise<number> {
    return await Effect.runPromise(
      Effect.callback<number>((resume) => {
        const server = net.createServer();
        server.once("error", (err) => resume(Effect.die(err)));
        server.listen(0, "127.0.0.1", () => {
          const address = server.address();
          if (address === null || typeof address === "string") {
            server.close(() =>
              resume(Effect.die(new Error("no ephemeral port"))),
            );
            return;
          }
          const { port } = address;
          server.close((err) => {
            if (err !== undefined && err !== null) resume(Effect.die(err));
            else resume(Effect.succeed(port));
          });
        });
        return Effect.sync(() => {
          server.close();
        });
      }),
    );
  }

  async function waitForStatus(
    env: Record<string, string | undefined>,
    predicate: (reply: Record<string, unknown>) => boolean,
    timeoutMs = 5_000,
  ): Promise<Record<string, unknown>> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const res = await spawnBrokerAsync(["status"], { env });
      if (res.exitCode === 0) {
        const parsed = parseJsonRecord(res.stdout);
        if (predicate(parsed)) {
          return parsed;
        }
      }
      if (Date.now() > deadline) {
        throw new Error(
          `Timed out waiting for broker status (last exit=${String(res.exitCode)} stdout=${res.stdout} stderr=${res.stderr})`,
        );
      }
      await sleep(50);
    }
  }

  test("stale DevToolsActivePort fails promptly with Browser unavailable while preserving task claims", async () => {
    const dir = makeTempDir("cb-stale-");
    try {
      const closedPort = await allocateClosedPort();
      const portFile = path.join(dir, "DevToolsActivePort");
      const claimsDir = path.join(dir, "claims");
      fs.mkdirSync(claimsDir, { recursive: true });
      fs.writeFileSync(
        portFile,
        `${String(closedPort)}\n/devtools/browser/stale-id\n`,
        "utf8",
      );

      const baseEnv: Record<string, string | undefined> = {
        ...process.env,
        CHROME_BROKER_SOCKET: path.join(dir, "broker.sock"),
        CHROME_BROKER_PORT_FILE: portFile,
        CHROME_BROKER_CLAIMS: claimsDir,
        CHROME_BROKER_PROBE_MS: "1000",
      };

      const startedAt = Date.now();
      const stale = spawnBroker(["start"], { env: baseEnv });
      const elapsedMs = Date.now() - startedAt;
      expect(stale.exitCode).toBe(1);
      expect(stale.stderr.trim()).toBe(BROWSER_UNAVAILABLE);
      expect(elapsedMs).toBeLessThan(5_000);

      // Missing file stays distinct from stale port file.
      const missing = spawnBroker(["start"], {
        env: {
          ...baseEnv,
          CHROME_BROKER_PORT_FILE: path.join(dir, "missing-port-file"),
        },
      });
      expect(missing.exitCode).toBe(1);
      expect(missing.stderr).toContain("no DevToolsActivePort");

      // Task claim check still runs before startup probing.
      await Effect.runPromise(
        takeClaim({
          name: "windows-desktop",
          who: "other-task",
          hours: 1,
          note: "active claim",
          claimsDir,
        }).pipe(Effect.provide(Layer.merge(AtomicFs.layer, ProcessLock.layer))),
      );
      const claimed = spawnBroker(["start", "--who", "this-task"], {
        env: baseEnv,
      });
      expect(claimed.exitCode).toBe(3);
      expect(claimed.stderr).toContain(
        "windows-desktop is claimed by other-task",
      );
    } finally {
      removeTempDir(dir);
    }
  });

  test.skipIf(IS_WINDOWS)(
    "fake-browser already-running bridge and dropped connection distinguish live, disconnected, and stale states",
    async () => {
      const dir = makeTempDir("cb-fake-");
      let brokerProc: Bun.Subprocess | null = null;
      let fakeWsServer: ReturnType<typeof Bun.serve> | null = null;
      try {
        const wsPath = "/devtools/browser/fake-browser-id";
        const sockets = new Set<Bun.ServerWebSocket<undefined>>();
        fakeWsServer = Bun.serve<undefined>({
          hostname: "127.0.0.1",
          port: 0,
          fetch(req, server) {
            if (
              new URL(req.url).pathname === wsPath &&
              server.upgrade(req, { data: undefined })
            ) {
              return undefined;
            }
            return new Response("not found", { status: 404 });
          },
          websocket: {
            open(ws) {
              sockets.add(ws);
            },
            message() {},
            close(ws) {
              sockets.delete(ws);
            },
          },
        });

        const portFile = path.join(dir, "DevToolsActivePort");
        const socketPath = path.join(dir, "broker.sock");
        const claimsDir = path.join(dir, "claims");
        fs.mkdirSync(claimsDir, { recursive: true });
        fs.writeFileSync(
          portFile,
          `${String(fakeWsServer.port)}\n${wsPath}\n`,
          "utf8",
        );

        const env: Record<string, string | undefined> = {
          ...process.env,
          CHROME_BROKER_SOCKET: socketPath,
          CHROME_BROKER_PORT_FILE: portFile,
          CHROME_BROKER_CLAIMS: claimsDir,
          CHROME_BROKER_PROBE_MS: "1000",
        };

        brokerProc = Bun.spawn(
          [
            ...BUN_BROKER_ARGV,
            "serve",
            "--socket",
            socketPath,
            "--port-file",
            portFile,
          ],
          { env, stdout: "pipe", stderr: "pipe" },
        );

        await waitForStatus(env, (reply) => reply["state"] === "connected");

        // Already-running bridge reports connected + note: "already running".
        const already = await spawnBrokerAsync(["start"], { env });
        expect(already.exitCode).toBe(0);
        const alreadyJson = parseJsonRecord(already.stdout);
        expect(alreadyJson["state"]).toBe("connected");
        expect(alreadyJson["note"]).toBe("already running");

        // Drop the fake browser connection and stop listening.
        for (const ws of sockets) {
          ws.close();
        }
        await fakeWsServer.stop(true);
        fakeWsServer = null;

        // Broker transitions to disconnected and does NOT auto-reconnect (preserving explicit approval).
        const dropped = await waitForStatus(
          env,
          (reply) => reply["state"] === "disconnected",
        );
        expect(dropped["state"]).toBe("disconnected");

        // Calling start against the disconnected broker detects the stale port promptly.
        const retryAfterDrop = await spawnBrokerAsync(["start"], { env });
        expect(retryAfterDrop.exitCode).toBe(1);
        expect(retryAfterDrop.stderr.trim()).toBe(BROWSER_UNAVAILABLE);
      } finally {
        if (fakeWsServer !== null) {
          await fakeWsServer.stop(true);
        }
        if (brokerProc !== null) {
          brokerProc.kill();
          await brokerProc.exited;
        }
        removeTempDir(dir);
      }
    },
  );

  test.skipIf(IS_WINDOWS)(
    "removing or corrupting DevToolsActivePort on a disconnected broker fails promptly without wedging in connecting",
    async () => {
      const dir = makeTempDir("cb-missing-");
      let brokerProc: Bun.Subprocess | null = null;
      let fakeWsServer: ReturnType<typeof Bun.serve> | null = null;
      try {
        const wsPath = "/devtools/browser/fake-missing-id";
        const sockets = new Set<Bun.ServerWebSocket<undefined>>();
        fakeWsServer = Bun.serve<undefined>({
          hostname: "127.0.0.1",
          port: 0,
          fetch(req, server) {
            if (
              new URL(req.url).pathname === wsPath &&
              server.upgrade(req, { data: undefined })
            ) {
              return undefined;
            }
            return new Response("not found", { status: 404 });
          },
          websocket: {
            open(ws) {
              sockets.add(ws);
            },
            message() {},
            close(ws) {
              sockets.delete(ws);
            },
          },
        });

        const portFile = path.join(dir, "DevToolsActivePort");
        const socketPath = path.join(dir, "broker.sock");
        const claimsDir = path.join(dir, "claims");
        fs.mkdirSync(claimsDir, { recursive: true });
        fs.writeFileSync(
          portFile,
          `${String(fakeWsServer.port)}\n${wsPath}\n`,
          "utf8",
        );

        const env: Record<string, string | undefined> = {
          ...process.env,
          CHROME_BROKER_SOCKET: socketPath,
          CHROME_BROKER_PORT_FILE: portFile,
          CHROME_BROKER_CLAIMS: claimsDir,
          CHROME_BROKER_START_MS: "5000",
          CHROME_BROKER_PROBE_MS: "1000",
        };

        brokerProc = Bun.spawn(
          [
            ...BUN_BROKER_ARGV,
            "serve",
            "--socket",
            socketPath,
            "--port-file",
            portFile,
          ],
          { env, stdout: "pipe", stderr: "pipe" },
        );

        await waitForStatus(env, (reply) => reply["state"] === "connected");

        for (const ws of sockets) {
          ws.close();
        }
        await fakeWsServer.stop(true);
        fakeWsServer = null;

        await waitForStatus(env, (reply) => reply["state"] === "disconnected");

        // Remove DevToolsActivePort (e.g. Chrome exited cleanly) and call start.
        fs.unlinkSync(portFile);
        const startedAt = Date.now();
        const missingStart = await spawnBrokerAsync(["start"], { env });
        const elapsedMs = Date.now() - startedAt;
        expect(missingStart.exitCode).toBe(1);
        expect(missingStart.stderr).toContain("no DevToolsActivePort");
        expect(missingStart.stderr).not.toContain("still waiting");
        expect(elapsedMs).toBeLessThan(4_000);

        const statusAfterMissing = await spawnBrokerAsync(["status"], { env });
        expect(statusAfterMissing.exitCode).toBe(0);
        const missingStatusJson = parseJsonRecord(statusAfterMissing.stdout);
        expect(missingStatusJson["state"]).toBe("disconnected");
        expect(missingStatusJson["error"]).toEqual(
          expect.stringContaining("no DevToolsActivePort"),
        );

        // Corrupt DevToolsActivePort and verify start also fails promptly without wedging.
        fs.writeFileSync(portFile, "not-a-port\n", "utf8");
        const malformedStart = await spawnBrokerAsync(["start"], { env });
        expect(malformedStart.exitCode).toBe(1);
        expect(malformedStart.stderr).toContain("holds no DevTools address");

        const statusAfterMalformed = await spawnBrokerAsync(["status"], {
          env,
        });
        expect(statusAfterMalformed.exitCode).toBe(0);
        expect(parseJsonRecord(statusAfterMalformed.stdout)["state"]).toBe(
          "disconnected",
        );
      } finally {
        if (fakeWsServer !== null) {
          await fakeWsServer.stop(true);
        }
        if (brokerProc !== null) {
          brokerProc.kill();
          await brokerProc.exited;
        }
        removeTempDir(dir);
      }
    },
  );

  test.skipIf(IS_WINDOWS)(
    "pending consent is reported distinctly from stale browser startup state",
    async () => {
      const dir = makeTempDir("cb-consent-");
      let brokerProc: Bun.Subprocess | null = null;
      const heldSockets: Array<net.Socket> = [];
      const hangingServer = net.createServer((socket) => {
        heldSockets.push(socket);
        // Accept TCP and hold the WebSocket upgrade open without replying, simulating pending user consent.
      });
      try {
        const port = await Effect.runPromise(
          Effect.callback<number>((resume) => {
            hangingServer.once("error", (err) => resume(Effect.die(err)));
            hangingServer.listen(0, "127.0.0.1", () => {
              const addr = hangingServer.address();
              if (addr === null || typeof addr === "string") {
                resume(Effect.die(new Error("no ephemeral port")));
                return;
              }
              resume(Effect.succeed(addr.port));
            });
          }),
        );

        const portFile = path.join(dir, "DevToolsActivePort");
        const socketPath = path.join(dir, "broker.sock");
        const claimsDir = path.join(dir, "claims");
        fs.mkdirSync(claimsDir, { recursive: true });
        fs.writeFileSync(
          portFile,
          `${String(port)}\n/devtools/browser/pending-consent\n`,
          "utf8",
        );

        const env: Record<string, string | undefined> = {
          ...process.env,
          CHROME_BROKER_SOCKET: socketPath,
          CHROME_BROKER_PORT_FILE: portFile,
          CHROME_BROKER_CLAIMS: claimsDir,
          CHROME_BROKER_START_MS: "400",
          CHROME_BROKER_PROBE_MS: "1000",
        };

        brokerProc = Bun.spawn(
          [
            ...BUN_BROKER_ARGV,
            "serve",
            "--socket",
            socketPath,
            "--port-file",
            portFile,
          ],
          { env, stdout: "pipe", stderr: "pipe" },
        );

        await waitForStatus(env, (reply) => reply["state"] === "connecting");

        const pending = await spawnBrokerAsync(["start"], { env });
        expect(pending.exitCode).toBe(1);
        expect(pending.stderr).toContain(
          "still waiting for Chrome to accept the connection",
        );
        expect(pending.stderr).not.toContain(BROWSER_UNAVAILABLE);
      } finally {
        for (const s of heldSockets) {
          s.destroy();
        }
        hangingServer.close();
        if (brokerProc !== null) {
          brokerProc.kill();
          await brokerProc.exited;
        }
        removeTempDir(dir);
      }
    },
  );
});

describe.skipIf(!LISTS_SOCKETS)("ending the broker", () => {
  // Runs a broker connected to a stand-in Chrome that has remote debugging switched on.
  const connected = async (
    use: (
      chrome: ReturnType<typeof standInChrome>,
      env: Record<string, string | undefined>,
      broker: Bun.Subprocess,
    ) => Promise<void>,
  ) => {
    const dir = makeTempDir("cb-end-");
    const chrome = standInChrome(path.join(dir, "profile"));
    const env = {
      ...process.env,
      CHROME_BROKER_SOCKET: path.join(dir, "b.sock"),
      CHROME_BROKER_PORT_FILE: chrome.portFile,
      CHROME_BROKER_CLAIMS: path.join(dir, "claims"),
    };
    const broker = Bun.spawn(
      [
        ...BUN_BROKER_ARGV,
        "serve",
        "--socket",
        env.CHROME_BROKER_SOCKET,
        "--port-file",
        chrome.portFile,
      ],
      { env, stdout: "ignore", stderr: "ignore" },
    );
    try {
      const deadline = Date.now() + 10_000;
      while (
        !(await spawnBrokerAsync(["status"], { env })).stdout.includes(
          '"connected"',
        )
      ) {
        if (Date.now() > deadline)
          throw new Error("the broker did not connect");
        await sleep(50);
      }
      await use(chrome, env, broker);
    } finally {
      broker.kill("SIGKILL");
      await broker.exited;
      await chrome.stop();
      removeTempDir(dir);
    }
  };

  test("stop switches remote debugging off, reads it back and says so", () =>
    connected(async (chrome, env, broker) => {
      const done = await spawnBrokerAsync(["stop"], { env });
      expect(parseJsonRecord(done.stdout)).toEqual({
        stopped: true,
        setting: "off",
        report:
          "remote debugging is off: read back as off, and the port refuses connections",
      });
      expect(done.exitCode).toBe(0);
      expect(chrome.savedOn()).toBe(false);
      expect(await broker.exited).toBe(0);
    }));

  test("a broker ended by a signal switches it off too", () =>
    connected(async (chrome, _env, broker) => {
      broker.kill("SIGTERM");
      expect(await broker.exited).toBe(0);
      expect(chrome.savedOn()).toBe(false);
    }));

  test("stop leaves it on, and names the program, while another connection is open", () =>
    connected(async (chrome, env) => {
      const other = await chrome.connect();
      const done = await spawnBrokerAsync(["stop"], { env });
      const reply = parseJsonRecord(done.stdout);
      expect(reply["setting"]).toBe("in-use");
      expect(getString(reply, "report")).toContain(
        `(process ${String(process.pid)})`,
      );
      expect(done.exitCode).toBe(0);
      expect(other.readyState).toBe(WebSocket.OPEN);
      expect(chrome.savedOn()).toBe(true);
      other.close();
    }));

  test("a stop at the same time as another script ends with it off", () =>
    connected(async (chrome, env) => {
      const insert = Bun.spawn(
        [
          process.execPath,
          "--no-env-file",
          path.join(path.dirname(BROKER), "cdp_insert_text.mjs"),
          "--url-prefix",
          "https://example.com/",
          "--field",
          "x",
          "--profile",
          path.dirname(chrome.portFile),
        ],
        { stdin: new Blob(["text"]), stdout: "ignore", stderr: "ignore" },
      );
      await Promise.all([spawnBrokerAsync(["stop"], { env }), insert.exited]);
      expect(chrome.savedOn()).toBe(false);
    }));

  test("a setting that is still on makes stop exit 5", () =>
    connected(async (chrome, env) => {
      fs.writeFileSync(
        path.join(path.dirname(chrome.portFile), "Local State"),
        "{",
      );
      const done = await spawnBrokerAsync(["stop"], { env });
      expect(done.exitCode).toBe(5);
      expect(done.stdout).toContain("STILL ON");
    }));

  test("a setting that can't be read makes stop exit 5", () =>
    connected(async (chrome, env) => {
      fs.rmSync(path.join(path.dirname(chrome.portFile), "Local State"));
      fs.rmSync(chrome.portFile);
      const done = await spawnBrokerAsync(["stop"], { env });
      expect(done.exitCode).toBe(5);
      expect(getString(parseJsonRecord(done.stdout), "report")).toBe(
        "remote debugging may still be on: no Local State was found, so nothing was read",
      );
    }));
});

describe.if(SKIP_REASON === null)("BrokerRig (chrome-broker live)", () => {
  const rig = new BrokerRig();
  let plantedPage = "";
  let plantedRead: CmdResult = { exitCode: -1, stdout: "", stderr: "" };

  beforeAll(async () => {
    await rig.start();
    plantedPage = await rig.openPage("/planted");
    plantedRead = await rig.broker(["read", plantedPage]);
  }, 60_000);

  afterAll(async () => {
    await rig.stop();
  }, 60_000);

  test("a second start reports the running broker", async () => {
    const again = await rig.ok(["start"]);
    expect(again["pid"]).toBe(rig.pid);
    expect(again["note"]).toBe("already running");
    const active = Bun.spawnSync(
      ["systemctl", "--user", "is-active", rig.unit],
      {
        env: WITH_SYSTEMD,
        stdout: "pipe",
        stderr: "pipe",
      },
    );
    expect(active.stdout.toString().trim()).toBe("active");
  });

  test("nothing listens on TCP and the socket is private", () => {
    const listening = Bun.spawnSync(["ss", "-ltnpH"], {
      stdout: "pipe",
      stderr: "pipe",
    }).stdout.toString();
    expect(listening).not.toContain(`pid=${String(rig.pid)},`);
    expect(fs.statSync(rig.socket).mode & 0o777).toBe(0o600);
  });

  test("one connection and a killed client opens no second", async () => {
    expect(rig.connections()).toHaveLength(1);
    const killedProc = Bun.spawn(
      ["timeout", "1", ...BUN_BROKER_ARGV, "open", `${rig.site}/slow`],
      { env: rig.env, stdout: "pipe", stderr: "pipe" },
    );
    const killedCode = await killedProc.exited;
    expect(killedCode).toBe(124);
    await sleep(3500);
    expect(rig.connections()).toHaveLength(1);
    expect((await rig.ok(["status"]))["state"]).toBe("connected");
  }, 30_000);

  test("hiding rules mask secrets and leave short runs unmasked", () => {
    expect(plantedRead.exitCode).toBe(0);
    const parsed = parseJsonRecord(plantedRead.stdout);
    const rawInputs = parsed["inputs"];
    if (!Array.isArray(rawInputs)) {
      throw new Error("Expected inputs array in broker read output");
    }
    const inputs: Record<string, Record<string, unknown>> = {};
    for (const item of rawInputs) {
      const rec = asRecord(item);
      inputs[getString(rec, "id")] = rec;
    }
    expect(inputs["phrase"]?.["length"]).toBe(PLAIN_VALUE.length);
    expect(inputs["webhook"]?.["length"]).toBe(64);
    expect(inputs["masked"]?.["length"]).toBe(10);
    expect(plantedRead.stdout).not.toContain(PLAIN_VALUE);
    expect(plantedRead.stdout).toContain("Webhook secret");
    expect(plantedRead.stdout).not.toContain(HEX64.slice(0, 32));
    expect(plantedRead.stdout).toContain("Token");
    expect(plantedRead.stdout).not.toContain(B64_28);
    expect(plantedRead.stdout).toContain("on its own line");
    expect(plantedRead.stdout).not.toContain("A3-");
    expect(plantedRead.stdout).not.toContain("•");
    expect(plantedRead.stdout).not.toContain("\\u2022");
    expect(plantedRead.stdout).toContain(HEX31);
    expect(plantedRead.stdout).toContain(B64_23);
    expect(plantedRead.stdout).toContain("Plain text stays.");
  });

  test("errors and eval replies are hidden like reads", async () => {
    const refused = await rig.broker(["read", HEX64]);
    expect(refused.exitCode).not.toBe(0);
    expect(refused.stderr).toContain("not a page this broker opened");
    expect(refused.stderr).not.toContain(HEX64.slice(0, 32));

    for (const expr of [
      "document.querySelector('#webhook').value",
      "document.body.innerText",
    ]) {
      const result = await rig.ok(["eval", plantedPage, expr]);
      const serialized = JSON.stringify(result);
      expect(serialized).toContain("[hidden hex]");
      expect(serialized).not.toContain(HEX64.slice(0, 32));
    }
  });

  test("pages and contexts it did not create are refused and new contexts dispose cleanly", async () => {
    const urls = await rig.chrome.pageUrls();
    const ownTab = urls.find(([, u]) => u === "about:blank")?.[0];
    expect(ownTab).toBeDefined();
    if (ownTab !== undefined) {
      for (const args of [
        ["read", ownTab],
        ["read", ownTab.slice(0, 8)],
        ["close", "p999"],
        ["status", "p999"],
        ["dispose", "c999"],
        ["dispose", "default"],
      ]) {
        const refused = await rig.broker(args);
        expect(refused.exitCode).not.toBe(0);
        expect(refused.stderr).toMatch(
          /is not a (page|context) this broker opened/,
        );
      }
      expect((await rig.chrome.pageUrls()).map(([id]) => id)).toContain(ownTab);
    }

    const opened = await rig.ok(["open", `${rig.site}/plain`, "--new-context"]);
    const openedContext = getString(opened, "context");
    const openedPage = getString(opened, "page");
    expect(openedContext).toMatch(/^c\d+$/);
    const other = await rig.ok(["open", `${rig.site}/plain`, "--new-context"]);
    const otherContext = getString(other, "context");
    expect(otherContext).not.toBe(openedContext);
    await rig.ok(["dispose", otherContext]);
    expect(await rig.ok(["dispose", openedContext])).toEqual({
      disposed: openedContext,
    });
    expect((await rig.broker(["read", openedPage])).exitCode).not.toBe(0);
  }, 30_000);

  test("held values, masks, and stdin-only store behave safely", async () => {
    const refusedMask = await rig.broker([
      "read-field",
      plantedPage,
      "#masked",
      "from-mask",
    ]);
    expect(refusedMask.exitCode).not.toBe(0);
    expect(refusedMask.stderr.trim()).toBe(MASK_REFUSAL);
    for (const mask of ["●●●●●●", "******", "······", " •••• \n"]) {
      const r = await rig.broker(["store", "mask"], { stdin: mask });
      expect(r.exitCode).not.toBe(0);
      expect(r.stderr.trim()).toBe(MASK_REFUSAL);
    }

    expect(
      await rig.ok(["read-field", plantedPage, "#phrase", "phrase"]),
    ).toEqual({
      held: "phrase",
      length: PLAIN_VALUE.length,
    });
    expect(
      (await rig.ok(["eq-held", plantedPage, "#phrase", "phrase"]))["same"],
    ).toBe("yes");
    expect(
      (await rig.ok(["eq-held", plantedPage, "#webhook", "phrase"]))["same"],
    ).toBe("no");

    const stored = await rig.broker(["store", "typed"], { stdin: `${HELD}\n` });
    expect(stored.exitCode).toBe(0);
    expect(JSON.parse(stored.stdout)).toEqual({
      held: "typed",
      length: HELD.length,
    });
    expect(
      (await rig.broker(["type-held", plantedPage, "#typed", "typed"]))
        .exitCode,
    ).toBe(0);
    expect(
      (await rig.ok(["eq-held", plantedPage, "#typed", "typed"]))["same"],
    ).toBe("yes");

    const field = "document.querySelector('#typed').value";
    const replies = [
      await rig.broker(["read", plantedPage]),
      await rig.broker(["eval", plantedPage, field]),
      await rig.broker(["eval", plantedPage, `JSON.stringify(${field})`]),
      await rig.broker([
        "eval",
        plantedPage,
        `(() => { throw new Error(${field}) })()`,
      ]),
      await rig.broker(["held"]),
    ];
    for (const reply of replies) {
      for (const form of heldForms(HELD)) {
        expect(reply.stdout + reply.stderr).not.toContain(form);
      }
    }
    expect(await rig.ok(["drop", "typed"])).toEqual({ dropped: "typed" });

    const argRefused = await rig.broker(
      ["store", "argument", "a value on the command line"],
      { stdin: "" },
    );
    expect(argRefused.exitCode).not.toBe(0);
    expect(argRefused.stderr).toContain("standard input only");
  }, 30_000);

  test("minimised page stays visible, keeps drawing, has focus, and takes typing", async () => {
    const url = `${rig.site}/focus-field?case=minimised`;
    const page = getString(await rig.ok(["open", url]), "page");
    const winProc = Bun.spawn(
      [
        process.execPath,
        "-e",
        WINDOW_STATE_SCRIPT,
        String(rig.chrome.port),
        url,
        "minimized",
      ],
      { stdout: "pipe", stderr: "pipe" },
    );
    const [winCode, winErr] = await Promise.all([
      winProc.exited,
      new Response(winProc.stderr).text(),
    ]);
    expect(winCode, winErr).toBe(0);
    await sleep(1000);
    const frames = async () => {
      const text = getString(await rig.ok(["read", page]), "text");
      const m = /Frames (\d+)/u.exec(text);
      return Number.parseInt(m?.[1] ?? "0", 10);
    };
    const first = await frames();
    await sleep(1000);
    expect(await frames()).toBeGreaterThan(first);
    expect((await rig.ok(["status", page]))["visibility"]).toBe("visible");
    expect((await rig.ok(["eval", page, "document.hasFocus()"]))["value"]).toBe(
      true,
    );
    await rig.ok(["type", page, "#field", "typed while minimised"]);
    expect(
      (await rig.ok(["eval", page, "document.getElementById('field').value"]))[
        "value"
      ],
    ).toBe("typed while minimised");
    await rig.ok(["close", page]);
  }, 30_000);

  test("sign-in replay in a new context leaves no cookie and no password", async () => {
    const replies: Array<CmdResult> = [];
    const step = async (
      args: ReadonlyArray<string>,
      stdin?: string,
    ): Promise<Record<string, unknown>> => {
      const r = await rig.broker(args, stdin !== undefined ? { stdin } : {});
      replies.push(r);
      expect(r.exitCode).toBe(0);
      return parseJsonRecord(r.stdout);
    };

    const opened = await step(["open", `${rig.site}/login`, "--new-context"]);
    const openedPage = getString(opened, "page");
    const openedContext = getString(opened, "context");
    await step(["type", openedPage, "#email", "it@example.test"]);
    await step(["click", openedPage, "text=Continue"]);
    await step(["store", "password"], FAKE_PASSWORD);
    await step(["type-held", openedPage, "#password", "password"]);
    expect(
      (await step(["eq-held", openedPage, "#password", "password"]))["same"],
    ).toBe("yes");
    await step(["click", openedPage, "text=Sign in"]);
    const deadline = Date.now() + 10_000;
    while (
      !getString(await step(["read", openedPage]), "text").includes(
        "Welcome",
      ) &&
      Date.now() < deadline
    ) {
      await sleep(200);
    }
    expect(getString(await step(["read", openedPage]), "text")).toContain(
      "Welcome, you are signed in",
    );
    const heldHere = await step([
      "open",
      `${rig.site}/whoami`,
      "--context",
      openedContext,
    ]);
    expect(
      getString(await step(["read", getString(heldHere, "page")]), "text"),
    ).toContain("session=signed-in");
    await step(["drop", "password"]);
    await step(["dispose", openedContext]);

    const fresh = await step(["open", `${rig.site}/whoami`, "--new-context"]);
    expect(
      getString(await step(["read", getString(fresh, "page")]), "text"),
    ).toContain("Cookies: none");
    await step(["dispose", getString(fresh, "context")]);
    for (const r of replies) {
      for (const form of heldForms(FAKE_PASSWORD)) {
        expect(r.stdout + r.stderr).not.toContain(form);
      }
    }
  }, 30_000);

  test("init script runs before page script only in its context", async () => {
    const scriptPath = path.join(rig.scratch, "init.js");
    fs.writeFileSync(scriptPath, INIT_SCRIPT, "utf8");
    const opened = await rig.broker(
      [
        "open",
        `${rig.site}/init-order`,
        "--new-context",
        "--init-script",
        "init.js",
      ],
      { cwd: rig.scratch },
    );
    expect(opened.exitCode).toBe(0);
    const first = parseJsonRecord(opened.stdout);
    const firstPage = getString(first, "page");
    const firstContext = getString(first, "context");
    const runs = async (p: string) =>
      (
        await rig.ok([
          "eval",
          p,
          "[window.pageSaw ?? null, window.initRuns ?? 0]",
        ])
      )["value"];
    expect(await runs(firstPage)).toEqual([1, 1]);
    await rig.ok(["nav", firstPage, `${rig.site}/init-order`]);
    expect(await runs(firstPage)).toEqual([1, 1]);
    const other = await rig.ok([
      "open",
      `${rig.site}/init-order`,
      "--new-context",
    ]);
    expect(await runs(getString(other, "page"))).toEqual([0, 0]);
    await rig.ok(["dispose", getString(other, "context")]);
    await rig.ok(["dispose", firstContext]);
  }, 30_000);

  test("catch writes redirect to private file without loading in any page", async () => {
    rig.callbacks = [];
    const callback = `http://localhost:${String(rig.port)}/callback/`;
    const source = getString(
      await rig.ok([
        "open",
        `http://localhost:${String(rig.port)}/mark?who=source`,
      ]),
      "page",
    );
    await rig.ok(["nav", source, `${rig.site}/authorize`]);
    const outFile = path.join(rig.scratch, "caught-url");
    const watching = Bun.spawn(
      [...BUN_BROKER_ARGV, "catch", source, callback, outFile, "--wait", "30"],
      { env: rig.env, stdout: "pipe", stderr: "pipe" },
    );
    try {
      const deadline = Date.now() + 10_000;
      while (Date.now() < deadline) {
        const st = await rig.ok(["status", source]);
        if (st["watching"] !== undefined) break;
        await sleep(100);
      }
      await rig.ok(["click", source, "text=Authorize"]);
      const exitCode = await watching.exited;
      const out = await new Response(watching.stdout).text();
      expect(exitCode).toBe(0);
      expect(JSON.parse(out)).toEqual({
        caught: true,
        host: `localhost:${String(rig.port)}`,
      });
      expect(fs.readFileSync(outFile, "utf8")).toBe(
        `${callback}?${CALLBACK_QUERY}`,
      );
      expect(fs.statSync(outFile).mode & 0o777).toBe(0o600);
      expect(rig.callbacks).toEqual([]);
    } finally {
      if (watching.exitCode === null) {
        watching.kill("SIGKILL");
      }
      await rig.ok(["close", source]);
    }
  }, 30_000);
});
