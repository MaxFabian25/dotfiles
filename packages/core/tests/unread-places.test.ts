/** Something that can't be opened is not the same as nothing. Windows needs a special right for a link to a file. */
import { afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { AtomicFs, ProcessLock } from "@dotfiles/platform";
import { Effect, Layer, Result } from "effect";
import { listActiveClaims } from "../src/claims.ts";
import { observeClaude } from "../src/claude-host.ts";
import { readConfigToml } from "../src/codex-host/filesystem.ts";
import {
  OUT_OF_REACH,
  Observer,
  observeLoose,
} from "../src/host-observation.ts";
import { hostConfigPath, resolveHostProfile } from "../src/host-profile.ts";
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

  test("in place of a settings file is reported as unread", async () => {
    const f = fixture({ plugin: false });
    expect((await claude(f)).unknown).toEqual([]);
    const settings = linkToNowhere(
      path.join(f.roots.claudeHome, "settings.json"),
    );
    expect((await claude(f)).unknown).toMatchObject([
      { source: f.roots.tokens(settings), reason: OUT_OF_REACH },
    ]);

    const seen = new Observer("codex", f.roots);
    const config = path.join(f.bin, "codex", "config.toml");
    expect(readConfigToml(config, seen)).toEqual({});
    expect(seen.unknown).toEqual([]);
    linkToNowhere(config);
    expect(readConfigToml(config, seen)).toEqual({});
    expect(seen.unknown).toMatchObject([{ reason: OUT_OF_REACH }]);
  });

  test("in place of the skills folder is reported as unread, and one inside it is named", async () => {
    const f = fixture({ plugin: false });
    const folder = path.join(f.bin, "skills");
    const absent = await loose(f, folder);
    expect([absent.unknown, absent.notes]).toEqual([[], []]);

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

    linkToNowhere(folder);
    expect((await loose(f, folder)).unknown).toMatchObject([
      { source: f.roots.tokens(folder), reason: OUT_OF_REACH },
    ]);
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
      "directory source, whose .claude-plugin/marketplace.json can't be read: ",
    );
  }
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
