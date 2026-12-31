import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { makeTempDir, removeTempDir } from "@dotfiles/platform/testing";

const PROGRAM = path.join(import.meta.dir, "../src/install-rehearsal.ts");

const rehearse = (...args: ReadonlyArray<string>) => {
  const ended = Bun.spawnSync([
    process.execPath,
    "--no-env-file",
    PROGRAM,
    ...args,
  ]);
  return {
    code: ended.exitCode,
    said: `${ended.stdout.toString()}${ended.stderr.toString()}`,
  };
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
])("%s ends the rehearsal with 2, and never as a pass", (_, args, said) => {
  const ended = rehearse(...args);
  expect(ended.said).toContain(said);
  expect(ended.code).toBe(2);
});

/**
 * What a made-up release does in place of its sync. `release.json` says which hooks it installs, whether it renews their
 * trust, whether it needs the skill of another program, and with which status its first and second install end.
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
    const skill = path.join(home, ".agents/skills/named-on/SKILL.md");
    const status = missing ? 2 : release.needsSkill && !fs.existsSync(skill) ? 1
      : release.ends[Math.min(fs.statSync(runs).size, release.ends.length) - 1];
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
  readonly needsSkill?: boolean;
  readonly crashes?: boolean;
  readonly ends?: ReadonlyArray<number>;
}

// The rehearsal links its programs, which Windows allows only to an administrator, and CI starts it on Linux alone.
describe.skipIf(process.platform === "win32")("made-up releases", () => {
  let work = "";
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

  const upgrade = (base: Release, head: Release) => {
    const root = fs.mkdtempSync(path.join(work, "public-"));
    git(root, "init", "--quiet");
    const core = path.join(root, "packages/core");
    fs.mkdirSync(path.join(core, "src"), { recursive: true });
    fs.mkdirSync(path.join(core, "node_modules"));
    fs.symlinkSync(
      path.dirname(Bun.resolveSync("effect/package.json", import.meta.dir)),
      path.join(core, "node_modules/effect"),
    );
    fs.writeFileSync(path.join(core, "src/index.ts"), SYNC);
    fs.writeFileSync(path.join(root, "package.json"), "{}\n");
    const commit = (name: string, release: Release) => {
      fs.writeFileSync(
        path.join(root, "release.json"),
        JSON.stringify({ name, hooks: {}, ends: [0], ...release }),
      );
      git(root, "add", "--force", "--all");
      git(root, "commit", "--quiet", "--message", name);
      return git(root, "rev-parse", "HEAD");
    };
    const from = commit("base", base);
    const to = commit("head", head);
    return rehearse(
      "--public",
      root,
      "--public-base",
      from,
      "--public-head",
      to,
      "--programs",
      work,
    );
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
    ["that needs another program's skill", {}, { needsSkill: true }],
  ])("a release %s passes", (_, base, head) => {
    const { code, said } = upgrade(base, head);
    expect(code, said).toBe(0);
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
  ])("a release %s fails", (_, base, head) => {
    const { code, said } = upgrade(base, head);
    expect(code, said).toBe(1);
    expect(said).toContain("No computer could finish this release");
  });
});
