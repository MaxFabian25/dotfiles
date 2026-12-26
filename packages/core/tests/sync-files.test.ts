import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { Effect, Result } from "effect";
import {
  ChangedDuringWriteError,
  Files,
  RehearsalFiles,
  STEPS,
  installTools,
} from "../src/index.ts";
import {
  ConfigurationError,
  patchFields,
  readFields,
} from "../src/configuration.ts";
import { fieldsImageOf, same } from "../src/installed-image.ts";
import {
  JsonParseError,
  compareCodePoints,
  decodeJsonBytes,
  equalJson,
  parseJson,
} from "../src/json-io.ts";
import { TomlEditError, TomlFloat, editToml } from "../src/toml-edit.ts";
import {
  everySkillOff,
  setClaudePluginEnabled,
  setPluginEnabled,
  setSkillRow,
} from "../src/sync-settings.ts";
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

  test("a folder's copy holds the entries it should keep, and a second copy never writes over it", () => {
    const dir = root();
    const source = path.join(dir, "1.0.0");
    fs.mkdirSync(source);
    fs.writeFileSync(path.join(source, "hand.txt"), "Mine.\n", {
      mode: 0o700,
    });
    fs.writeFileSync(path.join(source, "marker"), "");
    const files = new Files(path.join(dir, "backups", "stamp"));
    const copied = () =>
      files.copyFolderSync(source, "kit", (name) => name !== "marker");
    const copy = copied();
    expect(copy).toBe(path.join(dir, "backups", "stamp", "copied", "kit"));
    expect(fs.readdirSync(copy)).toEqual(["hand.txt"]);
    if (process.platform !== "win32") {
      for (const kept of [
        path.join(dir, "backups", "stamp"),
        path.join(copy, "hand.txt"),
      ]) {
        expect(fs.statSync(kept).mode & 0o777).toBe(0o700);
      }
    }
    fs.writeFileSync(path.join(source, "hand.txt"), "Something else.\n");
    expect(copied).toThrow();
    expect(fs.readFileSync(path.join(copy, "hand.txt"), "utf8")).toBe(
      "Mine.\n",
    );
  });

  describe("a copy of what is about to be deleted", () => {
    const made = () => {
      const dir = root();
      const source = path.join(dir, "clone");
      fs.mkdirSync(path.join(source, "docs"), { recursive: true });
      fs.writeFileSync(path.join(source, "docs", "mine.md"), "Mine.\n");
      const copy = (stamp = "first") =>
        Effect.runSync(
          new Files(path.join(dir, "backups", stamp)).copyAside(source, "old"),
        ) ?? "no copy";
      const kept = () => fs.readdirSync(path.join(dir, "backups", "retired"));
      return { source, copy, kept };
    };
    const mine = (folder: string) =>
      fs.readFileSync(path.join(folder, "docs", "mine.md"), "utf8");

    test("a later run finds it, unless the folder has changed", () => {
      const { source, copy, kept } = made();
      const first = copy();
      expect([copy("second"), kept()]).toEqual([first, [path.basename(first)]]);
      fs.writeFileSync(path.join(source, "docs", "mine.md"), "Other\n");
      const other = copy("third");
      expect([first, other, source].map(mine)).toEqual([
        "Mine.\n",
        "Other\n",
        "Other\n",
      ]);
      expect(kept()).toHaveLength(2);
    });

    test("one that has lost a file since stays as it is, and a whole one is made", () => {
      const { copy } = made();
      const first = copy();
      fs.rmSync(path.join(first, "docs", "mine.md"));
      const second = copy();
      expect(mine(second)).toBe("Mine.\n");
      expect([second, fs.readdirSync(path.join(first, "docs"))]).toEqual([
        `${first}-2`,
        [],
      ]);
      expect(copy()).toBe(second);
    });

    test("one that a killed run left unfinished is made again", () => {
      const { copy, kept } = made();
      const saved = copy();
      fs.renameSync(saved, `${saved}.unfinished`);
      fs.writeFileSync(path.join(`${saved}.unfinished`, "half.md"), "");
      expect(copy()).toBe(saved);
      expect(fs.readdirSync(saved)).toEqual(["docs"]);
      expect(kept()).toEqual([path.basename(saved)]);
    });

    test("one with other bytes under the same names doesn't count", () => {
      const { source, copy, kept } = made();
      const { cpSync } = fs;
      const spy = spyOn(fs, "cpSync").mockImplementation(
        (from, to, options) => {
          cpSync(from, to, options);
          fs.writeFileSync(path.join(String(to), "docs", "mine.md"), "Nime.\n");
        },
      );
      try {
        expect(copy).toThrow("it changed, or its copy differs");
      } finally {
        spy.mockRestore();
      }
      expect([kept(), mine(source)]).toEqual([[], "Mine.\n"]);
    });

    test.skipIf(process.platform === "win32")(
      "links go into it as links, also one to a folder above, and pipes stay out",
      () => {
        const { source, copy } = made();
        fs.symlinkSync("..", path.join(source, "docs", "up"));
        fs.symlinkSync("nowhere", path.join(source, "broken"));
        execFileSync("mkfifo", [path.join(source, "pipe")]);
        const saved = copy();
        expect(fs.readdirSync(saved).toSorted()).toEqual(["broken", "docs"]);
        expect(
          ["docs/up", "broken"].map((link) =>
            fs.readlinkSync(path.join(saved, link)),
          ),
        ).toEqual(["..", "nowhere"]);
        fs.rmSync(path.join(source, "broken"));
        fs.symlinkSync("elsewhere", path.join(source, "broken"));
        expect(fs.readlinkSync(path.join(copy(), "broken"))).toBe("elsewhere");
      },
    );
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
      `Changed during sync: ${settings} · ${STEPS.pullAgain()}`,
    );
    expect(fs.readFileSync(settings, "utf8")).toBe("edited elsewhere\n");
  });

  test("a file another program writes while the new bytes are staged is left with that program's bytes", async () => {
    const dir = root();
    const settings = path.join(dir, "settings.json");
    fs.writeFileSync(settings, "as read\n");
    // The other program writes once the backup is made, the last step before the new bytes are staged and swapped in.
    class Racing extends Files {
      override rememberSync(target: string) {
        const before = super.rememberSync(target);
        fs.writeFileSync(target, "edited elsewhere\n");
        return before;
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
      `Changed during sync: ${settings} · ${STEPS.pullAgain()}`,
    );
    expect(fs.readFileSync(settings, "utf8")).toBe("edited elsewhere\n");
    expect(
      fs.readdirSync(dir).filter((name) => name.startsWith(".sync-")),
    ).toEqual([]);
  });

  test("a file written twice in one run keeps its bytes from before the first write in the backup", () => {
    const dir = root();
    const backup = path.join(dir, "backup");
    const settings = path.join(dir, "settings.json");
    fs.writeFileSync(settings, "first\n");
    const files = new Files(backup);
    files.writeSync(settings, bytes("second\n"), bytes("first\n"));
    files.writeSync(settings, bytes("third\n"), bytes("second\n"));
    expect(fs.readFileSync(settings, "utf8")).toBe("third\n");
    expect(
      fs.readFileSync(path.join(backup, "0001-settings.json"), "utf8"),
    ).toBe("first\n");
    expect(
      JSON.parse(fs.readFileSync(path.join(backup, "files.json"), "utf8")),
    ).toEqual({ [settings]: { existed: true, backup: "0001-settings.json" } });
  });

  test("the backup of a hand edit never replaces a copy already in the backup folder", () => {
    const dir = root();
    const backup = path.join(dir, "backup");
    const rules = path.join(dir, "AGENTS.md");
    fs.writeFileSync(rules, "edit\n");
    fs.mkdirSync(backup);
    fs.writeFileSync(path.join(backup, "0001-AGENTS.md"), "earlier edit\n");
    const files = new Files(backup);
    expect(() => files.keepSync(rules, bytes("edit\n"))).toThrow();
    expect(fs.readFileSync(path.join(backup, "0001-AGENTS.md"), "utf8")).toBe(
      "earlier edit\n",
    );
    expect(fs.readFileSync(rules, "utf8")).toBe("edit\n");
  });

  test("the backup of a hand edit is refused when the file no longer holds the edit", () => {
    const dir = root();
    const rules = path.join(dir, "AGENTS.md");
    fs.writeFileSync(rules, "changed since\n");
    const files = new Files(path.join(dir, "backup"));
    expect(() => files.keepSync(rules, bytes("edit\n"))).toThrow(
      ChangedDuringWriteError,
    );
  });

  test("a file edited while its new bytes are written beside it is left as edited", () => {
    const dir = root();
    const settings = path.join(dir, "settings.json");
    fs.writeFileSync(settings, "as read\n");
    const realChmod = fs.chmodSync;
    const spy = spyOn(fs, "chmodSync").mockImplementation((target, mode) => {
      realChmod(target, mode);
      if (path.basename(String(target)).startsWith(".sync-")) {
        fs.writeFileSync(settings, "edited elsewhere\n");
      }
    });
    const files = new Files(path.join(dir, "backup"));
    try {
      expect(() =>
        files.writeSync(settings, bytes("ours\n"), bytes("as read\n")),
      ).toThrow(ChangedDuringWriteError);
    } finally {
      spy.mockRestore();
    }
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
      expect(child.exitCode).toBe(0);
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
  }, 60_000);
});

// tests/test_sync.py's FileSafetyTest and tests/test_sync_files.py's rehearsal case.
describe("Files edits", () => {
  test("a write over a concurrent edit is refused and makes no backup (test_concurrent_edit_is_not_overwritten)", () => {
    const dir = root();
    const config = path.join(dir, "config.toml");
    fs.writeFileSync(config, "new user change\n");
    const files = new Files(path.join(dir, "backups"));
    expect(() =>
      files.writeSync(config, bytes("sync change\n"), bytes("old bytes\n")),
    ).toThrow(ChangedDuringWriteError);
    expect(fs.readFileSync(config, "utf8")).toBe("new user change\n");
    expect(fs.existsSync(path.join(dir, "backups"))).toBe(false);
  });

  test("a TOML edit keeps comments and unmanaged secrets, and the backup holds the file before (test_toml_patch_preserves_comments_and_unmanaged_secrets)", () => {
    const dir = root();
    const config = path.join(dir, "config.toml");
    const original =
      '# keep this comment\n[mcp_servers.example.env]\nTOKEN = "test-only-secret"\n\n[plugins."kit@personal"]\nenabled = false\n';
    fs.writeFileSync(config, original);
    const files = new Files(path.join(dir, "backups"));
    expect(
      files.tomlSync(config, (document) => {
        setPluginEnabled(document, "kit@personal", true);
      }),
    ).toBe(true);
    expect(fs.readFileSync(config, "utf8")).toBe(
      original.replace("enabled = false", "enabled = true"),
    );
    expect(
      fs.readFileSync(path.join(dir, "backups", "0001-config.toml"), "utf8"),
    ).toBe(original);
  });

  test("a plugin switch reaches a new table among spread-out plugin tables (test_plugin_toggle_reaches_a_new_table_among_spread_out_plugin_tables)", () => {
    const dir = root();
    const config = path.join(dir, "config.toml");
    fs.writeFileSync(
      config,
      '[plugins."a@x"]\nenabled = true\n\n[tui]\nk = 1\n\n[plugins."b@x"]\n',
    );
    const files = new Files(path.join(dir, "backups"));
    for (const identity of ["a@x", "b@x", "new@x"]) {
      files.tomlSync(config, (document) => {
        setPluginEnabled(document, identity, false);
      });
    }
    const parsed: unknown = Bun.TOML.parse(fs.readFileSync(config, "utf8"));
    expect(parsed).toEqual({
      plugins: {
        "a@x": { enabled: false },
        "b@x": { enabled: false },
        "new@x": { enabled: false },
      },
      tui: { k: 1 },
    });
  });

  test("a JSON edit that changes nothing neither rewrites the file nor makes a backup (test_noop_does_not_create_a_backup_or_rewrite_the_file)", () => {
    const dir = root();
    const settings = path.join(dir, "settings.json");
    fs.writeFileSync(settings, '{ "enabledPlugins": {} }\n');
    const before = fs.statSync(settings).mtimeMs;
    const files = new Files(path.join(dir, "backups"));
    expect(
      files.jsonSync(settings, (data) => {
        if (!Object.hasOwn(data, "enabledPlugins")) {
          data["enabledPlugins"] = {};
        }
      }),
    ).toBe(false);
    expect(fs.statSync(settings).mtimeMs).toBe(before);
    expect(fs.readFileSync(settings, "utf8")).toBe(
      '{ "enabledPlugins": {} }\n',
    );
    expect(fs.existsSync(path.join(dir, "backups"))).toBe(false);
  });

  test("a JSON edit is written with two-space indents and the text as it is", () => {
    const dir = root();
    const settings = path.join(dir, "settings.json");
    fs.writeFileSync(settings, '{"b": 1, "a": "caf\\u00e9"}');
    const files = new Files(path.join(dir, "backups"));
    expect(
      files.jsonSync(settings, (data) => {
        data["c"] = true;
      }),
    ).toBe(true);
    expect(fs.readFileSync(settings, "utf8")).toBe(
      '{\n  "b": 1,\n  "a": "café",\n  "c": true\n}\n',
    );
  });

  test("an edit from bytes read earlier is refused once the file changed, even when the edit changes nothing", () => {
    const dir = root();
    const catalog = path.join(dir, "marketplace.json");
    fs.writeFileSync(catalog, '{"plugins": []}');
    const before = new Uint8Array(fs.readFileSync(catalog));
    fs.writeFileSync(catalog, '{"plugins": [], "edited": true}');
    const files = new Files(path.join(dir, "backups"));
    expect(() => files.jsonSinceSync(catalog, before, () => {})).toThrow(
      ChangedDuringWriteError,
    );
    expect(fs.readFileSync(catalog, "utf8")).toBe(
      '{"plugins": [], "edited": true}',
    );
    fs.writeFileSync(catalog, before);
    expect(files.jsonSinceSync(catalog, before, () => {})).toBe(false);
    expect(
      files.jsonSinceSync(catalog, before, (data) => {
        data["name"] = "codex-aligned";
      }),
    ).toBe(true);
    expect(JSON.parse(fs.readFileSync(catalog, "utf8"))).toEqual({
      plugins: [],
      name: "codex-aligned",
    });
  });

  test("unpaired UTF-16 surrogates are refused before writing in settings and managed JSON", () => {
    const dir = root();
    const settings = path.join(dir, "settings.json");
    const raw = '{"kept":"\\ud800"}';
    fs.writeFileSync(settings, raw);
    const files = new Files(path.join(dir, "backups"));
    expect(() =>
      files.jsonSync(settings, (data) => {
        setClaudePluginEnabled(data, "demo@local", true);
      }),
    ).toThrow(JsonParseError);
    expect(fs.readFileSync(settings, "utf8")).toBe(raw);
    expect(fs.existsSync(path.join(dir, "backups"))).toBe(false);

    expect(() =>
      patchFields(bytes(raw), [[["enabled"], true]], "json"),
    ).toThrow(JsonParseError);

    // Unpaired UTF-16 surrogate in an object key is also rejected before writing.
    const rawKey = '{"\\ud800":"kept"}';
    expect(() =>
      patchFields(bytes(rawKey), [[["enabled"], true]], "json"),
    ).toThrow(JsonParseError);
  });

  test("strict UTF-8 and UTF-16 decoders reject malformed bytes and support UTF-16BE / BOM-less UTF-16", () => {
    const dir = root();
    const invalidUtf8 = new Uint8Array([
      0x7b, 0x22, 0x61, 0x22, 0x3a, 0x22, 0xff, 0x22, 0x7d,
    ]);
    expect(() => decodeJsonBytes(invalidUtf8)).toThrow(JsonParseError);

    const invalidTarget = path.join(dir, "bad-utf8.json");
    fs.writeFileSync(invalidTarget, invalidUtf8);
    const files = new Files(path.join(dir, "backups-invalid"));
    expect(() =>
      files.jsonSync(invalidTarget, (data) => {
        data["flag"] = true;
      }),
    ).toThrow(`${invalidTarget}: `);
    expect(() => readFields(invalidUtf8, [["a"]], "json")).toThrow(
      ConfigurationError,
    );

    // Malformed UTF-16LE (unpaired lead surrogate 0xD800) fails closed.
    const badUtf16Le = new Uint8Array([0xff, 0xfe, 0x00, 0xd8]);
    expect(() => decodeJsonBytes(badUtf16Le)).toThrow(JsonParseError);

    // Valid UTF-16BE with BOM and BOM-less UTF-16LE / UTF-16BE decode cleanly.
    const sample = '{"ok":1}';
    const utf16BeBom = new Uint8Array(2 + sample.length * 2);
    utf16BeBom[0] = 0xfe;
    utf16BeBom[1] = 0xff;
    for (let i = 0; i < sample.length; i += 1) {
      utf16BeBom[2 + i * 2] = 0;
      utf16BeBom[2 + i * 2 + 1] = sample.charCodeAt(i);
    }
    expect(decodeJsonBytes(utf16BeBom)).toBe(sample);
    expect(decodeJsonBytes(utf16BeBom.subarray(2))).toBe(sample);
    expect(decodeJsonBytes(Buffer.from(sample, "utf16le"))).toBe(sample);
  });

  test("compareCodePoints orders BMP private-use before astral code points and editToml formats special floats", () => {
    // U+E000 (57344) sorts before U+10000 (65536) in Unicode code-point order,
    // opposite of UTF-16 code-unit order (0xE000 > 0xD800).
    expect(compareCodePoints("\ue000", "\u{10000}")).toBeLessThan(0);
    expect(compareCodePoints("\u{10000}", "\ue000")).toBeGreaterThan(0);

    const rendered = editToml("", (doc) => {
      doc.set(["a_nan"], new TomlFloat(Number.NaN));
      doc.set(["b_inf"], new TomlFloat(Number.POSITIVE_INFINITY));
      doc.set(["c_ninf"], new TomlFloat(Number.NEGATIVE_INFINITY));
      doc.set(["d_nzero"], new TomlFloat(-0));
      doc.set(["e_zero"], new TomlFloat(0));
      doc.set(["f_int"], new TomlFloat(1));
      doc.set(["g_sci"], new TomlFloat(1e21));
    });
    expect(rendered).toContain("a_nan = nan");
    expect(rendered).toContain("b_inf = inf");
    expect(rendered).toContain("c_ninf = -inf");
    expect(rendered).toContain("d_nzero = -0.0");
    expect(rendered).toContain("e_zero = 0.0");
    expect(rendered).toContain("f_int = 1.0");
    expect(rendered).toContain("g_sci = 1e+21");
  });

  test("managed JSON compares values cleanly and preserves lossless large integers across reads and writes", () => {
    const sole = bytes('{"number":1.0, "other" : "kept"}');
    const unchanged = patchFields(sole, [[["number"], 1]], "json");
    expect(Buffer.from(unchanged).equals(Buffer.from(sole))).toBe(true);

    const sibling = bytes('{"count":1.0,"enabled":false}');
    const patched = patchFields(
      sibling,
      [
        [["count"], 1],
        [["enabled"], true],
      ],
      "json",
    );
    expect(new TextDecoder().decode(patched)).toBe(
      '{\n  "count": 1,\n  "enabled": true\n}\n',
    );

    // Lossless large integers: 9007199254740992 vs 9007199254740993 do not collide in reads, images, or writes.
    const lowBytes = bytes('{"id":9007199254740992}');
    const highBytes = bytes('{"id":9007199254740993}');
    const lowRead = readFields(lowBytes, [["id"]], "json").get("id");
    const highRead = readFields(highBytes, [["id"]], "json").get("id");
    expect(lowRead).toEqual({ present: true, value: 9007199254740992n });
    expect(highRead).toEqual({ present: true, value: 9007199254740993n });
    expect(
      same(
        fieldsImageOf(lowBytes, [["id"]], "json"),
        fieldsImageOf(highBytes, [["id"]], "json"),
      ),
    ).toBe(false);
    const updatedLarge = patchFields(
      lowBytes,
      [[["id"], 9007199254740993n]],
      "json",
    );
    expect(new TextDecoder().decode(updatedLarge)).toBe(
      '{\n  "id": 9007199254740993\n}\n',
    );

    // Cross-type number/bigint equality keeps patchFields idempotent for exact binary64 integers >= 2^53 and safe bigints.
    const exactBoundary = bytes('{"limit":9007199254740992, "other" : 1}');
    expect(
      Buffer.from(
        patchFields(exactBoundary, [[["limit"], 9007199254740992]], "json"),
      ).equals(Buffer.from(exactBoundary)),
    ).toBe(true);
    const safeInt = bytes('{"limit":1, "other" : 1}');
    expect(
      Buffer.from(patchFields(safeInt, [[["limit"], 1n]], "json")).equals(
        Buffer.from(safeInt),
      ),
    ).toBe(true);
    expect(equalJson(9007199254740992, 9007199254740992n)).toBe(true);
    expect(equalJson(9007199254740992, 9007199254740993n)).toBe(false);
    expect(equalJson(1.5, 1n)).toBe(false);
    expect(equalJson({ a: 1, b: undefined }, { a: 1 })).toBe(true);
  });

  test("parseJson keeps every digit of an unsafe integer at any depth, and leaves other numbers alone", () => {
    expect(
      parseJson(
        '{"a":-9007199254740993,"b":[12345678901234567891,9007199254740991,1.5,1e20,-0],"__proto__":{"c":1}}',
      ),
    ).toEqual(
      Object.fromEntries([
        ["a", -9007199254740993n],
        ["b", [12345678901234567891n, 9007199254740991, 1.5, 1e20, -0]],
        ["__proto__", { c: 1 }],
      ]),
    );
  });

  test("a settings file that holds no JSON is refused and stays as it is", () => {
    const dir = root();
    const target = path.join(dir, "settings.json");
    for (const text of ['{"kept": secret}', '{"kept":', ""]) {
      fs.writeFileSync(target, text);
      const files = new Files(path.join(dir, "backups"));
      expect(() =>
        files.jsonSync(target, (data) => {
          data["flag"] = true;
        }),
      ).toThrow(`${target}: `);
      expect(fs.readFileSync(target, "utf8")).toBe(text);
    }
    expect(fs.existsSync(path.join(dir, "backups"))).toBe(false);
  });

  test("JSON settings writes accept UTF-8 BOM and UTF-16LE BOM inputs", () => {
    const dir = root();
    for (const encoding of ["utf8", "utf16le"] as const) {
      const target = path.join(dir, `${encoding}.json`);
      fs.writeFileSync(target, Buffer.from('\ufeff{"keep":"value"}', encoding));
      const files = new Files(path.join(dir, `backups-${encoding}`));
      expect(
        files.jsonSync(target, (data) => {
          data["flag"] = true;
        }),
      ).toBe(true);
      expect(JSON.parse(fs.readFileSync(target, "utf8"))).toEqual({
        keep: "value",
        flag: true,
      });
    }
  });

  test("Windows held-file retry re-checks bytes and refuses if a concurrent edit arrived between attempts", () => {
    const dir = root();
    const target = path.join(dir, "settings.json");
    fs.writeFileSync(target, '{"v":1}\n');
    const files = new Files(path.join(dir, "backups"), {
      retries: true,
      attempts: 3,
      delaySeconds: 0,
    });
    const realRename = fs.renameSync;
    let calls = 0;
    const spy = spyOn(fs, "renameSync").mockImplementation((from, to) => {
      calls += 1;
      if (calls === 1 && to === target) {
        fs.writeFileSync(target, '{"v":99}\n');
        throw Object.assign(new Error("Access is denied"), { code: "EACCES" });
      }
      return realRename(from, to);
    });
    try {
      expect(() =>
        files.writeSync(target, bytes('{"v":2}\n'), bytes('{"v":1}\n')),
      ).toThrow(ChangedDuringWriteError);
    } finally {
      spy.mockRestore();
    }
    expect(calls).toBe(1);
    expect(fs.readFileSync(target, "utf8")).toBe('{"v":99}\n');
  });

  test("TOML edits support inline plugin tables, dotted siblings, inline skill rows, and split skill tables in both apply and rehearsal", () => {
    const dir = root();
    const cases: ReadonlyArray<
      readonly [
        string,
        string,
        (doc: Parameters<typeof setPluginEnabled>[0]) => void,
        unknown,
      ]
    > = [
      [
        "inline-plugin",
        '[plugins]\n"demo@local" = { enabled = false, extra = 1 } # keep\n',
        (doc) => setPluginEnabled(doc, "demo@local", true),
        { plugins: { "demo@local": { enabled: true, extra: 1 } } },
      ],
      [
        "dotted-sibling",
        'plugins."demo@local".extra = 1 # keep\n',
        (doc) => setPluginEnabled(doc, "demo@local", true),
        { plugins: { "demo@local": { enabled: true, extra: 1 } } },
      ],
      [
        "inline-rows",
        '[skills]\nconfig = [{name="demo", enabled=true}, {name="other", enabled=true}]\n',
        (doc) => setSkillRow(doc, "name", "demo", "off"),
        {
          skills: {
            config: [
              { name: "other", enabled: true },
              { name: "demo", enabled: false },
            ],
          },
        },
      ],
      [
        "separate-rows",
        '[[skills.config]]\nname="demo"\nenabled=true\n[unrelated]\ncount=2\n[[skills.config]]\nname="other"\nenabled=true\n',
        (doc) => setSkillRow(doc, "name", "demo", "off"),
        {
          unrelated: { count: 2 },
          skills: {
            config: [
              { name: "other", enabled: true },
              { name: "demo", enabled: false },
            ],
          },
        },
      ],
    ];

    for (const [id, before, action, expected] of cases) {
      const target = path.join(dir, `${id}.toml`);
      fs.writeFileSync(target, before);
      // Candidate / rehearsal path: succeeds and leaves file untouched.
      const rehearsal = new RehearsalFiles();
      expect(rehearsal.tomlSync(target, action)).toBe(true);
      expect(fs.readFileSync(target, "utf8")).toBe(before);

      // Apply path: writes valid TOML matching Python's semantics.
      const files = new Files(path.join(dir, `backups-${id}`));
      expect(files.tomlSync(target, action)).toBe(true);
      const after = fs.readFileSync(target, "utf8");
      expect<unknown>(Bun.TOML.parse(after)).toEqual(expected);
      if (id === "inline-plugin") {
        expect(after).toBe(
          '[plugins]\n"demo@local" = { enabled = true, extra = 1 } # keep\n',
        );
      } else if (id === "dotted-sibling") {
        expect(after).toBe(
          'plugins."demo@local".extra = 1 # keep\nplugins."demo@local".enabled = true\n',
        );
      }
    }
  });

  test("inline skill row rewrite preserves untouched raw TOML date and float spellings in candidate and apply", () => {
    const dir = root();
    const target = path.join(dir, "config.toml");
    const before =
      '[skills]\nconfig = [{name="demo", enabled=true}, {name="other", enabled=true, day=2026-01-19, weight=1.0}]\n';
    fs.writeFileSync(target, before);

    const rehearsal = new RehearsalFiles();
    expect(
      rehearsal.tomlSync(target, (doc) =>
        setSkillRow(doc, "name", "demo", "off"),
      ),
    ).toBe(true);
    expect(fs.readFileSync(target, "utf8")).toBe(before);

    const files = new Files(path.join(dir, "backups"));
    expect(
      files.tomlSync(target, (doc) => setSkillRow(doc, "name", "demo", "off")),
    ).toBe(true);
    const after = fs.readFileSync(target, "utf8");
    expect(after).toContain("day = 2026-01-19");
    expect(after).toContain("weight = 1.0");
    expect<unknown>(Bun.TOML.parse(after)).toEqual(
      Bun.TOML.parse(
        '[[skills.config]]\nname = "other"\nenabled = true\nday = 2026-01-19\nweight = 1.0\n\n[[skills.config]]\nname = "demo"\nenabled = false\n',
      ),
    );
  });

  test("everySkillOff updates existing enabled inline skill rows in both rehearsal and apply", () => {
    const dir = root();
    const cases: ReadonlyArray<
      readonly [string, ReadonlyArray<string>, string]
    > = [
      [
        "existing-only",
        ["demo"],
        '[[skills.config]]\nname = "demo"\nenabled = false\n\n[[skills.config]]\nname = "other"\nenabled = true\nday = 2026-01-19\n',
      ],
      [
        "existing-plus-added",
        ["demo", "extra"],
        '[[skills.config]]\nname = "demo"\nenabled = false\n\n[[skills.config]]\nname = "other"\nenabled = true\nday = 2026-01-19\n\n[[skills.config]]\nname = "extra"\nenabled = false\n',
      ],
    ];
    for (const [label, names, expectedToml] of cases) {
      const target = path.join(dir, `${label}.toml`);
      const before =
        '[skills]\nconfig = [{name="demo", enabled=true}, {name="other", enabled=true, day=2026-01-19}]\n';
      fs.writeFileSync(target, before);

      const rehearsal = new RehearsalFiles();
      expect(
        rehearsal.tomlSync(target, (doc) => everySkillOff(doc, names)),
      ).toBe(true);
      expect(fs.readFileSync(target, "utf8")).toBe(before);

      const files = new Files(path.join(dir, `backups-${label}`));
      expect(files.tomlSync(target, (doc) => everySkillOff(doc, names))).toBe(
        true,
      );
      const after = fs.readFileSync(target, "utf8");
      expect(after).toContain("day = 2026-01-19");
      expect<unknown>(Bun.TOML.parse(after)).toEqual(
        Bun.TOML.parse(expectedToml),
      );
    }
  });

  test("managed TOML fields support object-valued entries without false drift and round-trip cleanly", () => {
    const actionlint = { version: "1.7.12", os: ["linux", "macos"] };
    const appium = { version: "3.9.0", os: ["macos"] };
    const fields = [
      [["tools", "actionlint"], actionlint] as const,
      [["tools", "npm:appium"], appium] as const,
    ];

    // Equal object-valued entries (including different key order) report no drift and keep bytes unchanged.
    const unchangedInput = bytes(
      '[tools]\nactionlint = { os = ["linux", "macos"], version = "1.7.12" } # keep\n"npm:appium" = { version = "3.9.0", os = ["macos"] }\n',
    );
    const unchanged = patchFields(unchangedInput, fields, "toml");
    expect(Buffer.from(unchanged).equals(Buffer.from(unchangedInput))).toBe(
      true,
    );

    // Missing entries write inline tables and report no drift on a second pass.
    const added = patchFields(
      bytes('[tools]\ngo = "1.27.4"\n'),
      fields,
      "toml",
    );
    const addedText = new TextDecoder().decode(added);
    expect(addedText).toBe(
      '[tools]\ngo = "1.27.4"\nactionlint = { version = "1.7.12", os = ["linux", "macos"] }\n"npm:appium" = { version = "3.9.0", os = ["macos"] }\n',
    );
    expect<unknown>(Bun.TOML.parse(addedText)).toEqual({
      tools: {
        go: "1.27.4",
        actionlint,
        "npm:appium": appium,
      },
    });
    expect(
      Buffer.from(patchFields(added, fields, "toml")).equals(
        Buffer.from(added),
      ),
    ).toBe(true);

    // A key goes into an inline table with or without a comma after its last entry.
    for (const [end, after] of [
      ["", ""],
      [" ", " "],
      [",", ","],
      [" , ", " , "],
    ]) {
      const table = patchFields(
        bytes(`tool = { version = "1"${end ?? ""}}\n`),
        [[["tool", "os"], "linux"]],
        "toml",
      );
      expect(new TextDecoder().decode(table)).toBe(
        `tool = { version = "1", os = "linux"${after ?? ""}}\n`,
      );
    }

    // Changed inline tables, string-to-table updates, and [tools.<name>] section headers update cleanly.
    const changedInput = bytes(
      '[tools]\nactionlint = "1.7.11" # keep\n\n[tools."npm:appium"]\nversion = "3.8.0"\nos = ["macos"]\n',
    );
    const changed = patchFields(changedInput, fields, "toml");
    const changedText = new TextDecoder().decode(changed);
    expect(changedText).toContain(
      'actionlint = { version = "1.7.12", os = ["linux", "macos"] } # keep\n',
    );
    expect<unknown>(Bun.TOML.parse(changedText)).toEqual({
      tools: {
        actionlint,
        "npm:appium": appium,
      },
    });
    expect(
      Buffer.from(patchFields(changed, fields, "toml")).equals(
        Buffer.from(changed),
      ),
    ).toBe(true);

    // Unsupported nested values still fail closed with the dotted path.
    expect(() =>
      patchFields(
        bytes("[tools]\n"),
        [[["tools", "actionlint"], { version: null }]],
        "toml",
      ),
    ).toThrow(TomlEditError);
  });

  test("held-file retry detects parent-directory symlink rebinding and cleans up its physical temp file", () => {
    const dir = root();
    const realA = path.join(dir, "real-a");
    const realB = path.join(dir, "real-b");
    fs.mkdirSync(realA, { recursive: true });
    fs.mkdirSync(realB, { recursive: true });
    fs.writeFileSync(path.join(realA, "settings.json"), '{"v":1}\n');
    fs.writeFileSync(path.join(realB, "settings.json"), '{"v":1}\n');
    const linkParent = path.join(dir, "linked-parent");
    fs.symlinkSync(realA, linkParent, "dir");
    const target = path.join(linkParent, "settings.json");

    const files = new Files(path.join(dir, "backups"), {
      retries: true,
      attempts: 3,
      delaySeconds: 0,
    });
    const realRename = fs.renameSync;
    let calls = 0;
    const spy = spyOn(fs, "renameSync").mockImplementation((from, to) => {
      calls += 1;
      if (calls === 1 && String(to).endsWith("settings.json")) {
        fs.unlinkSync(linkParent);
        fs.symlinkSync(realB, linkParent, "dir");
        throw Object.assign(new Error("Access is denied"), { code: "EACCES" });
      }
      return realRename(from, to);
    });
    try {
      expect(() =>
        files.writeSync(target, bytes('{"v":2}\n'), bytes('{"v":1}\n')),
      ).toThrow(ChangedDuringWriteError);
    } finally {
      spy.mockRestore();
    }
    expect(calls).toBe(1);
    expect(fs.readFileSync(path.join(realA, "settings.json"), "utf8")).toBe(
      '{"v":1}\n',
    );
    expect(fs.readFileSync(path.join(realB, "settings.json"), "utf8")).toBe(
      '{"v":1}\n',
    );
    expect(fs.readdirSync(realA)).toEqual(["settings.json"]);
    expect(fs.readdirSync(realB)).toEqual(["settings.json"]);
  });
});

describe("RehearsalFiles", () => {
  test("says which writes would change a file and writes none (test_a_rehearsal_says_which_writes_would_change_a_file_and_writes_none)", () => {
    const dir = root();
    const settings = path.join(dir, "settings.json");
    fs.writeFileSync(settings, "same\n");
    const rehearsal = new RehearsalFiles();
    expect(
      ["same\n", "other\n"].map((data) =>
        rehearsal.writeSync(settings, bytes(data), bytes("same\n")),
      ),
    ).toEqual([false, true]);
    expect(
      rehearsal.jsonSync(path.join(dir, "new.json"), (data) => {
        data["on"] = true;
      }),
    ).toBe(true);
    expect(fs.readFileSync(settings, "utf8")).toBe("same\n");
    expect(fs.readdirSync(dir)).toEqual(["settings.json"]);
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
    const { config, install, called } = setUp();
    const failed = await install(1);
    expect(Result.isFailure(failed) && failed.failure.message).toBe(
      `mise install, for the tools that ${config} pins, exited 1 · ${STEPS.lookAbove("mise")}`,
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
