import { afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { processStart } from "@dotfiles/platform";
import { Effect, Layer, Schema } from "effect";
import {
  Ending,
  MiseInstallError,
  STEPS,
  SyncStep,
  changedStop,
  withPullLock,
} from "../src/index.ts";
import {
  bun,
  commit,
  commitRelease,
  dig,
  ENV,
  fakeGit,
  fakeSync,
  gitIn,
  listener,
  Pair,
  readPullRun,
  recordingBunSync,
  runIdOf,
  runPull,
  runWithLock,
} from "./pull-fixtures.ts";
import { expectStopLine } from "./stop-readers.ts";

const pairs: Array<Pair> = [];
function pair(): Pair {
  const made = new Pair();
  pairs.push(made);
  return made;
}
afterEach(() => {
  for (const made of pairs.splice(0)) {
    made.dispose();
  }
});

describe("pull", () => {
  test("a pull without update refuses uncommitted code before it runs the sync", async () => {
    const p = pair();
    const first = fakeSync(0);
    expect(
      (await runPull(p, { update: true, apply: true, sync: first.layer }))
        .exitCode,
    ).toBe(0);
    const before = fs.readFileSync(p.receipt);
    for (const dirty of [
      path.join(p.public, "content"),
      path.join(p.private, "note"),
    ]) {
      fs.writeFileSync(dirty, "unreviewed local code\n");
      const sync = fakeSync(0);
      const ending = await runPull(p, { apply: true, sync: sync.layer });
      expect(ending.exitCode).toBe(3);
      expect(ending.stop).toContain("a release pull requires clean checkouts");
      expect(sync.requests).toEqual([]);
      expect(fs.readFileSync(p.receipt)).toEqual(before);
      gitIn(path.dirname(dirty), "clean", "-qfd");
      gitIn(path.dirname(dirty), "checkout", "-q", "--", ".");
    }
  });

  test("a legacy receipt gains the tool marker once, and a repeated success keeps its timestamp", async () => {
    const p = pair();
    fs.mkdirSync(p.state, { recursive: true });
    const legacyAt = "2000-01-01T00:00:00+00:00";
    fs.writeFileSync(
      p.receipt,
      JSON.stringify({
        at: legacyAt,
        public: p.initial,
        private: p.privateInitial,
      }),
    );
    expect((await runPull(p, { update: true, apply: true })).exitCode).toBe(0);
    const receipt: unknown = JSON.parse(fs.readFileSync(p.receipt, "utf8"));
    expect(receipt).toMatchObject({
      public: p.head(p.public),
      private: p.head(p.private),
      toolsInstalled: true,
    });
    expect(Object.keys(receipt ?? {})).toEqual([
      "at",
      "public",
      "private",
      "toolsInstalled",
    ]);
    // As datetime.now(timezone.utc).isoformat() writes it, to the microsecond.
    expect(dig(receipt, "at")).toMatch(
      /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{6})?\+00:00$/u,
    );
    expect(dig(receipt, "at")).not.toBe(legacyAt);
    const before = [fs.readFileSync(p.receipt), fs.statSync(p.receipt).mtimeMs];
    expect((await runPull(p, { update: true, apply: true })).exitCode).toBe(0);
    expect([
      fs.readFileSync(p.receipt),
      fs.statSync(p.receipt).mtimeMs,
    ]).toEqual(before);
  });

  test("the release receipt at timestamp carries microsecond precision", async () => {
    const p = pair();
    const stamps: Array<string> = [];
    for (let i = 0; i < 5; i += 1) {
      commit(p.publicOrigin, "content", `step-${String(i)}`);
      expect((await runPull(p, { update: true, apply: true })).exitCode).toBe(
        0,
      );
      const receipt: unknown = JSON.parse(fs.readFileSync(p.receipt, "utf8"));
      const at = dig(receipt, "at");
      expect(typeof at).toBe("string");
      expect(at).toMatch(
        /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{6})?\+00:00$/u,
      );
      stamps.push(String(at));
    }
    expect(stamps.some((at) => /\.\d{3}(?!000)\d{3}\+00:00$/u.test(at))).toBe(
      true,
    );
  });

  for (const update of [true, false]) {
    for (const side of ["public", "private"] as const) {
      test(`an applying pull with update=${String(update)} installs origin/tested when a clean ${side} checkout is ahead on origin/main`, async () => {
        const p = pair();
        const origin = side === "public" ? p.publicOrigin : p.privateOrigin;
        const tested = p.head(p[side]);
        p.setTested(origin, tested);
        const next = commit(origin, "pending", "not tested yet");
        gitIn(p[side], "pull", "-q", "--ff-only");
        const before = [p.head(p.public), p.head(p.private)];
        const observed: Array<{
          readonly head: string;
          readonly hasPending: boolean;
        }> = [];
        const sync = Layer.succeed(
          SyncStep,
          SyncStep.of({
            run: (request) =>
              Effect.sync(() => {
                const dir =
                  side === "public"
                    ? request.root
                    : (request.privateRoot ?? "");
                observed.push({
                  head: gitIn(dir, "rev-parse", "HEAD"),
                  hasPending: fs.existsSync(path.join(dir, "pending")),
                });
                return { status: 0 as const };
              }),
          }),
        );
        const ending = await runPull(p, {
          update,
          apply: true,
          sync,
        });
        expect(ending.exitCode).toBe(0);
        expect(observed).toEqual([{ head: tested, hasPending: false }]);
        expect([p.head(p.public), p.head(p.private)]).toEqual(before);
        expect(JSON.parse(fs.readFileSync(p.receipt, "utf8"))).toMatchObject({
          [side]: tested,
        });
        p.setTested(origin, next);
        expect((await runPull(p, { update: true, apply: true })).exitCode).toBe(
          0,
        );
        expect(JSON.parse(fs.readFileSync(p.receipt, "utf8"))).toMatchObject({
          [side]: next,
        });
      });

      if (update) {
        test(`a check-only pull with update=true previews origin/tested and records it in the run receipt when a clean ${side} checkout is ahead on origin/main`, async () => {
          const p = pair();
          const origin = side === "public" ? p.publicOrigin : p.privateOrigin;
          const tested = p.head(p[side]);
          p.setTested(origin, tested);
          const next = commit(origin, "pending", "not tested yet");
          gitIn(p[side], "pull", "-q", "--ff-only");
          expect(p.head(p[side])).toBe(next);
          const observed: Array<{
            readonly head: string;
            readonly hasPending: boolean;
            readonly apply: boolean;
          }> = [];
          const sync = Layer.succeed(
            SyncStep,
            SyncStep.of({
              run: (request) =>
                Effect.sync(() => {
                  const dir =
                    side === "public"
                      ? request.root
                      : (request.privateRoot ?? "");
                  observed.push({
                    head: gitIn(dir, "rev-parse", "HEAD"),
                    hasPending: fs.existsSync(path.join(dir, "pending")),
                    apply: request.apply,
                  });
                  return { status: 0 as const };
                }),
            }),
          );
          const runId = runIdOf(`preview-${side}-ahead`);
          const ending = await runPull(p, {
            update: true,
            apply: false,
            runId,
            sync,
          });
          expect(ending.exitCode).toBe(0);
          expect(observed).toEqual([
            { head: tested, hasPending: false, apply: false },
          ]);
          expect(p.head(p[side])).toBe(next);
          expect(readPullRun(p, runId)).toMatchObject({
            status: "done",
            [side]: tested,
          });
        });
      }

      test(`an applying pull with update=${String(update)} stops before installing an unpushed local commit on ${side}`, async () => {
        const p = pair();
        commit(p[side], "unpushed", "local only");
        const before = [p.head(p.public), p.head(p.private)];
        const sync = fakeSync(0);
        const ending = await runPull(p, {
          update,
          apply: true,
          sync: sync.layer,
        });
        expect({
          exit: ending.exitCode,
          syncs: sync.requests.length,
          receipt: fs.existsSync(p.receipt),
        }).toEqual({ exit: 3, syncs: 0, receipt: false });
        expect([p.head(p.public), p.head(p.private)]).toEqual(before);
      });
    }
  }

  test("applying two cached releases from different times preserves the working install", async () => {
    const p = pair();
    expect((await runPull(p, { apply: true })).exitCode).toBe(0);
    const receipt = fs.readFileSync(p.receipt);
    const helper = commit(p.publicOrigin, "helper", "new helper");
    const consumer = commit(p.privateOrigin, "command", "uses helper");
    gitIn(p.private, "pull", "-q", "--ff-only");
    const sync = fakeSync(0);
    const stopped = await runPull(p, { apply: true, sync: sync.layer });
    expect(stopped.exitCode).toBe(3);
    expect(stopped.stop).toContain("--update");
    expect(sync.requests).toHaveLength(0);
    expect(p.head(p.public)).toBe(p.initial);
    expect(fs.readFileSync(p.receipt)).toEqual(receipt);
    expect((await runPull(p, { apply: true, update: true })).exitCode).toBe(0);
    expect(JSON.parse(fs.readFileSync(p.receipt, "utf8"))).toMatchObject({
      public: helper,
      private: consumer,
    });
  });

  test("a failed live release lookup stops before sync and reports Git's reason", async () => {
    const p = pair();
    const sync = fakeSync(0);
    const git = fakeGit(
      [
        'const args = process.argv.slice(process.argv.indexOf("-C"));',
        'if (args.includes("ls-remote")) { console.error("release endpoint unavailable"); process.exit(71); }',
        'process.exit(Bun.spawnSync(["git", ...args], { stdout: "inherit", stderr: "inherit" }).exitCode);',
      ].join("\n"),
    );
    const stopped = await runPull(p, { apply: true, git, sync: sync.layer });
    expect(stopped.stop).toContain("release endpoint unavailable");
    expect(stopped.exitCode).toBe(3);
    expect(sync.requests).toHaveLength(0);
    expect(fs.existsSync(p.receipt)).toBe(false);
    for (const tree of [p.public, p.private]) {
      gitIn(tree, "switch", "-q", "-c", "topic");
      const local = await runPull(p, { apply: true, git, sync: sync.layer });
      expect(local.stop).toContain(`${tree}: is on topic`);
      expect(sync.requests).toHaveLength(0);
      gitIn(tree, "switch", "-q", "main");
    }
  });

  test("a pull says what main holds back, and its receipt names the commit it installed", async () => {
    const p = pair();
    p.setTested(p.publicOrigin, p.initial);
    commit(p.publicOrigin, "content", "its tests still run");
    const heard = listener();
    const ending = await runPull(p, { update: true, apply: true, heard });
    const note = `public: 1 newer commit on main is held back until the tests pass there; this pull installs ${p.initial.slice(0, 7)}`;
    expect(heard.out).toContain(note);
    expect(ending.exitCode).toBe(0);
    expect(ending.steps).toContainEqual({
      step: "update",
      outcome: "done",
      detail: note,
    });
    expect(JSON.parse(fs.readFileSync(p.receipt, "utf8"))).toMatchObject({
      public: p.initial,
    });
  });

  test("apply reads both releases even when another pull advances a checkout and an edit lands during sync", async () => {
    const p = pair();
    const seen = path.join(p.root, "installed");
    const entry = "packages/cli/src/index.ts";
    const rule = "setup/rules/example";
    const tool = "config/agent-env/home/.local/bin/tool";
    commit(p.privateOrigin, tool, "tested tool");
    const approved = commit(p.privateOrigin, rule, "tested rule");
    p.setTested(p.privateOrigin, approved);
    const pending = commit(p.privateOrigin, rule, "pending rule");
    const cli = commit(
      p.publicOrigin,
      entry,
      recordingBunSync(
        0,
        [
          'const setup = process.argv[process.argv.indexOf("--private") + 1];',
          `fs.writeFileSync(${JSON.stringify(seen)}, fs.readFileSync(setup + "/rules/example"));`,
          `fs.writeFileSync(${JSON.stringify(path.join(p.private, tool))}, "my edit");`,
        ].join("\n"),
      ),
    );
    let first = true;
    const ending = await runPull(p, {
      update: true,
      apply: true,
      sync: SyncStep.bun,
      installTools: () =>
        Effect.sync(() => {
          if (first) {
            first = false;
            gitIn(p.private, "pull", "-q", "--ff-only");
            fs.writeFileSync(
              path.join(p.public, entry),
              recordingBunSync(
                0,
                `fs.writeFileSync(${JSON.stringify(seen)}, "pending CLI");`,
              ),
            );
          }
        }),
    });
    expect(ending.exitCode).toBe(0);
    expect(fs.readFileSync(seen, "utf8")).toBe("tested rule");
    expect(fs.readFileSync(path.join(p.home, ".local/bin/tool"), "utf8")).toBe(
      "tested tool",
    );
    expect(JSON.parse(fs.readFileSync(p.receipt, "utf8"))).toMatchObject({
      public: cli,
      private: approved,
    });
    expect(p.head(p.private)).toBe(pending);
    expect(fs.readFileSync(path.join(p.private, tool), "utf8")).toBe("my edit");
    expect(fs.readFileSync(path.join(p.public, entry), "utf8")).toContain(
      "pending CLI",
    );
  });

  test("the dependency installer reads the released lock and manifest after the checkout changes", async () => {
    const p = pair();
    const seen = path.join(p.root, "deps");
    commitRelease(p.public, "bun.lock", "tested lock");
    commitRelease(p.public, "package.json", '{"name":"tested"}');
    const ending = await runPull(p, {
      apply: true,
      installTools: () =>
        Effect.sync(() => {
          fs.writeFileSync(path.join(p.public, "bun.lock"), "pending lock");
          fs.writeFileSync(
            path.join(p.public, "package.json"),
            '{"name":"pending"}',
          );
        }),
      installDepsCommand: [
        bun,
        "-e",
        `await Bun.write(${JSON.stringify(seen)}, (await Bun.file("bun.lock").text()) + ":" + (await Bun.file("package.json").json()).name);`,
      ],
    });
    expect(ending.exitCode).toBe(0);
    expect(fs.readFileSync(seen, "utf8")).toBe("tested lock:tested");
  });

  test("a failed release checkout reports Git's reason and leaves no sources or receipt", async () => {
    const p = pair();
    const marker = path.join(p.root, "attempt");
    const sync = fakeSync(0);
    const ending = await runPull(p, {
      apply: true,
      sync: sync.layer,
      git: fakeGit(
        [
          'const args = process.argv.slice(process.argv.indexOf("-C"));',
          'if (args.includes("checkout")) {',
          `  await Bun.write(${JSON.stringify(marker)}, args[1]);`,
          '  console.error("cannot write release file"); process.exit(1);',
          "}",
          'const run = Bun.spawnSync(["git", ...args], { stdout: "inherit", stderr: "inherit" });',
          "process.exit(run.exitCode);",
        ].join("\n"),
      ),
    });
    expect(ending.stop).toContain("cannot write release file");
    expect(ending.exitCode).toBe(3);
    expect(sync.requests).toEqual([]);
    expect(fs.existsSync(p.receipt)).toBe(false);
    expect(fs.existsSync(fs.readFileSync(marker, "utf8"))).toBe(false);
  });

  test("a release whose private commit alone moved is recorded with that commit", async () => {
    const p = pair();
    expect((await runPull(p, { update: true, apply: true })).exitCode).toBe(0);
    const privateCommit = commit(p.privateOrigin, "note", "private half");
    expect((await runPull(p, { update: true, apply: true })).exitCode).toBe(0);
    expect(JSON.parse(fs.readFileSync(p.receipt, "utf8"))).toMatchObject({
      public: p.initial,
      private: privateCommit,
    });
  });

  test.skipIf(process.platform === "win32")(
    "mise's own report goes where the sync's goes, so that with --json stdout holds only the ending",
    async () => {
      const p = pair();
      const bin = path.join(p.root, "bin");
      fs.mkdirSync(bin);
      fs.writeFileSync(
        path.join(bin, "mise"),
        "#!/bin/sh\necho mise reports to stdout\n",
      );
      fs.chmodSync(path.join(bin, "mise"), 0o755);
      const config = path.join(p.home, ".config/mise/config.toml");
      fs.mkdirSync(path.dirname(config), { recursive: true });
      fs.writeFileSync(config, '[tools]\nnpm = "12.2.0"\n');
      const fixtures = path.resolve(import.meta.dir, "pull-fixtures.ts");
      const child = Bun.spawnSync(
        [
          bun,
          "-e",
          [
            `const fx = require(${JSON.stringify(fixtures)});`,
            `const p = Object.assign(Object.create(fx.Pair.prototype), ${JSON.stringify(p)});`,
            `fx.runPull(p, { apply: true, installTools: undefined, syncStdout: 2 }).then((ending) => process.stderr.write("ending " + ending.exitCode));`,
          ].join("\n"),
        ],
        {
          cwd: path.resolve(import.meta.dir, "../../.."),
          env: { ...ENV, PATH: `${bin}${path.delimiter}${ENV["PATH"] ?? ""}` },
          stdout: "pipe",
          stderr: "pipe",
        },
      );
      expect(child.stderr.toString()).toContain("mise reports to stdout");
      expect(child.stderr.toString()).toContain("ending 0");
      expect(child.stdout.toString()).toBe("");
    },
  );

  test("tools install before every applying sync and after one that nothing blocked", async () => {
    const p = pair();
    const calls: Array<string> = [];
    for (const [status, apply] of [
      [0, false],
      [1, false],
      [2, true],
      [3, true],
      [1, true],
      [0, true],
    ] as const) {
      const heard = listener();
      const ending = await runPull(p, {
        apply,
        heard,
        sync: fakeSync(status).layer,
        installTools: () =>
          Effect.sync(
            () => void calls.push(`${String(status)}${String(apply)}`),
          ),
      });
      expect(ending.exitCode).toBe(status);
      expect(
        heard.err.some((line) =>
          line.includes("managed changes remain after applying"),
        ),
      ).toBe(status === 1 && apply);
      // Changes that remain after applying leave the pair unrecorded, so only the last pull writes a receipt.
      expect(fs.existsSync(p.receipt)).toBe(status === 0 && apply);
    }
    expect(calls).toEqual([
      "2true",
      "3true",
      "1true",
      "1true",
      "0true",
      "0true",
    ]);
  });

  test("a failed install before the sync is reported and the sync still runs", async () => {
    const p = pair();
    let installs = 0;
    const heard = listener();
    const ending = await runPull(p, {
      apply: true,
      heard,
      installTools: () =>
        Effect.suspend(() => {
          installs += 1;
          return installs === 1
            ? Effect.fail(
                new MiseInstallError({
                  message: "mise install exited 1; the next pull retries it",
                }),
              )
            : Effect.void;
        }),
    });
    expect(ending.exitCode).toBe(0);
    expect(heard.err.join("\n")).toContain(
      "did not install before the sync: mise install exited 1",
    );
    expect(installs).toBe(2);
  });

  test("a stop differs from the last one by its text or its rows, and not by an id or a time", () => {
    const { state } = pair();
    fs.mkdirSync(state, { recursive: true });
    const said = (stop: string, ...rows: ReadonlyArray<string>) =>
      Effect.runSync(changedStop(state, stop, rows));
    const mark = (last: string) =>
      `This stop differs from the last one, which was: ${last}`;
    const staged = (id: string) => `refused: .sync-${id}/staged`;
    expect(said(staged("cebca25d1d26"))).toBeNull();
    expect(said(staged("0f3b9a7712ce"))).toBeNull();
    expect(said("on local-work-20261223T101500")).toBe(
      mark(staged("0f3b9a7712ce")),
    );
    expect(said("on local-work-20261223T104500")).toBeNull();
    expect(said("blocked\nbelow", "one")).toBe(
      mark("on local-work-20261223T104500"),
    );
    expect(said("blocked\nbelow", "one")).toBeNull();
    expect(said("blocked\nbelow", "two")).toBe(mark("blocked"));
  });

  test("an applying pull says above its stop that it differs from the last one, until a pull goes through", async () => {
    const p = pair();
    const errors = async (file: string | null, apply = true) => {
      const heard = listener();
      const draft = path.join(p.public, file ?? "none");
      if (file !== null) fs.writeFileSync(draft, "mine");
      await runPull(p, { apply, update: true, heard });
      fs.rmSync(draft, { force: true });
      return heard.err;
    };
    const text = (file: string) =>
      `${p.public}: local changes in ${file}; pull left all checkouts untouched · ${STEPS.clearCheckout("untracked")}`;
    const stopped = (file: string) => `Dotfiles pull stopped: ${text(file)}`;
    expect(await errors("one")).toEqual([stopped("one")]);
    expect(await errors("one")).toEqual([stopped("one")]);
    // One that only looks leaves the mark alone.
    expect(await errors("two", false)).toEqual([stopped("two")]);
    const changed = await errors("two");
    expect(changed).toEqual([
      `This stop differs from the last one, which was: ${text("one")}`,
      stopped("two"),
    ]);
    expectStopLine({ stdout: "", stderr: changed.join("\n") }, stopped("two"));
    expect(await errors(null)).toEqual([]);
    expect(await errors("three")).toEqual([stopped("three")]);
  });

  test("a pull that never got the lock leaves the last stop as it is", async () => {
    const p = pair();
    fs.mkdirSync(p.state, { recursive: true });
    const file = path.join(p.state, "last-stop.txt");
    fs.writeFileSync(file, "An older stop");
    const heard = listener();
    const outcome = await runWithLock(
      withPullLock(
        path.join(p.state, "pull.lock"),
        0,
        { command: "dotfiles pull", say: listener().say },
        Effect.promise(() => runPull(p, { apply: true, heard })),
      ),
    );
    expect(outcome).toMatchObject({ success: { exitCode: 3, steps: [] } });
    // The command that pulls on other machines waits when it reads this, so it stays word for word.
    expect(heard.err).toHaveLength(1);
    expect(heard.err[0]).toStartWith(
      "Dotfiles pull stopped: another pull still runs on this machine",
    );
    expect(fs.readFileSync(file, "utf8")).toBe("An older stop");
  });

  test("a failed final mise install leaves the previous release receipt intact", async () => {
    const p = pair();
    expect((await runPull(p, { apply: true })).exitCode).toBe(0);
    const previous = fs.readFileSync(p.receipt);
    const publicCommit = commit(p.publicOrigin, "content", "second");
    const privateCommit = commit(p.privateOrigin, "note", "new private half");
    const sync = fakeSync(0);
    const message = `mise install exited 17 · ${STEPS.lookAbove("mise")}`;
    let installs = 0;
    const ending = await runPull(p, {
      update: true,
      apply: true,
      sync: sync.layer,
      installTools: () =>
        ++installs === 2
          ? Effect.fail(new MiseInstallError({ message }))
          : Effect.void,
    });

    expect(ending).toMatchObject({ exitCode: 3, stop: message });
    expect(sync.requests).toHaveLength(1);
    expect(p.head(p.public)).toBe(publicCommit);
    expect(p.head(p.private)).toBe(privateCommit);
    expect(fs.readFileSync(p.receipt)).toEqual(previous);
    expect(fs.existsSync(p.runs)).toBe(false);
  });

  test("a failed final mise install records applied config, and a later run completes the release", async () => {
    const p = pair();
    expect((await runPull(p, { apply: true })).exitCode).toBe(0);
    const previous = fs.readFileSync(p.receipt);
    const commits = {
      public: commit(p.publicOrigin, "content", "second"),
      private: commit(p.privateOrigin, "note", "new private half"),
    };
    const failed = runIdOf("failed-install");
    const message = `mise install exited 17 · ${STEPS.lookAbove("mise")}`;
    let installs = 0;
    const ending = await runPull(p, {
      runId: failed,
      update: true,
      apply: true,
      installTools: () =>
        Effect.gen(function* () {
          installs += 1;
          if (installs === 2) {
            expect(fs.readFileSync(p.receipt)).toEqual(previous);
            expect(readPullRun(p, failed)).toMatchObject({
              status: "running",
              ...commits,
            });
            return yield* new MiseInstallError({ message });
          }
        }),
    });
    expect(ending).toMatchObject({ exitCode: 3, stop: message });
    expect(fs.readFileSync(p.receipt)).toEqual(previous);
    expect(readPullRun(p, failed)).toMatchObject({
      ...commits,
      status: "failed",
      exitCode: 3,
      stage: "tools",
      configApplied: true,
      toolsInstalled: false,
      summary: message,
      attention: [{ step: "tools", kind: "failed", detail: message }],
    });

    const retried = runIdOf("retry-install");
    expect((await runPull(p, { runId: retried, apply: true })).exitCode).toBe(
      0,
    );
    expect(readPullRun(p, retried)).toMatchObject({
      ...commits,
      status: "done",
      stage: "complete",
      configApplied: true,
      toolsInstalled: true,
    });
    expect(JSON.parse(fs.readFileSync(p.receipt, "utf8"))).toMatchObject({
      ...commits,
      toolsInstalled: true,
    });
  });

  test("each run keeps its own receipt and prunes the oldest history without removing a running pull", async () => {
    const p = pair();
    const live = runIdOf("live");
    const current = runIdOf("current");
    fs.mkdirSync(p.runs, { recursive: true });
    const held = path.join(p.runs, "live.json");
    const date = new Date("2000-01-01T00:00:00Z");
    fs.writeFileSync(
      held,
      JSON.stringify({
        runId: live,
        status: "running",
        pid: process.pid,
        procStart: processStart(),
        startedAt: date.toISOString(),
        public: null,
        private: null,
      }),
    );
    fs.utimesSync(held, date, date);
    const oldRuns = Array.from({ length: 51 }, (_, index) => {
      const name = `old-${String(index)}.json`;
      const file = path.join(p.runs, name);
      fs.writeFileSync(file, '{"status":"done"}');
      const at = new Date(date.getTime() + (index + 1) * 1000);
      fs.utimesSync(file, at, at);
      return name;
    });
    fs.writeFileSync(path.join(p.runs, ".receipt.tmp"), '{"status":');

    expect((await runPull(p, { runId: current })).exitCode).toBe(0);
    expect(fs.readdirSync(p.runs).sort()).toEqual(
      ["current.json", "live.json", ...oldRuns.slice(3)].sort(),
    );
    const receipt = readPullRun(p, current);
    expect(receipt.status).toBe("done");
    const duplicate = await runPull(p, { runId: current, apply: true });
    expect(duplicate.exitCode).toBe(3);
    expect(duplicate.stop).toContain("already has a receipt");
    expect(readPullRun(p, current)).toEqual(receipt);
    expect(fs.existsSync(p.receipt)).toBe(false);
  });

  test.skipIf(process.platform === "win32")(
    "publishes the finished receipt by replacing the file readers already opened",
    async () => {
      const p = pair();
      const runId = runIdOf("atomic");
      let installs = 0;
      let opened: number | undefined;
      try {
        const ending = await runPull(p, {
          runId,
          apply: true,
          installTools: () =>
            Effect.sync(() => {
              installs += 1;
              if (installs === 2) {
                opened = fs.openSync(path.join(p.runs, "atomic.json"), "r");
                expect(fs.existsSync(p.receipt)).toBe(false);
              }
            }),
        });
        expect(ending.exitCode).toBe(0);
        expect(readPullRun(p, runId).status).toBe("done");
        if (opened === undefined) {
          throw new Error("the final install never opened the running receipt");
        }
        expect(JSON.parse(fs.readFileSync(opened, "utf8"))).toMatchObject({
          runId,
          status: "running",
          public: p.initial,
          private: p.privateInitial,
        });
        expect(fs.readdirSync(p.runs)).toEqual(["atomic.json"]);
      } finally {
        if (opened !== undefined) {
          fs.closeSync(opened);
        }
      }
    },
  );

  test("stops before config changes when the requested receipt cannot be created", async () => {
    const p = pair();
    const sync = fakeSync(0);
    fs.mkdirSync(p.state, { recursive: true });
    fs.writeFileSync(p.runs, "an ordinary file, in the way");
    const ending = await runPull(p, {
      runId: runIdOf("cannot-create"),
      apply: true,
      sync: sync.layer,
    });
    expect(ending.exitCode).toBe(3);
    expect(ending.stop).toContain(p.runs);
    expect(sync.requests).toEqual([]);
    expect(fs.existsSync(p.receipt)).toBe(false);
  });

  test.skipIf(process.platform === "win32")(
    "skips an unreadable historical receipt during pruning without aborting the new pull",
    async () => {
      const p = pair();
      fs.mkdirSync(p.runs, { recursive: true });
      const unreadable = path.join(p.runs, "unreadable.json");
      const base = new Date("2000-01-01T00:00:00Z");
      fs.writeFileSync(unreadable, '{"status":"done"}');
      fs.utimesSync(unreadable, base, base);
      const oldRuns = Array.from({ length: 50 }, (_, index) => {
        const name = `old-${String(index).padStart(2, "0")}.json`;
        const file = path.join(p.runs, name);
        fs.writeFileSync(file, '{"status":"done"}');
        const at = new Date(base.getTime() + (index + 1) * 1000);
        fs.utimesSync(file, at, at);
        return name;
      });
      fs.chmodSync(unreadable, 0o000);
      try {
        const ending = await runPull(p, { runId: runIdOf("after-locked") });
        expect(ending.exitCode).toBe(0);
        expect(readPullRun(p, "after-locked").status).toBe("done");
        expect(fs.existsSync(unreadable)).toBe(true);
        expect(fs.existsSync(path.join(p.runs, oldRuns[0] ?? ""))).toBe(false);
        expect(fs.existsSync(path.join(p.runs, oldRuns[1] ?? ""))).toBe(false);
        expect(fs.existsSync(path.join(p.runs, oldRuns[2] ?? ""))).toBe(true);
      } finally {
        fs.chmodSync(unreadable, 0o600);
      }
    },
  );

  test.skipIf(process.platform === "win32")(
    "summarizes left home files instead of sync's zero-change line and keeps stage on sync",
    async () => {
      const p = pair();
      commitRelease(
        p.private,
        "config/agent-env/home/.local/bin/tool",
        "tool 1\n",
      );
      const target = path.join(p.home, ".local/bin/tool");
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, "local edit\n");
      const syncLayer = Layer.succeed(
        SyncStep,
        SyncStep.of({
          run: () =>
            Effect.succeed({
              status: 0,
              report: {
                managedChanges: 0,
                blockingIssues: 0,
                summary:
                  "Managed changes: 0; blocking issues: 0; unmanaged differences left untouched: 0.",
                attention: [],
              },
            }),
        }),
      );
      const ending = await runPull(p, {
        runId: runIdOf("left-home-file"),
        apply: true,
        platform: "linux",
        sync: syncLayer,
      });
      expect(ending.exitCode).toBe(1);
      const receipt = readPullRun(p, "left-home-file");
      expect(receipt).toMatchObject({
        status: "changes_remain",
        exitCode: 1,
        stage: "sync",
        configApplied: true,
        toolsInstalled: true,
      });
      if (receipt.status === "running") {
        throw new Error("expected finished receipt");
      }
      expect(receipt.summary).toContain("Home file left");
      expect(receipt.summary).not.toContain("Managed changes: 0");
      expect(receipt.attention[0]?.step).toBe("home-files");
    },
  );

  test("records stage sync (not tools) when --apply has sync drift after tools succeed", async () => {
    const p = pair();
    const ending = await runPull(p, {
      runId: runIdOf("apply-drift"),
      apply: true,
      sync: fakeSync(1).layer,
    });
    expect(ending.exitCode).toBe(1);
    expect(readPullRun(p, "apply-drift")).toMatchObject({
      status: "changes_remain",
      exitCode: 1,
      stage: "sync",
      configApplied: false,
      toolsInstalled: true,
    });
  });

  test("attributes a last-applied.json failure after tools succeed to finalize/receipt", async () => {
    const p = pair();
    fs.mkdirSync(p.state, { recursive: true });
    fs.writeFileSync(p.receipt, "not valid json");
    const ending = await runPull(p, {
      runId: runIdOf("bad-receipt"),
      apply: true,
    });
    expect(ending.exitCode).toBe(3);
    expect(readPullRun(p, "bad-receipt")).toMatchObject({
      status: "failed",
      exitCode: 3,
      stage: "finalize",
      configApplied: true,
      toolsInstalled: true,
      attention: [{ step: "receipt", kind: "failed" }],
    });
  });

  test("a sync that did not end with a status stops the pull with 3 and changes nothing after it", async () => {
    const p = pair();
    fs.mkdirSync(path.join(p.private, "config/agent-env/home/.local/bin"), {
      recursive: true,
    });
    commitRelease(
      p.private,
      "config/agent-env/home/.local/bin/tool",
      "tool 1\n",
    );
    let installs = 0;
    const counting = () => Effect.sync(() => void (installs += 1));
    expect(
      (await runPull(p, { apply: true, installTools: counting })).exitCode,
    ).toBe(0);
    const before = fs.readFileSync(p.receipt);
    commitRelease(
      p.private,
      "config/agent-env/home/.local/bin/tool",
      "tool 2\n",
    );
    for (const kind of ["stop", "crash"] as const) {
      const heard = listener();
      const ending = await runPull(p, {
        apply: true,
        heard,
        runId: runIdOf(kind),
        sync: fakeSync(kind).layer,
        installTools: counting,
      });
      expect(ending.exitCode).toBe(3);
      expect(ending.status).toBe("stopped");
      expect(heard.err).toContain(`Dotfiles pull stopped: ${ending.stop}`);
      expect(ending.stop?.split("\n")[0]).toEndWith(
        ` · ${kind === "crash" ? STEPS.crashed() : STEPS.fixNamed()}`,
      );
      if (kind === "crash") {
        expect(ending.stop).toContain("dotfiles pull crashed with");
        expect(ending.stop).toContain("'list' object has no attribute 'get'");
      }
      expect(heard.err.join("\n")).not.toContain("managed changes remain");
      expect(readPullRun(p, kind)).toMatchObject({
        status: "failed",
        stage: "sync",
        exitCode: 3,
        configApplied: false,
        toolsInstalled: false,
        summary: ending.stop,
      });
      expect(fs.readFileSync(p.receipt)).toEqual(before);
      expect(
        fs.readFileSync(path.join(p.home, ".local/bin/tool"), "utf8"),
      ).toBe("tool 1\n");
    }
    // Each pull installs before its sync; only the one whose sync ended well installs again after it.
    expect(installs).toBe(4);
  });

  test("the sync gets the pull's mode, notes, checkouts, state folder and time limit", async () => {
    const p = pair();
    for (const [apply, notes, platform, timeoutSeconds] of [
      [false, false, "linux", 1200],
      [true, true, "linux", 1200],
      [true, false, "win32", 3600],
      [true, false, "darwin", 3600],
    ] as const) {
      const sync = fakeSync(0);
      const ending = await runPull(p, {
        apply,
        notes,
        platform,
        sync: sync.layer,
      });
      expect(ending.exitCode).toBe(0);
      expect(sync.requests).toHaveLength(1);
      const request = sync.requests[0];
      if (!request?.privateRoot) throw new Error("expected a paired sync");
      expect(request).toMatchObject({
        state: p.state,
        apply,
        notes,
        timeoutSeconds,
        stdout: "inherit",
      });
      if (apply) {
        expect(fs.existsSync(request.root)).toBe(false);
        expect(fs.existsSync(request.privateRoot)).toBe(false);
      } else {
        expect(request.root).toBe(p.public);
        expect(request.privateRoot).toBe(p.private);
      }
    }
  });

  test("only an applied pull that ended well removes the plugin builds no session can read", async () => {
    const p = pair();
    const claude = path.join(p.home, ".claude");
    const old = path.join(
      claude,
      "marketplaces/codex-aligned/plugins/pstack/1.0.0+codex-aligned.aaaaaaaaaaaa",
    );
    const cache = path.join(
      claude,
      "plugins/cache/codex-aligned/pstack/1.0.0-codex-aligned.aaaaaaaaaaaa",
    );
    fs.mkdirSync(old, { recursive: true });
    fs.mkdirSync(cache, { recursive: true });
    for (const [file, data] of [
      [
        "marketplaces/codex-aligned/.claude-plugin/marketplace.json",
        { plugins: [] },
      ],
      ["plugins/installed_plugins.json", { plugins: {} }],
    ] as const) {
      fs.mkdirSync(path.dirname(path.join(claude, file)), { recursive: true });
      fs.writeFileSync(path.join(claude, file), JSON.stringify(data));
    }
    fs.mkdirSync(p.state, { recursive: true });
    fs.writeFileSync(
      path.join(p.state, "builds-out-of-use.json"),
      JSON.stringify({ [old]: 1.0, [cache]: 1.0 }),
    );
    for (const [status, stays] of [
      [1, true],
      [0, false],
    ] as const) {
      const heard = listener();
      await runPull(p, {
        apply: true,
        heard,
        sync: fakeSync(status).layer,
        machineStarted: () => 2.0,
      });
      expect(fs.existsSync(old)).toBe(stays);
      expect(fs.existsSync(cache)).toBe(true);
      if (!stays) {
        expect(heard.err).toContain(
          `Dotfiles pull: removed the old plugin build ${old}`,
        );
      }
    }
  });

  test("a linked shadow agent home stops the pull before it takes the lock", async () => {
    const p = pair();
    const real = path.join(p.root, "real");
    const shadow = path.join(p.root, "shadow");
    fs.mkdirSync(real);
    fs.mkdirSync(shadow);
    fs.writeFileSync(path.join(real, "config.toml"), "");
    try {
      fs.symlinkSync(
        path.join(real, "config.toml"),
        path.join(shadow, "config.toml"),
      );
    } catch {
      return; // symlinks unavailable here
    }
    const sync = fakeSync(0);
    const ending = await runPull(p, {
      env: { ...ENV, CODEX_HOME: shadow },
      sync: sync.layer,
    });
    expect(ending.exitCode).toBe(3);
    expect(ending.stop).toContain("is a linked shadow profile");
    expect(ending.stop).toContain("env -u CODEX_HOME -u CLAUDE_CONFIG_DIR");
    expect(ending.steps).toEqual([]);
    expect(fs.existsSync(path.join(p.state, "pull.lock"))).toBe(false);
  });

  test("the ending names the status, the steps run and the stop, as the Ending schema has them", async () => {
    const p = pair();
    const ending = await runPull(p, { update: true });
    const decoded = Schema.decodeUnknownSync(Ending, {
      onExcessProperty: "error",
    })(JSON.parse(JSON.stringify(ending)));
    expect(decoded).toEqual({
      command: "pull",
      status: "in-step",
      exitCode: 0,
      steps: [
        { step: "lock", outcome: "done" },
        { step: "update", outcome: "done" },
        { step: "clean", outcome: "done" },
        { step: "sync", outcome: "done", detail: "in-step" },
        { step: "home-files", outcome: "done", detail: "0 written, 0 left" },
      ],
      stop: null,
    });
  });
});
