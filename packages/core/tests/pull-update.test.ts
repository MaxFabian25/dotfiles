import { afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { LockHeldError, ProcessLock, processStart } from "@dotfiles/platform";
import { Effect, Fiber, Layer, Result } from "effect";
import { TestClock } from "effect/testing";
import {
  STEPS,
  clean,
  fetchOrigin,
  git,
  update,
  withPullLock,
} from "../src/index.ts";
import {
  bun,
  commit,
  ENV,
  failureMessage as failure,
  fakeGit,
  gitIn,
  listener,
  Pair,
  runPull,
  runWithLock as run,
  tempRoot,
} from "./pull-fixtures.ts";

/** A stop for local commits, with the branch name that it gives them, which holds the time, as BRANCH. */
const undated = (stop: string) =>
  stop.replaceAll(/\blocal-work-\d{8}T\d{6}\b/gu, "BRANCH");
const localCommits = (tree: string) =>
  `${tree}: selected release would discard local commits, which main lacks; no checkout was advanced · ${STEPS.keepCommits("BRANCH")}`;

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

describe("Pair fixture template", () => {
  test("copies an isolated pair whose remotes point to its own origins", () => {
    const first = pair();
    const second = pair();
    expect(first.root).not.toBe(second.root);
    expect(
      path.resolve(gitIn(first.public, "remote", "get-url", "origin")),
    ).toBe(path.resolve(first.publicOrigin));
    expect(
      path.resolve(gitIn(first.private, "remote", "get-url", "origin")),
    ).toBe(path.resolve(first.privateOrigin));
    expect(
      path.resolve(gitIn(second.public, "remote", "get-url", "origin")),
    ).toBe(path.resolve(second.publicOrigin));
    expect(
      path.resolve(gitIn(second.private, "remote", "get-url", "origin")),
    ).toBe(path.resolve(second.privateOrigin));

    const moved = commit(first.publicOrigin, "only-in-first", "isolated");
    first.setTested(first.publicOrigin, null);
    expect(first.head(first.publicOrigin)).toBe(moved);

    const third = pair();
    expect(third.head(third.publicOrigin)).toBe(third.initial);
    expect(third.head(third.public)).toBe(third.initial);
    expect(gitIn(third.publicOrigin, "rev-parse", "refs/heads/tested")).toBe(
      third.initial,
    );
    expect(fs.existsSync(path.join(third.publicOrigin, "only-in-first"))).toBe(
      false,
    );
  });
});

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

  test("a stop for local changes names five files and counts the others", async () => {
    const p = pair();
    for (const name of ["a", "b", "c", "d", "e"]) {
      fs.writeFileSync(path.join(p.private, name), "mine");
    }
    const said = async () =>
      failure(await run(update(p.public, p.private, { env: ENV })));
    expect(await said()).toStartWith(
      `${p.private}: local changes in a, b, c, d, e; `,
    );
    for (const name of ["f", "g"]) {
      fs.writeFileSync(path.join(p.private, name), "mine");
    }
    expect(await said()).toStartWith(
      `${p.private}: local changes in a, b, c, d, e and 2 more; `,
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
    ).toBe(
      `${p.private}: local changes in release.toml; they appeared during pull, and no device files changed · ${STEPS.clearCheckout("tracked")}`,
    );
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

  test("a checkout takes the tested commit, keeps a clean checkout ahead on main, and names what main holds back", async () => {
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
    for (const [head, tested, checkoutHead, notes] of [
      [0, 0, 0, [held(two, 0)]],
      [0, 1, 1, [held(one, 1)]],
      [0, 2, 2, []],
      [1, 0, 1, [held(two, 0)]],
      [1, 1, 1, [held(one, 1)]],
      [1, 2, 2, []],
      [2, 0, 2, [held(two, 0)]],
      [2, 1, 2, [held(one, 1)]],
      [2, 2, 2, []],
    ] as const) {
      gitIn(p.public, "reset", "-q", "--hard", commits[head]);
      p.setTested(p.publicOrigin, commits[tested]);
      const outcome = await run(update(p.public, p.private, { env: ENV }));
      expect(outcome).toEqual(
        Result.succeed({
          notes: [...notes],
          selected: { public: commits[tested], private: p.privateInitial },
        }),
      );
      expect(p.head(p.public)).toBe(commits[checkoutHead]);
    }
  });

  test("an applying pull installs origin/tested from .git while leaving a clean checkout ahead on origin/main untouched", async () => {
    const p = pair();
    const testedCommit = commit(p.privateOrigin, "note", "tested release");
    p.setTested(p.privateOrigin, testedCommit);
    const untestedMain = commit(p.privateOrigin, "note", "untested main");
    p.setTested(p.privateOrigin, testedCommit);
    // Simulate an IDE auto-pull advancing the clean checkout to origin/main ahead of origin/tested.
    gitIn(p.private, "pull", "-q", "--ff-only");
    expect(p.head(p.private)).toBe(untestedMain);

    const res = await runPull(p, { apply: true, update: true });
    expect(res.exitCode).toBe(0);
    expect(p.head(p.private)).toBe(untestedMain);
    const receipt: unknown = JSON.parse(
      fs.readFileSync(
        path.join(p.home, ".local/state/dotfiles/last-applied.json"),
        "utf8",
      ),
    );
    expect(receipt).toMatchObject({
      public: p.initial,
      private: testedCommit,
    });
    expect(fs.readFileSync(path.join(p.private, "note"), "utf8")).toBe(
      "untested main",
    );

    // Repeating --apply without --update also succeeds while HEAD stays ahead on origin/main.
    const repeat = await runPull(p, { apply: true, update: false });
    expect(repeat.exitCode).toBe(0);
    expect(p.head(p.private)).toBe(untestedMain);

    // An unpushed local commit on top of origin/main must still be refused by --apply.
    const localCommit = commit(p.private, "note", "unpushed local commit");
    const refused = await runPull(p, { apply: true, update: false });
    expect(refused.exitCode).toBe(3);
    expect(refused.stop).toContain("HEAD must match the release on origin");
    expect(p.head(p.private)).toBe(localCommit);
  });

  test("a clean IDE fast-forward along origin/main during fetch succeeds, while a local commit mid-fetch still stops", async () => {
    const p = pair();
    const testedCommit = commit(p.privateOrigin, "note", "tested release");
    p.setTested(p.privateOrigin, testedCommit);
    const untestedMain = commit(p.privateOrigin, "note", "untested main");
    p.setTested(p.privateOrigin, testedCommit);

    let autoPulled = false;
    const fetch: typeof fetchOrigin = (root, options) =>
      fetchOrigin(root, options).pipe(
        Effect.tap(() =>
          Effect.sync(() => {
            if (root === p.private && !autoPulled) {
              autoPulled = true;
              gitIn(p.private, "merge", "-q", "--ff-only", untestedMain);
            }
          }),
        ),
      );
    const outcome = await run(update(p.public, p.private, { env: ENV, fetch }));
    expect(outcome).toEqual(
      Result.succeed({
        notes: [
          `private: 1 newer commit on main is held back until the tests pass there; this pull installs ${testedCommit.slice(0, 7)}`,
        ],
        selected: { public: p.initial, private: testedCommit },
      }),
    );
    expect(p.head(p.private)).toBe(untestedMain);

    // Contrast: an unpushed local commit created during fetch must still abort.
    let committedLocally = false;
    const fetchWithLocalCommit: typeof fetchOrigin = (root, options) =>
      fetchOrigin(root, options).pipe(
        Effect.tap(() =>
          Effect.sync(() => {
            if (root === p.private && !committedLocally) {
              committedLocally = true;
              commit(p.private, "local-mid-fetch", "unpushed");
            }
          }),
        ),
      );
    const outrun = await run(
      update(p.public, p.private, { env: ENV, fetch: fetchWithLocalCommit }),
    );
    expect(undated(failure(outrun))).toBe(localCommits(p.private));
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
      `${p.public}: origin/tested is not a commit on origin/main; no checkout was advanced · ${STEPS.moveTested(unmerged)}`,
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

  for (const side of ["public", "private"] as const) {
    test(`after an update, a plain git pull leaves the ${side} checkout on its release and names the way to read newer code`, async () => {
      const p = pair();
      const origin = side === "public" ? p.publicOrigin : p.privateOrigin;
      const released = p.head(p[side]);
      await run(update(p.public, p.private, { env: ENV }));
      const untested = commit(origin, "content", "not tested yet");
      for (const args of [
        ["pull"],
        ["pull", "-q", "--ff-only"],
        ["pull", "--rebase"],
        ["pull", "origin"],
      ]) {
        expect(() => gitIn(p[side], ...args)).toThrow(
          /git-fetch-then-git-show-origin\/main/u,
        );
        expect(p.head(p[side])).toBe(released);
      }
      expect(gitIn(p[side], "show", "origin/main:content")).toBe(
        "not tested yet",
      );

      // A worktree shares the checkout's settings, and its own branch still pulls.
      const worktree = path.join(p.root, "worktree");
      gitIn(p[side], "worktree", "add", "-q", "-b", "topic", worktree, "HEAD");
      gitIn(worktree, "branch", "-q", "--set-upstream-to=origin/main");
      gitIn(worktree, "pull", "-q", "--ff-only");
      expect(p.head(worktree)).toBe(untested);

      p.setTested(origin, untested);
      await run(update(p.public, p.private, { env: ENV }));
      expect(p.head(p[side])).toBe(untested);
    });
  }

  test("during a rollback, a plain git pull leaves the private checkout on the live release", async () => {
    const p = pair();
    const newer = commit(p.privateOrigin, "note", "taken back");
    p.setTested(p.privateOrigin, newer);
    await run(update(p.public, p.private, { env: ENV }));
    expect(p.head(p.private)).toBe(newer);
    p.setLive(p.privateInitial);
    await run(update(p.public, p.private, { env: ENV }));
    expect(() => gitIn(p.private, "pull", "-q", "--ff-only")).toThrow();
    expect(p.head(p.private)).toBe(p.privateInitial);
  });

  test("an update that can't write the checkout's settings still installs, and says that git pull can move it", async () => {
    const p = pair();
    const second = commit(p.publicOrigin, "content", "second");
    // Git takes this file as the lock of another program that is writing the settings.
    fs.writeFileSync(path.join(p.public, ".git", "config.lock"), "");
    const outcome = await run(update(p.public, p.private, { env: ENV }));
    expect(p.head(p.public)).toBe(second);
    const { notes } = Result.getOrThrow(outcome);
    expect(notes).toHaveLength(1);
    expect(notes[0]).toStartWith(
      `public: a plain git pull can move this checkout past its release until a later pull stops that: ${p.public}: git config failed: error: could not lock config file`,
    );
  });

  test("local commits that origin/main does not hold stop the update, though a fast-forward would call itself up to date", async () => {
    const p = pair();
    const local = commit(p.public, "content", "an unreviewed local commit");
    const outcome = await run(update(p.public, p.private, { env: ENV }));
    expect(undated(failure(outcome))).toBe(localCommits(p.public));
    expect(p.head(p.public)).toBe(local);
    // The same once main has moved on, so that neither commit holds the other.
    commit(p.publicOrigin, "content", "second");
    const again = await run(update(p.public, p.private, { env: ENV }));
    expect(undated(failure(again))).toBe(localCommits(p.public));
    expect(p.head(p.public)).toBe(local);
  });

  test("a checkout that changes after it was checked and before its merge is not advanced", async () => {
    const p = pair();
    const second = commit(p.publicOrigin, "content", "second");
    await run(update(p.public, p.private, { env: ENV }));
    expect(p.head(p.public)).toBe(second);
    for (const [change, head, stop] of [
      // A file that appears in the checkout.
      [
        () => fs.writeFileSync(path.join(p.public, "new-work"), "mine"),
        second,
        `local changes in new-work; they appeared during pull, and no device files changed · ${STEPS.clearCheckout("untracked")}`,
      ],
      // HEAD moved back to a commit the release holds, which the ancestry check alone would let through.
      [
        () => gitIn(p.public, "reset", "-q", "--hard", p.initial),
        p.initial,
        `its HEAD moved from ${second.slice(0, 7)} to ${p.initial.slice(0, 7)} during pull; no device files changed · ${STEPS.pullAgain()}`,
      ],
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
      expect(failure(outcome)).toBe(`${p.public}: ${stop}`);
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
    expect(stop).toBe(
      `${p.public}: git merge-base did not finish within 5 seconds · ${STEPS.pullAgain()}`,
    );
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
    const badOut = await run(
      git(root, ["status"], {
        env: ENV,
        git: fakeGit("process.stdout.write(new Uint8Array([0x61, 0xff]))"),
      }),
    );
    expect(failure(badOut)).toBe(
      `${root}: git status output is not valid UTF-8 · ${STEPS.fixNamed()}`,
    );
    const failed = await run(
      git(root, ["status"], {
        env: ENV,
        git: fakeGit(
          "process.stderr.write(new Uint8Array([0x20, 0x66, 0x61, 0x74, 0x61, 0x6c, 0x3a, 0x20, 0xff, 0x0d, 0x0a, 0x78])); process.exit(7)",
        ),
      }),
    );
    expect(failure(failed)).toBe(
      `${root}: git status failed: fatal: \ufffd · ${STEPS.fixSaid("Git")}\n  x`,
    );
    const slow = await run(
      git(root, ["fetch"], {
        env: ENV,
        git: fakeGit("setTimeout(() => {}, 30000)"),
        timeoutSeconds: 1,
      }),
    );
    expect(failure(slow)).toBe(
      `${root}: could not read the newest release from origin: git fetch did not finish within 1 seconds: Git had said nothing when its time was up · ${STEPS.reachOrigin(root)}`,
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
    ).toBe(
      `${root}: could not read the newest release from origin: git fetch failed: error: cannot lock ref · ${STEPS.reachOrigin(root)}`,
    );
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
