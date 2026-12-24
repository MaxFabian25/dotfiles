import { Context, Effect, Layer, Option, Schema } from "effect";
import type { Duration } from "effect";

// What a finished program gave: its exit status and both streams as bytes.
export interface Finished {
  readonly status: number;
  readonly stdout: Uint8Array;
  readonly stderr: Uint8Array;
}

// A program still running, as Python's Popen held it.
export interface Running {
  // The exit status once the program ends within the limit, or none at the limit, which leaves it running.
  readonly wait: (
    limit: Duration.Duration,
  ) => Effect.Effect<Option.Option<number>>;
  readonly running: () => boolean;
  // Ends the program at once and waits for it.
  readonly kill: Effect.Effect<void>;
  // All the program wrote to stderr, once it has ended.
  readonly stderr: Effect.Effect<Uint8Array>;
}

export interface Request {
  readonly cmd: ReadonlyArray<string>;
  readonly cwd?: string | undefined;
  readonly stdin?: string | undefined; // text to write to the program, or the caller's own stdin where none
  readonly env?: Readonly<Record<string, string | undefined>> | undefined;
}

// A program that could not start, which is a defect, as it was an uncaught exception in Python.
export class StartError extends Schema.TaggedError<
  StartError,
  { readonly brand: unique symbol }
>()("StartError", { program: Schema.String, message: Schema.String }) {}

// Turns a program that could not start into a failure, for a caller that has its own words for it.
export const failStart = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.catchDefect(effect, (defect): Effect.Effect<never, StartError> =>
    defect instanceof StartError ? Effect.fail(defect) : Effect.die(defect),
  );

// Where a program is on the PATH of an environment, or none.
export const findProgram = (
  program: string,
  environment: Readonly<Record<string, string | undefined>>,
) =>
  Effect.sync(
    () => Bun.which(program, { PATH: environment["PATH"] ?? "" }) ?? undefined,
  );

// A path in bytes that are no UTF-8: a Windows program prints letters outside ASCII in the machine's own code page.
export class UnreadablePath extends Schema.TaggedError<
  UnreadablePath,
  { readonly brand: unique symbol }
>()("UnreadablePath", { message: Schema.String }) {}

// The path that a program printed. It has to be exact, so one with a letter that can't be read fails.
export const printedPath = (program: string, bytes: Uint8Array) => {
  const printed = new TextDecoder().decode(bytes).trim();
  return printed.includes("\uFFFD")
    ? Effect.fail(
        new UnreadablePath({
          message: `${program} printed a path that is not UTF-8: ${printed}`,
        }),
      )
    : Effect.succeed(printed);
};

const spawn = (request: Request, stdout: "pipe" | "ignore") =>
  Effect.try({
    try: () =>
      Bun.spawn([...request.cmd], {
        ...(request.cwd === undefined ? {} : { cwd: request.cwd }),
        ...(request.env === undefined ? {} : { env: request.env }),
        stdin:
          request.stdin === undefined
            ? "inherit"
            : new TextEncoder().encode(request.stdin),
        stdout,
        stderr: "pipe",
      }),
    catch: (cause) =>
      new StartError({
        program: request.cmd[0] ?? "",
        message: cause instanceof Error ? cause.message : String(cause),
      }),
  }).pipe(Effect.orDie);

// The programs a script starts, so a test can stand in for powershell.exe and the other Windows programs.
export class Processes extends Context.Service<
  Processes,
  {
    // Runs a program to its end, or to the limit, where it is killed and the answer is none.
    readonly run: (
      request: Request,
      limit?: Duration.Duration,
    ) => Effect.Effect<Option.Option<Finished>>;
    // Starts a program with its stdout dropped and its stderr kept.
    readonly start: (request: Request) => Effect.Effect<Running>;
  }
>()("agent-dotfiles/packages/skills/src/lib/processes") {
  static readonly layer = Layer.succeed(
    Processes,
    Processes.of({
      run: (request, limit) =>
        Effect.gen(function* () {
          const child = yield* spawn(request, "pipe");
          // The end of both streams counts towards the limit too, because a program that this one started can hold
          // them open after it has ended.
          const ended = Promise.all([
            child.exited,
            new Response(child.stdout).bytes(),
            new Response(child.stderr).bytes(),
          ]);
          const finished = Effect.map(
            Effect.promise(() => ended),
            ([status, stdout, stderr]) => ({ status, stdout, stderr }),
          );
          if (limit === undefined) {
            return Option.some(yield* finished);
          }
          const outcome = yield* Effect.timeoutOption(finished, limit);
          if (Option.isNone(outcome)) {
            child.kill("SIGKILL");
            yield* Effect.promise(() => child.exited);
          }
          return outcome;
        }),
      start: (request) =>
        Effect.map(spawn(request, "ignore"), (child) => {
          const stderr = new Response(child.stderr).bytes();
          return {
            wait: (limit) =>
              Effect.timeoutOption(
                Effect.promise(() => child.exited),
                limit,
              ),
            running: () => child.exitCode === null && child.signalCode === null,
            kill: Effect.promise(() => {
              child.kill("SIGKILL");
              return child.exited;
            }).pipe(Effect.asVoid),
            stderr: Effect.promise(() => stderr),
          } satisfies Running;
        }),
    }),
  );
}
