// The plugins and marketplaces that setup/retired.toml names, on a device that both apps' observers read.
import { afterEach, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import type { FactKey } from "../src/index.ts";
import {
  asRecord,
  cleanUp,
  codexCalls,
  read,
  write,
} from "./apply-fixtures.ts";
import type { Fixture } from "./apply-fixtures.ts";
import { claudeKits, codexPlugin } from "./moved-paths.ts";
import {
  observedDevice,
  observedPlan,
  observedUpdate,
} from "./observed-device.ts";

afterEach(cleanUp);

const RETIRED: ReadonlyArray<FactKey> = [
  { host: "codex", surface: "plugin", subject: "kit@personal" },
  { host: "claude", surface: "plugin", subject: "kit@personal-collections" },
  { host: "claude", surface: "plugin", subject: "gone@old" },
  { host: "claude", surface: "marketplace", subject: "old" },
];

const settingsOf = (f: Fixture) =>
  path.join(f.roots.claudeHome, "settings.json");
const recordsOf = (f: Fixture) =>
  path.join(f.roots.claudeHome, "plugins/installed_plugins.json");
const json = (file: string) => asRecord(JSON.parse(read(file)));

/** An updated device where a user also keeps a plugin of another marketplace and settings of their own. */
async function device(): Promise<Fixture> {
  const f = observedDevice();
  expect(await observedUpdate(f)).toBeNull();
  const settings = json(settingsOf(f));
  const old = (name: string) => {
    const folder = path.join(f.roots.claudeHome, "plugins/cache/old", name);
    write(path.join(folder, "1.0.0/README.md"), name);
    return [
      {
        scope: "user",
        installPath: path.join(folder, "1.0.0"),
        version: "1.0.0",
        gitCommitSha: "a".repeat(40),
      },
    ];
  };
  const market = (name: string) => ({
    source: { source: "git", url: `https://github.com/example/${name}.git` },
  });
  write(
    settingsOf(f),
    JSON.stringify({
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
    }),
  );
  const records = json(recordsOf(f));
  write(
    recordsOf(f),
    JSON.stringify({
      ...records,
      plugins: {
        ...asRecord(records["plugins"]),
        "gone@old": old("gone"),
        "mine@theirs": old("mine"),
      },
    }),
  );
  return f;
}

/** The release that no longer has the kit. */
function retire(f: Fixture): void {
  const { kit: _package, ...packages } = f.setup.packages;
  const { kit: _lock, ...lock } = f.setup.lock;
  f.setup = { ...f.setup, packages, lock, retired: RETIRED };
}

const subjects = (keys: ReadonlyArray<{ readonly key: FactKey | null }>) =>
  keys.flatMap(({ key }) =>
    key === null ? [] : [`${key.host} ${key.surface} ${key.subject}`],
  );

test("a sync uninstalls what is retired, disabled or not, and leaves the rest of the settings", async () => {
  const f = await device();
  const data = path.join(f.roots.claudeHome, "plugins/data/gone-old/notes.md");
  write(data, "What the user made with it.");
  const settings = json(settingsOf(f));
  const records = asRecord(json(recordsOf(f))["plugins"]);
  retire(f);

  const plan = await observedPlan(f);
  const removed = subjects(plan.changes.filter(({ kind }) => kind === "extra"));
  expect(removed.toSorted()).toEqual([
    "claude marketplace old",
    "claude plugin gone@old",
    "claude plugin kit@personal-collections",
    "claude skill kit@personal-collections:one",
    "codex plugin kit@personal",
  ]);
  expect(subjects(plan.unmanaged)).toContain("claude plugin mine@theirs");

  expect(await observedUpdate(f)).toBeNull();

  const {
    "gone@old": _off,
    "kit@personal-collections": _on,
    ...enabled
  } = asRecord(settings["enabledPlugins"]);
  const { old: _old, ...markets } = asRecord(
    settings["extraKnownMarketplaces"],
  );
  expect(json(settingsOf(f))).toEqual({
    ...settings,
    enabledPlugins: enabled,
    extraKnownMarketplaces: markets,
    skillOverrides: { "mine:one": "off", alone: "off" },
  });
  const {
    "gone@old": _gone,
    "kit@personal-collections": _kit,
    ...kept
  } = records;
  expect(asRecord(json(recordsOf(f))["plugins"])).toEqual(kept);
  expect(fs.existsSync(codexPlugin(f, "kit"))).toBe(false);
  expect(Object.keys(enabled).toSorted()).toEqual([
    "aligned@codex-aligned",
    "mine@theirs",
  ]);

  expect(fs.existsSync(data)).toBe(true);

  // Nothing is left to uninstall, so the next sync asks neither app to.
  const calls = codexCalls(f).length;
  expect(await observedUpdate(f)).toBeNull();
  expect(codexCalls(f).slice(calls).flat()).not.toContain("remove");
});

test("a device that never had the retired items is left as it is", async () => {
  const f = observedDevice();
  retire(f);
  expect(await observedUpdate(f)).toBeNull();
  expect(codexCalls(f).flat()).not.toContain("remove");
  expect(fs.existsSync(claudeKits(f))).toBe(false);
});

test("a plugin that an app cannot uninstall stops the sync before it changes the catalogs", async () => {
  const f = await device();
  const catalog = path.join(f.roots.agentsHome, "plugins/marketplace.json");
  const before = read(catalog);
  retire(f);
  write(path.join(f.bin, "fail"), "plugin remove");
  expect((await observedUpdate(f))?.join(" ")).toContain("told to fail");
  expect(read(catalog)).toBe(before);
  fs.rmSync(path.join(f.bin, "fail"));
  expect(await observedUpdate(f)).toBeNull();
  expect(fs.existsSync(codexPlugin(f, "kit"))).toBe(false);
});
