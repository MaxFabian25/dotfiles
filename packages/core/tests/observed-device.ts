// A device whose plans read Codex and Claude Code with the engine's own observers, for tests of what a sync finds after
// somebody has moved something. Only the two CLIs are stand-ins. They answer from the files in the scratch home, as
// Codex 0.180.0-alpha.24 and Claude Code 2.1.357 did in a home without a network on 2026-12-24:
// - Codex lists a plugin as installed while a version folder of it is there, whether or not its source still is. A
//   version folder that is a link is none.
// - Claude Code lists a plugin while its install record names it, also when the plugin's folder is gone. Installing it
//   again then copies it from its marketplace, and updating it does nothing.
// - Both forget an uninstalled plugin's switch, and Codex deletes its cache folder. Codex also says "ok" for a plugin
//   that it does not have.
// - Claude Code refuses to uninstall a plugin that it has no record of, and to remove a marketplace that its registry
//   lacks. With a marketplace it drops the records of its plugins, in projects too, and deletes their data folders.
// Codex 0.181.0-alpha.6 and Claude Code 2.1.358 did this in sealed homes on 2026-12-25:
// - Both delete the clone of a marketplace that they remove, wherever their records say that it is. Of a link they delete
//   only the link, and nothing there is fine too. Claude Code also deletes what stands beside it as NAME.bak and NAME.json.
// - Codex takes a marketplace out of its settings before it deletes the clone. While its settings name a marketplace
//   without a clone, it lists no plugin at all.
// A file named stop-at beside the stand-ins, such as "3 before", makes the third call that changes something fail before
// or after it does its work.
import * as fs from "node:fs";
import * as path from "node:path";
import { pathToFileURL } from "node:url";
import {
  CommandRunner,
  ProcessLock,
  encodeCanonicalJson,
} from "@dotfiles/platform";
import { Effect, Layer, Result } from "effect";
import {
  EntrySource,
  Install,
  PackageBuilder,
  Recipe,
  STEPS,
  applySync,
  bytesDigest,
  computeIntent,
  planExitCode,
  planSync,
  snapshotContentHashes,
} from "../src/index.ts";
import type { ApplySyncOptions, Package, Plan } from "../src/index.ts";
import {
  fixture,
  noValidation,
  read,
  releaseSetting,
  reviseLoose,
  running,
  write,
} from "./apply-fixtures.ts";
import type { Fixture } from "./apply-fixtures.ts";
import { gitIn } from "./pull-fixtures.ts";

/** Let the next install of a plugin leave one file more than its release has. */
export function taintNext(f: Fixture, id: string): void {
  write(path.join(f.bin, "taint"), id);
}

const STOP = `
{
  const fs = require("node:fs");
  const path = require("node:path");
  const here = path.dirname(process.argv[1]);
  const stop = path.join(here, "stop-at");
  const args = process.argv.slice(2);
  if (fs.existsSync(stop) && args[0] === "plugin" && args[1] !== "list") {
    const calls = path.join(here, "calls");
    fs.appendFileSync(calls, args.join(" ") + "\\n");
    const [at, when] = fs.readFileSync(stop, "utf8").split(" ");
    if (fs.readFileSync(calls, "utf8").split("\\n").length - 1 === Number(at)) {
      process.stderr.write("told to stop\\n");
      if (when === "before") process.exit(1);
      process.on("exit", () => {
        process.exitCode = 1;
      });
    }
  }
}
`;

const CODEX_LIST = `
if (args[0] === "app-server") {
  // What Codex says while ChatGPT rejects its sign-in. Only a home with remote_plugin on asks.
  for await (const line of console) {
    const { id, method } = JSON.parse(line);
    if (id === undefined) continue;
    console.log(JSON.stringify(method === "initialize"
      ? { id, result: { userAgent: "fake" } }
      : { id, error: { code: -32603, message: "failed with status 401 Unauthorized" } }));
  }
  process.exit(0);
}
if (args.includes("list")) {
  const codexHome = process.env.CODEX_HOME;
  const home = path.dirname(codexHome);
  const file = path.join(home, ".agents", "plugins", "marketplace.json");
  const config = path.join(codexHome, "config.toml");
  const switches = fs.existsSync(config) ? Bun.TOML.parse(fs.readFileSync(config, "utf8")).plugins ?? {} : {};
  const plugins = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, "utf8")).plugins : [];
  const known = fs.existsSync(config) ? Bun.TOML.parse(fs.readFileSync(config, "utf8")).marketplaces ?? {} : {};
  for (const name of Object.keys(known).filter((name) => known[name].source_type === "git")) {
    const clone = path.join(codexHome, ".tmp", "marketplaces", name);
    if (!fs.existsSync(path.join(clone, ".agents", "plugins", "marketplace.json"))) {
      process.stderr.write("Error: failed to load configured marketplace snapshot(s):\\n- '" + name + "' at " + clone + ": marketplace root does not contain a supported manifest\\n");
      process.exit(1);
    }
  }
  const installed = [];
  const available = [];
  for (const { name, source } of plugins) {
    const pluginId = name + "@personal";
    const folder = path.join(codexHome, "plugins", "cache", "personal", name);
    const versions = fs.existsSync(folder) && fs.statSync(folder).isDirectory()
      ? fs.readdirSync(folder).filter((v) => !v.startsWith(".") && fs.lstatSync(path.join(folder, v)).isDirectory()).sort()
      : [];
    const item = {
      pluginId, name, marketplaceName: "personal", version: versions.at(-1) ?? "1.0.0", installed: versions.length > 0,
      enabled: switches[pluginId]?.enabled ?? true, source: { source: "local", path: path.join(home, source.path) },
      marketplaceSource: { sourceType: "local", source: home }, installPolicy: "AVAILABLE", authPolicy: "ON_INSTALL",
    };
    (versions.length > 0 ? installed : available).push(item);
  }
  process.stdout.write(JSON.stringify({ installed, available }));
  process.exit(0);
}
const dropTable = (header) => {
  const config = path.join(process.env.CODEX_HOME, "config.toml");
  const kept = fs.readFileSync(config, "utf8").split(/^(?=\\[)/mu).filter((table) => !table.startsWith(header));
  fs.writeFileSync(config, kept.join(""));
};
if (args.slice(0, 3).join(" ") === "plugin marketplace remove") {
  dropTable("[marketplaces." + args[3] + "]");
  fs.rmSync(path.join(process.env.CODEX_HOME, ".tmp", "marketplaces", args[3]), { recursive: true, force: true });
}
if (args[0] === "plugin" && args[1] === "remove") {
  const [name, marketplace] = args[2].split("@");
  dropTable('[plugins."' + args[2] + '"]');
  fs.rmSync(path.join(process.env.CODEX_HOME, "plugins", "cache", marketplace, name), { recursive: true, force: true });
}
`;

const CLAUDE_STAND_IN = `
const fs = require("node:fs");
const path = require("node:path");
const args = process.argv.slice(2);
const here = path.dirname(process.argv[1]);
const home = process.env.CLAUDE_CONFIG_DIR;
const readJson = (file, none) => fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, "utf8")) : none;
const writeJson = (file, data) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(data, null, 2));
};
const settingsFile = path.join(home, "settings.json");
const recordsFile = path.join(home, "plugins", "installed_plugins.json");
const registryFile = path.join(home, "plugins", "known_marketplaces.json");
const settings = readJson(settingsFile, {});
const registry = readJson(registryFile, {});
const dropData = (id) => fs.rmSync(path.join(home, "plugins", "data", id.replace("@", "-")), { recursive: true, force: true });
const refuse = (text) => {
  process.stderr.write(text + "\\n");
  process.exit(1);
};
const records = readJson(recordsFile, { version: 2, plugins: {} });
const catalogOf = (directory) => readJson(path.join(directory, ".claude-plugin", "marketplace.json"), { plugins: [] });
const say = (data) => process.stdout.write(JSON.stringify(data));
if (args[0] === "--version") {
  process.stdout.write("2.1.357 (Claude Code)\\n");
} else if (args.slice(0, 3).join(" ") === "plugin marketplace add") {
  settings.extraKnownMarketplaces = {
    ...settings.extraKnownMarketplaces,
    [catalogOf(args[3]).name]: { source: { source: "directory", path: args[3] } },
  };
  writeJson(settingsFile, settings);
  say({ outcome: "ok" });
} else if (args.slice(0, 3).join(" ") === "plugin marketplace remove") {
  if (registry[args[3]] === undefined) refuse("Marketplace '" + args[3] + "' not found");
  delete registry[args[3]];
  delete settings.extraKnownMarketplaces?.[args[3]];
  for (const id of Object.keys(records.plugins).filter((item) => item.endsWith("@" + args[3]))) {
    delete records.plugins[id];
    dropData(id);
  }
  for (const name of [args[3], args[3] + ".bak", args[3] + ".json"]) {
    fs.rmSync(path.join(home, "plugins", "marketplaces", name), { recursive: true, force: true });
  }
  writeJson(registryFile, registry);
  writeJson(recordsFile, records);
  writeJson(settingsFile, settings);
  say({ outcome: "ok" });
} else if (args[1] === "uninstall") {
  const id = args[2];
  const list = records.plugins[id] ?? [];
  const kept = list.filter((item) => item.scope !== "user");
  if (kept.length === list.length) refuse('Plugin "' + id + '" is not installed in user scope');
  if (kept.length > 0) records.plugins[id] = kept;
  else delete records.plugins[id];
  if (!args.includes("--keep-data")) dropData(id);
  delete settings.enabledPlugins?.[id];
  writeJson(recordsFile, records);
  writeJson(settingsFile, settings);
  say({ outcome: "ok" });
} else if (args[1] === "install" || args[1] === "update") {
  const id = args[2];
  const [name, marketplace] = id.split("@");
  const { path: directory } = settings.extraKnownMarketplaces[marketplace].source;
  const entry = catalogOf(directory).plugins.find((plugin) => plugin.name === name);
  const folder = path.join(home, "plugins", "cache", marketplace, name, entry.version);
  const list = records.plugins[id] ?? [];
  const record = list.find((item) => item.scope === "user");
  if (args[1] === "update" && record === undefined) {
    process.stderr.write("Plugin " + id + " is not installed at scope user\\n");
    process.exit(1);
  }
  const isCurrent = args[1] === "update"
    ? record?.version === entry.version
    : record !== undefined && fs.existsSync(record.installPath);
  if (!isCurrent) {
    fs.cpSync(path.join(directory, entry.source), folder, { recursive: true });
    const taint = path.join(here, "taint");
    if (fs.existsSync(taint) && fs.readFileSync(taint, "utf8") === id) {
      fs.rmSync(taint);
      fs.writeFileSync(path.join(folder, "extra.txt"), "extra\\n");
    }
    records.plugins[id] = [
      ...list.filter((item) => item !== record),
      { scope: "user", installPath: folder, version: entry.version },
    ];
    writeJson(recordsFile, records);
  }
  settings.enabledPlugins = { ...settings.enabledPlugins, [id]: true };
  writeJson(settingsFile, settings);
  say({ outcome: "ok" });
} else if (args[1] === "list") {
  const installed = Object.entries(records.plugins).flatMap(([id, list]) => list.map((record) => ({
    id, version: record.version, scope: record.scope, installPath: record.installPath,
    enabled: settings.enabledPlugins?.[id] === true,
  })));
  say({ installed, available: [] });
} else {
  process.stderr.write("unknown command " + args.join(" ") + "\\n");
  process.exit(1);
}
`;

const SKILL = path.join("skills", "one", "SKILL.md");

/** A source that the engine builds for both hosts without a network: a snapshot in the private checkout. */
function snapshotSource(privateRoot: string, name: string, skill: string) {
  const work = path.join(privateRoot, "snapshots", "work");
  write(path.join(work, "skills", name, "SKILL.md"), skill);
  const files = snapshotContentHashes(path.join(work, "skills"));
  const snapshot = bytesDigest(
    Effect.runSync(encodeCanonicalJson({ files, source: { commit: null } })),
  );
  const sha = snapshot.slice("sha256:".length);
  write(
    path.join(work, "source.json"),
    JSON.stringify({ commit: null, snapshotSha256: sha, fileHashes: files }),
  );
  fs.renameSync(work, path.join(path.dirname(work), sha));
  const source = EntrySource.BuildSource({
    recipe: Recipe.SnapshotRecipe({
      snapshot,
      origins: {
        [name]: { repository: "local", path: `skills/${name}`, commit: null },
      },
    }),
    packaging: 1,
    displayName: "Kit",
    frozen: null,
    metadata: {
      description: "A kit.",
      sourceKind: "local",
      claudeDescriptions: { kit: "A kit." },
    },
  });
  return { snapshot, source };
}

export const claudeInstall = (install: Install): Package["claude"] => ({
  installs: [install],
  modes: {},
  windowsReplace: [],
  replace: [],
});

/** The setup with a package, locked to the trees that its builds give. */
export function lockPackage(f: Fixture, pkg: Package): Fixture["setup"] {
  const { name } = pkg;
  const { [name]: _, ...lock } = f.setup.lock;
  const setup = {
    ...f.setup,
    lock,
    packages: { ...f.setup.packages, [name]: pkg },
  };
  // The digests depend on where the builds stand, and the device's own builds stay as its updates left them.
  const { engine } = f.roots;
  const kept = `${engine}-kept`;
  if (fs.existsSync(engine)) fs.renameSync(engine, kept);
  const builder = new PackageBuilder(setup, f.roots, engine);
  const codex = builder.codex(pkg, false);
  const [claude] =
    pkg.claude === null ? [] : Object.values(builder.claude(pkg, codex, false));
  fs.rmSync(engine, { recursive: true, force: true });
  if (fs.existsSync(kept)) fs.renameSync(kept, engine);
  return {
    ...setup,
    lock: {
      ...lock,
      [name]: {
        intent: computeIntent(pkg, f.setup.repos),
        trees: {
          codex: { version: codex.version, digest: codex.digest },
          ...(claude === undefined
            ? {}
            : { claude: { version: claude.version, digest: claude.digest } }),
        },
        roles: {},
        placements: {},
        hooks: 0,
      },
    },
  };
}

/** A new release of the plugin that Claude Code loads from the codex-aligned catalog. */
export function releaseAligned(f: Fixture, text: string): void {
  const base = f.setup.packages["kit"];
  if (base === undefined) throw new Error("no kit");
  const local = path.join(path.dirname(f.kitSource), "aligned");
  write(path.join(local, "ordinary.txt"), text);
  f.setup = lockPackage(f, {
    ...base,
    name: "aligned",
    source: EntrySource.LocalSource({
      path: "owned/aligned",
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
}

let releases = 0;
/** A newer release of everything that the device installs. */
export function releaseNewer(f: Fixture): void {
  const { packages, roots } = f.setup;
  const kit = packages["kit"];
  if (kit === undefined || roots.privateRoot === null) {
    throw new Error("no kit");
  }
  releases += 1;
  const text = `Release ${String(releases)}.\n`;
  const skill = `${read(path.join(f.kitSource, SKILL))}${text}`;
  f.setup = lockPackage(f, {
    ...kit,
    source: snapshotSource(roots.privateRoot, "one", skill).source,
  });
  releaseAligned(f, text);
  reviseLoose(f, text);
  f.setup = {
    ...f.setup,
    rules: { text: new TextEncoder().encode(text), digest: bytesDigest(text) },
  };
  write(
    path.join(f.dir, "public", "config", "npm", "npmrc.toml"),
    `min-release-age = ${String(3 + releases)}\n`,
  );
}

/** A plugin that the engine builds from a Git repository, with a skill from a snapshot and one that only the user calls. */
export function addRepositoryPlugin(f: Fixture): void {
  const { privateRoot } = f.setup.roots;
  const base = f.setup.packages["kit"];
  if (base === undefined || privateRoot === null) throw new Error("no kit");
  const upstream = path.join(f.dir, "upstream");
  fs.cpSync(f.kitSource, upstream, { recursive: true });
  write(
    path.join(upstream, ".codex-plugin", "plugin.json"),
    '{"name":"cloned","version":"1.0.0","skills":["./skills/one"]}',
  );
  const git = (...args: ReadonlyArray<string>) => gitIn(upstream, ...args);
  git("init", "-q", "-b", "main");
  git("add", ".");
  git("config", "user.name", "Test");
  git("config", "user.email", "test@example.invalid");
  git("commit", "-q", "-m", "release");
  f.setup = {
    ...f.setup,
    repos: {
      upstream: {
        entryKind: "repo",
        name: "upstream",
        visibility: "public",
        note: "",
        url: pathToFileURL(upstream).href,
        commit: git("rev-parse", "HEAD"),
        codex: null,
        claude: null,
      },
    },
  };
  const { snapshot } = snapshotSource(
    privateRoot,
    "two",
    "---\nname: two\ndescription: Use another tool.\n---\nUse it.\n",
  );
  f.setup = lockPackage(f, {
    ...base,
    name: "cloned",
    source: EntrySource.RepoSource({
      repo: "upstream",
      path: null,
      imports: { two: snapshot },
    }),
    modes: { one: "explicit" },
    claude: null,
  });
}

/** kit@personal in Codex and kit@personal-collections in Claude Code, aligned@codex-aligned in Claude Code, a loose
 * skill, the shared rules and ~/.npmrc. */
export function observedDevice(): Fixture {
  const f = fixture();
  const script = path.join(f.bin, "codex.js");
  write(
    script,
    `${STOP}${read(script)}`
      .replace("const fail =", () => `${CODEX_LIST}const fail =`)
      .replace(
        /(\s+fs\.cpSync\(source, path\.join\(folder, version\).*\n)/u,
        (copied) => `${copied}  const taint = path.join(here, "taint");
  if (fs.existsSync(taint) && fs.readFileSync(taint, "utf8") === args[2]) {
    fs.rmSync(taint);
    fs.writeFileSync(path.join(folder, version, "extra.txt"), "extra\\n");
  }
`,
      ),
  );
  write(
    path.join(f.roots.codexHome, "config.toml"),
    "[features]\nremote_plugin = false\n",
  );
  const base = f.setup.packages["kit"];
  if (base === undefined) throw new Error("no kit");
  const privateRoot = path.join(f.dir, "private");
  f.setup = { ...f.setup, roots: { ...f.setup.roots, privateRoot } };
  const local = path.join(path.dirname(f.kitSource), "aligned");
  fs.cpSync(f.kitSource, local, { recursive: true });
  write(
    path.join(local, ".codex-plugin", "plugin.json"),
    '{"name":"aligned","version":"1.0.0"}',
  );
  f.setup = lockPackage(f, {
    ...base,
    source: snapshotSource(privateRoot, "one", read(path.join(local, SKILL)))
      .source,
    claude: claudeInstall(
      Install.EngineInstall({ enabled: true, keepCurrent: false }),
    ),
  });
  releaseAligned(f, "ordinary release bytes\n");
  releaseSetting(f);
  const claude = write(
    path.join(f.bin, "claude.js"),
    `${STOP}${CLAUDE_STAND_IN}`,
  );
  return {
    ...f,
    device: {
      ...f.device,
      hosts: [
        ...f.device.hosts,
        { host: "claude", cli: [process.execPath, claude] },
      ],
    },
  };
}

const options = (f: Fixture): ApplySyncOptions => ({
  configurations: f.configurations,
  validate: noValidation,
  validateProposed: noValidation,
  approvedHooks: null,
  runtimeMachine: "x86_64",
  held: f.held,
  codexProcesses: () => running(f),
  backupEdits: () => {},
  warn: (line, kind) => {
    f.warnings.push(kind === undefined ? line : `${kind}: ${line}`);
  },
});

const run = <A, E>(
  effect: Effect.Effect<A, E, CommandRunner | ProcessLock>,
): Promise<A> =>
  Effect.runPromise(
    effect.pipe(
      Effect.provide(Layer.mergeAll(CommandRunner.layer, ProcessLock.layer)),
    ),
  );

/** A plan from what the observers read now. */
export const observedPlan = (f: Fixture): Promise<Plan> =>
  run(planSync(f.setup, f.device, options(f)));

/** An applying update from a new plan: null when it goes through and leaves nothing to do, else each message that
 * stops it. */
export async function observedUpdate(
  f: Fixture,
): Promise<ReadonlyArray<string> | null> {
  const plan = await observedPlan(f);
  const outcome = await run(
    Effect.result(applySync(f.setup, f.device, plan, options(f))),
  );
  if (Result.isFailure(outcome)) {
    const { message } = outcome.failure;
    return message.endsWith(STEPS.clearRows())
      ? plan.blocked.map(({ detail }) => detail)
      : [message];
  }
  const { plan: after } = outcome.success;
  return planExitCode(after) === 0
    ? null
    : [...after.blocked, ...after.changes].map(
        ({ kind, detail, key }) =>
          `left to do: ${kind} ${key?.host ?? ""} ${key?.surface ?? ""} ${key?.subject ?? ""} ${detail}`,
      );
}
