// Plays weeks of a computer that updates itself, with the real pull and real Git. Releases come, get taken back or wait for
// their tests, syncs fail, pulls are killed or run at the same time, and somebody edits a checkout or types `git pull`. A
// failure names its seed, and the same seed plays the same week again.
import { test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { IS_WINDOWS } from "@dotfiles/platform/testing";
import { Schema } from "effect";
import { installed, installing, readRelease } from "./pull-days-child.ts";
import type { Ends, Killed } from "./pull-days-child.ts";
import { bun, commit, ENV, gitIn, Pair, runPull } from "./pull-fixtures.ts";

/** The weeks that each run plays. 0 turns this off. Git starts slowly on Windows. */
const WEEKS: number = IS_WINDOWS ? 1 : 4;
const isDaily = ["schedule", "workflow_dispatch"].includes(
  process.env["GITHUB_EVENT_NAME"] ?? "",
);
/** A change plays the same weeks each time, so that it never fails for a fault that it didn't bring. The daily run plays new ones. */
const FIRST = isDaily ? Math.floor(Date.now() / 86_400_000) * 100 : 0;
const PLAYED = isDaily ? WEEKS * 5 : WEEKS;
const EVENTS = 16;

const decodeReceipt = Schema.decodeUnknownSync(
  Schema.fromJsonString(
    Schema.Struct({
      at: Schema.String,
      public: Schema.String,
      private: Schema.String,
      toolsInstalled: Schema.Literal(true),
    }),
  ),
  { onExcessProperty: "error" },
);

const randomFrom = (seed: number) => {
  let state = seed;
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let mixed = Math.imul(state ^ (state >>> 15), 1 | state);
    mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed;
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 2 ** 32;
  };
};

const SIDES = ["public", "private"] as const;
type Side = (typeof SIDES)[number];
const FILE = { public: "content", private: "release.toml" } as const;

const play = async (seed: number) => {
  const random = randomFrom(seed);
  const upTo = (most: number) => Math.floor(random() * most);
  const pick = <A>(from: readonly [A, ...ReadonlyArray<A>]): A =>
    from[upTo(from.length)] ?? from[0];
  const p = new Pair();
  const origin = { public: p.publicOrigin, private: p.privateOrigin };
  /** Every commit on main, the oldest first, and what its file says. */
  const commits = {
    public: [{ sha: p.initial, text: "first" }],
    private: [
      { sha: p.privateInitial, text: `public_commit = "${p.initial}"\n` },
    ],
  };
  const tested = { public: 0, private: 0 };
  /** Whatever may be installed: each commit that was the release at some time. */
  const released = new Set([p.initial, p.privateInitial]);
  let live: number | undefined;
  /** What somebody has written into a checkout and not yet taken back. */
  const edits = new Map<Side, string>();
  const story: Array<string> = [];
  const wrong = (what: string): never => {
    throw new Error(
      `Seed ${String(seed)}: ${what}.\n${story.map((line, at) => `${String(at + 1)}. ${line}`).join("\n")}`,
    );
  };

  const newest = () => {
    const at = { public: tested.public, private: live ?? tested.private };
    const of = (side: Side) => {
      const found = commits[side][at[side]];
      return found ?? wrong(`the made-up world has no ${side} release`);
    };
    return { public: of("public"), private: of("private") };
  };
  const receipt = () =>
    fs.existsSync(p.receipt)
      ? decodeReceipt(fs.readFileSync(p.receipt, "utf8"))
      : null;

  const release = (side: Side) => {
    const text = `${side} ${String(commits[side].length)}\n`;
    commits[side].push({ sha: commit(origin[side], FILE[side], text), text });
    const isTested = random() < 0.5;
    if (isTested) {
      tested[side] = commits[side].length - 1;
      if (side === "private") live = undefined;
    }
    share();
    story.push(
      `a ${side} release${isTested ? "" : " that waits for its tests"}`,
    );
  };
  const share = () => {
    const target = newest();
    released.add(target.public.sha).add(target.private.sha);
    for (const side of SIDES)
      p.setTested(origin[side], commits[side][tested[side]]?.sha ?? null);
    const back = live === undefined ? undefined : commits.private[live];
    if (
      fs.existsSync(path.join(p.privateOrigin, ".git/refs/heads/live")) ||
      back
    )
      p.setLive(back?.sha ?? null);
  };

  const check = (code: number, before: unknown, hasFetched = true) => {
    story.push(`  it ended with ${String(code)}`);
    for (const [side, text] of edits)
      if (fs.readFileSync(path.join(p[side], FILE[side]), "utf8") !== text)
        wrong(
          `the pull changed what somebody had written in the ${side} checkout`,
        );
    const after = receipt();
    if (code !== 0) {
      if (JSON.stringify(after) !== JSON.stringify(before))
        wrong("a pull that didn't end well says that it installed a release");
      return;
    }
    const target = newest();
    if (
      hasFetched &&
      (after?.public !== target.public.sha ||
        after.private !== target.private.sha)
    )
      wrong(
        `a pull ended well, and its receipt names ${JSON.stringify(after)} in place of ${target.public.sha} and ${target.private.sha}`,
      );
    const textOf = (side: Side) => {
      const found = commits[side].find(({ sha }) => sha === after?.[side]);
      return found !== undefined && released.has(found.sha)
        ? found.text
        : wrong(`the ${side} commit in the receipt was never released`);
    };
    const is = JSON.stringify(installed(p.home));
    const says = JSON.stringify({
      public: textOf("public"),
      private: textOf("private"),
    });
    if (is !== says) wrong(`the receipt says ${says}, and installed is ${is}`);
  };
  const pull = async (ends: Ends = "well", hasFetched = true) => {
    story.push(
      `a pull ${hasFetched ? "" : "without a fetch "}whose sync ends: ${ends}`,
    );
    const before = receipt();
    const { exitCode, stop } = await runPull(p, {
      update: hasFetched,
      apply: true,
      sync: installing(ends, p.home),
    });
    if (stop)
      story.push(`  ${stop.replaceAll(p.root, "").split("\n", 1)[0] ?? ""}`);
    check(exitCode, before, hasFetched);
    // Nobody leaves an edit in the way for long.
    if (exitCode === 3 && edits.size > 0 && random() < 0.7) takeBack();
    return exitCode;
  };
  const twoPulls = async () => {
    story.push("two pulls at the same time");
    const before = receipt();
    const ended = await Promise.all(
      [0, 1].map(() =>
        runPull(p, {
          update: true,
          apply: true,
          waitSeconds: 60,
          sync: installing("well", p.home),
        }),
      ),
    );
    const codes = ended.map(({ exitCode }) => exitCode);
    if (codes[0] !== codes[1]) wrong(`they ended with ${codes.join(" and ")}`);
    check(codes[0] ?? 3, before);
  };
  /** The copies of a release that pulls work from. */
  const copies = () =>
    fs.existsSync(p.state)
      ? fs
          .readdirSync(p.state)
          .filter((name) => name.startsWith("release-"))
          .map((name) => path.join(p.state, name))
      : [];
  const killed = async () => {
    const how: Killed =
      random() < 0.6
        ? `git ${1 + upTo(60)}`
        : pick(["in the sync", "before the tools", "after the sync"]);
    story.push(`a pull that is killed: ${how}`);
    const child = Bun.spawn(
      [
        bun,
        "--no-env-file",
        path.join(import.meta.dir, "pull-days-child.ts"),
        p.public,
        p.private,
        p.home,
        how,
      ],
      { env: ENV, stdout: "ignore", stderr: "pipe" },
    );
    const said = await new Response(child.stderr).text();
    await child.exited;
    // The Git call goes on without its pull. The week goes on once that call has ended.
    const ended = path.join(p.home, "git-calls.ended");
    if (child.signalCode === "SIGKILL" && how.startsWith("git")) {
      while (!fs.existsSync(ended)) await Bun.sleep(5);
      fs.rmSync(ended);
    }
    story.push(
      child.signalCode === "SIGKILL" ? "  it was killed" : "  it ended before",
    );
    if (child.signalCode === null && child.exitCode !== 0) wrong(said);
    // By the next pull that ends well, whatever it left is two days old.
    const twoDaysAgo = Date.now() / 1000 - 2 * 86_400;
    for (const copy of copies()) fs.utimesSync(copy, twoDaysAgo, twoDaysAgo);
  };

  const edit = (side: Side) => {
    const text = `somebody's own words ${String(story.length)}\n`;
    fs.writeFileSync(path.join(p[side], FILE[side]), text);
    edits.set(side, text);
    story.push(`somebody edits the ${side} checkout`);
  };
  const takeBack = () => {
    for (const side of edits.keys())
      gitIn(p[side], "checkout", "-q", "--", ".");
    if (edits.size > 0) story.push("the edits are taken back");
    edits.clear();
  };
  const plainPull = (side: Side) => {
    story.push(`somebody types git pull in the ${side} checkout`);
    try {
      gitIn(p[side], "pull", "-q", "--ff-only");
    } catch {
      story.push("  Git refuses");
    }
  };
  const rollBack = () => {
    if (tested.private === 0) return;
    live = upTo(tested.private);
    share();
    story.push(`the private release goes back to ${String(live)}`);
  };

  try {
    for (let event = 0; event < EVENTS; event++) {
      const what = random();
      if (what < 0.34) release(pick(SIDES));
      else if (what < 0.4) rollBack();
      else if (what < 0.48) plainPull(pick(SIDES));
      else if (what < 0.52) edit(pick(SIDES));
      else if (what < 0.6 && !IS_WINDOWS) await killed();
      else if (what < 0.64) await twoPulls();
      else
        await pull(
          pick(["well", "well", "crashes", "stops", "changes remain"]),
          random() < 0.7,
        );
    }
    // Afterwards nothing stands in the way, and the next pull brings the newest release.
    takeBack();
    // The sync of a pull that was killed just now may still read this copy.
    const young = path.join(p.state, "release-young");
    fs.mkdirSync(young, { recursive: true });
    if ((await pull()) !== 0)
      wrong("nothing is in the way any more, and the pull doesn't end well");
    for (const side of SIDES)
      if (
        readRelease(p)[side] !== newest()[side].text &&
        gitIn(p[side], "status", "--porcelain") !== ""
      )
        wrong(`the ${side} checkout isn't clean`);
    if (copies().join() !== young)
      wrong(`of the copies of a release, these are left: ${copies().join()}`);
  } finally {
    p.dispose();
  }
};

// Four side by side, because each waits for Git most of the time.
const rounds = Array.from({ length: Math.ceil(PLAYED / 4) }, (_, round) =>
  Array.from(
    { length: Math.min(4, PLAYED - round * 4) },
    (_, at) => FIRST + round * 4 + at,
  ),
);
test.each(rounds.map((seeds) => ({ seeds })))(
  "a computer gets the newest release after whatever has gone wrong, and never claims one that it lacks ($seeds)",
  async ({ seeds }) => {
    await Promise.all(seeds.map(play));
  },
);
