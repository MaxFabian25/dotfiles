import { describe, expect, test } from "bun:test";
import { Effect, Fiber, Predicate, Result } from "effect";
import { CdpClient } from "../src/index.ts";

describe("CdpClient", () => {
  test("executes CDP JSON-RPC calls over WebSocket and surfaces remote CDP errors", async () => {
    const server = Bun.serve({
      port: 0,
      fetch(req, srv) {
        if (srv.upgrade(req)) {
          return undefined;
        }
        return new Response("upgrade required", { status: 426 });
      },
      websocket: {
        message(ws, raw) {
          const parsed: unknown = JSON.parse(String(raw));
          if (
            !Predicate.isObject(parsed) ||
            typeof parsed["id"] !== "number" ||
            typeof parsed["method"] !== "string"
          ) {
            return;
          }
          if (parsed["method"] === "Runtime.evaluate") {
            ws.send(
              JSON.stringify({
                id: parsed["id"],
                result: { result: { value: "pong" } },
              }),
            );
          } else {
            ws.send(
              JSON.stringify({
                id: parsed["id"],
                error: { code: -32601, message: "Method not found" },
              }),
            );
          }
        },
      },
    });

    try {
      const wsUrl = `ws://127.0.0.1:${String(server.port)}/devtools/page/1`;
      await Effect.runPromise(
        Effect.gen(function* () {
          const cdp = yield* CdpClient;
          yield* cdp.withSession(wsUrl, (session) =>
            Effect.gen(function* () {
              const ok = yield* session.send("Runtime.evaluate", {
                expression: "'pong'",
              });
              expect(ok).toEqual({ result: { value: "pong" } });

              const bad = yield* Effect.result(session.send("Unknown.method"));
              expect(Result.isFailure(bad)).toBe(true);
              if (Result.isFailure(bad)) {
                expect(bad.failure._tag).toBe("CdpError");
                expect(bad.failure.message).toContain("Method not found");
              }
            }),
          );
        }).pipe(Effect.provide(CdpClient.layer)),
      );
    } finally {
      await server.stop(true);
    }
  });

  test("sends a call to an attached target's session only when asked", async () => {
    const received: Array<unknown> = [];
    const server = Bun.serve({
      port: 0,
      fetch(req, srv) {
        return srv.upgrade(req)
          ? undefined
          : new Response("upgrade required", { status: 426 });
      },
      websocket: {
        message(ws, raw) {
          const parsed: unknown = JSON.parse(String(raw));
          received.push(parsed);
          if (Predicate.isObject(parsed)) {
            ws.send(JSON.stringify({ id: parsed["id"], result: {} }));
          }
        },
      },
    });
    try {
      await Effect.runPromise(
        Effect.gen(function* () {
          const cdp = yield* CdpClient;
          yield* cdp.withSession(
            `ws://127.0.0.1:${String(server.port)}/devtools/browser/1`,
            (session) =>
              Effect.gen(function* () {
                yield* session.send("Target.getTargets");
                yield* session.send(
                  "Runtime.evaluate",
                  { expression: "1" },
                  "S1",
                );
              }),
          );
        }).pipe(Effect.provide(CdpClient.layer)),
      );
      expect(received).toEqual([
        { id: 1, method: "Target.getTargets", params: {} },
        {
          id: 2,
          method: "Runtime.evaluate",
          params: { expression: "1" },
          sessionId: "S1",
        },
      ]);
    } finally {
      await server.stop(true);
    }
  });

  test("stops waiting for a socket that does not open within openTimeout", async () => {
    // A server that takes the connection and never answers its upgrade, as Chrome does while it asks the user.
    const silent = Bun.listen({
      hostname: "127.0.0.1",
      port: 0,
      socket: { data() {} },
    });
    try {
      const outcome = await Effect.runPromise(
        Effect.gen(function* () {
          const cdp = yield* CdpClient;
          return yield* Effect.result(
            cdp.withSession(
              `ws://127.0.0.1:${String(silent.port)}/devtools/browser/1`,
              () => Effect.succeed("opened"),
              { openTimeout: "100 millis" },
            ),
          );
        }).pipe(Effect.provide(CdpClient.layer)),
      );
      expect(Result.isFailure(outcome)).toBe(true);
      if (Result.isFailure(outcome)) {
        expect(outcome.failure.method).toBe("connect");
        expect(outcome.failure.message).toContain("did not open within 100ms");
      }
    } finally {
      silent.stop(true);
    }
  });

  test("an interrupt ends the wait for a session to open, and its socket", async () => {
    const asked = Promise.withResolvers<undefined>();
    const closed = Promise.withResolvers<undefined>();
    const silent = Bun.listen({
      hostname: "127.0.0.1",
      port: 0,
      socket: {
        data: () => {
          asked.resolve(undefined);
        },
        close: () => {
          closed.resolve(undefined);
        },
      },
    });
    try {
      await Effect.runPromise(
        Effect.gen(function* () {
          const cdp = yield* CdpClient;
          const opening = yield* Effect.forkChild(
            Effect.scoped(
              cdp.openSession(
                `ws://127.0.0.1:${String(silent.port)}/devtools/browser/1`,
              ),
            ),
          );
          yield* Effect.promise(() => asked.promise);
          yield* Fiber.interrupt(opening);
          yield* Effect.promise(() => closed.promise);
        }).pipe(Effect.provide(CdpClient.layer)),
      );
    } finally {
      silent.stop(true);
    }
  });

  test("stops waiting for a call without an answer within callTimeout", async () => {
    const server = Bun.serve({
      port: 0,
      fetch: (req, srv) =>
        srv.upgrade(req)
          ? undefined
          : new Response("upgrade required", { status: 426 }),
      websocket: {
        message(ws, raw) {
          const parsed: unknown = JSON.parse(String(raw));
          if (Predicate.isObject(parsed) && parsed["method"] === "Page.quick") {
            ws.send(JSON.stringify({ id: parsed["id"], result: {} }));
          }
        },
      },
    });
    try {
      const outcome = await Effect.runPromise(
        Effect.gen(function* () {
          const cdp = yield* CdpClient;
          const session = yield* cdp.openSession(
            `ws://127.0.0.1:${String(server.port)}/devtools/page/1`,
            { callTimeout: "100 millis" },
          );
          const silent = yield* Effect.result(session.send("Page.silent"));
          return { silent, quick: yield* session.send("Page.quick") };
        }).pipe(Effect.scoped, Effect.provide(CdpClient.layer)),
      );
      expect(outcome.silent).toMatchObject({
        failure: { method: "Page.silent", message: "no answer within 100ms" },
      });
      expect(outcome.quick).toEqual({});
    } finally {
      await server.stop(true);
    }
  });
});
