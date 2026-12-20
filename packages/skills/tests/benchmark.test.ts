import { afterEach, beforeEach, expect, test } from "vite-plus/test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { Effect, Predicate } from "effect";
import { recordingStdio } from "../src/lib/cli.ts";
import { main } from "../src/browser-and-computer-use/benchmarks/benchmark.ts";

const REPO = path.resolve(import.meta.dirname, "../../..");
const FIXTURES = path.join(REPO, "skills/browser-and-computer-use/benchmarks");
// The fake CLI is a shell script, which Windows cannot run by its path.
const unix = process.platform === "win32" ? test.skip : test;

// A stand-in agent-browser that keeps the fixture form's state in a file, fetches each page it opens from the
// benchmark's server, and prints what agent-browser prints with and without --json.
const FAKE = String.raw`
import * as fs from "node:fs";
const state = process.env.FAKE_STATE;
const load = () => fs.existsSync(state) ? JSON.parse(fs.readFileSync(state, "utf8")) : { page: "", form: null, sessions: [] };
const save = (s) => fs.writeFileSync(state, JSON.stringify(s));
const argv = process.argv.slice(2);
const session = argv[1];
const json = argv[2] === "--json";
const rest = argv.slice(json ? 3 : 2);
if (rest[0] === "--version") { console.log("agent-browser 9.9.9"); process.exit(process.env.FAKE_VERSION_FAILS ? 1 : 0); }
const s = load();
const reset = () => ({ name: "", email: "", role: "reader", agree: false, result: "", hidden: true });
const print = (result) => console.log(json ? JSON.stringify({ success: true, data: { result } }) : JSON.stringify(result));
const evaluate = (script) => {
  if (script.includes("RESET_VERIFIED")) {
    const f = s.form;
    return f && f.name === "" && f.role === "reader" && !f.agree && f.hidden && s.page.includes("browser-tuning-fixture-v1") ? JSON.stringify("RESET_VERIFIED") : "bad";
  }
  return JSON.stringify({ verified: "BROWSER_TUNING_VERIFIED_V1", actual: { name: s.form.name, email: s.form.email, role: s.form.role, agree: s.form.agree, result: s.form.result } });
};
const step = async (command) => {
  const [verb, target, value] = command;
  if (verb === "open") { const r = await fetch(target); s.page = await r.text(); s.form = reset(); if (!s.sessions.includes(session)) s.sessions.push(session); return r.ok ? "opened" : null; }
  if (verb === "fill") { s.form[/email/.test(target) ? "email" : "name"] = value; return "filled"; }
  if (verb === "select") { s.form.role = value; return "selected"; }
  if (verb === "check") { s.form.agree = true; return "checked"; }
  if (verb === "click") { s.form.result = "Saved Name=" + s.form.name + "; Email=" + s.form.email + "; Role=" + s.form.role + "; Agree=" + s.form.agree; s.form.hidden = false; return "clicked"; }
  if (verb === "wait") return "waited";
  if (verb === "eval") { print(evaluate(target)); return undefined; }
  if (verb === "snapshot") return s.page;
  if (verb === "screenshot") { fs.writeFileSync(target, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])); return "saved"; }
  if (verb === "close") { s.sessions = s.sessions.filter((n) => n !== session); return "closed"; }
  if (verb === "session" && target === "info") { console.log(JSON.stringify({ success: true, data: { pid: 4242 } })); return undefined; }
  if (verb === "session" && target === "list") { console.log(JSON.stringify({ success: true, data: { sessions: s.sessions } })); return undefined; }
  return null;
};
const stdin = rest.includes("--stdin") || rest[0] === "batch" ? await Bun.stdin.text() : "";
const commands = rest[0] === "batch" ? JSON.parse(stdin) : rest[0] === "eval" ? [["eval", stdin]] : [rest];
for (const command of commands) {
  const said = await step(command);
  if (said === null) { console.error("failed: " + command.join(" ")); save(s); process.exit(1); }
  if (said !== undefined) console.log(said);
}
save(s);
`;

let folder = "";

beforeEach(() => {
  folder = fs.realpathSync(
    fs.mkdtempSync(path.join(os.tmpdir(), "benchmark-")),
  );
});

afterEach(() => {
  fs.rmSync(folder, { recursive: true, force: true });
});

const fakeCli = () => {
  const script = path.join(folder, "fake-agent-browser.ts");
  fs.writeFileSync(script, FAKE);
  const cli = path.join(folder, "agent-browser");
  fs.writeFileSync(
    cli,
    `#!/bin/sh\nexec "${process.execPath}" --no-env-file "${script}" "$@"\n`,
  );
  fs.chmodSync(cli, 0o755);
  return cli;
};

const bench = (
  argv: ReadonlyArray<string>,
  environment: Record<string, string> = {},
  cli: string | null = fakeCli(),
) => {
  const stdio = recordingStdio();
  return Effect.runPromise(
    main(argv, {
      fixtureDir: FIXTURES,
      cli,
      environment: {
        ...process.env,
        FAKE_STATE: path.join(folder, "state.json"),
        AGENT_BROWSER_SESSION: "leaks-in",
        ...environment,
      },
    }).pipe(Effect.provide(stdio.layer)),
  ).then((code) => ({ code, out: stdio.text("out"), err: stdio.text("err") }));
};

const readReport = (output: string): Record<string, unknown> => {
  const parsed: unknown = JSON.parse(
    fs.readFileSync(path.join(output, "results.json"), "utf8"),
  );
  return Predicate.isObject(parsed)
    ? Object.fromEntries(Object.entries(parsed))
    : {};
};

unix(
  "times each workflow on the local fixture and tears its session down",
  async () => {
    const output = path.join(folder, "run");
    const run = await bench(["--output", output, "--repetitions", "1"]);
    // stderr holds the fixture server's access log, as Python's http.server wrote it.
    expect(
      run.err
        .replace(/\[\d\d\/\w{3}\/\d{4} \d\d:\d\d:\d\d\]/g, "[T]")
        .split("\n"),
    ).toEqual([
      '127.0.0.1 - - [T] "GET /fixture.html HTTP/1.1" 200 -',
      ...["0-A", "0-B", "0-C", "1-A", "1-B", "1-C"].map(
        (reset) =>
          `127.0.0.1 - - [T] "GET /fixture.html?reset=${reset} HTTP/1.1" 200 -`,
      ),
      "",
    ]);
    expect(run.code).toBe(0);
    const lines = run.out.split("\n");
    expect(lines[0]).toBe(
      `Metadata ready at ${path.join(output, "results.json")}`,
    );
    expect(
      lines.slice(1, 7).map((line) => line.replace(/ \d+\.\d{3}s /, " Ts ")),
    ).toEqual([
      "warmup A 0 Ts success=True",
      "warmup B 0 Ts success=True",
      "warmup C 0 Ts success=True",
      "timed A 1 Ts success=True",
      "timed B 1 Ts success=True",
      "timed C 1 Ts success=True",
    ]);
    const report = readReport(output);
    const summary: unknown = JSON.parse(lines.slice(7).join("\n"));
    expect(summary).toEqual(report["summary"]);
    expect(report).toMatchObject({
      daemon_pid: 4242,
      cli_version: "agent-browser 9.9.9",
      repetitions: 1,
      final_screenshot: path.join(output, "cli", "final.png"),
      owned_sessions_remaining: [],
      owned_session_close_success: true,
      owned_server_stopped: true,
      summary: {
        A: { name: "segmented", successes: 1, failures: 0, total_calls: 7 },
        B: {
          name: "segmented_json",
          successes: 1,
          failures: 0,
          total_calls: 7,
        },
        C: { name: "batched", successes: 1, failures: 0, total_calls: 1 },
      },
    });
    expect(Object.keys(report)).toEqual([
      "session",
      "daemon_pid",
      "fixture_url",
      "output_directory",
      "initial_snapshot",
      "cli_version",
      "repetitions",
      "platform",
      "logical_cores",
      "load_average_before",
      "commands",
      "warmups",
      "trials",
      "measurement",
      "claim_under_test",
      "interpretation",
      "final_screenshot",
      "owned_sessions_remaining",
      "owned_session_close_success",
      "owned_server_stopped",
      "load_average_after",
      "summary",
    ]);
    expect(String(report["session"])).toMatch(/^tuning-[0-9a-f]{12}$/);
    expect(
      fs.readFileSync(path.join(output, "cli", "initial.txt"), "utf8"),
    ).toContain("browser-tuning-fixture-v1");
    // The batch travels on standard input as Python's json.dumps wrote it, so its byte count stays comparable.
    const scripts = fs
      .readdirSync(path.join(output, "cli"))
      .filter((name) => name.endsWith(".json"));
    expect(scripts).toHaveLength(2);
    const batch = fs.readFileSync(
      path.join(output, "cli", scripts[0] ?? ""),
      "utf8",
    );
    expect(batch).toMatch(
      /^\[\["fill", "#editor \[name=\\"name\\"\]", "Ada Example"\], \["fill", /u,
    );
    const trials = report["trials"];
    expect(Array.isArray(trials) ? trials.length : 0).toBe(3);
    const commands = report["commands"];
    const records = Array.isArray(commands) ? commands : [];
    const first: unknown = records[0];
    expect(first).toMatchObject({
      phase: "setup",
      returncode: 0,
      stdout_path: "commands/0001-setup.stdout",
      stderr_path: "commands/0001-setup.stderr",
    });
    expect(
      fs.readFileSync(path.join(output, "commands/0001-setup.stdout"), "utf8"),
    ).toBe("agent-browser 9.9.9\n");
  },
);

unix("records a failed CLI check and exits 1", async () => {
  const output = path.join(folder, "run");
  const run = await bench(["--output", output, "--repetitions", "1"], {
    FAKE_VERSION_FAILS: "1",
  });
  expect(run.code).toBe(1);
  const report = readReport(output);
  expect(report["fatal_error"]).toBe("AssertionError('CLI version failed')");
  expect(report["final_screenshot"]).toBeUndefined(); // the session never opened, so none was taken
  expect(report["owned_server_stopped"]).toBe(true);
});

test("checks its arguments before it starts", async () => {
  const zero = await bench(
    ["--output", path.join(folder, "x"), "--repetitions", "0"],
    {},
    null,
  );
  expect(zero.code).toBe(2);
  expect(zero.err).toMatch(
    /benchmark\.mjs: error: --repetitions must be positive; use at least 5 for measured comparisons\n$/u,
  );
  const none = await bench(["--output", path.join(folder, "x")], {}, null);
  expect(none.code).toBe(2);
  expect(none.err).toMatch(
    /benchmark\.mjs: error: agent-browser must already be installed and on PATH\n$/u,
  );
  const missing = await bench([], {}, null);
  expect(missing.err).toMatch(
    /error: the following arguments are required: --output\n$/u,
  );
  expect(fs.existsSync(path.join(folder, "x"))).toBe(false);
});

unix("refuses an output folder that exists", async () => {
  const run = await bench(["--output", folder]);
  expect(run.code).toBe(1);
  expect(run.err).toMatch(/^benchmark: /u);
});
