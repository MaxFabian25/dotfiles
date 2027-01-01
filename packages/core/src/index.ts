export {
  CLAIM_NAME_PATTERN,
  ClaimConflictError,
  ClaimRecordSchema,
  ClaimValidationError,
  listActiveClaims,
  releaseClaim,
  takeClaim,
  waitClaim,
} from "./claims.ts";
export type {
  ClaimError,
  ClaimRecord,
  TakeClaimInput,
  WaitClaimInput,
  WaitClaimResult,
} from "./claims.ts";
export { AcceptedInstallations } from "./accepted-installations.ts";
export type {
  AcceptedInstallationsOptions,
  AcceptedRecord,
  Artifact,
  ArtifactKind,
  InspectResult,
  PendingRecord,
  Receipt,
  RuntimeValidator,
} from "./accepted-installations.ts";
export {
  AcceptedApply,
  ApplyError,
  HeldMoveError,
  PreparedToken,
} from "./accepted-apply.ts";
export type {
  CatalogPoint,
  Draft,
  NativeInstall,
  Prepared,
  PreparedArtifact,
} from "./accepted-apply.ts";
export {
  CodexRuntimeError,
  RUNTIME_KEY,
  inspectCodexRuntime,
  installCodexRuntime,
  isLinkedWorktree,
  latestRuntimeUrl,
  reviewCodexRuntime,
  verifyCodexRuntime,
} from "./codex-runtime.ts";
export type {
  CodexRuntimeFetch,
  InstallCodexRuntimeError,
  InstallCodexRuntimeOptions,
  ReviewCodexRuntimeOptions,
  VerifyCodexRuntimeOptions,
} from "./codex-runtime.ts";
export {
  SyncApplyError,
  applySync,
  planExitCode,
  planSummary,
  planSync,
} from "./device-sync.ts";
export type {
  ApplyResult,
  ApplySyncOptions,
  ApplyTimings,
  Plan,
  PlanOptions,
  PlanTimings,
} from "./device-sync.ts";
export {
  HostApply,
  HostCommandError,
  HostRehearsal,
  HostStepError,
  changedPackages,
} from "./sync-hosts.ts";
export type { RuntimeInstaller } from "./sync-hosts.ts";
export type { HostPlan } from "./host-plan.ts";
export { TomlDocument, editToml } from "./toml-edit.ts";
export { which } from "./which.ts";
export {
  REPLACEMENT_EXCEPTION_MESSAGE,
  checkReplacementExceptions,
  collectReplacementIdentities,
  loadOverlayExceptions,
  replacementIdentityKey,
} from "./description-checks.ts";
export type {
  OverlayException,
  ReplacementIdentity,
} from "./description-checks.ts";
export {
  ABSENT,
  ConcurrentEditError,
  bindings,
  claudeCacheImage,
  image,
  same,
  samePath,
} from "./installed-image.ts";
export type { Binding, Image, ImageCacheOptions } from "./installed-image.ts";
export {
  applyMirrors,
  inspectProfilePlugins,
  preflightMirrors,
  profiles,
} from "./profile-plugins.ts";
export type {
  ApprovedHooks,
  Mirror,
  ProfileInspection,
} from "./profile-plugins.ts";
export {
  ModelNotOffered,
  RuntimeValidationError,
  changesModels,
  validateRuntime,
} from "./runtime-validation.ts";
export {
  observeClaude,
  portableSkillName,
  projectClaude,
} from "./claude-host.ts";
export {
  observeCodex,
  pluginHookKeys,
  projectCodex,
  readApprovedHooks,
  renewHookTrust,
} from "./codex-host.ts";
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
  isPublicOnlyEnv,
  isSkillRoot,
  isToolNotes,
  ownSource,
  packagePlacement,
  pluginId,
  recipeSkills,
  repoMarketplace,
  isFolder,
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
  renderEntry,
  renderLock,
  renderRoot,
  renderSetupToml,
} from "./description-toml.ts";
export { loadSetup } from "./load-setup.ts";
export {
  detectCurrentDevice,
  deviceForProfile,
  diffExitCode,
  diffSetup,
  diffToJson,
  diffToJsonObject,
  driftDifferences,
  editedOwned,
  expectedUnmanaged,
  findStaleLocks,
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
  CapabilitySchema,
  DEFAULT_PROFILE_HARNESSES,
  HostProfileError,
  PROFILE_ID_PATTERN,
  ProfileHarnessSchema,
  ProfileIdSchema,
  RawHostProfileSchema,
  defaultCapabilitiesFor,
  defaultHostProfile,
  hostConfigPath,
  loadHostProfileForRoots,
  parseProfileToml,
  profileHasCapability,
  profileIncludesHarness,
  resolveHostProfile,
  resolveProfileDefinitions,
} from "./host-profile.ts";
export type {
  Capability,
  HostProfile,
  ParsedProfileEntry,
  ProfileHarness,
  ProfileId,
  RawHostProfile,
  ResolveHostProfileOptions,
} from "./host-profile.ts";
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
export {
  FEED_CHECKSUMS_FILE,
  FEEDS_DIR_NAME,
  FEED_ID_PATTERN,
  FeedError,
  ISO_DATE_PATTERN,
  auditFeeds,
  buildFeedPlan,
  decodeFeedScanReport,
  extractDiscoveredSkills,
  extractFrontmatterBlock,
  hasSkillFrontmatterChanged,
  isExcludedPath,
  loadFeeds,
  markFeedReviewed,
  matchesExcludePattern,
  normalizeFeedRelativePath,
  parseFeedToml,
  parseGitNumstatBinary,
  parseGitRawDiff,
  readSavedIndexScans,
  renderFeedManifest,
  scanFeeds,
} from "./feeds.ts";
export type {
  DiscoveredSkillChange,
  FeedChangedFile,
  FeedDiffDelta,
  FeedKind,
  FeedManifest,
  FeedPlan,
  FeedPlanItem,
  FeedRejection,
  FeedRoots,
  FeedScanOptions,
  FeedScanReport,
  FeedSubscription,
  FeedSubscriptionMode,
  FeedSubscriptionScan,
  FeedTriageAction,
  MarkReviewedInput,
  SavedIndexScan,
} from "./feeds.ts";
export { LeakScanError, parsePushUpdates, scanLeaks } from "./leaks.ts";
export type { LeakScanOptions, PushUpdates } from "./leaks.ts";
export {
  CUA_WRAPPER,
  ConfigurationError,
  ConfigurationItem,
  cuaDefaults,
  desiredConfigurations,
  fieldPathKey,
  installedChrome,
  leafFields,
  patchFields,
  readFields,
} from "./configuration.ts";
export type {
  FieldEntry,
  FieldLookupResult,
  FieldPath,
} from "./configuration-types.ts";
export {
  HookEventSchema,
  HookGroupKindSchema,
  HookHarnessSchema,
  HookReconcileError,
  HookSpecSchema,
  HookTableSchema,
  collectOwnedTokens,
  computeWslHome,
  decodeHookTable,
  expandHookTemplate,
  isValidHooksDocument,
  mergeHookSettings,
  reconcileCodexHookTrust,
  renderAntigravityHooks,
  renderAntigravityHooksDocument,
  renderClaudeHooks,
  renderCodexHooks,
  renderOpencodeHookManifest,
  validateHookTable,
} from "./hook-reconciler.ts";
export type {
  CodexHookTrustEntry,
  CodexHookTrustReport,
  HookEvent,
  HookGroupKind,
  HookHarness,
  HookRenderContext,
  HookSpec,
  HookTable,
  RenderedAntigravityHooks,
  RenderedAntigravityHooksDocument,
  RenderedCommandHook,
  RenderedHookGroup,
  RenderedHooksDocument,
  RenderedOpencodeHookEntry,
} from "./hook-reconciler.ts";
export {
  OverlayError,
  adaptationFiles,
  addToolNotes,
  checkForbiddenText,
  checkSkillLinks,
  collectSkillFiles,
  discoverOverlaySkillPaths,
  harnessGaps,
  mergeAdaptation,
  parseSkillFrontmatter,
  planOverlays,
  readOptionalUtf8,
  relinkSkills,
  replaceFrontmatterField,
  replaceOnce,
  transformPolicyText,
  transformSkillText,
} from "./overlay-engine.ts";
export type {
  AdaptationSpec,
  FrontmatterMatch,
  OverlayAdaptations,
  OverlayInstall,
  OverlayRegistry,
  OverlayWrite,
  ToolNoteRule,
} from "./overlay-engine.ts";
export {
  HOOK_PROJECTION_KINDS,
  ProjectionError,
  materialiseProjection,
  planProjection,
  portableProjectionId,
} from "./projection-harness.ts";
export type {
  ProjectedLooseExport,
  ProjectedSkillExport,
  ProjectionKind,
  ProjectionPlan,
} from "./projection-harness.ts";
export {
  ANTIGRAVITY_EFFORTS,
  ANTIGRAVITY_MODELS,
  CLAUDE_ALIASES,
  EFFORT_ORDER,
  OPENCODE_CLAUDE_MODELS,
  OVERRIDE_KEY,
  PSTACK_HARNESSES,
  PstackRuntimeError,
  formatOpencodeModel,
  parseModelEntries,
  resolveModelTarget,
} from "./pstack-runtime.ts";
export { withCodex } from "./codex-session.ts";
export type { WithCodexOptions } from "./codex-session.ts";
export type { EffortLevel, ModelEntry } from "./pstack-runtime.ts";
export {
  BuildError,
  PackageBuilder,
  SourceCache,
  buildClaudeAligned,
  buildClaudeCollection,
  buildRecipe,
  checkSkillDescriptions,
  composePackage,
  exportCodexPolicy,
  lockPackage,
  packageFiles,
  readPluginManifest,
  refreshLocks,
  resolveChildPath,
  runGit,
  snapshotContentHashes,
  withTemporaryBuilder,
} from "./recipe-builder.ts";
export type {
  AlignedBuildEntry,
  BuiltTree,
  RecipeBuildResult,
} from "./recipe-builder.ts";
export { dumpSimpleYaml } from "./yaml-emit.ts";
export {
  RUNTIME_DEVICES,
  RUNTIME_ORIGIN,
  RUNTIME_PIN_FILE,
  RUNTIME_TARGETS,
  readRuntimePins,
  renderRuntimePins,
  runtimeUrlProblem,
} from "./runtime-pin.ts";
export type { RuntimePin, RuntimePins, RuntimeTarget } from "./runtime-pin.ts";
export {
  CUA_FILTERS,
  CUA_SWITCH,
  CuaMcpError,
  mcpLines,
  reconcileMcpServers,
} from "./cua-mcp.ts";
export type { McpOptions, McpOutcome } from "./cua-mcp.ts";
export {
  AGENT_BUN_INSTALL_TIMEOUT_MS,
  AGENT_BUN_SHIM_SCHEMA_VERSION,
  AgentBunError,
  materializeNodePathShims,
  syncAgentBun,
} from "./agent-bun.ts";
export type {
  AgentBunShimResult,
  AgentBunSyncResult,
  SyncAgentBunOptions,
} from "./agent-bun.ts";
export {
  deliverHomeFiles,
  deliveryLines,
  HOME_RECORD,
  HOME_SOURCE,
  HomeFilesError,
  homeSourceFiles,
  UNDELIVERED,
} from "./home-files.ts";
export type { DeliverOptions, Delivery } from "./home-files.ts";
export { installTools, MiseInstallError } from "./mise-tools.ts";
export type { MiseInstallOptions } from "./mise-tools.ts";
export {
  builds,
  machineStarted,
  OldBuildsError,
  sweepOldBuilds,
} from "./old-builds.ts";
export type { Sweep } from "./old-builds.ts";
export {
  HELD_RETRIES,
  StillHeldError,
  stagingFolder,
  stateFolder,
  userName,
  whileHeld,
} from "./portable.ts";
export type { HeldRetries } from "./portable.ts";
export { STEPS, stopOf, stopText, withStep } from "./stop-steps.ts";
export { changedStop } from "./pull/last-stop.ts";
export {
  clean,
  Ending,
  endingOf,
  fetchOrigin,
  git,
  helpEnding,
  listenForPullStopSignals,
  LOCK_WAIT_SECONDS,
  pull,
  PullError,
  Status,
  StatusName,
  StepRecord,
  SyncPhaseTimings,
  SyncStep,
  SyncStepError,
  update,
  usageEnding,
  withPullLock,
} from "./pull.ts";
export type {
  GitOptions,
  PullOptions,
  Say,
  SyncEnding,
  SyncRequest,
} from "./pull.ts";
export {
  appendPullHistory,
  MAX_PULL_HISTORY,
  PullHistoryError,
  PullHistoryRecord,
  PullPhases,
} from "./pull-history.ts";
export { look, LookError, pullJob } from "./look.ts";
export type { LookOptions } from "./look.ts";
export { isPullRunId, PullRunId, PullRunReceipt } from "./pull-runs.ts";
export {
  lookCommand,
  renderSchedule,
  resolveBun,
  SCHEDULE_LABEL,
  scheduledCommand,
  ScheduleError,
  windowsCommandLine,
} from "./schedule-files.ts";
export type { RenderContext } from "./schedule-files.ts";
export { schedule } from "./schedule.ts";
export type { Registration, ScheduleOptions } from "./schedule.ts";
export {
  backupDirectory,
  ChangedDuringWriteError,
  contents,
  copyTree,
  failureText,
  Files,
  FilesError,
  RehearsalFiles,
} from "./sync-files.ts";
export {
  deliverWindowsHooks,
  mergeHooks,
  renderRegistrations,
  sameJsonValue,
  WINDOWS_HOOKS_SOURCE,
} from "./windows-hooks.ts";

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

export { interruptOnStopSignals } from "./pull/lock-signals.ts";
