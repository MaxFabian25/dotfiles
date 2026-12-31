// Claude Code's switch for a skill of the setup, on a device that both apps' observers read.
import { afterAll, beforeAll, expect, test } from "bun:test";
import * as path from "node:path";
import { computeIntent } from "../src/index.ts";
import { asRecord, cleanUp, read, write } from "./apply-fixtures.ts";
import type { Fixture } from "./apply-fixtures.ts";
import {
  observedDevice,
  observedPlan,
  observedUpdate,
} from "./observed-device.ts";

let f: Fixture;

const settingsFile = () => path.join(f.roots.claudeHome, "settings.json");
const switches = () =>
  asRecord(asRecord(JSON.parse(read(settingsFile())))["skillOverrides"]);

/** The next release has the loose skill in Claude Code, on or off. */
function place(claude: boolean): void {
  const { loose } = f.setup.loose;
  const lock = f.setup.lock["loose"];
  if (loose === undefined || lock === undefined) throw new Error("no loose");
  const skill = { ...loose, place: { ...loose.place, claude } };
  const digest = f.roots.treeDigestSync(f.looseSource);
  f.setup = {
    ...f.setup,
    loose: { loose: skill },
    lock: {
      ...f.setup.lock,
      loose: {
        ...lock,
        intent: computeIntent(skill, {}),
        placements: { ...lock.placements, claude: digest },
      },
    },
  };
}

beforeAll(async () => {
  f = observedDevice();
  place(false);
  expect(await observedUpdate(f)).toBeNull();
});
afterAll(cleanUp);

test("a skill that the setup turns on loses the switch that kept it off, and the user's own switches stay", async () => {
  expect(switches()).toEqual({ loose: "off" });
  write(
    path.join(f.roots.claudeHome, "skills", "mine", "SKILL.md"),
    "The user's own skill.\n",
  );
  write(
    settingsFile(),
    JSON.stringify({
      ...asRecord(JSON.parse(read(settingsFile()))),
      skillOverrides: { loose: "off", mine: "off", builtin: "off" },
    }),
  );

  place(true);
  expect(await observedUpdate(f)).toBeNull();
  expect(switches()).toEqual({ mine: "off", builtin: "off" });
  expect((await observedPlan(f)).changes).toEqual([]);

  place(false);
  expect(await observedUpdate(f)).toBeNull();
  expect(switches()).toEqual({ loose: "off", mine: "off", builtin: "off" });
});
