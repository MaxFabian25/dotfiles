import { afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { Effect, Layer } from "effect";
import { SyncStep } from "../src/index.ts";
import {
  commit,
  ENV,
  fakeSync,
  gitIn,
  listener,
  Pair,
  runPull,
} from "./pull-fixtures.ts";
import type { RunOptions } from "./pull-fixtures.ts";

const CLI = "packages/cli/src/index.ts";
/** A stand-in lock check: the entry is stale when the private lock names another version than the public pin. */
const LOCK_CHECK = `import * as fs from "node:fs";
const at = (flag: string) => process.argv[process.argv.indexOf(flag) + 1] ?? "";
const read = (file: string) => fs.readFileSync(file, "utf8");
const same = read(at("--public") + "/pin") === read(at("--private") + "/lock");
console.log(JSON.stringify({ stale: same ? [] : ["interfaces"], later: 1 }));
process.exit(same ? 0 : 1);
`;

const pairs: Array<Pair> = [];
afterEach(() => {
  for (const made of pairs.splice(0)) {
    made.dispose();
  }
});

/** A device that installed a matching pair, after which only the public half of the next one reached tested. */
async function halfway(check = LOCK_CHECK) {
  const p = new Pair();
  pairs.push(p);
  commit(p.publicOrigin, CLI, check);
  commit(p.publicOrigin, "setup/pin", "1");
  commit(p.privateOrigin, "setup/lock", "1");
  expect((await runPull(p, { update: true, apply: true })).exitCode).toBe(0);
  const installed = { public: p.head(p.public), private: p.head(p.private) };
  const publicHalf = commit(p.publicOrigin, "setup/pin", "2");
  return { p, installed, publicHalf };
}

async function pullAgain(p: Pair, options: RunOptions = {}) {
  const heard = listener();
  const sync = fakeSync(0);
  const ending = await runPull(p, {
    update: true,
    apply: true,
    heard,
    say: heard.say,
    sync: sync.layer,
    ...options,
  });
  return {
    ending,
    out: heard.out.join("\n"),
    err: heard.err.join("\n"),
    heads: { public: p.head(p.public), private: p.head(p.private) },
    syncs: sync.requests.length,
  };
}

/** The public pins that the next pull hands to the sync. */
async function pinsInstalled(p: Pair) {
  const pins: Array<string> = [];
  const sync = Layer.succeed(
    SyncStep,
    SyncStep.of({
      run: ({ root }) =>
        Effect.sync(() => {
          pins.push(fs.readFileSync(path.join(root, "setup/pin"), "utf8"));
          return { status: 0 };
        }),
    }),
  );
  await pullAgain(p, { sync });
  return pins;
}

const receiptOf = (p: Pair): unknown =>
  JSON.parse(fs.readFileSync(p.receipt, "utf8"));

describe("a paired change of which only the public half is tested", () => {
  test("keeps the installed pair without an error, and goes in once the private half is there", async () => {
    const { p, installed, publicHalf } = await halfway();
    // A newer private commit from before the gap waits too: nothing tested it with the installed public commit.
    commit(p.privateOrigin, "note", "unrelated");

    const waiting = await pullAgain(p);
    expect(waiting.ending).toMatchObject({ exitCode: 0, stop: null });
    expect(waiting.heads).toEqual(installed);
    expect(waiting.syncs).toBe(1);
    expect(receiptOf(p)).toMatchObject(installed);
    expect(waiting.out).toContain(
      `${publicHalf.slice(0, 7)} waits for its private half`,
    );
    expect(waiting.out).toContain("interfaces");
    expect(waiting.out).not.toContain("held back until the tests pass");
    expect(waiting.err).toBe("");

    const privateHalf = commit(p.privateOrigin, "setup/lock", "2");
    const after = await pullAgain(p);
    expect(after.ending.exitCode).toBe(0);
    expect(after.heads).toEqual({ public: publicHalf, private: privateHalf });
    expect(receiptOf(p)).toMatchObject(after.heads);
    expect(after.out).not.toContain("waits for its private half");
  });

  test("lets go of a private release that was taken back, and keeps the public one", async () => {
    const { p, installed, publicHalf } = await halfway();
    p.setTested(p.privateOrigin, installed.private);
    const early = commit(p.privateOrigin, "note", "breaks something");
    p.setLive(early);
    gitIn(p.publicOrigin, "reset", "-q", "--hard", installed.public);
    expect((await pullAgain(p)).heads.private).toBe(early);

    gitIn(p.publicOrigin, "reset", "-q", "--hard", publicHalf);
    p.setLive(installed.private);
    const back = await pullAgain(p);
    expect(back.ending).toMatchObject({ exitCode: 0, stop: null });
    expect(back.heads).toEqual(installed);
    expect(receiptOf(p)).toMatchObject(installed);
    expect(back.out).toContain(
      `waits for its private half, whose locks do not match yet: interfaces; this pull installs public ${installed.public.slice(0, 7)} and private ${installed.private.slice(0, 7)}`,
    );
  });

  test("installs a public release that needs no private change at once", async () => {
    const { p, installed } = await halfway();
    commit(p.publicOrigin, "setup/pin", "1");
    const newest = commit(p.publicOrigin, "content", "independent");
    const after = await pullAgain(p);
    expect(after.heads).toEqual({ ...installed, public: newest });
    expect(after.err).toBe("");
  });

  test("goes on to the sync, which names the locks, once a public commit is missing for more than a day", async () => {
    const { p } = await halfway();
    const redate = (hours: number) => {
      const date = `${String(Math.floor(Date.now() / 1000) - hours * 3600)} +0000`;
      const result = Bun.spawnSync(
        ["git", "commit", "-q", "--amend", "--no-edit", "--date", date],
        { cwd: p.publicOrigin, env: { ...ENV, GIT_COMMITTER_DATE: date } },
      );
      expect(result.exitCode).toBe(0);
    };
    redate(23);
    expect((await pullAgain(p)).out).toContain("waits for its private half");
    redate(25);
    // A newer public commit does not start the day again.
    const newest = commit(p.publicOrigin, "content", "newer");
    const after = await pullAgain(p, { sync: fakeSync("stop").layer });
    expect(after.heads.public).toBe(newest);
    expect(after.ending.exitCode).toBe(3);
  });

  test.each([
    ["crashes", 'throw new Error("no such module");', "no such module"],
    [
      "gives no answer",
      'console.error("--json?"); process.exit(2);',
      "--json?",
    ],
    ["does not end", "setInterval(() => {}, 1000);", "within"],
  ])("goes on when the check %s", async (_name, code, reason) => {
    const { p } = await halfway();
    const broken = commit(p.publicOrigin, CLI, code);
    const after = await pullAgain(p, { pairCheckTimeoutSeconds: 3 });
    expect(after.heads.public).toBe(broken);
    expect(after.err).toContain(
      "could not check whether the two releases match",
    );
    expect(after.err).toContain(reason);
  });

  test("goes on when this device has no usable record of an installed pair", async () => {
    const { p, installed, publicHalf } = await halfway();
    fs.writeFileSync(p.receipt, '{"public": 1}');
    const unreadable = await pullAgain(p, { apply: false });
    expect(unreadable.heads.public).toBe(publicHalf);
    expect(unreadable.err).toContain("last-applied.json");

    // A public-only installation has no pair to keep, and says nothing.
    gitIn(p.public, "reset", "-q", "--hard", installed.public);
    fs.writeFileSync(
      p.receipt,
      JSON.stringify({ public: installed.public, private: null }),
    );
    const publicOnly = await pullAgain(p, { apply: false });
    expect(publicOnly.heads.public).toBe(publicHalf);
    expect(publicOnly.err).toBe("");

    gitIn(p.public, "reset", "-q", "--hard", p.initial);
    fs.rmSync(p.receipt);
    const missing = await pullAgain(p);
    expect(missing.heads.public).toBe(publicHalf);
    expect(missing.err).toBe("");
  });

  test("never takes a device back to the older pair after a pull that ended halfway", async () => {
    // The first pull can't run the new check, moves the public checkout and then stops. The next one can.
    const crashed = await halfway();
    const once = path.join(crashed.p.root, "ran-once");
    const publicHalf = commit(
      crashed.p.publicOrigin,
      CLI,
      `import { existsSync, writeFileSync } from "node:fs";
if (!existsSync(${JSON.stringify(once)})) {
  writeFileSync(${JSON.stringify(once)}, "");
  throw new Error("Cannot find package");
}
${LOCK_CHECK}`,
    );
    const first = await pullAgain(crashed.p, { sync: fakeSync("stop").layer });
    expect(first.err).toContain("Cannot find package");
    expect(first.heads.public).toBe(publicHalf);
    expect(await pinsInstalled(crashed.p)).toEqual(["2"]);

    // Both halves went in, but a later step failed, so the receipt still names the pair before.
    const { p } = await halfway();
    commit(p.privateOrigin, "setup/lock", "2");
    const partly = await pullAgain(p, { sync: fakeSync(1).layer });
    expect(partly.ending.exitCode).toBe(1);
    commit(p.publicOrigin, "setup/pin", "3");
    expect(await pinsInstalled(p)).toEqual(["3"]);
  });

  test("goes on when only one checkout is past the installed pair", async () => {
    for (const side of ["public", "private"] as const) {
      const { p } = await halfway();
      if (side === "private") commit(p.privateOrigin, "note", "unrelated");
      gitIn(p[side], "pull", "-q", "--ff-only", "origin", "main");
      expect(await pinsInstalled(p)).toEqual(["2"]);
    }
  });
});
