import { describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";

const VISUAL_ROOT = path.resolve(import.meta.dir, "..");
const PLUGIN_DIR = path.join(VISUAL_ROOT, "plugin");
const figures = [
  "mechanism",
  "process",
  "snapshots",
  "alternatives",
  "system",
  "derivation",
];

function asRecord(value: unknown): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error("Expected JSON object");
  }
  return Object.fromEntries(Object.entries(value));
}

describe("VisualKitTests", () => {
  test("plugin manifest points to effect-visual", () => {
    const manifest = asRecord(
      JSON.parse(
        fs.readFileSync(
          path.join(PLUGIN_DIR, ".codex-plugin", "plugin.json"),
          "utf8",
        ),
      ),
    );
    expect(manifest["name"]).toBe("visual");
    expect(
      typeof manifest["version"] === "string" &&
        /^\d+\.\d+\.\d+\+dotfiles\.\d{8}$/u.test(manifest["version"]),
    ).toBe(true);
    expect(manifest["description"]).toContain("effect-visual");
    expect(asRecord(manifest["interface"])["websiteURL"]).toBe(
      "https://github.com/MaxFabian25/effect-visual",
    );
  });

  test("retired python and vanilla js engine files are absent", () => {
    expect(fs.existsSync(path.join(PLUGIN_DIR, "kit"))).toBe(false);
    expect(fs.existsSync(path.join(PLUGIN_DIR, "scripts"))).toBe(false);
    expect(fs.existsSync(path.join(VISUAL_ROOT, "scripts"))).toBe(false);
  });

  test("the skill reaches the design index and portable examples through package-local links", () => {
    const root = path.join(PLUGIN_DIR, "skills", "show-me");
    const files = new Set<string>();
    function visit(file: string) {
      if (files.has(file)) return;
      files.add(file);
      const body = fs.readFileSync(file, "utf8");
      if (!file.endsWith(".md")) return;
      for (const [, href] of body.matchAll(/\]\(([^)#\s]+)(?:#[^)]*)?\)/gu)) {
        if (href === undefined || href.startsWith("https://")) continue;
        const next = path.resolve(path.dirname(file), href);
        expect(next.startsWith(root + path.sep)).toBe(true);
        visit(next);
      }
    }
    visit(path.join(root, "SKILL.md"));
    const references = path.join(root, "references");
    for (const guide of ["thread.md", "look.md", "design-sources.md"]) {
      expect(files.has(path.join(references, guide)), guide).toBe(true);
    }
    for (const [name, tag] of Object.entries({
      braking: "Braking",
      counter: "Timeout",
      savings: "Savings",
      lookup: "Lookup",
      wing: "Wing",
      gears: "Gears",
      threshold: "Threshold",
    })) {
      const file = path.join(references, name + ".json");
      expect(files.has(file)).toBe(true);
      const source = asRecord(JSON.parse(fs.readFileSync(file, "utf8")));
      expect(Object.keys(source)).toEqual(["model"]);
      expect(asRecord(source["model"])["_tag"]).toBe(tag);
    }
    for (const name of [
      ...figures,
      "workweek",
      "receiver",
      "accuracy",
      "rates",
      "scatter",
      "connected",
      "linked",
      "requests",
      "variants",
      "flow",
      "map",
      "illustration",
      "simulation",
    ]) {
      const file = path.join(references, name + ".json");
      expect(files.has(file)).toBe(true);
      const spec = asRecord(JSON.parse(fs.readFileSync(file, "utf8")));
      const context = asRecord(spec["context"]);
      for (const field of [
        spec["title"],
        context["source"],
        context["date"],
        context["conclusion"],
        context["limits"],
      ]) {
        expect(typeof field === "string" && field.trim().length > 0).toBe(true);
      }
      expect(Array.isArray(spec["blocks"]) && spec["blocks"].length > 0).toBe(
        true,
      );
    }
  });

  test.each(figures)(
    "%s teaches the whole example before any controls",
    (name) => {
      const file = path.join(
        PLUGIN_DIR,
        "skills",
        "show-me",
        "references",
        name + ".json",
      );
      const spec = asRecord(JSON.parse(fs.readFileSync(file, "utf8")));
      const blocks = spec["blocks"];
      if (!Array.isArray(blocks)) throw new Error("Missing explanation");
      const figure = asRecord(blocks[0]);
      expect(figure["_tag"]).toBe("Figure");
      expect(figure["layout"]).toBe(
        name === "alternatives" ? "parallel" : "sequence",
      );
      const frames = figure["frames"];
      if (!Array.isArray(frames)) throw new Error("Missing frames");
      const stages = frames.map(asRecord);
      if (name === "mechanism") {
        expect(asRecord(stages[0]?.["drawing"])["notes"]).toHaveLength(3);
      } else if (name === "system" || name === "alternatives") {
        expect(stages).toHaveLength(2);
      } else {
        expect(stages.length).toBeGreaterThanOrEqual(3);
      }
      for (const stage of stages) {
        const art = asRecord(stage["drawing"]);
        expect(art["paths"]).toBeArray();
        expect(art["paths"]).not.toHaveLength(0);
        for (const field of [stage["label"], stage["caption"], art["alt"]]) {
          expect(field).toMatch(/\S/u);
        }
        if (name === "derivation") expect(stage["equation"]).toMatch(/=/u);
      }
    },
  );

  test("the deadlines and overruns follow the recorded response times", () => {
    const references = path.join(PLUGIN_DIR, "skills", "show-me", "references");
    const read = (name: string) =>
      asRecord(
        JSON.parse(
          fs.readFileSync(path.join(references, name + ".json"), "utf8"),
        ),
      );
    const first = (name: string) => {
      const blocks = read(name)["blocks"];
      if (!Array.isArray(blocks)) throw new Error("Missing blocks");
      return asRecord(blocks[0]);
    };
    const requests = first("requests")["requests"];
    if (!Array.isArray(requests)) throw new Error("Missing trace");
    const times = new Map(
      requests.map(asRecord).map((row) => [row["label"], Number(row["end"])]),
    );
    const frames = first("alternatives")["frames"];
    if (!Array.isArray(frames)) throw new Error("Missing alternatives");
    for (const [i, deadline] of [320, 300].entries()) {
      const frame = asRecord(frames[i]);
      const art = asRecord(frame["drawing"]);
      const paths = art["paths"];
      if (!Array.isArray(paths)) throw new Error("Missing bars");
      const measures = paths
        .map(asRecord)
        .flatMap((p) => (p["measure"] ? [asRecord(p["measure"])] : []));
      expect(frame["label"]).toBe("Deadline: " + deadline + " ms");
      expect(measures).toContainEqual({
        name: "Deadline",
        unit: "ms",
        right: deadline,
      });
      const changes = ["Image", "Prices"].map((name) => {
        const end = times.get(name);
        if (end === undefined) throw new Error("Missing response");
        const late = end - deadline;
        if (late > 0)
          expect(measures).toContainEqual({
            name: name + " overrun",
            unit: "ms",
            left: deadline,
            right: end,
          });
        return name + " " + (late > 0 ? "−" + late : "0") + " ms";
      });
      expect(frame["equation"]).toBe(changes.join(" · "));
    }
    const model = asRecord(read("threshold")["model"]);
    expect(model).toMatchObject({
      direction: "atMost",
      unit: "ms",
      limit: 320,
      cases: ["Prices", "Image"].map((label) => ({
        label,
        value: times.get(label),
      })),
    });
  });

  test("the workweek ranks the plans under a shared minimum and shows the original hours", () => {
    const file = path.join(
      PLUGIN_DIR,
      "skills",
      "show-me",
      "references",
      "workweek.json",
    );
    const spec = asRecord(JSON.parse(fs.readFileSync(file, "utf8")));
    const blocks = spec["blocks"];
    if (!Array.isArray(blocks)) throw new Error("Missing workweek blocks");
    const trial = asRecord(blocks[0]);
    const goal = asRecord(trial["decision"]);
    expect(goal).toMatchObject({
      budget: 22,
      costUnit: "h",
      target: 5,
      resultUnit: "days",
    });
    const chart = asRecord(trial["chart"]);
    expect(asRecord(chart["referenceLine"])["value"]).toBe(goal["assumption"]);
    const series = chart["series"];
    if (!Array.isArray(series)) throw new Error("Missing schedules");
    expect(asRecord(series[0])["values"]).toEqual([2, 6, 3, 5, 6]);
  });

  test("every link between the files of the skills leads to a file", () => {
    const skills = path.join(PLUGIN_DIR, "skills");
    const files = fs
      .readdirSync(skills, { recursive: true, encoding: "utf8" })
      .filter((name) => name.endsWith(".md"))
      .map((name) => path.join(skills, name));
    const links = files.flatMap((file) =>
      Array.from(
        fs.readFileSync(file, "utf8").matchAll(/\]\((?![a-z]+:|#)([^)#\s]+)/gu),
        ([, target = ""]) => ({ file, target }),
      ),
    );
    expect(links.length).toBeGreaterThan(10);
    expect(
      links.filter(
        ({ file, target }) =>
          !fs.existsSync(path.resolve(path.dirname(file), target)),
      ),
    ).toEqual([]);
  });

  test("skills and references use effect-visual cli", () => {
    const showMe = fs.readFileSync(
      path.join(PLUGIN_DIR, "skills", "show-me", "SKILL.md"),
      "utf8",
    );
    const htmlKit = fs.readFileSync(
      path.join(PLUGIN_DIR, "skills", "show-me", "references", "html-kit.md"),
      "utf8",
    );
    const visualPr = fs.readFileSync(
      path.join(PLUGIN_DIR, "skills", "visual-pr", "SKILL.md"),
      "utf8",
    );
    const [explanation, workbench] = ["explanation.md", "workbench.md"].map(
      (name) =>
        fs.readFileSync(
          path.join(PLUGIN_DIR, "skills", "visual-pr", "references", name),
          "utf8",
        ),
    );

    for (const text of [showMe, htmlKit, explanation, workbench]) {
      expect(text).toContain("effect-visual");
      expect(text).not.toContain("build.py");
      expect(text).not.toContain("check.py");
      expect(text).not.toContain("pr_canvas.py");
    }

    expect(showMe).toContain("effect-visual compile");
    expect(showMe).toContain("effect-visual check --browser");
    const commands = (text = "") => text.match(/^effect-visual pr .*$/gmu);
    expect(commands(explanation)).toHaveLength(2);
    expect(commands(workbench)).toHaveLength(2);
    for (const command of commands(explanation) ?? [])
      expect(command).not.toContain("--workbench");
    for (const command of commands(workbench) ?? [])
      expect(command).toContain("--workbench");
    expect(visualPr).toMatch(
      /Explanation page \(default[^\n]*\]\(references\/explanation\.md\)/u,
    );
    expect(visualPr).toMatch(
      /Diff workbench \(only when the user asks[^\n]*\]\(references\/workbench\.md\)/u,
    );
    // Only visual-pr/SKILL.md chooses between the pages, so show-me must not skip it.
    expect(showMe).toContain(
      "For a pull request, follow `../visual-pr/SKILL.md` instead",
    );
    expect(showMe).not.toContain("visual-pr/references");
    for (const tag of [
      "Graph",
      "Sequence",
      "Fsm",
      "Chart",
      "Playground",
      "Compare",
      "Stepper",
      "Panel",
    ]) {
      expect(htmlKit).toContain(`"_tag": "${tag}"`);
    }
  });
});
