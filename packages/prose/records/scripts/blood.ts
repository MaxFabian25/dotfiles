/**
 * Runs the pinned Blood compiler, such as `bun run blood guide`.
 *
 * The first run downloads two archives into a cache folder outside the checkout: Blood, and Zig for the Clang and
 * wasm-ld that Blood calls. So neither a computer nor a CI runner has to install LLVM.
 */
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import { homedir } from "node:os";
import * as path from "node:path";
import { Console, Effect, Schema } from "effect";
import { FetchHttpClient, HttpClient } from "effect/http";

const BLOOD = "0.0.25";
const ZIG = "0.17.1";

interface Archive {
  readonly folder: string;
  readonly url: string;
  readonly sha256: string;
  readonly stripComponents: 0 | 1;
}

const blood = (target: string, sha256: string): Archive => ({
  folder: `blood-${BLOOD}`,
  url: `https://github.com/anomalyco/blood/releases/download/v${BLOOD}/blood-${BLOOD}-${target}.tar.gz`,
  sha256,
  stripComponents: 0,
});
const zig = (target: string, sha256: string): Archive => ({
  folder: `zig-${ZIG}`,
  url: `https://ziglang.org/download/${ZIG}/zig-${target}-${ZIG}.tar.xz`,
  sha256,
  stripComponents: 1,
});

interface Machine {
  readonly blood: Archive;
  readonly zig: Archive;
  /**
   * For Linux. Zig can take a glibc system for musl, and then the program asks for a loader that the system lacks. With
   * a target, Zig's Clang would call the system's GNU ld. That links with Blood 0.0.25 too, but the wrapper names Zig's
   * LLD, so that every computer links with the same version.
   */
  readonly target?: string;
}

/** The checksums are the ones that each project publishes beside its archives. */
const MACHINES: Readonly<Record<string, Machine>> = {
  "linux-x64": {
    blood: blood(
      "linux-x86_64",
      "0c5e90877eda2a174500dbe02f37b35b0c5e771a7e60919b3eb42cb517fd7e84",
    ),
    zig: zig(
      "x86_64-linux",
      "3581863e3cbcfd0fce0efc682ce7e9e93da96668a977791d356a26d2a7e9b17a",
    ),
    target: "x86_64-linux-gnu",
  },
  "linux-arm64": {
    blood: blood(
      "linux-arm64",
      "68a0dd09f4386ee8a39c4120857e015fc94afa1830ca98341bb7a0fb294b2249",
    ),
    zig: zig(
      "aarch64-linux",
      "a1546d5646eb184437918d6635ca6b762a0e889eac09cef720ee7a1ed3fe7795",
    ),
    target: "aarch64-linux-gnu",
  },
  "darwin-arm64": {
    blood: blood(
      "macos-arm64",
      "d480f13c805a11a829297fd5dcc9cb0cef71fbcbbacae87725dd3edaabdbe566",
    ),
    zig: zig(
      "aarch64-macos",
      "75f1bc7a1e9852f17ec9a0c1895f767c4ec56d46bc8a834920eece1d0359dd8d",
    ),
  },
};

export class ToolchainError extends Schema.TaggedError<
  ToolchainError,
  { readonly brand: unique symbol }
>()("ToolchainError", {
  message: Schema.String,
}) {}

const problem = (cause: unknown) =>
  new ToolchainError({
    message: cause instanceof Error ? cause.message : String(cause),
  });

const ROOT = path.resolve(import.meta.dirname, "..");
const CACHE = path.join(
  [process.env["RUNNER_TOOL_CACHE"], process.env["XDG_CACHE_HOME"]].find(
    Boolean,
  ) ?? path.join(homedir(), ".cache"),
  "blood-toolchain",
);

/** Runs a command with this process's own output and fails unless it exits with 0. */
const run = (
  command: ReadonlyArray<string>,
  env: Readonly<Record<string, string>> = {},
) =>
  Effect.tryPromise({
    try: async (signal) => {
      const code = await Bun.spawn([...command], {
        cwd: ROOT,
        env: { ...process.env, ...env },
        signal,
        stdio: ["inherit", "inherit", "inherit"],
      }).exited;
      if (code !== 0)
        throw new Error(
          `${path.basename(command[0] ?? "")} exited with ${String(code)}`,
        );
    },
    catch: problem,
  });

/** Downloads, checks and unpacks an archive once. An interrupted try leaves no folder that looks complete. */
const install = Effect.fn("install")(function* (archive: Archive) {
  const folder = path.join(CACHE, archive.folder);
  if (fs.existsSync(folder)) return folder;
  fs.mkdirSync(CACHE, { recursive: true });
  const work = fs.mkdtempSync(`${folder}-`);
  yield* Effect.gen(function* () {
    yield* Console.error(`Downloading ${archive.url}`);
    const file = path.join(work, path.posix.basename(archive.url));
    const client = HttpClient.filterStatusOk(yield* HttpClient.HttpClient);
    const bytes = new Uint8Array(
      yield* client.get(archive.url).pipe(
        Effect.flatMap((answer) => answer.arrayBuffer),
        Effect.mapError(problem),
      ),
    );
    const found = createHash("sha256").update(bytes).digest("hex");
    if (found !== archive.sha256)
      return yield* new ToolchainError({
        message: `${archive.url} has the SHA-256 ${found}, not the pinned one`,
      });
    yield* Effect.try({
      try: () => {
        fs.writeFileSync(file, bytes);
      },
      catch: problem,
    });
    const unpacked = path.join(work, "unpacked");
    fs.mkdirSync(unpacked);
    yield* run([
      "tar",
      "-xf",
      file,
      "-C",
      unpacked,
      `--strip-components=${String(archive.stripComponents)}`,
    ]);
    yield* Effect.try({
      try: () => {
        fs.renameSync(unpacked, folder);
      },
      catch: problem,
    }).pipe(
      // Another run may have put the same archive there first.
      Effect.catch((error) =>
        fs.existsSync(folder) ? Effect.void : Effect.fail(error),
      ),
    );
  }).pipe(
    Effect.ensuring(
      Effect.sync(() => {
        fs.rmSync(work, { recursive: true, force: true });
      }),
    ),
  );
  return folder;
});

/**
 * Blood takes a path without arguments for each tool, so each one is a small program that calls Zig. Projects share this
 * folder and can need different arguments. The name holds a checksum of the content, so none overwrites another's.
 */
function zigTool(folder: string, tool: string, ...args: Array<string>) {
  const script = `#!/bin/sh\nexec "${path.join(folder, "zig")}" ${[tool, ...args].join(" ")} "$@"\n`;
  const sum = createHash("sha256").update(script).digest("hex").slice(0, 12);
  const file = path.join(folder, `blood-${tool}-${sum}`);
  if (!fs.existsSync(file) || fs.readFileSync(file, "utf8") !== script) {
    const draft = `${file}.${String(process.pid)}`;
    fs.writeFileSync(draft, script, { mode: 0o755 });
    fs.renameSync(draft, file);
  }
  return file;
}

/** Zig links a native program for a Mac with Apple's SDK and has to be told where that is. */
const macSdk = Effect.gen(function* () {
  if (process.platform !== "darwin") return {};
  const found = Bun.spawnSync(["xcrun", "--show-sdk-path"]);
  if (found.exitCode !== 0)
    return yield* new ToolchainError({
      message:
        "Apple's SDK is missing. Install the command line tools with `xcode-select --install`.",
    });
  return { SDKROOT: found.stdout.toString().trim() };
});

/** Installs the compiler. The result runs it in the project's folder and fails unless it exits with 0. */
export const toolchain = Effect.gen(function* () {
  const machine = MACHINES[`${process.platform}-${process.arch}`];
  if (machine === undefined)
    return yield* new ToolchainError({
      message: `Blood ${BLOOD} has no compiler for ${process.platform} on ${process.arch}. It runs on Linux and on Macs with Apple silicon.`,
    });
  const [compiler, linker] = yield* Effect.all(
    [install(machine.blood), install(machine.zig)],
    { concurrency: 2 },
  ).pipe(Effect.provide(FetchHttpClient.layer));
  const forLinux =
    machine.target === undefined
      ? []
      : [
          `--target=${machine.target}`,
          `"--ld-path=${zigTool(linker, "ld.lld")}"`,
        ];
  const env = {
    ...(yield* macSdk),
    BLOOD_CC: zigTool(linker, "clang", ...forLinux),
    BLOOD_WASM_LD: zigTool(linker, "wasm-ld"),
  };
  return (args: ReadonlyArray<string>) =>
    run([path.join(compiler, "blood"), ...args], env);
});

/** Ends the process with 1 and the reason when a step fails. */
export const main = (steps: Effect.Effect<void, ToolchainError>) =>
  Effect.runPromise(
    steps.pipe(
      Effect.catch((error) =>
        Console.error(error.message).pipe(
          Effect.andThen(
            Effect.sync(() => {
              process.exitCode = 1;
            }),
          ),
        ),
      ),
    ),
  );

if (import.meta.main)
  await main(
    toolchain.pipe(Effect.flatMap((blood) => blood(process.argv.slice(2)))),
  );
