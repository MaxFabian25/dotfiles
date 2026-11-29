import { describe, expect, test } from "bun:test";
import { Effect, Predicate, Result } from "effect";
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
});
