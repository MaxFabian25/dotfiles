import { expect, test } from "vite-plus/test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { TASKS } from "../harness.ts";
import { copyTaskInputs } from "../run-writers.ts";

test("the Prose chart review and Cronlet workspaces keep their original Python inputs", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "prose-inputs-"));
  try {
    for (const { task, files } of [
      { task: "chart-review", files: ["charts/margin_by_category.py"] },
      {
        task: "cronlet-docs",
        files: [
          "cronlet/__init__.py",
          "cronlet/schedule.py",
          "cronlet/scheduler.py",
        ],
      },
    ]) {
      const destination = path.join(tmp, task);
      copyTaskInputs(task, destination);
      expect(fs.existsSync(path.join(destination, "prompt.txt"))).toBe(false);
      for (const file of files) {
        expect(fs.readFileSync(path.join(destination, file))).toEqual(
          fs.readFileSync(path.join(TASKS, task, file + ".txt")),
        );
        expect(fs.existsSync(path.join(destination, file + ".txt"))).toBe(
          false,
        );
      }
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
