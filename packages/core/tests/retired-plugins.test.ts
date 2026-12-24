// The plugins and marketplaces that setup/retired.toml names, on a device that both apps' observers read.
import { afterAll, beforeAll, expect, spyOn, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { EntrySource, Install, STEPS, renderDiff } from "../src/index.ts";
import type { FactKey } from "../src/index.ts";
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
import { gitIn } from "./pull-fixtures.ts";

const RETIRED: ReadonlyArray<FactKey> = [
  { host: "codex", surface: "plugin", subject: "kit@personal" },
  { host: "claude", surface: "plugin", subject: "kit@personal-collections" },
  { host: "claude", surface: "plugin", subject: "aligned@codex-aligned" },
  { host: "claude", surface: "plugin", subject: "gone@old" },
  { host: "claude", surface: "marketplace", subject: "old" },
];

const SETTINGS = "settings.json";
const RECORDS = "plugins/installed_plugins.json";
const REGISTRY = "plugins/known_marketplaces.json";
const DATA = "plugins/data/gone-old/notes.md";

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
});

afterAll(() => {
  fs.rmSync(updated, { recursive: true, force: true });
  cleanUp();
});

function restore(): void {
  fs.rmSync(f.dir, { recursive: true });
  fs.cpSync(updated, f.dir, { recursive: true, verbatimSymlinks: true });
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

test("a retired marketplace that Claude Code cloned goes, and changes in its clone are saved first", async () => {
  restore();
  const clone = path.join(f.roots.claudeHome, "plugins/marketplaces/old");
  const url = "https://github.com/example/old.git";
  const cloned = { source: { source: "git", url }, installLocation: clone };
  for (const [file, name] of [
    [SETTINGS, "extraKnownMarketplaces"],
    [REGISTRY, null],
  ] as const) {
    const data = json(f, file);
    save(
      f,
      file,
      name === null
        ? { ...data, old: cloned }
        : { ...data, [name]: { ...asRecord(data[name]), old: cloned } },
    );
  }
  const manifest = path.join(clone, ".claude-plugin/marketplace.json");
  write(manifest, '{"name":"old","plugins":[]}');
  gitIn(clone, "init", "-q");
  gitIn(clone, "add", ".");
  gitIn(clone, "config", "user.name", "Test");
  gitIn(clone, "config", "user.email", "test@example.com");
  gitIn(clone, "commit", "-qm", "old");
  gitIn(clone, "remote", "add", "origin", url);
  expect((await observedPlan(f)).blocked).toEqual([]);

  write(path.join(clone, "mine.md"), "What the user added.");
  const { blocked, result } = await observedPlan(f);
  expect(blocked.map(({ detail }) => detail)).toEqual([
    expect.stringContaining(
      `has local changes: old: ${clone} · ${STEPS.moveAside(clone)}`,
    ),
  ]);
  expect(renderDiff(result)).toContain(`move ${clone} into a backup folder`);
  expect(await observedUpdate(f)).not.toBeNull();

  const saved = path.join(f.dir, "backup");
  fs.renameSync(clone, saved);
  expect(await observedUpdate(f)).toBeNull();
  const { settings, registry } = state();
  expect(settings["extraKnownMarketplaces"]).not.toHaveProperty("old");
  expect(registry).not.toHaveProperty("old");
  expect(read(path.join(saved, "mine.md"))).toBe("What the user added.");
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

/** Stops a sync at each step in turn, and expects the sync after it to end like one that never stopped. */
async function stopEverywhere(
  stopAt: (step: number) => () => boolean,
): Promise<number> {
  restore();
  expect(await observedUpdate(f)).toBeNull();
  const clean = state();
  for (let step = 1; ; step += 1) {
    restore();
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
