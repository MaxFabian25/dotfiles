import { describe, expect, test } from "bun:test";
import * as path from "node:path";
import { Effect } from "effect";
import {
  DeviceRoots,
  editedOwned,
  loadSetup,
  staleEntries,
} from "../src/index.ts";

const REPO_ROOT = path.resolve(import.meta.dir, "../../..");
const PUBLIC_SETUP = path.join(REPO_ROOT, "setup");

describe("PublicSetupLocks", () => {
  test("every lock matches its entry", () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const setup = yield* loadSetup({
          publicRoot: PUBLIC_SETUP,
          privateRoot: null,
        });
        expect([...staleEntries(setup)].sort()).toEqual([]);
      }),
    ));

  test("every owned source matches the tree its entry pins", () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const setup = yield* loadSetup({
          publicRoot: PUBLIC_SETUP,
          privateRoot: null,
        });
        const edited = yield* editedOwned(setup, DeviceRoots.current());
        expect([...edited.keys()].sort()).toEqual([]);
      }),
    ));
});
