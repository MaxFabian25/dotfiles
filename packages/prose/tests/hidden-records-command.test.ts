import { describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { withTempDir } from "@dotfiles/platform/testing";
import { chunk, IDAT, png } from "./hidden-records-files.ts";
import { PROSE_ROOT } from "./runtimes.ts";

const COMMAND = path.join(
  PROSE_ROOT,
  "plugin/skills/prose/scripts/hidden_records.mjs",
);
const PLAIN = png(IDAT);
const SIGNED_BY_ANN = png(chunk("tEXt", "Author\0Ann"), IDAT);

/** Runs the command in a new folder with a picture that names Ann, a plain one, and the first bytes of one. */
const inFolder = (
  steps: (
    run: (...args: ReadonlyArray<string>) => {
      status: number | null;
      out: string;
      err: string;
    },
    folder: string,
  ) => void,
) => {
  withTempDir("hidden-records-", (folder) => {
    fs.writeFileSync(path.join(folder, "ann.png"), SIGNED_BY_ANN);
    fs.writeFileSync(path.join(folder, "plain.png"), PLAIN);
    fs.writeFileSync(
      path.join(folder, "cut.png"),
      SIGNED_BY_ANN.subarray(0, 60),
    );
    steps((...args) => {
      const done = Bun.spawnSync(
        [process.execPath, "--no-env-file", COMMAND, ...args],
        { cwd: folder, stdout: "pipe", stderr: "pipe" },
      );
      return {
        status: done.exitCode,
        out: done.stdout.toString(),
        err: done.stderr.toString(),
      };
    }, folder);
  });
};
const read = (...parts: ReadonlyArray<string>): Uint8Array =>
  new Uint8Array(fs.readFileSync(path.join(...parts)));

describe("showing", () => {
  test("names the records and changes nothing", () => {
    inFolder((run, folder) => {
      const before = fs.readdirSync(folder);
      const { status, out } = run("ann.png");
      expect(out).toBe(
        "ann.png (PNG): 1 record\n  text (tEXt, 10 bytes)\n    Author: Ann\n",
      );
      expect(status).toBe(1);
      expect(fs.readdirSync(folder)).toEqual(before);
      expect(read(folder, "ann.png")).toEqual(SIGNED_BY_ANN);
      expect(run("plain.png")).toEqual({
        status: 0,
        out: "plain.png (PNG): no records\n",
        err: "",
      });
    });
  });

  test("gives one line of JSON for each file, also for one that it can't read", () => {
    inFolder((run) => {
      const { status, out } = run("--json", "cut.png", "ann.png", "none.png");
      expect(status).toBe(3);
      expect(
        out
          .trim()
          .split("\n")
          .map((line): unknown => JSON.parse(line)),
      ).toEqual([
        expect.objectContaining({ file: "cut.png", code: "TRUNCATED" }),
        expect.objectContaining({
          file: "ann.png",
          records: [expect.objectContaining({ kind: "text" })],
        }),
        expect.objectContaining({ file: "none.png", code: "READ" }),
      ]);
    });
  });
});

describe("removing", () => {
  test("writes a new file beside the old one, or where --output says", () => {
    inFolder((run, folder) => {
      expect(run("--remove", "ann.png").status).toBe(0);
      expect(read(folder, "ann.clean.png")).toEqual(PLAIN);
      expect(run("--remove", "--output", "new.png", "ann.png").status).toBe(0);
      expect(read(folder, "new.png")).toEqual(PLAIN);
      expect(read(folder, "ann.png")).toEqual(SIGNED_BY_ANN);
    });
  });

  test("never writes over a file that it wasn't told to change", () => {
    inFolder((run, folder) => {
      const { status, err } = run("--remove", "--output", "cut.png", "ann.png");
      expect(status).toBe(3);
      expect(err).toContain("cut.png exists already");
      expect(read(folder, "cut.png")).toEqual(SIGNED_BY_ANN.subarray(0, 60));
    });
  });

  test("replaces the file itself with --in-place, and leaves nothing beside it", () => {
    inFolder((run, folder) => {
      const before = fs.readdirSync(folder);
      expect(run("--remove", "--in-place", "ann.png").status).toBe(0);
      expect(read(folder, "ann.png")).toEqual(PLAIN);
      expect(fs.readdirSync(folder)).toEqual(before);
    });
  });

  test.skipIf(process.platform === "win32")(
    "keeps a link and the permissions of the file behind it",
    () => {
      inFolder((run, folder) => {
        fs.chmodSync(path.join(folder, "ann.png"), 0o640);
        fs.symlinkSync("ann.png", path.join(folder, "link.png"));
        expect(run("--remove", "--in-place", "link.png").status).toBe(0);
        expect(fs.readlinkSync(path.join(folder, "link.png"))).toBe("ann.png");
        expect(read(folder, "ann.png")).toEqual(PLAIN);
        expect(fs.statSync(path.join(folder, "ann.png")).mode & 0o777).toBe(
          0o640,
        );
      });
    },
  );

  test("leaves a file alone when it has no records or can't be read", () => {
    inFolder((run, folder) => {
      const before = fs.readdirSync(folder);
      const plain = run("--remove", "plain.png");
      expect(plain.out).toBe(
        "plain.png (PNG): no records, so nothing was written\n",
      );
      expect(plain.status).toBe(0);
      const cut = run("--remove", "--in-place", "cut.png");
      expect(cut.err).toStartWith(
        "cut.png: left alone. The file ends too early",
      );
      expect(cut.status).toBe(3);
      expect(read(folder, "cut.png")).toEqual(SIGNED_BY_ANN.subarray(0, 60));
      expect(fs.readdirSync(folder)).toEqual(before);
    });
  });
});

test.each([
  [[]],
  [["--in-place", "ann.png"]],
  [["--output", "new.png", "ann.png"]],
  [["--remove", "--in-place", "--output", "new.png", "ann.png"]],
  [["--remove", "--output", "new.png", "ann.png", "plain.png"]],
  [["--strip", "ann.png"]],
])("a wrong call %j says how to call it", (args) => {
  inFolder((run, folder) => {
    const before = fs.readdirSync(folder);
    const { status, err } = run(...args);
    expect(status).toBe(2);
    expect(err).toContain("usage: hidden_records.mjs");
    expect(fs.readdirSync(folder)).toEqual(before);
  });
});
