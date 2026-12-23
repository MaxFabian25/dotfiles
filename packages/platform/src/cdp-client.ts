import { Context, Duration, Effect, Layer, Predicate, Schema } from "effect";
import type { Scope } from "effect";
import { decodeJson } from "./json-text.ts";

export class CdpError extends Schema.TaggedError<
  CdpError,
  { readonly brand: unique symbol }
>()("CdpError", {
  method: Schema.String,
  message: Schema.String,
  // The call was sent and no answer came, so the browser may have carried it out.
  unanswered: Schema.optionalKey(Schema.Boolean),
}) {}

export interface CdpSession {
  // With a sessionId, the call goes to the target that Target.attachToTarget with flatten attached.
  readonly send: (
    method: string,
    params?: Readonly<Record<string, unknown>>,
    sessionId?: string,
  ) => Effect.Effect<unknown, CdpError>;
  readonly close: Effect.Effect<void>;
}

interface PendingCall {
  readonly method: string;
  readonly resolve: (value: unknown) => void;
  readonly reject: (error: CdpError) => void;
}

const connectWebSocket = (wsUrl: string): Effect.Effect<CdpSession, CdpError> =>
  Effect.callback<CdpSession, CdpError>((resume) => {
    const ws = new WebSocket(wsUrl);
    let nextId = 1;
    let opened = false;
    const pending = new Map<number, PendingCall>();

    const failAll = (message: string) => {
      for (const [, entry] of pending) {
        entry.reject(
          new CdpError({ method: entry.method, message, unanswered: true }),
        );
      }
      pending.clear();
    };

    const sendCall = (
      method: string,
      params?: Readonly<Record<string, unknown>>,
      sessionId?: string,
    ): Effect.Effect<unknown, CdpError> =>
      Effect.callback<unknown, CdpError>((resumeCall) => {
        if (ws.readyState !== WebSocket.OPEN) {
          resumeCall(
            Effect.fail(
              new CdpError({
                method,
                message: `CDP socket is not open (state=${String(ws.readyState)})`,
              }),
            ),
          );
          return;
        }
        const id = nextId;
        nextId += 1;
        pending.set(id, {
          method,
          resolve: (value) => {
            resumeCall(Effect.succeed(value));
          },
          reject: (error) => {
            resumeCall(Effect.fail(error));
          },
        });
        let payload: string;
        try {
          payload = JSON.stringify({
            id,
            method,
            params: params ?? {},
            ...(sessionId === undefined ? {} : { sessionId }),
          });
          ws.send(payload);
        } catch (error) {
          pending.delete(id);
          resumeCall(
            Effect.fail(
              new CdpError({
                method,
                message: error instanceof Error ? error.message : String(error),
              }),
            ),
          );
          return;
        }
        return Effect.sync(() => {
          pending.delete(id);
        });
      });

    let settled = false;
    const settleConnect = (effect: Effect.Effect<CdpSession, CdpError>) => {
      if (settled) {
        return;
      }
      settled = true;
      resume(effect);
    };

    ws.addEventListener("open", () => {
      opened = true;
      settleConnect(
        Effect.succeed({
          send: sendCall,
          close: Effect.sync(() => {
            ws.close();
          }),
        }),
      );
    });

    ws.addEventListener("message", (event) => {
      if (typeof event.data !== "string") {
        return;
      }
      let parsed: unknown;
      try {
        parsed = decodeJson(event.data);
      } catch {
        return;
      }
      if (
        !Predicate.isObject(parsed) ||
        !("id" in parsed) ||
        typeof parsed.id !== "number"
      ) {
        return;
      }
      const entry = pending.get(parsed.id);
      if (entry === undefined) {
        return;
      }
      pending.delete(parsed.id);
      if ("error" in parsed && Predicate.isObject(parsed.error)) {
        const errMsg =
          "message" in parsed.error && typeof parsed.error.message === "string"
            ? parsed.error.message
            : JSON.stringify(parsed.error);
        entry.reject(new CdpError({ method: entry.method, message: errMsg }));
        return;
      }
      entry.resolve("result" in parsed ? parsed.result : {});
    });

    ws.addEventListener("error", () => {
      if (!opened) {
        settleConnect(
          Effect.fail(
            new CdpError({
              method: "connect",
              message: `Failed to connect to ${wsUrl}`,
            }),
          ),
        );
      } else {
        failAll("CDP WebSocket error");
      }
    });

    ws.addEventListener("close", () => {
      if (!opened) {
        settleConnect(
          Effect.fail(
            new CdpError({
              method: "connect",
              message: `CDP WebSocket closed before opening (${wsUrl})`,
            }),
          ),
        );
      } else {
        failAll("CDP WebSocket closed");
      }
    });

    return Effect.sync(() => {
      if (!opened) {
        ws.close();
      }
    });
  });

export interface CdpSessionOptions {
  // How long to wait for the socket to open, such as while Chrome asks the user to allow remote debugging.
  readonly openTimeout?: Duration.Input;
  // How long each call may wait for its answer.
  readonly callTimeout?: Duration.Input;
}

const limitCalls = (
  session: CdpSession,
  limit: Duration.Input,
): CdpSession => ({
  ...session,
  send: (method, params, sessionId) =>
    Effect.timeoutOrElse(session.send(method, params, sessionId), {
      duration: limit,
      orElse: () =>
        Effect.fail(
          new CdpError({
            method,
            message: `no answer within ${Duration.format(Duration.fromInputUnsafe(limit))}`,
            unanswered: true,
          }),
        ),
    }),
});

const connect = (wsUrl: string, options: CdpSessionOptions | undefined) => {
  const limit = options?.openTimeout;
  const callLimit = options?.callTimeout;
  const opened =
    limit === undefined
      ? connectWebSocket(wsUrl)
      : Effect.timeoutOrElse(connectWebSocket(wsUrl), {
          duration: limit,
          orElse: () =>
            Effect.fail(
              new CdpError({
                method: "connect",
                message: `${wsUrl} did not open within ${Duration.format(Duration.fromInputUnsafe(limit))}`,
              }),
            ),
        });
  return callLimit === undefined
    ? opened
    : Effect.map(opened, (session) => limitCalls(session, callLimit));
};

export class CdpClient extends Context.Service<
  CdpClient,
  {
    // Opens a session that lasts until the scope closes. An interrupt ends the wait for it to open.
    readonly openSession: (
      wsUrl: string,
      options?: CdpSessionOptions,
    ) => Effect.Effect<CdpSession, CdpError, Scope.Scope>;
    readonly withSession: <A, E, R>(
      wsUrl: string,
      use: (session: CdpSession) => Effect.Effect<A, E, R>,
      options?: CdpSessionOptions,
    ) => Effect.Effect<A, E | CdpError, R>;
  }
>()("@dotfiles/platform/cdp-client/CdpClient") {
  static readonly layer = Layer.succeed(
    CdpClient,
    CdpClient.of({
      openSession: (wsUrl, options) =>
        Effect.acquireRelease(
          connect(wsUrl, options),
          (session) => session.close,
          { interruptible: true },
        ),
      withSession: (wsUrl, use, options) =>
        Effect.acquireUseRelease(
          connect(wsUrl, options),
          use,
          (session) => session.close,
        ),
    }),
  );
}
