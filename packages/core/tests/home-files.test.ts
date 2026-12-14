import {
  afterEach,
  describe,
  expect,
  setDefaultTimeout,
  spyOn,
  test,
} from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { Effect, Result } from "effect";
import {
  deliverHomeFiles,
  deliverWindowsHooks,
  deliveryLines,
  HOME_RECORD,
  HOME_SOURCE,
  homeSourceFiles,
  renderRegistrations,
  UNDELIVERED,
  WINDOWS_HOOKS_SOURCE,
} from "../src/index.ts";
import {
  commit,
  dig,
  listener,
  Pair,
  runPull,
  tempRoot,
} from "./pull-fixtures.ts";

// Each case runs git and child processes, which take seconds on a Windows runner.
setDefaultTimeout(60_000);

const WINDOWS = process.platform === "win32";
// Windows counts every file executable.
const X_OK_WITHOUT_BIT = WINDOWS;
const roots: Array<string> = [];
afterEach(() => {
  for (const root of roots.splice(0)) {
    for (const folder of walkFolders(root)) {
      fs.chmodSync(folder, 0o755);
    }
    // Windows may briefly hold a handle on the temp bun.exe copy after child exit.
    fs.rmSync(root, {
      recursive: true,
      force: true,
      maxRetries: 10,
      retryDelay: 50,
    });
  }
});

function walkFolders(root: string): Array<string> {
  const found = [root];
  try {
    fs.chmodSync(root, 0o755);
    for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
      if (entry.isDirectory()) {
        found.push(...walkFolders(path.join(root, entry.name)));
      }
    }
  } catch {
    // A folder that cannot be opened is reset by the chmod above on the next walk.
  }
  return found;
}

/** Make a folder refuse new files. chmod cannot on Windows, so there everyone is denied adding a file to it. */
function refuseNewFiles(folder: string): void {
  if (!WINDOWS) {
    fs.chmodSync(folder, 0o500);
    return;
  }
  icacls(folder, "/deny", "*S-1-1-0:(WD,AD)");
}

function allowNewFiles(folder: string): void {
  if (!WINDOWS) {
    fs.chmodSync(folder, 0o700);
    return;
  }
  icacls(folder, "/remove:d", "*S-1-1-0");
}

function icacls(...args: ReadonlyArray<string>): void {
  const result = Bun.spawnSync(["icacls", ...args], {
    stdout: "pipe",
    stderr: "pipe",
  });
  if (result.exitCode !== 0) {
    throw new Error(
      `icacls ${args.join(" ")} failed: ${result.stdout.toString()}${result.stderr.toString()}`,
    );
  }
}

function isExecutable(file: string): boolean {
  try {
    fs.accessSync(file, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

class HomeFixture {
  readonly root = tempRoot("dotfiles-home-");
  readonly private = path.join(this.root, "private");
  readonly home = path.join(this.root, "home");
  readonly state = path.join(this.root, "state");

  constructor() {
    roots.push(this.root);
    fs.mkdirSync(this.home);
    fs.mkdirSync(this.state);
    this.release({
      ".local/bin/tool": ["tool 1\n", true],
      ".config/tool/rc": ["rc 1\n", false],
    });
  }

  release(files: Record<string, readonly [string, boolean]>): void {
    for (const [relative, [text, executable]] of Object.entries(files)) {
      const file = path.join(this.private, HOME_SOURCE, relative);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, text);
      fs.chmodSync(file, executable ? 0o755 : 0o644);
    }
  }

  deliver(apply = true) {
    return Effect.runPromise(
      deliverHomeFiles(this.private, this.home, this.state, { apply }),
    );
  }

  attempt(apply = true) {
    return Effect.runPromise(
      Effect.result(
        deliverHomeFiles(this.private, this.home, this.state, { apply }),
      ),
    );
  }

  installed(): Record<string, readonly [string, boolean]> {
    const found: Record<string, readonly [string, boolean]> = {};
    const walk = (folder: string) => {
      for (const entry of fs.readdirSync(folder, { withFileTypes: true })) {
        const full = path.join(folder, entry.name);
        if (entry.isDirectory()) {
          walk(full);
        } else if (entry.isFile()) {
          found[path.relative(this.home, full).split(path.sep).join("/")] = [
            fs.readFileSync(full, "utf8"),
            isExecutable(full),
          ];
        }
      }
    };
    walk(this.home);
    return found;
  }
}

describe("home files", () => {
  test.each(["collision", "permission failure"])(
    "a first delivery stopped by a %s cannot claim an independent file on retry",
    async (failure) => {
      const h = new HomeFixture();
      const relative = ".local/bin/tool";
      const target = path.join(h.home, relative);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      const folder = fs.realpathSync(path.dirname(target));
      const write = fs.writeFileSync;
      const spy = spyOn(fs, "writeFileSync").mockImplementation(
        (file, data, options) => {
          if (
            path.dirname(String(file)) === folder &&
            path.basename(String(file)).startsWith(".sync-")
          ) {
            if (failure === "permission failure") {
              throw Object.assign(new Error("permission denied"), {
                code: "EACCES",
              });
            }
            write(target, "independent\n");
          }
          write(file, data, options);
        },
      );
      try {
        expect((await h.deliver()).left.map(([name]) => name)).toEqual([
          relative,
        ]);
      } finally {
        spy.mockRestore();
      }
      if (failure === "permission failure") {
        write(target, "independent\n", { flag: "wx" });
      }
      expect(await h.deliver()).toEqual({
        written: [],
        edited: [],
        left: [[relative, UNDELIVERED]],
      });
      expect(fs.readFileSync(target, "utf8")).toBe("independent\n");
    },
  );

  test("a first delivery creates each file with the source's executable bit, and bytecode is no home file", async () => {
    const h = new HomeFixture();
    const cache = path.join(h.private, HOME_SOURCE, ".local/bin/__pycache__");
    fs.mkdirSync(cache);
    fs.writeFileSync(path.join(cache, "tool.cpython-314.pyc"), "\0");
    const delivery = await h.deliver();
    expect(delivery).toEqual({
      written: [".config/tool/rc", ".local/bin/tool"],
      edited: [],
      left: [],
    });
    expect(h.installed()).toEqual({
      ".config/tool/rc": ["rc 1\n", X_OK_WITHOUT_BIT],
      ".local/bin/tool": ["tool 1\n", true],
    });
    expect(deliveryLines(delivery, true)).toEqual([
      "Home file delivered: ~/.config/tool/rc",
      "Home file delivered: ~/.local/bin/tool",
    ]);
    expect(await h.deliver()).toEqual({ written: [], edited: [], left: [] });
  });

  test("a copy of the last delivery is replaced with a backup", async () => {
    const h = new HomeFixture();
    await h.deliver();
    h.release({
      ".local/bin/tool": ["tool 2\n", true],
      ".config/tool/rc": ["rc 2\n", true],
    });
    expect((await h.deliver()).written).toEqual([
      ".config/tool/rc",
      ".local/bin/tool",
    ]);
    expect(h.installed()).toEqual({
      ".config/tool/rc": ["rc 2\n", true],
      ".local/bin/tool": ["tool 2\n", true],
    });
    const backups = path.join(h.state, "home-file-backups");
    const saved = fs
      .readdirSync(backups)
      .flatMap((stamp) =>
        fs
          .readdirSync(path.join(backups, stamp))
          .filter((name) => name !== "files.json")
          .map((name) =>
            fs.readFileSync(path.join(backups, stamp, name), "utf8"),
          ),
      )
      .sort();
    expect(saved).toEqual(["rc 1\n", "tool 1\n"]);
  });

  test("a hand edit is backed up and replaced with the release, and each later edit gets a backup of its own", async () => {
    const h = new HomeFixture();
    await h.deliver();
    const tool = path.join(h.home, ".local/bin/tool");
    fs.writeFileSync(tool, "a fix under test\n");
    h.release({
      ".local/bin/tool": ["tool 2\n", true],
      ".config/tool/rc": ["rc 2\n", false],
    });
    const checked = await h.deliver(false);
    expect(checked.edited).toEqual([[".local/bin/tool", null]]);
    expect(deliveryLines(checked, false)[0]).toBe(
      "Home file edited by hand, to back up before delivery: ~/.local/bin/tool",
    );
    expect(fs.readFileSync(tool, "utf8")).toBe("a fix under test\n");
    const first = await h.deliver();
    expect(first.left).toEqual([]);
    expect(first.written).toEqual([".config/tool/rc", ".local/bin/tool"]);
    const [[, kept] = ["", null]] = first.edited;
    expect(first.edited.map(([relative]) => relative)).toEqual([
      ".local/bin/tool",
    ]);
    if (kept === null) throw new Error("no backup named");
    expect(fs.readFileSync(kept, "utf8")).toBe("a fix under test\n");
    expect(deliveryLines(first, true)[0]).toBe(
      `Home file edited by hand, backed up: ~/.local/bin/tool to ${kept}`,
    );
    expect(h.installed()).toEqual({
      ".config/tool/rc": ["rc 2\n", X_OK_WITHOUT_BIT],
      ".local/bin/tool": ["tool 2\n", true],
    });
    fs.writeFileSync(tool, "a second fix\n");
    const second = await h.deliver();
    const [[, later] = ["", null]] = second.edited;
    if (later === null) throw new Error("no backup named");
    expect(later).not.toBe(kept);
    expect(fs.readFileSync(kept, "utf8")).toBe("a fix under test\n");
    expect(fs.readFileSync(later, "utf8")).toBe("a second fix\n");
    expect(h.installed()[".local/bin/tool"]).toEqual(["tool 2\n", true]);
  });

  test.skipIf(WINDOWS)(
    "a hand edit stays in place when its backup cannot be written",
    async () => {
      const h = new HomeFixture();
      await h.deliver();
      const tool = path.join(h.home, ".local/bin/tool");
      fs.writeFileSync(tool, "a fix under test\n");
      h.release({ ".local/bin/tool": ["tool 2\n", true] });
      const backups = path.join(h.state, "home-file-backups");
      fs.mkdirSync(backups, { recursive: true });
      refuseNewFiles(backups);
      const delivery = await h.deliver();
      allowNewFiles(backups);
      expect(delivery.written).toEqual([]);
      expect(delivery.left.map(([relative]) => relative)).toEqual([
        ".local/bin/tool",
      ]);
      expect(fs.readFileSync(tool, "utf8")).toBe("a fix under test\n");
    },
  );

  test.skipIf(WINDOWS)(
    "a pull stopped after the backup and before the install leaves an edit the next pull backs up and replaces",
    async () => {
      const h = new HomeFixture();
      await h.deliver();
      const tool = path.join(h.home, ".local/bin/tool");
      fs.writeFileSync(tool, "a fix under test\n");
      h.release({ ".local/bin/tool": ["tool 2\n", true] });
      // The install writes a temporary file beside the copy, so a folder that refuses new files stops it after the backup.
      refuseNewFiles(path.dirname(tool));
      const stopped = await h.deliver();
      allowNewFiles(path.dirname(tool));
      expect(stopped.left.map(([relative]) => relative)).toEqual([
        ".local/bin/tool",
      ]);
      const [[, kept] = ["", null]] = stopped.edited;
      if (kept === null) throw new Error("no backup named");
      expect(fs.readFileSync(tool, "utf8")).toBe("a fix under test\n");
      const next = await h.deliver();
      const [[, again] = ["", null]] = next.edited;
      if (again === null) throw new Error("no backup named");
      expect(next.left).toEqual([]);
      expect(fs.readFileSync(tool, "utf8")).toBe("tool 2\n");
      expect(fs.readFileSync(kept, "utf8")).toBe("a fix under test\n");
      expect(fs.readFileSync(again, "utf8")).toBe("a fix under test\n");
    },
  );

  test.skipIf(WINDOWS)(
    "without a record only a matching or absent file is taken over",
    async () => {
      const h = new HomeFixture();
      for (const [relative, text] of [
        [".local/bin/tool", "tool 1\n"],
        [".config/tool/rc", "made by hand\n"],
      ] as const) {
        fs.mkdirSync(path.dirname(path.join(h.home, relative)), {
          recursive: true,
        });
        fs.writeFileSync(path.join(h.home, relative), text);
      }
      // The matching copy had lost its executable bit, which is delivered; the other has no known origin.
      expect(await h.deliver()).toEqual({
        written: [".local/bin/tool"],
        edited: [],
        left: [[".config/tool/rc", UNDELIVERED]],
      });
      expect(h.installed()).toEqual({
        ".config/tool/rc": ["made by hand\n", false],
        ".local/bin/tool": ["tool 1\n", true],
      });
      fs.writeFileSync(path.join(h.home, ".config/tool/rc"), "rc 1\n");
      expect((await h.deliver()).left).toEqual([]);
      h.release({ ".config/tool/rc": ["rc 2\n", false] });
      expect((await h.deliver()).written).toEqual([".config/tool/rc"]);
    },
  );

  test("a check names what a pull would deliver and writes nothing, not even the record", async () => {
    const h = new HomeFixture();
    await h.deliver();
    fs.rmSync(path.join(h.state, HOME_RECORD));
    expect(deliveryLines(await h.deliver(false), false)).toEqual([]);
    expect(fs.existsSync(path.join(h.state, HOME_RECORD))).toBe(false);
    await h.deliver();
    h.release({ ".local/bin/tool": ["tool 2\n", true] });
    const record = fs.readFileSync(path.join(h.state, HOME_RECORD));
    expect(deliveryLines(await h.deliver(false), false)).toEqual([
      "Home file to deliver: ~/.local/bin/tool",
    ]);
    expect(h.installed()[".local/bin/tool"]).toEqual(["tool 1\n", true]);
    expect(fs.readFileSync(path.join(h.state, HOME_RECORD))).toEqual(record);
    expect((await h.deliver()).written).toEqual([".local/bin/tool"]);
  });

  test("the record is Python's: a sorted table of digest lists", async () => {
    const h = new HomeFixture();
    await h.deliver();
    const digest = (text: string) =>
      new Bun.CryptoHasher("sha256").update(text).digest("hex");
    expect(fs.readFileSync(path.join(h.state, HOME_RECORD), "utf8")).toBe(
      `${JSON.stringify(
        {
          files: {
            ".config/tool/rc": [digest("rc 1\n")],
            ".local/bin/tool": [digest("tool 1\n")],
          },
        },
        null,
        2,
      )}\n`,
    );
  });

  test.skipIf(WINDOWS)(
    "a link or folder in a file's place and a failed write are left with the reason",
    async () => {
      const h = new HomeFixture();
      await h.deliver();
      fs.rmSync(path.join(h.home, ".local/bin/tool"));
      fs.symlinkSync(
        path.join(h.home, ".config/tool/rc"),
        path.join(h.home, ".local/bin/tool"),
      );
      fs.chmodSync(path.join(h.home, ".config/tool"), 0o500);
      h.release({
        ".local/bin/tool": ["tool 2\n", true],
        ".config/tool/rc": ["rc 2\n", false],
      });
      const delivery = await h.deliver();
      expect(delivery.written).toEqual([]);
      expect(delivery.left[0]?.[0]).toBe(".config/tool/rc");
      expect(delivery.left[0]?.[1]).toMatch(
        /^could not be delivered: .*Permission denied/u,
      );
      expect(delivery.left[1]).toEqual([
        ".local/bin/tool",
        "is not a plain file",
      ]);
      expect(
        fs.readFileSync(path.join(h.home, ".config/tool/rc"), "utf8"),
      ).toBe("rc 1\n");
      fs.chmodSync(path.join(h.home, ".config/tool"), 0o700);
      expect((await h.deliver()).written).toEqual([".config/tool/rc"]);
    },
  );

  test("a record that cannot be written leaves the file and says why", async () => {
    const h = new HomeFixture();
    await h.deliver();
    h.release({ ".local/bin/tool": ["tool 2\n", true] });
    try {
      refuseNewFiles(h.state);
      const delivery = await h.deliver();
      expect(delivery.written).toEqual([]);
      // str(PermissionError) on each system, with the path as repr writes it.
      const temporary = path
        .join(h.state, ".home-files-")
        .replaceAll("\\", "\\\\")
        .replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
      expect(delivery.left).toEqual([
        [
          ".local/bin/tool",
          expect.stringMatching(
            new RegExp(
              `^could not be delivered: \\[Errno 13\\] Permission denied: '${temporary}[0-9a-f]+'$`,
              "u",
            ),
          ),
        ],
      ]);
      expect(h.installed()[".local/bin/tool"]).toEqual(["tool 1\n", true]);
      // The record of a file that only needed recording fails after the files, and says so.
      allowNewFiles(h.state);
      fs.rmSync(path.join(h.state, HOME_RECORD));
      refuseNewFiles(h.state);
      const outcome = await h.attempt();
      expect(Result.isFailure(outcome) && outcome.failure.message).toContain(
        "the files are delivered, but their record could not be written",
      );
    } finally {
      allowNewFiles(h.state);
    }
    expect(
      fs.readdirSync(h.state).filter((name) => name.startsWith(".home-files-")),
    ).toEqual([]);
  });

  test("a file a release dropped and a later one brings back is still known", async () => {
    const h = new HomeFixture();
    await h.deliver();
    fs.rmSync(path.join(h.private, HOME_SOURCE, ".config/tool/rc"));
    h.release({ ".local/bin/tool": ["tool 2\n", true] });
    await h.deliver();
    expect(h.installed()[".config/tool/rc"]).toEqual([
      "rc 1\n",
      X_OK_WITHOUT_BIT,
    ]);
    h.release({ ".config/tool/rc": ["rc 3\n", false] });
    expect(await h.deliver()).toEqual({
      written: [".config/tool/rc"],
      edited: [],
      left: [],
    });
  });

  test.skipIf(WINDOWS)(
    "a source that loses its executable bit takes it from the copy",
    async () => {
      const h = new HomeFixture();
      await h.deliver();
      fs.chmodSync(path.join(h.private, HOME_SOURCE, ".local/bin/tool"), 0o644);
      expect((await h.deliver()).written).toEqual([".local/bin/tool"]);
      expect(h.installed()[".local/bin/tool"]).toEqual(["tool 1\n", false]);
    },
  );

  test.skipIf(WINDOWS)(
    "a source that cannot be read is left and the rest is delivered",
    async () => {
      const h = new HomeFixture();
      await h.deliver();
      h.release({
        ".local/bin/tool": ["tool 2\n", true],
        ".config/tool/rc": ["rc 2\n", false],
      });
      fs.chmodSync(path.join(h.private, HOME_SOURCE, ".config/tool/rc"), 0);
      const delivery = await h.deliver();
      expect(delivery.written).toEqual([".local/bin/tool"]);
      expect(delivery.left.map(([relative]) => relative)).toEqual([
        ".config/tool/rc",
      ]);
      expect(delivery.left[0]?.[1]).toMatch(
        /^could not be delivered: .*Permission denied/u,
      );
      fs.chmodSync(path.join(h.private, HOME_SOURCE, ".config/tool/rc"), 0o644);
      expect((await h.deliver()).written).toEqual([".config/tool/rc"]);
    },
  );

  test.skipIf(WINDOWS)(
    "a source folder that cannot be listed stops the delivery and names the folder",
    async () => {
      const h = new HomeFixture();
      await h.deliver();
      h.release({ ".local/bin/tool": ["tool 2\n", true] });
      const folder = path.join(h.private, HOME_SOURCE, ".local/bin");
      const stop = async () => {
        const outcome = await h.attempt();
        return Result.isFailure(outcome) ? outcome.failure.message : "";
      };
      fs.chmodSync(folder, 0);
      expect(await stop()).toBe(
        `${folder}: cannot list the home files: Permission denied`,
      );
      fs.chmodSync(folder, 0o400);
      expect(await stop()).toBe(
        `${folder}/tool: cannot read the home file: Permission denied`,
      );
      fs.chmodSync(folder, 0o755);
      fs.symlinkSync(path.join(folder, "nothing"), path.join(folder, "gone"));
      expect(await stop()).toBe(
        `${folder}/gone: cannot read the home file: No such file or directory`,
      );
      fs.rmSync(path.join(folder, "gone"));
      fs.chmodSync(path.join(h.private, "config"), 0);
      expect(await stop()).toMatch(
        /cannot read the home files: Permission denied$/u,
      );
      fs.chmodSync(path.join(h.private, "config"), 0o755);
      expect(h.installed()[".local/bin/tool"]).toEqual(["tool 1\n", true]);
      expect(homeSourceFiles(path.join(h.root, "elsewhere"))).toEqual({});
    },
  );

  test("a record that cannot be read stops the delivery before any file", async () => {
    const h = new HomeFixture();
    await h.deliver();
    h.release({ ".local/bin/tool": ["tool 2\n", true] });
    for (const text of [
      "{",
      '{"files": {"a": 1}}',
      '{"files": {"a": "0"}}',
      "[]",
    ]) {
      fs.writeFileSync(path.join(h.state, HOME_RECORD), text);
      const outcome = await h.attempt();
      expect(Result.isFailure(outcome) && outcome.failure.message).toContain(
        "record of delivered home files",
      );
    }
    expect(h.installed()[".local/bin/tool"]).toEqual(["tool 1\n", true]);
  });

  test("a file whose folder is a file is named, and the rest delivered", async () => {
    const h = new HomeFixture();
    fs.mkdirSync(path.join(h.home, ".config"));
    fs.writeFileSync(path.join(h.home, ".config/tool"), "a file\n");
    expect((await h.deliver(false)).written).toEqual([
      ".config/tool/rc",
      ".local/bin/tool",
    ]);
    const delivery = await h.deliver();
    expect(delivery.written).toEqual([".local/bin/tool"]);
    expect(delivery.left.map(([relative]) => relative)).toEqual([
      ".config/tool/rc",
    ]);
    expect(delivery.left[0]?.[1]).toStartWith("could not be delivered: ");
    expect(h.installed()[".local/bin/tool"]).toEqual(["tool 1\n", true]);
  });

  test.skipIf(WINDOWS)(
    "a file whose folder cannot be entered is named, and the rest delivered",
    async () => {
      const h = new HomeFixture();
      fs.mkdirSync(path.join(h.home, ".config/tool"), { recursive: true });
      fs.chmodSync(path.join(h.home, ".config/tool"), 0o000);
      expect((await h.deliver(false)).written).toHaveLength(2);
      const delivery = await h.deliver();
      expect(delivery.written).toEqual([".local/bin/tool"]);
      expect(delivery.left[0]?.[1]).toMatch(
        /^could not be delivered: \[Errno 13\] Permission denied: /u,
      );
    },
  );

  test("a record's other keys are ignored, and a record that is not UTF-8 is refused", async () => {
    const h = new HomeFixture();
    const record = path.join(h.state, HOME_RECORD);
    fs.writeFileSync(record, '{"files": {}, "note": "by hand"}');
    expect((await h.deliver()).written).toHaveLength(2);
    expect(fs.readFileSync(record, "utf8")).toStartWith('{\n  "files": {');
    expect(fs.readFileSync(record, "utf8")).not.toContain("note");
    fs.writeFileSync(record, Buffer.from('{"files": {"\xff": []}}', "latin1"));
    h.release({ ".local/bin/tool": ["tool 2\n", true] });
    const outcome = await h.attempt();
    expect(Result.isFailure(outcome) && outcome.failure.message).toContain(
      "cannot read the record of delivered home files",
    );
    expect(h.installed()[".local/bin/tool"]).toEqual(["tool 1\n", true]);
  });

  test("names beyond ASCII are \\u escapes in the record and the backup receipt, as Python's json.dumps writes them", async () => {
    const h = new HomeFixture();
    h.release({ ".config/café.txt": ["c 1\n", false] });
    fs.mkdirSync(path.join(h.home, ".config"), { recursive: true });
    fs.writeFileSync(path.join(h.home, ".config/café.txt"), "c 1\n");
    await h.deliver();
    h.release({ ".config/café.txt": ["c 2\n", false] });
    await h.deliver();
    const record = fs.readFileSync(path.join(h.state, HOME_RECORD), "utf8");
    expect(record).toContain('".config/caf\\u00e9.txt"');
    const backups = path.join(h.state, "home-file-backups");
    const receipts = fs
      .readdirSync(backups)
      .map((stamp) => path.join(backups, stamp, "files.json"))
      .filter((file) => fs.existsSync(file))
      .map((file) => fs.readFileSync(file, "utf8"));
    expect(receipts.some((text) => text.includes("caf\\u00e9.txt"))).toBe(true);
    expect(receipts.join("")).not.toContain("é");
  });

  test.skipIf(WINDOWS)(
    "only each run's backup folder is private, as Python's mkdir(parents=True, mode=0o700) makes it",
    async () => {
      const h = new HomeFixture();
      fs.mkdirSync(path.join(h.home, ".config/tool"), { recursive: true });
      fs.writeFileSync(path.join(h.home, ".config/tool/rc"), "old\n");
      fs.writeFileSync(
        path.join(h.state, HOME_RECORD),
        JSON.stringify({
          files: {
            ".config/tool/rc": [
              new Bun.CryptoHasher("sha256").update("old\n").digest("hex"),
            ],
          },
        }),
      );
      await h.deliver();
      const backups = path.join(h.state, "home-file-backups");
      const umask = process.umask();
      expect(fs.statSync(backups).mode & 0o777).toBe(0o777 & ~umask);
      for (const stamp of fs.readdirSync(backups)) {
        expect(fs.statSync(path.join(backups, stamp)).mode & 0o777).toBe(
          0o700 & ~umask,
        );
      }
    },
  );
});

describe("a pull delivers home files", () => {
  const pairs: Array<Pair> = [];
  afterEach(() => {
    for (const made of pairs.splice(0)) {
      made.dispose();
    }
  });

  function withTool(): Pair {
    const p = new Pair();
    pairs.push(p);
    commit(p.private, `${HOME_SOURCE}/.local/bin/tool`, "tool 1\n");
    return p;
  }

  test("after a sync that nothing blocked, and only on Linux and macOS or through the Windows selection", async () => {
    const p = withTool();
    const tool = path.join(p.home, ".local/bin/tool");
    const { fakeSync } = await import("./pull-fixtures.ts");
    for (const status of [2, 3] as const) {
      expect(
        (await runPull(p, { apply: true, sync: fakeSync(status).layer }))
          .exitCode,
      ).toBe(status);
      expect(fs.existsSync(tool)).toBe(false);
    }
    expect(
      (await runPull(p, { apply: true, platform: "win32" })).exitCode,
    ).toBe(0);
    expect(fs.existsSync(tool)).toBe(false);
    const checked = listener();
    expect((await runPull(p, { heard: checked })).exitCode).toBe(1);
    expect(checked.out).toEqual(["Home file to deliver: ~/.local/bin/tool"]);
    expect(fs.existsSync(tool)).toBe(false);
    const applied = listener();
    expect(
      (
        await runPull(p, {
          apply: true,
          heard: applied,
          sync: fakeSync(1).layer,
        })
      ).exitCode,
    ).toBe(1);
    expect(applied.out).toEqual(["Home file delivered: ~/.local/bin/tool"]);
    expect(applied.err.join("\n")).toContain(
      "managed changes remain after applying",
    );
    expect(fs.readFileSync(tool, "utf8")).toBe("tool 1\n");
    const again = listener();
    expect((await runPull(p, { apply: true, heard: again })).exitCode).toBe(0);
    expect([again.out, again.err]).toEqual([[], []]);
  });

  test("a pull backs up an edited home file, names the backup, installs the release and records the pair", async () => {
    const p = withTool();
    await runPull(p, { apply: true });
    fs.rmSync(p.receipt);
    const tool = path.join(p.home, ".local/bin/tool");
    fs.writeFileSync(tool, "a fix under test\n");
    const heard = listener();
    expect((await runPull(p, { apply: true, heard })).exitCode).toBe(0);
    expect(heard.err).toEqual([]);
    const named =
      /^Home file edited by hand, backed up: ~\/\.local\/bin\/tool to (.+)$/u.exec(
        heard.out[0] ?? "",
      );
    expect(heard.out.slice(1)).toEqual([
      "Home file delivered: ~/.local/bin/tool",
    ]);
    expect(fs.readFileSync(named?.[1] ?? "", "utf8")).toBe(
      "a fix under test\n",
    );
    expect(fs.readFileSync(tool, "utf8")).toBe("tool 1\n");
    expect(JSON.parse(fs.readFileSync(p.receipt, "utf8"))).toMatchObject({
      public: p.head(p.public),
    });
  });

  test("a record that cannot be read withholds the applied receipt while still running tools", async () => {
    const p = withTool();
    await runPull(p, { apply: true });
    fs.rmSync(p.receipt);
    fs.writeFileSync(path.join(p.state, HOME_RECORD), "{");
    commit(p.private, `${HOME_SOURCE}/.local/bin/tool`, "tool 2\n");
    let installs = 0;
    const heard = listener();
    const ending = await runPull(p, {
      apply: true,
      heard,
      installTools: () => Effect.sync(() => void (installs += 1)),
    });
    expect(ending.exitCode).toBe(1);
    expect(heard.err[0]).toStartWith(
      `Home files not delivered: ${path.join(p.state, HOME_RECORD)}: cannot read the record of delivered home files: `,
    );
    expect(heard.err[0]).toContain(
      "Without that file a pull takes over each copy that matches the release",
    );
    expect(fs.existsSync(p.receipt)).toBe(false);
    expect(installs).toBe(2);
    expect(fs.readFileSync(path.join(p.home, ".local/bin/tool"), "utf8")).toBe(
      "tool 1\n",
    );
  });

  test("a pull without a private checkout delivers nothing", async () => {
    const p = withTool();
    expect(
      (await runPull(p, { apply: true, privateRoot: null })).exitCode,
    ).toBe(0);
    expect(fs.existsSync(path.join(p.home, ".local/bin"))).toBe(false);
  });
});

describe("Windows hooks", () => {
  class HooksFixture extends HomeFixture {
    readonly source = path.join(
      this.private,
      "config/agent-env/home/.claude/bin/example.py",
    );
    readonly manifest = path.join(this.private, WINDOWS_HOOKS_SOURCE);
    readonly document = {
      files: {
        ".claude/bin/example.py":
          "config/agent-env/home/.claude/bin/example.py",
      },
      registrations: {
        claude: {
          hooks: {
            PreToolUse: [
              {
                matcher: "Bash",
                hooks: [
                  {
                    type: "command",
                    command: 'python3 -I "{home}/.claude/bin/example.py"',
                    timeout: 10,
                  },
                ],
              },
            ],
          },
        },
        codex: {
          hooks: {
            PreToolUse: [
              {
                matcher: "^Bash$",
                hooks: [
                  {
                    type: "command",
                    command: 'python3 -I "{home}/.claude/bin/example.py"',
                    timeout: 10,
                  },
                ],
              },
            ],
          },
        },
      },
    };

    constructor() {
      super();
      fs.rmSync(path.join(this.private, HOME_SOURCE), { recursive: true });
      fs.mkdirSync(path.dirname(this.source), { recursive: true });
      fs.writeFileSync(this.source, 'print("release 1")\n');
      fs.writeFileSync(
        path.join(path.dirname(this.source), "linux-only.py"),
        "raise SystemExit(2)\n",
      );
      fs.rmSync(this.home, { recursive: true });
      this.save();
    }

    save(): void {
      fs.writeFileSync(this.manifest, JSON.stringify(this.document));
    }

    write(relative: string, data: unknown): string {
      const file = path.join(this.home, relative);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, JSON.stringify(data));
      return file;
    }

    hooks(apply = true) {
      return Effect.runPromise(
        Effect.result(
          deliverWindowsHooks(this.private, this.home, this.state, { apply }),
        ),
      );
    }

    async delivered(apply = true) {
      const outcome = await this.hooks(apply);
      if (Result.isFailure(outcome)) {
        throw new Error(outcome.failure.message);
      }
      return outcome.success;
    }
  }

  test("delivers the Windows selection and not the Linux files, and a check writes nothing", async () => {
    const w = new HooksFixture();
    const checked = await w.delivered(false);
    expect(checked.written.length).toBeGreaterThan(0);
    expect(fs.existsSync(w.home)).toBe(false);
    await w.delivered();
    expect(await w.delivered()).toEqual({ written: [], edited: [], left: [] });
    expect(
      fs.readFileSync(path.join(w.home, ".claude/bin/example.py"), "utf8"),
    ).toBe('print("release 1")\n');
    expect(fs.existsSync(path.join(w.home, ".claude/bin/linux-only.py"))).toBe(
      false,
    );
  });

  test("the home files and the settings files are backed up in a folder each, each numbered from 0001", async () => {
    const w = new HooksFixture();
    const old = path.join(w.home, ".claude/bin/example.py");
    fs.mkdirSync(path.dirname(old), { recursive: true });
    fs.writeFileSync(old, "old\n");
    fs.writeFileSync(
      path.join(w.state, HOME_RECORD),
      JSON.stringify({
        files: {
          ".claude/bin/example.py": [
            new Bun.CryptoHasher("sha256").update("old\n").digest("hex"),
          ],
        },
      }),
    );
    w.write(".claude/settings.json", { model: "x" });
    await w.delivered();
    const backups = path.join(w.state, "home-file-backups");
    expect(
      fs
        .readdirSync(backups)
        .sort()
        .map((stamp) => fs.readdirSync(path.join(backups, stamp)).sort()),
    ).toEqual([
      ["0001-example.py", "files.json"],
      ["0001-settings.json", "files.json"],
    ]);
    // Each folder is named by its UTC stamp to the microsecond, as strftime('%Y%m%dT%H%M%S%fZ') names it.
    for (const stamp of fs.readdirSync(backups)) {
      expect(stamp).toMatch(/^\d{8}T\d{12}Z$/u);
    }
  });

  test("the Windows-hooks settings backup folder stamp carries microsecond precision", async () => {
    const stamps: Array<string> = [];
    for (let i = 0; i < 5; i += 1) {
      const w = new HooksFixture();
      w.write(".claude/settings.json", { model: `run-${String(i)}` });
      await w.delivered();
      const backups = path.join(w.state, "home-file-backups");
      const settingsFolders = fs
        .readdirSync(backups)
        .filter((stamp) =>
          fs
            .readdirSync(path.join(backups, stamp))
            .includes("0001-settings.json"),
        );
      expect(settingsFolders).toHaveLength(1);
      const stamp = settingsFolders[0] ?? "";
      expect(stamp).toMatch(/^\d{8}T\d{12}Z$/u);
      stamps.push(stamp);
    }
    expect(stamps.every((stamp) => stamp.endsWith("000Z"))).toBe(false);
  });

  test("a manifest's other keys are ignored", async () => {
    const w = new HooksFixture();
    fs.writeFileSync(w.manifest, JSON.stringify({ ...w.document, version: 1 }));
    expect((await w.delivered(false)).written.length).toBeGreaterThan(0);
  });

  test("the merge keeps unrelated settings, hooks and approvals and is repeatable", async () => {
    const w = new HooksFixture();
    const other = { type: "command", command: "app-notification", timeout: 42 };
    const old = {
      type: "command",
      command: "python3 -I C:/old/.claude/bin/example.py",
    };
    const settings = w.write(".claude/settings.json", {
      permissions: { deny: ["SecretRead"] },
      hooks: {
        PreToolUse: [
          { matcher: "*", hooks: [old, other] },
          { matcher: "Read", hooks: [] },
        ],
        SessionStart: [{ hooks: [other] }],
      },
    });
    const config = path.join(w.home, ".codex/config.toml");
    const approvals = '[hooks.state.existing]\ntrusted_hash="keep-this"\n';
    fs.mkdirSync(path.dirname(config), { recursive: true });
    fs.writeFileSync(config, approvals);
    await w.delivered();
    const installed: unknown = JSON.parse(fs.readFileSync(settings, "utf8"));
    expect(dig(installed, "permissions")).toEqual({ deny: ["SecretRead"] });
    expect(dig(installed, "hooks", "SessionStart")).toEqual([
      { hooks: [other] },
    ]);
    const groups = dig(installed, "hooks", "PreToolUse");
    expect(Array.isArray(groups) ? groups.slice(0, 2) : groups).toEqual([
      { matcher: "*", hooks: [other] },
      { matcher: "Read", hooks: [] },
    ]);
    expect(Array.isArray(groups) && groups.length).toBe(3);
    const before = fs.readFileSync(settings);
    expect((await w.delivered()).written).toEqual([]);
    expect(fs.readFileSync(settings)).toEqual(before);
    expect(fs.readFileSync(config, "utf8")).toBe(approvals);
    const backups = path.join(w.state, "home-file-backups");
    expect(
      fs
        .readdirSync(backups)
        .some((stamp) =>
          fs
            .readdirSync(path.join(backups, stamp))
            .some((name) => name.endsWith("settings.json")),
        ),
    ).toBe(true);
  });

  test("an unknown copy made by hand is neither overwritten nor registered", async () => {
    const w = new HooksFixture();
    const installed = path.join(w.home, ".claude/bin/example.py");
    fs.mkdirSync(path.dirname(installed), { recursive: true });
    fs.writeFileSync(installed, "local experiment\n");
    const result = await w.delivered();
    expect(result.left[0]).toEqual([".claude/bin/example.py", UNDELIVERED]);
    expect(fs.existsSync(path.join(w.home, ".claude/settings.json"))).toBe(
      false,
    );
    expect(fs.readFileSync(installed, "utf8")).toBe("local experiment\n");
    fs.copyFileSync(w.source, installed);
    expect((await w.delivered()).left).toEqual([]);
    fs.writeFileSync(w.source, 'print("release 2")\n');
    expect((await w.delivered()).written).toEqual([".claude/bin/example.py"]);
    expect(fs.readFileSync(installed, "utf8")).toBe('print("release 2")\n');
  });

  test("a current Codex group needs no write", async () => {
    const w = new HooksFixture();
    const wanted = renderRegistrations(w.document.registrations, w.home);
    const hooks = w.write(".codex/hooks.json", dig(wanted, "codex"));
    const before = fs.readFileSync(hooks);
    expect((await w.delivered()).written).not.toContain(".codex/hooks.json");
    expect(fs.readFileSync(hooks)).toEqual(before);
  });

  test("Bun cutover waits for a verified runtime, then removes only the named legacy commands", async () => {
    const w = new HooksFixture();
    const old = 'python3 -I "{home}/.claude/bin/old-guard.py"';
    const advisory = "keep-notification";
    const bunCommand =
      '"{home}/.local/lib/agent/runtime/bun.exe" guard fixture';
    const wanted = {
      type: "command",
      timeout: 10,
      command: bunCommand,
      onFailure: "block",
    };
    const document = {
      ...w.document,
      requiresAgentBundle: true,
      replaces: { claude: [old] },
      registrations: {
        claude: { hooks: { PreToolUse: [{ hooks: [wanted] }] } },
        codex: { hooks: {} },
      },
    };
    fs.writeFileSync(w.manifest, JSON.stringify(document));
    const settings = w.write(
      ".claude/settings.json",
      renderRegistrations(
        {
          permissions: { deny: ["keep"] },
          hooks: {
            PreToolUse: [
              {
                matcher: "Bash",
                hooks: [{ command: old }, { command: advisory }],
              },
            ],
          },
        },
        w.home,
      ),
    );
    const original = fs.readFileSync(settings);
    const config = path.join(w.home, ".local/lib/agent/runtime/bunfig.toml");
    const runtime = path.join(path.dirname(config), "bun.exe");
    const bundle = path.join(w.home, ".local/lib/agent/current/agent.js");
    for (const file of [runtime, bundle])
      fs.mkdirSync(path.dirname(file), { recursive: true });
    const check = async (reason: string) => {
      const outcome = await w.hooks();
      expect(Result.isFailure(outcome) && outcome.failure.message).toContain(
        reason,
      );
      expect(fs.readFileSync(settings)).toEqual(original);
    };
    await check("deliver the Windows agent bundle");
    try {
      fs.linkSync(process.execPath, runtime);
    } catch {
      fs.copyFileSync(process.execPath, runtime);
    }
    fs.writeFileSync(config, 'preload = ["./unexpected.js"]\n');
    fs.writeFileSync(
      bundle,
      "console.log(JSON.stringify({ok:true,securityGuardChecked:true}));\n",
    );
    await check("must hold only comments");
    fs.writeFileSync(config, "# empty\n");
    fs.writeFileSync(
      bundle,
      'console.error("fixture self-test failed"); process.exitCode = 1;\n',
    );
    await check("fixture self-test failed");
    fs.writeFileSync(
      bundle,
      "console.log(JSON.stringify({ok:true,securityGuardChecked:false}));\n",
    );
    await check("did not verify the security guard");
    fs.writeFileSync(
      bundle,
      'if (process.argv[2] !== "self-test") process.exit(1); console.log(JSON.stringify({ok:true,securityGuardChecked:true}));\n',
    );
    const codex = w.write(".codex/hooks.json", { hooks: [] });
    await check("invalid Windows hook settings");
    fs.writeFileSync(codex, "{}");
    expect((await w.delivered(false)).written).toContain(
      ".claude/settings.json",
    );
    expect(fs.readFileSync(settings)).toEqual(original);
    await w.delivered();
    const applied: unknown = JSON.parse(fs.readFileSync(settings, "utf8"));
    expect(dig(applied, "hooks", "PreToolUse")).toEqual([
      { matcher: "Bash", hooks: [{ command: advisory }] },
      { hooks: [renderRegistrations(wanted, w.home)] },
    ]);
    expect(dig(applied, "permissions")).toEqual({ deny: ["keep"] });
    expect((await w.delivered()).written).toEqual([]);
  });

  test("invalid settings are left and the pull reports a failure", async () => {
    const w = new HooksFixture();
    const settings = w.write(".claude/settings.json", { hooks: [] });
    const outcome = await w.hooks();
    expect(Result.isFailure(outcome) && outcome.failure.message).toContain(
      "invalid Windows hook settings",
    );
    expect(fs.readFileSync(settings, "utf8")).toBe('{"hooks":[]}');
  });

  test("missing or escaping sources stop before any delivery", async () => {
    const w = new HooksFixture();
    for (const source of [
      "config/missing.py",
      "../outside.py",
      "C:/outside.py",
    ]) {
      w.document.files[".claude/bin/example.py"] = source;
      w.save();
      expect(Result.isFailure(await w.hooks())).toBe(true);
      expect(fs.existsSync(w.home)).toBe(false);
    }
  });

  test("render quotes Windows paths and keeps the WSL dispatch route, and refuses an unsafe home", () => {
    const source = {
      command: 'python3 -I "{home}/.claude/bin/example.py"',
      wsl: "{wsl_home}",
    };
    expect(renderRegistrations(source, "C:\\Users\\Test User")).toEqual({
      command: 'python3 -I "C:/Users/Test User/.claude/bin/example.py"',
      wsl: "/mnt/c/Users/Test User",
    });
    expect(() => renderRegistrations(source, "C:/Users/unsafe$home")).toThrow();
  });

  test("an old private release without a selection is unchanged", async () => {
    const w = new HooksFixture();
    fs.rmSync(w.manifest);
    expect(await w.delivered()).toEqual({ written: [], edited: [], left: [] });
    expect(fs.existsSync(w.home)).toBe(false);
  });
});
