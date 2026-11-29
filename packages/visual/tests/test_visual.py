"""Structural tests for the thin packages/visual skill pack backed by MaxFabian25/effect-visual."""
from __future__ import annotations

import json
import unittest
from pathlib import Path

VISUAL_ROOT = Path(__file__).resolve().parents[1]
PLUGIN_DIR = VISUAL_ROOT / "plugin"


class VisualKitTests(unittest.TestCase):
    def test_plugin_manifest_points_to_effect_visual(self) -> None:
        manifest = json.loads(
            (PLUGIN_DIR / ".codex-plugin" / "plugin.json").read_text(encoding="utf-8")
        )
        self.assertEqual(manifest["name"], "visual")
        self.assertTrue(manifest["version"].startswith("0.3.0+dotfiles."))
        self.assertIn("effect-visual", manifest["description"])
        self.assertEqual(
            manifest["interface"]["websiteURL"],
            "https://github.com/MaxFabian25/effect-visual",
        )

    def test_retired_python_and_vanilla_js_engine_files_are_absent(self) -> None:
        self.assertFalse((PLUGIN_DIR / "kit").exists())
        self.assertFalse((PLUGIN_DIR / "scripts").exists())
        self.assertFalse((VISUAL_ROOT / "scripts").exists())

    def test_skills_and_references_use_effect_visual_cli(self) -> None:
        show_me = (PLUGIN_DIR / "skills" / "show-me" / "SKILL.md").read_text(encoding="utf-8")
        html_kit = (
            PLUGIN_DIR / "skills" / "show-me" / "references" / "html-kit.md"
        ).read_text(encoding="utf-8")
        visual_pr = (PLUGIN_DIR / "skills" / "visual-pr" / "SKILL.md").read_text(encoding="utf-8")
        html_canvas = (
            PLUGIN_DIR / "skills" / "visual-pr" / "references" / "html-canvas.md"
        ).read_text(encoding="utf-8")

        for text in (show_me, html_kit, visual_pr, html_canvas):
            self.assertIn("effect-visual", text)
            self.assertNotIn("build.py", text)
            self.assertNotIn("check.py", text)
            self.assertNotIn("pr_canvas.py", text)

        self.assertIn("effect-visual compile", show_me)
        self.assertIn("effect-visual check --browser", show_me)
        self.assertIn("effect-visual pr", visual_pr)
        self.assertIn("effect-visual pr --pr", html_canvas)
        self.assertIn("effect-visual pr --local", html_canvas)
        for tag in ("Graph", "Sequence", "Fsm", "Chart", "Playground", "Compare", "Stepper", "Panel"):
            self.assertIn(f'"_tag": "{tag}"', html_kit)


if __name__ == "__main__":
    unittest.main()
