import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  Clock,
  Duration,
  Effect,
  Option,
  Predicate,
  Random,
  Result,
  Schema,
} from "effect";
import { runScript, Stdio, splitLines } from "../../lib/cli.ts";
import { decodeJson } from "../../lib/json.ts";
import {
  numberValue,
  parseArgs,
  stringValue,
  usageError,
} from "../lib/page-argparse.ts";
import type { ParserSpec } from "../lib/page-argparse.ts";
import { field, parseJson, pyJsonDumps, pyRepr } from "../lib/page-format.ts";

export const SPEC: ParserSpec = {
  prog: "benchmark.mjs",
  description:
    "Compare local form workflow timings. Requires bun and agent-browser on PATH.\n",
  positionals: [],
  options: [
    { flag: "--output", kind: "string", required: true },
    { flag: "--repetitions", kind: "int", default: 5 },
  ],
};

// A failed check or step, recorded as Python's repr of the exception it raised, such as AssertionError('...').
export class BenchmarkError extends Schema.TaggedError<
  BenchmarkError,
  { readonly brand: unique symbol }
>()("BenchmarkError", { repr: Schema.String }) {}

const assertion = (condition: boolean, message: string) =>
  condition
    ? Effect.void
    : Effect.fail(
        new BenchmarkError({ repr: `AssertionError(${pyRepr(message)})` }),
      );

const osError = (error: unknown) =>
  new BenchmarkError({
    repr: `OSError(${pyRepr(error instanceof Error ? error.message : String(error))})`,
  });

// json.loads, which refuses anything but a string.
const parse = (text: unknown): unknown => {
  if (!Predicate.isString(text)) {
    throw new TypeError("the JSON object must be str");
  }
  return decodeJson(text);
};

// The value an eval returned, from plain output or one JSON response, or undefined when it holds none.
export const evaluated = (text: string, asJson: boolean): unknown => {
  try {
    if (asJson) {
      return parse(field(field(parse(text), "data"), "result"));
    }
    const last = splitLines(text.trim()).at(-1);
    return last === undefined ? undefined : parse(parse(last));
  } catch {
    return undefined;
  }
};

// statistics.median
const median = (values: ReadonlyArray<number>) => {
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1
    ? (sorted[middle] ?? 0)
    : ((sorted[middle - 1] ?? 0) + (sorted[middle] ?? 0)) / 2;
};

const utf8Length = (text: string) => Buffer.byteLength(text, "utf8");

const EXPECTED = {
  name: "Ada Example",
  email: "ada@example.test",
  role: "editor",
  agree: true,
  result:
    "Saved Name=Ada Example; Email=ada@example.test; Role=editor; Agree=true",
};
const SETTLED = `document.querySelector('#result').textContent === ${pyJsonDumps(EXPECTED.result)} && !document.querySelector('#result').hidden`;
const CHECK = `(() => {
  const form = document.querySelector('#editor form');
  return JSON.stringify({ verified: 'BROWSER_TUNING_VERIFIED_V1', actual: {
    name: form.elements.name.value, email: form.elements.email.value,
    role: form.elements.role.value, agree: form.elements.agree.checked,
    result: document.querySelector('#result').textContent } });
})()`;
type Command =
  | ReadonlyArray<string>
  | readonly ["batch", ReadonlyArray<ReadonlyArray<string>>];
const ACTIONS: ReadonlyArray<ReadonlyArray<string>> = [
  ["fill", '#editor [name="name"]', EXPECTED.name],
  ["fill", '#editor [name="email"]', EXPECTED.email],
  ["select", '#editor [name="role"]', "editor"],
  ["check", '#editor [name="agree"]'],
  ["click", '#editor button[type="submit"]'],
  ["wait", "--fn", SETTLED],
];
const SEPARATE: ReadonlyArray<ReadonlyArray<string>> = [
  ...ACTIONS,
  ["eval", CHECK],
];
const VARIANTS: ReadonlyArray<
  readonly [string, string, boolean, ReadonlyArray<Command>]
> = [
  ["A", "segmented", false, SEPARATE],
  ["B", "segmented_json", true, SEPARATE],
  ["C", "batched", false, [["batch", SEPARATE]]],
];
const RESET_CHECK = `(() => {
  const form = document.querySelector('#editor form');
  const state = [form.elements.name.value, form.elements.email.value, form.elements.role.value, form.elements.agree.checked];
  if (JSON.stringify(state) !== JSON.stringify(['', '', 'reader', false])) throw new Error('Reset failed');
  if (!document.querySelector('#result').hidden) throw new Error('Result was not reset');
  if (document.querySelector('#fixture-identity').textContent !== 'browser-tuning-fixture-v1') throw new Error('Wrong fixture');
  return JSON.stringify('RESET_VERIFIED');
})()`;

const MEASUREMENT =
  "Local fixture workflow wall time, including CLI process startup and default waits. " +
  "Setup, navigation/reset, discovery, warmups, screenshot and teardown are excluded. " +
  "Command output streams to log files during the timed calls. " +
  "Argument UTF-8 bytes sum argv strings excluding the executable and separators. " +
  "Script UTF-8 bytes count batch and eval scripts passed on standard input separately; creating those files is timed. " +
  "Neither metric measures tokens or total agent context. " +
  "This does not measure whole-agent website latency.";

interface CommandRecord {
  readonly phase: string;
  readonly argv: ReadonlyArray<string>;
  readonly elapsed_s: number;
  readonly returncode: number;
  readonly argument_utf8_bytes: number;
  readonly script_utf8_bytes: number;
  readonly stdout_bytes: number;
  readonly stderr_bytes: number;
  readonly stdout_path: string;
  readonly stderr_path: string;
}

interface Trial {
  readonly variant: string;
  readonly name: string;
  readonly repetition: number;
  readonly elapsed_s: number;
  readonly success: boolean;
  readonly calls: number;
  readonly stdout_bytes: number;
  readonly argument_utf8_bytes: number;
  readonly script_utf8_bytes: number;
  readonly failed_commands: number;
  readonly result_verified: boolean;
  readonly commands: ReadonlyArray<CommandRecord>;
}

const seconds = Effect.map(
  Clock.monotonicTimeNanos,
  (nanos) => Number(nanos) / 1e9,
);

const loadAverage = () => (process.platform === "win32" ? null : os.loadavg());

// Serves the fixture's folder on a free local port, as Python's http.server did.
const MONTHS = [
  "Jan",
  "Feb",
  "Mar",
  "Apr",
  "May",
  "Jun",
  "Jul",
  "Aug",
  "Sep",
  "Oct",
  "Nov",
  "Dec",
];

// http.server's log line for one request, such as `127.0.0.1 - - [30/Nov/2026 03:02:30] "GET / HTTP/1.1" 200 -`.
const accessLine = (request: Request, status: number) => {
  const now = new Date();
  const two = (n: number) => String(n).padStart(2, "0");
  const when = `${two(now.getDate())}/${MONTHS[now.getMonth()] ?? ""}/${String(now.getFullYear())} ${two(now.getHours())}:${two(now.getMinutes())}:${two(now.getSeconds())}`;
  const target = new URL(request.url);
  const notFound =
    status === 404
      ? `127.0.0.1 - - [${when}] code 404, message File not found\n`
      : "";
  return `${notFound}127.0.0.1 - - [${when}] "${request.method} ${target.pathname}${target.search} HTTP/1.1" ${String(status)} -\n`;
};

const serve = (folder: string, log: (line: string) => void) =>
  Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request) {
      const name = decodeURIComponent(new URL(request.url).pathname);
      const file = path.resolve(folder, `.${name}`);
      if (
        !file.startsWith(path.resolve(folder) + path.sep) ||
        !fs.existsSync(file) ||
        !fs.statSync(file).isFile()
      ) {
        log(accessLine(request, 404));
        return new Response("File not found", { status: 404 });
      }
      log(accessLine(request, 200));
      return new Response(Bun.file(file));
    },
  });

export const main = (
  argv: ReadonlyArray<string>,
  options: {
    readonly fixtureDir: string;
    readonly cli: string | null;
    readonly environment: Readonly<Record<string, string | undefined>>;
  },
) =>
  Effect.gen(function* () {
    const stdio = yield* Stdio;
    let parsed = parseArgs(SPEC, argv);
    if (
      parsed.kind === "parsed" &&
      numberValue(parsed.values, "--repetitions") < 1
    ) {
      parsed = usageError(
        SPEC,
        "--repetitions must be positive; use at least 5 for measured comparisons",
      );
    }
    if (parsed.kind === "parsed" && options.cli === null) {
      parsed = usageError(
        SPEC,
        "agent-browser must already be installed and on PATH",
      );
    }
    if (parsed.kind === "exit") {
      yield* stdio.out(parsed.stdout);
      yield* stdio.err(parsed.stderr);
      return parsed.code;
    }
    const cli = options.cli ?? "";
    const repetitions = numberValue(parsed.values, "--repetitions");
    const output = path.resolve(stringValue(parsed.values, "--output") ?? "");
    const scratch = path.join(output, "cli");
    const made = yield* Effect.result(
      Effect.try({
        try: () => {
          fs.mkdirSync(path.dirname(output), { recursive: true });
          fs.mkdirSync(output);
          fs.mkdirSync(scratch);
          fs.mkdirSync(path.join(output, "commands"));
        },
        catch: (error) =>
          error instanceof Error ? error.message : String(error),
      }),
    );
    if (Result.isFailure(made)) {
      yield* stdio.err(`benchmark: ${made.failure}\n`);
      return 1;
    }
    const hex = yield* Effect.forEach(
      [0, 1],
      () => Random.nextIntBetween(0, 0x1000000),
      { concurrency: 1 },
    );
    const session = `tuning-${hex.map((part) => part.toString(16).padStart(6, "0")).join("")}`;
    const env: Record<string, string> = {};
    for (const [key, value] of Object.entries(options.environment)) {
      if (!key.startsWith("AGENT_BROWSER_") && value !== undefined) {
        env[key] = value;
      }
    }
    env["NO_UPDATE_NOTIFIER"] = "1";
    // The server answers outside the program's fibers, so each of its log lines runs a write of its own.
    const services = yield* Effect.context<Stdio>();
    const server = serve(options.fixtureDir, (line) => {
      Effect.runSyncWith(services)(stdio.err(line));
    });
    const url = `http://127.0.0.1:${String(server.port)}/fixture.html`;
    const initialSnapshot = path.join(scratch, "initial.txt");
    const commands: Array<CommandRecord> = [];
    const warmups: Array<Trial> = [];
    const trials: Array<Trial> = [];
    const report: Record<string, unknown> = {
      session,
      daemon_pid: null,
      fixture_url: url,
      output_directory: output,
      initial_snapshot: initialSnapshot,
      cli_version: null,
      repetitions,
      platform: `${os.type()}-${os.release()}-${os.machine()}`,
      logical_cores: os.cpus().length,
      load_average_before: loadAverage(),
      commands,
      warmups,
      trials,
      measurement: MEASUREMENT,
      claim_under_test:
        "Bounded batching reduces CLI round trips and stdout while preserving the same checked result.",
      interpretation:
        "Timings alone do not identify the limiter or establish a speedup. Profile separately.",
    };
    const persist = Effect.try({
      try: () =>
        fs.writeFileSync(
          path.join(output, "results.json"),
          `${JSON.stringify(report, null, 2)}\n`,
        ),
      catch: osError,
    });

    // One agent-browser call, its output streamed to files, and the record of it.
    const run = Effect.fnUntraced(function* (
      command: Command,
      phase: string,
      asJson = false,
    ) {
      let scriptBytes = 0;
      let stdin: string | undefined;
      let args: ReadonlyArray<string>;
      // Scripts travel on standard input. Windows launchers cut off or reject multiline arguments.
      if (command[0] === "batch" || command[0] === "eval") {
        const batch = command[0] === "batch";
        const script = path.join(
          scratch,
          `script-${String(commands.length + 1).padStart(4, "0")}.${batch ? "json" : "js"}`,
        );
        const data = batch ? pyJsonDumps(command[1]) : String(command[1]);
        yield* Effect.try({
          try: () => fs.writeFileSync(script, data),
          catch: osError,
        });
        scriptBytes = utf8Length(data);
        stdin = script;
        args = batch ? ["batch", "--bail"] : ["eval", "--stdin"];
      } else {
        args = command.filter((part) => Predicate.isString(part));
      }
      const full = [
        cli,
        "--session",
        session,
        ...(asJson ? ["--json"] : []),
        ...args,
      ];
      const stem = `commands/${String(commands.length + 1).padStart(4, "0")}-${phase}`;
      // Output goes to files, not pipes: on Windows the daemon inherits the launching command's handles, so a
      // pipe reader would wait for the daemon to exit.
      const started = yield* seconds;
      const outFile = path.join(output, `${stem}.stdout`);
      const errFile = path.join(output, `${stem}.stderr`);
      const code = yield* Effect.acquireUseRelease(
        Effect.try({
          try: () =>
            [fs.openSync(outFile, "w+"), fs.openSync(errFile, "w+")] as const,
          catch: osError,
        }),
        ([out, err]) =>
          Effect.gen(function* () {
            const child = yield* Effect.try({
              try: () =>
                Bun.spawn(full, {
                  cwd: scratch,
                  env,
                  stdin: stdin === undefined ? "inherit" : Bun.file(stdin),
                  stdout: out,
                  stderr: err,
                }),
              catch: osError,
            });
            const finished = yield* Effect.promise(() => child.exited).pipe(
              Effect.timeoutOption(Duration.seconds(90)),
            );
            if (Option.isSome(finished)) {
              return finished.value;
            }
            child.kill("SIGKILL");
            yield* Effect.promise(() => child.exited);
            fs.appendFileSync(errFile, "\nProbe subprocess timeout");
            return 124;
          }),
        ([out, err]) =>
          Effect.sync(() => {
            fs.closeSync(out);
            fs.closeSync(err);
          }),
      );
      const elapsed = (yield* seconds) - started;
      const stdout = yield* Effect.try({
        try: () => fs.readFileSync(outFile),
        catch: osError,
      });
      const stderr = yield* Effect.try({
        try: () => fs.readFileSync(errFile),
        catch: osError,
      });
      const record: CommandRecord = {
        phase,
        argv: full,
        elapsed_s: elapsed,
        returncode: code,
        argument_utf8_bytes: full
          .slice(1)
          .reduce((sum, part) => sum + utf8Length(part), 0),
        script_utf8_bytes: scriptBytes,
        stdout_bytes: stdout.length,
        stderr_bytes: stderr.length,
        stdout_path: `${stem}.stdout`,
        stderr_path: `${stem}.stderr`,
      };
      commands.push(record);
      return [record, new TextDecoder().decode(stdout)] as const;
    });

    const sessions = Effect.gen(function* () {
      const [record, text] = yield* run(["session", "list"], "teardown", true);
      const names = Option.map(parseJson(text), (parsed) =>
        field(field(parsed, "data"), "sessions"),
      );
      const listed = Option.getOrUndefined(names);
      return [record, Array.isArray(listed) ? listed : null] as const;
    });

    let opened = false;
    const body = Effect.gen(function* () {
      const [versionRecord, version] = yield* run(["--version"], "setup");
      yield* assertion(versionRecord.returncode === 0, "CLI version failed");
      report["cli_version"] = version.trim();
      opened = true;
      const [record] = yield* run(["open", url], "setup");
      const [, info] = yield* run(["session", "info"], "setup", true);
      // A session info that is no JSON, or holds no pid, leaves the daemon's pid unknown.
      const pid = Option.map(parseJson(info), (parsed) =>
        field(field(parsed, "data"), "pid"),
      );
      if (Option.isSome(pid) && pid.value !== undefined) {
        report["daemon_pid"] = pid.value;
      }
      yield* persist;
      yield* stdio.out(
        `Metadata ready at ${path.join(output, "results.json")}\n`,
      );
      yield* assertion(record.returncode === 0, "Browser open failed");
      const [snapshot, text] = yield* run(["snapshot"], "discovery");
      yield* Effect.try({
        try: () => fs.writeFileSync(initialSnapshot, text),
        catch: osError,
      });
      yield* assertion(
        snapshot.returncode === 0 && text.includes("browser-tuning-fixture-v1"),
        "Snapshot identity failed",
      );
      yield* persist;
      for (let repetition = 0; repetition <= repetitions; repetition += 1) {
        const phase = repetition === 0 ? "warmup" : "timed";
        for (const [variant, name, asJson, steps] of VARIANTS) {
          const [reset] = yield* run(
            ["open", `${url}?reset=${String(repetition)}-${variant}`],
            "reset",
          );
          const [checked, resetText] = yield* run(
            ["eval", RESET_CHECK],
            "reset",
          );
          yield* assertion(
            reset.returncode === 0 &&
              checked.returncode === 0 &&
              evaluated(resetText, false) === "RESET_VERIFIED",
            "Fixture reset failed",
          );
          const records: Array<CommandRecord> = [];
          const started = yield* seconds;
          let last = "";
          for (const step of steps) {
            const [stepRecord, stepText] = yield* run(step, phase, asJson);
            records.push(stepRecord);
            last = stepText;
          }
          const elapsed = (yield* seconds) - started;
          const verified = Bun.deepEquals(evaluated(last, asJson), {
            verified: "BROWSER_TUNING_VERIFIED_V1",
            actual: EXPECTED,
          });
          const success =
            records.every((item) => item.returncode === 0) && verified;
          const trial: Trial = {
            variant,
            name,
            repetition,
            elapsed_s: elapsed,
            success,
            calls: records.length,
            stdout_bytes: records.reduce(
              (sum, item) => sum + item.stdout_bytes,
              0,
            ),
            argument_utf8_bytes: records.reduce(
              (sum, item) => sum + item.argument_utf8_bytes,
              0,
            ),
            script_utf8_bytes: records.reduce(
              (sum, item) => sum + item.script_utf8_bytes,
              0,
            ),
            failed_commands: records.filter((item) => item.returncode !== 0)
              .length,
            result_verified: verified,
            commands: records,
          };
          (repetition === 0 ? warmups : trials).push(trial);
          yield* persist;
          yield* stdio.out(
            `${phase} ${variant} ${String(repetition)} ${elapsed.toFixed(3)}s success=${success ? "True" : "False"}\n`,
          );
          yield* assertion(
            repetition !== 0 || success,
            `Warmup ${variant} failed`,
          );
        }
      }
    });
    const outcome = yield* Effect.result(body);
    if (Result.isFailure(outcome)) {
      report["fatal_error"] = outcome.failure.repr;
    }

    const teardown = Effect.gen(function* () {
      if (opened) {
        const screenshot = path.join(scratch, "final.png");
        const [shot] = yield* run(["screenshot", screenshot], "screenshot");
        const pngValid =
          fs.existsSync(screenshot) &&
          fs.statSync(screenshot).isFile() &&
          fs
            .readFileSync(screenshot)
            .subarray(0, 8)
            .equals(
              Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
            );
        report["final_screenshot"] =
          shot.returncode === 0 && pngValid ? screenshot : null;
        const [closed] = yield* run(["close"], "teardown");
        const closeOk = closed.returncode === 0;
        // A closed session leaves the listing once its daemon has exited.
        const deadline = (yield* seconds) + 5;
        let listed: CommandRecord;
        let remaining: Array<unknown> | null;
        for (;;) {
          const [record, names] = yield* sessions;
          listed = record;
          remaining =
            names === null ? null : names.filter((name) => name === session);
          if (
            (remaining !== null && remaining.length === 0) ||
            (yield* seconds) > deadline
          ) {
            break;
          }
          yield* Effect.sleep(Duration.millis(250));
        }
        report["owned_sessions_remaining"] = remaining;
        report["owned_session_close_success"] =
          closeOk &&
          listed.returncode === 0 &&
          remaining !== null &&
          remaining.length === 0;
      }
    });
    const tornDown = yield* Effect.result(teardown);
    yield* Effect.promise(() => server.stop(true));
    report["owned_server_stopped"] = true;
    report["load_average_after"] = loadAverage();
    const summary: Record<string, unknown> = {};
    for (const [variant, name] of VARIANTS) {
      const mine = trials.filter((trial) => trial.variant === variant);
      const passed = mine.filter((trial) => trial.success);
      const entry: Record<string, unknown> = {
        name,
        successes: passed.length,
        failures: mine.length - passed.length,
      };
      for (const key of [
        "elapsed_s",
        "calls",
        "stdout_bytes",
        "argument_utf8_bytes",
        "script_utf8_bytes",
      ] as const) {
        const values = passed.map((trial) => trial[key]);
        entry[key] =
          values.length === 0
            ? null
            : {
                median: median(values),
                min: Math.min(...values),
                max: Math.max(...values),
              };
      }
      entry["total_calls"] = mine.reduce((sum, trial) => sum + trial.calls, 0);
      entry["total_stdout_bytes"] = mine.reduce(
        (sum, trial) => sum + trial.stdout_bytes,
        0,
      );
      entry["total_argument_utf8_bytes"] = mine.reduce(
        (sum, trial) => sum + trial.argument_utf8_bytes,
        0,
      );
      entry["total_script_utf8_bytes"] = mine.reduce(
        (sum, trial) => sum + trial.script_utf8_bytes,
        0,
      );
      summary[variant] = entry;
    }
    report["summary"] = summary;
    yield* Effect.ignore(persist);
    if (Result.isFailure(tornDown)) {
      // Python's finally block let its own error escape, after the summary it had written.
      yield* stdio.err(`benchmark: ${tornDown.failure.repr}\n`);
      return 1;
    }
    yield* stdio.out(`${JSON.stringify(summary, null, 2)}\n`);
    const failed =
      Predicate.isString(report["fatal_error"]) ||
      trials.some((trial) => !trial.success) ||
      !Predicate.isString(report["final_screenshot"]) ||
      report["owned_session_close_success"] !== true;
    return failed ? 1 : 0;
  });

if (import.meta.main) {
  // Beside the bundle in the skill folder, or the skill folder's copy when this runs from its source.
  const here = import.meta.dir;
  const fixtureDir = fs.existsSync(path.join(here, "fixture.html"))
    ? here
    : path.resolve(
        here,
        "../../../../../skills/browser-and-computer-use/benchmarks",
      );
  runScript(
    main(process.argv.slice(2), {
      fixtureDir,
      cli: Bun.which("agent-browser"),
      environment: { ...process.env },
    }),
  );
}
