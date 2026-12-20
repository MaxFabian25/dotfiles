import { afterEach, describe, expect, test } from "vite-plus/test";
import * as fs from "node:fs";
import * as path from "node:path";
import { Effect } from "effect";
import { builds, machineStarted, sweepOldBuilds } from "../src/index.ts";
import { tempRoot } from "./pull-fixtures.ts";

const CATALOG = "marketplaces/codex-aligned/plugins";
const CACHE = "plugins/cache/codex-aligned";
const BOOT = 1_000_000;

const roots: Array<string> = [];
afterEach(() => {
  for (const root of roots.splice(0)) {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

class Claude {
  readonly root = tempRoot("dotfiles-builds-");
  readonly home = path.join(this.root, ".claude");
  readonly notes = path.join(this.root, "state/builds-out-of-use.json");

  constructor() {
    roots.push(this.root);
    this.offer("1.0.0+codex-aligned.bbbbbbbbbbbb");
  }

  build(tree: string, version: string): string {
    const folder = path.join(this.home, tree, "pstack", version);
    fs.mkdirSync(path.join(folder, "skills"), { recursive: true });
    fs.writeFileSync(path.join(folder, "skills/SKILL.md"), "text");
    return folder;
  }

  /** The catalog offers this version, and the install record names its copy at user scope and each of projects at
   * project scope, as after a sync that applied. */
  offer(version: string, projects: ReadonlyArray<string> = []): void {
    this.build(CATALOG, version);
    const entries = [
      {
        scope: "user",
        installPath: this.build(CACHE, version.replaceAll("+", "-")),
      },
      ...projects.map((folder) => ({ scope: "project", installPath: folder })),
    ];
    this.write("marketplaces/codex-aligned/.claude-plugin/marketplace.json", {
      plugins: [
        { name: "pstack", source: `./plugins/pstack/${version}`, version },
      ],
    });
    this.write("plugins/installed_plugins.json", {
      plugins: { "pstack@codex-aligned": entries },
    });
  }

  write(relative: string, data: unknown): void {
    fs.mkdirSync(path.dirname(path.join(this.home, relative)), {
      recursive: true,
    });
    fs.writeFileSync(
      path.join(this.home, relative),
      typeof data === "string" ? data : JSON.stringify(data),
    );
  }

  /** A pull at now. The machine started at BOOT, and before that at a much earlier time. */
  sweep(now: number, readable = true): Promise<ReadonlyArray<string>> {
    const started = now > BOOT ? BOOT : BOOT - 5_000;
    return Effect.runPromise(
      sweepOldBuilds(
        this.home,
        this.notes,
        now,
        readable ? started : null,
      ).pipe(Effect.map((swept) => swept.removed)),
    );
  }

  noted(): unknown {
    return JSON.parse(fs.readFileSync(this.notes, "utf8"));
  }
}

describe("old plugin builds", () => {
  test("a replaced catalog build goes after a reboot, but its historical cache stays", async () => {
    const c = new Claude();
    const old = [
      c.build(CATALOG, "1.0.0+codex-aligned.aaaaaaaaaaaa"),
      c.build(CACHE, "1.0.0-codex-aligned.aaaaaaaaaaaa"),
    ];
    expect(await c.sweep(BOOT - 50)).toEqual([]);
    expect(await c.sweep(BOOT + 50)).toEqual([old[0] ?? ""]);
    expect(old.map((build) => fs.existsSync(build))).toEqual([false, true]);
    expect(c.noted()).toEqual({ [old[1] ?? ""]: BOOT - 50 });
  });

  test("native and engine-named historical caches are kept and noted", async () => {
    const c = new Claude();
    const caches = [
      c.build(CACHE, "0.9.0"),
      c.build(CACHE, "0.9.0-notes.20261114T190000Z.aaaaaaaaaaaa"),
    ];
    await c.sweep(BOOT - 50);
    expect(await c.sweep(BOOT + 50)).toEqual([]);
    expect(caches.every((build) => fs.existsSync(build))).toBe(true);
    expect(c.noted()).toEqual(
      Object.fromEntries(caches.map((build) => [build, BOOT - 50])),
    );
  });

  test("a catalog build's retirement needs no native install record", async () => {
    const c = new Claude();
    const old = c.build(CATALOG, "0.9.0");
    fs.rmSync(path.join(c.home, "plugins/installed_plugins.json"));
    await c.sweep(BOOT - 50);
    expect(await c.sweep(BOOT + 50)).toEqual([old]);
    expect(
      fs
        .statSync(
          path.join(c.home, CATALOG, "pstack/1.0.0+codex-aligned.bbbbbbbbbbbb"),
        )
        .isDirectory(),
    ).toBe(true);
  });

  test("a build replaced since the machine started stays however many pulls see it", async () => {
    const c = new Claude();
    const old = c.build(CACHE, "1.0.0-codex-aligned.aaaaaaaaaaaa");
    for (const now of [BOOT + 10, BOOT + 20, BOOT + 9_000_000]) {
      expect(await c.sweep(now)).toEqual([]);
    }
    expect(fs.existsSync(old)).toBe(true);
    expect(c.noted()).toEqual({ [old]: BOOT + 10 });
  });

  test("a catalog build first seen replaced by this pull stays, however old its files are", async () => {
    const c = new Claude();
    const old = c.build(CATALOG, "1.0.0+codex-aligned.aaaaaaaaaaaa");
    expect(await c.sweep(BOOT + 50)).toEqual([]);
    expect(fs.existsSync(old)).toBe(true);
  });

  test("the builds a new session can load stay", async () => {
    const c = new Claude();
    const project = c.build(CACHE, "0.9.0-codex-aligned.cccccccccccc");
    c.offer("1.0.0+codex-aligned.bbbbbbbbbbbb", [project]);
    await c.sweep(BOOT - 50);
    expect(await c.sweep(BOOT + 50)).toEqual([]);
    expect(
      builds(c.home)
        .map((build) => path.basename(build))
        .sort(),
    ).toEqual([
      "0.9.0-codex-aligned.cccccccccccc",
      "1.0.0+codex-aligned.bbbbbbbbbbbb",
      "1.0.0-codex-aligned.bbbbbbbbbbbb",
    ]);
  });

  test("a build that is current again is noted anew when it is next replaced", async () => {
    const c = new Claude();
    const first = c.build(CATALOG, "1.0.0+codex-aligned.aaaaaaaaaaaa");
    await c.sweep(BOOT - 50);
    c.offer("1.0.0+codex-aligned.aaaaaaaaaaaa");
    await c.sweep(BOOT - 40);
    c.offer("1.0.0+codex-aligned.bbbbbbbbbbbb");
    expect(await c.sweep(BOOT + 50)).toEqual([]);
    expect(fs.existsSync(first)).toBe(true);
  });

  test("nothing goes when the machine's start cannot be read", async () => {
    const c = new Claude();
    const old = c.build(CATALOG, "1.0.0+codex-aligned.aaaaaaaaaaaa");
    await c.sweep(BOOT - 50, false);
    expect(await c.sweep(BOOT + 50, false)).toEqual([]);
    expect(fs.existsSync(old)).toBe(true);
  });

  test("nothing goes and nothing is noted when the catalog or the record cannot be read", async () => {
    const c = new Claude();
    const old = c.build(CATALOG, "1.0.0+codex-aligned.aaaaaaaaaaaa");
    await c.sweep(BOOT - 50);
    const noted = fs.readFileSync(c.notes);
    for (const [relative, text] of [
      ["plugins/installed_plugins.json", '{"plugins": []}'],
      [
        "marketplaces/codex-aligned/.claude-plugin/marketplace.json",
        "not JSON",
      ],
    ] as const) {
      const before = fs.readFileSync(path.join(c.home, relative), "utf8");
      c.write(relative, text);
      expect(await c.sweep(BOOT + 50)).toEqual([]);
      c.write(relative, before);
      expect(fs.existsSync(old)).toBe(true);
      expect(fs.readFileSync(c.notes)).toEqual(noted);
    }
  });

  test("a work folder of a build in progress and other marketplaces' copies stay", async () => {
    const c = new Claude();
    const work = c.build(CATALOG, ".build-x1");
    const other = path.join(
      c.home,
      "plugins/cache/claude-plugins-official/skill-creator/1.0.0",
    );
    fs.mkdirSync(other, { recursive: true });
    await c.sweep(BOOT - 50);
    expect(await c.sweep(BOOT + 50)).toEqual([]);
    expect([fs.existsSync(work), fs.existsSync(other)]).toEqual([true, true]);
  });

  test("the machine started before now and within the last three years", () => {
    const started = machineStarted();
    expect(started).not.toBeNull();
    expect(started ?? 0).toBeLessThan(Date.now() / 1000);
    expect(started ?? 0).toBeGreaterThan(Date.now() / 1000 - 3 * 365 * 86_400);
  });

  test("macOS and Windows uptime reads compute boot time and fail closed on 0, non-finite, or throw", () => {
    for (const platform of ["darwin", "win32"] as const) {
      expect(
        machineStarted({
          platform,
          uptime: () => 3600,
          nowMs: () => 1_700_000_000_000,
        }),
      ).toBe(1_700_000_000 - 3600);
      expect(
        machineStarted({
          platform,
          uptime: () => 0,
          nowMs: () => 1_700_000_000_000,
        }),
      ).toBeNull();
      expect(
        machineStarted({
          platform,
          uptime: () => -10,
          nowMs: () => 1_700_000_000_000,
        }),
      ).toBeNull();
      expect(
        machineStarted({
          platform,
          uptime: () => Number.NaN,
          nowMs: () => 1_700_000_000_000,
        }),
      ).toBeNull();
      expect(
        machineStarted({
          platform,
          uptime: () => {
            throw new Error("sysctl kern.boottime failed");
          },
          nowMs: () => 1_700_000_000_000,
        }),
      ).toBeNull();
    }
  });
});
