import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { Effect, Layer, Result, Schema } from "effect";
import { AgentBunError, PullError, SyncStep } from "../src/index.ts";
import type { SyncRequest } from "../src/index.ts";
import { pruneStaleIsolatedNodeModules, quoteCommandArg } from "../src/pull.ts";
import {
  bun,
  commit,
  commitRelease,
  failureMessage as failure,
  listener,
  Pair,
  readPullRun,
  recordingBunSync,
  runIdOf,
  runPull,
  tempRoot,
} from "./pull-fixtures.ts";

// Each case runs git and child processes, which take seconds on a Windows runner.
setDefaultTimeout(60_000);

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

describe("the Bun sync step", () => {
  const ENTRY = path.join("packages", "cli", "src", "index.ts");

  async function sync(
    root: string,
    text: string,
    request: Partial<SyncRequest> = {},
  ) {
    const entry = path.join(root, ENTRY);
    fs.mkdirSync(path.dirname(entry), { recursive: true });
    fs.writeFileSync(entry, text);
    return Effect.runPromise(
      Effect.result(
        Effect.gen(function* () {
          const step = yield* SyncStep;
          return yield* step.run({
            installRoot: root,
            root,
            privateRoot: null,
            state: path.join(root, "state"),
            apply: false,
            notes: false,
            timeoutSeconds: 60,
            stdout: "inherit",
            ...request,
          });
        }).pipe(Effect.provide(SyncStep.bun)),
      ),
    );
  }

  test("the status a Bun sync recorded before it exited 0 is the step's result", async () => {
    const root = tempRoot();
    for (const status of [0, 1, 2, 3] as const) {
      expect(await sync(root, recordingBunSync(status))).toEqual(
        Result.succeed({ status }),
      );
    }
    const newer = { stop: "reason from the sync", addedLater: true };
    expect(await sync(root, recordingBunSync(3, "", newer))).toEqual(
      Result.succeed({ status: 3, stop: newer.stop }),
    );
    fs.rmSync(root, { recursive: true, force: true });
  });

  test("a Bun sync that did not end by recording its status is a stop that names its exit", async () => {
    const root = tempRoot();
    const crashed =
      "dotfiles sync exited 1 without recording how it ended, as after a crash or a kill; ";
    for (const [text, head] of [
      ['throw new Error("a stand-in sync that crashes");\n', crashed],
      ["process.exit(1);\n", crashed],
      [
        "process.exit(0);\n",
        "dotfiles sync exited 0 without recording how it ended; ",
      ],
      [
        recordingBunSync(1, "process.exit(1);"),
        "dotfiles sync recorded status 1 and then exited 1; ",
      ],
      [
        recordingBunSync(0, "process.exit(2);"),
        "dotfiles sync recorded status 0 and then exited 2; ",
      ],
    ] as const) {
      const stop = failure(await sync(root, text));
      expect(stop).toStartWith(head);
      expect(stop).toEndWith("; its own output above, if any, says why");
    }
    const unreadable =
      "dotfiles sync exited 0, and its record of how it ended cannot be read: ";
    for (const status of [true, "0", 4]) {
      expect(failure(await sync(root, recordingBunSync(status)))).toStartWith(
        unreadable,
      );
    }
    for (const record of ["{", "null", "[0]"]) {
      expect(
        failure(
          await sync(
            root,
            recordingBunSync(
              0,
              `fs.writeFileSync(ending, ${JSON.stringify(record)}, "utf8");`,
            ),
          ),
        ),
      ).toStartWith(unreadable);
    }
    fs.rmSync(root, { recursive: true, force: true });
  });

  test.skipIf(process.platform === "win32")(
    "a Bun sync a signal ends is named by minus the signal's number",
    async () => {
      const root = tempRoot();
      expect(
        failure(await sync(root, 'process.kill(process.pid, "SIGKILL");\n')),
      ).toStartWith(
        "dotfiles sync exited -9 without recording how it ended, as after a crash or a kill; ",
      );
      fs.rmSync(root, { recursive: true, force: true });
    },
  );

  test("a Bun sync past its time limit stops naming the command and timeout", async () => {
    const root = tempRoot();
    const stop = failure(
      await sync(root, "await Bun.sleep(30_000);\n", { timeoutSeconds: 1 }),
    );
    const repr = (text: string) => `'${text.replaceAll("\\", "\\\\")}'`;
    const head = [
      bun,
      path.join(root, ENTRY),
      "sync",
      "--public",
      path.join(root, "setup"),
      "--check",
      "--public-only",
      "--ending",
    ]
      .map(repr)
      .join(", ");
    expect(stop).toStartWith(`Command '[${head}, `);
    expect(stop).toEndWith(`ending.json']' timed out after 1 seconds`);
    fs.rmSync(root, { recursive: true, force: true });
  });

  test("quoteCommandArg escapes Windows backslashes and embedded single quotes on every OS", () => {
    expect(quoteCommandArg("C:\\Users\\runner\\bun.exe")).toBe(
      "'C:\\\\Users\\\\runner\\\\bun.exe'",
    );
    expect(quoteCommandArg("it's")).toBe("'it\\'s'");
  });

  test("the record's folder goes whether the Bun sync ended well or not, and so does one left over a day ago", async () => {
    const root = tempRoot();
    const records = path.join(root, "state", "sync-endings");
    for (const [name, ageSeconds] of [
      ["sync-old", 86_400 + 60],
      ["sync-young", 86_400 - 3600],
    ] as const) {
      fs.mkdirSync(path.join(records, name), { recursive: true });
      const then = Date.now() / 1000 - ageSeconds;
      fs.utimesSync(path.join(records, name), then, then);
    }
    expect(await sync(root, recordingBunSync(2))).toEqual(
      Result.succeed({ status: 2 }),
    );
    await sync(root, recordingBunSync(2, "process.exit(1);"));
    expect(fs.readdirSync(records)).toEqual(["sync-young"]);
    fs.rmSync(root, { recursive: true, force: true });
  });

  test("the Bun sync gets the caller's mode, checkouts, notes, and ending path", async () => {
    const root = tempRoot();
    const outFile = path.join(root, "arguments.json");
    const keep = `fs.writeFileSync(${JSON.stringify(outFile)}, JSON.stringify(process.argv.slice(2)), "utf8");`;
    const privateRoot = path.join(root, "private");
    await sync(root, recordingBunSync(0, keep), {
      privateRoot,
      apply: true,
      notes: true,
    });
    const kept = () =>
      Schema.decodeUnknownSync(Schema.Array(Schema.String), {
        onExcessProperty: "error",
      })(JSON.parse(fs.readFileSync(outFile, "utf8")));
    let args = kept();
    expect(args[0]).toBe("sync");
    expect(args[args.indexOf("--public") + 1]).toBe(path.join(root, "setup"));
    expect(args[args.indexOf("--private") + 1]).toBe(
      path.join(privateRoot, "setup"),
    );
    expect(
      ["--apply", "--notes", "--check"].map((flag) => args.includes(flag)),
    ).toEqual([true, true, false]);
    expect(args[args.indexOf("--ending") + 1]).toStartWith(
      path.join(root, "state", "sync-endings", "sync-"),
    );
    await sync(root, recordingBunSync(0, keep));
    args = kept();
    expect(args[0]).toBe("sync");
    expect(
      ["--check", "--apply", "--private", "--notes", "--public-only"].map(
        (flag) => args.includes(flag),
      ),
    ).toEqual([true, false, false, false, true]);
    fs.rmSync(root, { recursive: true, force: true });
  });

  test("pull --update --apply runs the newly fast-forwarded release's Bun sync CLI end to end", async () => {
    const p = pair();
    const marker = path.join(p.root, "applied-args.json");
    commit(
      p.publicOrigin,
      "packages/cli/src/index.ts",
      recordingBunSync(
        0,
        `fs.writeFileSync(${JSON.stringify(marker)}, JSON.stringify(process.argv.slice(2)), "utf8");`,
      ),
    );
    const ending = await runPull(p, {
      update: true,
      apply: true,
      sync: SyncStep.bun,
    });
    expect([ending.exitCode, ending.status]).toEqual([0, "in-step"]);
    const args = Schema.decodeUnknownSync(Schema.Array(Schema.String), {
      onExcessProperty: "error",
    })(JSON.parse(fs.readFileSync(marker, "utf8")));
    expect(args[0]).toBe("sync");
    expect(args).toContain("--apply");
    expect(fs.existsSync(p.receipt)).toBe(true);
  });

  test("pull --apply syncs public bun.lock before sync.run, private bun.lock before deliver-agent, skips when unchanged, and binds stamps to repoRoot", async () => {
    const p = pair();
    const orderFile = path.join(p.root, "order.log");
    commitRelease(p.public, ".gitignore", "node_modules/\n");
    commitRelease(p.private, ".gitignore", "node_modules/\n");
    commitRelease(p.public, "bun.lock", '{"lockfileVersion":1,"v":1}\n');
    commitRelease(p.private, "bun.lock", '{"lockfileVersion":1,"priv":1}\n');
    commitRelease(
      p.private,
      "scripts/deliver-agent.ts",
      [
        'import * as fs from "node:fs";',
        `fs.appendFileSync(${JSON.stringify(orderFile)}, "deliver-agent\\n", "utf8");`,
        'console.log(JSON.stringify({ digest: "abcdef0123456789" }));',
        "",
      ].join("\n"),
    );

    const installs: Array<{ readonly root: string; readonly label: string }> =
      [];
    const fakeInstallDeps = (repoRoot: string, label: "public" | "private") =>
      Effect.sync(() => {
        const destination = fs.realpathSync(
          path.join(repoRoot, "node_modules"),
        );
        installs.push({ root: path.dirname(destination), label });
        fs.appendFileSync(orderFile, `bun-deps-${label}\n`, "utf8");
        fs.writeFileSync(
          path.join(repoRoot, "node_modules", "installed"),
          label,
        );
      });
    const orderingSync = Layer.succeed(SyncStep, {
      run: () =>
        Effect.sync(() => {
          fs.appendFileSync(orderFile, "sync\n", "utf8");
          return { status: 0 as const, counts: {}, issues: [] };
        }),
    });

    // (c) Skips on --check
    const checkEnding = await runPull(p, {
      apply: false,
      installDeps: fakeInstallDeps,
      sync: orderingSync,
    });
    expect(checkEnding.exitCode).toBe(0);
    expect(installs).toEqual([]);
    expect(checkEnding.steps.map(({ step }) => step)).not.toContain(
      "bun-deps-public",
    );
    expect(checkEnding.steps.map(({ step }) => step)).not.toContain(
      "bun-deps-private",
    );
    fs.rmSync(orderFile, { force: true });

    // (a) + (b) First --apply installs public BEFORE sync.run and private BEFORE deliver-agent
    const heardFirst = listener();
    const firstEnding = await runPull(p, {
      apply: true,
      installDeps: fakeInstallDeps,
      sync: orderingSync,
      heard: heardFirst,
    });
    expect(firstEnding.exitCode).toBe(0);
    expect(installs).toEqual([
      { root: p.public, label: "public" },
      { root: p.private, label: "private" },
    ]);
    expect(fs.readFileSync(orderFile, "utf8").trim().split("\n")).toEqual([
      "bun-deps-public",
      "sync",
      "bun-deps-private",
      "deliver-agent",
    ]);
    expect(
      fs.readFileSync(path.join(p.state, "bun-lock-public.sha256"), "utf8"),
    ).toContain(path.resolve(p.public));
    expect(
      fs.readFileSync(path.join(p.state, "bun-lock-private.sha256"), "utf8"),
    ).toContain(path.resolve(p.private));
    expect(fs.existsSync(p.receipt)).toBe(true);

    // Repeat --apply skips when bun.lock digest, repoRoot, and node_modules all match
    installs.length = 0;
    const secondEnding = await runPull(p, {
      apply: true,
      installDeps: fakeInstallDeps,
    });
    expect(secondEnding.exitCode).toBe(0);
    expect(installs).toEqual([]);
    expect(secondEnding.steps.map(({ step }) => step)).not.toContain(
      "bun-deps-public",
    );
    expect(secondEnding.steps.map(({ step }) => step)).not.toContain(
      "bun-deps-private",
    );

    // Stamp is bound to repoRoot: a different checkout with identical bun.lock still runs install
    const altPublic = path.join(p.root, "alt-public");
    fs.cpSync(p.public, altPublic, { recursive: true });
    installs.length = 0;
    const altEnding = await runPull(p, {
      root: altPublic,
      apply: true,
      installDeps: fakeInstallDeps,
    });
    expect(altEnding.exitCode).toBe(0);
    expect(installs).toEqual([{ root: altPublic, label: "public" }]);

    // Returning to the original public checkout with its older node_modules re-syncs because stamp moved to altPublic
    installs.length = 0;
    const backEnding = await runPull(p, {
      apply: true,
      installDeps: fakeInstallDeps,
    });
    expect(backEnding.exitCode).toBe(0);
    expect(installs).toEqual([{ root: p.public, label: "public" }]);

    // Changing private bun.lock triggers only private install
    installs.length = 0;
    commitRelease(p.private, "bun.lock", '{"lockfileVersion":1,"priv":2}\n');
    const thirdEnding = await runPull(p, {
      apply: true,
      installDeps: fakeInstallDeps,
    });
    expect(thirdEnding.exitCode).toBe(0);
    expect(installs).toEqual([{ root: p.private, label: "private" }]);

    // Removing node_modules re-triggers install even when bun.lock is unchanged
    installs.length = 0;
    fs.rmSync(path.join(p.public, "node_modules"), {
      recursive: true,
      force: true,
    });
    const fourthEnding = await runPull(p, {
      apply: true,
      installDeps: fakeInstallDeps,
    });
    expect(fourthEnding.exitCode).toBe(0);
    expect(installs).toEqual([{ root: p.public, label: "public" }]);
  });

  test("a failing private Bun dependency sync skips deliver-agent and reconcile-hooks and withholds last-applied.json", async () => {
    const p = pair();
    const ranMarker = path.join(p.root, "ran.log");
    commitRelease(p.private, "bun.lock", '{"lockfileVersion":1,"priv":1}\n');
    commitRelease(
      p.private,
      "scripts/deliver-agent.ts",
      [
        'import * as fs from "node:fs";',
        `fs.appendFileSync(${JSON.stringify(ranMarker)}, "deliver-agent\\n", "utf8");`,
        'console.log(JSON.stringify({ digest: "abcdef0123456789" }));',
        "",
      ].join("\n"),
    );
    commitRelease(
      p.private,
      "scripts/reconcile-hooks.ts",
      [
        'import * as fs from "node:fs";',
        `fs.appendFileSync(${JSON.stringify(ranMarker)}, "reconcile-hooks\\n", "utf8");`,
        "",
      ].join("\n"),
    );
    const heard = listener();
    const ending = await runPull(p, {
      apply: true,
      heard,
      installDeps: (_repoRoot, label) =>
        Effect.fail(
          new PullError({ message: `frozen lockfile mismatch in ${label}` }),
        ),
    });
    expect(ending.exitCode).toBe(1);
    expect(ending.steps).toContainEqual({
      step: "bun-deps-private",
      outcome: "failed",
      detail: "frozen lockfile mismatch in private",
    });
    expect(ending.steps.map(({ step }) => step)).not.toContain("agent-bundle");
    expect(ending.steps.map(({ step }) => step)).not.toContain(
      "hooks-reconcile",
    );
    expect(fs.existsSync(ranMarker)).toBe(false);
    expect(heard.err).toContain(
      "Bun dependencies not synced (private): frozen lockfile mismatch in private",
    );
    expect(heard.err.join("\n")).toContain(
      "Bun dependency sync failed; the pair is not recorded as applied",
    );
    expect(fs.existsSync(p.receipt)).toBe(false);
    expect(fs.existsSync(path.join(p.state, "bun-lock-private.sha256"))).toBe(
      false,
    );
  });

  test("defaultInstallDeps propagates non-zero stderr, handles spawn failure, enforces timeout, and succeeds via subprocess", async () => {
    // 1. Non-zero exit with stderr propagation
    const pFail = pair();
    commitRelease(pFail.private, ".gitignore", "node_modules/\n");
    commitRelease(
      pFail.private,
      "bun.lock",
      '{"lockfileVersion":1,"case":"fail"}\n',
    );
    const heardFail = listener();
    const failEnding = await runPull(pFail, {
      apply: true,
      heard: heardFail,
      installDepsCommand: [
        bun,
        "-e",
        'console.error("lockfile out of date"); process.exit(1);',
      ],
    });
    expect(failEnding.exitCode).toBe(1);
    expect(failEnding.steps).toContainEqual({
      step: "bun-deps-private",
      outcome: "failed",
      detail: "lockfile out of date",
    });
    expect(heardFail.err).toContain(
      "Bun dependencies not synced (private): lockfile out of date",
    );
    expect(fs.existsSync(pFail.receipt)).toBe(false);

    // 2. Spawn failure (nonexistent executable)
    const pSpawn = pair();
    commitRelease(pSpawn.private, ".gitignore", "node_modules/\n");
    commitRelease(
      pSpawn.private,
      "bun.lock",
      '{"lockfileVersion":1,"case":"spawn"}\n',
    );
    const heardSpawn = listener();
    const spawnEnding = await runPull(pSpawn, {
      apply: true,
      heard: heardSpawn,
      installDepsCommand: [
        path.join(pSpawn.root, "missing-bun-binary-never-exists"),
      ],
    });
    expect(spawnEnding.exitCode).toBe(1);
    const spawnStep = spawnEnding.steps.find(
      ({ step }) => step === "bun-deps-private",
    );
    expect(spawnStep?.outcome).toBe("failed");
    expect(spawnStep?.detail).toContain("did not start:");
    expect(fs.existsSync(pSpawn.receipt)).toBe(false);

    // 3. Timeout enforcement
    const pTimeout = pair();
    commitRelease(pTimeout.private, ".gitignore", "node_modules/\n");
    commitRelease(
      pTimeout.private,
      "bun.lock",
      '{"lockfileVersion":1,"case":"timeout"}\n',
    );
    const heardTimeout = listener();
    const timeoutEnding = await runPull(pTimeout, {
      apply: true,
      heard: heardTimeout,
      installDepsTimeoutSeconds: 0.2,
      installDepsCommand: [bun, "-e", "await Bun.sleep(5000);"],
    });
    expect(timeoutEnding.exitCode).toBe(1);
    expect(timeoutEnding.steps).toContainEqual({
      step: "bun-deps-private",
      outcome: "failed",
      detail: "timed out after 0.2 seconds",
    });
    expect(fs.existsSync(pTimeout.receipt)).toBe(false);

    // 4. Successful subprocess execution creates node_modules in cwd and writes stamp
    const pOk = pair();
    commitRelease(pOk.private, ".gitignore", "node_modules/\n");
    commitRelease(
      pOk.private,
      "bun.lock",
      '{"lockfileVersion":1,"case":"ok"}\n',
    );
    const okEnding = await runPull(pOk, {
      apply: true,
      installDepsCommand: [
        bun,
        "-e",
        'import * as fs from "node:fs"; fs.mkdirSync("node_modules", { recursive: true });',
      ],
    });
    expect(okEnding.exitCode).toBe(0);
    expect(okEnding.steps.some(({ step }) => step === "bun-deps-private")).toBe(
      true,
    );
    expect(fs.existsSync(path.join(pOk.private, "node_modules"))).toBe(true);
    expect(fs.existsSync(pOk.receipt)).toBe(true);
  });

  test("pull runs agent-bun after home-files when ~/.config/agent-bun is delivered, and skips cleanly when absent", async () => {
    // 1. Absent ~/.config/agent-bun: skipped cleanly (no agent-bun step recorded)
    const pAbsent = pair();
    const absentEnding = await runPull(pAbsent, { apply: true });
    expect(absentEnding.exitCode).toBe(0);
    expect(absentEnding.steps.some(({ step }) => step === "agent-bun")).toBe(
      false,
    );

    // 2. Delivered ~/.config/agent-bun: runs right after home-files, materializes shims, and is idempotent
    const p = pair();
    commitRelease(
      p.private,
      "config/agent-env/home/.config/agent-bun/package.json",
      `${JSON.stringify({ name: "agent-bun", dependencies: { "fake-effect": "1.0.0" } }, null, 2)}\n`,
    );
    commitRelease(
      p.private,
      "config/agent-env/home/.config/agent-bun/bun.lock",
      '{"lockfileVersion":1}\n',
    );

    let installCalls = 0;
    const fakeAgentBunInstall = (targetDir: string) =>
      Effect.sync(() => {
        installCalls += 1;
        const pkgDir = path.join(targetDir, "node_modules", "fake-effect");
        fs.mkdirSync(path.join(pkgDir, "dist", "testing"), { recursive: true });
        fs.writeFileSync(
          path.join(pkgDir, "dist", "index.js"),
          'export const v = "root";\n',
        );
        fs.writeFileSync(
          path.join(pkgDir, "dist", "testing", "index.js"),
          'export const t = "testing";\n',
        );
        fs.writeFileSync(
          path.join(pkgDir, "package.json"),
          JSON.stringify({
            name: "fake-effect",
            type: "module",
            exports: {
              ".": "./dist/index.js",
              "./testing": "./dist/testing/index.js",
            },
          }),
        );
      });

    const firstApply = await runPull(p, {
      apply: true,
      agentBunInstall: fakeAgentBunInstall,
    });
    expect(firstApply.exitCode).toBe(0);
    expect(installCalls).toBe(1);
    const homeIdx = firstApply.steps.findIndex(
      ({ step }) => step === "home-files",
    );
    const agentBunIdx = firstApply.steps.findIndex(
      ({ step }) => step === "agent-bun",
    );
    expect(homeIdx).toBeGreaterThanOrEqual(0);
    expect(agentBunIdx).toBe(homeIdx + 1);
    expect(firstApply.steps[agentBunIdx]?.outcome).toBe("done");
    expect(
      fs.existsSync(
        path.join(
          p.home,
          ".local",
          "share",
          "agent-bun",
          "node_modules",
          "fake-effect",
          "testing",
          "package.json",
        ),
      ),
    ).toBe(true);
    expect(fs.existsSync(p.receipt)).toBe(true);

    // Repeat apply skips re-install when up to date
    const secondApply = await runPull(p, {
      apply: true,
      agentBunInstall: fakeAgentBunInstall,
    });
    expect(secondApply.exitCode).toBe(0);
    expect(installCalls).toBe(1);
    expect(secondApply.steps).toContainEqual({
      step: "agent-bun",
      outcome: "done",
      detail: "up to date",
    });

    // Check mode reports pending changes when lockfile changes
    commitRelease(
      p.private,
      "config/agent-env/home/.config/agent-bun/bun.lock",
      '{"lockfileVersion":1,"rev":2}\n',
    );
    fs.writeFileSync(
      path.join(p.home, ".config", "agent-bun", "bun.lock"),
      '{"lockfileVersion":1,"rev":2}\n',
    );
    const checkChanged = await runPull(p, {
      apply: false,
      agentBunInstall: fakeAgentBunInstall,
    });
    expect(checkChanged.exitCode).toBe(1);
    expect(checkChanged.steps).toContainEqual({
      step: "agent-bun",
      outcome: "changes",
      detail: "config or lockfile changed",
    });
    expect(installCalls).toBe(1);
  });

  test("pull withholds last-applied.json on agent-bun failure, and skips agent-bun on public-only or home-files failure", async () => {
    // 1. Failing agent-bun step returns exit 1, records failure/attention, and withholds last-applied.json
    const pFail = pair();
    commitRelease(
      pFail.private,
      "config/agent-env/home/.config/agent-bun/package.json",
      `${JSON.stringify({ name: "agent-bun", dependencies: { "fake-effect": "1.0.0" } }, null, 2)}\n`,
    );
    commitRelease(
      pFail.private,
      "config/agent-env/home/.config/agent-bun/bun.lock",
      '{"lockfileVersion":1}\n',
    );
    const heardFail = listener();
    const failEnding = await runPull(pFail, {
      runId: runIdOf("agent-bun-fail"),
      apply: true,
      heard: heardFail,
      agentBunInstall: () =>
        Effect.fail(new AgentBunError({ message: "simulated install boom" })),
    });
    expect(failEnding.exitCode).toBe(1);
    expect(
      failEnding.steps.find(({ step }) => step === "agent-bun")?.outcome,
    ).toBe("failed");
    const failRun = readPullRun(pFail, "agent-bun-fail");
    if (failRun.status === "running") {
      throw new Error("expected finished pull run receipt");
    }
    expect(failRun.attention.some(({ step }) => step === "agent-bun")).toBe(
      true,
    );
    expect(heardFail.err.join("\n")).toContain("agent-bun dependency sync");
    expect(fs.existsSync(pFail.receipt)).toBe(false);

    // 2. --public-only (privateRoot: null) skips agent-bun even when ~/.config/agent-bun exists in home
    const pPub = pair();
    const pubConfigDir = path.join(pPub.home, ".config", "agent-bun");
    fs.mkdirSync(pubConfigDir, { recursive: true });
    fs.writeFileSync(
      path.join(pubConfigDir, "package.json"),
      '{"name":"agent-bun","dependencies":{}}\n',
    );
    fs.writeFileSync(path.join(pubConfigDir, "bun.lock"), "{}\n");
    let pubInstallCalls = 0;
    const pubEnding = await runPull(pPub, {
      apply: true,
      privateRoot: null,
      agentBunInstall: () =>
        Effect.sync(() => {
          pubInstallCalls += 1;
        }),
    });
    expect(pubEnding.exitCode).toBe(0);
    expect(pubInstallCalls).toBe(0);
    expect(pubEnding.steps.some(({ step }) => step === "agent-bun")).toBe(
      false,
    );

    // 3. When home-files fails, agent-bun does not run
    const pHomeFail = pair();
    const homeFailConfigDir = path.join(pHomeFail.home, ".config", "agent-bun");
    fs.mkdirSync(homeFailConfigDir, { recursive: true });
    fs.writeFileSync(
      path.join(homeFailConfigDir, "package.json"),
      '{"name":"agent-bun","dependencies":{}}\n',
    );
    fs.writeFileSync(path.join(homeFailConfigDir, "bun.lock"), "{}\n");
    fs.mkdirSync(pHomeFail.state, { recursive: true });
    fs.writeFileSync(path.join(pHomeFail.state, "home-files.json"), "{invalid");
    let gatedInstallCalls = 0;
    const homeFailEnding = await runPull(pHomeFail, {
      apply: true,
      agentBunInstall: () =>
        Effect.sync(() => {
          gatedInstallCalls += 1;
        }),
    });
    expect(homeFailEnding.exitCode).toBe(1);
    expect(gatedInstallCalls).toBe(0);
    expect(homeFailEnding.steps.some(({ step }) => step === "agent-bun")).toBe(
      false,
    );
  });

  test("pruneStaleIsolatedNodeModules removes only undeclared .bun symlinks and their .bin shims, and fails closed on incomplete manifests", () => {
    const dir = tempRoot();
    try {
      const linkType: "junction" | "dir" =
        process.platform === "win32" ? "junction" : "dir";
      const nm = path.join(dir, "node_modules");
      const bunStore = path.join(nm, ".bun");
      const binDir = path.join(nm, ".bin");
      fs.mkdirSync(path.join(dir, "packages", "app"), { recursive: true });
      fs.mkdirSync(path.join(dir, "packages", "ws-extra"), { recursive: true });
      fs.mkdirSync(binDir, { recursive: true });

      fs.writeFileSync(
        path.join(dir, "package.json"),
        JSON.stringify({
          name: "repo-root",
          workspaces: ["packages/*"],
          dependencies: {
            effect: "4.2.1",
            "@effect/platform-bun": "4.2.1",
          },
          devDependencies: {
            "effect-config": "1.0.0",
          },
        }),
      );
      fs.writeFileSync(
        path.join(dir, "packages", "app", "package.json"),
        JSON.stringify({
          name: "@repo/app",
          dependencies: { "ws-dep": "1.0.0" },
        }),
      );
      fs.writeFileSync(
        path.join(dir, "packages", "ws-extra", "package.json"),
        JSON.stringify({ name: "ws-extra" }),
      );

      const makeBunPkg = (storeKey: string, pkgName: string) => {
        const target = path.join(bunStore, storeKey, "node_modules", pkgName);
        fs.mkdirSync(target, { recursive: true });
        return target;
      };
      const linkPkg = (pkgName: string, target: string) => {
        const dest = path.join(nm, ...pkgName.split("/"));
        fs.mkdirSync(path.dirname(dest), { recursive: true });
        const rel =
          process.platform === "win32"
            ? target
            : path.relative(path.dirname(dest), target);
        fs.symlinkSync(rel, dest, linkType);
      };

      // Declared packages (must survive)
      linkPkg("effect", makeBunPkg("effect@4.2.1", "effect"));
      linkPkg(
        "@effect/platform-bun",
        makeBunPkg("@effect+platform-bun@4.2.1", "@effect/platform-bun"),
      );
      linkPkg(
        "effect-config",
        makeBunPkg("effect-config@1.0.0", "effect-config"),
      );
      linkPkg("ws-dep", makeBunPkg("ws-dep@1.0.0", "ws-dep"));

      // Stale undeclared packages pointing into .bun (must be pruned)
      linkPkg("typescript", makeBunPkg("typescript@7.0.2", "typescript"));
      linkPkg("oxlint", makeBunPkg("oxlint@1.97.0", "oxlint"));
      linkPkg(
        "@effect/tsgo",
        makeBunPkg("@effect+tsgo@0.77.1", "@effect/tsgo"),
      );
      linkPkg(
        "@oxlint/binding",
        makeBunPkg("@oxlint+binding@1.97.0", "@oxlint/binding"),
      );

      // Dangling stale symlink whose .bun target was already removed (must still be pruned on POSIX)
      const danglingTarget = path.join(
        bunStore,
        "oxlint-tsgolint@7.0.2009",
        "node_modules",
        "oxlint-tsgolint",
      );
      if (process.platform !== "win32") {
        fs.symlinkSync(
          path.relative(nm, danglingTarget),
          path.join(nm, "oxlint-tsgolint"),
        );
      } else {
        linkPkg(
          "oxlint-tsgolint",
          makeBunPkg("oxlint-tsgolint@7.0.2009", "oxlint-tsgolint"),
        );
      }

      // Non-.bun entries (real folder + external symlink: must never be pruned)
      fs.mkdirSync(path.join(nm, "manual-dir"), { recursive: true });
      const externalTarget = path.join(dir, "external-pkg");
      fs.mkdirSync(externalTarget, { recursive: true });
      fs.symlinkSync(
        process.platform === "win32"
          ? externalTarget
          : path.relative(nm, externalTarget),
        path.join(nm, "external-link"),
        linkType,
      );

      // .bin shims (POSIX symlinks)
      if (process.platform !== "win32") {
        fs.symlinkSync(
          "../effect-config/dist/effect-tsgo.js",
          path.join(binDir, "effect-tsgo"),
        );
        fs.symlinkSync("../typescript/bin/tsc", path.join(binDir, "tsc"));
        fs.symlinkSync("../oxlint/bin/oxlint", path.join(binDir, "oxlint"));
        fs.symlinkSync(
          "../oxlint-tsgolint/bin/tsgolint.js",
          path.join(binDir, "tsgolint"),
        );
        fs.symlinkSync(
          "../@oxlint/binding/bin/bind.js",
          path.join(binDir, "oxlint-bind"),
        );
      }

      const pruned = pruneStaleIsolatedNodeModules(dir, nm);
      expect(pruned).toEqual([
        "@effect/tsgo",
        "@oxlint/binding",
        "oxlint",
        "oxlint-tsgolint",
        "typescript",
      ]);

      // Declared and non-.bun entries survived
      expect(fs.existsSync(path.join(nm, "effect"))).toBe(true);
      expect(fs.existsSync(path.join(nm, "@effect", "platform-bun"))).toBe(
        true,
      );
      expect(fs.existsSync(path.join(nm, "effect-config"))).toBe(true);
      expect(fs.existsSync(path.join(nm, "ws-dep"))).toBe(true);
      expect(fs.existsSync(path.join(nm, "manual-dir"))).toBe(true);
      expect(fs.existsSync(path.join(nm, "external-link"))).toBe(true);

      // Stale symlinks and empty @oxlint scope dir are gone; .bun store targets stay untouched
      expect(fs.lstatSync(path.join(nm, "@effect")).isDirectory()).toBe(true);
      expect(fs.existsSync(path.join(nm, "@oxlint"))).toBe(false);
      expect(fs.existsSync(path.join(nm, "typescript"))).toBe(false);
      expect(fs.existsSync(path.join(nm, "oxlint"))).toBe(false);
      expect(fs.existsSync(path.join(nm, "oxlint-tsgolint"))).toBe(false);
      expect(
        fs.existsSync(
          path.join(bunStore, "typescript@7.0.2", "node_modules", "typescript"),
        ),
      ).toBe(true);

      if (process.platform !== "win32") {
        expect(
          fs.lstatSync(path.join(binDir, "effect-tsgo")).isSymbolicLink(),
        ).toBe(true);
        expect(fs.existsSync(path.join(binDir, "tsc"))).toBe(false);
        expect(fs.existsSync(path.join(binDir, "oxlint"))).toBe(false);
        expect(fs.existsSync(path.join(binDir, "tsgolint"))).toBe(false);
        expect(fs.existsSync(path.join(binDir, "oxlint-bind"))).toBe(false);
      }

      // Repeat call is a no-op
      expect(pruneStaleIsolatedNodeModules(dir, nm)).toEqual([]);

      // Fail-closed checks: add another stale link, then break manifest/workspace
      linkPkg("stale-pkg", makeBunPkg("stale-pkg@1.0.0", "stale-pkg"));
      fs.writeFileSync(path.join(dir, "package.json"), "{invalid json");
      expect(pruneStaleIsolatedNodeModules(dir, nm)).toEqual([]);
      expect(fs.existsSync(path.join(nm, "stale-pkg"))).toBe(true);

      // Negated workspace pattern fails closed
      fs.writeFileSync(
        path.join(dir, "package.json"),
        JSON.stringify({
          name: "repo-root",
          workspaces: ["packages/*", "!packages/ws-extra"],
          dependencies: { effect: "4.2.1" },
        }),
      );
      expect(pruneStaleIsolatedNodeModules(dir, nm)).toEqual([]);
      expect(fs.existsSync(path.join(nm, "stale-pkg"))).toBe(true);

      // Zero declared dependencies fails closed
      fs.writeFileSync(
        path.join(dir, "package.json"),
        JSON.stringify({ name: "repo-root" }),
      );
      expect(pruneStaleIsolatedNodeModules(dir, nm)).toEqual([]);
      expect(fs.existsSync(path.join(nm, "stale-pkg"))).toBe(true);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test("syncBunDeps prunes stale isolated links and re-runs install even when the bun.lock stamp already matches", async () => {
    const p = pair();
    const linkType: "junction" | "dir" =
      process.platform === "win32" ? "junction" : "dir";
    commitRelease(p.private, ".gitignore", "node_modules/\n");
    commitRelease(
      p.private,
      "package.json",
      JSON.stringify({
        name: "priv",
        dependencies: { effect: "4.2.1" },
      }) + "\n",
    );
    commitRelease(p.private, "bun.lock", '{"lockfileVersion":1,"priv":1}\n');

    const installs: Array<string> = [];
    const fakeInstallDeps = (root: string, label: "public" | "private") =>
      Effect.sync(() => {
        installs.push(`${label}:${root}`);
        fs.mkdirSync(path.join(root, "node_modules", ".bun"), {
          recursive: true,
        });
      });

    // Initial pull records stamp
    const first = await runPull(p, {
      apply: true,
      installDeps: fakeInstallDeps,
    });
    expect(first.exitCode).toBe(0);
    expect(installs.length).toBe(1);

    // Plant a stale undeclared .bun symlink while bun.lock is unchanged
    const nm = path.join(p.private, "node_modules");
    const staleTarget = path.join(
      nm,
      ".bun",
      "oxlint-tsgolint@7.0.2009",
      "node_modules",
      "oxlint-tsgolint",
    );
    fs.mkdirSync(staleTarget, { recursive: true });
    fs.symlinkSync(
      process.platform === "win32"
        ? staleTarget
        : path.relative(nm, staleTarget),
      path.join(nm, "oxlint-tsgolint"),
      linkType,
    );

    // Pull must prune the stale link and re-run installDeps despite unchanged bun.lock
    installs.length = 0;
    const repair = await runPull(p, {
      apply: true,
      installDeps: fakeInstallDeps,
    });
    expect(repair.exitCode).toBe(0);
    expect(installs.length).toBe(1);
    expect(fs.existsSync(path.join(nm, "oxlint-tsgolint"))).toBe(false);
    const step = repair.steps.find(({ step: s }) => s === "bun-deps-private");
    expect(step?.outcome).toBe("done");
    expect(step?.detail).toContain("pruned 1 stale isolated link");

    // Next pull skips cleanly now that stale link is gone
    installs.length = 0;
    const cleanRun = await runPull(p, {
      apply: true,
      installDeps: fakeInstallDeps,
    });
    expect(cleanRun.exitCode).toBe(0);
    expect(installs).toEqual([]);
  });
});
