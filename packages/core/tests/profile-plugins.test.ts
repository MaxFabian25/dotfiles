// Ports of the inspect side of tests/test_profile_plugins.py. Each test names the Python test it ports.
// The apply side is not ported yet, so where a Python test applies the plan and inspects again,
// placeCopies leaves what profile_plugins.apply leaves: the accepted copy in place of the home's
// copies, and the copy receipt profile_plugins._save writes.
import { describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { Effect } from "effect";
import {
  ABSENT,
  DeviceRoots,
  EntrySource,
  Install,
  UnreadError,
  image,
  inspectProfilePlugins,
} from "../src/index.ts";
import type {
  AcceptedRecord,
  CodexInstall,
  Mirror,
  Package,
  ProfileInspection,
  Setup,
} from "../src/index.ts";

const VERSION = "2.0.0+explicit.abc";
const ACCOUNT_HOMES = [".local/share/orca/codex-accounts/*/home"];
const MARKETPLACE =
  '[marketplaces.personal]\nsource_type = "local"\nsource = "/home/user"\n';
const HOOK = "kit@personal:hooks/hooks.json:session_start:0:0";
const SWITCHED_ON = '[plugins."kit@personal"]\nenabled = true\n\n';
const SWITCHED_OFF: ReadonlyArray<readonly [string, string]> = [
  ["off", '[plugins."kit@personal"]\nenabled = false\n\n'],
  ["not mentioned", ""],
];
const NOTHING: ProfileInspection = { mirrors: [], differences: [], notes: [] };
const DIGEST = `sha256:${"1".repeat(64)}`;

type Hooks = "off" | "trusted";

function write(file: string, text: string): string {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text, "utf8");
  return file;
}

function copyTree(source: string, destination: string): void {
  fs.cpSync(source, destination, { recursive: true });
}

function codexPlacement(
  install: CodexInstall,
  hooks: Hooks,
): NonNullable<Package["codex"]> {
  return {
    installs: [install],
    hooks,
    roles: null,
    adaptation: null,
    windowsReplace: [],
    replace: [],
  };
}

// A ~/.codex with an accepted kit copy, the catalog export Codex installs from, and one account home.
class Fixture {
  readonly home: string;
  readonly roots: DeviceRoots;
  readonly native: string;
  canonical: string;
  record: AcceptedRecord;
  setup: Setup;
  readonly profile: string;
  readonly config: string;
  readonly cache: string;
  readonly target: string;
  trusted: ReadonlySet<string> | UnreadError = new Set();

  constructor(home: string, hooks: Hooks = "off") {
    this.home = home;
    this.roots = new DeviceRoots({
      home,
      codexHome: path.join(home, ".codex"),
      claudeHome: path.join(home, ".claude"),
      agentsHome: path.join(home, ".agents"),
      engine: path.join(home, "engine"),
    });
    this.native = path.join(home, "dotfiles", "codex-exports", "kit", VERSION);
    write(
      path.join(this.native, ".codex-plugin", "plugin.json"),
      JSON.stringify({ name: "kit", version: VERSION }),
    );
    write(
      path.join(this.native, "skills", "publish", "SKILL.md"),
      "---\nname: publish\ndescription: Upstream.\n---\nBody.\n",
    );
    write(
      path.join(this.native, "skills", "publish", "agents", "openai.yaml"),
      "policy:\n  allow_implicit_invocation: false\n",
    );
    if (hooks === "trusted") {
      write(
        path.join(this.native, "hooks", "hooks.json"),
        JSON.stringify({
          hooks: {
            SessionStart: [{ hooks: [{ type: "command", command: "true" }] }],
          },
        }),
      );
    }
    write(
      path.join(this.roots.agentsHome, "plugins", "marketplace.json"),
      JSON.stringify({
        name: "personal",
        plugins: [
          {
            name: "kit",
            source: {
              source: "local",
              path: `./dotfiles/codex-exports/kit/${VERSION}`,
            },
          },
        ],
      }),
    );
    this.canonical = path.join(
      this.roots.codexHome,
      "plugins",
      "cache",
      "personal",
      "kit",
      VERSION,
    );
    copyTree(this.native, this.canonical);
    write(
      path.join(this.canonical, "skills", "publish", "SKILL.md"),
      "---\nname: publish\ndescription: Adapted.\n---\nBody.\n",
    );
    write(path.join(this.roots.codexHome, "config.toml"), MARKETPLACE);
    this.record = this.accept(this.canonical);
    const kit: Package = {
      entryKind: "package",
      name: "kit",
      visibility: "public",
      note: "",
      source: EntrySource.LocalSource({
        path: "kit",
        digest: DIGEST,
        variants: {},
      }),
      modes: {},
      toolNotes: "audit",
      codex: codexPlacement(
        Install.EngineInstall({ enabled: true, keepCurrent: false }),
        hooks,
      ),
      claude: null,
      platforms: new Set(),
      forbid: [],
    };
    this.setup = {
      roots: { publicRoot: path.join(home, "setup"), privateRoot: null },
      packages: { kit },
      repos: {},
      loose: {},
      hostSkills: {},
      rules: null,
      noteRules: [],
      publicRepositories: new Set(),
      lock: {
        kit: {
          intent: "test",
          trees: { codex: { version: VERSION, digest: DIGEST } },
          roles: {},
          placements: {},
          hooks: 0,
        },
      },
      expectedUnmanaged: {},
      runtime: null,
      accountHomes: {},
    };
    this.profile = path.join(
      home,
      ".local",
      "share",
      "orca",
      "codex-accounts",
      "account",
      "home",
    );
    this.config = write(
      path.join(this.profile, "config.toml"),
      SWITCHED_ON + MARKETPLACE,
    );
    this.cache = path.join(this.profile, "plugins", "cache", "personal", "kit");
    this.target = path.join(this.cache, VERSION);
  }

  accept(folder: string, extra: Partial<AcceptedRecord> = {}): AcceptedRecord {
    return {
      path: folder,
      image: image(folder),
      intent: "test",
      bindings: [],
      ...extra,
    };
  }

  setPackage(install: CodexInstall, hooks: Hooks = "off"): void {
    const kit = this.setup.packages["kit"];
    if (kit === undefined) {
      throw new Error("The fixture has no kit package");
    }
    this.setup = {
      ...this.setup,
      packages: { kit: { ...kit, codex: codexPlacement(install, hooks) } },
    };
  }

  keepCurrent(hooks: Hooks = "off"): void {
    this.setPackage(
      Install.EngineInstall({ enabled: false, keepCurrent: true }),
      hooks,
    );
  }

  install(version = "1.0.0", source: string = this.native): string {
    const folder = path.join(this.cache, version);
    copyTree(source, folder);
    return folder;
  }

  setConfig(text: string): void {
    fs.writeFileSync(this.config, text, "utf8");
  }

  inspect(
    options: {
      readonly hooks?: boolean;
      readonly patterns?: ReadonlyArray<string>;
    } = {},
  ): Promise<ProfileInspection> {
    const approved = (_home: string) => {
      const trusted = this.trusted;
      return trusted instanceof UnreadError
        ? Effect.fail(trusted)
        : Effect.succeed(trusted);
    };
    return Effect.runPromise(
      inspectProfilePlugins(
        this.setup,
        this.roots,
        options.patterns ?? ACCOUNT_HOMES,
        (identity) =>
          identity === "plugin:codex:kit@personal" ? this.record : null,
        options.hooks === true ? approved : null,
      ),
    );
  }

  // What profile_plugins.apply leaves for these mirrors: the home's copies gone, the accepted copy at
  // the target, and the copy receipt _save writes.
  placeCopies(mirrors: ReadonlyArray<Mirror>): void {
    for (const mirror of mirrors) {
      for (const [other] of mirror.superseded) {
        fs.rmSync(other, { recursive: true, force: true });
      }
      fs.rmSync(mirror.target, { recursive: true, force: true });
      copyTree(mirror.canonical, mirror.target);
      const name = new Bun.CryptoHasher("sha256")
        .update(`${mirror.profile}\n${mirror.subject}`)
        .digest("hex");
      write(
        path.join(
          this.roots.codexHome,
          "dotfiles",
          "account-homes",
          `${name}.json`,
        ),
        JSON.stringify({
          schema: 1,
          profile: mirror.profile,
          subject: mirror.subject,
          path: mirror.target,
          image: image(mirror.target),
        }),
      );
    }
  }

  treeDetail(version: string = VERSION): string {
    return `${this.profile}: kit@personal ${version} from ~/.codex`;
  }
}

async function withKit(
  hooks: Hooks,
  use: (kit: Fixture) => Promise<void>,
): Promise<void> {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "dotfiles-profiles-"));
  try {
    await use(new Fixture(home, hooks));
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
}

function kinds(inspection: ProfileInspection): ReadonlyArray<string> {
  return inspection.differences.map((difference) => difference.kind);
}

function only<A>(items: ReadonlyArray<A>): A {
  expect(items).toHaveLength(1);
  const [item] = items;
  if (item === undefined) {
    throw new Error("Expected one item");
  }
  return item;
}

describe("inspectProfilePlugins", () => {
  test("test_a_home_the_device_file_does_not_list_is_left_alone", () =>
    withKit("trusted", async (kit) => {
      kit.install("1.0.0");
      const before = image(kit.cache);
      expect(await kit.inspect({ hooks: true, patterns: [] })).toEqual(NOTHING);
      expect(
        await kit.inspect({
          hooks: true,
          patterns: [".local/share/other/*/home"],
        }),
      ).toEqual(NOTHING);
      expect(image(kit.cache)).toEqual(before);
    }));

  test("test_older_version_becomes_the_accepted_copy_and_moves_to_the_backup (plan side)", () =>
    withKit("off", async (kit) => {
      const old = kit.install("1.0.0");
      write(
        path.join(old, "my-note.txt"),
        "an edit in a version Codex no longer loads",
      );
      const planned = await kit.inspect();
      expect(kinds(planned)).toEqual(["tree"]);
      expect(planned.notes).toEqual([]);
      expect(only(planned.differences).detail).toBe(kit.treeDetail());
      const mirror = only(planned.mirrors);
      expect(mirror.profile).toBe(kit.profile);
      expect(mirror.subject).toBe("kit@personal");
      expect(mirror.canonical).toBe(kit.canonical);
      expect(mirror.target).toBe(kit.target);
      expect(mirror.before).toEqual(ABSENT);
      expect(mirror.superseded).toEqual([[old, image(old)]]);
      expect(mirror.config).toEqual(
        new Uint8Array(fs.readFileSync(kit.config)),
      );
      kit.placeCopies(planned.mirrors);
      expect(await kit.inspect()).toEqual(NOTHING);
    }));

  test.each([
    "native",
    "partly overlaid",
    "edited",
    "extra file",
    "extra file of a kept-current plugin set off",
  ])(
    "test_native_refresh_and_partly_overlaid_copies_are_replaced_but_edits_are_preserved: %s",
    (variant) =>
      withKit("off", async (kit) => {
        const target = kit.install(VERSION);
        const skill = path.join("skills", "publish", "SKILL.md");
        if (variant === "partly overlaid") {
          fs.copyFileSync(
            path.join(kit.canonical, skill),
            path.join(target, skill),
          );
        }
        if (variant === "edited") {
          write(path.join(target, skill), "my edit");
        }
        if (variant.startsWith("extra file")) {
          write(path.join(target, "skills", "publish", "notes.md"), "mine");
        }
        if (variant.endsWith("set off")) {
          kit.keepCurrent();
          kit.setConfig((SWITCHED_OFF[0]?.[1] ?? "") + MARKETPLACE);
        }
        const before = image(target);
        const planned = await kit.inspect();
        if (variant === "edited" || variant.startsWith("extra file")) {
          expect(planned.mirrors).toEqual([]);
          expect(kinds(planned)).toEqual(["local-edit"]);
          expect(only(planned.differences).detail).toContain(
            "preserved for review",
          );
          expect(image(target)).toEqual(before);
          return;
        }
        // The fixture's overlay is one file, so the partly overlaid copy is the accepted one already, and
        // the Python test asserts only where the home ends up.
        if (variant === "native") {
          expect(kinds(planned)).toEqual(["tree"]);
          const mirror = only(planned.mirrors);
          expect(mirror.target).toBe(kit.target);
          expect(mirror.before).toEqual(before);
          expect(mirror.superseded).toEqual([]);
        }
        kit.placeCopies(planned.mirrors);
        expect(kit.record.image).toEqual(image(kit.target));
        expect(await kit.inspect()).toEqual(NOTHING);
      }),
  );

  test("test_its_own_earlier_copy_is_replaced_when_the_accepted_copy_changes_at_the_same_version", () =>
    withKit("off", async (kit) => {
      kit.install("1.0.0");
      kit.placeCopies((await kit.inspect()).mirrors);
      write(
        path.join(kit.canonical, "skills", "publish", "SKILL.md"),
        "---\nname: publish\ndescription: Readapted.\n---\nBody.\n",
      );
      kit.record = kit.accept(kit.canonical);
      const planned = await kit.inspect();
      expect(kinds(planned)).toEqual(["tree"]);
      expect(only(planned.mirrors).target).toBe(kit.target);
      // Beyond the Python test: the copy receipt is what makes that copy known. Without it the home's
      // copy is in none of the references, so sync keeps its hands off.
      fs.rmSync(path.join(kit.roots.codexHome, "dotfiles"), {
        recursive: true,
      });
      const unknown = await kit.inspect();
      expect(unknown.mirrors).toEqual([]);
      expect(kinds(unknown)).toEqual(["local-edit"]);
    }));

  test.each(["unchanged", "edited", "no backup"])(
    "test_a_copy_that_already_matched_is_replaced_when_a_release_replaces_the_accepted_copy_in_place: %s",
    (variant) =>
      withKit("off", async (kit) => {
        copyTree(kit.canonical, kit.target);
        expect(await kit.inspect()).toEqual(NOTHING);
        // The release moved the copy aside, as accepted_installations records in the receipt's backup.
        const displaced = path.join(
          path.dirname(kit.canonical),
          `.sync-${VERSION}-${"0".repeat(32)}`,
          "displaced",
        );
        copyTree(kit.canonical, displaced);
        write(
          path.join(kit.canonical, "skills", "publish", "SKILL.md"),
          "---\nname: publish\ndescription: Released.\n---\nBody.\n",
        );
        kit.record = kit.accept(
          kit.canonical,
          variant === "no backup" ? {} : { backup: displaced },
        );
        if (variant === "edited") {
          write(path.join(kit.target, "skills", "publish", "notes.md"), "mine");
        }
        const before = image(kit.target);
        const planned = await kit.inspect();
        if (variant !== "unchanged") {
          expect(planned.mirrors).toEqual([]);
          expect(kinds(planned)).toEqual(["local-edit"]);
          expect(only(planned.differences).detail).toContain(
            "the copy it replaced",
          );
          expect(image(kit.target)).toEqual(before);
          return;
        }
        expect(kinds(planned)).toEqual(["tree"]);
        kit.placeCopies(planned.mirrors);
        expect(await kit.inspect()).toEqual(NOTHING);
      }),
  );

  test.each([
    "the release name an earlier engine gave",
    "Codex's copy of the catalog source",
  ])(
    "test_a_home_holds_the_copy_under_the_name_of_the_folder_whose_source_the_catalog_names: %s",
    (variant) =>
      withKit("off", async (kit) => {
        // The folder the engine named in ~/.codex, and the source staged for it, which gives that name
        // as its version.
        const folder = path.join(
          path.dirname(kit.canonical),
          `${VERSION}.notes.20261117T120000Z.0123456789ab`,
        );
        fs.renameSync(kit.canonical, folder);
        kit.canonical = folder;
        const source = path.join(
          kit.roots.agentsHome,
          "plugins",
          "sources",
          "kit",
          "0".repeat(64),
        );
        copyTree(folder, source);
        write(
          path.join(source, ".codex-plugin", "plugin.json"),
          JSON.stringify({ name: "kit", version: path.basename(folder) }),
        );
        write(
          path.join(kit.roots.agentsHome, "plugins", "marketplace.json"),
          JSON.stringify({
            name: "personal",
            plugins: [
              {
                name: "kit",
                source: {
                  source: "local",
                  path: `./.agents/plugins/sources/kit/${"0".repeat(64)}`,
                },
              },
            ],
          }),
        );
        kit.record = kit.accept(folder, {
          source: { path: source, image: image(source) },
        });
        if (variant.startsWith("the release")) {
          kit.install(VERSION);
        } else {
          kit.install(path.basename(folder), source);
        }
        const planned = await kit.inspect();
        expect(kinds(planned)).toEqual(["tree"]);
        expect(only(planned.differences).detail).toBe(
          kit.treeDetail(path.basename(folder)),
        );
        expect(only(planned.mirrors).target).toBe(
          path.join(kit.cache, path.basename(folder)),
        );
        kit.placeCopies(planned.mirrors);
        expect(fs.readdirSync(kit.cache)).toEqual([path.basename(folder)]);
        expect(await kit.inspect()).toEqual(NOTHING);
      }),
  );

  test("test_a_kept_current_plugin_a_home_has_on_is_mirrored_there", () =>
    withKit("off", async (kit) => {
      kit.keepCurrent();
      kit.install("1.0.0");
      const planned = await kit.inspect();
      expect(planned.mirrors).toHaveLength(1);
      expect(kinds(planned)).toEqual(["tree"]);
      expect(planned.notes).toEqual([]);
    }));

  test.each(SWITCHED_OFF)(
    "test_a_kept_current_plugin_a_home_has_off_or_does_not_mention_is_mirrored_there_and_stays_off: %s",
    (_variant, switchText) =>
      withKit("off", async (kit) => {
        kit.keepCurrent();
        kit.setConfig(switchText + MARKETPLACE);
        kit.install("1.0.0");
        const planned = await kit.inspect();
        expect(only(planned.mirrors).target).toBe(kit.target);
        expect(kinds(planned)).toEqual(["tree"]);
        expect(planned.notes).toEqual([]);
        expect(fs.readFileSync(kit.config, "utf8")).toBe(
          switchText + MARKETPLACE,
        );
      }),
  );

  test.each(SWITCHED_OFF)(
    "test_a_kept_current_plugin_is_not_installed_in_a_home_that_lacks_its_folder: %s",
    (_variant, switchText) =>
      withKit("off", async (kit) => {
        kit.keepCurrent();
        kit.setConfig(switchText + MARKETPLACE);
        expect(await kit.inspect()).toEqual(NOTHING);
        expect(fs.existsSync(kit.cache)).toBe(false);
      }),
  );

  test("test_a_kept_current_plugin_a_home_has_off_asks_that_home_for_no_hook_approval", () =>
    withKit("trusted", async (kit) => {
      kit.keepCurrent("trusted");
      copyTree(kit.canonical, kit.target);
      kit.setConfig((SWITCHED_OFF[0]?.[1] ?? "") + MARKETPLACE);
      expect(await kit.inspect({ hooks: true })).toEqual(NOTHING);
      kit.setConfig(SWITCHED_ON + MARKETPLACE);
      expect(kinds(await kit.inspect({ hooks: true }))).toEqual(["approval"]);
    }));

  test("test_homes_that_disable_lack_or_configure_the_plugin_differently_are_left_alone", () =>
    withKit("off", async (kit) => {
      expect(await kit.inspect()).toEqual(NOTHING);
      const old = kit.install("1.0.0");
      kit.setConfig(
        '[plugins."kit@personal"]\nenabled = false\n\n' + MARKETPLACE,
      );
      expect(await kit.inspect()).toEqual(NOTHING);
      kit.setConfig(
        SWITCHED_ON + MARKETPLACE.replace("/home/user", "/elsewhere"),
      );
      const planned = await kit.inspect();
      expect(planned.mirrors).toEqual([]);
      expect(planned.differences).toEqual([]);
      const note = only(planned.notes);
      expect(note.kind).toBe("device-local");
      expect(note.subject).toBe("kit@personal");
      expect(note.detail).toContain(
        "configures the personal marketplace differently",
      );
      expect(fs.statSync(old).isDirectory()).toBe(true);
      kit.setPackage(
        Install.MarketplaceInstall({ marketplace: "personal", enabled: true }),
      );
      kit.setConfig(
        '[plugins."kit@personal"]\nenabled = false\n\n' + MARKETPLACE,
      );
      expect(await kit.inspect()).toEqual(NOTHING);
    }));

  test.each([true, false])(
    "test_a_cache_shared_with_codex_home_is_skipped_and_other_links_are_local_edits: canonical=%p",
    (canonical) =>
      withKit("off", async (kit) => {
        const elsewhere = path.join(kit.home, "other-cache");
        copyTree(path.join(kit.roots.codexHome, "plugins", "cache"), elsewhere);
        fs.mkdirSync(path.join(kit.profile, "plugins"));
        // A junction on Windows, which needs no privilege; other systems ignore the type.
        fs.symlinkSync(
          canonical
            ? path.join(kit.roots.codexHome, "plugins", "cache")
            : elsewhere,
          path.join(kit.profile, "plugins", "cache"),
          "junction",
        );
        const planned = await kit.inspect();
        expect(planned.mirrors).toEqual([]);
        if (canonical) {
          expect(planned.differences).toEqual([]);
          return;
        }
        expect(kinds(planned)).toEqual(["local-edit"]);
        expect(only(planned.differences).detail).toContain(
          "Path leaves its source",
        );
        kit.keepCurrent();
        kit.setConfig(MARKETPLACE);
        expect(await kit.inspect()).toEqual(NOTHING);
      }),
  );

  test("test_trusted_hooks_need_approval_in_each_home", () =>
    withKit("trusted", async (kit) => {
      kit.install("1.0.0");
      kit.placeCopies((await kit.inspect({ hooks: true })).mirrors);
      const unapproved = await kit.inspect({ hooks: true });
      expect(kinds(unapproved)).toEqual(["approval"]);
      expect(only(unapproved.differences).detail).toBe(
        `${kit.profile}: approve 1 kit@personal hooks in this account home`,
      );
      kit.trusted = new Set([HOOK]);
      expect(await kit.inspect({ hooks: true })).toEqual(NOTHING);
      kit.trusted = new UnreadError({ message: "Native hooks/list timed out" });
      const unread = await kit.inspect({ hooks: true });
      expect(kinds(unread)).toEqual(["incomplete"]);
      expect(only(unread.differences).detail).toBe(
        `${kit.profile}: Native hooks/list timed out`,
      );
    }));
});
