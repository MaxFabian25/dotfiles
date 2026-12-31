// What a made-up computer does with a release, for pull-days.test.ts. Started as a program, it is one pull that gets killed.
import * as fs from "node:fs";
import * as path from "node:path";
import { Effect, Layer } from "effect";
import { SyncStep, SyncStepError } from "../src/index.ts";
import type { SyncEnding, SyncRequest } from "../src/index.ts";
import { runPull } from "./pull-fixtures.ts";
import type { Computer } from "./pull-fixtures.ts";

/** How the sync of a pull ends. */
export type Ends = "changes remain" | "crashes" | "stops" | "well";
/** Where a pull is killed: at this call of Git, or at this step. */
export type Killed =
  `git ${number}` | "after the sync" | "before the tools" | "in the sync";

const FILES = { public: "content", private: "release.toml" } as const;
export const readRelease = (roots: Computer) => ({
  public: fs.readFileSync(path.join(roots.public, FILES.public), "utf8"),
  private: fs.readFileSync(path.join(roots.private, FILES.private), "utf8"),
});
const installedIn = (home: string) => path.join(home, "installed.json");
/** The files that the last syncs have put on this computer. */
export const installed = (home: string): unknown =>
  fs.existsSync(installedIn(home))
    ? JSON.parse(fs.readFileSync(installedIn(home), "utf8"))
    : null;

const install = (request: SyncRequest, home: string, isWhole: boolean) => {
  const release = readRelease({
    home,
    public: request.root,
    private: request.privateRoot ?? request.root,
  });
  fs.mkdirSync(home, { recursive: true });
  fs.writeFileSync(
    installedIn(home),
    JSON.stringify(isWhole ? release : { public: release.public }),
  );
};

/** A sync that installs the release that it gets, or a part of it when it doesn't end well. */
export const installing = (ends: Ends, home: string, inBetween = () => {}) =>
  Layer.succeed(
    SyncStep,
    SyncStep.of({
      run: (request) =>
        Effect.suspend((): Effect.Effect<SyncEnding, SyncStepError> => {
          if (ends !== "stops") install(request, home, false);
          inBetween();
          if (ends === "stops")
            return Effect.fail(new SyncStepError({ message: "it stopped" }));
          if (ends === "crashes") return Effect.die(new Error("it crashed"));
          if (ends === "changes remain") return Effect.succeed({ status: 1 });
          install(request, home, true);
          return Effect.succeed({ status: 0 });
        }),
    }),
  );

if (import.meta.main) {
  const [, , publicRoot = "", privateRoot = "", home = "", killed = ""] =
    process.argv;
  const computer: Computer = { public: publicRoot, private: privateRoot, home };
  const gitCall = /^git (\d+)$/u.exec(killed)?.[1];
  const die = () => process.kill(process.pid, "SIGKILL");
  let installs = 0;
  const calls = path.join(computer.home, "git-calls");
  fs.mkdirSync(computer.home, { recursive: true });
  fs.writeFileSync(calls, "");
  await runPull(computer, {
    update: true,
    apply: true,
    sync: installing("well", computer.home, () => {
      if (killed === "in the sync") die();
    }),
    installTools: () =>
      Effect.sync(() => {
        installs++;
        if (killed === (installs === 1 ? "before the tools" : "after the sync"))
          die();
      }),
    ...(gitCall !== undefined
      ? {
          git: [
            "sh",
            "-c",
            `echo >> "$0"; [ "$(wc -l < "$0")" -ne ${gitCall} ] || { kill -9 $PPID; git "$@"; touch "$0.ended"; exit; }; exec git "$@"`,
            calls,
          ],
        }
      : {}),
  });
}
