"""Compatibility checks against the browser skill's shipped files."""

import os
from pathlib import Path
import runpy
import tempfile
import unittest
from unittest import mock


SKILLS = Path(__file__).resolve().parents[1] / "skills"
BROWSER = SKILLS / "browser-and-computer-use"


class BrowserSkillInstall(unittest.TestCase):
    def test_retained_session_helpers_attach_approve_target_is_shipped(self):
        with tempfile.TemporaryDirectory() as home, mock.patch.dict(os.environ, {"HOME": home, "USERPROFILE": home}):
            session = runpy.run_path(str(BROWSER / "scripts/ab_session.py"))
            with mock.patch("os.execvp", side_effect=SystemExit(0)) as launch, self.assertRaises(SystemExit):
                session["main"](["attach", "--approve=123", "fixture"])

        _, argv = launch.call_args.args
        helper = Path(argv[argv.index("-I") + 1])
        self.assertTrue(helper.is_file(), f"attach --approve selects a helper that did not ship: {helper.name}")

    def test_native_windows_browser_commands_have_their_own_null_device(self):
        for document, command in (("read-page.md", "scripts/read_page.mjs URL..."),
                                  ("page-checks.md", "scripts/page_check.mjs <file-or-url>")):
            with self.subTest(document=document):
                text = (BROWSER / "references" / document).read_text(encoding="utf-8")
                self.assertIn(f"`bun --no-env-file --config=NUL {command}`", text)

    def test_cross_platform_examples_explain_the_native_windows_null_device(self):
        for relative in ("browser-and-computer-use/references/maintenance.md",
                         "imagegen/SKILL.md", "imagegen/references/cli.md", "imagegen/references/image-api.md",
                         "imagegen/references/prompting.md", "imagegen/references/sample-prompts.md",
                         "planted-error-checks/references/test-suites.md"):
            with self.subTest(document=relative):
                text = (SKILLS / relative).read_text(encoding="utf-8")
                if "--config=/dev/null" in text:
                    self.assertIn("`--config=NUL`", text)


if __name__ == "__main__":
    unittest.main()
