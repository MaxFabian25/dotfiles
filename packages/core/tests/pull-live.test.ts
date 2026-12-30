// The private live branch: a pull follows it ahead of tested, and back again with the checkout and the home files.
import { afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { Schema } from "effect";
import { HOME_RECORD, HOME_SOURCE } from "../src/index.ts";
import {
  commit,
  fakeGit,
  fakeSync,
  gitIn,
  listener,
  Pair,
  runPull,
} from "./pull-fixtures.ts";
import type { RunOptions } from "./pull-fixtures.ts";

const pairs: Array<Pair> = [];
afterEach(() => {
  for (const made of pairs.splice(0)) made.dispose();
});

/** A device on the newest tested release, from which only the live branch goes on. */
async function device() {
  const p = new Pair();
  pairs.push(p);
  commit(p.privateOrigin, `${HOME_SOURCE}/.config/tool/rc`, "old");
  const tested = commit(p.privateOrigin, "note", "tested");
  p.setTested(p.privateOrigin, tested);
  p.setTested(p.publicOrigin, p.initial);
  expect((await apply(p)).ending.exitCode).toBe(0);
  return { p, tested };
}

async function apply(p: Pair, options: RunOptions = {}) {
  const heard = listener();
  const ending = await runPull(p, {
    update: true,
    apply: true,
    heard,
    ...options,
  });
  return { ending, out: heard.out.join("\n"), err: heard.err.join("\n") };
}

const inHome = (p: Pair, name: string) => path.join(p.home, name);
const readHome = (p: Pair, name: string) =>
  fs.existsSync(inHome(p, name))
    ? fs.readFileSync(inHome(p, name), "utf8")
    : null;
const HomeRecord = Schema.Struct({
  files: Schema.Record(Schema.String, Schema.Array(Schema.String)),
  release: Schema.optional(Schema.String),
});
const decodeHomeRecord = Schema.decodeUnknownSync(
  Schema.fromJsonString(HomeRecord),
  { onExcessProperty: "error" },
);
const readHomeRecord = (p: Pair) =>
  decodeHomeRecord(fs.readFileSync(path.join(p.state, HOME_RECORD), "utf8"));

const receiptOf = (p: Pair): unknown =>
  JSON.parse(fs.readFileSync(p.receipt, "utf8"));

/** Commit a release with home files on the private main and let live name it. */
function goLive(p: Pair, files: Readonly<Record<string, string>>): string {
  let made = "";
  for (const [name, text] of Object.entries(files)) {
    made = commit(p.privateOrigin, name, text);
  }
  p.setLive(made);
  return made;
}

const EARLY = {
  note: "early",
  [`${HOME_SOURCE}/.config/tool/rc`]: "new",
  [`${HOME_SOURCE}/.config/tool/extra`]: "only here",
};

describe("the live branch", () => {
  test("goes in ahead of tested, and its way back takes the checkout, the receipt and the home files along", async () => {
    const { p, tested } = await device();
    const early = goLive(p, EARLY);
    const forward = await apply(p);
    expect(forward.ending.steps).toContainEqual({
      step: "home-files",
      outcome: "changes",
      detail: "2 written, 0 left",
    });
    expect(p.head(p.private)).toBe(early);
    expect(receiptOf(p)).toMatchObject({ private: early });
    expect(readHome(p, ".config/tool/extra")).toBe("only here");

    p.setLive(tested);
    const preview = await apply(p, { apply: false, update: false });
    expect(preview.ending.exitCode).toBe(0);
    const back = await apply(p);
    expect(back.ending).toMatchObject({ exitCode: 0, stop: null });
    expect(back.ending.steps).toContainEqual({
      step: "home-files",
      outcome: "changes",
      detail: "1 written, 1 removed, 0 left",
    });
    expect(p.head(p.private)).toBe(tested);
    expect(gitIn(p.private, "status", "--porcelain")).toBe("");
    expect(gitIn(p.private, "branch", "--show-current")).toBe("main");
    expect(receiptOf(p)).toMatchObject({ public: p.initial, private: tested });
    expect(readHome(p, ".config/tool/rc")).toBe("old");
    expect(readHome(p, ".config/tool/extra")).toBeNull();
    expect(back.out).toContain(
      `goes back from ${early.slice(0, 7)} to ${tested.slice(0, 7)}`,
    );
    expect(back.out).toContain("~/.config/tool/extra");

    // A repaired release goes in again, with the file.
    const repaired = goLive(p, { note: "repaired" });
    const again = await apply(p);
    expect(again.ending.exitCode).toBe(0);
    expect(p.head(p.private)).toBe(repaired);
    expect(readHome(p, ".config/tool/extra")).toBe("only here");
  });

  test("takes the checkout back from a release whose sync stopped, which no receipt names", async () => {
    const { p, tested } = await device();
    const early = goLive(p, EARLY);
    const broken = await apply(p, { sync: fakeSync("stop").layer });
    expect(broken.ending.exitCode).toBe(3);
    expect(p.head(p.private)).toBe(early);
    expect(receiptOf(p)).toMatchObject({ private: tested });

    p.setLive(tested);
    expect((await apply(p)).ending.exitCode).toBe(0);
    expect(p.head(p.private)).toBe(tested);
  });

  test("removes the home files of a release that went in halfway, also when the first way back stops", async () => {
    const { p, tested } = await device();
    goLive(p, EARLY);
    // Exit 1 of the sync delivers the home files and writes no receipt.
    await apply(p, { sync: fakeSync(1).layer });
    expect(readHome(p, ".config/tool/extra")).toBe("only here");

    p.setLive(tested);
    await apply(p, { sync: fakeSync("stop").layer });
    expect(p.head(p.private)).toBe(tested);
    expect(readHome(p, ".config/tool/extra")).toBe("only here");
    expect((await apply(p)).ending.exitCode).toBe(0);
    expect(readHome(p, ".config/tool/extra")).toBeNull();
  });

  test("removes an unrecorded home file after a killed first write, and preserves it if edited or independent", async () => {
    const { p, tested } = await device();
    const early = goLive(p, EARLY);
    await apply(p);
    // Simulate SIGKILL after writing `.config/tool/extra` and before its digest reached home-files.json.
    const recordPath = path.join(p.state, HOME_RECORD);
    const saved = readHomeRecord(p);
    expect(saved.release).toBe(early);
    const { [".config/tool/extra"]: _dropped, ...rest } = saved.files;
    fs.writeFileSync(
      recordPath,
      `${JSON.stringify({ files: rest, release: saved.release }, null, 2)}\n`,
    );

    p.setLive(tested);
    const preview = await apply(p, { apply: false });
    expect(preview.ending.exitCode).toBe(1);
    expect(preview.out).toContain("Home file to remove");
    expect(readHome(p, ".config/tool/extra")).toBe("only here");

    const back = await apply(p);
    expect(back.ending.exitCode).toBe(0);
    expect(readHome(p, ".config/tool/extra")).toBeNull();
    expect(readHomeRecord(p).release).toBe(tested);

    // Same killed write, but the user edited the unrecorded file before rollback: preserve it.
    const again = goLive(p, { note: "early again" });
    await apply(p);
    const editedRecord = readHomeRecord(p);
    expect(editedRecord.release).toBe(again);
    const { [".config/tool/extra"]: _droppedAgain, ...restAgain } =
      editedRecord.files;
    fs.writeFileSync(
      recordPath,
      `${JSON.stringify({ files: restAgain, release: editedRecord.release }, null, 2)}\n`,
    );
    fs.writeFileSync(inHome(p, ".config/tool/extra"), "my edit after kill");

    p.setLive(tested);
    const preserved = await apply(p);
    expect(preserved.ending.exitCode).toBe(0);
    expect(readHome(p, ".config/tool/extra")).toBe("my edit after kill");
  });

  test("leaves an independent pre-existing file untouched on rollback without a warning", async () => {
    const { p, tested } = await device();
    fs.mkdirSync(path.dirname(inHome(p, ".config/tool/extra")), {
      recursive: true,
    });
    fs.writeFileSync(inHome(p, ".config/tool/extra"), "mine beforehand");
    goLive(p, EARLY);
    const blocked = await apply(p);
    expect(blocked.ending.exitCode).toBe(1);
    expect(readHome(p, ".config/tool/extra")).toBe("mine beforehand");

    p.setLive(tested);
    const back = await apply(p);
    expect(back.ending.exitCode).toBe(0);
    expect(back.err).not.toContain("extra");
    expect(readHome(p, ".config/tool/extra")).toBe("mine beforehand");
  });

  test.skipIf(process.platform === "win32")(
    "removes unrecorded symlinked home files after a killed first write, and preserves edited ones",
    async () => {
      const { p, tested } = await device();
      const targetFile = path.join(p.privateOrigin, "shared/target.txt");
      fs.mkdirSync(path.dirname(targetFile), { recursive: true });
      fs.writeFileSync(targetFile, "linked payload");
      const homeRoot = path.join(p.privateOrigin, HOME_SOURCE, ".config/tool");
      fs.mkdirSync(homeRoot, { recursive: true });
      fs.symlinkSync(
        "../../../../../shared/target.txt",
        path.join(homeRoot, "cross"),
      );
      fs.symlinkSync("cross", path.join(homeRoot, "chained"));
      gitIn(p.privateOrigin, "add", "-A");
      gitIn(p.privateOrigin, "commit", "-qm", "symlink home files");
      const early = p.head(p.privateOrigin);
      p.setLive(early);
      expect((await apply(p)).ending.exitCode).toBe(0);
      expect(readHome(p, ".config/tool/cross")).toBe("linked payload");
      expect(readHome(p, ".config/tool/chained")).toBe("linked payload");

      const recordPath = path.join(p.state, HOME_RECORD);
      const saved = readHomeRecord(p);
      const {
        [".config/tool/cross"]: _c,
        [".config/tool/chained"]: _ch,
        ...rest
      } = saved.files;
      fs.writeFileSync(
        recordPath,
        `${JSON.stringify({ files: rest, release: saved.release }, null, 2)}\n`,
      );
      fs.writeFileSync(inHome(p, ".config/tool/chained"), "edited after kill");

      p.setLive(tested);
      const back = await apply(p);
      expect(back.ending.exitCode).toBe(0);
      expect(readHome(p, ".config/tool/cross")).toBeNull();
      expect(readHome(p, ".config/tool/chained")).toBe("edited after kill");
      expect(readHomeRecord(p).release).toBe(tested);
    },
  );

  test("keeps a home file that somebody edited since, says so once, and keeps every file that the older release had", async () => {
    const { p, tested } = await device();
    fs.writeFileSync(inHome(p, "mine"), "mine");
    goLive(p, EARLY);
    await apply(p);
    fs.writeFileSync(inHome(p, ".config/tool/extra"), "my edit");
    p.setLive(tested);
    const back = await apply(p);
    expect(back.ending.exitCode).toBe(1);
    expect(back.ending.steps).toContainEqual({
      step: "home-files",
      outcome: "left",
      detail: "1 written, 1 left",
    });
    expect(back.err).toContain("~/.config/tool/extra was edited");
    expect(readHome(p, ".config/tool/extra")).toBe("my edit");
    expect(readHome(p, ".config/tool/rc")).toBe("old");
    expect(readHome(p, "mine")).toBe("mine");
    const next = await apply(p);
    expect(next.ending.exitCode).toBe(0);
    expect(next.err).not.toContain("extra");
  });

  test("previews the way back without touching a home file", async () => {
    const { p, tested } = await device();
    goLive(p, EARLY);
    await apply(p);
    p.setLive(tested);
    const preview = await apply(p, { apply: false });
    expect(preview.ending.exitCode).toBe(1);
    expect(preview.out).toContain("Home file to remove");
    expect(readHome(p, ".config/tool/extra")).toBe("only here");
    expect((await apply(p)).ending.exitCode).toBe(0);
    expect(readHome(p, ".config/tool/extra")).toBeNull();
  });

  // Root can delete from any folder, and Windows has no such mode.
  test.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
    "names a home file that it couldn't remove, and removes it at the next pull",
    async () => {
      const { p, tested } = await device();
      goLive(p, EARLY);
      await apply(p);
      p.setLive(tested);
      const folder = inHome(p, ".config/tool");
      fs.chmodSync(folder, 0o555);
      try {
        const stuck = await apply(p);
        expect(stuck.ending.exitCode).toBe(1);
        expect(stuck.err).toContain(
          "~/.config/tool/extra could not be removed",
        );
      } finally {
        fs.chmodSync(folder, 0o755);
      }
      expect((await apply(p)).ending.exitCode).toBe(0);
      expect(readHome(p, ".config/tool/extra")).toBeNull();
    },
  );

  test("finds its way back after a pull that was killed right after it moved on, or right before it moved back", async () => {
    /** Git that dies at one command, before or after it has done it. */
    const dyingGit = (verb: string, when: "before" | "after") =>
      fakeGit(`
        const args = process.argv.slice(1);
        const dies = args.includes(${JSON.stringify(verb)});
        if (dies && ${String(when === "before")}) process.exit(1);
        const run = Bun.spawnSync(["git", ...args.slice(args.indexOf("-C"))], {
          stdout: "inherit", stderr: "inherit",
        });
        process.exit(dies ? 1 : run.exitCode);
      `);
    const { p, tested } = await device();
    const early = goLive(p, EARLY);
    const forward = await apply(p, { git: dyingGit("merge", "after") });
    expect(forward.ending.exitCode).toBe(3);
    expect(p.head(p.private)).toBe(early);
    p.setLive(tested);
    const back = await apply(p, { git: dyingGit("reset", "before") });
    expect(back.ending.exitCode).toBe(3);
    expect(p.head(p.private)).toBe(early);
    expect((await apply(p)).ending.exitCode).toBe(0);
    expect(p.head(p.private)).toBe(tested);
  });

  test("leaves the files of a release that a newer one dropped, as before", async () => {
    const { p } = await device();
    gitIn(p.privateOrigin, "rm", "-q", `${HOME_SOURCE}/.config/tool/rc`);
    goLive(p, { note: "dropped a home file" });
    expect((await apply(p)).ending.exitCode).toBe(0);
    expect(readHome(p, ".config/tool/rc")).toBe("old");
  });

  test("falls back to tested when origin has no live branch any more, though the checkout cached one", async () => {
    const { p, tested } = await device();
    const early = goLive(p, EARLY);
    await apply(p);
    p.setLive(null);
    // Without a fetch the pull can't tell which release to take, so it asks for one.
    const stale = await apply(p, { update: false });
    expect(stale.ending.stop).toContain("pull again with --update");
    expect(p.head(p.private)).toBe(early);
    await apply(p);
    expect(p.head(p.private)).toBe(tested);
    expect(receiptOf(p)).toMatchObject({ private: tested });
    expect((await apply(p, { update: false })).ending.exitCode).toBe(0);
  });

  test("ignores a live branch of the public repository and branches whose names only begin with it", async () => {
    const { p, tested } = await device();
    const untested = commit(p.publicOrigin, "content", "untested");
    p.setBranch(p.publicOrigin, "live", untested);
    commit(p.privateOrigin, "note", "untested");
    p.setBranch(p.privateOrigin, "live-time", p.head(p.privateOrigin));
    expect((await apply(p)).ending.exitCode).toBe(0);
    expect([p.head(p.public), p.head(p.private)]).toEqual([p.initial, tested]);
  });

  test("takes a checkout that an editor moved on along main back too, but only when the release went back", async () => {
    const { p, tested } = await device();
    const early = goLive(p, EARLY);
    const newest = commit(p.privateOrigin, "note", "newest on main");
    gitIn(p.private, "pull", "-q", "--ff-only", "origin", "main");
    expect((await apply(p)).ending.exitCode).toBe(0);
    expect(p.head(p.private)).toBe(newest);
    expect(receiptOf(p)).toMatchObject({ private: early });
    p.setLive(tested);
    await apply(p);
    expect(p.head(p.private)).toBe(tested);

    gitIn(p.private, "pull", "-q", "--ff-only", "origin", "main");
    await apply(p);
    expect(p.head(p.private)).toBe(newest);
  });

  const localWork: ReadonlyArray<readonly [string, (p: Pair) => void]> = [
    [
      "local commits",
      (p) => {
        commit(p.private, "mine", "unpushed");
      },
    ],
    [
      "local changes",
      (p) => {
        fs.writeFileSync(path.join(p.private, "note"), "my edit");
      },
    ],
    [
      "would overwrite local work at gone",
      (p) => {
        fs.appendFileSync(
          path.join(p.private, ".git", "info", "exclude"),
          "gone\n",
        );
        fs.writeFileSync(path.join(p.private, "gone"), "mine");
      },
    ],
  ];
  // One test per case, because each builds a device and pulls four times, which is slow on Windows.
  test.each(localWork)(
    "stops before the way back over local work, and changes nothing: %s",
    async (said, make) => {
      const { p } = await device();
      const tested = commit(p.privateOrigin, "gone", "the older release's");
      p.setTested(p.privateOrigin, tested);
      await apply(p);
      gitIn(p.privateOrigin, "rm", "-q", "gone");
      goLive(p, EARLY);
      await apply(p);
      make(p);
      const before = [p.head(p.private), gitIn(p.private, "status", "-s")];
      p.setLive(tested);
      const back = await apply(p);
      expect(back.ending.exitCode).toBe(3);
      expect(back.ending.stop).toContain(said);
      expect([p.head(p.private), gitIn(p.private, "status", "-s")]).toEqual(
        before,
      );
      expect(readHome(p, ".config/tool/extra")).toBe("only here");
    },
  );
});
