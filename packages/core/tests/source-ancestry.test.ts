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
  Install,
  PackageBuilder,
  SourceCache,
  SourceUnreadError,
} from "../src/index.ts";
import { unlessUnread } from "../src/recipe-builder.ts";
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

  test("a commit that can't be fetched holds back no other commit of its repository", () => {
    withFixture((f) => {
      const missing = unlessUnread(() =>
        f.sources.repository(f.url, "0".repeat(40)),
      );
      expect(missing).toBeInstanceOf(SourceUnreadError);
      const cache = f.sources.repository(f.url, f.base);
      expect(git(cache, "cat-file", "-t", f.base)).toBe("commit");
    });
  });

  test("a failed fetch names its address without what signs in there", () => {
    withFixture((f) => {
      const unread = unlessUnread(() =>
        f.sources.repository(
          // Git knows no such way to fetch, so it fails at once and asks no server.
          "nowhere://me:made-up@far.test/far.git?key=made-up#made-up",
          f.base,
        ),
      );
      if (!(unread instanceof SourceUnreadError)) throw new Error("fetched");
      expect(unread.url).toBe("nowhere://far.test/far.git");
      expect(unread.message).not.toContain("me:made-up");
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
