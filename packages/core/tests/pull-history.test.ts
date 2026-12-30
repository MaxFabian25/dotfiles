import { HANG_MS } from "@dotfiles/platform/testing";
import { afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { CommandRunner, ProcessLock } from "@dotfiles/platform";
import { Effect, Fiber, Layer, Schema } from "effect";
import {
  MAX_PULL_HISTORY,
  MiseInstallError,
  PullHistoryRecord,
  Status,
  SyncPhaseTimings,
  SyncStep,
  appendPullHistory,
  applySync,
  isPlainRecord,
  planSync,
  pull,
  withPullLock,
} from "../src/index.ts";
import { PullAttention, RunCount } from "../src/pull-runs.ts";
import type { SyncEnding } from "../src/index.ts";
import {
  HOST_LAYERS,
  cleanUp,
  fixture,
  installed,
  lockKit,
  noValidation,
  observe,
  plan,
  reviseKit,
  sync,
  tempDir,
  write,
} from "./apply-fixtures.ts";
import {
  ENV,
  Pair,
  bun,
  commitRelease,
  fakeSync,
  gitIn,
  listener,
  runPull,
  runWithLock,
} from "./pull-fixtures.ts";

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
  cleanUp();
});

const decodeRecord = Schema.decodeSync(
  Schema.fromJsonString(PullHistoryRecord),
  { onExcessProperty: "error" },
);

// Matches dotfiles-private/scripts/live-time.ts `Recorded` schema to guard compatibility.
const LiveTimeRecorded = Schema.Struct({
  start: Schema.DateFromString,
  end: Schema.DateFromString,
  installed: Schema.Boolean,
  public: Schema.optionalKey(Schema.String),
  private: Schema.optionalKey(Schema.String),
});
// oxlint-disable-next-line anti-slop/require-excess-property-error -- live-time.ts ignores extra fields added by pulls.
const decodeLiveTimeRecorded = Schema.decodeSync(
  Schema.fromJsonString(LiveTimeRecorded),
  { onExcessProperty: "ignore" },
);

const SyncEndingSchema = Schema.Struct({
  status: Status,
  stop: Schema.optional(Schema.String),
  applied: Schema.optional(Schema.Boolean),
  report: Schema.optional(
    Schema.Struct({
      managedChanges: RunCount,
      blockingIssues: RunCount,
      summary: Schema.String,
      attention: Schema.Array(PullAttention),
    }),
  ),
  timings: Schema.optional(SyncPhaseTimings),
});
const decodeSyncEnding = Schema.decodeUnknownSync(
  Schema.fromJsonString(SyncEndingSchema),
  { onExcessProperty: "error" },
);

function historyFile(p: Pair): string {
  return path.join(p.state, "pulls.jsonl");
}

function readHistoryLines(p: Pair): ReadonlyArray<string> {
  return fs
    .readFileSync(historyFile(p), "utf8")
    .split(/\r?\n/u)
    .filter((line) => line.length > 0);
}

function readHistory(p: Pair): ReadonlyArray<PullHistoryRecord> {
  return readHistoryLines(p).map((line) => {
    decodeLiveTimeRecorded(line);
    return decodeRecord(line);
  });
}

describe("pull history", () => {
  test("applying pull writes one bounded JSONL record with phases, commits, and live-time compatibility", async () => {
    const p = pair();
    const first = await runPull(p, { apply: true, update: true });
    expect(first.exitCode).toBe(0);

    const second = await runPull(p, { apply: true, update: false });
    expect(second.exitCode).toBe(0);

    const records = readHistory(p);
    expect(records).toHaveLength(2);

    const [withUpdate, withoutUpdate] = records;
    if (withUpdate === undefined || withoutUpdate === undefined) {
      throw new Error("expected two pull history records");
    }

    expect(withUpdate).toMatchObject({
      installed: true,
      public: p.initial,
      private: p.privateInitial,
      status: "done",
      exitCode: 0,
    });
    expect(Date.parse(withUpdate.start)).toBeLessThanOrEqual(
      Date.parse(withUpdate.end),
    );
    expect(withUpdate.phases.lockMs).toBeGreaterThanOrEqual(0);
    expect(withUpdate.phases.fetchMs).toBeGreaterThanOrEqual(0);
    expect(withUpdate.phases.cleanMs).toBeGreaterThanOrEqual(0);
    expect(withUpdate.phases.prepareMs).toBeGreaterThanOrEqual(0);
    expect(withUpdate.phases.syncMs).toBeGreaterThanOrEqual(0);
    expect(withUpdate.phases.postSyncMs).toBeGreaterThanOrEqual(0);
    expect(withUpdate.phases.toolsMs).toBeGreaterThanOrEqual(0);
    expect(withUpdate.phases.finalizeMs).toBeGreaterThanOrEqual(0);
    expect(withUpdate.phases.installedCheckMs).toBeUndefined();

    expect(withoutUpdate.installed).toBe(true);
    expect(withoutUpdate.phases.fetchMs).toBeUndefined();
    expect(withoutUpdate.phases.lockMs).toBeGreaterThanOrEqual(0);
    expect(withoutUpdate.phases.cleanMs).toBeGreaterThanOrEqual(0);
    expect(withoutUpdate.phases.prepareMs).toBeGreaterThanOrEqual(0);
    expect(withoutUpdate.phases.syncMs).toBeGreaterThanOrEqual(0);
    expect(withoutUpdate.phases.toolsMs).toBeGreaterThanOrEqual(0);
    expect(withoutUpdate.phases.finalizeMs).toBeGreaterThanOrEqual(0);
  });

  test("public-only applying pull omits private key instead of emitting null", async () => {
    const p = pair();
    const ending = await runPull(p, {
      apply: true,
      privateRoot: null,
    });
    expect(ending.exitCode).toBe(0);

    const rawLines = readHistoryLines(p);
    expect(rawLines).toHaveLength(1);
    const parsed: unknown = JSON.parse(rawLines[0] ?? "");
    expect(parsed).toMatchObject({
      installed: true,
      public: p.initial,
      status: "done",
      exitCode: 0,
    });
    expect(isPlainRecord(parsed) && "private" in parsed).toBe(false);
    expect(readHistory(p)[0]?.private).toBeUndefined();
  });

  test("non-applying pull (--check) does not create or append to pulls.jsonl", async () => {
    const p = pair();
    const checkFirst = await runPull(p, { apply: false, update: true });
    expect(checkFirst.exitCode).toBe(0);
    expect(fs.existsSync(historyFile(p))).toBe(false);

    const applied = await runPull(p, { apply: true });
    expect(applied.exitCode).toBe(0);
    expect(readHistory(p)).toHaveLength(1);

    const checkAfter = await runPull(p, { apply: false });
    expect(checkAfter.exitCode).toBe(0);
    expect(readHistory(p)).toHaveLength(1);
  });

  test("stopped and failed pulls before receipt record installed=false, omit unknown commits, and record started phases", async () => {
    // 1. Refused linked agent home (stops before lock).
    const pShadow = pair();
    const real = path.join(pShadow.root, "real");
    const shadow = path.join(pShadow.root, "shadow");
    fs.mkdirSync(real);
    fs.mkdirSync(shadow);
    fs.writeFileSync(path.join(real, "config.toml"), "");
    if (process.platform !== "win32") {
      fs.symlinkSync(
        path.join(real, "config.toml"),
        path.join(shadow, "config.toml"),
      );
      const ending = await runPull(pShadow, {
        apply: true,
        env: { ...ENV, CODEX_HOME: shadow },
      });
      expect(ending.exitCode).toBe(3);
      const [rec] = readHistory(pShadow);
      expect(rec).toMatchObject({
        installed: false,
        status: "stopped",
        exitCode: 3,
      });
      expect(rec?.public).toBeUndefined();
      expect(rec?.private).toBeUndefined();
      expect(rec?.phases.lockMs).toBeUndefined();
    }

    // 2. Lock timeout (stops while waiting for lock).
    const pLock = pair();
    fs.mkdirSync(pLock.state, { recursive: true });
    const lockOutcome = await runWithLock(
      withPullLock(
        path.join(pLock.state, "pull.lock"),
        0,
        { command: "holder", say: listener().say },
        Effect.promise(() => runPull(pLock, { apply: true, waitSeconds: 0 })),
      ),
    );
    expect(lockOutcome).toMatchObject({ success: { exitCode: 3 } });
    const [lockRec] = readHistory(pLock);
    expect(lockRec).toMatchObject({
      installed: false,
      status: "stopped",
      exitCode: 3,
    });
    expect(lockRec?.public).toBeUndefined();
    expect(lockRec?.private).toBeUndefined();
    expect(lockRec?.phases.lockMs).toBeGreaterThanOrEqual(0);
    expect(lockRec?.phases.cleanMs).toBeUndefined();

    // 3. Dirty checkout (stops in cleanMs before releaseCommits).
    const pDirty = pair();
    fs.writeFileSync(path.join(pDirty.public, "dirty.txt"), "untracked\n");
    const dirtyEnding = await runPull(pDirty, { apply: true });
    expect(dirtyEnding.exitCode).toBe(3);
    const [dirtyRec] = readHistory(pDirty);
    expect(dirtyRec).toMatchObject({
      installed: false,
      status: "stopped",
      exitCode: 3,
    });
    expect(dirtyRec?.public).toBeUndefined();
    expect(dirtyRec?.private).toBeUndefined();
    expect(dirtyRec?.phases.lockMs).toBeGreaterThanOrEqual(0);
    expect(dirtyRec?.phases.cleanMs).toBeGreaterThanOrEqual(0);
    expect(dirtyRec?.phases.prepareMs).toBeUndefined();
    expect(dirtyRec?.phases.syncMs).toBeUndefined();

    // 4. A clean checkout on another branch (stops in releaseCommits, which belongs to prepareMs).
    const pBranch = pair();
    gitIn(pBranch.public, "checkout", "--quiet", "-b", "side");
    expect((await runPull(pBranch, { apply: true })).exitCode).toBe(3);
    const [branchRec] = readHistory(pBranch);
    expect(branchRec).toMatchObject({ installed: false, status: "stopped" });
    expect(branchRec?.phases.cleanMs).toBeGreaterThanOrEqual(0);
    expect(branchRec?.phases.prepareMs).toBeGreaterThanOrEqual(0);
    expect(branchRec?.phases.syncMs).toBeUndefined();

    // 5. Sync exit 1, 2, 3.
    const pSync = pair();
    expect(
      (await runPull(pSync, { apply: true, sync: fakeSync(1).layer })).exitCode,
    ).toBe(1);
    expect(
      (await runPull(pSync, { apply: true, sync: fakeSync(2).layer })).exitCode,
    ).toBe(2);
    expect(
      (await runPull(pSync, { apply: true, sync: fakeSync(3).layer })).exitCode,
    ).toBe(3);

    const [rec1, rec2, rec3] = readHistory(pSync);
    expect(rec1).toMatchObject({
      installed: false,
      public: pSync.initial,
      private: pSync.privateInitial,
      status: "changes_remain",
      exitCode: 1,
    });
    expect(rec1?.phases.syncMs).toBeGreaterThanOrEqual(0);
    expect(rec1?.phases.postSyncMs).toBeGreaterThanOrEqual(0);
    expect(rec1?.phases.toolsMs).toBeGreaterThanOrEqual(0);
    expect(rec1?.phases.finalizeMs).toBeUndefined();

    expect(rec2).toMatchObject({
      installed: false,
      public: pSync.initial,
      private: pSync.privateInitial,
      status: "failed",
      exitCode: 2,
    });
    expect(rec2?.phases.syncMs).toBeGreaterThanOrEqual(0);
    expect(rec2?.phases.postSyncMs).toBeUndefined();
    expect(rec2?.phases.toolsMs).toBeUndefined();

    expect(rec3).toMatchObject({
      installed: false,
      public: pSync.initial,
      private: pSync.privateInitial,
      status: "stopped",
      exitCode: 3,
    });
    expect(rec3?.phases.syncMs).toBeGreaterThanOrEqual(0);
    expect(rec3?.phases.postSyncMs).toBeUndefined();

    // 6. Post-sync failure (failing scripts/deliver-agent.ts).
    const pPost = pair();
    commitRelease(
      pPost.private,
      "scripts/deliver-agent.ts",
      'console.error("deliver boom"); process.exit(1);\n',
    );
    const postEnding = await runPull(pPost, { apply: true });
    expect(postEnding.exitCode).toBe(1);
    const [postRec] = readHistory(pPost);
    expect(postRec).toMatchObject({
      installed: false,
      status: "changes_remain",
      exitCode: 1,
    });
    expect(postRec?.phases.postSyncMs).toBeGreaterThanOrEqual(0);
    expect(postRec?.phases.toolsMs).toBeGreaterThanOrEqual(0);
    expect(postRec?.phases.finalizeMs).toBeUndefined();

    // 7. Tools-after-sync failure.
    const pTools = pair();
    let calls = 0;
    const toolsEnding = await runPull(pTools, {
      apply: true,
      installTools: () =>
        ++calls === 2
          ? Effect.fail(new MiseInstallError({ message: "mise broke" }))
          : Effect.void,
    });
    expect(toolsEnding.exitCode).toBe(3);
    const [toolsRec] = readHistory(pTools);
    expect(toolsRec).toMatchObject({
      installed: false,
      status: "failed",
      exitCode: 3,
    });
    expect(toolsRec?.phases.toolsMs).toBeGreaterThanOrEqual(0);
    expect(toolsRec?.phases.finalizeMs).toBeUndefined();
  });

  test("pull that reaches receipt and then fails installed-tools writes installed=true, exitCode=1, and installedCheckMs", async () => {
    const p = pair();
    commitRelease(
      p.private,
      "scripts/check-installed.ts",
      'console.log(JSON.stringify({ summary: "1 broken", broken: ["codex"] }));\n',
    );
    const ending = await runPull(p, { apply: true, platform: "linux" });
    expect(ending.exitCode).toBe(1);
    expect(fs.existsSync(p.receipt)).toBe(true);

    const [rec] = readHistory(p);
    expect(rec).toMatchObject({
      installed: true,
      public: p.initial,
      private: p.head(p.private),
      status: "changes_remain",
      exitCode: 1,
    });
    expect(rec?.phases.finalizeMs).toBeGreaterThanOrEqual(0);
    expect(rec?.phases.installedCheckMs).toBeGreaterThanOrEqual(0);
  });

  test("interrupted pull via fiber interruption writes installed=false before receipt and records syncMs", async () => {
    const p = pair();
    const enteredSync = Promise.withResolvers<void>();
    const blockingSync = Layer.succeed(
      SyncStep,
      SyncStep.of({
        run: () =>
          Effect.sync(() => {
            enteredSync.resolve();
          }).pipe(Effect.andThen(Effect.never)),
      }),
    );
    const heard = listener();
    const fiber = Effect.runFork(
      pull({
        root: p.public,
        privateRoot: p.private,
        update: false,
        apply: true,
        notes: false,
        waitSeconds: 0,
        home: p.home,
        platform: "linux",
        env: ENV,
        command: "dotfiles pull --test",
        say: heard.say,
        syncStdout: "inherit",
        installTools: () => Effect.void,
        machineStarted: () => null,
        lockPollMs: 10,
        mcpLockPauseMs: 0,
      }).pipe(Effect.provide(Layer.mergeAll(ProcessLock.layer, blockingSync))),
    );
    await enteredSync.promise;
    await Bun.sleep(15);
    await Effect.runPromise(Fiber.interrupt(fiber));

    const [rec] = readHistory(p);
    expect(rec).toMatchObject({
      installed: false,
      public: p.initial,
      private: p.privateInitial,
      status: "stopped",
      exitCode: 130,
    });
    expect(rec?.phases.lockMs).toBeGreaterThanOrEqual(0);
    expect(rec?.phases.cleanMs).toBeGreaterThanOrEqual(0);
    expect(rec?.phases.prepareMs).toBeGreaterThanOrEqual(0);
    expect(rec?.phases.syncMs).toBeGreaterThanOrEqual(10);
    expect(rec?.phases.finalizeMs).toBeUndefined();
  });

  test.skipIf(process.platform === "win32")(
    "interrupted pull via SIGTERM after receipt writes installed=true and exitCode=143",
    async () => {
      const p = pair();
      const started = path.join(p.root, "check-started");
      commitRelease(
        p.private,
        "scripts/check-installed.ts",
        [
          'import * as fs from "node:fs";',
          `fs.writeFileSync(${JSON.stringify(started)}, "");`,
          "await Bun.sleep(3_600_000);",
        ].join("\n"),
      );
      const child = Bun.spawn(
        [
          bun,
          "-e",
          [
            `const { runPull } = await import(${JSON.stringify(path.join(import.meta.dir, "pull-fixtures.ts"))});`,
            `await runPull(${JSON.stringify(p)}, { apply: true });`,
          ].join("\n"),
        ],
        { stdout: "ignore", stderr: "ignore" },
      );
      try {
        const deadline = Date.now() + HANG_MS;
        while (!fs.existsSync(started) && Date.now() < deadline) {
          await Bun.sleep(20);
        }
        expect(fs.existsSync(started)).toBe(true);
        child.kill("SIGTERM");
        expect(await child.exited).not.toBe(0);
        const [rec] = readHistory(p);
        expect(rec).toMatchObject({
          installed: true,
          public: p.initial,
          private: p.head(p.private),
          status: "stopped",
          exitCode: 143,
        });
        expect(rec?.phases.finalizeMs).toBeGreaterThanOrEqual(0);
        expect(rec?.phases.installedCheckMs).toBeGreaterThanOrEqual(0);
      } finally {
        child.kill("SIGKILL");
      }
    },
  );

  test("pruning bounds pulls.jsonl to maxPullHistory keeping newest lines and leaving no .tmp files", async () => {
    expect(MAX_PULL_HISTORY).toBe(10_000);
    const p = pair();
    for (let i = 0; i < 3; i += 1) {
      const ending = await runPull(p, {
        apply: true,
        update: false,
        maxPullHistory: 2,
      });
      expect(ending.exitCode).toBe(0);
    }

    const records = readHistory(p);
    expect(records).toHaveLength(2);
    expect(records.at(-1)?.public).toBe(p.head(p.public));

    // Also verify appendPullHistory directly retains newest N in order.
    const state = tempDir("dotfiles-history-prune-");
    for (let i = 1; i <= 5; i += 1) {
      await Effect.runPromise(
        appendPullHistory(
          state,
          {
            start: `2026-12-27T00:00:0${String(i)}.000Z`,
            end: `2026-12-27T00:00:0${String(i)}.500Z`,
            installed: true,
            public: `sha-${String(i)}`,
            status: "done",
            exitCode: 0,
            phases: { lockMs: i },
          },
          { maxRecords: 2 },
        ).pipe(Effect.provide(ProcessLock.layer)),
      );
    }
    const kept = fs
      .readFileSync(path.join(state, "pulls.jsonl"), "utf8")
      .trim()
      .split("\n")
      .map((line) => decodeRecord(line));
    expect(kept.map((r) => r.public)).toEqual(["sha-4", "sha-5"]);

    // Atomic replacement leaves no temporary files behind in either state folder.
    for (const dir of [p.state, state]) {
      expect(
        fs.readdirSync(dir).filter((name) => name.includes(".tmp")),
      ).toEqual([]);
    }
  });

  test.each([Number.NaN, Number.POSITIVE_INFINITY])(
    "a limit of %p keeps the default number of lines",
    async (maxRecords) => {
      const state = tempDir("dotfiles-history-limit-");
      const file = path.join(state, "pulls.jsonl");
      fs.writeFileSync(file, "old\n".repeat(MAX_PULL_HISTORY));
      await Effect.runPromise(
        appendPullHistory(
          state,
          {
            start: "2026-12-27T00:00:01.000Z",
            end: "2026-12-27T00:00:02.000Z",
            installed: true,
            status: "done",
            exitCode: 0,
            phases: {},
          },
          { maxRecords },
        ).pipe(Effect.provide(ProcessLock.layer)),
      );
      const lines = fs.readFileSync(file, "utf8").trim().split("\n");
      expect(lines).toHaveLength(MAX_PULL_HISTORY);
      expect(lines.at(-1)).toContain("2026-12-27T00:00:01.000Z");
    },
  );

  test("appendPullHistory failure warns on stderr without turning exit 0 into exit 3", async () => {
    const p = pair();
    fs.mkdirSync(historyFile(p), { recursive: true });
    const heard = listener();
    const ending = await runPull(p, { apply: true, heard });
    expect(ending.exitCode).toBe(0);
    expect(
      heard.err.some((line) => line.startsWith("Pull record not written:")),
    ).toBe(true);
  });

  test("planSync and applySync report timings including hostReadsMs and profileHooksMs", async () => {
    const f = fixture();
    const firstPlan = await plan(f);
    expect(firstPlan.timings.totalMs).toBeGreaterThanOrEqual(0);
    expect(firstPlan.timings.hostReadsMs.codex).toBeGreaterThanOrEqual(0);
    expect(firstPlan.timings.diffMs).toBeGreaterThanOrEqual(0);
    expect(firstPlan.timings.inspectMs).toBeGreaterThanOrEqual(0);
    expect(firstPlan.timings.codexRuntimeMs).toBeGreaterThanOrEqual(0);
    expect(firstPlan.timings.profilePluginsMs).toBeGreaterThanOrEqual(0);
    expect(firstPlan.timings.profileHooksMs).toBeUndefined();

    const applied = await Effect.runPromise(
      applySync(f.setup, f.device, firstPlan, {
        configurations: f.configurations,
        validate: noValidation,
        validateProposed: noValidation,
        approvedHooks: null,
        runtimeMachine: "x86_64",
        observe: () => ({ codex: observe(f) }),
      }).pipe(Effect.provide(HOST_LAYERS)),
    );
    expect(applied.timings.totalMs).toBeGreaterThanOrEqual(0);
    expect(applied.timings.sweepMs).toBeGreaterThanOrEqual(0);
    expect(applied.timings.recheckMs).toBeGreaterThanOrEqual(0);
    expect(applied.timings.prepareMs).toBeGreaterThanOrEqual(0);
    expect(applied.timings.applyMs).toBeGreaterThanOrEqual(0);
    expect(applied.timings.verifyMs).toBeGreaterThanOrEqual(0);

    // Enable trusted hooks on kit and configure an account home sharing ~/.codex's cache so approvedHooks runs.
    reviseKit(f, {
      "hooks/hooks.json": JSON.stringify({
        hooks: {
          PreToolUse: [{ hooks: [{ type: "command", command: "true" }] }],
        },
      }),
    });
    const kit = f.setup.packages["kit"];
    if (kit?.codex === null || kit?.codex === undefined) {
      throw new Error("expected kit package");
    }
    lockKit(f, {
      ...kit,
      codex: { ...kit.codex, hooks: "trusted" },
    });
    await sync(f);

    const accountHome = path.join(
      f.roots.home,
      ".local",
      "share",
      "orca",
      "codex-accounts",
      "acct",
      "home",
    );
    const loadedKit = installed(f);
    if (loadedKit === null) {
      throw new Error("expected kit to be installed");
    }
    fs.cpSync(
      loadedKit,
      path.join(
        accountHome,
        "plugins",
        "cache",
        "personal",
        "kit",
        path.basename(loadedKit),
      ),
      { recursive: true },
    );
    write(
      path.join(accountHome, "config.toml"),
      '[plugins."kit@personal"]\nenabled = true\n',
    );
    f.setup = {
      ...f.setup,
      accountHomes: { linux: [".local/share/orca/codex-accounts/*/home"] },
    };

    let hookCalls = 0;
    const withHooks = await Effect.runPromise(
      planSync(f.setup, f.device, {
        configurations: f.configurations,
        observations: { codex: observe(f) },
        validate: noValidation,
        approvedHooks: () =>
          Effect.sleep("15 millis").pipe(
            Effect.map(() => {
              hookCalls += 1;
              return new Set<string>();
            }),
          ),
        runtimeMachine: "x86_64",
      }).pipe(Effect.provide(CommandRunner.layer)),
    );
    expect(hookCalls).toBe(1);
    expect(withHooks.timings.profileHooksMs).toBeGreaterThanOrEqual(10);
  });

  test.skipIf(process.platform === "win32")(
    "end-to-end dotfiles sync --ending propagates the timings of the sync into pulls.jsonl",
    async () => {
      const p = pair();
      const repoRoot = path.resolve(import.meta.dir, "../../..");
      const cliEntry = path.join(
        repoRoot,
        "packages",
        "cli",
        "src",
        "index.ts",
      );

      // Populate minimal public/private setup inside the pair so real `dotfiles sync` can run.
      for (const folder of ["packages", "repos", "skills"]) {
        commitRelease(p.public, `setup/${folder}/.keep`, "");
        commitRelease(p.private, `setup/${folder}/.keep`, "");
      }
      commitRelease(
        p.public,
        "setup/setup.toml",
        "schema = 1\npublic = true\n",
      );
      commitRelease(p.private, "setup/rules/AGENTS.md", "Shared rules.\n");

      const fakeHost = write(
        path.join(p.home, "fake-host"),
        `#!/bin/sh
echo '{"installed":[],"available":[]}'
`,
      );
      fs.chmodSync(fakeHost, 0o700);
      write(
        path.join(p.home, ".codex", "config.toml"),
        "[features]\nremote_plugin = false\n",
      );

      // Run the real CLI sync command via SyncStep to verify SyncEnding.timings -> pulls.jsonl.
      const capturedEndings: Array<SyncEnding> = [];
      const realSyncLayer = Layer.succeed(
        SyncStep,
        SyncStep.of({
          run: (request) =>
            Effect.sync(() => {
              const endingPath = path.join(p.root, "real-sync-ending.json");
              const child = Bun.spawnSync(
                [
                  process.execPath,
                  cliEntry,
                  "sync",
                  "--public",
                  path.join(request.root, "setup"),
                  "--private",
                  path.join(request.privateRoot ?? "", "setup"),
                  "--apply",
                  "--ending",
                  endingPath,
                ],
                {
                  cwd: repoRoot,
                  env: {
                    ...ENV,
                    HOME: p.home,
                    APPDATA: p.home,
                    LOCALAPPDATA: p.home,
                    CODEX_CLI: fakeHost,
                    CLAUDE_CLI: fakeHost,
                  },
                  stdout: "pipe",
                  stderr: "pipe",
                },
              );
              expect(child.exitCode).toBe(0);
              const parsed = decodeSyncEnding(
                fs.readFileSync(endingPath, "utf8"),
              );
              capturedEndings.push(parsed);
              return parsed;
            }),
        }),
      );

      const ending = await runPull(p, {
        apply: true,
        sync: realSyncLayer,
      });
      expect(ending.exitCode).toBe(0);

      expect(capturedEndings).toHaveLength(1);
      const syncTimings = capturedEndings[0]?.timings;
      expect(syncTimings).toBeDefined();
      expect(syncTimings?.planMs).toBeGreaterThanOrEqual(0);
      expect(syncTimings?.hostReadsMs["claude"]).toBeGreaterThanOrEqual(0);
      expect(syncTimings?.hostReadsMs["codex"]).toBeGreaterThanOrEqual(0);
      expect(syncTimings?.recheckMs).toBeGreaterThanOrEqual(0);
      expect(syncTimings?.prepareMs).toBeGreaterThanOrEqual(0);
      expect(syncTimings?.applyMs).toBeGreaterThanOrEqual(0);
      expect(syncTimings?.verifyMs).toBeGreaterThanOrEqual(0);

      const [rec] = readHistory(p);
      expect(rec).toMatchObject({
        installed: true,
        status: "done",
        exitCode: 0,
      });
      expect(Object.keys(syncTimings?.verifyHostReadsMs ?? {}).sort()).toEqual([
        "claude",
        "codex",
      ]);
      if (syncTimings === undefined) throw new Error("expected timings");
      const { prepareMs, ...sameName } = syncTimings;
      expect(rec?.phases).toMatchObject({
        ...sameName,
        syncPrepareMs: prepareMs,
      });
    },
  );
});
