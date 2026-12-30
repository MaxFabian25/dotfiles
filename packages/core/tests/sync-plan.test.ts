// The rows planSync gathers from beyond the accepted installations, which the D3a reviews found no test
// held: the Codex runtime's row and the account homes' mirrors. Then the aligned-build branch of the
// check, which no other test reaches.
import { afterEach, describe, expect, spyOn, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { pathToFileURL } from "node:url";
import { Effect } from "effect";
import {
  AcceptedInstallations,
  EntrySource,
  Install,
  STEPS,
  bindings,
  computeIntent,
  defaultHostProfile,
  image,
  planExitCode,
  projectClaude,
  setupForPlatform,
} from "../src/index.ts";
import type {
  DeviceInfo,
  Observation,
  Package,
  Repo,
  Setup,
} from "../src/index.ts";
import type { RuntimePin } from "../src/runtime-pin.ts";
import {
  applyOwned,
  cleanUp,
  fixture,
  installed,
  lockKit,
  noValidation,
  plan,
  sync,
  tempDir,
  owner,
  write,
} from "./apply-fixtures.ts";
import type { Fixture } from "./apply-fixtures.ts";
import { commit, repository } from "./pull-fixtures.ts";

afterEach(cleanUp);

type Placement = NonNullable<Package["codex"]>;

/** An upstream whose second commit changes the kit's plain file. */
function adaptation(): Placement["adaptation"] {
  const upstream = repository(tempDir("dotfiles-adapted-"), "upstream");
  const base = commit(upstream, "ordinary.txt", "ordinary release bytes\n");
  const adapted = commit(upstream, "ordinary.txt", "adapted bytes\n");
  return {
    repository: pathToFileURL(upstream).href,
    base,
    adapted,
    harness: null,
  };
}

const ACCOUNT_HOMES = [".local/share/orca/codex-accounts/*/home"];

describe("planSync", () => {
  test("lists the Codex runtime's row among the changes", async () => {
    const f = fixture();
    await sync(f);
    const pin: RuntimePin = {
      version: "26.1",
      url: "https://example.invalid/runtime.tar.gz",
      archive: `sha256:${"1".repeat(64)}`,
      archiveBytes: 1,
      tree: `sha256:${"2".repeat(64)}`,
      treeBytes: 1,
      plugins: [],
      target: "linux-x64",
    };
    f.setup = { ...f.setup, runtime: [pin] };
    const current = await plan(f);
    expect(planExitCode(current)).toBe(1);
    expect(
      current.changes.map((d) => [d.kind, d.key?.surface, d.key?.subject]),
    ).toEqual([["missing", "marketplace", "openai-primary-runtime"]]);
  });

  const outside = [
    Install.MarketplaceInstall({ marketplace: "skills", enabled: true }),
  ];
  /** The kit without anything that changes its release, and then with this change. */
  function planned(change: (kit: Package, codex: Placement) => Package) {
    const f = fixture();
    const kit = f.setup.packages["kit"];
    if (!kit?.codex) throw new Error("no kit");
    const codex = { ...kit.codex, installs: outside };
    lockKit(f, change({ ...kit, toolNotes: "audit", codex }, codex));
    return f;
  }
  const replacement = (replace: string) => ({
    path: "ordinary.txt",
    find: "ordinary",
    replace,
    windowsOnly: false,
  });
  const blockers = async (f: Fixture) =>
    (await plan(f)).blocked.map((d) => [d.kind, d.entry?.name, d.detail]);
  const refused = [
    [
      "refused",
      "kit",
      `plugin:codex:kit@skills: its install overlay changes the plugin, and Codex would replace that adapted build with the skills marketplace's release whenever a client lists plugins, because sync points only the personal marketplace at adapted builds; install it with via = "personal", or drop the overlay · ${STEPS.newerRelease()}`,
    ],
  ];

  test.each<[string, (kit: Package, codex: Placement) => Package]>([
    ["an explicit skill", (kit) => ({ ...kit, modes: { one: "explicit" } })],
    ["a tool note", (kit) => ({ ...kit, toolNotes: "apply" })],
    [
      "a replacement",
      (kit, codex) => ({
        ...kit,
        codex: {
          ...codex,
          replace: [replacement("adapted")],
        },
      }),
    ],
    [
      "an adaptation",
      (kit, codex) => ({
        ...kit,
        codex: { ...codex, adaptation: adaptation() },
      }),
    ],
  ])(
    "refuses %s on a Codex plugin from another marketplace than personal",
    async (_what, change) => {
      const f = planned(change);
      const files = () =>
        new Set(fs.readdirSync(f.dir, { recursive: true, encoding: "utf8" }));
      const before = files();
      const temporary = spyOn(os, "tmpdir").mockReturnValue(f.dir);
      try {
        expect(await blockers(f)).toEqual(refused);
        expect(temporary).toHaveBeenCalled();
      } finally {
        temporary.mockRestore();
      }
      // A check-only sync leaves nothing behind.
      expect(files()).toEqual(before);
    },
  );

  test.each<[string, (kit: Package, codex: Placement) => Package]>([
    ["no overlay", (kit) => kit],
    [
      "a replacement that its release already holds",
      (kit, codex) => ({
        ...kit,
        codex: { ...codex, replace: [replacement("release")] },
      }),
    ],
    ["a skill that is off", (kit) => ({ ...kit, modes: { one: "off" } })],
    [
      "an explicit skill from the personal marketplace",
      (kit, codex) => ({
        ...kit,
        modes: { one: "explicit" },
        codex: {
          ...codex,
          installs: [
            Install.EngineInstall({ enabled: true, keepCurrent: false }),
          ],
        },
      }),
    ],
  ])("lets a Codex plugin with %s through", async (_what, change) => {
    const current = await plan(planned(change));
    expect(current.blocked).toEqual([]);
    expect(current.changes.map((d) => d.key?.surface)).toContain("tree");
  });

  /** The kit from a repository that isn't there, and its row in the plan. */
  function unfetched() {
    const f = planned((kit) => kit);
    const { kit } = f.setup.packages;
    const lock = f.setup.lock["kit"];
    if (kit === undefined || lock === undefined) throw new Error("no kit");
    const url = pathToFileURL(path.join(f.dir, "gone")).href;
    const repo: Repo = {
      entryKind: "repo",
      name: "skills",
      visibility: "public",
      note: "",
      url,
      commit: "1".repeat(40),
      codex: null,
      claude: null,
    };
    const source = EntrySource.RepoSource({
      repo: "skills",
      path: null,
      imports: {},
    });
    const fetched = { ...kit, source };
    const repos = { skills: repo };
    f.setup = {
      ...f.setup,
      repos,
      packages: { kit: fetched },
      lock: {
        ...f.setup.lock,
        kit: { ...lock, intent: computeIntent(fetched, repos) },
      },
    };
    return f;
  }
  const plansIn = (dir: string) =>
    fs.readdirSync(dir).filter((name) => name.startsWith("dotfiles-plan-"));
  /** The rows of a plan whose temporary folder can't be removed again. */
  async function unremoved(f: Fixture) {
    const temporary = spyOn(os, "tmpdir").mockReturnValue(f.dir);
    const { rmSync } = fs;
    const remove = spyOn(fs, "rmSync").mockImplementation((target, options) => {
      if (path.basename(String(target)).startsWith("dotfiles-plan-")) {
        throw Object.assign(
          new Error(`EACCES: permission denied, rm '${String(target)}'`),
          { code: "EACCES", path: String(target) },
        );
      }
      rmSync(target, options);
    });
    try {
      return await blockers(f);
    } finally {
      remove.mockRestore();
      temporary.mockRestore();
    }
  }

  test("says where a temporary folder stays that a plan can't remove, beside why its build failed", async () => {
    const stays = (f: Fixture) =>
      `a temporary folder of this plan stays in ${fs.realpathSync(f.dir)}: `;
    const built = planned((kit) => kit);
    const [[kind, , detail = ""] = []] = await unremoved(built);
    expect(kind).toBe("incomplete");
    expect(detail).toContain(stays(built));
    expect(detail).toContain("[temporary folder]");
    expect(detail).not.toContain("dotfiles-plan-");
    expect(plansIn(built.dir)).toHaveLength(1);

    const failed = unfetched();
    const [[, , both = ""] = []] = await unremoved(failed);
    expect(both).toContain(stays(failed));
    expect(both).toContain("git fetch failed in [temporary folder]");
    expect(both).not.toContain("dotfiles-plan-");
  });

  test("blocks a Codex plugin from another marketplace whose source can't be fetched, and leaves no folder", async () => {
    const f = unfetched();
    const temporary = spyOn(os, "tmpdir").mockReturnValue(f.dir);
    const rows = await blockers(f).finally(() => {
      temporary.mockRestore();
    });
    expect(plansIn(f.dir)).toEqual([]);
    const [[kind, entry, detail] = []] = rows;
    expect([kind, entry]).toEqual(["incomplete", "kit"]);
    expect(detail).toStartWith(
      "plugin:codex:kit@skills: git fetch failed in [temporary folder]",
    );
    expect(detail).toContain(
      `does not appear to be a git repository · ${STEPS.fixSaid("Git")}\n`,
    );
    expect(detail).not.toContain("dotfiles-plan-");
    // A pull tells a new stop from the last one by these words.
    expect(await blockers(f)).toEqual(rows);
  });

  test("keeps the reason why a plugin can't be read, also when its overlay is refused", async () => {
    const f = planned((kit) => ({ ...kit, toolNotes: "apply" }));
    const receipt = owner(f).receiptPath("plugin:codex:kit@skills");
    write(receipt, "{");
    const rows = (await blockers(f)).filter(([, entry]) => entry === "kit");
    const [[kind, , detail] = [], ...others] = rows;
    expect([kind, others]).toEqual(["incomplete", []]);
    expect(detail).toContain(receipt);
  });

  test("builds a Codex plugin from another marketplace only until it is in step", async () => {
    const f = planned((kit) => kit);
    const temporary = spyOn(os, "tmpdir").mockReturnValue(
      path.join(f.dir, "no-such-folder"),
    );
    try {
      const [[kind, , detail] = []] = await blockers(f);
      expect(kind).toBe("incomplete");
      expect(detail).toContain("no-such-folder");
      // As `codex plugin add` leaves it.
      fs.cpSync(
        f.kitSource,
        path.join(f.roots.codexHome, "plugins/cache/skills/kit/1.0.0"),
        { recursive: true },
      );
      applyOwned(f);
      const current = await plan(f);
      expect([current.blocked, current.changes]).toEqual([[], []]);
    } finally {
      temporary.mockRestore();
    }
  });

  test("covers only the account homes that are listed, and takes no other device's file (test_a_plan_covers_only_the_account_homes_the_device_file_lists)", async () => {
    const f = fixture();
    await sync(f);
    const profile = path.join(
      f.roots.home,
      ".local/share/orca/codex-accounts/account/home",
    );
    fs.cpSync(
      installed(f) ?? "",
      path.join(profile, "plugins/cache/personal/kit/0.9.0"),
      { recursive: true },
    );
    write(
      path.join(profile, "config.toml"),
      '[plugins."kit@personal"]\nenabled = true\n',
    );
    const unlisted = await plan(f);
    expect([unlisted.profileMirrors, planExitCode(unlisted)]).toEqual([[], 0]);
    f.setup = { ...f.setup, accountHomes: { linux: ACCOUNT_HOMES } };
    const listed = await plan(f);
    expect(listed.profileMirrors.map((mirror) => mirror.profile)).toEqual([
      profile,
    ]);
    expect(planExitCode(listed)).toBe(1);
    expect(listed.changes.map((d) => [d.kind, d.detail])).toEqual([
      [
        "tree",
        `${profile}: kit@personal ${path.basename(installed(f) ?? "")} from ~/.codex`,
      ],
    ]);
    // A Linux device takes no homes from WSL's device file.
    f.setup = { ...f.setup, accountHomes: { wsl: ACCOUNT_HOMES } };
    expect((await plan(f)).profileMirrors).toEqual([]);
  });

  test("an account home holding an earlier version folder's copy is brought up to date (test_an_account_home_holding_an_earlier_version_folder_s_copy_is_brought_up_to_date)", async () => {
    const f = fixture();
    await sync(f);
    const earlier = installed(f) ?? "";
    const profile = path.join(
      f.roots.home,
      ".local/share/orca/codex-accounts/account/home",
    );
    const copy = path.join(profile, "plugins/cache/personal/kit/1.0.0");
    fs.cpSync(earlier, copy, { recursive: true });
    write(
      path.join(profile, "config.toml"),
      '[plugins."kit@personal"]\nenabled = true\n',
    );
    f.setup = {
      ...f.setup,
      noteRules: [{ match: "Read", note: "use the first reader" }],
      accountHomes: { linux: ACCOUNT_HOMES },
    };
    expect(planExitCode((await sync(f)).plan)).toBe(0);
    const now = path.basename(installed(f) ?? "");
    // Under the name of the folder ~/.codex loads, which the catalog's source gives as its version.
    expect(fs.readdirSync(path.dirname(copy))).toEqual([now]);
    expect(
      fs.readFileSync(
        path.join(path.dirname(copy), now, "skills/one/SKILL.md"),
        "utf8",
      ),
    ).toContain("use the first reader");
  });

  test("an account home that only the host profile lists is brought up to date", async () => {
    const f = fixture();
    await sync(f);
    const home = path.join(
      f.roots.home,
      ".local/share/orca/codex-accounts/account/home",
    );
    const copy = path.join(home, "plugins/cache/personal/kit/0.9.0");
    fs.cpSync(installed(f) ?? "", copy, { recursive: true });
    write(
      path.join(home, "config.toml"),
      '[plugins."kit@personal"]\nenabled = true\n',
    );
    const profile = defaultHostProfile("linux", false, undefined, {
      accountHomes: ACCOUNT_HOMES,
    });
    const reviewed = await plan(f, profile);
    expect(planExitCode(reviewed)).toBe(1);
    await sync(f, reviewed);
    expect(fs.readdirSync(path.dirname(copy))).toEqual([
      path.basename(installed(f) ?? ""),
    ]);
    expect(planExitCode(await plan(f, profile))).toBe(0);
  });

  test("an account home whose cache is linked to ~/.codex's needs no copy (test_an_account_home_whose_cache_is_linked_to_codex_home_s_needs_no_copy)", async () => {
    const f = fixture();
    await sync(f);
    const profile = path.join(
      f.roots.home,
      ".local/share/orca/codex-accounts/account/home",
    );
    fs.mkdirSync(path.join(profile, "plugins"), { recursive: true });
    fs.symlinkSync(
      path.join(f.roots.codexHome, "plugins/cache"),
      path.join(profile, "plugins/cache"),
    );
    write(
      path.join(profile, "config.toml"),
      '[plugins."kit@personal"]\nenabled = true\n',
    );
    f.setup = { ...f.setup, accountHomes: { linux: ACCOUNT_HOMES } };
    const current = await plan(f);
    expect([
      planExitCode(current),
      current.profileMirrors,
      current.blocked,
    ]).toEqual([0, [], []]);
  });
});

// A device whose only package is an aligned build Claude Code loads from the codex-aligned catalog.
function aligned() {
  const f = fixture({ plugin: false });
  const home = f.roots.home;
  const build = path.join(
    f.roots.claudeHome,
    "marketplaces/codex-aligned/plugins/kit/1.0.0",
  );
  write(path.join(build, ".claude-plugin/plugin.json"), '{"name":"kit"}');
  write(path.join(build, "skills/one/SKILL.md"), "Aligned.\n");
  const pkg: Package = {
    entryKind: "package",
    name: "kit",
    visibility: "public",
    note: "",
    source: EntrySource.LocalSource({
      path: "owned/kit",
      digest: f.roots.treeDigestSync(f.kitSource),
      variants: {},
    }),
    modes: {},
    toolNotes: "audit",
    codex: null,
    claude: {
      installs: [
        Install.AlignedInstall({
          enabled: true,
          agents: null,
          keepCurrent: false,
        }),
      ],
      modes: {},
      windowsReplace: [],
      replace: [],
    },
    platforms: new Set(),
    forbid: [],
  };
  const setup: Setup = {
    ...f.setup,
    packages: { kit: pkg },
    loose: {},
    rules: null,
    lock: {
      kit: {
        intent: computeIntent(pkg, {}),
        trees: {
          claude: { version: "1.0.0", digest: f.roots.treeDigestSync(build) },
        },
        roles: {},
        placements: {},
        hooks: 0,
      },
    },
  };
  const device: DeviceInfo = {
    ...f.device,
    hosts: [{ host: "claude", cli: ["claude"] }],
  };
  const observation: Observation = {
    host: "claude",
    version: "claude 1.0.0",
    facts: new Map(projectClaude(setupForPlatform(setup, "linux"))),
    offered: new Set(),
    notes: [],
    unknown: [],
    details: new Map(),
  };
  const owner = new AcceptedInstallations(setup, device, {
    configurations: false,
  });
  const identity = "plugin:claude:kit@codex-aligned";
  const artifact = owner
    .artifacts({ claude: observation })
    .find((item) => item.identity === identity);
  if (artifact === undefined) {
    throw new Error("no aligned artifact");
  }
  const check = () =>
    Effect.runPromise(
      owner.inspect({ claude: observation }, noValidation),
    ).then((result) => result.differences.map((d) => `${d.kind} ${d.detail}`));
  const accepted = {
    path: build,
    image: image(build),
    intent: artifact.intent,
    bindings: bindings(artifact.aliases),
    provenance: artifact.provenance,
    delivery: "directory",
  };
  const receipt = owner.receiptPath(identity);
  const save = (value: unknown) => write(receipt, JSON.stringify(value));
  return { home, build, identity, check, accepted, receipt, save };
}

describe("an aligned build", () => {
  test("whose receipt accepted it where the catalog loads it is in step", async () => {
    const a = aligned();
    a.save({
      schema: 1,
      identity: a.identity,
      accepted: a.accepted,
      pending: null,
    });
    expect(await a.check()).toEqual([]);
  });

  test("without a receipt, or accepted from an earlier engine's cache, is accepted where it is loaded", async () => {
    const a = aligned();
    expect(await a.check()).toEqual([
      `changed ${a.identity}: Verify and accept the catalog-selected aligned build`,
    ]);
    const { delivery: _cache, ...legacy } = a.accepted;
    a.save({
      schema: 1,
      identity: a.identity,
      accepted: legacy,
      pending: null,
    });
    expect(await a.check()).toEqual([
      `changed ${a.identity}: Verify and accept the catalog-selected aligned build`,
    ]);
  });

  test("whose earlier accepted folder was edited blocks", async () => {
    const a = aligned();
    const earlier = path.join(path.dirname(a.build), "0.9.0");
    fs.cpSync(a.build, earlier, { recursive: true });
    a.save({
      schema: 1,
      identity: a.identity,
      accepted: { ...a.accepted, path: earlier, image: image(earlier) },
      pending: null,
    });
    expect(await a.check()).toEqual([
      `changed ${a.identity}: Verify and accept the catalog-selected aligned build`,
    ]);
    write(path.join(earlier, "skills/one/SKILL.md"), "My edit.\n");
    expect(await a.check()).toEqual([
      `local-edit ${a.identity}: Previously accepted aligned content was edited: ${earlier} · ${STEPS.moveBuild(earlier)}`,
    ]);
  });

  test("edited where it is loaded blocks", async () => {
    const a = aligned();
    a.save({
      schema: 1,
      identity: a.identity,
      accepted: a.accepted,
      pending: null,
    });
    write(path.join(a.build, "skills/one/SKILL.md"), "My edit.\n");
    expect(await a.check()).toEqual([
      `local-edit ${a.identity}: Previously accepted aligned content was edited: ${a.build} · ${STEPS.moveBuild(a.build)}`,
    ]);
  });

  // The other half of the in-place pending exception: plugins are tested in accepted-installations.test.ts.
  test("whose receipt records a pending in-place replacement is not recovered", async () => {
    const a = aligned();
    const work = path.join(
      path.dirname(a.build),
      `.sync-1.0.0-${"c".repeat(32)}`,
    );
    a.save({
      schema: 1,
      identity: a.identity,
      accepted: a.accepted,
      pending: {
        before: a.accepted.image,
        before_path: a.build,
        bindings: a.accepted.bindings,
        destination_before: a.accepted.image,
        target: a.accepted,
        staged: path.join(work, "staged"),
        displaced: path.join(work, "displaced"),
        swap_before: a.accepted.image,
      },
    });
    const [row, ...more] = await a.check();
    expect(more).toEqual([]);
    expect(row).toStartWith(
      `incomplete ${a.identity}: its receipt records an in-place plugin replacement`,
    );
  });
});
