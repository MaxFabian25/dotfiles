import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { pathToFileURL } from "node:url";
import { makeTempDir, removeTempDir } from "@dotfiles/platform/testing";

const PROGRAM = path.join(import.meta.dir, "../src/install-rehearsal.ts");

const rehearse = async (...args: ReadonlyArray<string>) => {
  const ended = Bun.spawn(
    [process.execPath, "--no-env-file", PROGRAM, ...args],
    {
      stdout: "pipe",
      stderr: "pipe",
    },
  );
  const [out, err, code] = await Promise.all([
    new Response(ended.stdout).text(),
    new Response(ended.stderr).text(),
    ended.exited,
  ]);
  return { code, said: `${out}${err}` };
};

test.each<[string, ReadonlyArray<string>, string]>([
  ["an unknown option", ["--privat", "x"], "usage: "],
  ["an option without its value", ["--public"], "usage: "],
  ["a private half without its profile", ["--private", "x"], "usage: "],
  [
    "a release that Git doesn't have",
    ["--public-base", "HEAD", "--public-head", "0".repeat(40)],
    "Install rehearsal stopped: git fetch",
  ],
])(
  "%s ends the rehearsal with 2, and never as a pass",
  async (_, args, said) => {
    const ended = await rehearse(...args);
    expect(ended.said).toContain(said);
    expect(ended.code).toBe(2);
  },
);

/**
 * What a made-up release does in place of its sync. `release.json` says which hooks it installs, whether it renews their
 * trust, which file of another program it needs, which private files it has to find, and with which status its
 * first and second install end.
 */
const SYNC = `
import * as fs from "node:fs";
import * as path from "node:path";
import { Context, Effect, Layer } from "effect";
export class SyncStep extends Context.Service()("made-up/SyncStep") {
  static bun = Layer.succeed(SyncStep, SyncStep.of({ run: (request) => Effect.sync(() => {
    const release = JSON.parse(fs.readFileSync(path.join(request.root, "release.json"), "utf8"));
    if (release.crashes) process.exit(9);
    const home = process.env.HOME;
    const codex = path.join(home, ".codex");
    const trusted = path.join(codex, "trusted.json");
    const read = (file) => fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, "utf8")) : {};
    fs.writeFileSync(path.join(codex, "hooks.json"), JSON.stringify(release.hooks));
    if (release.renews) {
      const known = read(trusted);
      for (const key of Object.keys(release.hooks)) if (key in known) known[key] = release.hooks[key];
      fs.writeFileSync(trusted, JSON.stringify(known));
    }
    const runs = path.join(home, "runs-" + release.name);
    fs.appendFileSync(runs, "x");
    const missing = Object.entries(release.hooks).some(([key, hash]) => read(trusted)[key] !== hash);
    const lacks = release.needs && !fs.existsSync(path.join(home, release.needs));
    const setup = path.join(request.privateRoot, "setup");
    const found = [...new Bun.Glob("**").scanSync(setup)].map((name) => [name, fs.readFileSync(path.join(setup, name), "utf8")]);
    const other = release.private && !Bun.deepEquals(Object.fromEntries(found), release.private);
    if (other) console.log("private files: " + JSON.stringify(found));
    const status = missing ? 2 : other || lacks ? 1
      :release.ends[Math.min(fs.statSync(runs).size, release.ends.length) - 1];
    return { status, report: { summary: "summary of " + release.name } };
  }) }));
}
`;

/** Codex's app server, as far as a rehearsal asks it. */
const CODEX = `#!${process.execPath}
import * as fs from "node:fs";
import * as path from "node:path";
const file = (name) => path.join(process.env.CODEX_HOME, name);
const read = (name) => fs.existsSync(file(name)) ? JSON.parse(fs.readFileSync(file(name), "utf8")) : {};
for await (const line of console) {
  const { id, method, params } = JSON.parse(line);
  if (id === undefined) continue;
  let result = {};
  if (method === "hooks/list") {
    const trusted = read("trusted.json");
    const hooks = Object.entries(read("hooks.json")).map(([key, currentHash]) => ({
      key, currentHash, source: "plugin", enabled: true,
      trustStatus: trusted[key] === currentHash ? "trusted" : key in trusted ? "modified" : "untrusted",
    }));
    result = { data: [{ cwd: params.cwds[0], hooks, warnings: [], errors: [] }] };
  } else if (method === "config/value/write") {
    const given = Object.entries(params.value).map(([key, { trusted_hash }]) => [key, trusted_hash]);
    fs.writeFileSync(file("trusted.json"), JSON.stringify({ ...read("trusted.json"), ...Object.fromEntries(given) }));
  }
  console.log(JSON.stringify({ jsonrpc: "2.0", id, result }));
}
`;

interface Release {
  readonly hooks?: Readonly<Record<string, string>>;
  readonly renews?: boolean;
  readonly needs?: string;
  readonly private?: Readonly<Record<string, string>>;
  readonly crashes?: boolean;
  readonly ends?: ReadonlyArray<number>;
}

// The rehearsal links its programs, which Windows allows only to an administrator, and CI starts it on Linux alone.
describe.skipIf(process.platform === "win32")("made-up releases", () => {
  let work = "";
  let checkouts = 0;
  beforeAll(() => {
    work = makeTempDir("rehearsal-test-");
    for (const name of ["codex", "claude"]) {
      fs.writeFileSync(path.join(work, name), CODEX, { mode: 0o755 });
    }
  });
  afterAll(() => {
    removeTempDir(work);
  });

  const git = (root: string, ...args: ReadonlyArray<string>) => {
    const ended = Bun.spawnSync([
      "git",
      "-C",
      root,
      "-c",
      "user.name=t",
      "-c",
      "user.email=t@localhost",
      ...args,
    ]);
    expect(ended.exitCode, ended.stderr.toString()).toBe(0);
    return ended.stdout.toString().trim();
  };

  /** A checkout whose `origin/tested` is the release that computers have. */
  const checkout = () => {
    checkouts += 1;
    const root = path.join(work, `checkout-${String(checkouts)}`);
    fs.mkdirSync(root);
    git(root, "init", "--quiet");
    return root;
  };
  const commitAll = (root: string) => {
    git(root, "add", "--force", "--all");
    git(root, "commit", "--quiet", "--allow-empty", "--message", "release");
  };
  const publish = (root: string) => {
    commitAll(root);
    git(root, "update-ref", "refs/remotes/origin/tested", "HEAD");
  };

  const upgrade = (
    base: Release,
    head: Release,
    ...options: ReadonlyArray<string>
  ) => {
    const root = checkout();
    const core = path.join(root, "packages/core");
    fs.mkdirSync(path.join(core, "src"), { recursive: true });
    fs.mkdirSync(path.join(core, "node_modules"));
    fs.symlinkSync(
      path.dirname(Bun.resolveSync("effect/package.json", import.meta.dir)),
      path.join(core, "node_modules/effect"),
    );
    fs.writeFileSync(path.join(core, "src/index.ts"), SYNC);
    fs.writeFileSync(path.join(root, "package.json"), "{}\n");
    const write = (name: string, release: Release) => {
      fs.writeFileSync(
        path.join(root, "release.json"),
        JSON.stringify({ name, hooks: {}, ends: [0], ...release }),
      );
    };
    write("base", base);
    publish(root);
    write("head", head);
    commitAll(root);
    return rehearse("--public", root, "--programs", work, ...options);
  };

  test.each<[string, Release, Release]>([
    ["that needs a second install to finish", {}, { ends: [1, 0] }],
    ["that repairs a broken one", { crashes: true, ends: [1] }, {}],
    [
      "that repairs a broken one and has hooks",
      { crashes: true },
      { hooks: { a: "1" } },
    ],
    ["with a hook that nobody has approved yet", {}, { hooks: { a: "1" } }],
    [
      "that changes a hook and renews its trust",
      { hooks: { a: "1" } },
      { hooks: { a: "2" }, renews: true },
    ],
    [
      "that needs another program's skill",
      {},
      { needs: ".agents/skills/named-on/SKILL.md" },
    ],
    ["that needs a browser", {}, { needs: ".local/bin/ardia-agent" }],
  ])("a release %s passes", async (_, base, head) => {
    const { code, said } = await upgrade(base, head);
    expect(code, said).toBe(0);
    expect(said).toContain("The new release installs over the one");
  });

  test("a private half comes without the entries whose source needs a sign-in", async () => {
    using closed = Bun.serve({
      port: 0,
      fetch: () =>
        new Response("", {
          status: 401,
          headers: { "WWW-Authenticate": 'Basic realm="closed"' },
        }),
    });
    const source = checkout();
    commitAll(source);
    const closedUrl = `${closed.url.href}repo.git`;
    const kept = {
      "packages/open.toml": `[source]\nrepository = "${source}"\n`,
      "repos/open-repo.toml": `url = "${source}"\n`,
      "skills/from-open.toml": '[source]\nrepo = "open-repo"\n',
      "skills/no-source.toml": 'name = "no-source"\n',
    };
    const files = {
      ...kept,
      "packages/closed.toml": `[source]\nrepository = "${closedUrl}"\n`,
      "repos/closed-repo.toml": `url = "${closedUrl}"\n`,
      "skills/from-closed.toml": '[source]\nrepo = "closed-repo"\n',
      "profiles/made-up.toml": 'capabilities = ["codex-runtime", "browser"]\n',
      "profiles/other.toml":
        'skip_packages = [\n  "closed",\n  "open",\n]\nvault = "closed"\n',
      "lock.toml":
        '[closed]\nrev = "1"\n\n[open]\nrev = "2"\n\n[from-closed]\nrev = "3"\n',
    };
    const root = checkout();
    for (const [name, text] of Object.entries(files)) {
      const file = path.join(root, "setup", name);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, text);
    }
    publish(root);
    const { code, said } = await upgrade(
      {},
      {
        private: {
          ...kept,
          "profiles/made-up.toml": 'capabilities = ["browser"]\n',
          "profiles/other.toml": 'skip_packages = ["open"]\nvault = "closed"\n',
          "lock.toml": '[open]\nrev = "2"\n\n',
        },
      },
      "--private",
      root,
      "--profile",
      "made-up",
    );
    expect(code, said).toBe(0);
    expect(said).toContain(
      "needs a sign-in: repos/closed-repo, packages/closed, skills/from-closed\n",
    );
  });

  test("releases that the checkout lacks are fetched, and its history and references stay as they were", async () => {
    const origin = checkout();
    commitAll(origin);
    git(origin, "branch", "tested");
    commitAll(origin);
    const clone = path.join(work, "clone");
    git(
      work,
      "clone",
      "--quiet",
      "--single-branch",
      pathToFileURL(origin).href,
      clone,
    );
    fs.mkdirSync(path.join(origin, "config/mise"), { recursive: true });
    fs.writeFileSync(path.join(origin, "config/mise/config.toml"), "[tools]\n");
    commitAll(origin);
    const head = git(origin, "rev-parse", "HEAD");
    const before = git(clone, "for-each-ref");

    const { said } = await rehearse("--public", clone, "--public-head", head);
    // It read the new commit's pins, so both releases were found.
    expect(said).toContain("pins no npm:@openai/codex");
    expect(git(clone, "rev-parse", "--is-shallow-repository")).toBe("false");
    expect(git(clone, "for-each-ref")).toBe(before);
    git(clone, "merge", "--quiet", "--ff-only", head);
  });

  test("a release that pins no Codex ends the rehearsal with 2", async () => {
    const root = checkout();
    fs.mkdirSync(path.join(root, "config/mise"), { recursive: true });
    fs.writeFileSync(path.join(root, "config/mise/config.toml"), "[tools]\n");
    publish(root);
    const { code, said } = await rehearse("--public", root);
    expect(said).toContain("pins no npm:@openai/codex");
    expect(code).toBe(2);
  });

  test.each<[string, Release, Release]>([
    ["that never finishes", {}, { ends: [1, 1] }],
    ["whose second install breaks something", {}, { ends: [0, 1] }],
    [
      "that changes a hook and leaves it without trust",
      { hooks: { a: "1" } },
      { hooks: { a: "2" } },
    ],
    ["that crashes", {}, { crashes: true }],
  ])("a release %s fails", async (_, base, head) => {
    const { code, said } = await upgrade(base, head);
    expect(code, said).toBe(1);
    expect(said).toMatch(/== the new release again: status [123] after/u);
    expect(said).toContain("No computer could finish this release");
  });
});
