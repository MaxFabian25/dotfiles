import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { ProcessLock } from "@dotfiles/platform";
import { Effect, Result } from "effect";
import {
  DeviceRoots,
  FactValue,
  RUNTIME_DEVICES,
  RUNTIME_PIN_FILE,
  RUNTIME_TARGETS,
  STEPS,
  bytesDigest,
  readRuntimePins,
} from "../src/index.ts";
import type {
  Difference,
  Roots,
  RuntimePin,
  RuntimeTarget,
} from "../src/index.ts";
import {
  CodexRuntimeError,
  inspectCodexRuntime,
  installCodexRuntime,
  isLinkedWorktree,
  latestRuntimeUrl,
  reviewCodexRuntime,
  verifyCodexRuntime,
} from "../src/codex-runtime.ts";
import type { CodexRuntimeFetch } from "../src/codex-runtime.ts";
import { removeTempDir } from "@dotfiles/platform/testing";
import { cleanUp } from "./apply-fixtures.ts";
import { follow } from "./follow-step.ts";

const ROOT = "codex-primary-runtime";
const REGISTERED = new Set(["pdf@openai-primary-runtime"]);

// This computer's own target, so that each installer test runs wherever a pull installs the runtime.
const TARGET: RuntimeTarget =
  process.platform === "darwin" ? "darwin-arm64" : "linux-x64";
const OTHER_TARGET: RuntimeTarget =
  TARGET === "linux-x64" ? "darwin-arm64" : "linux-x64";
const DEVICE = RUNTIME_DEVICES[TARGET];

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
  cleanUp();
  for (const home of homes.splice(0)) {
    removeTempDir(home);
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
  // macOS gives its temporary folder through a link, and install names real paths.
  const home = fs.mkdtempSync(
    path.join(fs.realpathSync(os.tmpdir()), "codex-runtime-"),
  );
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

const closes = process.platform !== "win32";

function eachBelow(
  folder: string,
  visit: (target: string, info: fs.Stats) => void,
): void {
  for (const name of fs.readdirSync(folder)) {
    const full = path.join(folder, name);
    const info = fs.lstatSync(full);
    if (info.isSymbolicLink() || name === "__pycache__") {
      continue;
    }
    visit(full, info);
    if (info.isDirectory()) {
      eachBelow(full, visit);
    }
  }
}

// The paths below a runtime that a session could write to, as its owner or as anybody else.
function open(folder: string): ReadonlyArray<string> {
  const paths: Array<string> = [];
  eachBelow(folder, (target, info) => {
    if ((info.mode & 0o222) !== 0) {
      paths.push(path.relative(folder, target));
    }
  });
  return paths.sort();
}

// Close a runtime as a pull leaves it. A path that is closed already keeps its stamp.
function close(folder: string): void {
  if (!closes) {
    return;
  }
  eachBelow(folder, (target, info) => {
    if ((info.mode & 0o222) !== 0) {
      fs.chmodSync(target, info.mode & 0o555);
    }
  });
}

// Give write permission back to a path and to the nearest folder above it, as somebody who edits on purpose does.
function unlock(target: string): string {
  const paths = [target];
  let folder = path.dirname(target);
  while (!fs.existsSync(folder)) {
    folder = path.dirname(folder);
  }
  paths.push(folder);
  for (const one of paths) {
    const info = fs.lstatSync(one, { throwIfNoEntry: false });
    if (
      info !== undefined &&
      !info.isSymbolicLink() &&
      (info.mode & 0o200) === 0
    ) {
      fs.chmodSync(one, info.mode | 0o200);
    }
  }
  return target;
}

// Open a runtime again, as releases before the write protection left it.
function reopen(folder: string): void {
  eachBelow(folder, (target, info) => {
    fs.chmodSync(target, (info.mode & 0o777) | 0o200);
  });
}

function write(file: string, text: string, mode = 0o644): void {
  unlock(file);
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
  close(folder);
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

const ORIGIN = "https://persistent.oaistatic.com/codex-primary-runtime/";

function archiveUrl(target: RuntimeTarget, version: string): string {
  return `${ORIGIN}${version}/codex-primary-runtime-${target}-${version}.tar.xz`;
}

function pinAt(version: string, tree: string): RuntimePin {
  return {
    version,
    url: archiveUrl(TARGET, version),
    archive: `sha256:${"a".repeat(64)}`,
    archiveBytes: 1,
    tree,
    treeBytes: 1,
    plugins: ["pdf"],
    target: TARGET,
  };
}

const OTHER_TREE = `sha256:${"0".repeat(64)}`;

function inspect(
  home: Home,
  pin: RuntimePin | null,
  offered: ReadonlySet<string> = REGISTERED,
  machine = DEVICE.machine,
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

  test("an unscoped plugin listing failure turns an unregistered verified runtime into incomplete, not changed", async () => {
    const home = makeHome();
    const pin = installed(home);
    const unscopedCause = {
      source: "codex --disable remote_plugin plugin list --available --json",
      reason: "command timed out",
      surfaces: new Set(["plugin", "tree", "hook", "skill"] as const),
      subjects: null,
      missingTree: null,
      online: false,
    };
    const incompleteRows = await Effect.runPromise(
      inspectCodexRuntime(pin, home.roots, new Set(), DEVICE.machine, [
        unscopedCause,
      ]),
    );
    expect(incompleteRows).toHaveLength(1);
    expect(incompleteRows[0]?.kind).toBe("incomplete");
    expect(incompleteRows[0]?.observed).toBeNull();
    expect(incompleteRows[0]?.cause).toBe(unscopedCause);
    expect(incompleteRows[0]?.detail).toContain("command timed out");

    const scopedCause = {
      source: "codex app-server plugin/read",
      reason: "502 Bad Gateway",
      surfaces: new Set(["plugin", "skill"] as const),
      subjects: new Set(["gmail@openai-curated-remote"]),
      missingTree: null,
      online: true,
    };
    const changedRows = await Effect.runPromise(
      inspectCodexRuntime(pin, home.roots, new Set(), DEVICE.machine, [
        scopedCause,
      ]),
    );
    expect(only(changedRows)).toEqual({
      kind: "changed",
      observed: catalog("26.1.1", false),
      detail: "",
    });

    // While the account keeps Codex from listing plugins, it can't add the marketplace of a runtime to install.
    const accountCause = { ...unscopedCause, online: true };
    for (const { roots } of [makeHome(), home]) {
      const rows = await Effect.runPromise(
        inspectCodexRuntime(
          pinAt("26.2.0", OTHER_TREE),
          roots,
          new Set(),
          DEVICE.machine,
          [accountCause],
        ),
      );
      expect(rows).toMatchObject([{ kind: "incomplete", cause: accountCause }]);
    }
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
    close(home.bundle);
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
        `edited: 1 changed (dependencies/node/node_modules/x/index.js) · ${STEPS.moveAside(home.bundle)}`,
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
    removeTempDir(path.join(home.bundle, "docs"));
    expect(only(await inspect(home, pin)).observed).toEqual(
      catalog(
        "26.1.1",
        true,
        `edited: 1 changed, 2 added, 4 removed (dependencies/python/share/terminfo/f/f100, aa/new.txt, zz/new.txt, docs/café ✓.txt, docs/del\u007f.txt) · ${STEPS.moveAside(home.bundle)}`,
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
        `edited: 1 changed (${file}) · ${STEPS.moveAside(home.bundle)}`,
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
    fs.writeFileSync(unlock(file), "module.exports = 2\n");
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
        `edited: 1 changed (dependencies/node/node_modules/x/index.js) · ${STEPS.moveAside(home.bundle)}`,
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
        `edited: 1 changed (${file}) · ${STEPS.moveAside(home.bundle)}`,
      ),
    );
  });

  test("a link replaced by a copy of what it points to is a local edit", async () => {
    const home = makeHome();
    const pin = installed(home);
    const link = path.join(home.bundle, "dependencies/bin/node");
    fs.rmSync(unlock(link));
    write(link, "#!node\n", 0o755);
    expect(only(await inspect(home, pin)).observed).toEqual(
      catalog(
        "26.1.1",
        true,
        `edited: 1 changed (dependencies/bin/node) · ${STEPS.moveAside(home.bundle)}`,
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
        `not installed by this device · ${STEPS.moveAside(home.bundle)}`,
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
        `not installed by this device · ${STEPS.moveAside(home.bundle)}`,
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
        `edited: runtime.json names 26.0.9 · ${STEPS.moveAside(home.bundle)}`,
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
          `edited: runtime.json names no version · ${STEPS.moveAside(home.bundle)}`,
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
      removeTempDir(target);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.symlinkSync(elsewhere, target);
      expect(only(await inspect(home, pin))).toEqual({
        kind: "local-edit",
        observed: catalog(
          null,
          true,
          `{home}/${linked} is a link · ${STEPS.moveAside(path.join(home.home, linked))}`,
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
        `not a folder · ${STEPS.moveAside(home.bundle)}`,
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
        fs.renameSync(
          socket,
          unlock(path.join(home.bundle, "dependencies/pipe")),
        );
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
      detail: `{home}/.cache/codex-runtimes/codex-primary-runtime: the pinned runtime is built for ${TARGET}, and this machine is aarch64`,
    });
  });
});

// ---------------------------------------------------------------------------------------------------------------------
// installCodexRuntime, against archives made here and a local stand-in for OpenAI's download host.

type Kind = "dir" | "file" | "exec" | "link" | "hard" | "fifo";

interface Member {
  readonly name: string;
  readonly kind: Kind;
  readonly value: string;
  // A link's target once unpacked, when install rewrites it.
  readonly unpacked?: string;
}

const BUILD = "/tmp/codex-primary-runtime-AbC123/python-download/python";
const CATALOG = `${ROOT}/plugins/openai-primary-runtime`;

function octal(value: number, width: number): string {
  return `${value.toString(8).padStart(width - 1, "0")}\0`;
}

function tarHeader(
  name: string,
  type: string,
  size: number,
  mode: number,
  linkname: string,
): Uint8Array {
  const block = new Uint8Array(512);
  const put = (text: string, offset: number, length: number) =>
    block.set(Buffer.from(text).subarray(0, length), offset);
  put(name, 0, 100);
  put(octal(mode, 8), 100, 8);
  put(octal(0, 8), 108, 8);
  put(octal(0, 8), 116, 8);
  put(octal(size, 12), 124, 12);
  put(octal(0, 12), 136, 12);
  block.fill(0x20, 148, 156);
  put(type, 156, 1);
  put(linkname, 157, 100);
  put("ustar\x0000", 257, 8);
  const sum = block.reduce((total, byte) => total + byte, 0);
  put(`${sum.toString(8).padStart(6, "0")}\0 `, 148, 8);
  return block;
}

function padded(data: Uint8Array): Uint8Array {
  const out = new Uint8Array(Math.ceil(data.length / 512) * 512);
  out.set(data);
  return out;
}

function paxRecord(key: string, value: string): string {
  const body = ` ${key}=${value}\n`;
  let length = Buffer.byteLength(body) + 1;
  while (String(length).length + Buffer.byteLength(body) !== length) {
    length = String(length).length + Buffer.byteLength(body);
  }
  return `${String(length)}${body}`;
}

// A .tar.xz of members, in ustar with pax records for names and links over 100 bytes, as Python's tarfile
// writes them.
function pack(members: ReadonlyArray<Member>): Uint8Array {
  const parts: Array<Uint8Array> = [];
  for (const { name, kind, value } of members) {
    const data = kind === "file" || kind === "exec" ? Buffer.from(value) : null;
    const linkname = data === null ? value : "";
    const long = [
      Buffer.byteLength(name) > 100 ? paxRecord("path", name) : "",
      Buffer.byteLength(linkname) > 100 ? paxRecord("linkpath", linkname) : "",
    ].join("");
    if (long !== "") {
      const records = Buffer.from(long);
      parts.push(
        tarHeader("././@PaxHeader", "x", records.length, 0o644, ""),
        padded(records),
      );
    }
    const type = {
      dir: "5",
      file: "0",
      exec: "0",
      link: "2",
      hard: "1",
      fifo: "6",
    }[kind];
    const mode = kind === "file" ? 0o644 : 0o755;
    parts.push(tarHeader(name, type, data?.length ?? 0, mode, linkname));
    if (data !== null) {
      parts.push(padded(data));
    }
  }
  parts.push(new Uint8Array(1024));
  return compress(parts);
}

function compress(parts: ReadonlyArray<Uint8Array>): Uint8Array {
  const compressed = Bun.spawnSync(["xz", "--compress", "--stdout"], {
    stdin: Buffer.concat(parts),
  });
  expect(compressed.exitCode).toBe(0);
  return compressed.stdout;
}

// Members shaped like OpenAI's runtime archive, as Python's test builds them: one top folder, runtime.json, the
// catalog with plugins at the bundle's version, a relative link into node, node_modules, an executable and a
// hard link to it, a shipped __pycache__, and a terminfo link into the folder the bundle was built in.
function bundleMembers(
  version: string,
  plugins: ReadonlyArray<string> = ["documents", "pdf"],
): Array<Member> {
  const members: Array<Member> = [
    { name: ROOT, kind: "dir", value: "" },
    {
      name: `${ROOT}/runtime.json`,
      kind: "file",
      value: JSON.stringify({
        bundleVersion: version,
        targetPlatform: "linux",
        targetArch: "x64",
      }),
    },
    {
      name: `${CATALOG}/.agents/plugins/marketplace.json`,
      kind: "file",
      value: JSON.stringify({
        name: "openai-primary-runtime",
        plugins: plugins.map((name) => ({
          name,
          source: { source: "local", path: `./plugins/${name}` },
        })),
      }),
    },
    {
      name: `${ROOT}/dependencies/node/bin/node`,
      kind: "exec",
      value: "#!node\n",
    },
    {
      name: `${ROOT}/dependencies/node/bin/nodejs`,
      kind: "hard",
      value: `${ROOT}/dependencies/node/bin/node`,
    },
    {
      name: `${ROOT}/dependencies/bin/node`,
      kind: "link",
      value: "../node/bin/node",
    },
    {
      name: `${ROOT}/dependencies/node/node_modules/x/index.js`,
      kind: "file",
      value: "module.exports = 1\n",
    },
    {
      name: `${ROOT}/dependencies/python/share/terminfo/f/f100`,
      kind: "file",
      value: "terminfo\n",
    },
    {
      name: `${ROOT}/dependencies/python/share/terminfo/f/freedom`,
      kind: "link",
      value: `${BUILD}/share/terminfo/f/f100`,
      unpacked: "f100",
    },
    {
      name: `${ROOT}/dependencies/python/lib/__pycache__/m.cpython-312.pyc`,
      kind: "file",
      value: "bytecode",
    },
  ];
  for (const name of plugins) {
    members.push(
      {
        name: `${CATALOG}/plugins/${name}/.codex-plugin/plugin.json`,
        kind: "file",
        value: JSON.stringify({ name, version }),
      },
      {
        name: `${CATALOG}/plugins/${name}/skills/${name}/${"long-name-".repeat(9)}SKILL.md`,
        kind: "file",
        value: `---\nname: ${name}\ndescription: ${name}\n---\n`,
      },
    );
  }
  return members;
}

// What the members unpack to, written here without the engine, and its tree and size.
function expectedTree(members: ReadonlyArray<Member>, version: string) {
  const folder = fs.mkdtempSync(
    path.join(os.tmpdir(), "codex-runtime-expected-"),
  );
  homes.push(folder);
  let bytes = 0;
  for (const { name, kind, value, unpacked } of members) {
    const target = path.join(folder, name.slice(ROOT.length + 1));
    if (kind === "dir") {
      fs.mkdirSync(target, { recursive: true });
    } else if (kind === "link") {
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.symlinkSync(unpacked ?? value, target);
    } else {
      const text =
        kind === "hard"
          ? fs.readFileSync(
              path.join(folder, value.slice(ROOT.length + 1)),
              "utf8",
            )
          : value;
      write(target, text, kind === "file" ? 0o644 : 0o755);
      bytes += Buffer.byteLength(text);
    }
  }
  return { tree: recordCopy(folder, version).tree, bytes };
}

// OpenAI's download host: each URL serves its archive in 4096-byte chunks, and every call is counted.
class Server {
  readonly files = new Map<string, Uint8Array>();
  readonly calls: Array<string> = [];

  readonly fetch: CodexRuntimeFetch = (url) => {
    this.calls.push(url);
    const data = this.files.get(url);
    if (data === undefined) {
      throw new Error(`no file at ${url}`);
    }
    return Array.from({ length: Math.ceil(data.length / 4096) }, (_, index) =>
      data.subarray(index * 4096, (index + 1) * 4096),
    );
  };

  // The pin review --write would derive for these members at this version.
  publish(
    version: string,
    members: ReadonlyArray<Member> = bundleMembers(version),
  ): RuntimePin {
    const { tree, bytes } = expectedTree(members, version);
    return { ...this.archive(version, members), tree, treeBytes: bytes };
  }

  // A pin to an archive whose tree no review could derive, as Python's test pins one with a tree of zeros.
  archive(version: string, members: ReadonlyArray<Member>): RuntimePin {
    return this.bytes(version, pack(members));
  }

  bytes(version: string, data: Uint8Array): RuntimePin {
    const url = archiveUrl(TARGET, version);
    this.files.set(url, data);
    return {
      version,
      url,
      archive: bytesDigest(data),
      archiveBytes: data.length,
      tree: OTHER_TREE,
      treeBytes: 1,
      plugins: ["documents", "pdf"],
      target: TARGET,
    };
  }
}

function install(
  home: Home,
  pin: RuntimePin,
  server: Server,
  said: Array<string> = [],
) {
  return Effect.runPromise(
    Effect.result(
      installCodexRuntime(pin, home.roots, {
        fetch: server.fetch,
        say: (line) => said.push(line),
      }).pipe(Effect.provide(ProcessLock.layer)),
    ),
  );
}

async function installed_(
  home: Home,
  pin: RuntimePin,
  server: Server,
): Promise<string> {
  const result = await install(home, pin, server);
  if (Result.isFailure(result)) {
    throw new Error(`install failed: ${result.failure.message}`);
  }
  return result.success;
}

async function refused(home: Home, pin: RuntimePin, server: Server) {
  const result = await install(home, pin, server);
  if (Result.isSuccess(result)) {
    throw new Error("install succeeded");
  }
  return { tag: result.failure._tag, message: result.failure.message };
}

function exists(target: string): boolean {
  return (
    fs.existsSync(target) ||
    fs.lstatSync(target, { throwIfNoEntry: false }) !== undefined
  );
}

function snapshot(
  root: string,
): ReadonlyArray<readonly [string, bigint, string | null]> {
  const rows: Array<readonly [string, bigint, string | null]> = [];
  const walk = (folder: string) => {
    for (const name of fs.readdirSync(folder).sort()) {
      const full = path.join(folder, name);
      const info = fs.lstatSync(full, { bigint: true });
      rows.push([
        full,
        info.mtimeNs,
        info.isFile() ? fs.readFileSync(full, "utf8") : null,
      ]);
      if (info.isDirectory()) {
        walk(full);
      }
    }
  };
  walk(root);
  return rows;
}

function runtimeVersion(home: Home): unknown {
  const parsed: unknown = JSON.parse(
    fs.readFileSync(path.join(home.bundle, "runtime.json"), "utf8"),
  );
  return typeof parsed === "object" &&
    parsed !== null &&
    "bundleVersion" in parsed
    ? parsed.bundleVersion
    : undefined;
}

// A rename that fails like a power cut when it matches, and renames otherwise.
function cutPower(matches: (from: string, to: string) => boolean) {
  const rename = fs.renameSync;
  return spyOn(fs, "renameSync").mockImplementation((from, to) => {
    if (matches(String(from), String(to))) {
      throw Object.assign(new Error("power cut"), { code: "EIO", errno: -5 });
    }
    rename(from, to);
  });
}

const onLinux = process.platform === "linux";
const hasRuntime =
  process.platform === DEVICE.os && os.machine() === DEVICE.machine;

describe.skipIf(!hasRuntime)("installCodexRuntime", () => {
  test("installs exactly the pinned tree and returns the catalog Codex must register", async () => {
    const home = makeHome();
    const server = new Server();
    const pin = server.publish("26.1.1");
    const said: Array<string> = [];
    const result = await install(home, pin, server, said);
    expect(Result.isSuccess(result) && result.success).toBe(
      path.join(home.bundle, "plugins/openai-primary-runtime"),
    );
    expect(said).toEqual([
      `Codex runtime 26.1.1: downloading ${(pin.archiveBytes / 1e6).toFixed(1)} MB`,
      "Codex runtime 26.1.1: verified and installed at {home}/.cache/codex-runtimes/codex-primary-runtime",
    ]);
    expect(fs.lstatSync(home.bundle).isDirectory()).toBe(true);
    const deps = path.join(home.bundle, "dependencies");
    expect(
      fs.readlinkSync(path.join(deps, "python/share/terminfo/f/freedom")),
    ).toBe("f100");
    expect(fs.readlinkSync(path.join(deps, "bin/node"))).toBe(
      "../node/bin/node",
    );
    const nodejs = path.join(deps, "node/bin/nodejs");
    expect(fs.lstatSync(nodejs).isSymbolicLink()).toBe(false);
    expect(fs.readFileSync(nodejs, "utf8")).toBe("#!node\n");
    expect(fs.statSync(nodejs).mode & 0o777).toBe(0o555);
    expect(
      fs.statSync(path.join(deps, "node/node_modules/x/index.js")).mode & 0o777,
    ).toBe(0o444);
    expect(exists(home.work)).toBe(false);
    expect(await inspect(home, pin)).toEqual([]);
    expect(
      only(await inspect(home, pin, new Set(["gmail@openai-curated"])))
        .observed,
    ).toEqual(catalog("26.1.1", false));
  });

  test("writes the receipt as Python's compact json.dumps, owner-only, recording each file's stamp", async () => {
    const home = makeHome();
    const server = new Server();
    const pin = server.publish("26.1.1");
    await installed_(home, pin, server);
    expect(fs.statSync(home.record).mode & 0o777).toBe(0o600);
    const text = fs.readFileSync(home.record, "utf8");
    expect(text).toStartWith(
      `{"schema":1,"accepted":{"version":"26.1.1","tree":"${pin.tree}","files":{`,
    );
    expect(text).toEndWith(',"pending":null}');
    expect(text).not.toContain(" ");
    const node = path.join(home.bundle, "dependencies/node/bin/node");
    const info = fs.lstatSync(node, { bigint: true });
    expect(text).toContain(
      `"dependencies/node/bin/node":["${bytesDigest("#!node\n").slice(7)}",true,${info.size},${info.mtimeNs},${info.ino},${info.ctimeNs}]`,
    );
    expect(text).toContain(
      '"dependencies/python/share/terminfo/f/freedom":"f100"',
    );
    expect(text).not.toContain("__pycache__");
    expect(fs.readdirSync(path.dirname(home.record)).sort()).toEqual([
      "codex-runtime.json",
      "codex-runtime.lock",
    ]);
  });

  test("a rerun at the pin hashes no file and downloads nothing", async () => {
    const home = makeHome();
    const server = new Server();
    const pin = server.publish("26.1.1");
    await installed_(home, pin, server);
    const downloads = [...server.calls];
    const opened = spyOn(fs, "openSync");
    try {
      await installed_(home, pin, server);
      expect(await inspect(home, pin)).toEqual([]);
      const read = opened.mock.calls.filter(([file]) =>
        String(file).startsWith(home.bundle),
      );
      expect(read).toEqual([]);
    } finally {
      opened.mockRestore();
    }
    expect(server.calls).toEqual(downloads);
  });

  test("an archive or tree other than the pin's installs nothing and leaves no work folder", async () => {
    const other = `does not match its pinned size and sha256 · ${STEPS.reachAddress()}`;
    const tree = `unpacks to another tree than the pin names · ${STEPS.newerRelease()}`;
    const cases: ReadonlyArray<readonly [Partial<RuntimePin>, string]> = [
      [{ archive: `sha256:${"0".repeat(64)}` }, other],
      [{ archiveBytes: 7 }, other],
      [{ archiveBytes: 1 << 20 }, other],
      [{ tree: `sha256:${"0".repeat(64)}` }, tree],
      [{ version: "26.1.2" }, tree],
    ];
    for (const [change, reason] of cases) {
      const home = makeHome();
      const server = new Server();
      const published = server.publish("26.1.1");
      const pin = { ...published, ...change };
      expect(await refused(home, pin, server)).toEqual({
        tag: "CodexRuntimeError",
        message: `${published.url} ${reason}`,
      });
      expect(exists(home.bundle)).toBe(false);
      expect(exists(home.work)).toBe(false);
      expect(only(await inspect(home, pin)).kind).toBe("missing");
    }
  });

  test("a download that fails names its address, and installs once the address answers", async () => {
    const home = makeHome();
    const server = new Server();
    const pin = server.publish("26.1.1");
    class Away extends Server {
      override readonly fetch = () => {
        throw new CodexRuntimeError({
          message: "HTTP Error 503: Service Unavailable",
        });
      };
    }
    expect((await refused(home, pin, new Away())).message).toBe(
      `${pin.url}: HTTP Error 503: Service Unavailable · ${STEPS.reachAddress()}`,
    );
    await installed_(home, pin, server);
    expect(await inspect(home, pin)).toEqual([]);
  });

  test("a bump replaces the tree and leaves one folder, even past a read-only folder", async () => {
    const home = makeHome();
    const server = new Server();
    const old = server.publish("26.1.1");
    await installed_(home, old, server);
    fs.chmodSync(path.join(home.bundle, "dependencies/node/bin"), 0o555);
    const next = server.publish("26.2.1");
    expect(only(await inspect(home, next))).toEqual({
      kind: "changed",
      observed: catalog("26.1.1", true),
      detail: "",
    });
    await installed_(home, next, server);
    expect(runtimeVersion(home)).toBe("26.2.1");
    expect(fs.readdirSync(path.dirname(home.bundle))).toEqual([ROOT]);
    expect(await inspect(home, next)).toEqual([]);
  });

  test("a crash after the swap is finished without a download", async () => {
    const home = makeHome();
    const server = new Server();
    await installed_(home, server.publish("26.1.1"), server);
    const next = server.publish("26.2.1");
    let swapped = false;
    const spy = cutPower((from, to) => {
      swapped ||= from === path.join(home.work, "staged");
      return swapped && to === home.record;
    });
    try {
      expect(await refused(home, next, server)).toEqual({
        tag: "CodexRuntimeError",
        message: "power cut",
      });
    } finally {
      spy.mockRestore();
    }
    expect(runtimeVersion(home)).toBe("26.2.1");
    expect(only(await inspect(home, next)).observed).toEqual(
      catalog("26.2.1", true, "an unfinished install"),
    );
    const downloads = [...server.calls];
    await installed_(home, next, server);
    expect(server.calls).toEqual(downloads);
    expect(exists(home.work)).toBe(false);
    expect(await inspect(home, next)).toEqual([]);
  });

  test("a crash between the renames is finished without a download", async () => {
    const home = makeHome();
    const server = new Server();
    await installed_(home, server.publish("26.1.1"), server);
    fs.chmodSync(path.join(home.bundle, "dependencies/node/bin"), 0o555);
    const next = server.publish("26.2.1");
    const spy = cutPower((from) => from === path.join(home.work, "staged"));
    try {
      expect((await refused(home, next, server)).message).toBe("power cut");
    } finally {
      spy.mockRestore();
    }
    expect(exists(home.bundle)).toBe(false);
    expect(only(await inspect(home, next)).kind).toBe("missing");
    const downloads = [...server.calls];
    await installed_(home, next, server);
    expect(server.calls).toEqual(downloads);
    expect(fs.readdirSync(path.dirname(home.bundle))).toEqual([ROOT]);
    expect(await inspect(home, next)).toEqual([]);
  });

  test("a failed changed-pin retry after an interrupted swap preserves a working runtime", async () => {
    const home = makeHome();
    const server = new Server();
    const v1 = server.publish("26.1.1");
    await installed_(home, v1, server);
    const v2 = server.publish("26.2.1");
    const spy = cutPower((from) => from === path.join(home.work, "staged"));
    try {
      expect((await refused(home, v2, server)).message).toBe("power cut");
    } finally {
      spy.mockRestore();
    }
    expect(exists(home.bundle)).toBe(false);
    const v3 = server.publish("26.3.1");
    const offline = await Effect.runPromise(
      Effect.result(
        installCodexRuntime(v3, home.roots, {
          say: () => {},
          fetch: () => {
            throw Object.assign(new Error("offline"), { code: "ENETDOWN" });
          },
        }).pipe(Effect.provide(ProcessLock.layer)),
      ),
    );
    expect(Result.isFailure(offline)).toBe(true);
    expect(exists(home.bundle)).toBe(true);
    expect(runtimeVersion(home)).toBe("26.1.1");
    expect(exists(path.join(home.work, "staged"))).toBe(true);
  });

  test("cancelling an in-flight install finishes cleanup before releasing the lock", async () => {
    const home = makeHome();
    const lockFile = path.join(
      home.home,
      ".local/state/dotfiles/codex-runtime.lock",
    );
    const [lockTool, ...lockArgs] = onLinux
      ? ["flock", "-n"]
      : ["lockf", "-s", "-k", "-t", "0"];
    const lockFree = () =>
      spawnSync(lockTool, [...lockArgs, lockFile, "true"]).status === 0;
    const started = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    const abort = new AbortController();
    const pin: RuntimePin = {
      version: "26.1.1",
      url: "https://example.invalid/bundle",
      archive: `sha256:${"1".repeat(64)}`,
      archiveBytes: 1,
      tree: `sha256:${"0".repeat(64)}`,
      treeBytes: 1,
      plugins: ["pdf"],
      target: TARGET,
    };
    const run = Effect.runPromiseExit(
      installCodexRuntime(pin, home.roots, {
        say: () => {},
        fetch: async function* () {
          started.resolve();
          await resume.promise;
          yield new Uint8Array([0]);
        },
      }).pipe(Effect.provide(ProcessLock.layer)),
      { signal: abort.signal },
    );
    await started.promise;
    expect(exists(home.work)).toBe(true);
    expect(lockFree()).toBe(false);
    abort.abort();
    await run;
    expect(exists(home.work)).toBe(false);
    expect(lockFree()).toBe(true);
    fs.mkdirSync(home.work, { recursive: true });
    const laterMarker = path.join(home.work, "later-run");
    fs.writeFileSync(laterMarker, "keep");
    resume.resolve();
    await Bun.sleep(50);
    expect(exists(laterMarker)).toBe(true);
  });

  test("a staged copy edited after a crash is not reused, and the archive is downloaded again", async () => {
    const home = makeHome();
    const server = new Server();
    const pin = server.publish("26.1.1");
    const spy = cutPower((from) => from === path.join(home.work, "staged"));
    try {
      await refused(home, pin, server);
    } finally {
      spy.mockRestore();
    }
    write(
      path.join(home.work, "staged/dependencies/node/node_modules/x/index.js"),
      "edited\n",
    );
    await installed_(home, pin, server);
    expect(server.calls).toEqual([pin.url, pin.url]);
    expect(await inspect(home, pin)).toEqual([]);
  });

  test("a bundle edited while the archive downloads is not swapped out", async () => {
    const home = makeHome();
    const server = new Server();
    await installed_(home, server.publish("26.1.1"), server);
    const next = server.publish("26.2.1");
    const file = path.join(
      home.bundle,
      "dependencies/node/node_modules/x/index.js",
    );
    const download = server.fetch;
    const result = await Effect.runPromise(
      Effect.result(
        installCodexRuntime(next, home.roots, {
          fetch: (url) => {
            fs.writeFileSync(unlock(file), "edited meanwhile\n");
            return download(url);
          },
          say: () => {},
        }).pipe(Effect.provide(ProcessLock.layer)),
      ),
    );
    expect(
      Result.isFailure(result) && [result.failure._tag, result.failure.message],
    ).toEqual([
      "ConcurrentEditError",
      `${home.bundle}: changed during the install · ${STEPS.pullAgain()}`,
    ]);
    expect(runtimeVersion(home)).toBe("26.1.1");
    expect(fs.readFileSync(file, "utf8")).toBe("edited meanwhile\n");
  });

  test("a folder this device did not install is refused and left alone", async () => {
    const home = makeHome();
    const server = new Server();
    const pin = server.publish("26.1.1");
    write(
      path.join(home.bundle, "runtime.json"),
      JSON.stringify({ bundleVersion: "26.0.9" }),
    );
    write(path.join(home.bundle, "dependencies/bin/node"), "hand-unpacked");
    const before = snapshot(home.bundle);
    const said = await refused(home, pin, server);
    expect(said).toEqual({
      tag: "ConcurrentEditError",
      message: `${home.bundle}: not installed by this device · ${STEPS.moveAside(home.bundle)}`,
    });
    expect(snapshot(home.bundle)).toEqual(before);
    expect(server.calls).toEqual([]);
    follow(said.message);
    await installed_(home, pin, server);
    expect(await inspect(home, pin)).toEqual([]);
  });

  // On 30 December 2026 a session ran this for its spreadsheet. Its first link leads into the runtime, so the second
  // one was written there, and every pull stopped at that edit.
  test("a command that reaches into the runtime through a link fails and leaves it as it was", async () => {
    const home = makeHome();
    const server = new Server();
    const pin = server.publish("26.1.1");
    await installed_(home, pin, server);
    const before = snapshot(home.bundle);
    const task = path.join(home.home, "task");
    fs.mkdirSync(task);
    const { status, stderr } = spawnSync(
      "sh",
      [
        "-c",
        `mkdir -p node_modules; ln -sfn "$R" node_modules/@oai
[ -e node_modules/@oai/artifact-tool ] || { mkdir -p node_modules/@oai; ln -sfn "$R/@oai/artifact-tool" node_modules/@oai/artifact-tool; }`,
      ],
      {
        cwd: task,
        encoding: "utf8",
        env: {
          PATH: process.env["PATH"],
          LC_ALL: "C",
          R: path.join(home.bundle, "dependencies/node/node_modules"),
        },
      },
    );
    expect(status).not.toBe(0);
    expect(stderr).toContain("Permission denied");
    expect(snapshot(home.bundle)).toEqual(before);
    expect(await inspect(home, pin)).toEqual([]);
  });

  test("everything inside an installed runtime is closed, except where Python keeps its bytecode", async () => {
    const home = makeHome();
    const server = new Server();
    const lib = "dependencies/python/lib";
    const pin = server.publish("26.1.1", [
      ...bundleMembers("26.1.1"),
      { name: `${ROOT}/${lib}/m.py`, kind: "file", value: "" },
      { name: `${ROOT}/${lib}/pkg/n.py`, kind: "file", value: "" },
    ]);
    await installed_(home, pin, server);
    expect(open(home.bundle)).toEqual([]);
    for (const folder of [lib, `${lib}/pkg`]) {
      fs.writeFileSync(
        path.join(home.bundle, folder, "__pycache__/new.pyc"),
        "bytecode",
      );
    }
    expect(
      exists(path.join(home.bundle, "dependencies/node/bin/__pycache__")),
    ).toBe(false);
    expect(await inspect(home, pin)).toEqual([]);
  });

  test("a closed folder that lacks its bytecode folder gets one and is closed again", async () => {
    const home = makeHome();
    const server = new Server();
    const lib = "dependencies/python/lib/pkg";
    const pin = server.publish("26.1.1", [
      ...bundleMembers("26.1.1"),
      { name: `${ROOT}/${lib}/n.py`, kind: "file", value: "" },
    ]);
    await installed_(home, pin, server);
    const cache = path.join(home.bundle, lib, "__pycache__");
    unlock(cache);
    fs.rmdirSync(cache);
    close(home.bundle);
    await installed_(home, pin, server);
    expect(exists(cache)).toBe(true);
    expect(open(home.bundle)).toEqual([]);
    expect(await inspect(home, pin)).toEqual([]);
  });

  test("a runtime that an older release left open is reported and closed without a download", async () => {
    const home = makeHome();
    const server = new Server();
    const lib = "dependencies/python/lib/pkg";
    const pin = server.publish("26.1.1", [
      ...bundleMembers("26.1.1"),
      { name: `${ROOT}/${lib}/n.py`, kind: "file", value: "" },
    ]);
    await installed_(home, pin, server);
    reopen(home.bundle);
    fs.rmdirSync(path.join(home.bundle, lib, "__pycache__"));
    writeReceipt(home, recordCopy(home.bundle, "26.1.1"));
    expect(only(await inspect(home, pin))).toEqual({
      kind: "changed",
      observed: catalog("26.1.1", true, "not write-protected"),
      detail: "",
    });
    await installed_(home, pin, server);
    expect(server.calls).toEqual([pin.url]);
    expect(open(home.bundle)).toEqual([]);
    expect(exists(path.join(home.bundle, lib, "__pycache__"))).toBe(true);
    expect(await inspect(home, pin)).toEqual([]);
  });

  test.each(["dependencies", "dependencies/node/node_modules/x/index.js"])(
    "a single open path, %s, is reported, for the group too",
    async (relative) => {
      const home = makeHome();
      const server = new Server();
      const pin = server.publish("26.1.1");
      await installed_(home, pin, server);
      const target = path.join(home.bundle, relative);
      fs.chmodSync(target, fs.statSync(target).mode | 0o020);
      expect(only(await inspect(home, pin)).kind).toBe("changed");
      await installed_(home, pin, server);
      expect(open(home.bundle)).toEqual([]);
      expect(await inspect(home, pin)).toEqual([]);
    },
  );

  test("closing an open runtime that stops halfway is finished by the next pull", async () => {
    const home = makeHome();
    const server = new Server();
    const pin = server.publish("26.1.1");
    await installed_(home, pin, server);
    reopen(home.bundle);
    writeReceipt(home, recordCopy(home.bundle, "26.1.1"));
    const chmod = fs.chmodSync;
    let left = 5;
    const spy = spyOn(fs, "chmodSync").mockImplementation((target, mode) => {
      if (String(target).startsWith(home.bundle) && (left -= 1) < 0) {
        throw Object.assign(new Error("power cut"), { code: "EIO", errno: -5 });
      }
      chmod(target, mode);
    });
    try {
      expect((await refused(home, pin, server)).message).toBe("power cut");
    } finally {
      spy.mockRestore();
    }
    expect(open(home.bundle).length).toBeGreaterThan(0);
    expect(only(await inspect(home, pin)).kind).toBe("changed");
    await installed_(home, pin, server);
    expect(server.calls).toEqual([pin.url]);
    expect(open(home.bundle)).toEqual([]);
    expect(await inspect(home, pin)).toEqual([]);
  });

  test("a runtime edited while it is being closed is not recorded", async () => {
    const home = makeHome();
    const server = new Server();
    const pin = server.publish("26.1.1");
    await installed_(home, pin, server);
    reopen(home.bundle);
    writeReceipt(home, recordCopy(home.bundle, "26.1.1"));
    const recorded = fs.readFileSync(home.record, "utf8");
    const file = path.join(
      home.bundle,
      "dependencies/node/node_modules/x/index.js",
    );
    const chmod = fs.chmodSync;
    const spy = spyOn(fs, "chmodSync").mockImplementation((target, mode) => {
      if (target === file) {
        fs.writeFileSync(file, "edited meanwhile\n");
      }
      chmod(target, mode);
    });
    try {
      expect(await refused(home, pin, server)).toEqual({
        tag: "ConcurrentEditError",
        message: `${home.bundle}: changed during the install · ${STEPS.pullAgain()}`,
      });
    } finally {
      spy.mockRestore();
    }
    expect(fs.readFileSync(home.record, "utf8")).toBe(recorded);
    expect(only(await inspect(home, pin)).kind).toBe("local-edit");
  });

  test("a staged copy that an older release left open is closed before it is swapped in", async () => {
    const home = makeHome();
    const server = new Server();
    const pin = server.publish("26.1.1");
    const spy = cutPower((from) => from === path.join(home.work, "staged"));
    try {
      await refused(home, pin, server);
    } finally {
      spy.mockRestore();
    }
    const staged = path.join(home.work, "staged");
    reopen(staged);
    writeReceipt(home, null, recordCopy(staged, "26.1.1"));
    await installed_(home, pin, server);
    expect(server.calls).toEqual([pin.url]);
    expect(open(home.bundle)).toEqual([]);
    expect(await inspect(home, pin)).toEqual([]);
  });

  test("a link in place of the staged copy is refused, and the folder it leads to keeps its permissions", async () => {
    const home = makeHome();
    const server = new Server();
    const pin = server.publish("26.1.1");
    const spy = cutPower((from) => from === path.join(home.work, "staged"));
    try {
      await refused(home, pin, server);
    } finally {
      spy.mockRestore();
    }
    const staged = path.join(home.work, "staged");
    const elsewhere = path.join(home.home, "elsewhere");
    reopen(staged);
    fs.renameSync(staged, elsewhere);
    fs.symlinkSync(elsewhere, staged);
    writeReceipt(home, null, recordCopy(elsewhere, "26.1.1"));
    const before = open(elsewhere);
    const error = await refused(home, pin, server);
    expect(error.message).toContain("symbolic link");
    expect(open(elsewhere)).toEqual(before);
    expect(exists(home.bundle)).toBe(false);
  });

  test("a receiptless copy of the pin is adopted without a download", async () => {
    const home = makeHome();
    const server = new Server();
    const pin = server.publish("26.1.1");
    await installed_(home, pin, server);
    fs.rmSync(home.record);
    expect(only(await inspect(home, pin)).observed).toEqual(
      catalog("26.1.1", true, "not recorded by this device"),
    );
    await installed_(home, pin, server);
    expect(server.calls).toEqual([pin.url]);
    expect(await inspect(home, pin)).toEqual([]);
  });

  test("an edited file, even one that keeps its size and mtime, is refused; new bytecode is not", async () => {
    const home = makeHome();
    const server = new Server();
    const pin = server.publish("26.1.1");
    await installed_(home, pin, server);
    write(
      path.join(
        home.bundle,
        "plugins/openai-primary-runtime/plugins/pdf/__pycache__/x.pyc",
      ),
      "b",
    );
    const file = path.join(
      home.bundle,
      "dependencies/node/node_modules/x/index.js",
    );
    // A whole-second mtime, so that the edit below can put it back exactly; install records the new stamp.
    fs.utimesSync(file, 1_700_000_000, 1_700_000_000);
    await installed_(home, pin, server);
    const before = fs.lstatSync(file, { bigint: true });
    fs.writeFileSync(unlock(file), "module.exports = 2\n");
    fs.utimesSync(file, 1_700_000_000, 1_700_000_000);
    const after = fs.lstatSync(file, { bigint: true });
    expect([after.size, after.mtimeNs, after.ino]).toEqual([
      before.size,
      before.mtimeNs,
      before.ino,
    ]);
    const said = await refused(home, pin, server);
    expect(said).toEqual({
      tag: "ConcurrentEditError",
      message: `${home.bundle}: edited: 1 changed (dependencies/node/node_modules/x/index.js) · ${STEPS.moveAside(home.bundle)}`,
    });
    expect(fs.readFileSync(file, "utf8")).toBe("module.exports = 2\n");
    expect(only(await inspect(home, pin)).observed).toEqual(
      catalog(
        "26.1.1",
        true,
        `edited: 1 changed (dependencies/node/node_modules/x/index.js) · ${STEPS.moveAside(home.bundle)}`,
      ),
    );
    follow(said.message);
    await installed_(home, pin, server);
    expect(await inspect(home, pin)).toEqual([]);
  });

  test("a linked bundle or runtimes folder is refused and nothing is written through it", async () => {
    for (const linked of [
      ".cache/codex-runtimes",
      `.cache/codex-runtimes/${ROOT}`,
    ]) {
      const home = makeHome();
      const server = new Server();
      const pin = server.publish("26.1.1");
      const elsewhere = path.join(home.home, "elsewhere");
      fs.mkdirSync(elsewhere);
      const target = path.join(home.home, linked);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.symlinkSync(elsewhere, target);
      const said = await refused(home, pin, server);
      expect(said).toEqual({
        tag: "ConcurrentEditError",
        message: `${home.bundle}: {home}/${linked} is a link · ${STEPS.moveAside(path.join(home.home, linked))}`,
      });
      expect(fs.readdirSync(elsewhere)).toEqual([]);
      follow(said.message);
      await installed_(home, pin, server);
      expect(await inspect(home, pin)).toEqual([]);
    }
  });

  test("unsafe members are refused with Python's reasons, and nothing is swapped in", async () => {
    const cases: ReadonlyArray<readonly [Member, (home: Home) => string]> = [
      [
        {
          name: `${ROOT}/dependencies/passwd`,
          kind: "link",
          value: "/etc/passwd",
        },
        () =>
          `${ROOT}/dependencies/passwd: 'dependencies/passwd' is a link to an absolute path`,
      ],
      [
        {
          name: `${ROOT}/dependencies/up`,
          kind: "link",
          value: "../../outside",
        },
        (home) =>
          `${ROOT}/dependencies/up: 'dependencies/up' would link to '${home.work}/outside', which is outside the destination`,
      ],
      [
        { name: `${ROOT}/../outside`, kind: "file", value: "escaped" },
        (home) =>
          `${ROOT}/../outside: '../outside' would be extracted to '${home.work}/outside', which is outside the destination`,
      ],
      [
        { name: "other/x", kind: "file", value: "stray" },
        () => `other/x is outside ${ROOT}/`,
      ],
      [
        { name: `${ROOT}/dependencies/hard`, kind: "hard", value: "other/x" },
        () => `${ROOT}/dependencies/hard links to other/x, outside ${ROOT}/`,
      ],
      [
        { name: `${ROOT}/dependencies/pipe`, kind: "fifo", value: "" },
        () => `${ROOT}/dependencies/pipe is not a file, folder or link`,
      ],
      [
        { name: `${ROOT}/runtime.json`, kind: "file", value: "{}" },
        () => "runtime.json appears twice in the archive",
      ],
      [
        { name: `${ROOT}/.`, kind: "link", value: "dependencies" },
        (home) =>
          `${ROOT}/.: '.' would be extracted to '${path.join(home.work, "staged")}', which is outside the destination`,
      ],
    ];
    for (const [member, reason] of cases) {
      const home = makeHome();
      const server = new Server();
      const pin = server.archive("26.1.1", [
        ...bundleMembers("26.1.1"),
        member,
      ]);
      expect(await refused(home, pin, server)).toEqual({
        tag: "CodexRuntimeError",
        message: reason(home),
      });
      expect(exists(home.bundle)).toBe(false);
      expect(exists(home.work)).toBe(false);
    }
  });

  test("a damaged archive is refused with tarfile's reason, and nothing is swapped in", async () => {
    const file = `${ROOT}/runtime.json`;
    const header = tarHeader(file, "0", 1000, 0o644, "");
    const flipped = Uint8Array.from(header);
    flipped[0] = 0x21;
    const noRecord = Buffer.from("not a record");
    const cases: ReadonlyArray<readonly [Uint8Array, string]> = [
      [Buffer.from("not xz"), "invalid compressed data"],
      [compress([]), "empty file"],
      [compress([header.subarray(0, 100)]), "truncated header"],
      [compress([flipped]), "bad checksum"],
      [
        compress([
          tarHeader("pax", "x", noRecord.length, 0o644, ""),
          padded(noRecord),
        ]),
        "invalid header",
      ],
      // The member that a long name belongs to is cut off.
      [
        compress([
          tarHeader("long", "L", file.length, 0o644, ""),
          padded(Buffer.from(file)),
          header.subarray(0, 100),
        ]),
        "truncated header",
      ],
      [compress([header, new Uint8Array(100)]), "unexpected end of data"],
    ];
    for (const [data, reason] of cases) {
      const home = makeHome();
      const server = new Server();
      const pin = server.bytes("26.1.1", data);
      expect(await refused(home, pin, server)).toEqual({
        tag: "CodexRuntimeError",
        message: `archive.tar.xz: ${reason}`,
      });
      expect(exists(home.bundle)).toBe(false);
      expect(exists(home.work)).toBe(false);
    }
  });

  test("too little free space stops before any download", async () => {
    const home = makeHome();
    const server = new Server();
    const pin = { ...server.publish("26.1.1"), treeBytes: 4e15 };
    const { tag, message } = await refused(home, pin, server);
    expect(tag).toBe("CodexRuntimeError");
    expect(message).toMatch(
      new RegExp(
        `^${path.dirname(home.bundle)} has \\d+\\.\\d MB free, and installing runtime 26\\.1\\.1 needs 5000000000\\.\\d MB$`,
        "u",
      ),
    );
    expect(server.calls).toEqual([]);
    expect(exists(home.work)).toBe(false);
  });

  test("a PATH without xz stops before any download, and names xz", async () => {
    const home = makeHome();
    const server = new Server();
    const pin = server.publish("26.1.1");
    const previous = process.env["PATH"];
    process.env["PATH"] = home.home;
    try {
      const { tag, message } = await refused(home, pin, server);
      expect(tag).toBe("CodexRuntimeError");
      expect(message).toStartWith(
        "xz, which unpacks the runtime, is not on PATH",
      );
    } finally {
      process.env["PATH"] = previous;
    }
    expect(server.calls).toEqual([]);
    expect(exists(home.work)).toBe(false);
  });

  // What OpenAI's desktop app does when its server names another version: it moves the folder away and puts its
  // own there, older or newer. A pull that answered with a reinstall would start a loop between the two.
  test.each(["25.9.9", "26.9.9"])(
    "the desktop app's own runtime %s is reported and left alone, and moving it aside lets the pull install again",
    async (theirs) => {
      const home = makeHome();
      const server = new Server();
      const pin = server.publish("26.1.1");
      await installed_(home, pin, server);
      removeTempDir(home.bundle);
      unpack(home.bundle, theirs);
      const before = snapshot(home.bundle);
      const reason = `edited: runtime.json names ${theirs}`;
      server.calls.length = 0;

      expect(only(await inspect(home, pin))).toEqual({
        kind: "local-edit",
        observed: catalog(
          theirs,
          true,
          `${reason} · ${STEPS.moveAside(home.bundle)}`,
        ),
        detail: "",
      });
      for (let pull = 0; pull < 2; pull += 1) {
        const { tag, message } = await refused(home, pin, server);
        expect(tag).toBe("ConcurrentEditError");
        expect(message).toContain(reason);
      }
      expect(snapshot(home.bundle)).toEqual(before);
      expect(server.calls).toEqual([]);

      fs.renameSync(home.bundle, `${home.bundle}.aside`);
      await installed_(home, pin, server);
      expect(await inspect(home, pin)).toEqual([]);
      expect(server.calls).toEqual([pin.url]);
    },
  );

  test("the default download sends the User-Agent the host requires", async () => {
    const server = new Server();
    const pin = server.publish("26.1.1");
    const data = server.files.get(pin.url) ?? new Uint8Array(0);
    const agents: Array<string | null> = [];
    const host = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch(request) {
        agents.push(request.headers.get("user-agent"));
        if (request.headers.get("user-agent") !== "dotfiles-codex-runtime") {
          return new Response("forbidden", { status: 403 });
        }
        return new URL(request.url).pathname === "/runtime.tar.xz"
          ? new Response(new Uint8Array(data))
          : new Response("missing", { status: 404, statusText: "Not Found" });
      },
    });
    try {
      const base = `http://127.0.0.1:${String(host.port)}`;
      const run = (url: string, home: Home) =>
        Effect.runPromise(
          Effect.result(
            installCodexRuntime({ ...pin, url }, home.roots, {
              say: () => {},
            }).pipe(Effect.provide(ProcessLock.layer)),
          ),
        );
      const home = makeHome();
      expect((await run(`${base}/runtime.tar.xz`, home))._tag).toBe("Success");
      expect(await inspect(home, pin)).toEqual([]);
      const absent = `${base}/absent.tar.xz`;
      const missing = await run(absent, makeHome());
      expect(Result.isFailure(missing) && missing.failure.message).toBe(
        `${absent}: HTTP Error 404: Not Found · ${STEPS.reachAddress()}`,
      );
      expect(agents).toEqual([
        "dotfiles-codex-runtime",
        "dotfiles-codex-runtime",
      ]);
    } finally {
      await host.stop(true);
    }
  });

  test("another run holding the lock stops the install before it reads anything", async () => {
    const home = makeHome();
    const server = new Server();
    const pin = server.publish("26.1.1");
    const lock = path.join(path.dirname(home.record), "codex-runtime.lock");
    const result = await Effect.runPromise(
      Effect.result(
        Effect.gen(function* () {
          const locks = yield* ProcessLock;
          return yield* locks.withLock(
            lock,
            installCodexRuntime(pin, home.roots, {
              fetch: server.fetch,
              say: () => {},
            }),
          );
        }).pipe(Effect.provide(ProcessLock.layer)),
      ),
    );
    expect(Result.isFailure(result) && result.failure._tag).toBe(
      "LockHeldError",
    );
    expect(server.calls).toEqual([]);
    expect(exists(home.bundle)).toBe(false);
  });

  test.skipIf(!onLinux)(
    "an archive GNU tar wrote, with long names and hard links, unpacks to the folder it was made from",
    async () => {
      for (const format of ["gnu", "pax"]) {
        const source = fs.mkdtempSync(
          path.join(os.tmpdir(), "codex-runtime-source-"),
        );
        homes.push(source);
        const tree = path.join(source, ROOT);
        write(
          path.join(tree, "runtime.json"),
          JSON.stringify({ bundleVersion: "26.1.1" }),
        );
        const deep = path.join(
          tree,
          "dependencies",
          "a".repeat(60),
          "b".repeat(60),
          "c".repeat(60),
        );
        write(path.join(deep, "module.js"), "deep\n", 0o755);
        fs.linkSync(
          path.join(deep, "module.js"),
          path.join(tree, "dependencies/hard.js"),
        );
        fs.symlinkSync(
          path.relative(
            path.join(tree, "dependencies"),
            path.join(deep, "module.js"),
          ),
          path.join(tree, "dependencies/soft.js"),
        );
        const archive = path.join(source, "archive.tar.xz");
        const made = Bun.spawnSync([
          "tar",
          `--format=${format}`,
          "-cJf",
          archive,
          "-C",
          source,
          ROOT,
        ]);
        expect(made.exitCode).toBe(0);
        const data = fs.readFileSync(archive);
        const server = new Server();
        const url = archiveUrl(TARGET, "26.1.1");
        server.files.set(url, data);
        const pin = {
          ...pinAt("26.1.1", recordCopy(tree, "26.1.1").tree),
          url,
          archive: bytesDigest(data),
          archiveBytes: data.length,
        };
        const home = makeHome();
        await installed_(home, pin, server);
        expect(await inspect(home, pin)).toEqual([]);
      }
    },
  );

  test("refuses a symlinked staged root without changing target permissions", async () => {
    const home = makeHome();
    const server = new Server();
    const pin = server.publish("26.1.1");
    const targetDir = path.join(home.roots.home, "protected-target");
    fs.mkdirSync(targetDir, { recursive: true });
    fs.chmodSync(targetDir, 0o500);
    try {
      fs.mkdirSync(home.work, { recursive: true });
      const staged = path.join(home.work, "staged");
      fs.symlinkSync(targetDir, staged);
      const error = await refused(home, pin, server);
      expect(error.tag).toBe("CodexRuntimeError");
      expect(error.message).toContain("symbolic link");
      expect(fs.lstatSync(staged).isSymbolicLink()).toBe(true);
      expect(fs.statSync(targetDir).mode & 0o777).toBe(0o500);
    } finally {
      fs.chmodSync(targetDir, 0o700);
    }
  });

  test("closes the archive file descriptor if a synchronous byte-source callback throws", async () => {
    const home = makeHome();
    const server = new Server();
    const pin = server.publish("26.1.1");
    const openFds = new Set<number>();
    const realOpen = fs.openSync;
    const realClose = fs.closeSync;
    const openSpy = spyOn(fs, "openSync").mockImplementation(
      (target, flags, mode) => {
        const fd = realOpen(target, flags, mode);
        if (String(target).endsWith("archive.tar.xz")) {
          openFds.add(fd);
        }
        return fd;
      },
    );
    const closeSpy = spyOn(fs, "closeSync").mockImplementation((fd) => {
      openFds.delete(fd);
      return realClose(fd);
    });
    try {
      const result = await Effect.runPromise(
        Effect.result(
          installCodexRuntime(pin, home.roots, {
            fetch: () => {
              throw new CodexRuntimeError({ message: "sync fetch boom" });
            },
            say: () => {},
          }).pipe(Effect.provide(ProcessLock.layer)),
        ),
      );
      expect(Result.isFailure(result)).toBe(true);
      expect([...openFds]).toEqual([]);
    } finally {
      closeSpy.mockRestore();
      openSpy.mockRestore();
    }
  });
});

test("install refuses another computer's pin before it touches anything", async () => {
  const home = makeHome();
  const server = new Server();
  const pin = { ...pinAt("26.1.1", OTHER_TREE), target: OTHER_TARGET };
  const result = await install(home, pin, server);
  expect(Result.isFailure(result) && result.failure.message).toBe(
    `the pinned Codex runtime is built for ${OTHER_TARGET}, and this is ${process.platform} on ${os.machine()}`,
  );
  expect(server.calls).toEqual([]);
  expect(fs.readdirSync(home.home)).toEqual([]);
});

// ---------------------------------------------------------------------------------------------------------------------
// Verify, isLinkedWorktree, and review

const TEST_GIT = [
  "git",
  "-c",
  "user.name=Runtime Test",
  "-c",
  "user.email=runtime-test@example.invalid",
  "-c",
  "commit.gpgsign=false",
  "-c",
  "maintenance.auto=false",
];

interface ReviewFixture {
  readonly base: string;
  readonly checkout: string;
  readonly setup: Roots;
  readonly server: Server;
  /** Puts this version of the named targets, by default all of them, on the server. */
  readonly publishLatest: (version: string, options?: PublishOptions) => void;
  readonly downloads: () => ReadonlyArray<string>;
}

interface PublishOptions {
  readonly targets?: ReadonlyArray<RuntimeTarget>;
  readonly plugins?: ReadonlyArray<string>;
  readonly pluginVersion?: string;
  /** What the bundle itself says that it is built for, when that isn't the target. */
  readonly bundleTarget?: {
    readonly targetPlatform?: string;
    readonly targetArch?: string;
  };
  readonly extra?: ReadonlyArray<Member>;
}

const LATEST_URLS = RUNTIME_TARGETS.map(latestRuntimeUrl);

function makeReviewFixture(): ReviewFixture {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "codex-runtime-review-"));
  homes.push(base);
  const checkout = path.join(base, "checkout");
  const publicRepo = path.join(base, "public");
  const publicRoot = path.join(publicRepo, "setup");
  const privateRoot = path.join(base, "private", "setup");
  const run = (args: ReadonlyArray<string>) => {
    const res = spawnSync(
      TEST_GIT[0] ?? "git",
      [...TEST_GIT.slice(1), ...args],
      {
        env: {
          ...process.env,
          GIT_CONFIG_NOSYSTEM: "1",
          GIT_CONFIG_GLOBAL: "/dev/null",
        },
      },
    );
    if (res.status !== 0) {
      throw new Error(
        `git ${args.join(" ")} failed: ${res.stderr.toString("utf8")}`,
      );
    }
  };
  run(["init", "-q", checkout]);
  run(["-C", checkout, "commit", "-q", "--allow-empty", "-m", "Fixture"]);
  run(["-C", checkout, "worktree", "add", "-q", "--detach", publicRepo]);
  write(path.join(publicRoot, "setup.toml"), "schema = 1\npublic = true\n");
  fs.mkdirSync(privateRoot, { recursive: true });
  const server = new Server();
  const publishTarget = (
    target: RuntimeTarget,
    version: string,
    options?: PublishOptions,
  ) => {
    const { os: targetPlatform, arch: targetArch } = RUNTIME_DEVICES[target];
    const plugins = options?.plugins ?? ["documents", "pdf"];
    const members = bundleMembers(version, plugins).map((member) => {
      if (
        options?.pluginVersion !== undefined &&
        member.name.endsWith("/.codex-plugin/plugin.json")
      ) {
        const parsed: unknown = JSON.parse(member.value);
        const pluginName =
          typeof parsed === "object" &&
          parsed !== null &&
          "name" in parsed &&
          typeof parsed.name === "string"
            ? parsed.name
            : "";
        return {
          ...member,
          value: JSON.stringify({
            name: pluginName,
            version: options.pluginVersion,
          }),
        };
      }
      if (member.name === `${ROOT}/runtime.json`) {
        return {
          ...member,
          value: JSON.stringify({
            bundleVersion: version,
            targetPlatform,
            targetArch,
            nodeVersion: "v24.0.0",
            pythonVersion: "3.12.14",
            libreOfficeVersion: "25.2-headless",
            ...options?.bundleTarget,
          }),
        };
      }
      return member;
    });
    const data = pack([...members, ...(options?.extra ?? [])]);
    const url = archiveUrl(target, version);
    server.files.set(url, data);
    server.files.set(
      latestRuntimeUrl(target),
      Buffer.from(
        JSON.stringify({
          archiveUrl: url,
          archiveSha256: bytesDigest(data).slice(7),
          archiveSizeBytes: data.length,
          bundleVersion: version,
          format: "tar.xz",
          runtimeRootDirectoryName: ROOT,
          targetArch,
          targetPlatform,
        }),
        "utf8",
      ),
    );
  };
  const publishLatest = (version: string, options?: PublishOptions) => {
    for (const target of options?.targets ?? RUNTIME_TARGETS) {
      publishTarget(target, version, options);
    }
  };
  return {
    base,
    checkout,
    setup: { publicRoot, privateRoot },
    server,
    publishLatest,
    downloads: () => server.calls.filter((url) => !LATEST_URLS.includes(url)),
  };
}

function makeFakeGit(
  dir: string,
  name: string,
  stdout: Buffer,
  status: number,
  stderr: Buffer = Buffer.alloc(0),
): ReadonlyArray<string> {
  const script = path.join(dir, name);
  const outHex = stdout.toString("hex");
  const errHex = stderr.toString("hex");
  write(
    script,
    `process.stdout.write(Buffer.from(${JSON.stringify(outHex)}, "hex"));\n` +
      `process.stderr.write(Buffer.from(${JSON.stringify(errHex)}, "hex"));\n` +
      `process.exit(${status});\n`,
  );
  return [process.execPath, script];
}

describe("verifyCodexRuntime", () => {
  test("returns 2 when the bundle is absent or behind a symlink", async () => {
    const home = makeHome();
    const pin = pinAt("26.1.1", PYTHON_TREE_26_1_1);
    const absentLines: Array<string> = [];
    expect(
      await Effect.runPromise(
        verifyCodexRuntime(pin, home.roots, {
          say: (line) => absentLines.push(line),
        }),
      ),
    ).toBe(2);
    expect(absentLines[0]).toContain("absent");

    const elsewhere = path.join(home.home, "elsewhere");
    fs.mkdirSync(elsewhere, { recursive: true });
    fs.mkdirSync(path.dirname(home.bundle), { recursive: true });
    fs.symlinkSync(elsewhere, home.bundle);
    const linkLines: Array<string> = [];
    expect(
      await Effect.runPromise(
        verifyCodexRuntime(pin, home.roots, {
          say: (line) => linkLines.push(line),
        }),
      ),
    ).toBe(2);
    expect(linkLines[0]).toContain("is a link");
  });

  test.skipIf(!hasRuntime)(
    "returns 0 when matching and 2 with differing paths when edited",
    async () => {
      const home = makeHome();
      const server = new Server();
      const pin = server.publish("26.1.1");
      await installed_(home, pin, server);

      const okLines: Array<string> = [];
      expect(
        await Effect.runPromise(
          verifyCodexRuntime(pin, home.roots, {
            say: (line) => okLines.push(line),
          }),
        ),
      ).toBe(0);
      expect(okLines[0]).toContain("matches the pin");

      // Edit a file while preserving mtime — verify re-hashes all files regardless of stamps
      const target = path.join(
        home.bundle,
        "dependencies/node/node_modules/x/index.js",
      );
      const before = fs.statSync(target);
      fs.writeFileSync(unlock(target), "module.exports = 2\n");
      fs.utimesSync(target, before.atime, before.mtime);

      const diffLines: Array<string> = [];
      expect(
        await Effect.runPromise(
          verifyCodexRuntime(pin, home.roots, {
            say: (line) => diffLines.push(line),
          }),
        ),
      ).toBe(2);
      expect(diffLines[0]).toContain("1 paths differ from the pin 26.1.1");
      expect(diffLines[1]).toBe("  dependencies/node/node_modules/x/index.js");

      // Without a receipt, still returns 2 and notes no record
      fs.rmSync(home.record);
      const noRecordLines: Array<string> = [];
      expect(
        await Effect.runPromise(
          verifyCodexRuntime(pin, home.roots, {
            say: (line) => noRecordLines.push(line),
          }),
        ),
      ).toBe(2);
      expect(noRecordLines[0]).toContain(
        "this device has no record of its files",
      );

      // Unreadable receipt fails with CodexRuntimeError
      write(home.record, "{not json");
      const errResult = await Effect.runPromise(
        Effect.result(verifyCodexRuntime(pin, home.roots, { say: () => {} })),
      );
      expect(Result.isFailure(errResult)).toBe(true);
    },
  );
});

describe("isLinkedWorktree", () => {
  test("keeps its boolean contract with CRLF byte output and invalid UTF-8 stderr", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "codex-wt-"));
    homes.push(dir);
    const common = path.join(dir, ".git");
    const own = path.join(common, "worktrees", "release");
    const badStderr = Buffer.from([
      ...Buffer.from("fatal: caf"),
      0xe9,
      ...Buffer.from("\r\nhint\r\n"),
    ]);

    const linkedGit = makeFakeGit(
      dir,
      "git-linked.js",
      Buffer.from(`${own}\r\n${common}\r`),
      0,
      badStderr,
    );
    expect(isLinkedWorktree(dir, linkedGit)).toBe(true);

    const mainGit = makeFakeGit(
      dir,
      "git-main.js",
      Buffer.from(`${common}\r\n${common}\r\n`),
      0,
      badStderr,
    );
    expect(isLinkedWorktree(dir, mainGit)).toBe(false);

    const failGit = makeFakeGit(
      dir,
      "git-fail.js",
      Buffer.from([0x62, 0x61, 0x64, 0x20, 0xff]),
      128,
      badStderr,
    );
    expect(isLinkedWorktree(dir, failGit)).toBe(false);

    const badUtf8Git = makeFakeGit(
      dir,
      "git-utf8.js",
      Buffer.from([0x62, 0x61, 0x64, 0x20, 0xff]),
      0,
    );
    expect(() => isLinkedWorktree(dir, badUtf8Git)).toThrow("not UTF-8");

    const oneLineGit = makeFakeGit(
      dir,
      "git-one.js",
      Buffer.from("one path\r\n"),
      0,
    );
    expect(() => isLinkedWorktree(dir, oneLineGit)).toThrow(
      "not enough values to unpack",
    );
  });
});

describe("reviewCodexRuntime", () => {
  test.skipIf(!hasRuntime)(
    "pins the archive, reports status without --write, and returns 0 when unchanged",
    async () => {
      const fixture = makeReviewFixture();
      fixture.publishLatest("26.1.1");
      const said: Array<string> = [];
      const code = await Effect.runPromise(
        reviewCodexRuntime(fixture.setup, {
          write: true,
          fetch: fixture.server.fetch,
          say: (line) => said.push(line),
          platform: "linux",
        }),
      );
      expect(code).toBe(1);
      const pinPath = path.join(fixture.setup.publicRoot, RUNTIME_PIN_FILE);
      const errors: Array<string> = [];
      const pins = readRuntimePins(pinPath, errors);
      expect(errors).toEqual([]);
      const archives = RUNTIME_TARGETS.map((target) => {
        const url = archiveUrl(target, "26.1.1");
        const data = fixture.server.files.get(url) ?? new Uint8Array(0);
        return {
          target,
          version: "26.1.1",
          url,
          archive: bytesDigest(data),
          archiveBytes: data.length,
          plugins: ["documents", "pdf"],
        };
      });
      expect(pins).toMatchObject(archives);
      expect(fixture.downloads()).toEqual(archives.map(({ url }) => url));
      const pin = pins?.find(({ target }) => target === TARGET);
      if (pin === undefined) {
        throw new Error("expected pin to be written");
      }

      // Installing and verifying the pin derived by review succeeds
      const home = makeHome();
      await installed_(home, pin, fixture.server);
      expect(
        await Effect.runPromise(
          verifyCodexRuntime(pin, home.roots, { say: () => {} }),
        ),
      ).toBe(0);

      // Re-running review --write with same upstream returns 0
      const rerunLines: Array<string> = [];
      expect(
        await Effect.runPromise(
          reviewCodexRuntime(fixture.setup, {
            write: true,
            fetch: fixture.server.fetch,
            say: (line) => rerunLines.push(line),
            platform: "linux",
          }),
        ),
      ).toBe(0);
      expect(rerunLines.at(-1)).toContain("already holds this pin");

      // review without --write reports 0 when current, 1 when upstream moved, without downloading
      const before = fs.readFileSync(pinPath);
      fixture.server.calls.length = 0;
      expect(
        await Effect.runPromise(
          reviewCodexRuntime(fixture.setup, {
            write: false,
            fetch: fixture.server.fetch,
            say: () => {},
          }),
        ),
      ).toBe(0);
      fixture.publishLatest("26.2.1");
      expect(
        await Effect.runPromise(
          reviewCodexRuntime(fixture.setup, {
            write: false,
            fetch: fixture.server.fetch,
            say: () => {},
          }),
        ),
      ).toBe(1);
      expect(fs.readFileSync(pinPath).equals(before)).toBe(true);
      expect(fixture.server.calls).toEqual([...LATEST_URLS, ...LATEST_URLS]);
    },
  );

  test.skipIf(!hasRuntime).each(RUNTIME_TARGETS)(
    "a version that only %s has waits, and moves both pins once the other has it",
    async (ahead) => {
      const fixture = makeReviewFixture();
      const review = (write: boolean, said: Array<string> = []) =>
        Effect.runPromise(
          reviewCodexRuntime(fixture.setup, {
            write,
            fetch: fixture.server.fetch,
            say: (line) => said.push(line),
            platform: "linux",
          }),
        );
      const pinPath = path.join(fixture.setup.publicRoot, RUNTIME_PIN_FILE);
      fixture.publishLatest("26.1.1");
      expect(await review(true)).toBe(1);
      const before = fs.readFileSync(pinPath, "utf8");

      fixture.publishLatest("26.2.1", { targets: [ahead] });
      fixture.server.calls.length = 0;
      for (const write of [false, true]) {
        const said: Array<string> = [];
        expect(await review(write, said)).toBe(0);
        expect(said.at(-1)).toContain("they wait until it is the same");
      }
      expect(fixture.downloads()).toEqual([]);
      expect(fs.readFileSync(pinPath, "utf8")).toBe(before);

      fixture.publishLatest("26.2.1");
      expect(await review(true)).toBe(1);
      expect(
        readRuntimePins(pinPath, [])?.map(({ target, version }) => [
          target,
          version,
        ]),
      ).toEqual(RUNTIME_TARGETS.map((target) => [target, "26.2.1"]));
    },
  );

  test.skipIf(!hasRuntime)(
    "a new archive of the same version for one target counts as moved",
    async () => {
      const fixture = makeReviewFixture();
      const review = (write: boolean) =>
        Effect.runPromise(
          reviewCodexRuntime(fixture.setup, {
            write,
            fetch: fixture.server.fetch,
            say: () => {},
            platform: "linux",
          }),
        );
      fixture.publishLatest("26.1.1");
      expect(await review(true)).toBe(1);
      const extra: ReadonlyArray<Member> = [
        { name: `${ROOT}/dependencies/new`, kind: "file", value: "new\n" },
      ];
      for (const target of RUNTIME_TARGETS) {
        fixture.publishLatest("26.1.1", { targets: [target], extra });
        expect(await review(false)).toBe(1);
        expect(await review(true)).toBe(1);
        expect(await review(false)).toBe(0);
      }
    },
  );

  test.skipIf(!hasRuntime)(
    "targets that offer different plugins are not pinned",
    async () => {
      const fixture = makeReviewFixture();
      fixture.publishLatest("26.1.1", { targets: ["linux-x64"] });
      fixture.publishLatest("26.1.1", {
        targets: ["darwin-arm64"],
        plugins: ["pdf"],
      });
      const said: Array<string> = [];
      expect(
        await Effect.runPromise(
          reviewCodexRuntime(fixture.setup, {
            write: true,
            fetch: fixture.server.fetch,
            say: (line) => said.push(line),
            platform: "linux",
          }),
        ),
      ).toBe(3);
      expect(said.at(-1)).toBe(
        "darwin-arm64 offers pdf, and linux-x64 offers documents, pdf; nothing was written",
      );
      expect(fs.readdirSync(fixture.setup.publicRoot)).toEqual(["setup.toml"]);
    },
  );

  test.skipIf(!hasRuntime)(
    "refuses off-Linux, non-linked worktrees, bad plugin versions, and unsafe archive members",
    async () => {
      const fixture = makeReviewFixture();
      fixture.publishLatest("26.1.1");
      const pinPath = path.join(fixture.setup.publicRoot, RUNTIME_PIN_FILE);

      // Off Linux refuses --write with WSL hint, while write: false still compares
      for (const plat of ["darwin", "win32"] as const) {
        const lines: Array<string> = [];
        expect(
          await Effect.runPromise(
            reviewCodexRuntime(fixture.setup, {
              write: true,
              fetch: fixture.server.fetch,
              say: (line) => lines.push(line),
              platform: plat,
            }),
          ),
        ).toBe(3);
        expect(lines.at(-1)).toContain("WSL");
        expect(
          await Effect.runPromise(
            reviewCodexRuntime(fixture.setup, {
              write: false,
              fetch: fixture.server.fetch,
              say: () => {},
              platform: plat,
            }),
          ),
        ).toBe(1);
      }
      expect(fixture.downloads()).toEqual([]);

      // Main checkout and loose folder refuse --write without downloading
      const mainSetup = path.join(fixture.checkout, "setup");
      write(path.join(mainSetup, "setup.toml"), "schema = 1\npublic = true\n");
      const looseSetup = path.join(fixture.base, "loose", "setup");
      write(path.join(looseSetup, "setup.toml"), "schema = 1\npublic = true\n");
      for (const pub of [mainSetup, looseSetup]) {
        expect(
          await Effect.runPromise(
            reviewCodexRuntime(
              { publicRoot: pub, privateRoot: fixture.setup.privateRoot },
              {
                write: true,
                fetch: fixture.server.fetch,
                say: () => {},
                platform: "linux",
              },
            ),
          ),
        ).toBe(3);
        expect(fs.existsSync(path.join(pub, RUNTIME_PIN_FILE))).toBe(false);
      }
      expect(fixture.downloads()).toEqual([]);

      // A plugin at the wrong version, or a bundle built for something else, refuses and writes nothing
      for (const options of [
        { pluginVersion: "26.1.0" },
        { bundleTarget: { targetArch: "ppc64" } },
        { bundleTarget: { targetPlatform: "win32" } },
      ]) {
        fixture.publishLatest("26.1.1", options);
        expect(
          await Effect.runPromise(
            reviewCodexRuntime(fixture.setup, {
              write: true,
              fetch: fixture.server.fetch,
              say: () => {},
              platform: "linux",
            }),
          ),
        ).toBe(3);
        expect(fs.existsSync(pinPath)).toBe(false);
      }

      // Unsafe member in archive refuses and writes nothing
      fixture.publishLatest("26.1.1", {
        extra: [
          {
            name: `${ROOT}/dependencies/passwd`,
            kind: "link",
            value: "/etc/passwd",
          },
        ],
      });
      expect(
        await Effect.runPromise(
          reviewCodexRuntime(fixture.setup, {
            write: true,
            fetch: fixture.server.fetch,
            say: () => {},
            platform: "linux",
          }),
        ),
      ).toBe(3);
      expect(fs.existsSync(pinPath)).toBe(false);
    },
  );

  test.skipIf(!hasRuntime)(
    "preserves the pin and skips download when worktree discovery is unreadable, and accepts bad stderr",
    async () => {
      const fixture = makeReviewFixture();
      fixture.publishLatest("26.1.1");
      const common = path.join(fixture.checkout, ".git");
      const cases: ReadonlyArray<readonly [Buffer, number, string]> = [
        [
          Buffer.from([0x62, 0x61, 0x64, 0x20, 0xff]),
          128,
          "not in a linked worktree",
        ],
        [Buffer.from([0x62, 0x61, 0x64, 0x20, 0xff]), 0, "not UTF-8"],
        [
          Buffer.from(`${common}\r\n${common}\r\n`),
          0,
          "not in a linked worktree",
        ],
        [Buffer.from("one path\r\n"), 0, "not enough values to unpack"],
      ];
      for (const [index, [stdout, status, reason]] of cases.entries()) {
        const fakeGit = makeFakeGit(
          fixture.base,
          `git-case-${index}.js`,
          stdout,
          status,
        );
        fixture.server.calls.length = 0;
        const said: Array<string> = [];
        expect(
          await Effect.runPromise(
            reviewCodexRuntime(fixture.setup, {
              write: true,
              fetch: fixture.server.fetch,
              say: (line) => said.push(line),
              platform: "linux",
              gitCommand: fakeGit,
            }),
          ),
        ).toBe(3);
        expect(fixture.server.calls).toEqual(LATEST_URLS);
        expect(said.at(-1)).toContain(reason);
        expect(said.at(-1)).toContain("nothing was written");
      }

      // Accepts linked worktree despite unreadable stderr
      const badStderr = Buffer.from([
        ...Buffer.from("warning: caf"),
        0xe9,
        ...Buffer.from("\r\n"),
      ]);
      const goodGit = makeFakeGit(
        fixture.base,
        "git-good.js",
        Buffer.from(
          `${path.join(common, "worktrees/public")}\r\n${common}\r\n`,
        ),
        0,
        badStderr,
      );
      fixture.server.calls.length = 0;
      expect(
        await Effect.runPromise(
          reviewCodexRuntime(fixture.setup, {
            write: true,
            fetch: fixture.server.fetch,
            say: () => {},
            platform: "linux",
            gitCommand: goodGit,
          }),
        ),
      ).toBe(1);
      expect(fixture.downloads().length).toBe(RUNTIME_TARGETS.length);
    },
  );

  test.each(RUNTIME_TARGETS)(
    "rejects malformed LATEST.json fields for %s without writing",
    async (target) => {
      const fixture = makeReviewFixture();
      fixture.publishLatest("26.1.1");
      const latestUrl = latestRuntimeUrl(target);
      const rawLatest = fixture.server.files.get(latestUrl);
      if (rawLatest === undefined) {
        throw new Error("expected LATEST.json in server");
      }
      const parsedLatest: unknown = JSON.parse(
        Buffer.from(rawLatest).toString("utf8"),
      );
      if (typeof parsedLatest !== "object" || parsedLatest === null) {
        throw new Error("expected LATEST.json object");
      }
      const baseLatest: Record<string, unknown> = Object.fromEntries(
        Object.entries(parsedLatest),
      );
      const withoutUrl = { ...baseLatest };
      delete withoutUrl["archiveUrl"];

      const badPayloads: ReadonlyArray<Record<string, unknown>> = [
        withoutUrl,
        { ...withoutUrl, archiveUrl: null },
        { ...withoutUrl, archiveUrl: 7 },
        { ...baseLatest, bundleVersion: "not-a-version" },
        { ...baseLatest, targetPlatform: "win32" },
        { ...baseLatest, targetArch: "ia32" },
        { ...baseLatest, archiveSizeBytes: 0 },
        { ...baseLatest, archiveSha256: "short" },
      ];
      for (const payload of badPayloads) {
        fixture.server.files.set(
          latestUrl,
          Buffer.from(JSON.stringify(payload), "utf8"),
        );
        const said: Array<string> = [];
        expect(
          await Effect.runPromise(
            reviewCodexRuntime(fixture.setup, {
              write: false,
              fetch: fixture.server.fetch,
              say: (line) => said.push(line),
            }),
          ),
        ).toBe(3);
        expect(said).toHaveLength(1);
        expect(said[0]).toStartWith(`${latestUrl}: `);
      }
    },
  );

  test.skipIf(!hasRuntime)(
    "restores the prior pin when an enabled package would lose its plugin",
    async () => {
      const fixture = makeReviewFixture();
      const privateRoot = fixture.setup.privateRoot;
      if (privateRoot === null) {
        throw new Error("expected privateRoot");
      }
      write(
        path.join(privateRoot, "packages/documents.toml"),
        '[codex]\ninstall = [{ via = "openai-primary-runtime", enabled = true }]\n',
      );
      fixture.publishLatest("26.1.1", { plugins: ["documents", "pdf"] });
      expect(
        await Effect.runPromise(
          reviewCodexRuntime(fixture.setup, {
            write: true,
            fetch: fixture.server.fetch,
            say: () => {},
            platform: "linux",
          }),
        ),
      ).toBe(1);
      const pinPath = path.join(fixture.setup.publicRoot, RUNTIME_PIN_FILE);
      const before = fs.readFileSync(pinPath);

      fixture.publishLatest("26.2.1", { plugins: ["pdf"] });
      const lines: Array<string> = [];
      expect(
        await Effect.runPromise(
          reviewCodexRuntime(fixture.setup, {
            write: true,
            fetch: fixture.server.fetch,
            say: (line) => lines.push(line),
            platform: "linux",
          }),
        ),
      ).toBe(3);
      expect(fs.readFileSync(pinPath).equals(before)).toBe(true);
      expect(lines.at(-1)).toContain("was left as it was");
    },
  );

  test.skipIf(!hasRuntime)(
    "stages extraction beside the linked worktree rather than in os.tmpdir()",
    async () => {
      const fixture = makeReviewFixture();
      fixture.publishLatest("26.1.1");
      const notADir = path.join(fixture.base, "not-a-dir");
      write(notADir, "");
      const previousTmpDir = process.env["TMPDIR"];
      let sawStagingDirBesideWorktree = false;
      process.env["TMPDIR"] = notADir;
      try {
        const code = await Effect.runPromise(
          reviewCodexRuntime(fixture.setup, {
            write: true,
            fetch: (url, signal) => {
              if (!LATEST_URLS.includes(url)) {
                sawStagingDirBesideWorktree = fs
                  .readdirSync(fixture.base)
                  .some((name) => name.startsWith(".codex-runtime-review-"));
              }
              return fixture.server.fetch(url, signal);
            },
            say: () => {},
            platform: "linux",
          }),
        );
        expect(code).toBe(1);
      } finally {
        if (previousTmpDir === undefined) {
          delete process.env["TMPDIR"];
        } else {
          process.env["TMPDIR"] = previousTmpDir;
        }
      }
      expect(sawStagingDirBesideWorktree).toBe(true);
      expect(
        fs
          .readdirSync(fixture.base)
          .some((name) => name.startsWith(".codex-runtime-review-")),
      ).toBe(false);
    },
  );
});
