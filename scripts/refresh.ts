#!/usr/bin/env bun
// Builds changed skill bundles and refreshes stale lock entries across public (and optional private) checkout roots.
// With --check, verifies bundles and locks without writing and prints the refresh command.
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { pathToFileURL } from "node:url";
import {
  findStaleLocks,
  isFolder,
  loadSetup,
  resolveRoots,
} from "@dotfiles/core";
import { extractTar } from "@dotfiles/platform";
import { Effect } from "effect";
import {
  SKILLS,
  buildSkillBundles,
  checkSkillBundles,
} from "./build-skills.ts";

const REPO_ROOT = path.resolve(import.meta.dir, "..");
const CLI_ENTRY = path.join(REPO_ROOT, "packages", "cli", "src", "index.ts");
const OBJECT_ID_PATTERN = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/u;
const ALL_ZERO_OID = /^0+$/u;

export interface RefreshOptions {
  readonly publicRoot: string;
  readonly privateRoot: string | null;
  readonly publicOnly: boolean;
  readonly check: boolean;
  readonly outputDir?: string | undefined;
  readonly prePushInput?: string | undefined;
}

function parseRefreshArgs(argv: ReadonlyArray<string>): RefreshOptions {
  let publicRoot = REPO_ROOT;
  let privateRoot: string | null = null;
  let publicOnly = false;
  let check = false;
  let outputDir: string | undefined;
  let prePushInput: string | undefined;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--check") {
      check = true;
    } else if (arg === "--public-only") {
      publicOnly = true;
    } else if (arg === "--public" && i + 1 < argv.length) {
      i += 1;
      publicRoot = path.resolve(argv[i] ?? publicRoot);
    } else if (arg === "--private" && i + 1 < argv.length) {
      i += 1;
      privateRoot = path.resolve(argv[i] ?? "");
    } else if (arg === "--output" && i + 1 < argv.length) {
      i += 1;
      outputDir = path.resolve(argv[i] ?? "");
    } else if (arg === "--pre-push-input" && i + 1 < argv.length) {
      i += 1;
      prePushInput = path.resolve(argv[i] ?? "");
    } else {
      throw new Error(`Unknown or incomplete argument: ${arg ?? ""}`);
    }
  }

  if (privateRoot !== null) {
    const whole = isFolder(path.join(privateRoot, "setup"));
    if (publicOnly || !whole) {
      throw new Error(
        publicOnly
          ? "--public-only cannot be combined with --private"
          : `--private takes a whole checkout, and ${privateRoot} holds no setup folder`,
      );
    }
  } else if (!publicOnly) {
    const found = resolveRoots({ engineDir: publicRoot }).privateRoot;
    // A path from AGENT_SETUP_PRIVATE stays, so that the setup's reader refuses a wrong one by name.
    if (found === null) publicOnly = true;
    else privateRoot = path.dirname(path.resolve(found));
  }

  return {
    publicRoot,
    privateRoot,
    publicOnly,
    check,
    outputDir,
    prePushInput,
  };
}

const privateSetupOf = (privateRoot: string | null, publicOnly: boolean) =>
  publicOnly || privateRoot === null
    ? undefined
    : path.join(privateRoot, "setup");

function pushedCommitOids(inputFile: string): ReadonlyArray<string> {
  const text = fs.readFileSync(inputFile, "utf8");
  const oids: Array<string> = [];
  for (const line of text.split(/\r?\n/u)) {
    const trimmed = line.trim();
    if (trimmed.length === 0) {
      continue;
    }
    const fields = trimmed.split(/\s+/u);
    const localOid = fields[1];
    if (
      fields.length === 4 &&
      localOid !== undefined &&
      OBJECT_ID_PATTERN.test(localOid) &&
      !ALL_ZERO_OID.test(localOid)
    ) {
      oids.push(localOid);
    }
  }
  return [...new Set(oids)];
}

interface BuildSkillsModule {
  readonly SKILLS: typeof SKILLS;
  readonly buildSkillBundles: typeof buildSkillBundles;
  readonly checkSkillBundles: typeof checkSkillBundles;
}

function isBuildSkillsModule(value: unknown): value is BuildSkillsModule {
  if (typeof value !== "object" || value === null) {
    return false;
  }
  const skills: unknown = Reflect.get(value, "SKILLS");
  const build: unknown = Reflect.get(value, "buildSkillBundles");
  const check: unknown = Reflect.get(value, "checkSkillBundles");
  return (
    typeof skills === "object" &&
    skills !== null &&
    typeof build === "function" &&
    typeof check === "function"
  );
}

function canonicalPath(target: string): string {
  try {
    return fs.realpathSync(target);
  } catch {
    return path.resolve(target);
  }
}

async function loadBuildSkillsModule(
  publicRepoRoot: string,
): Promise<BuildSkillsModule> {
  const targetScript = path.join(publicRepoRoot, "scripts", "build-skills.ts");
  if (
    canonicalPath(publicRepoRoot) !== canonicalPath(REPO_ROOT) &&
    fs.existsSync(targetScript)
  ) {
    const hash = Bun.hash(fs.readFileSync(targetScript)).toString(36);
    const url = `${pathToFileURL(targetScript).href}?h=${hash}`;
    const loaded: unknown = await import(url);
    if (!isBuildSkillsModule(loaded)) {
      throw new Error(
        `${targetScript} does not export SKILLS, buildSkillBundles, and checkSkillBundles`,
      );
    }
    return loaded;
  }
  return { SKILLS, buildSkillBundles, checkSkillBundles };
}

async function checkSingleRoot(
  publicRepoRoot: string,
  privateRepoRoot: string | null,
  publicOnly: boolean,
  label?: string,
  normalizeChunkHashes = false,
): Promise<ReadonlyArray<string>> {
  const prefix = label === undefined ? "" : `[${label}] `;
  const problems: Array<string> = [];

  const targetBuildSkills = await loadBuildSkillsModule(publicRepoRoot);
  const staleBundles = await targetBuildSkills.checkSkillBundles(
    publicRepoRoot,
    [],
    {
      normalizeChunkHashes,
    },
  );
  for (const file of staleBundles) {
    problems.push(
      `${prefix}bundle ${file}: differs from its source; run bun run refresh`,
    );
  }

  const publicSetup = path.join(publicRepoRoot, "setup");
  if (fs.existsSync(path.join(publicSetup, "setup.toml"))) {
    const privateSetup = privateSetupOf(privateRepoRoot, publicOnly);
    const roots = resolveRoots({
      publicRoot: publicSetup,
      privateRoot: privateSetup,
      publicOnly: privateSetup === undefined ? true : undefined,
      env: process.env,
    });
    const setup = await Effect.runPromise(loadSetup(roots));
    for (const { name, reason, refreshCommand } of findStaleLocks(setup)) {
      problems.push(
        `${prefix}lock ${name}: ${reason}${refreshCommand === null ? "" : "; run bun run refresh"}`,
      );
    }
  }

  return problems;
}

function linkNodeModules(fromRepo: string, intoDir: string): void {
  const candidates = [
    path.join(fromRepo, "node_modules"),
    path.join(REPO_ROOT, "node_modules"),
  ];
  const src = candidates.find((candidate) => fs.existsSync(candidate));
  const dst = path.join(intoDir, "node_modules");
  if (src === undefined || fs.existsSync(dst)) {
    return;
  }
  fs.symlinkSync(src, dst, process.platform === "win32" ? "junction" : "dir");
}

function unlinkIfExists(target: string): void {
  try {
    fs.lstatSync(target);
    fs.unlinkSync(target);
  } catch {
    // Absent.
  }
}

async function checkPushedRevisions(
  options: RefreshOptions,
): Promise<ReadonlyArray<string>> {
  if (options.prePushInput === undefined) {
    return checkSingleRoot(
      options.publicRoot,
      options.privateRoot,
      options.publicOnly,
    );
  }
  const commits = new Set<string>();
  for (const oid of pushedCommitOids(options.prePushInput)) {
    // An annotated tag is an object of its own that leads to a commit. A tag of a file or folder leads to none.
    const commit = Bun.spawnSync(
      [
        "git",
        "-C",
        options.publicRoot,
        "rev-parse",
        "--verify",
        "--quiet",
        `${oid}^{commit}`,
      ],
      { stdout: "pipe", stderr: "pipe" },
    );
    if (commit.exitCode === 0) commits.add(commit.stdout.toString().trim());
  }
  const allProblems: Array<string> = [];
  for (const oid of commits) {
    const scratch = fs.realpathSync(
      fs.mkdtempSync(path.join(os.tmpdir(), "dotfiles-prepush-rev-")),
    );
    const tarPath = path.join(scratch, "rev.tar");
    const treeDir = path.join(scratch, "tree");
    fs.mkdirSync(treeDir, { recursive: true });
    try {
      const arch = Bun.spawnSync(
        [
          "git",
          "-C",
          options.publicRoot,
          "archive",
          "--format=tar",
          `--output=${tarPath}`,
          oid,
        ],
        { stdout: "pipe", stderr: "pipe" },
      );
      if (arch.exitCode !== 0) {
        allProblems.push(
          `[${oid.slice(0, 12)}] git archive failed: ${arch.stderr.toString().trim()}`,
        );
        continue;
      }
      extractTar(new Uint8Array(fs.readFileSync(tarPath)), treeDir);
      linkNodeModules(options.publicRoot, treeDir);
      const revProblems = await checkSingleRoot(
        treeDir,
        options.privateRoot,
        options.publicOnly,
        oid.slice(0, 12),
        true,
      );
      allProblems.push(...revProblems);
    } finally {
      unlinkIfExists(path.join(treeDir, "node_modules"));
      fs.rmSync(scratch, { recursive: true, force: true });
    }
  }
  return allProblems;
}

export async function runRefresh(options: RefreshOptions): Promise<number> {
  const covered = [
    options.publicRoot,
    privateSetupOf(options.privateRoot, options.publicOnly) === undefined
      ? "no private repository"
      : (options.privateRoot ?? ""),
  ];
  process.stdout.write(`Refresh covers ${covered.join(" and ")}\n`);
  if (options.check) {
    const problems = await checkPushedRevisions(options);
    if (problems.length > 0) {
      process.stderr.write(`${problems.join("\n")}\n`);
      return 1;
    }
    return 0;
  }

  // 1. Rebuild only skills whose bundles are stale.
  const targetBuildSkills = await loadBuildSkillsModule(options.publicRoot);
  const staleBundles = await targetBuildSkills.checkSkillBundles(
    options.publicRoot,
  );
  if (staleBundles.length > 0) {
    const changedSkills = [
      ...new Set(
        staleBundles.map((file) => {
          const parts = file.split(path.sep);
          return parts[parts.indexOf("skills") + 1] ?? "";
        }),
      ),
    ].filter((name) => name in targetBuildSkills.SKILLS);
    await targetBuildSkills.buildSkillBundles(
      options.publicRoot,
      changedSkills.length > 0 ? changedSkills : [],
    );
  }

  // 2. Refresh stale lock entries using a scratch staging output directory. Own entries have no stored lock, so only
  // their author can repair one that can't be used.
  const publicSetup = path.join(options.publicRoot, "setup");
  const privateSetup = privateSetupOf(options.privateRoot, options.publicOnly);
  const roots = resolveRoots({
    publicRoot: publicSetup,
    privateRoot: privateSetup,
    publicOnly: privateSetup === undefined ? true : undefined,
    env: process.env,
  });
  const findings = findStaleLocks(await Effect.runPromise(loadSetup(roots)));
  const unusable = findings.filter((item) => item.refreshCommand === null);
  for (const { name, reason } of unusable) {
    process.stderr.write(`${name}: ${reason}\n`);
  }
  if (unusable.length > 0) {
    return 1;
  }
  if (findings.length === 0) {
    return 0;
  }

  const ownedTemp = options.outputDir === undefined;
  const stageDir =
    options.outputDir ??
    fs.realpathSync(
      fs.mkdtempSync(path.join(os.tmpdir(), "dotfiles-refresh-stage-")),
    );
  try {
    const args: Array<string> = [
      process.execPath,
      "--no-env-file",
      CLI_ENTRY,
      "lock",
      "--public",
      publicSetup,
      ...(privateSetup !== undefined
        ? ["--private", privateSetup]
        : ["--public-only"]),
      "--output",
      stageDir,
      ...findings.flatMap((item) => ["--entry", item.name]),
      "--write",
    ];
    const done = Bun.spawnSync(args, {
      cwd: options.publicRoot,
      stdout: "inherit",
      stderr: "inherit",
    });
    return done.exitCode ?? 1;
  } finally {
    if (ownedTemp) {
      fs.rmSync(stageDir, { recursive: true, force: true });
    }
  }
}

if (import.meta.main) {
  try {
    const opts = parseRefreshArgs(process.argv.slice(2));
    process.exitCode = await runRefresh(opts);
  } catch (error) {
    process.stderr.write(
      `Refresh stopped: ${error instanceof Error ? error.message : String(error)}\n`,
    );
    process.exitCode = 2;
  }
}
