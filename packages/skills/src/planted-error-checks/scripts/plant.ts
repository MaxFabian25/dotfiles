import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  Context,
  Duration,
  Effect,
  Layer,
  Option,
  Result,
  Schema,
} from "effect";
import { runScript, splitLines, Stdio } from "../../lib/cli.ts";

export const USAGE = `Plant one defect at a time in a copy of a source file and run its test file on each copy.

Usage: bun --no-env-file --config=/dev/null plant.mjs [--keep-git] [--lint-control=RULE] SOURCE TEST PLANTS_JSON [ROOT] [-- TEST_ARGUMENT...]

On native Windows, use --config=NUL.

PLANTS_JSON holds a list of [label, old, new] or [label, old, new, file]: each plant replaces the one place where \`old\`
occurs in SOURCE (or in \`file\`, a path relative to ROOT) with \`new\`. ROOT is snapshotted once and cloned into an
isolated copy for each run (using copy-on-write where supported, falling back to a full copy); it must hold SOURCE,
TEST, every planted \`file\` and every file TEST reads, and defaults to SOURCE's folder. Symlinks that escape ROOT or
the copy are rejected. Each copy leaves out every \`__pycache__\`, \`.venv\` and \`.git\` in ROOT, so a TEST that
runs git in its copy fails there. With --keep-git the copies keep \`.git\`; a ROOT whose \`.git\` is a file, as in a
linked worktree, then stops the run, because its copies would share the original's index and branches.
TEST runs from its own folder in the copy: a \`.py\` file as \`python3 -I -B TEST\` (\`python\` on Windows), a
\`*.test.*\` or \`*.spec.*\` file as \`bun --no-env-file test ./TEST\`, and any other file as \`bun --no-env-file TEST\`.
So it must find SOURCE by a path relative to itself. It sets NO_COLOR and removes FORCE_COLOR and PYTHON_COLORS so
headings stay plain. Everything after \`--\` is passed to TEST as its arguments. In each of them, \`{fresh}\` becomes
the path of a folder that does not exist yet, a new one for each run, for a TEST that writes its results to a folder
it must create itself. The folder goes when its run ends.

An empty Bun or unittest selection stops the run. For a linter, use --lint-control=RULE.
Include one extra plant labelled RULE. It must cause TEST to exit 1 and print exactly
"FAIL  RULE  PATH" for that violation, where PATH is SOURCE relative to TEST's folder
with forward slashes. The control is checked before scoring and excluded from the score.
Lint runs put ROOT under a visible name in each isolated copy, preserving relative paths.

TEST runs at low priority where the system allows it. On stderr, the script warns at start when the machine's
1-minute load is above its number of CPUs, and once the unchanged copy has passed it gives that run's wall and CPU
time multiplied by the number of plants, an estimate of the whole run. The run goes on either way.

Prints CAUGHT, CRASHED, MISSED, TIMED OUT or NOT APPLIED for each plant, after the unchanged copy has passed. A
CAUGHT line names the tests that failed. In a run that holds unittest's \`Ran N tests\` line, those are its
\`FAIL: name\` and \`ERROR: name\` headings. In a run that holds bun test's \`Ran N tests across\` line, they are its
\`(fail) name\` lines. In any other run, they are the lines that a TEST of its own making prints as \`FAIL\`, two
spaces and the check's name, which ends at the next two spaces. Check that those are the tests of the planted
behaviour. A run that fails but names no failed test, as a plant that breaks the import does, crashed the checker
before any test could fail: its CRASHED line gives the run's last line, and it counts as not caught.
Exits 0 when every plant was caught, 1 when one was not, and 2, with the reason on stderr, when the unchanged
copy fails or the arguments are wrong.
`;

const FAILED = /^(?:FAIL|ERROR): (\S+)/gm; // unittest's heading of a failed test
const RAN = /^Ran \d+ tests? in /m; // unittest's last line but one, which only its runs hold
const BUN_FAILED = /^\(fail\) (.+?)(?: \[\d+(?:\.\d+)?m?s\])?$/gm; // bun test's line for a failed test
const BUN_RAN = /^Ran \d+ tests? across /m; // bun test's summary line
const baselineOutcome = ({ output, status }: RunResult) => {
  const passed = Option.contains(status, 0);
  if (/^Ran 0 tests? in /m.test(output)) {
    // Python 3.12 exits 5 for both empty selections and setUpClass errors.
    if (/^FAILED\b/m.test(output)) return "failed";
    return passed || Option.contains(status, 5) ? "empty" : "failed";
  }
  if (/^error: regex .* matched 0 tests\. Searched /m.test(output)) {
    return passed || Option.contains(status, 1) ? "empty" : "failed";
  }
  if (!passed) return "failed";
  if (
    /^Ran 0 tests? across /m.test(output) ||
    (BUN_RAN.test(output) &&
      /^ *0 pass\r?$/m.test(output) &&
      /^ *0 fail\r?$/m.test(output))
  )
    return "empty";
  return "ready";
};
// A failed check of a TEST that prints its own lines, such as "FAIL  totals match  expected 3, got 4"
const FAILED_CHECK = /^FAIL {2}(\S.*?)(?: {2}|$)/gm;
const FRESH = "{fresh}"; // in a TEST argument, the path of a folder that does not exist yet
const TAIL = 40; // lines of a failed unchanged run that stderr shows
const NAMED = 3; // failed tests a CAUGHT line names
const KEEP_GIT = "--keep-git"; // before `--`, keeps .git in each copy
const LINT_CONTROL = "--lint-control=";
const LEFT_OUT = ["__pycache__", ".venv", ".git"]; // names each copy leaves out, .git unless KEEP_GIT

export class PlantError extends Schema.TaggedError<
  PlantError,
  { readonly brand: unique symbol }
>()("PlantError", { message: Schema.String }) {}

// What the script reads from the machine, so a test can stand in for a busy machine or a short limit.
export class Machine extends Context.Service<
  Machine,
  {
    readonly loadAverage: () => Option.Option<number>;
    readonly cpuCount: () => Option.Option<number>;
    readonly limitSeconds: number;
    readonly environment: Readonly<Record<string, string | undefined>>;
  }
>()(
  "agent-dotfiles/packages/skills/src/planted-error-checks/scripts/plant/Machine",
) {
  static readonly layer = Layer.sync(Machine, () =>
    Machine.of({
      // Windows reports a load of 0, which is never above the CPU count, as Python's missing getloadavg was.
      loadAverage: () =>
        process.platform === "win32"
          ? Option.none()
          : Option.fromNullishOr(os.loadavg()[0]),
      cpuCount: () => {
        const count = os.availableParallelism();
        return count > 0 ? Option.some(count) : Option.none();
      },
      limitSeconds: 1800,
      environment: { ...process.env },
    }),
  );
}

// Python's format(x, '.1f'): the nearest one-decimal number, with an exact tie going to the even digit.
export const fixed1 = (x: number) => {
  const quarters = x * 4; // exact, so an odd whole number of quarters is an exact tie at one decimal
  if (Number.isInteger(quarters) && Math.abs(quarters % 2) === 1) {
    const down = Math.floor(x * 10);
    return ((down % 2 === 0 ? down : down + 1) / 10).toFixed(1);
  }
  return x.toFixed(1);
};

const round1 = (x: number) => Number(fixed1(x));

// The unchanged run's wall and CPU seconds, none where unknown, scaled to the count of plants that apply out of
// the listed ones. Each figure is rounded before it is multiplied, so the printed sums add up.
export const estimate = (
  wallSeconds: number,
  cpuSeconds: Option.Option<number>,
  count: number,
  listed: number,
) => {
  const wall = round1(wallSeconds);
  const cpu = Option.map(cpuSeconds, round1);
  return (
    `The unchanged copy took ${fixed1(wall)} s, so ${String(count)} plants should take about ${fixed1(wall * count)} s` +
    (listed > count ? ` (${String(listed - count)} more will not apply)` : "") +
    Option.match(cpu, {
      onNone: () => ". This system counts no CPU time of child processes.",
      onSome: (seconds) =>
        `. It used ${fixed1(seconds)} CPU seconds, so they should use about ${fixed1(seconds * count)}.`,
    })
  );
};

// A warning when the 1-minute load is above the number of CPUs, or none, also when either cannot be read.
export const overload = (
  load: Option.Option<number>,
  cpus: Option.Option<number>,
) =>
  Option.flatMap(Option.all([load, cpus]), ([value, count]) =>
    value <= count
      ? Option.none()
      : Option.some(
          `The 1-minute load is ${fixed1(value)} on ${String(count)} CPUs, so each plant runs slowly and slows the other work here. ` +
            "Run this on the Omarchy laptop with omarchy-run instead, or under nice -n 19 with fewer workers beside it.",
        ),
  );

const count = (text: string, part: string) =>
  part === "" ? text.length + 1 : text.split(part).length - 1;

const applies = (original: string, old: string, replacement: string) =>
  count(original, old) === 1 && old !== replacement;

const unique = (names: ReadonlyArray<string>) => [...new Set(names)];

// The line for a failed run: CAUGHT with the tests it names, or CRASHED with its last line when it names none.
export const outcome = (label: string, output: string) => {
  const pattern = RAN.test(output)
    ? FAILED
    : BUN_RAN.test(output)
      ? BUN_FAILED
      : FAILED_CHECK;
  const names = unique(
    [...output.matchAll(pattern)].map((match) => match[1] ?? ""),
  );
  if (names.length === 0) {
    const last = splitLines(output.trim()).at(-1) ?? "no output";
    return `CRASHED ${label}: no test failed, the run ended with: ${last.trim()}`;
  }
  const more =
    names.length > NAMED ? ` and ${String(names.length - NAMED)} more` : "";
  return `CAUGHT ${label}: ${names.slice(0, NAMED).join(", ")}${more} failed`;
};

const message = (error: unknown) =>
  error instanceof Error ? error.message : String(error);

export interface PlantEntry {
  readonly label: string;
  readonly old: string;
  readonly replacement: string;
  readonly file: Option.Option<string>;
}

const PlantTuple = Schema.Union([
  Schema.Tuple([Schema.String, Schema.String, Schema.String]),
  Schema.Tuple([Schema.String, Schema.String, Schema.String, Schema.String]),
]);

// The plants in a JSON file, or the reason it holds none.
export const load = (file: string) =>
  Effect.gen(function* () {
    const text = yield* Effect.try({
      try: () => fs.readFileSync(file, "utf8"),
      catch: (error) =>
        new PlantError({ message: `${file}: ${message(error)}` }),
    });
    const parsed = yield* Effect.try({
      try: (): unknown => JSON.parse(text),
      catch: (error) =>
        new PlantError({ message: `${file}: ${message(error)}` }),
    });
    const decoded = yield* Schema.decodeUnknownEffect(
      Schema.NonEmptyArray(PlantTuple),
    )(parsed, { onExcessProperty: "error" }).pipe(
      Effect.mapError(
        () =>
          new PlantError({
            message: `${file} must hold a list of at least one [label, old, new] or [label, old, new, file], each of strings`,
          }),
      ),
    );
    return decoded.map((tuple): PlantEntry =>
      tuple.length === 4
        ? {
            label: tuple[0],
            old: tuple[1],
            replacement: tuple[2],
            file: Option.some(tuple[3]),
          }
        : {
            label: tuple[0],
            old: tuple[1],
            replacement: tuple[2],
            file: Option.none(),
          },
    );
  });

const isAbsoluteAny = (file: string) =>
  file.length === 0 || path.isAbsolute(file) || path.win32.isAbsolute(file);

const validateLink = (linkPath: string, realRoot: string) => {
  const linkTarget = fs.readlinkSync(linkPath);
  if (isAbsoluteAny(linkTarget)) {
    throw new Error(`escaping symlink ${linkPath} -> ${linkTarget}`);
  }
  const logicalTarget = path.resolve(path.dirname(linkPath), linkTarget);
  if (!isUnder(logicalTarget, realRoot)) {
    throw new Error(`escaping symlink ${linkPath} -> ${linkTarget}`);
  }
  if (fs.existsSync(linkPath)) {
    const realTarget = fs.realpathSync(linkPath);
    if (!isUnder(realTarget, realRoot)) {
      throw new Error(`escaping symlink ${linkPath} -> ${linkTarget}`);
    }
  }
  return linkTarget;
};

const copyFileCow = (from: string, to: string) => {
  try {
    fs.copyFileSync(from, to, fs.constants.COPYFILE_FICLONE);
  } catch {
    fs.copyFileSync(from, to);
  }
};

// Copies a folder as shutil.copytree(symlinks=True) did, leaving out every entry with a name in leftOut,
// rejecting symlinks that escape realRoot, and refusing a named pipe or device instead of reading it forever.
const copyTree = (
  from: string,
  to: string,
  leftOut: ReadonlySet<string>,
  realRoot: string,
) => {
  fs.mkdirSync(to, { recursive: true });
  for (const entry of fs.readdirSync(from, { withFileTypes: true })) {
    if (leftOut.has(entry.name)) {
      continue;
    }
    const source = path.join(from, entry.name);
    const target = path.join(to, entry.name);
    if (entry.isSymbolicLink()) {
      const linkTarget = validateLink(source, realRoot);
      fs.symlinkSync(linkTarget, target);
    } else if (entry.isDirectory()) {
      copyTree(source, target, leftOut, realRoot);
    } else if (entry.isFile()) {
      copyFileCow(source, target);
    } else {
      throw new Error(
        `\`${source}\` is a ${entry.isFIFO() ? "named pipe" : "special file"}`,
      );
    }
  }
};

export interface CowState {
  supported: boolean;
}

// Clones an already-validated snapshot into an independent copy, using copy-on-write where supported and
// falling back to a full copy when the filesystem or platform does not support reflinks.
export const cloneSnapshot = (
  snapshot: string,
  to: string,
  cowState: CowState,
): "cow" | "copy" => {
  if (
    cowState.supported &&
    (process.platform === "darwin" || process.platform === "linux")
  ) {
    const args =
      process.platform === "darwin"
        ? ["cp", "-cR", snapshot, to]
        : ["cp", "-a", "--reflink=always", snapshot, to];
    const cloned = Bun.spawnSync(args, {
      stdout: "ignore",
      stderr: "ignore",
    });
    if (cloned.exitCode === 0) {
      return "cow";
    }
    fs.rmSync(to, { recursive: true, force: true });
    cowState.supported = false;
  }
  const realSnapshot = fs.realpathSync(snapshot);
  copyTree(realSnapshot, to, new Set(), realSnapshot);
  return "copy";
};

const writePlantedFile = (copy: string, relPath: string, text: string) => {
  const copyReal = fs.realpathSync(copy);
  const target = path.resolve(copyReal, relPath);
  if (!isUnder(target, copyReal) || target === copyReal) {
    throw new Error(`planted file escapes copy: ${relPath}`);
  }
  const stat = fs.lstatSync(target);
  if (stat.isSymbolicLink()) {
    validateLink(target, copyReal);
  }
  const targetReal = fs.realpathSync(target);
  if (!isUnder(targetReal, copyReal) || targetReal === copyReal) {
    throw new Error(`planted file resolves outside copy: ${relPath}`);
  }
  fs.writeFileSync(targetReal, text);
};

const isTestRunnerFile = (name: string) => /\.(?:test|spec)\.[^.]+$/.test(name);

// The command that runs TEST, by its kind.
const command = (test: string, testArguments: ReadonlyArray<string>) => {
  const name = path.basename(test);
  if (name.endsWith(".py")) {
    const python =
      process.platform === "win32"
        ? (Bun.which("python") ?? Bun.which("python3"))
        : (Bun.which("python3") ?? Bun.which("python"));
    if (python === null) {
      throw new Error("no python3 or python on PATH runs the test");
    }
    return [python, "-I", "-B", name, ...testArguments];
  }
  return isTestRunnerFile(name)
    ? [process.execPath, "--no-env-file", "test", `./${name}`, ...testArguments]
    : [process.execPath, "--no-env-file", name, ...testArguments];
};

interface RunResult {
  // The exit status, negative for a signal as Python gives it, or none when the run passed the limit.
  readonly status: Option.Option<number>;
  readonly output: string;
  readonly cpuSeconds: Option.Option<number>;
}

interface Mutation {
  readonly relPath: string;
  readonly text: string;
}

// The exit status and output of TEST in a fresh copy cloned from snapshot, optionally mutating one file inside the
// copy. TEST gets the arguments, with FRESH as a path beside the copy that holds nothing yet.
const run = (
  snapshot: string,
  cowState: CowState,
  root: string,
  test: string,
  mutation: Option.Option<Mutation>,
  testArguments: ReadonlyArray<string>,
  copyName: string,
) =>
  Effect.gen(function* () {
    const machine = yield* Machine;
    const folder = yield* Effect.acquireRelease(
      Effect.try({
        try: () => fs.mkdtempSync(path.join(os.tmpdir(), "plant-")),
        catch: (error) => new PlantError({ message: message(error) }),
      }),
      (made) =>
        Effect.sync(() => {
          fs.rmSync(made, { recursive: true, force: true });
        }),
    );
    const copy = path.join(folder, copyName);
    const fresh = path.join(folder, `${copyName}.fresh`);
    const outputFile = path.join(folder, "output");
    const environment: Record<string, string | undefined> = {
      ...machine.environment,
      NO_COLOR: "1",
    };
    delete environment["FORCE_COLOR"];
    delete environment["PYTHON_COLORS"];
    const started = yield* Effect.try({
      try: () => {
        cloneSnapshot(snapshot, copy, cowState);
        if (Option.isSome(mutation)) {
          writePlantedFile(copy, mutation.value.relPath, mutation.value.text);
        }
        const passed = testArguments.map((argument) =>
          argument.replaceAll(FRESH, fresh),
        );
        // One file takes both streams, so the output keeps the order TEST wrote it in.
        const fd = fs.openSync(outputFile, "w");
        try {
          return Bun.spawn(command(test, passed), {
            cwd: path.join(copy, path.relative(root, path.dirname(test))),
            env: environment,
            stdin: "inherit",
            stdout: fd,
            stderr: fd,
          });
        } finally {
          fs.closeSync(fd);
        }
      },
      catch: (error) => new PlantError({ message: message(error) }),
    });
    const finished = yield* Effect.promise(() => started.exited).pipe(
      Effect.timeoutOption(Duration.seconds(machine.limitSeconds)),
    );
    if (Option.isNone(finished)) {
      started.kill("SIGKILL");
      yield* Effect.promise(() => started.exited);
    }
    const exitCode = Option.getOrElse(finished, () => 1);
    const usage = started.resourceUsage();
    const cpuSeconds = Option.map(
      Option.fromNullishOr(usage),
      (used) => (Number(used.cpuTime.user) + Number(used.cpuTime.system)) / 1e6,
    );
    if (Option.isNone(finished)) {
      return {
        status: Option.none(),
        output: `ran past ${String(machine.limitSeconds)} s`,
        cpuSeconds,
      } satisfies RunResult;
    }
    const signal = started.signalCode;
    const status =
      signal === null
        ? exitCode
        : -(typeof signal === "number" ? signal : os.constants.signals[signal]);
    return {
      status: Option.some(status),
      output: new TextDecoder().decode(fs.readFileSync(outputFile)),
      cpuSeconds,
    } satisfies RunResult;
  }).pipe(Effect.scoped);

const isUnder = (file: string, root: string) =>
  file === root ||
  file.startsWith(root.endsWith(path.sep) ? root : root + path.sep);

const isFile = (file: string) => {
  try {
    return fs.statSync(file).isFile();
  } catch {
    return false;
  }
};

const resolved = (file: string) => {
  try {
    return fs.realpathSync(file);
  } catch {
    return path.resolve(file);
  }
};

// Drops the script's own priority ten steps, as os.nice(10) did, so that each TEST it starts inherits it. On
// Windows that is the below-normal priority class.
const lowerPriority = () => {
  try {
    if (process.platform === "win32") {
      os.setPriority(os.constants.priority.PRIORITY_BELOW_NORMAL);
    } else {
      os.setPriority(Math.min(19, os.getPriority() + 10));
    }
  } catch {
    // A system that refuses the change runs TEST at the caller's priority, as Python did without os.nice.
  }
};

export const main = (argv: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    const stdio = yield* Stdio;
    const machine = yield* Machine;
    const split = argv.indexOf("--");
    const before = split === -1 ? argv : argv.slice(0, split);
    const testArguments = split === -1 ? [] : argv.slice(split + 1);
    const keepGit = before.includes(KEEP_GIT);
    const flags = before.filter((argument) =>
      argument.startsWith(LINT_CONTROL),
    );
    const rule = flags[0]?.slice(LINT_CONTROL.length);
    const positional = before.filter(
      (argument) => argument !== KEEP_GIT && !argument.startsWith(LINT_CONTROL),
    );
    const leftOut = new Set(
      LEFT_OUT.filter((name) => !(keepGit && name === ".git")),
    );
    if (
      (positional.length !== 3 && positional.length !== 4) ||
      flags.length > 1 ||
      (rule !== undefined && !/^\S+$/.test(rule))
    ) {
      yield* stdio.err(`${USAGE}\n`);
      return 2;
    }
    const [
      sourceArgument = "",
      testArgument = "",
      plantsFile = "",
      rootArgument,
    ] = positional;
    const source = resolved(sourceArgument);
    const test = resolved(testArgument);
    const root =
      rootArgument === undefined
        ? path.dirname(source)
        : resolved(rootArgument);
    for (const file of [source, test]) {
      if (!isFile(file) || !isUnder(file, root)) {
        yield* stdio.err(`${file} is no file under ${root}\n`);
        return 2;
      }
    }
    if (keepGit && isFile(path.join(root, ".git"))) {
      yield* stdio.err(
        `${path.join(root, ".git")} is a file, as in a linked worktree, so each copy would share its index and branches. ` +
          "Give a ROOT whose .git is a folder, such as a clone.\n",
      );
      return 2;
    }
    const plants = yield* Effect.result(load(plantsFile));
    if (Result.isFailure(plants)) {
      yield* stdio.err(`${plants.failure.message}\n`);
      return 2;
    }
    const copyName = rule === undefined ? path.basename(root) : "project";
    const resolvedPlants: Array<PlantEntry & { readonly targetFile: string }> =
      [];
    for (const plant of plants.success) {
      if (Option.isNone(plant.file)) {
        resolvedPlants.push({ ...plant, targetFile: source });
        continue;
      }
      const rel = plant.file.value;
      if (isAbsoluteAny(rel)) {
        yield* stdio.err(`${rel} must be a root-relative path under ${root}\n`);
        return 2;
      }
      const candidate = path.resolve(root, rel);
      if (!isUnder(candidate, root) || candidate === root) {
        yield* stdio.err(`${rel} escapes ${root}\n`);
        return 2;
      }
      if (!isFile(candidate)) {
        yield* stdio.err(`${candidate} is no file under ${root}\n`);
        return 2;
      }
      const real = resolved(candidate);
      if (!isUnder(real, root) || real === root) {
        yield* stdio.err(`${rel} resolves outside ${root}\n`);
        return 2;
      }
      resolvedPlants.push({ ...plant, targetFile: real });
    }
    lowerPriority();
    const warning = overload(machine.loadAverage(), machine.cpuCount());
    if (Option.isSome(warning)) {
      yield* stdio.err(`${warning.value}\n`);
    }
    const cowState: CowState = { supported: true };
    return yield* Effect.gen(function* () {
      const snapshotFolder = yield* Effect.acquireRelease(
        Effect.try({
          try: () => fs.mkdtempSync(path.join(os.tmpdir(), "plant-snapshot-")),
          catch: (error) => new PlantError({ message: message(error) }),
        }),
        (made) =>
          Effect.sync(() => {
            fs.rmSync(made, { recursive: true, force: true });
          }),
      );
      const snapshot = path.join(snapshotFolder, "root");
      const runCopy = (mutation: Option.Option<Mutation>) =>
        run(snapshot, cowState, root, test, mutation, testArguments, copyName);
      const originals = new Map<string, string>();
      const targetFiles = unique([
        source,
        ...resolvedPlants.map((plant) => plant.targetFile),
      ]);
      for (const targetFile of targetFiles) {
        const bytes = yield* Effect.try({
          try: () => fs.readFileSync(targetFile),
          catch: (error) => new PlantError({ message: message(error) }),
        });
        const decoded = yield* Effect.try({
          try: () => new TextDecoder("utf-8", { fatal: true }).decode(bytes),
          catch: () =>
            new PlantError({
              message:
                "'utf-8' codec can't decode the file, which is not UTF-8",
            }),
        });
        originals.set(targetFile, decoded);
      }
      yield* Effect.try({
        try: () => copyTree(root, snapshot, leftOut, root),
        catch: (error) => new PlantError({ message: message(error) }),
      });
      const began = performance.now();
      const unchanged = yield* Effect.result(runCopy(Option.none()));
      const wall = (performance.now() - began) / 1000;
      if (Result.isFailure(unchanged)) {
        yield* stdio.err(
          `no copy of ${root} could run with ${source}: ${unchanged.failure.message}\n`,
        );
        return 2;
      }
      const result = unchanged.success;
      const baseline = baselineOutcome(result);
      if (baseline === "empty") {
        yield* stdio.err("No tests ran: check the filter and ignored paths.\n");
        return 2;
      }
      if (baseline === "failed") {
        const detail = Option.match(result.status, {
          onNone: () => result.output,
          onSome: (status) =>
            `exited ${String(status)} and ended with:\n${splitLines(result.output).slice(-TAIL).join("\n")}`,
        });
        yield* stdio.err(
          `the unchanged copy fails, so a failing plant would prove nothing. Its run ${detail}\n`,
        );
        return 2;
      }
      const scored = resolvedPlants.filter((plant) => plant.label !== rule);
      const relativeTarget = (file: string) =>
        path.relative(path.dirname(test), file).split(path.sep).join("/");
      if (rule !== undefined) {
        const control = resolvedPlants.find((plant) => plant.label === rule);
        const controlOriginal =
          control !== undefined ? originals.get(control.targetFile) : undefined;
        if (
          !control ||
          controlOriginal === undefined ||
          scored.length === 0 ||
          scored.length + 1 !== resolvedPlants.length ||
          !applies(controlOriginal, control.old, control.replacement)
        ) {
          yield* stdio.err(
            `Provide one applicable lint control labelled ${rule} and at least one other plant.\n`,
          );
          return 2;
        }
        const controlTarget = relativeTarget(control.targetFile);
        const diagnostic = `FAIL  ${rule}  ${controlTarget}`;
        const probe = yield* Effect.result(
          runCopy(
            Option.some({
              relPath: path.relative(root, control.targetFile),
              text: controlOriginal.replace(
                control.old,
                () => control.replacement,
              ),
            }),
          ),
        );
        if (
          Result.isFailure(probe) ||
          !Option.contains(probe.success.status, 1) ||
          !splitLines(probe.success.output).includes(diagnostic) ||
          splitLines(result.output).includes(diagnostic)
        ) {
          const detail = Result.isFailure(probe)
            ? probe.failure.message
            : splitLines(probe.success.output).slice(-TAIL).join("\n");
          yield* stdio.err(
            `Lint control failed: expected exit 1 and a new "${diagnostic}". Check ignored paths and the checker.\n${detail}\n`,
          );
          return 2;
        }
        yield* stdio.err(
          `Verified lint control: ${rule} on ${controlTarget}.\n`,
        );
      }
      const applying = scored.filter((plant) =>
        applies(
          originals.get(plant.targetFile) ?? "",
          plant.old,
          plant.replacement,
        ),
      ).length;
      yield* stdio.err(
        `${estimate(wall, result.cpuSeconds, applying, scored.length)}\n`,
      );
      let caught = 0;
      for (const plant of scored) {
        const { label, old, replacement, targetFile } = plant;
        const original = originals.get(targetFile) ?? "";
        if (!applies(original, old, replacement)) {
          yield* stdio.out(
            `NOT APPLIED ${label}: the text to replace occurs ${String(count(original, old))} times` +
              (old === replacement ? " and the plant changes nothing" : "") +
              "\n",
          );
          continue;
        }
        const planted = yield* Effect.result(
          runCopy(
            Option.some({
              relPath: path.relative(root, targetFile),
              text: original.replace(old, () => replacement),
            }),
          ),
        );
        if (Result.isFailure(planted)) {
          yield* stdio.out(
            `CRASHED ${label}: no test failed, the run ended with: ${planted.failure.message}\n`,
          );
          continue;
        }
        const { status, output } = planted.success;
        if (Option.isNone(status)) {
          yield* stdio.out(
            `TIMED OUT ${label}: the test ${output}, which shows no test of it\n`,
          );
        } else if (status.value === 0) {
          yield* stdio.out(`MISSED ${label}\n`);
        } else {
          let evidence = output;
          if (rule !== undefined) {
            const target = relativeTarget(targetFile);
            const diagnostics = splitLines(output).filter((line) => {
              const match = /^FAIL  (\S+)  (.+)$/.exec(line);
              return match?.[2] === target;
            });
            if (status.value !== 1 || !diagnostics.length) {
              const last = splitLines(output.trim()).at(-1) || "no output";
              yield* stdio.out(
                `CRASHED ${label}: expected exit 1 and a diagnostic on ${target}, got exit ${String(status.value)}: ${last}\n`,
              );
              continue;
            }
            evidence = diagnostics.join("\n");
          }
          const line = outcome(label, evidence);
          caught += line.startsWith("CAUGHT ") ? 1 : 0;
          yield* stdio.out(`${line}\n`);
        }
      }
      yield* stdio.out(
        `${String(caught)} of ${String(scored.length)} plants caught\n`,
      );
      return caught === scored.length ? 0 : 1;
    }).pipe(
      Effect.scoped,
      Effect.catchTag("PlantError", (error) =>
        stdio
          .err(
            `no copy of ${root} could run with ${source}: ${error.message}\n`,
          )
          .pipe(Effect.as(2)),
      ),
    );
  });

if (import.meta.main) {
  runScript(main(process.argv.slice(2)).pipe(Effect.provide(Machine.layer)));
}
