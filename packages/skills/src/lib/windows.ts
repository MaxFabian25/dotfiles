// What the Excel and the PowerPoint program share: the Windows side's temp folder, and how they end when they can't go on.
import { Effect, Option, Schema } from "effect";
import type { PlatformError } from "effect";
import { Stdio } from "./cli.ts";
import { printedPath, Processes } from "./processes.ts";
import type { StartError, UnreadablePath } from "./processes.ts";
import { systemWords } from "./system-words.ts";

export const POWERSHELL = ["powershell.exe", "-NoProfile", "-NonInteractive"];

// A stop with a message on stderr and an exit status, 1 unless it names another.
export class ScriptExit extends Schema.TaggedError<
  ScriptExit,
  { readonly brand: unique symbol }
>()("ScriptExit", {
  message: Schema.String,
  status: Schema.optionalKey(Schema.Int),
}) {}

const complaint = (stderr: Uint8Array) =>
  new TextDecoder().decode(stderr).trim().slice(-800);

// The Windows user's temp folder, as a WSL path and as Windows gives it.
export const windowsTemp = Effect.fn("windowsTemp")(function* (prog: string) {
  const processes = yield* Processes;
  const asked = [...POWERSHELL, "-Command", "[IO.Path]::GetTempPath()"];
  const done = Option.getOrThrow(yield* processes.run({ cmd: asked }));
  if (done.status !== 0) {
    return yield* new ScriptExit({
      message: `${prog}: ${asked.join(" ")} exited ${String(done.status)}: ${complaint(done.stderr)}`,
    });
  }
  const win = (yield* printedPath("powershell.exe", done.stdout)).replace(
    /\\+$/,
    "",
  );
  if (win === "") {
    return yield* new ScriptExit({
      message: `${prog}: Windows did not report a temp folder`,
    });
  }
  const converted = Option.getOrThrow(
    yield* processes.run({ cmd: ["wslpath", "-u", win] }),
  );
  if (converted.status !== 0) {
    return yield* new ScriptExit({
      message: `${prog}: wslpath -u ${win} exited ${String(converted.status)}: ${complaint(converted.stderr)}`,
    });
  }
  return { wsl: yield* printedPath("wslpath", converted.stdout), win };
});

const says = (message: string, status = 1) =>
  Effect.flatMap(Stdio, (stdio) => stdio.err(`${message}\n`)).pipe(
    Effect.as(status),
  );

// For each reason a program can't go on: the sentence it prints on stderr, and its exit status.
export const lastWords = (prog: string) => ({
  ScriptExit: ({ message, status }: ScriptExit) => says(message, status),
  UnreadablePath: ({ message }: UnreadablePath) => says(`${prog}: ${message}`),
  StartError: ({ program, message }: StartError) =>
    says(`${prog}: ${program} could not start: ${message}`),
  PlatformError: (error: PlatformError.PlatformError) =>
    says(`${prog}: ${systemWords(error)}`),
});
