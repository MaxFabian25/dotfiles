import * as fs from "node:fs";
import * as path from "node:path";
import type * as Core from "@dotfiles/core";
import type * as EffectModule from "effect";

/**
 * Installs one release into $HOME with the release's own code, as a pull does, and writes how it ended to a file.
 * `install-rehearsal.ts` starts it. Another release can bring another version of Effect, so only types come from here.
 */
const [
  publicRoot = "",
  privateRoot = "",
  profile = "",
  state = "",
  ending = "",
] = process.argv.slice(2);
// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- SAFETY: a release with another SyncStep crashes below, which the rehearsal reports
const { SyncStep } = (await import(
  path.join(publicRoot, "packages/core/src/index.ts")
)) as typeof Core;
// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- SAFETY: this is the package that the release's SyncStep is written with
const { Effect } = (await import(
  Bun.resolveSync("effect", path.join(publicRoot, "packages/core"))
)) as typeof EffectModule;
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
