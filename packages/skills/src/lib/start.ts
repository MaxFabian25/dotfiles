import * as os from "node:os";
import * as BunFileSystem from "@effect/platform-bun/BunFileSystem";
import { Effect, Layer } from "effect";
import type { FileSystem } from "effect";
import { runScript } from "./cli.ts";
import type { Stdio } from "./cli.ts";
import { Processes } from "./processes.ts";

export type Environment = Readonly<Record<string, string | undefined>>;

// Starts a script's main with the arguments, the environment and the home folder, gives it this machine's files and
// programs, and exits with the status it returns. A script asks the process for nothing itself, so that a test can hand
// its main whatever it needs.
export const startScript = <E>(
  main: (
    argv: ReadonlyArray<string>,
    environment: Environment,
    home: string,
  ) => Effect.Effect<number, E, Stdio | FileSystem.FileSystem | Processes>,
) => {
  const { argv, env } = process;
  runScript(
    main(argv.slice(2), env, os.homedir()).pipe(
      Effect.provide(Layer.merge(Processes.layer, BunFileSystem.layer)),
    ),
  );
};
