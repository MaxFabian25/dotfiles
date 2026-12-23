// The rows planSync gathers from beyond the accepted installations, which the D3a reviews found no test
// held: the Codex runtime's row and the account homes' mirrors. Then the aligned-build branch of the
// check, which no other test reaches.
import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { Effect } from "effect";
import {
  AcceptedInstallations,
  EntrySource,
  Install,
  bindings,
  computeIntent,
  defaultHostProfile,
  image,
  planExitCode,
  projectClaude,
  setupForPlatform,
} from "../src/index.ts";
import type { DeviceInfo, Observation, Package, Setup } from "../src/index.ts";
import type { RuntimePin } from "../src/runtime-pin.ts";
import {
  cleanUp,
  fixture,
  installed,
  noValidation,
  plan,
  sync,
  write,
} from "./apply-fixtures.ts";

afterEach(cleanUp);
// A plan or sync with the codex stand-in takes over Bun's 5 s default on a loaded Windows machine.
setDefaultTimeout(60_000);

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
      platform: "linux",
    };
    f.setup = { ...f.setup, runtime: pin };
    const current = await plan(f);
    expect(planExitCode(current)).toBe(1);
    expect(
      current.changes.map((d) => [d.kind, d.key?.surface, d.key?.subject]),
    ).toEqual([["missing", "marketplace", "openai-primary-runtime"]]);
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
  const save = (value: unknown) =>
    write(owner.receiptPath(identity), JSON.stringify(value));
  return { home, build, identity, check, accepted, save };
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
      `local-edit ${a.identity}: Previously accepted aligned content was edited: ${earlier}`,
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
      `local-edit ${a.identity}: Previously accepted aligned content was edited: ${a.build}`,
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
