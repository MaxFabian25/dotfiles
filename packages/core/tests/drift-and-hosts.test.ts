import { describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { CommandRunner, DigestCache } from "@dotfiles/platform";
import { Effect, Layer } from "effect";
import { TestClock } from "effect/testing";
import {
  DeviceRoots,
  EntrySource,
  FactValue,
  Install,
  cloneUrl,
  computeIntent,
  diffExitCode,
  diffSetup,
  diffToJsonObject,
  factKeyId,
  namedFor,
  parsePushUpdates,
  portableSkillName,
  projectClaude,
  projectCodex,
  renderDiff,
  scanLeaks,
  upstreamVersion,
  versionFolder,
} from "../src/index.ts";
import type { DeviceInfo, Fact, Observation, Setup } from "../src/index.ts";

const withTempDir = <A, E, R>(
  prefix: string,
  use: (dir: string) => Effect.Effect<A, E, R>,
) =>
  Effect.acquireUseRelease(
    Effect.sync(() => fs.mkdtempSync(path.join(os.tmpdir(), prefix))),
    use,
    (dir) =>
      Effect.sync(() => {
        fs.rmSync(dir, { recursive: true, force: true });
      }),
  );

describe("host-state, projections, drift diff, and leaks --pre-push", () => {
  test("DeviceRoots treeDigest matches with and without DigestCache and skips ignored entries", () =>
    Effect.runPromise(
      withTempDir("dotfiles-roots-", (dir) =>
        Effect.gen(function* () {
          const roots = new DeviceRoots({
            home: dir,
            codexHome: path.join(dir, ".codex"),
            claudeHome: path.join(dir, ".claude"),
            agentsHome: path.join(dir, ".agents"),
            engine: path.join(dir, "dotfiles"),
          });
          const tree = path.join(dir, "plugin");
          fs.mkdirSync(path.join(tree, ".claude-plugin"), { recursive: true });
          fs.mkdirSync(path.join(tree, "node_modules", "pkg"), {
            recursive: true,
          });
          fs.writeFileSync(path.join(tree, "SKILL.md"), "# skill\n", "utf8");
          fs.writeFileSync(path.join(tree, ".orphaned_at"), "ignored", "utf8");
          fs.writeFileSync(
            path.join(tree, "node_modules", "pkg", "index.js"),
            "ignored",
            "utf8",
          );
          fs.writeFileSync(
            path.join(tree, ".claude-plugin", "upstream.json"),
            JSON.stringify({ source: path.join(dir, "dotfiles", "src") }),
            "utf8",
          );

          const directDigest = yield* roots.treeDigest(tree);
          const dbPath = path.join(dir, "cache.sqlite");
          const skillStat = fs.lstatSync(path.join(tree, "SKILL.md"), {
            bigint: true,
          });
          const safeClockMs = Number(skillStat.ctimeNs / 1_000_000n) + 10_000;

          const cachedDigest = yield* Effect.gen(function* () {
            const cache = yield* DigestCache;
            yield* TestClock.setTime(safeClockMs);
            const first = yield* roots.treeDigest(tree, { cache });
            const second = yield* roots.treeDigest(tree, { cache });
            expect(second).toBe(first);
            return first;
          }).pipe(
            Effect.provide(
              Layer.mergeAll(DigestCache.makeLayer(dbPath), TestClock.layer()),
            ),
          );

          expect(cachedDigest).toBe(directDigest);
          expect(roots.tokens(path.join(dir, ".codex", "config.toml"))).toBe(
            "{codex_home}/config.toml",
          );
          expect(cloneUrl("git@github.com:Example/Repo.git")).toBe(
            "https://github.com/Example/Repo.git",
          );
          expect(portableSkillName("My_Skill Name")).toBe("my-skill-name");
        }),
      ),
    ));

  test("versionFolder bumps monotonically above sibling timestamps", () => {
    const digestHex = "abcdef0123456789";
    const folder = versionFolder(
      "1.2.3",
      digestHex,
      new Date("2026-11-29T12:00:00Z"),
      ["1.2.3+notes.20261129T120005Z.000000000000"],
    );
    expect(folder).toBe("1.2.3+notes.20261129T120006Z.abcdef012345");
    expect(namedFor(folder, digestHex)).toBe(true);
    expect(upstreamVersion(folder)).toBe("1.2.3");
  });

  test("projectCodex, projectClaude, and diffSetup classify missing, extra, expected-unmanaged, and notes", () =>
    Effect.runPromise(
      withTempDir("dotfiles-drift-", (dir) =>
        Effect.gen(function* () {
          const roots = new DeviceRoots({
            home: dir,
            codexHome: path.join(dir, ".codex"),
            claudeHome: path.join(dir, ".claude"),
            agentsHome: path.join(dir, ".agents"),
            engine: path.join(dir, "dotfiles"),
          });
          const commit = "a".repeat(40);
          const treeDigest = `sha256:${"1".repeat(64)}`;
          const pkg = {
            entryKind: "package" as const,
            name: "alpha",
            visibility: "public" as const,
            note: "",
            source: EntrySource.RepoSource({
              repo: "alpha-repo",
              path: null,
              imports: {},
            }),
            modes: { My_Skill: "explicit" as const },
            toolNotes: "audit" as const,
            codex: {
              installs: [
                Install.MarketplaceInstall({
                  marketplace: "alpha-mp",
                  enabled: true,
                }),
              ],
              hooks: "off" as const,
              roles: null,
              adaptation: null,
              windowsReplace: [],
              replace: [],
            },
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
            platforms: new Set<"linux" | "macos" | "windows">(),
            forbid: [],
          };
          const repos = {
            "alpha-repo": {
              entryKind: "repo" as const,
              name: "alpha-repo",
              visibility: "public" as const,
              note: "",
              url: "https://github.com/example/alpha.git",
              commit,
              codex: { name: "alpha-mp", sparse: [] },
              claude: null,
            },
          };
          const intentDigest = computeIntent(pkg, repos, {
            pythonCompatAscii: true,
          });
          const setup: Setup = {
            roots: { publicRoot: path.join(dir, "setup"), privateRoot: null },
            packages: { alpha: pkg },
            repos,
            loose: {},
            hostSkills: {},
            rules: null,
            noteRules: [],
            publicRepositories: new Set([
              "https://github.com/example/alpha.git",
            ]),
            lock: {
              alpha: {
                intent: intentDigest,
                trees: {
                  codex: { version: "1.0.0", digest: treeDigest },
                  claude: { version: "1.0.0", digest: treeDigest },
                },
                roles: {},
                placements: {},
                hooks: 0,
              },
            },
            expectedUnmanaged: {
              wsl: [
                {
                  host: "claude",
                  surface: "loose_skill",
                  subject: "{claude_home}/skills/known-local",
                },
              ],
            },
            runtime: null,
            accountHomes: {},
          };

          const codexExpected = projectCodex(setup);
          const claudeExpected = projectClaude(setup);
          expect(
            codexExpected.has(
              factKeyId({
                host: "codex",
                surface: "plugin",
                subject: "alpha@alpha-mp",
              }),
            ),
          ).toBe(true);
          expect(
            claudeExpected.has(
              factKeyId({
                host: "claude",
                surface: "skill",
                subject: "alpha@codex-aligned:my-skill",
              }),
            ),
          ).toBe(true);

          // Simulate Claude matching all expected facts plus one expected-unmanaged loose skill
          const claudeFacts = new Map<string, Fact>(claudeExpected);
          const extraKey = {
            host: "claude" as const,
            surface: "loose_skill" as const,
            subject: "{claude_home}/skills/known-local",
          };
          claudeFacts.set(factKeyId(extraKey), {
            key: extraKey,
            value: FactValue.FileValue({ digest: `sha256:${"2".repeat(64)}` }),
            entry: null,
            follows: null,
          });

          const observations: Partial<Record<"codex" | "claude", Observation>> =
            {
              codex: {
                host: "codex",
                version: "codex 1.0",
                facts: new Map(),
                offered: new Set(),
                notes: [],
                unknown: [],
                details: new Map(),
              },
              claude: {
                host: "claude",
                version: "claude 1.0",
                facts: claudeFacts,
                offered: new Set(["alpha@codex-aligned"]),
                notes: [],
                unknown: [],
                details: new Map(),
              },
            };

          const device: DeviceInfo = {
            platform: "linux",
            deviceList: "wsl",
            roots,
            hosts: [
              { host: "codex", cli: ["codex"] },
              { host: "claude", cli: ["claude"] },
            ],
            absent: [],
            wsl: true,
          };

          const rawDiff = yield* diffSetup(setup, device, { observations });
          expect(diffExitCode(rawDiff)).toBe(1);
          expect(
            rawDiff.differences.some(
              (d) =>
                d.kind === "extra" &&
                d.key?.subject === "{claude_home}/skills/known-local",
            ),
          ).toBe(true);

          const filteredDiff = yield* diffSetup(setup, device, {
            observations,
            applyExpectedUnmanaged: true,
          });
          expect(
            filteredDiff.differences.some(
              (d) => d.key?.subject === "{claude_home}/skills/known-local",
            ),
          ).toBe(false);
          expect(
            filteredDiff.notes.some(
              (n) =>
                n.kind === "device-local" &&
                n.subject === "expected unmanaged items",
            ),
          ).toBe(true);
          const jsonObj = diffToJsonObject(filteredDiff);
          expect(jsonObj["platform"]).toBe("linux");
          expect(jsonObj["trees"]).toBe(1);
          expect(renderDiff(filteredDiff)).toContain(
            "drift (sync fixes these)",
          );
        }),
      ).pipe(Effect.provide(CommandRunner.layer)),
    ));

  test("scanLeaks --pre-push detects unpublished commit and tag leaks while excluding remote history", () =>
    Effect.runPromise(
      withTempDir("dotfiles-prepush-", (dir) =>
        Effect.gen(function* () {
          const remoteDir = path.join(dir, "remote.git");
          const pubDir = path.join(dir, "public");
          const privDir = path.join(dir, "private");
          fs.mkdirSync(path.join(privDir, "config", "privacy"), {
            recursive: true,
          });
          fs.writeFileSync(
            path.join(privDir, "config", "privacy", "public-denylist.txt"),
            "TOP_SECRET_TOKEN\n",
            "utf8",
          );

          const git = (cwd: string, ...args: ReadonlyArray<string>) => {
            const res = Bun.spawnSync(["git", ...args], {
              cwd,
              stdout: "pipe",
              stderr: "pipe",
              env: {
                ...process.env,
                GIT_AUTHOR_NAME: "Test",
                GIT_AUTHOR_EMAIL: "test@example.com",
                GIT_COMMITTER_NAME: "Test",
                GIT_COMMITTER_EMAIL: "test@example.com",
              },
            });
            expect(res.exitCode).toBe(0);
            return new TextDecoder().decode(res.stdout).trim();
          };

          fs.mkdirSync(remoteDir, { recursive: true });
          git(remoteDir, "init", "--bare");
          fs.mkdirSync(pubDir, { recursive: true });
          git(pubDir, "init");
          git(pubDir, "remote", "add", "origin", remoteDir);
          fs.writeFileSync(path.join(pubDir, "clean.txt"), "safe\n", "utf8");
          git(pubDir, "add", "clean.txt");
          git(pubDir, "commit", "-m", "initial clean commit");
          const baseSha = git(pubDir, "rev-parse", "HEAD");
          git(pubDir, "push", "origin", "HEAD:refs/heads/main");

          fs.writeFileSync(
            path.join(pubDir, "secret.txt"),
            "contains TOP_SECRET_TOKEN here\n",
            "utf8",
          );
          git(pubDir, "add", "secret.txt");
          git(pubDir, "commit", "-m", "leaks TOP_SECRET_TOKEN in message");
          const leakSha = git(pubDir, "rev-parse", "HEAD");
          git(
            pubDir,
            "tag",
            "-a",
            "v1-leak",
            "-m",
            "tag with TOP_SECRET_TOKEN",
          );
          const tagSha = git(pubDir, "rev-parse", "v1-leak");

          const stdinLines = [
            `refs/heads/main ${leakSha} refs/heads/main ${baseSha}`,
            `refs/tags/v1-leak ${tagSha} refs/tags/v1-leak ${"0".repeat(40)}`,
          ].join("\n");

          const hits = yield* Effect.gen(function* () {
            const pushed = yield* parsePushUpdates(
              pubDir,
              stdinLines,
              "origin",
            );
            return yield* scanLeaks({
              publicRoot: pubDir,
              privateRoot: privDir,
              pushed,
            });
          }).pipe(Effect.provide(CommandRunner.layer));

          expect(hits.some((h) => h.includes("secret.txt:1"))).toBe(true);
          expect(hits.some((h) => h.includes("its message"))).toBe(true);
          expect(hits.some((h) => h.includes("its tag message"))).toBe(true);
        }),
      ),
    ));
});
