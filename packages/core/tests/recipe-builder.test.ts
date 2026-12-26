import { describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { encodeCanonicalJson } from "@dotfiles/platform";
import { Effect } from "effect";
import {
  BuildError,
  DeviceRoots,
  EntrySource,
  Install,
  PackageBuilder,
  Recipe,
  buildClaudeAligned,
  buildClaudeCollection,
  buildRecipe,
  checkSkillDescriptions,
  dumpSimpleYaml,
  exportCodexPolicy,
  packageFiles,
  refreshLocks,
  runGit,
  snapshotContentHashes,
} from "../src/index.ts";
import { instructionBody } from "../src/recipe-builder.ts";
import type { BuildSource, Package, Setup } from "../src/index.ts";

test("a skill's body is all that follows its front matter, also after a line of its own", () => {
  expect(
    instructionBody("---\nname: a\n---\nOne\n\n---\n\nTwo --- three\n"),
  ).toBe("\nOne\n\n---\n\nTwo --- three\n");
  expect(instructionBody("no front matter\n")).toBe("");
});

function initSkillRepo(
  dir: string,
  files: Readonly<Record<string, string>>,
): string {
  fs.mkdirSync(dir, { recursive: true });
  runGit(dir, ["init", "-q"]);
  runGit(dir, ["config", "user.email", "test@example.com"]);
  runGit(dir, ["config", "user.name", "Test"]);
  for (const [rel, content] of Object.entries(files)) {
    const full = path.join(dir, ...rel.split("/"));
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content, "utf8");
  }
  runGit(dir, ["add", "-A"]);
  runGit(dir, ["commit", "-q", "-m", "init"]);
  return new TextDecoder("utf-8")
    .decode(runGit(dir, ["rev-parse", "HEAD"]))
    .trim();
}

describe("RecipeBuilder & AlignedBuilder", () => {
  test("buildRecipe handles GenericRecipe, CourseRecipe, PublicEmilRecipe, and SnapshotRecipe", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "dotfiles-recipe-"));
    try {
      const outputRoot = path.join(tmp, "out");

      // 1. GenericRecipe
      const genericRepo = path.join(tmp, "generic-repo");
      const genericCommit = initSkillRepo(genericRepo, {
        "plugin.json": JSON.stringify({
          name: "generic-up",
          version: "1.2.3",
          description: "Generic upstream",
          author: { name: "Upstream Author" },
        }),
        "skills/keep-me/SKILL.md":
          "---\nname: keep-me\ndescription: Kept\ndisable-model-invocation: true\n---\nBody\n",
        "skills/drop-me/SKILL.md":
          "---\nname: drop-me\ndescription: Dropped\n---\nBody\n",
      });
      const genericSource: BuildSource = EntrySource.BuildSource({
        recipe: Recipe.GenericRecipe({
          repository: "https://example.com/generic",
          commit: genericCommit,
          subdirectory: null,
          manifest: "plugin.json",
          select: ["skills/keep-me"],
        }),
        packaging: 2,
        displayName: "Generic Demo",
        frozen: null,
        metadata: { url: "https://example.com/generic" },
      });
      const genBuilt = buildRecipe({
        name: "generic-demo",
        source: genericSource,
        checkoutOrSnapshot: genericRepo,
        outputRoot,
      });
      expect(
        fs.existsSync(path.join(genBuilt.release, "skills/keep-me/SKILL.md")),
      ).toBe(true);
      expect(fs.existsSync(path.join(genBuilt.release, "skills/drop-me"))).toBe(
        false,
      );
      expect(
        fs.readFileSync(
          path.join(genBuilt.release, "skills/keep-me/agents/openai.yaml"),
          "utf8",
        ),
      ).toContain("allow_implicit_invocation: false");

      // 2. CourseRecipe
      const courseRepo = path.join(tmp, "course-repo");
      const courseCommit = initSkillRepo(courseRepo, {
        LICENSE: "MIT\n",
        "lessons/one/SKILL.md":
          '---\nname: one\ndescription: "Lesson one. Triggers on: stuff"\ndisable-model-invocation: true\n---\nUse old-term.\n',
      });
      const courseSource: BuildSource = EntrySource.BuildSource({
        recipe: Recipe.CourseRecipe({
          repository: "https://example.com/course",
          commit: courseCommit,
          select: ["lessons/one"],
          prefix: "crs-",
          trimDescriptions: ["crs-one"],
        }),
        packaging: 1,
        displayName: "Course Demo",
        frozen: null,
        metadata: {
          url: "https://example.com/course",
          repository: "org/course",
          branch: "main",
          collection: "course-col",
          description: "Course skills",
          markdownReplacements: [["old-term", "new-term"]],
          skillDisplayNamePrefix: "Course: ",
        },
      });
      const courseBuilt = buildRecipe({
        name: "course-demo",
        source: courseSource,
        checkoutOrSnapshot: courseRepo,
        outputRoot,
      });
      const courseSkill = fs.readFileSync(
        path.join(courseBuilt.release, "skills/crs-one/SKILL.md"),
        "utf8",
      );
      expect(courseSkill).toContain("name: crs-one");
      expect(courseSkill).toContain("Use new-term.");
      expect(courseSkill).not.toContain("Triggers on:");

      // Non-ASCII displayName in CourseRecipe escapes as \uXXXX in the immutable base release
      // (matching Python's json.dumps(..., indent=2)) while explicit policy export writes UTF-8.
      const unicodeSource: BuildSource = EntrySource.BuildSource({
        recipe: Recipe.CourseRecipe({
          repository: "https://example.com/course",
          commit: courseCommit,
          select: ["lessons/one"],
          prefix: "crs-",
          trimDescriptions: ["crs-one"],
        }),
        packaging: 2,
        displayName: "Course Demo · UI \x7f 😀",
        frozen: null,
        metadata: {
          url: "https://example.com/course",
          repository: "org/course",
          branch: "main",
          collection: "course-col",
          description: "Course skills",
          markdownReplacements: [["old-term", "new-term"]],
          skillDisplayNamePrefix: "Course: ",
        },
      });
      const unicodeBuilt = buildRecipe({
        name: "course-unicode",
        source: unicodeSource,
        checkoutOrSnapshot: courseRepo,
        outputRoot,
      });
      expect(
        fs.readFileSync(
          path.join(unicodeBuilt.release, ".codex-plugin/plugin.json"),
          "utf8",
        ),
      ).toContain("Course Demo \\u00b7 UI \\u007f \\ud83d\\ude00");
      // Re-building over the existing ASCII-escaped immutable release succeeds without conflict.
      expect(
        buildRecipe({
          name: "course-unicode",
          source: unicodeSource,
          checkoutOrSnapshot: courseRepo,
          outputRoot,
        }).release,
      ).toBe(unicodeBuilt.release);
      const unicodeRoots = DeviceRoots.current({ home: tmp, engine: tmp });
      const unicodePkg: Package = {
        entryKind: "package",
        name: "course-unicode",
        visibility: "public",
        note: "",
        platforms: new Set(["linux", "macos", "windows"]),
        source: null,
        codex: null,
        claude: null,
        modes: { "crs-one": "on" },
        toolNotes: "audit",
        forbid: [],
      };
      const unicodeExport = exportCodexPolicy({
        pkg: unicodePkg,
        built: {
          name: "course-unicode",
          root: unicodeBuilt.release,
          version: path.basename(unicodeBuilt.release),
          digest: unicodeRoots.treeDigestSync(unicodeBuilt.release),
          pristine: null,
        },
        outputRoot: path.join(outputRoot, "course-unicode"),
        roots: unicodeRoots,
      });
      expect(
        fs.readFileSync(
          path.join(unicodeExport.root, ".codex-plugin/plugin.json"),
          "utf8",
        ),
      ).toContain("Course Demo · UI \x7f 😀");

      // 3. PublicEmilRecipe
      const emilRepo = path.join(tmp, "emil-repo");
      const emilCommit = initSkillRepo(emilRepo, {
        LICENSE: "MIT Emil\n",
        "skills/polish/SKILL.md":
          "---\nname: polish\ndescription: Polish UI\n---\nBody\n",
      });
      const emilSource: BuildSource = EntrySource.BuildSource({
        recipe: Recipe.PublicEmilRecipe({
          repository: "https://example.com/emil",
          commit: emilCommit,
          select: ["skills/polish"],
        }),
        packaging: 1,
        displayName: "Emil Demo",
        frozen: null,
        metadata: {
          url: "https://example.com/emil",
          branch: "main",
          description: "Emil public skills",
        },
      });
      const emilBuilt = buildRecipe({
        name: "emil-demo",
        source: emilSource,
        checkoutOrSnapshot: emilRepo,
        outputRoot,
      });
      expect(
        fs.readFileSync(
          path.join(emilBuilt.release, "skills/polish/LICENSE.txt"),
          "utf8",
        ),
      ).toBe("MIT Emil\n");

      // 4. SnapshotRecipe + buildClaudeCollection + buildClaudeAligned
      const snapDir = path.join(tmp, "snap");
      const snapSkillDir = path.join(snapDir, "skills", "snap-skill");
      fs.mkdirSync(snapSkillDir, { recursive: true });
      fs.writeFileSync(
        path.join(snapSkillDir, "SKILL.md"),
        '---\nname: snap-skill\ndescription: Snapshot skill\n---\nAsk generalPurpose and subagent_type: "helper".\n',
        "utf8",
      );
      const hashes = snapshotContentHashes(path.join(snapDir, "skills"));
      const sourceMeta = { commit: null };
      const snapSha = new Bun.CryptoHasher("sha256")
        .update(
          Effect.runSync(
            encodeCanonicalJson({ files: hashes, source: sourceMeta }),
          ),
        )
        .digest("hex");
      fs.writeFileSync(
        path.join(snapDir, "source.json"),
        JSON.stringify({
          ...sourceMeta,
          snapshotSha256: snapSha,
          fileHashes: hashes,
        }),
        "utf8",
      );
      const snapSource: BuildSource = EntrySource.BuildSource({
        recipe: Recipe.SnapshotRecipe({
          snapshot: `sha256:${snapSha}`,
          origins: {
            "snap-skill": {
              repository: "local",
              path: "skills/snap-skill",
              commit: null,
            },
          },
        }),
        packaging: 1,
        displayName: "Snap Demo",
        frozen: null,
        metadata: { description: "Snap desc", sourceKind: "local" },
      });
      const snapBuilt = buildRecipe({
        name: "snap-demo",
        source: snapSource,
        checkoutOrSnapshot: snapDir,
        outputRoot,
      });

      // Claude collection from snapshot Codex release
      const claudeCol = buildClaudeCollection({
        collection: "snap-demo",
        codexRelease: snapBuilt.release,
        description: "Claude snap collection",
        packaging: 1,
        catalogRoot: path.join(tmp, "claude-cat"),
        explicit: new Set(["snap-skill"]),
      });
      expect(
        fs.readFileSync(
          path.join(claudeCol, "skills/snap-skill/SKILL.md"),
          "utf8",
        ),
      ).toContain("disable-model-invocation: true");

      // Add an agent definition and build Claude aligned copy
      fs.mkdirSync(path.join(snapBuilt.release, "agents"), { recursive: true });
      fs.writeFileSync(
        path.join(snapBuilt.release, "agents", "helper.md"),
        "---\nname: helper\n---\nUse generalPurpose\n",
        "utf8",
      );
      const aligned = buildClaudeAligned({
        name: "snap-demo",
        source: snapBuilt.release,
        disabled: new Set(),
        catalogRoot: path.join(tmp, "aligned-cat"),
        agents: new Set(["helper"]),
      });
      expect(aligned).not.toBeNull();
      const alignedSkillPath = path.join(
        tmp,
        "aligned-cat",
        aligned?.source ?? "",
        "skills/snap-skill/SKILL.md",
      );
      const alignedSkillText = fs.readFileSync(alignedSkillPath, "utf8");
      expect(alignedSkillText).toContain("general-purpose");
      expect(alignedSkillText).toContain('subagent_type: "snap-demo:helper"');
      if (process.platform !== "win32") {
        for (const written of ["plugin.json", "codex-alignment.json"]) {
          const stat = fs.statSync(
            path.join(
              tmp,
              "aligned-cat",
              aligned?.source ?? "",
              ".claude-plugin",
              written,
            ),
          );
          expect(stat.mode & 0o777).toBe(0o600);
        }
      }

      // Immutable release tamper check
      fs.writeFileSync(
        path.join(emilBuilt.release, "skills/polish/SKILL.md"),
        "tampered",
        "utf8",
      );
      expect(() =>
        buildRecipe({
          name: "emil-demo",
          source: emilSource,
          checkoutOrSnapshot: emilRepo,
          outputRoot,
        }),
      ).toThrow(BuildError);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  }, 30_000);

  test("exportCodexPolicy creates immutable policy export and checkSkillDescriptions rejects >1024 chars", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "dotfiles-policy-"));
    try {
      const tree = path.join(tmp, "tree");
      fs.mkdirSync(path.join(tree, "skills", "alpha"), { recursive: true });
      fs.mkdirSync(path.join(tree, ".codex-plugin"), { recursive: true });
      fs.writeFileSync(
        path.join(tree, ".codex-plugin", "plugin.json"),
        JSON.stringify({ name: "demo", version: "1.0.0", skills: "./skills/" }),
        "utf8",
      );
      fs.writeFileSync(
        path.join(tree, "skills", "alpha", "SKILL.md"),
        "---\nname: alpha\ndescription: Alpha\n---\nBody\n",
        "utf8",
      );
      const roots = DeviceRoots.current({ home: tmp, engine: tmp });
      const pkg: Package = {
        entryKind: "package",
        name: "demo",
        visibility: "public",
        note: "",
        platforms: new Set(["linux", "macos", "windows"]),
        source: null,
        codex: null,
        claude: null,
        modes: { alpha: "explicit" },
        toolNotes: "audit",
        forbid: [],
      };
      const exported = exportCodexPolicy({
        pkg,
        built: {
          name: "demo",
          root: tree,
          version: "1.0.0",
          digest: roots.treeDigestSync(tree),
          pristine: null,
        },
        outputRoot: path.join(tmp, "out"),
        roots,
      });
      expect(exported.version).toContain("+explicit.");
      expect(
        fs.readFileSync(
          path.join(exported.root, "skills/alpha/agents/openai.yaml"),
          "utf8",
        ),
      ).toContain("allow_implicit_invocation: false");
      expect(Object.keys(packageFiles(exported.root))).toContain(
        ".dotfiles-policy.json",
      );

      const longTree = path.join(tmp, "long-desc");
      fs.mkdirSync(longTree, { recursive: true });
      fs.writeFileSync(
        path.join(longTree, "SKILL.md"),
        `---\nname: too-long\ndescription: ${"x".repeat(1025)}\n---\n`,
        "utf8",
      );
      expect(() => checkSkillDescriptions(longTree)).toThrow(BuildError);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  test("dumpSimpleYaml matches PyYAML scalar quoting and quotes YAML 1.1/1.2 ambiguous scalars (D1)", () => {
    const out = dumpSimpleYaml(
      {
        plain: "Untangle a whole codebase, don't wait (really).",
        brackets: "[optional area]",
        colon: "foo: bar",
        dotFloat: ".5",
        plusDotFloat: "+.5",
        plusInf: "+.inf",
        underscored: "1_000",
        sexagesimal: "1:30",
        binary: "0b101",
        isoDate: "2026-01-01",
      },
      { width: 1000 },
    );
    expect(out).toContain(
      "plain: Untangle a whole codebase, don't wait (really).\n",
    );
    expect(out).toContain("brackets: '[optional area]'\n");
    expect(out).toContain("colon: 'foo: bar'\n");
    // Every ambiguous scalar must stay a string when round-tripped through Bun.YAML.parse
    const reparsed: unknown = Bun.YAML.parse(out);
    expect(typeof reparsed === "object" && reparsed !== null).toBe(true);
    for (const key of [
      "dotFloat",
      "plusDotFloat",
      "plusInf",
      "underscored",
      "sexagesimal",
      "binary",
      "isoDate",
    ]) {
      expect(
        typeof reparsed === "object" && reparsed !== null
          ? typeof Reflect.get(reparsed, key)
          : "missing",
      ).toBe("string");
    }
  });

  test("PackageBuilder.overlay applies windowsReplace when windows=true (B3) and refreshLocks computes trusted hooks count (B5)", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "dotfiles-b3-b5-"));
    try {
      const pubRepo = path.join(tmp, "dotfiles");
      const localPkgDir = path.join(pubRepo, "packages", "demo");
      fs.mkdirSync(path.join(pubRepo, "setup"), { recursive: true });
      fs.mkdirSync(path.join(localPkgDir, ".codex-plugin"), {
        recursive: true,
      });
      fs.mkdirSync(path.join(localPkgDir, "hooks"), { recursive: true });
      fs.mkdirSync(path.join(localPkgDir, "scripts"), { recursive: true });
      fs.mkdirSync(path.join(localPkgDir, "skills", "run"), {
        recursive: true,
      });

      fs.writeFileSync(
        path.join(localPkgDir, ".codex-plugin", "plugin.json"),
        JSON.stringify({
          name: "demo",
          version: "1.0.0",
          skills: "./skills/",
        }),
        "utf8",
      );
      fs.writeFileSync(
        path.join(localPkgDir, "skills", "run", "SKILL.md"),
        "---\nname: run\ndescription: Run demo\n---\nBody\n",
        "utf8",
      );
      fs.writeFileSync(
        path.join(localPkgDir, "scripts", "tool.cmd"),
        "echo DOWNLOAD_NOW\n",
        "utf8",
      );
      fs.writeFileSync(
        path.join(localPkgDir, "hooks", "hooks.json"),
        JSON.stringify({
          hooks: {
            PreToolUse: [
              { hooks: [{ type: "command", command: "echo 1" }] },
              { hooks: [{ type: "command", command: "echo 2" }] },
            ],
            PostToolUse: [{ hooks: [{ type: "command", command: "echo 3" }] }],
          },
        }),
        "utf8",
      );

      const roots = DeviceRoots.current({
        home: path.join(tmp, "home"),
        engine: path.join(tmp, "engine"),
      });
      const localDigest = roots.treeDigestSync(localPkgDir);
      const pkg: Package = {
        entryKind: "package",
        name: "demo",
        visibility: "public",
        note: "",
        platforms: new Set(["linux", "macos", "windows"]),
        source: EntrySource.LocalSource({
          path: "packages/demo",
          digest: localDigest,
          variants: {},
        }),
        codex: {
          installs: [
            Install.EngineInstall({
              enabled: true,
              keepCurrent: false,
            }),
          ],
          hooks: "trusted",
          roles: null,
          adaptation: null,
          replace: [],
          windowsReplace: [
            {
              path: "scripts/tool.cmd",
              find: "DOWNLOAD_NOW",
              replace: "OFFLINE_ONLY",
              windowsOnly: true,
            },
          ],
        },
        claude: null,
        modes: {},
        toolNotes: "exempt",
        forbid: [],
      };
      const setup: Setup = {
        roots: { publicRoot: path.join(pubRepo, "setup"), privateRoot: null },
        packages: { demo: pkg },
        repos: {},
        loose: {},
        hostSkills: { codex: {}, claude: {} },
        rules: null,
        runtime: null,
        noteRules: [],
        publicRepositories: new Set(),
        expectedUnmanaged: {},
        accountHomes: {},
        lock: {
          demo: {
            intent: "sha256:stale",
            trees: {},
            roles: {},
            placements: {},
            hooks: 1,
          },
        },
      };

      const builder = new PackageBuilder(setup, roots, path.join(tmp, "out"));
      const built = builder.codex(pkg, false);

      // B3: windows=true must apply windowsReplace; windows=false must not
      const linuxWrites = builder.overlay(
        pkg,
        "codex",
        "demo@personal",
        built.root,
        false,
      );
      expect(linuxWrites.length).toBe(0);
      const winWrites = builder.overlay(
        pkg,
        "codex",
        "demo@personal",
        built.root,
        true,
      );
      expect(winWrites.length).toBe(1);
      expect(winWrites[0]?.after).toBe("echo OFFLINE_ONLY\n");

      // B5: refreshLocks must recompute trusted hooks count (3 instead of stale 1)
      const refreshed = refreshLocks({
        setup,
        builder,
        names: ["demo"],
      });
      expect(refreshed.lock["demo"]?.hooks).toBe(3);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
