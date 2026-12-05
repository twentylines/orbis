"""Protected origin transitions exercised with bounded installed-state observations."""
from contextlib import contextmanager
import copy
import importlib.util
import json
import os
from pathlib import Path
import ssl
import time
from types import SimpleNamespace
import unittest
from unittest import mock

import test_orbis_host_recovery_admission

admission_fixture = SimpleNamespace(setUp=test_orbis_host_recovery_admission.AdmissionTests.setUp,
                                    authorize=test_orbis_host_recovery_admission.AdmissionTests.authorize)


def load(name):
    spec = importlib.util.spec_from_file_location(name, Path(__file__).with_name(name + '.py'))
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


P = load('orbis-host-recovery-admission')
HOST = 'recover.example.test'
ORIGIN_URL = 'https://' + HOST + ':8443'
DASHBOARD = 'orbis.example.test'
ADDRESS = '192.0.2.4'
OPERATION = '7' * 64
CUSTODY = {'selectionSha256': '8' * 64, 'hostCopySha256': '9' * 64}
OLD_ENV = b'# preserved\nJWT_SECRET="immutable fixture jwt"\nLOCAL_DOMAIN=orbis.example.test\n'


def routers():
    routes = {name + '@docker': {'entryPoints': [port], 'rule': 'PathPrefix(`/`)', 'priority': 15,
        'service': 'dashboard', 'status': 'enabled'} for name, port in (
        ('dashboard', 'web'), ('dashboard-secure', 'websecure'))}
    routes['dashboard-secure@docker']['tls'] = {'certResolver': 'myresolver'}
    routes['acme-http@internal'] = {'entryPoints': ['web'], 'rule': 'PathPrefix(`/.well-known/acme-challenge/`)',
        'priority': 2147483647, 'service': 'acme-http@internal', 'status': 'enabled'}
    return routes


def active_routers():
    return {**routers(), **{name + '@file': {**route, 'status': 'enabled'} for name, route in
                           P._origin_guard_spec(HOST)['http']['routers'].items()}}


ENTRIES = {name: {'name': name, 'address': ':' + port} for name, port in (
    ('web', '80'), ('websecure', '443'), ('traefik', '8080'))}


class IngressTests(unittest.TestCase):
    def test_tailnet_https_worker_checks_trust_and_pin_without_resolving_the_tailnet(self):
        origin = 'https://recovery.example.ts.net:9443'
        root = {'origin': origin, 'prove': False}
        leaf = b'tailnet fixture certificate'
        trust = {'certificateSha256': P.digest(leaf)}
        with (mock.patch.object(P.ssl, 'create_default_context') as create_context,
              mock.patch.object(P.http.client, 'HTTPSConnection') as connect,
              mock.patch.object(P.socket, 'create_connection') as socket_connect):
            for changes in ({}, {'localTls': {'ca': 'wrong', **trust}},
                            {'tailscaleTls': {'certificateSha256': 'wrong'}},
                            {'tailscaleTls': trust, 'origin': ORIGIN_URL}):
                with self.subTest(changes=changes), self.assertRaises(ValueError):
                    P._https_worker({**root, **changes})
            create_context.assert_not_called()
            connection = connect.return_value
            connection.connect.side_effect = lambda: connection._create_connection(('recovery.example.ts.net', 9443), 5, None)
            connection.sock.getpeercert.return_value = leaf
            binding = '__Host-orbis-sentinel-binding=' + 'a' * 43
            options = P.canonical({'password': True, 'recoveryKey': True, 'passkey': False,
                                   'totp': {'password': False, 'passkey': False}})
            response = connection.getresponse.return_value
            response.status = 200
            response.read.side_effect = [b'page', options]
            response.getheaders.side_effect = [[('Set-Cookie', binding + '; Path=/; Secure; HttpOnly; SameSite=Strict')], []]
            self.assertEqual(P._https_worker({**root, 'tailscaleTls': trust}),
                             {**trust, 'optionsSha256': P.digest(options)})
            create_context.assert_called_once_with()
            connect.assert_called_once_with('recovery.example.ts.net', 9443, context=create_context.return_value, timeout=5)
            self.assertEqual(socket_connect.call_args_list, [mock.call(('127.0.0.2', 9443), 5, None)] * 2)
            connection.request.reset_mock()
            connection.sock.getpeercert.return_value = b'other trusted certificate'
            with self.assertRaises(ValueError):
                P._https_worker({**root, 'tailscaleTls': trust})
            connection.request.assert_not_called()

    def test_local_https_worker_only_accepts_the_selected_trust_and_numeric_loopback(self):
        root = {'origin': P.LOCAL_RECOVERY_ORIGIN, 'prove': False}
        leaf = b'fixture certificate'
        tls = {'ca': 'fixture trust', 'certificateSha256': P.digest(leaf)}
        with mock.patch.object(P.ssl, 'create_default_context') as create_context:
            for request in (root, {**root, 'origin': ORIGIN_URL, 'localTls': tls},
                            {**root, 'localTls': {**tls, 'certificateSha256': 'bad'}}):
                with self.subTest(request=request), self.assertRaises(ValueError):
                    P._https_worker(request)
            create_context.assert_not_called()
            with (mock.patch.object(P.http.client, 'HTTPSConnection') as connect,
                  mock.patch.object(P.socket, 'create_connection') as socket_connect):
                conn = connect.return_value
                conn.connect.side_effect = lambda: conn._create_connection(('localhost', 9443), 5, None)
                conn.sock.getpeercert.return_value = leaf
                binding = '__Host-orbis-sentinel-binding=' + 'a' * 43
                options = P.canonical({'password': True, 'recoveryKey': True, 'passkey': False,
                                       'totp': {'password': False, 'passkey': False}})
                response = conn.getresponse.return_value
                response.status = 200
                response.read.side_effect = [b'page', options]
                response.getheaders.side_effect = [[('Set-Cookie', binding + '; Path=/; Secure; HttpOnly; SameSite=Strict')], []]
                self.assertEqual(P._https_worker({**root, 'localTls': tls}),
                                 {'certificateSha256': tls['certificateSha256'], 'optionsSha256': P.digest(options)})
                create_context.assert_called_once_with(cadata=tls['ca'])
                connect.assert_called_once_with('localhost', 9443, context=create_context.return_value, timeout=5)
                self.assertEqual(socket_connect.call_args_list, [mock.call(('127.0.0.1', 9443), 5, None)] * 2)
                self.assertEqual(conn.request.call_args.kwargs['headers']['Cookie'], binding)
                conn.request.reset_mock()
                conn.sock.getpeercert.return_value = b'unapproved certificate'
                with self.assertRaises(ValueError):
                    P._https_worker({**root, 'localTls': tls})
                conn.request.assert_not_called()

    def test_local_edge_requires_its_exact_v4_scope_and_deterministic_operation(self):
        profile = {'schema': 'orbis.sentinel-recovery-https-edge.v1', 'origin': P.LOCAL_RECOVERY_ORIGIN,
                   'bind': P.LOCAL_RECOVERY_BIND, 'allow': '127.0.0.0/8', 'upstreamPort': 9444}
        source = {'selectionDirectory': '/retained/fixture', 'hostCopySha256': '3' * 64}
        operation = P.digest([P.LOCAL_EDGE_REQUEST, profile, source, None])
        view = {'schema': P.LOCAL_EDGE_REQUEST, 'operationId': operation, 'root': '/fixture', 'context': 'default',
                'daemon': 'fixture', 'installationId': '2' * 64, 'profile': profile, 'mode': 'local',
                'previous': None, 'provisioning': source}
        P._local_edge_scope(view, profile, operation)
        for changes in ({'allow': '0.0.0.0/0'}, {'upstreamPort': 9445}, {'bind': '127.0.0.2'},
                        {'origin': 'https://localhost.:9443'}, {'origin': 'https://localhost:443'}):
            with self.subTest(changes=changes), self.assertRaises(ValueError):
                P._local_edge_scope(view, {**profile, **changes}, operation)
        for changes in ({'schema': 'orbis.sentinel-recovery-https-request.v3'}, {'mode': 'import'},
                        {'provisioning': {**source, 'hostCopySha256': '0' * 64}}):
            with self.subTest(changes=changes), self.assertRaises(ValueError):
                P._local_edge_scope({**view, **changes}, profile, operation)
        previous = {'generation': operation, 'receiptSha256': '4' * 64}
        day = 20000
        rotated = P.digest([P.LOCAL_EDGE_REQUEST, profile, source, previous, day])
        successor = {**view, 'operationId': rotated, 'previous': previous, 'renewalDay': day}
        P._local_edge_scope(successor, profile, rotated)
        for candidate in ({**successor, 'renewalDay': day + 1}, {**successor, 'renewalDay': True},
                          {**successor, 'previous': None}):
            with self.assertRaises(ValueError):
                P._local_edge_scope(candidate, profile, rotated)

    def test_retained_local_edge_uses_the_exact_installed_sentinel_export(self):
        installed = {'version': '0.1.0-dev.32', 'sourceCommit': 'd' * 40,
                     'packageSha256': 'e' * 64, 'profileSha256': 'f' * 64}
        retained = {'version': '0.1.0-dev.30', 'sourceCommit': 'a' * 40,
                    'packageSha256': 'b' * 64, 'profileSha256': 'c' * 64}
        facts = {'trustSha256': '1' * 64, 'leafExpiresAtSec': 1234567890}
        receipt_sha = '2' * 64
        ca = 'fixture public certificate'
        export = {'origin': P.LOCAL_RECOVERY_ORIGIN, 'caCertificatePem': ca,
                  'caCertificateSha256': facts['trustSha256'], 'leafExpiresAtSec': facts['leafExpiresAtSec'],
                  'receiptSha256': receipt_sha}
        with mock.patch.object(P, 'load') as load:
            command = load.return_value._installed_recovery_command
            command.return_value = (0, json.dumps(export).encode())
            P._verify_retained_local_edge(OPERATION, retained, installed, receipt_sha, facts, ca)
            command.assert_called_once_with('--export-recovery-https-ca', P.ORIGIN_EDGE_ROOT, (OPERATION,), timeout=30)
            for invalid in (None, (0, json.dumps({**export, 'receiptSha256': '3' * 64}).encode()),
                            (0, json.dumps({**export, 'origin': ORIGIN_URL}).encode())):
                command.return_value = invalid
                with self.subTest(export=invalid), self.assertRaises(ValueError):
                    P._verify_retained_local_edge(OPERATION, retained, installed, receipt_sha, facts, ca)
            command.reset_mock()
            with self.assertRaises(ValueError):
                P._verify_retained_local_edge(OPERATION, {**retained, 'version': '0.1.0-dev.33'},
                                              installed, receipt_sha, facts, ca)
            command.assert_not_called()

    def test_guard_is_exact_and_leaves_acme_and_internal_redirect(self):
        routes = active_routers()
        routes['web-to-websecure@internal'] = {'entryPoints': ['web'], 'rule': 'HostRegexp(`^.+$`)',
            'priority': 2147483646, 'service': 'noop@internal',
            'middlewares': ['redirect-web-to-websecure@internal'], 'status': 'enabled'}
        prior = {name: value for name, value in routes.items() if name not in P.ORIGIN_GUARD_NAMES}
        before = P._origin_guards(HOST, prior, {}, ENTRIES, present=False)
        after = P._origin_guards(HOST, routes, {}, ENTRIES, present=True)
        self.assertEqual(before, after)
        self.assertTrue(after['redirect'])
        self.assertEqual(P._origin_guard_spec(HOST)['tls']['options'], {'orbis-recovery-strict': {'sniStrict': True}})
        self.assertEqual(set(routes[P.ORIGIN_GUARD_NAMES[1]]['tls']), {'options'})
        self.assertIn('acme-http@internal', after['routers'])

    def test_refuses_tcp_passthrough_competing_options_disabled_and_inherited_acme(self):
        tcp = {'competing@file': {'entryPoints': ['websecure'], 'rule': 'HostSNI(`*`)',
                                  'tls': {'passthrough': True}, 'status': 'enabled'}}
        with self.assertRaises(ValueError):
            P._origin_guards(HOST, active_routers(), tcp, ENTRIES, present=True)
        for defect in ('competition', 'disabled', 'resolver', 'middleware'):
            with self.subTest(defect=defect):
                routes = active_routers()
                guard = routes[P.ORIGIN_GUARD_NAMES[1]]
                if defect == 'competition':
                    routes['other@file'] = {**guard, 'priority': 1, 'tls': {'options': 'other@file'}}
                if defect == 'disabled':
                    guard['status'] = 'disabled'
                if defect == 'resolver':
                    guard['tls']['certResolver'] = 'myresolver'
                if defect == 'middleware':
                    guard['middlewares'] = ['auth@file']
                with self.assertRaises(ValueError):
                    P._origin_guards(HOST, routes, {}, ENTRIES, present=True)

    def test_refuses_fronting_unexpected_redirect_and_failed_dashboard(self):
        ports = {'http': 80, 'https': 443}
        good = [{'status': 418, 'cookies': False, 'location': None}, {'tls': 'unknown-sni'},
                {'status': 421, 'cookies': False, 'location': None},
                {'status': 200, 'contentType': 'text/html; charset=utf-8'}]
        self.assertEqual(P._origin_checks(ADDRESS, ports, DASHBOARD, HOST, False, None,
                         mock.Mock(side_effect=good))['crossSNI'], 421)
        redirected = {'status': 308, 'location': 'https://' + HOST + '/', 'cookies': False}
        self.assertEqual(P._origin_checks(ADDRESS, ports, DASHBOARD, HOST, True, None,
                         mock.Mock(side_effect=[redirected, *good[1:]]))['http'], 308)
        for index, value in ((1, {'tls': 'indeterminate'}), (2, {'status':200, 'cookies':False, 'location':None}),
                             (3, {'status':401,'contentType':'text/html'})):
            sequence = good.copy()
            sequence[index] = value
            with self.assertRaises(ValueError):
                P._origin_checks(ADDRESS, ports, DASHBOARD, HOST, False, None, mock.Mock(side_effect=sequence))
        with self.assertRaises(ValueError):
            P._origin_checks(ADDRESS, ports, DASHBOARD, HOST, True, None,
                           mock.Mock(side_effect=[{**redirected, 'location':'https://' + DASHBOARD + '/'}, *good[1:]]))

    def test_tls_only_explicit_unknown_sni_and_pins_leaf_before_http(self):
        connection = mock.MagicMock()
        connection.__enter__.return_value = connection
        trusted = mock.MagicMock()
        trusted.__enter__.return_value = trusted
        trusted.getpeercert.return_value = b'wildcard/SAN-certificate'
        context = mock.Mock()
        with mock.patch.object(P.socket, 'socket', return_value=connection):
            alert = ssl.SSLError('alert')
            alert.reason = 'TLSV1_UNRECOGNIZED_NAME'
            context.wrap_socket.side_effect = alert
            self.assertEqual(P._origin_probe(ADDRESS, 443, host=HOST, name=HOST, context=context, unknown_sni=True),
                             {'tls':'unknown-sni'})
            alert.reason = 'TLSV1_ALERT_HANDSHAKE_FAILURE'
            with self.assertRaises(ValueError):
                P._origin_probe(ADDRESS, 443, host=HOST, name=HOST, context=context, unknown_sni=True)
            context.wrap_socket.side_effect = None
            context.wrap_socket.return_value = trusted
            with self.assertRaises(ValueError):
                P._origin_probe(ADDRESS, 443, host=HOST, name=HOST, context=context, unknown_sni=True)
            with self.assertRaises(ValueError):
                P._origin_probe(ADDRESS, 443, host=HOST, name=HOST, context=context, leaf_sha='3' * 64)
            trusted.sendall.assert_not_called()
            trusted.recv.side_effect = [b'HTTP/1.1 503 Service Unavailable\r\nContent-Type: text/plain\r\n\r\n']
            result = P._origin_probe(ADDRESS, 443, host=HOST, name=HOST, context=context,
                                   leaf_sha=P.digest(trusted.getpeercert.return_value))
            self.assertEqual(result['status'], 503)

    def test_malformed_header_is_a_fixed_refusal(self):
        conn = mock.MagicMock()
        conn.__enter__.return_value = conn
        conn.recv.return_value = b'private upstream response\r\n\r\n'
        with mock.patch.object(P.socket, 'socket', return_value=conn):
            with self.assertRaisesRegex(ValueError, '^The retained recovery origin'):
                P._origin_probe(ADDRESS, 443, host=HOST)

    def test_header_trickle_cannot_restart_absolute_deadline(self):
        conn = mock.MagicMock()
        conn.__enter__.return_value = conn
        conn.recv.return_value = b'a'
        with (mock.patch.object(P.socket, 'socket', return_value=conn),
              mock.patch.object(P.time, 'monotonic', side_effect=[0, 0, 0, 1, 2, 3])):
            with self.assertRaises(TimeoutError):
                P._origin_probe(ADDRESS, 443, host=HOST)
        self.assertEqual(conn.recv.call_count, 2)


class ProtectedOriginTests(unittest.TestCase):
    def setUp(self, *, with_predecessor=True):
        # Share the existing real Host guard/private layout and real optional
        # Sentinel journal fixture without inheriting its unrelated test cases.
        admission_fixture.setUp(self)
        for module in (P, P.C):
            self.patch(module, 'OWNER', os.geteuid())
        self.patch(P, '_root')
        recovery = self.base / 'recovery'
        self.patch(P, 'RECOVERY', recovery)
        self.patch(P, 'RECOVERY_CONFIG', recovery / 'config.json')
        self.patch(P, 'RECOVERY_ENV', self.base / 'recovery.env')
        self.patch(P, 'RECOVERY_SETUP', self.base / 'recovery-setup.json')
        self.config = self.service.state_dir = self.state
        self.manager = P.Admission(self.service)
        self.service.current_manifest = lambda: {'tag': 'fixture'}
        self.patch(self.host, 'controller_reference', return_value='official-image')
        self.proxy_directory = self.root / 'traefik'
        self.proxy_directory.mkdir(mode=0o700)
        (self.proxy_directory / 'dynamic').mkdir(mode=0o700)
        static = self.proxy_directory / 'traefik.yml'
        static.write_text('entryPoints: {}\n')
        static.chmod(0o600)
        self.guard_file = self.proxy_directory / 'dynamic' / P.ORIGIN_GUARD_FILE
        self.origin_dir = self.namespace / (P.ORIGIN_OPERATIONS if with_predecessor else P.ORIGIN_LOCAL_REVIEWS) / OPERATION
        self.origin_dir.parent.mkdir(mode=0o700)
        self.origin_dir.mkdir(mode=0o700)
        self.environment = self.root / '.env'
        self.write(self.environment, OLD_ENV)
        self.published = {'schema': 'orbis.release.v1', 'image': self.host.PLAN.IMAGE, 'tag': 'v0.9.13',
                          'commit': 'd' * 40, 'digest': 'sha256:' + 'a' * 64,
                          'runtipiCompatibility': self.host.PLAN.LEGACY_BASE}
        self.enrollment_file = self.root / self.host.STATE_NAME
        self.write(self.root / 'docker-compose.yml', b'services: {}\n')
        self.write(self.root / 'orbis-compose.yml', self.host.STAGE.staged_content(self.published).encode())
        self.write(self.root / 'VERSION', self.host.PLAN.LEGACY_BASE.encode() + b'\n')
        self.patch(self.host.PLAN, 'plan')
        self.host.write_state(self.root, self.host.published_installation_fingerprint(self.root, self.published, 'local'))
        self.prior_enrollment = self.enrollment_file.read_bytes()
        self.installation = P.digest({'root': str(self.root), 'context':'local', 'daemon':'fixture-daemon',
                                      'rootIdentity': P._origin_identity(self.root)})
        runtime_dir = P.ROOT / 'releases' / '0.9.0' / 'src/orbis_sentinel'
        self.dependencies.update(installationId=self.installation)
        self.dependencies['sentinel']['runtimeDirectory'] = str(runtime_dir)
        self.main = self.container('1', 'runtipi')
        self.main['Config']['Labels'] = {'com.docker.compose.project': 'runtipi', 'com.docker.compose.service': 'runtipi',
            'com.docker.compose.project.working_dir': str(self.root), 'io.orbis.credential-writer-protocol': P.MAIN_PROTOCOL}
        self.proxy = self.container('2', P.ORIGIN_PROXY_NAMES[0])
        self.objects = {value['Id']: value for value in (self.main, self.proxy)}
        self.effects = []
        self.patch(self.host, 'docker', side_effect=self.docker)
        self.edge = {'generation': 'e' * 64, 'receiptSha256': 'f' * 64,
                     'profileSha256': 'c' * 64, 'certificateSha256': 'd' * 64}
        fixture = P.OriginObservations.__new__(P.OriginObservations)
        fixture.root = self.root
        fixture.proxy_adoption = load('orbis-proxy-adoption')
        self.configuration = fixture.configuration
        self.patch(fixture.proxy_adoption.L.R, '_reviewed_ancestry', side_effect=self.ancestry)
        self.observations = SimpleNamespace(
            ingress=self.ingress, probes=mock.Mock(return_value={'https':'unknown-sni','http':418,'crossSNI':421,'dashboard':200}),
            registered_edge=mock.Mock(return_value=self.edge), local_daemon=lambda:'fixture-daemon', has_responder=lambda:False,
            named=self.named, inspect=lambda identifier:copy.deepcopy(self.objects[identifier]), network=self.network,
            configuration=self.configuration, create=self.create, rename=self.rename)
        self.manager.supervisor = SimpleNamespace(snapshot=self.snapshot, _host_stopped=lambda: None,
                                                   _held_runtime=self.held_runtime)
        self.actor = P.OriginTransition(self.manager, self.observations)
        self.write(self.origin_dir/'request.json', P.canonical({'schema':P.ORIGIN_REQUEST, 'operationId':OPERATION,
            'root':str(self.root), 'context':'local', 'daemon':'fixture-daemon', 'installationId':self.installation, 'origin':ORIGIN_URL,
            'address':ADDRESS, 'dashboardHost':DASHBOARD, 'edge':{key:self.edge[key] for key in ('generation','receiptSha256')}}))
        if with_predecessor:
            old_request = self.manager.request('unmanaged', 'https://old.example.test', unmanaged_adoption=True)
            old_plan = self.manager.review(old_request)
            digest = admission_fixture.authorize(self, old_plan)
            self.manager.apply(old_request, approved_plan_sha256=digest, authorization=self.authorization,
                               authorization_sha256=self.authorization_sha)
            self.old_history = (self.namespace/P.HISTORY).read_bytes()
            self.old_admission = (self.config/P.C.CONFIG_NAME).read_bytes()
        self.review_sha = self.approval_sha = None

    def patch(self, obj, name, *args, **kwargs):
        patch = mock.patch.object(obj, name, *args, **kwargs)
        self.addCleanup(patch.stop)
        return patch.start()

    @staticmethod
    @contextmanager
    def ancestry(_):
        yield None, lambda: None

    @staticmethod
    def write(path, body):
        path.write_bytes(body)
        path.chmod(0o600)

    def container(self, identifier, name):
        return {'Id': identifier * 64, 'Name': '/' + name, 'Image': 'sha256:' + 'a' * 64,
                'Config': {'Env': ['NODE_ENV=production', 'JWT_SECRET=immutable fixture jwt'],
                           'Image':'official-image','Labels':{}},
                'State': {'Running':True,'Paused':False,'Restarting':False,'Dead':False,'Status':'running','Pid':123},
                'HostConfig': {'RestartPolicy':{'Name':'unless-stopped','MaximumRetryCount':0},'OomKillDisable':False},
                'Path':'entry','Args':[],'Mounts':[{'Source':str(self.environment),'Destination':'/data/.env'}],
                'NetworkSettings':{'Networks':{'tipi_main_network':{'NetworkID':'b' * 64,'Aliases':['runtipi']}}}}

    @staticmethod
    def stop(raw):
        raw['State'].update(Running=False, Pid=0, Status='exited')
        raw['HostConfig']['RestartPolicy']['Name'] = 'no'

    def named(self, name):
        return next((copy.deepcopy(value) for value in self.objects.values() if value['Name'] == '/' + name), None)

    def network(self, name):
        self.assertEqual(name, 'tipi_main_network')
        return {'Id':'b' * 64,'Driver':'bridge'}

    def docker(self, context, arguments, root):
        self.assertEqual((context, root), ('local', self.root))
        if arguments[:2] == ['image', 'inspect']:
            reference = f"{self.published['image']}@{self.published['digest']}"
            self.assertEqual(arguments[-1], reference)
            labels = {'org.opencontainers.image.source': 'https://github.com/twentylines/orbis',
                      'org.opencontainers.image.version': self.published['tag'],
                      'org.opencontainers.image.revision': self.published['commit']}
            return SimpleNamespace(returncode=0, stdout=json.dumps({'labels': labels, 'digests': [reference]}))
        self.assertEqual(arguments[-2:], ['--format','{{json .}}'])
        budget = self.host.CAPTURE_READ_DEADLINE.get()
        self.assertIsNotNone(budget)
        self.assertLessEqual(budget - time.monotonic(), 5)
        if arguments[:2] == ['network','inspect']:
            raw = self.network(arguments[2])
        else:
            self.assertEqual(arguments[:2], ['container','inspect'])
            raw = self.objects[arguments[2]]
        return SimpleNamespace(returncode=0, stdout=json.dumps(raw))

    def use_published_reader(self):
        del self.service.current_manifest
        self.assertEqual(self.service.current_manifest(), self.published)
        self.published_reader = True

    def snapshot(self, request):
        if getattr(self, 'published_reader', False):
            self.assertEqual(self.service.current_manifest(), self.published)
        dependencies = copy.deepcopy(self.dependencies)
        value = self.named('runtipi')
        dependencies['main'] = {'id':value['Id'], 'definitionSha256':P._origin_definition(value)}
        return dependencies, self.modules

    @contextmanager
    def held_runtime(self, *, storage_floor):
        self.assertTrue(storage_floor)
        yield self.dependencies['sentinel'], self.modules, lambda: None

    def ingress(self, request, *, present):
        self.assertEqual(self.guard_file.exists(), present)
        facts = P._origin_guards(HOST, active_routers() if present else routers(), {}, ENTRIES, present=present)
        return {'proxyId':self.proxy['Id'], 'proxyDefinitionSha256':P._origin_definition(self.proxy),
                'proxyRestartPolicy':copy.deepcopy(self.proxy['HostConfig']['RestartPolicy']),
                'proxyNetworksSha256':P.digest(P._origin_networks(self.proxy)),
                'configurationDirectory':str(self.proxy_directory),
                'configurationSha256':self.configuration(self.proxy_directory, present=present),
                'ordinaryRoutesSha256':P.digest(facts), 'redirect':False}, self.named('runtipi')

    def create(self, name, body):
        self.check_guard()
        self.effects.append(('create', name))
        original = self.main
        fresh = copy.deepcopy(original)
        fresh['Name'], fresh['Id'] = '/' + name, '3' * 64
        fresh['State'].update(Running=False, Pid=0, Status='created', StartedAt=P.ORIGIN_ZERO_TIME, FinishedAt=P.ORIGIN_ZERO_TIME)
        fresh['RestartCount'] = 0
        fresh['NetworkSettings']['Networks']['tipi_main_network']['NetworkID'] = ''
        fresh['Config'] = {key:value for key,value in body.items() if key not in ('HostConfig','NetworkingConfig')}
        fresh['HostConfig'] = body['HostConfig']
        self.objects[fresh['Id']] = fresh
        return fresh['Id']

    def rename(self, identity, name):
        self.check_guard()
        self.assertIsNone(self.named(name))
        self.effects.append(('rename', identity, name))
        self.objects[identity]['Name'] = '/' + name

    def check_guard(self):
        self.assertEqual(json.loads(self.fence.read_bytes())['operationId'], OPERATION)

    def run_phase(self, phase, phase_sha=None):
        return self.actor.run(phase, OPERATION, custody=CUSTODY, source_check=lambda:None,
                              review_sha=self.review_sha, approval_sha=self.approval_sha, phase_sha=phase_sha)

    def review_and_ingress(self):
        self.review_sha = self.run_phase('review')['reviewSha256']
        approval = P.canonical({'schema':P.ORIGIN_APPROVAL, 'operationId':OPERATION, 'installationId':self.installation,
                                'reviewSha256':self.review_sha,'approvalId':'4' * 64})
        self.write(self.origin_dir/'approval.json', approval)
        self.approval_sha = P.digest(approval)
        result = self.run_phase('ingress')
        self.assertEqual(result['phase'], 'ingress-registered')
        return result

    def staged(self):
        self.review_and_ingress()
        self.stop(self.main)
        self.stop(self.proxy)
        staged = self.run_phase('stage')
        plan = json.loads((self.origin_dir/'v1-plan.json').read_bytes())
        self.authorization = self.authorization.with_name(OPERATION+'.json')
        self.assertEqual(admission_fixture.authorize(self, plan), staged['planSha256'])
        return staged

    def select_local(self):
        path = self.origin_dir / 'request.json'
        request = json.loads(path.read_bytes())
        request.pop('dashboardHost')
        request.update(schema=P.ORIGIN_LOCAL_REQUEST, origin=P.LOCAL_RECOVERY_ORIGIN, address=P.LOCAL_RECOVERY_BIND)
        self.write(path, P.canonical(request))
        return request

    def test_local_request_refuses_v1_loopback_or_noncanonical_endpoint(self):
        selected = self.select_local()
        check = lambda value: P._origin_request(value, OPERATION, self.root, 'local', 'fixture-daemon')
        self.assertEqual(check(selected), selected)
        for changes in ({'origin': 'https://127.0.0.1:9443'}, {'origin': 'https://LOCALHOST:9443'},
                        {'address': '127.0.0.2'}, {'address': '0.0.0.0'}, {'origin': ORIGIN_URL},
                        {'dashboardHost': DASHBOARD}, {'schema': P.ORIGIN_REQUEST, 'dashboardHost': DASHBOARD}):
            with self.subTest(changes=changes), self.assertRaises(ValueError):
                check({**selected, **changes})

    def test_local_review_stage_commit_and_replay_never_require_the_public_proxy(self):
        self.select_local()
        preimage = copy.deepcopy(self.proxy)
        with mock.patch.object(self.observations, 'ingress', side_effect=AssertionError('public ingress check')):
            self.review_and_ingress()
            review = json.loads((self.origin_dir / 'review.json').read_bytes())
            self.assertEqual(review['ingress'], P.LOCAL_ORIGIN_INGRESS)
            self.assertIsNone(review['guardSha256'])
            self.assertEqual(review['dashboardHosts'], [])
            receipt = json.loads((self.origin_dir / 'ingress-receipt.json').read_bytes())
            self.assertEqual(receipt['evidence'], P.LOCAL_ORIGIN_EVIDENCE)
            self.stop(self.main)
            plan_sha = self.run_phase('stage')['planSha256']
            plan = json.loads((self.origin_dir / 'v1-plan.json').read_bytes())
            self.authorization = self.authorization.with_name(OPERATION + '.json')
            self.assertEqual(admission_fixture.authorize(self, plan), plan_sha)
            complete = self.run_phase('commit', self.authorization_sha)
            self.assertEqual(self.run_phase('commit', self.authorization_sha), complete)
        self.assertTrue(self.environment.read_bytes().startswith(OLD_ENV))
        self.assertEqual(json.loads((self.config / P.C.CONFIG_NAME).read_bytes())['origin'], P.LOCAL_RECOVERY_ORIGIN)
        self.assertFalse(self.guard_file.exists())
        self.assertEqual(self.proxy, preimage)
        self.observations.probes.assert_not_called()

    def test_prepare_local_derives_and_replays_a_review_without_changing_running_core(self):
        check = mock.Mock()
        with mock.patch.object(self.observations, 'ingress', side_effect=AssertionError('public ingress check')):
            receipt = self.actor.prepare_local(self.edge['generation'], self.edge['receiptSha256'],
                                               custody=CUSTODY, source_check=check)
            self.assertEqual(self.actor.prepare_local(self.edge['generation'], self.edge['receiptSha256'],
                                                       custody=CUSTODY, source_check=check), receipt)
        self.assertEqual(receipt['phase'], 'awaits-origin-approval')
        base = self.origin_dir.parent / receipt['operationId']
        request = json.loads((base / 'request.json').read_bytes())
        self.assertEqual(receipt['operationId'], P.digest({key: value for key, value in request.items() if key != 'operationId'}))
        self.assertEqual(request['origin'], P.LOCAL_RECOVERY_ORIGIN)
        self.assertEqual(P.digest((base / 'review.json').read_bytes()), receipt['reviewSha256'])
        self.assertFalse((base / 'approval.json').exists())
        self.assertFalse(self.fence.exists())
        self.assertFalse(self.guard_file.exists())
        self.assertEqual(self.environment.read_bytes(), OLD_ENV)
        self.assertEqual(self.effects, [])
        check.assert_called()

    def test_prepare_local_refuses_changed_edge_before_creating_a_review(self):
        self.observations.registered_edge.side_effect = ValueError('selection changed')
        check = mock.Mock()
        with self.assertRaises(ValueError):
            self.actor.prepare_local(self.edge['generation'], self.edge['receiptSha256'],
                                     custody=CUSTODY, source_check=check)
        check.assert_not_called()
        self.assertEqual(list(self.origin_dir.parent.iterdir()), [self.origin_dir])
        self.assertEqual(self.effects, [])

    def test_guided_register_keeps_existing_recovery_authority_under_manual_review(self):
        result = self.actor.register_local(self.edge['generation'], self.edge['receiptSha256'],
                                           custody=CUSTODY, source_check=lambda: None)
        self.assertEqual(result['phase'], 'awaits-origin-approval')
        operation = P._origin_operation_path(self.namespace, result['operationId'])
        self.assertFalse((operation / 'approval.json').exists())
        self.assertFalse((operation / 'ingress-receipt.json').exists())
        self.assertEqual(self.effects, [])

    def test_rerun_from_a_new_installer_copy_prepares_its_own_review(self):
        check = mock.Mock()
        args = (self.edge['generation'], self.edge['receiptSha256'])
        original = self.actor.prepare_local(*args, custody=CUSTODY, source_check=check)
        original_path = P._origin_operation_path(self.actor.namespace, original['operationId']) / 'review.json'
        original_body = original_path.read_bytes()
        new_custody = {'selectionSha256': '1' * 64, 'hostCopySha256': '2' * 64}
        prepared = self.actor.prepare_local(*args, custody=new_custody, source_check=check)
        self.assertNotEqual(prepared['operationId'], original['operationId'])
        self.assertEqual(prepared['phase'], 'awaits-origin-approval')
        self.assertEqual(self.actor.prepare_local(*args, custody=new_custody, source_check=check), prepared)
        self.assertEqual(original_path.read_bytes(), original_body)
        new_path = P._origin_operation_path(self.actor.namespace, prepared['operationId']) / 'review.json'
        self.assertEqual(P.digest(new_path.read_bytes()), prepared['reviewSha256'])
        self.assertEqual(json.loads(new_path.read_bytes())['custody'], new_custody)
        self.assertFalse(new_path.with_name('approval.json').exists())
        approval = P.canonical({'schema': P.ORIGIN_APPROVAL, 'operationId': original['operationId'],
                                'installationId': self.installation, 'reviewSha256': original['reviewSha256'],
                                'approvalId': '3' * 64})
        self.write(original_path.with_name('.approval.json.pending'), approval)
        with self.assertRaises(ValueError):
            self.actor.prepare_local(*args, custody=new_custody, source_check=check)
        original_path.with_name('.approval.json.pending').rename(original_path.with_name('approval.json'))
        with self.assertRaises(ValueError):
            self.actor.prepare_local(*args, custody=new_custody, source_check=check)
        self.assertEqual(original_path.with_name('approval.json').read_bytes(), approval)
        self.assertEqual(original_path.read_bytes(), original_body)
        self.assertFalse(self.fence.exists())
        self.assertEqual(self.environment.read_bytes(), OLD_ENV)
        self.assertEqual(self.effects, [])

    def test_local_stage_refuses_edge_drift_and_does_not_write_the_environment(self):
        self.select_local()
        self.review_and_ingress()
        self.stop(self.main)
        self.observations.registered_edge.return_value = {**self.edge, 'certificateSha256': '0' * 64}
        with self.assertRaises(ValueError):
            self.run_phase('stage')
        self.assertEqual(self.environment.read_bytes(), OLD_ENV)
        self.assertEqual(self.effects, [])
        self.assertFalse(self.fence.exists())

    def test_same_guard_config_last_and_completed_replay(self):
        stage = self.staged()
        self.check_guard()
        self.assertEqual(self.run_phase('stage'), stage)
        self.assertEqual([item[0] for item in self.effects], ['create','rename','rename'])
        named = self.named('runtipi')
        self.assertEqual((named['State']['Pid'], named['State']['Status']), (0, 'created'))
        self.assertEqual(named['Config']['Env'][:-1], self.main['Config']['Env'])
        self.assertEqual(named['Config']['Env'][-1], P.ORIGIN_KEY + '=' + ORIGIN_URL)
        self.assertTrue(self.environment.read_bytes().startswith(OLD_ENV))
        self.assertEqual((self.config/P.C.CONFIG_NAME).read_bytes(), self.old_admission)
        complete = self.run_phase('commit', self.authorization_sha)
        self.assertFalse(self.fence.exists())
        self.assertEqual(json.loads((self.namespace/P.HISTORY).read_bytes())['generation'], 2)
        self.assertEqual(json.loads((self.config/P.C.CONFIG_NAME).read_bytes())['origin'], ORIGIN_URL)
        self.assertEqual((self.origin_dir/'prior-history.json').read_bytes(), self.old_history)
        self.assertEqual((self.origin_dir/'prior-admission.json').read_bytes(), self.old_admission)
        self.assertEqual(self.run_phase('commit', self.authorization_sha), complete)
        self.assertEqual(len(self.effects), 3)
        self.assertEqual(named['NetworkSettings']['Networks']['tipi_main_network']['NetworkID'], '')

    def retained_app_storage(self, current=None):
        current = self.named('runtipi') if current is None else current
        observations = SimpleNamespace(named=self.named, network=self.network, local_daemon=self.observations.local_daemon,
                                       retained_names=lambda: {raw['Name'][1:]: raw['Id'] for raw in self.objects.values()
                                                               if raw['Name'].startswith('/runtipi-origin-')})
        with (self.host.host_lock(self.root), mock.patch.object(P, 'OriginObservations', return_value=observations)):
            reader = P.OriginAppStorageRetention(self.service, {'raw': current, 'controller': {'id': current['Id']},
                                                               'daemonSha256': P.digest(b'fixture-daemon')})
            return reader.snapshot()

    def test_terminal_prior_is_attested_without_retiring_its_exact_container(self):
        self.staged()
        with self.assertRaises(ValueError):
            self.retained_app_storage()
        self.run_phase('commit', self.authorization_sha)
        started, finished = '2026-12-05T09:00:00.123456789Z', '2026-12-05T09:01:00Z'
        self.main['State'].update(StartedAt=started, FinishedAt=finished)
        expected = [{'id': self.main['Id'], 'imageId': self.main['Image'], 'startedAt': started, 'finishedAt': finished}]
        self.assertEqual(self.retained_app_storage(), expected)
        latest = {**self.named('runtipi'), 'Id': '5' * 64}
        self.assertEqual(self.retained_app_storage(latest), expected)
        self.assertEqual([item[0] for item in self.effects], ['create', 'rename', 'rename'])
        with self.assertRaises(ValueError):
            self.retained_app_storage(self.main)
        for section, changes in [('State', {'Pid': 5}), ('HostConfig', {'RestartPolicy': {'Name':'always', 'MaximumRetryCount':0}}),
                                 ('Config', {'Image': 'changed'})]:
            previous = self.main[section].copy()
            self.main[section].update(changes)
            with self.subTest(section=section), self.assertRaises(ValueError):
                self.retained_app_storage()
            self.main[section] = previous
        foreign = self.container('8', 'runtipi-origin-prior-' + '8' * 32)
        self.objects[foreign['Id']] = foreign
        self.assertEqual(self.retained_app_storage(), expected)
        (self.origin_dir.parent / ('8' * 64)).mkdir(mode=0o700)
        self.assertEqual(self.retained_app_storage(), expected)

    def test_completed_prior_keeps_dns_receipts_across_docker_restart_defaults(self):
        dns_fields = ('Dns', 'DnsOptions', 'DnsSearch')
        self.main['HostConfig'].update(Dns=None, DnsOptions=[], DnsSearch=None)
        self.staged()
        self.run_phase('commit', self.authorization_sha)
        self.main['State'].update(StartedAt='2026-12-05T09:00:00Z', FinishedAt='2026-12-05T09:01:00Z')
        expected = self.retained_app_storage()
        self.assertEqual(len(expected), 1)
        receipt_names = ('review.json', 'create-intent.json', 'complete.json')
        old_receipts = {name: (self.origin_dir / name).read_bytes() for name in receipt_names}

        self.main['HostConfig'].update({field: [] for field in dns_fields})
        self.assertEqual(self.retained_app_storage(), expected)
        self.assertEqual({name: (self.origin_dir / name).read_bytes() for name in receipt_names}, old_receipts)
        self.assertEqual([self.main['HostConfig'][field] for field in dns_fields], [[], [], []])

        for field, configured in zip(dns_fields, (['192.0.2.53'], ['ndots:2'], ['test.example'])):
            with self.subTest(field=field), mock.patch.dict(self.main['HostConfig'], {field: configured}):
                with self.assertRaises(ValueError):
                    self.retained_app_storage()
        with mock.patch.dict(self.main['HostConfig'], {'DnsOptions': 'unexpected shape'}):
            with self.assertRaises(ValueError):
                self.retained_app_storage()

    def test_terminal_aborted_candidate_requires_its_exact_durable_identity(self):
        self.staged()
        approval = P.canonical({'schema': P.ORIGIN_ABORT + '.approval', 'operationId': OPERATION,
                                'installationId': self.installation, 'reviewSha256': self.review_sha,
                                'approvalSha256': self.approval_sha, 'approvalId': '5' * 64})
        self.write(self.origin_dir / 'abort.json', approval)
        self.run_phase('abort', P.digest(approval))
        name = 'runtipi-origin-aborted-' + OPERATION[:32]
        aborted = self.named(name)
        expected = [{'id': aborted['Id'], 'imageId': aborted['Image'], 'startedAt': P.ORIGIN_ZERO_TIME,
                     'finishedAt': P.ORIGIN_ZERO_TIME}]
        self.assertEqual(self.retained_app_storage(), expected)
        self.assertEqual(self.retained_app_storage({**self.named('runtipi'), 'Id': '5' * 64}), expected)
        self.objects[aborted['Id']]['State']['StartedAt'] = '2026-12-05T09:00:00Z'
        with self.assertRaises(ValueError):
            self.retained_app_storage()
        self.objects[aborted['Id']]['State']['StartedAt'] = P.ORIGIN_ZERO_TIME
        (self.origin_dir / 'candidate.json').unlink()
        with self.assertRaises(ValueError):
            self.retained_app_storage()

    def test_unchanged_existing_origin_keeps_exact_stopped_main(self):
        old = self.manager.request('unmanaged', ORIGIN_URL, unmanaged_adoption=True)
        plan = self.manager.review(old)
        admission_fixture.authorize(self, plan)
        self.manager.apply(old, approved_plan_sha256=P.digest(plan), authorization=self.authorization,
                           authorization_sha256=self.authorization_sha)
        self.main['Config']['Env'].append(P.ORIGIN_KEY + '=' + ORIGIN_URL)
        current = OLD_ENV + (P.ORIGIN_KEY + "='" + ORIGIN_URL + "'\n").encode()
        self.write(self.environment, current)
        self.staged()
        self.assertEqual(self.effects, [])
        self.assertEqual(self.environment.read_bytes(), current)
        self.assertEqual(self.named('runtipi')['Id'], self.main['Id'])
        self.assertFalse((self.origin_dir/'candidate.json').exists())
        self.assertEqual(self.run_phase('commit', self.authorization_sha)['phase'], 'complete')
        self.assertEqual(json.loads((self.namespace/P.HISTORY).read_bytes())['generation'], 3)

    def test_lost_create_and_rename_reopen_only_owned_candidate(self):
        self.review_and_ingress()
        self.stop(self.main)
        self.stop(self.proxy)
        create, rename = self.create, self.rename
        def lost_create(name, body):
            create(name, body)
            raise OSError('lost reply after create')
        with mock.patch.object(self.observations, 'create', side_effect=lost_create):
            with self.assertRaises(OSError):
                self.run_phase('stage')
        self.check_guard()
        def lost_rename(identity, name):
            rename(identity, name)
            raise OSError('lost reply after rename')
        with mock.patch.object(self.observations, 'rename', side_effect=lost_rename):
            with self.assertRaises(OSError):
                self.run_phase('stage')
        self.assertEqual(self.run_phase('stage')['phase'], 'awaits-v1-approval')
        self.assertEqual([item[0] for item in self.effects], ['create','rename','rename'])

    def test_failure_before_and_after_config_last_completes_forward(self):
        self.staged()
        write = P._write_storage
        success = False
        def failpoint(authority, directory, name, body, *, previous):
            if name == P.C.CONFIG_NAME:
                self.check_guard()
                if success:
                    write(authority, directory, name, body, previous=previous)
                raise OSError('simulated lost config completion')
            return write(authority, directory, name, body, previous=previous)
        for success in (False, True):
            with mock.patch.object(P, '_write_storage', side_effect=failpoint):
                with self.assertRaises(OSError):
                    self.run_phase('commit', self.authorization_sha)
            self.check_guard()
            self.assertEqual(json.loads((self.namespace/P.HISTORY).read_bytes())['generation'], 2)
        self.assertEqual(self.run_phase('commit', self.authorization_sha)['phase'], 'complete')
        self.assertFalse(self.fence.exists())

    def test_approved_abort_retains_candidate_and_restores_prior_bytes(self):
        self.staged()
        terminal = {'schema':P.ORIGIN_ABORT + '.approval','operationId':OPERATION,'installationId':self.installation,
                    'reviewSha256':self.review_sha,'approvalSha256':self.approval_sha,'approvalId':'5' * 64}
        body = P.canonical(terminal)
        self.write(self.origin_dir/'abort.json', body)
        result = self.run_phase('abort', P.digest(body))
        self.assertEqual(self.environment.read_bytes(), OLD_ENV)
        self.assertFalse(self.guard_file.exists())
        self.assertEqual(self.named('runtipi')['Id'], self.main['Id'])
        self.assertIsNotNone(self.named('runtipi-origin-aborted-' + OPERATION[:32]))
        self.assertEqual(self.run_phase('abort', P.digest(body)), result)
        self.assertFalse(self.fence.exists())
        with self.assertRaises(ValueError):
            self.run_phase('commit', self.authorization_sha)

    def test_substituted_env_and_foreign_approval_keep_guard_and_prior_v1(self):
        self.staged()
        with self.assertRaises(ValueError):
            self.run_phase('commit', '0' * 64)
        self.write(self.environment, OLD_ENV + b'foreign substitution')
        with self.assertRaises(ValueError):
            self.run_phase('commit', self.authorization_sha)
        self.check_guard()
        self.assertEqual((self.namespace/P.HISTORY).read_bytes(), self.old_history)
        self.assertEqual((self.config/P.C.CONFIG_NAME).read_bytes(), self.old_admission)

    def test_network_drift_and_active_writer_journal_block_before_effects(self):
        self.review_and_ingress()
        self.stop(self.main)
        self.stop(self.proxy)
        attachment = self.main['NetworkSettings']['Networks']['tipi_main_network']
        attachment['Aliases'].append('changed')
        with self.assertRaises(ValueError):
            self.run_phase('stage')
        attachment['Aliases'].pop()
        with mock.patch.object(self.manager, '_journal', side_effect=ValueError('active writer')):
            with self.assertRaises(ValueError):
                self.run_phase('stage')
        self.assertFalse(self.fence.exists())
        self.assertEqual(self.effects, [])

    def test_previously_started_candidate_or_changed_network_never_commits(self):
        self.staged()
        candidate = self.objects[self.named('runtipi')['Id']]
        candidate['State']['Status'] = 'exited'
        with self.assertRaises(ValueError):
            self.run_phase('commit', self.authorization_sha)
        candidate['State']['Status'] = 'created'
        candidate['NetworkSettings']['Networks']['tipi_main_network']['Aliases'].append('crossed')
        with self.assertRaises(ValueError):
            self.run_phase('commit', self.authorization_sha)
        self.check_guard()
        self.assertEqual((self.config/P.C.CONFIG_NAME).read_bytes(), self.old_admission)

    def test_midflight_restart_cannot_cross_v1_config_last(self):
        self.staged()
        candidate = self.objects[self.named('runtipi')['Id']]
        writer = P._write_storage
        def drift(authority, directory, name, body, *, previous):
            result = writer(authority, directory, name, body, previous=previous)
            if name == P.HISTORY:
                candidate['State']['Status'] = 'exited'
            return result
        with mock.patch.object(P, '_write_storage', side_effect=drift):
            with self.assertRaises(ValueError):
                self.run_phase('commit', self.authorization_sha)
        self.check_guard()
        self.assertEqual((self.config/P.C.CONFIG_NAME).read_bytes(), self.old_admission)

    def test_v1_approval_inode_must_remain_bound_through_history_and_config(self):
        self.staged()
        writer = P._write_storage
        def substitute(authority, directory, name, body, *, previous):
            result = writer(authority, directory, name, body, previous=previous)
            if name == P.HISTORY:
                temporary = self.authorization.with_suffix('.tmp')
                self.write(temporary, self.authorization.read_bytes())
                os.replace(temporary, self.authorization)
            return result
        with mock.patch.object(P, '_write_storage', side_effect=substitute):
            with self.assertRaises(ValueError):
                self.run_phase('commit', self.authorization_sha)
        self.check_guard()
        self.assertEqual((self.config/P.C.CONFIG_NAME).read_bytes(), self.old_admission)
        self.assertIsNone(self.host.CAPTURE_READ_DEADLINE.get())

    def test_failed_ingress_reverts_only_known_guard_and_cannot_reapply(self):
        self.observations.probes.side_effect = ValueError('TLS indeterminate')
        with self.assertRaises(ValueError):
            self.review_and_ingress()
        self.assertFalse(self.guard_file.exists())
        self.assertTrue((self.origin_dir/'ingress-failed.json').is_file())
        with self.assertRaises(ValueError):
            self.run_phase('ingress')
        self.assertFalse(self.fence.exists())
        self.assertEqual(self.effects, [])

    def test_deployed_cookie_host_cannot_be_selected_as_recovery_alias(self):
        self.write(self.environment, OLD_ENV + b'DOMAIN=' + HOST.encode() + b'\n')
        with self.assertRaises(ValueError):
            self.run_phase('review')
        self.assertFalse(self.guard_file.exists())
        self.assertFalse(self.fence.exists())

    def test_unsafe_alternate_mount_or_unknown_admission_precludes_writes(self):
        self.review_and_ingress()
        self.stop(self.main)
        self.stop(self.proxy)
        self.write(self.proxy_directory/'traefik.yml', b'replaced')
        with self.assertRaises(ValueError):
            self.run_phase('stage')
        self.assertFalse(self.fence.exists())
        self.assertEqual(self.effects, [])
        self.assertEqual(self.environment.read_bytes(), OLD_ENV)


class InitialOriginTests(unittest.TestCase):
    def setUp(self):
        self.fixture = ProtectedOriginTests('runTest')
        self.addCleanup(self.fixture.doCleanups)
        self.fixture.setUp(with_predecessor=False)

    def start_published_origin(self):
        f = self.fixture
        f.use_published_reader()
        f.select_local()
        f.review_and_ingress()
        f.stop(f.main)
        review = json.loads((f.origin_dir / 'review.json').read_bytes())
        self.assertEqual(review['hostEnrollment']['priorSha256'], P.digest(f.prior_enrollment))
        return f, review

    def capture_file_write(self, phase, name, position):
        f = self.fixture
        writer = P._write_storage

        def interrupt(authority, directory, candidate, body, *, previous):
            if candidate != name:
                return writer(authority, directory, candidate, body, previous=previous)
            f.check_guard()
            if position == 'before-rename':
                f.write(f.root / ('.' + name + '.pending'), body)
            else:
                writer(authority, directory, candidate, body, previous=previous)
            raise OSError('simulated stopped writer')

        with (mock.patch.object(P, '_write_storage', side_effect=interrupt),
              self.assertRaisesRegex(OSError, 'stopped writer')):
            f.run_phase(*phase)

    def test_published_reader_accepts_exact_successor_after_dotenv_write_interruption(self):
        f, review = self.start_published_origin()
        self.capture_file_write(('stage',), '.env', 'after-rename')
        self.assertEqual(P.digest(f.environment.read_bytes()), review['newEnvironmentSha256'])
        self.assertEqual(f.enrollment_file.read_bytes(), f.prior_enrollment)
        with self.assertRaisesRegex(ValueError, 'not enrolled'):
            f.service.current_manifest()
        result = f.run_phase('stage')
        self.assertEqual(f.run_phase('stage'), result)
        successor = f.enrollment_file.read_bytes()
        self.assertEqual(P.digest(successor), review['hostEnrollment']['successorSha256'])
        expected = json.loads(f.prior_enrollment)
        expected['files']['.env'] = review['newEnvironmentSha256']
        self.assertEqual(json.loads(successor), expected)
        self.assertEqual(f.service.current_manifest(), f.published)
        f.authorization = f.authorization.with_name(OPERATION + '.json')
        plan = json.loads((f.origin_dir / 'v1-plan.json').read_bytes())
        self.assertEqual(admission_fixture.authorize(f, plan), result['planSha256'])
        complete = f.run_phase('commit', f.authorization_sha)
        self.assertEqual(f.run_phase('commit', f.authorization_sha), complete)
        self.assertEqual(f.service.current_manifest(), f.published)
        self.assertEqual(f.enrollment_file.read_bytes(), successor)

    def test_published_reader_resumes_exact_pending_dotenv(self):
        f, review = self.start_published_origin()
        self.capture_file_write(('stage',), '.env', 'before-rename')
        self.assertEqual(f.environment.read_bytes(), OLD_ENV)
        self.assertEqual(f.enrollment_file.read_bytes(), f.prior_enrollment)
        self.assertEqual(f.service.current_manifest(), f.published)
        f.run_phase('stage')
        self.assertEqual(P.digest(f.environment.read_bytes()), review['newEnvironmentSha256'])
        self.assertFalse((f.root / '..env.pending').exists())
        self.assertEqual(f.service.current_manifest(), f.published)

    def test_published_commit_refuses_same_contents_with_unapproved_bytes(self):
        f, _ = self.start_published_origin()
        result = f.run_phase('stage')
        plan = json.loads((f.origin_dir / 'v1-plan.json').read_bytes())
        f.authorization = f.authorization.with_name(OPERATION + '.json')
        self.assertEqual(admission_fixture.authorize(f, plan), result['planSha256'])
        successor = f.enrollment_file.read_bytes()
        f.write(f.enrollment_file, successor + b' ')
        self.assertEqual(f.service.current_manifest(), f.published)
        with self.assertRaises(ValueError):
            f.run_phase('commit', f.authorization_sha)
        self.assertFalse((f.config / P.C.CONFIG_NAME).exists())
        f.check_guard()
        f.write(f.enrollment_file, successor)
        self.assertEqual(f.run_phase('commit', f.authorization_sha)['phase'], 'complete')

    def test_published_reader_resumes_exact_pending_enrollment(self):
        f, review = self.start_published_origin()
        self.capture_file_write(('stage',), f.host.STATE_NAME, 'before-rename')
        self.assertEqual(f.effects, [])
        f.run_phase('stage')
        self.assertEqual(f.service.current_manifest(), f.published)
        self.assertEqual(P.digest(f.enrollment_file.read_bytes()), review['hostEnrollment']['successorSha256'])
        self.assertFalse((f.root / ('.' + f.host.STATE_NAME + '.pending')).exists())

    def test_published_reader_recovers_rollback_interrupted_after_restoring_enrollment(self):
        f, _ = self.start_published_origin()
        f.run_phase('stage')
        body = P.canonical({'schema': P.ORIGIN_ABORT + '.approval', 'operationId': OPERATION,
                            'installationId': f.installation, 'reviewSha256': f.review_sha,
                            'approvalSha256': f.approval_sha, 'approvalId': '5' * 64})
        f.write(f.origin_dir / 'abort.json', body)
        abort = ('abort', P.digest(body))
        self.capture_file_write(abort, f.host.STATE_NAME, 'after-rename')
        self.assertEqual(f.enrollment_file.read_bytes(), f.prior_enrollment)
        self.assertNotEqual(f.environment.read_bytes(), OLD_ENV)
        f.check_guard()
        receipt = f.run_phase(*abort)
        self.assertEqual(f.run_phase(*abort), receipt)
        self.assertEqual(f.enrollment_file.read_bytes(), f.prior_enrollment)
        self.assertEqual(f.environment.read_bytes(), OLD_ENV)
        self.assertEqual(f.service.current_manifest(), f.published)
        self.assertFalse(f.fence.exists())

    def test_published_reader_aborts_exact_pending_stage_enrollment(self):
        f, _ = self.start_published_origin()
        self.capture_file_write(('stage',), f.host.STATE_NAME, 'before-rename')
        pending = f.root / ('.' + f.host.STATE_NAME + '.pending')
        staged = pending.read_bytes()
        body = P.canonical({'schema': P.ORIGIN_ABORT + '.approval', 'operationId': OPERATION,
                            'installationId': f.installation, 'reviewSha256': f.review_sha,
                            'approvalSha256': f.approval_sha, 'approvalId': '5' * 64})
        f.write(f.origin_dir / 'abort.json', body)
        f.write(pending, staged + b' ')
        with self.assertRaises(ValueError):
            f.run_phase('abort', P.digest(body))
        self.assertEqual(pending.read_bytes(), staged + b' ')
        self.assertFalse((f.origin_dir / 'abort-intent.json').exists())
        f.write(pending, staged)
        f.run_phase('abort', P.digest(body))
        self.assertFalse(pending.exists())
        self.assertEqual(f.enrollment_file.read_bytes(), f.prior_enrollment)
        self.assertEqual(f.environment.read_bytes(), OLD_ENV)
        self.assertEqual(f.service.current_manifest(), f.published)

    def test_abort_resumes_exact_pending_dotenv_restore(self):
        f, _ = self.start_published_origin()
        f.run_phase('stage')
        body = P.canonical({'schema': P.ORIGIN_ABORT + '.approval', 'operationId': OPERATION,
                            'installationId': f.installation, 'reviewSha256': f.review_sha,
                            'approvalSha256': f.approval_sha, 'approvalId': '5' * 64})
        f.write(f.origin_dir / 'abort.json', body)
        abort = ('abort', P.digest(body))
        self.capture_file_write(abort, '.env', 'before-rename')
        self.assertEqual(f.enrollment_file.read_bytes(), f.prior_enrollment)
        self.assertEqual((f.root / '..env.pending').read_bytes(), OLD_ENV)
        f.run_phase(*abort)
        self.assertFalse((f.root / '..env.pending').exists())
        self.assertEqual(f.service.current_manifest(), f.published)

    def test_changed_dotenv_does_not_rebind_retained_enrollment(self):
        f = self.fixture
        f.select_local()
        unsupported = json.loads(f.prior_enrollment)
        unsupported['schema'] = f.host.IDENTITY.RETAINED_SCHEMA
        f.write(f.enrollment_file, P._encoded(unsupported))
        with self.assertRaises(ValueError):
            f.run_phase('review')
        self.assertEqual(f.environment.read_bytes(), OLD_ENV)
        self.assertEqual(json.loads(f.enrollment_file.read_bytes()), unsupported)
        self.assertFalse(f.fence.exists())
        self.assertEqual(f.effects, [])

    def test_published_origin_refuses_unreviewed_state_and_other_configuration(self):
        f, _ = self.start_published_origin()
        f.write(f.enrollment_file, f.prior_enrollment + b' ')
        with self.assertRaises(ValueError):
            f.run_phase('stage')
        self.assertFalse(f.fence.exists())
        f.write(f.enrollment_file, f.prior_enrollment)
        self.capture_file_write(('stage',), '.env', 'after-rename')
        f.write(f.root / 'docker-compose.yml', b'services: {foreign: {}}\n')
        with self.assertRaises(ValueError):
            f.run_phase('stage')
        self.assertEqual(f.enrollment_file.read_bytes(), f.prior_enrollment)
        self.assertEqual(f.effects, [])
        f.check_guard()

    def test_reports_local_transport_only_after_verifying_the_held_certificate_and_live_endpoint(self):
        fixture = self.fixture
        observed = mock.Mock()
        observed.local_daemon.return_value = 'fixture-daemon'
        observed.local_tls.return_value.__enter__ = mock.Mock(return_value={'ca': 'fixture-ca', 'certificateSha256': 'a' * 64})
        observed.local_tls.return_value.__exit__ = mock.Mock(return_value=False)
        with (mock.patch.object(P, 'OriginObservations', return_value=observed),
              mock.patch.object(P.ssl, 'create_default_context') as trust,
              mock.patch.object(P, '_origin_probe', return_value={'status': 503, 'cookies': [], 'location': None}) as tls):
            self.assertEqual(P.prepared_local_transport(fixture.service), 'https://localhost:9443/sentinel/recovery/')
            observed.local_tls.assert_called_once_with(fixture.installation, 'fixture-daemon')
            trust.assert_called_once_with(cadata='fixture-ca')
            self.assertEqual(tls.call_args.kwargs['leaf_sha'], 'a' * 64)
            tls.return_value = {'status': 503, 'cookies': ['unexpected'], 'location': None}
            with self.assertRaises(ValueError):
                P.prepared_local_transport(fixture.service)

    def test_guided_prepare_derives_a_read_only_review_for_a_first_local_admission(self):
        f = self.fixture
        result = f.actor.prepare_local(f.edge['generation'], f.edge['receiptSha256'], custody=CUSTODY, source_check=lambda: None)
        self.assertEqual(result['phase'], 'awaits-origin-approval')
        review = json.loads((f.origin_dir.parent / result['operationId'] / 'review.json').read_bytes())
        self.assertEqual((review['oldOrigin'], review['oldHistorySha256'], review['oldAdmissionSha256'], review['priorJournal']),
                         (None, None, None, None))
        self.assertEqual(review['priorOriginFields'], {'dotenv': False, 'container': False})
        new_custody = {**CUSTODY, 'hostCopySha256': '4' * 64}
        new = f.actor.prepare_local(f.edge['generation'], f.edge['receiptSha256'], custody=new_custody, source_check=lambda: None)
        self.assertNotEqual(result['operationId'], new['operationId'])
        self.assertEqual(new['phase'], 'awaits-origin-approval')
        new_review = json.loads((f.origin_dir.parent / new['operationId'] / 'review.json').read_bytes())
        self.assertEqual(new_review['custody'], new_custody)
        self.assertIsNone(new_review['oldAdmissionSha256'])
        self.assertFalse((f.namespace / P.HISTORY).exists())
        self.assertFalse((f.namespace / P.ORIGIN_OPERATIONS).exists())
        self.assertEqual(f.environment.read_bytes(), OLD_ENV)
        self.assertEqual(f.effects, [])

    def test_guided_register_approves_first_local_ingress_without_stopping_core(self):
        f = self.fixture
        args = (f.edge['generation'], f.edge['receiptSha256'])
        original = f.actor.register_local(*args, custody=CUSTODY, source_check=lambda: None)
        self.assertEqual(original['phase'], 'ingress-registered')
        operation = P._origin_operation_path(f.namespace, original['operationId'])
        approved = (operation / 'approval.json').read_bytes()
        receipt = (operation / 'ingress-receipt.json').read_bytes()
        self.assertEqual(json.loads(approved)['reviewSha256'], original['reviewSha256'])
        self.assertEqual(P.digest(receipt), original['ingressSha256'])
        self.assertEqual(f.actor.register_local(*args, custody=CUSTODY, source_check=lambda: None), original)

        refreshed = {**CUSTODY, 'hostCopySha256': '4' * 64}
        successor = f.actor.register_local(*args, custody=refreshed, source_check=lambda: None)
        self.assertEqual(successor['phase'], 'ingress-registered')
        self.assertNotEqual(successor['operationId'], original['operationId'])
        self.assertEqual((operation / 'approval.json').read_bytes(), approved)
        self.assertEqual((operation / 'ingress-receipt.json').read_bytes(), receipt)
        self.assertFalse(f.fence.exists())
        self.assertFalse((f.namespace / P.HISTORY).exists())
        self.assertEqual(f.environment.read_bytes(), OLD_ENV)
        self.assertEqual(f.effects, [])

    def test_guided_registration_refuses_a_different_live_edge_before_writing_approval(self):
        f = self.fixture
        args = (f.edge['generation'], f.edge['receiptSha256'])
        review = f.actor.prepare_local(*args, custody=CUSTODY, source_check=lambda: None)
        f.observations.registered_edge.side_effect = [f.edge, f.edge, {**f.edge, 'certificateSha256': 'a' * 64}]
        with self.assertRaises(ValueError):
            f.actor.register_local(*args, custody=CUSTODY, source_check=lambda: None)
        operation = P._origin_operation_path(f.namespace, review['operationId'])
        self.assertFalse((operation / 'approval.json').exists())
        self.assertFalse((operation / 'ingress-receipt.json').exists())
        self.assertEqual(f.effects, [])

    def test_guided_registration_resumes_an_approval_written_before_an_interruption(self):
        f = self.fixture
        args = (f.edge['generation'], f.edge['receiptSha256'])
        review = f.actor.prepare_local(*args, custody=CUSTODY, source_check=lambda: None)
        original_save = f.actor._save

        def interrupt(directory, name, body):
            original_save(directory, name, body)
            if name == 'approval.json':
                raise OSError('Lost reply after approving the exact local route')

        with mock.patch.object(f.actor, '_save', side_effect=interrupt), self.assertRaisesRegex(OSError, 'Lost reply'):
            f.actor.register_local(*args, custody=CUSTODY, source_check=lambda: None)
        operation = P._origin_operation_path(f.namespace, review['operationId'])
        approval = (operation / 'approval.json').read_bytes()
        self.assertFalse((operation / 'ingress-receipt.json').exists())
        result = f.actor.register_local(*args, custody=CUSTODY, source_check=lambda: None)
        self.assertEqual(result['phase'], 'ingress-registered')
        self.assertEqual((operation / 'approval.json').read_bytes(), approval)
        self.assertEqual(f.effects, [])

    def test_stage_commit_and_replay_require_approval_for_the_first_local_admission(self):
        f = self.fixture
        f.select_local()
        proxy = copy.deepcopy(f.proxy)
        f.review_and_ingress()
        f.stop(f.main)
        stage = f.run_phase('stage')
        plan = json.loads((f.origin_dir / 'v1-plan.json').read_bytes())
        self.assertEqual(plan['previousGeneration'], 0)
        self.assertEqual((plan['previousHistorySha256'], plan['previousConfigSha256'], plan['journal']), (None, None, None))
        for filename in ('prior-history.json', 'prior-admission.json'):
            self.assertFalse((f.origin_dir / filename).exists())
        with self.assertRaises((FileNotFoundError, ValueError)):
            f.run_phase('commit', 'f' * 64)
        self.assertFalse((f.config / P.C.CONFIG_NAME).exists())
        f.authorization = f.authorization.with_name(OPERATION + '.json')
        self.assertEqual(admission_fixture.authorize(f, plan), stage['planSha256'])
        with mock.patch.object(f.actor, '_publish_local_origin', side_effect=OSError('lost receipt publication')):
            with self.assertRaises(OSError):
                f.run_phase('commit', f.authorization_sha)
        self.assertTrue((f.origin_dir / 'complete.json').is_file())
        self.assertFalse((f.namespace / P.ORIGIN_OPERATIONS).exists())
        result = f.run_phase('commit', f.authorization_sha)
        self.assertEqual(f.run_phase('commit', f.authorization_sha), result)
        self.assertFalse(f.origin_dir.exists())
        self.assertTrue((f.namespace / P.ORIGIN_OPERATIONS / OPERATION / 'complete.json').is_file())
        self.assertEqual(json.loads((f.namespace / P.HISTORY).read_bytes())['generation'], 1)
        self.assertEqual(json.loads((f.config / P.C.CONFIG_NAME).read_bytes())['origin'], P.LOCAL_RECOVERY_ORIGIN)
        self.assertFalse(f.fence.exists())
        self.assertEqual(f.proxy, proxy)

    def test_first_tailnet_admission_records_its_dedicated_route_and_preserves_the_proxy(self):
        f = self.fixture
        origin = 'https://recovery.example.ts.net:9443'
        path = f.origin_dir / 'request.json'
        request = {**f.select_local(), 'schema': P.ORIGIN_TAILSCALE_REQUEST, 'origin': origin, 'address': '127.0.0.2'}
        f.write(path, P.canonical(request))
        for changes in ({'address': '127.0.0.1'}, {'origin': P.LOCAL_RECOVERY_ORIGIN},
                        {'origin': 'https://recovery.node.example.ts.net:9443'}, {'dashboardHost': DASHBOARD}):
            with self.subTest(changes=changes), self.assertRaises(ValueError):
                P._origin_request({**request, **changes}, OPERATION, f.root, 'local', 'fixture-daemon')
        proxy = copy.deepcopy(f.proxy)
        with mock.patch.object(f.observations, 'ingress', side_effect=AssertionError('public ingress check')):
            f.review_and_ingress()
            receipt = json.loads((f.origin_dir / 'ingress-receipt.json').read_bytes())
            self.assertEqual(receipt['ingress'], P.TAILSCALE_ORIGIN_INGRESS)
            self.assertEqual(receipt['evidence'], P.TAILSCALE_ORIGIN_EVIDENCE)
            f.stop(f.main)
            stage = f.run_phase('stage')
            plan = json.loads((f.origin_dir / 'v1-plan.json').read_bytes())
            self.assertEqual(plan['previousGeneration'], 0)
            f.authorization = f.authorization.with_name(OPERATION + '.json')
            self.assertEqual(admission_fixture.authorize(f, plan), stage['planSha256'])
            complete = f.run_phase('commit', f.authorization_sha)
            self.assertEqual(f.run_phase('commit', f.authorization_sha), complete)
        self.assertEqual(json.loads((f.config / P.C.CONFIG_NAME).read_bytes())['origin'], origin)
        self.assertEqual(f.proxy, proxy)
        self.assertFalse(f.guard_file.exists())
        self.assertFalse(f.fence.exists())
        f.observations.probes.assert_not_called()

    def test_initial_local_review_refuses_residual_authority_and_a_preconfigured_origin(self):
        f = self.fixture
        f.select_local()
        remnants = (
            f.namespace / ('recovery-admission-' + '9' * 64 + '.json'),
            f.namespace / '.credential-floor-config-history',
            f.config / P.C.CONFIG_NAME,
            P.RECOVERY_SETUP,
        )
        for path in remnants:
            with self.subTest(path=path.name):
                f.write(path, b'{}')
                with self.assertRaises(ValueError):
                    f.run_phase('review')
                path.unlink()
        f.main['Config']['Env'].append(P.ORIGIN_KEY + '=https://existing.example')
        with self.assertRaises(ValueError):
            f.run_phase('review')
        self.assertFalse((f.origin_dir / 'review.json').exists())
        self.assertEqual(f.effects, [])

    def test_approved_initial_abort_restores_unmodified_environment_and_no_admission(self):
        f = self.fixture
        f.select_local()
        f.review_and_ingress()
        f.stop(f.main)
        f.run_phase('stage')
        body = P.canonical({'schema': P.ORIGIN_ABORT + '.approval', 'operationId': OPERATION,
                            'installationId': f.installation, 'reviewSha256': f.review_sha,
                            'approvalSha256': f.approval_sha, 'approvalId': '5' * 64})
        f.write(f.origin_dir / 'abort.json', body)
        result = f.run_phase('abort', P.digest(body))
        self.assertEqual(f.run_phase('abort', P.digest(body)), result)
        self.assertEqual(f.environment.read_bytes(), OLD_ENV)
        self.assertEqual(f.named('runtipi')['Id'], f.main['Id'])
        self.assertFalse(f.fence.exists())
        self.assertFalse((f.config / P.C.CONFIG_NAME).exists())
        self.assertFalse((f.namespace / P.HISTORY).exists())
        self.assertFalse((f.namespace / P.ORIGIN_OPERATIONS).exists())


class PackageTests(unittest.TestCase):
    def test_fixed_dispatch_builds_and_runs_from_verified_current_package(self):
        import subprocess
        import sys
        import tempfile

        bundle, launcher = load('orbis-installer-bundle'), load('install-orbis')
        root = Path(__file__).resolve().parents[1]
        candidates = {str(path.relative_to(root)):path.read_bytes() for path in (root/'scripts').iterdir()
                      if path.is_file() and bundle.ALLOWED.fullmatch(str(path.relative_to(root)))}
        unit = 'packaging/systemd/orbis-host.service'
        candidates[unit] = (root/unit).read_bytes()
        commit = 'e' * 40
        assets = bundle.build_installer(candidates, commit)
        manifest_bytes = assets[bundle.MANIFEST]
        manifest = launcher.verify_installer_manifest(manifest_bytes,
            {'commit':commit,'manifestSha256':bundle.sha(manifest_bytes)})
        runtime = launcher.verify_files(assets[bundle.ARCHIVE], manifest)
        self.assertEqual(runtime, {name: body for name, body in candidates.items() if name not in bundle.BUILD_ONLY})
        self.assertEqual(manifest['schema'], bundle.INSTALLER_SCHEMA)
        self.assertNotIn('scripts/orbis-host-recovery-origin.py', runtime)
        with tempfile.TemporaryDirectory(prefix='origin-verified-installer-') as folder:
            selected = Path(folder)
            for name, body in runtime.items():
                member = selected / name
                member.parent.mkdir(parents=True, exist_ok=True)
                member.write_bytes(body)
            entry = selected/'scripts/orbis-host-recovery-admission.py'
            outcome = subprocess.run([sys.executable, '-I', '-B', str(entry), 'origin', '--help'],
                cwd=selected, capture_output=True, text=True, timeout=15, check=True)
            self.assertIn('Prepare the retained Sentinel recovery origin', outcome.stdout)
            ordinary = subprocess.run([sys.executable, '-I', '-B', str(entry), '--help'],
                cwd=selected, capture_output=True, text=True, timeout=15, check=True)
            self.assertIn('review-bootstrap', ordinary.stdout)


if __name__ == '__main__':
    unittest.main()
