import { describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { CommandRunner, DigestCache, ProcessLock } from "@dotfiles/platform";
import { Effect, Layer } from "effect";
import { TestClock } from "effect/testing";
import {
  Detail,
  DeviceRoots,
  EntrySource,
  FactValue,
  Install,
  applySync,
  bytesDigest,
  cloneUrl,
  computeIntent,
  detectCurrentDevice,
  diffExitCode,
  diffSetup,
  diffToJsonObject,
  factKeyId,
  isRelativeTo,
  namedFor,
  observeClaude,
  observeCodex,
  parsePushUpdates,
  planExitCode,
  planSync,
  portableSkillName,
  projectClaude,
  projectCodex,
  refuseLinkedAgentHomes,
  renderDiff,
  requestOf,
  scanLeaks,
  upstreamVersion,
  versionFolder,
} from "../src/index.ts";
import type {
  DeviceInfo,
  Fact,
  Observation,
  Plan,
  Setup,
} from "../src/index.ts";
import { findStrayApprovals } from "../src/codex-host.ts";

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

  test("a hook approval row names the private steps only where a private checkout is read", () => {
    const row = (
      privateRoot: string | null,
      publicRoot: string | null = "/engine/setup",
    ) =>
      renderDiff({
        platform: "linux",
        deviceList: "linux",
        roots: { public: publicRoot, private: privateRoot },
        hosts: {},
        entries: { public: 1, private: 0 },
        compared: {},
        trees: 0,
        differences: [
          {
            kind: "approval",
            key: { host: "codex", surface: "hook", subject: "alpha@personal" },
            expected: FactValue.Approved({ hooks: 3 }),
            observed: null,
            entry: { name: "alpha", visibility: "public" },
            follows: null,
            host: "codex",
            detail: "",
            cause: null,
          },
        ],
        notes: [],
      });
    expect(row(null)).toContain("start codex, enter /hooks");
    expect(row(null)).not.toContain("dotfiles-private");
    const pointer =
      "dotfiles-private's skills/release-dotfiles/references/pulls.md";
    expect(row("/private/setup")).toContain(pointer);
    // The private repository's test of this pointer names neither checkout.
    expect(row(null, null)).toContain(pointer);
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
          const intentDigest = computeIntent(pkg, repos);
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
          const jsonObj = diffToJsonObject(filteredDiff, 0);
          expect(jsonObj["platform"]).toBe("linux");
          expect(jsonObj["trees"]).toBe(1);
          expect(renderDiff(filteredDiff)).toContain(
            "drift (sync fixes these)",
          );

          const retired = {
            ...pkg,
            modes: { My_Skill: "explicit", muted: "off" } as const,
            codex: {
              ...pkg.codex,
              installs: [
                Install.MarketplaceInstall({
                  marketplace: "alpha-mp",
                  enabled: false,
                }),
              ],
            },
          };
          const retiredSetup = { ...setup, packages: { alpha: retired } };
          const retiredRequest = requestOf(projectCodex(retiredSetup));
          expect(retiredRequest.skills.has("alpha:My_Skill")).toBe(false);
          expect(retiredRequest.disables.has("alpha:muted")).toBe(true);

          const keptCurrent = {
            ...retired,
            codex: {
              ...retired.codex,
              installs: [
                Install.EngineInstall({ enabled: false, keepCurrent: true }),
              ],
            },
          };
          const keptSetup = { ...setup, packages: { alpha: keptCurrent } };
          expect(
            requestOf(projectCodex(keptSetup)).skills.has("alpha:My_Skill"),
          ).toBe(true);
          expect(requestOf(codexExpected).skills.has("alpha:My_Skill")).toBe(
            true,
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

  test("refuseLinkedAgentHomes rejects dangling symlinks, isRelativeTo handles ..foo, treeDigest hashes UTF-8, and detectCurrentDevice prefers app candidates", () =>
    Effect.runPromise(
      withTempDir("dotfiles-guards-", (dir) =>
        Effect.gen(function* () {
          // N11: ..foo child inside base must be treated as relative
          expect(isRelativeTo(path.join(dir, "..foo"), dir)).toBe(true);
          expect(isRelativeTo(path.join(dir, "..", "outside"), dir)).toBe(
            false,
          );

          // N1: dangling symlinks fail closed (POSIX)
          if (process.platform !== "win32") {
            const danglingCodex = path.join(dir, "dangling-codex");
            fs.symlinkSync(path.join(dir, "does-not-exist"), danglingCodex);
            const codexErr = yield* refuseLinkedAgentHomes({
              CODEX_HOME: danglingCodex,
            }).pipe(Effect.flip);
            expect(codexErr.message).toContain("linked shadow profile");

            const claudeDir = path.join(dir, "claude-shadow");
            fs.mkdirSync(claudeDir, { recursive: true });
            fs.symlinkSync(
              path.join(dir, "missing-settings.json"),
              path.join(claudeDir, "settings.json"),
            );
            const claudeErr = yield* refuseLinkedAgentHomes({
              CLAUDE_CONFIG_DIR: claudeDir,
            }).pipe(Effect.flip);
            expect(claudeErr.message).toContain("linked shadow profile");
          }

          // Both tree hash paths use the literal UTF-8 bytes of non-ASCII filenames.
          const roots = new DeviceRoots({
            home: dir,
            codexHome: path.join(dir, ".codex"),
            claudeHome: path.join(dir, ".claude"),
            agentsHome: path.join(dir, ".agents"),
            engine: path.join(dir, "dotfiles"),
          });
          const unicodeTree = path.join(dir, "unicode-tree");
          fs.mkdirSync(path.join(unicodeTree, "sub"), { recursive: true });
          const payload = "café content\n";
          fs.writeFileSync(
            path.join(unicodeTree, "sub", "caf\u00e9.md"),
            payload,
            "utf8",
          );
          const actualDigest = yield* roots.treeDigest(unicodeTree);
          const fileSha = new Bun.CryptoHasher("sha256")
            .update(payload)
            .digest("hex");
          const expectedDigest = bytesDigest(`{"sub/café.md":"${fileSha}"}`);
          expect(actualDigest).toBe(expectedDigest);
          expect(roots.treeDigestSync(unicodeTree)).toBe(expectedDigest);

          // B2: detectCurrentDevice prefers injected app candidate over PATH
          const fakeApp = path.join(dir, "fake-codex-app");
          fs.writeFileSync(fakeApp, "stub", "utf8");
          const dev = detectCurrentDevice({
            roots,
            env: {},
            codexCandidates: [fakeApp],
            claudeCandidates: [fakeApp],
          });
          expect(dev.hosts.find((h) => h.host === "codex")?.cli).toEqual([
            fakeApp,
          ]);
          expect(dev.hosts.find((h) => h.host === "claude")?.cli).toEqual([
            fakeApp,
          ]);
        }),
      ),
    ));

  test("observeCodex and observeClaude parse fake CLI inventory, skills, loose skills, and rules", () =>
    Effect.runPromise(
      withTempDir("dotfiles-obs-", (dir) =>
        Effect.gen(function* () {
          const roots = new DeviceRoots({
            home: dir,
            codexHome: path.join(dir, ".codex"),
            claudeHome: path.join(dir, ".claude"),
            agentsHome: path.join(dir, ".agents"),
            engine: path.join(dir, "dotfiles"),
          });
          fs.mkdirSync(
            path.join(
              roots.codexHome,
              "plugins",
              "cache",
              "personal",
              "demo",
              "1.0.0",
              "skills",
              "alpha",
              "agents",
            ),
            { recursive: true },
          );
          fs.writeFileSync(
            path.join(
              roots.codexHome,
              "plugins",
              "cache",
              "personal",
              "demo",
              "1.0.0",
              "skills",
              "alpha",
              "SKILL.md",
            ),
            "---\nname: alpha\n---\nbody\n",
            "utf8",
          );
          fs.writeFileSync(
            path.join(
              roots.codexHome,
              "plugins",
              "cache",
              "personal",
              "demo",
              "1.0.0",
              "skills",
              "alpha",
              "agents",
              "openai.yaml",
            ),
            "policy:\n  allow_implicit_invocation: false\n",
            "utf8",
          );
          fs.writeFileSync(
            path.join(roots.codexHome, "AGENTS.md"),
            "# rules\n",
            "utf8",
          );
          fs.mkdirSync(path.join(roots.agentsHome, "plugins"), {
            recursive: true,
          });
          fs.writeFileSync(
            path.join(roots.agentsHome, "plugins", "marketplace.json"),
            JSON.stringify({
              name: "personal",
              plugins: [
                {
                  name: "demo",
                  source: { source: "local", path: "dotfiles/demo" },
                },
              ],
            }),
            "utf8",
          );

          for (const name of ["asked-on", "asked-off", "not-asked"]) {
            const folder = path.join(roots.agentsHome, "skills", name);
            fs.mkdirSync(folder, { recursive: true });
            fs.writeFileSync(
              path.join(folder, "SKILL.md"),
              `---\nname: ${name}\n---\nbody\n`,
            );
            fs.appendFileSync(
              path.join(roots.codexHome, "config.toml"),
              `[[skills.config]]\nname = "${name}"\nenabled = ${String(name !== "asked-off")}\n`,
            );
          }

          const claudePluginDir = path.join(dir, "claude-cache", "demo");
          fs.mkdirSync(path.join(claudePluginDir, "skills", "beta"), {
            recursive: true,
          });
          fs.writeFileSync(
            path.join(claudePluginDir, "skills", "beta", "SKILL.md"),
            "---\nname: beta\ndisable-model-invocation: true\n---\nbody\n",
            "utf8",
          );
          fs.mkdirSync(path.join(roots.claudeHome, "plugins"), {
            recursive: true,
          });
          fs.writeFileSync(
            path.join(roots.claudeHome, "CLAUDE.md"),
            "# rules\n",
            "utf8",
          );
          fs.writeFileSync(
            path.join(roots.claudeHome, "settings.json"),
            JSON.stringify({
              enabledPlugins: { "demo@personal-collections": true },
            }),
            "utf8",
          );

          const fakeCodexScript = path.join(dir, "fake-codex.ts");
          fs.writeFileSync(
            fakeCodexScript,
            `const args = process.argv.slice(2);
if (args[0] === "--version") { console.log("codex-cli 1.2.3"); process.exit(0); }
if (args[0] === "--disable" && args[1] === "remote_plugin" && args[2] === "plugin") {
  console.log(JSON.stringify({
    installed: [{
      pluginId: "demo@personal",
      name: "demo",
      marketplaceName: "personal",
      version: "1.0.0",
      enabled: true,
      source: { source: "local", path: ${JSON.stringify(path.join(roots.engine, "demo"))} }
    }],
    available: []
  }));
  process.exit(0);
}
if (args[0] === "app-server" && args[1] === "--stdio") {
  const decoder = new TextDecoder();
  let buf = "";
  for await (const chunk of Bun.stdin.stream()) {
    buf += decoder.decode(chunk, { stream: true });
    let nl = buf.indexOf("\\n");
    while (nl !== -1) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      nl = buf.indexOf("\\n");
      if (!line) continue;
      const msg = JSON.parse(line);
      if (msg.method === "initialize") {
        console.log(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { userAgent: "fake" } }));
      } else if (msg.method === "plugin/installed") {
        console.log(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { marketplaces: [], marketplaceLoadErrors: [] } }));
      }
    }
  }
  process.exit(0);
}
process.exit(1);
`,
            "utf8",
          );

          const fakeClaudeScript = path.join(dir, "fake-claude.ts");
          fs.writeFileSync(
            fakeClaudeScript,
            `const args = process.argv.slice(2);
if (args[0] === "--version") { console.log("2.1.0 (Claude Code)"); process.exit(0); }
if (args[0] === "plugin") {
  console.log(JSON.stringify({
    installed: [{
      id: "demo@personal-collections",
      version: "1.0.0",
      installPath: ${JSON.stringify(claudePluginDir)},
      enabled: true,
      scope: "user"
    }],
    available: []
  }));
  process.exit(0);
}
process.exit(1);
`,
            "utf8",
          );

          const codexObs = yield* observeCodex(
            roots,
            [process.execPath, fakeCodexScript],
            {
              trees: new Set(["demo@personal"]),
              skills: new Set(["demo:alpha", "asked-on", "asked-off"]),
              everything: false,
              disables: new Set(["asked-off"]),
            },
          );
          expect(codexObs.version).toBe("codex-cli 1.2.3");
          expect(codexObs.unknown).toEqual([]);
          // A row that the description asks for by name keeps that name, or a pull writes it and still finds it missing.
          expect(
            [...codexObs.facts.values()].flatMap(({ key, value }) =>
              key.surface === "skill" && key.subject.includes("asked")
                ? [[key.subject, value]]
                : [],
            ),
          ).toEqual([
            ["asked-on", FactValue.SkillMode({ mode: "on" })],
            ["asked-off", FactValue.SkillMode({ mode: "off" })],
            [
              "{agents_home}/skills/not-asked/SKILL.md",
              FactValue.SkillMode({ mode: "on" }),
            ],
          ]);
          expect(
            codexObs.facts.get(
              factKeyId({
                host: "codex",
                surface: "skill",
                subject: "demo:alpha",
              }),
            )?.value,
          ).toEqual(FactValue.SkillMode({ mode: "explicit" }));
          expect(
            codexObs.facts.has(
              factKeyId({
                host: "codex",
                surface: "tree",
                subject: "demo@personal",
              }),
            ),
          ).toBe(true);

          const claudeObs = yield* observeClaude(
            roots,
            [process.execPath, fakeClaudeScript],
            {
              trees: new Set(["demo@personal-collections"]),
              skills: new Set(["demo@personal-collections:beta"]),
              everything: false,
              disables: new Set(),
            },
          );
          expect(claudeObs.version).toBe("2.1.0 (Claude Code)");
          expect(claudeObs.unknown).toEqual([]);
          expect(
            claudeObs.facts.get(
              factKeyId({
                host: "claude",
                surface: "skill",
                subject: "demo@personal-collections:beta",
              }),
            )?.value,
          ).toEqual(FactValue.SkillMode({ mode: "explicit" }));
          expect(
            claudeObs.facts.has(
              factKeyId({
                host: "claude",
                surface: "rules",
                subject: "CLAUDE.md",
              }),
            ),
          ).toBe(true);
        }),
      ).pipe(Effect.provide(CommandRunner.layer)),
    ));

  describe("Codex wildcard-off for account plugins", () => {
    const marketplace = "openai-curated-remote";
    const bundled = "openai-bundled";
    const pluginId = `visualize@${marketplace}`;
    const version = "1.0.0";
    const wildcard = {
      host: "codex",
      surface: "skill",
      subject: "visualize:*",
    } as const;
    const existingRow = { name: "visualize:visualize", enabled: false };

    function listedPlugin(marketplaceName: string, source: "remote" | "local") {
      return {
        pluginId: `visualize@${marketplaceName}`,
        name: "visualize",
        marketplaceName,
        version,
        enabled: true,
        source: { source },
      };
    }

    function fixture(dir: string) {
      const roots = new DeviceRoots({
        home: dir,
        codexHome: path.join(dir, ".codex"),
        claudeHome: path.join(dir, ".claude"),
        agentsHome: path.join(dir, ".agents"),
        engine: path.join(dir, "dotfiles"),
      });
      const config = path.join(roots.codexHome, "config.toml");
      fs.mkdirSync(roots.codexHome);
      fs.writeFileSync(
        config,
        `[plugins."${pluginId}"]\nenabled = false\n\n[[skills.config]]\nname = "${existingRow.name}"\nenabled = false\n`,
      );
      const setup: Setup = {
        roots: { publicRoot: path.join(dir, "setup"), privateRoot: null },
        packages: {
          visualize: {
            entryKind: "package",
            name: "visualize",
            visibility: "public",
            note: "",
            source: null,
            modes: {},
            toolNotes: "audit",
            codex: {
              installs: [
                Install.MarketplaceInstall({ marketplace, enabled: false }),
              ],
              hooks: "off",
              roles: null,
              adaptation: null,
              windowsReplace: [],
              replace: [],
            },
            claude: null,
            platforms: new Set(),
            forbid: [],
          },
        },
        repos: {},
        loose: {},
        hostSkills: {},
        rules: null,
        noteRules: [],
        publicRepositories: new Set(),
        lock: {},
        expectedUnmanaged: {},
        runtime: null,
        accountHomes: {},
      };
      const installed = [listedPlugin(marketplace, "remote")];
      const stateFile = path.join(dir, "fake-codex-state.json");
      const syncState = () => {
        fs.writeFileSync(stateFile, JSON.stringify({ installed }), "utf8");
      };
      syncState();
      const fakeCodexScript = path.join(dir, "fake-codex-wildcard.ts");
      fs.writeFileSync(
        fakeCodexScript,
        `import * as fs from "node:fs";
const args = process.argv.slice(2);
const state = JSON.parse(fs.readFileSync(${JSON.stringify(stateFile)}, "utf8"));
if (args[0] === "--version") { console.log("codex-cli 1.2.3"); process.exit(0); }
if (args[0] === "--disable" && args[1] === "remote_plugin" && args[2] === "plugin") {
  const local = state.installed.filter((p: { marketplaceName: string }) => p.marketplaceName !== ${JSON.stringify(marketplace)});
  console.log(JSON.stringify({ installed: local, available: [] }));
  process.exit(0);
}
if (args[0] === "app-server" && args[1] === "--stdio") {
  const decoder = new TextDecoder();
  let buf = "";
  for await (const chunk of Bun.stdin.stream()) {
    buf += decoder.decode(chunk, { stream: true });
    let nl = buf.indexOf("\\n");
    while (nl !== -1) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      nl = buf.indexOf("\\n");
      if (!line) continue;
      const msg = JSON.parse(line);
      if (msg.method === "initialize") {
        console.log(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { userAgent: "fake" } }));
      } else if (msg.method === "plugin/installed") {
        const remote = state.installed
          .filter((p: { marketplaceName: string }) => p.marketplaceName === ${JSON.stringify(marketplace)})
          .map((p: { pluginId: string; name: string; version: string; enabled: boolean }) => ({
            id: p.pluginId,
            name: p.name,
            version: p.version,
            localVersion: p.version,
            enabled: p.enabled,
            installed: true,
            source: { type: "remote" },
          }));
        console.log(JSON.stringify({
          jsonrpc: "2.0",
          id: msg.id,
          result: {
            marketplaces: [{ name: ${JSON.stringify(marketplace)}, plugins: remote }],
            marketplaceLoadErrors: [],
          },
        }));
      }
    }
  }
  process.exit(0);
}
process.exit(1);
`,
        "utf8",
      );
      const device: DeviceInfo = {
        platform: "linux",
        deviceList: "wsl",
        roots,
        hosts: [{ host: "codex", cli: [process.execPath, fakeCodexScript] }],
        absent: [],
        wsl: true,
      };
      const options = { configurations: false, approvedHooks: null };
      const cacheRoot = path.join(roots.codexHome, "plugins", "cache");
      return {
        config,
        installed,
        setup,
        cache: (market: string) =>
          path.join(cacheRoot, market, "visualize", version),
        plan: (proposed = setup) =>
          Effect.suspend(() => {
            syncState();
            return planSync(proposed, device, options);
          }).pipe(Effect.provide(CommandRunner.layer)),
        apply: (plan: Plan) =>
          Effect.suspend(() => {
            syncState();
            return applySync(setup, device, plan, options);
          }).pipe(
            Effect.provide(Layer.merge(CommandRunner.layer, ProcessLock.layer)),
          ),
      };
    }

    function addSkill(cache: string, name: string) {
      const skill = path.join(cache, "skills", name);
      fs.mkdirSync(skill, { recursive: true });
      fs.writeFileSync(
        path.join(skill, "SKILL.md"),
        `---\nname: ${name}\n---\nbody\n`,
      );
    }

    test("preserves off rows while the remote cache is cold and picks up both copies' skills", () =>
      Effect.runPromise(
        withTempDir("dotfiles-cold-cache-", (dir) =>
          Effect.gen(function* () {
            const f = fixture(dir);
            const original = fs.readFileSync(f.config, "utf8");
            const cold = yield* f.plan();
            expect(cold.observations.codex?.unknown).toEqual([]);
            expect(
              cold.observations.codex?.facts.get(factKeyId(wildcard))?.value,
            ).toEqual(FactValue.SkillMode({ mode: "off" }));
            expect(
              cold.observations.codex?.details.get(factKeyId(wildcard)),
            ).toEqual(Detail.OffRows({ names: new Set<string>() }));
            expect(planExitCode(cold)).toBe(0);
            yield* f.apply(cold);
            expect(fs.readFileSync(f.config, "utf8")).toBe(original);

            f.installed.push(listedPlugin(bundled, "local"));
            const missingBundle = yield* f.plan();
            expect(missingBundle.blocked).toMatchObject([
              { key: wildcard, kind: "incomplete" },
            ]);
            expect(missingBundle.blocked[0]?.detail).toContain(bundled);

            addSkill(f.cache(bundled), "bundled");
            const withBundle = yield* f.plan();
            expect(withBundle.blocked).toEqual([]);
            expect(withBundle.changes.map((d) => d.key)).toEqual([wildcard]);
            expect(planExitCode((yield* f.apply(withBundle)).plan)).toBe(0);
            const bundledRow = { name: "visualize:bundled", enabled: false };
            const withBundledRow = {
              plugins: { [pluginId]: { enabled: false } },
              skills: { config: [existingRow, bundledRow] },
            };
            expect(Bun.TOML.parse(fs.readFileSync(f.config, "utf8"))).toEqual(
              withBundledRow,
            );

            addSkill(f.cache(marketplace), "beta");
            const warm = yield* f.plan();
            expect(warm.blocked).toEqual([]);
            expect(warm.changes.map((d) => d.key)).toEqual([wildcard]);
            expect(planExitCode((yield* f.apply(warm)).plan)).toBe(0);
            expect(Bun.TOML.parse(fs.readFileSync(f.config, "utf8"))).toEqual({
              ...withBundledRow,
              skills: {
                config: [
                  existingRow,
                  bundledRow,
                  { name: "visualize:beta", enabled: false },
                ],
              },
            });
          }),
        ),
      ));

    test("still blocks a cold explicit policy and a malformed manifest in a warm remote cache", () =>
      Effect.runPromise(
        withTempDir("dotfiles-remote-cache-errors-", (dir) =>
          Effect.gen(function* () {
            const f = fixture(dir);
            const subject = "visualize:beta";
            const explicit = yield* f.plan({
              ...f.setup,
              hostSkills: { codex: { [subject]: "explicit" } },
            });
            expect(explicit.blocked).toMatchObject([
              { key: { ...wildcard, subject }, kind: "incomplete" },
            ]);
            expect(explicit.blocked[0]?.detail).toContain("cache not on disk");

            const cache = f.cache(marketplace);
            fs.mkdirSync(cache, { recursive: true });
            fs.writeFileSync(path.join(cache, "plugin.json"), "{");
            const malformed = yield* f.plan();
            expect(malformed.blocked).toMatchObject([
              { key: wildcard, kind: "incomplete" },
            ]);
            expect(malformed.blocked[0]?.cause?.reason).toContain(
              "Expected a valid JSON string",
            );
          }),
        ),
      ));

    test("still blocks non-directory parent paths, broken symlinks, and unreadable parents", () =>
      Effect.runPromise(
        withTempDir("dotfiles-remote-cache-fs-errors-", (dir) =>
          Effect.gen(function* () {
            const nonDirRoot = path.join(dir, "non-dir");
            fs.mkdirSync(nonDirRoot, { recursive: true });
            const fNonDir = fixture(nonDirRoot);
            const marketDir = path.dirname(
              path.dirname(fNonDir.cache(marketplace)),
            );
            fs.mkdirSync(path.dirname(marketDir), { recursive: true });
            fs.writeFileSync(marketDir, "not a directory", "utf8");
            const nonDirPlan = yield* fNonDir.plan();
            expect(nonDirPlan.blocked).toMatchObject([
              { key: wildcard, kind: "incomplete" },
            ]);

            if (process.platform !== "win32") {
              const leafLinkRoot = path.join(dir, "broken-leaf");
              fs.mkdirSync(leafLinkRoot, { recursive: true });
              const fLeaf = fixture(leafLinkRoot);
              const leafCache = fLeaf.cache(marketplace);
              fs.mkdirSync(path.dirname(leafCache), { recursive: true });
              fs.symlinkSync(path.join(dir, "missing-leaf-target"), leafCache);
              const leafPlan = yield* fLeaf.plan();
              expect(leafPlan.blocked).toMatchObject([
                { key: wildcard, kind: "incomplete" },
              ]);

              const ancestorLinkRoot = path.join(dir, "broken-ancestor");
              fs.mkdirSync(ancestorLinkRoot, { recursive: true });
              const fAncestor = fixture(ancestorLinkRoot);
              const ancestorDir = path.dirname(
                path.dirname(fAncestor.cache(marketplace)),
              );
              fs.mkdirSync(path.dirname(ancestorDir), { recursive: true });
              fs.symlinkSync(
                path.join(dir, "missing-ancestor-target"),
                ancestorDir,
              );
              const ancestorPlan = yield* fAncestor.plan();
              expect(ancestorPlan.blocked).toMatchObject([
                { key: wildcard, kind: "incomplete" },
              ]);

              if (
                typeof process.getuid === "function" &&
                process.getuid() !== 0
              ) {
                const permRoot = path.join(dir, "perm-denied");
                fs.mkdirSync(permRoot, { recursive: true });
                const fPerm = fixture(permRoot);
                const permParent = path.dirname(
                  path.dirname(fPerm.cache(marketplace)),
                );
                fs.mkdirSync(permParent, { recursive: true });
                fs.chmodSync(permParent, 0o000);
                try {
                  const permPlan = yield* fPerm.plan();
                  expect(permPlan.blocked).toMatchObject([
                    { key: wildcard, kind: "incomplete" },
                  ]);
                } finally {
                  fs.chmodSync(permParent, 0o700);
                }
              }
            }
          }),
        ),
      ));
  });

  // A Codex in WSL writes approvals for /home/... and /mnt/c/... hooks files into the Windows config. As
  // in Python, Windows counts only a source with a drive and a root, or a UNC path, as a hooks file path.
  test("hooks.state approvals for another platform's path count nothing as stray", () => {
    const approvals = (sources: ReadonlyArray<string>) =>
      sources.map((source) => `${source}:stop:0:0`);
    const posix = approvals([
      "/home/x/.codex/hooks.json",
      "/mnt/c/x/.codex/hooks.json",
    ]);
    const drive = approvals([
      "C:\\d3a-none\\.codex\\hooks.json",
      "C:/d3a-none/.codex/hooks.json",
    ]);
    const relative = approvals([
      "C:d3a-none\\hooks.json",
      "\\d3a-none\\hooks.json",
    ]);
    expect(findStrayApprovals(posix, new Set(), "win32").stray).toBe(0);
    expect(findStrayApprovals(relative, new Set(), "win32").stray).toBe(0);
    expect(findStrayApprovals(drive, new Set(), "win32").stray).toBe(2);
    expect(findStrayApprovals(posix, new Set(), "linux").stray).toBe(2);
    expect(findStrayApprovals(drive, new Set(), "linux").stray).toBe(0);
  });
});
