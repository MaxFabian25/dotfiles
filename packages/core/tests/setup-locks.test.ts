import { describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { makeTempDir, removeTempDir } from "@dotfiles/platform/testing";
import { stringifyCanonicalJson } from "../src/host-state.ts";
import { Effect } from "effect";
import {
  EntrySource,
  computeIntent,
  loadSetup,
  staleEntries,
} from "../src/index.ts";
import type { LooseSkill } from "../src/index.ts";
import { asRecord } from "./apply-fixtures.ts";

const REPO_ROOT = path.resolve(import.meta.dir, "../../..");
const PUBLIC_SETUP = path.join(REPO_ROOT, "setup");

describe("RFC 8785 lock input", () => {
  test("serializes the RFC's primitive vector without losing Unicode or changing escape spelling", () => {
    const input: unknown = JSON.parse(
      '{"numbers":[333333333.33333329,1E30,4.50,2e-3,1e-27],"string":"\\u20ac$\\u000F\\u000aA\'\\u0042\\u0022\\u005c\\\\\\"\\/","literals":[null,true,false]}',
    );
    expect(stringifyCanonicalJson(input)).toBe(
      '{"literals":[null,true,false],"numbers":[333333333.3333333,1e+30,4.5,0.002,1e-27],"string":"€$\\u000f\\nA\'B\\"\\\\\\\\\\"/"}',
    );
  });

  test("sorts unescaped keys by UTF-16 and leaves array order and Unicode normalization alone", () => {
    expect(
      stringifyCanonicalJson([
        {
          "\uFB33": 7,
          "😀": 6,
          "€": 5,
          ö: 4,
          "\u0080": 3,
          "1": 2,
          "\r": 1,
        },
        { "2": "é", "10": "e\u0301" },
      ]),
    ).toBe(
      '[{"\\r":1,"1":2,"\u0080":3,"ö":4,"€":5,"😀":6,"\uFB33":7},{"10":"e\u0301","2":"é"}]',
    );
  });

  test("formats Appendix B double-precision boundaries", () => {
    const view = new DataView(new ArrayBuffer(8));
    for (const [bits, expected] of [
      [0x8000000000000000n, "0"],
      [0x0000000000000001n, "5e-324"],
      [0x7fefffffffffffffn, "1.7976931348623157e+308"],
      [0x4430000000000000n, "295147905179352830000"],
      [0x44b52d02c7e14af5n, "9.999999999999997e+22"],
      [0x44b52d02c7e14af6n, "1e+23"],
      [0x444b1ae4d6e2ef4fn, "999999999999999900000"],
      [0x444b1ae4d6e2ef50n, "1e+21"],
      [0x3eb0c6f7a0b5ed8cn, "9.999999999999997e-7"],
      [0x3eb0c6f7a0b5ed8dn, "0.000001"],
    ] as const) {
      view.setBigUint64(0, bits);
      expect(stringifyCanonicalJson(view.getFloat64(0))).toBe(expected);
    }
  });

  test("rejects lone surrogates in keys and values and rejects non-finite numbers", () => {
    for (const input of [{ "\uD800": 0 }, ["\uDEAD"], "\\\uD800"]) {
      expect(() => stringifyCanonicalJson(input)).toThrow("Lone surrogate");
    }
    for (const input of [Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(() => stringifyCanonicalJson(input)).toThrow("Non-finite number");
    }
    expect(stringifyCanonicalJson({ "\\ud800": "\\udead" })).toBe(
      '{"\\\\ud800":"\\\\udead"}',
    );
  });

  test("lock intents hash the literal UTF-8 bytes of a non-ASCII source", () => {
    const skill: LooseSkill = {
      entryKind: "loose",
      name: "test",
      visibility: "public",
      note: "",
      source: EntrySource.LocalSource({
        path: "skills/café-😀",
        digest:
          "sha256:0000000000000000000000000000000000000000000000000000000000000000",
        variants: {},
      }),
      place: { agents: true },
      codexEnableRow: false,
    };
    expect(computeIntent(skill, {})).toBe(
      "sha256:c91b53dd1c2f4a155a042142315f7b5934c857123825d48ae9a07a0a59dbab8d",
    );
  });
});

describe("PublicSetupLocks", () => {
  test("every lock matches its entry", () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const setup = yield* loadSetup({
          publicRoot: PUBLIC_SETUP,
          privateRoot: null,
        });
        expect([...staleEntries(setup)].sort()).toEqual([]);
      }),
    ));

  test("no own entry stores a checksum, because two branches that change it would clash there", () => {
    const table = (file: string): Record<string, unknown> =>
      asRecord(
        Bun.TOML.parse(fs.readFileSync(path.join(PUBLIC_SETUP, file), "utf8")),
      );
    const locks = table("lock.toml");
    const own = ["packages", "skills"].flatMap((kind) =>
      fs
        .readdirSync(path.join(PUBLIC_SETUP, kind))
        .map((name) => ({
          name: path.basename(name, ".toml"),
          source: asRecord(table(path.join(kind, name))["source"] ?? {}),
        }))
        .filter(({ source }) => "local" in source),
    );
    expect(own.length).toBeGreaterThan(0);
    expect(
      own.filter(({ name, source }) => "tree" in source || name in locks),
      "delete the `tree` line of each in setup/skills or setup/packages, and its table in setup/lock.toml",
    ).toEqual([]);
  });

  test("refresh finds the private checkout as the other commands do, and names what it covers", () => {
    const base = fs.realpathSync(makeTempDir("dotfiles-refresh-pair-"));
    try {
      const publicRoot = path.join(base, "dotfiles");
      const privateRoot = path.join(base, "dotfiles-private");
      const put = (file: string, text: string) => {
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, text);
      };
      const url = "https://github.com/example/theirs.git";
      put(
        path.join(publicRoot, "setup", "setup.toml"),
        `schema = 1\npublic = true\npublic_repositories = ["${url}"]\n`,
      );
      // As in the real private checkout, no setup.toml says that this is one.
      put(
        path.join(privateRoot, "setup", "repos", "theirs.toml"),
        `url = "${url}"\ncommit = "${"1".repeat(40)}"\n`,
      );
      put(
        path.join(privateRoot, "setup", "packages", "demo.toml"),
        '[source]\nrepo = "theirs"\n[codex]\ninstall = [{ via = "personal", enabled = false }]\n',
      );
      const check = (...args: ReadonlyArray<string>) => {
        const child = Bun.spawnSync(
          [
            process.execPath,
            "--no-env-file",
            path.join(REPO_ROOT, "scripts", "refresh.ts"),
            "--check",
            "--public",
            publicRoot,
            ...args,
          ],
          {
            cwd: REPO_ROOT,
            env: { ...process.env, AGENT_SETUP_PRIVATE: "" },
            stdout: "pipe",
            stderr: "pipe",
          },
        );
        return {
          code: child.exitCode,
          said: child.stdout.toString() + child.stderr.toString(),
        };
      };
      const both = check();
      expect(both.said).toContain(
        `Refresh covers ${publicRoot} and ${privateRoot}\n`,
      );
      expect(both.said).toContain("lock demo: ");
      expect(both.code).toBe(1);
      expect(check("--private", privateRoot)).toEqual(both);
      const alone = check("--public-only");
      expect([alone.code, alone.said]).toEqual([
        0,
        `Refresh covers ${publicRoot} and no private repository\n`,
      ]);
      const wrong = check("--private", path.join(privateRoot, "setup"));
      expect(wrong.code).not.toBe(0);
      expect(wrong.said).toContain("--private takes a whole checkout");
      const torn = check("--public-only", "--private", privateRoot);
      expect(torn.code).not.toBe(0);
      expect(torn.said).toContain("--public-only cannot be combined");
    } finally {
      removeTempDir(base);
    }
  });

  test("lock --check and refresh --check catch stale locks without writing and refresh is idempotent", () => {
    const cli = path.join(REPO_ROOT, "packages", "cli", "src", "index.ts");
    const refreshScript = path.join(REPO_ROOT, "scripts", "refresh.ts");

    const cleanCheck = Bun.spawnSync(
      [
        process.execPath,
        "--no-env-file",
        cli,
        "lock",
        "--public",
        PUBLIC_SETUP,
        "--public-only",
        "--check",
      ],
      { cwd: REPO_ROOT, stdout: "pipe", stderr: "pipe" },
    );
    expect(cleanCheck.stderr.toString()).toBe("");
    expect(cleanCheck.exitCode).toBe(0);

    const tmp = makeTempDir("dotfiles-refresh-test-");
    try {
      const pubRepo = path.join(tmp, "repo");
      const pubSetup = path.join(pubRepo, "setup");
      const url = "https://github.com/example/theirs.git";
      fs.mkdirSync(path.join(pubSetup, "skills"), { recursive: true });
      fs.mkdirSync(path.join(pubSetup, "packages"), { recursive: true });
      fs.mkdirSync(path.join(pubSetup, "repos"), { recursive: true });
      fs.writeFileSync(
        path.join(pubSetup, "setup.toml"),
        `schema = 1\npublic = true\npublic_repositories = ["${url}"]\n`,
        "utf8",
      );
      fs.writeFileSync(
        path.join(pubSetup, "repos", "theirs.toml"),
        `public = true\nurl = "${url}"\ncommit = "${"1".repeat(40)}"\n`,
        "utf8",
      );
      // Not installed anywhere, so its lock needs no build, and nothing here reaches the network.
      const entry = path.join(pubSetup, "packages", "demo.toml");
      fs.writeFileSync(
        entry,
        [
          "public = true",
          "",
          "[source]",
          'repo = "theirs"',
          "",
          "[codex]",
          'install = [{ via = "personal", enabled = false }]',
          "",
        ].join("\n"),
        "utf8",
      );
      fs.writeFileSync(path.join(pubSetup, "lock.toml"), "", "utf8");

      const readLock = () =>
        fs.readFileSync(path.join(pubSetup, "lock.toml"), "utf8");
      const beforeEntry = fs.readFileSync(entry, "utf8");
      const staleCheck = Bun.spawnSync(
        [
          process.execPath,
          "--no-env-file",
          refreshScript,
          "--check",
          "--public",
          pubRepo,
          "--public-only",
        ],
        { cwd: REPO_ROOT, stdout: "pipe", stderr: "pipe" },
      );
      expect(staleCheck.exitCode, staleCheck.stderr.toString()).toBe(1);
      expect(staleCheck.stderr.toString()).toContain("lock demo: ");
      expect(staleCheck.stderr.toString()).toContain("bun run refresh");
      // --check must not modify files.
      expect(readLock()).toBe("");

      // First refresh writes the lock and leaves the entry alone.
      const firstRefresh = Bun.spawnSync(
        [
          process.execPath,
          "--no-env-file",
          refreshScript,
          "--public",
          pubRepo,
          "--public-only",
        ],
        { cwd: REPO_ROOT, stdout: "pipe", stderr: "pipe" },
      );
      expect(firstRefresh.exitCode, firstRefresh.stderr.toString()).toBe(0);
      const afterLock = readLock();
      expect(fs.readFileSync(entry, "utf8")).toBe(beforeEntry);
      expect(afterLock).toContain("[demo]");

      // Second refresh changes nothing and --check passes.
      const secondRefresh = Bun.spawnSync(
        [
          process.execPath,
          "--no-env-file",
          refreshScript,
          "--public",
          pubRepo,
          "--public-only",
        ],
        { cwd: REPO_ROOT, stdout: "pipe", stderr: "pipe" },
      );
      expect(secondRefresh.exitCode, secondRefresh.stderr.toString()).toBe(0);
      expect(readLock()).toBe(afterLock);

      const postCheck = Bun.spawnSync(
        [
          process.execPath,
          "--no-env-file",
          refreshScript,
          "--check",
          "--public",
          pubRepo,
          "--public-only",
        ],
        { cwd: REPO_ROOT, stdout: "pipe", stderr: "pipe" },
      );
      expect(postCheck.stderr.toString()).toBe("");
      expect(postCheck.exitCode).toBe(0);
    } finally {
      removeTempDir(tmp);
    }
  });
});
