import { afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { ProcessLock } from "@dotfiles/platform";
import { Effect, Result } from "effect";
import { look, LookError, pullJob } from "../src/index.ts";
import type { LookOptions } from "../src/index.ts";
import {
  bun,
  commit,
  ENV,
  fakeGit,
  gitIn,
  listener,
  Pair,
} from "./pull-fixtures.ts";

const pairs: Array<Pair> = [];
afterEach(() => {
  for (const made of pairs.splice(0)) made.dispose();
});

/** A device whose service manager notes each start of the pull in a file. */
function device() {
  const pair = new Pair();
  pairs.push(pair);
  const started = path.join(pair.root, "started");
  const heard = listener();
  const exits = (code: number, said = "") => [
    bun,
    "-e",
    `console.error(${JSON.stringify(said)}); process.exit(${String(code)})`,
  ];
  const start = [
    bun,
    "-e",
    `require("node:fs").appendFileSync(${JSON.stringify(started)}, "x")`,
  ];
  const run = (options: Partial<LookOptions> = {}) =>
    Effect.runPromise(
      Effect.result(
        look({
          root: pair.public,
          privateRoot: pair.private,
          home: pair.home,
          env: ENV,
          job: { isOn: exits(0), start },
          say: heard.say,
          ...options,
        }),
      ),
    );
  const install = (publicCommit: string, privateCommit: string | null) => {
    fs.mkdirSync(pair.state, { recursive: true });
    fs.writeFileSync(
      pair.receipt,
      JSON.stringify({
        at: "2026-12-26T06:00:00.000000+00:00",
        public: publicCommit,
        private: privateCommit,
        toolsInstalled: true,
      }),
    );
  };
  return {
    pair,
    heard,
    run,
    install,
    exits,
    start,
    starts: () =>
      fs.existsSync(started) ? fs.readFileSync(started, "utf8").length : 0,
  };
}

describe("a look for a new release", () => {
  test("starts nothing while the device has what both tested branches hold", async () => {
    const d = device();
    d.install(d.pair.initial, d.pair.privateInitial);
    expect(await d.run()).toMatchObject({ success: false });
    expect(d.starts()).toBe(0);
    expect([d.heard.out, d.heard.err]).toEqual([[], []]);
  });

  test("starts one pull when either tested branch moved, and none for a commit that waits on main", async () => {
    for (const side of ["public", "private"] as const) {
      const d = device();
      const { pair } = d;
      const origin = side === "public" ? pair.publicOrigin : pair.privateOrigin;
      d.install(pair.initial, pair.privateInitial);
      pair.setTested(origin, gitIn(origin, "rev-parse", "HEAD"));
      gitIn(origin, "symbolic-ref", "refs/heads/tested", "refs/heads/kept");
      gitIn(origin, "branch", "kept");
      const newer = commit(origin, "content", "second");
      await d.run();
      expect(d.starts()).toBe(0);
      gitIn(origin, "update-ref", "refs/heads/kept", newer);
      expect(await d.run()).toMatchObject({ success: true });
      expect(d.starts()).toBe(1);
      expect(d.heard.out.join()).toContain(`${side} ${newer.slice(0, 7)}`);
    }
  });

  test("doesn't start a release again that the device tried and didn't install, until a branch moves", async () => {
    const d = device();
    const { pair } = d;
    d.install(pair.initial, pair.privateInitial);
    commit(pair.publicOrigin, "content", "broken");
    await d.run();
    await d.run();
    expect(d.starts()).toBe(1);
    commit(pair.publicOrigin, "content", "repaired");
    await d.run();
    await d.run();
    expect(d.starts()).toBe(2);
  });

  test("follows the private live branch both ways, and no live branch of the public repository", async () => {
    const d = device();
    const { pair } = d;
    d.install(pair.initial, pair.privateInitial);
    pair.setTested(pair.privateOrigin, pair.privateInitial);
    const early = commit(pair.privateOrigin, "note", "early");
    const publicTested = pair.initial;
    pair.setTested(pair.publicOrigin, publicTested);
    pair.setBranch(
      pair.publicOrigin,
      "live",
      commit(pair.publicOrigin, "content", "untested"),
    );
    await d.run();
    expect(d.starts()).toBe(0);

    pair.setLive(early);
    await d.run();
    await d.run();
    expect(d.starts()).toBe(1);
    expect(d.heard.out.join()).toContain(`private ${early.slice(0, 7)}`);
    d.install(publicTested, early);
    pair.setLive(pair.privateInitial);
    await d.run();
    await d.run();
    expect(d.starts()).toBe(2);
  });

  test("starts a pull when the release that didn't install is taken back, though the receipt names the one before", async () => {
    const d = device();
    const { pair } = d;
    d.install(pair.initial, pair.privateInitial);
    pair.setTested(pair.privateOrigin, pair.privateInitial);
    pair.setLive(commit(pair.privateOrigin, "note", "broken"));
    await d.run();
    gitIn(pair.private, "fetch", "-q", "origin");
    pair.setLive(pair.privateInitial);
    await d.run();
    await d.run();
    expect(d.starts()).toBe(2);
  });

  test("starts a pull on a device without a receipt, and on one whose receipt can't be read", async () => {
    for (const receipt of [null, "{"]) {
      const d = device();
      if (receipt !== null) {
        fs.mkdirSync(d.pair.state, { recursive: true });
        fs.writeFileSync(d.pair.receipt, receipt);
      }
      expect(await d.run()).toMatchObject({ success: true });
      expect(d.starts()).toBe(1);
    }
  });

  test("looks at the public branch alone without a private checkout", async () => {
    const d = device();
    d.pair.setTested(d.pair.privateOrigin, null);
    d.install(d.pair.initial, null);
    expect(await d.run({ privateRoot: null })).toMatchObject({
      success: false,
    });
    commit(d.pair.publicOrigin, "content", "second");
    expect(await d.run({ privateRoot: null })).toMatchObject({ success: true });
  });

  test("leaves a running pull alone, and starts one for the release once that has ended", async () => {
    const d = device();
    const lock = path.join(d.pair.state, "pull.lock");
    await Effect.runPromise(
      Effect.gen(function* () {
        const held = yield* ProcessLock;
        yield* held.withLock(
          lock,
          Effect.promise(() => d.run()),
        );
      }).pipe(Effect.provide(ProcessLock.layer)),
    );
    expect(d.starts()).toBe(0);
    await d.run();
    expect(d.starts()).toBe(1);
  });

  test("starts nothing beside a pull that began while origin answered, and one afterwards", async () => {
    const d = device();
    const asked = path.join(d.pair.root, "asked");
    const go = path.join(d.pair.root, "go");
    const looking = d.run({
      git: fakeGit(
        `const fs = require("node:fs");
        fs.writeFileSync(${JSON.stringify(asked)}, "");
        while (!fs.existsSync(${JSON.stringify(go)})) await Bun.sleep(5);
        console.log("${d.pair.initial}\\trefs/heads/tested");`,
      ),
    });
    while (!fs.existsSync(asked)) await Bun.sleep(5);
    await Effect.runPromise(
      Effect.gen(function* () {
        const held = yield* ProcessLock;
        yield* held.withLock(
          path.join(d.pair.state, "pull.lock"),
          Effect.promise(() => {
            fs.writeFileSync(go, "");
            return looking;
          }),
        );
      }).pipe(Effect.provide(ProcessLock.layer)),
    );
    expect(d.starts()).toBe(0);
    await d.run();
    expect(d.starts()).toBe(1);
  });

  test("starts nothing while somebody has stopped the schedule, and catches up afterwards", async () => {
    const d = device();
    expect(
      await d.run({ job: { isOn: d.exits(3), start: d.start } }),
    ).toMatchObject({ success: false });
    expect(d.starts()).toBe(0);
    await d.run();
    expect(d.starts()).toBe(1);
  });

  test("says why the pull didn't start, and tries again at the next look", async () => {
    const d = device();
    const job = { isOn: d.exits(0), start: d.exits(5, "Unit not found.") };
    const failed = await d.run({ job });
    expect(Result.isFailure(failed) && failed.failure).toBeInstanceOf(
      LookError,
    );
    expect(JSON.stringify(failed)).toContain("exited 5: Unit not found.");
    await d.run();
    expect(d.starts()).toBe(1);
  });

  test("starts nothing when it can't note which release it started a pull for", async () => {
    const d = device();
    // A folder in the place of the note, which no file can replace.
    fs.mkdirSync(path.join(d.pair.state, "last-look.json", "kept"), {
      recursive: true,
    });
    const stopped = await d.run();
    expect(Result.isFailure(stopped) && stopped.failure).toBeInstanceOf(
      LookError,
    );
    expect(d.starts()).toBe(0);
  });

  test("gives up on an origin that doesn't answer before the next look comes", async () => {
    const d = device();
    const silent = await d.run({
      git: fakeGit("await Bun.sleep(3_600_000);"),
    });
    expect(Result.isFailure(silent)).toBe(true);
    expect(JSON.stringify(silent)).toContain(
      "did not finish within 10 seconds",
    );
    expect(d.starts()).toBe(0);
  });

  test("starts nothing when origin says nothing, fails, or has no tested branch", async () => {
    const silent = device();
    expect(
      JSON.stringify(
        await silent.run({
          git: fakeGit(
            'console.error("fatal: unable to access"); process.exit(128)',
          ),
        }),
      ),
    ).toContain("fatal: unable to access");
    silent.pair.setTested(silent.pair.publicOrigin, null);
    expect(JSON.stringify(await silent.run())).toContain(
      "origin has no tested branch",
    );
    expect(silent.starts()).toBe(0);
  });
});

test("each service manager is asked for the pull that `schedule --install` registers", () => {
  expect(pullJob("linux", 1000)).toEqual({
    isOn: [
      "systemctl",
      "--user",
      "is-active",
      "--quiet",
      "dotfiles-pull.timer",
    ],
    start: [
      "systemctl",
      "--user",
      "start",
      "--no-block",
      "dotfiles-pull.service",
    ],
  });
  expect(pullJob("darwin", 501)).toEqual({
    isOn: ["launchctl", "print", "gui/501/dev.dotfiles.pull"],
    start: ["launchctl", "kickstart", "gui/501/dev.dotfiles.pull"],
  });
  expect(pullJob("win32", 0)).toBeNull();
});
