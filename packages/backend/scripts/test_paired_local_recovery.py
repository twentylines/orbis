import base64
from contextlib import contextmanager
import importlib.util
from io import BytesIO
import json
import os
from pathlib import Path
import sys
from tempfile import TemporaryDirectory
from types import SimpleNamespace
import unittest
from unittest.mock import Mock, patch

HERE = Path(__file__).resolve().parent
spec = importlib.util.spec_from_file_location('paired_local_recovery', HERE / 'orbis-official-paired-local-recovery.py')
paired = importlib.util.module_from_spec(spec)
sys.modules[spec.name] = paired
spec.loader.exec_module(paired)
guard_spec = importlib.util.spec_from_file_location('local_recovery_guard', HERE / 'orbis-official-local-recovery.py')
guard = importlib.util.module_from_spec(guard_spec)
guard_spec.loader.exec_module(guard)
store_spec = importlib.util.spec_from_file_location('paired_store_fixture', HERE / 'orbis-official-store-cli.py')
store = importlib.util.module_from_spec(store_spec)
store_spec.loader.exec_module(store)


class Refused(ValueError):
    def __init__(self, reason, **evidence):
        super().__init__(reason)
        self.evidence = evidence


def require(condition, reason):
    if not condition:
        raise Refused(reason)


def token(number):
    return base64.urlsafe_b64encode(bytes([number]) * 32).decode().rstrip('=')


KEY = 'orbis-recovery-' + token(5)
BINDING = token(1)
SESSION = token(2)
CSRF = token(3)
CHALLENGE = token(4)
NEW_BINDING = token(6)
LEAF = 'f' * 64
VERSION = '0.1.0-dev.33'
RUNTIME = SimpleNamespace(require=require, Refused=Refused)


class OutageInventoryTests(unittest.TestCase):
    def test_accepts_only_core_and_verified_console_and_tracks_all_pids(self):
        core = ['/runtipi', '/runtipi-db', '/runtipi-queue', '/runtipi-reverse-proxy']
        runtime = SimpleNamespace(require=require, DOCKER=['docker'], run=Mock(), load=Mock())
        verify = runtime.load.return_value._fixture_console

        def inventory(names):
            runtime.run.side_effect = [f'{name} {pid}' for pid, name in enumerate(names, 10)]
            return guard._outage_pids(runtime, {str(i) * 64 for i in range(len(names))})

        self.assertEqual(len(inventory(core)), 4)
        self.assertEqual(len(inventory(['/runtipi', '/runtipi-db', '/runtipi-reverse-proxy'])), 3)
        for names in (core + ['/other'], core + ['/runtipi'], core[1:] + ['/orbis-sentinel-console']):
            with self.assertRaises(Refused):
                inventory(names)
        verify.assert_not_called()
        self.assertEqual(inventory(core + ['/orbis-sentinel-console'])['/orbis-sentinel-console'], 14)
        verify.assert_called_once_with(runtime, '0' * 64, {'4' * 64})
        verify.reset_mock()
        self.assertEqual(inventory(['/runtipi', '/runtipi-db', '/runtipi-reverse-proxy', '/orbis-sentinel-console'])['/orbis-sentinel-console'], 13)
        verify.assert_called_once_with(runtime, '0' * 64, {'3' * 64})


class PairedStoreTests(unittest.TestCase):
    isolation = {'managementBridgeControl': True, 'postgresDenied': True, 'rabbitMqDenied': True,
                 'appHttpMarkerFromCore': True, 'proxyHealthHttpFromApp': True}

    def setUp(self):
        self.origin = {'operationId': 'a' * 64, 'mainId': 'b' * 64, 'priorId': 'c' * 64}
        self.target = ('v0.9.16-beta.1', 'd' * 40, 'sha256:' + 'e' * 64, 'v4.14.0', '234/1')
        work = Path('/fixture')
        self.runtime = SimpleNamespace(require=require, Refused=Refused, REPO='twentylines/orbis', IMAGE='ghcr.io/twentylines/orbis',
                                       ROOT=work / 'server', WORK=work, DOCKER=['docker'], build=Mock(), run=Mock())
        self.environment = {'GITHUB_ACTIONS': 'true', 'RUNNER_ENVIRONMENT': 'github-hosted',
                            'GITHUB_REPOSITORY': self.runtime.REPO, 'DRAFT_UPGRADE_CASE': paired.CASE,
                            'DRAFT_STAGED_TARGET': 'true', 'DRAFT_VERIFY_CATALOGUE_UPDATE': 'true'}
        self.result = {'draftRehearsal': paired.CASE, 'draftStagedTarget': True,
                       'draftTargetDigest': self.target[2], 'draftPublisherRuns': ['123/1', self.target[4]]}
        self.current = {'id': self.origin['mainId'], 'name': '/runtipi', 'image': self.target[2],
                        'running': True, 'status': 'running', 'pid': 42, 'startedAt': 'start', 'finishedAt': 'never',
                        'policy': {'Name': 'unless-stopped', 'MaximumRetryCount': 0},
                        'mounts': [{'Type': 'bind', 'Source': '/fixture/app-data', 'Destination': '/app-data', 'RW': True}]}
        self.prior = {**self.current, 'id': self.origin['priorId'],
                      'name': '/runtipi-origin-prior-' + self.origin['operationId'][:32],
                      'running': False, 'status': 'exited', 'pid': 0, 'finishedAt': 'finish',
                      'policy': {'Name': 'no', 'MaximumRetryCount': 0}}

    def snapshot(self, prior=None, current=None):
        return '\n'.join(map(json.dumps, (self.current if current is None else current,
                                          self.prior if prior is None else prior)))

    def exercise(self, prior=None, current=None, icon_error=None):
        @contextmanager
        def fixture(*args, **kwargs):
            yield 'worktree', 'bare', (1, 2)

        self.runtime.run.side_effect = [self.snapshot(), self.snapshot(prior, current)]
        with (patch.dict(os.environ, self.environment, clear=True),
              patch.object(store, 'catalogue_fixture', side_effect=fixture) as catalogue,
              patch.object(store, 'seed_and_update', return_value='app-id') as seed,
              patch.object(store, 'paired_app_isolation', return_value=self.isolation) as network,
              patch.object(store, 'verify_installed_catalogue_icon',
                           return_value={'coldStatus': 200, 'warmConditionalStatus': 304}, side_effect=icon_error) as icon):
            store.exercise_paired_catalogue_update(self.runtime, 'operator', self.target, self.origin, self.result)
        network.assert_called_once_with(self.runtime, self.origin['mainId'], 'app-id', seed.call_args.args[-1])
        return catalogue.call_args, seed.call_args, icon.call_args

    def test_uses_normal_two_revision_fixture_and_preserves_exact_origin_ids(self):
        catalogue, seed_call, icon = self.exercise()
        seed = seed_call.args
        image = self.runtime.IMAGE + '@' + self.target[2]
        self.assertEqual(catalogue.args, (self.runtime, store.APP, image, image, seed[-1]))
        self.assertEqual(catalogue.kwargs, {'package_writer': store.write_package_with_icon})
        self.assertEqual(icon.args, (self.runtime, 'operator'))
        self.assertEqual(self.result['localRecoveryPairedCatalogueIcon'], {'coldStatus': 200, 'warmConditionalStatus': 304})
        self.assertEqual(self.result['localRecoveryPairedAppIsolation'], self.isolation)
        self.assertEqual(seed, (self.runtime, 'operator', 'worktree', 'bare', (1, 2), image, image, seed[-1]))
        self.assertEqual(seed_call.kwargs, {'retained': (self.current, self.prior)})
        self.assertEqual([call.args for call in self.runtime.build.call_args_list], [('operator', self.target)] * 2)
        self.assertEqual([call.args[0][-2:] for call in self.runtime.run.call_args_list],
                         [[self.origin['mainId'], self.origin['priorId']]] * 2)

    def test_only_paired_fixture_joins_the_normal_managed_network(self):
        with TemporaryDirectory() as directory:
            folder = Path(directory)
            for writer, tag in ((store.write_package, 'plain'), (store.write_package_with_icon, 'paired')):
                writer(folder / tag, store.APP, 2, 'approved-image', 'marker')
                path = folder / tag / 'apps' / store.APP / 'docker-compose.yml'
                app = json.loads(path.read_text())['services']['web']
                if tag == 'plain':
                    self.assertEqual(app['network_mode'], 'none')
                    self.assertNotIn('fixture-marker', app['command'][0])
                else:
                    self.assertNotIn('network_mode', app)
                    self.assertNotIn('ports', app)
                    self.assertIn('/fixture-marker', app['command'][0])

    def test_management_denial_needs_positive_controls_and_correct_app_namespace(self):
        main, core = 'runtipi_tipi_main_network', 'runtipi_tipi_core_network'

        def link(network, ip):
            return {'NetworkID': network, 'IPAddress': ip}

        rows = [
            ['controller', True, {main: link('main', '172.18.0.2'), core: link('core', '172.19.0.2')}, None, '', 'true'],
            ['app', True, {main: link('main', '172.18.0.3')}, {}, store.URN, 'true'],
            ['proxy', True, {main: link('main', '172.18.0.4')}, {'80/tcp': [{}]}, None, None],
            ['db', True, {core: link('core', '172.19.0.3')}, {}, None, None],
            ['queue', True, {core: link('core', '172.19.0.4')}, {}, None, None],
        ]
        positive = {'tcp': ['connected', 'connected'], 'http': True}
        denied = {'tcp': ['denied', 'denied'], 'http': True}
        terminal = {'tcp': ['connected', 'connected'], 'http': None}

        def setup(control=positive, app=denied, restored=terminal):
            self.runtime.run.reset_mock()
            self.runtime.run.side_effect = ['\n'.join(map(json.dumps, rows)), 'bridge true',
                                            *(json.dumps(value) for value in (control, app, restored))]

        setup()
        self.assertEqual(store.paired_app_isolation(self.runtime, 'controller', 'app', 'marker'), self.isolation)
        checks = [call.args[0] for call in self.runtime.run.call_args_list[-3:]]
        self.assertEqual([command[2] for command in checks], ['controller', 'app', 'controller'])
        controls = [json.loads(command[-1]) for command in checks]
        self.assertEqual(controls[0]['url'], 'http://172.18.0.3:3000/fixture-marker')
        self.assertEqual(controls[1]['url'], 'http://172.18.0.4/api/health')
        self.assertTrue(all(item['targets'] == [['172.19.0.3', 5432], ['172.19.0.4', 5672]] for item in controls))
        for control, app, restored in (({**positive, 'http': False}, denied, terminal),
                                      (positive, {**denied, 'http': False}, terminal),
                                      (positive, {**denied, 'tcp': ['connected', 'denied']}, terminal),
                                      (positive, denied, {**terminal, 'tcp': ['unknown', 'connected']})):
            setup(control, app, restored)
            with self.assertRaisesRegex(Refused, 'paired-store-management-isolation-refused'):
                store.paired_app_isolation(self.runtime, 'controller', 'app', 'marker')

        rows[1][2][core] = link('core', '172.19.0.5')
        setup()
        with self.assertRaisesRegex(Refused, 'paired-store-management-isolation-refused'):
            store.paired_app_isolation(self.runtime, 'controller', 'app', 'marker')
        self.assertEqual(self.runtime.run.call_count, 1)

    def test_icon_failure_preserves_independent_store_verdict(self):
        failure = Refused('paired-store-icon-revalidation-refused', pairedStoreIconConditionalStatus=200)
        with self.assertRaisesRegex(Refused, '^paired-store-icon-revalidation-refused$') as caught:
            self.exercise(icon_error=failure)
        self.assertEqual(caught.exception.evidence, {'pairedStoreIconConditionalStatus': 200})
        self.assertTrue(self.result['localRecoveryPairedCatalogueUpdateVerified'])
        self.assertEqual(self.result['phase'], 'paired-store-catalogue-icon')
        self.assertNotIn('localRecoveryPairedCatalogueIcon', self.result)
        self.assertEqual(self.runtime.build.call_count, 2)

    def test_refuses_changed_or_automatically_restarted_predecessor(self):
        with self.assertRaisesRegex(Refused, '^paired-store-origin-retention-changed$') as changed:
            self.exercise({**self.prior, 'finishedAt': 'later'})
        self.assertEqual(changed.exception.evidence, {'pairedStoreOriginChangedFields': {'active': [], 'prior': ['finishedAt']}})
        self.runtime.run.side_effect = None
        self.runtime.run.return_value = self.snapshot({**self.prior, 'policy': {'Name': 'always', 'MaximumRetryCount': 0}})
        with self.assertRaisesRegex(Refused, '^paired-store-origin-retention-refused$'):
            store.paired_origin_snapshot(self.runtime, self.origin)

    def test_same_origin_mounts_can_be_reported_in_either_order(self):
        mount = {'Type': 'bind', 'Source': '/fixture/socket', 'Destination': '/run/example', 'RW': False}
        mounts = [*self.current['mounts'], mount]
        self.current['mounts'] = self.prior['mounts'] = mounts
        self.exercise({**self.prior, 'mounts': mounts[::-1]}, {**self.current, 'mounts': mounts[::-1]})

    def test_refuses_changed_origin_mount_fields_and_multiplicity(self):
        mount = {'Type': 'bind', 'Source': '/fixture/socket', 'Destination': '/run/example', 'RW': False}
        app_bind, = self.current['mounts']
        self.prior['mounts'] = [app_bind, mount]
        for changed_mounts in ([app_bind, {**mount, 'RW': True}], [app_bind, mount, mount], [app_bind]):
            with self.subTest(mounts=changed_mounts):
                with self.assertRaisesRegex(Refused, '^paired-store-origin-retention-changed$') as changed:
                    self.exercise({**self.prior, 'mounts': changed_mounts})
                self.assertEqual(changed.exception.evidence, {'pairedStoreOriginChangedFields': {'active': [], 'prior': ['mounts']}})

    def test_refuses_unstaged_or_wrong_publisher_before_store(self):
        for environment, result in (({**self.environment, 'DRAFT_STAGED_TARGET': 'false'}, self.result),
                                    ({**self.environment, 'DRAFT_VERIFY_CATALOGUE_UPDATE': 'false'}, self.result),
                                    (self.environment, {**self.result, 'draftPublisherRuns': ['123/1']})):
            with (patch.dict(os.environ, environment, clear=True), patch.object(store, 'catalogue_fixture') as fixture,
                  self.assertRaisesRegex(Refused, '^paired-store-rehearsal-scope-refused$')):
                store.exercise_paired_catalogue_update(self.runtime, 'operator', self.target, self.origin, result)
            fixture.assert_not_called()
        self.runtime.build.assert_not_called()
        self.runtime.run.assert_not_called()

    def test_only_storage_preparation_failure_requests_extended_diagnostics(self):
        request = '21f8769a-677c-491c-898a-1a503dcd2b00'
        self.runtime.Refused = Refused
        self.runtime.PORT = 80
        self.runtime.http = Mock(side_effect=[
            ({'slug': store.STORE, 'url': store.STORE_URL, 'enabled': True}, {}),
            ({'requestId': request}, {}),
        ] * 4)
        self.runtime.dashboard_session_headers = Mock(return_value={})
        retained = (self.current, self.prior)
        for supplied, phase, message, expected, direct in (
                (retained, 'preparing', 'storage-witness', retained, False),
                (None, 'preparing', 'storage-witness', None, True),
                (None, 'pulling_images', 'storage-witness', None, False),
                (None, 'preparing', 'other', None, False)):
            failure = Refused('original-install-refused', cliAppAction='install', cliAppTaskPhase=phase)
            response = Mock(status=200)
            response.getheader.return_value = 'text/event-stream'
            with (patch.object(store, 'HTTPConnection') as connection,
                  patch.object(store, 'one_task', side_effect=failure),
                  patch.object(store, 'install_failure_event', return_value=message),
                  patch.object(store, 'app_stage_readback', return_value={'readback': 'absent'}) as readback,
                  self.assertRaises(Refused) as raised):
                connection.return_value.getresponse.return_value = response
                store.seed_and_update(self.runtime, 'operator', 'worktree', 'bare', (1, 2), 'image', 'image', 'token',
                                      retained=supplied)
            readback.assert_called_once_with(self.runtime, request, store.URN, expected, direct_witness=direct)
            self.assertIs(raised.exception, failure)


    def test_direct_engine_snapshot_distinguishes_list_inspect_race_without_ids(self):
        controller = 'a' * 64
        transient = 'b' * 64
        active = {'id': controller, 'mounts': [], 'project': 'runtipi'}
        runtime = SimpleNamespace(require=require, Refused=Refused, DOCKER=['docker'])
        runtime.run = Mock(side_effect=['\n'.join((controller, transient)), json.dumps(active), controller])
        proof = store.direct_storage_inventory(runtime, controller, store.URN, Path('/fixture/app-data/owned'))
        self.assertEqual(proof, {'listedCount': 2, 'listedContainerMissingAtInspect': True,
                                 'containerSetUnchanged': False, 'activeControllerPresent': True,
                                 'unownedProjectContainer': False})
        foreign = {'id': transient, 'mounts': [{'Type': 'bind', 'RW': True, 'Source': '/fixture/app-data'}],
                   'project': store.URN.replace(':', '_')}
        listed = '\n'.join((controller, transient))
        runtime.run = Mock(side_effect=[listed, '\n'.join(map(json.dumps, (active, foreign))), listed])
        proof = store.direct_storage_inventory(runtime, controller, store.URN, Path('/fixture/app-data/owned'))
        self.assertEqual(proof, {'listedCount': 2, 'listedContainerMissingAtInspect': False,
                                 'containerSetUnchanged': True, 'activeControllerPresent': True,
                                 'unownedProjectContainer': True, 'otherWritableBindOverlapsExpectedAppPath': True})


def cookie(name, value=''):
    return (f'{paired.COOKIE}{name}={value}; Path=/; SameSite=Strict; Max-Age={3600 if value else 0}; Secure'
            + ('; HttpOnly' if name != 'csrf' else ''))


def response(status, body, *cookies):
    raw = body if type(body) is bytes else json.dumps(body).encode()
    return paired._Response(status, list(cookies), raw, LEAF)


def session_status():
    return {'authenticated': True, 'method': 'recovery-key', 'expiresAtMs': 1234}


def status():
    def component(version, state):
        return {'installedVersion': version, 'availableVersion': None, 'state': state}
    return {'schema': 'orbis-sentinel.status.v1', 'protocolVersion': 1,
            'components': {'sentinel': component(VERSION, 'healthy'), 'orbis': component(None, 'unavailable')}}


class PairedSignInTests(unittest.TestCase):
    def responses(self):
        return [
            response(200, b'<script src="/sentinel/recovery-assets/recovery.js"></script>',
                     cookie('binding', BINDING), cookie('session'), cookie('csrf')),
            response(401, {'error': 'Sign in to recovery.'}),
            response(200, {'password': True, 'recoveryKey': True, 'passkey': False, 'totp': {}}),
            response(200, {'challenge': CHALLENGE, 'expiresAtMs': 1234}),
            response(200, {'authenticated': True}, cookie('session', SESSION), cookie('csrf', CSRF)),
            response(200, session_status()),
            response(200, status()),
            response(200, {'authenticated': False}, cookie('binding', NEW_BINDING), cookie('session'), cookie('csrf')),
            response(200, {'authenticated': False}, cookie('session'), cookie('csrf')),
            response(401, {'error': 'Sign in to recovery.'}),
        ]

    def invoke(self, replies, key=KEY):
        observed = []
        def request(runtime, context, method, path, *, jar, data, csrf, expected_leaf):
            observed.append((method, path, dict(jar), data, csrf))
            return replies.pop(0)
        with patch.object(paired.ssl, 'SSLContext') as context, patch.object(paired, '_request', side_effect=request):
            try:
                leaf = paired.verify_native_sign_in(RUNTIME, 'cert fixture', key, sentinel_version=VERSION)
            except Refused as error:
                return error, observed
        context.assert_called_once_with(paired.ssl.PROTOCOL_TLS_CLIENT)
        context.return_value.load_verify_locations.assert_called_once_with(cadata='cert fixture')
        return leaf, observed

    def test_native_session_status_and_revocation_with_fresh_cookie_jar(self):
        result, observed = self.invoke(self.responses())
        self.assertEqual(result, LEAF)
        self.assertEqual([item[:2] for item in observed], [
            ('GET', paired.PAGE), ('GET', paired.API + '/status'), ('GET', paired.API + '/options'),
            ('POST', paired.API + '/challenge'), ('POST', paired.API + '/login'), ('GET', paired.API + '/session'),
            ('GET', paired.API + '/status'), ('POST', paired.API + '/logout'),
            ('GET', paired.API + '/session'), ('GET', paired.API + '/status'),
        ])
        self.assertEqual(observed[0][2], {})
        self.assertEqual(observed[3][2:4], ({'binding': BINDING}, {'method': 'recovery-key'}))
        self.assertEqual(observed[4][3], {'challenge': CHALLENGE,
                                        'credentials': {'method': 'recovery-key', 'recoveryKey': KEY}})
        self.assertEqual(observed[7][2:5], ({'binding': BINDING, 'session': SESSION, 'csrf': CSRF}, {}, CSRF))
        self.assertEqual(observed[8][2], {'binding': NEW_BINDING, 'session': SESSION})
        self.assertEqual(observed[9][2], {'binding': NEW_BINDING})

    def test_public_edge_with_a_fresh_jar_may_omit_the_two_clear_headers(self):
        replies = self.responses()
        replies[0].values = [cookie('binding', BINDING)]
        result, observed = self.invoke(replies)
        self.assertEqual(result, LEAF)
        self.assertEqual(observed[0][2], {})
        self.assertEqual(observed[7][2:5], ({'binding': BINDING, 'session': SESSION, 'csrf': CSRF}, {}, CSRF))

        replies = self.responses()
        replies[0].values = [cookie('binding', BINDING), cookie('session')]
        refusal, observed = self.invoke(replies)
        self.assertIsInstance(refusal, Refused)
        self.assertEqual(len(observed), 1)

        replies = self.responses()
        replies[7].values = [cookie('binding', NEW_BINDING)]
        with self.assertRaisesRegex(Refused, '^paired-local-recovery-cookie-refused$'):
            paired._response_cookies(RUNTIME, replies[7].values, active=('binding',), cleared=('session', 'csrf'))

    def test_wrong_leaf_or_unpaired_page_refused_before_credentials(self):
        for changed in (response(503, {'error': 'unavailable'}), response(200, b'not the recovery page')):
            replies = self.responses()
            replies[0] = changed
            refused, observed = self.invoke(replies)
            self.assertIsInstance(refused, Refused)
            self.assertEqual(len(observed), 1)
        replies = self.responses()
        replies[2].leaf = '0' * 64
        refused, observed = self.invoke(replies)
        self.assertIsInstance(refused, Refused)
        self.assertEqual(len(observed), 3)

    def test_rejects_cookie_security_drift_and_missing_enrollment(self):
        replies = self.responses()
        replies[0].values[0] = replies[0].values[0].replace('; Secure', '')
        refused, observed = self.invoke(replies)
        self.assertIsInstance(refused, Refused)
        self.assertEqual(len(observed), 1)
        replies = self.responses()
        replies[2] = response(200, {'password': True, 'recoveryKey': False, 'passkey': False, 'totp': {}})
        refused, observed = self.invoke(replies)
        self.assertIsInstance(refused, Refused)
        self.assertEqual(len(observed), 3)

    def test_issued_session_is_revoked_when_status_probe_fails(self):
        replies = self.responses()
        replies[6] = response(200, {'bad': 'status report'})
        refused, observed = self.invoke(replies)
        self.assertIsInstance(refused, Refused)
        self.assertEqual(observed[-1][:2], ('POST', paired.API + '/logout'))

    def test_existing_session_replay_after_logout_cannot_pass(self):
        replies = self.responses()
        replies[8] = response(200, session_status())
        refused, _ = self.invoke(replies)
        self.assertIsInstance(refused, Refused)

    def test_malformed_key_and_transport_error_are_not_in_diagnostics(self):
        refused, observed = self.invoke([], key=KEY[:-1] + 'B')
        self.assertIsInstance(refused, Refused)
        self.assertEqual(observed, [])
        with patch.object(paired.ssl, 'SSLContext'), patch.object(paired, '_request', side_effect=OSError(KEY)):
            with self.assertRaisesRegex(Refused, '^paired-local-recovery-https-refused$'):
                paired.verify_native_sign_in(RUNTIME, 'cert fixture', KEY, sentinel_version=VERSION)

    def test_wire_uses_loopback_and_exact_sni_host_and_http_origin(self):
        class Wire:
            def __enter__(self):
                return self
            def __exit__(self, *unused):
                return False
            def getpeercert(self, *, binary_form):
                return b'leaf'
            def sendall(self, body):
                self.sent = body
            def makefile(self, mode):
                return BytesIO(b'HTTP/1.1 200 OK\r\nContent-Length: 2\r\nContent-Type: application/json\r\n'
                               b'Cache-Control: no-store\r\n\r\n{}')
        wire = Wire()
        context = Mock()
        context.wrap_socket.return_value = wire
        with patch.object(paired.socket, 'create_connection', return_value=wire) as create:
            reply = paired._request(RUNTIME, context, 'POST', paired.API + '/logout',
                                    jar={'session': SESSION}, data={}, csrf=CSRF)
        create.assert_called_once_with(('127.0.0.1', 9443), timeout=6)
        context.wrap_socket.assert_called_once_with(wire, server_hostname='localhost')
        self.assertEqual(reply.leaf, paired._sha(b'leaf'))
        self.assertIn(b'Host: localhost:9443\r\n', wire.sent)
        self.assertIn(b'Origin: https://localhost:9443\r\n', wire.sent)
        self.assertIn(f'X-Orbis-Sentinel-CSRF: {CSRF}\r\n'.encode(), wire.sent)
        del wire.sent
        with patch.object(paired.socket, 'create_connection', return_value=wire), self.assertRaises(Refused):
            paired._request(RUNTIME, context, 'POST', paired.API + '/login', jar={},
                            data={'recoveryKey': KEY}, expected_leaf='0' * 64)
        self.assertFalse(hasattr(wire, 'sent'))


class PairedGuardTests(unittest.TestCase):
    def setUp(self):
        self.work = Path('/opt/orbis-official-upgrade-fixture')
        self.runtime = SimpleNamespace(
            require=require, Refused=Refused, ROOT=self.work / 'server', WORK=self.work,
            REPO='twentylines/orbis', LOCAL_RECOVERY_FRESH='local-recovery-install',
            build=Mock(), check_host=Mock(return_value={'job': None}),
            sentinel_pin=Mock(return_value={'version': VERSION}),
            http=Mock(return_value=({'state': 'configured', 'portalUrl': paired.ORIGIN + paired.PAGE,
                                     'unitState': 'active', 'enrollment': 'activated'}, {})))
        self.target = ('v0.9.14-beta.1', 'a' * 40, 'sha256:' + 'b' * 64, '4.12.0', 42)
        self.env = {'GITHUB_ACTIONS': 'true', 'RUNNER_ENVIRONMENT': 'github-hosted',
                    'GITHUB_REPOSITORY': self.runtime.REPO, 'DRAFT_UPGRADE_CASE': paired.CASE,
                    'DRAFT_STAGED_TARGET': 'true'}
        self.result = {'draftRehearsal': paired.CASE, 'draftStagedTarget': True,
                       'draftTargetDigest': self.target[2], 'draftPublisherRuns': [41, 42],
                       'draftAssetDigests': {self.target[0]: {value: 'sha256:' + 'c' * 64
                                                             for value in paired.STAGED_ASSETS.values()}}}

    def verify(self):
        return paired.verify_outage(self.runtime, guard, self.target, LEAF,
                                    key_file=self.work / 'fixtures' / 'key', operator_session='session fixture',
                                    paired_release={'fixture': True}, result=self.result)

    def test_qualified_baseline_delegates_fault_handling_to_existing_guard(self):
        with (patch.dict(os.environ, self.env, clear=True), patch.object(paired, '_paired_publication') as paired_check,
              patch.object(paired, '_protected_file', return_value=(KEY + '\n').encode()) as saved,
              patch.object(guard, '_verify_independent_transport') as shared,
              patch.object(guard, 'wait_for_restored_controller') as restored,
              patch.object(paired, 'verify_native_sign_in', return_value=LEAF) as probe):
            self.verify()
            args = shared.call_args.args
            self.assertEqual(args[:4], (self.runtime, LEAF, self.result, paired.CASE))
            self.assertEqual(args[4]('live ca proof'), LEAF)
            self.assertEqual(args[4]('live ca proof'), LEAF)
        paired_check.assert_called_once()
        saved.assert_called_once()
        restored.assert_called_once()
        self.assertIsNone(probe.call_args_list[0].kwargs['expected_leaf'])
        probe.assert_called_with(self.runtime, 'live ca proof', KEY, sentinel_version=VERSION, expected_leaf=LEAF)
        self.assertTrue(self.result['localRecoveryPairedSignInVerified'])

    def test_refuses_wrong_case_and_pending_enrollment_before_loading_key(self):
        with patch.dict(os.environ, {**self.env, 'DRAFT_UPGRADE_CASE': self.runtime.LOCAL_RECOVERY_FRESH}, clear=True):
            with patch.object(paired, '_protected_file') as saved, self.assertRaises(Refused):
                self.verify()
        saved.assert_not_called()
        self.runtime.http.return_value = ({'state': 'prepared'}, {})
        with (patch.dict(os.environ, self.env, clear=True), patch.object(paired, '_paired_publication'),
              patch.object(paired, '_protected_file') as saved,
              patch.object(guard, '_verify_independent_transport') as shared, self.assertRaises(Refused)):
            self.verify()
        saved.assert_not_called()
        shared.assert_not_called()

    def test_paired_release_is_bound_to_exact_staged_publisher_receipt_and_assets(self):
        operation, publisher_id, installed = 'a' * 64, 'b' * 64, 'c' * 64
        root = paired.ROOT_STATE / 'bootstrap' / operation
        source = paired.ROOT_STATE.parent / 'source-publication' / publisher_id
        expected = self.result['draftAssetDigests'][self.target[0]]

        def encode(value):
            return json.dumps(value, sort_keys=True, separators=(',', ':')).encode()

        receipt = {'schema': 'orbis.host-source-staged-receipt.v1',
                   'policy': 'orbis.attested-staged-installer.v1', 'planSha256': LEAF,
                   'associatedCore': dict(zip(('tag', 'commit', 'digest'), self.target[:3])),
                   'staged': {'run': str(self.target[4]), 'assets': {
                       part: {'sha256': expected[name].removeprefix('sha256:')} for part, name in paired.STAGED_ASSETS.items()
                   }}}
        receipt_body = encode(receipt)
        receipt_hash = paired._sha(receipt_body)
        complete = {'schema': 'orbis.host-source-staged-complete.v1', 'operationId': publisher_id,
                    'planSha256': LEAF, 'receiptSha256': receipt_hash}
        review = {'operationId': operation, 'root': str(self.runtime.ROOT), 'context': 'default',
                  'origin': paired.ORIGIN, 'installationId': installed,
                  'publisher': {'operationId': publisher_id, 'receiptSha256': receipt_hash}}
        review_body = encode(review)
        plan_body = encode({'reviewSha256': paired._sha(review_body), 'operationId': operation})
        published = {'schema': 'orbis.sentinel-bootstrap-published.v1', 'operationId': operation,
                     'installationId': installed}
        proof = {'schema': 'orbis.sentinel-bootstrap-publication-proof.v1', 'ready': {},
                 'planSha256': paired._sha(plan_body), 'published': published}
        release = {'phase': 'paired-published', 'operationId': operation,
                   'publicationSha256': paired._sha(encode(published))}
        files = {root / 'paired-publication.json': encode(proof), root / 'plan.json': plan_body,
                 root / 'review-plan.json': review_body, source / 'receipt.json': receipt_body,
                 source / 'complete.json': encode(complete)}

        with patch.object(paired, '_protected_file', side_effect=lambda _, path, limit: files[path]):
            paired._paired_publication(self.runtime, self.target, release, expected)
            with self.assertRaises(Refused):
                paired._paired_publication(self.runtime, self.target, release,
                                           {**expected, 'install-orbis.py': 'sha256:' + 'e' * 64})
            files[source / 'complete.json'] = encode({**complete, 'receiptSha256': '0' * 64})
            with self.assertRaises(Refused):
                paired._paired_publication(self.runtime, self.target, release, expected)

    def test_unpaired_wrapper_keeps_original_503_probe(self):
        with patch.object(guard, '_verify_independent_transport') as shared:
            guard.verify_independent_transport(self.runtime, LEAF, self.result)
        args = shared.call_args.args
        self.assertEqual(args[:4], (self.runtime, LEAF, self.result, self.runtime.LOCAL_RECOVERY_FRESH))
        with patch.object(guard, 'local_https_leaf', return_value=LEAF) as original:
            self.assertEqual(args[4]('ca'), LEAF)
        original.assert_called_once_with(self.runtime, 'ca')


if __name__ == '__main__':
    unittest.main()
