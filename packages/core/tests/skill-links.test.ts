import { describe, expect, test } from "vite-plus/test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  DeviceRoots,
  EntrySource,
  Install,
  OverlayError,
  PackageBuilder,
  planOverlays,
} from "../src/index.ts";
import type {
  OverlayRegistry,
  OverlayWrite,
  Package,
  Setup,
  SkillMode,
} from "../src/index.ts";

const NO_TARGETS: OverlayRegistry = {
  targets: { Codex: {}, Claude: {} },
};

const CHIEF =
  "---\nname: chief-of-staff\ndescription: Run the team.\n---\n" +
  "Run a [retro](../retro/SKILL.md#steps), then write a spec with `../to-spec/SKILL.md`.\n" +
  "Hand off with ../claude-handoff/SKILL.md, or draft with ../wayfinder/SKILL.md.\n" +
  "Upstream keeps it at https://example.com/skills/in-progress/../retro/SKILL.md.\n";

const RELINKED = CHIEF.replace(
  "(../retro/SKILL.md#",
  "(../../engineering/retro/SKILL.md#",
).replace("`../to-spec/", "`../../engineering/to-spec/");

function writeText(filePath: string, text: string): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, text, "utf8");
}

function writeSkill(
  root: string,
  folder: string,
  body = "Use it.\n",
  name?: string,
): void {
  const skillName = name ?? path.basename(folder);
  writeText(
    path.join(root, "skills", ...folder.split("/"), "SKILL.md"),
    `---\nname: ${skillName}\ndescription: A skill.\n---\n${body}`,
  );
}

function writeCategories(root: string, chief = CHIEF): void {
  // Matt Pocock's layout: the build keeps upstream's category folders, while upstream links skills as siblings.
  for (const folder of [
    "engineering/retro",
    "engineering/to-spec",
    "engineering/wayfinder",
    "in-progress/claude-handoff",
  ]) {
    writeSkill(root, folder);
  }
  // A folder whose name a link uses for a skill that lives elsewhere: the link resolves, so it stays.
  writeSkill(root, "in-progress/wayfinder", "Use it.\n", "wayfinder-draft");
  writeText(
    path.join(root, "skills", "in-progress", "chief-of-staff", "SKILL.md"),
    chief,
  );
}

function changedWrites(
  writes: ReadonlyArray<OverlayWrite>,
  root: string,
): Record<string, string | null> {
  const result: Record<string, string | null> = {};
  for (const write of writes) {
    if (write.before !== write.after) {
      const rel = path.relative(root, write.path).split(path.sep).join("/");
      result[rel] = write.after;
    }
  }
  return result;
}

function withTempDir<A>(prefix: string, body: (dir: string) => A): A {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  try {
    return body(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

describe("OverlayTest (skill links)", () => {
  test("a sibling link into another category folder is repointed and replays to nothing", () => {
    withTempDir("dotfiles-skill-links-", (dir) => {
      const root = path.join(dir, "kit");
      writeCategories(root);
      const installs = [
        { host: "Codex" as const, identity: "kit@personal", root },
      ];
      const writes = planOverlays(NO_TARGETS, installs);
      expect(changedWrites(writes, root)).toEqual({
        "skills/in-progress/chief-of-staff/SKILL.md": RELINKED,
      });
      for (const write of writes) {
        if (write.after !== null) {
          fs.writeFileSync(write.path, write.after, "utf8");
        }
      }
      expect(planOverlays(NO_TARGETS, installs)).toEqual([]);
    });
  });

  test("the link is repointed after the invocation edit in the same file", () => {
    withTempDir("dotfiles-skill-links-", (dir) => {
      const root = path.join(dir, "kit");
      writeCategories(root);
      const registry: OverlayRegistry = {
        targets: { Claude: {} },
        explicitTargets: {
          Claude: { "kit@personal-collections": ["chief-of-staff"] },
        },
      };
      const writes = planOverlays(registry, [
        { host: "Claude", identity: "kit@personal-collections", root },
      ]);
      expect(
        changedWrites(writes, root)[
          "skills/in-progress/chief-of-staff/SKILL.md"
        ],
      ).toBe(
        RELINKED.replace(
          "description: Run the team.\n",
          "description: Run the team.\ndisable-model-invocation: true\n",
        ),
      );
    });
  });

  test("a plugin whose links resolve plans no write", () => {
    const cases: ReadonlyArray<readonly [string, (root: string) => void]> = [
      [
        "side by side",
        (root) => {
          writeSkill(root, "grill", "Then run `../tdd/SKILL.md`.\n");
          writeSkill(root, "tdd");
        },
      ],
      [
        "repointed already",
        (root) => {
          writeCategories(root, RELINKED);
        },
      ],
    ];
    for (const [, make] of cases) {
      withTempDir("dotfiles-skill-links-", (dir) => {
        const root = path.join(dir, "kit");
        make(root);
        expect(
          planOverlays(NO_TARGETS, [
            { host: "Codex", identity: "kit@personal", root },
          ]),
        ).toEqual([]);
      });
    }
  });

  test("a link to a skill the plugin lacks stops the overlay and names the plugin, file and links", () => {
    withTempDir("dotfiles-skill-links-", (dir) => {
      const root = path.join(dir, "kit");
      writeCategories(
        root,
        `${CHIEF}Film it with \`../ketchup-video/SKILL.md\` per ../../engineering/gone/SKILL.md.\n`,
      );
      let caught: unknown = null;
      try {
        planOverlays(NO_TARGETS, [
          { host: "Codex", identity: "kit@personal", root },
        ]);
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(OverlayError);
      const message = caught instanceof Error ? caught.message : String(caught);
      for (const named of [
        "kit@personal",
        "skills/in-progress/chief-of-staff/SKILL.md",
        "../ketchup-video/SKILL.md",
        "../../engineering/gone/SKILL.md",
      ]) {
        expect(message).toContain(named);
      }
      expect(message).not.toContain("retro");
    });
  });
});

describe("AlignedCopyTest (skill links)", () => {
  function buildAligned(
    dir: string,
    modes: Readonly<Record<string, SkillMode>>,
    writeSource: (source: string) => void,
  ) {
    const home = path.join(dir, "home");
    const engine = path.join(dir, "engine");
    const source = path.join(home, "source");
    writeSource(source);
    writeText(
      path.join(source, ".codex-plugin", "plugin.json"),
      '{"name":"kit","version":"1.0.0"}\n',
    );
    const roots = DeviceRoots.current({ home, engine });
    const pkg: Package = {
      entryKind: "package",
      name: "kit",
      visibility: "public",
      note: "",
      platforms: new Set(["linux", "macos", "windows"]),
      source: EntrySource.LocalSource({
        path: "source",
        digest: roots.treeDigestSync(source),
        variants: {},
      }),
      modes,
      toolNotes: "audit",
      codex: {
        installs: [
          Install.EngineInstall({ enabled: true, keepCurrent: false }),
        ],
        hooks: "off",
        roles: null,
        adaptation: null,
        replace: [],
        windowsReplace: [],
      },
      claude: {
        installs: [
          Install.AlignedInstall({
            enabled: true,
            agents: null,
            keepCurrent: false,
          }),
        ],
        modes: {},
        replace: [],
        windowsReplace: [],
      },
      forbid: [],
    };
    const setup: Setup = {
      roots: { publicRoot: path.join(home, "setup"), privateRoot: null },
      packages: { kit: pkg },
      loose: {},
      repos: {},
      hostSkills: {},
      rules: null,
      noteRules: [],
      publicRepositories: new Set(),
      lock: {},
      expectedUnmanaged: {},
      runtime: null,
      accountHomes: {},
    };
    const builder = new PackageBuilder(setup, roots, roots.engine);
    const codex = builder.codex(pkg, false);
    return { builder, pkg, codex };
  }

  test("both hosts get the repointed link and the locked codex tree keeps upstreams", () => {
    withTempDir("dotfiles-aligned-links-", (dir) => {
      const { builder, pkg, codex } = buildAligned(dir, {}, writeCategories);
      const chief = path.join(
        "skills",
        "in-progress",
        "chief-of-staff",
        "SKILL.md",
      );
      const aligned = builder.claude(pkg, codex, false)["kit@codex-aligned"];
      expect(aligned).toBeDefined();
      if (aligned !== undefined) {
        expect(fs.readFileSync(path.join(aligned.root, chief), "utf8")).toBe(
          RELINKED,
        );
      }
      expect(
        fs.readFileSync(
          path.join(builder.effective(pkg, codex), chief),
          "utf8",
        ),
      ).toBe(RELINKED);
      expect(fs.readFileSync(path.join(codex.root, chief), "utf8")).toBe(CHIEF);
    });
  });

  test("a link to a skill claude leaves out stops the aligned copy", () => {
    const writePlugin = (source: string) => {
      writeSkill(source, "kept", "Then run ../dropped/SKILL.md.\n");
      writeSkill(source, "dropped");
    };
    withTempDir("dotfiles-aligned-links-", (dir) => {
      const { builder, pkg, codex } = buildAligned(dir, {}, writePlugin);
      expect(Object.keys(builder.claude(pkg, codex, false))).toEqual([
        "kit@codex-aligned",
      ]);
    });
    withTempDir("dotfiles-aligned-links-", (dir) => {
      const { builder, pkg, codex } = buildAligned(
        dir,
        { dropped: "off" },
        writePlugin,
      );
      let caught: unknown = null;
      try {
        builder.claude(pkg, codex, false);
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(Error);
      const message = caught instanceof Error ? caught.message : String(caught);
      for (const named of [
        "kit@codex-aligned",
        "skills/kept/SKILL.md",
        "../dropped/SKILL.md",
      ]) {
        expect(message).toContain(named);
      }
    });
  });
});
