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
      kit: { ...kit, roles: { "kit-reviewer.toml": bytesDigest("newer") } },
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
    const applied = await Effect.runPromise(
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

    const { blocked, changes, unread } = applied.plan;
    expect([blocked, changes]).toEqual([[], []]);
    expect(new Set(unread.map(({ key }) => key?.surface))).toEqual(
      new Set(["marketplace", "plugin", "tree", "agent"]),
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

test("a sync stops before it writes when Codex refuses its config.toml", async () => {
  const f = await outdated();
  const { device } = failingCodex(f, configFault(f));
  const stopped = await Effect.runPromise(
    Effect.gen(function* () {
      const plan = yield* planSync(f.setup, device, OPTIONS);
      expect(plan.unread).toEqual([]);
      return yield* Effect.flip(applySync(f.setup, device, plan, OPTIONS));
    }).pipe(Effect.provide(HOST_LAYERS)),
  );
  expect(stopped.message).toContain("Sync is blocked by incomplete reads");
  expect(read(f.rules)).toBe("Managed rules.\n");
});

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
