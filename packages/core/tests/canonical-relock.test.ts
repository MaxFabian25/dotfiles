import { afterEach, expect, test } from "vite-plus/test";
import * as fs from "node:fs";
import * as path from "node:path";
import { stringifyCanonicalJson } from "../src/host-state.ts";
import { image } from "../src/installed-image.ts";
import { bytesDigest, nativePlatform, planExitCode } from "../src/index.ts";
import {
  asRecord,
  cleanUp,
  fixture,
  owner,
  plan,
  read,
  receiptPaths,
  stagedImages,
  sync,
  unnamedWorkFolders,
  write,
} from "./apply-fixtures.ts";
import { commit, dig, gitIn, repository } from "./pull-fixtures.ts";

afterEach(cleanUp);

test("migrates an old projection receipt once, then reapplies the previous release without orphaned work", async () => {
  const initial = fixture({ plugin: false });
  const platform = nativePlatform();
  const f = {
    ...initial,
    device: { ...initial.device, platform, deviceList: platform },
    configurations: true,
  };
  const privateRepo = repository(f.dir, "private");
  f.setup = {
    ...f.setup,
    roots: { ...f.setup.roots, privateRoot: path.join(privateRepo, "setup") },
    loose: {},
    lock: {},
    rules: null,
  };
  const config = "config/antigravity/setup.toml";
  const settings = (label: string, limit: string) =>
    [
      "enabled = true",
      'baseline = "codex"',
      "",
      "[cli_settings]",
      `label = "${label}"`,
      `limit = ${limit}`,
      "",
    ].join("\n");
  const previous = commit(
    privateRepo,
    config,
    settings("før", "[9007199254740992.0, 295147905179352825856.0]"),
  );
  const gemini = path.join(f.roots.home, ".gemini");
  const projection = path.join(gemini, "config", "dotfiles");
  const manifest = path.join(projection, "projection.json");
  const identity = "antigravity:projection";
  const receipt = owner(f).receiptPath(identity);
  const state = () => receiptPaths(f).map((file) => [file, read(file)]);

  expect(planExitCode((await sync(f)).plan)).toBe(0);
  const previousManifest = read(manifest);
  const previousReceipts = receiptPaths(f);
  const oldIntent = bytesDigest(
    JSON.stringify(
      {
        configurations: [
          [
            "antigravity-skills",
            path.join(gemini, "config", "skills.json"),
            [[["entries"], [{ path: path.join(projection, "skills") }]]],
          ],
          [
            "antigravity-cli-settings",
            path.join(gemini, "antigravity-cli", "settings.json"),
            [
              [["label"], "før"],
              [["limit"], [2 ** 53, 2 ** 68]],
            ],
          ],
        ],
        locks: {},
        loose: [],
        native_reserved: [],
        packages: [],
        renderer: 1,
        reserved: [],
        rules: null,
        settings: {
          baseline: "codex",
          cli_settings: { label: "før", limit: [2 ** 53, 2 ** 68] },
          enabled: true,
        },
        skills: [],
      },
      null,
      2,
    ) + "\n",
  );
  const legacyManifest =
    JSON.stringify(
      { ...asRecord(JSON.parse(previousManifest)), intent: oldIntent },
      null,
      2,
    ) + "\n";
  write(manifest, legacyManifest);
  const oldRecord = asRecord(JSON.parse(read(receipt)));
  write(
    receipt,
    JSON.stringify(
      {
        ...oldRecord,
        accepted: {
          ...asRecord(oldRecord["accepted"]),
          image: image(projection),
          intent: oldIntent,
        },
      },
      null,
      2,
    ) + "\n",
  );

  commit(privateRepo, config, settings("efter", "1.25"));
  expect(planExitCode((await sync(f)).plan)).toBe(0);
  const upgraded = read(receipt);
  const applied: unknown = JSON.parse(upgraded);
  const newManifest: unknown = JSON.parse(read(manifest));
  expect(dig(applied, "accepted", "intent")).toBe(dig(newManifest, "intent"));
  expect(dig(applied, "accepted", "intent")).not.toBe(oldIntent);
  expect(dig(applied, "pending")).toBeNull();
  expect(upgraded).toBe(stringifyCanonicalJson(applied));
  const backup = dig(applied, "accepted", "backup");
  expect(typeof backup).toBe("string");
  if (typeof backup !== "string") {
    throw new Error("Missing projection backup");
  }
  expect(read(path.join(backup, "projection.json"))).toBe(legacyManifest);
  const afterUpgrade = state();
  const steady = await sync(f);
  expect(planExitCode(steady.plan)).toBe(0);
  expect(state()).toEqual(afterUpgrade);
  expect(fs.existsSync(steady.backup)).toBe(false);

  gitIn(privateRepo, "switch", "--detach", previous);
  expect(planExitCode((await sync(f)).plan)).toBe(0);
  expect(gitIn(privateRepo, "rev-parse", "HEAD")).toBe(previous);
  expect(read(manifest)).toBe(previousManifest);
  expect(
    JSON.parse(read(path.join(gemini, "antigravity-cli", "settings.json"))),
  ).toEqual({
    label: "før",
    limit: [2 ** 53, 2 ** 68],
  });
  expect(receiptPaths(f)).toEqual(previousReceipts);
  const rolledBack: unknown = JSON.parse(read(receipt));
  expect(dig(rolledBack, "accepted", "intent")).toBe(
    dig(JSON.parse(previousManifest), "intent"),
  );
  expect(dig(rolledBack, "pending")).toBeNull();
  expect(fs.existsSync(backup)).toBe(false);
  expect(unnamedWorkFolders(f)).toEqual([]);
  expect(stagedImages(f)).toEqual([]);
});

test("json-fields local edits with bigint integers or lone surrogates report local-edit rather than incomplete", async () => {
  const initial = fixture({ plugin: false });
  const platform = nativePlatform();
  const f = {
    ...initial,
    device: { ...initial.device, platform, deviceList: platform },
    configurations: true,
  };
  const privateRepo = repository(f.dir, "private");
  f.setup = {
    ...f.setup,
    roots: { ...f.setup.roots, privateRoot: path.join(privateRepo, "setup") },
    loose: {},
    lock: {},
    rules: null,
  };
  commit(
    privateRepo,
    "config/antigravity/setup.toml",
    [
      "enabled = true",
      'baseline = "codex"',
      "",
      "[cli_settings]",
      "limit = 1",
      "",
    ].join("\n"),
  );
  const settingsPath = path.join(
    f.roots.home,
    ".gemini",
    "antigravity-cli",
    "settings.json",
  );

  for (const edited of [
    '{"limit": 9007199254740993}\n',
    '{"limit": "\\ud800"}\n',
  ]) {
    write(settingsPath, edited);
    const result = await plan(f);
    expect(planExitCode(result)).toBe(2);
    const diff = result.blocked.find((d) =>
      d.detail.includes("configuration:antigravity-cli-settings"),
    );
    expect(diff?.kind).toBe("local-edit");
    expect(diff?.detail).toContain("Unverified existing content preserved");
  }
});
