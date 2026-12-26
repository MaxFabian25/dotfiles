// The states of Claude Code's plugins, and of the skills, rules and settings of both. moved-paths.ts says what these
// tests do.
import { afterAll, expect } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { STEPS } from "../src/index.ts";
import { cleanUp, read, tempDir, write } from "./apply-fixtures.ts";
import {
  afterRename,
  alignedBuild,
  asBrokenLink,
  asFile,
  asLink,
  asLoop,
  away,
  claudeKit,
  claudeKits,
  claudeRules,
  collectionBuild,
  edit,
  followEach,
  linkedCodexHome,
  market,
  newSkill,
  npmrc,
  pipe,
  realMkdir,
  realWrite,
  receiptOf,
  rulesReceipt,
  sharedRules,
  whileStaging,
  withExtra,
  withLink,
  ownDevice,
} from "./moved-paths.ts";
import type { State } from "./moved-paths.ts";
import {
  observedUpdate,
  releaseAligned,
  taintNext,
} from "./observed-device.ts";

afterAll(cleanUp);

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
  "whose folder of versions is a file": {
    make: (f) => {
      asFile(claudeKits(f));
    },
    says: (f) => STEPS.moveBuild(claudeKits(f)),
  },
  "whose folder of versions leads to itself": {
    make: (f) => {
      asLoop(claudeKits(f));
    },
    says: (f) => STEPS.moveAside(claudeKits(f)),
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
    says: (f) => STEPS.moveBuild(collectionBuild(f)),
  },
  "whose build in personal-collections is gone": {
    make: (f) => {
      away(collectionBuild(f));
    },
    says: null,
  },
  "whose build is gone and which a project has too": {
    before: ownDevice,
    make: (f) => {
      const file = path.join(claudeKits(f), "../../../installed_plugins.json");
      write(file, read(file).replace('"scope": "user"', '"scope": "project"'));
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
  "whose unreadable build is below a link to another place in personal-collections":
    {
      before: ownDevice,
      make: (f) => {
        const build = collectionBuild(f);
        write(path.join(build, "skills/one/SKILL.md"), "Mine.\n");
        const folder = path.dirname(build);
        fs.renameSync(folder, `${folder}-moved`);
        fs.symlinkSync(`${folder}-moved`, folder);
      },
      says: (f) => STEPS.moveBuild(collectionBuild(f)),
    },
  "whose build in codex-aligned is below a file": {
    make: (f) => {
      asFile(path.dirname(alignedBuild(f)));
    },
    says: (f) => STEPS.moveBuild(path.join(market(f), "plugins/aligned")),
  },
  "whose folder of builds in codex-aligned is a file": {
    make: (f) => {
      asFile(path.join(market(f), "plugins"));
    },
    says: (f) => STEPS.moveBuild(path.join(market(f), "plugins")),
  },
  "whose folder of builds in codex-aligned leads to itself": {
    make: (f) => {
      asLoop(path.join(market(f), "plugins"));
    },
    says: (f) => STEPS.moveAside(path.join(market(f), "plugins")),
  },
  "whose build in personal-collections is below a file": {
    make: (f) => {
      asFile(path.dirname(collectionBuild(f)));
    },
    says: (f) =>
      STEPS.moveBuild(path.join(f.roots.engine, "claude/plugins/kit")),
  },
  "whose folder of builds in personal-collections is a file": {
    make: (f) => {
      asFile(path.join(f.roots.engine, "claude/plugins"));
    },
    says: (f) => STEPS.moveBuild(path.join(f.roots.engine, "claude/plugins")),
  },
  "whose folder of builds in personal-collections leads to itself": {
    make: (f) => {
      asLoop(path.join(f.roots.engine, "claude/plugins"));
    },
    says: (f) => STEPS.moveAside(path.join(f.roots.engine, "claude/plugins")),
  },
  "whose build in codex-aligned is below a link": {
    make: (f) => {
      asLink(path.dirname(alignedBuild(f)));
    },
    says: (f) => STEPS.moveBuild(path.join(market(f), "plugins/aligned")),
  },
  "whose folder of builds in codex-aligned is a link": {
    make: (f) => {
      asLink(path.join(market(f), "plugins"));
    },
    says: (f) => STEPS.moveBuild(path.join(market(f), "plugins")),
  },
  "whose build in personal-collections is below a link": {
    make: (f) => {
      asLink(path.dirname(collectionBuild(f)));
    },
    says: (f) =>
      STEPS.moveBuild(path.join(f.roots.engine, "claude/plugins/kit")),
  },
  "whose folder of builds in personal-collections is a link": {
    make: (f) => {
      asLink(path.join(f.roots.engine, "claude/plugins"));
    },
    says: (f) => STEPS.moveBuild(path.join(f.roots.engine, "claude/plugins")),
  },
  "whose build in codex-aligned is in a folder that can't be read": {
    make: (f) => {
      fs.chmodSync(path.join(market(f), "plugins/aligned"), 0);
    },
    says: (f) =>
      `permission denied, stat '${alignedBuild(f)}' · ${STEPS.allowAccess(path.join(market(f), "plugins/aligned"))}`,
  },
  "whose build in personal-collections is in a folder that can't be read": {
    make: (f) => {
      fs.chmodSync(path.join(f.roots.engine, "claude/plugins/kit"), 0);
    },
    says: (f) =>
      `permission denied, stat '${collectionBuild(f)}' · ${STEPS.allowAccess(path.join(f.roots.engine, "claude/plugins/kit"))}`,
  },
  "whose cache folder is in a folder that can't be read": {
    make: (f) => {
      fs.chmodSync(claudeKits(f), 0);
    },
    says: (f) => STEPS.allowAccess(claudeKits(f)),
  },
  "whose folder of versions and all that it holds can't be read": {
    make: (f) => {
      fs.chmodSync(path.join(claudeKit(f), "skills/one"), 0);
      fs.chmodSync(claudeKit(f), 0);
      fs.chmodSync(claudeKits(f), 0);
    },
    says: (f) => STEPS.allowAccess(claudeKits(f)),
  },
  "whose cache folder can't be read": {
    make: (f) => {
      fs.chmodSync(claudeKit(f), 0);
    },
    says: "give this account the right to read and change ",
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
      newSkill(f);
    },
    during: (f) => afterRename((at) => at === f.loose, withExtra),
    says: "Effective output failed verification",
  },
  "a skill that was edited half-way through an earlier update": {
    make: async (f) => {
      newSkill(f);
      const end = afterRename((at) => at === f.loose, withExtra);
      const messages = await observedUpdate(f).finally(end);
      expect(messages).not.toBeNull();
    },
    says: "Unknown partial installation preserved",
  },
  "a skill whose staged copy differs from its release": {
    make: (f) => {
      newSkill(f);
    },
    during: () =>
      whileStaging((file) => {
        realWrite(file, "A loose");
      }),
    says: "Prepared stage failed verification",
  },
  "a skill whose staged copy was edited after a stop": {
    make: async (f) => {
      newSkill(f);
      let staged = "";
      const end = whileStaging((file) => {
        staged = file;
        realWrite(file, "A loose");
        throw Object.assign(new Error("stopped"), { code: "EIO" });
      });
      const messages = await observedUpdate(f).finally(end);
      expect(messages).not.toBeNull();
      write(staged, "Mine.\n");
    },
    says: "Prepared stage was edited",
  },
  "a skill whose place for the old copy is taken": {
    make: (f) => {
      newSkill(f);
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
    says: "{codex_home}/skills: it is there, but it is not a folder",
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
    // Only a build tells whether a folder of the release's version holds the release, so the next stop names that one.
    newerRounds: 2,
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
      write(npmrc(f), "min-release-age=1\n");
    },
    says: " and set min-release-age = ",
  },
  "npm's settings that are a link": {
    make: (f) => {
      asLink(npmrc(f));
    },
    says: "Accepted path binding changed",
  },
};

followEach("a plugin of Claude Code", PLUGINS_OF_CLAUDE_CODE);
followEach("", SKILLS_RULES_AND_SETTINGS);
