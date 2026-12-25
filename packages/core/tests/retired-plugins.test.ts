// The plugins and marketplaces that setup/retired.toml names, on a device that both apps' observers read.
import { afterAll, beforeAll, expect, spyOn, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import {
  EntrySource,
  HostRehearsal,
  Install,
  STEPS,
  renderDiff,
} from "../src/index.ts";
import type { FactKey, Host } from "../src/index.ts";
import {
  asRecord,
  cleanUp,
  codexCalls,
  read,
  write,
} from "./apply-fixtures.ts";
import type { Fixture } from "./apply-fixtures.ts";
import { codexPlugin } from "./moved-paths.ts";
import {
  claudeInstall,
  lockPackage,
  observedDevice,
  observedPlan,
  observedUpdate,
} from "./observed-device.ts";
import { commit, gitIn, repository } from "./pull-fixtures.ts";

const RETIRED: ReadonlyArray<FactKey> = [
  { host: "codex", surface: "plugin", subject: "kit@personal" },
  { host: "claude", surface: "plugin", subject: "kit@personal-collections" },
  { host: "claude", surface: "plugin", subject: "aligned@codex-aligned" },
  { host: "claude", surface: "plugin", subject: "gone@old" },
  { host: "claude", surface: "marketplace", subject: "old" },
  { host: "codex", surface: "marketplace", subject: "old" },
];

const SETTINGS = "settings.json";
const RECORDS = "plugins/installed_plugins.json";
const REGISTRY = "plugins/known_marketplaces.json";
const DATA = "plugins/data/gone-old/notes.md";
const URL = "https://github.com/example/old.git";

const json = (f: Fixture, file: string) =>
  asRecord(JSON.parse(read(path.join(f.roots.claudeHome, file))));
const table = (f: Fixture, file: string, name: string) =>
  asRecord(json(f, file)[name]);
const save = (f: Fixture, file: string, data: unknown) =>
  write(path.join(f.roots.claudeHome, file), JSON.stringify(data));
const without = <V>(
  data: Readonly<Record<string, V>>,
  name: string,
): Record<string, V> =>
  Object.fromEntries(Object.entries(data).filter(([key]) => key !== name));

let f: Fixture;
let updated: string;
let upstream: string;

/** The device after an update that installed the kit, two plugins from codex-aligned, and what a user added since. The
 * next release retires the kit, one of those plugins and a whole marketplace. */
beforeAll(async () => {
  f = observedDevice();
  const aligned = f.setup.packages["aligned"];
  if (aligned === undefined) throw new Error("no aligned");
  const local = path.join(path.dirname(f.kitSource), "stays");
  fs.cpSync(path.join(path.dirname(f.kitSource), "aligned"), local, {
    recursive: true,
  });
  write(
    path.join(local, ".codex-plugin/plugin.json"),
    '{"name":"stays","version":"1.0.0"}',
  );
  f.setup = lockPackage(f, {
    ...aligned,
    name: "stays",
    source: EntrySource.LocalSource({
      path: "owned/stays",
      digest: f.roots.treeDigestSync(local),
      variants: {},
    }),
    claude: claudeInstall(
      Install.AlignedInstall({
        enabled: true,
        agents: null,
        keepCurrent: false,
      }),
    ),
  });
  expect(await observedUpdate(f)).toBeNull();

  const settings = json(f, SETTINGS);
  const market = (name: string) => ({
    source: { source: "directory", path: path.join(f.dir, name) },
  });
  save(f, SETTINGS, {
    ...settings,
    theme: "dark",
    enabledPlugins: {
      ...asRecord(settings["enabledPlugins"]),
      "gone@old": false,
      "mine@theirs": true,
    },
    extraKnownMarketplaces: {
      ...asRecord(settings["extraKnownMarketplaces"]),
      old: market("old"),
      theirs: market("theirs"),
    },
    skillOverrides: { "kit:one": "off", "mine:one": "off", alone: "off" },
  });
  // No commit is recorded for gone@old, so nothing can say which version it is.
  const install = (id: string, scope: string, more: object = {}) => {
    const [name = "", from = ""] = id.split("@");
    const folder = path.join(f.roots.claudeHome, "plugins/cache", from, name);
    write(path.join(folder, "1.0.0/README.md"), name);
    return {
      scope,
      installPath: path.join(folder, "1.0.0"),
      version: "1.0.0",
      ...more,
    };
  };
  const project = { projectPath: path.join(f.dir, "project") };
  save(f, RECORDS, {
    ...json(f, RECORDS),
    plugins: {
      ...table(f, RECORDS, "plugins"),
      // As on the real devices, the folder that Claude Code's record names is gone.
      "aligned@codex-aligned": [
        { scope: "user", installPath: "/gone/aligned", version: "1.0.0" },
      ],
      "gone@old": [
        install("gone@old", "user"),
        install("gone@old", "project", project),
      ],
      "mine@theirs": [
        install("mine@theirs", "user", { gitCommitSha: "a".repeat(40) }),
      ],
    },
  });
  save(f, REGISTRY, { old: market("old"), theirs: market("theirs") });
  write(path.join(f.roots.claudeHome, DATA), "What the user made with it.");

  f.setup = {
    ...f.setup,
    packages: without(without(f.setup.packages, "kit"), "aligned"),
    lock: without(without(f.setup.lock, "kit"), "aligned"),
    retired: RETIRED,
  };
  updated = `${f.dir}-updated`;
  fs.cpSync(f.dir, updated, { recursive: true, verbatimSymlinks: true });
  upstream = repository(`${f.dir}-upstream`, "old");
  gitIn(upstream, "remote", "add", "origin", URL);
  commit(
    upstream,
    ".claude-plugin/marketplace.json",
    '{"name":"old","plugins":[]}',
  );
});

afterAll(() => {
  fs.rmSync(updated, { recursive: true, force: true });
  fs.rmSync(`${f.dir}-upstream`, { recursive: true, force: true });
  cleanUp();
});

function restore(): void {
  fs.rmSync(f.dir, { recursive: true });
  fs.cpSync(updated, f.dir, { recursive: true, verbatimSymlinks: true });
  f.warnings.length = 0;
}

const subjects = (keys: ReadonlyArray<{ readonly key: FactKey | null }>) =>
  keys.flatMap(({ key }) =>
    key === null ? [] : [`${key.host} ${key.surface} ${key.subject}`],
  );

/** Everything that Claude Code and Codex keep about plugins. */
const state = () => ({
  settings: json(f, SETTINGS),
  records: json(f, RECORDS),
  registry: json(f, REGISTRY),
  config: read(path.join(f.roots.codexHome, "config.toml")),
  kit: fs.existsSync(codexPlugin(f, "kit")),
  data: fs.existsSync(path.join(f.roots.claudeHome, DATA)),
});

test("a sync uninstalls what is retired, disabled or not, and leaves the rest of the settings", async () => {
  restore();
  const before = state();
  const plan = await observedPlan(f);
  expect(plan.blocked).toEqual([]);
  expect(
    subjects(plan.changes.filter(({ kind }) => kind === "extra")).toSorted(),
  ).toEqual([
    "claude marketplace old",
    "claude plugin aligned@codex-aligned",
    "claude plugin gone@old",
    "claude plugin kit@personal-collections",
    "claude skill kit@personal-collections:one",
    "codex plugin kit@personal",
  ]);
  expect(subjects(plan.unmanaged)).toContain("claude plugin mine@theirs");
  expect(renderDiff(plan.result)).toMatch(
    /old {2}extra {2}want absent · have an entry that names it/u,
  );

  expect(await observedUpdate(f)).toBeNull();

  const enabled = asRecord(before.settings["enabledPlugins"]);
  const markets = asRecord(before.settings["extraKnownMarketplaces"]);
  const after = state();
  expect(after.settings).toEqual({
    ...before.settings,
    enabledPlugins: {
      "stays@codex-aligned": enabled["stays@codex-aligned"],
      "mine@theirs": true,
    },
    extraKnownMarketplaces: without(markets, "old"),
    skillOverrides: { "mine:one": "off", alone: "off" },
  });
  expect(Object.keys(asRecord(after.records["plugins"]))).toEqual([
    "mine@theirs",
  ]);
  expect(after.registry).toEqual(without(before.registry, "old"));
  expect(after.config).not.toContain("kit@personal");
  // Claude Code deletes a data folder with its marketplace while a project still has the plugin.
  expect(after).toMatchObject({ kit: false, data: true });

  // Nothing is left to uninstall, so the next sync asks neither app to.
  const calls = codexCalls(f).length;
  expect(await observedUpdate(f)).toBeNull();
  expect(codexCalls(f).slice(calls).flat()).not.toContain("remove");
  expect(state()).toEqual(after);
});

test("a sync uninstalls while ChatGPT rejects Codex's sign-in, and still reports what it could not check", async () => {
  restore();
  const config = path.join(f.roots.codexHome, "config.toml");
  write(
    config,
    read(config).replace("remote_plugin = false", "remote_plugin = true"),
  );
  const unread = async () => {
    const plan = await observedPlan(f);
    expect(plan.blocked).toEqual([]);
    return plan.unread.map(({ cause }) => cause?.reason ?? "");
  };
  const before = await unread();
  expect(before.join()).toContain("401 Unauthorized");
  expect(await observedUpdate(f)).toBeNull();
  expect(await unread()).toEqual(before);
  const { settings, config: after, kit } = state();
  expect(kit).toBe(false);
  expect(after).not.toContain("kit@personal");
  expect(settings["enabledPlugins"]).toEqual({
    "stays@codex-aligned": true,
    "mine@theirs": true,
  });
});

test("entries that name a retired item go when the app itself has nothing left to remove", async () => {
  restore();
  save(f, RECORDS, { version: 2, plugins: {} });
  save(f, REGISTRY, {});
  fs.rmSync(codexPlugin(f, "kit"), { recursive: true });
  expect(await observedUpdate(f)).toBeNull();
  const { settings, config } = state();
  const left = JSON.stringify([
    settings["enabledPlugins"],
    settings["extraKnownMarketplaces"],
  ]);
  for (const { subject } of RETIRED) {
    expect(left).not.toContain(`"${subject}"`);
    expect(config).not.toContain(subject);
  }
});

const MINE = "What the user made.";
const readMine = (folder: string) => read(path.join(folder, "mine.md"));
const committed = (ref: string) => (folder: string) =>
  gitIn(folder, "show", `${ref}:mine.md`);
const addMine = (folder: string) => {
  write(path.join(folder, "mine.md"), MINE);
};

const cloneOf = (host: Host, name = "old") =>
  path.join(
    ...(host === "codex"
      ? [f.roots.codexHome, ".tmp"]
      : [f.roots.claudeHome, "plugins"]),
    "marketplaces",
    name,
  );

/** Registers a marketplace with the clone that the app makes of a Git repository. */
function addClone(host: Host, name = "old"): string {
  const clone = cloneOf(host, name);
  fs.cpSync(upstream, clone, { recursive: true });
  if (host === "codex") {
    const config = path.join(f.roots.codexHome, "config.toml");
    write(
      config,
      `${read(config)}\n[marketplaces.${name}]\nsource_type = "git"\nsource = "${URL}"\n`,
    );
    return clone;
  }
  const entry = {
    source: { source: "git", url: URL },
    installLocation: clone,
  };
  const markets = table(f, SETTINGS, "extraKnownMarketplaces");
  save(f, SETTINGS, {
    ...json(f, SETTINGS),
    extraKnownMarketplaces: { ...markets, [name]: entry },
  });
  save(f, REGISTRY, { ...json(f, REGISTRY), [name]: entry });
  return clone;
}

/** Lets Claude Code's registry say that the clone is somewhere else. */
function registerAt(installLocation: string): void {
  const registry = json(f, REGISTRY);
  const old = { ...asRecord(registry["old"]), installLocation };
  save(f, REGISTRY, { ...registry, old });
}

/** Each marketplace clone that a sync saved, in the order of the syncs. */
function savedClones(): ReadonlyArray<string> {
  const backups = path.join(f.roots.codexHome, "sync-backups/dotfiles");
  return fs
    .readdirSync(backups)
    .toSorted()
    .flatMap((stamp) =>
      ["claude", "codex"].map((host) =>
        path.join(backups, stamp, "moved", host, "old"),
      ),
    )
    .filter((folder) => fs.existsSync(folder));
}

const saidOf = (host: Host, saved: string) =>
  `edited-backup: Marketplace clone backed up before the sync removes its marketplace: ${saved} holds what ${cloneOf(host)} held`;

function expectRetired(): void {
  const { settings, registry, config } = state();
  expect(settings["extraKnownMarketplaces"]).not.toHaveProperty("old");
  expect(registry).not.toHaveProperty("old");
  expect(config).not.toContain("[marketplaces.old]");
}

/** Lets the backup stand on another file system than the clone, where a rename can't take it. */
function onOtherFileSystem(): () => void {
  const rename = fs.renameSync;
  const spy = spyOn(fs, "renameSync").mockImplementation((from, to) => {
    if (String(from) === cloneOf("claude")) {
      throw Object.assign(new Error("EXDEV"), { code: "EXDEV" });
    }
    rename(from, to);
  });
  return () => {
    spy.mockRestore();
  };
}

interface Work {
  readonly leave: (clone: string) => void;
  /** What the user made, read from the clone or from its backup. */
  readonly find: (folder: string) => string;
  readonly host?: Host;
  readonly during?: () => () => void;
}

const stash = (clone: string) => {
  addMine(clone);
  gitIn(clone, "add", ".");
  gitIn(clone, "stash", "push", "-q");
};

const WORK: Readonly<Record<string, Work>> = {
  "a commit that was never pushed": {
    leave: (clone) => {
      commit(clone, "mine.md", MINE);
    },
    find: committed("main"),
  },
  "a commit on another branch": {
    leave: (clone) => {
      gitIn(clone, "switch", "-qc", "mine");
      commit(clone, "mine.md", MINE);
      gitIn(clone, "switch", "-q", "main");
    },
    find: committed("mine"),
  },
  "a stash": { leave: stash, find: committed("stash@{0}") },
  "a file that Git ignores": {
    leave: (clone) => {
      write(path.join(clone, ".git/info/exclude"), "mine.md\n");
      addMine(clone);
    },
    find: readMine,
  },
  "a file that was never committed": { leave: addMine, find: readMine },
  "a file, while only Claude Code's registry names the marketplace": {
    leave: (clone) => {
      addMine(clone);
      const settings = json(f, SETTINGS);
      const markets = asRecord(settings["extraKnownMarketplaces"]);
      save(f, SETTINGS, {
        ...settings,
        extraKnownMarketplaces: without(markets, "old"),
      });
    },
    find: readMine,
  },
  "a file, while only the settings name the marketplace": {
    leave: (clone) => {
      addMine(clone);
      save(f, REGISTRY, without(json(f, REGISTRY), "old"));
    },
    find: readMine,
  },
  "a file, while the registry gives another place": {
    leave: (clone) => {
      addMine(clone);
      registerAt(path.join(f.dir, "elsewhere"));
    },
    find: readMine,
  },
  "a stash, while the backup is on another file system": {
    leave: stash,
    find: committed("stash@{0}"),
    during: onOtherFileSystem,
  },
  "a file, in the clone that Codex made": {
    leave: addMine,
    find: readMine,
    host: "codex",
  },
};

test.each(Object.entries(WORK))(
  "a sync saves the clone of a retired marketplace and names the backup: %s",
  async (_, { leave, find, host = "claude", during }) => {
    restore();
    const clone = addClone(host);
    leave(clone);

    const plan = await observedPlan(f);
    expect(plan.blocked).toEqual([]);
    new HostRehearsal(f.setup, f.device, plan, {
      warn: (line) => f.warnings.push(line),
    }).run();
    expect(fs.existsSync(clone)).toBe(true);
    expect([find(clone), f.warnings]).toEqual([MINE, []]);

    const end = during?.();
    expect(await observedUpdate(f).finally(end)).toBeNull();
    const saved = savedClones();
    expect(saved.map(find)).toEqual([MINE]);
    expect(f.warnings).toEqual(saved.map((folder) => saidOf(host, folder)));
    expect(fs.existsSync(clone)).toBe(false);
    expectRetired();
  },
);

test.each<[string, (clone: string, elsewhere: string) => void]>([
  ["is gone", () => {}],
  [
    "is a link",
    (clone, elsewhere) => {
      fs.symlinkSync(elsewhere, clone, "junction");
    },
  ],
  [
    "is where only the registry says",
    (_, elsewhere) => {
      registerAt(elsewhere);
    },
  ],
])(
  "a sync removes a retired marketplace and moves nothing from outside Claude Code's folder: its clone %s",
  async (_, make) => {
    restore();
    const clone = addClone("claude");
    const elsewhere = path.join(f.dir, "elsewhere");
    fs.renameSync(clone, elsewhere);
    addMine(elsewhere);
    make(clone, elsewhere);
    expect(await observedUpdate(f)).toBeNull();
    expect(readMine(elsewhere)).toBe(MINE);
    expect([savedClones(), f.warnings]).toEqual([[], []]);
    expect(fs.existsSync(clone)).toBe(false);
    expectRetired();
  },
);

// Windows has no such mode.
test.skipIf(process.platform === "win32")(
  "a clone that this account may not move stops the sync before Claude Code deletes it, until the account may",
  async () => {
    restore();
    const clone = addClone("claude");
    addMine(clone);
    fs.chmodSync(clone, 0);
    const messages = await observedUpdate(f).finally(() => {
      fs.chmodSync(clone, 0o700);
    });
    expect(messages).toHaveLength(1);
    expect(messages?.[0]).toStartWith(
      `Could not back up ${clone} before it is deleted: `,
    );
    expect(messages?.[0]).toEndWith(
      ` · ${STEPS.allowAccess(path.dirname(clone))}`,
    );
    expect([readMine(clone), savedClones(), f.warnings]).toEqual([
      MINE,
      [],
      [],
    ]);
    expect(state().registry).toHaveProperty("old");

    expect(await observedUpdate(f)).toBeNull();
    expect(savedClones().map(readMine)).toEqual([MINE]);
    expectRetired();
  },
);

test("a clone made again after a sync stopped gets a backup of its own", async () => {
  const start = () => {
    restore();
    addMine(addClone("claude"));
  };
  start();
  write(stopFile(), "0 before");
  expect(await observedUpdate(f)).toBeNull();
  const calls = read(path.join(f.bin, "calls")).split("\n");
  const removal = calls.findIndex((call) =>
    call.startsWith("plugin marketplace remove old"),
  );

  start();
  write(stopFile(), `${String(removal + 1)} before`);
  expect(await observedUpdate(f)).not.toBeNull();
  fs.rmSync(stopFile());
  const [first = "", ...others] = savedClones();
  expect([readMine(first), others]).toEqual([MINE, []]);
  expect(f.warnings).toEqual([saidOf("claude", first)]);
  write(path.join(addClone("claude"), "mine.md"), "Made later.");
  expect(await observedUpdate(f)).toBeNull();
  expect(savedClones().map(readMine)).toEqual([MINE, "Made later."]);
});

test("a failed read that names a kept item too still stops the sync before it moves a clone", async () => {
  restore();
  const clone = addClone("claude");
  addMine(clone);
  const kept = addClone("claude", "theirs");
  addMine(kept);
  const records = json(f, RECORDS);
  const plugins = asRecord(records["plugins"]);
  const [mine] = Array.isArray(plugins["mine@theirs"])
    ? plugins["mine@theirs"].map(asRecord)
    : [];
  save(f, RECORDS, {
    ...records,
    plugins: {
      ...plugins,
      "mine@theirs": [without(mine ?? {}, "gitCommitSha")],
    },
  });
  const messages = await observedUpdate(f);
  expect(messages).toHaveLength(2);
  expect(messages?.join("\n")).toContain(kept);
  expect(messages?.join("\n")).toContain("no commit is recorded");
  expect([readMine(clone), savedClones()]).toEqual([MINE, []]);
});

test("a device that never had the retired items is left as it is", async () => {
  const other = observedDevice();
  other.setup = {
    ...other.setup,
    packages: without(other.setup.packages, "kit"),
    lock: without(other.setup.lock, "kit"),
    retired: RETIRED.filter(({ subject }) => !subject.startsWith("aligned")),
  };
  expect(await observedUpdate(other)).toBeNull();
  expect(codexCalls(other).flat()).not.toContain("remove");
});

const stopFile = () => path.join(f.bin, "stop-at");

/** Stops a sync at each step in turn, and expects the sync after it to end like one that never stopped, with the user's
 * work in one backup. */
async function stopEverywhere(
  stopAt: (step: number) => () => boolean,
): Promise<number> {
  const start = () => {
    restore();
    addMine(addClone("claude"));
  };
  start();
  expect(await observedUpdate(f)).toBeNull();
  const clean = state();
  for (let step = 1; ; step += 1) {
    start();
    const stopped = stopAt(step);
    const first = await observedUpdate(f);
    if (!stopped()) {
      expect(first).toBeNull();
      return step - 1;
    }
    expect(await observedUpdate(f), `after a stop at step ${String(step)}`)
      // Each message names what still stops the device.
      .toBeNull();
    expect(state(), `after a stop at step ${String(step)}`).toEqual(clean);
    expect(savedClones().map(readMine)).toEqual([MINE]);
  }
}

test.each(["before", "after"])(
  "a sync that an app stopped %s any of its commands took effect is finished by the next one",
  async (when) => {
    const steps = await stopEverywhere((step) => {
      write(stopFile(), `${String(step)} ${when}`);
      return () => {
        const calls = path.join(f.bin, "calls");
        const reached =
          fs.existsSync(calls) && read(calls).split("\n").length > step;
        fs.rmSync(stopFile());
        return reached;
      };
    });
    // Three uninstalls in Claude Code, one in Codex and a marketplace at the least.
    expect(steps).toBeGreaterThanOrEqual(5);
  },
  120_000,
);

test("a sync that died before any of its files was in place is finished by the next one", async () => {
  const rename = fs.renameSync;
  const steps = await stopEverywhere((step) => {
    let renames = 0;
    // A process that died does no more, so every later rename fails too.
    const spy = spyOn(fs, "renameSync").mockImplementation((from, to) => {
      if (String(to).startsWith(f.dir)) renames += 1;
      if (renames >= step) throw new Error("the process died");
      rename(from, to);
    });
    return () => {
      spy.mockRestore();
      return renames >= step;
    };
  });
  expect(steps).toBeGreaterThanOrEqual(4);
}, 240_000);
