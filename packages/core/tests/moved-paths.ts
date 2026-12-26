// Every stop whose step moves, renames or makes something, in a scratch home that the engine's own observers read: make
// what it stops for, do literally what each message says, and see the very next update go through. A new step of this
// kind gets its state in one of the moved-paths test files; the last test of moved-paths.test.ts counts the steps.
import { describe, expect, spyOn, test } from "bun:test";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { PackageBuilder, isPlainRecord } from "../src/index.ts";
import { isGone } from "../src/host-observation.ts";
import { errorCode } from "../src/host-state.ts";
import {
  kitFolder,
  owner,
  read,
  reviseLoose,
  tempDir,
  write,
} from "./apply-fixtures.ts";
import type { Fixture } from "./apply-fixtures.ts";
import { followAll, movedBy } from "./follow-step.ts";
import {
  observedDevice,
  observedUpdate,
  releaseNewer,
} from "./observed-device.ts";

export const realMkdir = fs.mkdirSync;
const realRename = fs.renameSync;
export const realWrite = fs.writeFileSync;

export const RECEIPTS = {
  loose: "codex:LOOSE_SKILL:{codex_home}/skills/loose",
  codex: "plugin:codex:kit@personal",
  claude: "plugin:claude:kit@personal-collections",
  aligned: "plugin:claude:aligned@codex-aligned",
  npm: "configuration:npm-user",
} as const;
type Receipt = keyof typeof RECEIPTS;
export const receiptOf = (f: Fixture, name: Receipt) =>
  owner(f).receiptPath(RECEIPTS[name]);
export const rulesReceipt = (f: Fixture) =>
  owner(f).receiptPath(`rules:${f.rules}`);

/** The last of the folders in one, which for a plugin's versions is the one that its host loads. */
export const newest = (folder: string) =>
  path.join(folder, fs.readdirSync(folder).sort().at(-1) ?? "");
/** The folder that a host's own command installed a plugin into, beside the engine's adapted copy. */
export const oldest = (folder: string) =>
  path.join(folder, fs.readdirSync(folder).sort()[0] ?? "");
export const codexPlugin = (f: Fixture, name: string) =>
  path.join(path.dirname(kitFolder(f)), name);
export const codexKit = (f: Fixture) => newest(kitFolder(f));
export const claudeKits = (f: Fixture) =>
  path.join(f.roots.claudeHome, "plugins/cache/personal-collections/kit");
/** The one place in a JSON file of Claude Code's or the engine's that key names and that belongs to a plugin. */
const named = (file: string, key: string, plugin: string) => {
  const found = [
    ...read(file).matchAll(new RegExp(`"${key}": ?"([^"]+)"`, "gu")),
  ]
    .map(([, place = ""]) => place)
    .find((place) => place.includes(`/${plugin}/`));
  if (found === undefined) throw new Error(`no ${plugin} in ${file}`);
  return found;
};
export const claudeKit = (f: Fixture) =>
  named(
    path.join(f.roots.claudeHome, "plugins/installed_plugins.json"),
    "installPath",
    "kit",
  );
const collection = (f: Fixture) => path.join(f.roots.engine, "claude");
const buildIn = (marketplace: string, plugin: string) =>
  path.join(
    marketplace,
    named(
      path.join(marketplace, ".claude-plugin/marketplace.json"),
      "source",
      plugin,
    ),
  );
export const collectionBuild = (f: Fixture) => buildIn(collection(f), "kit");
export const market = (f: Fixture) =>
  path.join(f.roots.claudeHome, "marketplaces/codex-aligned");
export const alignedBuild = (f: Fixture) => buildIn(market(f), "aligned");
export const catalog = (f: Fixture) =>
  path.join(f.roots.agentsHome, "plugins/marketplace.json");
export const stagedSource = (f: Fixture) => {
  const [, source = ""] =
    /"(\.\/\.agents\/plugins\/sources\/kit\/[^"]+)"/u.exec(read(catalog(f))) ??
    [];
  return path.join(f.roots.home, source);
};
export const claudeRules = (f: Fixture) =>
  path.join(f.roots.claudeHome, "CLAUDE.md");
export const npmrc = (f: Fixture) => path.join(f.roots.home, ".npmrc");
export const accountKits = (f: Fixture) =>
  path.join(f.roots.home, ".codex-work/plugins/cache/personal/kit");

export const away = (file: string) => {
  const to = path.join(tempDir("dotfiles-away-"), path.basename(file));
  fs.renameSync(file, to);
  return to;
};
export const asLink = (file: string) => {
  fs.symlinkSync(away(file), file);
};
export const asBrokenLink = (file: string) => {
  fs.symlinkSync(path.join(away(file), "nowhere"), file);
};
export const asLoop = (file: string) => {
  away(file);
  fs.symlinkSync(file, file);
};
export const asFile = (file: string) => {
  away(file);
  write(file, "Mine.\n");
};
export const edit = (folder: string) => {
  const file = path.join(folder, "skills/one/SKILL.md");
  write(file, `${read(file)}Mine.\n`);
};
export const withLink = (folder: string) => {
  fs.symlinkSync(tempDir("dotfiles-outside-"), path.join(folder, "linked"));
};
export const withExtra = (folder: string) => {
  write(path.join(folder, "extra.txt"), "Mine.\n");
};
export const pipe = (file: string) => {
  execFileSync("mkfifo", [file]);
};

export const eachReceipt =
  (act: (f: Fixture, name: Receipt) => void) => (f: Fixture) => {
    act(f, "loose");
    act(f, "codex");
    act(f, "claude");
    act(f, "aligned");
    act(f, "npm");
  };
export const holding = (text: (name: Receipt) => string) =>
  eachReceipt((f, name) => {
    write(receiptOf(f, name), text(name));
  });
type Fields = Record<string, unknown>;
export function editReceipt(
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

let skills = 0;
/** A release with another skill only. */
export const newSkill = (f: Fixture) => {
  skills += 1;
  reviseLoose(f, `A loose skill ${String(skills)}.\n`);
};

/** Act once, right after the first rename that when picks. Gives what ends it. */
export function afterRename(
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
export function whileStaging(act: (file: string, bytes: unknown) => void) {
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
export function sharedRules(f: Fixture): void {
  write(f.rules, "Managed rules.\n");
  fs.mkdirSync(f.roots.claudeHome, { recursive: true });
  fs.symlinkSync(f.rules, claudeRules(f));
}

export function linkedCodexHome(f: Fixture): void {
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
export function accountHome(f: Fixture): void {
  f.setup = { ...f.setup, accountHomes: { linux: [".codex-work"] } };
  write(
    path.join(f.roots.home, ".codex-work/config.toml"),
    '[plugins."kit@personal"]\nenabled = true\n',
  );
  fs.cpSync(nativeKit(f), path.join(accountKits(f), "0.0.1"), {
    recursive: true,
  });
}

export interface State {
  /** What is there before the device's first update. Without make that update is the one that stops. */
  readonly before?: (f: Fixture) => void;
  readonly make?: (f: Fixture) => void | Promise<void>;
  /** What something else does while the update runs. Gives what ends it. */
  readonly during?: (f: Fixture) => () => void;
  /** What the stop says, or null for a state that an update clears by itself. */
  readonly says: string | ((f: Fixture) => string) | null;
  /** How often the reader has to follow a stop, once if not given. */
  readonly rounds?: number;
  /** The same with a newer release waiting, when that takes more. */
  readonly newerRounds?: number;
  /** What the stop says too when a newer release waits. */
  readonly newerSays?: ReadonlyArray<string>;
}

/** The start of a state that leaves something behind on its device. */
export const ownDevice = () => {};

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

const OTHERS = [
  "home/.agents/plugins/marketplace.json",
  "home/.agents/plugins/sources/*/*",
  "home/.claude/settings.json",
  "home/.claude/plugins/installed_plugins.json",
  "home/.claude/plugins/cache/*/*/*",
  "home/.claude/marketplaces/*/.claude-plugin/marketplace.json",
  "home/.claude/marketplaces/*/plugins/*/*",
  "home/.codex/config.toml",
  "home/.codex/dotfiles/accepted/*",
  "home/.codex/skills/*",
  "home/.codex/plugins/cache/*/*/*",
  "engine/claude/.claude-plugin/marketplace.json",
  "engine/claude/plugins/*/*",
  "engine/owned/*/*",
  "engine/composed/*/*",
  "engine/codex-exports/*/*",
];
/** Where a path really is, which stays the same when a link above it moves. */
const placed = (at: string) =>
  path.join(fs.realpathSync(path.dirname(at)), path.basename(at));
/** Every plugin version, build, catalog, skill and receipt of the device. */
const others = (f: Fixture) =>
  OTHERS.flatMap((pattern) => {
    try {
      const found = new Bun.Glob(pattern).scanSync({
        cwd: f.dir,
        dot: true,
        onlyFiles: false,
      });
      return [...found].map((name) => placed(path.join(f.dir, name)));
    } catch (error) {
      // A state may close one of these folders.
      if (errorCode(error) !== "EACCES") throw error;
      return [];
    }
  });

/** Bring about a state, and give the device and what stops the update after it. */
async function stopped(state: State, isNewer: boolean) {
  const f = await deviceFor(state);
  await state.make?.(f);
  if (isNewer) releaseNewer(f);
  const end = state.during?.(f);
  const messages = await observedUpdate(f).finally(() => end?.());
  return { f, messages };
}

async function goesThrough(state: State, isNewer: boolean): Promise<void> {
  const { f, messages } = await stopped(state, isNewer);
  // A first update can stop before it has installed anything.
  if (state.make !== undefined) {
    expect(others(f).length).toBeGreaterThan(10);
  }
  const { says } = state;
  if (says === null) {
    expect(messages).toBeNull();
  } else if (!isNewer) {
    expect(messages?.join("\n")).toContain(
      typeof says === "string" ? says : says(f),
    );
  }
  for (const also of (isNewer ? state.newerSays : undefined) ?? []) {
    expect(messages?.join("\n")).toContain(also);
  }
  const rounds = (isNewer ? state.newerRounds : undefined) ?? state.rounds ?? 1;
  let mostNamed = 0;
  let left = messages;
  for (let round = 0; round < rounds && left !== null; round += 1) {
    mostNamed = Math.max(mostNamed, ...left.map((m) => movedBy(m).length));
    const before = others(f);
    const moved = new Set([...followAll(left)].map(placed));
    // A step moves what it names and nothing else that the device has.
    const lost = before.filter((at) => isGone(at) && !moved.has(at));
    expect(lost).toEqual([]);
    left = await observedUpdate(f);
  }
  expect(left).toBeNull();
  expect(others(f).length).toBeGreaterThan(10);
  if (state.before === undefined) settled = f;
  for (let place = 0; mostNamed > 1 && place < mostNamed; place += 1) {
    await needsPath(state, isNewer, place);
  }
}

/** Bring about the state again, but leave where it is what each step names at this place among several paths. An update
 * that can't go on with such a path names it again, or what it leads to, so any other one was named for nothing. */
async function needsPath(
  state: State,
  isNewer: boolean,
  place: number,
): Promise<void> {
  const { f, messages } = await stopped(state, isNewer);
  const kept = new Set<string>();
  const again = new Set<string>();
  let left = messages;
  for (let round = 0; round < 12 && left !== null; round += 1) {
    const named = left.map(movedBy);
    for (const at of kept) {
      const here = isGone(at) ? at : fs.realpathSync(at);
      if (named.flat().some((each) => each === at || each === here)) {
        again.add(at);
      }
    }
    const now = named
      .flatMap((paths) =>
        paths.length > 1 ? paths.slice(place, place + 1) : [],
      )
      .filter((at) => !kept.has(at));
    followAll(left, now);
    for (const at of now) kept.add(at);
    left = await observedUpdate(f);
  }
  expect(left).toBeNull();
  expect([...kept].filter((at) => !again.has(at))).toEqual([]);
  if (state.before === undefined) settled = f;
}

/** The tests of these states. They need links and pipes that a Windows account can't make. */
export function followEach(
  what: string,
  states: Readonly<Record<string, State>>,
): void {
  describe.skipIf(process.platform === "win32")(
    "doing what each message says lets the next update go through, for",
    () => {
      for (const [title, state] of Object.entries(states)) {
        const name = `${what} ${title}`.trim();
        test(name, () => goesThrough(state, false));
        test(`${name}, with a newer release waiting`, () =>
          goesThrough(state, true));
      }
    },
  );
}
