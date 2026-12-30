import { describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { isolatedGitEnv, withTempDirEffect } from "@dotfiles/platform/testing";
import { Effect, Schema } from "effect";
import {
  DescriptionError,
  Pin,
  REPLACEMENT_EXCEPTION_MESSAGE,
  STEPS,
  checkReplacementExceptions,
  collectReplacementIdentities,
  compileForbidRegex,
  loadOverlayExceptions,
  loadSetup,
  projectCodex,
  readRuntimePins,
  renderEntry,
  renderLock,
  renderRoot,
  renderRuntimePins,
  renderSetupToml,
  setupForPlatform,
  staleEntries,
} from "../src/index.ts";
import type { RuntimePin } from "../src/index.ts";

const REPO_ROOT = path.resolve(import.meta.dir, "../../..");
const PUBLIC_SETUP = path.join(REPO_ROOT, "setup");

const withTempDir = withTempDirEffect;

class MissingKeyError extends Schema.TaggedError<
  MissingKeyError,
  { readonly brand: unique symbol }
>()("MissingKeyError", { message: Schema.String }) {}

function writeMinimalPublicRoot(dir: string): void {
  fs.mkdirSync(path.join(dir, "packages"), { recursive: true });
  fs.mkdirSync(path.join(dir, "repos"), { recursive: true });
  fs.mkdirSync(path.join(dir, "skills"), { recursive: true });
  fs.writeFileSync(
    path.join(dir, "setup.toml"),
    [
      "schema = 1",
      "public = true",
      'public_repositories = ["https://github.com/example/demo.git"]',
      "",
      "[[tool_note]]",
      'match = "Read"',
      'note = " (use read_file)"',
      "",
    ].join("\n"),
    "utf8",
  );
  fs.writeFileSync(
    path.join(dir, "repos", "demo-repo.toml"),
    [
      "public = true",
      'url = "https://github.com/example/demo.git"',
      'commit = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"',
      "",
      "[codex]",
      'marketplace = "demo-mp"',
      "",
    ].join("\n"),
    "utf8",
  );
  fs.writeFileSync(
    path.join(dir, "packages", "demo-pkg.toml"),
    [
      "# hand-written comment that renderRoot must preserve",
      "public = true",
      'note = "demo package"',
      'platforms = ["linux"]',
      "",
      "[source]",
      'repo = "demo-repo"',
      "",
      "[codex]",
      'install = [{ via = "demo-mp", enabled = true }]',
      "",
    ].join("\n"),
    "utf8",
  );
}

describe("description loader, validator, and renderer", () => {
  test("loads the real public setup/ directory with zero stale entries", () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const setup = yield* loadSetup({
          publicRoot: PUBLIC_SETUP,
          privateRoot: null,
        });
        expect(Object.keys(setup.packages).length).toBeGreaterThan(0);
        expect(Object.keys(setup.repos).length).toBeGreaterThan(0);
        expect(setup.runtime).not.toBeNull();
        expect(staleEntries(setup).size).toBe(0);

        const winSetup = setupForPlatform(setup, "windows");
        expect(winSetup.runtime).toBeNull();
      }),
    ));

  test("a checkout given as a root is refused with its setup folder, which then loads", () =>
    Effect.runPromise(
      withTempDir("dotfiles-checkout-root-", (dir) =>
        Effect.gen(function* () {
          const [publicRoot, privateRoot] = ["a", "b"].map((name) =>
            path.join(dir, name, "setup"),
          );
          if (publicRoot === undefined || privateRoot === undefined) return;
          writeMinimalPublicRoot(publicRoot);
          fs.mkdirSync(path.join(privateRoot, "skills"), { recursive: true });
          const given = { publicRoot, privateRoot };
          for (const side of ["publicRoot", "privateRoot"] as const) {
            const setup = given[side];
            const refused = yield* Effect.flip(
              loadSetup({ ...given, [side]: path.dirname(setup) }),
            );
            expect(refused.problems).toHaveLength(1);
            expect(refused.message).toEndWith(` · ${STEPS.setupFolder(setup)}`);
          }
          // A root without entries still loads, and so does one that has entries beside a folder named setup.
          fs.mkdirSync(path.join(publicRoot, "setup"));
          const loaded = yield* loadSetup(given);
          expect(Object.keys(loaded.packages)).toEqual(["demo-pkg"]);
        }),
      ),
    ));

  test("a repository plugin can opt out of its catalog namesake without registering that catalog", () =>
    Effect.runPromise(
      withTempDir("dotfiles-catalog-", (pub) =>
        Effect.gen(function* () {
          writeMinimalPublicRoot(pub);
          const file = path.join(pub, "packages", "demo-pkg.toml");
          const original = fs.readFileSync(file, "utf8");
          const load = (via: string, enabled: boolean) => {
            fs.writeFileSync(
              file,
              original.replace(
                'via = "demo-mp", enabled = true',
                `via = "personal", enabled = true }, { via = "${via}", enabled = ${String(enabled)}`,
              ),
            );
            return loadSetup({ publicRoot: pub, privateRoot: null });
          };
          yield* load("openai-curated-remote", false);
          for (const [via, enabled] of [
            ["openai-curated-remote", true],
            ["unknown", false],
          ] as const) {
            const error = yield* load(via, enabled).pipe(Effect.flip);
            expect(error.problems.join(" ")).toContain("does not register");
          }
        }),
      ),
    ));

  test("reads what is retired, and refuses an item that the description still installs", () =>
    Effect.runPromise(
      withTempDir("dotfiles-retired-", (pub) =>
        Effect.gen(function* () {
          writeMinimalPublicRoot(pub);
          const load = (...lines: ReadonlyArray<string>) => {
            fs.writeFileSync(path.join(pub, "retired.toml"), lines.join("\n"));
            return loadSetup({ publicRoot: pub, privateRoot: null });
          };
          const setup = yield* load(
            'note = "why"',
            "[claude]",
            'plugin = ["old@old-mp"]',
            'marketplace = ["old-mp"]',
            "[codex]",
            'plugin = ["old@personal"]',
          );
          expect(setup.retired).toHaveLength(3);
          for (const key of [
            { host: "claude", surface: "plugin", subject: "old@old-mp" },
            { host: "claude", surface: "marketplace", subject: "old-mp" },
            { host: "codex", surface: "plugin", subject: "old@personal" },
          ] as const) {
            expect(setup.retired).toContainEqual(key);
          }
          for (const [line, problem] of [
            ['plugin = ["demo-pkg@demo-mp"]', "still installs it"],
            ['marketplace = ["demo-mp"]', "still installs it"],
            ['plugin = ["demo-pkg"]', "expected NAME@MARKETPLACE"],
            ['plugins = ["old@personal"]', "plugins"],
          ] as const) {
            const { problems } = yield* load("[codex]", line).pipe(Effect.flip);
            expect(problems, line).toHaveLength(1);
            expect(problems[0], line).toContain(problem);
          }
        }),
      ),
    ));

  test("round-trips TOML rendering and preserves comments on unchanged files", () =>
    Effect.runPromise(
      withTempDir("dotfiles-desc-", (dir) =>
        Effect.gen(function* () {
          const pub = path.join(dir, "public-setup");
          writeMinimalPublicRoot(pub);
          const setup = yield* loadSetup({
            publicRoot: pub,
            privateRoot: null,
          });
          const pkg = setup.packages["demo-pkg"];
          expect(pkg).toBeDefined();
          if (pkg !== undefined) {
            expect(renderEntry(pkg)).toContain("public = true");
          }
          expect(renderSetupToml(setup)).toContain("[[tool_note]]");
          expect(renderLock(setup.lock)).toContain("Generated from the setup");

          const files = renderRoot(setup, "public", pub);
          const pkgBytes = files["packages/demo-pkg.toml"];
          expect(pkgBytes).toBeDefined();
          expect(new TextDecoder().decode(pkgBytes)).toContain(
            "# hand-written comment that renderRoot must preserve",
          );
        }),
      ),
    ));

  test("rejects privacy violations, excess keys, and invariant breaks in one pass", () =>
    Effect.runPromise(
      withTempDir("dotfiles-desc-err-", (dir) =>
        Effect.gen(function* () {
          const pub = path.join(dir, "public-setup");
          writeMinimalPublicRoot(pub);
          fs.writeFileSync(
            path.join(pub, "packages", "bad.toml"),
            [
              "public = true",
              'unknown_extra_key = "nope"',
              "",
              "[codex]",
              'install = [{ via = "openai-curated", enabled = true }]',
              "",
            ].join("\n"),
            "utf8",
          );
          const err = yield* loadSetup({
            publicRoot: pub,
            privateRoot: null,
          }).pipe(Effect.flip);
          expect(err).toBeInstanceOf(DescriptionError);
          expect(
            err.problems.some((p) => p.includes("unknown_extra_key")),
          ).toBe(true);

          // Fix excess key and check privacy violation (catalog toggle in public root)
          fs.writeFileSync(
            path.join(pub, "packages", "bad.toml"),
            [
              "public = true",
              "",
              "[codex]",
              'install = [{ via = "openai-curated", enabled = true }]',
              "",
            ].join("\n"),
            "utf8",
          );
          const privErr = yield* loadSetup({
            publicRoot: pub,
            privateRoot: null,
          }).pipe(Effect.flip);
          expect(
            privErr.problems.some((p) =>
              p.includes("catalog and account toggles are private"),
            ),
          ).toBe(true);
        }),
      ),
    ));

  test("rejects private root placed inside public root and public=true in private root", () =>
    Effect.runPromise(
      withTempDir("dotfiles-desc-place-", (dir) =>
        Effect.gen(function* () {
          const pub = path.join(dir, "public-setup");
          writeMinimalPublicRoot(pub);
          const nestedPriv = path.join(pub, "nested-private");
          fs.mkdirSync(nestedPriv, { recursive: true });
          const placeErr = yield* loadSetup({
            publicRoot: pub,
            privateRoot: nestedPriv,
          }).pipe(Effect.flip);
          expect(
            placeErr.problems.some((p) =>
              p.includes("may not sit inside the public root"),
            ),
          ).toBe(true);

          const siblingPriv = path.join(dir, "private-setup");
          fs.mkdirSync(path.join(siblingPriv, "packages"), { recursive: true });
          fs.writeFileSync(
            path.join(siblingPriv, "packages", "leak.toml"),
            ["public = true", ""].join("\n"),
            "utf8",
          );
          const flagErr = yield* loadSetup({
            publicRoot: pub,
            privateRoot: siblingPriv,
          }).pipe(Effect.flip);
          expect(
            flagErr.problems.some((p) =>
              p.includes("must not carry the public key"),
            ),
          ).toBe(true);
        }),
      ),
    ));

  test("compileForbidRegex supports Python-style leading (?i) flags", () => {
    const rx = compileForbidRegex("(?i)hello[-_]world");
    expect(rx.test("HELLO_WORLD")).toBe(true);
    expect(rx.test("goodbye")).toBe(false);
  });

  test("readRuntimePins validates and round-trips codex-runtime.toml", () =>
    Effect.runPromise(
      withTempDir("dotfiles-pin-", (dir) =>
        Effect.sync(() => {
          const pinPath = path.join(dir, "codex-runtime.toml");
          const digestA = `sha256:${"a".repeat(64)}`;
          const digestB = `sha256:${"b".repeat(64)}`;
          const linux: RuntimePin = {
            target: "linux-x64",
            version: "26.1123.11515",
            url: "https://persistent.oaistatic.com/codex-primary-runtime/26.1123.11515/linux.tar.xz",
            archive: digestA,
            archiveBytes: 1024,
            tree: digestB,
            treeBytes: 2048,
            plugins: ["alpha", "beta"],
          };
          const mac: RuntimePin = {
            ...linux,
            target: "darwin-arm64",
            url: "https://persistent.oaistatic.com/codex-primary-runtime/26.1123.11515/mac.tar.xz",
            archive: digestB,
            archiveBytes: 1025,
            tree: digestA,
            treeBytes: 2049,
          };
          const rendered = renderRuntimePins([linux, mac]);
          fs.writeFileSync(pinPath, rendered, "utf8");
          const errors: Array<string> = [];
          expect(readRuntimePins(pinPath, errors)).toEqual([linux, mac]);
          expect(errors).toEqual([]);

          const refused = (text: string): ReadonlyArray<string> => {
            expect(text).not.toBe(rendered);
            fs.writeFileSync(pinPath, text, "utf8");
            const problems: Array<string> = [];
            expect(readRuntimePins(pinPath, problems)).toBeUndefined();
            return problems.map((line) => line.slice(pinPath.length + 1));
          };
          expect(
            refused(rendered.replace('["alpha", "beta"]', '["beta", "alpha"]')),
          ).toEqual(["plugins: expected sorted, distinct plugin names"]);
          for (const target of ["linux-x64", "darwin-arm64"]) {
            const tables = rendered.split(/\n(?=\[)/u);
            expect(
              refused(
                tables
                  .filter((table) => !table.startsWith(`[${target}]`))
                  .join("\n"),
              ),
            ).toEqual([`${target}: missing`]);
          }
          expect(
            refused(rendered.replace("tree_bytes = 2049", "tree_bytes = 0")),
          ).toEqual(["darwin-arm64.tree_bytes: expected a positive size"]);
          expect(
            refused(rendered.replace("11515/mac.tar.xz", "11516/mac.tar.xz")),
          ).toEqual([
            "darwin-arm64.url: expected a .tar.xz under https://persistent.oaistatic.com/codex-primary-runtime/26.1123.11515/",
          ]);
          expect(refused(`${rendered}version = "26.1"\n`)).toEqual([
            "darwin-arm64.version: unknown key",
          ]);
          expect(refused(`${rendered}\n[win32-x64]\n`)).toEqual([
            "win32-x64: unknown key",
          ]);

          // Committed setup/codex-runtime.toml round-trips byte-for-byte
          const committedPath = path.join(PUBLIC_SETUP, "codex-runtime.toml");
          const committedErrors: Array<string> = [];
          const [first, ...others] =
            readRuntimePins(committedPath, committedErrors) ?? [];
          expect(committedErrors).toEqual([]);
          expect(first).toBeDefined();
          if (first !== undefined) {
            expect(renderRuntimePins([first, ...others])).toBe(
              fs.readFileSync(committedPath, "utf8").replaceAll("\r\n", "\n"),
            );
          }
        }),
      ),
    ));

  test("a plugin that the pinned runtime lacks is refused on each platform that its package names", () =>
    Effect.runPromise(
      withTempDir("dotfiles-runtime-plugin-", (dir) =>
        Effect.gen(function* () {
          const publicRoot = path.join(dir, "public");
          const privateRoot = path.join(dir, "private");
          writeMinimalPublicRoot(publicRoot);
          fs.copyFileSync(
            path.join(PUBLIC_SETUP, "codex-runtime.toml"),
            path.join(publicRoot, "codex-runtime.toml"),
          );
          fs.mkdirSync(path.join(privateRoot, "packages"), { recursive: true });
          const refusedOn = Effect.fnUntraced(function* (platforms: string) {
            fs.writeFileSync(
              path.join(privateRoot, "packages", "no-such-plugin.toml"),
              `${platforms}\n[codex]\ninstall = [{ via = "openai-primary-runtime", enabled = true }]\n`,
              "utf8",
            );
            const { problems } = yield* loadSetup({
              publicRoot,
              privateRoot,
            }).pipe(
              Effect.as({ problems: [] }),
              Effect.catchTag("DescriptionError", Effect.succeed),
            );
            return problems.map(
              (line) =>
                /the pinned (\w+) runtime \S+ offers no no-such-plugin;/u.exec(
                  line,
                )?.[1] ?? line,
            );
          });
          expect(yield* refusedOn("")).toEqual(["linux", "macos"]);
          expect(yield* refusedOn('platforms = ["macos"]')).toEqual(["macos"]);
          expect(yield* refusedOn('platforms = ["windows"]')).toEqual([]);
        }),
      ),
    ));

  test("a plugin of the pinned runtime is wanted at the runtime's version on Linux and macOS", () =>
    Effect.runPromise(
      withTempDir("dotfiles-runtime-version-", (dir) =>
        Effect.gen(function* () {
          const publicRoot = path.join(dir, "public");
          const privateRoot = path.join(dir, "private");
          writeMinimalPublicRoot(publicRoot);
          const pinFile = path.join(publicRoot, "codex-runtime.toml");
          fs.copyFileSync(
            path.join(PUBLIC_SETUP, "codex-runtime.toml"),
            pinFile,
          );
          fs.mkdirSync(path.join(privateRoot, "packages"), { recursive: true });
          fs.writeFileSync(
            path.join(privateRoot, "packages", "documents.toml"),
            '[codex]\ninstall = [{ via = "openai-primary-runtime", enabled = true }]\n',
            "utf8",
          );
          const setup = yield* loadSetup({ publicRoot, privateRoot });
          const version = /^version = "(.+)"$/mu.exec(
            fs.readFileSync(pinFile, "utf8"),
          )?.[1];
          for (const platform of ["linux", "macos"] as const) {
            const wanted = [
              ...projectCodex(setupForPlatform(setup, platform)).values(),
            ].find(
              ({ key }) => key.subject === "documents@openai-primary-runtime",
            );
            expect(wanted?.value).toMatchObject({
              pin: Pin.Released({ version: version ?? "" }),
            });
          }
        }),
      ),
    ));

  test("checkPlacement resolves symlinked git worktrees and rejects nested repos", () =>
    Effect.runPromise(
      withTempDir("dotfiles-git-place-", (dir) =>
        Effect.gen(function* () {
          const realBase = path.join(dir, "real");
          const pubRepo = path.join(realBase, "pub");
          const privRepo = path.join(realBase, "priv");
          const pubSetup = path.join(pubRepo, "setup");
          const privSetup = path.join(privRepo, "setup");
          fs.mkdirSync(pubSetup, { recursive: true });
          fs.mkdirSync(privSetup, { recursive: true });
          writeMinimalPublicRoot(pubSetup);

          for (const repoDir of [pubRepo, privRepo]) {
            const init = Bun.spawnSync(["git", "init", "-q"], {
              cwd: repoDir,
              stdout: "pipe",
              stderr: "pipe",
            });
            expect(init.exitCode).toBe(0);
          }

          const linkBase = path.join(dir, "link");
          fs.symlinkSync(
            realBase,
            linkBase,
            process.platform === "win32" ? "junction" : "dir",
          );

          const setup = yield* loadSetup({
            publicRoot: path.join(linkBase, "pub", "setup"),
            privateRoot: path.join(linkBase, "priv", "setup"),
          });
          expect(Object.keys(setup.packages)).toContain("demo-pkg");

          // A private setup inside the public git worktree is rejected even through a symlink
          const nestedPriv = path.join(linkBase, "pub", "nested-private");
          fs.mkdirSync(nestedPriv, { recursive: true });
          const nestedErr = yield* loadSetup({
            publicRoot: path.join(linkBase, "pub", "setup"),
            privateRoot: nestedPriv,
          }).pipe(Effect.flip);
          expect(
            nestedErr.problems.some((p) =>
              p.includes("may not sit inside the public root"),
            ),
          ).toBe(true);
        }),
      ),
    ));

  test("a shared [[windows_replace]] beside an aligned Claude install is refused, because the aligned build is the same on every platform", () =>
    Effect.runPromise(
      withTempDir("dotfiles-aligned-windows-", (dir) =>
        Effect.gen(function* () {
          const pubSetup = path.join(dir, "setup");
          fs.mkdirSync(pubSetup, { recursive: true });
          writeMinimalPublicRoot(pubSetup);
          fs.writeFileSync(
            path.join(pubSetup, "repos", "demo.toml"),
            [
              "public = true",
              'url = "https://github.com/example/demo.git"',
              'commit = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"',
            ].join("\n"),
            "utf8",
          );
          fs.writeFileSync(
            path.join(pubSetup, "packages", "aligned-pkg.toml"),
            [
              "public = true",
              "",
              "[source]",
              'repo = "demo"',
              'path = "plugin"',
              "",
              "[codex]",
              'install = [{ via = "personal", enabled = true }]',
              "",
              "[claude]",
              'install = [{ via = "codex-aligned", enabled = true }]',
              "",
              "[[windows_replace]]",
              'path = "scripts/run.sh"',
              'find = "curl"',
              'replace = "blocked"',
            ].join("\n"),
            "utf8",
          );
          const refused = yield* loadSetup({
            publicRoot: pubSetup,
            privateRoot: null,
          }).pipe(Effect.flip);
          expect(refused.message).toContain(
            "claude.install[0]: Windows patches require a native marketplace install",
          );
        }),
      ),
    ));

  test("top-level [[replace]] and [[windows_replace]] expand to codex and native claude installs, skip aligned claude, and fail without hosts", () =>
    Effect.runPromise(
      withTempDir("dotfiles-shared-replace-", (dir) =>
        Effect.gen(function* () {
          const pubSetup = path.join(dir, "setup");
          fs.mkdirSync(pubSetup, { recursive: true });
          writeMinimalPublicRoot(pubSetup);

          fs.writeFileSync(
            path.join(pubSetup, "repos", "demo.toml"),
            [
              "public = true",
              'url = "https://github.com/example/demo.git"',
              'commit = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"',
              "",
              "[codex]",
              'marketplace = "demo"',
              "",
              "[claude]",
              'marketplace = "demo"',
            ].join("\n"),
            "utf8",
          );

          fs.writeFileSync(
            path.join(pubSetup, "packages", "dual-native.toml"),
            [
              "public = true",
              "",
              "[source]",
              'repo = "demo"',
              'path = "plugin"',
              "",
              "[codex]",
              'install = [{ via = "personal", enabled = true }]',
              "",
              "[claude]",
              'install = [{ via = "demo", enabled = true }]',
              "",
              "[[windows_replace]]",
              'path = "scripts/run.sh"',
              'find = "curl"',
              'replace = "blocked"',
              "",
              "[[replace]]",
              'path = "skills/demo/SKILL.md"',
              'find = "old"',
              'replace = "new"',
              "",
              "[[codex.replace]]",
              'path = "skills/demo/SKILL.md"',
              'find = "extra"',
              'replace = "codex-extra"',
              "",
              "[[claude.replace]]",
              'path = "skills/demo/SKILL.md"',
              'find = "extra"',
              'replace = "codex-extra"',
            ].join("\n"),
            "utf8",
          );

          fs.writeFileSync(
            path.join(pubSetup, "packages", "aligned-pkg.toml"),
            [
              "public = true",
              "",
              "[source]",
              'repo = "demo"',
              'path = "plugin"',
              "",
              "[codex]",
              'install = [{ via = "personal", enabled = true }]',
              "",
              "[claude]",
              'install = [{ via = "codex-aligned", enabled = true }]',
              "",
              "[[replace]]",
              'path = "skills/demo/SKILL.md"',
              'find = "a"',
              'replace = "b"',
            ].join("\n"),
            "utf8",
          );

          const setup = yield* loadSetup({
            publicRoot: pubSetup,
            privateRoot: null,
          });
          const dual = setup.packages["dual-native"];
          expect(dual?.codex?.windowsReplace).toHaveLength(1);
          expect(dual?.claude?.windowsReplace).toHaveLength(1);
          expect(dual?.codex?.replace.map((r) => r.find)).toEqual([
            "old",
            "extra",
          ]);
          expect(dual?.claude?.replace.map((r) => r.find)).toEqual([
            "old",
            "extra",
          ]);

          const aligned = setup.packages["aligned-pkg"];
          expect(aligned?.codex?.replace.map((r) => r.find)).toEqual(["a"]);
          expect(aligned?.claude?.replace).toEqual([]);

          fs.writeFileSync(
            path.join(pubSetup, "packages", "mixed-claude-pkg.toml"),
            [
              "public = true",
              "",
              "[source]",
              'repo = "demo"',
              'path = "plugin"',
              "",
              "[codex]",
              'install = [{ via = "personal", enabled = true }]',
              "",
              "[claude]",
              'install = [{ via = "demo", enabled = false }, { via = "codex-aligned", enabled = true }]',
              "",
              "[[replace]]",
              'path = "skills/demo/SKILL.md"',
              'find = "a"',
              'replace = "b"',
            ].join("\n"),
            "utf8",
          );
          const setupMixed = yield* loadSetup({
            publicRoot: pubSetup,
            privateRoot: null,
          });
          const mixed = setupMixed.packages["mixed-claude-pkg"];
          expect(mixed?.codex?.replace.map((r) => r.find)).toEqual(["a"]);
          expect(mixed?.claude?.replace).toEqual([]);

          fs.writeFileSync(
            path.join(pubSetup, "packages", "hostless.toml"),
            [
              "public = true",
              "",
              "[[replace]]",
              'path = "skills/demo/SKILL.md"',
              'find = "a"',
              'replace = "b"',
            ].join("\n"),
            "utf8",
          );
          const err = yield* loadSetup({
            publicRoot: pubSetup,
            privateRoot: null,
          }).pipe(Effect.flip);
          expect(
            err.problems.some((p) =>
              p.includes("requires [codex] or [claude]"),
            ),
          ).toBe(true);
        }),
      ),
    ));

  test("base-relative replacement check requires reviewed reasons for added or changed edits", () =>
    Effect.runPromise(
      withTempDir("dotfiles-repl-exc-", (tmp) =>
        Effect.gen(function* () {
          const baseRoot = path.join(tmp, "base", "setup");
          const currentRoot = path.join(tmp, "current", "setup");
          writeMinimalPublicRoot(baseRoot);
          writeMinimalPublicRoot(currentRoot);

          const writePkg = (
            root: string,
            extraLines: ReadonlyArray<string>,
          ): void => {
            fs.writeFileSync(
              path.join(root, "packages", "demo-pkg.toml"),
              [
                "public = true",
                'note = "demo package"',
                'platforms = ["linux", "windows"]',
                "",
                "[source]",
                'repo = "demo-repo"',
                "",
                "[codex]",
                'install = [{ via = "demo-mp", enabled = true }]',
                ...extraLines,
                "",
              ].join("\n"),
              "utf8",
            );
          };

          // Base has one existing replacement.
          writePkg(baseRoot, [
            "",
            "[[codex.replace]]",
            'path = "skills/demo/SKILL.md"',
            'find = "old wording"',
            'replace = "new wording"',
          ]);
          const baseSetup = yield* loadSetup({
            publicRoot: baseRoot,
            privateRoot: null,
          });

          // 1. Added edit (including windows_replace) fails without an exception.
          writePkg(currentRoot, [
            "",
            "[[codex.replace]]",
            'path = "skills/demo/SKILL.md"',
            'find = "old wording"',
            'replace = "new wording"',
            "",
            "[[codex.windows_replace]]",
            'path = "skills/demo/SKILL.md"',
            'find = "win old"',
            'replace = "win new"',
          ]);
          const addedSetup = yield* loadSetup({
            publicRoot: currentRoot,
            privateRoot: null,
          });
          const addedErrors = checkReplacementExceptions(
            addedSetup,
            baseSetup,
            {},
          );
          expect(addedErrors.length).toBe(1);
          expect(addedErrors[0]).toContain(REPLACEMENT_EXCEPTION_MESSAGE);
          expect(addedErrors[0]).toContain("codex.windows_replace");

          // 2. Approved exception keyed to the new replacement passes; blank reason fails.
          const addedKeys = [
            ...collectReplacementIdentities(addedSetup).keys(),
          ].filter((k) => !collectReplacementIdentities(baseSetup).has(k));
          expect(addedKeys.length).toBe(1);
          const addedKey = addedKeys[0];
          if (addedKey === undefined) {
            return yield* new MissingKeyError({
              message: "expected one added replacement key",
            });
          }
          expect(
            checkReplacementExceptions(addedSetup, baseSetup, {
              [addedKey]: { reason: "Windows wrapper requires batch quoting" },
            }),
          ).toEqual([]);
          expect(
            checkReplacementExceptions(addedSetup, baseSetup, {
              [addedKey]: { reason: "   " },
            }).length,
          ).toBe(1);

          // 3. Different edit with an unchanged total count fails without an exception.
          writePkg(currentRoot, [
            "",
            "[[codex.replace]]",
            'path = "skills/demo/SKILL.md"',
            'find = "old wording"',
            'replace = "different wording"',
          ]);
          const substitutedSetup = yield* loadSetup({
            publicRoot: currentRoot,
            privateRoot: null,
          });
          expect(collectReplacementIdentities(substitutedSetup).size).toBe(
            collectReplacementIdentities(baseSetup).size,
          );
          const substitutedErrors = checkReplacementExceptions(
            substitutedSetup,
            baseSetup,
            {},
          );
          expect(substitutedErrors.length).toBe(1);
          expect(substitutedErrors[0]).toContain(REPLACEMENT_EXCEPTION_MESSAGE);

          // 4. Removed patch passes without requiring an exception.
          writePkg(currentRoot, []);
          const removedSetup = yield* loadSetup({
            publicRoot: currentRoot,
            privateRoot: null,
          });
          expect(
            checkReplacementExceptions(removedSetup, baseSetup, {}),
          ).toEqual([]);

          // 5. Repository exception fixture loads cleanly and malformed files fail closed.
          const repoExceptions = loadOverlayExceptions(
            path.join(REPO_ROOT, "tests", "overlay-exceptions.json"),
          );
          expect(typeof repoExceptions).toBe("object");

          const badSchemaPath = path.join(tmp, "bad-exceptions.json");
          fs.writeFileSync(
            badSchemaPath,
            JSON.stringify({ schema: 2, exceptions: {} }),
            "utf8",
          );
          expect(() => loadOverlayExceptions(badSchemaPath)).toThrow(
            "invalid overlay exceptions file",
          );
        }),
      ),
    ));

  test("scripts/check-overlays.ts enforces base-relative replacement exceptions end to end", () =>
    Effect.runPromise(
      withTempDir("dotfiles-check-overlays-", (tmp) =>
        Effect.gen(function* () {
          const gitEnv = isolatedGitEnv();
          const git = (args: ReadonlyArray<string>): void => {
            const res = Bun.spawnSync(["git", "-C", tmp, ...args], {
              env: gitEnv,
              stdout: "pipe",
              stderr: "pipe",
            });
            if (res.exitCode !== 0) {
              throw new Error(
                `git ${args.join(" ")} failed: ${res.stderr.toString()}`,
              );
            }
          };

          const setupDir = path.join(tmp, "setup");
          const excPath = path.join(tmp, "tests", "overlay-exceptions.json");
          writeMinimalPublicRoot(setupDir);
          fs.mkdirSync(path.dirname(excPath), { recursive: true });
          fs.writeFileSync(
            excPath,
            `${JSON.stringify({ schema: 1, exceptions: {} }, null, 2)}\n`,
            "utf8",
          );

          const pkgPath = path.join(setupDir, "packages", "demo-pkg.toml");
          const basePkg = [
            "public = true",
            'note = "demo package"',
            'platforms = ["linux", "windows"]',
            "",
            "[source]",
            'repo = "demo-repo"',
            "",
            "[codex]",
            'install = [{ via = "demo-mp", enabled = true }]',
            "",
          ].join("\n");
          fs.writeFileSync(pkgPath, basePkg, "utf8");

          git(["init", "-q", "-b", "main"]);
          git(["config", "user.name", "Test"]);
          git(["config", "user.email", "test@example.invalid"]);
          git(["add", "-A"]);
          git(["commit", "-qm", "Base setup"]);
          git(["checkout", "-qb", "feature"]);

          // Add an unapproved [[codex.replace]] on the feature branch.
          fs.writeFileSync(
            pkgPath,
            `${basePkg}\n[[codex.replace]]\npath = "skills/demo/SKILL.md"\nfind = "upstream text"\nreplace = "custom text"\n`,
            "utf8",
          );
          git(["add", "-A"]);
          git(["commit", "-qm", "Add unapproved replacement"]);

          const scriptPath = path.join(
            REPO_ROOT,
            "scripts",
            "check-overlays.ts",
          );
          const runGate = (extraArgs: ReadonlyArray<string> = []) =>
            Bun.spawnSync(
              [
                process.execPath,
                "--no-env-file",
                scriptPath,
                "--repo",
                tmp,
                "--base",
                "main",
                ...extraArgs,
              ],
              { cwd: REPO_ROOT, stdout: "pipe", stderr: "pipe" },
            );

          // Unapproved replacement must fail with exit 1 and the exact guidance message.
          const unapproved = runGate();
          expect(unapproved.exitCode).toBe(1);
          expect(unapproved.stderr.toString()).toContain(
            REPLACEMENT_EXCEPTION_MESSAGE,
          );
          expect(unapproved.stderr.toString()).toContain("demo-pkg");

          // Adding the reviewed exception key to tests/overlay-exceptions.json allows it.
          const currentSetup = yield* loadSetup({
            publicRoot: setupDir,
            privateRoot: null,
          });
          const keys = [...collectReplacementIdentities(currentSetup).keys()];
          expect(keys.length).toBe(1);
          const key = keys[0];
          if (key === undefined) {
            return yield* new MissingKeyError({
              message: "expected one replacement key",
            });
          }
          fs.writeFileSync(
            excPath,
            `${JSON.stringify({ schema: 1, exceptions: { [key]: { reason: "Upstream PR pending" } } }, null, 2)}\n`,
            "utf8",
          );
          const approved = runGate();
          expect(approved.exitCode, approved.stderr.toString()).toBe(0);

          // Unresolvable explicit --base must fail closed with exit 2.
          const badBase = Bun.spawnSync(
            [
              process.execPath,
              "--no-env-file",
              scriptPath,
              "--repo",
              tmp,
              "--base",
              "nonexistent-ref-xyz",
            ],
            { cwd: REPO_ROOT, stdout: "pipe", stderr: "pipe" },
          );
          expect(badBase.exitCode).toBe(2);
        }),
      ),
    ));
});
