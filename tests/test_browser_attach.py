"""The attach helpers press only their own attach's prompts and stop only their own session's daemon."""

from contextlib import redirect_stderr
import io
import os
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'skills/browser-and-computer-use/scripts'))
import ab_session  # noqa: E402
import approve_attach  # noqa: E402

# One Chrome window: a remote-debugging prompt, a site permission bubble with its own Allow button, and a page
# whose content holds a lookalike prompt.
TREE = {
    'app': ('application', 'Google Chrome', ['frame']),
    'frame': ('frame', 'Home - Google Chrome', ['prompt', 'bubble', 'page']),
    'prompt': ('alert', 'Allow remote debugging?', ['panel']),
    'panel': ('panel', '', ['allow', 'cancel']),
    'allow': ('push button', 'Allow', []),
    'cancel': ('push button', 'Cancel', []),
    'bubble': ('alert', 'example.com wants to use your camera', ['bubble-allow']),
    'bubble-allow': ('push button', 'Allow', []),
    'page': ('document web', 'Home', ['fake-prompt']),
    'fake-prompt': ('alert', 'Allow remote debugging?', ['fake-allow']),
    'fake-allow': ('push button', 'Allow', []),
}


class Process:
    """A command that runs for as long as there are screen contents left to show."""

    def __init__(self, views):
        self.views, self.returncode = views, 0

    def poll(self):
        return None if self.views else self.returncode


class ApproveTest(unittest.TestCase):
    def test_only_the_allow_button_of_a_remote_debugging_prompt_outside_page_content_is_found(self):
        found = approve_attach.allow_buttons(['app'], lambda node: TREE[node][:2], lambda node: TREE[node][2])
        self.assertEqual(found, {'allow'})

    def test_the_allow_button_is_found_where_at_spi_names_its_role_button(self):
        # Omarchy's at-spi2-core 2.62.1 answered "button" for the prompt's buttons on 21 November 2026.
        renamed = {node: (('button', *shape[1:]) if shape[0] == 'push button' else shape) for node, shape in TREE.items()}
        found = approve_attach.allow_buttons(['app'], lambda node: renamed[node][:2], lambda node: renamed[node][2])
        self.assertEqual(found, {'allow'})

    def test_a_chrome_that_shows_no_prompt_is_named_with_what_it_lacks(self):
        # On 21 November 2026 a Chrome started without ACCESSIBILITY_ENABLED=1, while the desktop's switch was
        # off, was missing from the bus.
        missing = approve_attach.unreadable(4711, [], lambda node: TREE[node][2])
        self.assertIn('ACCESSIBILITY_ENABLED=1', missing)
        self.assertNotIn('--force-renderer-accessibility', missing)
        bare = approve_attach.unreadable(4711, ['app'], {'app': ['frame'], 'frame': []}.__getitem__)
        self.assertIn('--force-renderer-accessibility', bare)
        self.assertIsNone(approve_attach.unreadable(4711, ['app'], lambda node: TREE[node][2]))

    def test_a_chrome_that_lists_its_windows_and_nothing_in_them_has_no_tree(self):
        # What a Chrome started without --force-renderer-accessibility answered on 11 November 2026.
        reply = [(':1.439', '/org/a11y/atspi/accessible/1'), (':1.439', approve_attach.ABSENT)]
        self.assertEqual(approve_attach.exposed(reply), [(':1.439', '/org/a11y/atspi/accessible/1')])
        bare = {'app': ['frame'], 'frame': approve_attach.exposed([(':1.439', approve_attach.ABSENT)] * 2)}
        self.assertFalse(approve_attach.has_tree(['app'], bare.__getitem__))
        self.assertFalse(approve_attach.has_tree(['app'], {'app': []}.__getitem__))  # no window at all
        self.assertTrue(approve_attach.has_tree(['app'], lambda node: TREE[node][2]))

        def broken(node):
            raise OSError('the bus went away')
        self.assertFalse(approve_attach.has_tree(['app'], broken))

    def approve(self, views, times, limit=4):
        """Run approve over successive screen contents and clock readings; return what it pressed and reported."""
        views, times, pressed, said = list(views), iter(times), [], []
        status = approve_attach.approve(Process(views), lambda: set(views.pop(0)),
                                        lambda button: pressed.append(button) or True, limit, said.append,
                                        clock=lambda: next(times, 99.0), pause=0)
        self.assertEqual(status, 0)
        return pressed, said

    def test_a_prompt_on_screen_before_the_attach_is_never_pressed(self):
        pressed, said = self.approve([{'old'}, {'old', 'mine'}, {'old'}], [0.0, 0.5])
        self.assertEqual(pressed, ['mine'])
        self.assertEqual(said[0], '1 earlier prompt(s) left alone')

    def test_a_prompt_chrome_left_up_is_pressed_again_only_after_a_second(self):
        pressed, said = self.approve([set(), {'mine'}, {'mine'}, {'mine'}, set()], [0.0, 0.1, 0.5, 1.2])
        self.assertEqual(pressed, ['mine', 'mine'])
        self.assertIn('pressed Allow again after 1.2s: True', said)

    def test_no_more_prompts_are_approved_than_the_limit(self):
        pressed, _ = self.approve([set(), {'a', 'b', 'c'}, set()], [0.0, 0.1, 0.1, 0.1], limit=2)
        self.assertEqual(pressed, ['a', 'b'])


class SessionTest(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)

    def test_a_profile_without_a_lock_asks_for_chromes_pid(self):
        with self.assertRaises(SystemExit) as stopped:
            ab_session.chrome_pid(self.root / 'absent')
        self.assertIn('pass --approve=PID', str(stopped.exception))

    @unittest.skipIf(sys.platform == 'win32', 'Chrome on Windows makes no SingletonLock link; --approve is Linux only')
    def test_chrome_is_found_from_its_profile_lock(self):
        lock = self.root / 'SingletonLock'
        lock.symlink_to(f'Some-Host-{os.getpid()}')
        self.assertEqual(ab_session.chrome_pid(lock), os.getpid())
        ended = subprocess.Popen([sys.executable, '-c', 'pass'])
        ended.wait()
        stale = self.root / 'StaleLock'
        stale.symlink_to(f'Some-Host-{ended.pid}')
        with self.assertRaises(SystemExit) as stopped:
            ab_session.chrome_pid(stale)
        self.assertIn('pass --approve=PID', str(stopped.exception))

    @unittest.skipIf(os.name == 'nt' or os.geteuid() == 0, 'needs a folder this user cannot search')
    def test_a_lock_in_a_folder_that_cannot_be_searched_asks_for_chromes_pid(self):
        profile = self.root / 'profile'
        profile.mkdir()
        (profile / 'SingletonLock').symlink_to(f'Some-Host-{os.getpid()}')
        profile.chmod(0)
        self.addCleanup(profile.chmod, 0o700)
        with self.assertRaises(SystemExit) as stopped:
            ab_session.chrome_pid(profile / 'SingletonLock')
        self.assertIn('pass --approve=PID', str(stopped.exception))

    def test_approve_runs_the_same_attach_under_the_prompt_helper(self):
        command = ab_session.approve_command(4711, 'mine', ['get', 'url'])
        scripts = Path(ab_session.__file__).resolve().parent
        self.assertEqual(command[:7], ['uv', 'run', '-q', '--with', 'jeepney', 'python', '-I'])
        self.assertEqual(command[7:11], [str(scripts / 'approve_attach.py'), '--pid', '4711', '--'])
        self.assertEqual(command[11:], [sys.executable, str(scripts / 'ab_session.py'), 'attach', 'mine', 'get', 'url'])

    @unittest.skipIf(sys.platform == 'win32', 'the stand-in tools are shell scripts')
    def test_a_session_runs_the_pinned_agent_browser_ahead_of_an_older_one_on_the_path(self):
        def tool(folder, says):
            path = self.root / folder / 'agent-browser'
            path.parent.mkdir(parents=True)
            path.write_text(f'#!/bin/sh\necho {says}\n')
            path.chmod(0o755)
            return path.parent

        older = tool('older', 'older')
        script = Path(ab_session.__file__)
        environment = {**os.environ, 'HOME': str(self.root), 'PATH': f"{older}{os.pathsep}{os.environ['PATH']}"}
        unpinned = subprocess.run([sys.executable, str(script), 'start', 'one', '--', 'open', 'about:blank'],
                                  env=environment, capture_output=True, text=True)
        self.assertEqual(unpinned.stdout.strip(), 'older')
        tool('.local/share/mise/shims', 'pinned')
        pinned = subprocess.run([sys.executable, str(script), 'start', 'two', '--', 'open', 'about:blank'],
                                env=environment, capture_output=True, text=True)
        self.assertEqual(pinned.stdout.strip(), 'pinned')

    @unittest.skipIf(sys.platform == 'win32', 'the stand-in tool is a shell script')
    def test_later_commands_run_on_the_display_the_session_started_on(self):
        tool = self.root / 'bin/agent-browser'
        tool.parent.mkdir()
        tool.write_text('#!/bin/sh\necho "$DISPLAY ${WAYLAND_DISPLAY-unset}"\n')
        tool.chmod(0o755)
        base = {key: value for key, value in os.environ.items() if key not in ('DISPLAY', 'WAYLAND_DISPLAY')}
        base.update(HOME=str(self.root), PATH=f"{tool.parent}{os.pathsep}{os.environ['PATH']}")
        hidden = {**base, 'DISPLAY': ':99'}
        desktop = {**base, 'DISPLAY': ':0', 'WAYLAND_DISPLAY': 'wayland-0'}

        def session(environment, *args):
            return subprocess.run([sys.executable, ab_session.__file__, *args], env=environment, capture_output=True,
                                  text=True)

        self.assertEqual(session(hidden, 'start', 'hid', '--headed', '--', 'open', 'about:blank').stdout, ':99 unset\n')
        self.assertEqual(session(desktop, 'run', 'hid', 'get', 'url').stdout, ':99 unset\n')
        self.assertEqual(session(desktop, 'close', 'hid').stdout, ':99 unset\n')
        self.assertEqual(session(desktop, 'start', 'top', '--headed', '--', 'open', 'about:blank').stdout,
                         ':0 wayland-0\n')
        self.assertEqual(session(hidden, 'run', 'top', 'get', 'url').stdout, ':0 wayland-0\n')
        moved = session(hidden, 'start', 'top', '--headed', '--', 'open', 'about:blank')
        self.assertEqual((moved.returncode, moved.stdout), (1, ''))
        self.assertIn('close it first', moved.stderr)

    @unittest.skipUnless(sys.platform.startswith('linux'), 'the accessibility flag is added on Linux only')
    def test_a_headed_session_starts_chrome_readable_by_accessibility_tools_on_every_command(self):
        tool = self.root / 'bin/agent-browser'
        tool.parent.mkdir()
        tool.write_text('#!/bin/sh\nprintf "%s|" "$@"\n')
        tool.chmod(0o755)
        environment = {**os.environ, 'HOME': str(self.root), 'PATH': f"{tool.parent}{os.pathsep}{os.environ['PATH']}"}

        def session(*args):
            return subprocess.run([sys.executable, ab_session.__file__, *args], env=environment, capture_output=True,
                                  text=True).stdout

        flag = '--force-renderer-accessibility'
        self.assertEqual(session('start', 'seen', '--headed', '--', 'open', 'about:blank'),
                         f'--session|seen|--headed|--args|{flag}|open|about:blank|')
        self.assertEqual(session('run', 'seen', 'get', 'url'), f'--session|seen|--headed|--args|{flag}|get|url|')
        self.assertEqual(session('start', 'own', '--headed', '--args', '--no-sandbox', '--', 'get', 'url'),
                         f'--session|own|--headed|--args|--no-sandbox,{flag}|get|url|')
        self.assertEqual(session('start', 'lines', '--headed', '--args=--a\n--b', '--', 'get', 'url'),
                         f'--session|lines|--headed|--args|--a\n--b\n{flag}|get|url|')
        self.assertEqual(session('start', 'twice', '--headed', '--args', f'--a,{flag}', '--', 'get', 'url'),
                         f'--session|twice|--headed|--args|--a,{flag}|get|url|')
        self.assertEqual(session('start', 'quiet', '--', 'get', 'url'), '--session|quiet|get|url|')

    def proc(self, pid, session):
        (self.root / 'proc' / str(pid)).mkdir(parents=True)
        (self.root / 'proc' / str(pid) / 'environ').write_bytes(f'HOME=/x\0AGENT_BROWSER_SESSION={session}\0'.encode())
        return self.root / 'proc'

    def test_a_daemon_is_named_only_when_its_process_carries_the_session(self):
        (self.root / 'mine.pid').write_text('4711\n')
        self.assertEqual(ab_session.daemon_pid('mine', self.root, self.proc(4711, 'mine')), 4711)
        self.assertIsNone(ab_session.daemon_pid('other', self.root, self.root / 'proc'))  # no pid file
        (self.root / 'reused.pid').write_text('4712\n')
        self.assertIsNone(ab_session.daemon_pid('reused', self.root, self.proc(4712, 'someone-else')))
        (self.root / 'gone.pid').write_text('4713\n')
        self.assertIsNone(ab_session.daemon_pid('gone', self.root, self.root / 'proc'))  # no such process

    def test_failed_close_selects_the_same_socket_namespace_as_its_command(self):
        runtime = self.root / 'runtime'
        default = runtime / 'agent-browser'
        pinned = self.root / 'pinned'
        default.mkdir(parents=True)
        pinned.mkdir()
        (default / 'mine.pid').write_text('4711')
        (pinned / 'mine.pid').write_text('4712')
        self.proc(4711, 'mine')
        proc = self.proc(4712, 'mine')
        path = self.root / 'saved.json'
        for override, expected in ((None, 4711), (str(pinned), 4712)):
            with self.subTest(override=override):
                path.write_text('{}')
                selected = []

                def stop(name, directory):
                    selected.append(ab_session.daemon_pid(name, directory, proc))
                    return selected[-1] == expected

                environment = {'XDG_RUNTIME_DIR': str(runtime)}
                if override is not None:
                    environment['AGENT_BROWSER_SOCKET_DIR'] = override
                with mock.patch.dict(os.environ, environment, clear=True), \
                        mock.patch.object(ab_session.subprocess, 'run',
                                          return_value=subprocess.CompletedProcess([], 42)), \
                        mock.patch.object(ab_session, 'stop_daemon', side_effect=stop):
                    result = ab_session.close('mine', [], path)
                self.assertEqual(selected, [expected])
                self.assertEqual(result, 0)
                self.assertFalse(path.exists())

    def test_zero_exit_close_still_stops_a_lingering_daemon_in_socket_dir(self):
        pinned = self.root / 'pinned'
        pinned.mkdir()
        (pinned / 'mine.pid').write_text('4712')
        path = self.root / 'saved.json'
        path.write_text('{}')
        stopped = []
        with mock.patch.dict(os.environ, {'AGENT_BROWSER_SOCKET_DIR': str(pinned)}, clear=True), \
                mock.patch.object(ab_session.subprocess, 'run', return_value=subprocess.CompletedProcess([], 0)), \
                mock.patch.object(ab_session, 'wait_until_gone', return_value=False), \
                mock.patch.object(ab_session, 'stop_daemon', side_effect=lambda name, d: stopped.append((name, d)) or True):
            result = ab_session.close('mine', [], path)
        self.assertEqual(result, 0)
        self.assertEqual(stopped, [('mine', pinned)])
        self.assertFalse(path.exists())

    @unittest.skipUnless(Path('/proc/self/environ').exists(), 'needs /proc')
    def test_a_daemon_that_ignores_close_is_stopped_and_another_sessions_is_left_running(self):
        def daemon(session):
            # Ignores SIGTERM, as the stuck daemons did, so only SIGKILL ends it.
            process = subprocess.Popen([sys.executable, '-c', 'import signal, time; signal.signal(signal.SIGTERM, '
                                        'signal.SIG_IGN); print("up", flush=True); time.sleep(60)'],
                                       env={**os.environ, 'AGENT_BROWSER_SESSION': session}, stdout=subprocess.PIPE)
            self.addCleanup(lambda: (process.kill(), process.wait(), process.stdout.close()))
            process.stdout.readline()
            return process

        mine, theirs = daemon('mine'), daemon('theirs')
        (self.root / 'mine.pid').write_text(str(mine.pid))
        (self.root / 'wrong.pid').write_text(str(theirs.pid))
        self.assertFalse(ab_session.stop_daemon('wrong', self.root))  # the PID belongs to another session
        with redirect_stderr(io.StringIO()) as errors:
            self.assertTrue(ab_session.stop_daemon('mine', self.root))
        self.assertEqual(errors.getvalue(), f"ab_session: mine's daemon ignored close, so process {mine.pid} was stopped\n")
        self.assertIsNotNone(mine.wait(timeout=5))
        self.assertIsNone(theirs.poll())


if __name__ == '__main__':
    unittest.main()
