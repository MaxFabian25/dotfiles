import * as fs from "node:fs";
import {
  Duration,
  Effect,
  Layer,
  Option,
  Predicate,
  Result,
  Schema,
} from "effect";
import { jsonText } from "@dotfiles/platform/json";
import { runScript, Stdio } from "../../lib/cli.ts";
import { failStart, Processes } from "../../lib/processes.ts";
import { cuaCommand } from "../lib/cua-command.ts";

// Runs a cua-driver script from a file or stdin and prints only its console output and return value.
// `cua-driver call run_script` needs the script wrapped in JSON and answers with a per-call log as well.

const USAGE = `Usage: bun --no-env-file --config=${process.platform === "win32" ? "NUL" : "/dev/null"} cua-js.mjs [--session NAME] [--timeout-ms N] [--max-calls N] [--calls] [FILE]\n`;

// `cua-driver describe run_script` (0.73.7) lets a script run for 30 s, or up to 120 s when asked. The driver ends a
// script itself and says where it was, so this limit stays a minute above the script's own and catches only a driver
// that has gone silent.
const LONGEST_SCRIPT_MS = 120_000;
const GRACE_MS = 60_000;

const MAY_HAVE_ACTED =
  "The script may have acted already, so read the app's state before you run it again.";

const outerLimit = (timeoutMs: number | undefined) =>
  Duration.millis(
    GRACE_MS +
      (timeoutMs !== undefined && Number.isFinite(timeoutMs)
        ? Math.max(LONGEST_SCRIPT_MS, timeoutMs)
        : LONGEST_SCRIPT_MS),
  );

const Loose = Schema.Record(Schema.String, Schema.Unknown);
const list = <S extends Schema.Top>(item: S) =>
  Schema.optionalKey(Schema.NullOr(Schema.Array(item)));
// Only the fields this script branches on have a shape. The rest prints as it came.
const Answer = Schema.StructWithRest(
  Schema.Struct({
    ok: Schema.optionalKey(Schema.Unknown),
    console: list(Schema.Unknown),
    calls: list(Loose),
    error: Schema.optionalKey(Schema.NullOr(Loose)),
  }),
  [Loose],
);
const decodeAnswer = Schema.decodeUnknownOption(Answer, {
  onExcessProperty: "error",
});
const decodeJson = Schema.decodeOption(Schema.fromJsonString(Schema.Unknown), {
  onExcessProperty: "error",
});

interface Asked {
  readonly request: {
    session?: string | undefined;
    timeout_ms?: number;
    max_calls?: number;
  };
  readonly file: string | undefined;
  readonly calls: boolean;
}

// The options, or none for an argument the script does not know.
const parse = (args: ReadonlyArray<string>): Option.Option<Asked> => {
  const request: Asked["request"] = {};
  let file: string | undefined;
  let calls = false;
  for (let i = 0; i < args.length; i += 1) {
    const flag = args[i] ?? "";
    if (flag === "--calls") {
      calls = true;
    } else if (flag === "--session") {
      i += 1;
      request.session = args[i];
    } else if (flag === "--timeout-ms") {
      i += 1;
      request.timeout_ms = Number(args[i]);
    } else if (flag === "--max-calls") {
      i += 1;
      request.max_calls = Number(args[i]);
    } else if (flag.startsWith("--") || file !== undefined) {
      return Option.none();
    } else {
      file = flag;
    }
  }
  return Option.some({ request, file, calls });
};

const show = (value: unknown) =>
  typeof value === "string" ? value : JSON.stringify(value);

// What the driver answered, as lines for stdout, a line for stderr and the exit status.
const report = (raw: unknown, withCalls: boolean) => {
  const decoded = decodeAnswer(raw);
  if (Option.isNone(decoded)) {
    return { out: [], err: `error: ${show(raw)}`, code: 1 };
  }
  const answer = decoded.value;
  const out = (answer.console ?? []).map((line) => `console: ${show(line)}`);
  if (answer["console_truncated"]) {
    out.push("console: (truncated)");
  }
  if (withCalls) {
    for (const { call, line, op, ms, ok, detail } of answer.calls ?? []) {
      out.push(
        `call ${show(call)} line ${show(line)} ${show(op)} ${show(ms)}ms ${ok ? "ok" : "failed"}: ${show(detail ?? "")}`,
      );
    }
  }
  if (answer.ok) {
    if (answer["value"] !== undefined) {
      out.push(show(answer["value"]));
    }
    return { out, err: undefined, code: 0 };
  }
  const { line, op, call, message } = answer.error ?? {};
  const where = [
    ...(Predicate.isNotNullish(line) ? [`line ${show(line)}`] : []),
    ...(op ? [show(op)] : []),
    ...(Predicate.isNotNullish(call) ? [`call ${show(call)}`] : []),
  ];
  const place = where.length > 0 ? ` (${where.join(", ")})` : "";
  return { out, err: `error${place}: ${show(message ?? raw)}`, code: 1 };
};

export const main = (
  argv: ReadonlyArray<string>,
  stdin: Effect.Effect<string>,
) =>
  Effect.gen(function* () {
    const stdio = yield* Stdio;
    const processes = yield* Processes;
    const parsed = parse(argv);
    if (Option.isNone(parsed)) {
      yield* stdio.err(USAGE);
      return 2;
    }
    const { request, file, calls } = parsed.value;
    const script = yield* Effect.result(
      file === undefined
        ? stdin
        : Effect.try({
            try: () => fs.readFileSync(file, "utf8"),
            catch: (error) =>
              error instanceof Error ? error.message : String(error),
          }),
    );
    if (Result.isFailure(script)) {
      yield* stdio.err(`${script.failure}\n`);
      return 1;
    }
    const limit = outerLimit(request.timeout_ms);
    const ran = yield* Effect.result(
      failStart(
        processes.run(
          {
            cmd: [
              cuaCommand(process.platform, Bun.which),
              "call",
              "run_script",
            ],
            stdin: jsonText({ ...request, script: script.success }),
          },
          limit,
        ),
      ),
    );
    if (Result.isFailure(ran)) {
      yield* stdio.err(`cua-driver did not start: ${ran.failure.message}\n`);
      return 2;
    }
    if (Option.isNone(ran.success)) {
      yield* stdio.err(
        `cua-driver gave no answer within ${Duration.format(limit)}. ${MAY_HAVE_ACTED}\n`,
      );
      return 1;
    }
    const { status, stdout, stderr } = ran.success.value;
    const text = new TextDecoder();
    const answered = text.decode(stdout);
    const answer = decodeJson(answered);
    if (Option.isNone(answer)) {
      const said = answered + text.decode(stderr);
      yield* stdio.err(
        said === ""
          ? `cua-driver ended with status ${String(status)} and no answer. ${MAY_HAVE_ACTED}\n`
          : said,
      );
      return status === 0 ? 2 : status;
    }
    const { out, err, code } = report(answer.value, calls);
    yield* stdio.out(out.map((line) => `${line}\n`).join(""));
    if (err !== undefined) {
      yield* stdio.err(`${err}\n`);
    }
    return code;
  });

if (import.meta.main) {
  runScript(
    main(
      process.argv.slice(2),
      Effect.promise(() => Bun.stdin.text()),
    ).pipe(
      Effect.provide(
        Layer.mergeAll(Processes.layer, Stdio.layerOutlivingReader),
      ),
    ),
  );
}
