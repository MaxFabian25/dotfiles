import { afterEach, describe, expect, spyOn, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { Effect, Result } from "effect";
import { Files, installTools } from "../src/index.ts";
import { tempRoot } from "./pull-fixtures.ts";

const roots: Array<string> = [];
afterEach(() => {
  for (const root of roots.splice(0)) {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
function root(): string {
  const made = tempRoot("dotfiles-files-");
  roots.push(made);
  return made;
}
const bytes = (text: string) => new TextEncoder().encode(text);

describe("Files", () => {
  test("each written file is backed up before its first change, and the receipt names each copy", async () => {
    const dir = root();
    const backup = path.join(dir, "backup");
    const old = path.join(dir, "old.json");
    const made = path.join(dir, "new/made.json");
    fs.writeFileSync(old, "before\n");
    const files = new Files(backup);
    const writes = await Effect.runPromise(
      Effect.all(
        [
          files.write(old, bytes("after\n"), bytes("before\n")),
          files.write(made, bytes("made\n"), null),
          files.write(old, bytes("after\n"), bytes("after\n")),
        ],
        { concurrency: 1 },
      ),
    );
    expect(writes).toEqual([true, true, false]);
    expect([
      fs.readFileSync(old, "utf8"),
      fs.readFileSync(made, "utf8"),
    ]).toEqual(["after\n", "made\n"]);
    expect(files.changed).toEqual([old, made]);
    expect(
      JSON.parse(fs.readFileSync(path.join(backup, "files.json"), "utf8")),
    ).toEqual({
      [old]: { existed: true, backup: "0001-old.json" },
      [made]: { existed: false, backup: null },
    });
    expect(fs.readFileSync(path.join(backup, "0001-old.json"), "utf8")).toBe(
      "before\n",
    );
    expect(fs.readdirSync(backup).sort()).toEqual([
      "0001-old.json",
      "files.json",
    ]);
  });

  test.skipIf(process.platform === "win32")(
    "the receipt writes a path's DEL and non-ASCII characters as \\u escapes, as Python's json.dumps does",
    async () => {
      const dir = root();
      const odd = path.join(dir, "a\u007fb-é.json");
      fs.writeFileSync(odd, "before\n");
      await Effect.runPromise(
        new Files(path.join(dir, "backup")).write(
          odd,
          bytes("after\n"),
          bytes("before\n"),
        ),
      );
      const receipt = fs.readFileSync(
        path.join(dir, "backup", "files.json"),
        "utf8",
      );
      expect(receipt).toContain("a\\u007fb-\\u00e9.json");
      expect(receipt).not.toContain("\u007f");
    },
  );

  test("a file that changed since it was read is left as it is", async () => {
    const dir = root();
    const settings = path.join(dir, "settings.json");
    fs.writeFileSync(settings, "edited elsewhere\n");
    const outcome = await Effect.runPromise(
      Effect.result(
        new Files(path.join(dir, "backup")).write(
          settings,
          bytes("ours\n"),
          bytes("as read\n"),
        ),
      ),
    );
    expect(Result.isFailure(outcome) && outcome.failure.message).toBe(
      `Changed during sync: ${settings}`,
    );
    expect(fs.readFileSync(settings, "utf8")).toBe("edited elsewhere\n");
  });

  test("a file another program writes while the new bytes are staged is left with that program's bytes", async () => {
    const dir = root();
    const settings = path.join(dir, "settings.json");
    fs.writeFileSync(settings, "as read\n");
    // The other program writes once the backup is made, the last step before the new bytes are staged and swapped in.
    class Racing extends Files {
      override remember(target: string) {
        return super
          .remember(target)
          .pipe(
            Effect.tap(() =>
              Effect.sync(() => fs.writeFileSync(target, "edited elsewhere\n")),
            ),
          );
      }
    }
    const outcome = await Effect.runPromise(
      Effect.result(
        new Racing(path.join(dir, "backup")).write(
          settings,
          bytes("ours\n"),
          bytes("as read\n"),
        ),
      ),
    );
    expect(Result.isFailure(outcome) && outcome.failure.message).toBe(
      `Changed during sync: ${settings}`,
    );
    expect(fs.readFileSync(settings, "utf8")).toBe("edited elsewhere\n");
    expect(
      fs.readdirSync(dir).filter((name) => name.startsWith(".sync-")),
    ).toEqual([]);
  });

  test.skipIf(process.platform === "win32")(
    "the staged copy of a file is never readable under a wider mode than the file's own",
    async () => {
      const dir = root();
      const secret = path.join(dir, "secret.json");
      const made = path.join(dir, "made.json");
      fs.writeFileSync(secret, "one\n");
      fs.chmodSync(secret, 0o600);
      const staged: Array<readonly [string, number]> = [];
      const write = fs.writeFileSync;
      const spy = spyOn(fs, "writeFileSync").mockImplementation(
        (...args: Parameters<typeof fs.writeFileSync>) => {
          write(...args);
          const [file] = args;
          if (
            typeof file === "string" &&
            path.basename(file).startsWith(".sync-")
          ) {
            staged.push([path.basename(file), fs.statSync(file).mode & 0o777]);
          }
        },
      );
      try {
        const files = new Files(path.join(dir, "backup"));
        await Effect.runPromise(
          files.write(secret, bytes("two\n"), bytes("one\n")),
        );
        await Effect.runPromise(files.write(made, bytes("new\n"), null));
      } finally {
        spy.mockRestore();
      }
      expect(staged.map(([, mode]) => mode)).toEqual([0o600, 0o600]);
      expect(fs.statSync(secret).mode & 0o777).toBe(0o600);
    },
  );

  test.skipIf(process.platform === "win32")(
    "a write through a link replaces the target and keeps the link and its mode",
    async () => {
      const dir = root();
      const target = path.join(dir, "real.json");
      const link = path.join(dir, "link.json");
      fs.writeFileSync(target, "one\n");
      fs.chmodSync(target, 0o640);
      fs.symlinkSync(target, link);
      await Effect.runPromise(
        new Files(path.join(dir, "backup")).write(
          link,
          bytes("two\n"),
          bytes("one\n"),
        ),
      );
      expect(fs.lstatSync(link).isSymbolicLink()).toBe(true);
      expect(fs.readFileSync(target, "utf8")).toBe("two\n");
      expect(fs.statSync(target).mode & 0o777).toBe(0o640);
      expect(
        fs.readdirSync(dir).filter((name) => name.startsWith(".sync-")),
      ).toEqual([]);
    },
  );
});

describe("backup stamps", () => {
  test("a process's first stamp carries its real microseconds, as Python's datetime.now() gives them", () => {
    const portable = path.resolve(import.meta.dir, "../src/portable.ts");
    const stamps = [0, 1, 2, 3, 4].map(() => {
      const child = Bun.spawnSync(
        [
          process.execPath,
          "-e",
          `const { Effect } = require("effect"); const p = require(${JSON.stringify(portable)}); console.log(p.utcStamp(Effect.runSync(p.wallClockNanos)), Date.now());`,
        ],
        { cwd: path.resolve(import.meta.dir, "../../.."), stdout: "pipe" },
      );
      const [stamp = "", millis = "0"] = child.stdout
        .toString()
        .trim()
        .split(" ");
      return [stamp, Number(millis)] as const;
    });
    for (const [stamp, millis] of stamps) {
      expect(stamp).toMatch(/^\d{8}T\d{12}Z$/u);
      const at = Date.UTC(
        Number(stamp.slice(0, 4)),
        Number(stamp.slice(4, 6)) - 1,
        Number(stamp.slice(6, 8)),
        Number(stamp.slice(9, 11)),
        Number(stamp.slice(11, 13)),
        Number(stamp.slice(13, 15)),
        Number(stamp.slice(15, 18)),
      );
      expect(Math.abs(millis - at)).toBeLessThan(1000);
    }
    // Each ends in 000 one time in a thousand; all five together, as the millisecond clock gave them, never.
    expect(stamps.every(([stamp]) => stamp.endsWith("000Z"))).toBe(false);
  });
});

describe("installTools", () => {
  function setUp() {
    const home = root();
    const state = path.join(home, ".local/state/dotfiles");
    fs.mkdirSync(state, { recursive: true });
    const config = path.join(home, ".config/mise/config.toml");
    fs.mkdirSync(path.dirname(config), { recursive: true });
    fs.writeFileSync(config, '[tools]\nnpm = "12.2.0"\n');
    const calls = path.join(home, "calls.jsonl");
    const mise = (code: number) => [
      process.execPath,
      "-e",
      `require("node:fs").appendFileSync(${JSON.stringify(calls)}, JSON.stringify(process.argv.slice(1)) + "\\n"); process.exit(${String(code)})`,
      "--",
    ];
    const install = (code = 0, found = true) =>
      Effect.runPromise(
        Effect.result(
          installTools(home, state, { mise: found ? mise(code) : null }),
        ),
      );
    const called = () =>
      fs.existsSync(calls)
        ? fs
            .readFileSync(calls, "utf8")
            .trim()
            .split("\n")
            .map((line): unknown => JSON.parse(line))
        : [];
    return { home, config, install, called };
  }

  test("installs once per config, in the home folder, and again after a pin changes", async () => {
    const { home, config, install, called } = setUp();
    await install();
    await install();
    expect(called()).toEqual([["--cd", home, "install", "--yes"]]);
    fs.writeFileSync(config, '[tools]\nnpm = "12.2.1"\n');
    await install();
    expect(called().length).toBe(2);
  });

  test("a failed install fails, and the next pull retries it", async () => {
    const { install, called } = setUp();
    const failed = await install(1);
    expect(Result.isFailure(failed) && failed.failure.message).toBe(
      "mise install exited 1; the next pull retries it",
    );
    await install();
    expect(called().length).toBe(2);
  });

  test("a missing mise is named, and a device without a mise config installs nothing", async () => {
    const { config, install, called } = setUp();
    const missing = await install(0, false);
    expect(Result.isFailure(missing) && missing.failure.message).toContain(
      "mise is not on PATH",
    );
    fs.rmSync(config);
    expect(Result.isSuccess(await install())).toBe(true);
    expect(called()).toEqual([]);
  });
});
