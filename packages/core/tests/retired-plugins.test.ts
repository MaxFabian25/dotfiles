// The plugins and marketplaces that setup/retired.toml names, on a device that both apps' observers read.
import { afterAll, beforeAll, expect, spyOn, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { Effect } from "effect";
import {
  EntrySource,
  HostRehearsal,
  Install,
  STEPS,
  renderDiff,
  sweepOldBuilds,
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
import { copiesNamed, lost, standing } from "./vanished.ts";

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
  for (const folder of [".claude-plugin", ".agents/plugins"]) {
    commit(
      upstream,
      `${folder}/marketplace.json`,
      '{"name":"old","plugins":[]}',
    );
  }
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

const said = () => f.warnings.join("\n");

/** What the syncs have copied, one name for each copy. */
function keptCopies(): ReadonlyArray<string> {
  const kept = path.join(f.roots.codexHome, "sync-backups/dotfiles/retired");
  return fs.existsSync(kept)
    ? fs
        .readdirSync(kept, { encoding: "utf8", recursive: true })
        .filter((name) => /-[0-9a-f]{16}(?:-\d+)?$/u.test(name))
        .toSorted()
    : [];
}

function expectRetired(): void {
  const { settings, registry, config } = state();
  expect(settings["extraKnownMarketplaces"]).not.toHaveProperty("old");
  expect(registry).not.toHaveProperty("old");
  expect(config).not.toContain("[marketplaces.old]");
}

interface Work {
  readonly leave: (clone: string) => void;
  /** What the user made, read from the clone or from its copy. */
  readonly find: (folder: string) => string;
}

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
  "a stash": {
    leave: (clone) => {
      addMine(clone);
      gitIn(clone, "add", ".");
      gitIn(clone, "stash", "push", "-q");
    },
    find: committed("stash@{0}"),
  },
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
  "a file, while the registry gives another place": {
    leave: (clone) => {
      addMine(clone);
      registerAt(path.join(f.dir, "elsewhere"));
    },
    find: readMine,
  },
};

test.each(Object.entries(WORK))(
  "a sync copies the clone of a retired marketplace and names the copy: %s",
  async (_, { leave, find }) => {
    restore();
    const clone = addClone("claude");
    leave(clone);
    expect(await observedUpdate(f)).toBeNull();
    expect(find(copiesNamed(said()).get(clone) ?? "no copy")).toBe(MINE);
    expect(fs.existsSync(clone)).toBe(false);
    expectRetired();
  },
);

/** Puts a file of the user's own into every folder that has to do with what is retired. */
function plantEverywhere(): void {
  const { claudeHome, codexHome } = f.roots;
  const plant = (folder: string) => {
    for (const entry of fs.readdirSync(folder, { withFileTypes: true })) {
      if (entry.isDirectory() && entry.name !== ".git") {
        plant(path.join(folder, entry.name));
      }
    }
    write(path.join(folder, "mine.md"), `Mine, in ${folder}.`);
  };
  const beside = (clones: string) => {
    write(path.join(clones, "old.json"), "{}");
    write(path.join(clones, "old.bak/work.md"), "Work.");
    write(path.join(clones, "old.mine/work.md"), "Work.");
    return clones;
  };
  write(
    path.join(claudeHome, "plugins/cache/old/another/1.0.0/README.md"),
    "another",
  );
  for (const folder of [
    beside(path.dirname(addClone("claude"))),
    beside(path.dirname(addClone("codex"))),
    path.join(claudeHome, "plugins/data"),
    path.join(claudeHome, "plugins/cache/old"),
    path.join(claudeHome, "plugins/cache/personal-collections/kit"),
    path.join(claudeHome, "marketplaces/codex-aligned/plugins/aligned"),
    path.join(codexHome, "plugins/cache/personal/kit"),
  ]) {
    plant(folder);
  }
}

/** What goes only later: Claude Code deletes each installed copy that its records no longer name, and a pull deletes each
 * build of codex-aligned that nothing names once the machine has started again. */
async function weeksLater(): Promise<void> {
  const { claudeHome } = f.roots;
  const cache = path.join(claudeHome, "plugins/cache");
  const records = read(path.join(claudeHome, RECORDS));
  for (const version of new Bun.Glob("*/*/*").scanSync({
    cwd: cache,
    onlyFiles: false,
  })) {
    const folder = path.join(cache, version);
    if (!records.includes(JSON.stringify(folder))) {
      fs.rmSync(folder, { recursive: true });
    }
  }
  const notes = path.join(f.dir, "builds-out-of-use.json");
  for (const [now, started] of [
    [1, 0],
    [3, 2],
  ] as const) {
    await Effect.runPromise(sweepOldBuilds(claudeHome, notes, now, started));
  }
}

test("nothing that vanishes with what is retired is lost, and a plan and a dry run copy nothing", async () => {
  restore();
  plantEverywhere();
  const before = standing(f.roots.home);
  const plan = await observedPlan(f);
  expect(plan.blocked).toEqual([]);
  new HostRehearsal(f.setup, f.device, plan, {
    warn: (line) => f.warnings.push(line),
  }).run();
  expect([standing(f.roots.home), f.warnings]).toEqual([before, []]);

  expect(await observedUpdate(f)).toBeNull();
  expectRetired();
  await weeksLater();
  expect(lost(before, said())).toEqual([]);
  // What the check itself has to see: both clones, what stands beside one, installed copies and a build are gone.
  const { claudeHome, codexHome } = f.roots;
  for (const gone of [
    cloneOf("claude"),
    `${cloneOf("claude")}.bak`,
    cloneOf("codex"),
    path.join(claudeHome, "plugins/cache/old/another/1.0.0"),
    path.join(codexHome, "plugins/cache/personal/kit"),
  ]) {
    expect(fs.existsSync(gone)).toBe(false);
    expect(lost(before, "")).toContain(path.join(gone, "mine.md"));
  }
  expect(
    lost(before, "").some((file) =>
      file.includes(path.join("codex-aligned", "plugins")),
    ),
  ).toBe(true);
});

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
  "a sync removes a retired marketplace and leaves what is outside Claude Code's folder: its clone %s",
  async (_, make) => {
    restore();
    const clone = addClone("claude");
    const elsewhere = path.join(f.dir, "elsewhere");
    fs.renameSync(clone, elsewhere);
    addMine(elsewhere);
    make(clone, elsewhere);
    expect(await observedUpdate(f)).toBeNull();
    expect(readMine(elsewhere)).toBe(MINE);
    expect(copiesNamed(said()).has(clone)).toBe(false);
    expect(fs.existsSync(clone)).toBe(false);
    expectRetired();
  },
);

// Windows has no such mode.
test.skipIf(process.platform === "win32")(
  "a clone that can't be read stops the sync before either app uninstalls anything, until it can",
  async () => {
    restore();
    const clone = addClone("claude");
    addMine(clone);
    const before = state();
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
    expect([readMine(clone), state()]).toEqual([MINE, before]);

    expect(await observedUpdate(f)).toBeNull();
    expect(readMine(copiesNamed(said()).get(clone) ?? "no copy")).toBe(MINE);
    expectRetired();
  },
);

test("a sync that an app stops again and again keeps one copy, and a later edit gets a copy of its own", async () => {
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
  const once = keptCopies();
  const first = copiesNamed(said()).get(cloneOf("claude")) ?? "no copy";
  write(stopFile(), "1 before");
  for (let again = 0; again < 2; again += 1) {
    fs.rmSync(path.join(f.bin, "calls"));
    expect(await observedUpdate(f)).not.toBeNull();
    expect(keptCopies()).toEqual(once);
  }
  fs.rmSync(stopFile());
  write(path.join(cloneOf("claude"), "mine.md"), "Made later.");
  expect(await observedUpdate(f)).toBeNull();
  const second = copiesNamed(said()).get(cloneOf("claude")) ?? "no copy";
  expect([first, second].map(readMine)).toEqual([MINE, "Made later."]);
  expect(keptCopies()).toHaveLength(once.length + 1);
});

test("a failed read that names nothing still stops the sync before it uninstalls anything", async () => {
  restore();
  addClone("claude");
  const agents = path.join(f.roots.codexHome, "agents");
  write(path.join(agents, "folder.toml", "x"), "");
  const before = standing(f.roots.home);
  const messages = await observedUpdate(f);
  expect(messages).toHaveLength(1);
  expect(messages?.[0]).toContain(agents);
  expect(standing(f.roots.home)).toEqual(before);
});

test("a failed read that names a kept item too still stops the sync before it copies a clone", async () => {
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
  expect([readMine(clone), keptCopies()]).toEqual([MINE, []]);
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

/** Stops a sync at each step in turn, and expects the sync after it to end like one that never stopped, with
 * nothing lost. */
async function stopEverywhere(
  stopAt: (step: number) => () => boolean,
): Promise<number> {
  const start = () => {
    restore();
    plantEverywhere();
    return standing(f.roots.home);
  };
  start();
  expect(await observedUpdate(f)).toBeNull();
  const clean = state();
  for (let step = 1; ; step += 1) {
    const before = start();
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
    expect(
      lost(before, said()),
      `after a stop at step ${String(step)}`,
    ).toEqual([]);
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
