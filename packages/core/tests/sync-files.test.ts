import { afterEach, describe, expect, test } from "bun:test";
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
