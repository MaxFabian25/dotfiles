// Port of tests/test_pre_push.py: verifies .githooks/pre-push end to end via real git pushes
// (Bun leaks check across canonical and linked worktrees, branches, tags, and fail-closed checks).
import { afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import {
  isolatedGitEnv,
  makeTempDir,
  removeTempDir,
  setModeIfPosix,
} from "@dotfiles/platform/testing";

const REPO_ROOT = path.resolve(import.meta.dir, "../../..");
const DENYLIST = path.join("config", "privacy", "public-denylist.txt");

const GIT_ENV = isolatedGitEnv();

function linkDir(link: string, target: string): void {
  fs.symlinkSync(
    target,
    link,
    process.platform === "win32" ? "junction" : "dir",
  );
}

function unlinkDirLink(link: string): void {
  try {
    fs.lstatSync(link);
  } catch {
    return;
  }
  fs.unlinkSync(link);
}

interface GitResult {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
}

class PrePushFixture {
  readonly folder: string;
  readonly publicRoot: string;
  readonly privateRoot: string;
  readonly denylist: string;
  readonly remote: string;
  private readonly links: Array<string> = [];

  constructor() {
    this.folder = makeTempDir("dotfiles-pre-push-");
    this.publicRoot = path.join(this.folder, "dotfiles");
    fs.mkdirSync(this.publicRoot);
    this.privateRoot = path.join(this.folder, "dotfiles-private");
    this.denylist = path.join(this.privateRoot, DENYLIST);
    fs.mkdirSync(path.dirname(this.denylist), { recursive: true });
    fs.writeFileSync(this.denylist, "secret-host\n", "utf8");

    fs.copyFileSync(
      path.join(REPO_ROOT, "package.json"),
      path.join(this.publicRoot, "package.json"),
    );
    for (const name of ["packages", "node_modules"] as const) {
      const link = path.join(this.publicRoot, name);
      linkDir(link, path.join(REPO_ROOT, name));
      this.links.push(link);
    }
    const hooksDest = path.join(this.publicRoot, ".githooks");
    fs.cpSync(path.join(REPO_ROOT, ".githooks"), hooksDest, {
      recursive: true,
    });
    setModeIfPosix(path.join(hooksDest, "pre-push"), 0o755);
    fs.writeFileSync(
      path.join(this.publicRoot, ".gitignore"),
      "/node_modules/\n/packages/\n/scripts/\n/package.json\n",
      "utf8",
    );

    this.git(["init", "-q", "-b", "main"]);
    this.git(["config", "user.name", "Test"]);
    this.git(["config", "user.email", "test@example.invalid"]);
    this.git(["config", "core.hooksPath", hooksDest]);
    this.commit(this.publicRoot, "Initial clean files");
    this.remote = path.join(this.folder, "remote.git");
    this.git(["init", "-q", "--bare", this.remote]);
    this.git(["remote", "add", "origin", this.remote]);
  }

  git(
    args: ReadonlyArray<string>,
    options?: {
      readonly cwd?: string;
      readonly check?: boolean;
    },
  ): GitResult {
    const cwd = options?.cwd ?? this.publicRoot;
    const check = options?.check ?? true;
    const proc = Bun.spawnSync(["git", "-C", cwd, ...args], {
      env: GIT_ENV,
      stdout: "pipe",
      stderr: "pipe",
    });
    const stdout = new TextDecoder().decode(proc.stdout);
    const stderr = new TextDecoder().decode(proc.stderr);
    if (check && proc.exitCode !== 0) {
      throw new Error(
        `git ${args.join(" ")} failed (${proc.exitCode}):\n${stdout}${stderr}`,
      );
    }
    return { exitCode: proc.exitCode ?? 1, stdout, stderr };
  }

  commit(root: string, message: string): string {
    this.git(["add", "-A"], { cwd: root });
    this.git(["commit", "-qm", message, "--allow-empty"], { cwd: root });
    return this.git(["rev-parse", "HEAD"], { cwd: root }).stdout.trim();
  }

  linked(): string {
    const root = path.join(this.folder, "tasks", "topic");
    this.git(["worktree", "add", "-qb", "topic", root]);
    const decoy = path.join(path.dirname(root), "dotfiles-private", DENYLIST);
    fs.mkdirSync(path.dirname(decoy), { recursive: true });
    fs.writeFileSync(decoy, "a-different-private-string\n", "utf8");
    return root;
  }

  assertRejected(done: GitResult, reason: string): void {
    const output = done.stdout + done.stderr;
    expect(done.exitCode).not.toBe(0);
    expect(output).toContain(reason);
    expect(output).not.toContain("secret-host");
    expect(
      this.git(["for-each-ref", "--format=%(refname)"], {
        cwd: this.remote,
      }).stdout,
    ).toBe("");
  }

  dispose(): void {
    for (const link of this.links) {
      unlinkDirLink(link);
    }
    removeTempDir(this.folder);
  }
}

const fixtures: Array<PrePushFixture> = [];

function createFixture(): PrePushFixture {
  const f = new PrePushFixture();
  fixtures.push(f);
  return f;
}

afterEach(() => {
  for (const f of fixtures.splice(0)) {
    f.dispose();
  }
});

describe(".githooks/pre-push", () => {
  test("clean pushes from canonical and linked worktrees reach the remote", () => {
    const f = createFixture();
    f.git(["push", "-q", "origin", "main"]);
    const linked = f.linked();
    fs.writeFileSync(path.join(linked, "notes.md"), "A clean change\n", "utf8");
    const head = f.commit(linked, "Clean topic");
    f.git(["push", "-q", "origin", "HEAD"], { cwd: linked });
    expect(
      f.git(["rev-parse", "refs/heads/topic"], { cwd: f.remote }).stdout.trim(),
    ).toBe(head);
  });

  test("a linked worktree push rejects a private string removed in a later commit", () => {
    const f = createFixture();
    const linked = f.linked();
    fs.writeFileSync(path.join(linked, "notes.md"), "secret-host\n", "utf8");
    const leaked = f.commit(linked, "Add notes");
    fs.writeFileSync(path.join(linked, "notes.md"), "Cleaned notes\n", "utf8");
    f.commit(linked, "Remove the private string");
    const done = f.git(["push", "-q", "origin", "HEAD"], {
      cwd: linked,
      check: false,
    });
    f.assertRejected(done, `commit ${leaked.slice(0, 12)}: notes.md:1`);
  });

  test("a push of another branch checks its tip", () => {
    const f = createFixture();
    f.git(["checkout", "-qb", "other"]);
    fs.writeFileSync(
      path.join(f.publicRoot, "notes.md"),
      "secret-host\n",
      "utf8",
    );
    const leaked = f.commit(f.publicRoot, "Add notes");
    f.git(["checkout", "-q", "main"]);
    const done = f.git(["push", "-q", "origin", "other"], { check: false });
    f.assertRejected(done, `commit ${leaked.slice(0, 12)}: notes.md:1`);
  });

  test("an untrusted remote ref does not exempt a pushed commit", () => {
    const f = createFixture();
    fs.writeFileSync(
      path.join(f.publicRoot, "notes.md"),
      "secret-host\n",
      "utf8",
    );
    const leaked = f.commit(f.publicRoot, "Add notes");
    f.git(["update-ref", "refs/remotes/untrusted/already-held", leaked]);
    fs.writeFileSync(
      path.join(f.publicRoot, "notes.md"),
      "Cleaned notes\n",
      "utf8",
    );
    f.commit(f.publicRoot, "Remove the private string");
    const done = f.git(["push", "-q", "origin", "main"], { check: false });
    f.assertRejected(done, `commit ${leaked.slice(0, 12)}: notes.md:1`);
  });

  test("an annotated tag's own message is checked", () => {
    const f = createFixture();
    f.git(["tag", "-a", "release", "-m", "Reach secret-host"]);
    const done = f.git(["push", "-q", "origin", "release"], { check: false });
    f.assertRejected(done, "its tag message");
  });

  test("tags pointing to blobs and trees are checked", () => {
    const f = createFixture();
    const notesPath = path.join(f.publicRoot, "notes.md");
    fs.writeFileSync(notesPath, "secret-host\n", "utf8");
    const blob = f.git(["hash-object", "-w", notesPath]).stdout.trim();
    f.git(["add", "notes.md"]);
    const tree = f.git(["write-tree"]).stdout.trim();
    for (const [name, objectId, reason] of [
      ["blob", blob, "its content"],
      ["tree", tree, "notes.md:1"],
    ] as const) {
      f.git(["tag", "-a", name, "-m", "Clean tag message", objectId]);
      const done = f.git(["push", "-q", "origin", name], { check: false });
      f.assertRejected(done, reason);
    }
  });

  test("clean tags pointing to blobs and trees reach the remote", () => {
    const f = createFixture();
    const notesPath = path.join(f.publicRoot, "notes.md");
    fs.writeFileSync(notesPath, "Clean notes\n", "utf8");
    const blob = f.git(["hash-object", "-w", notesPath]).stdout.trim();
    f.git(["add", "notes.md"]);
    const tree = f.git(["write-tree"]).stdout.trim();
    for (const [name, objectId] of [
      ["blob", blob],
      ["tree", tree],
    ] as const) {
      f.git(["tag", name, objectId]);
    }
    f.git(["push", "-q", "origin", "--tags"]);
    for (const [name, objectId] of [
      ["blob", blob],
      ["tree", tree],
    ] as const) {
      expect(
        f
          .git(["rev-parse", `refs/tags/${name}`], { cwd: f.remote })
          .stdout.trim(),
      ).toBe(objectId);
    }
  });

  test("all refs in one push are checked before any reaches the remote", () => {
    const f = createFixture();
    f.git(["checkout", "-qb", "other"]);
    const leaked = f.commit(f.publicRoot, "Reach secret-host");
    f.git(["checkout", "-q", "main"]);
    const done = f.git(["push", "-q", "origin", "main", "other"], {
      check: false,
    });
    f.assertRejected(done, `commit ${leaked.slice(0, 12)}: its message`);
  });

  test("a clean push ignores uncommitted files that it does not send", () => {
    const f = createFixture();
    fs.writeFileSync(
      path.join(f.publicRoot, "private-scratch.md"),
      "secret-host\n",
      "utf8",
    );
    f.git(["push", "-q", "origin", "main"]);
    expect(
      f.git(["rev-parse", "refs/heads/main"], { cwd: f.remote }).stdout,
    ).toBe(f.git(["rev-parse", "HEAD"]).stdout);
  });

  test("a new branch does not rescan history already published at its destination", () => {
    const f = createFixture();
    fs.writeFileSync(
      path.join(f.publicRoot, "notes.md"),
      "secret-host\n",
      "utf8",
    );
    f.commit(f.publicRoot, "An already published fixture");
    fs.writeFileSync(
      path.join(f.publicRoot, "notes.md"),
      "Cleaned notes\n",
      "utf8",
    );
    f.commit(f.publicRoot, "Remove the private string");
    f.git(["push", "-q", "--no-verify", "origin", "main"]);
    f.git(["update-ref", "-d", "refs/remotes/origin/main"]);
    const linked = f.linked();
    fs.writeFileSync(path.join(linked, "more.md"), "A clean change\n", "utf8");
    const head = f.commit(linked, "Clean topic");
    f.git(["push", "-q", "origin", "HEAD"], { cwd: linked });
    expect(
      f.git(["rev-parse", "refs/heads/topic"], { cwd: f.remote }).stdout.trim(),
    ).toBe(head);
  });

  test("missing private input fails closed", () => {
    const f = createFixture();
    fs.unlinkSync(f.denylist);
    const done = f.git(["push", "-q", "origin", "main"], { check: false });
    f.assertRejected(done, "Leak check stopped:");
  });

  test("missing runtime fails closed", () => {
    const f = createFixture();
    unlinkDirLink(path.join(f.publicRoot, "node_modules"));
    const done = f.git(["push", "-q", "origin", "main"], { check: false });
    f.assertRejected(done, "bun install --frozen-lockfile");
  });

  test("deleting a ref can remove already published private history", () => {
    const f = createFixture();
    f.git(["push", "-q", "origin", "main"]);
    fs.unlinkSync(f.denylist);
    f.git(["push", "-q", "origin", ":main"]);
    expect(
      f.git(["for-each-ref", "--format=%(refname)"], { cwd: f.remote }).stdout,
    ).toBe("");
  });

  const writeRefresh = (root: string, says: string, exitCode: number) => {
    fs.mkdirSync(path.join(root, "scripts"), { recursive: true });
    fs.writeFileSync(
      path.join(root, "scripts", "refresh.ts"),
      `console.error("${says}");\nprocess.exitCode = ${exitCode};\n`,
      "utf8",
    );
  };

  test("the refresh check runs the pushing worktree's own code when that worktree has its packages", () => {
    const f = createFixture();
    const linked = f.linked();
    fs.mkdirSync(path.join(linked, "setup"));
    const packages = path.join(linked, "node_modules");
    unlinkDirLink(packages);
    fs.mkdirSync(packages);
    const push = () =>
      f.git(["push", "-q", "origin", "HEAD:refs/heads/topic"], {
        cwd: linked,
        check: false,
      });

    writeRefresh(f.publicRoot, "installed code", 0);
    writeRefresh(linked, "own code", 1);
    f.assertRejected(push(), "own code");

    // Without its packages the worktree's code can't start.
    fs.rmdirSync(packages);
    writeRefresh(f.publicRoot, "installed code", 1);
    writeRefresh(linked, "own code", 0);
    f.assertRejected(push(), "installed code");

    fs.mkdirSync(packages);
    const done = push();
    expect(done.exitCode, done.stderr).toBe(0);
    expect(done.stderr).toContain("own code");
    expect(done.stderr).not.toContain("installed code");
  });

  test("the refresh check runs the worktree's code only when the push sends exactly its checked-out commit", () => {
    const f = createFixture();
    const linked = f.linked();
    fs.mkdirSync(path.join(linked, "setup"));
    fs.mkdirSync(path.join(linked, "node_modules"), { recursive: true });
    f.git(["push", "-q", "origin", "main:refs/heads/old"]);
    f.git(["branch", "other"]);
    writeRefresh(f.publicRoot, "installed code", 0);
    writeRefresh(linked, "own code", 0);
    f.git(["add", "-f", "scripts/refresh.ts"], { cwd: linked });
    f.commit(linked, "Topic");
    f.git(["tag", "-a", "v1", "-m", "Clean tag"], { cwd: linked });
    f.git(["tag", "file", "HEAD:.gitignore"], { cwd: linked });
    const codeFor = (...refs: ReadonlyArray<string>) => {
      const done = f.git(["push", "-q", "origin", ...refs], { cwd: linked });
      return done.stderr
        .split(/\r?\n/u)
        .filter((line) => line.endsWith(" code"));
    };

    expect(codeFor("other")).toEqual(["installed code"]);
    expect(codeFor("topic", "main")).toEqual(["installed code"]);
    expect(codeFor("topic:refs/heads/a", "file")).toEqual(["installed code"]);
    expect(codeFor("topic:refs/heads/b", "v1", ":refs/heads/old")).toEqual([
      "own code",
    ]);
    expect(codeFor(":refs/heads/a")).toEqual(["installed code"]);

    writeRefresh(linked, "edited code", 0);
    expect(codeFor("topic:refs/heads/c")).toEqual(["installed code"]);
  });

  test("the leak check runs the installed code, also when a worktree has its own", () => {
    const f = createFixture();
    const linked = f.linked();
    const cli = path.join(linked, "packages", "cli", "src", "index.ts");
    unlinkDirLink(path.join(linked, "packages"));
    fs.mkdirSync(path.dirname(cli), { recursive: true });
    fs.writeFileSync(cli, "process.exitCode = 0;\n", "utf8");
    fs.writeFileSync(path.join(linked, "notes.md"), "secret-host\n", "utf8");
    const leaked = f.commit(linked, "Add notes");
    const done = f.git(["push", "-q", "origin", "HEAD"], {
      cwd: linked,
      check: false,
    });
    f.assertRejected(done, `commit ${leaked.slice(0, 12)}: notes.md:1`);
  });

  test("refresh check passes in a linked worktree without node_modules and ignores live private setup, while rejecting stale bundles and stale locks", () => {
    const f = createFixture();
    // Install scripts/ and tsconfig.json in the canonical checkout so pre-push invokes its refresh branch.
    fs.copyFileSync(
      path.join(REPO_ROOT, "tsconfig.json"),
      path.join(f.publicRoot, "tsconfig.json"),
    );
    const scriptsDest = path.join(f.publicRoot, "scripts");
    fs.mkdirSync(scriptsDest, { recursive: true });
    for (const script of ["refresh.ts", "build-skills.ts"] as const) {
      fs.copyFileSync(
        path.join(REPO_ROOT, "scripts", script),
        path.join(scriptsDest, script),
      );
    }

    // Plant a private setup beside the canonical checkout whose own skill has no files;
    // public pre-push must pass --public-only and ignore it.
    const stalePrivSetup = path.join(f.privateRoot, "setup");
    fs.mkdirSync(path.join(stalePrivSetup, "skills"), { recursive: true });
    fs.writeFileSync(
      path.join(stalePrivSetup, "setup.toml"),
      "schema = 1\npublic = false\n",
      "utf8",
    );
    fs.writeFileSync(
      path.join(stalePrivSetup, "skills", "priv-only.toml"),
      [
        "public = false",
        'note = "private"',
        "",
        "[source]",
        'local = "skills/priv-only"',
        "",
        "[place]",
        "agents = true",
        "",
      ].join("\n"),
      "utf8",
    );
    fs.writeFileSync(path.join(stalePrivSetup, "lock.toml"), "", "utf8");

    // Work in a linked worktree that has NO local node_modules (remove the fixture's committed symlinks in this branch).
    const linked = f.linked();
    f.git(["rm", "-qf", "--ignore-unmatch", "node_modules", "packages"], {
      cwd: linked,
    });
    expect(fs.existsSync(path.join(linked, "node_modules"))).toBe(false);

    // Add a minimal owned skill + a bundled skill importing "effect" (which requires the REPO_ROOT node_modules fallback).
    fs.mkdirSync(path.join(linked, "setup", "skills"), { recursive: true });
    fs.mkdirSync(path.join(linked, "skills", "demo-skill"), {
      recursive: true,
    });
    fs.mkdirSync(
      path.join(
        linked,
        "packages",
        "skills",
        "src",
        "planted-error-checks",
        "scripts",
      ),
      { recursive: true },
    );
    fs.mkdirSync(
      path.join(linked, "skills", "planted-error-checks", "scripts"),
      { recursive: true },
    );
    const theirUrl = "https://github.com/example/theirs.git";
    fs.writeFileSync(
      path.join(linked, "setup", "setup.toml"),
      `schema = 1\npublic = true\npublic_repositories = ["${theirUrl}"]\n`,
      "utf8",
    );
    fs.mkdirSync(path.join(linked, "setup", "repos"));
    fs.writeFileSync(
      path.join(linked, "setup", "repos", "theirs.toml"),
      `public = true\nurl = "${theirUrl}"\ncommit = "${"1".repeat(40)}"\n`,
      "utf8",
    );
    fs.writeFileSync(
      path.join(linked, "skills", "demo-skill", "SKILL.md"),
      "---\nname: demo-skill\ndescription: demo\n---\nBody v1.\n",
      "utf8",
    );
    fs.writeFileSync(
      path.join(linked, "setup", "skills", "demo-skill.toml"),
      [
        "public = true",
        'note = "demo"',
        "",
        "[source]",
        'local = "skills/demo-skill"',
        "",
        "[place]",
        "agents = true",
        "",
      ].join("\n"),
      "utf8",
    );
    fs.writeFileSync(path.join(linked, "setup", "lock.toml"), "", "utf8");
    fs.writeFileSync(
      path.join(
        linked,
        "packages",
        "skills",
        "src",
        "planted-error-checks",
        "scripts",
        "plant.ts",
      ),
      'import { Effect } from "effect";\nconsole.log(Effect.runSync(Effect.succeed("ok")));\n',
      "utf8",
    );

    // Run refresh against the linked worktree (using canonical node_modules via a temporary link for build-skills, then removing it).
    const tempNm = path.join(linked, "node_modules");
    linkDir(tempNm, path.join(REPO_ROOT, "node_modules"));
    try {
      const refreshed = Bun.spawnSync(
        [
          process.execPath,
          "--no-env-file",
          path.join(scriptsDest, "refresh.ts"),
          "--public",
          linked,
          "--public-only",
        ],
        { cwd: linked, stdout: "pipe", stderr: "pipe" },
      );
      expect(refreshed.exitCode, refreshed.stderr.toString()).toBe(0);
    } finally {
      unlinkDirLink(tempNm);
    }
    expect(fs.existsSync(path.join(linked, "node_modules"))).toBe(false);

    // Force-add packages/skills/src because .gitignore ignores packages/ in the test fixture.
    f.git(["add", "-f", "packages/skills/src"], { cwd: linked });
    const cleanHead = f.commit(linked, "Add clean setup and bundle");
    f.git(["push", "-q", "origin", "HEAD"], { cwd: linked });
    expect(
      f.git(["rev-parse", "refs/heads/topic"], { cwd: f.remote }).stdout.trim(),
    ).toBe(cleanHead);

    // Stale bundle commit must be rejected by pre-push.
    const bundlePath = path.join(
      linked,
      "skills",
      "planted-error-checks",
      "scripts",
      "plant.mjs",
    );
    const cleanBundle = fs.readFileSync(bundlePath, "utf8");
    fs.writeFileSync(bundlePath, `${cleanBundle}\n// stale\n`, "utf8");
    f.commit(linked, "Make bundle stale");
    const staleBundlePush = f.git(["push", "-q", "origin", "HEAD"], {
      cwd: linked,
      check: false,
    });
    expect(staleBundlePush.exitCode).not.toBe(0);
    expect(staleBundlePush.stdout + staleBundlePush.stderr).toContain(
      "run bun run refresh",
    );
    expect(staleBundlePush.stdout + staleBundlePush.stderr).toContain("bundle");

    // An annotated tag brings its commit along, so that commit is checked too.
    f.git(["tag", "-a", "stale", "-m", "Clean tag message"], { cwd: linked });
    const staleTagPush = f.git(["push", "-q", "origin", "refs/tags/stale"], {
      cwd: linked,
      check: false,
    });
    expect(staleTagPush.exitCode).not.toBe(0);
    expect(staleTagPush.stdout + staleTagPush.stderr).toContain("bundle");

    // So is each commit of a push, also behind a clean one.
    const twoRefs = f.git(
      [
        "push",
        "-q",
        "origin",
        `${cleanHead}:refs/heads/clean`,
        "HEAD:refs/heads/stale",
      ],
      { cwd: linked, check: false },
    );
    expect(twoRefs.exitCode).not.toBe(0);
    expect(twoRefs.stdout + twoRefs.stderr).toContain("bundle");

    // A tag of a file leads to no commit, so there is nothing to refresh.
    f.git(
      [
        "tag",
        "-a",
        "file",
        "-m",
        "Clean tag message",
        "HEAD:skills/demo-skill/SKILL.md",
      ],
      { cwd: linked },
    );
    f.git(["push", "-q", "origin", "refs/tags/file"], { cwd: linked });

    // Restore bundle, change an own skill, which needs no lock, and add an entry without its lock.
    fs.writeFileSync(bundlePath, cleanBundle, "utf8");
    fs.writeFileSync(
      path.join(linked, "skills", "demo-skill", "SKILL.md"),
      "---\nname: demo-skill\ndescription: demo\n---\nBody v2.\n",
      "utf8",
    );
    const unlocked = path.join(linked, "setup", "packages", "theirs.toml");
    fs.mkdirSync(path.dirname(unlocked));
    fs.writeFileSync(
      unlocked,
      'public = true\n\n[source]\nrepo = "theirs"\n\n[codex]\ninstall = [{ via = "personal", enabled = false }]\n',
      "utf8",
    );
    f.commit(linked, "Add an entry without its lock");
    const staleLockPush = f.git(["push", "-q", "origin", "HEAD"], {
      cwd: linked,
      check: false,
    });
    expect(staleLockPush.exitCode).not.toBe(0);
    expect(staleLockPush.stdout + staleLockPush.stderr).toContain(
      "lock theirs:",
    );
    expect(staleLockPush.stdout + staleLockPush.stderr).not.toContain(
      "demo-skill",
    );
    expect(staleLockPush.stdout + staleLockPush.stderr).toContain(
      "run bun run refresh",
    );

    // A branch that adds a new skill entrypoint to its own scripts/build-skills.ts
    // must be checked against the pushed commit's SKILLS manifest, not canonical main's.
    fs.rmSync(unlocked);
    fs.mkdirSync(path.join(linked, "scripts"), { recursive: true });
    const branchBuildSkills = fs
      .readFileSync(path.join(REPO_ROOT, "scripts", "build-skills.ts"), "utf8")
      .replace(
        '"planted-error-checks": ["scripts/plant.ts"],',
        '"planted-error-checks": ["scripts/plant.ts", "scripts/extra.ts"],',
      );
    expect(branchBuildSkills).toContain('"scripts/extra.ts"');
    fs.writeFileSync(
      path.join(linked, "scripts", "build-skills.ts"),
      branchBuildSkills,
      "utf8",
    );
    fs.writeFileSync(
      path.join(
        linked,
        "packages",
        "skills",
        "src",
        "planted-error-checks",
        "scripts",
        "extra.ts",
      ),
      'import { Effect } from "effect";\nconsole.log(Effect.runSync(Effect.succeed("extra")));\n',
      "utf8",
    );
    linkDir(tempNm, path.join(REPO_ROOT, "node_modules"));
    try {
      const rebuilt = Bun.spawnSync(
        [
          process.execPath,
          "--no-env-file",
          path.join(scriptsDest, "refresh.ts"),
          "--public",
          linked,
          "--public-only",
        ],
        { cwd: linked, stdout: "pipe", stderr: "pipe" },
      );
      expect(rebuilt.exitCode, rebuilt.stderr.toString()).toBe(0);
    } finally {
      unlinkDirLink(tempNm);
    }
    expect(
      fs.existsSync(
        path.join(
          linked,
          "skills",
          "planted-error-checks",
          "scripts",
          "extra.mjs",
        ),
      ),
    ).toBe(true);
    f.git(["add", "-f", "packages/skills/src", "scripts/build-skills.ts"], {
      cwd: linked,
    });
    const addedEntryHead = f.commit(linked, "Add new skill entrypoint");
    f.git(["push", "-q", "origin", "HEAD"], { cwd: linked });
    expect(
      f.git(["rev-parse", "refs/heads/topic"], { cwd: f.remote }).stdout.trim(),
    ).toBe(addedEntryHead);
  });
});
