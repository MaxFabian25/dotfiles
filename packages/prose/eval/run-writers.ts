// Run writer seats on tasks in fresh workspaces and keep what they produce.
//
// Usage: run-writers.ts LABEL TASK[,TASK...] SEAT[,SEAT...] [--candidate PLUGIN_DIR] [--parallel N]
//                       [--done FILE] [--work DIR]
//
// Seats named opus-* run claude -p; any other seat, such as gpt or gpt-2, runs codex exec. Without
// --candidate, writers use the installed Prose. With it, Claude loads a copy of PLUGIN_DIR through
// --plugin-dir, and Codex finds its skills in the workspace's .agents/skills; both hosts have the
// installed Prose turned off. One probe per host checks which Prose loads before any writer starts, and
// each writer's own transcript is checked again afterwards. Runs land in WORK/runs/LABEL/TASK/SEAT.
//
// The writers draw charts in Python, so their environment, WORK/.venv, is still a Python one: it is
// created with uv from writer-requirements.txt.
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import { Cause, Clock, Duration, Effect, Exit } from "effect";
import {
  EVAL,
  EvalError,
  SystemExit,
  TASKS,
  delivered,
  digest,
  exists,
  io,
  parse,
  readJson,
  runCli,
  stringArg,
  workDir,
  write,
} from "./harness.ts";
import type { Env, ParserSpec } from "./harness.ts";
import {
  claudeJson,
  claudeProse,
  codexProse,
  codexRollout,
  Counter,
  get,
  records,
  restoreUsage,
  skillCalls,
  usageSnapshot,
  whichProse,
} from "./skill-usage.ts";
import type { Loaded } from "./skill-usage.ts";
import {
  comparePaths,
  compareStr,
  copyFile,
  copyTree,
  decodeStrict,
  dumps,
  findStrings,
  ignorePatterns,
  isDict,
  isList,
  joinPath,
  normPath,
  pathName,
  pathParts,
  pyRe,
  pyStr,
  readText,
  readTextIgnore,
  relativeTo,
  resolvePath,
  rglob,
  rmTree,
  roundHalfEven,
  strRepr,
  truthy,
} from "./python-compat.ts";
import type { Py, PyDict } from "./python-compat.ts";

export const CLAUDE_BASE = [
  "claude", "-p", "--model", "claude-opus-5-6", "--effort", "medium", "--permission-mode", "bypassPermissions",
  "--no-session-persistence", "--disallowedTools", "WebFetch", "WebSearch", "--output-format", "stream-json",
  "--verbose",
] as const; // prettier-ignore
export const CODEX_BASE = [
  "codex", "exec", "-m", "gpt-6.3-astra", "-c", 'model_reasoning_effort="xhigh"', "-c", 'web_search="disabled"',
  "-c", "notify=[]", "--skip-git-repo-check",
] as const; // prettier-ignore
// The installed Prose, turned off when a candidate runs. Codex wants the key unquoted.
export const INSTALLED_OFF = {
  claude: ["--settings", '{"enabledPlugins":{"prose@codex-aligned":false}}'],
  codex: ["-c", "plugins.prose@personal.enabled=false"],
} as const;
const BOUNDARIES =
  "https://gisco-services.ec.europa.eu/distribution/v2/nuts/geojson/NUTS_RG_20M_2024_4326_LEVL_2.geojson";
// Tasks given data/nordic_nuts2.geojson. GISCO's licence keeps the file out of the repository, so it is
// fetched into WORK/sources and cut down to the task's regions.
export const NEEDS_BOUNDARIES: ReadonlyArray<string> = [
  "club-growth",
  "club-map",
];
const TIMEOUT_SECONDS = 3600;

const SPEC: ParserSpec = {
  prog: "run-writers.ts",
  description:
    "Run writer seats on tasks in fresh workspaces and keep what they produce.",
  args: [
    { dest: "label" },
    { dest: "tasks" },
    { dest: "seats" },
    {
      flag: "--candidate",
      dest: "candidate",
      help: "plugin source directory, such as packages/prose/plugin",
    },
    { flag: "--parallel", dest: "parallel", int: true, default: 3n },
    {
      flag: "--done",
      dest: "done",
      help: "write the results here when every seat has finished",
    },
    { flag: "--work", dest: "work" },
  ],
};

type Host = "claude" | "codex";

export const host = (seat: string): Host =>
  seat.startsWith("opus") ? "claude" : "codex";

const childEnv = (env: Env): Record<string, string> =>
  Object.fromEntries(
    Object.entries(env.vars).flatMap(([k, v]) =>
      k.startsWith("CLAUDE") || v === undefined ? [] : [[k, v]],
    ),
  );

const tokenHex = (): string => crypto.randomBytes(3).toString("hex");

const isFile = (p: string): boolean => {
  try {
    return fs.statSync(p).isFile();
  } catch {
    return false;
  }
};

const isDir = (p: string): boolean => {
  try {
    return fs.statSync(p).isDirectory();
  } catch {
    return false;
  }
};

export const treeDigest = (root: string): string => {
  const h = crypto.createHash("sha256");
  for (const p of rglob(root).sort(comparePaths)) {
    if (
      isFile(p) &&
      !pathParts(p).includes("__pycache__") &&
      pathName(p) !== ".DS_Store"
    ) {
      h.update(`${relativeTo(p, root)} ${digest(p)}\n`);
    }
  }
  return h.digest("hex");
};

export const claudeManifest = (
  codexManifest: PyDict,
  skills: ReadonlyArray<string>,
): PyDict => {
  const keep = ["name", "version", "description", "author", "repository"];
  const manifest: PyDict = new Map();
  for (const k of keep) {
    const value = codexManifest.get(k);
    if (value !== undefined) manifest.set(k, value);
  }
  manifest.set(
    "skills",
    skills.map((s) => `./skills/${s}`),
  );
  return manifest;
};

/**
 * Copy a plugin source to DEST with a Claude manifest made from its Codex one.
 *
 * A label keeps one candidate: a second run of the label with different skills stops.
 */
export const buildCandidate = Effect.fnUntraced(function* (
  source: string,
  dest: string,
) {
  if (exists(dest)) {
    const same = yield* io(
      () =>
        treeDigest(joinPath(dest, "skills")) ===
        treeDigest(joinPath(source, "skills")),
    );
    if (!same) {
      return yield* new SystemExit({
        message: `${pathName(dest)} already ran with different skills; choose a new label`,
      });
    }
    return dest;
  }
  yield* io(() =>
    copyTree(joinPath(source, "skills"), joinPath(dest, "skills"), {
      ignore: ignorePatterns("__pycache__", ".DS_Store"),
    }),
  );
  const codex = yield* readJson(
    joinPath(source, ".codex-plugin", "plugin.json"),
  );
  if (!isDict(codex)) {
    return yield* new EvalError({
      message: "the Codex manifest is not a JSON object",
    });
  }
  yield* io(() => {
    const skills = fs
      .readdirSync(joinPath(dest, "skills"))
      .filter((name) => isDir(joinPath(dest, "skills", name)))
      .sort(compareStr);
    fs.mkdirSync(joinPath(dest, ".claude-plugin"));
    fs.writeFileSync(
      joinPath(dest, ".claude-plugin", "plugin.json"),
      `${dumps(claudeManifest(codex, skills), { indent: 2 })}\n`,
    );
  });
  return dest;
});

const item = (value: Py | undefined, key: string): Py => {
  if (!isDict(value)) throw new TypeError(`cannot read ${key} of a non-object`);
  const got = value.get(key);
  if (got === undefined) throw new TypeError(`KeyError: ${strRepr(key)}`);
  return got;
};

/** The GISCO features for IDS, sorted, with only the properties the tasks describe. */
export const filterBoundaries = (
  geo: Py,
  ids: ReadonlySet<string | null>,
): string => {
  const features = item(geo, "features");
  if (!isList(features)) throw new TypeError("features is not a list");
  const idOf = (f: Py): Py => item(item(f, "properties"), "NUTS_ID");
  const inIds = (id: Py) =>
    (typeof id === "string" || id === null) && ids.has(id);
  const feats = features.filter((f: Py) => inIds(idOf(f)));
  const keys = feats.map((f: Py) => {
    const id = idOf(f);
    if (typeof id !== "string")
      throw new TypeError("NUTS_ID values do not sort");
    return id;
  });
  const order = feats
    .map((f, i) => ({ f, key: keys[i] ?? "" }))
    .sort((x, y) => compareStr(x.key, y.key))
    .map(({ f }) => f);
  for (const f of order) {
    const p = item(f, "properties");
    if (isDict(f)) {
      f.set(
        "properties",
        new Map([
          ["NUTS_ID", item(p, "NUTS_ID")],
          ["NAME_LATN", item(p, "NAME_LATN")],
          ["CNTR_CODE", item(p, "CNTR_CODE")],
        ]),
      );
    }
  }
  return dumps(
    new Map<string, Py>([
      ["type", "FeatureCollection"],
      ["features", order],
    ]),
    { ensureAscii: false },
  );
};

/** One column of a CSV file read with csv.DictReader: the value in each row, None where the row is short. */
export const csvColumn = (
  text: string,
  column: string,
): Array<string | null> => {
  const rows: Array<Array<string>> = [];
  let row: Array<string> = [];
  let field = "";
  let state: "start" | "field" | "quoted" | "quote" | "record" = "record";
  const endField = () => {
    row.push(field);
    field = "";
  };
  const endRow = () => {
    rows.push(row);
    row = [];
  };
  for (const ch of text) {
    const newline = ch === "\n" || ch === "\r";
    if (state === "record") {
      if (newline) {
        endRow();
        continue;
      }
      state = "start";
    }
    if (state === "start") {
      if (ch === '"') state = "quoted";
      else if (ch === ",") endField();
      else if (newline) {
        endField();
        endRow();
        state = "record";
      } else {
        field += ch;
        state = "field";
      }
    } else if (state === "field") {
      if (ch === ",") {
        endField();
        state = "start";
      } else if (newline) {
        endField();
        endRow();
        state = "record";
      } else field += ch;
    } else if (state === "quoted") {
      if (ch === '"') state = "quote";
      else field += ch;
    } else if (ch === '"') {
      field += '"';
      state = "quoted";
    } else if (ch === ",") {
      endField();
      state = "start";
    } else if (newline) {
      endField();
      endRow();
      state = "record";
    } else {
      field += ch;
      state = "field";
    }
  }
  if (state !== "record") {
    endField();
    endRow();
  }
  const [header = [], ...body] = rows;
  const index = header.lastIndexOf(column);
  if (index === -1) throw new TypeError(`KeyError: ${strRepr(column)}`);
  return body.filter((r) => r.length > 0).map((r) => r[index] ?? null);
};

const download = async (
  url: string,
  signal: AbortSignal,
): Promise<Uint8Array> => {
  const response = await fetch(url, { signal });
  if (!response.ok) {
    throw new Error(
      `HTTP Error ${String(response.status)}: ${response.statusText}`,
    );
  }
  return new Uint8Array(await response.arrayBuffer());
};

const boundaries = Effect.fnUntraced(function* (work: string, task: string) {
  const name = BOUNDARIES.slice(BOUNDARIES.lastIndexOf("/") + 1);
  const cache = joinPath(work, "sources", name);
  if (!exists(cache)) {
    yield* io(() =>
      fs.mkdirSync(joinPath(work, "sources"), { recursive: true }),
    );
    const bytes = yield* Effect.tryPromise({
      try: (signal) => download(BOUNDARIES, signal),
      catch: (cause) =>
        new EvalError({
          message: `${BOUNDARIES}: ${cause instanceof Error ? cause.message : String(cause)}`,
        }),
    }).pipe(
      Effect.timeoutOrElse({
        duration: "300 seconds",
        orElse: () =>
          Effect.fail(new EvalError({ message: `${BOUNDARIES}: timed out` })),
      }),
    );
    yield* io(() => {
      const part = joinPath(work, "sources", name.replace(/\.[^.]*$/, ".part"));
      fs.writeFileSync(part, bytes);
      fs.renameSync(part, cache);
    });
  }
  const ids = yield* io(
    () =>
      new Set(
        csvColumn(
          readText(joinPath(TASKS, task, "data", "club_members.csv")),
          "nuts_id",
        ),
      ),
  );
  const geo = yield* readJson(cache);
  return yield* io(() => filterBoundaries(geo, ids));
});

/** subprocess.run with check=True and the parent's standard streams. */
const runChecked = (command: ReadonlyArray<string>) =>
  Effect.tryPromise({
    try: async (signal) => {
      const proc = Bun.spawn([...command], {
        stdio: ["inherit", "inherit", "inherit"],
        signal,
      });
      return await proc.exited;
    },
    catch: (cause) =>
      new EvalError({
        message: `${command[0] ?? ""}: ${cause instanceof Error ? cause.message : String(cause)}`,
      }),
  }).pipe(
    Effect.flatMap((code) =>
      code === 0
        ? Effect.void
        : Effect.fail(
            new EvalError({
              message: `Command ${strRepr(command.join(" "))} returned non-zero exit status ${String(code)}.`,
            }),
          ),
    ),
  );

const writerVenv = Effect.fnUntraced(function* (work: string) {
  const venv = joinPath(work, ".venv");
  if (!exists(joinPath(venv, "bin", "python"))) {
    yield* runChecked(["uv", "venv", "--python", "3.12", venv]);
    yield* runChecked([
      "uv",
      "pip",
      "install",
      "--python",
      joinPath(venv, "bin", "python"),
      "-r",
      joinPath(EVAL, "writer-requirements.txt"),
    ]);
  }
});

/** Restore source-fixture names before the runner records the workspace inputs. */
export function copyTaskInputs(task: string, destination: string): void {
  copyTree(joinPath(TASKS, task), destination, {
    ignore: ignorePatterns("prompt.txt"),
  });
  for (const fixture of rglob(destination)) {
    if (fixture.endsWith(".py.txt") && isFile(fixture)) {
      const sourceFile = fixture.slice(0, -".txt".length);
      if (exists(sourceFile)) {
        throw new EvalError({
          message: `Conflicting task inputs for ${sourceFile}`,
        });
      }
      fs.renameSync(fixture, sourceFile);
    }
  }
}

/** A fresh workspace and the digest of each file it starts with. */
const workspace = Effect.fnUntraced(function* (
  work: string,
  task: string | undefined,
  seat: string,
  plugin: string | undefined,
) {
  const ws = joinPath(work, "workspaces", `${task || "probe"}-${tokenHex()}`);
  yield* io(() => {
    if (task) {
      copyTaskInputs(task, ws);
    } else fs.mkdirSync(ws, { recursive: true });
  });
  if (task !== undefined && NEEDS_BOUNDARIES.includes(task)) {
    const text = yield* boundaries(work, task);
    yield* io(() =>
      fs.writeFileSync(joinPath(ws, "data", "nordic_nuts2.geojson"), text),
    );
  }
  return yield* io(() => {
    const inputs: PyDict = new Map();
    for (const p of rglob(ws).sort(comparePaths)) {
      if (isFile(p)) inputs.set(relativeTo(p, ws), digest(p));
    }
    fs.symlinkSync(joinPath(work, ".venv"), joinPath(ws, ".venv"));
    if (plugin !== undefined && host(seat) === "codex") {
      copyTree(joinPath(plugin, "skills"), joinPath(ws, ".agents", "skills"));
    }
    return [ws, inputs] as const;
  });
});

interface Spawned {
  readonly code: number;
}

/** subprocess.run(timeout=3600) with standard output and error sent to files. */
const runWriter = (
  command: ReadonlyArray<string>,
  options: {
    readonly cwd?: string;
    readonly stdin: Uint8Array | "ignore";
    readonly stdout: string;
    readonly stderr: string;
    readonly env: Record<string, string>;
  },
): Effect.Effect<Spawned, EvalError> =>
  Effect.acquireUseRelease(
    io(
      () =>
        [
          fs.openSync(options.stdout, "w"),
          fs.openSync(options.stderr, "w"),
        ] as const,
    ),
    ([out, err]) =>
      Effect.tryPromise({
        try: async (signal) => {
          const proc = Bun.spawn([...command], {
            ...(options.cwd === undefined ? {} : { cwd: options.cwd }),
            env: options.env,
            stdin: options.stdin,
            stdout: out,
            stderr: err,
            signal,
            killSignal: "SIGKILL",
          });
          const code = await proc.exited;
          const signalName = proc.signalCode;
          const number =
            signalName === null
              ? undefined
              : typeof signalName === "number"
                ? signalName
                : os.constants.signals[signalName];
          return { code: number === undefined ? code : -number };
        },
        catch: (cause) =>
          new EvalError({
            message: `${command[0] ?? ""}: ${cause instanceof Error ? cause.message : String(cause)}`,
          }),
      }).pipe(
        Effect.timeoutOrElse({
          duration: Duration.seconds(TIMEOUT_SECONDS),
          orElse: () =>
            Effect.fail(
              new EvalError({
                message: `Command ${strRepr(command.join(" "))} timed out after ${String(TIMEOUT_SECONDS)} seconds`,
              }),
            ),
        }),
      ),
    ([out, err]) =>
      Effect.sync(() => {
        fs.closeSync(out);
        fs.closeSync(err);
      }),
  );

interface RunResult {
  readonly rc: number;
  readonly session: Py;
  readonly loaded: Loaded;
}

const runClaude = Effect.fnUntraced(function* (
  ws: string,
  out: string,
  prompt: string,
  plugin: string | undefined,
  env: Env,
) {
  const command = [
    ...CLAUDE_BASE,
    ...(plugin === undefined
      ? []
      : ["--plugin-dir", plugin, ...INSTALLED_OFF.claude]),
    prompt,
  ];
  const stream = joinPath(out, "stream.jsonl");
  const { code } = yield* runWriter(command, {
    cwd: ws,
    stdin: "ignore",
    stdout: stream,
    stderr: joinPath(out, "stderr.log"),
    env: childEnv(env),
  });
  return yield* io((): RunResult => {
    const result: Py =
      records(stream).find((e) => get(e, "type") === "result") ?? new Map();
    const final = get(result, "result");
    const text = truthy(final) ? final : "";
    if (typeof text !== "string") throw new TypeError("the result is not text");
    fs.writeFileSync(joinPath(out, "final.md"), text);
    return {
      rc: code,
      session: get(result, "session_id"),
      loaded: whichProse(claudeProse(stream), plugin, env.home),
    };
  });
});

const runCodex = Effect.fnUntraced(function* (
  ws: string,
  out: string,
  prompt: string,
  plugin: string | undefined,
  env: Env,
) {
  const command = [
    ...CODEX_BASE,
    ...(plugin === undefined ? [] : INSTALLED_OFF.codex),
    "-C",
    ws,
    "-o",
    joinPath(out, "final.md"),
    "-",
  ];
  const { code } = yield* runWriter(command, {
    stdin: new TextEncoder().encode(prompt),
    stdout: joinPath(out, "codex.log"),
    stderr: joinPath(out, "stderr.log"),
    env: childEnv(env),
  });
  return yield* io((): RunResult => {
    const logs =
      readTextIgnore(joinPath(out, "codex.log")) +
      readTextIgnore(joinPath(out, "stderr.log"));
    const session = findStrings(pyRe("^session id: (\\S+)", "m"), logs)[0];
    const rollout =
      session === undefined ? undefined : codexRollout(env.home, session);
    if (rollout !== undefined)
      copyFile(rollout, joinPath(out, "rollout.jsonl"));
    if (!exists(joinPath(out, "final.md")))
      fs.writeFileSync(joinPath(out, "final.md"), "");
    const loaded =
      rollout === undefined ? [] : codexProse(joinPath(out, "rollout.jsonl"));
    return {
      rc: code,
      session: session ?? null,
      loaded: whichProse(
        loaded,
        plugin === undefined ? undefined : joinPath(ws, ".agents", "skills"),
        env.home,
      ),
    };
  });
});

const runSeat = (
  seat: string,
  ws: string,
  out: string,
  prompt: string,
  plugin: string | undefined,
  env: Env,
) =>
  host(seat) === "claude"
    ? runClaude(ws, out, prompt, plugin, env)
    : runCodex(ws, out, prompt, plugin, env);

/** The changed or new text files, then the final message, for reading a prose run in one place. */
export const bundle = Effect.fnUntraced(function* (seatDir: string) {
  const files = yield* delivered(seatDir);
  return yield* io(() => {
    const parts = files.map((rel) => {
      const data = fs.readFileSync(joinPath(seatDir, "workspace", rel));
      try {
        return `## File: ${rel}\n\n${decodeStrict(data)}`;
      } catch {
        return `## File: ${rel}\n\n(binary, ${String(data.length)} bytes)`;
      }
    });
    parts.push(
      `## Final message\n\n${readText(joinPath(seatDir, "final.md"))}`,
    );
    return `${parts.join("\n\n")}\n`;
  });
});

const runOne = Effect.fnUntraced(function* (
  work: string,
  label: string,
  task: string,
  seat: string,
  plugin: string | undefined,
  started: Array<string>,
  env: Env,
) {
  const out = joinPath(work, "runs", label, task, seat);
  if (exists(joinPath(out, "meta.json")))
    return `skip ${label}/${task}/${seat}`;
  yield* io(() => {
    if (exists(out)) rmTree(out); // an unfinished earlier attempt
    fs.mkdirSync(out, { recursive: true });
  });
  started.push(out);
  const [ws, inputs] = yield* workspace(work, task, seat, plugin);
  yield* io(() =>
    fs.writeFileSync(
      joinPath(out, "inputs.json"),
      `${dumps(inputs, { indent: 2 })}\n`,
    ),
  );
  const start = yield* Clock.currentTimeMillis;
  const prompt = yield* io(() => readText(joinPath(TASKS, task, "prompt.txt")));
  const { rc, session, loaded } = yield* runSeat(
    seat,
    ws,
    out,
    prompt,
    plugin,
    env,
  );
  yield* io(() => {
    copyTree(ws, joinPath(out, "workspace"), {
      symlinks: true,
      ignore: ignorePatterns(".venv", ".agents"),
    });
    rmTree(ws);
  });
  const text = yield* bundle(out);
  yield* io(() => fs.writeFileSync(joinPath(out, "deliverable.md"), text));
  const expected: Loaded = plugin === undefined ? "installed" : "candidate";
  const seconds = roundHalfEven(
    ((yield* Clock.currentTimeMillis) - start) / 1000,
  );
  const meta: PyDict = new Map<string, Py>([
    ["label", label],
    ["task", task],
    ["seat", seat],
    ["host", host(seat)],
    ["candidate", plugin ?? null],
    ["session", session],
    ["returncode", rc],
    ["seconds", seconds],
    ["loaded", loaded],
  ]);
  yield* io(() =>
    fs.writeFileSync(
      joinPath(out, "meta.json"),
      `${dumps(meta, { indent: 2 })}\n`,
    ),
  );
  const warning =
    loaded === expected
      ? ""
      : `  WARNING: Prose loaded: ${loaded}, expected ${expected}`;
  return `done ${label}/${task}/${seat} rc=${String(rc)} ${String(seconds)}s${warning}`;
});

/** Start a writer's setup with a one-line prompt and stop unless the intended Prose loaded. */
const probe = Effect.fnUntraced(function* (
  work: string,
  label: string,
  seat: string,
  plugin: string | undefined,
  env: Env,
) {
  const out = joinPath(work, "probes", `${label}-${host(seat)}-${tokenHex()}`);
  yield* io(() => fs.mkdirSync(out, { recursive: true }));
  const [ws] = yield* workspace(work, undefined, seat, plugin);
  const { rc, loaded } = yield* runSeat(
    seat,
    ws,
    out,
    "Reply with OK.",
    plugin,
    env,
  );
  yield* io(() => rmTree(ws));
  const expected: Loaded = plugin === undefined ? "installed" : "candidate";
  if (rc !== 0 || loaded !== expected) {
    return yield* new SystemExit({
      message: `${host(seat)} probe: exit ${String(rc)}, Prose loaded: ${loaded}, expected ${expected}. See ${out}`,
    });
  }
  yield* io(() => rmTree(out));
  return `${host(seat)} loads the ${loaded} Prose`;
});

const describeFailure = (cause: Cause.Cause<unknown>): string => {
  const error = Cause.squash(cause);
  if (error instanceof EvalError) return `EvalError(${strRepr(error.message)})`;
  if (error instanceof Error) return `${error.name}(${strRepr(error.message)})`;
  return pyStr(String(error));
};

export const main = Effect.fn("runWriters")(function* (
  argv: ReadonlyArray<string>,
  env: Env,
) {
  const a = yield* parse(SPEC, argv);
  const work = workDir(stringArg(a, "work"), env);
  const label = stringArg(a, "label") ?? "";
  const tasks = (stringArg(a, "tasks") ?? "").split(",");
  const seats = (stringArg(a, "seats") ?? "").split(",");
  const missing = tasks.filter(
    (t) => !exists(joinPath(TASKS, t, "prompt.txt")),
  );
  if (missing.length > 0) {
    return yield* new SystemExit({
      message: `no such task: ${missing.join(", ")}`,
    });
  }
  yield* io(() => fs.mkdirSync(work, { recursive: true }));
  yield* writerVenv(work);
  const candidate = stringArg(a, "candidate");
  const plugin =
    candidate === undefined
      ? undefined
      : yield* buildCandidate(
          resolvePath(normPath(candidate)),
          joinPath(work, "plugins", label),
        );
  const first = new Map<Host, string>();
  for (const seat of [...seats].reverse()) first.set(host(seat), seat);
  for (const seat of first.values()) {
    yield* write(`${yield* probe(work, label, seat, plugin, env)}\n`);
  }
  const usageFile = claudeJson(env.home);
  const before = first.has("claude")
    ? yield* usageSnapshot(usageFile)
    : undefined;
  const results: Array<string> = [];
  const started: Array<string> = [];
  const parallel = a.get("parallel");
  const workers = typeof parallel === "bigint" ? Number(parallel) : 3;
  const pool = Effect.gen(function* () {
    if (workers <= 0) {
      return yield* new EvalError({
        message: "max_workers must be greater than 0",
      });
    }
    const jobs = tasks.flatMap((t) => seats.map((s) => [t, s] as const));
    yield* Effect.forEach(
      jobs,
      ([t, s]) =>
        runOne(work, label, t, s, plugin, started, env).pipe(
          Effect.catchCause((cause) =>
            Effect.succeed(`failed: ${describeFailure(cause)}`),
          ),
          Effect.flatMap((line) =>
            Effect.gen(function* () {
              results.push(line);
              yield* write(`${line}\n`);
            }),
          ),
        ),
      { concurrency: workers, discard: true },
    );
  });
  const outcome = yield* Effect.exit(pool);
  if (before !== undefined) {
    const calls = new Counter();
    for (const out of started) {
      const stream = joinPath(out, "stream.jsonl");
      if (exists(stream)) calls.merge(yield* io(() => skillCalls(stream)));
    }
    const changed = yield* restoreUsage(before, calls.items(), usageFile);
    if (changed.length > 0) {
      yield* write(
        `took the writers' calls back off Claude's usage counts for ${changed.join(", ")}\n`,
      );
    }
  }
  const done = stringArg(a, "done");
  if (done !== undefined) {
    yield* io(() =>
      fs.writeFileSync(normPath(done), `${results.join("\n")}\n`),
    );
  }
  if (Exit.isFailure(outcome)) return yield* Effect.failCause(outcome.cause);
  return 0;
});

if (import.meta.main) await runCli(SPEC.prog, main);
