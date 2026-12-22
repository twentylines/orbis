"""Exercise the command against an isolated stack and temporary install paths."""
import contextlib
import importlib.util
import io
import threading
import json
from pathlib import Path
import tempfile
import unittest
from unittest import mock


def module(name):
    spec = importlib.util.spec_from_file_location(name, Path(__file__).with_name(name + '.py'))
    result = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(result)
    return result


cli = module('orbis-host-cli')
setup = module('orbis-host-service-setup')


class CommandTests(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.directory = Path(temporary.name)
        self.stack = {name: ('id-' + name, 'running') for name in cli.SERVICES}
        self.units = [cli.HOST, 'orbis-sentinel.service', 'orbis-sentinel.socket']
        self.app = 'f' * 64
        with_context = mock.patch.object(cli, 'context', 'default', create=True)
        with_context.start()
        self.addCleanup(with_context.stop)
        for name, value in (
                ('STATE', self.directory), ('POLICY', self.directory / 'shutdown.json'), ('run', mock.Mock(return_value='')), ('address', mock.Mock(return_value='http://localhost')),
                ('docker', mock.Mock()), ('host_info', mock.Mock(return_value={'state': 'idle', 'job': None})),
                ('wait_ready', mock.Mock()), ('stop_containers', mock.Mock())):
            patch = mock.patch.object(cli, name, value)
            patch.start()
            self.addCleanup(patch.stop)

    def test_start_waits_for_shutdown_and_takes_exclusive_lock(self):
        path = self.directory / 'lock'
        for command in ('start', 'resume', 'shutdown'):
            with self.subTest(command=command), path.open('a') as shutdown, path.open('a') as startup:
                cli.fcntl.flock(shutdown, cli.fcntl.LOCK_EX)
                output = io.StringIO()
                with contextlib.redirect_stdout(output), mock.patch.object(cli.time, 'sleep', side_effect=lambda _: shutdown.close()):
                    cli.acquire_command_lock(startup, command)
                self.assertEqual(output.getvalue().count('Waiting'), 1)
                with path.open('a') as other, self.assertRaises(BlockingIOError):
                    cli.fcntl.flock(other, cli.fcntl.LOCK_EX | cli.fcntl.LOCK_NB)

    def test_busy_commands_never_queue_destructive_actions_or_force_a_lock(self):
        path = self.directory / 'lock'
        with path.open('a') as owner, path.open('a') as other, mock.patch.object(cli.time, 'sleep') as sleep:
            cli.fcntl.flock(owner, cli.fcntl.LOCK_EX)
            for command in ('suspend', 'restart'):
                with self.assertRaisesRegex(RuntimeError, 'Another Orbis command'):
                    cli.acquire_command_lock(other, command)
            sleep.assert_not_called()
            with mock.patch.object(cli.time, 'monotonic', side_effect=[0, 0, 180]), contextlib.redirect_stdout(io.StringIO()):
                with self.assertRaisesRegex(RuntimeError, 'orbis status'):
                    cli.acquire_command_lock(other, 'start')
            with path.open('a') as probe, self.assertRaises(BlockingIOError):
                cli.fcntl.flock(probe, cli.fcntl.LOCK_EX | cli.fcntl.LOCK_NB)

    def test_core_check_never_installs_or_intercepts_app_updates(self):
        with (mock.patch.object(cli.os, 'geteuid', return_value=0),
              mock.patch.dict(cli.os.environ), mock.patch.object(cli.os, 'umask'),
              mock.patch.object(cli, 'root', create=True),
              mock.patch.object(cli, 'setting', return_value='/srv/orbis'),
              mock.patch.object(cli, 'inventory', return_value=self.stack),
              mock.patch.object(cli, 'app_command', return_value=0) as apps,
              mock.patch.object(cli, 'core_offer', return_value={'tag': 'v0.9.14-beta.5'}),
              mock.patch.object(cli, 'update_request') as request,
              mock.patch.object(cli.sys.stdin, 'isatty', return_value=False)):
            cli.host_info.return_value = dict(enrolled=True, imageMatches=True, coreHealth='healthy')
            for args in (['update', '--check'], ['update'], ['update', 'all'], ['update', 'photos:store']):
                self.assertEqual(cli.main(args), 0)
            request.assert_not_called()
            self.assertEqual(apps.call_args_list, [mock.call(['app', 'update', 'all']), mock.call(['app', 'update', 'photos:store'])])

    def test_installer_required_never_requests_a_download(self):
        cli.host_info.return_value = dict(enrolled=True, imageMatches=True, coreHealth='healthy', currentTag='v0.9.14')
        with (mock.patch.object(cli, 'core_offer', return_value={'tag': 'v1.0.0', 'installerRequired': True, 'installedStatus': 'critical'}),
              mock.patch.object(cli, 'update_request') as request, mock.patch('builtins.print') as output):
            self.assertEqual(cli.update_orbis(False), 0)
            self.assertIn('critical vulnerability', str(output.call_args_list))
            self.assertIn('Installer required', str(output.call_args_list))
            request.assert_not_called()

    def test_core_update_requires_confirmation_and_download_before_apply(self):
        current, target = 'v0.9.14-beta.4', 'v0.9.14-beta.5'
        cli.host_info.return_value = dict(enrolled=True, imageMatches=True, coreHealth='healthy', currentTag=current)
        plan = dict(canDownload=True, currentTag=current, targetTag=target, planId='review', appsMustBeStopped=False)
        with (mock.patch.object(cli, 'core_offer', return_value={'tag': target}),
              mock.patch.object(cli.sys.stdin, 'isatty', return_value=True),
              mock.patch('builtins.input', side_effect=['', 'y', 'yes']),
              mock.patch.object(cli, 'update_request') as request):
            request.side_effect = [plan, plan, {'state': 'failed'}, plan, {'state': 'ready'}, {'state': 'running', 'jobId': 'review'}]
            self.assertEqual(cli.update_orbis(False), 0)
            self.assertEqual(request.call_count, 1)
            with self.assertRaisesRegex(RuntimeError, 'Download'):
                cli.update_orbis(False)
            self.assertEqual(cli.update_orbis(False), 0)
            self.assertEqual([call.args[0] for call in request.call_args_list], ['plan', 'plan', 'download', 'plan', 'download', 'apply'])
            request.assert_called_with('apply', {'planId': 'review'})

    def test_compatible_host_inventory_keeps_installer_source(self):
        target = module('orbis-host-upgrade-target')
        names = target.target_scripts(Path(setup.__file__).read_bytes())
        self.assertIn('orbis-host-cli.py', names)
        self.assertLessEqual(len(names), 128)
        self.assertNotIn('orbis-host-fresh-ownership.py', names)
        bundle = module('orbis-installer-bundle')
        self.assertTrue({'scripts/orbis-host-cli.py', 'scripts/orbis-host-fresh-ownership.py'} <= bundle.REQUIRED)

    def test_install_and_upgrade_without_overwriting_another_command(self):
        source = self.directory / 'command'
        source.write_bytes(Path(cli.__file__).read_bytes())
        dest = self.directory / 'orbis'
        setup._publish_cli(source, dest)
        self.assertEqual(dest.stat().st_mode & 0o777, 0o755)
        source.write_bytes(source.read_bytes() + b'\n')
        setup._publish_cli(source, dest)
        self.assertEqual(dest.read_bytes(), source.read_bytes())
        # Legacy -I managed commands must upgrade cleanly to -IB without manual removal.
        dest.write_bytes(source.read_bytes().replace(b'#!/usr/bin/python3 -IB\n', b'#!/usr/bin/python3 -I\n', 1))
        setup._publish_cli(source, dest)
        self.assertEqual(dest.read_bytes(), source.read_bytes())
        dest.write_text('other command')
        with self.assertRaises(ValueError):
            setup._publish_cli(source, dest)
        self.assertEqual(dest.read_text(), 'other command')
        dest.unlink()
        dest.symlink_to(self.directory / 'missing')
        with self.assertRaises(ValueError):
            setup._publish_cli(source, dest)
        self.assertTrue(dest.is_symlink())

    def test_wake_target_bound_to_systemd_scope(self):
        target, responder = 'a' * 64, 'b' * 64
        unit = 'orbis-sentinel-sleep-' + target + '.service'
        cli.run.side_effect = [unit, 'docker-' + target + '.scope', unit, 'docker-' + responder + '.scope', 'active', '']
        with self.assertRaises(RuntimeError):
            cli.wake_suspended(target)
        cli.docker.assert_not_called()
        self.assertTrue(cli.wake_suspended(target))
        cli.docker.assert_called_once_with('stop', '--time', '2', responder, timeout=370)
        cli.wait_ready.assert_called_once_with(target)

    def test_wake_only_own_suspension_worker(self):
        target, responder = 'a' * 64, 'b' * 64
        unit = 'orbis-sentinel-wake-0793de58-6196-4a14-972b-55cb09a4f561.service'
        cli.run.side_effect = [unit, '123', unit, '123', unit, '123', '']
        cli.docker.side_effect = ['/other', '/orbis-sentinel-0793de5861964a14972b55cb09a4f561', '']
        with mock.patch.object(Path, 'read_bytes', return_value=f'overlay.py\0default\0{target}\0{responder}\0'.encode()):
            self.assertFalse(cli.wake_suspended('f' * 64))
            cli.docker.assert_not_called()
            with self.assertRaises(RuntimeError):
                cli.wake_suspended(target)
            self.assertTrue(cli.wake_suspended(target))
        self.assertEqual(cli.docker.call_args_list[-1], mock.call('stop', '--time', '2', responder))
        cli.wait_ready.assert_called_once_with(target)

    def test_suspend_then_shutdown_restores_only_managed_running_apps(self):
        cli.stop(False, self.stack, self.units, {})
        cli.stop_containers.assert_called_once_with(['id-runtipi'])
        cli.run.assert_not_called()
        self.stack[cli.CORE] = ('id-runtipi', 'exited')
        cli.docker.return_value = f'{self.app} first:local first_local running\n{"a"*64} other:local unrelated running'
        cli.stop(True, self.stack, self.units, {})
        saved = json.loads((cli.STATE / 'resume.json').read_text())
        self.assertEqual(saved, {'units': sorted(self.units), 'apps': [self.app]})
        cli.run.assert_called_with('systemctl', 'stop', *self.units, timeout=180)
        cli.docker.reset_mock()
        cli.start(self.stack, [], saved)
        cli.docker.assert_any_call('start', self.app, timeout=180)
        cli.docker.assert_any_call('start', 'id-runtipi')
        self.assertFalse((cli.STATE / 'resume.json').exists())

    def test_shutdown_protects_the_whole_app_and_resumes_only_stopped_apps(self):
        cli.POLICY.write_text(json.dumps({'keepRunning': ['adguard:local']}))
        cli.docker.return_value = '\n'.join([
            'a' * 64 + ' adguard:local adguard_local running',
            'b' * 64 + ' adguard:local adguard_local running',
            'c' * 64 + ' app:other app_other exited',
            self.app + ' adguard:other adguard_other running',
        ])
        cli.stop(True, self.stack, self.units, {})
        saved = json.loads((cli.STATE / 'resume.json').read_text())
        self.assertEqual(saved['apps'], [self.app])
        self.assertIn(mock.call([self.app]), cli.stop_containers.call_args_list)
        cli.docker.reset_mock()
        cli.start(self.stack, [], saved)
        self.assertIn(mock.call('start', self.app, timeout=180), cli.docker.call_args_list)
        self.assertNotIn('a' * 64, str(cli.docker.call_args_list))

    def test_settings_filter_and_save_whole_managed_apps(self):
        service = module('orbis-host-service')
        host = object.__new__(service.HostService)
        host.root = host.state_dir = self.directory
        host.context = 'default'
        host.lock = threading.Lock()
        cli.docker.return_value = '\n'.join([
            'a' * 64 + ' adguard:local adguard_local running',
            'b' * 64 + ' adguard:local adguard_local exited',
            'c' * 64 + ' other:local unrelated running'])
        with mock.patch.object(service.HOST, 'host_lock', return_value=contextlib.nullcontext()), \
                mock.patch.object(service, 'load_script', return_value=cli):
            self.assertEqual(host.recovery_settings({}), {
                'apps': [{'urn': 'adguard:local', 'running': True}], 'keepRunning': [], 'stopDocker': []})
            with self.assertRaises(ValueError):
                host.recovery_settings({'keepRunning': ['other:local']})
            host.recovery_settings({'keepRunning': ['adguard:local']})
            self.assertEqual(host.recovery_settings({})['keepRunning'], ['adguard:local'])
            policy = self.directory / 'sentinel-shutdown.json'
            self.assertEqual(policy.stat().st_mode & 0o777, 0o600)
            with mock.patch.object(cli, 'POLICY', policy):
                self.assertEqual(cli.managed_apps(['a' * 64]), [])
                host.recovery_settings({'keepRunning': []})
                self.assertEqual(cli.managed_apps(), ['a' * 64])

    def test_independent_apps_require_opt_in_and_resume_only_running_members(self):
        key, web, db, other = [c * 64 for c in 'abcd']
        service = module('orbis-host-service')
        host = object.__new__(service.HostService)
        host.root = host.state_dir = self.directory
        host.context = 'default'
        host.lock = threading.Lock()
        states = {web: 'running', db: 'exited', other: 'running'}

        def docker(*args, **kwargs):
            if '--filter' in args:
                return ''
            if args[0] == 'ps':
                return '\n'.join(states)
            if args[0] == 'container':
                return '\n'.join(json.dumps([i, '/photos', state, False, 'photos:v1', {}])
                                 for i, state in states.items() if i in args)
            return ''

        cli.docker.side_effect = docker
        with mock.patch.object(service.HOST, 'host_lock', return_value=contextlib.nullcontext()), \
                mock.patch.object(service, 'load_script', return_value=cli):
            self.assertEqual(cli.independent_shutdown([]), [])
            choice = {'powerKey': key, 'ids': [web, db], 'name': 'photos'}
            self.assertEqual(host.recovery_settings({'docker': choice})['stopDocker'], [{'powerKey': key, 'name': 'photos'}])
            host.recovery_settings({'keepRunning': []})
            cli.stop(False, self.stack, self.units, {})
            cli.stop_containers.assert_called_once_with(['id-runtipi'])
            cli.stop(True, self.stack, self.units, {})
            saved = json.loads((cli.STATE / 'resume.json').read_text())
            self.assertEqual(saved['docker'], [web])
            cli.stop_containers.assert_any_call([web])
            states[web] = 'exited'
            self.assertEqual(cli.independent_shutdown([web]), [web])
            cli.start(self.stack, [], saved)
            cli.docker.assert_any_call('start', web, timeout=180)
            del states[web]
            states[db] = 'running'
            self.assertEqual(cli.independent_shutdown([]), [])
            self.assertEqual(host.recovery_settings({'docker': {'powerKey': key}})['stopDocker'], [])
            self.assertEqual(cli.independent_shutdown([web]), [])

    def test_docker_policy_rejects_names_protected_targets_and_auto_remove(self):
        key = 'a' * 64
        for ids in [['runtipi'], ['--all'], [key, key], []]:
            with self.assertRaises(ValueError):
                cli.validate_docker_policy({key: {'ids': ids, 'name': 'photos'}})
        for name, automatic, labels in [('/runtipi', False, {}), ('/dns', True, {}),
                                        ('/dns', False, {'runtipi.managed': 'true'}),
                                        ('/dns', False, {'io.orbis.role': 'controller'})]:
            cli.docker.side_effect = [key, json.dumps([key, name, 'running', automatic, 'test', labels])]
            self.assertEqual(cli.independent_states([key], 'default'), {})

    def test_invalid_exceptions_abort_before_stopping_anything(self):
        for value in (False, ['bad'], ['one:local'] * 2):
            cli.POLICY.write_text(json.dumps({'keepRunning': value}))
            with self.assertRaises(ValueError):
                cli.stop(True, self.stack, self.units, {})
        cli.stop_containers.assert_not_called()

    def test_partial_start_preserves_checkpoint(self):
        checkpoint = cli.STATE / 'resume.json'
        checkpoint.write_text('{}')
        cli.wait_ready.side_effect = RuntimeError('offline')
        with self.assertRaises(RuntimeError):
            cli.start(self.stack, self.units, {})
        self.assertTrue(checkpoint.exists())

    def test_shutdown_supersedes_interrupted_update_without_waking_or_replaying_it(self):
        cli.host_info.side_effect = RuntimeError('Host unavailable')
        cli.docker.return_value = ''
        self.stack[cli.CORE] = ('candidate', 'created')
        cli.stop(True, self.stack, self.units, {})
        cli.host_info.assert_not_called()
        cli.stop_containers.assert_any_call([self.stack[n][0] for n in (cli.PROXY, cli.QUEUE, cli.DB)])
        cli.run.assert_called_with('systemctl', 'stop', *self.units, timeout=180)
        self.assertTrue((cli.STATE / 'resume.json').exists())

    def test_shutdown_stops_only_owned_workers_and_rechecks_container_ids(self):
        unit = 'orbis-upgrade-reconcile-12345678-1234-4234-8234-123456789abc.service'
        responses = iter([unit + ' loaded active running\norbis-upgrade-site.service loaded active running'])
        cli.run.side_effect = lambda *args, **kwargs: next(responses, '')
        cli.docker.return_value = ''
        with mock.patch.object(cli, 'inventory', return_value={**self.stack, cli.CORE: ('replacement', 'running')}):
            cli.stop(True, self.stack, self.units, {})
        cli.run.assert_any_call('systemctl', 'stop', unit, timeout=180)
        cli.stop_containers.assert_any_call(['replacement'])
        self.assertNotIn('orbis-upgrade-site.service', str(cli.run.call_args_list))

    def test_shutdown_during_controller_rename(self):
        cli.docker.return_value = ''
        del self.stack[cli.CORE]
        cli.stop(True, self.stack, self.units, {})
        cli.stop_containers.assert_any_call([self.stack[n][0] for n in (cli.PROXY, cli.QUEUE, cli.DB)])

    def test_interrupt_stops_only_the_selected_job(self):
        job = '12345678-1234-4234-8234-123456789abc'
        unit = 'orbis-upgrade-' + job + '.service'
        other = unit.replace('1234', '5678')
        cli.run.side_effect = [unit + ' loaded active running\n' + other, '', other, other]
        self.assertTrue(cli.stop_update_workers(job))
        cli.run.assert_any_call('systemctl', 'stop', unit, timeout=180)
        self.assertFalse(cli.stop_update_workers('other'))
        cli.run.side_effect = [unit, '', unit]
        with self.assertRaisesRegex(RuntimeError, 'still running'):
            cli.stop_update_workers(job)

    def test_restart_still_checks_maintenance(self):
        cli.host_info.return_value = {'job': {'state': 'interrupted'}}
        with self.assertRaises(RuntimeError):
            cli.stop(False, self.stack, self.units, {})
        cli.stop_containers.assert_not_called()

    def test_release_label(self):
        self.assertEqual(cli.release_label('v0.9.14-rc.2'), '0.9.14 GC.2')

    def test_unrelated_units_are_not_stopped(self):
        cli.run.return_value = 'orbis-host.service loaded active running\norbis-other.service active\ndocker.service'
        self.assertEqual(cli.active_units(), [cli.HOST])

    def test_recovery_commands_use_only_the_installed_host_with_fixed_arguments(self):
        with (mock.patch.object(cli.os, 'geteuid', return_value=0),
              mock.patch.object(cli, 'setting', side_effect=['/fixture', 'default'] * 2),
              mock.patch.object(cli.subprocess, 'call', return_value=0) as call,
              mock.patch.dict(cli.os.environ), mock.patch.object(cli.os, 'umask')):
            service = ['/usr/bin/python3', '-I', '-B', '/opt/orbis/host-service/orbis-host-service.py']
            with mock.patch.object(cli, 'setting', side_effect=AssertionError('Recovery must not depend on the dashboard configuration')):
                self.assertEqual(cli.main(['recovery']), 0)
            call.assert_called_once_with([*service, '--sentinel'])
            self.assertEqual(cli.main(['recovery', 'enroll']), 0)
            call.assert_called_with([*service, '--sentinel-enroll', '/fixture', 'default'])
            with self.assertRaises(ValueError):
                cli.main(['recovery', 'enroll', '--force'])
            self.assertEqual(call.call_count, 2)
            cli.docker.assert_not_called()

    def test_startup_motion_requires_a_full_shutdown_and_stopped_dashboard(self):
        saved = {'units': self.units, 'apps': []}
        stage = mock.Mock()
        with mock.patch.object(cli, 'startup_display', return_value=contextlib.nullcontext(stage)) as display:
            cli.start(self.stack, self.units, saved)
            self.stack[cli.CORE] = ('id-dashboard', 'exited')
            cli.start(self.stack, self.units, {})
            cli.start(self.stack, self.units, saved, animate=False)
            display.assert_not_called()
            cli.start(self.stack, self.units, saved)
            display.assert_called_once_with()
            self.assertEqual(stage.call_args_list, [
                mock.call('Starting Orbis services'),
                mock.call('Connecting to the dashboard'),
            ])

    def test_app_help_is_local_and_uses_host_commands(self):
        for suffix in ([], ['help'], ['-h'], ['--help']):
            with mock.patch.object(cli.sys, 'stdout', new_callable=io.StringIO) as output:
                self.assertEqual(cli.main(['app', *suffix]), 0)
            for action in ('start', 'stop', 'restart', 'backup', 'update'):
                self.assertIn(f'orbis app {action} ID', output.getvalue())
            self.assertNotIn('orbis-cli', output.getvalue())
        cli.docker.assert_not_called()

    def test_spiral_rotates_in_place_without_moving_the_stage_label(self):
        label = 'Resuming selected Docker apps'
        frames = [cli.startup_frame(tick, label, False) for tick in range(400)]
        self.assertGreater(len({tuple(rows) for rows in frames}), 90)
        for rows in frames:
            self.assertEqual(len(rows), 7)
            self.assertEqual(rows[3][28:], label)
            self.assertTrue(all(len(row) < 60 and row.isprintable() for row in rows))
        self.assertIn('\033[36m', ''.join(cli.startup_frame(0, label, True)))

    def test_startup_output_is_plain_outside_an_interactive_terminal(self):
        with (mock.patch.object(cli.sys, 'stdout', new_callable=io.StringIO) as output,
              mock.patch.object(cli.threading, 'Thread') as worker):
            with cli.startup_display() as progress:
                progress('Starting Orbis services')
            cli.ready()
            worker.assert_not_called()
            self.assertEqual(output.getvalue(), 'Starting Orbis services\nOrbis is ready  http://localhost\n')

    def test_startup_renderer_cleans_up_on_interruption_and_respects_small_windows(self):
        output = io.StringIO()
        terminal = mock.Mock(encoding='utf-8', write=output.write)
        with (mock.patch.object(cli.sys, 'stdout', terminal),
              mock.patch.object(cli, 'interactive', return_value=True),
              mock.patch.object(cli.shutil, 'get_terminal_size') as size):
            size.return_value = cli.os.terminal_size((46, 20))
            with cli.startup_display() as progress:
                progress('Starting Orbis services')
            self.assertEqual(output.getvalue(), 'Starting Orbis services\n')
            size.return_value = cli.os.terminal_size((80, 24))
            with self.assertRaises(KeyboardInterrupt), cli.startup_display():
                raise KeyboardInterrupt
        self.assertEqual(output.getvalue().count('\033[2K'), 7)
        self.assertNotIn('Orbis is ready', output.getvalue())

    def test_desktop_open_is_optional_and_runs_without_sudo(self):
        with (mock.patch.object(cli.subprocess, 'call', return_value=0) as start,
              mock.patch.object(cli.subprocess, 'run') as browser,
              mock.patch('builtins.input', side_effect=['q', '']) as prompt):
            cli.run.return_value = 'http://192.0.2.3'
            self.assertEqual(cli.local_start(), 0)
            browser.assert_not_called()
            self.assertEqual(cli.local_start(), 0)
            browser.assert_called_once_with(['/usr/bin/xdg-open', 'http://192.0.2.3'], check=True)
            start.return_value = 1
            self.assertEqual(cli.local_start(), 1)
            self.assertEqual(prompt.call_count, 2)

    def test_forwarded_display_in_ssh_does_not_prompt_or_start_a_browser(self):
        with (mock.patch.object(cli.os, 'geteuid', return_value=1000),
              mock.patch.dict(cli.os.environ, {'DISPLAY': ':10', 'SSH_CONNECTION': 'local remote'}),
              mock.patch.object(cli, 'interactive', return_value=True),
              mock.patch.object(cli.sys.stdin, 'isatty', return_value=True),
              mock.patch.object(cli, 'local_start') as local,
              mock.patch.object(cli.os, 'execv', side_effect=SystemExit)):
            with self.assertRaises(SystemExit):
                cli.main([])
            local.assert_not_called()

    def test_release_label_resolves_symlinked_sbin_command(self):
        bin_dir = self.directory / 'bin'
        bin_dir.mkdir()
        cmd = bin_dir / 'orbis'
        cmd.write_text('#!/usr/bin/python3 -IB\n')
        sbin_dir = self.directory / 'sbin'
        sbin_dir.symlink_to(bin_dir, target_is_directory=True)
        with (mock.patch.object(cli, 'COMMAND', cmd),
              mock.patch.object(cli, '__file__', str(sbin_dir / 'orbis')),
              mock.patch.object(cli.runpy, 'run_path', return_value={
                  'parse_version': lambda tag: {'tag': tag},
                  'display_version': lambda parsed: '0.9.15 beta 1',
              }) as run_path):
            self.assertEqual(cli.release_label('v0.9.15-beta.1'), '0.9.15 beta 1')
        run_path.assert_called_once_with('/opt/orbis/host-service/orbis-release-policy.py')

    def test_running_stack_is_not_restarted(self):
        cli.start(self.stack, self.units, {})
        cli.docker.assert_not_called()
        cli.run.assert_not_called()
        cli.wait_ready.assert_called_with('id-runtipi')
