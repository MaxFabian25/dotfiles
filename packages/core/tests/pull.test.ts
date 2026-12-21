import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { LockHeldError, ProcessLock, processStart } from "@dotfiles/platform";
import { Effect, Fiber, Layer, Result, Schema } from "effect";
import { TestClock } from "effect/testing";
import {
  AgentBunError,
  clean,
  Ending,
  fetchOrigin,
  git,
  MiseInstallError,
  PullError,
  PullRunId,
  SyncStep,
  update,
  withPullLock,
} from "../src/index.ts";
import type { SyncRequest } from "../src/index.ts";
import { pruneStaleIsolatedNodeModules, quoteCommandArg } from "../src/pull.ts";
import {
  commit,
  commitRelease,
  dig,
  ENV,
  fakeSync,
  gitIn,
  listener,
  Pair,
  readPullRun,
  recordingBunSync,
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

const run = <A, E>(effect: Effect.Effect<A, E, ProcessLock>) =>
  Effect.runPromise(
    Effect.result(effect.pipe(Effect.provide(ProcessLock.layer))),
  );

function failure<A, E extends { readonly message: string }>(
  outcome: Result.Result<A, E>,
): string {
  if (Result.isSuccess(outcome)) {
    throw new Error("expected a failure");
  }
  return outcome.failure.message;
}

const bun = process.execPath;
const runIdOf = Schema.decodeUnknownSync(PullRunId, {
  onExcessProperty: "error",
});
/** A stand-in git that runs code under Bun, in place of git with the engine's settings. */
const fakeGit = (code: string) => [bun, "-e", code, "--"];

describe("update", () => {
  test("takes each origin tip whatever release.toml names, and a repeat changes nothing", async () => {
    const p = pair();
    const candidate = commit(p.publicOrigin, "content", "second");
    expect(
      Result.isSuccess(await run(update(p.public, p.private, { env: ENV }))),
    ).toBe(true);
    expect(p.head(p.public)).toBe(candidate);
    expect(
      fs.readFileSync(path.join(p.private, "release.toml"), "utf8"),
    ).toContain(p.initial);
    expect(
      Result.isSuccess(await run(clean(p.public, p.private, { env: ENV }))),
    ).toBe(true);
    const privateCommit = commit(p.privateOrigin, "note", "private half");
    await run(update(p.public, p.private, { env: ENV }));
    expect(p.head(p.private)).toBe(privateCommit);
    const before = fs.statSync(path.join(p.public, "content")).mtimeMs;
    await run(update(p.public, p.private, { env: ENV }));
    expect(fs.statSync(path.join(p.public, "content")).mtimeMs).toBe(before);
  });

  test("a dirty private checkout leaves the public checkout and the local bytes as they are", async () => {
    const p = pair();
    commit(p.publicOrigin, "content", "second");
    fs.writeFileSync(path.join(p.private, "local-work"), "keep me");
    expect(
      failure(await run(update(p.public, p.private, { env: ENV }))),
    ).toContain("local changes");
    expect(p.head(p.public)).toBe(p.initial);
    expect(fs.readFileSync(path.join(p.private, "local-work"), "utf8")).toBe(
      "keep me",
    );
  });

  test("an ignored file in the way of a release keeps both checkouts in place", async () => {
    const p = pair();
    const publicHead = commit(p.publicOrigin, "content", "second");
    const privateHead = commit(
      p.privateOrigin,
      ".vscode/settings.json",
      "released",
    );
    fs.appendFileSync(
      path.join(p.private, ".git/info/exclude"),
      "\n.vscode/\n",
    );
    const settings = path.join(p.private, ".vscode/settings.json");
    const unrelated = path.join(p.private, ".vscode/tasks.json");
    fs.mkdirSync(path.dirname(settings));
    fs.writeFileSync(settings, "draft");
    fs.writeFileSync(unrelated, "local task");
    expect(gitIn(p.private, "status", "--porcelain")).toBe("");
    const outcome = await run(update(p.public, p.private, { env: ENV }));
    expect(fs.readFileSync(settings, "utf8")).toBe("draft");
    expect(failure(outcome)).toContain("settings.json");
    expect([p.head(p.public), p.head(p.private)]).toEqual([
      p.initial,
      p.privateInitial,
    ]);

    fs.renameSync(settings, path.join(p.private, ".vscode/draft.json"));
    expect(
      Result.isSuccess(await run(update(p.public, p.private, { env: ENV }))),
    ).toBe(true);
    expect([p.head(p.public), p.head(p.private)]).toEqual([
      publicHead,
      privateHead,
    ]);
    expect(fs.readFileSync(settings, "utf8")).toBe("released");
    expect(fs.readFileSync(unrelated, "utf8")).toBe("local task");
  });

  test("a release respects the checkout's own filename rules in both repositories", async () => {
    const p = pair();
    const publicHead = commit(p.publicOrigin, "content", "second");
    const privateHead = commit(p.privateOrigin, "editor/settings", "released");
    fs.appendFileSync(path.join(p.private, ".git/info/exclude"), "\neditor/\n");
    const local = path.join(p.private, "editor/Settings");
    const incoming = path.join(p.private, "editor/settings");
    fs.mkdirSync(path.dirname(local));
    fs.writeFileSync(local, "draft");
    const sameFile = fs.existsSync(incoming);
    const outcome = await run(update(p.public, p.private, { env: ENV }));
    expect(fs.readFileSync(local, "utf8")).toBe("draft");
    expect([p.head(p.public), p.head(p.private)]).toEqual(
      sameFile ? [p.initial, p.privateInitial] : [publicHead, privateHead],
    );
    if (sameFile) expect(failure(outcome)).toContain("editor");
    else expect(fs.readFileSync(incoming, "utf8")).toBe("released");
  });

  test("a release cannot replace an ignored file with a directory or a directory with a file", async () => {
    for (const [local, incoming] of [
      ["scratch", "scratch/settings"],
      ["scratch/settings", "scratch"],
    ] as const) {
      const p = pair();
      commit(p.publicOrigin, "content", "second");
      commit(p.privateOrigin, incoming, "released");
      fs.appendFileSync(
        path.join(p.private, ".git/info/exclude"),
        "\nscratch\n",
      );
      const draft = path.join(p.private, local);
      fs.mkdirSync(path.dirname(draft), { recursive: true });
      fs.writeFileSync(draft, "draft");
      const outcome = await run(update(p.public, p.private, { env: ENV }));
      expect(failure(outcome)).toContain("scratch");
      expect(fs.readFileSync(draft, "utf8")).toBe("draft");
      expect([p.head(p.public), p.head(p.private)]).toEqual([
        p.initial,
        p.privateInitial,
      ]);
    }
  });

  test("a private edit during fetch keeps both checkouts at the installed pair", async () => {
    const p = pair();
    commit(p.publicOrigin, "content", "second");
    commit(p.privateOrigin, "note", "new private input");
    const draft = path.join(p.private, "release.toml");
    const fetch: typeof fetchOrigin = (root, options) =>
      fetchOrigin(root, options).pipe(
        Effect.tap(() => Effect.sync(() => fs.writeFileSync(draft, "editing"))),
      );
    expect(
      failure(await run(update(p.public, p.private, { env: ENV, fetch }))),
    ).toContain("changed during pull");
    expect(fs.readFileSync(draft, "utf8")).toBe("editing");
    expect([p.head(p.public), p.head(p.private)]).toEqual([
      p.initial,
      p.privateInitial,
    ]);
  });

  test("when both releases change between fetches, a retry installs the matching pair", async () => {
    const p = pair();
    const fetch: typeof fetchOrigin = (root, options) =>
      fetchOrigin(root, options).pipe(
        Effect.tap(() =>
          Effect.sync(() => {
            if (root === p.private) {
              commit(p.publicOrigin, "content", "what the private half needs");
              commit(p.privateOrigin, "note", "needs the new content");
            }
          }),
        ),
      );
    expect(
      failure(await run(update(p.public, p.private, { env: ENV, fetch }))),
    ).toContain("--update");
    expect([p.head(p.public), p.head(p.private)]).toEqual([
      p.initial,
      p.privateInitial,
    ]);
    await run(update(p.public, p.private, { env: ENV }));
    expect([p.head(p.public), p.head(p.private)]).toEqual([
      p.head(p.publicOrigin),
      p.head(p.privateOrigin),
    ]);
  });

  test("a public removal during the second fetch leaves both checkouts on the working pair", async () => {
    const p = pair();
    p.setTested(p.privateOrigin, p.privateInitial);
    const independent = commit(p.privateOrigin, "note", "standalone");
    const fetch: typeof fetchOrigin = (root, options) =>
      Effect.gen(function* () {
        if (root === p.public) {
          p.setTested(p.privateOrigin, independent);
          gitIn(p.publicOrigin, "rm", "-q", "content");
          gitIn(p.publicOrigin, "commit", "-qm", "drop old public helper");
        }
        return yield* fetchOrigin(root, options);
      });
    expect(
      failure(await run(update(p.public, p.private, { env: ENV, fetch }))),
    ).toContain("--update");
    expect(fs.readFileSync(path.join(p.public, "content"), "utf8")).toBe(
      "first",
    );
    expect(p.head(p.private)).toBe(p.privateInitial);
    expect((await runPull(p, { apply: true, update: true })).exitCode).toBe(0);
    expect(p.head(p.private)).toBe(independent);
    expect(fs.existsSync(path.join(p.public, "content"))).toBe(false);
  });

  test("a checkout takes the tested commit, stops when it is newer, and names what main holds back", async () => {
    const p = pair();
    const commits = [
      p.initial,
      commit(p.publicOrigin, "content", "second"),
      commit(p.publicOrigin, "content", "third"),
    ] as const;
    const short = commits.map((sha) => sha.slice(0, 7));
    gitIn(p.public, "pull", "-q", "--ff-only");
    const held = (count: string, at: number) =>
      `public: ${count} held back until the tests pass there; this pull installs ${short[at] ?? ""}`;
    const one = "1 newer commit on main is";
    const two = "2 newer commits on main are";
    for (const [head, tested, installed, notes] of [
      [0, 0, 0, [held(two, 0)]],
      [0, 1, 1, [held(one, 1)]],
      [0, 2, 2, []],
      [1, 0, 1, null],
      [1, 1, 1, [held(one, 1)]],
      [1, 2, 2, []],
      [2, 0, 2, null],
      [2, 1, 2, null],
      [2, 2, 2, []],
    ] as const) {
      gitIn(p.public, "reset", "-q", "--hard", commits[head]);
      p.setTested(p.publicOrigin, commits[tested]);
      const outcome = await run(update(p.public, p.private, { env: ENV }));
      if (notes === null)
        expect(failure(outcome)).toContain("ahead of origin/tested");
      else
        expect(outcome).toEqual(
          Result.succeed({
            notes: [...notes],
            selected: { public: commits[tested], private: p.privateInitial },
          }),
        );
      expect(p.head(p.public)).toBe(commits[installed]);
    }
  });

  test("an origin without a tested branch, or with one outside main, moves no checkout", async () => {
    const p = pair();
    const privateHead = p.head(p.private);
    commit(p.privateOrigin, "note", "next");
    p.setTested(p.publicOrigin, null);
    const missing = failure(
      await run(update(p.public, p.private, { env: ENV })),
    );
    expect(missing).toContain(`${p.public}: origin has no tested branch`);
    expect(missing).toContain("git push origin COMMIT:refs/heads/tested");
    expect(missing).not.toContain("\n");

    gitIn(p.publicOrigin, "switch", "-q", "-c", "unmerged");
    const unmerged = commit(p.publicOrigin, "content", "never merged");
    gitIn(p.publicOrigin, "switch", "-q", "main");
    p.setTested(p.publicOrigin, unmerged);
    expect(failure(await run(update(p.public, p.private, { env: ENV })))).toBe(
      `${p.public}: origin/tested is not a commit on origin/main; no checkout was advanced`,
    );
    expect([p.head(p.public), p.head(p.private)]).toEqual([
      p.initial,
      privateHead,
    ]);
  });

  test("a restricted fetch refreshes both release refs, even with cached older commits", async () => {
    const p = pair();
    gitIn(p.public, "remote", "set-branches", "origin", "main");
    gitIn(p.private, "remote", "set-branches", "origin", "tested");
    const released = commit(p.publicOrigin, "content", "new public input");
    const paired = commit(p.privateOrigin, "note", "uses the new public input");
    expect(
      Result.isSuccess(await run(update(p.public, p.private, { env: ENV }))),
    ).toBe(true);
    expect([p.head(p.public), p.head(p.private)]).toEqual([released, paired]);

    p.setTested(p.publicOrigin, null);
    commit(p.privateOrigin, "note", "another release");
    expect(
      failure(await run(update(p.public, p.private, { env: ENV }))),
    ).toContain("tested");
    expect([p.head(p.public), p.head(p.private)]).toEqual([released, paired]);
  });

  test("a pull installs origin/tested whatever branch main tracks", async () => {
    const p = pair();
    gitIn(p.publicOrigin, "switch", "-q", "-c", "unmerged");
    commit(p.publicOrigin, "content", "a pull request nobody merged");
    gitIn(p.publicOrigin, "switch", "-q", "main");
    gitIn(p.public, "fetch", "-q", "origin");
    gitIn(
      p.public,
      "branch",
      "-q",
      "--set-upstream-to=origin/unmerged",
      "main",
    );
    await run(update(p.public, p.private, { env: ENV }));
    expect(p.head(p.public)).toBe(p.initial);
    const second = commit(p.publicOrigin, "content", "second");
    await run(update(p.public, p.private, { env: ENV }));
    expect(p.head(p.public)).toBe(second);
  });

  test("local commits that origin/main does not hold stop the update, though a fast-forward would call itself up to date", async () => {
    const p = pair();
    const local = commit(p.public, "content", "an unreviewed local commit");
    const outcome = await run(update(p.public, p.private, { env: ENV }));
    expect(failure(outcome)).toBe(
      `${p.public}: selected release would discard local commits; no checkout was advanced`,
    );
    expect(p.head(p.public)).toBe(local);
    // The same once main has moved on, so that neither commit holds the other.
    commit(p.publicOrigin, "content", "second");
    expect(failure(await run(update(p.public, p.private, { env: ENV })))).toBe(
      `${p.public}: selected release would discard local commits; no checkout was advanced`,
    );
    expect(p.head(p.public)).toBe(local);
  });

  test("a checkout that changes after it was checked and before its merge is not advanced", async () => {
    const p = pair();
    const second = commit(p.publicOrigin, "content", "second");
    await run(update(p.public, p.private, { env: ENV }));
    expect(p.head(p.public)).toBe(second);
    for (const [change, head] of [
      // A file that appears in the checkout.
      [() => fs.writeFileSync(path.join(p.public, "new-work"), "mine"), second],
      // HEAD moved back to a commit the release holds, which the ancestry check alone would let through.
      [() => gitIn(p.public, "reset", "-q", "--hard", p.initial), p.initial],
    ] as const) {
      commit(p.publicOrigin, "content", `next ${head}`);
      let changed = false;
      const fetch: typeof fetchOrigin = (root, options) =>
        fetchOrigin(root, options).pipe(
          Effect.tap(() =>
            Effect.sync(() => {
              if (!changed) {
                changed = true;
                change();
              }
            }),
          ),
        );
      const outcome = await run(
        update(p.public, p.private, { env: ENV, fetch }),
      );
      expect(failure(outcome)).toBe(
        `${p.public}: changed during pull; no device files changed`,
      );
      expect(p.head(p.public)).toBe(head);
      fs.rmSync(path.join(p.public, "new-work"), { force: true });
      gitIn(p.public, "reset", "-q", "--hard", second);
    }
  });

  test("an ancestry check that runs out of time stops with the command and its limit, not as local commits", async () => {
    const p = pair();
    commit(p.publicOrigin, "content", "second");
    // Only the public checkout's ancestry check hangs.
    const hangingMergeBase = fakeGit(
      [
        `const args = process.argv.slice(process.argv.indexOf("-C"));`,
        `if (args[1] === ${JSON.stringify(p.public)} && args.includes("merge-base")) { setTimeout(() => {}, 60000); }`,
        `else { const run = Bun.spawnSync(["git", ...args], { stdout: "inherit", stderr: "inherit" }); process.exit(run.exitCode); }`,
      ].join("\n"),
    );
    const outcome = await run(
      update(p.public, p.private, {
        env: ENV,
        git: hangingMergeBase,
        timeoutSeconds: 5,
      }),
    );
    const stop = failure(outcome);
    const repr = (text: string) => `'${text.replaceAll("\\", "\\\\")}'`;
    expect(stop).toStartWith(`Command '[${repr(bun)}, '-e', `);
    expect(stop).toContain(
      `, '-C', ${repr(p.public)}, 'merge-base', '--is-ancestor', `,
    );
    expect(stop).toEndWith("]' timed out after 5 seconds");
    expect(p.head(p.public)).toBe(p.initial);
  });

  test("a checkout on another branch or on none stops the pull before any fetch", async () => {
    const p = pair();
    const candidate = commit(p.publicOrigin, "content", "second");
    const privateHead = p.head(p.private);
    for (const [leave, where] of [
      [["switch", "-q", "-c", "topic"], "is on topic"],
      [["switch", "-q", "--detach"], "is on no branch"],
    ] as const) {
      gitIn(p.private, ...leave);
      expect(
        failure(await run(update(p.public, p.private, { env: ENV }))),
      ).toContain(`${where}, and a pull installs main`);
      const stopped = await runPull(p, { apply: true });
      expect(stopped.stop).toContain(`${where}, and a pull installs main`);
      expect(stopped.steps.map((step) => step.step)).not.toContain("sync");
      expect(fs.existsSync(p.receipt)).toBe(false);
      expect([p.head(p.public), p.head(p.private)]).toEqual([
        p.initial,
        privateHead,
      ]);
      gitIn(p.private, "switch", "-q", "main");
    }
    await run(update(p.public, p.private, { env: ENV }));
    expect(p.head(p.public)).toBe(candidate);
  });
});

describe("git", () => {
  test("keeps the text git wrote, with its line endings as \\n, whatever it wrote on stderr", async () => {
    const root = tempRoot();
    for (const [out, expected] of [
      ["  ok\\n", "ok"],
      ["  caf\\u00e9\\n", "café"],
      ["  first\\r\\nsecond\\rthird\\n", "first\nsecond\nthird"],
      ["", ""],
    ] as const) {
      const said = await run(
        git(root, ["status"], {
          env: ENV,
          git: fakeGit(
            `process.stdout.write("${out}"); process.stderr.write(new Uint8Array([0xff]))`,
          ),
        }),
      );
      expect(said).toEqual(Result.succeed(expected));
    }
    fs.rmSync(root, { recursive: true, force: true });
  });

  test("output that is not UTF-8 stops with the checkout's name, and a failure keeps git's own words", async () => {
    const root = tempRoot();
    const name = path.basename(root);
    const badOut = await run(
      git(root, ["status"], {
        env: ENV,
        git: fakeGit("process.stdout.write(new Uint8Array([0x61, 0xff]))"),
      }),
    );
    expect(failure(badOut)).toBe(
      `${name}: git status output is not valid UTF-8`,
    );
    const failed = await run(
      git(root, ["status"], {
        env: ENV,
        git: fakeGit(
          "process.stderr.write(new Uint8Array([0x20, 0x66, 0x61, 0x74, 0x61, 0x6c, 0x3a, 0x20, 0xff, 0x0d, 0x0a, 0x78])); process.exit(7)",
        ),
      }),
    );
    expect(failure(failed)).toBe(`${name}: git status failed: fatal: �\nx`);
    const slow = await run(
      git(root, ["fetch"], {
        env: ENV,
        git: fakeGit("setTimeout(() => {}, 30000)"),
        timeoutSeconds: 1,
      }),
    );
    expect(failure(slow)).toBe(
      `${name}: git fetch did not finish within 1 seconds`,
    );
    fs.rmSync(root, { recursive: true, force: true });
  });

  test("a fetch that fails is tried once more, and one that ran out of time is not", async () => {
    const root = tempRoot();
    const calls = path.join(root, "calls");
    const failsFirst = fakeGit(
      `const fs = require("node:fs"); fs.appendFileSync(${JSON.stringify(calls)}, "x"); if (fs.readFileSync(${JSON.stringify(calls)}, "utf8").length === 1) { process.stderr.write("error: cannot lock ref 'refs/remotes/origin/main'"); process.exit(1); }`,
    );
    expect(
      Result.isSuccess(
        await run(fetchOrigin(root, { env: ENV, git: failsFirst })),
      ),
    ).toBe(true);
    expect(fs.readFileSync(calls, "utf8")).toBe("xx");
    const alwaysFails = fakeGit(
      `require("node:fs").appendFileSync(${JSON.stringify(calls)}, "y"); process.stderr.write("error: cannot lock ref"); process.exit(1);`,
    );
    expect(
      failure(await run(fetchOrigin(root, { env: ENV, git: alwaysFails }))),
    ).toContain("git fetch failed: error: cannot lock ref");
    expect(fs.readFileSync(calls, "utf8")).toBe("xxyy");
    const hangs = fakeGit(
      `require("node:fs").appendFileSync(${JSON.stringify(calls)}, "z"); setTimeout(() => {}, 30000)`,
    );
    expect(
      failure(
        await run(
          fetchOrigin(root, { env: ENV, git: hangs, timeoutSeconds: 1 }),
        ),
      ),
    ).toContain("did not finish within");
    expect(fs.readFileSync(calls, "utf8")).toBe("xxyyz");
    fs.rmSync(root, { recursive: true, force: true });
  });
});

describe("the pull lock", () => {
  /** A child that holds the lock until its stdin closes. */
  async function heldByChild(lock: string, record: boolean) {
    const ready = `${lock}.ready`;
    const platformEntry = path.resolve(
      import.meta.dir,
      "../../platform/src/process-lock.ts",
    );
    const child = Bun.spawn(
      [
        bun,
        "-e",
        [
          `const { Effect } = require("effect");`,
          `const { ProcessLock } = require(${JSON.stringify(platformEntry)});`,
          `const fs = require("node:fs");`,
          `const body = Effect.gen(function* () { fs.writeFileSync(${JSON.stringify(ready)}, "1"); yield* Effect.promise(() => Bun.stdin.text()); });`,
          `Effect.runPromise(Effect.gen(function* () { const lock = yield* ProcessLock; yield* lock.withLock(${JSON.stringify(lock)}, body, ${record ? `{ record: { command: "dotfiles pull --update" } }` : "{}"}); }).pipe(Effect.provide(ProcessLock.layer)));`,
        ].join("\n"),
      ],
      {
        cwd: path.resolve(import.meta.dir, "../../.."),
        stdin: "pipe",
        stdout: "ignore",
        stderr: "inherit",
      },
    );
    // A first run on a fresh Windows copy once took over 10 seconds to start it.
    const deadline = Date.now() + 45_000;
    while (
      !fs.existsSync(ready) &&
      child.exitCode === null &&
      Date.now() < deadline
    ) {
      await Bun.sleep(20);
    }
    if (!fs.existsSync(ready)) {
      child.kill();
      throw new Error(
        `the child meant to hold ${lock} never took it (exit ${String(child.exitCode)})`,
      );
    }
    return child;
  }

  test("a pull stops by naming the pull that still holds the lock", async () => {
    const root = tempRoot();
    const lock = path.join(root, "pull.lock");
    const child = await heldByChild(lock, true);
    try {
      const outcome = await run(
        withPullLock(
          lock,
          0.2,
          { command: "test", pollMs: 20, say: listener().say },
          Effect.succeed("ran"),
        ),
      );
      const stop = failure(outcome);
      expect(stop).toContain(`PID ${String(child.pid)} since `);
      expect(stop).toContain("dotfiles pull --update");
      expect(stop).toContain(
        "another pull still runs on this machine after 0.2 seconds",
      );
    } finally {
      child.kill();
      await child.exited;
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  test("a stop without a holder note names the lock", async () => {
    const root = tempRoot();
    const lock = path.join(root, "pull.lock");
    const child = await heldByChild(lock, false);
    try {
      const outcome = await run(
        withPullLock(
          lock,
          0,
          { command: "test", say: listener().say },
          Effect.succeed("ran"),
        ),
      );
      expect(failure(outcome)).toContain(`the run that holds ${lock}`);
    } finally {
      child.kill();
      await child.exited;
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  test("a pull waits for the pull ahead of it and then holds the lock, naming itself", async () => {
    const root = tempRoot();
    const lock = path.join(root, "pull.lock");
    const child = await heldByChild(lock, true);
    try {
      const heard = listener();
      const say = {
        ...heard.say,
        err: (line: string) =>
          Effect.andThen(
            heard.say.err(line),
            Effect.sync(() => void child.stdin.end()),
          ),
      };
      const outcome = await run(
        Effect.gen(function* () {
          const processLock = yield* ProcessLock;
          return yield* withPullLock(
            lock,
            30,
            { command: "dotfiles pull --wait 30", pollMs: 20, say },
            processLock.holder(lock),
          );
        }),
      );
      expect(Result.isSuccess(outcome) && outcome.success?.pid).toBe(
        process.pid,
      );
      expect(heard.err.length).toBe(1);
      expect(heard.err[0]).toContain(
        `Waiting for another pull: PID ${String(child.pid)}`,
      );
    } finally {
      child.kill();
      await child.exited;
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  // A pull takes the lock before it writes its note, and removes the note before it frees the lock.
  test.each<[string, ReadonlyArray<number | null>, ReadonlyArray<string>]>([
    ["it goes on", [11, 11], ["PID 11 since 23:00: t"]],
    ["it ends", [11, null], ["PID 11 since 23:00: t"]],
    [
      "it starts",
      [null, 11],
      ["the run that holds pull.lock", "PID 11 since 23:00: t"],
    ],
    [
      "another follows",
      [11, null, 22],
      ["PID 11 since 23:00: t", "PID 22 since 23:00: t"],
    ],
  ])(
    "a waiting pull says who holds the lock, and a missing note adds no line once it has: %s",
    async (_, holders, said) => {
      const heard = listener();
      const polls = [...holders];
      const lock = ProcessLock.of({
        withLock: <A, E, R>(lockPath: string, body: Effect.Effect<A, E, R>) =>
          Effect.suspend((): Effect.Effect<A, E | LockHeldError, R> =>
            polls.length === 0
              ? body
              : Effect.fail(new LockHeldError({ lockPath, message: "held" })),
          ),
        holder: () =>
          Effect.sync(() => {
            const pid = polls.shift() ?? null;
            return pid === null
              ? null
              : {
                  pid,
                  procStart: processStart(),
                  command: "t",
                  since: "2026-12-18T23:00:00+01:00",
                };
          }),
        lockFree: () => Effect.succeed(false),
      });
      await Effect.runPromise(
        withPullLock(
          "pull.lock",
          30,
          { command: "t", pollMs: 1, say: heard.say },
          Effect.void,
        ).pipe(Effect.provideService(ProcessLock, lock)),
      );
      expect(heard.err).toEqual(
        said.map((who) => `Waiting for another pull: ${who}`),
      );
    },
  );

  test("a pull waits as long as it was told, and no longer", async () => {
    const lock = ProcessLock.of({
      withLock: (lockPath) =>
        Effect.fail(new LockHeldError({ lockPath, message: "held" })),
      holder: () => Effect.succeed(null),
      lockFree: () => Effect.succeed(false),
    });
    await Effect.runPromise(
      Effect.gen(function* () {
        const pull = yield* Effect.forkChild(
          Effect.result(
            withPullLock(
              "pull.lock",
              30,
              { command: "t", say: listener().say },
              Effect.void,
            ),
          ),
        );
        yield* TestClock.adjust(29_000);
        expect(pull.pollUnsafe()).toBeUndefined();
        yield* TestClock.adjust(3_000);
        expect(pull.pollUnsafe()).toBeDefined();
        expect(failure(yield* Fiber.join(pull))).toContain("after 30 seconds");
      }).pipe(
        Effect.provide(
          Layer.mergeAll(Layer.succeed(ProcessLock, lock), TestClock.layer()),
        ),
      ),
    );
  });

  test("a lock a step inside the pull finds held fails that step, and the pull neither waits nor runs again", async () => {
    const root = tempRoot();
    const heard = listener();
    let runs = 0;
    const inner = new LockHeldError({
      lockPath: path.join(root, "other.lock"),
      message: "Another process holds other.lock",
    });
    const outcome = await run(
      withPullLock(
        path.join(root, "pull.lock"),
        5,
        { command: "t", pollMs: 20, say: heard.say },
        Effect.suspend(() => {
          runs += 1;
          return Effect.fail(inner);
        }),
      ),
    );
    expect(outcome).toEqual(Result.fail(inner));
    expect([runs, heard.err]).toEqual([1, []]);
    expect(fs.existsSync(path.join(root, "pull.lock.holder"))).toBe(false);
    fs.rmSync(root, { recursive: true, force: true });
  });

  test("a free lock is taken without a word", async () => {
    const root = tempRoot();
    const heard = listener();
    await run(
      withPullLock(
        path.join(root, "pull.lock"),
        0,
        { command: "t", say: heard.say },
        Effect.void,
      ),
    );
    expect(heard.err).toEqual([]);
    fs.rmSync(root, { recursive: true, force: true });
  });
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
      test(`an applying pull with update=${String(update)} stops before installing an untested ${side} checkout`, async () => {
        const p = pair();
        const origin = side === "public" ? p.publicOrigin : p.privateOrigin;
        p.setTested(origin, p.head(p[side]));
        const next = commit(origin, "pending", "not tested yet");
        gitIn(p[side], "pull", "-q", "--ff-only");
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
        expect(ending.stop).toContain("origin/tested");
        expect([p.head(p.public), p.head(p.private)]).toEqual(before);
        p.setTested(origin, next);
        expect((await runPull(p, { update: true, apply: true })).exitCode).toBe(
          0,
        );
        expect(JSON.parse(fs.readFileSync(p.receipt, "utf8"))).toMatchObject({
          [side]: next,
        });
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

  test("a failed final mise install leaves the previous release receipt intact", async () => {
    const p = pair();
    expect((await runPull(p, { apply: true })).exitCode).toBe(0);
    const previous = fs.readFileSync(p.receipt);
    const publicCommit = commit(p.publicOrigin, "content", "second");
    const privateCommit = commit(p.privateOrigin, "note", "new private half");
    const sync = fakeSync(0);
    const message = "mise install exited 17; the next pull retries it";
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
    const message = "mise install exited 17; the next pull retries it";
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
      expect(heard.err.at(-1)).toStartWith("Dotfiles pull stopped: ");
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
    for (const [apply, notes, platform] of [
      [false, false, "linux"],
      [true, true, "linux"],
      [true, false, "win32"],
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
        timeoutSeconds: platform === "win32" ? 3600 : 1200,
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

  test("pull --apply runs scripts/deliver-agent.ts against the pull home, while --check and a blocked sync skip it", async () => {
    const p = pair();
    const script = [
      'import * as fs from "node:fs";',
      'import * as os from "node:os";',
      'import * as path from "node:path";',
      'const out = path.join(os.homedir(), ".local", "lib", "agent", "current", "agent.js");',
      "fs.mkdirSync(path.dirname(out), { recursive: true });",
      'fs.writeFileSync(out, "delivered\\n", "utf8");',
      'console.log(JSON.stringify({ digest: "abcdef0123456789", extra: true }));',
      "",
    ].join("\n");
    commitRelease(p.private, "scripts/deliver-agent.ts", script);
    const delivered = path.join(p.home, ".local/lib/agent/current/agent.js");

    const checkEnding = await runPull(p, { apply: false });
    expect(checkEnding.exitCode).toBe(0);
    expect(checkEnding.steps.map(({ step }) => step)).not.toContain(
      "agent-bundle",
    );
    expect(fs.existsSync(delivered)).toBe(false);

    const blockedEnding = await runPull(p, {
      apply: true,
      sync: fakeSync(2).layer,
    });
    expect(blockedEnding.exitCode).toBe(2);
    expect(blockedEnding.steps.map(({ step }) => step)).not.toContain(
      "agent-bundle",
    );
    expect(fs.existsSync(delivered)).toBe(false);

    const heard = listener();
    const applyEnding = await runPull(p, { apply: true, heard });
    expect(applyEnding.exitCode).toBe(0);
    expect(applyEnding.status).toBe("in-step");
    expect(fs.readFileSync(delivered, "utf8")).toBe("delivered\n");
    expect(heard.out).toContain("Agent bundle delivered: abcdef0123456789");
    const agentIndex = applyEnding.steps.findIndex(
      ({ step }) => step === "agent-bundle",
    );
    const homeIndex = applyEnding.steps.findIndex(
      ({ step }) => step === "home-files",
    );
    expect(agentIndex).toBeGreaterThan(-1);
    expect(agentIndex).toBeLessThan(homeIndex);
    expect(applyEnding.steps[agentIndex]).toEqual({
      step: "agent-bundle",
      outcome: "done",
      detail: "abcdef0123456789",
    });
    expect(fs.existsSync(p.receipt)).toBe(true);
  });

  test("pull --apply delivers the agent bundle before Windows hook verification checks it", async () => {
    const p = pair();
    commitRelease(
      p.private,
      "config/agent-env/windows-hooks.json",
      JSON.stringify({
        files: {},
        registrations: {},
        requiresAgentBundle: true,
      }),
    );
    commitRelease(
      p.private,
      "scripts/deliver-agent.ts",
      [
        'import * as fs from "node:fs";',
        'import * as os from "node:os";',
        'import * as path from "node:path";',
        'const lib = path.join(os.homedir(), ".local", "lib", "agent");',
        'const runtime = path.join(lib, "runtime", "bun.exe");',
        "fs.mkdirSync(path.dirname(runtime), { recursive: true });",
        'fs.mkdirSync(path.join(lib, "current"), { recursive: true });',
        "try { fs.linkSync(process.execPath, runtime); } catch { fs.copyFileSync(process.execPath, runtime); }",
        'fs.writeFileSync(path.join(lib, "runtime", "bunfig.toml"), "# empty\\n");',
        'fs.writeFileSync(path.join(lib, "current", "agent.js"), "console.log(JSON.stringify({ok:true,securityGuardChecked:true}));\\n");',
        'console.log(JSON.stringify({ digest: "1234567890abcdef" }));',
        "",
      ].join("\n"),
    );
    const ending = await runPull(p, { apply: true, platform: "win32" });
    expect(ending.exitCode).toBe(0);
    expect(ending.steps).toContainEqual({
      step: "agent-bundle",
      outcome: "done",
      detail: "1234567890abcdef",
    });
    expect(ending.steps).toContainEqual({
      step: "home-files",
      outcome: "done",
      detail: "0 written, 0 left",
    });
  });

  test("a pull on macOS delivers home files, and a check-only pull there only reports them", async () => {
    const p = pair();
    commitRelease(
      p.private,
      "config/agent-env/home/.local/bin/tool",
      "tool 1\n",
    );
    const delivered = path.join(p.home, ".local/bin/tool");

    const check = await runPull(p, { apply: false, platform: "darwin" });
    expect(check.steps).toContainEqual({
      step: "home-files",
      outcome: "changes",
      detail: "1 written, 0 left",
    });
    expect(fs.existsSync(delivered)).toBe(false);

    const applied = await runPull(p, { apply: true, platform: "darwin" });
    expect(applied.steps).toContainEqual({
      step: "home-files",
      outcome: "changes",
      detail: "1 written, 0 left",
    });
    expect(fs.readFileSync(delivered, "utf8")).toBe("tool 1\n");
    fs.writeFileSync(delivered, "local edit\n");
    const afterEdit = await runPull(p, {
      runId: runIdOf("backed-up-home-file"),
      apply: true,
      platform: "darwin",
    });
    expect(afterEdit.exitCode).toBe(0);
    expect(fs.readFileSync(delivered, "utf8")).toBe("tool 1\n");
    const receipt = readPullRun(p, "backed-up-home-file");
    if (receipt.status === "running") {
      throw new Error("expected finished receipt");
    }
    const notices = receipt.attention.filter(
      (entry) => entry.step === "home-files",
    );
    expect(notices).toHaveLength(1);
    const prefix = "Home file edited by hand, backed up: ~/.local/bin/tool to ";
    expect(notices[0]?.detail).toStartWith(prefix);
    const backup = notices[0]?.detail.slice(prefix.length) ?? "";
    expect(fs.readFileSync(backup, "utf8")).toBe("local edit\n");
  });

  test("a failing scripts/deliver-agent.ts leaves the pair unrecorded, reports attention, and still delivers home files", async () => {
    const p = pair();
    commitRelease(
      p.private,
      "config/agent-env/home/.local/bin/tool",
      "tool 1\n",
    );
    commitRelease(
      p.private,
      "scripts/deliver-agent.ts",
      [
        'console.error("deliver:agent failed (build): boom");',
        "process.exit(1);",
        "",
      ].join("\n"),
    );
    const heard = listener();
    const ending = await runPull(p, {
      apply: true,
      runId: runIdOf("agent-bundle-failed"),
      heard,
    });
    expect(ending.exitCode).toBe(1);
    expect(ending.status).toBe("changes-remain");
    expect(ending.steps).toContainEqual({
      step: "agent-bundle",
      outcome: "failed",
      detail: "deliver:agent failed (build): boom",
    });
    expect(ending.steps).toContainEqual({
      step: "home-files",
      outcome: "changes",
      detail: "1 written, 0 left",
    });
    expect(ending.steps).toContainEqual({
      step: "tools-after-sync",
      outcome: "done",
    });
    expect(heard.err).toContain(
      "Agent bundle not delivered: deliver:agent failed (build): boom",
    );
    expect(heard.err.join("\n")).toContain(
      "the pair is not recorded as applied",
    );
    expect(fs.existsSync(p.receipt)).toBe(false);
    expect(fs.readFileSync(path.join(p.home, ".local/bin/tool"), "utf8")).toBe(
      "tool 1\n",
    );
    const receipt = readPullRun(p, "agent-bundle-failed");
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
    expect(receipt.summary).toContain("deliver:agent failed (build): boom");
    expect(receipt.attention[0]).toEqual({
      step: "agent-bundle",
      kind: "failed",
      detail: "deliver:agent failed (build): boom",
    });
  });

  test("pull --apply runs scripts/reconcile-hooks.ts on POSIX after deliver-agent and home-files, and skips on --check, win32, or blocked sync", async () => {
    const p = pair();
    const orderFile = path.join(p.root, "order.log");
    commitRelease(
      p.private,
      "config/agent-env/home/.local/bin/tool",
      "tool 1\n",
    );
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
    commitRelease(
      p.private,
      "scripts/reconcile-hooks.ts",
      [
        'import * as fs from "node:fs";',
        'import * as os from "node:os";',
        'import * as path from "node:path";',
        `fs.appendFileSync(${JSON.stringify(orderFile)}, "reconcile-hooks\\n", "utf8");`,
        'const marker = path.join(os.homedir(), ".claude", "hooks-reconciled.txt");',
        "fs.mkdirSync(path.dirname(marker), { recursive: true });",
        'fs.writeFileSync(marker, "ok\\n", "utf8");',
        'console.log("reconciled 2 hosts");',
        "",
      ].join("\n"),
    );
    const marker = path.join(p.home, ".claude", "hooks-reconciled.txt");

    const checkEnding = await runPull(p, { apply: false, platform: "linux" });
    expect(checkEnding.steps.map(({ step }) => step)).not.toContain(
      "hooks-reconcile",
    );
    expect(fs.existsSync(marker)).toBe(false);

    const winEnding = await runPull(p, { apply: true, platform: "win32" });
    expect(winEnding.steps.map(({ step }) => step)).not.toContain(
      "hooks-reconcile",
    );
    expect(fs.existsSync(marker)).toBe(false);

    const blockedEnding = await runPull(p, {
      apply: true,
      platform: "linux",
      sync: fakeSync(2).layer,
    });
    expect(blockedEnding.exitCode).toBe(2);
    expect(blockedEnding.steps.map(({ step }) => step)).not.toContain(
      "hooks-reconcile",
    );
    expect(fs.existsSync(marker)).toBe(false);

    fs.rmSync(orderFile, { force: true });
    const heard = listener();
    const applyEnding = await runPull(p, {
      apply: true,
      platform: "linux",
      heard,
    });
    expect(applyEnding.exitCode).toBe(0);
    expect(applyEnding.status).toBe("in-step");
    expect(fs.readFileSync(marker, "utf8")).toBe("ok\n");
    expect(fs.readFileSync(orderFile, "utf8").trim().split("\n")).toEqual([
      "deliver-agent",
      "reconcile-hooks",
    ]);
    expect(heard.out).toContain("Hooks reconciled: reconciled 2 hosts");
    const homeIndex = applyEnding.steps.findIndex(
      ({ step }) => step === "home-files",
    );
    const hooksIndex = applyEnding.steps.findIndex(
      ({ step }) => step === "hooks-reconcile",
    );
    expect(hooksIndex).toBeGreaterThan(homeIndex);
    expect(applyEnding.steps[hooksIndex]).toEqual({
      step: "hooks-reconcile",
      outcome: "done",
      detail: "reconciled 2 hosts",
    });
    expect(fs.existsSync(p.receipt)).toBe(true);

    // Also runs on macOS ("darwin").
    fs.rmSync(marker, { force: true });
    const darwinEnding = await runPull(p, {
      apply: true,
      platform: "darwin",
    });
    expect(darwinEnding.exitCode).toBe(0);
    expect(darwinEnding.steps.map(({ step }) => step)).toContain(
      "hooks-reconcile",
    );
    expect(fs.existsSync(marker)).toBe(true);

    // Skips hooks-reconcile when deliver-agent.ts fails (avoids cascade failure).
    fs.rmSync(marker, { force: true });
    commitRelease(
      p.private,
      "scripts/deliver-agent.ts",
      ['console.error("agent boom");', "process.exit(1);", ""].join("\n"),
    );
    const agentFailEnding = await runPull(p, {
      apply: true,
      platform: "linux",
    });
    expect(agentFailEnding.exitCode).toBe(1);
    expect(agentFailEnding.steps.map(({ step }) => step)).not.toContain(
      "hooks-reconcile",
    );
    expect(fs.existsSync(marker)).toBe(false);
  });

  test("a failing or timing-out scripts/reconcile-hooks.ts records failed and withholds last-applied.json", async () => {
    const p = pair();
    commitRelease(
      p.private,
      "scripts/reconcile-hooks.ts",
      ['console.error("reconcile-hooks boom");', "process.exit(1);", ""].join(
        "\n",
      ),
    );
    const heardFail = listener();
    const failEnding = await runPull(p, {
      apply: true,
      platform: "linux",
      heard: heardFail,
    });
    expect(failEnding.exitCode).toBe(1);
    expect(failEnding.steps).toContainEqual({
      step: "hooks-reconcile",
      outcome: "failed",
      detail: "reconcile-hooks boom",
    });
    expect(heardFail.err).toContain(
      "Hooks not reconciled: reconcile-hooks boom",
    );
    expect(heardFail.err.join("\n")).toContain(
      "hook reconciliation failed; the pair is not recorded as applied",
    );
    expect(fs.existsSync(p.receipt)).toBe(false);

    commitRelease(
      p.private,
      "scripts/reconcile-hooks.ts",
      ["await Bun.sleep(30_000);", ""].join("\n"),
    );
    const heardTimeout = listener();
    const timeoutEnding = await runPull(p, {
      apply: true,
      platform: "linux",
      hooksReconcileTimeoutSeconds: 1,
      heard: heardTimeout,
    });
    expect(timeoutEnding.exitCode).toBe(1);
    expect(timeoutEnding.steps).toContainEqual({
      step: "hooks-reconcile",
      outcome: "failed",
      detail: "timed out after 1 seconds",
    });
    expect(heardTimeout.err).toContain(
      "Hooks not reconciled: timed out after 1 seconds",
    );
    expect(fs.existsSync(p.receipt)).toBe(false);
  });

  test("pull --apply runs scripts/refresh-client-record.ts on POSIX before sync and after tools-after-sync, and skips on --check or win32", async () => {
    const p = pair();
    const orderFile = path.join(p.root, "client-record-order.log");
    commitRelease(
      p.private,
      "scripts/refresh-client-record.ts",
      [
        'import * as fs from "node:fs";',
        'import * as os from "node:os";',
        'import * as path from "node:path";',
        `fs.appendFileSync(${JSON.stringify(orderFile)}, "refresh\\n", "utf8");`,
        'const marker = path.join(os.homedir(), ".local", "share", "cliproxyapi", "client-install-record.json");',
        "fs.mkdirSync(path.dirname(marker), { recursive: true });",
        "const existed = fs.existsSync(marker);",
        'fs.writeFileSync(marker, JSON.stringify({ version: 1, clients: {} }) + "\\n", "utf8");',
        "if (!existed) console.log(JSON.stringify({ changed: true }));",
        "",
      ].join("\n"),
    );
    const marker = path.join(
      p.home,
      ".local",
      "share",
      "cliproxyapi",
      "client-install-record.json",
    );

    const checkEnding = await runPull(p, { apply: false, platform: "linux" });
    expect(checkEnding.steps.map(({ step }) => step)).not.toContain(
      "client-record-before-sync",
    );
    expect(checkEnding.steps.map(({ step }) => step)).not.toContain(
      "client-record-after-tools",
    );
    expect(fs.existsSync(marker)).toBe(false);

    const winEnding = await runPull(p, { apply: true, platform: "win32" });
    expect(winEnding.steps.map(({ step }) => step)).not.toContain(
      "client-record-before-sync",
    );
    expect(winEnding.steps.map(({ step }) => step)).not.toContain(
      "client-record-after-tools",
    );
    expect(fs.existsSync(marker)).toBe(false);

    const blockedEnding = await runPull(p, {
      apply: true,
      platform: "linux",
      sync: fakeSync(2).layer,
    });
    expect(blockedEnding.exitCode).toBe(2);
    expect(blockedEnding.steps.map(({ step }) => step)).toContain(
      "client-record-before-sync",
    );
    expect(blockedEnding.steps.map(({ step }) => step)).not.toContain(
      "client-record-after-tools",
    );

    fs.rmSync(orderFile, { force: true });
    fs.rmSync(marker, { force: true });
    const heard = listener();
    const syncLayer = Layer.succeed(
      SyncStep,
      SyncStep.of({
        run: () =>
          Effect.sync(() => {
            fs.appendFileSync(orderFile, "sync\n", "utf8");
            return { status: 0 as const };
          }),
      }),
    );
    const applyEnding = await runPull(p, {
      apply: true,
      platform: "darwin",
      heard,
      sync: syncLayer,
      installTools: () =>
        Effect.sync(() => {
          fs.appendFileSync(orderFile, "tools\n", "utf8");
        }),
    });
    expect(applyEnding.exitCode).toBe(0);
    expect(applyEnding.status).toBe("in-step");
    expect(fs.readFileSync(orderFile, "utf8").trim().split("\n")).toEqual([
      "tools",
      "refresh",
      "sync",
      "tools",
      "refresh",
    ]);
    expect(heard.out).toContain(
      'Client install record refreshed: {"changed":true}',
    );
    expect(
      heard.out.filter((line) =>
        line.startsWith("Client install record refreshed:"),
      ).length,
    ).toBe(1);
    const beforeIdx = applyEnding.steps.findIndex(
      ({ step }) => step === "client-record-before-sync",
    );
    const syncIdx = applyEnding.steps.findIndex(({ step }) => step === "sync");
    const toolsAfterIdx = applyEnding.steps.findIndex(
      ({ step }) => step === "tools-after-sync",
    );
    const afterIdx = applyEnding.steps.findIndex(
      ({ step }) => step === "client-record-after-tools",
    );
    expect(beforeIdx).toBeGreaterThan(-1);
    expect(beforeIdx).toBeLessThan(syncIdx);
    expect(afterIdx).toBeGreaterThan(toolsAfterIdx);
    expect(fs.existsSync(p.receipt)).toBe(true);
  });

  test("client-record-before-sync failure still lets tools-after-sync recover, while client-record-after-tools failure or timeout withholds last-applied.json", async () => {
    const p = pair();
    const readyFile = path.join(p.root, "tool-ready");
    commitRelease(
      p.private,
      "scripts/refresh-client-record.ts",
      [
        'import * as fs from "node:fs";',
        `if (!fs.existsSync(${JSON.stringify(readyFile)})) { console.error("not installed yet"); process.exit(1); }`,
        'console.log("recovered");',
        "",
      ].join("\n"),
    );
    let installs = 0;
    const recovered = await runPull(p, {
      apply: true,
      platform: "linux",
      installTools: () =>
        Effect.sync(() => {
          installs += 1;
          if (installs === 2) {
            fs.writeFileSync(readyFile, "ok\n", "utf8");
          }
        }),
    });
    expect(recovered.exitCode).toBe(0);
    expect(recovered.steps).toContainEqual({
      step: "client-record-before-sync",
      outcome: "failed",
      detail: "not installed yet",
    });
    expect(recovered.steps).toContainEqual({
      step: "client-record-after-tools",
      outcome: "done",
      detail: "recovered",
    });
    expect(fs.existsSync(p.receipt)).toBe(true);

    const pFail = pair();
    commitRelease(
      pFail.private,
      "scripts/refresh-client-record.ts",
      ['console.error("missing codex");', "process.exit(1);", ""].join("\n"),
    );
    const heardFail = listener();
    const failEnding = await runPull(pFail, {
      apply: true,
      platform: "linux",
      heard: heardFail,
    });
    expect(failEnding.exitCode).toBe(1);
    expect(failEnding.steps).toContainEqual({
      step: "client-record-after-tools",
      outcome: "failed",
      detail: "missing codex",
    });
    expect(heardFail.err).toContain(
      "Client install record not refreshed: missing codex",
    );
    expect(heardFail.err.join("\n")).toContain(
      "client install record refresh failed; the pair is not recorded as applied",
    );
    expect(fs.existsSync(pFail.receipt)).toBe(false);

    commitRelease(
      pFail.private,
      "scripts/refresh-client-record.ts",
      ["await Bun.sleep(30_000);", ""].join("\n"),
    );
    const heardTimeout = listener();
    const timeoutEnding = await runPull(pFail, {
      apply: true,
      platform: "linux",
      clientRecordRefreshTimeoutSeconds: 1,
      heard: heardTimeout,
    });
    expect(timeoutEnding.exitCode).toBe(1);
    expect(timeoutEnding.steps).toContainEqual({
      step: "client-record-after-tools",
      outcome: "failed",
      detail: "timed out after 1 seconds",
    });
    expect(fs.existsSync(pFail.receipt)).toBe(false);
  });

  describe("the check of the installed tools", () => {
    const SCRIPT = "scripts/check-installed.ts";
    const checkFile = (p: Pair) => path.join(p.state, "last-tool-check.json");
    const readCheck = (p: Pair): unknown =>
      JSON.parse(fs.readFileSync(checkFile(p), "utf8"));
    const findings = (value: unknown) =>
      `console.log(${JSON.stringify(JSON.stringify(value))});\n`;
    const publishBeforeExit = (p: Pair) =>
      `await Bun.write(${JSON.stringify(path.join(p.state, "installed-check.json"))}, JSON.stringify({
        public: process.argv[3], private: process.argv[4], at: new Date().toISOString(), broken: [], unclear: [],
      }));\n`;
    const stepsOf = (ending: Ending) => ending.steps.map(({ step }) => step);

    test("the installed release decides which check runs even if the checkout moves during installation", async () => {
      for (const hasCheck of [true, false]) {
        const p = pair();
        const approved = hasCheck
          ? commit(
              p.privateOrigin,
              SCRIPT,
              findings({ summary: "tested", broken: ["tool failed"] }),
            )
          : p.privateInitial;
        p.setTested(p.privateOrigin, approved);
        const pending = commit(
          p.privateOrigin,
          SCRIPT,
          findings({ summary: "pending", broken: [] }),
        );
        const ending = await runPull(p, {
          update: true,
          apply: true,
          installTools: () =>
            Effect.sync(() => {
              gitIn(p.private, "pull", "-q", "--ff-only");
            }),
        });
        expect(p.head(p.private)).toBe(pending);
        expect(JSON.parse(fs.readFileSync(p.receipt, "utf8"))).toMatchObject({
          private: approved,
        });
        const check = ending.steps.find(
          ({ step }) => step === "installed-tools",
        );
        if (hasCheck) {
          expect(check).toMatchObject({
            outcome: "failed",
            detail: "tested; tool failed",
          });
        } else {
          expect(check).toBeUndefined();
        }
        expect(ending.exitCode).toBe(hasCheck ? 1 : 0);
      }
    });

    test("it gets the release as the last step of an applying pull, once the receipt is written", async () => {
      for (const platform of ["linux", "darwin"] as const) {
        const p = pair();
        const seen = path.join(p.root, "seen.json");
        commitRelease(
          p.private,
          SCRIPT,
          [
            'import * as fs from "node:fs";',
            `fs.writeFileSync(${JSON.stringify(seen)}, JSON.stringify({ args: process.argv.slice(2), home: process.env.HOME, receipt: JSON.parse(fs.readFileSync(${JSON.stringify(p.receipt)}, "utf8")) }));`,
            findings({ summary: "2 of 2 work, in 0.1 s", broken: [] }),
          ].join("\n"),
        );
        const heard = listener();
        const ending = await runPull(p, { apply: true, platform, heard });
        const release = {
          public: gitIn(p.public, "rev-parse", "HEAD"),
          private: gitIn(p.private, "rev-parse", "HEAD"),
        };
        expect(ending).toMatchObject({ exitCode: 0, status: "in-step" });
        expect(ending.steps.at(-1)).toEqual({
          step: "installed-tools",
          outcome: "done",
          detail: "2 of 2 work, in 0.1 s",
        });
        expect(heard.out).toContain(
          "Installed tools checked: 2 of 2 work, in 0.1 s",
        );
        expect(JSON.parse(fs.readFileSync(seen, "utf8"))).toMatchObject({
          args: ["--release", release.public, release.private],
          home: p.home,
          receipt: release,
        });
      }
    });

    test("a repeat clears the prior pass before starting the check, even if the script crashes", async () => {
      const p = pair();
      const crash = path.join(p.root, "crash");
      const seen = path.join(p.root, "seen");
      commitRelease(
        p.private,
        SCRIPT,
        [
          'import * as fs from "node:fs";',
          `if (fs.existsSync(${JSON.stringify(crash)})) {`,
          `  fs.copyFileSync(${JSON.stringify(checkFile(p))}, ${JSON.stringify(seen)});`,
          '  console.error("checker unavailable");',
          "  process.exit(1);",
          "}",
          findings({ summary: "ok", broken: [] }),
        ].join("\n"),
      );
      const installed = {
        public: p.head(p.public),
        private: p.head(p.private),
      };
      const healthy = { ...installed, broken: [], unclear: [] };
      expect((await runPull(p, { apply: true })).exitCode).toBe(0);
      const prior = readCheck(p);
      expect(prior).toEqual({ ...healthy, at: dig(prior, "at") });
      const receipt = fs.readFileSync(p.receipt);
      fs.writeFileSync(crash, "");
      expect((await runPull(p, { apply: true })).exitCode).toBe(1);
      const incomplete = readCheck(p);
      const started = dig(incomplete, "at");
      expect(started).toMatch(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/u);
      expect(incomplete).toEqual({
        ...installed,
        at: started,
        status: "incomplete",
      });
      expect(JSON.parse(fs.readFileSync(seen, "utf8"))).toEqual(incomplete);
      expect(fs.readFileSync(p.receipt)).toEqual(receipt);
      fs.rmSync(crash);
      expect((await runPull(p, { apply: true })).exitCode).toBe(0);
      const recovered = readCheck(p);
      const finished = dig(recovered, "at");
      expect(finished).toMatch(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/u);
      expect(recovered).toEqual({ ...healthy, at: finished });
    });

    test("a check whose result cannot be recorded stops the pull and names its file", async () => {
      const p = pair();
      commitRelease(p.private, SCRIPT, findings({ summary: "ok", broken: [] }));
      fs.mkdirSync(checkFile(p), { recursive: true });
      const runId = runIdOf("cannot-record-tools");
      const ending = await runPull(p, { runId, apply: true });
      expect(ending.exitCode).toBe(3);
      expect(ending.stop).toContain(checkFile(p));
      expect(readPullRun(p, runId)).toMatchObject({
        stage: "finalize",
        attention: [{ step: "installed-tools" }],
      });
    });

    test("it does not run in a preview, on Windows, or when the installation is incomplete", async () => {
      const p = pair();
      const ran = path.join(p.root, "ran");
      commitRelease(
        p.private,
        SCRIPT,
        `await Bun.write(${JSON.stringify(ran)}, "");\n`,
      );
      const endings = [
        await runPull(p, { apply: false }),
        await runPull(p, { apply: true, platform: "win32" }),
        await runPull(p, { apply: true, sync: fakeSync(1).layer }),
        await runPull(p, { apply: true, sync: fakeSync(2).layer }),
      ];
      commitRelease(
        p.private,
        "scripts/reconcile-hooks.ts",
        "process.exit(1);\n",
      );
      endings.push(await runPull(p, { apply: true }));
      for (const ending of endings) {
        expect(stepsOf(ending)).toContain("sync");
        expect(stepsOf(ending)).not.toContain("installed-tools");
      }
      expect(fs.existsSync(ran)).toBe(false);
      expect(fs.existsSync(checkFile(p))).toBe(false);
    });

    test("a broken tool fails the pull and is named in its report, and the release stays installed", async () => {
      const p = pair();
      const broken = [
        "browser: `agent-browser batch`: exit 127: not found",
        "codex: `codex exec`: no answer after 60 s",
      ];
      const unclear = ["viewer: too busy"];
      commitRelease(
        p.private,
        SCRIPT,
        findings({ summary: "1 of 4 work, in 9.0 s", broken, unclear }),
      );
      const heard = listener();
      const runId = runIdOf("broken-tool");
      const ending = await runPull(p, { runId, apply: true, heard });
      expect(ending).toMatchObject({
        exitCode: 1,
        status: "changes-remain",
        stop: null,
      });
      expect(fs.existsSync(p.receipt)).toBe(true);
      expect(
        heard.err.filter((line) => line.startsWith("Installed tool broken: ")),
      ).toEqual(broken.map((line) => `Installed tool broken: ${line}`));
      expect(readCheck(p)).toMatchObject({ broken, unclear });
      expect(readPullRun(p, runId)).toMatchObject({
        status: "changes_remain",
        exitCode: 1,
        configApplied: true,
        toolsInstalled: true,
        summary: broken.join("; "),
        attention: broken.map((detail) => ({
          step: "installed-tools",
          kind: "failed",
          detail,
        })),
      });
    });

    test("a check that crashes, prints no findings or takes too long blames no tool", async () => {
      const p = pair();
      const cases = [
        {
          script: 'console.error("no such module"); process.exit(1);\n',
          why: "no such module",
        },
        {
          script:
            publishBeforeExit(p) +
            'console.error("late crash"); process.exit(1);\n',
          why: "late crash",
        },
        { script: 'console.log("hello");\n', why: "exited 0 without findings" },
        {
          script: findings({ summary: "busy", broken: [], unclear: "viewer" }),
          why: "exited 0 without findings",
        },
        {
          script: "await Bun.sleep(30_000);\n",
          why: "timed out after 1 seconds",
        },
      ];
      for (const { script, why } of cases) {
        commitRelease(p.private, SCRIPT, script);
        const heard = listener();
        const ending = await runPull(p, {
          apply: true,
          heard,
          ...(why.startsWith("timed")
            ? { installedCheckTimeoutSeconds: 1 }
            : {}),
        });
        expect(ending.exitCode).toBe(1);
        expect(ending.steps.at(-1)).toEqual({
          step: "installed-tools",
          outcome: "failed",
          detail: why,
        });
        if (why === "late crash") {
          const early: unknown = JSON.parse(
            fs.readFileSync(path.join(p.state, "installed-check.json"), "utf8"),
          );
          expect(early).toMatchObject({
            public: p.head(p.public),
            private: p.head(p.private),
            broken: [],
            unclear: [],
          });
        }
        expect(heard.err).toContain(`Installed tools not checked: ${why}`);
        expect(heard.err.join("\n")).not.toContain("Installed tool broken");
        expect(fs.existsSync(p.receipt)).toBe(true);
        expect(readCheck(p)).toMatchObject({
          private: p.head(p.private),
          status: "incomplete",
        });
      }
    });

    test.skipIf(process.platform === "win32")(
      "a check that the pull stops, at its limit or with itself, can first close what it started",
      async () => {
        const p = pair();
        const started = path.join(p.root, "started");
        const closed = path.join(p.root, "closed");
        commitRelease(
          p.private,
          SCRIPT,
          [
            'import * as fs from "node:fs";',
            `process.on("SIGTERM", () => setTimeout(() => { fs.writeFileSync(${JSON.stringify(closed)}, ""); process.exit(143); }, 300));`,
            publishBeforeExit(p),
            `fs.writeFileSync(${JSON.stringify(started)}, "");`,
            "await Bun.sleep(120_000);",
          ].join("\n"),
        );
        // A check that starts slower than the limit gets a longer one.
        for (const limit of [2, 10, 30]) {
          const ending = await runPull(p, {
            apply: true,
            installedCheckTimeoutSeconds: limit,
          });
          expect(ending.steps.at(-1)?.detail).toBe(
            `timed out after ${String(limit)} seconds`,
          );
          if (fs.existsSync(started)) break;
        }
        expect(fs.existsSync(closed)).toBe(true);

        fs.rmSync(started);
        fs.rmSync(closed);
        const runId = runIdOf("stop-installed-check");
        const child = Bun.spawn(
          [
            bun,
            "-e",
            [
              `const { runPull } = await import(${JSON.stringify(path.join(import.meta.dir, "pull-fixtures.ts"))});`,
              `await runPull(${JSON.stringify(p)}, { apply: true, runId: ${JSON.stringify(runId)} });`,
            ].join("\n"),
          ],
          { stdout: "ignore", stderr: "ignore" },
        );
        try {
          const deadline = Date.now() + 30_000;
          while (!fs.existsSync(started) && Date.now() < deadline) {
            await Bun.sleep(20);
          }
          expect(fs.existsSync(started)).toBe(true);
          child.kill("SIGTERM");
          expect(await child.exited).not.toBe(0);
          expect(fs.existsSync(closed)).toBe(true);
          expect(readCheck(p)).toMatchObject({ status: "incomplete" });
          expect(readPullRun(p, runId)).toMatchObject({
            status: "stopped",
            stage: "finalize",
            attention: [{ step: "installed-tools" }],
          });
        } finally {
          child.kill("SIGKILL");
        }
      },
    );
  });

  test("failed home-files or mcp-servers withholds last-applied.json", async () => {
    const pHome = pair();
    fs.mkdirSync(pHome.state, { recursive: true });
    fs.writeFileSync(path.join(pHome.state, "home-files.json"), "{invalid");
    const heardHome = listener();
    const homeEnding = await runPull(pHome, {
      apply: true,
      platform: "linux",
      heard: heardHome,
    });
    expect(homeEnding.exitCode).toBe(1);
    expect(
      homeEnding.steps.find(({ step }) => step === "home-files")?.outcome,
    ).toBe("failed");
    expect(heardHome.err.join("\n")).toContain(
      "home file delivery failed; the pair is not recorded as applied",
    );
    expect(fs.existsSync(pHome.receipt)).toBe(false);

    const pMcp = pair();
    commitRelease(
      pMcp.private,
      "config/cua-driver/mcp.toml",
      'wrapper = "yes"\n',
    );
    const heardMcp = listener();
    const mcpEnding = await runPull(pMcp, {
      apply: true,
      platform: "linux",
      heard: heardMcp,
    });
    expect(mcpEnding.exitCode).toBe(1);
    expect(
      mcpEnding.steps.find(({ step }) => step === "mcp-servers")?.outcome,
    ).toBe("failed");
    expect(heardMcp.err.join("\n")).toContain(
      "MCP server configuration failed; the pair is not recorded as applied",
    );
    expect(fs.existsSync(pMcp.receipt)).toBe(false);
  });

  test("a pull on macOS points the cua-driver MCP server when configured", async () => {
    const p = pair();
    commitRelease(p.private, "config/cua-driver/mcp.toml", "wrapper = true\n");
    commitRelease(
      p.private,
      "config/agent-env/home/.local/bin/cua-driver-defaults",
      "#!/bin/sh\n",
    );
    fs.mkdirSync(p.home, { recursive: true });
    const claudeConfig = path.join(p.home, ".claude.json");
    fs.writeFileSync(
      claudeConfig,
      JSON.stringify(
        {
          mcpServers: {
            "cua-driver": {
              command: "/usr/local/bin/cua-driver",
              args: ["mcp"],
            },
          },
        },
        null,
        2,
      ),
      "utf8",
    );
    const ending = await runPull(p, { apply: true, platform: "darwin" });
    expect(ending.exitCode).toBe(0);
    expect(ending.steps).toContainEqual({
      step: "mcp-servers",
      outcome: "changes",
      detail: "1 changed, 0 left",
    });
    const updated: unknown = JSON.parse(fs.readFileSync(claudeConfig, "utf8"));
    expect(dig(updated, "mcpServers", "cua-driver", "command")).toBe(
      path.join(p.home, ".local", "bin", "cua-driver-defaults"),
    );
    expect(
      dig(updated, "mcpServers", "cua-driver", "env", "CUA_DRIVER_BIN"),
    ).toBe("/usr/local/bin/cua-driver");
    expect(fs.existsSync(p.receipt)).toBe(true);
  });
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
