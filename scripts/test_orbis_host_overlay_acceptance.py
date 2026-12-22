import copy
import hashlib
import importlib.util
import itertools
import json
import os
import socket
import stat
import tempfile
import unittest
import uuid
from contextlib import nullcontext
from pathlib import Path
from types import SimpleNamespace
from unittest import mock


def load(name, key):
    spec = importlib.util.spec_from_file_location(key, Path(__file__).with_name(name))
    value = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(value)
    return value


M = load('orbis-host-maintenance-overlay.py', 'overlay_acceptance_fixture')
H = load('orbis-host.py', 'overlay_acceptance_host')
REAL_HOST_LOCK = H.host_lock
D = M.DRIVER


class IndependentConsoleTests(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.overlay = M.CoreOverlay.__new__(M.CoreOverlay)
        self.overlay.context = 'default'
        self.overlay.state = Path(directory.name)
        self.overlay.runtime = mock.Mock()
        self.target = 'a' * 64
        self.listener = 'b' * 64
        self.source = {'Image': 'sha256:' + 'c' * 64}
        self.page = '<!doctype html><script type="module">start()</script>'
        self.overlay.runtime.overlay_preflight.return_value = {
            'network': 'orbis', 'routers': {'main': {
                'rule': 'Host(`example.test`) && PathPrefix(`/`)', 'priority': 41, 'tls': True, 'entrypoint': 'websecure'}}}

    def test_serve_only_sentinel_document_above_the_reviewed_route(self):
        self.overlay.runtime.inspect.side_effect = [self.source, {'State': {'Running': True}}]
        with mock.patch.object(M.subprocess, 'check_output', side_effect=['', self.listener]) as docker:
            self.overlay.ensure_console(self.target, self.page)
        command = docker.call_args.args[0]
        self.assertEqual(command[-1], self.source['Image'])
        self.assertIn('io.orbis.role=controller', command)
        self.assertIn('--read-only', command)
        self.assertIn('--cap-drop=ALL', command)
        self.assertIn('ORBIS_CONSOLE=1', command)
        self.assertFalse(any('.sock' in value or 'ORBIS_KEY' in value for value in command))
        prefix = 'traefik.http.routers.orbis-sentinel-console-main.'
        self.assertIn(prefix + 'rule=(Host(`example.test`) && PathPrefix(`/`)) && (Path(`/recovery/`) || Path(`/recovery`))', command)
        self.assertIn(prefix + 'tls=true', command)
        self.assertIn(prefix + 'priority=42', command)
        path = self.overlay.state / 'sentinel-console.html'
        self.assertEqual(path.read_text(), self.page)
        self.assertEqual(stat.S_IMODE(path.stat().st_mode), 0o444)
        existing = {'Image': self.source['Image'], 'Name': '/orbis-sentinel-console', 'State': {'Running': True},
                    'Config': {'Entrypoint': ['/usr/local/bin/orbis-wake'],
                               'Labels': dict(command[i + 1].split('=', 1) for i, v in enumerate(command) if v == '--label')}}
        # Switching to a dashboard without orbis-wake must leave this listener alone.
        self.source['Image'] = 'sha256:' + 'd' * 64
        self.overlay.runtime.inspect.side_effect = [self.source, existing]
        with mock.patch.object(M.subprocess, 'check_output', return_value=self.listener) as docker:
            self.overlay.ensure_console(self.target, self.page)
        self.assertEqual(docker.call_count, 1)

    def test_refuse_unrelated_container_or_ambiguous_document(self):
        self.overlay.runtime.inspect.side_effect = [self.source, {'Name': '/orbis-sentinel-console', 'Config': {'Labels': {}}}]
        with mock.patch.object(M.subprocess, 'check_output', return_value=self.listener) as docker:
            for page in ('', self.page * 2, self.page + ' ' * 1048576, self.page):
                with self.assertRaises(ValueError):
                    self.overlay.ensure_console(self.target, page)
        self.assertEqual(docker.call_count, 1)
        self.assertFalse((self.overlay.state / 'sentinel-console.html').exists())


class SuspensionTests(unittest.TestCase):
    def setUp(self):
        self.target, self.responder, self.db, self.queue = (c * 64 for c in 'abcd')
        self.docker = ['/usr/bin/docker', '--context', 'default']
        self.containers = [
            {'Id': identity, 'Name': '/' + name, 'State': {'Status': 'running'},
             'HostConfig': {'PortBindings': {}}, 'NetworkSettings': {'Networks': {'runtipi_tipi_core_network': {}}},
             'Config': {'Labels': {'com.docker.compose.project': 'runtipi', 'com.docker.compose.service': name,
                                   'com.docker.compose.project.working_dir': '/srv/orbis'}}}
            for name, identity in zip(('runtipi', 'runtipi-db', 'runtipi-queue'), (self.target, self.db, self.queue))]
        self.network = {'Internal': True, 'Containers': {item['Id']: {} for item in self.containers}}

    def peers(self):
        with mock.patch.object(M.subprocess, 'check_output', side_effect=[json.dumps(self.containers), json.dumps([self.network])]):
            return M.suspension_peers(self.docker, self.target)

    def test_slow_power_listener_is_probed_again_without_creating_a_second_responder(self):
        overlay = mock.Mock(context='default')
        identifier = uuid.uuid4()
        service = 'orbis-sentinel-' + identifier.hex
        overlay.runtime.inspect.return_value = {'Image': 'controller'}
        overlay.runtime.overlay_preflight.return_value = {
            'proxyId': 'proxy', 'network': 'internal',
            'routers': {'web': {'rule': 'dashboard', 'entrypoint': 'web', 'priority': 20, 'tls': False}}}
        overlay.runtime.proxy_routers.return_value = {
            service + '-web@docker': {'status': 'enabled', 'service': service, 'rule': 'dashboard', 'priority': 20, 'entryPoints': ['web']}}
        with (mock.patch.object(M.subprocess, 'check_output', return_value=self.responder) as create,
              mock.patch.object(M.subprocess, 'run', side_effect=[SimpleNamespace(returncode=n) for n in (1, 0)]) as probe,
              mock.patch.object(M.time, 'sleep')):
            self.assertEqual(M.CoreOverlay.prepare_suspend(overlay, str(identifier), self.target), self.responder)
            create.assert_called_once()
            self.assertEqual(probe.call_count, 2)
            overlay.remove_suspend.assert_not_called()

    def test_stop_only_private_services(self):
        self.assertEqual(self.peers(), (self.db, self.queue))
        self.containers[2]['HostConfig']['PortBindings'] = {'5672/tcp': [{'HostIp': '127.0.0.1', 'HostPort': '5672'}]}
        self.assertEqual(self.peers(), (self.db, self.queue))
        self.containers[2]['HostConfig']['PortBindings'] = {'5672/tcp': [{'HostIp': '0.0.0.0', 'HostPort': '5672'}]}
        self.assertEqual(self.peers(), ())
        self.containers[2]['HostConfig']['PortBindings'] = {}
        self.network['Containers']['e' * 64] = {}
        self.assertEqual(self.peers(), ())
        del self.network['Containers']['e' * 64]
        self.containers[1]['HostConfig']['PortBindings'] = {'5432/tcp': [{}]}
        self.assertEqual(self.peers(), ())
        self.containers[1]['HostConfig']['PortBindings'] = {}
        self.containers[2]['Config']['Labels']['com.docker.compose.project.working_dir'] = '/other'
        self.assertEqual(self.peers(), ())

    def test_stop_private_db_when_legacy_queue_is_retired(self):
        containers_no_queue = self.containers[:2]
        network_no_queue = {'Internal': True, 'Containers': {self.target: {}, self.db: {}}}
        with mock.patch.object(
            M.subprocess,
            'check_output',
            side_effect=[M.subprocess.CalledProcessError(1, 'docker'), json.dumps(containers_no_queue), json.dumps([network_no_queue])],
        ):
            self.assertEqual(M.suspension_peers(self.docker, self.target), (self.db,))

    def test_only_park_initiating_host_with_socket_activated_sentinel(self):
        with (mock.patch.object(M.subprocess, 'check_output', return_value='123\n'),
              mock.patch.object(M.subprocess, 'run', return_value=SimpleNamespace(returncode=0)) as active):
            self.assertEqual(M.sleep_units(None), ())
            self.assertEqual(M.sleep_units(99), ())
            active.assert_not_called()
            self.assertEqual(M.sleep_units(123), (M.SENTINEL_UNIT, M.HOST_UNIT))
            active.return_value.returncode = 3
            self.assertEqual(M.sleep_units(123), ())

    def test_responder_exit_and_cli_resume_need_no_persistent_docker_client(self):
        with (mock.patch.object(M.subprocess, 'check_output', return_value='123'),
              mock.patch.object(M.os, 'pidfd_open', create=True, return_value=91),
              mock.patch.object(M.os, 'close') as close, mock.patch.object(M.select, 'poll') as poll,
              mock.patch.object(M.subprocess, 'Popen') as child):
            poll.return_value.poll.side_effect = [[], [], [(91, 1)], []]
            running = mock.Mock(side_effect=[M.subprocess.TimeoutExpired('inspect', 8), False, True])
            for _ in range(2):
                M.wait_for_power(self.docker, self.target, self.responder, running)
            self.assertEqual(running.call_args_list, [mock.call(self.target)] * 3)
            self.assertEqual(close.call_args_list, [mock.call(91)] * 2)
            child.assert_not_called()

    def test_systemd_wake_tracks_only_the_responder_scope(self):
        with mock.patch.object(M.subprocess, 'run', return_value=SimpleNamespace(returncode=0)) as run:
            self.assertFalse(M.arm_wake('invalid context', self.target, self.responder, (), ()))
            run.assert_not_called()
            self.assertTrue(M.arm_wake('default', self.target, self.responder, (self.db, self.queue), (M.HOST_UNIT,)))
            cmd = run.call_args.args[0]
            self.assertIn('--property=RemainAfterExit=yes', cmd)
            self.assertIn('--property=BindsTo=docker-' + self.responder + '.scope', cmd)
            self.assertEqual(cmd[-2].split()[-6:], ['--wake', 'default', self.target, 'parked', self.db, self.queue])
            self.assertEqual(cmd[-1], '/usr/bin/true')
            run.return_value.returncode = 3
            self.assertFalse(M.arm_wake('default', self.target, self.responder, (), ()))
            run.side_effect = [SimpleNamespace(returncode=0), M.subprocess.CalledProcessError(1, 'systemd-run')]
            self.assertFalse(M.arm_wake('default', self.target, self.responder, (), ()))

    def test_handoff_exits_without_a_waiter_or_early_resume(self):
        with (mock.patch.object(M, 'suspension_peers', return_value=()),
              mock.patch.object(M, 'container_running', return_value=True),
              mock.patch.object(M, 'arm_wake', return_value=True),
              mock.patch.object(M, 'wait_for_power') as wait, mock.patch.object(M, 'resume_dashboard') as resume,
              mock.patch.object(M.subprocess, 'run') as run):
            M.suspend_until_wake('default', self.target, self.responder)
            run.assert_called_once_with([*self.docker, 'stop', '--time', '45', self.target], timeout=60, check=True)
            wait.assert_not_called()
            resume.assert_not_called()

    def test_scope_exit_resumes_only_parked_services_and_never_waits_for_auto_remove(self):
        with (mock.patch.object(M.subprocess, 'run', return_value=SimpleNamespace(stdout='stopping')) as run,
              mock.patch.object(M, 'resume_dashboard') as resume):
            M.wake('default', self.target, 'parked', self.db, self.queue)
            resume.assert_not_called()
            run.return_value.stdout = 'running'
            M.wake('default', self.target, 'parked', self.db, self.queue)
            resume.assert_called_once_with(self.docker, self.target, (self.db, self.queue), (M.SENTINEL_UNIT, M.HOST_UNIT))
            M.wake('default', self.target, 'online')
            resume.assert_called_with(self.docker, self.target, (), ())
            M.wake('default', self.target, 'parked', self.db)
            resume.assert_called_with(self.docker, self.target, (self.db,), (M.SENTINEL_UNIT, M.HOST_UNIT))
            self.assertEqual(run.call_count, 4)
            with self.assertRaises(ValueError):
                M.wake('default', self.target, 'parked', self.db, self.queue, 'e' * 64)

    def test_hidden_responder_pid_waits_for_power(self):
        with (mock.patch.object(M.subprocess, 'check_output', return_value='0'),
              mock.patch.object(M.time, 'sleep') as sleep):
            running = mock.Mock(side_effect=[True, False, M.subprocess.CalledProcessError(1, 'inspect')])
            M.wait_for_power(self.docker, self.target, self.responder, running)
            sleep.assert_called_once_with(2)
            self.assertEqual(running.call_args_list, [mock.call(self.responder), mock.call(self.target), mock.call(self.responder)])

    def test_failed_host_stop_restores_services_and_dashboard(self):
        calls = []
        def run(command, **kwargs):
            calls.append(command)
            if command[-2:] == ['stop', M.HOST_UNIT]:
                raise M.subprocess.TimeoutExpired(command, 60)
        with (mock.patch.object(M, 'suspension_peers', return_value=()),
              mock.patch.object(M, 'sleep_units', return_value=(M.SENTINEL_UNIT, M.HOST_UNIT)),
              mock.patch.object(M.subprocess, 'check_output', side_effect=['true', 'true', 'false']),
              mock.patch.object(M.subprocess, 'run', side_effect=run), self.assertRaises(M.subprocess.TimeoutExpired)):
            M.suspend_until_wake('default', self.target, self.responder, 123)
        self.assertEqual(calls[1][-2:], ['stop', M.SENTINEL_UNIT])
        self.assertEqual(calls[3][-3:], ['start', M.HOST_UNIT, M.SENTINEL_UNIT])
        self.assertEqual(calls[4][-2:], ['start', self.target])
        self.assertEqual(calls[5][-3:], ['rm', '-f', self.responder])

    def test_partial_stop_still_restores_peers_before_dashboard(self):
        calls = []
        def run(command, **kwargs):
            args = command[len(self.docker):]
            calls.append(args)
            if args[0] == 'stop' and self.queue in args:
                raise M.subprocess.TimeoutExpired(command, 110)
            return SimpleNamespace(returncode=0)
        with (mock.patch.object(M, 'suspension_peers', return_value=(self.db, self.queue)),
              mock.patch.object(M.subprocess, 'check_output', side_effect=['true', 'true', 'true', 'false', 'false']),
              mock.patch.object(M.subprocess, 'run', side_effect=run), self.assertRaises(M.subprocess.TimeoutExpired)):
            M.suspend_until_wake('default', self.target, self.responder)
        self.assertEqual([c[0] for c in calls], ['stop', 'stop', 'start', 'exec', 'exec', 'start', 'rm'])
        self.assertEqual(calls[2], ['start', self.db, self.queue])
        self.assertEqual(calls[-2], ['start', self.target])
        self.assertEqual(calls[-1], ['rm', '-f', self.responder])


class OverlayAcceptanceTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        base = Path(self.temp.name).resolve()
        self.root, self.state, self.snapshots = (base / name for name in ('installation', 'state', 'snapshots'))
        for path in (self.root, self.state, self.snapshots):
            path.mkdir(mode=0o700)
        self.enterContext(mock.patch.object(H.AUTHORITY, 'OWNER', os.geteuid()))
        self.enterContext(mock.patch.object(H, 'host_lock', side_effect=lambda _: nullcontext()))
        self.current = {'tag': 'source'}
        self.target = {'tag': 'target', 'installationProtocol': H.PLAN.INSTALLATION_PROTOCOL}
        self.service = SimpleNamespace(root=self.root, context='fixture', state_dir=self.state, HOST=H,
                                       snapshots=self.snapshots, job_file=self.state / 'job.json',
                                       current_manifest=lambda: self.current)
        self.overlay = M.CoreOverlay(self.service)
        self.identifier = str(uuid.uuid4())
        self.source = {'Id': 'a' * 64, 'Name': '/runtipi', 'Image': 'sha256:' + 'b' * 64,
                       'State': {'Running': True, 'StartedAt': 'source-start', 'Health': {'Status': 'healthy'}},
                       'Config': {}, 'HostConfig': {}}
        self.responder = {'Id': 'c' * 64, 'Name': '/orbis-retained-' + self.identifier + '-responder',
                          'Image': self.source['Image'], 'Config': {},
                          'State': {'Running': True, 'StartedAt': 'responder-start'},
                          'HostConfig': {'RestartPolicy': {'Name': 'unless-stopped', 'MaximumRetryCount': 0}}}
        def definition(raw):
            value = copy.deepcopy(raw)
            value.pop('State', None)
            value['HostConfig'].pop('RestartPolicy', None)
            return hashlib.sha256(H.IDENTITY.PUBLICATION.canonical(value)).hexdigest()
        self.runtime = mock.Mock()
        self.runtime.definition.side_effect = definition
        self.runtime.inspect.side_effect = lambda identifier: copy.deepcopy(self.source if identifier == self.source['Id'] else self.responder)
        self.runtime.source_snapshot.return_value = {'publication': self.current, 'controllerId': self.source['Id'],
            'imageId': self.source['Image'], 'definition': definition(self.source), 'container': copy.deepcopy(self.source)}
        self.overlay.runtime = self.runtime
        self.events = []
        def prepare(record):
            record.update(responderId=self.responder['Id'], definitions={'responder': definition(self.responder)},
                          intents={'responder': {'name': self.responder['Name'][1:], 'body': {'HostConfig': copy.deepcopy(self.responder['HostConfig'])}}})
            self.overlay.save(record)
        self.runtime.prepare_overlay.side_effect = prepare
        def change(arguments):
            self.events.append(arguments)
            if arguments[0] == 'update':
                self.responder['HostConfig']['RestartPolicy']['Name'] = 'no'
            elif arguments[0] == 'stop':
                self.responder['State']['Running'] = False
            else:
                self.fail('Unexpected mutation')
        self.runtime.change.side_effect = change

    def begin(self):
        self.overlay.begin(self.identifier, self.current, self.target)
        return self.overlay.read(self.identifier)

    def job(self):
        return {'schema': 'orbis.host-service-job.v1', 'id': self.identifier, 'overlayId': self.identifier,
                'current': self.current, 'target': self.target, 'state': 'running',
                'startedAt': 1793814360.3561795,
                'snapshot': str(self.snapshots / ('orbis-target-' + self.identifier))}

    def test_resume_borrows_the_coordinators_actual_lock_without_unlocking_its_description(self):
        self.begin()
        job = self.job()
        self.service.job_file.write_text(json.dumps(job))
        self.service.job_file.chmod(0o600)
        with mock.patch.object(H, 'host_lock', REAL_HOST_LOCK), \
                mock.patch.object(H, 'require_no_capture_fence'):
            with H.host_lock_lease(self.root) as locks:
                self.overlay.resume(job, lock_fds=locks)
                H.AUTHORITY.LAYOUT.verify_locks(self.root, locks)
                with self.assertRaises(ValueError):
                    self.overlay.resume(job)

    def test_repair_precedes_snapshot_and_must_pass_the_original_socket_check(self):
        self.service.repair_update_proxy = mock.Mock()
        self.runtime.live_docker_sockets.side_effect = [M.DRIVER.StaleProxySocket('deleted'), None]
        self.begin()
        self.service.repair_update_proxy.assert_called_once_with(self.runtime)
        self.assertEqual(self.runtime.live_docker_sockets.call_count, 2)
        self.runtime.source_snapshot.assert_called_once()

    def test_proxy_still_stale_after_repair_never_allocates_a_responder(self):
        self.service.repair_update_proxy = mock.Mock()
        self.runtime.live_docker_sockets.side_effect = M.DRIVER.StaleProxySocket('deleted')
        with self.assertRaises(M.DRIVER.StaleProxySocket):
            self.begin()
        self.service.repair_update_proxy.assert_called_once()
        self.runtime.source_snapshot.assert_not_called()
        self.runtime.prepare_overlay.assert_not_called()

    def test_stale_socket_rejection_precedes_overlay_allocation(self):
        self.runtime.live_docker_sockets.side_effect = ValueError('stale Docker connection')
        with self.assertRaisesRegex(ValueError, 'stale Docker connection'):
            self.begin()
        self.assertFalse((self.state / 'core-overlays').exists())
        self.runtime.prepare_overlay.assert_not_called()

    def test_private_dashboard_is_bound_to_acceptance_and_returns_before_abort(self):
        handoff = {'kind': 'dedicated', 'responderPort': 731}
        def switch(root, context, record, responder, *, release):
            self.assertEqual((root, context), (self.root, 'fixture'))
            self.assertEqual(responder['Id'], self.responder['Id'])
            self.events.append('private-release' if release else 'private-update')
        with mock.patch.object(M.DISCOVERY, 'capture_dashboard_handoff', return_value=handoff), \
                mock.patch.object(M.DISCOVERY, 'switch_dashboard_handoff', side_effect=switch):
            record = self.begin()
            self.assertEqual(record['tailnetDashboard'], handoff)
            self.assertIn('tailnetDashboardSha256', self.overlay.receipt(record))
            changed = {**record, 'tailnetDashboard': {**handoff, 'responderPort': 732}}
            with self.assertRaisesRegex(ValueError, 'protected recovery'):
                self.overlay.private_dashboard(changed)
            self.overlay.ready(self.identifier)
            self.overlay.abort(self.identifier)
        self.assertEqual(self.events[:3], ['private-update', 'private-update', 'private-release'])
        self.assertEqual([event[0] for event in self.events[3:]], ['update', 'stop'])

    def test_private_dashboard_release_failure_keeps_the_responder_running(self):
        with mock.patch.object(M.DISCOVERY, 'capture_dashboard_handoff', return_value={'kind': 'stock'}), \
                mock.patch.object(M.DISCOVERY, 'switch_dashboard_handoff',
                                  side_effect=[None, ValueError('pending private gateway')]):
            record = self.begin()
            with self.assertRaisesRegex(ValueError, 'pending private gateway'):
                self.overlay.abort(self.identifier)
        self.assertEqual(self.overlay.receipt(record)['phase'], 'abort-approved')
        self.assertTrue(self.responder['State']['Running'])
        self.assertEqual(self.events, [])

    def legacy_handoff(self):
        self.current['tag'] = 'v0.9.13'
        record = self.begin()
        job = self.job()
        self.service.job_file.write_text(json.dumps(job))
        self.service.job_file.chmod(0o600)
        self.overlay.accept(job)
        previous = 'signed predecessor fixture'
        candidate = Path(__file__).with_name('orbis-host-maintenance-responder.mjs').read_text()
        record['intents']['responder']['body']['Cmd'] = ['--input-type=module', '-e', previous]
        record['source']['overlay'] = {'proxyId': 'p' * 64, 'network': 'fixture', 'routers': {
            'dashboard': {'rule': 'PathPrefix(`/`)', 'entrypoint': 'web', 'priority': 101, 'tls': False},
        }}
        self.overlay.save(record)
        self.overlay.save_receipt(record, {**self.overlay.acceptance_binding(record), 'phase': 'accepted', 'retirement': None})
        self.enterContext(mock.patch.object(M, 'LEGACY_BROWSER_RESPONDER', hashlib.sha256(previous.encode()).hexdigest()))
        service = 'orbis-maintenance-' + self.identifier.replace('-', '')
        router = 'traefik.http.routers.' + service + '-dashboard'
        body = {
            'Cmd': ['--input-type=module', '-e', candidate], 'Env': [],
            'Labels': {router + '.rule': 'PathPrefix(`/`)', router + '.service': service, router + '.priority': '101',
                       'traefik.http.services.' + service + '.loadbalancer.server.port': '3000'},
            'HostConfig': {'PortBindings': {}},
        }
        self.runtime.overlay_body.side_effect = lambda _: copy.deepcopy(body)
        self.runtime.inspect.side_effect = None
        self.runtime.inspect.return_value = {'Id': record['source']['overlay']['proxyId']}
        self.runtime.proxy_routers.return_value = {}
        self.runtime.change.side_effect = None
        name = 'orbis-retained-' + self.identifier + '-handoff'
        raw = {'Id': 'e' * 64, 'Name': '/' + name, 'Image': record['source']['imageId'], 'State': {'Running': False}}
        return job, record, name, raw, hashlib.sha256(candidate.encode()).hexdigest(), service + '-handoff'

    def test_first_update_stages_exact_candidate_and_reuses_a_lost_allocation_reply(self):
        job, record, name, raw, digest, service = self.legacy_handoff()
        self.runtime.proxy_routers.return_value = {
            'installed-app@docker': {'status': 'enabled', 'entryPoints': ['web'], 'priority': 200},
        }
        raw['Config'] = {'Cmd': self.runtime.overlay_body(record)['Cmd']}
        data = H.IDENTITY.PUBLICATION.canonical(raw)
        self.runtime.engine.side_effect = [None, OSError('response lost'), data, data]
        with mock.patch.object(self.overlay, 'unchanged_source'), mock.patch.object(self.overlay, 'verify_legacy_responder') as verify:
            self.assertTrue(self.overlay.stage_legacy_responder(job, digest))
        self.assertEqual(self.overlay.read(job['id']), record)
        verb, route, body = self.runtime.engine.call_args_list[1].args
        self.assertEqual((verb, route), ('POST', '/containers/create?name=' + name))
        self.assertEqual(body['Env'], ['ORBIS_TEMPORARY_UPDATE_HANDOFF=1'])
        self.assertEqual(body['Labels']['traefik.http.routers.' + service + '-dashboard.priority'], '102')
        self.assertEqual(body['Labels']['traefik.http.routers.' + service + '-dashboard.rule'], 'PathPrefix(`/`)')
        self.assertEqual(body['Labels']['traefik.http.routers.' + service + '-dashboard.service'], service)
        self.assertEqual(body['HostConfig'], {
            'PortBindings': {}, 'AutoRemove': True, 'RestartPolicy': {'Name': 'no', 'MaximumRetryCount': 0},
        })
        self.runtime.check_intent.assert_called_once_with(raw, body)
        self.runtime.change.assert_called_once_with(['start', raw['Id']])
        verify.assert_called_once_with(record, raw['Id'], self.runtime.inspect.return_value, service, body)

    def test_handoff_refuses_unverified_code_foreign_container_and_missing_route(self):
        job, record, _, raw, digest, _ = self.legacy_handoff()
        with mock.patch.object(self.overlay, 'unchanged_source'), mock.patch.object(
                self.overlay, 'verify_legacy_responder', side_effect=ValueError('route unavailable')):
            with self.assertRaisesRegex(ValueError, 'signed target'):
                self.overlay.stage_legacy_responder(job, '0' * 64)
            self.runtime.engine.assert_not_called()
            foreign = H.IDENTITY.PUBLICATION.canonical({**raw, 'Image': 'sha256:' + 'd' * 64})
            self.runtime.engine.side_effect = [foreign, foreign]
            with self.assertRaisesRegex(ValueError, 'allocation could not'):
                self.overlay.stage_legacy_responder(job, digest)
            self.runtime.change.assert_not_called()
            exact = H.IDENTITY.PUBLICATION.canonical(raw)
            running = H.IDENTITY.PUBLICATION.canonical({**raw, 'State': {'Running': True}})
            self.runtime.engine.side_effect = [exact, exact, running]
            with self.assertRaisesRegex(ValueError, 'route unavailable'):
                self.overlay.stage_legacy_responder(job, digest)
        self.assertEqual(self.runtime.change.call_args_list, [mock.call(['start', raw['Id']]), mock.call(['stop', raw['Id']])])
        self.assertEqual(self.overlay.read(job['id']), record)

    def test_handoff_does_not_displace_a_route_using_the_next_priority(self):
        job, _, _, _, digest, _ = self.legacy_handoff()
        self.runtime.proxy_routers.return_value = {
            'installed-app@docker': {'status': 'enabled', 'entryPoints': ['web'], 'priority': 102}
        }
        with mock.patch.object(self.overlay, 'unchanged_source'):
            with self.assertRaisesRegex(ValueError, 'existing proxy route'):
                self.overlay.stage_legacy_responder(job, digest)
        self.runtime.engine.assert_not_called()
        self.runtime.change.assert_not_called()

    def test_older_acceptance_still_requires_the_exact_original_start_after_a_reboot(self):
        with mock.patch.object(M, 'boot_identity', side_effect=FileNotFoundError):
            record = self.begin()
        self.assertNotIn('preEffectCustody', record['source'])
        self.overlay.verify_pre_effect_source(record, str(uuid.uuid4()))
        self.source['State']['StartedAt'] = 'restarted'
        with self.assertRaisesRegex(ValueError, 'original controller changed'):
            self.overlay.verify_pre_effect_source(record, str(uuid.uuid4()))

    def reboot_fixture(self):
        directories = {target: self.root / target.strip('/').replace('/', '-') for target in M.CORE_DATA_DIRECTORIES}
        for path in directories.values():
            path.mkdir(mode=0o700)
        self.runtime.map_path.side_effect = lambda _source, target: directories[target]
        original_boot = str(uuid.uuid4())
        with mock.patch.object(M, 'boot_identity', return_value=original_boot):
            record = self.begin()
        self.service.job_file.write_text(json.dumps(self.job()))
        self.service.job_file.chmod(0o600)
        self.overlay.accept(self.job())
        self.assertEqual(record['source']['preEffectCustody']['bootId'], original_boot)
        return record, original_boot, directories

    def test_same_boot_restart_never_uses_reboot_authority(self):
        record, original_boot, _ = self.reboot_fixture()
        self.source['State']['StartedAt'] = 'restarted'
        with self.assertRaisesRegex(ValueError, 'original controller changed'):
            self.overlay.verify_pre_effect_source(record, original_boot)

    def test_distinct_boot_preserves_exact_authority_and_rejects_replaced_data(self):
        record, _, directories = self.reboot_fixture()
        current_boot = str(uuid.uuid4())
        self.source['State']['StartedAt'] = 'restarted'
        self.runtime.source_snapshot.return_value['container'] = copy.deepcopy(self.source)
        with mock.patch.object(M, 'boot_identity', return_value=current_boot):
            with self.assertRaisesRegex(ValueError, 'enrolled storage changed'):
                self.overlay.verify_pre_effect_source(record, str(uuid.uuid4()))
            self.overlay.verify_pre_effect_source(record, current_boot)
            self.runtime.verify_networks.assert_called_once_with(record, self.runtime.source_snapshot.return_value['container'])
            with mock.patch.dict(self.runtime.source_snapshot.return_value['container']['State'], Health={'Status': 'starting'}):
                with self.assertRaisesRegex(ValueError, 'enrolled storage changed'):
                    self.overlay.verify_pre_effect_source(record, current_boot)
            moved = directories['/data/state']
            moved.rename(moved.with_name('prior-data-state'))
            moved.mkdir(mode=0o700)
            with self.assertRaisesRegex(ValueError, 'enrolled storage changed'):
                self.overlay.verify_pre_effect_source(record, current_boot)

    def test_begin_failure_aborts_only_owned_responder_and_preserves_error(self):
        prepare = self.runtime.prepare_overlay.side_effect
        original = ValueError('routing failed')
        def fail(record):
            prepare(record)
            raise original
        self.runtime.prepare_overlay.side_effect = fail
        with self.assertRaises(ValueError) as raised:
            self.begin()
        self.assertIs(raised.exception, original)
        record = self.overlay.read(self.identifier)
        self.assertEqual(record['phase'], 'allocating')
        self.assertEqual(self.overlay.receipt(record)['phase'], 'aborted')
        self.assertEqual(self.events, [['update', '--restart', 'no', self.responder['Id']], ['stop', self.responder['Id']]])
        self.assertFalse(self.responder['State']['Running'])

    def test_changed_source_prevents_abort_without_masking_original_failure(self):
        prepare = self.runtime.prepare_overlay.side_effect
        original = RuntimeError('route ownership failed')
        def fail(record):
            prepare(record)
            self.source['State']['StartedAt'] = 'new-generation'
            raise original
        self.runtime.prepare_overlay.side_effect = fail
        with self.assertRaises(RuntimeError) as raised:
            self.begin()
        self.assertIs(raised.exception, original)
        self.assertFalse(self.events)
        self.assertTrue(self.responder['State']['Running'])

    def test_durable_job_protects_responder_before_acceptance_receipt(self):
        record = self.begin()
        H.AUTHORITY.atomic(self.service.job_file, H.IDENTITY.PUBLICATION.canonical(self.job()))
        with self.assertRaisesRegex(ValueError, 'accepted core operation'):
            self.overlay.abort(self.identifier)
        self.overlay.reconcile_unaccepted()
        self.assertEqual(self.overlay.receipt(record)['phase'], 'accepted')
        self.assertFalse(self.events)

    def test_job_acceptance_supports_existing_fractional_unix_timestamps(self):
        record = self.begin()
        job = {**self.job(), 'startedAt': 1793814360.3561795, 'finishedAt': 1793814551.0904615,
               'download': {'updatedAt': 1793814390.528241, 'currentBytes': 115333777}}
        H.AUTHORITY.atomic(self.service.job_file, H.IDENTITY.PUBLICATION.canonical(job))
        self.assertTrue(self.overlay.accepted_job(record))
        self.overlay.reconcile_unaccepted()
        self.assertEqual('accepted', self.overlay.receipt(record)['phase'])
        self.assertFalse(self.events)

    def test_previous_completed_job_does_not_block_progress_preparation(self):
        previous = {**self.job(), 'id': str(uuid.uuid4()), 'overlayId': str(uuid.uuid4()),
                    'state': 'complete', 'startedAt': 1793814360.3561795, 'finishedAt': 1793814551.0904615}
        H.AUTHORITY.atomic(self.service.job_file, H.IDENTITY.PUBLICATION.canonical(previous))
        record = self.begin()
        self.assertFalse(self.overlay.accepted_job(record))
        self.overlay.ready(record['id'])

    def test_job_binding_still_rejects_duplicate_fields_and_changed_publication(self):
        record = self.begin()
        job = {**self.job(), 'startedAt': 1793814360.3561795, 'target': {'tag': 0.5}}
        H.AUTHORITY.atomic(self.service.job_file, H.IDENTITY.PUBLICATION.canonical(job))
        with self.assertRaises(ValueError):
            self.overlay.accepted_job(record)
        body = H.IDENTITY.PUBLICATION.canonical(self.job())
        duplicate = b'{"id":"other",' + body[1:]
        H.AUTHORITY.atomic(self.service.job_file, duplicate)
        with self.assertRaises(ValueError):
            self.overlay.accepted_job(record)

    def test_reconcile_unaccepted_allocation_settles_after_process_crash(self):
        record = self.begin()
        original_record = (self.overlay.directory(self.identifier) / 'overlay.json').read_bytes()
        self.overlay.reconcile_unaccepted()
        self.assertEqual(self.overlay.receipt(record)['phase'], 'aborted')
        self.assertFalse(self.responder['State']['Running'])
        self.assertEqual((self.overlay.directory(self.identifier) / 'overlay.json').read_bytes(), original_record)
        self.runtime.prepare_overlay.reset_mock()
        with self.assertRaisesRegex(ValueError, 'was aborted'):
            self.begin()
        self.runtime.prepare_overlay.assert_not_called()

    def test_stop_lost_reply_and_crash_after_stop_reconcile(self):
        record = self.begin()
        change = self.runtime.change.side_effect
        def lost(arguments):
            change(arguments)
            if arguments[0] == 'stop':
                raise RuntimeError('lost reply')
        self.runtime.change.side_effect = lost
        self.overlay.abort(self.identifier)
        self.assertEqual(self.overlay.receipt(record)['phase'], 'aborted')
        self.runtime.change.side_effect = change
        self.overlay.abort(self.identifier)
        self.assertFalse(self.responder['State']['Running'])

    def test_process_crash_after_stop_resumes_exact_abort_approval(self):
        class Crash(BaseException):
            pass
        record = self.begin()
        change = self.runtime.change.side_effect
        def crash(arguments):
            change(arguments)
            if arguments[0] == 'stop':
                raise Crash()
        self.runtime.change.side_effect = crash
        with self.assertRaises(Crash):
            self.overlay.abort(self.identifier)
        self.assertEqual(self.overlay.receipt(record)['phase'], 'abort-approved')
        self.runtime.change.side_effect = change
        self.overlay.reconcile_unaccepted()
        self.assertEqual(self.overlay.receipt(record)['phase'], 'aborted')
        self.assertFalse(self.responder['State']['Running'])

    def test_lost_create_reply_reconciles_only_existing_protected_intent(self):
        self.runtime.manager = self.overlay
        self.runtime.reader._read.return_value = self.responder['Id'] + '\n'
        self.runtime.quiesce_owned.side_effect = lambda record: D.DockerRestoreRuntime.quiesce_owned(self.runtime, record)
        original = RuntimeError('create reply lost')
        def lost(record):
            record['intents'] = {'responder': {'name': self.responder['Name'][1:],
                'body': {'HostConfig': copy.deepcopy(self.responder['HostConfig'])}}}
            self.overlay.save(record)
            raise original
        self.runtime.prepare_overlay.side_effect = lost
        with self.assertRaises(RuntimeError) as raised:
            self.begin()
        self.assertIs(raised.exception, original)
        record = self.overlay.read(self.identifier)
        self.assertEqual(record['responderId'], self.responder['Id'])
        self.assertEqual(self.overlay.receipt(record)['phase'], 'aborted')
        self.assertFalse(self.responder['State']['Running'])

    def test_source_restart_policy_drift_is_checked_separately_from_definition(self):
        self.begin()
        self.source['HostConfig']['RestartPolicy'] = {'Name': 'always', 'MaximumRetryCount': 0}
        with self.assertRaisesRegex(ValueError, 'original controller changed'):
            self.overlay.abort(self.identifier)
        self.assertFalse(self.events)

    def test_foreign_responder_definition_or_update_journal_blocks_abort(self):
        record = self.begin()
        self.responder['Config']['Other'] = 'changed'
        with self.assertRaisesRegex(ValueError, 'protected intent'):
            self.overlay.abort(self.identifier)
        self.assertFalse(self.events)
        self.responder['Config'].clear()
        journal = self.snapshots / ('orbis-target-' + self.identifier + '.orbis-update.json')
        journal.write_text('{}')
        with self.assertRaisesRegex(ValueError, 'checkpoint'):
            self.overlay.abort(self.identifier)
        self.assertFalse(self.events)
        self.assertEqual(self.overlay.receipt(record)['phase'], 'allocating')

    def test_legacy_overlay_without_acceptance_receipt_is_not_reinterpreted(self):
        record = self.begin()
        (self.overlay.directory(self.identifier) / 'acceptance.json').unlink()
        self.overlay.reconcile_unaccepted()
        self.assertTrue(self.responder['State']['Running'])
        self.assertFalse(self.events)
        with self.assertRaises(FileNotFoundError):
            self.overlay.abort(self.identifier)

    def test_terminal_dns_empty_representations_preserve_the_original_digest(self):
        keys = ('Dns', 'DnsOptions', 'DnsSearch')
        for before in itertools.product((None, []), repeat=3):
            original = copy.deepcopy(self.responder)
            original['HostConfig'].update(zip(keys, before))
            expected = self.responder_binding(original)
            for after in itertools.product((None, []), repeat=3):
                with self.subTest(before=before, after=after):
                    observed = copy.deepcopy(original)
                    observed['HostConfig'].update(zip(keys, after))
                    untouched = copy.deepcopy(observed)
                    self.assertTrue(self.overlay.terminal_responder_matches(observed, expected))
                    self.assertEqual(observed, untouched)
        self.assertFalse(self.events)

    def test_terminal_dns_compatibility_rejects_nonempty_and_unrelated_changes(self):
        original = copy.deepcopy(self.responder)
        original['HostConfig'].update(Dns=None, DnsOptions=None, DnsSearch=None)
        expected = self.responder_binding(original)
        changes = [('HostConfig', 'Dns', ['1.1.1.1']), ('HostConfig', 'DnsOptions', ['ndots:0']),
                   ('HostConfig', 'DnsSearch', ['example.test']), ('HostConfig', 'CapAdd', ['SYS_ADMIN']),
                   ('HostConfig', 'Privileged', True), ('Config', 'Cmd', ['unexpected']),
                   ('HostConfig', 'Binds', []), ('HostConfig', 'Dns', False)]
        for section, key, value in changes:
            with self.subTest(section=section, key=key):
                observed = copy.deepcopy(original)
                observed['HostConfig'].update(Dns=[], DnsOptions=[], DnsSearch=[])
                observed[section][key] = value
                self.assertFalse(self.overlay.terminal_responder_matches(observed, expected))

    def responder_binding(self, raw):
        return {'responderId': raw['Id'], 'source': {'imageId': raw['Image']},
                'definitions': {'responder': self.runtime.definition(raw)}}

    def test_dns_compatibility_uses_production_digest_and_explicit_image_identity(self):
        self.runtime.definition.side_effect = lambda raw: D.DockerRestoreRuntime.definition(
            SimpleNamespace(P=H.IDENTITY.PUBLICATION), raw)
        original = copy.deepcopy(self.responder)
        original['Config']['Image'] = original['Image']
        original['HostConfig'].update(Dns=None, DnsOptions=None, DnsSearch=None)
        original['Mounts'] = [{'Type': 'bind', 'Source': '/run/orbis', 'Destination': '/run/orbis',
                               'RW': False, 'Mode': '', 'Propagation': 'rprivate'}]
        original['NetworkSettings'] = {'Networks': {'fixture': {'NetworkID': 'original-network'}}}
        expected = self.responder_binding(original)
        observed = copy.deepcopy(original)
        observed['HostConfig'].update(Dns=[], DnsOptions=[], DnsSearch=[])
        self.assertTrue(self.overlay.terminal_responder_matches(observed, expected))
        changes = [lambda raw: raw.update(Id='d' * 64), lambda raw: raw.update(Image='sha256:' + 'e' * 64),
                   lambda raw: raw['Config'].update(Image='different-image'),
                   lambda raw: raw['Mounts'][0].update(RW=True),
                   lambda raw: raw['Mounts'][0].update(Source='/unexpected'),
                   lambda raw: raw['NetworkSettings']['Networks'].update(other={}),
                   lambda raw: raw['HostConfig'].pop('Dns')]
        for change in changes:
            raw = copy.deepcopy(observed)
            change(raw)
            self.assertFalse(self.overlay.terminal_responder_matches(raw, expected))

    def terminal_dns_fixture(self):
        self.responder['HostConfig'].update(Dns=None, DnsOptions=None, DnsSearch=None)
        record = self.begin()
        record.update(phase='complete', decision='commit')
        self.overlay.save(record)
        job = {**self.job(), 'state': 'complete'}
        self.responder['HostConfig'].update(Dns=[], DnsOptions=[], DnsSearch=[],
                                           RestartPolicy={'Name': 'no', 'MaximumRetryCount': 0})
        self.responder['State']['Running'] = False
        return job

    def test_completed_stopped_responder_remains_settled_after_dns_rewrite(self):
        job = self.terminal_dns_fixture()
        path = self.overlay.directory(self.identifier) / 'overlay.json'
        original = path.read_bytes()
        self.assertTrue(self.overlay.settled(job))
        self.assertEqual(path.read_bytes(), original)
        self.assertFalse(self.events)

    def test_absent_completed_responder_needs_same_daemon_and_terminal_authority(self):
        job = {**self.terminal_dns_fixture(), 'maintenanceSettled': True}
        original_record = self.overlay.read(self.identifier)
        original_record['source']['daemonId'] = 'fixture-daemon'
        self.current = self.target
        journal = {'stage': 'complete'}
        self.service.read_core_operation_record = mock.Mock(side_effect=lambda path, **_: job if path == self.service.job_file else journal)
        self.service.update_journal_matches = mock.Mock(return_value=True)
        self.runtime.inspect.side_effect = M.DRIVER.APPS.DETECT.InspectionError('could not inspect')
        self.runtime.json_bytes.side_effect = json.loads
        for case in ('missing', 'daemon changed', 'daemon unavailable', 'responder by ID', 'replacement name',
                     'pending journal', 'different journal', 'wrong target', 'unhealthy target', 'unsettled job', 'private route'):
            with self.subTest(case=case):
                record = copy.deepcopy(original_record)
                if case == 'private route':
                    record['tailnetDashboard'] = {'kind': 'dedicated'}
                self.overlay.save(record)
                journal['stage'] = 'staged' if case == 'pending journal' else 'complete'
                self.service.update_journal_matches.return_value = case != 'different journal'
                self.current = {'tag': 'other'} if case == 'wrong target' else self.target
                job['maintenanceSettled'] = case != 'unsettled job'
                observed = {'ID': 'other-daemon' if case == 'daemon changed' else 'fixture-daemon'}

                def engine(method, path, **kwargs):
                    self.assertEqual(method, 'GET')
                    if case == 'daemon unavailable':
                        raise OSError('daemon unavailable')
                    if path == '/info':
                        return json.dumps(observed).encode()
                    self.assertIs(kwargs.get('allow_missing'), True)
                    exists = ((case == 'responder by ID' and self.responder['Id'] in path)
                              or (case == 'replacement name' and self.responder['Name'] in path))
                    return b'{}' if exists else None

                self.runtime.engine.side_effect = engine
                path = self.overlay.directory(self.identifier) / 'overlay.json'
                original_bytes = path.read_bytes()
                health = 'unhealthy' if case == 'unhealthy target' else 'healthy'
                with (mock.patch.object(H.PLAN, 'validate_manifest', return_value=self.target),
                      mock.patch.object(H, 'current_core', return_value={'state': 'running', 'health': health})):
                    self.assertEqual(self.overlay.settled(job), case == 'missing')
                self.assertEqual(path.read_bytes(), original_bytes)
                self.assertFalse(self.events)

    def test_dns_compatibility_keeps_terminal_phase_and_restart_guards(self):
        job = self.terminal_dns_fixture()
        self.assertFalse(self.overlay.settled({**job, 'state': 'running'}))
        self.responder['State']['Running'] = True
        self.assertFalse(self.overlay.settled(job))
        self.responder['State']['Running'] = False
        self.responder['HostConfig']['RestartPolicy']['Name'] = 'always'
        self.assertFalse(self.overlay.settled(job))
        self.responder['HostConfig']['RestartPolicy']['Name'] = 'no'
        record = self.overlay.read(self.identifier)
        record['decision'] = 'rollback'
        self.overlay.save(record)
        self.assertFalse(self.overlay.settled(job))

    def test_finish_can_stop_dns_rewritten_responder_of_healthy_terminal_job(self):
        job = self.terminal_dns_fixture()
        self.responder['State']['Running'] = True
        self.current = copy.deepcopy(self.target)
        with mock.patch.object(H, 'current_core', return_value={'state': 'running', 'health': 'healthy'}):
            self.overlay.finish(job)
        self.assertTrue(self.overlay.settled(job))
        self.assertEqual(self.events, [['update', '--restart', 'no', self.responder['Id']], ['stop', self.responder['Id']]])
        self.runtime.drain_core_overlay.assert_not_called()

    def test_health_based_responder_is_not_stopped_before_topology_converges(self):
        job = self.terminal_dns_fixture()
        self.responder['State']['Running'] = True
        self.current = copy.deepcopy(self.target)
        record = self.overlay.read(job['id'])
        record['intents']['responder']['body']['Healthcheck'] = {'Test': ['CMD', 'fixture']}
        self.overlay.save(record)
        self.runtime.drain_core_overlay.side_effect = ValueError('Routes still active')
        with mock.patch.object(H, 'current_core', return_value={'state': 'running', 'health': 'healthy'}):
            with self.assertRaisesRegex(ValueError, 'Routes still active'):
                self.overlay.finish(job)
            self.assertFalse(self.events)
            self.runtime.drain_core_overlay.side_effect = lambda *_: self.events.append('routes drained')
            self.overlay.finish(job)
        self.assertEqual(self.events, ['routes drained', ['update', '--restart', 'no', self.responder['Id']], ['stop', self.responder['Id']]])

    def test_dns_rewritten_terminal_responder_is_untouched_when_health_or_publication_changed(self):
        job = self.terminal_dns_fixture()
        self.responder['State']['Running'] = True
        with self.assertRaisesRegex(ValueError, 'terminal publication'):
            self.overlay.finish(job)
        self.assertFalse(self.events)
        self.current = copy.deepcopy(self.target)
        with mock.patch.object(H, 'current_core', return_value={'state': 'running', 'health': 'unhealthy'}):
            with self.assertRaisesRegex(ValueError, 'not healthy'):
                self.overlay.finish(job)
        self.assertFalse(self.events)

    def test_dns_rewritten_rollback_and_failed_jobs_settle_only_the_source(self):
        job = self.terminal_dns_fixture()
        record = self.overlay.read(self.identifier)
        record.update(phase='rolled-back', decision='rollback')
        self.overlay.save(record)
        for state in ('rolled-back', 'failed'):
            with self.subTest(state=state):
                terminal = {**job, 'state': state}
                self.assertTrue(self.overlay.settled(terminal))
                with mock.patch.object(H, 'current_core', return_value={'state': 'running', 'health': 'healthy'}):
                    self.overlay.finish(terminal)
                self.assertTrue(self.overlay.settled(terminal))


class CoreOverlayDrainTests(unittest.TestCase):
    def test_transition_preserves_the_responder_while_waiting_for_both_routes(self):
        for converge in (True, False):
            with self.subTest(converge=converge):
                runtime = mock.Mock(context='fixture')
                proxy = {'Id': 'proxy'}
                runtime.inspect.return_value = proxy
                runtime.controller_proxy_policy.return_value = {'sealed': 'proxy'}
                responder = {'Id': 'responder'}
                identifier = str(uuid.uuid4())
                names = {'dashboard': ('web', False), 'dashboard-secure': ('websecure', True)}
                router_names = {'orbis-maintenance-' + identifier.replace('-', '') + '-' + name + '@docker': {} for name in names}
                routes = {name + '@docker': {'status': 'enabled', 'rule': 'PathPrefix(`/`)', 'entryPoints': [entry],
                                             'service': 'dashboard', **({'tls': {}} if tls else {})}
                          for name, (entry, tls) in names.items()}
                record = {'id': identifier, 'source': {'overlay': {
                    'proxyId': 'proxy', 'network': 'network', 'controllerProxyPolicy': {'sealed': 'proxy'},
                    'routers': {name: {'rule': 'PathPrefix(`/`)', 'entrypoint': entry, 'tls': tls}
                                for name, (entry, tls) in names.items()},
                }}}
                runtime.proxy_routers.side_effect = [{**routes, **router_names}, {**routes, **router_names}, routes, routes] if converge else None
                runtime.proxy_routers.return_value = {**routes, **router_names}
                tick = iter(range(100))
                clock = mock.Mock(monotonic=lambda: next(tick))
                with mock.patch.object(D, 'time', clock):
                    if converge:
                        D.DockerRestoreRuntime.drain_core_overlay(runtime, record, responder)
                    else:
                        with self.assertRaises((RuntimeError, ValueError)):
                            D.DockerRestoreRuntime.drain_core_overlay(runtime, record, responder)
                commands = [call.args[0][-1] for call in runtime.bounded_output.call_args_list]
                self.assertIn('state=draining', commands[0])
                if converge:
                    self.assertEqual(len(commands), 1)
                    clock.sleep.assert_any_call(2)
                else:
                    self.assertEqual(len(commands), 2)
                    self.assertIn('state=ready', commands[1])


class DockerSocketIdentityTests(unittest.TestCase):
    def setUp(self):
        self.runtime = object.__new__(D.DockerRestoreRuntime)
        self.runtime.reader = mock.Mock()
        self.runtime.reader.socket.return_value = '/var/run/docker.sock'
        self.runtime.reader._object.return_value = {'ID': 'fixture-daemon'}
        self.containers = {name: {'Id': character * 64, 'State': {'Pid': pid, 'Running': True, 'StartedAt': 'generation'},
            'Mounts': [{'Destination': '/var/run/docker.sock', 'Source': '/var/run/docker.sock', 'Type': 'bind'}]}
            for name, character, pid in [('runtipi', 'a', 20), ('runtipi-reverse-proxy', 'b', 21)]}
        self.runtime.inspect = mock.Mock(side_effect=lambda name: copy.deepcopy(self.containers[name] if name in self.containers else next(raw for raw in self.containers.values() if raw['Id'] == name)))
        self.selected = SimpleNamespace(st_dev=25, st_ino=65121, st_mode=stat.S_IFSOCK | 0o660)
        self.bound = [copy.copy(self.selected), copy.copy(self.selected)]
        self.enterContext(mock.patch.object(D.os, 'geteuid', return_value=0))
        self.enterContext(mock.patch.object(D.os, 'stat', return_value=self.selected))
        self.enterContext(mock.patch.object(D.os, 'open', return_value=40))
        self.enterContext(mock.patch.object(D.os, 'close'))
        self.enterContext(mock.patch.object(D.os, 'O_PATH', 0, create=True))
        self.runtime.socket_in_root = mock.Mock(side_effect=lambda root, destination: ('/run/docker.sock', self.bound[self.runtime.socket_in_root.call_count - 1]))
        def read(path):
            if path.name == 'cgroup':
                character = 'a' if str(path.parent) == '/proc/20' else 'b'
                return '0::/system.slice/docker-' + character * 64 + '.scope\n'
            return '1 2 0:25 /docker.sock /run/docker.sock rw - tmpfs tmpfs rw\n'
        self.read = self.enterContext(mock.patch.object(D.Path, 'read_text', autospec=True, side_effect=read))

    def test_both_current_socket_mounts_pass_without_container_mutation(self):
        self.assertEqual(self.runtime.live_docker_sockets(), {'controller': 'current', 'proxy': 'current'})

    def test_mount_reordering_is_accepted_but_a_changed_bind_is_rejected(self):
        for definition in self.containers.values():
            definition['Mounts'].append({'Destination': '/data', 'Source': '/srv/data', 'Type': 'bind'})
        original_inspect = self.runtime.inspect.side_effect
        for changed in (False, True):
            with self.subTest(changed=changed):
                self.runtime.socket_in_root.reset_mock()

                def reflected(reference):
                    result = original_inspect(reference)
                    if reference == result['Id']:
                        result['Mounts'].reverse()
                        if changed:
                            result['Mounts'][0]['Source'] = '/srv/different'
                    return result

                self.runtime.inspect.side_effect = reflected
                if changed:
                    with self.assertRaisesRegex(ValueError, 'stale Docker connection'):
                        self.runtime.live_docker_sockets(allow_stale_controller=True)
                else:
                    self.assertEqual(self.runtime.live_docker_sockets(allow_stale_controller=True),
                                     {'controller': 'current', 'proxy': 'current'})

    def test_stale_proxy_always_rejected_with_sanitized_reason(self):
        self.bound[1].st_ino = 1456
        with self.assertRaisesRegex(ValueError, 'stale Docker connection'):
            self.runtime.live_docker_sockets(allow_stale_controller=True)

    def test_only_deleted_proxy_mount_offers_automatic_repair(self):
        self.bound[1].st_ino = 1494
        read = self.read.side_effect
        self.read.side_effect = lambda path: read(path).replace(' /docker.sock ', ' /docker.sock//deleted ')
        with self.assertRaises(D.StaleProxySocket):
            self.runtime.live_docker_sockets(allow_stale_controller=True)

    def test_stale_source_allowed_only_for_controller_replacement_diagnostic(self):
        self.bound[0].st_ino = 1456
        self.assertEqual(self.runtime.live_docker_sockets(allow_stale_controller=True), {'controller': 'stale', 'proxy': 'current'})
        self.runtime.socket_in_root.reset_mock()
        with self.assertRaisesRegex(ValueError, 'stale Docker connection'):
            self.runtime.live_docker_sockets()

    def test_remote_context_unknown_local_pid_and_non_socket_mount_reject(self):
        self.runtime.reader.socket.return_value = None
        with self.assertRaises(ValueError): self.runtime.live_docker_sockets()
        self.runtime.reader.socket.return_value = '/var/run/docker.sock'
        self.read.side_effect = lambda path: '0::/unrelated\n'
        with self.assertRaises(ValueError): self.runtime.live_docker_sockets()

    def test_changed_container_generation_after_socket_read_is_rejected(self):
        inspect = self.runtime.inspect.side_effect
        count = 0
        def changed(name):
            nonlocal count
            count += 1
            raw = inspect(name)
            if count == 2:
                raw['State']['StartedAt'] = 'replacement-generation'
            return raw
        self.runtime.inspect.side_effect = changed
        with self.assertRaisesRegex(ValueError, 'stale Docker connection'):
            self.runtime.live_docker_sockets(allow_stale_controller=True)

    def test_only_physical_socket_mountpoint_is_accepted(self):
        read = self.read.side_effect
        self.read.side_effect = lambda path: read(path) if path.name == 'cgroup' else '1 2 0:25 /docker.sock /var/run/docker.sock rw - tmpfs tmpfs rw\n'
        with self.assertRaisesRegex(ValueError, 'stale Docker connection'):
            self.runtime.live_docker_sockets()

class ContainerSocketPathTests(unittest.TestCase):
    def test_absolute_container_symlink_stays_beneath_pinned_root(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            (root / 'var').mkdir()
            (root / 'run').mkdir()
            (root / 'var' / 'run').symlink_to('/run')
            with socket.socket(socket.AF_UNIX) as endpoint:
                endpoint.bind(str(root / 'run' / 'docker.sock'))
                descriptor = os.open(root, os.O_RDONLY | os.O_DIRECTORY)
                try:
                    with mock.patch.object(D.os, 'O_PATH', getattr(os, 'O_PATH', os.O_RDONLY), create=True):
                        canonical, details = D.DockerRestoreRuntime.socket_in_root(descriptor, '/var/run/docker.sock')
                finally:
                    os.close(descriptor)
                self.assertEqual(canonical, '/run/docker.sock')
                self.assertEqual((details.st_dev, details.st_ino), ((root / 'run' / 'docker.sock').stat().st_dev, (root / 'run' / 'docker.sock').stat().st_ino))


if __name__ == '__main__':
    unittest.main()
