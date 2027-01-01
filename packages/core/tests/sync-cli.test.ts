// `dotfiles sync --check` as a user runs it, in a home of its own: the text plan, --notes, the summary
// line, the exit status, and the refusals that stop it before it plans. The expected text is what
// sync.py --check printed for the same description and home (both compared byte for byte on
// 2026-11-30); only the device line, which names the machine, is matched loosely.
import { afterEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { pathToFileURL } from "node:url";
import { digestCachePath } from "@dotfiles/platform";
import { configUpsert, hooksList } from "@dotfiles/platform/codex";
import type { Codex, CodexGone, CodexRefused } from "@dotfiles/platform/codex";
import { Effect } from "effect";
import { withCodex } from "../src/codex-session.ts";
import { STEPS } from "../src/index.ts";
import { cleanUp, tempDir, write } from "./apply-fixtures.ts";
import { commit, dig, gitIn, repository } from "./pull-fixtures.ts";
import { expectStopLine } from "./stop-readers.ts";

afterEach(cleanUp);

const CLI = path.resolve(import.meta.dir, "../../cli/src/index.ts");
const GIT = Bun.which("git");
const MISE = Bun.which("mise");
/** The program itself. A mise shim or launcher in front of it finds its pin through HOME, which a test run replaces. */
const installed = (name: string, tool: string): string | null => {
  if (MISE === null) return Bun.which(name);
  const home = os.userInfo().homedir;
  const found = Bun.spawnSync([MISE, "which", "--tool", tool, name], {
    cwd: home,
    env: { ...process.env, HOME: home },
  })
    .stdout.toString()
    .trim();
  return found === "" ? Bun.which(name) : found;
};
const REAL_CODEX = installed("codex", "npm:@openai/codex");
const NODE = installed("node", "node");

interface Run {
  readonly code: number | null;
  readonly stdout: string;
  readonly stderr: string;
}

// A public and a private description with nothing but the shared rules, and an empty home where neither
// host CLI can be found.
function device() {
  const dir = tempDir("dotfiles-sync-cli-");
  const engine = path.join(dir, "engine");
  const publicRoot = path.join(engine, "setup");
  const privateRoot = path.join(dir, "private", "setup");
  for (const root of [publicRoot, privateRoot]) {
    for (const folder of ["packages", "repos", "skills"]) {
      fs.mkdirSync(path.join(root, folder), { recursive: true });
    }
  }
  write(path.join(publicRoot, "setup.toml"), "schema = 1\npublic = true\n");
  write(path.join(privateRoot, "rules", "AGENTS.md"), "Shared rules.\n");
  const home = path.join(dir, "home");
  fs.mkdirSync(home);
  // Git's own folder can hold a host CLI too.
  const bin = path.join(dir, "bin");
  fs.mkdirSync(bin);
  if (GIT !== null && process.platform !== "win32") {
    fs.symlinkSync(GIT, path.join(bin, "git"));
  }
  const command = (
    name: "sync" | "lock" | "drift",
    args: ReadonlyArray<string>,
    extra: Readonly<Record<string, string>> = {},
  ): Run => {
    const folders = [path.dirname(process.execPath)];
    if (GIT !== null) {
      folders.push(process.platform === "win32" ? path.dirname(GIT) : bin);
    }
    const child = Bun.spawnSync(
      [
        process.execPath,
        CLI,
        name,
        ...args,
        "--public",
        publicRoot,
        "--private",
        privateRoot,
      ],
      {
        cwd: home,
        env: {
          HOME: home,
          APPDATA: home,
          LOCALAPPDATA: home,
          PATH: folders.join(path.delimiter),
          CODEX_CLI: "",
          CLAUDE_CLI: "",
          ...extra,
        },
        stdout: "pipe",
        stderr: "pipe",
      },
    );
    return {
      code: child.exitCode,
      stdout: child.stdout.toString(),
      stderr: child.stderr.toString(),
    };
  };
  const run = (
    args: ReadonlyArray<string>,
    extra?: Readonly<Record<string, string>>,
  ) => command("sync", args, extra);
  return { engine, publicRoot, privateRoot, home, run, command };
}

const ATTENTION = [
  "attention",
  "  -                              host-absent claude  was not found on this machine, and this setup needs it · install it and run this command again, or set CLAUDE_CLI to its path if it is installed elsewhere · agents: ask the user before installing it",
  "  -                              host-absent codex  was not found on this machine, and this setup needs it · install it and run this command again, or set CODEX_CLI to its path if it is installed elsewhere · agents: ask the user before installing it",
];
const SUMMARY =
  "Managed changes: 0; blocking issues: 2; unmanaged differences left untouched: 0.";

test("lock --check --json names the entries without a matching lock, and only those", () => {
  const d = device();
  write(
    path.join(d.publicRoot, "skills", "loose.toml"),
    `public = true
[source]
local = "skills/loose"
[place]
agents = true
`,
  );
  const check = () => {
    const { code, stdout } = d.command("lock", ["--check", "--json"]);
    const answer: unknown = JSON.parse(stdout);
    return [code, answer];
  };
  // An own skill without its files can't be locked. One that changes needs no new lock.
  expect(check()).toEqual([1, { stale: ["loose"] }]);
  for (const text of ["Released skill.\n", "Edited skill.\n"]) {
    write(path.join(d.engine, "skills", "loose", "SKILL.md"), text);
    expect(check()).toEqual([0, { stale: [] }]);
  }
  const nothing = d.command("lock", [
    "--write",
    "--entry",
    "loose",
    "--output",
    path.join(d.home, "build"),
  ]);
  expect([nothing.code, nothing.stderr]).toEqual([0, ""]);
  expect(nothing.stdout).toContain(
    "loose: nothing to lock, because its digests are worked out from skills/loose",
  );
  expect(
    fs.readFileSync(path.join(d.publicRoot, "lock.toml"), "utf8"),
  ).not.toContain("loose");
  expect(d.command("lock", ["--json"]).code).toBe(2);
});

test("sync and drift leave the checksum store of an older release usable", () => {
  // The layout before DIGEST_CACHE_SCHEMA_VERSION 2, and how a release from then adds a row.
  const columns = "path, size, mtime_ns, ctime_ns, ino, sha256, cached_at_ns";
  const olderWrite = (db: Database, name: string) =>
    db.run(
      `INSERT INTO file_digests (${columns}) VALUES (?, '1', '1', '1', '1', '1', '1')`,
      [name],
    );
  for (const [name, ...flags] of [
    ["sync", "--check"],
    ["sync", "--candidate"],
    ["drift"],
  ] as const) {
    const d = device();
    const state = path.join(d.home, ".local", "state", "dotfiles");
    const older = path.join(state, "digest-cache.sqlite");
    fs.mkdirSync(state, { recursive: true });
    const before = new Database(older);
    before.run(
      `CREATE TABLE file_digests (${columns.replaceAll(",", " TEXT NOT NULL,")} TEXT NOT NULL)`,
    );
    olderWrite(before, "before");
    before.close();

    // Windows finds the home through USERPROFILE.
    d.command(name, flags, { USERPROFILE: d.home });

    const after = new Database(older);
    olderWrite(after, "after");
    const rows = after
      .query("SELECT path FROM file_digests ORDER BY rowid")
      .values();
    after.close();
    expect(rows).toEqual([["before"], ["after"]]);
    // The command did open a store: its own.
    expect(fs.existsSync(digestCachePath(state))).toBe(true);
  }
});

test.skipIf(process.platform === "win32")(
  "sync --apply leaves edits while a host is absent, then installs and reports file and folder backups",
  () => {
    const d = device();
    write(
      path.join(d.engine, "skills", "loose", "SKILL.md"),
      "Released skill.\n",
    );
    write(
      path.join(d.publicRoot, "skills", "loose.toml"),
      `public = true
[source]
local = "skills/loose"
[place]
agents = true
`,
    );
    const fake = write(
      path.join(d.home, "host"),
      `#!/bin/sh
echo '{"installed":[],"available":[]}'
`,
    );
    fs.chmodSync(fake, 0o700);
    write(
      path.join(d.home, ".codex", "config.toml"),
      "[features]\nremote_plugin = false\n",
    );
    const hosts = { CODEX_CLI: fake, CLAUDE_CLI: fake };
    const first = d.run(["--apply"], hosts);
    expect(first.code).toBe(0);
    const skill = path.join(d.home, ".agents", "skills", "loose");
    const file = path.join(skill, "SKILL.md");
    expect(fs.readFileSync(file, "utf8")).toBe("Released skill.\n");
    write(file, "My skill.\n");
    const rules = write(
      path.join(d.home, ".codex", "AGENTS.md"),
      "My rules.\n",
    );
    const ending = path.join(d.home, "ending.json");
    const blocked = d.run(["--apply"], { CODEX_CLI: fake });
    expect(blocked.stdout).toContain("host-absent");
    expect(blocked.code).toBe(3);
    expect(fs.readFileSync(rules, "utf8")).toBe("My rules.\n");
    expect(fs.readFileSync(file, "utf8")).toBe("My skill.\n");
    expect(blocked.stderr).not.toContain("Edited copy moved aside");
    expect(blocked.stderr).not.toContain("Hand edit backed up");
    const installed = d.run(["--apply", "--ending", ending], hosts);
    const folder = /Edited copy moved aside: (.+) -> (.+)/u.exec(
      installed.stderr,
    );
    expect(folder?.[1]).toBe(fs.realpathSync(skill));
    const saved = path.join(folder?.[2] ?? "", "SKILL.md");
    expect(fs.readFileSync(saved, "utf8")).toBe("My skill.\n");
    expect(fs.readFileSync(file, "utf8")).toBe("Released skill.\n");
    const notice =
      /Hand edit backed up before the release replaces it: (.+) holds what (.+) held/u.exec(
        installed.stderr,
      );
    expect(notice?.[2]).toBe(fs.realpathSync(rules));
    const backup = notice?.[1] ?? "";
    expect(fs.readFileSync(backup, "utf8")).toBe("My rules.\n");
    expect(fs.readFileSync(rules, "utf8")).toBe("Shared rules.\n");
    expect(JSON.parse(fs.readFileSync(ending, "utf8"))).toMatchObject({
      status: 0,
      report: {
        blockingIssues: 0,
        attention: [
          {
            kind: "edited-backup",
            detail: notice?.[0],
          },
          {
            kind: "edited-backup",
            detail: folder?.[0],
          },
        ],
      },
    });
    const again = d.run(["--apply"], hosts);
    expect(again.code).toBe(0);
    expect(again.stderr).not.toContain("Hand edit backed up");
    expect(again.stderr).not.toContain("Edited copy moved aside");
    expect(fs.readFileSync(saved, "utf8")).toBe("My skill.\n");
    expect(fs.readFileSync(backup, "utf8")).toBe("My rules.\n");
  },
);

test.skipIf(process.platform === "win32")(
  "a change to an own skill that no commit has stops a sync, and one to its installed copy is reported",
  () => {
    const d = device();
    const source = write(
      path.join(d.engine, "skills", "loose", "SKILL.md"),
      "Released skill.\n",
    );
    write(
      path.join(d.publicRoot, "skills", "loose.toml"),
      `public = true\n[source]\nlocal = "skills/loose"\n[place]\nagents = true\n`,
    );
    repository(path.dirname(d.engine), path.basename(d.engine));
    const release = () => {
      gitIn(d.engine, "add", "setup", "skills");
      gitIn(d.engine, "commit", "-qm", "release");
    };
    release();
    const fake = write(
      path.join(d.home, "host"),
      '#!/bin/sh\necho \'{"installed":[],"available":[]}\'\n',
    );
    fs.chmodSync(fake, 0o700);
    write(
      path.join(d.home, ".codex", "config.toml"),
      "[features]\nremote_plugin = false\n",
    );
    const hosts = { CODEX_CLI: fake, CLAUDE_CLI: fake };
    const installed = path.join(d.home, ".agents/skills/loose/SKILL.md");
    const skill = () => fs.readFileSync(installed, "utf8");
    expect(d.run(["--apply"], hosts).code).toBe(0);
    expect(d.run(["--check"], hosts).code).toBe(0);

    write(source, "Unfinished.\n");
    const row = `uncommitted ${fs.realpathSync(d.engine)}: changes that no commit has in skills/loose/SKILL.md · ${STEPS.clearCheckout("tracked")}`;
    for (const { code, stdout } of [
      d.run(["--check"], hosts),
      d.command("drift", [], hosts),
    ]) {
      expect(code).toBe(2);
      expect(stdout).toContain(row);
    }
    expect(d.run(["--apply"], hosts).code).toBe(3);
    expect(skill()).toBe("Released skill.\n");
    const candidate = d.run(["--candidate"], hosts);
    expect(candidate.stdout).not.toContain("uncommitted");
    expect(candidate.code).toBe(0);

    release();
    expect(d.run(["--apply"], hosts).code).toBe(0);
    expect(skill()).toBe("Unfinished.\n");

    write(installed, "By hand.\n");
    const byHand = d.run(["--check"], hosts);
    expect(byHand.code).toBe(2);
    expect(byHand.stdout).toMatch(/loose +local-edit .*accepted image/u);
  },
);

test.skipIf(process.platform === "win32")(
  "a check, a candidate and an applying sync all refuse an adapted Codex plugin from another marketplace than personal",
  () => {
    const d = device();
    const url = "https://github.com/example/skills.git";
    // The engine holds the plugin's repository already, so nothing here reaches the network.
    const upstream = repository(path.join(d.engine, "sources"), "skills");
    gitIn(upstream, "remote", "add", "origin", url);
    commit(
      upstream,
      ".codex-plugin/plugin.json",
      '{"name":"narrow","version":"1.0.0"}',
    );
    const pinned = commit(
      upstream,
      "skills/narrow/SKILL.md",
      "---\nname: narrow\ndescription: Narrow props.\n---\nNarrow them.\n",
    );
    write(
      path.join(d.publicRoot, "setup.toml"),
      `schema = 1\npublic = true\npublic_repositories = ["${url}"]\n`,
    );
    write(
      path.join(d.publicRoot, "repos", "skills.toml"),
      `public = true\nurl = "${url}"\ncommit = "${pinned}"\n[codex]\nmarketplace = "skills"\n`,
    );
    const release = (via: string) => {
      write(
        path.join(d.publicRoot, "packages", "narrow.toml"),
        `public = true
[source]
repo = "skills"
[skills]
explicit = ["narrow"]
[codex]
install = [{ via = "${via}", enabled = true }]
`,
      );
      const build = path.join(d.home, `build-${via}`);
      const lock = d.command("lock", [
        "--write",
        "--entry",
        "narrow",
        "--seed",
        upstream,
        "--output",
        build,
      ]);
      expect([lock.code, lock.stderr]).toEqual([0, ""]);
    };
    const fake = write(
      path.join(d.home, "host"),
      `#!/bin/sh
echo '{"installed":[],"available":[]}'
`,
    );
    fs.chmodSync(fake, 0o700);
    write(
      path.join(d.home, ".codex", "config.toml"),
      "[features]\nremote_plugin = false\n",
    );
    const hosts = { CODEX_CLI: fake, CLAUDE_CLI: fake };
    release("skills");
    const runs = ["--check", "--candidate", "--apply"].map((mode) =>
      d.run([mode], hosts),
    );
    expect(runs.map(({ code }) => code)).toEqual([2, 2, 3]);
    const [row = "", ...others] = runs.map(({ stdout }) =>
      stdout
        .split("\n")
        .filter((line) => line.includes("  refused  "))
        .join("\n"),
    );
    expect(row).toContain(
      "narrow@skills: its install overlay changes the plugin, and Codex would replace that adapted build with the skills marketplace's release",
    );
    expect(others).toEqual([row, row]);
    expect(runs[2]?.stderr).toContain("refused plugins");
    release("personal");
    const passed = d.run(["--candidate"], hosts);
    expect([passed.code, passed.stderr]).toEqual([0, ""]);
    expect(passed.stdout).toContain("blocking issues: 0;");

    // Neither the plan nor `lock --check` builds a personal plugin, so only the trial run can stop on these two.
    const lockFile = path.join(d.publicRoot, "lock.toml");
    const lock = fs.readFileSync(lockFile, "utf8");
    write(
      lockFile,
      lock.replace(
        /tree = "sha256:[0-9a-f]+"/u,
        `tree = "sha256:${"0".repeat(64)}"`,
      ),
    );
    expect(d.run(["--check"], hosts).code).toBe(1);
    const otherTree = d.run(["--candidate"], hosts);
    expect(otherTree.code).toBe(3);
    expect(otherTree.stderr).toContain(
      "Sync stopped: narrow: rebuilt tree sha256:",
    );
    write(lockFile, lock);
    fs.renameSync(
      path.join(d.engine, "sources"),
      path.join(d.engine, "sources-elsewhere"),
    );
    const offline = {
      ...hosts,
      GIT_CONFIG_COUNT: "1",
      GIT_CONFIG_KEY_0: `url.${pathToFileURL(path.join(d.home, "gone")).href}/.insteadOf`,
      GIT_CONFIG_VALUE_0: "https://github.com/",
    };
    const unfetched = d.run(["--candidate"], offline);
    expect(unfetched.code).toBe(3);
    expect(unfetched.stderr).toContain(
      "Sync stopped: git fetch failed in [temporary folder]",
    );

    // A machine whose profile skips the package needs no way to its source.
    write(
      path.join(d.publicRoot, "profiles", "away.toml"),
      `platform = "${process.platform === "darwin" ? "macos" : "linux"}"\nharnesses = ["claude", "codex"]\nskip_packages = ["narrow"]\n`,
    );
    const trial = d.run(["--candidate", "--profile", "away"], offline);
    expect([trial.code, trial.stderr]).toEqual([0, ""]);
    // The stand-in for Codex adds no marketplace, and that row is all that stays open.
    const applied = d.run(["--apply", "--profile", "away"], offline);
    expect(applied.stderr).not.toContain("Sync stopped");
    expect(applied.stdout).toContain("marketplace skills  missing");
    expect(applied.stdout).toContain("Managed changes: 1; blocking issues: 0;");
    expect(
      fs.readFileSync(path.join(d.home, ".codex", "AGENTS.md"), "utf8"),
    ).toBe("Shared rules.\n");
  },
);

/** A Codex that knows these answers. To every other question it says that ChatGPT rejects its sign-in. With a fault it
 * can't load its configuration, so it refuses config/read and every \`codex plugin\` command. As the real one does, it
 * refuses these commands too while the folder that CODEX_HOME names is missing. */
const signedOutCodex = (
  home: string,
  answers: Readonly<Record<string, unknown>> = {},
  fault: string | null = null,
): string => {
  const script = write(
    path.join(home, "codex.ts"),
    `import * as fs from "node:fs";
const home = process.env["CODEX_HOME"];
if (home !== undefined && !fs.existsSync(home)) {
  console.error("Error: failed to resolve CODEX_HOME\\n\\nCaused by:\\n    CODEX_HOME points to " + JSON.stringify(home) + ", but that path does not exist");
  process.exit(1);
}
const fault = ${JSON.stringify(fault)};
if (process.argv[2] !== "app-server") {
  if (fault !== null && process.argv.includes("plugin")) {
    console.error("Error: failed to load configuration\\n\\nCaused by:\\n    " + fault);
    process.exit(1);
  }
  console.log('{"installed":[],"available":[]}');
  process.exit(0);
}
const answers = ${JSON.stringify({ initialize: { userAgent: "fake" }, ...answers })};
for await (const line of console) {
  const { id, method } = JSON.parse(line);
  if (id === undefined) continue;
  console.log(JSON.stringify(fault !== null && method === "config/read"
    ? { id, error: { code: -32603, message: "failed to read configuration layers: " + fault } }
    : method in answers
    ? { id, result: answers[method] }
    : { id, error: { code: -32603, message: "failed with status 401 Unauthorized" } }));
}
`,
  );
  const codex = write(
    path.join(home, "codex"),
    `#!/bin/sh\nexec '${process.execPath}' '${script}' "$@"\n`,
  );
  fs.chmodSync(codex, 0o700);
  return codex;
};

/** A device whose setup names agent seats, and whose account offers only gpt-5.3-codex. */
const deviceWithSeats = () => {
  const d = device();
  fs.mkdirSync(path.join(d.home, ".codex"));
  const pstack = path.join(d.privateRoot, "..", "config", "pstack");
  write(path.join(pstack, "runtime.toml"), "spawn_overrides = true\n");
  const resolveSpawnOverride = (value: boolean, fault?: string) =>
    signedOutCodex(
      d.home,
      {
        "model/list": {
          data: [
            {
              model: "gpt-5.3-codex",
              supportedReasoningEfforts: [{ reasoningEffort: "high" }],
            },
          ],
          nextCursor: null,
        },
        "config/read": {
          config: {
            features: {
              multi_agent_v2: { expose_spawn_agent_model_overrides: value },
            },
          },
        },
      },
      fault,
    );
  const codex = resolveSpawnOverride(true);
  const claude = write(
    path.join(d.home, "claude"),
    `#!/bin/sh\necho '{"installed":[],"available":[]}'\n`,
  );
  fs.chmodSync(claude, 0o700);
  return {
    ...d,
    resolveSpawnOverride,
    failToLoadConfig: (fault: string) => resolveSpawnOverride(true, fault),
    hosts: { CODEX_CLI: codex, CLAUDE_CLI: claude },
    models: path.join(pstack, "models.md"),
    installed: path.join(d.home, ".config", "pstack", "models.md"),
  };
};
const seats = (worker: string, reviewer = "opus") =>
  `## codex\nworker: ${worker}@high\n## claude-code\nreviewer: ${reviewer}@high\n`;

/** A device with a loose skill to install, on which Codex writes text into file once a sync has taken its lock. */
const deviceThatChanges = (
  change: (d: ReturnType<typeof deviceWithSeats>) => [string, string],
  ...flags: ReadonlyArray<string>
) => {
  const d = deviceWithSeats();
  write(d.models, seats("gpt-5.3-codex"));
  write(path.join(d.engine, "skills", "loose", "SKILL.md"), "Released.\n");
  write(
    path.join(d.publicRoot, "skills", "loose.toml"),
    `public = true\n[source]\nlocal = "skills/loose"\n[place]\nagents = true\n`,
  );
  const [file, text] = change(d);
  const held = path.join(d.home, ".codex", "dotfiles", "sync.lock");
  const script = path.join(d.home, "codex.ts");
  write(
    script,
    `import * as fs from "node:fs";
import * as path from "node:path";
if (fs.existsSync(${JSON.stringify(held)}) && !fs.existsSync(${JSON.stringify(`${script}.done`)})) {
  fs.writeFileSync(${JSON.stringify(`${script}.done`)}, "");
  fs.mkdirSync(path.dirname(${JSON.stringify(file)}), { recursive: true });
  fs.writeFileSync(${JSON.stringify(file)}, ${JSON.stringify(text)});
}
${fs.readFileSync(script, "utf8")}`,
  );
  const ending = path.join(d.home, "ending.json");
  const run = d.run(["--apply", "--ending", ending, ...flags], d.hosts);
  const record: unknown = JSON.parse(fs.readFileSync(ending, "utf8"));
  return { d, file, run, record };
};
/** A device on which something writes the loose skill during the sync. */
const skillWritten =
  (text: string) =>
  ({ home }: { readonly home: string }): [string, string] => [
    path.join(home, ".agents", "skills", "loose", "SKILL.md"),
    text,
  ];
const PLANNED = "Sync stopped: The device changed after planning: ";

test.skipIf(process.platform === "win32")(
  "a sync that stops prints what blocks the machine then, which its own plan did not have",
  () => {
    const { d, file, run, record } = deviceThatChanges((made) => {
      write(
        path.join(made.home, ".local/state/dotfiles/last-stop.txt"),
        "An older stop\nIts row",
      );
      return skillWritten("Written during the sync.\n")(made);
    });
    const skill = path.dirname(file);
    const [changed, stopped = "", ...rest] = run.stderr.trimEnd().split("\n");
    expect(changed).toBe(
      "This stop differs from the last one, which was: An older stop",
    );
    expect(stopped).toStartWith(PLANNED);
    expect(rest).toEqual([]);
    expectStopLine(run, stopped);
    const [, shown = ""] = run.stdout.split(
      "What blocks this machine after the stop:\n",
    );
    expect(shown).toContain(`${STEPS.moveAside(skill)}\n`);
    expect(shown).toContain("blocking issues: 1;");
    expect(shown).not.toContain("drift (sync fixes these)");
    expect(record).toMatchObject({
      status: 3,
      stop: stopped.slice("Sync stopped: ".length),
      report: { blockingIssues: 1 },
    });
    expect(dig(record, "report", "attention")).toContainEqual(
      expect.objectContaining({ kind: "local-edit", entry: "loose" }),
    );
    fs.renameSync(skill, path.join(d.home, "aside"));
    const next = d.run(["--apply"], d.hosts);
    expect(next.stderr).not.toContain("Sync stopped");
    expect(next.code).toBe(0);
  },
);

test.skipIf(process.platform === "win32")(
  "a sync whose second plan fails still says first what stopped it",
  () => {
    const { file, run, record } = deviceThatChanges(({ privateRoot }) => [
      path.join(privateRoot, "..", "config", "pstack", "runtime.toml"),
      "spawn_overrides = \n",
    ]);
    expect(run.code).toBe(0);
    const stop = run.stderr.trimEnd().slice("Sync stopped: ".length);
    expect(run.stderr).toBe(`Sync stopped: ${stop}\n`);
    expect(stop).toContain(path.basename(file));
    expect(run.stdout).toStartWith("Sync could not plan again after the stop,");
    expect(run.stdout).not.toContain("What blocks this machine");
    expectStopLine(run, `Sync stopped: ${stop}`);
    // The counts from before the stop would say that nothing blocks.
    expect(record).toMatchObject({ status: 3, stop });
    expect(dig(record, "report")).toBeUndefined();
    expect(dig(record, "timings", "planMs")).toBeGreaterThanOrEqual(0);
  },
);

test.skipIf(process.platform === "win32")(
  "a sync that stops when nothing blocks the machine does not read as one that ran through",
  () => {
    const { run, record } = deviceThatChanges(skillWritten("Released.\n"));
    expect(run.stderr).toStartWith(PLANNED);
    expect(run.stdout).toStartWith(
      "A new plan after the stop finds nothing that blocks this machine, and ",
    );
    expectStopLine(run, run.stderr.trimEnd());
    expect(record).toMatchObject({ status: 3, report: { blockingIssues: 0 } });
  },
);

test.skipIf(process.platform === "win32")(
  "a sync with --json that stops prints the new plan as JSON",
  () => {
    const { run } = deviceThatChanges(
      skillWritten("Written during the sync.\n"),
      "--json",
    );
    expect(run.stderr).toStartWith(PLANNED);
    const shown: unknown = JSON.parse(run.stdout);
    expect(dig(shown, "exit")).toBe(3);
    expect(dig(shown, "differences")).toContainEqual(
      expect.objectContaining({ kind: "local-edit" }),
    );
  },
);

test.skipIf(process.platform === "win32")(
  "the exit in the JSON of sync and drift is the code that the process exits with",
  () => {
    const d = deviceWithSeats();
    write(d.models, seats("gpt-5.3-codex"));
    const codes = (name: "sync" | "drift", ...flags: ReadonlyArray<string>) => {
      const { code, stdout } = d.command(name, [...flags, "--json"], d.hosts);
      const shown: unknown = JSON.parse(stdout);
      return [code, dig(shown, "exit")];
    };
    expect(codes("sync", "--check")).toEqual([1, 1]);
    expect(codes("sync", "--candidate")).toEqual([0, 0]);
    expect(codes("sync", "--apply")).toEqual([0, 0]);
    // Sync leaves alone a skill that no entry names, and what the signed-out Codex didn't answer. Drift counts both.
    write(
      path.join(d.home, ".agents", "skills", "mine", "SKILL.md"),
      "Mine.\n",
    );
    expect(codes("sync", "--check")).toEqual([0, 0]);
    expect(codes("drift")).toEqual([3, 3]);
  },
);

test.skipIf(process.platform === "win32")(
  "a fault of the setup stops a sync, both in the release and in what is installed",
  () => {
    const d = deviceWithSeats();
    const { hosts } = d;
    const wrong = "Unconfirmed Claude alias for claude-code/reviewer: opuss";
    const right = seats("gpt-5.3-codex");
    write(d.models, right);
    expect(d.run(["--apply"], hosts).code).toBe(0);
    write(d.models, seats("gpt-5.3-codex", "opuss"));
    const applied = d.run(["--apply"], hosts);
    expect(applied.code).toBe(3);
    expect(applied.stderr).toContain(wrong);
    expect(fs.readFileSync(d.installed, "utf8")).toBe(right);

    write(d.models, right);
    d.resolveSpawnOverride(false);
    const unresolved =
      "Codex did not resolve the requested spawn override setting";
    const checked = d.run(["--check"], hosts);
    expect(checked.code).toBe(3);
    expect(checked.stdout).toContain(unresolved);
    expect(checked.stdout).toContain("blocking issues: 1;");
    const candidate = d.run(["--candidate"], hosts);
    expect(candidate.code).toBe(3);
    expect(candidate.stderr).toContain(`Sync stopped: ${unresolved}`);
  },
);

test.skipIf(process.platform === "win32")(
  "sync installs a models file whose model this account lacks, and a candidate stops only when it edits that file",
  () => {
    const d = deviceWithSeats();
    const { hosts, models } = d;
    const name = (model: string) => write(models, seats(model));
    name("gpt-5.4");
    const ending = path.join(d.home, "ending.json");
    const neverInstalled = d.run(["--candidate"], hosts);
    expect(neverInstalled.code).toBe(3);
    expect(neverInstalled.stderr).toContain(
      "Sync stopped: Missing Codex model for codex/worker: gpt-5.4@high",
    );
    d.run(["--apply", "--ending", ending], hosts);
    expect(fs.readFileSync(d.installed, "utf8")).toBe(
      fs.readFileSync(models, "utf8"),
    );
    const recorded = fs.readFileSync(ending, "utf8");
    expect(JSON.parse(recorded)).toMatchObject({
      status: 0,
      report: { managedChanges: 0, blockingIssues: 0 },
    });
    expect(recorded).toContain(
      "Missing Codex model for codex/worker: gpt-5.4@high",
    );

    const unedited = d.run(["--candidate"], hosts);
    expect([unedited.code, unedited.stderr]).toEqual([0, ""]);
    expect(unedited.stdout).toContain("Missing Codex model for codex/worker");
    name("gpt-5.5-misspelled");
    const edited = d.run(["--candidate"], hosts);
    expect(edited.code).toBe(3);
    expect(edited.stderr).toContain(
      "Sync stopped: Missing Codex model for codex/worker: gpt-5.5-misspelled@high",
    );
  },
);

test.skipIf(process.platform === "win32")(
  "a Codex that can't load its workspace's policy doesn't stop a sync, and one that refuses config.toml does",
  () => {
    const d = deviceWithSeats();
    const { hosts } = d;
    const ending = path.join(d.home, "ending.json");
    const rules = path.join(d.home, ".codex", "AGENTS.md");
    write(d.models, seats("gpt-5.3-codex"));
    expect(d.run(["--apply"], hosts).code).toBe(0);
    write(path.join(d.privateRoot, "rules", "AGENTS.md"), "Newer rules.\n");

    // A mistake that only Codex finds, because the file itself is right TOML.
    const config = path.join(d.home, ".codex", "config.toml");
    const right = fs.readFileSync(config, "utf8");
    write(config, `model = 3\n${right}`);
    d.failToLoadConfig(
      `${config}:1:9: invalid type: integer \`3\`, expected a string`,
    );
    const broken = d.run(["--apply"], hosts);
    expect(broken.code).toBe(3);
    expect(broken.stdout).toContain(
      "Runtime configuration validation failed: Codex refused config/read (code -32603)",
    );
    expect(broken.stdout).not.toContain("not checked");
    expect(fs.readFileSync(rules, "utf8")).toBe("Shared rules.\n");

    write(config, right);
    const models = write(d.models, seats("gpt-5.3-codex", "sonnet"));
    const expired =
      "Your access token could not be refreshed because your refresh token has expired. Please log out and sign in again.";
    d.failToLoadConfig(expired);
    // A release that edits the models file stops only over its models.
    expect(d.run(["--candidate"], hosts).code).toBe(0);
    signedOutCodex(d.home, {}, expired);
    const noModels = d.run(["--candidate"], hosts);
    expect(noModels.code).toBe(3);
    expect(noModels.stderr).toContain("Codex refused model/list");
    d.failToLoadConfig(expired);
    d.run(["--apply", "--ending", ending], hosts);
    expect(fs.readFileSync(rules, "utf8")).toBe("Newer rules.\n");
    expect(fs.readFileSync(d.installed, "utf8")).toBe(
      fs.readFileSync(models, "utf8"),
    );
    const recorded = fs.readFileSync(ending, "utf8");
    expect(JSON.parse(recorded)).toMatchObject({
      status: 0,
      report: {
        managedChanges: 0,
        blockingIssues: 0,
        attention: [{ kind: "unread" }, { kind: "unread" }],
      },
    });
    expect(recorded).toContain(
      `Codex can't load its workspace's policy: ${expired}`,
    );
    expect(recorded).toContain(
      "Codex refused config/read because it can't load its workspace's policy",
    );
  },
);

test.skipIf(process.platform === "win32")(
  "sync --apply installs the release while ChatGPT rejects Codex's sign-in, and reports what it could not check",
  () => {
    const d = device();
    const codex = signedOutCodex(d.home);
    const ending = path.join(d.home, "ending.json");
    d.run(["--apply", "--ending", ending], {
      CODEX_CLI: codex,
      CLAUDE_CLI: codex,
    });
    // Codex keeps the sign-in there.
    expect(fs.statSync(path.join(d.home, ".codex")).mode & 0o777).toBe(0o700);
    expect(
      fs.readFileSync(path.join(d.home, ".codex", "AGENTS.md"), "utf8"),
    ).toBe("Shared rules.\n");
    const recorded = fs.readFileSync(ending, "utf8");
    expect(JSON.parse(recorded)).toMatchObject({
      status: 0,
      report: {
        managedChanges: 0,
        blockingIssues: 0,
        attention: [{ step: "sync", kind: "unread" }],
      },
    });
    expect(recorded).toContain("401 Unauthorized");
  },
);

test.skipIf(process.platform === "win32")(
  "a profile that lists no apps neither runs nor changes the ones it finds",
  () => {
    const d = device();
    write(
      path.join(d.publicRoot, "profiles", "server.toml"),
      `platform = "${process.platform === "darwin" ? "macos" : "linux"}"\ncapabilities = []\nharnesses = []\n`,
    );
    const ran = path.join(d.home, "ran");
    const fake = write(
      path.join(d.home, "host"),
      `#!/bin/sh
touch '${ran}'
echo '{"installed":[],"available":[]}'
`,
    );
    fs.chmodSync(fake, 0o700);
    const hosts = { CODEX_CLI: fake, CLAUDE_CLI: fake };
    const server = ["--profile", "server"];
    for (const run of [
      d.run(["--apply", ...server], hosts),
      d.command("drift", server, hosts),
    ]) {
      expect(run.stdout).toContain("In step. No differences.");
      expect(run.code).toBe(0);
    }
    expect(fs.existsSync(ran)).toBe(false);
    expect(fs.existsSync(path.join(d.home, ".codex"))).toBe(false);
    expect(fs.existsSync(path.join(d.home, ".claude"))).toBe(false);
  },
);

describe.skipIf(process.platform === "win32")("dotfiles sync --check", () => {
  test("prints the plan, the note count and the summary, and exits 2 for its blockers", () => {
    const d = device();
    const out = d.run(["--check"]);
    const lines = out.stdout.split("\n");
    expect(lines[2]).toMatch(/^device {7}(linux|wsl|macos) · $/u);
    expect([
      out.code,
      out.stderr,
      [...lines.slice(0, 2), ...lines.slice(3)],
    ]).toEqual([
      2,
      "",
      [
        `description  public  ${d.publicRoot} 0 entries`,
        `             private ${d.privateRoot} 0 entries`,
        "compared      · 0 trees verified",
        "",
        ...ATTENTION,
        "",
        "notes (not differences; --notes lists each)",
        "  none",
        SUMMARY,
        "",
      ],
    ]);
  });

  test("with --notes lists the notes in full under their own heading", () => {
    const d = device();
    const out = d.run(["--check", "--notes"]);
    const lines = out.stdout.split("\n");
    expect(out.code).toBe(2);
    expect(lines.slice(-5)).toEqual(["", "notes", "  none", SUMMARY, ""]);
  });

  test("reports the blocked plan and its attention rows in the sync ending", () => {
    const d = device();
    const file = path.join(d.home, "ending.json");
    const out = d.run(["--apply", "--ending", file]);
    expect(out.code).toBe(0);
    const ending: unknown = JSON.parse(fs.readFileSync(file, "utf8"));
    expect(ending).toMatchObject({
      status: 3,
      report: {
        managedChanges: 0,
        blockingIssues: 2,
        summary: SUMMARY,
        attention: [
          { step: "sync", kind: "host-absent", host: "claude" },
          { step: "sync", kind: "host-absent", host: "codex" },
        ],
      },
    });
    expect(dig(ending, "stop")).toContain("Sync is blocked by");
  });

  test("refuses a device that installs from another checkout, and plans on one that installs from this one", () => {
    const d = device();
    const other = path.join(path.dirname(d.engine), "installed");
    write(
      path.join(d.home, ".claude", "plugins", "known_marketplaces.json"),
      JSON.stringify({
        "personal-collections": {
          source: { source: "directory", path: path.join(other, "claude") },
        },
      }),
    );
    const refused = d.run(["--check"]);
    expect([refused.code, refused.stdout, refused.stderr]).toEqual([
      3,
      "",
      `Sync stopped: this device installs from the checkout at ${other}, whose plugin builds this engine at ${d.engine} cannot see · ${STEPS.thatCheckout()}\n`,
    ]);
    write(
      path.join(d.home, ".claude", "plugins", "known_marketplaces.json"),
      JSON.stringify({
        "personal-collections": {
          source: {
            source: "directory",
            path: path.join(d.engine, "claude"),
          },
        },
      }),
    );
    expect(d.run(["--check"]).code).toBe(2);
  });

  test("stops before it plans when CODEX_HOME is a linked shadow profile (test_a_linked_shadow_agent_home_stops_the_sync_with_an_actionable_message)", () => {
    const d = device();
    const real = write(path.join(d.home, "real", "config.toml"), "");
    const shadow = path.join(d.home, "shadow");
    fs.mkdirSync(shadow);
    fs.symlinkSync(real, path.join(shadow, "config.toml"));
    const out = d.run(["--check"], { CODEX_HOME: shadow });
    expect(out.code).toBe(3);
    expect(out.stdout).toBe("");
    expect(out.stderr).toContain("is a linked shadow profile");
    expect(out.stderr).toContain("env -u CODEX_HOME -u CLAUDE_CONFIG_DIR");
  });

  test.skipIf(
    REAL_CODEX === null || GIT === null || process.platform === "win32",
  )(
    "keeps planted edits in a fresh Git marketplace clone and plugin cache through sync --check with real Codex",
    () => {
      const d = device();
      const codexHome = path.join(d.home, ".codex");
      const srcRepo = path.join(d.home, "src-mp");
      const bareRepo = path.join(d.home, "bare-mp.git");
      const cloneDir = path.join(
        codexHome,
        ".tmp",
        "marketplaces",
        "test-git-mp",
      );
      write(
        path.join(srcRepo, ".agents", "plugins", "marketplace.json"),
        JSON.stringify({
          name: "test-git-mp",
          interface: { displayName: "Test Git MP" },
          plugins: [
            {
              name: "demo",
              source: { source: "local", path: "./plugins/demo" },
              policy: {
                installation: "AVAILABLE",
                authentication: "ON_INSTALL",
              },
              category: "Developer Tools",
            },
          ],
        }),
      );
      write(
        path.join(srcRepo, "plugins", "demo", ".codex-plugin", "plugin.json"),
        JSON.stringify({
          name: "demo",
          version: "1.0.0",
          description: "Demo",
        }),
      );
      write(
        path.join(srcRepo, "plugins", "demo", "skills", "hello", "SKILL.md"),
        "---\nname: hello\ndescription: demo\n---\nHello\n",
      );
      write(
        path.join(srcRepo, "plugins", "demo", "hooks", "hooks.json"),
        JSON.stringify({
          hooks: {
            SessionStart: [
              { hooks: [{ type: "command", command: "echo ok" }] },
            ],
          },
        }),
      );

      gitIn(srcRepo, "init", "-b", "main");
      gitIn(srcRepo, "config", "user.email", "test@example.invalid");
      gitIn(srcRepo, "config", "user.name", "Test");
      gitIn(srcRepo, "add", ".");
      gitIn(srcRepo, "commit", "-m", "init");
      gitIn(d.home, "clone", "--bare", srcRepo, bareRepo);
      fs.mkdirSync(path.dirname(cloneDir), { recursive: true });
      gitIn(d.home, "clone", bareRepo, cloneDir);

      // Matches what `codex plugin marketplace add` leaves before app-server's first auto-upgrade:
      // a configured Git marketplace without `.codex-marketplace-install.json`.
      write(
        path.join(codexHome, "config.toml"),
        `[marketplaces.test-git-mp]\nsource_type = "git"\nsource = '${bareRepo}'\n`,
      );

      if (REAL_CODEX === null || GIT === null) {
        throw new Error("codex and git are required for this test");
      }
      const pathDirs = [
        path.dirname(REAL_CODEX),
        ...(NODE !== null ? [path.dirname(NODE)] : []),
        path.dirname(process.execPath),
        path.dirname(GIT),
        "/usr/bin",
        "/bin",
      ];
      const codexEnv = {
        HOME: d.home,
        CODEX_HOME: codexHome,
        XDG_CONFIG_HOME: path.join(d.home, ".config"),
        XDG_CACHE_HOME: path.join(d.home, ".cache"),
        XDG_DATA_HOME: path.join(d.home, ".local", "share"),
        XDG_STATE_HOME: path.join(d.home, ".local", "state"),
        PATH: pathDirs.join(path.delimiter),
      };
      const addPlug = Bun.spawnSync(
        [REAL_CODEX, "plugin", "add", "demo@test-git-mp", "--json"],
        { cwd: d.home, env: codexEnv, stdout: "pipe", stderr: "pipe" },
      );
      expect(addPlug.exitCode).toBe(0);

      const plantedClone = write(
        path.join(cloneDir, "PLANTED.txt"),
        "user edit in clone\n",
      );
      const plantedCache = write(
        path.join(
          codexHome,
          "plugins",
          "cache",
          "test-git-mp",
          "demo",
          "1.0.0",
          "PLANTED_CACHE.txt",
        ),
        "user edit in cache\n",
      );

      // Relay the real Codex app-server and hold the first RPC answer until Codex finishes
      // either its background refresh (removing the planted file) or its refresh refusal warning,
      // so the test does not race against fast RPC replies on a fast machine.
      const relay = write(
        path.join(d.home, "codex-relay.ts"),
        `import * as fs from "node:fs";
import { spawn } from "node:child_process";
import * as readline from "node:readline";
if (process.env["CODEX_RELAY_ACTIVE"] === "1") process.exit(99);
const childEnv = { ...process.env, CODEX_RELAY_ACTIVE: "1" };
const args = process.argv.slice(2);
const real = ${JSON.stringify(REAL_CODEX)};
const planted = ${JSON.stringify(plantedClone)};
if (args[0] !== "app-server") {
  const child = spawn(real, args, { env: childEnv, stdio: "inherit" });
  child.on("exit", (code, sig) => process.exit(code ?? (sig ? 1 : 0)));
} else {
  const child = spawn(real, args, { env: childEnv, stdio: ["pipe", "pipe", "inherit"] });
  for (const sig of ["SIGHUP", "SIGINT", "SIGTERM"] as const) {
    process.on(sig, () => { child.kill(sig); });
  }
  process.stdin.pipe(child.stdin!);
  let held: string | null = null;
  let released = false;
  const release = () => {
    if (released) return;
    released = true;
    if (held !== null) {
      process.stdout.write(held + "\\n");
      held = null;
    }
  };
  const poll = setInterval(() => {
    if (!fs.existsSync(planted)) release();
  }, 20);
  const safety = setTimeout(release, 900_000);
  readline.createInterface({ input: child.stdout! }).on("line", (line) => {
    let msg: { id?: unknown; method?: unknown; params?: { message?: unknown } } | null = null;
    try { msg = JSON.parse(line); } catch {}
    if (msg?.method === "warning" && String(msg.params?.message ?? "").includes("test-git-mp")) {
      process.stdout.write(line + "\\n");
      release();
      return;
    }
    if (msg?.id === 2 && !released) {
      held = line;
      if (!fs.existsSync(planted)) release();
      return;
    }
    process.stdout.write(line + "\\n");
  });
  child.on("exit", (code, sig) => {
    clearInterval(poll);
    clearTimeout(safety);
    release();
    process.exit(code ?? (sig ? 1 : 0));
  });
}
`,
      );
      const shim = write(
        path.join(d.home, "codex-real-relay"),
        `#!/bin/sh\nexec '${process.execPath}' --no-env-file '${relay}' "$@"\n`,
      );
      fs.chmodSync(shim, 0o700);

      const out = d.run(["--check"], {
        CODEX_HOME: codexHome,
        CODEX_CLI: shim,
        PATH: pathDirs.join(path.delimiter),
        XDG_CONFIG_HOME: codexEnv.XDG_CONFIG_HOME,
        XDG_CACHE_HOME: codexEnv.XDG_CACHE_HOME,
        XDG_DATA_HOME: codexEnv.XDG_DATA_HOME,
        XDG_STATE_HOME: codexEnv.XDG_STATE_HOME,
      });

      expect(fs.existsSync(plantedClone)).toBe(true);
      expect(fs.readFileSync(plantedClone, "utf8")).toBe(
        "user edit in clone\n",
      );
      expect(fs.existsSync(plantedCache)).toBe(true);
      expect(fs.readFileSync(plantedCache, "utf8")).toBe(
        "user edit in cache\n",
      );
      expect(out.stdout).toContain(
        "The fetched marketplace has local changes for test-git-mp",
      );
    },
  );
});

test.skipIf(REAL_CODEX === null || process.platform === "win32")(
  "a real Codex trusts changed plugin hooks again after sync --apply --renew-hooks, and never for the first time",
  async () => {
    if (REAL_CODEX === null) throw new Error("this test needs Codex");
    const d = device();
    const plugin = path.join(d.engine, "packages", "kit");
    const release = (note: string) => write(path.join(plugin, "n.txt"), note);
    write(
      path.join(plugin, ".codex-plugin", "plugin.json"),
      '{"name":"kit","version":"1.0.0","description":"Kit"}',
    );
    write(
      path.join(plugin, "skills", "one", "SKILL.md"),
      "---\nname: one\ndescription: Do one thing.\n---\nDo it.\n",
    );
    write(
      path.join(plugin, "hooks", "hooks.json"),
      '{"hooks":{"Stop":[{"hooks":[{"type":"command","command":"true"}]}]}}',
    );
    release("first\n");
    write(
      path.join(d.publicRoot, "packages", "kit.toml"),
      `public = true
[source]
local = "packages/kit"
[codex]
install = [{ via = "personal", enabled = true }]
hooks = "trusted"
`,
    );
    const codexHome = path.join(d.home, ".codex");
    write(
      path.join(codexHome, "config.toml"),
      "[features]\nremote_plugin = false\n",
    );
    const claude = write(
      path.join(d.home, "claude"),
      `#!/bin/sh\necho '{"installed":[],"available":[]}'\n`,
    );
    fs.chmodSync(claude, 0o700);
    const env = {
      CODEX_HOME: codexHome,
      CODEX_CLI: REAL_CODEX,
      CLAUDE_CLI: claude,
      PATH: [
        path.dirname(process.execPath),
        ...(NODE === null ? [] : [path.dirname(NODE)]),
        ...(GIT === null ? [] : [path.dirname(GIT)]),
        "/usr/bin",
        "/bin",
      ].join(path.delimiter),
    };
    const { run } = d;
    const apply = () => run(["--apply", "--renew-hooks"], env);
    const hooks = <A>(
      use: (codex: Codex) => Effect.Effect<A, CodexGone | CodexRefused>,
    ) =>
      Effect.runPromise(
        withCodex(
          {
            cli: [REAL_CODEX],
            codexHome,
            env: { ...env, HOME: d.home },
            clientName: "hook_trust_test",
            experimentalApi: true,
            limit: "30 seconds",
          },
          use,
        ),
      );
    const listed = (codex: Codex) =>
      codex
        .ask(hooksList([d.home]))
        .pipe(
          Effect.map(({ data }) =>
            data.flatMap((entry) =>
              entry.hooks.filter(({ source }) => source === "plugin"),
            ),
          ),
        );
    const states = async () =>
      (await hooks(listed)).map(({ trustStatus }) => trustStatus);

    const first = apply();
    expect(first.stdout).toContain("approval");
    expect(first.code).toBe(2);
    expect(await states()).toEqual(["untrusted"]);

    const check = run(["--check", "--renew-hooks"], env);
    expect(check.stderr).toContain("--renew-hooks requires --apply");
    expect(check.code).toBe(2);

    // Somebody trusts the hook in Codex.
    await hooks((codex) =>
      listed(codex).pipe(
        Effect.flatMap((found) =>
          codex.ask(
            configUpsert({
              filePath: path.join(codexHome, "config.toml"),
              keyPath: "hooks.state",
              value: Object.fromEntries(
                found.map(({ key, currentHash = "" }) => [
                  key,
                  { trusted_hash: currentHash },
                ]),
              ),
            }),
          ),
        ),
      ),
    );
    expect(await states()).toEqual(["trusted"]);

    release("second\n");
    const plain = run(["--apply"], env);
    expect(plain.code).toBe(2);
    expect(await states()).toEqual(["modified"]);

    release("third\n");
    const renewed = apply();
    expect(renewed.stderr).toContain(
      "Codex trusts the hooks of kit@personal again",
    );
    expect(renewed.code).toBe(0);
    expect(await states()).toEqual(["trusted"]);
  },
);
