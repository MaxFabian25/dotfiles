// Every stop whose step moves, renames or makes something, in a scratch home that the engine's own observers read: make
// what it stops for, do literally what each message says, and see the very next update go through. For a new step of
// this kind add its state here; the last test counts the steps.
import { afterAll, describe, expect, spyOn, test } from "bun:test";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { PackageBuilder, STEPS, isPlainRecord } from "../src/index.ts";
import {
  cleanUp,
  kitFolder,
  owner,
  read,
  reviseLoose,
  tempDir,
  write,
} from "./apply-fixtures.ts";
import type { Fixture } from "./apply-fixtures.ts";
import { followAll } from "./follow-step.ts";
import {
  addRepositoryPlugin,
  observedDevice,
  observedUpdate,
  releaseAligned,
  taintNext,
} from "./observed-device.ts";
import { gitIn } from "./pull-fixtures.ts";

afterAll(cleanUp);

const realMkdir = fs.mkdirSync;
const realRename = fs.renameSync;
const realWrite = fs.writeFileSync;

const RECEIPTS = {
  loose: "codex:LOOSE_SKILL:{codex_home}/skills/loose",
  codex: "plugin:codex:kit@personal",
  claude: "plugin:claude:kit@personal-collections",
  aligned: "plugin:claude:aligned@codex-aligned",
  npm: "configuration:npm-user",
} as const;
type Receipt = keyof typeof RECEIPTS;
const receiptOf = (f: Fixture, name: Receipt) =>
  owner(f).receiptPath(RECEIPTS[name]);
const rulesReceipt = (f: Fixture) => owner(f).receiptPath(`rules:${f.rules}`);

/** The last of the folders in one, which for a plugin's versions is the one that its host loads. */
const newest = (folder: string) =>
  path.join(folder, fs.readdirSync(folder).sort().at(-1) ?? "");
/** The folder that a host's own command installed a plugin into, beside the engine's adapted copy. */
const oldest = (folder: string) =>
  path.join(folder, fs.readdirSync(folder).sort()[0] ?? "");
const codexPlugin = (f: Fixture, name: string) =>
  path.join(path.dirname(kitFolder(f)), name);
const codexKit = (f: Fixture) => newest(kitFolder(f));
const claudeKits = (f: Fixture) =>
  path.join(f.roots.claudeHome, "plugins/cache/personal-collections/kit");
const claudeKit = (f: Fixture) => newest(claudeKits(f));
const collectionBuild = (f: Fixture) =>
  newest(path.join(f.roots.engine, "claude/plugins/kit"));
const market = (f: Fixture) =>
  path.join(f.roots.claudeHome, "marketplaces/codex-aligned");
const alignedBuild = (f: Fixture) =>
  newest(path.join(market(f), "plugins/aligned"));
const catalog = (f: Fixture) =>
  path.join(f.roots.agentsHome, "plugins/marketplace.json");
const stagedSource = (f: Fixture) => {
  const [, source = ""] =
    /"(\.\/\.agents\/plugins\/sources\/kit\/[^"]+)"/u.exec(read(catalog(f))) ??
    [];
  return path.join(f.roots.home, source);
};
const claudeRules = (f: Fixture) => path.join(f.roots.claudeHome, "CLAUDE.md");
const npmrc = (f: Fixture) => path.join(f.roots.home, ".npmrc");
const accountKits = (f: Fixture) =>
  path.join(f.roots.home, ".codex-work/plugins/cache/personal/kit");

const away = (file: string) => {
  const to = path.join(tempDir("dotfiles-away-"), path.basename(file));
  fs.renameSync(file, to);
  return to;
};
const asLink = (file: string) => {
  fs.symlinkSync(away(file), file);
};
const asBrokenLink = (file: string) => {
  fs.symlinkSync(path.join(away(file), "nowhere"), file);
};
const asFile = (file: string) => {
  away(file);
  write(file, "Mine.\n");
};
const edit = (folder: string) => {
  const file = path.join(folder, "skills/one/SKILL.md");
  write(file, `${read(file)}Mine.\n`);
};
const withLink = (folder: string) => {
  fs.symlinkSync(tempDir("dotfiles-outside-"), path.join(folder, "linked"));
};
const withExtra = (folder: string) => {
  write(path.join(folder, "extra.txt"), "Mine.\n");
};
const pipe = (file: string) => {
  execFileSync("mkfifo", [file]);
};

const eachReceipt =
  (act: (f: Fixture, name: Receipt) => void) => (f: Fixture) => {
    act(f, "loose");
    act(f, "codex");
    act(f, "claude");
    act(f, "aligned");
    act(f, "npm");
  };
const holding = (text: (name: Receipt) => string) =>
  eachReceipt((f, name) => {
    write(receiptOf(f, name), text(name));
  });
type Fields = Record<string, unknown>;
function editReceipt(
  f: Fixture,
  name: Receipt,
  change: (accepted: Fields, receipt: Fields) => void,
): void {
  const file = receiptOf(f, name);
  const receipt: unknown = JSON.parse(read(file));
  if (!isPlainRecord(receipt) || !isPlainRecord(receipt["accepted"])) {
    throw new Error("no receipt");
  }
  change(receipt["accepted"], receipt);
  write(file, JSON.stringify(receipt));
}

/** Act once, right after the first rename that when picks. Gives what ends it. */
function afterRename(
  when: (target: string) => boolean,
  act: (target: string) => void,
): () => void {
  let isDone = false;
  const spy = spyOn(fs, "renameSync").mockImplementation((source, target) => {
    realRename(source, target);
    if (!isDone && when(String(target))) {
      isDone = true;
      act(String(target));
    }
  });
  return () => {
    spy.mockRestore();
    expect(isDone).toBe(true);
  };
}

/** Write the skill's staged copy with act instead. Gives what ends it. */
function whileStaging(act: (file: string, bytes: unknown) => void) {
  const spy = spyOn(fs, "writeFileSync").mockImplementation(
    (target, bytes, options) => {
      const file = String(target);
      if (file.endsWith(path.join("staged", "SKILL.md"))) act(file, bytes);
      else realWrite(target, bytes, options);
    },
  );
  return () => {
    spy.mockRestore();
  };
}

/** Codex's and Claude Code's rules in one file, as on a device that links them. */
function sharedRules(f: Fixture): void {
  write(f.rules, "Managed rules.\n");
  fs.mkdirSync(f.roots.claudeHome, { recursive: true });
  fs.symlinkSync(f.rules, claudeRules(f));
}

function linkedCodexHome(f: Fixture): void {
  fs.mkdirSync(f.roots.codexHome, { recursive: true });
  asLink(f.roots.codexHome);
}

const nativeKit = (f: Fixture) => {
  const kit = f.setup.packages["kit"];
  if (kit === undefined) throw new Error("no kit");
  return new PackageBuilder(f.setup, f.roots, f.roots.engine).codex(kit, false)
    .root;
};

/** A second Codex home that has the kit switched on and holds an older copy of it. */
function accountHome(f: Fixture): void {
  f.setup = { ...f.setup, accountHomes: { linux: [".codex-work"] } };
  write(
    path.join(f.roots.home, ".codex-work/config.toml"),
    '[plugins."kit@personal"]\nenabled = true\n',
  );
  fs.cpSync(nativeKit(f), path.join(accountKits(f), "0.0.1"), {
    recursive: true,
  });
}

interface State {
  /** What is there before the device's first update. Without make that update is the one that stops. */
  readonly before?: (f: Fixture) => void;
  readonly make?: (f: Fixture) => void | Promise<void>;
  /** What something else does while the update runs. Gives what ends it. */
  readonly during?: (f: Fixture) => () => void;
  /** What the stop says, or null for a state that an update clears by itself. */
  readonly says: string | ((f: Fixture) => string) | null;
  /** How often the reader has to follow a stop, once if not given. */
  readonly rounds?: number;
}

const PLUGINS_OF_CODEX: Readonly<Record<string, State>> = {
  "whose folder is a file": {
    make: (f) => {
      asFile(kitFolder(f));
    },
    says: "Unverified plugin cache preserved",
  },
  "whose folder is a link": {
    make: (f) => {
      asLink(kitFolder(f));
    },
    says: "Accepted path binding changed",
  },
  "whose folder is gone": {
    make: (f) => {
      away(kitFolder(f));
    },
    says: null,
  },
  "whose version folder is gone": {
    make: (f) => {
      away(codexKit(f));
    },
    says: null,
  },
  "whose version folder is a link": {
    make: (f) => {
      asLink(codexKit(f));
    },
    says: "Unverified plugin cache entry preserved",
  },
  "whose version folder holds a link": {
    make: (f) => {
      withLink(codexKit(f));
    },
    says: "Refusing a linked tree entry",
  },
  "whose version folder holds node_modules": {
    make: (f) => {
      write(path.join(codexKit(f), "node_modules/x.js"), "x");
    },
    says: "Unowned tree content preserved",
  },
  "whose version folder was edited": {
    make: (f) => {
      edit(codexKit(f));
    },
    says: null,
  },
  "whose version folder has an unreadable skill": {
    make: (f) => {
      write(path.join(codexKit(f), "skills/one/SKILL.md"), "Mine.\n");
    },
    says: "skills unreadable in",
  },
  "whose version folder has an unreadable policy": {
    make: (f) => {
      write(path.join(codexKit(f), "skills/one/agents/openai.yaml"), "Mine.\n");
    },
    says: "has no policy table",
  },
  "with a version folder that no receipt names": {
    make: (f) => {
      edit(codexKit(f));
      write(path.join(kitFolder(f), "0.0.1/x"), "Mine.\n");
    },
    says: "Unverified cached version preserved",
  },
  "whose older version folder holds node_modules": {
    make: (f) => {
      edit(codexKit(f));
      write(path.join(oldest(kitFolder(f)), "node_modules/x.js"), "x");
    },
    says: "Unowned tree content preserved",
  },
  "that Codex installs with a file more": {
    make: (f) => {
      away(kitFolder(f));
      taintNext(f, "kit@personal");
    },
    says: "Unknown native output preserved",
  },
  "whose new folder is edited before it is checked": {
    make: (f) => {
      away(kitFolder(f));
    },
    during: (f) =>
      afterRename((at) => path.dirname(at) === kitFolder(f), withExtra),
    says: "Effective output failed verification",
  },
  "whose source in the personal catalog was edited": {
    make: (f) => {
      edit(stagedSource(f));
    },
    says: "The staged engine source was edited",
  },
  "whose source in the personal catalog is a link": {
    make: (f) => {
      asLink(stagedSource(f));
    },
    says: "Refusing a linked working copy",
  },
  "whose source in the personal catalog holds a link": {
    make: (f) => {
      withLink(stagedSource(f));
    },
    says: "Refusing a linked tree entry",
  },
  "whose source in the personal catalog can't be read": {
    make: (f) => {
      fs.chmodSync(path.join(stagedSource(f), "skills/one/SKILL.md"), 0);
    },
    says: "The staged engine source is unreadable",
  },
  "whose source in the personal catalog is gone": {
    make: (f) => {
      away(stagedSource(f));
    },
    says: null,
  },
  "whose edited source the personal catalog no longer names": {
    make: (f) => {
      const source = stagedSource(f);
      edit(source);
      write(
        catalog(f),
        read(catalog(f)).replaceAll(path.basename(source), "0".repeat(64)),
      );
    },
    says: "Cached immutable source was edited",
  },
  "whose folder for the source that Codex installs holds something else": {
    make: (f) => {
      const digest = f.setup.lock["kit"]?.trees["codex"]?.digest ?? "";
      const sources = path.dirname(stagedSource(f));
      write(path.join(sources, digest.slice("sha256:".length), "x"), "x");
      away(kitFolder(f));
    },
    says: "Cached immutable source was edited",
  },
  "whose release's own source was edited in the engine": {
    make: (f) => {
      edit(newest(path.join(f.roots.engine, "owned/aligned")));
      away(codexPlugin(f, "aligned"));
    },
    says: "the cached owned source was edited",
  },
  "whose build from a snapshot was edited in the engine": {
    make: (f) => {
      edit(newest(path.join(f.roots.engine, "kit")));
      away(kitFolder(f));
    },
    says: "Existing immutable release differs",
  },
  "whose build with a skill from a snapshot was edited in the engine": {
    before: addRepositoryPlugin,
    make: (f) => {
      edit(newest(path.join(f.roots.engine, "composed/cloned")));
      away(codexPlugin(f, "cloned"));
    },
    says: "immutable composed export was edited",
  },
  "whose build with a skill that only the user calls was edited in the engine":
    {
      before: addRepositoryPlugin,
      make: (f) => {
        edit(newest(path.join(f.roots.engine, "codex-exports/cloned")));
        away(codexPlugin(f, "cloned"));
      },
      says: "immutable policy export was edited",
    },
  "whose repository's copy in the engine has another origin": {
    before: addRepositoryPlugin,
    make: (f) => {
      const copy = newest(path.join(f.roots.engine, "sources"));
      gitIn(copy, "remote", "set-url", "origin", "https://host.test/a/b");
      away(path.join(f.roots.engine, "native"));
      away(codexPlugin(f, "cloned"));
    },
    says: "Source cache has a different origin",
  },
  "whose copy in an account home was edited": {
    before: accountHome,
    make: (f) => {
      edit(newest(accountKits(f)));
    },
    says: "has files that are in none of the accepted ~/.codex copy",
  },
  "whose copy in an account home has a receipt of another schema": {
    before: accountHome,
    make: (f) => {
      edit(newest(accountKits(f)));
      const receipts = path.join(f.receipts, "../account-homes");
      write(newest(receipts), "{}");
    },
    says: "Unsupported account home receipt",
    // Without its receipt nothing accounts for the edited copy, which the next stop then names.
    rounds: 2,
  },
  "whose copy in an account home is edited before it is checked": {
    before: accountHome,
    during: (f) =>
      afterRename(
        (at) => path.dirname(at) === accountKits(f) && !at.endsWith("/0.0.1"),
        withExtra,
      ),
    says: "Account home copy failed verification",
  },
};

const PLUGINS_OF_CLAUDE_CODE: Readonly<Record<string, State>> = {
  "whose cache folder is gone": {
    make: (f) => {
      away(claudeKit(f));
    },
    says: null,
  },
  "whose cache folder is a link": {
    make: (f) => {
      asLink(claudeKit(f));
    },
    says: "Refusing a linked working copy",
  },
  "whose cache folder is a broken link": {
    make: (f) => {
      asBrokenLink(claudeKit(f));
    },
    says: "cache not on disk",
  },
  "whose cache folder is a file": {
    make: (f) => {
      asFile(claudeKit(f));
    },
    says: "cache is not a directory",
  },
  "whose cache folder holds node_modules": {
    make: (f) => {
      write(path.join(claudeKit(f), "node_modules/x.js"), "x");
    },
    says: "Unowned tree content preserved",
  },
  "whose cache folder holds node_modules, and which no receipt accounts for": {
    make: (f) => {
      write(path.join(claudeKit(f), "node_modules/x.js"), "x");
      away(receiptOf(f, "claude"));
    },
    says: "Unverified existing content preserved",
  },
  "whose cache folder holds a pipe": {
    make: (f) => {
      pipe(path.join(claudeKit(f), "pipe"));
    },
    says: "Unsupported installed entry",
  },
  "that was uninstalled by hand and left a folder with node_modules": {
    make: (f) => {
      write(path.join(claudeKit(f), "node_modules/x.js"), "x");
      write(
        path.join(claudeKits(f), "../../../installed_plugins.json"),
        '{"version":2,"plugins":{}}',
      );
    },
    says: "Unowned tree content preserved",
  },
  "whose folder of versions is a link": {
    make: (f) => {
      asLink(claudeKits(f));
    },
    says: "Accepted path binding changed",
  },
  "that Claude Code installs with a file more": {
    make: (f) => {
      away(claudeKit(f));
      taintNext(f, "kit@personal-collections");
    },
    says: "Unknown native output preserved",
  },
  "whose new folder is edited before it is checked": {
    make: (f) => {
      away(claudeKits(f));
    },
    during: (f) =>
      afterRename((at) => path.dirname(at) === claudeKits(f), withExtra),
    says: "Effective output failed verification",
  },
  "whose build in personal-collections was edited": {
    make: (f) => {
      edit(collectionBuild(f));
    },
    says: "The folder Claude Code runs it from",
  },
  "whose build in personal-collections is gone": {
    make: (f) => {
      away(collectionBuild(f));
    },
    says: null,
  },
  "whose build in personal-collections is a link": {
    make: (f) => {
      asLink(collectionBuild(f));
    },
    says: "catalog source leaves its marketplace",
  },
  "whose build in personal-collections has an unreadable skill": {
    make: (f) => {
      write(path.join(collectionBuild(f), "skills/one/SKILL.md"), "Mine.\n");
    },
    says: "skills unreadable in",
  },
  "whose build in codex-aligned was edited": {
    make: (f) => {
      edit(alignedBuild(f));
    },
    says: "Previously accepted aligned content was edited",
  },
  "whose build in codex-aligned is gone": {
    make: (f) => {
      away(alignedBuild(f));
    },
    says: null,
  },
  "whose build in codex-aligned is a link": {
    make: (f) => {
      asLink(alignedBuild(f));
    },
    says: "catalog source leaves its marketplace",
  },
  "whose build in codex-aligned is a broken link": {
    make: (f) => {
      asBrokenLink(alignedBuild(f));
    },
    says: "is not on disk",
  },
  "whose build in codex-aligned has a broken manifest": {
    make: (f) => {
      write(path.join(alignedBuild(f), ".claude-plugin/plugin.json"), "{");
    },
    says: "Expected a valid JSON string",
  },
  "whose edited build in codex-aligned no receipt accounts for": {
    make: (f) => {
      edit(alignedBuild(f));
      away(receiptOf(f, "aligned"));
    },
    says: "Unverified existing content preserved",
  },
  "whose next build in codex-aligned is there already, edited": {
    make: (f) => {
      releaseAligned(f, "Newer bytes.\n");
      const version = f.setup.lock["aligned"]?.trees["claude"]?.version ?? "";
      write(path.join(market(f), "plugins/aligned", version, "x"), "x");
    },
    says: "Immutable aligned build was edited",
  },
  "whose catalog names another, edited build in codex-aligned": {
    make: (f) => {
      const build = alignedBuild(f);
      fs.cpSync(build, `${build}.mine`, { recursive: true });
      edit(`${build}.mine`);
      const file = path.join(market(f), ".claude-plugin/marketplace.json");
      const name = path.basename(build);
      write(file, read(file).replaceAll(name, `${name}.mine`));
    },
    says: "Loaded aligned build differs from its accepted image",
  },
};

const SKILLS_RULES_AND_SETTINGS: Readonly<Record<string, State>> = {
  "a skill that is a link": {
    make: (f) => {
      asLink(f.loose);
    },
    says: "Accepted path binding changed",
  },
  "a skill that is a file": {
    make: (f) => {
      asFile(f.loose);
    },
    says: "Installed bytes differ from the accepted image",
  },
  "a skill that is a pipe": {
    make: (f) => {
      away(f.loose);
      pipe(f.loose);
    },
    says: "Unsupported installed entry",
  },
  "a skill that holds a link": {
    make: (f) => {
      withLink(f.loose);
    },
    says: "Refusing a linked tree entry",
  },
  "a skill that holds a pipe": {
    make: (f) => {
      pipe(path.join(f.loose, "pipe"));
    },
    says: "Unsupported installed entry",
  },
  "a skill that holds a repository": {
    make: (f) => {
      write(path.join(f.loose, ".git/x"), "x");
    },
    says: "Unowned tree content preserved",
  },
  "a skill that is edited before it is checked": {
    make: (f) => {
      reviseLoose(f, "A second loose skill.\n");
    },
    during: (f) => afterRename((at) => at === f.loose, withExtra),
    says: "Effective output failed verification",
  },
  "a skill that was edited half-way through an earlier update": {
    make: async (f) => {
      reviseLoose(f, "A third loose skill.\n");
      const end = afterRename((at) => at === f.loose, withExtra);
      expect(await observedUpdate(f)).not.toBeNull();
      end();
    },
    says: "Unknown partial installation preserved",
  },
  "a skill whose staged copy differs from its release": {
    make: (f) => {
      reviseLoose(f, "A fourth loose skill.\n");
    },
    during: () =>
      whileStaging((file) => {
        realWrite(file, "A fourth lo");
      }),
    says: "Prepared stage failed verification",
  },
  "a skill whose staged copy was edited after a stop": {
    make: async (f) => {
      reviseLoose(f, "A fifth loose skill.\n");
      let staged = "";
      const end = whileStaging((file) => {
        staged = file;
        realWrite(file, "A fifth lo");
        throw Object.assign(new Error("stopped"), { code: "EIO" });
      });
      expect(await observedUpdate(f)).not.toBeNull();
      end();
      write(staged, "Mine.\n");
    },
    says: "Prepared stage was edited",
  },
  "a skill whose place for the old copy is taken": {
    make: (f) => {
      reviseLoose(f, "A sixth loose skill.\n");
    },
    during: () =>
      whileStaging((file, bytes) => {
        realWrite(file, String(bytes));
        realMkdir(path.join(file, "../../displaced"));
      }),
    says: "Displaced tree already exists",
  },
  "a skills folder that became a link": {
    make: (f) => {
      asLink(path.dirname(f.loose));
    },
    says: "Accepted path binding changed",
  },
  "a skills folder that was a link before the first update": {
    before: (f) => {
      fs.mkdirSync(path.dirname(f.loose), { recursive: true });
      asLink(path.dirname(f.loose));
    },
    says: "Refusing to replace",
  },
  "a skills folder that was a file before the first update": {
    before: (f) => {
      write(path.dirname(f.loose), "Mine.\n");
    },
    says: "Refusing to replace",
  },
  "a Codex home that is a link to a folder without skills": {
    before: linkedCodexHome,
    says: (f) => STEPS.makeFolder(path.dirname(f.loose)),
  },
  "a Codex home that leads to a copy of the one before": {
    before: (f) => {
      linkedCodexHome(f);
      fs.mkdirSync(path.dirname(f.loose));
    },
    make: (f) => {
      const copy = path.join(tempDir("dotfiles-copy-"), "codex");
      fs.cpSync(fs.realpathSync(f.roots.codexHome), copy, { recursive: true });
      fs.rmSync(f.roots.codexHome);
      fs.symlinkSync(copy, f.roots.codexHome);
    },
    says: "Accepted path binding changed",
  },
  "a skill and rules that no receipt accounts for": {
    make: (f) => {
      away(receiptOf(f, "loose"));
      write(path.join(f.loose, "SKILL.md"), "Mine.\n");
      away(rulesReceipt(f));
      write(f.rules, "Mine.\n");
    },
    says: "Unverified existing content preserved",
  },
  "rules that are a folder": {
    make: (f) => {
      away(f.rules);
      fs.mkdirSync(f.rules);
    },
    says: "Installed bytes differ from the accepted image",
  },
  "rules that are a link": {
    make: (f) => {
      asLink(f.rules);
    },
    says: "Shared rules link was retargeted",
  },
  "shared rules whose link leads to another file": {
    before: sharedRules,
    make: (f) => {
      fs.rmSync(claudeRules(f));
      const other = write(path.join(f.dir, "other.md"), "Managed rules.\n");
      fs.symlinkSync(other, claudeRules(f));
    },
    says: "Accepted path binding changed",
  },
  "shared rules whose link became a file": {
    before: sharedRules,
    make: (f) => {
      fs.rmSync(claudeRules(f));
      write(claudeRules(f), "Managed rules.\n");
    },
    says: "Shared rules link was retargeted",
  },
  "npm's settings that are a folder": {
    make: (f) => {
      away(npmrc(f));
      fs.mkdirSync(npmrc(f));
    },
    says: "Managed npmrc path is not a file",
  },
  "npm's settings with another value, whose receipt holds no JSON": {
    make: (f) => {
      write(receiptOf(f, "npm"), "{");
      write(npmrc(f), "min-release-age=9\n");
    },
    says: "min-release-age = 3 in ",
  },
  "npm's settings that are a link": {
    make: (f) => {
      asLink(npmrc(f));
    },
    says: "Accepted path binding changed",
  },
};

// In each of these states a receipt of a skill, of a plugin of each kind and of a settings file is broken at once.
const BROKEN_RECEIPTS: Readonly<Record<string, State>> = {
  "that hold no JSON": {
    make: holding(() => "{"),
    says: "Accepted installation receipt that is not JSON",
  },
  "of another schema": {
    make: holding(() => '{"schema":9}'),
    says: "Unsupported accepted installation receipt",
  },
  "without a record": {
    make: holding((name) =>
      JSON.stringify({ schema: 1, identity: RECEIPTS[name], accepted: null }),
    ),
    says: "Empty accepted installation receipt",
  },
  "with a record that is a number": {
    make: holding((name) =>
      JSON.stringify({ schema: 1, identity: RECEIPTS[name], accepted: 1 }),
    ),
    says: "Malformed accepted installation receipt",
  },
  "with an image that is a number": {
    make: eachReceipt((f, name) => {
      editReceipt(f, name, (accepted) => {
        accepted["image"] = 1;
      });
    }),
    says: "Malformed accepted image",
  },
  "with an image of nothing": {
    make: eachReceipt((f, name) => {
      editReceipt(f, name, (accepted) => {
        accepted["image"] = { kind: "absent" };
      });
    }),
    says: "Installed bytes differ from the accepted image",
  },
  "without a path": {
    make: eachReceipt((f, name) => {
      editReceipt(f, name, (accepted) => {
        delete accepted["path"];
      });
    }),
    says: "Malformed accepted image",
  },
  "with a malformed binding": {
    make: eachReceipt((f, name) => {
      editReceipt(f, name, (accepted) => {
        accepted["bindings"] = [{}];
      });
    }),
    says: "Malformed path binding",
  },
  "of the rules that hold no JSON": {
    make: (f) => {
      write(rulesReceipt(f), "{");
    },
    says: "Accepted installation receipt that is not JSON",
  },
  "of a replacement that an earlier engine left unfinished": {
    make: (f) => {
      for (const name of ["codex", "claude", "aligned"] as const) {
        editReceipt(f, name, (accepted, receipt) => {
          const { image, bindings, path: at } = accepted;
          receipt["pending"] = {
            target: accepted,
            bindings,
            before: image,
            before_path: at,
            destination_before: image,
            swap_before: image,
            staged: `${String(at)}.staged`,
            displaced: `${String(at)}.displaced`,
          };
        });
      }
    },
    says: "its receipt records an in-place plugin replacement",
  },
};

// One device serves every state that needs no other start, since each leaves it as a finished update does.
let settled: Fixture | null = null;

async function deviceFor({ before, make }: State): Promise<Fixture> {
  const last = before === undefined ? settled : null;
  if (last !== null) {
    settled = null;
    return last;
  }
  const f = observedDevice();
  before?.(f);
  if (make !== undefined) expect(await observedUpdate(f)).toBeNull();
  return f;
}

async function goesThrough(state: State): Promise<void> {
  const f = await deviceFor(state);
  await state.make?.(f);
  const end = state.during?.(f);
  const messages = await observedUpdate(f).finally(() => end?.());
  if (state.says === null) {
    expect(messages).toBeNull();
  } else {
    const { says } = state;
    expect(messages?.join("\n")).toContain(
      typeof says === "string" ? says : says(f),
    );
    let left = messages;
    for (let round = 0; round < (state.rounds ?? 1); round += 1) {
      followAll(left ?? []);
      left = await observedUpdate(f);
    }
    expect(left).toBeNull();
  }
  if (state.before === undefined) settled = f;
}

// These states need links and pipes that a Windows account can't make.
describe.skipIf(process.platform === "win32")(
  "doing what each message says lets the next update go through, for",
  () => {
    for (const [what, states] of Object.entries({
      "a plugin of Codex": PLUGINS_OF_CODEX,
      "a plugin of Claude Code": PLUGINS_OF_CLAUDE_CODE,
      "": SKILLS_RULES_AND_SETTINGS,
      receipts: BROKEN_RECEIPTS,
    })) {
      for (const [title, state] of Object.entries(states)) {
        test(`${what} ${title}`.trim(), () => goesThrough(state));
      }
    }
  },
);

// The two of codex-runtime.ts and the three of git-adapter.ts are followed in codex-runtime.test.ts and
// stop-steps.test.ts. No state here reaches three others, because something stops first with the same folder to move:
// "Unowned tree content preserved" in accepted-apply.ts and in before() of accepted-installations.ts, and "The adapted
// build the personal catalog names was edited".
test("each step that moves or makes something is counted here, so that a new one gets its state too", () => {
  const source = path.join(import.meta.dir, "..", "src");
  const calls: Record<string, number> = {};
  for (const file of new Bun.Glob("**/*.ts").scanSync(source)) {
    const count = read(path.join(source, file)).match(
      /STEPS\.(?:moveAside|moveBuild|makeFolder|startOver|clearCheckout|keepCommits)\(/gu,
    )?.length;
    if (count !== undefined) calls[file.replaceAll("\\", "/")] = count;
  }
  expect(calls).toEqual({
    "accepted-apply.ts": 10,
    "accepted-installations.ts": 20,
    "claude-host.ts": 3,
    "codex-host/filesystem.ts": 1,
    "codex-host/observe-inventory.ts": 2,
    "codex-runtime.ts": 2,
    "host-observation.ts": 1,
    "installed-image.ts": 7,
    "profile-plugins.ts": 3,
    "pull/git-adapter.ts": 3,
    "recipe-builder.ts": 5,
    "sync-hosts.ts": 1,
  });
});
