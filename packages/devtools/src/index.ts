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
  formatCodexTriggerSummary,
  measureCodexTriggers,
  parseCodexTriggersArgs,
  readCodexTriggerResults,
  runCodexTriggerOnce,
  runCodexTriggersCli,
} from "./codex-triggers.ts";
export type {
  CodexTriggerEnd,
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
  AccountSkillError,
  checkAccountSkillName,
  formatAccountSkillOutput,
  listAccountSkills,
  parseReadAccountSkillArgs,
  publisherSkills,
  readAccountSkill,
  runReadAccountSkillCli,
  selectAccountSkillSource,
  windowsAccountSkillHandoff,
} from "./read-account-skill.ts";
export type {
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
