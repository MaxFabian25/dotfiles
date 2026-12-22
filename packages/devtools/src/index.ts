import { encodeCanonicalJson } from "@dotfiles/platform";
import { Effect } from "effect";

export const formatDevtoolsStatus = Effect.fn("formatDevtoolsStatus")(
  function* (tools: ReadonlyArray<string>) {
    return yield* encodeCanonicalJson({
      tools: [...tools].sort(),
    });
  },
);

export type { CliIo } from "./stream-lines.ts";
export {
  defaultCliIo,
  resolveClaudeCli,
  resolveCodexCli,
} from "./stream-lines.ts";

export {
  SkillListingError,
  checkSkillListing,
  runSkillListingCli,
  skillListingVerdict,
} from "./skill-listing.ts";
export type {
  SkillListingOptions,
  SkillListingVerdict,
} from "./skill-listing.ts";

export {
  CODEX_TRIGGER_MAX_TOOLS,
  CODEX_TRIGGER_TIMEOUT_MS,
  CodexTriggerError,
  TriggerQueryListSchema,
  TriggerQuerySchema,
  buildSkillPathPattern,
  formatCodexTriggerRow,
  measureCodexTriggers,
  parseCodexTriggersArgs,
  runCodexTriggerOnce,
  runCodexTriggersCli,
} from "./codex-triggers.ts";
export type {
  CodexTriggerRow,
  CodexTriggerRunOptions,
  CodexTriggersCliArgs,
  MeasureCodexTriggersOptions,
  TriggerQuery,
} from "./codex-triggers.ts";

export {
  SKILL_TRIGGER_MAX_TOOLS,
  SKILL_TRIGGER_TIMEOUT_MS,
  SessionFailedError,
  formatSkillTriggerSummary,
  matchesSkillTarget,
  measureSkillTriggers,
  parseSkillTriggersArgs,
  readSessionModel,
  runSkillTriggerOnce,
  runSkillTriggersCli,
} from "./skill-triggers.ts";
export type {
  MeasureSkillTriggersOptions,
  SkillTriggerMeasurement,
  SkillTriggerRow,
  SkillTriggerRunOptions,
  SkillTriggerRunResult,
  SkillTriggerSummary,
  SkillTriggersCliArgs,
} from "./skill-triggers.ts";

export {
  ACCOUNT_SKILL_CALL_TIMEOUT_MS,
  ACCOUNT_SKILL_EXITED,
  ACCOUNT_SKILL_EXIT_WAIT_MS,
  ACCOUNT_SKILL_SOURCE_POLL_MS,
  ACCOUNT_SKILL_SOURCE_WAIT_MS,
  ACCOUNT_SKILL_STDERR_LINES,
  ACCOUNT_SKILL_STDERR_WIDTH,
  ACCOUNT_SKILL_WITHHELD,
  AccountSkillError,
  checkAccountSkillName,
  formatAccountSkillOutput,
  openAccountSkillClient,
  parseReadAccountSkillArgs,
  publisherSkills,
  readAccountSkill,
  runReadAccountSkillCli,
  sanitizeStderrLines,
  selectAccountSkillSource,
  windowsAccountSkillHandoff,
} from "./read-account-skill.ts";
export type {
  AccountSkillClient,
  AccountSkillClientOptions,
  AccountSkillEntry,
  AccountSkillResult,
  ReadAccountSkillCliArgs,
  ReadAccountSkillOptions,
} from "./read-account-skill.ts";

export {
  SkillDraftError,
  defaultDraftCopies,
  draftDifference,
  extractSkillName,
  parseSkillDraftArgs,
  resolveDraftCopies,
  runSkillDraftCli,
} from "./skill-draft.ts";
export type { SkillDraftArgs, SkillDraftCopies } from "./skill-draft.ts";
