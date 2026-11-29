export {
  CLAIM_NAME_PATTERN,
  ClaimConflictError,
  ClaimRecordSchema,
  ClaimValidationError,
  listActiveClaims,
  releaseClaim,
  takeClaim,
} from "./claims.ts";
export type { ClaimError, ClaimRecord, TakeClaimInput } from "./claims.ts";
export {
  observeClaude,
  portableSkillName,
  projectClaude,
} from "./claude-host.ts";
export { observeCodex, projectCodex } from "./codex-host.ts";
export {
  ALL_SKILL_ROOTS,
  DescriptionError,
  EntrySource,
  HOST_TOGGLES,
  HooksSchema,
  Install,
  RULES_ENTRY,
  Recipe,
  SCHEMA_VERSION,
  SkillRootSchema,
  ToolNotesSchema,
  VisibilitySchema,
  computeIntent,
  entryPath,
  entryVisibility,
  installVia,
  isHooks,
  isInstallManaged,
  isSkillRoot,
  isToolNotes,
  packagePlacement,
  pluginId,
  recipeSkills,
  repoMarketplace,
  resolveRoots,
  rootOf,
  setupForPlatform,
  staleEntries,
} from "./description.ts";
export type {
  Adaptation,
  AlignedInstall,
  BuildSource,
  ClaudePlacement,
  CodexInstall,
  CodexPlacement,
  EngineInstall,
  Frozen,
  Hooks,
  HostMarketplace,
  LocalSource,
  Lock,
  LockedTree,
  LooseSkill,
  MarketplaceInstall,
  NoteRule,
  Origin,
  Package,
  PackageSource,
  PluginRoles,
  Repo,
  RepoSource,
  Roots,
  Rules,
  Setup,
  SkillRoot,
  SnapshotSource,
  TextReplace,
  ToolNotes,
  Visibility,
} from "./description.ts";
export {
  checkInvariants,
  checkPlacement,
  checkPrivacy,
  checkReferences,
} from "./description-checks.ts";
export {
  compileForbidRegex,
  loadSetup,
  renderEntry,
  renderLock,
  renderRoot,
  renderSetupToml,
} from "./description-toml.ts";
export {
  detectCurrentDevice,
  diffExitCode,
  diffSetup,
  diffToJson,
  diffToJsonObject,
  driftDifferences,
  editedOwned,
  renderDiff,
  verdictOf,
} from "./drift.ts";
export type {
  DeviceHost,
  DeviceInfo,
  DiffResult,
  Difference,
  DifferenceKind,
  EntryRef,
  Verdict,
} from "./drift.ts";
export {
  DEFAULT_COMMAND_TIMEOUT_MS,
  Observer,
  UnreadError,
  inspectCheckout,
  observeLoose,
  observeTrees,
  parseFrontmatter,
  readUtf8Strict,
  runCliOutput,
  skillPaths,
} from "./host-observation.ts";
export type { CheckoutInfo, TreeHashOptions } from "./host-observation.ts";
export {
  ALIGNED_MARKETPLACE,
  ALL_HOSTS,
  ALL_NOTE_KINDS,
  ALL_SKILL_MODES,
  ALL_SURFACES,
  ANTHROPIC_SKILLS,
  CATALOGS,
  COMMIT_PATTERN,
  CommitSchema,
  DIGEST_PATTERN,
  Detail,
  DeviceListSchema,
  DeviceRoots,
  DigestSchema,
  ENGINE_MARKETPLACE,
  FactValue,
  GIT_BASE_ARGS,
  HostSchema,
  HostStateError,
  NoteKindSchema,
  PRIMARY_RUNTIME,
  Pin,
  PlatformSchema,
  SURFACE_ORDER,
  SkillModeSchema,
  SurfaceSchema,
  bytesDigest,
  cloneUrl,
  compareCodeUnits,
  compareFactKeys,
  deviceListOf,
  errorCode,
  errorMessage,
  escapeJsonNonAscii,
  factKeyId,
  factValuesEqual,
  getStringProp,
  isDeviceList,
  isPlainRecord,
  isPlatform,
  isRelativeTo,
  isSkillMode,
  isWslHost,
  locateCli,
  namedFor,
  nativeCliEnvironment,
  nativePlatform,
  parseCommit,
  parseDigest,
  pinsEqual,
  readEngineMarketplace,
  refuseLinkedAgentHomes,
  requestOf,
  toPosixPath,
  unknownCovers,
  upstreamVersion,
  versionFolder,
} from "./host-state.ts";
export type {
  Commit,
  DeviceList,
  DeviceRootsConfig,
  Digest,
  EntryName,
  Fact,
  FactKey,
  FactSet,
  Host,
  Note,
  NoteKind,
  Observation,
  ObserveRequest,
  Platform,
  RepoName,
  SkillMode,
  Surface,
  Unknown,
} from "./host-state.ts";
export { LeakScanError, parsePushUpdates, scanLeaks } from "./leaks.ts";
export type { LeakScanOptions, PushUpdates } from "./leaks.ts";
export {
  RUNTIME_ORIGIN,
  RUNTIME_PIN_FILE,
  readRuntimePin,
  renderRuntimePin,
  runtimeUrlProblem,
} from "./runtime-pin.ts";
export type { RuntimePin } from "./runtime-pin.ts";

import { encodeCanonicalJson } from "@dotfiles/platform";
import { Effect, Schema } from "effect";

export const TargetOs = Schema.Literals(["linux", "windows", "macos"]);
export type TargetOs = typeof TargetOs.Type;

export const DeviceDescriptor = Schema.Struct({
  id: Schema.NonEmptyString,
  os: TargetOs,
  wsl: Schema.Boolean,
});
export type DeviceDescriptor = typeof DeviceDescriptor.Type;

export const decodeDeviceDescriptor = Schema.decodeUnknownEffect(
  DeviceDescriptor,
  { onExcessProperty: "error" },
);

export const hashDeviceDescriptor = Effect.fn("hashDeviceDescriptor")(
  function* (input: unknown) {
    const device = yield* decodeDeviceDescriptor(input);
    const canonical = yield* encodeCanonicalJson(device);
    const hasher = new Bun.CryptoHasher("sha256");
    hasher.update(canonical);
    return {
      device,
      canonical,
      sha256: hasher.digest("hex"),
    };
  },
);
