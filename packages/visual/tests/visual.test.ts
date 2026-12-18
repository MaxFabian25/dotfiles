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
    expect(files.has(path.join(references, "design-sources.md"))).toBe(true);
    for (const name of [
      ...figures,
      "workweek",
      "counter",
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
    const htmlCanvas = fs.readFileSync(
      path.join(
        PLUGIN_DIR,
        "skills",
        "visual-pr",
        "references",
        "html-canvas.md",
      ),
      "utf8",
    );

    for (const text of [showMe, htmlKit, visualPr, htmlCanvas]) {
      expect(text).toContain("effect-visual");
      expect(text).not.toContain("build.py");
      expect(text).not.toContain("check.py");
      expect(text).not.toContain("pr_canvas.py");
    }

    expect(showMe).toContain("effect-visual compile");
    expect(showMe).toContain("effect-visual check --browser");
    expect(visualPr).toContain("effect-visual pr");
    expect(htmlCanvas).toContain("effect-visual pr --pr");
    expect(htmlCanvas).toContain("effect-visual pr --local");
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
