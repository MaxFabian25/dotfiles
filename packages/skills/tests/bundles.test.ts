import { expect, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { withTempDir, withTempDirEffect } from "@dotfiles/platform/testing";
import { Effect } from "effect";
import {
  buildSkillBundles,
  checkSkillBundles,
  licenseOf,
} from "../../../scripts/build-skills.ts";

const REPO = path.resolve(import.meta.dir, "../../..");

// Every skill runs the bundle it ships, so a bundle that differs from its source would run code nobody reviewed.
test("each committed skill bundle matches a fresh build of its source", () => {
  const done = Bun.spawnSync(
    [
      process.execPath,
      "--no-env-file",
      path.join(REPO, "scripts/build-skills.ts"),
      "--check",
    ],
    { cwd: REPO, stdout: "pipe", stderr: "pipe" },
  );
  expect(done.stderr.toString()).toBe("");
  expect(done.exitCode).toBe(0);
}, 120_000);

test("an outdated bundle in Prose's plugin is named by its path, and a build mends it", () => {
  const mended = async (root: string) => {
    for (const folder of [
      "packages/prose/records/host",
      "packages/skills/licenses",
    ])
      fs.cpSync(path.join(REPO, folder), path.join(root, folder), {
        recursive: true,
      });
    const packages = path.join(root, "node_modules");
    fs.symlinkSync(path.join(REPO, "node_modules"), packages, "junction");
    try {
      const script = path.join(
        "packages/prose/plugin/skills/prose/scripts",
        "hidden_records.mjs",
      );
      await buildSkillBundles(root, ["prose"]);
      expect(await checkSkillBundles(root, ["prose"])).toEqual([]);
      fs.appendFileSync(path.join(root, script), "// old\n");
      expect(await checkSkillBundles(root, ["prose"])).toEqual([script]);
      await buildSkillBundles(root, ["prose"]);
      expect(await checkSkillBundles(root, ["prose"])).toEqual([]);
    } finally {
      fs.unlinkSync(packages);
    }
  };
  return Effect.runPromise(
    withTempDirEffect("prose-bundle-", (root) =>
      Effect.promise(() => mended(root)),
    ),
  );
});

test("refresh --check verifies both skill bundles and owned locks without writing", () => {
  const done = Bun.spawnSync(
    [
      process.execPath,
      "--no-env-file",
      path.join(REPO, "scripts/refresh.ts"),
      "--check",
      "--public-only",
    ],
    { cwd: REPO, stdout: "pipe", stderr: "pipe" },
  );
  expect(done.stderr.toString()).toBe("");
  expect(done.exitCode).toBe(0);
}, 120_000);

test("a package goes into a bundle only with an allowed licence and the text of that licence", () =>
  withTempDir("licence-test-", (dir) => {
    const mit = "Permission is hereby granted, free\nof charge, to any person";
    const read = (
      name: string,
      version: string,
      license: string,
      text: string,
    ) => {
      fs.writeFileSync(
        path.join(dir, "package.json"),
        JSON.stringify({ name, version, license }),
      );
      fs.writeFileSync(path.join(dir, "LICENSE"), text);
      return licenseOf(REPO, name, dir);
    };
    expect(read("a", "1.0.0", "MIT", mit)).toEqual({
      text: mit,
      title: "a 1.0.0 (MIT)",
    });
    expect(read("pako", "1.0.11", "(MIT AND Zlib)", mit).text).toContain(
      "This software is provided 'as-is'",
    );
    for (const license of ["BUSL-1.1", "GPL-3.0-only", "GPL-3.0-or-later"])
      expect(() => read("a", "1.0.0", license, mit)).toThrow(
        `a has the licence ${license}.`,
      );
    for (const [name, version, license, text] of [
      ["a", "1.0.0", "ISC", mit],
      ["a", "1.0.0", "BSD-3-Clause", mit],
      ["a", "1.0.0", "Apache-2.0", mit],
      ["a", "1.0.0", "BlueOak-1.0.0", mit],
      ["a", "1.0.0", "(MIT OR GPL-3.0-or-later)", "GNU GENERAL PUBLIC LICENSE"],
      ["a", "1.0.0", "MIT", ""],
      ["a", "1.0.0", "MIT", "Business Source License 1.1"],
      ["a", "1.0.0", "(MIT AND Zlib)", mit],
      ["pako", "2.0.0", "(MIT AND Zlib)", mit],
    ] as const)
      expect(() => read(name, version, license, text)).toThrow(
        `${name}@${version} ships no text of its licence ${license}`,
      );
  }));
