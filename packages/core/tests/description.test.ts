import { describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { Effect } from "effect";
import {
  DescriptionError,
  compileForbidRegex,
  loadSetup,
  readRuntimePin,
  renderEntry,
  renderLock,
  renderRoot,
  renderRuntimePin,
  renderSetupToml,
  setupForPlatform,
  staleEntries,
} from "../src/index.ts";

const REPO_ROOT = path.resolve(import.meta.dir, "../../..");
const PUBLIC_SETUP = path.join(REPO_ROOT, "setup");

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

  test("readRuntimePin validates and round-trips codex-runtime.toml", () =>
    Effect.runPromise(
      withTempDir("dotfiles-pin-", (dir) =>
        Effect.sync(() => {
          const pinPath = path.join(dir, "codex-runtime.toml");
          const digestA = `sha256:${"a".repeat(64)}`;
          const digestB = `sha256:${"b".repeat(64)}`;
          const rendered = renderRuntimePin({
            version: "26.1123.11515",
            url: "https://persistent.oaistatic.com/codex-primary-runtime/26.1123.11515/bundle.tar.xz",
            archive: digestA,
            archiveBytes: 1024,
            tree: digestB,
            treeBytes: 2048,
            plugins: ["alpha", "beta"],
            platform: "linux",
          });
          fs.writeFileSync(pinPath, rendered, "utf8");
          const errors: Array<string> = [];
          const parsed = readRuntimePin(pinPath, errors);
          expect(errors).toEqual([]);
          expect(parsed?.version).toBe("26.1123.11515");
          expect(parsed?.plugins).toEqual(["alpha", "beta"]);

          // Reject unsorted plugins
          fs.writeFileSync(
            pinPath,
            rendered.replace('["alpha","beta"]', '["beta","alpha"]'),
            "utf8",
          );
          const badErrors: Array<string> = [];
          expect(readRuntimePin(pinPath, badErrors)).toBeUndefined();
          expect(
            badErrors.some((e) => e.includes("sorted, distinct plugin names")),
          ).toBe(true);
        }),
      ),
    ));
});
