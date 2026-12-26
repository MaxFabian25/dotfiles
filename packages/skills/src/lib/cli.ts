import * as fs from "node:fs";
import * as os from "node:os";
import { Context, Effect, Exit, Layer } from "effect";

// The argv that runs a Bun skill script as python3 -I ran the Python one: Bun reads no .env and no bunfig.toml from
// the folder it starts in (whose preload would otherwise run inside the script), and disables runtime auto-install so
// missing local dependencies fail instead of resolving from a cache or registry. os.devNull is /dev/null, or \\.\nul
// on Windows, where Bun refuses /dev/null.
export const bunScript = (script: string): Array<string> => [
  process.execPath,
  "--no-env-file",
  `--config=${os.devNull}`,
  "--install=disable",
  script,
];

// Writes each piece of text straight to its file descriptor, so that stdout and stderr keep the order they were
// written in when a caller sends both into one stream, as Python's print with flush=True did.
const writeAll = (fd: number, text: string) => {
  const bytes = Buffer.from(text, "utf8");
  let offset = 0;
  while (offset < bytes.length) {
    try {
      offset += fs.writeSync(fd, bytes, offset);
    } catch (error) {
      // A pipe that Bun opened non-blocking refuses a write while it is full; wait for the reader and retry.
      if (
        error instanceof Error &&
        "code" in error &&
        error.code === "EAGAIN"
      ) {
        Bun.sleepSync(1);
        continue;
      }
      throw error;
    }
  }
};

// Drops what a closed pipe can no longer take. Bun's pipe is a socket on macOS, and a write that meets the reader while
// it closes can get ENOTCONN there.
const writeWhileRead = (fd: number, text: string) => {
  try {
    writeAll(fd, text);
  } catch (error) {
    if (!(
      error instanceof Error &&
      "code" in error &&
      (error.code === "EPIPE" || error.code === "ENOTCONN")
    )) {
      throw error;
    }
  }
};

const writingWith = (write: (fd: number, text: string) => void) => ({
  out: (text: string) =>
    Effect.sync(() => {
      write(1, text);
    }),
  err: (text: string) =>
    Effect.sync(() => {
      write(2, text);
    }),
});

export class Stdio extends Context.Service<
  Stdio,
  {
    readonly out: (text: string) => Effect.Effect<void>;
    readonly err: (text: string) => Effect.Effect<void>;
  }
>()("agent-dotfiles/packages/skills/src/lib/cli/Stdio") {
  static readonly layer = Layer.succeed(Stdio, writingWith(writeAll));
  // For a script whose steps act on something: they all have to run, also once `head` has stopped reading.
  static readonly layerOutlivingReader = Layer.succeed(
    Stdio,
    writingWith(writeWhileRead),
  );
}

// A Stdio that records every write in order, for tests.
export const recordingStdio = () => {
  const writes: Array<{
    readonly stream: "out" | "err";
    readonly text: string;
  }> = [];
  const layer = Layer.succeed(
    Stdio,
    Stdio.of({
      out: (text) =>
        Effect.sync(() => {
          writes.push({ stream: "out", text });
        }),
      err: (text) =>
        Effect.sync(() => {
          writes.push({ stream: "err", text });
        }),
    }),
  );
  const text = (stream?: "out" | "err") =>
    writes
      .filter((write) => stream === undefined || write.stream === stream)
      .map((write) => write.text)
      .join("");
  return { layer, writes, text };
};

// Python's str.splitlines: splits on every line boundary Python knows and drops a final empty part.
export const splitLines = (text: string): Array<string> => {
  if (text === "") {
    return [];
  }
  // oxlint-disable-next-line no-control-regex -- Python's splitlines splits on these control characters too
  const parts = text.split(/\r\n|[\n\r\v\f\x1c\x1d\x1e\x85\u2028\u2029]/);
  if (parts.at(-1) === "") {
    parts.pop();
  }
  return parts;
};

// Runs a script's program and exits with the status it returns. A defect prints its cause and exits 1, as an
// uncaught Python exception did.
export const runScript = <E>(program: Effect.Effect<number, E, Stdio>) => {
  Effect.runPromiseExit(program.pipe(Effect.provide(Stdio.layer))).then(
    (exit) => {
      if (Exit.isSuccess(exit)) {
        process.exit(exit.value);
      }
      writeAll(2, `${String(exit.cause)}\n`);
      process.exit(1);
    },
    (error: unknown) => {
      writeAll(2, `${String(error)}\n`);
      process.exit(1);
    },
  );
};
