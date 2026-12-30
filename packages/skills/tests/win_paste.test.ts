import { HANG_MS } from "@dotfiles/platform/testing";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { Effect, Schema } from "effect";
import { recordingStdio } from "../src/lib/cli.ts";
import {
  formatG,
  main,
  paste,
  Refused,
} from "../src/browser-and-computer-use/scripts/win_paste.ts";

// A stand-in for cua-driver.exe, for win_paste's tests. It keeps a clipboard and a text field in state.json and
// appends each call to calls.jsonl. A Ctrl+V step puts the clipboard's text into the field, so a paste sent at the
// wrong moment shows in the field. With `late` among the modes the paste lands one second after its step and takes
// what the clipboard holds then. The other modes in state.json's `modes` make it misbehave:
//
//   lose-write, lose-restore   ignore every write, or only the second
//   refuse-write, refuse-read, refuse-clipboard-read   answer with exit 0 and `supported: false`
//   refuse-flag-only, refuse-code-only, refuse-error-only, refuse-iserror-only   clipboard_read refuses with one
//       sign alone, and with the clipboard's text
//   null-types   clipboard_read's `types` is null
//   slow-restore   the second clipboard_write writes the file `restoring`, then waits for the file `released`
//   user-copies   the user copies "NEWER" while run_steps runs
//   user-copies-image   the user copies an image while run_steps runs, which has no text
//   user-copies-formatted   the user copies their earlier text again while run_steps runs, now with formatting
//   refuse-last-read   the third clipboard_read, the one after the wait, refuses
//   slow-read   get_window_state takes 2 seconds
//   hang-read   get_window_state takes 60 seconds
//   fail-step, fail-step-only, fail-report, short-report   a failed last step, in the ways a report can show it
//   slow-steps   run_steps takes 5 seconds
//   noise, exit-1   clipboard_read prints a line before its JSON, or exits 1, both with the clipboard's text
//   not-object   every reply is a JSON list
//   bad-bytes   clipboard_read's reply holds a byte that is not UTF-8
//   no-types   clipboard_read's reply has no `types`
//   odd-report   run_steps reports `steps` as a number
//   crlf   clipboard_read returns the text with Windows line endings
//
// It is the Python test's stand-in, written for Bun so that the tests need no Python. Each test writes it into its
// own folder as driver.js, beside a shell script that runs it.
const STAND_IN = String.raw`const fs = require("node:fs");
const path = require("node:path");

const box = path.dirname(__filename);
const state = JSON.parse(fs.readFileSync(path.join(box, "state.json"), "utf8"));
const tool = process.argv[3];
const args = JSON.parse(fs.readFileSync(0, "utf8"));
fs.appendFileSync(path.join(box, "calls.jsonl"), JSON.stringify([tool, args]) + "\n");
const modes = state.modes ?? [];
const has = (mode) => modes.includes(mode);
let reply = { supported: true, isError: false, error: null }; // signs of a refusal that say nothing
let code = 0;
state.cwd = process.cwd();
const refused = { error_code: "clipboard_unavailable", status: "unavailable", supported: false };
const save = () => fs.writeFileSync(path.join(box, "state.json"), JSON.stringify(state));
const now = () => Date.now() / 1000;
const pause = (seconds) => Bun.sleepSync(seconds * 1000);
// What a step of cua-driver 0.86.0's run_steps may name. That release dropped hotkey.
const STEP_TOOLS = ["click", "drag", "press_key", "scroll", "set_value", "type_text"];

if (state.due && now() >= state.due) {
  // a late paste that has landed by now
  state.field += state.text ?? "";
  state.due = null;
}
if (tool === "clipboard_read") {
  const text = has("crlf") && state.text ? state.text.replaceAll("\n", "\r\n") : state.text;
  reply.types = state.types;
  reply.text = args.include_text ? text : null;
  state.reads = (state.reads ?? 0) + 1;
  if (has("refuse-clipboard-read") || (has("refuse-last-read") && state.reads === 3)) {
    reply = refused;
  }
  if (has("refuse-flag-only")) reply = { supported: false, types: state.types, text: state.text };
  if (has("refuse-code-only")) reply = { error_code: "clipboard_busy", types: state.types, text: state.text };
  if (has("refuse-error-only")) reply = { error: "busy", types: state.types, text: state.text };
  if (has("refuse-iserror-only")) reply = { isError: true, types: state.types, text: state.text };
  if (has("null-types")) reply.types = null;
  if (has("noise")) console.log("notice: " + (state.text ?? ""));
  code = has("exit-1") ? 1 : 0;
  if (has("no-types")) delete reply.types;
  if (has("bad-bytes")) {
    save();
    const bytes = Buffer.from(JSON.stringify(reply).replace("supported", "sup\u0000ported"));
    bytes[bytes.indexOf(0)] = 0xff;
    fs.writeSync(1, bytes);
    process.exit(0);
  }
} else if (tool === "clipboard_write") {
  state.writes = (state.writes ?? 0) + 1;
  if (has("slow-restore") && state.writes === 2) {
    fs.writeFileSync(path.join(box, "restoring"), "");
    const giveUp = now() + 60; // a test that died before releasing it leaves no stand-in behind
    while (!fs.existsSync(path.join(box, "released")) && now() < giveUp) pause(0.05);
  }
  if (has("refuse-write")) {
    reply = refused;
  } else if (!has("lose-write") && !(has("lose-restore") && state.writes === 2)) {
    state.types = ["CF_UNICODETEXT", "CF_TEXT"];
    state.text = args.text;
  }
} else if (tool === "run_steps" && args.steps.some((step) => !STEP_TOOLS.includes(step.tool))) {
  reply = refused; // before the first step
} else if (tool === "run_steps") {
  const steps = [];
  args.steps.forEach((step, index) => {
    const ok = !((has("fail-step") || has("fail-step-only")) && index === args.steps.length - 1);
    const keys = step.tool === "press_key" ? [...(step.args.modifiers ?? []), step.args.key].join("+") : "";
    if (ok && keys === "ctrl+a") state.field = "";
    if (keys === "ctrl+v" && has("late")) state.due = now() + 1;
    else if (ok && keys === "ctrl+v") state.field += state.text ?? "";
    steps.push({ index, ok, tool: step.tool });
  });
  if (has("user-copies")) Object.assign(state, { types: ["CF_UNICODETEXT"], text: "NEWER" });
  if (has("user-copies-image")) Object.assign(state, { types: ["PNG"], text: null });
  if (has("user-copies-formatted")) Object.assign(state, { types: ["CF_UNICODETEXT", "HTML Format"], text: state.again });
  if (has("short-report")) steps.pop();
  reply.ok = !has("fail-report") && (has("fail-step-only") || steps.every((s) => s.ok));
  reply.steps = steps;
  if (has("odd-report")) reply.steps = 3;
  if (has("slow-steps")) {
    save();
    pause(5);
  }
} else if (tool === "get_window_state" && has("slow-read")) {
  pause(2);
} else if (tool === "get_window_state" && has("hang-read")) {
  pause(60);
} else if (tool === "get_window_state" && has("refuse-read")) {
  reply = { error_code: "window_gone", supported: false };
}
save();
console.log(JSON.stringify(has("not-object") ? [reply] : reply));
process.exit(code);
`;

const SCRIPT = path.resolve(
  import.meta.dir,
  "../src/browser-and-computer-use/scripts/win_paste.ts",
);
const MINE = "PRIVATE-COPY-OF-THE-USER";
const ARGS = ["--pid", "7", "--window-id", "9", "--x", "40", "--y", "50"];
const SIGNAL_NUMBERS: ReadonlyArray<readonly [NodeJS.Signals, number]> = [
  ["SIGTERM", 15],
  ["SIGHUP", 1],
  ["SIGINT", 2],
  ["SIGQUIT", 3],
];

test("on Windows itself it stops with a sentence before anything runs", async () => {
  const box = fs.mkdtempSync(path.join(os.tmpdir(), "win-paste-"));
  try {
    const stdio = recordingStdio();
    const status = await Effect.runPromise(
      main(
        ARGS,
        { WIN_PASTE_DRIVER: path.join(box, "driver"), WIN_PASTE_HOME: box },
        box,
        {
          platform: "win32",
          stdin: () => new TextEncoder().encode("text"),
        },
      ).pipe(Effect.provide(stdio.layer)),
    );
    expect(fs.readdirSync(box)).toEqual([]);
    expect([status, stdio.text("out"), stdio.text("err")]).toEqual([
      1,
      "",
      "win_paste: run this from WSL, not from Windows itself; nothing was changed\n",
    ]);
  } finally {
    fs.rmSync(box, { recursive: true, force: true });
  }
});

test("wrong arguments exit 2 with the usage, before the text is read or the driver called", async () => {
  for (const [argv, message] of [
    [
      ["--pid", "7", "--x", "40"],
      "the following arguments are required: --window-id, --y",
    ],
    [
      ["--pid", "7", "--window-id", "9", "--x", "4.5", "--y", "50"],
      'argument --x: invalid int value: "4.5"',
    ],
    [[...ARGS, "text"], "unrecognized arguments: text"],
    [
      [...ARGS, "--settle", "long"],
      'argument --settle: invalid seconds value: "long"',
    ],
    [
      [...ARGS, "--settle", "60.5"],
      "argument --settle: between 0 and 60 seconds",
    ],
    [[...ARGS, "--settle=-1"], "argument --settle: between 0 and 60 seconds"],
  ] as const) {
    const stdio = recordingStdio();
    const status = await Effect.runPromise(
      main(
        argv,
        { WIN_PASTE_DRIVER: "/nowhere", WIN_PASTE_HOME: "/nowhere" },
        "/nowhere",
        {
          platform: "linux",
          stdin: () => {
            throw new Error("the text was read");
          },
          using: { call: () => Effect.die("the driver was called") },
        },
      ).pipe(Effect.provide(stdio.layer)),
    );
    expect([status, stdio.text("out")]).toEqual([2, ""]);
    expect(stdio.text("err")).toStartWith("usage: win_paste.mjs [-h] --pid");
    expect(stdio.text("err")).toEndWith(`win_paste.mjs: error: ${message}\n`);
  }
});

test("standard input that can't be read stops it before the driver is called", async () => {
  const stdio = recordingStdio();
  const status = await Effect.runPromise(
    main(
      ARGS,
      { WIN_PASTE_DRIVER: "/nowhere", WIN_PASTE_HOME: "/nowhere" },
      "/nowhere",
      {
        platform: "linux",
        stdin: () => {
          throw new Error("EISDIR");
        },
        using: { call: () => Effect.die("the driver was called") },
      },
    ).pipe(Effect.provide(stdio.layer)),
  );
  expect([status, stdio.text("out"), stdio.text("err")]).toEqual([
    1,
    "",
    "win_paste: standard input could not be read; nothing was changed\n",
  ]);
});

test("the driver's timeout is written as Python's format(x, 'g') writes it", () => {
  expect([20, 0.5, 1.25, 1e-5, 1234567, 100000, 0.0001].map(formatG)).toEqual([
    "20",
    "0.5",
    "1.25",
    "1e-05",
    "1.23457e+06",
    "100000",
    "0.0001",
  ]);
});

// Lines of a child's stream, read one at a time as Python's readline did.
const lines = (stream: ReadableStream<Uint8Array>) => {
  const reader = stream.getReader();
  let buffer = "";
  let done = false;
  const next = async () => {
    while (!buffer.includes("\n") && !done) {
      const chunk = await reader.read();
      if (chunk.done) {
        done = true;
      } else {
        buffer += new TextDecoder().decode(chunk.value);
      }
    }
    const end = buffer.indexOf("\n");
    const line = end === -1 ? buffer : buffer.slice(0, end + 1);
    buffer = end === -1 ? "" : buffer.slice(end + 1);
    return line;
  };
  const rest = async () => {
    while (!done) {
      const chunk = await reader.read();
      if (chunk.done) {
        done = true;
      } else {
        buffer += new TextDecoder().decode(chunk.value);
      }
    }
    const all = buffer;
    buffer = "";
    return all;
  };
  return { next, rest };
};

// What the stand-in keeps in state.json.
const StateSchema = Schema.Struct({
  types: Schema.optionalKey(Schema.Array(Schema.String)),
  text: Schema.optionalKey(Schema.NullOr(Schema.String)),
  field: Schema.optionalKey(Schema.String),
  modes: Schema.optionalKey(Schema.Array(Schema.String)),
  again: Schema.optionalKey(Schema.String),
  due: Schema.optionalKey(Schema.NullOr(Schema.Finite)),
  cwd: Schema.optionalKey(Schema.String),
  reads: Schema.optionalKey(Schema.Finite),
  writes: Schema.optionalKey(Schema.Finite),
});
type State = typeof StateSchema.Type;
const decodeState = Schema.decodeUnknownSync(StateSchema, {
  onExcessProperty: "error",
});
// One line of calls.jsonl: the tool and its arguments.
const decodeCall = Schema.decodeUnknownSync(
  Schema.Tuple([Schema.String, Schema.Record(Schema.String, Schema.Unknown)]),
  { onExcessProperty: "error" },
);

describe.skipIf(process.platform === "win32")(
  "win_paste with a stand-in driver",
  () => {
    let box = "";
    let driver = "";
    beforeEach(() => {
      box = fs.realpathSync(
        fs.mkdtempSync(path.join(os.tmpdir(), "win-paste-")),
      );
      fs.writeFileSync(path.join(box, "driver.js"), STAND_IN);
      driver = path.join(box, "driver");
      fs.writeFileSync(
        driver,
        `#!/bin/sh\nexec '${process.execPath}' --no-env-file '${box}/driver.js' "$@"\n`,
      );
      fs.chmodSync(driver, 0o755);
    });
    afterEach(() => {
      fs.rmSync(box, { recursive: true, force: true });
    });

    const start = (
      args: ReadonlyArray<string>,
      options: {
        timeout?: string;
        unsure?: string;
        driver?: string;
        group?: boolean;
        state?: Record<string, unknown>;
      } = {},
    ) => {
      const state = {
        types: ["CF_UNICODETEXT", "CF_TEXT", "CF_LOCALE", "CF_OEMTEXT"],
        text: MINE,
        field: "old ",
        ...options.state,
      };
      fs.writeFileSync(path.join(box, "state.json"), JSON.stringify(state));
      fs.rmSync(path.join(box, "calls.jsonl"), { force: true });
      return Bun.spawn(
        [process.execPath, "--no-env-file", SCRIPT, ...ARGS, ...args],
        {
          stdin: "pipe",
          stdout: "pipe",
          stderr: "pipe",
          detached: options.group ?? false,
          env: {
            ...process.env,
            WIN_PASTE_DRIVER: options.driver ?? driver,
            WIN_PASTE_HOME: box,
            WIN_PASTE_TIMEOUT: options.timeout ?? "20",
            WIN_PASTE_UNSURE_WAIT: options.unsure ?? "0",
          },
        },
      );
    };

    // Returns once the stand-in has logged a call of the tool, which it does as the call starts.
    const waitForCall = async (tool: string) => {
      const log = path.join(box, "calls.jsonl");
      const limit = performance.now() + HANG_MS;
      while (!(
        fs.existsSync(log) &&
        fs.readFileSync(log, "utf8").includes(`["${tool}"`)
      )) {
        expect(performance.now()).toBeLessThan(limit);
        await Bun.sleep(50);
      }
    };

    const readState = (): State =>
      decodeState(
        JSON.parse(fs.readFileSync(path.join(box, "state.json"), "utf8")),
      );

    const callsMade = (): Array<readonly [string, Record<string, unknown>]> => {
      const log = path.join(box, "calls.jsonl");
      if (!fs.existsSync(log)) {
        return [];
      }
      return fs
        .readFileSync(log, "utf8")
        .split("\n")
        .filter((line) => line !== "")
        .map((line) => decodeCall(JSON.parse(line)));
    };
    const tools = () => callsMade().map(([tool]) => tool);
    const argsOf = (tool: string) =>
      callsMade().find(([name]) => name === tool)?.[1] ?? {};

    const finish = async (child: ReturnType<typeof start>, note: string) => {
      void child.stdin.write(note);
      await child.stdin.end();
      const [stdout, stderr, status] = await Promise.all([
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
        child.exited,
      ]);
      const state = readState();
      // a late paste that has not landed yet takes what the clipboard holds in the end
      const field =
        typeof state.due === "number"
          ? `${state.field ?? ""}${state.text ?? ""}`
          : state.field;
      return { status, stdout, stderr, state: { ...state, field } };
    };

    const paste = (
      note: string,
      args: ReadonlyArray<string> = [],
      options: Parameters<typeof start>[1] & { settle?: string } = {},
    ) =>
      finish(
        start(["--settle", options.settle ?? "0", ...args], options),
        note,
      );

    test("the text arrives and the user's clipboard comes back unprinted", async () => {
      const result = await paste("a note\nline two");
      expect([result.status, result.state.field, result.state.text]).toEqual([
        0,
        "old a note\nline two",
        MINE,
      ]);
      expect(result.state.cwd).toBe(box); // the real driver needs a Windows folder to start in
      expect(tools()).toEqual([
        "get_window_state",
        "clipboard_read",
        "clipboard_write",
        "clipboard_read",
        "run_steps",
        "clipboard_read",
        "clipboard_write",
        "clipboard_read",
      ]);
      expect(result.stdout + result.stderr).not.toContain(MINE);
      expect(result.stdout).toContain("the user's clipboard is back");
    });

    test("plain text copied in a Chromium app is accepted with its two source markers", async () => {
      // What the user's clipboard listed on 12 November 2026, after a copy of plain text in such an app.
      const types = [
        "CF_LOCALE",
        "CF_OEMTEXT",
        "CF_TEXT",
        "CF_UNICODETEXT",
        "Chromium internal source RFH token",
        "Chromium internal source URL",
      ];
      const kept = await paste("x", [], { state: { types } });
      expect([kept.status, kept.state.field, kept.state.text]).toEqual([
        0,
        "old x",
        MINE,
      ]);
      const lost = await paste("x", [], {
        state: { types, modes: ["lose-write"] },
      }); // the markers are still there
      expect([
        lost.state.text,
        tools().filter((tool) => tool === "clipboard_write").length,
      ]).toEqual([MINE, 1]);
      expect(lost.stdout).toContain("the user's clipboard is back");
    });

    test("the click is at the pixel and the paste is sent in the foreground", async () => {
      await paste("x");
      const batch = argsOf("run_steps");
      const read = argsOf("get_window_state");
      expect([batch["pid"], batch["window_id"], batch["delay_ms"]]).toEqual([
        7, 9, 300,
      ]);
      expect(batch["steps"]).toEqual([
        { tool: "click", args: { x: 40, y: 50 } },
        {
          tool: "press_key",
          args: { key: "v", modifiers: ["ctrl"], delivery_mode: "foreground" },
        },
      ]);
      expect([read["session"], read["include_accessibility_tree"]]).toEqual([
        batch["session"],
        false,
      ]);
    });

    test("replace selects all first", async () => {
      const result = await paste("new", ["--replace"]);
      expect([result.status, result.state.field]).toEqual([0, "new"]);
      const steps = argsOf("run_steps")["steps"];
      expect(
        Array.isArray(steps)
          ? steps.map(
              (step: {
                readonly args: {
                  readonly key?: unknown;
                  readonly modifiers?: unknown;
                };
              }) => [step.args.modifiers, step.args.key],
            )
          : [],
      ).toEqual([
        [undefined, undefined],
        [["ctrl"], "a"],
        [["ctrl"], "v"],
      ]);
    });

    test("a clipboard that holds more than plain text is left alone", async () => {
      const markers = [
        "Chromium internal source RFH token",
        "Chromium internal source URL",
      ];
      for (const [types, text] of [
        [["PNG"], null],
        [["CF_UNICODETEXT", "HTML Format"], MINE],
        [["CF_UNICODETEXT"], null],
        [["CF_UNICODETEXT", ...markers, "HTML Format"], MINE],
        [markers, null],
        [["CF_UNICODETEXT", "Chromium Web Custom MIME Data Format"], MINE],
      ] as const) {
        const result = await paste("x", [], { state: { types, text } });
        expect([
          result.status,
          result.state.field,
          result.state.types,
          result.state.text,
        ]).toEqual([3, "old ", types, text]);
        expect(tools()).toEqual(["get_window_state", "clipboard_read"]);
        expect(result.stderr).toContain("nothing was changed");
        expect(result.stdout + result.stderr).not.toContain(MINE);
      }
    });

    test("an empty clipboard is said to hold the text afterwards", async () => {
      const empty = { types: [], text: null };
      const result = await paste("x", [], { state: empty });
      expect([result.status, result.state.field, result.state.text]).toEqual([
        0,
        "old x",
        "x",
      ]);
      expect(result.stdout).toContain(
        "was empty before, so it holds the pasted text now",
      );
      const refused = await paste("x", [], {
        state: { ...empty, modes: ["refuse-write"] },
      });
      expect([refused.status, refused.state.text]).toEqual([1, null]);
      expect(refused.stdout).toContain(
        "the clipboard is empty, as it was before",
      );
      const copied = await paste("x", [], {
        state: { ...empty, modes: ["user-copies"] },
      });
      expect([copied.status, copied.state.text]).toEqual([1, "NEWER"]);
      expect(copied.stderr).toContain(
        "the clipboard changed during the paste and was left as it is",
      );
      expect(copied.stdout).not.toContain("holds the pasted text");
    });

    test("Windows line endings in the read-back are the same text", async () => {
      const result = await paste("one\ntwo", [], {
        state: { modes: ["crlf"] },
      });
      expect([result.status, result.state.field, result.state.text]).toEqual([
        0,
        "old one\ntwo",
        MINE,
      ]);
    });

    test("nothing is pasted while the clipboard does not hold the text", async () => {
      for (const mode of ["lose-write", "refuse-write"]) {
        const result = await paste("x", [], { state: { modes: [mode] } });
        expect([result.status, result.state.field, result.state.text]).toEqual([
          1,
          "old ",
          MINE,
        ]);
        expect(tools()).not.toContain("run_steps");
      }
    });

    test("a first read that fails changes nothing", async () => {
      const modes = [
        "refuse-read",
        "refuse-clipboard-read",
        "refuse-flag-only",
        "refuse-code-only",
        "refuse-error-only",
        "refuse-iserror-only",
        "null-types",
        "noise",
        "exit-1",
        "not-object",
        "bad-bytes",
        "no-types",
      ];
      const cases: Array<Parameters<typeof start>[1]> = [
        ...modes.map((mode) => ({ state: { modes: [mode] } })),
        { driver: path.join(box, "no-such-driver") },
      ];
      for (const options of cases) {
        const result = await paste("x", [], options);
        expect([result.status, result.state.field, result.state.text]).toEqual([
          1,
          "old ",
          MINE,
        ]);
        expect(tools()).not.toContain("clipboard_write");
        expect(result.stderr).toContain("nothing was changed");
        expect(result.stderr).not.toContain("unexpected");
        expect(result.stderr).not.toContain("Cause(");
        expect(result.stdout + result.stderr).not.toContain(MINE);
      }
    });

    test("being ended before the first write says that nothing was changed", async () => {
      const child = start([], { state: { modes: ["slow-read"] } });
      void child.stdin.write("x");
      await child.stdin.end();
      await waitForCall("get_window_state"); // by then the tool has set its signal handlers
      child.kill("SIGTERM");
      expect(await child.exited).toBe(1);
      expect(await new Response(child.stderr).text()).toBe(
        "win_paste: nothing was changed: ended by signal 15\n",
      );
    });

    test("a failed or missing step is a failure and the clipboard still comes back", async () => {
      for (const mode of [
        "fail-step",
        "fail-step-only",
        "fail-report",
        "short-report",
      ]) {
        const result = await paste("x", [], { state: { modes: [mode] } });
        expect([result.status, result.state.text]).toEqual([1, MINE]);
        expect(result.stderr).toContain("run_steps");
        expect(result.stdout).not.toContain("pasted; look");
      }
    });

    test("a paste that lands late still takes the text", async () => {
      for (const modes of [["late"], ["late", "fail-step"]]) {
        const result = await paste("x", [], {
          settle: "1.6",
          state: { modes },
        });
        expect([result.state.field, result.state.text]).toEqual([
          "old x",
          MINE,
        ]);
        expect(result.status).toBe(modes.includes("fail-step") ? 1 : 0);
      }
    });

    test("a driver call that does not end is given up on", async () => {
      // Nothing here needs the stand-in to start within the limit: a slow start also ends as no reply.
      const result = await paste("x", [], {
        timeout: "0.5",
        state: { modes: ["hang-read"] },
      });
      expect([result.status, result.state.text]).toEqual([1, MINE]);
      expect(tools()).not.toContain("clipboard_write");
      expect(result.stderr).toBe(
        "win_paste: nothing was changed: get_window_state: no reply within 0.5 seconds\n",
      );
    });

    test("being ended during the paste still puts the clipboard back after the wait", async () => {
      for (const [name, number] of SIGNAL_NUMBERS) {
        const reason = `ended by signal ${String(number)}`;
        const child = start(["--settle", "0"], {
          unsure: "1.6",
          state: { modes: ["late", "slow-steps"] },
        });
        void child.stdin.write("x");
        await child.stdin.end();
        const out = lines(child.stdout);
        expect(await out.next()).toBe("clipboard holds the text\n");
        await waitForCall("run_steps"); // a fixed pause was too short on a busy machine on 12 November 2026
        // The signal ends the stand-in too, so it must have saved the late paste's due time first.
        const limit = performance.now() + HANG_MS;
        while (typeof readState().due !== "number") {
          expect(performance.now()).toBeLessThan(limit);
          await Bun.sleep(50);
        }
        child.kill(name);
        expect(await child.exited).toBe(1);
        const [rest, err] = await Promise.all([
          out.rest(),
          new Response(child.stderr).text(),
        ]);
        const state = readState();
        expect([state.field, state.text]).toEqual(["old x", MINE]);
        expect(rest).toContain("the user's clipboard is back");
        expect(err).toContain(reason);
      }
    });

    test("being ended during the wait still puts the clipboard back", async () => {
      for (const [name, number] of SIGNAL_NUMBERS) {
        const child = start(["--settle", "1.5"]);
        void child.stdin.write("x");
        await child.stdin.end();
        const out = lines(child.stdout);
        expect(await out.next()).toBe("clipboard holds the text\n");
        expect(await out.next()).toBe("sent the click and ctrl+v\n");
        child.kill(name);
        expect(await child.exited).toBe(1);
        const [rest, err] = await Promise.all([
          out.rest(),
          new Response(child.stderr).text(),
        ]);
        const state = readState();
        expect([state.field, state.text]).toEqual(["old x", MINE]);
        expect(rest).toBe("the user's clipboard is back\n");
        expect(err).toBe(`win_paste: ended by signal ${String(number)}\n`);
      }
    });

    test("a terminal's interrupt during the restore does not end the call that restores", async () => {
      const child = start(["--settle", "0"], {
        group: true,
        state: { modes: ["slow-restore"] },
      });
      void child.stdin.write("x");
      await child.stdin.end();
      const out = lines(child.stdout);
      expect(await out.next()).toBe("clipboard holds the text\n");
      expect(await out.next()).toBe("sent the click and ctrl+v\n");
      const limit = performance.now() + HANG_MS;
      while (!fs.existsSync(path.join(box, "restoring"))) {
        expect(performance.now()).toBeLessThan(limit);
        await Bun.sleep(50);
      }
      process.kill(-child.pid, "SIGINT"); // as Ctrl+C does: to the command and every child in its group
      fs.writeFileSync(path.join(box, "released"), "");
      expect(await child.exited).toBe(1);
      const [rest, err] = await Promise.all([
        out.rest(),
        new Response(child.stderr).text(),
      ]);
      expect([readState().text, rest, err]).toEqual([
        MINE,
        "the user's clipboard is back\n",
        "win_paste: ended by signal 2\n",
      ]);
    });

    test("a copy the user made during the paste is left alone and said", async () => {
      for (const modes of [["user-copies"], ["user-copies", "fail-step"]]) {
        const result = await paste("x", [], { state: { modes } });
        expect([result.status, result.state.text]).toEqual([1, "NEWER"]);
        expect(
          tools().filter((tool) => tool === "clipboard_write"),
        ).toHaveLength(1);
        expect(result.stderr).toContain(
          "the clipboard changed during the paste and was left as it is",
        );
        expect(result.stderr.includes("run_steps: a step failed")).toBe(
          modes.includes("fail-step"),
        );
        expect(result.stdout).not.toContain("is back");
        expect(result.stdout + result.stderr).not.toContain("NEWER");
      }
    });

    test("an image the user copied during the paste is left alone and said", async () => {
      // An image has no text, so it read as an empty clipboard, or as an empty text still there, and exit 0.
      for (const before of [
        { types: [], text: null },
        { types: ["CF_UNICODETEXT"], text: "" },
        {},
      ]) {
        const result = await paste("x", [], {
          state: { modes: ["user-copies-image"], ...before },
        });
        expect([result.status, result.state.types, result.state.text]).toEqual([
          1,
          ["PNG"],
          null,
        ]);
        expect(
          tools().filter((tool) => tool === "clipboard_write"),
        ).toHaveLength(1);
        expect(result.stdout).toBe(
          "clipboard holds the text\nsent the click and ctrl+v\n",
        );
        expect(result.stderr).toContain(
          "the clipboard changed during the paste and was left as it is",
        );
      }
      const result = await paste("x", [], {
        state: { modes: ["user-copies-formatted"], again: MINE },
      });
      expect([result.status, result.state.types, result.state.text]).toEqual([
        1,
        ["CF_UNICODETEXT", "HTML Format"],
        MINE,
      ]);
      expect(tools().filter((tool) => tool === "clipboard_write")).toHaveLength(
        1,
      );
      expect(result.stdout).not.toContain("is back");
    });

    test("a read after the wait that fails says the clipboard was not put back", async () => {
      const result = await paste("x", [], {
        state: { modes: ["refuse-last-read"] },
      });
      expect([result.status, result.state.text]).toEqual([1, "x"]);
      expect(tools().filter((tool) => tool === "clipboard_write")).toHaveLength(
        1,
      );
      expect(result.stderr).toBe(
        "win_paste: the user's clipboard was NOT put back: clipboard_read: refused, error code clipboard_unavailable\n",
      );
      expect(result.stdout).not.toContain("pasted; look");
    });

    test("a first write that was lost needs no second write", async () => {
      const result = await paste("x", [], { state: { modes: ["lose-write"] } });
      expect([
        result.state.text,
        tools().filter((tool) => tool === "clipboard_write").length,
      ]).toEqual([MINE, 1]);
      expect(result.stdout).toContain("the user's clipboard is back");
    });

    test("a failed paste and a failed restore are both said", async () => {
      const result = await paste("x", [], {
        state: { modes: ["fail-step", "lose-restore"] },
      });
      expect(result.status).toBe(1);
      expect(result.stderr).toContain("run_steps: a step failed");
      expect(result.stderr).toContain("the user's clipboard was NOT put back");
    });

    test("an error nobody expected still puts the clipboard back", async () => {
      const result = await paste("x", [], { state: { modes: ["odd-report"] } });
      expect([result.status, result.state.text]).toEqual([1, MINE]);
      expect(result.stderr).toContain("run_steps");
      expect(result.stderr).not.toContain("Cause(");
    });

    test("a long format name stays short and on one line", async () => {
      const result = await paste("x", [], {
        state: {
          types: ["CF_UNICODETEXT", `odd\nname ${"z".repeat(300)}`],
          text: MINE,
        },
      });
      expect([result.status, result.stderr.split("\n").length - 1]).toEqual([
        3, 1,
      ]);
      expect(result.stderr.length).toBeLessThan(250);
    });

    test("a reader that closed its end does not stop the clipboard going back", async () => {
      const child = start(["--settle", "0"]);
      await child.stdout.cancel();
      void child.stdin.write("x");
      await child.stdin.end();
      expect(await child.exited).toBe(0);
      const err = await new Response(child.stderr).text();
      const state = readState();
      expect([state.field, state.text, err]).toEqual(["old x", MINE, ""]);
    });

    test("a settle time that is no time is refused before anything runs", async () => {
      const result = await paste("x", [], { settle: "-1" });
      expect([result.status, callsMade()]).toEqual([2, []]);
    });

    test("a clipboard that did not come back is said loudly", async () => {
      const result = await paste("x", [], {
        state: { modes: ["lose-restore"] },
      });
      expect([result.status, result.state.text]).toEqual([1, "x"]);
      expect(result.stderr).toContain("the user's clipboard was NOT put back");
      expect(result.stdout + result.stderr).not.toContain(MINE);
    });

    test("no text runs nothing", async () => {
      const result = await paste("  \n");
      expect([result.status, callsMade()]).toEqual([1, []]);
    });
  },
);

// The paste run in this process with stand-ins for the driver, the waits and the signals, so that no test needs
// the clock. The tests that measured these on the clock failed on a busy machine on 12 November 2026, when starting
// the stand-in alone took longer than their limits.
describe("win_paste's waits, writes and signals", () => {
  class RuntimeError extends Schema.TaggedError<
    RuntimeError,
    { readonly brand: unique symbol }
  >()("RuntimeError", { message: Schema.String }) {}

  const run = (
    call: (
      name: string,
      args: Schema.JsonObject,
      fire: (number: number) => void,
    ) => Effect.Effect<Schema.JsonObject, Refused>,
    options: {
      settle?: number;
      onWait?: (fire: (number: number) => void) => void;
    } = {},
  ) => {
    const events: Array<readonly [string, string | number]> = [];
    let listener: ((number: number) => void) | undefined;
    const fire = (number: number) => {
      listener?.(number);
    };
    const stdio = recordingStdio();
    const status = Effect.runSync(
      paste(
        {
          pid: 7,
          windowId: 9,
          x: 1,
          y: 2,
          replace: false,
          settle: options.settle ?? 0.5,
          text: "x",
          session: "win-paste-test",
        },
        {
          call: (name, args) => {
            const { text } = args;
            if (name === "clipboard_write" && typeof text === "string") {
              events.push(["write", text]);
            }
            return call(name, args, fire);
          },
          wait: (seconds) =>
            Effect.sync(() => {
              events.push(["wait", seconds]);
              options.onWait?.(fire);
            }),
          signals: {
            listen: (on) =>
              Effect.acquireRelease(
                Effect.sync(() => {
                  listener = on;
                }),
                () =>
                  Effect.sync(() => {
                    listener = undefined;
                  }),
              ),
          },
          unsureWait: 7,
        },
      ).pipe(Effect.provide(stdio.layer)),
    );
    return { status, events, out: stdio.text("out"), err: stdio.text("err") };
  };

  const clipboard =
    (held: { text: string }) =>
    (name: string, { text }: Schema.JsonObject) => {
      if (name === "clipboard_write" && typeof text === "string") {
        held.text = text;
      }
      return { types: ["CF_UNICODETEXT"], text: held.text };
    };
  const steps = (ok: boolean) => ({ ok, steps: [{ ok: true }, { ok }] });

  test("a driver that does not answer or refuses keeps the text for the long wait", () => {
    const held = { text: MINE };
    const done = run((name, args) =>
      name === "run_steps"
        ? Effect.fail(
            new Refused({ message: "run_steps: no reply within 20 seconds" }),
          )
        : Effect.succeed(clipboard(held)(name, args)),
    );
    expect([done.status, done.events]).toEqual([
      1,
      [
        ["write", "x"],
        ["wait", 7],
        ["write", MINE],
      ],
    ]);
  });

  test("a driver that answered gets the settle time and not the long wait", () => {
    for (const [ok, code] of [
      [true, 0],
      [false, 1],
    ] as const) {
      const held = { text: MINE };
      const done = run((name, args) =>
        Effect.succeed(
          name === "run_steps" ? steps(ok) : clipboard(held)(name, args),
        ),
      );
      expect([done.status, done.events]).toEqual([
        code,
        [
          ["write", "x"],
          ["wait", 0.5],
          ["write", MINE],
        ],
      ]);
    }
  });

  test("an error nobody expected in the first reads says that nothing was changed", () => {
    const done = run(() => Effect.die(new RuntimeError({ message: MINE })));
    expect([done.status, done.err]).toEqual([
      1,
      "win_paste: nothing was changed: unexpected RuntimeError\n",
    ]);
  });

  test("a copy the user made during the wait is left alone", () => {
    const held = { text: MINE };
    const done = run(
      (name, args) =>
        Effect.succeed(
          name === "run_steps" ? steps(true) : clipboard(held)(name, args),
        ),
      {
        onWait: () => {
          held.text = "NEWER";
        },
      },
    );
    expect([done.status, done.events]).toEqual([
      1,
      [
        ["write", "x"],
        ["wait", 0.5],
      ],
    ]);
  });

  // Python could take a signal on the first line of the handler for a failed paste, before it held signals, and
  // then went without the wait and the restore. Here a signal can only arrive between two steps, and the failed
  // paste begins to hold signals as it ends, so the clipboard still comes back and the message names the failure.
  test("a signal as the failed paste is noted is held, and is not said to have changed nothing", () => {
    const held = { text: MINE };
    const done = run((name, args, fire) => {
      if (name === "run_steps") {
        return Effect.fail(
          new Refused({ message: "run_steps: no reply" }),
        ).pipe(Effect.ensuring(Effect.sync(() => fire(15))));
      }
      return Effect.succeed(clipboard(held)(name, args));
    });
    expect([done.status, held.text]).toEqual([1, MINE]);
    expect(done.err).not.toContain("nothing was changed");
  });

  test("an error from outside the script still puts the clipboard back or says it did not", () => {
    for (const [breaks, kept, message] of [
      ["run_steps", MINE, "win_paste: unexpected RuntimeError\n"],
      ["run_steps and a signal", MINE, "win_paste: unexpected RuntimeError\n"],
      [
        "restore",
        "x",
        "win_paste: the user's clipboard was NOT put back: unexpected RuntimeError\n",
      ],
    ] as const) {
      const held = { text: MINE };
      const writes: Array<string> = [];
      const done = run(
        (name, args, fire) => {
          const { text } = args;
          if (name === "clipboard_write" && typeof text === "string") {
            writes.push(text);
          }
          if (
            (name === "run_steps" && breaks !== "restore") ||
            (writes.length === 2 && breaks === "restore")
          ) {
            if (breaks === "run_steps and a signal") {
              fire(15);
            }
            return Effect.die(new RuntimeError({ message: held.text }));
          }
          if (name === "clipboard_write" && typeof text === "string") {
            held.text = text;
          }
          return Effect.succeed({
            types: ["CF_UNICODETEXT"],
            text: held.text,
            ...steps(true),
          });
        },
        { settle: 0 },
      );
      expect([done.status, held.text, done.err]).toEqual([1, kept, message]);
      expect(done.out + done.err).not.toContain(MINE);
    }
  });

  test("a signal between the first reads and the first write says that nothing was changed", () => {
    const done = run((name, _args, fire) => {
      if (name === "clipboard_read") {
        fire(15); // arrives as the refusal of a clipboard that holds an image is reached
        return Effect.succeed({ types: ["PNG"], text: null });
      }
      return Effect.succeed({});
    });
    expect(done.status).toBe(1);
    expect(
      done.err
        .split("\n")
        .filter((line) => line !== "")
        .at(-1),
    ).toBe("win_paste: nothing was changed: ended by signal 15");
  });
});
