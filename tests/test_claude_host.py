import json
from pathlib import Path
import subprocess
import sys
import unittest

TESTS = Path(__file__).resolve().parent
sys.path.insert(0, str(TESTS.parent))
sys.path.insert(0, str(TESTS))


import homes
import host_state
import description
import claude_host


def setUpModule():
    homes.isolate_git()


d, hs = description, host_state
S, M = hs.Surface, hs.SkillMode
NEW, OLD = 'a' * 40, 'c' * 40
D1 = 'sha256:' + '1' * 64


def key(surface, subject):
    return hs.FactKey(hs.Host.CLAUDE, surface, subject)


class ProjectTest(unittest.TestCase):
    maxDiff = None

    def test_aligned_expectations_come_from_the_codex_placement(self):
        interfaces = d.Package('interfaces', d.Visibility.PUBLIC, '', d.RepoSource('interfaces'),
                               {'Better Interface': M.EXPLICIT, 'variant': M.OFF}, d.ToolNotes.AUDIT,
                               d.CodexPlacement((d.EngineInstall(True),)),
                               d.ClaudePlacement((d.AlignedInstall(True, frozenset()), d.MarketplaceInstall('interfaces', False))))
        course = d.Package('course', d.Visibility.PRIVATE, '',
                           d.BuildSource(d.CourseRecipe('https://github.com/example/course.git', NEW, ('s/a', 's/b'), ''), 1, 'C'),
                           {'a': M.EXPLICIT, 'b': M.EXPLICIT}, d.ToolNotes.APPLY,
                           d.CodexPlacement((d.EngineInstall(True),)),
                           d.ClaudePlacement((d.EngineInstall(True),)))
        repo = d.Repo('interfaces', d.Visibility.PUBLIC, '', 'https://github.com/example/interfaces.git', NEW,
                      None, d.HostMarketplace('interfaces'))
        lock = {'interfaces': d.Lock(D1, {hs.Host.CLAUDE: d.LockedTree('1.0+codex-aligned.x', D1)}),
                'course': d.Lock(D1, {hs.Host.CLAUDE: d.LockedTree('0.1.claude1', D1)})}
        setup = d.Setup(roots=d.Roots(Path('/p'), None), packages={'interfaces': interfaces, 'course': course},
                        repos={'interfaces': repo}, loose={}, host_skills={hs.Host.CLAUDE: {'playwright': M.ON}}, rules=None,
                        note_rules=(), public_repositories=frozenset(), lock=lock)
        facts = claude_host.ClaudeState(homes.projection_roots(), 'claude').project(setup)
        aligned, native = key(S.PLUGIN, 'interfaces@codex-aligned'), key(S.PLUGIN, 'interfaces@interfaces')
        engine = key(S.PLUGIN, 'course@personal-collections')
        self.assertEqual({k: (f.value, f.follows) for k, f in facts.items()}, {
            key(S.MARKETPLACE, 'interfaces'): (hs.GitMarketplace('https://github.com/example/interfaces.git', NEW), None),
            key(S.MARKETPLACE, 'codex-aligned'): (hs.EngineMarketplace(frozenset({'interfaces'})), None),
            key(S.MARKETPLACE, 'personal-collections'): (hs.EngineMarketplace(frozenset({'course'})), None),
            aligned: (hs.PluginValue(True, hs.Released('1.0+codex-aligned.x')), None),
            key(S.TREE, 'interfaces@codex-aligned'): (hs.TreeValue(D1), aligned),
            key(S.SKILL, 'interfaces@codex-aligned:better-interface'): (M.EXPLICIT, aligned),
            key(S.SKILL, 'interfaces@codex-aligned:variant'): (M.OFF, aligned),
            native: (hs.PluginValue(False, hs.Pinned(NEW)), None),
            key(S.SKILL, 'interfaces@interfaces:Better Interface'): (M.EXPLICIT, native),
            engine: (hs.PluginValue(True, hs.Released('0.1.claude1')), None),
            key(S.TREE, 'course@personal-collections'): (hs.TreeValue(D1), engine),
            key(S.SKILL, 'course@personal-collections:a'): (M.EXPLICIT, engine),
            key(S.SKILL, 'course@personal-collections:b'): (M.EXPLICIT, engine),
            key(S.SKILL, 'playwright'): (M.ON, None),
        })

    def test_a_kept_current_install_is_switched_off_and_installed_at_its_release(self):
        source = d.BuildSource(d.CourseRecipe('https://github.com/example/course.git', NEW, ('s/a',), ''), 1, 'C')

        def project(install):
            course = d.Package('course', d.Visibility.PRIVATE, '', source, {'a': M.EXPLICIT}, d.ToolNotes.APPLY,
                               d.CodexPlacement((d.EngineInstall(True),)), d.ClaudePlacement((install,)))
            setup = d.Setup(roots=d.Roots(Path('/p'), None), packages={'course': course}, repos={}, loose={}, host_skills={},
                            rules=None, note_rules=(), public_repositories=frozenset(),
                            lock={'course': d.Lock(D1, {hs.Host.CLAUDE: d.LockedTree('0.1.claude1', D1)})})
            return {k: (f.value, f.follows) for k, f in claude_host.ClaudeState(homes.projection_roots(), 'claude').project(setup).items()
                    if k.surface != S.MARKETPLACE}
        engine, aligned = key(S.PLUGIN, 'course@personal-collections'), key(S.PLUGIN, 'course@codex-aligned')
        self.assertEqual(project(d.EngineInstall(False, keep_current=True)), {
            engine: (hs.PluginValue(False, hs.Released('0.1.claude1'), kept_current=True), None),
            key(S.TREE, 'course@personal-collections'): (hs.TreeValue(D1), engine),
            key(S.SKILL, 'course@personal-collections:a'): (M.EXPLICIT, engine),
        })
        self.assertEqual(project(d.AlignedInstall(False, keep_current=True)), {
            aligned: (hs.PluginValue(False, hs.Released('0.1.claude1'), kept_current=True), None),
            key(S.TREE, 'course@codex-aligned'): (hs.TreeValue(D1), aligned),
            key(S.SKILL, 'course@codex-aligned:a'): (M.EXPLICIT, aligned),
        })
        self.assertEqual(project(d.EngineInstall(False)), {
            engine: (hs.PluginValue(False, hs.Unpinned()), None),
            key(S.SKILL, 'course@personal-collections:a'): (M.EXPLICIT, engine),
        })

    def test_a_claude_mode_replaces_the_package_mode_in_the_aligned_copy_only(self):
        modes = {'handoff': M.OFF, 'shell': M.OFF, 'later': M.OFF, 'grill': M.EXPLICIT}
        kit = d.Package('kit', d.Visibility.PUBLIC, '',
                        d.BuildSource(d.GenericRecipe('https://github.com/example/kit.git', NEW, None, 'plugin.json',
                                                      ('handoff', 'shell', 'later', 'grill')), 1, 'Kit'),
                        modes, d.ToolNotes.AUDIT, d.CodexPlacement((d.EngineInstall(True),)),
                        d.ClaudePlacement((d.AlignedInstall(True),), {'handoff': M.EXPLICIT, 'shell': M.ON}))
        setup = d.Setup(roots=d.Roots(Path('/p'), None), packages={'kit': kit}, repos={}, loose={}, host_skills={},
                        rules=None, note_rules=(), public_repositories=frozenset(), lock={})
        facts = claude_host.ClaudeState(homes.projection_roots(), 'claude').project(setup)
        aligned = key(S.PLUGIN, 'kit@codex-aligned')
        self.assertEqual({k.subject: f.value for k, f in facts.items() if k.surface == S.SKILL}, {
            'kit@codex-aligned:handoff': M.EXPLICIT,
            'kit@codex-aligned:later': M.OFF,
            'kit@codex-aligned:grill': M.EXPLICIT,
        })
        self.assertEqual(facts[key(S.SKILL, 'kit@codex-aligned:handoff')].follows, aligned)


class Device(homes.Home):
    """A Claude home recorded from the shapes `claude plugin list --json` and settings.json have today."""

    def __enter__(self):
        super().__enter__()
        r = self.roots
        cache = r.claude_home / 'plugins/cache'

        def install(plugin_id, enabled, version, scope='user', **extra):
            name, marketplace = plugin_id.split('@')
            return {'id': plugin_id, 'version': version, 'scope': scope, 'enabled': enabled,
                    'installPath': str(cache / marketplace / name / version), **extra}

        self.inventory = [
            install('kit@codex-aligned', True, '1.0-codex-aligned.x'),
            install('old@codex-aligned', False, '0.1-codex-aligned.y'),
            install('interfaces@interfaces', False, '1.10.3'),
            install('skill-creator@claude-plugins-official', True, '641d925db5a6'),
            install('kit@codex-aligned', True, '1.0-codex-aligned.x', scope='local', projectPath=str(r.home / 'project')),
        ]
        self.skill(cache / 'codex-aligned/kit/1.0-codex-aligned.x', 'poteto-mode', frontmatter_explicit=True)
        self.write(cache / 'codex-aligned/kit/1.0-codex-aligned.x/.claude-plugin/codex-alignment.json',
                   json.dumps({'codexSource': str(r.codex_home), 'excludedSkillNames': ['kit:Fix CI']}))
        self.skill(cache / 'codex-aligned/old/0.1-codex-aligned.y', 'a')
        self.write(cache / 'codex-aligned/old/0.1-codex-aligned.y/.claude-plugin/codex-alignment.json',
                   json.dumps({'excludedSkillNames': ['old:b']}))
        self.skill(cache / 'interfaces/interfaces/1.10.3', 'better-interface', frontmatter_explicit=True)
        self.skill(cache / 'claude-plugins-official/skill-creator/641d925db5a6', 'skill-creator', frontmatter_explicit=True)
        self.write(r.claude_home / 'plugins/installed_plugins.json', json.dumps({'version': 2, 'plugins': {
            'interfaces@interfaces': [{'scope': 'user', 'version': '1.10.3', 'gitCommitSha': OLD}]}}))
        self.write(r.claude_home / 'plugins/known_marketplaces.json', json.dumps({'claude-plugins-official': {}}))
        self.write(r.claude_home / 'marketplaces/codex-aligned/.claude-plugin/marketplace.json',
                   json.dumps({'name': 'codex-aligned', 'plugins': []}))
        self.write(r.claude_home / 'settings.json', json.dumps({
            'enabledPlugins': {'kit@codex-aligned': True, 'interfaces@interfaces': False, 'gone@elsewhere': False},
            'extraKnownMarketplaces': {
                'interfaces': {'source': {'source': 'git', 'url': 'https://github.com/example/interfaces.git', 'ref': 'main'}},
                'openai-codex': {'source': {'source': 'github', 'repo': 'example/codex-plugin-cc'}},
                'codex-aligned': {'source': {'source': 'directory', 'path': str(r.claude_home / 'marketplaces/codex-aligned')}},
                'personal-collections': {'source': {'source': 'directory', 'path': str(r.home / 'elsewhere')}}},
            'skillOverrides': {'cli-creator': 'off', 'playwright': 'on'}}))
        self.write(r.claude_home / 'skills/cli-creator/SKILL.md', '---\nname: cli-creator\n---\n')
        self.write(r.claude_home / 'skills/synced/x/SKILL.md', '---\nname: x\n---\n')
        self.write(r.claude_home / 'skills/.trash/y/SKILL.md', '---\nname: y\n---\n')
        self.write(r.claude_home / 'CLAUDE.md', '# rules\n')
        return self

    def state(self, available=()):
        answers = {'--version': '2.1.0 (Claude Code)\n',
                   'plugin list --available --json': json.dumps({'installed': self.inventory, 'available': list(available)})}
        return claude_host.ClaudeState(self.roots, self.cli('claude', answers))

    def git_marketplace(self):
        directory = self.roots.engine / 'checkouts/interfaces'
        self.write(directory / '.claude-plugin/marketplace.json', json.dumps({'name': 'interfaces', 'plugins': []}))
        for args in (('init',), ('config', 'user.name', 'Test'), ('config', 'user.email', 'test@example.invalid'),
                     ('remote', 'add', 'origin', 'https://github.com/example/interfaces.git'),
                     ('add', '.'), ('commit', '-m', 'Pinned marketplace')):
            subprocess.run(['git', '-C', str(directory), *args], capture_output=True, check=True)
        commit = subprocess.check_output(['git', '-C', str(directory), 'rev-parse', 'HEAD'], text=True).strip()
        settings = self.roots.claude_home / 'settings.json'
        data = json.loads(settings.read_text())
        data['extraKnownMarketplaces']['interfaces']['source'] = {'source': 'directory', 'path': str(directory)}
        settings.write_text(json.dumps(data))
        return directory, commit

    def native_git_marketplace(self):
        directory, commit = self.git_marketplace()
        native = self.roots.claude_home / 'plugins/marketplaces/interfaces'
        native.parent.mkdir(parents=True, exist_ok=True)
        directory.rename(native)
        subprocess.run(['git', '-C', str(native), 'checkout', '--detach', commit], capture_output=True, check=True)
        source = {'source': 'git', 'url': 'https://github.com/example/interfaces.git', 'ref': commit}
        settings = self.roots.claude_home / 'settings.json'
        data = json.loads(settings.read_text())
        data['extraKnownMarketplaces']['interfaces'] = {'source': source, 'autoUpdate': False}
        settings.write_text(json.dumps(data))
        registry = self.roots.claude_home / 'plugins/known_marketplaces.json'
        registry.write_text(json.dumps({'interfaces': {'source': source, 'autoUpdate': False, 'installLocation': str(native)}}))
        return native, commit


class ObserveTest(unittest.TestCase):
    def test_aligned_directory_content_needs_neither_cache_nor_native_record(self):
        with homes.Home() as device:
            roots = device.roots
            catalog = roots.claude_home / 'marketplaces/codex-aligned'
            loaded = catalog / 'plugins/kit/2.0.0'
            device.skill(loaded, 'automatic', body='Adapted release content.\n')
            device.skill(loaded, 'explicit', frontmatter_explicit=True)
            device.write(loaded / '.claude-plugin/plugin.json', '{"name":"kit","version":"2.0.0"}')
            device.write(loaded / '.claude-plugin/codex-alignment.json', '{"excludedSkillNames":["kit:removed"]}')
            device.write(catalog / '.claude-plugin/marketplace.json', json.dumps({
                'name': 'codex-aligned', 'plugins': [{'name': 'kit', 'source': './plugins/kit/2.0.0'}]}))
            device.write(roots.claude_home / 'settings.json', json.dumps({
                'enabledPlugins': {'kit@codex-aligned': True},
                'extraKnownMarketplaces': {'codex-aligned': {'source': {'source': 'directory', 'path': str(catalog)}}}}))
            cli = device.cli('claude', {'--version': 'test', 'plugin list --available --json':
                                     '{"installed":[],"available":[]}'})
            observation = claude_host.ClaudeState(roots, cli).observe(hs.Request(
                trees=frozenset({'kit@codex-aligned'}),
                skills=frozenset('kit@codex-aligned:' + name for name in ('automatic', 'explicit', 'removed'))))
            self.assertEqual(observation.unknown, ())
            self.assertEqual(observation.version, 'test')
            self.assertIn(key(S.PLUGIN, 'kit@codex-aligned'), observation.facts)
            self.assertEqual(observation.facts[key(S.PLUGIN, 'kit@codex-aligned')].value,
                             hs.PluginValue(True, hs.Released('2.0.0')))
            self.assertEqual(observation.facts[key(S.TREE, 'kit@codex-aligned')].value,
                             hs.TreeValue(roots.tree_digest(loaded)))
            self.assertEqual({name: observation.facts[key(S.SKILL, 'kit@codex-aligned:' + name)].value
                              for name in ('automatic', 'explicit', 'removed')},
                             {'automatic': M.ON, 'explicit': M.EXPLICIT, 'removed': M.OFF})
            self.assertEqual(observation.details[key(S.PLUGIN, 'kit@codex-aligned')].root, loaded)
            self.assertFalse((roots.claude_home / 'plugins/cache').exists())
            self.assertFalse((roots.claude_home / 'plugins/installed_plugins.json').exists())

    def test_a_version_that_is_not_utf8_is_unknown_without_stopping_observation(self):
        with Device() as device:
            state = device.state()
            wrapper = device.bin / 'version.py'
            device.write(wrapper, 'import subprocess, sys\n'
                                  'if sys.argv[-1] == "--version":\n'
                                  '    sys.stdout.buffer.write(b"Claude \\xff\\r\\n")\n'
                                  '    sys.exit(0)\n'
                                  'sys.exit(subprocess.run(sys.argv[1:]).returncode)\n')
            state.cli = [sys.executable, str(wrapper), *state.cli]
            observation = state.observe(hs.Request())
        self.assertEqual((observation.version, observation.unknown), ('unknown', ()))
        self.assertEqual(observation.facts[key(S.PLUGIN, 'kit@codex-aligned')].value,
                         hs.PluginValue(True, hs.Released('1.0-codex-aligned.x')))

    def test_a_linked_checkout_listing_that_is_not_utf8_is_unread_without_stopping_observation(self):
        from unittest import mock
        with Device() as device:
            checkout = device.roots.claude_home / 'skills'
            device.write(checkout / 'linked/SKILL.md', '---\nname: linked\n---\n')
            (checkout / '.git').mkdir()
            git = device.bin / 'git.py'
            device.write(git, 'import sys\n'
                              'answers = {"config": "https://github.com/example/skills.git", "rev-parse": "d" * 40, "status": ""}\n'
                              'if "ls-tree" in sys.argv:\n'
                              '    sys.stdout.buffer.write(b"100644 blob \\xff\\r\\n")\n'
                              'else:\n'
                              '    print(next(answers[word] for word in sys.argv if word in answers))\n')
            is_symlink = Path.is_symlink
            with mock.patch.object(Path, 'is_symlink', lambda path: path == checkout / 'linked' or is_symlink(path)), \
                    mock.patch.object(claude_host.portable, 'GIT', (sys.executable, str(git))):
                observation = device.state().observe(hs.Request())
        [unread] = [u for u in observation.unknown if u.source == '{claude_home}/skills/linked']
        self.assertIn('not UTF-8', unread.reason)
        self.assertIn('ls-tree', unread.reason)
        self.assertNotIn(key(S.LOOSE_SKILL, '{claude_home}/skills/linked'), observation.facts)
        self.assertEqual(observation.version, '2.1.0 (Claude Code)')

    def test_a_cli_that_warns_in_words_that_are_not_utf8_is_still_read(self):
        with Device() as device:
            state = device.state()
            wrapper = device.bin / 'wrapper.py'
            device.write(wrapper, 'import subprocess, sys\n'
                                  'sys.stderr.buffer.write(b"warning: caf\\xe9\\r\\n")\n'
                                  'sys.stderr.flush()\n'
                                  'sys.exit(subprocess.run(sys.argv[1:]).returncode)\n')
            state.cli = [sys.executable, str(wrapper), *state.cli]
            observation = state.observe(hs.Request())
        self.assertEqual((observation.version, observation.unknown), ('2.1.0 (Claude Code)', ()))
        self.assertEqual(observation.facts[key(S.PLUGIN, 'kit@codex-aligned')].value,
                         hs.PluginValue(True, hs.Released('1.0-codex-aligned.x')))

    def test_requested_implicit_skill_is_observed_without_masking_off_explicit_or_missing_skills(self):
        with Device() as device:
            device.skill(device.roots.claude_home / 'plugins/cache/codex-aligned/kit/1.0-codex-aligned.x', 'automatic')
            requested = frozenset('kit@codex-aligned:' + name for name in ('automatic', 'fix-ci', 'poteto-mode', 'missing'))
            facts = device.state().observe(hs.Request(skills=requested)).facts
        self.assertEqual(facts[key(S.SKILL, 'kit@codex-aligned:automatic')].value, M.ON)
        self.assertEqual(facts[key(S.SKILL, 'kit@codex-aligned:fix-ci')].value, M.OFF)
        self.assertEqual(facts[key(S.SKILL, 'kit@codex-aligned:poteto-mode')].value, M.EXPLICIT)
        self.assertNotIn(key(S.SKILL, 'kit@codex-aligned:missing'), facts)

    maxDiff = None

    def test_native_git_pin_comes_from_the_detached_checkout_and_update_policy(self):
        with Device() as device:
            _, commit = device.native_git_marketplace()
            observation = device.state().observe(hs.Request())
        self.assertEqual(observation.facts[key(S.MARKETPLACE, 'interfaces')].value,
                         hs.GitMarketplace('https://github.com/example/interfaces.git', commit))
        self.assertEqual(observation.facts[key(S.PLUGIN, 'interfaces@interfaces')].value,
                         hs.PluginValue(False, hs.Pinned(OLD)))

    def test_native_git_with_auto_updates_cannot_claim_an_exact_pin(self):
        for filename, nested in (('settings.json', True), ('plugins/known_marketplaces.json', False)):
            with self.subTest(filename=filename), Device() as device:
                device.native_git_marketplace()
                path = device.roots.claude_home / filename
                data = json.loads(path.read_text())
                entries = data['extraKnownMarketplaces'] if nested else data
                entries['interfaces']['autoUpdate'] = True
                path.write_text(json.dumps(data))
                observation = device.state().observe(hs.Request())
                self.assertEqual(observation.facts[key(S.MARKETPLACE, 'interfaces')].value,
                                 hs.GitMarketplace('https://github.com/example/interfaces.git', None))

    def test_native_detached_head_with_a_moving_ref_is_not_an_exact_pin(self):
        with Device() as device:
            device.native_git_marketplace()
            for filename, nested in (('settings.json', True), ('plugins/known_marketplaces.json', False)):
                path = device.roots.claude_home / filename
                data = json.loads(path.read_text())
                entries = data['extraKnownMarketplaces'] if nested else data
                entries['interfaces']['source']['ref'] = 'main'
                path.write_text(json.dumps(data))
            observation = device.state().observe(hs.Request())
        self.assertEqual(observation.facts[key(S.MARKETPLACE, 'interfaces')].value,
                         hs.GitMarketplace('https://github.com/example/interfaces.git', None))

    def test_native_git_ref_disagreement_between_settings_and_registry_is_unpinned_not_unknown(self):
        for filename, nested in (('settings.json', True), ('plugins/known_marketplaces.json', False)):
            with self.subTest(filename=filename), Device() as device:
                device.native_git_marketplace()
                path = device.roots.claude_home / filename
                data = json.loads(path.read_text())
                entries = data['extraKnownMarketplaces'] if nested else data
                entries['interfaces']['source']['ref'] = OLD
                path.write_text(json.dumps(data))
                observation = device.state().observe(hs.Request())
                self.assertEqual(observation.facts[key(S.MARKETPLACE, 'interfaces')].value,
                                 hs.GitMarketplace('https://github.com/example/interfaces.git', None))
                self.assertFalse(any(u.subjects == frozenset({'interfaces'}) for u in observation.unknown))

    def test_native_git_url_disagreement_between_settings_and_registry_is_unknown(self):
        with Device() as device:
            device.native_git_marketplace()
            path = device.roots.claude_home / 'plugins/known_marketplaces.json'
            data = json.loads(path.read_text())
            data['interfaces']['source']['url'] = 'https://github.com/other/interfaces.git'
            path.write_text(json.dumps(data))
            observation = device.state().observe(hs.Request())
        self.assertNotIn(key(S.MARKETPLACE, 'interfaces'), observation.facts)
        self.assertTrue(any(u.subjects == frozenset({'interfaces'}) and 'source disagrees' in u.reason
                            for u in observation.unknown))

    def test_dirty_native_git_cache_is_unknown_instead_of_pinned(self):
        with Device() as device:
            native, _ = device.native_git_marketplace()
            (native / 'unreviewed').write_text('Local change')
            observation = device.state().observe(hs.Request())
        self.assertNotIn(key(S.MARKETPLACE, 'interfaces'), observation.facts)
        self.assertTrue(any(u.subjects == frozenset({'interfaces'}) and 'local changes' in u.reason
                            for u in observation.unknown))

    def test_a_native_git_cache_cloned_from_another_origin_is_unknown(self):
        with Device() as device:
            native, _ = device.native_git_marketplace()
            subprocess.run(['git', '-C', str(native), 'remote', 'set-url', 'origin', 'https://github.com/other/interfaces.git'],
                           capture_output=True, check=True)
            observation = device.state().observe(hs.Request())
        self.assertNotIn(key(S.MARKETPLACE, 'interfaces'), observation.facts)
        self.assertTrue(any(u.subjects == frozenset({'interfaces'}) and 'different origin' in u.reason
                            for u in observation.unknown))

    def test_a_git_directory_preserves_its_origin_and_checkout_pin_separately_from_the_install_pin(self):
        with Device() as device:
            _, commit = device.git_marketplace()
            observation = device.state().observe(hs.Request())
        self.assertEqual(observation.facts[key(S.MARKETPLACE, 'interfaces')].value,
                         hs.CheckoutMarketplace('https://github.com/example/interfaces.git', commit))
        self.assertEqual(observation.facts[key(S.PLUGIN, 'interfaces@interfaces')].value,
                         hs.PluginValue(False, hs.Pinned(OLD)))

    def test_a_dirty_git_directory_cannot_claim_a_pinned_marketplace(self):
        with Device() as device:
            directory, _ = device.git_marketplace()
            (directory / 'unreviewed').write_text('Local change')
            observation = device.state().observe(hs.Request())
        self.assertNotIn(key(S.MARKETPLACE, 'interfaces'), observation.facts)
        self.assertEqual([(u.surfaces, u.subjects, u.reason) for u in observation.unknown],
                         [(frozenset({S.MARKETPLACE}), frozenset({'interfaces'}), 'marketplace checkout has local changes')])

    def test_directory_registration_without_a_matching_catalog_is_not_observed_as_managed(self):
        with Device() as device:
            catalog = device.roots.claude_home / 'marketplaces/codex-aligned/.claude-plugin/marketplace.json'
            for content in (None, '{"name": "another-marketplace"}'):
                with self.subTest(content=content):
                    if content is None:
                        catalog.unlink()
                    else:
                        catalog.write_text(content)
                    observation = device.state().observe(hs.Request())
                    self.assertNotIn(key(S.MARKETPLACE, 'codex-aligned'), observation.facts)

    def test_an_empty_directory_catalog_can_omit_its_plugin_list(self):
        with Device() as device:
            device.write(device.roots.claude_home / 'marketplaces/codex-aligned/.claude-plugin/marketplace.json',
                         '{"name":"codex-aligned"}')
            observation = device.state().observe(hs.Request())
        self.assertEqual(observation.facts[key(S.MARKETPLACE, 'codex-aligned')].value, hs.EngineMarketplace(frozenset()))
        self.assertEqual(observation.unknown, ())

    def test_an_engine_catalog_entry_without_a_name_of_its_own_leaves_the_catalog_unread(self):
        catalog = 'marketplaces/codex-aligned/.claude-plugin/marketplace.json'
        kit = {'name': 'kit', 'source': './plugins/kit/1'}
        for plugins in ([kit, {'source': './plugins/hand-made/1'}], [kit, dict(kit, source='./plugins/kit/2')], ['kit'],
                        {'kit': {}}, {}, None, 5, [kit, {'name': 1}]):
            with self.subTest(plugins=plugins), Device() as device:
                device.write(device.roots.claude_home / catalog, json.dumps({'name': 'codex-aligned', 'plugins': plugins}))
                observation = device.state().observe(hs.Request())
                self.assertNotIn(key(S.MARKETPLACE, 'codex-aligned'), observation.facts)
                self.assertIn((frozenset({S.MARKETPLACE}), frozenset({'codex-aligned'}), 'a catalog entry is not a table with a name of its own'),
                              [(u.surfaces, u.subjects, u.reason) for u in observation.unknown])

    def test_reads_installs_overrides_frontmatter_and_aligned_copies(self):
        with Device() as device:
            wanted = key(S.SKILL, 'skill-creator@claude-plugins-official:skill-creator')
            named = key(S.SKILL, 'interfaces@interfaces:better-interface')
            observation = device.state(available=[{'pluginId': 'playwright@claude-plugins-official', 'name': 'playwright',
                                                   'marketplaceName': 'claude-plugins-official'}]).observe(
                hs.Request(skills=frozenset({wanted.subject, named.subject})))
            loose = device.roots.tree_digest(device.roots.claude_home / 'skills/cli-creator')
        kit, interfaces = key(S.PLUGIN, 'kit@codex-aligned'), key(S.PLUGIN, 'interfaces@interfaces')
        self.assertEqual({k: f.value for k, f in observation.facts.items()}, {
            kit: hs.PluginValue(True, hs.Released('1.0-codex-aligned.x')),
            key(S.PLUGIN, 'old@codex-aligned'): hs.PluginValue(False, hs.Released('0.1-codex-aligned.y')),
            interfaces: hs.PluginValue(False, hs.Pinned(OLD)),
            key(S.PLUGIN, 'skill-creator@claude-plugins-official'): hs.PluginValue(True, hs.Unpinned()),
            key(S.MARKETPLACE, 'interfaces'): hs.GitMarketplace('https://github.com/example/interfaces.git', None),
            key(S.MARKETPLACE, 'openai-codex'): hs.GitMarketplace('https://github.com/example/codex-plugin-cc.git', None),
            key(S.MARKETPLACE, 'codex-aligned'): hs.EngineMarketplace(frozenset()),
            key(S.SKILL, 'cli-creator'): M.OFF,
            key(S.SKILL, 'playwright'): M.ON,
            key(S.SKILL, 'kit@codex-aligned:fix-ci'): M.OFF,
            key(S.SKILL, 'kit@codex-aligned:poteto-mode'): M.EXPLICIT,
            key(S.SKILL, 'interfaces@interfaces:better-interface'): M.EXPLICIT,
            wanted: M.EXPLICIT,
            key(S.LOOSE_SKILL, '{claude_home}/skills/cli-creator'): hs.FileValue(loose),
            key(S.RULES, 'CLAUDE.md'): hs.FileValue(hs.bytes_digest(b'# rules\n')),
        })
        self.assertEqual(observation.facts[key(S.SKILL, 'kit@codex-aligned:fix-ci')].follows, kit)
        self.assertEqual(observation.offered, frozenset({'kit@codex-aligned', 'old@codex-aligned', 'interfaces@interfaces',
                                                         'skill-creator@claude-plugins-official', 'playwright@claude-plugins-official'}))
        self.assertEqual(observation.unknown, ())
        self.assertCountEqual([(n.kind.value, n.subject, n.detail) for n in observation.notes], [
            ('device-local', 'project installs', '1 project-scoped installs'),
            ('residue', 'enabledPlugins', '1 entries for plugins that are not installed'),
            ('unmodeled', 'extraKnownMarketplaces.personal-collections', 'directory source'),
        ])

    @unittest.skipIf(sys.platform == 'win32', 'Windows links require privileges')
    def test_a_loose_skill_linked_into_a_checkout_is_its_committed_folder_until_it_has_uncommitted_work(self):
        url = 'https://github.com/example/skills.git'
        with Device() as device:
            repository = device.roots.home / 'work/skills'
            device.write(repository / 'linked/SKILL.md', '---\nname: linked\n---\n')
            for args in (('init', '-q'), ('remote', 'add', 'origin', url), ('add', '.'),
                         ('-c', 'user.name=T', '-c', 'user.email=t@example.invalid', 'commit', '-qm', 'Skill')):
                subprocess.run(['git', '-C', str(repository), *args], capture_output=True, check=True)
            head = subprocess.check_output(['git', '-C', str(repository), 'rev-parse', 'HEAD'], text=True).strip()
            link = device.roots.claude_home / 'skills/linked'
            link.symlink_to(repository / 'linked', target_is_directory=True)
            linked = key(S.LOOSE_SKILL, '{claude_home}/skills/linked')
            committed = device.state().observe(hs.Request())
            digest = device.roots.tree_digest(link)
            (repository / 'linked/SKILL.md').write_text('---\nname: linked\n---\nDraft.\n')
            edited = device.state().observe(hs.Request())
        self.assertEqual((committed.facts[linked].value, committed.details[linked]),
                         (hs.FileValue(digest), hs.FolderDetail(link, url, head, 'linked')))
        self.assertEqual((edited.facts[linked].value, edited.details[linked]), (hs.WorkingCopy(url, 'linked'), hs.FolderDetail(link)))

    @unittest.skipIf(sys.platform == 'win32', 'Windows links require privileges')
    def test_a_loose_skill_linked_into_a_checkout_git_cannot_read_is_unread_with_gits_own_words(self):
        with Device() as device:
            broken = device.roots.home / 'work/broken'
            device.write(broken / 'linked/SKILL.md', '---\nname: linked\n---\n')
            (broken / '.git').write_text(f'gitdir: {device.roots.home / "moved"}\n')
            said = subprocess.run(['git', '-C', str(broken), 'config', '--get', 'remote.origin.url'], capture_output=True,
                                  text=True).stderr.splitlines()[-1].strip()
            (device.roots.claude_home / 'skills/linked').symlink_to(broken / 'linked', target_is_directory=True)
            observation = device.state().observe(hs.Request())
        [unread] = [u for u in observation.unknown if u.source == '{claude_home}/skills/linked']
        self.assertTrue(unread.reason.startswith(f'git cannot read the checkout: {said} (exit 128 from git '), unread.reason)

    def test_a_loose_skill_whose_checkout_git_lists_in_words_that_are_not_utf8_is_unread_with_those_words(self):
        from unittest import mock
        with Device() as device:
            checkout = device.roots.claude_home / 'skills'
            device.write(checkout / 'linked/SKILL.md', '---\nname: linked\n---\n')
            (checkout / '.git').mkdir()
            git = device.bin / 'git.py'
            git.write_text('import sys\n'
                           'answers = {"config": "https://github.com/example/skills.git", "rev-parse": "d" * 40, "status": ""}\n'
                           'said = next((answers[word] for word in sys.argv if word in answers), None)\n'
                           'if said is None:\n'
                           '    sys.stderr.buffer.write(b"fatal: caf\\xe9 cannot be listed\\n")\n'
                           '    sys.exit(128)\n'
                           'print(said)\n', newline='\n')
            is_symlink = Path.is_symlink
            with mock.patch.object(Path, 'is_symlink', lambda path: path == checkout / 'linked' or is_symlink(path)), \
                    mock.patch.object(claude_host.portable, 'GIT', (sys.executable, str(git))):
                observation = device.state().observe(hs.Request())
        [unread] = [u for u in observation.unknown if u.source == '{claude_home}/skills/linked']
        self.assertTrue(unread.reason.startswith('git cannot read the checkout: fatal: caf\N{REPLACEMENT CHARACTER} '
                                                 'cannot be listed (exit 128 from '), unread.reason)

    def test_overrides_of_anthropics_own_skills_are_skills_under_their_listed_name_not_residue(self):
        with Device() as device:
            settings = device.roots.claude_home / 'settings.json'
            data = json.loads(settings.read_text())
            data['skillOverrides'] = {'anthropic-skills:computer-use': 'off', 'anthropic-skills:morning': 'on',
                                      'gone:skill': 'off'}
            settings.write_text(json.dumps(data))
            observation = device.state().observe(hs.Request())
        notes = [(n.kind.value, n.subject, n.detail) for n in observation.notes]
        self.assertEqual((observation.facts[key(S.SKILL, 'anthropic-skills:computer-use')].value,
                          observation.facts[key(S.SKILL, 'anthropic-skills:morning')].value), (M.OFF, M.ON))
        self.assertIsNone(observation.facts[key(S.SKILL, 'anthropic-skills:computer-use')].follows)
        self.assertIn(('residue', 'skillOverrides.gone:skill', 'no single enabled install of that plugin'), notes)
        self.assertFalse([subject for _, subject, _ in notes if subject.startswith('skillOverrides.anthropic-skills')])

    def test_user_invocable_only_settings_are_explicit_for_builtin_and_synced_skills(self):
        with Device() as device:
            settings = device.roots.claude_home / 'settings.json'
            data = json.loads(settings.read_text())
            data['skillOverrides'] = {'fewer-permission-prompts': 'user-invocable-only',
                                      'anthropic-skills:morning': 'user-invocable-only', 'morning': 'user-invocable-only'}
            settings.write_text(json.dumps(data))
            observation = device.state().observe(hs.Request())
        for name in data['skillOverrides']:
            self.assertEqual(observation.facts[key(S.SKILL, name)].value, M.EXPLICIT)
        self.assertFalse([n for n in observation.notes if n.subject.startswith('skillOverrides.')])

    def test_a_disabled_duplicate_reads_at_its_own_old_pin_and_only_named_flags(self):
        with Device() as device:
            observation = device.state().observe(hs.Request())
        self.assertEqual(observation.facts[key(S.PLUGIN, 'interfaces@interfaces')].value,
                         hs.PluginValue(False, hs.Pinned(OLD)))
        self.assertNotIn(key(S.SKILL, 'interfaces@interfaces:better-interface'), observation.facts)

    def test_plugins_bundled_with_claude_code_are_a_note_not_installs(self):
        # Claude Code 2.1.332 lists its own plugins as user installs under the `builtin` marketplace, without an
        # installPath, which stopped the pull on 2026-11-25.
        with Device() as device:
            device.inventory += [{'id': 'cc-plugin-privacy@builtin', 'version': 'unknown', 'scope': 'user', 'enabled': True},
                                 {'id': 'cc-plugin-you-should-know@builtin', 'version': 'unknown', 'scope': 'user',
                                  'enabled': False, 'hasUserConfig': True}]
            observation = device.state().observe(hs.Request())
        self.assertFalse([k for k in observation.facts if k.subject.endswith('@builtin')])
        self.assertEqual(observation.unknown, ())
        notes = [(n.kind.value, n.subject, n.detail) for n in observation.notes]
        self.assertIn(('unmodeled', 'builtin plugins', '2 plugins bundled with Claude Code'), notes)
        self.assertIn(('device-local', 'project installs', '1 project-scoped installs'), notes)

    def test_a_native_install_without_a_recorded_commit_is_unknown(self):
        with Device() as device:
            device.git_marketplace()
            records = device.roots.claude_home / 'plugins/installed_plugins.json'
            records.write_text(json.dumps({'version': 2, 'plugins': {'interfaces@interfaces': [{'scope': 'user', 'version': '1.10.3'}]}}))
            observation = device.state().observe(hs.Request())
        self.assertNotIn(key(S.PLUGIN, 'interfaces@interfaces'), observation.facts)
        self.assertEqual([(u.source, u.surfaces, u.subjects) for u in observation.unknown],
                         [('{claude_home}/plugins/installed_plugins.json', frozenset({S.PLUGIN}), frozenset({'interfaces@interfaces'}))])

    def test_a_directory_marketplace_plugin_reads_its_flags_from_the_folder_claude_runs(self):
        catalog = 'marketplaces/codex-aligned/.claude-plugin/marketplace.json'
        poteto = key(S.SKILL, 'kit@codex-aligned:poteto-mode')
        with Device() as device:
            # The fixture's install cache marks poteto-mode explicit; the catalog's copy, which Claude Code runs, does not.
            device.write(device.roots.claude_home / catalog, json.dumps({'name': 'codex-aligned', 'plugins': [
                {'name': 'kit', 'source': './plugins/kit/1.0+codex-aligned.x', 'version': '1.0+codex-aligned.x'}]}))
            loaded = device.roots.claude_home / 'marketplaces/codex-aligned/plugins/kit/1.0+codex-aligned.x'
            device.skill(loaded, 'poteto-mode')
            device.write(loaded / '.claude-plugin/plugin.json', '{"name":"kit","version":"1.0+codex-aligned.x"}')
            device.write(loaded / '.claude-plugin/codex-alignment.json', '{"excludedSkillNames": []}')
            observation = device.state().observe(hs.Request())
        self.assertNotIn(poteto, observation.facts)
        self.assertEqual(observation.unknown, ())
        self.assertEqual(observation.details[key(S.PLUGIN, 'kit@codex-aligned')].loaded, loaded)
        self.assertEqual(observation.facts[key(S.PLUGIN, 'kit@codex-aligned')].value.pin,
                         hs.Released('1.0+codex-aligned.x'))
        self.assertIsNone(observation.details[key(S.PLUGIN, 'interfaces@interfaces')].loaded)

    def test_a_catalog_source_outside_its_marketplace_or_missing_is_unknown(self):
        for source, reason in (('../outside', 'catalog source leaves its marketplace'), ('./plugins/kit/gone', 'not on disk')):
            with self.subTest(source=source), Device() as device:
                device.write(device.roots.claude_home / 'marketplaces/codex-aligned/.claude-plugin/marketplace.json',
                             json.dumps({'name': 'codex-aligned', 'plugins': [{'name': 'kit', 'source': source}]}))
                (device.roots.claude_home / 'marketplaces/outside').mkdir()
                observation = device.state().observe(hs.Request())
                self.assertNotIn(key(S.SKILL, 'kit@codex-aligned:poteto-mode'), observation.facts)
                self.assertTrue(any(u.subjects == frozenset({'kit@codex-aligned'}) and reason in u.reason
                                    for u in observation.unknown))


if __name__ == '__main__':
    unittest.main()
