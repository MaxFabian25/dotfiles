import { describe, expect, test } from "vite-plus/test";
import * as fs from "node:fs";
import * as path from "node:path";
import { Effect } from "effect";
import {
  IS_WINDOWS,
  NULL_DEVICE,
  findExecutable,
  isExecutable,
  isolatedGitEnv,
  joinPath,
  makeTempDir,
  removeTempDir,
  setModeIfPosix,
  withTempDir,
  withTempDirEffect,
} from "../testing/fixtures.ts";

describe("portable testing fixtures", () => {
  test.skipIf(IS_WINDOWS)(
    "makeTempDir resolves symlinked temporary root aliases to their realpath",
    () => {
      withTempDir("dotfiles-alias-host-", (host) => {
        const realBase = joinPath(host, "real-tmp");
        const aliasBase = joinPath(host, "alias-tmp");
        fs.mkdirSync(realBase, { recursive: true });
        fs.symlinkSync(realBase, aliasBase);

        const created = makeTempDir("case-", aliasBase);
        try {
          expect(created.startsWith(realBase)).toBe(true);
          expect(created.startsWith(aliasBase)).toBe(false);
          expect(created).toBe(fs.realpathSync(created));
        } finally {
          removeTempDir(created);
        }
      });
    },
  );

  test("removeTempDir retries transient busy Windows errors within a bound and fails when exhausted", () => {
    const dir = makeTempDir("dotfiles-busy-rm-");
    let attempts = 0;
    removeTempDir(dir, {
      maxRetries: 5,
      retryDelayMs: 1,
      rm: (target) => {
        attempts += 1;
        if (attempts < 3) {
          const err: NodeJS.ErrnoException = new Error("resource busy");
          err.code = attempts === 1 ? "EBUSY" : "EPERM";
          throw err;
        }
        fs.rmSync(target, { recursive: true, force: true });
      },
    });
    expect(attempts).toBe(3);
    expect(fs.existsSync(dir)).toBe(false);

    const stuckDir = makeTempDir("dotfiles-stuck-rm-");
    let stuckAttempts = 0;
    try {
      expect(() =>
        removeTempDir(stuckDir, {
          maxRetries: 2,
          retryDelayMs: 1,
          rm: () => {
            stuckAttempts += 1;
            const err: NodeJS.ErrnoException = new Error("always busy");
            err.code = "EBUSY";
            throw err;
          },
        }),
      ).toThrow("always busy");
      expect(stuckAttempts).toBe(3);
    } finally {
      fs.rmSync(stuckDir, { recursive: true, force: true });
    }
  });

  test("provides null device, isolated git env, executable helpers, and Effect temp scoping", () =>
    Effect.runPromise(
      withTempDirEffect("dotfiles-effect-tmp-", (dir) =>
        Effect.sync(() => {
          expect(NULL_DEVICE).toBe(IS_WINDOWS ? "nul" : "/dev/null");
          const env = isolatedGitEnv({ CUSTOM_VAR: "1" });
          expect(env["GIT_CONFIG_GLOBAL"]).toBe(NULL_DEVICE);
          expect(env["GIT_CONFIG_NOSYSTEM"]).toBe("1");
          expect(env["CUSTOM_VAR"]).toBe("1");

          const script = joinPath(dir, "tool");
          fs.writeFileSync(script, "#!/bin/sh\n", "utf8");
          setModeIfPosix(script, 0o644);
          if (!IS_WINDOWS) {
            expect(isExecutable(script)).toBe(false);
          }
          setModeIfPosix(script, 0o755);
          expect(isExecutable(script)).toBe(true);
          expect(findExecutable("bun")).not.toBeNull();
        }),
      ),
    ));
});

const REPO_ROOT = path.resolve(import.meta.dirname, "..", "..", "..");
const TEMP_HELPER_POINTER =
  "Use makeTempDir or withTempDir from @dotfiles/platform/testing.";
const MKDTEMP_TOKEN = `${"mkd"}${"temp"}`;
const DIRECT_TEMP_DIR_RE = new RegExp(
  `(?:\\.\\s*${MKDTEMP_TOKEN}(?:Sync)?\\b|\\bimport\\s*\\{[^}]*\\b${MKDTEMP_TOKEN}(?:Sync)?\\b[^}]*\\}\\s*from\\s*["'](?:node:)?fs(?:/promises)?["']|\\b${MKDTEMP_TOKEN}(?:Sync)?\\s*\\()`,
  "gu",
);

// Legacy unmigrated test files pinned to their current direct temp-dir counts.
// New test files and migrated files have a ceiling of 0.
const LEGACY_TEMP_DIR_CEILINGS: Readonly<Record<string, number>> = {
  "packages/cli/tests/cli.test.ts": 2,
  "packages/cli/tests/codex-runtime-cli.test.ts": 2,
  "packages/cli/tests/feeds-cli.test.ts": 1,
  "packages/core/tests/accepted-apply.test.ts": 1,
  "packages/core/tests/accepted-installations.test.ts": 1,
  "packages/core/tests/codex-remote-rpc.test.ts": 1,
  "packages/core/tests/codex-runtime.test.ts": 5,
  "packages/core/tests/cua-mcp.test.ts": 1,
  "packages/core/tests/drift-and-hosts.test.ts": 1,
  "packages/core/tests/feeds.test.ts": 1,
  "packages/core/tests/hook-reconciler.test.ts": 1,
  "packages/core/tests/host-paths.test.ts": 1,
  "packages/core/tests/host-profile.test.ts": 1,
  "packages/core/tests/mise-env.test.ts": 1,
  "packages/core/tests/overlay-engine.test.ts": 1,
  "packages/core/tests/profile-plugins.test.ts": 1,
  "packages/core/tests/recipe-builder.test.ts": 3,
  "packages/core/tests/runtime-validation.test.ts": 1,
  "packages/core/tests/skill-links.test.ts": 1,
  "packages/devtools/tests/codex-triggers.test.ts": 2,
  "packages/devtools/tests/read-account-skill.test.ts": 4,
  "packages/devtools/tests/skill-draft.test.ts": 5,
  "packages/devtools/tests/skill-listing.test.ts": 1,
  "packages/devtools/tests/skill-triggers.test.ts": 4,
  "packages/platform/tests/command-runner.test.ts": 1,
  "packages/platform/tests/digest-cache.test.ts": 1,
  "packages/platform/tests/process-lock.test.ts": 1,
  "packages/platform/tests/run-tree.test.ts": 1,
  "packages/platform/tests/tar.test.ts": 4,
  "packages/prose/tests/charts-scripts.test.ts": 1,
  "packages/prose/tests/eval.test.ts": 1,
  "packages/prose/tests/scan-prose.test.ts": 1,
  "packages/prose/tests/validate-release.test.ts": 1,
  "packages/skills/tests/ab_session.test.ts": 1,
  "packages/skills/tests/approve_attach.test.ts": 3,
  "packages/skills/tests/attach_selftest.test.ts": 1,
  "packages/skills/tests/benchmark.test.ts": 1,
  "packages/skills/tests/cdp_insert_text.test.ts": 1,
  "packages/skills/tests/chrome-broker.test.ts": 2,
  "packages/skills/tests/chrome_keyring.test.ts": 1,
  "packages/skills/tests/cli.test.ts": 2,
  "packages/skills/tests/dbus-fake-bus.ts": 1,
  "packages/skills/tests/dbus.test.ts": 1,
  "packages/skills/tests/excel.test.ts": 1,
  "packages/skills/tests/image_gen.test.ts": 1,
  "packages/skills/tests/office-fake-windows.ts": 1,
  "packages/skills/tests/page_check.test.ts": 1,
  "packages/skills/tests/plant.test.ts": 1,
  "packages/skills/tests/powerpoint.test.ts": 1,
  "packages/skills/tests/read_page.test.ts": 8,
  "packages/skills/tests/remove_chroma_key.test.ts": 1,
  "packages/skills/tests/skill-help-copies.test.ts": 3,
  "packages/skills/tests/skill-sizes.test.ts": 1,
  "packages/skills/tests/test_fixtures.test.ts": 3,
  "packages/skills/tests/win_paste.test.ts": 2,
};

function findDirectTempDirViolations(
  relPath: string,
  source: string,
  ceilings: Readonly<Record<string, number>> = LEGACY_TEMP_DIR_CEILINGS,
): ReadonlyArray<string> {
  const matches = source.match(DIRECT_TEMP_DIR_RE) ?? [];
  const ceiling = ceilings[relPath] ?? 0;
  if (matches.length <= ceiling) {
    return [];
  }
  return [
    `${relPath}: ${matches.length} direct temp-dir helper(s) exceed ceiling ${ceiling}. ${TEMP_HELPER_POINTER}`,
  ];
}

function collectPackageTestFiles(rootDir: string): Array<string> {
  const files: Array<string> = [];
  const walk = (dir: string): void => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (entry.name === "node_modules") {
        continue;
      }
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full);
      } else if (entry.name.endsWith(".ts")) {
        const rel = path.relative(rootDir, full).split(path.sep).join("/");
        if (/^packages\/[^/]+\/tests\/.*\.ts$/u.test(rel)) {
          files.push(rel);
        }
      }
    }
  };
  walk(path.join(rootDir, "packages"));
  return files.sort();
}

describe("B27 direct temp-dir helper guard", () => {
  test("flags direct temp-dir calls and named fs imports in new test files with a pointer to @dotfiles/platform/testing", () => {
    const syncCall = `fs.${MKDTEMP_TOKEN}Sync("x")`;
    const asyncCall = `fs.promises.${MKDTEMP_TOKEN}("y")`;
    const namedSyncImport = `import { ${MKDTEMP_TOKEN}Sync } from "node:fs";`;
    const namedAsyncImport = `import { ${MKDTEMP_TOKEN} } from "node:fs/promises";`;

    for (const snippet of [
      syncCall,
      asyncCall,
      namedSyncImport,
      namedAsyncImport,
    ]) {
      const violations = findDirectTempDirViolations(
        "packages/core/tests/brand-new.test.ts",
        snippet,
        {},
      );
      expect(violations).toHaveLength(1);
      expect(violations[0]).toContain(TEMP_HELPER_POINTER);
    }

    expect(
      findDirectTempDirViolations(
        "packages/core/tests/brand-new.test.ts",
        'import { makeTempDir } from "@dotfiles/platform/testing";\nmakeTempDir("ok-");',
        {},
      ),
    ).toEqual([]);
  });

  test("no new or migrated test file introduces direct temp-dir helpers above its ceiling", () => {
    const violations: Array<string> = [];
    for (const relPath of collectPackageTestFiles(REPO_ROOT)) {
      const source = fs.readFileSync(path.join(REPO_ROOT, relPath), "utf8");
      violations.push(...findDirectTempDirViolations(relPath, source));
    }
    expect(violations).toEqual([]);
  });
});
