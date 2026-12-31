import * as path from "node:path";
import {
  errorMessage,
  listActiveClaims,
  releaseClaim,
  takeClaim,
  waitClaim,
} from "@dotfiles/core";
import { HostInfo } from "@dotfiles/platform";
import { Cause, Console, Effect } from "effect";
import { jsonText } from "@dotfiles/platform/json";
import { parseStandardOptions } from "../options.ts";
import type { OptionSpec } from "../options.ts";
import { BaseRuntimeLayer } from "../runtime.ts";

const CLAIMS_HELP = [
  "usage: dotfiles claims [-h] [status|take|release|wait] [options]",
  "",
  "Inspect, take, wait on or release maintenance claims.",
  "",
  "options:",
  "  -h, --help         show this help message and exit",
  "  --dir DIR          override claims directory",
  "  --name NAME        claim name (or positional argument)",
  "  --who OWNER        who holds the claim, such as a thread's title or ID;",
  "                     take and release need it, with the same text in both.",
  "                     A helper adds its part, so that no other helper of the",
  "                     same thread can release its claim",
  "  --hours HOURS      lease duration in hours",
  "  --note TEXT        optional claim note",
  "  --timeout SECONDS  wait timeout in seconds (default: 300)",
  "  --poll-ms MS       wait poll interval in milliseconds",
].join("\n");

const CLAIMS_SPEC: OptionSpec = {
  values: [
    "--dir",
    "--name",
    "--who",
    "--hours",
    "--note",
    "--timeout",
    "--poll-ms",
  ],
  allowPositionals: true,
  help: CLAIMS_HELP,
};

const shellQuoted = (text: string) =>
  `'${text.replaceAll("'", String.raw`'\''`)}'`;

/**
 * Says what to type when `take` or `release` came without `--who`, and who holds the claim now.
 * It names only the addition, because a retyped command could lose `--dir` and act on another store.
 */
const explainMissingWho = Effect.fnUntraced(function* (
  sub: "take" | "release",
  claimsDir: string,
  name: string,
) {
  const active = yield* listActiveClaims(claimsDir);
  const holder = active.find((claim) => claim.name === name)?.record;
  yield* Console.error(
    `claims ${sub} requires --who, so that nobody uses another agent's claim by mistake. Type the same command again with this at its end: --who 'YOUR THREAD TITLE OR ID; AS A HELPER, YOUR PART TOO'`,
  );
  if (holder !== undefined) {
    yield* Console.error(
      `Claim ${name} is held by ${holder.who} until ${holder.until}. Only if that is you, type this at the end instead: --who ${shellQuoted(holder.who)}`,
    );
  }
  return 2;
});

export const runClaims = Effect.fn("runClaims")(function* (
  args: ReadonlyArray<string>,
) {
  const sub = args[0] ?? "status";
  if (sub === "-h" || sub === "--help") {
    yield* Console.log(CLAIMS_HELP);
    return 0;
  }
  const parsedRes = yield* parseStandardOptions(
    "Claims failed",
    args.slice(1),
    CLAIMS_SPEC,
  );
  if (!parsedRes.ok) {
    return parsedRes.exitCode;
  }

  const dirOverride = parsedRes.parsed.values.get("--dir");
  const nameFlag =
    parsedRes.parsed.values.get("--name") ?? parsedRes.parsed.positionals[0];
  const whoFlag = parsedRes.parsed.values.get("--who") ?? "";
  const hoursRaw = parsedRes.parsed.values.get("--hours");
  const note = parsedRes.parsed.values.get("--note");
  const timeoutRaw = parsedRes.parsed.values.get("--timeout");
  const pollMsRaw = parsedRes.parsed.values.get("--poll-ms");

  const runEffect = Effect.gen(function* () {
    const hostInfo = yield* HostInfo;
    const hostEnv = yield* hostInfo.current;
    const claimsDir = dirOverride ?? path.join(hostEnv.stateDir, "claims");

    if (sub === "status") {
      const active = yield* listActiveClaims(claimsDir);
      yield* Console.log(jsonText(active, 2));
      return 0;
    }
    if (sub === "take") {
      if (nameFlag === undefined) {
        yield* Console.error("claims take requires a claim name");
        return 2;
      }
      if (whoFlag.trim() === "") {
        return yield* explainMissingWho(sub, claimsDir, nameFlag);
      }
      const hours =
        hoursRaw !== undefined ? Number.parseFloat(hoursRaw) : undefined;
      const record = yield* takeClaim({
        claimsDir,
        name: nameFlag,
        who: whoFlag,
        hours,
        note,
      });
      yield* Console.log(jsonText(record, 2));
      return 0;
    }
    if (sub === "release") {
      if (nameFlag === undefined) {
        yield* Console.error("claims release requires a claim name");
        return 2;
      }
      if (whoFlag.trim() === "") {
        return yield* explainMissingWho(sub, claimsDir, nameFlag);
      }
      const released = yield* releaseClaim(claimsDir, nameFlag, whoFlag);
      yield* Console.log(jsonText({ released }));
      return 0;
    }
    if (sub === "wait") {
      if (nameFlag === undefined) {
        yield* Console.error("claims wait requires a claim name");
        return 2;
      }
      const timeoutSeconds =
        timeoutRaw !== undefined ? Number.parseFloat(timeoutRaw) : 300;
      const pollIntervalMs =
        pollMsRaw !== undefined ? Number.parseFloat(pollMsRaw) : undefined;
      const result = yield* waitClaim({
        claimsDir,
        name: nameFlag,
        timeoutSeconds,
        pollIntervalMs,
      });
      yield* Console.log(jsonText(result, 2));
      if (result.status === "timeout") {
        yield* Console.error(
          `Claim ${result.claim} is still held by ${result.holder.who} until ${result.holder.until}`,
        );
        return 124;
      }
      return 0;
    }
    yield* Console.error(`Unknown claims subcommand: ${sub}`);
    return 2;
  });

  return yield* runEffect.pipe(
    Effect.provide(BaseRuntimeLayer),
    Effect.catchTag("ClaimConflictError", (conflict) =>
      Effect.gen(function* () {
        yield* Console.error(
          `Claim ${conflict.claim} is held by ${conflict.holder.who} until ${conflict.holder.until}`,
        );
        return 3;
      }),
    ),
    Effect.catch((error) =>
      Effect.gen(function* () {
        yield* Console.error(`Claims failed: ${errorMessage(error)}`);
        return 1;
      }),
    ),
    Effect.catchCause((cause) =>
      Effect.gen(function* () {
        yield* Console.error(`Claims failed: ${Cause.pretty(cause)}`);
        return 1;
      }),
    ),
  );
});
