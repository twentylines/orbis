"""Exercise the command against an isolated stack and temporary install paths."""
import importlib.util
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
        for name, value in (
                ('STATE', self.directory), ('run', mock.Mock()), ('address', mock.Mock(return_value='http://localhost')),
                ('docker', mock.Mock()), ('host_info', mock.Mock(return_value={'state': 'idle', 'job': None})),
                ('wait_ready', mock.Mock()), ('stop_containers', mock.Mock())):
            patch = mock.patch.object(cli, name, value)
            patch.start()
            self.addCleanup(patch.stop)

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
        dest.write_text('other command')
        with self.assertRaises(ValueError):
            setup._publish_cli(source, dest)
        self.assertEqual(dest.read_text(), 'other command')
        dest.unlink()
        dest.symlink_to(self.directory / 'missing')
        with self.assertRaises(ValueError):
            setup._publish_cli(source, dest)
        self.assertTrue(dest.is_symlink())

    def test_suspend_then_shutdown_restores_only_managed_running_apps(self):
        cli.stop(False, self.stack, self.units, {})
        cli.stop_containers.assert_called_once_with(['id-runtipi'])
        cli.run.assert_not_called()
        self.stack[cli.CORE] = ('id-runtipi', 'exited')
        cli.docker.return_value = f'{self.app} first:local first_local\n{"a"*64} other:local unrelated'
        cli.stop(True, self.stack, self.units, {})
        saved = json.loads((cli.STATE / 'resume.json').read_text())
        self.assertEqual(saved, {'units': sorted(self.units), 'apps': [self.app]})
        cli.run.assert_called_once_with('systemctl', 'stop', *self.units, timeout=180)
        cli.docker.reset_mock()
        cli.start(self.stack, [], saved)
        cli.docker.assert_any_call('start', self.app, timeout=180)
        cli.docker.assert_any_call('start', 'id-runtipi')
        self.assertFalse((cli.STATE / 'resume.json').exists())

    def test_partial_start_preserves_checkpoint(self):
        checkpoint = cli.STATE / 'resume.json'
        checkpoint.write_text('{}')
        cli.wait_ready.side_effect = RuntimeError('offline')
        with self.assertRaises(RuntimeError):
            cli.start(self.stack, self.units, {})
        self.assertTrue(checkpoint.exists())

    def test_active_job_or_maintenance_blocks_shutdown(self):
        for info in ({'job': {'state': 'running'}}, {'state': 'restoring'}):
            cli.host_info.return_value = info
            with self.assertRaises(RuntimeError):
                cli.stop(True, self.stack, self.units, {})
            cli.stop_containers.assert_not_called()
            cli.run.assert_not_called()

    def test_unrelated_units_are_not_stopped(self):
        cli.run.return_value = 'orbis-host.service loaded active running\norbis-other.service active\ndocker.service'
        self.assertEqual(cli.active_units(), [cli.HOST])

    def test_recovery_commands_use_only_the_installed_host_with_fixed_arguments(self):
        with (mock.patch.object(cli.os, 'geteuid', return_value=0),
              mock.patch.object(cli, 'setting', side_effect=['/fixture', 'default'] * 2),
              mock.patch.object(cli.subprocess, 'call', return_value=0) as call,
              mock.patch.dict(cli.os.environ), mock.patch.object(cli.os, 'umask')):
            service = ['/usr/bin/python3', '-I', '-B', '/opt/orbis/host-service/orbis-host-service.py']
            self.assertEqual(cli.main(['recovery']), 0)
            call.assert_called_once_with([*service, '--sentinel'])
            self.assertEqual(cli.main(['recovery', 'enroll']), 0)
            call.assert_called_with([*service, '--sentinel-enroll', '/fixture', 'default'])
            with self.assertRaises(ValueError):
                cli.main(['recovery', 'enroll', '--force'])
            self.assertEqual(call.call_count, 2)
            cli.docker.assert_not_called()

    def test_running_stack_is_not_restarted(self):
        cli.start(self.stack, self.units, {})
        cli.docker.assert_not_called()
        cli.run.assert_not_called()
        cli.wait_ready.assert_called_with('id-runtipi')
