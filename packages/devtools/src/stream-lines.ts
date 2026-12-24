import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  interruptOnStopSignals,
  isPlainRecord,
  locateCli,
  which,
} from "@dotfiles/core";
import { decodeJson } from "@dotfiles/platform";
import { quoteCmdArg } from "@dotfiles/platform/codex";
import { Cause, Effect, Exit, Option, Runtime, Schema, Stream } from "effect";
import { jsonText } from "@dotfiles/platform/json";

export interface CliIo {
  readonly stdout: (text: string) => void;
  readonly stderr: (text: string) => void;
}

export const defaultCliIo: CliIo = {
  stdout: (text) => {
    process.stdout.write(text);
  },
  stderr: (text) => {
    process.stderr.write(text);
  },
};

export function stringifyUnknown(value: unknown): string {
  if (typeof value === "string") {
    return value;
  }
  if (
    typeof value === "number" ||
    typeof value === "boolean" ||
    typeof value === "bigint"
  ) {
    return String(value);
  }
  if (value === null || value === undefined) {
    return "";
  }
  try {
    return jsonText(value);
  } catch {
    return Object.prototype.toString.call(value);
  }
}

/** Whether two names or open descriptors lead to one existing file, also through a link or another spelling. */
export function sameFile(a: string | number, b: string | number): boolean {
  // Windows file numbers are too long for a double, which would make two neighbouring files look like one.
  const statOf = (file: string | number) =>
    typeof file === "number"
      ? fs.fstatSync(file, { bigint: true })
      : fs.statSync(file, { bigint: true });
  try {
    const statA = statOf(a);
    const statB = statOf(b);
    return statA.dev === statB.dev && statA.ino === statB.ino;
  } catch {
    return false;
  }
}

export function wrapWindowsCmd(
  command: ReadonlyArray<string>,
  env: Readonly<Record<string, string | undefined>>,
): { readonly command: Array<string>; readonly isWindowsCmd: boolean } {
  const first = command[0] ?? "";
  const ext = path.extname(first).toLowerCase();
  if (process.platform === "win32" && (ext === ".cmd" || ext === ".bat")) {
    const comspec = env["COMSPEC"] ?? "cmd.exe";
    return {
      command: [comspec, "/d", "/s", "/c", command.map(quoteCmdArg).join(" ")],
      isWindowsCmd: true,
    };
  }
  return { command: [...command], isWindowsCmd: false };
}

export function discoverWindowsCodexAppCli(): string | undefined {
  if (process.platform !== "win32") {
    return undefined;
  }
  try {
    const psCommand =
      "$p = Get-AppxPackage -Name OpenAI.Codex | Sort-Object Version -Descending | Select-Object -First 1; if ($p) { Join-Path $p.InstallLocation 'app/resources/codex.exe' }";
    const result = Bun.spawnSync(
      [
        "powershell.exe",
        "-NoProfile",
        "-NonInteractive",
        "-Command",
        psCommand,
      ],
      { stdout: "pipe", stderr: "ignore", timeout: 15_000 },
    );
    if (result.exitCode === 0) {
      const out = new TextDecoder("utf-8").decode(result.stdout).trim();
      return out.length > 0 ? out : undefined;
    }
  } catch {
    // ignore discovery failures
  }
  return undefined;
}

export function resolveCodexCli(
  explicitCli: string | undefined,
  env: Readonly<Record<string, string | undefined>> = process.env,
): string | undefined {
  if (explicitCli !== undefined && explicitCli.length > 0) {
    return explicitCli;
  }
  const hasOverride =
    env["CODEX_CLI"] !== undefined && env["CODEX_CLI"].length > 0;
  const appCandidate = hasOverride
    ? undefined
    : process.platform === "darwin"
      ? "/Applications/ChatGPT.app/Contents/Resources/codex-cli/bin/codex"
      : process.platform === "win32"
        ? discoverWindowsCodexAppCli()
        : undefined;
  return locateCli("CODEX_CLI", "codex", [appCandidate], env);
}

export function resolveClaudeCli(
  explicitCli: string | undefined,
  env: Readonly<Record<string, string | undefined>> = process.env,
  homeDir: string = os.homedir(),
): string | undefined {
  if (explicitCli !== undefined && explicitCli.length > 0) {
    return explicitCli;
  }
  const local = path.join(
    homeDir,
    ".local",
    "bin",
    process.platform === "win32" ? "claude.exe" : "claude",
  );
  return locateCli(
    "CLAUDE_CLI",
    "claude",
    [which("claude") ?? undefined, local],
    env,
  );
}

/** A child process that could not be started or read. */
export class ChildError extends Schema.TaggedError<
  ChildError,
  { readonly brand: unique symbol }
>()("ChildError", { message: Schema.String }) {}

const attempt = <A>(run: () => A) =>
  Effect.try({
    try: run,
    catch: (error) =>
      new ChildError({
        message: error instanceof Error ? error.message : String(error),
      }),
  });

/** A temporary folder that lasts as long as the scope. Windows refuses to remove one that a leftover program still uses;
 * the folder then stays, and the tool's own result still counts. */
export const tempFolder = (prefix: string) =>
  Effect.acquireRelease(
    attempt(() => fs.mkdtempSync(path.join(os.tmpdir(), prefix))),
    (dir) =>
      attempt(() => {
        fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
      }).pipe(Effect.ignore),
  );

type AnyChild = Pick<Bun.Subprocess, "exited" | "exitCode" | "kill">;

export type Child = Bun.Subprocess<"ignore", "pipe", Bun.BunFile>;

/** Whether the child ends within the wait. */
export const endsWithin = (proc: AnyChild, waitMs: number) =>
  Effect.promise(() => proc.exited).pipe(
    Effect.timeoutOption(waitMs),
    Effect.map(Option.isSome),
  );

/** End a child that still runs, by SIGTERM when it gets a grace period and by SIGKILL without one or after it. */
export const stopChild = Effect.fnUntraced(function* (
  proc: AnyChild,
  graceMs: number = 0,
) {
  if (proc.exitCode !== null) {
    return;
  }
  if (graceMs > 0) {
    proc.kill("SIGTERM");
    if (yield* endsWithin(proc, graceMs)) {
      return;
    }
  }
  proc.kill("SIGKILL");
  yield* Effect.promise(() => proc.exited);
});

/** Start a command for as long as the scope lasts, with its stderr in a file. `stop` has to end it. */
export const startChild = (
  rawCommand: ReadonlyArray<string>,
  options: {
    readonly cwd?: string | undefined;
    readonly env: Readonly<Record<string, string | undefined>>;
    readonly stderrPath: string;
    readonly stop: (proc: Child) => Effect.Effect<void>;
  },
) =>
  Effect.acquireRelease(
    attempt(() => {
      const { command, isWindowsCmd } = wrapWindowsCmd(rawCommand, options.env);
      fs.writeFileSync(options.stderrPath, "");
      return Bun.spawn(command, {
        ...(options.cwd === undefined ? {} : { cwd: options.cwd }),
        env: options.env,
        stdin: "ignore",
        stdout: "pipe",
        stderr: Bun.file(options.stderrPath),
        ...(isWindowsCmd ? { windowsVerbatimArguments: true } : {}),
      });
    }),
    options.stop,
  );

/** The lines a child prints. The pipe stays open when the reading stops, so that a child told to end can still write. */
export const childLines = (proc: Child) =>
  Stream.fromReadableStream({
    evaluate: () => proc.stdout,
    onError: (error) => new ChildError({ message: String(error) }),
    releaseLockOnEnd: true,
  }).pipe(Stream.decodeText, Stream.splitLines);

/** The JSON object on a line of output, or an empty one for a line that holds none. */
export const parseEvent = (line: string): Readonly<Record<string, unknown>> => {
  try {
    const event: unknown = decodeJson(line);
    return isPlainRecord(event) ? event : {};
  } catch {
    return {};
  }
};

/** Run a tool's program and exit with its status. SIGHUP, SIGINT and SIGTERM first stop the children it started. */
export const runTool = async (
  program: Effect.Effect<number>,
): Promise<never> => {
  const exit = await Effect.runPromiseExit(interruptOnStopSignals(program));
  if (Exit.isSuccess(exit)) {
    process.exit(exit.value);
  }
  if (!Cause.hasInterruptsOnly(exit.cause)) {
    process.stderr.write(`${Cause.pretty(exit.cause)}\n`);
  }
  let status = 1;
  Runtime.defaultTeardown(exit, (code) => {
    status = code;
  });
  process.exit(status);
};

export function cleanEnvRecord(
  source: Readonly<Record<string, string | undefined>>,
  predicate?: (key: string) => boolean,
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(source)) {
    if (value !== undefined && (predicate === undefined || predicate(key))) {
      out[key] = value;
    }
  }
  return out;
}
