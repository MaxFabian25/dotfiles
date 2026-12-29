import { describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { AtomicFs, CommandRunError, CommandRunner } from "@dotfiles/platform";
import { Effect, Layer } from "effect";
import type { FeedManifest } from "../src/feeds.ts";
import {
  auditFeeds,
  buildFeedPlan,
  extractDiscoveredSkills,
  hasSkillFrontmatterChanged,
  isExcludedPath,
  markFeedReviewed,
  matchesExcludePattern,
  normalizeFeedRelativePath,
  parseFeedToml,
  parseGitNumstatBinary,
  parseGitRawDiff,
  renderFeedManifest,
  scanFeeds,
} from "../src/feeds.ts";

function runGitSync(cwd: string, args: ReadonlyArray<string>): string {
  const proc = Bun.spawnSync(["git", ...args], {
    cwd,
    stdout: "pipe",
    stderr: "pipe",
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "Test Author",
      GIT_AUTHOR_EMAIL: "test@example.com",
      GIT_COMMITTER_NAME: "Test Author",
      GIT_COMMITTER_EMAIL: "test@example.com",
    },
  });
  if (proc.exitCode !== 0) {
    throw new Error(
      `git ${args.join(" ")} failed: ${proc.stderr.toString("utf8")}`,
    );
  }
  return proc.stdout.toString("utf8").trim();
}

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function writeFiles(
  root: string,
  files: Readonly<Record<string, string>>,
): void {
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(root, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content, "utf8");
  }
}

function createFixtureRepo(
  baseDir: string,
  initialFiles: Readonly<Record<string, string>>,
): { readonly repoDir: string; readonly firstCommit: string } {
  const repoDir = path.join(baseDir, "upstream-repo");
  fs.mkdirSync(repoDir, { recursive: true });
  runGitSync(repoDir, ["init", "-b", "main"]);
  writeFiles(repoDir, initialFiles);
  runGitSync(repoDir, ["add", "-A"]);
  runGitSync(repoDir, ["commit", "-m", "initial"]);
  const firstCommit = runGitSync(repoDir, ["rev-parse", "HEAD"]);
  return { repoDir, firstCommit };
}

function commitChanges(
  repoDir: string,
  files: Readonly<Record<string, string>>,
  message: string,
): string {
  writeFiles(repoDir, files);
  runGitSync(repoDir, ["add", "-A"]);
  runGitSync(repoDir, ["commit", "-m", message]);
  return runGitSync(repoDir, ["rev-parse", "HEAD"]);
}

const VALID_SHA_A = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const VALID_SHA_B = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";

describe("feeds parser, validator, and triage helpers", () => {
  test("parses and round-trips a valid feed manifest with rejections", () => {
    const raw = [
      "public = true",
      'repository = "https://github.com/example/skills.git"',
      'branch = "main"',
      'kind = "target"',
      'license = "MIT"',
      "discover_skills = true",
      'note = "Test feed"',
      "",
      "[[subscriptions]]",
      'id = "core-skill"',
      'path = "skills/core"',
      'targets = ["packages/visual/plugin/skills/show-me"]',
      `reviewed_commit = "${VALID_SHA_A}"`,
      'mode = "distill"',
      'exclude = ["skills/core/internal/**", "*.bak"]',
      'notes = "Tracks core skill."',
      "",
      "[[rejections]]",
      'id = "skip-cursor-hook"',
      `commit = "${VALID_SHA_A}"`,
      'path = "skills/core/hooks.json"',
      'reason = "Cursor-only hook"',
      'recorded_at = "2026-12-14"',
      "",
    ].join("\n");

    const first = parseFeedToml("/tmp/example-skills.toml", raw, "public");
    expect(first.errors).toEqual([]);
    expect(first.manifest).not.toBeNull();
    const manifest = first.manifest;
    if (manifest === null) return;

    const rendered = renderFeedManifest(manifest);
    const second = parseFeedToml(
      "/tmp/example-skills.toml",
      rendered,
      "public",
    );
    expect(second.errors).toEqual([]);
    expect(second.manifest).toEqual(manifest);
  });

  test("escapes every control character that TOML forbids in a string", () => {
    const controls = [...Array(0x20).keys(), 0x7f]
      .map((code) => String.fromCodePoint(code))
      .join("");
    const manifest: FeedManifest = {
      id: "example",
      filePath: "/tmp/example.toml",
      visibility: "public",
      repository: "https://github.com/example/skills.git",
      branch: null,
      kind: "target",
      license: null,
      discoverSkills: false,
      note: `start${controls}end`,
      subscriptions: [],
      rejections: [],
    };
    const rendered = renderFeedManifest(manifest);
    // oxlint-disable-next-line no-control-regex -- these are the characters under test
    expect(rendered.replaceAll("\n", "")).not.toMatch(/[\u0000-\u001f\u007f]/u);
    expect(Bun.TOML.parse(rendered)).toMatchObject({ note: manifest.note });
  });

  test("rejects privacy violations, bad SHAs, traversal paths, and leading-dash git injection", () => {
    const bad = [
      'repository = "--upload-pack=evil"',
      'branch = "-bad"',
      'kind = "bogus"',
      'extra_key = "nope"',
      "",
      "[[subscriptions]]",
      'id = "Bad_ID"',
      'path = "../escape"',
      'targets = ["/abs/path"]',
      'reviewed_commit = "not-a-sha"',
      'mode = "distill"',
    ].join("\n");

    const parsed = parseFeedToml("/tmp/bad-feed.toml", bad, "public");
    expect(parsed.manifest).toBeNull();
    expect(parsed.errors.some((e) => e.includes("public = true"))).toBe(true);
    expect(parsed.errors.some((e) => e.includes("unknown key"))).toBe(true);
    expect(parsed.errors.some((e) => e.includes("repository"))).toBe(true);
    expect(parsed.errors.some((e) => e.includes("invalid branch"))).toBe(true);
    expect(parsed.errors.some((e) => e.includes("reviewed_commit"))).toBe(true);
    expect(parsed.errors.some((e) => e.includes("invalid relative path"))).toBe(
      true,
    );

    const privWithPublic = [
      "public = true",
      'repository = "https://github.com/example/repo.git"',
      "[[subscriptions]]",
      'id = "one"',
      'path = "."',
      `reviewed_commit = "${VALID_SHA_A}"`,
      'mode = "discovery"',
    ].join("\n");
    const privParsed = parseFeedToml(
      "/tmp/private-bad.toml",
      privWithPublic,
      "private",
    );
    expect(
      privParsed.errors.some((e) => e.includes("must not set public = true")),
    ).toBe(true);
  });

  test("detects all SKILL.md frontmatter edits (multiline, nested list, other keys, deleted fence, >25 lines) vs body-only edits", () => {
    const base = [
      "---",
      "name: demo",
      "description: >",
      "  First line of description",
      "  second line of description",
      "allowed-tools:",
      "  - Read",
      ...Array.from({ length: 24 }, (_, idx) => `meta_${String(idx)}: ok`),
      "---",
      "# Demo",
      "Body text.",
    ].join("\n");

    expect(
      hasSkillFrontmatterChanged(
        base,
        base.replace("Body text.", "Updated body text."),
      ),
    ).toBe(false);
    expect(
      hasSkillFrontmatterChanged(
        base,
        base.replace("second line of description", "changed continuation"),
      ),
    ).toBe(true);
    expect(
      hasSkillFrontmatterChanged(
        base,
        base.replace("  - Read", "  - Read\n  - Bash(rm -rf *)"),
      ),
    ).toBe(true);
    expect(
      hasSkillFrontmatterChanged(
        base,
        base.replace("name: demo", "name: demo\nmodel: opus"),
      ),
    ).toBe(true);
    expect(
      hasSkillFrontmatterChanged(
        base,
        base.replace("meta_23: ok", "meta_23: changed"),
      ),
    ).toBe(true);
    expect(
      hasSkillFrontmatterChanged(base, base.replace("---\n# Demo", "# Demo")),
    ).toBe(true);
    expect(hasSkillFrontmatterChanged(null, base)).toBe(true);
  });

  test("rejects normalized leading-dash, Windows drive paths, control chars, and handles ? and **/.../** excludes safely", () => {
    expect(normalizeFeedRelativePath("./-evil", true)).toBeNull();
    expect(normalizeFeedRelativePath("a/../-evil", false)).toBeNull();
    expect(normalizeFeedRelativePath("C:/Windows/System32", false)).toBeNull();
    expect(normalizeFeedRelativePath("skills/foo\nbar", false)).toBeNull();

    expect(matchesExcludePattern("foo.md", "?*.md")).toBe(true);
    expect(matchesExcludePattern("a/internal/x.md", "**/internal/**")).toBe(
      true,
    );
    expect(matchesExcludePattern("internal/x.md", "**/internal/**")).toBe(true);
    expect(matchesExcludePattern("a/other/x.md", "**/internal/**")).toBe(false);
  });

  test("parses raw/numstat -z git diffs, rejects symlink/binary .md auto-merge, and scopes discovery excludes", () => {
    const rawZ =
      ":100644 100755 aaa bbb M\0skills/demo/run.sh\0:120000 120000 ccc ddd M\0skills/demo/SKILL.md\0";
    const numstatZ = "1\t0\tskills/demo/run.sh\0-\t-\tskills/demo/bin.md\0";
    const binaries = parseGitNumstatBinary(numstatZ);
    expect(binaries.has("skills/demo/bin.md")).toBe(true);

    const files = parseGitRawDiff(rawZ, binaries);
    expect(files).toHaveLength(2);
    expect(files[0]?.modeChanged).toBe(true);
    expect(files[1]?.oldMode).toBe("120000");

    const plan = buildFeedPlan({
      retrievedAt: "2026-12-14T00:00:00Z",
      feedsCount: 1,
      subscriptions: [
        {
          feedId: "f",
          subscriptionId: "symlink-md",
          visibility: "public",
          repository: "https://github.com/example/r.git",
          branch: "main",
          path: "skills/demo",
          targets: ["packages/x"],
          mode: "distill",
          reviewedCommit: VALID_SHA_A,
          headCommit: VALID_SHA_B,
          status: "behind",
          error: null,
          changedFiles: [
            {
              status: "M",
              path: "skills/demo/SKILL.md",
              oldMode: "120000",
              newMode: "120000",
              modeChanged: false,
              isBinary: false,
            },
          ],
          frontmatterChanged: false,
          diffFile: null,
          diffBytes: 10,
          previous: null,
          discoveredSkills: [],
          rejections: [],
        },
        {
          feedId: "f",
          subscriptionId: "binary-md",
          visibility: "public",
          repository: "https://github.com/example/r.git",
          branch: "main",
          path: "skills/demo",
          targets: ["packages/x"],
          mode: "distill",
          reviewedCommit: VALID_SHA_A,
          headCommit: VALID_SHA_B,
          status: "behind",
          error: null,
          changedFiles: [
            {
              status: "M",
              path: "skills/demo/notes.md",
              oldMode: "100644",
              newMode: "100644",
              modeChanged: false,
              isBinary: true,
            },
          ],
          frontmatterChanged: false,
          diffFile: null,
          diffBytes: 10,
          previous: null,
          discoveredSkills: [],
          rejections: [],
        },
      ],
    });
    expect(plan.items[0]?.action).toBe("decision-required");
    expect(plan.items[1]?.action).toBe("decision-required");

    expect(
      isExcludedPath("skills/demo/internal/notes.md", "skills/demo", [
        "internal/**",
      ]),
    ).toBe(true);
    expect(
      isExcludedPath("skills/demo/SKILL.md", "skills/demo", ["internal/**"]),
    ).toBe(false);

    const discovered = extractDiscoveredSkills(
      "A\0skills/brand-new/SKILL.md\0A\0skills/demo/SKILL.md\0D\0skills/retired/SKILL.md\0A\0skills/ignored/SKILL.md\0",
      ["skills/demo"],
      ["skills/ignored/**"],
    );
    expect(discovered).toEqual([
      { change: "added", path: "skills/brand-new/SKILL.md" },
      { change: "removed", path: "skills/retired/SKILL.md" },
    ]);
  });
});

describe("feeds scan, audit, plan, and mark-reviewed end-to-end", () => {
  test("scans a local git repo, triages no-op / auto-merge-candidate / decision-required, and advances reviewed_commit", () =>
    Effect.runPromise(
      Effect.acquireUseRelease(
        Effect.sync(() => makeTempDir("dotfiles-feeds-e2e-")),
        (tmp) =>
          Effect.gen(function* () {
            const { repoDir, firstCommit } = createFixtureRepo(tmp, {
              "skills/alpha/SKILL.md": [
                "---",
                "name: alpha",
                "description: Alpha skill",
                "---",
                "# Alpha",
                "Line 1",
                "Line 2",
                "Line 3",
                "Line 4",
                "Line 5",
                "Line 6",
                "Line 7",
                "Line 8",
                "Line 9",
                "Line 10",
                "Line 11",
                "Line 12",
                "Line 13",
                "Line 14",
                "Line 15",
                "Line 16",
                "Line 17",
                "Line 18",
                "Line 19",
                "Line 20",
                "Line 21",
                "Line 22",
                "Body start.",
              ].join("\n"),
              "skills/beta/SKILL.md":
                "---\nname: beta\ndescription: Beta\n---\n# Beta\n",
              "skills/gamma/SKILL.md":
                "---\nname: gamma\ndescription: Gamma\n---\n# Gamma\n",
              "skills/gamma/ignored/temp.md": "ignored\n",
            });

            // Commit 2: body-only Markdown edit in alpha, script addition in beta, excluded edit in gamma, plus a brand-new skill
            const secondCommit = commitChanges(
              repoDir,
              {
                "skills/alpha/SKILL.md": [
                  "---",
                  "name: alpha",
                  "description: Alpha skill",
                  "---",
                  "# Alpha",
                  "Line 1",
                  "Line 2",
                  "Line 3",
                  "Line 4",
                  "Line 5",
                  "Line 6",
                  "Line 7",
                  "Line 8",
                  "Line 9",
                  "Line 10",
                  "Line 11",
                  "Line 12",
                  "Line 13",
                  "Line 14",
                  "Line 15",
                  "Line 16",
                  "Line 17",
                  "Line 18",
                  "Line 19",
                  "Line 20",
                  "Line 21",
                  "Line 22",
                  "Body updated cleanly.",
                ].join("\n"),
                "skills/beta/helper.ts": "export const x = 1;\n",
                "skills/gamma/ignored/temp.md": "ignored change\n",
                "skills/delta/SKILL.md":
                  "---\nname: delta\ndescription: New\n---\n",
              },
              "update skills",
            );

            const publicRepo = path.join(tmp, "public-repo");
            const publicSetup = path.join(publicRepo, "setup");
            writeFiles(publicRepo, {
              "packages/target-alpha/SKILL.md": "# Target alpha\n",
              "packages/target-beta/SKILL.md": "# Target beta\n",
              "packages/target-gamma/SKILL.md": "# Target gamma\n",
              "setup/feeds/sample.toml": [
                "public = true",
                `repository = ${JSON.stringify(repoDir)}`,
                'branch = "main"',
                'kind = "target"',
                "discover_skills = false",
                "",
                "[[subscriptions]]",
                'id = "alpha"',
                'path = "skills/alpha"',
                'targets = ["packages/target-alpha"]',
                `reviewed_commit = "${firstCommit}"`,
                'mode = "distill"',
                "",
                "[[subscriptions]]",
                'id = "beta"',
                'path = "skills/beta"',
                'targets = ["packages/target-beta"]',
                `reviewed_commit = "${firstCommit}"`,
                'mode = "distill"',
                "",
                "[[subscriptions]]",
                'id = "gamma"',
                'path = "skills/gamma"',
                'targets = ["packages/target-gamma"]',
                `reviewed_commit = "${firstCommit}"`,
                'mode = "distill"',
                'exclude = ["ignored/**"]',
                "",
                "[[rejections]]",
                'id = "no-beta-helper"',
                `commit = "${firstCommit}"`,
                'reason = "We own our own Bun helpers"',
                'recorded_at = "2026-12-14"',
              ].join("\n"),
              "setup/feeds/sample-discover.toml": [
                "public = true",
                `repository = ${JSON.stringify(repoDir)}`,
                'branch = "main"',
                'kind = "discovery"',
                "discover_skills = true",
                "",
                "[[subscriptions]]",
                'id = "watch-all"',
                'path = "skills/alpha"',
                `reviewed_commit = "${firstCommit}"`,
                'mode = "discovery"',
              ].join("\n"),
            });

            const audit = auditFeeds({ publicSetup });
            expect(audit.errors).toEqual([]);
            expect(audit.feeds).toHaveLength(2);

            const out1 = path.join(tmp, "scan-1");
            const firstRun = yield* scanFeeds({
              publicSetup,
              outDir: out1,
            }).pipe(
              Effect.provide(Layer.merge(CommandRunner.layer, AtomicFs.layer)),
            );

            const byKey = new Map(
              firstRun.plan.items.map((item) => [
                `${item.feedId}/${item.subscriptionId}`,
                item,
              ]),
            );
            expect(byKey.get("sample/alpha")?.action).toBe(
              "auto-merge-candidate",
            );
            expect(byKey.get("sample/alpha")?.rejections).toHaveLength(1);
            expect(byKey.get("sample/beta")?.action).toBe("decision-required");
            expect(byKey.get("sample/gamma")?.action).toBe("no-op");
            expect(byKey.get("sample-discover/watch-all")?.action).toBe(
              "decision-required",
            );
            expect(
              byKey.get("sample-discover/watch-all")?.discoveredSkills,
            ).toEqual([{ change: "added", path: "skills/delta/SKILL.md" }]);
            expect(fs.existsSync(path.join(out1, "feed-plan.json"))).toBe(true);

            // Second scan with --previous marks unchanged diff as "same"
            const out2 = path.join(tmp, "scan-2");
            const secondRun = yield* scanFeeds({
              publicSetup,
              outDir: out2,
              previousDir: out1,
            }).pipe(
              Effect.provide(Layer.merge(CommandRunner.layer, AtomicFs.layer)),
            );
            const alphaSecond = secondRun.plan.items.find(
              (i) => i.feedId === "sample" && i.subscriptionId === "alpha",
            );
            expect(alphaSecond?.previous).toBe("same");

            // Mark alpha reviewed + record a new rejection
            const updated = yield* markFeedReviewed({
              publicSetup,
              feedId: "sample",
              subscriptionId: "alpha",
              commit: secondCommit,
              reject: {
                id: "skip-style-nit",
                reason: "Global prose rules govern style",
                recordedAt: "2026-12-14",
              },
            }).pipe(Effect.provide(AtomicFs.layer));

            expect(
              updated.subscriptions.find((s) => s.id === "alpha")
                ?.reviewedCommit,
            ).toBe(secondCommit);
            expect(updated.rejections).toHaveLength(2);

            const thirdRun = yield* scanFeeds({
              publicSetup,
              feedId: "sample",
            }).pipe(
              Effect.provide(Layer.merge(CommandRunner.layer, AtomicFs.layer)),
            );
            const alphaThird = thirdRun.plan.items.find(
              (i) => i.subscriptionId === "alpha",
            );
            expect(alphaThird?.action).toBe("up-to-date");
          }),
        (tmp) =>
          Effect.sync(() => {
            fs.rmSync(tmp, { recursive: true, force: true });
          }),
      ),
    ));

  test("propagates external git failure text into error plan items instead of silently succeeding", () =>
    Effect.runPromise(
      Effect.acquireUseRelease(
        Effect.sync(() => makeTempDir("dotfiles-feeds-err-")),
        (tmp) =>
          Effect.gen(function* () {
            const publicSetup = path.join(tmp, "repo", "setup");
            writeFiles(path.join(tmp, "repo"), {
              "setup/feeds/broken.toml": [
                "public = true",
                'repository = "https://github.com/example/unreachable.git"',
                'kind = "discovery"',
                "",
                "[[subscriptions]]",
                'id = "watch"',
                'path = "."',
                `reviewed_commit = "${VALID_SHA_B}"`,
                'mode = "discovery"',
              ].join("\n"),
            });

            const failingRunner = Layer.succeed(
              CommandRunner,
              CommandRunner.of({
                run: (req) =>
                  Effect.fail(
                    new CommandRunError({
                      command: [...req.cmd],
                      message:
                        "network unreachable: simulated ls-remote failure",
                    }),
                  ),
              }),
            );

            const res = yield* scanFeeds({ publicSetup }).pipe(
              Effect.provide(Layer.merge(failingRunner, AtomicFs.layer)),
            );
            expect(res.plan.counts.error).toBe(1);
            expect(res.plan.items[0]?.action).toBe("error");
            expect(res.plan.items[0]?.reasons[0]).toContain(
              "simulated ls-remote failure",
            );

            // Also verify buildFeedPlan classifies non-zero error items cleanly
            const rebuilt = buildFeedPlan(res.scan);
            expect(rebuilt.counts.error).toBe(1);
          }),
        (tmp) =>
          Effect.sync(() => {
            fs.rmSync(tmp, { recursive: true, force: true });
          }),
      ),
    ));

  test("isolates broken sibling subscriptions, handles bracket paths, blocks symlink escape, and surfaces local write errors", () =>
    Effect.runPromise(
      Effect.acquireUseRelease(
        Effect.sync(() => makeTempDir("dotfiles-feeds-hardening-")),
        (tmp) =>
          Effect.gen(function* () {
            const { repoDir, firstCommit } = createFixtureRepo(tmp, {
              "skills/bracket/[id]/README.md": "# Initial\n",
              "skills/gamma/SKILL.md": "---\nname: gamma\n---\n# Gamma\n",
              "skills/bin/notes.md": "plain text\n",
            });

            // Commit 2: update bracket path, write binary NUL bytes into notes.md, and add top-level ignored/new/SKILL.md
            fs.writeFileSync(
              path.join(repoDir, "skills/bracket/[id]/README.md"),
              "# Updated\n",
              "utf8",
            );
            fs.writeFileSync(
              path.join(repoDir, "skills/bin/notes.md"),
              Buffer.from([0x00, 0x01, 0x02, 0xff]),
            );
            fs.mkdirSync(path.join(repoDir, "ignored/new"), {
              recursive: true,
            });
            fs.writeFileSync(
              path.join(repoDir, "ignored/new/SKILL.md"),
              "---\nname: new\n---\n",
              "utf8",
            );
            runGitSync(repoDir, ["add", "-A"]);
            runGitSync(repoDir, ["commit", "-m", "hardening fixtures"]);

            const outsideDir = path.join(tmp, "private-secret");
            fs.mkdirSync(outsideDir, { recursive: true });
            const publicRepo = path.join(tmp, "public-repo");
            const publicSetup = path.join(publicRepo, "setup");
            writeFiles(publicRepo, {
              "packages/bracket/SKILL.md": "# Target\n",
              "packages/gamma/SKILL.md": "# Target\n",
              "packages/bin/SKILL.md": "# Target\n",
              "setup/feeds/mixed.toml": [
                "public = true",
                `repository = ${JSON.stringify(repoDir)}`,
                'branch = "main"',
                'kind = "target"',
                "discover_skills = true",
                "",
                "[[subscriptions]]",
                'id = "bracket"',
                'path = "skills/bracket"',
                'targets = ["packages/bracket"]',
                `reviewed_commit = "${firstCommit}"`,
                'mode = "distill"',
                "",
                "[[subscriptions]]",
                'id = "missing-commit"',
                'path = "skills/gamma"',
                'targets = ["packages/gamma"]',
                'reviewed_commit = "deadbeefdeadbeefdeadbeefdeadbeefdeadbeef"',
                'mode = "distill"',
                'exclude = ["ignored/**"]',
                "",
                "[[subscriptions]]",
                'id = "bin-md"',
                'path = "skills/bin"',
                'targets = ["packages/bin"]',
                `reviewed_commit = "${firstCommit}"`,
                'mode = "distill"',
              ].join("\n"),
            });

            // Symlink containment check in auditFeeds
            fs.symlinkSync(
              outsideDir,
              path.join(publicRepo, "packages/escaped-link"),
            );
            writeFiles(publicRepo, {
              "setup/feeds/escape.toml": [
                "public = true",
                `repository = ${JSON.stringify(repoDir)}`,
                'kind = "target"',
                "",
                "[[subscriptions]]",
                'id = "esc"',
                'path = "skills/gamma"',
                'targets = ["packages/escaped-link"]',
                `reviewed_commit = "${firstCommit}"`,
                'mode = "distill"',
              ].join("\n"),
            });
            const audited = auditFeeds({ publicSetup });
            expect(
              audited.errors.some((e) => e.includes("packages/escaped-link")),
            ).toBe(true);
            fs.rmSync(path.join(publicSetup, "feeds", "escape.toml"));

            // Sibling isolation + literal [id] pathspec + binary .md triage + scoped discovery exclude
            const scanned = yield* scanFeeds({ publicSetup }).pipe(
              Effect.provide(Layer.merge(CommandRunner.layer, AtomicFs.layer)),
            );
            const byId = new Map(
              scanned.plan.items.map((item) => [item.subscriptionId, item]),
            );
            expect(byId.get("bracket")?.action).toBe("decision-required"); // discoveredSkills from ignored/new/SKILL.md!
            expect(byId.get("bracket")?.changedFiles).toHaveLength(1);
            expect(byId.get("bracket")?.changedFiles[0]?.path).toBe(
              "skills/bracket/[id]/README.md",
            );
            expect(byId.get("bracket")?.discoveredSkills).toEqual([
              { change: "added", path: "ignored/new/SKILL.md" },
            ]);
            expect(byId.get("missing-commit")?.action).toBe("error");
            expect(byId.get("bin-md")?.action).toBe("decision-required");
            expect(byId.get("bin-md")?.changedFiles[0]?.isBinary).toBe(true);

            // Local disk failure (outDir/diffs is a regular file) fails scanFeeds instead of marking subscriptions "error"
            const badOut = path.join(tmp, "bad-out");
            fs.mkdirSync(badOut, { recursive: true });
            fs.writeFileSync(path.join(badOut, "diffs"), "blocking file");
            const diskFail = yield* scanFeeds({
              publicSetup,
              outDir: badOut,
            }).pipe(
              Effect.provide(Layer.merge(CommandRunner.layer, AtomicFs.layer)),
              Effect.flip,
            );
            expect(diskFail._tag).toBe("FeedError");
            expect(diskFail.message).toContain("failed to write diff");
          }),
        (tmp) =>
          Effect.sync(() => {
            fs.rmSync(tmp, { recursive: true, force: true });
          }),
      ),
    ));
});
