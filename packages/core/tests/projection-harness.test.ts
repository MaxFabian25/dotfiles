import { describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { stringifyCanonicalJson } from "../src/host-state.ts";
import {
  ConfigurationItem,
  DeviceRoots,
  EntrySource,
  PackageBuilder,
  bytesDigest,
  computeIntent,
  fieldPathKey,
  formatOpencodeModel,
  installedChrome,
  isPlainRecord,
  materialiseProjection,
  parseModelEntries,
  patchFields,
  planProjection,
  portableProjectionId,
  readFields,
} from "../src/index.ts";
import type { LooseSkill, Setup } from "../src/index.ts";

describe("Configuration, PstackRuntime & ProjectionHarness", () => {
  test("readFields and patchFields handle JSON, TOML, and npmrc cleanly", () => {
    const jsonIn = new TextEncoder().encode(
      '{\n  "keep": 1,\n  "a": { "b": 2 }\n}\n',
    );
    const jsonOut = patchFields(
      jsonIn,
      [
        [["a", "b"], 3],
        [["c"], true],
      ],
      "json",
    );
    const jsonRead = readFields(jsonOut, [["keep"], ["a", "b"], ["c"]], "json");
    expect(jsonRead.get(fieldPathKey(["keep"]))?.value).toBe(1);
    expect(jsonRead.get(fieldPathKey(["a", "b"]))?.value).toBe(3);
    expect(jsonRead.get(fieldPathKey(["c"]))?.value).toBe(true);

    const npmIn = new TextEncoder().encode(
      "registry=https://registry.npmjs.org/\n[section]\nfoo=1\n",
    );
    const npmOut = patchFields(npmIn, [[["audit"], "false"]], "npmrc");
    const npmText = new TextDecoder("utf-8").decode(npmOut);
    expect(npmText).toContain("audit=false\n[section]");
    const npmRead = readFields(npmOut, [["audit"], ["registry"]], "npmrc");
    expect(npmRead.get(fieldPathKey(["audit"]))?.value).toBe("false");

    const tomlOut = patchFields(
      null,
      [
        [["tools", "bun"], "1.4.5"],
        [["env", "FOO"], "bar"],
      ],
      "toml",
    );
    const tomlRead = readFields(
      tomlOut,
      [
        ["tools", "bun"],
        ["env", "FOO"],
      ],
      "toml",
    );
    expect(tomlRead.get(fieldPathKey(["tools", "bun"]))?.value).toBe("1.4.5");
    expect(tomlRead.get(fieldPathKey(["env", "FOO"]))?.value).toBe("bar");

    expect(
      installedChrome(
        "/usr/bin/chrome",
        ["/opt/chrome", "/usr/bin/chrome"],
        () => true,
      ),
    ).toBe("/usr/bin/chrome");
  });

  test("parseModelEntries and formatOpencodeModel route harnesses accurately", () => {
    const md = [
      "## codex",
      "worker: gpt-5@high",
      "## claude-code",
      "reviewer: opus@xhigh",
      "## opencode",
      "builder: opus@high",
      "codex-builder: codex:gpt-5@medium",
    ].join("\n");
    const entries = parseModelEntries(new TextEncoder().encode(md));
    expect(entries.length).toBe(4);
    expect(formatOpencodeModel("opus", "high")).toBe(
      "anthropic-api/claude-opus-5-5#high",
    );
    expect(formatOpencodeModel("codex:gpt-5", "medium")).toBe(
      "openai-api/gpt-5#medium",
    );
    expect(portableProjectionId("My Skill!", "Test")).toBe("my-skill");
  });

  test("planProjection and materialiseProjection project both OpenCode and Antigravity through one engine", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "dotfiles-proj-"));
    try {
      const pubRepo = path.join(tmp, "pub");
      const privRepo = path.join(tmp, "priv");
      const home = path.join(tmp, "home");
      fs.mkdirSync(path.join(pubRepo, "setup"), { recursive: true });
      fs.mkdirSync(path.join(privRepo, "setup"), { recursive: true });
      fs.mkdirSync(path.join(privRepo, "config", "opencode"), {
        recursive: true,
      });
      fs.mkdirSync(path.join(privRepo, "config", "antigravity"), {
        recursive: true,
      });
      fs.mkdirSync(home, { recursive: true });

      fs.writeFileSync(
        path.join(privRepo, "config", "opencode", "setup.toml"),
        'enabled = true\nbaseline = "codex"\n',
        "utf8",
      );
      fs.writeFileSync(
        path.join(privRepo, "config", "antigravity", "setup.toml"),
        'enabled = true\nbaseline = "codex"\n',
        "utf8",
      );

      const skillDir = path.join(pubRepo, "skills", "hello-skill");
      fs.mkdirSync(skillDir, { recursive: true });
      fs.writeFileSync(
        path.join(skillDir, "SKILL.md"),
        "---\nname: hello-skill\ndescription: Hello projection\n---\nInstructions.\n",
        "utf8",
      );

      const roots = DeviceRoots.current({ home, engine: tmp });
      const skillDigest = roots.treeDigestSync(skillDir);
      const looseSkill: LooseSkill = {
        entryKind: "loose",
        name: "hello-skill",
        visibility: "public",
        note: "",
        source: EntrySource.LocalSource({
          path: "skills/hello-skill",
          digest: skillDigest,
          variants: {},
        }),
        place: { codex: true },
        codexEnableRow: false,
      };
      const setup: Setup = {
        roots: {
          publicRoot: path.join(pubRepo, "setup"),
          privateRoot: path.join(privRepo, "setup"),
        },
        packages: {},
        repos: {},
        loose: { "hello-skill": looseSkill },
        hostSkills: { codex: {}, claude: {} },
        rules: null,
        runtime: null,
        noteRules: [],
        publicRepositories: new Set(),
        expectedUnmanaged: {},
        accountHomes: {},
        lock: {
          "hello-skill": {
            intent: computeIntent(looseSkill, {}),
            trees: {},
            roles: {},
            placements: { codex: skillDigest },
            hooks: 0,
          },
        },
      };

      const builder = new PackageBuilder(setup, roots, path.join(tmp, "work"));

      for (const kind of ["opencode", "antigravity"] as const) {
        const plan = planProjection({
          kind,
          setup,
          roots,
          platform: "linux",
          adopted: true,
        });
        expect(plan).not.toBeNull();
        if (plan === null) {
          continue;
        }
        expect(
          plan.configurations.some((c) =>
            ConfigurationItem.$is("BlockedConfiguration")(c),
          ),
        ).toBe(false);
        const dest = path.join(tmp, `stage-${kind}`);
        materialiseProjection({ plan, builder, destination: dest });
        const wrapper = fs.readFileSync(
          path.join(dest, "skills", "hello-skill", "SKILL.md"),
          "utf8",
        );
        expect(wrapper).toContain("name: hello-skill");
        expect(wrapper).toContain("Read the complete skill at");
        const receiptText = fs.readFileSync(
          path.join(dest, "projection.json"),
          "utf8",
        );
        const receipt: unknown = JSON.parse(receiptText);
        expect(receipt).toMatchObject({ schema: 1, intent: plan.intent });
        expect(receiptText).toBe(stringifyCanonicalJson(receipt));
      }
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  test("patchFields preserves TOML comments, floats, datetimes, and [[array]] tables (D2)", () => {
    const sample = [
      "# Top comment to keep",
      'model = "old-model" # inline comment',
      "temperature = 1.0",
      "started = 2026-11-29T10:00:00Z",
      "",
      "[features.multi_agent_v2]",
      "# keep feature comment",
      "expose_spawn_agent_model_overrides = false",
      "",
      "[[mcp_servers.demo.tools]]",
      'name = "alpha"',
      "",
    ].join("\n");
    const patched = new TextDecoder().decode(
      patchFields(
        new TextEncoder().encode(sample),
        [
          [
            [
              "features",
              "multi_agent_v2",
              "expose_spawn_agent_model_overrides",
            ],
            true,
          ],
          [["new_section", "enabled"], true],
        ],
        "toml",
      ),
    );
    // The bytes configuration.patch_fields gives through tomlkit 0.15.3 for the same input.
    expect(patched).toBe(
      sample.replace(
        "expose_spawn_agent_model_overrides = false",
        "expose_spawn_agent_model_overrides = true",
      ) + "\n[new_section]\nenabled = true\n",
    );

    // A value written over several lines is replaced whole, as tomlkit replaces it.
    const multiline = 'arr = [\n  "a",\n  "b"\n]\n';
    expect(
      new TextDecoder().decode(
        patchFields(
          new TextEncoder().encode(multiline),
          [[["arr"], ["c"]]],
          "toml",
        ),
      ),
    ).toBe('arr = ["c"]\n');
  });

  test("OpenCode planProjection emits runtime, guards, skill-mentions, tool-filter, model, provider.use deny, and Windows launcher (B2)", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "dotfiles-oc-full-"));
    try {
      const pubRepo = path.join(tmp, "dotfiles");
      const privRepo = path.join(tmp, "dotfiles-private");
      const ocDir = path.join(privRepo, "config", "opencode");
      const agyDir = path.join(privRepo, "config", "antigravity");
      const filterDir = path.join(privRepo, "config", "mcp-tool-filters");
      fs.mkdirSync(path.join(pubRepo, "setup"), { recursive: true });
      fs.mkdirSync(path.join(privRepo, "setup"), { recursive: true });
      fs.mkdirSync(ocDir, { recursive: true });
      fs.mkdirSync(agyDir, { recursive: true });
      fs.mkdirSync(filterDir, { recursive: true });

      fs.writeFileSync(
        path.join(ocDir, "setup.toml"),
        'enabled = true\nbaseline = "codex"\nhooks = true\n',
        "utf8",
      );
      fs.writeFileSync(
        path.join(ocDir, "runtime.toml"),
        'vault_reference = "op://Agents/Anthropic/credential"\nmodel = "anthropic-api/claude-opus-5-5#high"\n',
        "utf8",
      );
      fs.writeFileSync(path.join(ocDir, "runtime.py"), "# runtime\n", "utf8");
      fs.writeFileSync(
        path.join(ocDir, "credentials.js.in"),
        "const cmd = __DOTFILES_CREDENTIAL_HELPER__; const m = __DOTFILES_MODEL_ID__;\n",
        "utf8",
      );
      fs.writeFileSync(
        path.join(ocDir, "opencode-anthropic.cmd"),
        "@echo off\r\n",
        "utf8",
      );
      fs.writeFileSync(
        path.join(ocDir, "guards.js.in"),
        "const a = __DOTFILES_HOOK_ADAPTER__; const h = __DOTFILES_PRE_TOOL_HOOKS__;\n",
        "utf8",
      );
      fs.writeFileSync(
        path.join(ocDir, "skill-mentions.js"),
        "// mentions\n",
        "utf8",
      );
      fs.writeFileSync(
        path.join(ocDir, "tool-filter.js.in"),
        "const hidden = __DOTFILES_HIDDEN_TOOLS__;\n",
        "utf8",
      );
      fs.writeFileSync(
        path.join(agyDir, "hooks.json"),
        JSON.stringify({
          cred: {
            PreToolUse: [
              {
                matcher: "*",
                hooks: [{ command: '{python} -I "{adapter}" credential' }],
              },
            ],
          },
        }),
        "utf8",
      );
      fs.writeFileSync(
        path.join(agyDir, "hook_adapter.py"),
        "# adapter\n",
        "utf8",
      );
      fs.writeFileSync(
        path.join(filterDir, "filters.json"),
        JSON.stringify({ claude_deny_rules: ["mcp__cua-driver__kill_app"] }),
        "utf8",
      );

      const roots = DeviceRoots.current({
        home: path.join(tmp, "home"),
        engine: path.join(tmp, "engine"),
      });
      const setup: Setup = {
        roots: {
          publicRoot: path.join(pubRepo, "setup"),
          privateRoot: path.join(privRepo, "setup"),
        },
        packages: {},
        repos: {},
        loose: {},
        hostSkills: { codex: {}, claude: {} },
        rules: null,
        runtime: null,
        noteRules: [],
        publicRepositories: new Set(),
        expectedUnmanaged: {},
        accountHomes: {},
        lock: {},
      };

      const linuxOptions = {
        kind: "opencode",
        setup,
        roots,
        platform: "linux",
        adopted: true,
      } as const;
      const linuxPlan = planProjection({
        ...linuxOptions,
        pythonExecutable: "/usr/bin/python3",
      });
      expect(linuxPlan).not.toBeNull();
      const linuxNames = linuxPlan?.configurations.map((c) => c.name) ?? [];
      expect(linuxNames).toEqual([
        "opencode",
        "opencode-runtime",
        "opencode-credential-reference",
        "opencode-credentials-plugin",
        "opencode-hook-adapter",
        "opencode-guards-plugin",
        "opencode-skill-mentions-plugin",
        "opencode-tool-filter-plugin",
      ]);
      const ocConfig = linuxPlan?.configurations[0];
      expect(
        ocConfig && ConfigurationItem.$is("JsonConfiguration")(ocConfig),
      ).toBe(true);
      if (ocConfig && ConfigurationItem.$is("JsonConfiguration")(ocConfig)) {
        const fieldMap = new Map(
          ocConfig.fields.map(([fp, val]) => [fieldPathKey(fp), val]),
        );
        expect(fieldMap.get(fieldPathKey(["model"]))).toBe(
          "anthropic-api/claude-opus-5-5#high",
        );
        const policies = fieldMap.get(fieldPathKey(["policies"]));
        expect(Array.isArray(policies)).toBe(true);
        if (Array.isArray(policies)) {
          expect(policies).toContainEqual({
            action: "provider.use",
            resource: "*",
            effect: "deny",
          });
        }
      }

      // The plugins embed Python's json.dumps output: ", " and ": " separators.
      const configDir = path.join(tmp, "home", ".config", "opencode");
      const rendered = (plan: typeof linuxPlan, name: string) => {
        const item = plan?.configurations.find((c) => c.name === name);
        return item !== undefined &&
          ConfigurationItem.$is("FileConfiguration")(item)
          ? new TextDecoder().decode(item.data)
          : null;
      };
      expect(rendered(linuxPlan, "opencode-credentials-plugin")).toBe(
        `const cmd = ["/usr/bin/python3", "-I", ${JSON.stringify(path.join(configDir, "runtime.py"))}, "credential"]; const m = "claude-opus-5-5";\n`,
      );
      expect(rendered(linuxPlan, "opencode-guards-plugin")).toBe(
        `const a = ["/usr/bin/python3", "-I", ${JSON.stringify(path.join(configDir, "hook-adapter.py"))}]; const h = [{"mode": "credential", "matcher": "*"}];\n`,
      );
      expect(rendered(linuxPlan, "opencode-tool-filter-plugin")).toBe(
        'const hidden = {"cua-driver": ["kill_app"]};\n',
      );

      const fallbackPlan = planProjection(linuxOptions);
      const stalePython = path.join(pubRepo, ".venv", "bin", "python");
      fs.mkdirSync(path.dirname(stalePython), { recursive: true });
      fs.writeFileSync(stalePython, "left behind by the retired engine\n");
      const planWithStaleVenv = planProjection(linuxOptions);
      for (const name of [
        "opencode-credentials-plugin",
        "opencode-guards-plugin",
      ]) {
        const fallback = rendered(fallbackPlan, name);
        expect(fallback).toContain('"-I"');
        expect(rendered(planWithStaleVenv, name)).toBe(fallback);
      }

      // A `$` in the interpreter path stays literal, as in Python's str.replace.
      const dollarPlan = planProjection({
        kind: "opencode",
        setup,
        roots,
        platform: "linux",
        adopted: true,
        pythonExecutable: "/opt/$&/python3",
      });
      expect(rendered(dollarPlan, "opencode-guards-plugin")).toStartWith(
        'const a = ["/opt/$&/python3", "-I", ',
      );

      const winPlan = planProjection({
        kind: "opencode",
        setup,
        roots,
        platform: "windows",
        adopted: true,
        pythonExecutable: "C:\\Python\\python.exe",
      });
      expect(winPlan?.configurations.map((c) => c.name)).toContain(
        "opencode-launcher",
      );
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  test("Antigravity intent hashes canonical JSON and preserves the order of field writes", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "dotfiles-agy-intent-"));
    try {
      const configDir = path.join(tmp, "priv", "config", "antigravity");
      fs.mkdirSync(configDir, { recursive: true });
      fs.mkdirSync(path.join(tmp, "priv", "setup"));
      const setup: Setup = {
        roots: {
          publicRoot: path.join(tmp, "pub", "setup"),
          privateRoot: path.join(tmp, "priv", "setup"),
        },
        packages: {},
        repos: {},
        loose: {},
        hostSkills: { codex: {}, claude: {} },
        rules: null,
        runtime: null,
        noteRules: [],
        publicRepositories: new Set(),
        expectedUnmanaged: {},
        accountHomes: {},
        lock: {},
      };
      const roots = DeviceRoots.current({
        home: "/nonexistent-golden-home",
        engine: path.join(tmp, "engine"),
      });
      const intentFor = (cliSettings: string) => {
        fs.writeFileSync(
          path.join(configDir, "setup.toml"),
          `enabled = true\nbaseline = "codex"\n\n[cli_settings]\n${cliSettings}`,
          "utf8",
        );
        return planProjection({
          kind: "antigravity",
          setup,
          roots,
          platform: "linux",
          adopted: true,
        })?.intent;
      };
      const gemini = path.join(roots.home, ".gemini");
      const expected = (fields: ReadonlyArray<readonly [string, unknown]>) =>
        bytesDigest(
          stringifyCanonicalJson({
            renderer: 1,
            settings: {
              enabled: true,
              baseline: "codex",
              cli_settings: { zeta: 1, alpha: true },
            },
            packages: [],
            loose: [],
            skills: [],
            locks: {},
            rules: null,
            configurations: [
              [
                "antigravity-skills",
                path.join(gemini, "config", "skills.json"),
                [
                  [
                    ["entries"],
                    [
                      {
                        path: path.join(gemini, "config", "dotfiles", "skills"),
                      },
                    ],
                  ],
                ],
              ],
              [
                "antigravity-cli-settings",
                path.join(gemini, "antigravity-cli", "settings.json"),
                fields.map(([key, value]) => [[key], value]),
              ],
            ],
            reserved: [],
            native_reserved: [],
          }),
        );
      expect(intentFor("zeta = 1\nalpha = true\n")).toBe(
        expected([
          ["zeta", 1],
          ["alpha", true],
        ]),
      );
      expect(intentFor("alpha = true\nzeta = 1\n")).toBe(
        expected([
          ["alpha", true],
          ["zeta", 1],
        ]),
      );
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  test("Antigravity hooks deploy platform launcher when present and keep python3 fallback when absent", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "dotfiles-agy-hooks-"));
    try {
      const agyDir = path.join(tmp, "priv", "config", "antigravity");
      fs.mkdirSync(agyDir, { recursive: true });
      fs.mkdirSync(path.join(tmp, "priv", "setup"), { recursive: true });
      fs.mkdirSync(path.join(tmp, "pub", "setup"), { recursive: true });
      fs.writeFileSync(
        path.join(agyDir, "setup.toml"),
        'enabled = true\nbaseline = "codex"\nhooks = true\n',
        "utf8",
      );
      fs.writeFileSync(
        path.join(agyDir, "hooks.json"),
        JSON.stringify({
          "credential-guard": {
            PreToolUse: [
              {
                matcher: "*",
                hooks: [
                  {
                    type: "command",
                    command: '{python} -I "{adapter}" pre-tool-use',
                  },
                ],
              },
            ],
          },
        }),
        "utf8",
      );
      fs.writeFileSync(
        path.join(agyDir, "hook_adapter.py"),
        'print("{}")\n',
        "utf8",
      );
      const profileName = "b".repeat(64);
      const home = path.join(tmp, "home");
      fs.mkdirSync(
        path.join(
          home,
          ".t3",
          "userdata",
          "providers",
          "antigravity",
          profileName,
          "config",
        ),
        { recursive: true },
      );
      const setup: Setup = {
        roots: {
          publicRoot: path.join(tmp, "pub", "setup"),
          privateRoot: path.join(tmp, "priv", "setup"),
        },
        packages: {},
        repos: {},
        loose: {},
        hostSkills: { codex: {}, claude: {} },
        rules: null,
        runtime: null,
        noteRules: [],
        publicRepositories: new Set(),
        expectedUnmanaged: {},
        accountHomes: {},
        lock: {},
      };
      const roots = DeviceRoots.current({
        home,
        engine: path.join(tmp, "engine"),
      });
      const configDir = path.join(home, ".gemini", "config");
      const hookCommand = (
        plan: NonNullable<ReturnType<typeof planProjection>>,
        name: string,
      ) => {
        const item = plan.configurations.find((cfg) => cfg.name === name);
        expect(item?._tag).toBe("JsonConfiguration");
        if (item?._tag !== "JsonConfiguration") {
          return undefined;
        }
        const entry = item.fields.find(([fp]) => fp[0] === "credential-guard");
        const spec = entry?.[1];
        if (!isPlainRecord(spec) || !Array.isArray(spec["PreToolUse"])) {
          return undefined;
        }
        const first: unknown = spec["PreToolUse"][0];
        if (!isPlainRecord(first) || !Array.isArray(first["hooks"])) {
          return undefined;
        }
        const hook: unknown = first["hooks"][0];
        return isPlainRecord(hook) ? hook["command"] : undefined;
      };

      for (const platform of ["linux", "windows"] as const) {
        const plan = planProjection({
          kind: "antigravity",
          setup,
          roots,
          platform,
          adopted: true,
        });
        expect(plan).not.toBeNull();
        if (plan === null) {
          continue;
        }
        expect(
          plan.configurations.some(
            (cfg) => cfg.name === "antigravity-hook-launcher",
          ),
        ).toBe(false);
        const adapterDest = path.join(configDir, "hook-adapter.py");
        const expected = `python3 -I "${adapterDest.replaceAll("\\", "/")}" pre-tool-use`;
        expect(hookCommand(plan, "antigravity-hooks")).toBe(expected);
        expect(hookCommand(plan, `antigravity-t3-hooks-${profileName}`)).toBe(
          expected,
        );
      }

      const shBytes = '#!/bin/sh\nexec bun run hook-adapter "$@"\n';
      const cmdBytes = "@echo off\r\nbun run hook-adapter %*\r\n";
      fs.writeFileSync(path.join(agyDir, "hook-adapter.sh"), shBytes, "utf8");
      fs.writeFileSync(path.join(agyDir, "hook-adapter.cmd"), cmdBytes, "utf8");

      for (const { platform, filename, content } of [
        {
          platform: "linux" as const,
          filename: "hook-adapter.sh",
          content: shBytes,
        },
        {
          platform: "macos" as const,
          filename: "hook-adapter.sh",
          content: shBytes,
        },
        {
          platform: "windows" as const,
          filename: "hook-adapter.cmd",
          content: cmdBytes,
        },
      ]) {
        const plan = planProjection({
          kind: "antigravity",
          setup,
          roots,
          platform,
          adopted: true,
        });
        expect(plan).not.toBeNull();
        if (plan === null) {
          continue;
        }
        expect(
          plan.configurations.some(
            (cfg) => cfg.name === "antigravity-hook-adapter",
          ),
        ).toBe(true);
        const launcher = plan.configurations.find(
          (cfg) => cfg.name === "antigravity-hook-launcher",
        );
        expect(launcher?._tag).toBe("FileConfiguration");
        const launcherDest = path.join(configDir, filename);
        if (launcher?._tag === "FileConfiguration") {
          expect(launcher.destination).toBe(launcherDest);
          expect(new TextDecoder().decode(launcher.data)).toBe(content);
        }
        const expected =
          platform === "windows"
            ? `cmd /d /c call "${launcherDest}" pre-tool-use`
            : `sh "${launcherDest.replaceAll("\\", "/")}" pre-tool-use`;
        expect(hookCommand(plan, "antigravity-hooks")).toBe(expected);
        expect(hookCommand(plan, `antigravity-t3-hooks-${profileName}`)).toBe(
          expected,
        );
      }

      // Partial launcher presence: only hook-adapter.sh present.
      fs.unlinkSync(path.join(agyDir, "hook-adapter.cmd"));
      const fallbackCmd = `python3 -I "${path.join(configDir, "hook-adapter.py").replaceAll("\\", "/")}" pre-tool-use`;
      const shCmd = `sh "${path.join(configDir, "hook-adapter.sh").replaceAll("\\", "/")}" pre-tool-use`;
      for (const { platform, hasLauncher, expected } of [
        { platform: "linux" as const, hasLauncher: true, expected: shCmd },
        { platform: "macos" as const, hasLauncher: true, expected: shCmd },
        {
          platform: "windows" as const,
          hasLauncher: false,
          expected: fallbackCmd,
        },
      ]) {
        const plan = planProjection({
          kind: "antigravity",
          setup,
          roots,
          platform,
          adopted: true,
        });
        expect(plan).not.toBeNull();
        if (plan !== null) {
          expect(
            plan.configurations.some(
              (cfg) => cfg.name === "antigravity-hook-launcher",
            ),
          ).toBe(hasLauncher);
          expect(hookCommand(plan, "antigravity-hooks")).toBe(expected);
        }
      }

      // Partial launcher presence: only hook-adapter.cmd present.
      fs.unlinkSync(path.join(agyDir, "hook-adapter.sh"));
      fs.writeFileSync(path.join(agyDir, "hook-adapter.cmd"), cmdBytes, "utf8");
      const cmdCmd = `cmd /d /c call "${path.join(configDir, "hook-adapter.cmd")}" pre-tool-use`;
      for (const { platform, hasLauncher, expected } of [
        {
          platform: "linux" as const,
          hasLauncher: false,
          expected: fallbackCmd,
        },
        {
          platform: "macos" as const,
          hasLauncher: false,
          expected: fallbackCmd,
        },
        { platform: "windows" as const, hasLauncher: true, expected: cmdCmd },
      ]) {
        const plan = planProjection({
          kind: "antigravity",
          setup,
          roots,
          platform,
          adopted: true,
        });
        expect(plan).not.toBeNull();
        if (plan !== null) {
          expect(
            plan.configurations.some(
              (cfg) => cfg.name === "antigravity-hook-launcher",
            ),
          ).toBe(hasLauncher);
          expect(hookCommand(plan, "antigravity-hooks")).toBe(expected);
        }
      }

      // Directory at launcher path is ignored cleanly (keeps python3 fallback).
      fs.unlinkSync(path.join(agyDir, "hook-adapter.cmd"));
      fs.mkdirSync(path.join(agyDir, "hook-adapter.sh"));
      fs.mkdirSync(path.join(agyDir, "hook-adapter.cmd"));
      for (const platform of ["linux", "macos", "windows"] as const) {
        const plan = planProjection({
          kind: "antigravity",
          setup,
          roots,
          platform,
          adopted: true,
        });
        expect(plan).not.toBeNull();
        if (plan !== null) {
          expect(
            plan.configurations.some(
              (cfg) => cfg.name === "antigravity-hook-launcher",
            ),
          ).toBe(false);
          expect(hookCommand(plan, "antigravity-hooks")).toBe(fallbackCmd);
        }
      }
      fs.rmdirSync(path.join(agyDir, "hook-adapter.sh"));
      fs.rmdirSync(path.join(agyDir, "hook-adapter.cmd"));

      // Broken symlink at launcher path is ignored cleanly (keeps python3 fallback).
      let symlinksSupported = true;
      try {
        fs.symlinkSync(
          path.join(agyDir, "missing-sh"),
          path.join(agyDir, "hook-adapter.sh"),
        );
        fs.symlinkSync(
          path.join(agyDir, "missing-cmd"),
          path.join(agyDir, "hook-adapter.cmd"),
        );
      } catch {
        symlinksSupported = false;
      }
      if (symlinksSupported) {
        for (const platform of ["linux", "macos", "windows"] as const) {
          const plan = planProjection({
            kind: "antigravity",
            setup,
            roots,
            platform,
            adopted: true,
          });
          expect(plan).not.toBeNull();
          if (plan !== null) {
            expect(
              plan.configurations.some(
                (cfg) => cfg.name === "antigravity-hook-launcher",
              ),
            ).toBe(false);
            expect(hookCommand(plan, "antigravity-hooks")).toBe(fallbackCmd);
          }
        }
        fs.unlinkSync(path.join(agyDir, "hook-adapter.sh"));
        fs.unlinkSync(path.join(agyDir, "hook-adapter.cmd"));
      }

      // Restore both launchers for path validation and single-pass replacement checks.
      fs.writeFileSync(path.join(agyDir, "hook-adapter.sh"), shBytes, "utf8");
      fs.writeFileSync(path.join(agyDir, "hook-adapter.cmd"), cmdBytes, "utf8");

      // Paths with spaces are allowed.
      const spacedHome = path.join(tmp, "user with spaces");
      const spacedRoots = DeviceRoots.current({
        home: spacedHome,
        engine: path.join(tmp, "engine"),
      });
      for (const platform of ["linux", "macos", "windows"] as const) {
        const plan = planProjection({
          kind: "antigravity",
          setup,
          roots: spacedRoots,
          platform,
          adopted: true,
        });
        expect(plan).not.toBeNull();
        if (plan !== null) {
          const expected =
            platform === "windows"
              ? `cmd /d /c call "${path.join(spacedHome, ".gemini", "config", "hook-adapter.cmd")}" pre-tool-use`
              : `sh "${path.join(spacedHome, ".gemini", "config", "hook-adapter.sh").replaceAll("\\", "/")}" pre-tool-use`;
          expect(hookCommand(plan, "antigravity-hooks")).toBe(expected);
        }
      }

      // Single-pass replacement never re-substitutes tokens appearing literally in the path.
      for (const literal of ["{adapter}", "{python}"]) {
        const literalHome = path.join(tmp, `dir-${literal}`);
        const literalRoots = DeviceRoots.current({
          home: literalHome,
          engine: path.join(tmp, "engine"),
        });
        for (const platform of ["linux", "windows"] as const) {
          const plan = planProjection({
            kind: "antigravity",
            setup,
            roots: literalRoots,
            platform,
            adopted: true,
          });
          expect(plan).not.toBeNull();
          if (plan !== null) {
            const expected =
              platform === "windows"
                ? `cmd /d /c call "${path.join(literalHome, ".gemini", "config", "hook-adapter.cmd")}" pre-tool-use`
                : `sh "${path.join(literalHome, ".gemini", "config", "hook-adapter.sh").replaceAll("\\", "/")}" pre-tool-use`;
            expect(hookCommand(plan, "antigravity-hooks")).toBe(expected);
          }
        }
      }

      // Shell-sensitive characters are rejected at plan time on POSIX.
      const posixBad = ["$", "`", '"', "'"];
      if (process.platform !== "win32") {
        posixBad.push("\\");
      }
      for (const ch of posixBad) {
        const badRoots = DeviceRoots.current({
          home: path.join(tmp, `bad${ch}home`),
          engine: path.join(tmp, "engine"),
        });
        for (const platform of ["linux", "macos"] as const) {
          expect(() =>
            planProjection({
              kind: "antigravity",
              setup,
              roots: badRoots,
              platform,
              adopted: true,
            }),
          ).toThrow(/shell-sensitive/u);
        }
      }

      // Shell-sensitive characters are rejected at plan time on Windows.
      for (const ch of ["%", "!", "&", "<", ">", "|", "^", '"']) {
        const badRoots = DeviceRoots.current({
          home: path.join(tmp, `bad${ch}home`),
          engine: path.join(tmp, "engine"),
        });
        expect(() =>
          planProjection({
            kind: "antigravity",
            setup,
            roots: badRoots,
            platform: "windows",
            adopted: true,
          }),
        ).toThrow(/shell-sensitive/u);
      }
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  // Python's shutil.which spells the extension as PATHEXT does, and the receipts on Windows devices hold
  // that spelling, so the plan must too.
  test.skipIf(process.platform !== "win32")(
    "the planned cua-driver command keeps the PATHEXT spelling on Windows",
    () => {
      const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "dotfiles-cua-which-"));
      const saved = Object.entries(process.env).filter(([key]) =>
        /^(PATH|PATHEXT)$/iu.test(key),
      );
      try {
        const bin = path.join(tmp, "bin");
        fs.mkdirSync(bin, { recursive: true });
        fs.writeFileSync(path.join(bin, "cua-driver.exe"), "");
        const config = path.join(tmp, "priv", "config");
        fs.mkdirSync(path.join(tmp, "priv", "setup"), { recursive: true });
        fs.mkdirSync(path.join(config, "mcp-tool-filters"), {
          recursive: true,
        });
        fs.writeFileSync(
          path.join(config, "mcp-tool-filters", "filters.json"),
          JSON.stringify({ claude_deny_rules: [], cua_browser_tools: [] }),
        );
        for (const kind of ["opencode", "antigravity"]) {
          fs.mkdirSync(path.join(config, kind), { recursive: true });
          fs.writeFileSync(
            path.join(config, kind, "setup.toml"),
            `enabled = true\nbaseline = "codex"\nmcp = ["cua-driver"]\nhooks = false\n`,
          );
        }
        const setup: Setup = {
          roots: {
            publicRoot: path.join(tmp, "pub", "setup"),
            privateRoot: path.join(tmp, "priv", "setup"),
          },
          packages: {},
          repos: {},
          loose: {},
          hostSkills: { codex: {}, claude: {} },
          rules: null,
          runtime: null,
          noteRules: [],
          publicRepositories: new Set(),
          expectedUnmanaged: {},
          accountHomes: {},
          lock: {},
        };
        for (const [key] of saved) {
          delete process.env[key];
        }
        process.env["PATH"] = bin;
        process.env["PATHEXT"] = ".EXE";
        const roots = DeviceRoots.current({
          home: path.join(tmp, "home"),
          engine: path.join(tmp, "engine"),
        });
        const commands = (["opencode", "antigravity"] as const).map((kind) => {
          const plan = planProjection({
            kind,
            setup,
            roots,
            platform: "windows",
            adopted: true,
          });
          const fields = plan?.configurations.flatMap((item) =>
            "fields" in item ? item.fields : [],
          );
          const server = fields?.find(
            ([key]) => key.at(-1) === "cua-driver",
          )?.[1];
          return isPlainRecord(server) ? server["command"] : undefined;
        });
        const expected = path.join(bin, "cua-driver.EXE");
        expect(commands).toEqual([[expected, "mcp"], expected]);
      } finally {
        for (const key of Object.keys(process.env)) {
          if (/^(PATH|PATHEXT)$/iu.test(key)) {
            delete process.env[key];
          }
        }
        for (const [key, value] of saved) {
          process.env[key] = value;
        }
        fs.rmSync(tmp, { recursive: true, force: true });
      }
    },
  );
});
