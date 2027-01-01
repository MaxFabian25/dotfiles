// A device for the apply-side tests, as tests/test_accepted_installations.py's InstallationTest builds it:
// one Codex plugin (kit@personal) built from an owned source, one loose skill and the shared rules, with
// a stand-in for the codex CLI that installs from the personal catalog as Codex does, and an observer
// that reads the device's disk as tests/test_accepted_installations.py's DiskHost does.
import * as fs from "node:fs";
import * as path from "node:path";
import { CommandRunner, ProcessLock } from "@dotfiles/platform";
import { makeTempDir, removeTempDir } from "@dotfiles/platform/testing";
import { Effect, Layer } from "effect";
import {
  AcceptedApply,
  AcceptedInstallations,
  DeviceRoots,
  Detail,
  EntrySource,
  FactValue,
  Files,
  HostApply,
  Install,
  PackageBuilder,
  Pin,
  bytesDigest,
  computeIntent,
  factKeyId,
  isPlainRecord,
  planSync,
  projectCodex,
  setupForPlatform,
} from "../src/index.ts";
import type {
  DeviceInfo,
  Fact,
  HeldMoveError,
  HostProfile,
  LooseSkill,
  Observation,
  Package,
  Plan,
  Setup,
} from "../src/index.ts";
import type { RuntimeValidator } from "../src/accepted-installations.ts";
import type { UnreadSources } from "../src/accepted-apply.ts";
import { OldPlugins } from "../src/codex-host/old-plugins.ts";
import type { CodexProcess } from "../src/codex-host/old-plugins.ts";
import type { HeldRetries } from "../src/portable.ts";

const made: Array<string> = [];

/** Remove every fixture folder made since the last call; for afterEach. */
export function cleanUp(): void {
  for (const dir of made.splice(0)) {
    removeTempDir(dir);
  }
}

export function write(file: string, text: string | Uint8Array): string {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
  return file;
}

export function read(file: string): string {
  return fs.readFileSync(file, "utf8");
}

/** str() of the PermissionError Python raises for a refused rename or folder removal, each path as repr quotes it. On
 * Windows those calls go through the Windows API, whose error reads `[WinError 5] Access is denied`. */
export function deniedText(...paths: ReadonlyArray<string>): string {
  const named = paths
    .map((file) => `'${file.replaceAll("\\", "\\\\")}'`)
    .join(" -> ");
  return process.platform === "win32"
    ? `[WinError 5] Access is denied: ${named}`
    : `[Errno 13] Permission denied: ${named}`;
}

export function tempDir(prefix: string): string {
  const dir = makeTempDir(prefix);
  made.push(dir);
  return dir;
}

// What `codex plugin add <name>@personal` does for the stand-in: it installs the source the personal
// catalog names into a folder named by that source's manifest version, after removing the plugin's
// other version folders, as Codex 0.169.0-alpha.6 did in the probe test_accepted_installations.py
// cites. Every call is logged. A file named switch-on beside the stand-in is what `plugin add` writes to
// config.toml first, as Codex switches a plugin on, and a file named fail makes each call whose
// arguments start with that file's text exit 7.
const CODEX_STAND_IN = `
const fs = require("node:fs");
const path = require("node:path");
const args = process.argv.slice(2);
const here = path.dirname(process.argv[1]);
fs.appendFileSync(path.join(here, "codex.log"), JSON.stringify(args) + "\\n");
const on = path.join(here, "switch-on");
if (args[0] === "plugin" && args[1] === "add" && fs.existsSync(on)) {
  fs.mkdirSync(process.env.CODEX_HOME, { recursive: true });
  fs.writeFileSync(path.join(process.env.CODEX_HOME, "config.toml"), fs.readFileSync(on));
}
const fail = path.join(here, "fail");
if (fs.existsSync(fail) && args.join(" ").startsWith(fs.readFileSync(fail, "utf8"))) {
  process.stderr.write("the stand-in was told to fail\\n");
  process.exit(7);
}
if (args[0] === "plugin" && args[1] === "add" && args[2].endsWith("@personal")) {
  const [name, marketplace] = args[2].split("@");
  const home = process.cwd();
  const catalog = JSON.parse(fs.readFileSync(path.join(home, ".agents", "plugins", "marketplace.json"), "utf8"));
  const entry = catalog.plugins.find((plugin) => plugin.name === name);
  const source = path.join(home, entry.source.path);
  const version = JSON.parse(fs.readFileSync(path.join(source, ".codex-plugin", "plugin.json"), "utf8")).version;
  const folder = path.join(process.env.CODEX_HOME, "plugins", "cache", marketplace, name);
  if (fs.existsSync(folder)) {
    for (const child of fs.readdirSync(folder)) {
      if (!child.startsWith(".")) fs.rmSync(path.join(folder, child), { recursive: true });
    }
  }
  fs.cpSync(source, path.join(folder, version), { recursive: true });
}
process.stdout.write("{}\\n");
`;

export interface Fixture {
  readonly dir: string;
  readonly roots: DeviceRoots;
  readonly bin: string;
  readonly kitSource: string;
  readonly looseSource: string;
  readonly rules: string;
  readonly loose: string;
  readonly receipts: string;
  readonly device: DeviceInfo;
  setup: Setup;
  configurations: boolean;
  held: HeldRetries | undefined;
  // The Codex processes that run on the device, each by its PID and start.
  codexProcesses: ReadonlyArray<string>;
  readonly warnings: Array<string>;
}

const KIT_MANIFEST = '{"name":"kit","version":"1.0.0"}';

function kitPackage(roots: DeviceRoots, source: string, name: string): Package {
  return {
    entryKind: "package",
    name,
    visibility: "public",
    note: "",
    source: EntrySource.LocalSource({
      path: "owned/kit",
      digest: roots.treeDigestSync(source),
      variants: {},
    }),
    modes: {},
    toolNotes: "apply",
    codex: {
      installs: [Install.EngineInstall({ enabled: true, keepCurrent: false })],
      hooks: "off",
      roles: null,
      adaptation: null,
      windowsReplace: [],
      replace: [],
    },
    claude: null,
    platforms: new Set(),
    forbid: [],
  };
}

function looseEntry(roots: DeviceRoots, source: string): LooseSkill {
  return {
    entryKind: "loose",
    name: "loose",
    visibility: "public",
    note: "",
    source: EntrySource.LocalSource({
      path: "owned/loose",
      digest: roots.treeDigestSync(source),
      variants: {},
    }),
    place: { codex: true },
    codexEnableRow: false,
  };
}

/** The device before its first sync: the releases in the public checkout, nothing installed. */
export function fixture(options?: { readonly plugin?: boolean }): Fixture {
  const dir = tempDir("dotfiles-apply-");
  const home = path.join(dir, "home");
  fs.mkdirSync(home);
  const roots = new DeviceRoots({
    home,
    codexHome: path.join(home, ".codex"),
    claudeHome: path.join(home, ".claude"),
    agentsHome: path.join(home, ".agents"),
    engine: path.join(dir, "engine"),
  });
  const kitSource = path.join(dir, "public", "owned", "kit");
  write(path.join(kitSource, ".codex-plugin", "plugin.json"), KIT_MANIFEST);
  write(
    path.join(kitSource, "skills", "one", "SKILL.md"),
    "---\nname: one\ndescription: Use a tool.\n---\nUse Read now.\n",
  );
  write(path.join(kitSource, "ordinary.txt"), "ordinary release bytes\n");
  const looseSource = path.join(dir, "public", "owned", "loose");
  write(path.join(looseSource, "SKILL.md"), "A loose skill.\n");
  const bin = path.join(dir, "bin");
  write(path.join(bin, "codex.js"), CODEX_STAND_IN);
  const rulesText = "Managed rules.\n";
  const setup: Setup = {
    roots: {
      publicRoot: path.join(dir, "public", "setup"),
      privateRoot: null,
    },
    packages: {},
    repos: {},
    loose: {},
    hostSkills: {},
    rules: {
      text: new TextEncoder().encode(rulesText),
      digest: bytesDigest(rulesText),
    },
    // The note the install overlay adds to each skill that names Read, so the plugin Codex loads is an
    // adapted build of its release.
    noteRules: [{ match: "Read", note: "use the local reader" }],
    publicRepositories: new Set(),
    lock: {},
    expectedUnmanaged: {},
    runtime: null,
    accountHomes: {},
  };
  const device: DeviceInfo = {
    platform: "linux",
    deviceList: "linux",
    roots,
    hosts: [
      { host: "codex", cli: [process.execPath, path.join(bin, "codex.js")] },
    ],
    absent: [],
    wsl: false,
  };
  const f: Fixture = {
    dir,
    roots,
    bin,
    kitSource,
    looseSource,
    rules: path.join(roots.codexHome, "AGENTS.md"),
    loose: path.join(roots.codexHome, "skills", "loose"),
    receipts: path.join(roots.codexHome, "dotfiles", "accepted"),
    device,
    setup,
    configurations: false,
    held: undefined,
    codexProcesses: [],
    warnings: [],
  };
  reviseLoose(f, "A loose skill.\n");
  if (options?.plugin !== false) {
    reviseKit(f, {});
  }
  return f;
}

/** A new release of the loose skill with its intent and tree digest. */
export function reviseLoose(f: Fixture, text: string): void {
  write(path.join(f.looseSource, "SKILL.md"), text);
  const skill = looseEntry(f.roots, f.looseSource);
  f.setup = {
    ...f.setup,
    loose: { loose: skill },
    lock: {
      ...f.setup.lock,
      loose: {
        intent: computeIntent(skill, {}),
        trees: {},
        roles: {},
        placements: { codex: f.roots.treeDigestSync(f.looseSource) },
        hooks: 0,
      },
    },
  };
}

/** A new release of the kit plugin: files written into its owned source, then locked to the tree its build gives. */
export function reviseKit(
  f: Fixture,
  files: Readonly<Record<string, string>>,
  version = "1.0.0",
  name = "kit",
): void {
  for (const [relative, text] of Object.entries(files)) {
    write(path.join(f.kitSource, ...relative.split("/")), text);
  }
  write(
    path.join(f.kitSource, ".codex-plugin", "plugin.json"),
    JSON.stringify({ name, version }),
  );
  lockKit(f, kitPackage(f.roots, f.kitSource, name));
}

/** The kit plugin's entry changed to this one, and locked to the tree that its build gives. */
export function lockKit(f: Fixture, pkg: Package): void {
  const { name } = pkg;
  const unlocked: Setup = {
    ...f.setup,
    packages: { ...f.setup.packages, [name]: pkg },
  };
  const built = new PackageBuilder(unlocked, f.roots, f.roots.engine).codex(
    pkg,
    false,
  );
  f.setup = {
    ...unlocked,
    lock: {
      ...f.setup.lock,
      [name]: {
        intent: computeIntent(pkg, {}),
        trees: { codex: { version: built.version, digest: built.digest } },
        roles: {},
        placements: {},
        hooks: 0,
      },
    },
  };
}

/** The version folder Codex loads a plugin from: the highest name that does not start with a dot, as
 * test_accepted_installations.py's codex_loads has it for the folders these tests make. A link is no version to Codex
 * 0.180.0-alpha.24, whatever it points at. */
export function codexLoads(folder: string): string | null {
  if (!fs.existsSync(folder)) {
    return null;
  }
  const names = fs
    .readdirSync(folder)
    .filter((name) => fs.lstatSync(path.join(folder, name)).isDirectory())
    .sort();
  const named = names.filter((name) => !name.startsWith("."));
  const order = (name: string) => {
    const [core = "", build = ""] = name.split("+");
    const [release = ""] = core.split("-");
    return [...release.split(".").map(Number), build] as const;
  };
  const pick = named.sort((a, b) => {
    const x = order(a);
    const y = order(b);
    for (let at = 0; at < Math.max(x.length, y.length); at += 1) {
      const p = x[at] ?? "";
      const q = y[at] ?? "";
      if (p !== q) {
        return p < q ? -1 : 1;
      }
    }
    return 0;
  });
  const chosen = pick.at(-1) ?? names.at(-1);
  return chosen === undefined ? null : path.join(folder, chosen);
}

export function kitFolder(f: Fixture): string {
  return path.join(f.roots.codexHome, "plugins", "cache", "personal", "kit");
}

/** The folder Codex loads the kit from, or null before it is installed. */
export function installed(f: Fixture): string | null {
  return codexLoads(kitFolder(f));
}

function pluginSwitch(f: Fixture, identity: string): boolean {
  const config = path.join(f.roots.codexHome, "config.toml");
  if (!fs.existsSync(config)) {
    return true;
  }
  const parsed: unknown = Bun.TOML.parse(read(config));
  const plugins = isPlainRecord(parsed) ? parsed["plugins"] : undefined;
  const entry = isPlainRecord(plugins) ? plugins[identity] : undefined;
  const enabled = isPlainRecord(entry) ? entry["enabled"] : undefined;
  return typeof enabled === "boolean" ? enabled : true;
}

/** What Codex reports on this device: each projected fact, with the plugin, its tree, the loose skill and the rules
 * read from disk. */
export function observe(f: Fixture): Observation {
  const projected = setupForPlatform(f.setup, "linux");
  const facts = new Map<string, Fact>(projectCodex(projected));
  const details = new Map<string, Detail>();
  for (const [id, fact] of facts) {
    const key = fact.key;
    if (key.surface === "plugin" && key.subject.endsWith("@personal")) {
      const [name = "", marketplace = ""] = key.subject.split("@");
      const loaded = codexLoads(
        path.join(f.roots.codexHome, "plugins", "cache", marketplace, name),
      );
      const treeId = factKeyId({ ...key, surface: "tree" });
      if (loaded === null) {
        facts.delete(id);
        facts.delete(treeId);
        continue;
      }
      const version = path.basename(loaded);
      facts.set(id, {
        ...fact,
        value: FactValue.PluginValue({
          enabled: pluginSwitch(f, key.subject),
          // Only a plugin built from an owned source is expected without the build's suffix.
          pin: Pin.Released({
            version: version.includes("+upstream.")
              ? version
              : (version.split("+")[0] ?? version),
          }),
          fileOn: false,
          keptCurrent: false,
        }),
      });
      details.set(
        id,
        Detail.InstallDetail({
          version,
          root: loaded,
          release: null,
          url: null,
          path: null,
          hooks: 0,
          loaded: null,
        }),
      );
      const tree = facts.get(treeId);
      if (tree !== undefined) {
        facts.set(treeId, {
          ...tree,
          value: FactValue.TreeValue({
            digest: f.roots.treeDigestSync(loaded),
          }),
        });
      }
    }
  }
  return {
    host: "codex",
    version: "codex-cli 1.0.0",
    facts,
    offered: new Set(),
    notes: [],
    unknown: [],
    details,
  };
}

/** A runtime validation that accepts every configuration. */
export const noValidation: RuntimeValidator = (_configurations, _roots) =>
  Effect.void;

/** What the host steps run with: host commands, and the lock the Codex runtime step takes. */
export const HOST_LAYERS = Layer.mergeAll(
  CommandRunner.layer,
  ProcessLock.layer,
);

export function owner(f: Fixture): AcceptedInstallations {
  return new AcceptedInstallations(
    setupForPlatform(f.setup, "linux"),
    f.device,
    {
      configurations: f.configurations,
    },
  );
}

/** The owned rows a check reports, as `kind detail`. */
export async function check(f: Fixture): Promise<ReadonlyArray<string>> {
  const result = await Effect.runPromise(
    owner(f).inspect({ codex: observe(f) }, noValidation),
  );
  return result.differences.map((d) => `${d.kind} ${d.detail}`);
}

export function plan(f: Fixture, profile?: HostProfile): Promise<Plan> {
  return Effect.runPromise(
    planSync(f.setup, f.device, {
      profile,
      configurations: f.configurations,
      observations: { codex: observe(f) },
      validate: noValidation,
      approvedHooks: null,
      runtimeMachine: "x86_64",
    }).pipe(Effect.provide(CommandRunner.layer)),
  );
}

export interface Applied {
  readonly plan: Plan;
  readonly held: ReadonlyArray<HeldMoveError>;
  readonly unread: UnreadSources;
  readonly backup: string;
}

/** device_sync.apply's host steps for the plan made now, then the plan made again: what run_apply gives. between runs
 * after prepare and before run, as another program acting while the sync builds. */
export async function sync(
  f: Fixture,
  current?: Plan,
  between?: () => void,
): Promise<Applied> {
  const reviewed = current ?? (await plan(f));
  const operation = new HostApply(
    setupForPlatform(f.setup, "linux"),
    f.device,
    reviewed,
    new PackageBuilder(f.setup, f.roots, f.roots.engine),
    {
      epochNanos: BigInt(Date.now()) * 1_000_000n,
      warn: (line) => {
        f.warnings.push(line);
      },
      held: f.held,
      oldPlugins: oldPlugins(f),
    },
  );
  try {
    await Effect.runPromise(
      Effect.gen(function* () {
        yield* operation.prepare(noValidation);
        between?.();
        yield* operation.run();
      }).pipe(Effect.provide(HOST_LAYERS)),
    );
  } finally {
    operation.close();
  }
  return {
    plan: await plan(f),
    held: [...operation.held],
    unread: operation.unread,
    backup: operation.files.backup,
  };
}

export function oldPlugins(f: Fixture): OldPlugins {
  return new OldPlugins(f.roots, {
    warn: (line) => {
      f.warnings.push(line);
    },
    processes: () => running(f),
  });
}

export function running(f: Fixture): ReadonlyMap<string, CodexProcess> {
  return new Map(
    f.codexProcesses.map((id) => [id, { program: "codex", started: null }]),
  );
}

/** The codex commands the stand-in ran, each as its argument list. */
export function codexCalls(f: Fixture): ReadonlyArray<ReadonlyArray<string>> {
  const log = path.join(f.bin, "codex.log");
  return fs.existsSync(log)
    ? read(log)
        .trim()
        .split("\n")
        .map((line): ReadonlyArray<string> => {
          const parsed: unknown = JSON.parse(line);
          return Array.isArray(parsed) ? parsed.map(String) : [];
        })
    : [];
}

export function receiptPaths(f: Fixture): ReadonlyArray<string> {
  return fs.existsSync(f.receipts)
    ? fs
        .readdirSync(f.receipts)
        .filter((name) => name.endsWith(".json"))
        .sort()
        .map((name) => path.join(f.receipts, name))
    : [];
}

export function receipt(f: Fixture, identity: string): Record<string, unknown> {
  const parsed: unknown = JSON.parse(read(owner(f).receiptPath(identity)));
  if (!isPlainRecord(parsed)) {
    throw new Error(`no receipt for ${identity}`);
  }
  return parsed;
}

/** The trees prepare staged and has not removed. */
export function stagedImages(f: Fixture): ReadonlyArray<string> {
  const scratch = path.join(f.roots.engine, ".sync", "accepted-images");
  return fs.existsSync(scratch) ? fs.readdirSync(scratch).sort() : [];
}

function walk(folder: string): ReadonlyArray<string> {
  if (!fs.existsSync(folder)) {
    return [];
  }
  return fs.readdirSync(folder).flatMap((name) => {
    const full = path.join(folder, name);
    const stat = fs.lstatSync(full);
    return stat.isDirectory() && !stat.isSymbolicLink()
      ? [full, ...walk(full)]
      : [full];
  });
}

/** The replacement work folders on the device that no receipt names as its backup or its pending swap. */
export function unnamedWorkFolders(f: Fixture): ReadonlyArray<string> {
  const named = new Set<string>();
  for (const file of receiptPaths(f)) {
    const value: unknown = JSON.parse(read(file));
    if (!isPlainRecord(value)) {
      continue;
    }
    const accepted = isPlainRecord(value["accepted"]) ? value["accepted"] : {};
    const pending = isPlainRecord(value["pending"]) ? value["pending"] : {};
    for (const held of [
      accepted["backup"],
      pending["staged"],
      pending["displaced"],
    ]) {
      if (typeof held === "string" && held !== "") {
        named.add(path.dirname(held));
      }
    }
  }
  return walk(f.roots.home)
    .filter(
      (full) =>
        path.basename(full).startsWith(".sync-") &&
        fs.lstatSync(full).isDirectory() &&
        !named.has(full),
    )
    .map((full) => path.relative(f.roots.home, full));
}

/** A setting the description manages, written after the plugins: ~/.npmrc. Gives that file. */
export function releaseSetting(f: Fixture): string {
  write(
    path.join(f.dir, "public", "config", "npm", "npmrc.toml"),
    "min-release-age = 3\n",
  );
  f.configurations = true;
  return path.join(f.roots.home, ".npmrc");
}

/** What a sync that stops gives: the text after "Sync stopped:". */
export async function stopped(
  f: Fixture,
  current?: Plan,
  between?: () => void,
): Promise<string> {
  const outcome: unknown = await sync(f, current, between).then(
    () => null,
    (error: unknown) => error,
  );
  if (outcome === null) {
    throw new Error("the sync did not stop");
  }
  const message = field(outcome, "message");
  return typeof message === "string" ? message : JSON.stringify(outcome);
}

/** The value under each key in turn, a name for an object and an index for an array; undefined where there is none. */
export function field(
  value: unknown,
  ...keys: ReadonlyArray<string | number>
): unknown {
  let at: unknown = value;
  for (const key of keys) {
    if (typeof key === "number") {
      const list: ReadonlyArray<unknown> = Array.isArray(at) ? at : [];
      at = list[key];
    } else {
      at =
        typeof at === "object" && at !== null
          ? Object.getOwnPropertyDescriptor(at, key)?.value
          : undefined;
    }
  }
  return at;
}

/** value when it is a plain object, else an empty one. */
export function asRecord(value: unknown): Readonly<Record<string, unknown>> {
  return isPlainRecord(value) ? value : {};
}

/** The AcceptedApply steps alone for the artifacts that are not in step: draft, admit, then apply each, with no
 * host command and no catalog writer. */
export function applyOwned(
  f: Fixture,
  options?: { readonly files?: Files },
): void {
  const writes = new AcceptedApply(owner(f), {
    warn: (line) => {
      f.warnings.push(line);
    },
    held: f.held,
  });
  const files = options?.files ?? new Files(path.join(f.dir, "backup"));
  try {
    const prepared = writes.admit(
      writes.draft(
        { codex: observe(f) },
        new PackageBuilder(f.setup, f.roots, f.roots.engine),
      ),
    );
    for (const token of prepared.artifacts) {
      writes.apply(token, files);
    }
  } finally {
    writes.close();
  }
}
