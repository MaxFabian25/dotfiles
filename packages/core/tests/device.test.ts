import { describe, expect, test } from "vite-plus/test";
import { Effect, Result } from "effect";
import { hashDeviceDescriptor } from "../src/index.ts";

describe("DeviceDescriptor", () => {
  test("decodes and hashes valid descriptors deterministically", () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const res = yield* hashDeviceDescriptor({
          id: "wsl-main",
          os: "linux",
          wsl: true,
        });
        expect(res.canonical).toBe('{"id":"wsl-main","os":"linux","wsl":true}');
        expect(res.sha256.length).toBe(64);
      }),
    ));

  test("rejects excess properties at the schema boundary", () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const res = yield* Effect.result(
          hashDeviceDescriptor({
            id: "wsl-main",
            os: "linux",
            wsl: true,
            extra: "nope",
          }),
        );
        expect(Result.isFailure(res)).toBe(true);
      }),
    ));
});
