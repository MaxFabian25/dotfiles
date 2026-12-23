// A sync while Codex can't load the policy of its account's workspace. The stand-in fails as Codex 0.180.0-alpha.24
// does by its source: `codex plugin` commands exit 1, config/read is refused, and hooks/list names the error in its
// answer. Nobody has seen this with a real account yet.
import { afterEach, expect, setDefaultTimeout, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { Effect } from "effect";
import {
  applySync,
  bytesDigest,
  computeIntent,
  isPlainRecord,
  observeCodex,
  planSync,
  readApprovedHooks,
} from "../src/index.ts";
import type { DeviceInfo, Observation } from "../src/index.ts";
import {
  HOST_LAYERS,
  cleanUp,
  fixture,
  installed,
  noValidation,
  read,
  reviseKit,
  reviseLoose,
  sync,
  write,
} from "./apply-fixtures.ts";
import type { Fixture } from "./apply-fixtures.ts";

afterEach(cleanUp);
setDefaultTimeout(60_000);

const EXPIRED =
  "Your access token could not be refreshed because your refresh token has expired. Please log out and sign in again.";

/** A Codex that can't load its configuration because of fault. Its plugin list works only when it is given. */
function failingCodex(
  f: Fixture,
  fault: { readonly context: string; readonly message: string },
  plugins?: ReadonlyArray<unknown>,
) {
  const log = path.join(f.dir, "failing-codex.jsonl");
  const script = write(
    path.join(f.dir, "failing-codex.ts"),
    `import * as fs from "node:fs";
const args = process.argv.slice(2);
const fault = ${JSON.stringify(fault)};
const plugins = ${JSON.stringify(plugins ?? null)};
if (args[0] === "--version") {
  console.log("codex-cli 0.180.0-alpha.24");
} else if (args[0] === "app-server") {
  for await (const line of console) {
    const { id, method, params } = JSON.parse(line);
    if (id === undefined) continue;
    console.log(JSON.stringify(
      method === "initialize" ? { id, result: {} }
      : method === "hooks/list" ? { id, result: { data: [{ cwd: params.cwds[0], hooks: [], warnings: [], errors: [{ path: params.cwds[0], message: fault.message }] }] } }
      : { id, error: { code: -32603, message: "failed to read configuration layers: " + fault.message } }));
  }
} else {
  fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify(args) + "\\n");
  if (plugins !== null && args.includes("list")) {
    console.log(JSON.stringify({ installed: plugins, available: [] }));
  } else {
    console.error("Error: " + fault.context + "\\n\\nCaused by:\\n    " + fault.message);
    process.exit(1);
  }
}
`,
  );
  const cli = [process.execPath, script];
  const device: DeviceInfo = { ...f.device, hosts: [{ host: "codex", cli }] };
  return { cli, device, log };
}
const policyFault = {
  context: "failed to load configuration",
  message: EXPIRED,
};
const configFault = (f: Fixture) => ({
  context: "failed to load bootstrap configuration",
  message: `${path.join(f.roots.codexHome, "config.toml")}:1:9: invalid type: integer \`3\`, expected a string`,
});

const OPTIONS = {
  configurations: false,
  approvedHooks: null,
  validate: noValidation,
  validateProposed: noValidation,
};

/** Change what the setup says about the kit in Codex, or the mode of its skill, and lock that. */
function reviseCodexKit(
  f: Fixture,
  change: { readonly hooks: "off" | "trusted" } | { readonly one: "off" },
): void {
  const { kit } = f.setup.packages;
  const locked = f.setup.lock["kit"];
  if (kit === undefined || kit.codex === null || locked === undefined) {
    throw new Error("fixture kit");
  }
  const revised =
    "hooks" in change
      ? { ...kit, codex: { ...kit.codex, hooks: change.hooks } }
      : { ...kit, modes: { one: change.one } };
  f.setup = {
    ...f.setup,
    packages: { ...f.setup.packages, kit: revised },
    lock: {
      ...f.setup.lock,
      kit: { ...locked, intent: computeIntent(revised, {}) },
    },
  };
}

/** A sync --apply of the setup, with edits moved aside. */
const applied = (f: Fixture, device: DeviceInfo) =>
  Effect.runPromise(
    Effect.gen(function* () {
      const plan = yield* planSync(f.setup, device, OPTIONS);
      return yield* applySync(f.setup, device, plan, {
        ...OPTIONS,
        backupEdits: () => {},
      });
    }).pipe(Effect.provide(HOST_LAYERS)),
  );

/** A device in step with one release, and then a newer release of all that it installs, or of all but the plugin. */
async function outdated(newerPlugin = true): Promise<Fixture> {
  const f = fixture();
  if (!newerPlugin) {
    // Without a note the plugin's folder has the name that its lock gives, so a sync finds it without Codex's list.
    f.setup = { ...f.setup, noteRules: [] };
  }
  await sync(f);
  if (newerPlugin) {
    reviseKit(f, { "ordinary.txt": "newer release bytes\n" }, "2.0.0");
  }
  reviseLoose(f, "A newer loose skill.\n");
  reviseCodexKit(f, { hooks: "trusted" });
  const kit = f.setup.lock["kit"];
  if (kit === undefined) {
    throw new Error("fixture kit");
  }
  const rules = "Newer rules.\n";
  f.setup = {
    ...f.setup,
    rules: {
      text: new TextEncoder().encode(rules),
      digest: bytesDigest(rules),
    },
    lock: {
      ...f.setup.lock,
      kit: {
        ...kit,
        roles: { "kit-reviewer.toml": bytesDigest("newer") },
        hooks: 1,
      },
    },
    repos: {
      skills: {
        entryKind: "repo",
        name: "skills",
        visibility: "public",
        note: "",
        url: "https://github.com/example/skills.git",
        commit: "a".repeat(40),
        codex: { name: "skills", sparse: [] },
        claude: null,
      },
    },
  };
  return f;
}

test.each([
  ["a newer release", true],
  ["an edit", false],
])(
  "a sync leaves a Codex plugin with %s alone while Codex can't load its workspace's policy, and installs the rest",
  async (_name, newerPlugin) => {
    const f = await outdated(newerPlugin);
    const kit = installed(f) ?? "";
    const edited = write(path.join(kit, "ordinary.txt"), "my plugin edit\n");
    write(path.join(f.loose, "SKILL.md"), "My loose skill.\n");
    const { device, log } = failingCodex(f, policyFault);

    const moved: Array<string> = [];
    const { plan: after } = await Effect.runPromise(
      Effect.gen(function* () {
        const plan = yield* planSync(f.setup, device, OPTIONS);
        expect(
          plan.blocked.map(({ kind, key }) => [kind, key?.surface]),
        ).toEqual([["local-edit", "loose_skill"]]);
        return yield* applySync(f.setup, device, plan, {
          ...OPTIONS,
          backupEdits: (from) => moved.push(from),
        });
      }).pipe(Effect.provide(HOST_LAYERS)),
    );

    expect(read(path.join(f.loose, "SKILL.md"))).toBe("A newer loose skill.\n");
    expect(read(f.rules)).toBe("Newer rules.\n");
    expect(moved).toEqual([f.loose]);
    expect(installed(f)).toBe(kit);
    expect(read(edited)).toBe("my plugin edit\n");

    const { blocked, changes, unread } = after;
    expect([blocked, changes]).toEqual([[], []]);
    expect(new Set(unread.map(({ key }) => key?.surface))).toEqual(
      new Set(["marketplace", "plugin", "tree", "agent", "hook"]),
    );
    for (const { detail } of unread) {
      expect(detail).toContain(
        `Codex can't load its workspace's policy: ${EXPIRED}`,
      );
    }
    // Codex would refuse every command that changes its plugins.
    const commands = read(log).trim().split("\n");
    expect(commands.filter((line) => !line.includes('"list"'))).toEqual([]);
  },
);

test("a new loose skill that is off for Codex gets its switch while Codex can't load its workspace's policy", async () => {
  const f = fixture();
  const { loose } = f.setup.loose;
  const locked = f.setup.lock["loose"];
  if (loose === undefined || locked === undefined) {
    throw new Error("fixture loose skill");
  }
  f.setup = { ...f.setup, loose: {} };
  await sync(f);
  const off = { ...loose, place: { codex: false } };
  f.setup = {
    ...f.setup,
    loose: { loose: off },
    lock: {
      ...f.setup.lock,
      loose: { ...locked, intent: computeIntent(off, {}) },
    },
  };
  reviseCodexKit(f, { one: "off" });

  const { plan } = await applied(f, failingCodex(f, policyFault).device);

  expect(read(path.join(f.loose, "SKILL.md"))).toBe("A loose skill.\n");
  const config: unknown = Bun.TOML.parse(
    read(path.join(f.roots.codexHome, "config.toml")),
  );
  const skills = isPlainRecord(config) ? config["skills"] : undefined;
  expect(skills).toEqual({
    config: [{ path: path.join(f.loose, "SKILL.md"), enabled: false }],
  });
  expect([plan.blocked, plan.changes]).toEqual([[], []]);
  // The switch of a plugin's skill waits with its plugin.
  expect(
    plan.unread.flatMap(({ key }) =>
      key?.surface === "skill" ? [key.subject] : [],
    ),
  ).toEqual(["kit:one"]);
});

test.each([
  ["keeps its older copy of a plugin with an edit", true],
  ["still gets the accepted copy of a plugin without one", false],
])(
  "an account home %s while Codex can't load its workspace's policy",
  async (_name, edit) => {
    const f = await outdated(false);
    const kit = installed(f) ?? "";
    const profile = path.join(f.roots.home, "accounts", "one", "home");
    const cache = path.join(profile, "plugins", "cache", "personal", "kit");
    write(
      path.join(profile, "config.toml"),
      '[plugins."kit@personal"]\nenabled = true\n',
    );
    const older = write(path.join(cache, "0.9.0", "ordinary.txt"), "older\n");
    f.setup = {
      ...f.setup,
      accountHomes: { linux: ["accounts/*/home"] },
    };
    if (edit) {
      write(path.join(kit, "ordinary.txt"), "my plugin edit\n");
    }

    const { device } = failingCodex(f, policyFault);
    const { plan } = await applied(f, device);

    expect(read(f.rules)).toBe("Newer rules.\n");
    expect([plan.blocked, plan.changes]).toEqual([[], []]);
    expect(fs.existsSync(older)).toBe(edit);
    expect(fs.readdirSync(cache)).toEqual([
      edit ? "0.9.0" : path.basename(kit),
    ]);
  },
);

test("an account home keeps a copy with files of its own while Codex can't load its workspace's policy", async () => {
  const f = await outdated(false);
  const profile = path.join(f.roots.home, "accounts", "one", "home");
  write(
    path.join(profile, "config.toml"),
    '[plugins."kit@personal"]\nenabled = true\n',
  );
  const own = write(
    path.join(
      profile,
      "plugins/cache/personal/kit",
      path.basename(installed(f) ?? ""),
      "ordinary.txt",
    ),
    "my account home edit\n",
  );
  f.setup = { ...f.setup, accountHomes: { linux: ["accounts/*/home"] } };
  const { device } = failingCodex(f, policyFault);
  const plan = await Effect.runPromise(
    planSync(f.setup, device, OPTIONS).pipe(Effect.provide(HOST_LAYERS)),
  );
  expect(plan.blocked).toHaveLength(1);
  expect(plan.blocked[0]?.detail).toContain(
    `${path.dirname(own)} has files that are in none`,
  );
  await applied(f, device).catch(() => {});
  expect(read(own)).toBe("my account home edit\n");
});

test.each([
  ["", "failed to load bootstrap configuration"],
  [
    " and names the policy above it",
    `failed to load configuration\n    ${EXPIRED}`,
  ],
])(
  "a sync stops before it writes when Codex refuses its config.toml%s",
  async (_name, context) => {
    const f = await outdated();
    const { device } = failingCodex(f, { ...configFault(f), context });
    const stopped = await Effect.runPromise(
      Effect.gen(function* () {
        const plan = yield* planSync(f.setup, device, OPTIONS);
        expect(plan.unread).toEqual([]);
        return yield* Effect.flip(applySync(f.setup, device, plan, OPTIONS));
      }).pipe(Effect.provide(HOST_LAYERS)),
    );
    expect(stopped.message).toContain("Sync is blocked by incomplete reads");
    expect(read(f.rules)).toBe("Managed rules.\n");
  },
);

test("hook approvals depend on the account only when the workspace's policy is what fails", async () => {
  const f = await outdated();
  const kit = installed(f) ?? "";
  write(
    path.join(kit, "hooks", "hooks.json"),
    JSON.stringify({
      hooks: { Stop: [{ hooks: [{ type: "command", command: "true" }] }] },
    }),
  );
  const listed = {
    pluginId: "kit@personal",
    name: "kit",
    marketplaceName: "personal",
    version: path.basename(kit),
    enabled: true,
    source: { source: "local", path: f.kitSource },
  };
  for (const [fault, online] of [
    [policyFault, true],
    [configFault(f), false],
  ] as const) {
    const { cli } = failingCodex(f, fault, [listed]);
    const error = await Effect.runPromise(
      Effect.flip(readApprovedHooks(cli, f.roots.home, f.roots.codexHome)),
    );
    expect(error.online).toBe(online);
    const seen: Observation = await Effect.runPromise(
      observeCodex(f.roots, cli, {
        trees: new Set(),
        skills: new Set(),
        disables: new Set(),
        everything: false,
      }).pipe(Effect.provide(HOST_LAYERS)),
    );
    expect(
      seen.unknown
        .filter(({ source }) => source === "codex hooks/list")
        .map((unknown) => [unknown.online, unknown.surfaces]),
    ).toEqual([[online, new Set(["hook"])]]);
  }
  expect(fs.existsSync(kit)).toBe(true);
});
