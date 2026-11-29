import { describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  ConfigurationItem,
  DeviceRoots,
  EntrySource,
  PackageBuilder,
  computeIntent,
  fieldPathKey,
  formatOpencodeModel,
  installedChrome,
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
        const receipt: unknown = JSON.parse(
          fs.readFileSync(path.join(dest, "projection.json"), "utf8"),
        );
        expect(receipt).toMatchObject({ schema: 1, intent: plan.intent });
      }
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
