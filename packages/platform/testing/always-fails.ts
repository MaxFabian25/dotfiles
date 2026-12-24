import { expect, test } from "bun:test";

// The workflow names this file to see that a failed test fails the run. Without ".test" in its name, no other run finds it.
test("fails", () => {
  expect("this test").toBe("failing");
});
