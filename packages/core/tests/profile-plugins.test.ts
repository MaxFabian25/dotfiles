// Ports of tests/test_profile_plugins.py. Each test names the Python test it ports. Where an inspect test
// applies the plan and inspects again, placeCopies leaves what profile_plugins.apply leaves: the
// accepted copy in place of the home's copies, and the copy receipt profile_plugins._save writes. The
// applyMirrors tests at the end run the apply itself.
import { describe, expect, spyOn, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { Effect } from "effect";
import {
  ABSENT,
  ConcurrentEditError,
  DeviceRoots,
  EntrySource,
  Files,
  Install,
  STEPS,
  UnreadError,
  applyMirrors,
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
import { deniedText } from "./apply-fixtures.ts";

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
        () => false,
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

  test("a copy receipt that cannot be read leaves the home's copy alone and reports it", () =>
    withKit("off", async (kit) => {
      kit.install("1.0.0");
      kit.placeCopies((await kit.inspect()).mirrors);
      write(
        path.join(kit.canonical, "skills", "publish", "SKILL.md"),
        "---\nname: publish\ndescription: Readapted.\n---\nBody.\n",
      );
      kit.record = kit.accept(kit.canonical);
      const receipts = path.join(
        kit.roots.codexHome,
        "dotfiles",
        "account-homes",
      );
      const before = image(kit.target);
      for (const text of ["{", '{"schema":2}']) {
        for (const name of fs.readdirSync(receipts)) {
          fs.writeFileSync(path.join(receipts, name), text);
        }
        const planned = await kit.inspect();
        expect(planned.mirrors).toEqual([]);
        expect(kinds(planned)).toEqual(["local-edit"]);
        expect(image(kit.target)).toEqual(before);
      }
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
      expect(only(unread.differences).cause).toBeNull();
      // The home's own account can keep Codex from answering, and then a sync goes on.
      kit.trusted = new UnreadError({ message: "no policy", online: true });
      const online = await kit.inspect({ hooks: true });
      expect(only(online.differences)).toMatchObject({
        kind: "incomplete",
        detail: `${kit.profile}: no policy`,
        cause: { online: true },
      });
    }));
});

// The apply side of tests/test_profile_plugins.py: what applyMirrors writes into an account home, what it
// keeps in the sync backup, and what it puts back when a step fails.
const SAVED =
  "backup/account-homes/.local/share/orca/codex-accounts/account/home/personal/kit";
const ATTEMPTS = 3;
const realRename = fs.renameSync;

function applyTo(
  kit: Fixture,
  mirrors: ReadonlyArray<Mirror>,
  options: {
    readonly backup?: string;
    readonly warnings?: Array<string>;
    readonly retries?: boolean;
  } = {},
): Files {
  const files = new Files(path.join(kit.home, options.backup ?? "backup"));
  applyMirrors(
    mirrors,
    kit.roots,
    (identity) =>
      identity === "plugin:codex:kit@personal" ? kit.record : null,
    files,
    (line) => options.warnings?.push(line),
    {
      retries: options.retries === true,
      attempts: ATTEMPTS,
      delaySeconds: 0,
    },
  );
  return files;
}

function names(folder: string): ReadonlyArray<string> {
  return fs.readdirSync(folder).sort();
}

function accessDenied(source: string): Error {
  return Object.assign(
    new Error(`EACCES: permission denied, rename '${source}'`),
    {
      code: "EACCES",
      errno: -13,
      syscall: "rename",
      path: source,
    },
  );
}

// Renames refused when refuse says so; each refusal is recorded.
function refusingRenames(refuse: (source: string, target: string) => boolean): {
  readonly refused: Array<string>;
  readonly restore: () => void;
} {
  const refused: Array<string> = [];
  const spy = spyOn(fs, "renameSync").mockImplementation((source, target) => {
    if (refuse(String(source), String(target))) {
      refused.push(String(source));
      throw accessDenied(String(source));
    }
    realRename(source, target);
  });
  return { refused, restore: () => spy.mockRestore() };
}

describe("applyMirrors", () => {
  test("test_older_version_becomes_the_accepted_copy_and_moves_to_the_backup", () =>
    withKit("off", async (kit) => {
      const old = kit.install("1.0.0");
      write(
        path.join(old, "my-note.txt"),
        "an edit in a version Codex no longer loads",
      );
      const settings = fs.readFileSync(kit.config);
      const planned = await kit.inspect();
      expect([planned.mirrors.length, kinds(planned), planned.notes]).toEqual([
        1,
        ["tree"],
        [],
      ]);
      const files = applyTo(kit, planned.mirrors);
      expect<unknown>(image(kit.target)).toEqual(kit.record.image);
      expect(fs.existsSync(old)).toBe(false);
      expect(
        fs.readFileSync(
          path.join(kit.home, SAVED, "1.0.0", "my-note.txt"),
          "utf8",
        ),
      ).toBe("an edit in a version Codex no longer loads");
      expect(fs.readFileSync(kit.config).equals(settings)).toBe(true);
      expect(names(kit.cache)).toEqual([VERSION]);
      expect(files.changed).toEqual([kit.target]);
      expect(await kit.inspect()).toEqual(NOTHING);
    }));

  test("test_native_refresh_and_partly_overlaid_copies_are_replaced_but_edits_are_preserved (apply side)", async () => {
    for (const overlaid of [false, true]) {
      await withKit("off", async (kit) => {
        const target = kit.install(VERSION);
        if (overlaid) {
          fs.copyFileSync(
            path.join(kit.canonical, "skills", "publish", "SKILL.md"),
            path.join(target, "skills", "publish", "SKILL.md"),
          );
        }
        applyTo(kit, (await kit.inspect()).mirrors);
        expect<unknown>(image(kit.target)).toEqual(kit.record.image);
        expect(await kit.inspect()).toEqual(NOTHING);
      });
    }
  });

  test("test_its_own_earlier_copy_is_replaced_when_the_accepted_copy_changes_at_the_same_version (apply side)", () =>
    withKit("off", async (kit) => {
      kit.install("1.0.0");
      applyTo(kit, (await kit.inspect()).mirrors);
      write(
        path.join(kit.canonical, "skills", "publish", "SKILL.md"),
        "---\nname: publish\ndescription: Readapted.\n---\nBody.\n",
      );
      kit.record = kit.accept(kit.canonical);
      const planned = await kit.inspect();
      expect(kinds(planned)).toEqual(["tree"]);
      applyTo(kit, planned.mirrors, { backup: "second-backup" });
      expect(
        fs.readFileSync(
          path.join(kit.target, "skills", "publish", "SKILL.md"),
          "utf8",
        ),
      ).toContain("Readapted.");
    }));

  test("test_a_home_holds_the_copy_under_the_name_of_the_folder_whose_source_the_catalog_names", async () => {
    for (const fromRelease of [true, false]) {
      await withKit("off", async (kit) => {
        // The folder the engine named in ~/.codex, and the source staged for it, which gives that name as
        // its version.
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
        if (fromRelease) {
          kit.install(VERSION);
        } else {
          kit.install(path.basename(folder), source);
        }
        const planned = await kit.inspect();
        expect(kinds(planned)).toEqual(["tree"]);
        applyTo(kit, planned.mirrors);
        expect(names(kit.cache)).toEqual([path.basename(folder)]);
        expect<unknown>(
          image(path.join(kit.cache, path.basename(folder))),
        ).toEqual(kit.record.image);
        expect(await kit.inspect()).toEqual(NOTHING);
      });
    }
  });

  test("test_a_kept_current_plugin_a_home_has_off_or_does_not_mention_is_mirrored_there_and_stays_off", async () => {
    for (const [, switched] of [
      ["on", SWITCHED_ON] as const,
      ...SWITCHED_OFF,
    ]) {
      await withKit("off", async (kit) => {
        kit.keepCurrent();
        kit.setConfig(switched + MARKETPLACE);
        kit.install("1.0.0");
        const planned = await kit.inspect();
        expect([planned.mirrors.length, kinds(planned), planned.notes]).toEqual(
          [1, ["tree"], []],
        );
        applyTo(kit, planned.mirrors);
        expect<unknown>(image(kit.target)).toEqual(kit.record.image);
        expect(fs.readFileSync(kit.config, "utf8")).toBe(
          switched + MARKETPLACE,
        );
      });
    }
  });

  test("test_changes_after_planning_and_an_unverified_codex_home_copy_stop_before_any_move", async () => {
    for (const change of ["settings", "home copy", "codex home copy"]) {
      await withKit("off", async (kit) => {
        const old = kit.install("1.0.0");
        const { mirrors } = await kit.inspect();
        if (change === "settings") {
          kit.setConfig(
            `[plugins."kit@personal"]\nenabled = false\n\n${MARKETPLACE}`,
          );
        } else if (change === "home copy") {
          write(path.join(old, "late.txt"), "written during sync");
        } else {
          write(
            path.join(kit.canonical, "skills", "publish", "SKILL.md"),
            "edited in ~/.codex",
          );
        }
        expect(() => applyTo(kit, mirrors)).toThrow(ConcurrentEditError);
        expect(fs.statSync(old).isDirectory()).toBe(true);
        expect(fs.existsSync(kit.target)).toBe(false);
      });
    }
  });

  test("a ~/.codex copy removed after planning stops as unverified before any move", () =>
    withKit("off", async (kit) => {
      const old = kit.install("1.0.0");
      const { mirrors } = await kit.inspect();
      fs.rmSync(kit.canonical, { recursive: true });
      let thrown: unknown;
      try {
        applyTo(kit, mirrors);
      } catch (error) {
        thrown = error;
      }
      expect(thrown).toBeInstanceOf(ConcurrentEditError);
      expect(thrown).toMatchObject({
        problem: `~/.codex has no verified copy of kit@personal to share: ${kit.canonical}`,
        step: STEPS.pullAgain(),
      });
      expect(fs.statSync(old).isDirectory()).toBe(true);
      expect(fs.existsSync(kit.target)).toBe(false);
    }));

  test("test_a_copy_that_fails_leaves_no_work_folder_in_the_home", () =>
    withKit("off", async (kit) => {
      kit.install("1.0.0");
      const { mirrors } = await kit.inspect();
      write(
        path.join(kit.home, "backup", "account-homes"),
        "a file where the backup folder goes",
      );
      // Bun's mkdir gives ENOTDIR on Windows as well, where Python's gives FileExistsError.
      expect(() => applyTo(kit, mirrors)).toThrow(/ENOTDIR/u);
      expect(names(kit.cache)).toEqual(["1.0.0"]);
    }));

  test("test_a_copy_that_fails_after_the_old_tree_moved_puts_it_back_and_leaves_no_work_folder_in_the_home", () =>
    withKit("off", async (kit) => {
      const old = kit.install("1.0.0");
      const before = image(old);
      const { mirrors } = await kit.inspect();
      const spy = spyOn(fs, "renameSync").mockImplementation(
        (source, target) => {
          if (path.basename(String(source)) === "staged") {
            throw new Error("stopped at the rename");
          }
          realRename(source, target);
        },
      );
      try {
        expect(() => applyTo(kit, mirrors)).toThrow("stopped at the rename");
      } finally {
        spy.mockRestore();
      }
      expect(names(kit.cache)).toEqual(["1.0.0"]);
      expect(image(old)).toEqual(before);
      expect(
        JSON.parse(
          fs.readFileSync(path.join(kit.home, SAVED, "moved.json"), "utf8"),
        ),
      ).toEqual([]);
      expect(fs.existsSync(path.join(kit.home, SAVED, "1.0.0"))).toBe(false);
      const again = await kit.inspect();
      expect(kinds(again)).toEqual(["tree"]);
      applyTo(kit, again.mirrors, { backup: "second-backup" });
      expect<unknown>(image(kit.target)).toEqual(kit.record.image);
    }));

  test("test_each_move_windows_refuses_once_succeeds_on_the_retry", () =>
    withKit("off", async (kit) => {
      const native = kit.install(VERSION);
      const old = kit.install("1.0.0");
      write(
        path.join(old, "my-note.txt"),
        "an edit in a version Codex no longer loads",
      );
      const images = { [VERSION]: image(native), "1.0.0": image(old) };
      const { mirrors } = await kit.inspect();
      const backup = path.join(kit.home, "backup");
      const seen = new Set<string>();
      const { refused, restore } = refusingRenames((source, target) => {
        const once =
          target.startsWith(backup) || path.basename(source) === "staged";
        if (!once || seen.has(source)) {
          return false;
        }
        seen.add(source);
        return true;
      });
      try {
        applyTo(kit, mirrors, { retries: true });
      } finally {
        restore();
      }
      expect(refused.map((source) => path.basename(source))).toEqual([
        VERSION,
        "1.0.0",
        "staged",
      ]);
      expect<unknown>(image(kit.target)).toEqual(kit.record.image);
      expect(names(kit.cache)).toEqual([VERSION]);
      expect({
        [VERSION]: image(path.join(kit.home, SAVED, VERSION)),
        "1.0.0": image(path.join(kit.home, SAVED, "1.0.0")),
      }).toEqual(images);
      expect(
        JSON.parse(
          fs.readFileSync(path.join(kit.home, SAVED, "moved.json"), "utf8"),
        ),
      ).toEqual(
        [native, old].map((from) => ({
          from,
          to: path.join(kit.home, SAVED, path.basename(from)),
        })),
      );
    }));

  test("test_an_old_copy_edited_while_windows_refuses_its_move_into_the_backup_stays_in_the_home", () =>
    withKit("off", async (kit) => {
      const old = kit.install("1.0.0");
      const { mirrors } = await kit.inspect();
      const backup = path.join(kit.home, "backup");
      const { restore } = refusingRenames((source, target) => {
        if (!target.startsWith(backup)) {
          return false;
        }
        if (!fs.existsSync(path.join(source, "late.txt"))) {
          write(path.join(source, "late.txt"), "written during sync");
        }
        return true;
      });
      try {
        expect(() => applyTo(kit, mirrors, { retries: true })).toThrow(
          `Account home plugin changed during sync: ${old}`,
        );
      } finally {
        restore();
      }
      expect(fs.readFileSync(path.join(old, "late.txt"), "utf8")).toBe(
        "written during sync",
      );
      expect(
        fs.statSync(path.join(old, "skills", "publish", "SKILL.md")).isFile(),
      ).toBe(true);
      expect(fs.existsSync(path.join(kit.home, SAVED, "1.0.0"))).toBe(false);
      expect(fs.existsSync(kit.target)).toBe(false);
    }));

  test("test_a_staged_copy_edited_while_windows_refuses_the_move_into_place_does_not_reach_the_home", () =>
    withKit("off", async (kit) => {
      kit.install("1.0.0");
      const { mirrors } = await kit.inspect();
      const { restore } = refusingRenames((source) => {
        if (path.basename(source) !== "staged") {
          return false;
        }
        write(path.join(source, "late.txt"), "written during sync");
        return true;
      });
      try {
        expect(() => applyTo(kit, mirrors, { retries: true })).toThrow(
          /^Staged copy failed verification: .*staged · pull again/u,
        );
      } finally {
        restore();
      }
      expect(fs.existsSync(kit.target)).toBe(false);
    }));

  test("test_a_copy_that_cannot_be_moved_back_stays_whole_in_the_backup_under_its_name", () =>
    withKit("off", async (kit) => {
      const old = kit.install("1.0.0");
      const before = image(old);
      const { mirrors } = await kit.inspect();
      const saved = path.join(kit.home, SAVED, "1.0.0");
      const warnings: Array<string> = [];
      const { restore } = refusingRenames((source) => {
        if (path.basename(source) === "staged") {
          throw new Error("stopped at the rename");
        }
        return source === saved;
      });
      try {
        expect(() =>
          applyTo(kit, mirrors, { warnings, retries: true }),
        ).toThrow("stopped at the rename");
      } finally {
        restore();
      }
      expect(names(kit.cache)).toEqual([]);
      expect(image(saved)).toEqual(before);
      expect(
        JSON.parse(
          fs.readFileSync(path.join(kit.home, SAVED, "moved.json"), "utf8"),
        ),
      ).toEqual([{ from: old, to: saved }]);
      expect(warnings).toEqual([
        `Account home copy left in the sync backup: ${saved}, from ${old}: ${deniedText(saved)}`,
      ]);
      // The home has no copy because of this sync, so the next one puts it there.
      const { mirrors: again } = await kit.inspect();
      applyTo(kit, again, { backup: "second-backup" });
      expect<unknown>(image(kit.target)).toEqual(kit.record.image);
      expect(image(saved)).toEqual(before);
      expect(await kit.inspect()).toEqual(NOTHING);
    }));

  // What is on disk when a process is killed right before the rename that when picks.
  async function killedBefore(
    kit: Fixture,
    when: (source: string, target: string) => boolean,
    backup?: string,
  ): Promise<void> {
    const { mirrors } = await kit.inspect();
    expect(mirrors).toHaveLength(1);
    const killed = `${kit.home}-killed`;
    const spy = spyOn(fs, "renameSync").mockImplementation((source, target) => {
      if (!fs.existsSync(killed) && when(String(source), String(target))) {
        fs.cpSync(kit.home, killed, {
          recursive: true,
          verbatimSymlinks: true,
        });
      }
      realRename(source, target);
    });
    try {
      applyTo(kit, mirrors, backup === undefined ? {} : { backup });
    } finally {
      spy.mockRestore();
    }
    fs.rmSync(kit.home, { recursive: true });
    fs.renameSync(killed, kit.home);
  }
  const placing = (source: string) => path.basename(source) === "staged";

  test.each([
    ["a killed sync", false],
    ["two killed syncs in a row", true],
  ])(
    "the next sync puts the copy in a home that %s left without any",
    (_name, again) =>
      withKit("off", async (kit) => {
        const old = kit.install("1.0.0");
        const before = image(old);
        await killedBefore(kit, placing);
        if (again) await killedBefore(kit, placing, "backup-between");
        expect(
          names(kit.cache).filter((name) => !name.startsWith(".")),
        ).toEqual([]);

        const { mirrors, differences } = await kit.inspect();
        expect(differences.map(({ kind }) => kind)).toEqual(["tree"]);
        applyTo(kit, mirrors, { backup: "second-backup" });
        expect<unknown>(image(kit.target)).toEqual(kit.record.image);
        expect(names(kit.cache)).toEqual([VERSION]);
        expect(image(path.join(kit.home, SAVED, "1.0.0"))).toEqual(before);
        expect(await kit.inspect()).toEqual(NOTHING);

        // Uninstalled after that, it stays so.
        fs.rmSync(kit.target, { recursive: true });
        expect(await kit.inspect()).toEqual(NOTHING);
      }),
  );

  test("the next sync puts the copy in a home whose old one a killed sync had moved aside for a backup on another disk", () =>
    withKit("off", async (kit) => {
      const old = kit.install("1.0.0");
      await killedBefore(kit, (source) => source === old);
      const aside = path.join(kit.cache, ".move-1.0.0-abcdefgh", "copy");
      fs.mkdirSync(path.dirname(aside));
      fs.renameSync(old, aside);
      const before = image(aside);

      const { mirrors } = await kit.inspect();
      applyTo(kit, mirrors, { backup: "second-backup" });
      expect<unknown>(image(kit.target)).toEqual(kit.record.image);
      // It can be the only whole copy.
      expect(image(aside)).toEqual(before);
      expect(await kit.inspect()).toEqual(NOTHING);
    }));

  test("a home whose plugin the user uninstalled gets none, also after a sync that was killed before it took the copy", () =>
    withKit("off", async (kit) => {
      const old = kit.install("1.0.0");
      await killedBefore(kit, (source) => source === old);
      expect(fs.existsSync(old)).toBe(true);
      fs.rmSync(old, { recursive: true });
      expect(await kit.inspect()).toEqual(NOTHING);
    }));

  test("a home whose plugin the user uninstalled gets none, also after a sync that failed and put the copy back", () =>
    withKit("off", async (kit) => {
      const old = kit.install("1.0.0");
      const { mirrors } = await kit.inspect();
      const { restore } = refusingRenames(placing);
      try {
        expect(() => applyTo(kit, mirrors)).toThrow();
      } finally {
        restore();
      }
      expect(fs.existsSync(old)).toBe(true);
      fs.rmSync(old, { recursive: true });
      expect(await kit.inspect()).toEqual(NOTHING);
    }));

  test("a home whose plugin was deleted after a sync that was killed right after it placed the copy gets none", () =>
    withKit("off", async (kit) => {
      kit.install("1.0.0");
      await killedBefore(
        kit,
        (_source, target) =>
          path.extname(target) === ".json" && fs.existsSync(kit.target),
      );
      expect<unknown>(image(kit.target)).toEqual(kit.record.image);
      expect(await kit.inspect()).toEqual(NOTHING);
      fs.rmSync(kit.target, { recursive: true });
      expect(await kit.inspect()).toEqual(NOTHING);
    }));

  test("the next sync puts the copy in a home where the second killed sync was removing the first one's work folder", () =>
    withKit("off", async (kit) => {
      kit.install("1.0.0");
      await killedBefore(kit, placing);
      const { mirrors } = await kit.inspect();
      const killed = `${kit.home}-killed`;
      const realRemove = fs.rmSync;
      const spy = spyOn(fs, "rmSync").mockImplementation((target, options) => {
        const work = String(target);
        if (
          !fs.existsSync(killed) &&
          path.basename(work).startsWith(".sync-")
        ) {
          fs.cpSync(kit.home, killed, {
            recursive: true,
            verbatimSymlinks: true,
          });
          // The kill comes after the copy in the work folder is gone and before the folder itself is.
          realRemove(
            path.join(killed, path.relative(kit.home, work), "staged"),
            { recursive: true },
          );
        }
        realRemove(target, options);
      });
      try {
        applyTo(kit, mirrors, { backup: "backup-between" });
      } finally {
        spy.mockRestore();
      }
      fs.rmSync(kit.home, { recursive: true });
      fs.renameSync(killed, kit.home);

      const { mirrors: again } = await kit.inspect();
      expect(again).toHaveLength(1);
      applyTo(kit, again, { backup: "second-backup" });
      expect<unknown>(image(kit.target)).toEqual(kit.record.image);
      expect(await kit.inspect()).toEqual(NOTHING);
    }));

  test("a home that never had the plugin gets none", () =>
    withKit("off", async (kit) => {
      fs.mkdirSync(kit.cache, { recursive: true });
      expect(await kit.inspect()).toEqual(NOTHING);
    }));

  test("cross-device backup move verifies copy against isolated source and retains original on failure or mismatch", async () => {
    // 1. EXDEV success path: moves aside on own volume, copies, verifies, and removes retained source.
    await withKit("off", async (kit) => {
      const old = kit.install("1.0.0");
      const before = image(old);
      const { mirrors } = await kit.inspect();
      const saved = path.join(kit.home, SAVED, "1.0.0");
      const realRename = fs.renameSync;
      const renameSpy = spyOn(fs, "renameSync").mockImplementation(
        (from, to) => {
          if (from === old && to === saved) {
            throw Object.assign(new Error("EXDEV"), { code: "EXDEV" });
          }
          return realRename(from, to);
        },
      );
      try {
        applyTo(kit, mirrors);
      } finally {
        renameSpy.mockRestore();
      }
      expect(image(saved)).toEqual(before);
      expect(fs.existsSync(old)).toBe(false);
      expect<unknown>(image(kit.target)).toEqual(kit.record.image);
    });

    // 2. EXDEV mismatch/failure path: retains original at old when copied backup disagrees or copy fails.
    for (const mode of ["mismatch", "copy-error"] as const) {
      await withKit("off", async (kit) => {
        const old = kit.install("1.0.0");
        const before = image(old);
        const { mirrors } = await kit.inspect();
        const saved = path.join(kit.home, SAVED, "1.0.0");
        const realRename = fs.renameSync;
        const realCp = fs.cpSync;
        const renameSpy = spyOn(fs, "renameSync").mockImplementation(
          (from, to) => {
            if (from === old && to === saved) {
              throw Object.assign(new Error("EXDEV"), { code: "EXDEV" });
            }
            return realRename(from, to);
          },
        );
        const cpSpy = spyOn(fs, "cpSync").mockImplementation(
          (from, to, opts) => {
            if (to === saved) {
              if (mode === "copy-error") {
                throw Object.assign(new Error("ENOSPC"), { code: "ENOSPC" });
              }
              realCp(from, to, opts);
              write(path.join(String(to), "corrupt.txt"), "mismatch");
              return;
            }
            return realCp(from, to, opts);
          },
        );
        try {
          if (mode === "mismatch") {
            expect(() => applyTo(kit, mirrors)).toThrow(ConcurrentEditError);
          } else {
            expect(() => applyTo(kit, mirrors)).toThrow("ENOSPC");
          }
        } finally {
          cpSpy.mockRestore();
          renameSpy.mockRestore();
        }
        expect(image(old)).toEqual(before);
        expect(fs.existsSync(saved)).toBe(false);
        expect(fs.existsSync(kit.target)).toBe(false);
      });
    }
  });

  test("cross-device backup move keeps verified destination intact when removing aside work folder throws", async () => {
    await withKit("off", async (kit) => {
      const old = kit.install("1.0.0");
      const before = image(old);
      const { mirrors } = await kit.inspect();
      const saved = path.join(kit.home, SAVED, "1.0.0");
      const warnings: Array<string> = [];
      let removedSaved = false;
      let threwOnWork = false;
      const realRename = fs.renameSync;
      const realRm = fs.rmSync;
      const renameSpy = spyOn(fs, "renameSync").mockImplementation(
        (from, to) => {
          if (from === old && to === saved) {
            throw Object.assign(new Error("EXDEV"), { code: "EXDEV" });
          }
          return realRename(from, to);
        },
      );
      const rmSpy = spyOn(fs, "rmSync").mockImplementation((target, opts) => {
        const targetStr = String(target);
        if (targetStr === saved) {
          removedSaved = true;
        }
        if (path.basename(targetStr).startsWith(".move-1.0.0-")) {
          threwOnWork = true;
          throw Object.assign(new Error("EACCES: busy"), { code: "EACCES" });
        }
        return realRm(target, opts);
      });
      try {
        applyTo(kit, mirrors, { warnings });
      } finally {
        rmSpy.mockRestore();
        renameSpy.mockRestore();
      }
      expect(threwOnWork).toBe(true);
      expect(removedSaved).toBe(false);
      expect(image(saved)).toEqual(before);
      expect<unknown>(image(kit.target)).toEqual(kit.record.image);
      expect(
        warnings.some((line) => line.includes("Cross-device move remnant")),
      ).toBe(true);
    });
  });
});
