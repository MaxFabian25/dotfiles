// Skills and packages whose files these repositories hold. Their digests are worked out from the files, so two branches
// that change them meet in no generated line, while entries from other people's sources keep stored locks.
import { afterEach, describe, expect, spyOn, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { encodeCanonicalJson } from "@dotfiles/platform";
import { Effect, Result } from "effect";
import {
  DeviceRoots,
  PackageBuilder,
  SourceCache,
  editedOwned,
  findStaleLocks,
  loadSetup,
  refreshLocks,
  renderRoot,
  snapshotContentHashes,
} from "../src/index.ts";
import type { Setup } from "../src/index.ts";
import { STEPS } from "../src/stop-steps.ts";
import { runRefresh } from "../../../scripts/refresh.ts";
import { cleanUp, read, tempDir, write } from "./apply-fixtures.ts";
import { commit, gitIn, repository } from "./pull-fixtures.ts";

afterEach(cleanUp);

const skillText = (name: string, body = "Body.") =>
  `---\nname: ${name}\ndescription: Does ${name}.\n---\n${body}\n`;

/** A line for each own source as commits stored it before 26 December 2026. */
const STORED = `tree = "sha256:${"0".repeat(64)}"\n`;

const skillEntry = (name: string, stored: string) => `public = true

[source]
local = "skills/${name}"
${stored}
[place]
agents = true
claude = true
`;

/** A public repository with three own skills and an own package of two skills, whose checks pass. The skill alpha-2 has
 * a folder for each app. */
async function ownRepository(stored = ""): Promise<string> {
  const root = repository(tempDir("dotfiles-own-entries-"), "dotfiles");
  const files: Record<string, string> = {
    "setup/setup.toml": "schema = 1\npublic = true\n",
    "skills/alpha/SKILL.md": skillText("alpha"),
    "skills/alpha/references/notes.md": "Notes.\n",
    "skills/alpha-2/agents/SKILL.md": skillText("alpha-2", "For agents."),
    "skills/alpha-2/claude/SKILL.md": skillText("alpha-2", "For claude."),
    "setup/skills/alpha-2.toml": skillEntry(
      "alpha-2",
      `${stored}variants = { agents = "agents", claude = "claude" }\n`,
    ),
    "skills/beta/SKILL.md": skillText("beta"),
    "packages/kit/.codex-plugin/plugin.json":
      '{"name":"kit","version":"1.0.0","skills":"./skills/"}\n',
    "packages/kit/skills/one/SKILL.md": skillText("one"),
    "packages/kit/skills/two/SKILL.md": skillText("two"),
    "setup/packages/kit.toml": `public = true

[source]
local = "packages/kit"
${stored}
[skills]
explicit = ["two"]

[codex]
install = [{ via = "personal", enabled = true }]

[claude]
install = [{ via = "codex-aligned", enabled = true }]
`,
  };
  for (const name of ["alpha", "beta"]) {
    files[`setup/skills/${name}.toml`] = skillEntry(name, stored);
  }
  for (const [name, text] of Object.entries(files)) {
    write(path.join(root, name), text);
  }
  expect(await refresh(root)).toBe(0);
  save(root, "base");
  return root;
}

const refresh = (root: string, check = false) =>
  runRefresh({ publicRoot: root, privateRoot: null, publicOnly: true, check });

function save(root: string, message: string) {
  gitIn(root, "add", "-A");
  gitIn(root, "commit", "-qm", message);
}

const load = (root: string, privateRoot: string | null = null) =>
  Effect.runPromise(
    loadSetup({
      publicRoot: path.join(root, "setup"),
      privateRoot:
        privateRoot === null ? null : path.join(privateRoot, "setup"),
    }),
  );
const staleNames = (setup: Setup) =>
  findStaleLocks(setup).map(({ name }) => name);

describe.each([
  ["as setup files describe them now", ""],
  ["with the checksums that older commits store", STORED],
])(
  "two branches from one commit merge and pass the checks, %s",
  (_, stored) => {
    const added = (name: string) => ({
      [`skills/${name}/SKILL.md`]: skillText(name),
      [`setup/skills/${name}.toml`]: skillEntry(name, stored),
    });
    test.each<[string, Record<string, string>, Record<string, string>]>([
      [
        "change two files of one own skill",
        { "skills/alpha/SKILL.md": skillText("alpha", "More.") },
        { "skills/alpha/references/notes.md": "More notes.\n" },
      ],
      [
        "change two own skills",
        { "skills/alpha/SKILL.md": skillText("alpha", "More.") },
        { "skills/beta/SKILL.md": skillText("beta", "More.") },
      ],
      ["add an own skill each", added("delta"), added("gamma")],
      [
        "change two files of one own package",
        { "packages/kit/skills/one/SKILL.md": skillText("one", "More.") },
        { "packages/kit/skills/two/SKILL.md": skillText("two", "More.") },
      ],
    ])("that %s", async (_what, first, second) => {
      const root = await ownRepository(stored);
      for (const [branch, files] of Object.entries({ first, second })) {
        gitIn(root, "switch", "-qc", branch, "main");
        for (const [file, text] of Object.entries(files)) {
          write(path.join(root, file), text);
        }
        expect(await refresh(root)).toBe(0);
        save(root, branch);
      }
      gitIn(root, "switch", "-q", "main");
      gitIn(root, "merge", "-q", "--no-edit", "first");
      gitIn(root, "merge", "-q", "--no-edit", "second");
      for (const [file, text] of Object.entries({ ...first, ...second })) {
        expect(read(path.join(root, file))).toBe(text);
      }
      expect(await refresh(root, true)).toBe(0);
      expect(gitIn(root, "status", "--porcelain")).toBe("");
    });
  },
);

test("the locks are those that the checkouts stored until 26 December 2026, so installed receipts still match", async () => {
  // Printed by `lock --refresh-owned --write` at 671c5e62 for the same files.
  expect((await load(await ownRepository())).lock).toEqual(STORED_LOCKS);
});

test("a lock that an older commit stores for an own entry is neither trusted nor written again", async () => {
  const root = await ownRepository(STORED);
  const now = (await load(root)).lock;
  write(
    path.join(root, "setup", "lock.toml"),
    `[alpha]\nintent = "sha256:${"1".repeat(64)}"\n`,
  );
  const setup = await load(root);
  expect(setup.lock).toEqual(now);
  const written = renderRoot(setup, "public");
  for (const file of ["lock.toml", "skills/alpha.toml", "packages/kit.toml"]) {
    expect(new TextDecoder().decode(written[file])).not.toContain("sha256");
  }
});

describe("an own entry that can't be used", () => {
  test.each([
    [
      "has no folder",
      (root: string) =>
        fs.rmSync(path.join(root, "skills", "alpha"), { recursive: true }),
      "alpha",
      "skills/alpha is not a folder in this repository",
    ],
    [
      "has a description over the limit",
      (root: string) =>
        write(
          path.join(root, "skills", "alpha", "SKILL.md"),
          `---\nname: alpha\ndescription: ${"a".repeat(1025)}\n---\n`,
        ),
      "alpha",
      "the description has 1025 characters; the limit is 1024, so shorten it",
    ],
    [
      "doesn't build",
      (root: string) =>
        fs.rmSync(path.join(root, "packages/kit/skills/two"), {
          recursive: true,
        }),
      "kit",
      "kit: missing invocation-policy skills: two",
    ],
  ])(
    "because it %s is named with the reason, and no other is",
    async (_, spoil, name, reason) => {
      const root = await ownRepository();
      spoil(root);
      const [found, ...others] = findStaleLocks(await load(root));
      expect(found).toMatchObject({ name, refreshCommand: null });
      expect(found?.reason).toContain(reason);
      expect(others).toEqual([]);
      const print = spyOn(process.stderr, "write").mockReturnValue(true);
      try {
        for (const check of [true, false]) {
          print.mockClear();
          expect(await refresh(root, check)).toBe(1);
          expect(print.mock.calls.join("")).toContain(reason);
        }
      } finally {
        print.mockRestore();
      }
    },
  );

  test("doesn't stop a check that reads the setup folder without its sources", async () => {
    const root = await ownRepository();
    const alone = tempDir("dotfiles-setup-alone-");
    fs.cpSync(path.join(root, "setup"), path.join(alone, "setup"), {
      recursive: true,
    });
    expect(staleNames(await load(alone))).toEqual([
      "alpha",
      "alpha-2",
      "beta",
      "kit",
    ]);
  });
});

describe("changes that no commit has", () => {
  const edited = async (root: string) =>
    Effect.runPromise(Effect.result(editedOwned(await load(root))));

  test("are found in tracked, new and ignored files of own entries, and nowhere else", async () => {
    const root = await ownRepository();
    commit(root, ".gitignore", "*.log\nnode_modules\n");
    write(path.join(root, "README.md"), "Not an entry.\n");
    write(
      path.join(root, "skills/beta/node_modules/a.js"),
      "No digest has it.",
    );
    expect(await edited(root)).toEqual(Result.succeed(new Map()));

    write(
      path.join(root, "skills/alpha/SKILL.md"),
      skillText("alpha", "Mine."),
    );
    write(path.join(root, "skills/alpha-2/claude/new.md"), "New.\n");
    write(path.join(root, "skills/beta/run.log"), "Ignored by Git.");
    write(path.join(root, "packages/kit/skills/one/SKILL.md"), skillText("x"));
    write(path.join(root, "packages/kit/skills/one/new.md"), "New.\n");
    const found = Result.getOrThrow(await edited(root));
    const row = (
      files: string,
      state: Parameters<typeof STEPS.clearCheckout>[0],
    ) =>
      `${root}: changes that no commit has in ${files} · ${STEPS.clearCheckout(state)}`;
    expect(Object.fromEntries(found)).toEqual({
      alpha: row("skills/alpha/SKILL.md", "tracked"),
      "alpha-2": row("skills/alpha-2/claude/new.md", "untracked"),
      beta: row("skills/beta/run.log", "untracked"),
      kit: row(
        "packages/kit/skills/one/SKILL.md, packages/kit/skills/one/new.md",
        "both",
      ),
    });
  });

  test("aren't looked for outside a Git checkout, and a checkout that Git can't read stops the check", async () => {
    const root = await ownRepository();
    write(
      path.join(root, "skills/alpha/SKILL.md"),
      skillText("alpha", "Mine."),
    );
    const away = tempDir("dotfiles-git-away-");
    fs.renameSync(path.join(root, ".git"), path.join(away, "git"));
    expect(await edited(root)).toEqual(Result.succeed(new Map()));
    write(path.join(root, ".git"), "gitdir: nowhere\n");
    const failed = Result.getOrThrow(Result.flip(await edited(root)));
    expect(failed.message).toContain("does not point to a valid repository");
  });
});

test("a source of somebody else that no longer gives the files in its lock stops, and so does an entry that changed without its lock", async () => {
  const root = await ownRepository();
  const url = "https://github.com/example/theirs.git";
  const engine = tempDir("dotfiles-own-engine-");
  const upstream = repository(engine, "upstream");
  gitIn(upstream, "remote", "add", "origin", url);
  commit(upstream, ".codex-plugin/plugin.json", '{"name":"theirs"}');
  const pin = commit(upstream, "skills/their/SKILL.md", skillText("their"));
  const entry = path.join(root, "setup", "packages", "theirs.toml");
  write(
    path.join(root, "setup", "setup.toml"),
    `schema = 1\npublic = true\npublic_repositories = ["${url}"]\n`,
  );
  write(
    path.join(root, "setup", "repos", "theirs.toml"),
    `public = true\nurl = "${url}"\ncommit = "${pin}"\n\n[codex]\nmarketplace = "theirs"\n`,
  );
  write(
    entry,
    'public = true\n\n[source]\nrepo = "theirs"\npath = "."\n\n[codex]\ninstall = [{ via = "theirs", enabled = true }]\n',
  );
  const unlocked = await load(root);
  expect(staleNames(unlocked)).toEqual(["theirs"]);

  // The builder finds the source's repository in the engine, so nothing here reaches the network.
  const builder = (setup: Setup) =>
    new PackageBuilder(
      setup,
      DeviceRoots.current({ engine }),
      engine,
      new SourceCache(path.join(engine, "sources"), [upstream]),
    );
  const locked = refreshLocks({
    setup: unlocked,
    builder: builder(unlocked),
    names: ["theirs"],
  });
  const written = renderRoot(locked, "public")["lock.toml"];
  fs.writeFileSync(path.join(root, "setup", "lock.toml"), written ?? "");
  const setup = await load(root);
  expect(staleNames(setup)).toEqual([]);

  const theirs = setup.packages["theirs"];
  if (theirs === undefined) throw new Error("no package");
  const build = () => builder(setup).codex(theirs);
  write(path.join(build().root, "skills/their/SKILL.md"), skillText("other"));
  expect(build).toThrow(/theirs: rebuilt tree sha256:\w+ differs from lock/u);

  write(entry, `${read(entry)}\n[skills]\nexplicit = ["their"]\n`);
  expect(staleNames(await load(root))).toEqual(["theirs"]);
});

test("snapshots of somebody else's files are locked, unless the installed release of the same name holds other files", async () => {
  const privateRoot = tempDir("dotfiles-private-");
  const source = tempDir("dotfiles-snapshot-");
  write(path.join(source, "skills/use/SKILL.md"), skillText("use"));
  const fileHashes = snapshotContentHashes(path.join(source, "skills"));
  const receipt = { files: fileHashes, source: { commit: null } };
  const snapshot = new Bun.CryptoHasher("sha256")
    .update(Effect.runSync(encodeCanonicalJson(receipt)))
    .digest("hex");
  fs.cpSync(source, path.join(privateRoot, "setup/snapshots", snapshot), {
    recursive: true,
  });
  const files: Record<string, string> = {
    "skills/theirs.toml": `[source]
snapshot = { claude = "${BETA}" }

[place]
claude = true
`,
    [`snapshots/${BETA.slice(7)}/SKILL.md`]: skillText("beta"),
    "packages/tool.toml": `[source]
build = "snapshot"
snapshot = "sha256:${snapshot}"
packaging = 1
display_name = "Tool"

[source.origins]
use = { repository = "local", path = "skills/use" }

[source.metadata]
description = "A tool"
sourceKind = "local"

[codex]
install = [{ via = "personal", enabled = true }]
`,
    [`snapshots/${snapshot}/source.json`]: JSON.stringify({
      commit: null,
      snapshotSha256: snapshot,
      fileHashes,
    }),
  };
  for (const [name, text] of Object.entries(files)) {
    write(path.join(privateRoot, "setup", name), text);
  }
  const setup = await load(await ownRepository(), privateRoot);
  const engine = tempDir("dotfiles-own-engine-");
  const lock = (installedEngine: string | null = null) =>
    refreshLocks({
      setup,
      builder: new PackageBuilder(
        setup,
        DeviceRoots.current({ engine }),
        engine,
      ),
      names: ["theirs", "tool"],
      installedEngine,
    }).lock;
  const locks = lock();
  expect(locks["theirs"]?.placements).toEqual({ claude: BETA });

  const installed = tempDir("dotfiles-own-installed-");
  fs.cpSync(engine, installed, { recursive: true });
  expect(lock(installed)).toEqual(locks);
  for (const file of fs.globSync("**/skills/use/SKILL.md", {
    cwd: installed,
  })) {
    write(path.join(installed, file), skillText("other"));
  }
  expect(() => lock(installed)).toThrow(
    /^tool: this build differs from the installed release/u,
  );
});

const ALPHA =
  "sha256:7c3fa4392ca66e6498ae8a2c234da1ada112901519f91b1a74b9d80b364b00df";
const BETA =
  "sha256:39db25d892ae21af8d41a38042a143301b25591906d46b900d84708635e18ccf";
const STORED_LOCKS = {
  alpha: {
    intent:
      "sha256:bf5cca8fd6a2d961157f5e90552c1beabe1585128678cf5e4cb2e671d2d2fd4d",
    trees: {},
    roles: {},
    placements: { agents: ALPHA, claude: ALPHA },
    hooks: 0,
  },
  "alpha-2": {
    intent:
      "sha256:9ff76e60c8efd6aeb9bac10b2d7ee154f20f5cd6816efbc18f8f4bc668629ae4",
    trees: {},
    roles: {},
    placements: {
      agents:
        "sha256:9eb6e37eaa8ab4657d9d1e343e9ddff6865a2b51afd26fda234099312788304f",
      claude:
        "sha256:2cede95854f4051540c232877cae339836737a8f7fdd052777eb4cb8d9dc884f",
    },
    hooks: 0,
  },
  beta: {
    intent:
      "sha256:8bea0d51ee397cb9accec9adc3eb040ef6e65cf6f06e8cefe1fb8f24f4d92d4e",
    trees: {},
    roles: {},
    placements: { agents: BETA, claude: BETA },
    hooks: 0,
  },
  kit: {
    intent:
      "sha256:02c0d76f71bd81b61d8a382877d9a28c7cf11e13f475e6f260b754613332449c",
    trees: {
      codex: {
        version: "1.0.0+explicit.7fee8be1b44841dc",
        digest:
          "sha256:5321cd3c5372383995fe3d41ff42184479ff333124bbc2598f36a296fc24d811",
      },
      claude: {
        version: "1.0.0+codex-aligned.73b16b2e15cf",
        digest:
          "sha256:84295840ec7f91b3df270b25522836198cf051efacb257299798395305591806",
      },
    },
    roles: {},
    placements: {},
    hooks: 0,
  },
};
