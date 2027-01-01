import * as path from "node:path";
import { processStart } from "@dotfiles/platform";
import { Cause, Clock, DateTime, Effect, Exit } from "effect";
import { loadHostProfileForRoots } from "./host-profile.ts";
import {
  DeviceRoots,
  isWslHost,
  refuseLinkedAgentHomes,
} from "./host-state.ts";
import { installTools } from "./mise-tools.ts";
import { machineStarted, sweepOldBuilds } from "./old-builds.ts";
import { stateFolder } from "./portable.ts";
import { appendPullHistory, syncPhases } from "./pull-history.ts";
import type { PullHistoryRecord, PullPhases } from "./pull-history.ts";
import { writePullRun } from "./pull-runs.ts";
import type { FinishedPull, PullAttention, RunningPull } from "./pull-runs.ts";
import { syncBunDeps } from "./pull/bun-deps.ts";
import {
  PullError,
  RUN_STATUSES,
  STATUS_NAMES,
  SYNC_OUTCOMES,
  endingOf,
  outcomeFromExit,
  platformOfNode,
} from "./pull/ending.ts";
import type {
  PullOptions,
  PullOutcome,
  ReleaseCommits,
  Status,
  StepRecord,
} from "./pull/ending.ts";
import {
  clean,
  releaseCommits,
  releaseSources,
  update,
} from "./pull/git-adapter.ts";
import type { GitOptions } from "./pull/git-adapter.ts";
import { changedStop, forgetStop } from "./pull/last-stop.ts";
import { interruptOnStopSignals, withPullLock } from "./pull/lock-signals.ts";
import { waitForPair } from "./pull/pair-wait.ts";
import {
  checkInstalledTools,
  deliverAgent,
  deliverHome,
  installedCheckFor,
  pointMcpServers,
  reconcileHooks,
  refreshClientRecord,
  syncAgentBunStep,
  warnAboutSchedule,
  warnAboutShadowed,
  writeAppliedReceipt,
} from "./pull/post-sync.ts";
import { SYNC_TIMEOUT_SECONDS, SyncStep } from "./pull/sync-step.ts";
import type { SyncEnding } from "./pull/sync-step.ts";
import { STEPS, withStep } from "./stop-steps.ts";

export { pruneStaleIsolatedNodeModules } from "./pull/bun-deps.ts";
export {
  Ending,
  PullError,
  Status,
  StatusName,
  StepRecord,
  endingOf,
  helpEnding,
  usageEnding,
} from "./pull/ending.ts";
export type { PullOptions, Say } from "./pull/ending.ts";
export { clean, fetchOrigin, git, update } from "./pull/git-adapter.ts";
export type { GitOptions } from "./pull/git-adapter.ts";
export {
  LOCK_WAIT_SECONDS,
  listenForPullStopSignals,
  withPullLock,
} from "./pull/lock-signals.ts";
export {
  SYNC_TIMEOUT_SECONDS,
  SyncPhaseTimings,
  SyncStep,
  SyncStepError,
} from "./pull/sync-step.ts";
export type { SyncEnding, SyncRequest } from "./pull/sync-step.ts";

/** Pull reviewed dotfiles releases and reconcile this device, in pull.py's order: the lock, the update, the clean
 * check, the tools and optional client install record refresh before an applying sync, the sync, the agent bundle
 * (on --apply when the private checkout defines scripts/deliver-agent.ts), the home files, agent-bun (when the
 * private checkout is present and ~/.config/agent-bun/{package.json,bun.lock} exists), POSIX hook reconciliation
 * (on --apply when the private checkout defines scripts/reconcile-hooks.ts) and MCP servers after a sync that nothing
 * blocked, and after an applied sync the tools, the warnings about what comes before the chosen versions, optional
 * client install record refresh, the release receipt, the sweep of old plugin builds and the check of the installed tools (when the private checkout defines
 * scripts/check-installed.ts). Never fails: a stop is an ending with status 3 that names its reason. */
export const pull = (options: PullOptions) =>
  Effect.gen(function* () {
    const startedAt = yield* DateTime.now;
    const steps: Array<StepRecord> = [];
    const attention: Array<PullAttention> = [];
    let stage: FinishedPull["stage"] = "fetch";
    let failingStep = "fetch";
    let running: RunningPull | undefined;
    let syncEnding: SyncEnding | undefined;
    let receiptWritten = false;
    let knownRelease: ReleaseCommits | null = null;
    type TimedPhase =
      | "lockMs"
      | "fetchMs"
      | "cleanMs"
      | "prepareMs"
      | "syncMs"
      | "postSyncMs"
      | "toolsMs"
      | "finalizeMs"
      | "installedCheckMs";
    const phases: Partial<Record<TimedPhase, number>> = {};
    let activePhase: {
      readonly name: TimedPhase;
      readonly started: number;
    } | null = null;
    const finishPhase = Effect.suspend(() => {
      const current = activePhase;
      if (current === null) {
        return Effect.void;
      }
      activePhase = null;
      return Effect.map(Clock.currentTimeMillis, (now) => {
        phases[current.name] = Math.max(0, Math.round(now - current.started));
      });
    });
    const enterPhase = (name: TimedPhase) =>
      Effect.gen(function* () {
        yield* finishPhase;
        activePhase = { name, started: yield* Clock.currentTimeMillis };
      });
    const record = (
      step: string,
      outcome: StepRecord["outcome"],
      detail?: string,
    ) =>
      steps.push(
        detail === undefined ? { step, outcome } : { step, outcome, detail },
      );
    const gitOptions: GitOptions = { env: options.env, git: options.git };
    const install =
      options.installTools ??
      ((home: string, state: string) =>
        installTools(home, state, { stdout: options.syncStdout }));
    const state = stateFolder(options.home);
    const { runId } = options;
    // A pull that never got the lock says nothing of what blocks the machine.
    const tellsOfMachine = () => options.apply && steps.length > 0;
    const stop = Effect.fnUntraced(function* (
      status: "stopped" | "failed",
      text: string,
    ) {
      const reason = withStep(text);
      const changed = tellsOfMachine()
        ? yield* changedStop(state, reason)
        : null;
      if (changed !== null) yield* options.say.err(changed);
      yield* options.say.err(`Dotfiles pull stopped: ${reason}`);
      return {
        status,
        ending: endingOf("pull", 3, steps, reason),
      } satisfies PullOutcome;
    });
    const run = Effect.gen(function* () {
      if (runId !== undefined) {
        yield* Effect.uninterruptible(
          Effect.gen(function* () {
            const receipt: RunningPull = {
              runId,
              status: "running",
              pid: process.pid,
              procStart: processStart(),
              startedAt: DateTime.formatIso(yield* DateTime.now),
              public: null,
              private: null,
            };
            yield* writePullRun(state, receipt, "start");
            running = receipt;
          }),
        );
      }
      yield* refuseLinkedAgentHomes(options.env).pipe(
        Effect.mapError((error) => new PullError({ message: error.message })),
      );
      yield* enterPhase("lockMs");
      return yield* withPullLock(
        path.join(state, "pull.lock"),
        options.waitSeconds,
        {
          command: options.command,
          pollMs: options.lockPollMs,
          say: options.say,
        },
        Effect.gen(function* () {
          yield* finishPhase;
          record("lock", "done");
          let selected: ReleaseCommits | undefined;
          if (options.update) {
            yield* enterPhase("fetchMs");
            const updated = yield* update(options.root, options.privateRoot, {
              ...gitOptions,
              wait: (newest, heads) =>
                waitForPair(options, newest, heads, state, gitOptions),
            });
            selected = updated.selected;
            const { notes } = updated;
            for (const note of notes) {
              yield* options.say.out(note);
            }
            record(
              "update",
              "done",
              notes.length > 0 ? notes.join("; ") : undefined,
            );
          }
          yield* enterPhase("cleanMs");
          yield* clean(options.root, options.privateRoot, gitOptions);
          record("clean", "done");
          yield* enterPhase("prepareMs");
          const release =
            options.apply || running !== undefined || selected !== undefined
              ? yield* releaseCommits(options, gitOptions, selected)
              : null;
          if (release !== null) {
            knownRelease = release;
          }
          if (running !== undefined && release !== null) {
            running = { ...running, ...release };
            yield* writePullRun(state, running, "replace");
          }
          const sources =
            (options.apply || selected !== undefined) && release !== null
              ? yield* releaseSources(options, release, state, gitOptions)
              : options;
          stage = "sync";
          failingStep = "sync";
          let left = false;
          let pullChanged = false;
          let agentBundleDigest: string | null = null;
          let hooksReconcileDetail: string | null = null;
          let publicDepsFailed = false;
          if (options.apply) {
            // A sync that wrote the mise config and stopped before its tools installed leaves Codex's launcher asking
            // mise for a Node that is not there, and every later sync then stops while reading Codex.
            const before = yield* install(options.home, state).pipe(
              Effect.as(null),
              Effect.catch((error) => Effect.succeed(error.message)),
            );
            if (before !== null) {
              yield* options.say.err(
                `Dotfiles pull: the tools the mise config pins did not install before the sync: ${before}`,
              );
            }
            record(
              "tools-before-sync",
              before === null ? "done" : "failed",
              before ?? undefined,
            );
            // Sync public Bun dependencies before sync.run() executes the newly fast-forwarded CLI.
            const publicDeps = yield* syncBunDeps(
              sources.root,
              options.root,
              state,
              "public",
              options,
            );
            if (publicDeps !== null) {
              record("bun-deps-public", publicDeps.outcome, publicDeps.detail);
              for (const detail of publicDeps.attention) {
                attention.push({
                  step: "bun-deps-public",
                  kind: publicDeps.outcome,
                  detail,
                });
              }
              publicDepsFailed = publicDeps.outcome === "failed";
              if (publicDeps.outcome === "done") pullChanged = true;
              left = publicDeps.left || left;
            }
            const clientRecordBefore = yield* refreshClientRecord(sources);
            if (clientRecordBefore !== null) {
              record(
                "client-record-before-sync",
                clientRecordBefore.outcome,
                clientRecordBefore.detail,
              );
              if (clientRecordBefore.detail !== undefined) pullChanged = true;
            }
          }
          const activeProfile =
            options.resolvedProfile ??
            (yield* Effect.try({
              try: () =>
                loadHostProfileForRoots({
                  publicSetupRoot: path.join(sources.root, "setup"),
                  privateSetupRoot:
                    sources.privateRoot === null
                      ? null
                      : path.join(sources.privateRoot, "setup"),
                  platform: platformOfNode(options.platform),
                  wsl: options.platform === "linux" && isWslHost(),
                  home: options.home,
                  cliProfile: options.profile,
                  env: options.env,
                }),
              catch: (error) =>
                new PullError({
                  message:
                    error instanceof Error ? error.message : String(error),
                }),
            }));
          yield* enterPhase("syncMs");
          const sync = yield* SyncStep;
          syncEnding = yield* sync.run({
            installRoot: options.root,
            root: sources.root,
            privateRoot: sources.privateRoot,
            ...(options.profile !== undefined
              ? { profile: options.profile }
              : {}),
            state,
            apply: options.apply,
            notes: options.notes,
            ...(options.fullAudit === true ? { fullAudit: true } : {}),
            timeoutSeconds: SYNC_TIMEOUT_SECONDS,
            stdout: options.syncStdout,
          });
          yield* finishPhase;
          const { status } = syncEnding;
          if (
            syncEnding.applied === true ||
            (syncEnding.timings !== undefined &&
              (syncEnding.timings.applyMs ?? 0) > 0)
          ) {
            pullChanged = true;
          }
          record("sync", SYNC_OUTCOMES[status], STATUS_NAMES[status]);
          let privateDepsFailed = false;
          let agentFailed = false;
          let homeFailed = false;
          let agentBunFailed = false;
          let hooksFailed = false;
          let mcpFailed = false;
          if (status === 0 || status === 1) {
            yield* enterPhase("postSyncMs");
            if (sources.privateRoot !== null && options.privateRoot !== null) {
              const privateDeps = yield* syncBunDeps(
                sources.privateRoot,
                options.privateRoot,
                state,
                "private",
                options,
              );
              if (privateDeps !== null) {
                record(
                  "bun-deps-private",
                  privateDeps.outcome,
                  privateDeps.detail,
                );
                for (const detail of privateDeps.attention) {
                  attention.push({
                    step: "bun-deps-private",
                    kind: privateDeps.outcome,
                    detail,
                  });
                }
                privateDepsFailed = privateDeps.outcome === "failed";
                if (privateDeps.outcome === "done") pullChanged = true;
                left = privateDeps.left || left;
              }
            }
            // Before home files so Windows hook registration sees the delivered agent bundle.
            if (!privateDepsFailed) {
              const agent = yield* deliverAgent(sources);
              if (agent !== null) {
                record("agent-bundle", agent.outcome, agent.detail);
                for (const detail of agent.attention) {
                  attention.push({
                    step: "agent-bundle",
                    kind: agent.outcome,
                    detail,
                  });
                }
                agentFailed = agent.outcome === "failed";
                agentBundleDigest = agent.detail ?? null;
                left = agent.left || left;
              }
            }
            // Before the tools, so that a failed install holds back no home file.
            const home = yield* deliverHome(
              sources,
              state,
              release,
              activeProfile,
            );
            if (home !== null) {
              record("home-files", home.outcome, home.detail);
              for (const detail of home.attention) {
                attention.push({
                  step: "home-files",
                  kind: home.outcome,
                  detail,
                });
              }
              homeFailed = home.outcome === "failed";
              if (home.outcome === "changes") pullChanged = true;
              left = home.left || left;
            }
            if (!homeFailed && sources.privateRoot !== null) {
              const agentBun = yield* syncAgentBunStep(sources);
              if (agentBun !== null) {
                record("agent-bun", agentBun.outcome, agentBun.detail);
                for (const detail of agentBun.attention) {
                  attention.push({
                    step: "agent-bun",
                    kind: agentBun.outcome,
                    detail,
                  });
                }
                agentBunFailed = agentBun.outcome === "failed";
                if (
                  agentBun.outcome === "done" &&
                  agentBun.detail !== "up to date"
                ) {
                  pullChanged = true;
                }
                left = agentBun.left || left;
              }
            }
            if (!privateDepsFailed && !agentFailed) {
              const hooks = yield* reconcileHooks(sources);
              if (hooks !== null) {
                record("hooks-reconcile", hooks.outcome, hooks.detail);
                for (const detail of hooks.attention) {
                  attention.push({
                    step: "hooks-reconcile",
                    kind: hooks.outcome,
                    detail,
                  });
                }
                hooksFailed = hooks.outcome === "failed";
                hooksReconcileDetail = hooks.detail ?? null;
                left = hooks.left || left;
              }
            }
            // After the home files, which bring the wrapper it points the servers at.
            const servers = yield* pointMcpServers(
              sources,
              state,
              activeProfile,
            );
            if (servers !== null) {
              record("mcp-servers", servers.outcome, servers.detail);
              for (const detail of servers.attention) {
                attention.push({
                  step: "mcp-servers",
                  kind: servers.outcome,
                  detail,
                });
              }
              mcpFailed = servers.outcome === "failed";
              if (servers.outcome === "changes") pullChanged = true;
              left = servers.left || left;
            }
          }
          yield* finishPhase;
          let clientRecordFailed = false;
          if ((status === 0 || status === 1) && options.apply) {
            yield* enterPhase("toolsMs");
            stage = "tools";
            failingStep = "tools";
            yield* install(options.home, state);
            record("tools-after-sync", "done");
            const shadowed = yield* warnAboutShadowed(options);
            record("chosen-versions", shadowed.outcome, shadowed.detail);
            for (const detail of shadowed.attention) {
              attention.push({
                step: "chosen-versions",
                kind: shadowed.outcome,
                detail,
              });
            }
            const oldSchedule = yield* warnAboutSchedule(options);
            if (oldSchedule !== null) {
              record("schedule", "left", oldSchedule);
              attention.push({
                step: "schedule",
                kind: "left",
                detail: oldSchedule,
              });
            }
            if (!privateDepsFailed) {
              const clientRecordAfter = yield* refreshClientRecord(sources);
              if (clientRecordAfter !== null) {
                record(
                  "client-record-after-tools",
                  clientRecordAfter.outcome,
                  clientRecordAfter.detail,
                );
                for (const detail of clientRecordAfter.attention) {
                  attention.push({
                    step: "client-record-after-tools",
                    kind: clientRecordAfter.outcome,
                    detail,
                  });
                }
                clientRecordFailed = clientRecordAfter.outcome === "failed";
                if (clientRecordAfter.detail !== undefined) pullChanged = true;
                left = clientRecordAfter.left || left;
              }
            }
          }
          yield* finishPhase;
          const depsFailed = publicDepsFailed || privateDepsFailed;
          const postSyncFailures = [
            ...(depsFailed ? ["Bun dependency sync"] : []),
            ...(agentFailed ? ["agent bundle delivery"] : []),
            ...(homeFailed ? ["home file delivery"] : []),
            ...(agentBunFailed ? ["agent-bun dependency sync"] : []),
            ...(hooksFailed ? ["hook reconciliation"] : []),
            ...(mcpFailed ? ["MCP server configuration"] : []),
            ...(clientRecordFailed ? ["client install record refresh"] : []),
          ];
          if (status === 1 && options.apply) {
            yield* options.say.err(
              "Dotfiles pull: managed changes remain after applying, listed above under drift; the pair is not recorded as applied, and the next pull retries them",
            );
          } else if (
            status === 0 &&
            postSyncFailures.length > 0 &&
            options.apply
          ) {
            yield* options.say.err(
              `Dotfiles pull: ${postSyncFailures.join(", ")} failed; the pair is not recorded as applied, and the next pull retries it`,
            );
          }
          if (
            status === 0 &&
            !depsFailed &&
            !agentFailed &&
            !hooksFailed &&
            !homeFailed &&
            !agentBunFailed &&
            !mcpFailed &&
            !clientRecordFailed &&
            options.apply &&
            release !== null
          ) {
            yield* enterPhase("finalizeMs");
            stage = "finalize";
            // A repeat keeps the original installation date. When the tool check
            // will run, retire its old pass before publishing the installation,
            // even if the checker never starts.
            const check = installedCheckFor(sources, release);
            const skipDecision =
              check === null
                ? null
                : yield* check.canSkip({
                    changed: pullChanged,
                    agentBundleDigest,
                    hooksReconcileDetail,
                  });
            if (check !== null && skipDecision !== null && !skipDecision.skip) {
              failingStep = "installed-tools";
              yield* check.record(null);
            }
            failingStep = "receipt";
            yield* writeAppliedReceipt(state, release);
            receiptWritten = true;
            record("receipt", "done");
            failingStep = "old-builds";
            const roots = DeviceRoots.current({
              home: options.home,
              env: options.env,
            });
            const swept = yield* sweepOldBuilds(
              roots.claudeHome,
              path.join(state, "builds-out-of-use.json"),
              (yield* Clock.currentTimeMillis) / 1000,
              (options.machineStarted ?? machineStarted)(),
            );
            for (const [build, reason] of swept.left) {
              yield* options.say.err(
                `Old plugin build left in place: ${build}: ${reason}`,
              );
            }
            for (const build of swept.removed) {
              yield* options.say.err(
                `Dotfiles pull: removed the old plugin build ${build}`,
              );
            }
            record(
              "old-builds",
              "done",
              `${String(swept.removed.length)} removed`,
            );
            if (check !== null && skipDecision !== null && skipDecision.skip) {
              failingStep = "installed-tools";
              // Renew `at` in last-tool-check.json while preserving its exact passing shape,
              // so install monitors still see every finished pull without re-running Chrome.
              yield* check.record({ summary: "", broken: [], unclear: [] });
              const detail = `release and tools unchanged since ${skipDecision.checkedAt}`;
              yield* options.say.out(
                `Installed tools check skipped: ${detail}`,
              );
              record("installed-tools", "skipped", detail);
            }
            yield* finishPhase;
            // After the receipt, because a broken tool does not undo the installation.
            if (check !== null && skipDecision !== null && !skipDecision.skip) {
              yield* enterPhase("installedCheckMs");
              failingStep = "installed-tools";
              const tools = yield* checkInstalledTools(
                sources,
                check,
                skipDecision.toolsDigest,
              );
              record("installed-tools", tools.outcome, tools.detail);
              for (const detail of tools.attention) {
                attention.push({
                  step: "installed-tools",
                  kind: tools.outcome,
                  detail,
                });
              }
              left = tools.left || left;
              yield* finishPhase;
            }
          }
          // 1 from an applying pull says that a managed file/server still differs or a post-sync step failed.
          const exit: Status = status === 0 && left ? 1 : status;
          if (exit === 0) {
            stage = "complete";
            failingStep = "complete";
          } else if (exit === 1) {
            stage = "sync";
            failingStep = "sync";
          }
          return {
            ending: endingOf("pull", exit, steps, null),
            status: RUN_STATUSES[exit],
          };
        }).pipe(Effect.scoped),
      ).pipe(Effect.ensuring(finishPhase));
    }).pipe(
      Effect.catch((error) =>
        stop(
          error instanceof PullError && stage === "fetch"
            ? "stopped"
            : "failed",
          error.message,
        ),
      ),
      Effect.catchDefect((defect) =>
        stop(
          "failed",
          withStep(
            `dotfiles pull crashed with ${Cause.pretty(Cause.die(defect))}`,
            STEPS.crashed(),
          ),
        ),
      ),
    );
    return yield* interruptOnStopSignals(run).pipe(
      Effect.onExit(
        Effect.fnUntraced(function* (exit) {
          yield* finishPhase;
          const outcome = outcomeFromExit(exit);
          const finishedAt = DateTime.formatIso(yield* DateTime.now);
          if (options.apply) {
            const syncTimings = syncEnding?.timings;
            const pullPhases: PullPhases = {
              ...phases,
              ...(syncTimings !== undefined ? syncPhases(syncTimings) : {}),
            };
            const historyRecord: PullHistoryRecord = {
              start: DateTime.formatIso(startedAt),
              end: finishedAt,
              installed: receiptWritten,
              ...(knownRelease !== null ? { public: knownRelease.public } : {}),
              ...(knownRelease?.private !== undefined &&
              knownRelease.private !== null
                ? { private: knownRelease.private }
                : {}),
              status: outcome.status,
              exitCode: outcome.exitCode,
              phases: pullPhases,
            };
            yield* appendPullHistory(state, historyRecord, {
              maxRecords: options.maxPullHistory,
            }).pipe(
              Effect.catch((error) =>
                options.say.err(`Pull record not written: ${error.message}`),
              ),
            );
          }
          if (running === undefined) {
            return;
          }
          const report = syncEnding?.report;
          const reason = outcome.stop ?? syncEnding?.stop;
          const observed = syncEnding?.status;
          const leftSummary =
            observed === 0 &&
            outcome.status === "changes_remain" &&
            attention.length > 0
              ? attention.map(({ detail }) => detail).join("; ")
              : undefined;
          yield* writePullRun(
            state,
            {
              ...running,
              status: outcome.status,
              exitCode: outcome.exitCode,
              finishedAt,
              stage,
              configApplied: options.apply && observed === 0,
              toolsInstalled: steps.some(
                ({ step, outcome }) =>
                  step === "tools-after-sync" && outcome === "done",
              ),
              managedChanges:
                report?.managedChanges ?? (observed === 0 ? 0 : null),
              blockingIssues:
                report?.blockingIssues ??
                (observed === 0 || observed === 1 ? 0 : null),
              summary:
                reason ??
                leftSummary ??
                report?.summary ??
                outcome.status.replace("_", " "),
              attention: [
                ...(report?.attention ?? []),
                ...attention,
                ...(reason === undefined
                  ? []
                  : [
                      {
                        step: failingStep,
                        kind: outcome.status,
                        detail: reason,
                      },
                    ]),
              ],
            },
            "replace",
          ).pipe(
            Effect.catch((error) =>
              Exit.isSuccess(exit)
                ? Effect.fail(error)
                : options.say.err(`Dotfiles pull stopped: ${error.message}`),
            ),
          );
        }),
      ),
      Effect.catch((error) => stop("failed", error.message)),
      Effect.tap(({ ending }) =>
        // A sync that something blocks keeps its own mark.
        tellsOfMachine() && ending.exitCode < 2
          ? forgetStop(state)
          : Effect.void,
      ),
      Effect.map(({ ending }) => ending),
    );
  });
