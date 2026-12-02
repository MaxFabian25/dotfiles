"""Compatibility checks against the browser skill's shipped files."""

from pathlib import Path
import unittest


SKILLS = Path(__file__).resolve().parents[1] / "skills"
BROWSER = SKILLS / "browser-and-computer-use"


class BrowserSkillInstall(unittest.TestCase):
    def test_retired_python_shims_are_removed_and_bun_bundles_ship(self):
        for name in ("chrome_keyring", "ab_session", "approve_attach"):
            with self.subTest(script=name):
                self.assertFalse((BROWSER / f"scripts/{name}.py").exists())
                self.assertTrue((BROWSER / f"scripts/{name}.mjs").is_file())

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
