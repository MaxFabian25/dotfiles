/** Something that can't be opened is not the same as nothing. Windows needs a special right for a link to a file. */
import { afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { AtomicFs, ProcessLock } from "@dotfiles/platform";
import { Effect, Layer, Result } from "effect";
import { listActiveClaims } from "../src/claims.ts";
import { observeClaude } from "../src/claude-host.ts";
import { observeCodex } from "../src/codex-host/observe.ts";
import {
  OUT_OF_REACH,
  Observer,
  observeLoose,
  readFolder,
} from "../src/host-observation.ts";
import { hostConfigPath, resolveHostProfile } from "../src/host-profile.ts";
import { STEPS, withStep } from "../src/stop-steps.ts";
import { HOST_LAYERS, cleanUp, fixture, write } from "./apply-fixtures.ts";
import type { Fixture } from "./apply-fixtures.ts";

afterEach(cleanUp);

const linkToNowhere = (file: string): string => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.rmSync(file, { recursive: true, force: true });
  fs.symlinkSync(path.join(path.dirname(file), "gone"), file);
  return file;
};

const claude = (f: Fixture) => {
  const script = write(
    path.join(f.bin, "claude.js"),
    'console.log(process.argv[2] === "--version" ? "2.1.353" : \'{"installed":[],"available":[]}\');',
  );
  return Effect.runPromise(
    observeClaude(f.roots, [process.execPath, script], {
      trees: new Set(),
      skills: new Set(),
      everything: false,
      disables: new Set(),
    }).pipe(Effect.provide(HOST_LAYERS)),
  );
};

const codex = (f: Fixture) => {
  const script = write(
    path.join(f.bin, "codex-lists.js"),
    'if (process.argv.includes("list")) console.log(\'{"installed":[],"available":[]}\');\nelse require("./codex.js");',
  );
  return Effect.runPromise(
    observeCodex(f.roots, [process.execPath, script], {
      trees: new Set(),
      skills: new Set(),
      everything: false,
      disables: new Set(),
    }).pipe(Effect.provide(HOST_LAYERS)),
  );
};

/** Every place of the user's own that decides what a sync writes. */
const PLACES = [
  ["claude", "file", (f: Fixture) => [f.roots.claudeHome, "settings.json"]],
  [
    "claude",
    "file",
    (f: Fixture) => [f.roots.claudeHome, "plugins", "known_marketplaces.json"],
  ],
  [
    "claude",
    "file",
    (f: Fixture) => [f.roots.claudeHome, "plugins", "installed_plugins.json"],
  ],
  ["claude", "folder", (f: Fixture) => [f.roots.claudeHome, "skills"]],
  ["codex", "file", (f: Fixture) => [f.roots.codexHome, "config.toml"]],
  ["codex", "folder", (f: Fixture) => [f.roots.codexHome, "agents"]],
  ["codex", "folder", (f: Fixture) => [f.roots.codexHome, "skills"]],
  ["codex", "folder", (f: Fixture) => [f.roots.agentsHome, "skills"]],
  [
    "codex",
    "file",
    (f: Fixture) => [f.roots.agentsHome, "plugins", "marketplace.json"],
  ],
] as const;

test.each(PLACES)(
  "%s: a place for a %s is free when nothing is there, and unread when something else is",
  async (host, kind, at) => {
    const f = fixture({ plugin: false });
    const place = path.join(...at(f));
    const unread = async () => {
      const { unknown } = await (host === "claude" ? claude(f) : codex(f));
      // The stand-in has no app server.
      return unknown
        .filter(({ source }) => !source.startsWith("codex app-server"))
        .map(({ source, reason }) => [source, reason]);
    };
    fs.rmSync(place, { recursive: true, force: true });
    expect(await unread()).toEqual([]);

    if (kind === "file") fs.mkdirSync(place, { recursive: true });
    else write(place, "a file");
    const source = f.roots.tokens(place);
    expect(await unread()).toEqual([
      [
        source,
        withStep(
          `it is there, but it is not a ${kind}`,
          STEPS.moveAside(place),
        ),
      ],
    ]);

    // Windows needs a special right for a link to a file.
    if (process.platform === "win32") return;
    linkToNowhere(place);
    expect(await unread()).toEqual([[source, OUT_OF_REACH]]);
  },
);

const loose = async (f: Fixture, folder: string) => {
  const seen = new Observer("claude", f.roots);
  await Effect.runPromise(
    observeLoose(seen, folder, (_, name) => name !== "synced").pipe(
      Effect.provide(HOST_LAYERS),
    ),
  );
  return seen;
};

describe.skipIf(process.platform === "win32")("a broken link", () => {
  test("above a place leaves it unread, and a link to a real folder leaves it free", () => {
    const f = fixture({ plugin: false });
    const real = path.join(f.bin, "real");
    fs.mkdirSync(real);
    const linked = path.join(f.bin, "linked");
    fs.symlinkSync(real, linked);
    const broken = linkToNowhere(path.join(f.bin, "broken"));
    for (const below of ["child", "child/grandchild"]) {
      expect(readFolder(path.join(linked, below))).toEqual({ state: "free" });
      expect(readFolder(path.join(broken, below))).toEqual({
        state: "unread",
        reason: OUT_OF_REACH,
      });
    }
  });

  test("in place of the profile file stops, and doesn't give the default profile", () => {
    const f = fixture({ plugin: false });
    const home = path.join(f.bin, "home");
    const options = {
      platform: "linux",
      wsl: false,
      home,
      env: {},
    } as const;
    expect(resolveHostProfile(options)).toBeDefined();
    linkToNowhere(hostConfigPath(home));
    expect(() => resolveHostProfile(options)).toThrow("Cannot stat");
  });

  test("among the skills is named", async () => {
    const f = fixture({ plugin: false });
    const folder = path.join(f.bin, "skills");
    write(path.join(folder, "whole", "SKILL.md"), "Body.\n");
    linkToNowhere(path.join(folder, "broken"));
    linkToNowhere(path.join(folder, ".hidden"));
    const seen = await loose(f, folder);
    expect(seen.unknown).toEqual([]);
    expect(seen.facts.size).toBe(1);
    expect(seen.notes).toEqual([
      {
        host: "claude",
        kind: "residue",
        subject: `${f.roots.tokens(folder)}/broken`,
        detail: "a skill that is a broken link",
      },
    ]);
  });

  test("in place of the rules counts as missing, because a sync repairs it", async () => {
    const f = fixture({ plugin: false });
    linkToNowhere(path.join(f.roots.claudeHome, "CLAUDE.md"));
    linkToNowhere(path.join(f.roots.codexHome, "AGENTS.md"));
    expect((await claude(f)).unknown).toEqual([]);
    const sources = (await codex(f)).unknown.map(({ source }) => source);
    expect(sources).not.toContain("{codex_home}/AGENTS.md");
  });
});

test("the note about a marketplace folder says when its catalog can't be read", async () => {
  const f = fixture({ plugin: false });
  const folder = path.join(f.bin, "market");
  const catalog = path.join(folder, ".claude-plugin", "marketplace.json");
  write(
    path.join(f.roots.claudeHome, "settings.json"),
    JSON.stringify({
      extraKnownMarketplaces: {
        market: { source: { source: "directory", path: folder } },
      },
    }),
  );
  const detail = async () => {
    const { notes, unknown } = await claude(f);
    expect(unknown).toEqual([]);
    return notes.find(
      ({ subject }) => subject === "extraKnownMarketplaces.market",
    )?.detail;
  };
  expect(await detail()).toBe("directory source");
  write(catalog, '{"name": "another"}');
  expect(await detail()).toBe("directory source");
  for (const text of ['{"name": "mark', "[]"]) {
    write(catalog, text);
    expect(await detail()).toStartWith(
      `directory source, whose catalog ${f.roots.tokens(catalog)} can't be read: `,
    );
  }
  fs.rmSync(folder, { recursive: true });
  write(folder, "a file");
  expect(await detail()).toBe(
    `directory source, whose catalog ${f.roots.tokens(catalog)} can't be read: ${OUT_OF_REACH}`,
  );
});

test("a claims folder that can't be read is an error, and one that isn't there holds no claims", async () => {
  const f = fixture({ plugin: false });
  const list = (folder: string) =>
    Effect.runPromise(
      Effect.result(listActiveClaims(folder)).pipe(
        Effect.provide(Layer.mergeAll(ProcessLock.layer, AtomicFs.layer)),
      ),
    );
  const folder = path.join(f.bin, "claims");
  expect(await list(folder)).toEqual(Result.succeed([]));
  write(folder, "a file");
  const refused = await list(folder);
  expect(Result.isFailure(refused) && refused.failure.message).toContain(
    `Unreadable dir: ${folder}: `,
  );
});
