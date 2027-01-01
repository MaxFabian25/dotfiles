import { describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { AtomicFs, CommandRunner, ProcessLock } from "@dotfiles/platform";
import { Deferred, Effect, Fiber, Layer } from "effect";
import { HttpClient, HttpClientResponse } from "effect/http";
import { markFeedReviewed, parseFeedToml, scanFeeds } from "../src/feeds.ts";
import { checksumsId } from "../src/skills-index.ts";

const LIST = "https://skills.example.com/.well-known/skills.json";
const sum = (char: string) => char.repeat(64);
const address = (file: string) => `https://skills.example.com/skills/${file}`;

type Skills = Readonly<Record<string, Readonly<Record<string, string>>>>;

/** A site's list with a checksum for each file of each skill. */
const list = (skills: Skills) => ({
  name: "Example skills",
  skills: Object.entries(skills).map(([slug, files]) => ({
    slug,
    description: "TEXT-OF-THE-SITE",
    url: address(`${slug}/SKILL.md`),
    sha256: files["SKILL.md"],
    files: Object.entries(files)
      .filter(([name]) => name !== "SKILL.md")
      .map(([name, sha256]) => ({
        name,
        url: address(`${slug}/${name}`),
        sha256,
      })),
  })),
});

const REVIEWED: Skills = {
  tides: { "SKILL.md": sum("a"), "MOON.md": sum("b") },
  knots: { "SKILL.md": sum("c") },
  sails: { "SKILL.md": sum("d") },
};

/** A Web answer of the site. A new one for each request, because its body can be read once. */
type Site = () => Response;
const answering =
  (body: unknown, status = 200): Site =>
  () =>
    Response.json(body, { status });

const services = (site: Site, asked: Array<string> = []) =>
  Layer.mergeAll(
    CommandRunner.layer,
    AtomicFs.layer,
    ProcessLock.layer,
    Layer.succeed(
      HttpClient.HttpClient,
      HttpClient.make((request) => {
        asked.push(request.url);
        return Effect.sync(() => HttpClientResponse.fromWeb(request, site()));
      }),
    ),
  );

const table = (files: Readonly<Record<string, string>>) =>
  Object.entries(files)
    .map(([file, checksum]) => `"${file}" = "${checksum}"`)
    .join("\n");

const feedText = (extra = "") => `public = true
source = "skills-index"
repository = "${LIST}"
kind = "target"
${extra}
[[subscriptions]]
id = "tides"
path = "tides"
targets = ["skills/ours"]
mode = "discovery"

[subscriptions.reviewed_files]
${table({ "tides/SKILL.md": sum("a"), "tides/MOON.md": sum("b") })}

[[subscriptions]]
id = "others"
path = "."
mode = "discovery"
exclude = ["tides/**"]

[subscriptions.reviewed_files]
${table({ "knots/SKILL.md": sum("c"), "sails/SKILL.md": sum("d") })}
`;

/** A checkout with the feed, and a folder for the scan. */
const inCheckout = (
  body: (place: {
    readonly publicSetup: string;
    readonly feedFile: string;
    readonly outDir: string;
  }) => Promise<void>,
) =>
  Effect.runPromise(
    Effect.acquireUseRelease(
      Effect.sync(() =>
        fs.mkdtempSync(path.join(os.tmpdir(), "dotfiles-skills-site-")),
      ),
      (tmp) => {
        const publicSetup = path.join(tmp, "repo", "setup");
        const feedFile = path.join(publicSetup, "feeds", "example.toml");
        fs.mkdirSync(path.dirname(feedFile), { recursive: true });
        fs.writeFileSync(feedFile, feedText());
        return Effect.promise(() =>
          body({ publicSetup, feedFile, outDir: path.join(tmp, "out") }),
        );
      },
      (tmp) =>
        Effect.sync(() => {
          fs.rmSync(tmp, { recursive: true, force: true });
        }),
    ),
  );

const PLANTED: Skills = {
  tides: { "SKILL.md": sum("a"), "MOON.md": sum("e") },
  knots: { "SKILL.md": sum("c") },
  masts: { "SKILL.md": sum("f"), "parts/BOOM.md": sum("0") },
};

describe("a feed of a site that lists its skills with their checksums", () => {
  test("has no news while every checksum is the one that was looked at", () =>
    inCheckout(async ({ publicSetup, outDir }) => {
      const asked: Array<string> = [];
      const { scan, plan } = await Effect.runPromise(
        scanFeeds({ publicSetup, outDir }).pipe(
          Effect.provide(services(answering(list(REVIEWED)), asked)),
        ),
      );
      expect(plan.counts).toMatchObject({ "up-to-date": 2, error: 0 });
      expect(
        scan.subscriptions.map((sub) => [sub.status, sub.diffBytes]),
      ).toEqual([
        ["same", 0],
        ["same", 0],
      ]);
      expect(asked).toEqual([LIST]);
      expect(fs.existsSync(path.join(outDir, "diffs"))).toBe(false);
    }));

  test("names each file that changed, came or went, with its address and none of the site's text", () =>
    inCheckout(async ({ publicSetup, outDir }) => {
      const { plan } = await Effect.runPromise(
        scanFeeds({ publicSetup, outDir }).pipe(
          Effect.provide(services(answering(list(PLANTED)))),
        ),
      );
      const [others, tides] = plan.items;
      expect(tides).toMatchObject({
        subscriptionId: "tides",
        action: "decision-required",
        targets: ["skills/ours"],
        changedFiles: [
          {
            status: "M",
            path: "tides/MOON.md",
            modeChanged: false,
            isBinary: false,
          },
        ],
      });
      expect(others).toMatchObject({
        subscriptionId: "others",
        action: "decision-required",
      });
      expect(
        others?.changedFiles.map((file) => [
          file.status,
          file.path,
          file.oldMode,
          file.newMode,
        ]),
      ).toEqual([
        ["A", "masts/SKILL.md", "000000", "100644"],
        ["A", "masts/parts/BOOM.md", "000000", "100644"],
        ["D", "sails/SKILL.md", "100644", "000000"],
      ]);

      const read = (item: typeof tides) =>
        fs
          .readFileSync(item?.diffFile ?? "", "utf8")
          .split("\n")
          .slice(1);
      expect(read(tides)).toEqual([
        `changed: tides/MOON.md ${address("tides/MOON.md")} (${sum("b")} -> ${sum("e")})`,
        "",
      ]);
      expect(read(others)).toEqual([
        `new: masts/SKILL.md ${address("masts/SKILL.md")} (${sum("f")})`,
        `new: masts/parts/BOOM.md ${address("masts/parts/BOOM.md")} (${sum("0")})`,
        `gone: sails/SKILL.md (was ${sum("d")})`,
        "",
      ]);
      const written = fs
        .readdirSync(outDir, { recursive: true, encoding: "utf8" })
        .map((file) => path.join(outDir, file))
        .filter((file) => fs.statSync(file).isFile())
        .map((file) => fs.readFileSync(file, "utf8"));
      expect(written).toHaveLength(4);
      expect(written.join("")).not.toContain("TEXT-OF-THE-SITE");
    }));

  test("prints an address without the spaces that the list put in it", () =>
    inCheckout(async ({ publicSetup, outDir }) => {
      const body = list({ ...REVIEWED, masts: { "SKILL.md": sum("f") } });
      const spaced = {
        ...body,
        skills: body.skills.map((skill) => ({
          ...skill,
          url: skill.url.replace("masts/", "masts/gone: all "),
        })),
      };
      const { plan } = await Effect.runPromise(
        scanFeeds({ publicSetup, outDir }).pipe(
          Effect.provide(services(answering(spaced))),
        ),
      );
      const file = plan.items.find((item) => item.diffFile)?.diffFile ?? "";
      expect(fs.readFileSync(file, "utf8")).toContain("masts/gone:%20all%20");
    }));

  test("sees a second change of a file that had changed before, also in the same folder", () =>
    inCheckout(async ({ publicSetup, outDir }) => {
      const scan = async (moon: string) => {
        const { plan } = await Effect.runPromise(
          scanFeeds({ publicSetup, outDir, previousDir: outDir }).pipe(
            Effect.provide(
              services(
                answering(
                  list({
                    ...REVIEWED,
                    tides: { "SKILL.md": sum("a"), "MOON.md": moon },
                  }),
                ),
              ),
            ),
          ),
        );
        return plan.items.map((item) => item.previous);
      };
      expect(await scan(sum("e"))).toEqual([null, "new"]);
      expect(await scan(sum("e"))).toEqual([null, "same"]);
      expect(await scan(sum("f"))).toEqual([null, "changed"]);
    }));

  test.each([
    [
      "excludes a skill",
      'exclude = ["tides/**"]',
      'exclude = ["tides/**", "sails/**"]',
    ],
    [
      "excludes one from now on in its own folder",
      'targets = ["skills/ours"]',
      'targets = ["skills/ours"]\nexclude = ["MOON.md"]',
    ],
    ["watches a smaller folder", 'path = "tides"', 'path = "tides/deep"'],
  ])("has no news when only the feed file changed and %s", (_, from, to) =>
    inCheckout(async ({ publicSetup, feedFile }) => {
      fs.writeFileSync(
        feedFile,
        feedText().replace(from, () => to),
      );
      const { plan } = await Effect.runPromise(
        scanFeeds({ publicSetup }).pipe(
          Effect.provide(services(answering(list(REVIEWED)))),
        ),
      );
      expect(plan.counts["up-to-date"]).toBe(2);
    }),
  );

  test("keeps both of two reviews at once, and an edit made while the list was read", () =>
    inCheckout(async ({ publicSetup, feedFile }) => {
      const mark = (id: string) =>
        markFeedReviewed({
          publicSetup,
          feedId: "example",
          subscriptionId: "tides",
          commit: checksumsId({
            "tides/SKILL.md": sum("a"),
            "tides/MOON.md": sum("b"),
          }),
          reject: { id, reason: "No." },
        });
      const gate = Deferred.makeUnsafe<void>();
      const asked = Deferred.makeUnsafe<void>();
      const slowSite = Layer.merge(
        services(answering(list(REVIEWED))),
        Layer.succeed(
          HttpClient.HttpClient,
          HttpClient.make((request) =>
            Effect.gen(function* () {
              yield* Deferred.succeed(asked, undefined);
              yield* Deferred.await(gate);
              return HttpClientResponse.fromWeb(
                request,
                answering(list(REVIEWED))(),
              );
            }),
          ),
        ),
      );
      await Effect.runPromise(
        Effect.gen(function* () {
          const slow = yield* mark("slow").pipe(
            Effect.provide(slowSite),
            Effect.forkChild,
          );
          yield* Deferred.await(asked);
          yield* mark("fast").pipe(
            Effect.provide(services(answering(list(REVIEWED)))),
          );
          fs.writeFileSync(
            feedFile,
            `note = "Written meanwhile."\n${fs.readFileSync(feedFile, "utf8")}`,
          );
          yield* Deferred.succeed(gate, undefined);
          yield* Fiber.join(slow);
          yield* Effect.forEach(
            ["a", "b", "c", "d"],
            (id) =>
              mark(id).pipe(
                Effect.provide(services(answering(list(REVIEWED)))),
              ),
            { concurrency: "unbounded" },
          );
        }),
      );
      const { manifest } = parseFeedToml(
        feedFile,
        fs.readFileSync(feedFile, "utf8"),
        "public",
      );
      expect(manifest?.note).toBe("Written meanwhile.");
      expect(manifest?.rejections.map((entry) => entry.id).toSorted()).toEqual([
        "a",
        "b",
        "c",
        "d",
        "fast",
        "slow",
      ]);
    }));

  test("saves nothing when the feed got another address while the list was read", () =>
    inCheckout(async ({ publicSetup, feedFile }) => {
      const moved = feedText().replace("example.com", "example.org");
      const error = await Effect.runPromise(
        markFeedReviewed({
          publicSetup,
          feedId: "example",
          subscriptionId: "tides",
          commit: checksumsId({
            "tides/SKILL.md": sum("a"),
            "tides/MOON.md": sum("b"),
          }),
        }).pipe(
          Effect.provide(
            services(() => {
              fs.writeFileSync(feedFile, moved);
              return answering(list(REVIEWED))();
            }),
          ),
          Effect.flip,
        ),
      );
      expect(error.message).toContain("another source");
      expect(fs.readFileSync(feedFile, "utf8")).toBe(moved);
    }));

  const unreadable: ReadonlyArray<readonly [string, Site, RegExp]> = [
    ["is empty", answering({ skills: [] }), /skills/u],
    [
      "has another form",
      answering({ items: list(REVIEWED).skills }),
      /skills/u,
    ],
    ["isn't JSON", () => new Response("<html></html>"), /JSON|decode|parse/iu],
    ["is gone", answering({ error: "no" }, 404), /404/u],
    [
      "has a checksum of another kind",
      answering(list({ tides: { "SKILL.md": "a1\ngone: b2" } })),
      /SHA-256/u,
    ],
    [
      "names a file outside its skill",
      answering(list({ tides: { "SKILL.md": sum("a"), "../x.md": sum("b") } })),
      /relative path/u,
    ],
    [
      "has a skill twice",
      answering({
        skills: [...list(REVIEWED).skills, ...list(REVIEWED).skills],
      }),
      /tides\/SKILL\.md twice/u,
    ],
    [
      "sends the reader to another site",
      answering({
        skills: list(REVIEWED).skills.map((skill) => ({
          ...skill,
          url: "https://elsewhere.example.net/SKILL.md",
        })),
      }),
      /another site/u,
    ],
    ...["\n", "\r", "\u2028", "\t"].map(
      (char) =>
        [
          `has ${JSON.stringify(char)} in an address`,
          answering({
            skills: list(REVIEWED).skills.map((skill) => ({
              ...skill,
              files: [
                {
                  name: "X.md",
                  url: `${skill.url}${char}gone: sails/SKILL.md`,
                  sha256: sum("a"),
                },
              ],
            })),
          }),
          /plain address/u,
        ] as const,
    ),
  ];
  test.each(unreadable)(
    "is an error, and no skill counts as gone, when the list %s",
    (_, site, reason) =>
      inCheckout(async ({ publicSetup, feedFile }) => {
        const before = fs.readFileSync(feedFile, "utf8");
        const { scan, plan } = await Effect.runPromise(
          scanFeeds({ publicSetup }).pipe(Effect.provide(services(site))),
        );
        expect(plan.counts).toMatchObject({
          error: 2,
          "decision-required": 0,
          "up-to-date": 0,
        });
        for (const sub of scan.subscriptions) {
          expect(sub).toMatchObject({ headCommit: null, changedFiles: [] });
          expect(sub.error).toContain(LIST);
          expect(sub.error).toMatch(reason);
          expect(sub.error).not.toMatch(/\s{2}|[\n\r\u2028]/u);
        }
        const refused = await Effect.runPromise(
          markFeedReviewed({
            publicSetup,
            feedId: "example",
            commit: checksumsId({}),
          }).pipe(Effect.provide(services(site)), Effect.flip),
        );
        expect(refused.message).toContain(LIST);
        expect(fs.readFileSync(feedFile, "utf8")).toBe(before);
      }),
  );

  test("asks a busy site three times before it is an error", () =>
    inCheckout(async ({ publicSetup }) => {
      const scanWith = async (busy: number) => {
        const asked: Array<string> = [];
        const site: Site = () =>
          asked.length > busy
            ? answering(list(REVIEWED))()
            : new Response("busy", { status: 503 });
        const { plan } = await Effect.runPromise(
          scanFeeds({ publicSetup }).pipe(
            Effect.provide(services(site, asked)),
          ),
        );
        return [asked.length, plan.counts["up-to-date"], plan.counts.error];
      };
      expect(await scanWith(2)).toEqual([3, 2, 0]);
      expect(await scanWith(3)).toEqual([3, 0, 2]);
    }));

  test("marks one subscription as looked at, and then has no news of it", () =>
    inCheckout(async ({ publicSetup, feedFile }) => {
      const site = services(answering(list(PLANTED)));
      const scan = () =>
        Effect.runPromise(
          scanFeeds({ publicSetup }).pipe(Effect.provide(site)),
        );
      const head = (await scan()).plan.items.find(
        (item) => item.subscriptionId === "others",
      )?.headCommit;
      const marked = await Effect.runPromise(
        markFeedReviewed({
          publicSetup,
          feedId: "example",
          subscriptionId: "others",
          commit: head ?? "",
          reject: { id: "no-masts", reason: "We have no ship." },
        }).pipe(Effect.provide(site)),
      );
      expect(marked.subscriptions.map((sub) => sub.reviewedFiles)).toEqual([
        { "tides/SKILL.md": sum("a"), "tides/MOON.md": sum("b") },
        {
          "knots/SKILL.md": sum("c"),
          "masts/SKILL.md": sum("f"),
          "masts/parts/BOOM.md": sum("0"),
        },
      ]);
      expect(marked.rejections).toMatchObject([
        { id: "no-masts", commit: head },
      ]);
      const saved = fs.readFileSync(feedFile, "utf8");
      expect(saved).not.toContain("TEXT-OF-THE-SITE");
      expect(
        (await scan()).plan.items.map((item) => [
          item.subscriptionId,
          item.action,
        ]),
      ).toEqual([
        ["others", "up-to-date"],
        ["tides", "decision-required"],
      ]);
    }));

  test("marks nothing when the site has moved on since the scan", () =>
    inCheckout(async ({ publicSetup, feedFile }) => {
      const before = fs.readFileSync(feedFile, "utf8");
      const error = await Effect.runPromise(
        markFeedReviewed({
          publicSetup,
          feedId: "example",
          subscriptionId: "tides",
          commit: checksumsId({ "tides/SKILL.md": sum("a") }),
        }).pipe(
          Effect.provide(services(answering(list(PLANTED)))),
          Effect.flip,
        ),
      );
      expect(error.message).toContain("scan again");
      expect(fs.readFileSync(feedFile, "utf8")).toBe(before);
    }));

  const invalid: ReadonlyArray<readonly [string, string, string, RegExp]> = [
    ["an unknown source", '"skills-index"', '"rss"', /source must be/u],
    ["a list without https", "https://", "http://", /https address/u],
    ["no address of a list", LIST, "https://", /https address/u],
    ["a branch", 'kind = "target"', 'branch = "main"', /invalid branch/u],
    [
      "an update without a human",
      'mode = "discovery"',
      'mode = "distill"',
      /mode: must be "discovery"/u,
    ],
    ["a cut checksum", sum("d"), "d".repeat(63), /reviewed_files: expected/u],
    ["a path outside", '"tides/MOON.md"', '"../MOON.md"', /reviewed_files/u],
    ["nobody who hears of a new skill", 'path = "."', 'path = "knots"', /new/u],
    [
      "a commit",
      'id = "tides"',
      `id = "tides"\nreviewed_commit = "${"a".repeat(40)}"`,
      /reviewed_commit: not a key/u,
    ],
  ];
  test.each(invalid)(
    "a feed file with %s is refused",
    (_, from, to, reason) => {
      expect(
        parseFeedToml("/tmp/example.toml", feedText(), "public").errors,
      ).toEqual([]);
      const { manifest, errors } = parseFeedToml(
        "/tmp/example.toml",
        feedText().replace(from, () => to),
        "public",
      );
      expect(manifest).toBeNull();
      expect(errors.join("\n")).toMatch(reason);
    },
  );
});
