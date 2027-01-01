import * as fs from "node:fs";
import * as path from "node:path";
import {
  DescriptionError,
  auditFeeds,
  buildFeedPlan,
  decodeFeedScanReport,
  isPublicOnlyEnv,
  loadFeeds,
  markFeedReviewed,
  readSavedIndexScans,
  resolveRoots,
  scanFeeds,
} from "@dotfiles/core";
import type { FeedPlan, FeedScanReport } from "@dotfiles/core";
import { AtomicFs, CommandRunner } from "@dotfiles/platform";
import { Console, Effect, Layer, Result } from "effect";
import { jsonText } from "@dotfiles/platform/json";
import { parseStandardOptions } from "../options.ts";
import type { OptionSpec } from "../options.ts";
import { ENGINE_ROOT, resolvePublicOnlyFlag } from "../runtime.ts";

const FEEDS_HELP = [
  "usage: dotfiles feeds [-h] {audit,scan,plan,mark-reviewed} ...",
  "",
  "Validate, scan, triage and advance declarative upstream skill feeds (setup/feeds/*.toml).",
  "",
  "positional arguments:",
  "  {audit,scan,plan,mark-reviewed}",
  "    audit          validate feed manifests and verify local target paths",
  "    scan           resolve upstream HEADs, save path-filtered diffs and emit feed-plan.json",
  "    plan           render triage plan from a saved scan directory (or run a fresh scan)",
  "    mark-reviewed  atomically advance reviewed_commit and optionally record a rejection",
  "",
  'A feed with source = "skills-index" follows a site by its list of skills. Mark it with the folder of the saved scan',
  "that you looked at: mark-reviewed --feed ID --scan DIR.",
  "",
  "options:",
  "  -h, --help      show this help message and exit",
].join("\n");

const FEEDS_AUDIT_SPEC: OptionSpec = {
  values: ["--public", "--private"],
  booleans: ["--public-only", "--json"],
  help: [
    "usage: dotfiles feeds audit [-h] [--public SETUP] [--private SETUP | --public-only] [--json]",
    "",
    "options:",
    "  -h, --help         show this help message and exit",
    "  --public SETUP     public setup directory",
    "  --private SETUP    optional private setup directory",
    "  --public-only      suppress sibling private setup auto-discovery",
    "  --json             emit JSON output",
  ].join("\n"),
};

const FEEDS_SCAN_SPEC: OptionSpec = {
  values: ["--public", "--private", "--out", "--previous", "--feed"],
  booleans: ["--public-only", "--json"],
  help: [
    "usage: dotfiles feeds scan [-h] [--public SETUP] [--private SETUP | --public-only] [--out DIR] [--previous DIR] [--feed ID] [--json]",
    "",
    "options:",
    "  -h, --help         show this help message and exit",
    "  --public SETUP     public setup directory",
    "  --private SETUP    optional private setup directory",
    "  --public-only      suppress sibling private setup auto-discovery",
    "  --out DIR          directory to write diffs/, feed-scan.json and feed-plan.json, and for the feeds of",
    "                     sites feed-checksums.json, which mark-reviewed --scan reads",
    "  --previous DIR     earlier scan directory to compare diffs (same/changed/new)",
    "  --feed ID          scan only one feed by id",
    "  --json             emit JSON output",
  ].join("\n"),
};

const FEEDS_PLAN_SPEC: OptionSpec = {
  values: ["--public", "--private", "--scan", "--feed"],
  booleans: ["--public-only", "--json"],
  help: [
    "usage: dotfiles feeds plan [-h] [--scan DIR] [--public SETUP] [--private SETUP | --public-only] [--feed ID] [--json]",
    "",
    "options:",
    "  -h, --help         show this help message and exit",
    "  --scan DIR         existing scan directory containing feed-scan.json",
    "  --public SETUP     public setup directory (used when --scan is omitted)",
    "  --private SETUP    optional private setup directory",
    "  --public-only      suppress sibling private setup auto-discovery",
    "  --feed ID          filter plan to one feed id",
    "  --json             emit JSON output",
  ].join("\n"),
};

const FEEDS_MARK_REVIEWED_SPEC: OptionSpec = {
  values: [
    "--public",
    "--private",
    "--feed",
    "--subscription",
    "--commit",
    "--scan",
    "--reject-id",
    "--reject-reason",
    "--reject-path",
    "--reject-date",
  ],
  booleans: ["--public-only", "--json"],
  help: [
    "usage: dotfiles feeds mark-reviewed [-h] --feed ID (--commit SHA | --scan DIR) [--subscription SUB] [--reject-id ID --reject-reason TEXT [--reject-path PATH] [--reject-date YYYY-MM-DD]] [--public SETUP] [--private SETUP | --public-only] [--json]",
    "",
    "options:",
    "  -h, --help               show this help message and exit",
    "  --feed ID                feed id to update",
    "  --subscription SUB       update only one subscription id (default: all in feed)",
    "  --commit SHA             40-char lowercase hex reviewed commit SHA",
    "  --scan DIR               for a site's feed: folder of the saved scan that you looked at, whose checksums are",
    "                           written. With --commit too, the scan has to hold that state",
    "  --reject-id ID           optional rejection ledger id to append",
    "  --reject-reason TEXT     reason for the rejection entry",
    "  --reject-path PATH       optional relative path scope for the rejection",
    "  --reject-date DATE       optional YYYY-MM-DD date (default: today UTC)",
    "  --public SETUP           public setup directory",
    "  --private SETUP          optional private setup directory",
    "  --public-only            suppress sibling private setup auto-discovery",
    "  --json                   emit JSON output",
  ].join("\n"),
};

function resolveFeedSetupDirs(
  publicFlag: string | undefined,
  privateFlag: string | undefined,
  publicOnly: boolean,
  env: Readonly<Record<string, string | undefined>>,
): {
  readonly publicSetup: string;
  readonly privateSetup?: string | undefined;
} {
  const publicSetup =
    publicFlag !== undefined
      ? path.resolve(publicFlag)
      : path.join(ENGINE_ROOT, "setup");
  if (publicOnly || isPublicOnlyEnv(env)) {
    if (privateFlag !== undefined) {
      throw new DescriptionError({
        problems: ["--public-only cannot be combined with --private"],
      });
    }
    return { publicSetup };
  }
  if (privateFlag !== undefined) {
    return { publicSetup, privateSetup: path.resolve(privateFlag) };
  }
  const resolved = resolveRoots({
    publicRoot: publicSetup,
    engineDir: path.dirname(publicSetup),
    env,
  });
  if (resolved.privateRoot !== null && fs.existsSync(resolved.privateRoot)) {
    return { publicSetup, privateSetup: resolved.privateRoot };
  }
  return { publicSetup };
}

function formatPlanText(plan: FeedPlan): string {
  const lines: Array<string> = [
    `feeds plan (${plan.generatedAt}): ` +
      `${String(plan.counts["up-to-date"])} up-to-date, ` +
      `${String(plan.counts["no-op"])} no-op, ` +
      `${String(plan.counts["auto-merge-candidate"])} auto-merge-candidate, ` +
      `${String(plan.counts["decision-required"])} decision-required, ` +
      `${String(plan.counts.error)} error`,
  ];
  for (const item of plan.items) {
    const rev = item.reviewedCommit.slice(0, 9);
    const head = item.headCommit !== null ? item.headCommit.slice(0, 9) : "-";
    const detail =
      item.reasons.length > 0 ? ` — ${item.reasons.join("; ")}` : "";
    lines.push(
      `  [${item.action}] ${item.feedId}/${item.subscriptionId} (${rev}..${head}, ${String(item.changedFiles.length)} files, ${String(item.rejections.length)} rejections)${detail}`,
    );
  }
  return lines.join("\n");
}

export const runFeeds = Effect.fn("runFeeds")(function* (
  args: ReadonlyArray<string>,
  env: Readonly<Record<string, string | undefined>>,
) {
  const sub = args[0];
  if (sub === undefined) {
    yield* Console.error(
      "usage: dotfiles feeds [-h] {audit,scan,plan,mark-reviewed} ...\n" +
        "dotfiles feeds: error: the following arguments are required: command",
    );
    return 2;
  }
  if (sub === "-h" || sub === "--help") {
    yield* Console.log(FEEDS_HELP);
    return 0;
  }
  const rest = args.slice(1);
  if (sub === "audit") {
    const parsedRes = yield* parseStandardOptions(
      "dotfiles feeds audit: error",
      rest,
      FEEDS_AUDIT_SPEC,
    );
    if (!parsedRes.ok) {
      return parsedRes.exitCode;
    }
    const { values, booleans } = parsedRes.parsed;
    const publicOnlyRes = resolvePublicOnlyFlag(
      booleans,
      values.get("--private"),
      env,
    );
    if (!publicOnlyRes.ok) {
      yield* Console.error(
        `dotfiles feeds audit: error: ${publicOnlyRes.message}`,
      );
      return 2;
    }
    const dirs = resolveFeedSetupDirs(
      values.get("--public"),
      values.get("--private"),
      publicOnlyRes.publicOnly,
      env,
    );
    const result = auditFeeds(dirs);
    if (booleans.has("--json")) {
      yield* Console.log(
        jsonText(
          {
            ok: result.errors.length === 0,
            feeds: result.feeds.length,
            subscriptions: result.feeds.reduce(
              (acc, f) => acc + f.subscriptions.length,
              0,
            ),
            errors: result.errors,
          },
          2,
        ),
      );
    } else if (result.errors.length === 0) {
      const subCount = result.feeds.reduce(
        (acc, f) => acc + f.subscriptions.length,
        0,
      );
      yield* Console.log(
        `OK: ${String(result.feeds.length)} feed(s), ${String(subCount)} subscription(s) verified`,
      );
    } else {
      for (const err of result.errors) {
        yield* Console.error(err);
      }
    }
    return result.errors.length === 0 ? 0 : 1;
  }
  if (sub === "scan") {
    const parsedRes = yield* parseStandardOptions(
      "dotfiles feeds scan: error",
      rest,
      FEEDS_SCAN_SPEC,
    );
    if (!parsedRes.ok) {
      return parsedRes.exitCode;
    }
    const { values, booleans } = parsedRes.parsed;
    const publicOnlyRes = resolvePublicOnlyFlag(
      booleans,
      values.get("--private"),
      env,
    );
    if (!publicOnlyRes.ok) {
      yield* Console.error(
        `dotfiles feeds scan: error: ${publicOnlyRes.message}`,
      );
      return 2;
    }
    const dirs = resolveFeedSetupDirs(
      values.get("--public"),
      values.get("--private"),
      publicOnlyRes.publicOnly,
      env,
    );
    const outDir = values.get("--out");
    const previousDir = values.get("--previous");
    const outcome = yield* Effect.result(
      scanFeeds({
        ...dirs,
        outDir: outDir !== undefined ? path.resolve(outDir) : undefined,
        previousDir:
          previousDir !== undefined ? path.resolve(previousDir) : undefined,
        feedId: values.get("--feed"),
      }).pipe(Effect.provide(Layer.merge(CommandRunner.layer, AtomicFs.layer))),
    );
    if (Result.isFailure(outcome)) {
      yield* Console.error(outcome.failure.message);
      return 1;
    }
    const { scan, plan } = outcome.success;
    if (booleans.has("--json")) {
      yield* Console.log(jsonText({ scan, plan }, 2));
    } else {
      yield* Console.log(formatPlanText(plan));
    }
    return plan.counts.error > 0 ? 1 : 0;
  }
  if (sub === "plan") {
    const parsedRes = yield* parseStandardOptions(
      "dotfiles feeds plan: error",
      rest,
      FEEDS_PLAN_SPEC,
    );
    if (!parsedRes.ok) {
      return parsedRes.exitCode;
    }
    const { values, booleans } = parsedRes.parsed;
    const publicOnlyRes = resolvePublicOnlyFlag(
      booleans,
      values.get("--private"),
      env,
    );
    if (!publicOnlyRes.ok) {
      yield* Console.error(
        `dotfiles feeds plan: error: ${publicOnlyRes.message}`,
      );
      return 2;
    }
    const scanDir = values.get("--scan");
    const feedFilter = values.get("--feed");
    let plan: FeedPlan;
    if (scanDir !== undefined) {
      const scanFile = path.join(path.resolve(scanDir), "feed-scan.json");
      if (!fs.existsSync(scanFile)) {
        yield* Console.error(`missing feed-scan.json at ${scanFile}`);
        return 1;
      }
      const rawText = yield* Effect.try({
        try: () => fs.readFileSync(scanFile, "utf8"),
        catch: (error) =>
          error instanceof Error ? error.message : String(error),
      }).pipe(Effect.result);
      if (Result.isFailure(rawText)) {
        yield* Console.error(
          `cannot read feed-scan.json at ${scanFile}: ${rawText.failure}`,
        );
        return 1;
      }
      const parsedScan = yield* Effect.result(
        decodeFeedScanReport(rawText.success),
      );
      if (Result.isFailure(parsedScan)) {
        yield* Console.error(
          `invalid feed-scan.json at ${scanFile}: ${parsedScan.failure.message}`,
        );
        return 1;
      }
      const filtered: FeedScanReport =
        feedFilter !== undefined
          ? {
              ...parsedScan.success,
              subscriptions: parsedScan.success.subscriptions.filter(
                (s) => s.feedId === feedFilter,
              ),
            }
          : parsedScan.success;
      const indexScans = yield* Effect.result(
        readSavedIndexScans(path.resolve(scanDir)),
      );
      if (Result.isFailure(indexScans)) {
        yield* Console.error(indexScans.failure.message);
        return 1;
      }
      plan = buildFeedPlan(filtered, indexScans.success);
    } else {
      const dirs = resolveFeedSetupDirs(
        values.get("--public"),
        values.get("--private"),
        publicOnlyRes.publicOnly,
        env,
      );
      const outcome = yield* Effect.result(
        scanFeeds({ ...dirs, feedId: feedFilter }).pipe(
          Effect.provide(Layer.merge(CommandRunner.layer, AtomicFs.layer)),
        ),
      );
      if (Result.isFailure(outcome)) {
        yield* Console.error(outcome.failure.message);
        return 1;
      }
      plan = outcome.success.plan;
    }
    if (booleans.has("--json")) {
      yield* Console.log(jsonText(plan, 2));
    } else {
      yield* Console.log(formatPlanText(plan));
    }
    return plan.counts.error > 0 ? 1 : 0;
  }
  if (sub === "mark-reviewed") {
    const parsedRes = yield* parseStandardOptions(
      "dotfiles feeds mark-reviewed: error",
      rest,
      FEEDS_MARK_REVIEWED_SPEC,
    );
    if (!parsedRes.ok) {
      return parsedRes.exitCode;
    }
    const { values, booleans } = parsedRes.parsed;
    const rejectId = values.get("--reject-id");
    const rejectReason = values.get("--reject-reason");
    if ((rejectId !== undefined) !== (rejectReason !== undefined)) {
      yield* Console.error(
        "dotfiles feeds mark-reviewed: error: --reject-id and --reject-reason must be passed together",
      );
      return 2;
    }
    const publicOnlyRes = resolvePublicOnlyFlag(
      booleans,
      values.get("--private"),
      env,
    );
    if (!publicOnlyRes.ok) {
      yield* Console.error(
        `dotfiles feeds mark-reviewed: error: ${publicOnlyRes.message}`,
      );
      return 2;
    }
    const dirs = resolveFeedSetupDirs(
      values.get("--public"),
      values.get("--private"),
      publicOnlyRes.publicOnly,
      env,
    );
    const feedId = values.get("--feed");
    const commit = values.get("--commit");
    const scanDir = values.get("--scan");
    // A site's feed without a scan gets its own answer, which names the command that makes one.
    const needsCommit =
      commit === undefined &&
      scanDir === undefined &&
      loadFeeds(dirs).feeds.find(({ id }) => id === feedId)?.source ===
        undefined;
    if (feedId === undefined || needsCommit) {
      const missing = [
        ...(feedId === undefined ? ["--feed"] : []),
        ...(needsCommit ? ["--commit"] : []),
      ];
      yield* Console.error(
        `dotfiles feeds mark-reviewed: error: the following arguments are required: ${missing.join(", ")}`,
      );
      return 2;
    }
    const outcome = yield* Effect.result(
      markFeedReviewed({
        ...dirs,
        feedId,
        subscriptionId: values.get("--subscription"),
        commit,
        scanDir: scanDir === undefined ? undefined : path.resolve(scanDir),
        ...(rejectId !== undefined && rejectReason !== undefined
          ? {
              reject: {
                id: rejectId,
                reason: rejectReason,
                path: values.get("--reject-path"),
                recordedAt: values.get("--reject-date"),
              },
            }
          : {}),
      }).pipe(Effect.provide(AtomicFs.layer)),
    );
    if (Result.isFailure(outcome)) {
      yield* Console.error(outcome.failure.message);
      return 1;
    }
    if (booleans.has("--json")) {
      yield* Console.log(jsonText(outcome.success, 2));
    } else {
      yield* Console.log(
        `Updated ${outcome.success.id} (${outcome.success.filePath})`,
      );
    }
    return 0;
  }
  yield* Console.error(`Unknown feeds subcommand: ${sub}`);
  return 2;
});
