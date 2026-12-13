import contextlib
import importlib.util
import io
import json
from pathlib import Path
import subprocess
import sys
import tempfile
from types import SimpleNamespace
import unittest
from unittest import mock


def load(name):
    spec = importlib.util.spec_from_file_location('sentinel_flow_' + name, Path(__file__).with_name(name + '.py'))
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


GUIDE = load('orbis-install')
BUILD = load('orbis-installer-bundle')
SETUP = load('orbis-host-service-setup')
MANIFEST = {'schema': 'orbis.release.v1', 'image': 'ghcr.io/twentylines/orbis', 'tag': 'v1.0.1',
            'commit': 'a' * 40, 'digest': 'sha256:' + 'b' * 64, 'runtipiCompatibility': '4.10.1',
            'installationProtocol': 'orbis.installation-state.v1'}


class SentinelFlowTests(unittest.TestCase):
    def test_incompatible_stock_replacement_stops_before_flows_that_prepare_installation(self):
        cases = [
            ('4.10.1', [], 'requires a same-base Orbis release', ('keep', 'fresh')),
            ('4.12.0', ['compose-ownership-unverified'], 'ownership or layout', ('keep', 'fresh')),
            ('4.13.0', ['runtipi-version-requires-review'], 'needs a separate compatibility review', ('keep', 'fresh')),
        ]
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder).resolve() / 'stock'
            manifest = root.parent / 'manifest.json'
            manifest.write_text(json.dumps({**MANIFEST, 'runtipiCompatibility': '4.12.0'}))
            for version, reasons, expected, modes in cases:
                for mode in modes:
                    with self.subTest(version=version, reasons=reasons, mode=mode), contextlib.ExitStack() as stack:
                        state = root.parent / 'state'
                        argv = ['installer', '--manifest', str(manifest), '--state-dir', str(state),
                                '--root', str(root), '--yes', '--mode', mode]
                        installation = {'product': 'runtipi', 'version': version, 'installRoot': str(root), 'reviewRequired': reasons}
                        patches = [
                            (sys, 'argv', argv), (GUIDE.BOOT, 'require_supported_host', mock.Mock()),
                            (GUIDE.SENTINEL, 'require_host', mock.Mock()),
                            (GUIDE, 'require_docker_prerequisites', mock.Mock()),
                            (GUIDE.APPS, 'Docker', mock.Mock()),
                            (GUIDE.APPS.DETECT, 'discover', mock.Mock(return_value={'installations': [installation]})),
                            (GUIDE.REPLACE.UPDATE, 'verify_release', mock.Mock()),
                            (GUIDE, 'prepare_sentinel', mock.Mock()),
                            (GUIDE, 'load', mock.Mock()),
                        ]
                        for target, name, value in patches:
                            stack.enter_context(mock.patch.object(target, name, value))
                        stack.enter_context(contextlib.redirect_stdout(io.StringIO()))
                        with self.assertRaisesRegex(ValueError, expected):
                            GUIDE.main()
                        GUIDE.REPLACE.UPDATE.verify_release.assert_not_called()
                        GUIDE.prepare_sentinel.assert_not_called()
                        GUIDE.load.assert_not_called()
                        self.assertFalse(state.exists())

    def fresh(self, *, fail=None, cancel=False, without_host_service=False, stock_choice=None, unattended=False,
              recovered=None, recovered_image=None, opt_in=True):
        with tempfile.TemporaryDirectory() as folder:
            parent = Path(folder).resolve()
            state = parent / 'state'; state.mkdir(mode=0o700)
            root = parent / 'server'
            manifest = parent / 'manifest.json'
            stock = stock_choice is not None
            manifest.write_text(json.dumps({**MANIFEST, 'runtipiCompatibility': '4.12.0'} if stock else MANIFEST))
            installations = ([{'product': 'runtipi', 'version': '4.12.0', 'installRoot': str(root), 'reviewRequired': []}]
                             if stock else [])
            events = []
            def event(name, result=None):
                def action(*_args, **_kwargs):
                    events.append(name)
                    if name == fail:
                        raise ValueError('Controlled ' + name + ' failure')
                    return result
                return action
            def install(_root, _reader, _manifest, _state, _args, confirm, **_kwargs):
                self.assertEqual(_args.tailscale, opt_in and not unattended)
                confirm(root)
                events.append('write-controller')
                return {'result': 'orbis-installed'}
            def replacement(_root, _reader, _manifest, _state, mode, confirm, _display, *, backup_scope):
                confirm(root)
                events.append((mode, backup_scope))
                return {'result': 'orbis-installed'}
            new = SimpleNamespace(IMAGES={}, choose_ports=lambda *_: (80, 443),
                                  preflight=event('fresh-preflight'), install=install)
            enable = SimpleNamespace(available=event('helper-preflight'), require_scoped_cleanup=event('image-scope'),
                enable=lambda *_args, **kwargs: event('enable-credentials' if kwargs.get('credentials_only') else 'enable-helper')())
            private = SimpleNamespace(private_directory=lambda _: state)
            check_tailscale = mock.Mock(side_effect=event('tailscale-check'))
            modules = {'orbis-install-new.py': new, 'orbis-host-service-enable.py': enable, 'install-orbis.py': private,
                       'orbis-host-discovery.py': SimpleNamespace(native_installed=event('tailscale-detected', True),
                                                                 tailscale_guided_setup=check_tailscale)}
            terminal = mock.Mock()
            def answer(question):
                if question == 'Replacement choice [1]: ':
                    events.append('stock-choice')
                    return stock_choice
                if question.startswith('Set up private Tailscale access'):
                    return event('tailscale-selected', 'yes' if opt_in else '')()
                return event('confirm-user', 'cancel' if cancel else str(root))()
            terminal.ask.side_effect = answer
            argv = ['installer', '--manifest', str(manifest), '--state-dir', str(state), '--root', str(root)]
            if without_host_service:
                argv.append('--without-host-service')
            if stock:
                argv.append('--host-writers-stopped')
            if unattended:
                argv.append('--yes')
                if stock:
                    argv.extend(['--mode', 'fresh'])
            display = mock.Mock(spec=GUIDE.UI.Presentation)
            display.step.side_effect = lambda *_args, **_kwargs: contextlib.nullcontext()
            with contextlib.ExitStack() as stack:
                verify_state = event('validate-recovered-state')
                recovery_image = GUIDE.REPLACE.target_image(json.loads(manifest.read_text()))
                patches = [
                    (sys, 'argv', argv), (GUIDE.BOOT, 'require_supported_host', lambda: None),
                    (GUIDE.SENTINEL, 'require_host', event('host-preflight')),
                    (GUIDE, 'require_docker_prerequisites', event('docker-preflight')),
                    (GUIDE.APPS, 'Docker', mock.Mock()),
                    (GUIDE.APPS.DETECT, 'discover', lambda *_args, **_kwargs:
                        {'installations': installations, 'unassignedManagedContainers': []}),
                    (GUIDE, 'replacement', replacement), (GUIDE, 'recover_pending', lambda *_args, **_kwargs: recovered),
                    (GUIDE.HOST, 'installation_fingerprint', event('fingerprint-recovered-state', {})),
                    (GUIDE.HOST, 'require_current_state', verify_state),
                    (GUIDE.HOST, 'current_core', event('verify-recovered-image',
                        {'state': 'running', 'health': 'healthy', 'image': recovered_image or recovery_image})),
                    (GUIDE.REPLACE.UPDATE, 'verify_release', event('verify-controller')),
                    (GUIDE, 'load', lambda name, _: modules[name]), (GUIDE, 'Terminal', lambda: terminal),
                    (GUIDE.BOOT, 'private_directory', lambda _: state),
                    (GUIDE.SENTINEL, 'prepare', event('prepare-sentinel', object())),
                    (GUIDE.SENTINEL, 'activate', event('activate-sentinel', {'activated': True})),
                    (GUIDE, 'prepare_backup_tools', event('backup-tools')),
                    (GUIDE.shutil, 'which', lambda _: '/usr/bin/rsync'),
                    (GUIDE.subprocess, 'run', event('pull-controller', subprocess.CompletedProcess([], 0))),
                    (GUIDE.UI, 'Presentation', lambda **_: display),
                    (GUIDE.CHANNELS, 'read_channel', lambda *_: {'channel': 'stable', 'revision': 'owned'}),
                    (GUIDE, 'show_browser_address', event('show-dashboard') if recovered else lambda *_: None),
                ]
                for target, name, value in patches:
                    stack.enter_context(mock.patch.object(target, name, value))
                stack.enter_context(contextlib.redirect_stdout(io.StringIO()))
                if fail or cancel:
                    with self.assertRaises(ValueError):
                        GUIDE.main()
                elif recovered_image is not None:
                    with self.assertRaisesRegex(ValueError, 'verified Orbis image is not healthy'):
                        GUIDE.main()
                else:
                    self.assertEqual(GUIDE.main(), 0)
                    self.assertFalse(list(state.glob('image-pull-*.log')))
                    if not stock and not recovered and not opt_in:
                        check_tailscale.assert_called_once_with(root, mock.ANY, requested=False, ask=None, enroll_apps=mock.ANY)
            self.assertFalse(root.exists(), 'The controlled flow must not write a real controller')
            if unattended:
                terminal.close.assert_not_called()
            else:
                terminal.close.assert_called_once()
            return events

    def test_forward_recovery_finishes_setup_without_reinstalling(self):
        for mode in ('new', 'fresh', 'keep'):
            with self.subTest(mode=mode):
                result = {'result': 'orbis-installed', 'mode': mode, 'releaseTag': MANIFEST['tag']}
                events = self.fresh(recovered=result)
                self.assertEqual(events, [
                    'host-preflight', 'docker-preflight', 'fingerprint-recovered-state',
                    'validate-recovered-state', 'verify-recovered-image', 'enable-helper',
                    'tailscale-check', 'show-dashboard',
                ])

    def test_recovery_leaves_a_rolled_back_other_release_or_changed_image_untouched(self):
        for result in ({'result': 'original-runtipi-recovered'},
                       {'result': 'orbis-installed', 'releaseTag': 'v1.0.0'}):
            with self.subTest(result=result):
                self.assertEqual(self.fresh(recovered=result), ['host-preflight', 'docker-preflight'])
        result = {'result': 'orbis-installed', 'releaseTag': MANIFEST['tag']}
        self.assertEqual(self.fresh(recovered=result, recovered_image='changed'), [
            'host-preflight', 'docker-preflight', 'fingerprint-recovered-state',
            'validate-recovered-state', 'verify-recovered-image',
        ])

    def test_stock_412_guided_fresh_uses_full_backup_without_an_extra_flag(self):
        events = self.fresh(stock_choice='2')
        self.assertLess(events.index('stock-choice'), events.index('prepare-sentinel'))
        self.assertLess(events.index('activate-sentinel'), events.index(('fresh', 'full')))

    def test_stock_412_guided_default_keeps_apps_running(self):
        events = self.fresh(stock_choice='')
        self.assertLess(events.index('stock-choice'), events.index(('keep', 'controller')))

    def test_stock_412_unattended_fresh_uses_the_same_default(self):
        events = self.fresh(stock_choice='not asked', unattended=True)
        self.assertIn(('fresh', 'full'), events)
        self.assertNotIn('stock-choice', events)

    def test_fresh_flow_prepares_before_confirmation_and_activates_before_controller_data(self):
        events = self.fresh()
        self.assertLess(events.index('host-preflight'), events.index('docker-preflight'))
        self.assertLess(events.index('fresh-preflight'), events.index('verify-controller'))
        self.assertLess(events.index('prepare-sentinel'), events.index('confirm-user'))
        self.assertLess(events.index('confirm-user'), events.index('activate-sentinel'))
        self.assertLess(events.index('activate-sentinel'), events.index('write-controller'))
        self.assertLess(events.index('write-controller'), events.index('enable-helper'))
        self.assertLess(events.index('enable-helper'), events.index('tailscale-check'))
        self.assertEqual(events.count('activate-sentinel'), 1)

    def test_fresh_installer_checks_native_status_after_opt_out_or_unattended_setup(self):
        for unattended in (False, True):
            with self.subTest(unattended=unattended):
                events = self.fresh(opt_in=False, unattended=unattended)
                self.assertEqual(events.count('tailscale-selected'), 0 if unattended else 1)
                self.assertEqual(events.count('tailscale-check'), 1)
                self.assertLess(events.index('enable-helper'), events.index('tailscale-check'))

    def test_cancellation_never_activates_or_changes_controller_data(self):
        events = self.fresh(cancel=True)
        self.assertIn('prepare-sentinel', events)
        self.assertNotIn('activate-sentinel', events)
        self.assertNotIn('write-controller', events)
        self.assertNotIn('tailscale-check', events)

    def test_failed_signature_preparation_stops_before_confirmation_or_controller_changes(self):
        events = self.fresh(fail='prepare-sentinel')
        self.assertNotIn('confirm-user', events)
        self.assertNotIn('activate-sentinel', events)
        self.assertNotIn('write-controller', events)

    def test_failed_activation_stops_before_controller_changes_and_helper_enablement(self):
        events = self.fresh(fail='activate-sentinel')
        self.assertIn('confirm-user', events)
        self.assertNotIn('write-controller', events)
        self.assertNotIn('enable-helper', events)

    def test_optional_host_administration_does_not_remove_independent_sentinel(self):
        events = self.fresh(without_host_service=True)
        self.assertIn('activate-sentinel', events)
        self.assertNotIn('enable-helper', events)
        self.assertIn('enable-credentials', events)
        self.assertLess(events.index('activate-sentinel'), events.index('enable-credentials'))

    def test_both_installer_contracts_and_installed_host_helper_retain_the_adapter(self):
        name = 'scripts/orbis-sentinel-install.py'
        self.assertIn(name, BUILD.REQUIRED)
        self.assertIn(name, GUIDE.BOOT.REQUIRED)
        self.assertIn('orbis-sentinel-install.py', SETUP.SCRIPTS)

    def existing_controller(self, matches):
        events = []
        upgrade = SimpleNamespace(SERVICE=SimpleNamespace(installed_manifest=lambda *_: MANIFEST,
            read_channel=lambda *_: {'channel': 'stable', 'revision': 'owned'}),
            SETUP=SimpleNamespace(SOCKET_FILE=Path('/unused/host.sock'), installed_credentials_only=lambda *_: False), upgrade=lambda *_: events.append('upgrade-helper'),
            HOST=SimpleNamespace(host_lock=lambda _: contextlib.nullcontext()), job_identity=lambda *, package_root: None)
        enable = SimpleNamespace(enable=lambda *_: events.append('enable-helper'))
        with mock.patch.object(GUIDE, 'load', side_effect=lambda name, _: upgrade if name == 'orbis-host-service-upgrade.py' else enable), \
                mock.patch.object(GUIDE.REPLACE.UPDATE, 'verify_release'), mock.patch.object(GUIDE, 'prepare_backup_tools'), \
                mock.patch.object(GUIDE.CHANNELS, 'package_locks', contextlib.nullcontext), \
                mock.patch.object(GUIDE.SENTINEL, 'current_installation_matches', return_value=matches), \
                mock.patch.object(GUIDE, 'prepare_sentinel', side_effect=lambda *_: events.append('prepare-sentinel') or object()), \
                mock.patch.object(GUIDE.SENTINEL, 'activate', side_effect=lambda *_: events.append('activate-sentinel')), \
                mock.patch.object(GUIDE, 'host_request', return_value={'capabilities': ['restart.v1', 'packages.refresh.v1', 'release-channels.v1']}) as request, \
                contextlib.redirect_stdout(io.StringIO()):
            display = mock.Mock(spec=GUIDE.UI.Presentation)
            display.step.side_effect = lambda *_args, **_kwargs: contextlib.nullcontext()
            result = GUIDE.update_existing(Path('/unused'), SimpleNamespace(context='default'), MANIFEST, display)
        self.assertEqual(result['result'], 'up-to-date')
        request.assert_called_once_with(Path('/unused/host.sock'), '/v1/status')
        return events

    def test_existing_controller_checks_sentinel_before_any_core_update(self):
        self.assertEqual(self.existing_controller(False), ['prepare-sentinel', 'activate-sentinel', 'enable-helper', 'upgrade-helper'])

    def test_healthy_matching_collector_keeps_its_running_service_and_retained_activation(self):
        self.assertEqual(self.existing_controller(True), ['prepare-sentinel', 'enable-helper', 'upgrade-helper'])


if __name__ == '__main__':
    unittest.main()
