import * as fs from "node:fs";
import * as path from "node:path";

/**
 * Installs one release into $HOME with the release's own code, as a pull does, and writes how it ended to a file.
 * `install-rehearsal.ts` starts it. Another release can bring another version of Effect, so nothing is imported from here.
 */
const [
  publicRoot = "",
  privateRoot = "",
  profile = "",
  state = "",
  ending = "",
] = process.argv.slice(2);
const { SyncStep }: typeof import("@dotfiles/core") = await import(
  path.join(publicRoot, "packages/core/src/index.ts")
);
const { Effect }: typeof import("effect") = await import(
  Bun.resolveSync("effect", path.join(publicRoot, "packages/core"))
);
const ended = await Effect.runPromise(
  SyncStep.pipe(
    Effect.flatMap((step) =>
      step.run({
        installRoot: publicRoot,
        root: publicRoot,
        privateRoot,
        profile,
        state,
        apply: true,
        notes: false,
        timeoutSeconds: 900,
        stdout: "inherit",
      }),
    ),
    Effect.provide(SyncStep.bun),
  ),
);
fs.writeFileSync(ending, JSON.stringify(ended));
