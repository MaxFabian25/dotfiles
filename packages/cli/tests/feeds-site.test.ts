import { describe, expect, spyOn, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import {
  HANG_MS,
  makeTempDir,
  removeTempDir,
} from "@dotfiles/platform/testing";
import { Console, Effect, Fiber, Schema } from "effect";
import { FetchHttpClient } from "effect/http";
import { TestClock } from "effect/testing";
import { runCli } from "../src/index.ts";

const LIST = "https://example.org/.well-known/skills.json";
const sha = (seed: string) => seed.repeat(64);

/** The files of each skill with their checksums, as a site lists them. */
type Site = Readonly<Record<string, Readonly<Record<string, string>>>>;
const SITE: Site = {
  one: { "SKILL.md": sha("1"), "NOTES.md": sha("2") },
  two: { "SKILL.md": sha("3") },
};
const TABLE = {
  "one/SKILL.md": sha("1"),
  "one/NOTES.md": sha("2"),
  "two/SKILL.md": sha("3"),
};

const fileUrl = (slug: string, name: string) =>
  `https://example.org/skills/${slug}/${name}`;
const entryOf = (slug: string, files: Readonly<Record<string, string>>) => ({
  name: slug,
  slug,
  description: "Made up",
  url: fileUrl(slug, "SKILL.md"),
  sha256: files["SKILL.md"] ?? "",
  files: Object.entries(files)
    .filter(([name]) => name !== "SKILL.md")
    .map(([name, sha256]) => ({
      name,
      url: fileUrl(slug, name),
      sha256,
      bytes: 1,
    })),
});
const listOf = (site: Site) => ({
  name: "Made up",
  skills: Object.entries(site).map(([slug, files]) => entryOf(slug, files)),
});

interface Sub {
  readonly id: string;
  readonly path?: string;
  readonly exclude?: ReadonlyArray<string>;
  readonly mode?: string;
  readonly files?: Readonly<Record<string, string>>;
}
const feedText = (
  subs: ReadonlyArray<Sub> = [{ id: "all" }],
  repository = LIST,
) =>
  [
    "public = true",
    'source = "skills-index"',
    `repository = ${JSON.stringify(repository)}`,
    'note = "Made up"',
    ...subs.flatMap((sub) => [
      "",
      "[[subscriptions]]",
      `id = "${sub.id}"`,
      `path = "${sub.path ?? "."}"`,
      `mode = "${sub.mode ?? "discovery"}"`,
      `exclude = ${JSON.stringify(sub.exclude ?? [])}`,
      "",
      "[subscriptions.reviewed_files]",
      ...Object.entries(sub.files ?? TABLE).map(
        ([file, sum]) => `"${file}" = "${sum}"`,
      ),
    ]),
    "",
  ].join("\n");

interface Said {
  readonly code: number;
  readonly out: string;
  readonly err: string;
}

/** The part of a saved scan that the tests look at. */
const withOtherKeys = <F extends Schema.Struct.Fields>(fields: F) =>
  Schema.StructWithRest(Schema.Struct(fields), [
    Schema.Record(Schema.String, Schema.Unknown),
  ]);
const decodeScan = Schema.decodeUnknownSync(
  Schema.fromJsonString(
    withOtherKeys({
      subscriptions: Schema.Array(
        withOtherKeys({
          subscriptionId: Schema.String,
          status: Schema.String,
          previous: Schema.NullOr(Schema.String),
          reviewedCommit: Schema.String,
          headCommit: Schema.NullOr(Schema.String),
          error: Schema.NullOr(Schema.String),
          changedFiles: Schema.Array(
            withOtherKeys({ status: Schema.String, path: Schema.String }),
          ),
        }),
      ),
    }),
  ),
  { onExcessProperty: "error" },
);

/** A made-up site and a setup that follows it, driven through the command. */
class Bench {
  readonly setup: string;
  readonly feed: string;
  answer: () => Response | Promise<Response> = () =>
    Response.json(listOf(SITE));
  asked = 0;
  readonly folder: string;
  constructor(folder: string) {
    this.folder = folder;
    this.setup = path.join(folder, "repo", "setup");
    this.feed = path.join(this.setup, "feeds", "site.toml");
    fs.mkdirSync(path.dirname(this.feed), { recursive: true });
    this.write(feedText());
  }
  write(text: string): void {
    fs.writeFileSync(this.feed, text);
  }
  serve(site: Site): void {
    this.serveRaw(listOf(site));
  }
  serveRaw(list: unknown): void {
    this.answer = () => Response.json(list);
  }
  dir(name: string): string {
    return path.join(this.folder, name);
  }
  read(...parts: ReadonlyArray<string>): string {
    return fs.readFileSync(path.join(this.folder, ...parts), "utf8");
  }
  /** A second feed, of a Git repository that isn't there. */
  addGitFeed(): void {
    fs.writeFileSync(
      path.join(path.dirname(this.feed), "other.toml"),
      [
        "public = true",
        `repository = '${this.dir("no-repository")}'`,
        "[[subscriptions]]",
        'id = "all"',
        'path = "."',
        `reviewed_commit = "${"a".repeat(40)}"`,
        'mode = "discovery"',
      ].join("\n"),
    );
  }
  effect(...args: ReadonlyArray<string>) {
    return Effect.gen({ self: this }, function* () {
      const out: Array<string> = [];
      const err: Array<string> = [];
      const fetch = Object.assign(
        (input: RequestInfo | URL, init?: RequestInit) => {
          this.asked += 1;
          expect(input).toEqual(new URL(LIST));
          expect(init?.redirect).toBe("manual");
          return Promise.resolve().then(() => this.answer());
        },
        { preconnect: () => undefined },
      );
      const code = yield* runCli([
        "feeds",
        ...args,
        "--public",
        this.setup,
        "--public-only",
      ]).pipe(
        Effect.provideService(FetchHttpClient.Fetch, fetch),
        Effect.provideService(Console.Console, {
          ...globalThis.console,
          log: (...text: ReadonlyArray<unknown>) => {
            out.push(text.join(" "));
          },
          error: (...text: ReadonlyArray<unknown>) => {
            err.push(text.join(" "));
          },
        }),
      );
      return { code, out: out.join("\n"), err: err.join("\n") };
    });
  }
  run(...args: ReadonlyArray<string>): Promise<Said> {
    return Effect.runPromise(this.effect(...args));
  }
  scan(out: string, previous?: string): Promise<Said> {
    return this.run(
      "scan",
      "--out",
      this.dir(out),
      ...(previous === undefined ? [] : ["--previous", this.dir(previous)]),
    );
  }
  mark(scan: string, ...args: ReadonlyArray<string>): Promise<Said> {
    return this.run(
      "mark-reviewed",
      "--feed",
      "site",
      "--scan",
      this.dir(scan),
      ...args,
    );
  }
  /** What the saved scan says about a subscription. */
  saved(out: string, id = "all") {
    const scan = decodeScan(this.read(out, "feed-scan.json"));
    const sub = scan.subscriptions.find((s) => s.subscriptionId === id);
    if (sub === undefined) throw new Error(`no subscription ${id}`);
    return {
      ...sub,
      changed: sub.changedFiles.map((f) => `${f.status} ${f.path}`),
    };
  }
}
const bench = (run: (bench: Bench) => Promise<void>) => async () => {
  const folder = makeTempDir("feeds-site-");
  try {
    await run(new Bench(folder));
  } finally {
    removeTempDir(folder);
  }
};

const WITH_CHANGES: Site = {
  one: { "SKILL.md": sha("1"), "NOTES.md": sha("a") },
  three: { "SKILL.md": sha("b") },
};

describe("a feed of a site's list", () => {
  test(
    "says nothing while the list is as it was looked at",
    bench(async (b) => {
      const said = await b.scan("s1");
      expect(said.code).toBe(0);
      expect(said.out).toContain("1 up-to-date");
      expect(b.saved("s1")).toMatchObject({ status: "same", changed: [] });
      expect((await b.run("audit")).code).toBe(0);
    }),
  );

  test(
    "names what changed, came and went, with the addresses, and leaves it to a person",
    bench(async (b) => {
      b.serve(WITH_CHANGES);
      const said = await b.scan("s1");
      expect(said.code).toBe(0);
      expect(said.out).toContain("[decision-required] site/all");
      const news = [
        `changed: one/NOTES.md ${fileUrl("one", "NOTES.md")}`,
        `added: three/SKILL.md ${fileUrl("three", "SKILL.md")}`,
        `gone: two/SKILL.md ${fileUrl("two", "SKILL.md")}`,
      ];
      const plan = await b.run("plan", "--scan", b.dir("s1"));
      const diff = b.read("s1", "diffs", "site--all.diff");
      for (const line of news) {
        expect(said.out).toContain(line);
        expect(plan.out).toContain(line);
        expect(diff).toContain(`\n${line}\n`);
      }
      expect(b.saved("s1").changed).toEqual([
        "M one/NOTES.md",
        "A three/SKILL.md",
        "D two/SKILL.md",
      ]);
    }),
  );

  test(
    "gives a file that is gone the address that it had when it was looked at",
    bench(async (b) => {
      const url = "https://example.org/library/three.md";
      const three = { ...entryOf("three", { "SKILL.md": sha("b") }), url };
      b.serveRaw({ skills: [...listOf(SITE).skills, three] });
      await b.scan("s1");
      expect((await b.mark("s1")).code).toBe(0);
      const marked = fs.readFileSync(b.feed, "utf8");
      // Only the address that differs from the usual one is written down.
      expect(marked).toEndWith(
        `[subscriptions.reviewed_urls]\n"three/SKILL.md" = "${url}"\n`,
      );
      b.serve({ one: SITE["one"] ?? {} });
      const said = await b.scan("s2");
      expect(said.out).toContain(`gone: three/SKILL.md ${url}`);
      expect(said.out).toContain(
        `gone: two/SKILL.md ${fileUrl("two", "SKILL.md")}`,
      );

      // Marked while it is left out, it keeps its address. Marked as gone, it loses it.
      b.write(marked.replace('path = "."', 'path = "one"'));
      await b.scan("s3");
      expect((await b.mark("s3")).code).toBe(0);
      expect(fs.readFileSync(b.feed, "utf8")).toContain(url);
      expect((await b.mark("s2")).code).toBe(1);
      b.write(
        fs.readFileSync(b.feed, "utf8").replace('path = "one"', 'path = "."'),
      );
      await b.scan("s4");
      expect((await b.mark("s4")).code).toBe(0);
      expect(fs.readFileSync(b.feed, "utf8")).not.toContain("reviewed_urls");
    }),
  );

  test(
    "takes two saved scans one after the other",
    bench(async (b) => {
      b.serve(WITH_CHANGES);
      await b.scan("day1");
      b.serve({ ...WITH_CHANGES, three: { "SKILL.md": sha("c") } });
      await b.scan("day2");
      expect((await b.mark("day1")).code).toBe(0);
      expect((await b.mark("day2")).code).toBe(0);
      await b.scan("day3");
      expect(b.saved("day3").status).toBe("same");
    }),
  );

  test(
    "marks what the saved scan showed, without asking the site",
    bench(async (b) => {
      b.serve(WITH_CHANGES);
      await b.scan("s1");
      b.serve({ ...WITH_CHANGES, four: { "SKILL.md": sha("c") } });
      const asked = b.asked;
      expect((await b.mark("s1")).code).toBe(0);
      expect(b.asked).toBe(asked);
      await b.scan("s2");
      expect(b.saved("s2").changed).toEqual(["A four/SKILL.md"]);
      // A second time changes nothing.
      const marked = fs.readFileSync(b.feed, "utf8");
      expect((await b.mark("s1")).code).toBe(0);
      expect(fs.readFileSync(b.feed, "utf8")).toBe(marked);
    }),
  );

  test(
    "marks one subscription and leaves the other",
    bench(async (b) => {
      b.write(
        feedText([
          { id: "one", path: "one" },
          { id: "rest", exclude: ["one/**"] },
        ]),
      );
      b.serve(WITH_CHANGES);
      await b.scan("s1");
      expect((await b.mark("s1", "--subscription", "one")).code).toBe(0);
      await b.scan("s2");
      expect(b.saved("s2", "one").status).toBe("same");
      expect(b.saved("s2", "rest").changed).toEqual([
        "A three/SKILL.md",
        "D two/SKILL.md",
      ]);
    }),
  );

  test(
    "records a no with the state that was turned down",
    bench(async (b) => {
      b.serve(WITH_CHANGES);
      await b.scan("s1");
      const no = ["--reject-id", "no-thanks", "--reject-reason", "Not for us"];
      expect((await b.mark("s1", ...no)).code).toBe(0);
      const text = fs.readFileSync(b.feed, "utf8");
      expect(text).toContain(`commit = "${b.saved("s1").headCommit ?? ""}"`);
      expect(text).toContain('reason = "Not for us"');
      const again = await b.scan("s2");
      expect(again.out).toContain("1 up-to-date");
      expect(again.out).toContain("1 rejections");
    }),
  );

  test(
    "refuses a rejection that fits two states",
    bench(async (b) => {
      b.write(
        feedText([
          { id: "one", path: "one" },
          { id: "rest", exclude: ["one/**"] },
        ]),
      );
      await b.scan("s1");
      const said = await b.mark(
        "s1",
        "--reject-id",
        "x",
        "--reject-reason",
        "y",
      );
      expect(said.code).toBe(1);
      expect(said.err).toContain("--subscription");
    }),
  );
});

describe("mark-reviewed of a site's feed refuses", () => {
  const WAY_OUT = "dotfiles feeds scan --feed site --out DIR";
  const refused = async (b: Bench, said: Promise<Said>, why: string) => {
    const before = fs.readFileSync(b.feed, "utf8");
    const { code, err } = await said;
    expect(code).toBe(1);
    expect(err).toContain(why);
    expect(err).toContain(WAY_OUT);
    expect(fs.readFileSync(b.feed, "utf8")).toBe(before);
  };

  test(
    "without a saved scan, and with a folder that holds none",
    bench(async (b) => {
      const bare = ["mark-reviewed", "--feed", "site"];
      await refused(b, b.run(...bare), "needs the saved scan");
      await refused(
        b,
        b.run(...bare, "--commit", sha("a")),
        "needs the saved scan",
      );
      await refused(b, b.mark("nowhere"), "there is no");
      expect(b.asked).toBe(0);
    }),
  );

  test(
    "a scan during which the site was away, also over an earlier good one",
    bench(async (b) => {
      b.serve(WITH_CHANGES);
      await b.scan("s1");
      b.answer = () => new Response("busy", { status: 503 });
      expect((await b.scan("s1")).code).toBe(1);
      await refused(b, b.mark("s1"), "holds no checksums");
    }),
  );

  test(
    "a scan of another address, and one without the state that --commit names",
    bench(async (b) => {
      await b.scan("s1");
      const { headCommit } = b.saved("s1");
      await refused(b, b.mark("s1", "--commit", sha("a")), "and not at");
      const same = await b.mark("s1", "--commit", headCommit ?? "");
      expect(same.code).toBe(0);
      b.write(feedText(undefined, "https://example.org/other.json"));
      await refused(b, b.mark("s1"), "holds no checksums");
    }),
  );

  test(
    "an older scan over a newer review",
    bench(async (b) => {
      await Effect.runPromise(
        Effect.gen(function* () {
          yield* b.effect("scan", "--out", b.dir("old"));
          b.serve(WITH_CHANGES);
          yield* TestClock.adjust("1 minute");
          yield* b.effect("scan", "--out", b.dir("new"));
        }).pipe(Effect.provide(TestClock.layer())),
      );
      expect((await b.mark("new")).code).toBe(0);
      await refused(b, b.mark("old"), "is older");
    }),
  );

  test(
    "a folder that a later scan without this feed used again",
    bench(async (b) => {
      await b.scan("s1");
      const checksums = b.read("s1", "feed-checksums.json");
      b.addGitFeed();
      await b.run("scan", "--feed", "other", "--out", b.dir("s1"));
      await refused(b, b.mark("s1"), "holds no checksums");
      // Its own feeds don't need the file, so it stays as it was.
      expect(b.read("s1", "feed-checksums.json")).toBe(checksums);
    }),
  );

  test.each([
    "feed-scan.json",
    "feed-plan.json",
    "feed-checksums.json",
    path.join("diffs", "site--all.diff"),
  ])("a folder whose %s comes from another scan", (file) =>
    bench(async (b) => {
      for (const [out, seed] of [
        ["s1", "a"],
        ["s2", "b"],
      ] as const) {
        b.serve({ ...SITE, two: { "SKILL.md": sha(seed) } });
        await b.scan(out);
      }
      fs.copyFileSync(
        path.join(b.dir("s2"), file),
        path.join(b.dir("s1"), file),
      );
      await refused(
        b,
        b.mark("s1"),
        file.startsWith("diffs") ? file : "different scans",
      );
      fs.rmSync(path.join(b.dir("s1"), file));
      await refused(b, b.mark("s1"), file);
    })(),
  );

  test(
    "a folder whose checksums differ from its report only in the addresses",
    bench(async (b) => {
      const at = (url: string) =>
        b.serveRaw({
          skills: [{ ...entryOf("one", { "SKILL.md": sha("a") }), url }],
        });
      at("https://example.org/first");
      await b.scan("s1");
      at("https://example.org/last");
      await b.scan("s2");
      expect(b.saved("s2").headCommit).toBe(b.saved("s1").headCommit);
      const file = "feed-checksums.json";
      fs.copyFileSync(
        path.join(b.dir("s2"), file),
        path.join(b.dir("s1"), file),
      );
      await refused(b, b.mark("s1"), "different scans");

      // The other scan finishes while the command reads. What gets marked is what was compared.
      const whole = path.join(b.dir("s2"), file);
      const first = b.read("s1", file).replaceAll("/last", "/first");
      const read = fs.readFileSync;
      const spy = spyOn(fs, "readFileSync").mockImplementation(
        new Proxy(read, {
          apply: (target, self, args: Parameters<typeof read>) => {
            const text: unknown = Reflect.apply(target, self, args);
            if (args[0] === whole) fs.writeFileSync(whole, first);
            return text;
          },
        }),
      );
      try {
        expect((await b.mark("s2")).code).toBe(0);
      } finally {
        spy.mockRestore();
      }
      expect(b.read("s2", file)).toBe(first);
      expect(fs.readFileSync(b.feed, "utf8")).toContain("/last");
    }),
  );

  test(
    "an unchanged scan beside the diff of another one",
    bench(async (b) => {
      await b.scan("s1");
      b.serve(WITH_CHANGES);
      await b.scan("s2");
      const diff = path.join("diffs", "site--all.diff");
      fs.mkdirSync(path.join(b.dir("s1"), "diffs"), { recursive: true });
      fs.copyFileSync(
        path.join(b.dir("s2"), diff),
        path.join(b.dir("s1"), diff),
      );
      await refused(b, b.mark("s1"), diff);
      const plan = await b.run("plan", "--scan", b.dir("s1"));
      expect(plan.code).toBe(1);
      expect(plan.out).toContain("[error] site/all");
      // The next scan doesn't take that diff for news that was told.
      await b.scan("s3", "s1");
      expect(b.saved("s3").previous).toBe("new");
    }),
  );

  test(
    "a report beside the checksums and the diff of a scan from another review",
    bench(async (b) => {
      b.serve({ one: { "SKILL.md": sha("a"), "NOTES.md": sha("2") } });
      b.write(
        feedText([
          {
            id: "all",
            files: { "one/SKILL.md": sha("1"), "one/NOTES.md": sha("2") },
          },
        ]),
      );
      await b.scan("s1");
      b.write(feedText());
      await b.scan("s2");
      expect(b.saved("s2").headCommit).toBe(b.saved("s1").headCommit);
      for (const file of ["feed-checksums.json", "diffs/site--all.diff"]) {
        fs.copyFileSync(
          path.join(b.dir("s2"), file),
          path.join(b.dir("s1"), file),
        );
      }
      for (const only of [[], ["--feed", "site"]]) {
        const plan = await b.run("plan", "--scan", b.dir("s1"), ...only);
        expect(plan.code).toBe(1);
        expect(plan.out).toContain("[error] site/all");
        expect(plan.out).not.toContain("gone:");
      }
      await refused(b, b.mark("s1"), "different scans");
    }),
  );

  test(
    "a checksum that somebody changed in the saved file",
    bench(async (b) => {
      b.serve(WITH_CHANGES);
      await b.scan("s1");
      const file = path.join(b.dir("s1"), "feed-checksums.json");
      const text = fs.readFileSync(file, "utf8");
      fs.writeFileSync(file, text.replaceAll(sha("a"), sha("e")));
      await refused(b, b.mark("s1"), "different scans");
      const plan = await b.run("plan", "--scan", b.dir("s1"));
      expect(plan.out).toContain("[error] site/all");
      expect(plan.out).not.toContain("changed: one/NOTES.md");
    }),
  );

  test(
    "a broken file of checksums",
    bench(async (b) => {
      await b.scan("s1");
      fs.writeFileSync(path.join(b.dir("s1"), "feed-checksums.json"), "{");
      await refused(b, b.mark("s1"), "feed-checksums.json");
      const plan = await b.run("plan", "--scan", b.dir("s1"));
      expect(plan.out).toContain("[error] site/all");
      expect(plan.out).toContain("feed-checksums.json");
    }),
  );
});

describe("a site's list that can't be trusted is a source that failed", () => {
  const entry = entryOf("one", { "SKILL.md": sha("1") });
  const broken: Readonly<Record<string, () => Response | Promise<Response>>> = {
    "an outage": () => new Response("busy", { status: 503 }),
    "a page that is gone": () => Response.json(listOf(SITE), { status: 404 }),
    "a redirect": () =>
      new Response(null, { status: 302, headers: { location: LIST } }),
    "no connection": () => Promise.reject(new Error("no route\ngone: x/y.md")),
    "a web page": () => new Response("<html>Sorry</html>"),
    "half a list": () =>
      new Response(JSON.stringify(listOf(SITE)).slice(0, 200)),
    "no skills": () => Response.json({ skills: [] }),
    "another key": () => Response.json({ items: [entry] }),
    "a bare list": () => Response.json([entry]),
    "skills by name": () => Response.json({ skills: { one: entry } }),
    "no further files": () =>
      Response.json({ skills: [{ ...entry, files: undefined }] }),
    "a short checksum": () =>
      Response.json({ skills: [{ ...entry, sha256: "abc" }] }),
    "a slash in the slug": () =>
      Response.json({ skills: [{ ...entry, slug: "one/v2" }] }),
    "a skill twice": () => Response.json({ skills: [entry, entry] }),
    "a further file named SKILL.md": () =>
      Response.json({
        skills: [
          {
            ...entry,
            files: [{ name: "SKILL.md", url: entry.url, sha256: sha("9") }],
          },
        ],
      }),
  };
  for (const url of [
    "blob:https://example.org/id",
    "http://example.org/skills/one/SKILL.md",
    "https://example.com/skills/one/SKILL.md",
    "https://example.org:8443/skills/one/SKILL.md",
    "https://example.org@example.com/SKILL.md",
    "https://somebody@example.org/SKILL.md",
    "https://:word@example.org/SKILL.md",
    "//example.org/skills/one/SKILL.md",
    "/skills/one/SKILL.md",
    "javascript:alert(1)",
    "https://example.org/a\ngone: two/SKILL.md",
    "https://example.org/a\rgone: two/SKILL.md",
    "https://example.org/a\tb",
    "https://example.org/a\u2028gone: two/SKILL.md",
    "https://example.org/a\u0085b",
    "https://example.org/a\u000bb",
    " https://example.org/a",
    "",
  ]) {
    const name = JSON.stringify(url);
    Object.assign(broken, {
      [`the address ${name} of a skill`]: () =>
        Response.json({ skills: [{ ...entry, url }] }),
      [`the address ${name} of a further file`]: () =>
        Response.json({
          skills: [
            { ...entry, files: [{ name: "A.md", url, sha256: sha("9") }] },
          ],
        }),
    });
  }
  for (const part of [
    "",
    ".",
    "..",
    "../two",
    "a b",
    "a\ngone: two",
    "a\u2028gone: two",
    "a\u202eb",
    "a\\b",
    "/a",
    "a b/c",
    "a//b",
    "-a",
    "a, gone: two",
  ]) {
    Object.assign(broken, {
      [`the name ${JSON.stringify(part)}`]: () =>
        Response.json({ skills: [{ ...entry, slug: part }] }),
      [`the file name ${JSON.stringify(part)}`]: () =>
        Response.json({
          skills: [
            {
              ...entry,
              files: [{ name: part, url: entry.url, sha256: sha("9") }],
            },
          ],
        }),
    });
  }

  test(
    "names the cause of a lost connection",
    bench(async (b) => {
      b.answer = () => Promise.reject(new Error("no route"));
      await b.scan("s1");
      expect(b.saved("s1").error).toContain("no route");
    }),
  );

  test.each(Object.entries(broken))("%s", (_, answer) =>
    bench(async (b) => {
      b.answer = answer;
      const said = await b.scan("s1");
      expect(said.code).toBe(1);
      expect(said.out).toContain("1 error");
      const saved = b.saved("s1");
      expect(saved).toMatchObject({
        status: "error",
        headCommit: null,
        changed: [],
      });
      // One printable line that names the source, and nothing that reads as news.
      expect(saved.error).toMatch(/^https:\/\/example\.org\/[\x20-\x7e]+$/u);
      expect(said.out.split("\n")).toHaveLength(2);
      expect(fs.existsSync(path.join(b.dir("s1"), "diffs"))).toBe(false);
    })(),
  );

  test(
    "no answer at all",
    bench((b) => {
      const { promise: askedFor, resolve } = Promise.withResolvers<void>();
      b.answer = () => {
        resolve();
        return Promise.withResolvers<Response>().promise;
      };
      return Effect.runPromise(
        Effect.gen(function* () {
          const scan = yield* Effect.forkChild(
            b.effect("scan", "--out", b.dir("s1")),
          );
          yield* Effect.promise(() => askedFor);
          yield* TestClock.adjust("2 minutes");
          expect((yield* Fiber.join(scan)).code).toBe(1);
          expect(b.saved("s1").status).toBe("error");
        }).pipe(Effect.provide(TestClock.layer())),
      );
    }),
    HANG_MS,
  );

  test(
    "a checksum in capitals is the same checksum",
    bench(async (b) => {
      const site = { one: { "SKILL.md": sha("A") } };
      b.write(feedText([{ id: "all", files: { "one/SKILL.md": sha("a") } }]));
      b.serve(site);
      await b.scan("s1");
      expect(b.saved("s1").status).toBe("same");
    }),
  );
});

describe("a narrower subscription", () => {
  test.each<[string, Sub]>([
    ["exclude", { id: "all", exclude: ["two/**"] }],
    ["path", { id: "all", path: "one" }],
  ])("by its %s is no news", (_, narrow) =>
    bench(async (b) => {
      b.write(feedText([narrow]));
      const said = await b.scan("s1");
      expect(said.out).not.toContain("gone");
      const { status, reviewedCommit, headCommit } = b.saved("s1");
      expect(status).toBe("same");
      expect(headCommit).toBe(reviewedCommit);

      // Marked while it is narrow, it keeps the checksum of what it leaves out.
      b.serve({ ...SITE, one: { "SKILL.md": sha("d"), "NOTES.md": sha("2") } });
      await b.scan("s2");
      expect((await b.mark("s2")).code).toBe(0);
      const marked = fs.readFileSync(b.feed, "utf8");
      b.write(
        marked
          .replace(/^exclude = .*\n/mu, "")
          .replace('path = "one"', 'path = "."'),
      );
      await b.scan("s3");
      expect(b.saved("s3").status).toBe("same");
    })(),
  );

  test(
    "that was widened after the scan takes only what the scan showed",
    bench(async (b) => {
      b.write(feedText([{ id: "all", exclude: ["two/**"] }]));
      b.serve({ ...SITE, two: { "SKILL.md": sha("e") } });
      await b.scan("s1");
      b.write(feedText());
      expect((await b.mark("s1")).code).toBe(0);
      await b.scan("s2");
      expect(b.saved("s2").changed).toEqual(["M two/SKILL.md"]);
    }),
  );
});

describe("a later scan compared with an earlier one", () => {
  const change = (seed: string): Site => ({
    ...SITE,
    two: { "SKILL.md": sha(seed) },
  });
  test.each([
    ["in another folder", "s1", "s2"],
    ["in the same folder", "s1", "s1"],
  ])("%s tells a second change at one address", (_, first, second) =>
    bench(async (b) => {
      b.serve(change("a"));
      await b.scan(first);
      await b.scan(second, first);
      expect(b.saved(second).previous).toBe("same");
      b.serve(change("b"));
      await b.scan(second, first);
      expect(b.saved(second).previous).toBe("changed");
    })(),
  );

  test(
    "tells a change that went away and came back",
    bench(async (b) => {
      b.serve(change("a"));
      await b.scan("s1");
      b.serve(SITE);
      await b.scan("s1", "s1");
      expect((await b.mark("s1")).code).toBe(0);
      b.serve(change("a"));
      await b.scan("s1", "s1");
      expect(b.saved("s1").previous).toBe("new");
    }),
  );

  test(
    "reports mixed earlier scans and treats the change as new",
    bench(async (b) => {
      await b.scan("unchanged");
      b.serve(change("a"));
      await b.scan("changed");
      const file = "feed-checksums.json";
      fs.copyFileSync(
        path.join(b.dir("changed"), file),
        path.join(b.dir("unchanged"), file),
      );
      const said = await b.scan("next", "unchanged");
      expect(said.code).toBe(0);
      expect(b.saved("next").previous).toBe("new");
      expect(said.err).toContain("different scans");
    }),
  );

  test(
    "tells a change after a scan that couldn't reach the site",
    bench(async (b) => {
      b.answer = () => new Response("busy", { status: 503 });
      await b.scan("s1");
      b.serve(change("a"));
      await b.scan("s2", "s1");
      expect(b.saved("s2").previous).toBe("new");
    }),
  );
});

describe("the file of a site's feed", () => {
  const good = feedText();
  test.each([
    ["only https://", feedText(undefined, "https://"), "https:// address"],
    ["http:", feedText(undefined, "http://example.org/a"), "https:// address"],
    ["blob:", feedText(undefined, `blob:${LIST}`), "https:// address"],
    ["a sign-in", feedText(undefined, "https://a:b@example.org/x"), "sign-in"],
    ["three slashes", feedText(undefined, "https:///example.org/x"), "write"],
    ["another source", good.replace("skills-index", "other"), "source must be"],
    ["a branch", `branch = "main"\n${good}`, "branch"],
    ["another mode", feedText([{ id: "a", mode: "distill" }]), "discovery"],
    ["a short checksum", good.replace(sha("3"), "abc"), "SHA-256"],
    ["a bad path", good.replace("two/SKILL.md", "../SKILL.md"), "no path"],
    [
      "no checksums",
      `${good.slice(0, good.indexOf("\n[subscriptions.reviewed_files]"))}\n`,
      "table of checksums",
    ],
    [
      "a commit",
      good.replace(
        'id = "all"',
        `id = "all"\nreviewed_commit = "${"a".repeat(40)}"`,
      ),
      "reviewed_commit",
    ],
    [
      "an address of a file that has no checksum",
      `${good}\n[subscriptions.reviewed_urls]\n"x/y.md" = "https://example.org/y"\n`,
      "has no checksum",
    ],
    [
      "an address on another site",
      `${good}\n[subscriptions.reviewed_urls]\n"two/SKILL.md" = "https://example.com/y"\n`,
      "of the same site",
    ],
    [
      "addresses in another form",
      good.replace('id = "all"', 'id = "all"\nreviewed_urls = "x"'),
      "table of addresses",
    ],
    [
      "a time in another form",
      good.replace('id = "all"', 'id = "all"\nreviewed_at = "yesterday"'),
      "reviewed_at",
    ],
  ])("is refused with %s", (_, text, why) =>
    bench(async (b) => {
      b.write(text);
      for (const command of ["audit", "scan"]) {
        const said = await b.run(command);
        expect(said.code).toBe(1);
        expect(said.err).toContain(why);
      }
      expect(b.asked).toBe(0);
    })(),
  );
});

describe("a feed of a Git repository", () => {
  const COMMIT = "a".repeat(40);
  const gitFeed = [
    "public = true",
    'repository = "https://example.org/repo.git"',
    'kind = "target"',
    "discover_skills = true",
    "",
    "[[subscriptions]]",
    'id = "all"',
    'path = "."',
    `reviewed_commit = "${COMMIT}"`,
    'mode = "discovery"',
    "",
  ].join("\n");

  test(
    "is still marked with a commit, and with nothing else",
    bench(async (b) => {
      b.write(gitFeed);
      const mark = ["mark-reviewed", "--feed", "site"];
      const none = await b.run(...mark);
      expect(none.code).toBe(2);
      expect(none.err).toBe(
        "dotfiles feeds mark-reviewed: error: the following arguments are required: --commit",
      );
      expect((await b.run(...mark, "--scan", b.dir("s1"))).code).toBe(1);
      expect((await b.run(...mark, "--commit", sha("a"))).code).toBe(1);
      expect(fs.readFileSync(b.feed, "utf8")).toBe(gitFeed);
      const next = "b".repeat(40);
      expect((await b.run(...mark, "--commit", next)).code).toBe(0);
      expect(fs.readFileSync(b.feed, "utf8")).toBe(
        gitFeed.replace(COMMIT, next),
      );
    }),
  );

  test(
    "is planned from a folder whose checksums of a site are broken",
    bench(async (b) => {
      b.addGitFeed();
      await b.scan("s1");
      const args = ["plan", "--scan", b.dir("s1"), "--feed", "other"];
      const before = await b.run(...args);
      const all = await b.run("plan", "--scan", b.dir("s1"));
      expect(all.out).toContain("other/all");
      expect(all.out).toContain("1 up-to-date");
      fs.writeFileSync(path.join(b.dir("s1"), "feed-checksums.json"), "{");
      expect(await b.run(...args)).toEqual(before);
      expect(before.out).toContain("other/all");
    }),
  );
});
