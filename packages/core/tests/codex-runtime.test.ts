import { afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { Effect } from "effect";
import { DeviceRoots, FactValue, bytesDigest } from "../src/index.ts";
import type { Difference, RuntimePin } from "../src/index.ts";
import { inspectCodexRuntime } from "../src/codex-runtime.ts";

const ROOT = "codex-primary-runtime";
const REGISTERED = new Set(["pdf@openai-primary-runtime"]);

// A bundle shaped like OpenAI's: runtime.json, the catalog, an executable, links, a shipped __pycache__,
// and names that need Python's ensure_ascii escapes and its code point order.
const LAYOUT: ReadonlyArray<
  readonly [string, "file" | "exec" | "link", string]
> = [
  ["dependencies/node/bin/node", "exec", "#!node\n"],
  ["dependencies/bin/node", "link", "../node/bin/node"],
  ["dependencies/node/node_modules/x/index.js", "file", "module.exports = 1\n"],
  ["dependencies/python/share/terminfo/f/f100", "file", "terminfo\n"],
  ["dependencies/python/share/terminfo/f/freedom", "link", "f100"],
  ["dependencies/python/lib/__pycache__/m.cpython-312.pyc", "file", "bytecode"],
  ["docs/café ✓.txt", "file", "accents\n"],
  ["docs/\u{1d518}.txt", "file", "astral\n"],
  ["docs/ﬁle.txt", "file", "ligature\n"],
  ["docs/del\u007f.txt", "file", "del\n"],
  [
    "plugins/openai-primary-runtime/plugins/pdf/.codex-plugin/plugin.json",
    "file",
    '{"name": "pdf"}',
  ],
];

// Python's codex_runtime.digest(codex_runtime._survey(folder, {})[0]) over LAYOUT at version 26.1.1. Windows
// keeps no executable bit and stores a link's target with backslashes, so Python's tree there is another.
const PYTHON_TREE_26_1_1 =
  process.platform === "win32"
    ? "sha256:92fc6743540cf4b03e80d875ff0e498b4407f1f0772fe4ad760fe12b99268514"
    : "sha256:05e0e52246776000cf04e430265dc192674aef40ce1d87d2d0fff2158c0777c4";

const homes: Array<string> = [];

afterEach(() => {
  for (const home of homes.splice(0)) {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

interface Home {
  readonly roots: DeviceRoots;
  readonly home: string;
  readonly bundle: string;
  readonly work: string;
  readonly record: string;
}

function makeHome(): Home {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "codex-runtime-"));
  homes.push(home);
  const runtimes = path.join(home, ".cache/codex-runtimes");
  return {
    roots: DeviceRoots.current({ home, env: {} }),
    home,
    bundle: path.join(runtimes, ROOT),
    work: path.join(runtimes, `.${ROOT}.dotfiles`),
    record: path.join(home, ".local/state/dotfiles/codex-runtime.json"),
  };
}

function write(file: string, text: string, mode = 0o644): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
  fs.chmodSync(file, mode);
}

function unpack(folder: string, version: string): void {
  write(
    path.join(folder, "runtime.json"),
    JSON.stringify({ bundleVersion: version }),
  );
  for (const [relative, kind, value] of LAYOUT) {
    const target = path.join(folder, relative);
    if (kind === "link") {
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.symlinkSync(value, target);
    } else {
      write(target, value, kind === "exec" ? 0o755 : 0o644);
    }
  }
}

type Row =
  | readonly [string, "file", string, boolean]
  | readonly [string, "link", string];

interface Recorded {
  readonly version: string;
  readonly tree: string;
  readonly json: string;
}

// The copy as Python's _Copy.dump writes it, with lstat's full nanosecond digits. `forged` records another
// sha256 for the files it names.
function recordCopy(
  folder: string,
  version: string,
  forged: Readonly<Record<string, string>> = {},
): Recorded {
  const rows: Array<Row> = [];
  const files: Array<string> = [];
  const links: Array<string> = [];
  const walk = (dir: string, prefix: string) => {
    for (const name of fs.readdirSync(dir)) {
      if (name === "__pycache__") {
        continue;
      }
      const full = path.join(dir, name);
      const relative = prefix + name;
      const info = fs.lstatSync(full, { bigint: true });
      if (info.isDirectory()) {
        walk(full, `${relative}/`);
      } else if (info.isSymbolicLink()) {
        const target = fs.readlinkSync(full);
        rows.push([relative, "link", target]);
        links.push(`${JSON.stringify(relative)}:${JSON.stringify(target)}`);
      } else {
        const sha =
          forged[relative] ?? bytesDigest(fs.readFileSync(full)).slice(7);
        const executable = (info.mode & 0o100n) !== 0n;
        rows.push([relative, "file", sha, executable]);
        files.push(
          `${JSON.stringify(relative)}:[${JSON.stringify(sha)},${executable},${info.size},${info.mtimeNs},${info.ino},${info.ctimeNs}]`,
        );
      }
    }
  };
  walk(folder, "");
  const sorted = rows.sort(([a], [b]) =>
    Buffer.compare(Buffer.from(a), Buffer.from(b)),
  );
  const escaped = JSON.stringify(sorted).replace(/[^\0-~]/gu, (character) =>
    [...Array(character.length).keys()]
      .map(
        (index) =>
          `\\u${character.charCodeAt(index).toString(16).padStart(4, "0")}`,
      )
      .join(""),
  );
  const tree = bytesDigest(escaped);
  const json = `{"version":${JSON.stringify(version)},"tree":${JSON.stringify(tree)},"files":{${files.join(",")}},"links":{${links.join(",")}}}`;
  return { version, tree, json };
}

function writeReceipt(
  home: Home,
  accepted: Recorded | null,
  pending: Recorded | null = null,
): void {
  write(
    home.record,
    `{"schema":1,"accepted":${accepted?.json ?? "null"},"pending":${pending?.json ?? "null"}}`,
    0o600,
  );
}

function pinAt(version: string, tree: string): RuntimePin {
  return {
    version,
    url: `https://persistent.oaistatic.com/codex-primary-runtime/${version}/codex-primary-runtime-linux-x64-${version}.tar.xz`,
    archive: `sha256:${"a".repeat(64)}`,
    archiveBytes: 1,
    tree,
    treeBytes: 1,
    plugins: ["pdf"],
    platform: "linux",
  };
}

const OTHER_TREE = `sha256:${"0".repeat(64)}`;

function inspect(
  home: Home,
  pin: RuntimePin | null,
  offered: ReadonlySet<string> = REGISTERED,
  machine?: string,
): Promise<ReadonlyArray<Difference>> {
  return Effect.runPromise(
    inspectCodexRuntime(pin, home.roots, offered, machine),
  );
}

function catalog(
  version: string | null,
  registered: boolean,
  problem = "",
): FactValue {
  return FactValue.RuntimeCatalog({ version, registered, problem });
}

function only(differences: ReadonlyArray<Difference>) {
  expect(differences).toHaveLength(1);
  const [difference] = differences;
  if (difference === undefined) {
    throw new Error("no difference");
  }
  return {
    kind: difference.kind,
    observed: difference.observed,
    detail: difference.detail,
  };
}

// An installed bundle at 26.1.1 that this device recorded, and the pin it was installed from.
function installed(home: Home): RuntimePin {
  unpack(home.bundle, "26.1.1");
  const copy = recordCopy(home.bundle, "26.1.1");
  writeReceipt(home, copy);
  return pinAt("26.1.1", copy.tree);
}

describe("inspectCodexRuntime", () => {
  test("no pin means no runtime", async () => {
    expect(await inspect(makeHome(), null)).toEqual([]);
  });

  test("an absent bundle is missing, keyed to the runtime and expecting the pin registered", async () => {
    const home = makeHome();
    const pin = pinAt("26.1.1", OTHER_TREE);
    expect(await inspect(home, pin)).toEqual([
      {
        kind: "missing",
        key: {
          host: "codex",
          surface: "marketplace",
          subject: "openai-primary-runtime",
        },
        expected: catalog("26.1.1", true),
        observed: null,
        entry: null,
        follows: null,
        host: null,
        detail: "",
        cause: null,
      },
    ]);
  });

  test("a recorded copy at the pin is no difference, unless Codex does not offer its catalog", async () => {
    const home = makeHome();
    const pin = installed(home);
    expect(await inspect(home, pin)).toEqual([]);
    expect(
      only(await inspect(home, pin, new Set(["gmail@openai-curated"]))),
    ).toEqual({
      kind: "changed",
      observed: catalog("26.1.1", false),
      detail: "",
    });
  });

  test("a copy identical to the pin that this device did not record is changed, by Python's tree", async () => {
    const home = makeHome();
    unpack(home.bundle, "26.1.1");
    expect(
      only(await inspect(home, pinAt("26.1.1", PYTHON_TREE_26_1_1))),
    ).toEqual({
      kind: "changed",
      observed: catalog("26.1.1", true, "not recorded by this device"),
      detail: "",
    });
  });

  test("a copy recorded only as pending is not recorded", async () => {
    const home = makeHome();
    unpack(home.bundle, "26.1.1");
    const copy = recordCopy(home.bundle, "26.1.1");
    writeReceipt(home, null, copy);
    expect(
      only(await inspect(home, pinAt("26.1.1", copy.tree))).observed,
    ).toEqual(catalog("26.1.1", true, "not recorded by this device"));
  });

  test("another recorded version is changed", async () => {
    const home = makeHome();
    installed(home);
    expect(only(await inspect(home, pinAt("26.2.1", OTHER_TREE)))).toEqual({
      kind: "changed",
      observed: catalog("26.1.1", true),
      detail: "",
    });
  });

  test("a recorded copy at the pin's version but another tree names its tree", async () => {
    const home = makeHome();
    const pin = installed(home);
    expect(
      only(await inspect(home, pinAt("26.1.1", OTHER_TREE))).observed,
    ).toEqual(
      catalog("26.1.1", true, `another tree, ${pin.tree.slice(0, 19)}`),
    );
  });

  test("a work folder beside the bundle is an unfinished install", async () => {
    const home = makeHome();
    const pin = installed(home);
    fs.mkdirSync(path.join(home.work, "staged"), { recursive: true });
    expect(only(await inspect(home, pin))).toEqual({
      kind: "changed",
      observed: catalog("26.1.1", true, "an unfinished install"),
      detail: "",
    });
  });

  test("a crash after the swap leaves the pending copy at the bundle path, unfinished", async () => {
    const home = makeHome();
    const old = installed(home);
    fs.renameSync(home.bundle, path.join(home.home, "old"));
    unpack(home.bundle, "26.2.1");
    const pending = recordCopy(home.bundle, "26.2.1");
    const accepted = recordCopy(path.join(home.home, "old"), "26.1.1");
    writeReceipt(home, accepted, pending);
    fs.mkdirSync(home.work);
    expect(old.tree).not.toBe(pending.tree);
    expect(
      only(await inspect(home, pinAt("26.2.1", pending.tree))).observed,
    ).toEqual(catalog("26.2.1", true, "an unfinished install"));
  });

  test("an edited file is a local edit naming it, and new bytecode is not", async () => {
    const home = makeHome();
    const pin = installed(home);
    write(
      path.join(
        home.bundle,
        "plugins/openai-primary-runtime/plugins/pdf/__pycache__/x.pyc",
      ),
      "b",
    );
    write(
      path.join(
        home.bundle,
        "dependencies/python/lib/__pycache__/m.cpython-312.pyc",
      ),
      "recompiled",
    );
    expect(await inspect(home, pin)).toEqual([]);
    write(
      path.join(home.bundle, "dependencies/node/node_modules/x/index.js"),
      "module.exports = 2\n",
    );
    expect(only(await inspect(home, pin))).toEqual({
      kind: "local-edit",
      observed: catalog(
        "26.1.1",
        true,
        "edited: 1 changed (dependencies/node/node_modules/x/index.js); move it aside, then pull again",
      ),
      detail: "",
    });
  });

  test("changes are counted and the first five paths named, changed then added then removed", async () => {
    const home = makeHome();
    const pin = installed(home);
    write(
      path.join(home.bundle, "dependencies/python/share/terminfo/f/f100"),
      "terminfo 2\n",
    );
    write(path.join(home.bundle, "zz/new.txt"), "new\n");
    write(path.join(home.bundle, "aa/new.txt"), "new\n");
    fs.rmSync(path.join(home.bundle, "docs"), { recursive: true });
    expect(only(await inspect(home, pin)).observed).toEqual(
      catalog(
        "26.1.1",
        true,
        "edited: 1 changed, 2 added, 4 removed (dependencies/python/share/terminfo/f/f100, aa/new.txt, zz/new.txt, docs/café ✓.txt, docs/del\u007f.txt); move it aside, then pull again",
      ),
    );
  });

  test("a flipped executable bit is a local edit, where the file system keeps one", async () => {
    const home = makeHome();
    const pin = installed(home);
    const file = "dependencies/python/share/terminfo/f/f100";
    fs.chmodSync(path.join(home.bundle, file), 0o755);
    const differences = await inspect(home, pin);
    if (process.platform === "win32") {
      // Windows keeps no executable bit, and Python's lstat there sees no edit either.
      expect(differences).toEqual([]);
      return;
    }
    expect(only(differences).observed).toEqual(
      catalog(
        "26.1.1",
        true,
        `edited: 1 changed (${file}); move it aside, then pull again`,
      ),
    );
  });

  test("an edit that keeps the size and mtime is a local edit", async () => {
    const home = makeHome();
    const file = path.join(
      home.bundle,
      "dependencies/node/node_modules/x/index.js",
    );
    unpack(home.bundle, "26.1.1");
    fs.utimesSync(file, 1_700_000_000, 1_700_000_000);
    const copy = recordCopy(home.bundle, "26.1.1");
    writeReceipt(home, copy);
    const pin = pinAt("26.1.1", copy.tree);
    const before = fs.lstatSync(file, { bigint: true });
    fs.writeFileSync(file, "module.exports = 2\n");
    fs.utimesSync(file, 1_700_000_000, 1_700_000_000);
    const after = fs.lstatSync(file, { bigint: true });
    expect([after.size, after.mtimeNs, after.ino]).toEqual([
      before.size,
      before.mtimeNs,
      before.ino,
    ]);
    expect(only(await inspect(home, pin)).observed).toEqual(
      catalog(
        "26.1.1",
        true,
        "edited: 1 changed (dependencies/node/node_modules/x/index.js); move it aside, then pull again",
      ),
    );
  });

  test("a file at its recorded stamp keeps its recorded sha256 unread, until its stamp moves", async () => {
    const home = makeHome();
    const file = "dependencies/node/node_modules/x/index.js";
    unpack(home.bundle, "26.1.1");
    const copy = recordCopy(home.bundle, "26.1.1", { [file]: "f".repeat(64) });
    writeReceipt(home, copy);
    const pin = pinAt("26.1.1", copy.tree);
    expect(await inspect(home, pin)).toEqual([]);
    fs.utimesSync(path.join(home.bundle, file), 1_700_000_000, 1_700_000_000);
    expect(only(await inspect(home, pin)).observed).toEqual(
      catalog(
        "26.1.1",
        true,
        `edited: 1 changed (${file}); move it aside, then pull again`,
      ),
    );
  });

  test("a link replaced by a copy of what it points to is a local edit", async () => {
    const home = makeHome();
    const pin = installed(home);
    const link = path.join(home.bundle, "dependencies/bin/node");
    fs.rmSync(link);
    write(link, "#!node\n", 0o755);
    expect(only(await inspect(home, pin)).observed).toEqual(
      catalog(
        "26.1.1",
        true,
        "edited: 1 changed (dependencies/bin/node); move it aside, then pull again",
      ),
    );
  });

  test("a folder this device did not install is a local edit when it differs from the pin", async () => {
    const home = makeHome();
    unpack(home.bundle, "26.0.9");
    const pin = pinAt("26.1.1", PYTHON_TREE_26_1_1);
    expect(only(await inspect(home, pin))).toEqual({
      kind: "local-edit",
      observed: catalog(
        "26.0.9",
        true,
        "not installed by this device; move it aside, then pull again",
      ),
      detail: "",
    });
    write(
      path.join(home.bundle, "runtime.json"),
      JSON.stringify({ bundleVersion: "26.1.1" }),
    );
    write(path.join(home.bundle, "dependencies/bin/extra"), "hand-unpacked");
    expect(only(await inspect(home, pin)).observed).toEqual(
      catalog(
        "26.1.1",
        true,
        "not installed by this device; move it aside, then pull again",
      ),
    );
  });

  test("a recorded bundle whose runtime.json names another version, or none, is edited", async () => {
    const home = makeHome();
    const pin = installed(home);
    write(
      path.join(home.bundle, "runtime.json"),
      JSON.stringify({ bundleVersion: "26.0.9" }),
    );
    expect(only(await inspect(home, pin)).observed).toEqual(
      catalog(
        "26.0.9",
        true,
        "edited: runtime.json names 26.0.9; move it aside, then pull again",
      ),
    );
    for (const text of [
      "{}",
      '{"bundleVersion": 7}',
      "[]",
      "not json",
      '{"bundleVersion": ""}',
    ]) {
      write(path.join(home.bundle, "runtime.json"), text);
      const observed = only(await inspect(home, pin)).observed;
      expect(observed).toEqual(
        catalog(
          text.includes('""') ? "" : null,
          true,
          "edited: runtime.json names no version; move it aside, then pull again",
        ),
      );
    }
  });

  test("a link on the way to the bundle or its work folder is a local edit", async () => {
    for (const linked of [
      ".cache",
      ".cache/codex-runtimes",
      `.cache/codex-runtimes/${ROOT}`,
      `.cache/codex-runtimes/.${ROOT}.dotfiles`,
    ]) {
      const home = makeHome();
      const pin = installed(home);
      const elsewhere = path.join(home.home, "elsewhere");
      fs.mkdirSync(elsewhere);
      const target = path.join(home.home, linked);
      fs.rmSync(target, { recursive: true, force: true });
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.symlinkSync(elsewhere, target);
      expect(only(await inspect(home, pin))).toEqual({
        kind: "local-edit",
        observed: catalog(
          null,
          true,
          `{home}/${linked} is a link; move it aside, then pull again`,
        ),
        detail: "",
      });
    }
  });

  test("a bundle path that is not a folder is a local edit", async () => {
    const home = makeHome();
    write(home.bundle, "a file");
    expect(only(await inspect(home, pinAt("26.1.1", OTHER_TREE)))).toEqual({
      kind: "local-edit",
      observed: catalog(
        null,
        true,
        "not a folder; move it aside, then pull again",
      ),
      detail: "",
    });
  });

  test("an unreadable receipt is incomplete and names why", async () => {
    const prefix =
      "{home}/.cache/codex-runtimes/codex-primary-runtime: {home}/.local/state/dotfiles/codex-runtime.json is unreadable: ";
    const home = makeHome();
    const pin = installed(home);
    const valid = fs.readFileSync(home.record, "utf8");
    const cases: ReadonlyArray<readonly [string, string | undefined]> = [
      [
        '{"schema":2,"accepted":null,"pending":null}',
        "not a schema 1 runtime receipt",
      ],
      ['{"schema":1,"accepted":null}', "not a schema 1 runtime receipt"],
      [
        '{"schema":1,"accepted":null,"pending":null,"extra":1}',
        "not a schema 1 runtime receipt",
      ],
      [
        valid.replace(/"tree":"sha256:[0-9a-f]+"/u, `"tree":"${OTHER_TREE}"`),
        "the copy of runtime 26.1.1 does not digest to its tree",
      ],
      [
        valid.replace(/"tree":"sha256:[0-9a-f]+"/u, '"tree":"md5:x"'),
        "not a sha256 digest: 'md5:x'",
      ],
      [valid.replace(/,"links":\{/u, ',"links_":{'), undefined],
      ["not json", undefined],
    ];
    for (const [text, reason] of cases) {
      write(home.record, text);
      const difference = only(await inspect(home, pin));
      expect([difference.kind, difference.observed]).toEqual([
        "incomplete",
        null,
      ]);
      if (reason === undefined) {
        expect(difference.detail.startsWith(prefix)).toBe(true);
        expect(difference.detail.length).toBeGreaterThan(prefix.length);
      } else {
        expect(difference.detail).toBe(prefix + reason);
      }
    }
  });

  test("a special file in the bundle is incomplete", async () => {
    const home = makeHome();
    const pin = installed(home);
    // A Unix socket, made at a short path and moved in, since Windows caps a socket's path at 108 characters.
    // Git for Windows' mkfifo makes a plain file instead.
    const socket = path.join(home.home, "s");
    const server = Bun.listen({ unix: socket, socket: { data() {} } });
    const difference = await Promise.resolve()
      .then(() => {
        fs.renameSync(socket, path.join(home.bundle, "dependencies/pipe"));
        return inspect(home, pin);
      })
      .finally(() => server.stop(true));
    const prefix = "{home}/.cache/codex-runtimes/codex-primary-runtime: ";
    if (process.platform === "win32") {
      // Windows lstat refuses a socket, as Python's does, and an OSError is incomplete too.
      const { kind, observed, detail } = only(difference);
      expect([kind, observed]).toEqual(["incomplete", null]);
      expect(detail).toStartWith(prefix);
      expect(detail).toContain(path.join("dependencies", "pipe"));
      return;
    }
    expect(only(difference)).toEqual({
      kind: "incomplete",
      observed: null,
      detail: `${prefix}dependencies/pipe is not a file, folder or link`,
    });
  });

  test("a machine the runtime is not built for is incomplete", async () => {
    const home = makeHome();
    const pin = installed(home);
    expect(only(await inspect(home, pin, REGISTERED, "aarch64"))).toEqual({
      kind: "incomplete",
      observed: null,
      detail:
        "{home}/.cache/codex-runtimes/codex-primary-runtime: the pinned runtime is built for linux-x64, and this machine is aarch64",
    });
  });
});
