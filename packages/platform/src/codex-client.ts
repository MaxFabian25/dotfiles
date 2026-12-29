import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  Context,
  Deferred,
  Duration,
  Effect,
  Fiber,
  Match,
  Option,
  Predicate,
  Queue,
  Schema,
  SchemaGetter,
  SchemaIssue,
  Stream,
} from "effect";
import { ChildProcess } from "effect/process";
import { jsonText } from "./plain-json.ts";
import { safeErrorLines, safeText } from "./error-lines.ts";
import type { ConfiguredNames } from "./error-lines.ts";

export { HIDDEN, safeText } from "./error-lines.ts";

// What Codex says when it can't load the policy of its account's workspace, as version 0.180.0-alpha.24 words it. For a
// Business, Enterprise or Edu account, config/read and hooks/list load that policy before config.toml. A fault in
// config.toml gives the same error code and no other data, but other words: a syntax error starts with the path of the
// file, and in config/read a wrong value starts with `invalid configuration:`. A text that is missing here counts as a
// fault of the setup, so a sync stops.
// From codex-rs: cloud-config/src/{service,chatgpt,backend,validation}.rs and login/src/auth/manager.rs.
const WORKSPACE_POLICY_ERROR =
  /^(?:failed to read configuration layers: )?(?:Failed to load cloud config bundle|timed out (?:waiting for|refreshing) cloud config bundle|invalid cloud config bundle|Managed configuration sign-in is required|Your authentication session could not be refreshed|Your access token could not be refreshed)/u;

/** Whether Codex failed because it can't load its workspace's policy, from its own words before any are hidden. */
export const isWorkspacePolicyError = (words: string): boolean =>
  WORKSPACE_POLICY_ERROR.test(words);

/** Codex answered no. */
export class CodexRefused extends Schema.TaggedError<
  CodexRefused,
  { readonly brand: unique symbol }
>()("CodexRefused", {
  method: Schema.String,
  code: Schema.Finite,
  /** Codex's own words, as safe text. */
  reason: Schema.String,
  /** Codex can't load its workspace's policy, which depends on its account and not on the setup. */
  workspacePolicy: Schema.Boolean,
}) {
  override get message() {
    const why = this.workspacePolicy
      ? " because it can't load its workspace's policy"
      : "";
    return `Codex refused ${this.method}${why} (code ${String(this.code)}): ${this.reason}`;
  }
}

/** Codex gave no answer that can be used. */
export class CodexGone extends Schema.TaggedError<
  CodexGone,
  { readonly brand: unique symbol }
>()("CodexGone", {
  method: Schema.String,
  why: Schema.Literals(["not-started", "ended", "timed-out", "unreadable"]),
  reason: Schema.String,
  /** The last lines Codex wrote to its error output, as safe text. */
  errorLines: Schema.Array(Schema.String),
}) {
  override get message() {
    const last =
      this.errorLines.findLast((line) => /\berror\b/iu.test(line)) ??
      this.errorLines.at(-1);
    return last === undefined ? this.reason : `${this.reason}: ${last}`;
  }
}

/** One question to Codex, with the shape of its answer. An answer may hold more fields than the shape names. */
export interface CodexRequest<Answer> {
  readonly method: string;
  readonly params?: Schema.JsonObject | undefined;
  readonly answer: Schema.ConstraintDecoder<Answer>;
}

export interface Codex {
  readonly ask: <Answer>(
    request: CodexRequest<Answer>,
  ) => Effect.Effect<Answer, CodexRefused | CodexGone>;
}

export interface CodexSessionOptions {
  /** The program and all its arguments, such as `codex app-server --stdio`. */
  readonly command: readonly [string, ...Array<string>];
  /** The whole environment of the child. */
  readonly env: Readonly<Record<string, string | undefined>>;
  /** The Codex home, which replaces CODEX_HOME in the environment. */
  readonly home?: string | undefined;
  readonly cwd?: string | undefined;
  readonly clientName: string;
  readonly experimentalApi?: boolean | undefined;
  /** How long Codex may take for each answer. */
  readonly limit: Duration.Input;
}

/** The names that safe text about the Codex home may show. A file that Codex can't read either gives none. */
export const configuredNames = (home: string): Effect.Effect<ConfiguredNames> =>
  Effect.try({
    try: (): unknown =>
      Bun.TOML.parse(fs.readFileSync(path.join(home, "config.toml"), "utf8")),
    catch: () => "unreadable" as const,
  }).pipe(
    Effect.map((config) => {
      const keys = (table: string) =>
        Predicate.hasProperty(config, table) &&
        Predicate.isObject(config[table])
          ? Object.keys(config[table])
          : [];
      return new Set([
        ...keys("marketplaces"),
        ...keys("mcp_servers"),
        ...keys("plugins").flatMap((id) => [id, ...id.split("@")]),
      ]);
    }),
    Effect.orElseSucceed(() => new Set<string>()),
  );

/** The names in the configuration of the Codex whose answer is being read. */
const AnsweringNames = Context.Reference<ConfiguredNames>(
  "@dotfiles/platform/codex-client/AnsweringNames",
  { defaultValue: () => new Set() },
);

/** What Codex found wrong with a file, as safe text. It comes as text or with the path of the file. */
const problemText = (problem: unknown, names: ConfiguredNames): string =>
  safeText(
    Predicate.hasProperty(problem, "message")
      ? `${Predicate.hasProperty(problem, "path") ? `${String(problem.path)}: ` : ""}${String(problem.message)}`
      : String(problem),
    names,
  );
const Problem = Schema.Unknown.pipe(
  Schema.decodeTo(Schema.String, {
    decode: SchemaGetter.transformEffect((problem: unknown) =>
      Effect.map(AnsweringNames, (names) => problemText(problem, names)),
    ),
    encode: SchemaGetter.passthrough({ strict: false }),
  }),
);

/** Why Codex can't list the hooks of a folder. */
const HooksError = Schema.Unknown.pipe(
  Schema.decodeTo(
    Schema.Struct({
      text: Schema.String,
      /** As in `CodexRefused`. */
      workspacePolicy: Schema.Boolean,
    }),
    {
      decode: SchemaGetter.transformEffect((problem: unknown) =>
        Effect.map(AnsweringNames, (names) => ({
          text: problemText(problem, names),
          workspacePolicy:
            Predicate.hasProperty(problem, "message") &&
            isWorkspacePolicyError(String(problem.message)),
        })),
      ),
      encode: SchemaGetter.passthrough({ strict: false }),
    },
  ),
);

const CodexHook = Schema.Struct({
  key: Schema.NonEmptyString,
  source: Schema.String,
  enabled: Schema.Boolean,
  trustStatus: Schema.String,
  pluginId: Schema.optional(Schema.NullOr(Schema.String)),
  sourcePath: Schema.optional(Schema.String),
  currentHash: Schema.optional(Schema.String),
  /** Only a command hook has one. */
  command: Schema.optional(Schema.NullOr(Schema.String)),
});
export type CodexHook = typeof CodexHook.Type;

const HooksList = Schema.Struct({
  data: Schema.Array(
    Schema.Struct({
      cwd: Schema.String,
      hooks: Schema.Array(CodexHook),
      warnings: Schema.Array(Problem),
      errors: Schema.Array(HooksError),
    }),
  ),
});

/** The hooks Codex finds from each folder, with whether it trusts them. */
export const hooksList = (
  cwds: ReadonlyArray<string>,
): CodexRequest<typeof HooksList.Type> => ({
  method: "hooks/list",
  params: { cwds },
  answer: HooksList,
});

const CodexSkill = Schema.Struct({
  name: Schema.String,
  path: Schema.String,
  enabled: Schema.Boolean,
  pluginId: Schema.optional(Schema.NullOr(Schema.String)),
});
export type CodexSkill = typeof CodexSkill.Type;

const SkillsList = Schema.Struct({
  data: Schema.Array(
    Schema.Struct({
      cwd: Schema.String,
      skills: Schema.Array(CodexSkill),
      errors: Schema.Array(Problem),
    }),
  ),
});

/** The skills Codex finds from each folder, read from disk again. */
export const skillsList = (
  cwds: ReadonlyArray<string>,
): CodexRequest<typeof SkillsList.Type> => ({
  method: "skills/list",
  params: { cwds, forceReload: true },
  answer: SkillsList,
});

const ConfigLayers = Schema.Struct({
  layers: Schema.Array(
    Schema.Struct({
      name: Schema.Struct({
        type: Schema.String,
        profile: Schema.optional(Schema.NullOr(Schema.String)),
      }),
      version: Schema.String,
    }),
  ),
});

/** The files and other places that Codex takes its configuration from, each with the version that it has now. */
export const configLayers: CodexRequest<typeof ConfigLayers.Type> = {
  method: "config/read",
  params: { includeLayers: true },
  answer: ConfigLayers,
};

/** Merge one value into a configuration file of Codex. With expectedVersion, Codex refuses when the file has another
 * version by then. */
export const configUpsert = (edit: {
  readonly filePath: string;
  readonly keyPath: string;
  readonly value: Schema.Json;
  readonly expectedVersion?: string;
}): CodexRequest<unknown> => ({
  method: "config/value/write",
  params: { ...edit, mergeStrategy: "upsert" },
  answer: Schema.Unknown,
});

/** Callers look for phrases in a refusal, so it keeps more than a line of error output does. */
const REFUSAL_WIDTH = 4_000;
/** How long a stopped Codex may take to end before it is killed. */
const STOP_GRACE = "2 seconds";
/** How long to wait for the exit code and the rest of the error output once Codex has closed its output. */
const LAST_WORDS = "2 seconds";

// Codex sends answers, and also notices and questions of its own. Only an answer has an id and no method.
const Message = Schema.fromJsonString(
  Schema.Struct({
    id: Schema.optional(
      Schema.NullOr(Schema.Union([Schema.String, Schema.Finite])),
    ),
    method: Schema.optional(Schema.String),
    result: Schema.optional(Schema.Unknown),
    error: Schema.optional(Schema.Unknown),
  }),
);
type Message = typeof Message.Type;

const Refusal = Schema.Struct({
  code: Schema.Finite,
  message: Schema.optional(Schema.String),
});

const issuesOf = SchemaIssue.makeFormatterStandardSchemaV1();

/** Read a value that Codex wrote. A mismatch names the place, never the value, which can be private. */
const read = <A>(
  shape: Schema.ConstraintDecoder<A>,
  value: unknown,
): Effect.Effect<A, string> =>
  // oxlint-disable-next-line anti-slop/require-excess-property-error -- a request names only the fields that it reads.
  Schema.decodeUnknownEffect(shape, { onExcessProperty: "ignore" })(value).pipe(
    Effect.mapError(
      ({ issue }) =>
        issuesOf(issue).issues[0]?.path?.map(String).join(".") ||
        "the whole answer",
    ),
  );

/** Quote one argument for cmd.exe. */
export function quoteCmdArg(arg: string): string {
  if (!/[\s"&|<>^()]/u.test(arg) && arg.length > 0) {
    return arg;
  }
  return `"${arg.replaceAll('"', '\\"')}"`;
}

/** Windows runs a .cmd or .bat file only through its command shell. */
function childCommand(options: CodexSessionOptions) {
  const [program, ...args] = options.command;
  const batch =
    process.platform === "win32" &&
    [".cmd", ".bat"].includes(path.extname(program).toLowerCase());
  return batch
    ? {
        program: options.command.map(quoteCmdArg).join(" "),
        args: [],
        shell: options.env["COMSPEC"] ?? "cmd.exe",
      }
    : { program, args, shell: false };
}

/** Start `codex app-server` and introduce this program to it. Closing the scope stops Codex and all it started. */
export const codexSession = Effect.fn("codexSession")(function* (
  options: CodexSessionOptions,
) {
  const { program, args, shell } = childCommand(options);
  const names = yield* configuredNames(
    options.home ??
      options.env["CODEX_HOME"] ??
      path.join(os.homedir(), ".codex"),
  );
  const outbox = yield* Queue.unbounded<string>();
  const child = yield* ChildProcess.make(program, args, {
    cwd: options.cwd,
    env: {
      ...Object.fromEntries(
        Object.entries(options.env).filter(
          ([key]) => key.toUpperCase() !== "GIT_ALLOW_PROTOCOL",
        ),
      ),
      ...(options.home === undefined ? {} : { CODEX_HOME: options.home }),
      // Codex's app-server refreshes configured Git marketplaces on startup, replacing clones and
      // installed copies without saving edits. A colon allows no Git transport protocol, also on
      // Windows where an empty value can be dropped, so the refresh fails before touching disk.
      GIT_ALLOW_PROTOCOL: ":",
    },
    shell,
    stdin: Stream.fromQueue(outbox).pipe(Stream.encodeText),
    forceKillAfter: STOP_GRACE,
  }).pipe(
    Effect.mapError(
      ({ reason }) =>
        new CodexGone({
          method: "initialize",
          why: "not-started",
          reason: `Codex did not start (${reason._tag}): ${options.command[0]}`,
          errorLines: [],
        }),
    ),
  );

  const errorOutput: Array<Uint8Array> = [];
  const errorOutputRead = yield* child.stderr.pipe(
    Stream.runForEach((chunk) => Effect.sync(() => errorOutput.push(chunk))),
    Effect.ignore,
    Effect.forkScoped,
  );
  const errorLines = () => safeErrorLines(Buffer.concat(errorOutput), names);

  const waiting = new Map<number, Deferred.Deferred<Message>>();
  const ended = yield* Deferred.make<string>();
  // A program in front of Codex, such as a launcher, can print a line of its own. Codex itself never did in our
  // recordings, so such a line is only counted, and each question keeps its limit.
  let strayLines = 0;
  yield* child.stdout.pipe(
    Stream.decodeText,
    Stream.splitLines,
    Stream.filter((line) => line.trim() !== ""),
    Stream.runForEach((line) =>
      read(Message, line).pipe(
        Effect.match({
          onFailure: () => {
            strayLines += 1;
          },
          onSuccess: (message) => {
            if (
              typeof message.id === "number" &&
              message.method === undefined
            ) {
              const answer = waiting.get(message.id);
              if (answer !== undefined) {
                Deferred.doneUnsafe(answer, Effect.succeed(message));
              }
            }
          },
        }),
      ),
    ),
    Effect.ignore,
    Effect.andThen(
      child.exitStatus.pipe(
        Effect.option,
        Effect.timeoutOption(LAST_WORDS),
        Effect.map(Option.flatten),
      ),
    ),
    Effect.tap(
      Fiber.await(errorOutputRead).pipe(Effect.timeoutOption(LAST_WORDS)),
    ),
    Effect.flatMap((status) =>
      Deferred.succeed(
        ended,
        Option.match(status, {
          onNone: () => "it closed its output",
          onSome: Match.valueTags({
            Exited: ({ code }) => `exit code ${String(code)}`,
            Signaled: ({ signal }) => signal,
          }),
        }),
      ),
    ),
    Effect.forkScoped,
  );

  const gone = (method: string, why: CodexGone["why"], reason: string) =>
    new CodexGone({
      method,
      why,
      reason:
        strayLines === 0
          ? reason
          : `${reason}, after ${String(strayLines)} unreadable output line(s)`,
      errorLines: why === "unreadable" ? [] : errorLines(),
    });

  const send = (message: {
    readonly id?: number;
    readonly method: string;
    readonly params?: Schema.JsonObject | undefined;
  }) => Queue.offer(outbox, `${jsonText({ jsonrpc: "2.0", ...message })}\n`);

  let nextId = 0;
  const ask: Codex["ask"] = Effect.fnUntraced(function* ({
    method,
    params,
    answer,
  }) {
    nextId += 1;
    const id = nextId;
    const unreadable = (place: string) =>
      gone(
        method,
        "unreadable",
        `Codex answered ${method} in an unknown shape, at ${place}`,
      );
    return yield* Effect.gen(function* () {
      const answered = yield* Deferred.make<Message>();
      waiting.set(id, answered);
      yield* send({ id, method, params });
      const message = yield* Effect.raceFirst(
        Deferred.await(answered),
        Deferred.await(ended).pipe(
          Effect.flatMap((how) =>
            Effect.fail(
              gone(
                method,
                "ended",
                `Codex ended before it answered ${method} (${how})`,
              ),
            ),
          ),
        ),
      );
      if (message.error !== undefined && message.error !== null) {
        const refusal = yield* read(Refusal, message.error).pipe(
          Effect.mapError((place) => unreadable(`error.${place}`)),
        );
        return yield* new CodexRefused({
          method,
          code: refusal.code,
          reason:
            refusal.message === undefined
              ? "no reason given"
              : safeText(refusal.message, names, REFUSAL_WIDTH),
          workspacePolicy: isWorkspacePolicyError(refusal.message ?? ""),
        });
      }
      return yield* read(answer, message.result).pipe(
        Effect.provideService(AnsweringNames, names),
        Effect.mapError(unreadable),
      );
    }).pipe(
      Effect.timeoutOrElse({
        duration: options.limit,
        orElse: () =>
          Effect.fail(
            gone(
              method,
              "timed-out",
              `Codex timed out: no answer to ${method} within ${Duration.format(Duration.fromInputUnsafe(options.limit))}`,
            ),
          ),
      }),
      Effect.ensuring(Effect.sync(() => waiting.delete(id))),
    );
  });

  yield* ask({
    method: "initialize",
    params: {
      clientInfo: { name: options.clientName, version: "1.0.0" },
      ...(options.experimentalApi === true
        ? { capabilities: { experimentalApi: true } }
        : {}),
    },
    answer: Schema.Unknown,
  });
  yield* send({ method: "initialized" });
  return { ask } satisfies Codex;
});
