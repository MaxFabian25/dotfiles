import { describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { CommandRunner } from "@dotfiles/platform";
import { makeTempDir, removeTempDir } from "@dotfiles/platform/testing";
import { Effect, Result } from "effect";
import { gitIn, repository } from "./pull-fixtures.ts";
import { computePrivateDisplayNames, scanLeaks } from "../src/leaks.ts";

/** A public checkout that names each private package on a line of its own, or holds the given text instead, and the
 * private checkout that describes them. */
function namedPackages(text?: string) {
  const dir = makeTempDir("dotfiles-leaks-names-");
  const pub = repository(dir, "public");
  const priv = repository(dir, "private");
  const put = (file: string, text: string) => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, text);
  };
  put(
    path.join(priv, "config/privacy/public-denylist.txt"),
    "KnownDenylistToken\n",
  );
  const packages = {
    "Their Public Kit": '[source]\nrepository = "https://github.com/them/kit"',
    "Their Hidden Kit":
      '[source]\nrepository = "https://github.com/them/hidden"',
    "Users Open Kit":
      '[source]\nrepository = "https://github.com/Somebody/kit"',
    "Local Folder Kit": '[source]\nlocal = "packages/kit"',
    "Kit Without Source": "",
    "Kit From Elsewhere":
      '[source]\nrepository = "https://example.com/them/kit"',
    "Kit Of Two Places":
      '[source.origins.a]\nrepository = "https://github.com/them/kit"\n[source.origins.b]\nrepository = "https://example.com/them/kit"',
  };
  for (const [at, [name, source]] of Object.entries(packages).entries()) {
    put(
      path.join(priv, `setup/packages/kit-${String(at)}.toml`),
      `display_name = "${name}"\n${source}\n`,
    );
  }
  put(
    path.join(pub, "names.md"),
    `${text ?? Object.keys(packages).join("\n")}\n`,
  );
  gitIn(pub, "add", "-A");
  gitIn(pub, "commit", "-qm", "names");
  const asked: Array<string> = [];
  /** The lines of names.md that a scan reports. */
  const scan = async () => {
    const hits = await Effect.runPromise(
      scanLeaks({
        publicRoot: pub,
        privateRoot: priv,
        isPublicRepository: (url) =>
          Effect.sync(() => {
            asked.push(url);
            return !url.includes("hidden");
          }),
      }).pipe(Effect.provide(CommandRunner.layer)),
    );
    return hits.flatMap((hit) => /^names\.md:(\d+)$/u.exec(hit)?.[1] ?? []);
  };
  return { dir, pub, priv, put, asked, scan };
}

// Issue 2114 of the private repository approves this narrowing of the check: the name of somebody else's public project
// says nothing private.
describe("a display name whose package comes from somebody else's public repository", () => {
  test("passes, and each other private name is still reported", async () => {
    const { dir, priv, put, asked, scan } = namedPackages();
    try {
      gitIn(priv, "remote", "add", "origin", "https://github.com/somebody/x");
      expect(await scan()).toEqual(["2", "3", "4", "5", "6", "7"]);
      // The user's own repositories are not even asked about.
      expect(asked.sort()).toEqual([
        "https://github.com/them/hidden.git",
        "https://github.com/them/kit.git",
      ]);
      // One more package of this name, from a folder of the user's own.
      put(
        path.join(priv, "setup/packages/own.toml"),
        'display_name = "their public kit"\n[source]\nlocal = "packages/own"\n',
      );
      expect(await scan()).toContain("1");
    } finally {
      removeTempDir(dir);
    }
  });

  test("asks GitHub nothing when the public checkout names none", async () => {
    const { dir, priv, asked, scan } = namedPackages("nothing private");
    try {
      gitIn(priv, "remote", "add", "origin", "https://github.com/somebody/x");
      expect(await scan()).toEqual([]);
      expect(asked).toEqual([]);
    } finally {
      removeTempDir(dir);
    }
  });

  test("is reported while nothing tells whose the private checkout is", async () => {
    const { dir, asked, scan } = namedPackages();
    try {
      expect(await scan()).toEqual(["1", "2", "3", "4", "5", "6", "7"]);
      expect(asked).toEqual([]);
    } finally {
      removeTempDir(dir);
    }
  });
});

test("a folder inside a checkout is refused on either side, and the checkout is named", async () => {
  const { dir, pub, priv } = namedPackages();
  try {
    for (const side of ["publicRoot", "privateRoot"] as const) {
      const whole = { publicRoot: pub, privateRoot: priv };
      const inner = path.join(whole[side], "setup", "packages");
      fs.mkdirSync(inner, { recursive: true });
      const done = await Effect.runPromise(
        Effect.result(scanLeaks({ ...whole, [side]: inner })).pipe(
          Effect.provide(CommandRunner.layer),
        ),
      );
      expect(Result.isFailure(done) && done.failure.message).toBe(
        `${inner} is a folder inside a checkout, and this check needs the whole one · name ${whole[side]} instead`,
      );
    }
  } finally {
    removeTempDir(dir);
  }
});

describe("scanLeaks", () => {
  test("detects working-tree, unpublished-commit, and PR message leaks without printing the secret", () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const dir = makeTempDir("dotfiles-leaks-");
        const pub = path.join(dir, "public");
        const priv = path.join(dir, "private");
        const msg = path.join(dir, "pr.md");
        fs.mkdirSync(pub, { recursive: true });
        fs.mkdirSync(path.join(priv, "config", "privacy"), { recursive: true });
        fs.writeFileSync(
          path.join(priv, "config", "privacy", "public-denylist.txt"),
          "# comment\nSuperSecretToken # inline comment\n",
          "utf8",
        );

        const runner = yield* CommandRunner;
        try {
          yield* runner.run({ cmd: ["git", "init", "-q", pub] });
          yield* runner.run({
            cmd: ["git", "-C", pub, "config", "user.email", "test@example.com"],
          });
          yield* runner.run({
            cmd: ["git", "-C", pub, "config", "user.name", "Test"],
          });
          fs.writeFileSync(
            path.join(pub, "clean.txt"),
            "hello world\n",
            "utf8",
          );
          yield* runner.run({ cmd: ["git", "-C", pub, "add", "clean.txt"] });
          yield* runner.run({
            cmd: ["git", "-C", pub, "commit", "-q", "-m", "init"],
          });

          const cleanHits = yield* scanLeaks({
            publicRoot: pub,
            privateRoot: priv,
          });
          expect(cleanHits).toEqual([]);

          fs.writeFileSync(
            path.join(pub, "leaked.txt"),
            "contains supersecrettoken here\n",
            "utf8",
          );
          fs.writeFileSync(msg, "PR mentions SUPERSECRETTOKEN\n", "utf8");

          const dirtyHits = yield* scanLeaks({
            publicRoot: pub,
            privateRoot: priv,
            messageFile: msg,
          });
          expect(dirtyHits).toContain("leaked.txt:1");
          expect(dirtyHits).toContain("the public commit message");
          expect(dirtyHits.join("\n").toLowerCase()).not.toContain(
            "supersecrettoken",
          );
        } finally {
          removeTempDir(dir);
        }
      }).pipe(Effect.provide(CommandRunner.layer)),
    ));

  test("fails closed with LeakScanError when denylist is missing", () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const dir = makeTempDir("dotfiles-leaks-m-");
        try {
          const res = yield* Effect.result(
            scanLeaks({ publicRoot: dir, privateRoot: dir }),
          );
          expect(Result.isFailure(res)).toBe(true);
          if (Result.isFailure(res)) {
            expect(res.failure._tag).toBe("LeakScanError");
          }
        } finally {
          removeTempDir(dir);
        }
      }).pipe(Effect.provide(CommandRunner.layer)),
    ));

  test("fails closed with LeakScanError when git grep on commits exits 128", () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const dir = makeTempDir("dotfiles-leaks-e-");
        fs.mkdirSync(path.join(dir, "config", "privacy"), { recursive: true });
        fs.writeFileSync(
          path.join(dir, "config", "privacy", "public-denylist.txt"),
          "secret-token\n",
          "utf8",
        );
        try {
          const res = yield* Effect.result(
            scanLeaks({ publicRoot: dir, privateRoot: dir }),
          );
          expect(Result.isFailure(res)).toBe(true);
          if (Result.isFailure(res)) {
            expect(res.failure._tag).toBe("LeakScanError");
            expect(res.failure.message).toContain("git grep on commits failed");
          }
        } finally {
          removeTempDir(dir);
        }
      }).pipe(
        Effect.provideService(
          CommandRunner,
          CommandRunner.of({
            run: ({ cmd }) => {
              if (cmd.includes("rev-parse")) {
                return Effect.succeed({
                  exitCode: 0,
                  stdout: "abcdef1234567890\n",
                  stderr: "",
                });
              }
              if (cmd.includes("rev-list")) {
                return Effect.succeed({
                  exitCode: 0,
                  stdout: "abcdef1234567890\n",
                  stderr: "",
                });
              }
              if (cmd.includes("grep") && cmd.includes("abcdef1234567890")) {
                return Effect.succeed({
                  exitCode: 128,
                  stdout: "",
                  stderr: "fatal: bad object",
                });
              }
              return Effect.succeed({ exitCode: 1, stdout: "", stderr: "" });
            },
          }),
        ),
      ),
    ));

  test("flags private-only distinctive display names while allowing shared and common names and retaining all denylist detections", () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const dir = makeTempDir("dotfiles-leaks-dn-");
        const pub = path.join(dir, "public");
        const priv = path.join(dir, "private");
        fs.mkdirSync(path.join(pub, "setup", "packages"), { recursive: true });
        fs.mkdirSync(path.join(priv, "setup", "packages"), { recursive: true });
        fs.mkdirSync(path.join(priv, "config", "privacy"), { recursive: true });

        fs.writeFileSync(
          path.join(priv, "config", "privacy", "public-denylist.txt"),
          "KnownDenylistToken\n",
          "utf8",
        );
        // Shared display name present in both public and private setups.
        fs.writeFileSync(
          path.join(pub, "setup", "packages", "shared.toml"),
          'public = true\ndisplay_name = "Shared Demo Suite"\n',
          "utf8",
        );
        fs.writeFileSync(
          path.join(priv, "setup", "packages", "shared.toml"),
          'public = false\ndisplay_name = "Shared Demo Suite"\n',
          "utf8",
        );
        // Private-only distinctive display name + short/common display names.
        fs.writeFileSync(
          path.join(priv, "setup", "packages", "internal.toml"),
          'public = false\ndisplay_name = "Northwind Internal Portal"\n',
          "utf8",
        );
        fs.writeFileSync(
          path.join(priv, "setup", "packages", "common.toml"),
          'public = false\ndisplay_name = "Personal"\n',
          "utf8",
        );
        fs.writeFileSync(
          path.join(priv, "setup", "packages", "short.toml"),
          'public = false\ndisplay_name = "Tools"\n',
          "utf8",
        );

        const runner = yield* CommandRunner;
        try {
          expect(computePrivateDisplayNames(pub, priv)).toEqual([
            "Northwind Internal Portal",
          ]);

          yield* runner.run({ cmd: ["git", "init", "-q", pub] });
          yield* runner.run({
            cmd: ["git", "-C", pub, "config", "user.email", "test@example.com"],
          });
          yield* runner.run({
            cmd: ["git", "-C", pub, "config", "user.name", "Test"],
          });
          fs.writeFileSync(
            path.join(pub, "fixture.txt"),
            [
              "Shared Demo Suite is public",
              "Personal Tools are common words",
              "KnownDenylistToken on line 3",
              "Northwind Internal Portal leaked on line 4",
            ].join("\n") + "\n",
            "utf8",
          );
          yield* runner.run({ cmd: ["git", "-C", pub, "add", "fixture.txt"] });
          yield* runner.run({
            cmd: ["git", "-C", pub, "commit", "-q", "-m", "fixture"],
          });

          // Side-by-side comparison: old denylist-only check vs new extended check.
          const oldHits = yield* scanLeaks({
            publicRoot: pub,
            privateRoot: priv,
            includePrivateDisplayNames: false,
          });
          const newHits = yield* scanLeaks({
            publicRoot: pub,
            privateRoot: priv,
            includePrivateDisplayNames: true,
          });

          // Every prior detection is retained.
          for (const hit of oldHits) {
            expect(newHits).toContain(hit);
          }
          expect(oldHits).toContain("fixture.txt:3");
          expect(oldHits).not.toContain("fixture.txt:4");

          // New check catches private-only display name (line 4), ignores shared (line 1) and common/short (line 2).
          expect(newHits).toContain("fixture.txt:3");
          expect(newHits).toContain("fixture.txt:4");
          expect(newHits).not.toContain("fixture.txt:1");
          expect(newHits).not.toContain("fixture.txt:2");

          // Generic report omits matched text.
          const joined = newHits.join("\n").toLowerCase();
          expect(joined).not.toContain("northwind");
          expect(joined).not.toContain("knowndenylisttoken");
        } finally {
          removeTempDir(dir);
        }
      }).pipe(Effect.provide(CommandRunner.layer)),
    ));
});
