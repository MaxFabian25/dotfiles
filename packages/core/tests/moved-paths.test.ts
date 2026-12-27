// The states of Codex's plugins and of the receipts. moved-paths.ts says what these tests do.
import { afterAll, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { EntrySource, STEPS } from "../src/index.ts";
import { isOldPluginLink } from "../src/installed-image.ts";
import { cleanUp, kitFolder, read, write } from "./apply-fixtures.ts";
import { stepOf } from "./follow-step.ts";
import {
  RECEIPTS,
  accountHome,
  accountKits,
  afterRename,
  asFile,
  asLink,
  away,
  catalog,
  codexKit,
  codexPlugin,
  eachReceipt,
  edit,
  editReceipt,
  followEach,
  holding,
  newest,
  oldest,
  receiptOf,
  rulesReceipt,
  stagedSource,
  withExtra,
  withLink,
} from "./moved-paths.ts";
import type { State } from "./moved-paths.ts";
import {
  observedDevice,
  releaseNewer,
  addRepositoryPlugin,
  observedUpdate,
  taintNext,
} from "./observed-device.ts";
import { gitIn } from "./pull-fixtures.ts";

afterAll(cleanUp);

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
  "with a link that the engine left for an old folder, and whose receipt holds no JSON":
    {
      before: (f) => {
        f.codexProcesses = ["10:1"];
      },
      make: async (f) => {
        const old = codexKit(f);
        releaseNewer(f);
        expect(await observedUpdate(f)).toBeNull();
        expect(isOldPluginLink(old)).toBe(true);
        write(receiptOf(f, "codex"), "{");
      },
      says: "Accepted installation receipt that is not JSON",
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
    says: null,
  },
  "that loads a version folder that no receipt names": {
    make: (f) => {
      write(
        path.join(kitFolder(f), "9.0.0/skills/one/SKILL.md"),
        read(path.join(codexKit(f), "skills/one/SKILL.md")),
      );
    },
    says: "9.0.0",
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
      const { source } = f.setup.packages["aligned"] ?? {};
      if (!EntrySource.$is("LocalSource")(source)) throw new Error("no source");
      const folder = source.digest.slice("sha256:".length);
      edit(path.join(f.roots.engine, "owned/aligned", folder));
      away(codexPlugin(f, "aligned"));
    },
    says: "the cached owned source was edited",
  },
  "whose build from a snapshot was edited in the engine": {
    make: (f) => {
      const version = f.setup.lock["kit"]?.trees["codex"]?.version ?? "";
      edit(path.join(f.roots.engine, "kit", version));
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

// In each of these states a receipt of a skill, of a plugin of each kind and of a settings file is broken at once.
const BROKEN_RECEIPTS: Readonly<Record<string, State>> = {
  "that hold no JSON": {
    make: holding(() => "{"),
    says: "Accepted installation receipt that is not JSON",
    newerSays: [
      ", and without a receipt nothing accounts for ",
      ", from which a running Codex session can still read its skills · ",
      "end the Claude Code sessions that can load this build, and move ",
    ],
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
    newerRounds: 2,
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
  "in a folder that can't be read": {
    make: (f) => {
      fs.chmodSync(f.receipts, 0);
    },
    says: (f) => STEPS.allowAccess(f.receipts),
    newerSays: ["give this account the right to read and change "],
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

followEach("a plugin of Codex", PLUGINS_OF_CODEX);
followEach("receipts", BROKEN_RECEIPTS);

test.skipIf(process.platform === "win32")(
  "receipts that can't be read don't count as missing, so nothing but their folder is named",
  async () => {
    const f = observedDevice();
    expect(await observedUpdate(f)).toBeNull();
    releaseNewer(f);
    fs.chmodSync(f.receipts, 0);
    const messages = await observedUpdate(f).finally(() => {
      fs.chmodSync(f.receipts, 0o700);
    });
    expect([...new Set(messages?.map(stepOf))]).toEqual([
      STEPS.allowAccess(f.receipts),
    ]);
  },
);

// The two of codex-runtime.ts, the one of drift.ts and the three of git-adapter.ts are followed in codex-runtime.test.ts
// and stop-steps.test.ts. No state here reaches three others, because something stops first with the same folder to move:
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
    "accepted-installations.ts": 23,
    "claude-host.ts": 3,
    "codex-host/filesystem.ts": 1,
    "codex-host/observe-inventory.ts": 2,
    "codex-runtime.ts": 2,
    "drift.ts": 1,
    "host-observation.ts": 3,
    "installed-image.ts": 7,
    "profile-plugins.ts": 3,
    "pull/git-adapter.ts": 3,
    "recipe-builder.ts": 5,
    "sync-hosts.ts": 1,
  });
});
