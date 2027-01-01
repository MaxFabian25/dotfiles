// The apply side of tests/test_accepted_installations.py: what a sync writes into the agent homes, the
// receipts it keeps, the work folders it leaves, and what it refuses to replace. Each sync runs the host
// steps of the plan made just before it, as device_sync.apply does, with a stand-in for the codex CLI.
import { afterEach, describe, expect, spyOn, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { CommandRunner, ProcessLock } from "@dotfiles/platform";
import { Effect, Layer, Result } from "effect";
import {
  AcceptedApply,
  AcceptedInstallations,
  Detail,
  EntrySource,
  FactValue,
  Files,
  HeldMoveError,
  Install,
  PackageBuilder,
  Pin,
  Recipe,
  STEPS,
  applySync,
  bytesDigest,
  computeIntent,
  image,
  planExitCode,
  projectClaude,
  setupForPlatform,
  stopText,
  unreadNotices,
  versionFolder,
  withTemporaryBuilder,
} from "../src/index.ts";
import type {
  BuiltTree,
  Fact,
  Observation,
  Package,
  Plan,
  DeviceRoots,
  Setup,
} from "../src/index.ts";
import { lockHeldText } from "../src/portable.ts";
import { ownPendingWork } from "../src/accepted-installations.ts";
import { bindings, imageDigest } from "../src/installed-image.ts";
import {
  applyOwned,
  asRecord,
  check,
  cleanUp,
  codexCalls,
  field,
  fixture,
  installed,
  kitFolder,
  lockKit,
  noValidation,
  observe,
  owner,
  deniedText,
  plan,
  read,
  receipt,
  receiptPaths,
  running,
  releaseSetting,
  reviseKit,
  reviseLoose,
  stagedImages,
  stopped,
  sync,
  unnamedWorkFolders,
  write,
} from "./apply-fixtures.ts";
import type { Fixture } from "./apply-fixtures.ts";
import { gitIn, repository } from "./pull-fixtures.ts";

afterEach(cleanUp);

const LOOSE = "codex:LOOSE_SKILL:{codex_home}/skills/loose";
const ATTEMPTS = 3;
const realRename = fs.renameSync;
const realRm = fs.rmSync;
const realWrite = fs.writeFileSync;

function accessDenied(source: string, target: string): Error {
  return Object.assign(
    new Error(`EACCES: permission denied, rename '${source}' -> '${target}'`),
    {
      code: "EACCES",
      errno: -13,
      syscall: "rename",
      path: source,
      dest: target,
    },
  );
}

// Moves refused as Windows refuses them while a program holds the folder, each retried ATTEMPTS times;
// atLastAttempt runs at each last refused try. Restore with the returned function.
function refusing(
  f: Fixture,
  refuse: (source: string, target: string) => boolean,
  atLastAttempt?: () => void,
): { readonly refusals: Array<Error>; readonly restore: () => void } {
  f.held = { retries: true, attempts: ATTEMPTS, delaySeconds: 0 };
  const refusals: Array<Error> = [];
  const spy = spyOn(fs, "renameSync").mockImplementation((source, target) => {
    if (!refuse(String(source), String(target))) {
      realRename(source, target);
      return;
    }
    const error = accessDenied(String(source), String(target));
    refusals.push(error);
    if (atLastAttempt !== undefined && refusals.length % ATTEMPTS === 0) {
      atLastAttempt();
    }
    throw error;
  });
  return {
    refusals,
    restore: () => {
      spy.mockRestore();
      f.held = undefined;
    },
  };
}

const movingAside = (tree: string) => (source: string, target: string) =>
  source === tree && path.basename(target) === "displaced";
const movingIntoPlace = (tree: string) => (source: string, target: string) =>
  path.basename(source) === "staged" && target === tree;

// Install, then replace the loose skill once; gives the tree that replacement moved aside.
async function looseBackup(f: Fixture): Promise<string> {
  expect(planExitCode((await sync(f)).plan)).toBe(0);
  reviseLoose(f, "A second loose skill.\n");
  expect(planExitCode((await sync(f)).plan)).toBe(0);
  const skills = path.dirname(f.loose);
  const [work, ...others] = fs
    .readdirSync(skills)
    .filter((name) => name.startsWith(".sync-loose-"));
  expect(others).toEqual([]);
  return path.join(skills, work ?? "", "displaced");
}

// A sync that exits 0; gives the lines it warned.
async function applyReporting(f: Fixture): Promise<ReadonlyArray<string>> {
  f.warnings.length = 0;
  expect(planExitCode((await sync(f)).plan)).toBe(0);
  return [...f.warnings];
}

function editReceipt(
  f: Fixture,
  identity: string,
  change: (value: Record<string, unknown>) => void,
): void {
  const value = receipt(f, identity);
  change(value);
  write(
    path.join(f.receipts, path.basename(receiptFile(f, identity))),
    JSON.stringify(value),
  );
}

function openCodeWorkers() {
  const base = fixture({ plugin: false });
  const f = {
    ...base,
    device: { ...base.device, hosts: [] },
    configurations: true,
  };
  reviseKit(
    f,
    {
      "agents/comment-sicko.md":
        "---\nname: comment-sicko\n---\nReview comments.\n",
      "agents/poteto-agent.md": "---\nname: poteto-agent\n---\nRun the task.\n",
    },
    "1.0.0",
    "pstack",
  );
  const config = path.join(f.dir, "private", "config");
  f.setup = {
    ...f.setup,
    roots: {
      ...f.setup.roots,
      privateRoot: path.join(f.dir, "private", "setup"),
    },
    loose: {},
    rules: null,
  };
  write(
    path.join(config, "opencode", "setup.toml"),
    'enabled = true\nbaseline = "codex"\n',
  );
  write(
    path.join(config, "pstack", "runtime.toml"),
    "spawn_overrides = false\n",
  );
  const file = path.join(f.roots.home, ".config", "opencode", "opencode.json");
  const apply = (worker: string | null, reviewer = "opus@high") => {
    write(
      path.join(config, "pstack", "models.md"),
      [
        "## codex",
        "swarm workers: gpt-5@max",
        "## claude-code",
        "swarm workers: opus@high",
        "## opencode",
        `reviewer: ${reviewer}`,
        ...(worker === null ? [] : [`swarm workers: ${worker}`]),
      ].join("\n"),
    );
    const files = new Files(path.join(f.dir, "backup"));
    applyOwned(f, { files });
    const document = asRecord(JSON.parse(read(file)));
    return { document, agents: asRecord(document["agents"]), files };
  };
  return { apply, file };
}

test.each([
  ["auto", "auto@high", "opus@high"],
  ["parent inheritance", "inherit-parent@high", "opus@high"],
  ["removing the worker line", null, "codex:gpt-5@medium"],
] as const)(
  "OpenCode restores its last named worker after %s",
  (_mode, inherit, reviewer) => {
    const { apply, file } = openCodeWorkers();
    const worker = "codex:gpt-5@max";
    const model = "openai-api/gpt-5#max";
    const name = "pstack-gpt-5-max";
    const initial = apply(worker, reviewer);
    expect(field(initial.agents, name, "model")).toBe(model);
    const local = { model: "custom" };
    const before = JSON.stringify({
      ...initial.document,
      agents: {
        ...initial.agents,
        "pstack-local": local,
        general: { model, description: "Local notes" },
      },
    });
    write(file, before);
    const inherited = apply(inherit, reviewer);
    expect(inherited.files.saved.get(file)).toEqual(
      new TextEncoder().encode(before),
    );
    for (const agent of ["general", "explore", "comment-sicko"]) {
      expect(field(inherited.agents, agent, "model")).toBeUndefined();
    }
    expect(inherited.agents).not.toHaveProperty(name);
    expect(apply(inherit, reviewer).files.changed).toEqual([]);
    const restored = apply(worker, reviewer);
    for (const agent of ["general", "explore", "comment-sicko", name]) {
      expect(field(restored.agents, agent, "model")).toBe(model);
    }
    expect(restored.agents["pstack-local"]).toEqual(local);
    expect(field(restored.agents, "general", "description")).toBe(
      "Local notes",
    );
    expect(apply(worker, reviewer).files.changed).toEqual([]);
  },
);

test("OpenCode keeps a worker that still has a reviewer role", () => {
  const { apply } = openCodeWorkers();
  const worker = "codex:gpt-5@max";
  apply(worker, worker);
  const shared = apply("auto@high", worker);
  expect(field(shared.agents, "pstack-gpt-5-max", "model")).toBe(
    "openai-api/gpt-5#max",
  );
});

test("OpenCode retires an unneeded reviewer only while it matches the receipt", () => {
  const { apply, file } = openCodeWorkers();
  const worker = "codex:gpt-5@max";
  const name = "pstack-opus-high";
  const initial = apply(worker);
  const original = read(file);
  expect(field(initial.agents, name, "model")).toBe(
    "anthropic-api/claude-opus-5-6#high",
  );
  const edited = JSON.stringify({
    ...initial.document,
    agents: { ...initial.agents, [name]: { model: "local override" } },
  });
  write(file, edited);
  expect(() => apply(worker, "auto@high")).toThrow(
    /Unverified existing content|Installed bytes differ/,
  );
  expect(read(file)).toBe(edited);
  write(file, original);
  const retired = apply(worker, "auto@high");
  expect(retired.agents).not.toHaveProperty(name);
  expect(apply(worker, "auto@high").files.changed).toEqual([]);
  expect(apply(worker).agents).toEqual(initial.agents);
});

// A device that takes its mise file from the public repository, and the pull of one release of that file.
function misePins() {
  const base = fixture({ plugin: false });
  const f = {
    ...base,
    device: { ...base.device, hosts: [] },
    configurations: true,
  };
  f.setup = { ...f.setup, loose: {}, rules: null };
  const file = path.join(f.roots.home, ".config", "mise", "config.toml");
  const release = (
    tools: ReadonlyArray<string>,
    rest: ReadonlyArray<string> = [],
  ) => {
    write(
      path.join(f.dir, "public", "config", "mise", "config.toml"),
      ["[tools]", ...tools, "", ...rest].join("\n"),
    );
  };
  const apply = () => {
    const files = new Files(path.join(f.dir, "backup"));
    applyOwned(f, { files });
    return files;
  };
  return { f, file, release, apply };
}

const MISE_BEFORE = [
  'go = "1.27.4"',
  'stripe = "1.57.0"',
  'powershell = { version = "7.6.9", os = ["macos"] }',
  'actionlint = { version = "1.7.12", os = ["linux", "macos"] }',
];

test("a tool pin that a release drops leaves the mise file, written as a line or as a table, and the machine's own keys stay", async () => {
  const { f, file, release, apply } = misePins();
  release(MISE_BEFORE);
  apply();
  // The same pins as mise itself rewrites them, beside a tool and a setting that only this machine has.
  write(
    file,
    [
      "[tools]",
      'go = "1.27.4" # keep',
      'stripe = "1.57.0"',
      'mine = "2.0.0"',
      "",
      "[tools.powershell]",
      'version = "7.6.9"',
      'os = ["macos"]',
      "",
      "[tools.actionlint]",
      'version = "1.7.12"',
      'os = ["linux", "macos"]',
      "",
      "[settings]",
      "lockfile = true",
      "",
    ].join("\n"),
  );
  expect(await check(f)).toEqual([]);

  release([MISE_BEFORE[0] ?? "", MISE_BEFORE[3] ?? ""]);
  expect(await check(f)).toEqual([
    "changed configuration:mise-tools: Prepare the reviewed desired image",
  ]);
  apply();
  const pulled = [
    "[tools]",
    'go = "1.27.4" # keep',
    'mine = "2.0.0"',
    "",
    "[tools.actionlint]",
    'version = "1.7.12"',
    'os = ["linux", "macos"]',
    "",
    "[settings]",
    "lockfile = true",
    "",
  ].join("\n");
  expect(read(file)).toBe(pulled);
  expect(await check(f)).toEqual([]);
  expect(apply().changed).toEqual([]);

  // The dropped key is the machine's own from here on, at any version, and later releases leave it alone.
  const own = pulled.replace("mine =", 'stripe = "9.0.0"\nmine =');
  write(file, own);
  expect(await check(f)).toEqual([]);
  release(['go = "1.27.5"', MISE_BEFORE[3] ?? ""]);
  apply();
  expect(read(file)).toBe(own.replace("1.27.4", "1.27.5"));
  expect(await check(f)).toEqual([]);
});

// mise reads no file with an empty [env._.path], so a header that stayed would leave the machine without its tools.
test.each([
  {
    order: "after [env]",
    // The comments are the machine's own copy of the release's, and the one above [settings] is not the block's.
    before: [
      "[env]",
      'BASH_ENV = "x"',
      "",
      "# Keep the selected npm first.",
      "# A second line about it.",
      "[env._.path]",
      'path = ["npm"]',
      "tools = true",
      "# Only here.",
      "[settings]",
      "lockfile = true",
      "",
    ],
    after: [
      "[env]",
      'BASH_ENV = "x"',
      "",
      "# Only here.",
      "[settings]",
      "lockfile = true",
      "",
    ],
  },
  {
    order: "before [env]",
    before: [
      "[env._.path]",
      'path = ["npm"]',
      "tools = true",
      "",
      "[env]",
      'BASH_ENV = "x"',
      "",
    ],
    after: ["[env]", 'BASH_ENV = "x"', ""],
  },
  {
    order: "with a key of the machine's own",
    before: [
      "[env._.path]",
      'path = ["npm"]',
      "tools = true",
      "mine = 1",
      "",
      "[env]",
      'BASH_ENV = "x"',
      "",
    ],
    after: ["[env._.path]", "mine = 1", "", "[env]", 'BASH_ENV = "x"', ""],
  },
  {
    order: "at the end, with a comment under it",
    before: [
      "[env]",
      'BASH_ENV = "x"',
      "",
      "[env._.path]",
      'path = ["npm"]',
      "tools = true",
      "# About the block.",
      "",
    ],
    after: ["[env]", 'BASH_ENV = "x"', "", ""],
  },
  {
    order: "beside a block of the machine's own",
    before: [
      "[env._.path]",
      'path = ["npm"]',
      "tools = true",
      "",
      "[env._.mine]",
      "kept = 1",
      "",
      "[env]",
      'BASH_ENV = "x"',
      "",
    ],
    after: ["[env._.mine]", "kept = 1", "", "[env]", 'BASH_ENV = "x"', ""],
  },
])(
  "a settings block that a release drops leaves the mise file with its header, $order",
  async ({ before, after }) => {
    const { f, file, release, apply } = misePins();
    const pins = ['node = "26.15.1"'];
    const env = ["[env]", 'BASH_ENV = "x"', ""];
    release(pins, [
      ...env,
      "[env._.path]",
      'path = ["npm"]',
      "tools = true",
      "",
    ]);
    apply();
    write(file, ["[tools]", ...pins, "", ...before].join("\n"));
    expect(await check(f)).toEqual([]);
    release(pins, env);
    apply();
    expect(read(file)).toBe(["[tools]", ...pins, "", ...after].join("\n"));
    expect(await check(f)).toEqual([]);
    expect(apply().changed).toEqual([]);
  },
);

test("a dropped tool pin that this machine changed stops the sync and stays", async () => {
  const { f, file, release, apply } = misePins();
  release(MISE_BEFORE);
  apply();
  const original = read(file);
  const edited = original.replace('"1.57.0"', '"1.40.0"');
  write(file, edited);
  release(MISE_BEFORE.slice(0, 1));
  expect(await check(f)).toEqual([
    `local-edit configuration:mise-tools: Unverified existing content preserved: configuration:mise-tools at ${file}, which holds something that neither a receipt nor the release accounts for · ${STEPS.setBack(file, [["tools.stripe", '"1.57.0"']])}`,
  ]);
  expect(apply).toThrow(/Unverified existing content/);
  expect(read(file)).toBe(edited);
  write(file, original);
  apply();
  expect(read(file)).toBe('[tools]\ngo = "1.27.4"\n');
});

/** The files in which OpenCode, Antigravity and one Antigravity profile of T3 keep their servers. */
function serverLists() {
  const { f, apply } = projectionRetirementFixture();
  const config = path.join(f.dir, "private", "config");
  const driver = path.join(
    f.dir,
    "bin",
    process.platform === "win32" ? "cua-driver.exe" : "cua-driver",
  );
  write(driver, "#!/bin/sh\n");
  fs.chmodSync(driver, 0o755);
  /** What agents without the server call instead. */
  const wrapper = path.join(f.roots.home, ".local/bin/cua-driver-defaults");
  write(wrapper, "");
  write(
    path.join(config, "mcp-tool-filters", "filters.json"),
    '{"claude_deny_rules":[],"cua_browser_tools":["page"]}',
  );
  const profile = path.join(
    f.roots.home,
    ".t3/userdata/providers/antigravity/one/config",
  );
  fs.mkdirSync(profile, { recursive: true });
  const files = [
    [path.join(f.roots.home, ".config/opencode/opencode.json"), "mcp"],
    [path.join(f.roots.home, ".gemini/config/mcp_config.json"), "mcpServers"],
    [path.join(profile, "mcp_config.json"), "mcpServers"],
  ] as const;
  /** A pull with this line in both setups. */
  const pull = (line: string) => {
    for (const app of ["opencode", "antigravity"]) {
      write(
        path.join(config, app, "setup.toml"),
        `enabled = true\nbaseline = "codex"\nhooks = true\n${line}\n`,
      );
    }
    const savedPath = process.env["PATH"];
    process.env["PATH"] =
      `${path.dirname(driver)}${path.delimiter}${savedPath ?? ""}`;
    try {
      return apply();
    } finally {
      process.env["PATH"] = savedPath;
    }
  };
  return { files, pull, wrapper };
}

test("an empty mcp list takes the cua-driver server out of OpenCode and Antigravity, and nothing else", () => {
  const { files, pull } = serverLists();
  const servers = () =>
    files.map(([file, key]) =>
      Object.keys(asRecord(field(JSON.parse(read(file)), key))).join(),
    );
  for (const [file, key] of files) {
    write(file, JSON.stringify({ [key]: { mine: { command: "npx" } } }));
  }
  const both = files.map(() => "mine,cua-driver");
  pull('mcp = ["cua-driver"]');
  expect(servers()).toEqual(both);
  pull("mcp = []");
  expect(servers()).toEqual(files.map(() => "mine"));
  expect(pull("mcp = []").changed).toEqual([]);
  pull('mcp = ["cua-driver"]');
  expect(servers()).toEqual(both);
  // Without the key, the servers are the machine's own.
  pull("");
  expect(servers()).toEqual(both);
});

test("an empty mcp list keeps the server until the wrapper that agents call instead is there", () => {
  const { files, pull, wrapper } = serverLists();
  const servers = () =>
    files.map(([file, key]) =>
      Object.keys(asRecord(field(JSON.parse(read(file)), key) ?? {})).join(),
    );
  const [, , profile] = files;
  write(profile[0], JSON.stringify({ [profile[1]]: {} }));
  fs.rmSync(wrapper);
  pull('mcp = ["cua-driver"]');
  const both = files.map(() => "cua-driver");
  expect(servers()).toEqual(both);
  pull("mcp = []");
  expect(servers()).toEqual(both);
  write(wrapper, "");
  pull("mcp = []");
  expect(servers()).toEqual(files.map(() => ""));
});

test("an empty mcp list makes no Antigravity server file on a machine that has none", () => {
  const { files, pull } = serverLists();
  pull("mcp = []");
  expect(files.map(([file]) => fs.existsSync(file))).toEqual([
    true,
    false,
    false,
  ]);
  expect(pull("mcp = []").changed).toEqual([]);
});

function projectionRetirementFixture() {
  const f = fixture({ plugin: false });
  const privateRoot = path.join(f.dir, "private", "setup");
  const config = path.join(path.dirname(privateRoot), "config");
  const antigravity = path.join(config, "antigravity");
  const opencode = path.join(config, "opencode");
  for (const dir of [antigravity, opencode]) {
    write(
      path.join(dir, "setup.toml"),
      'enabled = true\nbaseline = "codex"\nhooks = true\n',
    );
  }
  write(
    path.join(antigravity, "hooks.json"),
    '{"main":{"PreToolUse":[{"matcher":"*","hooks":[{"command":"{python} -I \\"{adapter}\\" pre-tool-use"}]}]}}',
  );
  write(path.join(antigravity, "hook-adapter.sh"), "#!/bin/sh\n");
  write(path.join(opencode, "runtime"), "#!/bin/sh\n");
  write(
    path.join(opencode, "runtime.toml"),
    'vault_reference = "op://Agents/example/credential"\nmodel = "anthropic-api/claude-opus-5-6"\n',
  );
  write(
    path.join(opencode, "credentials.js.in"),
    "Bun.spawn(__DOTFILES_CREDENTIAL_HELPER__);\n",
  );
  write(
    path.join(opencode, "guards.js.in"),
    "const ADAPTER = __DOTFILES_HOOK_ADAPTER__; const HOOKS = __DOTFILES_PRE_TOOL_HOOKS__;\n",
  );

  const setup = {
    ...f.setup,
    roots: { ...f.setup.roots, privateRoot },
    loose: {},
    rules: null,
  };
  const device = { ...f.device, hosts: [] };
  const owner = () => new AcceptedInstallations(setup, device);
  const old = [
    [
      "configuration:antigravity-hook-adapter",
      path.join(f.roots.home, ".gemini", "config", "hook-adapter.py"),
    ],
    [
      "configuration:opencode-hook-adapter",
      path.join(f.roots.home, ".config", "opencode", "hook-adapter.py"),
    ],
    [
      "configuration:opencode-runtime",
      path.join(f.roots.home, ".config", "opencode", "runtime.py"),
    ],
  ] as const;
  const legacy = "# previous projection\n";
  const acceptLegacy = (identity: string, destination: string) => {
    write(destination, legacy);
    write(
      owner().receiptPath(identity),
      JSON.stringify({
        schema: 1,
        identity,
        accepted: {
          path: destination,
          image: image(destination),
          intent: bytesDigest(legacy),
          bindings: bindings([destination]),
        },
      }),
    );
  };
  const apply = () => {
    const writes = new AcceptedApply(owner());
    const files = new Files(
      fs.mkdtempSync(path.join(f.dir, "projection-backup-")),
    );
    try {
      const prepared = writes.admit(
        writes.draft({}, new PackageBuilder(setup, f.roots, f.roots.engine)),
      );
      for (const token of prepared.artifacts) {
        writes.apply(token, files);
      }
    } finally {
      writes.close();
    }
    return files;
  };
  return { f, setup, old, legacy, owner, acceptLegacy, apply };
}

/** What a trial run would build here, and the reason why it can't, or null. */
function trial(setup: Setup, roots: DeviceRoots, owned: AcceptedInstallations) {
  const writes = new AcceptedApply(owned);
  const needed = writes.unbuilt({});
  const done = Effect.runSync(
    Effect.result(
      withTemporaryBuilder(setup, roots, (builder) => {
        writes.rehearseBuilds(needed, builder);
      }),
    ),
  );
  return {
    needed: needed.map(({ identity }) => identity),
    reason: Result.isFailure(done) ? done.failure.message : null,
  };
}

test("a trial run builds only what the device has not accepted, and writes nothing where the sync does", async () => {
  const { f, setup, owner: owned, apply } = projectionRetirementFixture();
  const files = () =>
    new Set(fs.readdirSync(f.dir, { recursive: true, encoding: "utf8" }));
  const before = files();
  expect(trial(setup, f.roots, owned())).toEqual({
    needed: ["opencode:projection", "antigravity:projection"],
    reason: null,
  });
  expect(files()).toEqual(before);
  apply();
  expect(trial(setup, f.roots, owned()).needed).toEqual([]);

  const plugin = fixture();
  expect(trial(plugin.setup, plugin.roots, owner(plugin))).toEqual({
    needed: ["plugin:codex:kit@personal"],
    reason: null,
  });
  // The build is the locked tree here, and only what this device puts on top of it fails.
  const { setup: released } = plugin;
  const { kit } = released.packages;
  if (kit === undefined) throw new Error("Missing kit fixture");
  plugin.setup = {
    ...released,
    noteRules: [{ match: "(", note: "a pattern that nothing can read" }],
    packages: { kit: { ...kit, toolNotes: "apply" } },
  };
  expect(trial(plugin.setup, plugin.roots, owner(plugin)).reason).toContain(
    "regular expression",
  );
  plugin.setup = released;
  await sync(plugin);
  expect(trial(plugin.setup, plugin.roots, owner(plugin)).needed).toEqual([]);
});

test("projection cutover retires receipted helpers and preserves unowned or edited files", () => {
  const { old, legacy, acceptLegacy, apply } = projectionRetirementFixture();
  acceptLegacy(...old[0]);
  acceptLegacy(...old[1]);
  write(old[1][1], "# local edit\n");
  write(old[2][1], legacy);

  const first = apply();
  expect(fs.existsSync(old[0][1])).toBe(false);
  expect(first.saved.get(old[0][1])).toEqual(new TextEncoder().encode(legacy));
  expect(first.changed).toContain(old[0][1]);
  expect(read(old[1][1])).toBe("# local edit\n");
  expect(read(old[2][1])).toBe(legacy);

  // A file added after retirement stays unowned, even if it matches the former bytes.
  write(old[0][1], legacy);
  write(old[1][1], legacy);
  acceptLegacy(...old[2]);
  apply();
  expect(read(old[0][1])).toBe(legacy);
  expect(fs.existsSync(old[1][1])).toBe(false);
  expect(fs.existsSync(old[2][1])).toBe(false);
  expect(apply().changed).toEqual([]);
});

test("projection retirement reports a corrupt legacy receipt as incomplete", () => {
  const { old, owner, acceptLegacy } = projectionRetirementFixture();
  const [identity, destination] = old[0];
  acceptLegacy(identity, destination);
  const installations = owner();
  const receiptPath = installations.receiptPath(identity);
  write(receiptPath, "{broken");
  write(destination, "# the user's own\n");

  const { differences } = Effect.runSync(
    installations.inspect({}, noValidation),
  );
  const difference = differences.find((row) =>
    row.detail?.startsWith(`${identity}: `),
  );
  expect(difference).toMatchObject({ kind: "incomplete", key: null });
  // The release has no file there, so the user's own can stay.
  expect(difference?.detail).toEndWith(STEPS.moveAside(receiptPath));
  expect(difference?.detail).not.toContain(destination);
});

test.each(["active", "retired"] as const)(
  "projection retirement handles a parent binding change when the helper is %s",
  (state) => {
    const { f, old, owner, acceptLegacy, apply } =
      projectionRetirementFixture();
    const [identity, destination] = old[0];
    acceptLegacy(identity, destination);
    if (state === "retired") {
      apply();
      expect(fs.existsSync(destination)).toBe(false);
      expect(owner().accepted(identity)?.image).toEqual({ kind: "absent" });
    }

    const parent = path.dirname(destination);
    const moved = path.join(f.dir, "moved-antigravity-config");
    fs.renameSync(parent, moved);
    fs.symlinkSync(moved, parent, "junction");

    const { differences } = Effect.runSync(owner().inspect({}, noValidation));
    const difference = differences.find((row) =>
      row.detail?.startsWith(`${identity}: `),
    );
    if (state === "active") {
      expect(difference).toMatchObject({ kind: "local-edit", key: null });
    } else {
      expect(difference).toBeUndefined();
    }
  },
);

function receiptFile(f: Fixture, identity: string): string {
  const found = receiptPaths(f).find((file) => {
    const value: unknown = JSON.parse(read(file));
    return (
      typeof value === "object" &&
      value !== null &&
      "identity" in value &&
      value.identity === identity
    );
  });
  if (found === undefined) {
    throw new Error(`no receipt for ${identity}`);
  }
  return found;
}

function record(value: Record<string, unknown>, key: string) {
  const found = value[key];
  if (typeof found !== "object" || found === null || Array.isArray(found)) {
    throw new Error(`no ${key} record`);
  }
  return Object.fromEntries(Object.entries(found));
}

function pendingOf(f: Fixture, identity: string): Record<string, unknown> {
  return record(receipt(f, identity), "pending");
}

function workFolders(f: Fixture): ReadonlyArray<string> {
  const skills = path.dirname(f.loose);
  return fs.existsSync(skills)
    ? fs
        .readdirSync(skills)
        .filter((name) => name.startsWith(".sync-loose-"))
        .map((name) => path.join(skills, name))
    : [];
}

const skillText = (f: Fixture) => read(path.join(f.loose, "SKILL.md"));

describe("a sync", () => {
  test("installs the plugin, the loose skill and the rules, then leaves nothing to do (test_install_then_strict_noop_and_complete_manifest)", async () => {
    const f = fixture();
    const first = await sync(f);
    expect(planExitCode(first.plan)).toBe(0);
    expect(skillText(f)).toBe("A loose skill.\n");
    expect(read(f.rules)).toBe("Managed rules.\n");
    expect(receiptPaths(f).length).toBe(3);
    expect(await check(f)).toEqual([]);
  });

  test("removes the plugin trees it staged (test_a_sync_removes_the_plugin_trees_it_staged)", async () => {
    const f = fixture();
    await sync(f);
    expect(stagedImages(f)).toEqual([]);
  });

  test("that fails removes the plugin trees it staged (test_a_sync_that_fails_removes_the_plugin_trees_it_staged)", async () => {
    const f = fixture();
    write(path.join(f.bin, "fail"), "plugin add");
    expect(await stopped(f)).toContain(
      `codex plugin add kit@personal failed: the stand-in was told to fail · ${STEPS.fixSaid("Codex")}`,
    );
    expect(stagedImages(f)).toEqual([]);
  });

  test("that stops while preparing removes the plugin trees it staged (test_a_sync_that_stops_while_preparing_removes_the_plugin_trees_it_staged)", async () => {
    const f = fixture();
    await sync(f);
    reviseKit(f, { "ordinary.txt": "second release bytes\n" });
    reviseLoose(f, "A second loose skill.\n");
    const current = await plan(f);
    // After the plan, while the sync builds the plugin.
    write(path.join(f.loose, "SKILL.md"), "My local edit.\n");
    expect(await stopped(f, current)).toContain(
      `Unverified existing content preserved: ${LOOSE}`,
    );
    expect(stagedImages(f)).toEqual([]);
  });

  test("replacements leave only the work folder a receipt names (test_replacements_leave_only_the_work_folder_a_receipt_names)", async () => {
    const f = fixture();
    await sync(f);
    expect(unnamedWorkFolders(f)).toEqual([]);
    for (const text of ["A second loose skill.\n", "A third loose skill.\n"]) {
      reviseLoose(f, text);
      expect(planExitCode((await sync(f)).plan)).toBe(0);
      expect(skillText(f)).toBe(text);
      expect(unnamedWorkFolders(f)).toEqual([]);
    }
    expect(
      workFolders(f).map((work) =>
        read(path.join(work, "displaced", "SKILL.md")),
      ),
    ).toEqual(["A second loose skill.\n"]);
  });

  test("a replacement stopped after its swap finishes with its backup named (test_a_replacement_stopped_after_its_swap_finishes_with_its_backup_named)", async () => {
    const f = fixture();
    await looseBackup(f);
    reviseLoose(f, "A third loose skill.\n");
    const spy = spyOn(fs, "renameSync").mockImplementation((source, target) => {
      realRename(source, target);
      if (path.basename(String(source)) === "staged") {
        throw new Error("after the swap");
      }
    });
    try {
      expect(await stopped(f)).toContain("after the swap");
    } finally {
      spy.mockRestore();
    }
    expect(planExitCode((await sync(f)).plan)).toBe(0);
    expect(unnamedWorkFolders(f)).toEqual([]);
    expect(
      workFolders(f).map((work) =>
        read(path.join(work, "displaced", "SKILL.md")),
      ),
    ).toEqual(["A second loose skill.\n"]);
  });

  test.skipIf(process.platform === "win32")(
    "keeps each receipt readable by the user alone",
    async () => {
      const f = fixture();
      await looseBackup(f);
      const modes = receiptPaths(f).map(
        (file) => fs.statSync(file).mode & 0o777,
      );
      expect(modes).toEqual([0o600, 0o600, 0o600]);
    },
  );

  test("stops on an edit made while it prepares, before any host command runs, and keeps the edit", async () => {
    const f = fixture();
    const current = await plan(f);
    const calls = codexCalls(f).length;
    const edited = path.join(f.loose, "SKILL.md");
    expect(
      await stopped(f, current, () => {
        write(edited, "Written by hand during the sync.\n");
      }),
    ).toBe(
      `Changed after preparation: ${LOOSE} at ${f.loose} · ${STEPS.pullAgain()}`,
    );
    expect(codexCalls(f).slice(calls)).toEqual([]);
    expect(read(edited)).toBe("Written by hand during the sync.\n");
  });

  test.skipIf(process.platform === "win32")(
    "stops when the skills folder becomes a link while it records the pending replacement, and writes nothing through it",
    async () => {
      const f = fixture();
      expect(planExitCode((await sync(f)).plan)).toBe(0);
      reviseLoose(f, "A second loose skill.\n");
      const file = receiptFile(f, LOOSE);
      const skills = path.dirname(f.loose);
      const moved = path.join(f.roots.codexHome, "skills-moved");
      let linked = false;
      const spy = spyOn(fs, "renameSync").mockImplementation(
        (source, target) => {
          realRename(source, target);
          if (!linked && String(target) === file) {
            linked = true;
            realRename(skills, moved);
            fs.symlinkSync(moved, skills);
          }
        },
      );
      try {
        expect(await stopped(f)).toBe(
          `Path binding changed after preparation: ${LOOSE} at ${f.loose} · ${STEPS.pullAgain()}`,
        );
      } finally {
        spy.mockRestore();
      }
      expect(linked).toBe(true);
      expect(read(path.join(moved, "loose", "SKILL.md"))).toBe(
        "A loose skill.\n",
      );
    },
  );

  test("stops when the tree it moved into place changes before it is checked, and keeps the change", async () => {
    const f = fixture();
    expect(planExitCode((await sync(f)).plan)).toBe(0);
    reviseLoose(f, "A second loose skill.\n");
    const spy = spyOn(fs, "renameSync").mockImplementation((source, target) => {
      realRename(source, target);
      if (
        path.basename(String(source)) === "staged" &&
        String(target) === f.loose
      ) {
        realWrite(
          path.join(f.loose, "SKILL.md"),
          "Written by hand during the sync.\n",
        );
      }
    });
    try {
      expect(await stopped(f)).toBe(
        `Effective output failed verification: ${LOOSE} at ${f.loose} · ${STEPS.moveAside(f.loose)}`,
      );
    } finally {
      spy.mockRestore();
    }
    expect(skillText(f)).toBe("Written by hand during the sync.\n");
  });
});

describe("the backup of the tree before", () => {
  test("goes when the destination already holds the new release (test_a_destination_that_already_holds_the_new_release_drops_the_backup_of_the_one_before)", async () => {
    const f = fixture();
    const backup = await looseBackup(f);
    reviseLoose(f, "A third loose skill.\n");
    write(path.join(f.loose, "SKILL.md"), "A third loose skill.\n");
    expect(planExitCode((await sync(f)).plan)).toBe(0);
    expect(fs.existsSync(path.dirname(backup))).toBe(false);
    expect(unnamedWorkFolders(f)).toEqual([]);
  });

  test("goes when the destination went missing, which is created again (test_a_destination_that_went_missing_is_created_again_without_the_backup_of_the_tree_before)", async () => {
    const f = fixture();
    const backup = await looseBackup(f);
    fs.rmSync(f.loose, { recursive: true });
    expect(planExitCode((await sync(f)).plan)).toBe(0);
    expect(skillText(f)).toBe("A second loose skill.\n");
    expect(fs.existsSync(path.dirname(backup))).toBe(false);
    expect(unnamedWorkFolders(f)).toEqual([]);
  });

  test("in a work folder that is a link stays with the tree it points to (test_a_work_folder_that_is_a_link_stays_with_the_tree_it_points_to)", async () => {
    const f = fixture();
    const work = path.dirname(await looseBackup(f));
    const outside = path.join(f.dir, "outside");
    fs.renameSync(work, outside);
    fs.symlinkSync(outside, work);
    reviseLoose(f, "A third loose skill.\n");
    expect(await applyReporting(f)).toEqual([
      `Work folder left in place: ${work}: it is not one of ${f.loose}'s work folders`,
    ]);
    expect(fs.lstatSync(work).isSymbolicLink()).toBe(true);
    expect(read(path.join(outside, "displaced", "SKILL.md"))).toBe(
      "A loose skill.\n",
    );
  });

  test("in a work folder that holds anything else stays (test_a_work_folder_that_holds_anything_else_stays)", async () => {
    const f = fixture();
    const backup = await looseBackup(f);
    const note = write(path.join(path.dirname(backup), "note.txt"), "mine");
    reviseLoose(f, "A third loose skill.\n");
    expect(await applyReporting(f)).toEqual([
      `Work folder left in place: ${path.dirname(backup)}: it holds more than the tree`,
    ]);
    expect(read(note)).toBe("mine");
    expect(read(path.join(backup, "SKILL.md"))).toBe("A loose skill.\n");
  });

  test("a receipt names outside its own work folders is not removed (test_a_receipt_that_names_a_backup_outside_its_own_work_folders_removes_nothing)", async () => {
    const f = fixture();
    const skills = path.dirname(path.dirname(await looseBackup(f)));
    const name = `.sync-loose-${"ab".repeat(16)}`;
    const cases: ReadonlyArray<readonly [string, string]> = [
      [
        "under another folder",
        path.join(f.dir, "elsewhere", name, "displaced"),
      ],
      [
        "of another skill",
        path.join(skills, `.sync-other-${"ab".repeat(16)}`, "displaced"),
      ],
      [
        "with a short suffix",
        path.join(skills, ".sync-loose-abcd", "displaced"),
      ],
      ["holding another name", path.join(skills, name, "kept")],
    ];
    for (const [label, named] of cases) {
      editReceipt(f, LOOSE, (value) => {
        const accepted = record(value, "accepted");
        // A copy of the recorded backup, so that only the folder's place and name keep it.
        fs.cpSync(String(accepted["backup"]), named, { recursive: true });
        value["accepted"] = { ...accepted, backup: named };
      });
      reviseLoose(f, `A loose skill ${label}.\n`);
      expect(await applyReporting(f)).toContain(
        `Work folder left in place: ${path.dirname(named)}: it is not one of ${f.loose}'s work folders`,
      );
      expect(fs.existsSync(path.join(named, "SKILL.md"))).toBe(true);
    }
  });

  test("edited after its swap stays when its receipt stops naming it (test_a_backup_edited_after_its_swap_stays_when_its_receipt_stops_naming_it)", async () => {
    const f = fixture();
    const backup = await looseBackup(f);
    write(path.join(backup, "SKILL.md"), "My edit in the backup.\n");
    reviseLoose(f, "A third loose skill.\n");
    expect(await applyReporting(f)).toEqual([
      `Work folder left in place: ${path.dirname(backup)}: its tree is not the one its record holds`,
    ]);
    expect(skillText(f)).toBe("A third loose skill.\n");
    expect(read(path.join(backup, "SKILL.md"))).toBe(
      "My edit in the backup.\n",
    );
    expect(unnamedWorkFolders(f)).toEqual([
      path.relative(f.roots.home, path.dirname(backup)),
    ]);
  });

  test("replaced by a file stays and is reported (test_a_file_where_the_backup_was_stays_and_is_reported)", async () => {
    const f = fixture();
    const backup = await looseBackup(f);
    fs.rmSync(backup, { recursive: true });
    write(backup, "mine");
    reviseLoose(f, "A third loose skill.\n");
    expect(await applyReporting(f)).toEqual([
      `Work folder left in place: ${path.dirname(backup)}: its tree is not the one its record holds`,
    ]);
    expect(read(backup)).toBe("mine");
  });

  test("that gained a file after its swap stays (test_a_backup_that_gained_a_file_after_its_swap_stays)", async () => {
    const f = fixture();
    const backup = await looseBackup(f);
    write(path.join(backup, "mine.txt"), "mine");
    reviseLoose(f, "A third loose skill.\n");
    const [line] = await applyReporting(f);
    expect(line).toStartWith(
      `Work folder left in place: ${path.dirname(backup)}: `,
    );
    expect(read(path.join(backup, "mine.txt"))).toBe("mine");
  });

  test("named in a work folder holding another tree is not removed (test_a_receipt_that_names_a_work_folder_holding_another_tree_removes_nothing)", async () => {
    const f = fixture();
    const skills = path.dirname(path.dirname(await looseBackup(f)));
    const other = path.join(
      skills,
      `.sync-loose-${"ab".repeat(16)}`,
      "displaced",
    );
    write(path.join(other, "SKILL.md"), "mine");
    editReceipt(f, LOOSE, (value) => {
      value["accepted"] = { ...record(value, "accepted"), backup: other };
    });
    reviseLoose(f, "A third loose skill.\n");
    const [line] = await applyReporting(f);
    expect(line).toStartWith(
      `Work folder left in place: ${path.dirname(other)}: `,
    );
    expect(read(path.join(other, "SKILL.md"))).toBe("mine");
  });

  test("recorded without its image stays and is reported (test_a_backup_recorded_without_its_image_stays_and_is_reported)", async () => {
    const f = fixture();
    const backup = await looseBackup(f);
    editReceipt(f, LOOSE, (value) => {
      const { backup_image: _dropped, ...rest } = record(value, "accepted");
      value["accepted"] = rest;
    });
    reviseLoose(f, "A third loose skill.\n");
    expect(await applyReporting(f)).toEqual([
      `Work folder left in place: ${path.dirname(backup)}: its record holds no image of the tree`,
    ]);
    expect(read(path.join(backup, "SKILL.md"))).toBe("A loose skill.\n");
    expect(unnamedWorkFolders(f)).toEqual([
      path.relative(f.roots.home, path.dirname(backup)),
    ]);
  });

  test("whose recorded image is no image of a tree stays and is reported (test_a_backup_whose_recorded_image_is_no_image_of_a_tree_stays_and_is_reported)", async () => {
    const f = fixture();
    let backup = await looseBackup(f);
    const malformed: ReadonlyArray<unknown> = [
      {},
      "x",
      { entries: {} },
      { kind: "tree", entries: [] },
    ];
    for (const [number, image] of malformed.entries()) {
      editReceipt(f, LOOSE, (value) => {
        value["accepted"] = {
          ...record(value, "accepted"),
          backup_image: image,
        };
      });
      reviseLoose(f, `Loose skill ${String(number)}.\n`);
      expect(await applyReporting(f)).toEqual([
        `Work folder left in place: ${path.dirname(backup)}: its record holds no image of the tree`,
      ]);
      expect(fs.existsSync(path.join(backup, "SKILL.md"))).toBe(true);
      backup = String(record(receipt(f, LOOSE), "accepted")["backup"]);
    }
  });

  test("in a work folder that cannot be removed is reported and the rest of the release applies (test_a_work_folder_that_cannot_be_removed_is_reported_and_the_rest_of_the_release_applies)", async () => {
    const f = fixture();
    const work = path.dirname(await looseBackup(f));
    reviseLoose(f, "A third loose skill.\n");
    f.setup = {
      ...f.setup,
      rules: {
        text: new TextEncoder().encode("Revised rules.\n"),
        digest: `sha256:${new Bun.CryptoHasher("sha256").update("Revised rules.\n").digest("hex")}`,
      },
    };
    const spy = spyOn(fs, "rmSync").mockImplementation((target, options) => {
      if (String(target) === work) {
        throw Object.assign(new Error("EACCES: permission denied"), {
          code: "EACCES",
          errno: -13,
          syscall: "rmdir",
          path: work,
        });
      }
      realRm(target, options);
    });
    let lines: ReadonlyArray<string>;
    try {
      lines = await applyReporting(f);
    } finally {
      spy.mockRestore();
    }
    expect(skillText(f)).toBe("A third loose skill.\n");
    expect(read(f.rules)).toBe("Revised rules.\n");
    expect(read(path.join(work, "displaced", "SKILL.md"))).toBe(
      "A loose skill.\n",
    );
    expect(lines).toEqual([
      `Work folder left in place: ${work}: ${deniedText(work)}`,
    ]);
  });

  test("a run that stops while removing it leaves it for the next run to remove (test_a_run_that_stops_while_removing_the_old_backup_leaves_it_for_the_next_run_to_remove)", async () => {
    const f = fixture();
    const work = path.dirname(await looseBackup(f));
    reviseLoose(f, "A third loose skill.\n");
    const spy = spyOn(fs, "rmSync").mockImplementation((target, options) => {
      if (String(target) === work) {
        throw new Error("stopped during the removal");
      }
      realRm(target, options);
    });
    try {
      expect(await stopped(f)).toContain("stopped during the removal");
    } finally {
      spy.mockRestore();
    }
    expect(unnamedWorkFolders(f)).toEqual([]);
    expect(planExitCode((await sync(f)).plan)).toBe(0);
    expect(fs.existsSync(work)).toBe(false);
    expect(unnamedWorkFolders(f)).toEqual([]);
    expect(
      workFolders(f).map((folder) =>
        read(path.join(folder, "displaced", "SKILL.md")),
      ),
    ).toEqual(["A second loose skill.\n"]);
  });

  test("a run that stops while removing the folder of a replacement that moved nothing aside leaves it named (test_a_run_that_stops_while_removing_the_folder_of_a_replacement_that_moved_nothing_aside_leaves_it_named)", async () => {
    const f = fixture();
    const spy = spyOn(fs, "rmSync").mockImplementation((target, options) => {
      if (path.basename(String(target)).startsWith(".sync-loose-")) {
        throw new Error("stopped during the removal");
      }
      realRm(target, options);
    });
    try {
      expect(await stopped(f)).toContain("stopped during the removal");
    } finally {
      spy.mockRestore();
    }
    expect(workFolders(f).length).toBe(1);
    expect(unnamedWorkFolders(f)).toEqual([]);
    expect(planExitCode((await sync(f)).plan)).toBe(0);
    expect(workFolders(f)).toEqual([]);
  });
});

// A copy into the stage that stops part-way: each staged SKILL.md gets data, then the copy stops.
async function copyStoppedInsideAFile(
  f: Fixture,
  data: string | null,
): Promise<string> {
  expect(planExitCode((await sync(f)).plan)).toBe(0);
  reviseLoose(f, "A second loose skill.\n");
  const spy = spyOn(fs, "writeFileSync").mockImplementation(
    (target, bytes, options) => {
      const where = String(target);
      if (
        path.basename(where) === "SKILL.md" &&
        path.basename(path.dirname(where)) === "staged"
      ) {
        if (data !== null) {
          realWrite(where, data);
        }
        throw new Error("stopped while copying the stage");
      }
      realWrite(target, bytes, options);
    },
  );
  try {
    expect(await stopped(f)).toContain("stopped while copying the stage");
  } finally {
    spy.mockRestore();
  }
  const [work] = workFolders(f);
  return path.join(work ?? "", "staged");
}

describe("a stage", () => {
  test("whose copy stopped before it wrote a file is built again (test_a_stage_whose_copy_stopped_part_way_is_built_again)", async () => {
    const f = fixture();
    await copyStoppedInsideAFile(f, null);
    expect(planExitCode((await sync(f)).plan)).toBe(0);
    expect(skillText(f)).toBe("A second loose skill.\n");
    expect(unnamedWorkFolders(f)).toEqual([]);
  });

  test("whose copy stopped with the file empty is built again (test_a_stage_whose_copy_stopped_before_it_wrote_a_file_is_built_again)", async () => {
    const f = fixture();
    await copyStoppedInsideAFile(f, "");
    expect(planExitCode((await sync(f)).plan)).toBe(0);
    expect(skillText(f)).toBe("A second loose skill.\n");
    expect(unnamedWorkFolders(f)).toEqual([]);
  });

  test("whose copy stopped part-way through a file is built again (test_a_stage_whose_copy_stopped_part_way_through_a_file_is_built_again)", async () => {
    const f = fixture();
    await copyStoppedInsideAFile(f, "A second lo");
    expect(planExitCode((await sync(f)).plan)).toBe(0);
    expect(skillText(f)).toBe("A second loose skill.\n");
    expect(unnamedWorkFolders(f)).toEqual([]);
  });

  test("file that does not begin as the release's file stops its release and stays (test_a_stage_file_that_does_not_begin_as_the_release_s_file_stops_its_release_and_stays)", async () => {
    const f = fixture();
    const stage = await copyStoppedInsideAFile(f, "A second edit");
    expect(await stopped(f)).toBe(
      `Prepared stage was edited: ${stage} · ${STEPS.moveAside(stage)}`,
    );
    expect(read(path.join(stage, "SKILL.md"))).toBe("A second edit");
  });

  test("that gained a file its release lacks stops its release and stays (test_a_stage_that_gained_a_file_its_release_lacks_stops_its_release_and_stays)", async () => {
    const f = fixture();
    const stage = await copyStoppedInsideAFile(f, "");
    write(path.join(stage, "mine.txt"), "mine");
    expect(await stopped(f)).toBe(
      `Prepared stage was edited: ${stage} · ${STEPS.moveAside(stage)}`,
    );
    expect(read(path.join(stage, "mine.txt"))).toBe("mine");
  });

  test("that holds a folder where its release has a file stops its release and stays (test_a_stage_that_holds_a_folder_where_its_release_has_a_file_stops_its_release_and_stays)", async () => {
    const f = fixture();
    const stage = await copyStoppedInsideAFile(f, "");
    fs.rmSync(path.join(stage, "SKILL.md"));
    fs.mkdirSync(path.join(stage, "SKILL.md"));
    expect(await stopped(f)).toBe(
      `Prepared stage was edited: ${stage} · ${STEPS.moveAside(stage)}`,
    );
    expect(fs.statSync(path.join(stage, "SKILL.md")).isDirectory()).toBe(true);
  });

  test("whose copy came out other than its source stops its release before anything moves", async () => {
    const f = fixture();
    expect(planExitCode((await sync(f)).plan)).toBe(0);
    reviseLoose(f, "A second loose skill.\n");
    const spy = spyOn(fs, "writeFileSync").mockImplementation(
      (target, bytes, options) => {
        const where = String(target);
        if (
          path.basename(where) === "SKILL.md" &&
          path.basename(path.dirname(where)) === "staged"
        ) {
          realWrite(where, "A second lo");
          return;
        }
        realWrite(target, bytes, options);
      },
    );
    let message: string;
    try {
      message = await stopped(f);
    } finally {
      spy.mockRestore();
    }
    const stage = path.join(workFolders(f)[0] ?? "", "staged");
    expect(message).toBe(
      `Prepared stage failed verification: ${stage} · ${STEPS.moveAside(stage)}`,
    );
    expect(skillText(f)).toBe("A loose skill.\n");
  });
});

// Install, then release a second loose skill, which a sync replaces in place, and a setting it writes
// after it. Gives the skill's folder and the setting's file.
async function releaseInPlace(
  f: Fixture,
): Promise<{ readonly loose: string; readonly npmrc: string }> {
  expect(planExitCode((await sync(f)).plan)).toBe(0);
  reviseLoose(f, "A second loose skill.\n");
  return { loose: f.loose, npmrc: releaseSetting(f) };
}

// str() of the PermissionError a refused rename raises.
function refusalText(error: Error | undefined): string {
  const from = error !== undefined && "path" in error ? String(error.path) : "";
  const to = error !== undefined && "dest" in error ? String(error.dest) : "";
  return deniedText(from, to);
}

const refusalStop = (error: Error | undefined): string =>
  stopText({ problem: refusalText(error), step: STEPS.fixNamed() });

function moveRefused(tree: string, refusal: string): string {
  return (
    `Move refused: ${tree}: Windows refused the move on each of ${String(ATTEMPTS)} tries over 0 seconds ` +
    `(${refusal}), as it does while a program holds a file in the folder being moved open, or while access ` +
    "rules forbid the move; this change waits, and the next pull tries it again"
  );
}

async function assertMoveWaits(
  f: Fixture,
  applied: Awaited<ReturnType<typeof sync>>,
  refusals: ReadonlyArray<Error>,
  npmrc: string,
): Promise<void> {
  expect(planExitCode(applied.plan)).toBe(1);
  expect(applied.plan.blocked).toEqual([]);
  expect(applied.plan.changes.map((d) => d.detail)).toEqual([
    `${LOOSE}: Finish a verified pending replacement`,
  ]);
  const [held, ...more] = applied.held;
  expect(more).toEqual([]);
  expect(held).toBeInstanceOf(HeldMoveError);
  expect([held?.path, held?.into, held?.refusal, held?.attempts]).toEqual([
    f.loose,
    null,
    refusalText(refusals.at(-1)),
    ATTEMPTS,
  ]);
  expect(refusals.length).toBe(ATTEMPTS);
  expect(skillText(f)).toBe("A loose skill.\n");
  expect(read(npmrc)).toBe("min-release-age=3\n");
}

/** A device whose setup also has the plugin `far`, built from a repository that Git can't read now. */
function withUnreadSource() {
  const f = fixture();
  const source = repository(f.dir, "far");
  write(
    path.join(source, "plugin.json"),
    '{"name":"far","version":"1.0.0","description":"Far."}',
  );
  write(
    path.join(source, "skills", "two", "SKILL.md"),
    "---\nname: two\ndescription: Go far.\n---\nGo.\n",
  );
  gitIn(source, "add", "-A");
  gitIn(source, "commit", "-qm", "far");
  const { kit } = f.setup.packages;
  if (kit === undefined) throw new Error("Missing kit fixture");
  const away = `${source}-away`;
  const release = () => {
    lockKit(f, {
      ...kit,
      name: "far",
      source: EntrySource.BuildSource({
        recipe: Recipe.GenericRecipe({
          repository: source,
          commit: gitIn(source, "rev-parse", "HEAD"),
          subdirectory: null,
          manifest: "plugin.json",
          select: ["skills/two"],
        }),
        packaging: 1,
        displayName: "Far",
        frozen: null,
        metadata: { url: "https://example.com/far" },
      }),
    });
    // What the lock's build left would answer in place of the repository.
    fs.rmSync(f.roots.engine, { recursive: true });
    fs.renameSync(source, away);
  };
  release();
  return {
    f,
    source,
    far: path.join(path.dirname(kitFolder(f)), "far"),
    release,
    comeBack: () => {
      fs.renameSync(away, source);
    },
  };
}

describe("a source that Git can't read", () => {
  test("is named and waits, the rest of the release applies, and a later sync installs it", async () => {
    const { f, source, far, comeBack } = withUnreadSource();
    const applied = await sync(f);
    expect([...applied.unread.keys()]).toEqual(["far"]);
    const [notice] = unreadNotices(applied.unread);
    expect(notice).toStartWith(`Source not read: far from ${source} waits`);
    expect(notice).toContain("git fetch failed");
    expect(installed(f)).not.toBeNull();
    expect(skillText(f)).toBe("A loose skill.\n");
    expect(fs.existsSync(far)).toBe(false);
    expect(codexCalls(f).flat()).not.toContain("far@personal");
    expect(read(path.join(f.roots.codexHome, "config.toml"))).not.toContain(
      "far@personal",
    );
    // So that the computer doesn't count as up to date.
    expect(planExitCode(applied.plan)).toBe(1);
    expect(applied.plan.changes.map(({ entry }) => entry?.name)).toContain(
      "far",
    );
    expect(
      applied.plan.changes.every(({ entry }) => entry?.name === "far"),
    ).toBe(true);

    comeBack();
    const later = await sync(f);
    expect(later.unread.size).toBe(0);
    expect(planExitCode(later.plan)).toBe(0);
    expect(fs.existsSync(far)).toBe(true);
  });

  test("leaves the version that the machine has in place", async () => {
    const { f, source, far, comeBack, release } = withUnreadSource();
    comeBack();
    await sync(f);
    const before = fs.readdirSync(far);
    write(path.join(source, "new.txt"), "new\n");
    gitIn(source, "add", "-A");
    gitIn(source, "commit", "-qm", "more");
    release();
    const applied = await sync(f);
    expect([...applied.unread.keys()]).toEqual(["far"]);
    expect(fs.readdirSync(far)).toEqual(before);
    expect(planExitCode(applied.plan)).toBe(1);
  });

  test("holds back OpenCode's copy of all skills until the source is back", async () => {
    const { f, comeBack } = withUnreadSource();
    const privateRoot = path.join(f.dir, "private", "setup");
    f.setup = { ...f.setup, roots: { ...f.setup.roots, privateRoot } };
    f.configurations = true;
    write(
      path.join(privateRoot, "..", "config", "opencode", "setup.toml"),
      'enabled = true\nbaseline = "codex"\n',
    );
    const copied = () =>
      fs
        .readdirSync(f.roots.home, { recursive: true, encoding: "utf8" })
        .filter((file) => /opencode.*two.*SKILL\.md$/u.test(file));
    const applied = await sync(f);
    expect([...applied.unread.keys()]).toEqual(["far", "opencode:projection"]);
    expect(copied()).toEqual([]);

    comeBack();
    expect((await sync(f)).unread.size).toBe(0);
    expect(copied()).not.toEqual([]);
  });

  test("is the only build failure that the rest doesn't stop for", async () => {
    const { f, comeBack } = withUnreadSource();
    comeBack();
    const { far: locked } = f.setup.lock;
    if (locked === undefined) throw new Error("Missing lock of far");
    f.setup = {
      ...f.setup,
      lock: {
        ...f.setup.lock,
        far: {
          ...locked,
          trees: {
            codex: { version: "1.0.0", digest: bytesDigest(Buffer.from("x")) },
          },
        },
      },
    };
    expect(await stopped(f)).toContain("far: rebuilt tree");
    expect(fs.existsSync(f.loose)).toBe(false);
  });

  test("stops the sync when that has moved an edited copy of the plugin away, and the copy goes back", async () => {
    const { f, far, comeBack, release } = withUnreadSource();
    comeBack();
    await sync(f);
    const [version = ""] = fs.readdirSync(far);
    const edited = path.join(far, version, "skills", "two", "SKILL.md");
    expect(read(edited)).toContain("Go far.");
    write(edited, "My edit.\n");
    release();
    const moved: Array<string> = [];
    const outcome = await Effect.runPromise(
      Effect.result(
        applySync(f.setup, f.device, await plan(f), {
          backupEdits: (from) => {
            moved.push(from);
          },
          configurations: false,
          validate: noValidation,
          approvedHooks: null,
          validateProposed: noValidation,
          observe: () => ({ codex: observe(f) }),
          warn: () => undefined,
          held: f.held,
          codexProcesses: () => running(f),
        }),
      ).pipe(
        Effect.provide(Layer.mergeAll(CommandRunner.layer, ProcessLock.layer)),
      ),
    );
    expect(Result.isFailure(outcome) && outcome.failure.message).toContain(
      "git fetch failed",
    );
    expect(read(edited)).toBe("My edit.\n");
    expect(moved).toEqual([]);
  });

  test("stops a trial run, because a release that nobody can build isn't one", () => {
    const { f } = withUnreadSource();
    expect(trial(f.setup, f.roots, owner(f)).reason).toContain(
      "git fetch failed",
    );
  });
});

describe("a move Windows refuses", () => {
  test("of the old tree aside waits, and the rest of the release applies (test_an_old_tree_windows_refuses_to_move_aside_waits_and_the_rest_of_the_release_applies)", async () => {
    const f = fixture();
    const { loose, npmrc } = await releaseInPlace(f);
    const refused = refusing(f, movingAside(loose));
    let applied;
    try {
      applied = await sync(f);
    } finally {
      refused.restore();
    }
    await assertMoveWaits(f, applied, refused.refusals, npmrc);
    expect(f.warnings).toEqual([]);
    expect(planExitCode((await sync(f)).plan)).toBe(0);
    expect(skillText(f)).toBe("A second loose skill.\n");
  });

  test("is named in the line a sync prints for it (test_a_sync_names_the_move_windows_refused_and_exits_1)", async () => {
    const f = fixture();
    const { loose } = await releaseInPlace(f);
    const refused = refusing(f, movingAside(loose));
    let applied;
    try {
      applied = await sync(f);
    } finally {
      refused.restore();
    }
    const [held] = applied.held;
    expect(held?.notice).toBe(
      moveRefused(loose, refusalText(refused.refusals.at(-1))),
    );
  });

  test("of the new tree into place waits with the old tree put back (test_a_new_tree_windows_refuses_to_move_into_place_waits_with_the_old_tree_put_back)", async () => {
    const f = fixture();
    const { loose, npmrc } = await releaseInPlace(f);
    const refused = refusing(f, movingIntoPlace(loose));
    let applied;
    try {
      applied = await sync(f);
    } finally {
      refused.restore();
    }
    await assertMoveWaits(f, applied, refused.refusals, npmrc);
    expect(f.warnings).toEqual([]);
    const staged = String(pendingOf(f, LOOSE)["staged"]);
    expect(fs.readdirSync(path.dirname(staged))).toEqual(["staged"]);
    expect(planExitCode((await sync(f)).plan)).toBe(0);
    expect(skillText(f)).toBe("A second loose skill.\n");
  });

  test("is taken over by a newer release (test_a_newer_release_takes_over_a_replacement_waiting_on_a_refused_move)", async () => {
    const f = fixture();
    const { loose, npmrc } = await releaseInPlace(f);
    const refused = refusing(f, movingAside(loose));
    try {
      await assertMoveWaits(f, await sync(f), refused.refusals, npmrc);
    } finally {
      refused.restore();
    }
    reviseLoose(f, "A third loose skill.\n");
    expect(planExitCode((await sync(f)).plan)).toBe(0);
    expect(skillText(f)).toBe("A third loose skill.\n");
    expect(unnamedWorkFolders(f)).toEqual([]);
  });

  test("of the stage, edited during the last try, stops the sync and keeps the edit (test_a_stage_edited_during_the_last_refused_move_aside_stops_the_sync_and_keeps_the_edit)", async () => {
    for (const refusedMove of [movingAside, movingIntoPlace]) {
      const f = fixture();
      const { loose, npmrc } = await releaseInPlace(f);
      const edit = () => {
        const [work] = workFolders(f);
        realWrite(
          path.join(work ?? "", "staged", "SKILL.md"),
          "edited during the last attempt\n",
        );
      };
      const refused = refusing(f, refusedMove(loose), edit);
      try {
        // The stage changed, so the replacement cannot wait: the sync stops on the refusal itself.
        expect(await stopped(f)).toBe(refusalStop(refused.refusals.at(-1)));
      } finally {
        refused.restore();
      }
      expect(fs.existsSync(npmrc)).toBe(false);
      expect(skillText(f)).toBe("A loose skill.\n");
      const stage = path.join(workFolders(f)[0] ?? "", "staged");
      expect(read(path.join(stage, "SKILL.md"))).toBe(
        "edited during the last attempt\n",
      );
      expect(await stopped(f)).toBe(
        `Prepared stage was edited: ${stage} · ${STEPS.moveAside(stage)}`,
      );
      expect(read(path.join(stage, "SKILL.md"))).toBe(
        "edited during the last attempt\n",
      );
    }
  });

  test("of the old tree back after a refused move into place stops the sync (test_an_old_tree_windows_refuses_to_put_back_after_a_refused_move_into_place_stops_the_sync)", async () => {
    const f = fixture();
    const { loose, npmrc } = await releaseInPlace(f);
    const refused = refusing(f, (_source, target) => target === loose);
    let message: string;
    try {
      message = await stopped(f);
    } finally {
      refused.restore();
    }
    const displaced = String(pendingOf(f, LOOSE)["displaced"]);
    const last = refused.refusals.at(-1);
    const putBack = deniedText(displaced, loose);
    expect(String(last && "path" in last ? last.path : "")).toBe(displaced);
    expect(f.warnings).toEqual([
      `Old tree left aside: ${displaced}, from ${loose}: ${putBack}`,
    ]);
    expect(message).toBe(refusalStop(refused.refusals[0]));
    expect(fs.existsSync(loose)).toBe(false);
    expect(fs.existsSync(npmrc)).toBe(false);
  });

  test("tampered staging or displaced paths in a pending receipt are refused without touching outside paths", async () => {
    for (const fieldName of ["staged", "displaced"] as const) {
      const f = fixture();
      const { loose } = await releaseInPlace(f);
      const refused = refusing(f, (_source, target) => target === loose);
      try {
        await stopped(f);
      } finally {
        refused.restore();
      }
      const file = receiptFile(f, LOOSE);
      const raw = asRecord(JSON.parse(read(file)));
      const pending = asRecord(raw["pending"]);
      const outside = path.join(
        f.roots.home,
        `outside-${fieldName}`,
        "nested",
        fieldName,
      );
      const updated = {
        ...raw,
        pending: { ...pending, [fieldName]: outside },
      };
      const tampered = `${JSON.stringify(updated, null, 2)}\n`;
      write(file, tampered);

      const message = await stopped(f);
      expect(message).toContain(
        `Unknown partial installation preserved: ${LOOSE}`,
      );
      expect(
        fs.existsSync(path.join(f.roots.home, `outside-${fieldName}`)),
      ).toBe(false);
      expect(read(file)).toBe(tampered);
    }
  });

  test("pending receipt validation rejects parent-traversal segments and missing parents below a symlinked ancestor", async () => {
    const f = fixture();
    const { loose } = await releaseInPlace(f);
    const refused = refusing(f, (_source, target) => target === loose);
    try {
      await stopped(f);
    } finally {
      refused.restore();
    }
    const file = receiptFile(f, LOOSE);
    const raw = asRecord(JSON.parse(read(file)));
    const pending = asRecord(raw["pending"]);
    const workName = path.basename(path.dirname(String(pending["staged"])));
    // 1. Parent-traversal (`..`) segments in receipt-supplied paths are rejected and receipt is preserved.
    const traversalStaged = `${path.dirname(loose)}${path.sep}subdir${path.sep}..${path.sep}${workName}${path.sep}staged`;
    const traversalUpdated = {
      ...raw,
      pending: { ...pending, staged: traversalStaged },
    };
    const traversalText = `${JSON.stringify(traversalUpdated, null, 2)}\n`;
    write(file, traversalText);
    const message = await stopped(f);
    expect(message).toContain(
      `Unknown partial installation preserved: ${LOOSE}`,
    );
    expect(read(file)).toBe(traversalText);

    // 2. Missing immediate parent below a symlinked ancestor is rejected by ownPendingWork without creating anything.
    const outside = path.join(f.roots.home, "outside-real");
    fs.mkdirSync(outside, { recursive: true });
    const linkAncestor = path.join(f.roots.home, "linked-ancestor");
    fs.symlinkSync(outside, linkAncestor, "dir");
    const missingParent = path.join(linkAncestor, "missing-child");
    const linkedDest = path.join(missingParent, "loose");
    const linkedWork = path.join(
      missingParent,
      `.sync-loose-${"a".repeat(32)}`,
    );
    const syntheticPending: Parameters<typeof ownPendingWork>[1] = {
      target: {
        path: linkedDest,
        image: { kind: "absent" },
        intent: "sha256:test",
        bindings: [],
      },
      before: { kind: "absent" },
      before_path: linkedDest,
      bindings: [],
      destination_before: { kind: "absent" },
      staged: path.join(linkedWork, "staged"),
      displaced: path.join(linkedWork, "displaced"),
      swap_before: { kind: "absent" },
    };
    expect(ownPendingWork(linkedDest, syntheticPending)).toBe(false);
    expect(fs.existsSync(path.join(outside, "missing-child"))).toBe(false);
  });

  test("of a receipt save stops the sync, and the next sync finishes (test_a_pending_replacement_whose_first_save_windows_refuses_stops_the_sync_and_the_next_sync_finishes)", async () => {
    for (const savesAllowed of [0, 1]) {
      const f = fixture();
      const { npmrc } = await releaseInPlace(f);
      const file = receiptFile(f, LOOSE);
      let saves = 0;
      const refused = refusing(f, (_source, target) => {
        if (target !== file) {
          return false;
        }
        saves += 1;
        return saves > savesAllowed;
      });
      let message: string;
      try {
        message = await stopped(f);
      } finally {
        refused.restore();
      }
      expect(message).toBe(refusalStop(refused.refusals.at(-1)));
      expect(refused.refusals.length).toBe(ATTEMPTS);
      expect(fs.existsSync(npmrc)).toBe(false);
      expect(skillText(f)).toBe("A loose skill.\n");
      expect(planExitCode((await sync(f)).plan)).toBe(0);
      expect(skillText(f)).toBe("A second loose skill.\n");
      expect(read(npmrc)).toBe("min-release-age=3\n");
    }
  });

  test("of a settings write stops the sync (test_a_settings_write_windows_refuses_stops_the_sync)", async () => {
    const f = fixture();
    const { npmrc } = await releaseInPlace(f);
    const refused = refusing(f, (_source, target) => target === npmrc);
    let message: string;
    try {
      message = await stopped(f);
    } finally {
      refused.restore();
    }
    expect(message).toBe(refusalStop(refused.refusals.at(-1)));
    expect(fs.existsSync(npmrc)).toBe(false);
  });

  test("while its receipt is removed, changed or unreadable stops the sync (test_a_receipt_removed_during_the_last_refused_move_stops_the_sync)", async () => {
    const changes: ReadonlyArray<(file: string) => void> = [
      (file) => {
        fs.unlinkSync(file);
      },
      (file) => {
        const value: unknown = JSON.parse(read(file));
        const pending =
          typeof value === "object" && value !== null && "pending" in value
            ? value.pending
            : null;
        if (typeof pending === "object" && pending !== null) {
          Object.assign(pending, { destination_before: { kind: "absent" } });
        }
        realWrite(file, JSON.stringify(value));
      },
      (file) => {
        realWrite(file, "not a receipt");
      },
    ];
    for (const change of changes) {
      const f = fixture();
      const { loose, npmrc } = await releaseInPlace(f);
      const file = receiptFile(f, LOOSE);
      const refused = refusing(f, movingAside(loose), () => {
        change(file);
      });
      let message: string;
      try {
        message = await stopped(f);
      } finally {
        refused.restore();
      }
      const last = refused.refusals.at(-1);
      expect(message).toBe(refusalStop(last));
      expect(fs.existsSync(npmrc)).toBe(false);
      expect(skillText(f)).toBe("A loose skill.\n");
    }
  });

  test("of a plugin's new folder waits with the loaded folder kept (test_a_folder_windows_refuses_to_move_into_place_waits_with_the_loaded_folder_kept)", async () => {
    const f = fixture();
    await sync(f);
    const first = installed(f) ?? "";
    const npmrc = releaseSetting(f);
    f.setup = {
      ...f.setup,
      noteRules: [{ match: "Read", note: "use the reviewed replacement" }],
    };
    const refused = refusing(
      f,
      (source, target) =>
        path.basename(source) === "staged" &&
        path.dirname(target) === path.dirname(first),
    );
    let applied;
    try {
      applied = await sync(f);
    } finally {
      refused.restore();
    }
    expect([planExitCode(applied.plan), applied.plan.blocked]).toEqual([1, []]);
    const [held] = applied.held;
    const last = refused.refusals.at(-1);
    const into = String(held?.into);
    // The stage waits outside the plugin's folder, where neither host reads versions.
    expect(path.dirname(into)).toBe(path.dirname(first));
    expect(path.dirname(path.dirname(held?.path ?? ""))).toBe(
      path.dirname(path.dirname(first)),
    );
    expect(held?.refusal).toBe(refusalText(last));
    expect(refused.refusals.length).toBe(ATTEMPTS);
    expect(fs.existsSync(into)).toBe(false);
    expect(installed(f)).toBe(first);
    expect(
      fs
        .readdirSync(path.dirname(path.dirname(first)))
        .filter((name) => name.startsWith(".sync-")),
    ).toEqual([]);
    expect(read(npmrc)).toBe("min-release-age=3\n");
    expect(planExitCode((await sync(f)).plan)).toBe(0);
    expect(
      read(path.join(installed(f) ?? "", "skills", "one", "SKILL.md")),
    ).toContain("use the reviewed replacement");
    expect(read(path.join(first, "skills", "one", "SKILL.md"))).toContain(
      "use the local reader",
    );
    expect(held?.notice).toBe(
      `Move refused: ${held?.path ?? ""}: Windows refused its move to ${into} on each of ${String(ATTEMPTS)} tries over ` +
        `0 seconds (${refusalText(last)}), as it does while a program holds a file in the folder being moved open, ` +
        `or while access rules forbid the move; ${into} was not created, the folder the app loads stays in use, ` +
        "and the next pull tries again",
    );
  });
});

// Every path under folder with its modification time and, for a file, its bytes.
function snapshot(folder: string): Readonly<Record<string, string>> {
  const found: Record<string, string> = {};
  const walk = (at: string) => {
    for (const name of fs.readdirSync(at)) {
      const full = path.join(at, name);
      const stat = fs.lstatSync(full);
      found[path.relative(folder, full)] =
        `${String(stat.mtimeMs)} ${stat.isFile() ? read(full) : ""}`;
      if (stat.isDirectory()) {
        walk(full);
      }
    }
  };
  walk(folder);
  return found;
}

// The folder the personal catalog names as the kit's source.
function catalogSource(f: Fixture): string {
  const catalog: unknown = JSON.parse(
    read(path.join(f.roots.agentsHome, "plugins", "marketplace.json")),
  );
  return path.join(
    f.roots.home,
    String(field(catalog, "plugins", 0, "source", "path")),
  );
}

function stagedSources(f: Fixture): ReadonlyArray<string> {
  const folder = path.join(f.roots.agentsHome, "plugins", "sources", "kit");
  return fs.existsSync(folder) ? fs.readdirSync(folder).sort() : [];
}

function manifest(folder: string): unknown {
  return JSON.parse(read(path.join(folder, ".codex-plugin", "plugin.json")));
}

// A client's plugin listing leaves Codex loading folder: the catalog names a copy of it whose manifest gives the
// folder's name as its version, and otherwise holds the folder's bytes (assert_codex_keeps_the_folder).
function assertCodexKeepsTheFolder(f: Fixture, folder: string): void {
  const source = catalogSource(f);
  expect(path.dirname(source)).toBe(
    path.join(f.roots.agentsHome, "plugins", "sources", "kit"),
  );
  expect(manifest(source)).toEqual({
    ...asRecord(manifest(folder)),
    version: path.basename(folder),
  });
  const entries = (tree: string) =>
    Object.fromEntries(
      Object.entries(asRecord(field(image(tree), "entries"))).filter(
        ([entry]) => entry !== ".codex-plugin/plugin.json",
      ),
    );
  expect(entries(source)).toEqual(entries(folder));
  expect(installed(f)).toBe(folder);
}

describe("the personal catalog", () => {
  test("names the adapted build, and a second sync writes nothing and runs nothing (test_the_catalog_names_the_adapted_build_so_codex_keeps_its_folder)", async () => {
    const f = fixture();
    expect(planExitCode((await sync(f)).plan)).toBe(0);
    const folder = installed(f) ?? "";
    expect(path.basename(folder)).toStartWith("1.0.0+notes.");
    assertCodexKeepsTheFolder(f, folder);
    expect(stagedSources(f)).toEqual([path.basename(catalogSource(f))]);
    const calls = codexCalls(f).length;
    const before = snapshot(f.roots.home);
    expect(planExitCode((await sync(f)).plan)).toBe(0);
    expect(snapshot(f.roots.home)).toEqual(before);
    expect(codexCalls(f).length).toBe(calls);
  });

  test("names the source of a new folder and the one before goes (test_a_change_names_the_source_of_its_new_folder_and_removes_the_one_before)", async () => {
    const f = fixture();
    await sync(f);
    const first = installed(f);
    const before = catalogSource(f);
    f.setup = {
      ...f.setup,
      noteRules: [{ match: "Read", note: "use the reviewed replacement" }],
    };
    expect(planExitCode((await sync(f)).plan)).toBe(0);
    expect(installed(f)).not.toBe(first);
    expect(
      read(path.join(catalogSource(f), "skills", "one", "SKILL.md")),
    ).toContain("use the reviewed replacement");
    expect(fs.existsSync(before)).toBe(false);
    expect(stagedSources(f)).toEqual([path.basename(catalogSource(f))]);
    assertCodexKeepsTheFolder(f, installed(f) ?? "");
  });

  test("of an upstream release names the release for the install, then the new folder (test_an_upstream_release_is_installed_from_the_release_and_then_named_by_its_folder)", async () => {
    const f = fixture();
    await sync(f);
    reviseKit(f, { "ordinary.txt": "second release bytes\n" }, "2.0.0");
    expect(planExitCode((await sync(f)).plan)).toBe(0);
    expect(path.basename(installed(f) ?? "")).toStartWith("2.0.0+notes.");
    assertCodexKeepsTheFolder(f, installed(f) ?? "");
    expect(stagedSources(f)).toEqual([path.basename(catalogSource(f))]);
  });

  test("gives the folder's name in each manifest Codex may read (test_the_catalog_source_gives_the_folder_s_name_in_each_manifest_codex_may_read)", async () => {
    const f = fixture();
    const manifests: Readonly<Record<string, unknown>> = {
      "plugin.json": {
        $schema: "https://agent-plugins.org/schemas/1.0.0/plugin.schema.json",
        name: "kit",
        version: "1.0.0",
      },
      ".claude-plugin/plugin.json": { name: "kit", version: "1.0.0" },
      "package/plugin.json": { name: "kit", version: "1.0.0" },
    };
    reviseKit(
      f,
      Object.fromEntries(
        Object.entries(manifests).map(([file, value]) => [
          file,
          JSON.stringify(value),
        ]),
      ),
    );
    expect(planExitCode((await sync(f)).plan)).toBe(0);
    const versions = Object.fromEntries(
      [".codex-plugin/plugin.json", ...Object.keys(manifests)].map((file) => [
        file,
        field(
          JSON.parse(read(path.join(catalogSource(f), ...file.split("/")))),
          "version",
        ),
      ]),
    );
    const name = path.basename(installed(f) ?? "");
    expect(versions).toEqual({
      ".codex-plugin/plugin.json": name,
      "plugin.json": name,
      ".claude-plugin/plugin.json": name,
      "package/plugin.json": "1.0.0",
    });
  });

  test("a folder Codex replaced with its copy of the catalog source is written again (test_a_folder_codex_replaced_with_its_copy_of_the_catalog_source_is_written_again)", async () => {
    const f = fixture();
    await sync(f);
    const folder = installed(f) ?? "";
    // As Codex's own install of the plugin from its catalog does, to a folder named for the source's version.
    fs.rmSync(folder, { recursive: true });
    fs.cpSync(catalogSource(f), folder, { recursive: true });
    const current = await plan(f);
    expect([current.blocked, current.changes.map((d) => d.detail)]).toEqual([
      [],
      [
        "plugin:codex:kit@personal: Write the accepted image again in place of the copy Codex made of its catalog source",
      ],
    ]);
    expect(planExitCode((await sync(f, current)).plan)).toBe(0);
    expect(installed(f)).not.toBe(folder);
    expect<unknown>(image(installed(f) ?? "")).toEqual(
      record(receipt(f, "plugin:codex:kit@personal"), "accepted")["image"],
    );
    assertCodexKeepsTheFolder(f, installed(f) ?? "");
  });

  test("an edited catalog source blocks the pull and stays (test_an_edited_catalog_source_blocks_the_pull_and_stays)", async () => {
    const f = fixture();
    await sync(f);
    const edited = write(
      path.join(catalogSource(f), "ordinary.txt"),
      "edited in the catalog source\n",
    );
    const current = await plan(f);
    expect(current.blocked.map((d) => d.detail)).toEqual([
      `plugin:codex:kit@personal: The adapted build the personal catalog names was edited: ${catalogSource(f)} · ${STEPS.moveAside(catalogSource(f))}`,
    ]);
    expect(read(edited)).toBe("edited in the catalog source\n");
  });

  test("a catalog source that went missing is staged again", async () => {
    const f = fixture();
    await sync(f);
    const source = catalogSource(f);
    fs.rmSync(source, { recursive: true });
    const current = await plan(f);
    expect(current.changes.map((d) => d.detail)).toEqual([
      "plugin:codex:kit@personal: Stage the adapted build the personal catalog names again",
    ]);
  });

  test("a catalog that names the release beside an adapted folder is pointed at that folder (test_a_device_whose_catalog_names_the_release_beside_an_adapted_folder_is_pointed_at_that_folder)", async () => {
    const f = fixture();
    await sync(f);
    const folder = installed(f) ?? "";
    const folders = fs.readdirSync(path.dirname(folder)).sort();
    // What the engine before 17 November 2026 left: a receipt without a source and a catalog naming the release.
    editReceipt(f, "plugin:codex:kit@personal", (value) => {
      const { source: _dropped, ...rest } = record(value, "accepted");
      value["accepted"] = rest;
    });
    const release = path.join(
      f.roots.agentsHome,
      "plugins",
      "sources",
      "kit",
      f.roots.treeDigestSync(f.kitSource).replace(/^sha256:/u, ""),
    );
    fs.cpSync(f.kitSource, release, { recursive: true });
    fs.rmSync(catalogSource(f), { recursive: true });
    const catalogFile = path.join(
      f.roots.agentsHome,
      "plugins",
      "marketplace.json",
    );
    const catalog = asRecord(JSON.parse(read(catalogFile)));
    const entry = asRecord(field(catalog, "plugins", 0));
    write(
      catalogFile,
      JSON.stringify({
        ...catalog,
        plugins: [
          {
            ...entry,
            source: {
              ...asRecord(entry["source"]),
              path: `./${path.relative(f.roots.home, release)}`,
            },
          },
        ],
      }),
    );
    const current = await plan(f);
    expect([
      planExitCode(current),
      current.changes.map((d) => d.detail),
    ]).toEqual([
      1,
      [
        "plugin:codex:kit@personal: Point the personal catalog at the adapted build, with its folder's name as its version",
      ],
    ]);
    const calls = codexCalls(f).length;
    expect(planExitCode((await sync(f, current)).plan)).toBe(0);
    expect(
      codexCalls(f)
        .slice(calls)
        .map((args) => args.slice(0, 2)),
    ).toEqual([["plugin", "marketplace"]]);
    expect(fs.readdirSync(path.dirname(folder)).sort()).toEqual(folders);
    assertCodexKeepsTheFolder(f, folder);
    expect(stagedSources(f)).toEqual([path.basename(catalogSource(f))]);
  });
});

describe("a plugin", () => {
  test("gets a version folder of its own that Codex loads (test_a_release_gets_a_version_folder_of_its_own_that_codex_loads)", async () => {
    const f = fixture();
    expect(planExitCode((await sync(f)).plan)).toBe(0);
    const loaded = installed(f) ?? "";
    const release = path.join(path.dirname(loaded), "1.0.0");
    expect(path.basename(loaded)).toMatch(
      /^1\.0\.0\+notes\.\d{8}T\d{6}Z\.[0-9a-f]{12}$/u,
    );
    const accepted = record(
      receipt(f, "plugin:codex:kit@personal"),
      "accepted",
    );
    expect(accepted["path"]).toBe(loaded);
    expect(read(path.join(loaded, "skills", "one", "SKILL.md"))).toContain(
      "use the local reader",
    );
    expect(read(path.join(release, "skills", "one", "SKILL.md"))).not.toContain(
      "use the local reader",
    );
    expect(
      fs
        .readdirSync(path.dirname(path.dirname(loaded)))
        .filter((name) => name.startsWith(".sync-")),
    ).toEqual([]);
  });

  test("whose release changes gets a new folder and leaves the one Codex loaded as it was (test_a_change_leaves_the_folder_codex_loaded_as_it_was)", async () => {
    const f = fixture();
    await sync(f);
    const first = installed(f) ?? "";
    const before = read(path.join(first, "skills", "one", "SKILL.md"));
    f.setup = {
      ...f.setup,
      noteRules: [{ match: "Read", note: "use the reviewed replacement" }],
    };
    expect(planExitCode((await sync(f)).plan)).toBe(0);
    expect(installed(f)).not.toBe(first);
    expect(
      read(path.join(installed(f) ?? "", "skills", "one", "SKILL.md")),
    ).toContain("use the reviewed replacement");
    expect(read(path.join(first, "skills", "one", "SKILL.md"))).toBe(before);
  });

  test("from an upstream release is installed natively once and gets a folder of its own (test_an_upstream_release_is_installed_natively_once_and_gets_a_folder_of_its_own)", async () => {
    const f = fixture();
    await sync(f);
    const first = installed(f) ?? "";
    reviseKit(f, { "ordinary.txt": "second release bytes\n" }, "2.0.0");
    const before = codexCalls(f).length;
    expect(planExitCode((await sync(f)).plan)).toBe(0);
    expect(
      codexCalls(f)
        .slice(before)
        .filter((args) => args[0] === "plugin" && args[1] === "add")
        .map((args) => args.slice(0, 3)),
    ).toEqual([["plugin", "add", "kit@personal"]]);
    const loaded = installed(f) ?? "";
    expect(path.dirname(loaded)).toBe(path.dirname(first));
    expect(path.basename(loaded)).toStartWith("2.0.0+notes.");
    expect(read(path.join(loaded, "ordinary.txt"))).toBe(
      "second release bytes\n",
    );
    expect(fs.readdirSync(path.dirname(first)).sort()).toEqual(
      ["2.0.0", path.basename(loaded)].sort(),
    );
  });

  test("whose folder was edited blocks the next sync, which writes no backup (test_preplan_ordinary_edit_is_blocked)", async () => {
    const f = fixture();
    await sync(f);
    write(path.join(installed(f) ?? "", "ordinary.txt"), "my edit\n");
    const current = await plan(f);
    expect(planExitCode(current)).toBe(2);
    expect(current.blocked.map((d) => d.detail)).toEqual([
      `plugin:codex:kit@personal: Installed bytes differ from the accepted image: ${installed(f)} · ${STEPS.backedUp()}`,
    ]);
    const outcome = await Effect.runPromise(
      Effect.result(applySync(f.setup, f.device, current)).pipe(
        Effect.provide(Layer.mergeAll(CommandRunner.layer, ProcessLock.layer)),
      ),
    );
    expect(Result.isFailure(outcome) && outcome.failure.message).toStartWith(
      "Sync is blocked by incomplete reads",
    );
    expect(read(path.join(installed(f) ?? "", "ordinary.txt"))).toBe(
      "my edit\n",
    );
    expect(handEditBackups(f)).toEqual([]);
  });
});

const HAND_EDIT =
  /^Hand edit backed up before the release replaces it: (.+) holds what (.+) held$/u;

function handEditBackups(f: Fixture, target = f.rules): ReadonlyArray<string> {
  return f.warnings.flatMap((line) => {
    const named = HAND_EDIT.exec(line);
    if (named === null) {
      return [];
    }
    expect(named[2]).toBe(fs.realpathSync(target));
    return [named[1] ?? ""];
  });
}

describe("a hand-edited file", () => {
  function roleFixture() {
    const f = fixture();
    const name = "helper.toml";
    const target = path.join(f.roots.codexHome, "agents", name);
    const installRole = (text: string) => {
      reviseKit(f, { [`agents/codex/${name}`]: text });
      const pkg = f.setup.packages["kit"];
      const locked = f.setup.lock["kit"];
      if (!pkg?.codex || !locked) {
        throw new Error("Missing kit fixture");
      }
      const kit = {
        ...pkg,
        codex: { ...pkg.codex, roles: { directory: "agents/codex" } },
      };
      f.setup = {
        ...f.setup,
        packages: { kit },
        lock: {
          ...f.setup.lock,
          kit: {
            ...locked,
            intent: computeIntent(kit, {}),
            roles: { [name]: bytesDigest(new TextEncoder().encode(text)) },
          },
        },
      };
    };
    return { f, target, installRole };
  }

  const first = 'description = "first"\n';
  const second = 'description = "second"\n';

  test("a trial run stops at a role that is not the one in the lock", () => {
    const { f, installRole } = roleFixture();
    installRole(first);
    expect(trial(f.setup, f.roots, owner(f)).reason).toBeNull();
    const { kit } = f.setup.lock;
    if (kit === undefined) throw new Error("Missing kit fixture");
    f.setup = {
      ...f.setup,
      lock: { kit: { ...kit, roles: { "helper.toml": bytesDigest(second) } } },
    };
    expect(trial(f.setup, f.roots, owner(f)).reason).toStartWith(
      "kit: rebuilt agent roles differ from the lock",
    );
  });

  test("a receipted Codex role is backed up for the same and a new release", async () => {
    const { f, target, installRole } = roleFixture();
    installRole(first);
    await sync(f);
    expect(read(target)).toBe(first);
    for (const release of [first, second]) {
      write(target, 'description = "by hand"\n');
      if (release !== first) {
        installRole(release);
      }
      expect(planExitCode((await sync(f)).plan)).toBe(0);
      expect(read(target)).toBe(release);
    }
    expect(handEditBackups(f, target).map(read)).toEqual([
      'description = "by hand"\n',
      'description = "by hand"\n',
    ]);
  });

  for (const [action, restored] of [
    ["restoring the accepted version", first],
    ["editing the role again", 'description = "later edit"\n'],
  ] as const) {
    test(`retries a failed role write after ${action}`, async () => {
      const { f, target, installRole } = roleFixture();
      installRole(first);
      await sync(f);
      const edit = 'description = "by hand"\n';
      write(target, edit);
      installRole(second);
      const failure = refusing(
        f,
        (_, to) => path.basename(to) === "helper.toml",
      );
      try {
        expect(await stopped(f)).toContain("helper.toml");
        expect(failure.refusals.length).toBeGreaterThan(0);
      } finally {
        failure.restore();
      }
      expect(read(target)).toBe(edit);
      expect(handEditBackups(f, target).map(read)).toEqual([edit]);
      write(target, restored);
      expect(planExitCode((await sync(f)).plan)).toBe(0);
      expect(read(target)).toBe(second);
      expect(handEditBackups(f, target).map(read)).toEqual(
        restored === first ? [edit] : [edit, restored],
      );
    });
  }

  for (const change of ["file", "receipt", "unreadable receipt"]) {
    test(`keeps an uncertain replacement when the write races a changed ${change}`, async () => {
      const { f, target, installRole } = roleFixture();
      installRole(first);
      await sync(f);
      write(target, "by hand\n");
      const file = receiptFile(f, "codex:AGENT:helper.toml");
      let held = "";
      const spy = spyOn(fs, "renameSync").mockImplementation((from, to) => {
        if (path.basename(String(to)) !== "helper.toml") {
          realRename(from, to);
          return;
        }
        if (change === "file") {
          write(target, "changed while writing\n");
        } else if (change === "receipt") {
          const value = receipt(f, "codex:AGENT:helper.toml");
          value["pending"] = {
            ...record(value, "pending"),
            before_path: "changed",
          };
          write(file, JSON.stringify(value));
        } else {
          write(file, "incomplete");
        }
        held = read(file);
        throw accessDenied(String(from), String(to));
      });
      try {
        expect(await stopped(f)).toContain("helper.toml");
      } finally {
        spy.mockRestore();
      }
      expect(read(file)).toBe(held);
      expect(read(target)).toBe(
        change === "file" ? "changed while writing\n" : "by hand\n",
      );
      expect(handEditBackups(f, target).map(read)).toEqual(["by hand\n"]);
      if (change === "unreadable receipt") {
        expect(f.warnings.join("\n")).toContain("Pending replacement retained");
      }
    });
  }

  test("gets a backup of its own for each edit, and no run overwrites an earlier one", async () => {
    const f = fixture();
    await sync(f);
    for (const text of ["First edit.\n", "Second edit.\n"]) {
      write(f.rules, text);
      expect(planExitCode((await sync(f)).plan)).toBe(0);
      expect(read(f.rules)).toBe("Managed rules.\n");
    }
    const kept = handEditBackups(f);
    expect(new Set(kept).size).toBe(2);
    expect(kept.map(read)).toEqual(["First edit.\n", "Second edit.\n"]);
  });

  test("stays in place, still backed up, when a run stops after the backup and before the install, and the next run replaces it", async () => {
    const f = fixture();
    await sync(f);
    write(f.rules, "Edited by hand.\n");
    const spy = spyOn(fs, "renameSync").mockImplementation((source, target) => {
      if (path.basename(String(target)) === path.basename(f.rules)) {
        throw new Error("stopped before the install");
      }
      realRename(source, target);
    });
    try {
      expect(await stopped(f)).toContain("stopped before the install");
    } finally {
      spy.mockRestore();
    }
    expect(read(f.rules)).toBe("Edited by hand.\n");
    expect(handEditBackups(f).map(read)).toEqual(["Edited by hand.\n"]);
    expect(planExitCode((await sync(f)).plan)).toBe(0);
    expect(read(f.rules)).toBe("Managed rules.\n");
    expect(handEditBackups(f).map(read)).toEqual([
      "Edited by hand.\n",
      "Edited by hand.\n",
    ]);
  });

  test("stays in place when its backup does not read back as the edit", async () => {
    const f = fixture();
    await sync(f);
    write(f.rules, "Edited by hand.\n");
    const copy = new RegExp(`^\\d{4}-${path.basename(f.rules)}$`, "u");
    const spy = spyOn(fs, "writeFileSync").mockImplementation(
      (file, data, options) => {
        realWrite(
          file,
          copy.test(path.basename(String(file))) ? "torn\n" : data,
          options,
        );
      },
    );
    try {
      expect(await stopped(f)).toContain(
        "The backup of a hand edit does not hold it",
      );
    } finally {
      spy.mockRestore();
    }
    expect(read(f.rules)).toBe("Edited by hand.\n");
    expect(handEditBackups(f)).toEqual([]);
    write(f.rules, "Changed again after the failed backup.\n");
    expect(planExitCode((await sync(f)).plan)).toBe(0);
    expect(handEditBackups(f).map(read)).toEqual([
      "Changed again after the failed backup.\n",
    ]);
    expect(read(f.rules)).toBe("Managed rules.\n");
  });

  test("that no run installed stays refused as unverified content", async () => {
    const f = fixture();
    write(f.rules, "Someone else's rules.\n");
    expect(await stopped(f)).toContain(
      `Unverified existing content preserved: rules:`,
    );
    expect(read(f.rules)).toBe("Someone else's rules.\n");
    expect(handEditBackups(f)).toEqual([]);
  });
});

// The folder that Claude Code's install record names for the kit.
const installPath = (record: string) =>
  String(
    field(
      JSON.parse(read(record)),
      "plugins",
      "kit@personal-collections",
      0,
      "installPath",
    ),
  );

// The kit released to Claude Code alone, which runs its release from 1.0.0 in its cache as `claude plugin install`
// leaves it, the install record naming that folder (test_accepted_installations.py's _claude_kit and claude_install).
// The builder gives the release as that test's build_claude does, a copy of the Codex build. Gives the owner's apply
// for Claude Code's observation, the folder Claude Code runs and the install record.
function claudeKit(
  f: Fixture,
  installed = "1.0.0",
  native?: () => void,
  recorded = true,
): {
  // Gives how many installations the sync wrote.
  readonly apply: () => number;
  readonly loaded: string;
  readonly record: string;
  // The folders a sync of a release with other notes would move to its backup.
  readonly moved: () => ReadonlyArray<string>;
} {
  const roots = f.roots;
  const pkg: Package = {
    entryKind: "package",
    name: "kit",
    visibility: "public",
    note: "",
    source: EntrySource.LocalSource({
      path: "owned/kit",
      digest: roots.treeDigestSync(f.kitSource),
      variants: {},
    }),
    modes: {},
    toolNotes: "apply",
    codex: null,
    claude: {
      installs: [Install.EngineInstall({ enabled: true, keepCurrent: false })],
      modes: {},
      windowsReplace: [],
      replace: [],
    },
    platforms: new Set(),
    forbid: [],
  };
  const setup: Setup = {
    ...f.setup,
    packages: { kit: pkg },
    loose: {},
    rules: null,
    lock: {
      kit: {
        intent: computeIntent(pkg, {}),
        trees: {
          claude: {
            version: "1.0.0",
            digest: roots.treeDigestSync(f.kitSource),
          },
        },
        roles: {},
        placements: {},
        hooks: 0,
      },
    },
  };
  const plugin = "kit@personal-collections";
  class ClaudeBuilder extends PackageBuilder {
    override claude(
      _pkg: Package,
      codex: BuiltTree,
    ): Record<string, BuiltTree> {
      const release = path.join(
        roots.engine,
        "claude",
        "plugins",
        "kit",
        "1.0.0",
      );
      fs.rmSync(release, { recursive: true, force: true });
      fs.cpSync(codex.root, release, { recursive: true });
      return {
        [plugin]: {
          name: "kit",
          root: release,
          version: "1.0.0",
          digest: roots.treeDigestSync(release),
          pristine: null,
        },
      };
    }
  }
  const loaded = path.join(
    roots.claudeHome,
    "plugins",
    "cache",
    "personal-collections",
    "kit",
    installed,
  );
  fs.cpSync(f.kitSource, loaded, { recursive: true });
  const record = write(
    path.join(roots.claudeHome, "plugins", "installed_plugins.json"),
    JSON.stringify(
      {
        version: 2,
        plugins: recorded
          ? {
              [plugin]: [
                {
                  scope: "user",
                  installPath: loaded,
                  version: "1.0.0",
                  installedAt: "2026-11-14T08:00:00.000Z",
                },
              ],
            }
          : {},
      },
      null,
      2,
    ),
  );
  const projected = setupForPlatform(setup, "linux");
  const facts = new Map<string, Fact>(projectClaude(projected));
  const details = new Map<string, Detail>();
  for (const [id, fact] of facts) {
    if (!recorded) {
      facts.delete(id);
    } else if (fact.key.surface === "plugin") {
      facts.set(id, {
        ...fact,
        value: FactValue.PluginValue({
          enabled: true,
          pin: Pin.Released({ version: installed }),
          fileOn: false,
          keptCurrent: false,
        }),
      });
      details.set(
        id,
        Detail.InstallDetail({
          version: installed,
          root: loaded,
          release: null,
          url: null,
          path: null,
          hooks: 0,
          loaded: null,
        }),
      );
    } else if (fact.key.surface === "tree") {
      facts.set(id, {
        ...fact,
        value: FactValue.TreeValue({ digest: roots.treeDigestSync(loaded) }),
      });
    }
  }
  const observation: Observation = {
    host: "claude",
    version: "claude 1.0.0",
    facts,
    offered: new Set(),
    notes: [],
    unknown: [],
    details,
  };
  const device = {
    ...f.device,
    hosts: [{ host: "claude" as const, cli: ["claude"] }],
  };
  // Claude Code runs the plugin from the folder that its record names now.
  const observe = () => {
    for (const [id, detail] of details) {
      if (Detail.$is("InstallDetail")(detail)) {
        details.set(
          id,
          Detail.InstallDetail({ ...detail, root: installPath(record) }),
        );
      }
    }
    return { claude: observation };
  };
  const moved = () =>
    new AcceptedInstallations({ ...projected, noteRules: [] }, device, {
      configurations: false,
    })
      .editedFolders(observe())
      .map((edit) => edit.artifact.current);
  const apply = () => {
    const writes = new AcceptedApply(
      new AcceptedInstallations(projected, device, { configurations: false }),
      {
        warn: (line, kind) => {
          f.warnings.push(kind === undefined ? line : `${kind}: ${line}`);
        },
      },
    );
    try {
      const prepared = writes.admit(
        writes.draft(observe(), new ClaudeBuilder(setup, roots, roots.engine)),
      );
      for (const token of prepared.artifacts) {
        writes.apply(token, new Files(path.join(f.dir, "backup")), native);
      }
      return prepared.artifacts.length;
    } finally {
      writes.close();
    }
  };
  return { apply, loaded, record, moved };
}

/** Do what the stop of a sync says: move the one entry that it names. */
function moveNamedAside(f: Fixture, apply: () => void): void {
  let said = "";
  try {
    apply();
  } catch (error) {
    said = String(error);
  }
  const [, entry = ""] =
    / · .*?\bmove (.+) into a backup folder/u.exec(said) ?? [];
  realRename(entry, path.join(f.dir, "aside"));
}

describe("a Claude Code plugin", () => {
  test("gets a folder of its own, which its install record then names, written as Claude Code writes it", () => {
    const f = fixture({ plugin: false });
    const { apply, loaded, record } = claudeKit(f);
    const before = asRecord(JSON.parse(read(record)));
    apply();
    const folders = fs.readdirSync(path.dirname(loaded)).sort();
    expect(folders.length).toBe(2);
    const folder = path.join(path.dirname(loaded), folders[1] ?? "");
    expect(folders[0]).toBe("1.0.0");
    expect(path.basename(folder)).toStartWith("1.0.0-notes.");
    const entry = asRecord(
      field(before, "plugins", "kit@personal-collections", 0),
    );
    expect(read(record)).toBe(
      JSON.stringify(
        {
          ...before,
          plugins: {
            "kit@personal-collections": [{ ...entry, installPath: folder }],
          },
        },
        null,
        2,
      ),
    );
  });

  // What `claude plugin update` leaves: the release in a folder of the given name, and a record that names it.
  const updated = (f: Fixture, name: string, edit?: string) => {
    const kit = claudeKit(f, "0.9.0", () => {
      const folder = path.join(path.dirname(kit.loaded), name);
      fs.cpSync(f.kitSource, folder, { recursive: true });
      if (edit !== undefined) write(path.join(folder, "extra.txt"), edit);
      fs.writeFileSync(
        kit.record,
        read(kit.record).replace(
          JSON.stringify(kit.loaded),
          JSON.stringify(folder),
        ),
      );
    });
    return kit;
  };

  test.each(["1.0.0", "1.0.0-0a025ec878cf", "0a025ec878cf"])(
    "is accepted from the folder %s, where its update put the release",
    (name) => {
      const f = fixture({ plugin: false });
      const { apply, loaded, record } = updated(f, name);
      const before = f.roots.treeDigestSync(loaded);
      apply();
      const cache = path.dirname(loaded);
      const folders = fs.readdirSync(cache).sort();
      expect(folders.slice(0, 2)).toEqual(["0.9.0", name]);
      expect(folders.slice(2)).toHaveLength(1);
      expect(folders[2]).toStartWith("1.0.0-notes.");
      expect(read(record)).toContain(
        JSON.stringify(path.join(cache, folders[2] ?? "")),
      );
      expect(f.roots.treeDigestSync(loaded)).toBe(before);
    },
  );

  test("is refused from a folder that holds more than the release", () => {
    const f = fixture({ plugin: false });
    const { apply, record } = updated(f, "1.0.0-0a025ec878cf", "extra");
    expect(apply).toThrow("Unknown native output preserved");
    expect(read(record)).toContain("1.0.0-0a025ec878cf");
  });

  test("is refused from another plugin's folder, although that holds the release", () => {
    const f = fixture({ plugin: false });
    const { apply, record } = updated(f, "../other/1.0.0");
    expect(apply).toThrow("Unknown native output preserved");
    expect(
      field(
        JSON.parse(read(record)),
        "plugins",
        "kit@personal-collections",
        0,
        "installPath",
      ),
    ).toEndWith(path.join("other", "1.0.0"));
  });

  test("is refused when its record doesn't name the folder that holds the release", () => {
    const f = fixture({ plugin: false });
    const kit = claudeKit(f, "0.9.0", () => {
      fs.cpSync(f.kitSource, path.join(path.dirname(kit.loaded), "1.0.0"), {
        recursive: true,
      });
      fs.writeFileSync(
        kit.record,
        read(kit.record).replace(
          JSON.stringify(kit.loaded),
          JSON.stringify(path.join(f.dir, "elsewhere", "1.0.0")),
        ),
      );
    });
    expect(kit.apply).toThrow("install record does not name");
  });

  test("is refused when its record holds two user entries", () => {
    const f = fixture({ plugin: false });
    const { apply, loaded, record } = claudeKit(f);
    const entry = field(
      JSON.parse(read(record)),
      "plugins",
      "kit@personal-collections",
      0,
    );
    const before = JSON.stringify({
      version: 2,
      plugins: { "kit@personal-collections": [entry, entry] },
    });
    fs.writeFileSync(record, before);
    const step = STEPS.repairRecord(record, "kit@personal-collections", loaded);
    expect(apply).toThrow(`install record does not name`);
    expect(apply).toThrow(` · ${step}`);
    expect(read(record)).toBe(before);
    // The step, followed: one user entry, with the folder that it names.
    write(
      record,
      JSON.stringify({
        version: 2,
        plugins: {
          "kit@personal-collections": [
            { ...asRecord(entry), scope: "user", installPath: loaded },
          ],
        },
      }),
    );
    apply();
    expect(path.basename(installPath(record))).toStartWith("1.0.0-notes.");
  });

  // The one copy a sync made of a plugin folder, which its warning names.
  const copied = (f: Fixture, folder: string) => {
    const [line = "", ...more] = f.warnings.filter((text) =>
      text.startsWith("edited-backup: Plugin folder backed up"),
    );
    expect(more).toEqual([]);
    const [, copy = "", from] =
      / replaces it: (.+) holds what (.+) holds$/u.exec(line) ?? [];
    expect(from).toBe(folder);
    expect(copy.split(path.sep).slice(-3)).toEqual([
      "copied",
      "kit@personal-collections",
      path.basename(folder),
    ]);
    return copy;
  };

  test("whose loaded folder was edited gets the release beside it, and the edit stays there and in the backup", () => {
    const f = fixture({ plugin: false });
    const { apply, loaded, record } = claudeKit(f);
    write(path.join(loaded, "hand.txt"), "Mine.\n");
    write(path.join(loaded, ".in_use", "123"), "");
    const edited = f.roots.treeDigestSync(loaded);
    apply();
    expect(f.roots.treeDigestSync(loaded)).toBe(edited);
    const copy = copied(f, loaded);
    expect(read(path.join(copy, "hand.txt"))).toBe("Mine.\n");
    expect(fs.existsSync(path.join(copy, ".in_use"))).toBe(false);
    expect(path.basename(installPath(record))).toStartWith("1.0.0-notes.");
    expect(fs.existsSync(path.join(installPath(record), "hand.txt"))).toBe(
      false,
    );
  });

  test("whose accepted folder was edited gets a new one, and the next sync changes nothing", () => {
    const f = fixture({ plugin: false });
    const { apply, record, moved } = claudeKit(f);
    apply();
    const accepted = installPath(record);
    write(path.join(accepted, "hand.txt"), "Mine.\n");
    expect(moved()).toEqual([]);
    apply();
    const next = installPath(record);
    expect(next).not.toBe(accepted);
    expect(fs.existsSync(path.join(next, "hand.txt"))).toBe(false);
    expect(read(path.join(accepted, "hand.txt"))).toBe("Mine.\n");
    expect(read(path.join(copied(f, accepted), "hand.txt"))).toBe("Mine.\n");
    expect(apply()).toBe(0);
    expect(installPath(record)).toBe(next);
    expect(fs.readdirSync(path.dirname(next))).toHaveLength(3);
  });

  test("whose edited folder changes while it is copied stops the sync, and its record stays", () => {
    const f = fixture({ plugin: false });
    const { apply, loaded, record } = claudeKit(f);
    write(path.join(loaded, "hand.txt"), "Mine.\n");
    const before = read(record);
    const copy = fs.cpSync;
    const spy = spyOn(fs, "cpSync").mockImplementation((from, to, options) => {
      if (from === path.join(loaded, "hand.txt")) {
        write(from, "Mine, and more.\n");
      }
      copy(from, to, options);
    });
    try {
      expect(apply).toThrow("Content changed before backup");
    } finally {
      spy.mockRestore();
    }
    expect(read(record)).toBe(before);
    expect(f.warnings).toEqual([]);
  });

  test("whose record names a release that no sync accepted moves on to the new one, with that folder in the backup", () => {
    const f = fixture({ plugin: false });
    const kit = updated(f, "1.0.0-0a025ec878cf");
    write(path.join(kit.loaded, "older.txt"), "Another release.\n");
    kit.apply();
    expect(read(path.join(kit.loaded, "older.txt"))).toBe("Another release.\n");
    expect(read(path.join(copied(f, kit.loaded), "older.txt"))).toBe(
      "Another release.\n",
    );
  });

  test("that was uninstalled is installed again over another release's folder, which goes to the backup", () => {
    const f = fixture({ plugin: false });
    const kit = claudeKit(
      f,
      "1.0.0",
      () => {
        fs.rmSync(kit.loaded, { recursive: true });
        fs.cpSync(f.kitSource, kit.loaded, { recursive: true });
        fs.writeFileSync(
          kit.record,
          JSON.stringify({
            version: 2,
            plugins: {
              "kit@personal-collections": [
                { scope: "user", installPath: kit.loaded, version: "1.0.0" },
              ],
            },
          }),
        );
      },
      false,
    );
    write(path.join(kit.loaded, "older.txt"), "Another release.\n");
    kit.apply();
    expect(fs.existsSync(path.join(kit.loaded, "older.txt"))).toBe(false);
    expect(read(path.join(copied(f, kit.loaded), "older.txt"))).toBe(
      "Another release.\n",
    );
  });

  // What `claude plugin install` writes into Claude Code's record.
  const recordKit = (kit: { loaded: string; record: string }) => {
    fs.writeFileSync(
      kit.record,
      JSON.stringify({
        version: 2,
        plugins: {
          "kit@personal-collections": [
            {
              scope: "user",
              installPath: kit.loaded,
              version: path.basename(kit.loaded),
            },
          ],
        },
      }),
    );
  };

  // The kit after an edit in the folder that Claude Code ran it from and an uninstall by hand. Claude Code installs it
  // into `folder` again.
  const uninstalled = (folder: string, notes = false) => {
    const f = fixture({ plugin: false });
    if (!notes) {
      f.setup = { ...f.setup, noteRules: [] };
    }
    const first = claudeKit(f, folder, () => {});
    first.apply();
    const edited = installPath(first.record);
    write(path.join(edited, "hand.txt"), "Mine.\n");
    const kit = claudeKit(
      f,
      folder,
      () => {
        fs.rmSync(kit.loaded, { recursive: true });
        fs.cpSync(f.kitSource, kit.loaded, { recursive: true });
        recordKit(kit);
      },
      false,
    );
    return { f, kit, edited };
  };

  // The lock says 1.0.0. Claude Code can take another version from the plugin or its marketplace, or use the commit.
  test.each(["1.0.0", "2.3.0", "0a025ec878cf"])(
    "that was uninstalled is installed over its edited folder %s, which goes to the backup",
    (folder) => {
      const { f, kit, edited } = uninstalled(folder);
      expect(edited).toBe(kit.loaded);
      const beside = path.dirname(kit.loaded);
      for (const other of ["0.8.0", "0123456789ab"]) {
        write(path.join(beside, other, "node_modules", "x.js"), "x\n");
        fs.symlinkSync(beside, path.join(beside, other, "link"), "junction");
      }
      kit.apply();
      expect(fs.existsSync(path.join(edited, "hand.txt"))).toBe(false);
      expect(installPath(kit.record)).toBe(edited);
      expect(read(path.join(copied(f, edited), "hand.txt"))).toBe("Mine.\n");
      expect(f.warnings).toHaveLength(1);
    },
  );

  test("that was uninstalled gets an edit in the sync's own build into the backup", () => {
    const { f, kit, edited } = uninstalled("1.0.0", true);
    expect(edited).not.toBe(kit.loaded);
    kit.apply();
    expect(read(path.join(copied(f, edited), "hand.txt"))).toBe("Mine.\n");
    const now = installPath(kit.record);
    expect(fs.existsSync(path.join(now, "hand.txt"))).toBe(false);
  });

  test("that was uninstalled gets an edit in its version folder into the backup when the sync's own build has none", () => {
    const { f, kit, edited } = uninstalled("1.0.0", true);
    fs.renameSync(
      path.join(edited, "hand.txt"),
      path.join(kit.loaded, "hand.txt"),
    );
    kit.apply();
    expect(read(path.join(copied(f, kit.loaded), "hand.txt"))).toBe("Mine.\n");
    expect(f.warnings).toHaveLength(1);
  });

  test("that was uninstalled gets the edits in both of its folders into the backup", () => {
    const { f, kit, edited } = uninstalled("1.0.0", true);
    write(path.join(kit.loaded, "hand.txt"), "Mine too.\n");
    kit.apply();
    const copies = path.join(
      f.dir,
      "backup",
      "copied",
      "kit@personal-collections",
    );
    expect(
      [kit.loaded, edited].map((folder) =>
        read(path.join(copies, path.basename(folder), "hand.txt")),
      ),
    ).toEqual(["Mine too.\n", "Mine.\n"]);
    expect(f.warnings).toHaveLength(2);
  });

  test("that was uninstalled stops the sync when its version folder holds a node_modules folder beside the edited one", () => {
    const { f, kit, edited } = uninstalled("1.0.0", true);
    const module = path.join(kit.loaded, "node_modules", "x.js");
    write(module, "x\n");
    expect(kit.apply).toThrow("Unverified existing content preserved");
    expect(fs.existsSync(module)).toBe(true);
    expect(read(path.join(edited, "hand.txt"))).toBe("Mine.\n");
    expect(f.warnings).toEqual([]);
  });

  test("that was uninstalled is installed when the folder that its receipt names is gone", () => {
    const { f, kit, edited } = uninstalled("1.0.0", true);
    fs.rmSync(edited, { recursive: true });
    kit.apply();
    expect(fs.existsSync(installPath(kit.record))).toBe(true);
    expect(f.warnings).toEqual([]);
  });

  test("that was uninstalled is installed when its receipt names an edited folder outside its cache", () => {
    const { f, kit, edited } = uninstalled("1.0.0");
    const elsewhere = path.join(f.dir, "elsewhere", "1.0.0");
    fs.mkdirSync(path.dirname(elsewhere));
    fs.renameSync(edited, elsewhere);
    const receipts = path.join(f.roots.codexHome, "dotfiles", "accepted");
    for (const name of fs.readdirSync(receipts)) {
      const receipt = path.join(receipts, name);
      fs.writeFileSync(
        receipt,
        read(receipt).replaceAll(
          JSON.stringify(edited),
          JSON.stringify(elsewhere),
        ),
      );
    }
    fs.cpSync(f.kitSource, kit.loaded, { recursive: true });
    kit.apply();
    expect(installPath(kit.record)).toBe(kit.loaded);
    expect(read(path.join(elsewhere, "hand.txt"))).toBe("Mine.\n");
    expect(f.warnings).toEqual([]);
  });

  test.each([
    [
      "a node_modules folder",
      "Unowned tree content preserved",
      (folder: string) => {
        write(path.join(folder, "node_modules", "x.js"), "x\n");
      },
    ],
    [
      "a link",
      "Refusing a linked working copy",
      (folder: string) => {
        fs.symlinkSync(folder, path.join(folder, "link"), "junction");
      },
    ],
  ])(
    "that was uninstalled stops the sync when its edited folder holds %s",
    (_name, why, add) => {
      const { f, kit, edited } = uninstalled("2.3.0");
      add(edited);
      expect(kit.apply).toThrow(why);
      expect(read(path.join(edited, "hand.txt"))).toBe("Mine.\n");
      expect(f.warnings).toEqual([]);
      moveNamedAside(f, kit.apply);
      kit.apply();
      expect(f.warnings).toHaveLength(1);
    },
  );

  test("that was uninstalled is installed again when its folder still holds the release", () => {
    const f = fixture({ plugin: false });
    f.setup = { ...f.setup, noteRules: [] };
    claudeKit(f).apply();
    let installs = 0;
    const again = claudeKit(
      f,
      "1.0.0",
      () => {
        installs += 1;
        recordKit(again);
      },
      false,
    );
    again.apply();
    expect(installs).toBe(1);
    expect(installPath(again.record)).toBe(again.loaded);
    expect(f.warnings).toEqual([]);
  });

  test("stops the sync when its folder holds a node_modules folder", () => {
    const f = fixture({ plugin: false });
    const { apply, loaded, record } = claudeKit(f);
    const before = read(record);
    write(path.join(loaded, "node_modules", "x.js"), "x\n");
    expect(apply).toThrow("Unverified existing content preserved");
    expect(read(record)).toBe(before);
    expect(f.warnings).toEqual([]);
    moveNamedAside(f, apply);
    apply();
    expect(read(record)).not.toBe(before);
  });
});

describe("applySync", () => {
  // The plans made under the lock observe the stand-in home as plan() does.
  const applied = (
    f: Fixture,
    current: Plan,
    lockPath?: string,
    moved: Array<[string, string]> = [],
  ) =>
    Effect.runPromise(
      Effect.gen(function* () {
        const attempt = Effect.result(
          applySync(f.setup, f.device, current, {
            backupEdits: (from, to) => {
              moved.push([from, to]);
            },
            configurations: f.configurations,
            validate: noValidation,
            approvedHooks: null,
            validateProposed: noValidation,
            observe: () => ({ codex: observe(f) }),
            warn: (line) => {
              f.warnings.push(line);
            },
            held: f.held,
            codexProcesses: () => running(f),
          }),
        );
        if (lockPath === undefined) {
          return yield* attempt;
        }
        const lock = yield* ProcessLock;
        return yield* lock.withLock(lockPath, attempt);
      }).pipe(
        Effect.provide(Layer.mergeAll(CommandRunner.layer, ProcessLock.layer)),
      ),
    );

  test("stops while another run holds the sync lock Python's sync takes, and writes nothing", async () => {
    const f = fixture();
    const current = await plan(f);
    const lockPath = path.join(f.roots.codexHome, "dotfiles", "sync.lock");
    const outcome = await applied(f, current, lockPath);
    expect(Result.isFailure(outcome) && outcome.failure.message).toBe(
      lockHeldText(lockPath),
    );
    expect([installed(f), receiptPaths(f)]).toEqual([null, []]);
  });

  test("installs over an edited plugin, skill and rules file and reports each backup", async () => {
    const f = fixture();
    await sync(f);
    const plugin = installed(f) ?? "";
    write(path.join(plugin, "ordinary.txt"), "my edit\n");
    write(path.join(f.loose, "SKILL.md"), "My loose skill.\n");
    write(f.rules, "My rules.\n");
    const current = await plan(f);
    expect(planExitCode(current)).toBe(2);
    const moved: Array<[string, string]> = [];
    const outcome = await applied(f, current, undefined, moved);
    expect(moved.map(([from]) => from).sort()).toEqual(
      [plugin, f.loose].sort(),
    );
    const folder = path.dirname(moved[0]?.[1] ?? "");
    expect(path.basename(folder)).toBe("edited");
    expect(path.dirname(path.dirname(folder))).toBe(
      path.join(f.roots.codexHome, "sync-backups", "dotfiles"),
    );
    const kept = Object.fromEntries(moved.map(([from, to]) => [from, to]));
    expect(read(path.join(kept[plugin] ?? "", "ordinary.txt"))).toBe(
      "my edit\n",
    );
    expect(read(path.join(kept[f.loose] ?? "", "SKILL.md"))).toBe(
      "My loose skill.\n",
    );
    expect(handEditBackups(f).map(read)).toEqual(["My rules.\n"]);
    expect(JSON.parse(read(path.join(folder, "moved.json")))).toEqual(
      Object.fromEntries(moved.map(([from, to]) => [path.basename(to), from])),
    );
    expect(
      Result.isSuccess(outcome) && planExitCode(outcome.success.plan),
    ).toBe(0);
    expect(read(path.join(installed(f) ?? "", "ordinary.txt"))).not.toBe(
      "my edit\n",
    );
    expect(read(path.join(f.loose, "SKILL.md"))).toBe("A loose skill.\n");
    expect(read(f.rules)).toBe("Managed rules.\n");
  });

  for (const change of ["version", "same version", "install note"]) {
    test(`backs up a recorded plugin edit on a change of ${change}`, async () => {
      const f = fixture();
      await sync(f);
      const plugin = installed(f) ?? "";
      write(path.join(plugin, "ordinary.txt"), "Mine.\n");
      if (change === "install note") {
        f.setup = {
          ...f.setup,
          noteRules: [{ match: "Read", note: "updated note" }],
        };
      } else {
        reviseKit(
          f,
          { "ordinary.txt": "New release.\n" },
          change === "version" ? "2.0.0" : "1.0.0",
        );
      }
      const moved: Array<[string, string]> = [];
      const result = await applied(f, await plan(f), undefined, moved);
      expect(
        Result.isFailure(result)
          ? result.failure.message
          : planExitCode(result.success.plan),
      ).toBe(0);
      expect(moved.map(([from]) => from)).toEqual([plugin]);
      expect(read(path.join(moved[0]?.[1] ?? "", "ordinary.txt"))).toBe(
        "Mine.\n",
      );
      const folder = installed(f) ?? "";
      if (change === "install note") {
        expect(read(path.join(folder, "skills", "one", "SKILL.md"))).toContain(
          "updated note",
        );
      } else {
        expect(read(path.join(folder, "ordinary.txt"))).toBe("New release.\n");
      }
      assertCodexKeepsTheFolder(f, folder);
      expect(planExitCode(await plan(f))).toBe(0);
    });
  }

  test("an upgrade recognises the catalog copy, pristine release and overlaid target as known images", async () => {
    for (const kind of ["catalog", "pristine", "target"]) {
      const f = fixture();
      await sync(f);
      const plugin = installed(f) ?? "";
      reviseKit(f, { "ordinary.txt": "New release.\n" });
      if (kind === "target") {
        write(path.join(plugin, "ordinary.txt"), "New release.\n");
      } else {
        const source = kind === "catalog" ? catalogSource(f) : f.kitSource;
        fs.rmSync(plugin, { recursive: true });
        fs.cpSync(source, plugin, { recursive: true });
      }
      const moved: Array<[string, string]> = [];
      const result = await applied(f, await plan(f), undefined, moved);
      expect(moved).toEqual([]);
      expect(
        Result.isSuccess(result) && planExitCode(result.success.plan),
      ).toBe(0);
      expect(read(path.join(installed(f) ?? "", "ordinary.txt"))).toBe(
        "New release.\n",
      );
    }
  });

  /** The backup of a folder that somebody changed or added, which the one warning about it names. */
  function copyOf(f: Fixture, folder: string): string {
    const named = f.warnings.filter((line) =>
      line.endsWith(` ${folder} holds`),
    );
    expect(named).toHaveLength(1);
    const [, copy = ""] =
      /^Plugin folder backed up before the release replaces it: (.+) holds what /u.exec(
        named[0] ?? "",
      ) ?? [];
    return copy;
  }

  test("a changed version exposed under an edited plugin goes into the backup too", async () => {
    const f = fixture();
    await sync(f);
    const plugin = installed(f) ?? "";
    write(path.join(plugin, "ordinary.txt"), "Mine.\n");
    const older = path.join(path.dirname(plugin), "1.0.0");
    write(path.join(older, "local.txt"), "Independent.\n");
    const before = image(older);
    reviseKit(f, {}, "2.0.0");
    const moved: Array<[string, string]> = [];
    const result = await applied(f, await plan(f), undefined, moved);
    expect(Result.isSuccess(result) && planExitCode(result.success.plan)).toBe(
      0,
    );
    expect(moved.map(([from]) => from)).toEqual([plugin]);
    expect(image(copyOf(f, older))).toEqual(before);
    expect(path.basename(installed(f) ?? "")).toStartWith("2.0.0");
  });

  test("an independently owned version exposed under an edited plugin stops the upgrade", async () => {
    for (const extra of [".git/index", "project/node_modules/local"]) {
      const f = fixture();
      await sync(f);
      const plugin = installed(f) ?? "";
      const file = write(path.join(plugin, "ordinary.txt"), "Mine.\n");
      const other = write(
        path.join(path.dirname(plugin), "1.0.0", extra),
        "Independent.\n",
      );
      reviseKit(f, {}, "2.0.0");
      const moved: Array<[string, string]> = [];
      const result = await applied(f, await plan(f), undefined, moved);
      expect(Result.isFailure(result)).toBe(true);
      expect(moved).toEqual([]);
      expect(read(other)).toBe("Independent.\n");
      expect(read(file)).toBe("Mine.\n");
    }
  });

  // With no install overlay the first release is the plain version folder. Each
  // subsequent release at that manifest version leaves another real copy behind.
  async function revisedKit(revisions: number) {
    const f = fixture();
    f.setup = { ...f.setup, noteRules: [] };
    await sync(f);
    const cache = kitFolder(f);
    const first = path.join(cache, "1.0.0");
    expect(installed(f)).toBe(first);
    for (let i = 1; i <= revisions; i++) {
      reviseKit(f, { "ordinary.txt": `Revision ${String(i)}.\n` });
      expect(planExitCode((await sync(f)).plan)).toBe(0);
    }
    const active = installed(f) ?? "";
    expect(path.basename(active)).toStartWith("1.0.0+notes.");
    expect(fs.readdirSync(cache)).toHaveLength(revisions + 1);
    reviseKit(f, { "ordinary.txt": "Version two.\n" }, "2.0.0");
    return { f, cache, first, active };
  }

  for (const revisions of [1, 2]) {
    test(`an edited plugin upgrades and repeats silently (same-version revisions: ${String(revisions)})`, async () => {
      const { f, active, cache } = await revisedKit(revisions);
      write(
        path.join(active, "ordinary.txt"),
        new Uint8Array([0, 13, 10, 255]),
      );
      const edited = image(active);
      const moved: Array<[string, string]> = [];
      const result = await applied(f, await plan(f), undefined, moved);
      expect(
        Result.isFailure(result)
          ? result.failure.message
          : planExitCode(result.success.plan),
      ).toBe(0);
      expect(moved.map(([from]) => from)).toEqual([active]);
      const backup = moved[0]?.[1] ?? "";
      expect(image(backup)).toEqual(edited);
      expect(fs.readdirSync(cache)).toEqual(["2.0.0"]);
      expect(read(path.join(cache, "2.0.0", "ordinary.txt"))).toBe(
        "Version two.\n",
      );
      const calls = codexCalls(f);
      expect(
        Result.isSuccess(await applied(f, await plan(f), undefined, moved)),
      ).toBe(true);
      expect(moved).toHaveLength(1);
      expect(codexCalls(f)).toEqual(calls);
      expect(image(backup)).toEqual(edited);
    });
  }

  test("a clean active plugin upgrades across three verified cache folders", async () => {
    const { f, cache } = await revisedKit(2);
    const moved: Array<[string, string]> = [];
    const result = await applied(f, await plan(f), undefined, moved);
    expect(Result.isSuccess(result) && planExitCode(result.success.plan)).toBe(
      0,
    );
    expect(moved).toEqual([]);
    expect(fs.readdirSync(cache)).toEqual(["2.0.0"]);
  });

  const kitIdentity = "plugin:codex:kit@personal";

  function legacyReceipt(f: Fixture) {
    const stored = receipt(f, kitIdentity);
    const accepted = record(stored, "accepted");
    delete accepted["cached_versions"];
    write(receiptFile(f, kitIdentity), JSON.stringify({ ...stored, accepted }));
    expect(
      field(receipt(f, kitIdentity), "accepted", "cached_versions"),
    ).toBeUndefined();
  }

  test("legacy cache evidence carries the pristine version through two edited overlays", async () => {
    const f = fixture();
    await sync(f);
    legacyReceipt(f);
    const moved: Array<[string, string]> = [];
    for (const version of ["1.0.0", "2.0.0"]) {
      write(
        path.join(installed(f) ?? "", "ordinary.txt"),
        `Edit before ${version}.\n`,
      );
      reviseKit(f, { "ordinary.txt": `Revision at ${version}.\n` }, version);
      const result = await applied(f, await plan(f), undefined, moved);
      expect(
        Result.isSuccess(result) && planExitCode(result.success.plan),
      ).toBe(0);
    }
    expect(moved.map(([, to]) => read(path.join(to, "ordinary.txt")))).toEqual([
      "Edit before 1.0.0.\n",
      "Edit before 2.0.0.\n",
    ]);
  });

  for (const marker of [".in_use", ".orphaned_at"]) {
    test(`legacy cache evidence never authorizes ${marker} ignored by a release digest`, async () => {
      const f = fixture();
      await sync(f);
      legacyReceipt(f);
      const first = path.join(kitFolder(f), "1.0.0");
      write(path.join(first, marker), "Local content.\n");
      reviseKit(f, {}, "2.0.0");
      const result = await applied(f, await plan(f));
      expect(
        Result.isSuccess(result) && planExitCode(result.success.plan),
      ).toBe(0);
      expect(read(path.join(copyOf(f, first), marker))).toBe(
        "Local content.\n",
      );
    });
  }

  test("a name carrying its own digest cannot authorize removal of an unverified cache folder without a backup", async () => {
    const { f, cache } = await revisedKit(1);
    const extra = path.join(f.dir, "unverified");
    write(path.join(extra, "local.txt"), "Independent.\n");
    const folder = path.join(
      cache,
      versionFolder("0.8.0", imageDigest(image(extra)), new Date()),
    );
    fs.renameSync(extra, folder);
    const result = await applied(f, await plan(f));
    expect(Result.isSuccess(result) && planExitCode(result.success.plan)).toBe(
      0,
    );
    expect(read(path.join(copyOf(f, folder), "local.txt"))).toBe(
      "Independent.\n",
    );
  });

  for (const code of ["ETIMEDOUT", "EACCES"]) {
    test(`a cache read failure (${code}) reports the failing read and preserves all versions`, async () => {
      const { f, first, active, cache } = await revisedKit(2);
      const file = path.join(first, "ordinary.txt");
      write(path.join(active, "ordinary.txt"), "Edited.\n");
      const before = snapshot(cache);
      const current = await plan(f);
      const failedRead = new Proxy(fs.readFileSync, {
        apply(readFile, _receiver, args: Parameters<typeof fs.readFileSync>) {
          if (args[0] === file) {
            throw Object.assign(new Error(`${code} reading ${file}`), { code });
          }
          return readFile(...args);
        },
      });
      const spy = spyOn(fs, "readFileSync").mockImplementation(failedRead);
      try {
        const result = await applied(f, current);
        expect(Result.isFailure(result) && result.failure.message).toContain(
          `${code} reading ${file}`,
        );
      } finally {
        spy.mockRestore();
      }
      expect(snapshot(cache)).toEqual(before);
    });
  }

  for (const extra of [
    ".git/index",
    "project/node_modules/demo/index.js",
    "__pycache__/.git/index",
    "__pycache__/local-work.txt",
  ]) {
    test(`preserves ${extra} in the oldest cache folder before moving any edit`, async () => {
      const { f, active, first, cache } = await revisedKit(2);
      write(path.join(active, "ordinary.txt"), "Active edit.\n");
      write(path.join(f.loose, "SKILL.md"), "Loose edit.\n");
      write(path.join(first, ...extra.split("/")), "Independent.\n");
      const before = snapshot(cache);
      const records = snapshot(f.receipts);
      const backups = path.join(f.roots.codexHome, "sync-backups", "dotfiles");
      const saved = snapshot(backups);
      const calls = codexCalls(f);
      const result = await applied(f, await plan(f));
      expect(Result.isFailure(result) && result.failure.message).toContain(
        first,
      );
      expect(snapshot(cache)).toEqual(before);
      expect(snapshot(f.receipts)).toEqual(records);
      expect(snapshot(backups)).toEqual(saved);
      expect(codexCalls(f)).toEqual(calls);
      expect(skillText(f)).toBe("Loose edit.\n");
    });
  }

  for (const version of ["1.0.0", "2.0.0"]) {
    test(`a clean active plugin with an older cache edit takes a ${version} release once the backup holds the edit`, async () => {
      const { f, first } = await revisedKit(2);
      reviseKit(f, { "ordinary.txt": "Next release.\n" }, version);
      write(path.join(first, "ordinary.txt"), "Independent.\n");
      const before = image(first);
      const result = await applied(f, await plan(f));
      expect(
        Result.isSuccess(result) && planExitCode(result.success.plan),
      ).toBe(0);
      expect(image(copyOf(f, first))).toEqual(before);
      expect(read(path.join(installed(f) ?? "", "ordinary.txt"))).toBe(
        "Next release.\n",
      );
    });
  }

  test("a cached version with only generated Python bytecode still upgrades", async () => {
    const { f, first } = await revisedKit(1);
    write(
      path.join(first, "__pycache__", "demo.cpython-313.pyc"),
      "Generated.\n",
    );
    const result = await applied(f, await plan(f));
    expect(Result.isSuccess(result) && planExitCode(result.success.plan)).toBe(
      0,
    );
  });

  test("a version that an old receipt has no proof for goes into the backup", async () => {
    const { f, first, active } = await revisedKit(1);
    legacyReceipt(f);
    write(path.join(active, "ordinary.txt"), "Active edit.\n");
    const before = image(first);
    const result = await applied(f, await plan(f));
    expect(Result.isSuccess(result) && planExitCode(result.success.plan)).toBe(
      0,
    );
    expect(image(copyOf(f, first))).toEqual(before);
  });

  test("a loaded version that no receipt names still stops the update", async () => {
    const { f, cache } = await revisedKit(1);
    const mine = path.join(cache, "1.5.0");
    write(path.join(mine, "local.txt"), "Independent.\n");
    write(
      path.join(mine, ".codex-plugin", "plugin.json"),
      '{"name":"kit","version":"1.5.0"}',
    );
    const before = snapshot(cache);
    const result = await applied(f, await plan(f));
    expect(Result.isFailure(result) && result.failure.message).toContain(mine);
    expect(snapshot(cache)).toEqual(before);
  });

  test.skipIf(process.platform === "win32")(
    "a nested link in an older cache blocks native removal",
    async () => {
      const { f, first } = await revisedKit(2);
      const link = path.join(first, "skills", "link");
      fs.symlinkSync(f.rules, link);
      const result = await applied(f, await plan(f));
      expect(Result.isFailure(result) && result.failure.message).toContain(
        link,
      );
      expect(fs.readlinkSync(link)).toBe(f.rules);
    },
  );

  test.skipIf(process.platform === "win32")(
    "a linked cached version stays in place even when its target has the recorded bytes",
    async () => {
      const { f, cache } = await revisedKit(2);
      const middle = path.join(cache, fs.readdirSync(cache).sort()[1] ?? "");
      const outside = path.join(f.dir, "outside");
      fs.renameSync(middle, outside);
      fs.symlinkSync(outside, middle, "dir");
      const before = snapshot(outside);
      const result = await applied(f, await plan(f));
      expect(Result.isFailure(result) && result.failure.message).toEndWith(
        `${middle} · ${STEPS.moveAside(middle)}`,
      );
      expect(fs.readlinkSync(middle)).toBe(outside);
      expect(snapshot(outside)).toEqual(before);
    },
  );

  test.skipIf(process.platform === "win32")(
    "a linked plugin cache blocks the first native install",
    async () => {
      const f = fixture();
      const outside = path.join(f.dir, "outside");
      fs.mkdirSync(outside);
      const cache = kitFolder(f);
      fs.mkdirSync(path.dirname(cache), { recursive: true });
      fs.symlinkSync(outside, cache, "dir");
      const result = await applied(f, await plan(f));
      expect(Result.isFailure(result) && result.failure.message).toEndWith(
        `${cache} · ${STEPS.moveAside(cache)}`,
      );
      expect(fs.readlinkSync(cache)).toBe(outside);
      expect(fs.readdirSync(outside)).toEqual([]);
    },
  );

  test("an older cache edit arriving after the active one was backed up goes into the backup too", async () => {
    const { f, first, active } = await revisedKit(2);
    write(path.join(active, "ordinary.txt"), "Edited.\n");
    const late = path.join(first, "late.txt");
    const moved: Array<[string, string]> = [];
    const spy = spyOn(fs, "renameSync").mockImplementation((from, to) => {
      realRename(from, to);
      if (from === active) write(late, "Late edit.\n");
    });
    try {
      const result = await applied(f, await plan(f), undefined, moved);
      expect(
        Result.isSuccess(result) && planExitCode(result.success.plan),
      ).toBe(0);
    } finally {
      spy.mockRestore();
    }
    expect(
      moved.map(([from, to]) => [from, read(path.join(to, "ordinary.txt"))]),
    ).toEqual([[active, "Edited.\n"]]);
    expect(read(path.join(copyOf(f, first), "late.txt"))).toBe("Late edit.\n");
  });

  // The device as a kill leaves it right before the rename onto a path that when picks.
  async function killedBefore(
    f: Fixture,
    when: (target: string) => boolean,
  ): Promise<void> {
    const killed = `${f.dir}-killed`;
    const spy = spyOn(fs, "renameSync").mockImplementation((from, to) => {
      if (!fs.existsSync(killed) && when(String(to))) {
        fs.cpSync(f.dir, killed, { recursive: true, verbatimSymlinks: true });
      }
      realRename(from, to);
    });
    try {
      expect(planExitCode((await sync(f)).plan)).toBe(0);
    } finally {
      spy.mockRestore();
    }
    fs.rmSync(f.dir, { recursive: true });
    realRename(killed, f.dir);
  }

  for (const [killed, next] of [
    ["a first install", "3.0.0"],
    ["an update", "3.0.0"],
    // These two install without `codex plugin add`.
    ["new content of the same version", "3.0.0"],
    ["new content of the same version", "1.0.0"],
  ] as const) {
    for (const [stop, isStop] of [
      [
        "before the adapted copy is in place",
        (f: Fixture, target: string) => path.dirname(target) === kitFolder(f),
      ],
      [
        "before its receipt is saved",
        (f: Fixture, target: string) =>
          target ===
          new AcceptedInstallations(f.setup, f.device).receiptPath(kitIdentity),
      ],
    ] as const) {
      test(`release ${next} follows ${killed} that was killed ${stop}`, async () => {
        const f = fixture();
        if (killed !== "a first install") {
          await sync(f);
          reviseKit(
            f,
            { "ordinary.txt": "Killed release.\n" },
            killed === "an update" ? "2.0.0" : "1.0.0",
          );
        }
        await killedBefore(f, (target) => isStop(f, target));
        expect(installed(f)).not.toBeNull();

        reviseKit(f, { "ordinary.txt": "Newer release.\n" }, next);
        const moved: Array<[string, string]> = [];
        const result = await applied(f, await plan(f), undefined, moved);
        expect(
          Result.isFailure(result)
            ? result.failure.message
            : planExitCode(result.success.plan),
        ).toBe(0);
        expect(read(path.join(installed(f) ?? "", "ordinary.txt"))).toBe(
          "Newer release.\n",
        );
        expect([moved, f.warnings]).toEqual([[], []]);
        const begun = path.join(f.roots.codexHome, "dotfiles", "installing");
        expect(fs.readdirSync(begun)).toEqual([]);
      });
    }
  }

  test("an edit of the folder that a killed update left still stops the next one", async () => {
    const f = fixture();
    await killedBefore(f, (target) => path.dirname(target) === kitFolder(f));
    const file = write(
      path.join(installed(f) ?? "", "ordinary.txt"),
      "Mine.\n",
    );
    reviseKit(f, {}, "3.0.0");
    const result = await applied(f, await plan(f));
    expect(Result.isFailure(result) && result.failure.message).toContain(
      path.dirname(file),
    );
    expect(read(file)).toBe("Mine.\n");
  });

  for (const change of ["changed", "appeared", "disappeared"]) {
    test(`native install rechecks a cache folder that ${change} after preparation`, async () => {
      const { f, cache, first } = await revisedKit(2);
      const folder = change === "appeared" ? path.join(cache, "0.9.0") : first;
      const file = path.join(folder, "local-work.txt");
      const calls = codexCalls(f);
      const message = await stopped(f, undefined, () => {
        if (change === "disappeared")
          fs.renameSync(folder, path.join(f.dir, "elsewhere"));
        else write(file, "Independent.\n");
      });
      expect(message).toEndWith(`${folder} · ${STEPS.pullAgain()}`);
      if (change !== "disappeared") expect(read(file)).toBe("Independent.\n");
      expect(
        codexCalls(f)
          .slice(calls.length)
          .filter((args) => args[1] === "add"),
      ).toEqual([]);
    });
  }

  test("native install rechecks the receipt that supplied the cache evidence", async () => {
    const { f, cache } = await revisedKit(2);
    const file = receiptFile(f, kitIdentity);
    const before = snapshot(cache);
    const message = await stopped(f, undefined, () => {
      legacyReceipt(f);
    });
    expect(message).toContain(file);
    expect(snapshot(cache)).toEqual(before);
  });

  test("native install rechecks the receipt from before the active folder moved", async () => {
    const { f, first, active } = await revisedKit(2);
    const file = write(path.join(active, "ordinary.txt"), "Edit.\n");
    const saved = receiptFile(f, kitIdentity);
    const moved: Array<[string, string]> = [];
    const spy = spyOn(fs, "renameSync").mockImplementation((from, to) => {
      realRename(from, to);
      if (from === active) {
        write(
          saved,
          JSON.stringify({ ...receipt(f, kitIdentity), competing: true }),
        );
      }
    });
    try {
      const result = await applied(f, await plan(f), undefined, moved);
      expect(Result.isFailure(result) && result.failure.message).toContain(
        saved,
      );
    } finally {
      spy.mockRestore();
    }
    expect(receipt(f, kitIdentity)["competing"]).toBe(true);
    expect(read(path.join(first, "ordinary.txt"))).toBe(
      "ordinary release bytes\n",
    );
    expect(fs.existsSync(file)).toBe(false);
    expect(read(path.join(moved[0]?.[1] ?? "", "ordinary.txt"))).toBe(
      "Edit.\n",
    );
  });

  test("a changed plugin intent cannot stand in for a shared-setting blocker", async () => {
    const f = fixture();
    const npmrc = releaseSetting(f);
    await sync(f);
    const plugin = installed(f) ?? "";
    const file = write(path.join(plugin, "ordinary.txt"), "Mine.\n");
    write(npmrc, "min-release-age=0\n");
    reviseKit(f, {}, "2.0.0");
    const before = fs.readdirSync(
      path.join(f.roots.codexHome, "sync-backups", "dotfiles"),
    );
    expect(Result.isFailure(await applied(f, await plan(f)))).toBe(true);
    expect(read(file)).toBe("Mine.\n");
    expect(read(npmrc)).toBe("min-release-age=0\n");
    expect(
      fs.readdirSync(path.join(f.roots.codexHome, "sync-backups", "dotfiles")),
    ).toEqual(before);
  });

  for (const fault of ["failed rename", "held rename", "short write"]) {
    test(`restores the recorded skill and retries after a ${fault}, keeping the completed plugin backup`, async () => {
      const f = fixture();
      await sync(f);
      const before = receipt(f, LOOSE);
      const plugin = installed(f) ?? "";
      write(path.join(plugin, "ordinary.txt"), "Edited plugin.\n");
      if (fault === "failed rename") reviseKit(f, {}, "2.0.0");
      write(path.join(f.loose, "SKILL.md"), "Edited skill.\n");
      reviseLoose(f, "New skill.\n");
      const moved: Array<[string, string]> = [];
      const intoPlace = movingIntoPlace(f.loose);
      const denied = refusing(
        f,
        (from, to) => fault !== "short write" && intoPlace(from, to),
      );
      if (fault === "failed rename")
        f.held = { retries: false, attempts: 1, delaySeconds: 0 };
      const spy = spyOn(fs, "writeFileSync").mockImplementation(
        (file, data, options) => {
          if (
            fault === "short write" &&
            String(file).endsWith(path.join("staged", "SKILL.md"))
          ) {
            realWrite(file, "New");
            throw Object.assign(new Error("disk full"), { code: "ENOSPC" });
          }
          realWrite(file, data, options);
        },
      );
      try {
        const result = await applied(f, await plan(f), undefined, moved);
        if (fault === "held rename") {
          expect(Result.isSuccess(result) && result.success.held.length).toBe(
            1,
          );
        } else {
          expect(Result.isFailure(result)).toBe(true);
        }
      } finally {
        spy.mockRestore();
        denied.restore();
      }
      expect(skillText(f)).toBe("Edited skill.\n");
      expect(receipt(f, LOOSE)).toEqual(before);
      expect(unnamedWorkFolders(f)).toEqual([]);
      expect(moved.map(([from]) => from)).toEqual([plugin]);
      expect(read(path.join(moved[0]?.[1] ?? "", "ordinary.txt"))).toBe(
        "Edited plugin.\n",
      );
      const retry = await applied(f, await plan(f), undefined, moved);
      expect(Result.isSuccess(retry) && planExitCode(retry.success.plan)).toBe(
        0,
      );
      expect(moved.map(([from]) => from)).toEqual([plugin, f.loose]);
      expect(read(path.join(moved[1]?.[1] ?? "", "SKILL.md"))).toBe(
        "Edited skill.\n",
      );
      expect(skillText(f)).toBe("New skill.\n");
    });
  }

  test("recovery leaves a competing pending receipt and its stage alone", async () => {
    const f = fixture({ plugin: false });
    await sync(f);
    write(path.join(f.loose, "SKILL.md"), "Edited skill.\n");
    const file = receiptFile(f, LOOSE);
    let competing = "";
    const denied = refusing(f, movingIntoPlace(f.loose), () => {
      editReceipt(f, LOOSE, (value) => {
        value["pending"] = {
          ...record(value, "pending"),
          owner: "another run",
        };
      });
      competing = read(file);
    });
    try {
      expect(Result.isFailure(await applied(f, await plan(f)))).toBe(true);
    } finally {
      denied.restore();
    }
    expect(competing).not.toBe("");
    expect(read(file)).toBe(competing);
    expect(
      read(path.join(String(pendingOf(f, LOOSE)["staged"]), "SKILL.md")),
    ).toBe("A loose skill.\n");
  });

  test("recovery preserves a completed stage shortened by another writer", async () => {
    const f = fixture({ plugin: false });
    await sync(f);
    write(path.join(f.loose, "SKILL.md"), "Edited skill.\n");
    const moved: Array<[string, string]> = [];
    const refused = refusing(f, movingIntoPlace(f.loose), () => {
      write(
        path.join(String(pendingOf(f, LOOSE)["staged"]), "SKILL.md"),
        "A loose",
      );
    });
    try {
      expect(
        Result.isFailure(await applied(f, await plan(f), undefined, moved)),
      ).toBe(true);
    } finally {
      refused.restore();
    }
    expect(fs.existsSync(f.loose)).toBe(false);
    expect(
      read(path.join(String(pendingOf(f, LOOSE)["staged"]), "SKILL.md")),
    ).toBe("A loose");
    expect(read(path.join(moved[0]?.[1] ?? "", "SKILL.md"))).toBe(
      "Edited skill.\n",
    );
  });

  test("a receipt changed during staging stays in charge of the missing skill", async () => {
    const f = fixture({ plugin: false });
    await sync(f);
    write(path.join(f.loose, "SKILL.md"), "Edited skill.\n");
    const file = receiptFile(f, LOOSE);
    let competing = "";
    const spy = spyOn(fs, "writeFileSync").mockImplementation(
      (where, data, options) => {
        realWrite(where, data, options);
        if (String(where).endsWith(path.join("staged", "SKILL.md"))) {
          editReceipt(f, LOOSE, (value) => {
            value["pending"] = {
              ...record(value, "pending"),
              owner: "another run",
            };
          });
          competing = read(file);
        }
      },
    );
    const moved: Array<[string, string]> = [];
    try {
      const result = await applied(f, await plan(f), undefined, moved);
      expect(Result.isFailure(result) && result.failure.message).toContain(
        "Receipt changed",
      );
    } finally {
      spy.mockRestore();
    }
    expect(competing).not.toBe("");
    expect(read(file)).toBe(competing);
    expect(fs.existsSync(f.loose)).toBe(false);
    expect(read(path.join(moved[0]?.[1] ?? "", "SKILL.md"))).toBe(
      "Edited skill.\n",
    );
  });

  test("recovery preserves a competing live skill, pending work and the edited backup", async () => {
    const f = fixture({ plugin: false });
    await sync(f);
    const file = write(path.join(f.loose, "SKILL.md"), "Edited skill.\n");
    const refused = refusing(f, movingIntoPlace(f.loose), () => {
      write(file, "Concurrent skill.\n");
    });
    const moved: Array<[string, string]> = [];
    try {
      expect(
        Result.isFailure(await applied(f, await plan(f), undefined, moved)),
      ).toBe(true);
    } finally {
      refused.restore();
    }
    expect(skillText(f)).toBe("Concurrent skill.\n");
    expect(
      read(path.join(String(pendingOf(f, LOOSE)["staged"]), "SKILL.md")),
    ).toBe("A loose skill.\n");
    expect(read(path.join(moved[0]?.[1] ?? "", "SKILL.md"))).toBe(
      "Edited skill.\n",
    );
  });

  for (const marker of [
    ".git",
    "example/.git",
    "node_modules",
    "example/node_modules",
  ]) {
    test(`keeps an independent ${marker} tree and other edits live`, async () => {
      const f = fixture();
      await sync(f);
      const plugin = installed(f) ?? "";
      const root = marker.startsWith("example/") ? plugin : f.loose;
      const independent = write(
        path.join(root, ...marker.split("/"), "index"),
        "Local data.\n",
      );
      if (root === plugin) reviseKit(f, {}, "2.0.0");
      write(f.rules, "Local rules.\n");
      const moved: Array<[string, string]> = [];
      const result = await applied(f, await plan(f), undefined, moved);
      expect(Result.isFailure(result)).toBe(true);
      expect(moved).toEqual([]);
      expect(read(independent)).toBe("Local data.\n");
      expect(read(f.rules)).toBe("Local rules.\n");
    });
  }

  test("moves nothing aside when nothing was edited", async () => {
    const f = fixture();
    await sync(f);
    const backups = path.join(f.roots.codexHome, "sync-backups", "dotfiles");
    const before = fs.readdirSync(backups);
    expect(Result.isSuccess(await applied(f, await plan(f)))).toBe(true);
    expect(fs.readdirSync(backups)).toEqual(before);
  });

  test("stops with the file system's words when the backup folder cannot be made, and moves nothing", async () => {
    const f = fixture();
    await sync(f);
    const skill = write(path.join(f.loose, "SKILL.md"), "My skill.\n");
    const backups = path.join(f.roots.codexHome, "sync-backups", "dotfiles");
    fs.rmSync(backups, { recursive: true, force: true });
    write(backups, "not a folder\n");
    const outcome = await applied(f, await plan(f));
    expect(Result.isFailure(outcome) && outcome.failure.message).toMatch(
      /^Could not move an edited copy to .+edited: \S/u,
    );
    expect(read(skill)).toBe("My skill.\n");
  });

  test("edited rules and a skill stay live when a shared setting blocks this pull and the next", async () => {
    const f = fixture();
    const npmrc = releaseSetting(f);
    await sync(f);
    write(f.rules, "My rules.\n");
    const skill = write(path.join(f.loose, "SKILL.md"), "My skill.\n");
    write(npmrc, "min-release-age=0\n");
    for (let attempt = 0; attempt < 2; attempt++) {
      const current = await plan(f);
      expect(current.blocked.map((d) => d.kind)).toEqual([
        "local-edit",
        "local-edit",
      ]);
      const result = await applied(f, current);
      expect(Result.isFailure(result) && result.failure.message).toContain(
        "Sync is blocked",
      );
      expect(read(f.rules)).toBe("My rules.\n");
      expect(read(skill)).toBe("My skill.\n");
      expect(read(npmrc)).toBe("min-release-age=0\n");
    }
  });

  test("a failure moving the last edit restores earlier ones under the sync lock", async () => {
    const f = fixture();
    await sync(f);
    const skill = path.join(f.loose, "SKILL.md");
    write(skill, "My skill.\n");
    const plugin = installed(f) ?? "";
    const edited = write(path.join(plugin, "ordinary.txt"), "My plugin.\n");
    const current = await plan(f);
    const lockPath = path.join(f.roots.codexHome, "dotfiles", "sync.lock");
    const locked = await applied(f, current, lockPath);
    expect(Result.isFailure(locked) && locked.failure.message).toBe(
      lockHeldText(lockPath),
    );
    expect(read(skill)).toBe("My skill.\n");
    let firstMoved = false;
    const denied = refusing(f, (from) => {
      if (from !== f.loose) return false;
      firstMoved = !fs.existsSync(plugin);
      return true;
    });
    try {
      const result = await applied(f, current);
      expect(Result.isFailure(result) && result.failure.message).toContain(
        "Could not move an edited copy",
      );
      expect(firstMoved).toBe(true);
      expect(read(skill)).toBe("My skill.\n");
      expect(read(edited)).toBe("My plugin.\n");
    } finally {
      denied.restore();
    }
  });

  test("a new block during re-planning restores the skill and preserves the newer setting", async () => {
    const f = fixture();
    const npmrc = releaseSetting(f);
    await sync(f);
    const skill = write(path.join(f.loose, "SKILL.md"), "My skill.\n");
    const current = await plan(f);
    const spy = spyOn(fs, "renameSync").mockImplementation((source, target) => {
      realRename(source, target);
      if (source === f.loose) write(npmrc, "min-release-age=0\n");
    });
    try {
      const result = await applied(f, current);
      expect(Result.isFailure(result) && result.failure.message).toContain(
        "blocked after backing up edits",
      );
      expect(read(skill)).toBe("My skill.\n");
      expect(read(npmrc)).toBe("min-release-age=0\n");
    } finally {
      spy.mockRestore();
    }
  });

  test("a new copy that appears during recovery stays and the backup is reported", async () => {
    const f = fixture();
    await sync(f);
    const plugin = installed(f) ?? "";
    const edited = write(path.join(plugin, "ordinary.txt"), "My plugin.\n");
    write(path.join(f.loose, "SKILL.md"), "My skill.\n");
    const current = await plan(f);
    const denied = refusing(f, (from) => {
      if (from !== f.loose) return false;
      write(edited, "Newer plugin.\n");
      return true;
    });
    try {
      const moved: Array<[string, string]> = [];
      const result = await applied(f, current, undefined, moved);
      expect(Result.isFailure(result)).toBe(true);
      expect(read(edited)).toBe("Newer plugin.\n");
      expect(moved.map(([from]) => from)).toEqual([plugin]);
      expect(read(path.join(moved[0]?.[1] ?? "", "ordinary.txt"))).toBe(
        "My plugin.\n",
      );
    } finally {
      denied.restore();
    }
  });

  test("applies the plan it was given when the device still reads as planned", async () => {
    const f = fixture();
    const outcome = await applied(f, await plan(f));
    expect(
      Result.isSuccess(outcome) && planExitCode(outcome.success.plan),
    ).toBe(0);
    expect(installed(f)).not.toBeNull();
  });

  test("backs up a hand-edited file it installed, names the backup, and installs the release over it", async () => {
    const f = fixture();
    await sync(f);
    write(f.rules, "Edited by hand.\n");
    const current = await plan(f);
    expect(current.blocked).toEqual([]);
    const outcome = await applied(f, current);
    expect(
      Result.isSuccess(outcome) && planExitCode(outcome.success.plan),
    ).toBe(0);
    expect(read(f.rules)).toBe("Managed rules.\n");
    expect(handEditBackups(f).map(read)).toEqual(["Edited by hand.\n"]);
  });

  test("stops when the device changed after its plan was made, and writes nothing", async () => {
    const f = fixture();
    const current = await plan(f);
    write(
      path.join(f.roots.codexHome, "skills", "loose", "SKILL.md"),
      "Written by hand after the plan.\n",
    );
    const outcome = await applied(f, current);
    expect(Result.isFailure(outcome) && outcome.failure.message).toBe(
      `The device changed after planning: codex loose_skill {codex_home}/skills/loose · ${STEPS.pullAgain()}`,
    );
    expect([installed(f), receiptPaths(f)]).toEqual([null, []]);
  });
});
