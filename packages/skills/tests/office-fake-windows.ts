// A stand-in for powershell.exe and wslpath, for the tests of the Excel and PowerPoint scripts: it records each
// command line, answers the Windows temp folder with a local folder, and runs each job script as the test says.
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import * as BunFileSystem from "@effect/platform-bun/BunFileSystem";
import {
  Duration,
  Effect,
  FileSystem,
  Layer,
  Option,
  PlatformError,
} from "effect";
import { Processes, StartError } from "../src/lib/processes.ts";
import type { Request } from "../src/lib/processes.ts";

export const WIN_TEMP = "C:\\Users\\u\\AppData\\Local\\Temp";

// What a job script does in its folder: the status it ends with, or "hang" for one that runs until it is killed,
// and what it writes to stdout and stderr.
export interface Outcome {
  readonly status: number | "hang";
  readonly stdout?: string;
  readonly stderr?: string;
}

export interface Behaviour {
  readonly temp?: string; // what GetTempPath prints, \r\n and all
  readonly tempStatus?: number;
  // Runs a -File script in its folder, the Windows path of the script and the folder as a local path.
  readonly script?: (
    script: string,
    work: string,
    cmd: ReadonlyArray<string>,
  ) => Outcome;
  readonly stop?: string; // what the stop of a process prints
  readonly missing?: (cmd: ReadonlyArray<string>) => boolean; // whether this program can't start
}

// This machine's files, except that nothing can be deleted.
export const undeletable = Layer.effect(
  FileSystem.FileSystem,
  Effect.map(FileSystem.FileSystem, (files) => ({
    ...files,
    remove: () =>
      Effect.fail(
        PlatformError.badArgument({ module: "FileSystem", method: "remove" }),
      ),
  })),
).pipe(Layer.provide(BunFileSystem.layer));

export interface Call {
  readonly cmd: ReadonlyArray<string>;
  readonly cwd: string | undefined;
}

const bytes = (text: string | undefined) =>
  new TextEncoder().encode(text ?? "");

export const fakeWindows = (behaviour: Behaviour = {}) => {
  const temp = fs.realpathSync(
    fs.mkdtempSync(path.join(os.tmpdir(), "office-fake-")),
  );
  const calls: Array<Call> = [];
  const kills: Array<ReadonlyArray<string>> = [];
  const limits: Array<number> = []; // the seconds each started program was given
  const answer = (request: Request): Outcome => {
    const [program, ...rest] = request.cmd;
    if (program === "wslpath") {
      return { status: 0, stdout: `${temp}\n` };
    }
    const command = rest.indexOf("-Command");
    if (command !== -1) {
      const script = rest[command + 1] ?? "";
      if (script === "[IO.Path]::GetTempPath()") {
        return {
          status: behaviour.tempStatus ?? 0,
          stdout: behaviour.temp ?? `${WIN_TEMP}\\\r\n`,
          stderr: behaviour.tempStatus === undefined ? "" : "no temp folder",
        };
      }
      if (script.startsWith("$p = Get-Process")) {
        return { status: 0, stdout: behaviour.stop ?? "stopped\r\n" };
      }
    }
    const file = rest.indexOf("-File");
    if (file !== -1 && behaviour.script !== undefined) {
      return behaviour.script(
        rest[file + 1] ?? "",
        request.cwd ?? "",
        request.cmd,
      );
    }
    return {
      status: 9,
      stderr: `the fake has no answer for ${request.cmd.join(" ")}`,
    };
  };
  // Notes the call, and dies as the real service does when the program can't start.
  const begin = (request: Request) =>
    Effect.suspend(() => {
      calls.push({ cmd: request.cmd, cwd: request.cwd });
      const program = request.cmd[0] ?? "";
      return behaviour.missing?.(request.cmd) === true
        ? Effect.die(new StartError({ program, message: "it is not there" }))
        : Effect.succeed(answer(request));
    });
  const layer = Layer.succeed(
    Processes,
    Processes.of({
      run: (request) =>
        Effect.map(begin(request), (outcome) => {
          return outcome.status === "hang"
            ? Option.none()
            : Option.some({
                status: outcome.status,
                stdout: bytes(outcome.stdout),
                stderr: bytes(outcome.stderr),
              });
        }),
      start: (request) =>
        Effect.map(begin(request), (outcome) => {
          let alive = outcome.status === "hang";
          return {
            wait: (limit) =>
              Effect.sync(() => {
                limits.push(Duration.toSeconds(limit));
                return outcome.status === "hang"
                  ? Option.none()
                  : Option.some(outcome.status);
              }),
            running: () => alive,
            kill: Effect.sync(() => {
              kills.push(request.cmd);
              alive = false;
            }),
            stderr: Effect.succeed(bytes(outcome.stderr)),
          };
        }),
    }),
  );
  const cleanup = () => {
    fs.rmSync(temp, { recursive: true, force: true });
  };
  return { temp, calls, kills, limits, layer, cleanup };
};
