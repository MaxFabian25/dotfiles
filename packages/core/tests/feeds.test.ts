import { describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { AtomicFs, CommandRunError, CommandRunner } from "@dotfiles/platform";
import { Effect, Layer } from "effect";
import {
  auditFeeds,
  buildFeedPlan,
  detectFrontmatterChanges,
  extractDiscoveredSkills,
  isExcludedPath,
  markFeedReviewed,
  parseFeedToml,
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

  test("detects frontmatter trigger edits vs body-only Markdown edits", () => {
    const bodyOnlyDiff = [
      "diff --git a/skills/demo/SKILL.md b/skills/demo/SKILL.md",
      "@@ -30,3 +30,4 @@",
      " # Demo",
      "+Added a clear example.",
    ].join("\n");
    expect(detectFrontmatterChanges(bodyOnlyDiff)).toBe(false);

    const frontmatterDiff = [
      "diff --git a/skills/demo/SKILL.md b/skills/demo/SKILL.md",
      "@@ -1,4 +1,4 @@",
      " ---",
      " name: demo",
      "-description: Old trigger",
      "+description: New trigger",
      " ---",
    ].join("\n");
    expect(detectFrontmatterChanges(frontmatterDiff)).toBe(true);
  });

  test("parses raw git diff modes, excludes patterns, and discovers untracked SKILL.md files", () => {
    const rawOut = [
      ":100644 100755 aaa bbb M\tskills/demo/run.sh",
      ":100644 100644 ccc ddd M\tskills/demo/SKILL.md",
    ].join("\n");
    const files = parseGitRawDiff(rawOut);
    expect(files).toHaveLength(2);
    expect(files[0]?.modeChanged).toBe(true);
    expect(files[1]?.modeChanged).toBe(false);

    expect(
      isExcludedPath("skills/demo/internal/notes.md", "skills/demo", [
        "internal/**",
      ]),
    ).toBe(true);
    expect(
      isExcludedPath("skills/demo/SKILL.md", "skills/demo", ["internal/**"]),
    ).toBe(false);

    const discovered = extractDiscoveredSkills(
      [
        "A\tskills/brand-new/SKILL.md",
        "A\tskills/demo/SKILL.md",
        "D\tskills/retired/SKILL.md",
        "A\tskills/ignored/SKILL.md",
      ].join("\n"),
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
});
