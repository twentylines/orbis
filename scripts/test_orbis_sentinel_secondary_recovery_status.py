import importlib.util
import json
import os
from contextlib import nullcontext
from email.message import Message
from pathlib import Path
import subprocess
import sys
import tempfile
from types import SimpleNamespace
import unittest
from unittest import mock

from test_orbis_host_service import SERVICE


SPEC = importlib.util.spec_from_file_location('secondary_sentinel_install', Path(__file__).with_name('orbis-sentinel-install.py'))
INSTALL = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(INSTALL)
URL = 'https://recovery.example.ts.net:9443/sentinel/recovery/'
AVAILABLE = {'state': 'available-on-tailnet', 'url': URL}
UNAVAILABLE = {'state': 'check-recovery-setup', 'url': None}
ROUTE = '/v1/sentinel/tailscale-recovery-status'


class SecondaryRecoveryStatusTests(unittest.TestCase):
    def test_selection_absence_skips_launcher_and_untrusted_selection_refuses(self):
        with tempfile.TemporaryDirectory() as area:
            root = Path(area).resolve()
            selection = root / 'recovery-secondary-https' / 'launch-authorizations' / 'selected.json'
            with (mock.patch.object(INSTALL, 'OWNER', os.getuid()),
                  mock.patch.object(INSTALL, 'INSTALLED_STATE', root),
                  mock.patch.object(INSTALL, '_installed_review_launcher') as launcher):
                self.assertEqual(INSTALL.read_secondary_recovery_status(), {'state': 'local-only', 'url': None})
                selection.parent.mkdir(parents=True, mode=0o700)
                target = selection.with_suffix('.foreign')
                target.write_bytes(b'fixture')
                target.chmod(0o600)
                selection.symlink_to(target)
                self.assertEqual(INSTALL.read_secondary_recovery_status(), UNAVAILABLE)
                launcher.assert_not_called()

    def test_uses_only_pinned_physical_launcher_and_sanitizes_failures(self):
        launcher = Path('/opt/orbis-sentinel/releases/0.1.0-dev.99/bin/orbis-sentinel')
        interpreter = Path(sys.executable).resolve()
        identity = INSTALL._seal(interpreter.lstat())
        with (mock.patch.object(INSTALL, '_secondary_selection_present', return_value=True),
              mock.patch.object(INSTALL, '_installed_review_launcher', side_effect=lambda: nullcontext(launcher)),
              mock.patch.object(INSTALL, '_recovery_command_available', return_value=True) as supported,
              mock.patch.object(INSTALL, '_python', return_value=(interpreter, identity)),
              mock.patch.object(INSTALL, '_secondary_recovery_status_output', return_value=json.dumps(AVAILABLE).encode()) as output):
            self.assertEqual(INSTALL.read_secondary_recovery_status(), AVAILABLE)
            output.assert_called_once_with(interpreter, launcher)
            supported.assert_called_once_with(launcher, INSTALL.SECONDARY_RECOVERY_STATUS_COMMAND)
            output.reset_mock()
            supported.return_value = False
            self.assertEqual(INSTALL.read_secondary_recovery_status(), UNAVAILABLE)
            output.assert_not_called()
            supported.return_value = True
            output.side_effect = subprocess.TimeoutExpired('private diagnostic', 6)
            self.assertEqual(INSTALL.read_secondary_recovery_status(), UNAVAILABLE)

    def test_status_accepts_exact_known_states_and_canonical_portal(self):
        for state in INSTALL.SECONDARY_RECOVERY_STATES:
            status = {'state': state, 'url': None}
            self.assertEqual(INSTALL._parse_secondary_recovery_status(json.dumps(status).encode()), status)
        self.assertEqual(INSTALL._parse_secondary_recovery_status(json.dumps(AVAILABLE).encode()), AVAILABLE)
        for url in (
            URL + '\n', URL + '?key=private', URL + '#session', URL.replace('9443', '443'),
            URL.replace('9443', '0'), URL.replace('9443', '09443'), URL.replace('9443', '65536'),
            URL.replace('https', 'HTTPS'), URL.replace('recovery.', 'recovery.sub.'), URL.replace('recovery.', ''),
            URL.replace('example.ts.net', 'example.ts.net.attacker.test'), URL.replace('https://', 'https://user@'),
            URL.replace('/sentinel/recovery/', '/sentinel/%72ecovery/'), URL.replace('recovery.', 'Recovery.'),
        ):
            with self.subTest(url=url), self.assertRaises(ValueError):
                INSTALL._parse_secondary_recovery_status(json.dumps({**AVAILABLE, 'url': url}).encode())
        for status in ({**AVAILABLE, 'token': 'private token'}, {'state': 'unknown', 'url': None},
                       {'state': 'local-only', 'url': URL}, {'state': 'available-on-tailnet', 'url': None}):
            with self.subTest(status=status), self.assertRaises(ValueError):
                INSTALL._parse_secondary_recovery_status(json.dumps(status).encode())
        with self.assertRaises(ValueError):
            INSTALL._parse_secondary_recovery_status(b'{"state":"disconnected","state":"local-only","url":null}')

    def test_process_output_is_bounded_and_only_the_fixed_flag_is_executed(self):
        popen = subprocess.Popen
        interpreter = Path(sys.executable)
        launcher = Path('/opt/orbis-sentinel/releases/0.1.0-dev.99/bin/orbis-sentinel')
        for program in ("print('{}')", "print('x' * 65536)", "import sys; sys.exit(2)", "import time; time.sleep(30)"):
            with self.subTest(program=program):
                def fixture(args, **kwargs):
                    self.assertEqual(args, [str(interpreter), '-I', '-B', str(launcher), INSTALL.SECONDARY_RECOVERY_STATUS_COMMAND])
                    self.assertEqual(kwargs['env'], {'PATH': '/usr/bin:/bin', 'LANG': 'C', 'HOME': '/'})
                    self.assertEqual(kwargs['stderr'], subprocess.DEVNULL)
                    self.assertTrue(kwargs['start_new_session'])
                    return popen([str(interpreter), '-I', '-B', '-c', program], **kwargs)

                with mock.patch.object(INSTALL.subprocess, 'Popen', side_effect=fixture):
                    if program == "print('{}')":
                        self.assertEqual(INSTALL._secondary_recovery_status_output(interpreter, launcher), b'{}\n')
                    else:
                        guard = mock.patch.object(INSTALL.select, 'select', return_value=([], [], []))
                        with (guard if 'sleep' in program else nullcontext()), self.assertRaises(ValueError):
                            INSTALL._secondary_recovery_status_output(interpreter, launcher)

    def test_host_only_reads_the_exact_route_from_the_trusted_peer_without_a_body(self):
        for method, uri, trusted, headers, code in (
            ('GET', ROUTE, False, (), 403),
            ('GET', ROUTE, True, (('Content-Length', '1'),), 400),
            ('GET', ROUTE, True, (('Transfer-Encoding', 'chunked'),), 400),
            ('GET', ROUTE + '?target=elsewhere', True, (), 404),
            ('POST', ROUTE, True, (), 404),
            ('GET', ROUTE, True, (), 200),
        ):
            with self.subTest(method=method, uri=uri, trusted=trusted, headers=headers):
                handler = object.__new__(SERVICE.Handler)
                handler.server = SimpleNamespace(service=SimpleNamespace(credentials_only=False))
                handler.path = uri
                handler.headers = Message()
                handler.connection = mock.Mock()
                handler.send_json = mock.Mock()
                for name, value in headers:
                    handler.headers[name] = value
                with (mock.patch.object(SERVICE, 'trusted_capture_peer', return_value=trusted),
                      mock.patch.object(SERVICE, '_sentinel_installer') as load):
                    load.return_value.read_secondary_recovery_status.return_value = AVAILABLE
                    getattr(handler, 'do_' + method)()
                    self.assertEqual(handler.send_json.call_args.args[0], code)
                    if code == 200:
                        self.assertEqual(handler.send_json.call_args.args[1], AVAILABLE)
                        load.return_value.read_secondary_recovery_status.assert_called_once_with()
                    else:
                        load.assert_not_called()
