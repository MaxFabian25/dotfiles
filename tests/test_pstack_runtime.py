import importlib.util
import io
import json
from pathlib import Path
import sys
import tempfile
import unittest
from unittest.mock import Mock, patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
spec = importlib.util.spec_from_file_location("pstack_runtime", Path(__file__).parents[1] / "pstack_runtime.py")
runtime = importlib.util.module_from_spec(spec)
spec.loader.exec_module(runtime)


class Written(io.StringIO):
    """A stdin that keeps what was sent after the caller closes it."""
    def close(self):
        self.written = self.getvalue()
        super().close()


class PstackRuntimeTests(unittest.TestCase):
    def native_process(self, pages):
        messages = [{'id': 1, 'result': {}}]
        messages.extend({'id': i, 'result': page} for i, page in enumerate(pages, 2))
        return Mock(stdin=io.StringIO(), stdout=io.StringIO(
            ''.join(json.dumps(message) + '\n' for message in messages)))

    def test_native_models_override_empty_stale_cache_and_follow_pages(self):
        with tempfile.TemporaryDirectory() as folder:
            home = Path(folder)
            cache = home / 'models_cache.json'
            stale = b'{"client_version":"0.167.0","models":[]}'
            cache.write_bytes(stale)
            pages = [
                {'data': [], 'nextCursor': 'second'},
                {'data': [{'id': 'selection-id', 'model': 'available-model',
                           'supportedReasoningEfforts': [{'reasoningEffort': 'xhigh'}]}],
                 'nextCursor': None},
            ]
            value = (b'## claude-code\narena runners: codex:available-model@xhigh\n'
                     b'## codex\nreader: available-model@xhigh\n')
            with patch.object(runtime.portable, 'codex_cli', return_value='codex'), \
                    patch.object(runtime.subprocess, 'Popen', return_value=self.native_process(pages)) as launch:
                self.assertEqual(runtime.validate_models(home, value, codex_home=home), 2)
            self.assertEqual(launch.call_args.kwargs['env']['CODEX_HOME'], str(home))
            self.assertEqual(cache.read_bytes(), stale)

    def test_catches_duplicate_roles(self):
        value = b'## claude-code\nhardest tasks: opus@xhigh\n## codex\nhardest tasks: gpt-6-astra@max\nhardest tasks: gpt-6.1-sol@xhigh\n'
        with self.assertRaisesRegex(ValueError, "duplicate"):
            runtime.model_entries(value)

    def test_standalone_launcher_is_scoped_to_wsl_model_requests(self):
        home = Path('/sample')
        data = (b'# WSL standalone Codex launcher: ~/.local/bin/test-provider\n'
                b'## claude-code\nreader: inherit-parent@low\n## codex\nreader: inherit-parent@low\n')
        for kernel, executable in [('microsoft-standard-WSL2', str(home / '.local/bin/test-provider')),
                                   ('generic', 'codex')]:
            with self.subTest(kernel=kernel), patch.object(runtime.platform, 'system', return_value='Linux'), \
                    patch.object(runtime.platform, 'release', return_value=kernel), \
                    patch.object(runtime.portable, 'codex_cli', return_value='codex'), \
                    patch.object(runtime.subprocess, 'Popen', side_effect=[
                        self.native_process([{'data': [], 'nextCursor': None}]),
                        self.native_process([{'config': {}}])]) as launch:
                runtime.validate_models(home, data)
                self.assertEqual(launch.call_args.args[0], [executable, 'app-server'])
                with runtime.codex_requests(codex_home=home) as request:
                    request('config/read', {})
                self.assertEqual(launch.call_args.args[0], ['codex', 'app-server'])

    def test_accepts_claude_aliases_the_help_text_omits(self):
        with tempfile.TemporaryDirectory() as folder:
            codex_home = Path(folder)
            pages = [{'data': [{'model': 'gpt-6.1-sol',
                               'supportedReasoningEfforts': [{'reasoningEffort': 'low'}]}], 'nextCursor': None}]
            value = b'## claude-code\nrecall readers: haiku@low\n## codex\nrecall readers: gpt-6.1-sol@low\n'
            with patch.object(runtime.portable, "claude_cli", return_value="claude"), \
                    patch.object(runtime.portable, "codex_cli", return_value="codex"), \
                    patch.object(runtime.subprocess, 'Popen', side_effect=lambda *a, **kw: self.native_process(pages)):
                self.assertEqual(runtime.validate_models(codex_home, value, codex_home=codex_home), 2)
                cross_harness = (b'## claude-code\narena runners: haiku@low, codex:gpt-6.1-sol@low\n'
                                 b'## codex\narena runners: gpt-6.1-sol@low, claude:opus@high\n')
                self.assertEqual(runtime.validate_models(codex_home, cross_harness, codex_home=codex_home), 4)
                with self.assertRaisesRegex(ValueError, "Unconfirmed Claude alias for claude-code/recall readers: gpt"):
                    runtime.validate_models(codex_home, value.replace(b"haiku", b"gpt"), codex_home=codex_home)

    def test_opencode_seats_are_claude_aliases_or_codex_models_checked_like_claude_codes(self):
        with tempfile.TemporaryDirectory() as folder:
            codex_home = Path(folder)
            pages = [{'data': [{'model': 'gpt-6.2-sol',
                               'supportedReasoningEfforts': [{'reasoningEffort': 'xhigh'}]}], 'nextCursor': None}]
            value = (b'## claude-code\nbug-fix: opus@high\n## codex\nbug-fix: gpt-6.2-sol@xhigh\n'
                     b'## opencode\nbug-fix: opus@high\narena runners: haiku@medium, codex:gpt-6.2-sol@xhigh\n')
            with patch.object(runtime.portable, "claude_cli", return_value="claude"), \
                    patch.object(runtime.portable, "codex_cli", return_value="codex"), \
                    patch.object(runtime.subprocess, 'Popen', side_effect=lambda *a, **kw: self.native_process(pages)):
                self.assertEqual(runtime.validate_models(codex_home, value, codex_home=codex_home), 5)
                with self.assertRaisesRegex(ValueError, "Unconfirmed Claude alias for opencode/bug-fix: claude-opus-5-5"):
                    runtime.validate_models(codex_home, value.replace(b'opencode\nbug-fix: opus', b'opencode\nbug-fix: claude-opus-5-5'),
                                            codex_home=codex_home)
                with self.assertRaisesRegex(ValueError, "Unavailable Codex model or effort for opencode/arena runners"):
                    runtime.validate_models(codex_home, value.replace(b'codex:gpt-6.2-sol@xhigh\n', b'codex:gpt-6.2-sol@low\n'),
                                            codex_home=codex_home)
        with self.assertRaisesRegex(ValueError, "Both pstack harness sections"):
            runtime.model_entries(b'## claude-code\nx: opus@high\n## opencode\nx: opus@high\n')

    def test_opencode_runs_each_seat_on_its_managed_provider(self):
        self.assertEqual(set(runtime.OPENCODE_CLAUDE_MODELS), runtime.CLAUDE_ALIASES)
        self.assertEqual(runtime.opencode_model('opus', 'high'), 'anthropic-api/claude-opus-5-5#high')
        self.assertEqual(runtime.opencode_model('claude:fable', 'high'), 'anthropic-api/claude-fable-5-2#high')
        self.assertEqual(runtime.opencode_model('codex:gpt-6.2-astra', 'xhigh'), 'openai-api/gpt-6.2-astra#xhigh')
        with self.assertRaisesRegex(ValueError, 'Antigravity provider'):
            runtime.opencode_model('antigravity:gemini-4-neon', 'high')

    def test_antigravity_seats_and_section_are_validated(self):
        with tempfile.TemporaryDirectory() as folder:
            codex_home = Path(folder)
            pages = [{'data': [{'model': 'gpt-6.2-sol',
                               'supportedReasoningEfforts': [{'reasoningEffort': 'xhigh'}]}], 'nextCursor': None}]
            value = (b'## claude-code\narena runners: opus@high, antigravity:gemini-4-neon@high\n'
                     b'## codex\narena runners: gpt-6.2-sol@xhigh, antigravity:gemini-4-neon@high\n'
                     b'## opencode\narena runners: opus@high, antigravity:gemini-4-neon@high\n'
                     b'## antigravity\nbug-fix: gemini-4-neon@high\n'
                     b'arena runners: gemini-4-neon@high, claude:opus@high, codex:gpt-6.2-sol@xhigh\n')
            with patch.object(runtime.portable, "claude_cli", return_value="claude"), \
                    patch.object(runtime.portable, "codex_cli", return_value="codex"), \
                    patch.object(runtime.subprocess, 'Popen', side_effect=lambda *a, **kw: self.native_process(pages)):
                self.assertEqual(runtime.validate_models(codex_home, value, codex_home=codex_home), 10)
                with self.assertRaisesRegex(ValueError, "Unavailable Antigravity model or effort for claude-code/arena runners"):
                    runtime.validate_models(codex_home, value.replace(b'antigravity:gemini-4-neon@high', b'antigravity:gemini-4-neon@max', 1),
                                            codex_home=codex_home)
                with self.assertRaisesRegex(ValueError, "Unavailable Antigravity model or effort for antigravity/bug-fix"):
                    runtime.validate_models(codex_home, value.replace(b'bug-fix: gemini-4-neon@high', b'bug-fix: gemini-3-pro@high'),
                                            codex_home=codex_home)

    def test_rejects_model_or_effort_missing_from_native_catalog(self):
        with tempfile.TemporaryDirectory() as folder:
            home = Path(folder)
            (home / 'models_cache.json').write_text(
                '{"models":[{"slug":"cached-model","visibility":"list",'
                '"supported_reasoning_levels":[{"effort":"max"}]}]}')
            pages = [{'data': [{'model': 'native-model',
                               'supportedReasoningEfforts': [{'reasoningEffort': 'low'}]}], 'nextCursor': None}]
            for selection in ('cached-model@max', 'native-model@max'):
                with self.subTest(selection=selection), \
                        patch.object(runtime.portable, 'codex_cli', return_value='codex'), \
                        patch.object(runtime.subprocess, 'Popen', return_value=self.native_process(pages)), \
                        self.assertRaisesRegex(ValueError, 'Unavailable Codex model or effort'):
                    runtime.validate_models(home, ('## claude-code\nrunner: codex:' + selection +
                                                  '\n## codex\nreader: inherit-parent@low\n').encode(), codex_home=home)

    def test_native_catalog_errors_do_not_fall_back_to_cache(self):
        for response in ({'error': {'message': 'unavailable'}},
                         {'result': {'data': [{}], 'nextCursor': None}},
                         {'result': {'data': [], 'nextCursor': 'again'}}):
            process = self.native_process([])
            process.stdout = io.StringIO(json.dumps({'id': 1, 'result': {}}) + '\n' +
                                          ''.join(json.dumps({'id': i, **response}) + '\n' for i in (2, 3)))
            with self.subTest(response=response), \
                    patch.object(runtime.portable, 'codex_cli', return_value='codex'), \
                    patch.object(runtime.subprocess, 'Popen', return_value=process), \
                    self.assertRaises((RuntimeError, ValueError)):
                runtime.validate_models(Path('/unused'), b'')

    def test_effective_config_must_resolve_requested_flag(self):
        for resolved in (True, False):
            process = self.native_process([{'config': {'features': {'multi_agent_v2': {
                runtime.OVERRIDE_KEY: resolved}}}}])
            process.stdin = Written()
            with patch.object(runtime.portable, 'codex_cli', return_value='codex'), \
                    patch.object(runtime.subprocess, 'Popen', return_value=process) as popen:
                if resolved:
                    runtime.validate_codex(True, proposed=True)
                    self.assertIn(f'features.multi_agent_v2.{runtime.OVERRIDE_KEY}=true', popen.call_args.args[0])
                    sent = [json.loads(line) for line in process.stdin.written.splitlines()]
                    self.assertIn({'id': 2, 'method': 'config/read', 'params': {'includeLayers': False}}, sent)
                else:
                    with self.assertRaisesRegex(RuntimeError, 'did not resolve'):
                        runtime.validate_codex(True, proposed=True)


if __name__ == "__main__":
    unittest.main()
