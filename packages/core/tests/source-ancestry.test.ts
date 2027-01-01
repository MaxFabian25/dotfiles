import { describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { pathToFileURL } from "node:url";
import {
  isolatedGitEnv,
  makeTempDir,
  removeTempDir,
} from "@dotfiles/platform/testing";
import {
  BuildError,
  DeviceRoots,
  EntrySource,
  Install,
  PackageBuilder,
  SourceCache,
} from "../src/index.ts";
import type { BuiltTree, Package, Setup } from "../src/index.ts";

function git(cwd: string, ...args: ReadonlyArray<string>): string {
  const result = Bun.spawnSync(["git", "-C", cwd, ...args], {
    env: isolatedGitEnv(),
    stdout: "pipe",
    stderr: "pipe",
  });
  if (result.exitCode !== 0) {
    throw new Error(
      `git ${args.join(" ")} failed (${String(result.exitCode)}): ${result.stderr.toString()}`,
    );
  }
  return result.stdout.toString().trim();
}

function gitFails(cwd: string, ...args: ReadonlyArray<string>): boolean {
  const result = Bun.spawnSync(["git", "-C", cwd, ...args], {
    env: isolatedGitEnv(),
    stdout: "pipe",
    stderr: "pipe",
  });
  return result.exitCode !== 0;
}

interface Fixture {
  readonly root: string;
  readonly upstream: string;
  readonly base: string;
  readonly middle: string;
  readonly adapted: string;
  readonly url: string;
  sources: SourceCache;
  readonly roots: DeviceRoots;
  readonly checkout: string;
  readonly plugin: string;
  pkg: Package;
  readonly setup: Setup;
  commit: (content: string) => string;
  overlay: () => ReturnType<PackageBuilder["overlay"]>;
  shallowCheckout: () => void;
  assertAdapted: () => void;
}

function withFixture(body: (f: Fixture) => void): void {
  const root = makeTempDir("dotfiles-ancestry-");
  try {
    const upstream = path.join(root, "upstream");
    fs.mkdirSync(upstream, { recursive: true });
    git(upstream, "init", "-b", "main");
    git(upstream, "config", "user.name", "Test");
    git(upstream, "config", "user.email", "test@example.invalid");

    const commit = (content: string): string => {
      fs.writeFileSync(path.join(upstream, "content.txt"), content, "utf8");
      git(upstream, "add", ".");
      git(upstream, "commit", "-m", content.trim());
      return git(upstream, "rev-parse", "HEAD");
    };

    const base = commit("Base content.\n");
    const middle = commit("Intermediate content.\n");
    const adapted = commit("Adapted content.\n");
    commit("Moving branch content.\n");

    const url = pathToFileURL(upstream).href;
    const roots = DeviceRoots.current({
      home: root,
      engine: path.join(root, "engine"),
    });
    const checkout = path.join(roots.engine, "harness-adaptations", "kit");
    const plugin = path.join(root, "plugin");
    fs.mkdirSync(plugin, { recursive: true });
    fs.writeFileSync(path.join(plugin, "content.txt"), "Base content.\n");

    const pkg: Package = {
      entryKind: "package",
      name: "kit",
      visibility: "public",
      note: "",
      platforms: new Set(["linux", "macos", "windows"]),
      source: null,
      modes: {},
      toolNotes: "audit",
      codex: {
        installs: [
          Install.EngineInstall({ enabled: true, keepCurrent: false }),
        ],
        hooks: "off",
        roles: null,
        adaptation: {
          repository: url,
          base,
          adapted,
          harness: null,
        },
        replace: [],
        windowsReplace: [],
      },
      claude: null,
      forbid: [],
    };

    const setup: Setup = {
      roots: { publicRoot: path.join(root, "public"), privateRoot: null },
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

    const fixture: Fixture = {
      root,
      upstream,
      base,
      middle,
      adapted,
      url,
      sources: new SourceCache(path.join(root, "sources")),
      roots,
      checkout,
      plugin,
      pkg,
      setup,
      commit,
      overlay() {
        const builder = new PackageBuilder(
          fixture.setup,
          fixture.roots,
          fixture.roots.engine,
          fixture.sources,
        );
        return builder.overlay(
          fixture.pkg,
          "codex",
          "kit@personal",
          fixture.plugin,
        );
      },
      shallowCheckout() {
        fs.mkdirSync(checkout, { recursive: true });
        git(checkout, "init");
        git(checkout, "remote", "add", "origin", url);
        for (const rev of [base, adapted]) {
          git(checkout, "fetch", "--depth=1", "origin", rev);
        }
        git(checkout, "checkout", "--detach", adapted);
      },
      assertAdapted() {
        expect(fixture.overlay()).toEqual([
          {
            path: path.join(plugin, "content.txt"),
            before: "Base content.\n",
            after: "Adapted content.\n",
            host: "Codex",
            identity: "kit@personal",
          },
        ]);
        expect(git(checkout, "rev-parse", "HEAD")).toBe(adapted);
        expect(git(checkout, "merge-base", base, adapted)).toBe(base);
        expect(fs.readFileSync(path.join(plugin, "content.txt"), "utf8")).toBe(
          "Base content.\n",
        );
      },
    };

    body(fixture);
  } finally {
    removeTempDir(root);
  }
}

describe("a skill that only the adaptation has", () => {
  const skill = (name: string) =>
    `---\nname: ${name}\ndescription: Says ${name}.\ndisable-model-invocation: true\n---\n\n# ${name}\n`;

  /** Builds the package `kit`, which brings the skill `first`, with an adaptation that adds or changes `files`. */
  const build = (
    f: Fixture,
    files: Readonly<Record<string, string | Uint8Array | null>>,
    modes: Package["modes"],
    {
      first = skill("first"),
      listed = ["./skills/first"],
    }: { first?: string; listed?: string | ReadonlyArray<string> } = {},
  ) => {
    const source = path.join(f.root, "packages", "kit");
    const write = (root: string, file: string, text: string | Uint8Array) => {
      fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
      fs.writeFileSync(path.join(root, file), text);
    };
    write(source, "skills/first/SKILL.md", first);
    write(
      source,
      ".codex-plugin/plugin.json",
      JSON.stringify({
        name: "kit",
        version: "1.0.0",
        skills: listed,
      }),
    );
    write(f.upstream, "skills/first/SKILL.md", first);
    write(f.upstream, ".gitignore", ".DS_Store\n");
    const base = f.commit("The package's own text.\n");
    for (const [file, text] of Object.entries(files)) {
      if (text === null) fs.rmSync(path.join(f.upstream, file));
      else write(f.upstream, file, text);
    }
    git(f.upstream, "add", "-A");
    git(f.upstream, "commit", "-m", "adapt");
    const adapted = git(f.upstream, "rev-parse", "HEAD");
    const { codex } = f.pkg;
    if (codex === null || codex.adaptation === null) {
      throw new Error("expected codex adaptation");
    }
    const pkg: Package = {
      ...f.pkg,
      modes,
      source: EntrySource.LocalSource({
        path: "packages/kit",
        digest: f.roots.treeDigestSync(source),
        variants: {},
      }),
      codex: { ...codex, adaptation: { ...codex.adaptation, base, adapted } },
    };
    const builder = new PackageBuilder(
      { ...f.setup, packages: { kit: pkg } },
      f.roots,
      path.join(f.root, "out"),
      f.sources,
    );
    const built = builder.codex(pkg, false);
    return {
      built,
      effective: builder.effective(pkg, built),
      again: () => builder.codex(pkg, false),
    };
  };
  const added = { "skills/second/SKILL.md": skill("second") };

  test("is built beside the others, and agents can start it when the package says so", () => {
    withFixture((f) => {
      const { built, effective } = build(f, added, {
        first: "explicit",
        second: "on",
      });
      for (const root of [built.root, effective]) {
        const text = (name: string) =>
          fs.readFileSync(path.join(root, "skills", name, "SKILL.md"), "utf8");
        expect(text("second")).toContain("# second");
        expect(text("second")).not.toContain("disable-model-invocation: true");
        expect(text("first")).toContain("disable-model-invocation: true");
      }
      expect(built.version).toContain("composed.");
      const json = (file: string): unknown =>
        JSON.parse(fs.readFileSync(path.join(built.root, file), "utf8"));
      expect(json(".codex-plugin/plugin.json")).toMatchObject({
        version: built.version,
        skills: ["./skills/first", "./skills/second"],
      });
      expect(json(".dotfiles-composition.json")).toHaveProperty([
        "imports",
        "second",
        "files",
        "SKILL.md",
      ]);
    });
  });

  test("keeps its own setting when the package doesn't name it, as a skill of upstream does", () => {
    withFixture((f) => {
      const { effective } = build(f, added, { first: "on" });
      expect(
        fs.readFileSync(
          path.join(effective, "skills", "second", "SKILL.md"),
          "utf8",
        ),
      ).toContain("disable-model-invocation: true");
    });
  });

  test("is built from the commit, whatever else lies in the checkout", () => {
    withFixture((f) => {
      const { built, again } = build(f, added, { first: "on", second: "on" });
      const checkout = path.join(f.root, "out", "harness-adaptations", "kit");
      const folder = [
        checkout,
        path.join(f.roots.engine, "harness-adaptations", "kit"),
      ]
        .map((place) => path.join(place, "skills", "second"))
        .find((place) => fs.existsSync(place));
      expect(folder).toBeDefined();
      fs.writeFileSync(path.join(folder ?? "", ".DS_Store"), "local");
      const second = again();
      expect(second.version).toBe(built.version);
      expect(
        fs.existsSync(path.join(second.root, "skills", "second", ".DS_Store")),
      ).toBe(false);
    });
  });

  test("keeps a file that isn't text as it is", () => {
    withFixture((f) => {
      const image = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0xff, 0x00, 0xfe]);
      const { built, effective } = build(
        f,
        { ...added, "skills/second/assets/dot.png": image },
        { first: "on", second: "on" },
      );
      for (const root of [built.root, effective]) {
        const copy = path.join(root, "skills", "second", "assets", "dot.png");
        expect(new Uint8Array(fs.readFileSync(copy))).toEqual(image);
      }
    });
  });

  test("leaves edits of a skill that gives no name as they were", () => {
    withFixture((f) => {
      const text = "---\ndescription: Says first.\n---\n\n# First\n";
      const edited = text.replace("# First", "# First, edited");
      const { effective } = build(
        f,
        { "skills/first/SKILL.md": edited },
        {},
        { first: text },
      );
      expect(
        fs.readFileSync(
          path.join(effective, "skills", "first", "SKILL.md"),
          "utf8",
        ),
      ).toBe(edited);
    });
  });

  test.each([
    ["one folder", "./skills/first", ["./skills/first", "./skills/second"]],
    ["the folder of all skills", "./skills/", "./skills/"],
    ["nothing", [], []],
  ])("is found when the manifest names %s", (_, listed, expected) => {
    withFixture((f) => {
      const { built } = build(
        f,
        added,
        { first: "on", second: "on" },
        { listed },
      );
      expect(
        JSON.parse(
          fs.readFileSync(
            path.join(built.root, ".codex-plugin", "plugin.json"),
            "utf8",
          ),
        ),
      ).toMatchObject({ skills: expected });
    });
  });

  test("is refused when the package brings a skill of that name by now", () => {
    withFixture((f) => {
      const own = path.join(f.root, "packages", "kit", "skills", "second");
      fs.mkdirSync(own, { recursive: true });
      fs.writeFileSync(path.join(own, "SKILL.md"), skill("second"));
      expect(() => build(f, added, { first: "on", second: "on" })).toThrow(
        /would replace existing content: second/u,
      );
    });
  });

  test.each([
    ["under another name", { "skills/second/SKILL.md": skill("other") }],
    ["outside skills/", { "more/second/SKILL.md": skill("second") }],
    [
      "outside skills/ and without a name",
      { "more/second/SKILL.md": "---\ndescription: Says second.\n---\n" },
    ],
    ["in place of one that upstream has", { "skills/first/SKILL.md": null }],
  ])("is refused %s", (_, files) => {
    withFixture((f) => {
      expect(() => build(f, files, { first: "on", second: "on" })).toThrow(
        /may not remove or rename a skill/u,
      );
    });
  });
});

function snapshotFiles(
  root: string,
): Record<string, { readonly bytes: string; readonly mtimeMs: number }> {
  const out: Record<
    string,
    { readonly bytes: string; readonly mtimeMs: number }
  > = {};
  const walk = (dir: string) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full);
      } else if (entry.isFile()) {
        const rel = path.relative(root, full).split(path.sep).join("/");
        out[rel] = {
          bytes: fs.readFileSync(full).toString("base64"),
          mtimeMs: fs.statSync(full).mtimeMs,
        };
      }
    }
  };
  walk(root);
  return out;
}

describe("AdaptationAncestryTest", () => {
  test("effective tree needs the harness link where a skill uses Cursor names", () => {
    withFixture((f) => {
      const skill = path.join(f.plugin, "skills", "kit", "SKILL.md");
      fs.mkdirSync(path.dirname(skill), { recursive: true });
      fs.writeFileSync(
        skill,
        "---\nname: kit\n---\n# Kit\n\nSpawn a `Task` subagent.\n",
        "utf8",
      );
      const codex = f.pkg.codex;
      if (codex === null || codex.adaptation === null) {
        throw new Error("expected codex adaptation");
      }
      const pkg: Package = {
        ...f.pkg,
        codex: {
          ...codex,
          adaptation: {
            ...codex.adaptation,
            harness: "skills/kit/references/harnesses.md",
          },
        },
      };
      const builder = new PackageBuilder(
        f.setup,
        f.roots,
        f.roots.engine,
        f.sources,
      );
      const built: BuiltTree = {
        name: "kit",
        root: f.plugin,
        version: "1.0.0",
        digest: "sha256:" + "0".repeat(64),
        pristine: null,
      };
      expect(() => builder.effective(pkg, built)).toThrow(
        /kit use Cursor names without linking skills\/kit\/references\/harnesses\.md/,
      );
      fs.writeFileSync(
        skill,
        "---\nname: kit\n---\n# Kit\n\nSpawn a `Task` subagent per [harnesses.md](references/harnesses.md).\n",
        "utf8",
      );
      expect(
        fs.readFileSync(
          path.join(builder.effective(pkg, built), "content.txt"),
          "utf8",
        ),
      ).toBe("Adapted content.\n");
    });
  });

  test("cold cache acquires ancestry of exact pins", () => {
    withFixture((f) => {
      f.assertAdapted();
    });
  });

  test("checkout does not copy temporary source pack files", () => {
    withFixture((f) => {
      const cache = f.sources.repository(f.url, f.adapted, true);
      const tempPack = path.join(
        cache,
        "objects",
        "pack",
        "tmp_pack_in_progress",
      );
      fs.mkdirSync(path.dirname(tempPack), { recursive: true });
      fs.writeFileSync(tempPack, "An unrelated pack being written.", "utf8");
      f.assertAdapted();
      expect(
        fs.existsSync(
          path.join(
            f.checkout,
            ".git",
            "objects",
            "pack",
            "tmp_pack_in_progress",
          ),
        ),
      ).toBe(false);
      expect(fs.readFileSync(tempPack, "utf8")).toBe(
        "An unrelated pack being written.",
      );
    });
  });

  test("disconnected shallow seed is read-only", () => {
    withFixture((f) => {
      const seed = path.join(f.root, "seed");
      fs.mkdirSync(seed, { recursive: true });
      git(seed, "init", "--bare");
      git(seed, "remote", "add", "origin", f.url);
      for (const rev of [f.base, f.adapted]) {
        git(
          seed,
          "-c",
          "maintenance.auto=false",
          "-c",
          "gc.auto=0",
          "fetch",
          "--depth=1",
          "origin",
          rev,
        );
      }
      const before = snapshotFiles(seed);
      f.sources = new SourceCache(path.join(f.root, "sources"), [seed]);
      f.assertAdapted();
      expect(snapshotFiles(seed)).toEqual(before);
      expect(git(seed, "rev-parse", "--is-shallow-repository")).toBe("true");
    });
  });

  test("retry repairs existing shallow cache and incomplete checkout", () => {
    withFixture((f) => {
      f.sources.repository(f.url, f.base);
      f.sources.checkout(f.url, f.adapted, f.checkout);
      expect(git(f.checkout, "rev-parse", "--is-shallow-repository")).toBe(
        "false",
      );
      expect(gitFails(f.checkout, "merge-base", f.base, f.adapted)).toBe(true);
      f.assertAdapted();
      expect(git(f.checkout, "rev-parse", "--is-shallow-repository")).toBe(
        "false",
      );
      f.assertAdapted();
    });
  });

  test("retry repairs existing shallow cache and checkout", () => {
    withFixture((f) => {
      f.sources.repository(f.url, f.base);
      f.sources.repository(f.url, f.adapted);
      f.shallowCheckout();
      f.assertAdapted();
      expect(git(f.checkout, "rev-parse", "--is-shallow-repository")).toBe(
        "false",
      );
    });
  });

  test("retry repairs an incomplete nonshallow source cache", () => {
    withFixture((f) => {
      const cache = f.sources.repository(f.url, f.base);
      f.sources.checkout(f.url, f.adapted, f.checkout);
      fs.renameSync(cache, path.join(f.root, "old-cache"));
      git(f.root, "clone", "--bare", f.checkout, cache);
      git(cache, "remote", "set-url", "origin", f.url);
      expect(git(cache, "rev-parse", "--is-shallow-repository")).toBe("false");
      expect(gitFails(cache, "rev-list", "--count", f.adapted)).toBe(true);
      f.assertAdapted();
      expect(git(cache, "rev-list", "--count", f.adapted)).toBe("3");
    });
  });

  test("existing shallow checkout refreshes from a complete seed", () => {
    withFixture((f) => {
      f.shallowCheckout();
      git(f.upstream, "remote", "add", "origin", f.url);
      f.sources = new SourceCache(path.join(f.root, "sources"), [f.upstream]);
      f.assertAdapted();
      expect(git(f.checkout, "rev-parse", "--is-shallow-repository")).toBe(
        "false",
      );
    });
  });

  test("a cache and a seed keep their origin where Git's settings send its fetches elsewhere", () => {
    withFixture((f) => {
      const rewrite = (repository: string) =>
        git(repository, "config", "url.https://host.test/.insteadOf", "file:");
      const folder = path.join(f.root, "sources");
      const cache = new SourceCache(folder).repository(f.url, f.base);
      rewrite(cache);
      expect(new SourceCache(folder).repository(f.url, f.base)).toBe(cache);
      const seed = path.join(f.root, "seed");
      git(f.root, "clone", "--bare", f.url, seed);
      rewrite(seed);
      expect(new SourceCache(folder, [seed]).repository(f.url, f.base)).toBe(
        seed,
      );
    });
  });

  test("nonancestor base is rejected before planning overlay", () => {
    withFixture((f) => {
      git(f.upstream, "checkout", "--orphan", "unrelated");
      const unrelated = f.commit("Unrelated content.\n");
      const codex = f.pkg.codex;
      if (codex === null || codex.adaptation === null) {
        throw new Error("expected codex adaptation");
      }
      f.pkg = {
        ...f.pkg,
        codex: {
          ...codex,
          adaptation: { ...codex.adaptation, base: unrelated },
        },
      };
      expect(() => f.overlay()).toThrow(BuildError);
      expect(() => f.overlay()).toThrow(/base.*ancestor/i);
      expect(fs.readFileSync(path.join(f.plugin, "content.txt"), "utf8")).toBe(
        "Base content.\n",
      );
    });
  });

  test("divergent base is rejected even with an older merge-base", () => {
    withFixture((f) => {
      git(f.upstream, "checkout", "-b", "divergent", f.base);
      const divergent = f.commit("Divergent content.\n");
      expect(git(f.upstream, "merge-base", divergent, f.adapted)).toBe(f.base);
      const codex = f.pkg.codex;
      if (codex === null || codex.adaptation === null) {
        throw new Error("expected codex adaptation");
      }
      f.pkg = {
        ...f.pkg,
        codex: {
          ...codex,
          adaptation: { ...codex.adaptation, base: divergent },
        },
      };
      expect(() => f.overlay()).toThrow(BuildError);
      expect(() => f.overlay()).toThrow(/base.*ancestor/i);
      expect(fs.readFileSync(path.join(f.plugin, "content.txt"), "utf8")).toBe(
        "Base content.\n",
      );
    });
  });

  test("dirty shallow checkout is retained", () => {
    withFixture((f) => {
      f.shallowCheckout();
      fs.writeFileSync(
        path.join(f.checkout, "content.txt"),
        "Local tracked edit.\n",
        "utf8",
      );
      fs.writeFileSync(
        path.join(f.checkout, "untracked.txt"),
        "Local untracked work.\n",
        "utf8",
      );
      const shallowBefore = fs.readFileSync(
        path.join(f.checkout, ".git", "shallow"),
      );
      expect(() => f.overlay()).toThrow(/Checkout has local changes/);
      expect(
        fs.readFileSync(path.join(f.checkout, "content.txt"), "utf8"),
      ).toBe("Local tracked edit.\n");
      expect(
        fs.readFileSync(path.join(f.checkout, "untracked.txt"), "utf8"),
      ).toBe("Local untracked work.\n");
      expect(git(f.checkout, "rev-parse", "HEAD")).toBe(f.adapted);
      expect(
        fs
          .readFileSync(path.join(f.checkout, ".git", "shallow"))
          .equals(shallowBefore),
      ).toBe(true);
    });
  });

  test("checkout moves a native shallow clone between pins it lacks history for", () => {
    withFixture((f) => {
      const native = path.join(f.root, "native");
      git(f.root, "clone", "--depth", "1", f.url, native);
      const tip = git(native, "rev-parse", "HEAD");
      f.sources.checkout(f.url, f.middle, native);
      f.sources.checkout(f.url, tip, native);
      expect(git(native, "rev-parse", "HEAD")).toBe(tip);
      expect(git(native, "status", "--porcelain")).toBe("");
    });
  });

  test("ordinary pinned source still uses a shallow tree", () => {
    withFixture((f) => {
      const destination = f.sources.extractTree(
        f.url,
        f.adapted,
        path.join(f.root, "ordinary"),
      );
      expect(
        fs.readFileSync(path.join(destination, "content.txt"), "utf8"),
      ).toBe("Adapted content.\n");
      const cache = f.sources.repository(f.url, f.adapted);
      expect(git(cache, "rev-parse", "--is-shallow-repository")).toBe("true");
      expect(gitFails(cache, "cat-file", "-e", `${f.middle}^{commit}`)).toBe(
        true,
      );
    });
  });
});
