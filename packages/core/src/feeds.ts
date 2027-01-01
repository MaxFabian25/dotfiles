import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { AtomicFs, CommandRunner, ProcessLock } from "@dotfiles/platform";
import {
  DateTime,
  Duration,
  Effect,
  Predicate,
  Result,
  Schedule,
  Schema,
} from "effect";
import { jsonText } from "@dotfiles/platform/json";
import {
  COMMIT_PATTERN,
  GIT_BASE_ARGS,
  compareCodeUnits,
  isPlainRecord,
  toPosixPath,
} from "./host-state.ts";
import type { Commit } from "./host-state.ts";
import { isFolder } from "./description.ts";
import type { Visibility } from "./description.ts";
import { checkoutGivenAsRoot } from "./description-toml.ts";
import {
  SKILL_CHECKSUM_PATTERN,
  checksumsId,
  readSkillsIndex,
} from "./skills-index.ts";
import type { IndexedSkillFile, SkillChecksums } from "./skills-index.ts";

export const FEEDS_DIR_NAME = "feeds";
export const FEED_ID_PATTERN = /^[a-z0-9][a-z0-9-]*$/u;
export const ISO_DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/u;

const LS_REMOTE_TIMEOUT_MS = 60_000;
const GIT_FETCH_TIMEOUT_MS = 180_000;
const LS_REMOTE_CONCURRENCY = 6;
const REPO_FETCH_CONCURRENCY = 4;

export type FeedKind = "target" | "discovery";
/** A Git repository, or a site's JSON list of its skills with their checksums. */
export type FeedSource = "git" | "skills-index";
export type FeedSubscriptionMode = "distill" | "native-adapt" | "discovery";
export type FeedDiffDelta = "new" | "same" | "changed" | null;
export type FeedTriageAction =
  | "up-to-date"
  | "no-op"
  | "auto-merge-candidate"
  | "decision-required"
  | "error";

export class FeedError extends Schema.TaggedError<
  FeedError,
  { readonly brand: unique symbol }
>()("FeedError", {
  message: Schema.String,
}) {}

export interface FeedSubscription {
  readonly id: string;
  readonly path: string;
  readonly targets: ReadonlyArray<string>;
  /** The commit looked at last. A site has none, so there it is the ID of `reviewedFiles`. */
  readonly reviewedCommit: Commit;
  /** For a site, the checksum of each file when it was looked at last. For a Git repository, null. */
  readonly reviewedFiles: SkillChecksums | null;
  readonly mode: FeedSubscriptionMode;
  readonly exclude: ReadonlyArray<string>;
  readonly notes: string;
}

export interface FeedRejection {
  readonly id: string;
  readonly commit: Commit;
  readonly path: string | null;
  readonly reason: string;
  readonly recordedAt: string;
}

export interface FeedManifest {
  readonly id: string;
  readonly visibility: Visibility;
  readonly filePath: string;
  readonly source: FeedSource;
  /** The address of the Git repository or of the site's list. */
  readonly repository: string;
  readonly branch: string | null;
  readonly kind: FeedKind;
  readonly license: string | null;
  readonly discoverSkills: boolean;
  readonly note: string;
  readonly subscriptions: ReadonlyArray<FeedSubscription>;
  readonly rejections: ReadonlyArray<FeedRejection>;
}

export interface FeedChangedFile {
  readonly status: string;
  readonly path: string;
  readonly oldMode: string;
  readonly newMode: string;
  readonly modeChanged: boolean;
  readonly isBinary: boolean;
}

export interface DiscoveredSkillChange {
  readonly change: "added" | "removed";
  readonly path: string;
}

export interface FeedSubscriptionScan {
  readonly feedId: string;
  readonly subscriptionId: string;
  readonly visibility: Visibility;
  readonly repository: string;
  readonly branch: string | null;
  readonly path: string;
  readonly targets: ReadonlyArray<string>;
  readonly mode: FeedSubscriptionMode;
  readonly reviewedCommit: Commit;
  readonly headCommit: string | null;
  readonly status: "same" | "behind" | "error";
  readonly error: string | null;
  readonly changedFiles: ReadonlyArray<FeedChangedFile>;
  readonly frontmatterChanged: boolean;
  readonly diffFile: string | null;
  readonly diffBytes: number;
  readonly previous: FeedDiffDelta;
  readonly discoveredSkills: ReadonlyArray<DiscoveredSkillChange>;
  readonly rejections: ReadonlyArray<FeedRejection>;
}

export interface FeedScanReport {
  readonly retrievedAt: string;
  readonly feedsCount: number;
  readonly subscriptions: ReadonlyArray<FeedSubscriptionScan>;
}

const FeedChangedFileSchema = Schema.Struct({
  status: Schema.String,
  path: Schema.String,
  oldMode: Schema.String,
  newMode: Schema.String,
  modeChanged: Schema.Boolean,
  isBinary: Schema.Boolean,
});

const DiscoveredSkillChangeSchema = Schema.Struct({
  change: Schema.Literals(["added", "removed"]),
  path: Schema.String,
});

const FeedRejectionSchema = Schema.Struct({
  id: Schema.String,
  commit: Schema.String,
  path: Schema.NullOr(Schema.String),
  reason: Schema.String,
  recordedAt: Schema.String,
});

const FeedSubscriptionScanSchema = Schema.Struct({
  feedId: Schema.String,
  subscriptionId: Schema.String,
  visibility: Schema.Literals(["public", "private"]),
  repository: Schema.String,
  branch: Schema.NullOr(Schema.String),
  path: Schema.String,
  targets: Schema.Array(Schema.String),
  mode: Schema.Literals(["distill", "native-adapt", "discovery"]),
  reviewedCommit: Schema.String,
  headCommit: Schema.NullOr(Schema.String),
  status: Schema.Literals(["same", "behind", "error"]),
  error: Schema.NullOr(Schema.String),
  changedFiles: Schema.Array(FeedChangedFileSchema),
  frontmatterChanged: Schema.Boolean,
  diffFile: Schema.NullOr(Schema.String),
  diffBytes: Schema.Finite,
  previous: Schema.NullOr(Schema.Literals(["new", "same", "changed"])),
  discoveredSkills: Schema.Array(DiscoveredSkillChangeSchema),
  rejections: Schema.Array(FeedRejectionSchema),
});

const FeedScanReportSchema = Schema.Struct({
  retrievedAt: Schema.String,
  feedsCount: Schema.Finite,
  subscriptions: Schema.Array(FeedSubscriptionScanSchema),
});

const decodeFeedScanReportJson = Schema.decodeUnknownEffect(
  Schema.fromJsonString(FeedScanReportSchema),
  { onExcessProperty: "error" },
);

export const decodeFeedScanReport = Effect.fn("decodeFeedScanReport")(
  function* (jsonText: string): Effect.fn.Return<FeedScanReport, FeedError> {
    return yield* decodeFeedScanReportJson(jsonText).pipe(
      Effect.mapError(
        (error) =>
          new FeedError({
            message: `invalid feed-scan.json: ${String(error)}`,
          }),
      ),
    );
  },
);

export interface FeedPlanItem {
  readonly feedId: string;
  readonly subscriptionId: string;
  readonly visibility: Visibility;
  readonly repository: string;
  readonly path: string;
  readonly targets: ReadonlyArray<string>;
  readonly mode: FeedSubscriptionMode;
  readonly reviewedCommit: Commit;
  readonly headCommit: string | null;
  readonly action: FeedTriageAction;
  readonly reasons: ReadonlyArray<string>;
  readonly changedFiles: ReadonlyArray<FeedChangedFile>;
  readonly frontmatterChanged: boolean;
  readonly diffFile: string | null;
  readonly diffBytes: number;
  readonly previous: FeedDiffDelta;
  readonly discoveredSkills: ReadonlyArray<DiscoveredSkillChange>;
  readonly rejections: ReadonlyArray<FeedRejection>;
}

export interface FeedPlan {
  readonly generatedAt: string;
  readonly counts: Readonly<Record<FeedTriageAction, number>>;
  readonly items: ReadonlyArray<FeedPlanItem>;
}

export interface FeedRoots {
  readonly publicSetup: string;
  readonly privateSetup?: string | undefined;
}

export interface FeedScanOptions extends FeedRoots {
  readonly outDir?: string | undefined;
  readonly previousDir?: string | undefined;
  readonly feedId?: string | undefined;
}

export interface MarkReviewedInput extends FeedRoots {
  readonly feedId: string;
  readonly subscriptionId?: string | undefined;
  readonly commit: string;
  readonly reject?: {
    readonly id: string;
    readonly reason: string;
    readonly path?: string | undefined;
    readonly recordedAt?: string | undefined;
  };
}

function isFeedKind(value: unknown): value is FeedKind {
  return value === "target" || value === "discovery";
}

function isFeedSource(value: unknown): value is FeedSource {
  return value === "git" || value === "skills-index";
}

function isSubscriptionMode(value: unknown): value is FeedSubscriptionMode {
  return (
    value === "distill" || value === "native-adapt" || value === "discovery"
  );
}

function isSafeRepoRef(value: string): boolean {
  return (
    value.length > 0 &&
    !value.startsWith("-") &&
    !value.includes("\0") &&
    !value.includes("\n") &&
    !value.includes("\r")
  );
}

function isSafeBranch(value: string): boolean {
  return (
    value.length > 0 &&
    !value.startsWith("-") &&
    !value.startsWith("/") &&
    !value.endsWith("/") &&
    !value.includes("..") &&
    !/[\s~^:?*[\]\\]/u.test(value)
  );
}

export function normalizeFeedRelativePath(
  raw: string,
  allowDot: boolean,
): string | null {
  if (
    raw.length === 0 ||
    raw.startsWith("-") ||
    /[\0\r\n]/u.test(raw) ||
    raw.includes("\\") ||
    /^[A-Za-z]:/u.test(raw) ||
    path.posix.isAbsolute(raw)
  ) {
    return null;
  }
  const normalized = path.posix.normalize(raw).replace(/\/+$/u, "");
  if (normalized === ".") {
    return allowDot ? "." : null;
  }
  if (
    normalized === "" ||
    normalized.startsWith("-") ||
    /^[A-Za-z]:/u.test(normalized) ||
    normalized === ".." ||
    normalized.startsWith("../") ||
    normalized.includes("/../")
  ) {
    return null;
  }
  return normalized;
}

function normalizeExcludePattern(raw: string): string | null {
  if (
    raw.length === 0 ||
    raw.startsWith("-") ||
    /[\0\r\n]/u.test(raw) ||
    raw.includes("\\") ||
    /^[A-Za-z]:/u.test(raw) ||
    path.posix.isAbsolute(raw)
  ) {
    return null;
  }
  const trimmed = raw.replace(/\/+$/u, "");
  if (trimmed === "" || trimmed.startsWith("-")) {
    return null;
  }
  const parts = trimmed.split("/");
  if (parts.some((p) => p === "..")) {
    return null;
  }
  return trimmed;
}

function parseCommitHex(raw: unknown): Commit | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!COMMIT_PATTERN.test(trimmed)) return null;
  return trimmed;
}

function parseReviewedFiles(raw: unknown): SkillChecksums | null {
  if (!isPlainRecord(raw)) return null;
  const files: Record<string, string> = {};
  for (const [file, checksum] of Object.entries(raw)) {
    if (
      normalizeFeedRelativePath(file, false) !== file ||
      typeof checksum !== "string" ||
      !SKILL_CHECKSUM_PATTERN.test(checksum)
    ) {
      return null;
    }
    files[file] = checksum;
  }
  return files;
}

function checkUnknownKeys(
  record: Readonly<Record<string, unknown>>,
  allowed: ReadonlySet<string>,
  prefix: string,
  errors: Array<string>,
): void {
  for (const key of Object.keys(record)) {
    if (!allowed.has(key)) {
      errors.push(`${prefix}: unknown key ${jsonText(key)}`);
    }
  }
}

const TOP_KEYS = new Set([
  "public",
  "source",
  "repository",
  "branch",
  "kind",
  "license",
  "discover_skills",
  "note",
  "subscriptions",
  "rejections",
]);

const SUBSCRIPTION_KEYS = new Set([
  "id",
  "path",
  "targets",
  "reviewed_commit",
  "reviewed_files",
  "mode",
  "exclude",
  "notes",
]);

const REJECTION_KEYS = new Set([
  "id",
  "commit",
  "path",
  "reason",
  "recorded_at",
]);

export function parseFeedToml(
  filePath: string,
  text: string,
  visibility: Visibility,
): {
  readonly manifest: FeedManifest | null;
  readonly errors: ReadonlyArray<string>;
} {
  const errors: Array<string> = [];
  const feedId = path.basename(filePath, ".toml");
  if (!FEED_ID_PATTERN.test(feedId)) {
    errors.push(
      `${filePath}: feed filename stem must match ${FEED_ID_PATTERN.source}`,
    );
  }

  let parsed: unknown;
  try {
    parsed = Bun.TOML.parse(text);
  } catch (error) {
    return {
      manifest: null,
      errors: [
        `${filePath}: invalid TOML: ${error instanceof Error ? error.message : String(error)}`,
      ],
    };
  }
  if (!isPlainRecord(parsed)) {
    return {
      manifest: null,
      errors: [`${filePath}: expected TOML table`],
    };
  }

  checkUnknownKeys(parsed, TOP_KEYS, filePath, errors);

  const publicFlag = parsed["public"];
  if (visibility === "public") {
    if (publicFlag !== true) {
      errors.push(`${filePath}: public feed must set public = true`);
    }
  } else if (publicFlag === true) {
    errors.push(`${filePath}: private feed must not set public = true`);
  } else if (publicFlag !== undefined && publicFlag !== false) {
    errors.push(`${filePath}: public must be a boolean`);
  }

  const repositoryRaw = parsed["repository"];
  const repository =
    typeof repositoryRaw === "string" && isSafeRepoRef(repositoryRaw.trim())
      ? repositoryRaw.trim()
      : "";
  if (repository === "") {
    errors.push(`${filePath}: missing or invalid repository`);
  }

  const rawSource = parsed["source"] ?? "git";
  const source: FeedSource = isFeedSource(rawSource) ? rawSource : "git";
  if (!isFeedSource(rawSource)) {
    errors.push(`${filePath}: source must be "git" or "skills-index"`);
  }
  if (
    source === "skills-index" &&
    URL.parse(repository)?.protocol !== "https:"
  ) {
    errors.push(
      `${filePath}: repository must be the https address of the site's list`,
    );
  }

  let branch: string | null = null;
  if (parsed["branch"] !== undefined) {
    if (
      source === "git" &&
      typeof parsed["branch"] === "string" &&
      isSafeBranch(parsed["branch"].trim())
    ) {
      branch = parsed["branch"].trim();
    } else {
      errors.push(`${filePath}: invalid branch`);
    }
  }

  const rawKind = parsed["kind"] ?? "target";
  const kind: FeedKind = isFeedKind(rawKind) ? rawKind : "target";
  if (!isFeedKind(rawKind)) {
    errors.push(
      `${filePath}: kind must be "target" or "discovery" (got ${JSON.stringify(rawKind)})`,
    );
  }

  let license: string | null = null;
  if (parsed["license"] !== undefined) {
    if (
      typeof parsed["license"] === "string" &&
      parsed["license"].trim().length > 0
    ) {
      license = parsed["license"].trim();
    } else {
      errors.push(`${filePath}: license must be a non-empty string`);
    }
  }

  let discoverSkills = true;
  if (parsed["discover_skills"] !== undefined) {
    if (typeof parsed["discover_skills"] === "boolean") {
      discoverSkills = parsed["discover_skills"];
    } else {
      errors.push(`${filePath}: discover_skills must be a boolean`);
    }
  }

  let note = "";
  if (parsed["note"] !== undefined) {
    if (typeof parsed["note"] === "string") {
      note = parsed["note"];
    } else {
      errors.push(`${filePath}: note must be a string`);
    }
  }

  const subscriptions: Array<FeedSubscription> = [];
  const rawSubs = parsed["subscriptions"];
  if (!Array.isArray(rawSubs) || rawSubs.length === 0) {
    errors.push(
      `${filePath}: subscriptions must be a non-empty array of tables`,
    );
  } else {
    const seenSubIds = new Set<string>();
    for (let i = 0; i < rawSubs.length; i += 1) {
      const entry: unknown = rawSubs[i];
      const prefix = `${filePath}:subscriptions[${String(i)}]`;
      if (!isPlainRecord(entry)) {
        errors.push(`${prefix}: expected table`);
        continue;
      }
      checkUnknownKeys(entry, SUBSCRIPTION_KEYS, prefix, errors);

      const subId =
        typeof entry["id"] === "string" && FEED_ID_PATTERN.test(entry["id"])
          ? entry["id"]
          : "";
      if (subId === "") {
        errors.push(`${prefix}.id: must match ${FEED_ID_PATTERN.source}`);
      } else if (seenSubIds.has(subId)) {
        errors.push(`${prefix}.id: duplicate subscription id ${subId}`);
      } else {
        seenSubIds.add(subId);
      }

      const normPath =
        typeof entry["path"] === "string"
          ? normalizeFeedRelativePath(entry["path"], true)
          : null;
      if (normPath === null) {
        errors.push(`${prefix}.path: invalid relative path`);
      }

      const rawMode =
        entry["mode"] ?? (kind === "discovery" ? "discovery" : "distill");
      const mode: FeedSubscriptionMode = isSubscriptionMode(rawMode)
        ? rawMode
        : "distill";
      if (!isSubscriptionMode(rawMode)) {
        errors.push(
          `${prefix}.mode: must be "distill", "native-adapt", or "discovery"`,
        );
      } else if (source === "skills-index" && mode !== "discovery") {
        errors.push(
          `${prefix}.mode: must be "discovery" for a site, because a checksum doesn't show what changed`,
        );
      }

      const targets: Array<string> = [];
      if (entry["targets"] !== undefined) {
        if (!Array.isArray(entry["targets"])) {
          errors.push(`${prefix}.targets: must be an array of relative paths`);
        } else {
          for (const t of entry["targets"]) {
            const normTarget =
              typeof t === "string"
                ? normalizeFeedRelativePath(t, false)
                : null;
            if (normTarget === null) {
              errors.push(
                `${prefix}.targets: invalid relative path ${JSON.stringify(t)}`,
              );
            } else {
              targets.push(normTarget);
            }
          }
        }
      }
      if (mode !== "discovery" && targets.length === 0) {
        errors.push(
          `${prefix}.targets: non-discovery subscription must declare at least one target`,
        );
      }

      const exclude: Array<string> = [];
      if (entry["exclude"] !== undefined) {
        if (!Array.isArray(entry["exclude"])) {
          errors.push(`${prefix}.exclude: must be an array of patterns`);
        } else {
          for (const item of entry["exclude"]) {
            const normExcl =
              typeof item === "string" ? normalizeExcludePattern(item) : null;
            if (normExcl === null) {
              errors.push(
                `${prefix}.exclude: invalid exclude pattern ${JSON.stringify(item)}`,
              );
            } else {
              exclude.push(normExcl);
            }
          }
        }
      }

      // Leaves out what the subscription stopped watching, because a later scan would call those files gone.
      const savedFiles =
        source === "skills-index"
          ? parseReviewedFiles(entry["reviewed_files"])
          : null;
      const reviewedFiles =
        savedFiles &&
        Object.fromEntries(
          Object.entries(savedFiles).filter(([file]) =>
            isWatched(file, normPath ?? ".", exclude),
          ),
        );
      const reviewedCommit =
        source === "git"
          ? parseCommitHex(entry["reviewed_commit"])
          : reviewedFiles && checksumsId(reviewedFiles);
      if (reviewedCommit === null) {
        errors.push(
          source === "git"
            ? `${prefix}.reviewed_commit: expected 40-char lowercase hex commit SHA`
            : `${prefix}.reviewed_files: expected a table with the SHA-256 checksum of each file, by its path SKILL/FILE`,
        );
      }
      const otherKey = source === "git" ? "reviewed_files" : "reviewed_commit";
      if (entry[otherKey] !== undefined) {
        errors.push(`${prefix}.${otherKey}: not a key for source ${source}`);
      }

      let notes = "";
      if (entry["notes"] !== undefined) {
        if (typeof entry["notes"] === "string") {
          notes = entry["notes"];
        } else {
          errors.push(`${prefix}.notes: must be a string`);
        }
      }

      if (subId !== "" && normPath !== null && reviewedCommit !== null) {
        subscriptions.push({
          id: subId,
          path: normPath,
          targets,
          reviewedCommit,
          reviewedFiles,
          mode,
          exclude,
          notes,
        });
      }
    }
  }

  if (
    source === "skills-index" &&
    !subscriptions.some((sub) => sub.path === ".")
  ) {
    errors.push(
      `${filePath}: one subscription needs the path ".", or nobody hears of a new skill`,
    );
  }

  const rejections: Array<FeedRejection> = [];
  if (parsed["rejections"] !== undefined) {
    const rawRej = parsed["rejections"];
    if (!Array.isArray(rawRej)) {
      errors.push(`${filePath}: rejections must be an array of tables`);
    } else {
      const seenRejIds = new Set<string>();
      for (let i = 0; i < rawRej.length; i += 1) {
        const entry: unknown = rawRej[i];
        const prefix = `${filePath}:rejections[${String(i)}]`;
        if (!isPlainRecord(entry)) {
          errors.push(`${prefix}: expected table`);
          continue;
        }
        checkUnknownKeys(entry, REJECTION_KEYS, prefix, errors);

        const rejId =
          typeof entry["id"] === "string" && FEED_ID_PATTERN.test(entry["id"])
            ? entry["id"]
            : "";
        if (rejId === "") {
          errors.push(`${prefix}.id: must match ${FEED_ID_PATTERN.source}`);
        } else if (seenRejIds.has(rejId)) {
          errors.push(`${prefix}.id: duplicate rejection id ${rejId}`);
        } else {
          seenRejIds.add(rejId);
        }

        const commit = parseCommitHex(entry["commit"]);
        if (commit === null) {
          errors.push(
            `${prefix}.commit: expected 40-char lowercase hex commit SHA`,
          );
        }

        let rejPath: string | null = null;
        if (entry["path"] !== undefined) {
          const norm =
            typeof entry["path"] === "string"
              ? normalizeFeedRelativePath(entry["path"], true)
              : null;
          if (norm === null) {
            errors.push(`${prefix}.path: invalid relative path`);
          } else {
            rejPath = norm;
          }
        }

        const reason =
          typeof entry["reason"] === "string" &&
          entry["reason"].trim().length > 0
            ? entry["reason"].trim()
            : "";
        if (reason === "") {
          errors.push(`${prefix}.reason: must be a non-empty string`);
        }

        const recordedAt =
          typeof entry["recorded_at"] === "string" &&
          ISO_DATE_PATTERN.test(entry["recorded_at"])
            ? entry["recorded_at"]
            : "";
        if (recordedAt === "") {
          errors.push(`${prefix}.recorded_at: expected YYYY-MM-DD`);
        }

        if (
          rejId !== "" &&
          commit !== null &&
          reason !== "" &&
          recordedAt !== ""
        ) {
          rejections.push({
            id: rejId,
            commit,
            path: rejPath,
            reason,
            recordedAt,
          });
        }
      }
    }
  }

  if (errors.length > 0) {
    return { manifest: null, errors };
  }

  return {
    manifest: {
      id: feedId,
      visibility,
      filePath,
      source,
      repository,
      branch,
      kind,
      license,
      discoverSkills,
      note,
      subscriptions,
      rejections,
    },
    errors: [],
  };
}

function readFeedDirectory(
  setupDir: string,
  visibility: Visibility,
): {
  readonly feeds: ReadonlyArray<FeedManifest>;
  readonly errors: ReadonlyArray<string>;
} {
  if (!isFolder(setupDir)) {
    return {
      feeds: [],
      errors: [`${setupDir}:: the ${visibility} root does not exist`],
    };
  }
  const checkout = checkoutGivenAsRoot(setupDir, visibility);
  if (checkout !== null) {
    return { feeds: [], errors: [checkout] };
  }
  const feedsDir = path.join(setupDir, FEEDS_DIR_NAME);
  if (!fs.existsSync(feedsDir)) {
    return { feeds: [], errors: [] };
  }
  let stat: fs.Stats;
  try {
    stat = fs.statSync(feedsDir);
  } catch (error) {
    return {
      feeds: [],
      errors: [
        `${feedsDir}: cannot stat directory: ${error instanceof Error ? error.message : String(error)}`,
      ],
    };
  }
  if (!stat.isDirectory()) {
    return { feeds: [], errors: [`${feedsDir}: expected a directory`] };
  }
  let entries: Array<fs.Dirent>;
  try {
    entries = fs
      .readdirSync(feedsDir, { withFileTypes: true })
      .filter((entry) => entry.isFile() && entry.name.endsWith(".toml"))
      .sort((a, b) => compareCodeUnits(a.name, b.name));
  } catch (error) {
    return {
      feeds: [],
      errors: [
        `${feedsDir}: cannot read directory: ${error instanceof Error ? error.message : String(error)}`,
      ],
    };
  }

  const feeds: Array<FeedManifest> = [];
  const errors: Array<string> = [];
  for (const entry of entries) {
    const filePath = path.join(feedsDir, entry.name);
    let text: string;
    try {
      text = fs.readFileSync(filePath, "utf8");
    } catch (error) {
      errors.push(
        `${filePath}: cannot read feed manifest: ${error instanceof Error ? error.message : String(error)}`,
      );
      continue;
    }
    const parsed = parseFeedToml(filePath, text, visibility);
    errors.push(...parsed.errors);
    if (parsed.manifest !== null) {
      feeds.push(parsed.manifest);
    }
  }
  return { feeds, errors };
}

export function loadFeeds(roots: FeedRoots): {
  readonly feeds: ReadonlyArray<FeedManifest>;
  readonly errors: ReadonlyArray<string>;
} {
  const pub = readFeedDirectory(roots.publicSetup, "public");
  const priv =
    roots.privateSetup !== undefined
      ? readFeedDirectory(roots.privateSetup, "private")
      : { feeds: [], errors: [] };

  const errors: Array<string> = [...pub.errors, ...priv.errors];
  const byId = new Map<string, FeedManifest>();
  for (const feed of [...pub.feeds, ...priv.feeds]) {
    const existing = byId.get(feed.id);
    if (existing !== undefined) {
      errors.push(
        `duplicate feed id ${feed.id}: ${existing.filePath} and ${feed.filePath}`,
      );
    } else {
      byId.set(feed.id, feed);
    }
  }
  const feeds = [...byId.values()].sort((a, b) => compareCodeUnits(a.id, b.id));
  return { feeds, errors };
}

function isContainedRealTarget(rootDir: string, relTarget: string): boolean {
  try {
    const realRoot = fs.realpathSync(rootDir);
    const candidate = path.join(rootDir, relTarget);
    if (!fs.existsSync(candidate)) {
      return false;
    }
    const realCandidate = fs.realpathSync(candidate);
    return (
      realCandidate === realRoot ||
      realCandidate.startsWith(`${realRoot}${path.sep}`)
    );
  } catch {
    return false;
  }
}

export function auditFeeds(roots: FeedRoots): {
  readonly feeds: ReadonlyArray<FeedManifest>;
  readonly errors: ReadonlyArray<string>;
} {
  const loaded = loadFeeds(roots);
  const errors: Array<string> = [...loaded.errors];
  const publicRepoRoot = path.dirname(path.resolve(roots.publicSetup));
  const privateRepoRoot =
    roots.privateSetup !== undefined
      ? path.dirname(path.resolve(roots.privateSetup))
      : null;

  for (const feed of loaded.feeds) {
    for (const sub of feed.subscriptions) {
      for (const target of sub.targets) {
        const existsPublic = isContainedRealTarget(publicRepoRoot, target);
        const existsPrivate =
          privateRepoRoot !== null &&
          isContainedRealTarget(privateRepoRoot, target);
        if (feed.visibility === "public" && !existsPublic) {
          errors.push(
            `${feed.filePath}:${sub.id}: public feed target not found in public checkout: ${target}`,
          );
        } else if (
          feed.visibility === "private" &&
          !existsPublic &&
          !existsPrivate
        ) {
          errors.push(
            `${feed.filePath}:${sub.id}: target not found in public or private checkout: ${target}`,
          );
        }
      }
    }
  }

  return { feeds: loaded.feeds, errors };
}

function globToRegex(pattern: string): RegExp {
  let out = "^";
  let i = 0;
  while (i < pattern.length) {
    if (pattern.startsWith("**/", i)) {
      out += "(?:.*/)?";
      i += 3;
      continue;
    }
    if (pattern.slice(i) === "/**") {
      out += "(?:/.*)?";
      i += 3;
      continue;
    }
    if (pattern.startsWith("**", i)) {
      out += ".*";
      i += 2;
      continue;
    }
    const ch = pattern[i] ?? "";
    if (ch === "*") {
      out += "[^/]*";
    } else if (ch === "?") {
      out += "[^/]";
    } else {
      out += ch.replace(/[.+^${}()|[\]\\]/gu, "\\$&");
    }
    i += 1;
  }
  out += "$";
  return new RegExp(out, "u");
}

export function matchesExcludePattern(
  filePath: string,
  pattern: string,
): boolean {
  const normFile = toPosixPath(filePath).replace(/^\/+/u, "");
  const normPattern = pattern.replace(/\/+$/u, "");
  if (normPattern.endsWith("/**")) {
    const prefix = normPattern.slice(0, -3);
    if (!prefix.includes("*") && !prefix.includes("?")) {
      return normFile === prefix || normFile.startsWith(`${prefix}/`);
    }
  }
  if (!normPattern.includes("*") && !normPattern.includes("?")) {
    return normFile === normPattern || normFile.startsWith(`${normPattern}/`);
  }
  return globToRegex(normPattern).test(normFile);
}

export function isExcludedPath(
  filePath: string,
  subPath: string,
  excludes: ReadonlyArray<string>,
): boolean {
  const normFile = toPosixPath(filePath);
  const relToSub =
    subPath !== "." && normFile.startsWith(`${subPath}/`)
      ? normFile.slice(subPath.length + 1)
      : normFile;
  return excludes.some(
    (pattern) =>
      matchesExcludePattern(normFile, pattern) ||
      matchesExcludePattern(relToSub, pattern),
  );
}

export function parseGitNumstatBinary(output: string): ReadonlySet<string> {
  const binary = new Set<string>();
  if (output.includes("\0")) {
    const tokens = output.split("\0");
    let i = 0;
    while (i < tokens.length) {
      const token = tokens[i];
      if (token === undefined || token === "") {
        i += 1;
        continue;
      }
      const parts = token.split("\t");
      const added = parts[0] ?? "";
      const deleted = parts[1] ?? "";
      const inlinePath = parts[2] ?? "";
      if (inlinePath !== "") {
        if (added === "-" && deleted === "-") {
          binary.add(inlinePath);
        }
        i += 1;
      } else {
        // Rename/copy format under -z: "<add>\t<del>\t\0<old>\0<new>\0"
        const newPath = tokens[i + 2] ?? "";
        if (added === "-" && deleted === "-" && newPath !== "") {
          binary.add(newPath);
        }
        i += 3;
      }
    }
    return binary;
  }
  for (const rawLine of output.split(/\r?\n/u)) {
    if (rawLine === "") continue;
    const parts = rawLine.split("\t");
    const added = parts[0] ?? "";
    const deleted = parts[1] ?? "";
    const filePath = parts[2] ?? "";
    if (added === "-" && deleted === "-" && filePath !== "") {
      binary.add(filePath);
    }
  }
  return binary;
}

export function parseGitRawDiff(
  output: string,
  binaryPaths: ReadonlySet<string> = new Set(),
): ReadonlyArray<FeedChangedFile> {
  const results: Array<FeedChangedFile> = [];
  if (output.includes("\0")) {
    const tokens = output.split("\0");
    let i = 0;
    while (i < tokens.length) {
      const header = tokens[i];
      if (header === undefined || !header.startsWith(":")) {
        i += 1;
        continue;
      }
      const meta = header.slice(1).split(/\s+/u);
      const oldMode = meta[0] ?? "";
      const newMode = meta[1] ?? "";
      const status = meta[4] ?? "";
      const isPair = status.startsWith("R") || status.startsWith("C");
      const filePath = isPair ? (tokens[i + 2] ?? "") : (tokens[i + 1] ?? "");
      i += isPair ? 3 : 2;
      if (filePath === "") continue;
      const modeChanged =
        oldMode !== "000000" && newMode !== "000000" && oldMode !== newMode;
      results.push({
        status,
        path: filePath,
        oldMode,
        newMode,
        modeChanged,
        isBinary: binaryPaths.has(filePath),
      });
    }
    return results;
  }
  for (const rawLine of output.split(/\r?\n/u)) {
    const line = rawLine.trim();
    if (!line.startsWith(":")) continue;
    const tabIdx = line.indexOf("\t");
    if (tabIdx === -1) continue;
    const meta = line.slice(1, tabIdx).split(/\s+/u);
    const paths = line.slice(tabIdx + 1).split("\t");
    const oldMode = meta[0] ?? "";
    const newMode = meta[1] ?? "";
    const status = meta[4] ?? "";
    const filePath = paths[paths.length - 1] ?? "";
    if (filePath === "") continue;
    const modeChanged =
      oldMode !== "000000" && newMode !== "000000" && oldMode !== newMode;
    results.push({
      status,
      path: filePath,
      oldMode,
      newMode,
      modeChanged,
      isBinary: binaryPaths.has(filePath),
    });
  }
  return results;
}

export function extractFrontmatterBlock(content: string): {
  readonly present: boolean;
  readonly raw: string;
} {
  const normalized = content.replace(/^\uFEFF/u, "").replace(/\r\n/gu, "\n");
  if (!normalized.startsWith("---\n") && normalized !== "---") {
    return { present: false, raw: "" };
  }
  const lines = normalized.split("\n");
  for (let i = 1; i < lines.length; i += 1) {
    const line = lines[i];
    if (line === "---" || line === "...") {
      return {
        present: true,
        raw: lines.slice(0, i + 1).join("\n"),
      };
    }
  }
  return { present: true, raw: normalized };
}

export function hasSkillFrontmatterChanged(
  beforeContent: string | null,
  afterContent: string | null,
): boolean {
  if (beforeContent === null || afterContent === null) {
    return true;
  }
  const before = extractFrontmatterBlock(beforeContent);
  const after = extractFrontmatterBlock(afterContent);
  return before.present !== after.present || before.raw !== after.raw;
}

export function extractDiscoveredSkills(
  nameStatusOutput: string,
  watchedPaths: ReadonlyArray<string>,
  excludes: ReadonlyArray<string>,
): ReadonlyArray<DiscoveredSkillChange> {
  const out: Array<DiscoveredSkillChange> = [];
  const candidates: Array<readonly ["added" | "removed", string]> = [];

  if (nameStatusOutput.includes("\0")) {
    const tokens = nameStatusOutput.split("\0");
    let i = 0;
    while (i < tokens.length) {
      const status = tokens[i];
      if (status === undefined || status === "") {
        i += 1;
        continue;
      }
      if (status.startsWith("R") || status.startsWith("C")) {
        const first = tokens[i + 1];
        const second = tokens[i + 2];
        if (
          status.startsWith("R") &&
          first !== undefined &&
          second !== undefined
        ) {
          candidates.push(["removed", first], ["added", second]);
        } else if (status.startsWith("C") && second !== undefined) {
          candidates.push(["added", second]);
        }
        i += 3;
      } else {
        const first = tokens[i + 1];
        if (status.startsWith("A") && first !== undefined) {
          candidates.push(["added", first]);
        } else if (status.startsWith("D") && first !== undefined) {
          candidates.push(["removed", first]);
        }
        i += 2;
      }
    }
  } else {
    for (const line of nameStatusOutput.split(/\r?\n/u)) {
      if (line.trim() === "") continue;
      const parts = line.split("\t");
      const status = parts[0] ?? "";
      const first = parts[1];
      const second = parts[parts.length - 1];
      if (status.startsWith("A") && first !== undefined) {
        candidates.push(["added", first]);
      } else if (status.startsWith("D") && first !== undefined) {
        candidates.push(["removed", first]);
      } else if (
        status.startsWith("R") &&
        first !== undefined &&
        second !== undefined
      ) {
        candidates.push(["removed", first], ["added", second]);
      }
    }
  }

  for (const [change, candidate] of candidates) {
    if (path.posix.basename(candidate) !== "SKILL.md") continue;
    if (excludes.some((pat) => matchesExcludePattern(candidate, pat))) {
      continue;
    }
    const alreadyWatched = watchedPaths.some(
      (wp) => wp === "." || candidate === wp || candidate.startsWith(`${wp}/`),
    );
    if (!alreadyWatched) {
      out.push({ change, path: candidate });
    }
  }
  return out;
}

const runGitCmd = Effect.fn("runFeedGit")(function* (
  args: ReadonlyArray<string>,
  options?: {
    readonly cwd?: string | undefined;
    readonly timeoutMs?: number | undefined;
  },
) {
  const runner = yield* CommandRunner;
  const timeoutMs = options?.timeoutMs ?? GIT_FETCH_TIMEOUT_MS;
  const result = yield* runner
    .run({
      cmd: [...GIT_BASE_ARGS, ...args],
      ...(options?.cwd !== undefined ? { cwd: options.cwd } : {}),
    })
    .pipe(
      Effect.timeout(Duration.millis(timeoutMs)),
      Effect.mapError(
        (error) =>
          new FeedError({
            message: `git ${args[0] ?? ""} failed: ${error instanceof Error ? error.message : String(error)}`,
          }),
      ),
    );
  if (result.exitCode !== 0) {
    return yield* new FeedError({
      message: `git ${args[0] ?? ""} exited ${String(result.exitCode)}: ${result.stderr.trim() || result.stdout.trim()}`,
    });
  }
  return result.stdout;
});

const resolveRemoteHead = Effect.fn("resolveRemoteHead")(function* (
  repository: string,
  branch: string | null,
) {
  const ref = branch !== null ? `refs/heads/${branch}` : "HEAD";
  const stdout = yield* runGitCmd(["ls-remote", "--", repository, ref], {
    timeoutMs: LS_REMOTE_TIMEOUT_MS,
  });
  const matches = stdout
    .split(/\r?\n/u)
    .filter((line) => line.includes("\t"))
    .map((line) => {
      const idx = line.indexOf("\t");
      return [line.slice(0, idx), line.slice(idx + 1)] as const;
    })
    .filter(([, name]) => name === ref)
    .map(([sha]) => sha);
  const sha = matches[0];
  if (matches.length !== 1 || sha === undefined || !COMMIT_PATTERN.test(sha)) {
    return yield* new FeedError({
      message: `git ls-remote ${repository} ${ref} returned unexpected output: ${jsonText(stdout.trim())}`,
    });
  }
  return sha;
});

const comparePreviousDiff = Effect.fn("comparePreviousDiff")(function* (
  previousDir: string | undefined,
  relDiffName: string,
  diffBytes: Uint8Array,
): Effect.fn.Return<FeedDiffDelta, FeedError> {
  if (previousDir === undefined) return null;
  const prevPath = path.join(previousDir, "diffs", relDiffName);
  return yield* Effect.try({
    try: (): FeedDiffDelta => {
      if (!fs.existsSync(prevPath)) return "new";
      const prevBytes = fs.readFileSync(prevPath);
      return Buffer.from(diffBytes).equals(prevBytes) ? "same" : "changed";
    },
    catch: (error) =>
      new FeedError({
        message: `cannot read previous diff ${prevPath}: ${error instanceof Error ? error.message : String(error)}`,
      }),
  });
});

function repoSlug(repository: string): string {
  const cleaned = repository
    .replace(/^https?:\/\/github\.com\//u, "")
    .replace(/\.git$/u, "")
    .replace(/[^A-Za-z0-9_.-]+/gu, "__")
    .replace(/^_+|_+$/gu, "");
  return cleaned.length > 0 && cleaned.length <= 80 ? cleaned : "repo";
}

export function buildFeedPlan(scan: FeedScanReport): FeedPlan {
  const counts: Record<FeedTriageAction, number> = {
    "up-to-date": 0,
    "no-op": 0,
    "auto-merge-candidate": 0,
    "decision-required": 0,
    error: 0,
  };
  const items: Array<FeedPlanItem> = [];

  for (const sub of scan.subscriptions) {
    let action: FeedTriageAction;
    const reasons: Array<string> = [];

    if (sub.status === "error") {
      action = "error";
      reasons.push(sub.error ?? "upstream scan failed");
    } else if (sub.status === "same") {
      action = "up-to-date";
    } else if (
      sub.changedFiles.length === 0 &&
      sub.discoveredSkills.length === 0
    ) {
      action = "no-op";
      reasons.push("upstream moved with zero changes inside watched path");
    } else {
      if (sub.mode === "discovery") {
        reasons.push("discovery feed requires human triage");
      }
      if (sub.discoveredSkills.length > 0) {
        reasons.push(
          `${String(sub.discoveredSkills.length)} SKILL.md file(s) added or removed`,
        );
      }
      const nonModify = sub.changedFiles.filter((f) => f.status !== "M");
      if (nonModify.length > 0) {
        reasons.push(
          `contains non-modification file changes (${nonModify.map((f) => `${f.status}:${f.path}`).join(", ")})`,
        );
      }
      const nonMarkdown = sub.changedFiles.filter(
        (f) => !f.path.toLowerCase().endsWith(".md"),
      );
      if (nonMarkdown.length > 0) {
        reasons.push(
          `modifies non-Markdown file(s) (${nonMarkdown.map((f) => f.path).join(", ")})`,
        );
      }
      const nonRegularMode = sub.changedFiles.filter(
        (f) => f.oldMode !== "100644" || f.newMode !== "100644",
      );
      if (nonRegularMode.length > 0) {
        reasons.push(
          `uses non-regular file mode on ${nonRegularMode.map((f) => `${f.path} (${f.oldMode}->${f.newMode})`).join(", ")}`,
        );
      }
      const binaryFiles = sub.changedFiles.filter((f) => f.isBinary);
      if (binaryFiles.length > 0) {
        reasons.push(
          `contains binary file change(s) (${binaryFiles.map((f) => f.path).join(", ")})`,
        );
      }
      if (sub.frontmatterChanged) {
        reasons.push("changes SKILL.md frontmatter metadata/triggers");
      }
      if (reasons.length === 0) {
        action = "auto-merge-candidate";
        reasons.push(
          "modified Markdown files only; eligible for 4-condition gate + independent READY review by another model family than the author's",
        );
      } else {
        action = "decision-required";
      }
    }

    counts[action] += 1;
    items.push({
      feedId: sub.feedId,
      subscriptionId: sub.subscriptionId,
      visibility: sub.visibility,
      repository: sub.repository,
      path: sub.path,
      targets: sub.targets,
      mode: sub.mode,
      reviewedCommit: sub.reviewedCommit,
      headCommit: sub.headCommit,
      action,
      reasons,
      changedFiles: sub.changedFiles,
      frontmatterChanged: sub.frontmatterChanged,
      diffFile: sub.diffFile,
      diffBytes: sub.diffBytes,
      previous: sub.previous,
      discoveredSkills: sub.discoveredSkills,
      rejections: sub.rejections,
    });
  }

  return {
    generatedAt: scan.retrievedAt,
    counts,
    items,
  };
}

/** Whether a subscription to a site watches a file of its list. */
function isWatched(
  file: string,
  subPath: string,
  excludes: ReadonlyArray<string>,
): boolean {
  return (
    (subPath === "." || file.startsWith(`${subPath}/`)) &&
    !isExcludedPath(file, subPath, excludes)
  );
}

function watchedFiles(
  sub: FeedSubscription,
  listed: ReadonlyMap<string, IndexedSkillFile>,
): ReadonlyMap<string, IndexedSkillFile> {
  return new Map(
    [...listed].filter(([file]) => isWatched(file, sub.path, sub.exclude)),
  );
}

function checksumsOf(
  files: ReadonlyMap<string, IndexedSkillFile>,
): SkillChecksums {
  return Object.fromEntries(
    [...files].map(([file, { sha256 }]) => [file, sha256]),
  );
}

/** What changed on a site since somebody looked. It names addresses and holds no text of the site. The checksums are in it
 * so that the next scan sees a second change of the same file. */
function compareSkillFiles(
  reviewed: SkillChecksums,
  current: ReadonlyMap<string, IndexedSkillFile>,
): {
  readonly changedFiles: ReadonlyArray<FeedChangedFile>;
  readonly summary: string;
} {
  const changedFiles: Array<FeedChangedFile> = [];
  const lines: Array<string> = [];
  const files = [...new Set([...Object.keys(reviewed), ...current.keys()])];
  for (const file of files.sort(compareCodeUnits)) {
    const before = reviewed[file];
    const now = current.get(file);
    if (before === now?.sha256) continue;
    const [status, line] =
      now === undefined
        ? ["D", `gone: ${file} (was ${before})`]
        : before === undefined
          ? ["A", `new: ${file} ${now.url} (${now.sha256})`]
          : ["M", `changed: ${file} ${now.url} (${before} -> ${now.sha256})`];
    lines.push(line);
    changedFiles.push({
      status,
      path: file,
      oldMode: before === undefined ? "000000" : "100644",
      newMode: now === undefined ? "000000" : "100644",
      modeChanged: false,
      isBinary: false,
    });
  }
  const summary =
    lines.length === 0
      ? ""
      : `The site's list has only checksums, so read each file at its address.\n${lines.join("\n")}\n`;
  return { changedFiles, summary };
}

const scanSkillsSite = Effect.fn("scanSkillsSite")(function* (
  feed: FeedManifest,
  options: FeedScanOptions,
) {
  const list = yield* Effect.result(readSkillsIndex(feed.repository));
  return yield* Effect.forEach(
    feed.subscriptions,
    Effect.fnUntraced(function* (sub) {
      const unchanged: FeedSubscriptionScan = {
        feedId: feed.id,
        subscriptionId: sub.id,
        visibility: feed.visibility,
        repository: feed.repository,
        branch: null,
        path: sub.path,
        targets: sub.targets,
        mode: sub.mode,
        reviewedCommit: sub.reviewedCommit,
        headCommit: sub.reviewedCommit,
        status: "same",
        error: null,
        changedFiles: [],
        frontmatterChanged: false,
        diffFile: null,
        diffBytes: 0,
        previous: null,
        discoveredSkills: [],
        rejections: feed.rejections,
      };
      if (Result.isFailure(list)) {
        return {
          ...unchanged,
          headCommit: null,
          status: "error" as const,
          error: list.failure.message,
        };
      }
      const current = watchedFiles(sub, list.success);
      const headCommit = checksumsId(checksumsOf(current));
      if (headCommit === sub.reviewedCommit) return unchanged;
      const { changedFiles, summary } = compareSkillFiles(
        sub.reviewedFiles ?? {},
        current,
      );
      const bytes = new TextEncoder().encode(summary);
      const name = `${feed.id}--${sub.id}.diff`;
      // Before the file is saved, because both folders can be the same one.
      const previous = yield* comparePreviousDiff(
        options.previousDir,
        name,
        bytes,
      );
      return {
        ...unchanged,
        headCommit,
        status: "behind" as const,
        changedFiles,
        diffFile: yield* saveDiff(options.outDir, name, bytes),
        diffBytes: bytes.byteLength,
        previous,
      };
    }),
    { concurrency: 1 },
  );
});

const saveDiff = Effect.fn("saveDiff")(function* (
  outDir: string | undefined,
  name: string,
  bytes: Uint8Array,
) {
  if (outDir === undefined) return null;
  const file = path.join(outDir, "diffs", name);
  yield* (yield* AtomicFs).writeAtomicBytes(file, bytes).pipe(
    Effect.mapError(
      (err) =>
        new FeedError({
          message: `failed to write diff ${file}: ${err.message}`,
        }),
    ),
  );
  return file;
});

export const scanFeeds = Effect.fn("scanFeeds")(function* (
  options: FeedScanOptions,
) {
  const atomicFs = yield* AtomicFs;
  const loaded = loadFeeds(options);
  if (loaded.errors.length > 0) {
    return yield* new FeedError({
      message: `feed validation failed:\n${loaded.errors.join("\n")}`,
    });
  }

  const selectedFeeds =
    options.feedId !== undefined
      ? loaded.feeds.filter((f) => f.id === options.feedId)
      : loaded.feeds;
  if (options.feedId !== undefined && selectedFeeds.length === 0) {
    return yield* new FeedError({
      message: `unknown feed id: ${options.feedId}`,
    });
  }

  const uniqueRemotes = new Map<
    string,
    { readonly repository: string; readonly branch: string | null }
  >();
  const gitFeeds = selectedFeeds.filter((feed) => feed.source === "git");
  for (const feed of gitFeeds) {
    uniqueRemotes.set(`${feed.repository}\0${feed.branch ?? ""}`, {
      repository: feed.repository,
      branch: feed.branch,
    });
  }

  const remoteList = [...uniqueRemotes.entries()].sort(([a], [b]) =>
    compareCodeUnits(a, b),
  );
  interface RemoteHeadOutcome {
    readonly key: string;
    readonly head: Commit | null;
    readonly error: string | null;
  }

  const headResults = yield* Effect.forEach(
    remoteList,
    ([key, remote]): Effect.Effect<RemoteHeadOutcome, never, CommandRunner> =>
      resolveRemoteHead(remote.repository, remote.branch).pipe(
        Effect.map((head): RemoteHeadOutcome => ({ key, head, error: null })),
        Effect.catch((err) =>
          Effect.succeed<RemoteHeadOutcome>({
            key,
            head: null,
            error: err.message,
          }),
        ),
      ),
    { concurrency: LS_REMOTE_CONCURRENCY },
  );
  const headMap = new Map(headResults.map((r) => [r.key, r]));

  interface BehindWork {
    readonly feed: FeedManifest;
    readonly sub: FeedSubscription;
    readonly head: Commit;
  }

  const behindByRepo = new Map<string, Array<BehindWork>>();
  const sites = yield* Effect.forEach(
    selectedFeeds.filter((feed) => feed.source === "skills-index"),
    (feed) => scanSkillsSite(feed, options),
    { concurrency: REPO_FETCH_CONCURRENCY },
  );
  const results: Array<FeedSubscriptionScan> = sites.flat();

  for (const feed of gitFeeds) {
    const resolved = headMap.get(`${feed.repository}\0${feed.branch ?? ""}`);
    for (const sub of feed.subscriptions) {
      if (resolved === undefined || resolved.head === null) {
        results.push({
          feedId: feed.id,
          subscriptionId: sub.id,
          visibility: feed.visibility,
          repository: feed.repository,
          branch: feed.branch,
          path: sub.path,
          targets: sub.targets,
          mode: sub.mode,
          reviewedCommit: sub.reviewedCommit,
          headCommit: null,
          status: "error",
          error: resolved?.error ?? "failed to resolve upstream HEAD",
          changedFiles: [],
          frontmatterChanged: false,
          diffFile: null,
          diffBytes: 0,
          previous: null,
          discoveredSkills: [],
          rejections: feed.rejections,
        });
      } else if (resolved.head === sub.reviewedCommit) {
        results.push({
          feedId: feed.id,
          subscriptionId: sub.id,
          visibility: feed.visibility,
          repository: feed.repository,
          branch: feed.branch,
          path: sub.path,
          targets: sub.targets,
          mode: sub.mode,
          reviewedCommit: sub.reviewedCommit,
          headCommit: resolved.head,
          status: "same",
          error: null,
          changedFiles: [],
          frontmatterChanged: false,
          diffFile: null,
          diffBytes: 0,
          previous: null,
          discoveredSkills: [],
          rejections: feed.rejections,
        });
      } else {
        const list = behindByRepo.get(feed.repository) ?? [];
        list.push({ feed, sub, head: resolved.head });
        behindByRepo.set(feed.repository, list);
      }
    }
  }

  if (behindByRepo.size > 0) {
    const fetchedScans = yield* Effect.acquireUseRelease(
      Effect.sync(() =>
        fs.mkdtempSync(path.join(os.tmpdir(), "dotfiles-feeds-")),
      ),
      (tmpRoot) =>
        Effect.forEach(
          [...behindByRepo.entries()],
          ([repository, workItems], index) =>
            Effect.gen(function* () {
              const bareDir = path.join(
                tmpRoot,
                `${String(index)}-${repoSlug(repository)}.git`,
              );
              const makeSubError = (
                item: BehindWork,
                message: string,
              ): FeedSubscriptionScan => ({
                feedId: item.feed.id,
                subscriptionId: item.sub.id,
                visibility: item.feed.visibility,
                repository: item.feed.repository,
                branch: item.feed.branch,
                path: item.sub.path,
                targets: item.sub.targets,
                mode: item.sub.mode,
                reviewedCommit: item.sub.reviewedCommit,
                headCommit: item.head,
                status: "error",
                error: message,
                changedFiles: [],
                frontmatterChanged: false,
                diffFile: null,
                diffBytes: 0,
                previous: null,
                discoveredSkills: [],
                rejections: item.feed.rejections,
              });

              const fetchResult = yield* Effect.gen(function* () {
                yield* runGitCmd(["init", "--bare", bareDir]);
                yield* runGitCmd(["remote", "add", "origin", repository], {
                  cwd: bareDir,
                });
                const commits = [
                  ...new Set(
                    workItems.flatMap((w) => [w.sub.reviewedCommit, w.head]),
                  ),
                ].sort(compareCodeUnits);
                const refs = [
                  ...new Set(
                    workItems.map((w) =>
                      w.feed.branch !== null
                        ? `refs/heads/${w.feed.branch}`
                        : "HEAD",
                    ),
                  ),
                ].sort(compareCodeUnits);
                yield* runGitCmd(
                  [
                    "fetch",
                    "--quiet",
                    "--depth=1",
                    "--filter=blob:none",
                    "origin",
                    ...commits,
                  ],
                  { cwd: bareDir },
                ).pipe(
                  Effect.catch(() =>
                    runGitCmd(["fetch", "--quiet", "origin", ...refs], {
                      cwd: bareDir,
                    }),
                  ),
                );
              }).pipe(Effect.result);

              if (Result.isFailure(fetchResult)) {
                return workItems.map((item) =>
                  makeSubError(item, fetchResult.failure.message),
                );
              }

              const repoResults: Array<FeedSubscriptionScan> = [];
              const discoveryCache = new Map<
                string,
                ReadonlyArray<DiscoveredSkillChange>
              >();

              for (const item of workItems) {
                const subOutcome = yield* Effect.gen(function* () {
                  const pathArgs =
                    item.sub.path === "." ? [] : ["--", item.sub.path];
                  const rawOut = yield* runGitCmd(
                    [
                      "--literal-pathspecs",
                      "-c",
                      "core.quotePath=false",
                      "diff",
                      "--raw",
                      "--no-renames",
                      "-z",
                      item.sub.reviewedCommit,
                      item.head,
                      ...pathArgs,
                    ],
                    { cwd: bareDir },
                  );
                  const numstatOut = yield* runGitCmd(
                    [
                      "--literal-pathspecs",
                      "-c",
                      "core.quotePath=false",
                      "diff",
                      "--numstat",
                      "--no-renames",
                      "-z",
                      item.sub.reviewedCommit,
                      item.head,
                      ...pathArgs,
                    ],
                    { cwd: bareDir },
                  );
                  const binaryPaths = parseGitNumstatBinary(numstatOut);
                  const changedFiles = parseGitRawDiff(
                    rawOut,
                    binaryPaths,
                  ).filter(
                    (f) =>
                      !isExcludedPath(f.path, item.sub.path, item.sub.exclude),
                  );

                  let diffText = "";
                  if (changedFiles.length > 0) {
                    diffText = yield* runGitCmd(
                      [
                        "--literal-pathspecs",
                        "-c",
                        "core.quotePath=false",
                        "diff",
                        "--no-color",
                        "--no-ext-diff",
                        "--no-textconv",
                        item.sub.reviewedCommit,
                        item.head,
                        "--",
                        ...changedFiles.map((f) => f.path),
                      ],
                      { cwd: bareDir },
                    );
                  }

                  let frontmatterChanged = false;
                  for (const changed of changedFiles) {
                    if (path.posix.basename(changed.path) !== "SKILL.md") {
                      continue;
                    }
                    if (
                      changed.status !== "M" ||
                      changed.isBinary ||
                      changed.oldMode !== "100644" ||
                      changed.newMode !== "100644"
                    ) {
                      frontmatterChanged = true;
                      break;
                    }
                    const beforeText = yield* runGitCmd(
                      ["show", `${item.sub.reviewedCommit}:${changed.path}`],
                      { cwd: bareDir },
                    );
                    const afterText = yield* runGitCmd(
                      ["show", `${item.head}:${changed.path}`],
                      { cwd: bareDir },
                    );
                    if (hasSkillFrontmatterChanged(beforeText, afterText)) {
                      frontmatterChanged = true;
                      break;
                    }
                  }

                  let discoveredSkills: ReadonlyArray<DiscoveredSkillChange> =
                    [];
                  if (item.feed.discoverSkills) {
                    const cacheKey = `${item.feed.id}\0${item.sub.reviewedCommit}\0${item.head}`;
                    const cached = discoveryCache.get(cacheKey);
                    if (cached !== undefined) {
                      discoveredSkills = cached;
                    } else {
                      const nsOut = yield* runGitCmd(
                        [
                          "--literal-pathspecs",
                          "-c",
                          "core.quotePath=false",
                          "diff",
                          "--name-status",
                          "--no-renames",
                          "-z",
                          item.sub.reviewedCommit,
                          item.head,
                        ],
                        { cwd: bareDir },
                      );
                      const watchedPaths = item.feed.subscriptions.map(
                        (s) => s.path,
                      );
                      const scopedExcludes = item.feed.subscriptions.flatMap(
                        (s) =>
                          s.exclude.map((pattern) =>
                            s.path === "." ? pattern : `${s.path}/${pattern}`,
                          ),
                      );
                      discoveredSkills = extractDiscoveredSkills(
                        nsOut,
                        watchedPaths,
                        scopedExcludes,
                      );
                      discoveryCache.set(cacheKey, discoveredSkills);
                    }
                  }

                  const diffBytesBuf = new TextEncoder().encode(diffText);
                  const relDiffName = `${item.feed.id}--${item.sub.id}.diff`;
                  const previous = yield* comparePreviousDiff(
                    options.previousDir,
                    relDiffName,
                    diffBytesBuf,
                  );

                  return {
                    diffBytesBuf,
                    relDiffName,
                    previous,
                    changedFiles,
                    frontmatterChanged,
                    discoveredSkills,
                  };
                }).pipe(Effect.result);

                if (Result.isFailure(subOutcome)) {
                  repoResults.push(
                    makeSubError(item, subOutcome.failure.message),
                  );
                  continue;
                }

                const ok = subOutcome.success;
                const savedDiffPath = yield* saveDiff(
                  options.outDir,
                  ok.relDiffName,
                  ok.diffBytesBuf,
                );

                repoResults.push({
                  feedId: item.feed.id,
                  subscriptionId: item.sub.id,
                  visibility: item.feed.visibility,
                  repository: item.feed.repository,
                  branch: item.feed.branch,
                  path: item.sub.path,
                  targets: item.sub.targets,
                  mode: item.sub.mode,
                  reviewedCommit: item.sub.reviewedCommit,
                  headCommit: item.head,
                  status: "behind",
                  error: null,
                  changedFiles: ok.changedFiles,
                  frontmatterChanged: ok.frontmatterChanged,
                  diffFile: savedDiffPath,
                  diffBytes: ok.diffBytesBuf.byteLength,
                  previous: ok.previous,
                  discoveredSkills: ok.discoveredSkills,
                  rejections: item.feed.rejections,
                });
              }

              return repoResults;
            }),
          { concurrency: REPO_FETCH_CONCURRENCY },
        ),
      (tmpRoot) =>
        Effect.sync(() => {
          fs.rmSync(tmpRoot, { recursive: true, force: true });
        }),
    );

    for (const batch of fetchedScans) {
      results.push(...batch);
    }
  }

  results.sort((a, b) => {
    const byFeed = compareCodeUnits(a.feedId, b.feedId);
    return byFeed !== 0
      ? byFeed
      : compareCodeUnits(a.subscriptionId, b.subscriptionId);
  });

  const scan: FeedScanReport = {
    retrievedAt: DateTime.formatIso(yield* DateTime.now),
    feedsCount: selectedFeeds.length,
    subscriptions: results,
  };
  const plan = buildFeedPlan(scan);

  if (options.outDir !== undefined) {
    yield* atomicFs.writeAtomicText(
      path.join(options.outDir, "feed-scan.json"),
      `${jsonText(scan, 2)}\n`,
    );
    yield* atomicFs.writeAtomicText(
      path.join(options.outDir, "feed-plan.json"),
      `${jsonText(plan, 2)}\n`,
    );
  }

  return { scan, plan };
});

/** JSON leaves DEL as it is, and TOML allows it only escaped. */
function tomlString(value: string): string {
  return jsonText(value).replaceAll("\u007f", String.raw`\u007F`);
}

function tomlStringArray(values: ReadonlyArray<string>): string {
  if (values.length === 0) return "[]";
  return `[${values.map(tomlString).join(", ")}]`;
}

export function renderFeedManifest(manifest: FeedManifest): string {
  const lines: Array<string> = [];
  if (manifest.visibility === "public") {
    lines.push("public = true");
  }
  if (manifest.source !== "git") {
    lines.push(`source = ${tomlString(manifest.source)}`);
  }
  lines.push(`repository = ${tomlString(manifest.repository)}`);
  if (manifest.branch !== null) {
    lines.push(`branch = ${tomlString(manifest.branch)}`);
  }
  lines.push(`kind = ${tomlString(manifest.kind)}`);
  if (manifest.license !== null) {
    lines.push(`license = ${tomlString(manifest.license)}`);
  }
  lines.push(`discover_skills = ${manifest.discoverSkills ? "true" : "false"}`);
  if (manifest.note !== "") {
    lines.push(`note = ${tomlString(manifest.note)}`);
  }

  for (const sub of manifest.subscriptions) {
    lines.push("");
    lines.push("[[subscriptions]]");
    lines.push(`id = ${tomlString(sub.id)}`);
    lines.push(`path = ${tomlString(sub.path)}`);
    if (sub.targets.length > 0) {
      lines.push(`targets = ${tomlStringArray(sub.targets)}`);
    }
    if (sub.reviewedFiles === null) {
      lines.push(`reviewed_commit = ${tomlString(sub.reviewedCommit)}`);
    }
    lines.push(`mode = ${tomlString(sub.mode)}`);
    if (sub.exclude.length > 0) {
      lines.push(`exclude = ${tomlStringArray(sub.exclude)}`);
    }
    if (sub.notes !== "") {
      lines.push(`notes = ${tomlString(sub.notes)}`);
    }
    if (sub.reviewedFiles !== null) {
      lines.push("", "[subscriptions.reviewed_files]");
      for (const [file, checksum] of Object.entries(sub.reviewedFiles)) {
        lines.push(`${tomlString(file)} = ${tomlString(checksum)}`);
      }
    }
  }

  for (const rej of manifest.rejections) {
    lines.push("");
    lines.push("[[rejections]]");
    lines.push(`id = ${tomlString(rej.id)}`);
    lines.push(`commit = ${tomlString(rej.commit)}`);
    if (rej.path !== null) {
      lines.push(`path = ${tomlString(rej.path)}`);
    }
    lines.push(`reason = ${tomlString(rej.reason)}`);
    lines.push(`recorded_at = ${tomlString(rej.recordedAt)}`);
  }

  return `${lines.join("\n")}\n`;
}

const findFeed = Effect.fn("findFeed")(function* (input: MarkReviewedInput) {
  const loaded = loadFeeds(input);
  if (loaded.errors.length > 0) {
    return yield* new FeedError({
      message: `feed validation failed:\n${loaded.errors.join("\n")}`,
    });
  }

  const feed = loaded.feeds.find((f) => f.id === input.feedId);
  if (feed === undefined) {
    return yield* new FeedError({
      message: `unknown feed id: ${input.feedId}`,
    });
  }
  return feed;
});

/** Saves what was looked at. A site's list is read before the lock, so that nobody waits for the network. */
export const markFeedReviewed = Effect.fn("markFeedReviewed")(function* (
  input: MarkReviewedInput,
) {
  const lock = yield* ProcessLock;
  const commit = parseCommitHex(input.commit);
  if (commit === null) {
    return yield* new FeedError({
      message: `invalid commit SHA: ${jsonText(input.commit)} (expected 40-char lowercase hex)`,
    });
  }
  const feed = yield* findFeed(input);
  const listed =
    feed.source === "skills-index"
      ? yield* readSkillsIndex(feed.repository)
      : null;
  const lockPath = path.join(
    os.tmpdir(),
    `dotfiles-feed-${new Bun.CryptoHasher("sha256").update(path.resolve(feed.filePath)).digest("hex").slice(0, 16)}.lock`,
  );
  return yield* lock
    .withLock(lockPath, saveReviewed(input, commit, feed, listed))
    .pipe(
      Effect.retry({
        schedule: Schedule.spaced("50 millis"),
        times: 200,
        while: Predicate.isTagged("LockHeldError"),
      }),
    );
});

const saveReviewed = Effect.fn("saveReviewed")(function* (
  input: MarkReviewedInput,
  commit: Commit,
  asRead: FeedManifest,
  listed: ReadonlyMap<string, IndexedSkillFile> | null,
) {
  const atomicFs = yield* AtomicFs;
  // Read again under the lock, because another review or an edit can have been saved meanwhile.
  const feed = yield* findFeed(input);
  if (feed.source !== asRead.source || feed.repository !== asRead.repository) {
    return yield* new FeedError({
      message: `${feed.filePath} got another source while its list was read · run this again`,
    });
  }

  const isMatch = (sub: FeedSubscription) =>
    input.subscriptionId === undefined || sub.id === input.subscriptionId;
  if (!feed.subscriptions.some(isMatch)) {
    return yield* new FeedError({
      message: `feed ${feed.id} has no subscription named ${input.subscriptionId ?? ""}`,
    });
  }

  const updatedSubs = yield* Effect.forEach(
    feed.subscriptions,
    Effect.fnUntraced(function* (sub) {
      if (!isMatch(sub)) return sub;
      if (listed === null) return { ...sub, reviewedCommit: commit };
      const reviewedFiles = checksumsOf(watchedFiles(sub, listed));
      const head = checksumsId(reviewedFiles);
      if (head !== commit) {
        return yield* new FeedError({
          message: `${feed.id}/${sub.id} is at ${head} on the site, not at ${commit} · scan again, look at what changed, and mark each subscription by its own ID`,
        });
      }
      return { ...sub, reviewedCommit: commit, reviewedFiles };
    }),
    { concurrency: 1 },
  );

  const updatedRejections: Array<FeedRejection> = [...feed.rejections];
  if (input.reject !== undefined) {
    if (!FEED_ID_PATTERN.test(input.reject.id)) {
      return yield* new FeedError({
        message: `invalid rejection id: ${input.reject.id}`,
      });
    }
    if (updatedRejections.some((r) => r.id === input.reject?.id)) {
      return yield* new FeedError({
        message: `feed ${feed.id} already has rejection id ${input.reject.id}`,
      });
    }
    const reason = input.reject.reason.trim();
    if (reason === "") {
      return yield* new FeedError({
        message: "rejection reason must be non-empty",
      });
    }
    let rejPath: string | null = null;
    if (input.reject.path !== undefined) {
      const norm = normalizeFeedRelativePath(input.reject.path, true);
      if (norm === null) {
        return yield* new FeedError({
          message: `invalid rejection path: ${input.reject.path}`,
        });
      }
      rejPath = norm;
    }
    const recordedAt =
      input.reject.recordedAt ??
      DateTime.formatIso(yield* DateTime.now).slice(0, 10);
    if (!ISO_DATE_PATTERN.test(recordedAt)) {
      return yield* new FeedError({
        message: `invalid rejection date: ${recordedAt} (expected YYYY-MM-DD)`,
      });
    }
    updatedRejections.push({
      id: input.reject.id,
      commit,
      path: rejPath,
      reason,
      recordedAt,
    });
  }

  const nextManifest: FeedManifest = {
    ...feed,
    subscriptions: updatedSubs,
    rejections: updatedRejections,
  };
  const rendered = renderFeedManifest(nextManifest);
  const rechecked = parseFeedToml(feed.filePath, rendered, feed.visibility);
  if (rechecked.errors.length > 0 || rechecked.manifest === null) {
    return yield* new FeedError({
      message: `rendered feed failed validation:\n${rechecked.errors.join("\n")}`,
    });
  }

  yield* atomicFs.writeAtomicText(feed.filePath, rendered).pipe(
    Effect.mapError(
      (err) =>
        new FeedError({
          message: `failed to write ${feed.filePath}: ${err.message}`,
        }),
    ),
  );
  return rechecked.manifest;
});
