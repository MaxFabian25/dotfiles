// The host steps of a sync, as tests/test_sync.py checks sync_hosts.Apply and Rehearsal: the host
// command, the plugin and skill switches, hook trust, marketplaces, the engine catalogs and the runtime
// step. Each runs through HostApply or HostRehearsal on a device whose description lists only what the
// test names, with stand-ins for the host CLIs.
import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { Effect } from "effect";
import { inspectNativeMarketplace, observeClaude } from "../src/claude-host.ts";
import { GIT_BASE_ARGS, isPlainRecord } from "../src/host-state.ts";
import { parseJson } from "../src/json-io.ts";
import {
  ApplyError,
  FactValue,
  HostApply,
  HostRehearsal,
  Install,
  PackageBuilder,
  Pin,
  STEPS,
  changedPackages,
  computeIntent,
  factKeyId,
  planExitCode,
  requestOf,
} from "../src/index.ts";
import type {
  Detail,
  DeviceInfo,
  Difference,
  Fact,
  FactKey,
  Observation,
  Package,
} from "../src/index.ts";
import { saidText } from "../src/stop-steps.ts";
import type { RuntimePin } from "../src/runtime-pin.ts";
import type { HostPlan, RuntimeInstaller } from "../src/sync-hosts.ts";
import {
  HOST_LAYERS,
  cleanUp,
  field,
  fixture,
  observe,
  read,
  oldPlugins,
  receipt,
  stopped,
  sync,
  write,
} from "./apply-fixtures.ts";
import type { Fixture } from "./apply-fixtures.ts";

afterEach(cleanUp);

// A device whose description lists nothing, so only the plan's own rows give the steps work.
function bare(): Fixture {
  const f = fixture({ plugin: false });
  f.setup = { ...f.setup, loose: {}, lock: {}, rules: null };
  return f;
}

function difference(
  key: FactKey,
  expected: FactValue | null,
  entry: string | null = null,
): Difference {
  return {
    kind: "changed",
    key,
    expected,
    observed: null,
    entry: entry === null ? null : { name: entry, visibility: "private" },
    follows: null,
    host: key.host,
    detail: "",
    cause: null,
  };
}

function observation(
  host: "codex" | "claude",
  facts: ReadonlyArray<Fact> = [],
  details: ReadonlyArray<readonly [string, Detail]> = [],
): Observation {
  return {
    host,
    version: `${host} 1.0.0`,
    facts: new Map(facts.map((fact) => [factKeyId(fact.key), fact])),
    offered: new Set(),
    notes: [],
    unknown: [],
    details: new Map(details),
  };
}

function hostPlan(
  changes: ReadonlyArray<Difference>,
  observations: HostPlan["observations"] = {},
): HostPlan {
  return {
    changes,
    observations,
    configurations: false,
    accountHomes: [],
    profileMirrors: [],
  };
}

function operation(
  f: Fixture,
  current: HostPlan,
  device?: DeviceInfo,
): HostApply {
  return new HostApply(
    f.setup,
    device ?? f.device,
    current,
    new PackageBuilder(f.setup, f.roots, f.roots.engine),
    {
      epochNanos: 1_700_000_000_000_000_000n,
      warn: (line) => f.warnings.push(line),
      oldPlugins: oldPlugins(f),
    },
  );
}

function runSteps(apply: HostApply): Promise<void> {
  return Effect.runPromise(
    Effect.gen(function* () {
      yield* apply.prepare(() => Effect.void);
      yield* apply.run();
    }).pipe(
      Effect.ensuring(Effect.sync(() => apply.close())),
      Effect.provide(HOST_LAYERS),
    ),
  );
}

// A device whose codex and claude are the one script at script.
function scripted(f: Fixture, code: string): DeviceInfo {
  const script = write(path.join(f.bin, "host.js"), code);
  const cli = [process.execPath, script];
  return {
    ...f.device,
    hosts: [
      { host: "codex", cli },
      { host: "claude", cli },
    ],
  };
}

function withEnvironment<A>(
  values: Readonly<Record<string, string>>,
  run: () => A,
): A {
  const saved = Object.fromEntries(
    Object.keys(values).map((key) => [key, process.env[key]]),
  );
  Object.assign(process.env, values);
  try {
    return run();
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = value;
      }
    }
  }
}

describe("a host command", () => {
  test("reads normalised stdout despite bad stderr, and keeps the environment, the home as its folder and backups (test_command_reads_normalised_stdout_despite_bad_stderr_and_keeps_environment_cwd_and_backups)", () => {
    for (const host of ["codex", "claude"] as const) {
      const f = bare();
      const protectedFiles =
        host === "codex"
          ? [path.join(f.roots.codexHome, "config.toml")]
          : [
              "settings.json",
              "plugins/installed_plugins.json",
              "plugins/known_marketplaces.json",
            ].map((name) => path.join(f.roots.claudeHome, ...name.split("/")));
      for (const file of protectedFiles) {
        write(file, "before\n");
      }
      const device = scripted(
        f,
        `const fs = require("node:fs");
const keys = ["CODEX_HOME", "CLAUDE_CONFIG_DIR", "COMMAND_TEST", "GIT_CONFIG_VALUE_0", "GIT_CONFIG_VALUE_1"];
process.stdout.write(JSON.stringify(Object.fromEntries(keys.map((key) => [key, process.env[key]]))) + "\\n");
process.stdout.write(process.cwd() + "\\n");
for (const name of ${JSON.stringify(protectedFiles)}) fs.writeFileSync(name, "after\\n");
process.stdout.write(Buffer.from("one\\r\\ntwo\\rthree\\n"));
process.stderr.write(Buffer.from([0x77, 0x61, 0x72, 0x6e, 0x3a, 0x20, 0x63, 0x61, 0x66, 0xe9, 0x0d, 0x0a]));
`,
      );
      const apply = operation(f, hostPlan([]), device);
      const output = withEnvironment(
        { COMMAND_TEST: "retained", GIT_CONFIG_COUNT: "0" },
        () => apply.command(host, "plugin", "install", "kit", "--json"),
      );
      const [environment = "", cwd = "", ...lines] = output.split("\n");
      expect(JSON.parse(environment)).toEqual({
        CODEX_HOME: f.roots.codexHome,
        CLAUDE_CONFIG_DIR: f.roots.claudeHome,
        COMMAND_TEST: "retained",
        GIT_CONFIG_VALUE_0: "false",
        GIT_CONFIG_VALUE_1: "lf",
      });
      expect(fs.realpathSync(cwd)).toBe(fs.realpathSync(f.roots.home));
      expect(lines).toEqual(["one", "two", "three", ""]);
      const backup = apply.files.backup;
      expect(
        Object.fromEntries(
          fs
            .readdirSync(backup)
            .filter((name) => name !== "files.json")
            .map((name) => [name, read(path.join(backup, name))]),
        ),
      ).toEqual(
        Object.fromEntries(
          protectedFiles.map((file, at) => [
            `${String(at + 1).padStart(4, "0")}-${path.basename(file)}`,
            "before\n",
          ]),
        ),
      );
      expect(protectedFiles.every((file) => read(file) === "after\n")).toBe(
        true,
      );
    }
  });

  test("that fails keeps the tail of its diagnostic, from stdout only when stderr is empty (test_command_failure_keeps_the_diagnostic_tail_and_uses_stdout_only_when_stderr_is_empty)", () => {
    const diagnostic = [
      ...new TextEncoder().encode(`discarded prefix${"界".repeat(2100)}`),
      ...new TextEncoder().encode("\r\nfatal: caf"),
      0xe9,
      ...new TextEncoder().encode("\rreason\r\n"),
    ];
    const tail = Array.from(`${"界".repeat(2100)}\nfatal: caf�\nreason\n`)
      .slice(-2000)
      .join("");
    const cases: ReadonlyArray<
      readonly [ReadonlyArray<number>, ReadonlyArray<number>, string]
    > = [
      [[...new TextEncoder().encode("ignored "), 0xff], diagnostic, tail],
      [diagnostic, [], tail],
      [[], [], ""],
    ];
    for (const [stdout, stderr, expected] of cases) {
      const f = bare();
      const device = scripted(
        f,
        `process.stdout.write(Buffer.from(${JSON.stringify(stdout)}));
process.stderr.write(Buffer.from(${JSON.stringify(stderr)}));
process.exitCode = 7;
`,
      );
      expect(() =>
        operation(f, hostPlan([]), device).command(
          "codex",
          "plugin",
          "add",
          "kit@personal",
          "--json",
        ),
      ).toThrow(
        saidText({
          problem: "codex plugin add kit@personal failed",
          said: expected,
          step: STEPS.fixSaid("Codex"),
        }),
      );
    }
  });

  test("whose stdout is not UTF-8 fails with that reason", () => {
    const f = bare();
    const device = scripted(
      f,
      "process.stdout.write(Buffer.from([0x75, 0xff, 0x0a]));\n",
    );
    expect(() =>
      operation(f, hostPlan([]), device).command("codex", "plugin", "list"),
    ).toThrow("its output is not UTF-8");
  });
});

describe("a kept-current plugin whose install fails", () => {
  // `codex plugin add` switches the plugin on before it fails.
  test("is switched off again (test_install_restores_a_kept_disabled_plugin_after_a_bad_diagnostic_or_unreadable_stdout)", async () => {
    const f = fixture();
    const kit = f.setup.packages["kit"];
    if (kit === undefined || kit.codex === null) {
      throw new Error("fixture kit");
    }
    f.setup = {
      ...f.setup,
      packages: {
        kit: {
          ...kit,
          codex: {
            ...kit.codex,
            installs: [
              Install.EngineInstall({ enabled: false, keepCurrent: true }),
            ],
          },
        },
      },
    };
    write(path.join(f.bin, "fail"), "plugin add");
    write(
      path.join(f.bin, "switch-on"),
      '[plugins."kit@personal"]\nenabled = true\n',
    );
    expect(await stopped(f)).toContain("codex plugin add kit@personal failed");
    const parsed: unknown = Bun.TOML.parse(
      read(path.join(f.roots.codexHome, "config.toml")),
    );
    expect(parsed).toEqual({ plugins: { "kit@personal": { enabled: false } } });
  });
});

describe("Claude plugin inventory", () => {
  function inventory(f: Fixture, paths: Readonly<Record<string, string>>) {
    const installed = Object.entries(paths).map(([id, installPath]) => ({
      id,
      scope: "user",
      installPath,
      version: "1.0.0",
      enabled: true,
    }));
    const listing = JSON.stringify({ installed, available: [] });
    const script = write(
      path.join(f.bin, "claude.js"),
      `console.log(process.argv[2] === "--version" ? "2.1.353" : ${JSON.stringify(listing)});`,
    );
    const cli = [process.execPath, script];
    return Effect.runPromise(
      observeClaude(f.roots, cli, requestOf(new Map())).pipe(
        Effect.provide(HOST_LAYERS),
      ),
    );
  }

  test("lists a local skill once as a loose skill, not an unpinned plugin", async () => {
    const f = bare();
    const skill = path.join(f.roots.claudeHome, "skills", "sample");
    write(
      path.join(skill, "SKILL.md"),
      "---\nname: sample\ndescription: A local skill.\n---\nBody.\n",
    );
    const seen = await inventory(f, { "sample@skills-dir": skill });
    expect(seen.unknown).toEqual([]);
    expect(seen.offered.has("sample@skills-dir")).toBe(false);
    expect([...seen.facts.values()].map(({ key }) => key)).toEqual([
      {
        host: "claude",
        surface: "loose_skill",
        subject: "{claude_home}/skills/sample",
      },
    ]);
  });

  test("still requires commits for marketplace installs and mismatched or missing skill folders", async () => {
    const f = bare();
    const skills = path.join(f.roots.claudeHome, "skills");
    const sample = path.join(skills, "sample");
    write(path.join(sample, "SKILL.md"), "---\nname: sample\n---\nBody.\n");
    const registered = path.join(skills, "registered");
    write(path.join(registered, "SKILL.md"), "---\nname: registered\n---\n");
    const plugins = path.join(f.roots.claudeHome, "plugins");
    const cache = path.join(plugins, "cache", "sample");
    fs.mkdirSync(cache, { recursive: true });
    write(
      path.join(plugins, "installed_plugins.json"),
      JSON.stringify({
        plugins: {
          "sample@market": [{ scope: "user", installPath: cache }],
          "registered@skills-dir": [{ scope: "user", installPath: registered }],
        },
      }),
    );
    const seen = await inventory(f, {
      "sample@market": cache,
      "sample@skills-dir": cache,
      "other@skills-dir": sample,
      "missing@skills-dir": path.join(skills, "missing"),
      "sample@another": sample,
      "registered@skills-dir": registered,
    });
    const unpinned = seen.unknown.find(
      (issue) => issue.reason === "no commit is recorded for these installs",
    );
    expect(unpinned?.subjects).toEqual(
      new Set([
        "sample@market",
        "sample@skills-dir",
        "other@skills-dir",
        "missing@skills-dir",
        "sample@another",
        "registered@skills-dir",
      ]),
    );
  });
});

describe("a Claude native plugin whose commit moves without a version bump", () => {
  class InstallProbe extends HostApply {
    runInstall(identity: string): void {
      this.install("claude", identity);
    }
  }

  function claudeProbe(
    f: Fixture,
    plan: HostPlan,
    updatePayload: unknown,
  ): {
    readonly apply: InstallProbe;
    readonly readCalls: () => Array<ReadonlyArray<string>>;
  } {
    const log = path.join(f.bin, "claude-calls.jsonl");
    const device = scripted(
      f,
      `const fs = require("node:fs");
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify(args) + "\\n");
if (args[1] === "update") {
  process.stdout.write(${JSON.stringify(JSON.stringify(updatePayload))} + "\\n");
} else if (args[1] === "install") {
  const settings = ${JSON.stringify(path.join(f.roots.claudeHome, "settings.json"))};
  fs.mkdirSync(${JSON.stringify(f.roots.claudeHome)}, { recursive: true });
  fs.writeFileSync(settings, JSON.stringify({ enabledPlugins: { [args[2]]: true } }) + "\\n");
  process.stdout.write(JSON.stringify({ command: "install", outcome: "ok" }) + "\\n");
} else {
  process.stdout.write(JSON.stringify({ command: args[1], outcome: "ok" }) + "\\n");
}
`,
    );
    const apply = new InstallProbe(
      f.setup,
      device,
      plan,
      new PackageBuilder(f.setup, f.roots, f.roots.engine),
      {
        epochNanos: 1_700_000_000_000_000_000n,
        warn: (line) => f.warnings.push(line),
      },
    );
    return {
      apply,
      readCalls: () =>
        fs.existsSync(log)
          ? read(log)
              .trim()
              .split("\n")
              .filter((line) => line !== "")
              .map((line) => {
                const parsed: unknown = JSON.parse(line);
                return Array.isArray(parsed) ? parsed.map(String) : [];
              })
          : [],
    };
  }

  const oldCommit = "5a62be6338d2812372b1da440e55c82922f97d53";
  const newCommit = "30ad179101645506fb8c625420f1a9e352400b4d";
  const pluginKey: FactKey = {
    host: "claude",
    surface: "plugin",
    subject: "wm@wm",
  };

  test("a plugin that Claude Code has is updated and never reinstalled, whatever the update answers", () => {
    for (const [pin, payload] of [
      [
        Pin.Pinned({ commit: newCommit }),
        { command: "update", outcome: "ok", updateOutcome: "up_to_date" },
      ],
      [
        Pin.Pinned({ commit: newCommit }),
        { command: "update", outcome: "ok", updateOutcome: "updated" },
      ],
      [
        Pin.Released({ version: "0.8.0" }),
        { command: "update", outcome: "ok", updateOutcome: "up_to_date" },
      ],
    ] as const) {
      const f = bare();
      const plan = hostPlan(
        [
          difference(
            pluginKey,
            FactValue.PluginValue({
              enabled: true,
              pin,
              fileOn: true,
              keptCurrent: false,
            }),
            "wm",
          ),
        ],
        {
          claude: observation("claude", [
            {
              key: pluginKey,
              value: FactValue.PluginValue({
                enabled: true,
                pin: Pin.Pinned({ commit: oldCommit }),
                fileOn: true,
                keptCurrent: false,
              }),
              entry: "wm",
              follows: null,
            },
          ]),
        },
      );
      const { apply, readCalls } = claudeProbe(f, plan, payload);
      try {
        apply.runInstall("wm@wm");
      } finally {
        apply.close();
      }
      expect(readCalls()).toEqual([
        ["plugin", "update", "wm@wm", "--scope", "user", "--json"],
      ]);
    }
  });
});

describe("the skill switches", () => {
  test("give Claude Code's explicit setting its user-invocable-only value (test_claude_explicit_host_setting_uses_the_native_user_invocable_only_value)", async () => {
    const f = bare();
    const settings = write(
      path.join(f.roots.claudeHome, "settings.json"),
      '{"skillOverrides":{"unrelated":"off"}}',
    );
    await runSteps(
      operation(
        f,
        hostPlan([
          difference(
            {
              host: "claude",
              surface: "skill",
              subject: "fewer-permission-prompts",
            },
            FactValue.SkillMode({ mode: "explicit" }),
          ),
        ]),
      ),
    );
    expect(field(JSON.parse(read(settings)), "skillOverrides")).toEqual({
      unrelated: "off",
      "fewer-permission-prompts": "user-invocable-only",
    });
  });

  test("remove Claude Code's override for a skill the description dropped (test_claude_override_for_a_skill_the_description_dropped_is_removed)", async () => {
    const f = bare();
    const settings = write(
      path.join(f.roots.claudeHome, "settings.json"),
      '{"skillOverrides":{"unrelated":"off","kit:dropped":"off"}}',
    );
    await runSteps(
      operation(
        f,
        hostPlan([
          difference(
            {
              host: "claude",
              surface: "skill",
              subject: "kit@personal-collections:dropped",
            },
            null,
          ),
        ]),
      ),
    );
    expect(field(JSON.parse(read(settings)), "skillOverrides")).toEqual({
      unrelated: "off",
    });
  });

  test("put an entry's path row that turns it on after the name row that turns its publisher off (test_an_entry_path_row_turning_it_on_lands_after_the_name_row_that_turns_the_publisher_off)", async () => {
    const f = bare();
    const config = write(path.join(f.roots.codexHome, "config.toml"), "");
    // In drift's order: the entry sorts before the package whose skill it stands in for.
    await runSteps(
      operation(
        f,
        hostPlan([
          difference(
            {
              host: "codex",
              surface: "skill",
              subject: "{agents_home}/skills/invocation-kit/SKILL.md",
            },
            FactValue.SkillMode({ mode: "on" }),
          ),
          difference(
            { host: "codex", surface: "skill", subject: "kit:kit" },
            FactValue.SkillMode({ mode: "off" }),
          ),
        ]),
      ),
    );
    const parsed: unknown = Bun.TOML.parse(read(config));
    expect(parsed).toEqual({
      skills: {
        config: [
          { name: "kit:kit", enabled: false },
          {
            path: path.join(
              f.roots.agentsHome,
              "skills",
              "invocation-kit",
              "SKILL.md",
            ),
            enabled: true,
          },
        ],
      },
    });
  });
});

describe("hook trust", () => {
  // Omarchy's config on 2026-11-25: the plugin's hook trusted though its entry keeps Codex hooks off.
  test("in hooks the description keeps untrusted is taken back (test_codex_trust_in_hooks_the_description_keeps_untrusted_is_taken_back)", async () => {
    const f = bare();
    const original =
      'model = "x"\n\n' +
      '[hooks.state."kit@personal:hooks/hooks.json:post_tool_use:0:0"]\n' +
      'trusted_hash = "sha256:aa"\ntrusted_content_hash = "sha256:bb"\n\n' +
      '[hooks.state."kit@personal:hooks/hooks.json:stop:0:0"]\n' +
      'enabled = false\ntrusted_hash = "sha256:cc"\n\n' +
      '[hooks.state."kit-two@personal:hooks/hooks.json:stop:0:0"]\ntrusted_hash = "sha256:dd"\n\n' +
      '[hooks.state."/home/user/.codex/hooks.json:post_tool_use:0:0"]\ntrusted_hash = "sha256:ee"\n';
    const config = write(path.join(f.roots.codexHome, "config.toml"), original);
    const apply = operation(
      f,
      hostPlan([
        difference(
          { host: "codex", surface: "hook", subject: "kit@personal" },
          null,
        ),
        difference(
          { host: "codex", surface: "hook", subject: "kit-two@personal" },
          FactValue.Approved({ hooks: 1 }),
        ),
      ]),
    );
    await runSteps(apply);
    const parsed: unknown = Bun.TOML.parse(read(config));
    expect(parsed).toEqual({
      model: "x",
      hooks: {
        state: {
          "kit@personal:hooks/hooks.json:stop:0:0": { enabled: false },
          "kit-two@personal:hooks/hooks.json:stop:0:0": {
            trusted_hash: "sha256:dd",
          },
          "/home/user/.codex/hooks.json:post_tool_use:0:0": {
            trusted_hash: "sha256:ee",
          },
        },
      },
    });
    expect(read(path.join(apply.files.backup, "0001-config.toml"))).toBe(
      original,
    );
  });
});

function logged(f: Fixture): ReadonlyArray<ReadonlyArray<string>> {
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

// A device whose codex and claude both run the codex stand-in, which logs each call.
function bothHosts(f: Fixture): DeviceInfo {
  const codex = f.device.hosts[0];
  if (codex === undefined) {
    throw new Error("fixture host");
  }
  return { ...f.device, hosts: [codex, { host: "claude", cli: codex.cli }] };
}

describe("marketplaces", () => {
  test("codex registers a repository marketplace at its pinned commit (test_codex_registers_a_repo_marketplace_at_its_pinned_commit)", async () => {
    const f = bare();
    const commit = "a".repeat(40);
    const url = "https://github.com/example/skills.git";
    f.setup = {
      ...f.setup,
      repos: {
        skills: {
          entryKind: "repo",
          name: "skills",
          visibility: "public",
          note: "",
          url,
          commit,
          codex: { name: "skills", sparse: [] },
          claude: null,
        },
      },
    };
    await runSteps(
      operation(
        f,
        hostPlan([
          difference(
            { host: "codex", surface: "marketplace", subject: "skills" },
            FactValue.GitMarketplace({ url, commit }),
            "skills",
          ),
        ]),
      ),
    );
    expect(logged(f)).toEqual([
      ["plugin", "marketplace", "add", url, "--ref", commit, "--json"],
    ]);
  });

  test("are not registered when the device changed after preparation", async () => {
    const f = fixture();
    const commit = "a".repeat(40);
    const url = "https://github.com/example/skills.git";
    f.setup = {
      ...f.setup,
      repos: {
        skills: {
          entryKind: "repo",
          name: "skills",
          visibility: "public",
          note: "",
          url,
          commit,
          codex: { name: "skills", sparse: [] },
          claude: null,
        },
      },
    };
    const apply = operation(
      f,
      hostPlan(
        [
          difference(
            { host: "codex", surface: "marketplace", subject: "skills" },
            FactValue.GitMarketplace({ url, commit }),
            "skills",
          ),
        ],
        { codex: observe(f) },
      ),
    );
    const skill = path.join(f.roots.codexHome, "skills", "loose", "SKILL.md");
    const outcome = await Effect.runPromise(
      Effect.gen(function* () {
        yield* apply.prepare(() => Effect.void);
        write(skill, "Written by hand during the sync.\n");
        yield* apply.run();
      }).pipe(
        Effect.ensuring(Effect.sync(() => apply.close())),
        Effect.provide(HOST_LAYERS),
      ),
    ).then(
      () => "ran",
      (error: unknown) =>
        String(error instanceof Error ? error.message : error),
    );
    expect(outcome).toBe(
      `Changed after preparation: codex:LOOSE_SKILL:{codex_home}/skills/loose at ${path.dirname(skill)} · ${STEPS.pullAgain()}`,
    );
    expect(logged(f)).toEqual([]);
    expect(read(skill)).toBe("Written by hand during the sync.\n");
  });

  test("claude native marketplace converges after interruption between settings.json and known_marketplaces.json", async () => {
    const f = bare();
    const [gitBin, ...gitBase] = GIT_BASE_ARGS;
    const runGit = (cwd: string, ...args: ReadonlyArray<string>): string =>
      execFileSync(gitBin ?? "git", [...gitBase, ...args], {
        cwd,
        encoding: "utf8",
        env: {
          ...process.env,
          GIT_AUTHOR_NAME: "Test",
          GIT_AUTHOR_EMAIL: "test@example.com",
          GIT_COMMITTER_NAME: "Test",
          GIT_COMMITTER_EMAIL: "test@example.com",
        },
      }).trim();

    const upstream = path.join(f.dir, "upstream");
    fs.mkdirSync(path.join(upstream, ".claude-plugin"), { recursive: true });
    runGit(upstream, "init", "-b", "main");
    write(
      path.join(upstream, ".claude-plugin", "marketplace.json"),
      JSON.stringify({ name: "skills" }),
    );
    write(path.join(upstream, "source"), "Release 1\n");
    runGit(upstream, "add", ".");
    runGit(upstream, "commit", "-m", "v1");
    const oldCommit = runGit(upstream, "rev-parse", "HEAD");

    write(path.join(upstream, "source"), "Release 2\n");
    runGit(upstream, "add", ".");
    runGit(upstream, "commit", "-m", "v2");
    const newCommit = runGit(upstream, "rev-parse", "HEAD");

    const cache = path.join(
      f.roots.claudeHome,
      "plugins",
      "marketplaces",
      "skills",
    );
    fs.mkdirSync(path.dirname(cache), { recursive: true });
    runGit(f.dir, "clone", upstream, cache);
    runGit(cache, "checkout", "--detach", oldCommit);

    const settingsPath = path.join(f.roots.claudeHome, "settings.json");
    const registryPath = path.join(
      f.roots.claudeHome,
      "plugins",
      "known_marketplaces.json",
    );
    // Simulate a kill after settings.json switched to newCommit and before known_marketplaces.json updated.
    write(
      settingsPath,
      JSON.stringify({
        extraKnownMarketplaces: {
          skills: {
            source: { source: "git", url: upstream, ref: newCommit },
            autoUpdate: false,
          },
        },
      }),
    );
    write(
      registryPath,
      JSON.stringify({
        skills: {
          source: { source: "git", url: upstream, ref: oldCommit },
          installLocation: cache,
          autoUpdate: false,
        },
      }),
    );

    const before = await Effect.runPromise(
      inspectNativeMarketplace(
        f.roots,
        "skills",
        {
          source: { source: "git", url: upstream, ref: newCommit },
          autoUpdate: false,
        },
        {
          source: { source: "git", url: upstream, ref: oldCommit },
          installLocation: cache,
          autoUpdate: false,
        },
      ).pipe(Effect.provide(HOST_LAYERS)),
    );
    expect(before?.pinned).toBe(false);
    expect(before?.commit).toBe(oldCommit);

    f.setup = {
      ...f.setup,
      repos: {
        skills: {
          entryKind: "repo",
          name: "skills",
          visibility: "public",
          note: "",
          url: upstream,
          commit: newCommit,
          codex: null,
          claude: { name: "skills", sparse: [] },
        },
      },
    };

    await runSteps(
      operation(
        f,
        hostPlan([
          difference(
            { host: "claude", surface: "marketplace", subject: "skills" },
            FactValue.GitMarketplace({ url: upstream, commit: newCommit }),
            "skills",
          ),
        ]),
      ),
    );

    expect(logged(f)).toEqual([]);
    expect(runGit(cache, "rev-parse", "HEAD")).toBe(newCommit);
    expect(read(path.join(cache, ".git", "HEAD")).trim()).toBe(newCommit);
    const registryAfter: unknown = JSON.parse(read(registryPath));
    expect(registryAfter).toEqual({
      skills: {
        source: {
          source: "git",
          url: upstream,
          ref: newCommit,
        },
        installLocation: cache,
        autoUpdate: false,
      },
    });

    // A non-ref source disagreement (e.g. different URL) is still rejected as Unread.
    const urlMismatch = await Effect.runPromise(
      inspectNativeMarketplace(
        f.roots,
        "skills",
        {
          source: { source: "git", url: upstream, ref: newCommit },
          autoUpdate: false,
        },
        {
          source: {
            source: "git",
            url: "https://github.com/elsewhere/skills.git",
            ref: newCommit,
          },
          installLocation: cache,
          autoUpdate: false,
        },
      ).pipe(Effect.provide(HOST_LAYERS)),
    ).then(
      () => "ok",
      (error: unknown) =>
        String(error instanceof Error ? error.message : error),
    );
    expect(urlMismatch).toContain(
      "Native marketplace source disagrees with settings: skills",
    );

    expect(urlMismatch).toContain(settingsPath);
    expect(urlMismatch).toContain(registryPath);

    // Each stop over the checkout names the folder or file at fault, and not the address, which can hold a token.
    const inspected = (installLocation = cache) => {
      const source = { source: "git", url: upstream, ref: newCommit };
      return Effect.runPromise(
        inspectNativeMarketplace(
          f.roots,
          "skills",
          { source, autoUpdate: false },
          { source, installLocation, autoUpdate: false },
        ).pipe(
          Effect.as("ok"),
          Effect.catch((error) => Effect.succeed(error.message)),
          Effect.provide(HOST_LAYERS),
        ),
      );
    };
    const manifest = path.join(cache, ".claude-plugin", "marketplace.json");
    const released = read(manifest);
    expect(await inspected()).toBe("ok");
    expect(await inspected(f.dir)).toContain(`${f.dir}, and Claude Code`);
    write(manifest, "{");
    expect(await inspected()).toContain(`skills: ${manifest}: `);
    write(manifest, '{"name":"other"}');
    expect(await inspected()).toEndWith(`different name: skills: ${manifest}`);
    write(manifest, `${released}\n`);
    expect(await inspected()).toEndWith(`local changes: skills: ${cache}`);
    write(manifest, released);
    runGit(cache, "remote", "set-url", "origin", "https://key@host.test/a/b");
    expect(await inspected()).toEndWith(`different origin: skills: ${cache}`);
    runGit(cache, "remote", "set-url", "origin", upstream);

    // Lossless typed comparison: boolean vs numeric metadata and large-integer metadata never collide.
    const jsonObj = (text: string): Record<string, unknown> => {
      const parsed = parseJson(text);
      if (!isPlainRecord(parsed)) {
        throw new Error("expected JSON object");
      }
      return parsed;
    };
    const boolVsNum = await Effect.runPromise(
      inspectNativeMarketplace(
        f.roots,
        "skills",
        jsonObj(
          JSON.stringify({
            source: {
              source: "git",
              url: upstream,
              ref: newCommit,
              flag: true,
            },
            autoUpdate: false,
          }),
        ),
        jsonObj(
          JSON.stringify({
            source: { source: "git", url: upstream, ref: newCommit, flag: 1 },
            installLocation: cache,
            autoUpdate: false,
          }),
        ),
      ).pipe(Effect.provide(HOST_LAYERS)),
    ).then(
      () => "ok",
      (error: unknown) =>
        String(error instanceof Error ? error.message : error),
    );
    expect(boolVsNum).toContain(
      "Native marketplace source disagrees with settings: skills",
    );

    const bigIntDiff = await Effect.runPromise(
      inspectNativeMarketplace(
        f.roots,
        "skills",
        jsonObj(
          `{"source":{"source":"git","url":${JSON.stringify(upstream)},"ref":${JSON.stringify(newCommit)},"id":9007199254740992},"autoUpdate":false}`,
        ),
        jsonObj(
          `{"source":{"source":"git","url":${JSON.stringify(upstream)},"ref":${JSON.stringify(newCommit)},"id":9007199254740993},"installLocation":${JSON.stringify(cache)},"autoUpdate":false}`,
        ),
      ).pipe(Effect.provide(HOST_LAYERS)),
    ).then(
      () => "ok",
      (error: unknown) =>
        String(error instanceof Error ? error.message : error),
    );
    expect(bigIntDiff).toContain(
      "Native marketplace source disagrees with settings: skills",
    );

    // Own "__proto__" keys on marketplace sources are preserved through withoutRef rather than mutating prototype.
    const protoDiff = await Effect.runPromise(
      inspectNativeMarketplace(
        f.roots,
        "skills",
        jsonObj(
          `{"source":{"source":"git","url":${JSON.stringify(upstream)},"ref":${JSON.stringify(newCommit)},"__proto__":{"a":1}},"autoUpdate":false}`,
        ),
        jsonObj(
          `{"source":{"source":"git","url":${JSON.stringify(upstream)},"ref":${JSON.stringify(newCommit)},"__proto__":{"a":2}},"installLocation":${JSON.stringify(cache)},"autoUpdate":false}`,
        ),
      ).pipe(Effect.provide(HOST_LAYERS)),
    ).then(
      () => "ok",
      (error: unknown) =>
        String(error instanceof Error ? error.message : error),
    );
    expect(protoDiff).toContain(
      "Native marketplace source disagrees with settings: skills",
    );

    // observeClaude serializes bigint values inside unmodeled skillOverrides without crashing
    // and marks invalid UTF-8 settings.json as unread instead of substituting U+FFFD.
    const claudeCli =
      f.device.hosts.find((h) => h.host === "claude")?.cli ?? [];
    const emptyRequest = {
      trees: new Set<string>(),
      skills: new Set<string>(),
      everything: false,
      disables: new Set<string>(),
    };
    fs.writeFileSync(
      settingsPath,
      '{"skillOverrides":{"demo":{"since":9007199254740993}}}\n',
      "utf8",
    );
    const bigIntObs = await Effect.runPromise(
      observeClaude(f.roots, claudeCli, emptyRequest).pipe(
        Effect.provide(HOST_LAYERS),
      ),
    );
    expect(bigIntObs.notes).toContainEqual({
      host: "claude",
      kind: "unmodeled",
      subject: "skillOverrides.demo",
      detail: '{"since":9007199254740993}',
    });
    fs.writeFileSync(
      settingsPath,
      new Uint8Array([0x7b, 0x22, 0x61, 0x22, 0x3a, 0x22, 0xff, 0x22, 0x7d]),
    );
    const badUtf8Obs = await Effect.runPromise(
      observeClaude(f.roots, claudeCli, emptyRequest).pipe(
        Effect.provide(HOST_LAYERS),
      ),
    );
    expect(
      badUtf8Obs.unknown.some((u) => u.source === f.roots.tokens(settingsPath)),
    ).toBe(true);

    // Registration files encoded with UTF-8 BOM or UTF-16LE BOM are read consistently.
    for (const encoding of ["utf8", "utf16le"] as const) {
      fs.writeFileSync(
        settingsPath,
        Buffer.from(
          `\ufeff${JSON.stringify({
            extraKnownMarketplaces: {
              skills: {
                source: { source: "git", url: upstream, ref: newCommit },
                autoUpdate: false,
              },
            },
          })}`,
          encoding,
        ),
      );
      fs.writeFileSync(
        registryPath,
        Buffer.from(
          `\ufeff${JSON.stringify({
            skills: {
              source: { source: "git", url: upstream, ref: oldCommit },
              installLocation: cache,
              autoUpdate: false,
            },
          })}`,
          encoding,
        ),
      );
      await runSteps(
        operation(
          f,
          hostPlan([
            difference(
              { host: "claude", surface: "marketplace", subject: "skills" },
              FactValue.GitMarketplace({ url: upstream, commit: newCommit }),
              "skills",
            ),
          ]),
        ),
      );
      expect<unknown>(JSON.parse(read(registryPath))).toEqual({
        skills: {
          source: { source: "git", url: upstream, ref: newCommit },
          installLocation: cache,
          autoUpdate: false,
        },
      });
    }
  });
});

describe("the engine catalogs", () => {
  // Each catalog file listing listed, and the plan's rows for the catalogs that differ.
  function catalogs(
    f: Fixture,
    listed: ReadonlyArray<string>,
  ): Readonly<Record<string, string>> {
    const paths = {
      personal: path.join(f.roots.agentsHome, "plugins", "marketplace.json"),
      "personal-collections": path.join(
        f.roots.engine,
        "claude",
        ".claude-plugin",
        "marketplace.json",
      ),
      "codex-aligned": path.join(
        f.roots.claudeHome,
        "marketplaces",
        "codex-aligned",
        ".claude-plugin",
        "marketplace.json",
      ),
    };
    for (const [name, file] of Object.entries(paths)) {
      const head =
        name === "personal"
          ? { interface: { displayName: "Personal" } }
          : { owner: { name: "Dotfiles" } };
      write(
        file,
        JSON.stringify({
          name,
          ...head,
          plugins: listed.map((plugin) => ({
            name: plugin,
            source: `./plugins/${plugin}/1`,
            version: "1",
          })),
        }),
      );
    }
    return paths;
  }

  function engineMarketplace(
    host: "codex" | "claude",
    subject: string,
    plugins: ReadonlyArray<string>,
  ): Difference {
    return difference(
      { host, surface: "marketplace", subject },
      FactValue.EngineMarketplace({ plugins: new Set(plugins) }),
    );
  }

  test("a Claude catalog that differs keeps only its managed plugins, with nothing built (test_a_claude_catalog_that_differs_keeps_only_its_managed_plugins_even_with_nothing_built)", async () => {
    const f = bare();
    const paths = catalogs(f, ["kept", "retired"]);
    const untouched = {
      personal: read(paths["personal"] ?? ""),
      "codex-aligned": read(paths["codex-aligned"] ?? ""),
    };
    await runSteps(
      operation(
        f,
        hostPlan([
          engineMarketplace("claude", "personal-collections", ["kept"]),
        ]),
        bothHosts(f),
      ),
    );
    const collections: unknown = JSON.parse(
      read(paths["personal-collections"] ?? ""),
    );
    expect(collections).toMatchObject({ plugins: [{ name: "kept" }] });
    expect({
      personal: read(paths["personal"] ?? ""),
      "codex-aligned": read(paths["codex-aligned"] ?? ""),
    }).toEqual(untouched);
    expect(logged(f)).toEqual([
      [
        "plugin",
        "marketplace",
        "add",
        path.join(f.roots.engine, "claude"),
        "--scope",
        "user",
        "--json",
      ],
    ]);
  });

  test("a catalog already right on disk is registered again when its fact differs (test_an_engine_catalog_already_right_on_disk_is_registered_again_when_its_fact_differs)", async () => {
    const f = bare();
    const paths = catalogs(f, ["kept"]);
    const before = Object.fromEntries(
      Object.entries(paths).map(([name, file]) => [name, read(file)]),
    );
    await runSteps(
      operation(
        f,
        hostPlan([
          engineMarketplace("codex", "personal", ["kept"]),
          engineMarketplace("claude", "codex-aligned", ["kept"]),
        ]),
        bothHosts(f),
      ),
    );
    expect(
      Object.fromEntries(
        Object.entries(paths).map(([name, file]) => [name, read(file)]),
      ),
    ).toEqual(before);
    expect(logged(f)).toEqual([
      ["plugin", "marketplace", "add", f.roots.home, "--json"],
      [
        "plugin",
        "marketplace",
        "add",
        path.join(f.roots.claudeHome, "marketplaces", "codex-aligned"),
        "--scope",
        "user",
        "--json",
      ],
    ]);
  });

  test.each([
    ["only codex", "codex", false],
    ["only claude", "claude", false],
    ["claude, and a codex whose plugins are left alone,", "claude", true],
  ] as const)(
    "a device with %s installs a plugin both apps use, and nothing for the other app",
    async (_name, host, leavesCodexAlone) => {
      const f = fixture();
      const kit = f.setup.packages["kit"];
      const locked = f.setup.lock["kit"];
      const stand = f.device.hosts[0];
      if (kit === undefined || locked === undefined || stand === undefined) {
        throw new Error("fixture kit");
      }
      const both: Package = {
        ...kit,
        claude: {
          installs: [
            Install.AlignedInstall({
              enabled: true,
              agents: null,
              keepCurrent: false,
            }),
          ],
          modes: {},
          windowsReplace: [],
          replace: [],
        },
      };
      f.setup = { ...f.setup, packages: { kit: both }, loose: {}, rules: null };
      const builder = new PackageBuilder(f.setup, f.roots, f.roots.engine);
      const aligned = builder.claude(both, builder.codex(both), false)[
        "kit@codex-aligned"
      ];
      if (aligned === undefined) {
        throw new Error("no aligned build");
      }
      f.setup = {
        ...f.setup,
        lock: {
          kit: {
            ...locked,
            intent: computeIntent(both, {}),
            trees: {
              ...locked.trees,
              claude: { version: aligned.version, digest: aligned.digest },
            },
          },
        },
      };
      const { cli } = stand;
      const unlisted: Observation = {
        ...observation("codex"),
        unknown: [
          {
            source: "codex plugin list",
            reason: "Codex can't load its workspace's policy",
            surfaces: new Set(["marketplace", "plugin", "tree"]),
            subjects: null,
            missingTree: null,
            online: true,
          },
        ],
      };
      await runSteps(
        operation(
          f,
          hostPlan(
            [
              difference(
                {
                  host,
                  surface: "plugin",
                  subject:
                    host === "codex" ? "kit@personal" : "kit@codex-aligned",
                },
                null,
                "kit",
              ),
            ],
            leavesCodexAlone ? { codex: unlisted } : {},
          ),
          {
            ...f.device,
            hosts: [
              ...(leavesCodexAlone ? [{ host: "codex" as const, cli }] : []),
              { host, cli },
            ],
          },
        ),
      );
      const catalogs = {
        codex: path.join(f.roots.agentsHome, "plugins", "marketplace.json"),
        claude: path.join(
          f.roots.claudeHome,
          "marketplaces",
          "codex-aligned",
          ".claude-plugin",
          "marketplace.json",
        ),
      };
      expect(JSON.parse(read(catalogs[host]))).toMatchObject({
        plugins: [{ name: "kit" }],
      });
      const other = host === "codex" ? f.roots.claudeHome : f.roots.agentsHome;
      expect(fs.existsSync(other)).toBe(false);
      if (host === "claude") {
        const switches = path.join(f.roots.codexHome, "config.toml");
        expect(fs.existsSync(switches)).toBe(false);
      }
    },
  );

  test("the personal catalog names the staged copy of the release Codex installs from", async () => {
    const f = fixture();
    expect(planExitCode((await sync(f)).plan)).toBe(0);
    const catalog: unknown = JSON.parse(
      read(path.join(f.roots.agentsHome, "plugins", "marketplace.json")),
    );
    const accepted = receipt(f, "plugin:codex:kit@personal")["accepted"];
    const source =
      typeof accepted === "object" && accepted !== null && "source" in accepted
        ? accepted.source
        : null;
    const staged =
      typeof source === "object" && source !== null && "path" in source
        ? String(source.path)
        : "";
    expect(path.dirname(staged)).toBe(
      path.join(f.roots.agentsHome, "plugins", "sources", "kit"),
    );
    expect(catalog).toMatchObject({
      name: "personal",
      plugins: [
        {
          name: "kit",
          source: {
            source: "local",
            path: `./${path.relative(f.roots.home, staged).replaceAll(path.sep, "/")}`,
          },
          policy: { installation: "AVAILABLE", authentication: "ON_USE" },
          category: "Developer Tools",
        },
      ],
    });
  });

  test("an interrupted catalog copy leaves no partial release and the next sync can publish it", async () => {
    const f = fixture();
    const sources = path.join(f.roots.agentsHome, "plugins", "sources", "kit");
    const writeFile = fs.writeFileSync;
    const interrupt = spyOn(fs, "writeFileSync").mockImplementation(
      (file, data, options) => {
        writeFile(file, data, options);
        if (String(file).startsWith(sources + path.sep)) {
          throw new Error("Catalog copy interrupted");
        }
      },
    );
    try {
      expect(await stopped(f)).toBe(
        `Catalog copy interrupted · ${STEPS.fixNamed()}`,
      );
    } finally {
      interrupt.mockRestore();
    }
    expect(fs.readdirSync(sources)).toEqual([]);
    expect(planExitCode((await sync(f)).plan)).toBe(0);
  });
});

describe("catalog plugins", () => {
  function pdf(marketplace: string, enabled: boolean): Package {
    return {
      entryKind: "package",
      name: "pdf",
      visibility: "private",
      note: "",
      source: null,
      modes: {},
      toolNotes: "audit",
      codex: {
        installs: [Install.MarketplaceInstall({ marketplace, enabled })],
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

  function plugin(
    identity: string,
    enabled: boolean,
    pin: Pin,
    fileOn = false,
  ): Fact {
    return {
      key: { host: "codex", surface: "plugin", subject: identity },
      value: FactValue.PluginValue({
        enabled,
        pin,
        fileOn,
        keptCurrent: false,
      }),
      entry: "pdf",
      follows: null,
    };
  }

  // The codex commands the steps run for pdf@openai-primary-runtime held at installed.
  async function installs(
    wanted: ReadonlyArray<Pin>,
    held: Pin,
  ): Promise<{
    readonly f: Fixture;
    readonly calls: ReadonlyArray<ReadonlyArray<string>>;
  }> {
    const f = bare();
    const identity = "pdf@openai-primary-runtime";
    f.setup = {
      ...f.setup,
      packages: { pdf: pdf("openai-primary-runtime", true) },
    };
    const changes = wanted.map((pin) =>
      difference(
        { host: "codex", surface: "plugin", subject: identity },
        FactValue.PluginValue({
          enabled: true,
          pin,
          fileOn: false,
          keptCurrent: false,
        }),
        "pdf",
      ),
    );
    await runSteps(
      operation(
        f,
        hostPlan(changes, {
          codex: observation("codex", [plugin(identity, true, held)]),
        }),
      ),
    );
    return { f, calls: logged(f) };
  }

  test("one behind its pinned catalog is added again (test_a_plugin_behind_its_pinned_catalog_is_added_again)", async () => {
    const { f, calls } = await installs(
      [Pin.Released({ version: "26.2" })],
      Pin.Released({ version: "26.1" }),
    );
    expect(calls).toEqual([
      ["plugin", "add", "pdf@openai-primary-runtime", "--json"],
    ]);
    // It is on already, so no switch is written.
    expect(fs.existsSync(path.join(f.roots.codexHome, "config.toml"))).toBe(
      false,
    );
  });

  test("one with no pinned version is never added again (test_an_unpinned_catalog_plugin_reported_at_a_version_is_never_re_added)", async () => {
    for (const wanted of [[], [Pin.Unpinned()]]) {
      const { calls } = await installs(
        wanted,
        Pin.Released({ version: "26.1" }),
      );
      expect(calls).toEqual([]);
    }
  });

  test("a stale on in the file is turned off for one the description wants off (test_a_stale_on_in_the_file_is_turned_off_for_a_plugin_the_description_wants_off)", async () => {
    for (const [fileOn, written] of [
      [true, true],
      [false, false],
    ] as const) {
      const f = bare();
      const identity = "pdf@openai-curated-remote";
      f.setup = {
        ...f.setup,
        packages: { pdf: pdf("openai-curated-remote", false) },
      };
      await runSteps(
        operation(
          f,
          hostPlan(
            [
              difference(
                { host: "codex", surface: "plugin", subject: identity },
                FactValue.PluginValue({
                  enabled: false,
                  pin: Pin.Unpinned(),
                  fileOn: false,
                  keptCurrent: false,
                }),
                "pdf",
              ),
            ],
            {
              codex: observation("codex", [
                plugin(identity, false, Pin.Unpinned(), fileOn),
              ]),
            },
          ),
        ),
      );
      const config = path.join(f.roots.codexHome, "config.toml");
      expect(fs.existsSync(config)).toBe(written);
      if (written) {
        const parsed: unknown = Bun.TOML.parse(read(config));
        expect(parsed).toEqual({ plugins: { [identity]: { enabled: false } } });
      }
      expect(logged(f)).toEqual([]);
    }
  });
});

describe("the runtime step", () => {
  const runtimeRow = difference(
    {
      host: "codex",
      surface: "marketplace",
      subject: "openai-primary-runtime",
    },
    null,
  );
  const pin: RuntimePin = {
    version: "26.1",
    url: "https://example.invalid/runtime.tar.gz",
    archive: `sha256:${"1".repeat(64)}`,
    archiveBytes: 1,
    tree: `sha256:${"2".repeat(64)}`,
    treeBytes: 1,
    plugins: [],
    target: "linux-x64",
  };

  function withInstaller(
    f: Fixture,
    installer: RuntimeInstaller,
    changes: ReadonlyArray<Difference>,
  ): HostApply {
    f.setup = { ...f.setup, runtime: [pin] };
    return new HostApply(
      f.setup,
      f.device,
      hostPlan(changes),
      new PackageBuilder(f.setup, f.roots, f.roots.engine),
      {
        epochNanos: 1_700_000_000_000_000_000n,
        installRuntime: installer,
        warn: (line) => f.warnings.push(line),
      },
    );
  }

  // The bundle, then its catalog, before any plugin from it (sync_hosts.Apply._runtime).
  test("installs the pinned bundle and registers the catalog it gives", async () => {
    const f = bare();
    const installed: Array<string> = [];
    const catalog = path.join(f.dir, "runtime-catalog");
    await runSteps(
      withInstaller(
        f,
        (given, roots) =>
          Effect.sync(() => {
            installed.push(`${given.version} ${roots.codexHome}`);
            return catalog;
          }),
        [runtimeRow],
      ),
    );
    expect(installed).toEqual([`26.1 ${f.roots.codexHome}`]);
    expect(logged(f)).toEqual([
      ["plugin", "marketplace", "add", catalog, "--json"],
    ]);
  });

  test("installs nothing while the runtime is in step", async () => {
    const f = bare();
    const installed: Array<string> = [];
    await runSteps(
      withInstaller(
        f,
        () =>
          Effect.sync(() => {
            installed.push("called");
            return "";
          }),
        [],
      ),
    );
    expect([installed, logged(f)]).toEqual([[], []]);
  });

  test("whose install fails stops the sync with the installer's reason and registers nothing", async () => {
    const f = bare();
    const outcome = await runSteps(
      withInstaller(
        f,
        () =>
          Effect.fail(new ApplyError({ message: "the bundle digest differs" })),
        [runtimeRow],
      ),
    ).then(
      () => "ran",
      (error: unknown) =>
        String(error instanceof Error ? error.message : error),
    );
    expect(outcome).toBe("the bundle digest differs");
    expect(logged(f)).toEqual([]);
  });
});

describe("the rehearsal", () => {
  function rehearsal(f: Fixture, mode: "off" | null): HostRehearsal {
    return new HostRehearsal(
      f.setup,
      { ...f.device, hosts: [] },
      hostPlan([
        difference(
          {
            host: "claude",
            surface: "skill",
            subject: "kit@personal-collections:dropped",
          },
          mode === null ? null : FactValue.SkillMode({ mode }),
        ),
      ]),
      { warn: (line) => f.warnings.push(line) },
    );
  }

  test("runs a settings edit against the real file and writes nothing (test_a_settings_edit_runs_against_the_real_file_and_writes_nothing)", () => {
    const f = bare();
    const settings = write(
      path.join(f.roots.claudeHome, "settings.json"),
      '{"skillOverrides":{"kit:dropped":"off"}}',
    );
    const before = read(settings);
    rehearsal(f, null).run();
    expect(read(settings)).toBe(before);
    expect(fs.readdirSync(f.roots.claudeHome)).toEqual(["settings.json"]);
  });

  test("passes a settings edit that fails on to its caller (test_a_crash_in_a_settings_edit_reaches_the_caller)", () => {
    const f = bare();
    write(path.join(f.roots.claudeHome, "settings.json"), "{not json");
    expect(() => rehearsal(f, "off").run()).toThrow();
  });
});

describe("changedPackages", () => {
  test("names the packages whose plugin, tree, skill or role rows change, and no other", () => {
    const rows = [
      difference(
        { host: "codex", surface: "plugin", subject: "a@x" },
        null,
        "a",
      ),
      difference({ host: "codex", surface: "tree", subject: "b@x" }, null, "b"),
      difference(
        { host: "claude", surface: "skill", subject: "c@x:s" },
        null,
        "c",
      ),
      difference(
        { host: "codex", surface: "agent", subject: "d.toml" },
        null,
        "d",
      ),
      difference(
        { host: "codex", surface: "marketplace", subject: "e" },
        null,
        "e",
      ),
      difference({ host: "codex", surface: "hook", subject: "f@x" }, null, "f"),
      difference({ host: "codex", surface: "plugin", subject: "g@x" }, null),
    ];
    expect([...changedPackages(rows)].sort()).toEqual(["a", "b", "c", "d"]);
  });
});
