from base64 import b64encode
from contextlib import nullcontext, redirect_stdout
import hashlib
import importlib.util
from io import BytesIO, StringIO
import json
import os
from pathlib import Path
import subprocess
import tempfile
import unittest
from unittest.mock import Mock, call, patch
from urllib.error import HTTPError
from urllib.request import Request
from zipfile import ZipFile


spec = importlib.util.spec_from_file_location("gate", Path(__file__).resolve().parents[1] / ".github/scripts/orbis-ota-release-gate.py")
gate = importlib.util.module_from_spec(spec)
spec.loader.exec_module(gate)
runtime_spec = importlib.util.spec_from_file_location(
    "runtime", Path(__file__).resolve().parents[1] / "packages/backend/scripts/orbis-official-upgrade-runtime.py",
)
runtime = importlib.util.module_from_spec(runtime_spec)
runtime_spec.loader.exec_module(runtime)
SOURCE = "1" * 40
ENV = {"GITHUB_SHA": SOURCE, "DRAFT_BRIDGE_TAG": "v0.9.2-beta.20", "DRAFT_TARGET_TAG": "v0.9.2-beta.21",
       "DRAFT_BRIDGE_RUN": "20", "DRAFT_TARGET_RUN": "21"}
CASES = gate.REQUIRED_CASES
RUNS = {case: index for index, case in enumerate(sorted(CASES), 101)}


class DashboardTransportTests(unittest.TestCase):
    def test_failed_download_remains_failed_and_diagnostics_never_include_raw_logs(self):
        digest = 'sha256:' + 'b' * 64
        lines = 'connection reset https://private.example/token'
        result = {'passed': False, 'phase': 'in-app-update-apply', 'error': 'ota-download-not-verified'}
        with patch.object(runtime, 'target_pin', return_value=('tag', SOURCE, digest)), patch.object(
                runtime, 'run', side_effect=[json.dumps([runtime.IMAGE + '@' + digest]), lines]) as probe:
            runtime.failure_readback({}, result)
        self.assertEqual(result, {'passed': False, 'phase': 'in-app-update-apply', 'error': 'ota-download-not-verified',
                                  'downloadDigestPresent': True, 'recentDockerSignals': ['network']})
        self.assertIn('inspect', probe.call_args_list[0].args[0])
        with patch.object(runtime, 'run', side_effect=runtime.Refused('private')):
            self.assertEqual(runtime.download_readback(digest), {'downloadDigestPresent': None})

    def test_draft_probe_only_repeats_the_exact_image_read_and_cannot_pass_the_gate(self):
        target = ('tag', SOURCE, 'sha256:' + 'd' * 64)
        result = {'passed': False, 'phase': 'in-app-update-apply', 'error': 'ota-download-not-verified'}
        with patch.object(runtime, 'target_pin', return_value=target), patch.object(
                runtime, 'download_readback', return_value={}), patch.object(runtime, 'load') as load:
            runtime.failure_readback({'DRAFT_UPGRADE_CASE': 'same-runtime-updates'}, result)
            load.return_value.pull_verified_image.assert_called_once_with(
                'default', dict(image=runtime.IMAGE, digest=target[2], tag='tag'), runtime.ROOT, unittest.mock.ANY)
            self.assertEqual(result['downloadProbe'], 'verified-on-second-read')
            self.assertFalse(result['passed'])
            self.assertEqual(result['error'], 'ota-download-not-verified')
            load.return_value.pull_verified_image.side_effect = ValueError('secret')
            self.assertEqual(runtime.probe_failed_download(target), 'unavailable')

    def test_stock_link_readback_preserves_browser_and_cli_authentication(self):
        stock = runtime.load('orbis-official-stock-adoption', Path(runtime.__file__).parent)
        authorization = 'OrbisSession 550e8400-e29b-41d4-a716-446655440000.' + 'a' * 43
        cookie = 'runtipi-sid=legacy-fixture'
        for arguments, expected in (({'cookie': cookie}, {'Cookie': cookie}),
                                    ({'cookie': authorization}, {'Authorization': authorization}),
                                    ({'token': 'fixture-cli'}, {'Authorization': 'Bearer fixture-cli'})):
            with self.subTest(header=next(iter(expected))), patch.object(stock, 'HTTPConnection') as connection:
                http = connection.return_value
                reply = http.getresponse.return_value
                reply.status = 200
                reply.read.return_value = b'{"links":[]}'
                self.assertEqual(stock.link_access(runtime, **arguments), (200, {'links': []}))
                headers = http.request.call_args.kwargs['headers']
                self.assertEqual({key: value for key, value in headers.items() if key in ('Cookie', 'Authorization')}, expected)

    def test_archive_download_and_upload_use_the_current_dashboard_session(self):
        restore = runtime.load('orbis-official-app-data-restore', Path(runtime.__file__).parent)
        authorization = 'OrbisSession 550e8400-e29b-41d4-a716-446655440000.' + 'a' * 43
        cookie = 'runtipi-sid=legacy-fixture'
        for credential, header in ((cookie, 'Cookie'), (authorization, 'Authorization')):
            for method, code, body in (('GET', 200, b'\x1f\x8bfixture'), ('POST', 201, b'{"success":true}')):
                with self.subTest(method=method, header=header), patch.object(restore, 'HTTPConnection') as connection:
                    http = connection.return_value
                    reply = http.getresponse.return_value
                    reply.status = code
                    reply.read.return_value = body
                    reply.getheader.return_value = 'application/gzip'
                    restore.transfer(runtime, method, '/fixture/archive', credential)
                    headers = http.request.call_args.kwargs['headers']
                    self.assertEqual({key: value for key, value in headers.items() if key in ('Cookie', 'Authorization')},
                                     {header: credential})

    def test_reads_older_cookie_and_current_header_without_sending_either_to_issuers(self):
        authorization = 'OrbisSession 550e8400-e29b-41d4-a716-446655440000.' + 'a' * 43
        legacy = 'runtipi-sid=legacy-fixture'
        for headers, expected, header in (
                ([('Set-Cookie', legacy + '; Path=/; HttpOnly')], legacy, 'Cookie'),
                ([('Set-Cookie', 'runtipi-sid=; Path=/'), ('X-Orbis-Session-Authorization', authorization)],
                 authorization, 'Authorization')):
            with self.subTest(header=header), patch.object(runtime, 'HTTPConnection') as connection:
                transport = connection.return_value
                response = transport.getresponse.return_value
                response.status = 201
                response.read.return_value = b'{"success":true}'
                response.getheader.return_value = 'application/json'
                response.getheaders.return_value = headers
                self.assertEqual(runtime.session('login', {'username': 'fixture', 'password': 'fixture-proof'}), expected)
                sent = transport.request.call_args.args[3]
                self.assertEqual(sent['X-Orbis-Session-Transport'], 'authorization-v1')
                self.assertNotIn('Cookie', sent)
                self.assertNotIn('Authorization', sent)
                response.status = 200
                runtime.http('GET', '/api/system/build', cookie=expected)
                self.assertEqual(transport.request.call_args.args[3][header], expected)
                self.assertNotIn('X-Orbis-Session-Transport', transport.request.call_args.args[3])

    def test_rejects_issuers_that_return_two_live_dashboard_credentials(self):
        authorization = 'OrbisSession 550e8400-e29b-41d4-a716-446655440000.' + 'a' * 43
        with patch.object(runtime, 'HTTPConnection') as connection:
            response = connection.return_value.getresponse.return_value
            response.status = 201
            response.read.return_value = b'{"success":true}'
            response.getheader.return_value = 'application/json'
            response.getheaders.return_value = [('Set-Cookie', 'runtipi-sid=legacy-fixture; Path=/'),
                                                 ('X-Orbis-Session-Authorization', authorization)]
            with self.assertRaisesRegex(runtime.Refused, 'fixture-authentication-refused'):
                runtime.session('login', {'username': 'fixture', 'password': 'fixture-proof'})


class ExecutedLauncherCustodyTests(unittest.TestCase):
    def verify_layout(self, *, reusable, wrong_slot=False, extra_selection=False):
        launcher = runtime.load('orbis-host-upgrade-launcher')
        pin = ('v0.9.15-beta.1', SOURCE, 'sha256:' + 'b' * 64)
        identity = {'tag': pin[0], 'commit': pin[1], 'manifestSha256': 'a' * 64}
        published = ('EXPECTED_RELEASE = ' + repr(identity) + '\n').encode()
        manifest = launcher.canonical(dict(zip(('tag', 'commit', 'digest'), pin, strict=True)))
        body = launcher.canonical({
            'schema': 'orbis.installer-source-selection.v1', 'mode': 'release', 'channel': 'nightly',
            'installer': identity,
            'proofs': {
                name: {'bytes': len(payload), 'sha256': launcher.sha(payload)}
                for name, payload in (('installer-source-launcher.py', published), ('release-manifest.json', manifest))
            },
        })
        digest = launcher.sha(body)
        with tempfile.TemporaryDirectory() as directory, patch.object(launcher, 'OWNER', os.geteuid()):
            root = Path(directory).resolve()
            custody = root / 'source' / 'custody'
            custody.mkdir(mode=0o700, parents=True)
            slot = custody / (('release-' + ('c' * 64 if wrong_slot else digest)) if reusable else pin[0] + '-abcdefgh')
            slot.mkdir(mode=0o700)
            extracted = slot
            if reusable:
                extracted = slot / 'selection'
                extracted.mkdir(mode=0o700)
            if extra_selection:
                (slot / 'another-selection').mkdir(mode=0o700)
            official = root / 'install-orbis.py'
            execution = launcher.canonical({
                'schema': 'orbis.installer-source-execution.v1', 'selectionSha256': digest,
                'launcherSha256': launcher.sha(published), 'channel': 'nightly',
            })
            for path, data in ((official, published), (extracted / 'installer-source-launcher.py', published),
                               (extracted / 'installer-source-selection.json', body),
                               (extracted / 'installer-source-execution.json', execution),
                               (extracted / 'release-manifest.json', manifest)):
                path.write_bytes(data)
                path.chmod(0o600)
            with patch.object(runtime, 'WORK', root), patch.object(runtime, 'load', return_value=launcher):
                if wrong_slot or extra_selection:
                    expected = 'launcher-selection-slot-refused' if wrong_slot else 'launcher-selection-not-unique'
                    with self.assertRaisesRegex(runtime.Refused, expected):
                        runtime.executed_launcher((official, None, {}), 'source', pin)
                else:
                    self.assertEqual(runtime.executed_launcher((official, None, {}), 'source', pin), (extracted, digest))

    def test_verified_legacy_and_reusable_custody(self):
        for reusable in (False, True):
            with self.subTest(reusable=reusable):
                self.verify_layout(reusable=reusable)

    def test_reusable_selection_refuses_a_wrong_receipt_hash_or_second_selection(self):
        self.verify_layout(reusable=True, wrong_slot=True)
        self.verify_layout(reusable=True, extra_selection=True)


class LocalRecoveryReadbackTests(unittest.TestCase):
    def test_ota_requires_an_unprepared_predecessor(self):
        recovery = runtime.load('orbis-official-local-recovery', Path(runtime.__file__).parent)
        with tempfile.TemporaryDirectory() as folder:
            directory = Path(folder)
            product = Mock(ORIGIN_EDGE_ROOT=directory, RECOVERY_CONFIG=directory / 'config.json')
            fixture = Mock(require=runtime.require)
            fixture.load.return_value = product
            recovery.require_unprepared_predecessor(fixture)
            for marker in (directory / 'active', product.RECOVERY_CONFIG):
                with self.subTest(marker=marker.name):
                    marker.symlink_to(directory / 'missing')
                    with self.assertRaisesRegex(runtime.Refused, 'predecessor-already-configured'):
                        recovery.require_unprepared_predecessor(fixture)
                    marker.unlink()

    def test_ota_local_recovery_waits_for_the_exact_route_and_verifies_live_tls_and_core(self):
        recovery = runtime.load('orbis-official-local-recovery', Path(runtime.__file__).parent)
        origin = 'https://localhost:9443'
        pending = {'state': 'missing', 'portalUrl': None, 'unitState': None}
        prepared = recovery.PREPARED_ACCESS
        for access, elapsed, ca_origin, job_id, failure in (
                (prepared, 1, origin, 'target', None),
                (pending, 90, origin, 'target', 'dashboard-transport'),
                ({**prepared, 'portalUrl': 'https://fixture.invalid/'}, 1, origin, 'target', 'dashboard-transport'),
                (prepared, 1, 'https://fixture.invalid', 'target', 'ca-origin'),
                (prepared, 1, origin, 'prior', 'operation-changed')):
            with self.subTest(failure=failure, access=access):
                fixture = Mock(require=runtime.require, Refused=runtime.Refused, HOST=Path('/fixture'))
                fixture.http.side_effect = [({}, []), (pending, []), (access, [])]
                product = fixture.load.return_value
                product.LOCAL_RECOVERY_ORIGIN = origin
                product._active_edge_generation.return_value = 'a' * 64
                fixture.run.return_value = json.dumps({'origin': ca_origin, 'caCertificatePem': 'fixture CA'})
                fixture.check_host.return_value = {'job': {'id': job_id, 'state': 'complete'}}
                diagnosis = {'dashboardState': access['state'], 'check': 'scope'}
                with (patch.object(recovery.time, 'monotonic', side_effect=[100, 100, 100 + elapsed]),
                      patch.object(recovery.time, 'sleep') as sleep,
                      patch.object(recovery, 'post_ota_diagnostics', return_value=diagnosis) as diagnostics,
                      patch.object(recovery, 'local_https_leaf') as leaf):
                    if failure is None:
                        recovery.verify_post_ota(fixture, 'fixture session', 'signed-target', 'target')
                    else:
                        with self.assertRaisesRegex(runtime.Refused, failure) as caught:
                            recovery.verify_post_ota(fixture, 'fixture session', 'signed-target', 'target')
                        if failure == 'dashboard-transport':
                            self.assertEqual(caught.exception.evidence, {'postOtaRecoveryDiagnostics': diagnosis})
                            diagnostics.assert_called_once_with(fixture, access, 'target')
                    sleep.assert_called_once_with(1)
                    if failure in (None, 'operation-changed'):
                        leaf.assert_called_once_with(fixture, 'fixture CA')
                        fixture.check_host.assert_called_once_with('signed-target')
                    else:
                        leaf.assert_not_called()
                    fixture.http.assert_has_calls([
                        call('GET', recovery.RECOVERY_ENDPOINT, expect=(401,)),
                        call('GET', recovery.RECOVERY_ENDPOINT, cookie='fixture session'),
                    ])

    def test_ota_recovery_failure_diagnostics_skip_other_environments_and_hide_values(self):
        recovery = runtime.load('orbis-official-local-recovery', Path(runtime.__file__).parent)
        fixture = Mock(REPO='fixture/orbis')
        with patch.dict(os.environ, {}, clear=True):
            self.assertEqual(recovery.post_ota_diagnostics(fixture, {
                'state': 'private-fixture-value', 'portalUrl': 'https://private.invalid',
            }, 'private-fixture-operation'), {'dashboardState': 'unrecognized', 'check': 'scope'})
        fixture.load.assert_not_called()

    def test_dashboard_recovery_reports_verified_transport_without_premature_enrollment(self):
        recovery = runtime.load('orbis-official-local-recovery', Path(runtime.__file__).parent)
        access = {'state': 'prepared', 'portalUrl': 'https://localhost:9443/sentinel/recovery/', 'unitState': None}
        for signed_response in (access, {**access, 'state': 'missing'}, {**access, 'enrollment': 'activated'}):
            with self.subTest(access=signed_response):
                fixture = Mock(require=runtime.require)
                fixture.session.return_value = 'local-fixture-session'
                fixture.http.side_effect = [({}, []), (signed_response, []), (None, [])]
                result = {}
                if signed_response == access:
                    recovery.verify_dashboard_recovery_access(fixture, 'signed-target', result)
                    self.assertTrue(result['localRecoveryDashboardAccessVerified'])
                else:
                    with self.assertRaisesRegex(runtime.Refused, 'local-recovery-dashboard-transport-state-refused'):
                        recovery.verify_dashboard_recovery_access(fixture, 'signed-target', result)
                    self.assertNotIn('localRecoveryDashboardAccessVerified', result)
                endpoint = '/api/system/sentinel/recovery-access'
                self.assertEqual(fixture.http.call_args_list, [
                    call('GET', endpoint, expect=(401,)),
                    call('GET', endpoint, cookie='local-fixture-session'),
                    call('POST', '/api/auth/logout', cookie='local-fixture-session', expect=(204,)),
                ])
                fixture.build.assert_called_once_with('local-fixture-session', 'signed-target')

    def test_restored_controller_waits_only_while_health_is_starting(self):
        recovery = runtime.load('orbis-official-local-recovery', Path(runtime.__file__).parent)
        for initial, final, elapsed, waits, passed in (
                ('healthy', None, 0, 0, True),
                ('starting', 'healthy', 1, 1, True),
                ('starting', 'unhealthy', 1, 1, False),
                ('starting', None, 60, 0, False),
                ('', None, 0, 0, False)):
            with self.subTest(initial=initial, final=final, elapsed=elapsed):
                fixture = Mock(DOCKER=['docker'], require=runtime.require)
                fixture.run.side_effect = [initial, final]
                result = {}
                with (patch.object(recovery.time, 'monotonic', side_effect=[100, 100 + elapsed]),
                      patch.object(recovery.time, 'sleep') as sleep):
                    if passed:
                        recovery.wait_for_restored_controller(fixture, result)
                    else:
                        with self.assertRaisesRegex(runtime.Refused, 'local-recovery-restored-controller-unhealthy'):
                            recovery.wait_for_restored_controller(fixture, result)
                self.assertEqual(sleep.call_count, waits)
                self.assertEqual(fixture.run.call_count, waits + 1)
                self.assertEqual(result, {'localRecoveryReadback': 'restored-controller',
                                          **({'localRecoveryControllerWasStarting': True} if waits else {})})

    def test_host_return_facts_preserve_strict_recovery_checks(self):
        pin = ('v0.9.14-beta.1', SOURCE, 'sha256:' + 'a' * 64, '4.12.0')
        expected = {'tagMatches', 'digestMatches', 'imageMatches', 'enrolled', 'coreHealthy',
                    'supportsUpdate', 'administration'}
        for field, value, fact in (
                ('currentTag', 'other', 'tagMatches'),
                ('coreHealth', 'starting', 'coreHealthy'),
                ('serviceRole', 'observer', 'administration')):
            with self.subTest(field=field):
                setup = Mock()
                setup.read_socket_status.return_value = {
                    'currentTag': pin[0], 'currentDigest': pin[2], 'imageMatches': True,
                    'enrolled': True, 'coreHealth': 'healthy',
                    'capabilities': ['runtipi-412-update.v1'], 'serviceRole': 'administration',
                    field: value,
                }
                facts = {}
                with (patch.object(runtime, 'run', return_value='321'),
                      patch.object(runtime, 'load', return_value=setup),
                      patch.object(runtime, 'sentinel_pin', return_value={})):
                    with self.assertRaisesRegex(runtime.Refused, 'installed-host-refused'):
                        runtime.check_host(pin, facts=facts)
                setup.read_socket_status.assert_called_once_with(expected_pid=321)
                self.assertEqual(facts, {name: name != fact for name in expected})

    def test_independent_recovery_outage_restores_the_exact_disposable_workloads(self):
        recovery = runtime.load('orbis-official-local-recovery', Path(runtime.__file__).parent)
        generation = 'f' * 64
        members = {'a' * 64: '/runtipi', 'b' * 64: '/runtipi-db', 'c' * 64: '/runtipi-queue',
                   'd' * 64: '/runtipi-reverse-proxy'}
        work = Path('/opt/orbis-official-upgrade-fixture')
        for goal in ('success', 'changed-tls', 'outside-lab'):
            with self.subTest(goal=goal):
                active = {'docker.socket', 'docker.service', 'orbis-host.service', 'orbis-sentinel-recovery-https.socket'}
                effects = []
                fixture = Mock(WORK=work, ROOT=work/'fixture', REPO=runtime.REPO, DOCKER=['docker'],
                               LOCAL_RECOVERY_FRESH=runtime.LOCAL_RECOVERY_FRESH, Refused=runtime.Refused)
                fixture.require.side_effect = runtime.require

                def native(arguments, **_):
                    if arguments[:2] == ['/usr/bin/systemctl', 'is-active']:
                        return 'active' if arguments[2] in active else 'inactive'
                    if arguments[0] == '/usr/bin/systemctl':
                        verb, *units = arguments[1:]
                        effects.append((verb, *units))
                        (active.update if verb == 'start' else active.difference_update)(units)
                        return ''
                    if arguments[:2] == ['docker', 'info']:
                        return 'false'
                    if arguments[:2] == ['docker', 'ps']:
                        return '\n'.join(members) if 'docker.service' in active else ''
                    if arguments[:2] == ['docker', 'inspect']:
                        return members[arguments[-1]] + ' 99999999'
                    self.assertEqual(arguments[-2:], ['--export-recovery-https-ca', generation])
                    return json.dumps({'caCertificatePem': 'owned lab trust'})

                fixture.run.side_effect = native
                environment = {'GITHUB_ACTIONS': 'true', 'RUNNER_ENVIRONMENT': 'github-hosted',
                               'GITHUB_REPOSITORY': runtime.REPO, 'DRAFT_UPGRADE_CASE': runtime.LOCAL_RECOVERY_FRESH}
                if goal == 'outside-lab':
                    environment['GITHUB_REPOSITORY'] = 'other/project'
                result = {}
                with (patch.dict(os.environ, environment, clear=True),
                      patch.object(recovery, 'local_https_leaf', side_effect=['cert', 'other' if goal == 'changed-tls' else 'cert', 'cert'])):
                    if goal == 'success':
                        recovery.verify_independent_transport(fixture, generation, result)
                        self.assertTrue(result['localRecoveryIndependentTransportVerified'])
                    else:
                        with self.assertRaises(runtime.Refused):
                            recovery.verify_independent_transport(fixture, generation, result)
                        self.assertNotIn('localRecoveryIndependentTransportVerified', result)
                self.assertEqual([entry[0] for entry in effects], [] if goal == 'outside-lab' else ['stop', 'start', 'start'])
                self.assertIn('docker.service', active)

    def test_report_copies_only_known_phases_from_the_installation_result(self):
        recovery = runtime.load('orbis-official-local-recovery', Path(runtime.__file__).parent)
        with tempfile.TemporaryDirectory() as directory:
            log = Path(directory) / 'installer.log'
            self.assertEqual(recovery.installer_recovery_status(log), {})
            result = {
                'result': 'orbis-installed',
                'recovery': {'phase': 'https-transport-configured', 'operationId': 'a' * 64},
                'recoveryWorker': {'phase': 'unexpected-private-content'},
            }
            log.write_text('Installer output\n' + json.dumps(result, indent=2) + '\n{unfinished')
            self.assertEqual(recovery.installer_recovery_status(log), {
                'recovery': 'https-transport-configured',
                'recoveryWorker': 'unavailable',
                'recoveryMaintenance': 'unavailable',
            })

    def test_diagnostic_fails_closed_when_the_installed_copy_is_missing(self):
        recovery = runtime.load('orbis-official-local-recovery', Path(runtime.__file__).parent)
        with tempfile.TemporaryDirectory() as directory:
            result = {}
            selection = Path(directory)
            product = Mock()
            recovery.retry_pending_registration(runtime, product, selection, 'a' * 64, selection, result)
            self.assertEqual(result['localRecoveryDiagnosticRetry'], {
                'phase': 'host-copy', 'passed': False, 'sites': [], 'osError': 'ENOENT',
            })
            product._active_edge_generation.assert_not_called()

    def test_diagnostic_reports_record_types_without_reading_private_data(self):
        recovery = runtime.load('orbis-official-local-recovery', Path(runtime.__file__).parent)
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            request = root / 'request.json'
            request.write_text('private test data')
            request.chmod(0o600)
            (root / 'review.json').symlink_to(request.name)
            (root / 'intent.json').mkdir()
            self.assertEqual(recovery.record_kinds(root, recovery.EDGE_RECORDS), {
                'request.json': 'private-regular', 'review.json': 'other', 'approval.json': 'missing',
                'intent.json': 'other', 'complete.json': 'missing',
            })

    def test_partial_registration_keeps_the_original_install_failure_after_retry(self):
        recovery = runtime.load('orbis-official-local-recovery', Path(runtime.__file__).parent)
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            product = Mock(ORIGIN_LOCAL_REVIEWS='local-recovery-reviews')
            product._origin_read_file.side_effect = lambda path, limit: path.read_bytes()
            operation = root / product.ORIGIN_LOCAL_REVIEWS / ('a' * 64)
            operation.mkdir(parents=True)
            request = operation / 'request.json'
            request.write_text('private test data')
            request.chmod(0o600)
            result = {'localRecoveryInstallerPhases': {'recoveryWorker': 'origin-preparation-pending'}}

            def complete_registration(*args):
                for name in recovery.REGISTRATION_RECORDS[1:]:
                    (operation / name).touch(mode=0o600)

            with patch.object(recovery, 'retry_pending_registration', side_effect=complete_registration) as retry:
                with self.assertRaisesRegex(runtime.Refused, 'local-recovery-registration-readback-refused'):
                    recovery.read_registration(runtime, product, root, 'a' * 64, root, root, result)
            retry.assert_called_once_with(runtime, product, root, 'a' * 64, root, result)
            self.assertEqual(result['localRecoveryRegistrationError'], 'ENOENT')
            self.assertEqual(result['localRecoveryRegistrationRecords'], {
                'request.json': 'private-regular', 'review.json': 'missing', 'approval.json': 'missing',
                'ingress-receipt.json': 'missing',
            })


def terminal(case, arch="amd64", env=ENV):
    phase, *requirements = gate.CASES[case]
    same_runtime = case in gate.SAME_RUNTIME_CASES
    result = {
        "schema": "orbis.official-upgrade-runtime.v1", "passed": True, "phase": phase,
        "draftRehearsal": case, "rehearsalArchitecture": arch, "draftPublisherRuns": [20, 21], "markerChecks": 2,
        "draftSourceCommit": "2" * 40, "source": env["DRAFT_BRIDGE_TAG"],
        "draftSourceDigest": "sha256:" + "a" * 64, "draftTargetDigest": "sha256:" + "b" * 64,
        "draftAssetDigests": {env[f"DRAFT_{role.upper()}_TAG"]: {
            name: "sha256:" + "0" * 64 for name in gate.release_assets("target" if same_runtime else role)
        } for role in ("bridge", "target")},
        "legacyStartTag": gate.LEGACY_START[0], "legacyStartDigest": gate.LEGACY_START[1],
        "legacyBridgeProgress": {"boundToTerminalOperation": True, "boundSamples": 110,
                                 "missingSamplesBetweenBoundReads": 0, "operations": ["bridge-operation"]},
        "targetProgress": {"boundToTerminalOperation": True, "boundSamples": 120,
                           "missingSamplesBetweenBoundReads": 0, "operations": ["target-operation"]},
        "runtipi": "4.12.0", "draftManifestAsset": "qualified-release-manifest.json",
        "target": env["DRAFT_TARGET_TAG"], "targetCommit": SOURCE, "targetDigest": "sha256:" + "b" * 64,
        **dict.fromkeys(requirements, True)
    }
    if case in gate.FRESH_CASES:
        for field in ("source", "markerChecks", "targetProgress"):
            result.pop(field)
    if case == gate.SAME_RUNTIME_PUBLIC and "-" not in env["DRAFT_TARGET_TAG"]:
        result["stableChannelVerified"] = True
    if gate.requires_dashboard_reset(case, env["DRAFT_TARGET_TAG"]):
        result["dashboardResetVerified"] = True
    if gate.requires_component_order(case, env["DRAFT_TARGET_TAG"]):
        result["componentOrderVerified"] = True
    if gate.requires_reload_document(case, env["DRAFT_TARGET_TAG"]):
        result["targetProgress"]["reloadDocuments"] = {
            name: {"application": 2, "maintenance": 4, "invalid": 0} for name in ("home", "updates")
        }
        result["targetProgress"]["acceptedReads"] = {"matched": 10, "missing": 0}
        result["reloadReturnVerified"] = True
    if gate.requires_legacy_responder(case, env["DRAFT_BRIDGE_TAG"], env["DRAFT_TARGET_TAG"]):
        result["targetProgress"]["legacyResponderObserved"] = True
        result["legacyResponderRemoved"] = True
        if env["DRAFT_TARGET_TAG"] == "v0.9.14":
            result["installedCliCurrentVerified"] = True
            result["coldTargetVerified"] = True
        result["postOtaLocalRecoveryVerified"] = True
    return result


def seal(case, data=None, env=ENV):
    base = case.removesuffix("-arm64")
    arch = "amd64" if base == case else "arm64"
    return gate.rehearsal_receipt(data if data is not None else terminal(base, arch, env),
                                  dict(env, DRAFT_UPGRADE_CASE=base, DRAFT_ARCHITECTURE=arch))



class SingleDispatchTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        path = Path(gate.__file__).with_name('orbis-release-run.py')
        spec = importlib.util.spec_from_file_location('release_run', path)
        cls.flow = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(cls.flow)

    def test_public_same_run_requires_installed_cli_discovery(self):
        env = dict(ENV, GITHUB_RUN_ID=ENV['DRAFT_TARGET_RUN'])
        case = gate.SAME_RUNTIME_PUBLIC
        data = terminal(case, env=env)
        with self.assertRaisesRegex(gate.Refused, 'CLI'):
            seal(case, data, env)
        recovered = dict(env, GITHUB_RUN_ID='111',
                         GITHUB_WORKFLOW_REF=f'{gate.REPO}/.github/workflows/installer-recovery.yml@refs/heads/main')
        with self.assertRaisesRegex(gate.Refused, 'CLI'):
            seal(case, data, recovered)
        data['publicCliVerified'] = True
        with self.assertRaisesRegex(gate.Refused, 'invalid offers'):
            seal(case, data, env)
        data['publicRejectionsVerified'] = True
        self.assertEqual(seal(case, data, env)['case'], case)

    def test_recovery_requires_completed_promotion_and_all_four_rehearsals(self):
        publisher = gate.load_publisher()
        publication = dict(id=123, status='completed', conclusion='failure', event='workflow_dispatch',
                           path='.github/workflows/release.yml', head_sha=SOURCE, head_branch='main',
                           head_repository=dict(full_name=gate.REPO), run_attempt=1)
        names = ['promote', 'assemble-and-attest'] + [
            f'rehearse ({arch}, {case}) / qualify' for arch in ('amd64', 'arm64')
            for case in ('local-recovery-paired-install', 'same-runtime-updates')]
        jobs = [dict(name=name, run_id=123, head_sha=SOURCE, status='completed', completed_at='signed',
                     conclusion='success') for name in names + ['public-verify / qualify']]
        jobs[-1]['conclusion'] = 'failure'

        def recover(**options):
            def fetch(_):
                return json.dumps(dict(total_count=len(jobs), jobs=jobs))
            return publisher.promoted_release(fetch, publication, SOURCE, 123, **options)

        self.assertEqual(recover()['updated_at'], 'signed')
        for job in jobs[:-1]:
            with patch.dict(job, conclusion='skipped'), self.assertRaises(ValueError):
                recover()
        with patch.dict(publication, run_attempt=2), self.assertRaises(ValueError):
            recover()
        with patch.dict(jobs[-1], conclusion='success'), self.assertRaises(ValueError):
            recover()

        for rule in (dict(stable=True), dict(require_public=True)):
            with self.assertRaises(ValueError):
                recover(**rule)
        jobs[-1]['conclusion'] = 'success'
        for arch in ('amd64', 'arm64'):
            jobs.append(dict(jobs[0], name=f'candidate-download ({arch})'))
            for case in ('stable-fresh-install', 'stock-412-fresh', 'stock-412-keep', 'stock-412-fresh-rollback'):
                jobs.append(dict(jobs[0], name=f'rehearse ({arch}, {case}) / qualify'))
        jobs.append(dict(jobs[0], name='installer-approval', conclusion='failure'))
        jobs.append(dict(jobs[0], name='deploy-installer', conclusion='skipped'))
        self.assertTrue(recover(stable=True, require_public=True)['public_verified'])
        for job in jobs[:-1]:
            with patch.dict(job, conclusion='skipped'), self.assertRaises(ValueError):
                recover(stable=True)
        with patch.dict(jobs[-1], conclusion='success'), self.assertRaises(ValueError):
            recover(stable=True)

    def test_rate_limit_still_requires_exact_anonymous_downloads(self):
        reader = Mock()
        assets = {name: 'sha256:' + hashlib.sha256(name.encode()).hexdigest() for name in gate.release_assets('target')}
        target = dict(tag='v0.9.14', assets=assets)
        reader.read_url.side_effect = lambda url, limit: (url.split('/')[-1].encode(), {})
        with patch.object(self.flow, 'gh', return_value='{"draft":false}') as api:
            for code in (403, 429):
                reader.read_json.side_effect = HTTPError('url', code, 'limit', {}, None)
                self.assertEqual(self.flow.public_catalogue(target, reader), dict(draft=False))
            self.assertEqual(reader.read_url.call_count, 2 * len(assets))
            assets['qualified-release-manifest.json'] = 'sha256:' + '0' * 64
            with self.assertRaises(self.flow.G['Refused']):
                self.flow.public_catalogue(target, reader)
            reader.read_json.side_effect = HTTPError('url', 404, 'missing', {}, None)
            with self.assertRaises(HTTPError):
                self.flow.public_catalogue(target, reader)
            self.assertEqual(api.call_count, 2)

    def test_negative_offer_probes_fail_if_digest_validation_is_disabled(self):
        reader = gate.load_script('orbis-release-check')
        tag = ENV['DRAFT_TARGET_TAG']
        name = 'qualified-release-manifest.json'
        url = f'https://github.com/{gate.REPO}/releases/download/{tag}/{name}'
        release = dict(tag_name=tag, draft=False, assets=[dict(name=name, browser_download_url=url)])
        args = reader, (ENV['DRAFT_BRIDGE_TAG'],), (tag, SOURCE, 'sha256:' + 'a' * 64), release
        runtime.verify_offer_rejections(*args)
        with patch.object(reader, 'verify_index', return_value=[]), self.assertRaises(runtime.Refused):
            runtime.verify_offer_rejections(*args)

    def test_host_shards_cover_every_suite_exactly_once(self):
        spec = importlib.util.spec_from_file_location('host_shards', Path(gate.__file__).with_name('host-test-shard.py'))
        module = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(module)
        root = Path(__file__).parent
        groups = module.partition(root)
        self.assertEqual(groups[0], [root / 'test_orbis_fresh_namespace.py'])
        self.assertEqual(len(groups), 6)
        self.assertCountEqual(sum(groups, []), list(root.glob('test_*.py')))

    def test_legacy_modes_and_stale_targets_cannot_auto_publish(self):
        for predecessor, enabled in [('', 'false'), ('', 'true'), ('invalid', 'true'),
                                     (ENV['DRAFT_TARGET_TAG'] + '@21', 'true')]:
            with patch.dict(os.environ, PREDECESSOR=predecessor, COMPATIBLE=enabled, PUBLISH='true'), \
                 self.assertRaises(self.flow.G['Refused']):
                self.flow.plan(ENV['DRAFT_TARGET_TAG'], SOURCE)
        self.assertEqual(self.flow.required('v1.0.0'), gate.STABLE_STOCK_REQUIRED)
        self.assertEqual(self.flow.required('v1.0.0-rc.1'), gate.SAME_RUNTIME_REQUIRED)

    def test_archive_input_requires_exact_digest_and_stable_target(self):
        for tag, archive in [('v0.9.14', 'latest'), ('v0.9.14-rc.1', 'sha256:' + 'a' * 64), ('v0.9.15-beta.1', 'sha256:' + 'a' * 64)]:
            with patch.dict(os.environ, PREDECESSOR='v0.9.13@21', COMPATIBLE='true', PUBLISH='true',
                            ARCHIVED_IMAGE_DIGEST=archive), self.assertRaisesRegex(self.flow.G['Refused'], 'archived Stable'):
                self.flow.plan(tag, SOURCE)

    def test_evidence_requires_both_paired_recoveries_from_this_attempt(self):
        tag, case = ENV['DRAFT_TARGET_TAG'], self.flow.PAIRED
        staged = 'orbis-ota-staged-rehearsal-21-2-'
        proofs = {}
        for arch in ('amd64', 'arm64'):
            receipt = seal(gate.SAME_RUNTIME + ('-arm64' if arch == 'arm64' else ''))
            proofs[staged + gate.SAME_RUNTIME + '-' + arch] = receipt
            proofs[staged + case + '-' + arch] = dict(case=case, architecture=arch, commit=SOURCE,
                                                       target=dict(receipt['target']))
        proofs['orbis-ota-rehearsal-21-2-' + gate.SAME_RUNTIME_PUBLIC + '-amd64'] = seal(gate.SAME_RUNTIME_PUBLIC)

        def download(name, directory, run=None):
            self.assertEqual(run or os.environ['GITHUB_RUN_ID'], name.split('rehearsal-')[1].split('-')[0])
            directory.mkdir()
            (directory / 'rehearsal.json').write_text(json.dumps(proofs[name]))

        with patch.dict(os.environ, GITHUB_RUN_ID='21', GITHUB_RUN_ATTEMPT='2'), \
             patch.object(self.flow, 'download', download):
            for public in (False, True):
                with tempfile.TemporaryDirectory() as work:
                    self.assertEqual(self.flow.evidence(Path(work), tag, public)['target'], receipt['target'])
            proofs['orbis-ota-rehearsal-87-1'] = seal(gate.SAME_RUNTIME_PUBLIC)
            with patch.dict(os.environ, GITHUB_RUN_ID='87', GITHUB_RUN_ATTEMPT='1'), tempfile.TemporaryDirectory() as work:
                original = dict(id=21, run_attempt=2, public_verified=False)
                self.assertEqual(self.flow.evidence(Path(work), tag, True, original)['target'], receipt['target'])
                del proofs["orbis-ota-rehearsal-87-1"]
                with tempfile.TemporaryDirectory() as other:
                    original["public_verified"] = True
                    self.assertEqual(self.flow.evidence(Path(other), tag, True, original)["target"], receipt["target"])
            proofs[staged + case + '-arm64']['target']['digest'] = 'sha256:' + 'f' * 64
            with tempfile.TemporaryDirectory() as work, self.assertRaisesRegex(self.flow.G['Refused'], 'paired recovery'):
                self.flow.evidence(Path(work), tag, False)

    def test_dry_run_checks_assets_and_notes_without_mutating_public_state(self):
        pair = seal(gate.SAME_RUNTIME)
        target = pair['target']
        publisher = Mock(STAGED_MANIFEST='qualified-release-manifest.json')
        reader = Mock()
        reader.PLAN.validate_manifest.return_value = dict(target, commit=SOURCE, minimumOtaVersion=pair['bridge']['tag'], runtipiCompatibility='4.12.0',
                                                         image='ghcr.io/' + gate.REPO)

        def acquire(fetch, directory, *args):
            (directory / publisher.STAGED_MANIFEST).write_text('{}')
            return [dict(name=k, digest=v) for k, v in target['assets'].items()]

        def fetch(command, route):
            self.assertEqual(command, 'api')
            return json.dumps({'object': {'sha': SOURCE}, 'tag_name': 'v0.9.1'})

        def download(name, directory):
            self.assertEqual(name, 'orbis-notes-21-2')
            directory.mkdir()
            (directory / 'release-notes.md').write_bytes(b'notes')

        publisher.rehearsal_assets.side_effect = acquire
        with patch.dict(os.environ, GITHUB_RUN_ID='21', GITHUB_RUN_ATTEMPT='2', PUBLISH='false', DIGEST=target['digest'],
                        PREDECESSOR=ENV['DRAFT_BRIDGE_TAG'] + '@20', NOTES_SHA=hashlib.sha256(b'notes').hexdigest()), \
             patch.dict(self.flow.G, load_publisher=lambda: publisher, load_script=lambda _: reader,
                        require_ancestor=Mock(), release=Mock(), verify_public_sentinel=Mock()), \
             patch.object(self.flow, 'gh', fetch), patch.object(self.flow, 'download', download), \
             patch.object(self.flow, 'evidence', return_value=pair):
            with tempfile.TemporaryDirectory() as work, redirect_stdout(StringIO()):
                self.flow.qualify(Path(work), target['tag'], SOURCE, False)
            reader.publish_image.assert_not_called()
            publisher.rehearsal_assets.assert_called_once()
            with tempfile.TemporaryDirectory() as work, patch.dict(os.environ, NOTES_SHA='0' * 64), \
                 self.assertRaisesRegex(self.flow.G['Refused'], 'notes changed'):
                self.flow.qualify(Path(work), target['tag'], SOURCE, False)
            reader.PLAN.validate_manifest.return_value['minimumOtaVersion'] = 'v0.1.0'
            with tempfile.TemporaryDirectory() as work, self.assertRaisesRegex(self.flow.G['Refused'], 'OTA minimum'):
                self.flow.qualify(Path(work), target['tag'], SOURCE, False)


class UpgradeReleaseGateTest(unittest.TestCase):

    def test_optional_catalogue_receipt_requires_the_actual_signed_installed_update(self):
        case = gate.SAME_RUNTIME
        environment = {**ENV, "DRAFT_VERIFY_CATALOGUE_UPDATE": "true"}
        record = terminal(case, "amd64", environment)
        record["draftStagedTarget"] = True
        with self.assertRaisesRegex(gate.Refused, "signed installed catalogue update"):
            seal(case, record, environment)
        record["installedAppUpdateVerified"] = True
        self.assertEqual(seal(case, record, environment), seal(case, record, ENV))
        record["draftStagedTarget"] = False
        with self.assertRaisesRegex(gate.Refused, "signed installed catalogue update"):
            seal(case, record, environment)

    def test_optional_catalogue_rehearsal_refuses_other_cases_before_acquisition(self):
        for fields in ({"DRAFT_STAGED_TARGET": "false"}, {"DRAFT_UPGRADE_CASE": gate.SAME_RUNTIME_PUBLIC},
                       {"DRAFT_UPGRADE_CASE": gate.NIGHTLY_FRESH_RESTORE}, {"DRAFT_VERIFY_CATALOGUE_UPDATE": "yes"}):
            environment = {**ENV, "DRAFT_UPGRADE_CASE": gate.SAME_RUNTIME, "DRAFT_STAGED_TARGET": "true",
                           "DRAFT_VERIFY_CATALOGUE_UPDATE": "true", **fields}
            with self.subTest(fields=fields), patch.object(runtime, "draft_pins") as acquire:
                with self.assertRaisesRegex(runtime.Refused, "installed-catalogue-update-rehearsal-scope-refused"):
                    runtime.fixture(environment, {}, None)
                acquire.assert_not_called()
    def test_every_rehearsal_can_seal_its_report(self):
        for case in CASES | gate.SAME_RUNTIME_REQUIRED | {gate.PUBLIC, gate.SAME_RUNTIME_PUBLIC, *gate.LEGACY_CASES}:
            with self.subTest(case=case):
                approval = seal(case)
                self.assertEqual(approval["case"], case)
                self.assertEqual(set(approval["target"]["assets"]), set(gate.release_assets("target")))

    def test_golden_candidate_seals_nightly_upgrade_receipts(self):
        environment = {**ENV, "DRAFT_BRIDGE_TAG": "v0.9.13", "DRAFT_TARGET_TAG": "v0.9.14-rc.1"}
        for case in (gate.SAME_RUNTIME, gate.SAME_RUNTIME + "-arm64", gate.SAME_RUNTIME_PUBLIC):
            with self.subTest(case=case):
                receipt = seal(case, env=environment)
                self.assertEqual(receipt["target"]["tag"], "v0.9.14-rc.1")
                self.assertNotIn("stableChannelVerified", receipt)
        with self.assertRaises(gate.Refused):
            seal(gate.STABLE_FRESH, env=environment)

    def test_nightly_fresh_restore_requires_clean_app_and_verified_archive_data(self):
        environment = {**ENV, "DRAFT_BRIDGE_TAG": "v0.9.13", "DRAFT_TARGET_TAG": "v0.9.14-beta.1"}
        case = gate.NIGHTLY_FRESH_RESTORE
        restore = dict.fromkeys(("freshGeneration", "archiveRoundTrip", "httpAppData", "postgresRow", "freshInstallation"), True)
        restore["archiveBytes"] = 65536
        for arch in ("amd64", "arm64"):
            report = terminal(case, arch, environment)
            receipt_case = case if arch == "amd64" else case + "-arm64"
            receipt = seal(receipt_case, {**report, "installedAppDataRestore": restore}, environment)
            self.assertIs(receipt["installedAppDataRestoreVerified"], True)
            self.assertIs(receipt["dashboardResetVerified"], True)
            for incomplete in (None, {**restore, "archiveBytes": 0}, {**restore, "postgresRow": False},
                               {**restore, "freshInstallation": False}, {**restore, "archiveRoundTrip": False}):
                with self.subTest(architecture=arch, restore=incomplete), self.assertRaisesRegex(gate.Refused, "app archive restore"):
                    seal(receipt_case, {**report, "installedAppDataRestore": incomplete}, environment)
            with self.assertRaises(gate.Refused):
                gate.validate_receipt({**receipt, "installedAppDataRestoreVerified": False}, receipt_case)

    def test_arm64_is_required_and_cannot_be_claimed_by_an_amd64_rehearsal(self):
        case = "adopted-layout-updates"
        self.assertIn(case + "-arm64", CASES)
        with self.assertRaises(gate.Refused):
            seal(case + "-arm64", terminal(case, "amd64"))

    def test_install_effect_and_progress_evidence_are_required(self):
        case = "adopted-layout-updates"
        failures = {"markerChecks": 1, "adoptedLayoutUpgradeVerified": False, "passed": False,
                    "draftPublisherRuns": [19, 21], "targetProgress": {"boundToTerminalOperation": True,
                    "boundSamples": 50, "missingSamplesBetweenBoundReads": 1}}
        for field, bad in failures.items():
            with self.subTest(field=field), self.assertRaises(gate.Refused):
                seal(case, {**terminal(case), field: bad})

    def test_adopted_proxy_requires_its_own_successful_rehearsal(self):
        case = gate.ADOPTED_PROXY
        self.assertIn(case, CASES)
        runs = {rehearsal: run for rehearsal, run in RUNS.items() if rehearsal != case}
        with patch.object(gate, "download_receipt") as download, self.assertRaises(gate.Refused):
            gate.chosen_pair(runs, None, Path("."))
        download.assert_not_called()
        with self.assertRaises(gate.Refused):
            seal(case, {**terminal(case), "adoptedProxyUpgradeVerified": False})
        with self.assertRaises(gate.Refused):
            seal(case, {**terminal(case), "adoptedLiveOverrideVerified": False})

    def test_installed_cli_result_must_prove_operator_reset(self):
        case = "installed-cli-update"
        result = terminal(case)
        result.pop("installedOperatorResetVerified")
        with self.assertRaises(gate.Refused):
            seal(case, result)
        receipt = seal(case)
        self.assertIs(receipt.pop("installedOperatorResetVerified"), True)
        with self.assertRaises(gate.Refused):
            gate.validate_receipt(receipt, case)

    def test_reset_attestation_does_not_change_the_joint_release_identity(self):
        with patch.object(gate, "download_receipt", side_effect=lambda _run, case, _work: seal(case)):
            pair = gate.chosen_pair(RUNS, None, Path("."))
        self.assertNotIn("installedOperatorResetVerified", pair)
        self.assertEqual(pair["commit"], SOURCE)

    def test_public_result_must_prove_legacy_safe_discovery_of_the_qualified_manifest(self):
        for bad in ({"legacyQualifiedTargetHiddenVerified": False}, {"draftManifestAsset": "release-manifest.json"},
                    {"targetCommit": "f" * 40}, {"targetDigest": "sha256:" + "c" * 64},
                    {"draftRehearsal": "updates-after-enrollment"}, {"phase": "in-app-update-apply", "passed": False},
                    {"targetProgress": {**terminal(gate.PUBLIC)["targetProgress"], "missingSamplesBetweenBoundReads": 1}}):
            with self.subTest(bad=bad), self.assertRaises(gate.Refused):
                seal(gate.PUBLIC, {**terminal(gate.PUBLIC), **bad})

    def test_direct_legacy_rehearsals_keep_their_strict_evidence_requirements(self):
        for case in gate.LEGACY_CASES:
            self.assertNotIn(case, CASES)
            self.assertNotIn(case + "-arm64", CASES)
            for changed in (
                {"legacyBridgeViaUpdatesVerified": False},
                {"legacyStartTag": "v0.9.0"},
                {"legacyStartDigest": "sha256:" + "a" * 64},
                {"legacyBridgeProgress": {**terminal(case)["legacyBridgeProgress"], "missingSamplesBetweenBoundReads": 1}},
                {"legacyBridgeProgress": {**terminal(case)["legacyBridgeProgress"], "operations": ["target-operation"]}},
            ):
                with self.subTest(case=case, changed=changed), self.assertRaises(gate.Refused):
                    seal(case, {**terminal(case), **changed})

    def test_release_requires_installer_migration_and_updates_in_both_layouts_and_architectures(self):
        migrations = {
            "updates-after-enrollment", "updates-after-enrollment-arm64",
            "adopted-layout-updates", "adopted-layout-updates-arm64",
        }
        self.assertTrue(migrations <= CASES)
        for missing in migrations:
            with self.subTest(missing=missing), patch.object(gate, "download_receipt") as download, \
                    self.assertRaises(gate.Refused):
                runs = {case: run for case, run in RUNS.items() if case != missing}
                gate.chosen_pair({**runs, "legacy-updates": 1000}, None, Path("."))
            download.assert_not_called()
        for case in migrations:
            base = case.removesuffix("-arm64")
            arch = "arm64" if case.endswith("-arm64") else "amd64"
            for field in ("stableBridgeVerified", "updatesPlanApplyVerified", "componentTerminalVerified"):
                with self.subTest(case=case, missing=field), self.assertRaises(gate.Refused):
                    seal(case, {**terminal(base, arch), field: False})

    def test_requires_distinct_run_for_every_case_before_accessing_github(self):
        with patch.object(gate, "download_receipt") as download:
            for runs in ({}, dict.fromkeys(CASES, 100), {**RUNS, "arbitrary-case": 100}):
                with self.subTest(runs=runs), self.assertRaises(gate.Refused):
                    gate.chosen_pair(runs, None, Path("."))
            with self.assertRaises(gate.Refused):
                gate.chosen_pair(RUNS, next(iter(RUNS.values())), Path("."))
            download.assert_not_called()

    def test_every_case_must_refer_to_the_same_installer_bytes_and_core(self):
        altered = "adopted-layout-updates"

        def download(run, case, work):
            receipt = seal(case)
            if case == altered:
                receipt["bridge"]["assets"]["install-orbis.py"] = "sha256:" + "f" * 64
            return receipt

        with patch.object(gate, "download_receipt", side_effect=download), self.assertRaises(gate.Refused):
            gate.chosen_pair(RUNS, None, Path("."))

    def test_exact_sealed_assets_cannot_be_replaced_before_publication(self):
        receipt = seal("adopted-layout-updates")
        asset_values = receipt["target"]["assets"]
        listed = [{"name": name, "size": 10, "digest": digest} for name, digest in asset_values.items()]
        next(item for item in listed if item["name"] == "install-orbis.py")["digest"] = "sha256:" + "f" * 64
        response = {"tagName": ENV["DRAFT_TARGET_TAG"], "isDraft": True, "isPrerelease": True, "assets": listed}
        reader = Mock()
        reader.git_tag_commit.return_value = SOURCE
        with patch.object(gate, "workflow", return_value={"head_sha": SOURCE}), \
             patch.object(gate, "gh", return_value=json.dumps(response)) as gh, self.assertRaises(gate.Refused):
            gate.release(receipt["target"], SOURCE, "4.12.0", True, Path("."), reader)
        self.assertEqual(gh.call_count, 1)
        self.assertEqual(gh.call_args.args[:2], ("release", "view"))

    def test_public_rehearsal_controls_which_of_the_verified_pair_becomes_visible(self):
        for public_run, expected in ((None, ENV["DRAFT_TARGET_TAG"]), (1001, ENV["DRAFT_BRIDGE_TAG"])):
            reader = Mock()
            reader.PLAN.POLICY.version_order.return_value = -1
            with self.subTest(public_run=public_run), tempfile.TemporaryDirectory() as tmp, \
                 patch.dict(gate.os.environ, {"GITHUB_SHA": SOURCE, "GITHUB_REPOSITORY": gate.REPO,
                                              "GITHUB_REF": "refs/heads/main"}), \
                 patch.object(gate, "run", return_value=SOURCE.encode()), \
                 patch.object(gate, "gh", side_effect=[json.dumps({"object": {"sha": SOURCE}}), b""]) as gh, \
                 patch.object(gate, "load_script", return_value=reader), \
                 patch.object(gate, "chosen_pair", return_value=seal("adopted-layout-updates")), \
                 patch.object(gate, "release", side_effect=(True, public_run is None)) as release:
                directory = Path(tmp)
                gate.promote(RUNS, public_run, directory / "output", directory)
                expected_visibility = [True, None] if public_run is None else [None, False]
                self.assertEqual([call.args[3] for call in release.call_args_list], expected_visibility)
                self.assertTrue(all(call.kwargs["require_attestation"] for call in release.call_args_list))
                self.assertEqual(gh.call_args.args[:3], ("release", "edit", expected))

    def test_resuming_after_a_lost_publication_reply_does_not_publish_twice(self):
        for public_run, role in ((None, "target"), (1001, "bridge")):
            reader = Mock()
            reader.PLAN.POLICY.version_order.return_value = -1
            pair = seal("adopted-layout-updates")
            draft = {"bridge": True, "target": public_run is None}
            edits = []

            def observe(identity, _commit, _base, expected, _directory, _reader, *, require_attestation):
                self.assertTrue(require_attestation)
                current = draft["bridge" if identity is pair["bridge"] else "target"]
                if expected is not None:
                    self.assertIs(current, expected)
                return current

            def github(*arguments):
                if arguments[0] == "api":
                    return json.dumps({"object": {"sha": SOURCE}})
                self.assertEqual(arguments[:3], ("release", "edit", pair[role]["tag"]))
                edits.append(arguments[:3])
                draft[role] = False
                raise subprocess.CalledProcessError(1, "gh")

            with self.subTest(role=role), tempfile.TemporaryDirectory() as tmp, \
                 patch.dict(gate.os.environ, {"GITHUB_SHA": SOURCE, "GITHUB_REPOSITORY": gate.REPO,
                                              "GITHUB_REF": "refs/heads/main"}), \
                 patch.object(gate, "run", return_value=SOURCE.encode()), \
                 patch.object(gate, "gh", side_effect=github), \
                 patch.object(gate, "load_script", return_value=reader), \
                 patch.object(gate, "chosen_pair", return_value=pair) as qualified, \
                 patch.object(gate, "release", side_effect=observe):
                directory = Path(tmp)
                output = directory / "output"
                approval = directory / "approval.json"
                with self.assertRaises(subprocess.CalledProcessError):
                    gate.promote(RUNS, public_run, output, directory, approval)
                self.assertFalse(output.exists())
                self.assertFalse(approval.exists())
                gate.promote(RUNS, public_run, output, directory, approval)
                self.assertIn(f"{role}_tag={pair[role]['tag']}\n", output.read_text())
                self.assertEqual(len(edits), 1)
                self.assertEqual(qualified.call_count, 2)
                if public_run is None:
                    self.assertFalse(approval.exists())
                else:
                    self.assertEqual(json.loads(approval.read_bytes()), {
                        "schema": "orbis.installer-qualified-approval.v1", "tag": pair["target"]["tag"],
                        "commit": SOURCE, "digest": pair["target"]["digest"],
                    })

    def test_same_runtime_qualification_uses_one_exact_published_source_and_no_backup(self):
        case = gate.SAME_RUNTIME
        valid = terminal(case)
        receipt = seal(case, valid)
        self.assertEqual(receipt["sourceCommit"], "2" * 40)
        self.assertEqual(receipt["bridge"]["assets"].keys(), receipt["target"]["assets"].keys())
        for bad in (
            {"source": "v0.9.0"},
            {"draftSourceCommit": SOURCE},
            {"draftSourceCommit": "not-a-commit"},
            {"sameRuntimeVerified": False},
            {"noSnapshotVerified": False},
            {"appAndProxyUninterrupted": False},
            {"targetProgress": {**valid["targetProgress"], "operations": ["operation-a", "operation-b"]}},
        ):
            with self.subTest(bad=bad), self.assertRaises(gate.Refused):
                seal(case, {**valid, **bad})
        with self.assertRaises(gate.Refused):
            seal(gate.SAME_RUNTIME_PUBLIC, {**terminal(gate.SAME_RUNTIME_PUBLIC), "updatesApiVerified": False})

    def test_same_runtime_requires_both_architectures_and_the_correct_public_receipt(self):
        runs = {case: run for run, case in enumerate(sorted(gate.SAME_RUNTIME_REQUIRED), 700)}
        with patch.object(gate, "download_receipt", side_effect=lambda _run, case, _work: seal(case)) as download:
            pair = gate.chosen_pair(runs, 900, Path("."))
            self.assertEqual(download.call_args.args[:2], (900, gate.SAME_RUNTIME_PUBLIC))
            self.assertEqual(pair["sourceCommit"], "2" * 40)
        with patch.object(gate, "download_receipt") as download, self.assertRaises(gate.Refused):
            gate.chosen_pair({gate.SAME_RUNTIME: 700}, None, Path("."))
        download.assert_not_called()

    def test_staged_receipts_cannot_substitute_for_the_public_discovery_receipt(self):
        receipt = seal(gate.SAME_RUNTIME)
        state = {"run_attempt": 1}
        with (patch.object(gate, "workflow", return_value=state),
              patch.object(gate, "receipt_artifact", return_value=receipt) as read):
            gate.download_receipt(700, gate.SAME_RUNTIME, Path("."))
            read.assert_called_once_with(700, state, Path("."), allow_staged=True)
            with self.assertRaises(gate.Refused):
                gate.download_receipt(700, gate.SAME_RUNTIME_PUBLIC, Path("."))
            read.assert_called_with(700, state, Path("."), allow_staged=False)

    def test_staged_draft_preparation_only_outputs_the_exact_rehearsed_image(self):
        tag = "v0.9.14-beta.1"
        environment = {"GITHUB_REPOSITORY": gate.REPO, "GITHUB_REF": "refs/heads/main", "GITHUB_SHA": SOURCE}
        env = {**ENV, "DRAFT_BRIDGE_TAG": "v0.9.13", "DRAFT_TARGET_TAG": tag}
        pair = seal(gate.SAME_RUNTIME, env=env)
        selected = pair["target"]
        runs = {case: run for run, case in enumerate(sorted(gate.SAME_RUNTIME_REQUIRED), 700)}
        manifest = "qualified-release-manifest.json"
        identity = {"tag": tag, "commit": SOURCE, "digest": selected["digest"],
                    "image": f"ghcr.io/{gate.REPO}", "runtipiCompatibility": "4.12.0"}
        for changed in (None, "files", "manifest"):
            with self.subTest(changed=changed), tempfile.TemporaryDirectory() as folder:
                work = Path(folder)
                assets, output = work / "assets", work / "output"

                def fetch_assets(_fetch, selected_path, commit, run, _publication):
                    self.assertEqual((selected_path, commit, run), (assets, SOURCE, selected["publisher"]))
                    data = {**identity, "digest": "sha256:" + "6" * 64} if changed == "manifest" else identity
                    (assets / manifest).write_text(json.dumps(data))
                    return [{"name": name, "digest": ("sha256:" + "c" * 64
                                                      if changed == "files" and name == "install-orbis.py" else digest)}
                            for name, digest in selected["assets"].items()]

                publisher = Mock(STAGED_MANIFEST=manifest)
                publisher.rehearsal_assets.side_effect = fetch_assets
                reader = Mock()
                reader.PLAN.validate_manifest.side_effect = lambda data: data
                reader.PLAN.POLICY.version_order.return_value = -1
                with (patch.dict(os.environ, environment),
                      patch.object(gate, "download_receipt", side_effect=lambda _run, case, _work: seal(case, env=env)),
                      patch.object(gate, "load_script", return_value=reader),
                      patch.object(gate, "load_publisher", return_value=publisher),
                      patch.object(gate, "run", return_value=(SOURCE + "\n").encode()), patch.object(gate, "release") as stable,
                      patch.object(gate, "workflow", return_value={"head_sha": SOURCE}),
                      patch.object(gate, "gh") as gh):
                    if changed:
                        with self.assertRaisesRegex(gate.Refused, "differ"):
                            gate.prepare_staged_draft(runs, tag, SOURCE, assets, output, work)
                        self.assertFalse(output.exists())
                    else:
                        gate.prepare_staged_draft(runs, tag, SOURCE, assets, output, work)
                        self.assertEqual(output.read_text(), f"digest={selected['digest']}\n")
                        stable.assert_called_once_with(pair["bridge"], pair["sourceCommit"], "4.12.0", False, work / "bridge", reader)
                    gh.assert_not_called()

    def test_stable_qualification_requires_fresh_installs_and_public_channel_readback(self):
        env = dict(ENV, DRAFT_TARGET_TAG="v0.9.3")
        runs = {case: run for run, case in enumerate(sorted(gate.STABLE_REQUIRED), 700)}
        with patch.object(gate, "download_receipt", side_effect=lambda _run, case, _work: seal(case, env=env)):
            pair = gate.chosen_pair(runs, 900, Path("."))
            self.assertEqual(pair["target"]["tag"], "v0.9.3")
            self.assertNotIn("stableChannelVerified", pair)
            with self.assertRaisesRegex(gate.Refused, "requires fresh install"):
                gate.chosen_pair({case: runs[case] for case in gate.SAME_RUNTIME_REQUIRED}, None, Path("."))
        fresh = terminal(gate.STABLE_FRESH, env=env)
        for bad in ({"stableFreshInstallVerified": False}, {"privateNetworkVerified": False},
                    {"targetProgress": terminal(gate.SAME_RUNTIME)["targetProgress"]}):
            with self.subTest(bad=bad), self.assertRaises(gate.Refused):
                seal(gate.STABLE_FRESH, {**fresh, **bad}, env)
        with self.assertRaises(gate.Refused):
            seal(gate.STABLE_FRESH)
        public = seal(gate.SAME_RUNTIME_PUBLIC, env=env)
        self.assertIs(public.pop("stableChannelVerified"), True)
        with self.assertRaises(gate.Refused):
            gate.validate_receipt(public, gate.SAME_RUNTIME_PUBLIC)

    def test_new_stable_fresh_and_upgrade_receipts_require_dashboard_reset(self):
        env = dict(ENV, DRAFT_BRIDGE_TAG="v0.9.13", DRAFT_TARGET_TAG="v0.9.14")
        field = "dashboardResetVerified"
        for base in (gate.STABLE_FRESH, gate.SAME_RUNTIME):
            for arch in ("amd64", "arm64"):
                case = base if arch == "amd64" else base + "-arm64"
                result = terminal(base, arch, env)
                result.pop(field)
                with self.subTest(case=case):
                    with self.assertRaisesRegex(gate.Refused, "dashboard reset"):
                        seal(case, result, env)
                    receipt = seal(case, {**result, field: True}, env)
                    self.assertIs(receipt[field], True)
                    for value in (None, False, 1):
                        invalid = dict(receipt)
                        if value is None:
                            invalid.pop(field)
                        else:
                            invalid[field] = value
                        with self.assertRaisesRegex(gate.Refused, "dashboard reset"):
                            gate.validate_receipt(invalid, case)

    def test_new_stable_upgrade_requires_component_order_for_both_architectures(self):
        env = dict(ENV, DRAFT_BRIDGE_TAG="v0.9.13", DRAFT_TARGET_TAG="v0.9.14")
        field = "componentOrderVerified"
        for arch in ("amd64", "arm64"):
            case = gate.SAME_RUNTIME if arch == "amd64" else gate.SAME_RUNTIME + "-arm64"
            report = terminal(gate.SAME_RUNTIME, arch, env)
            approval = seal(case, report, env)
            self.assertIs(approval[field], True)
            for change in (None, False, 1):
                with self.subTest(arch=arch, change=change):
                    for valid, verify in ((report, lambda value: seal(case, value, env)),
                                          (approval, lambda value: gate.validate_receipt(value, case))):
                        invalid = dict(valid)
                        if change is None:
                            invalid.pop(field)
                        else:
                            invalid[field] = change
                        with self.assertRaisesRegex(gate.Refused, "Sentinel and Core update order"):
                            verify(invalid)
        self.assertNotIn(field, seal(gate.STABLE_FRESH, env=env))
        prior = dict(env, DRAFT_BRIDGE_TAG="v0.9.12", DRAFT_TARGET_TAG="v0.9.13")
        self.assertNotIn(field, seal(gate.SAME_RUNTIME, env=prior))

    def test_new_stable_release_requires_both_reload_routes_and_the_return_to_orbis(self):
        env = dict(ENV, DRAFT_BRIDGE_TAG="v0.9.13", DRAFT_TARGET_TAG="v0.9.14")
        for case in (gate.SAME_RUNTIME, gate.SAME_RUNTIME + "-arm64", gate.SAME_RUNTIME_PUBLIC):
            base = case.removesuffix("-arm64")
            result = terminal(base, "amd64" if case == base else "arm64", env)
            progress = result["targetProgress"]
            witnessed = progress["reloadDocuments"]
            receipt = seal(case, result, env)
            self.assertIs(receipt["reloadDocumentVerified"], True)
            for invalid in ({}, {"home": witnessed["home"]},
                            {**witnessed, "updates": {**witnessed["updates"], "maintenance": 0}},
                            {**witnessed, "home": {**witnessed["home"], "invalid": 1}}):
                with self.subTest(case=case, evidence=invalid), self.assertRaisesRegex(gate.Refused, "reloads"):
                    seal(case, {**result, "targetProgress": {**progress, "reloadDocuments": invalid}}, env)
            for invalid in ({}, {"matched": 0, "missing": 0}, {"matched": 1, "missing": 1}):
                with self.subTest(case=case, accepted=invalid), self.assertRaisesRegex(gate.Refused, "reloads"):
                    seal(case, {**result, "targetProgress": {**progress, "acceptedReads": invalid}}, env)
            with self.assertRaisesRegex(gate.Refused, "return to Orbis"):
                seal(case, {**result, "reloadReturnVerified": False}, env)
            del receipt["reloadDocumentVerified"]
            with self.assertRaisesRegex(gate.Refused, "document reloads"):
                gate.validate_receipt(receipt, case)
        prior = dict(ENV, DRAFT_BRIDGE_TAG="v0.9.12", DRAFT_TARGET_TAG="v0.9.13")
        self.assertNotIn("reloadDocumentVerified", seal(gate.SAME_RUNTIME, env=prior))

    def test_nightly_updates_require_the_same_installed_proof_from_0914(self):
        fields = ("dashboardResetVerified", "componentOrderVerified", "reloadDocumentVerified", "legacyResponderCleanupVerified",
                  "postOtaLocalRecoveryVerified")
        for tag in ("v0.9.14-beta.1", "v0.9.14-rc.1"):
            env = dict(ENV, DRAFT_BRIDGE_TAG="v0.9.13", DRAFT_TARGET_TAG=tag)
            for arch in ("amd64", "arm64"):
                case = gate.SAME_RUNTIME if arch == "amd64" else gate.SAME_RUNTIME + "-arm64"
                receipt = seal(case, env=env)
                for field in fields:
                    with self.subTest(tag=tag, arch=arch, field=field):
                        self.assertIs(receipt[field], True)
                        incomplete = {key: value for key, value in receipt.items() if key != field}
                        with self.assertRaises(gate.Refused):
                            gate.validate_receipt(incomplete, case)
            public = seal(gate.SAME_RUNTIME_PUBLIC, env=env)
            self.assertIs(public["reloadDocumentVerified"], True)
            self.assertIs(public["legacyResponderCleanupVerified"], True)
            self.assertIs(public["postOtaLocalRecoveryVerified"], True)
            self.assertNotIn("stableChannelVerified", public)
        prior = dict(ENV, DRAFT_BRIDGE_TAG="v0.9.12", DRAFT_TARGET_TAG="v0.9.13-beta.1")
        self.assertTrue(set(fields).isdisjoint(seal(gate.SAME_RUNTIME, env=prior)))

    def test_first_stable_upgrade_and_fresh_proofs_bind_to_the_same_pair(self):
        env = dict(ENV, DRAFT_BRIDGE_TAG="v0.9.13", DRAFT_TARGET_TAG="v0.9.14")
        cases = gate.STABLE_STOCK_REQUIRED
        proofs = [gate.validate_receipt(seal(case, env=env), case)
                  for case in (*sorted(cases - gate.STOCK_REQUIRED), gate.SAME_RUNTIME_PUBLIC)]
        pair = gate.validate_pair(proofs, cases)
        self.assertEqual(pair["target"]["tag"], env["DRAFT_TARGET_TAG"])

    def test_first_stable_update_requires_observed_responder_removal_on_both_architectures(self):
        env = dict(ENV, DRAFT_BRIDGE_TAG="v0.9.13", DRAFT_TARGET_TAG="v0.9.14")
        for case in (gate.SAME_RUNTIME, gate.SAME_RUNTIME + "-arm64", gate.SAME_RUNTIME_PUBLIC):
            base = case.removesuffix("-arm64")
            result = terminal(base, "amd64" if case == base else "arm64", env)
            receipt = seal(case, result, env)
            with self.assertRaisesRegex(gate.Refused, "target image must be absent"):
                seal(case, {**result, "coldTargetVerified": False}, env)
            with self.assertRaisesRegex(gate.Refused, "upgraded CLI"):
                seal(case, {**result, "installedCliCurrentVerified": False}, env)
            self.assertIs(receipt.pop("legacyResponderCleanupVerified"), True)
            with self.assertRaisesRegex(gate.Refused, "temporary update responder cleanup"):
                gate.validate_receipt(receipt, case)
            with self.assertRaisesRegex(gate.Refused, "temporary update responder cleanup"):
                seal(case, {**result, "legacyResponderRemoved": False}, env)
            incomplete = {**result["targetProgress"], "legacyResponderObserved": False}
            with self.assertRaisesRegex(gate.Refused, "temporary update responder cleanup"):
                seal(case, {**result, "targetProgress": incomplete}, env)
            with self.assertRaisesRegex(gate.Refused, "local recovery after the update"):
                seal(case, {**result, "postOtaLocalRecoveryVerified": False}, env)
        newer = dict(env, DRAFT_BRIDGE_TAG="v0.9.14", DRAFT_TARGET_TAG="v0.9.15")
        self.assertNotIn("legacyResponderCleanupVerified", seal(gate.SAME_RUNTIME, env=newer))

    def test_094_fresh_receipts_require_real_frozen_compose_ownership(self):
        env = dict(ENV, DRAFT_BRIDGE_TAG="v0.9.3", DRAFT_TARGET_TAG="v0.9.4")
        field = "frozenComposeOwnershipVerified"
        receipts = {}
        for arch in ("amd64", "arm64"):
            case = gate.STABLE_FRESH if arch == "amd64" else gate.STABLE_FRESH + "-arm64"
            result = terminal(gate.STABLE_FRESH, arch, env)
            with self.subTest(arch=arch):
                with self.assertRaisesRegex(gate.Refused, "frozen Compose ownership"):
                    seal(case, result, env)
                receipt = seal(case, {**result, field: True}, env)
                self.assertIs(receipt[field], True)
                for invalid in (None, False, 1):
                    changed = dict(receipt)
                    if invalid is None:
                        changed.pop(field)
                    else:
                        changed[field] = invalid
                    with self.assertRaisesRegex(gate.Refused, "frozen Compose ownership"):
                        gate.validate_receipt(changed, case)
                receipts[case] = receipt
        runs = {case: run for run, case in enumerate(sorted(gate.STABLE_REQUIRED), 700)}
        with patch.object(gate, "download_receipt",
                          side_effect=lambda _run, case, _work: receipts.get(case) or seal(case, env=env)):
            self.assertNotIn(field, gate.chosen_pair(runs, None, Path(".")))

    def test_stock_releases_require_all_stock_cases_in_both_promotion_phases(self):
        for tag in ("v0.9.5", "v0.9.10", "v0.9.11", "v0.10.0", "v1.0.0"):
            with self.subTest(tag=tag):
                self.assert_stock_promotion_cases(tag)

    def assert_stock_promotion_cases(self, tag):
        env = dict(ENV, DRAFT_BRIDGE_TAG="v0.9.4", DRAFT_TARGET_TAG=tag)
        runs = {case: run for run, case in enumerate(sorted(gate.STABLE_STOCK_REQUIRED), 700)}
        regular = {case: runs[case] for case in gate.STABLE_REQUIRED}
        with (
            patch.object(gate, "download_receipt", side_effect=lambda _run, case, _work: seal(case, env=env)),
            patch.object(gate, "download_stock_receipt") as stock,
        ):
            for public_run in (None, 900):
                with self.subTest(public_run=public_run):
                    with self.assertRaisesRegex(gate.Refused, "native stock Keep, Fresh and rollback"):
                        gate.chosen_pair(regular, public_run, Path("."))
                    self.assertFalse(stock.called)
                    pair = gate.chosen_pair(runs, public_run, Path("."))
                    self.assertEqual({call.args[1] for call in stock.call_args_list}, gate.STOCK_REQUIRED)
                    self.assertTrue(all(call.args[3] == pair for call in stock.call_args_list))
                    stock.reset_mock()
            for case in gate.STOCK_REQUIRED:
                with self.subTest(missing=case), self.assertRaises(gate.Refused):
                    gate.chosen_pair({key: run for key, run in runs.items() if key != case}, None, Path("."))
            with self.assertRaisesRegex(gate.Refused, "distinct workflow run"):
                gate.chosen_pair({**runs, "stock-412-keep": runs[gate.SAME_RUNTIME]}, None, Path("."))

    def test_stock_receipt_binds_mode_architecture_outcome_and_release_bytes(self):
        env = dict(ENV, DRAFT_BRIDGE_TAG="v0.9.4", DRAFT_TARGET_TAG="v0.9.6")
        pair = seal(gate.SAME_RUNTIME, env=env)
        target = {"commit": pair["commit"], **pair["target"]}
        upstream = {"tag": "v4.12.0", "imageIndex": "sha256:" + "9" * 64, "cliSha256": "8" * 64}
        receipt = {"schema": "orbis.stock-adoption-rehearsal.v1", "mode": "fresh",
                   "architecture": "arm64", "layout": "shared-enrolled", "outcome": "original-restored",
                   "interruptedIntentSha256": "7" * 64, "upstream": upstream, "target": target}
        task = "stock-412-fresh-rollback-arm64"
        with (
            patch.object(gate, "workflow", return_value={"head_sha": pair["commit"]}) as workflow,
            patch.object(gate, "receipt_artifact", return_value=receipt) as artifact,
        ):
            gate.download_stock_receipt(801, task, Path("."), pair)
            workflow.assert_called_once_with(801, gate.REHEARSAL_WORKFLOW)
            for change in ({"architecture": "amd64"}, {"mode": "keep"}, {"layout": "stock-private"},
                           {"outcome": "orbis-installed"}, {"interruptedIntentSha256": ""},
                           {"upstream": {**upstream, "tag": "v4.10.1"}},
                           {"target": {**target, "publisher": 500}},
                           {"target": {**target, "assets": {}}}):
                with self.subTest(change=change), self.assertRaises(gate.Refused):
                    artifact.return_value = {**receipt, **change}
                    gate.download_stock_receipt(801, task, Path("."), pair)
            artifact.reset_mock()
            workflow.return_value = {"head_sha": "9" * 40}
            with self.assertRaisesRegex(gate.Refused, "different candidate source"):
                gate.download_stock_receipt(801, task, Path("."), pair)
            artifact.assert_not_called()

    def test_stock_registration_fix_requires_the_exact_reviewed_fixture(self):
        candidate = "cbc33b7c6e1b213a8ebb5ef35f513accb18b1929"
        fixture = "b0c77feac68f8e7fc211c470502910bf33ee9344"
        pair = {"commit": candidate, "target": {"tag": "v0.9.5", "publisher": 40}}
        receipt = {"schema": "orbis.stock-adoption-rehearsal.v1", "mode": "keep",
                   "architecture": "amd64", "layout": "stock-private", "outcome": "orbis-installed",
                   "upstream": {"tag": "v4.12.0", "imageIndex": "sha256:" + "9" * 64, "cliSha256": "8" * 64},
                   "target": {"commit": candidate, **pair["target"]}}
        case = "stock-412-keep"
        with (
            patch.object(gate, "workflow", return_value={"head_sha": fixture}) as workflow,
            patch.object(gate, "receipt_artifact", return_value=receipt) as artifact,
        ):
            gate.download_stock_receipt(801, case, Path("."), pair)
            artifact.reset_mock()
            for received in (candidate, "9" * 40):
                with self.subTest(received=received), self.assertRaisesRegex(gate.Refused, "different candidate source"):
                    workflow.return_value = {"head_sha": received}
                    gate.download_stock_receipt(801, case, Path("."), pair)
            artifact.assert_not_called()

    def test_stable_stock_receipts_require_the_reviewed_source_for_each_case(self):
        candidate = "b85b21a9506e820487dc5036817a051e0d3ec223"
        installation = "81fed3697ee8d34f1563f9ed59b18f6b7684c0f0"
        rollback = "7586d6815b016e35e3071fb606dcb5cebfa4e4b9"
        pair = {"commit": candidate, "target": {"tag": "v0.9.14", "publisher": 40}}
        base = {"schema": "orbis.stock-adoption-rehearsal.v1", "architecture": "arm64",
                "upstream": {"tag": "v4.12.0", "imageIndex": "sha256:" + "9" * 64, "cliSha256": "8" * 64},
                "target": {"commit": candidate, **pair["target"]}}
        for case, mode, layout, outcome, expected, wrong in (
            ("stock-412-keep-arm64", "keep", "stock-private", "orbis-installed", installation, rollback),
            ("stock-412-fresh-arm64", "fresh", "shared-enrolled", "orbis-installed", installation, rollback),
            ("stock-412-fresh-rollback-arm64", "fresh", "shared-enrolled", "original-restored", rollback, installation),
        ):
            with self.subTest(case=case):
                receipt = {**base, "mode": mode, "layout": layout, "outcome": outcome}
                if outcome == "original-restored":
                    receipt["interruptedIntentSha256"] = "7" * 64
                with (
                    patch.object(gate, "workflow", return_value={"head_sha": expected}) as workflow,
                    patch.object(gate, "receipt_artifact", return_value=receipt) as artifact,
                ):
                    gate.download_stock_receipt(801, case, Path("."), pair)
                    artifact.assert_called_once()
                    artifact.reset_mock()
                    workflow.return_value = {"head_sha": wrong}
                    with self.assertRaisesRegex(gate.Refused, "different candidate source"):
                        gate.download_stock_receipt(801, case, Path("."), pair)
                    artifact.assert_not_called()

    def test_stable_promotion_sets_latest_and_rejects_an_older_candidate(self):
        env = dict(ENV, DRAFT_TARGET_TAG="v0.9.3")
        pair = seal(gate.SAME_RUNTIME, env=env)
        runs = dict.fromkeys(gate.STABLE_REQUIRED, 700)
        reader = Mock()
        for latest, order in (("v0.9.1", -1), ("v0.9.4", 1)):
            reader.PLAN.POLICY.version_order.side_effect = [-1, order]
            with (
                self.subTest(latest=latest),
                tempfile.TemporaryDirectory() as tmp,
                patch.dict(gate.os.environ, {"GITHUB_SHA": SOURCE, "GITHUB_REPOSITORY": gate.REPO,
                                             "GITHUB_REF": "refs/heads/main"}),
                patch.object(gate, "run", return_value=SOURCE.encode()),
                patch.object(gate, "gh", side_effect=[json.dumps({"object": {"sha": SOURCE}}),
                                                      json.dumps({"tag_name": latest}), b""]) as gh,
                patch.object(gate, "load_script", return_value=reader),
                patch.object(gate, "chosen_pair", return_value=pair),
                patch.object(gate, "release", side_effect=(False, True)),
            ):
                directory = Path(tmp)
                if order > 0:
                    with self.assertRaisesRegex(gate.Refused, "newer Stable"):
                        gate.promote(runs, None, directory / "output", directory)
                    self.assertEqual(gh.call_count, 2)
                else:
                    gate.promote(runs, None, directory / "output", directory)
                    self.assertEqual(gh.call_args.args,
                        ("release", "edit", "v0.9.3", "--repo", gate.REPO, "--draft=false", "--prerelease=false", "--latest=true"))

    def test_legacy_stable_finalization_uses_only_the_exact_already_public_installer(self):
        publication = gate.LEGACY_STABLE_INSTALLER_SOURCE
        discovery = gate.LEGACY_STABLE_INSTALLER_DISCOVERY_RUN
        target = gate.LEGACY_STABLE_INSTALLER_TARGET
        qualified = seal(gate.SAME_RUNTIME, env=dict(ENV, DRAFT_TARGET_TAG=target["tag"]))
        runs = dict.fromkeys(gate.STABLE_STOCK_REQUIRED, 700)
        reader = Mock()
        reader.PLAN.POLICY = gate.load_script("orbis-release-check").PLAN.POLICY
        for name, commit, identity, public_run in (
            ("exact", publication, target, discovery),
            ("other-source", SOURCE, target, discovery),
            ("other-version", publication, {**target, "tag": "v0.9.12"}, discovery),
            ("nightly", publication, {**target, "tag": "v0.9.14-beta.1"}, discovery),
            ("other-image", publication, {**target, "digest": "sha256:" + "1" * 64}, discovery),
            ("other-publisher", publication, {**target, "publisher": 1}, discovery),
            ("other-asset", publication, {**target, "assets": {**target["assets"], "install-orbis.py":
                                                               "sha256:" + "2" * 64}}, discovery),
            ("other-discovery", publication, target, discovery + 1),
            ("first-phase", publication, target, None),
        ):
            pair = {**qualified, "commit": commit, "target": identity,
                    "bridge": {**qualified["bridge"], "tag": "v0.9.11"}}
            with (
                self.subTest(name=name),
                tempfile.TemporaryDirectory() as tmp,
                patch.dict(gate.os.environ, {"GITHUB_SHA": SOURCE, "GITHUB_REPOSITORY": gate.REPO,
                                             "GITHUB_REF": "refs/heads/main"}),
                patch.object(gate, "run", return_value=SOURCE.encode()),
                patch.object(gate, "gh", side_effect=[json.dumps({"object": {"sha": SOURCE}}),
                                                      json.dumps({"tag_name": identity["tag"]})]) as gh,
                patch.object(gate, "load_script", return_value=reader),
                patch.object(gate, "chosen_pair", return_value=pair) as choose,
                patch.object(gate, "release", side_effect=(False, False)) as release,
            ):
                directory = Path(tmp)
                approval = directory / "approval.json"
                gate.promote(runs, public_run, directory / "output", directory, approval)
                choose.assert_called_once_with(runs, public_run, directory)
                self.assertEqual(release.call_args.args[:4], (
                    identity, commit, "4.12.0", None if public_run is None else False,
                ))
                self.assertEqual(release.call_args.kwargs, {"require_attestation": name != "exact"})
                self.assertTrue(all(call.args[0] == "api" for call in gh.call_args_list))
                if name == "exact":
                    self.assertEqual(json.loads(approval.read_bytes()), {
                        "schema": "orbis.installer-qualified-approval.v1", "tag": target["tag"],
                        "commit": publication, "digest": target["digest"],
                    })

    def test_legacy_stable_discovery_requires_the_exact_case_source_and_attempt(self):
        public_run = gate.LEGACY_STABLE_INSTALLER_DISCOVERY_RUN
        commit = gate.LEGACY_STABLE_INSTALLER_SOURCE
        receipt = seal(gate.SAME_RUNTIME_PUBLIC, env=dict(ENV, DRAFT_TARGET_TAG="v0.9.13"))
        for case, source, attempt in ((gate.SAME_RUNTIME, commit, 1), (gate.SAME_RUNTIME_PUBLIC, SOURCE, 1),
                                      (gate.SAME_RUNTIME_PUBLIC, commit, 2), (gate.SAME_RUNTIME_PUBLIC, commit, 1)):
            with (
                self.subTest(case=case, source=source, attempt=attempt),
                patch.object(gate, "workflow", return_value={"head_sha": source, "run_attempt": attempt}) as workflow,
                patch.object(gate, "receipt_artifact", return_value=receipt) as fetch,
            ):
                if (case, source, attempt) == (gate.SAME_RUNTIME_PUBLIC, commit, 1):
                    self.assertEqual(gate.download_receipt(public_run, case, Path(".")), receipt)
                    fetch.assert_called_once()
                else:
                    with self.assertRaisesRegex(gate.Refused, "original public Stable installer discovery"):
                        gate.download_receipt(public_run, case, Path("."))
                    fetch.assert_not_called()
                workflow.assert_called_once_with(public_run, gate.REHEARSAL_WORKFLOW)

    def test_existing_internal_drafts_cannot_advance_public_beta_promotion(self):
        releases = [[
            {"tag_name": "v0.9.14-beta.4", "draft": True, "prerelease": True},
            {"tag_name": "v0.9.13", "draft": False, "prerelease": False},
        ]]
        with patch.object(gate, "gh", return_value=json.dumps(releases)):
            gate.verify_next_beta_publication("v0.9.14-beta.1")
            with self.assertRaisesRegex(gate.Refused, "0.9.14 is Beta 1"):
                gate.verify_next_beta_publication("v0.9.14-beta.4")

    def test_public_sentinel_requires_the_pinned_package_and_reachable_signature(self):
        package = b"signed staged fixture"
        pin = {"version": "0.1.0-dev.56", "sha256": hashlib.sha256(package).hexdigest(), "sourceCommit": SOURCE}
        parser, reader = Mock(), Mock()
        parser.sentinel_identity.return_value = {"release": pin}
        signature = {"verificationMaterial": {"certificate": {}}, "dsseEnvelope": {"payload": "fixture"}}
        reader.read_url.return_value = package, {}
        reader.read_json.return_value = signature
        base = "https://github.com/twentylines/orbis-sentinel/releases/download/v0.1.0-dev.56/orbis-sentinel-0.1.0-dev.56.tar.gz"
        with patch.object(gate, "run", return_value=b"pinned source") as command, \
             patch.object(gate, "load_script", return_value=parser):
            gate.verify_public_sentinel(SOURCE, reader)
            command.assert_called_once_with("git", "show", f"{SOURCE}:scripts/orbis-sentinel-install.py")
            reader.read_url.assert_called_once_with(base, 72 * 1024 * 1024)
            reader.read_json.assert_called_once_with(base + ".sigstore.json", 4 * 1024 * 1024)
            for endpoint in (reader.read_url, reader.read_json):
                with self.subTest(endpoint=endpoint), patch.object(endpoint, "side_effect", HTTPError(base, 404, "", {}, None)):
                    with self.assertRaisesRegex(gate.Refused, "pinned Sentinel package and signature"):
                        gate.verify_public_sentinel(SOURCE, reader)
            reader.read_url.return_value = b"other bytes", {}
            with self.assertRaises(gate.Refused):
                gate.verify_public_sentinel(SOURCE, reader)
            reader.read_url.return_value = package, {}
            reader.read_json.return_value = {}
            with self.assertRaises(gate.Refused):
                gate.verify_public_sentinel(SOURCE, reader)

    def test_missing_public_sentinel_blocks_the_release_before_visibility_changes(self):
        runs = {case: run for run, case in enumerate(sorted(gate.SAME_RUNTIME_REQUIRED), 700)}
        pair = seal(gate.SAME_RUNTIME)
        pair["target"]["tag"] = "v0.9.14-beta.1"
        with tempfile.TemporaryDirectory() as tmp, \
             patch.dict(gate.os.environ, {"GITHUB_SHA": SOURCE, "GITHUB_REPOSITORY": gate.REPO,
                                          "GITHUB_REF": "refs/heads/main"}), \
             patch.object(gate, "run", return_value=SOURCE.encode()), \
             patch.object(gate, "gh") as gh, patch.object(gate, "chosen_pair", return_value=pair), \
             patch.object(gate, "release", side_effect=(False, True)), \
             patch.object(gate, "verify_public_sentinel", side_effect=gate.Refused("Sentinel unavailable")):
            directory = Path(tmp)
            with self.assertRaisesRegex(gate.Refused, "Sentinel unavailable"):
                gate.promote(runs, None, directory / "output", directory)
            gh.assert_not_called()

    def test_same_runtime_rollout_never_republishes_the_predecessor(self):
        runs = {case: run for run, case in enumerate(sorted(gate.SAME_RUNTIME_REQUIRED), 700)}
        pair = seal(gate.SAME_RUNTIME)
        reader = Mock()
        reader.PLAN.POLICY.version_order.return_value = -1
        for public_run in (None, 900):
            with self.subTest(public_run=public_run), tempfile.TemporaryDirectory() as tmp, \
                 patch.dict(gate.os.environ, {"GITHUB_SHA": SOURCE, "GITHUB_REPOSITORY": gate.REPO,
                                              "GITHUB_REF": "refs/heads/main"}), \
                 patch.object(gate, "run", return_value=SOURCE.encode()) as command, \
                 patch.object(gate, "gh", side_effect=[json.dumps({"object": {"sha": SOURCE}}), b""]) as gh, \
                 patch.object(gate, "load_script", return_value=reader), \
                 patch.object(gate, "chosen_pair", return_value=pair), \
                 patch.object(gate, "verify_next_beta_publication") as verify_beta, \
                 patch.object(gate, "release", side_effect=(False, public_run is None)) as release:
                directory = Path(tmp)
                approval = directory / "approval.json"
                output = directory / "output"
                gate.promote(runs, public_run, output, directory, approval)
                command.assert_any_call("git", "merge-base", "--is-ancestor", "2" * 40, SOURCE)
                self.assertEqual(release.call_args_list[0].args[:4], (pair["bridge"], "2" * 40, "4.12.0", False))
                self.assertEqual([call.kwargs for call in release.call_args_list], [{}, {"require_attestation": True}])
                self.assertIn("public_case=" + gate.SAME_RUNTIME_PUBLIC, output.read_text())
                if public_run is None:
                    verify_beta.assert_called_once_with(ENV["DRAFT_TARGET_TAG"])
                    self.assertEqual(gh.call_args.args[:3], ("release", "edit", ENV["DRAFT_TARGET_TAG"]))
                    self.assertFalse(approval.exists())
                else:
                    verify_beta.assert_not_called()
                    self.assertEqual(gh.call_count, 1)
                    self.assertEqual(json.loads(approval.read_text())["tag"], ENV["DRAFT_TARGET_TAG"])

    def test_already_public_release_requires_an_exact_public_readback(self):
        identity = seal("adopted-layout-updates")["target"]
        manifest = "qualified-release-manifest.json"
        image = f"ghcr.io/{gate.REPO}"
        value = {"tag": identity["tag"], "commit": SOURCE, "digest": identity["digest"],
                 "runtipiCompatibility": "4.12.0", "image": image}
        body = json.dumps(value).encode()
        identity["assets"][manifest] = f"sha256:{hashlib.sha256(body).hexdigest()}"
        metadata = {"tagName": identity["tag"], "isDraft": False, "isPrerelease": True,
                    "assets": [{"name": name, "size": len(body) if name == manifest else 10, "digest": digest}
                               for name, digest in identity["assets"].items()]}
        reader = Mock()
        reader.git_tag_commit.return_value = SOURCE
        reader.PLAN.validate_manifest.side_effect = lambda raw: raw

        with tempfile.TemporaryDirectory() as tmp:
            for label, change in (("matching", {}), ("other-commit", {"commit": "2" * 40}),
                                  ("other-base", {"runtipiCompatibility": "4.10.1"})):
                directory = Path(tmp) / label
                reader.check.return_value = {"commit": SOURCE, "image": f"{image}@{identity['digest']}",
                                             "runtipiCompatibility": "4.12.0", **change}

                def github(*arguments):
                    if arguments[:2] == ("release", "view"):
                        return json.dumps(metadata)
                    self.assertEqual(arguments[:2], ("release", "download"))
                    (directory / manifest).write_bytes(body)

                with self.subTest(case=label), patch.object(gate, "gh", side_effect=github), \
                     patch.object(gate, "workflow", return_value={"head_sha": SOURCE}):
                    if not change:
                        self.assertIs(gate.release(identity, SOURCE, "4.12.0", None, directory, reader), False)
                    else:
                        with self.assertRaisesRegex(gate.Refused, "Public release readback"):
                            gate.release(identity, SOURCE, "4.12.0", None, directory, reader)

    def test_rehearsed_assets_without_a_verified_attestation_are_ineligible(self):
        identity = seal("adopted-layout-updates")["target"]
        manifest = "qualified-release-manifest.json"
        value = {"tag": identity["tag"], "commit": SOURCE, "digest": identity["digest"],
                 "runtipiCompatibility": "4.12.0", "image": f"ghcr.io/{gate.REPO}"}
        body = json.dumps(value).encode()
        identity["assets"][manifest] = f"sha256:{hashlib.sha256(body).hexdigest()}"
        metadata = {"tagName": identity["tag"], "isDraft": True, "isPrerelease": True,
                    "assets": [{"name": name, "size": len(body) if name == manifest else 10, "digest": digest}
                               for name, digest in identity["assets"].items()]}
        reader = Mock()
        reader.git_tag_commit.return_value = SOURCE
        reader.PLAN.validate_manifest.side_effect = lambda raw: raw
        publication = {"head_sha": SOURCE, "run_attempt": 2}
        with tempfile.TemporaryDirectory() as tmp:
            directory = Path(tmp) / "candidate"

            def github(*arguments):
                if arguments[:2] == ("release", "view"):
                    return json.dumps(metadata)
                self.assertEqual(arguments[:2], ("release", "download"))
                (directory / manifest).write_bytes(body)

            with patch.object(gate, "gh", side_effect=github), patch.object(gate, "workflow", return_value=publication):
                for valid in (False, True):
                    directory = Path(tmp) / str(valid)
                    loader = Mock()
                    verifier = Mock()
                    loader.loader.exec_module.side_effect = lambda _: None
                    if not valid:
                        verifier.verify_published.side_effect = ValueError("missing")
                    with (patch.object(gate, "spec_from_file_location", return_value=loader),
                          patch.object(gate, "module_from_spec", return_value=verifier)):
                        if valid:
                            self.assertTrue(gate.release(identity, SOURCE, "4.12.0", True, directory, reader,
                                                         require_attestation=True))
                        else:
                            with self.assertRaisesRegex(gate.Refused, "Core publisher attestation"):
                                gate.release(identity, SOURCE, "4.12.0", True, directory, reader,
                                             require_attestation=True)
                    verifier.verify_published.assert_called_once_with(
                        directory / manifest,
                        {name: {"sha256": digest.removeprefix("sha256:")} for name, digest in identity["assets"].items()},
                        SOURCE, str(identity["publisher"]), publication)

    def test_moved_main_refuses_publication_even_after_all_rehearsals_pass(self):
        reader = Mock()
        reader.PLAN.POLICY.version_order.return_value = -1
        with patch.dict(gate.os.environ, {"GITHUB_SHA": SOURCE, "GITHUB_REPOSITORY": gate.REPO,
                                          "GITHUB_REF": "refs/heads/main"}), \
             patch.object(gate, "run", return_value=SOURCE.encode()), \
             patch.object(gate, "gh", return_value=json.dumps({"object": {"sha": "2" * 40}})) as gh, \
             patch.object(gate, "load_script", return_value=reader), \
             patch.object(gate, "chosen_pair", return_value=seal("adopted-layout-updates")), \
             patch.object(gate, "release"), self.assertRaises(gate.Refused):
            gate.promote(RUNS, None, Path("."), Path("."))
        self.assertEqual(gh.call_count, 1)
        self.assertEqual(gh.call_args.args[0], "api")


class InstalledNetworkIsolationTest(unittest.TestCase):
    def test_native_bridge_matches_controller_and_protects_management_ports(self):
        network = "runtipi_tipi_core_network"
        identifier = "b" * 64
        peers = {"runtipi-db", "runtipi-queue", "runtipi"}
        for reason in (None, "foreign-peer", "wrong-network-id", "published-port", "proxy-on-private", "app-bridge-lost"):
            with self.subTest(reason=reason):
                bridge = {"Name": network, "Id": identifier, "Driver": "bridge", "Scope": "local", "Internal": True,
                          "Containers": {name: {"Name": name} for name in peers}}
                settings = {name: {"Networks": {network: {"NetworkID": identifier}}, "Ports": None} for name in peers}
                settings["runtipi-db"]["Ports"] = {"5432/tcp": None}
                settings["runtipi"]["Networks"]["existing-app-bridge"] = {"NetworkID": "c" * 64}
                settings["runtipi-reverse-proxy"] = {"Networks": {"existing-app-bridge": {}}, "Ports": {}}
                if reason == "foreign-peer":
                    bridge["Containers"]["app"] = {"Name": "app"}
                elif reason == "wrong-network-id":
                    settings["runtipi-db"]["Networks"][network]["NetworkID"] = "e" * 64
                elif reason == "published-port":
                    settings["runtipi-db"]["Ports"]["5432/tcp"] = [{"HostIp": "0.0.0.0", "HostPort": "5432"}]
                elif reason == "proxy-on-private":
                    settings["runtipi-reverse-proxy"]["Networks"][network] = {}
                elif reason == "app-bridge-lost":
                    del settings["runtipi"]["Networks"]["existing-app-bridge"]

                def engine(arguments, **_):
                    return json.dumps([bridge]) if "network" in arguments else json.dumps(settings[arguments[-1]])

                with (patch.object(runtime, "run", side_effect=engine),
                      patch.object(runtime, "load", return_value=Mock(CORE_NETWORK=network))):
                    if reason is None:
                        runtime.verify_internal_network()
                    else:
                        with self.assertRaises(runtime.Refused):
                            runtime.verify_internal_network()


class InstalledUpdateEvidenceTest(unittest.TestCase):
    def test_handoff_probe_samples_only_the_bound_ephemeral_container_and_waits_for_absence(self):
        job = "12345678-1234-4234-8234-123456789abc"
        marker = "a" * 64 + " true true no 0 " + job + " handoff"
        name = "orbis-retained-" + job + "-handoff"
        with patch.object(runtime, "run", return_value=marker) as run:
            self.assertTrue(runtime.sample_update_handoff(job))
            self.assertEqual(run.call_args.args[0][-1], name)
            self.assertNotIn(".Config.Env", run.call_args.args[0][-2])
        for bad in (marker.replace("true true", "true false"), marker.replace("no 0", "no 1"),
                    marker.replace(job, "elsewhere"), marker.replace("handoff", "responder")):
            with patch.object(runtime, "run", return_value=bad):
                self.assertFalse(runtime.sample_update_handoff(job))
        with patch.object(runtime, "run", side_effect=["a" * 64, ""]) as run, patch.object(runtime.time, "sleep"):
            runtime.verify_update_handoff_removed(job)
            self.assertEqual(run.call_count, 2)
            self.assertEqual(run.call_args.args[0][-3], "name=^/" + name + "$")
        with (patch.object(runtime, "run", return_value="a" * 64), patch.object(runtime.time, "sleep"),
              patch.object(runtime.time, "monotonic", side_effect=[0, 1, 21])):
            with self.assertRaisesRegex(runtime.Refused, "temporary-update-responder-still-present"):
                runtime.verify_update_handoff_removed(job)

    def test_document_probe_rejects_error_pages_and_mismatched_update_operations(self):
        operation = "12345678-1234-4234-8234-123456789abc"
        target = "v0.9.14"
        binding = f'<main data-job-id="{operation}" data-target-tag="{target}">'.encode("ascii")
        update = {"Content-Type": "text/html; charset=utf-8", "X-Orbis-Update": "1", "Cache-Control": "no-store"}
        current = {**update, "X-Orbis-Update-Job": operation, "X-Orbis-Update-Target": target}
        page = binding.replace(b"<main ", b'<!doctype html>\n<html lang="en" ') + b"<head></head><body></body></html>"
        for status, headers, body, expected in (
            (200, current, page, "maintenance"),
            (200, update, page, "invalid"),
            (200, current, page.replace(operation.encode(), b"wrong"), "invalid"),
            (200, current, page.replace(target.encode(), b"wrong"), "invalid"),
            (200, {**current, "X-Orbis-Update-Target": "v0.9.15"}, page, "invalid"),
            (200, {**current, "X-Orbis-Update-Job": "wrong"}, page, "invalid"),
            (200, current, page + bytes(65536), "invalid"),
            (200, update, b"<!doctype html>" + binding, "maintenance"),
            (200, update, binding.replace(b"v0.9.14", b"v0.9.15"), "invalid"),
            (200, update, binding.replace(operation.encode("ascii"), b"unrelated"), "invalid"),
            (502, update, binding, "invalid"),
            (200, {**update, "Cache-Control": "public"}, binding, "invalid"),
            (200, {**update, "Content-Type": "application/json"}, binding, "invalid"),
            (200, {"Content-Type": "text/html"}, b"<!DOCTYPE html><html>", "application"),
            (200, {"Content-Type": "text/html"}, b"Service unavailable", "invalid"),
        ):
            with self.subTest(expected=expected, status=status, headers=headers), patch.object(runtime, "HTTPConnection") as connect:
                client = connect.return_value
                response = client.getresponse.return_value
                response.status = status
                response.getheader.side_effect = headers.get
                response.read.side_effect = lambda size: body[:size]
                self.assertEqual(runtime.sample_reload_document("/updates", operation, target), expected)
                client.request.assert_called_once_with("GET", "/updates",
                                                      headers={"Accept": "text/html", "Cache-Control": "no-cache"})
                client.close.assert_called_once()

    def test_sampler_retains_full_protocol_and_rejects_invalid_progress(self):
        validate = runtime.load("orbis-host-sentinel-observer").validate_progress
        operation = "12345678-1234-4234-8234-123456789abc"
        target = "v0.9.14"
        job = {"id": operation, "targetTag": target, "state": "running"}
        phases = (None, "preparing", "downloading", "updating-sentinel", "updating-host",
                  "installing", "restarting", "starting", "verifying", "recovering")
        with patch.object(runtime, "run", return_value="42"), patch.object(runtime, "http") as http:
            for phase in phases:
                with self.subTest(phase=phase):
                    http.return_value = ({"version": 1, "job": {**job, "phase": phase}}, [])
                    self.assertEqual(runtime.sample_progress(target, validate), ("42", (operation, phase), None))

            download = {"schema": "orbis.download-progress.v1", "phase": "downloading", "currentBytes": 18, "totalBytes": 42,
                        "totalKnown": True, "alreadyCached": False, "layersComplete": 1, "layersTotal": 2, "updatedAt": 1200}
            running = {**job, "phase": "downloading", "download": download}
            http.return_value = ({"version": 1, "job": running}, [])
            self.assertEqual(runtime.sample_progress(target, validate), ("42", (operation, "downloading"), None))
            self.assertEqual(runtime.sample_progress("v0.9.15", validate), ("42", None, "no-matching-job"))
            for invalid in ({**job, "phase": "other"}, {**job, "phase": None, "unexpected": True},
                            {**running, "download": {**download, "currentBytes": 43}}):
                http.return_value = ({"version": 1, "job": invalid}, [])
                self.assertEqual(runtime.sample_progress(target, validate), (None, None, "unverified-progress-response"))

    def test_sequential_install_requires_the_exact_observed_sentinel_release(self):
        previous = {"sourceCommit": "1" * 40, "sha256": "a" * 64, "version": "0.1.0-dev.27"}
        target = {"sourceCommit": "2" * 40, "sha256": "b" * 64, "version": "0.1.0-dev.28"}
        journal = {
            "staged": {"original": {"sentinel": {"release": previous}}},
            "sentinel-intent": {}, "sentinel-ready": {"observed": {"release": target}},
            "integration-ready": {"observed": {"release": target}},
            "host-intent": {}, "host-ready": {"collector": {"release": target}},
            "core-intent": {}, "core-ready": {}, "complete": {"sentinel": {"release": target}},
        }
        runtime.verify_component_order(journal, previous, target)
        with self.assertRaisesRegex(runtime.Refused, "installed-component-order-refused"):
            runtime.verify_component_order({key: value for key, value in journal.items() if key != "sentinel-ready"}, previous, target)
        with self.assertRaisesRegex(runtime.Refused, "installed-component-order-refused"):
            runtime.verify_component_order({"core-intent": journal["core-intent"], **journal}, previous, target)
        with self.assertRaisesRegex(runtime.Refused, "installed-component-release-refused"):
            runtime.verify_component_order({**journal, "sentinel-ready": {"observed": {"release": {**target, "sha256": "0" * 64}}}},
                                           previous, target)
        with self.assertRaisesRegex(runtime.Refused, "installed-component-release-refused"):
            runtime.verify_component_order(journal, target, target)


class StockRollbackExtractionTest(unittest.TestCase):
    def test_signed_extraction_accepts_both_installer_workspace_layouts(self):
        rollback = runtime.load("orbis-official-stock-rollback", Path(runtime.__file__).parent)
        target = ("v0.9.14", SOURCE, "sha256:" + "b" * 64)
        selection = b"verified selection"
        execution = b"verified execution"
        core = dict(zip(("tag", "commit", "digest"), target))
        manifest = json.dumps(core).encode()
        fingerprint = runtime.sha(selection)
        result = {"schema": rollback.EXPECTED_GUIDED, "selectionSha256": fingerprint,
                  "executionSha256": runtime.sha(execution), "coreSha256": runtime.sha(manifest), "core": core}
        reader = Mock(directory=nullcontext, read_file=lambda path, *args, **kwargs: path.read_bytes(), decoded=json.loads)
        fixture = Mock(run=Mock(return_value=json.dumps(result)), load=Mock(return_value=reader), sha=runtime.sha,
                       require=runtime.require, Refused=runtime.Refused)
        source = b"authenticated installer source"
        source_name = "scripts/orbis-install-replace.py"
        release = ("install-orbis.py", [], {source_name: (len(source), runtime.sha(source))})
        verified_slot = f"release-{fingerprint}"
        for workspace, nesting, extra, accepted in (
            (f"{target[0]}-abcd1234", (), False, True),
            (verified_slot, ("selection",), False, True),
            ("release-" + "0" * 64, ("selection",), False, False),
            (verified_slot, ("selection",), True, False),
        ):
            with self.subTest(workspace=workspace, extra=extra), tempfile.TemporaryDirectory() as temporary:
                workdir = Path(temporary)
                slot = workdir / "custody" / workspace
                root = slot.joinpath(*nesting)
                (root / "scripts").mkdir(parents=True)
                for name, data in (("installer-source-selection.json", selection), ("installer-source-execution.json", execution),
                                   ("release-manifest.json", manifest), (source_name, source)):
                    (root / name).write_bytes(data)
                if extra:
                    (slot / "unexpected").mkdir()
                if accepted:
                    self.assertEqual(rollback.verify_extraction(fixture, target, release, workdir, "stable"), root)
                else:
                    with self.assertRaisesRegex(runtime.Refused, "stock-rollback-extraction-refused"):
                        rollback.verify_extraction(fixture, target, release, workdir, "stable")


class DraftSentinelReplayTest(unittest.TestCase):
    def setUp(self):
        harness = Path(runtime.__file__).parent
        self.pair = runtime.load("orbis-official-draft-pair", harness)
        self.transport = runtime.load("orbis-official-draft-transport", harness)
        self.pin = {"version": "0.1.0-dev.31", "sourceCommit": SOURCE, "sha256": "a" * 64}
        self.temporary = tempfile.TemporaryDirectory()
        self.addCleanup(self.temporary.cleanup)
        self.root = Path(self.temporary.name).resolve() / "sentinel"

    def test_rehearsal_uses_the_pinned_snapshot_only_for_a_strict_predecessor(self):
        policy = runtime.load("orbis-release-watermark")
        checkout = self.root
        edges = {("source", policy.ARCHIVE_TIP), (policy.SNAPSHOT_ROOT, "target")}

        def git(args, **options):
            self.assertEqual(args[:-2], ["/usr/bin/git", "-c", f"safe.directory={checkout}", "merge-base", "--is-ancestor"])
            self.assertTrue(options["check"])
            self.assertEqual(options["cwd"], checkout)
            if tuple(args[-2:]) not in edges:
                raise subprocess.CalledProcessError(1, args)

        with patch.object(subprocess, "run", side_effect=git):
            self.assertTrue(self.pair.released_predecessor(runtime, checkout, "source", "target"))
            self.assertFalse(self.pair.released_predecessor(runtime, checkout, "other", "target"))
            self.assertFalse(self.pair.released_predecessor(runtime, checkout, "source", "other"))
            self.assertFalse(self.pair.released_predecessor(runtime, checkout, "target", "target"))

    def test_staged_installer_is_limited_to_disposable_beta_cases(self):
        environment = {**ENV, "DRAFT_BRIDGE_TAG": "v0.9.13", "DRAFT_TARGET_TAG": "v0.9.14-beta.1",
                       "DRAFT_STAGED_TARGET": "true"}
        for case in (gate.SAME_RUNTIME, self.pair.LOCAL_RECOVERY_FRESH, gate.NIGHTLY_FRESH_RESTORE,
                     "stock-412-keep", "stock-412-fresh", "stock-412-fresh-rollback"):
            with self.subTest(case=case):
                self.assertEqual(self.pair.selection({**environment, "DRAFT_UPGRADE_CASE": case})[1],
                                 (("v0.9.13", "4.12.0", 20), ("v0.9.14-beta.1", "4.12.0", 21)))
        for changes in ({"DRAFT_UPGRADE_CASE": gate.SAME_RUNTIME_PUBLIC},
                        {"DRAFT_UPGRADE_CASE": runtime.PUBLIC_DISCOVERY_CASE},
                        {"DRAFT_UPGRADE_CASE": gate.STABLE_FRESH}, {"DRAFT_TARGET_TAG": "v0.9.14-rc.1"},
                        {"DRAFT_TARGET_TAG": "v0.9.14"}, {"DRAFT_STAGED_TARGET": "yes"}):
            with self.subTest(changes=changes), self.assertRaisesRegex(ValueError, "draft-selection-refused"):
                self.pair.selection({**environment, "DRAFT_UPGRADE_CASE": gate.SAME_RUNTIME, **changes})

    def test_draft_acquisition_keeps_provider_status_and_redacts_exception_details(self):
        error = HTTPError('https://fixture.invalid/private-url', 503, 'private message', {}, None)
        output = StringIO()
        with (patch.object(runtime.sys, 'argv', ['fixture', '--acquire-drafts']),
              patch.object(runtime, 'load', side_effect=error), redirect_stdout(output)):
            self.assertEqual(runtime.main(), 1)
        result = json.loads(output.getvalue())
        self.assertEqual(result['error'], 'draft-acquisition-refused')
        self.assertEqual(result['failureKind'], 'HTTPError')
        self.assertEqual(result['httpStatus'], 503)
        self.assertRegex(result['failureSite'], r'^orbis-official-upgrade-runtime\.py:[0-9]+$')
        self.assertNotIn('private', output.getvalue())

    def test_staged_assets_require_exact_run_archive_and_publisher_before_replay(self):
        run, attempt, artifact_id = 21, 2, 39
        tag = "v0.9.14-beta.1"
        names = set(runtime.ASSETS) - {runtime.CORE_MANIFEST} | {runtime.QUALIFIED_CORE_MANIFEST}
        publication = {"id": run, "run_attempt": attempt, "head_branch": "main", "head_sha": SOURCE,
                       "head_repository": {"id": 11, "full_name": runtime.REPO}}
        reader = runtime.load("orbis-release-check")
        publisher = runtime.load("orbis-core-publisher", runtime.SCRIPTS.parent / ".github" / "scripts")
        for failure in (None, "workflow", "expired", "archive-digest", "members", "attestation"):
            with self.subTest(failure=failure), tempfile.TemporaryDirectory(dir=self.temporary.name) as folder:
                directory = Path(folder)
                stream = BytesIO()
                with ZipFile(stream, "w") as archive:
                    for name in sorted(names):
                        archive.writestr(name, name.encode())
                    if failure == "members":
                        archive.writestr("../unexpected", b"fixture")
                raw = stream.getvalue()
                name = f"orbis-signed-rehearsal-{run}-{attempt}"
                item = {"id": artifact_id, "name": name, "size_in_bytes": len(raw),
                        "digest": "sha256:" + (("b" * 64) if failure == "archive-digest" else runtime.sha(raw)),
                        "expired": failure == "expired", "workflow_run": {
                            "id": run, "head_branch": "main", "head_sha": "b" * 40 if failure == "workflow" else SOURCE,
                            "head_repository_id": 11, "repository_id": 11,
                        }}
                gh = Mock(side_effect=[json.dumps({"total_count": 1, "artifacts": [item]}).encode(), raw])
                fixture = Mock(wraps=runtime)
                fixture.ASSETS, fixture.SCRIPTS = runtime.ASSETS, runtime.SCRIPTS
                fixture.CORE_MANIFEST, fixture.QUALIFIED_CORE_MANIFEST = runtime.CORE_MANIFEST, runtime.QUALIFIED_CORE_MANIFEST
                fixture.load.return_value = publisher
                refusal = ValueError("fixture attestation refused") if failure == "attestation" else None
                with patch.object(publisher, "verify_published", side_effect=refusal) as attestation:
                    if failure:
                        with self.assertRaisesRegex(ValueError, "staged-artifact|fixture attestation"):
                            self.pair.acquire_staged_target(fixture, reader, gh, directory, tag, publication, SOURCE, run)
                        self.assertFalse((directory / "ref.json").exists())
                        self.assertEqual(attestation.call_count, int(failure == "attestation"))
                    else:
                        assets = self.pair.acquire_staged_target(fixture, reader, gh, directory, tag, publication, SOURCE, run)
                        self.assertEqual({entry["name"] for entry in assets}, names)
                        self.assertEqual(reader.tag_commit(json.loads((directory / "ref.json").read_bytes())), SOURCE)
                        attestation.assert_called_once_with(directory / runtime.QUALIFIED_CORE_MANIFEST,
                            {asset: {"sha256": runtime.sha(asset.encode())} for asset in names}, SOURCE, str(run), publication)
                gh.assert_any_call("api", f"repos/{runtime.REPO}/actions/runs/{run}/artifacts?name={name}", limit=65536)

    def test_local_recovery_fresh_rehearsal_accepts_beta_without_changing_stable_gates(self):
        environment = {**ENV, "DRAFT_BRIDGE_TAG": "v0.9.13", "DRAFT_TARGET_TAG": "v0.9.15-beta.1"}
        case = self.pair.LOCAL_RECOVERY_FRESH
        commit, selections = self.pair.selection({**environment, "DRAFT_UPGRADE_CASE": case})
        self.assertEqual(commit, SOURCE)
        self.assertEqual(selections, (("v0.9.13", "4.12.0", 20), ("v0.9.15-beta.1", "4.12.0", 21)))
        with self.assertRaisesRegex(ValueError, "draft-selection-refused"):
            self.pair.selection({**environment, "DRAFT_UPGRADE_CASE": gate.STABLE_FRESH})
        self.assertNotIn(case, gate.CASES)
        self.assertNotIn(case, gate.STABLE_STOCK_REQUIRED)

    def test_nightly_fresh_restore_acquires_only_prerelease_targets(self):
        case = gate.NIGHTLY_FRESH_RESTORE
        environment = {**ENV, "DRAFT_BRIDGE_TAG": "v0.9.13", "DRAFT_UPGRADE_CASE": case}
        for tag in ("v0.9.14-beta.1", "v0.9.14-rc.1"):
            with self.subTest(tag=tag):
                self.assertEqual(self.pair.selection({**environment, "DRAFT_TARGET_TAG": tag})[1],
                                 (("v0.9.13", "4.12.0", 20), (tag, "4.12.0", 21)))
        with self.assertRaisesRegex(ValueError, "draft-selection-refused"):
            self.pair.selection({**environment, "DRAFT_TARGET_TAG": "v0.9.14"})
        self.assertNotIn(case, gate.STABLE_REQUIRED)
        self.assertNotIn(case, gate.REQUIRED_CASES)

    def test_rehearsal_acquisition_and_transport_accept_the_golden_candidate(self):
        tag = "v0.9.14-rc.1"
        environment = {**ENV, "DRAFT_BRIDGE_TAG": "v0.9.13", "DRAFT_TARGET_TAG": tag,
                       "DRAFT_UPGRADE_CASE": gate.SAME_RUNTIME}
        self.assertEqual(self.pair.selection(environment)[1][1], (tag, "4.12.0", 21))
        self.assertIsNotNone(self.transport.TAG.fullmatch(tag))
        for invalid in ("v0.9.14-GC", "v0.9.14-rc", tag + "/install-orbis.py"):
            with self.subTest(tag=invalid), self.assertRaisesRegex(ValueError, "draft-selection-refused"):
                self.pair.selection({**environment, "DRAFT_TARGET_TAG": invalid})
            self.assertIsNone(self.transport.TAG.fullmatch(invalid))

    def test_only_the_two_exact_sentinel_assets_are_replayed_read_only(self):
        self.root.mkdir(mode=0o700)
        archive = self.transport.sentinel_asset_name(self.pin)
        for name, value in (("pin.json", json.dumps(self.pin)), (archive, "archive"),
                            (archive + ".sigstore.json", "signature")):
            path = self.root / name
            path.write_text(value)
            path.chmod(0o600)
        routes = self.transport.sentinel_routes(self.root)
        exact = f"https://github.com/twentylines/orbis-sentinel/releases/download/v0.1.0-dev.31/{archive}"
        self.assertEqual(set(routes), {exact, exact + ".sigstore.json"})
        origin = Mock(return_value="live origin")
        replay = self.transport.replay(origin, routes)
        with replay(exact) as archive_response, replay(exact + ".sigstore.json") as bundle_response:
            self.assertEqual(archive_response.read(), b"archive")
            self.assertEqual(bundle_response.read(), b"signature")
        self.assertEqual(replay(exact + ".sha256"), "live origin")
        with self.assertRaises(HTTPError) as rejected:
            replay(Request(exact, method="POST"))
        self.assertEqual(rejected.exception.code, 405)
        with self.assertRaises(ValueError):
            self.transport.sentinel_asset_name({**self.pin, "version": "../package"})

    def test_rate_limited_public_sentinel_metadata_retries_without_forwarding_credential(self):
        url = "https://api.github.com/repos/twentylines/orbis-sentinel/actions/runs/20"
        rejected = HTTPError(url, 403, "fixture rate limit", {}, BytesIO())
        publisher = self.publisher(path=".github/workflows/unrelated.yml")

        def open_request(request, timeout):
            self.assertEqual((request.full_url, timeout), (url, 25))
            if request.get_header("Authorization") is None:
                raise rejected
            self.assertEqual(request.unredirected_hdrs["Authorization"], "Bearer fixture")
            self.assertNotIn("Authorization", request.headers)
            return self.response(publisher)

        with patch.object(self.pair, "urlopen", side_effect=open_request) as provider, \
                patch.object(self.pair.subprocess, "run") as command, \
                self.assertRaisesRegex(runtime.Refused, "sentinel-preview-publisher-refused"):
            self.pair.acquire_sentinel(runtime, self.transport, self.root, self.pin, "20", api_token="fixture")
        self.assertEqual(provider.call_count, 2)
        command.assert_not_called()
        self.assertFalse(self.root.exists())

    def test_sentinel_metadata_keeps_other_provider_failures_terminal(self):
        url = "https://api.github.com/repos/twentylines/orbis-sentinel/actions/runs/20"
        rejected = HTTPError(url, 404, "fixture missing", {}, BytesIO())
        with patch.object(self.pair, "urlopen", side_effect=rejected) as provider, self.assertRaises(HTTPError):
            self.pair.acquire_sentinel(runtime, self.transport, self.root, self.pin, "20", api_token="fixture")
        rejected.close()
        provider.assert_called_once()
        self.assertFalse(self.root.exists())

    def test_wrong_package_workflow_cannot_provide_draft_bytes(self):
        publisher = self.publisher(path=".github/workflows/unrelated.yml")
        with patch.object(self.pair, "urlopen", return_value=self.response(publisher)), \
                patch.object(self.pair.subprocess, "run") as command, \
                self.assertRaisesRegex(runtime.Refused, "sentinel-preview-publisher-refused"):
            self.pair.acquire_sentinel(runtime, self.transport, self.root, self.pin, "20")
        command.assert_not_called()
        self.assertFalse(self.root.exists())

    def test_reported_download_accepts_replayed_sentinel_response(self):
        self.root.mkdir(mode=0o700)
        archive = self.transport.sentinel_asset_name(self.pin)
        body = b"signed package"
        source = self.root / archive
        source.write_bytes(body)
        source.chmod(0o600)
        address = f"https://github.com/twentylines/orbis-sentinel/releases/download/v{self.pin['version']}/{archive}"
        origin = Mock(side_effect=AssertionError("The private draft should be served by the replay"))
        replay = self.transport.replay(origin, {address: (source, len(body))})
        reports = []
        downloader = runtime.load("orbis-sentinel-install").DOWNLOAD
        with tempfile.TemporaryFile(dir=self.root) as destination, patch("urllib.request.urlopen", replay), \
                patch("sys.argv", ["download", address, str(destination.fileno()), str(len(body)), "0",
                                   hashlib.sha256(body).hexdigest()]):
            exec(downloader, {"_download_report": reports.append})
            destination.seek(0)
            self.assertEqual(destination.read(), body)
        self.assertEqual(reports[0], [0, len(body)])
        self.assertEqual(reports[-1], [len(body), len(body)])
        origin.assert_not_called()

    def test_signed_bundle_must_be_from_the_accepted_run_attempt(self):
        invocation = "https://github.com/twentylines/orbis-sentinel/actions/runs/20/attempts/1"
        statement = {"predicate": {"runDetails": {"metadata": {"invocationId": invocation}}}}
        bundle = {"dsseEnvelope": {"payload": b64encode(json.dumps(statement).encode()).decode()}}
        responses = [self.response(self.publisher(run_attempt=2)), self.response({"attestations": [{"bundle": bundle}]})]
        with patch.object(self.pair, "urlopen", side_effect=responses), \
                patch.object(self.pair.subprocess, "run") as command, \
                self.assertRaisesRegex(runtime.Refused, "sentinel-preview-attestation-refused"):
            self.pair.acquire_sentinel(runtime, self.transport, self.root, self.pin, "20")
        command.assert_not_called()
        self.assertFalse(self.root.exists())

    def test_public_installed_flow_rejects_a_sentinel_replay_request(self):
        for case in (runtime.SAME_RUNTIME_PUBLIC, runtime.PUBLIC_DISCOVERY_CASE):
            environment = dict(ENV, GITHUB_ACTIONS="true", RUNNER_ENVIRONMENT="github-hosted",
                               GITHUB_REPOSITORY=self.pair.REPO, GITHUB_REF="refs/heads/main",
                               GH_TOKEN="fixture", DRAFT_UPGRADE_CASE=case, DRAFT_SENTINEL_PACKAGE_RUN="20")
            with self.subTest(case=case), patch.object(self.pair.os, "getuid", return_value=0), \
                    patch.object(self.pair.os, "geteuid", return_value=0), \
                    patch.object(runtime, "WORK", self.root / "work"), patch.object(runtime, "HOST", self.root / "host"), \
                    self.assertRaisesRegex(runtime.Refused, "sentinel-preview-draft-scope-refused"):
                self.pair.acquire(runtime, environment)

    def publisher(self, **changes):
        return {"id": 20, "head_sha": SOURCE, "head_repository": {"full_name": self.transport.SENTINEL_REPO},
                "head_branch": "main", "status": "completed", "conclusion": "success", "event": "push",
                "path": ".github/workflows/package.yml", "run_attempt": 1, **changes}

    def response(self, value):
        return BytesIO(json.dumps(value).encode())


if __name__ == "__main__":
    unittest.main()
