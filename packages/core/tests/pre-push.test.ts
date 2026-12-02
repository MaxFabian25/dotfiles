// Port of tests/test_pre_push.py: verifies .githooks/pre-push end to end via real git pushes
// (Bun leaks check across canonical and linked worktrees, branches, tags, and fail-closed checks).
import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

setDefaultTimeout(60_000);

const REPO_ROOT = path.resolve(import.meta.dir, "../../..");
const DENYLIST = path.join("config", "privacy", "public-denylist.txt");

const GIT_ENV: Readonly<Record<string, string | undefined>> = {
  ...process.env,
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_CONFIG_GLOBAL: process.platform === "win32" ? "NUL" : "/dev/null",
  GIT_TERMINAL_PROMPT: "0",
};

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
    this.folder = fs.realpathSync(
      fs.mkdtempSync(path.join(os.tmpdir(), "dotfiles-pre-push-")),
    );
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
    if (process.platform !== "win32") {
      fs.chmodSync(path.join(hooksDest, "pre-push"), 0o755);
    }
    fs.writeFileSync(
      path.join(this.publicRoot, ".gitignore"),
      "node_modules/\npackages/\npackage.json\n",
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
    return { exitCode: proc.exitCode, stdout, stderr };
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
    fs.rmSync(this.folder, { recursive: true, force: true });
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
});
