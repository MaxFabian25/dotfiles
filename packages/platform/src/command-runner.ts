import { Context, Effect, Layer, Schema } from "effect";

export class CommandRunError extends Schema.TaggedError<
  CommandRunError,
  { readonly brand: unique symbol }
>()("CommandRunError", {
  command: Schema.Array(Schema.String),
  message: Schema.String,
}) {}

export interface CommandRequest {
  readonly cmd: ReadonlyArray<string>;
  readonly cwd?: string | undefined;
  readonly env?: Readonly<Record<string, string | undefined>> | undefined;
  readonly stdin?: string | undefined;
}

export interface CommandResult {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
}

export class CommandRunner extends Context.Service<
  CommandRunner,
  {
    readonly run: (
      request: CommandRequest,
    ) => Effect.Effect<CommandResult, CommandRunError>;
  }
>()("@dotfiles/platform/command-runner/CommandRunner") {
  static readonly layer = Layer.succeed(
    CommandRunner,
    CommandRunner.of({
      run: (request) =>
        Effect.tryPromise({
          try: async (signal) => {
            const proc = Bun.spawn([...request.cmd], {
              ...(request.cwd !== undefined ? { cwd: request.cwd } : {}),
              ...(request.env !== undefined ? { env: request.env } : {}),
              stdin:
                request.stdin === undefined
                  ? "ignore"
                  : new TextEncoder().encode(request.stdin),
              stdout: "pipe",
              stderr: "pipe",
            });
            const onAbort = () => {
              proc.kill();
            };
            signal.addEventListener("abort", onAbort, { once: true });
            try {
              const [exitCode, stdout, stderr] = await Promise.all([
                proc.exited,
                new Response(proc.stdout).text(),
                new Response(proc.stderr).text(),
              ]);
              return { exitCode, stdout, stderr } satisfies CommandResult;
            } finally {
              signal.removeEventListener("abort", onAbort);
            }
          },
          catch: (error) =>
            new CommandRunError({
              command: [...request.cmd],
              message: error instanceof Error ? error.message : String(error),
            }),
        }),
    }),
  );
}
