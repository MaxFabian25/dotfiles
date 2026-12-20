#!/usr/bin/env bun
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { Console, Effect, Match, Schema } from "effect";

const ROOT = path.resolve(import.meta.dir, "..");
const EFFECT_TSGO_BIN = path.join(ROOT, "node_modules", ".bin", "effect-tsgo");

class FaultCheckError extends Schema.TaggedError<
  FaultCheckError,
  { readonly brand: unique symbol }
>()("FaultCheckError", {
  message: Schema.String,
}) {}

interface PlantCase {
  readonly id: string;
  readonly kind: "lint" | "tsgo";
  readonly targetFile: string;
  readonly find: string;
  readonly replace: string;
  readonly expected: string;
}

const PLANTS: ReadonlyArray<PlantCase> = [
  {
    id: "floating-effect-in-cli",
    kind: "lint",
    targetFile: "packages/cli/src/index.ts",
    find: "yield* Console.log(info.canonical);",
    replace: "Console.log(info.canonical);",
    expected: "floating-effect",
  },
  {
    id: "bare-disable-comment",
    kind: "lint",
    targetFile: "packages/core/src/index.ts",
    find: "export const TargetOs = Schema.Literals",
    replace:
      "// oxlint-disable-next-line eqeqeq\nexport const TargetOs = Schema.Literals",
    expected: "require-disable-comment-reason",
  },
  {
    id: "raw-process-env-in-effect",
    kind: "lint",
    targetFile: "packages/core/src/index.ts",
    find: 'const hasher = new Bun.CryptoHasher("sha256");',
    replace:
      'const _env = process.env["LEAKED"];\n    void _env;\n    const hasher = new Bun.CryptoHasher("sha256");',
    expected: "process-env-in-effect",
  },
  {
    id: "type-error-in-platform",
    kind: "tsgo",
    targetFile: "packages/platform/src/canonical-json.ts",
    find: "return a.length - b.length;",
    replace:
      'const bad: number = "not-a-number";\n  return bad + a.length - b.length;',
    expected: "TS2322",
  },
];

const runCmd = Effect.fn("runCmd")(function* (
  cmd: ReadonlyArray<string>,
  cwd: string,
) {
  return yield* Effect.tryPromise({
    try: async (signal) => {
      const proc = Bun.spawn([...cmd], { cwd, stdout: "pipe", stderr: "pipe" });
      const onAbort = () => {
        proc.kill();
      };
      signal.addEventListener("abort", onAbort, { once: true });
      try {
        const exitCode = await proc.exited;
        const stdout = await new Response(proc.stdout).text();
        const stderr = await new Response(proc.stderr).text();
        return { exitCode, output: `${stdout}\n${stderr}` };
      } finally {
        signal.removeEventListener("abort", onAbort);
      }
    },
    catch: (error) =>
      new FaultCheckError({
        message: error instanceof Error ? error.message : String(error),
      }),
  });
});

const copyTree = Effect.fn("copyTree")(function* () {
  return yield* Effect.uninterruptible(
    Effect.tryPromise({
      try: async () => {
        const tmp = await fs.mkdtemp(
          path.join(os.tmpdir(), "dotfiles-faults-"),
        );
        await fs.symlink(
          path.join(ROOT, "node_modules"),
          path.join(tmp, "node_modules"),
        );
        for (const item of [
          "packages/platform",
          "packages/core",
          "packages/cli",
          "packages/devtools",
          "scripts",
          "package.json",
          "tsconfig.json",
          "vite.config.ts",
          "vite.selected.config.ts",
          ".oxlintrc.json",
          "bunfig.toml",
        ]) {
          const dest = path.join(tmp, item);
          await fs.mkdir(path.dirname(dest), { recursive: true });
          await fs.cp(path.join(ROOT, item), dest, {
            recursive: true,
            filter: (src) => path.basename(src) !== "node_modules",
          });
        }
        return tmp;
      },
      catch: (error) =>
        new FaultCheckError({
          message: error instanceof Error ? error.message : String(error),
        }),
    }),
  );
});

const removeDir = (dir: string) =>
  Effect.uninterruptible(
    Effect.tryPromise({
      try: () => fs.rm(dir, { recursive: true, force: true }),
      catch: () => undefined,
    }),
  ).pipe(Effect.ignore);

const main = Effect.gen(function* () {
  const cleanResult = yield* Effect.acquireUseRelease(
    copyTree(),
    (cleanDir) =>
      Effect.gen(function* () {
        const cleanLint = yield* runCmd(
          [
            EFFECT_TSGO_BIN,
            "oxlint",
            "--type-aware",
            "packages/platform",
            "packages/core",
            "packages/cli",
            "packages/devtools",
          ],
          cleanDir,
        );
        if (cleanLint.exitCode !== 0) {
          yield* Console.error(`CLEAN LINT FAILED:\n${cleanLint.output}`);
          return 1;
        }
        const cleanTsgo = yield* runCmd(
          [EFFECT_TSGO_BIN, "tsc", "--noEmit"],
          cleanDir,
        );
        if (cleanTsgo.exitCode !== 0) {
          yield* Console.error(`CLEAN TSGO FAILED:\n${cleanTsgo.output}`);
          return 1;
        }
        return 0;
      }),
    (cleanDir) => removeDir(cleanDir),
  );
  if (cleanResult !== 0) {
    return cleanResult;
  }

  let caught = 0;
  const failures: Array<string> = [];

  for (const plant of PLANTS) {
    yield* Effect.acquireUseRelease(
      copyTree(),
      (dir) =>
        Effect.gen(function* () {
          const target = path.join(dir, plant.targetFile);
          const original = yield* Effect.tryPromise({
            try: (signal) => fs.readFile(target, { encoding: "utf8", signal }),
            catch: (error) =>
              new FaultCheckError({
                message: error instanceof Error ? error.message : String(error),
              }),
          });
          if (!original.includes(plant.find)) {
            failures.push(`${plant.id}: NOT APPLIED`);
            return;
          }
          const mutated = original.replace(plant.find, plant.replace);
          yield* Effect.tryPromise({
            try: (signal) =>
              fs.writeFile(target, mutated, { encoding: "utf8", signal }),
            catch: (error) =>
              new FaultCheckError({
                message: error instanceof Error ? error.message : String(error),
              }),
          });
          const cmd = Match.value(plant.kind).pipe(
            Match.when("lint", () => [
              EFFECT_TSGO_BIN,
              "oxlint",
              "--type-aware",
              plant.targetFile,
            ]),
            Match.when("tsgo", () => [EFFECT_TSGO_BIN, "tsc", "--noEmit"]),
            Match.exhaustive,
          );
          const res = yield* runCmd(cmd, dir);
          if (res.exitCode !== 0 && res.output.includes(plant.expected)) {
            caught += 1;
          } else {
            failures.push(
              `${plant.id}: MISSED (exit=${String(res.exitCode)})\n${res.output.slice(0, 300)}`,
            );
          }
        }),
      (dir) => removeDir(dir),
    );
  }

  if (failures.length > 0) {
    yield* Console.error(
      `Planted faults missed (${String(caught)}/${String(PLANTS.length)}):\n${failures.join("\n")}`,
    );
    return 1;
  }

  yield* Console.log(
    `PASS: clean copy green; ${String(caught)}/${String(PLANTS.length)} planted faults caught.`,
  );
  return 0;
});

process.exitCode = await Effect.runPromise(main);
