// Each step that a stop recommends, followed to its end: set up the stop, do what its text says and nothing else, and
// see the next update go through. `follow` reads the files to touch from the text, so a step that names a wrong file,
// or too few of them, fails here.
import { afterEach, describe, expect, spyOn, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { CommandRunner, ProcessLock } from "@dotfiles/platform";
import { Effect, Layer, Result } from "effect";
import {
  EntrySource,
  Install,
  PackageBuilder,
  STEPS,
  applySync,
  computeIntent,
  installTools,
  planExitCode,
  stopText,
  withPullLock,
} from "../src/index.ts";
import type { MiseInstallError, Package } from "../src/index.ts";
import {
  cleanUp,
  fixture,
  installed,
  kitFolder,
  noValidation,
  observe,
  owner,
  plan,
  read,
  releaseSetting,
  reviseLoose,
  tempDir,
  write,
} from "./apply-fixtures.ts";
import type { Fixture } from "./apply-fixtures.ts";
import {
  ENV,
  Pair,
  bun,
  commit,
  fakeSync,
  gitIn,
  listener,
  runPull,
} from "./pull-fixtures.ts";
import type { RunOptions } from "./pull-fixtures.ts";

const pairs: Array<Pair> = [];
function pair(): Pair {
  const made = new Pair();
  pairs.push(made);
  return made;
}
afterEach(() => {
  for (const made of pairs.splice(0)) made.dispose();
  cleanUp();
});

const LOOSE = "codex:LOOSE_SKILL:{codex_home}/skills/loose";
const realRename = fs.renameSync;
const realWrite = fs.writeFileSync;

/** The step in a stop's text, which stands at the end of its first line. */
function stepOf(message: string): string {
  const [first = ""] = message.split("\n");
  const at = first.lastIndexOf(" · ");
  if (at === -1) throw new Error(`no step in: ${message}`);
  return first.slice(at + 3);
}

/** Move the files and take out the keys that a stop's step names. */
function follow(message: string): void {
  const step = stepOf(message);
  const moved = /move (.+?) into a backup folder elsewhere/u.exec(step);
  for (const file of moved?.[1]?.split(" and ") ?? []) {
    fs.renameSync(
      file,
      path.join(tempDir("dotfiles-aside-"), path.basename(file)),
    );
  }
  const keys = /note the values of (.+) in (.+) and take those keys out/u.exec(
    step,
  );
  if (keys !== null) {
    const [, names = "", file = ""] = keys;
    const lines = read(file)
      .split("\n")
      .filter(
        (line) => !names.split(", ").includes(line.split("=")[0]?.trim() ?? ""),
      );
    fs.writeFileSync(file, lines.join("\n"));
  }
}

/** An applying update: null when it goes through, else what it or its attention rows say. */
async function update(
  f: Fixture,
  whilePreparing?: () => void,
): Promise<string | null> {
  const current = await plan(f);
  const outcome = await Effect.runPromise(
    Effect.result(
      applySync(f.setup, f.device, current, {
        backupEdits: () => {},
        configurations: f.configurations,
        validate: noValidation,
        approvedHooks: null,
        validateProposed: () => Effect.sync(() => whilePreparing?.()),
        observe: () => ({ codex: observe(f) }),
        held: f.held,
      }),
    ).pipe(
      Effect.provide(Layer.mergeAll(CommandRunner.layer, ProcessLock.layer)),
    ),
  );
  if (Result.isFailure(outcome)) {
    const { message } = outcome.failure;
    return stepOf(message) === STEPS.clearRows()
      ? current.blocked.map(({ detail }) => detail).join("\n")
      : message;
  }
  expect(planExitCode(outcome.success.plan)).toBe(0);
  return null;
}

/** The text of an update that stops. */
async function stop(f: Fixture, whilePreparing?: () => void): Promise<string> {
  const message = await update(f, whilePreparing);
  if (message === null) throw new Error("the update did not stop");
  return message;
}

/** Follow a stop to an update that goes through. A step may take rounds updates, when an earlier one names more. */
async function clears(f: Fixture, message: string, rounds = 1): Promise<void> {
  let said: string | null = message;
  for (let round = 0; round < rounds && said !== null; round += 1) {
    follow(said);
    said = await update(f);
  }
  expect(said).toBeNull();
}

const settled = async (f: Fixture) => {
  expect(await update(f)).toBeNull();
  return f;
};

/** A pull that stops, what its step asks for, and then a pull that goes through. */
async function pullClears(
  step: string,
  options: RunOptions,
  act: () => void,
  p = pair(),
  then: RunOptions = options,
): Promise<string> {
  const ending = await runPull(p, { apply: true, ...options });
  expect(ending.exitCode).toBe(3);
  expect(stepOf(ending.stop ?? "")).toBe(step);
  act();
  const next = await runPull(p, { apply: true, ...then });
  expect([next.exitCode, next.stop]).toEqual([0, null]);
  return ending.stop ?? "";
}

/** Run the git commands that a step gives in backticks, in the checkout that the stop names. */
function runGit(tree: string, step: string, tested = ""): void {
  const [, commands = ""] = /`(git .+?)`/u.exec(step) ?? [];
  for (const command of commands.replace("COMMIT", tested).split(" && ")) {
    gitIn(tree, ...command.split(" ").slice(1));
  }
}

const UPDATE = { update: true } as const;

const follows = {
  pullAgain: {
    "after an edit during the update, whose own stop then names what to move":
      async () => {
        const f = fixture();
        const message = await stop(f, () => {
          write(path.join(f.loose, "SKILL.md"), "Written during the sync.\n");
        });
        expect(stepOf(message)).toBe(STEPS.pullAgain());
        await clears(f, message, 2);
        expect(read(path.join(f.loose, "SKILL.md"))).toBe("A loose skill.\n");
      },
    "after an edit since the plan": async () => {
      const f = await settled(fixture());
      reviseLoose(f, "A second loose skill.\n");
      const message = await stop(f, () => {
        write(path.join(f.loose, "SKILL.md"), "Written during the sync.\n");
      });
      expect(stepOf(message)).toBe(STEPS.pullAgain());
      await clears(f, message);
    },
  },
  clearRows: {
    "on every row of a plan with two blockers": async () => {
      const f = fixture();
      write(path.join(f.loose, "SKILL.md"), "Someone else's skill.\n");
      write(f.rules, "Someone else's rules.\n");
      const rows = (await plan(f)).blocked.map(({ detail }) => detail);
      expect(rows).toHaveLength(2);
      for (const row of rows) follow(row);
      expect(await update(f)).toBeNull();
    },
  },
  backedUp: {
    "for an edited skill and an edited plugin": async () => {
      const f = await settled(fixture());
      write(path.join(f.loose, "SKILL.md"), "My edit.\n");
      write(path.join(installed(f) ?? "", "ordinary.txt"), "My edit.\n");
      const rows = (await plan(f)).blocked.map(({ detail }) => stepOf(detail));
      expect(rows).toEqual([STEPS.backedUp(), STEPS.backedUp()]);
      expect(await update(f)).toBeNull();
    },
  },
  moveAside: {
    "a skill that no receipt accounts for": async () => {
      const f = fixture();
      write(path.join(f.loose, "SKILL.md"), "Someone else's skill.\n");
      await clears(f, await stop(f));
    },
    "a rules file that no receipt accounts for": async () => {
      const f = fixture();
      write(f.rules, "Someone else's rules.\n");
      await clears(f, await stop(f));
      expect(read(f.rules)).toBe("Managed rules.\n");
    },
    "a skill whose replacement was edited half-way, with its receipt":
      async () => {
        const f = await settled(fixture());
        reviseLoose(f, "A second loose skill.\n");
        const spy = spyOn(fs, "renameSync").mockImplementation(
          (source, target) => {
            realRename(source, target);
            if (
              path.basename(String(source)) === "staged" &&
              String(target) === f.loose
            ) {
              realWrite(path.join(f.loose, "SKILL.md"), "Mine.\n");
            }
          },
        );
        let message: string;
        try {
          message = await stop(f);
        } finally {
          spy.mockRestore();
        }
        expect(message).toContain("Effective output failed verification");
        const [row] = (await plan(f)).blocked;
        expect(row?.detail).toContain("Unknown partial installation preserved");
        expect(stepOf(row?.detail ?? "")).toBe(stepOf(message));
        await clears(f, message);
      },
    "a staged copy that differs from its release": async () => {
      const f = await settled(fixture());
      reviseLoose(f, "A second loose skill.\n");
      const spy = spyOn(fs, "writeFileSync").mockImplementation(
        (target, bytes, options) => {
          const staged = String(target).endsWith(
            path.join("staged", "SKILL.md"),
          );
          realWrite(target, staged ? "A second lo" : bytes, options);
        },
      );
      let message: string;
      try {
        message = await stop(f);
      } finally {
        spy.mockRestore();
      }
      expect(message).toContain("Prepared stage failed verification");
      await clears(f, message);
    },
    "a receipt that can't be read, with what it accounts for": async () => {
      const f = await settled(fixture());
      for (const identity of [LOOSE, "plugin:codex:kit@personal"]) {
        write(owner(f).receiptPath(identity), "{");
        await clears(f, await stop(f));
      }
    },
    "an edited build that the personal catalog names": async () => {
      const f = await settled(fixture());
      const sources = path.join(f.roots.agentsHome, "plugins/sources/kit");
      const [build = ""] = fs.readdirSync(sources);
      write(path.join(sources, build, "ordinary.txt"), "My edit.\n");
      await clears(f, await stop(f));
    },
    "an edited copy of the plugin's source": async () => {
      const f = await settled(fixture());
      const cache = path.join(f.roots.engine, "owned", "kit");
      const [copy = ""] = fs.readdirSync(cache);
      write(path.join(cache, copy, "ordinary.txt"), "My edit.\n");
      fs.rmSync(kitFolder(f), { recursive: true });
      const message = await stop(f);
      expect(message).toContain("the cached owned source was edited");
      await clears(f, message);
    },
    ...(process.platform === "win32"
      ? {}
      : {
          "a plugin cache folder that is a link": async () => {
            const f = fixture();
            fs.mkdirSync(path.dirname(kitFolder(f)), { recursive: true });
            fs.symlinkSync(tempDir("dotfiles-outside-"), kitFolder(f), "dir");
            await clears(f, await stop(f));
          },
          "a recorded plugin folder and skill that became links": async () => {
            const f = await settled(fixture());
            for (const folder of [installed(f) ?? "", f.loose]) {
              const real = path.join(tempDir("dotfiles-outside-"), "real");
              fs.renameSync(folder, real);
              fs.symlinkSync(real, folder, "dir");
              await clears(f, await stop(f));
            }
          },
          "an edited build that Claude Code's catalog loads": async () => {
            const f = await settled(alignedKits());
            const market = path.join(
              f.roots.claudeHome,
              "marketplaces/codex-aligned",
            );
            const catalog = path.join(
              market,
              ".claude-plugin/marketplace.json",
            );
            const before = read(catalog);
            const builds = path.join(market, "plugins/kit");
            const [build = ""] = fs.readdirSync(builds);
            write(path.join(builds, build, "ordinary.txt"), "My edit.\n");
            await clears(f, await stop(f));
            expect(JSON.parse(read(catalog))).toEqual(JSON.parse(before));
          },
        }),
    "a local file that a release would overwrite": async () => {
      const p = pair();
      commit(p.publicOrigin, "ignored", "The release's.");
      write(path.join(p.public, ".git/info/exclude"), "ignored\n");
      write(path.join(p.public, "ignored"), "Mine.");
      await pullClears(
        STEPS.moveAside(path.join(p.public, "ignored")),
        UPDATE,
        () => {
          follow(` · ${STEPS.moveAside(path.join(p.public, "ignored"))}`);
        },
        p,
      );
    },
  },
  takeOut: {
    "a key that this machine set before the release managed it": async () => {
      const f = fixture();
      const npmrc = releaseSetting(f);
      write(npmrc, "fund=false\nmin-release-age=9\n");
      const message = await stop(f);
      expect(stepOf(message)).toBe(STEPS.takeOut(npmrc, ["min-release-age"]));
      await clears(f, message);
      expect(read(npmrc)).toContain("fund=false\n");
    },
  },
  startOver: {
    "for a settings file edited after its write was refused": async () => {
      const f = fixture();
      const npmrc = releaseSetting(f);
      await settled(f);
      write(
        path.join(f.dir, "public", "config", "npm", "npmrc.toml"),
        "min-release-age = 4\n",
      );
      f.held = { retries: true, attempts: 1, delaySeconds: 0 };
      const spy = spyOn(fs, "renameSync").mockImplementation(
        (source, target) => {
          if (String(target) === npmrc) {
            throw Object.assign(new Error("refused"), { code: "EACCES" });
          }
          realRename(source, target);
        },
      );
      try {
        await stop(f);
      } finally {
        spy.mockRestore();
        f.held = undefined;
      }
      write(npmrc, "min-release-age=9\n");
      const message = await stop(f);
      expect(stepOf(message)).toBe(
        STEPS.startOver(owner(f).receiptPath("configuration:npm-user"), npmrc, [
          "min-release-age",
        ]),
      );
      await clears(f, message);
    },
  },
  fixNamed: {
    "a catalog that holds no JSON": async () => {
      const f = fixture();
      const catalog = write(
        path.join(f.roots.agentsHome, "plugins", "marketplace.json"),
        "{",
      );
      const message = await stop(f);
      expect(message).toStartWith(`${catalog}: `);
      expect(stepOf(message)).toBe(STEPS.fixNamed());
      write(catalog, "{}");
      expect(await update(f)).toBeNull();
    },
  },
  newerRelease: {
    "whose lock fits its source": async () => {
      const f = fixture();
      const good = f.setup;
      const kit = good.lock["kit"];
      if (kit === undefined) throw new Error("no lock");
      const codex = { version: "1.0.0", digest: `sha256:${"0".repeat(64)}` };
      f.setup = {
        ...good,
        lock: { ...good.lock, kit: { ...kit, trees: { codex } } },
      };
      expect(stepOf(await stop(f))).toBe(STEPS.newerRelease());
      f.setup = good;
      expect(await update(f)).toBeNull();
    },
  },
  relock: {
    "whose entry changed without its lock": async () => {
      const f = fixture();
      const { lock } = f.setup;
      const loose = lock["loose"];
      if (loose === undefined) throw new Error("no lock");
      f.setup = {
        ...f.setup,
        lock: {
          ...lock,
          loose: { ...loose, intent: `sha256:${"9".repeat(64)}` },
        },
      };
      expect(stepOf(await stop(f))).toBe(
        STEPS.relock(
          "bun packages/cli/src/index.ts lock --entry loose --write",
        ),
      );
      f.setup = { ...f.setup, lock };
      expect(await update(f)).toBeNull();
    },
  },
  waitForLock: {
    "that another pull holds": async () => {
      const p = pair();
      const held = Promise.withResolvers<void>();
      const started = Promise.withResolvers<void>();
      const other = Effect.runPromise(
        withPullLock(
          path.join(p.state, "pull.lock"),
          0,
          { command: "dotfiles pull", say: listener().say },
          Effect.promise(() => {
            started.resolve();
            return held.promise;
          }),
        ).pipe(Effect.provide(ProcessLock.layer)),
      );
      await started.promise;
      const ending = await runPull(p, { apply: true });
      expect(stepOf(ending.stop ?? "")).toBe(STEPS.waitForLock());
      held.resolve();
      await other;
      expect((await runPull(p, { apply: true })).exitCode).toBe(0);
    },
  },
  reachOrigin: {
    "that could not be reached": async () => {
      const p = pair();
      const away = `${p.publicOrigin}-away`;
      fs.renameSync(p.publicOrigin, away);
      const step = STEPS.reachOrigin(p.public);
      const said = await pullClears(
        step,
        UPDATE,
        () => {
          expect(() => runGit(p.public, step)).toThrow();
          fs.renameSync(away, p.publicOrigin);
          runGit(p.public, step);
        },
        p,
      );
      const [first, ...git] = said.split("\n");
      expect(first).toStartWith(
        `${p.public}: could not read the newest release from origin: git fetch failed · `,
      );
      expect(git.join("\n")).toContain("public-origin");
    },
  },
  fixBelow: {
    "when a Codex command fails": async () => {
      const f = fixture();
      const fault = write(path.join(f.bin, "fail"), "plugin add");
      const message = await stop(f);
      expect(stepOf(message)).toBe(STEPS.fixBelow("Codex"));
      expect(message.split("\n")[1]).toBe("the stand-in was told to fail");
      fs.rmSync(fault);
      expect(await update(f)).toBeNull();
    },
  },
  lookAbove: {
    "when mise can't install a tool": async () => {
      const p = pair();
      const { config, withMise } = miseHome(p);
      const said = await pullClears(
        STEPS.lookAbove("mise"),
        { installTools: withMise("process.exit(1);") },
        () => {},
        p,
        { installTools: withMise("") },
      );
      expect(said).toContain(config);
    },
  },
  installMise: {
    "when the setup pins tools and mise isn't there": async () => {
      const p = pair();
      const { withMise } = miseHome(p);
      await pullClears(
        STEPS.installMise(),
        { installTools: withMise(null) },
        () => {},
        p,
        { installTools: withMise("") },
      );
    },
  },
  crashed: {
    once: async () => {
      await pullClears(
        STEPS.crashed(),
        { sync: fakeSync("crash", 0).layer },
        () => {},
      );
    },
  },
  canonicalHome: {
    "when CODEX_HOME is a link": async () => {
      const p = pair();
      const linked = path.join(p.root, "linked");
      // A junction needs no rights on Windows, and other systems ignore the type.
      fs.symlinkSync(tempDir("dotfiles-outside-"), linked, "junction");
      await pullClears(
        STEPS.canonicalHome(),
        { env: { ...ENV, CODEX_HOME: linked } },
        () => {},
        p,
        { env: ENV },
      );
    },
  },
  // These have the devices they need in other files.
  reachAddress: { inFile: "codex-runtime.test.ts" },
  thatCheckout: { inFile: "sync-cli.test.ts" },
  repairRecord: { inFile: "accepted-apply.test.ts" },
  markTested: {
    "on an origin without a tested branch": async () => {
      const p = pair();
      const newest = commit(p.publicOrigin, "content", "next");
      p.setTested(p.publicOrigin, null);
      await pullClears(
        STEPS.markTested(),
        UPDATE,
        () => {
          runGit(p.public, STEPS.markTested(), newest);
        },
        p,
      );
      expect(p.head(p.public)).toBe(newest);
    },
  },
  moveTested: {
    "from a commit that main lacks": async () => {
      const p = pair();
      const newest = commit(p.publicOrigin, "content", "next");
      gitIn(p.publicOrigin, "switch", "-q", "-c", "unmerged");
      p.setTested(p.publicOrigin, commit(p.publicOrigin, "content", "never"));
      gitIn(p.publicOrigin, "switch", "-q", "main");
      await pullClears(
        STEPS.moveTested(),
        UPDATE,
        () => {
          runGit(p.public, STEPS.moveTested(), newest);
        },
        p,
      );
      expect(p.head(p.public)).toBe(newest);
    },
  },
  switchToMain: {
    "from another branch": async () => {
      const p = pair();
      gitIn(p.public, "switch", "-q", "-c", "topic");
      await pullClears(
        STEPS.switchToMain(),
        UPDATE,
        () => {
          runGit(p.public, STEPS.switchToMain());
        },
        p,
      );
    },
  },
  update: {
    "when a newer release is out": async () => {
      const p = pair();
      const newest = commit(p.publicOrigin, "content", "next");
      await pullClears(STEPS.update(), {}, () => {}, p, UPDATE);
      expect(p.head(p.public)).toBe(newest);
    },
  },
  clearCheckout: {
    "by moving the files that the stop names": async () => {
      const p = pair();
      write(path.join(p.public, "draft"), "Mine.");
      const said = await pullClears(
        STEPS.clearCheckout(),
        UPDATE,
        () => {
          fs.renameSync(path.join(p.public, "draft"), path.join(p.root, "d"));
        },
        p,
      );
      expect(said).toContain(`${p.public}: local changes in draft;`);
    },
    "by committing them to another branch": async () => {
      const p = pair();
      write(path.join(p.public, "content"), "Mine.");
      await pullClears(
        STEPS.clearCheckout(),
        UPDATE,
        () => {
          gitIn(p.public, "switch", "-q", "-c", "mine");
          commit(p.public, "content", "Mine.");
          gitIn(p.public, "switch", "-q", "main");
        },
        p,
      );
    },
  },
  keepCommits: {
    "that main lacks, on a branch of their own": async () => {
      const p = pair();
      const mine = commit(p.public, "content", "An unreviewed commit.");
      const newest = commit(p.publicOrigin, "content", "next");
      await pullClears(
        STEPS.keepCommits(),
        UPDATE,
        () => {
          runGit(p.public, STEPS.keepCommits());
        },
        p,
      );
      expect(p.head(p.public)).toBe(newest);
      expect(gitIn(p.public, "rev-parse", "local-work")).toBe(mine);
    },
  },
} satisfies Record<
  keyof typeof STEPS,
  Readonly<Record<string, () => Promise<void>>> | { readonly inFile: string }
>;

/** A home whose mise config pins a tool, and the pull's own installer with a mise that runs code, or with none. */
function miseHome(p: Pair) {
  const config = write(
    path.join(p.home, ".config", "mise", "config.toml"),
    '[tools]\nnpm = "12.2.0"\n',
  );
  const withMise =
    (code: string | null) =>
    (home: string, state: string): Effect.Effect<void, MiseInstallError> =>
      installTools(home, state, {
        mise:
          code === null ? null : [bun, write(path.join(p.root, "m.js"), code)],
      });
  return { config, withMise };
}

/** Two plugins that Claude Code loads from the codex-aligned catalog, with a stand-in for the command that registers it. */
function alignedKits(): Fixture {
  const f = fixture();
  const base = f.setup.packages["kit"];
  if (base === undefined) throw new Error("no kit");
  for (const name of ["kit", "other"]) {
    const source = path.join(path.dirname(f.kitSource), name);
    if (source !== f.kitSource) {
      fs.cpSync(f.kitSource, source, { recursive: true });
    }
    write(
      path.join(source, ".codex-plugin", "plugin.json"),
      JSON.stringify({ name, version: "1.0.0" }),
    );
    const pkg: Package = {
      ...base,
      name,
      source: EntrySource.LocalSource({
        path: `owned/${name}`,
        digest: f.roots.treeDigestSync(source),
        variants: {},
      }),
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
    };
    const setup = {
      ...f.setup,
      packages: { ...f.setup.packages, [name]: pkg },
    };
    const builder = new PackageBuilder(setup, f.roots, f.roots.engine);
    const codex = builder.codex(pkg, false);
    const aligned = builder.claude(pkg, codex, false)[`${name}@codex-aligned`];
    if (aligned === undefined) throw new Error("no aligned build");
    f.setup = {
      ...setup,
      lock: {
        ...setup.lock,
        [name]: {
          intent: computeIntent(pkg, {}),
          trees: {
            codex: { version: codex.version, digest: codex.digest },
            claude: { version: aligned.version, digest: aligned.digest },
          },
          roles: {},
          placements: {},
          hooks: 0,
        },
      },
    };
  }
  const script = write(
    path.join(f.bin, "claude.js"),
    `const fs = require("node:fs");
const path = require("node:path");
const args = process.argv.slice(2);
if (args.join(" ").startsWith("plugin marketplace add")) {
  const file = path.join(${JSON.stringify(f.roots.claudeHome)}, "settings.json");
  const data = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, "utf8")) : {};
  data.extraKnownMarketplaces = { ...data.extraKnownMarketplaces, "codex-aligned": { source: { source: "directory", path: args[3] } } };
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(data));
}
process.stdout.write(args.includes("list") ? '{"installed":[],"available":[]}' : "{}");
`,
  );
  return {
    ...f,
    device: {
      ...f.device,
      hosts: [
        ...f.device.hosts,
        { host: "claude", cli: [process.execPath, script] },
      ],
    },
  };
}

for (const [name, cases] of Object.entries(follows)) {
  describe(`the step ${name} ends in an update that goes through`, () => {
    if ("inFile" in cases) {
      test(`in ${String(cases.inFile)}`, () => {
        expect(
          fs.readFileSync(
            path.join(import.meta.dir, String(cases.inFile)),
            "utf8",
          ),
        ).toContain(`STEPS.${name}(`);
      });
      return;
    }
    for (const [title, run] of Object.entries(cases)) test(title, run);
  });
}

test("a stop's text keeps the step on its first line, above another program's words", () => {
  expect(stopText({ problem: "a", step: "b" })).toBe("a · b");
  expect(stepOf(`a · b\nfatal: c`)).toBe("b");
});
